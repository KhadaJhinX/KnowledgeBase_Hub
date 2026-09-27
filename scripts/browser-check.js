#!/usr/bin/env node
"use strict";
/**
 * 真实浏览器渲染验证（零外部依赖：CDP + Node 内置 WebSocket）
 *
 * 为什么需要它：生产版 Vue 编译模板时，模板里的共享全局（store / API / KHUtil…）
 * 若未注册到 app.config.globalProperties，会被 with(_ctx) 吞成 undefined，
 * 整站白屏且控制台之外毫无提示。静态编译校验查不出来，必须真跑一次。
 *
 * 行为：
 *   1. 自动探测本机 Chrome / Edge（可用 KH_BROWSER 指定路径）
 *   2. 无头启动，注入演示账号令牌，逐路由巡检
 *   3. 捕获 Runtime 未捕获异常 + console.error
 *   4. 截图输出到系统临时目录（不写进仓库：docs/ 只保留人工精选的「提交截图/」）
 *   5. 发现异常 → 退出码 1；找不到浏览器 / Node 低于 22 → 默认跳过（退出码 0，可用 --strict 强制失败）
 *
 * 用法：node scripts/browser-check.js [http://127.0.0.1:8788]
 */

const { spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
/* 自动验收截图属于过程产物，落到临时目录，避免与人工精选的 docs/提交截图/ 混淆 */
const OUT_DIR =
  process.env.KH_SHOT_DIR ||
  path.join(
    os.tmpdir(),
    "kb-browser-" + new Date().toISOString().slice(0, 19).replace(/[:T]/g, ""),
  );
const STRICT = process.argv.includes("--strict");

const BROWSER_CANDIDATES = [
  process.env.KH_BROWSER,
  process.env.CHROME_PATH,
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
].filter(Boolean);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const ROUTES = [
  {
    hash: "chat",
    label: "AI 智能问答工作台",
    shot: "02-chat",
    must: ["历史会话"],
  },
  {
    hash: "knowledge",
    label: "知识维护与导入中心",
    shot: "03-knowledge",
    must: ["知识单元"],
  },
  {
    hash: "sedimentation",
    label: "知识沉淀与运营管理",
    shot: "04-sedimentation",
    must: ["FAQ"],
  },
  {
    hash: "dashboard",
    label: "运营看板与数据大盘",
    shot: "05-dashboard",
    must: ["知识单元"],
  },
  { hash: "org", label: "组织架构与系统配置", shot: "06-org", must: ["部门"] },
];

function findBrowser() {
  return (
    BROWSER_CANDIDATES.find((p) => {
      try {
        return fs.existsSync(p);
      } catch {
        return false;
      }
    }) || null
  );
}

async function detectBase() {
  if (process.argv[2]) return process.argv[2].replace(/\/+$/, "");
  for (const p of [8787, 8788, 8789, 8790, 8791, 8786, 8792]) {
    try {
      const r = await fetch(`http://127.0.0.1:${p}/api/health`, {
        signal: AbortSignal.timeout(1200),
      });
      if (!r.ok) continue;
      const j = await r.json();
      if (j && j.service === "knowledgebase-hub")
        return `http://127.0.0.1:${p}`;
    } catch {}
  }
  throw new Error("未探测到运行中的「知源」服务，请先 npm start");
}

function cdpConnect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  let seq = 0;
  const pending = new Map();
  const listeners = [];
  ws.addEventListener("message", (ev) => {
    const msg = JSON.parse(
      typeof ev.data === "string" ? ev.data : ev.data.toString(),
    );
    if (msg.id && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message));
      else p.resolve(msg.result);
    } else if (msg.method) listeners.forEach((fn) => fn(msg));
  });
  return {
    ready: new Promise((res, rej) => {
      ws.addEventListener("open", res);
      ws.addEventListener("error", rej);
    }),
    send(method, params) {
      const id = ++seq;
      ws.send(JSON.stringify({ id, method, params: params || {} }));
      return new Promise((resolve, reject) =>
        pending.set(id, { resolve, reject }),
      );
    },
    on(fn) {
      listeners.push(fn);
    },
    close() {
      try {
        ws.close();
      } catch {}
    },
  };
}

