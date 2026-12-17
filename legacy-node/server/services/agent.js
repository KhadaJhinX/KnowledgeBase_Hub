'use strict';
/**
 * Agent 端：AI 鉴权问答引擎
 *
 * 采用「规划 -> 工具调用 -> 鉴权 -> 编排 -> 流式生成 -> 溯源 -> 落库」的显式执行链路，
 * 每一步都通过 SSE 事件外发，便于前端展示 Agent 思考过程与鉴权明细。
 *
 * 工具集（Agent Tools）：
 *   faq_cache_lookup       FAQ 高速缓存匹配（毫秒级直出）
 *   hybrid_knowledge_search 混合检索（向量召回 + BM25 关键词召回 + RRF + MMR）
 *   acl_guard              四维数据权限鉴权过滤（global/department/role/user）
 *   gap_reporter           知识缺口上报（未命中 / 低置信度）
 */
const config = require('../config');
const db = require('../db');
const retriever = require('./retriever');
const embedder = require('./embedder');
const acl = require('./acl');
const faq = require('./faq');
const gap = require('./gap');
const llm = require('./llm');
const metrics = require('./metrics');
const composer = require('./composer');
const { uid, nowIso } = require('../utils');

const TOOLS = [
  { name: 'faq_cache_lookup', label: 'FAQ 缓存匹配', desc: '命中已发布 FAQ 缓存则毫秒级直出标准答案' },
  { name: 'hybrid_knowledge_search', label: '混合知识检索', desc: '向量召回 + BM25 关键词召回 + RRF 融合 + MMR 重排' },
  { name: 'acl_guard', label: '四维数据权限鉴权', desc: '按 全局/部门/角色/个人 四维实体执行 OR 逻辑放行判定' },
  { name: 'gap_reporter', label: '知识缺口上报', desc: '未命中或低置信度提问入池，闭环驱动知识补全' },
];

// ------------------------------------------------------------ 意图识别
const CHITCHAT = /^(你好|您好|hi|hello|hey|在吗|在么|早上好|下午好|晚上好|谢谢|感谢|多谢|再见|拜拜|你是谁|介绍一下你自己)/i;
const META = /(知识库里有哪些|有哪些文档|统计|看板|多少个知识单元|系统状态)/;

function classifyIntent(question) {
  const q = String(question || '').trim();
  if (q.length <= 12 && CHITCHAT.test(q)) return 'chitchat';
  if (META.test(q)) return 'meta';
  return 'consult';
}

/** 多轮改写：短问题承接上一轮主题，提升召回 */
function rewriteQuery(question, history) {
  const q = String(question || '').trim();
  if (q.length >= 14 || !history?.length) return { query: q, rewritten: false };
  const lastUser = [...history].reverse().find((m) => m.role === 'user');
  if (!lastUser || !lastUser.content) return { query: q, rewritten: false };
  const base = String(lastUser.content).slice(0, 60);
  return { query: `${base} ${q}`, rewritten: true, from: base };
}

// ------------------------------------------------------------ 会话管理
function ensureConversation(userId, conversationId, firstQuestion) {
  if (conversationId) {
    const c = db.get('SELECT * FROM conversations WHERE id=? AND user_id=?', conversationId, userId);
    if (c) return c;
  }
  const id = conversationId || uid('conv');
  const now = nowIso();
  const title = String(firstQuestion || '新会话').slice(0, 28);
  db.run(
    'INSERT INTO conversations(id,user_id,title,message_count,created_at,updated_at) VALUES(?,?,?,0,?,?)',
    id, userId, title, now, now
  );
  return db.get('SELECT * FROM conversations WHERE id=?', id);
}

function loadHistory(conversationId, rounds = config.RAG.resumeCtxRounds) {
  if (!conversationId) return [];
  const rows = db.all(
    'SELECT role, content, created_at FROM messages WHERE conversation_id=? ORDER BY created_at DESC LIMIT ?',
    conversationId, rounds * 2
  );
  return rows.reverse().map((r) => ({ role: r.role, content: r.content }));
}

function appendMessage(conversationId, role, content, meta) {
  db.run(
    'INSERT INTO messages(id,conversation_id,role,content,meta,created_at) VALUES(?,?,?,?,?,?)',
    uid('msg'), conversationId, role, content, JSON.stringify(meta || {}), nowIso()
  );
  db.run(
    'UPDATE conversations SET message_count = message_count + 1, updated_at=? WHERE id=?',
    nowIso(), conversationId
  );
}

// ------------------------------------------------------------ Agent 主流程
/**
 * 执行一轮 Agent 问答
 * @param {object} o
 * @param {object} o.user 当前登录用户（DB 行）
 * @param {object} o.ctx  数据权限上下文（acl.buildUserContext 结果）
 * @param {string} o.question
 * @param {string} [o.conversationId]
 * @param {(type:string, payload:object)=>void} o.emit SSE 事件外发
 * @param {AbortSignal} [o.signal]
 */
