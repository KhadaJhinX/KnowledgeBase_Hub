"""知源 · 企业知识库管理平台 —— Python 后端入口。

分层结构（与 Node 参考实现 legacy-node/server/index.js 一一对应）：

    接入层  app/routers/*            REST + SSE 接口
    鉴权层  app/deps.py              JWT 认证 / RBAC 功能权限拦截
    引擎层  app/services/agent       AI 鉴权问答引擎（Agent 端）
    检索层  app/services/retriever   RAG 端混合检索
    权限层  app/services/acl         四维混合数据权限鉴权引擎
    数据层  app/db.py + sqlite3      标准库持久化（零第三方原生依赖）

启动方式（三种皆可）：
    python run.py
    python -m app.main
    uvicorn app.main:app --host 127.0.0.1 --port 8787
"""

import mimetypes
import socket
from contextlib import asynccontextmanager

from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

from . import SERVICE_NAME, __version__, config, db
from .core.security import now_iso
from .errors import ApiError, api_error_handler, unhandled_error_handler
from .routers import ROUTERS
from .services import faq, llm, retriever, seed

# .md 文本类资源用 text/plain 打开，避免被当作二进制下载（对齐浏览器可读性预期）
mimetypes.add_type("text/plain", ".md")
mimetypes.add_type("text/plain", ".markdown")
mimetypes.add_type("font/woff2", ".woff2")

_ALL_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]

# 启动期状态（供 banner 打印真实监听端口与端口回退提示）
_boot_state = {"port": config.PORT, "fallback_msgs": []}


# ==================================================================== 启动引导
def bootstrap(silent=True):
    """建表 -> 种子数据 -> FAQ 缓存预热 -> 启动定时挖掘线程。"""
    db.get_db()
    summary = seed.ensure_seed(silent=silent)
    faq.refresh_cache()
    faq.start_miner()
    return summary


@asynccontextmanager
async def lifespan(_app: FastAPI):
    summary = bootstrap(silent=False)
    print_banner(summary, _boot_state["port"], _boot_state["fallback_msgs"])
    try:
        yield
    finally:
        faq.stop_miner()
        db.close_all()


app = FastAPI(
    title="知源 · 企业知识库管理平台",
    version=__version__,
    docs_url=None,  # 关闭默认 Swagger/ReDoc，保持与 Node 版一致的对外接口面
    redoc_url=None,
    openapi_url=None,
    lifespan=lifespan,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=_ALL_METHODS,
    allow_headers=["*"],
)

app.add_exception_handler(ApiError, api_error_handler)
app.add_exception_handler(Exception, unhandled_error_handler)


# ==================================================================== 健康检查
@app.get("/api/health")
def health():
    return {
        "ok": True,
        "service": SERVICE_NAME,
        "version": __version__,
        "time": now_iso(),
        "db": config.DB_FILE.name,
        "index": retriever.stats(),
        "llm": llm.status(),
        "faqCache": faq.cache_stats(),
    }


# ==================================================================== 业务路由
for _prefix, _router in ROUTERS:
    app.include_router(_router, prefix=_prefix)


# ==================================================================== /api 404
@app.api_route("/api", methods=_ALL_METHODS, include_in_schema=False)
@app.api_route("/api/{full_path:path}", methods=_ALL_METHODS, include_in_schema=False)
def api_not_found(request: Request, full_path: str = ""):
    """未匹配到任何业务接口时返回结构化错误（与 Node 版响应体一致）。"""
    target = request.url.path
    if request.url.query:
        target = f"{target}?{request.url.query}"
    return JSONResponse(
        status_code=404,
        content={
            "code": "NOT_FOUND",
            "message": f"接口不存在：{request.method} {target}",
        },
    )


# ==================================================================== 静态资源
config.SAMPLE_DIR.mkdir(parents=True, exist_ok=True)
app.mount("/datasets", StaticFiles(directory=str(config.SAMPLE_DIR)), name="datasets")


