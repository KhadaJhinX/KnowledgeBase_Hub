"""AI 鉴权问答引擎 API：SSE 流式问答 / 会话管理 / 智能联想。

SSE 采用 POST + text/event-stream，事件协议与 Node 参考实现一致：
    open | trace | citations | notice | delta | done | error

实现要点（对应 Node 版踩过的坑）：
  Node 从 v16 起把 http.IncomingMessage 的 'close' 事件语义改成了「请求体读取完毕」，
  导致挂在 req 上的取消监听在 express.json() 解析完 body 的瞬间就 abort，
  表现为 trace/citations 正常但 delta 为 0 的「静默空回答」。
  此处不复用任何与「请求体」相关的生命周期：Agent 跑在独立线程中，
  由 threading.Event 显式表达取消；只有在客户端真正断开（生成器被取消）时才 set()。
"""

import asyncio
import json
import threading

from fastapi import APIRouter, Depends, Request
from starlette.responses import StreamingResponse

from .. import db
from ..core.security import now_iso, uid
from ..deps import AuthContext, require_perm
from ..errors import ApiError
from ..services import acl, agent, embedder, llm, metrics

router = APIRouter()


def _sse(event, payload):
    return (
        f"event: {event}\ndata: {json.dumps(payload, ensure_ascii=False)}\n\n".encode()
    )


@router.post("/stream")
async def chat_stream(
    request: Request, auth: AuthContext = Depends(require_perm("chat:ask"))
):
    body = await _json(request)
    question = str(body.get("question") or "").strip()
    if not question:
        raise ApiError(400, "BAD_REQUEST", "提问内容不能为空")
    conversation_id = body.get("conversationId") or None
    question = question[:2000]

    async def gen():
        loop = asyncio.get_running_loop()
        queue = asyncio.Queue()
        abort = threading.Event()

        def emit(event_type, payload):
            loop.call_soon_threadsafe(queue.put_nowait, (event_type, payload))

        def worker():
            try:
                agent.run_turn(
                    user=auth.user,
                    ctx=auth.ctx,
                    question=question,
                    conversation_id=conversation_id,
                    emit=emit,
                    abort=abort,
                )
            except Exception as e:
                emit(
                    "error",
                    {
                        "message": str(e) or "问答处理失败",
                        "code": getattr(e, "code", None) or "AGENT_ERROR",
                    },
                )
                metrics.record_qa_log(
                    {
                        "conversationId": conversation_id,
                        "userId": auth.user["id"],
                        "departmentId": (auth.ctx or {}).get("departmentId"),
                        "roleIds": (auth.ctx or {}).get("roleIds") or [],
                        "question": question,
                        "answer": f"[异常] {e}",
                        "status": "error",
                        "latencyMs": 0,
                    }
                )
            finally:
                loop.call_soon_threadsafe(queue.put_nowait, None)

        yield _sse(
            "open",
            {
                "at": now_iso(),
                "user": {"id": auth.user["id"], "name": auth.user["display_name"]},
            },
        )

        future = loop.run_in_executor(None, worker)
        try:
            while True:
                item = await queue.get()
                if item is None:
                    break
                yield _sse(item[0], item[1])
            await future
        except (asyncio.CancelledError, GeneratorExit):
            # 客户端提前断开：通知 Agent 停止逐字推送，未授权内容不会被继续发送
            abort.set()
            raise
        finally:
            abort.set()

    headers = {
        "Cache-Control": "no-cache, no-transform",
        "Connection": "keep-alive",
        "X-Accel-Buffering": "no",
    }
    return StreamingResponse(gen(), media_type="text/event-stream", headers=headers)


@router.post("/ask")
async def chat_ask(
    request: Request, auth: AuthContext = Depends(require_perm("chat:ask"))
):
    """非流式问答（供自动化测试 / 接口集成使用）。"""
    body = await _json(request)
    # 与 /stream 保持同一套入参校验：去空白后判空 + 长度截断
    question = str(body.get("question") or "").strip()
    if not question:
        raise ApiError(400, "BAD_REQUEST", "提问内容不能为空")
    question = question[:2000]
    events = []

    def run():
        return agent.run_turn(
            user=auth.user,
            ctx=auth.ctx,
            question=str(question).strip(),
            conversation_id=body.get("conversationId") or None,
            emit=lambda t, p: events.append({"type": t, "payload": p}),
        )

    loop = asyncio.get_running_loop()
    result = await loop.run_in_executor(None, run)
    return {"ok": True, "result": result, "events": events}


# ------------------------------------------------------------ 会话管理
@router.get("/conversations")
def list_conversations(
    auth: AuthContext = Depends(require_perm("chat:conversation:list")),
):
    rows = db.all_rows(
        "SELECT c.*, (SELECT content FROM messages m WHERE m.conversation_id=c.id AND m.role='user' "
        "ORDER BY m.created_at ASC LIMIT 1) AS first_question "
        "FROM conversations c WHERE c.user_id=? ORDER BY c.updated_at DESC LIMIT 100",
        auth.user["id"],
    )
    return {"items": rows}


