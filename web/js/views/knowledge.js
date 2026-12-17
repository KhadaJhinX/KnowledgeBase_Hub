/* ============================================================
   知识维护与导入中心
   台账列表 · 单篇 / 批量 / 文件夹拖拽导入 · 进度监听 ·
   四维数据权限配置 · 切片明细 · 向量索引重建
   ============================================================ */
(function () {
  "use strict";
  const { ref, computed, onMounted, onBeforeUnmount, reactive } = Vue;

  window.KHViews = window.KHViews || {};

  const EXT_CLASS = {
    ".md": "md",
    ".pdf": "pdf",
    ".docx": "docx",
    ".txt": "txt",
  };
  const EXT_LABEL = {
    ".md": "MD",
    ".pdf": "PDF",
    ".docx": "DOC",
    ".txt": "TXT",
  };

  window.KHViews.knowledge = {
    name: "KnowledgeView",
    setup() {
      const list = ref({ items: [], total: 0, page: 1, pageSize: 20 });
      const query = reactive({
        keyword: "",
        category: "",
        status: "",
        aclType: "",
        sort: "updated",
        page: 1,
      });
      const categories = ref([]);
      const overview = ref(null);
      const loading = ref(false);
      const viewMode = ref("card");

      // 上传抽屉
      const uploadOpen = ref(false);
      const dragOver = ref(false);
      const pickedFiles = ref([]);
      const uploadForm = reactive({
        title: "",
        category: "未分类",
        description: "",
        aclSubjects: [],
      });
      const uploading = ref(false);
      const jobs = ref([]);
      const fileInput = ref(null);
      let pollTimer = null;

      // 详情 / 权限
      const detailOpen = ref(false);
      const detail = ref(null);
      const detailTab = ref("chunks");
      const aclOpen = ref(false);
      const aclTarget = ref(null);
      const aclSubjects = ref([]);
      const aclSim = ref(null);
      const simUser = ref("");
      const subjects = ref({ users: [] });

      // 编辑知识单元（对应验收标准「增删改查」中的「改」）
      const editOpen = ref(false);
      const editTarget = ref(null);
      const editForm = reactive({ title: "", category: "", description: "" });
      const saving = ref(false);

      const canCreate = computed(() => store.can("knowledge:doc:create"));
      const canUpdate = computed(() => store.can("knowledge:doc:update"));
      const canDelete = computed(() => store.can("knowledge:doc:delete"));
      const canAcl = computed(() => store.can("knowledge:doc:acl"));
      const canEnable = computed(() => store.can("knowledge:doc:enable"));

      const load = async () => {
        loading.value = true;
        try {
          const r = await API.get("/knowledge/documents", {
            keyword: query.keyword,
            category: query.category,
            status: query.status,
            aclType: query.aclType,
            sort: query.sort,
            page: query.page,
            pageSize: list.value.pageSize,
          });
          list.value = r;
        } catch (e) {
          store.err(e.message);
        } finally {
          loading.value = false;
        }
      };

      const loadMeta = async () => {
        try {
          const [cats, ov] = await Promise.all([
            API.get("/knowledge/categories"),
            API.get("/knowledge/overview"),
          ]);
          categories.value = cats.items;
          overview.value = ov;
          store.overview = ov;
        } catch {}
      };

      const loadSubjects = async () => {
        try {
          subjects.value = await API.get("/org/subjects");
        } catch {}
      };

      onMounted(async () => {
        await Promise.all([load(), loadMeta(), loadSubjects()]);
      });
      onBeforeUnmount(() => {
        if (pollTimer) clearInterval(pollTimer);
      });

      // ---------------------------------------------- 文件选取 / 拖拽
      const ACCEPT = [".pdf", ".md", ".markdown", ".docx", ".txt"];

      const extOf = (name) => {
        const i = String(name).lastIndexOf(".");
        return i >= 0 ? String(name).slice(i).toLowerCase() : "";
      };

      const addFiles = (files) => {
        const arr = Array.from(files || []);
        const accepted = [];
        const rejected = [];
        arr.forEach((f) => {
          const ext = extOf(f.name);
          if (ACCEPT.includes(ext)) accepted.push(f);
          else rejected.push(f.name);
        });
        pickedFiles.value = pickedFiles.value.concat(
          accepted.map((f) => ({
            file: f,
            name: f.name,
            size: f.size,
            ext: extOf(f.name),
          })),
        );
        if (rejected.length)
          store.warn(
            "已忽略 " +
              rejected.length +
              " 个不支持的格式：" +
              rejected.slice(0, 3).join("、"),
          );
        if (accepted.length && !uploadForm.title && accepted.length === 1) {
          uploadForm.title = accepted[0].name.replace(/\.[^.]+$/, "");
        }
      };

      const onDrop = async (ev) => {
        dragOver.value = false;
        const dt = ev.dataTransfer;
        if (!dt) return;
        const items = dt.items ? Array.from(dt.items) : [];
        const entries = items
          .map((i) => (i.webkitGetAsEntry ? i.webkitGetAsEntry() : null))
          .filter(Boolean);
        if (entries.length && entries.some((e) => e.isDirectory)) {
          const collected = [];
          const walk = async (entry) => {
            if (entry.isFile) {
              await new Promise((res) =>
                entry.file((f) => {
                  collected.push(f);
                  res();
                }, res),
              );
            } else if (entry.isDirectory) {
              const reader = entry.createReader();
              const readAll = () =>
                new Promise((res) => {
                  reader.readEntries(
                    async (batch) => {
                      if (!batch.length) return res();
                      for (const e of batch) await walk(e);
                      readAll().then(res);
                    },
                    () => res(),
                  );
                });
              await readAll();
            }
          };
          for (const e of entries) await walk(e);
          if (collected.length) {
            store.ok("已从文件夹中读取 " + collected.length + " 个文件");
            addFiles(collected);
          }
          return;
        }
        addFiles(dt.files);
      };

      const removePicked = (i) => pickedFiles.value.splice(i, 1);
      const clearPicked = () => {
        pickedFiles.value = [];
      };

      const doUpload = async () => {
        if (!pickedFiles.value.length)
          return store.warn("请先选择或拖入待导入的文档");
        uploading.value = true;
        try {
          const batchId = "ui_" + Date.now();
          if (pickedFiles.value.length === 1 && pickedFiles.value[0].file) {
            const fd = new FormData();
            fd.append("file", pickedFiles.value[0].file);
            fd.append(
              "title",
              uploadForm.title ||
                pickedFiles.value[0].name.replace(/\.[^.]+$/, ""),
            );
            fd.append("category", uploadForm.category || "未分类");
            fd.append("description", uploadForm.description || "");
            fd.append("acl", JSON.stringify(uploadForm.aclSubjects || []));
            const r = await API.upload("/knowledge/upload", fd);
            startPolling(r.batchId);
          } else {
            const fd = new FormData();
            pickedFiles.value.forEach((p) => fd.append("files", p.file));
            fd.append("category", uploadForm.category || "批量导入");
            fd.append("acl", JSON.stringify(uploadForm.aclSubjects || []));
            const r = await API.upload("/knowledge/upload-batch", fd);
            jobs.value = r.jobs.map((j) => ({
              jobId: j.jobId,
              filename: j.filename,
              status: "queued",
              progress: 0,
              message: "已入队",
            }));
            startPolling(r.batchId);
          }
          uploadForm.title = "";
          uploadForm.description = "";
          clearPicked();
        } catch (e) {
          store.err(e.message);
        } finally {
          uploading.value = false;
        }
      };

      const startPolling = (batchId) => {
        if (pollTimer) clearInterval(pollTimer);
        const tick = async () => {
          try {
            const r = await API.get("/knowledge/jobs", { batchId });
            jobs.value = r.items;
            const pending = r.items.some((j) =>
              ["queued", "parsing", "indexing"].includes(j.status),
            );
            if (!pending) {
              clearInterval(pollTimer);
              pollTimer = null;
              const failed = r.items.filter((j) => j.status === "failed");
              if (failed.length)
                store.err(
                  failed.length + " 个文档导入失败：" + failed[0].message,
                );
              else
                store.ok(
                  "导入完成，共 " + r.items.length + " 个知识单元已向量化入库",
                );
              await Promise.all([load(), loadMeta()]);
            }
          } catch {}
        };
        tick();
        pollTimer = setInterval(tick, 700);
      };

      // ---------------------------------------------- 详情 / 权限 / 操作
      const openDetail = async (doc) => {
        try {
          detail.value = await API.get("/knowledge/documents/" + doc.id);
          detailTab.value = "chunks";
          detailOpen.value = true;
        } catch (e) {
          store.err(e.message);
        }
      };

      const openAcl = (doc) => {
        aclTarget.value = doc;
        aclSubjects.value = (doc.acl || []).map((a) => ({
          type: a.type,
          id: a.id,
          name: a.name,
        }));
        aclSim.value = null;
        aclOpen.value = true;
      };

      const saveAcl = async () => {
        try {
          await API.put("/knowledge/documents/" + aclTarget.value.id + "/acl", {
            subjects: aclSubjects.value,
          });
          store.ok("四维数据权限已保存并即时生效，鉴权引擎缓存已同步");
          aclOpen.value = false;
          await load();
        } catch (e) {
          store.err(e.message);
        }
      };

      /** 打开编辑弹窗：编辑元数据（标题 / 分类 / 备注），不触碰切片与权限 */
      const openEdit = (doc) => {
        editTarget.value = doc;
        editForm.title = doc.title || "";
        editForm.category = doc.category || "未分类";
        editForm.description = doc.description || "";
        editOpen.value = true;
      };

      const saveEdit = async () => {
        if (!editForm.title.trim()) return store.err("知识单元标题不能为空");
        saving.value = true;
        try {
          await API.put("/knowledge/documents/" + editTarget.value.id, {
            title: editForm.title.trim(),
            category: editForm.category.trim() || "未分类",
            description: editForm.description.trim(),
          });
          store.ok("知识单元已更新，台账与检索索引元数据已同步");
          editOpen.value = false;
          await load();
          // 若详情抽屉正开着同一单元，同步刷新，避免看到旧值
          if (
            detailOpen.value &&
            detail.value &&
            detail.value.id === editTarget.value.id
          ) {
            detail.value = await API.get(
              "/knowledge/documents/" + editTarget.value.id,
            );
          }
        } catch (e) {
          store.err(e.message);
        } finally {
          saving.value = false;
        }
      };

      const simulate = async () => {
        try {
          aclSim.value = await API.post("/knowledge/acl/simulate", {
            documentId: aclTarget.value.id,
            userId: simUser.value || undefined,
          });
        } catch (e) {
          store.err(e.message);
        }
      };

      const toggleEnable = async (doc) => {
        try {
          await API.post("/knowledge/documents/" + doc.id + "/enable", {
            enabled: doc.status !== "ready",
          });
          store.ok(
            doc.status === "ready"
              ? "知识单元已停用，不再参与检索"
              : "知识单元已启用",
          );
          await load();
        } catch (e) {
          store.err(e.message);
        }
      };

      const reindex = async (doc) => {
        try {
          await API.post("/knowledge/documents/" + doc.id + "/reindex");
          store.ok("已提交重建索引任务，正在重新解析与向量化");
          const jr = await API.get("/knowledge/jobs");
          jobs.value = jr.items.slice(0, 8);
          uploadOpen.value = true;
          startPolling(jr.latestBatchId || undefined);
        } catch (e) {
          store.err(e.message);
        }
      };

      const removeDoc = async (doc) => {
        if (
          !confirm(
            "确认删除知识单元《" +
              doc.title +
              "》？其全部切片与权限配置将一并移除。",
          )
        )
          return;
        try {
          await API.del("/knowledge/documents/" + doc.id);
          store.ok("知识单元已删除");
          await Promise.all([load(), loadMeta()]);
        } catch (e) {
          store.err(e.message);
        }
      };

      const can = (perm) => store.can(perm);
      const onPage = (p) => {
        query.page = p;
        load();
      };
      // 权限标签配色：对应 acl.summarize_acl 产出的中文标签（全局公开 / 部门:x / 角色:x / 人员:x）
      const aclTagClass = (t) =>
        t.indexOf("全局") === 0
          ? "tag-success"
          : t.indexOf("部门") === 0
            ? "tag-primary"
            : t.indexOf("角色") === 0
              ? "tag-purple"
              : t.indexOf("人员") === 0
                ? "tag-teal"
                : "tag-warn";

      return {
        list,
        query,
        categories,
        overview,
        loading,
        viewMode,
        uploadOpen,
        dragOver,
        pickedFiles,
        uploadForm,
        uploading,
        jobs,
        fileInput,
        detailOpen,
        detail,
        detailTab,
        aclOpen,
        aclTarget,
        aclSubjects,
        aclSim,
        simUser,
        subjects,
        editOpen,
        editTarget,
        editForm,
        saving,
        canCreate,
        canUpdate,
        canDelete,
        canAcl,
        canEnable,
        can,
        load,
        onDrop,
        addFiles,
        removePicked,
        clearPicked,
        doUpload,
        openDetail,
        openAcl,
        saveAcl,
        openEdit,
        saveEdit,
        simulate,
        toggleEnable,
        reindex,
        removeDoc,
        onPage,
        aclTagClass,
        EXT_CLASS,
        EXT_LABEL,
        fmtTime: KHUtil.fmtTime,
        fmtSize: KHUtil.fmtSize,
        fmtNum: KHUtil.fmtNum,
        statusMeta: KHUtil.statusTag,
      };
    },
    template: `
      <div>
        <!-- ============ 概览 ============ -->
        <div class="grid grid-4 mb16" v-if="overview">
          <div class="stat"><div class="stat-accent"></div>
            <div class="stat-label">知识单元总量</div>
            <div class="stat-value">{{ fmtNum(overview.totals.documents) }}</div>
            <div class="stat-foot">已入库 {{ overview.totals.readyDocuments }} · 停用 {{ overview.totals.disabledDocuments }} · 待补全 {{ overview.totals.draftDocuments }}</div>
          </div>
          <div class="stat"><div class="stat-accent green"></div>
            <div class="stat-label">知识切片（Chunk）</div>
            <div class="stat-value">{{ fmtNum(overview.totals.chunks) }}</div>
            <div class="stat-foot">词表规模 {{ fmtNum(overview.totals.terms) }} 个词项 · BM25 倒排就绪</div>
          </div>
          <div class="stat"><div class="stat-accent purple"></div>
            <div class="stat-label">权限实体配置数</div>
            <div class="stat-value">{{ fmtNum(overview.totals.aclEntries) }}</div>
            <div class="stat-foot">全局 / 部门 / 角色 / 个人 四维混合授权</div>
          </div>
          <div class="stat"><div class="stat-accent teal"></div>
            <div class="stat-label">向量化引擎</div>
            <div class="stat-value" style="font-size:19px">{{ overview.embedProvider === 'local' ? '本地哈希嵌入' : '远端 Embedding' }}</div>
            <div class="stat-foot">维度 {{ overview.retriever.avgdl ? overview.retriever.avgdl : '—' }} 平均长度 · 支持在线切换</div>
          </div>
        </div>

        <!-- ============ 台账 ============ -->
        <div class="card">
          <div class="card-head">
            <div>
              <div class="card-title"><span class="dot"></span>知识单元台账</div>
              <div class="card-sub">编号 / 标题 / 格式 / 分类 / 权限标签 / 切片数 / 更新时间 / 启用状态</div>
            </div>
            <div class="flex" style="gap:8px">
              <div class="btn-group">
                <button class="btn btn-sm" :class="{ 'btn-primary': viewMode === 'card' }" @click="viewMode = 'card'">卡片</button>
                <button class="btn btn-sm" :class="{ 'btn-primary': viewMode === 'table' }" @click="viewMode = 'table'">列表</button>
              </div>
              <button class="btn btn-sm" @click="load">刷新</button>
              <button class="btn btn-sm btn-primary" v-if="canCreate" @click="uploadOpen = true">⬆ 导入文档</button>
            </div>
          </div>

          <div class="card-body">
            <div class="row mb12" style="gap:9px">
              <input class="input" style="width:230px" v-model="query.keyword" placeholder="搜索标题 / 编号 / 文件名" @keyup.enter="query.page=1;load()" />
              <select class="select" style="width:150px" v-model="query.category" @change="query.page=1;load()">
                <option value="">全部分类</option>
                <option v-for="c in categories" :key="c.name" :value="c.name">{{ c.name }}（{{ c.count }}）</option>
              </select>
              <select class="select" style="width:140px" v-model="query.status" @change="query.page=1;load()">
                <option value="">全部状态</option>
                <option value="ready">已入库</option>
                <option value="disabled">已停用</option>
                <option value="draft">待补全</option>
                <option value="failed">失败</option>
              </select>
              <select class="select" style="width:160px" v-model="query.aclType" @change="query.page=1;load()">
                <option value="">全部权限类型</option>
                <option value="global">全局公开</option>
                <option value="department">部门共享</option>
                <option value="role">角色可见</option>
                <option value="user">个人专属</option>
              </select>
              <select class="select" style="width:140px" v-model="query.sort" @change="query.page=1;load()">
                <option value="updated">按更新时间</option>
                <option value="created">按创建时间</option>
                <option value="chunks">按切片数量</option>
                <option value="title">按标题</option>
              </select>
              <div class="spacer"></div>
              <button class="btn btn-sm" @click="query.keyword='';query.category='';query.status='';query.aclType='';query.page=1;load()">重置</button>
            </div>

            <!-- 卡片视图 -->
            <div v-if="viewMode === 'card'">
              <div class="ku-grid" v-if="list.items.length">
                <div class="ku-card" v-for="d in list.items" :key="d.id">
                  <div class="ku-head">
                    <div class="ku-ico" :class="EXT_CLASS[d.ext] || 'txt'">{{ EXT_LABEL[d.ext] || 'DOC' }}</div>
                    <div style="flex:1;min-width:0">
                      <div class="ku-title">{{ d.title }}</div>
                      <div class="ku-code">{{ d.code }} · {{ d.filename }}</div>
                    </div>
                    <span class="tag" :class="statusMeta(d.status)[0]">{{ statusMeta(d.status)[1] }}</span>
                  </div>
                  <div class="ku-tags">
                    <span class="tag tag-outline">{{ d.category || '未分类' }}</span>
                    <span v-for="t in d.aclTags" :key="t" class="tag" :class="aclTagClass(t)">{{ t }}</span>
                  </div>
                  <div class="ku-foot">
                    <span>{{ d.chunk_count }} 切片 · {{ fmtSize(d.size) }} · {{ fmtTime(d.updated_at) }}</span>
                  </div>
                  <div class="ku-actions mt8">
                    <button class="btn btn-xs" @click="openDetail(d)">详情</button>
                    <button class="btn btn-xs" v-if="canUpdate" @click="openEdit(d)">编辑</button>
                    <button class="btn btn-xs" v-if="canAcl" @click="openAcl(d)">数据权限</button>
                    <button class="btn btn-xs" v-if="canEnable" @click="toggleEnable(d)">{{ d.status === 'ready' ? '停用' : '启用' }}</button>
                    <button class="btn btn-xs" v-if="can('knowledge:doc:reindex')" @click="reindex(d)">重建索引</button>
                    <button class="btn btn-xs btn-danger" v-if="canDelete" @click="removeDoc(d)">删除</button>
                  </div>
                </div>
              </div>
              <kh-empty v-else text="暂无知识单元，点击右上角「导入文档」开始构建知识库" ico="📚" />
            </div>

            <!-- 列表视图 -->
            <div v-else class="table-wrap">
              <table class="tb">
                <thead>
                  <tr>
                    <th>编号</th><th>标题</th><th>格式</th><th>所属分类</th><th>权限标签</th>
                    <th>切片</th><th>状态</th><th>更新时间</th><th class="ops-col">操作</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="d in list.items" :key="d.id">
                    <td class="mono small nowrap">{{ d.code }}</td>
                    <td>
                      <div style="font-weight:600">{{ d.title }}</div>
                      <div class="small muted">{{ d.filename }}</div>
                    </td>
                    <td><span class="tag tag-outline">{{ (d.ext || '').replace('.','').toUpperCase() }}</span></td>
                    <td><span class="tag tag-gray">{{ d.category || '未分类' }}</span></td>
                    <td>
                      <div class="flex" style="gap:4px;flex-wrap:wrap">
                        <span v-for="t in d.aclTags.slice(0,2)" :key="t" class="tag" :class="aclTagClass(t)">{{ t }}</span>
                        <span v-if="d.aclTags.length > 2" class="tag tag-gray">+{{ d.aclTags.length - 2 }}</span>
                      </div>
                    </td>
                    <td class="mono">{{ d.chunk_count }}</td>
                    <td><span class="tag" :class="statusMeta(d.status)[0]">{{ statusMeta(d.status)[1] }}</span></td>
                    <td class="small muted nowrap">{{ fmtTime(d.updated_at) }}</td>
                    <td>
                      <div class="actions">
                        <button class="btn btn-xs" @click="openDetail(d)">详情</button>
                        <button class="btn btn-xs" v-if="canUpdate" @click="openEdit(d)">编辑</button>
                        <button class="btn btn-xs" v-if="canAcl" @click="openAcl(d)">权限</button>
                        <button class="btn btn-xs" v-if="canEnable" @click="toggleEnable(d)">{{ d.status === 'ready' ? '停用' : '启用' }}</button>
                        <button class="btn btn-xs" v-if="can('knowledge:doc:reindex')" @click="reindex(d)">重建索引</button>
                        <button class="btn btn-xs btn-danger" v-if="canDelete" @click="removeDoc(d)">删除</button>
                      </div>
                    </td>
                  </tr>
                  <tr v-if="!list.items.length"><td colspan="9"><kh-empty text="暂无知识单元" ico="📚" /></td></tr>
                </tbody>
              </table>
            </div>

            <kh-pager :total="list.total" :page="list.page" :page-size="list.pageSize" @change="onPage" />
          </div>
        </div>

        <!-- ============ 导入抽屉 ============ -->
        <kh-drawer v-model="uploadOpen" title="文档导入中心" size="wide">
          <div class="dropzone" :class="{ over: dragOver }" @click="fileInput && fileInput.click()"
               @dragover.prevent="dragOver = true" @dragleave.prevent="dragOver = false" @drop.prevent="onDrop">
            <div class="dz-ico">📥</div>
            <div class="dz-main">将文件或文件夹拖拽到此处，或点击选择文件</div>
            <div class="dz-sub">支持单篇导入与批量 / 文件夹拖拽导入（浏览器会自动展开目录）</div>
            <div class="dz-formats">
              <span class="tag tag-primary">PDF</span>
              <span class="tag tag-primary">Markdown</span>
              <span class="tag tag-primary">Word (.docx)</span>
              <span class="tag tag-primary">TXT</span>
              <span class="tag tag-gray">单文件上限 32MB</span>
            </div>
            <input type="file" multiple accept=".pdf,.md,.markdown,.docx,.txt" style="display:none" ref="fileInput"
                   @click.stop @change="(e) => { addFiles(e.target.files); e.target.value = '' }" />
            <button class="btn btn-sm mt12" @click.stop="fileInput && fileInput.click()">选择文件</button>
          </div>

          <div v-if="pickedFiles.length" class="mt12">
            <div class="flex-between">
              <div class="label">待导入文件（{{ pickedFiles.length }} 个）</div>
              <button class="btn btn-xs btn-danger" @click="clearPicked">清空</button>
            </div>
            <div class="mt8">
              <div class="job-item" v-for="(p, i) in pickedFiles" :key="i">
                <div class="job-name ellipsis">{{ p.name }} <span class="muted small">{{ fmtSize(p.size) }}</span></div>
                <button class="btn btn-xs btn-ghost" @click="removePicked(i)">移除</button>
              </div>
            </div>
          </div>

          <div class="hr"></div>
          <div class="grid grid-2">
            <div class="field">
              <div class="label">知识单元标题<span class="muted small">（单篇导入时生效，留空取文件名）</span></div>
              <input class="input" v-model="uploadForm.title" placeholder="如：差旅费用报销标准（2026 版）" />
            </div>
            <div class="field">
              <div class="label">所属分类</div>
              <input class="input" v-model="uploadForm.category" list="cat-list" placeholder="如：财务报销 / 客服售后" />
              <datalist id="cat-list">
                <option v-for="c in categories" :key="c.name" :value="c.name"></option>
              </datalist>
            </div>
          </div>
          <div class="field mt12">
            <div class="label">备注说明</div>
            <textarea class="textarea" v-model="uploadForm.description" placeholder="用途、适用范围、数据敏感级别等"></textarea>
          </div>
          <div class="mt12">
            <div class="label mb8">导入时预置数据权限（可选，默认仅导入者个人可见）</div>
            <kh-acl-picker v-model="uploadForm.aclSubjects" />
          </div>

          <div v-if="jobs.length" class="mt16">
            <div class="label mb8">解析与向量化进度</div>
            <div class="job-item" v-for="j in jobs" :key="j.jobId">
              <div class="job-name">
                <div class="ellipsis">{{ j.filename }}</div>
                <div class="small muted">{{ j.message }}</div>
              </div>
              <div class="job-bar">
                <div class="bar" :class="{ green: j.status === 'ready', red: j.status === 'failed' }"><i :style="{ width: j.progress + '%' }"></i></div>
              </div>
              <div class="job-status">
                <span class="tag" :class="statusMeta(j.status)[0]">{{ statusMeta(j.status)[1] }}</span>
              </div>
            </div>
          </div>

          <template #footer>
            <button class="btn" @click="uploadOpen = false">关闭</button>
            <button class="btn btn-primary" :disabled="uploading || !pickedFiles.length" @click="doUpload">
              {{ uploading ? '提交中…' : '开始导入并向量化' }}
            </button>
          </template>
        </kh-drawer>

        <!-- ============ 详情抽屉 ============ -->
        <kh-drawer v-model="detailOpen" :title="detail ? '知识单元详情 · ' + detail.code : '知识单元详情'" size="wide">
          <div v-if="detail">
            <div class="flex-between">
              <div style="font-size:16px;font-weight:700">{{ detail.title }}</div>
              <div class="flex" style="gap:6px;align-items:center">
                <span class="tag" :class="statusMeta(detail.status)[0]">{{ statusMeta(detail.status)[1] }}</span>
                <button class="btn btn-xs" v-if="canUpdate" @click="openEdit(detail)">编辑</button>
              </div>
            </div>
            <div class="small muted mt8">{{ detail.description || '暂无备注说明' }}</div>
            <div class="grid grid-3 mt16">
              <div class="stat" style="box-shadow:none"><div class="stat-label">切片数量</div><div class="stat-value" style="font-size:20px">{{ detail.chunk_count }}</div></div>
              <div class="stat" style="box-shadow:none"><div class="stat-label">Token 估算</div><div class="stat-value" style="font-size:20px">{{ fmtNum(detail.token_count) }}</div></div>
              <div class="stat" style="box-shadow:none"><div class="stat-label">被引用次数</div><div class="stat-value" style="font-size:20px">{{ detail.citeCount }}</div></div>
            </div>

            <div class="mt16">
              <div class="label mb8">数据权限配置</div>
              <div class="flex flex-wrap" style="gap:6px">
                <span v-for="a in detail.acl" :key="a.type + a.id" class="tag"
                      :class="a.type === 'global' ? 'tag-success' : a.type === 'department' ? 'tag-primary' : a.type === 'role' ? 'tag-purple' : 'tag-teal'">
                  {{ a.label }}：{{ a.name }}
                </span>
                <span v-if="!detail.acl.length" class="tag tag-warn">未配置任何权限实体（默认不可访问）</span>
              </div>
            </div>

            <div class="tabs mt16">
              <div class="tab" :class="{ active: detailTab === 'chunks' }" @click="detailTab = 'chunks'">切片明细 <span class="cnt">{{ detail.chunks.length }}</span></div>
              <div class="tab" :class="{ active: detailTab === 'log' }" @click="detailTab = 'log'">解析日志 <span class="cnt">{{ detail.parseLog.length }}</span></div>
            </div>

            <div v-if="detailTab === 'chunks'" class="mt12">
              <div class="card" style="box-shadow:none" v-for="c in detail.chunks" :key="c.id">
                <div class="card-body" style="padding:12px 14px">
                  <div class="flex-between">
                    <div class="small muted">
                      切片 #{{ c.seq + 1 }}
                      <span v-if="c.heading"> · {{ c.heading }}</span>
                    </div>
                    <div class="small muted mono">{{ c.char_count }} 字符 · {{ c.token_count }} tokens</div>
                  </div>
                  <div class="pre-wrap mt8" style="font-size:12.8px;color:var(--c-text-2);max-height:220px;overflow:auto">{{ c.content }}</div>
                </div>
              </div>
            </div>

            <div v-else class="mt12">
              <div class="job-item" v-for="(l, i) in detail.parseLog" :key="i">
                <div class="job-name">
                  <div>{{ l.msg }} <span class="tag tag-danger" v-if="l.error">{{ l.error }}</span></div>
                  <div class="small muted">
                    {{ fmtTime(l.at) }}
                    <span v-if="l.engine"> · 解析引擎 {{ l.engine }}</span>
                    <span v-if="l.chunks"> · {{ l.chunks }} 切片</span>
                    <span v-if="l.elapsedMs"> · 耗时 {{ l.elapsedMs }}ms</span>
                  </div>
                  <div class="small" style="color:var(--c-warn)" v-if="l.warnings && l.warnings.length">⚠️ {{ l.warnings.join('；') }}</div>
                </div>
              </div>
              <kh-empty v-if="!detail.parseLog.length" text="暂无解析日志" ico="🧾" />
            </div>
          </div>
        </kh-drawer>

        <!-- ============ 编辑知识单元弹窗（增删改查的「改」） ============ -->
        <kh-modal v-model="editOpen" :title="editTarget ? '编辑知识单元 · ' + editTarget.code : '编辑知识单元'">
          <div v-if="editTarget">
            <div class="field">
              <div class="label">知识单元标题 <span style="color:var(--c-danger)">*</span></div>
              <input class="input" v-model="editForm.title" placeholder="请输入标题" />
            </div>
            <div class="field">
              <div class="label">所属分类</div>
              <input class="input" v-model="editForm.category" list="cat-list" placeholder="如：财务报销 / 客服售后" />
            </div>
            <div class="field">
              <div class="label">备注说明</div>
              <textarea class="textarea" v-model="editForm.description" rows="3"
                        placeholder="选填，便于团队理解该知识单元的用途与适用范围"></textarea>
            </div>
            <div class="small muted">
              ℹ️ 此处仅修改元数据（标题 / 分类 / 备注）。切片内容与四维数据权限请分别通过「详情」与「数据权限」处理。
            </div>
          </div>
          <template #footer>
            <button class="btn" @click="editOpen = false">取消</button>
            <button class="btn btn-primary" :disabled="saving || !editForm.title.trim()" @click="saveEdit">
              {{ saving ? '保存中…' : '保存修改' }}
            </button>
          </template>
        </kh-modal>

        <!-- ============ 权限配置弹窗 ============ -->
        <kh-modal v-model="aclOpen" :title="aclTarget ? '四维数据权限配置 · ' + aclTarget.title : '四维数据权限配置'" size="wide">
          <kh-acl-picker v-model="aclSubjects" />
          <div class="hr"></div>
          <div class="label mb8">权限试算（验证 OR 充分条件判定规则）</div>
          <div class="inline-field">
            <select class="select" style="width:280px" v-model="simUser">
              <option value="">选择一个用户进行试算</option>
              <option v-for="u in subjects.users" :key="u.id" :value="u.id">{{ u.label }}</option>
            </select>
            <button class="btn btn-sm" @click="simulate">试算</button>
          </div>
          <div v-if="aclSim" class="mt12">
            <div class="notice-bubble" :class="{ danger: !aclSim.verdict.allowed }" :style="aclSim.verdict.allowed ? 'border-color:#b7e4c7;background:#e8f8ef;color:#0b7c3d' : ''">
              <div class="nt-title">{{ aclSim.verdict.allowed ? '✅ 允许访问' : '🚫 拒绝访问' }}</div>
              <div>试算用户：<b>{{ aclSim.ctx.displayName }}</b>
                （部门 {{ aclSim.ctx.departmentName || '未分配' }} · 部门链 {{ (aclSim.ctx.departmentChain || []).join(' → ') || '—' }}）
              </div>
              <div class="mt8">判定依据：{{ aclSim.verdict.reasons.join('；') || '未命中任何已配置权限实体，按默认拒绝策略处理' }}</div>
            </div>
          </div>
          <template #footer>
            <button class="btn" @click="aclOpen = false">取消</button>
            <button class="btn btn-primary" @click="saveAcl">保存并即时生效</button>
          </template>
        </kh-modal>
      </div>`,
  };
})();
