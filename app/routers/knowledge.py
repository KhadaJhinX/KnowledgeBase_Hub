"""知识导入与解析服务 API：台账 / 上传（单文件 & 批量拖拽）/ 权限配置 / 切片 / 索引。"""

import json
import os
import threading

from fastapi import APIRouter, Depends, File, Form, Request, UploadFile

from .. import config, db
from ..core.security import uid
from ..deps import AuthContext, require_perm
from ..errors import ApiError
from ..services import acl, embedder, ingest, kg, metrics, parser, retriever
from ..services.ingest import write_text_file

router = APIRouter()


# ------------------------------------------------------------ 上传存储
def fix_name(name):
    """还原文件名编码。

    multipart 的 Content-Disposition 头部按 latin-1 解析，浏览器发来的 UTF-8
    中文文件名会变成乱码；这里把字符串转回 latin-1 字节再按 UTF-8/GBK 解码即可复原。
    若原字符串本身已含中文（说明已正确解码），encode('latin-1') 会失败并原样返回，天然幂等。
    """
    if not name:
        return name
    try:
        raw = name.encode("latin-1")
    except UnicodeEncodeError:
        return name
    decoded = parser.decode_buffer(raw)
    return name if "\ufffd" in decoded else decoded


def save_upload(file: UploadFile):
    ext = os.path.splitext(file.filename or "")[1].lower()
    if ext not in config.UPLOAD["allowExt"]:
        raise ApiError(
            400,
            "UNSUPPORTED_FORMAT",
            f"不支持的格式 {ext}，仅支持 PDF / Markdown / Word / TXT",
        )
    dest = config.UPLOAD_DIR / f"{uid('up')}{ext}"
    size = 0
    with open(dest, "wb") as out:
        while True:
            chunk = file.file.read(1024 * 256)
            if not chunk:
                break
            size += len(chunk)
            if size > config.UPLOAD["maxFileSize"]:
                out.close()
                try:
                    os.remove(dest)
                except Exception:
                    pass
                raise ApiError(
                    400,
                    "FILE_TOO_LARGE",
                    f"文件超出 {round(config.UPLOAD['maxFileSize'] / 1024 / 1024)}MB 限制",
                )
            out.write(chunk)
    return str(dest)


# ------------------------------------------------------------ 台账
@router.get("/documents")
def list_documents(
    page: str = "1",
    pageSize: str = "20",
    keyword: str = "",
    category: str = "",
    status: str = "",
    source: str = "",
    aclType: str = "",
    sort: str = "updated",
    auth: AuthContext = Depends(require_perm("knowledge:doc:list")),
):
    return ingest.list_documents(
        keyword=keyword,
        category=category,
        status=status,
        source=source,
        acl_type=aclType,
        page=max(1, _int(page, 1)),
        page_size=min(200, _int(pageSize, 20)),
        sort=sort or "updated",
    )


@router.get("/documents/{doc_id}")
def get_document(
    doc_id: str,
    auth: AuthContext = Depends(
        require_perm("knowledge:doc:list", "knowledge:chunk:view")
    ),
):
    doc = ingest.get_document(doc_id)
    if not doc:
        raise ApiError(404, "NOT_FOUND", "知识单元不存在")
    return doc


@router.post("/documents")
async def create_document(
    request: Request, auth: AuthContext = Depends(require_perm("knowledge:doc:create"))
):
    body = await _json(request)
    title = body.get("title")
    content = body.get("content")
    if not title or not str(title).strip():
        raise ApiError(400, "BAD_REQUEST", "标题不能为空")
    if not content or len(str(content).strip()) < 10:
        raise ApiError(400, "BAD_REQUEST", "正文内容不能为空")
    tmp = write_text_file(content)
    return _handle_ingest_async(
        {
            "filePath": tmp,
            "originalName": f"{title}.md",
            "title": title,
            "category": body.get("category") or "未分类",
            "description": body.get("description"),
            "source": "manual",
            "aclSubjects": body.get("aclSubjects"),
            "user": auth.user,
        },
        on_done=lambda: _safe_unlink(tmp),
    )


@router.put("/documents/{doc_id}")
async def update_document(
    doc_id: str,
    request: Request,
    auth: AuthContext = Depends(
        require_perm("knowledge:doc:update", "knowledge:doc:acl")
    ),
):
    body = await _json(request)
    doc = ingest.update_document(
        doc_id,
        {
            "title": body.get("title"),
            "category": body.get("category"),
            "description": body.get("description"),
            "acl": body.get("acl"),
        },
        auth.user,
    )
    return {"ok": True, "document": ingest.get_document(doc["id"])}


