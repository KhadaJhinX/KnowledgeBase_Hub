"""极简 PDF 生成器（标准库，零依赖）+ 最小可用 OOXML .docx 生成器。

用于产出「真实可被 PDF / Word 解析器抽取中文文本」的示例数据集。

PDF 实现要点（与 Node 参考实现 legacy-node/server/utils/pdf.js 一致）：
  - 使用 Type0 字体 + /Encoding /Identity-H，并将 2 字节字符码直接等于 Unicode 码点
  - 内嵌 ToUnicode CMap（bfchar 逐个映射），使任何标准解析器都能还原中文
  - 正文使用 UTF-16BE 十六进制字符串 <....>，彻底规避编码与转义问题
"""

import re
from datetime import datetime

from .archive import create_zip

# 示例文档（datasets/*.docx）使用**固定时间戳**打包：zip 条目时间戳来自当前时间时，
# 每次重新生成都会产出不同字节，导致「跑一次应用就把 datasets 下的 docx 弄脏」。
# 固定后可复现，仓库工作区保持干净。
DEMO_ZIP_MTIME = datetime(2024, 1, 1, 0, 0, 0)

CJK_WIDE = re.compile(r"[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]")

PAGE_W = 595.28
PAGE_H = 841.89
MARGIN = 56
FONT_SIZE = 11
LEADING = 19
TITLE_SIZE = 17
HEAD_SIZE = 13


def hex_utf16be(s):
    out = []
    for ch in str(s):
        code = ord(ch)
        if code > 0xFFFF:
            v = code - 0x10000
            out.append(f"{0xD800 + (v >> 10):04x}{0xDC00 + (v & 0x3FF):04x}")
        else:
            out.append(f"{code:04x}")
    return "<" + "".join(out) + ">"


def build_to_unicode_cmap(chars):
    codes = sorted({ord(c) for c in chars if ord(c) <= 0xFFFF})
    body = ""
    for i in range(0, len(codes), 100):
        sl = codes[i : i + 100]
        body += f"{len(sl)} beginbfchar\n"
        for c in sl:
            h = f"{c:04X}"
            body += f"<{h}> <{h}>\n"
        body += "endbfchar\n"
    cmap = (
        "/CIDInit /ProcSet findresource begin\n"
        "12 dict begin\n"
        "begincmap\n"
        "/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n"
        "/CMapName /Adobe-Identity-UCS def\n"
        "/CMapType 2 def\n"
        "1 begincodespacerange\n"
        "<0000> <FFFF>\n"
        "endcodespacerange\n"
        f"{body}endcmap\n"
        "CMapName currentdict /CMap defineresource pop\n"
        "end\n"
        "end\n"
    )
    return cmap.encode("ascii")


def _f2(v):
    """两位小数，语义对齐 JS 的 toFixed(2)。"""
    return f"{v + 0.0:.2f}"


