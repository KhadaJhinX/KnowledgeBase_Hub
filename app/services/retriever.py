"""检索服务：混合检索（向量召回 + 关键词 BM25 召回）+ RRF 融合 + MMR 重排。

全量切片索引常驻内存（倒排表 + 向量），任何入库/删除通过版本号立即失效重建。
对于百万级场景可平滑替换为外部向量库（接口保持一致）。

对齐 Node 参考实现 legacy-node/server/services/retriever.js。
"""

import threading
import time

from .. import config, db
from ..core.text import is_stopword, round4, tokenize
from . import embedder, hyde, reranker

_lock = threading.RLock()
_index = None
_index_version = -1
_dirty = True


def mark_dirty():
    global _dirty
    with _lock:
        _dirty = True


def build_index():
    global _index, _index_version, _dirty
    with _lock:
        if _index is not None and not _dirty and _index_version == _index["version"]:
            return _index
        chunks = db.all_rows(
            "SELECT c.id, c.document_id, c.seq, c.content, c.heading, c.embedding, c.embed_provider, "
            "c.token_count, d.title AS doc_title, d.code AS doc_code, d.category AS doc_category, "
            "d.enabled AS doc_enabled FROM chunks c JOIN documents d ON d.id = c.document_id "
            # 停用的知识单元不进入索引 —— 与 ingest.set_enabled 的语义一致（停用后不参与检索）
            "WHERE d.enabled = 1"
        )
        docs = {}
        items = []
        inverted = {}
        total_len = 0

        for i, row in enumerate(chunks):
            if row["document_id"] not in docs:
                docs[row["document_id"]] = {
                    "id": row["document_id"],
                    "title": row["doc_title"],
                    "code": row["doc_code"],
                    "category": row["doc_category"],
                    "enabled": row["doc_enabled"],
                }
            tokens = [t for t in tokenize(row["content"]) if not is_stopword(t)]
            tf = {}
            for t in tokens:
                tf[t] = tf.get(t, 0) + 1
            length = len(tokens) or 1
            total_len += length
            for t, c in tf.items():
                inverted.setdefault(t, {})[i] = c
            items.append(
                {
                    "idx": i,
                    "chunkId": row["id"],
                    "documentId": row["document_id"],
                    "seq": row["seq"],
                    "content": row["content"],
                    "heading": row["heading"],
                    "tokenCount": row["token_count"],
                    "len": length,
                    "tf": tf,
                    "vector": embedder.deserialize_vector(row["embedding"]),
                    "provider": row["embed_provider"] or "local",
                }
            )

        _index = {
            "version": _index_version + 1,
            "items": items,
            "inverted": inverted,
            "docs": docs,
            "avgdl": (total_len / len(items)) if items else 1,
            "total": len(items),
        }
        _index_version = _index["version"]
        _dirty = False
        return _index


# ---------------------------------------------------------------- 向量召回
def vector_search(query_vector, provider, top_k):
    idx = build_index()
    scored = []
    for it in idx["items"]:
        if not it["vector"] or it["provider"] != provider:
            continue
        if len(it["vector"]) != len(query_vector):
            continue
        s = embedder.cosine(query_vector, it["vector"])
        if s > 0:
            scored.append({"item": it, "score": s})
    scored.sort(key=lambda x: -x["score"])
    return scored[:top_k]


# ---------------------------------------------------------------- BM25 关键词召回
def bm25_search(query_text, top_k, k1=1.4, b=0.72):
    idx = build_index()
    # 按分词顺序去重（对齐 Node 的 [...new Set(...)]）：累加顺序会影响浮点求和的末位
    q_tokens = list(
        dict.fromkeys(t for t in tokenize(query_text) if not is_stopword(t))
    )
    if not q_tokens:
        return []
    scores = {}
    for term in q_tokens:
        posting = idx["inverted"].get(term)
        if not posting:
            continue
        idfv = embedder.idf(term)
        for i, tf in posting.items():
            it = idx["items"][i]
            dl = it["len"]
            denom = tf + k1 * (1 - b + (b * dl) / (idx["avgdl"] or 1))
            s = idfv * ((tf * (k1 + 1)) / denom)
            scores[i] = scores.get(i, 0) + s
    arr = [{"item": idx["items"][i], "raw": s} for i, s in scores.items()]
    arr.sort(key=lambda x: -x["raw"])
    if not arr:
        return []
    mx = arr[0]["raw"] or 1
    return [{**x, "score": x["raw"] / mx} for x in arr[:top_k]]


