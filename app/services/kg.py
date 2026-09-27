"""轻量知识图谱（Knowledge Graph）—— 课件「知识图谱提纯」的零依赖落地。

要解决的问题（课件第十四章 Bad Case 案例三）：
    向量检索返回的是一整段切片。切片里同时夹着背景说明、其他操作、注意事项，
    模型容易把不同语境下的内容拼在一起，导致**事实归因错误** —— 例如原文写明
    "测量电阻前应断开电源并给电容放电，以防触电"，模型却把放电目的概括为
    "防止仪表损坏或读数不准"。

    图谱的做法是把长文本压缩成「实体 — 关系 — 实体」的短事实：
        电阻测量 --REQUIRES--> 断开电源
        电阻测量 --HAS_WARNING--> 防触电
    这些事实只保留原文明确出现的关系，既突出逻辑，又能反查原始切片提供证据。

两种抽取方式（可开关，默认关闭以保证基线行为不变）：
    local  规则抽取：**零依赖、离线可用**，用中文规章句式模式识别关系类型
            （限额 / 时限 / 比例 / 审批 / 禁止 / 前置条件 / 赔付 / 扣减 …），
            主体取所在小标题，客体取句子核心片段
    llm    模型抽取：按课件口径让 LLM 逐切片输出 Entities / Relations 的 JSON，
            失败自动回退规则抽取

存储：SQLite 的 kg_entities / kg_relations 两张表（不引入 Neo4j）。
     document_id 承担课件中 item_name 的作用 —— 隔离不同文档的同名实体。

权限：查询必须传入**已通过权限过滤的 chunk_id 集合**，未授权切片的三元组一律不返回，
     与主体检索保持同一套四维权限口径（未授权内容零泄漏）。
"""

import re

from .. import config, db
from ..core.security import now_iso, uid
from ..core.text import is_stopword, split_sentences, tokenize

# ------------------------------------------------------------------ 关系模式
# 顺序即优先级：一句命中多个模式时取第一个（更具体的模式放前面）
RELATION_PATTERNS = [
    ("LIMIT", r"(不得超过|不超过|上限|限额|最高不超过|最多)"),
    ("MIN", r"(不得少于|不低于|下限|至少)"),
    ("RATIO", r"(比例|百分之|‰)"),
    (
        "DEADLINE",
        r"(小时内|个工作日内|个工作日内|日内|日前|天内|日前提交|保留\s*\d+\s*(个月|年))",
    ),
    ("APPROVAL", r"(审批|批准|双签|签字|核准)"),
    ("PROHIBIT", r"(禁止|不得|不予|不允许|严禁)"),
    ("COMPENSATE", r"(赔付|补偿|赔偿|退款|报销)"),
    ("PENALTY", r"(扣减|处罚|追偿|解除劳动|警告|降职)"),
    ("REQUIRES", r"(须|应当|需经|需要|必须)"),
]

RELATION_CN = {
    "LIMIT": "限额",
    "MIN": "下限",
    "RATIO": "比例",
    "DEADLINE": "时限",
    "APPROVAL": "审批",
    "PROHIBIT": "禁止",
    "COMPENSATE": "赔付",
    "PENALTY": "处罚",
    "REQUIRES": "要求",
    "STEP": "步骤",
    "FACT": "事实",
}

# 小标题里的编号前缀（一、 / （二） / 1. / 1.1 ）
_HEAD_NOISE = re.compile(r"^[（(]?[一二三四五六七八九十\d]+[）).、\.]*\s*")
# 书名号引用，如《出差申请单》
_BOOK_REF = re.compile(r"《([^》]{2,20})》")
# 数值短语：500 元 / 15 分钟 / 90 天 / 5%
_VALUE = re.compile(
    r"\d[\d,.]*\s*(?:元|万元|天|个|分钟|小时|年|月|%|％|次|公里|元/晚|元/天)?"
)


def settings():
    saved = (db.get_setting("rag", None) or {}).get("kg") or {}
    out = dict(config.KG)
    for k, v in saved.items():
        if k in out:
            out[k] = v
    return out


