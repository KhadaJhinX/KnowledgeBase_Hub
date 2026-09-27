"""大模型适配层（LLM Adapter）。

  - provider = local ：内置抽取式生成器（零外部依赖，离线可用），逐字流式输出
  - provider = openai：OpenAI 兼容 /chat/completions 流式接口

统一出口：stream_chat({messages, fallback_text, on_delta, abort}) =>
  {'text', 'usage', 'provider', 'model', 'warning'}

对齐 Node 参考实现 legacy-node/server/services/llm.js。取消语义改用 threading.Event：
SSE 客户端断开时由路由层 set()，逐字循环在下一帧退出，不会出现
「先 abort 后生成」导致的静默空回答（Node 版在 req/res 的 close 语义上踩过这个坑，
Python 侧用显式事件规避同一类问题）。
"""

import os
import re
import time

from .. import config, db

_PUNCT = re.compile(r"[，。；：！？\n]")


def current_config():
    s = db.get_setting("llm", None) or {}
    return {
        "provider": (s.get("provider") or config.LLM["provider"] or "local").lower(),
        "baseURL": (s.get("baseURL") or config.LLM["baseURL"]).rstrip("/"),
        "apiKey": s.get("apiKey")
        if s.get("apiKey") not in (None, "")
        else config.LLM["apiKey"],
        "model": s.get("model") or config.LLM["model"],
        "temperature": float(s["temperature"])
        if s.get("temperature") is not None
        else config.LLM["temperature"],
        "maxTokens": int(s["maxTokens"])
        if s.get("maxTokens")
        else config.LLM["maxTokens"],
        "timeoutMs": config.LLM["timeoutMs"],
    }


def estimate_tokens(text):
    """Token 估算：中文 1 字 ≈ 1 token，英文 4 字符 ≈ 1 token。"""
    s = str(text if text is not None else "")
    cjk = len(re.findall(r"[\u4e00-\u9fff]", s))
    import math

    return max(1, math.ceil(cjk + (len(s) - cjk) / 4))


def count_messages(messages):
    return sum(estimate_tokens(m.get("content")) + 4 for m in messages)


def stream_chat(messages, fallback_text="", on_delta=None, abort=None):
    """流式对话。on_delta(chunk) 为增量回调；abort 为 threading.Event。"""
    on_delta = on_delta or (lambda _t: None)
    cfg = current_config()
    prompt_tokens = count_messages(messages)

    if cfg["provider"] == "openai" and cfg["apiKey"]:
        try:
            out = _openai_stream(cfg, messages, on_delta, abort)
            completion = estimate_tokens(out["text"])
            return {
                "text": out["text"],
                "usage": {
                    "promptTokens": prompt_tokens,
                    "completionTokens": completion,
                    "totalTokens": prompt_tokens + completion,
                },
                "provider": "openai",
                "model": cfg["model"],
                "warning": None,
            }
        except Exception as e:
            if abort is not None and abort.is_set():
                raise
            local = _local_stream(fallback_text, on_delta, abort)
            return {
                "text": local["text"],
                "usage": {
                    "promptTokens": prompt_tokens,
                    "completionTokens": local["usage"]["completionTokens"],
                    "totalTokens": prompt_tokens + local["usage"]["completionTokens"],
                },
                "provider": "local-fallback",
                "model": "builtin-extractive",
                "warning": f"远端大模型调用失败（{e}），已自动降级为内置生成器",
            }

    local = _local_stream(fallback_text, on_delta, abort)
    return {
        "text": local["text"],
        "usage": {
            "promptTokens": prompt_tokens,
            "completionTokens": local["usage"]["completionTokens"],
            "totalTokens": prompt_tokens + local["usage"]["completionTokens"],
        },
        "provider": "local",
        "model": "builtin-extractive",
        "warning": None,
    }


