'use strict';
/**
 * 知识导入与解析服务（入库流水线）
 * 流程：解析 -> 清洗 -> 切片 -> 落库 -> 词频统计 -> 向量化 -> 检索索引刷新
 * 全过程通过 ingest_jobs 表暴露进度，前端轮询展示解析/向量化进度条。
 */
const fs = require('node:fs');
const path = require('node:path');
const config = require('../config');
const db = require('../db');
const parser = require('./parser');
const { buildChunks, estimateTokens } = require('./chunker');
const embedder = require('./embedder');
const retriever = require('./retriever');
const acl = require('./acl');
const { uid, nowIso, normalizeText } = require('../utils');

function nextDocCode() {
  const seq = (Number(db.get('SELECT COUNT(*) AS c FROM documents').c) || 0) + 1;
  return `KU-${nowIso().slice(0, 10).replace(/-/g, '')}-${String(seq).padStart(4, '0')}`;
}

function createJob(batchId, filename, documentId = null) {
  const id = uid('job');
  const now = nowIso();
  db.run(
    `INSERT INTO ingest_jobs(id,batch_id,filename,document_id,status,progress,message,created_at,updated_at)
     VALUES(?,?,?,?,'queued',0,'已入队',?,?)`,
    id, batchId || null, filename, documentId, now, now
  );
  return db.get('SELECT * FROM ingest_jobs WHERE id=?', id);
}

function updateJob(jobId, patch) {
  if (!jobId) return;
  db.run(
    `UPDATE ingest_jobs SET status=COALESCE(?,status), progress=COALESCE(?,progress), message=COALESCE(?,message),
     document_id=COALESCE(?,document_id), updated_at=? WHERE id=?`,
    patch.status ?? null, patch.progress ?? null, patch.message ?? null, patch.documentId ?? null, nowIso(), jobId
  );
}

function createDocument({ title, filename, ext, size, category, source, ownerId, description, status = 'pending' }) {
  const id = uid('doc');
  const now = nowIso();
  db.run(
    `INSERT INTO documents(id,code,title,filename,ext,size,category,source,status,enabled,chunk_count,token_count,char_count,version,description,parse_log,acl_signature,owner_id,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,1,0,0,0,1,?,?,?,?,?,?)`,
    id, nextDocCode(), title, filename || null, ext || null, size || 0,
    category || '未分类', source || 'upload', status, description || null,
    JSON.stringify([]), null, ownerId || null, now, now
  );
  return db.get('SELECT * FROM documents WHERE id=?', id);
}

function appendParseLog(docId, entry) {
  const row = db.get('SELECT parse_log FROM documents WHERE id=?', docId);
  let log = [];
  try { log = JSON.parse(row?.parse_log || '[]'); } catch { log = []; }
  log.push({ at: nowIso(), ...entry });
  db.run('UPDATE documents SET parse_log=? WHERE id=?', JSON.stringify(log.slice(-40)), docId);
}

/**
 * 完整入库：单文档（新建或重建索引）
 * @param {object} o { filePath, originalName, title, category, source, ownerId, batchId, jobId, documentId, aclSubjects, description, actor }
 */
