/* ============================================================
   全局状态：登录态 / 权限 / 菜单 / Toast / 路由
   ============================================================ */
(function () {
  "use strict";
  const { reactive } = Vue;

  const store = reactive({
    ready: false,
    user: null,
    permissions: [],
    menus: [],
    aclContext: null,
    route: { name: "chat", params: {} },
    toasts: [],
    // 平台概览（供侧边栏与顶栏展示）
    overview: null,
    llmStatus: null,
  });

  store.can = function (perm) {
    if (!perm) return true;
    if (store.permissions.includes("*")) return true;
    return store.permissions.includes(perm);
  };
  store.canAny = function (list) {
    if (!list || !list.length) return true;
    if (store.permissions.includes("*")) return true;
    return list.some((p) => store.permissions.includes(p));
  };

  let toastSeq = 0;
  store.toast = function (message, type, ms) {
    const id = ++toastSeq;
    store.toasts.push({ id, message, type: type || "info" });
    setTimeout(() => {
      const i = store.toasts.findIndex((t) => t.id === id);
      if (i >= 0) store.toasts.splice(i, 1);
    }, ms || 3200);
  };
  store.ok = (m) => store.toast(m, "success");
  store.err = (m) => store.toast(m, "error", 4600);
  store.warn = (m) => store.toast(m, "warn", 4000);

  store.setSession = function (data) {
    API.setToken(data.token || API.token);
    store.user = data.user;
    store.permissions = data.permissions || [];
    store.menus = data.menus || [];
    store.aclContext = data.aclContext || null;
  };

  store.clearSession = function () {
    API.setToken("");
    store.user = null;
    store.permissions = [];
    store.menus = [];
    store.aclContext = null;
    store.overview = null;
  };

  store.goto = function (name, params) {
    store.route = { name, params: params || {} };
    location.hash = "#/" + name + (params && params.id ? "/" + params.id : "");
    // 访问埋点
    if (store.user)
      API.post("/dashboard/visit", { path: "/" + name }).catch(() => {});
  };

  window.store = store;
})();
