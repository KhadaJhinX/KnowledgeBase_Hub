"""组织架构与系统配置服务 API：部门树 / 用户 / 角色 / 功能权限树。"""

import re

from fastapi import APIRouter, Depends, Request

from .. import db
from ..core.permissions import PERMISSION_TREE, flatten_permissions
from ..core.security import hash_password, now_iso, uid
from ..deps import AuthContext, invalidate_permissions, require_auth, require_perm
from ..errors import ApiError
from ..services import acl

router = APIRouter()


# ------------------------------------------------------------ 部门树
def build_dep_tree():
    rows = db.all_rows("SELECT * FROM departments ORDER BY sort, created_at")
    counts = db.all_rows(
        "SELECT department_id, COUNT(*) AS c FROM users GROUP BY department_id"
    )
    cmap = {c["department_id"]: c["c"] for c in counts}
    nodes = [{**r, "userCount": cmap.get(r["id"], 0), "children": []} for r in rows]
    m = {n["id"]: n for n in nodes}
    roots = []
    for n in nodes:
        if n["parent_id"] and n["parent_id"] in m:
            m[n["parent_id"]]["children"].append(n)
        else:
            roots.append(n)
    return {"roots": roots, "flat": rows}


@router.get("/departments")
def list_departments(
    auth: AuthContext = Depends(
        require_perm(
            "org:dept:view", "knowledge:doc:acl", "menu:knowledge", "menu:chat"
        )
    ),
):
    return {"tree": build_dep_tree()["roots"]}


@router.post("/departments")
async def create_department(
    request: Request, auth: AuthContext = Depends(require_perm("org:dept:create"))
):
    body = await _json(request)
    name = body.get("name")
    parent_id = body.get("parentId")
    if not name:
        raise ApiError(400, "BAD_REQUEST", "部门名称不能为空")
    parent = (
        db.get("SELECT * FROM departments WHERE id=?", parent_id) if parent_id else None
    )
    if parent_id and not parent:
        raise ApiError(400, "BAD_REQUEST", "上级部门不存在")
    dep_id = uid("dept")
    path = f"{parent['path']}/{parent['id']}" if parent else ""
    level = parent["level"] + 1 if parent else 1
    db.run(
        "INSERT INTO departments(id,name,parent_id,path,level,sort,leader,remark,created_at) "
        "VALUES(?,?,?,?,?,?,?,?,?)",
        dep_id,
        name,
        parent_id,
        path,
        level,
        body.get("sort") or 0,
        body.get("leader"),
        body.get("remark"),
        now_iso(),
    )
    acl.invalidate_departments()
    acl.write_audit(
        auth.user, "org", "create-dept", dep_id, {"name": name, "parentId": parent_id}
    )
    return {
        "ok": True,
        "id": dep_id,
        "department": db.get("SELECT * FROM departments WHERE id=?", dep_id),
    }


@router.put("/departments/{dep_id}")
async def update_department(
    dep_id: str,
    request: Request,
    auth: AuthContext = Depends(require_perm("org:dept:update")),
):
    dep = db.get("SELECT * FROM departments WHERE id=?", dep_id)
    if not dep:
        raise ApiError(404, "NOT_FOUND", "部门不存在")
    body = await _json(request)
    parent_id = body.get("parentId")
    if parent_id and parent_id == dep["id"]:
        raise ApiError(400, "BAD_REQUEST", "上级部门不能是自己")
    path, level = dep["path"], dep["level"]
    if parent_id is not None and parent_id != dep["parent_id"]:
        if parent_id and _is_descendant(dep["id"], parent_id):
            raise ApiError(400, "BAD_REQUEST", "不能将部门移动到自己的下级部门")
        parent = (
            db.get("SELECT * FROM departments WHERE id=?", parent_id)
            if parent_id
            else None
        )
        path = f"{parent['path']}/{parent['id']}" if parent else ""
        level = parent["level"] + 1 if parent else 1
    with db.tx():
        db.run(
            "UPDATE departments SET name=COALESCE(?,name), leader=?, remark=?, sort=COALESCE(?,sort), "
            "parent_id=?, path=?, level=? WHERE id=?",
            body.get("name"),
            body["leader"] if "leader" in body else dep["leader"],
            body["remark"] if "remark" in body else dep["remark"],
            body.get("sort"),
            parent_id if parent_id is not None else dep["parent_id"],
            path,
            level,
            dep["id"],
        )
        # 同步更新子孙部门 path / level
        descendants = db.all_rows(
            "SELECT * FROM departments WHERE path LIKE ?", f"%{dep['id']}%"
        )
        for d in descendants:
            if d["id"] == dep["id"]:
                continue
            m = re.search(rf"(^|/){re.escape(dep['id'])}/.*$", d["path"])
            if not m:
                continue
            tail = m.group(0)[m.group(0).index(dep["id"]) + len(dep["id"]) :]
            new_path = (
                d["path"][: m.start()] + f"{path}{'/' if path else ''}{dep['id']}{tail}"
            )
            db.run(
                "UPDATE departments SET path=?, level=? WHERE id=?",
                new_path,
                len([x for x in new_path.split("/") if x]) + 1,
                d["id"],
            )
    acl.invalidate_departments()
    acl.write_audit(auth.user, "org", "update-dept", dep["id"], body)
    return {
        "ok": True,
        "department": db.get("SELECT * FROM departments WHERE id=?", dep["id"]),
    }


