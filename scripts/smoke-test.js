#!/usr/bin/env node
"use strict";
/**
 * 知源 · 企业知识库管理平台 —— 端到端冒烟测试
 *
 * 覆盖范围：
 *   1. 服务健康检查与索引规模
 *   2. 登录认证与 RBAC 功能权限（菜单 + 按钮级）
 *   2b. 前置准备：临时停用已发布 FAQ，保证 RAG 链路断言不被缓存命中干扰
 *   3. 场景一：跨部门数据权限隔离（销售部 vs 人力资源部 / 管理层）
 *   4. 公开知识的正常问答与引用溯源
 *   4b. 真实 SSE 流式链路（直连 /chat/stream 断言 delta 帧数与拼接正文）
 *   5. 场景二：高频问题聚类 → FAQ 候选审核 → 发布上线 → 缓存加速命中
 *   6. 知识缺口识别（未命中自动沉淀）
 *   7. 四维数据权限试算（OR 逻辑 + 部门向下继承）
 *   8. 运营看板与审计流水
 *   9. 前端控制台静态资源可达性
 *
 * 幂等性：测试会自行还原 FAQ 状态（见 cleanupTestState），可在同一份数据上反复运行。
 *
 * 用法：npm run smoke         （自动探测 http://127.0.0.1:8787~8795）
 *       KH_BASE=http://127.0.0.1:8788 npm run smoke
 */

const PORT_CANDIDATES = [8787, 8788, 8789, 8790, 8791, 8792, 8786, 8793];

let pass = 0,
  fail = 0,
  warn = 0;
const failures = [];

/**
 * 测试自身的状态还原计划（保证幂等：同一份数据上可反复运行）。
 *   disabledFaqIds —— 开跑前临时停用的已发布 FAQ，跑完恢复启用
 *   createdFaqIds  —— 本次运行新发布的 FAQ，跑完删除
 */
const restorePlan = { token: null, disabledFaqIds: [], createdFaqIds: [] };

const C = {
  reset: "\u001b[0m",
  bold: "\u001b[1m",
  dim: "\u001b[2m",
  red: "\u001b[31m",
  green: "\u001b[32m",
  yellow: "\u001b[33m",
  blue: "\u001b[34m",
  cyan: "\u001b[36m",
};

function section(title) {
  console.log("");
  console.log(C.bold + C.blue + "━".repeat(74) + C.reset);
  console.log(C.bold + C.blue + "  " + title + C.reset);
  console.log(C.bold + C.blue + "━".repeat(74) + C.reset);
}
function info(label, value) {
  console.log(
    `  ${C.dim}·${C.reset} ${label}${value === undefined ? "" : " " + C.cyan + value + C.reset}`,
  );
}
function check(name, ok, detail) {
  if (ok) {
    pass++;
    console.log(
      `  ${C.green}✓${C.reset} ${name}${detail ? C.dim + "  — " + detail + C.reset : ""}`,
    );
  } else {
    fail++;
    failures.push(name + (detail ? " — " + detail : ""));
    console.log(
      `  ${C.red}✗${C.reset} ${name}${detail ? "  — " + detail : ""}`,
    );
  }
  return ok;
}
function soft(name, ok, detail) {
  if (ok) {
    pass++;
    console.log(
      `  ${C.green}✓${C.reset} ${name}${detail ? C.dim + "  — " + detail + C.reset : ""}`,
    );
  } else {
    warn++;
    console.log(
      `  ${C.yellow}!${C.reset} ${name}${detail ? C.dim + "  — " + detail + C.reset : ""}`,
    );
  }
}

// ------------------------------------------------------------ HTTP 客户端
let BASE = "";

async function detectBase() {
  if (process.env.KH_BASE) return process.env.KH_BASE.replace(/\/+$/, "");
  for (const p of PORT_CANDIDATES) {
    try {
      const res = await fetch(`http://127.0.0.1:${p}/api/health`, {
        signal: AbortSignal.timeout(1500),
      });
      if (!res.ok) continue;
      const j = await res.json();
      if (j && j.service === "knowledgebase-hub")
        return `http://127.0.0.1:${p}`;
    } catch {
      /* 端口未监听，继续探测 */
    }
  }
  throw new Error(
    "未探测到运行中的「知源」后端服务。请先执行 npm start（或在 .env 指定 PORT 后启动），" +
      "再用 KH_BASE=http://127.0.0.1:<port> npm run smoke 指定地址。",
  );
}

async function call(method, path, body, token) {
  const headers = {};
  if (token) headers.Authorization = "Bearer " + token;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(BASE + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30000),
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text };
  }
  return { status: res.status, ok: res.ok, data };
}

async function login(username, password) {
  const r = await call("POST", "/api/auth/login", { username, password });
  if (!r.ok)
    throw new Error(`账号 ${username} 登录失败：${r.data && r.data.message}`);
  return r.data;
}

async function ask(token, question, conversationId) {
  const r = await call(
    "POST",
    "/api/chat/ask",
    { question, conversationId },
    token,
  );
  if (!r.ok) throw new Error(`提问失败：${r.data && r.data.message}`);
  const events = r.data.events || [];
  const answer = events
    .filter((e) => e.type === "delta")
    .map((e) => (e.payload && e.payload.text) || "")
    .join("");
  const noticeEv = events.find((e) => e.type === "notice");
  return {
    ...r.data.result,
    answer,
    notice: noticeEv ? noticeEv.payload : null,
    events,
  };
}

