'use strict';
/**
 * 沉淀挖掘与 FAQ 缓存服务
 *  1) 挖掘：对历史问答日志做语义去重 + 频次聚合，达到阈值自动生成候选 FAQ
 *  2) 审核：候选 FAQ 支持人工编辑采纳 / 驳回
 *  3) 发布：通过后打标上线并写入内存缓存（毫秒级命中）
 *  4) 缓存：新问答优先匹配 FAQ 缓存，命中直接返回标准答案，省去大模型调用
 */
const config = require('../config');
const db = require('../db');
const embedder = require('./embedder');
const acl = require('./acl');
const { uid, nowIso, tokenize, isStopword, clamp, round } = require('../utils');

// ------------------------------------------------------------ 问题归一化
const POLITE = /^(请问一下|请问|麻烦问一下|麻烦|帮我|你好|您好|我想咨询一下|我想问一下|我想问|想问一下|咨询一下|请教一下|问一下)+/;

function normalizeQuestion(q) {
  let s = String(q || '').toLowerCase();
  s = s.replace(/[\s,，。.！!？?；;：:、"'"'（）()【】\[\]{}~～·]/g, '');
  s = s.replace(POLITE, '');
  s = s.replace(POLITE, '');
  return s.slice(0, 120);
}

const VALIDATION = /[吗呢啊呀吧了的么]$/;
function coreKey(q) {
  const n = normalizeQuestion(q);
  return VALIDATION.test(n) ? n.slice(0, -1) : n;
}

// ------------------------------------------------------------ FAQ 内存缓存
const cache = {
  byKey: new Map(),     // coreKey -> entry
  list: [],             // 带向量的已发布 FAQ
  version: 0,
};

const qvecMemo = new Map();

async function questionVector(text) {
  const key = coreKey(text);
  if (qvecMemo.has(key)) return qvecMemo.get(key);
  const r = await embedder.embedQuery(text);
  qvecMemo.set(key, r.vector);
  if (qvecMemo.size > 5000) qvecMemo.clear();
  return r.vector;
}

async function refreshCache() {
  const rows = db.all('SELECT * FROM faqs WHERE enabled=1');
  cache.byKey.clear();
  cache.list = [];
  for (const r of rows) {
    const key = coreKey(r.question);
    const entry = { faqId: r.id, question: r.question, answer: r.answer, hitCount: r.hit_count, docIds: safeArr(r.doc_ids), category: r.category };
    cache.byKey.set(key, entry);
    let vec = embedder.deserializeVector(r.embedding);
    if (!vec) {
      vec = await questionVector(r.question);
      db.run('UPDATE faqs SET embedding=? WHERE id=?', embedder.serializeVector(vec), r.id);
    }
    cache.list.push({ ...entry, vector: vec });
  }
  cache.version++;
  return cache.list.length;
}

function safeArr(v) {
  try { return JSON.parse(v || '[]'); } catch { return []; }
}

/**
 * FAQ 缓存匹配（毫秒级）
 * @returns {Promise<{hit:boolean, score:number, entry?:object, mode?:string}>}
 */
async function matchCache(question) {
  const key = coreKey(question);
  // 1) 精确归一化命中
  const exact = cache.byKey.get(key);
  if (exact) return { hit: true, score: 1, entry: exact, mode: 'exact' };
  if (!cache.list.length) return { hit: false, score: 0 };
  // 2) 语义近邻命中
  const qv = await questionVector(question);
  let best = null;
  for (const f of cache.list) {
    if (!f.vector) continue;
    const s = embedder.cosine(qv, f.vector);
    if (!best || s > best.score) best = { score: s, entry: f };
  }
  if (best && best.score >= config.FAQ.cacheHitScore) {
    return { hit: true, score: round(best.score), entry: best.entry, mode: 'semantic' };
  }
  return { hit: false, score: best ? round(best.score) : 0 };
}

async function bumpHit(faqId) {
  db.run('UPDATE faqs SET hit_count = hit_count + 1 WHERE id=?', faqId);
}

// ------------------------------------------------------------ 已发布 FAQ 管理
async function publish({ question, answer, category, docIds = [], sourceCandidate = null, actor = null }) {
  const id = uid('faq');
  const vec = await questionVector(question);
  const now = nowIso();
  db.run(
    `INSERT INTO faqs(id,question,answer,normalized,embedding,source_candidate,doc_ids,category,enabled,hit_count,published_by,published_at,created_at)
     VALUES(?,?,?,?,?,?,?,?,1,0,?,?,?)`,
    id, question, answer, coreKey(question), embedder.serializeVector(vec), sourceCandidate,
    JSON.stringify(docIds), category || null, actor?.id || null, now, now
  );
  if (sourceCandidate) {
    db.run(`UPDATE faq_candidates SET status='published', reviewed_by=?, reviewed_at=?, updated_at=? WHERE id=?`,
      actor?.id || null, now, now, sourceCandidate);
  }
  acl.writeAudit(actor, 'faq', 'publish', id, { question, sourceCandidate });
  await refreshCache();
  return db.get('SELECT * FROM faqs WHERE id=?', id);
}

function setEnabled(faqId, enabled, actor) {
  db.run('UPDATE faqs SET enabled=? WHERE id=?', enabled ? 1 : 0, faqId);
  acl.writeAudit(actor, 'faq', enabled ? 'enable' : 'disable', faqId, {});
  return refreshCache();
}

function removeFaq(faqId, actor) {
  db.run('DELETE FROM faqs WHERE id=?', faqId);
  acl.writeAudit(actor, 'faq', 'delete', faqId, {});
  return refreshCache();
}

function listFaqs({ keyword = '', onlyEnabled = null } = {}) {
  const cond = [];
  const params = [];
  if (keyword) { cond.push('(question LIKE ? OR answer LIKE ?)'); params.push(`%${keyword}%`, `%${keyword}%`); }
  if (onlyEnabled !== null) { cond.push('enabled=?'); params.push(onlyEnabled ? 1 : 0); }
  const where = cond.length ? `WHERE ${cond.join(' AND ')}` : '';
  return db.all(`SELECT * FROM faqs ${where} ORDER BY hit_count DESC, published_at DESC`, ...params);
}

// ------------------------------------------------------------ 候选 FAQ 管理
function listCandidates({ status = null, keyword = '' } = {}) {
  const cond = [];
  const params = [];
  if (status) { cond.push('status=?'); params.push(status); }
  if (keyword) { cond.push('question LIKE ?'); params.push(`%${keyword}%`); }
  const where = cond.length ? `WHERE ${cond.join(' AND ')}` : '';
  return db.all(`SELECT * FROM faq_candidates ${where} ORDER BY freq DESC, confidence DESC`, ...params)
    .map(decorateCandidate);
}

function decorateCandidate(row) {
  const docs = safeArr(row.related_docs);
  return {
    ...row,
    sampleQuestions: safeArr(row.sample_questions),
    relatedDocs: docs,
    relatedDocTitles: docs.length
      ? db.all(`SELECT id, title, code, category FROM documents WHERE id IN (${docs.map(() => '?').join(',')})`, ...docs)
      : [],
    relatedChunks: safeArr(row.related_chunks),
  };
}

function updateCandidate(id, { question, answer, reviewNote, status }, actor) {
  const now = nowIso();
  const cur = db.get('SELECT * FROM faq_candidates WHERE id=?', id);
  if (!cur) throw Object.assign(new Error('候选 FAQ 不存在'), { code: 'NOT_FOUND' });
  db.run(
    `UPDATE faq_candidates SET question=COALESCE(?,question), answer=COALESCE(?,answer),
     review_note=COALESCE(?,review_note), status=COALESCE(?,status), reviewed_by=?, reviewed_at=?, updated_at=? WHERE id=?`,
    question ?? null, answer ?? null, reviewNote ?? null, status ?? null, actor?.id || null, now, now, id
  );
  acl.writeAudit(actor, 'faq', 'review', id, { status: status || cur.status, question: question || cur.question });
  return db.get('SELECT * FROM faq_candidates WHERE id=?', id);
}

function rejectCandidate(id, note, actor) {
  return updateCandidate(id, { status: 'rejected', reviewNote: note }, actor);
}

// ------------------------------------------------------------ 挖掘引擎
/**
 * 扫描历史问答日志，语义聚类高频相似问题，产出候选 FAQ
 * @param {object} opts { windowDays, threshold, minFreq, limit }
 */
async function mine(opts = {}) {
  const windowDays = opts.windowDays || 7;
  const threshold = opts.threshold || config.FAQ.clusterThreshold;
  const minFreq = opts.minFreq || config.FAQ.minClusterFreq;
  const since = new Date(Date.now() - windowDays * 86400_000).toISOString();

  const logs = db.all(
    `SELECT id, question, question_norm, answer, allowed_ids, citations, top_score, status, user_id, department_id, created_at
     FROM qa_logs WHERE created_at >= ? AND status IN ('ok','cache_hit') AND answer IS NOT NULL AND answer <> ''
     ORDER BY created_at DESC LIMIT 4000`,
    since
  );
  if (!logs.length) return { scanned: 0, clusters: 0, created: 0, items: [] };
  // 仅对有可靠参考答案的成功问答做沉淀：未命中的提问属于「知识缺口」，不作为 FAQ 来源

  // 逐条向量化（含记忆化），按问题文本聚类
  const items = [];
  for (const lg of logs) {
    const key = coreKey(lg.question);
    if (!key || key.length < 3) continue;
    const vec = await questionVector(lg.question);
    items.push({
      key, question: lg.question, vec,
      answer: lg.answer, score: lg.top_score, status: lg.status,
      allowed: safeArr(lg.allowed_ids), citations: safeArr(lg.citations),
      departmentId: lg.department_id, createdAt: lg.created_at,
    });
  }

  const clusters = [];
  for (const it of items) {
    let target = null;
    let bestSim = 0;
    for (const c of clusters) {
      // 单链聚合：与簇内任一历史成员相似度达标即归入，避免只比对质心导致的「语义漂移丢簇」
      let sim = 0;
      for (const mv of c.memberVectors) {
        const s = embedder.cosine(it.vec, mv);
        if (s > sim) sim = s;
        if (sim >= threshold) break;
      }
      const cs = embedder.cosine(it.vec, c.centroid);
      sim = Math.max(sim, cs);
      if (sim > bestSim) { bestSim = sim; target = c; }
    }
    if (target && bestSim >= threshold) {
      target.size++;
      target.members.push(it);
      target.simSum += bestSim;
      if (target.memberVectors.length < 80) target.memberVectors.push(Float32Array.from(it.vec));
      // 更新质心
      const n = target.size;
      for (let i = 0; i < target.centroid.length; i++) {
        target.centroid[i] = (target.centroid[i] * (n - 1) + it.vec[i]) / n;
      }
      embedder.l2norm(target.centroid);
    } else {
      clusters.push({
        representative: it.question, key: it.key, centroid: Float32Array.from(it.vec),
        memberVectors: [Float32Array.from(it.vec)],
        size: 1, simSum: 0, members: [it],
      });
    }
  }

  // 过滤 & 生成候选
  const existing = db.all(`SELECT question, embedding FROM faqs WHERE enabled=1`);
  const existingVecs = existing.map((e) => ({ q: e.question, v: embedder.deserializeVector(e.embedding) || null }));
  const pendingExisting = db.all(`SELECT question FROM faq_candidates WHERE status IN ('pending','approved')`);

  const created = [];
  const report = [];
  for (const c of clusters.sort((a, b) => b.size - a.size)) {
    if (c.size < minFreq) continue;
    const avgSim = c.size > 1 ? c.simSum / (c.size - 1) : 0.9;

    // 已发布 FAQ 已覆盖则跳过
    const covered = existingVecs.some((e) => e.v && embedder.cosine(e.v, c.centroid) >= config.FAQ.cacheHitScore);
    const dupPending = pendingExisting.some((p) => coreKey(p.question) === c.key);
    if (covered || dupPending) {
      report.push({ question: c.representative, freq: c.size, skipped: covered ? 'FAQ 已发布' : '候选已存在' });
      continue;
    }

    // 参考答案：取簇内质量最高的成功回答
    const okMembers = c.members.filter((m) => m.status === 'ok' && m.answer);
    const pool = okMembers.length ? okMembers : c.members.filter((m) => m.answer);
    const best = pool.sort((a, b) => (b.score || 0) - (a.score || 0))[0];
    let answer = best?.answer || '';
    // 提炼：仅保留结论段落，去掉检索过程性文案
    answer = distillAnswer(answer, c.representative);

    const docIds = [...new Set([]
      .concat(...c.members.map((m) => (m.citations || []).map((x) => x.documentId).filter(Boolean))))].slice(0, 5);
    const chunkIds = [...new Set([].concat(...c.members.map((m) => m.allowed || [])))].slice(0, 8);
    const sampleQuestions = [...new Set(c.members.map((m) => m.question))].slice(0, 8);

    const confidence = round(clamp(
      0.4 * Math.max(0, avgSim) + 0.35 * Math.min(1, c.size / (minFreq * 2)) + 0.25 * Math.max(0, Math.min(1, best?.score || 0.3)),
      0, 1
    ));

    const id = uid('fqcand');
    const now = nowIso();
    db.run(
      `INSERT INTO faq_candidates(id,cluster_key,question,sample_questions,answer,freq,confidence,related_docs,related_chunks,status,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,'pending',?,?)`,
      id, c.key, c.representative, JSON.stringify(sampleQuestions), answer, c.size, confidence,
      JSON.stringify(docIds), JSON.stringify(chunkIds), now, now
    );
    created.push({ id, question: c.representative, freq: c.size, confidence, answer });
    report.push({ question: c.representative, freq: c.size, confidence, candidateId: id });
  }

  return { scanned: items.length, clusters: clusters.length, created: created.length, items: report, windowDays, threshold, minFreq };
}

/** 从完整回答中提炼 FAQ 标准应答（保留结论与要点，去除检索说明） */
function distillAnswer(answer, question) {
  let text = String(answer || '').trim();
  if (!text) return '';
  // 去掉首行"已从知识库中检索到…"这类过程性文案
  text = text.replace(/^已从知识库中检索到[^\n]*\n+/, '');
  text = text.replace(/^根据已发布的 FAQ 标准应答[^\n]*\n+/, '');
  // 去掉权限提示块
  text = text.split('\n> ⚠️')[0];
  // 去掉尾部参考资料
  text = text.split('**参考资料**')[0];
  text = text.replace(/\s*\[\d+\]/g, '');
  text = text.replace(/\n{3,}/g, '\n\n').trim();
  if (text.length > 900) text = `${text.slice(0, 900)}…`;
  if (!text) return `关于「${question}」，请参考知识库中对应制度文档的说明。`;
  return text;
}

/** 候选合并（同簇多条候选时人工归并） */
function mergeCandidates(ids, actor) {
  const rows = ids.map((id) => db.get('SELECT * FROM faq_candidates WHERE id=?', id)).filter(Boolean);
  if (rows.length < 2) throw Object.assign(new Error('至少需要两个候选才能合并'), { code: 'BAD_REQUEST' });
  const target = rows.sort((a, b) => b.freq - a.freq)[0];
  const samples = [...new Set(rows.flatMap((r) => safeArr(r.sample_questions)))].slice(0, 12);
  const freq = rows.reduce((n, r) => n + r.freq, 0);
  const docs = [...new Set(rows.flatMap((r) => safeArr(r.related_docs)))];
  db.run(`UPDATE faq_candidates SET freq=?, sample_questions=?, related_docs=?, updated_at=? WHERE id=?`,
    freq, JSON.stringify(samples), JSON.stringify(docs), nowIso(), target.id);
  db.run(`UPDATE faq_candidates SET status='rejected', review_note='已合并至 ' || ?, updated_at=? WHERE id IN (${rows.filter((r) => r.id !== target.id).map(() => '?').join(',')})`,
    target.id, nowIso(), ...rows.filter((r) => r.id !== target.id).map((r) => r.id));
  acl.writeAudit(actor, 'faq', 'merge', target.id, { merged: ids });
  return db.get('SELECT * FROM faq_candidates WHERE id=?', target.id);
}

function cacheStats() {
  return {
    published: db.get('SELECT COUNT(*) AS c FROM faqs').c,
    enabled: db.get('SELECT COUNT(*) AS c FROM faqs WHERE enabled=1').c,
    cachedEntries: cache.byKey.size,
    version: cache.version,
    totalHits: db.get('SELECT COALESCE(SUM(hit_count),0) AS c FROM faqs').c,
  };
}

/** 已发布 FAQ 的语义检索（供「已发布 FAQ 知识库区」快速检索） */
async function searchFaqs(keyword, limit = 10) {
  if (!keyword) return listFaqs({}).slice(0, limit);
  const qv = await questionVector(keyword);
  const scored = (await Promise.all(db.all('SELECT * FROM faqs').map(async (f) => {
    let v = embedder.deserializeVector(f.embedding);
    if (!v) v = await questionVector(f.question);
    const sem = embedder.cosine(qv, v);
    const kw = keywordHitScore(keyword, `${f.question} ${f.answer}`);
    return { faq: f, score: round(0.6 * sem + 0.4 * kw) };
  })));
  return scored.filter((s) => s.score > 0.05).sort((a, b) => b.score - a.score).slice(0, limit);
}

function keywordHitScore(query, text) {
  const qt = [...new Set(tokenize(query).filter((t) => !isStopword(t)))];
  if (!qt.length) return 0;
  const set = new Set(tokenize(text));
  let hit = 0;
  for (const t of qt) if (set.has(t)) hit++;
  return hit / qt.length;
}

// 定时挖掘
let timer = null;
function startMiner(intervalMs = config.FAQ.mineIntervalMs) {
  if (timer) clearInterval(timer);
  timer = setInterval(() => {
    mine({}).then((r) => {
      if (r.created > 0) {
        db.run('INSERT INTO audit_logs(id,type,actor_id,actor_name,action,target,detail,ip,created_at) VALUES(?,?,?,?,?,?,?,?,?)',
          uid('aud'), 'faq', null, 'miner', 'auto-mine', null, JSON.stringify({ created: r.created, scanned: r.scanned }), null, nowIso());
      }
    }).catch((e) => console.error('[miner] 挖掘失败:', e.message));
  }, intervalMs);
  timer.unref?.();
  return timer;
}

module.exports = {
  normalizeQuestion, coreKey,
  refreshCache, matchCache, bumpHit, cacheStats,
  publish, setEnabled, removeFaq, listFaqs, searchFaqs,
  listCandidates, updateCandidate, rejectCandidate, mergeCandidates,
  mine, distillAnswer, startMiner, questionVector,
};
