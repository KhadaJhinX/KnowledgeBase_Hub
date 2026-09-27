"""任务型多轮对话引擎 —— 课件第十三章「电商小二」的 Slot + Flow 编排落地。

对话三分流（与课件一致）：

    ① 任务流程   ：步骤稳定、需逐步收集信息并执行动作（申请权限 / 反馈缺失 / 建议沉淀）
    ② 信息检索   ：走原有的 RAG 链路（本项目主体能力）
    ③ 闲聊       ：走内置寒暄兜底

核心概念对齐课件：

    DialogueState  每个用户一份完整对话状态，序列化为 JSON 存在库里（跨请求继续）
      ├─ shared    全局状态（聚焦对象、最近意图、轮数）
      └─ tasks     active（当前任务）+ paused（挂起可恢复的任务）
    TaskInstance   一次任务执行：task_id / flow_id / step_id / slots
    Flow           一条业务流程：triggers + slots（含 prompt / 校验）+ action
    Slot           槽位：collect 阶段逐个收集，支持 required / 类型校验 / 默认值

与 LangGraph 的关系（见 flowgraph.py）：
    本模块是**零依赖自研状态机**（Node = 收集槽位 / 校验 / 执行动作，Edge = 条件跳转，
    Checkpoint = 每次落库）。`engine=langgraph` 时会改用 LangGraph 的 StateGraph
    编译同一份 Flow 定义来驱动，行为一致；未安装 langgraph 时自动回退自研引擎。

业务闭环：任务收尾不是"假装完成"，而是落到真实数据 ——
    申请权限 → service_requests 工单 + 审计日志
    反馈缺失 → 知识缺口清单（gap.record_gap）
    建议沉淀 → FAQ 候选（待知识管理员审核）
"""

import json
import re

from .. import config, db
from ..core.security import now_iso, uid
from ..core.text import safe_json_parse

_MISSING = object()  # 哨兵：区分「未传 value」与「传了 None」

NUM = re.compile(r"\d+")
BOOK = re.compile(r"《([^》]+)》")
CANCEL = re.compile(r"(取消|退出|算了|不(用|需要)了|放弃|停止)")


# ------------------------------------------------------------------ 内置流程
BUILTIN_FLOWS = [
    {
        "id": "access_request",
        "name": "申请知识查阅权限",
        "description": "为当前无权查阅的知识单元提交授权申请，由知识管理员审批",
        "triggers": [
            "申请权限",
            "申请查阅",
            "我要申请",
            "权限申请",
            "申请访问",
            "开通权限",
            "申请看",
        ],
        "slots": [
            {
                "name": "doc",
                "label": "知识单元",
                "extract": "doc",
                "required": True,
                "prompt": "请问要申请查阅哪个知识单元？可以说名称关键词，例如「高管薪酬」。",
            },
            {
                "name": "reason",
                "label": "申请事由",
                "extract": "text",
                "required": True,
                "prompt": "请说明申请事由（会一并提交给知识管理员，例如「配合年度审计」）。",
            },
            {
                "name": "days",
                "label": "使用天数",
                "extract": "int",
                "required": False,
                "default": "7",
                "prompt": "期望使用多少天？直接回复数字即可（默认 7 天）。",
            },
        ],
        "action": "request_access",
        "doneTemplate": "已提交《{doc}》的查阅申请，事由：{reason}，期望使用 {days} 天。\n\n"
        "工单号 `{ticketId}`，知识管理员会在 1 个工作日内处理，"
        "审批结果可在「组织架构」页联系管理员查询。",
    },
    {
        "id": "gap_report",
        "name": "反馈知识缺失",
        "description": "把没查到的知识记录为缺口，驱动知识库补充",
        "triggers": [
            "没有找到",
            "查不到",
            "缺少",
            "知识缺失",
            "没有相关资料",
            "补充文档",
            "没有这个",
            "找不到",
        ],
        "slots": [
            {
                "name": "topic",
                "label": "缺少的知识",
                "extract": "text",
                "required": True,
                "prompt": "请问缺少哪方面的知识？请简单描述（例如「海外出差的补贴标准」）。",
            },
        ],
        "action": "report_gap",
        "doneTemplate": "已记录知识缺口：{topic}。\n\n"
        "该条目已加入「知识缺口清单」，知识管理员会据此评估补充文档，"
        "补充完成后该问题即可正常检索到。",
    },
    {
        "id": "faq_suggest",
        "name": "建议沉淀为标准问答",
        "description": "把高频问题建议沉淀为平台 FAQ，经审核后毫秒级直出",
        "triggers": [
            "沉淀为faq",
            "沉淀为标准",
            "建议收录",
            "加入faq",
            "沉淀为常见问题",
        ],
        "slots": [
            {
                "name": "question",
                "label": "问题",
                "extract": "text",
                "required": True,
                "prompt": "请给出建议沉淀的问题原文。",
            },
            {
                "name": "answer",
                "label": "标准答案",
                "extract": "text",
                "required": True,
                "prompt": "请给出该问题的标准答案要点。",
            },
        ],
        "action": "suggest_faq",
        "doneTemplate": "已提交 FAQ 沉淀建议。\n\n"
        "问题：{question}\n\n该建议进入「知识沉淀」的候选列表，"
        "知识管理员审核通过后将发布为标准问答，后续命中可直接毫秒级返回。",
    },
]


