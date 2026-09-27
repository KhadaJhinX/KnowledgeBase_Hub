'use strict';
/** 日志采集与看板服务 API：运营大盘 / 问答审计流水 / 操作审计 / 访问埋点 */
const express = require('express');
const db = require('../db');
const metrics = require('../services/metrics');
const acl = require('../services/acl');
const { requireAuth, requirePerm } = require('../middlewares/auth');

const router = express.Router();

router.get('/dashboard', requireAuth, requirePerm('dashboard:view'), (req, res) => {
  res.json(metrics.dashboard({ days: Math.min(60, Number(req.query.days) || 14) }));
});

/** 单次问答审计记录（2.9.8） */
router.get('/qa-logs', requireAuth, requirePerm('dashboard:audit', 'dashboard:view'), (req, res) => {
  const items = metrics.queryQaLogs({
    userId: req.query.mine === 'true' ? req.user.id : (req.query.userId || null),
    status: req.query.status || null,
    days: Number(req.query.days) || 30,
    limit: Math.min(200, Number(req.query.limit) || 50),
    offset: Number(req.query.offset) || 0,
    keyword: req.query.keyword || '',
  });
  const docTitles = new Map();
  const allDocIds = [...new Set(items.flatMap((i) => i.citations.map((c) => c.documentId)).filter(Boolean))];
  if (allDocIds.length) {
    db.all(`SELECT id, title FROM documents WHERE id IN (${allDocIds.map(() => '?').join(',')})`, ...allDocIds)
      .forEach((d) => docTitles.set(d.id, d.title));
  }
  res.json({
    items: items.map((i) => {
      const user = db.get('SELECT display_name, username FROM users WHERE id=?', i.user_id);
      const dep = i.department_id ? db.get('SELECT name FROM departments WHERE id=?', i.department_id) : null;
      return {
        ...i,
        userName: user ? user.display_name : i.user_id,
        departmentName: dep ? dep.name : null,
        citationTitles: i.citations.map((c) => docTitles.get(c.documentId) || c.title).filter(Boolean),
      };
    }),
    summary: {
      total: db.get('SELECT COUNT(*) AS c FROM qa_logs').c,
      blocked: db.get("SELECT COUNT(*) AS c FROM qa_logs WHERE status='permission_blocked'").c,
      cacheHit: db.get('SELECT COUNT(*) AS c FROM qa_logs WHERE faq_hit=1').c,
      avgLatency: Number(db.get('SELECT COALESCE(AVG(latency_ms),0) AS c FROM qa_logs').c.toFixed?.(1) ?? 0),
    },
  });
});

router.get('/qa-logs/:id', requireAuth, requirePerm('dashboard:audit'), (req, res) => {
  const row = db.get('SELECT * FROM qa_logs WHERE id=?', req.params.id);
  if (!row) return res.status(404).json({ code: 'NOT_FOUND', message: '审计记录不存在' });
  const parse = (v, fb) => { try { return JSON.parse(v || 'null') ?? fb; } catch { return fb; } };
  const ids = [...new Set([].concat(parse(row.recall_ids, []), parse(row.allowed_ids, []), parse(row.denied_ids, [])))];
  const chunkInfo = ids.length
    ? db.all(`SELECT c.id, c.document_id, c.seq, d.title AS document_title, d.code AS document_code
              FROM chunks c LEFT JOIN documents d ON d.id=c.document_id WHERE c.id IN (${ids.map(() => '?').join(',')})`, ...ids)
    : [];
  const infoMap = new Map(chunkInfo.map((c) => [c.id, c]));
  const user = db.get('SELECT display_name, username, title FROM users WHERE id=?', row.user_id);
  const dep = row.department_id ? db.get('SELECT name FROM departments WHERE id=?', row.department_id) : null;
  res.json({
    ...row,
    role_ids: parse(row.role_ids, []),
    recall_ids: parse(row.recall_ids, []),
    allowed_ids: parse(row.allowed_ids, []),
    denied_ids: parse(row.denied_ids, []),
    citations: parse(row.citations, []),
    recallDetail: parse(row.recall_ids, []).map((id) => ({
      chunkId: id,
      documentTitle: infoMap.get(id)?.document_title || '已删除',
      documentCode: infoMap.get(id)?.document_code || '',
      allowed: parse(row.allowed_ids, []).includes(id),
    })),
    userName: user?.display_name || row.user_id,
    userTitle: user?.title,
    departmentName: dep?.name || null,
  });
});

router.get('/audit-logs', requireAuth, requirePerm('dashboard:audit'), (req, res) => {
  res.json({
    items: metrics.queryAudit({
      type: req.query.type || null,
      days: Number(req.query.days) || 30,
      limit: Math.min(200, Number(req.query.limit) || 50),
      offset: Number(req.query.offset) || 0,
      keyword: req.query.keyword || '',
    }),
  });
});

router.get('/audit-logs/:id', requireAuth, requirePerm('dashboard:audit'), (req, res) => {
  const d = metrics.auditDetail(req.params.id);
  if (!d) return res.status(404).json({ code: 'NOT_FOUND', message: '审计记录不存在' });
  res.json(d);
});

/** 访问埋点：前端每次路由切换上报（PV/UV 统计） */
router.post('/visit', requireAuth, (req, res) => {
  metrics.recordView(req.user.id, req.body?.path || '/');
  res.json({ ok: true });
});

/** 权限隔离效果统计（看板「安全拦截」模块） */
router.get('/security', requireAuth, requirePerm('dashboard:view'), (req, res) => {
  const since = new Date(Date.now() - 14 * 86400_000).toISOString();
  const rows = db.all(
    `SELECT substr(created_at,1,10) AS day,
            SUM(CASE WHEN status='permission_blocked' THEN 1 ELSE 0 END) AS fullBlocked,
            SUM(CASE WHEN denied_ids IS NOT NULL AND denied_ids NOT IN ('[]','') THEN 1 ELSE 0 END) AS partialBlocked
     FROM qa_logs WHERE created_at >= ? GROUP BY day ORDER BY day`, since
  );
  const recent = db.all(
    `SELECT user_id, department_id, question, denied_ids, status, created_at FROM qa_logs
     WHERE denied_ids IS NOT NULL AND denied_ids NOT IN ('[]','') ORDER BY created_at DESC LIMIT 15`
  ).map((r) => {
    const u = db.get('SELECT display_name FROM users WHERE id=?', r.user_id);
    const dep = r.department_id ? db.get('SELECT name FROM departments WHERE id=?', r.department_id) : null;
    let denied = []; try { denied = JSON.parse(r.denied_ids || '[]'); } catch {}
    const titles = denied.length
      ? db.all(`SELECT DISTINCT d.title FROM chunks c JOIN documents d ON d.id=c.document_id WHERE c.id IN (${denied.map(() => '?').join(',')})`, ...denied).map((x) => x.title)
      : [];
    return {
      ...r, userName: u?.display_name, departmentName: dep?.name,
      deniedCount: denied.length, deniedTitles: titles,
    };
  });
  res.json({
    trend: rows,
    recent,
    totalFullBlocked: db.get("SELECT COUNT(*) AS c FROM qa_logs WHERE status='permission_blocked'").c,
    totalPartialBlocked: db.get("SELECT COUNT(*) AS c FROM qa_logs WHERE denied_ids IS NOT NULL AND denied_ids NOT IN ('[]','')").c,
    message: '召回结果在送入大模型之前由鉴权引擎裁剪：无权切片既不进入上下文，也不出现在回答与引用中，仅返回权限缺失提示。',
  });
});

module.exports = router;