def create_pdf(title="", lines=None):
    """按标题/正文行排版为多页 PDF，返回 bytes。"""
    lines = lines or []
    max_cjk_per_line = int((PAGE_W - MARGIN * 2) / FONT_SIZE)

    pages = []
    cur = []
    y = PAGE_H - MARGIN
    used_chars = set()
    state = {"y": y, "cur": cur}

    def new_page():
        pages.append(state["cur"])
        state["cur"] = []
        state["y"] = PAGE_H - MARGIN

    def emit(text, size, gap_before=0):
        state["y"] -= gap_before
        if state["y"] < MARGIN + LEADING:
            new_page()
        for ch in text:
            used_chars.add(ch)
        state["cur"].append({"text": text, "size": size, "y": state["y"]})
        state["y"] -= (LEADING + 8) if size >= TITLE_SIZE else LEADING

    if title:
        emit(title, TITLE_SIZE, 0)
    for raw in lines:
        is_head = raw.startswith("# ")
        text = raw[2:] if is_head else raw
        if not text:
            state["y"] -= LEADING * 0.6
            continue
        size = HEAD_SIZE if is_head else FONT_SIZE
        limit = int(max_cjk_per_line * (FONT_SIZE / size))
        line = ""
        width = 0.0
        for ch in text:
            w = 1 if CJK_WIDE.fullmatch(ch) else 0.55
            if width + w > limit:
                emit(line, size, 8 if is_head else 0)
                line, width = "", 0.0
            line += ch
            width += w
        if line:
            emit(line, size, 8 if is_head else 0)
    pages.append(state["cur"])

    contents = []
    for page_lines in pages:
        s = ""
        for l in page_lines:
            s += f"BT /F1 {l['size']} Tf 1 0 0 1 {MARGIN} {_f2(l['y'])} Tm {hex_utf16be(l['text'])} Tj ET\n"
        contents.append(s.encode("latin-1"))

    page_count = len(pages)
    first_page_obj = 5
    font_obj = 3
    cid_font_obj = 4
    to_unicode_obj = first_page_obj + page_count
    content_obj_base = to_unicode_obj + 1
    descriptor_obj = content_obj_base + page_count

    objects = {}
    objects[1] = b"<< /Type /Catalog /Pages 2 0 R >>"
    kids = " ".join(f"{first_page_obj + i} 0 R" for i in range(page_count))
    objects[2] = f"<< /Type /Pages /Kids [{kids}] /Count {page_count} >>".encode(
        "latin-1"
    )
    objects[font_obj] = (
        f"<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /Identity-H "
        f"/DescendantFonts [{cid_font_obj} 0 R] /ToUnicode {to_unicode_obj} 0 R >>"
    ).encode("latin-1")
    objects[cid_font_obj] = (
        f"<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light /CIDSystemInfo "
        f"<< /Registry (Adobe) /Ordering (GB1) /Supplement 2 >> /FontDescriptor {descriptor_obj} 0 R /DW 1000 >>"
    ).encode("latin-1")
    objects[descriptor_obj] = (
        "<< /Type /FontDescriptor /FontName /STSong-Light /Flags 4 /FontBBox [-25 -254 1000 880] "
        "/ItalicAngle 0 /Ascent 880 /Descent -120 /CapHeight 880 /StemV 93 >>"
    ).encode("latin-1")

    for i in range(page_count):
        objects[first_page_obj + i] = (
            f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {PAGE_W} {PAGE_H}] "
            f"/Resources << /Font << /F1 {font_obj} 0 R >> /ProcSet [/PDF /Text] >> "
            f"/Contents {content_obj_base + i} 0 R >>"
        ).encode("latin-1")
    objects[to_unicode_obj] = build_to_unicode_cmap(used_chars)
    for i, c in enumerate(contents):
        objects[content_obj_base + i] = (
            f"<< /Length {len(c)} >>\nstream\n".encode("latin-1") + c + b"\nendstream"
        )

    max_obj = max(k for k, v in objects.items() if v)
    out = bytearray(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")
    offsets = {}
    for i in range(1, max_obj + 1):
        body = objects.get(i)
        if not body:
            offsets[i] = None
            continue
        offsets[i] = len(out)
        out += f"{i} 0 obj\n".encode("latin-1") + body + b"\nendobj\n"
    xref_start = len(out)
    xref = f"xref\n0 {max_obj + 1}\n0000000000 65535 f \n"
    for i in range(1, max_obj + 1):
        if offsets[i] is None:
            xref += "0000000000 65535 f \n"
        else:
            xref += f"{offsets[i]:010d} 00000 n \n"
    trailer = f"trailer\n<< /Size {max_obj + 1} /Root 1 0 R >>\nstartxref\n{xref_start}\n%%EOF\n"
    out += (xref + trailer).encode("latin-1")
    return bytes(out)


# ---------------------------------------------------------------- DOCX
def xml_esc(s):
    return (
        str(s)
        .replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
        .replace('"', "&quot;")
    )


def create_docx(title="", lines=None, when=DEMO_ZIP_MTIME):
    """生成最小可用的 .docx（OOXML）。行以 '# ' 开头视为标题段落。

    when 默认取固定时间，保证同一份内容每次生成**字节完全一致**（见 DEMO_ZIP_MTIME）。
    """
    lines = lines or []
    paras = []
    if title:
        paras.append(
            '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:rPr><w:b/><w:sz w:val="36"/></w:rPr>'
            f'<w:t xml:space="preserve">{xml_esc(title)}</w:t></w:r></w:p>'
        )
    for raw in lines:
        is_head = raw.startswith("# ")
        text = raw[2:] if is_head else raw
        style = '<w:pPr><w:pStyle w:val="Heading2"/></w:pPr>' if is_head else ""
        run_pr = '<w:rPr><w:b/><w:sz w:val="28"/></w:rPr>' if is_head else ""
        paras.append(
            f'<w:p>{style}<w:r>{run_pr}<w:t xml:space="preserve">{xml_esc(text)}</w:t></w:r></w:p>'
        )

    document_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">\n'
        "<w:body>\n" + "\n".join(paras) + "\n"
        '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/>'
        '<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr>\n'
        "</w:body>\n"
        "</w:document>"
    )

    styles_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
        '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">\n'
        '<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/>'
        '<w:pPr><w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:b/><w:sz w:val="36"/></w:rPr></w:style>\n'
        '<w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/>'
        '<w:pPr><w:outlineLvl w:val="1"/></w:pPr><w:rPr><w:b/><w:sz w:val="28"/></w:rPr></w:style>\n'
        '<w:style w:type="paragraph" w:styleId="Normal" w:default="1"><w:name w:val="Normal"/></w:style>\n'
        "</w:styles>"
    )

    content_types = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">\n'
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>\n'
        '<Default Extension="xml" ContentType="application/xml"/>\n'
        '<Override PartName="/word/document.xml" '
        'ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>\n'
        '<Override PartName="/word/styles.xml" '
        'ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>\n'
        "</Types>"
    )

    rels = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">\n'
        '<Relationship Id="rId1" '
        'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" '
        'Target="word/document.xml"/>\n'
        "</Relationships>"
    )

    doc_rels = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">\n'
        '<Relationship Id="rId1" '
        'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" '
        'Target="styles.xml"/>\n'
        "</Relationships>"
    )

    return create_zip(
        [
            {"name": "[Content_Types].xml", "content": content_types},
            {"name": "_rels/.rels", "content": rels},
            {"name": "word/document.xml", "content": document_xml},
            {"name": "word/styles.xml", "content": styles_xml},
            {"name": "word/_rels/document.xml.rels", "content": doc_rels},
        ],
        when=when,
    )