def settings():
    saved = (db.get_setting("rag", None) or {}).get("dialogue") or {}
    out = dict(config.DIALOGUE)
    for k, v in saved.items():
        if k in out:
            out[k] = v
    return out


def enabled():
    return bool(settings().get("enabled"))


def engine_of():
    """实际使用的引擎：auto=有 langgraph 就用，否则自研；失败一律回退自研。"""
    want = (settings().get("engine") or "auto").lower()
    if want == "langgraph":
        return "langgraph" if _langgraph_ready() else "builtin"
    if want == "builtin":
        return "builtin"
    return "langgraph" if _langgraph_ready() else "builtin"


def _langgraph_ready():
    try:
        from . import flowgraph

        return flowgraph.available()
    except Exception:
        return False


# ------------------------------------------------------------------ 流程定义
_FLOW_FILE = config.ROOT / "config" / "flows.yaml"
_extra_flows = None


def all_flows():
    """内置流程 + 可选的外部 YAML 流程（config/flows.yaml）。"""
    global _extra_flows
    flows = list(BUILTIN_FLOWS)
    if _extra_flows is None:
        _extra_flows = []
        try:
            if _FLOW_FILE.exists():
                import yaml

                data = yaml.safe_load(_FLOW_FILE.read_text(encoding="utf-8")) or []
                if isinstance(data, list):
                    _extra_flows = [
                        f for f in data if isinstance(f, dict) and f.get("id")
                    ]
        except Exception:
            _extra_flows = []
    return flows + _extra_flows


def get_flow(flow_id):
    for f in all_flows():
        if f.get("id") == flow_id:
            return f
    return None


def match_trigger(text):
    """用户输入是否命中某条流程的触发词。"""
    t = str(text or "")
    low = t.lower()
    for f in all_flows():
        for trig in f.get("triggers") or []:
            if str(trig).lower() in low:
                return f
    return None


# ------------------------------------------------------------------ 状态存取
def _blank_state():
    return {
        "shared": {"focusedObject": None, "lastIntent": None, "turns": 0},
        "tasks": {"active": None, "paused": []},
    }


def load_state(user_id):
    row = db.get("SELECT state FROM dialogue_states WHERE user_id=?", user_id)
    if not row:
        return _blank_state()
    st = safe_json_parse(row["state"], None)
    if not isinstance(st, dict):
        return _blank_state()
    st.setdefault("shared", {})
    st.setdefault("tasks", {"active": None, "paused": []})
    st["tasks"].setdefault("active", None)
    st["tasks"].setdefault("paused", [])
    return st