async function ingestFile(o) {
  const {
    filePath, originalName, category, source = 'upload', ownerId,
    batchId = null, jobId = null, description = null, actor = null,
  } = o;
  const t0 = Date.now();
  let doc = o.documentId ? db.get('SELECT * FROM documents WHERE id=?', o.documentId) : null;

  try {
    // ---------- 1) 解析
    updateJob(jobId, { status: 'parsing', progress: 8, message: '正在解析文档结构…' });
    if (doc) db.run(`UPDATE documents SET status='parsing', updated_at=? WHERE id=?`, nowIso(), doc.id);
    const parsed = await parser.parseDocument(filePath, originalName || filePath);
    updateJob(jobId, { status: 'parsing', progress: 26, message: `解析完成（引擎：${parsed.engine}，原始 ${parsed.size} 字节）` });

    const title = o.title || (doc ? doc.title : path.basename(originalName || filePath).replace(/\.[^.]+$/, ''));

    if (!doc) {
      doc = createDocument({
        title, filename: originalName, ext: parsed.ext, size: parsed.size,
        category, source, ownerId, description, status: 'parsing',
      });
      updateJob(jobId, { documentId: doc.id });
      // 上传来源默认授予上传者个人专属权限（默认不公开，符合「默认无任何公开访问权限」）
      if (ownerId && source !== 'builtin') {
        acl.setAcl(doc.id, [{ type: 'user', id: ownerId }], actor);
      }
    }
    db.run(
      `UPDATE documents SET title=?, filename=?, ext=?, size=?, status='parsing', updated_at=? WHERE id=?`,
      title, originalName || doc.filename, parsed.ext, parsed.size, nowIso(), doc.id
    );
    appendParseLog(doc.id, {
      msg: '文档解析完成', engine: parsed.engine, chars: parsed.text.length,
      warnings: parsed.warnings, durationMs: Date.now() - t0,
    });

    // ---------- 2) 清洗 + 切片
    updateJob(jobId, { status: 'parsing', progress: 34, message: '正在进行文本清洗与语义切片…' });
    const chunks = buildChunks(parsed.blocks, {});
    if (!chunks.length) throw Object.assign(new Error('文档解析后可检索内容为空，请检查文件是否包含可提取文本'), { code: 'EMPTY_CONTENT' });
    const totalChars = chunks.reduce((n, c) => n + c.charCount, 0);
    appendParseLog(doc.id, { msg: `切片完成，共 ${chunks.length} 个知识切片`, chars: totalChars });

    // ---------- 3) 落库切片
    updateJob(jobId, { status: 'indexing', progress: 46, message: `已生成 ${chunks.length} 个切片，写入索引…` });
    db.tx(() => {
      db.run('DELETE FROM chunks WHERE document_id=?', doc.id);
      const now = nowIso();
      for (const c of chunks) {
        db.run(
          `INSERT INTO chunks(id,document_id,seq,content,char_count,token_count,heading,embed_provider,embed_dim,created_at)
           VALUES(?,?,?,?,?,?,?,?,?,?)`,
          uid('ck'), doc.id, c.seq, c.content, c.charCount, estimateTokens(c.content),
          c.heading || null, embedder.activeProvider(), embedder.LOCAL_DIM, now
        );
      }
      db.run(
        `UPDATE documents SET chunk_count=?, char_count=?, token_count=?, status='indexing', updated_at=? WHERE id=?`,
        chunks.length, totalChars, chunks.reduce((n, c) => n + estimateTokens(c.content), 0), nowIso(), doc.id
      );
    });
    embedder.markDfDirty();

    // ---------- 4) 词频统计（DF）
    for (const c of chunks) {
      embedder.bumpDf([...embedder.termFrequency(c.content).keys()]);
    }

    // ---------- 5) 向量化（含进度回调）
    const stored = db.all('SELECT id, seq, content FROM chunks WHERE document_id=? ORDER BY seq', doc.id);
    const CONCURRENCY = 12;
    let done = 0;
    const vectors = new Array(stored.length);
    let provider = embedder.activeProvider();
    let dim = embedder.LOCAL_DIM;
    let warning = null;
    for (let i = 0; i < stored.length; i += CONCURRENCY) {
      const slice = stored.slice(i, i + CONCURRENCY);
      const r = await embedder.embedBatch(slice.map((s) => s.content));
      provider = r.provider; dim = r.dim; warning = r.warning || warning;
      r.vectors.forEach((v, k) => { vectors[i + k] = v; });
      done += slice.length;
      updateJob(jobId, {
        status: 'indexing',
        progress: 50 + Math.round((done / stored.length) * 40),
        message: `向量化中 ${done}/${stored.length} 个切片…`,
      });
    }
    db.tx(() => {
      const stmt = db.getDb().prepare('UPDATE chunks SET embedding=?, embed_provider=?, embed_dim=?, sparse=? WHERE id=?');
      stored.forEach((s, i) => {
        const sparse = JSON.stringify(
          embedder.sparseWeights(s.content, 30).map((x) => [x.term, x.weight])
        );
        stmt.run(embedder.serializeVector(vectors[i]), provider, dim, sparse, s.id);
      });
    });

    // ---------- 6) 完成
    db.run(`UPDATE documents SET status='ready', enabled=1, updated_at=? WHERE id=?`, nowIso(), doc.id);
    retriever.markDirty();
    const elapsedMs = Date.now() - t0;
    appendParseLog(doc.id, {
      msg: `向量化入库完成（provider=${provider}, dim=${dim}）`,
      chunks: chunks.length, elapsedMs, warning,
    });
    updateJob(jobId, { status: 'ready', progress: 100, message: `入库完成：${chunks.length} 个切片已向量化` });
    if (actor) acl.writeAudit(actor, 'doc', o.documentId ? 'reindex' : 'import', doc.id, {
      title, chunks: chunks.length, ext: parsed.ext, source, elapsedMs,
    });
    return { ok: true, document: db.get('SELECT * FROM documents WHERE id=?', doc.id), chunks: chunks.length, warning, elapsedMs };
  } catch (e) {
    if (doc) {
      db.run(`UPDATE documents SET status='failed', updated_at=? WHERE id=?`, nowIso(), doc.id);
      appendParseLog(doc.id, { msg: '入库失败', error: e.message });
    }
    updateJob(jobId, { status: 'failed', message: `入库失败：${e.message}` });
    return { ok: false, error: e.message, code: e.code || 'INGEST_ERROR', documentId: doc?.id || null };
  }
}

/** 删除知识单元（含切片、权限、热度） */
function deleteDocument(docId, actor) {
  const doc = db.get('SELECT * FROM documents WHERE id=?', docId);
  if (!doc) throw Object.assign(new Error('知识单元不存在'), { code: 'NOT_FOUND' });
  db.tx(() => {
    db.run('DELETE FROM chunks WHERE document_id=?', docId);
    db.run('DELETE FROM doc_acl WHERE document_id=?', docId);
    db.run('DELETE FROM doc_cite_stats WHERE document_id=?', docId);
    db.run('DELETE FROM documents WHERE id=?', docId);
  });
  acl.invalidate();
  retriever.markDirty();
  acl.writeAudit(actor, 'doc', 'delete', docId, { title: doc.title, code: doc.code });
  return { ok: true };
}

