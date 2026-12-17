'use strict';
/** 组织与身份鉴权服务 API：登录认证 / 当前用户 / 权限清单 */
const express = require('express');
const db = require('../db');
const acl = require('../services/acl');
const faq = require('../services/faq');
const { signToken, verifyPassword, hashPassword, nowIso } = require('../utils');
const { requireAuth } = require('../middlewares/auth');

const router = express.Router();

function menusOf(perms) {
  const all = perms.includes('*');
  return db.all(`SELECT code, name, type, parent, sort FROM permissions WHERE type='menu' ORDER BY sort`)
    .filter((m) => all || perms.includes(m.code))
    .map((m) => ({
      ...m,
      children: db.all(`SELECT code, name, type FROM permissions WHERE parent=? ORDER BY sort`, m.code)
        .filter((c) => all || perms.includes(c.code)),
    }));
}

router.post('/login', (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password) return res.status(400).json({ code: 'BAD_REQUEST', message: '请输入账号与密码' });
  const user = db.get('SELECT * FROM users WHERE username=?', String(username).trim());
  if (!user) return res.status(401).json({ code: 'AUTH_FAILED', message: '账号或密码错误' });
  if (user.status !== 'active') return res.status(403).json({ code: 'USER_DISABLED', message: '账号已被停用，请联系系统管理员' });
  if (!verifyPassword(password, user.password_salt, user.password_hash)) {
    acl.writeAudit({ id: user.id, display_name: user.display_name, ip: req.ip }, 'auth', 'login-failed', user.username, {});
    return res.status(401).json({ code: 'AUTH_FAILED', message: '账号或密码错误' });
  }
  const ctx = acl.buildUserContext(user);
  const token = signToken({ sub: user.id, username: user.username, dep: user.department_id });
  db.run('UPDATE users SET last_login_at=? WHERE id=?', nowIso(), user.id);
  acl.writeAudit({ ...user, ip: req.ip }, 'auth', 'login', user.username, { department: ctx.departmentName, roles: ctx.roleNames });
  const { permissionCodesOf } = require('../middlewares/auth');
  const perms = permissionCodesOf(user);
  res.json({
    token,
    expiresIn: 12 * 3600,
    user: publicUser(user, ctx),
    permissions: perms,
    menus: menusOf(perms),
  });
});

function publicUser(user, ctx) {
  return {
    id: user.id,
    username: user.username,
    displayName: user.display_name,
    departmentId: user.department_id,
    departmentName: ctx?.departmentName || null,
    departmentChain: ctx?.departmentChain || [],
    title: user.title,
    status: user.status,
    roles: (ctx?.roleIds || []).map((id, i) => ({ id, code: ctx.roleCodes[i], name: ctx.roleNames[i] })),
    lastLoginAt: user.last_login_at,
  };
}

router.get('/me', requireAuth, (req, res) => {
  const { permissionCodesOf } = require('../middlewares/auth');
  const perms = permissionCodesOf(req.user);
  res.json({
    user: publicUser(req.user, req.ctx),
    permissions: perms,
    menus: menusOf(perms),
    aclContext: {
      departmentChain: req.ctx.departmentChain,
      roleCodes: req.ctx.roleCodes,
      isSuperAdmin: req.ctx.isSuperAdmin,
    },
  });
});

router.post('/logout', (req, res) => {
  if (req.user) acl.writeAudit({ ...req.user, ip: req.ip }, 'auth', 'logout', req.user.username, {});
  res.json({ ok: true });
});

router.put('/password', requireAuth, (req, res) => {
  const { oldPassword, newPassword } = req.body || {};
  if (!newPassword || String(newPassword).length < 6) {
    return res.status(400).json({ code: 'BAD_REQUEST', message: '新密码长度不得少于 6 位' });
  }
  if (!verifyPassword(oldPassword, req.user.password_salt, req.user.password_hash)) {
    return res.status(400).json({ code: 'BAD_REQUEST', message: '原密码不正确' });
  }
  const { salt, hash } = hashPassword(newPassword);
  db.run('UPDATE users SET password_salt=?, password_hash=? WHERE id=?', salt, hash, req.user.id);
  acl.writeAudit(req.user, 'auth', 'change-password', req.user.username, {});
  res.json({ ok: true });
});

/** 未登录也能看到的平台介绍（登录页展示） */
router.get('/bootstrap', async (req, res) => {
  await faq.refreshCache();
  res.json({
    name: '知源 · 企业知识库管理平台',
    version: '1.0.0',
    demoAccounts: [
      { username: 'admin', password: 'admin123', role: '系统管理员', note: '组织架构 / 角色权限 / 系统配置 / 全量数据' },
      { username: 'zhishiku', password: 'kh123456', role: '知识管理员', note: '文档导入 / 四维权限配置 / FAQ 审核发布 / 缺口处理' },
      { username: 'zhangsan', password: 'user123', role: '普通用户 · 销售部', note: '仅可访问全员公开知识，验证跨部门隔离场景' },
      { username: 'lihr', password: 'user123', role: '普通用户 · 人力资源部', note: '可访问人力资源部共享的高管薪酬知识' },
    ],
  });
});

module.exports = router;
