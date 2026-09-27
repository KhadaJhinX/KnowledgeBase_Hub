"""Agent 端：AI 鉴权问答引擎。

采用「规划 -> 工具调用 -> 鉴权 -> 编排 -> 流式生成 -> 溯源 -> 落库」的显式执行链路，
每一步都通过 SSE 事件外发，便于前端展示 Agent 思考过程与鉴权明细。

工具集（Agent Tools）：
  faq_cache_lookup        FAQ 高速缓存匹配（毫秒级直出）
  hybrid_knowledge_search 混合检索（向量召回 + BM25 关键词召回 + RRF + MMR）
  acl_guard               四维数据权限鉴权过滤（global/department/role/user）
  gap_reporter            知识缺口上报（未命中 / 低置信度）

对齐 Node 参考实现 legacy-node/server/services/agent.js。取消语义由显式 abort 事件控制，
不存在 Node 版 `req.on('close')` 语义变更导致「静默空回答」的等价风险。
"""

import json
import re
import time
from datetime import datetime

from .. import config, db
from ..core.security import now_iso, uid
from . import acl, composer, dialogue, faq, gap, kg, llm, metrics, retriever

TOOLS = [
    {
        "name": "faq_cache_lookup",
        "label": "FAQ 缓存匹配",
        "desc": "命中已发布 FAQ 缓存则毫秒级直出标准答案",
    },
    {
        "name": "hybrid_knowledge_search",
        "label": "混合知识检索",
        "desc": "向量召回 + BM25 关键词召回 + RRF 融合 + MMR 重排",
    },
    {
        "name": "acl_guard",
        "label": "四维数据权限鉴权",
        "desc": "按 全局/部门/角色/个人 四维实体执行 OR 逻辑放行判定",
    },
    {
        "name": "gap_reporter",
        "label": "知识缺口上报",
        "desc": "未命中或低置信度提问入池，闭环驱动知识补全",
    },
]

# ------------------------------------------------------------ 意图识别
CHITCHAT = re.compile(
    r"^(你好|您好|hi|hello|hey|在吗|在么|早上好|下午好|晚上好|谢谢|感谢|多谢|再见|拜拜|你是谁|介绍一下你自己)",
    re.IGNORECASE,
)
META = re.compile(r"(知识库里有哪些|有哪些文档|统计|看板|多少个知识单元|系统状态)")


def classify_intent(question):
    q = str(question or "").strip()
    if len(q) <= 12 and CHITCHAT.match(q):
        return "chitchat"
    if META.search(q):
        return "meta"
    return "consult"


def rewrite_query(question, history):
    """多轮改写：短问题承接上一轮主题，提升召回。"""
    q = str(question or "").strip()
    if len(q) >= 14 or not history:
        return {"query": q, "rewritten": False}
    last_user = next((m for m in reversed(history) if m.get("role") == "user"), None)
    if not last_user or not last_user.get("content"):
        return {"query": q, "rewritten": False}
    base = str(last_user["content"])[:60]
    return {"query": f"{base} {q}", "rewritten": True, "from": base}


# ------------------------------------------------------------ 会话管理
def ensure_conversation(user_id, conversation_id, first_question):
    if conversation_id:
        c = db.get(
            "SELECT * FROM conversations WHERE id=? AND user_id=?",
            conversation_id,
            user_id,
        )
        if c:
            return c
    cid = conversation_id or uid("conv")
    now = now_iso()
    title = str(first_question or "新会话")[:28]
    db.run(
        "INSERT INTO conversations(id,user_id,title,message_count,created_at,updated_at) VALUES(?,?,?,0,?,?)",
        cid,
        user_id,
        title,
        now,
        now,
    )
    return db.get("SELECT * FROM conversations WHERE id=?", cid)


def load_history(conversation_id, rounds=None):
    if not conversation_id:
        return []
    rounds = rounds or config.RAG["resumeCtxRounds"]
    rows = db.all_rows(
        "SELECT role, content, created_at FROM messages WHERE conversation_id=? "
        "ORDER BY created_at DESC LIMIT ?",
        conversation_id,
        rounds * 2,
    )
    return [{"role": r["role"], "content": r["content"]} for r in reversed(rows)]


def append_message(conversation_id, role, content, meta=None):
    db.run(
        "INSERT INTO messages(id,conversation_id,role,content,meta,created_at) VALUES(?,?,?,?,?,?)",
        uid("msg"),
        conversation_id,
        role,
        content,
        json.dumps(meta or {}, ensure_ascii=False),
        now_iso(),
    )
    db.run(
        "UPDATE conversations SET message_count = message_count + 1, updated_at=? WHERE id=?",
        now_iso(),
        conversation_id,
    )


