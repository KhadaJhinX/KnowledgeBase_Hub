/* ============================================================
   运营看板与数据大盘
   PV/UV · 知识单元总量 · 高频提问榜 · 知识热度榜 ·
   Token 消耗趋势 · 响应延时分布 · 权限隔离效果 · 问答审计流水
   ============================================================ */
(function () {
  "use strict";
  const { ref, computed, onMounted } = Vue;

  window.KHViews = window.KHViews || {};

  const PALETTE = [
    "#2f6fed",
    "#7a5af5",
    "#0e9488",
    "#d98b00",
    "#e03131",
    "#5b6577",
  ];
  const BASE_GRID = { left: 46, right: 20, top: 34, bottom: 30 };
  const AXIS_STYLE = {
    axisLine: { lineStyle: { color: "#dfe5f0" } },
    axisLabel: { color: "#8a94a6", fontSize: 11 },
    splitLine: { lineStyle: { color: "#eef1f7" } },
  };

  window.KHViews.dashboard = {
    name: "DashboardView",
    setup() {
      const data = ref(null);
      const days = ref(14);
      const security = ref(null);
      const qaLogs = ref({ items: [], summary: {} });
      const auditLogs = ref([]);
      const logTab = ref("qa");
      const logQuery = Vue.reactive({ status: "", keyword: "", mine: false });
      const logDetail = ref(null);
      const detailOpen = ref(false);

      const load = async () => {
        try {
          const [d, s] = await Promise.all([
            API.get("/dashboard/dashboard", { days: days.value }),
            API.get("/dashboard/security"),
          ]);
          data.value = d;
          security.value = s;
        } catch (e) {
          store.err(e.message);
        }
      };

      const loadLogs = async () => {
        try {
          if (logTab.value === "qa") {
            qaLogs.value = await API.get("/dashboard/qa-logs", {
              status: logQuery.status,
              keyword: logQuery.keyword,
              mine: logQuery.mine ? "true" : "",
              limit: 60,
            });
          } else {
            auditLogs.value = (
              await API.get("/dashboard/audit-logs", {
                keyword: logQuery.keyword,
                limit: 60,
              })
            ).items;
          }
        } catch (e) {
          store.err(e.message);
        }
      };

      const openLogDetail = async (row) => {
        try {
          logDetail.value = await API.get("/dashboard/qa-logs/" + row.id);
          detailOpen.value = true;
        } catch (e) {
          store.err(e.message);
        }
      };

      onMounted(async () => {
        await load();
        await loadLogs();
      });

      // ---------------------------------------------------- 图表配置
      const pvOption = computed(() => {
        if (!data.value) return {};
        const pv = data.value.pvTrend;
        return {
          grid: BASE_GRID,
          color: PALETTE,
          tooltip: { trigger: "axis" },
          legend: {
            data: ["访问量 PV", "独立用户 UV", "登录次数"],
            right: 0,
            top: 0,
            textStyle: { color: "#4a5568", fontSize: 11 },
          },
          xAxis: Object.assign(
            {
              type: "category",
              data: pv.map((x) => x.day.slice(5)),
              boundaryGap: false,
            },
            AXIS_STYLE,
          ),
          yAxis: Object.assign({ type: "value" }, AXIS_STYLE),
          series: [
            {
              name: "访问量 PV",
              type: "line",
              smooth: true,
              data: pv.map((x) => x.pv),
              areaStyle: { opacity: 0.12 },
              symbolSize: 5,
            },
            {
              name: "独立用户 UV",
              type: "line",
              smooth: true,
              data: pv.map((x) => x.uv),
              symbolSize: 5,
            },
            {
              name: "登录次数",
              type: "line",
              smooth: true,
              data: pv.map((x) => x.logins),
              symbolSize: 5,
              lineStyle: { type: "dashed" },
            },
          ],
        };
      });

      const questionOption = computed(() => {
        if (!data.value) return {};
        const q = data.value.questionTrend;
        return {
          grid: BASE_GRID,
          color: ["#2f6fed", "#12a150", "#dc3545"],
          tooltip: { trigger: "axis", axisPointer: { type: "shadow" } },
          legend: {
            data: ["总提问量", "FAQ 缓存命中", "权限拦截"],
            right: 0,
            top: 0,
            textStyle: { color: "#4a5568", fontSize: 11 },
          },
          xAxis: Object.assign(
            { type: "category", data: q.map((x) => x.day.slice(5)) },
            AXIS_STYLE,
          ),
          yAxis: Object.assign({ type: "value" }, AXIS_STYLE),
          series: [
            {
              name: "总提问量",
              type: "bar",
              stack: "a",
              data: q.map((x) => x.count),
              barMaxWidth: 22,
              itemStyle: { borderRadius: [0, 0, 0, 0] },
            },
            {
              name: "FAQ 缓存命中",
              type: "bar",
              stack: "b",
              data: q.map((x) => x.cacheHits),
              barMaxWidth: 22,
            },
            {
              name: "权限拦截",
              type: "bar",
              stack: "b",
              data: q.map((x) => x.blocked),
              barMaxWidth: 22,
            },
          ],
        };
      });

      const tokenOption = computed(() => {
        if (!data.value) return {};
        const t = data.value.tokenTrend;
        return {
          grid: BASE_GRID,
          color: ["#7a5af5", "#0e9488"],
          tooltip: { trigger: "axis" },
          legend: {
            data: ["Prompt Tokens", "Completion Tokens"],
            right: 0,
            top: 0,
            textStyle: { color: "#4a5568", fontSize: 11 },
          },
          xAxis: Object.assign(
            {
              type: "category",
              data: t.map((x) => x.day.slice(5)),
              boundaryGap: false,
            },
            AXIS_STYLE,
          ),
          yAxis: Object.assign({ type: "value" }, AXIS_STYLE),
          series: [
            {
              name: "Prompt Tokens",
              type: "line",
              stack: "tk",
              smooth: true,
              areaStyle: { opacity: 0.18 },
              data: t.map((x) => x.promptTokens),
              symbolSize: 5,
            },
            {
              name: "Completion Tokens",
              type: "line",
              stack: "tk",
              smooth: true,
              areaStyle: { opacity: 0.18 },
              data: t.map((x) => x.completionTokens),
              symbolSize: 5,
            },
          ],
        };
      });

      const latencyOption = computed(() => {
        if (!data.value) return {};
        const b = data.value.latencyBuckets;
        return {
          grid: { left: 76, right: 34, top: 20, bottom: 26 },
          color: ["#2f6fed"],
          tooltip: { trigger: "axis", axisPointer: { type: "shadow" } },
          xAxis: Object.assign({ type: "value" }, AXIS_STYLE),
          yAxis: Object.assign(
            { type: "category", data: b.map((x) => x.label) },
            AXIS_STYLE,
          ),
          series: [
            {
              type: "bar",
              data: b.map((x) => x.count),
              barMaxWidth: 17,
              itemStyle: {
                borderRadius: [0, 5, 5, 0],
                color: (p) =>
                  [
                    "#12a150",
                    "#2f6fed",
                    "#2f6fed",
                    "#7a5af5",
                    "#d98b00",
                    "#dc3545",
                  ][p.dataIndex],
              },
              label: {
                show: true,
                position: "right",
                color: "#4a5568",
                fontSize: 11,
              },
            },
          ],
        };
      });

      const securityOption = computed(() => {
        if (!security.value) return {};
        const t = security.value.trend;
        return {
          grid: BASE_GRID,
          color: ["#e03131", "#d98b00"],
          tooltip: { trigger: "axis", axisPointer: { type: "shadow" } },
          legend: {
            data: ["完全拦截（召回全部无权）", "部分裁剪（含无权片段）"],
            right: 0,
            top: 0,
            textStyle: { color: "#4a5568", fontSize: 11 },
          },
          xAxis: Object.assign(
            { type: "category", data: t.map((x) => x.day.slice(5)) },
            AXIS_STYLE,
          ),
          yAxis: Object.assign({ type: "value" }, AXIS_STYLE),
          series: [
            {
              name: "完全拦截（召回全部无权）",
              type: "bar",
              stack: "s",
              data: t.map((x) => x.fullBlocked || 0),
              barMaxWidth: 22,
              itemStyle: { borderRadius: [4, 4, 0, 0] },
            },
            {
              name: "部分裁剪（含无权片段）",
              type: "bar",
              stack: "s",
              data: t.map((x) => x.partialBlocked || 0),
              barMaxWidth: 22,
            },
          ],
        };
      });

      const maxQ = computed(() => {
        if (!data.value || !data.value.topQuestions.length) return 1;
        return (
          Math.max.apply(
            null,
            data.value.topQuestions.map((q) => q.count),
          ) || 1
        );
      });
      const maxCite = computed(() => {
        if (!data.value || !data.value.topCited.length) return 1;
        return (
          Math.max.apply(
            null,
            data.value.topCited.map((q) => q.count),
          ) || 1
        );
      });

      return {
        data,
        days,
        security,
        qaLogs,
        auditLogs,
        logTab,
        logQuery,
        logDetail,
        detailOpen,
        pvOption,
        questionOption,
        tokenOption,
        latencyOption,
        securityOption,
        maxQ,
        maxCite,
        load,
        loadLogs,
        openLogDetail,
        fmtNum: KHUtil.fmtNum,
        fmtPct: KHUtil.fmtPct,
        fmtTime: KHUtil.fmtTime,
        fromNow: KHUtil.fromNow,
        statusMeta: KHUtil.statusTag,
      };
    },
    template: `
      <div v-if="data">
        <!-- ============ 顶部指标 ============ -->
        <div class="grid grid-4 mb16">
          <div class="stat"><div class="stat-accent"></div>
            <div class="stat-label">今日访问量 / 独立用户</div>
            <div class="stat-value">{{ fmtNum(data.today.pv) }} <span class="muted" style="font-size:15px">/ {{ data.today.uv }} UV</span></div>
            <div class="stat-foot">近 7 日 PV {{ fmtNum(data.week.pv) }} · UV {{ data.week.uv }} · 登录 {{ fmtNum((data.pvTrend.slice(-7).reduce((n,x)=>n+(x.logins||0),0))) }}</div>
          </div>
          <div class="stat"><div class="stat-accent green"></div>
            <div class="stat-label">知识单元总量</div>
            <div class="stat-value">{{ fmtNum(data.totals.documents) }}</div>
            <div class="stat-foot">切片 {{ fmtNum(data.totals.chunks) }} · 覆盖率 {{ fmtPct(data.coverage.documentCoverage) }}（{{ data.coverage.citedDocuments }}/{{ data.coverage.totalDocuments }} 被引用）</div>
          </div>
          <div class="stat"><div class="stat-accent teal"></div>
            <div class="stat-label">FAQ 缓存直接命中率</div>
            <div class="stat-value">{{ fmtPct(data.cache.hitRate) }}</div>
            <div class="stat-foot">已发布 FAQ {{ data.cache.publishedFaqs }} 条 · 累计命中 {{ fmtNum(data.cache.totalFaqHits) }} 次</div>
          </div>
          <div class="stat"><div class="stat-accent orange"></div>
            <div class="stat-label">平均问答延时</div>
            <div class="stat-value">{{ data.system.avgAnswerLatency }} <span class="muted" style="font-size:15px">ms</span></div>
            <div class="stat-foot">近 7 日总提问 {{ fmtNum(data.week.questions) }} · Token {{ fmtNum(data.week.tokens) }}</div>
          </div>
        </div>

        <div class="grid grid-4 mb16">
          <div class="stat" style="box-shadow:none"><div class="stat-label">未命中 / 低置信提问</div>
            <div class="stat-value" style="font-size:22px;color:var(--c-warn)">{{ fmtNum(data.week.misses) }}</div>
            <div class="stat-foot">已自动沉淀至知识缺口清单 {{ data.totals.gapsOpen }} 项待处理</div>
          </div>
          <div class="stat" style="box-shadow:none"><div class="stat-label">权限拦截次数（近 7 日）</div>
            <div class="stat-value" style="font-size:22px;color:var(--c-danger)">{{ fmtNum(data.system.permissionBlocked7d) }}</div>
            <div class="stat-foot">未授权内容零泄漏，全部返回权限缺失提示</div>
          </div>
          <div class="stat" style="box-shadow:none"><div class="stat-label">组织与权限规模</div>
            <div class="stat-value" style="font-size:22px">{{ data.totals.departments }} / {{ data.totals.roles }}</div>
            <div class="stat-foot">部门 {{ data.totals.departments }} 个 · 角色 {{ data.totals.roles }} 个 · 权限实体 {{ fmtNum(data.totals.aclEntries) }} 条</div>
          </div>
          <div class="stat" style="box-shadow:none"><div class="stat-label">FAQ 沉淀进度</div>
            <div class="stat-value" style="font-size:22px">{{ data.totals.faqPublished }} / {{ data.totals.faqCandidatesPending }}</div>
            <div class="stat-foot">已发布 {{ data.totals.faqPublished }} 条 · 待审核候选 {{ data.totals.faqCandidatesPending }} 条</div>
          </div>
        </div>

        <!-- ============ 图表 ============ -->
        <div class="grid grid-2">
          <div class="card">
            <div class="card-head">
              <div><div class="card-title"><span class="dot"></span>平台访问量趋势（PV / UV）</div>
                <div class="card-sub">按日聚合的页面访问埋点与登录审计</div></div>
              <select class="select" style="width:110px" v-model.number="days" @change="load">
                <option :value="7">近 7 天</option><option :value="14">近 14 天</option>
                <option :value="30">近 30 天</option><option :value="60">近 60 天</option>
              </select>
            </div>
            <div class="card-body"><kh-chart :option="pvOption" /></div>
          </div>
          <div class="card">
            <div class="card-head"><div class="card-title"><span class="dot"></span>每日提问量与缓存命中</div>
              <div class="card-sub">含 FAQ 缓存直出与权限拦截构成</div></div>
            <div class="card-body"><kh-chart :option="questionOption" /></div>
          </div>
          <div class="card">
            <div class="card-head"><div class="card-title"><span class="dot"></span>Token 消耗趋势</div>
              <div class="card-sub">Prompt 上下文消耗与生成消耗堆叠</div></div>
            <div class="card-body"><kh-chart :option="tokenOption" /></div>
          </div>
          <div class="card">
            <div class="card-head"><div class="card-title"><span class="dot"></span>系统响应延时分布</div>
              <div class="card-sub">端到端问答耗时（含检索 + 鉴权 + 生成）</div></div>
            <div class="card-body"><kh-chart :option="latencyOption" /></div>
          </div>
        </div>

        <!-- ============ 榜单 ============ -->
        <div class="grid grid-2 mt16">
          <div class="card">
            <div class="card-head"><div class="card-title"><span class="dot"></span>常见高频问题 TOP 榜</div>
              <div class="card-sub">按归一化语义聚合，近 30 天</div></div>
            <div class="card-body">
              <div class="rank-row" v-for="(q, i) in data.topQuestions" :key="i">
                <div class="rank-no" :class="'top' + (i < 3 ? i + 1 : '')">{{ i + 1 }}</div>
                <div class="rank-body">
                  <div class="flex-between">
                    <span style="font-size:13px">{{ q.sample || q.question_norm }}</span>
                    <span class="small muted nowrap">{{ q.count }} 次</span>
                  </div>
                  <div class="hot-bar"><i :style="{ width: (q.count / maxQ * 100) + '%' }"></i></div>
                  <div class="small muted mt8">
                    缓存命中 {{ q.cacheHits }} · 未命中 {{ q.misses }} · 权限拦截 {{ q.blocked }}
                    · 最近 {{ fromNow(q.lastAt) }}
                  </div>
                </div>
              </div>
              <kh-empty v-if="!data.topQuestions.length" text="暂无提问数据" ico="💬" />
            </div>
          </div>

          <div class="card">
            <div class="card-head"><div class="card-title"><span class="dot"></span>高频引用知识 TOP 榜</div>
              <div class="card-sub">被拼接进回答上下文的知识单元热度</div></div>
            <div class="card-body">
              <div class="rank-row" v-for="(d, i) in data.topCited" :key="d.document_id">
                <div class="rank-no" :class="'top' + (i < 3 ? i + 1 : '')">{{ i + 1 }}</div>
                <div class="rank-body">
                  <div class="flex-between">
                    <span style="font-size:13px;font-weight:600">《{{ d.title || '已删除知识单元' }}》</span>
                    <span class="small muted nowrap">引用 {{ d.count }} 次</span>
                  </div>
                  <div class="hot-bar"><i :style="{ width: (d.count / maxCite * 100) + '%' }"></i></div>
                  <div class="small muted mt8">{{ d.code || '—' }} · {{ d.category || '未分类' }}</div>
                </div>
              </div>
              <kh-empty v-if="!data.topCited.length" text="暂无引用数据" ico="📎" />
            </div>
          </div>
        </div>

        <!-- ============ 安全拦截 ============ -->
        <div class="card mt16">
          <div class="card-head">
            <div><div class="card-title"><span class="dot"></span>权限隔离与安全拦截效果</div>
              <div class="card-sub">{{ security ? security.message : '' }}</div></div>
            <div class="flex" style="gap:8px">
              <span class="tag tag-danger">完全拦截 {{ security ? security.totalFullBlocked : 0 }}</span>
              <span class="tag tag-warn">部分裁剪 {{ security ? security.totalPartialBlocked : 0 }}</span>
            </div>
          </div>
          <div class="card-body">
            <div class="grid grid-2">
              <div><kh-chart :option="securityOption" class="sm" /></div>
              <div>
                <div class="label mb8">近期拦截明细（未授权正文零泄漏）</div>
                <div class="table-wrap" style="max-height:230px;overflow:auto">
                  <table class="tb">
                    <thead><tr><th>用户 / 部门</th><th>提问</th><th>拦截知识单元</th><th>时间</th></tr></thead>
                    <tbody>
                      <tr v-for="(r, i) in (security ? security.recent : [])" :key="i">
                        <td class="nowrap"><b>{{ r.userName }}</b><div class="small muted">{{ r.departmentName || '未分配' }}</div></td>
                        <td class="small">{{ r.question }}</td>
                        <td>
                          <div class="flex" style="gap:4px;flex-wrap:wrap">
                            <span class="tag tag-danger" v-for="t in r.deniedTitles" :key="t">《{{ t }}》</span>
                            <span v-if="!r.deniedTitles.length" class="muted small">—</span>
                          </div>
                        </td>
                        <td class="small muted nowrap">{{ fmtTime(r.created_at) }}</td>
                      </tr>
                      <tr v-if="!security || !security.recent.length"><td colspan="4"><kh-empty text="暂无拦截记录" ico="🛡" /></td></tr>
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          </div>
        </div>

        <!-- ============ 审计流水 ============ -->
        <div class="card mt16">
          <div class="card-head">
            <div class="card-title"><span class="dot"></span>审计与流水记录</div>
            <div class="flex" style="gap:8px">
              <div class="btn-group">
                <button class="btn btn-sm" :class="{ 'btn-primary': logTab === 'qa' }" @click="logTab = 'qa'; loadLogs()">单次问答审计</button>
                <button class="btn btn-sm" :class="{ 'btn-primary': logTab === 'audit' }" @click="logTab = 'audit'; loadLogs()">操作审计日志</button>
              </div>
              <select class="select" style="width:150px" v-model="logQuery.status" @change="loadLogs" v-if="logTab === 'qa'">
                <option value="">全部状态</option>
                <option value="ok">正常作答</option>
                <option value="cache_hit">FAQ 缓存命中</option>
                <option value="permission_blocked">权限拦截</option>
                <option value="no_hit">未命中</option>
                <option value="low_conf">低置信度</option>
              </select>
              <label class="check" v-if="logTab === 'qa'"><input type="checkbox" v-model="logQuery.mine" @change="loadLogs" />仅看我</label>
              <input class="input" style="width:170px" v-model="logQuery.keyword" placeholder="搜索提问/操作" @keyup.enter="loadLogs" />
              <button class="btn btn-sm" @click="loadLogs">刷新</button>
            </div>
          </div>
          <div class="card-body" style="padding:0">
            <div class="table-wrap" v-if="logTab === 'qa'">
              <table class="tb">
                <thead>
                  <tr><th>时间</th><th>用户 / 部门</th><th style="width:20%">提问</th><th>召回 / 放行 / 拦截</th>
                    <th>Token</th><th>耗时</th><th>状态</th><th style="width:90px">操作</th></tr>
                </thead>
                <tbody>
                  <tr v-for="r in qaLogs.items" :key="r.id">
                    <td class="small muted nowrap">{{ fmtTime(r.created_at) }}</td>
                    <td class="nowrap"><b>{{ r.userName }}</b><div class="small muted">{{ r.departmentName || '未分配' }}</div></td>
                    <td class="small">{{ r.question }}</td>
                    <td class="mono small">
                      {{ r.recall_ids.length }} / <span style="color:var(--c-success)">{{ r.allowed_ids.length }}</span>
                      / <span style="color:var(--c-danger)">{{ r.denied_ids.length }}</span>
                    </td>
                    <td class="mono small">{{ r.total_tokens }}</td>
                    <td class="mono small">{{ r.latency_ms }}ms</td>
                    <td><span class="tag" :class="statusMeta(r.status)[0]">{{ statusMeta(r.status)[1] }}</span></td>
                    <td><button class="btn btn-xs" @click="openLogDetail(r)">详情</button></td>
                  </tr>
                  <tr v-if="!qaLogs.items.length"><td colspan="8"><kh-empty text="暂无问答审计记录" ico="🗒" /></td></tr>
                </tbody>
              </table>
            </div>

            <div class="table-wrap" v-else>
              <table class="tb">
                <thead><tr><th>时间</th><th>类型</th><th>操作人</th><th>动作</th><th>目标</th><th>详情</th></tr></thead>
                <tbody>
                  <tr v-for="r in auditLogs" :key="r.id">
                    <td class="small muted nowrap">{{ fmtTime(r.created_at) }}</td>
                    <td><span class="tag tag-outline">{{ r.type }}</span></td>
                    <td class="small">{{ r.actor_name || 'system' }}</td>
                    <td class="small"><b>{{ r.action }}</b></td>
                    <td class="mono small">{{ r.target ? String(r.target).slice(-12) : '—' }}</td>
                    <td class="small muted">{{ JSON.stringify(r.detail).slice(0, 120) }}</td>
                  </tr>
                  <tr v-if="!auditLogs.length"><td colspan="6"><kh-empty text="暂无操作审计" ico="🧾" /></td></tr>
                </tbody>
              </table>
            </div>
          </div>
        </div>

        <!-- ============ 审计详情 ============ -->
        <kh-modal v-model="detailOpen" title="单次问答审计记录" size="wide">
          <div v-if="logDetail">
            <div class="grid grid-3 mb12">
              <div class="stat" style="box-shadow:none"><div class="stat-label">会话 ID</div><div class="mono small" style="margin-top:6px">{{ logDetail.conversation_id || '—' }}</div></div>
              <div class="stat" style="box-shadow:none"><div class="stat-label">提问人</div><div style="font-weight:700;margin-top:6px">{{ logDetail.userName }} <span class="small muted">{{ logDetail.departmentName }}</span></div></div>
              <div class="stat" style="box-shadow:none"><div class="stat-label">提问时间</div><div class="small" style="margin-top:6px">{{ fmtTime(logDetail.created_at) }}</div></div>
            </div>

            <div class="card" style="box-shadow:none">
              <div class="card-body">
                <div class="label">提问文本</div>
                <div class="pre-wrap mt8" style="font-size:13.4px">{{ logDetail.question }}</div>
                <div class="hr"></div>
                <div class="grid grid-4">
                  <div><div class="label">召回知识单元</div><div class="stat-value" style="font-size:20px">{{ logDetail.recall_ids.length }}</div></div>
                  <div><div class="label">鉴权通过</div><div class="stat-value" style="font-size:20px;color:var(--c-success)">{{ logDetail.allowed_ids.length }}</div></div>
                  <div><div class="label">鉴权拦截</div><div class="stat-value" style="font-size:20px;color:var(--c-danger)">{{ logDetail.denied_ids.length }}</div></div>
                  <div><div class="label">消耗 Token</div><div class="stat-value" style="font-size:20px">{{ logDetail.total_tokens }}</div>
                    <div class="small muted">Prompt {{ logDetail.prompt_tokens }} / 生成 {{ logDetail.completion_tokens }}</div>
                  </div>
                </div>
                <div class="hr"></div>
                <div class="grid grid-3">
                  <div><div class="label">端到端耗时</div><div class="mono">{{ logDetail.latency_ms }} ms</div></div>
                  <div><div class="label">检索耗时</div><div class="mono">{{ logDetail.retrieval_ms }} ms</div></div>
                  <div><div class="label">生成耗时</div><div class="mono">{{ logDetail.gen_ms }} ms</div></div>
                </div>
              </div>
            </div>

            <div class="card" style="box-shadow:none">
              <div class="card-head"><div class="card-title" style="font-size:13px"><span class="dot"></span>召回与鉴权结果</div></div>
              <div class="card-body" style="padding:0">
                <div class="table-wrap">
                  <table class="tb">
                    <thead><tr><th>切片</th><th>知识单元</th><th>编号</th><th>鉴权结果</th></tr></thead>
                    <tbody>
                      <tr v-for="(c, i) in logDetail.recallDetail" :key="i">
                        <td class="mono small">{{ String(c.chunkId).slice(-8) }}</td>
                        <td>《{{ c.documentTitle }}》</td>
                        <td class="mono small">{{ c.documentCode }}</td>
                        <td><span class="tag" :class="c.allowed ? 'tag-success' : 'tag-danger'">{{ c.allowed ? '放行' : '拦截' }}</span></td>
                      </tr>
                      <tr v-if="!logDetail.recallDetail.length"><td colspan="4"><kh-empty text="本轮无召回" ico="🔍" /></td></tr>
                    </tbody>
                  </table>
                </div>
              </div>
            </div>

            <div class="card" style="box-shadow:none">
              <div class="card-head"><div class="card-title" style="font-size:13px"><span class="dot"></span>回答全文</div></div>
              <div class="card-body"><kh-md :content="logDetail.answer" /></div>
            </div>
          </div>
        </kh-modal>
      </div>
      <div v-else class="center muted" style="padding:60px">正在加载运营数据…</div>`,
  };
})();