@router.get("/conversations/{conv_id}")
def get_conversation(
    conv_id: str, auth: AuthContext = Depends(require_perm("chat:conversation:list"))
):
    conv = db.get(
        "SELECT * FROM conversations WHERE id=? AND user_id=?", conv_id, auth.user["id"]
    )
    if not conv:
        raise ApiError(404, "NOT_FOUND", "会话不存在")
    messages = db.all_rows(
        "SELECT id, role, content, meta, created_at FROM messages WHERE conversation_id=? ORDER BY created_at ASC",
        conv["id"],
    )
    out = []
    for m in messages:
        try:
            meta = json.loads(m["meta"] or "{}")
        except Exception:
            meta = {}
        out.append({**m, "meta": meta})
    return {"conversation": conv, "messages": out}


@router.delete("/conversations/{conv_id}")
def delete_conversation(
    conv_id: str, auth: AuthContext = Depends(require_perm("chat:conversation:delete"))
):
    conv = db.get(
        "SELECT * FROM conversations WHERE id=? AND user_id=?", conv_id, auth.user["id"]
    )
    if not conv:
        raise ApiError(404, "NOT_FOUND", "会话不存在")
    with db.tx():
        db.run("DELETE FROM messages WHERE conversation_id=?", conv["id"])
        db.run("DELETE FROM conversations WHERE id=?", conv["id"])
    return {"ok": True}


@router.post("/conversations")
async def create_conversation(
    request: Request, auth: AuthContext = Depends(require_perm("chat:ask"))
):
    body = await _json(request)
    conv_id = uid("conv")
    now = now_iso()
    db.run(
        "INSERT INTO conversations(id,user_id,title,message_count,created_at,updated_at) VALUES(?,?,?,0,?,?)",
        conv_id,
        auth.user["id"],
        body.get("title") or "新会话",
        now,
        now,
    )
    return {"ok": True, "id": conv_id}


@router.get("/suggestions")
def suggestions(auth: AuthContext = Depends(require_perm("chat:ask"))):
    """智能联想提问：已发布 FAQ + 平台高频问题 + 示例问题。"""
    faqs = db.all_rows(
        "SELECT question, hit_count FROM faqs WHERE enabled=1 "
        "ORDER BY hit_count DESC, published_at DESC LIMIT 8"
    )
    hot = [
        {"question": q["sample"], "hit_count": q["count"], "from": "hot"}
        for q in metrics.top_questions(6, 30)
    ]
    fallback = [
        {"question": q, "hit_count": 0, "from": "sample"}
        for q in [
            "出差住宿费报销标准是多少？",
            "生鲜食品破损如何申请退款？",
            "年假天数如何计算？",
            "海外直邮保税仓清关延误如何处理？",
        ]
    ]
    seen = set()
    merged = []
    for item in [
        *[
            {"question": f["question"], "hit_count": f["hit_count"], "from": "faq"}
            for f in faqs
        ],
        *hot,
        *fallback,
    ]:
        if not item["question"] or item["question"] in seen:
            continue
        seen.add(item["question"])
        merged.append(item)
        if len(merged) >= 8:
            break
    return {"items": merged}


@router.get("/my-permissions")
def my_permissions(auth: AuthContext = Depends(require_perm("chat:ask"))):
    """当前登录用户的数据权限自检（工作台侧边展示）。"""
    docs = db.all_rows(
        "SELECT id, title, code, status, enabled FROM documents WHERE status='ready'"
    )
    reachable = []
    for d in docs:
        v = acl.evaluate(auth.ctx, d["id"])
        if v["allowed"]:
            reachable.append({**d, "reason": v["matched"]})
    acl_entries = [
        r["subject_type"]
        for r in db.all_rows("SELECT DISTINCT subject_type FROM doc_acl")
    ]
    return {
        "context": {
            "userId": auth.ctx["userId"],
            "displayName": auth.ctx["displayName"],
            "departmentName": auth.ctx["departmentName"],
            "departmentChain": auth.ctx["departmentChain"],
            "roleNames": auth.ctx["roleNames"],
            "isSuperAdmin": auth.ctx["isSuperAdmin"],
        },
        "stats": {
            "totalDocuments": len(docs),
            "reachable": len(reachable),
            "blocked": len(docs) - len(reachable),
            "otherSubjectTypes": acl_entries,
        },
        "reachable": reachable,
    }


@router.get("/agent/tools")
def agent_tools(auth: AuthContext = Depends(require_perm("chat:ask"))):
    """Agent 工具清单（前端展示 Agent 能力）。"""
    return {
        "tools": agent.TOOLS,
        "llm": llm.status(),
        "embed": embedder.active_provider(),
    }


async def _json(request: Request):
    try:
        body = await request.json()
        return body if isinstance(body, dict) else {}
    except Exception:
        return {}
