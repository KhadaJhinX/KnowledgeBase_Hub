"""动态数据权限鉴权引擎（四维混合数据权限）。

规则（对应 2.9.4）：
 1) 默认状态下知识单元无任何公开访问权限——没有配置任何 ACL 实体 => 仅创建者/系统管理员可见
 2) 每个知识单元可独立配置 4 类权限实体：global / department / role / user
 3) 判定采用「充分条件 OR 逻辑」：满足任意一个已配置实体即放行
 4) 部门权限向下继承：授权给部门 D，则 D 及其所有后代部门的成员均可访问

性能：ACL 全量缓存在内存中，命中 O(1) 集合查找；任何 ACL 变更通过版本号使缓存立即失效。

对齐 Node 参考实现 legacy-node/server/services/acl.js。
"""

import json
import threading

from .. import db
from ..core.security import now_iso, uid

SUBJECT_TYPES = ["global", "department", "role", "user"]
SUBJECT_LABEL = {
    "global": "全局公开",
    "department": "部门共享",
    "role": "角色可见",
    "user": "个人专属",
}

_lock = threading.RLock()
_cache = (
    None  # {docId: {'global': bool, 'departments': set, 'roles': set, 'users': set}}
)
_version = 0
_built_version = -1
_dep_cache = {}


def invalidate():
    global _version
    with _lock:
        _version += 1


def invalidate_departments():
    """部门新建 / 改名 / 移动 / 删除后清空部门缓存。

    部门缓存里存的是 path 与继承链，移动部门后若不清空，
    部门维度的授权判定会沿用旧的层级关系，导致越权或误拦。
    """
    with _lock:
        _dep_cache.clear()


def dep_info(department_id):
    if not department_id:
        return {"id": None, "chain": set(), "name": None, "path": ""}
    with _lock:
        if department_id in _dep_cache:
            return _dep_cache[department_id]
    row = db.get("SELECT * FROM departments WHERE id=?", department_id)
    if not row:
        fallback = {
            "id": department_id,
            "name": department_id,
            "chain": {department_id},
            "path": "",
        }
        with _lock:
            _dep_cache[department_id] = fallback
        return fallback
    chain = set()
    if row["path"]:
        for p in row["path"].split("/"):
            if p:
                chain.add(p)
    chain.add(row["id"])
    info = {"id": row["id"], "name": row["name"], "chain": chain, "path": row["path"]}
    with _lock:
        _dep_cache[department_id] = info
    return info


def is_descendant_or_self(department_id, target_id):
    """判断目标部门 targetId 是否位于 departmentId（含自身）的子树内。"""
    if not department_id or not target_id:
        return False
    if department_id == target_id:
        return True
    return department_id in dep_info(target_id)["chain"]


def build_cache():
    global _cache, _built_version
    with _lock:
        if _cache is not None and _built_version == _version:
            return _cache
        rows = db.all_rows("SELECT document_id, subject_type, subject_id FROM doc_acl")
        m = {}
        for r in rows:
            entry = m.get(r["document_id"])
            if entry is None:
                entry = {
                    "global": False,
                    "departments": set(),
                    "roles": set(),
                    "users": set(),
                }
                m[r["document_id"]] = entry
            st = r["subject_type"]
            if st == "global":
                entry["global"] = True
            elif st == "department":
                entry["departments"].add(r["subject_id"])
            elif st == "role":
                entry["roles"].add(r["subject_id"])
            elif st == "user":
                entry["users"].add(r["subject_id"])
        _cache = m
        _built_version = _version
        return _cache


def acl_of(doc_id):
    entry = build_cache().get(doc_id)
    if entry is None:
        return {"global": False, "departments": set(), "roles": set(), "users": set()}
    return entry


def has_acl(doc_id):
    a = acl_of(doc_id)
    return bool(a["global"] or a["departments"] or a["roles"] or a["users"])


def build_user_context(user):
    """提取当前会话用户的数据权限上下文（身份 + 直属部门含继承链 + 角色集合）。"""
    if not user:
        return None
    roles = db.all_rows(
        "SELECT r.id, r.code, r.name FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = ?",
        user["id"],
    )
    dep = dep_info(user["department_id"])
    return {
        "userId": user["id"],
        "username": user["username"],
        "displayName": user["display_name"],
        "departmentId": user["department_id"] or None,
        "departmentName": dep["name"] or None,
        "departmentChain": list(dep["chain"] or []),
        "roleIds": [r["id"] for r in roles],
        "roleCodes": [r["code"] for r in roles],
        "roleNames": [r["name"] for r in roles],
        "isSuperAdmin": any(r["code"] == "super_admin" for r in roles),
    }


