'use strict';
/** 组织架构与系统配置服务 API：部门树 / 用户 / 角色 / 功能权限树 */
const express = require('express');
const db = require('../db');
const acl = require('../services/acl');
const { uid, nowIso, hashPassword } = require('../utils');
const { requireAuth, requirePerm, invalidatePermissions } = require('../middlewares/auth');
const { PERMISSION_TREE, flattenPermissions } = require('../constants/permissions');

const router = express.Router();

// ------------------------------------------------------------ 部门树
function buildDepTree() {
  const rows = db.all('SELECT * FROM departments ORDER BY sort, created_at');
  const counts = db.all('SELECT department_id, COUNT(*) AS c FROM users GROUP BY department_id');
  const cmap = new Map(counts.map((c) => [c.department_id, c.c]));
  const nodes = rows.map((r) => ({ ...r, userCount: cmap.get(r.id) || 0, children: [] }));
  const map = new Map(nodes.map((n) => [n.id, n]));
  const roots = [];
  for (const n of nodes) {
    if (n.parent_id && map.has(n.parent_id)) map.get(n.parent_id).children.push(n);
    else roots.push(n);
  }
  return { roots, flat: rows };
}

router.get('/departments', requireAuth, requirePerm('org:dept:view', 'knowledge:doc:acl', 'menu:knowledge', 'menu:chat'), (req, res) => {
  const { roots } = buildDepTree();
  res.json({ tree: roots });
});

router.post('/departments', requireAuth, requirePerm('org:dept:create'), (req, res) => {
  const { name, parentId, leader, remark, sort } = req.body || {};
  if (!name) return res.status(400).json({ code: 'BAD_REQUEST', message: '部门名称不能为空' });
  const parent = parentId ? db.get('SELECT * FROM departments WHERE id=?', parentId) : null;
  if (parentId && !parent) return res.status(400).json({ code: 'BAD_REQUEST', message: '上级部门不存在' });
  const id = uid('dept');
  const path = parent ? `${parent.path}/${parent.id}` : '';
  const level = parent ? parent.level + 1 : 1;
  db.run(
    'INSERT INTO departments(id,name,parent_id,path,level,sort,leader,remark,created_at) VALUES(?,?,?,?,?,?,?,?,?)',
    id, name, parentId || null, path, level, sort || 0, leader || null, remark || null, nowIso()
  );
  acl.writeAudit(req.user, 'org', 'create-dept', id, { name, parentId });
  res.json({ ok: true, id, department: db.get('SELECT * FROM departments WHERE id=?', id) });
});

router.put('/departments/:id', requireAuth, requirePerm('org:dept:update'), (req, res) => {
  const dep = db.get('SELECT * FROM departments WHERE id=?', req.params.id);
  if (!dep) return res.status(404).json({ code: 'NOT_FOUND', message: '部门不存在' });
  const { name, leader, remark, sort, parentId } = req.body || {};
  if (parentId && parentId === dep.id) return res.status(400).json({ code: 'BAD_REQUEST', message: '上级部门不能是自己' });
  let path = dep.path; let level = dep.level;
  if (parentId !== undefined && parentId !== dep.parent_id) {
    if (parentId && depInfoDescendant(dep.id, parentId)) {
      return res.status(400).json({ code: 'BAD_REQUEST', message: '不能将部门移动到自己的下级部门' });
    }
    const parent = parentId ? db.get('SELECT * FROM departments WHERE id=?', parentId) : null;
    path = parent ? `${parent.path}/${parent.id}` : '';
    level = parent ? parent.level + 1 : 1;
  }
  db.tx(() => {
    db.run(
      `UPDATE departments SET name=COALESCE(?,name), leader=?, remark=?, sort=COALESCE(?,sort), parent_id=?, path=?, level=? WHERE id=?`,
      name ?? null, leader ?? dep.leader, remark ?? dep.remark, sort ?? null, parentId ?? dep.parent_id, path, level, dep.id
    );
    // 同步更新子孙部门 path / level
    const descendants = db.all('SELECT * FROM departments WHERE path LIKE ?', `%${dep.id}%`);
    for (const d of descendants) {
      if (d.id === dep.id) continue;
      const newPath = d.path.replace(new RegExp(`(^|/)${dep.id}/.*$`), (m) => `${path}${path ? '/' : ''}${dep.id}${m.slice(m.indexOf(dep.id) + dep.id.length)}`);
      db.run('UPDATE departments SET path=?, level=? WHERE id=?', newPath, newPath.split('/').filter(Boolean).length + 1, d.id);
    }
  });
  acl.writeAudit(req.user, 'org', 'update-dept', dep.id, req.body);
  res.json({ ok: true, department: db.get('SELECT * FROM departments WHERE id=?', dep.id) });
});

