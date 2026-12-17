"""日志采集与看板服务。

  - 记录每轮问答审计流水（用户 / 耗时 / Token / 命中与拦截切片）
  - 聚合产出运营大盘指标：PV / UV、知识单元总量、高频提问榜、知识热度榜、
    Token 消耗趋势、响应延时分布、FAQ 缓存命中率、知识库覆盖率

对齐 Node 参考实现 legacy-node/server/services/metrics.js。
"""

from .. import db
from ..core.security import day_key, now_iso, uid
from ..core.text import round4
from ..utils.jstime import days_ago_iso, range_days
from ..utils.jstime import now as js_now
from .faq import normalize_question


def record_qa_log(entry):
    log_id = uid("qa")
    created = entry.get("createdAt") or now_iso()
    prompt = entry.get("promptTokens") or 0
    completion = entry.get("completionTokens") or 0
    db.run(
        "INSERT INTO qa_logs(id,conversation_id,user_id,department_id,role_ids,question,question_norm,answer,"
        "recall_ids,allowed_ids,denied_ids,citations,prompt_tokens,completion_tokens,total_tokens,"
        "latency_ms,retrieval_ms,gen_ms,top_score,status,faq_hit,llm_provider,created_at) "
        "VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        log_id,
        entry.get("conversationId"),
        entry.get("userId"),
        entry.get("departmentId"),
        _dumps(entry.get("roleIds") or []),
        str(entry.get("question") or "")[:2000],
        normalize_question(entry.get("question")),
        entry.get("answer"),
        _dumps(entry.get("recallIds") or []),
        _dumps(entry.get("allowedIds") or []),
        _dumps(entry.get("deniedIds") or []),
        _dumps(entry.get("citations") or []),
        prompt,
        completion,
        prompt + completion,
        entry.get("latencyMs") or 0,
        entry.get("retrievalMs") or 0,
        entry.get("genMs") or 0,
        entry.get("topScore") or 0,
        entry.get("status") or "ok",
        1 if entry.get("faqHit") else 0,
        entry.get("llmProvider"),
        created,
    )
    # 知识热度累计
    day = day_key(created)
    for doc_id in dict.fromkeys(entry.get("allowedDocIds") or []):
        db.run(
            "INSERT INTO doc_cite_stats(document_id, day, count) VALUES(?,?,1) "
            "ON CONFLICT(document_id, day) DO UPDATE SET count = count + 1",
            doc_id,
            day,
        )
    return log_id


def _dumps(v):
    import json

    return json.dumps(v, ensure_ascii=False)


def _loads(v, fb):
    import json

    try:
        out = json.loads(v or "null")
        return fb if out is None else out
    except Exception:
        return fb


def record_view(user_id, path, at=None):
    created = at or now_iso()
    db.run(
        "INSERT INTO page_views(id,user_id,path,day,created_at) VALUES(?,?,?,?,?)",
        uid("pv"),
        user_id,
        path or "/",
        day_key(created),
        created,
    )


def period_stats(since_iso_str):
    q = db.get(
        "SELECT COUNT(*) AS questions, COUNT(DISTINCT user_id) AS uv, "
        "COALESCE(SUM(total_tokens),0) AS tokens, COALESCE(AVG(latency_ms),0) AS avgLatency, "
        "COALESCE(SUM(faq_hit),0) AS faqHits, "
        "COALESCE(SUM(CASE WHEN status='permission_blocked' THEN 1 ELSE 0 END),0) AS blocked, "
        "COALESCE(SUM(CASE WHEN status IN ('no_hit','low_conf') THEN 1 ELSE 0 END),0) AS misses "
        "FROM qa_logs WHERE created_at >= ?",
        since_iso_str,
    )
    pv = db.get(
        "SELECT COUNT(*) AS c FROM page_views WHERE created_at >= ?", since_iso_str
    )
    questions = q["questions"] or 0
    return {
        "questions": questions,
        "uv": q["uv"],
        "pv": pv["c"],
        "tokens": q["tokens"],
        "avgLatency": round4(q["avgLatency"], 1),
        "faqHitRate": round4(q["faqHits"] / questions, 4) if questions else 0,
        "permissionBlocked": q["blocked"],
        "misses": q["misses"],
    }


