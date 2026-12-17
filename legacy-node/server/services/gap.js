'use strict';
/**
 * 知识缺口闭环服务
 *  - 检索未命中（no_hit）或置信度偏低（low_conf）的提问自动入池
 *  - 按「归一化问题 + 部门」聚合频次，形成知识建设需求
 *  - 支持一键转建为知识补充任务（生成待补充知识单元草稿）
 */
const config = require('../config');
const db = require('../db');
const acl = require('./acl');
const { uid, nowIso } = require('../utils');
const { normalizeQuestion } = require('./faq');

const CATEGORY_KEYWORDS = [
  { category: '财务报销', kw: ['报销', '差旅', '发票', '费用', '打款', '付款', '预算', '税率', '开票'] },
  { category: '人力资源', kw: ['薪酬', '工资', '绩效', '考核', '招聘', '入职', '离职', '社保', '公积金', '年假', '假期', '加班'] },
  { category: '客服售后', kw: ['退款', '退货', '换货', '物流', '快递', '破损', '投诉', '售后', '保价', '清关', '保税', '直邮'] },
  { category: '产品技术', kw: ['接口', 'api', '部署', '性能', '数据库', '故障', '排障', '配置', '升级'] },
  { category: '行政管理', kw: ['办公', '物资', '用车', '差旅申请', '会议室', '门禁', '工位'] },
  { category: '合规安全', kw: ['合规', '审计', '权限', '保密', '数据安全', '隐私'] },
];

function suggestCategory(question) {
  const q = String(question || '');
  let best = { category: '综合业务', score: 0 };
  for (const item of CATEGORY_KEYWORDS) {
    const score = item.kw.filter((k) => q.includes(k)).length;
    if (score > best.score) best = { category: item.category, score };
  }
  return best.category;
}

/**
 * 记录缺口（命中频次自增）
 * @param {object} o { question, departmentId, userId, score, reason }
 */
function recordGap({ question, departmentId = null, userId = null, score = 0, reason = 'no_hit' }) {
  const normalized = normalizeQuestion(question);
  if (!normalized || normalized.length < 3) return null;
  const now = nowIso();
  const existing = db.get('SELECT * FROM gaps WHERE normalized=? AND (department_id IS ? OR department_id = ?)', normalized, departmentId, departmentId);
  if (existing) {
    db.run(
      `UPDATE gaps SET freq = freq + 1, max_score = MAX(max_score, ?), question = ?, sample_user = COALESCE(?, sample_user),
       reason = CASE WHEN reason='low_conf' AND ?='no_hit' THEN 'no_hit' ELSE reason END, updated_at=? WHERE id=?`,
      score, question, userId, reason, now, existing.id
    );
    return db.get('SELECT * FROM gaps WHERE id=?', existing.id);
  }
  const id = uid('gap');
  db.run(
    `INSERT INTO gaps(id,question,normalized,department_id,sample_user,freq,max_score,reason,suggested_category,status,created_at,updated_at)
     VALUES(?,?,?,?,?,1,?,?,?,'open',?,?)`,
    id, question, normalized, departmentId, userId, score, reason, suggestCategory(question), now, now
  );
  return db.get('SELECT * FROM gaps WHERE id=?', id);
}

function listGaps({ status = null, departmentId = null, keyword = '', minFreq = null, order = 'freq' } = {}) {
  const cond = [];
  const params = [];
  if (status) { cond.push('g.status=?'); params.push(status); }
  if (departmentId) { cond.push('g.department_id=?'); params.push(departmentId); }
  if (keyword) { cond.push('(g.question LIKE ? OR g.suggested_category LIKE ?)'); params.push(`%${keyword}%`, `%${keyword}%`); }
  if (minFreq) { cond.push('g.freq >= ?'); params.push(minFreq); }
  const where = cond.length ? `WHERE ${cond.join(' AND ')}` : '';
  const orderBy = order === 'recent' ? 'g.updated_at DESC' : 'g.freq DESC, g.max_score DESC';
  const rows = db.all(
    `SELECT g.*, d.name AS department_name, u.display_name AS sample_user_name, doc.title AS task_doc_title, doc.code AS task_doc_code
     FROM gaps g
     LEFT JOIN departments d ON d.id = g.department_id
     LEFT JOIN users u ON u.id = g.sample_user
     LEFT JOIN documents doc ON doc.id = g.task_doc_id
     ${where} ORDER BY ${orderBy} LIMIT 500`,
    ...params
  );
  return rows.map((r) => ({
    ...r,
    severity: r.freq >= 10 ? 'high' : r.freq >= 4 ? 'medium' : 'low',
  }));
}