def enabled():
    return bool(settings().get("enabled"))


def clean_heading(heading):
    """去掉层级前缀与小标题编号，得到可读的主体名。

    切片 heading 常是 "《文档名》 > 三、住宿费报销标准" 这样的路径，
    直接拿来当主体会得到一长串，因此先取最后一段再去掉编号。
    """
    h = (heading or "").strip()
    if ">" in h:
        h = h.split(">")[-1]
    h = _HEAD_NOISE.sub("", h).strip()
    return h[:40]


# 切片正文里的小标题行：## 三、住宿费报销标准 / 三、住宿费报销标准 / 1. 适用范围
_SECTION_LINE = re.compile(
    r"^\s*(?:#{1,6}\s*)?([一二三四五六七八九十]{1,3}\s*[、.]\s*\S.{0,28}|\d+(?:\.\d+)*\s*[、.]\s*\S.{0,28})\s*$",
    re.MULTILINE,
)
_TABLE_SEP = re.compile(r"^\s*\|[\s:|-]+\|\s*$")


def section_title_of(content):
    """从切片正文里找出所属小标题 —— 比 heading 字段更精确。

    heading 字段往往整段切片都是文档名（"差旅费用报销标准（2026 版）"），
    直接用它当主体会让所有三元组都挂在同一个 head 下，失去提纯意义。

    取**最后一个**小标题：切片是滑动窗口，开头常残留上一节内容，
    本节标题之后才是这一片真正讲的内容，因此最后一个更贴近本节主题。
    """
    found = None
    for line in (content or "").split("\n"):
        m = _SECTION_LINE.match(line)
        if not m:
            continue
        title = re.sub(r"^\s*#{1,6}\s*", "", m.group(1)).strip()
        # 排除编号列表项（"4. 未审批自行出差产生的费用，公司不予报销。"）：
        # 小标题不会以句号结尾，且通常较短
        if title.endswith(("。", "；", "！", "？", ".", "!", "?")) or len(title) > 24:
            continue
        found = title
    return clean_heading(found) if found else None


# ------------------------------------------------------------------ 规则抽取
def _match_relation(sentence):
    for rel, pat in RELATION_PATTERNS:
        if re.search(pat, sentence):
            return rel
    # 编号条目（1. 2. 3.）视为流程步骤
    if re.match(r"^\s*\d+[\.、]\s*\S", sentence):
        return "STEP"
    return None


_BREAK_BEFORE = re.compile(r"[，。；：、,;:（(]")


def _tail_of(sentence, max_len):
    """取句子核心片段作为客体：优先保留含数值的部分，且**不从半截词开始**。

    早期实现直接取"数值前 18 个字符"，会产出 "…假天数 = (当年剩余…" 这种断头片段。
    改为：短句整句返回；长句则把起点回退到最近的标点之后，保证读起来是完整短语。
    """
    s = re.sub(r"\s+", " ", sentence).strip()
    if len(s) <= max_len:
        return s
    m = _VALUE.search(s)
    if not m:
        return s[:max_len]
    # 从数值往前找最近的断句点，避免把词截断
    start = 0
    for bm in _BREAK_BEFORE.finditer(s, 0, m.start()):
        if bm.end() <= m.start() and m.start() - bm.end() <= max_len - 12:
            start = bm.end()
    frag = s[start : m.end() + 12].strip()
    if len(frag) < 8:  # 退化保护：宁可用整句开头
        frag = s[:max_len]
    return frag[:max_len]


