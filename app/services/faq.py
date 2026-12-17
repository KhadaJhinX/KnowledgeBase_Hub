"""沉淀挖掘与 FAQ 缓存服务。

 1) 挖掘：对历史问答日志做语义去重 + 频次聚合，达到阈值自动生成候选 FAQ
 2) 审核：候选 FAQ 支持人工编辑采纳 / 驳回
 3) 发布：通过后打标上线并写入内存缓存（毫秒级命中）
 4) 缓存：新问答优先匹配 FAQ 缓存，命中直接返回标准答案，省去大模型调用

对齐 Node 参考实现 legacy-node/server/services/faq.js，含「单链语义聚合」聚类策略：
逐条与簇内任一历史成员比对，达标即归入，避免只比质心导致的语义漂移丢簇。
"""

import json
import re
import threading

from .. import config, db
from ..core.security import now_iso, uid
from ..core.text import clamp, is_stopword, round4, tokenize
from . import acl, embedder

# ------------------------------------------------------------ 问题归一化
POLITE = re.compile(
    r"^(?:请问一下|请问|麻烦问一下|麻烦|帮我|你好|您好|我想咨询一下|我想问一下|我想问|想问一下|咨询一下|请教一下|问一下)+"
)
# 归一化时剔除的标点/空白：中英文标点、全角符号与各类引号（含弯引号）
_STRIP_CHARS = " \t\n\r\f\v,，。.！!？?；;：:、\"'“”‘’（）()【】[]{}~～·"
_PUNCT_STRIP = re.compile("[" + re.escape(_STRIP_CHARS) + "]")
_VALIDATION = re.compile(r"[吗呢啊呀吧了的么]$")


def normalize_question(q):
    s = str(q if q is not None else "").lower()
    s = _PUNCT_STRIP.sub("", s)
    s = POLITE.sub("", s)
    return s[:120]


def core_key(q):
    n = normalize_question(q)
    return n[:-1] if _VALIDATION.search(n) else n


# ------------------------------------------------------------ FAQ 内存缓存
_cache_lock = threading.RLock()
_cache = {"byKey": {}, "list": [], "version": 0}
_qvec_memo = {}


def question_vector(text):
    key = core_key(text)
    with _cache_lock:
        if key in _qvec_memo:
            return _qvec_memo[key]
    vec = embedder.embed_query(text)["vector"]
    with _cache_lock:
        _qvec_memo[key] = vec
        if len(_qvec_memo) > 5000:
            _qvec_memo.clear()
    return vec


def refresh_cache():
    """重建 FAQ 缓存。

    一条 FAQ 不只缓存它的标准问法，还会把**来源候选聚类出的同簇问法**一并纳入。
    为什么要这样：短问句在本地哈希嵌入下的语义相似度本来就偏弱（"年假怎么算" 与
    "年假如何计算" 只有 0.25，甚至低于不相关的两句），靠调低阈值去覆盖变体只会引入误命中。
    而聚类样本是**用户真实问过的说法**，把它们直接作为缓存键既提高命中率又不损失精度。
    """
    rows = db.all_rows("SELECT * FROM faqs WHERE enabled=1")
    samples = {}
    try:
        for c in db.all_rows("SELECT id, sample_questions FROM faq_candidates"):
            samples[c["id"]] = _safe_arr(c["sample_questions"])
    except Exception:
        samples = {}
    with _cache_lock:
        _cache["byKey"].clear()
        _cache["list"] = []
    for r in rows:
        entry = {
            "faqId": r["id"],
            "question": r["question"],
            "answer": r["answer"],
            "hitCount": r["hit_count"],
            "docIds": _safe_arr(r["doc_ids"]),
            "category": r["category"],
        }
        vec = embedder.deserialize_vector(r["embedding"])
        if not vec:
            vec = question_vector(r["question"])
            db.run(
                "UPDATE faqs SET embedding=? WHERE id=?",
                embedder.serialize_vector(vec),
                r["id"],
            )
        texts = [{"text": r["question"], "vector": vec, "variant": False}]
        for s in samples.get(r["source_candidate"]) or []:
            s = str(s or "").strip()
            if s and s != r["question"]:
                texts.append({"text": s, "vector": None, "variant": True})
        seen = set()
        with _cache_lock:
            for t in texts:
                k = core_key(t["text"])
                if not k or k in seen:
                    continue
                seen.add(k)
                v = t["vector"] or question_vector(t["text"])
                item = {**entry, "variant": t["variant"], "matchedText": t["text"]}
                _cache["byKey"][k] = item
                _cache["list"].append({**item, "vector": v})
    with _cache_lock:
        _cache["version"] += 1
        return len(_cache["list"])


