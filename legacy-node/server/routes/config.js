'use strict';
/** 系统配置 API：模型服务参数 / 检索参数 / 运行状态 */
const express = require('express');
const config = require('../config');
const db = require('../db');
const llm = require('../services/llm');
const embedder = require('../services/embedder');
const retriever = require('../services/retriever');
const acl = require('../services/acl');
const faq = require('../services/faq');
const { requireAuth, requirePerm } = require('../middlewares/auth');
const { nowIso } = require('../utils');

const router = express.Router();

router.get('/model', requireAuth, requirePerm('config:model:view', 'menu:org'), (req, res) => {
  const saved = db.getSetting('llm', {}) || {};
  res.json({
    current: llm.status(),
    saved: {
      provider: saved.provider || config.LLM.provider,
      baseURL: saved.baseURL || config.LLM.baseURL,
      model: saved.model || config.LLM.model,
      temperature: saved.temperature ?? config.LLM.temperature,
      maxTokens: saved.maxTokens ?? config.LLM.maxTokens,
      apiKeyMasked: saved.apiKey ? `${String(saved.apiKey).slice(0, 6)}****` : '',
      embedModel: saved.embedModel || 'text-embedding-3-small',
    },
    embedding: { provider: embedder.activeProvider(), dim: embedder.LOCAL_DIM },
    note: '不配置外部大模型时，平台使用内置抽取式生成器（离线可用）完成流式问答；配置 OpenAI 兼容接口后自动切换为真实大模型。',
  });
});

router.put('/model', requireAuth, requirePerm('config:model:update'), (req, res) => {
  const { provider, baseURL, model, apiKey, temperature, maxTokens, embedModel, embedProvider } = req.body || {};
  const patch = {};
  if (provider) patch.provider = String(provider);
  if (baseURL) patch.baseURL = String(baseURL);
  if (model) patch.model = String(model);
  if (apiKey !== undefined) patch.apiKey = String(apiKey);
  if (temperature !== undefined) patch.temperature = Number(temperature);
  if (maxTokens !== undefined) patch.maxTokens = Number(maxTokens);
  if (embedModel) patch.embedModel = String(embedModel);
  db.setSetting('llm', { ...(db.getSetting('llm', {}) || {}), ...patch });
  if (embedProvider) {
    process.env.KH_EMBED_PROVIDER = String(embedProvider);
    embedder.markDfDirty();
    retriever.markDirty();
  }
  acl.writeAudit(req.user, 'config', 'update-model', 'llm', { ...patch, apiKey: patch.apiKey ? '***' : undefined });
  res.json({ ok: true, current: llm.status() });
});

router.post('/model/test', requireAuth, requirePerm('config:model:update'), async (req, res) => {
  const t0 = Date.now();
  try {
    const out = await llm.complete({
      messages: [
        { role: 'system', content: '你是连通性测试助手。' },
        { role: 'user', content: '请回复四个字：连接正常' },
      ],
      fallbackText: '连接正常（内置生成器）',
    });
    res.json({ ok: true, provider: out.provider, model: out.model, latencyMs: Date.now() - t0, sample: out.text.slice(0, 120) });
  } catch (e) {
    res.status(500).json({ ok: false, message: e.message });
  }
});

router.get('/system', requireAuth, requirePerm('config:system:view', 'menu:org'), (req, res) => {
  res.json({
    runtime: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      uptimeSec: Math.round(process.uptime()),
      memoryMB: Math.round(process.memoryUsage().rss / 1024 / 1024),
      pid: process.pid,
      now: nowIso(),
    },
    storage: {
      dbFile: config.DB_FILE,
      uploadDir: config.UPLOAD_DIR,
      dbSizeMB: (() => {
        try { return Number((require('node:fs').statSync(config.DB_FILE).size / 1024 / 1024).toFixed(2)); } catch { return 0; }
      })(),
    },
    rag: {
      ...config.RAG,
      activeEmbedProvider: embedder.activeProvider(),
      index: retriever.stats(),
    },
    faq: { ...config.FAQ, cache: faq.cacheStats() },
    upload: config.UPLOAD,
    llm: llm.status(),
    acl: {
      subjectTypes: acl.SUBJECT_TYPES,
      labels: acl.SUBJECT_LABEL,
      rule: '充分条件 OR 逻辑：命中 全局 / 部门 / 角色 / 个人 任一实体即放行；未配置任何实体则默认不可访问',
      departmentInherit: '部门授权向下继承：授权部门 D，则 D 及其所有后代部门成员均可访问',
      cacheVersion: '内存 ACL 缓存按版本号即时失效',
    },
  });
});

/** 全局检索参数调优（RAG 参数在线调整） */
router.get('/rag-params', requireAuth, requirePerm('config:system:view', 'config:model:view', 'menu:org'), (req, res) => {
  res.json({
    current: config.RAG,
    description: {
      chunkSize: '切片目标字符数',
      chunkOverlap: '相邻切片重叠字符数',
      vectorTopK: '向量召回条数',
      keywordTopK: 'BM25 关键词召回条数',
      fusionTopK: 'RRF 融合后候选条数',
      finalTopK: '送入提示词的切片条数',
      rrfK: 'RRF 平滑常数',
      mmrLambda: 'MMR 相关性/多样性权衡系数',
      minScore: '命中置信度阈值（低于则记入知识缺口）',
      lowConfScore: '低置信度阈值',
    },
  });
});

module.exports = router;
