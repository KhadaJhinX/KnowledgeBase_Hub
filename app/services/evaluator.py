"""RAG 效果评测（RAGAS 风格）—— 把"感觉不错"变成"可量化、可回归、可定位"。

对照课件第十四章：一次问答拆成四要素 Question / Contexts / Answer / Ground Truth，
再从「检索侧 + 生成侧 + 证据一致性」打分。

    Context Precision   检索到的切片里有用内容占比 → 低说明证据不干净（噪声多）
    Context Recall      参考答案中的要点是否被检索到 → 低说明检索没召回（错失切片）
    Faithfulness        答案陈述能否被上下文支撑 → 低说明模型在编（幻觉）
    Answer Relevancy    答案是否真正回答了问题 → 低说明跑题或废话
    Answer Correctness  与参考答案的吻合度 → 低说明答非所问或表述发散

两种评分模式（自动选择，失败互降）：
    heuristic  本地启发式（零依赖、离线可用）：词项重叠 + 排序加权 + 分句支撑判定
    llm        LLM-as-a-judge（需外部大模型）：按课件口径逐项判分，更贴近语义质量

定位问题的用法（课件 Bad Case 三案例）：
    Faithfulness 低 + CtxRecall 低  → 检索问题：切片太大/被 RRF 过滤/被重排过滤
    CtxPrecision 低                 → 噪声问题：无关切片进了提示词，考虑精排或减小切片
    四项都不低但 Correctness 低     → 提示词问题：回答太啰嗦太散，改生成提示词
"""

import re

from ..core.text import is_stopword, round4, tokenize
from . import embedder

_SENT_SPLIT = re.compile(r"[。！？；;\n]+")


def _terms(text):
    return [t for t in tokenize(text or "") if not is_stopword(t)]


def _term_set(text):
    return set(_terms(text))


def split_sentences(text):
    return [s.strip() for s in _SENT_SPLIT.split(text or "") if s.strip()]


# ------------------------------------------------------------------ 检索侧
def context_precision(contexts, ground_truth, rel_threshold=0.15):
    """RAGAS 口径的排序加权精确率：CP = 1/|相关| * Σ_k (precision@k * rel_k)。

    排名越靠前的切片若是噪声，惩罚越大 —— 因此"精确率"不只是数量占比。
    """
    if not contexts:
        return 0.0
    gt = _term_set(ground_truth)
    if not gt:
        return 0.0
    rels = []
    for c in contexts:
        ct = _term_set(c)
        rels.append(len(gt & ct) / len(gt) if ct else 0.0)
    relevant = [r for r in rels if r > rel_threshold]
    if not relevant:
        return 0.0
    total, cum = 0.0, 0
    for i, r in enumerate(rels):
        if r > rel_threshold:
            cum += 1
            total += (cum / (i + 1)) * r
    return total / len(relevant)


def context_recall(contexts, ground_truth):
    """参考答案的实词要点被上下文覆盖的比例。"""
    gt = _term_set(ground_truth)
    if not gt:
        return 0.0
    covered = set()
    for c in contexts:
        covered |= _term_set(c)
    return len(gt & covered) / len(gt)


# ------------------------------------------------------------------ 生成侧
def faithfulness(answer, contexts, support_threshold=0.5):
    """答案分句后，能被上下文支撑的句子占比（本地启发式）。"""
    sents = split_sentences(answer)
    if not sents:
        return 0.0
    ctx = set()
    for c in contexts:
        ctx |= _term_set(c)
    ok = 0
    for s in sents:
        st = _term_set(s)
        if not st:
            ok += 1  # 标题、纯引导句不算幻觉
            continue
        if len(st & ctx) / len(st) >= support_threshold:
            ok += 1
    return ok / len(sents)


def answer_relevancy(question, answer):
    """答案实词对问题实词的覆盖率，含啰嗦惩罚（对齐课件案例二）。"""
    qt = _term_set(question)
    at = _term_set(answer)
    if not qt or not at:
        return 0.0
    cov = len(qt & at) / len(qt)
    # 答案过长会稀释要点集中度：超过 8 倍问题长度后线性扣分，最多扣 20%
    ratio = len(answer or "") / max(1, len(question or ""))
    penalty = 0.0 if ratio <= 8 else min(0.2, (ratio - 8) * 0.02)
    return max(0.0, cov - penalty)


def answer_correctness(answer, ground_truth):
    """与参考答案的吻合度：要点覆盖率为主，F1 与语义相似为辅。

    ⚠️ 不能用纯 F1 当正确性：系统答案通常比人工参考答案长得多（会带上下文与出处），
    精确率被长度严重稀释，导致"答对了却只得 0.2 分"。因此以
    「参考答案要点被答案覆盖的比例」为主项 —— 答案说到了要点就该得分，
    啰嗦由 answer_relevancy 的冗长惩罚单独扣分，避免一处错误惩罚两次。
    """
    a = _terms(answer)
    g = _terms(ground_truth)
    if not a or not g:
        return 0.0
    sa, sg = set(a), set(g)
    inter = len(sa & sg)
    p = inter / len(sa)
    r = inter / len(sg)
    f1 = (2 * p * r / (p + r)) if (p + r) else 0.0
    try:
        sem = max(
            0.0,
            embedder.cosine(embedder.hash_embed(_tf(a)), embedder.hash_embed(_tf(g))),
        )
    except Exception:
        sem = f1
    return 0.45 * r + 0.25 * f1 + 0.30 * sem