# ------------------------------------------------------------ Agent 主流程
def run_turn(user, ctx, question, conversation_id=None, emit=None, abort=None, at=None):
    """执行一轮 Agent 问答。emit(type, payload) 为 SSE 事件外发回调。"""
    emit = emit or (lambda _t, _p: None)
    started = time.time()
    stamp = at  # 支持回放/批量造数时回填时间戳
    trace = []

    def step(name, detail, extra=None):
        item = {
            "seq": len(trace) + 1,
            "name": name,
            "detail": detail,
            "at": int((time.time() - started) * 1000),
            **(extra or {}),
        }
        trace.append(item)
        emit("trace", item)
        return item

    def aborted():
        return abort is not None and abort.is_set()

    conv = ensure_conversation(user["id"], conversation_id, question)
    append_message(conv["id"], "user", question, {})
    history = load_history(conv["id"])[:-1]

    retrieval_ms = 0
    gen_ms = 0
    hits = []
    allowed = []
    denied = []
    search_stats = {}
    status = "ok"
    faq_hit = False
    used_faq = None

    # ---- Step 1 意图识别与规划（三分流：任务流程 / 信息检索 / 闲聊）
    intent = classify_intent(question)
    task_result = None
    if dialogue.enabled():
        try:
            task_result = dialogue.handle(user, question, conv["id"], ctx)
        except Exception as e:
            task_result = None
            step("任务流程", f"对话引擎异常，已回退检索链路：{e}", {})
    if task_result:
        intent = "task"
        status = "task"
        step(
            "意图识别",
            f"识别为「任务办理」，命中流程「{task_result.get('flowId')}」"
            f"（引擎 {task_result.get('engine')}，状态 {task_result.get('status')}）",
            {
                "tool": "dialogue_engine",
                "flowId": task_result.get("flowId"),
                "status": task_result.get("status"),
            },
        )

    intent_label = {
        "consult": "知识咨询",
        "chitchat": "寒暄闲聊",
        "meta": "平台元问题",
        "task": "任务办理",
    }[intent]
    if not task_result:
        step(
            "意图识别", f"识别为「{intent_label}」，已加载 {len(history)} 条历史上下文"
        )
    rw = rewrite_query(question, history)
    retrieval_query = rw["query"]
    if rw["rewritten"] and not task_result:
        step(
            "多轮改写", f"短问题承接上一轮主题，检索式扩写为「{retrieval_query[:40]}…」"
        )

    # ---- Step 2 工具：FAQ 缓存
    # 任务办理轮次不走 FAQ 缓存：动作（建工单 / 记缺口 / 提候选）已在对话引擎里落库，
    # 若此时被 FAQ 文案顶替，用户看到的答复与实际发生的业务动作不一致。
    cache_res = {"hit": False} if task_result else faq.match_cache(question)
    if cache_res["hit"]:
        faq_hit = True
        used_faq = cache_res["entry"]
        mode = "精确归一化" if cache_res["mode"] == "exact" else "语义近邻"
        step(
            "工具调用 · faq_cache_lookup",
            f"命中已发布 FAQ（{mode}，相似度 {cache_res['score']}），跳过向量检索与大模型生成",
            {"tool": "faq_cache_lookup", "hit": True},
        )
        status = "cache_hit"
    else:
        step(
            "工具调用 · faq_cache_lookup",
            "本轮为任务办理，由对话引擎直接应答"
            if task_result
            else "未命中 FAQ 缓存，进入混合检索链路",
            {"tool": "faq_cache_lookup", "hit": False},
        )

    # ---- Step 3 工具：混合检索（任务办理时不检索，交由对话引擎驱动）
    if not faq_hit and intent not in ("chitchat", "task"):
        t_r = time.time()
        r = retriever.hybrid_search(retrieval_query, {})
        retrieval_ms = int((time.time() - t_r) * 1000)
        hits = r["hits"]
        search_stats = r["stats"]
        step(
            "工具调用 · hybrid_knowledge_search",
            f"向量召回 {r['stats']['vectorHits']} 条 / 关键词召回 {r['stats']['keywordHits']} 条 "
            f"→ RRF 融合 {r['stats']['fusedHits']} 条 → MMR 重排保留 {len(r['hits'])} 条（耗时 {retrieval_ms}ms）",
            {"tool": "hybrid_knowledge_search", "stats": r["stats"]},
        )

        # ---- Step 4 工具：四维鉴权
        verdict = acl.filter_candidates(ctx, hits)
        allowed = verdict["allowed"]
        denied = verdict["denied"]
        step(
            "工具调用 · acl_guard",
            f"鉴权通过 {len(allowed)} 条，拦截 {len(denied)} 条｜判定依据：部门 {ctx.get('departmentName') or '未分配'}、"
            f"角色 {'、'.join(ctx.get('roleNames') or []) or '无'}｜规则：四维实体 OR 充分条件",
            {
                "tool": "acl_guard",
                "allowed": [
                    {
                        "chunkId": a["chunkId"],
                        "title": a["documentTitle"],
                        "reason": a["aclReason"],
                    }
                    for a in allowed
                ],
                "denied": [
                    {
                        "chunkId": d["chunkId"],
                        "title": d["documentTitle"],
                        "reason": d["aclReason"],
                    }
                    for d in denied
                ],
            },
        )

        # ---- Step 5 工具：知识缺口上报
        top_score = hits[0]["relevance"] if hits else 0
        if not hits:
            status = "no_hit"
            gap.record_gap(
                question,
                department_id=ctx.get("departmentId"),
                user_id=ctx.get("userId"),
                score=0,
                reason="no_hit",
            )
            step(
                "工具调用 · gap_reporter",
                "未召回任何知识切片，已写入知识缺口池（reason=no_hit）",
                {"tool": "gap_reporter", "action": "no_hit"},
            )
        elif not allowed:
            # 召回内容全部无权访问：强制拦截，不下发任何未授权正文，
            # 也不作为知识缺口（属于授权问题而非知识缺失）
            status = "permission_blocked"
            step(
                "安全拦截",
                "召回内容经四维鉴权后全部被拦截，已强制隔离，未授权正文零泄漏；"
                "该提问不计入知识缺口池",
                {"tool": "acl_guard", "action": "blocked"},
            )
        elif top_score < config.RAG["minScore"]:
            status = "no_hit"
            gap.record_gap(
                question,
                department_id=ctx.get("departmentId"),
                user_id=ctx.get("userId"),
                score=top_score,
                reason="no_hit",
            )
            step(
                "工具调用 · gap_reporter",
                f"最高绝对相关性 {top_score} 低于置信度阈值 {config.RAG['minScore']}，判定为未命中，"
                f"已写入知识缺口池",
                {"tool": "gap_reporter", "action": "no_hit"},
            )
            # 置信度不足时不得用弱相关资料强行作答，直接清空上下文
            allowed = []
        elif top_score < config.RAG["lowConfScore"]:
            status = "low_conf"
            step(
                "置信度校验",
                f"最高绝对相关性 {top_score} 处于低置信区间（阈值 {config.RAG['lowConfScore']}），"
                f"回答将附带不确定性提示",
                {},
            )

    if intent == "chitchat":
        status = "ok"
        step("寒暄分流", "非知识咨询类提问，跳过检索与鉴权，直接进行对话响应", {})

    # 任务在身时，知识咨询的答案后面追加一句"任务还在继续"的提示，
    # 避免用户办到一半被知识问答打断后就忘了还有任务。
    task_hint = None
    if intent != "task" and dialogue.enabled():
        try:
            task_hint = dialogue.active_hint(user["id"])
        except Exception:
            task_hint = None

    # ---- Step 6 提示词编排
    # 仅把「绝对相关性达到置信度阈值」的被拦截单元作为对外可见的权限提示，
    # 避免边缘弱相关命中造成无意义的权限噪声；完整拦截清单仍写入审计流水。
    notable_denied = [
        d for d in denied if (d.get("relevance") or 0) >= config.RAG["minScore"]
    ]
    citations = composer.build_citations([] if faq_hit else allowed, notable_denied)

    # 知识图谱提纯（可开关，默认关闭）：只用**已通过鉴权**的切片查图谱，
    # 保证未授权内容不会以"事实"的形式漏出 —— 与主体检索同一套权限口径。
    kg_pack = None
    if kg.enabled() and allowed:
        try:
            rows = kg.query(question, [a["chunkId"] for a in allowed])
            if rows:
                kg_pack = {"rows": rows, "text": kg.to_text(rows)}
                step(
                    "知识图谱提纯",
                    f"从已授权片段提纯出 {len(rows)} 条事实三元组，优先作为答案骨架",
                    {
                        "triples": [
                            f"{r['head']} —{r['relationCN']}→ {r['tail']}"
                            for r in rows[:4]
                        ]
                    },
                )
        except Exception as e:
            kg_pack = None
            step("知识图谱提纯", f"图谱查询失败，已忽略：{e}", {})

    if faq_hit:
        local_answer = {
            "markdown": f"该问题已沉淀为平台标准 FAQ，为您毫秒级直出标准应答：\n\n{used_faq['answer']}",
            "blocks": {},
        }
        citations["allowed"] = faq_related_citations(used_faq)
    elif intent == "task":
        local_answer = {
            "markdown": task_result.get("reply") or "已为您处理。",
            "blocks": {},
        }
    elif intent == "chitchat":
        local_answer = {"markdown": chitchat_answer(ctx), "blocks": {}}
    elif not allowed and denied:
        local_answer = {
            "markdown": blocked_answer(notable_denied if notable_denied else denied),
            "blocks": {},
        }
    elif intent == "meta":
        local_answer = {"markdown": meta_answer(), "blocks": {}}
    else:
        local_answer = composer.build_local_answer(
            question=question,
            hits=allowed,
            denied=notable_denied,
            user=ctx,
            history=history,
            kg=kg_pack,
        )

    prompt = composer.build_prompt(
        question=question,
        hits=allowed,
        denied=denied,
        history=history,
        user=ctx,
        faq=None,
        kg=kg_pack,
    )

    if task_hint and local_answer.get("markdown"):
        local_answer["markdown"] += task_hint
    step(
        "提示词编排",
        f"已授权片段 {len(allowed)} 条拼装上下文（约 {llm.estimate_tokens(prompt['userBlock'])} tokens），"
        f"并注入「严禁越权泄漏」安全约束",
        {"promptPreview": prompt["userBlock"][:600]},
    )

    # ---- Step 7 流式生成
    if citations["allowed"] or citations["blocked"]:
        emit("citations", citations)

    if notable_denied:
        emit(
            "notice",
            {
                "type": "permission",
                "level": "warning",
                "title": "部分参考资料因权限受限无法展示",
                "message": f"检测到 {len(notable_denied)} 条相关参考资料，但您当前所属部门 / 角色无权查阅，"
                f"已按四维数据权限规则强制过滤，未授权内容不会出现在回答中。",
                "documents": list(
                    dict.fromkeys(d["documentTitle"] for d in notable_denied)
                ),
            },
        )

    t_g = time.time()
    gen = llm.stream_chat(
        messages=prompt["messages"],
        fallback_text=local_answer["markdown"],
        on_delta=lambda text: emit("delta", {"text": text}),
        abort=abort,
    )
    gen_ms = int((time.time() - t_g) * 1000)
    step(
        "流式生成",
        f"大模型（{gen['provider']} / {gen['model']}）流式输出完成，耗时 {gen_ms}ms",
        {"provider": gen["provider"]},
    )

    latency = int((time.time() - started) * 1000)

    # ---- Step 8 落库与审计
    append_message(
        conv["id"],
        "assistant",
        gen["text"],
        {
            "citations": citations,
            "status": status,
            "trace": [{"name": t["name"], "detail": t["detail"]} for t in trace],
            "provider": gen["provider"],
        },
    )
    log_id = metrics.record_qa_log(
        {
            "conversationId": conv["id"],
            "userId": user["id"],
            "departmentId": ctx.get("departmentId"),
            "roleIds": ctx.get("roleIds"),
            "question": question,
            "answer": gen["text"],
            "recallIds": [h["chunkId"] for h in hits],
            "allowedIds": [a["chunkId"] for a in allowed],
            "deniedIds": [d["chunkId"] for d in denied],
            "allowedDocIds": list(dict.fromkeys(a["documentId"] for a in allowed)),
            "citations": [
                {
                    "documentId": c["documentId"],
                    "title": c["documentTitle"],
                    "score": c["score"],
                }
                for c in citations["allowed"]
            ],
            "promptTokens": (gen.get("usage") or {}).get("promptTokens", 0),
            "completionTokens": (gen.get("usage") or {}).get("completionTokens", 0),
            "latencyMs": latency,
            "retrievalMs": retrieval_ms,
            "genMs": gen_ms,
            "topScore": hits[0]["relevance"] if hits else 0,
            "status": status,
            "faqHit": faq_hit,
            "llmProvider": gen["provider"],
            "createdAt": stamp,
        }
    )
    if faq_hit and used_faq and used_faq.get("faqId"):
        faq.bump_hit(used_faq["faqId"])
    step(
        "审计落库",
        f"问答流水已记录（审计 ID {log_id}）：Token {(gen.get('usage') or {}).get('totalTokens', 0)}、"
        f"端到端 {latency}ms、状态 {status}",
        {},
    )

    done = {
        "conversationId": conv["id"],
        "messageId": log_id,
        "status": status,
        "faqHit": faq_hit,
        "usage": gen.get("usage"),
        "latencyMs": latency,
        "retrievalMs": retrieval_ms,
        "genMs": gen_ms,
        "provider": gen["provider"],
        "model": gen["model"],
        "warning": gen.get("warning"),
        "stats": {
            "recall": len(hits),
            "allowed": len(allowed),
            "denied": len(denied),
            "topScore": hits[0]["relevance"] if hits else 0,
            "relevanceThreshold": config.RAG["minScore"],
            "search": search_stats,
        },
        "citations": citations,
        "aclDecisions": (
            [
                {
                    "chunkId": a["chunkId"],
                    "documentTitle": a["documentTitle"],
                    "allowed": True,
                    "reason": a["aclReason"],
                }
                for a in allowed
            ]
            + [
                {
                    "chunkId": d["chunkId"],
                    "documentTitle": d["documentTitle"],
                    "allowed": False,
                    "reason": d["aclReason"],
                }
                for d in denied
            ]
        ),
        "trace": [
            {"seq": t["seq"], "name": t["name"], "detail": t["detail"]} for t in trace
        ],
    }
    emit("done", done)
    return done