def pv_trend(days=14):
    keys = range_days(days)
    rows = db.all_rows(
        "SELECT day, COUNT(*) AS pv, COUNT(DISTINCT user_id) AS uv FROM page_views WHERE day >= ? GROUP BY day",
        keys[0],
    )
    pm = {r["day"]: r for r in rows}
    login_rows = db.all_rows(
        "SELECT substr(created_at,1,10) AS day, COUNT(*) AS logins FROM audit_logs "
        "WHERE type='auth' AND action='login' AND created_at >= ? GROUP BY day",
        f"{keys[0]}T00:00:00.000Z",
    )
    lm = {r["day"]: r["logins"] for r in login_rows}
    return [
        {
            "day": k,
            "pv": (pm.get(k) or {}).get("pv", 0),
            "uv": (pm.get(k) or {}).get("uv", 0),
            "logins": lm.get(k, 0),
        }
        for k in keys
    ]


def question_trend(days=14):
    keys = range_days(days)
    rows = db.all_rows(
        "SELECT substr(created_at,1,10) AS day, COUNT(*) AS count, COALESCE(SUM(faq_hit),0) AS cacheHits, "
        "COALESCE(SUM(CASE WHEN status='permission_blocked' THEN 1 ELSE 0 END),0) AS blocked "
        "FROM qa_logs WHERE created_at >= ? GROUP BY day",
        f"{keys[0]}T00:00:00.000Z",
    )
    m = {r["day"]: r for r in rows}
    return [
        {
            "day": k,
            "count": (m.get(k) or {}).get("count", 0),
            "cacheHits": (m.get(k) or {}).get("cacheHits", 0),
            "blocked": (m.get(k) or {}).get("blocked", 0),
        }
        for k in keys
    ]


def top_questions(limit=10, days=30):
    return db.all_rows(
        "SELECT question_norm, COUNT(*) AS count, MAX(created_at) AS lastAt, MIN(created_at) AS firstAt, "
        "SUM(CASE WHEN status='cache_hit' THEN 1 ELSE 0 END) AS cacheHits, "
        "SUM(CASE WHEN status IN ('no_hit','low_conf') THEN 1 ELSE 0 END) AS misses, "
        "SUM(CASE WHEN status='permission_blocked' THEN 1 ELSE 0 END) AS blocked, "
        "(SELECT question FROM qa_logs q2 WHERE q2.question_norm = qa_logs.question_norm "
        " ORDER BY created_at DESC LIMIT 1) AS sample "
        "FROM qa_logs WHERE created_at >= ? AND question_norm IS NOT NULL AND question_norm <> '' "
        "GROUP BY question_norm ORDER BY count DESC LIMIT ?",
        days_ago_iso(days),
        limit,
    )


def top_cited_documents(limit=10, days=30):
    from datetime import timedelta

    day = (js_now() - timedelta(days=days)).strftime("%Y-%m-%d")
    return db.all_rows(
        "SELECT s.document_id, SUM(s.count) AS count, d.title, d.code, d.category "
        "FROM doc_cite_stats s LEFT JOIN documents d ON d.id = s.document_id "
        "WHERE s.day >= ? GROUP BY s.document_id ORDER BY count DESC LIMIT ?",
        day,
        limit,
    )


