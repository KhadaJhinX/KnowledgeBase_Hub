"""系统配置 API：模型服务参数 / 检索参数 / 运行状态。"""

import os
import platform
import sys
import time

from fastapi import APIRouter, Depends, Request

from .. import config, db
from ..core.security import now_iso
from ..deps import AuthContext, require_perm
from ..services import acl, embedder, faq, llm, reranker, retriever
from ..services import hyde as hyde_service
from ..services import kg as kg_service

router = APIRouter()
_START_TS = time.time()


@router.get("/model")
def get_model(
    auth: AuthContext = Depends(require_perm("config:model:view", "menu:org")),
):
    saved = db.get_setting("llm", None) or {}
    return {
        "current": llm.status(),
        "saved": {
            "provider": saved.get("provider") or config.LLM["provider"],
            "baseURL": saved.get("baseURL") or config.LLM["baseURL"],
            "model": saved.get("model") or config.LLM["model"],
            "temperature": saved.get("temperature")
            if saved.get("temperature") is not None
            else config.LLM["temperature"],
            "maxTokens": saved.get("maxTokens")
            if saved.get("maxTokens") is not None
            else config.LLM["maxTokens"],
            "apiKeyMasked": f"{str(saved['apiKey'])[:6]}****"
            if saved.get("apiKey")
            else "",
            "embedModel": saved.get("embedModel") or "text-embedding-3-small",
        },
        "embedding": {
            "provider": embedder.active_provider(),
            "dim": embedder.LOCAL_DIM,
        },
        "note": "不配置外部大模型时，平台使用内置抽取式生成器（离线可用）完成流式问答；"
        "配置 OpenAI 兼容接口后自动切换为真实大模型。",
    }


@router.put("/model")
async def update_model(
    request: Request, auth: AuthContext = Depends(require_perm("config:model:update"))
):
    body = await _json(request)
    patch = {}
    if body.get("provider"):
        patch["provider"] = str(body["provider"])
    if body.get("baseURL"):
        patch["baseURL"] = str(body["baseURL"])
    if body.get("model"):
        patch["model"] = str(body["model"])
    if body.get("apiKey") is not None:
        patch["apiKey"] = str(body["apiKey"])
    if body.get("temperature") is not None:
        patch["temperature"] = float(body["temperature"])
    if body.get("maxTokens") is not None:
        patch["maxTokens"] = int(body["maxTokens"])
    if body.get("embedModel"):
        patch["embedModel"] = str(body["embedModel"])
    db.set_setting("llm", {**(db.get_setting("llm", None) or {}), **patch})
    if body.get("embedProvider"):
        os.environ["KH_EMBED_PROVIDER"] = str(body["embedProvider"])
        embedder.mark_df_dirty()
        retriever.mark_dirty()
    acl.write_audit(
        auth.user,
        "config",
        "update-model",
        "llm",
        {**patch, "apiKey": "***" if patch.get("apiKey") else None},
    )
    return {"ok": True, "current": llm.status()}


@router.post("/model/test")
def test_model(auth: AuthContext = Depends(require_perm("config:model:update"))):
    t0 = time.time()
    try:
        out = llm.complete(
            messages=[
                {"role": "system", "content": "你是连通性测试助手。"},
                {"role": "user", "content": "请回复四个字：连接正常"},
            ],
            fallback_text="连接正常（内置生成器）",
        )
        return {
            "ok": True,
            "provider": out["provider"],
            "model": out["model"],
            "latencyMs": int((time.time() - t0) * 1000),
            "sample": out["text"][:120],
        }
    except Exception as e:
        from ..errors import ApiError

        raise ApiError(500, "INTERNAL_ERROR", str(e))


