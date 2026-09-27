"""提示词编排与答案生成（Composer）。

  - build_prompt        ：为远端大模型编排严谨的 RAG 提示词（严格约束「仅依据授权资料作答」）
  - build_local_answer  ：内置抽取式生成器，在无外部大模型时产出结构化的可读答案
  - build_denied_notice ：权限受限提示块

对齐 Node 参考实现 legacy-node/server/services/composer.js。抽取式生成的句级打分、
去重阈值（0.62 词覆盖率）与表格收集逻辑保持一致，保证答案结构可预期。
"""

import re

from ..core.text import is_stopword, split_sentences, tokenize
from . import embedder

SYSTEM_PROMPT = """你是企业知识库智能助手「知源」。你必须严格遵守以下铁律：

1. 只能依据【已授权知识片段】作答，严禁编造、严禁引入外部常识之外的事实性结论。
2. 若已授权片段不足以回答，必须明确说明"现有授权资料不足"，并给出可执行的建议（如联系知识管理员补充文档）。
3. 严禁推测、复述或暗示任何【未授权知识单元】的具体内容，即使你从上下文猜测到答案也不得输出。
4. 引用资料时使用 [1][2] 编号标记，编号必须与【已授权知识片段】一致。
5. 输出使用简体中文 Markdown：结论先行，要点分条，必要时用表格呈现标准/额度类信息。
6. 涉及金额、比例、时效等关键数据时保持与原文完全一致，不得四舍五入或改写单位。"""


def build_prompt(
    question, hits, denied=None, history=None, user=None, faq=None, kg=None
):
    ctx = "\n\n---\n\n".join(
        f"【片段 {i + 1}】《{h['documentTitle']}》{('（章节：' + h['heading'] + '）') if h.get('heading') else ''}\n{h['content']}"
        for i, h in enumerate(hits or [])
    )
    history_text = "\n".join(
        f"{'用户' if m.get('role') == 'user' else '助手'}：{str(m.get('content'))[:300]}"
        for m in (history or [])[-6:]
    )
    blocks = [
        f"【当前用户】{(user or {}).get('displayName') or '未知'}｜部门：{(user or {}).get('departmentName') or '未分配'}"
        f"｜角色：{'、'.join((user or {}).get('roleNames') or []) or '无'}",
        f"【最近对话】\n{history_text}" if history_text else "",
        f"【FAQ 标准应答参考】\n{faq['answer']}" if faq else "",
        # 知识图谱提纯：把长切片压缩为「实体—关系—实体」的短事实放在片段之前，
        # 让模型先看到干净的逻辑骨架，再读原文细节（降低事实归因错误）
        (
            f"【知识图谱关键事实】（由已授权片段自动提纯，仅含原文明确出现的关系）\n{kg['text']}"
            if kg and kg.get("text")
            else ""
        ),
        f"【已授权知识片段】\n{ctx or '（无）'}",
        (
            f"【权限拦截说明】本次召回中有 {len(denied)} 个知识单元因数据权限不可访问，回答中禁止出现其任何内容。"
            if denied
            else ""
        ),
        f"【用户提问】{question}",
    ]
    user_block = "\n\n".join(b for b in blocks if b)
    return {
        "messages": [
            {"role": "system", "content": SYSTEM_PROMPT},
            {"role": "user", "content": user_block},
        ],
        "systemPrompt": SYSTEM_PROMPT,
        "userBlock": user_block,
    }


# ------------------------------------------------------------ 本地抽取式生成
TABLE_HINT = re.compile(r"^\s*\|.*\|\s*$")


def collect_table_blocks(hits):
    tables = []

    def flush(buf_ref, doc_title):
        # 文档标题显式传参，而不是从闭包捕获循环变量 h —— 后者在循环里是「晚绑定」，
        # 一旦 flush 被异步/延后调用就会拿到最后一轮的 h（ruff B023 正是盯这个）
        if len(buf_ref) >= 3:
            tables.append({"doc": doc_title, "lines": list(buf_ref)})
        buf_ref.clear()

    for h in hits:
        title = h["documentTitle"]
        buf = []
        for line in str(h["content"]).split("\n"):
            if TABLE_HINT.match(line):
                buf.append(line.strip())
            else:
                flush(buf, title)
        flush(buf, title)
    # 去重（同一表格可能在多个切片重复出现）
    seen = set()
    out = []
    for t in tables:
        key = "|".join(t["lines"])[:120]
        if key in seen:
            continue
        seen.add(key)
        out.append(t)
    return out


