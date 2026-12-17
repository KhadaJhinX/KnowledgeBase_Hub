#!/usr/bin/env node
"use strict";
/**
 * 前端模板静态校验
 *
 * 生产版 Vue（vue.global.prod.js）的运行时编译器在模板语法出错时会直接抛错，
 * 或静默产出 noop 渲染函数 —— 页面白屏但界面上没有任何提示。
 * 本脚本用最小 vm 沙箱加载 vendor 中的 Vue 全局构建，注入 onError 收集器，
 * 逐个编译 ui.js / views/*.js / app.js 里的 template 字面量，提前暴露问题。
 *
 * 用法：node scripts/check-templates.js
 */
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const ROOT = path.resolve(__dirname, "..");
const VUE_FILE = path.join(ROOT, "web", "vendor", "vue.global.prod.js");

/**
 * 最小 DOM 实体解码垫片。
 * Vue 编译器解析文本节点中的实体时会调用 document.createElement('div')，
 * 沙箱里没有 DOM，因此提供一个只实现 innerHTML / textContent / children[].getAttribute 的替身。
 */
const NAMED_ENTITIES = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: "\u00a0",
  copy: "\u00a9",
  reg: "\u00ae",
  times: "\u00d7",
  middot: "\u00b7",
  hellip: "\u2026",
  mdash: "\u2014",
  ndash: "\u2013",
  laquo: "\u00ab",
  raquo: "\u00bb",
};
function decodeHtml(input) {
  return String(input)
    .replace(/&#x([0-9a-f]+);/gi, (_, h) =>
      String.fromCodePoint(parseInt(h, 16)),
    )
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(
      /&([a-zA-Z]+);/g,
      (raw, name) => NAMED_ENTITIES[name.toLowerCase()] ?? raw,
    );
}
function fakeElement() {
  const el = { _html: "", children: [] };
  Object.defineProperty(el, "innerHTML", {
    get() {
      return el._html;
    },
    set(v) {
      el._html = String(v);
      // Vue 解码属性值时写入的是 <div foo="...">，需要能取出 foo 属性
      const m = /^<div foo="([\s\S]*)">$/.exec(el._html);
      el.children = m
        ? [{ getAttribute: () => decodeHtml(m[1].replace(/&quot;/g, '"')) }]
        : [];
    },
  });
  Object.defineProperty(el, "textContent", {
    get() {
      return decodeHtml(el._html);
    },
  });
  Object.defineProperty(el, "value", {
    get() {
      return decodeHtml(el._html);
    },
  });
  return el;
}

const sandbox = {
  window: {},
  document: {
    createElement: () => fakeElement(),
    createTextNode: (t) => ({ textContent: String(t) }),
  },
  navigator: { userAgent: "node" },
  console: { log() {}, warn() {}, error() {} },
};
sandbox.globalThis = sandbox;
sandbox.self = sandbox;
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(VUE_FILE, "utf8"), sandbox, {
  filename: "vue.global.prod.js",
});

const Vue = sandbox.Vue;
if (!Vue || typeof Vue.compile !== "function") {
  console.error("✗ vendor 中的 Vue 构建不包含运行时编译器，无法校验模板");
  process.exit(1);
}
console.log(`Vue ${Vue.version} · 运行时编译器可用`);

/** 编译单个模板，返回收集到的错误列表 */
function compileTemplate(tpl) {
  const errors = [];
  let fn = null;
  try {
    fn = Vue.compile(tpl, {
      onError: (e) => errors.push(e),
      onWarn: () => {},
    });
  } catch (e) {
    errors.push(e);
  }
  if (fn && fn.toString().length <= 40)
    errors.push(new Error("编译器返回 noop 渲染函数"));
  return errors;
}

