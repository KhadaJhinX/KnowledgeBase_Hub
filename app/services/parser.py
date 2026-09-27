"""知识导入与解析服务。

支持格式：PDF / Markdown / Word(docx) / TXT
输出：归一化后的纯文本 + 结构化块（保留标题层级，便于切片时携带 heading 元数据）

对齐 Node 参考实现 legacy-node/server/services/parser.js。差异仅在解析引擎的具体实现：
  - PDF：第一引擎改用 PyPDF2（等价于 Node 的 pdfjs），失败或抽取内容过少时
        降级到「自研内容流解析器」；该兜底解析器专门处理 Type0/Identity-H +
        UTF-16BE 十六进制字符串的中文 PDF，是示例数据集的实际解析路径
        （Node 版实测同样落到 builtin-fallback，故两者抽取文本一致）
  - DOCX：用 zipfile 直接读 word/document.xml，按段落取 <w:t> 并以空行连接，
        等价于 Node 的 mammoth.extractRawText
"""

import re
import zlib

from ..core.text import normalize_text

EXT_ALIAS = {".markdown": ".md", ".htm": ".html"}
SUPPORTED = [".pdf", ".md", ".docx", ".txt"]


# ---------------------------------------------------------------- 编码嗅探
def decode_buffer(buf: bytes) -> str:
    if len(buf) >= 3 and buf[0] == 0xEF and buf[1] == 0xBB and buf[2] == 0xBF:
        return buf[3:].decode("utf-8", "replace")
    if len(buf) >= 2 and buf[0] == 0xFF and buf[1] == 0xFE:
        return buf[2:].decode("utf-16-le", "replace")
    try:
        return buf.decode("utf-8", "strict")
    except UnicodeDecodeError:
        try:
            return buf.decode("gbk", "replace")
        except Exception:
            return buf.decode("latin-1", "replace")


# ---------------------------------------------------------------- Markdown / 纯文本
_HEADING = re.compile(r"^(#{1,6})\s+(.*)$")


def parse_plain(raw):
    blocks = []
    for line in str(raw).split("\n"):
        m = _HEADING.match(line.strip())
        if m:
            blocks.append(
                {
                    "type": "heading",
                    "level": len(m.group(1)),
                    "text": normalize_text(m.group(2)),
                }
            )
        elif line.strip() == "":
            blocks.append({"type": "blank", "text": ""})
        else:
            blocks.append({"type": "text", "text": normalize_text(line)})
    return blocks


# ---------------------------------------------------------------- Word (.docx)
_PARA = re.compile(r"<w:p[ >].*?</w:p>|<w:p/>", re.DOTALL)
_WT = re.compile(r"<w:t[^>]*>(.*?)</w:t>", re.DOTALL)
_TAB = re.compile(r"<w:tab\s*/?>")
_BR = re.compile(r"<w:br\s*/?>")


def _xml_unescape(s):
    return (
        s.replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", '"')
        .replace("&apos;", "'")
        .replace("&amp;", "&")
    )


def parse_docx_text(buffer: bytes) -> str:
    """抽取 docx 全文（自研兜底）：逐段落拼接 <w:t>，段落之间以空行分隔。

    注意这一路径**拿不到表格的行列结构** —— 表格单元格里的文字会退化成一串独立段落，
    「返点阶梯 / 住宿标准」这类表格式制度会被打散。因此优先走 python-docx，
    它能把表格还原成 Markdown 表格行（切片后仍是完整的一行，便于检索与知识图谱提纯）。
    """
    import io
    import zipfile

    with zipfile.ZipFile(io.BytesIO(buffer)) as z:
        xml = z.read("word/document.xml").decode("utf-8", "replace")
    paras = []
    for m in _PARA.finditer(xml):
        seg = m.group(0)
        seg = _TAB.sub("\t", seg)
        seg = _BR.sub("\n", seg)
        parts = [_xml_unescape(t) for t in _WT.findall(seg)]
        text = "".join(parts).strip()
        paras.append(text)
    return "\n\n".join(paras)