def _safe_arr(v):
    if isinstance(v, list):
        return v
    try:
        out = json.loads(v or "[]")
        return out if isinstance(out, list) else []
    except Exception:
        return []


def match_cache(question):
    """FAQ 缓存匹配（毫秒级） -> {'hit', 'score', 'entry'?, 'mode'?}"""
    key = core_key(question)
    with _cache_lock:
        exact = _cache["byKey"].get(key)
        if exact is not None:
            # variant：命中的是同一条 FAQ 的同簇问法（用户真实问过的另一种说法）
            mode = "variant" if exact.get("variant") else "exact"
            return {"hit": True, "score": 1, "entry": exact, "mode": mode}
        if not _cache["list"]:
            return {"hit": False, "score": 0}
        lst = list(_cache["list"])
    qv = question_vector(question)
    best = None
    for f in lst:
        if not f.get("vector"):
            continue
        s = embedder.cosine(qv, f["vector"])
        if best is None or s > best["score"]:
            best = {"score": s, "entry": f}
    if best and best["score"] >= config.FAQ["cacheHitScore"]:
        return {
            "hit": True,
            "score": round4(best["score"]),
            "entry": best["entry"],
            "mode": "semantic",
        }
    return {"hit": False, "score": round4(best["score"]) if best else 0}


def bump_hit(faq_id):
    db.run("UPDATE faqs SET hit_count = hit_count + 1 WHERE id=?", faq_id)


# ------------------------------------------------------------ 已发布 FAQ 管理
def publish(
    question, answer, category=None, doc_ids=None, source_candidate=None, actor=None
):
    faq_id = uid("faq")
    vec = question_vector(question)
    now = now_iso()
    db.run(
        "INSERT INTO faqs(id,question,answer,normalized,embedding,source_candidate,doc_ids,category,"
        "enabled,hit_count,published_by,published_at,created_at) VALUES(?,?,?,?,?,?,?,?,1,0,?,?,?)",
        faq_id,
        question,
        answer,
        core_key(question),
        embedder.serialize_vector(vec),
        source_candidate,
        json.dumps(doc_ids or [], ensure_ascii=False),
        category or None,
        (actor or {}).get("id"),
        now,
        now,
    )
    if source_candidate:
        db.run(
            "UPDATE faq_candidates SET status='published', reviewed_by=?, reviewed_at=?, updated_at=? WHERE id=?",
            (actor or {}).get("id"),
            now,
            now,
            source_candidate,
        )
    acl.write_audit(
        actor,
        "faq",
        "publish",
        faq_id,
        {"question": question, "sourceCandidate": source_candidate},
    )
    refresh_cache()
    return db.get("SELECT * FROM faqs WHERE id=?", faq_id)


def set_enabled(faq_id, enabled, actor):
    db.run("UPDATE faqs SET enabled=? WHERE id=?", 1 if enabled else 0, faq_id)
    acl.write_audit(actor, "faq", "enable" if enabled else "disable", faq_id, {})
    return refresh_cache()


def remove_faq(faq_id, actor):
    db.run("DELETE FROM faqs WHERE id=?", faq_id)
    acl.write_audit(actor, "faq", "delete", faq_id, {})
    return refresh_cache()


def list_faqs(keyword="", only_enabled=None):
    cond, params = [], []
    if keyword:
        cond.append("(question LIKE ? OR answer LIKE ?)")
        params += [f"%{keyword}%", f"%{keyword}%"]
    if only_enabled is not None:
        cond.append("enabled=?")
        params.append(1 if only_enabled else 0)
    where = f"WHERE {' AND '.join(cond)}" if cond else ""
    return db.all_rows(
        f"SELECT * FROM faqs {where} ORDER BY hit_count DESC, published_at DESC",
        *params,
    )


# ------------------------------------------------------------ 候选 FAQ 管理
def list_candidates(status=None, keyword=""):
    cond, params = [], []
    if status:
        cond.append("status=?")
        params.append(status)
    if keyword:
        cond.append("question LIKE ?")
        params.append(f"%{keyword}%")
    where = f"WHERE {' AND '.join(cond)}" if cond else ""
    rows = db.all_rows(
        f"SELECT * FROM faq_candidates {where} ORDER BY freq DESC, confidence DESC",
        *params,
    )
    return [decorate_candidate(r) for r in rows]


