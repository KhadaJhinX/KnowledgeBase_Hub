"""向量化适配层（Embedding Adapter）。

  - provider = local ：本地哈希向量（Hashing Trick + 带符号映射 + TF-IDF 加权 + L2 归一化）
                       零外部依赖、确定性强、可离线运行，用于演示与内网环境
  - provider = openai：OpenAI 兼容 /embeddings 接口（配置 KH_LLM_BASE_URL / KH_LLM_API_KEY）

向量按 provider 打标存储，检索时只在同一 provider 内计算相似度，避免跨空间误算。

对齐 Node 参考实现 legacy-node/server/services/embedder.js。FNV-1a 按 UTF-16 码元逐个混入，
与 JS 的 charCodeAt 循环完全一致；序列化同样量化到 5 位小数，
因此 Python 与 Node 写入的向量字符串可以直接互换。
"""

import json
import math
import os
import threading

from .. import config, db
from ..core.text import is_stopword, round4, tokenize

LOCAL_DIM = config.RAG["embedDim"]

_df_lock = threading.Lock()
_df_cache = {}
_corpus_total = None


def fnv1a(s: str) -> int:
    """32 位 FNV-1a 哈希，逐 UTF-16 码元（与 JS 的 charCodeAt 循环等价）。"""
    h = 0x811C9DC5
    units = s.encode("utf-16-le", "surrogatepass")
    for i in range(0, len(units), 2):
        u = units[i] | (units[i + 1] << 8)
        h ^= u
        h = (h * 0x01000193) & 0xFFFFFFFF
    return h


def active_provider():
    return (os.environ.get("KH_EMBED_PROVIDER") or "local").lower()


def remote_config():
    s = db.get_setting("llm", None) or {}
    return {
        "baseURL": (s.get("baseURL") or config.LLM["baseURL"]).rstrip("/"),
        "apiKey": s.get("apiKey") or config.LLM["apiKey"],
        "model": s.get("embedModel") or "text-embedding-3-small",
    }


# ------------------------------------------------------------ 词频统计（DF）
def mark_df_dirty():
    global _corpus_total
    with _df_lock:
        _corpus_total = None
        _df_cache.clear()


def corpus_size():
    """语料切片总数（BM25 公式里的 N）。

    进程内缓存：idf() 在检索热路径上会被每个查询词、每个候选切片反复调用，
    不缓存的话每次都要执行一次 COUNT(*) 全表扫描。
    """
    global _corpus_total
    with _df_lock:
        if _corpus_total is not None:
            return _corpus_total
    row = db.get("SELECT COUNT(*) AS c FROM chunks")
    total = int(row["c"] if row else 0) or 1
    with _df_lock:
        _corpus_total = total
    return total


def idf(term):
    return math.log((corpus_size() + 1) / (df_of(term) + 1)) + 1


def df_of(term):
    """文档频率（含内存缓存）；df=0 表示该词从未出现在语料中。"""
    with _df_lock:
        if term in _df_cache:
            return _df_cache[term]
    row = db.get("SELECT df FROM term_stats WHERE term=?", term)
    df = int(row["df"]) if row else 0
    with _df_lock:
        _df_cache[term] = df
    return df


def bump_df(tokens):
    """批量累加词项文档频率（一次事务提交，避免逐词一条 SQL 的往返开销）。"""
    uniq = set(tokens)
    if not uniq:
        return
    with db.tx():
        db.get_db().executemany(
            "INSERT INTO term_stats(term, df) VALUES(?, 1) ON CONFLICT(term) DO UPDATE SET df = df + 1",
            [(t,) for t in uniq],
        )
    mark_df_dirty()


def drop_df_for_document(document_id):
    """回收某知识单元**全部现有切片**的词频贡献（口径与 bump_df 逐切片对称）。

    调用时机必须在切片被删除/覆盖之前。否则 DF 只增不减，
    重建索引或删除知识单元后 IDF 会随操作次数持续漂移，BM25 得分逐渐失真。
    """
    chunks = db.all_rows("SELECT content FROM chunks WHERE document_id=?", document_id)
    if not chunks:
        return
    conn = db.get_db()
    with db.tx():
        for row in chunks:
            tokens = set(term_frequency(row["content"]).keys())
            if not tokens:
                continue
            conn.executemany(
                "UPDATE term_stats SET df = MAX(df - 1, 0) WHERE term = ?",
                [(t,) for t in tokens],
            )
        # df 已经归零的词项说明它已不存在于任何切片，直接清掉，避免词表随增删无限膨胀
        conn.execute("DELETE FROM term_stats WHERE df <= 0")
    mark_df_dirty()