def score_sentence(sentence, query_terms, idf_map, focus_terms=None):
    """句子级相关性打分。

    - 命中查询词的 IDF 加权覆盖率为主，词长加成抑制单字噪声
    - 聚焦词（高 IDF 长词）命中作为排序加成，而非硬性门槛
      （中文二元切分会产出「品破/鲜食」这类跨词边界碎片，硬过滤会误杀有效句子）
    """
    focus_terms = focus_terms or set()
    if not sentence or len(sentence) < 6:
        return {"score": 0.0, "hits": 0, "focus": 0}
    toks = [t for t in tokenize(sentence) if not is_stopword(t)]
    if not toks:
        return {"score": 0.0, "hits": 0, "focus": 0}
    sset = set(toks)
    hit = 0.0
    hit_terms = 0
    focus_hits = 0
    total = 0.0
    for q in query_terms:
        w = idf_map.get(q, 1)
        total += w
        if q in sset:
            # 多字词更像真实语义单元，单字命中打折
            hit += w * (1.25 if len(q) > 1 else 0.8)
            hit_terms += 1
            if q in focus_terms:
                focus_hits += 1
    coverage = (hit / total) if total else 0.0
    density = hit / (len(toks) ** 0.5)
    len_penalty = 1 / (1 + max(0, len(sentence) - 220) / 400)
    # 内容过短且仅命中 1 个查询词的句子多为标题/表格碎片，降权处理
    frag_penalty = (
        0.35 if (len(re.sub(r"\s", "", sentence)) < 16 and hit_terms <= 1) else 1
    )
    focus_bonus = 1 + min(0.35, focus_hits * 0.12)
    return {
        "score": (coverage * 2.4 + density * 0.5)
        * len_penalty
        * frag_penalty
        * focus_bonus,
        "hits": hit_terms,
        "focus": focus_hits,
    }


_LIST_MARKER_1 = re.compile(r"^\s*\d+\s*[.、)）]\s*")
_LIST_MARKER_2 = re.compile(r"^\s*[（(]\s*\d+\s*[)）]\s*")
_LIST_MARKER_3 = re.compile(r"^\s*第[一二三四五六七八九十百千零〇\d]+[条章节]\s*")


def strip_list_marker(s):
    """去掉句子开头的列表/条款编号，输出更接近叙述性答复。"""
    s = str(s)
    s = _LIST_MARKER_1.sub("", s)
    s = _LIST_MARKER_2.sub("", s)
    s = _LIST_MARKER_3.sub("", s)
    return s.strip()


def token_overlap_ratio(a, b):
    sa = set(tokenize(a))
    sb = set(tokenize(b))
    if not sa or not sb:
        return 0.0
    inter = sum(1 for t in sa if t in sb)
    return inter / min(len(sa), len(sb))


_NOISE_ONLY = re.compile(r"^[\s|:：\-—_=*#.·]+$")
_NOISE_META = re.compile(r"^(附则|目录|修订记录|版本|生效日期|签署|盖章)[\s:：]")
_HEAD_NUM1 = re.compile(r"^[#\s]*[一二三四五六七八九十\d]+[、.．]")
_HEAD_NUM2 = re.compile(r"^第[一二三四五六七八九十百千零〇\d]+[章节条款]")
_HEAD_NUM3 = re.compile(r"^[#\s]*[（(][一二三四五六七八九十\d]+[)）]")


def is_heading_like(t):
    """章节标题行：如「三、生鲜食品破损如何申请退款（标准流程）」「第二章 薪酬结构」。"""
    if len(t) > 40:
        return False
    if _HEAD_NUM1.match(t) or _HEAD_NUM2.match(t) or _HEAD_NUM3.match(t):
        return True
    # 无标点的短句（多为抽出的标题或眉批）
    if len(t) <= 16 and not re.search(r"[，。！？；：、,.]", t):
        return True
    return False


