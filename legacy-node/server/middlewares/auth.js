'use strict';
/**
 * 组织与身份鉴权中间件
 *  - JWT 登录认证、用户信息解析、部门角色映射
 *  - RBAC 操作权限拦截（菜单 + 按钮级）
 */
const db = require('../db');
const acl = require('../services/acl');
const { verifyToken } = require('../utils');

function extractToken(req) {
  const h = req.headers.authorization || '';
  if (h.startsWith('Bearer ')) return h.slice(7);
  if (req.query && req.query.token) return String(req.query.token);
  if (req.headers['x-token']) return String(req.headers['x-token']);
  return null;
}

/** 解析登录态（不强制） */
function decodeUser(req) {
  const payload = verifyToken(extractToken(req));
  if (!payload) return null;
  const user = db.get('SELECT * FROM users WHERE id=?', payload.sub);
  if (!user) return null;
  if (user.status !== 'active') return null;
  return user;
}

function attach(req, res, next) {
  const user = decodeUser(req);
  if (user) {
    req.user = user;
    req.ctx = acl.buildUserContext(user);
    req.perms = permissionCodesOf(user);
  } else {
    req.user = null;
    req.ctx = null;
    req.perms = [];
  }
  next();
}

const permCache = new Map();
let permVersion = 0;

function permissionCodesOf(user) {
  if (permCache.has(user.id) && permCache.get(user.id).v === permVersion) {
    return permCache.get(user.id).codes;
  }
  const rows = db.all(
    `SELECT DISTINCT rp.perm_code AS code
     FROM user_roles ur JOIN role_permissions rp ON rp.role_id = ur.role_id
     WHERE ur.user_id = ?`, user.id
  );
  const roleCodes = db.all(
    `SELECT r.code FROM user_roles ur JOIN roles r ON r.id=ur.role_id WHERE ur.user_id=?`, user.id
  ).map((r) => r.code);
  let codes = rows.map((r) => r.code);
  if (roleCodes.includes('super_admin')) codes = ['*'];
  permCache.set(user.id, { v: permVersion, codes });
  return codes;
}

function invalidatePermissions() {
  permVersion++;
  permCache.clear();
}

function requireAuth(req, res, next) {
  if (!req.user) {
    return res.status(401).json({ code: 'UNAUTHORIZED', message: '登录态缺失或已过期，请重新登录' });
  }
  next();
}

/** 按钮/接口级权限拦截 */
function requirePerm(...codes) {
  return (req, res, next) => {
    if (!req.user) return res.status(401).json({ code: 'UNAUTHORIZED', message: '登录态缺失或已过期，请重新登录' });
    const owned = req.perms || [];
    if (owned.includes('*')) return next();
    const ok = codes.some((c) => owned.includes(c));
    if (!ok) {
      acl.writeAudit({ ...req.user, ip: req.ip }, 'auth', 'permission-denied', req.originalUrl, { need: codes });
      return res.status(403).json({
        code: 'FORBIDDEN',
        message: `操作受限：当前角色缺少「${codes.join(' / ')}」操作权限`,
        need: codes,
      });
    }
    next();
  };
}

/** 仅管理员可访问（超级管理员） */
function requireSuperAdmin(req, res, next) {
  if (!req.ctx?.isSuperAdmin) {
    return res.status(403).json({ code: 'FORBIDDEN', message: '该操作仅限系统管理员执行' });
  }
  next();
}

module.exports = { attach, requireAuth, requirePerm, requireSuperAdmin, permissionCodesOf, invalidatePermissions, extractToken, decodeUser };
