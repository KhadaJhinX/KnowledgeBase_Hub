"""日志采集与看板服务 API：运营大盘 / 问答审计流水 / 操作审计 / 访问埋点。"""

from fastapi import APIRouter, Depends, Request

from .. import db
from ..core.text import round4
from ..deps import AuthContext, require_auth, require_perm
from ..errors import ApiError
from ..services import metrics
from ..utils.jstime import days_ago_iso

router = APIRouter()


@router.get("/dashboard")
def dashboard(
    days: str = "14", auth: AuthContext = Depends(require_perm("dashboard:view"))
):
    return metrics.dashboard(days=max(1, min(60, _int(days, 14))))


@router.get("/qa-logs")
def qa_logs(
    mine: str = "",
    userId: str = "",
    status: str = "",
    days: str = "30",
    limit: str = "50",
    offset: str = "0",
    keyword: str = "",
    auth: AuthContext = Depends(require_perm("dashboard:audit", "dashboard:view")),
):
    """单次问答审计记录（2.9.8）。"""
    items = metrics.query_qa_logs(
        user_id=auth.user["id"] if mine == "true" else (userId or None),
        status=status or None,
        days=max(1, _int(days, 30)),
        limit=min(200, _int(limit, 50)),
        offset=max(0, _int(offset, 0)),
        keyword=keyword or "",
    )
    doc_titles = {}
    all_doc_ids = list(
        dict.fromkeys(
            c.get("documentId")
            for i in items
            for c in i["citations"]
            if c.get("documentId")
        )
    )
    if all_doc_ids:
        ph = ",".join("?" * len(all_doc_ids))
        for d in db.all_rows(
            f"SELECT id, title FROM documents WHERE id IN ({ph})", *all_doc_ids
        ):
            doc_titles[d["id"]] = d["title"]
    # 用户 / 部门按 ID 批量取回，避免逐行两条查询（limit 最大 200 时会放大成 400 次查询）
    user_ids = list(dict.fromkeys(i["user_id"] for i in items if i.get("user_id")))
    dep_ids = list(
        dict.fromkeys(i["department_id"] for i in items if i.get("department_id"))
    )
    user_map = {}
    if user_ids:
        ph = ",".join("?" * len(user_ids))
        user_map = {
            u["id"]: u
            for u in db.all_rows(
                f"SELECT id, display_name, username FROM users WHERE id IN ({ph})",
                *user_ids,
            )
        }
    dep_map = {}
    if dep_ids:
        ph = ",".join("?" * len(dep_ids))
        dep_map = {
            d["id"]: d["name"]
            for d in db.all_rows(
                f"SELECT id, name FROM departments WHERE id IN ({ph})", *dep_ids
            )
        }
    out = []
    for i in items:
        user = user_map.get(i["user_id"])
        out.append(
            {
                **i,
                "userName": user["display_name"] if user else i["user_id"],
                "departmentName": dep_map.get(i["department_id"]),
                "citationTitles": [
                    doc_titles.get(c.get("documentId")) or c.get("title")
                    for c in i["citations"]
                    if doc_titles.get(c.get("documentId")) or c.get("title")
                ],
            }
        )
    total = int((db.get("SELECT COUNT(*) AS c FROM qa_logs") or {}).get("c") or 0)
    avg = (db.get("SELECT COALESCE(AVG(latency_ms),0) AS c FROM qa_logs") or {}).get(
        "c"
    ) or 0
    return {
        "items": out,
        "summary": {
            "total": total,
            "blocked": int(
                (
                    db.get(
                        "SELECT COUNT(*) AS c FROM qa_logs WHERE status='permission_blocked'"
                    )
                    or {}
                ).get("c")
                or 0
            ),
            "cacheHit": int(
                (db.get("SELECT COUNT(*) AS c FROM qa_logs WHERE faq_hit=1") or {}).get(
                    "c"
                )
                or 0
            ),
            "avgLatency": round4(avg, 1),
        },
    }


@router.get("/qa-logs/{log_id}")
def qa_log_detail(
    log_id: str, auth: AuthContext = Depends(require_perm("dashboard:audit"))
):
    row = db.get("SELECT * FROM qa_logs WHERE id=?", log_id)
    if not row:
        raise ApiError(404, "NOT_FOUND", "审计记录不存在")

    def parse(v, fb):
        import json

        try:
            out = json.loads(v or "null")
            return fb if out is None else out
        except Exception:
            return fb

    recall = parse(row["recall_ids"], [])
    allowed = parse(row["allowed_ids"], [])
    ids = list(dict.fromkeys([*recall, *allowed, *parse(row["denied_ids"], [])]))
    chunk_info = []
    if ids:
        ph = ",".join("?" * len(ids))
        chunk_info = db.all_rows(
            f"SELECT c.id, c.document_id, c.seq, d.title AS document_title, d.code AS document_code "
            f"FROM chunks c LEFT JOIN documents d ON d.id=c.document_id WHERE c.id IN ({ph})",
            *ids,
        )
    info_map = {c["id"]: c for c in chunk_info}
    user = db.get(
        "SELECT display_name, username, title FROM users WHERE id=?", row["user_id"]
    )
    dep = (
        db.get("SELECT name FROM departments WHERE id=?", row["department_id"])
        if row["department_id"]
        else None
    )
    return {
        **row,
        "role_ids": parse(row["role_ids"], []),
        "recall_ids": recall,
        "allowed_ids": allowed,
        "denied_ids": parse(row["denied_ids"], []),
        "citations": parse(row["citations"], []),
        "recallDetail": [
            {
                "chunkId": i,
                "documentTitle": (info_map.get(i) or {}).get("document_title")
                or "已删除",
                "documentCode": (info_map.get(i) or {}).get("document_code") or "",
                "allowed": i in allowed,
            }
            for i in recall
        ],
        "userName": (user or {}).get("display_name") or row["user_id"],
        "userTitle": (user or {}).get("title"),
        "departmentName": (dep or {}).get("name"),
    }


