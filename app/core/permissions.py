"""功能权限（菜单 + 按钮操作）定义与角色默认授权。

code 命名规范：模块:资源:动作

与 Node 参考实现 legacy-node/server/constants/permissions.js 完全等价，
flatten 出的 sort 顺序（顶层 100+i、子级 (100+i)*100+j）也保持一致，
因为前端权限树是按 sort 渲染的，排序不同会直接改变控制台展示。
"""

PERMISSION_TREE = [
    {
        "code": "menu:dashboard",
        "name": "运营看板与数据大盘",
        "type": "menu",
        "children": [
            {"code": "dashboard:view", "name": "查看看板指标", "type": "action"},
            {"code": "dashboard:audit", "name": "查看问答审计流水", "type": "action"},
            {"code": "dashboard:export", "name": "导出审计数据", "type": "action"},
        ],
    },
    {
        "code": "menu:knowledge",
        "name": "知识维护与导入中心",
        "type": "menu",
        "children": [
            {
                "code": "knowledge:doc:list",
                "name": "查看知识单元台账",
                "type": "action",
            },
            {
                "code": "knowledge:doc:create",
                "name": "新建 / 导入知识单元",
                "type": "action",
            },
            {"code": "knowledge:doc:update", "name": "编辑知识单元", "type": "action"},
            {"code": "knowledge:doc:delete", "name": "删除知识单元", "type": "action"},
            {
                "code": "knowledge:doc:enable",
                "name": "启用 / 停用知识单元",
                "type": "action",
            },
            {"code": "knowledge:doc:acl", "name": "配置四维数据权限", "type": "action"},
            {"code": "knowledge:doc:reindex", "name": "重建向量索引", "type": "action"},
            {"code": "knowledge:chunk:view", "name": "查看切片明细", "type": "action"},
        ],
    },
    {
        "code": "menu:chat",
        "name": "AI 智能问答工作台",
        "type": "menu",
        "children": [
            {"code": "chat:ask", "name": "发起 AI 问答", "type": "action"},
            {
                "code": "chat:conversation:list",
                "name": "查看历史会话",
                "type": "action",
            },
            {
                "code": "chat:conversation:delete",
                "name": "删除历史会话",
                "type": "action",
            },
            {
                "code": "chat:trace:view",
                "name": "查看 Agent 执行链路",
                "type": "action",
            },
        ],
    },
    {
        "code": "menu:sedimentation",
        "name": "知识沉淀与运营管理",
        "type": "menu",
        "children": [
            {"code": "faq:mine", "name": "触发 FAQ 挖掘", "type": "action"},
            {
                "code": "faq:candidate:list",
                "name": "查看 FAQ 推荐候选",
                "type": "action",
            },
            {
                "code": "faq:candidate:review",
                "name": "审核 / 编辑候选 FAQ",
                "type": "action",
            },
            {"code": "faq:publish", "name": "发布 FAQ 上线", "type": "action"},
            {"code": "faq:manage", "name": "管理已发布 FAQ 与缓存", "type": "action"},
            {"code": "gap:list", "name": "查看知识缺口清单", "type": "action"},
            {"code": "gap:task", "name": "缺口一键转建知识补充任务", "type": "action"},
        ],
    },
    {
        "code": "menu:org",
        "name": "组织架构与系统配置",
        "type": "menu",
        "children": [
            {"code": "org:dept:view", "name": "查看部门树", "type": "action"},
            {"code": "org:dept:create", "name": "新增部门", "type": "action"},
            {"code": "org:dept:update", "name": "编辑部门", "type": "action"},
            {"code": "org:dept:delete", "name": "删除部门", "type": "action"},
            {"code": "org:user:view", "name": "查看用户列表", "type": "action"},
            {"code": "org:user:create", "name": "新增用户", "type": "action"},
            {"code": "org:user:update", "name": "编辑 / 停用用户", "type": "action"},
            {"code": "org:user:delete", "name": "删除用户", "type": "action"},
            {"code": "org:role:view", "name": "查看角色", "type": "action"},
            {"code": "org:role:create", "name": "新增角色", "type": "action"},
            {"code": "org:role:update", "name": "编辑角色", "type": "action"},
            {"code": "org:role:delete", "name": "删除角色", "type": "action"},
            {"code": "org:role:assign", "name": "分配角色功能权限", "type": "action"},
            {"code": "config:model:view", "name": "查看模型服务配置", "type": "action"},
            {
                "code": "config:model:update",
                "name": "修改模型服务配置",
                "type": "action",
            },
            {"code": "config:system:view", "name": "查看系统参数", "type": "action"},
        ],
    },
]


def flatten_permissions():
    """拍平为 [{code, name, type, parent, sort}]。"""
    out = []

    def walk(nodes, parent, sort_base):
        for i, n in enumerate(nodes):
            out.append(
                {
                    "code": n["code"],
                    "name": n["name"],
                    "type": n["type"],
                    "parent": parent,
                    "sort": sort_base + i,
                }
            )
            if n.get("children"):
                walk(n["children"], n["code"], (sort_base + i) * 100)

    walk(PERMISSION_TREE, None, 100)
    return out


ALL_PERM_CODES = [p["code"] for p in flatten_permissions()]

# 除「系统配置」外的全部业务权限
BUSINESS_PERMS = [c for c in ALL_PERM_CODES if not c.startswith("config:")]

DEFAULT_ROLES = [
    {
        "code": "super_admin",
        "name": "系统管理员",
        "description": "维护组织部门、角色与用户账号，分配功能菜单与按钮操作权限，监控全平台用量看板与模型服务参数",
        "isSystem": 1,
        "perms": ALL_PERM_CODES,
    },
    {
        "code": "knowledge_admin",
        "name": "知识管理员",
        "description": "执行文档导入、编辑、切片调整与删除，配置知识单元四维数据权限，审核发布推荐 FAQ，处理知识缺口",
        "isSystem": 1,
        "perms": [
            "menu:dashboard",
            "dashboard:view",
            "dashboard:audit",
            "dashboard:export",
            "menu:knowledge",
            "knowledge:doc:list",
            "knowledge:doc:create",
            "knowledge:doc:update",
            "knowledge:doc:delete",
            "knowledge:doc:enable",
            "knowledge:doc:acl",
            "knowledge:doc:reindex",
            "knowledge:chunk:view",
            "menu:chat",
            "chat:ask",
            "chat:conversation:list",
            "chat:conversation:delete",
            "chat:trace:view",
            "menu:sedimentation",
            "faq:mine",
            "faq:candidate:list",
            "faq:candidate:review",
            "faq:publish",
            "faq:manage",
            "gap:list",
            "gap:task",
            "menu:org",
            "org:dept:view",
            "org:user:view",
            "org:role:view",
            "config:model:view",
        ],
    },
    {
        "code": "normal_user",
        "name": "普通用户",
        "description": "登录系统使用 AI 对话工作台进行智能问答，依据被赋予的数据权限获取解答内容",
        "isSystem": 1,
        "perms": [
            "menu:chat",
            "chat:ask",
            "chat:conversation:list",
            "chat:conversation:delete",
        ],
    },
    {
        "code": "management",
        "name": "管理层",
        "description": "公司管理层角色，拥有高层经营数据的知识访问授权（数据权限由知识管理员在知识单元上配置）",
        "isSystem": 1,
        "perms": [
            "menu:chat",
            "chat:ask",
            "chat:conversation:list",
            "chat:trace:view",
            "menu:dashboard",
            "dashboard:view",
        ],
    },
]