def _is_descendant(ancestor_id, candidate_id):
    c = db.get("SELECT * FROM departments WHERE id=?", candidate_id)
    if not c:
        return False
    return ancestor_id in [x for x in (c["path"] or "").split("/") if x]


@router.delete("/departments/{dep_id}")
def delete_department(
    dep_id: str, auth: AuthContext = Depends(require_perm("org:dept:delete"))
):
    dep = db.get("SELECT * FROM departments WHERE id=?", dep_id)
    if not dep:
        raise ApiError(404, "NOT_FOUND", "部门不存在")
    child = int(
        (
            db.get("SELECT COUNT(*) AS c FROM departments WHERE parent_id=?", dep["id"])
            or {}
        ).get("c")
        or 0
    )
    if child:
        raise ApiError(400, "BAD_REQUEST", "该部门下存在子部门，请先处理子部门")
    users = int(
        (
            db.get("SELECT COUNT(*) AS c FROM users WHERE department_id=?", dep["id"])
            or {}
        ).get("c")
        or 0
    )
    if users:
        raise ApiError(
            400, "BAD_REQUEST", f"该部门下仍有 {users} 名用户，请先调整用户部门"
        )
    db.run("DELETE FROM departments WHERE id=?", dep["id"])
    acl.invalidate_departments()
    acl.write_audit(auth.user, "org", "delete-dept", dep["id"], {"name": dep["name"]})
    return {"ok": True}


# ------------------------------------------------------------ 用户
@router.get("/users")
def list_users(
    keyword: str = "",
    departmentId: str = "",
    status: str = "",
    includeDescendants: str = "",
    auth: AuthContext = Depends(
        require_perm("org:user:view", "knowledge:doc:acl", "menu:knowledge")
    ),
):
    cond, params = [], []
    if keyword:
        cond.append("(u.username LIKE ? OR u.display_name LIKE ? OR u.title LIKE ?)")
        params += [f"%{keyword}%"] * 3
    if departmentId:
        if includeDescendants == "true":
            dep = db.get("SELECT * FROM departments WHERE id=?", departmentId)
            cond.append(
                "(u.department_id = ? OR u.department_id IN (SELECT id FROM departments WHERE path LIKE ?))"
            )
            params += [departmentId, f"%{dep['id']}%" if dep else "%__none__%"]
        else:
            cond.append("u.department_id = ?")
            params.append(departmentId)
    if status:
        cond.append("u.status = ?")
        params.append(status)
    where = f"WHERE {' AND '.join(cond)}" if cond else ""
    rows = db.all_rows(
        "SELECT u.id,u.username,u.display_name,u.department_id,u.title,u.status,u.created_at,"
        "u.last_login_at, d.name AS department_name FROM users u "
        f"LEFT JOIN departments d ON d.id=u.department_id {where} ORDER BY u.created_at ASC",
        *params,
    )
    role_rows = db.all_rows(
        "SELECT ur.user_id, r.id, r.code, r.name FROM user_roles ur "
        "JOIN roles r ON r.id=ur.role_id"
    )
    role_map = {}
    for r in role_rows:
        role_map.setdefault(r["user_id"], []).append(
            {"id": r["id"], "code": r["code"], "name": r["name"]}
        )
    return {"items": [{**r, "roles": role_map.get(r["id"], [])} for r in rows]}