def is_noise_sentence(s):
    t = s.strip()
    if not t:
        return True
    if _NOISE_ONLY.match(t):
        return True
    if _NOISE_META.match(t) and len(t) < 24:
        return True
    if TABLE_HINT.match(t):
        return True
    if is_heading_like(t):
        return True
    # 断句残片：以收尾类标点开头（表格单元/折行断裂产生）
    if re.match(r'^[，。、；：）)】》"”]', t):
        return True
    if " / " in t:
        return True
    return False


def build_local_answer(
    question, hits, denied=None, user=None, faq=None, history=None, kg=None
):
    """生成结构化答案 -> {'markdown', 'blocks'}

    kg={'rows': [...], 'text': '...'} 为可选的知识图谱提纯结果：
    命中三元组的句子会获得额外加权，让"原文明确陈述的关键事实"优先进入核心结论，
    这正是课件里用图谱解决"噪声干扰导致事实归因错误"的用法。kg 为空时行为完全不变。
    """
    denied = denied or []
    kg_rows = (kg or {}).get("rows") or []
    # 图谱证据源：命中即加分（用 tail 与原始句双向包含判断，避免截断造成漏判）
    kg_sources = []
    for r in kg_rows:
        for s in (r.get("tail"), r.get("sentence")):
            if s and len(s) >= 4:
                kg_sources.append(s)
    if not hits:
        return {
            "markdown": "\n".join(
                [
                    "很抱歉，**当前知识库中没有检索到与您问题匹配的授权资料**。",
                    "",
                    "您可以尝试：",
                    "1. 换用更具体的业务关键词重新提问（例如带上制度名称、业务环节）；",
                    "2. 确认该制度是否已由知识管理员导入知识库；",
                    "3. 联系所在部门的知识管理员补充对应文档。",
                    "",
                    "> 本次提问已自动记入「知识缺口清单」，知识管理员将据此评估补充文档。",
                ]
            ),
            "blocks": {"sections": []},
        }

    # 按分词顺序去重（对齐 Node 的 [...new Set(...)]）；顺序会影响 IDF 同分词的稳定排序结果
    query_terms = list(
        dict.fromkeys(t for t in tokenize(question) if not is_stopword(t))
    )
    idf_map = {t: embedder.idf(t) for t in query_terms}
    # 只保留语料中真实存在的查询词参与加权：不在库中的词 IDF 虚高，会稀释全部句子的覆盖率
    present_terms = sorted(
        [t for t in query_terms if embedder.df_of(t) > 0],
        key=lambda t: -(idf_map.get(t) or 0),
    )
    # 聚焦词：IDF 最高的 3 个实词
    focus_terms = set(present_terms[:3])

    # 1) 句池 + 打分
    out = []
    min_hit_terms = 2 if len(query_terms) >= 3 else 1
    for hi, h in enumerate(hits):
        rank_boost = 1 + (len(hits) - hi) * 0.03
        for s in split_sentences(h["content"]):
            if is_noise_sentence(s):
                continue
            r = score_sentence(
                s, present_terms if present_terms else query_terms, idf_map, focus_terms
            )
            if r["score"] <= 0.05 or r["hits"] < min_hit_terms:
                continue
            kg_bonus = 0.0
            for src in kg_sources:
                if src in s or s in src:
                    kg_bonus = 0.35
                    break
            out.append(
                {
                    "text": strip_list_marker(s),
                    "score": (r["score"] + kg_bonus) * rank_boost,
                    "hitTerms": r["hits"],
                    "hitIndex": hi,
                    "kgBoost": bool(kg_bonus),
                    "doc": h["documentTitle"],
                    "heading": h.get("heading"),
                }
            )
    out.sort(key=lambda x: -x["score"])
    pool = out

    # 2) 去重选取
    picked = []
    for cand in pool:
        if len(picked) >= 7:
            break
        if any(token_overlap_ratio(p["text"], cand["text"]) > 0.62 for p in picked):
            continue
        picked.append(cand)

    # 3) 段落组织
    primary_docs = list(dict.fromkeys(h["documentTitle"] for h in hits))[:3]
    lines = []
    if faq:
        lines += ["根据已发布的 FAQ 标准应答，为您解答：", "", faq["answer"], ""]
    else:
        lines += [
            f"已从知识库中检索到 {len(hits)} 个**您有权访问**的知识单元，"
            f"结合{'、'.join('《' + t + '》' for t in primary_docs)}为您整理如下：",
            "",
        ]

    if kg_rows:
        lines += ["**关键事实**（由知识图谱提纯，均可在下方原文中溯源）", ""]
        for r in kg_rows[:4]:
            lines.append(f"- {r['head']} —{r['relationCN']}→ {r['tail']}")
        lines.append("")

    if picked:
        lines += ["**核心结论**", ""]
        for c in picked[:3]:
            lines.append(f"- {trim_end(c['text'])} [{c['hitIndex'] + 1}]")
        lines.append("")

    rest = picked[3:]
    if rest:
        lines += ["**详细说明**", ""]
        for i, r in enumerate(rest):
            lines.append(f"{i + 1}. {trim_end(r['text'])} [{r['hitIndex'] + 1}]")
        lines.append("")

    # 4) 表格增强（额度/标准类信息）
    tables = collect_table_blocks(hits)[:2]
    if tables:
        lines += ["**关键标准速查**", ""]
        for t in tables:
            rows = [l for l in t["lines"] if not re.match(r"^\s*\|[\s:|-]+\|\s*$", l)]
            lines.append(f"> 来源：《{t['doc']}》")
            lines.append("")
            lines.append("\n".join(rows))
            lines.append("")

    # 5) 多轮上下文衔接
    if history and picked:
        prev_q = next((m for m in reversed(history) if m.get("role") == "user"), None)
        if prev_q and prev_q.get("content") and len(question) < 18:
            lines[0:0] = [
                f"（承接上一轮关于「{str(prev_q['content'])[:24]}」的提问）",
                "",
            ]

    # 6) 权限受限提示
    if denied:
        lines.append(build_denied_notice(denied))

    if not picked:
        lines += [
            "检索到的授权资料与您的提问相关性偏低，暂时无法给出确切结论。",
            "",
            "> 该问题已记入知识缺口清单，建议知识管理员补充对应文档后再次提问。",
        ]
        if denied:
            lines.append(build_denied_notice(denied))

    return {
        "markdown": "\n".join(lines).strip(),
        "blocks": {"conclusions": len(picked), "tables": len(tables)},
    }