def save_state(user_id, state):
    db.run(
        "INSERT INTO dialogue_states(user_id, state, updated_at) VALUES(?,?,?) "
        "ON CONFLICT(user_id) DO UPDATE SET state=excluded.state, updated_at=excluded.updated_at",
        user_id,
        json.dumps(state, ensure_ascii=False),
        now_iso(),
    )


def clear_state(user_id):
    db.run("DELETE FROM dialogue_states WHERE user_id=?", user_id)


# ------------------------------------------------------------------ 槽位抽取
def _extract_doc(text):
    m = BOOK.search(text or "")
    if m:
        return m.group(1).strip()
    try:
        docs = db.all_rows("SELECT id, title FROM documents")
    except Exception:
        return None
    for d in docs:
        title = d["title"] or ""
        core = re.split(r"[（(]", title)[0].strip()
        if not core:
            continue
        # 正向：用户说了完整名称（"高管薪酬与股权激励细则"）
        if core in text or title in text:
            return title
        # 反向：用户只说了名称片段（"高管薪酬" ⊂ "高管薪酬与股权激励细则"），
        # 要求片段不少于 3 字，避免"制度""规定"这类泛词误命中
        if len(text.strip()) >= 3 and text.strip() in core:
            return title
    return None


def _extract_option(text, options):
    for o in options or []:
        if str(o) and str(o) in (text or ""):
            return str(o)
    return None


def extract_slot(slot, text, flow=None):
    """从用户输入里抽取槽位值。抽不到返回 None（由调用方决定是否追问）。"""
    kind = slot.get("extract") or "text"
    if kind == "doc":
        return _extract_doc(text)
    if kind == "int":
        m = NUM.search(text or "")
        return m.group(0) if m else None
    if kind == "option":
        return _extract_option(text, slot.get("options"))
    # text：去掉触发词后的整句
    s = (text or "").strip()
    for trig in (flow or {}).get("triggers") or []:
        s = s.replace(str(trig), "")
    s = re.sub(r"\s+", " ", s).strip(" ，,。.、")
    return s or (text or "").strip()


def validate_slot(slot, value):
    """校验槽位值。返回 (ok, message)。"""
    v = "" if value is None else str(value).strip()
    if slot.get("required") and not v:
        return False, f"{slot.get('label') or slot['name']}不能为空，请重新提供。"
    kind = slot.get("extract")
    if v and kind == "int":
        if not NUM.fullmatch(v):
            return (
                False,
                f"{slot.get('label') or slot['name']}需要是数字，请直接回复天数（例如 7）。",
            )
        n = int(v)
        lo, hi = int(slot.get("min") or 1), int(slot.get("max") or 365)
        if n < lo or n > hi:
            return False, f"{slot.get('label') or slot['name']}应在 {lo}~{hi} 之间。"
    if v and slot.get("maxLen") and len(v) > int(slot["maxLen"]):
        return (
            False,
            f"{slot.get('label') or slot['name']}过长，请精简到 {slot['maxLen']} 字以内。",
        )
    return True, ""


# ------------------------------------------------------------------ 动作
def _action_request_access(user, slots, ctx):
    from . import acl

    ticket = uid("req")
    payload = {
        "doc": slots.get("doc"),
        "reason": slots.get("reason"),
        "days": slots.get("days") or "7",
        "ticketId": ticket,
    }
    db.run(
        "INSERT INTO service_requests(id,user_id,type,payload,status,created_at,updated_at) "
        "VALUES(?,?,?,?,?,?,?)",
        ticket,
        user["id"],
        "access_request",
        json.dumps(payload, ensure_ascii=False),
        "pending",
        now_iso(),
        now_iso(),
    )
    try:
        acl.write_audit(user, "dialogue", "access-request", ticket, payload)
    except Exception as e:
        # 审计写入失败不阻断工单创建，但必须留痕 —— 静默 pass 会丢掉操作记录
        print("[dialogue] 审计写入失败：", e)
    return {"ticketId": ticket}


def _action_report_gap(user, slots, ctx):
    from . import gap

    topic = str(slots.get("topic") or "").strip()
    res = gap.record_gap(
        question=topic,
        department_id=(ctx or {}).get("departmentId"),
        user_id=user["id"],
        score=0,
        reason="dialogue_report",
    )
    return {"gapId": (res or {}).get("id") if isinstance(res, dict) else None}