@router.get("/system")
def get_system(
    auth: AuthContext = Depends(require_perm("config:system:view", "menu:org")),
):
    try:
        db_size = round(config.DB_FILE.stat().st_size / 1024 / 1024, 2)
    except Exception:
        db_size = 0
    return {
        "runtime": {
            "node": f"Python {sys.version.split()[0]}",  # 字段名沿用 Node 版，前端直接渲染
            "platform": platform.system(),
            "arch": platform.machine(),
            "uptimeSec": round(time.time() - _START_TS),
            "memoryMB": _rss_mb(),
            "pid": os.getpid(),
            "now": now_iso(),
        },
        "storage": {
            "dbFile": str(config.DB_FILE),
            "uploadDir": str(config.UPLOAD_DIR),
            "dbSizeMB": db_size,
        },
        "rag": {
            **config.RAG,
            "activeEmbedProvider": embedder.active_provider(),
            "index": retriever.stats(),
        },
        "faq": {**config.FAQ, "cache": faq.cache_stats()},
        "upload": config.UPLOAD,
        "llm": llm.status(),
        "acl": {
            "subjectTypes": acl.SUBJECT_TYPES,
            "labels": acl.SUBJECT_LABEL,
            "rule": "充分条件 OR 逻辑：命中 全局 / 部门 / 角色 / 个人 任一实体即放行；未配置任何实体则默认不可访问",
            "departmentInherit": "部门授权向下继承：授权部门 D，则 D 及其所有后代部门成员均可访问",
            "cacheVersion": "内存 ACL 缓存按版本号即时失效",
        },
    }


@router.get("/rag-params")
def rag_params(
    auth: AuthContext = Depends(
        require_perm("config:system:view", "config:model:view", "menu:org")
    ),
):
    """全局检索参数调优（RAG 参数在线调整）。"""
    return {
        "current": config.RAG,
        # 增强环节（课件的 Rerank / HyDE）做成可开关：默认关闭，行为与改造前完全一致
        "rerank": reranker.describe(),
        "hyde": hyde_service.describe(),
        "kg": kg_service.describe(),
        "enhanceDescription": {
            "rerank": "Rerank 重排序：off=基线(MMR)；local=本地精排(零依赖，长度稀释惩罚+短语/标题加成)；"
            "remote=远端 Rerank 模型(失败自动降级 local)",
            "hyde": "HyDE 假设文档检索：先让大模型写一段假设原文再检索，需外部大模型，未配置时自动不生效",
            "kg": "知识图谱提纯：把长切片压缩为「实体—关系—实体」短事实，降低噪声导致的事实归因错误；"
            "local=规则抽取(零依赖)，llm=模型抽取(失败回退规则)；开启后需重建图谱",
        },
        "description": {
            "chunkSize": "切片目标字符数",
            "chunkOverlap": "相邻切片重叠字符数",
            "vectorTopK": "向量召回条数",
            "keywordTopK": "BM25 关键词召回条数",
            "fusionTopK": "RRF 融合后候选条数",
            "finalTopK": "送入提示词的切片条数",
            "rrfK": "RRF 平滑常数",
            "mmrLambda": "MMR 相关性/多样性权衡系数",
            "minScore": "命中置信度阈值（低于则记入知识缺口）",
            "lowConfScore": "低置信度阈值",
        },
    }


