'use strict';
/**
 * 检索服务：混合检索（向量召回 + 关键词 BM25 召回）+ RRF 融合 + MMR 重排
 *
 * 全量切片索引常驻内存（倒排表 + 向量），任何入库/删除通过 indexVersion 立即失效重建。
 * 对于百万级场景可平滑替换为外部向量库（接口保持一致）。
 */
const config = require('../config');
const db = require('../db');
const embedder = require('./embedder');
const { tokenize, isStopword, round } = require('../utils');

let index = null;
let indexVersion = -1;
let dirty = true;

function markDirty() { dirty = true; }

function buildIndex() {
  if (index && !dirty && indexVersion === index.version) return index;
  const chunks = db.all(
    `SELECT c.id, c.document_id, c.seq, c.content, c.heading, c.embedding, c.embed_provider, c.token_count,
            d.title AS doc_title, d.code AS doc_code, d.category AS doc_category, d.enabled AS doc_enabled
     FROM chunks c JOIN documents d ON d.id = c.document_id`
  );
  const docs = new Map();
  const items = [];
  const inverted = new Map();  // term -> Map<chunkIdx, tf>
  let totalLen = 0;

  chunks.forEach((row, i) => {
    if (!docs.has(row.document_id)) {
      docs.set(row.document_id, {
        id: row.document_id, title: row.doc_title, code: row.doc_code,
        category: row.doc_category, enabled: row.doc_enabled,
      });
    }
    const tokens = tokenize(row.content).filter((t) => !isStopword(t));
    const tf = new Map();
    for (const t of tokens) tf.set(t, (tf.get(t) || 0) + 1);
    const len = tokens.length || 1;
    totalLen += len;
    for (const t of tf.keys()) {
      let posting = inverted.get(t);
      if (!posting) { posting = new Map(); inverted.set(t, posting); }
      posting.set(i, tf.get(t));
    }
    items.push({
      idx: i,
      chunkId: row.id,
      documentId: row.document_id,
      seq: row.seq,
      content: row.content,
      heading: row.heading,
      tokenCount: row.token_count,
      len,
      tf,
      vector: embedder.deserializeVector(row.embedding),
      provider: row.embed_provider || 'local',
    });
  });

  index = {
    version: (indexVersion + 1),
    items, inverted, docs,
    avgdl: items.length ? totalLen / items.length : 1,
    total: items.length,
  };
  indexVersion = index.version;
  dirty = false;
  return index;
}

// ---------------------------------------------------------------- 向量召回
function vectorSearch(queryVector, provider, topK) {
  const idx = buildIndex();
  const scored = [];
  for (const it of idx.items) {
    if (!it.vector || it.provider !== provider) continue;
    if (it.vector.length !== queryVector.length) continue;
    const s = embedder.cosine(queryVector, it.vector);
    if (s > 0) scored.push({ item: it, score: s });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, topK);
}

// ---------------------------------------------------------------- BM25 关键词召回
function bm25Search(queryText, topK, k1 = 1.4, b = 0.72) {
  const idx = buildIndex();
  const qTokens = [...new Set(tokenize(queryText).filter((t) => !isStopword(t)))];
  if (!qTokens.length) return [];
  const scores = new Map();
  for (const term of qTokens) {
    const posting = idx.inverted.get(term);
    if (!posting) continue;
    const idfv = embedder.idf(term);
    for (const [i, tf] of posting) {
      const it = idx.items[i];
      const dl = it.len;
      const denom = tf + k1 * (1 - b + (b * dl) / (idx.avgdl || 1));
      const s = idfv * ((tf * (k1 + 1)) / denom);
      scores.set(i, (scores.get(i) || 0) + s);
    }
  }
  const arr = [...scores.entries()].map(([i, s]) => ({ item: idx.items[i], raw: s }));
  arr.sort((a, b2) => b2.raw - a.raw);
  if (!arr.length) return [];
  const max = arr[0].raw || 1;
  return arr.slice(0, topK).map((x) => ({ ...x, score: x.raw / max }));
}

