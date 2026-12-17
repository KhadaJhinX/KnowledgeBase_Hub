'use strict';
/**
 * 向量化适配层（Embedding Adapter）
 *  - provider = local ：本地哈希向量（Hashing Trick + 带符号映射 + TF-IDF 加权 + L2 归一化）
 *                       零外部依赖、确定性强、可离线运行，用于演示与内网环境
 *  - provider = openai：OpenAI 兼容 /embeddings 接口（配置 KH_LLM_BASE_URL / KH_LLM_API_KEY）
 * 向量按 provider 打标存储，检索时只在同一 provider 内计算相似度，避免跨空间误算。
 */
const crypto = require('node:crypto');
const config = require('../config');
const db = require('../db');
const { tokenize, isStopword, round } = require('../utils');

const LOCAL_DIM = config.RAG.embedDim;

function fnv1a(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

function activeProvider() {
  return (process.env.KH_EMBED_PROVIDER || 'local').toLowerCase();
}

function remoteConfig() {
  const s = db.getSetting('llm', null) || {};
  return {
    baseURL: (s.baseURL || config.LLM.baseURL).replace(/\/$/, ''),
    apiKey: s.apiKey || config.LLM.apiKey,
    model: s.embedModel || 'text-embedding-3-small',
  };
}

// ------------------------------------------------------------ 词频统计（DF）
const dfCache = new Map();
let dfDirty = true;

function markDfDirty() { dfDirty = true; dfCache.clear(); }

function idf(term) {
  const total = Number(db.get('SELECT COUNT(*) AS c FROM chunks').c) || 1;
  return Math.log((total + 1) / (dfOf(term) + 1)) + 1;
}

/** 文档频率（含内存缓存）；df=0 表示该词从未出现在语料中 */
function dfOf(term) {
  if (dfCache.has(term)) return dfCache.get(term);
  const row = db.get('SELECT df FROM term_stats WHERE term=?', term);
  const df = row ? row.df : 0;
  dfCache.set(term, df);
  return df;
}

function bumpDf(tokens) {
  const uniq = new Set(tokens);
  const stmt = db.getDb().prepare(
    `INSERT INTO term_stats(term, df) VALUES(?, 1)
     ON CONFLICT(term) DO UPDATE SET df = df + 1`
  );
  for (const t of uniq) stmt.run(t);
  markDfDirty();
}

// ------------------------------------------------------------ 本地向量
/** 生成带 TF-IDF 权重的稀疏词频表 */
function termFrequency(text) {
  const tokens = tokenize(text).filter((t) => !isStopword(t));
  const tf = new Map();
  for (const t of tokens) tf.set(t, (tf.get(t) || 0) + 1);
  return tf;
}

/** 稀疏表 -> 稠密哈希向量（带符号，降低哈希碰撞偏置） */
function hashEmbed(tfMap, dim = LOCAL_DIM) {
  const vec = new Float32Array(dim);
  for (const [term, tf] of tfMap) {
    const w = (1 + Math.log(tf)) * idf(term);
    const h1 = fnv1a(term);
    const h2 = fnv1a(`#${term}#`);
    const idx = h1 % dim;
    const sign = (h2 >>> 31) & 1 ? -1 : 1;
    vec[idx] += sign * w;
    // 二次投放，减少碰撞造成的语义损失
    const idx2 = (h1 >>> 7) % dim;
    vec[idx2] += ((h2 >>> 15) & 1 ? -1 : 1) * w * 0.5;
  }
  return l2norm(vec);
}

function l2norm(vec) {
  let sum = 0;
  for (let i = 0; i < vec.length; i++) sum += vec[i] * vec[i];
  const n = Math.sqrt(sum) || 1;
  for (let i = 0; i < vec.length; i++) vec[i] /= n;
  return vec;
}

const cosine = (a, b) => {
  if (!a || !b || a.length !== b.length) return 0;
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
};

// ------------------------------------------------------------ 远端向量
async function remoteEmbed(texts) {
  const { baseURL, apiKey, model } = remoteConfig();
  if (!apiKey) throw new Error('未配置向量服务 API Key，回退本地哈希向量');
  const res = await fetch(`${baseURL}/embeddings`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ model, input: texts }),
  });
  if (!res.ok) throw new Error(`向量服务返回 ${res.status}`);
  const json = await res.json();
  return json.data.map((d) => new Float32Array(d.embedding));
}

// ------------------------------------------------------------ 对外接口
/**
 * 批量向量化
 * @returns {Promise<{vectors: Float32Array[], provider: string, dim: number, warning?: string}>}
 */
async function embedBatch(texts) {
  const provider = activeProvider();
  if (provider === 'openai') {
    try {
      const vectors = await remoteEmbed(texts);
      return { vectors, provider: 'openai', dim: vectors[0]?.length || 0 };
    } catch (e) {
      const vectors = texts.map((t) => hashEmbed(termFrequency(t)));
      return { vectors, provider: 'local', dim: LOCAL_DIM, warning: `远端向量化失败(${e.message})，已回退本地哈希向量` };
    }
  }
  const vectors = texts.map((t) => hashEmbed(termFrequency(t)));
  return { vectors, provider: 'local', dim: LOCAL_DIM };
}

async function embedOne(text) {
  const r = await embedBatch([text]);
  return r;
}

/** 查询向量：同一 provider 下调用，保持空间一致 */
async function embedQuery(text, provider = 'local') {
  if (provider === 'openai') {
    try {
      const [v] = await remoteEmbed([text]);
      return { vector: v, provider: 'openai', dim: v.length };
    } catch {
      /* 回退 */
    }
  }
  return { vector: hashEmbed(termFrequency(text)), provider: 'local', dim: LOCAL_DIM };
}

/** 稀疏权重表（供 BM25 / 解释链使用） */
function sparseWeights(text, topN = 60) {
  const tf = termFrequency(text);
  const arr = [...tf.entries()]
    .map(([term, f]) => ({ term, tf: f, weight: round((1 + Math.log(f)) * idf(term)) }))
    .sort((a, b) => b.weight - a.weight)
    .slice(0, topN);
  return arr;
}

function serializeVector(vec) {
  // 量化到 5 位小数，兼顾精度与存储体积
  return JSON.stringify(Array.from(vec, (v) => Number(v.toFixed(5))));
}
function deserializeVector(str) {
  if (!str) return null;
  try {
    const arr = JSON.parse(str);
    return Float32Array.from(arr);
  } catch { return null; }
}

module.exports = {
  embedBatch, embedOne, embedQuery,
  hashEmbed, termFrequency, sparseWeights, idf, dfOf,
  cosine, l2norm, serializeVector, deserializeVector,
  bumpDf, markDfDirty, activeProvider, LOCAL_DIM,
};
