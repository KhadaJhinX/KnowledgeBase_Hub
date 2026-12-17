# 归档：Node.js 参考实现（只读对照，不再参与运行）

> 本目录是该项目**改造为 Python 后端之前**的 Node.js 参考实现。
> 现已归档，仅供逐行对照与审计使用；**平台运行时已完全由 `app/`（Python / FastAPI）接管**。
> 如需继续运行它（不推荐），`cd legacy-node && npm install && npm start`。

## 为什么保留

Python 实现并非"重写一款新系统"，而是**逐模块等价移植**——库表结构、路由路径、
响应字段、算法常量、序列化格式全部刻意保持一致。保留 Node 版可以：

1. 随时对照验证 Python 侧没有走偏（切片、向量、权限判定等可逐字节比对）；
2. 追溯任何一个设计决策的来龙去脉；
3. 需要时仍能启动 Node 实例做 A/B 对照。

## 已通过的一致性验证

| 维度 | 结论 |
| --- | --- |
| 库表结构 | 22 张表，表名 / 列名 / 索引 100% 一致；同一份 `.db` 可被两种实现交替读写 |
| 口令散列 | `hashlib.scrypt(N=16384,r=8,p=1,dklen=64)` 与 `crypto.scryptSync` 默认值互相验证通过 |
| JWT | 手工 HS256，base64url 无填充，token 可跨实现互换 |
| 文本切片 | 8 份示例文档 → 39 个切片，**逐块内容逐字节一致** |
| 向量嵌入 | 512 维逐维数值一致；序列化字符串**字节级一致**（已处理 `1e-05` vs `0.00001` 差异） |
| 分词 | FNV-1a 按 UTF-16 码元哈希，中文单字 + 相邻二元组，结果集完全一致 |
| API 路由 | 75 条路由全部覆盖，路径参数命名差异不影响 URL 语义 |
| 端到端 | 在**完全相同**的数据库快照上，`scripts/smoke-test.js` 输出逐行一致（98/98，含同一条缓存近邻提示） |

## 目录

```
legacy-node/
├── package.json      原 Node 依赖（express / cors / multer / mammoth / pdfjs-dist）
├── node_modules/     已安装的依赖（仅供本目录使用）
└── server/
    ├── index.js      入口（Express + 端口回退 + SPA 兜底）→ 对应 app/main.py
    ├── config.js     全局配置                            → 对应 app/config.py
    ├── db.js         node:sqlite 建表与查询封装           → 对应 app/db.py
    ├── seed.js       种子数据与历史问答回放               → 对应 app/services/seed.py
    ├── constants/    功能权限树与默认角色                 → 对应 app/core/permissions.py
    ├── middlewares/  JWT 认证与 RBAC 拦截                 → 对应 app/deps.py
    ├── routes/       8 组业务路由                         → 对应 app/routers/*
    ├── services/     RAG / ACL / Agent / FAQ / 缺口 / 看板 → 对应 app/services/*
    └── utils/        文本、PDF、ZIP、日期工具              → 对应 app/utils/* + app/core/text.py
```

## 已知差异（均为刻意改进，非行为偏差）

| 项 | Node 版 | Python 版 |
| --- | --- | --- |
| SSE 取消 | 依赖 `req.on('close')`，Node 16+ 语义变化后出现过静默空回答 | 独立线程 + `asyncio.Queue` + 显式 `abort` 事件，语义明确 |
| `findSourceFile` | `builtin` 文档重建索引时路径取不到（死代码） | 优先回落到 `datasets/<filename>`，重建索引可用 |
| `/api/gaps` | 注册为 `''` 时 Express 会 307 重定向到 `/api/gaps/` | 同时注册 `''` 与 `'/'`，无重定向 |
| 浮点舍入 | `toFixed` | `Decimal(ROUND_HALF_UP)`，规避 Python 内置银行家舍入 |
| 去重重排 | `[...new Set(...)]` 保持插入序 | `dict.fromkeys(...)` 保持插入序（已刻意对齐，见 retriever / composer / faq） |
| 进程内存 | `process.memoryUsage()` | Windows psapi + Linux `/proc/self/statm`，均已实测可读 |
