/* ============================================================
   API 客户端：REST 封装 + SSE（POST 流式）解析
   ============================================================ */
(function () {
  "use strict";

  const TOKEN_KEY = "kh_token";

  class ApiError extends Error {
    constructor(message, code, status) {
      super(message);
      this.name = "ApiError";
      this.code = code || "ERROR";
      this.status = status || 0;
    }
  }

  const API = {
    token: localStorage.getItem(TOKEN_KEY) || "",
    base: "/api",

    setToken(t) {
      this.token = t || "";
      if (t) localStorage.setItem(TOKEN_KEY, t);
      else localStorage.removeItem(TOKEN_KEY);
    },

    headers(extra) {
      const h = Object.assign({}, extra || {});
      if (this.token) h.Authorization = "Bearer " + this.token;
      return h;
    },

    async request(method, path, body, opts) {
      const options = Object.assign(
        { method, headers: this.headers() },
        opts || {},
      );
      if (body instanceof FormData) {
        options.body = body; // 浏览器自动带 multipart 边界
      } else if (body !== undefined) {
        options.headers["Content-Type"] = "application/json";
        options.body = JSON.stringify(body);
      }
      let res;
      try {
        res = await fetch(this.base + path, options);
      } catch (e) {
        throw new ApiError(
          "网络请求失败，请确认后端服务是否正常运行",
          "NETWORK",
          0,
        );
      }
      const text = await res.text();
      let data = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = { message: text };
      }
      if (!res.ok) {
        if (res.status === 401) {
          API.setToken("");
          window.dispatchEvent(new CustomEvent("kh:unauthorized"));
        }
        throw new ApiError(
          (data && (data.message || data.error)) ||
            "请求失败（HTTP " + res.status + "）",
          (data && data.code) || "HTTP_" + res.status,
          res.status,
        );
      }
      return data;
    },

    get(p, q) {
      return this.request("GET", q ? p + "?" + qs(q) : p);
    },
    post(p, b) {
      return this.request("POST", p, b === undefined ? {} : b);
    },
    put(p, b) {
      return this.request("PUT", p, b === undefined ? {} : b);
    },
    del(p) {
      return this.request("DELETE", p);
    },
    upload(p, formData) {
      return this.request("POST", p, formData);
    },

    /**
     * SSE 流式问答：POST + ReadableStream 手工解析 event/data 帧
     * @param {{question:string, conversationId?:string}} payload
     * @param {Object<string, Function>} handlers 事件名 -> 回调
     * @param {{signal?:AbortSignal}} [opts] 传入 signal 可中途取消（「停止」按钮）
     */
    async streamChat(payload, handlers, opts) {
      const h = handlers || {};
      const signal = (opts || {}).signal;
      const emit = (type, data) => {
        if (typeof h[type] === "function") h[type](data);
      };
      let res;
      try {
        res = await fetch(this.base + "/chat/stream", {
          method: "POST",
          headers: this.headers({ "Content-Type": "application/json" }),
          body: JSON.stringify(payload),
          signal,
        });
      } catch (e) {
        if (signal && signal.aborted) emit("aborted", {});
        else emit("error", { message: "无法连接到后端服务" });
        return;
      }
      if (!res.ok) {
        let msg = "HTTP " + res.status;
        try {
          const j = await res.json();
          msg = j.message || msg;
        } catch {}
        if (res.status === 401) {
          API.setToken("");
          window.dispatchEvent(new CustomEvent("kh:unauthorized"));
        }
        emit("error", { message: msg });
        return;
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder("utf-8");
      let buffer = "";
      const frames = [];
      let broken = false;
      for (;;) {
        let chunk;
        try {
          chunk = await reader.read();
        } catch {
          broken = true;
          break;
        }
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        let idx;
        while ((idx = buffer.indexOf("\n\n")) >= 0) {
          frames.push(buffer.slice(0, idx));
          buffer = buffer.slice(idx + 2);
        }
        if (frames.length) {
          for (const raw of frames.splice(0)) {
            const ev = parseFrame(raw);
            if (ev) emit(ev.type, ev.data);
          }
        }
      }
      if (buffer.trim()) {
        const ev = parseFrame(buffer);
        if (ev) emit(ev.type, ev.data);
      }
      // 连接异常中断（网络抖动 / 服务端提前断开）时必须补一个终态事件，
      // 否则调用方收不到 done/error，界面会永远停在「生成中」。
      if (broken) {
        if (signal && signal.aborted) emit("aborted", {});
        else emit("error", { message: "流式连接意外中断，请重试" });
      }
    },
  };

  function parseFrame(raw) {
    let type = "message";
    const dataLines = [];
    for (const line of String(raw).split("\n")) {
      if (line.startsWith("event:")) type = line.slice(6).trim();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
    }
    if (!dataLines.length) return null;
    let data;
    try {
      data = JSON.parse(dataLines.join("\n"));
    } catch {
      data = { raw: dataLines.join("\n") };
    }
    return { type, data };
  }

  function qs(obj) {
    const parts = [];
    Object.keys(obj || {}).forEach((k) => {
      const v = obj[k];
      if (v === undefined || v === null || v === "") return;
      parts.push(encodeURIComponent(k) + "=" + encodeURIComponent(v));
    });
    return parts.join("&");
  }

  window.API = API;
  window.ApiError = ApiError;
})();