# ------------------------------------------------------------ 特殊回答模板
def chitchat_answer(ctx):
    h = datetime.now().hour
    greet = (
        "凌晨好"
        if h < 6
        else (
            "上午好"
            if h < 12
            else ("中午好" if h < 14 else ("下午好" if h < 18 else "晚上好"))
        )
    )
    return "\n".join(
        [
            f"{greet}，**{ctx.get('displayName') or '同事'}**。我是企业知识库智能助手「知源」。",
            "",
            "当前为您加载的数据权限范围：",
            f"- **所属部门**：{ctx.get('departmentName') or '未分配'}",
            f"- **角色身份**：{'、'.join(ctx.get('roleNames') or []) or '无'}",
            "",
            "您可以直接向我提问业务制度类问题，例如：",
            "- 出差住宿费报销标准是多少？",
            "- 生鲜食品破损如何申请退款？",
            "- 年假天数如何计算？",
            "",
            "我会在**权限范围内**检索知识库并给出带引用来源的答案；若涉及您无权查阅的制度，会明确提示权限受限。",
        ]
    )


def meta_answer():
    t = metrics.totals()
    return "\n".join(
        [
            "**平台知识资产概览**",
            "",
            "| 指标 | 数量 |",
            "| --- | --- |",
            f"| 知识单元（ready） | {t['readyDocuments']} |",
            f"| 切片（Chunk） | {t['chunks']} |",
            f"| 已发布 FAQ | {t['faqPublished']} |",
            f"| 待审核 FAQ 候选 | {t['faqCandidatesPending']} |",
            f"| 待处理知识缺口 | {t['gapsOpen']} |",
            f"| 组织部门 | {t['departments']} |",
            "",
            "如需查看完整指标趋势，请前往「运营看板与数据大盘」页面。",
        ]
    )


