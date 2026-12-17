'use strict';
/**
 * 全局配置 —— 所有可调参数集中在此，便于系统管理员在「系统配置页」中覆盖。
 * 优先级：运行期 settings 表（数据库） > 环境变量 > 此处默认值
 */
const path = require('node:path');
const fs = require('node:fs');

const ROOT = path.resolve(__dirname, '..');
const DATA_DIR = process.env.KH_DATA_DIR || path.join(ROOT, 'data');
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
const SAMPLE_DIR = path.join(ROOT, 'datasets');

for (const dir of [DATA_DIR, UPLOAD_DIR]) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

module.exports = {
  ROOT,
  DATA_DIR,
  UPLOAD_DIR,
  SAMPLE_DIR,
  WEB_DIR: path.join(ROOT, 'web'),
  DB_FILE: process.env.KH_DB_FILE || path.join(DATA_DIR, 'knowledgebase-hub.db'),
  PORT: Number(process.env.PORT || 8787),
  HOST: process.env.HOST || '127.0.0.1',

  JWT: {
    secret: process.env.KH_JWT_SECRET || 'knowledgebase-hub-demo-secret-change-me',
    expiresInSec: 60 * 60 * 12,
    issuer: 'knowledgebase-hub',
  },

  // RAG 端参数
  RAG: {
    chunkSize: 460,          // 目标切片字符数
    chunkOverlap: 80,        // 相邻切片重叠字符数
    minChunkSize: 60,        // 小于该长度的尾块并入前一块
    embedDim: 512,           // 本地哈希嵌入维度
    vectorTopK: 24,          // 向量召回数
    keywordTopK: 24,         // 关键词(BM25)召回数
    fusionTopK: 12,          // RRF 融合后候选数
    finalTopK: 6,            // 送入提示词的切片数
    rrfK: 60,                // RRF 平滑常数
    mmrLambda: 0.72,         // MMR 相关性/多样性权衡
    minScore: 0.3,           // 命中置信度阈值（绝对相关性），低于该值记入知识缺口
    lowConfScore: 0.45,      // 低置信度阈值
    resumeCtxRounds: 3,      // 多轮对话上下文轮数
  },

  // 沉淀与缓存
  FAQ: {
    clusterThreshold: 0.42,     // 语义聚类相似度阈值（单链聚合：与簇内任一成员达标即归入）
    minClusterFreq: 5,          // 生成候选 FAQ 的最小聚合频次
    cacheHitScore: 0.62,        // FAQ 缓存语义命中的相似度下限
    cacheTTLms: 30 * 60 * 1000, // 缓存条目 TTL
    mineIntervalMs: 60 * 1000,  // 挖掘引擎定时间隔
  },

  GAP: {
    minFreq: 2,                 // 缺口清单最小聚合频次
  },

  // 大模型适配层：默认 local（内置抽取式生成器，零外部依赖）
  LLM: {
    provider: process.env.KH_LLM_PROVIDER || 'local', // local | openai
    baseURL: process.env.KH_LLM_BASE_URL || 'https://api.openai.com/v1',
    apiKey: process.env.KH_LLM_API_KEY || '',
    model: process.env.KH_LLM_MODEL || 'gpt-4o-mini',
    temperature: 0.2,
    maxTokens: 900,
    timeoutMs: 45000,
  },

  UPLOAD: {
    maxFileSize: 32 * 1024 * 1024,
    allowExt: ['.pdf', '.md', '.markdown', '.docx', '.txt'],
  },
};
