"""API 路由层：REST + SSE 接口。

路径与响应结构与 Node 参考实现完全一致，因此前端控制台（web/，3818 行，未改动）
与端到端验收脚本无需任何适配即可直接对接。
"""

from . import auth, chat, dashboard, dialogue, faq, gaps, knowledge, org, sysconfig

ROUTERS = [
    ("/api/auth", auth.router),
    ("/api/dialogue", dialogue.router),
    ("/api/org", org.router),
    ("/api/knowledge", knowledge.router),
    ("/api/chat", chat.router),
    ("/api/faq", faq.router),
    ("/api/gaps", gaps.router),
    ("/api/dashboard", dashboard.router),
    ("/api/config", sysconfig.router),
]