def extract_from_chunk(document_id, chunk_id, heading, content, doc_title, seen=None):
    """从一个切片抽取 (实体列表, 关系列表)。纯规则、零依赖。

    @param seen 跨切片去重集合（由调用方持有，避免重叠窗口产生重复三元组）
    """
    st = settings()
    max_per = int(st.get("maxPerChunk") or 6)
    tail_len = int(st.get("maxTailLen") or 60)

    # 主体：正文里的小标题 > heading 字段 > 文档名
    subject = (
        section_title_of(content)
        or clean_heading(heading)
        or clean_heading(doc_title)
        or "本文件"
    )
    entities, relations = [], []
    seen = seen if seen is not None else set()

    def add_entity(name, etype, desc=None):
        name = (name or "").strip()
        if not name or len(name) > 40:
            return
        key = (name, etype)
        if key in seen:
            return
        seen.add(key)
        entities.append(
            {"name": name, "type": etype, "description": (desc or "")[:200]}
        )

    add_entity(doc_title, "document")
    if subject and subject != doc_title:
        add_entity(subject, "section")

    for ref in _BOOK_REF.findall(content or ""):
        add_entity(ref, "reference")
    for v in _VALUE.findall(content or "")[:6]:
        add_entity(v.strip(), "value")

    for sent in split_sentences(content or ""):
        s = sent.strip()
        if len(s) < 6 or _TABLE_SEP.match(s):
            continue
        # 垃圾过滤：文档标题行、与主体同名的行不应成为"事实"
        if s == (doc_title or "").strip() or s == subject:
            continue
        if (
            (doc_title or "")
            and s.startswith(doc_title)
            and len(s) <= len(doc_title) + 3
        ):
            continue

        # 表格行：原文里的额度/标准表是最有价值的事实，整行保留
        if s.startswith("|"):
            row = re.sub(r"\s*\|\s*", " | ", s).strip(" |")
            row = re.sub(r"\s+", " ", row)[:100]
            # 跳过表头行（无数字且较短，如 "等级 | 定义 | 首次响应时限"）
            if len(row) < 8 or (not _VALUE.search(row) and len(row) < 30):
                continue
            key = (subject, "FACT", row)
            if key not in seen:
                seen.add(key)
                relations.append(
                    {
                        "head": subject,
                        "relation": "FACT",
                        "tail": row,
                        "sentence": s[:200],
                    }
                )
            if len(relations) >= max_per:
                break
            continue

        rel = _match_relation(s)
        if not rel:
            continue
        # 垃圾过滤：过短或实词太少的片段（多为标题行残片）不构成"事实"
        if len(s) < 10 or len([t for t in tokenize(s) if not is_stopword(t)]) < 3:
            continue
        tail = _tail_of(s, tail_len)
        # 客体不能退化成文档名（或其残片）或主体自身
        if not tail or tail.strip() in {(doc_title or "").strip(), subject}:
            continue
        dt = (doc_title or "").strip()
        if dt and (
            tail.strip() in dt or (len(tail.strip()) >= 6 and tail.strip() in dt)
        ):
            continue
        key = (subject, rel, tail)
        if key in seen:
            continue
        seen.add(key)
        relations.append(
            {"head": subject, "relation": rel, "tail": tail, "sentence": s[:200]}
        )
        if len(relations) >= max_per:
            break

    # 跨切片去重：同一句话常被重叠窗口重复收录，这里做一次子串归并
    relations = _dedup_relations(relations)
    return entities, relations


def _dedup_relations(relations):
    """去掉 tail 互为子串的重复三元组（重叠切片导致的重复收录）。"""
    out = []
    for r in relations:
        dup = False
        for o in out:
            if o["head"] != r["head"] or o["relation"] != r["relation"]:
                continue
            a, b = o["tail"], r["tail"]
            if a in b or b in a:
                # 保留更长的（信息更完整）
                if len(b) > len(a):
                    o["tail"], o["sentence"] = b, r["sentence"]
                dup = True
                break
        if not dup:
            out.append(r)
    return out


# ------------------------------------------------------------------ 可选：LLM 抽取
LLM_PROMPT = (
    "从下面这段企业规章制度文本中抽取知识图谱三元组，只输出 JSON：\n"
    '{"entities":[{"name":"","type":"","description":""}],'
    '"relations":[{"head":"","relation":"","tail":""}]}\n'
    "要求：只使用原文明确出现的内容，不得臆造；relation 用中文简短动词或类别；"
    "每个数组最多 6 项。\n\n文本：\n{text}"
)


