"""HyDE（Hypothetical Document Embeddings）—— 课程方案中的假设文档检索。

原理：用户的问题往往很短、很口语（"出差住酒店能报多少"），而知识库原文是
规范表述（"国内出差住宿费标准：一线城市每人每晚不超过 600 元"）。两者在向量
空间里天然有距离。HyDE 先让模型"假装"写一段知识库里可能存在的原文，再用这段
假设文档去做检索，把问题拉到文档的语义空间里，从而提升召回。

开关策略（保持零依赖基线）：
  - 默认关闭（KH_HYDE_ENABLED 未设置）
  - 即使打开，也只在配置了外部大模型时才真正生效 —— 内置的抽取式生成器
    本身依赖检索结果，无法凭空产出假设文档
  - 生成失败 / 超时一律静默回退原查询，绝不阻塞问答

参考：课件第十一章「HyDE 检索技术」一节（p455 起）。
"""

from .. import config, db
from . import embedder

HYPOTHESIS_PROMPT = (
    "你是企业知识库检索助手。请针对下面的问题，写一段「假设存在于知识库中的原文片段」"
    "（100~200 字），要求：\n"
    "1. 模仿规章制度 / 操作手册的正式书面表述，用词规范；\n"
    "2. 覆盖问题涉及的关键概念与同义说法，便于用它去检索；\n"
    '3. 不要编造具体数字，也不要回答"请查阅"之类的话，只输出这段假设原文。\n\n'
    "问题：{query}\n\n假设原文片段："
)


def settings():
    saved = (db.get_setting("rag", None) or {}).get("hyde") or {}
    out = dict(config.HYDE)
    for k, v in saved.items():
        if k in out:
            out[k] = v
    return out


def enabled():
    """HyDE 是否可用：开关打开 + 外部大模型可用（内置抽取式生成器无法凭空写假设文档）。"""
    if not settings().get("enabled"):
        return False
    from . import llm

    st = llm.status()
    return bool(st.get("hasApiKey")) and st.get("provider") != "local"


def generate(query):
    """生成假设文档。失败返回 None（调用方据此回退）。"""
    from . import llm

    st = settings()
    try:
        out = llm.complete(
            messages=[
                {
                    "role": "system",
                    "content": "你只输出假设的知识库原文片段，不输出任何解释。",
                },
                {"role": "user", "content": HYPOTHESIS_PROMPT.format(query=query)},
            ],
            fallback_text="",
            max_tokens=int(st.get("maxTokens") or 220),
            temperature=float(st.get("temperature") or 0.1),
        )
    except Exception:
        return None
    text = (out.get("text") or "").strip()
    if out.get("provider") == "local" or not text:
        return None  # 内置生成器产出的是抽取式答案，不适合当假设文档
    return text[:1200]


def augmented_vector(query, provider):
    """返回 (向量, meta)。

    开启时：把假设文档向量与原问题向量按 blend 加权后再 L2 归一化；
    关闭 / 生成失败时：等价于 embedder.embed_query(query)，行为与改造前一致。
    """
    meta = {"used": False, "hypothesis": None}
    if not enabled():
        return embedder.embed_query(query, provider)["vector"], meta

    hypo = generate(query)
    if not hypo:
        return embedder.embed_query(query, provider)["vector"], meta

    vq = embedder.embed_query(query, provider)["vector"]
    vh = embedder.embed_query(hypo, provider)["vector"]
    if not vq or not vh or len(vq) != len(vh):
        return vq, meta

    blend = float(settings().get("blend") or 0.5)
    merged = [blend * a + (1 - blend) * b for a, b in zip(vh, vq)]
    merged = embedder.l2norm(merged)
    return merged, {"used": True, "hypothesis": hypo, "blend": blend}


def describe():
    st = settings()
    return {
        "enabled": bool(st.get("enabled")),
        "active": enabled(),
        "blend": st.get("blend"),
        "maxTokens": st.get("maxTokens"),
        "note": "需要外部大模型：内置抽取式生成器依赖检索结果，无法凭空产出假设文档；"
        "未配置时开关即使打开也不会生效（保证零依赖行为不变）。",
    }
