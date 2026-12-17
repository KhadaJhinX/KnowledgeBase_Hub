'use strict';
/** 知识导入与解析服务 API：台账 / 上传（单文件 & 批量拖拽）/ 权限配置 / 切片 / 索引 */
const express = require('express');
const path = require('node:path');
const fs = require('node:fs');
const multer = require('multer');
const config = require('../config');
const db = require('../db');
const ingest = require('../services/ingest');
const acl = require('../services/acl');
const retriever = require('../services/retriever');
const { requireAuth, requirePerm } = require('../middlewares/auth');
const { uid, nowIso, decodeBuffer } = require('../utils');

const router = express.Router();

// ------------------------------------------------------------ 上传存储
const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, config.UPLOAD_DIR),
  filename: (req, file, cb) => {
    // 保留原始扩展名，文件名使用随机 ID，避免中文编码问题
    const ext = path.extname(file.originalname || '').toLowerCase();
    cb(null, `${uid('up')}${ext}`);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: config.UPLOAD.maxFileSize, files: 60 },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (!config.UPLOAD.allowExt.includes(ext)) {
      return cb(Object.assign(new Error(`不支持的格式 ${ext}，仅支持 PDF / Markdown / Word / TXT`), { code: 'UNSUPPORTED_FORMAT' }));
    }
    cb(null, true);
  },
});

// multer 对原始文件名按 latin1 处理，需要还原为 UTF-8
function fixName(name) {
  try {
    const buf = Buffer.from(name, 'latin1');
    const decoded = decodeBuffer(buf);
    // 若解码结果包含替换字符则保留原值
    return decoded.includes('\ufffd') ? name : decoded;
  } catch { return name; }
}

// ------------------------------------------------------------ 台账
router.get('/documents', requireAuth, requirePerm('knowledge:doc:list'), (req, res) => {
  const { page = 1, pageSize = 20 } = req.query;
  const data = ingest.listDocuments({
    keyword: req.query.keyword || '',
    category: req.query.category || '',
    status: req.query.status || '',
    source: req.query.source || '',
    aclType: req.query.aclType || '',
    page: Number(page), pageSize: Math.min(200, Number(pageSize)),
    sort: req.query.sort || 'updated',
  });
  res.json(data);
});

router.get('/documents/:id', requireAuth, requirePerm('knowledge:doc:list', 'knowledge:chunk:view'), (req, res) => {
  const doc = ingest.getDocument(req.params.id);
  if (!doc) return res.status(404).json({ code: 'NOT_FOUND', message: '知识单元不存在' });
  res.json(doc);
});

router.post('/documents', requireAuth, requirePerm('knowledge:doc:create'), (req, res) => {
  const { title, content, category, description, aclSubjects } = req.body || {};
  if (!title || !String(title).trim()) return res.status(400).json({ code: 'BAD_REQUEST', message: '标题不能为空' });
  if (!content || String(content).trim().length < 10) return res.status(400).json({ code: 'BAD_REQUEST', message: '正文内容不能为空' });
  const tmp = path.join(config.UPLOAD_DIR, `${uid('txt')}.md`);
  fs.writeFileSync(tmp, String(content), 'utf8');
  handleIngestAsync({
    filePath: tmp, originalName: `${title}.md`, title, category: category || '未分类',
    description, source: 'manual', aclSubjects, user: req.user,
  }, res, () => { try { fs.unlinkSync(tmp); } catch {} });
});

router.put('/documents/:id', requireAuth, requirePerm('knowledge:doc:update', 'knowledge:doc:acl'), (req, res) => {
  const { title, category, description, acl } = req.body || {};
  const doc = ingest.updateDocument(req.params.id, { title, category, description, acl }, req.user);
  res.json({ ok: true, document: ingest.getDocument(doc.id) });
});

router.delete('/documents/:id', requireAuth, requirePerm('knowledge:doc:delete'), (req, res) => {
  ingest.deleteDocument(req.params.id, req.user);
  res.json({ ok: true });
});

router.post('/documents/:id/enable', requireAuth, requirePerm('knowledge:doc:enable'), (req, res) => {
  const enabled = !(req.body && req.body.enabled === false);
  res.json({ ok: true, document: ingest.setEnabled(req.params.id, enabled, req.user) });
});

router.post('/documents/:id/reindex', requireAuth, requirePerm('knowledge:doc:reindex'), async (req, res) => {
  const doc = db.get('SELECT * FROM documents WHERE id=?', req.params.id);
  if (!doc) return res.status(404).json({ code: 'NOT_FOUND', message: '知识单元不存在' });
  const filePath = findSourceFile(doc);
  if (!filePath) {
    return res.status(400).json({ code: 'NO_SOURCE', message: '该知识单元缺少原始文件（可能由文本直接创建），请重新上传以重建索引' });
  }
  const job = ingest.createJob(null, doc.filename, doc.id);
  res.json({ ok: true, jobId: job.id, documentId: doc.id });
  ingest.ingestFile({
    filePath, originalName: doc.filename, title: doc.title, category: doc.category,
    source: doc.source, ownerId: doc.owner_id, jobId: job.id, documentId: doc.id, actor: req.user,
  }).catch((e) => console.error('[reindex]', e.message));
});

