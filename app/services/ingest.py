"""知识导入与解析服务（入库流水线）。

流程：解析 -> 清洗 -> 切片 -> 落库 -> 词频统计 -> 向量化 -> 检索索引刷新
全过程通过 ingest_jobs 表暴露进度，前端轮询展示解析/向量化进度条。

对齐 Node 参考实现 legacy-node/server/services/ingest.js。
"""

import json
import os
import time

from .. import config, db
from ..core.security import now_iso, uid
from . import acl, embedder, kg, parser, retriever
from .chunker import build_chunks, estimate_tokens

BATCH_SIZE = 12


def next_doc_code():
    row = db.get("SELECT COUNT(*) AS c FROM documents")
    seq = int((row or {}).get("c") or 0) + 1
    return f"KU-{now_iso()[:10].replace('-', '')}-{seq:04d}"


def create_job(batch_id, filename, document_id=None):
    job_id = uid("job")
    now = now_iso()
    db.run(
        "INSERT INTO ingest_jobs(id,batch_id,filename,document_id,status,progress,message,created_at,updated_at) "
        "VALUES(?,?,?,?,'queued',0,'已入队',?,?)",
        job_id,
        batch_id,
        filename,
        document_id,
        now,
        now,
    )
    return db.get("SELECT * FROM ingest_jobs WHERE id=?", job_id)


def update_job(job_id, status=None, progress=None, message=None, document_id=None):
    if not job_id:
        return
    db.run(
        "UPDATE ingest_jobs SET status=COALESCE(?,status), progress=COALESCE(?,progress), "
        "message=COALESCE(?,message), document_id=COALESCE(?,document_id), updated_at=? WHERE id=?",
        status,
        progress,
        message,
        document_id,
        now_iso(),
        job_id,
    )


def create_document(
    title,
    filename=None,
    ext=None,
    size=0,
    category=None,
    source=None,
    owner_id=None,
    description=None,
    status="pending",
):
    doc_id = uid("doc")
    now = now_iso()
    db.run(
        "INSERT INTO documents(id,code,title,filename,ext,size,category,source,status,enabled,chunk_count,"
        "token_count,char_count,version,description,parse_log,acl_signature,owner_id,created_at,updated_at) "
        "VALUES(?,?,?,?,?,?,?,?,?,1,0,0,0,1,?,?,?,?,?,?)",
        doc_id,
        next_doc_code(),
        title,
        filename,
        ext,
        size or 0,
        category or "未分类",
        source or "upload",
        status,
        description,
        "[]",
        None,
        owner_id,
        now,
        now,
    )
    return db.get("SELECT * FROM documents WHERE id=?", doc_id)


def append_parse_log(doc_id, entry):
    row = db.get("SELECT parse_log FROM documents WHERE id=?", doc_id)
    try:
        log = json.loads((row or {}).get("parse_log") or "[]")
        if not isinstance(log, list):
            log = []
    except Exception:
        log = []
    log.append({"at": now_iso(), **entry})
    db.run(
        "UPDATE documents SET parse_log=? WHERE id=?",
        json.dumps(log[-40:], ensure_ascii=False),
        doc_id,
    )