def query_idf_budget(query_text):
    """查询词的理论最大得分（用于把 BM25 原始分归一化为绝对覆盖率）。

    缺词越少 / 罕见词命中越多 => 覆盖率越高。
    """
    terms = list(dict.fromkeys(t for t in tokenize(query_text) if not is_stopword(t)))
    total = sum(embedder.idf(t) for t in terms)
    return {"total": total or 1, "terms": len(terms)}


# ---------------------------------------------------------------- RRF 融合
def rrf_fuse(vector_hits, keyword_hits, idf_budget, k=None):
    k = config.RAG["rrfK"] if k is None else k
    acc = {}

    def slot(chunk_id, item):
        cur = acc.get(chunk_id)
        if cur is None:
            cur = {
                "item": item,
                "rrf": 0.0,
                "vecScore": 0.0,
                "kwScore": 0.0,
                "kwAbs": 0.0,
                "vecRank": None,
                "kwRank": None,
            }
            acc[chunk_id] = cur
        return cur

    for rank, h in enumerate(vector_hits):
        cur = slot(h["item"]["chunkId"], h["item"])
        cur["rrf"] += 1 / (k + rank + 1)
        cur["vecScore"] = h["score"]
        cur["vecRank"] = rank + 1
    for rank, h in enumerate(keyword_hits):
        cur = slot(h["item"]["chunkId"], h["item"])
        cur["rrf"] += 1 / (k + rank + 1)
        cur["kwScore"] = h["score"]
        cur["kwAbs"] = min(1.0, (h.get("raw") or 0) / (idf_budget or 1))
        cur["kwRank"] = rank + 1

    arr = list(acc.values())
    max_rrf = max((x["rrf"] for x in arr), default=0) or 1
    for x in arr:
        x["fused"] = x["rrf"] / max_rrf
    arr.sort(key=lambda x: -x["fused"])
    return arr


def relevance_of(x):
    """绝对相关性（0~1，与本次召回集合无关）。

    语义相似度按 0.45 满量程归一并与关键词绝对覆盖率线性加权，
    用于置信度判定、知识缺口识别与「未命中」安全兜底，避免相对归一化造成的假高分。
    """
    semantic = min(1.0, (x.get("vecScore") or 0) / 0.45)
    return 0.5 * semantic + 0.5 * min(1.0, x.get("kwAbs") or 0)


# ---------------------------------------------------------------- MMR 重排（多样性）
def mmr_rerank(candidates, top_k, lam=None):
    lam = config.RAG["mmrLambda"] if lam is None else lam
    selected = []
    pool = list(candidates)
    while len(selected) < top_k and pool:
        best = None
        best_score = float("-inf")
        for cand in pool:
            rel = cand["fused"]
            max_sim = 0.0
            for s in selected:
                if s["item"]["vector"] and cand["item"]["vector"]:
                    sim = embedder.cosine(s["item"]["vector"], cand["item"]["vector"])
                else:
                    sim = jaccard(s["item"]["tf"], cand["item"]["tf"])
                max_sim = max(max_sim, sim)
            score = lam * rel - (1 - lam) * max_sim
            if score > best_score:
                best_score = score
                best = cand
        if best is None:
            break
        selected.append(best)
        pool.remove(best)
    return selected


def jaccard(a, b):
    if not a or not b:
        return 0.0
    inter = sum(1 for k in a if k in b)
    union = len(a) + len(b) - inter
    return inter / union if union else 0.0