function depInfoDescendant(ancestorId, candidateId) {
  const c = db.get('SELECT * FROM departments WHERE id=?', candidateId);
  if (!c) return false;
  return c.path.split('/').filter(Boolean).includes(ancestorId);
}

router.delete('/departments/:id', requireAuth, requirePerm('org:dept:delete'), (req, res) => {
  const dep = db.get('SELECT * FROM departments WHERE id=?', req.params.id);
  if (!dep) return res.status(404).json({ code: 'NOT_FOUND', message: '部门不存在' });
  const child = db.get('SELECT COUNT(*) AS c FROM departments WHERE parent_id=?', dep.id).c;
  if (child) return res.status(400).json({ code: 'BAD_REQUEST', message: '该部门下存在子部门，请先处理子部门' });
  const users = db.get('SELECT COUNT(*) AS c FROM users WHERE department_id=?', dep.id).c;
  if (users) return res.status(400).json({ code: 'BAD_REQUEST', message: `该部门下仍有 ${users} 名用户，请先调整用户部门` });
  db.run('DELETE FROM departments WHERE id=?', dep.id);
  acl.writeAudit(req.user, 'org', 'delete-dept', dep.id, { name: dep.name });
  res.json({ ok: true });
});

// ------------------------------------------------------------ 用户
router.get('/users', requireAuth, requirePerm('org:user:view', 'knowledge:doc:acl', 'menu:knowledge'), (req, res) => {
  const { keyword = '', departmentId = '', status = '', includeDescendants } = req.query;
  const cond = [];
  const params = [];
  if (keyword) { cond.push('(u.username LIKE ? OR u.display_name LIKE ? OR u.title LIKE ?)'); params.push(`%${keyword}%`, `%${keyword}%`, `%${keyword}%`); }
  if (departmentId) {
    if (includeDescendants === 'true') {
      const dep = db.get('SELECT * FROM departments WHERE id=?', departmentId);
      cond.push(`(u.department_id = ? OR u.department_id IN (SELECT id FROM departments WHERE path LIKE ?))`);
      params.push(departmentId, dep ? `%${dep.id}%` : '%__none__%');
    } else { cond.push('u.department_id = ?'); params.push(departmentId); }
  }
  if (status) { cond.push('u.status = ?'); params.push(status); }
  const where = cond.length ? `WHERE ${cond.join(' AND ')}` : '';
  const rows = db.all(
    `SELECT u.id,u.username,u.display_name,u.department_id,u.title,u.status,u.created_at,u.last_login_at, d.name AS department_name
     FROM users u LEFT JOIN departments d ON d.id=u.department_id ${where} ORDER BY u.created_at ASC`, ...params
  );
  const roleRows = db.all(
    `SELECT ur.user_id, r.id, r.code, r.name FROM user_roles ur JOIN roles r ON r.id=ur.role_id`
  );
  const roleMap = new Map();
  for (const r of roleRows) {
    if (!roleMap.has(r.user_id)) roleMap.set(r.user_id, []);
    roleMap.get(r.user_id).push({ id: r.id, code: r.code, name: r.name });
  }
  res.json({ items: rows.map((r) => ({ ...r, roles: roleMap.get(r.id) || [] })) });
});

