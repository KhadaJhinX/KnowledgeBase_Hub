'use strict';
/** 沉淀挖掘与缓存服务 API：FAQ 候选挖掘审核发布 / 已发布 FAQ 管理 / 缓存状态 */
const express = require('express');
const db = require('../db');
const faq = require('../services/faq');
const acl = require('../services/acl');
const { requireAuth, requirePerm } = require('../middlewares/auth');

const router = express.Router();

// ------------------------------------------------------------ 缓存状态
router.get('/cache', requireAuth, requirePerm('faq:candidate:list', 'faq:manage', 'faq:publish'), (req, res) => {
  const stats = faq.cacheStats();
  res.json({
    ...stats,
    rules: [
      '历史提问日志经语义去重 + 频次聚合，达到阈值的簇自动生成候选 FAQ',
      '管理员审核通过后打标上线，并同步写入内存缓存（毫秒级匹配）',
      '新提问优先匹配 FAQ 缓存：命中则直接返回标准答案，跳过向量检索与大模型生成',
    ],
    threshold: require('../config').FAQ,
  });
});

// ------------------------------------------------------------ 挖掘
router.post('/mine', requireAuth, requirePerm('faq:mine'), async (req, res) => {
  const { windowDays, threshold, minFreq } = req.body || {};
  const report = await faq.mine({
    windowDays: windowDays ? Number(windowDays) : undefined,
    threshold: threshold ? Number(threshold) : undefined,
    minFreq: minFreq ? Number(minFreq) : undefined,
  });
  acl.writeAudit(req.user, 'faq', 'mine', null, report);
  res.json({ ok: true, ...report, candidates: faq.listCandidates({ status: 'pending' }) });
});

// ------------------------------------------------------------ 候选 FAQ
router.get('/candidates', requireAuth, requirePerm('faq:candidate:list', 'faq:candidate:review', 'faq:publish'), (req, res) => {
  res.json({
    items: faq.listCandidates({ status: req.query.status || null, keyword: req.query.keyword || '' }),
    stats: {
      pending: db.get("SELECT COUNT(*) AS c FROM faq_candidates WHERE status='pending'").c,
      approved: db.get("SELECT COUNT(*) AS c FROM faq_candidates WHERE status='approved'").c,
      published: db.get("SELECT COUNT(*) AS c FROM faq_candidates WHERE status='published'").c,
      rejected: db.get("SELECT COUNT(*) AS c FROM faq_candidates WHERE status='rejected'").c,
      totalFreq: db.get("SELECT COALESCE(SUM(freq),0) AS c FROM faq_candidates").c,
    },
  });
});

router.put('/candidates/:id', requireAuth, requirePerm('faq:candidate:review'), (req, res) => {
  const { question, answer, reviewNote, status } = req.body || {};
  const row = faq.updateCandidate(req.params.id, { question, answer, reviewNote, status }, req.user);
  res.json({ ok: true, candidate: faq.listCandidates({}).find((c) => c.id === row.id) || row });
});

router.post('/candidates/:id/reject', requireAuth, requirePerm('faq:candidate:review'), (req, res) => {
  faq.rejectCandidate(req.params.id, req.body?.reviewNote || '人工驳回', req.user);
  res.json({ ok: true });
});

router.post('/candidates/merge', requireAuth, requirePerm('faq:candidate:review'), (req, res) => {
  const ids = req.body?.ids || [];
  if (ids.length < 2) return res.status(400).json({ code: 'BAD_REQUEST', message: '请至少选择两个候选进行合并' });
  const merged = faq.mergeCandidates(ids, req.user);
  res.json({ ok: true, candidate: merged });
});

/** 审核通过并发布上线（写入缓存） */
router.post('/candidates/:id/publish', requireAuth, requirePerm('faq:publish'), async (req, res) => {
  const cand = db.get('SELECT * FROM faq_candidates WHERE id=?', req.params.id);
  if (!cand) return res.status(404).json({ code: 'NOT_FOUND', message: '候选 FAQ 不存在' });
  if (cand.status === 'published') return res.status(400).json({ code: 'BAD_REQUEST', message: '该候选已发布上线' });
  const question = (req.body?.question || cand.question).trim();
  const answer = (req.body?.answer || cand.answer || '').trim();
  if (!answer) return res.status(400).json({ code: 'BAD_REQUEST', message: '标准应答不能为空' });
  const docIds = req.body?.docIds || JSON.parse(cand.related_docs || '[]');
  const saved = await faq.publish({
    question, answer, category: req.body?.category || null,
    docIds, sourceCandidate: cand.id, actor: req.user,
  });
  res.json({ ok: true, faq: saved, cacheEntries: faq.cacheStats().cachedEntries });
});