def ingest_file(opts):
    """完整入库：单文档（新建或重建索引）。

    opts: filePath / originalName / title / category / source / ownerId /
          batchId / jobId / documentId / aclSubjects / description / actor
    """
    file_path = opts.get("filePath")
    original_name = opts.get("originalName")
    source = opts.get("source") or "upload"
    owner_id = opts.get("ownerId")
    job_id = opts.get("jobId")
    description = opts.get("description")
    actor = opts.get("actor")
    t0 = time.time()
    doc = (
        db.get("SELECT * FROM documents WHERE id=?", opts["documentId"])
        if opts.get("documentId")
        else None
    )

    try:
        # ---------- 1) 解析
        update_job(job_id, status="parsing", progress=8, message="正在解析文档结构…")
        if doc:
            db.run(
                "UPDATE documents SET status='parsing', updated_at=? WHERE id=?",
                now_iso(),
                doc["id"],
            )
        parsed = parser.parse_document(file_path, original_name or file_path)
        update_job(
            job_id,
            status="parsing",
            progress=26,
            message=f"解析完成（引擎：{parsed['engine']}，原始 {parsed['size']} 字节）",
        )

        title = opts.get("title") or (
            doc["title"]
            if doc
            else os.path.splitext(os.path.basename(original_name or file_path))[0]
        )

        if not doc:
            doc = create_document(
                title,
                filename=original_name,
                ext=parsed["ext"],
                size=parsed["size"],
                category=opts.get("category"),
                source=source,
                owner_id=owner_id,
                description=description,
                status="parsing",
            )
            update_job(job_id, document_id=doc["id"])
            # 上传来源默认授予上传者个人专属权限（默认不公开，符合「默认无任何公开访问权限」）
            if owner_id and source != "builtin":
                acl.set_acl(doc["id"], [{"type": "user", "id": owner_id}], actor)
        db.run(
            "UPDATE documents SET title=?, filename=?, ext=?, size=?, status='parsing', updated_at=? WHERE id=?",
            title,
            original_name or doc["filename"],
            parsed["ext"],
            parsed["size"],
            now_iso(),
            doc["id"],
        )
        append_parse_log(
            doc["id"],
            {
                "msg": "文档解析完成",
                "engine": parsed["engine"],
                "chars": len(parsed["text"]),
                "warnings": parsed["warnings"],
                "durationMs": int((time.time() - t0) * 1000),
            },
        )

        # ---------- 2) 清洗 + 切片
        update_job(
            job_id, status="parsing", progress=34, message="正在进行文本清洗与语义切片…"
        )
        chunks = build_chunks(parsed["blocks"], {})
        if not chunks:
            err = ValueError("文档解析后可检索内容为空，请检查文件是否包含可提取文本")
            err.code = "EMPTY_CONTENT"
            raise err
        total_chars = sum(c["charCount"] for c in chunks)
        append_parse_log(
            doc["id"],
            {"msg": f"切片完成，共 {len(chunks)} 个知识切片", "chars": total_chars},
        )

        # ---------- 3) 落库切片
        update_job(
            job_id,
            status="indexing",
            progress=46,
            message=f"已生成 {len(chunks)} 个切片，写入索引…",
        )
        # 重建索引/覆盖导入前，先按切片回收旧切片的 DF 贡献（必须先于切片删除）
        embedder.drop_df_for_document(doc["id"])
        with db.tx():
            db.run("DELETE FROM chunks WHERE document_id=?", doc["id"])
            now = now_iso()
            for c in chunks:
                db.run(
                    "INSERT INTO chunks(id,document_id,seq,content,char_count,token_count,heading,"
                    "embed_provider,embed_dim,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
                    uid("ck"),
                    doc["id"],
                    c["seq"],
                    c["content"],
                    c["charCount"],
                    estimate_tokens(c["content"]),
                    c["heading"] or None,
                    embedder.active_provider(),
                    embedder.LOCAL_DIM,
                    now,
                )
            db.run(
                "UPDATE documents SET chunk_count=?, char_count=?, token_count=?, status='indexing', "
                "updated_at=? WHERE id=?",
                len(chunks),
                total_chars,
                sum(estimate_tokens(c["content"]) for c in chunks),
                now_iso(),
                doc["id"],
            )
        embedder.mark_df_dirty()

        # ---------- 4) 词频统计（DF）
        for c in chunks:
            embedder.bump_df(list(embedder.term_frequency(c["content"]).keys()))

        # ---------- 5) 向量化（含进度回调）
        stored = db.all_rows(
            "SELECT id, seq, content FROM chunks WHERE document_id=? ORDER BY seq",
            doc["id"],
        )
        provider = embedder.active_provider()
        dim = embedder.LOCAL_DIM
        warning = None
        vectors = []
        done = 0
        for i in range(0, len(stored), BATCH_SIZE):
            sl = stored[i : i + BATCH_SIZE]
            r = embedder.embed_batch([s["content"] for s in sl])
            provider, dim = r["provider"], r["dim"]
            warning = r.get("warning") or warning
            vectors.extend(r["vectors"])
            done += len(sl)
            update_job(
                job_id,
                status="indexing",
                progress=50 + round((done / max(1, len(stored))) * 40),
                message=f"向量化中 {done}/{len(stored)} 个切片…",
            )
        with db.tx():
            for s, vec in zip(stored, vectors):
                sparse = json.dumps(
                    [
                        [x["term"], x["weight"]]
                        for x in embedder.sparse_weights(s["content"], 30)
                    ],
                    ensure_ascii=False,
                )
                db.run(
                    "UPDATE chunks SET embedding=?, embed_provider=?, embed_dim=?, sparse=? WHERE id=?",
                    embedder.serialize_vector(vec),
                    provider,
                    dim,
                    sparse,
                    s["id"],
                )

        # ---------- 6) 知识图谱抽取（可开关，默认关闭）
        kg_summary = None
        if kg.enabled():
            try:
                kg_summary = kg.build_for_document(
                    doc["id"],
                    [
                        {
                            "id": s["id"],
                            "heading": next(
                                (
                                    c.get("heading")
                                    for c in chunks
                                    if c.get("seq") == s["seq"]
                                ),
                                None,
                            ),
                            "content": s["content"],
                        }
                        for s in stored
                    ],
                    doc_title=title,
                )
                append_parse_log(
                    doc["id"],
                    {
                        "msg": f"知识图谱抽取完成（{kg_summary.get('relations', 0)} 条事实、"
                        f"{kg_summary.get('entities', 0)} 个实体）",
                    },
                )
            except Exception as e:
                kg_summary = {"error": str(e)}

        # ---------- 7) 完成
        db.run(
            "UPDATE documents SET status='ready', enabled=1, updated_at=? WHERE id=?",
            now_iso(),
            doc["id"],
        )
        retriever.mark_dirty()
        archive_source(file_path, doc["id"])
        elapsed_ms = int((time.time() - t0) * 1000)
        append_parse_log(
            doc["id"],
            {
                "msg": f"向量化入库完成（provider={provider}, dim={dim}）",
                "chunks": len(chunks),
                "elapsedMs": elapsed_ms,
                "warning": warning,
            },
        )
        update_job(
            job_id,
            status="ready",
            progress=100,
            message=f"入库完成：{len(chunks)} 个切片已向量化",
        )
        if actor:
            acl.write_audit(
                actor,
                "doc",
                "reindex" if opts.get("documentId") else "import",
                doc["id"],
                {
                    "title": title,
                    "chunks": len(chunks),
                    "ext": parsed["ext"],
                    "source": source,
                    "elapsedMs": elapsed_ms,
                },
            )
        return {
            "ok": True,
            "document": db.get("SELECT * FROM documents WHERE id=?", doc["id"]),
            "chunks": len(chunks),
            "warning": warning,
            "elapsedMs": elapsed_ms,
            **({"kg": kg_summary} if kg_summary else {}),
        }
    except Exception as e:
        if doc:
            db.run(
                "UPDATE documents SET status='failed', updated_at=? WHERE id=?",
                now_iso(),
                doc["id"],
            )
            append_parse_log(doc["id"], {"msg": "入库失败", "error": str(e)})
        update_job(job_id, status="failed", message=f"入库失败：{e}")
        return {
            "ok": False,
            "error": str(e),
            "code": getattr(e, "code", "INGEST_ERROR"),
            "documentId": (doc or {}).get("id"),
        }