def _action_suggest_faq(user, slots, ctx):
    q = str(slots.get("question") or "").strip()
    a = str(slots.get("answer") or "").strip()
    cid = uid("cand")
    db.run(
        "INSERT INTO faq_candidates(id,cluster_key,question,sample_questions,answer,freq,confidence,"
        "status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
        cid,
        f"dialogue:{cid}",
        q,
        json.dumps([q], ensure_ascii=False),
        a,
        1,
        0.6,
        "pending",
        now_iso(),
        now_iso(),
    )
    return {"candidateId": cid}


ACTIONS = {
    "request_access": _action_request_access,
    "report_gap": _action_report_gap,
    "suggest_faq": _action_suggest_faq,
}


def run_action(flow, user, slots, ctx):
    fn = ACTIONS.get(flow.get("action"))
    if not fn:
        return {}
    try:
        return fn(user, slots, ctx) or {}
    except Exception as e:
        return {"error": str(e)}


# ------------------------------------------------------------------ 主入口
def handle(user, text, conversation_id=None, ctx=None):
    """处理一条用户消息。返回 None 表示不是任务型对话（交给检索链路）。

    @returns {'handled': True, 'reply': str, 'flowId', 'slots', 'status', 'engine'}
    """
    if not enabled():
        return None
    text = str(text or "").strip()
    if not text:
        return None
    user_id = user["id"] if isinstance(user, dict) else str(user)
    state = load_state(user_id)
    state["shared"]["turns"] = int(state["shared"].get("turns") or 0) + 1

    active = state["tasks"].get("active")
    engine = engine_of()

    # ---- 取消 / 退出
    if active and CANCEL.search(text):
        state["tasks"]["active"] = None
        save_state(user_id, state)
        return {
            "handled": True,
            "status": "cancelled",
            "engine": engine,
            "reply": f"已取消当前「{active.get('flowName') or '任务'}」。若需要办理其他业务，随时告诉我。",
        }

    # ---- 续接已有任务
    if active:
        # 任务进行中又说出**另一条**流程的触发词 → 挂起当前任务，切换到新任务
        # （课件：同一时刻最多一个活动任务，其余进入 paused 且进度保留）
        switch_to = match_trigger(text)
        if switch_to and switch_to.get("id") != active.get("flowId"):
            result = _start_task(user, state, switch_to, text, ctx, engine)
            save_state(user_id, state)
            return result
        result = _continue_task(user, state, active, text, ctx, engine)
        if result is None:  # 让位给检索链路：本轮按咨询处理，任务原样保留
            state["shared"]["lastIntent"] = "consult"
        save_state(user_id, state)
        return result

    # ---- 命中触发词则开启新任务
    flow = match_trigger(text)
    if not flow:
        state["shared"]["lastIntent"] = "consult"
        save_state(user_id, state)
        return None

    result = _start_task(user, state, flow, text, ctx, engine)
    save_state(user_id, state)
    return result


def _start_task(user, state, flow, text, ctx, engine):
    slots = {}
    # 用开场的这句话尝试预填第一个槽位（"我要申请《高管薪酬》的权限" 可直接填出 doc）
    first = (flow.get("slots") or [{}])[0]
    if first:
        v = extract_slot(first, text, flow)
        if v:
            ok, _ = validate_slot(first, v)
            if ok:
                slots[first["name"]] = v
    instance = {
        "taskId": uid("task"),
        "flowId": flow["id"],
        "flowName": flow.get("name") or flow["id"],
        "stepId": 0,
        "slots": slots,
        "createdAt": now_iso(),
    }
    # 已有活动任务则挂起（课件：同一时刻最多一个活动任务，其余进入 paused 可恢复）
    cur = state["tasks"].get("active")
    if cur:
        paused = state["tasks"].get("paused") or []
        paused.insert(0, cur)
        state["tasks"]["paused"] = paused[: int(settings().get("maxPaused") or 5)]
    state["tasks"]["active"] = instance
    state["shared"]["lastIntent"] = "task"

    nxt = _next_missing(flow, slots)
    if nxt is None:
        return _finish(user, state, flow, instance, ctx, engine)
    reply = f"好的，我来帮您办理「{flow.get('name')}」。\n\n{_prompt_of(nxt)}"
    return {
        "handled": True,
        "status": "collecting",
        "flowId": flow["id"],
        "engine": engine,
        "slots": slots,
        "reply": reply,
    }