@router.delete("/documents/{doc_id}")
def delete_document(
    doc_id: str, auth: AuthContext = Depends(require_perm("knowledge:doc:delete"))
):
    ingest.delete_document(doc_id, auth.user)
    return {"ok": True}


@router.post("/documents/{doc_id}/enable")
async def enable_document(
    doc_id: str,
    request: Request,
    auth: AuthContext = Depends(require_perm("knowledge:doc:enable")),
):
    body = await _json(request)
    enabled = not (body.get("enabled") is False)
    return {"ok": True, "document": ingest.set_enabled(doc_id, enabled, auth.user)}


@router.post("/documents/{doc_id}/reindex")
def reindex_document(
    doc_id: str, auth: AuthContext = Depends(require_perm("knowledge:doc:reindex"))
):
    doc = db.get("SELECT * FROM documents WHERE id=?", doc_id)
    if not doc:
        raise ApiError(404, "NOT_FOUND", "知识单元不存在")
    file_path = find_source_file(doc)
    if not file_path:
        raise ApiError(
            400,
            "NO_SOURCE",
            "该知识单元缺少原始文件（可能由文本直接创建），请重新上传以重建索引",
        )
    job = ingest.create_job(None, doc["filename"], doc["id"])

    def worker():
        try:
            ingest.ingest_file(
                {
                    "filePath": file_path,
                    "originalName": doc["filename"],
                    "title": doc["title"],
                    "category": doc["category"],
                    "source": doc["source"],
                    "ownerId": doc["owner_id"],
                    "jobId": job["id"],
                    "documentId": doc["id"],
                    "actor": auth.user,
                }
            )
        except Exception as e:
            print("[reindex]", e)

    threading.Thread(target=worker, daemon=True, name="reindex").start()
    return {"ok": True, "jobId": job["id"], "documentId": doc["id"]}


def find_source_file(doc):
    """定位知识单元的原始文件，用于重建索引。

    优先级：入库时归档的上传文件（`src_<知识单元 id>.<ext>`）-> 内置示例文档在 datasets/ 的同名文件。
    归档路径由 ingest.archive_source 统一生成，避免「按扩展名取上传目录里最新的文件」
    这种猜测式匹配 —— 多份同后缀知识单元并存时会绑定到别人的原文上。
    """
    for p in sorted(config.UPLOAD_DIR.glob(f"src_{doc['id']}.*")):
        return str(p)
    if doc.get("source") == "builtin" and doc.get("filename"):
        p = config.SAMPLE_DIR / doc["filename"]
        if p.exists():
            return str(p)
    return None


# ------------------------------------------------------------ 四维权限配置
@router.get("/documents/{doc_id}/acl")
def get_acl(
    doc_id: str,
    auth: AuthContext = Depends(
        require_perm("knowledge:doc:list", "knowledge:doc:acl")
    ),
):
    doc = db.get("SELECT * FROM documents WHERE id=?", doc_id)
    if not doc:
        raise ApiError(404, "NOT_FOUND", "知识单元不存在")
    return {
        "documentId": doc["id"],
        "title": doc["title"],
        "code": doc["code"],
        "subjects": acl.list_acl(doc["id"]),
        "signature": acl.signature(doc["id"]),
        "accessible": acl.evaluate(auth.ctx, doc["id"]) if auth.ctx else None,
    }


@router.put("/documents/{doc_id}/acl")
async def put_acl(
    doc_id: str,
    request: Request,
    auth: AuthContext = Depends(require_perm("knowledge:doc:acl")),
):
    body = await _json(request)
    doc = db.get("SELECT * FROM documents WHERE id=?", doc_id)
    if not doc:
        raise ApiError(404, "NOT_FOUND", "知识单元不存在")
    result = acl.set_acl(doc["id"], body.get("subjects") or [], auth.user)
    return {
        "ok": True,
        "documentId": doc["id"],
        "subjects": result["subjects"],
        "signature": acl.signature(doc["id"]),
        "effective": "权限规则已即时生效并同步至鉴权引擎缓存",
    }