async function runTurn({ user, ctx, question, conversationId, emit, signal, at }) {
  const started = Date.now();
  const stamp = at || null;   // 支持回放/批量造数时回填时间戳
  const trace = [];
  const step = (name, detail, extra = {}) => {
    const item = { seq: trace.length + 1, name, detail, at: Date.now() - started, ...extra };
    trace.push(item);
    emit('trace', item);
    return item;
  };

  const conv = ensureConversation(user.id, conversationId, question);
  appendMessage(conv.id, 'user', question, {});
  const history = loadHistory(conv.id).slice(0, -1);

  let retrievalMs = 0;
  let genMs = 0;
  let hits = [];
  let allowed = [];
  let denied = [];
  let searchStats = {};
  let status = 'ok';
  let faqHit = false;
  let usedFaq = null;

  // ---- Step 1 意图识别与规划
  const intent = classifyIntent(question);
  step('意图识别', `识别为「${intent === 'consult' ? '知识咨询' : intent === 'chitchat' ? '寒暄闲聊' : '平台元问题'}」，已加载 ${history.length} 条历史上下文`);
  const { query: retrievalQuery, rewritten } = rewriteQuery(question, history);
  if (rewritten) step('多轮改写', `短问题承接上一轮主题，检索式扩写为「${retrievalQuery.slice(0, 40)}…」`);

  // ---- Step 2 工具：FAQ 缓存
  const cacheRes = await faq.matchCache(question);
  if (cacheRes.hit) {
    faqHit = true;
    usedFaq = cacheRes.entry;
    step('工具调用 · faq_cache_lookup', `命中已发布 FAQ（${cacheRes.mode === 'exact' ? '精确归一化' : '语义近邻'}，相似度 ${cacheRes.score}），跳过向量检索与大模型生成`, { tool: 'faq_cache_lookup', hit: true });
    status = 'cache_hit';
  } else {
    step('工具调用 · faq_cache_lookup', '未命中 FAQ 缓存，进入混合检索链路', { tool: 'faq_cache_lookup', hit: false });
  }

  // ---- Step 3 工具：混合检索
  if (!faqHit && intent !== 'chitchat') {
    const tR = Date.now();
    const r = await retriever.hybridSearch(retrievalQuery, {});
    retrievalMs = Date.now() - tR;
    hits = r.hits;
    searchStats = r.stats;
    step(
      '工具调用 · hybrid_knowledge_search',
      `向量召回 ${r.stats.vectorHits} 条 / 关键词召回 ${r.stats.keywordHits} 条 → RRF 融合 ${r.stats.fusedHits} 条 → MMR 重排保留 ${r.hits.length} 条（耗时 ${retrievalMs}ms）`,
      { tool: 'hybrid_knowledge_search', stats: r.stats }
    );

    // ---- Step 4 工具：四维鉴权
    const verdict = acl.filterCandidates(ctx, hits);
    allowed = verdict.allowed;
    denied = verdict.denied;
    step(
      '工具调用 · acl_guard',
      `鉴权通过 ${allowed.length} 条，拦截 ${denied.length} 条｜判定依据：部门 ${ctx.departmentName || '未分配'}、角色 ${(ctx.roleNames || []).join('、') || '无'}｜规则：四维实体 OR 充分条件`,
      {
        tool: 'acl_guard',
        allowed: allowed.map((a) => ({ chunkId: a.chunkId, title: a.documentTitle, reason: a.aclReason })),
        denied: denied.map((d) => ({ chunkId: d.chunkId, title: d.documentTitle, reason: d.aclReason })),
      }
    );

    // ---- Step 5 工具：知识缺口上报
    const topScore = hits.length ? hits[0].relevance : 0;
    if (!hits.length) {
      status = 'no_hit';
      gap.recordGap({ question, departmentId: ctx.departmentId, userId: ctx.userId, score: 0, reason: 'no_hit' });
      step('工具调用 · gap_reporter', '未召回任何知识切片，已写入知识缺口池（reason=no_hit）', { tool: 'gap_reporter', action: 'no_hit' });
    } else if (!allowed.length) {
      // 召回内容全部无权访问：强制拦截，不下发任何未授权正文，也不作为知识缺口（属于授权问题而非知识缺失）
      status = 'permission_blocked';
      step('安全拦截', '召回内容经四维鉴权后全部被拦截，已强制隔离，未授权正文零泄漏；该提问不计入知识缺口池', { tool: 'acl_guard', action: 'blocked' });
    } else if (topScore < config.RAG.minScore) {
      status = 'no_hit';
      gap.recordGap({ question, departmentId: ctx.departmentId, userId: ctx.userId, score: topScore, reason: 'no_hit' });
      step('工具调用 · gap_reporter', `最高绝对相关性 ${topScore} 低于置信度阈值 ${config.RAG.minScore}，判定为未命中，已写入知识缺口池`, { tool: 'gap_reporter', action: 'no_hit' });
      // 置信度不足时不得用弱相关资料强行作答，直接清空上下文
      allowed = [];
    } else if (topScore < config.RAG.lowConfScore) {
      status = 'low_conf';
      step('置信度校验', `最高绝对相关性 ${topScore} 处于低置信区间（阈值 ${config.RAG.lowConfScore}），回答将附带不确定性提示`, {});
    }
  }

  if (intent === 'chitchat') {
    status = 'ok';
    step('寒暄分流', '非知识咨询类提问，跳过检索与鉴权，直接进行对话响应', {});
  }

  // ---- Step 6 提示词编排
  // 仅把「绝对相关性达到置信度阈值」的被拦截单元作为对外可见的权限提示，
  // 避免边缘弱相关命中造成无意义的权限噪声；完整拦截清单仍写入审计流水。
  const notableDenied = denied.filter((d) => (d.relevance || 0) >= config.RAG.minScore);
  let localAnswer;
  const citationsPayload = composer.buildCitations(faqHit ? [] : allowed, notableDenied);

  if (faqHit) {
    localAnswer = { markdown: `该问题已沉淀为平台标准 FAQ，为您毫秒级直出标准应答：\n\n${usedFaq.answer}`, blocks: {} };
    citationsPayload.allowed = faqRelatedCitations(usedFaq);
  } else if (intent === 'chitchat') {
    localAnswer = { markdown: chitchatAnswer(user), blocks: {} };
  } else if (!allowed.length && denied.length) {
    localAnswer = { markdown: blockedAnswer(notableDenied.length ? notableDenied : denied), blocks: {} };
  } else if (intent === 'meta') {
    localAnswer = { markdown: metaAnswer(), blocks: {} };
  } else {
    localAnswer = composer.buildLocalAnswer({ question, hits: allowed, denied: notableDenied, user: ctx, history });
  }

  const { messages, userBlock } = composer.buildPrompt({
    question, hits: allowed, denied, history, user: ctx, faq: null,
  });
  step(
    '提示词编排',
    `已授权片段 ${allowed.length} 条拼装上下文（约 ${llm.estimateTokens(userBlock)} tokens），并注入「严禁越权泄漏」安全约束`,
    { promptPreview: userBlock.slice(0, 600) }
  );

  // ---- Step 7 流式生成
  if (citationsPayload.allowed.length) emit('citations', citationsPayload);
  else if (citationsPayload.blocked.length) emit('citations', citationsPayload);

  if (notableDenied.length) {
    emit('notice', {
      type: 'permission',
      level: 'warning',
      title: '部分参考资料因权限受限无法展示',
      message: `检测到 ${notableDenied.length} 条相关参考资料，但您当前所属部门 / 角色无权查阅，已按四维数据权限规则强制过滤，未授权内容不会出现在回答中。`,
      documents: [...new Set(notableDenied.map((d) => d.documentTitle))],
    });
  }

  const tG = Date.now();
  const gen = await llm.streamChat({
    messages,
    fallbackText: localAnswer.markdown,
    onDelta: (text) => emit('delta', { text }),
    signal,
  });
  genMs = Date.now() - tG;
  step('流式生成', `大模型（${gen.provider} / ${gen.model}）流式输出完成，耗时 ${genMs}ms`, { provider: gen.provider });

  const latency = Date.now() - started;

  // ---- Step 8 落库与审计
  appendMessage(conv.id, 'assistant', gen.text, {
    citations: citationsPayload,
    status,
    trace: trace.map((t) => ({ name: t.name, detail: t.detail })),
    provider: gen.provider,
  });
  const logId = metrics.recordQaLog({
    conversationId: conv.id,
    userId: user.id,
    departmentId: ctx.departmentId,
    roleIds: ctx.roleIds,
    question,
    answer: gen.text,
    recallIds: hits.map((h) => h.chunkId),
    allowedIds: allowed.map((a) => a.chunkId),
    deniedIds: denied.map((d) => d.chunkId),
    allowedDocIds: [...new Set(allowed.map((a) => a.documentId))],
    citations: citationsPayload.allowed.map((c) => ({ documentId: c.documentId, title: c.documentTitle, score: c.score })),
    promptTokens: gen.usage?.promptTokens || 0,
    completionTokens: gen.usage?.completionTokens || 0,
    latencyMs: latency,
    retrievalMs,
    genMs,
    topScore: hits.length ? hits[0].relevance : 0,
    status,
    faqHit,
    llmProvider: gen.provider,
    createdAt: stamp || undefined,
  });
  if (faqHit && usedFaq?.faqId) faq.bumpHit(usedFaq.faqId);
  step('审计落库', `问答流水已记录（审计 ID ${logId}）：Token ${gen.usage?.totalTokens || 0}、端到端 ${latency}ms、状态 ${status}`, {});

  const done = {
    conversationId: conv.id,
    messageId: logId,
    status,
    faqHit,
    usage: gen.usage,
    latencyMs: latency,
    retrievalMs,
    genMs,
    provider: gen.provider,
    model: gen.model,
    warning: gen.warning,
    stats: {
      recall: hits.length,
      allowed: allowed.length,
      denied: denied.length,
      topScore: hits.length ? hits[0].relevance : 0,
      relevanceThreshold: config.RAG.minScore,
      search: searchStats,
    },
    citations: citationsPayload,
    aclDecisions: [
      ...allowed.map((a) => ({ chunkId: a.chunkId, documentTitle: a.documentTitle, allowed: true, reason: a.aclReason })),
      ...denied.map((d) => ({ chunkId: d.chunkId, documentTitle: d.documentTitle, allowed: false, reason: d.aclReason })),
    ],
    trace: trace.map((t) => ({ seq: t.seq, name: t.name, detail: t.detail })),
  };
  emit('done', done);
  return done;
}