const fmtErr = (e) => {
  const loc =
    e && e.loc && e.loc.start
      ? `@${e.loc.start.line}:${e.loc.start.column} `
      : "";
  const src =
    e && e.loc && e.loc.source
      ? `\n        片段: ${String(e.loc.source).slice(0, 90).replace(/\n/g, " ")}`
      : "";
  return (
    loc +
    (e && e.message ? String(e.message).split("\n")[0] : "未知编译错误") +
    src
  );
};

// 自检：判定规则必须成立，否则脚本本身不可信
const goodErr = compileTemplate("<div><span>{{ a }}</span></div>");
const badErr = compileTemplate('<div v-for="x in"></div>');
if (goodErr.length !== 0 || badErr.length === 0) {
  console.error(
    `✗ 判定规则自检失败（正常模板 ${goodErr.length} 个错误 / 坏模板 ${badErr.length} 个错误），脚本不可信`,
  );
  process.exit(1);
}
console.log("自检通过：正常模板 0 错误 · 坏模板可被检出");

const files = [
  path.join(ROOT, "web", "js", "ui.js"),
  ...fs
    .readdirSync(path.join(ROOT, "web", "js", "views"))
    .map((f) => path.join(ROOT, "web", "js", "views", f)),
  path.join(ROOT, "web", "js", "app.js"),
];

const TEMPLATE_RE = /template:\s*`([\s\S]*?)`\s*,?\s*\n/g;

/** 模板中允许直接使用的共享全局（必须在 app.js 里注册到 globalProperties） */
const SHARED_GLOBALS = ["store", "API", "KHUtil", "KHViews", "KHComponents"];

let total = 0;
const problems = [];
const usedGlobals = new Set();
for (const abs of files) {
  const rel = path.relative(ROOT, abs).replace(/\\/g, "/");
  const src = fs.readFileSync(abs, "utf8");
  let m;
  let i = 0;
  while ((m = TEMPLATE_RE.exec(src))) {
    i++;
    total++;
    const tpl = m[1];
    // 模板里用到了哪些共享全局
    for (const g of SHARED_GLOBALS)
      if (new RegExp("\\b" + g + "\\b").test(tpl)) usedGlobals.add(g);
    const errs = compileTemplate(tpl);
    for (const e of errs) problems.push(`${rel} #${i} → ${fmtErr(e)}`);
  }
  if (i === 0)
    problems.push(
      `${rel} 未匹配到 template 字面量（写法可能已变更，请核对本脚本的正则）`,
    );
}

/* ---------- 共享全局注册校验 ----------
   模板里的 store / API / KHUtil 等标识符必须显式注册到 app.config.globalProperties，
   否则生产版 Vue 的 with (_ctx) 会把它们吞成 undefined（整站白屏，且无任何报错）。 */
const appSrc = fs.readFileSync(path.join(ROOT, "web", "js", "app.js"), "utf8");
const registered = new Set();
const blockMatch = /globalProperties\s*,\s*\{([\s\S]*?)\}\s*\)/.exec(appSrc);
if (blockMatch) {
  for (const g of SHARED_GLOBALS)
    if (new RegExp("\\b" + g + "\\b").test(blockMatch[1])) registered.add(g);
}
const missing = [...usedGlobals].filter((g) => !registered.has(g));

console.log("");
if (missing.length) {
  problems.push(
    `模板使用了未注册到 app.config.globalProperties 的共享全局：${missing.join("、")}（会导致 with(_ctx) 下取值为 undefined 而白屏）`,
  );
}
if (!usedGlobals.size)
  problems.push("未在模板中检出任何共享全局使用，请核对 SHARED_GLOBALS 白名单");

if (problems.length) {
  problems.forEach((p) => console.error(`  ✗ ${p}`));
  console.error(`\n模板总数 ${total} · 失败 ${problems.length}`);
  process.exit(1);
}
console.log(
  `  ✓ 全部 ${total} 个模板编译通过（覆盖 ${files.length} 个源文件）`,
);
console.log(`  ✓ 模板共享全局已注册：${[...usedGlobals].sort().join("、")}`);
