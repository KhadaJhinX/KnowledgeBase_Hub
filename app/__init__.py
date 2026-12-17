"""知源 · 企业知识库管理平台 —— Python 后端

分层结构（与 Node 参考实现一一对应，便于对照审核）：

    接入层  app/routers/*        REST + SSE 接口
    鉴权层  app/deps.py          JWT 认证 / RBAC 功能权限拦截
    引擎层  app/services/agent   AI 鉴权问答引擎（Agent 端）
    检索层  app/services/retriever  RAG 端混合检索
    权限层  app/services/acl     四维混合数据权限鉴权引擎
    数据层  app/db.py + sqlite3  标准库持久化
"""

__version__ = "1.0.0"
SERVICE_NAME = "knowledgebase-hub"
