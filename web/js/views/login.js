/* ============================================================
   登录页
   ============================================================ */
(function () {
  "use strict";
  const { ref, onMounted } = Vue;

  window.KHViews = window.KHViews || {};

  window.KHViews.login = {
    name: "LoginView",
    setup() {
      const form = ref({ username: "zhangsan", password: "user123" });
      const loading = ref(false);
      const error = ref("");
      const bootstrap = ref({ demoAccounts: [] });

      onMounted(async () => {
        try {
          bootstrap.value = await API.get("/auth/bootstrap");
        } catch {}
      });

      const useAccount = (a) => {
        form.value.username = a.username;
        form.value.password = a.password;
        error.value = "";
      };

      const submit = async () => {
        if (loading.value) return;
        error.value = "";
        loading.value = true;
        try {
          const data = await API.post("/auth/login", form.value);
          store.setSession(data);
          const last = [
            "chat",
            "knowledge",
            "sedimentation",
            "dashboard",
            "org",
          ].find((r) => store.menus.some((m) => m.code === "menu:" + r));
          store.goto(last || "chat");
          store.ok("欢迎回来，" + data.user.displayName);
        } catch (e) {
          error.value = e.message;
        } finally {
          loading.value = false;
        }
      };

      return { form, loading, error, submit, bootstrap, useAccount };
    },
    template: `
      <div class="login-page">
        <div class="login-card">
          <div class="login-left">
            <h1>知源 · 企业知识库管理平台</h1>
            <p>知识多源维护 · 四维细粒度鉴权 · AI 鉴权检索问答 · 运营数据看板 · 知识自进化沉淀</p>
            <div class="login-feat"><span class="fi">🔐</span><div><b>四维混合数据权限</b>：全局 / 部门 / 角色 / 个人 四类实体充分条件（OR）判定，未授权内容零泄漏</div></div>
            <div class="login-feat"><span class="fi">🧠</span><div><b>AI 动态鉴权检索</b>：混合检索（向量 + BM25）召回后先鉴权裁剪，再拼接上下文供大模型生成</div></div>
            <div class="login-feat"><span class="fi">⚡</span><div><b>FAQ 缓存加速</b>：高频问题自动聚类沉淀，审核发布后毫秒级直出标准应答，大幅降低模型开销</div></div>
            <div class="login-feat"><span class="fi">📊</span><div><b>运营闭环看板</b>：访问量 / 知识热度 / 高频提问 / Token 消耗 / 响应延时 / 知识缺口全链路可视</div></div>
            <div class="login-feat"><span class="fi">🧩</span><div><b>多格式解析</b>：PDF / Markdown / Word / TXT 单篇与批量导入，自动清洗切片与向量化入库</div></div>
            <div style="margin-top:auto;font-size:11.5px;color:#8899bb">演示环境 · 数据为内置示例知识库，可随时通过「重新初始化」重置</div>
          </div>
          <div class="login-right">
            <div class="login-title">账号登录</div>
            <div class="login-sub">请输入平台账号与密码</div>
            <div class="field mb12">
              <div class="label">登录账号</div>
              <input class="input" v-model="form.username" placeholder="请输入账号" @keyup.enter="submit" />
            </div>
            <div class="field mb16">
              <div class="label">登录密码</div>
              <input class="input" type="password" v-model="form.password" placeholder="请输入密码" @keyup.enter="submit" />
            </div>
            <div v-if="error" class="notice-bubble danger mb12">{{ error }}</div>
            <button class="btn btn-primary" style="width:100%" :disabled="loading" @click="submit">
              {{ loading ? '登录中…' : '登 录' }}
            </button>

            <div class="demo-accounts">
              <div class="label mb8">演示账号（点击自动填充）</div>
              <div class="demo-item" v-for="a in bootstrap.demoAccounts" :key="a.username" @click="useAccount(a)">
                <span class="demo-role">{{ a.role.split(' · ')[0] }}</span>
                <span class="demo-user">{{ a.username }} / {{ a.password }}</span>
                <span class="demo-note">{{ a.note }}</span>
              </div>
              <div v-if="!bootstrap.demoAccounts.length" class="small muted">正在加载账号信息…</div>
            </div>
          </div>
        </div>
      </div>`,
  };
})();