def extract_with_llm(text):
    """用外部大模型抽取（需已配置）。失败返回 None，由调用方回退规则抽取。"""
    from ..core.text import safe_json_parse
    from . import llm

    try:
        out = llm.complete(
            messages=[
                {"role": "system", "content": "你是知识图谱抽取器，只输出 JSON。"},
                {"role": "user", "content": LLM_PROMPT.format(text=text[:1200])},
            ],
            fallback_text="",
            max_tokens=600,
            temperature=0,
        )
    except Exception:
        return None
    if out.get("provider") == "local":
        return None
    data = safe_json_parse(out.get("text") or "", None)
    if not isinstance(data, dict):
        return None
    ents = [
        e for e in (data.get("entities") or []) if isinstance(e, dict) and e.get("name")
    ]
    rels = [
        r
        for r in (data.get("relations") or [])
        if isinstance(r, dict) and r.get("head") and r.get("tail")
    ]
    if not ents and not rels:
        return None
    return ents, rels


# ------------------------------------------------------------------ 构建
def build_for_document(document_id, chunks, doc_title=None, provider=None):
    """为一个文档重建图谱。chunks: [{id, heading, content}]"""
    if not enabled():
        return {"entities": 0, "relations": 0, "skipped": True}
    clear_document(document_id)
    st = settings()
    provider = provider or st.get("provider") or "local"
    max_per = int(st.get("maxPerChunk") or 6)
    now = now_iso()
    n_e = n_r = 0
    seen = set()  # 跨切片去重：重叠窗口会让同一句话出现在相邻切片里
    tail_seen = set()  # 同一事实被挂到不同小节时只保留一次

    for c in chunks:
        ents, rels = None, None
        if provider == "llm":
            try:
                got = extract_with_llm(c.get("content") or "")
                if got:
                    ents, rels = got
            except Exception:
                ents, rels = None, None
        if ents is None:
            ents, rels = extract_from_chunk(
                document_id,
                c.get("id"),
                c.get("heading"),
                c.get("content"),
                doc_title or "",
                seen,
            )

        for e in ents[:12]:
            try:
                db.run(
                    "INSERT INTO kg_entities(id,document_id,chunk_id,name,type,description,created_at) "
                    "VALUES(?,?,?,?,?,?,?)",
                    uid("kge"),
                    document_id,
                    c.get("id"),
                    str(e.get("name"))[:80],
                    str(e.get("type") or "entity")[:32],
                    (e.get("description") or "")[:200],
                    now,
                )
                n_e += 1
            except Exception as ex:
                print("[kg] 实体写入失败：", ex)
        for r in rels[:max_per]:
            # 跨切片/跨小节去重：同一句话被重叠窗口收录到不同 head 下时只保留一次
            tk = str(r.get("tail"))[:80]
            if tk in tail_seen:
                continue
            tail_seen.add(tk)
            try:
                db.run(
                    "INSERT INTO kg_relations(id,document_id,chunk_id,head,relation,tail,sentence,created_at) "
                    "VALUES(?,?,?,?,?,?,?,?)",
                    uid("kgr"),
                    document_id,
                    c.get("id"),
                    str(r.get("head"))[:80],
                    str(r.get("relation") or "FACT")[:32],
                    str(r.get("tail"))[:160],
                    (r.get("sentence") or "")[:200],
                    now,
                )
                n_r += 1
            except Exception as ex:
                print("[kg] 关系写入失败：", ex)
    return {"entities": n_e, "relations": n_r, "skipped": False}


def clear_document(document_id):
    db.run("DELETE FROM kg_entities WHERE document_id=?", document_id)
    db.run("DELETE FROM kg_relations WHERE document_id=?", document_id)


