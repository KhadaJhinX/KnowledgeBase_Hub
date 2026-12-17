"""任务型多轮对话 API：流程清单 / 对话状态 / 服务工单。

对话本身不需要额外页面 —— 在问答页直接说「我要申请查阅权限」即可进入任务流，
这里提供的是状态查看与工单管理接口（供管理员跟进）。
"""

from fastapi import APIRouter, Depends

from .. import db
from ..core.security import now_iso
from ..deps import AuthContext, require_perm
from ..services import dialogue

router = APIRouter()


@router.get("/flows")
def list_flows(auth: AuthContext = Depends(require_perm("chat:ask"))):
    """可用任务流程清单（含触发词与槽位定义）。"""
    return {
        "enabled": dialogue.enabled(),
        "engine": dialogue.engine_of(),
        "flows": dialogue.describe()["flows"],
    }


@router.get("/state")
def get_state(auth: AuthContext = Depends(require_perm("chat:ask"))):
    """当前用户的对话状态（活动任务 / 挂起任务）。"""
    st = dialogue.load_state(auth.user["id"])
    active = st["tasks"].get("active")
    return {
        "enabled": dialogue.enabled(),
        "engine": dialogue.engine_of(),
        "turns": st["shared"].get("turns") or 0,
        "active": active
        and {
            "taskId": active.get("taskId"),
            "flowId": active.get("flowId"),
            "flowName": active.get("flowName"),
            "slots": active.get("slots") or {},
        },
        "paused": [
            {"taskId": t.get("taskId"), "flowName": t.get("flowName")}
            for t in (st["tasks"].get("paused") or [])
        ],
    }


@router.post("/reset")
def reset_state(auth: AuthContext = Depends(require_perm("chat:ask"))):
    """清空当前用户的对话状态（结束所有进行中的任务）。"""
    dialogue.clear_state(auth.user["id"])
    return {"ok": True}


@router.get("/requests")
def list_requests(
    status: str = "",
    limit: str = "50",
    auth: AuthContext = Depends(require_perm("chat:ask")),
):
    """服务工单：管理员看全部，普通用户只看自己的。"""
    is_admin = any(
        p in (auth.perms or []) for p in ("org:user:view", "config:system:view")
    )
    rows = dialogue.list_requests(
        None if is_admin else auth.user["id"], status or None, int(limit)
    )
    items = []
    for r in rows:
        try:
            import json

            payload = json.loads(r["payload"])
        except Exception:
            payload = {}
        items.append(
            {
                "id": r["id"],
                "type": r["type"],
                "status": r["status"],
                "createdAt": r["created_at"],
                "payload": payload,
                "user": "—" if is_admin and r["user_id"] != auth.user["id"] else "本人",
            }
        )
    return {"total": len(items), "items": items, "scope": "all" if is_admin else "mine"}


@router.post("/requests/{request_id}/close")
def close_request(
    request_id: str, auth: AuthContext = Depends(require_perm("org:user:view"))
):
    """关闭 / 完结一条工单（管理员）。"""
    row = db.get("SELECT * FROM service_requests WHERE id=?", request_id)
    if not row:
        from ..errors import ApiError

        raise ApiError(404, "NOT_FOUND", "工单不存在")
    db.run(
        "UPDATE service_requests SET status=?, updated_at=? WHERE id=?",
        "closed",
        now_iso(),
        request_id,
    )
    return {"ok": True, "id": request_id, "status": "closed"}