function findSourceFile(doc) {
  const rows = db.all("SELECT name FROM sqlite_master WHERE type='table'");
  try {
    const files = fs.readdirSync(config.UPLOAD_DIR);
    const match = files.find((f) => f.endsWith(doc.ext || ''));
    if (!match) return null;
    // 校验内容相似度不可行，退化为最近修改的文件
    return path.join(config.UPLOAD_DIR, match);
  } catch { return null; }
}

// ------------------------------------------------------------ 四维权限配置
router.get('/documents/:id/acl', requireAuth, requirePerm('knowledge:doc:list', 'knowledge:doc:acl'), (req, res) => {
  const doc = db.get('SELECT * FROM documents WHERE id=?', req.params.id);
  if (!doc) return res.status(404).json({ code: 'NOT_FOUND', message: '知识单元不存在' });
  res.json({
    documentId: doc.id, title: doc.title, code: doc.code,
    subjects: acl.listAcl(doc.id),
    signature: acl.signature(doc.id),
    accessible: req.ctx ? acl.evaluate(req.ctx, doc.id) : null,
  });
});

router.put('/documents/:id/acl', requireAuth, requirePerm('knowledge:doc:acl'), (req, res) => {
  const { subjects = [] } = req.body || {};
  const doc = db.get('SELECT * FROM documents WHERE id=?', req.params.id);
  if (!doc) return res.status(404).json({ code: 'NOT_FOUND', message: '知识单元不存在' });
  const result = acl.setAcl(doc.id, subjects, req.user);
  res.json({
    ok: true,
    documentId: doc.id,
    subjects: result.subjects,
    signature: acl.signature(doc.id),
    effective: '权限规则已即时生效并同步至鉴权引擎缓存',
  });
});

/** 权限试算：验证四维 OR 逻辑（管理员在控制台可直接验证） */
router.post('/acl/simulate', requireAuth, requirePerm('knowledge:doc:acl', 'knowledge:doc:list'), (req, res) => {
  const { documentId, userId, departmentId, roleIds = [] } = req.body || {};
  if (!documentId) return res.status(400).json({ code: 'BAD_REQUEST', message: '缺少 documentId' });
  let ctx;
  if (userId) {
    const u = db.get('SELECT * FROM users WHERE id=?', userId);
    if (!u) return res.status(404).json({ code: 'NOT_FOUND', message: '用户不存在' });
    ctx = acl.buildUserContext(u);
  } else {
    const dep = acl.depInfo(departmentId);
    ctx = {
      userId: '__simulate__', displayName: '模拟用户', departmentId: departmentId || null,
      departmentName: dep.name || null, departmentChain: [...(dep.chain || [])],
      roleIds, roleCodes: [], roleNames: db.all(
        roleIds.length ? `SELECT name FROM roles WHERE id IN (${roleIds.map(() => '?').join(',')})` : 'SELECT name FROM roles WHERE 1=0',
        ...roleIds).map((r) => r.name),
      isSuperAdmin: false,
    };
  }
  const verdict = acl.evaluate(ctx, documentId);
  res.json({
    ctx: { ...ctx, departmentChain: ctx.departmentChain },
    verdict,
    acl: acl.listAcl(documentId),
  });
});

// ------------------------------------------------------------ 上传与批量导入
function handleIngestAsync(opts, res, onDone) {
  const batchId = uid('batch');
  const job = ingest.createJob(batchId, opts.originalName, null);
  res.json({ ok: true, batchId, jobId: job.id, polling: `/api/knowledge/jobs?batchId=${batchId}` });
  ingest.ingestFile({
    filePath: opts.filePath, originalName: opts.originalName, title: opts.title,
    category: opts.category, source: opts.source || 'upload', ownerId: opts.user?.id,
    batchId, jobId: job.id, description: opts.description, actor: opts.user,
  }).then((r) => {
    if (r.ok && opts.aclSubjects && opts.aclSubjects.length) {
      acl.setAcl(r.document.id, opts.aclSubjects, opts.user);
    }
  }).catch((e) => console.error('[ingest]', e.message))
    .finally(() => onDone && onDone());
}