def delete_document(doc_id, actor):
    """删除知识单元（含切片、权限、热度）。"""
    doc = db.get("SELECT * FROM documents WHERE id=?", doc_id)
    if not doc:
        err = ValueError("知识单元不存在")
        err.code = "NOT_FOUND"
        raise err
    # 删除前按切片回收 DF，避免词频统计只增不减
    embedder.drop_df_for_document(doc_id)
    with db.tx():
        kg.clear_document(doc_id)
        db.run("DELETE FROM chunks WHERE document_id=?", doc_id)
        db.run("DELETE FROM doc_acl WHERE document_id=?", doc_id)
        db.run("DELETE FROM doc_cite_stats WHERE document_id=?", doc_id)
        db.run("DELETE FROM documents WHERE id=?", doc_id)
    remove_archived_source(doc_id)
    acl.invalidate()
    retriever.mark_dirty()
    acl.write_audit(
        actor, "doc", "delete", doc_id, {"title": doc["title"], "code": doc["code"]}
    )
    return {"ok": True}


def set_enabled(doc_id, enabled, actor):
    """启用 / 停用知识单元（停用后不参与检索）。"""
    db.run(
        "UPDATE documents SET enabled=?, status=?, updated_at=? WHERE id=?",
        1 if enabled else 0,
        "ready" if enabled else "disabled",
        now_iso(),
        doc_id,
    )
    retriever.mark_dirty()
    acl.write_audit(actor, "doc", "enable" if enabled else "disable", doc_id, {})
    return db.get("SELECT * FROM documents WHERE id=?", doc_id)


def update_document(doc_id, patch, actor):
    """更新知识单元元数据 + 权限（权限变更即时生效）。"""
    doc = db.get("SELECT * FROM documents WHERE id=?", doc_id)
    if not doc:
        err = ValueError("知识单元不存在")
        err.code = "NOT_FOUND"
        raise err
    db.run(
        "UPDATE documents SET title=COALESCE(?,title), category=COALESCE(?,category), "
        "description=COALESCE(?,description), updated_at=? WHERE id=?",
        patch.get("title"),
        patch.get("category"),
        patch.get("description"),
        now_iso(),
        doc_id,
    )
    if patch.get("acl") is not None:
        acl.set_acl(doc_id, patch["acl"], actor)
    acl.write_audit(
        actor,
        "doc",
        "update",
        doc_id,
        {
            "patch": {
                **patch,
                "acl": f"[{len(patch['acl'])} 项]" if patch.get("acl") else None,
            }
        },
    )
    return db.get("SELECT * FROM documents WHERE id=?", doc_id)


