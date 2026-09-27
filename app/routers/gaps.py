"""知识缺口闭环 API：缺口清单 / 频次统计 / 一键转建补全任务。"""

import os
import threading

from fastapi import APIRouter, Depends, Request

from .. import db
from ..core.security import now_iso
from ..deps import AuthContext, require_perm
from ..services import acl, gap, ingest
from ..services.ingest import write_text_file

router = APIRouter()


@router.get("")
@router.get("/")
def list_gaps(
    status: str = "",
    departmentId: str = "",
    keyword: str = "",
    order: str = "freq",
    auth: AuthContext = Depends(require_perm("gap:list")),
):
    return {
        "items": gap.list_gaps(
            status=status or None,
            department_id=departmentId or None,
            keyword=keyword or "",
            order=order or "freq",
        ),
        "stats": gap.stats(),
        "demands": gap.demands(),
    }


@router.get("/demands")
def list_demands(auth: AuthContext = Depends(require_perm("gap:list"))):
    return {"items": gap.demands()}


@router.put("/{gap_id}")
async def update_gap(
    gap_id: str, request: Request, auth: AuthContext = Depends(require_perm("gap:list"))
):
    body = await _json(request)
    return {
        "ok": True,
        "gap": gap.update_gap(
            gap_id,
            status=body.get("status"),
            suggested_category=body.get("suggestedCategory"),
            actor=auth.user,
        ),
    }


@router.post("/{gap_id}/task")
async def create_task(
    gap_id: str, request: Request, auth: AuthContext = Depends(require_perm("gap:task"))
):
    """一键转建知识补充任务（生成待补充知识单元草稿）。"""
    body = await _json(request)
    title = body.get("title")
    category = body.get("category")
    r = gap.create_task(
        gap_id,
        title=title,
        category=category,
        description=body.get("description"),
        owner_id=auth.user["id"],
        actor=auth.user,
    )

    # 若同请求携带了正文，则直接完成知识补全（导入并切片入库）
    content = body.get("content")
    if content and len(str(content).strip()) >= 10:
        tmp = write_text_file(content)
        job = ingest.create_job(None, f"{title or '缺口补全'}.md", r["document"]["id"])
        acl_subjects = body.get("acl") or []

        def worker():
            try:
                out = ingest.ingest_file(
                    {
                        "filePath": tmp,
                        "originalName": f"{title or '缺口补全'}.md",
                        "title": title or r["document"]["title"],
                        "category": category or r["document"]["category"],
                        "source": "gap-task",
                        "ownerId": auth.user["id"],
                        "jobId": job["id"],
                        "documentId": r["document"]["id"],
                        "aclSubjects": acl_subjects,
                        "actor": auth.user,
                    }
                )
                if out.get("ok"):
                    db.run(
                        "UPDATE gaps SET status='resolved', updated_at=? WHERE id=?",
                        now_iso(),
                        gap_id,
                    )
                    if acl_subjects:
                        acl.set_acl(r["document"]["id"], acl_subjects, auth.user)
                    # 缺口转建后，其历史提问可由 FAQ 缓存兜底：此处不自动发布，交由管理员审核
            except Exception as e:
                print("[gap-task]", e)
            finally:
                try:
                    os.remove(tmp)
                except Exception:
                    pass

        threading.Thread(target=worker, daemon=True, name="gap-task").start()
        return {"ok": True, **r, "jobId": job["id"], "mode": "with-content"}

    return {"ok": True, **r, "mode": "draft-only"}


async def _json(request: Request):
    try:
        body = await request.json()
        return body if isinstance(body, dict) else {}
    except Exception:
        return {}