// ------------------------------------------------------------ 特殊回答模板
function chitchatAnswer(ctx) {
  const t = new Date().getHours();
  const greet = t < 6 ? '凌晨好' : t < 12 ? '上午好' : t < 14 ? '中午好' : t < 18 ? '下午好' : '晚上好';
  return [
    `${greet}，**${ctx.displayName || '同事'}**。我是企业知识库智能助手「知源」。`,
    '',
    `当前为您加载的数据权限范围：`,
    `- **所属部门**：${ctx.departmentName || '未分配'}`,
    `- **角色身份**：${(ctx.roleNames || []).join('、') || '无'}`,
    '',
    '您可以直接向我提问业务制度类问题，例如：',
    '- 出差住宿费报销标准是多少？',
    '- 生鲜食品破损如何申请退款？',
    '- 年假天数如何计算？',
    '',
    '我会在**权限范围内**检索知识库并给出带引用来源的答案；若涉及您无权查阅的制度，会明确提示权限受限。',
  ].join('\n');
}

function metaAnswer() {
  const t = metrics.totals();
  return [
    '**平台知识资产概览**',
    '',
    `| 指标 | 数量 |`,
    `| --- | --- |`,
    `| 知识单元（ready） | ${t.readyDocuments} |`,
    `| 切片（Chunk） | ${t.chunks} |`,
    `| 已发布 FAQ | ${t.faqPublished} |`,
    `| 待审核 FAQ 候选 | ${t.faqCandidatesPending} |`,
    `| 待处理知识缺口 | ${t.gapsOpen} |`,
    `| 组织部门 | ${t.departments} |`,
    '',
    '如需查看完整指标趋势，请前往「运营看板与数据大盘」页面。',
  ].join('\n');
}