def blocked_answer(denied):
    titles = list(dict.fromkeys(d["documentTitle"] for d in denied))
    return "\n".join(
        [
            "抱歉，**检测到与您提问相关的知识单元，但您当前所属部门 / 角色无权查阅**，因此无法为您作答。",
            "",
            f"- 被拦截知识单元：{'、'.join('《' + t + '》' for t in titles)}",
            "- 拦截依据：四维数据权限规则（全局 / 部门 / 角色 / 个人）",
            "",
            composer.build_denied_notice(denied).strip(),
            "",
            "如确有业务需要，请联系知识管理员为您的部门或角色申请该知识单元的访问授权。",
        ]
    )


def faq_related_citations(entry):
    ids = entry.get("docIds") or []
    if not ids:
        return []
    ph = ",".join("?" * len(ids))
    rows = db.all_rows(
        f"SELECT id AS documentId, title AS documentTitle, code AS documentCode, category "
        f"FROM documents WHERE id IN ({ph})",
        *ids,
    )
    return [
        {
            "index": i + 1,
            "kind": "allowed",
            "documentId": d["documentId"],
            "documentTitle": d["documentTitle"],
            "documentCode": d["documentCode"],
            "category": d["category"],
            "heading": "FAQ 标准应答",
            "score": 1,
            "vectorScore": 1,
            "keywordScore": 1,
            "excerpt": str(entry["answer"])[:120],
            "aclReason": "FAQ 缓存命中",
        }
        for i, d in enumerate(rows)
    ]
