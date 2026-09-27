/* ============================================================
   组织架构与系统配置页
   部门树 · 用户账号 · 角色与操作权限树 · 模型服务与系统参数
   ============================================================ */
(function () {
  "use strict";
  const { ref, reactive, computed, onMounted } = Vue;

  window.KHViews = window.KHViews || {};

  window.KHViews.org = {
    name: "OrgView",
    setup() {
      const tab = ref("dept");

      // ---------------------------------------------------- 部门
      const deptTree = ref([]);
      const deptOpen = ref(false);
      const deptForm = reactive({
        id: "",
        name: "",
        parentId: "",
        leader: "",
        remark: "",
        sort: 0,
      });
      const deptEditMode = ref(false);

      const loadDepts = async () => {
        try {
          deptTree.value = (await API.get("/org/departments")).tree;
        } catch (e) {
          store.err(e.message);
        }
      };
      const openDept = (parent) => {
        deptEditMode.value = false;
        Object.assign(deptForm, {
          id: "",
          name: "",
          parentId: parent ? parent.id : "",
          leader: "",
          remark: "",
          sort: 0,
        });
        deptOpen.value = true;
      };
      const editDept = (node) => {
        deptEditMode.value = true;
        Object.assign(deptForm, {
          id: node.id,
          name: node.name,
          parentId: node.parent_id || "",
          leader: node.leader || "",
          remark: node.remark || "",
          sort: node.sort || 0,
        });
        deptOpen.value = true;
      };
      const saveDept = async () => {
        try {
          if (deptEditMode.value)
            await API.put("/org/departments/" + deptForm.id, deptForm);
          else await API.post("/org/departments", deptForm);
          store.ok(deptEditMode.value ? "部门已更新" : "部门已创建");
          deptOpen.value = false;
          await loadDepts();
        } catch (e) {
          store.err(e.message);
        }
      };
      const removeDept = async (node) => {
        if (!confirm("确认删除部门「" + node.name + "」？")) return;
        try {
          await API.del("/org/departments/" + node.id);
          store.ok("部门已删除");
          await loadDepts();
        } catch (e) {
          store.err(e.message);
        }
      };

      // ---------------------------------------------------- 用户
      const users = ref([]);
      const userQuery = reactive({
        keyword: "",
        departmentId: "",
        status: "",
        includeDescendants: false,
      });
      const userOpen = ref(false);
      const userEditMode = ref(false);
      const userForm = reactive({
        id: "",
        username: "",
        password: "",
        displayName: "",
        departmentId: "",
        title: "",
        status: "active",
        roleIds: [],
      });
      const roles = ref([]);

      const loadUsers = async () => {
        try {
          users.value = (
            await API.get("/org/users", {
              keyword: userQuery.keyword,
              departmentId: userQuery.departmentId,
              status: userQuery.status,
              includeDescendants: userQuery.includeDescendants ? "true" : "",
            })
          ).items;
        } catch (e) {
          store.err(e.message);
        }
      };
      const loadRoles = async () => {
        try {
          roles.value = (await API.get("/org/roles")).items;
        } catch (e) {
          store.err(e.message);
        }
      };
      const openUser = () => {
        userEditMode.value = false;
        Object.assign(userForm, {
          id: "",
          username: "",
          password: "user123",
          displayName: "",
          departmentId: "",
          title: "",
          status: "active",
          roleIds: [],
        });
        userOpen.value = true;
      };
      const editUser = (u) => {
        userEditMode.value = true;
        Object.assign(userForm, {
          id: u.id,
          username: u.username,
          password: "",
          displayName: u.display_name,
          departmentId: u.department_id || "",
          title: u.title || "",
          status: u.status,
          roleIds: (u.roles || []).map((r) => r.id),
        });
        userOpen.value = true;
      };
      const saveUser = async () => {
        try {
          const payload = {
            username: userForm.username,
            displayName: userForm.displayName,
            departmentId: userForm.departmentId || null,
            title: userForm.title,
            status: userForm.status,
            roleIds: userForm.roleIds,
          };
          if (userForm.password) payload.password = userForm.password;
          if (userEditMode.value)
            await API.put("/org/users/" + userForm.id, payload);
          else await API.post("/org/users", payload);
          store.ok(userEditMode.value ? "用户信息已更新" : "用户已创建");
          userOpen.value = false;
          await loadUsers();
        } catch (e) {
          store.err(e.message);
        }
      };
      const toggleUserStatus = async (u) => {
        try {
          await API.put("/org/users/" + u.id, {
            status: u.status === "active" ? "disabled" : "active",
          });
          store.ok(u.status === "active" ? "账号已停用" : "账号已启用");
          await loadUsers();
        } catch (e) {
          store.err(e.message);
        }
      };
      const removeUser = async (u) => {
        if (!confirm("确认删除用户「" + u.display_name + "」？")) return;
        try {
          await API.del("/org/users/" + u.id);
          store.ok("用户已删除");
          await loadUsers();
        } catch (e) {
          store.err(e.message);
        }
      };
      const toggleRole = (id) => {
        const i = userForm.roleIds.indexOf(id);
        if (i >= 0) userForm.roleIds.splice(i, 1);
        else userForm.roleIds.push(id);
      };
      const flattenForOptions = (nodes, out, depth) => {
        out = out || [];
        (nodes || []).forEach((n) => {
          out.push({ id: n.id, label: "　".repeat(depth || 0) + n.name });
          flattenForOptions(n.children, out, (depth || 0) + 1);
        });
        return out;
      };
      const deptOptions = computed(() =>
        flattenForOptions(deptTree.value, [], 0),
      );

      // ---------------------------------------------------- 角色权限
      const permTree = ref([]);
      const roleOpen = ref(false);
      const roleForm = reactive({
        id: "",
        code: "",
        name: "",
        description: "",
        permissions: [],
      });
      const roleEditMode = ref(false);
      const editingRole = ref(null);

      const loadPermTree = async () => {
        try {
          permTree.value = (await API.get("/org/permission-tree")).tree;
        } catch (e) {
          store.err(e.message);
        }
      };
      const openRole = () => {
        roleEditMode.value = false;
        Object.assign(roleForm, {
          id: "",
          code: "",
          name: "",
          description: "",
          permissions: [],
        });
        roleOpen.value = true;
      };
      const editRole = (r) => {
        if (r.code === "super_admin")
          return store.warn("系统管理员角色拥有全量权限，不可修改");
        roleEditMode.value = true;
        editingRole.value = r;
        Object.assign(roleForm, {
          id: r.id,
          code: r.code,
          name: r.name,
          description: r.description || "",
          permissions: (r.permissions || []).slice(),
        });
        roleOpen.value = true;
      };
      const saveRole = async () => {
        try {
          if (roleEditMode.value)
            await API.put("/org/roles/" + roleForm.id, roleForm);
          else await API.post("/org/roles", roleForm);
          store.ok("角色与操作权限已保存，权限缓存已刷新");
          roleOpen.value = false;
          await Promise.all([loadRoles(), loadUsers()]);
        } catch (e) {
          store.err(e.message);
        }
      };
      const removeRole = async (r) => {
        if (!confirm("确认删除角色「" + r.name + "」？")) return;
        try {
          await API.del("/org/roles/" + r.id);
          store.ok("角色已删除");
          await loadRoles();
        } catch (e) {
          store.err(e.message);
        }
      };

      // ---------------------------------------------------- 系统配置
      const model = ref(null);
      const system = ref(null);
      const modelForm = reactive({
        provider: "local",
        baseURL: "",
        model: "",
        apiKey: "",
        temperature: 0.2,
        maxTokens: 900,
      });
      const testing = ref(false);

      const loadModel = async () => {
        try {
          const r = await API.get("/config/model");
          model.value = r;
          Object.assign(modelForm, {
            provider: r.saved.provider,
            baseURL: r.saved.baseURL,
            model: r.saved.model,
            apiKey: "",
            temperature: r.saved.temperature,
            maxTokens: r.saved.maxTokens,
          });
        } catch {}
      };
      const loadSystem = async () => {
        try {
          const [s, rag] = await Promise.all([
            API.get("/config/system"),
            API.get("/config/rag-params"),
          ]);
          system.value = s;
          system.value.ragParams = rag;
        } catch {}
      };
      const saveModel = async () => {
        try {
          const r = await API.put("/config/model", modelForm);
          store.ok(
            "模型服务配置已保存：" +
              r.current.provider +
              " / " +
              r.current.model,
          );
          await Promise.all([loadModel(), loadSystem()]);
        } catch (e) {
          store.err(e.message);
        }
      };
      const testModel = async () => {
        testing.value = true;
        try {
          const r = await API.post("/config/model/test", {});
          store.ok(
            "连通性正常（" +
              r.provider +
              "，" +
              r.latencyMs +
              "ms）：" +
              r.sample,
          );
        } catch (e) {
          store.err("连通性测试失败：" + e.message);
        } finally {
          testing.value = false;
        }
      };

      onMounted(async () => {
        await Promise.all([
          loadDepts(),
          loadUsers(),
          loadRoles(),
          loadPermTree(),
          loadModel(),
          loadSystem(),
        ]);
      });

      const permCount = (perms) =>
        perms && perms[0] === "*"
          ? "全量权限"
          : (perms || []).length + " 项权限";

      return {
        tab,
        deptTree,
        deptOpen,
        deptForm,
        deptEditMode,
        users,
        userQuery,
        userOpen,
        userEditMode,
        userForm,
        roles,
        permTree,
        roleOpen,
        roleForm,
        roleEditMode,
        editingRole,
        model,
        system,
        modelForm,
        testing,
        deptOptions,
        openDept,
        editDept,
        saveDept,
        removeDept,
        openUser,
        editUser,
        saveUser,
        toggleUserStatus,
        removeUser,
        toggleRole,
        openRole,
        editRole,
        saveRole,
        removeRole,
        loadUsers,
        loadDepts,
        saveModel,
        testModel,
        permCount,
        fmtNum: KHUtil.fmtNum,
        fmtTime: KHUtil.fmtTime,
      };
    },
    template: `
      <div>
        <div class="tabs mb16">
          <div class="tab" :class="{ active: tab === 'dept' }" @click="tab = 'dept'">部门树形架构</div>
          <div class="tab" :class="{ active: tab === 'user' }" @click="tab = 'user'">用户账号管理</div>
          <div class="tab" :class="{ active: tab === 'role' }" @click="tab = 'role'">角色与操作权限</div>
          <div class="tab" :class="{ active: tab === 'config' }" @click="tab = 'config'">模型服务与系统参数</div>
        </div>

        <!-- ==================== 部门树 ==================== -->
        <div v-if="tab === 'dept'" class="split">
          <div class="split-side">
            <div class="card">
              <div class="card-head"><div class="card-title"><span class="dot"></span>架构说明</div></div>
              <div class="card-body small col" style="gap:7px">
                <div>🏢 部门树用于承载<b>组织架构维度的数据权限</b>，知识单元可授权给任意部门；</div>
                <div>⬇️ 部门授权<b>向下继承</b>：授权给「销售部」后，其下级「华北销售大区」成员同样可访问；</div>
                <div>👥 部门下存在子部门或用户时不可直接删除，需先转移；</div>
                <div>🔗 移动部门会自动重算子孙部门的层级路径（path / level）。</div>
              </div>
            </div>
          </div>
          <div style="flex:1;min-width:0">
            <div class="card">
              <div class="card-head">
                <div class="card-title"><span class="dot"></span>部门树形结构</div>
                <div class="flex" style="gap:8px">
                  <button class="btn btn-sm" @click="loadDepts">刷新</button>
                  <button class="btn btn-sm btn-primary" v-if="store.can('org:dept:create')" @click="openDept(null)">＋ 新增一级部门</button>
                </div>
              </div>
              <div class="card-body">
                <div v-for="n in deptTree" :key="n.id">
                  <div class="tree-row">
                    <span class="tree-toggle">▾</span>
                    <div style="flex:1">
                      <div style="font-weight:600">{{ n.name }}
                        <span class="tag tag-gray" style="margin-left:6px">{{ n.userCount }} 人</span>
                      </div>
                      <div class="tree-leader" v-if="n.leader">负责人：{{ n.leader }} · {{ n.remark || '' }}</div>
                    </div>
                    <div class="actions">
                      <button class="btn btn-xs" v-if="store.can('org:dept:create')" @click="openDept(n)">添加子部门</button>
                      <button class="btn btn-xs" v-if="store.can('org:dept:update')" @click="editDept(n)">编辑</button>
                      <button class="btn btn-xs btn-danger" v-if="store.can('org:dept:delete')" @click="removeDept(n)">删除</button>
                    </div>
                  </div>
                  <div class="tree-children" v-if="n.children && n.children.length">
                    <div v-for="c in n.children" :key="c.id">
                      <div class="tree-row">
                        <span class="tree-toggle">▾</span>
                        <div style="flex:1">
                          <div style="font-weight:600">{{ c.name }} <span class="tag tag-gray" style="margin-left:6px">{{ c.userCount }} 人</span></div>
                          <div class="tree-leader" v-if="c.leader">负责人：{{ c.leader }} · {{ c.remark || '' }}</div>
                        </div>
                        <div class="actions">
                          <button class="btn btn-xs" v-if="store.can('org:dept:create')" @click="openDept(c)">添加子部门</button>
                          <button class="btn btn-xs" v-if="store.can('org:dept:update')" @click="editDept(c)">编辑</button>
                          <button class="btn btn-xs btn-danger" v-if="store.can('org:dept:delete')" @click="removeDept(c)">删除</button>
                        </div>
                      </div>
                      <div class="tree-children" v-if="c.children && c.children.length">
                        <div class="tree-row" v-for="g in c.children" :key="g.id">
                          <span class="tree-toggle">·</span>
                          <div style="flex:1"><b>{{ g.name }}</b> <span class="tag tag-gray">{{ g.userCount }} 人</span>
                            <span class="tree-leader" v-if="g.leader"> · 负责人 {{ g.leader }}</span></div>
                          <div class="actions">
                            <button class="btn btn-xs" v-if="store.can('org:dept:create')" @click="openDept(g)">添加子部门</button>
                            <button class="btn btn-xs" v-if="store.can('org:dept:update')" @click="editDept(g)">编辑</button>
                            <button class="btn btn-xs btn-danger" v-if="store.can('org:dept:delete')" @click="removeDept(g)">删除</button>
                          </div>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
                <kh-empty v-if="!deptTree.length" text="暂无部门数据" ico="🏢" />
              </div>
            </div>
          </div>
        </div>

        <!-- ==================== 用户 ==================== -->
        <div v-if="tab === 'user'" class="card">
          <div class="card-head">
            <div><div class="card-title"><span class="dot"></span>用户账号管理</div>
              <div class="card-sub">维护账号状态、所属部门与角色分配</div></div>
            <button class="btn btn-sm btn-primary" v-if="store.can('org:user:create')" @click="openUser">＋ 新增用户</button>
          </div>
          <div class="card-body">
            <div class="row mb12" style="gap:9px">
              <input class="input" style="width:200px" v-model="userQuery.keyword" placeholder="搜索账号 / 姓名 / 岗位" @keyup.enter="loadUsers" />
              <select class="select" style="width:200px" v-model="userQuery.departmentId" @change="loadUsers">
                <option value="">全部部门</option>
                <option v-for="d in deptOptions" :key="d.id" :value="d.id">{{ d.label }}</option>
              </select>
              <select class="select" style="width:130px" v-model="userQuery.status" @change="loadUsers">
                <option value="">全部状态</option><option value="active">正常</option><option value="disabled">已停用</option>
              </select>
              <label class="check"><input type="checkbox" v-model="userQuery.includeDescendants" @change="loadUsers" />含下级部门</label>
              <div class="spacer"></div>
              <button class="btn btn-sm" @click="loadUsers">刷新</button>
            </div>

            <div class="table-wrap">
              <table class="tb">
                <thead><tr><th>账号</th><th>姓名</th><th>所属部门</th><th>岗位</th><th>角色</th><th>状态</th><th>最近登录</th><th style="width:180px">操作</th></tr></thead>
                <tbody>
                  <tr v-for="u in users" :key="u.id">
                    <td class="mono small">{{ u.username }}</td>
                    <td><b>{{ u.display_name }}</b></td>
                    <td><span class="tag tag-gray">{{ u.department_name || '未分配' }}</span></td>
                    <td class="small">{{ u.title || '—' }}</td>
                    <td>
                      <div class="flex" style="gap:4px;flex-wrap:wrap">
                        <span class="tag tag-primary" v-for="r in u.roles" :key="r.id">{{ r.name }}</span>
                        <span v-if="!(u.roles || []).length" class="muted small">—</span>
                      </div>
                    </td>
                    <td><span class="tag" :class="u.status === 'active' ? 'tag-success' : 'tag-gray'">{{ u.status === 'active' ? '正常' : '已停用' }}</span></td>
                    <td class="small muted nowrap">{{ u.last_login_at ? fmtTime(u.last_login_at) : '从未登录' }}</td>
                    <td>
                      <div class="actions">
                        <button class="btn btn-xs" v-if="store.can('org:user:update')" @click="editUser(u)">编辑</button>
                        <button class="btn btn-xs" v-if="store.can('org:user:update')" @click="toggleUserStatus(u)">{{ u.status === 'active' ? '停用' : '启用' }}</button>
                        <button class="btn btn-xs btn-danger" v-if="store.can('org:user:delete')" @click="removeUser(u)">删除</button>
                      </div>
                    </td>
                  </tr>
                  <tr v-if="!users.length"><td colspan="8"><kh-empty text="暂无用户" ico="👥" /></td></tr>
                </tbody>
              </table>
            </div>
          </div>
        </div>

        <!-- ==================== 角色权限 ==================== -->
        <div v-if="tab === 'role'" class="card">
          <div class="card-head">
            <div><div class="card-title"><span class="dot"></span>角色管理与功能操作权限树</div>
              <div class="card-sub">控制菜单可见性与按钮级操作权限（增删改查、AI 访问等）</div></div>
            <button class="btn btn-sm btn-primary" v-if="store.can('org:role:create')" @click="openRole">＋ 新增角色</button>
          </div>
          <div class="card-body">
            <div class="grid grid-3">
              <div class="card" style="box-shadow:none" v-for="r in roles" :key="r.id">
                <div class="card-body">
                  <div class="flex-between">
                    <div>
                      <div style="font-weight:700;font-size:14px">{{ r.name }}</div>
                      <div class="mono small muted">{{ r.code }}</div>
                    </div>
                    <span class="tag" :class="r.code === 'super_admin' ? 'tag-danger' : 'tag-primary'">{{ permCount(r.permissions) }}</span>
                  </div>
                  <div class="small muted mt8" style="min-height:44px">{{ r.description }}</div>
                  <div class="flex-between mt8">
                    <span class="small muted">已分配 {{ r.userCount }} 人</span>
                    <span class="tag" :class="r.is_system ? 'tag-gray' : 'tag-outline'">{{ r.is_system ? '系统内置' : '自定义' }}</span>
                  </div>
                  <div class="ku-actions mt12">
                    <button class="btn btn-xs" v-if="store.canAny(['org:role:update', 'org:role:assign'])" @click="editRole(r)">配置权限</button>
                    <button class="btn btn-xs btn-danger" v-if="store.can('org:role:delete') && !r.is_system" @click="removeRole(r)">删除</button>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>

        <!-- ==================== 系统配置 ==================== -->
        <div v-if="tab === 'config'">
          <div class="grid grid-2">
            <div class="card">
              <div class="card-head">
                <div><div class="card-title"><span class="dot"></span>大模型服务配置</div>
                  <div class="card-sub">不配置外部模型时使用内置抽取式生成器，离线可用</div></div>
                <span class="tag" :class="model && model.current.provider === 'local' ? 'tag-gray' : 'tag-success'">
                  {{ model ? (model.current.provider === 'local' ? '内置生成器' : '远端大模型') : '—' }}
                </span>
              </div>
              <div class="card-body">
                <div class="grid grid-2">
                  <div class="field">
                    <div class="label">模型提供方</div>
                    <select class="select" v-model="modelForm.provider">
                      <option value="local">local（内置抽取式生成器，零依赖）</option>
                      <option value="openai">openai（OpenAI 兼容接口）</option>
                    </select>
                  </div>
                  <div class="field">
                    <div class="label">模型名称</div>
                    <input class="input" v-model="modelForm.model" placeholder="gpt-4o-mini / qwen-plus …" />
                  </div>
                </div>
                <div class="field mt12">
                  <div class="label">接口地址（Base URL）</div>
                  <input class="input" v-model="modelForm.baseURL" placeholder="https://api.openai.com/v1" />
                </div>
                <div class="field mt12">
                  <div class="label">API Key<span class="muted small">（留空表示不修改，仅内存保存）</span></div>
                  <input class="input" type="password" v-model="modelForm.apiKey" :placeholder="model && model.saved.apiKeyMasked ? model.saved.apiKeyMasked : '未配置'" />
                </div>
                <div class="grid grid-2 mt12">
                  <div class="field"><div class="label">Temperature</div><input class="input" type="number" step="0.1" v-model.number="modelForm.temperature" /></div>
                  <div class="field"><div class="label">Max Tokens</div><input class="input" type="number" v-model.number="modelForm.maxTokens" /></div>
                </div>
                <div class="flex mt16" style="gap:8px">
                  <button class="btn btn-primary" v-if="store.can('config:model:update')" @click="saveModel">保存配置</button>
                  <button class="btn" :disabled="testing" @click="testModel">{{ testing ? '测试中…' : '连通性测试' }}</button>
                </div>
                <div class="notice-bubble mt12" v-if="model">
                  <div class="nt-title">ℹ️ 当前生效引擎</div>
                  <div>{{ model.current.model }} · 流式输出：{{ model.current.streamSupported ? '支持' : '不支持' }} ·
                    向量化：{{ model.embedding.provider }}（维度 {{ model.embedding.dim }}）</div>
                </div>
              </div>
            </div>

            <div class="card">
              <div class="card-head"><div class="card-title"><span class="dot"></span>运行状态与系统参数</div></div>
              <div class="card-body" v-if="system">
                <div class="grid grid-2">
                  <div class="stat" style="box-shadow:none"><div class="stat-label">Node 运行时</div><div class="stat-value" style="font-size:17px">{{ system.runtime.node }}</div>
                    <div class="stat-foot">{{ system.runtime.platform }} / {{ system.runtime.arch }} · 运行 {{ system.runtime.uptimeSec }} 秒</div></div>
                  <div class="stat" style="box-shadow:none"><div class="stat-label">内存占用</div><div class="stat-value" style="font-size:17px">{{ system.runtime.memoryMB }} MB</div>
                    <div class="stat-foot">数据库文件 {{ system.storage.dbSizeMB }} MB</div></div>
                </div>
                <div class="hr"></div>
                <div class="label mb8">RAG 检索参数</div>
                <div class="small">
                  <div class="flex-between" v-for="(v, k) in system.rag" :key="k" style="padding:5px 0;border-bottom:1px dashed var(--c-border)">
                    <span class="mono">{{ k }}</span>
                    <b>{{ v }}</b>
                  </div>
                </div>
                <div class="hr"></div>
                <div class="label mb8">四维数据权限规则</div>
                <div class="small col" style="gap:6px">
                  <div>• {{ system.acl.rule }}</div>
                  <div>• {{ system.acl.departmentInherit }}</div>
                  <div>• 权限实体类型：
                    <span class="tag tag-success" v-for="t in system.acl.subjectTypes" :key="t" style="margin-right:4px">{{ system.acl.labels[t] }}（{{ t }}）</span>
                  </div>
                  <div>• {{ system.acl.cacheVersion }}</div>
                </div>
                <div class="hr"></div>
                <div class="label mb8">索引与缓存</div>
                <div class="small col" style="gap:5px">
                  <div>切片总数 {{ fmtNum(system.rag.index.chunks) }} · 倒排词项 {{ fmtNum(system.rag.index.terms) }} · 平均长度 {{ system.rag.index.avgdl }}</div>
                  <div>向量化提供方 {{ system.rag.activeEmbedProvider }} · FAQ 缓存条目 {{ system.faq.cache.cachedEntries }} · 缓存版本 v{{ system.faq.cache.version }}</div>
                  <div>上传目录 {{ system.storage.uploadDir }}</div>
                </div>
              </div>
            </div>
          </div>
        </div>

        <!-- ============ 部门编辑 ============ -->
        <kh-modal v-model="deptOpen" :title="deptEditMode ? '编辑部门' : '新增部门'">
          <div class="field mb12"><div class="label">部门名称</div><input class="input" v-model="deptForm.name" placeholder="如：华北销售大区" /></div>
          <div class="grid grid-2">
            <div class="field">
              <div class="label">上级部门</div>
              <select class="select" v-model="deptForm.parentId">
                <option value="">（作为一级部门）</option>
                <option v-for="d in deptOptions" :key="d.id" :value="d.id">{{ d.label }}</option>
              </select>
            </div>
            <div class="field"><div class="label">部门负责人</div><input class="input" v-model="deptForm.leader" /></div>
          </div>
          <div class="field mt12"><div class="label">备注</div><input class="input" v-model="deptForm.remark" /></div>
          <template #footer>
            <button class="btn" @click="deptOpen = false">取消</button>
            <button class="btn btn-primary" @click="saveDept">保存</button>
          </template>
        </kh-modal>

        <!-- ============ 用户编辑 ============ -->
        <kh-modal v-model="userOpen" :title="userEditMode ? '编辑用户' : '新增用户'">
          <div class="grid grid-2">
            <div class="field"><div class="label">登录账号</div><input class="input" v-model="userForm.username" :disabled="userEditMode" /></div>
            <div class="field"><div class="label">{{ userEditMode ? '重置密码（留空不修改）' : '初始密码' }}</div><input class="input" v-model="userForm.password" /></div>
          </div>
          <div class="grid grid-2 mt12">
            <div class="field"><div class="label">姓名</div><input class="input" v-model="userForm.displayName" /></div>
            <div class="field"><div class="label">岗位</div><input class="input" v-model="userForm.title" /></div>
          </div>
          <div class="grid grid-2 mt12">
            <div class="field">
              <div class="label">所属部门</div>
              <select class="select" v-model="userForm.departmentId">
                <option value="">未分配</option>
                <option v-for="d in deptOptions" :key="d.id" :value="d.id">{{ d.label }}</option>
              </select>
            </div>
            <div class="field">
              <div class="label">账号状态</div>
              <select class="select" v-model="userForm.status">
                <option value="active">正常</option><option value="disabled">停用</option>
              </select>
            </div>
          </div>
          <div class="mt12">
            <div class="label mb8">角色分配（决定功能菜单与操作权限）</div>
            <div class="flex flex-wrap" style="gap:10px">
              <label class="check" v-for="r in roles" :key="r.id">
                <input type="checkbox" :checked="userForm.roleIds.includes(r.id)" @change="toggleRole(r.id)" />
                <span>{{ r.name }} <span class="muted small mono">{{ r.code }}</span></span>
              </label>
            </div>
          </div>
          <template #footer>
            <button class="btn" @click="userOpen = false">取消</button>
            <button class="btn btn-primary" @click="saveUser">保存</button>
          </template>
        </kh-modal>

        <!-- ============ 角色权限 ============ -->
        <kh-modal v-model="roleOpen" :title="roleEditMode ? '配置角色操作权限' : '新增角色'" size="wide">
          <div class="grid grid-2">
            <div class="field"><div class="label">角色编码</div><input class="input" v-model="roleForm.code" :disabled="roleEditMode" placeholder="小写字母/数字/下划线" /></div>
            <div class="field"><div class="label">角色名称</div><input class="input" v-model="roleForm.name" /></div>
          </div>
          <div class="field mt12"><div class="label">角色描述</div><input class="input" v-model="roleForm.description" /></div>
          <div class="mt16">
            <div class="flex-between mb8">
              <div class="label">功能操作权限树（菜单可见性 + 按钮级操作）</div>
              <div class="small muted">已选 {{ roleForm.permissions.length }} 项</div>
            </div>
            <kh-perm-tree :tree="permTree" :value="roleForm.permissions" @update:value="(v) => roleForm.permissions = v" />
          </div>
          <template #footer>
            <button class="btn" @click="roleOpen = false">取消</button>
            <button class="btn btn-primary" @click="saveRole">保存并刷新权限缓存</button>
          </template>
        </kh-modal>
      </div>`,
  };
})();