def token_trend(days=14):
    keys = range_days(days)
    rows = db.all_rows(
        "SELECT substr(created_at,1,10) AS day, COALESCE(SUM(prompt_tokens),0) AS promptTokens, "
        "COALESCE(SUM(completion_tokens),0) AS completionTokens, COALESCE(SUM(total_tokens),0) AS totalTokens "
        "FROM qa_logs WHERE created_at >= ? GROUP BY day",
        f"{keys[0]}T00:00:00.000Z",
    )
    m = {r["day"]: r for r in rows}
    return [
        m.get(k)
        or {"day": k, "promptTokens": 0, "completionTokens": 0, "totalTokens": 0}
        for k in keys
    ]


def latency_distribution(days=14):
    rows = db.all_rows(
        "SELECT latency_ms FROM qa_logs WHERE created_at >= ?", days_ago_iso(days)
    )
    buckets = [
        {"label": "<300ms", "min": 0, "max": 300, "count": 0},
        {"label": "300-800ms", "min": 300, "max": 800, "count": 0},
        {"label": "0.8-1.5s", "min": 800, "max": 1500, "count": 0},
        {"label": "1.5-3s", "min": 1500, "max": 3000, "count": 0},
        {"label": "3-6s", "min": 3000, "max": 6000, "count": 0},
        {"label": ">6s", "min": 6000, "max": float("inf"), "count": 0},
    ]
    for r in rows:
        ms = r["latency_ms"]
        for b in buckets:
            if b["min"] <= ms < b["max"]:
                b["count"] += 1
                break
    return [{"label": b["label"], "count": b["count"]} for b in buckets]


def coverage():
    total_docs = int(
        (
            db.get(
                "SELECT COUNT(*) AS c FROM documents WHERE status IN ('ready','disabled')"
            )
            or {}
        ).get("c")
        or 0
    )
    cited_docs = int(
        (
            db.get("SELECT COUNT(DISTINCT document_id) AS c FROM doc_cite_stats") or {}
        ).get("c")
        or 0
    )
    total_chunks = int((db.get("SELECT COUNT(*) AS c FROM chunks") or {}).get("c") or 0)
    cited_chunks = int(
        (
            db.get(
                "SELECT COUNT(DISTINCT json_each.value) AS c FROM qa_logs, json_each(qa_logs.allowed_ids) "
                "WHERE qa_logs.allowed_ids IS NOT NULL"
            )
            or {}
        ).get("c")
        or 0
    )
    return {
        "documentCoverage": round4(cited_docs / total_docs, 4) if total_docs else 0,
        "chunkCoverage": round4(min(1, cited_chunks / total_chunks), 4)
        if total_chunks
        else 0,
        "citedDocuments": cited_docs,
        "totalDocuments": total_docs,
        "citedChunks": cited_chunks,
        "totalChunks": total_chunks,
    }


def _count(sql):
    row = db.get(sql)
    return int(row["c"] or 0) if row else 0


def totals():
    return {
        "documents": _count(
            "SELECT COUNT(*) AS c FROM documents WHERE status <> 'draft'"
        ),
        "readyDocuments": _count(
            "SELECT COUNT(*) AS c FROM documents WHERE status='ready'"
        ),
        "disabledDocuments": _count(
            "SELECT COUNT(*) AS c FROM documents WHERE status='disabled'"
        ),
        "draftDocuments": _count(
            "SELECT COUNT(*) AS c FROM documents WHERE status='draft'"
        ),
        "chunks": _count("SELECT COUNT(*) AS c FROM chunks"),
        "terms": _count("SELECT COUNT(*) AS c FROM term_stats"),
        "users": _count("SELECT COUNT(*) AS c FROM users"),
        "activeUsers": _count("SELECT COUNT(*) AS c FROM users WHERE status='active'"),
        "roles": _count("SELECT COUNT(*) AS c FROM roles"),
        "departments": _count("SELECT COUNT(*) AS c FROM departments"),
        "aclEntries": _count("SELECT COUNT(*) AS c FROM doc_acl"),
        "faqs": _count("SELECT COUNT(*) AS c FROM faqs"),
        "faqPublished": _count("SELECT COUNT(*) AS c FROM faqs WHERE enabled=1"),
        "faqCandidatesPending": _count(
            "SELECT COUNT(*) AS c FROM faq_candidates WHERE status='pending'"
        ),
        "faqHits": _count("SELECT COALESCE(SUM(hit_count),0) AS c FROM faqs"),
        "gapsOpen": _count("SELECT COUNT(*) AS c FROM gaps WHERE status='open'"),
        "gapsTotal": _count("SELECT COUNT(*) AS c FROM gaps"),
        "conversations": _count("SELECT COUNT(*) AS c FROM conversations"),
        "qaLogs": _count("SELECT COUNT(*) AS c FROM qa_logs"),
        "auditLogs": _count("SELECT COUNT(*) AS c FROM audit_logs"),
    }