/**
 * 查询词的理论最大得分（用于把 BM25 原始分归一化为绝对覆盖率）
 * 缺词越少 / 罕见词命中越多 => 覆盖率越高
 */
function queryIdfBudget(queryText) {
  const terms = [...new Set(tokenize(queryText).filter((t) => !isStopword(t)))];
  const total = terms.reduce((n, t) => n + embedder.idf(t), 0);
  return { total: total || 1, terms: terms.length };
}

// ---------------------------------------------------------------- RRF 融合
function rrfFuse(vectorHits, keywordHits, idfBudget, k = config.RAG.rrfK) {
  const acc = new Map();
  vectorHits.forEach((h, rank) => {
    const cur = acc.get(h.item.chunkId) || { item: h.item, rrf: 0, vecScore: 0, kwScore: 0, kwAbs: 0, vecRank: null, kwRank: null };
    cur.rrf += 1 / (k + rank + 1);
    cur.vecScore = h.score;
    cur.vecRank = rank + 1;
    acc.set(h.item.chunkId, cur);
  });
  keywordHits.forEach((h, rank) => {
    const cur = acc.get(h.item.chunkId) || { item: h.item, rrf: 0, vecScore: 0, kwScore: 0, kwAbs: 0, vecRank: null, kwRank: null };
    cur.rrf += 1 / (k + rank + 1);
    cur.kwScore = h.score;
    cur.kwAbs = Math.min(1, (h.raw || 0) / (idfBudget || 1));
    cur.kwRank = rank + 1;
    acc.set(h.item.chunkId, cur);
  });
  const arr = [...acc.values()];
  const maxRrf = arr.reduce((m, x) => Math.max(m, x.rrf), 0) || 1;
  arr.forEach((x) => { x.fused = x.rrf / maxRrf; });
  arr.sort((a, b) => b.fused - a.fused);
  return arr;
}

/**
 * 绝对相关性（0~1，与本次召回集合无关）
 * 语义相似度按 0.45 满量程归一并与关键词绝对覆盖率线性加权，
 * 用于置信度判定、知识缺口识别与「未命中」安全兜底，避免相对归一化造成的假高分。
 */
function relevanceOf({ vecScore = 0, kwAbs = 0 }) {
  const semantic = Math.min(1, vecScore / 0.45);
  return 0.5 * semantic + 0.5 * Math.min(1, kwAbs);
}

// ---------------------------------------------------------------- MMR 重排（多样性）
function mmrRerank(candidates, topK, lambda = config.RAG.mmrLambda) {
  const selected = [];
  const pool = candidates.slice();
  while (selected.length < topK && pool.length) {
    let best = null;
    let bestScore = -Infinity;
    for (const cand of pool) {
      const rel = cand.fused;
      let maxSim = 0;
      for (const s of selected) {
        const sim = s.item.vector && cand.item.vector
          ? embedder.cosine(s.item.vector, cand.item.vector)
          : jaccard(s.item.tf, cand.item.tf);
        if (sim > maxSim) maxSim = sim;
      }
      const score = lambda * rel - (1 - lambda) * maxSim;
      if (score > bestScore) { bestScore = score; best = cand; }
    }
    if (!best) break;
    selected.push(best);
    pool.splice(pool.indexOf(best), 1);
  }
  return selected;
}

function jaccard(a, b) {
  if (!a || !b) return 0;
  let inter = 0;
  for (const k of a.keys()) if (b.has(k)) inter++;
  const union = a.size + b.size - inter;
  return union ? inter / union : 0;
}

// ---------------------------------------------------------------- 对外主入口
/**
 * 混合检索
 * @param {string} query 用户提问
 * @param {object} opts { topK, finalTopK, provider, filters }
 * @returns {Promise<object>} 候选切片（已按融合得分排序，尚未做权限过滤）
 */