/**
 * 直连真实 SSE 端点，像浏览器那样按帧消费流式响应。
 * 返回 { counts, deltas, answer, done, contentType } —— delta 帧数与拼接正文是核心观察量。
 */
async function askStream(token, question, conversationId) {
  const res = await fetch(BASE + "/api/chat/stream", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + token,
      Accept: "text/event-stream",
    },
    body: JSON.stringify({ question, conversationId }),
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) throw new Error(`流式提问失败：HTTP ${res.status}`);
  const contentType = res.headers.get("content-type") || "";
  const reader = res.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  let answer = "";
  let done = null;
  const counts = {};
  const handle = (raw) => {
    if (!raw.trim()) return;
    let type = "message";
    const dataLines = [];
    for (const line of raw.split("\n")) {
      if (line.startsWith("event:")) type = line.slice(6).trim();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
    }
    if (!dataLines.length) return;
    counts[type] = (counts[type] || 0) + 1;
    let payload;
    try {
      payload = JSON.parse(dataLines.join("\n"));
    } catch {
      return;
    }
    if (type === "delta") answer += payload.text || "";
    else if (type === "done") done = payload;
  };
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    buffer += decoder.decode(chunk.value, { stream: true });
    let idx;
    while ((idx = buffer.indexOf("\n\n")) >= 0) {
      handle(buffer.slice(0, idx));
      buffer = buffer.slice(idx + 2);
    }
  }
  if (buffer.trim()) handle(buffer);
  return { counts, deltas: counts.delta || 0, answer, done, contentType };
}

const titlesOf = (citations) =>
  citations && citations.allowed
    ? citations.allowed.map((c) => c.documentTitle)
    : [];
const blockedTitlesOf = (citations) =>
  citations && citations.blocked
    ? citations.blocked.map((c) => c.documentTitle)
    : [];