@router.post("/acl/simulate")
async def simulate_acl(
    request: Request,
    auth: AuthContext = Depends(
        require_perm("knowledge:doc:acl", "knowledge:doc:list")
    ),
):
    """权限试算：验证四维 OR 逻辑（管理员在控制台可直接验证）。"""
    body = await _json(request)
    document_id = body.get("documentId")
    if not document_id:
        raise ApiError(400, "BAD_REQUEST", "缺少 documentId")
    user_id = body.get("userId")
    role_ids = body.get("roleIds") or []
    if user_id:
        u = db.get("SELECT * FROM users WHERE id=?", user_id)
        if not u:
            raise ApiError(404, "NOT_FOUND", "用户不存在")
        ctx = acl.build_user_context(u)
    else:
        department_id = body.get("departmentId")
        dep = acl.dep_info(department_id)
        names = []
        if role_ids:
            ph = ",".join("?" * len(role_ids))
            names = [
                r["name"]
                for r in db.all_rows(
                    f"SELECT name FROM roles WHERE id IN ({ph})", *role_ids
                )
            ]
        ctx = {
            "userId": "__simulate__",
            "displayName": "模拟用户",
            "departmentId": department_id,
            "departmentName": dep["name"],
            "departmentChain": list(dep["chain"] or []),
            "roleIds": role_ids,
            "roleCodes": [],
            "roleNames": names,
            "isSuperAdmin": False,
        }
    return {
        "ctx": ctx,
        "verdict": acl.evaluate(ctx, document_id),
        "acl": acl.list_acl(document_id),
    }


# ------------------------------------------------------------ 上传与批量导入
def _handle_ingest_async(opts, on_done=None):
    batch_id = uid("batch")
    job = ingest.create_job(batch_id, opts["originalName"], None)

    def worker():
        try:
            r = ingest.ingest_file(
                {
                    "filePath": opts["filePath"],
                    "originalName": opts["originalName"],
                    "title": opts.get("title"),
                    "category": opts.get("category"),
                    "source": opts.get("source") or "upload",
                    "ownerId": (opts.get("user") or {}).get("id"),
                    "batchId": batch_id,
                    "jobId": job["id"],
                    "description": opts.get("description"),
                    "actor": opts.get("user"),
                }
            )
            if r.get("ok") and opts.get("aclSubjects"):
                acl.set_acl(r["document"]["id"], opts["aclSubjects"], opts.get("user"))
        except Exception as e:
            print("[ingest]", e)
        finally:
            if on_done:
                on_done()

    threading.Thread(target=worker, daemon=True, name="ingest").start()
    return {
        "ok": True,
        "batchId": batch_id,
        "jobId": job["id"],
        "polling": f"/api/knowledge/jobs?batchId={batch_id}",
    }


@router.post("/upload")
async def upload_single(
    request: Request,
    file: UploadFile = File(None),
    title: str = Form(None),
    category: str = Form(None),
    description: str = Form(None),
    acl: str = Form(None),
    auth: AuthContext = Depends(require_perm("knowledge:doc:create")),
):
    if file is None or not file.filename:
        raise ApiError(400, "BAD_REQUEST", "未接收到上传文件")
    path = save_upload(file)
    return _handle_ingest_async(
        {
            "filePath": path,
            "originalName": fix_name(file.filename),
            "title": fix_name(title) if title else None,
            "category": fix_name(category) if category else "未分类",
            "description": fix_name(description) if description else None,
            "aclSubjects": _parse_acl(acl),
            "source": "upload",
            "user": auth.user,
        }
    )


@router.post("/upload-batch")
async def upload_batch(
    request: Request,
    files: list[UploadFile] = File(None),
    category: str = Form(None),
    acl: str = Form(None),
    auth: AuthContext = Depends(require_perm("knowledge:doc:create")),
):
    files = [f for f in (files or []) if f and f.filename]
    if not files:
        raise ApiError(400, "BAD_REQUEST", "未接收到上传文件")
    paths = [save_upload(f) for f in files]
    acl_subjects = _parse_acl(acl)
    cat = fix_name(category) if category else "批量导入"
    batch_id = uid("batch")
    jobs = [ingest.create_job(batch_id, fix_name(f.filename), None) for f in files]

    def worker():
        # 串行后台处理，避免同时占用过多内存与向量化算力
        for i, path in enumerate(paths):
            try:
                r = ingest.ingest_file(
                    {
                        "filePath": path,
                        "originalName": fix_name(files[i].filename),
                        "title": None,
                        "category": cat,
                        "source": "batch",
                        "ownerId": auth.user["id"],
                        "batchId": batch_id,
                        "jobId": jobs[i]["id"],
                        "actor": auth.user,
                    }
                )
                if r.get("ok") and acl_subjects:
                    acl.set_acl(r["document"]["id"], acl_subjects, auth.user)
            except Exception as e:
                print("[batch-ingest]", e)

    threading.Thread(target=worker, daemon=True, name="batch-ingest").start()
    return {
        "ok": True,
        "batchId": batch_id,
        "total": len(files),
        "jobs": [{"jobId": j["id"], "filename": j["filename"]} for j in jobs],
        "polling": f"/api/knowledge/jobs?batchId={batch_id}",
    }


