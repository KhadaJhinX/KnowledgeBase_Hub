'use strict';
/**
 * 大模型适配层（LLM Adapter）
 *  - provider = local ：内置抽取式生成器（零外部依赖，离线可用），逐字流式输出
 *  - provider = openai：OpenAI 兼容 /chat/completions 流式接口
 * 统一出口：streamChat({ messages, fallbackText, onDelta }) => { text, usage, provider, model, warning }
 */
const config = require('../config');
const db = require('../db');

function currentConfig() {
  const s = db.getSetting('llm', {}) || {};
  return {
    provider: (s.provider || config.LLM.provider || 'local').toLowerCase(),
    baseURL: (s.baseURL || config.LLM.baseURL).replace(/\/$/, ''),
    apiKey: s.apiKey !== undefined && s.apiKey !== '' ? s.apiKey : config.LLM.apiKey,
    model: s.model || config.LLM.model,
    temperature: s.temperature !== undefined ? Number(s.temperature) : config.LLM.temperature,
    maxTokens: s.maxTokens ? Number(s.maxTokens) : config.LLM.maxTokens,
    timeoutMs: config.LLM.timeoutMs,
  };
}

/** Token 估算：中文 1 字 ≈ 1 token，英文 4 字符 ≈ 1 token */
function estimateTokens(text) {
  const s = String(text || '');
  const cjk = (s.match(/[\u4e00-\u9fff]/g) || []).length;
  return Math.max(1, Math.ceil(cjk + (s.length - cjk) / 4));
}

function countMessages(messages) {
  return messages.reduce((n, m) => n + estimateTokens(m.content) + 4, 0);
}

/**
 * 流式对话
 * @param {object} o
 * @param {Array<{role:string,content:string}>} o.messages 编排后的消息列表
 * @param {string} o.fallbackText 本地生成 / 远端失败兜底使用的正文
 * @param {(chunk:string)=>void} o.onDelta 增量回调
 * @param {AbortSignal} [o.signal]
 */
async function streamChat({ messages, fallbackText = '', onDelta = () => {}, signal }) {
  const cfg = currentConfig();
  const promptTokens = countMessages(messages);

  if (cfg.provider === 'openai' && cfg.apiKey) {
    try {
      const out = await openaiStream({ cfg, messages, onDelta, signal });
      return {
        text: out.text,
        usage: { promptTokens, completionTokens: estimateTokens(out.text), totalTokens: promptTokens + estimateTokens(out.text) },
        provider: 'openai', model: cfg.model, warning: null,
      };
    } catch (e) {
      if (signal?.aborted) throw e;
      const local = await localStream({ text: fallbackText, onDelta, signal });
      return {
        text: local.text,
        usage: local.usage,
        provider: 'local-fallback',
        model: 'builtin-extractive',
        warning: `远端大模型调用失败（${e.message}），已自动降级为内置生成器`,
        promptTokens,
      };
    }
  }

  const local = await localStream({ text: fallbackText, onDelta, signal });
  return {
    text: local.text,
    usage: { promptTokens, completionTokens: local.usage.completionTokens, totalTokens: promptTokens + local.usage.completionTokens },
    provider: 'local', model: 'builtin-extractive', warning: null,
  };
}

async function openaiStream({ cfg, messages, onDelta, signal }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), cfg.timeoutMs);
  if (signal) signal.addEventListener('abort', () => controller.abort(), { once: true });
  try {
    const res = await fetch(`${cfg.baseURL}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey}` },
      body: JSON.stringify({
        model: cfg.model, messages, temperature: cfg.temperature, max_tokens: cfg.maxTokens, stream: true,
      }),
      signal: controller.signal,
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      throw new Error(`HTTP ${res.status} ${detail.slice(0, 160)}`);
    }
    let text = '';
    let buf = '';
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const line of lines) {
        const t = line.trim();
        if (!t.startsWith('data:')) continue;
        const payload = t.slice(5).trim();
        if (payload === '[DONE]') continue;
        try {
          const json = JSON.parse(payload);
          const delta = json.choices?.[0]?.delta?.content || '';
          if (delta) { text += delta; onDelta(delta); }
        } catch { /* 忽略心跳等非 JSON 行 */ }
      }
    }
    if (!text.trim()) throw new Error('模型返回内容为空');
    return { text };
  } finally {
    clearTimeout(timer);
  }
}

/** 内置生成器：按自然段落切分逐字推送，模拟打字机流式 */
async function localStream({ text, onDelta, signal }) {
  const full = String(text || '');
  // 数据初始化 / 批量回放场景可关闭逐字延迟（KH_INSTANT_STREAM=1）
  const instant = process.env.KH_INSTANT_STREAM === '1';
  if (instant) {
    if (!signal?.aborted) onDelta(full);
    return { text: full, usage: { completionTokens: estimateTokens(full) } };
  }
  const pieces = [];
  // 以 4~10 字符为一组推送，标点处更贴近真实打字节奏
  let i = 0;
  while (i < full.length) {
    const step = /[，。；：！？\n]/.test(full[i]) ? 2 : 5;
    pieces.push(full.slice(i, i + step));
    i += step;
  }
  let emitted = '';
  for (const p of pieces) {
    if (signal?.aborted) break;
    emitted += p;
    onDelta(p);
    await new Promise((r) => setTimeout(r, 12));
  }
  return { text: emitted, usage: { completionTokens: estimateTokens(emitted) } };
}

/** 非流式一次性生成（用于 FAQ 答案润色、缺口分类建议等后台任务） */
async function complete({ messages, fallbackText = '' }) {
  const cfg = currentConfig();
  if (cfg.provider === 'openai' && cfg.apiKey) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), cfg.timeoutMs);
      const res = await fetch(`${cfg.baseURL}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey}` },
        body: JSON.stringify({ model: cfg.model, messages, temperature: cfg.temperature, max_tokens: cfg.maxTokens }),
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      const text = json.choices?.[0]?.message?.content || '';
      if (text.trim()) {
        return { text, provider: 'openai', model: cfg.model, usage: json.usage || null };
      }
    } catch { /* 降级 */ }
  }
  return {
    text: fallbackText,
    provider: 'local',
    model: 'builtin-extractive',
    usage: { completionTokens: estimateTokens(fallbackText) },
  };
}

function status() {
  const cfg = currentConfig();
  return {
    provider: cfg.provider,
    model: cfg.provider === 'openai' ? cfg.model : 'builtin-extractive (内置抽取式生成器)',
    baseURL: cfg.provider === 'openai' ? cfg.baseURL : '—',
    hasApiKey: Boolean(cfg.apiKey),
    temperature: cfg.temperature,
    maxTokens: cfg.maxTokens,
    streamSupported: true,
  };
}

module.exports = { streamChat, complete, estimateTokens, status, currentConfig };
