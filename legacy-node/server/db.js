'use strict';
/**
 * 数据层：基于 Node 内置 node:sqlite（同步 API，零原生依赖）。
 * 表结构覆盖：组织/账号/角色/功能权限、知识单元/切片/四维权限实体、
 * 会话与消息、问答审计流水、FAQ 候选与已发布 FAQ、知识缺口、埋点与系统配置。
 */
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const path = require('node:path');
const config = require('./config');

let db = null;

const SCHEMA = `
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
`;

function getDb() {
  if (db) return db;
  db = new DatabaseSync(config.DB_FILE);
  db.exec(SCHEMA);
  return db;
}

function closeDb() {
  if (db) { try { db.close(); } catch {} db = null; }
}

/** 参数安全化：undefined -> null，boolean -> 0/1 */
function sanitize(params) {
  return params.map((p) => {
    if (p === undefined) return null;
    if (typeof p === 'boolean') return p ? 1 : 0;
    if (p instanceof Date) return p.toISOString();
    return p;
  });
}

const all = (sql, ...params) => getDb().prepare(sql).all(...sanitize(params));
const get = (sql, ...params) => getDb().prepare(sql).get(...sanitize(params));
const run = (sql, ...params) => {
  const r = getDb().prepare(sql).run(...sanitize(params));
  return { changes: Number(r.changes), lastInsertRowid: r.lastInsertRowid != null ? Number(r.lastInsertRowid) : null };
};
const exec = (sql) => getDb().exec(sql);
function tx(fn) {
  const d = getDb();
  d.exec('BEGIN');
  try {
    const out = fn();
    d.exec('COMMIT');
    return out;
  } catch (e) {
    try { d.exec('ROLLBACK'); } catch {}
    throw e;
  }
}

function setSetting(key, value) {
  const now = new Date().toISOString();
  run(
    `INSERT INTO settings(key, value, updated_at) VALUES(?,?,?)
     ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
    key, typeof value === 'string' ? value : JSON.stringify(value), now
  );
}
function getSetting(key, fallback = null) {
  const row = get('SELECT value FROM settings WHERE key=?', key);
  if (!row) return fallback;
  try { return JSON.parse(row.value); } catch { return row.value; }
}

function ensureDir(p) { if (!fs.existsSync(p)) fs.mkdirSync(p, { recursive: true }); return p; }

module.exports = { getDb, closeDb, all, get, run, exec, tx, setSetting, getSetting, ensureDir, DB_FILE: config.DB_FILE, path };
