/* ============================================================
   知识沉淀与运营管理页
   FAQ 挖掘与审核发布 · 已发布 FAQ 与缓存控制 · 知识缺口清单
   ============================================================ */
(function () {
  "use strict";
  const { ref, reactive, computed, onMounted } = Vue;

  window.KHViews = window.KHViews || {};

  window.KHViews.sedimentation = {
    name: "SedimentationView",
    setup() {
      const tab = ref("candidates");

      // ---------------------------------------------------- FAQ 候选
      const candidates = ref([]);
      const candStats = ref({});
      const candStatus = ref("pending");
      const mineForm = reactive({ windowDays: 7, minFreq: 5, threshold: 0.42 });
      const mining = ref(false);
      const editing = reactive({});
      const selected = ref([]);
      const reviewOpen = ref(false);
      const reviewTarget = ref(null);
      const reviewForm = reactive({
        question: "",
        answer: "",
        category: "",
        docIds: [],
      });

      const loadCandidates = async () => {
        try {
          const r = await API.get("/faq/candidates", {
            status: candStatus.value || undefined,
          });
          candidates.value = r.items;
          candStats.value = r.stats;
          r.items.forEach((c) => {
            if (editing[c.id] === undefined)
              editing[c.id] = { question: c.question, answer: c.answer || "" };
          });
        } catch (e) {
          store.err(e.message);
        }
      };

      const doMine = async () => {
        mining.value = true;
        try {
          const r = await API.post("/faq/mine", mineForm);
          store.ok(
            `挖掘完成：扫描 ${r.scanned} 条日志，形成 ${r.clusters} 个问题簇，新增 ${r.created} 个候选 FAQ`,
          );
          candStatus.value = "pending";
          await loadCandidates();
        } catch (e) {
          store.err(e.message);
        } finally {
          mining.value = false;
        }
      };

      const saveCandidate = async (c) => {
        try {
          await API.put("/faq/candidates/" + c.id, {
            question: editing[c.id].question,
            answer: editing[c.id].answer,
            status: "approved",
          });
          store.ok("候选 FAQ 已采纳并保存修改");
          await loadCandidates();
        } catch (e) {
          store.err(e.message);
        }
      };

      const openPublish = (c) => {
        reviewTarget.value = c;
        reviewForm.question = editing[c.id]
          ? editing[c.id].question
          : c.question;
        reviewForm.answer = editing[c.id] ? editing[c.id].answer : c.answer;
        reviewForm.category =
          (c.relatedDocTitles &&
            c.relatedDocTitles[0] &&
            c.relatedDocTitles[0].category) ||
          "";
        reviewForm.docIds = c.relatedDocs || [];
        reviewOpen.value = true;
      };

      const confirmPublish = async () => {
        try {
          const r = await API.post(
            "/faq/candidates/" + reviewTarget.value.id + "/publish",
            {
              question: reviewForm.question,
              answer: reviewForm.answer,
              category: reviewForm.category,
              docIds: reviewForm.docIds,
            },
          );
          store.ok(
            "FAQ 已发布上线并写入快速应答缓存，后续同类提问将毫秒级命中（当前缓存条目 " +
              r.cacheEntries +
              "）",
          );
          reviewOpen.value = false;
          await Promise.all([loadCandidates(), loadFaqs(), loadCache()]);
        } catch (e) {
          store.err(e.message);
        }
      };

      const reject = async (c) => {
        if (!confirm("确认驳回该候选 FAQ？")) return;
        try {
          await API.post("/faq/candidates/" + c.id + "/reject", {
            reviewNote: "人工驳回：问题代表性不足或暂不沉淀",
          });
          store.ok("已驳回");
          await loadCandidates();
        } catch (e) {
          store.err(e.message);
        }
      };

      const toggleSelect = (c) => {
        const i = selected.value.indexOf(c.id);
        if (i >= 0) selected.value.splice(i, 1);
        else selected.value.push(c.id);
      };

      const mergeSelected = async () => {
        if (selected.value.length < 2)
          return store.warn("请至少勾选两个候选 FAQ 进行合并");
        try {
          await API.post("/faq/candidates/merge", { ids: selected.value });
          store.ok("候选已合并，频次与样本已归并至代表项");
          selected.value = [];
          await loadCandidates();
        } catch (e) {
          store.err(e.message);
        }
      };

      // ---------------------------------------------------- 已发布 FAQ
      const faqs = ref([]);
      const faqKeyword = ref("");
      const cache = ref(null);
      const probe = reactive({ question: "", result: null, elapsed: 0 });

      const loadFaqs = async () => {
        try {
          faqs.value = (
            await API.get("/faq/faqs", { keyword: faqKeyword.value })
          ).items;
        } catch (e) {
          store.err(e.message);
        }
      };
      const loadCache = async () => {
        try {
          cache.value = await API.get("/faq/cache");
        } catch {}
      };
      const toggleFaq = async (f) => {
        try {
          const r = await API.post("/faq/faqs/" + f.id + "/toggle", {
            enabled: !f.enabled,
          });
          store.ok(
            f.enabled ? "FAQ 已停用，缓存条目已移除" : "FAQ 已启用并写入缓存",
          );
          await Promise.all([loadFaqs(), loadCache()]);
        } catch (e) {
          store.err(e.message);
        }
      };
      const removeFaq = async (f) => {
        if (!confirm("确认删除该已发布 FAQ？")) return;
        try {
          await API.del("/faq/faqs/" + f.id);
          store.ok("已删除");
          await Promise.all([loadFaqs(), loadCache()]);
        } catch (e) {
          store.err(e.message);
        }
      };
      const doProbe = async () => {
        if (!probe.question.trim()) return store.warn("请输入待探测的问题");
        try {
          const t0 = performance.now();
          const r = await API.post("/faq/cache/probe", {
            question: probe.question,
          });
          probe.elapsed = Math.round(performance.now() - t0);
          probe.result = r;
        } catch (e) {
          store.err(e.message);
        }
      };

      // ---------------------------------------------------- 知识缺口
      const gaps = ref([]);
      const gapStats = ref({});
      const demands = ref([]);
      const gapQuery = reactive({ status: "", keyword: "", order: "freq" });
      const taskOpen = ref(false);
      const taskTarget = ref(null);
      const taskForm = reactive({
        title: "",
        category: "",
        description: "",
        content: "",
        aclSubjects: [],
      });

      const loadGaps = async () => {
        try {
          const r = await API.get("/gaps", {
            status: gapQuery.status,
            keyword: gapQuery.keyword,
            order: gapQuery.order,
          });
          gaps.value = r.items;
          gapStats.value = r.stats;
          demands.value = r.demands;
        } catch (e) {
          store.err(e.message);
        }
      };

      const openTask = (g) => {
        taskTarget.value = g;
        taskForm.title = "【知识补全】" + g.question.slice(0, 30);
        taskForm.category = g.suggested_category || "综合业务";
        taskForm.description = `由知识缺口一键转建：原始提问「${g.question}」，累计提问 ${g.freq} 次，最高相关性 ${g.max_score}。`;
        taskForm.content = "";
        taskForm.aclSubjects = [];
        taskOpen.value = true;
      };

      const createTask = async () => {
        try {
          const r = await API.post(
            "/gaps/" + taskTarget.value.id + "/task",
            taskForm,
          );
          store.ok(
            r.mode === "with-content"
              ? "知识补全任务已创建并完成导入，缺口状态已闭环为 resolved"
              : "知识补充任务已创建，可在知识维护中心继续补全正文",
          );
          taskOpen.value = false;
          await loadGaps();
        } catch (e) {
          store.err(e.message);
        }
      };

      const ignoreGap = async (g) => {
        try {
          await API.put("/gaps/" + g.id, { status: "ignored" });
          store.ok("已标记为忽略");
          await loadGaps();
        } catch (e) {
          store.err(e.message);
        }
      };

      onMounted(async () => {
        await Promise.all([
          loadCandidates(),
          loadFaqs(),
          loadCache(),
          loadGaps(),
        ]);
      });

      const candStatusTag = (s) =>
        ({
          pending: ["tag-warn", "待审核"],
          approved: ["tag-primary", "已采纳"],
          published: ["tag-success", "已发布"],
          rejected: ["tag-gray", "已驳回"],
        })[s] || ["tag-gray", s];

      return {
        tab,
        candidates,
        candStats,
        candStatus,
        mineForm,
        mining,
        editing,
        selected,
        reviewOpen,
        reviewTarget,
        reviewForm,
        faqs,
        faqKeyword,
        cache,
        probe,
        gaps,
        gapStats,
        demands,
        gapQuery,
        taskOpen,
        taskTarget,
        taskForm,
        doMine,
        saveCandidate,
        openPublish,
        confirmPublish,
        reject,
        toggleSelect,
        mergeSelected,
        loadFaqs,
        loadCache,
        toggleFaq,
        removeFaq,
        doProbe,
        loadGaps,
        openTask,
        createTask,
        ignoreGap,
        candStatusTag,
        loadCandidates,
        fmtTime: KHUtil.fmtTime,
        fromNow: KHUtil.fromNow,
        fmtPct: KHUtil.fmtPct,
        fmtNum: KHUtil.fmtNum,
      };
    },
    template: `
      <div>
        <div class="tabs mb16">
          <div class="tab" :class="{ active: tab === 'candidates' }" @click="tab = 'candidates'">
            FAQ 挖掘与审核发布区 <span class="cnt">{{ candStats.pending || 0 }}</span>
          </div>
          <div class="tab" :class="{ active: tab === 'published' }" @click="tab = 'published'; loadFaqs(); loadCache()">
            已发布 FAQ 知识库区 <span class="cnt">{{ cache ? cache.enabled : 0 }}</span>
          </div>
          <div class="tab" :class="{ active: tab === 'gaps' }" @click="tab = 'gaps'; loadGaps()">
            知识缺口清单区 <span class="cnt">{{ gapStats.open || 0 }}</span>
          </div>
        </div>

        <!-- ================================================== FAQ 候选 -->
        <template v-if="tab === 'candidates'">
          <div class="card">
            <div class="card-head">
              <div>
                <div class="card-title"><span class="dot"></span>沉淀挖掘引擎</div>
                <div class="card-sub">对历史提问日志执行语义去重与频次聚合，达到阈值的簇自动生成候选 FAQ</div>
              </div>
              <div class="flex" style="gap:8px">
                <div class="inline-field">
                  <span class="label">窗口</span>
                  <select class="select" style="width:88px" v-model.number="mineForm.windowDays">
                    <option :value="3">3 天</option><option :value="7">7 天</option>
                    <option :value="14">14 天</option><option :value="30">30 天</option>
                  </select>
                </div>
                <div class="inline-field">
                  <span class="label">最小频次</span>
                  <input class="input" style="width:70px" type="number" v-model.number="mineForm.minFreq" />
                </div>
                <div class="inline-field">
                  <span class="label">聚类阈值</span>
                  <input class="input" style="width:80px" type="number" step="0.02" v-model.number="mineForm.threshold" />
                </div>
                <button class="btn btn-sm btn-primary" v-if="store.can('faq:mine')" :disabled="mining" @click="doMine">
                  {{ mining ? '挖掘中…' : '▶ 触发挖掘' }}
                </button>
              </div>
            </div>
            <div class="card-body">
              <div class="grid grid-4 mb16">
                <div class="stat" style="box-shadow:none"><div class="stat-label">待审核候选</div><div class="stat-value">{{ candStats.pending || 0 }}</div></div>
                <div class="stat" style="box-shadow:none"><div class="stat-label">已采纳</div><div class="stat-value">{{ candStats.approved || 0 }}</div></div>
                <div class="stat" style="box-shadow:none"><div class="stat-label">已发布上线</div><div class="stat-value">{{ candStats.published || 0 }}</div></div>
                <div class="stat" style="box-shadow:none"><div class="stat-label">累计聚合提问次数</div><div class="stat-value">{{ candStats.totalFreq || 0 }}</div></div>
              </div>

              <div class="flex-between mb12">
                <div class="flex" style="gap:8px">
                  <select class="select" style="width:150px" v-model="candStatus" @change="loadCandidates">
                    <option value="pending">待审核</option>
                    <option value="approved">已采纳</option>
                    <option value="published">已发布</option>
                    <option value="rejected">已驳回</option>
                    <option value="">全部</option>
                  </select>
                  <button class="btn btn-sm" @click="loadCandidates">刷新</button>
                </div>
                <button class="btn btn-sm" :disabled="selected.length < 2" @click="mergeSelected">
                  合并所选（{{ selected.length }}）
                </button>
              </div>

              <div v-if="candidates.length">
                <div class="faq-card" v-for="c in candidates" :key="c.id">
                  <div class="faq-q">
                    <input type="checkbox" v-if="c.status === 'pending'" :checked="selected.includes(c.id)"
                           @change="toggleSelect(c)" style="margin-top:5px;accent-color:var(--c-primary)" />
                    <div style="flex:1">
                      <div class="flex-between">
                        <div style="font-weight:700;font-size:14px">
                          {{ editing[c.id] ? editing[c.id].question : c.question }}
                        </div>
                        <div class="flex" style="gap:6px">
                          <span class="faq-freq">聚合 {{ c.freq }} 次</span>
                          <span class="tag tag-outline">置信度 {{ fmtPct(c.confidence) }}</span>
                          <span class="tag" :class="candStatusTag(c.status)[0]">{{ candStatusTag(c.status)[1] }}</span>
                        </div>
                      </div>
                      <div class="small muted mt8">
                        聚类问题簇（{{ c.sampleQuestions.length }} 条样本）· 关联知识单元：
                        <span v-for="(d, i) in c.relatedDocTitles" :key="d.id">
                          《{{ d.title }}》{{ i < c.relatedDocTitles.length - 1 ? '、' : '' }}
                        </span>
                        <span v-if="!c.relatedDocTitles.length">未关联（可能来自 FAQ 缓存命中）</span>
                      </div>
                      <div class="faq-samples">
                        <span class="faq-sample" v-for="(s, i) in c.sampleQuestions" :key="i">{{ s }}</span>
                      </div>
                    </div>
                  </div>

                  <div class="faq-ans">
                    <div class="small muted mb8">参考答案（可在线修正后发布）</div>
                    <textarea class="textarea" style="min-height:120px;font-size:12.8px"
                              v-model="editing[c.id].answer" v-if="c.status === 'pending' || c.status === 'approved'"></textarea>
                    <kh-md v-else :content="c.answer" />
                  </div>

                  <div class="flex mt12" style="gap:8px" v-if="c.status === 'pending' || c.status === 'approved'">
                    <button class="btn btn-sm" v-if="store.can('faq:candidate:review')" @click="saveCandidate(c)">采纳并保存</button>
                    <button class="btn btn-sm btn-primary" v-if="store.can('faq:publish')" @click="openPublish(c)">发布上线</button>
                    <button class="btn btn-sm btn-danger" v-if="store.can('faq:candidate:review')" @click="reject(c)">驳回</button>
                    <span class="spacer"></span>
                    <span class="small muted">首次生成：{{ fmtTime(c.created_at) }}</span>
                  </div>
                  <div class="flex mt8" v-else>
                    <span class="small muted">
                      {{ c.status === 'published' ? '✅ 已发布上线，已注入快速应答缓存' : '已驳回' }}
                      · {{ fmtTime(c.updated_at) }}
                    </span>
                  </div>
                </div>
              </div>
              <kh-empty v-else text="暂无可展示的候选 FAQ，可调整参数后重新触发挖掘" ico="🗂" />
            </div>
          </div>

          <div class="card">
            <div class="card-head"><div class="card-title"><span class="dot"></span>沉淀与缓存规则</div></div>
            <div class="card-body">
              <div class="col small" style="gap:6px">
                <div>1️⃣ 系统对历史提问日志执行<b>语义去重与频次聚合</b>，同一语义簇频次达到阈值自动生成推荐 FAQ；</div>
                <div>2️⃣ 知识管理员<b>审核并在线修正</b>标准问答后点击发布；</div>
                <div>3️⃣ 发布后打标上线并<b>同步写入内存缓存</b>，新问答优先匹配缓存；</div>
                <div>4️⃣ 命中缓存时<b>毫秒级直接返回标准答案</b>，跳过向量检索与大模型生成，显著降低 Token 开销；</div>
                <div>5️⃣ 未被作答的提问进入知识缺口池，闭环驱动文档补充。</div>
              </div>
            </div>
          </div>
        </template>

        <!-- ================================================== 已发布 FAQ -->
        <template v-if="tab === 'published'">
          <div class="grid grid-4 mb16" v-if="cache">
            <div class="stat"><div class="stat-accent green"></div>
              <div class="stat-label">已发布 FAQ</div>
              <div class="stat-value">{{ cache.published }}</div>
              <div class="stat-foot">启用中 {{ cache.enabled }} · 缓存条目 {{ cache.cachedEntries }}</div>
            </div>
            <div class="stat"><div class="stat-accent teal"></div>
              <div class="stat-label">缓存累计命中</div>
              <div class="stat-value">{{ cache.totalHits }}</div>
              <div class="stat-foot">每次命中节省一次完整的检索 + 模型调用</div>
            </div>
            <div class="stat"><div class="stat-accent"></div>
              <div class="stat-label">缓存版本</div>
              <div class="stat-value">v{{ cache.version }}</div>
              <div class="stat-foot">FAQ 变更后缓存即时重建</div>
            </div>
            <div class="stat"><div class="stat-accent orange"></div>
              <div class="stat-label">语义命中阈值</div>
              <div class="stat-value">{{ cache.threshold.cacheHitScore }}</div>
              <div class="stat-foot">归一化精确匹配 + 语义近邻双重命中策略</div>
            </div>
          </div>

          <div class="card">
            <div class="card-head">
              <div class="card-title"><span class="dot"></span>已发布 FAQ 知识库</div>
              <div class="flex" style="gap:8px">
                <input class="input" style="width:230px" v-model="faqKeyword" placeholder="快速检索问题或答案" @keyup.enter="loadFaqs" />
                <button class="btn btn-sm" @click="loadFaqs">检索</button>
              </div>
            </div>
            <div class="card-body" style="padding:0">
              <div class="table-wrap">
                <table class="tb">
                  <thead>
                    <tr><th style="width:34%">标准问题</th><th>标准应答</th><th>命中次数</th><th>状态</th><th>发布时间</th><th style="width:170px">操作</th></tr>
                  </thead>
                  <tbody>
                    <tr v-for="f in faqs" :key="f.id">
                      <td style="font-weight:600">{{ f.question }}</td>
                      <td><div class="small muted" style="max-height:64px;overflow:hidden">{{ f.answer }}</div></td>
                      <td><span class="tag tag-teal">{{ f.hit_count }}</span></td>
                      <td><span class="tag" :class="f.enabled ? 'tag-success' : 'tag-gray'">{{ f.enabled ? '缓存生效中' : '已停用' }}</span></td>
                      <td class="small muted nowrap">{{ fmtTime(f.published_at) }}</td>
                      <td>
                        <div class="actions">
                          <button class="btn btn-xs" v-if="store.can('faq:manage')" @click="toggleFaq(f)">{{ f.enabled ? '停用' : '启用' }}</button>
                          <button class="btn btn-xs btn-danger" v-if="store.can('faq:manage')" @click="removeFaq(f)">删除</button>
                        </div>
                      </td>
                    </tr>
                    <tr v-if="!faqs.length"><td colspan="6"><kh-empty text="暂无已发布 FAQ" ico="⚡" /></td></tr>
                  </tbody>
                </table>
              </div>
            </div>
          </div>

          <div class="card">
            <div class="card-head"><div class="card-title"><span class="dot"></span>缓存命中探测</div></div>
            <div class="card-body">
              <div class="small muted mb12">输入一个问题，直接探测 FAQ 缓存是否命中（此探测不消耗 Token、不写日志）</div>
              <div class="inline-field">
                <input class="input" style="max-width:460px" v-model="probe.question"
                       placeholder="例如：生鲜食品破损怎么申请退款？" @keyup.enter="doProbe" />
                <button class="btn btn-primary" @click="doProbe">探测命中</button>
              </div>
              <div v-if="probe.result" class="mt12">
                <div class="notice-bubble" :class="{ danger: !probe.result.hit }"
                     :style="probe.result.hit ? 'border-color:#b7e4c7;background:#e8f8ef;color:#0b7c3d' : ''">
                  <div class="nt-title">{{ probe.result.hit ? '⚡ 缓存命中' : '未命中缓存' }}</div>
                  <div>
                    匹配方式：<b>{{ probe.result.mode === 'exact' ? '归一化精确匹配' : (probe.result.mode === 'semantic' ? '语义近邻匹配' : '—') }}</b>
                    · 相似度 <b>{{ probe.result.score }}</b>
                    · 探测耗时 <b>{{ probe.elapsed }}ms</b>
                  </div>
                  <div class="mt8" v-if="probe.result.hit">
                    <div>标准问题：<b>{{ probe.result.entry.question }}</b></div>
                    <div class="mt8 pre-wrap">{{ probe.result.entry.answer }}</div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </template>

        <!-- ================================================== 知识缺口 -->
        <template v-if="tab === 'gaps'">
          <div class="grid grid-4 mb16">
            <div class="stat"><div class="stat-accent red"></div>
              <div class="stat-label">待处理缺口</div><div class="stat-value">{{ gapStats.open || 0 }}</div>
              <div class="stat-foot">未命中或置信度低于阈值的问题</div>
            </div>
            <div class="stat"><div class="stat-accent orange"></div>
              <div class="stat-label">已转建补全任务</div><div class="stat-value">{{ gapStats.tasked || 0 }}</div></div>
            <div class="stat"><div class="stat-accent green"></div>
              <div class="stat-label">已闭环</div><div class="stat-value">{{ gapStats.resolved || 0 }}</div></div>
            <div class="stat"><div class="stat-accent"></div>
              <div class="stat-label">累计缺口提问次数</div><div class="stat-value">{{ gapStats.totalFreq || 0 }}</div></div>
          </div>

          <div class="grid grid-2 mb16">
            <div class="card">
              <div class="card-head"><div class="card-title"><span class="dot"></span>知识建设需求汇总</div>
                <div class="sub small muted">按建议分类聚合</div>
              </div>
              <div class="card-body">
                <div v-for="d in demands" :key="d.category" class="rank-row">
                  <div class="rank-no">{{ d.category.slice(0,1) }}</div>
                  <div class="rank-body">
                    <div class="flex-between">
                      <b>{{ d.category }}</b>
                      <span class="small muted">{{ d.items }} 个缺口 · 累计 {{ d.totalFreq }} 次提问</span>
                    </div>
                    <div class="hot-bar"><i :style="{ width: Math.min(100, d.totalFreq * 4) + '%' }"></i></div>
                  </div>
                </div>
                <kh-empty v-if="!demands.length" text="暂无建设需求" ico="📈" />
              </div>
            </div>

            <div class="card">
              <div class="card-head"><div class="card-title"><span class="dot"></span>缺口闭环机制</div></div>
              <div class="card-body small col" style="gap:7px">
                <div>🔍 检索相似度低于置信度阈值（<b>绝对相关性 &lt; 0.30</b>）或未命中任何切片的问题自动入池；</div>
                <div>🔁 同一语义问题按「归一化文本 + 部门」聚合，频次自增，形成知识建设需求；</div>
                <div>🧭 系统依据关键词自动推荐「建议创建分类」，辅助知识管理员定位归属；</div>
                <div>🛠 管理员可一键转建为知识补充任务，支持直接粘贴正文完成导入并闭环；</div>
                <div>⚖️ 因<b>数据权限拦截</b>导致的未作答不计入知识缺口 —— 属授权问题而非知识缺失。</div>
              </div>
            </div>
          </div>

          <div class="card">
            <div class="card-head">
              <div class="card-title"><span class="dot"></span>知识缺口诊断清单</div>
              <div class="flex" style="gap:8px">
                <select class="select" style="width:130px" v-model="gapQuery.status" @change="loadGaps">
                  <option value="">全部状态</option><option value="open">待处理</option>
                  <option value="tasked">已转建</option><option value="resolved">已闭环</option><option value="ignored">已忽略</option>
                </select>
                <select class="select" style="width:130px" v-model="gapQuery.order" @change="loadGaps">
                  <option value="freq">按频次排序</option><option value="recent">按最近出现</option>
                </select>
                <input class="input" style="width:170px" v-model="gapQuery.keyword" placeholder="搜索提问 / 分类" @keyup.enter="loadGaps" />
                <button class="btn btn-sm" @click="loadGaps">刷新</button>
              </div>
            </div>
            <div class="card-body" style="padding:0">
              <div class="table-wrap">
                <table class="tb">
                  <thead>
                    <tr>
                      <th style="width:32%">未命中提问</th><th>提问部门</th><th>出现频次</th>
                      <th>最高相关性</th><th>建议创建分类</th><th>状态</th><th>最近出现</th><th style="width:180px">操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr v-for="g in gaps" :key="g.id">
                      <td>
                        <div style="font-weight:600">{{ g.question }}</div>
                        <div class="small muted" v-if="g.task_doc_title">已转建知识单元：《{{ g.task_doc_title }}》</div>
                      </td>
                      <td><span class="tag tag-gray">{{ g.department_name || '未指定' }}</span></td>
                      <td><span class="tag" :class="g.severity === 'high' ? 'tag-danger' : (g.severity === 'medium' ? 'tag-warn' : 'tag-gray')">{{ g.freq }} 次</span></td>
                      <td class="mono small">{{ g.max_score }}</td>
                      <td><span class="tag tag-primary">{{ g.suggested_category }}</span></td>
                      <td><span class="tag" :class="g.status === 'resolved' ? 'tag-success' : (g.status === 'tasked' ? 'tag-primary' : (g.status === 'ignored' ? 'tag-gray' : 'tag-warn'))">
                        {{ { open: '待处理', tasked: '已转建', resolved: '已闭环', ignored: '已忽略' }[g.status] }}</span></td>
                      <td class="small muted nowrap">{{ fmtTime(g.updated_at) }}</td>
                      <td>
                        <div class="actions">
                          <button class="btn btn-xs btn-primary" v-if="g.status !== 'resolved' && store.can('gap:task')" @click="openTask(g)">一键转建</button>
                          <button class="btn btn-xs" v-if="g.status === 'open' && store.can('gap:list')" @click="ignoreGap(g)">忽略</button>
                        </div>
                      </td>
                    </tr>
                    <tr v-if="!gaps.length"><td colspan="8"><kh-empty text="暂无知识缺口，知识库覆盖良好" ico="✅" /></td></tr>
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        </template>

        <!-- ============ 发布确认 ============ -->
        <kh-modal v-model="reviewOpen" title="审核并发布 FAQ 上线" size="wide">
          <div class="field mb12">
            <div class="label">标准问题</div>
            <input class="input" v-model="reviewForm.question" />
          </div>
          <div class="field mb12">
            <div class="label">标准应答（可润色）</div>
            <textarea class="textarea" style="min-height:200px" v-model="reviewForm.answer"></textarea>
          </div>
          <div class="grid grid-2">
            <div class="field">
              <div class="label">FAQ 分类</div>
              <input class="input" v-model="reviewForm.category" placeholder="如：客服售后" />
            </div>
            <div class="field">
              <div class="label">关联知识单元</div>
              <div class="small muted" style="padding-top:8px">
                <span v-for="(d, i) in reviewTarget && reviewTarget.relatedDocTitles || []" :key="d.id">《{{ d.title }}》{{ i < reviewTarget.relatedDocTitles.length - 1 ? '、' : '' }}</span>
                <span v-if="!reviewTarget || !reviewTarget.relatedDocTitles.length">—</span>
              </div>
            </div>
          </div>
          <div class="notice-bubble mt16" style="border-color:#b7e4c7;background:#e8f8ef;color:#0b7c3d">
            <div class="nt-title">⚡ 发布后效果</div>
            <div>该 FAQ 将立即写入内存快速应答缓存；后续相同或语义相近的提问将<b>毫秒级返回标准答案</b>，跳过向量检索与大模型生成，同时计入「FAQ 缓存直接命中率」指标。</div>
          </div>
          <template #footer>
            <button class="btn" @click="reviewOpen = false">取消</button>
            <button class="btn btn-primary" @click="confirmPublish">确认发布上线</button>
          </template>
        </kh-modal>

        <!-- ============ 缺口转建 ============ -->
        <kh-modal v-model="taskOpen" title="知识缺口一键转建知识补充任务" size="wide">
          <div v-if="taskTarget" class="notice-bubble mb16">
            <div class="nt-title">📌 缺口诊断</div>
            <div>原始提问：<b>{{ taskTarget.question }}</b></div>
            <div>出现频次：{{ taskTarget.freq }} 次 · 最高相关性：{{ taskTarget.max_score }} · 建议分类：{{ taskTarget.suggested_category }}</div>
          </div>
          <div class="grid grid-2">
            <div class="field"><div class="label">知识单元标题</div><input class="input" v-model="taskForm.title" /></div>
            <div class="field"><div class="label">所属分类</div><input class="input" v-model="taskForm.category" /></div>
          </div>
          <div class="field mt12"><div class="label">任务说明</div><textarea class="textarea" v-model="taskForm.description"></textarea></div>
          <div class="field mt12">
            <div class="label">直接粘贴文档正文<span class="muted small">（可选；填写后系统将立即解析、切片、向量化入库并闭环该缺口）</span></div>
            <textarea class="textarea" style="min-height:150px" v-model="taskForm.content"
                      placeholder="例如：海外直邮保税仓清关延误处理说明&#10;一、延误常见原因…"></textarea>
          </div>
          <div class="mt12">
            <div class="label mb8">配置新知识单元的数据权限</div>
            <kh-acl-picker v-model="taskForm.aclSubjects" />
          </div>
          <template #footer>
            <button class="btn" @click="taskOpen = false">取消</button>
            <button class="btn btn-primary" @click="createTask">
              {{ taskForm.content ? '创建并立即导入' : '仅创建待补全任务' }}
            </button>
          </template>
        </kh-modal>
      </div>`,
  };
})();