/** 启用 / 停用知识单元（停用后不参与检索） */
function setEnabled(docId, enabled, actor) {
  db.run('UPDATE documents SET enabled=?, status=?, updated_at=? WHERE id=?',
    enabled ? 1 : 0, enabled ? 'ready' : 'disabled', nowIso(), docId);
  retriever.markDirty();
  acl.writeAudit(actor, 'doc', enabled ? 'enable' : 'disable', docId, {});
  return db.get('SELECT * FROM documents WHERE id=?', docId);
}

/** 更新知识单元元数据 + 权限（权限变更即时生效） */
function updateDocument(docId, patch, actor) {
  const doc = db.get('SELECT * FROM documents WHERE id=?', docId);
  if (!doc) throw Object.assign(new Error('知识单元不存在'), { code: 'NOT_FOUND' });
  db.run(
    `UPDATE documents SET title=COALESCE(?,title), category=COALESCE(?,category), description=COALESCE(?,description), updated_at=? WHERE id=?`,
    patch.title ?? null, patch.category ?? null, patch.description ?? null, nowIso(), docId
  );
  if (patch.acl) acl.setAcl(docId, patch.acl, actor);
  acl.writeAudit(actor, 'doc', 'update', docId, { patch: { ...patch, acl: patch.acl ? `[${patch.acl.length} 项]` : undefined } });
  return db.get('SELECT * FROM documents WHERE id=?', docId);
}

/** 知识单元台账列表 */
function listDocuments({ keyword = '', category = '', status = '', source = '', aclType = '', ownerId = '', page = 1, pageSize = 20, sort = 'updated' } = {}) {
  const cond = [];
  const params = [];
  if (keyword) { cond.push('(d.title LIKE ? OR d.code LIKE ? OR d.filename LIKE ?)'); params.push(`%${keyword}%`, `%${keyword}%`, `%${keyword}%`); }
  if (category) { cond.push('d.category = ?'); params.push(category); }
  if (status) { cond.push('d.status = ?'); params.push(status); }
  if (source) { cond.push('d.source = ?'); params.push(source); }
  if (ownerId) { cond.push('d.owner_id = ?'); params.push(ownerId); }
  if (aclType) {
    cond.push(`EXISTS (SELECT 1 FROM doc_acl a WHERE a.document_id = d.id AND a.subject_type = ?)`);
    params.push(aclType);
  }
  const where = cond.length ? `WHERE ${cond.join(' AND ')}` : '';
  const orderBy = {
    updated: 'd.updated_at DESC', created: 'd.created_at DESC',
    title: 'd.title ASC', chunks: 'd.chunk_count DESC',
  }[sort] || 'd.updated_at DESC';

  const total = Number(db.get(`SELECT COUNT(*) AS c FROM documents d ${where}`, ...params).c) || 0;
  const rows = db.all(
    `SELECT d.*, u.display_name AS owner_name FROM documents d
     LEFT JOIN users u ON u.id = d.owner_id
     ${where} ORDER BY ${orderBy} LIMIT ? OFFSET ?`,
    ...params, pageSize, (page - 1) * pageSize
  );
  return {
    total, page, pageSize,
    items: rows.map((r) => ({
      ...r,
      acl: acl.listAcl(r.id),
      aclTags: acl.hasAcl(r.id) ? acl.summarizeAcl(acl.aclOf(r.id)) : ['未配置（默认不可访问）'],
    })),
  };
}

function getDocument(docId) {
  const doc = db.get(
    `SELECT d.*, u.display_name AS owner_name FROM documents d LEFT JOIN users u ON u.id=d.owner_id WHERE d.id=?`, docId);
  if (!doc) return null;
  const chunks = db.all('SELECT id, seq, content, char_count, token_count, heading FROM chunks WHERE document_id=? ORDER BY seq', docId);
  const cite = db.get('SELECT COALESCE(SUM(count),0) AS c FROM doc_cite_stats WHERE document_id=?', docId);
  return { ...doc, acl: acl.listAcl(docId), chunks, citeCount: cite.c, parseLog: safeJson(doc.parse_log, []) };
}

function safeJson(s, fb) { try { return JSON.parse(s || 'null') ?? fb; } catch { return fb; } }

function listCategories() {
  const rows = db.all(`SELECT category AS name, COUNT(*) AS count FROM documents WHERE category IS NOT NULL GROUP BY category ORDER BY count DESC`);
  return rows;
}

function listJobs(batchId) {
  if (batchId) return db.all('SELECT * FROM ingest_jobs WHERE batch_id=? ORDER BY created_at ASC', batchId);
  return db.all('SELECT * FROM ingest_jobs ORDER BY created_at DESC LIMIT 50');
}

module.exports = {
  ingestFile, createDocument, deleteDocument, setEnabled, updateDocument,
  listDocuments, getDocument, listCategories, createJob, updateJob, listJobs,
  nextDocCode, appendParseLog,
};
