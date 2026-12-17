"""数据层：基于 Python 标准库 sqlite3（线程本地连接，无原生依赖）。

表结构覆盖：组织/账号/角色/功能权限、知识单元/切片/四维权限实体、
会话与消息、问答审计流水、FAQ 候选与已发布 FAQ、知识缺口、埋点与系统配置。

⚠️ 表名、列名与 Node 参考实现 100% 一致（22 张表），
因此同一个 .db 文件可以被两种实现交替读写，互不破坏。

线程模型：FastAPI 的同步路由与 StreamingResponse 的同步生成器都跑在线程池里，
因此连接必须是「线程本地」，不能跨线程共享同一个 sqlite3.Connection。
"""

import sqlite3
import threading

from . import config

SCHEMA = """
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

-- ============ 组织架构与身份 ============
CREATE TABLE IF NOT EXISTS departments (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  parent_id   TEXT,
  path        TEXT NOT NULL DEFAULT '',     -- /root/child/grand
  level       INTEGER NOT NULL DEFAULT 1,
  sort        INTEGER NOT NULL DEFAULT 0,
  leader      TEXT,
  remark      TEXT,
  created_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,
  username      TEXT NOT NULL UNIQUE,
  password_salt TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  display_name  TEXT NOT NULL,
  department_id TEXT,
  title         TEXT,
  status        TEXT NOT NULL DEFAULT 'active',  -- active | disabled
  created_at    TEXT NOT NULL,
  last_login_at TEXT
);

CREATE TABLE IF NOT EXISTS roles (
  id          TEXT PRIMARY KEY,
  code        TEXT NOT NULL UNIQUE,
  name        TEXT NOT NULL,
  description TEXT,
  is_system   INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS user_roles (
  user_id TEXT NOT NULL,
  role_id TEXT NOT NULL,
  PRIMARY KEY (user_id, role_id)
);

-- 功能权限（菜单 + 按钮操作）树
CREATE TABLE IF NOT EXISTS permissions (
  code      TEXT PRIMARY KEY,      -- 如 knowledge:doc:create
  name      TEXT NOT NULL,
  type      TEXT NOT NULL,         -- menu | action
  parent    TEXT,
  sort      INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS role_permissions (
  role_id     TEXT NOT NULL,
  perm_code   TEXT NOT NULL,
  PRIMARY KEY (role_id, perm_code)
);

-- ============ 知识库 ============
CREATE TABLE IF NOT EXISTS categories (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL UNIQUE,
  sort       INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS documents (
  id            TEXT PRIMARY KEY,
  code          TEXT NOT NULL,              -- KU-20260924-0001
  title         TEXT NOT NULL,
  filename      TEXT,
  ext           TEXT,
  size          INTEGER NOT NULL DEFAULT 0,
  category      TEXT,
  source        TEXT,                       -- upload | batch | folder | builtin
  status        TEXT NOT NULL DEFAULT 'pending', -- pending|parsing|indexing|ready|failed|disabled
  enabled       INTEGER NOT NULL DEFAULT 1,
  chunk_count   INTEGER NOT NULL DEFAULT 0,
  token_count   INTEGER NOT NULL DEFAULT 0,
  char_count    INTEGER NOT NULL DEFAULT 0,
  version       INTEGER NOT NULL DEFAULT 1,
  description   TEXT,
  parse_log     TEXT,
  acl_signature TEXT,                       -- 权限配置指纹，用于缓存失效
  owner_id      TEXT,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS chunks (
  id          TEXT PRIMARY KEY,
  document_id TEXT NOT NULL,
  seq         INTEGER NOT NULL,
  content     TEXT NOT NULL,
  char_count  INTEGER NOT NULL DEFAULT 0,
  token_count INTEGER NOT NULL DEFAULT 0,
  embedding   TEXT,                          -- 向量 JSON（本地哈希嵌入 / 远端 embedding）
  embed_provider TEXT NOT NULL DEFAULT 'local', -- local | openai —— 不同提供方向量不可混算
  embed_dim   INTEGER NOT NULL DEFAULT 512,
  sparse      TEXT,                          -- {term: weight} 稀疏权重，用于 BM25 加速
  heading     TEXT,
  created_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chunks_doc ON chunks(document_id);

-- 四维数据权限实体：global / department / role / user
CREATE TABLE IF NOT EXISTS doc_acl (
  id           TEXT PRIMARY KEY,
  document_id  TEXT NOT NULL,
  subject_type TEXT NOT NULL,
  subject_id   TEXT,                         -- global 为 '_all_'
  created_at   TEXT NOT NULL,
  UNIQUE (document_id, subject_type, subject_id)
);
CREATE INDEX IF NOT EXISTS idx_acl_doc ON doc_acl(document_id);

-- 全局倒排/词频统计，供 BM25 使用
CREATE TABLE IF NOT EXISTS term_stats (
  term TEXT PRIMARY KEY,
  df   INTEGER NOT NULL DEFAULT 0
);

-- ============ 会话与问答 ============
CREATE TABLE IF NOT EXISTS conversations (
  id            TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL,
  title         TEXT NOT NULL DEFAULT '新会话',
  message_count INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_conv_user ON conversations(user_id);

CREATE TABLE IF NOT EXISTS messages (
  id              TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  role            TEXT NOT NULL,             -- user | assistant
  content         TEXT NOT NULL,
  meta            TEXT,
  created_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_msg_conv ON messages(conversation_id);

-- 单次问答审计记录（2.9.8）
CREATE TABLE IF NOT EXISTS qa_logs (
  id              TEXT PRIMARY KEY,
  conversation_id TEXT,
  user_id         TEXT NOT NULL,
  department_id   TEXT,
  role_ids        TEXT,
  question        TEXT NOT NULL,
  question_norm   TEXT,                      -- 归一化问题（聚合/聚类用）
  answer          TEXT,
  recall_ids      TEXT,                      -- 召回单元列表
  allowed_ids     TEXT,                      -- 鉴权通过列表
  denied_ids      TEXT,                      -- 鉴权拦截列表
  citations       TEXT,
  prompt_tokens   INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens    INTEGER NOT NULL DEFAULT 0,
  latency_ms      INTEGER NOT NULL DEFAULT 0,
  retrieval_ms    INTEGER NOT NULL DEFAULT 0,
  gen_ms          INTEGER NOT NULL DEFAULT 0,
  top_score       REAL NOT NULL DEFAULT 0,
  status          TEXT NOT NULL DEFAULT 'ok', -- ok | permission_blocked | no_hit | low_conf | cache_hit | error
  faq_hit         INTEGER NOT NULL DEFAULT 0,
  llm_provider    TEXT,
  created_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_qalog_created ON qa_logs(created_at);
CREATE INDEX IF NOT EXISTS idx_qalog_user ON qa_logs(user_id);

-- 知识单元引用热度（按天汇总，看板「高频引用知识 TOP」）
CREATE TABLE IF NOT EXISTS doc_cite_stats (
  document_id TEXT NOT NULL,
  day         TEXT NOT NULL,
  count       INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (document_id, day)
);

-- 平台访问埋点（PV / UV）
CREATE TABLE IF NOT EXISTS page_views (
  id         TEXT PRIMARY KEY,
  user_id    TEXT,
  path       TEXT,
  day        TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pv_day ON page_views(day);

-- ============ 沉淀：FAQ 与知识缺口 ============
CREATE TABLE IF NOT EXISTS faq_candidates (
  id              TEXT PRIMARY KEY,
  cluster_key     TEXT NOT NULL,
  question        TEXT NOT NULL,
  sample_questions TEXT,                     -- 簇内原始提问样本
  answer          TEXT,
  freq            INTEGER NOT NULL DEFAULT 0,
  confidence      REAL NOT NULL DEFAULT 0,
  related_docs    TEXT,                      -- 关联知识单元
  related_chunks  TEXT,
  status          TEXT NOT NULL DEFAULT 'pending', -- pending | approved | rejected | published
  reviewed_by     TEXT,
  reviewed_at     TEXT,
  review_note     TEXT,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS faqs (
  id            TEXT PRIMARY KEY,
  question      TEXT NOT NULL,
  answer        TEXT NOT NULL,
  normalized    TEXT NOT NULL,               -- 归一化问题，用于缓存键
  embedding     TEXT,
  source_candidate TEXT,
  doc_ids       TEXT,
  category      TEXT,
  enabled       INTEGER NOT NULL DEFAULT 1,
  hit_count     INTEGER NOT NULL DEFAULT 0,
  published_by  TEXT,
  published_at  TEXT,
  created_at    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS gaps (
  id            TEXT PRIMARY KEY,
  question      TEXT NOT NULL,
  normalized    TEXT NOT NULL,
  department_id TEXT,
  sample_user   TEXT,
  freq          INTEGER NOT NULL DEFAULT 0,
  max_score     REAL NOT NULL DEFAULT 0,
  reason        TEXT,                        -- no_hit | low_conf
  suggested_category TEXT,
  status        TEXT NOT NULL DEFAULT 'open',-- open | tasked | resolved | ignored
  task_doc_id   TEXT,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  UNIQUE (normalized, department_id)
);

-- ============ 审计与运维 ============
CREATE TABLE IF NOT EXISTS audit_logs (
  id         TEXT PRIMARY KEY,
  type       TEXT NOT NULL,                  -- acl | doc | auth | org | faq | gap | config
  actor_id   TEXT,
  actor_name TEXT,
  action     TEXT NOT NULL,
  target     TEXT,
  detail     TEXT,
  ip         TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_logs(created_at);

CREATE TABLE IF NOT EXISTS settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ingest_jobs (
  id          TEXT PRIMARY KEY,
  batch_id    TEXT,
  filename    TEXT NOT NULL,
  document_id TEXT,
  status      TEXT NOT NULL DEFAULT 'queued', -- queued|parsing|indexing|ready|failed
  progress    INTEGER NOT NULL DEFAULT 0,
  message     TEXT,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);

-- 轻量知识图谱：课件用 Neo4j 存「实体—关系—实体」，此处用两张关系表实现，
-- 保持零依赖；document_id 承担课件里 item_name 的作用，隔离不同文档的同名实体。
CREATE TABLE IF NOT EXISTS kg_entities (
  id          TEXT PRIMARY KEY,
  document_id TEXT NOT NULL,
  chunk_id    TEXT,
  name        TEXT NOT NULL,
  type        TEXT,
  description TEXT,
  created_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS kg_relations (
  id          TEXT PRIMARY KEY,
  document_id TEXT NOT NULL,
  chunk_id    TEXT,
  head        TEXT NOT NULL,
  relation    TEXT NOT NULL,
  tail        TEXT NOT NULL,
  sentence    TEXT,
  created_at  TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_kg_entities_doc ON kg_entities(document_id);
CREATE INDEX IF NOT EXISTS idx_kg_entities_name ON kg_entities(name);
CREATE INDEX IF NOT EXISTS idx_kg_relations_doc ON kg_relations(document_id);
CREATE INDEX IF NOT EXISTS idx_kg_relations_head ON kg_relations(head);

-- 任务型对话状态（课件「DialogueState」）：每个用户一条，完整状态以 JSON 保存。
-- 保存在库里是为了让对话跨请求继续 —— 同一个任务可以在第二天接着填槽。
CREATE TABLE IF NOT EXISTS dialogue_states (
  user_id    TEXT PRIMARY KEY,
  state      TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- 任务型对话产出的服务工单（权限申请等），让"对话"真正落到业务闭环上
CREATE TABLE IF NOT EXISTS service_requests (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL,
  type       TEXT NOT NULL,
  payload    TEXT NOT NULL,
  status     TEXT NOT NULL DEFAULT 'pending', -- pending|approved|rejected|closed
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_request_user ON service_requests(user_id);
CREATE INDEX IF NOT EXISTS idx_request_type ON service_requests(type);
"""