def _parse_docx_python_docx(buffer: bytes) -> str:
    """用 python-docx 抽取正文，并把表格还原为 Markdown 表格行。"""
    import io

    import docx

    d = docx.Document(io.BytesIO(buffer))
    lines = [p.text.strip() for p in d.paragraphs]
    for t in d.tables:
        for row in t.rows:
            cells = [c.text.strip().replace("\n", " ") for c in row.cells]
            if any(cells):
                lines.append("| " + " | ".join(cells) + " |")
    return "\n\n".join(x for x in lines if x)


def parse_docx(buffer: bytes):
    """DOCX 解析：python-docx 优先（保留表格），失败或未安装时降级自研 XML 解析。"""
    warnings = []
    try:
        text = _parse_docx_python_docx(buffer)
        if text and len(re.sub(r"\s", "", text)) > 10:
            return text, "python-docx", warnings
        warnings.append("python-docx 抽取内容过少，启用内置 XML 解析器")
    except Exception as e:
        warnings.append(f"python-docx 不可用({e})，启用内置 XML 解析器")
    return parse_docx_text(buffer), "docx-xml", warnings


# ---------------------------------------------------------------- PDF
def _decode_pdf_token(token: str) -> str:
    if token.startswith("<"):
        h = re.sub(r"\s", "", token[1:-1])
        if not h:
            return ""
        if len(h) % 2:
            h += "0"
        try:
            raw = bytes.fromhex(h)
        except ValueError:
            return ""
        if len(raw) >= 2 and len(raw) % 2 == 0:
            # 中文 PDF 常见 Identity-H 编码，需判定 UTF-16 的字节序
            le = raw.decode("utf-16-le", "replace")
            be = raw.decode("utf-16-be", "replace")

            def score(s):
                bad = len(re.findall(r"[\ufffd\u0000-\u0008\u000e-\u001f]", s))
                good = len(
                    re.findall(r"[\u4e00-\u9fff\u3000-\u303f\uff00-\uffefA-Za-z0-9]", s)
                )
                return good - bad * 2

            return be if score(be) >= score(le) else le
        return raw.decode("latin-1", "replace")
    body = token[1:-1]
    body = re.sub(r"\\(\d{1,3})", lambda m: chr(int(m.group(1), 8)), body)
    body = body.replace("\\n", "\n").replace("\\r", "").replace("\\t", " ")
    body = re.sub(r"\\([()\\])", r"\1", body)
    return body


def parse_pdf_fallback(buffer: bytes) -> str:
    """零依赖兜底解析器：直接解压 PDF 内容流，抽取文本算子。

    支持字面字符串 (...) 与十六进制字符串 <....>（UTF-16，中文 PDF 常见）。
    用于解析器不可用、字体非嵌入或结构异常的文件，保证导入链路不中断。
    """
    parts = []
    latin = buffer.decode("latin-1", "replace")
    for m in re.finditer(r"stream\r?\n?", latin):
        start = m.end()
        end = latin.find("endstream", start)
        if end < 0:
            continue
        raw = buffer[start:end]
        text = ""
        try:
            text = zlib.decompress(raw).decode("latin-1", "replace")
        except Exception:
            try:
                text = (
                    zlib.decompressobj(-15).decompress(raw).decode("latin-1", "replace")
                )
            except Exception:
                text = raw.decode("latin-1", "replace")
        if not re.search(r"\bTj\b|\bTJ\b", text):
            continue

        token_re = re.compile(r"\((?:\\.|[^\\()])*\)|<[0-9A-Fa-f\s]+>")
        line = ""
        last_end = 0
        for t in token_re.finditer(text):
            between = text[last_end : t.start()]
            # 上一个 token 与本 token 之间存在文本算子 => 换行
            if re.search(r"Tj|TJ|ET|T\*", between) and line:
                parts.append(line)
                line = ""
            line += _decode_pdf_token(t.group(0))
            last_end = t.end()
        if line:
            parts.append(line)
    return "\n".join(parts)


