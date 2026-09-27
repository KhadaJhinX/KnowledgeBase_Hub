'use strict';
/** AI 鉴权问答引擎 API：SSE 流式问答 / 会话管理 / 智能联想 */
const express = require('express');
const db = require('../db');
const agent = require('../services/agent');
const acl = require('../services/acl');
const faq = require('../services/faq');
const metrics = require('../services/metrics');
const { requireAuth, requirePerm } = require('../middlewares/auth');
const { uid, nowIso } = require('../utils');

const router = express.Router();

/**
 * SSE 流式问答
 * 采用 POST + text/event-stream，前端通过 fetch ReadableStream 消费，
 * 事件协议：trace | citations | notice | delta | done | error
 */
router.post('/stream', requireAuth, requirePerm('chat:ask'), async (req, res) => {
  const { question, conversationId } = req.body || {};
  if (!question || !String(question).trim()) {
    return res.status(400).json({ code: 'BAD_REQUEST', message: '提问内容不能为空' });
  }
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders?.();

  const send = (type, payload) => {
    if (res.writableEnded) return;
    res.write(`event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`);
  };

  // ⚠️ 必须监听 res 而不是 req：
  // Node.js v16 起，http.IncomingMessage 的 'close' 事件语义变为「请求体读取完毕即触发」
  // （不再是「连接断开」）。挂在 req 上会在 express.json() 解析完 body 的瞬间就 abort，
  // 导致逐字流式循环第一轮 break —— 表现为 traces / citations 正常但 delta 为 0、
  // completionTokens=1、genMs≈0 的「静默空回答」。挂在 res 上并用 writableEnded
  // 区分「正常收尾」与「客户端提前断开」，才是正确的取消语义。
  const controller = new AbortController();
  res.on('close', () => { if (!res.writableEnded) controller.abort(); });

  send('open', { at: nowIso(), user: { id: req.user.id, name: req.user.display_name } });

  try {
    await agent.runTurn({
      user: req.user,
      ctx: req.ctx,
      question: String(question).trim().slice(0, 2000),
      conversationId: conversationId || null,
      emit: send,
      signal: controller.signal,
    });
  } catch (e) {
    send('error', { message: e.message || '问答处理失败', code: e.code || 'AGENT_ERROR' });
    metrics.recordQaLog({
      conversationId: conversationId || null,
      userId: req.user.id,
      departmentId: req.ctx?.departmentId,
      roleIds: req.ctx?.roleIds || [],
      question,
      answer: `[异常] ${e.message}`,
      status: 'error',
      latencyMs: 0,
    });
  } finally {
    if (!res.writableEnded) res.end();
  }
});

/** 非流式问答（供自动化测试 / 接口集成使用） */
router.post('/ask', requireAuth, requirePerm('chat:ask'), async (req, res) => {
  const { question, conversationId } = req.body || {};
  if (!question) return res.status(400).json({ code: 'BAD_REQUEST', message: '提问内容不能为空' });
  const events = [];
  const result = await agent.runTurn({
    user: req.user, ctx: req.ctx, question: String(question).trim(),
    conversationId: conversationId || null,
    emit: (type, payload) => events.push({ type, payload }),
  });
  res.json({ ok: true, result, events });
});

// ------------------------------------------------------------ 会话管理
router.get('/conversations', requireAuth, requirePerm('chat:conversation:list'), (req, res) => {
  const rows = db.all(
    `SELECT c.*, (SELECT content FROM messages m WHERE m.conversation_id=c.id AND m.role='user' ORDER BY m.created_at ASC LIMIT 1) AS first_question
     FROM conversations c WHERE c.user_id=? ORDER BY c.updated_at DESC LIMIT 100`,
    req.user.id
  );
  res.json({ items: rows });
});

