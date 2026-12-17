/* ============================================================
   通用 UI 组件：模态框 / 抽屉 / 图表 / Markdown / 权限实体选择器 /
   分页 / 部门树 / 功能权限树 / 空状态
   ============================================================ */
(function () {
  "use strict";
  const { ref, computed, watch, onMounted, onBeforeUnmount, nextTick } = Vue;

  // ---------------------------------------------------------- Markdown 渲染工具
  if (window.marked && window.marked.setOptions) {
    window.marked.setOptions({
      gfm: true,
      breaks: true,
      headerIds: false,
      mangle: false,
    });
  }

  // marked v5 起移除了内置 sanitize（官方要求外挂 DOMPurify）。本项目坚持零依赖，
  // 这里用原生 DOM 做一次白名单净化：既要挡住知识文档里夹带的 <script>/onerror，
  // 也要挡住提示词注入让大模型吐出的恶意 HTML —— 未净化时这是**跨用户的存储型 XSS**
  // （知识管理员上传的内容会在普通用户浏览器里执行）。
  const DANGEROUS_TAGS = [
    "script",
    "style",
    "iframe",
    "frame",
    "frameset",
    "object",
    "embed",
    "applet",
    "form",
    "input",
    "button",
    "textarea",
    "select",
    "link",
    "meta",
    "base",
    "title",
    "svg",
    "math",
    "template",
  ];
  const URL_ATTRS = [
    "href",
    "src",
    "xlink:href",
    "action",
    "formaction",
    "poster",
    "background",
  ];

  function sanitizeHtml(html) {
    const tpl = document.createElement("template");
    tpl.innerHTML = String(html || "");
    const clean = (node) => {
      for (const child of Array.from(node.childNodes || [])) {
        if (child.nodeType === 8) {
          child.remove();
          continue;
        } // 注释
        if (child.nodeType !== 1) continue; // 只处理元素
        const tag = child.tagName.toLowerCase();
        if (DANGEROUS_TAGS.includes(tag)) {
          child.remove();
          continue;
        }
        for (const attr of Array.from(child.attributes || [])) {
          const name = attr.name.toLowerCase();
          const val = String(attr.value || "");
          // 事件处理器一律移除；URL 属性禁止 javascript:/vbscript:/data:（图片除外）
          if (
            name.startsWith("on") ||
            name === "srcdoc" ||
            name === "formaction"
          ) {
            child.removeAttribute(attr.name);
            continue;
          }
          if (
            URL_ATTRS.includes(name) &&
            /^\s*(javascript|vbscript|data)\s*:/i.test(val)
          ) {
            if (!(name === "src" && /^\s*data:image\//i.test(val)))
              child.removeAttribute(attr.name);
          }
        }
        clean(child);
      }
    };
    clean(tpl.content);
    return tpl.innerHTML;
  }

  function renderMarkdown(text) {
    if (!text) return "";
    try {
      if (window.marked) return sanitizeHtml(window.marked.parse(String(text)));
    } catch (e) {
      /* 降级为纯文本 */
    }
    const div = document.createElement("div");
    div.textContent = String(text);
    return "<p>" + div.innerHTML.replace(/\n/g, "<br>") + "</p>";
  }

  /** 对渲染后的容器做代码高亮 + 复制按钮注入 */
  function enhanceMarkdown(el) {
    if (!el) return;
    if (window.hljs) {
      el.querySelectorAll("pre code").forEach((node) => {
        if (node.dataset.hl === "1") return;
        try {
          window.hljs.highlightElement(node);
        } catch {}
        node.dataset.hl = "1";
      });
    }
    el.querySelectorAll("pre").forEach((pre) => {
      if (pre.querySelector(".code-copy")) return;
      const btn = document.createElement("button");
      btn.className = "code-copy";
      btn.textContent = "复制";
      btn.onclick = () => {
        const code = pre.querySelector("code");
        const text = code ? code.innerText : pre.innerText;
        navigator.clipboard
          .writeText(text)
          .then(() => {
            btn.textContent = "已复制";
            setTimeout(() => {
              btn.textContent = "复制";
            }, 1400);
          })
          .catch(() => {
            btn.textContent = "复制失败";
          });
      };
      pre.appendChild(btn);
    });
  }

  const components = {};

  // ---------------------------------------------------------- 模态框
  components["kh-modal"] = {
    props: {
      modelValue: Boolean,
      title: String,
      size: { type: String, default: "" },
      closeOnMask: { type: Boolean, default: true },
    },
    emits: ["update:modelValue"],
    setup(props, { emit }) {
      const close = () => emit("update:modelValue", false);
      return { close };
    },
    template: `
      <div v-if="modelValue" class="overlay" @click.self="closeOnMask && close()">
        <div class="modal" :class="size">
          <div class="modal-head">
            <div class="modal-title">{{ title }}</div>
            <button class="modal-close" @click="close" title="关闭">×</button>
          </div>
          <div class="modal-body"><slot /></div>
          <div class="modal-foot" v-if="$slots.footer"><slot name="footer" /></div>
        </div>
      </div>`,
  };

  // ---------------------------------------------------------- 抽屉
  components["kh-drawer"] = {
    props: {
      modelValue: Boolean,
      title: String,
      size: { type: String, default: "" },
    },
    emits: ["update:modelValue"],
    setup(props, { emit }) {
      const close = () => emit("update:modelValue", false);
      return { close };
    },
    template: `
      <div v-if="modelValue" class="overlay drawer-wrap" @click.self="close()">
        <div class="drawer" :class="size">
          <div class="modal-head">
            <div class="modal-title">{{ title }}</div>
            <button class="modal-close" @click="close" title="关闭">×</button>
          </div>
          <div class="modal-body"><slot /></div>
          <div class="modal-foot" v-if="$slots.footer"><slot name="footer" /></div>
        </div>
      </div>`,
  };

  // ---------------------------------------------------------- ECharts
  components["kh-chart"] = {
    props: { option: Object, cls: { type: String, default: "" } },
    setup(props) {
      const el = ref(null);
      let chart = null;
      let ro = null;
      const render = () => {
        if (!el.value || !window.echarts) return;
        if (!chart) chart = window.echarts.init(el.value);
        chart.setOption(props.option || {}, true);
      };
      const onResize = () => chart && chart.resize();
      onMounted(() => {
        nextTick(render);
        window.addEventListener("resize", onResize);
        // 容器尺寸变化也要自适应（抽屉展开 / 网格从多列变单列 / 侧栏收起），
        // 否则 echarts 会保持初始化时的旧尺寸，在窄屏溢出容器
        if (el.value && typeof ResizeObserver !== "undefined") {
          ro = new ResizeObserver(() => chart && chart.resize());
          ro.observe(el.value);
        }
      });
      onBeforeUnmount(() => {
        window.removeEventListener("resize", onResize);
        if (ro) ro.disconnect();
        if (chart) chart.dispose();
      });
      watch(
        () => props.option,
        () => nextTick(render),
        { deep: true },
      );
      return { el };
    },
    template: `<div ref="el" class="chart" :class="cls"></div>`,
  };

  // ---------------------------------------------------------- Markdown 正文
  components["kh-md"] = {
    props: { content: String },
    setup(props) {
      const el = ref(null);
      const html = computed(() => renderMarkdown(props.content));
      onMounted(() => nextTick(() => enhanceMarkdown(el.value)));
      watch(html, () => nextTick(() => enhanceMarkdown(el.value)));
      return { el, html };
    },
    template: `<div ref="el" class="md" v-html="html"></div>`,
  };

  // ---------------------------------------------------------- 分页
  components["kh-pager"] = {
    props: { total: Number, page: Number, pageSize: Number },
    emits: ["change"],
    setup(props, { emit }) {
      const pages = computed(() =>
        Math.max(1, Math.ceil((props.total || 0) / (props.pageSize || 20))),
      );
      const jump = (p) => {
        const target = Math.min(pages.value, Math.max(1, p));
        if (target !== props.page) emit("change", target);
      };
      return { pages, jump };
    },
    template: `
      <div class="flex-between mt12" v-if="total > 0">
        <div class="small muted">共 {{ total }} 条 · 第 {{ page }} / {{ pages }} 页</div>
        <div class="btn-group">
          <button class="btn btn-sm" :disabled="page<=1" @click="jump(1)">首页</button>
          <button class="btn btn-sm" :disabled="page<=1" @click="jump(page-1)">上一页</button>
          <button class="btn btn-sm" :disabled="page>=pages" @click="jump(page+1)">下一页</button>
          <button class="btn btn-sm" :disabled="page>=pages" @click="jump(pages)">末页</button>
        </div>
      </div>`,
  };

  // ---------------------------------------------------------- 空状态
  components["kh-empty"] = {
    props: {
      text: { type: String, default: "暂无数据" },
      ico: { type: String, default: "∅" },
    },
    template: `<div class="empty"><div class="empty-ico">{{ ico }}</div><div>{{ text }}</div></div>`,
  };

  // ---------------------------------------------------------- 部门树（可多选）
  components["kh-dept-tree"] = {
    props: { nodes: Array, selected: { type: Array, default: () => [] } },
    emits: ["toggle"],
    setup(props, { emit }) {
      const collapsed = Vue.reactive({});
      return { collapsed, toggle: (node) => emit("toggle", node) };
    },
    template: `
      <div class="dept-node" v-for="node in nodes" :key="node.id">
        <div class="dept-row" :class="{ on: selected.includes(node.id) }">
          <span class="dept-toggle" v-if="node.children && node.children.length"
                @click.stop="collapsed[node.id] = !collapsed[node.id]">{{ collapsed[node.id] ? '▸' : '▾' }}</span>
          <span class="dept-toggle" v-else>·</span>
          <label class="check" @click.stop>
            <input type="checkbox" :checked="selected.includes(node.id)" @change="toggle(node)" />
          </label>
          <span class="dept-name" @click="toggle(node)">{{ node.name }}</span>
          <span class="dept-count">{{ node.userCount }} 人</span>
        </div>
        <div class="tree-children" v-if="!collapsed[node.id]">
          <kh-dept-tree v-for="c in node.children" :key="c.id" :nodes="[c]" :selected="selected" @toggle="toggle" />
        </div>
      </div>`,
  };

  // ---------------------------------------------------------- 四维权限实体选择器
  components["kh-acl-picker"] = {
    props: { modelValue: { type: Array, default: () => [] } },
    emits: ["update:modelValue"],
    setup(props, { emit }) {
      const subjects = ref({ departments: [], roles: [], users: [] });
      const keyword = ref("");
      const loaded = ref(false);

      const load = async () => {
        try {
          subjects.value = await API.get("/org/subjects");
          loaded.value = true;
        } catch (e) {
          store.err(e.message);
        }
      };
      onMounted(load);

      const has = (type, id) =>
        (props.modelValue || []).some((s) => s.type === type && s.id === id);
      const list = computed(() => props.modelValue || []);

      const toggle = (type, id, name) => {
        const cur = (props.modelValue || []).slice();
        const i = cur.findIndex((s) => s.type === type && s.id === id);
        if (i >= 0) cur.splice(i, 1);
        else cur.push({ type, id, name });
        emit("update:modelValue", cur);
      };
      const setGlobal = (on) => {
        const cur = (props.modelValue || []).filter((s) => s.type !== "global");
        if (on) cur.unshift({ type: "global", id: "_all_", name: "全部用户" });
        emit("update:modelValue", cur);
      };
      const clearAll = () => emit("update:modelValue", []);
      const remove = (s) => {
        emit(
          "update:modelValue",
          (props.modelValue || []).filter(
            (x) => !(x.type === s.type && x.id === s.id),
          ),
        );
      };
      const filteredUsers = computed(() => {
        const kw = keyword.value.trim();
        if (!kw) return subjects.value.users;
        return subjects.value.users.filter((u) =>
          (u.display_name + u.username + (u.department_name || "")).includes(
            kw,
          ),
        );
      });
      const typeLabel = {
        global: "全局公开",
        department: "部门共享",
        role: "角色可见",
        user: "个人专属",
      };

      return {
        subjects,
        keyword,
        loaded,
        has,
        list,
        toggle,
        setGlobal,
        clearAll,
        remove,
        filteredUsers,
        typeLabel,
      };
    },
    template: `
      <div>
        <div class="small muted mb12">
          默认状态下知识单元<b>无任何公开访问权限</b>；以下四类实体采用<b>充分条件（OR）</b>判定 ——
          用户命中任意一类即放行，全部未命中则拒绝访问。部门授权<b>向下继承</b>至所有子部门。
        </div>

        <!-- 全局 -->
        <div class="acl-row">
          <div class="acl-head" @click="setGlobal(!has('global'))">
            <span class="acl-badge global">全</span>
            <div style="flex:1">
              <div class="acl-name">全局公开（global）</div>
              <div class="acl-desc">所有登录用户均可访问该知识单元</div>
            </div>
            <input type="checkbox" :checked="has('global','_all_')" @click.stop="setGlobal(!has('global','_all_'))" style="width:16px;height:16px;accent-color:#12a150" />
          </div>
        </div>

        <!-- 部门 -->
        <div class="acl-row">
          <div class="acl-head" style="cursor:default">
            <span class="acl-badge department">部</span>
            <div style="flex:1">
              <div class="acl-name">部门共享（department）</div>
              <div class="acl-desc">授权部门及其全部下级部门成员可访问</div>
            </div>
            <span class="tag tag-primary">{{ list.filter(s=>s.type==='department').length }} 项</span>
          </div>
          <div class="acl-picker">
            <kh-dept-tree v-for="n in subjects.departments" :key="n.id" :nodes="[n]"
                          :selected="list.filter(s=>s.type==='department').map(s=>s.id)"
                          @toggle="(node)=>toggle('department', node.id, node.name)" />
            <div v-if="!subjects.departments.length" class="small muted center" style="padding:14px">暂无部门数据</div>
          </div>
        </div>

        <!-- 角色 -->
        <div class="acl-row">
          <div class="acl-head" style="cursor:default">
            <span class="acl-badge role">角</span>
            <div style="flex:1">
              <div class="acl-name">角色可见（role）</div>
              <div class="acl-desc">拥有该角色的用户可访问</div>
            </div>
            <span class="tag tag-purple">{{ list.filter(s=>s.type==='role').length }} 项</span>
          </div>
          <div class="acl-picker">
            <label class="pick-item" v-for="r in subjects.roles" :key="r.id" :class="{ on: has('role', r.id) }">
              <input type="checkbox" :checked="has('role', r.id)" @change="toggle('role', r.id, r.name)" />
              <span>{{ r.name }}</span>
              <span class="muted small mono">{{ r.code }}</span>
            </label>
          </div>
        </div>

        <!-- 个人 -->
        <div class="acl-row">
          <div class="acl-head" style="cursor:default">
            <span class="acl-badge user">人</span>
            <div style="flex:1">
              <div class="acl-name">个人专属（user）</div>
              <div class="acl-desc">仅指定人员可访问</div>
            </div>
            <span class="tag tag-teal">{{ list.filter(s=>s.type==='user').length }} 项</span>
          </div>
          <input class="input mt8" placeholder="搜索姓名 / 账号 / 部门" v-model="keyword" />
          <div class="acl-picker">
            <label class="pick-item" v-for="u in filteredUsers" :key="u.id" :class="{ on: has('user', u.id) }">
              <input type="checkbox" :checked="has('user', u.id)" @change="toggle('user', u.id, u.display_name)" />
              <span>{{ u.display_name }}</span>
              <span class="muted small">{{ u.department_name || '未分配' }}</span>
              <span class="muted small mono">{{ u.username }}</span>
            </label>
            <div v-if="!filteredUsers.length" class="small muted center" style="padding:12px">未找到匹配人员</div>
          </div>
        </div>

        <!-- 已选汇总 -->
        <div class="mt12">
          <div class="flex-between">
            <div class="label">已配置权限实体（共 {{ list.length }} 项）</div>
            <button class="btn btn-xs btn-danger" @click="clearAll" v-if="list.length">清空</button>
          </div>
          <div class="sel-box">
            <span class="sel-tag" v-for="s in list" :key="s.type + s.id">
              {{ typeLabel[s.type] }}：{{ s.name }}
              <button @click="remove(s)">×</button>
            </span>
            <span v-if="!list.length" class="small muted">尚未配置任何权限实体 —— 该知识单元默认不可被任何用户访问</span>
          </div>
        </div>
      </div>`,
  };

  // ---------------------------------------------------------- 功能权限树
  components["kh-perm-tree"] = {
    props: { tree: Array, value: { type: Array, default: () => [] } },
    emits: ["update:value"],
    setup(props, { emit }) {
      const isSel = (code) => (props.value || []).includes(code);
      const toggleCode = (code) => {
        const cur = (props.value || []).slice();
        const i = cur.indexOf(code);
        if (i >= 0) cur.splice(i, 1);
        else cur.push(code);
        emit("update:value", cur);
      };
      const isGroupAll = (node) => {
        const codes = (node.children || [])
          .map((c) => c.code)
          .concat([node.code]);
        return codes.every((c) => isSel(c));
      };
      const toggleGroup = (node) => {
        const codes = (node.children || [])
          .map((c) => c.code)
          .concat([node.code]);
        const all = isGroupAll(node);
        let cur = (props.value || []).slice();
        if (all) cur = cur.filter((c) => !codes.includes(c));
        else
          codes.forEach((c) => {
            if (!cur.includes(c)) cur.push(c);
          });
        emit("update:value", cur);
      };
      return { isSel, toggleCode, isGroupAll, toggleGroup };
    },
    template: `
      <div class="perm-tree">
        <div class="perm-group" v-for="node in tree" :key="node.code">
          <div class="perm-group-head">
            <input type="checkbox" :checked="isGroupAll(node)" @change="toggleGroup(node)" />
            <span>{{ node.name }}</span>
            <span class="tag tag-gray mono">{{ node.code }}</span>
          </div>
          <div class="perm-leaves">
            <label class="check perm-leaf" v-for="c in node.children" :key="c.code">
              <input type="checkbox" :checked="isSel(c.code)" @change="toggleCode(c.code)" />
              <span>{{ c.name }}</span>
            </label>
          </div>
        </div>
      </div>`,
  };

  window.KHComponents = components;
  window.KHUtil = {
    renderMarkdown,
    enhanceMarkdown,
    fmtTime(v) {
      if (!v) return "—";
      const d = new Date(v);
      if (Number.isNaN(d.getTime())) return v;
      const p = (n) => String(n).padStart(2, "0");
      return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
    },
    fmtDay(v) {
      return v ? String(v).slice(0, 10) : "—";
    },
    fmtSize(bytes) {
      const b = Number(bytes) || 0;
      if (b < 1024) return b + " B";
      if (b < 1024 * 1024) return (b / 1024).toFixed(1) + " KB";
      return (b / 1024 / 1024).toFixed(2) + " MB";
    },
    fmtNum(n) {
      return Number(n || 0).toLocaleString("zh-CN");
    },
    fmtPct(v) {
      return (Number(v || 0) * 100).toFixed(1) + "%";
    },
    fromNow(v) {
      if (!v) return "—";
      const diff = Date.now() - new Date(v).getTime();
      if (Number.isNaN(diff)) return "—";
      const m = Math.floor(diff / 60000);
      if (m < 1) return "刚刚";
      if (m < 60) return m + " 分钟前";
      const h = Math.floor(m / 60);
      if (h < 24) return h + " 小时前";
      return Math.floor(h / 24) + " 天前";
    },
    statusTag(s) {
      return (
        {
          ok: ["tag-success", "正常作答"],
          cache_hit: ["tag-teal", "FAQ 缓存命中"],
          permission_blocked: ["tag-danger", "权限拦截"],
          no_hit: ["tag-warn", "未命中"],
          low_conf: ["tag-warn", "低置信度"],
          error: ["tag-danger", "异常"],
          ready: ["tag-success", "已入库"],
          parsing: ["tag-primary", "解析中"],
          indexing: ["tag-primary", "向量化中"],
          pending: ["tag-gray", "待处理"],
          failed: ["tag-danger", "失败"],
          disabled: ["tag-gray", "已停用"],
          draft: ["tag-warn", "待补全"],
          queued: ["tag-gray", "排队中"],
        }[s] || ["tag-gray", s || "—"]
      );
    },
  };
})();