router.post('/users', requireAuth, requirePerm('org:user:create'), (req, res) => {
  const { username, password, displayName, departmentId, title, roleIds = [] } = req.body || {};
  if (!username || !password) return res.status(400).json({ code: 'BAD_REQUEST', message: '账号与初始密码不能为空' });
  if (db.get('SELECT id FROM users WHERE username=?', username)) {
    return res.status(400).json({ code: 'BAD_REQUEST', message: '该登录账号已存在' });
  }
  const { salt, hash } = hashPassword(password);
  const id = uid('user');
  db.tx(() => {
    db.run(
      'INSERT INTO users(id,username,password_salt,password_hash,display_name,department_id,title,status,created_at) VALUES(?,?,?,?,?,?,?,?,?)',
      id, username, salt, hash, displayName || username, departmentId || null, title || null, 'active', nowIso()
    );
    for (const rid of roleIds) {
      if (db.get('SELECT id FROM roles WHERE id=?', rid)) db.run('INSERT OR IGNORE INTO user_roles(user_id,role_id) VALUES(?,?)', id, rid);
    }
  });
  invalidatePermissions();
  acl.writeAudit(req.user, 'org', 'create-user', id, { username, departmentId, roleIds });
  res.json({ ok: true, id });
});

router.put('/users/:id', requireAuth, requirePerm('org:user:update'), (req, res) => {
  const user = db.get('SELECT * FROM users WHERE id=?', req.params.id);
  if (!user) return res.status(404).json({ code: 'NOT_FOUND', message: '用户不存在' });
  const { displayName, departmentId, title, status, roleIds, password } = req.body || {};
  db.tx(() => {
    db.run(
      `UPDATE users SET display_name=COALESCE(?,display_name), department_id=?, title=?, status=COALESCE(?,status) WHERE id=?`,
      displayName ?? null, departmentId ?? user.department_id, title ?? user.title, status ?? null, user.id
    );
    if (Array.isArray(roleIds)) {
      db.run('DELETE FROM user_roles WHERE user_id=?', user.id);
      for (const rid of roleIds) {
        if (db.get('SELECT id FROM roles WHERE id=?', rid)) db.run('INSERT OR IGNORE INTO user_roles(user_id,role_id) VALUES(?,?)', user.id, rid);
      }
    }
    if (password) {
      const { salt, hash } = hashPassword(password);
      db.run('UPDATE users SET password_salt=?, password_hash=? WHERE id=?', salt, hash, user.id);
    }
  });
  invalidatePermissions();
  acl.writeAudit(req.user, 'org', 'update-user', user.id, { ...req.body, password: password ? '***' : undefined });
  res.json({ ok: true });
});

router.delete('/users/:id', requireAuth, requirePerm('org:user:delete'), (req, res) => {
  const user = db.get('SELECT * FROM users WHERE id=?', req.params.id);
  if (!user) return res.status(404).json({ code: 'NOT_FOUND', message: '用户不存在' });
  if (user.username === 'admin') return res.status(400).json({ code: 'BAD_REQUEST', message: '内置超级管理员账号不可删除' });
  db.tx(() => {
    db.run('DELETE FROM user_roles WHERE user_id=?', user.id);
    db.run('UPDATE documents SET owner_id=NULL WHERE owner_id=?', user.id);
    db.run('DELETE FROM users WHERE id=?', user.id);
  });
  invalidatePermissions();
  acl.writeAudit(req.user, 'org', 'delete-user', user.id, { username: user.username });
  res.json({ ok: true });
});

// ------------------------------------------------------------ 角色
router.get('/roles', requireAuth, (req, res) => {
  const rows = db.all('SELECT * FROM roles ORDER BY is_system DESC, created_at ASC');
  const permRows = db.all('SELECT role_id, perm_code FROM role_permissions');
  const userCount = db.all('SELECT role_id, COUNT(*) AS c FROM user_roles GROUP BY role_id');
  const umap = new Map(userCount.map((u) => [u.role_id, u.c]));
  const pmap = new Map();
  for (const p of permRows) {
    if (!pmap.has(p.role_id)) pmap.set(p.role_id, []);
    pmap.get(p.role_id).push(p.perm_code);
  }
  res.json({
    items: rows.map((r) => ({
      ...r,
      permissions: r.code === 'super_admin' ? ['*'] : (pmap.get(r.id) || []),
      userCount: umap.get(r.id) || 0,
    })),
  });
});