@router.get("/jobs")
def list_jobs(
    batchId: str = "",
    auth: AuthContext = Depends(
        require_perm(
            "knowledge:doc:create", "knowledge:doc:list", "knowledge:doc:reindex"
        )
    ),
):
    jobs = ingest.list_jobs(batchId or None)
    batch_ids = list(dict.fromkeys(j["batch_id"] for j in jobs if j["batch_id"]))
    return {"items": jobs, "latestBatchId": batch_ids[0] if batch_ids else None}


@router.delete("/jobs/{job_id}")
def delete_job(
    job_id: str, auth: AuthContext = Depends(require_perm("knowledge:doc:create"))
):
    db.run("DELETE FROM ingest_jobs WHERE id=?", job_id)
    return {"ok": True}


# ------------------------------------------------------------ 分类 / 概览
@router.get("/categories")
def categories(auth: AuthContext = Depends(require_perm("knowledge:doc:list"))):
    return {"items": ingest.list_categories()}


@router.get("/overview")
def overview(auth: AuthContext = Depends(require_perm("knowledge:doc:list"))):
    return {
        "totals": metrics.totals(),
        "retriever": retriever.stats(),
        "embedProvider": embedder.active_provider(),
        "supportedFormats": config.UPLOAD["allowExt"],
        "unsupportedHint": "文件夹拖拽导入：浏览器会将文件夹内文件批量投递，系统按目录名自动归入「批量导入」分类",
    }


@router.get("/chunks")
def list_chunks(
    documentId: str,
    keyword: str = "",
    page: str = "1",
    pageSize: str = "20",
    auth: AuthContext = Depends(
        require_perm("knowledge:chunk:view", "knowledge:doc:list")
    ),
):
    if not documentId:
        raise ApiError(400, "BAD_REQUEST", "缺少 documentId")
    cond, params = ["document_id = ?"], [documentId]
    if keyword:
        cond.append("content LIKE ?")
        params.append(f"%{keyword}%")
    where = " AND ".join(cond)
    total = int(
        (db.get(f"SELECT COUNT(*) AS c FROM chunks WHERE {where}", *params) or {}).get(
            "c"
        )
        or 0
    )
    page_i, size_i = max(1, _int(page, 1)), min(200, _int(pageSize, 20))
    rows = db.all_rows(
        f"SELECT id, seq, content, char_count, token_count, heading, embed_provider, embed_dim, created_at "
        f"FROM chunks WHERE {where} ORDER BY seq LIMIT ? OFFSET ?",
        *params,
        size_i,
        (page_i - 1) * size_i,
    )
    return {"total": total, "page": page_i, "items": rows}


@router.get("/kg/stats")
def kg_stats(
    auth: AuthContext = Depends(
        require_perm("knowledge:doc:list", "config:system:view")
    ),
):
    """知识图谱规模与开关状态。"""
    return kg.stats()


@router.post("/kg/rebuild")
def kg_rebuild(
    auth: AuthContext = Depends(
        require_perm("knowledge:doc:update", "config:model:update")
    ),
):
    """为全部知识单元重建知识图谱（开关打开后需要执行一次才会生效）。"""
    if not kg.enabled():
        from ..errors import ApiError

        raise ApiError(
            400, "KG_DISABLED", "知识图谱开关未开启，请先在检索参数中开启后再重建"
        )
    docs = db.all_rows("SELECT id, title FROM documents ORDER BY created_at")
    total = {"documents": 0, "entities": 0, "relations": 0}
    for d in docs:
        chunks = db.all_rows(
            "SELECT id, heading, content FROM chunks WHERE document_id=? ORDER BY seq",
            d["id"],
        )
        if not chunks:
            continue
        r = kg.build_for_document(d["id"], chunks, doc_title=d["title"])
        total["documents"] += 1
        total["entities"] += r.get("entities") or 0
        total["relations"] += r.get("relations") or 0
    acl.write_audit(auth.user, "knowledge", "kg-rebuild", "kg", total)
    return {"ok": True, **total, "stats": kg.stats()}


# ------------------------------------------------------------ 内部工具
async def _json(request: Request):
    try:
        body = await request.json()
        return body if isinstance(body, dict) else {}
    except Exception:
        return {}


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


def _parse_acl(raw):
    if not raw:
        return []
    if isinstance(raw, list):
        return raw
    try:
        out = json.loads(raw)
        return out if isinstance(out, list) else []
    except Exception:
        return []


def _safe_unlink(path):
    try:
        os.remove(path)
    except Exception:
        pass