@router.post("/users")
async def create_user(
    request: Request, auth: AuthContext = Depends(require_perm("org:user:create"))
):
    body = await _json(request)
    username = body.get("username")
    password = body.get("password")
    if not username or not password:
        raise ApiError(400, "BAD_REQUEST", "账号与初始密码不能为空")
    if db.get("SELECT id FROM users WHERE username=?", username):
        raise ApiError(400, "BAD_REQUEST", "该登录账号已存在")
    cred = hash_password(password)
    user_id = uid("user")
    role_ids = body.get("roleIds") or []
    with db.tx():
        db.run(
            "INSERT INTO users(id,username,password_salt,password_hash,display_name,department_id,title,"
            "status,created_at) VALUES(?,?,?,?,?,?,?,'active',?)",
            user_id,
            username,
            cred["salt"],
            cred["hash"],
            body.get("displayName") or username,
            body.get("departmentId"),
            body.get("title"),
            now_iso(),
        )
        for rid in role_ids:
            if db.get("SELECT id FROM roles WHERE id=?", rid):
                db.run(
                    "INSERT OR IGNORE INTO user_roles(user_id,role_id) VALUES(?,?)",
                    user_id,
                    rid,
                )
    invalidate_permissions()
    acl.write_audit(
        auth.user,
        "org",
        "create-user",
        user_id,
        {
            "username": username,
            "departmentId": body.get("departmentId"),
            "roleIds": role_ids,
        },
    )
    return {"ok": True, "id": user_id}


@router.put("/users/{user_id}")
async def update_user(
    user_id: str,
    request: Request,
    auth: AuthContext = Depends(require_perm("org:user:update")),
):
    user = db.get("SELECT * FROM users WHERE id=?", user_id)
    if not user:
        raise ApiError(404, "NOT_FOUND", "用户不存在")
    body = await _json(request)
    with db.tx():
        db.run(
            "UPDATE users SET display_name=COALESCE(?,display_name), department_id=?, title=?, "
            "status=COALESCE(?,status) WHERE id=?",
            body.get("displayName"),
            body["departmentId"]
            if body.get("departmentId") is not None
            else user["department_id"],
            body["title"] if body.get("title") is not None else user["title"],
            body.get("status"),
            user["id"],
        )
        if isinstance(body.get("roleIds"), list):
            db.run("DELETE FROM user_roles WHERE user_id=?", user["id"])
            for rid in body["roleIds"]:
                if db.get("SELECT id FROM roles WHERE id=?", rid):
                    db.run(
                        "INSERT OR IGNORE INTO user_roles(user_id,role_id) VALUES(?,?)",
                        user["id"],
                        rid,
                    )
        if body.get("password"):
            cred = hash_password(body["password"])
            db.run(
                "UPDATE users SET password_salt=?, password_hash=? WHERE id=?",
                cred["salt"],
                cred["hash"],
                user["id"],
            )
    invalidate_permissions()
    acl.write_audit(
        auth.user,
        "org",
        "update-user",
        user["id"],
        {**body, "password": "***" if body.get("password") else None},
    )
    return {"ok": True}


@router.delete("/users/{user_id}")
def delete_user(
    user_id: str, auth: AuthContext = Depends(require_perm("org:user:delete"))
):
    user = db.get("SELECT * FROM users WHERE id=?", user_id)
    if not user:
        raise ApiError(404, "NOT_FOUND", "用户不存在")
    if user["username"] == "admin":
        raise ApiError(400, "BAD_REQUEST", "内置超级管理员账号不可删除")
    with db.tx():
        db.run("DELETE FROM user_roles WHERE user_id=?", user["id"])
        db.run("UPDATE documents SET owner_id=NULL WHERE owner_id=?", user["id"])
        db.run("DELETE FROM users WHERE id=?", user["id"])
    invalidate_permissions()
    acl.write_audit(
        auth.user, "org", "delete-user", user["id"], {"username": user["username"]}
    )
    return {"ok": True}


# ------------------------------------------------------------ 角色
@router.get("/roles")
def list_roles(auth: AuthContext = Depends(require_auth)):
    rows = db.all_rows("SELECT * FROM roles ORDER BY is_system DESC, created_at ASC")
    perm_rows = db.all_rows("SELECT role_id, perm_code FROM role_permissions")
    user_count = db.all_rows(
        "SELECT role_id, COUNT(*) AS c FROM user_roles GROUP BY role_id"
    )
    umap = {u["role_id"]: u["c"] for u in user_count}
    pmap = {}
    for p in perm_rows:
        pmap.setdefault(p["role_id"], []).append(p["perm_code"])
    return {
        "items": [
            {
                **r,
                "permissions": ["*"]
                if r["code"] == "super_admin"
                else pmap.get(r["id"], []),
                "userCount": umap.get(r["id"], 0),
            }
            for r in rows
        ]
    }