async function waitDebugEndpoint(port, tries = 50) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/list`, {
        signal: AbortSignal.timeout(1500),
      });
      if (r.ok) return await r.json();
    } catch {}
    await sleep(250);
  }
  throw new Error("浏览器调试端口未就绪（" + port + "）");
}

function killTree(pid) {
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
      stdio: "ignore",
    });
  } else {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
}

(async function main() {
  // 直连 CDP 依赖 Node 22+ 才有的内置 WebSocket；低版本按「环境不具备」处理，避免抛栈中断整条验收链
  if (typeof WebSocket === "undefined") {
    const msg = `当前 Node ${process.version} 不提供内置 WebSocket（需 Node 22+），跳过浏览器渲染验证`;
    if (STRICT) {
      console.error("✗ " + msg);
      process.exit(1);
    }
    console.log("! " + msg);
    process.exit(0);
  }

  const browser = findBrowser();
  if (!browser) {
    const msg =
      "未找到本机 Chrome / Edge，跳过浏览器渲染验证（可用 KH_BROWSER=<路径> 指定）";
    if (STRICT) {
      console.error("✗ " + msg);
      process.exit(1);
    }
    console.log("! " + msg);
    process.exit(0);
  }

  const BASE = await detectBase();
  fs.mkdirSync(OUT_DIR, { recursive: true });
  console.log("浏览器  :", browser);
  console.log("目标站点:", BASE);
  console.log("");

  const port = 9500 + Math.floor(Math.random() * 300);
  const profile = path.join(os.tmpdir(), "kh-browser-check-" + Date.now());
  const child = spawn(
    browser,
    [
      "--headless=new",
      "--disable-gpu",
      "--disable-extensions",
      "--no-first-run",
      "--no-default-browser-check",
      "--hide-scrollbars",
      "--mute-audio",
      "--disable-sync",
      "--window-size=1680,1050",
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profile}`,
      "about:blank",
    ],
    { stdio: "ignore" },
  );

  let client = null;
  const failures = [];
  try {
    const list = await waitDebugEndpoint(port);
    const pageInfo = list.find((t) => t.type === "page");
    if (!pageInfo) throw new Error("未找到浏览器页面目标");

    client = cdpConnect(pageInfo.webSocketDebuggerUrl);
    await client.ready;

    const exceptions = [];
    const consoleErrors = [];
    let loads = 0;
    client.on((msg) => {
      if (msg.method === "Page.loadEventFired") loads++;
      else if (msg.method === "Runtime.exceptionThrown") {
        const d = msg.params.exceptionDetails;
        exceptions.push(
          d.text +
            " " +
            ((d.exception && (d.exception.description || d.exception.value)) ||
              ""),
        );
      } else if (
        msg.method === "Runtime.consoleAPICalled" &&
        msg.params.type === "error"
      ) {
        consoleErrors.push(
          (msg.params.args || [])
            .map((a) => a.value ?? a.description ?? "")
            .join(" "),
        );
      }
    });

    await client.send("Runtime.enable");
    await client.send("Log.enable");
    await client.send("Page.enable");

    const evalJs = async (expression) => {
      const r = await client.send("Runtime.evaluate", {
        expression,
        returnByValue: true,
        awaitPromise: true,
      });
      if (r.exceptionDetails)
        return {
          error:
            r.exceptionDetails.text +
            " " +
            ((r.exceptionDetails.exception || {}).description || ""),
        };
      return { value: r.result.value };
    };
    /** 导航到新 URL 并等待 load 事件（同 URL 仅改 hash 不会重载，因此带时间戳参数强制整页加载） */
    const navigate = async (url, waitMs = 1200) => {
      const mark = loads;
      await client.send("Page.navigate", { url });
      for (let i = 0; i < 100 && loads === mark; i++) await sleep(100);
      await sleep(waitMs);
    };
    const screenshot = async (name) => {
      const r = await client.send("Page.captureScreenshot", { format: "png" });
      const buf = Buffer.from(r.data, "base64");
      fs.writeFileSync(path.join(OUT_DIR, name + ".png"), buf);
      return Math.round(buf.length / 1024) + " KB";
    };
    /**
     * 等待应用真正渲染完成（正文有内容），而不是死等固定时长。
     * 冷启动（首次请求触发初始化）耗时会超过固定 sleep，采到启动闪屏 → 误报「正文过短」。
     */
    const waitRendered = async (minLen = 80, timeoutMs = 20000) => {
      const t0 = Date.now();
      while (Date.now() - t0 < timeoutMs) {
        const t = String((await evalJs("document.body.innerText")).value || "");
        if (t.replace(/\s+/g, "").length >= minLen) return true;
        await sleep(200);
      }
      return false;
    };

    // ---------- 1. 登录页 ----------
    await navigate(BASE + "/");

    const appChildren = (
      await evalJs('document.querySelector("#app").children.length')
    ).value;
    const loginOk = (await evalJs('!!document.querySelector(".login-page")'))
      .value;
    const loginText = String(
      (await evalJs("document.body.innerText")).value || "",
    )
      .slice(0, 80)
      .replace(/\n+/g, " | ");
    console.log("【登录页】");
    console.log("  #app 子节点数 :", appChildren);
    console.log("  .login-page   :", loginOk);
    console.log("  正文片段      :", JSON.stringify(loginText));
    console.log("  截图          :", await screenshot("01-login"));
    if (!loginOk || appChildren === 0)
      failures.push("登录页未渲染（" + JSON.stringify(loginText) + "）");
    console.log("");

    // ---------- 2. 注入会话并逐路由巡检 ----------
    const lr = await fetch(BASE + "/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "zhishiku", password: "kh123456" }),
    });
    const session = await lr.json();
    console.log(
      "【会话注入】登录用户",
      session.user.displayName,
      "· 权限",
      session.permissions.length,
      "项 · 菜单",
      session.menus.length,
      "个",
    );
    console.log("");

    await evalJs(
      `localStorage.setItem('kh_token', ${JSON.stringify(session.token)}); 'ok'`,
    );
    await navigate(BASE + "/?boot=" + Date.now() + "#/chat", 2600);
    await waitRendered(); // 冷启动时等到正文真正渲染，避免采到启动闪屏而误报

    for (let i = 0; i < ROUTES.length; i++) {
      const route = ROUTES[i];
      if (i > 0) {
        await evalJs(
          `location.hash = ${JSON.stringify("#/" + route.hash)}; 'ok'`,
        );
        await sleep(400);
        await waitRendered();
      }
      const text = String(
        (await evalJs("document.body.innerText")).value || "",
      );
      const navActive = String(
        (
          await evalJs(
            '(document.querySelector(".nav-item.active")||{}).innerText',
          )
        ).value || "",
      ).trim();
      const canvases = (
        await evalJs('document.querySelectorAll("canvas").length')
      ).value;
      const layout =
        (
          await evalJs(`(() => {
        const de = document.documentElement;
        const right = document.querySelector('.topbar-right');
        return {
          overflowX: de.scrollWidth - de.clientWidth,
          topbarRight: right ? Math.round(right.getBoundingClientRect().right) : null,
          viewport: de.clientWidth,
        };
      })()`)
        ).value || {};
      const hit = route.must.filter((k) => text.includes(k));
      const len = text.replace(/\s+/g, "").length;
      console.log(`【${route.label}】#/${route.hash}`);
      console.log(
        "  侧栏高亮  :",
        JSON.stringify(navActive),
        "| 正文字符数 :",
        len,
        "| canvas :",
        canvases,
      );
      console.log(
        "  布局      : 横向溢出",
        layout.overflowX,
        "px · 顶栏右边界",
        layout.topbarRight,
        "/ 视口",
        layout.viewport,
      );
      console.log(
        "  关键词命中:",
        JSON.stringify(hit),
        "| 片段:",
        JSON.stringify(text.slice(0, 90).replace(/\n+/g, " | ")),
      );
      console.log("  截图      :", await screenshot(route.shot));
      if (len < 80)
        failures.push(`${route.label} 正文过短（${len} 字符），可能未渲染`);
      else if (route.must.length && !hit.length)
        failures.push(
          `${route.label} 未命中任一关键词 ${JSON.stringify(route.must)}`,
        );
      if (layout.overflowX > 2)
        failures.push(`${route.label} 出现横向溢出 ${layout.overflowX}px`);
      if (
        layout.topbarRight &&
        layout.viewport &&
        layout.topbarRight > layout.viewport
      )
        failures.push(`${route.label} 顶栏内容超出视口右边界`);
      console.log("");
    }

    // ---------- 2b. 知识单元编辑弹窗交互（验收标准「增删改查」中的「改」） ----------
    // 仅接口层通过是不够的：必须确认「编辑」按钮真的渲染出来、点击真的能打开表单。
    console.log("【知识单元编辑弹窗 · 交互验证】");
    await evalJs(`location.hash = '#/knowledge'; 'ok'`);
    await sleep(2200);
    const editClick = await evalJs(`(() => {
      const btns = Array.prototype.slice.call(document.querySelectorAll('button'));
      const edit = btns.filter(function (b) { return b.textContent.trim() === '编辑'; })[0];
      if (!edit) return { ok: false, reason: '页面未渲染「编辑」按钮' };
      edit.click();
      return { ok: true };
    })()`);
    await sleep(600);
    const modalState =
      (
        await evalJs(`(() => {
      const modal = document.querySelector('.modal');
      if (!modal) return { open: false };
      const t = modal.querySelector('.modal-title');
      return {
        open: true,
        title: t ? t.innerText.trim() : '',
        fields: modal.querySelectorAll('input, textarea').length,
        firstValue: (modal.querySelector('input') || {}).value || '',
      };
    })()`)
      ).value || {};
    console.log(
      "  编辑按钮  :",
      editClick.value && editClick.value.ok
        ? "已渲染并点击"
        : "未找到（" +
            ((editClick.value && editClick.value.reason) || editClick.error) +
            "）",
    );
    console.log("  弹窗状态  :", JSON.stringify(modalState));
    console.log("  截图      :", await screenshot("09-knowledge-edit"));
    if (!(editClick.value && editClick.value.ok))
      failures.push("知识维护页未渲染「编辑」按钮");
    if (!modalState.open) failures.push("点击「编辑」未打开弹窗");
    else if (!/编辑知识单元/.test(modalState.title || ""))
      failures.push("编辑弹窗标题异常：" + JSON.stringify(modalState.title));
    else if ((modalState.fields || 0) < 3)
      failures.push("编辑弹窗表单字段不足（" + modalState.fields + " 个）");
    else if (!modalState.firstValue)
      failures.push("编辑弹窗未回填当前知识单元标题");
    console.log("");

    // ---------- 3. 问答交互：验证 SSE 流式链路（前端独有逻辑） ----------
    console.log("【问答交互 · SSE 流式链路】");
    // 路由巡检结束时停留在最后一个页面，回答之前必须先回到问答工作台
    await evalJs(`location.hash = '#/chat'; 'ok'`);
    await sleep(2000);

    /** 抓取问答工作台的当前渲染状态（引用卡片按最后一条 AI 消息作用域统计） */
    const probeChat = async () =>
      (
        await evalJs(`(() => {
      const aiNodes = document.querySelectorAll('.msg.ai');
      const nodes = document.querySelectorAll('.msg.ai .md');
      const last = nodes[nodes.length - 1];
      const msg = last ? last.closest('.msg') : null;
      const scope = msg || document;
      const notice = document.querySelector('.notice-bubble');
      return {
        ai: aiNodes.length,
        cites: scope.querySelectorAll('.cite-card').length,
        denied: scope.querySelectorAll('.cite-card.denied').length,
        streaming: scope.querySelectorAll('.caret').length > 0,
        notice: notice ? notice.innerText.replace(/\\s+/g, ' ').slice(0, 160) : '',
        answer: last ? last.innerText.replace(/\\s+/g, ' ').slice(0, 260) : '',
      };
    })()`)
      ).value || {};

    /**
     * 真实驱动一次前端问答。
     * 注意：填值与点击必须分两步 —— v-model 同步更新 ref，但「发送」按钮上的
     * :disabled 绑定要等 Vue 完成一次异步重渲染才会解除；同一帧内点击会点到禁用按钮。
     */
    const drive = async (question) => {
      const typed = await evalJs(`(() => {
        const input = document.querySelector('.chat-input');
        if (!input) return 'no-input';
        if (input.disabled) return 'input-disabled';
        input.focus();
        input.value = ${JSON.stringify(question)};
        input.dispatchEvent(new Event('input', { bubbles: true }));
        return 'typed';
      })()`);
      if (typed.value !== "typed")
        return { error: String(typed.value || typed.error) };

      await sleep(450); // 等一次重渲染，解除按钮 disabled
      const clicked = await evalJs(`(() => {
        const box = document.querySelector('.chat-input-wrap');
        if (!box) return 'no-box';
        const btns = Array.prototype.slice.call(box.querySelectorAll('button'));
        const send = btns.filter(function (b) { return /发送/.test(b.textContent); })[0];
        if (!send) return 'no-send:' + btns.map(function (b) { return b.textContent.trim(); }).join('/');
        if (send.disabled) return 'send-disabled';
        send.click();
        return 'sent';
      })()`);
      if (clicked.value !== "sent")
        return { error: String(clicked.value || clicked.error) };

      const t0 = Date.now();
      let snap = {};
      while (Date.now() - t0 < 26000) {
        // 轮询等待流式输出结束
        await sleep(600);
        snap = await probeChat();
        if (!snap.streaming && snap.answer) break;
      }
      snap.elapsedMs = Date.now() - t0;
      return snap;
    };

    const q1 = await drive("出差住宿费报销标准是多少？");
    console.log("  提问：出差住宿费报销标准是多少？");
    if (q1.error) console.log("  ⚠️ 驱动失败 :", q1.error);
    console.log(
      "  AI 消息数 :",
      q1.ai,
      "| 引用卡片 :",
      q1.cites,
      "| 权限受限卡片 :",
      q1.denied,
      "| 耗时 :",
      q1.elapsedMs,
      "ms",
    );
    console.log("  回答片段 :", JSON.stringify(q1.answer));
    await screenshot("07-chat-answer");
    if (!(q1.ai >= 1))
      failures.push(
        "问答交互失败：未渲染 AI 回复消息（" + (q1.error || "") + "）",
      );
    if (!(q1.cites >= 1))
      failures.push(
        "问答交互失败：未渲染引用溯源卡片（" + (q1.error || "") + "）",
      );
    if (!/\[\d+\]|结论|报销/.test(q1.answer || ""))
      failures.push(
        "问答交互失败：回答内容异常（" +
          JSON.stringify((q1.answer || "").slice(0, 80)) +
          "）",
      );
    console.log("");

    // ---------- 4. 权限拦截在 UI 上的呈现（切换为销售部普通用户） ----------
    console.log("【权限拦截 · 跨部门隔离 UI 验证】");
    const zs = await (
      await fetch(BASE + "/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: "zhangsan", password: "user123" }),
      })
    ).json();
    await evalJs(
      `localStorage.setItem('kh_token', ${JSON.stringify(zs.token)}); 'ok'`,
    );
    await navigate(BASE + "/?boot=" + Date.now() + "#/chat", 2600);
    const q2 = await drive("高管薪酬与股权激励方案包含哪些内容？");
    console.log(
      "  身份：张三（销售部）· 提问：高管薪酬与股权激励方案包含哪些内容？",
    );
    if (q2.error) console.log("  ⚠️ 驱动失败 :", q2.error);
    console.log("  权限受限气泡 :", JSON.stringify(q2.notice));
    console.log(
      "  受限引用卡片 :",
      q2.denied,
      "| 回答片段 :",
      JSON.stringify(q2.answer),
    );
    await screenshot("08-chat-permission-blocked");
    if (!q2.notice)
      failures.push(
        "权限拦截失败：UI 未出现权限受限提示气泡（" + (q2.error || "") + "）",
      );
    if (!/无权|权限受限|无法/.test(q2.answer || ""))
      failures.push("权限拦截失败：回答未说明权限受限");
    const leaked = /股权激励池|授予价格|行权价|激励池规模/.test(
      q2.answer || "",
    );
    if (leaked) failures.push("权限拦截失败：回答疑似泄漏受限知识正文");
    console.log("");

    // ---------- 5. 控制台诊断 ----------
    const ignore = /favicon|net::ERR_|Failed to load resource/i;
    const badExc = exceptions.filter((t) => !ignore.test(t));
    const badErr = consoleErrors.filter((t) => !ignore.test(t));
    console.log("【控制台诊断】");
    console.log("  未捕获异常 :", badExc.length);
    badExc
      .slice(0, 6)
      .forEach((t) => console.log("    ✗", t.split("\n")[0].slice(0, 220)));
    console.log("  console.error :", badErr.length);
    badErr
      .slice(0, 6)
      .forEach((t) => console.log("    ✗", t.split("\n")[0].slice(0, 220)));
    badExc.forEach((t) =>
      failures.push("未捕获异常：" + t.split("\n")[0].slice(0, 160)),
    );
    badErr.forEach((t) =>
      failures.push("console.error：" + t.split("\n")[0].slice(0, 160)),
    );
  } finally {
    if (client) client.close();
    killTree(child.pid);
    await sleep(1200);
    try {
      fs.rmSync(profile, { recursive: true, force: true });
    } catch {
      /* 调试进程占用时忽略 */
    }
  }

  console.log("");
  if (failures.length) {
    console.error(`✗ 浏览器渲染验证失败（${failures.length} 项）`);
    failures.forEach((f) => console.error("   ✗ " + f));
    process.exit(1);
  }
  console.log("✓ 浏览器渲染验证通过：全部页面正常渲染，无 JS 异常");
})();