@router.put("/rag-params")
async def update_rag_params(
    request: Request, auth: AuthContext = Depends(require_perm("config:model:update"))
):
    """在线切换检索增强开关（Rerank / HyDE）。

    写入 settings 表的 rag 键，立即生效、无需重启；未配置的项保持原值。
    """
    body = await _json(request)
    saved = db.get_setting("rag", None) or {}
    rr = dict(saved.get("rerank") or {})
    hh = dict(saved.get("hyde") or {})
    patch = {}

    if body.get("rerankEnabled") is not None:
        rr["enabled"] = bool(body["rerankEnabled"])
        patch["rerankEnabled"] = rr["enabled"]
    if body.get("rerankProvider") in ("local", "remote"):
        rr["provider"] = str(body["rerankProvider"])
        patch["rerankProvider"] = rr["provider"]
    if body.get("rerankModel"):
        rr["model"] = str(body["rerankModel"])
        patch["rerankModel"] = rr["model"]
    if body.get("rerankAlpha") is not None:
        rr["alpha"] = float(body["rerankAlpha"])
        patch["rerankAlpha"] = rr["alpha"]
    if body.get("hydeEnabled") is not None:
        hh["enabled"] = bool(body["hydeEnabled"])
        patch["hydeEnabled"] = hh["enabled"]
    if body.get("hydeBlend") is not None:
        hh["blend"] = float(body["hydeBlend"])
        patch["hydeBlend"] = hh["blend"]
    kk = dict(saved.get("kg") or {})
    if body.get("kgEnabled") is not None:
        kk["enabled"] = bool(body["kgEnabled"])
        patch["kgEnabled"] = kk["enabled"]
    if body.get("kgProvider") in ("local", "llm"):
        kk["provider"] = str(body["kgProvider"])
        patch["kgProvider"] = kk["provider"]

    db.set_setting("rag", {"rerank": rr, "hyde": hh, "kg": kk})
    acl.write_audit(auth.user, "config", "update-rag-params", "rag", patch)
    return {
        "ok": True,
        "rerank": reranker.describe(),
        "hyde": hyde_service.describe(),
        "kg": kg_service.describe(),
        "hint": (
            "知识图谱开关已变更，请调用 POST /api/knowledge/kg/rebuild 重建图谱后生效"
            if patch.get("kgEnabled") or patch.get("kgProvider")
            else None
        ),
    }


def _rss_mb():
    """当前进程常驻内存（MB）。跨平台且不依赖第三方库。

    ⚠️ Windows 下必须显式声明 psapi.GetProcessMemoryInfo 的 argtypes/restype：
    GetCurrentProcess() 返回的是伪句柄 -1（Python 表现为 2**64-1），
    未声明原型时 ctypes 会按 c_int 转换并抛 OverflowError，被静默吞掉后恒返回 0。
    """
    # Linux：/proc 最精确
    try:
        with open("/proc/self/statm") as f:
            pages = int(f.read().split()[1])
        return round(pages * os.sysconf("SC_PAGE_SIZE") / 1048576)
    except Exception:
        pass
    # Windows
    if sys.platform == "win32":
        try:
            import ctypes
            from ctypes import wintypes

            class PROCESS_MEMORY_COUNTERS(ctypes.Structure):
                _fields_ = [
                    ("cb", wintypes.DWORD),
                    ("PageFaultCount", wintypes.DWORD),
                    ("PeakWorkingSetSize", ctypes.c_size_t),
                    ("WorkingSetSize", ctypes.c_size_t),
                    ("QuotaPeakPagedPoolUsage", ctypes.c_size_t),
                    ("QuotaPagedPoolUsage", ctypes.c_size_t),
                    ("QuotaPeakNonPagedPoolUsage", ctypes.c_size_t),
                    ("QuotaNonPagedPoolUsage", ctypes.c_size_t),
                    ("PagefileUsage", ctypes.c_size_t),
                    ("PeakPagefileUsage", ctypes.c_size_t),
                ]

            kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
            psapi = ctypes.WinDLL("psapi", use_last_error=True)
            kernel32.GetCurrentProcess.restype = wintypes.HANDLE
            psapi.GetProcessMemoryInfo.argtypes = [
                wintypes.HANDLE,
                ctypes.POINTER(PROCESS_MEMORY_COUNTERS),
                wintypes.DWORD,
            ]
            psapi.GetProcessMemoryInfo.restype = wintypes.BOOL
            ctr = PROCESS_MEMORY_COUNTERS()
            ctr.cb = ctypes.sizeof(ctr)
            if psapi.GetProcessMemoryInfo(
                kernel32.GetCurrentProcess(), ctypes.byref(ctr), ctr.cb
            ):
                return round(ctr.WorkingSetSize / 1048576)
        except Exception:
            pass
    # 类 Unix 兜底：macOS 的 ru_maxrss 单位是字节，Linux 是 KB
    try:
        import resource

        val = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
        return round(val / 1048576) if sys.platform == "darwin" else round(val / 1024)
    except Exception:
        pass
    return 0


async def _json(request: Request):
    try:
        body = await request.json()
        return body if isinstance(body, dict) else {}
    except Exception:
        return {}