@router.get("/audit-logs")
def audit_logs(
    type: str = "",
    days: str = "30",
    limit: str = "50",
    offset: str = "0",
    keyword: str = "",
    auth: AuthContext = Depends(require_perm("dashboard:audit")),
):
    return {
        "items": metrics.query_audit(
            type_=type or None,
            days=max(1, _int(days, 30)),
            limit=min(200, _int(limit, 50)),
            offset=max(0, _int(offset, 0)),
            keyword=keyword or "",
        )
    }


@router.get("/audit-logs/{log_id}")
def audit_log_detail(
    log_id: str, auth: AuthContext = Depends(require_perm("dashboard:audit"))
):
    d = metrics.audit_detail(log_id)
    if not d:
        raise ApiError(404, "NOT_FOUND", "审计记录不存在")
    return d


@router.post("/visit")
async def visit(request: Request, auth: AuthContext = Depends(require_auth)):
    """访问埋点：前端每次路由切换上报（PV/UV 统计）。仅需登录态，与 Node 版一致。"""
    try:
        body = await request.json()
        body = body if isinstance(body, dict) else {}
    except Exception:
        body = {}
    metrics.record_view(auth.user["id"], body.get("path") or "/")
    return {"ok": True}


@router.get("/security")
def security(auth: AuthContext = Depends(require_perm("dashboard:view"))):
    """权限隔离效果统计（看板「安全拦截」模块）。"""
    since = days_ago_iso(14)
    rows = db.all_rows(
        "SELECT substr(created_at,1,10) AS day, "
        "SUM(CASE WHEN status='permission_blocked' THEN 1 ELSE 0 END) AS fullBlocked, "
        "SUM(CASE WHEN denied_ids IS NOT NULL AND denied_ids NOT IN ('[]','') THEN 1 ELSE 0 END) AS partialBlocked "
        "FROM qa_logs WHERE created_at >= ? GROUP BY day ORDER BY day",
        since,
    )
    recent = []
    for r in db.all_rows(
        "SELECT user_id, department_id, question, denied_ids, status, created_at FROM qa_logs "
        "WHERE denied_ids IS NOT NULL AND denied_ids NOT IN ('[]','') ORDER BY created_at DESC LIMIT 15"
    ):
        u = db.get("SELECT display_name FROM users WHERE id=?", r["user_id"])
        dep = (
            db.get("SELECT name FROM departments WHERE id=?", r["department_id"])
            if r["department_id"]
            else None
        )
        try:
            import json

            denied = json.loads(r["denied_ids"] or "[]")
        except Exception:
            denied = []
        titles = []
        if denied:
            ph = ",".join("?" * len(denied))
            titles = [
                x["title"]
                for x in db.all_rows(
                    f"SELECT DISTINCT d.title FROM chunks c JOIN documents d ON d.id=c.document_id "
                    f"WHERE c.id IN ({ph})",
                    *denied,
                )
            ]
        recent.append(
            {
                **r,
                "userName": (u or {}).get("display_name"),
                "departmentName": (dep or {}).get("name"),
                "deniedCount": len(denied),
                "deniedTitles": titles,
            }
        )
    return {
        "trend": rows,
        "recent": recent,
        "totalFullBlocked": int(
            (
                db.get(
                    "SELECT COUNT(*) AS c FROM qa_logs WHERE status='permission_blocked'"
                )
                or {}
            ).get("c")
            or 0
        ),
        "totalPartialBlocked": int(
            (
                db.get(
                    "SELECT COUNT(*) AS c FROM qa_logs WHERE denied_ids IS NOT NULL AND denied_ids NOT IN ('[]','')"
                )
                or {}
            ).get("c")
            or 0
        ),
        "message": "召回结果在送入大模型之前由鉴权引擎裁剪：无权切片既不进入上下文，也不出现在回答与引用中，仅返回权限缺失提示。",
    }


def _int(v, fallback):
    """查询参数安全转 int：非法值 / NaN / inf 一律回落到 fallback。

    注意必须捕获 OverflowError —— `int(float('inf'))` 抛的是它，
    只捕 (TypeError, ValueError) 时 `?limit=inf` 会直接把接口打成 500。
    另外 int() 不可能产出 NaN，故无需再做 `n == n` 判断。
    """
    try:
        return int(float(v))
    except (TypeError, ValueError, OverflowError):
        return fallback