function blockedAnswer(denied) {
  const titles = [...new Set(denied.map((d) => d.documentTitle))];
  return [
    `抱歉，**检测到与您提问相关的知识单元，但您当前所属部门 / 角色无权查阅**，因此无法为您作答。`,
    '',
    `- 被拦截知识单元：${titles.map((t) => `《${t}》`).join('、')}`,
    `- 拦截依据：四维数据权限规则（全局 / 部门 / 角色 / 个人）`,
    '',
    composer.buildDeniedNotice(denied).trim(),
    '',
    '如确有业务需要，请联系知识管理员为您的部门或角色申请该知识单元的访问授权。',
  ].join('\n');
}

function faqRelatedCitations(entry) {
  const ids = entry.docIds || [];
  if (!ids.length) return [];
  return db.all(
    `SELECT id AS documentId, title AS documentTitle, code AS documentCode, category FROM documents WHERE id IN (${ids.map(() => '?').join(',')})`,
    ...ids
  ).map((d, i) => ({
    index: i + 1, kind: 'allowed', documentId: d.documentId, documentTitle: d.documentTitle,
    documentCode: d.documentCode, category: d.category, heading: 'FAQ 标准应答',
    score: 1, vectorScore: 1, keywordScore: 1, excerpt: String(entry.answer).slice(0, 120), aclReason: 'FAQ 缓存命中',
  }));
}

module.exports = { runTurn, TOOLS, classifyIntent, rewriteQuery, loadHistory, ensureConversation, appendMessage };