# ------------------------------------------------------------------ 查询
def query(question, allowed_chunk_ids=None, top_k=None):
    """检索与问题相关的图谱事实。

    @param allowed_chunk_ids 已通过权限过滤的切片 id 集合；None 表示不过滤（仅限内部诊断使用）
    @returns [{'head','relation','relationCN','tail','sentence','documentId','documentTitle','score'}]
    """
    if not enabled():
        return []
    st = settings()
    top_k = int(top_k or st.get("queryTopK") or 8)
    terms = list(dict.fromkeys(t for t in tokenize(question) if not is_stopword(t)))
    if not terms:
        return []

    rows = db.all_rows(
        "SELECT r.id, r.document_id, r.chunk_id, r.head, r.relation, r.tail, r.sentence, "
        "d.title AS doc_title FROM kg_relations r JOIN documents d ON d.id = r.document_id"
    )
    if allowed_chunk_ids is not None:
        allow = set(allowed_chunk_ids or [])
        rows = [r for r in rows if r["chunk_id"] in allow]
    if not rows:
        return []

    # 问题意图与关系类型的匹配加成：问"多少/几天/上限"时，限额与时限类事实应优先
    q = question or ""
    intent = {
        "LIMIT": 1 if re.search(r"(多少|上限|限额|标准|最高)", q) else 0,
        "DEADLINE": 1 if re.search(r"(多久|几天|时限|日内|小时|保留)", q) else 0,
        "RATIO": 1 if re.search(r"(比例|百分之|怎么算|核算)", q) else 0,
        "PROHIBIT": 1 if re.search(r"(禁止|不能|不准|不得)", q) else 0,
        "APPROVAL": 1 if re.search(r"(审批|谁批|批准|签字)", q) else 0,
        "COMPENSATE": 1 if re.search(r"(赔付|赔偿|补偿|退款)", q) else 0,
    }
    scored = []
    for r in rows:
        text = f"{r['head']} {r['tail']} {r['sentence'] or ''}"
        hit = sum(1 for t in terms if t in text)
        if not hit:
            continue
        score = hit + intent.get(r["relation"], 0) * 1.5
        scored.append(
            {
                "id": r["id"],
                "documentId": r["document_id"],
                "chunkId": r["chunk_id"],
                "documentTitle": r["doc_title"],
                "head": r["head"],
                "relation": r["relation"],
                "relationCN": RELATION_CN.get(r["relation"], r["relation"]),
                "tail": r["tail"],
                "sentence": r["sentence"],
                "score": round(score, 3),
            }
        )
    scored.sort(key=lambda x: -x["score"])
    return scored[:top_k]


def to_text(rows):
    """把三元组渲染成提示词片段：主语 --关系--> 客体（来源）。"""
    if not rows:
        return ""
    lines = [
        f"· {r['head']} —{r['relationCN']}→ {r['tail']}（来源：{r['documentTitle']}）"
        for r in rows
    ]
    return "\n".join(lines)


def stats():
    e = db.get("SELECT COUNT(*) AS c FROM kg_entities") or {}
    r = db.get("SELECT COUNT(*) AS c FROM kg_relations") or {}
    docs = db.get("SELECT COUNT(DISTINCT document_id) AS c FROM kg_relations") or {}
    return {
        "enabled": enabled(),
        "provider": settings().get("provider"),
        "entities": int(e.get("c") or 0),
        "relations": int(r.get("c") or 0),
        "documents": int(docs.get("c") or 0),
    }


def describe():
    st = settings()
    return {
        "enabled": bool(st.get("enabled")),
        "provider": st.get("provider"),
        "queryTopK": st.get("queryTopK"),
        "maxPerChunk": st.get("maxPerChunk"),
        "stats": stats(),
        "options": [
            {"value": "local", "label": "规则抽取（零依赖、离线可用）"},
            {"value": "llm", "label": "模型抽取（需外部大模型，失败回退规则）"},
        ],
        "note": "把长切片提纯为「实体—关系—实体」短事实，解决噪声干扰导致的事实归因错误；"
        "查询受四维权限约束，未授权切片的图谱事实不会返回。",
    }
