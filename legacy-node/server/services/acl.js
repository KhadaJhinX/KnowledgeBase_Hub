'use strict';
/**
 * 动态数据权限鉴权引擎（四维混合数据权限）
 *
 * 规则（对应 2.9.4）：
 *  1) 默认状态下知识单元无任何公开访问权限——没有配置任何 ACL 实体 => 仅创建者/系统管理员可见
 *  2) 每个知识单元可独立配置 4 类权限实体：global / department / role / user
 *  3) 判定采用「充分条件 OR 逻辑」：满足任意一个已配置实体即放行
 *  4) 部门权限向下继承：授权给部门 D，则 D 及其所有后代部门的成员均可访问
 *
 * 性能：ACL 全量缓存在内存中，命中 O(1) 集合查找；任何 ACL 变更通过版本号使缓存立即失效
 */
const db = require('../db');
const { nowIso, uid } = require('../utils');

const SUBJECT_TYPES = ['global', 'department', 'role', 'user'];
const SUBJECT_LABEL = { global: '全局公开', department: '部门共享', role: '角色可见', user: '个人专属' };

let cache = null;      // Map<docId, {global:boolean, departments:Set, roles:Set, users:Set}>
let version = 0;       // 缓存版本
let builtVersion = -1;
const depCache = new Map(); // departmentId -> {self, name, chain:Set(自身+祖先), descendants:Set}

function invalidate() {
  version++;
}

function depInfo(departmentId) {
  if (!departmentId) return { id: null, chain: new Set(), name: null };
  if (depCache.has(departmentId)) return depCache.get(departmentId);
  const row = db.get('SELECT * FROM departments WHERE id=?', departmentId);
  if (!row) {
    const fallback = { id: departmentId, name: departmentId, chain: new Set([departmentId]), path: '' };
    depCache.set(departmentId, fallback);
    return fallback;
  }
  const chain = new Set();
  if (row.path) row.path.split('/').filter(Boolean).forEach((p) => chain.add(p));
  chain.add(row.id);
  const info = { id: row.id, name: row.name, chain, path: row.path };
  depCache.set(departmentId, info);
  return info;
}

/** 判断目标部门 targetId 是否位于 departmentId（含自身）的子树内 */
function isDescendantOrSelf(departmentId, targetId) {
  if (!departmentId || !targetId) return false;
  if (departmentId === targetId) return true;
  const target = depInfo(targetId);
  return target.chain.has(departmentId);
}

function buildCache() {
  if (cache && builtVersion === version) return cache;
  const rows = db.all('SELECT document_id, subject_type, subject_id FROM doc_acl');
  const map = new Map();
  for (const r of rows) {
    let entry = map.get(r.document_id);
    if (!entry) {
      entry = { global: false, departments: new Set(), roles: new Set(), users: new Set() };
      map.set(r.document_id, entry);
    }
    switch (r.subject_type) {
      case 'global': entry.global = true; break;
      case 'department': entry.departments.add(r.subject_id); break;
      case 'role': entry.roles.add(r.subject_id); break;
      case 'user': entry.users.add(r.subject_id); break;
    }
  }
  cache = map;
  builtVersion = version;
  return cache;
}

function aclOf(docId) {
  const c = buildCache();
  return c.get(docId) || { global: false, departments: new Set(), roles: new Set(), users: new Set() };
}

/** 是否已配置任何权限实体 */
function hasAcl(docId) {
  const a = aclOf(docId);
  return a.global || a.departments.size > 0 || a.roles.size > 0 || a.users.size > 0;
}

/**
 * 提取当前会话用户的数据权限上下文
 * 对应「AI 检索动态鉴权规则」第 1 条：身份 + 直属部门（含继承链）+ 角色集合
 */
function buildUserContext(user) {
  if (!user) return null;
  const roles = db.all(
    `SELECT r.id, r.code, r.name FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = ?`,
    user.id
  );
  const dep = depInfo(user.department_id);
  return {
    userId: user.id,
    username: user.username,
    displayName: user.display_name,
    departmentId: user.department_id || null,
    departmentName: dep.name || null,
    departmentChain: [...(dep.chain || [])],
    roleIds: roles.map((r) => r.id),
    roleCodes: roles.map((r) => r.code),
    roleNames: roles.map((r) => r.name),
    isSuperAdmin: roles.some((r) => r.code === 'super_admin'),
  };
}

/**
 * 判定单个知识单元的访问权（充分条件 OR）
 * @returns {{allowed:boolean, reasons:string[], matched:string|null}}
 */
function evaluate(ctx, docId, aclOverride = null) {
  const acl = aclOverride || aclOf(docId);
  const reasons = [];
  if (!ctx) return { allowed: false, reasons: ['未认证用户'], matched: null };

  if (acl.global) reasons.push('命中【全局公开】权限');
  if (ctx.userId && acl.users.has(ctx.userId)) reasons.push('命中【个人专属】权限');
  if (ctx.roleIds && ctx.roleIds.some((rid) => acl.roles.has(rid))) {
    const hit = ctx.roleIds.filter((rid) => acl.roles.has(rid));
    const roleNames = db.all(
      `SELECT name FROM roles WHERE id IN (${hit.map(() => '?').join(',')})`, ...hit
    ).map((r) => r.name);
    reasons.push(`命中【角色可见】权限（${roleNames.join('、')}）`);
  }
  if (ctx.departmentId && [...acl.departments].some((d) => isDescendantOrSelf(d, ctx.departmentId))) {
    const hitDeps = [...acl.departments].filter((d) => isDescendantOrSelf(d, ctx.departmentId));
    const names = hitDeps.map((d) => depInfo(d).name || d);
    reasons.push(`命中【部门共享】权限（${names.join('、')}${hitDeps.some((d) => d !== ctx.departmentId) ? '，含上级部门授权' : ''}）`);
  }
  if (ctx.isSuperAdmin) reasons.push('超级管理员全量放行');

  const allowed = reasons.length > 0;
  return { allowed, reasons, matched: reasons.length ? reasons[0] : null };
}