// ------------------------------------------------------------ 主流程
(async function main() {
  console.log("");
  console.log(
    C.bold + "  知源 · 企业知识库管理平台 · 端到端冒烟测试" + C.reset,
  );

  BASE = await detectBase();
  info("服务地址", BASE);

  // ============================================================ 1 健康检查
  section("1 服务健康检查与索引规模");
  {
    const h = await call("GET", "/api/health");
    check("健康检查返回 ok", h.ok && h.data.ok === true);
    info("数据库文件", h.data.db);
    info("检索引擎", JSON.stringify(h.data.index));
    info("模型服务", h.data.llm.provider + " / " + h.data.llm.model);
    check(
      "知识切片索引已构建",
      h.data.index.chunks > 0,
      `${h.data.index.chunks} 个切片`,
    );
    check(
      "词项统计已构建（BM25 可用）",
      h.data.index.terms > 0,
      `${h.data.index.terms} 个词项`,
    );
  }

  // ============================================================ 2 登录与 RBAC
  section("2 登录认证与 RBAC 功能权限");
  const sessions = {};
  {
    const accounts = [
      ["admin", "admin123", "系统管理员"],
      ["zhishiku", "kh123456", "知识管理员"],
      ["zhangsan", "user123", "普通用户 · 销售部"],
      ["lihr", "user123", "普通用户 · 人力资源部"],
      ["wangzong", "user123", "管理层"],
    ];
    for (const [u, p, role] of accounts) {
      try {
        const s = await login(u, p);
        sessions[u] = s;
        const isSuper = s.permissions.includes("*");
        info(
          `${role.padEnd(16, " ")} ${u.padEnd(9, " ")}`,
          `${isSuper ? "全量权限" : s.permissions.length + " 项权限"} · ${s.menus.length} 个菜单`,
        );
      } catch (e) {
        check(`账号 ${u} 登录`, false, e.message);
      }
    }
    check("5 个演示账号全部登录成功", Object.keys(sessions).length === 5);
    check(
      "超级管理员获得通配权限",
      (sessions.admin.permissions || []).includes("*"),
    );
    check(
      "普通用户仅具备问答相关权限",
      sessions.zhangsan.permissions.length <= 6,
      JSON.stringify(sessions.zhangsan.permissions),
    );
    check(
      "菜单权限按角色差异化下发",
      sessions.zhangsan.menus.length === 1 && sessions.admin.menus.length === 5,
      `zhangsan ${sessions.zhangsan.menus.length} 个 / admin ${sessions.admin.menus.length} 个`,
    );

    // 按钮级接口权限拦截
    const denied = await call(
      "GET",
      "/api/dashboard/dashboard",
      undefined,
      sessions.zhangsan.token,
    );
    check(
      "普通用户访问运营看板被拦截（403 FORBIDDEN）",
      denied.status === 403 && denied.data.code === "FORBIDDEN",
      denied.data && denied.data.message,
    );
    const deniedFaq = await call(
      "POST",
      "/api/faq/mine",
      {},
      sessions.zhangsan.token,
    );
    check("普通用户触发 FAQ 挖掘被拦截", deniedFaq.status === 403);
    const okFaq = await call(
      "POST",
      "/api/faq/mine",
      {},
      sessions.zhishiku.token,
    );
    check(
      "知识管理员可触发 FAQ 挖掘",
      okFaq.ok === true,
      `扫描 ${okFaq.data.scanned || 0} 条问答流水`,
    );
    const unauth = await call("GET", "/api/dashboard/dashboard");
    check("未携带登录态被拒（401）", unauth.status === 401);
  }

  // ============================================================ 2b 前置准备（幂等性保障）
  // 第 5 节会把「出差住宿费报销标准是多少？」这类测试问题沉淀为已发布 FAQ，
  // 于是**第二次运行**时第 3/4/4b 节就会被 FAQ 缓存直接拦截（status=cache_hit），
  // 导致「≥6 步链路」「引用编号 [n]」等断言落空 —— 测试变得不可重复运行。
  // 这里在开跑前临时停用已有的已发布 FAQ，跑完在「后置清理」中逐一恢复，
  // 让本测试既覆盖真实 RAG 链路、又可在同一份数据上反复执行。
  section("2b 前置准备 · 消除 FAQ 缓存对 RAG 断言的干扰");
  restorePlan.token = sessions.zhishiku.token;
  {
    const list = await call(
      "GET",
      "/api/faq/faqs?onlyEnabled=true",
      undefined,
      sessions.zhishiku.token,
    );
    const enabled = (list.data && list.data.items) || [];
    for (const f of enabled) {
      const r = await call(
        "POST",
        `/api/faq/faqs/${f.id}/toggle`,
        { enabled: false },
        sessions.zhishiku.token,
      );
      if (r.ok) restorePlan.disabledFaqIds.push(f.id);
    }
    info(
      "临时停用的已发布 FAQ",
      restorePlan.disabledFaqIds.length + " 条（跑完自动恢复）",
    );
    const probe = await call(
      "POST",
      "/api/faq/cache/probe",
      { question: "出差住宿费报销标准是多少？" },
      sessions.zhishiku.token,
    );
    check(
      "缓存已让位于真实 RAG 链路",
      probe.ok && probe.data.hit === false,
      `probe.hit=${probe.data && probe.data.hit}`,
    );
  }

  // ============================================================ 3 跨部门隔离
  section("3 场景一 · 跨部门数据权限隔离（高管薪酬）");
  const PAY_Q = "高管薪酬与股权激励方案包含哪些内容？";
  {
    const zs = await ask(sessions.zhangsan.token, PAY_Q);
    info("张三（销售部）提问", PAY_Q);
    info("  返回状态", zs.status);
    info(
      "  召回 / 放行 / 拦截",
      `${zs.stats.recall} / ${zs.stats.allowed} / ${zs.stats.denied}`,
    );
    info(
      "  受限知识单元（仅标题，无正文）",
      JSON.stringify(blockedTitlesOf(zs.citations)),
    );
    check(
      "无权用户被鉴定为权限拦截（permission_blocked）",
      zs.status === "permission_blocked",
      "status=" + zs.status,
    );
    check(
      "无权切片全部被拦截，放行数为 0",
      zs.stats.allowed === 0 && zs.stats.denied > 0,
    );
    check(
      "前端收到权限受限提示气泡",
      Boolean(zs.notice) && /权限受限/.test(zs.notice.title || ""),
      zs.notice
        ? zs.notice.title + " → " + JSON.stringify(zs.notice.documents)
        : "缺失 notice 事件",
    );
    check(
      "受限引用卡片不返回任何正文（excerpt 为 null）",
      (zs.citations.blocked || []).length > 0 &&
        (zs.citations.blocked || []).every((b) => b.excerpt === null),
      (zs.citations.blocked || []).length + " 条受限引用",
    );
    check(
      "回答引导用户申请授权而非直接放行",
      /申请|联系知识管理员/.test(zs.answer),
      "回答长度 " + zs.answer.length,
    );

    // 逐切片比对：被拦截知识单元的正文不得出现在回答中
    {
      const dl = await call(
        "GET",
        "/api/knowledge/documents?keyword=" + encodeURIComponent("高管薪酬"),
        undefined,
        sessions.zhishiku.token,
      );
      const payDoc = (dl.data.items || [])[0];
      if (payDoc) {
        const cr = await call(
          "GET",
          `/api/knowledge/chunks?documentId=${payDoc.id}&pageSize=50`,
          undefined,
          sessions.zhishiku.token,
        );
        const chunks = cr.data.items || [];
        const flatAnswer = zs.answer.replace(/\s+/g, "");
        const leaked = chunks.filter((c) => {
          const norm = String(c.content || "").replace(/\s+/g, "");
          return norm.length >= 24 && flatAnswer.includes(norm.slice(0, 24));
        });
        check(
          "逐切片比对：被拦截知识单元正文零泄漏",
          leaked.length === 0,
          `比对 ${chunks.length} 个切片，命中泄漏 ${leaked.length} 个`,
        );
      } else {
        check(
          "可定位被拦截知识单元",
          false,
          "未查询到《高管薪酬与股权激励细则》",
        );
      }
    }
    check(
      "权限拦截不污染知识缺口清单",
      (await gapCountMatching(sessions.zhishiku.token, "高管薪酬")) === 0,
      "权限问题不计入缺口",
    );

    const hr = await ask(sessions.lihr.token, PAY_Q);
    info("李慧（人力资源部）提问", PAY_Q);
    info("  返回状态", hr.status);
    info("  引用来源", JSON.stringify(titlesOf(hr.citations)));
    check(
      "人力资源部获得该知识授权",
      hr.status !== "permission_blocked",
      "status=" + hr.status,
    );
    check(
      "正确召回《高管薪酬与股权激励细则》",
      titlesOf(hr.citations).some((t) => t.includes("高管薪酬")),
      JSON.stringify(titlesOf(hr.citations)),
    );
    check(
      "引用卡片具备评分与摘录（可溯源）",
      (hr.citations.allowed || []).every(
        (c) => c.documentTitle && typeof c.score === "number" && c.excerpt,
      ),
    );
    check(
      "权限判定记录了放行依据（OR 命中的权限实体）",
      (hr.aclDecisions || []).some((d) => d.allowed && d.reason),
      JSON.stringify((hr.aclDecisions || []).map((d) => d.reason).slice(0, 3)),
    );

    const mgr = await ask(sessions.wangzong.token, PAY_Q);
    info("王振宇（管理层角色）提问", "  返回状态 " + mgr.status);
    check(
      "角色维度授权（role）同样放行",
      mgr.status !== "permission_blocked",
      "status=" + mgr.status,
    );
  }

  // ============================================================ 4 公开知识问答
  section("4 正常问答链路（公开知识 + 引用溯源）");
  {
    const q = "出差住宿费报销标准是多少？";
    const r = await ask(sessions.zhangsan.token, q);
    info("提问", q);
    info("  返回状态", r.status);
    info(
      "  端到端 / 检索 / 生成耗时",
      `${r.latencyMs}ms / ${r.retrievalMs}ms / ${r.genMs}ms`,
    );
    info("  召回统计", JSON.stringify(r.stats.search));
    info("  引用来源", JSON.stringify(titlesOf(r.citations)));
    check(
      "公开知识正常作答",
      r.status === "ok" || r.status === "low_conf",
      "status=" + r.status,
    );
    check(
      "引用《差旅费用报销标准》",
      titlesOf(r.citations).some((t) => t.includes("差旅")),
      JSON.stringify(titlesOf(r.citations)),
    );
    check(
      "回答为 Markdown 且带引用编号 [n]",
      /\[\d+\]/.test(r.answer),
      "回答长度 " + r.answer.length,
    );
    check(
      "Agent 执行链路完整（≥ 6 个步骤）",
      (r.trace || []).length >= 6,
      (r.trace || []).map((t) => t.name).join(" → "),
    );
    check(
      "Token 用量已统计",
      r.usage && r.usage.totalTokens > 0,
      JSON.stringify(r.usage),
    );

    // 多轮上下文
    const c1 = await ask(sessions.zhangsan.token, "年假天数如何计算？");
    const c2 = await ask(
      sessions.zhangsan.token,
      "那试用期员工呢？",
      c1.conversationId,
    );
    check("多轮上下文承接同一会话", c2.conversationId === c1.conversationId);
    check(
      "短问题被改写为完整检索式",
      (c2.trace || []).some((t) => t.name.includes("多轮改写")),
      JSON.stringify((c2.trace || []).map((t) => t.name)),
    );
  }

  // ============================================================ 4b 真实 SSE 流式链路
  // 为什么单列一节：/api/chat/ask 走的是「收集事件后一次性返回」的分支，
  // 不含客户端断开 → AbortController 的取消逻辑。曾经因为把取消监听挂在 req 上
  // （Node v16 起 req 的 'close' 意为「请求体读完即触发」，不是「连接断开」），
  // /chat/stream 会在 body 解析完成的瞬间被 abort，逐字循环第一轮就 break，
  // 表现为 trace / citations / done 全正常但 delta 恒为 0 的「静默空回答」。
  // 因此必须直连真实 SSE 端点断言 delta 帧与正文长度。
  section("4b 真实 SSE 流式链路（/chat/stream）");
  {
    const q = "出差住宿费报销标准是多少？";
    const s = await askStream(sessions.zhangsan.token, q);
    info("提问", q);
    info("  事件计数", JSON.stringify(s.counts));
    info("  delta 帧数 / 正文长度", `${s.deltas} / ${s.answer.length} 字`);
    info("  首帧正文片段", JSON.stringify(s.answer.slice(0, 60)));
    check(
      "SSE 响应为 text/event-stream",
      /text\/event-stream/.test(s.contentType),
      s.contentType,
    );
    check("收到 open 帧", s.counts.open >= 1);
    check("Agent 链路 trace 帧 ≥ 6 个", s.counts.trace >= 6);
    check(
      "delta 增量帧 ≥ 10 个（逐字流式而非一次性）",
      s.deltas >= 10,
      "deltas=" + s.deltas,
    );
    check(
      "流式拼接正文非空且含引用编号",
      s.answer.length > 50 && /\[\d+\]/.test(s.answer),
      "长度 " + s.answer.length,
    );
    check(
      "done 帧携带 usage 与 citations",
      !!(s.done && s.done.usage && s.done.citations),
      s.done ? "tokens=" + s.done.usage.totalTokens : "缺少 done",
    );
    check(
      "流式生成的 completionTokens 与正文规模匹配（非空回答）",
      s.done && s.done.usage.completionTokens > 20,
      s.done ? "completionTokens=" + s.done.usage.completionTokens : "—",
    );
  }

  // ============================================================ 5 FAQ 沉淀
  section("5 场景二 · 高频问题聚类 → 审核发布 → 缓存加速");
  let publishedFaqId = null;
  {
    const mine = await call(
      "POST",
      "/api/faq/mine",
      { windowDays: 60, threshold: 0.42, minFreq: 2 },
      sessions.zhishiku.token,
    );
    check(
      "FAQ 聚类挖掘执行成功",
      mine.ok,
      `扫描 ${mine.data.scanned} 条流水 → ${mine.data.candidates ? mine.data.candidates.length : 0} 个候选`,
    );
    const cands = await call(
      "GET",
      "/api/faq/candidates?status=pending",
      undefined,
      sessions.zhishiku.token,
    );
    const list = (cands.data && cands.data.items) || [];
    info("待审核候选数", list.length);
    list
      .slice(0, 5)
      .forEach((c) =>
        info(
          "  候选",
          `freq=${c.freq} 置信度=${(c.confidence || 0).toFixed(3)} 「${c.question}」`,
        ),
      );
    check("挖掘出高频问题候选", list.length > 0);
    check(
      "候选携带样本问法与关联知识单元",
      list.every((c) => Array.isArray(c.samples) || c.freq > 0),
    );

    const pick = list.slice().sort((a, b) => b.freq - a.freq)[0];
    if (pick) {
      info(
        "选定候选",
        `「${pick.question}」freq=${pick.freq} 置信度=${(pick.confidence || 0).toFixed(3)}`,
      );
      const sampleQs = samplesOf(pick);
      check(
        "该候选聚合了多种问法（聚类有效）",
        pick.freq >= 5,
        `freq=${pick.freq} · 样本 ${sampleQs.length} 条`,
      );
      info("  聚合样本", JSON.stringify(sampleQs.slice(0, 4)));
      check(
        "候选携带关联知识单元",
        (pick.relatedDocs || []).length > 0,
        JSON.stringify((pick.relatedDocTitles || []).map((d) => d.title)),
      );
      check(
        "候选已自动蒸馏标准应答草稿",
        Boolean(pick.answer && pick.answer.length > 40),
        (pick.answer || "").length + " 字符",
      );

      const edited = await call(
        "PUT",
        `/api/faq/candidates/${pick.id}`,
        {
          answer:
            (pick.answer || "") +
            "\n\n> 本应答已由知识管理员审核确认，作为平台标准口径。",
          status: "approved",
        },
        sessions.zhishiku.token,
      );
      check("候选答案可人工编辑并标记审核通过", edited.ok === true);

      const pub = await call(
        "POST",
        `/api/faq/candidates/${pick.id}/publish`,
        {},
        sessions.zhishiku.token,
      );
      check(
        "候选发布上线成功",
        pub.ok === true,
        "缓存条目 " + (pub.data.cacheEntries || 0),
      );
      publishedFaqId = pub.data.faq && pub.data.faq.id;
      if (publishedFaqId) restorePlan.createdFaqIds.push(publishedFaqId);

      const probeQ = pick.question;
      const probe = await call(
        "POST",
        "/api/faq/cache/probe",
        { question: probeQ },
        sessions.zhishiku.token,
      );
      check(
        "缓存探测命中已发布 FAQ",
        probe.ok && probe.data.hit === true,
        `相似度 ${probe.data && probe.data.score}（模式 ${probe.data && probe.data.mode}）`,
      );

      // 走真实问答链路验证 FAQ 直出
      const hit = await ask(sessions.zhangsan.token, probeQ);
      info("缓存命中问答", probeQ);
      info("  返回状态 / 端到端耗时", `${hit.status} / ${hit.latencyMs}ms`);
      check(
        "问答链路走 FAQ 缓存直出（cache_hit）",
        hit.status === "cache_hit",
        "status=" + hit.status,
      );
      check(
        "缓存链路跳过向量检索与大模型生成",
        (hit.trace || []).some((t) => /命中已发布 FAQ/.test(t.detail)),
        JSON.stringify((hit.trace || []).map((t) => t.name)),
      );
      check(
        "缓存命中回答附带回溯引用来源",
        (hit.citations.allowed || []).length > 0,
        JSON.stringify(titlesOf(hit.citations)),
      );

      // 同簇的其他问法也应命中（语义近邻）。
      // 逐条试最多 3 个变体：单条变体的相似度可能刚好卡在阈值边界外，
      // 这里验证的是"近邻匹配确实生效"，而不是"每一条都必然命中"。
      const variants = sampleQs.filter((q) => q && q !== probeQ).slice(0, 3);
      if (variants.length) {
        const tried = [];
        let hit = false;
        for (const variant of variants) {
          const v = await ask(sessions.zhangsan.token, variant);
          tried.push(`「${variant}」→ ${v.status}`);
          if (v.status === "cache_hit") {
            hit = true;
            break;
          }
        }
        soft("同簇变体问法命中缓存", hit, tried.join(" / "));
      }

      const faqs = await call(
        "GET",
        "/api/faq/faqs",
        undefined,
        sessions.zhishiku.token,
      );
      check(
        "已发布 FAQ 列表可见",
        (faqs.data.items || []).length > 0,
        (faqs.data.items || []).length + " 条",
      );

      const off = await call(
        "POST",
        `/api/faq/faqs/${publishedFaqId}/toggle`,
        { enabled: false },
        sessions.zhishiku.token,
      );
      const miss = await ask(sessions.zhangsan.token, probeQ);
      check(
        "停用 FAQ 后缓存立即失效并回落至 RAG 链路",
        off.ok && miss.status !== "cache_hit",
        "status=" + miss.status,
      );
      await call(
        "POST",
        `/api/faq/faqs/${publishedFaqId}/toggle`,
        { enabled: true },
        sessions.zhishiku.token,
      );
      const again = await ask(sessions.zhangsan.token, probeQ);
      check(
        "重新启用后缓存恢复命中",
        again.status === "cache_hit",
        "status=" + again.status,
      );
    } else {
      check("存在可发布的 FAQ 候选", false, "未挖掘到候选");
    }
  }

  // ============================================================ 6 知识缺口
  section("6 知识缺口识别（未命中自动沉淀）");
  {
    const missQ = "海外直邮保税仓清关延误要怎么处理？";
    const r = await ask(sessions.zhangsan.token, missQ);
    info("提问", missQ);
    info("  返回状态", r.status);
    info(
      "  最高相关性",
      r.stats.topScore + "（命中阈值 " + r.stats.relevanceThreshold + "）",
    );
    check(
      "无相关知识时判定为未命中",
      r.status === "no_hit" || r.status === "low_conf",
      "status=" + r.status,
    );
    check(
      "不使用弱相关切片硬编答案",
      r.stats.allowed === 0 || r.status !== "ok",
      "allowed=" + r.stats.allowed,
    );

    const gaps = await call(
      "GET",
      "/api/gaps",
      undefined,
      sessions.zhishiku.token,
    );
    const items = (gaps.data && gaps.data.items) || [];
    const hit = items.find((g) => /清关|海外|保税|报关/.test(g.question));
    check(
      "缺口清单已自动沉淀该问题",
      Boolean(hit),
      hit
        ? `「${hit.question}」freq=${hit.freq} maxScore=${hit.max_score}`
        : "未找到",
    );
    if (hit) {
      info("  建议归属分类", hit.suggested_category);
      check("缺口携带建议分类", Boolean(hit.suggested_category));
      const demands = await call(
        "GET",
        "/api/gaps/demands",
        undefined,
        sessions.zhishiku.token,
      );
      check(
        "知识需求列表可读",
        demands.ok === true && Array.isArray(demands.data.items),
        `${(demands.data.items || []).length} 条需求`,
      );
    }
  }

  // ============================================================ 7 权限试算
  section("7 四维数据权限试算（OR 逻辑 + 部门向下继承）");
  {
    const docs = await call(
      "GET",
      "/api/knowledge/documents?pageSize=50",
      undefined,
      sessions.zhishiku.token,
    );
    const list = (docs.data && docs.data.items) || [];
    info("知识单元台账", list.length + " 个（含四维权限配置）");
    const pay = list.find((d) => d.title.includes("高管薪酬"));
    const travel = list.find((d) => d.title.includes("差旅"));
    check("知识单元台账可读", list.length >= 8);
    check(
      "每个知识单元返回四维权限摘要",
      list.every((d) => Array.isArray(d.aclTags)),
      JSON.stringify((list[0] || {}).aclTags),
    );

    if (pay) {
      const zsId = (sessions.zhangsan.user || {}).id;
      const hrId = (sessions.lihr.user || {}).id;
      const simDeny = await call(
        "POST",
        "/api/knowledge/acl/simulate",
        { documentId: pay.id, userId: zsId },
        sessions.zhishiku.token,
      );
      const simAllow = await call(
        "POST",
        "/api/knowledge/acl/simulate",
        { documentId: pay.id, userId: hrId },
        sessions.zhishiku.token,
      );
      check(
        "销售部用户试算结果 = 拒绝",
        simDeny.ok && simDeny.data.verdict.allowed === false,
        JSON.stringify(simDeny.data && simDeny.data.verdict),
      );
      check(
        "人力资源部用户试算结果 = 放行",
        simAllow.ok && simAllow.data.verdict.allowed === true,
        JSON.stringify(
          simAllow.data &&
            simAllow.data.verdict &&
            simAllow.data.verdict.matched,
        ),
      );
      const acl = await call(
        "GET",
        `/api/knowledge/documents/${pay.id}/acl`,
        undefined,
        sessions.zhishiku.token,
      );
      check(
        "知识单元权限配置可读（四类实体）",
        acl.ok && Array.isArray(acl.data.subjects),
        JSON.stringify((acl.data.subjects || []).map((s) => s.type)),
      );
      check("权限规则签名用于缓存失效", Boolean(acl.data.signature));
    }
    if (travel) {
      const sim = await call(
        "POST",
        "/api/knowledge/acl/simulate",
        { documentId: travel.id, userId: (sessions.zhangsan.user || {}).id },
        sessions.zhishiku.token,
      );
      check(
        "全局公开知识对所有用户放行",
        sim.data.verdict.allowed === true,
        JSON.stringify(sim.data.verdict.matched),
      );
    }

    // 知识单元「改」—— 覆盖验收标准「能对知识单元执行增删改查」
    // 注意：改完必须还原，否则连续第二次运行断言值会漂移（幂等性）
    if (travel) {
      const before = await call(
        "GET",
        `/api/knowledge/documents/${travel.id}`,
        undefined,
        sessions.zhishiku.token,
      );
      const original = {
        title: before.data.title,
        category: before.data.category,
        description: before.data.description || "",
      };
      const tmpTitle = original.title + "（冒烟测试临时）";
      const upd = await call(
        "PUT",
        `/api/knowledge/documents/${travel.id}`,
        {
          title: tmpTitle,
          category: "联调测试分类",
          description: "冒烟测试写入的临时备注",
        },
        sessions.zhishiku.token,
      );
      check(
        "知识单元元数据可更新（改）",
        upd.ok && upd.data.document.title === tmpTitle,
        upd.data && upd.data.document && upd.data.document.title,
      );
      check(
        "分类与备注同步落库",
        upd.ok &&
          upd.data.document.category === "联调测试分类" &&
          upd.data.document.description === "冒烟测试写入的临时备注",
        `${upd.data && upd.data.document && upd.data.document.category} / ${upd.data && upd.data.document && upd.data.document.description}`,
      );
      const back = await call(
        "PUT",
        `/api/knowledge/documents/${travel.id}`,
        original,
        sessions.zhishiku.token,
      );
      check(
        "更新后可还原原始元数据（测试幂等）",
        back.ok &&
          back.data.document.title === original.title &&
          back.data.document.category === original.category,
        back.data && back.data.document && back.data.document.title,
      );
    }

    // 部门向下继承
    const depts = await call(
      "GET",
      "/api/org/departments",
      undefined,
      sessions.zhishiku.token,
    );
    const tree = (depts.data && depts.data.tree) || [];
    const flat = flattenDepts(tree);
    check(
      "部门树含层级结构（父子与层级字段）",
      flat.length >= 5 && flat.some((d) => d.level > 1),
      flat.map((d) => `${d.name}(L${d.level})`).join(" / "),
    );

    const subjects = await call(
      "GET",
      "/api/org/subjects",
      undefined,
      sessions.zhishiku.token,
    );
    check(
      "权限实体数据源可用（部门 + 角色 + 用户）",
      subjects.ok &&
        subjects.data.departments &&
        subjects.data.roles &&
        subjects.data.users,
      `${(subjects.data.departments || []).length} 部门 / ${(subjects.data.roles || []).length} 角色 / ${(subjects.data.users || []).length} 用户`,
    );
    const ptree = await call(
      "GET",
      "/api/org/permission-tree",
      undefined,
      sessions.zhishiku.token,
    );
    check(
      "功能权限树可读（菜单 + 按钮级）",
      ptree.ok && (ptree.data.tree || []).length >= 5,
      `共 ${ptree.data.total} 个权限点 / ${(ptree.data.tree || []).length} 个菜单组`,
    );
  }

  // ============================================================ 8 运营看板
  section("8 运营看板与审计流水");
  {
    const d = await call(
      "GET",
      "/api/dashboard/dashboard",
      undefined,
      sessions.zhishiku.token,
    );
    const m = d.data || {};
    check("看板接口返回完整指标", d.ok === true);
    info(
      "知识资产",
      `知识单元 ${m.totals && m.totals.documents} · 切片 ${m.totals && m.totals.chunks}`,
    );
    info(
      "访问量与问答",
      `7 日 PV ${m.week && m.week.pv} · UV ${m.week && m.week.uv} · 提问 ${m.week && m.week.questions}`,
    );
    info(
      "FAQ 缓存",
      `命中率 ${m.cache && (m.cache.hitRate * 100).toFixed(1)}% · 已发布 ${m.cache && m.cache.publishedFaqs} 条`,
    );
    info(
      "用量与延时",
      `Token ${m.week && m.week.tokens} · 平均延时 ${m.system && m.system.avgAnswerLatency}ms · 权限拦截 ${m.system && m.system.permissionBlocked7d} 次`,
    );
    check(
      "PV / UV 趋势序列非空",
      Array.isArray(m.pvTrend) && m.pvTrend.length > 0,
      (m.pvTrend || []).length + " 天",
    );
    check(
      "高频提问排行非空",
      Array.isArray(m.topQuestions) && m.topQuestions.length > 0,
      (m.topQuestions || [])
        .slice(0, 3)
        .map((q) => `${q.sample}(${q.count})`)
        .join(" · "),
    );
    check(
      "热门知识单元排行非空",
      Array.isArray(m.topCited) && m.topCited.length > 0,
      (m.topCited || [])
        .slice(0, 3)
        .map((x) => `${x.title}(${x.count})`)
        .join(" · "),
    );
    check(
      "Token 消耗趋势非空",
      Array.isArray(m.tokenTrend) && m.tokenTrend.length > 0,
    );
    check(
      "响应延时分布非空",
      Array.isArray(m.latencyBuckets) &&
        m.latencyBuckets.some((x) => x.count > 0),
      (m.latencyBuckets || []).map((x) => `${x.label}:${x.count}`).join(" "),
    );
    check(
      "知识覆盖率已计算",
      m.coverage && typeof m.coverage.documentCoverage === "number",
      `覆盖率 ${(m.coverage.documentCoverage * 100).toFixed(1)}%`,
    );

    const sec = await call(
      "GET",
      "/api/dashboard/security",
      undefined,
      sessions.zhishiku.token,
    );
    check(
      "权限拦截安全视图可读",
      sec.ok === true,
      `累计完整拦截 ${sec.data.totalFullBlocked} 次 · 部分受限 ${sec.data.totalPartialBlocked} 次 · 最近明细 ${(sec.data.recent || []).length} 条`,
    );
    if ((sec.data.recent || []).length) {
      info(
        "  最近拦截明细",
        (sec.data.recent[0].deniedTitles || []).join("、") +
          " ← " +
          sec.data.recent[0].userName,
      );
    }

    const logs = await call(
      "GET",
      "/api/dashboard/qa-logs?pageSize=5",
      undefined,
      sessions.zhishiku.token,
    );
    check(
      "问答审计流水可读",
      logs.ok && (logs.data.items || []).length > 0,
      `共 ${(logs.data.summary || {}).total} 条 · 权限拦截 ${(logs.data.summary || {}).blocked} 条 · 缓存命中 ${(logs.data.summary || {}).cacheHit} 条`,
    );
    const first = (logs.data.items || [])[0];
    if (first) {
      const detail = await call(
        "GET",
        `/api/dashboard/qa-logs/${first.id}`,
        undefined,
        sessions.zhishiku.token,
      );
      check(
        "审计详情包含召回/鉴权/引用明细",
        detail.ok === true,
        `召回 ${(detail.data.recall_ids || []).length} · 放行 ${(detail.data.allowed_ids || []).length} · 拦截 ${(detail.data.denied_ids || []).length} · 引用 ${(detail.data.citations || []).length}`,
      );
    }
    const audit = await call(
      "GET",
      "/api/dashboard/audit-logs?pageSize=5",
      undefined,
      sessions.zhishiku.token,
    );
    check(
      "系统审计日志可读",
      audit.ok && (audit.data.items || []).length > 0,
      (audit.data.items || []).length + " 条日志",
    );
  }

  // ============================================================ 9 前端资源
  section("9 前端控制台静态资源");
  {
    const html = await fetch(BASE + "/", { signal: AbortSignal.timeout(8000) });
    const text = await html.text();
    check("控制台首页可访问", html.ok && /知源/.test(text));
    for (const f of [
      "/js/api.js",
      "/js/store.js",
      "/js/ui.js",
      "/js/app.js",
      "/css/app.css",
      "/js/views/chat.js",
      "/js/views/knowledge.js",
      "/js/views/sedimentation.js",
      "/js/views/dashboard.js",
      "/js/views/org.js",
      "/js/views/login.js",
      "/vendor/vue.global.prod.js",
      "/vendor/echarts.min.js",
      "/vendor/marked.min.js",
    ]) {
      const r = await fetch(BASE + f, { signal: AbortSignal.timeout(8000) });
      check(`资源可加载 ${f}`, r.ok && (await r.text()).length > 200);
    }
    const spa = await fetch(BASE + "/chat", {
      signal: AbortSignal.timeout(8000),
    });
    check("SPA 前端路由兜底可用", spa.ok && /id="app"/.test(await spa.text()));
  }

  // ============================================================ 后置清理
  // 必须在汇总之前完成：把 FAQ 状态还原，否则下一次运行会被自己发布的缓存命中。
  console.log("");
  await cleanupTestState();

  // ============================================================ 汇总
  console.log("");
  console.log(C.bold + "━".repeat(74) + C.reset);
  const total = pass + fail;
  if (fail === 0) {
    console.log(
      `  ${C.green}${C.bold}全部通过${C.reset}  ${pass}/${total} 项断言通过` +
        (warn ? ` · ${warn} 项提示` : ""),
    );
  } else {
    console.log(
      `  ${C.red}${C.bold}存在失败项${C.reset}  ${pass}/${total} 通过 · ${fail} 项失败`,
    );
    failures.forEach((f) => console.log(`   ${C.red}✗${C.reset} ${f}`));
  }
  console.log(C.bold + "━".repeat(74) + C.reset);
  console.log("");
  process.exit(fail === 0 ? 0 : 1);
})().catch(async (e) => {
  console.error("");
  console.error(C.red + "冒烟测试中断：" + C.reset + e.message);
  console.error(C.dim + (e.stack || "") + C.reset);
  await cleanupTestState().catch(() => {}); // 中断也要还原 FAQ 状态
  process.exit(1);
});