def dashboard(days=14):
    t = totals()
    week = period_stats(days_ago_iso(7))
    r = db.get(
        "SELECT COUNT(*) AS total, COALESCE(SUM(faq_hit),0) AS hits FROM qa_logs WHERE created_at >= ?",
        days_ago_iso(30),
    )
    return {
        "generatedAt": now_iso(),
        "totals": t,
        "today": period_stats(f"{day_key()}T00:00:00.000Z"),
        "week": week,
        "month": period_stats(days_ago_iso(30)),
        "pvTrend": pv_trend(days),
        "questionTrend": question_trend(days),
        "tokenTrend": token_trend(days),
        "latencyBuckets": latency_distribution(days),
        "topQuestions": top_questions(10, 30),
        "topCited": top_cited_documents(10, 30),
        "coverage": coverage(),
        "cache": {
            "hitRate": round4((r["hits"] / r["total"]), 4) if r["total"] else 0,
            "publishedFaqs": t["faqPublished"],
            "totalFaqHits": t["faqHits"],
        },
        "system": {
            "avgAnswerLatency": week["avgLatency"],
            "permissionBlocked7d": week["permissionBlocked"],
        },
    }


def query_qa_logs(user_id=None, status=None, days=30, limit=100, offset=0, keyword=""):
    cond, params = ["created_at >= ?"], [days_ago_iso(days)]
    if user_id:
        cond.append("user_id = ?")
        params.append(user_id)
    if status:
        cond.append("status = ?")
        params.append(status)
    if keyword:
        cond.append("(question LIKE ? OR answer LIKE ?)")
        params += [f"%{keyword}%", f"%{keyword}%"]
    rows = db.all_rows(
        f"SELECT * FROM qa_logs WHERE {' AND '.join(cond)} ORDER BY created_at DESC LIMIT ? OFFSET ?",
        *params,
        limit,
        offset,
    )
    return [
        {
            **r,
            "role_ids": _loads(r["role_ids"], []),
            "recall_ids": _loads(r["recall_ids"], []),
            "allowed_ids": _loads(r["allowed_ids"], []),
            "denied_ids": _loads(r["denied_ids"], []),
            "citations": _loads(r["citations"], []),
        }
        for r in rows
    ]


def audit_detail(log_id):
    row = db.get("SELECT * FROM audit_logs WHERE id=?", log_id)
    if not row:
        return None
    return {**row, "detail": _loads(row["detail"], {})}


def query_audit(type_=None, days=30, limit=100, offset=0, actor_id=None, keyword=""):
    cond, params = ["created_at >= ?"], [days_ago_iso(days)]
    if type_:
        cond.append("type = ?")
        params.append(type_)
    if actor_id:
        cond.append("actor_id = ?")
        params.append(actor_id)
    if keyword:
        cond.append("(action LIKE ? OR target LIKE ? OR actor_name LIKE ?)")
        params += [f"%{keyword}%"] * 3
    rows = db.all_rows(
        f"SELECT * FROM audit_logs WHERE {' AND '.join(cond)} ORDER BY created_at DESC LIMIT ? OFFSET ?",
        *params,
        limit,
        offset,
    )
    return [{**r, "detail": _loads(r["detail"], {})} for r in rows]
