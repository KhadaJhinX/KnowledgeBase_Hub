"""沉淀挖掘与缓存服务 API：FAQ 候选挖掘审核发布 / 已发布 FAQ 管理 / 缓存状态。"""

import json

from fastapi import APIRouter, Depends, Request

from .. import config, db
from ..deps import AuthContext, require_perm
from ..errors import ApiError
from ..services import acl, embedder, faq

router = APIRouter()


# ------------------------------------------------------------ 缓存状态
@router.get("/cache")
def cache_status(
    auth: AuthContext = Depends(
        require_perm("faq:candidate:list", "faq:manage", "faq:publish")
    ),
):
    return {
        **faq.cache_stats(),
        "rules": [
            "历史提问日志经语义去重 + 频次聚合，达到阈值的簇自动生成候选 FAQ",
            "管理员审核通过后打标上线，并同步写入内存缓存（毫秒级匹配）",
            "新提问优先匹配 FAQ 缓存：命中则直接返回标准答案，跳过向量检索与大模型生成",
        ],
        "threshold": config.FAQ,
    }


# ------------------------------------------------------------ 挖掘
@router.post("/mine")
async def mine(request: Request, auth: AuthContext = Depends(require_perm("faq:mine"))):
    body = await _json(request)
    report = faq.mine(
        window_days=_num(body.get("windowDays")),
        threshold=_num(body.get("threshold")),
        min_freq=_num(body.get("minFreq")),
    )
    acl.write_audit(auth.user, "faq", "mine", None, report)
    return {"ok": True, **report, "candidates": faq.list_candidates(status="pending")}


# ------------------------------------------------------------ 候选 FAQ
@router.get("/candidates")
def list_candidates(
    status: str = "",
    keyword: str = "",
    auth: AuthContext = Depends(
        require_perm("faq:candidate:list", "faq:candidate:review", "faq:publish")
    ),
):
    def count(sql):
        return int((db.get(sql) or {}).get("c") or 0)

    return {
        "items": faq.list_candidates(status=status or None, keyword=keyword or ""),
        "stats": {
            "pending": count(
                "SELECT COUNT(*) AS c FROM faq_candidates WHERE status='pending'"
            ),
            "approved": count(
                "SELECT COUNT(*) AS c FROM faq_candidates WHERE status='approved'"
            ),
            "published": count(
                "SELECT COUNT(*) AS c FROM faq_candidates WHERE status='published'"
            ),
            "rejected": count(
                "SELECT COUNT(*) AS c FROM faq_candidates WHERE status='rejected'"
            ),
            "totalFreq": count("SELECT COALESCE(SUM(freq),0) AS c FROM faq_candidates"),
        },
    }


@router.put("/candidates/{candidate_id}")
async def update_candidate(
    candidate_id: str,
    request: Request,
    auth: AuthContext = Depends(require_perm("faq:candidate:review")),
):
    body = await _json(request)
    row = faq.update_candidate(
        candidate_id,
        question=body.get("question"),
        answer=body.get("answer"),
        review_note=body.get("reviewNote"),
        status=body.get("status"),
        actor=auth.user,
    )
    found = next((c for c in faq.list_candidates() if c["id"] == row["id"]), None)
    return {"ok": True, "candidate": found or row}


@router.post("/candidates/{candidate_id}/reject")
async def reject_candidate(
    candidate_id: str,
    request: Request,
    auth: AuthContext = Depends(require_perm("faq:candidate:review")),
):
    body = await _json(request)
    faq.reject_candidate(candidate_id, body.get("reviewNote") or "人工驳回", auth.user)
    return {"ok": True}


@router.post("/candidates/merge")
async def merge_candidates(
    request: Request, auth: AuthContext = Depends(require_perm("faq:candidate:review"))
):
    body = await _json(request)
    ids = body.get("ids") or []
    if len(ids) < 2:
        raise ApiError(400, "BAD_REQUEST", "请至少选择两个候选进行合并")
    return {"ok": True, "candidate": faq.merge_candidates(ids, auth.user)}


@router.post("/candidates/{candidate_id}/publish")
async def publish_candidate(
    candidate_id: str,
    request: Request,
    auth: AuthContext = Depends(require_perm("faq:publish")),
):
    """审核通过并发布上线（写入缓存）。"""
    cand = db.get("SELECT * FROM faq_candidates WHERE id=?", candidate_id)
    if not cand:
        raise ApiError(404, "NOT_FOUND", "候选 FAQ 不存在")
    if cand["status"] == "published":
        raise ApiError(400, "BAD_REQUEST", "该候选已发布上线")
    body = await _json(request)
    question = (body.get("question") or cand["question"]).strip()
    answer = (body.get("answer") or cand["answer"] or "").strip()
    if not answer:
        raise ApiError(400, "BAD_REQUEST", "标准应答不能为空")
    doc_ids = body.get("docIds")
    if doc_ids is None:
        try:
            doc_ids = json.loads(cand["related_docs"] or "[]")
        except Exception:
            doc_ids = []
    saved = faq.publish(
        question=question,
        answer=answer,
        category=body.get("category"),
        doc_ids=doc_ids,
        source_candidate=cand["id"],
        actor=auth.user,
    )
    return {
        "ok": True,
        "faq": saved,
        "cacheEntries": faq.cache_stats()["cachedEntries"],
    }


