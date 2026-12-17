'use strict';
/** 知识缺口闭环 API：缺口清单 / 频次统计 / 一键转建补全任务 */
const express = require('express');
const db = require('../db');
const gap = require('../services/gap');
const ingest = require('../services/ingest');
const acl = require('../services/acl');
const { requireAuth, requirePerm } = require('../middlewares/auth');

const router = express.Router();

router.get('/', requireAuth, requirePerm('gap:list'), (req, res) => {
  res.json({
    items: gap.listGaps({
      status: req.query.status || null,
      departmentId: req.query.departmentId || null,
      keyword: req.query.keyword || '',
      order: req.query.order || 'freq',
    }),
    stats: gap.stats(),
    demands: gap.demands(),
  });
});

router.get('/demands', requireAuth, requirePerm('gap:list'), (req, res) => {
  res.json({ items: gap.demands() });
});

router.put('/:id', requireAuth, requirePerm('gap:list'), (req, res) => {
  const { status, suggestedCategory } = req.body || {};
  res.json({ ok: true, gap: gap.updateGap(req.params.id, { status, suggestedCategory }, req.user) });
});

/** 一键转建知识补充任务（生成待补充知识单元草稿） */
router.post('/:id/task', requireAuth, requirePerm('gap:task'), (req, res) => {
  const { title, category, description, content } = req.body || {};
  const r = gap.createTask(req.params.id, {
    title, category, description, ownerId: req.user.id, actor: req.user,
  });

  // 若同请求携带了正文，则直接完成知识补全（导入并切片入库）
  if (content && String(content).trim().length >= 10) {
    const path = require('node:path');
    const fs = require('node:fs');
    const config = require('../config');
    const { uid } = require('../utils');
    const tmp = path.join(config.UPLOAD_DIR, `${uid('gaptask')}.md`);
    fs.writeFileSync(tmp, String(content), 'utf8');
    const job = ingest.createJob(null, `${title || '缺口补全'}.md`, r.document.id);
    ingest.ingestFile({
      filePath: tmp, originalName: `${title || '缺口补全'}.md`,
      title: title || r.document.title, category: category || r.document.category,
      source: 'gap-task', ownerId: req.user.id, jobId: job.id, documentId: r.document.id,
      aclSubjects: req.body.acl || [], actor: req.user,
    }).then(async (out) => {
      if (out.ok) {
        db.run(`UPDATE gaps SET status='resolved', updated_at=? WHERE id=?`, new Date().toISOString(), req.params.id);
        if (req.body.acl && req.body.acl.length) acl.setAcl(r.document.id, req.body.acl, req.user);
        // 缺口转建后，其历史提问可由 FAQ 缓存兜底：此处不自动发布，交由管理员审核
      }
      try { fs.unlinkSync(tmp); } catch {}
    }).catch((e) => console.error('[gap-task]', e.message));
    return res.json({ ok: true, ...r, jobId: job.id, mode: 'with-content' });
  }

  res.json({ ok: true, ...r, mode: 'draft-only' });
});

module.exports = router;