def decorate_candidate(row):
    docs = _safe_arr(row["related_docs"])
    related_docs = []
    if docs:
        ph = ",".join("?" * len(docs))
        related_docs = db.all_rows(
            f"SELECT id, title, code, category FROM documents WHERE id IN ({ph})", *docs
        )
    return {
        **row,
        "sampleQuestions": _safe_arr(row["sample_questions"]),
        "relatedDocs": docs,
        "relatedDocTitles": related_docs,
        "relatedChunks": _safe_arr(row["related_chunks"]),
    }


def update_candidate(
    candidate_id, question=None, answer=None, review_note=None, status=None, actor=None
):
    now = now_iso()
    cur = db.get("SELECT * FROM faq_candidates WHERE id=?", candidate_id)
    if not cur:
        err = ValueError("候选 FAQ 不存在")
        err.code = "NOT_FOUND"
        raise err
    db.run(
        "UPDATE faq_candidates SET question=COALESCE(?,question), answer=COALESCE(?,answer), "
        "review_note=COALESCE(?,review_note), status=COALESCE(?,status), reviewed_by=?, reviewed_at=?, "
        "updated_at=? WHERE id=?",
        question,
        answer,
        review_note,
        status,
        (actor or {}).get("id"),
        now,
        now,
        candidate_id,
    )
    acl.write_audit(
        actor,
        "faq",
        "review",
        candidate_id,
        {"status": status or cur["status"], "question": question or cur["question"]},
    )
    return db.get("SELECT * FROM faq_candidates WHERE id=?", candidate_id)


def reject_candidate(candidate_id, note, actor):
    return update_candidate(
        candidate_id, review_note=note, status="rejected", actor=actor
    )