def _openai_stream(cfg, messages, on_delta, abort):
    import json

    import httpx

    timeout = cfg["timeoutMs"] / 1000
    payload = {
        "model": cfg["model"],
        "messages": messages,
        "temperature": cfg["temperature"],
        "max_tokens": cfg["maxTokens"],
        "stream": True,
    }
    text = ""
    with httpx.stream(
        "POST",
        f"{cfg['baseURL']}/chat/completions",
        headers={
            "Content-Type": "application/json",
            "Authorization": f"Bearer {cfg['apiKey']}",
        },
        json=payload,
        timeout=timeout,
    ) as resp:
        if resp.status_code >= 400:
            detail = resp.read().decode("utf-8", "replace")[:160]
            raise RuntimeError(f"HTTP {resp.status_code} {detail}")
        buf = ""
        for raw in resp.iter_text():
            if abort is not None and abort.is_set():
                break
            buf += raw
            lines = buf.split("\n")
            buf = lines.pop()
            for line in lines:
                t = line.strip()
                if not t.startswith("data:"):
                    continue
                p = t[5:].strip()
                if p == "[DONE]":
                    continue
                try:
                    j = json.loads(p)
                    delta = ((j.get("choices") or [{}])[0].get("delta") or {}).get(
                        "content"
                    ) or ""
                    if delta:
                        text += delta
                        on_delta(delta)
                except Exception:
                    continue
    if not text.strip():
        raise RuntimeError("模型返回内容为空")
    return {"text": text}


def _local_stream(text, on_delta, abort):
    """内置生成器：按自然段落切分逐字推送，模拟打字机流式。"""
    full = str(text if text is not None else "")
    # 数据初始化 / 批量回放场景可关闭逐字延迟（KH_INSTANT_STREAM=1）
    if os.environ.get("KH_INSTANT_STREAM") == "1":
        if abort is None or not abort.is_set():
            on_delta(full)
        return {"text": full, "usage": {"completionTokens": estimate_tokens(full)}}

    pieces = []
    i = 0
    while i < len(full):
        step = 2 if _PUNCT.match(full[i]) else 5
        pieces.append(full[i : i + step])
        i += step

    emitted = ""
    for p in pieces:
        if abort is not None and abort.is_set():
            break
        emitted += p
        on_delta(p)
        time.sleep(0.012)  # 与 Node 的 12ms 节奏一致，前端打字机观感相同
    return {"text": emitted, "usage": {"completionTokens": estimate_tokens(emitted)}}


def complete(messages, fallback_text="", max_tokens=None, temperature=None):
    """非流式一次性生成（用于 FAQ 答案润色、缺口分类建议等后台任务）。

    max_tokens / temperature 为可选覆盖：留给 HyDE、评测等需要不同采样参数的调用方，
    不传时沿用全局配置，因此既有调用点的行为完全不变。
    """
    cfg = current_config()
    if cfg["provider"] == "openai" and cfg["apiKey"]:
        try:
            import httpx

            resp = httpx.post(
                f"{cfg['baseURL']}/chat/completions",
                headers={
                    "Content-Type": "application/json",
                    "Authorization": f"Bearer {cfg['apiKey']}",
                },
                json={
                    "model": cfg["model"],
                    "messages": messages,
                    "temperature": cfg["temperature"]
                    if temperature is None
                    else temperature,
                    "max_tokens": cfg["maxTokens"]
                    if max_tokens is None
                    else max_tokens,
                },
                timeout=cfg["timeoutMs"] / 1000,
            )
            if resp.status_code < 400:
                j = resp.json()
                text = ((j.get("choices") or [{}])[0].get("message") or {}).get(
                    "content"
                ) or ""
                if text.strip():
                    return {
                        "text": text,
                        "provider": "openai",
                        "model": cfg["model"],
                        "usage": j.get("usage"),
                    }
        except Exception:
            pass
    return {
        "text": fallback_text,
        "provider": "local",
        "model": "builtin-extractive",
        "usage": {"completionTokens": estimate_tokens(fallback_text)},
    }


def status():
    cfg = current_config()
    return {
        "provider": cfg["provider"],
        "model": cfg["model"]
        if cfg["provider"] == "openai"
        else "builtin-extractive (内置抽取式生成器)",
        "baseURL": cfg["baseURL"] if cfg["provider"] == "openai" else "—",
        "hasApiKey": bool(cfg["apiKey"]),
        "temperature": cfg["temperature"],
        "maxTokens": cfg["maxTokens"],
        "streamSupported": True,
    }