def _resolve_static(rel_path: str):
    """把 URL 路径安全地映射到 web/ 下的真实文件；越界或不存在返回 None。"""
    if not rel_path:
        return None
    base = config.WEB_DIR.resolve()
    try:
        target = (base / rel_path).resolve()
    except Exception:
        return None
    if target != base and base not in target.parents:
        return None
    if target.is_dir():
        index = target / "index.html"
        return index if index.exists() else None
    if target.is_file():
        return target
    return None


@app.get("/{full_path:path}", include_in_schema=False)
def spa_fallback(full_path: str):
    """前端控制台静态资源 + SPA 兜底（对齐 Node 版的 express.static + 非 /api 全量回退）。"""
    target = _resolve_static(full_path)
    if target is not None:
        return FileResponse(target)
    index = config.WEB_DIR / "index.html"
    if index.exists():
        return FileResponse(index, media_type="text/html; charset=utf-8")
    raise ApiError(404, "NOT_FOUND", "前端资源缺失")


# ==================================================================== 端口探测
def _pick_port(host, port, tries=10):
    """端口被占用时依次向后探测（对应 Node 的 listenWithFallback），返回 (port, 提示列表)。"""
    msgs = []
    remain = tries
    cur = port
    while True:
        sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        try:
            sock.bind((host, cur))
            sock.close()
            return cur, msgs
        except OSError:
            sock.close()
            if remain <= 0:
                raise RuntimeError(f"端口 {port} ~ {cur} 均被占用，无法启动服务")
            msgs.append(f"   端口 {cur} 已被占用，尝试 {cur + 1} …")
            cur += 1
            remain -= 1


# ==================================================================== 启动横幅
def print_banner(summary, port, fallback_msgs=None):
    url = f"http://{config.HOST}:{port}"
    stats = retriever.stats()
    model = llm.status()
    lines = list(fallback_msgs or [])
    lines += [
        "",
        "  ╭──────────────────────────────────────────────────────────────╮",
        "  │  知源 · 企业知识库管理平台  已启动                            │",
        "  ╰──────────────────────────────────────────────────────────────╯",
        f"   控制台地址   {url}",
        f"   健康检查     {url}/api/health",
        f"   数据库文件   {config.DB_FILE}",
        "   后端实现     Python / FastAPI",
        "",
        f"   检索引擎     {stats}",
        f"   模型服务     {model['provider']} / {model['model']}",
    ]
    if isinstance(summary, dict) and not summary.get("skipped"):
        lines.append(
            f"   初始化摘要   文档 {summary.get('documents')} 篇 / 切片 {summary.get('chunks')} 个 / "
            f"回放问答 {summary.get('historyReplayed')} 条 / 候选 FAQ {summary.get('faqCandidates')} 个"
        )
    lines += [
        "",
        "   演示账号：",
        "     admin     / admin123   系统管理员（全量权限）",
        "     zhishiku  / kh123456   知识管理员（导入 / 权限 / 审核）",
        "     zhangsan  / user123    普通用户 · 销售部（仅公开知识）",
        "     lihr      / user123    普通用户 · 人力资源部",
        "     wangzong  / user123    普通用户 · 管理层角色",
        "",
    ]
    print("\n".join(lines), flush=True)


def run():
    """供 `python run.py` 使用：先探测端口，再交给 uvicorn（banner 由 lifespan 打印）。"""
    import uvicorn

    port, msgs = _pick_port(config.HOST, config.PORT, 10)
    _boot_state["port"] = port
    _boot_state["fallback_msgs"] = msgs
    if port != config.PORT:
        msgs.append(
            f"   端口提示     默认端口 {config.PORT} 被占用，已自动切换；可用 PORT=xxxx 指定端口"
        )
    uvicorn.run(app, host=config.HOST, port=port, log_level="warning", access_log=False)


if __name__ == "__main__":
    run()