/**
 * 批量过滤候选知识单元
 * @param {object} ctx 用户数据权限上下文
 * @param {Array<{chunkId:string, documentId:string, ...}>} candidates 混合检索候选
 * @returns {{allowed:Array, denied:Array, decisions:Array}}
 */
function filterCandidates(ctx, candidates) {
  const allowed = [];
  const denied = [];
  const decisions = [];
  for (const c of candidates) {
    const acl = aclOf(c.documentId);
    const verdict = evaluate(ctx, c.documentId, acl);
    const decision = {
      chunkId: c.chunkId,
      documentId: c.documentId,
      allowed: verdict.allowed,
      matched: verdict.matched,
      reason: verdict.reasons.join('；') || '该知识单元未配置任何数据权限实体，默认不可访问',
      aclSummary: summarizeAcl(acl),
    };
    decisions.push(decision);
    if (verdict.allowed) allowed.push({ ...c, aclReason: decision.reason });
    else denied.push({ ...c, aclReason: decision.reason });
  }
  return { allowed, denied, decisions };
}

function summarizeAcl(acl) {
  const out = [];
  if (acl.global) out.push('全局公开');
  for (const d of acl.departments) out.push(`部门:${depInfo(d).name || d}`);
  if (acl.roles.size) {
    const rows = db.all(`SELECT name FROM roles WHERE id IN (${[...acl.roles].map(() => '?').join(',')})`, ...acl.roles);
    rows.forEach((r) => out.push(`角色:${r.name}`));
  }
  for (const u of acl.users) {
    const row = db.get('SELECT display_name FROM users WHERE id=?', u);
    out.push(`人员:${row ? row.display_name : u}`);
  }
  return out;
}

// --------------------------------------------------------- ACL 写操作
function setAcl(documentId, subjects, actor) {
  const before = db.all('SELECT subject_type, subject_id FROM doc_acl WHERE document_id=?', documentId);
  db.tx(() => {
    db.run('DELETE FROM doc_acl WHERE document_id=?', documentId);
    const now = nowIso();
    for (const s of subjects) {
      if (!SUBJECT_TYPES.includes(s.type)) continue;
      const subjectId = s.type === 'global' ? '_all_' : s.id;
      if (!subjectId) continue;
      db.run(
        `INSERT OR IGNORE INTO doc_acl(id, document_id, subject_type, subject_id, created_at) VALUES(?,?,?,?,?)`,
        uid('acl'), documentId, s.type, subjectId, now
      );
    }
    const sig = signature(documentId);
    db.run('UPDATE documents SET acl_signature=?, updated_at=? WHERE id=?', sig, now, documentId);
  });
  invalidate();
  const after = db.all('SELECT subject_type, subject_id FROM doc_acl WHERE document_id=?', documentId);
  writeAudit(actor, 'acl', 'update', documentId, { before, after });
  return { subjects: listAcl(documentId) };
}

function signature(documentId) {
  const rows = db.all('SELECT subject_type, subject_id FROM doc_acl WHERE document_id=? ORDER BY subject_type, subject_id', documentId);
  return rows.map((r) => `${r.subject_type}:${r.subject_id}`).join('|');
}

function listAcl(documentId) {
  const rows = db.all('SELECT * FROM doc_acl WHERE document_id=? ORDER BY subject_type', documentId);
  const out = [];
  for (const r of rows) {
    let name = '';
    if (r.subject_type === 'global') name = '全部用户';
    else if (r.subject_type === 'department') name = (depInfo(r.subject_id).name || r.subject_id) + (depInfo(r.subject_id).path ? '' : '（部门已删除）');
    else if (r.subject_type === 'role') {
      const role = db.get('SELECT name FROM roles WHERE id=?', r.subject_id);
      name = role ? role.name : r.subject_id;
    } else if (r.subject_type === 'user') {
      const u = db.get('SELECT display_name FROM users WHERE id=?', r.subject_id);
      name = u ? u.display_name : r.subject_id;
    }
    out.push({ type: r.subject_type, id: r.subject_id, name, label: SUBJECT_LABEL[r.subject_type] });
  }
  return out;
}

function writeAudit(actor, type, action, target, detail) {
  db.run(
    `INSERT INTO audit_logs(id,type,actor_id,actor_name,action,target,detail,ip,created_at) VALUES(?,?,?,?,?,?,?,?,?)`,
    uid('aud'), type, actor?.id || null, actor?.display_name || actor?.username || 'system', action,
    target || null, JSON.stringify(detail || {}), actor?.ip || null, nowIso()
  );
}

module.exports = {
  SUBJECT_TYPES, SUBJECT_LABEL,
  buildUserContext, evaluate, filterCandidates, aclOf, hasAcl, listAcl, setAcl, signature,
  summarizeAcl, invalidate, writeAudit, depInfo, isDescendantOrSelf, buildCache,
};