# ------------------------------------------------------------ 本地向量
def term_frequency(text):
    """生成稀疏词频表（已剔除停用词）。"""
    tf = {}
    for t in tokenize(text):
        if is_stopword(t):
            continue
        tf[t] = tf.get(t, 0) + 1
    return tf


def l2norm(vec):
    s = 0.0
    for v in vec:
        s += v * v
    n = math.sqrt(s) or 1.0
    for i in range(len(vec)):
        vec[i] /= n
    return vec


def hash_embed(tf_map, dim=None):
    """稀疏表 -> 稠密哈希向量（带符号，降低哈希碰撞偏置）。"""
    dim = dim or LOCAL_DIM
    vec = [0.0] * dim
    for term, tf in tf_map.items():
        w = (1 + math.log(tf)) * idf(term)
        h1 = fnv1a(term)
        h2 = fnv1a(f"#{term}#")
        idx = h1 % dim
        sign = -1 if ((h2 >> 31) & 1) else 1
        vec[idx] += sign * w
        # 二次投放，减少碰撞造成的语义损失
        idx2 = (h1 >> 7) % dim
        vec[idx2] += (-1 if ((h2 >> 15) & 1) else 1) * w * 0.5
    return l2norm(vec)


def cosine(a, b):
    if a is None or b is None or len(a) != len(b):
        return 0.0
    s = 0.0
    for i in range(len(a)):
        s += a[i] * b[i]
    return s


# ------------------------------------------------------------ 远端向量
def remote_embed(texts):
    import httpx

    cfg = remote_config()
    if not cfg["apiKey"]:
        raise RuntimeError("未配置向量服务 API Key，回退本地哈希向量")
    url = f"{cfg['baseURL']}/embeddings"
    resp = httpx.post(
        url,
        headers={
            "Content-Type": "application/json",
            "Authorization": f"Bearer {cfg['apiKey']}",
        },
        json={"model": cfg["model"], "input": list(texts)},
        timeout=config.LLM["timeoutMs"] / 1000,
    )
    if resp.status_code >= 400:
        raise RuntimeError(f"向量服务返回 {resp.status_code}")
    data = resp.json()
    return [list(map(float, d["embedding"])) for d in data["data"]]


# ------------------------------------------------------------ 对外接口
def embed_batch(texts):
    """批量向量化 -> {'vectors', 'provider', 'dim', 'warning'?}"""
    provider = active_provider()
    if provider == "openai":
        try:
            vectors = remote_embed(texts)
            return {
                "vectors": vectors,
                "provider": "openai",
                "dim": len(vectors[0]) if vectors else 0,
            }
        except Exception as e:
            vectors = [hash_embed(term_frequency(t)) for t in texts]
            return {
                "vectors": vectors,
                "provider": "local",
                "dim": LOCAL_DIM,
                "warning": f"远端向量化失败({e})，已回退本地哈希向量",
            }
    vectors = [hash_embed(term_frequency(t)) for t in texts]
    return {"vectors": vectors, "provider": "local", "dim": LOCAL_DIM}


def embed_query(text, provider="local"):
    """查询向量：同一 provider 下调用，保持空间一致。"""
    if provider == "openai":
        try:
            vectors = remote_embed([text])
            v = vectors[0]
            return {"vector": v, "provider": "openai", "dim": len(v)}
        except Exception:
            pass
    return {
        "vector": hash_embed(term_frequency(text)),
        "provider": "local",
        "dim": LOCAL_DIM,
    }


def sparse_weights(text, top_n=60):
    """稀疏权重表（供 BM25 / 解释链使用）。"""
    tf = term_frequency(text)
    arr = [
        {"term": t, "tf": f, "weight": round4((1 + math.log(f)) * idf(t))}
        for t, f in tf.items()
    ]
    arr.sort(key=lambda x: -x["weight"])
    return arr[:top_n]


def _js_number(v):
    """把 float 格式化成与 JS 的 Number.prototype.toString() 一致的字符串。

    必要性：Python 的 repr/ json 对 1e-5 会输出 "1e-05"，而 JS 输出 "0.00001"。
    向量量化到 5 位小数后，非零最小量级恰为 1e-5，若不统一格式，
    两种实现写入的 embedding 字符串会逐字不同（数值却完全相同），
    破坏「同一 .db 可被两种实现交替读写」的互操作性。
    """
    s = f"{float(v):.5f}"
    if "." in s:
        s = s.rstrip("0").rstrip(".")
    if s in ("", "-0", "-"):
        s = "0"
    return s


def serialize_vector(vec):
    """量化到 5 位小数并序列化，输出格式与 Node 实现逐字节一致。"""
    return "[" + ",".join(_js_number(round4(v, 5)) for v in vec) + "]"


def deserialize_vector(s):
    if not s:
        return None
    try:
        return [float(x) for x in json.loads(s)]
    except Exception:
        return None