async function hybridSearch(query, opts = {}) {
  const t0 = Date.now();
  const topK = opts.topK || config.RAG.fusionTopK;
  const finalTopK = opts.finalTopK || config.RAG.finalTopK;
  const idx = buildIndex();
  if (!idx.total) {
    return { hits: [], stats: { totalChunks: 0, vectorHits: 0, keywordHits: 0, fusedHits: 0, elapsedMs: 0, queryTerms: [] } };
  }
  const provider = opts.provider || embedder.activeProvider();
  const { vector: qvec } = await embedder.embedQuery(query, provider);

  const vHits = vectorSearch(qvec, provider, config.RAG.vectorTopK);
  const kHits = bm25Search(query, config.RAG.keywordTopK);
  const budget = queryIdfBudget(query);
  const fused = rrfFuse(vHits, kHits, budget.total).slice(0, topK);
  const ranked = mmrRerank(fused, finalTopK);

  const queryTerms = [...new Set(tokenize(query).filter((t) => !isStopword(t)))].slice(0, 30);
  const hits = ranked.map((x) => {
    const relevance = relevanceOf(x);
    return {
      chunkId: x.item.chunkId,
      documentId: x.item.documentId,
      documentTitle: idx.docs.get(x.item.documentId)?.title || '未知文档',
      documentCode: idx.docs.get(x.item.documentId)?.doc_code || idx.docs.get(x.item.documentId)?.code || '',
      category: idx.docs.get(x.item.documentId)?.category || '',
      heading: x.item.heading,
      content: x.item.content,
      score: round(x.fused),
      relevance: round(relevance),
      vectorScore: round(x.vecScore),
      keywordScore: round(x.kwScore),
      keywordCoverage: round(x.kwAbs),
      vectorRank: x.vecRank,
      keywordRank: x.kwRank,
      tokenCount: x.item.tokenCount,
    };
  });
  // 呈现顺序按绝对相关性排序，保证「最相关在前」且与置信度判定口径一致
  hits.sort((a, b) => b.relevance - a.relevance || b.score - a.score);

  // 相关性剪枝：丢弃与最佳命中差距过大的弱相关切片。
  // 目的：(1) 避免弱相关片段污染提示词与抽取式答案；
  //       (2) 让「仅命中无权知识单元」的场景自然收敛为权限拦截，而不是用无关公开文档硬凑答案。
  const topRelevance = hits.length ? hits[0].relevance : 0;
  const floor = Math.max(config.RAG.minScore * 0.6, topRelevance * 0.5);
  const pruned = hits.filter((h) => h.relevance >= floor);
  const finalHits = (pruned.length ? pruned : hits.slice(0, 1)).slice(0, finalTopK);
  finalHits.forEach((h, i) => { h.rank = i + 1; });

  return {
    hits: finalHits,
    stats: {
      totalChunks: idx.total,
      vectorHits: vHits.length,
      keywordHits: kHits.length,
      fusedHits: fused.length,
      prunedHits: hits.length - finalHits.length,
      queryTermCount: budget.terms,
      keywordCoverage: finalHits.length ? finalHits[0].keywordCoverage : 0,
      topRelevance: finalHits.length ? finalHits[0].relevance : 0,
      elapsedMs: Date.now() - t0,
      queryTerms,
      provider,
    },
  };
}

/** 仅供 FAQ 缓存与聚类使用的轻量语义相似度 */
async function similarityOf(a, b) {
  const provider = embedder.activeProvider();
  const { vector: va } = await embedder.embedQuery(a, provider);
  const { vector: vb } = await embedder.embedQuery(b, provider);
  return embedder.cosine(va, vb);
}

function stats() {
  const idx = buildIndex();
  return {
    chunks: idx.total,
    terms: idx.inverted.size,
    avgdl: round(idx.avgdl, 2),
    documents: idx.docs.size,
    provider: embedder.activeProvider(),
  };
}

module.exports = { hybridSearch, similarityOf, buildIndex, markDirty, stats, vectorSearch, bm25Search, rrfFuse, mmrRerank };
