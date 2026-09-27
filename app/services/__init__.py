"""业务服务层。

分层与 Node 参考实现一一对应：
    acl        四维混合数据权限鉴权引擎
    parser     文档解析（PDF / Markdown / Word / TXT）
    chunker    语义切片
    embedder   向量化适配层（本地哈希 / OpenAI 兼容）
    retriever  混合检索（向量 + BM25 + RRF + MMR）
    composer   提示词编排与抽取式生成
    llm        大模型适配层
    faq        FAQ 挖掘 / 审核 / 发布 / 缓存
    gap        知识缺口闭环
    metrics    日志采集与看板聚合
    ingest     知识入库流水线
    agent      Agent 端 AI 鉴权问答引擎
"""