def evaluate(ctx, doc_id, acl_override=None):
    """判定单个知识单元的访问权（充分条件 OR）。

    @returns {'allowed': bool, 'reasons': [str], 'matched': str|None}
    """
    acl = acl_override if acl_override is not None else acl_of(doc_id)
    reasons = []
    if not ctx:
        return {"allowed": False, "reasons": ["未认证用户"], "matched": None}

    if acl["global"]:
        reasons.append("命中【全局公开】权限")
    if ctx.get("userId") and ctx["userId"] in acl["users"]:
        reasons.append("命中【个人专属】权限")
    if ctx.get("roleIds") and any(rid in acl["roles"] for rid in ctx["roleIds"]):
        hit = [rid for rid in ctx["roleIds"] if rid in acl["roles"]]
        if hit:
            ph = ",".join("?" * len(hit))
            role_names = [
                r["name"]
                for r in db.all_rows(f"SELECT name FROM roles WHERE id IN ({ph})", *hit)
            ]
            reasons.append(f"命中【角色可见】权限（{'、'.join(role_names)}）")
    if ctx.get("departmentId") and any(
        is_descendant_or_self(d, ctx["departmentId"]) for d in acl["departments"]
    ):
        hit_deps = [
            d
            for d in acl["departments"]
            if is_descendant_or_self(d, ctx["departmentId"])
        ]
        names = [dep_info(d)["name"] or d for d in hit_deps]
        extra = (
            "，含上级部门授权"
            if any(d != ctx["departmentId"] for d in hit_deps)
            else ""
        )
        reasons.append(f"命中【部门共享】权限（{'、'.join(names)}{extra}）")
    if ctx.get("isSuperAdmin"):
        reasons.append("超级管理员全量放行")

    return {
        "allowed": len(reasons) > 0,
        "reasons": reasons,
        "matched": reasons[0] if reasons else None,
    }


def filter_candidates(ctx, candidates):
    """批量过滤候选知识单元 -> {'allowed', 'denied', 'decisions'}"""
    allowed, denied, decisions = [], [], []
    for c in candidates:
        acl = acl_of(c["documentId"])
        verdict = evaluate(ctx, c["documentId"], acl)
        decision = {
            "chunkId": c["chunkId"],
            "documentId": c["documentId"],
            "allowed": verdict["allowed"],
            "matched": verdict["matched"],
            "reason": "；".join(verdict["reasons"])
            or "该知识单元未配置任何数据权限实体，默认不可访问",
            "aclSummary": summarize_acl(acl),
        }
        decisions.append(decision)
        if verdict["allowed"]:
            allowed.append({**c, "aclReason": decision["reason"]})
        else:
            denied.append({**c, "aclReason": decision["reason"]})
    return {"allowed": allowed, "denied": denied, "decisions": decisions}


def summarize_acl(acl):
    out = []
    if acl["global"]:
        out.append("全局公开")
    for d in acl["departments"]:
        out.append(f"部门:{dep_info(d)['name'] or d}")
    if acl["roles"]:
        lst = list(acl["roles"])
        ph = ",".join("?" * len(lst))
        for r in db.all_rows(f"SELECT name FROM roles WHERE id IN ({ph})", *lst):
            out.append(f"角色:{r['name']}")
    for u in acl["users"]:
        row = db.get("SELECT display_name FROM users WHERE id=?", u)
        out.append(f"人员:{row['display_name'] if row else u}")
    return out


# --------------------------------------------------------- ACL 写操作
def set_acl(document_id, subjects, actor=None):
    before = db.all_rows(
        "SELECT subject_type, subject_id FROM doc_acl WHERE document_id=?", document_id
    )
    with db.tx():
        db.run("DELETE FROM doc_acl WHERE document_id=?", document_id)
        now = now_iso()
        for s in subjects or []:
            if s.get("type") not in SUBJECT_TYPES:
                continue
            subject_id = "_all_" if s["type"] == "global" else s.get("id")
            if not subject_id:
                continue
            db.run(
                "INSERT OR IGNORE INTO doc_acl(id, document_id, subject_type, subject_id, created_at) VALUES(?,?,?,?,?)",
                uid("acl"),
                document_id,
                s["type"],
                subject_id,
                now,
            )
        sig = signature(document_id)
        db.run(
            "UPDATE documents SET acl_signature=?, updated_at=? WHERE id=?",
            sig,
            now,
            document_id,
        )
    invalidate()
    after = db.all_rows(
        "SELECT subject_type, subject_id FROM doc_acl WHERE document_id=?", document_id
    )
    write_audit(actor, "acl", "update", document_id, {"before": before, "after": after})
    return {"subjects": list_acl(document_id)}


def signature(document_id):
    rows = db.all_rows(
        "SELECT subject_type, subject_id FROM doc_acl WHERE document_id=? ORDER BY subject_type, subject_id",
        document_id,
    )
    return "|".join(f"{r['subject_type']}:{r['subject_id']}" for r in rows)


def list_acl(document_id):
    rows = db.all_rows(
        "SELECT * FROM doc_acl WHERE document_id=? ORDER BY subject_type", document_id
    )
    out = []
    for r in rows:
        name = ""
        st = r["subject_type"]
        if st == "global":
            name = "全部用户"
        elif st == "department":
            info = dep_info(r["subject_id"])
            name = (info["name"] or r["subject_id"]) + (
                "" if info["path"] else "（部门已删除）"
            )
        elif st == "role":
            role = db.get("SELECT name FROM roles WHERE id=?", r["subject_id"])
            name = role["name"] if role else r["subject_id"]
        elif st == "user":
            u = db.get("SELECT display_name FROM users WHERE id=?", r["subject_id"])
            name = u["display_name"] if u else r["subject_id"]
        out.append(
            {
                "type": st,
                "id": r["subject_id"],
                "name": name,
                "label": SUBJECT_LABEL.get(st, ""),
            }
        )
    return out


def write_audit(actor, type_, action, target, detail):
    db.run(
        "INSERT INTO audit_logs(id,type,actor_id,actor_name,action,target,detail,ip,created_at) "
        "VALUES(?,?,?,?,?,?,?,?,?)",
        uid("aud"),
        type_,
        (actor or {}).get("id"),
        (actor or {}).get("display_name") or (actor or {}).get("username") or "system",
        action,
        target,
        json.dumps(detail or {}, ensure_ascii=False),
        (actor or {}).get("ip"),
        now_iso(),
    )