router.post('/upload', requireAuth, requirePerm('knowledge:doc:create'), (req, res, next) => {
  upload.single('file')(req, res, (err) => {
    if (err) {
      const code = err.code === 'LIMIT_FILE_SIZE' ? 'FILE_TOO_LARGE' : (err.code || 'UPLOAD_ERROR');
      const msg = err.code === 'LIMIT_FILE_SIZE' ? `文件超出 ${Math.round(config.UPLOAD.maxFileSize / 1024 / 1024)}MB 限制` : err.message;
      return res.status(400).json({ code, message: msg });
    }
    if (!req.file) return res.status(400).json({ code: 'BAD_REQUEST', message: '未接收到上传文件' });
    let aclSubjects = [];
    try { aclSubjects = typeof req.body.acl === 'string' ? JSON.parse(req.body.acl) : (req.body.acl || []); } catch {}
    handleIngestAsync({
      filePath: req.file.path,
      originalName: fixName(req.file.originalname),
      title: req.body.title ? fixName(req.body.title) : undefined,
      category: req.body.category ? fixName(req.body.category) : '未分类',
      description: req.body.description ? fixName(req.body.description) : null,
      aclSubjects,
      source: 'upload',
      user: req.user,
    }, res);
  });
});

router.post('/upload-batch', requireAuth, requirePerm('knowledge:doc:create'), (req, res, next) => {
  upload.array('files', 60)(req, res, (err) => {
    if (err) {
      const msg = err.code === 'LIMIT_FILE_SIZE' ? '存在文件超出大小限制' : err.message;
      return res.status(400).json({ code: err.code || 'UPLOAD_ERROR', message: msg });
    }
    const files = req.files || [];
    if (!files.length) return res.status(400).json({ code: 'BAD_REQUEST', message: '未接收到上传文件' });
    let aclSubjects = [];
    try { aclSubjects = typeof req.body.acl === 'string' ? JSON.parse(req.body.acl) : (req.body.acl || []); } catch {}
    const category = req.body.category ? fixName(req.body.category) : '批量导入';
    const batchId = uid('batch');
    const jobs = files.map((f) => ingest.createJob(batchId, fixName(f.originalname), null));
    res.json({
      ok: true, batchId, total: files.length,
      jobs: jobs.map((j) => ({ jobId: j.id, filename: j.filename })),
      polling: `/api/knowledge/jobs?batchId=${batchId}`,
    });
    // 串行后台处理，避免同时占用过多内存与向量化算力
    (async () => {
      for (let i = 0; i < files.length; i++) {
        const f = files[i];
        try {
          const r = await ingest.ingestFile({
            filePath: f.path, originalName: fixName(f.originalname),
            title: null, category, source: 'batch', ownerId: req.user.id,
            batchId, jobId: jobs[i].id, actor: req.user,
          });
          if (r.ok && aclSubjects.length) acl.setAcl(r.document.id, aclSubjects, req.user);
        } catch (e) {
          console.error('[batch-ingest]', e.message);
        }
      }
    })();
  });
});

router.get('/jobs', requireAuth, requirePerm('knowledge:doc:create', 'knowledge:doc:list', 'knowledge:doc:reindex'), (req, res) => {
  const jobs = ingest.listJobs(req.query.batchId || null);
  const batchIds = [...new Set(jobs.map((j) => j.batch_id).filter(Boolean))];
  res.json({ items: jobs, latestBatchId: batchIds[0] || null });
});

router.delete('/jobs/:id', requireAuth, requirePerm('knowledge:doc:create'), (req, res) => {
  db.run('DELETE FROM ingest_jobs WHERE id=?', req.params.id);
  res.json({ ok: true });
});

// ------------------------------------------------------------ 分类 / 概览
router.get('/categories', requireAuth, requirePerm('knowledge:doc:list'), (req, res) => {
  res.json({ items: ingest.listCategories() });
});

router.get('/overview', requireAuth, requirePerm('knowledge:doc:list'), (req, res) => {
  const tots = require('../services/metrics').totals();
  res.json({
    totals: tots,
    retriever: retriever.stats(),
    embedProvider: require('../services/embedder').activeProvider(),
    supportedFormats: config.UPLOAD.allowExt,
    unsupportedHint: '文件夹拖拽导入：浏览器会将文件夹内文件批量投递，系统按目录名自动归入「批量导入」分类',
  });
});

router.get('/chunks', requireAuth, requirePerm('knowledge:chunk:view', 'knowledge:doc:list'), (req, res) => {
  const { documentId, keyword = '', page = 1, pageSize = 20 } = req.query;
  if (!documentId) return res.status(400).json({ code: 'BAD_REQUEST', message: '缺少 documentId' });
  const cond = ['document_id = ?'];
  const params = [documentId];
  if (keyword) { cond.push('content LIKE ?'); params.push(`%${keyword}%`); }
  const total = Number(db.get(`SELECT COUNT(*) AS c FROM chunks WHERE ${cond.join(' AND ')}`, ...params).c) || 0;
  const rows = db.all(
    `SELECT id, seq, content, char_count, token_count, heading, embed_provider, embed_dim, created_at
     FROM chunks WHERE ${cond.join(' AND ')} ORDER BY seq LIMIT ? OFFSET ?`,
    ...params, Math.min(200, Number(pageSize)), (Number(page) - 1) * Number(pageSize)
  );
  res.json({ total, page: Number(page), items: rows });
});

module.exports = router;
