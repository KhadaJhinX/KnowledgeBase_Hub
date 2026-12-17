/* ============================================================
   AI 智能问答工作台
   多轮对话 · 流式打字机渲染 · Agent 执行链路 · 引用溯源卡片 ·
   权限缺失安全提示 · 历史会话侧边栏 · 数据权限自检
   ============================================================ */
(function () {
  "use strict";
  const { ref, computed, onMounted, nextTick, watch } = Vue;

  window.KHViews = window.KHViews || {};

  window.KHViews.chat = {
    name: "ChatView",
    setup() {
      const conversations = ref([]);
      const messages = ref([]);
      const currentConv = ref(null);
      const input = ref("");
      const streaming = ref(false);
      const suggestions = ref([]);
      const tools = ref([]);
      const llmInfo = ref(null);
      const permPanel = ref(false);
      const myPerms = ref(null);
      const autoScroll = ref(true);
      const showTrace = ref(true);
      const stage = ref("");
      let abortCtl = null;

      const streamRef = ref(null);
      const inputRef = ref(null);

      const canAsk = computed(() => store.can("chat:ask"));

      const loadConversations = async () => {
        try {
          conversations.value = (await API.get("/chat/conversations")).items;
        } catch (e) {
          store.err(e.message);
        }
      };
      const loadSuggestions = async () => {
        try {
          suggestions.value = (await API.get("/chat/suggestions")).items;
        } catch {}
      };
      const loadTools = async () => {
        try {
          const r = await API.get("/chat/agent/tools");
          tools.value = r.tools;
          llmInfo.value = r.llm;
        } catch {}
      };
      const loadPerms = async () => {
        try {
          myPerms.value = await API.get("/chat/my-permissions");
        } catch (e) {
          store.err(e.message);
        }
      };

      onMounted(async () => {
        await Promise.all([
          loadConversations(),
          loadSuggestions(),
          loadTools(),
        ]);
      });

      const scrollBottom = () => {
        if (!autoScroll.value) return;
        nextTick(() => {
          const el = streamRef.value;
          if (el) el.scrollTop = el.scrollHeight;
        });
      };

      const newChat = () => {
        currentConv.value = null;
        messages.value = [];
        input.value = "";
      };

      const openConversation = async (c) => {
        try {
          const r = await API.get("/chat/conversations/" + c.id);
          currentConv.value = r.conversation;
          messages.value = r.messages.map((m) => ({
            role: m.role,
            content: m.content,
            citations: m.meta && m.meta.citations ? m.meta.citations : null,
            // 与实时 SSE 的 notice 事件保持同一结构，历史消息回放时气泡内容才不为空
            notice:
              m.meta &&
              m.meta.citations &&
              m.meta.citations.blocked &&
              m.meta.citations.blocked.length
                ? {
                    type: "permission",
                    level: "warning",
                    title: "部分参考资料因权限受限无法展示",
                    message:
                      `检测到 ${m.meta.citations.blocked.length} 条相关参考资料，但您当前所属部门 / 角色无权查阅，` +
                      "已按四维数据权限规则强制过滤，未授权内容不会出现在回答中。",
                    documents: m.meta.citations.blocked.map(
                      (b) => b.documentTitle,
                    ),
                  }
                : null,
            trace: m.meta && m.meta.trace ? m.meta.trace : null,
            status: m.meta && m.meta.status ? m.meta.status : "ok",
            time: m.created_at,
            streaming: false,
            showTrace: false,
          }));
          await nextTick();
          scrollBottom();
        } catch (e) {
          store.err(e.message);
        }
      };

      const removeConversation = async (c, ev) => {
        ev.stopPropagation();
        if (!confirm("确认删除该历史会话？")) return;
        try {
          await API.del("/chat/conversations/" + c.id);
          if (currentConv.value && currentConv.value.id === c.id) newChat();
          await loadConversations();
          store.ok("会话已删除");
        } catch (e) {
          store.err(e.message);
        }
      };

      const send = async (text) => {
        const q = (text !== undefined ? text : input.value).trim();
        if (!q || streaming.value) return;
        if (!canAsk.value)
          return store.err("当前角色无「发起 AI 问答」操作权限");
        input.value = "";
        messages.value.push({
          role: "user",
          content: q,
          time: new Date().toISOString(),
        });
        const bot = Vue.reactive({
          role: "assistant",
          content: "",
          streaming: true,
          time: new Date().toISOString(),
          trace: [],
          citations: null,
          notice: null,
          status: "",
          stats: null,
          usage: null,
          latencyMs: 0,
          provider: "",
          warning: "",
          showTrace: true,
        });
        messages.value.push(bot);
        streaming.value = true;
        stage.value = "正在分析问题…";
        scrollBottom();
        abortCtl = new AbortController();

        try {
          await API.streamChat(
            {
              question: q,
              conversationId: currentConv.value
                ? currentConv.value.id
                : undefined,
            },
            {
              open: () => {
                stage.value = "Agent 启动…";
              },
              trace: (t) => {
                bot.trace.push(t);
                stage.value = t.name + " · " + String(t.detail).slice(0, 40);
                scrollBottom();
              },
              citations: (c) => {
                bot.citations = c;
                scrollBottom();
              },
              notice: (n) => {
                bot.notice = n;
                scrollBottom();
              },
              delta: (d) => {
                bot.content += d.text;
                scrollBottom();
              },
              done: (d) => {
                bot.streaming = false;
                bot.status = d.status;
                bot.stats = d.stats;
                bot.usage = d.usage;
                bot.latencyMs = d.latencyMs;
                bot.provider = d.provider + " / " + d.model;
                bot.warning = d.warning || "";
                bot.citations = d.citations || bot.citations;
                bot.conversationId = d.conversationId;
                streaming.value = false;
                stage.value = "";
                if (d.warning) store.warn(d.warning);
                if (d.status === "cache_hit")
                  store.ok("FAQ 缓存命中，" + d.latencyMs + "ms 直出标准应答");
                if (d.status === "permission_blocked")
                  store.warn(
                    "检测到相关制度文档，但当前身份无权查阅，已强制拦截",
                  );
                scrollBottom();
              },
              error: (e) => {
                bot.streaming = false;
                bot.status = "error";
                bot.content = (bot.content || "") + "\n\n> ⚠️ " + e.message;
                streaming.value = false;
                stage.value = "";
                store.err(e.message);
              },
            },
            { signal: abortCtl.signal },
          );
        } finally {
          // 正常结束 / 报错 / 中途取消都必须复位，否则界面会永久停在「生成中」
          abortCtl = null;
          bot.streaming = false;
          streaming.value = false;
          stage.value = "";
        }

        if (!currentConv.value && bot.conversationId) {
          currentConv.value = { id: bot.conversationId };
        }
        await Promise.all([loadConversations(), loadSuggestions()]);
      };

      const stop = () => {
        if (abortCtl) abortCtl.abort();
        abortCtl = null;
        streaming.value = false;
        stage.value = "";
        store.warn("已停止本轮流式输出");
      };

      const onKeydown = (e) => {
        if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
          e.preventDefault();
          send();
        }
      };

      const copyAnswer = (m) => {
        navigator.clipboard
          .writeText(m.content)
          .then(() => store.ok("回答已复制到剪贴板"))
          .catch(() => store.err("复制失败"));
      };

      const statusMeta = (s) => KHUtil.statusTag(s);
      const hoverCite = ref(null);

      return {
        conversations,
        messages,
        currentConv,
        input,
        streaming,
        suggestions,
        tools,
        llmInfo,
        permPanel,
        myPerms,
        showTrace,
        stage,
        streamRef,
        inputRef,
        canAsk,
        hoverCite,
        send,
        stop,
        newChat,
        openConversation,
        removeConversation,
        onKeydown,
        copyAnswer,
        statusMeta,
        loadPerms,
        scrollBottom,
        fmtTime: KHUtil.fmtTime,
        fromNow: KHUtil.fromNow,
      };
    },
    template: `
      <div class="chat-layout">
        <!-- ============ 历史会话侧边栏 ============ -->
        <div class="chat-side">
          <div class="card">
            <div class="card-head">
              <div class="card-title"><span class="dot"></span>历史会话</div>
              <button class="btn btn-xs btn-primary" @click="newChat">＋ 新会话</button>
            </div>
            <div class="conv-list">
              <div class="conv-item" :class="{ active: !currentConv }" @click="newChat">
                <div class="conv-title">✨ 开启新对话</div>
                <div class="conv-time">支持多轮上下文与引用溯源</div>
              </div>
              <div v-for="c in conversations" :key="c.id" class="conv-item"
                   :class="{ active: currentConv && currentConv.id === c.id }" @click="openConversation(c)">
                <div class="conv-title">{{ c.title }}</div>
                <div class="conv-time">{{ c.message_count }} 条消息 · {{ fromNow(c.updated_at) }}</div>
                <button class="conv-del" @click="removeConversation(c, $event)" title="删除会话">×</button>
              </div>
              <div v-if="!conversations.length" class="small muted center" style="padding:20px 8px">暂无历史会话</div>
            </div>
            <div style="padding:10px;border-top:1px solid var(--c-border);background:var(--c-panel-2)">
              <button class="btn btn-sm" style="width:100%" @click="permPanel = true; loadPerms()">
                🔎 我的数据权限自检
              </button>
              <div class="small muted mt8" v-if="llmInfo">
                模型：{{ llmInfo.provider === 'local' ? '内置抽取式生成器' : llmInfo.model }}
              </div>
            </div>
          </div>
        </div>

        <!-- ============ 对话主区 ============ -->
        <div class="chat-main card">
          <div class="card-head">
            <div class="card-title">
              <span class="dot"></span>AI 鉴权检索问答
              <span class="tag tag-primary" v-if="currentConv">会话 {{ String(currentConv.id).slice(-6) }}</span>
            </div>
            <div class="flex" style="gap:8px">
              <span class="tag tag-outline" v-if="stage">⏳ {{ stage }}</span>
              <label class="check"><input type="checkbox" v-model="showTrace" />显示 Agent 链路</label>
            </div>
          </div>

          <div class="chat-stream" ref="streamRef" @scroll="autoScroll = true">
            <!-- 欢迎区 -->
            <div v-if="!messages.length" style="max-width:760px;margin:20px auto">
              <div class="center mb16">
                <div style="font-size:34px">🧠</div>
                <div style="font-size:18px;font-weight:800;margin-top:6px">我是「知源」，企业知识库智能助手</div>
                <div class="muted small mt8">
                  回答前会先校验您的登录态，并按 <b>全局 / 部门 / 角色 / 个人</b> 四维数据权限过滤召回内容；
                  无权查阅的知识单元不会出现在回答与引用中。
                </div>
              </div>
              <div class="card" style="box-shadow:none">
                <div class="card-head" style="padding:11px 16px"><div class="card-title" style="font-size:13px"><span class="dot"></span>Agent 工具链</div></div>
                <div class="card-body" style="padding:14px 16px">
                  <div class="flow-steps">
                    <div class="flow-step" v-for="(t, i) in tools" :key="t.name">
                      <div class="flow-no">{{ i + 1 }}</div>
                      <div class="flow-t">{{ t.label }}</div>
                      <div class="flow-d">{{ t.desc }}</div>
                    </div>
                  </div>
                </div>
              </div>
              <div class="card mt16" style="box-shadow:none">
                <div class="card-head" style="padding:11px 16px"><div class="card-title" style="font-size:13px"><span class="dot"></span>智能联想提问</div></div>
                <div class="card-body" style="padding:14px 16px">
                  <div class="suggest-chips">
                    <span class="chip" v-for="s in suggestions" :key="s.question" @click="send(s.question)">
                      {{ s.question }}
                      <span v-if="s.from === 'faq'" class="tag tag-teal" style="margin-left:5px;font-size:10.5px">FAQ</span>
                      <span v-else-if="s.from === 'hot'" class="tag tag-primary" style="margin-left:5px;font-size:10.5px">高频</span>
                    </span>
                  </div>
                </div>
              </div>
            </div>

            <!-- 消息列表 -->
            <div v-for="(m, mi) in messages" :key="mi" class="msg" :class="m.role === 'user' ? 'user' : 'ai'">
              <div class="msg-avatar">{{ m.role === 'user' ? (store.user.displayName || '我').slice(0,1) : '知' }}</div>
              <div class="msg-body" style="max-width:82%">
                <template v-if="m.role === 'user'">
                  <div class="pre-wrap">{{ m.content }}</div>
                </template>

                <template v-else>
                  <!-- Agent 执行链路 -->
                  <div v-if="showTrace && m.trace && m.trace.length" class="trace-box">
                    <div class="trace-head" @click="m.showTrace = !m.showTrace">
                      <span>🧩 Agent 执行链路（{{ m.trace.length }} 步）</span>
                      <span>{{ m.showTrace ? '▾' : '▸' }}</span>
                    </div>
                    <div class="trace-list" v-if="m.showTrace">
                      <div class="trace-item" v-for="(t, ti) in m.trace" :key="ti">
                        <span class="trace-seq">{{ t.seq || (ti + 1) }}</span>
                        <div>
                          <span class="trace-name">{{ t.name }}</span>
                          <span class="trace-detail"> · {{ t.detail }}</span>
                        </div>
                      </div>
                    </div>
                  </div>

                  <!-- 权限缺失提示气泡 -->
                  <div v-if="m.notice" class="notice-bubble danger">
                    <div class="nt-title">🔒 {{ m.notice.title || '部分参考资料因权限受限无法展示' }}</div>
                    <div>{{ m.notice.message }}</div>
                    <div v-if="m.notice.documents && m.notice.documents.length" class="mt8 small">
                      涉及知识单元：<b v-for="(d, di) in m.notice.documents" :key="d">《{{ d }}》{{ di < m.notice.documents.length - 1 ? '、' : '' }}</b>
                    </div>
                  </div>

                  <!-- 正文 -->
                  <div class="flex-between mb8" v-if="m.status">
                    <span class="tag" :class="statusMeta(m.status)[0]">{{ statusMeta(m.status)[1] }}</span>
                    <span class="small muted mono" v-if="m.latencyMs">
                      {{ m.latencyMs }}ms · {{ m.usage ? m.usage.totalTokens : 0 }} tokens
                    </span>
                  </div>
                  <kh-md :content="m.content" />
                  <span v-if="m.streaming" class="caret"></span>

                  <!-- 引用溯源卡片 -->
                  <div v-if="m.citations && (m.citations.allowed.length || m.citations.blocked.length)" class="cite-list">
                    <div class="cite-title">
                      📎 知识引用溯源
                      <span class="tag tag-primary">{{ m.citations.allowed.length }} 条可用</span>
                      <span class="tag tag-danger" v-if="m.citations.blocked.length">{{ m.citations.blocked.length }} 条受限</span>
                    </div>
                    <div class="cite-grid">
                      <div v-for="c in m.citations.allowed" :key="c.chunkId" class="cite-card"
                           @mouseenter="hoverCite = c.chunkId" @mouseleave="hoverCite = null">
                        <div><span class="cite-idx">{{ c.index }}</span><span class="cite-doc">《{{ c.documentTitle }}》</span></div>
                        <div class="cite-meta">
                          <span class="mono">{{ c.documentCode }}</span>
                          <span v-if="c.heading">· {{ c.heading }}</span>
                        </div>
                        <div class="cite-excerpt">{{ c.excerpt }}</div>
                        <div class="cite-meta">
                          <span>相关性 <b class="cite-score">{{ ((c.relevance || c.score) * 100).toFixed(0) }}%</b></span>
                          <span>向量 {{ ((c.vectorScore || 0) * 100).toFixed(0) }}%</span>
                          <span>关键词 {{ ((c.keywordCoverage || 0) * 100).toFixed(0) }}%</span>
                        </div>
                        <div class="cite-pop" v-if="hoverCite === c.chunkId">
                          <div class="pop-head">📄 引用详情 · 《{{ c.documentTitle }}》</div>
                          <div class="pop-row"><span>知识单元编号</span><b class="mono">{{ c.documentCode }}</b></div>
                          <div class="pop-row"><span>所属分类</span><b>{{ c.category || '—' }}</b></div>
                          <div class="pop-row"><span>切片章节</span><b>{{ c.heading || '—' }}</b></div>
                          <div class="pop-row"><span>融合得分 / 绝对相关性</span><b class="mono">{{ c.score }} / {{ c.relevance }}</b></div>
                          <div class="pop-row"><span>向量 / 关键词覆盖率</span><b class="mono">{{ c.vectorScore }} / {{ c.keywordCoverage }}</b></div>
                          <div class="pop-row"><span>鉴权判定</span><b>{{ c.aclReason || '命中授权' }}</b></div>
                          <div class="pop-row"><span>切片 ID</span><b class="mono">{{ String(c.chunkId).slice(-10) }}</b></div>
                        </div>
                      </div>
                      <div v-for="c in m.citations.blocked" :key="c.chunkId" class="cite-card denied">
                        <div><span class="cite-idx">{{ c.index }}</span><span class="cite-doc">《{{ c.documentTitle }}》</span></div>
                        <div class="cite-meta"><span class="mono">{{ c.documentCode }}</span></div>
                        <div class="citation-excerpt small" style="margin-top:6px;color:#a3243a">
                          🚫 无权查阅：{{ c.aclReason }}
                        </div>
                        <div class="cite-meta"><span>该知识单元正文已按数据权限强制屏蔽，不参与回答生成</span></div>
                      </div>
                    </div>
                  </div>

                  <!-- 底部操作 -->
                  <div class="flex mt12" style="gap:8px" v-if="!m.streaming && m.content">
                    <button class="btn btn-xs" @click="copyAnswer(m)">复制回答</button>
                    <span class="small muted" v-if="m.provider">生成引擎：{{ m.provider }}</span>
                    <span class="small muted" v-if="m.warning">· ⚠️ {{ m.warning }}</span>
                  </div>
                </template>
                <div class="msg-time">{{ fmtTime(m.time) }}</div>
              </div>
            </div>
          </div>

          <!-- 输入区 -->
          <div class="chat-input-wrap">
            <div class="suggest-chips" v-if="messages.length && !streaming">
              <span class="chip" v-for="s in suggestions.slice(0, 4)" :key="s.question" @click="send(s.question)">{{ s.question }}</span>
            </div>
            <div class="chat-input-box">
              <textarea class="chat-input" ref="inputRef" v-model="input" rows="1"
                        :placeholder="canAsk ? '请输入您的业务咨询问题，Enter 发送 / Shift+Enter 换行（回答将置于您的数据权限范围内）' : '当前角色无 AI 问答权限'"
                        :disabled="!canAsk || streaming" @keydown="onKeydown"></textarea>
              <button v-if="streaming" class="btn btn-danger" @click="stop">停止</button>
              <button v-else class="btn btn-primary" :disabled="!input.trim() || !canAsk" @click="send()">发送</button>
            </div>
            <div class="small muted mt8">
              ⚖️ 回答仅基于您有权访问的知识单元生成；如存在相关但无权查阅的制度，系统会明确提示权限受限而非越权作答。
            </div>
          </div>
        </div>

        <!-- ============ 数据权限自检抽屉 ============ -->
        <kh-drawer v-model="permPanel" title="我的数据权限自检" size="wide">
          <div v-if="myPerms">
            <div class="card" style="box-shadow:none">
              <div class="card-body">
                <div class="grid grid-2">
                  <div>
                    <div class="label">当前身份</div>
                    <div class="mt8"><b>{{ myPerms.context.displayName }}</b></div>
                    <div class="small muted mt8">所属部门：{{ myPerms.context.departmentName || '未分配' }}</div>
                    <div class="small muted">角色：{{ (myPerms.context.roleNames || []).join('、') || '无' }}</div>
                    <div class="small muted">部门继承链：{{ (myPerms.context.departmentChain || []).join(' → ') || '—' }}</div>
                  </div>
                  <div>
                    <div class="label">可达知识单元</div>
                    <div class="mt8" style="font-size:24px;font-weight:800;color:var(--c-primary)">
                      {{ myPerms.stats.reachable }} <span class="muted" style="font-size:14px">/ {{ myPerms.stats.totalDocuments }}</span>
                    </div>
                    <div class="small muted mt8">
                      其中 {{ myPerms.stats.blocked }} 个知识单元因数据权限不可访问，
                      可访问的知识单元权限实体类型：{{ (myPerms.stats.otherSubjectTypes || []).join('、') || '—' }}
                    </div>
                  </div>
                </div>
              </div>
            </div>
            <div class="card" style="box-shadow:none">
              <div class="card-head"><div class="card-title" style="font-size:13px"><span class="dot"></span>可访问知识单元清单</div></div>
              <div class="card-body" style="padding:0">
                <div class="table-wrap">
                  <table class="tb">
                    <thead><tr><th>知识单元</th><th>编号</th><th>放行依据</th></tr></thead>
                    <tbody>
                      <tr v-for="d in myPerms.reachable" :key="d.id">
                        <td>{{ d.title }}</td>
                        <td class="mono small">{{ d.code }}</td>
                        <td><span class="tag tag-success">{{ d.reason }}</span></td>
                      </tr>
                      <tr v-if="!myPerms.reachable.length"><td colspan="3"><kh-empty text="当前身份无任何可访问知识单元" /></td></tr>
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          </div>
          <div v-else class="center muted" style="padding:40px">加载中…</div>
        </kh-drawer>
      </div>`,
  };
})();
