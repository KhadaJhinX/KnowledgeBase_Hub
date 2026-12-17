"""LangGraph 适配层 —— 用 LangGraph 的 StateGraph 驱动同一份 Slot/Flow 定义。

为什么要这一层：
    课件第十章讲 LangGraph、第十三章讲 Slot + Flow 编排。本项目为了保持
    「零依赖、断网可跑」，默认用自研状态机（dialogue.py）驱动流程；
    但自研不等于排斥框架 —— 这里把同一份 Flow 定义编译成 LangGraph 的
    StateGraph，让流程在「装了 langgraph 的环境」里由 LangGraph 实际执行，
    行为与自研引擎保持一致（节点、条件边、结束条件一一对应）。

节点映射（自研引擎 ←→ LangGraph）：
    收集槽位 collect  → node 'collect'（抽取 + 校验，失败则原地返回追问）
    条件跳转          → add_conditional_edges（校验失败 / 还有缺失 / 已收齐）
    执行动作 action   → node 'action'（落到真实业务：工单 / 缺口 / FAQ 候选）
    检查点            → 由 dialogue.py 每轮落库（跨请求恢复，相当于 Checkpointer）

未安装 langgraph 时 available() 返回 False，引擎自动回退自研实现，功能不受影响。
"""

from typing import Any

from .dialogue import (
    _next_missing,
    _prompt_of,
    extract_slot,
    run_action,
    should_yield,
    validate_slot,
)


def available():
    try:
        import langgraph  # noqa: F401

        return True
    except Exception:
        return False


class FlowState(dict[str, Any]):
    """LangGraph state：槽位字典 + 当前待收集槽位 + 输出回复 + 状态。"""


def _make_nodes(flow, user, ctx):
    def collect(state):
        """抽取并校验当前待收集槽位。失败时直接给出追问（本轮结束）。"""
        slots = dict(state.get("slots") or {})
        text = state.get("text") or ""
        slot = state.get("pending")
        if slot is None:
            return {**state, "slots": slots, "status": "ok"}
        value = extract_slot(slot, text, flow)
        ok, msg = validate_slot(slot, value)
        if not ok:
            return {
                **state,
                "slots": slots,
                "status": "invalid",
                "reply": f"{msg}\n\n{_prompt_of(slot)}",
            }
        slots[slot["name"]] = value
        return {**state, "slots": slots, "status": "ok"}

    def advance(state):
        """收齐则转交 action；否则给出下一个槽位的追问并等待下一轮输入。"""
        slots = state.get("slots") or {}
        nxt = _next_missing(flow, slots)
        if nxt is None:
            return {**state, "pending": None, "stage": "action"}
        return {
            **state,
            "pending": nxt,
            "stage": "collect",
            "reply": _prompt_of(nxt),
            "status": "collecting",
        }

    def action(state):
        slots = dict(state.get("slots") or {})
        for s in flow.get("slots") or []:
            if not slots.get(s["name"]) and s.get("default") is not None:
                slots[s["name"]] = s["default"]
        result = run_action(flow, user, slots, ctx) or {}
        merged = {**slots, **result}
        tpl = flow.get("doneTemplate") or "已为您完成「{name}」。"
        try:
            reply = tpl.format(**{**merged, "name": flow.get("name") or flow["id"]})
        except Exception:
            reply = f"已为您完成「{flow.get('name') or flow['id']}」。"
        return {**state, "slots": merged, "status": "done", "reply": reply}

    return collect, advance, action


def compile_graph(flow, user, ctx):
    """把一条 Flow 编译成可执行的 LangGraph 图。"""
    from langgraph.graph import END, START, StateGraph

    collect, advance, action = _make_nodes(flow, user, ctx)

    # 一轮用户输入的处理路径：collect →（校验失败）END｜→ advance →（收齐）action → END
    #                                                    └→（还有缺失）END（返回下一个追问）
    g = StateGraph(FlowState)
    g.add_node("collect", collect)
    g.add_node("advance", advance)
    g.add_node("action", action)
    g.add_edge(START, "collect")
    g.add_conditional_edges(
        "collect",
        lambda s: END if s.get("status") == "invalid" else "advance",
        {"advance": "advance", END: END},
    )
    g.add_conditional_edges(
        "advance",
        lambda s: "action" if s.get("stage") == "action" else END,
        {"action": "action", END: END},
    )
    g.add_edge("action", END)
    return g.compile()


def step(flow, instance, text, user, ctx=None):
    """用 LangGraph 执行一步：返回 {'slots','reply','status'}。

    与自研引擎的契约一致：
      status=collecting 表示还在收槽位，reply 是下一个追问；
      status=done 表示已收齐并执行了 action。
    """
    slots = dict(instance.get("slots") or {})
    pending = _next_missing(flow, slots)
    if pending is not None and should_yield(pending, text):
        # 用户在问知识而不是回答槽位 —— 返回 None，由 dialogue 把这一轮让给检索链路。
        # 与自研引擎共用同一条让位规则，两条路径行为一致。
        return None
    if pending is None:
        _collect, _advance, action = _make_nodes(flow, user, ctx)
        out = action(
            {"slots": slots, "text": text, "pending": None, "status": "collecting"}
        )
        return {"slots": out["slots"], "reply": out["reply"], "status": "done"}

    try:
        app = compile_graph(flow, user, ctx)
    except Exception:
        return None  # 交给调用方回退自研引擎

    state = {
        "slots": slots,
        "text": text,
        "pending": pending,
        "status": "collecting",
        "reply": "",
        "stage": "collect",
    }
    try:
        out = app.invoke(state, config={"recursion_limit": 12})
    except Exception:
        return None
    return {
        "slots": out.get("slots") or slots,
        "reply": out.get("reply") or "",
        "status": out.get("status") or "collecting",
    }