@router.post("/roles")
async def create_role(
    request: Request, auth: AuthContext = Depends(require_perm("org:role:create"))
):
    body = await _json(request)
    code = body.get("code")
    name = body.get("name")
    if not code or not name:
        raise ApiError(400, "BAD_REQUEST", "角色编码与名称不能为空")
    if not re.match(r"^[a-z][a-z0-9_]{1,30}$", code):
        raise ApiError(400, "BAD_REQUEST", "角色编码仅支持小写字母、数字与下划线")
    if db.get("SELECT id FROM roles WHERE code=?", code):
        raise ApiError(400, "BAD_REQUEST", "角色编码已存在")
    role_id = uid("role")
    perms = body.get("permissions") or []
    with db.tx():
        db.run(
            "INSERT INTO roles(id,code,name,description,is_system,created_at) VALUES(?,?,?,?,0,?)",
            role_id,
            code,
            name,
            body.get("description"),
            now_iso(),
        )
        for p in perms:
            db.run(
                "INSERT OR IGNORE INTO role_permissions(role_id,perm_code) VALUES(?,?)",
                role_id,
                p,
            )
    invalidate_permissions()
    acl.write_audit(
        auth.user,
        "org",
        "create-role",
        role_id,
        {"code": code, "name": name, "permissions": perms},
    )
    return {"ok": True, "id": role_id}


@router.put("/roles/{role_id}")
async def update_role(
    role_id: str,
    request: Request,
    auth: AuthContext = Depends(require_perm("org:role:update", "org:role:assign")),
):
    role = db.get("SELECT * FROM roles WHERE id=?", role_id)
    if not role:
        raise ApiError(404, "NOT_FOUND", "角色不存在")
    body = await _json(request)
    if role["code"] == "super_admin" and isinstance(body.get("permissions"), list):
        raise ApiError(400, "BAD_REQUEST", "系统管理员角色拥有全量权限，不可修改权限项")
    with db.tx():
        db.run(
            "UPDATE roles SET name=COALESCE(?,name), description=COALESCE(?,description) WHERE id=?",
            body.get("name"),
            body.get("description"),
            role["id"],
        )
        if isinstance(body.get("permissions"), list):
            db.run("DELETE FROM role_permissions WHERE role_id=?", role["id"])
            for p in body["permissions"]:
                db.run(
                    "INSERT OR IGNORE INTO role_permissions(role_id,perm_code) VALUES(?,?)",
                    role["id"],
                    p,
                )
    invalidate_permissions()
    perms = body.get("permissions")
    acl.write_audit(
        auth.user,
        "org",
        "update-role",
        role["id"],
        {
            "name": body.get("name"),
            "permissionCount": len(perms) if isinstance(perms, list) else None,
        },
    )
    return {"ok": True}


@router.delete("/roles/{role_id}")
def delete_role(
    role_id: str, auth: AuthContext = Depends(require_perm("org:role:delete"))
):
    role = db.get("SELECT * FROM roles WHERE id=?", role_id)
    if not role:
        raise ApiError(404, "NOT_FOUND", "角色不存在")
    if role["is_system"]:
        raise ApiError(400, "BAD_REQUEST", "系统内置角色不可删除")
    used = int(
        (
            db.get("SELECT COUNT(*) AS c FROM user_roles WHERE role_id=?", role["id"])
            or {}
        ).get("c")
        or 0
    )
    if used:
        raise ApiError(400, "BAD_REQUEST", f"该角色仍被 {used} 个用户使用，请先解绑")
    with db.tx():
        db.run("DELETE FROM role_permissions WHERE role_id=?", role["id"])
        db.run("DELETE FROM roles WHERE id=?", role["id"])
    invalidate_permissions()
    acl.write_audit(auth.user, "org", "delete-role", role["id"], {"code": role["code"]})
    return {"ok": True}


# ------------------------------------------------------------ 权限树 / 数据源
@router.get("/permission-tree")
def permission_tree(auth: AuthContext = Depends(require_auth)):
    flat = flatten_permissions()
    group = {p["code"]: p for p in flat}
    tree = [
        {
            "code": n["code"],
            "name": n["name"],
            "type": n["type"],
            "children": [
                {**group.get(c["code"], {}), **c} for c in (n.get("children") or [])
            ],
        }
        for n in PERMISSION_TREE
    ]
    return {"tree": tree, "total": len(flat)}


@router.get("/subjects")
def subjects(auth: AuthContext = Depends(require_auth)):
    """权限实体选择器：部门树 + 角色列表 + 用户列表 一体化数据源。"""
    roles = db.all_rows(
        "SELECT id, code, name, description FROM roles ORDER BY is_system DESC, created_at ASC"
    )
    users = db.all_rows(
        "SELECT u.id, u.username, u.display_name, u.title, u.status, u.department_id, "
        "d.name AS department_name FROM users u LEFT JOIN departments d ON d.id = u.department_id "
        "ORDER BY d.name, u.display_name"
    )
    return {
        "departments": build_dep_tree()["roots"],
        "roles": roles,
        "users": [
            {**u, "label": f"{u['display_name']}（{u['department_name'] or '未分配'}）"}
            for u in users
        ],
    }


async def _json(request: Request):
    try:
        body = await request.json()
        return body if isinstance(body, dict) else {}
    except Exception:
        return {}
