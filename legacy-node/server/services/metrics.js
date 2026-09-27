'use strict';
/**
 * 日志采集与看板服务
 *  - 异步记录每轮问答审计流水（用户 / 耗时 / Token / 命中与拦截切片）
 *  - 聚合产出运营大盘指标：PV / UV、知识单元总量、高频提问榜、知识热度榜、
 *    Token 消耗趋势、响应延时分布、FAQ 缓存命中率、知识库覆盖率
 */
const db = require('../db');
const { uid, nowIso, dayKey, round } = require('../utils');
const { normalizeQuestion } = require('./faq');

function recordQaLog(entry) {
  const id = uid('qa');
  const created = entry.createdAt || nowIso();
  const tokens = {
    prompt: entry.promptTokens || 0,
    completion: entry.completionTokens || 0,
  };
  db.run(
    `INSERT INTO qa_logs(id,conversation_id,user_id,department_id,role_ids,question,question_norm,answer,recall_ids,allowed_ids,denied_ids,citations,
      prompt_tokens,completion_tokens,total_tokens,latency_ms,retrieval_ms,gen_ms,top_score,status,faq_hit,llm_provider,created_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    id,
    entry.conversationId || null,
    entry.userId,
    entry.departmentId || null,
    JSON.stringify(entry.roleIds || []),
    String(entry.question || '').slice(0, 2000),
    normalizeQuestion(entry.question),
    entry.answer || null,
    JSON.stringify(entry.recallIds || []),
    JSON.stringify(entry.allowedIds || []),
    JSON.stringify(entry.deniedIds || []),
    JSON.stringify(entry.citations || []),
    tokens.prompt, tokens.completion, tokens.prompt + tokens.completion,
    entry.latencyMs || 0, entry.retrievalMs || 0, entry.genMs || 0,
    entry.topScore || 0, entry.status || 'ok', entry.faqHit ? 1 : 0,
    entry.llmProvider || null, created
  );
  // 知识热度累计
  const day = dayKey(created);
  for (const docId of new Set(entry.allowedDocIds || [])) {
    db.run(
      `INSERT INTO doc_cite_stats(document_id, day, count) VALUES(?,?,1)
       ON CONFLICT(document_id, day) DO UPDATE SET count = count + 1`,
      docId, day
    );
  }
  return id;
}

function recordView(userId, path, at) {
  const created = at || nowIso();
  db.run(
    'INSERT INTO page_views(id,user_id,path,day,created_at) VALUES(?,?,?,?,?)',
    uid('pv'), userId || null, path || '/', dayKey(created), created
  );
}

function rangeDays(days) {
  const out = [];
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(Date.now() - i * 86400_000);
    out.push(dayKey(d));
  }
  return out;
}

function sinceIso(days) {
  return new Date(Date.now() - days * 86400_000).toISOString();
}

function periodStats(sinceIsoStr) {
  const q = db.get(
    `SELECT COUNT(*) AS questions, COUNT(DISTINCT user_id) AS uv,
            COALESCE(SUM(total_tokens),0) AS tokens,
            COALESCE(AVG(latency_ms),0) AS avgLatency,
            COALESCE(SUM(faq_hit),0) AS faqHits,
            COALESCE(SUM(CASE WHEN status='permission_blocked' THEN 1 ELSE 0 END),0) AS blocked,
            COALESCE(SUM(CASE WHEN status IN ('no_hit','low_conf') THEN 1 ELSE 0 END),0) AS misses
     FROM qa_logs WHERE created_at >= ?`, sinceIsoStr
  );
  const pv = db.get('SELECT COUNT(*) AS c FROM page_views WHERE created_at >= ?', sinceIsoStr);
  return {
    questions: q.questions,
    uv: q.uv,
    pv: pv.c,
    tokens: q.tokens,
    avgLatency: round(q.avgLatency, 1),
    faqHitRate: q.questions ? round(q.faqHits / q.questions, 4) : 0,
    permissionBlocked: q.blocked,
    misses: q.misses,
  };
}

function pvTrend(days = 14) {
  const keys = rangeDays(days);
  const rows = db.all(
    `SELECT day, COUNT(*) AS pv, COUNT(DISTINCT user_id) AS uv FROM page_views WHERE day >= ? GROUP BY day`,
    keys[0]
  );
  const map = new Map(rows.map((r) => [r.day, r]));
  const loginRows = db.all(
    `SELECT substr(created_at,1,10) AS day, COUNT(*) AS logins FROM audit_logs WHERE type='auth' AND action='login' AND created_at >= ? GROUP BY day`,
    `${keys[0]}T00:00:00.000Z`
  );
  const loginMap = new Map(loginRows.map((r) => [r.day, r.logins]));
  return keys.map((k) => ({
    day: k,
    pv: map.get(k)?.pv || 0,
    uv: map.get(k)?.uv || 0,
    logins: loginMap.get(k) || 0,
  }));
}

function questionTrend(days = 14) {
  const keys = rangeDays(days);
  const rows = db.all(
    `SELECT substr(created_at,1,10) AS day, COUNT(*) AS count,
            COALESCE(SUM(faq_hit),0) AS cacheHits,
            COALESCE(SUM(CASE WHEN status='permission_blocked' THEN 1 ELSE 0 END),0) AS blocked
     FROM qa_logs WHERE created_at >= ? GROUP BY day`, `${keys[0]}T00:00:00.000Z`
  );
  const map = new Map(rows.map((r) => [r.day, r]));
  return keys.map((k) => ({
    day: k,
    count: map.get(k)?.count || 0,
    cacheHits: map.get(k)?.cacheHits || 0,
    blocked: map.get(k)?.blocked || 0,
  }));
}

function topQuestions(limit = 10, days = 30) {
  const rows = db.all(
    `SELECT question_norm, COUNT(*) AS count, MAX(created_at) AS lastAt, MIN(created_at) AS firstAt,
            SUM(CASE WHEN status='cache_hit' THEN 1 ELSE 0 END) AS cacheHits,
            SUM(CASE WHEN status IN ('no_hit','low_conf') THEN 1 ELSE 0 END) AS misses,
            SUM(CASE WHEN status='permission_blocked' THEN 1 ELSE 0 END) AS blocked,
            (SELECT question FROM qa_logs q2 WHERE q2.question_norm = qa_logs.question_norm ORDER BY created_at DESC LIMIT 1) AS sample
     FROM qa_logs WHERE created_at >= ? AND question_norm IS NOT NULL AND question_norm <> ''
     GROUP BY question_norm ORDER BY count DESC LIMIT ?`,
    sinceIso(days), limit
  );
  return rows;
}

function topCitedDocuments(limit = 10, days = 30) {
  const rows = db.all(
    `SELECT s.document_id, SUM(s.count) AS count, d.title, d.code, d.category
     FROM doc_cite_stats s LEFT JOIN documents d ON d.id = s.document_id
     WHERE s.day >= ? GROUP BY s.document_id ORDER BY count DESC LIMIT ?`,
    dayKey(new Date(Date.now() - days * 86400_000)), limit
  );
  return rows;
}

function tokenTrend(days = 14) {
  const keys = rangeDays(days);
  const rows = db.all(
    `SELECT substr(created_at,1,10) AS day, COALESCE(SUM(prompt_tokens),0) AS promptTokens,
            COALESCE(SUM(completion_tokens),0) AS completionTokens, COALESCE(SUM(total_tokens),0) AS totalTokens
     FROM qa_logs WHERE created_at >= ? GROUP BY day`, `${keys[0]}T00:00:00.000Z`
  );
  const map = new Map(rows.map((r) => [r.day, r]));
  return keys.map((k) => map.get(k) || { day: k, promptTokens: 0, completionTokens: 0, totalTokens: 0 });
}

function latencyDistribution(days = 14) {
  const rows = db.all('SELECT latency_ms FROM qa_logs WHERE created_at >= ?', sinceIso(days));
  const buckets = [
    { label: '<300ms', min: 0, max: 300, count: 0 },
    { label: '300-800ms', min: 300, max: 800, count: 0 },
    { label: '0.8-1.5s', min: 800, max: 1500, count: 0 },
    { label: '1.5-3s', min: 1500, max: 3000, count: 0 },
    { label: '3-6s', min: 3000, max: 6000, count: 0 },
    { label: '>6s', min: 6000, max: Infinity, count: 0 },
  ];
  for (const r of rows) {
    const b = buckets.find((x) => r.latency_ms >= x.min && r.latency_ms < x.max);
    if (b) b.count++;
  }
  return buckets.map(({ label, count }) => ({ label, count }));
}

function coverage() {
  const totalDocs = Number(db.get('SELECT COUNT(*) AS c FROM documents WHERE status IN (\'ready\',\'disabled\')').c) || 0;
  const citedDocs = Number(db.get('SELECT COUNT(DISTINCT document_id) AS c FROM doc_cite_stats').c) || 0;
  const totalChunks = Number(db.get('SELECT COUNT(*) AS c FROM chunks').c) || 0;
  const citedChunks = Number(db.get('SELECT COUNT(DISTINCT json_each.value) AS c FROM qa_logs, json_each(qa_logs.allowed_ids) WHERE qa_logs.allowed_ids IS NOT NULL').c) || 0;
  return {
    documentCoverage: totalDocs ? round(citedDocs / totalDocs, 4) : 0,
    chunkCoverage: totalChunks ? round(Math.min(1, citedChunks / totalChunks), 4) : 0,
    citedDocuments: citedDocs,
    totalDocuments: totalDocs,
    citedChunks,
    totalChunks,
  };
}

function totals() {
  const q = (sql) => Number(db.get(sql).c) || 0;
  return {
    documents: q('SELECT COUNT(*) AS c FROM documents WHERE status <> \'draft\''),
    readyDocuments: q("SELECT COUNT(*) AS c FROM documents WHERE status='ready'"),
    disabledDocuments: q("SELECT COUNT(*) AS c FROM documents WHERE status='disabled'"),
    draftDocuments: q("SELECT COUNT(*) AS c FROM documents WHERE status='draft'"),
    chunks: q('SELECT COUNT(*) AS c FROM chunks'),
    terms: q('SELECT COUNT(*) AS c FROM term_stats'),
    users: q('SELECT COUNT(*) AS c FROM users'),
    activeUsers: q("SELECT COUNT(*) AS c FROM users WHERE status='active'"),
    roles: q('SELECT COUNT(*) AS c FROM roles'),
    departments: q('SELECT COUNT(*) AS c FROM departments'),
    aclEntries: q('SELECT COUNT(*) AS c FROM doc_acl'),
    faqs: q('SELECT COUNT(*) AS c FROM faqs'),
    faqPublished: q('SELECT COUNT(*) AS c FROM faqs WHERE enabled=1'),
    faqCandidatesPending: q("SELECT COUNT(*) AS c FROM faq_candidates WHERE status='pending'"),
    faqHits: q('SELECT COALESCE(SUM(hit_count),0) AS c FROM faqs'),
    gapsOpen: q("SELECT COUNT(*) AS c FROM gaps WHERE status='open'"),
    gapsTotal: q('SELECT COUNT(*) AS c FROM gaps'),
    conversations: q('SELECT COUNT(*) AS c FROM conversations'),
    qaLogs: q('SELECT COUNT(*) AS c FROM qa_logs'),
    auditLogs: q('SELECT COUNT(*) AS c FROM audit_logs'),
  };
}

function dashboard({ days = 14 } = {}) {
  const t = totals();
  const cover = coverage();
  return {
    generatedAt: nowIso(),
    totals: t,
    today: periodStats(`${dayKey()}T00:00:00.000Z`),
    week: periodStats(sinceIso(7)),
    month: periodStats(sinceIso(30)),
    pvTrend: pvTrend(days),
    questionTrend: questionTrend(days),
    tokenTrend: tokenTrend(days),
    latencyBuckets: latencyDistribution(days),
    topQuestions: topQuestions(10, 30),
    topCited: topCitedDocuments(10, 30),
    coverage: cover,
    cache: {
      hitRate: (() => {
        const r = db.get(`SELECT COUNT(*) AS total, COALESCE(SUM(faq_hit),0) AS hits FROM qa_logs WHERE created_at >= ?`, sinceIso(30));
        return r.total ? round(r.hits / r.total, 4) : 0;
      })(),
      publishedFaqs: t.faqPublished,
      totalFaqHits: t.faqHits,
    },
    system: {
      avgAnswerLatency: periodStats(sinceIso(7)).avgLatency,
      permissionBlocked7d: periodStats(sinceIso(7)).permissionBlocked,
    },
  };
}

function queryQaLogs({ userId, status, days = 30, limit = 100, offset = 0, keyword = '' } = {}) {
  const cond = ['created_at >= ?'];
  const params = [sinceIso(days)];
  if (userId) { cond.push('user_id = ?'); params.push(userId); }
  if (status) { cond.push('status = ?'); params.push(status); }
  if (keyword) { cond.push('(question LIKE ? OR answer LIKE ?)'); params.push(`%${keyword}%`, `%${keyword}%`); }
  const rows = db.all(
    `SELECT * FROM qa_logs WHERE ${cond.join(' AND ')} ORDER BY created_at DESC LIMIT ? OFFSET ?`,
    ...params, limit, offset
  );
  return rows.map((r) => ({
    ...r,
    role_ids: safe(r.role_ids, []),
    recall_ids: safe(r.recall_ids, []),
    allowed_ids: safe(r.allowed_ids, []),
    denied_ids: safe(r.denied_ids, []),
    citations: safe(r.citations, []),
  }));
}

function safe(v, fb) { try { return JSON.parse(v || 'null') ?? fb; } catch { return fb; } }

/** 解析审计记录详情（文档预览抽屉用） */
function auditDetail(logId) {
  const row = db.get('SELECT * FROM audit_logs WHERE id=?', logId);
  if (!row) return null;
  return { ...row, detail: safe(row.detail, {}) };
}

function queryAudit({ type, days = 30, limit = 100, offset = 0, actorId, keyword } = {}) {
  const cond = ['created_at >= ?'];
  const params = [sinceIso(days)];
  if (type) { cond.push('type = ?'); params.push(type); }
  if (actorId) { cond.push('actor_id = ?'); params.push(actorId); }
  if (keyword) { cond.push('(action LIKE ? OR target LIKE ? OR actor_name LIKE ?)'); params.push(`%${keyword}%`, `%${keyword}%`, `%${keyword}%`); }
  return db.all(`SELECT * FROM audit_logs WHERE ${cond.join(' AND ')} ORDER BY created_at DESC LIMIT ? OFFSET ?`, ...params, limit, offset)
    .map((r) => ({ ...r, detail: safe(r.detail, {}) }));
}

module.exports = {
  recordQaLog, recordView, dashboard, totals, coverage,
  pvTrend, questionTrend, topQuestions, topCitedDocuments, tokenTrend, latencyDistribution,
  queryQaLogs, queryAudit, auditDetail, periodStats,
};
