"""文本分块（Chunking）。

策略：标题感知 + 段落聚合 + 句边界回退 + 重叠窗口
  - 按 Markdown/文档标题维护 heading 栈，切片携带所属章节路径
  - 优先在段落边界聚合到目标长度，超长段落按句子边界切分
  - 相邻切片保留 overlap 字符重叠，避免语义截断

与 Node 参考实现 legacy-node/server/services/chunker.js 逐行对齐（含尾块并入前块、
overlap 尾部保留、空块剔除等细节），保证切片结果可比。
"""

import re

from .. import config
from ..core.text import normalize_text, split_sentences


def build_chunks(blocks, opts=None):
    opts = opts or {}
    chunk_size = opts.get("chunkSize", config.RAG["chunkSize"])
    chunk_overlap = opts.get("chunkOverlap", config.RAG["chunkOverlap"])
    min_chunk_size = opts.get("minChunkSize", config.RAG["minChunkSize"])
    step = max(1, chunk_size - chunk_overlap)

    chunks = []
    heading_stack = []
    st = {"buffer": "", "heading": ""}

    def flush(force=False):
        content = normalize_text(st["buffer"])
        if not content:
            st["buffer"] = ""
            return
        if (not force) and len(content) < min_chunk_size and chunks:
            # 过短的尾块并入上一块，避免噪声切片
            prev = chunks[-1]
            if len(prev["content"]) + len(content) <= chunk_size * 1.5:
                prev["content"] = f"{prev['content']}\n{content}"
                prev["charCount"] = len(prev["content"])
                st["buffer"] = ""
                return
        chunks.append(
            {
                "seq": len(chunks),
                "heading": st["heading"] or " > ".join([h for h in heading_stack if h]),
                "content": content,
                "charCount": len(content),
            }
        )
        # 保留重叠尾部
        st["buffer"] = content[-chunk_overlap:] if chunk_overlap > 0 else ""

    def push_text(text):
        t = text.strip()
        if not t:
            return
        if not st["buffer"]:
            st["buffer"] = t
        elif len(st["buffer"]) + len(t) + 1 <= chunk_size:
            st["buffer"] = f"{st['buffer']}\n{t}"
        else:
            # 先尝试整段塞入
            if len(t) <= chunk_size:
                # ⚠️ 必须在 flush() 之后再读 buffer：flush 会把 buffer 置为上一块的
                # overlap 尾部，这一段重叠正是防止语义在切片边界被截断的关键。
                flush()
                st["buffer"] = (f"{st['buffer']}\n" if st["buffer"] else "") + t
            else:
                flush()
                # 超长段落：句边界切分
                for s in split_sentences(t):
                    if (
                        len(st["buffer"]) + len(s) + 1 > chunk_size
                        and len(st["buffer"]) > min_chunk_size
                    ):
                        flush()
                    if len(s) > chunk_size:
                        i = 0
                        while i < len(s):
                            if st["buffer"]:
                                flush(True)
                            st["buffer"] = s[i : i + chunk_size]
                            flush(True)
                            i += step
                    else:
                        st["buffer"] = f"{st['buffer']}{s}" if st["buffer"] else s
        if len(st["buffer"]) >= chunk_size:
            flush()

    for b in blocks:
        if not b or not (b.get("text") or "").strip():
            continue
        if b.get("type") == "heading":
            if len(st["buffer"]) >= min_chunk_size:
                flush()
            level = b.get("level") or 1
            title = b["text"].strip()
            # 等价 JS 的 headingStack.length = level - 1 后再写入 level-1 槽位
            heading_stack = heading_stack[: max(0, level - 1)]
            while len(heading_stack) < level - 1:
                heading_stack.append(None)
            heading_stack.append(title)
            st["heading"] = " > ".join([h for h in heading_stack if h])
            # 标题本身也作为上下文拼入正文首行，提升召回
            st["buffer"] = f"{st['buffer']}\n{title}" if st["buffer"] else title
            continue
        push_text(b["text"])

    # 收尾
    if st["buffer"].strip():
        flush(True)

    # 去掉重叠造成的空块 & 编号重整
    kept = [c for c in chunks if len(re.sub(r"\s", "", c["content"])) >= 10]
    for i, c in enumerate(kept):
        c["seq"] = i
    return kept


def estimate_tokens(text):
    """切片 token 估算：中文按字计，英文按 4 字符 ≈ 1 token。"""
    s = str(text if text is not None else "")
    cjk = len(re.findall(r"[\u4e00-\u9fff]", s))
    rest = len(s) - cjk
    import math

    return max(1, math.ceil(cjk + rest / 4))