function stats() {
  const rows = db.all('SELECT status, COUNT(*) AS c, SUM(freq) AS f FROM gaps GROUP BY status');
  const out = { open: 0, tasked: 0, resolved: 0, ignored: 0, totalFreq: 0, total: 0 };
  for (const r of rows) {
    out[r.status] = r.c;
    out.total += r.c;
    out.totalFreq += r.f || 0;
  }
  return out;
}

function updateGap(id, patch, actor) {
  const cur = db.get('SELECT * FROM gaps WHERE id=?', id);
  if (!cur) throw Object.assign(new Error('知识缺口不存在'), { code: 'NOT_FOUND' });
  db.run(
    `UPDATE gaps SET status=COALESCE(?,status), suggested_category=COALESCE(?,suggested_category),
     task_doc_id=COALESCE(?,task_doc_id), updated_at=? WHERE id=?`,
    patch.status ?? null, patch.suggestedCategory ?? null, patch.taskDocId ?? null, nowIso(), id
  );
  acl.writeAudit(actor, 'gap', 'update', id, patch);
  return db.get('SELECT * FROM gaps WHERE id=?', id);
}

/**
 * 一键转建知识补充任务：生成待补充知识单元草稿，并回填关联
 */
function createTask(id, { title, category, description, ownerId, actor }) {
  const gap = db.get('SELECT * FROM gaps WHERE id=?', id);
  if (!gap) throw Object.assign(new Error('知识缺口不存在'), { code: 'NOT_FOUND' });
  const docId = uid('doc');
  const now = nowIso();
  const finalTitle = title || `【知识补全】${gap.question.slice(0, 40)}`;
  const seq = (Number(db.get('SELECT COUNT(*) AS c FROM documents').c) || 0) + 1;
  const code = `KU-${now.slice(0, 10).replace(/-/g, '')}-${String(seq).padStart(4, '0')}`;
  db.run(
    `INSERT INTO documents(id,code,title,filename,ext,size,category,source,status,enabled,chunk_count,token_count,char_count,version,description,parse_log,owner_id,created_at,updated_at)
     VALUES(?,?,?,NULL,NULL,0,?,'gap-task','draft',1,0,0,0,1,?,?,?,?,?)`,
    docId, code, finalTitle, category || gap.suggested_category || '综合业务',
    description || `由知识缺口一键转建：原始提问「${gap.question}」，累计提问 ${gap.freq} 次，最高相似度 ${gap.max_score}。请补充对应制度/说明文档后完成上传与切片。`,
    JSON.stringify([{ at: now, msg: '由知识缺口清单转建，等待上传文档正文' }]),
    ownerId || actor?.id || null, now, now
  );
  db.run(`UPDATE gaps SET status='tasked', task_doc_id=?, updated_at=? WHERE id=?`, docId, now, id);
  acl.writeAudit(actor, 'gap', 'create-task', id, { docId, title: finalTitle });
  return { gap: db.get('SELECT * FROM gaps WHERE id=?', id), document: db.get('SELECT * FROM documents WHERE id=?', docId) };
}

/** 缺口 -> 建设需求汇总（按建议分类聚合） */
function demands() {
  return db.all(
    `SELECT suggested_category AS category, COUNT(*) AS items, SUM(freq) AS totalFreq,
            MAX(max_score) AS maxScore, MIN(created_at) AS firstSeen
     FROM gaps WHERE status IN ('open','tasked') GROUP BY suggested_category ORDER BY totalFreq DESC`
  );
}

module.exports = { recordGap, listGaps, stats, updateGap, createTask, suggestCategory, demands, CATEGORY_KEYWORDS };
