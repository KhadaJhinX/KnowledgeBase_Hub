/* ============================================================
   应用入口：布局骨架（侧边栏 / 顶栏）+ 视图路由 + 会话恢复
   ============================================================ */
(function () {
  "use strict";
  const { createApp, ref, computed, watch, onMounted, onBeforeUnmount } = Vue;

  /** 路由元信息：菜单编码即 RBAC 功能权限码，未授权时该导航不渲染 */
  const ROUTES = [
    {
      name: "chat",
      menu: "menu:chat",
      ico: "💬",
      title: "AI 智能问答工作台",
      desc: "登录态鉴权检索 · 混合召回后裁剪 · 引用可溯源 · 多轮上下文",
    },
    {
      name: "knowledge",
      menu: "menu:knowledge",
      ico: "📚",
      title: "知识维护与导入中心",
      desc: "多格式解析 · 自动清洗切片 · 语义向量化索引 · 四维数据权限配置",
    },
    {
      name: "sedimentation",
      menu: "menu:sedimentation",
      ico: "🧬",
      title: "知识沉淀与运营管理",
      desc: "高频问题聚类挖掘 · 候选 FAQ 审核发布 · 缓存加速 · 知识缺口识别",
    },
    {
      name: "dashboard",
      menu: "menu:dashboard",
      ico: "📊",
      title: "运营看板与数据大盘",
      desc: "访问量 / 知识热度 / 高频提问 / Token 消耗 / 响应延时 / 权限拦截",
    },
    {
      name: "org",
      menu: "menu:org",
      ico: "🏢",
      title: "组织架构与系统配置",
      desc: "部门树 · 用户账号 · 角色功能权限 · 模型服务与系统参数",
    },
  ];
  const ROUTE_MAP = {};
  ROUTES.forEach((r) => {
    ROUTE_MAP[r.name] = r;
  });

  const hashName = () =>
    String(location.hash || "")
      .replace(/^#\/?/, "")
      .split("/")[0];

  const App = {
    name: "KhApp",
    setup() {
      const booting = ref(true);
      const overview = ref(null);
      const llmInfo = ref(null);
      const userMenu = ref(false);
      const aclDrawer = ref(false);
      // 移动端（≤900px）侧栏抽屉：窄屏下侧栏离屏，由顶栏汉堡按钮唤出
      const navOpen = ref(false);
      const pwdModal = ref(false);
      const pwdForm = ref({ oldPassword: "", newPassword: "", confirm: "" });
      const pwdSaving = ref(false);

      // ---------------------------------------------------- 派生数据
      const isLogin = computed(
        () => store.route.name === "login" || !store.user,
      );
      const meta = computed(
        () => ROUTE_MAP[store.route.name] || ROUTE_MAP.chat,
      );
      const viewComp = computed(
        () => "view-" + (KHViews[store.route.name] ? store.route.name : "chat"),
      );
      const navItems = computed(() => ROUTES.filter((r) => store.can(r.menu)));
      const initial = computed(() =>
        ((store.user && store.user.displayName) || "知").slice(0, 1),
      );
      const roleText = computed(() => {
        const rs = (store.user && store.user.roles) || [];
        return rs.length ? rs.map((r) => r.name).join(" · ") : "未分配角色";
      });

      // ---------------------------------------------------- 路由
      function firstAllowed() {
        const hit = ROUTES.find((r) => store.can(r.menu));
        return hit ? hit.name : "chat";
      }
      function enter(name, opts) {
        const m = ROUTE_MAP[name];
        if (!m) return false;
        if (!store.can(m.menu)) return false;
        store.route = { name, params: {} };
        const expect = "#/" + name;
        if (!opts || opts.syncHash !== false) {
          if (location.hash !== expect) location.hash = expect;
        }
        if (!opts || opts.visit !== false) loadSide();
        return true;
      }
      function navTo(name) {
        navOpen.value = false; // 选完菜单就该看到内容，而不是抽屉还挡着
        if (name === store.route.name) {
          store.route = { name, params: {} };
          return;
        }
        store.goto(name); // 内部会做访问埋点
        loadSide();
      }
      function onHashChange() {
        if (!store.user) return;
        const h = hashName();
        if (!h || !ROUTE_MAP[h] || h === store.route.name) return;
        if (!enter(h, { syncHash: false })) {
          store.warn("当前账号未获得该模块的菜单权限，已返回可用模块");
          enter(firstAllowed());
        }
      }

      // ---------------------------------------------------- 侧栏数据
      async function loadSide() {
        if (store.can("knowledge:doc:list") || store.can("menu:knowledge")) {
          try {
            overview.value = await API.get("/knowledge/overview");
          } catch {
            /* 无权限或后端未就绪 */
          }
        }
        if (store.can("config:model:view") || store.can("menu:org")) {
          try {
            llmInfo.value = (await API.get("/config/model")).current;
          } catch {
            /* ignore */
          }
        }
        if (!store.aclContext) {
          try {
            store.aclContext = (await API.get("/auth/me")).aclContext;
          } catch {
            /* ignore */
          }
        }
      }

      // ---------------------------------------------------- 会话
      async function boot() {
        if (!API.token) {
          store.route = { name: "login", params: {} };
          store.ready = true;
          booting.value = false;
          return;
        }
        try {
          const me = await API.get("/auth/me");
          store.setSession(me);
          const h = hashName();
          if (
            !h ||
            h === "login" ||
            !ROUTE_MAP[h] ||
            !store.can(ROUTE_MAP[h].menu)
          )
            enter(firstAllowed());
          else store.route = { name: h, params: {} };
          await loadSide();
        } catch {
          store.clearSession();
          store.route = { name: "login", params: {} };
        } finally {
          store.ready = true;
          booting.value = false;
        }
      }

      function onUnauthorized() {
        if (!store.user) return;
        store.clearSession();
        store.route = { name: "login", params: {} };
        if (location.hash !== "#/login") location.hash = "#/login";
        store.err("登录状态已失效，请重新登录");
      }

      async function logout() {
        userMenu.value = false;
        try {
          await API.post("/auth/logout");
        } catch {
          /* ignore */
        }
        store.clearSession();
        overview.value = null;
        llmInfo.value = null;
        store.route = { name: "login", params: {} };
        location.hash = "#/login";
        store.toast("已安全退出登录", "info");
      }

      function submitPwd() {
        const f = pwdForm.value;
        if (!f.oldPassword || !f.newPassword)
          return store.warn("请填写原密码与新密码");
        if (f.newPassword.length < 6)
          return store.warn("新密码长度不得少于 6 位");
        if (f.newPassword !== f.confirm)
          return store.warn("两次输入的新密码不一致");
        pwdSaving.value = true;
        API.put("/auth/password", {
          oldPassword: f.oldPassword,
          newPassword: f.newPassword,
        })
          .then(() => {
            pwdModal.value = false;
            pwdForm.value = { oldPassword: "", newPassword: "", confirm: "" };
            store.ok("登录密码已更新");
          })
          .catch((e) => store.err(e.message))
          .finally(() => {
            pwdSaving.value = false;
          });
      }

      // 登录成功（store.user 变化）后校验路由并拉取侧栏数据
      watch(
        () => (store.user ? store.user.id : null),
        (id) => {
          if (!id) {
            userMenu.value = false;
            return;
          }
          const h = hashName();
          if (
            !h ||
            h === "login" ||
            !ROUTE_MAP[h] ||
            !store.can(ROUTE_MAP[h].menu)
          )
            enter(firstAllowed());
          loadSide();
        },
      );

      onMounted(() => {
        window.addEventListener("hashchange", onHashChange);
        window.addEventListener("kh:unauthorized", onUnauthorized);
        boot();
      });
      onBeforeUnmount(() => {
        window.removeEventListener("hashchange", onHashChange);
        window.removeEventListener("kh:unauthorized", onUnauthorized);
      });

      return {
        booting,
        overview,
        llmInfo,
        userMenu,
        aclDrawer,
        navOpen,
        pwdModal,
        pwdForm,
        pwdSaving,
        isLogin,
        meta,
        viewComp,
        navItems,
        initial,
        roleText,
        navTo,
        logout,
        submitPwd,
        fmtNum: KHUtil.fmtNum,
        fmtTime: KHUtil.fmtTime,
        fromNow: KHUtil.fromNow,
      };
    },

    template: `
    <div v-if="booting" class="boot">
      <div class="boot-logo">知源</div>
      <div class="boot-text">正在校验登录态并恢复会话…</div>
    </div>

    <!-- ==================== 登录页 ==================== -->
    <view-login v-else-if="isLogin" />

    <!-- ==================== 主控制台 ==================== -->
    <div v-else class="layout">
      <!-- ---------- 侧边导航（窄屏为离屏抽屉） ---------- -->
      <aside class="sidebar" :class="{ open: navOpen }">
        <div class="brand">
          <div class="brand-mark">知</div>
          <div>
            <div class="brand-title">知源</div>
            <div class="brand-sub">企业知识库管理平台</div>
          </div>
        </div>

        <nav class="nav">
          <div class="nav-group">{{ store.aclContext && store.aclContext.isSuperAdmin ? '全部模块' : '可用模块' }}</div>
          <div v-for="r in navItems" :key="r.name" class="nav-item"
               :class="{ active: store.route.name === r.name }" @click="navTo(r.name)">
            <span class="nav-ico">{{ r.ico }}</span>
            <span>{{ r.title }}</span>
          </div>
          <div v-if="!navItems.length" class="small" style="color:#8a95ab;padding:10px">
            当前账号未分配任何菜单权限，请联系系统管理员
          </div>

          <div class="nav-group" style="margin-top:14px">检索与鉴权</div>
          <div class="small" style="color:#8a95ab;padding:0 11px;line-height:1.75">
            · 混合检索：向量召回 + BM25 关键词召回<br />
            · 融合重排：RRF + MMR 去冗余<br />
            · 权限判定：全局 / 部门 / 角色 / 个人<br />
            · 未授权切片不进入 Prompt，零泄漏
          </div>
        </nav>

        <div class="sidebar-foot">
          <div class="user-card">
            <div class="avatar">{{ initial }}</div>
            <div class="user-meta">
              <div class="user-name">{{ store.user.displayName }}</div>
              <div class="user-sub">{{ store.user.departmentName || '未分配部门' }}</div>
            </div>
            <button class="btn btn-xs" style="background:transparent;border-color:rgba(255,255,255,.22);color:#c7d0e0"
                    @click="logout" title="退出登录">退出</button>
          </div>
          <div class="small" style="color:#66718c;margin-top:8px;text-align:center">{{ roleText }}</div>
        </div>
      </aside>
      <div class="sidebar-mask" :hidden="!navOpen" @click="navOpen = false"></div>

      <!-- ---------- 主区 ---------- -->
      <div class="main">
        <header class="topbar">
          <button class="nav-toggle" type="button" :aria-expanded="String(navOpen)"
                  aria-label="打开导航菜单" @click="navOpen = !navOpen">
            <span></span><span></span><span></span>
          </button>
          <div style="min-width:0">
            <div class="page-title">{{ meta.title }}</div>
            <div class="page-desc ellipsis">{{ meta.desc }}</div>
          </div>
          <div class="topbar-right">
            <span class="tag tag-primary nowrap" v-if="overview">
              知识单元 {{ fmtNum(overview.totals.documents) }} · 切片 {{ fmtNum(overview.totals.chunks) }}
            </span>
            <span class="tag tag-teal nowrap" v-if="llmInfo">
              模型 {{ llmInfo.provider === 'local' ? '内置生成器' : llmInfo.model }}
            </span>
            <span class="tag tag-purple nowrap" style="cursor:pointer" @click="aclDrawer = true">
              🔐 我的数据权限
            </span>
            <div class="avatar" style="width:30px;height:30px;flex:0 0 30px;font-size:12px;cursor:pointer"
                 @click="userMenu = true">{{ initial }}</div>
          </div>
        </header>

        <main class="content">
          <component :is="viewComp" />
        </main>
      </div>
    </div>

    <!-- ==================== 用户菜单 ==================== -->
    <div v-if="userMenu" class="overlay"
         style="background:transparent;align-items:flex-start;justify-content:flex-end;padding:64px 20px 0"
         @click.self="userMenu = false">
      <div class="card" style="width:250px;padding:10px" @click.stop>
        <div class="flex" style="gap:10px;padding:6px 6px 10px">
          <div class="avatar" style="flex:0 0 34px">{{ initial }}</div>
          <div style="min-width:0">
            <div style="font-weight:700;font-size:13.5px">{{ store.user.displayName }}</div>
            <div class="small muted ellipsis">{{ store.user.username }} · {{ store.user.departmentName || '未分配部门' }}</div>
          </div>
        </div>
        <div class="hr" style="margin:8px 0"></div>
        <div class="small muted" style="padding:0 6px 6px">角色：{{ roleText }}</div>
        <div class="small muted" style="padding:0 6px 10px">
          上次登录：{{ fmtTime(store.user.lastLoginAt) }}
        </div>
        <button class="btn btn-sm" style="width:100%;margin-bottom:6px"
                @click="userMenu = false; pwdModal = true">修改登录密码</button>
        <button class="btn btn-sm btn-danger" style="width:100%" @click="logout">退出登录</button>
      </div>
    </div>

    <!-- ==================== 数据权限自检 ==================== -->
    <kh-drawer v-model="aclDrawer" title="我的数据权限上下文">
      <div v-if="store.aclContext">
        <div class="notice-bubble" style="border-color:#c7d9ff;background:#f2f7ff;color:#1a4ea8">
          <div class="nt-title">🔐 四维混合数据权限判定规则</div>
          命中 <b>全局公开</b> / <b>部门共享</b> / <b>角色可见</b> / <b>个人专属</b> 任一实体即放行（充分条件 OR 逻辑）；
          全部未命中则拒绝访问。部门授权自动<b>向下继承</b>至所有后代部门。
        </div>

        <div class="card mt16">
          <div class="card-head"><div class="card-title"><span class="dot"></span>身份解析结果</div></div>
          <div class="card-body">
            <div class="flex-between mb8">
              <span class="small muted">是否超级管理员</span>
              <span class="tag" :class="store.aclContext.isSuperAdmin ? 'tag-danger' : 'tag-gray'">
                {{ store.aclContext.isSuperAdmin ? '是（全量数据可见）' : '否' }}
              </span>
            </div>
            <div class="mb8">
              <div class="label mb8">所属部门链路（含全部上级部门）</div>
              <div class="sel-box" style="margin-top:0">
                <span class="sel-tag" v-for="(d, i) in (store.aclContext.departmentChain || [])" :key="i">{{ d }}</span>
                <span v-if="!(store.aclContext.departmentChain || []).length" class="small muted">未分配部门</span>
              </div>
              <div class="small muted mt8">
                授权给链路上任一部门的部门级知识，我都可以访问；授权给我的部门的下级部门知识同样可见。
              </div>
            </div>
            <div class="mb8">
              <div class="label mb8">已授予角色</div>
              <div class="sel-box" style="margin-top:0">
                <span class="sel-tag" v-for="(c, i) in (store.aclContext.roleCodes || [])" :key="i">{{ c }}</span>
                <span v-if="!(store.aclContext.roleCodes || []).length" class="small muted">未分配角色</span>
              </div>
            </div>
            <div>
              <div class="label mb8">功能权限点（{{ store.permissions.length }} 项）</div>
              <div class="sel-box" style="margin-top:0;max-height:180px;overflow:auto">
                <span class="small mono muted" v-for="p in store.permissions" :key="p"
                      style="display:block;padding:1px 0">{{ p }}</span>
              </div>
            </div>
          </div>
        </div>

        <div class="small muted mt16">
          提示：AI 问答在混合检索召回后会先经过该权限引擎裁剪，仅授权切片被拼入提示词；
          若召回结果中存在无权内容，回答会明确标注「部分参考资料因权限受限无法展示」，并在审计流水中留痕。
        </div>
      </div>
      <kh-empty v-else text="尚未加载到权限上下文" />
    </kh-drawer>

    <!-- ==================== 修改密码 ==================== -->
    <kh-modal v-model="pwdModal" title="修改登录密码" size="">
      <div class="field mb12">
        <div class="label">原密码</div>
        <input class="input" type="password" v-model="pwdForm.oldPassword" placeholder="请输入原密码" />
      </div>
      <div class="field mb12">
        <div class="label">新密码</div>
        <input class="input" type="password" v-model="pwdForm.newPassword" placeholder="不少于 6 位" />
      </div>
      <div class="field">
        <div class="label">确认新密码</div>
        <input class="input" type="password" v-model="pwdForm.confirm" placeholder="再次输入新密码" />
      </div>
      <template #footer>
        <button class="btn" @click="pwdModal = false">取消</button>
        <button class="btn btn-primary" :disabled="pwdSaving" @click="submitPwd">
          {{ pwdSaving ? '提交中…' : '确认修改' }}
        </button>
      </template>
    </kh-modal>

    <!-- ==================== Toast ==================== -->
    <div class="toast-box">
      <div class="toast" :class="t.type" v-for="t in store.toasts" :key="t.id">{{ t.message }}</div>
    </div>`,
  };

  // ---------------------------------------------------------- 启动
  const app = createApp(App);

  /* ⚠️ 关键：模板中使用的共享全局必须显式挂到 globalProperties。
     生产版 Vue 的运行时编译器把模板编译成 with (_ctx) { ... }，
     其中形如 store / API / KHUtil 的标识符不会回落到 window 全局作用域，
     而是被渲染上下文吞掉返回 undefined（表现为整站白屏）。
     出处：实测 vue.global.prod.js 3.4.38 —— 仅 Math / 以 _ 开头的标识符可回落。 */
  Object.assign(app.config.globalProperties, {
    store,
    API,
    KHUtil: window.KHUtil,
    KHViews: window.KHViews,
  });

  Object.keys(window.KHComponents || {}).forEach((name) => {
    app.component(name, window.KHComponents[name]);
  });
  Object.keys(window.KHViews || {}).forEach((name) => {
    app.component("view-" + name, window.KHViews[name]);
  });

  app.mount("#app");
})();