# ------------------------------------------------------------ 挖掘引擎
def mine(window_days=None, threshold=None, min_freq=None, limit=4000):
    """扫描历史问答日志，语义聚类高频相似问题，产出候选 FAQ。"""
    window_days = window_days or 7
    threshold = threshold or config.FAQ["clusterThreshold"]
    min_freq = min_freq or config.FAQ["minClusterFreq"]
    since = _iso_days_ago(window_days)

    logs = db.all_rows(
        "SELECT id, question, question_norm, answer, allowed_ids, citations, top_score, status, "
        "user_id, department_id, created_at FROM qa_logs WHERE created_at >= ? "
        "AND status IN ('ok','cache_hit') AND answer IS NOT NULL AND answer <> '' "
        "ORDER BY created_at DESC LIMIT ?",
        since,
        limit,
    )
    if not logs:
        return {
            "scanned": 0,
            "clusters": 0,
            "created": 0,
            "items": [],
            "windowDays": window_days,
            "threshold": threshold,
            "minFreq": min_freq,
        }
    # 仅对有可靠参考答案的成功问答做沉淀：未命中的提问属于「知识缺口」，不作为 FAQ 来源

    items = []
    for lg in logs:
        key = core_key(lg["question"])
        if not key or len(key) < 3:
            continue
        vec = question_vector(lg["question"])
        items.append(
            {
                "key": key,
                "question": lg["question"],
                "vec": vec,
                "answer": lg["answer"],
                "score": lg["top_score"],
                "status": lg["status"],
                "allowed": _safe_arr(lg["allowed_ids"]),
                "citations": _safe_arr(lg["citations"]),
                "departmentId": lg["department_id"],
                "createdAt": lg["created_at"],
            }
        )

    clusters = []
    for it in items:
        target = None
        best_sim = 0.0
        for c in clusters:
            # 单链聚合：与簇内任一历史成员相似度达标即归入，避免只比对质心导致的「语义漂移丢簇」
            sim = 0.0
            for mv in c["memberVectors"]:
                s = embedder.cosine(it["vec"], mv)
                sim = max(sim, s)
                if sim >= threshold:
                    break
            cs = embedder.cosine(it["vec"], c["centroid"])
            sim = max(sim, cs)
            if sim > best_sim:
                best_sim = sim
                target = c
        if target is not None and best_sim >= threshold:
            target["size"] += 1
            target["members"].append(it)
            target["simSum"] += best_sim
            if len(target["memberVectors"]) < 80:
                target["memberVectors"].append(list(it["vec"]))
            # 更新质心
            n = target["size"]
            cent = target["centroid"]
            for i in range(len(cent)):
                cent[i] = (cent[i] * (n - 1) + it["vec"][i]) / n
            embedder.l2norm(cent)
        else:
            clusters.append(
                {
                    "representative": it["question"],
                    "key": it["key"],
                    "centroid": list(it["vec"]),
                    "memberVectors": [list(it["vec"])],
                    "size": 1,
                    "simSum": 0.0,
                    "members": [it],
                }
            )

    # 过滤 & 生成候选
    existing = db.all_rows("SELECT question, embedding FROM faqs WHERE enabled=1")
    existing_vecs = [
        {"q": e["question"], "v": embedder.deserialize_vector(e["embedding"])}
        for e in existing
    ]
    pending_existing = db.all_rows(
        "SELECT question FROM faq_candidates WHERE status IN ('pending','approved')"
    )

    created = []
    report = []
    for c in sorted(clusters, key=lambda x: -x["size"]):
        if c["size"] < min_freq:
            continue
        avg_sim = c["simSum"] / (c["size"] - 1) if c["size"] > 1 else 0.9

        covered = any(
            e["v"]
            and embedder.cosine(e["v"], c["centroid"]) >= config.FAQ["cacheHitScore"]
            for e in existing_vecs
        )
        dup_pending = any(core_key(p["question"]) == c["key"] for p in pending_existing)
        if covered or dup_pending:
            report.append(
                {
                    "question": c["representative"],
                    "freq": c["size"],
                    "skipped": "FAQ 已发布" if covered else "候选已存在",
                }
            )
            continue

        # 参考答案：取簇内质量最高的成功回答
        ok_members = [m for m in c["members"] if m["status"] == "ok" and m["answer"]]
        pool = ok_members if ok_members else [m for m in c["members"] if m["answer"]]
        best = max(pool, key=lambda m: m["score"] or 0) if pool else None
        answer = distill_answer((best or {}).get("answer") or "", c["representative"])

        doc_ids = []
        for m in c["members"]:
            for x in m["citations"] or []:
                if x.get("documentId") and x["documentId"] not in doc_ids:
                    doc_ids.append(x["documentId"])
        doc_ids = doc_ids[:5]
        chunk_ids = []
        for m in c["members"]:
            for x in m["allowed"] or []:
                if x not in chunk_ids:
                    chunk_ids.append(x)
        chunk_ids = chunk_ids[:8]
        sample_questions = list(dict.fromkeys(m["question"] for m in c["members"]))[:8]

        confidence = round4(
            clamp(
                0.4 * max(0.0, avg_sim)
                + 0.35 * min(1.0, c["size"] / (min_freq * 2))
                + 0.25 * max(0.0, min(1.0, (best or {}).get("score") or 0.3)),
                0,
                1,
            )
        )

        cid = uid("fqcand")
        now = now_iso()
        db.run(
            "INSERT INTO faq_candidates(id,cluster_key,question,sample_questions,answer,freq,confidence,"
            "related_docs,related_chunks,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,'pending',?,?)",
            cid,
            c["key"],
            c["representative"],
            json.dumps(sample_questions, ensure_ascii=False),
            answer,
            c["size"],
            confidence,
            json.dumps(doc_ids, ensure_ascii=False),
            json.dumps(chunk_ids, ensure_ascii=False),
            now,
            now,
        )
        created.append(
            {
                "id": cid,
                "question": c["representative"],
                "freq": c["size"],
                "confidence": confidence,
                "answer": answer,
            }
        )
        report.append(
            {
                "question": c["representative"],
                "freq": c["size"],
                "confidence": confidence,
                "candidateId": cid,
            }
        )

    return {
        "scanned": len(items),
        "clusters": len(clusters),
        "created": len(created),
        "items": report,
        "windowDays": window_days,
        "threshold": threshold,
        "minFreq": min_freq,
    }


def distill_answer(answer, question):
    """从完整回答中提炼 FAQ 标准应答（保留结论与要点，去除检索说明）。"""
    text = str(answer if answer is not None else "").strip()
    if not text:
        return ""
    text = re.sub(r"^已从知识库中检索到[^\n]*\n+", "", text)
    text = re.sub(r"^根据已发布的 FAQ 标准应答[^\n]*\n+", "", text)
    text = text.split("\n> ⚠️")[0]
    text = text.split("**参考资料**")[0]
    text = re.sub(r"\s*\[\d+\]", "", text)
    text = re.sub(r"\n{3,}", "\n\n", text).strip()
    if len(text) > 900:
        text = text[:900] + "…"
    if not text:
        return f"关于「{question}」，请参考知识库中对应制度文档的说明。"
    return text