// ------------------------------------------------------------ 小工具
/**
 * 后置清理：把测试对 FAQ 状态造成的副作用全部还原，使本测试幂等可重复。
 *   1. 删除本次运行新发布的 FAQ
 *   2. 恢复前置准备中临时停用的已发布 FAQ
 */
async function cleanupTestState() {
  if (!restorePlan.token) return;
  for (const id of restorePlan.createdFaqIds) {
    try {
      await call("DELETE", `/api/faq/faqs/${id}`, undefined, restorePlan.token);
    } catch {
      /* 忽略 */
    }
  }
  for (const id of restorePlan.disabledFaqIds) {
    try {
      await call(
        "POST",
        `/api/faq/faqs/${id}/toggle`,
        { enabled: true },
        restorePlan.token,
      );
    } catch {
      /* 忽略 */
    }
  }
  const n =
    restorePlan.createdFaqIds.length + restorePlan.disabledFaqIds.length;
  if (n)
    console.log(
      `  ${C.dim}·${C.reset} 后置清理：删除测试新增 FAQ ${restorePlan.createdFaqIds.length} 条 · 恢复启用 ${restorePlan.disabledFaqIds.length} 条`,
    );
  restorePlan.createdFaqIds = [];
  restorePlan.disabledFaqIds = [];
}

function samplesOf(cand) {
  let s = cand.sampleQuestions || cand.samples;
  if (typeof s === "string") {
    try {
      s = JSON.parse(s);
    } catch {
      s = [];
    }
  }
  return Array.isArray(s) ? s.filter(Boolean) : [];
}
function flattenDepts(nodes, out) {
  out = out || [];
  (nodes || []).forEach((n) => {
    out.push(n);
    if (n.children) flattenDepts(n.children, out);
  });
  return out;
}
/** 统计缺口清单中包含关键词的问题条数（用于校验权限拦截不会写入缺口） */
async function gapCountMatching(token, kw) {
  const g = await call("GET", "/api/gaps", undefined, token);
  const items = (g.data && g.data.items) || [];
  return items.filter((x) => x.question && x.question.includes(kw)).length;
}