def list_documents(
    keyword="",
    category="",
    status="",
    source="",
    acl_type="",
    owner_id="",
    page=1,
    page_size=20,
    sort="updated",
):
    """知识单元台账列表。"""
    cond, params = [], []
    if keyword:
        cond.append("(d.title LIKE ? OR d.code LIKE ? OR d.filename LIKE ?)")
        params += [f"%{keyword}%"] * 3
    if category:
        cond.append("d.category = ?")
        params.append(category)
    if status:
        cond.append("d.status = ?")
        params.append(status)
    if source:
        cond.append("d.source = ?")
        params.append(source)
    if owner_id:
        cond.append("d.owner_id = ?")
        params.append(owner_id)
    if acl_type:
        cond.append(
            "EXISTS (SELECT 1 FROM doc_acl a WHERE a.document_id = d.id AND a.subject_type = ?)"
        )
        params.append(acl_type)
    where = f"WHERE {' AND '.join(cond)}" if cond else ""
    order_by = {
        "updated": "d.updated_at DESC",
        "created": "d.created_at DESC",
        "title": "d.title ASC",
        "chunks": "d.chunk_count DESC",
    }.get(sort, "d.updated_at DESC")

    total = int(
        (db.get(f"SELECT COUNT(*) AS c FROM documents d {where}", *params) or {}).get(
            "c"
        )
        or 0
    )
    rows = db.all_rows(
        "SELECT d.*, u.display_name AS owner_name FROM documents d "
        "LEFT JOIN users u ON u.id = d.owner_id "
        f"{where} ORDER BY {order_by} LIMIT ? OFFSET ?",
        *params,
        page_size,
        (page - 1) * page_size,
    )
    return {
        "total": total,
        "page": page,
        "pageSize": page_size,
        "items": [
            {
                **r,
                "acl": acl.list_acl(r["id"]),
                "aclTags": acl.summarize_acl(acl.acl_of(r["id"]))
                if acl.has_acl(r["id"])
                else ["未配置（默认不可访问）"],
            }
            for r in rows
        ],
    }


def get_document(doc_id):
    doc = db.get(
        "SELECT d.*, u.display_name AS owner_name FROM documents d "
        "LEFT JOIN users u ON u.id=d.owner_id WHERE d.id=?",
        doc_id,
    )
    if not doc:
        return None
    chunks = db.all_rows(
        "SELECT id, seq, content, char_count, token_count, heading FROM chunks WHERE document_id=? ORDER BY seq",
        doc_id,
    )
    cite = db.get(
        "SELECT COALESCE(SUM(count),0) AS c FROM doc_cite_stats WHERE document_id=?",
        doc_id,
    )
    return {
        **doc,
        "acl": acl.list_acl(doc_id),
        "chunks": chunks,
        "citeCount": cite["c"],
        "parseLog": _safe_json(doc["parse_log"], []),
    }


def _safe_json(s, fb):
    try:
        out = json.loads(s or "null")
        return fb if out is None else out
    except Exception:
        return fb


def list_categories():
    return db.all_rows(
        "SELECT category AS name, COUNT(*) AS count FROM documents WHERE category IS NOT NULL "
        "GROUP BY category ORDER BY count DESC"
    )


def list_jobs(batch_id=None):
    if batch_id:
        return db.all_rows(
            "SELECT * FROM ingest_jobs WHERE batch_id=? ORDER BY created_at ASC",
            batch_id,
        )
    return db.all_rows("SELECT * FROM ingest_jobs ORDER BY created_at DESC LIMIT 50")


def write_text_file(content):
    """把正文落到上传目录的临时 .md 文件，供入库流水线复用解析/切片链路。"""
    tmp = os.path.join(str(config.UPLOAD_DIR), f"{uid('txt')}.md")
    with open(tmp, "w", encoding="utf-8") as f:
        f.write(str(content))
    return tmp


def archive_source(file_path, doc_id):
    """把入库所用的原始文件归档到「按知识单元 id 命名」的稳定路径，供重建索引复用。

    只归档上传目录内的文件：内置示例文档位于 datasets/（只读素材），搬动会破坏演示语料，
    重建索引时由 routers/knowledge.find_source_file 回落 datasets 同名文件。
    """
    if not file_path:
        return None
    src = os.path.abspath(file_path)
    upload_dir = os.path.abspath(str(config.UPLOAD_DIR))
    if os.path.dirname(src) != upload_dir:
        return None
    dest = os.path.join(upload_dir, f"src_{doc_id}{os.path.splitext(src)[1].lower()}")
    if src == dest:
        return dest
    try:
        os.replace(src, dest)
    except OSError:
        return None
    return dest


def remove_archived_source(doc_id):
    """删除知识单元时一并清掉它的归档源文件（仅限上传目录内的 src_<id>.*）。

    内置示例文档的原文在 datasets/（只读素材），不在这里，因此不会被误删。
    """
    for path in config.UPLOAD_DIR.glob(f"src_{doc_id}.*"):
        try:
            os.remove(path)
        except OSError:
            pass