_local = threading.local()


def _row_to_dict(cursor, row):
    return {d[0]: row[i] for i, d in enumerate(cursor.description)}


def get_db():
    """获取当前线程的连接（首次访问时建连并执行 schema）。"""
    conn = getattr(_local, "conn", None)
    if conn is not None:
        return conn
    config.DB_FILE.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(config.DB_FILE), isolation_level=None, timeout=30)
    conn.row_factory = _row_to_dict
    conn.executescript(SCHEMA)
    _local.conn = conn
    return conn


def close_db():
    conn = getattr(_local, "conn", None)
    if conn is not None:
        try:
            conn.close()
        except Exception:
            pass
        _local.conn = None


def close_all():
    """进程退出时关闭当前线程连接（其余线程连接随线程销毁）。"""
    close_db()


def sanitize(params):
    """参数安全化：bool -> 0/1；其余原样（None 即 SQL NULL）。"""
    out = []
    for p in params:
        if isinstance(p, bool):
            out.append(1 if p else 0)
        else:
            out.append(p)
    return out


def all_rows(sql, *params):
    cur = get_db().execute(sql, sanitize(params))
    return cur.fetchall()


def get(sql, *params):
    cur = get_db().execute(sql, sanitize(params))
    return cur.fetchone()


def run(sql, *params):
    cur = get_db().execute(sql, sanitize(params))
    return {"changes": cur.rowcount, "lastInsertRowid": cur.lastrowid}


class _Tx:
    """显式事务上下文（与 Node 的 db.tx(fn) 语义一致：异常回滚、正常提交）。"""

    def __enter__(self):
        get_db().execute("BEGIN")
        return self

    def __exit__(self, exc_type, exc, tb):
        conn = get_db()
        if exc_type is None:
            conn.execute("COMMIT")
        else:
            try:
                conn.execute("ROLLBACK")
            except Exception:
                pass
        return False


def tx():
    return _Tx()


def set_setting(key, value):
    from .core.security import now_iso

    text = (
        value
        if isinstance(value, str)
        else __import__("json").dumps(value, ensure_ascii=False)
    )
    run(
        "INSERT INTO settings(key, value, updated_at) VALUES(?,?,?) "
        "ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at",
        key,
        text,
        now_iso(),
    )


def get_setting(key, fallback=None):
    import json

    row = get("SELECT value FROM settings WHERE key=?", key)
    if not row:
        return fallback
    try:
        return json.loads(row["value"])
    except Exception:
        return row["value"]