def _parse_pdf_pypdf2(buffer: bytes) -> str:
    import io

    from PyPDF2 import PdfReader

    reader = PdfReader(io.BytesIO(buffer))
    pages = []
    for page in reader.pages:
        t = page.extract_text() or ""
        pages.append(t)
    return "\n\n".join(pages)


def parse_pdf(buffer: bytes):
    warnings = []
    try:
        text = _parse_pdf_pypdf2(buffer)
        if text and len(re.sub(r"\s", "", text)) > 20:
            return {
                "blocks": parse_plain(normalize_text(text)),
                "warnings": warnings,
                "engine": "pypdf2",
            }
        warnings.append("PyPDF2 抽取内容过少，启用兜底解析器")
    except Exception as e:
        warnings.append(f"PyPDF2 解析失败({e})，启用兜底解析器")
    fallback = parse_pdf_fallback(buffer)
    return {
        "blocks": parse_plain(normalize_text(fallback)),
        "warnings": warnings,
        "engine": "builtin-fallback",
    }


# ---------------------------------------------------------------- 统一入口
def parse_document(file_path, original_name=None):
    import os

    name = original_name or str(file_path)
    ext = os.path.splitext(name)[1].lower()
    key = EXT_ALIAS.get(ext, ext)
    with open(file_path, "rb") as f:
        buf = f.read()

    if key == ".txt":
        result = {
            "blocks": parse_plain(decode_buffer(buf)),
            "warnings": [],
            "engine": "text",
        }
    elif key == ".md":
        result = {
            "blocks": parse_plain(decode_buffer(buf)),
            "warnings": [],
            "engine": "markdown",
        }
    elif key == ".docx":
        docx_text, docx_engine, docx_warn = parse_docx(buf)
        result = {
            "blocks": parse_plain(normalize_text(docx_text)),
            "warnings": docx_warn,
            "engine": docx_engine,
        }
    elif key == ".pdf":
        result = parse_pdf(buf)
    else:
        err = ValueError(f"暂不支持的文件格式：{ext or '未知'}")
        err.code = "UNSUPPORTED_FORMAT"
        raise err

    blocks, cleaned = clean_blocks(result.get("blocks") or [])
    return {
        "ext": key,
        "size": len(buf),
        "blocks": blocks,
        "text": blocks_to_text(cleaned),
        "warnings": result.get("warnings") or [],
        "engine": result.get("engine"),
        "meta": {"rawCharCount": len("".join(cleaned))},
    }


# ---------------------------------------------------------------- 文档清洗
_PAGE_NO = re.compile(r"^[-—\s]*\d{1,3}[-—\s]*$")
_DOTLINE = re.compile(r"^[.·\s]{6,}$")


def clean_blocks(blocks):
    """去页眉页脚噪声行、去重连续空行、剔除孤立页码。"""
    cleaned = []
    seen_line = {}
    for b in blocks:
        text = (b.get("text") or "").strip()
        if not text:
            if cleaned and cleaned[-1] != "":
                cleaned.append("")
            continue
        if _PAGE_NO.match(text):
            continue
        if _DOTLINE.match(text):
            continue
        if len(text) > 3 and len(set(re.sub(r"\s", "", text))) == 1:
            continue
        cnt = seen_line.get(text, 0) + 1
        seen_line[text] = cnt
        if cnt >= 3 and len(text) < 40:
            continue
        cleaned.append(text)

    out = []
    for b in blocks:
        t = (b.get("text") or "").strip()
        if not t:
            if out and out[-1].get("text") != "":
                out.append({"type": "blank", "text": ""})
            continue
        if _PAGE_NO.match(t):
            continue
        if _DOTLINE.match(t):
            continue
        if len(t) > 3 and len(set(re.sub(r"\s", "", t))) == 1:
            continue
        cnt = seen_line.get(t)
        if cnt is not None and cnt >= 3 and len(t) < 40:
            continue
        out.append(b)
    return out, [b.get("text") or "" for b in out]


def blocks_to_text(cleaned):
    out = []
    for line in cleaned:
        if not line:
            if out and out[-1] != "":
                out.append("")
            continue
        out.append(line)
    return re.sub(r"\n{3,}", "\n\n", "\n".join(out)).strip()