router.get('/conversations/:id', requireAuth, requirePerm('chat:conversation:list'), (req, res) => {
  const conv = db.get('SELECT * FROM conversations WHERE id=? AND user_id=?', req.params.id, req.user.id);
  if (!conv) return res.status(404).json({ code: 'NOT_FOUND', message: '会话不存在' });
  const messages = db.all(
    'SELECT id, role, content, meta, created_at FROM messages WHERE conversation_id=? ORDER BY created_at ASC',
    conv.id
  ).map((m) => {
    let meta = {};
    try { meta = JSON.parse(m.meta || '{}'); } catch {}
    return { ...m, meta };
  });
  res.json({ conversation: conv, messages });
});

router.delete('/conversations/:id', requireAuth, requirePerm('chat:conversation:delete'), (req, res) => {
  const conv = db.get('SELECT * FROM conversations WHERE id=? AND user_id=?', req.params.id, req.user.id);
  if (!conv) return res.status(404).json({ code: 'NOT_FOUND', message: '会话不存在' });
  db.tx(() => {
    db.run('DELETE FROM messages WHERE conversation_id=?', conv.id);
    db.run('DELETE FROM conversations WHERE id=?', conv.id);
  });
  res.json({ ok: true });
});

router.post('/conversations', requireAuth, requirePerm('chat:ask'), (req, res) => {
  const id = uid('conv');
  const now = nowIso();
  db.run('INSERT INTO conversations(id,user_id,title,message_count,created_at,updated_at) VALUES(?,?,?,0,?,?)',
    id, req.user.id, req.body?.title || '新会话', now, now);
  res.json({ ok: true, id });
});

/** 智能联想提问：已发布 FAQ + 平台高频问题 + 示例问题 */
router.get('/suggestions', requireAuth, requirePerm('chat:ask'), (req, res) => {
  const faqs = db.all('SELECT question, hit_count FROM faqs WHERE enabled=1 ORDER BY hit_count DESC, published_at DESC LIMIT 8');
  const hot = metrics.topQuestions(6, 30).map((q) => ({ question: q.sample, hit_count: q.count, from: 'hot' }));
  const fallback = [
    '出差住宿费报销标准是多少？',
    '生鲜食品破损如何申请退款？',
    '年假天数如何计算？',
    '海外直邮保税仓清关延误如何处理？',
  ].map((q) => ({ question: q, hit_count: 0, from: 'sample' }));
  const seen = new Set();
  const merged = [];
  for (const item of [...faqs.map((f) => ({ ...f, from: 'faq' })), ...hot, ...fallback]) {
    if (!item.question || seen.has(item.question)) continue;
    seen.add(item.question);
    merged.push(item);
    if (merged.length >= 8) break;
  }
  res.json({ items: merged });
});

/** 当前登录用户的数据权限自检（工作台侧边展示） */
router.get('/my-permissions', requireAuth, requirePerm('chat:ask'), (req, res) => {
  const docs = db.all("SELECT id, title, code, status, enabled FROM documents WHERE status='ready'");
  const reachable = [];
  for (const d of docs) {
    const v = acl.evaluate(req.ctx, d.id);
    if (v.allowed) reachable.push({ ...d, reason: v.matched });
  }
  const aclEntries = db.all('SELECT DISTINCT subject_type FROM doc_acl').map((r) => r.subject_type);
  res.json({
    context: {
      userId: req.ctx.userId,
      displayName: req.ctx.displayName,
      departmentName: req.ctx.departmentName,
      departmentChain: req.ctx.departmentChain,
      roleNames: req.ctx.roleNames,
      isSuperAdmin: req.ctx.isSuperAdmin,
    },
    stats: {
      totalDocuments: docs.length,
      reachable: reachable.length,
      blocked: docs.length - reachable.length,
      otherSubjectTypes: aclEntries,
    },
    reachable,
  });
});

/** Agent 工具清单（前端展示 Agent 能力） */
router.get('/agent/tools', requireAuth, requirePerm('chat:ask'), (req, res) => {
  const llm = require('../services/llm');
  res.json({ tools: agent.TOOLS, llm: llm.status(), embed: require('../services/embedder').activeProvider() });
});

module.exports = router;