router.post('/roles', requireAuth, requirePerm('org:role:create'), (req, res) => {
  const { code, name, description, permissions = [] } = req.body || {};
  if (!code || !name) return res.status(400).json({ code: 'BAD_REQUEST', message: '角色编码与名称不能为空' });
  if (!/^[a-z][a-z0-9_]{1,30}$/.test(code)) return res.status(400).json({ code: 'BAD_REQUEST', message: '角色编码仅支持小写字母、数字与下划线' });
  if (db.get('SELECT id FROM roles WHERE code=?', code)) return res.status(400).json({ code: 'BAD_REQUEST', message: '角色编码已存在' });
  const id = uid('role');
  db.tx(() => {
    db.run('INSERT INTO roles(id,code,name,description,is_system,created_at) VALUES(?,?,?,?,0,?)', id, code, name, description || null, nowIso());
    for (const p of permissions) db.run('INSERT OR IGNORE INTO role_permissions(role_id,perm_code) VALUES(?,?)', id, p);
  });
  invalidatePermissions();
  acl.writeAudit(req.user, 'org', 'create-role', id, { code, name, permissions });
  res.json({ ok: true, id });
});

router.put('/roles/:id', requireAuth, requirePerm('org:role:update', 'org:role:assign'), (req, res) => {
  const role = db.get('SELECT * FROM roles WHERE id=?', req.params.id);
  if (!role) return res.status(404).json({ code: 'NOT_FOUND', message: '角色不存在' });
  const { name, description, permissions } = req.body || {};
  if (role.code === 'super_admin' && Array.isArray(permissions)) {
    return res.status(400).json({ code: 'BAD_REQUEST', message: '系统管理员角色拥有全量权限，不可修改权限项' });
  }
  db.tx(() => {
    db.run('UPDATE roles SET name=COALESCE(?,name), description=COALESCE(?,description) WHERE id=?', name ?? null, description ?? null, role.id);
    if (Array.isArray(permissions)) {
      db.run('DELETE FROM role_permissions WHERE role_id=?', role.id);
      for (const p of permissions) db.run('INSERT OR IGNORE INTO role_permissions(role_id,perm_code) VALUES(?,?)', role.id, p);
    }
  });
  invalidatePermissions();
  acl.writeAudit(req.user, 'org', 'update-role', role.id, { name, permissionCount: permissions?.length });
  res.json({ ok: true });
});

router.delete('/roles/:id', requireAuth, requirePerm('org:role:delete'), (req, res) => {
  const role = db.get('SELECT * FROM roles WHERE id=?', req.params.id);
  if (!role) return res.status(404).json({ code: 'NOT_FOUND', message: '角色不存在' });
  if (role.is_system) return res.status(400).json({ code: 'BAD_REQUEST', message: '系统内置角色不可删除' });
  const used = db.get('SELECT COUNT(*) AS c FROM user_roles WHERE role_id=?', role.id).c;
  if (used) return res.status(400).json({ code: 'BAD_REQUEST', message: `该角色仍被 ${used} 个用户使用，请先解绑` });
  db.tx(() => {
    db.run('DELETE FROM role_permissions WHERE role_id=?', role.id);
    db.run('DELETE FROM roles WHERE id=?', role.id);
  });
  invalidatePermissions();
  acl.writeAudit(req.user, 'org', 'delete-role', role.id, { code: role.code });
  res.json({ ok: true });
});

// ------------------------------------------------------------ 权限树 / 权限实体选择器数据源
router.get('/permission-tree', requireAuth, (req, res) => {
  const flat = flattenPermissions();
  const groupPerms = new Map();
  for (const p of flat) groupPerms.set(p.code, p);
  const tree = PERMISSION_TREE.map((node) => ({
    code: node.code, name: node.name, type: node.type,
    children: (node.children || []).map((c) => ({ ...groupPerms.get(c.code), ...c })),
  }));
  res.json({ tree, total: flat.length });
});

/** 权限实体选择器：部门树 + 角色列表 + 用户列表 一体化数据源 */
router.get('/subjects', requireAuth, (req, res) => {
  const { roots } = buildDepTree();
  const roles = db.all('SELECT id, code, name, description FROM roles ORDER BY is_system DESC, created_at ASC');
  const users = db.all(
    `SELECT u.id, u.username, u.display_name, u.title, u.status, u.department_id, d.name AS department_name
     FROM users u LEFT JOIN departments d ON d.id=u.department_id ORDER BY d.name, u.display_name`
  );
  res.json({
    departments: roots,
    roles,
    users: users.map((u) => ({ ...u, label: `${u.display_name}（${u.department_name || '未分配'}）` })),
  });
});

module.exports = router;