def trim_end(s):
    return re.sub(r"\s+", " ", str(s)).strip()


def build_denied_notice(denied):
    """权限缺失安全提示气泡。"""
    titles = list(
        dict.fromkeys(d["documentTitle"] for d in denied if d.get("documentTitle"))
    )
    lst = (
        f"涉及知识单元：{'、'.join('《' + t + '》' for t in titles)}"
        if titles
        else "涉及受限知识单元"
    )
    return "\n".join(
        [
            "",
            f"> ⚠️ **权限提示**：检测到 {len(denied)} 条与您提问相关的参考资料，但您当前所属**部门 / 角色无权查阅**该内容。",
            "> ",
            f"> {lst}。",
            "> 相关内容已按四维数据权限规则（全局 / 部门 / 角色 / 个人）强制过滤，**不会出现在回答中**。如需查阅，请联系知识管理员申请授权。",
        ]
    )


def build_citations(hits, denied):
    """生成引用溯源卡片。未授权内容零泄漏：blocked 项不返回任何正文。"""
    allowed = [
        {
            "index": i + 1,
            "kind": "allowed",
            "chunkId": h["chunkId"],
            "documentId": h["documentId"],
            "documentTitle": h["documentTitle"],
            "documentCode": h.get("documentCode") or "",
            "category": h.get("category") or "",
            "heading": h.get("heading"),
            "score": h.get("score"),
            "relevance": h.get("relevance"),
            "vectorScore": h.get("vectorScore"),
            "keywordScore": h.get("keywordScore"),
            "keywordCoverage": h.get("keywordCoverage"),
            "excerpt": re.sub(r"\s+", " ", str(h.get("content") or ""))[:120],
            "aclReason": h.get("aclReason") or "",
        }
        for i, h in enumerate(hits or [])
    ]

    blocked = [
        {
            "index": i + 1,
            "kind": "denied",
            "chunkId": d["chunkId"],
            "documentId": d["documentId"],
            "documentTitle": d["documentTitle"],
            "documentCode": d.get("documentCode") or "",
            "category": d.get("category") or "",
            "heading": d.get("heading"),
            "score": d.get("score"),
            "aclReason": d.get("aclReason") or "",
            "excerpt": None,
        }
        for i, d in enumerate(denied or [])
    ]

    return {"allowed": allowed, "blocked": blocked}
