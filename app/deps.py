"""组织与身份鉴权依赖（FastAPI Dependency）。

  - JWT 登录认证、用户信息解析、部门角色映射
  - RBAC 操作权限拦截（菜单 + 按钮级）

对齐 Node 参考实现 legacy-node/server/middlewares/auth.js。
"""

import threading

from fastapi import Depends, Request

from . import db
from .core.security import verify_token
from .errors import ApiError

_perm_lock = threading.Lock()
_perm_cache = {}
_perm_version = 0


def extract_token(request: Request):
    auth = request.headers.get("authorization") or ""
    if auth.startswith("Bearer "):
        return auth[7:]
    q = request.query_params.get("token")
    if q:
        return str(q)
    xt = request.headers.get("x-token")
    if xt:
        return str(xt)
    return None


def decode_user(request: Request):
    """解析登录态（不强制）。返回 users 表行 dict 或 None。"""
    payload = verify_token(extract_token(request))
    if not payload:
        return None
    user = db.get("SELECT * FROM users WHERE id=?", payload.get("sub"))
    if not user:
        return None
    if user["status"] != "active":
        return None
    return user


def permission_codes_of(user):
    """用户的全部功能权限码；超级管理员返回 ['*']（前端据此放行全量菜单）。"""
    with _perm_lock:
        cached = _perm_cache.get(user["id"])
        if cached is not None and cached["v"] == _perm_version:
            return cached["codes"]
        rows = db.all_rows(
            "SELECT DISTINCT rp.perm_code AS code FROM user_roles ur "
            "JOIN role_permissions rp ON rp.role_id = ur.role_id WHERE ur.user_id = ?",
            user["id"],
        )
        role_codes = [
            r["code"]
            for r in db.all_rows(
                "SELECT r.code FROM user_roles ur JOIN roles r ON r.id=ur.role_id WHERE ur.user_id=?",
                user["id"],
            )
        ]
        codes = [r["code"] for r in rows]
        if "super_admin" in role_codes:
            codes = ["*"]
        _perm_cache[user["id"]] = {"v": _perm_version, "codes": codes}
        return codes


def invalidate_permissions():
    """任何角色/权限/用户变更后调用，使权限缓存立即失效。"""
    global _perm_version
    with _perm_lock:
        _perm_version += 1
        _perm_cache.clear()


class AuthContext:
    __slots__ = ("ctx", "ip", "perms", "user")

    def __init__(self, user, ctx, perms, ip):
        self.user = user
        self.ctx = ctx
        self.perms = perms
        self.ip = ip

    @property
    def uid(self):
        return self.user["id"] if self.user else None


def attach(request: Request) -> AuthContext:
    """解析登录态 + 数据权限上下文 + 功能权限清单（不强制登录）。"""
    from .services import acl as acl_svc

    user = decode_user(request)
    if user:
        ctx = acl_svc.build_user_context(user)
        perms = permission_codes_of(user)
    else:
        ctx, perms = None, []
    ip = request.client.host if request.client else None
    return AuthContext(user, ctx, perms, ip)


def require_auth(auth: AuthContext = Depends(attach)) -> AuthContext:
    if not auth.user:
        raise ApiError(401, "UNAUTHORIZED", "登录态缺失或已过期，请重新登录")
    return auth


def require_perm(*codes):
    """按钮/接口级权限拦截。任一命中即放行（OR 语义），'*' 表示全量放行。"""

    def _dep(request: Request, auth: AuthContext = Depends(attach)) -> AuthContext:
        if not auth.user:
            raise ApiError(401, "UNAUTHORIZED", "登录态缺失或已过期，请重新登录")
        owned = auth.perms or []
        if "*" in owned:
            return auth
        if not any(c in owned for c in codes):
            from .services import acl as acl_svc

            acl_svc.write_audit(
                {**auth.user, "ip": auth.ip},
                "auth",
                "permission-denied",
                str(request.url.path),
                {"need": list(codes)},
            )
            raise ApiError(
                403,
                "FORBIDDEN",
                f"操作受限：当前角色缺少「{' / '.join(codes)}」操作权限",
                {"need": list(codes)},
            )
        return auth

    return _dep