def _tf(terms):
    tf = {}
    for t in terms:
        tf[t] = tf.get(t, 0) + 1
    return tf


# ------------------------------------------------------------------ LLM 裁判
def _llm_available():
    from . import llm

    st = llm.status()
    return st.get("provider") != "local" and bool(st.get("hasApiKey"))


def _ask_llm(prompt, default=None):
    from . import llm

    try:
        out = llm.complete(
            messages=[
                {
                    "role": "system",
                    "content": "你是严格的评测裁判，只输出 JSON，不输出解释。",
                },
                {"role": "user", "content": prompt},
            ],
            fallback_text="",
            max_tokens=400,
            temperature=0,
        )
        if out.get("provider") == "local":
            return default
        import json

        m = re.search(r"\{[\s\S]*\}", out.get("text") or "")
        if not m:
            return default
        return json.loads(m.group(0))
    except Exception:
        return default


def llm_judge(question, answer, contexts, ground_truth):
    """LLM-as-a-judge：对四项指标各打 0~1 分。任一项缺失时回退启发式。"""
    ctx_text = "\n\n".join(f"[{i + 1}] {c[:600]}" for i, c in enumerate(contexts[:6]))
    prompt = (
        "请对一次检索增强问答打分，输出 JSON："
        '{"faithfulness":0-1,"contextPrecision":0-1,"contextRecall":0-1,'
        '"answerRelevancy":0-1,"answerCorrectness":0-1,"reason":"一句话定位问题"}\n\n'
        f"问题：{question}\n\n参考答案：{ground_truth}\n\n"
        f"检索到的上下文：\n{ctx_text}\n\n系统答案：{answer[:1200]}"
    )
    j = _ask_llm(prompt)
    if not isinstance(j, dict):
        return None
    keys = [
        "faithfulness",
        "contextPrecision",
        "contextRecall",
        "answerRelevancy",
        "answerCorrectness",
    ]
    out = {}
    for k in keys:
        try:
            out[k] = min(1.0, max(0.0, float(j.get(k))))
        except Exception:
            return None
    out["reason"] = str(j.get("reason") or "")[:200]
    return out


# ------------------------------------------------------------------ 单条评测
def evaluate_case(question, answer, contexts, ground_truth, mode="auto"):
    """评估一条样本。

    @param mode auto | heuristic | llm
    @returns {'scores': {...}, 'mode': ..., 'diagnosis': ...}
    """
    contexts = [c for c in (contexts or []) if c]
    use_llm = (mode == "llm") or (mode == "auto" and _llm_available())

    scores = {
        "contextPrecision": round4(context_precision(contexts, ground_truth), 4),
        "contextRecall": round4(context_recall(contexts, ground_truth), 4),
        "faithfulness": round4(faithfulness(answer, contexts), 4),
        "answerRelevancy": round4(answer_relevancy(question, answer), 4),
        "answerCorrectness": round4(answer_correctness(answer, ground_truth), 4),
    }
    used = "heuristic"
    reason = ""
    if use_llm:
        j = llm_judge(question, answer, contexts, ground_truth)
        if j:
            scores = {
                "contextPrecision": round4(j["contextPrecision"], 4),
                "contextRecall": round4(j["contextRecall"], 4),
                "faithfulness": round4(j["faithfulness"], 4),
                "answerRelevancy": round4(j["answerRelevancy"], 4),
                "answerCorrectness": round4(j["answerCorrectness"], 4),
            }
            used = "llm"
            reason = j.get("reason") or ""
        else:
            reason = "LLM 裁判不可用，已回退本地启发式评分"

    return {
        "scores": scores,
        "overall": round4(sum(scores.values()) / len(scores), 4),
        "mode": used,
        "diagnosis": reason or diagnose(scores),
    }


def diagnose(scores):
    """按课件 Bad Case 三案例给出定位结论。"""
    f = scores["faithfulness"]
    cr = scores["contextRecall"]
    cp = scores["contextPrecision"]
    ac = scores["answerCorrectness"]
    tips = []
    if cr < 0.5:
        tips.append(
            "召回不足：关键切片未进入候选（检查切片大小 / RRF 融合 / 重排过滤）"
        )
    if cp < 0.5 and cr >= 0.5:
        tips.append("噪声偏多：有用切片被无关切片稀释（减小切片或启用精排）")
    if f < 0.6:
        tips.append(
            "忠实度低：答案存在上下文未支撑的陈述（收紧提示词 / 降低温度 / 允许拒答）"
        )
    if cr >= 0.6 and cp >= 0.6 and f >= 0.6 and ac < 0.6:
        tips.append("证据没问题但吻合度低：回答太啰嗦或要点发散（修改生成提示词）")
    return "；".join(tips) or "各项均衡，无明显短板"


def aggregate(results):
    if not results:
        return {"count": 0, "average": {}, "overall": 0}
    keys = [
        "contextPrecision",
        "contextRecall",
        "faithfulness",
        "answerRelevancy",
        "answerCorrectness",
    ]
    avg = {
        k: round4(sum(r["scores"][k] for r in results) / len(results), 4) for k in keys
    }
    return {
        "count": len(results),
        "average": avg,
        "overall": round4(sum(r["overall"] for r in results) / len(results), 4),
        "mode": results[0].get("mode"),
        "weakest": min(avg, key=lambda k: avg[k]),
    }