def _continue_task(user, state, instance, text, ctx, engine):
    flow = get_flow(instance.get("flowId"))
    if not flow:
        state["tasks"]["active"] = None
        return {
            "handled": True,
            "status": "aborted",
            "engine": engine,
            "reply": "原任务对应的流程已不存在，已结束该任务。请重新说明您的需求。",
        }

    slots = instance.get("slots") or {}
    nxt = _next_missing(flow, slots)
    if nxt is None:
        return _finish(user, state, flow, instance, ctx, engine)

    # LangGraph 引擎：用 StateGraph 驱动同一条 Flow（失败自动回退自研逻辑）
    if engine == "langgraph":
        try:
            from . import flowgraph

            got = flowgraph.step(flow, instance, text, user, ctx)
            if got:
                instance["slots"] = got["slots"]
                if got["status"] == "done":
                    return _finish(
                        user,
                        state,
                        flow,
                        instance,
                        ctx,
                        engine,
                        preset_reply=got["reply"],
                    )
                return {
                    "handled": True,
                    "status": "collecting",
                    "flowId": flow["id"],
                    "engine": engine,
                    "slots": got["slots"],
                    "reply": got["reply"],
                }
        except Exception:
            pass  # 任何异常都回退自研引擎，保证对话不中断

    value = extract_slot(nxt, text, flow)
    if should_yield(nxt, text, value):
        return None

    ok, msg = validate_slot(nxt, value)
    if not ok:
        if _looks_like_consult(text):
            return None
        return {
            "handled": True,
            "status": "collecting",
            "flowId": flow["id"],
            "engine": engine,
            "slots": slots,
            "reply": f"{msg}\n\n{_prompt_of(nxt)}",
        }
    slots[nxt["name"]] = value
    instance["slots"] = slots

    nxt2 = _next_missing(flow, slots)
    instance["stepId"] = _index_of(flow, nxt2) if nxt2 else len(flow.get("slots") or [])
    if nxt2 is None:
        return _finish(user, state, flow, instance, ctx, engine)
    return {
        "handled": True,
        "status": "collecting",
        "flowId": flow["id"],
        "engine": engine,
        "slots": slots,
        "reply": _prompt_of(nxt2),
    }


def _finish(user, state, flow, instance, ctx, engine, preset_reply=None):
    slots = dict(instance.get("slots") or {})
    # 未填的可选槽位用默认值补齐
    for s in flow.get("slots") or []:
        if not slots.get(s["name"]) and s.get("default") is not None:
            slots[s["name"]] = s["default"]
    if preset_reply:
        # LangGraph 引擎已在其 action 节点里执行过业务动作，这里不再重复执行
        merged, result = slots, {}
    else:
        result = run_action(flow, user, slots, ctx)
        merged = {**slots, **result}

    # 任务结束：尝试恢复一个挂起任务
    state["tasks"]["active"] = None
    paused = state["tasks"].get("paused") or []
    resume_hint = ""
    if paused:
        state["tasks"]["active"] = paused.pop(0)
        state["tasks"]["paused"] = paused
        resume_hint = (
            "\n\n（已回到此前挂起的「"
            f"{state['tasks']['active'].get('flowName')}」，"
            "可继续刚才的办理。）"
        )

    if preset_reply:
        reply = preset_reply
    else:
        tpl = flow.get("doneTemplate") or "已为您完成「{name}」。"
        try:
            reply = tpl.format(**{**merged, "name": flow.get("name") or flow["id"]})
        except Exception:
            reply = f"已为您完成「{flow.get('name') or flow['id']}」。"
    if result.get("error"):
        reply += f"\n\n⚠️ 业务动作执行异常：{result['error']}"
    return {
        "handled": True,
        "status": "done",
        "flowId": flow["id"],
        "engine": engine,
        "slots": merged,
        "reply": reply + resume_hint,
    }


