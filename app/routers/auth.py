"""组织与身份鉴权服务 API：登录认证 / 当前用户 / 权限清单。"""

from fastapi import APIRouter, Depends, Request

from .. import db
from ..core.security import hash_password, now_iso, sign_token, verify_password
from ..deps import AuthContext, permission_codes_of, require_auth
from ..deps import attach as optional_auth
from ..errors import ApiError
from ..services import acl, faq

router = APIRouter()


def menus_of(perms):
    all_perms = "*" in perms
    menus = db.all_rows(
        "SELECT code, name, type, parent, sort FROM permissions WHERE type='menu' ORDER BY sort"
    )
    out = []
    for m in menus:
        if not (all_perms or m["code"] in perms):
            continue
        children = [
            c
            for c in db.all_rows(
                "SELECT code, name, type FROM permissions WHERE parent=? ORDER BY sort",
                m["code"],
            )
            if all_perms or c["code"] in perms
        ]
        out.append({**m, "children": children})
    return out


def public_user(user, ctx):
    return {
        "id": user["id"],
        "username": user["username"],
        "displayName": user["display_name"],
        "departmentId": user["department_id"],
        "departmentName": (ctx or {}).get("departmentName"),
        "departmentChain": (ctx or {}).get("departmentChain") or [],
        "title": user["title"],
        "status": user["status"],
        "roles": [
            {
                "id": i,
                "code": (ctx or {}).get("roleCodes", [])[n],
                "name": (ctx or {}).get("roleNames", [])[n],
            }
            for n, i in enumerate((ctx or {}).get("roleIds") or [])
        ],
        "lastLoginAt": user["last_login_at"],
    }


@router.post("/login")
async def login(request: Request):
    body = await _json(request)
    username = body.get("username")
    password = body.get("password")
    if not username or not password:
        raise ApiError(400, "BAD_REQUEST", "请输入账号与密码")
    user = db.get("SELECT * FROM users WHERE username=?", str(username).strip())
    if not user:
        raise ApiError(401, "AUTH_FAILED", "账号或密码错误")
    if user["status"] != "active":
        raise ApiError(403, "USER_DISABLED", "账号已被停用，请联系系统管理员")
    if not verify_password(password, user["password_salt"], user["password_hash"]):
        acl.write_audit(
            {
                "id": user["id"],
                "display_name": user["display_name"],
                "ip": _client_ip(request),
            },
            "auth",
            "login-failed",
            user["username"],
            {},
        )
        raise ApiError(401, "AUTH_FAILED", "账号或密码错误")
    ctx = acl.build_user_context(user)
    token = sign_token(
        {"sub": user["id"], "username": user["username"], "dep": user["department_id"]}
    )
    db.run("UPDATE users SET last_login_at=? WHERE id=?", now_iso(), user["id"])
    acl.write_audit(
        {**user, "ip": _client_ip(request)},
        "auth",
        "login",
        user["username"],
        {"department": ctx["departmentName"], "roles": ctx["roleNames"]},
    )
    perms = permission_codes_of(user)
    return {
        "token": token,
        "expiresIn": 12 * 3600,
        "user": public_user(user, ctx),
        "permissions": perms,
        "menus": menus_of(perms),
    }


@router.get("/me")
def me(auth: AuthContext = Depends(require_auth)):
    perms = permission_codes_of(auth.user)
    return {
        "user": public_user(auth.user, auth.ctx),
        "permissions": perms,
        "menus": menus_of(perms),
        "aclContext": {
            "departmentChain": auth.ctx["departmentChain"],
            "roleCodes": auth.ctx["roleCodes"],
            "isSuperAdmin": auth.ctx["isSuperAdmin"],
        },
    }


@router.post("/logout")
def logout(request: Request, auth: AuthContext = Depends(optional_auth)):
    if auth.user:
        acl.write_audit(
            {**auth.user, "ip": auth.ip}, "auth", "logout", auth.user["username"], {}
        )
    return {"ok": True}


@router.put("/password")
async def change_password(request: Request, auth: AuthContext = Depends(require_auth)):
    body = await _json(request)
    old_password = body.get("oldPassword")
    new_password = body.get("newPassword")
    if not new_password or len(str(new_password)) < 6:
        raise ApiError(400, "BAD_REQUEST", "新密码长度不得少于 6 位")
    if not verify_password(
        old_password, auth.user["password_salt"], auth.user["password_hash"]
    ):
        raise ApiError(400, "BAD_REQUEST", "原密码不正确")
    cred = hash_password(new_password)
    db.run(
        "UPDATE users SET password_salt=?, password_hash=? WHERE id=?",
        cred["salt"],
        cred["hash"],
        auth.user["id"],
    )
    acl.write_audit(auth.user, "auth", "change-password", auth.user["username"], {})
    return {"ok": True}


@router.get("/bootstrap")
def bootstrap():
    """未登录也能看到的平台介绍（登录页展示）。"""
    faq.refresh_cache()
    return {
        "name": "知源 · 企业知识库管理平台",
        "version": "1.0.0",
        "demoAccounts": [
            {
                "username": "admin",
                "password": "admin123",
                "role": "系统管理员",
                "note": "组织架构 / 角色权限 / 系统配置 / 全量数据",
            },
            {
                "username": "zhishiku",
                "password": "kh123456",
                "role": "知识管理员",
                "note": "文档导入 / 四维权限配置 / FAQ 审核发布 / 缺口处理",
            },
            {
                "username": "zhangsan",
                "password": "user123",
                "role": "普通用户 · 销售部",
                "note": "仅可访问全员公开知识，验证跨部门隔离场景",
            },
            {
                "username": "lihr",
                "password": "user123",
                "role": "普通用户 · 人力资源部",
                "note": "可访问人力资源部共享的高管薪酬知识",
            },
        ],
    }


# ---------------------------------------------------------------- 内部工具
async def _json(request: Request):
    try:
        body = await request.json()
        return body if isinstance(body, dict) else {}
    except Exception:
        return {}


def _client_ip(request: Request):
    return request.client.host if request.client else None