// ------------------------------------------------------------ 已发布 FAQ
router.get('/faqs', requireAuth, requirePerm('faq:manage', 'faq:candidate:list', 'faq:publish'), async (req, res) => {
  if (req.query.semantic === 'true') {
    const items = await faq.searchFaqs(req.query.keyword || '', Number(req.query.limit || 10));
    return res.json({
      items: items.map((x) => ({ ...x.faq, score: x.score })),
      semantic: true,
    });
  }
  res.json({ items: faq.listFaqs({ keyword: req.query.keyword || '', onlyEnabled: req.query.onlyEnabled === 'true' ? true : (req.query.onlyEnabled === 'false' ? false : null) }) });
});

router.post('/faqs', requireAuth, requirePerm('faq:publish'), async (req, res) => {
  const { question, answer, category, docIds } = req.body || {};
  if (!question || !answer) return res.status(400).json({ code: 'BAD_REQUEST', message: '问题与标准应答均不能为空' });
  const saved = await faq.publish({ question, answer, category, docIds: docIds || [], actor: req.user });
  res.json({ ok: true, faq: saved });
});

router.put('/faqs/:id', requireAuth, requirePerm('faq:manage'), async (req, res) => {
  const cur = db.get('SELECT * FROM faqs WHERE id=?', req.params.id);
  if (!cur) return res.status(404).json({ code: 'NOT_FOUND', message: 'FAQ 不存在' });
  const { question, answer, category, enabled } = req.body || {};
  db.run(
    `UPDATE faqs SET question=COALESCE(?,question), answer=COALESCE(?,answer), category=COALESCE(?,category),
     enabled=COALESCE(?,enabled) WHERE id=?`,
    question ?? null, answer ?? null, category ?? null,
    enabled === undefined ? null : (enabled ? 1 : 0), cur.id
  );
  if (question) {
    const vec = await faq.questionVector(question);
    db.run('UPDATE faqs SET embedding=?, normalized=? WHERE id=?', require('../services/embedder').serializeVector(vec), faq.coreKey(question), cur.id);
  }
  await faq.refreshCache();
  acl.writeAudit(req.user, 'faq', 'update', cur.id, req.body);
  res.json({ ok: true, faq: db.get('SELECT * FROM faqs WHERE id=?', cur.id) });
});

router.post('/faqs/:id/toggle', requireAuth, requirePerm('faq:manage'), async (req, res) => {
  const cur = db.get('SELECT * FROM faqs WHERE id=?', req.params.id);
  if (!cur) return res.status(404).json({ code: 'NOT_FOUND', message: 'FAQ 不存在' });
  const enabled = req.body?.enabled === undefined ? !cur.enabled : Boolean(req.body.enabled);
  await faq.setEnabled(cur.id, enabled, req.user);
  res.json({ ok: true, enabled, cacheEntries: faq.cacheStats().cachedEntries });
});

router.delete('/faqs/:id', requireAuth, requirePerm('faq:manage'), async (req, res) => {
  await faq.removeFaq(req.params.id, req.user);
  res.json({ ok: true });
});

/** 缓存命中验证：模拟提问直接命中缓存（不调用大模型） */
router.post('/cache/probe', requireAuth, requirePerm('faq:candidate:list', 'faq:manage', 'faq:publish'), async (req, res) => {
  const q = req.body?.question;
  if (!q) return res.status(400).json({ code: 'BAD_REQUEST', message: '请输入待探测的问题' });
  const t0 = Date.now();
  const r = await faq.matchCache(q);
  res.json({ ...r, elapsedMs: Date.now() - t0, cacheEntries: faq.cacheStats().cachedEntries });
});

module.exports = router;
