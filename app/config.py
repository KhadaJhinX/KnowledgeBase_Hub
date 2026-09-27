"""全局配置 —— 所有可调参数集中在此，便于系统管理员在「系统配置页」中覆盖。

优先级：运行期 settings 表（数据库） > 环境变量 > 此处默认值

本文件与 Node 参考实现 legacy-node/server/config.js 逐项对齐，键名与默认值保持一致，
以保证前端控制台与验收断言在两种实现下行为相同。
"""

import os
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = Path(os.environ.get("KH_DATA_DIR") or (ROOT / "data"))
UPLOAD_DIR = DATA_DIR / "uploads"
SAMPLE_DIR = ROOT / "datasets"

for _d in (DATA_DIR, UPLOAD_DIR):
    _d.mkdir(parents=True, exist_ok=True)

DB_FILE = Path(os.environ.get("KH_DB_FILE") or (DATA_DIR / "knowledgebase-hub.db"))
PORT = int(os.environ.get("PORT") or 8787)
HOST = os.environ.get("HOST") or "127.0.0.1"

WEB_DIR = ROOT / "web"

JWT = {
    "secret": os.environ.get("KH_JWT_SECRET")
    or "knowledgebase-hub-demo-secret-change-me",
    "expiresInSec": 60 * 60 * 12,
    "issuer": "knowledgebase-hub",
}

# RAG 端参数
RAG = {
    "chunkSize": 460,  # 目标切片字符数
    "chunkOverlap": 80,  # 相邻切片重叠字符数
    "minChunkSize": 60,  # 小于该长度的尾块并入前一块
    "embedDim": 512,  # 本地哈希嵌入维度
    "vectorTopK": 24,
    "keywordTopK": 24,
    "fusionTopK": 12,  # RRF 融合后候选数
    "finalTopK": 6,  # 送入提示词的切片数
    "rrfK": 60,  # RRF 平滑常数
    "mmrLambda": 0.72,  # MMR 相关性/多样性权衡
    "minScore": 0.3,  # 命中置信度阈值（绝对相关性），低于该值记入知识缺口
    "lowConfScore": 0.45,  # 低置信度阈值
    "resumeCtxRounds": 3,  # 多轮对话上下文轮数
}

# 重排序（Rerank）—— 课程方案为 Rerank 交叉编码模型，此处做成可开关的三档：
#   off        ：关闭，保持零依赖基线行为（MMR 多样性重排），**默认值**，保证既有验收不回退
#   local      ：开启本地精排（查询词项加权命中密度 + 邻接短语/标题/位置加成），仍零外部依赖
#   remote     ：调用远端 Rerank 模型（OpenAI 兼容 /rerank 或 DashScope），失败自动降级为 local
RERANK = {
    "enabled": (os.environ.get("KH_RERANK_ENABLED") or "false").lower() == "true",
    "provider": (
        os.environ.get("KH_RERANK_PROVIDER") or "local"
    ).lower(),  # local | remote
    "model": os.environ.get("KH_RERANK_MODEL") or "bge-reranker-v2-m3",
    "topN": 20,  # 送入精排的候选条数
    "alpha": 0.65,  # 融合权重：alpha * rerankScore + (1-alpha) * fusedScore
    "timeoutMs": 20000,
    "headingBonus": 0.18,  # 命中标题的加成（本地精排）
    "phraseBonus": 0.22,  # 相邻词对（短语）命中加成（本地精排）
    "numericBonus": 0.15,  # 含数值的切片加成：问"标准/金额/天数/时限"时答案几乎必在数值段
    "lenPenalty": 0.12,  # 超长切片稀释惩罚（本地精排）
}

# HyDE（Hypothetical Document Embeddings）—— 先让模型写出一段「假设答案」，再用它去检索。
# 对短问句、口语化提问提升明显。需要外部大模型，默认关闭；失败时静默回退原查询。
HYDE = {
    "enabled": (os.environ.get("KH_HYDE_ENABLED") or "false").lower() == "true",
    "maxTokens": 220,  # 假设文档长度上限
    "temperature": 0.1,
    "blend": 0.5,  # 假设文档向量与原查询向量的融合权重
    "timeoutMs": 20000,
}

# 轻量知识图谱（Knowledge Graph）—— 课件第十四章用 Neo4j 做「实体—关系—实体」提纯，
# 这里换成两张 SQLite 关系表以保持零依赖（设计说明见 services/kg.py）。默认关闭。
KG = {
    "enabled": (
        os.environ.get("KH_KG_ENABLED") or os.environ.get("KG_ENABLED") or "false"
    ).lower()
    == "true",
    "provider": (
        os.environ.get("KH_KG_PROVIDER") or os.environ.get("KG_PROVIDER") or "local"
    ).lower(),  # local 规则抽取 | llm 模型抽取
    "maxPerChunk": 6,  # 每个切片最多保留的事实三元组数
    "queryTopK": 8,  # 每次问答注入提示词的三元组条数
    "maxTailLen": 60,  # 客体（tail）截断长度
}

# 任务型多轮对话（课件第十三章「电商小二」的 Slot + Flow 编排）
# 三分流：任务流程 / 信息检索 / 闲聊。命中任务触发词时由对话引擎接管，
# 按 Flow 逐步收集 Slot，收齐后执行 action 落到真实业务（权限申请 / 知识缺口 / FAQ 建议）。
DIALOGUE = {
    "enabled": (os.environ.get("KH_DIALOGUE_ENABLED") or "true").lower() == "true",
    "engine": (
        os.environ.get("KH_DIALOGUE_ENGINE") or "auto"
    ).lower(),  # auto|builtin|langgraph
    "maxPaused": 5,  # 最多保留的挂起任务数
    "resumeRounds": 5,  # 任务中断后仍可恢复的轮数
}

# 沉淀与缓存
FAQ = {
    "clusterThreshold": 0.42,  # 语义聚类相似度阈值（单链聚合：与簇内任一成员达标即归入）
    "minClusterFreq": 5,  # 生成候选 FAQ 的最小聚合频次
    "cacheHitScore": 0.62,  # FAQ 缓存语义命中的相似度下限
    "cacheTTLms": 30 * 60 * 1000,  # 缓存条目 TTL
    "mineIntervalMs": 60 * 1000,  # 挖掘引擎定时间隔
}

GAP = {
    "minFreq": 2,  # 缺口清单最小聚合频次
}

# 大模型适配层：默认 local（内置抽取式生成器，零外部依赖）
LLM = {
    "provider": os.environ.get("KH_LLM_PROVIDER") or "local",  # local | openai
    "baseURL": os.environ.get("KH_LLM_BASE_URL") or "https://api.openai.com/v1",
    "apiKey": os.environ.get("KH_LLM_API_KEY") or "",
    "model": os.environ.get("KH_LLM_MODEL") or "gpt-4o-mini",
    "temperature": 0.2,
    "maxTokens": 900,
    "timeoutMs": 45000,
}

UPLOAD = {
    "maxFileSize": 32 * 1024 * 1024,
    "allowExt": [".pdf", ".md", ".markdown", ".docx", ".txt"],
}