def merge_candidates(ids, actor):
    """候选合并（同簇多条候选时人工归并）。"""
    rows = [
        r
        for r in (db.get("SELECT * FROM faq_candidates WHERE id=?", i) for i in ids)
        if r
    ]
    if len(rows) < 2:
        err = ValueError("至少需要两个候选才能合并")
        err.code = "BAD_REQUEST"
        raise err
    target = max(rows, key=lambda r: r["freq"])
    samples = list(
        dict.fromkeys(x for r in rows for x in _safe_arr(r["sample_questions"]))
    )[:12]
    freq = sum(r["freq"] for r in rows)
    docs = list(dict.fromkeys(x for r in rows for x in _safe_arr(r["related_docs"])))
    db.run(
        "UPDATE faq_candidates SET freq=?, sample_questions=?, related_docs=?, updated_at=? WHERE id=?",
        freq,
        json.dumps(samples, ensure_ascii=False),
        json.dumps(docs, ensure_ascii=False),
        now_iso(),
        target["id"],
    )
    others = [r["id"] for r in rows if r["id"] != target["id"]]
    if others:
        ph = ",".join("?" * len(others))
        db.run(
            f"UPDATE faq_candidates SET status='rejected', review_note='已合并至 ' || ?, updated_at=? "
            f"WHERE id IN ({ph})",
            target["id"],
            now_iso(),
            *others,
        )
    acl.write_audit(actor, "faq", "merge", target["id"], {"merged": ids})
    return db.get("SELECT * FROM faq_candidates WHERE id=?", target["id"])


def cache_stats():
    def one(sql):
        r = db.get(sql)
        return int(r["c"] or 0) if r else 0

    with _cache_lock:
        by_key_size = len(_cache["byKey"])
        version = _cache["version"]
    return {
        "published": one("SELECT COUNT(*) AS c FROM faqs"),
        "enabled": one("SELECT COUNT(*) AS c FROM faqs WHERE enabled=1"),
        "cachedEntries": by_key_size,
        "version": version,
        "totalHits": one("SELECT COALESCE(SUM(hit_count),0) AS c FROM faqs"),
    }


def search_faqs(keyword, limit=10):
    """已发布 FAQ 的语义检索（供「已发布 FAQ 知识库区」快速检索）。"""
    if not keyword:
        return list_faqs()[:limit]
    qv = question_vector(keyword)
    scored = []
    for f in db.all_rows("SELECT * FROM faqs"):
        v = embedder.deserialize_vector(f["embedding"])
        if not v:
            v = question_vector(f["question"])
        sem = embedder.cosine(qv, v)
        kw = keyword_hit_score(keyword, f"{f['question']} {f['answer']}")
        scored.append({"faq": f, "score": round4(0.6 * sem + 0.4 * kw)})
    scored = [s for s in scored if s["score"] > 0.05]
    scored.sort(key=lambda s: -s["score"])
    return scored[:limit]


def keyword_hit_score(query, text):
    qt = list(dict.fromkeys(t for t in tokenize(query) if not is_stopword(t)))
    if not qt:
        return 0.0
    sset = set(tokenize(text))
    hit = sum(1 for t in qt if t in sset)
    return hit / len(qt)


def _iso_days_ago(days):
    from ..utils.jstime import days_ago_iso

    return days_ago_iso(days)


# ------------------------------------------------------------ 定时挖掘
_miner_thread = None
_miner_stop = None


def start_miner(interval_ms=None):
    """后台定时挖掘。用守护线程 + Event 等待实现，进程退出即结束。"""
    global _miner_thread, _miner_stop
    interval_ms = interval_ms or config.FAQ["mineIntervalMs"]
    stop_miner()
    _miner_stop = threading.Event()

    def loop():
        while not _miner_stop.wait(interval_ms / 1000):
            try:
                r = mine()
                if r["created"] > 0:
                    db.run(
                        "INSERT INTO audit_logs(id,type,actor_id,actor_name,action,target,detail,ip,created_at) "
                        "VALUES(?,?,?,?,?,?,?,?,?)",
                        uid("aud"),
                        "faq",
                        None,
                        "miner",
                        "auto-mine",
                        None,
                        json.dumps(
                            {"created": r["created"], "scanned": r["scanned"]},
                            ensure_ascii=False,
                        ),
                        None,
                        now_iso(),
                    )
            except Exception as e:
                print("[miner] 挖掘失败:", e)

    _miner_thread = threading.Thread(target=loop, daemon=True, name="faq-miner")
    _miner_thread.start()
    return _miner_thread


def stop_miner():
    global _miner_stop
    if _miner_stop is not None:
        _miner_stop.set()
        _miner_stop = None