# ---------------------------------------------------------------- 对外主入口
def hybrid_search(query, opts=None):
    """混合检索。

    @returns {'hits': [...], 'stats': {...}}  候选切片（已按融合得分排序，尚未做权限过滤）
    """
    opts = opts or {}
    t0 = time.time()
    top_k = opts.get("topK") or config.RAG["fusionTopK"]
    final_top_k = opts.get("finalTopK") or config.RAG["finalTopK"]
    idx = build_index()
    if not idx["total"]:
        return {
            "hits": [],
            "stats": {
                "totalChunks": 0,
                "vectorHits": 0,
                "keywordHits": 0,
                "fusedHits": 0,
                "elapsedMs": 0,
                "queryTerms": [],
            },
        }

    provider = opts.get("provider") or embedder.active_provider()

    # —— 查询增强（HyDE）：关闭时等价于 embedder.embed_query(query)，行为与改造前逐位一致
    qvec, hyde_meta = hyde.augmented_vector(query, provider)

    v_hits = vector_search(qvec, provider, config.RAG["vectorTopK"])
    k_hits = bm25_search(query, config.RAG["keywordTopK"])
    budget = query_idf_budget(query)
    fused = rrf_fuse(v_hits, k_hits, budget["total"])[:top_k]

    # —— 重排序（Rerank）：off 时原样返回，不改任何数值
    top_n = int(reranker.settings().get("topN") or 20)
    reranked, rerank_meta = reranker.rerank(query, fused[:top_n], idx["avgdl"])
    if rerank_meta.get("applied"):
        # 精排分写回 fused（原始 RRF 保留在 rrf 字段），
        # 随后 MMR 仍按相关性/多样性权衡挑选，两者互补而非互斥
        for x in reranked:
            x["fused"] = x.get("final") or x.get("fused")
        rest = fused[len(reranked) :]
        # 精排已保证相关性，此时应压低 MMR 的多样性权重，避免"为了多样"把噪声拉回来
        ranked = mmr_rerank(reranked + rest, final_top_k, lam=0.88)
    else:
        ranked = mmr_rerank(fused, final_top_k)

    # 与 Node 的 [...new Set(...)].slice(0, 30) 等价：按分词顺序去重后截断
    query_terms = list(dict.fromkeys(t for t in tokenize(query) if not is_stopword(t)))[
        :30
    ]
    hits = []
    for x in ranked:
        doc = idx["docs"].get(x["item"]["documentId"]) or {}
        hits.append(
            {
                "chunkId": x["item"]["chunkId"],
                "documentId": x["item"]["documentId"],
                "documentTitle": doc.get("title") or "未知文档",
                "documentCode": doc.get("code") or "",
                "category": doc.get("category") or "",
                "heading": x["item"]["heading"],
                "content": x["item"]["content"],
                "score": round4(x["fused"]),
                "relevance": round4(relevance_of(x)),
                "vectorScore": round4(x["vecScore"]),
                "keywordScore": round4(x["kwScore"]),
                "keywordCoverage": round4(x["kwAbs"]),
                "vectorRank": x["vecRank"],
                "keywordRank": x["kwRank"],
                "tokenCount": x["item"]["tokenCount"],
                # 仅当重排真正生效时才附加诊断字段，保证关闭状态下响应结构与改造前完全一致
                **(
                    {"rerankScore": round4(x["rerankScore"])}
                    if x.get("rerankScore") is not None
                    else {}
                ),
            }
        )
    # 呈现顺序：启用重排按精排融合分（score 已写回 final），否则按绝对相关性 —— 保证「最相关在前」
    if rerank_meta.get("applied"):
        hits.sort(key=lambda h: -h["score"])
    else:
        hits.sort(key=lambda h: (-h["relevance"], -h["score"]))

    # 相关性剪枝：丢掉与最佳命中差距过大的弱相关切片，避免它们污染提示词与抽取式答案；
    # 也让「仅命中无权知识单元」的场景自然收敛为权限拦截，而不是用无关公开文档硬凑答案。
    # 用全体最大值而非 hits[0]：启用重排后首位是精排最佳，未必是绝对相关性最高者。
    top_relevance = max((h["relevance"] for h in hits), default=0)
    floor = max(config.RAG["minScore"] * 0.6, top_relevance * 0.5)
    pruned = [h for h in hits if h["relevance"] >= floor]
    final_hits = (pruned if pruned else hits[:1])[:final_top_k]
    for i, h in enumerate(final_hits):
        h["rank"] = i + 1

    return {
        "hits": final_hits,
        "stats": {
            "totalChunks": idx["total"],
            "vectorHits": len(v_hits),
            "keywordHits": len(k_hits),
            "fusedHits": len(fused),
            "prunedHits": len(hits) - len(final_hits),
            "queryTermCount": budget["terms"],
            "keywordCoverage": final_hits[0]["keywordCoverage"] if final_hits else 0,
            "topRelevance": final_hits[0]["relevance"] if final_hits else 0,
            "elapsedMs": int((time.time() - t0) * 1000),
            "queryTerms": query_terms,
            "provider": provider,
            # 增强环节的运行状态（默认均为关闭/未使用，便于排查而不影响主流程）
            **({"rerank": rerank_meta} if rerank_meta.get("applied") else {}),
            **(
                {"hyde": {"used": True, "blend": hyde_meta.get("blend")}}
                if hyde_meta.get("used")
                else {}
            ),
        },
    }


def stats():
    idx = build_index()
    return {
        "chunks": idx["total"],
        "terms": len(idx["inverted"]),
        "avgdl": round4(idx["avgdl"], 2),
        "documents": len(idx["docs"]),
        "provider": embedder.active_provider(),
    }