def _next_missing(flow, slots):
    for s in flow.get("slots") or []:
        if not (slots or {}).get(s["name"]):
            return s
    return None


def _index_of(flow, slot):
    for i, s in enumerate(flow.get("slots") or []):
        if s.get("name") == (slot or {}).get("name"):
            return i
    return 0


# 只保留疑问词，不收"标准 / 流程 / 规定"这类名词 —— 后者在知识库语境里太常见，
# 会把"海外出差的补贴标准"这类正常的槽位回答误判成咨询。
CONSULT_HINT = re.compile(r"(怎么|如何|多少|什么|哪些|为什么|是不是|能否|几天|几个)")


def _looks_like_consult(text):
    """是否像知识咨询而非槽位回答。用于判断该不该把这一轮让回检索链路。"""
    t = str(text or "").strip()
    if len(t) > 40:  # 长文本多半是在描述事由，不像追问知识
        return False
    if "？" in t or "?" in t:
        return True
    return bool(CONSULT_HINT.search(t))


def should_yield(slot, text, value=_MISSING):
    """本轮是否该让位给检索链路 —— 用户像在**问知识**，而不是在回答当前槽位。

    让位后任务原样保留（不丢、不结束），检索答案末尾还会提示用户回来继续。
    这条规则同时被自研引擎与 LangGraph 引擎使用，保证两条路径行为一致。

    两类槽位判断方式不同：
      · 自由文本槽位（text）：抽出来必然是整句，无法用"抽不到"判断，只能看语义
      · 结构化槽位（doc / int / option）：先试抽，抽到了就是槽位值，抽不到再看语义
    """
    if not _looks_like_consult(text):
        return False
    if (slot or {}).get("extract") == "text":
        return True
    if value is _MISSING:
        value = extract_slot(slot, text)
    return value is None


def active_hint(user_id):
    """有进行中的任务时，给知识咨询答案追加一句"任务还在等你"的提示。"""
    if not enabled():
        return None
    st = load_state(user_id)
    active = (st.get("tasks") or {}).get("active")
    if not active:
        return None
    flow = get_flow(active.get("flowId"))
    nxt = _next_missing(flow or {}, active.get("slots") or {})
    tail = f"\n\n{_prompt_of(nxt)}" if nxt else ""
    return (
        f"\n\n---\n\n💡 您还有一个「{active.get('flowName') or '任务'}」在办理中，"
        f"回复内容即可继续{tail}"
    )


def _prompt_of(slot):
    extra = ""
    if slot.get("default"):
        extra = f"（可直接回复，默认 {slot['default']}）"
    return f"**{slot.get('label') or slot['name']}**：{slot.get('prompt') or '请提供'}{extra}"


# ------------------------------------------------------------------ 对外查询
def list_requests(user_id=None, status=None, limit=50):
    cond, params = [], []
    if user_id:
        cond.append("user_id = ?")
        params.append(user_id)
    if status:
        cond.append("status = ?")
        params.append(status)
    where = (" WHERE " + " AND ".join(cond)) if cond else ""
    return db.all_rows(
        f"SELECT * FROM service_requests{where} ORDER BY created_at DESC LIMIT ?",
        *params,
        int(limit),
    )


def describe():
    st = settings()
    return {
        "enabled": bool(st.get("enabled")),
        "engine": st.get("engine"),
        "activeEngine": engine_of(),
        "langgraphAvailable": _langgraph_ready(),
        "flows": [
            {
                "id": f["id"],
                "name": f.get("name"),
                "description": f.get("description"),
                "triggers": f.get("triggers") or [],
                "slots": [s["name"] for s in (f.get("slots") or [])],
                "action": f.get("action"),
            }
            for f in all_flows()
        ],
    }