# ------------------------------------------------------------ 已发布 FAQ
@router.get("/faqs")
def list_faqs(
    keyword: str = "",
    onlyEnabled: str = "",
    semantic: str = "",
    limit: str = "10",
    auth: AuthContext = Depends(
        require_perm("faq:manage", "faq:candidate:list", "faq:publish")
    ),
):
    if semantic == "true":
        items = faq.search_faqs(keyword or "", _num(limit) or 10)
        return {
            "items": [{**x["faq"], "score": x["score"]} for x in items],
            "semantic": True,
        }
    only = (
        True if onlyEnabled == "true" else (False if onlyEnabled == "false" else None)
    )
    return {"items": faq.list_faqs(keyword=keyword or "", only_enabled=only)}


@router.post("/faqs")
async def publish_faq(
    request: Request, auth: AuthContext = Depends(require_perm("faq:publish"))
):
    body = await _json(request)
    question, answer = body.get("question"), body.get("answer")
    if not question or not answer:
        raise ApiError(400, "BAD_REQUEST", "问题与标准应答均不能为空")
    saved = faq.publish(
        question=question,
        answer=answer,
        category=body.get("category"),
        doc_ids=body.get("docIds") or [],
        actor=auth.user,
    )
    return {"ok": True, "faq": saved}


@router.put("/faqs/{faq_id}")
async def update_faq(
    faq_id: str,
    request: Request,
    auth: AuthContext = Depends(require_perm("faq:manage")),
):
    cur = db.get("SELECT * FROM faqs WHERE id=?", faq_id)
    if not cur:
        raise ApiError(404, "NOT_FOUND", "FAQ 不存在")
    body = await _json(request)
    question = body.get("question")
    db.run(
        "UPDATE faqs SET question=COALESCE(?,question), answer=COALESCE(?,answer), "
        "category=COALESCE(?,category), enabled=COALESCE(?,enabled) WHERE id=?",
        question,
        body.get("answer"),
        body.get("category"),
        None if body.get("enabled") is None else (1 if body["enabled"] else 0),
        cur["id"],
    )
    if question:
        vec = faq.question_vector(question)
        db.run(
            "UPDATE faqs SET embedding=?, normalized=? WHERE id=?",
            embedder.serialize_vector(vec),
            faq.core_key(question),
            cur["id"],
        )
    faq.refresh_cache()
    acl.write_audit(auth.user, "faq", "update", cur["id"], body)
    return {"ok": True, "faq": db.get("SELECT * FROM faqs WHERE id=?", cur["id"])}


@router.post("/faqs/{faq_id}/toggle")
async def toggle_faq(
    faq_id: str,
    request: Request,
    auth: AuthContext = Depends(require_perm("faq:manage")),
):
    cur = db.get("SELECT * FROM faqs WHERE id=?", faq_id)
    if not cur:
        raise ApiError(404, "NOT_FOUND", "FAQ 不存在")
    body = await _json(request)
    enabled = (
        (not cur["enabled"]) if body.get("enabled") is None else bool(body["enabled"])
    )
    faq.set_enabled(cur["id"], enabled, auth.user)
    return {
        "ok": True,
        "enabled": enabled,
        "cacheEntries": faq.cache_stats()["cachedEntries"],
    }


@router.delete("/faqs/{faq_id}")
def delete_faq(faq_id: str, auth: AuthContext = Depends(require_perm("faq:manage"))):
    faq.remove_faq(faq_id, auth.user)
    return {"ok": True}


@router.post("/cache/probe")
async def cache_probe(
    request: Request,
    auth: AuthContext = Depends(
        require_perm("faq:candidate:list", "faq:manage", "faq:publish")
    ),
):
    """缓存命中验证：模拟提问直接命中缓存（不调用大模型）。"""
    import time

    body = await _json(request)
    q = body.get("question")
    if not q:
        raise ApiError(400, "BAD_REQUEST", "请输入待探测的问题")
    t0 = time.time()
    r = faq.match_cache(q)
    return {
        **r,
        "elapsedMs": int((time.time() - t0) * 1000),
        "cacheEntries": faq.cache_stats()["cachedEntries"],
    }


async def _json(request: Request):
    try:
        body = await request.json()
        return body if isinstance(body, dict) else {}
    except Exception:
        return {}


def _num(v):
    if v is None or v == "":
        return None
    try:
        return float(v)
    except (TypeError, ValueError):
        return None
