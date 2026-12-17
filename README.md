# 知源 · 企业知识库管理平台

> 中文名：**知识库管理平台** ｜ 英文项目名（PyCharm / 目录名）：**`KnowledgeBase_Hub`** ｜ npm 包名：`knowledgebase-hub`

一个**开箱可跑**的企业级知识库全栈项目，完整覆盖「知识维护 → 组织权限 → AI 鉴权检索问答 → 运营看板 → 知识自进化沉淀」五段闭环。

前端、后端、Agent 端、RAG 端四端齐备。**后端（含 Agent 与 RAG）为 Python / FastAPI**，
`python run.py` 一条命令即可离线运行；算法层（JWT、PDF 生成、ZIP 打包、向量嵌入、BM25、RRF/MMR、
口令散列）**全部基于 Python 标准库自研**，第三方依赖仅 5 个且只用于 HTTP 与文档解析。

> 改造前的 Node.js 实现已归档到 `legacy-node/`（只读对照，不参与运行）。
> Python 版与它**行为等价**：22 张库表结构一致，同一份 `.db` 可交替读写，
> 在相同数据快照上端到端输出逐行一致（详见 `legacy-node/README.md`）。

---

## 目录

- [快速开始](#快速开始)
  - [在 PyCharm 中打开与运行](#在-pycharm-中打开与运行)
  - [响应式与移动端适配](#响应式与移动端适配)
- [演示账号](#演示账号)
- [技术栈](#技术栈)
- [目录结构](#目录结构)
- [核心设计](#核心设计)
  - [1. RAG 端：混合检索与相关性判定](#1-rag-端混合检索与相关性判定)
  - [2. 权限端：四维混合数据权限引擎](#2-权限端四维混合数据权限引擎)
  - [3. Agent 端：动态鉴权问答链路](#3-agent-端动态鉴权问答链路)
  - [4. 沉淀端：FAQ 自进化与知识缺口](#4-沉淀端faq-自进化与知识缺口)
  - [5. 运营端：指标采集与数据大盘](#5-运营端指标采集与数据大盘)
  - [6. 增强端：Rerank 重排序、HyDE 与知识图谱提纯（均可开关）](#6-增强端rerank-重排序hyde-与知识图谱提纯均可开关)
  - [7. 评测端：RAGAS 风格效果闭环](#7-评测端ragas-风格效果闭环)
  - [8. 对话端：Slot / Flow 多轮任务对话](#8-对话端slot--flow-多轮任务对话)
- [与课程技术栈的对照](#与课程技术栈的对照)
- [页面导览](#页面导览)
- [API 一览](#api-一览)
- [端到端场景演示](#端到端场景演示)
- [验证与测试](#验证与测试)
  - [补充端到端核验（纯 Python，覆盖其余接口）](#补充端到端核验纯-python覆盖其余接口)
  - [前端模板静态校验](#前端模板静态校验)
  - [端到端冒烟测试](#端到端冒烟测试)
  - [真实浏览器渲染与交互验证](#真实浏览器渲染与交互验证)
  - [一键复验](#一键复验)
- [常见问题](#常见问题)
- [需求对照表](#需求对照表)
- [与 Node 版的一致性验证结论](#与-node-版的一致性验证结论)

---

## 快速开始

**环境要求**

| 项目       | 要求                | 说明                                                                                                                   |
| ---------- | ------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Python     | ≥ 3.10（推荐 3.12） | 本项目在 **Python 3.12.8** 上验证通过                                                                                  |
| Node.js    | **不需要**          | 后端是纯 Python。只有 3 个可选的 JS 验收脚本用到它，且**不需要 `npm install`**（详见[关于 Node.js](#关于-nodejs可选)） |
| 其他中间件 | **不需要**          | 无 MySQL / Redis / Milvus / Docker，SQLite 与检索全部内置                                                              |

> ⚠️ 若机器上有多个 Python，先确认版本：`python --version`。

### 依赖清单

`requirements.txt` 有 **7 个直接依赖**（5 类用途），装完连传递依赖共 **27 个包**，约 40 MB：

| 依赖                                          | 用途                                                      |
| --------------------------------------------- | --------------------------------------------------------- |
| `fastapi` / `uvicorn[standard]` / `starlette` | HTTP 与 ASGI 服务                                         |
| `python-multipart`                            | 文件上传（multipart/form-data）                           |
| `httpx`                                       | 调用外部大模型 / 连通性测试（本地模式可不装）             |
| `PyPDF2`                                      | PDF 文本抽取（缺失时自动降级为自研内容流解析器）          |
| `python-docx`                                 | DOCX 文本抽取 + 表格还原（缺失时降级为自研 OOXML 解析器） |

**RAG 算法层与安全层零第三方依赖**：BM25、RRF、MMR、哈希嵌入、JWT、scrypt 口令全部用标准库实现。

---

### 方式一：PyCharm（推荐，也是本项目的主要使用方式）

本项目**已自带虚拟环境 `.venv`**，只装了上面这些依赖，不会与机器上其他项目混淆。
你打开即用，不需要再装任何东西。

#### 1. 打开项目

`File → Open`，选中目录 **`KnowledgeBase_Hub`**（项目根目录，不要选父级的日期目录）。

#### 2. 配置解释器（指向自带的 `.venv`）

`File → Settings → Project: KnowledgeBase_Hub → Python Interpreter`
→ 右上角齿轮 `⚙` → **Add Interpreter → Add Local Interpreter...**
→ 左侧选 **Virtualenv Environment** → 选 **Existing**（已存在的环境）
→ Interpreter 一栏点 `...`，指向项目下的：

```
<项目根>\\.venv\\Scripts\\python.exe
```

完整路径示例：

```
C:\Users\16797\WorkBuddy\2026-09-24-09-40-46\KnowledgeBase_Hub\.venv\Scripts\python.exe
```

点 **OK → Apply**。回到设置页应能看到 `Python 3.12.8 (KnowledgeBase_Hub)` 与已装的包列表。

> **如果解释器列表里已经有 `.venv`**，直接选中即可，跳过上面这步。

#### 3. 运行

在左侧文件树找到项目根目录的 **`run.py`** → **右键 → Run 'run'**。
首次运行 PyCharm 会自动生成运行配置，之后点右上角绿色 ▶ 就能重复启动。

控制台出现下面这个横幅就是启动成功：

```
  ╭──────────────────────────────────────────────────────────────╮
  │  知源 · 企业知识库管理平台  已启动                            │
  ╰──────────────────────────────────────────────────────────────╯
   控制台地址   http://127.0.0.1:8787
   健康检查     http://127.0.0.1:8787/api/health
```

#### 4. 打开控制台

浏览器访问 **http://127.0.0.1:8787**，用 `admin / admin123` 登录（登录页有一键填充）。

#### 5. 验证跑通了没（可选，纯 Python，不需要 Node）

在 PyCharm 底部的 **Terminal**（确认提示符前面是 `(.venv)`）里执行：

```bash
python scripts/verify-extra.py
```

出现 `全部通过 100/100 项断言通过` 即表示后端全部接口与业务链路正常。

---

### 方式二：命令行

```bash
cd KnowledgeBase_Hub

# 用自带的虚拟环境（Windows 在 Git Bash / CMD 下都是这个路径）
.venv\Scripts\activate          # Git Bash 用：source .venv/Scripts/activate
pip install -r requirements.txt # 已经装好了，这步可跳过

python run.py
```

启动后终端会打印控制台地址（默认 `http://127.0.0.1:8787`），浏览器打开即可。

> 等价启动方式（任选其一）：
>
> ```bash
> python run.py                # 最省事，含端口自动回退
> python -m app.main           # 同上
> uvicorn app.main:app --host 127.0.0.1 --port 8787   # 交给 uvicorn 托管，支持 --reload
> ```

---

### 关于虚拟环境

**为什么用虚拟环境**：这台机器上的系统 Python 3.12 里装了 `langchain` / `langgraph` / `faiss` /
`openai` / `numpy` 等其他项目的包。本项目**一个都不需要**，混在一起既容易互相干扰
（例如 `langgraph` 会把 `langchain-core` 升到 1.x，和别的包打架），也让「这个项目到底依赖什么」变得不清晰。
`.venv` 里只有上面的 27 个包，干净隔离。

**如果你删掉了想重建**（或者想自己练一遍）：

```bash
# Windows：用你机器上的 Python 3.12 创建
"C:\Users\16797\AppData\Local\Programs\Python\Python312\python.exe" -m venv .venv
.venv\Scripts\python.exe -m pip install --upgrade pip
.venv\Scripts\python.exe -m pip install -r requirements.txt
```

实测耗时约 **1 分 40 秒**（有 pip 缓存时更快）。若下载慢，加国内镜像：

```bash
.venv\Scripts\python.exe -m pip install -r requirements.txt -i https://pypi.tuna.tsinghua.edu.cn/simple
```

> **注意**：`.venv` 里的路径是"绝对路径 + 机器相关"的。如果**移动或重命名了项目目录**，
> 虚拟环境会失效（报 `Fatal error in launcher` 之类），删掉重建即可 —— 重建只要一分多钟。

---

### 关于 Node.js（可选）

**跑这个项目完全不需要 Node.js。** 后端、控制台、导入解析、检索、鉴权全是 Python。

项目里确实有一些 `.js` 文件，但它们的定位是**可选的验收工具**，不是运行时依赖：

| 内容                         | 作用                                                     | 需要 Node 吗                            |
| ---------------------------- | -------------------------------------------------------- | --------------------------------------- |
| `package.json`               | 只定义 3 个验收脚本的命令入口，**没有任何 dependencies** | 不需要 `npm install`                    |
| `scripts/check-templates.js` | 前端 Vue 模板静态编译校验（防白屏）                      | 需要（Node 18+）                        |
| `scripts/smoke-test.js`      | 端到端冒烟测试（99 项断言，含真实 SSE 链路）             | 需要（Node 18+）                        |
| `scripts/browser-check.js`   | 真实浏览器渲染与交互验证（CDP 驱动）                     | 需要 **Node 22+**（用到内置 WebSocket） |
| `scripts/verify-extra.py`    | 补充端到端核验（**100 项断言，纯 Python 零依赖**）       | **不需要**                              |
| `scripts/eval-rag.py`        | RAG 效果评测（五指标 + Bad Case + A/B 对比）             | **不需要**                              |
| `legacy-node/`               | 改造前的 Node 版参考实现（归档只读，不参与运行）         | 不需要                                  |

所以：

- **只想用项目** → 忘掉 Node，`scripts/verify-extra.py` 已经覆盖了后端全部接口的验证
- **想跑完整验收**（含前端白屏检测与真实浏览器交互）→ 才需要 Node，且直接 `npm run smoke` 即可，
  不需要 `npm install`（脚本只用 Node 内置的 `fetch` / `WebSocket` / `child_process`）
- **`legacy-node/` 想删也行**（48 MB），它只是移植前后的对照参考，删掉不影响任何功能

**端口说明**：默认端口 `8787`，被占用时会**自动向后探测**（8788、8789…）并在启动横幅中提示。也可显式指定：

```bash
PORT=9000 python run.py             # Linux / macOS / Git Bash
$env:PORT=9000; python run.py       # PowerShell
```

> ⚠️ **本机常见情况**：`8787` 可能被你**另一个项目**占用（本机确实如此）。
> 此时本项目会自动退到 **`8788`**，启动横幅里会明确打印实际地址：
>
> ```
> 端口 8787 已被占用，尝试 8788 …
> 控制台地址   http://127.0.0.1:8788
> ```
>
> 这不是错误，**以横幅里打印的地址为准**即可。
> 但验收脚本必须显式指定实际端口，否则会打到别的服务上：
>
> ```bash
> KH_BASE=http://127.0.0.1:8788 python scripts/verify-extra.py
> ```
>
> **判据**：`/api/health` 返回里应有 `"service":"knowledgebase-hub"`。
> 若没有这个字段，说明连到的是别人的服务。

**常用环境变量**：

| 变量                                                  | 默认                        | 作用                                               |
| ----------------------------------------------------- | --------------------------- | -------------------------------------------------- |
| `PORT`                                                | `8787`                      | 监听端口（占用时自动向后探测 10 个）               |
| `HOST`                                                | `127.0.0.1`                 | 监听地址；局域网访问改为 `0.0.0.0`                 |
| `KH_DB_FILE`                                          | `data/knowledgebase-hub.db` | 数据库文件位置                                     |
| `KH_DATA_DIR`                                         | `data`                      | 数据目录（含 `uploads/`）                          |
| `KH_JWT_SECRET`                                       | 内置演示密钥                | 生产部署务必自定义                                 |
| `KH_LLM_PROVIDER`                                     | `local`                     | 设为 `openai` 可接外部大模型                       |
| `KH_LLM_BASE_URL` / `KH_LLM_API_KEY` / `KH_LLM_MODEL` | —                           | 配合上项使用                                       |
| `KH_RERANK_ENABLED`                                   | `false`                     | 是否启用重排序（默认关闭，保持零依赖基线）         |
| `KH_RERANK_PROVIDER`                                  | `local`                     | `local` 本地精排 / `remote` 远端 Rerank 模型       |
| `KH_RERANK_MODEL`                                     | `bge-reranker-v2-m3`        | 远端重排模型名（仅 `remote` 档使用）               |
| `KH_HYDE_ENABLED`                                     | `false`                     | 是否启用 HyDE 假设文档检索（需外部大模型）         |
| `KH_KG_ENABLED`                                       | `false`                     | 是否启用知识图谱提纯（开启后需调用 kg/rebuild）    |
| `KH_KG_PROVIDER`                                      | `local`                     | `local` 规则抽取 / `llm` 模型抽取（失败回退规则）  |
| `KH_DIALOGUE_ENABLED`                                 | `true`                      | 是否启用任务型多轮对话（零依赖，默认开启）         |
| `KH_DIALOGUE_ENGINE`                                  | `auto`                      | `auto` / `builtin` 自研状态机 / `langgraph` 图编排 |

**重置演示数据**（清库重建，幂等）：

```bash
python -m app.services.seed --reset
```

**其他命令**：

```bash
python scripts/verify-extra.py          # 补充端到端核验（100 项断言，纯 Python 零依赖）
npm run check:templates                 # 前端模板静态校验（16 个模板，防白屏）
npm run smoke                           # 端到端冒烟测试（99 项断言，可重复运行，需 Node 18+）
npm run browser                         # 真实浏览器渲染与问答交互验证（CDP，零依赖）
npm run verify                          # 模板校验 + 冒烟 + 浏览器（一键复验）

python scripts/eval-rag.py              # 效果评测（RAGAS 风格五指标 + Bad Case）
python scripts/eval-rag.py --compare    # 关闭重排 vs 本地精排 的 A/B 对比（需服务已启动）
```

---

## 演示账号

| 账号       | 密码       | 角色                   | 说明                                              |
| ---------- | ---------- | ---------------------- | ------------------------------------------------- |
| `admin`    | `admin123` | 系统管理员             | 全量权限 + 全量数据可见（含组织、角色、系统配置） |
| `zhishiku` | `kh123456` | 知识管理员             | 文档导入、四维权限配置、FAQ 审核发布、缺口处理    |
| `zhangsan` | `user123`  | 普通用户 · 销售部      | **仅可访问全员公开知识**，用于验证跨部门隔离      |
| `lihr`     | `user123`  | 普通用户 · 人力资源部  | 可访问人力资源部共享的《高管薪酬与股权激励细则》  |
| `wangzong` | `user123`  | 管理层（角色维度授权） | 通过 `role` 实体获得高层经营数据访问权            |

> 登录页可一键填充演示账号，无需手输。

---

## 技术栈

| 层       | 选型                                                           | 说明                                                                                                                                                                           |
| -------- | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 前端     | Vue 3.4 全局构建 + ECharts 5 + marked + highlight.js           | **无构建步骤**的 SPA，vendor 全部本地化，离线可用                                                                                                                              |
| 后端     | **Python 3.12 + FastAPI 0.115 + uvicorn（ASGI）**              | 同步路由跑线程池，SSE 走独立线程，无回调嵌套                                                                                                                                   |
| 存储     | **Python 标准库 `sqlite3`**（线程本地连接 + 显式事务）         | 无 sqlite3 / SQLAlchemy / ORM，**零原生编译**                                                                                                                                  |
| 认证     | 手写 JWT（HS256，`hmac`）+ `hashlib.scrypt`                    | 无 python-jose / passlib / bcrypt 依赖                                                                                                                                         |
| 文档解析 | `PyPDF2`（PDF）+ `python-docx`（DOCX）+ 自研 TXT/MD 解码       | 含 GBK / UTF-16 回退、**自研 PDF 内容流兜底抽取**；DOCX 由 python-docx 解析并**把表格还原成 Markdown 表格行**（表格是制度类文档里最有检索价值的部分），失败降级自研 XML 解析器 |
| 向量化   | **本地哈希嵌入**（Hashing Trick + TF-IDF + L2 归一化，512 维） | 无需 Embedding API，离线可检索                                                                                                                                                 |
| 生成     | **内置抽取式生成器**（逐字流式）                               | 未配置大模型时可用；配置 OpenAI 兼容接口后自动切换                                                                                                                             |

### 几个「自己造轮子」的地方

以下模块**完全基于 Python 标准库**，不装任何第三方依赖也能跑：

- `app/core/security.py` — JWT(HS256) 手工签发/校验（base64url 无填充）、`scrypt` 口令散列
- `app/core/text.py` — 中文 tokenizer（单字 + 相邻二元组）、句切分、`ROUND_HALF_UP` 定点舍入
- `app/utils/pdf.py` — **自研中文 PDF 生成器**（Type0 字体 + Identity-H + 内嵌 ToUnicode CMap + UTF-16BE 十六进制串）
- `app/utils/archive.py` — 最小 ZIP 打包器（CRC32 表 + deflate + EOCD），用于生成 `.docx`（OOXML）
- `app/services/embedder.py` — FNV-1a 哈希嵌入 + TF-IDF 加权 + L2 归一化 + 稀疏权重投放
- `app/services/retriever.py` — BM25 + RRF 融合 + MMR 重排 + 绝对相关性判定
- `app/services/llm.py` — OpenAI 兼容 SSE 流式客户端（httpx；未配置时回落本地生成器）
- `web/js/ui.js` — **HTML 白名单净化器**（原生 DOM 实现，见下）

### Markdown 渲染为什么必须自己净化

`marked` **v5 起移除了内置的 `sanitize` 选项**（官方要求外挂 DOMPurify）。而本项目要用
`v-html` 渲染大模型回答与 FAQ 答案 —— 不净化就是一个**跨用户的存储型 XSS**：

> 知识管理员导入一份内容里夹带 `<img src=x onerror="fetch('/api/xxx?c='+document.cookie)">`
> 的制度文档 → 该内容出现在普通用户看到的引用/FAQ 页面 → **在普通用户浏览器里执行**。

本项目坚持零依赖，所以用原生 DOM 写了一个白名单净化器（`sanitizeHtml`）：
移除 `script / iframe / object / form / svg` 等危险标签与全部 `on*` 事件属性、
清掉 `javascript:` / `vbscript:` / `data:` 协议（`data:image/` 除外）、删除注释节点。
实测三类载荷（`onerror` / `<script>` / `javascript:` 链接）全部拦截，正常 Markdown（加粗、行内代码）不受影响。

### 第三方依赖清单（仅 5 类，多数可降级）

| 依赖                                | 用途                            | 缺失时                          |
| ----------------------------------- | ------------------------------- | ------------------------------- |
| `fastapi` / `uvicorn` / `starlette` | HTTP 与 ASGI 服务               | 必需                            |
| `python-multipart`                  | 文件上传（multipart/form-data） | 必需                            |
| `httpx`                             | 调用外部大模型 / 连通性测试     | 不影响本地模式                  |
| `PyPDF2`                            | PDF 文本抽取                    | 自动降级为**自研内容流解析器**  |
| `python-docx`                       | DOCX 文本抽取                   | 自动降级为**内置 OOXML 解析器** |
| `langgraph`（**可选**）             | 任务对话改用 `StateGraph` 编排  | 回退自研状态机，行为一致        |

---

## 目录结构

```
KnowledgeBase_Hub/
├── .venv/                           # 虚拟环境（已装好本项目依赖，27 个包；未被版本控制）
├── run.py                           # ★ 一键启动入口（PyCharm 右键 Run 即可）
├── requirements.txt                 # 7 个直接依赖（5 类用途）
├── package.json                     # 仅定义可选的 Node 验收脚本入口（无 dependencies）
├── README.md
├── datasets/                        # 演示知识语料（8 份制度文档 + 批量导入示例目录）
│   │                                #   .docx 由 app/utils/pdf.py 生成，使用固定 zip 时间戳，
│   │                                #   因此「首启自动重建」产出的字节稳定、不会弄脏 git 工作区
│   └── 批量导入示例/                 # 用于演示「文件夹拖拽批量导入」
├── data/                            # 运行时数据，`python -m app.services.seed --reset` 可重建
│   ├── knowledgebase-hub.db
│   └── uploads/
├── app/                             # ★ Python 后端（FastAPI）
│   ├── main.py                      # 入口：中间件 / 路由挂载 / 端口回退 / 静态资源 / SPA 兜底
│   ├── config.py                    # 全部可调参数集中处（RAG / FAQ / LLM / 上传）
│   ├── db.py                        # SQLite schema（26 张表）+ 线程本地连接 + tx 事务
│   ├── errors.py                    # 统一错误类型与异常处理器
│   ├── deps.py                      # 鉴权依赖：JWT 解析 / require_auth / require_perm（按钮级）
│   ├── core/
│   │   ├── security.py              # uid / 时间 / scrypt 口令 / 手工 HS256 JWT
│   │   ├── text.py                  # 中文分词 / 句切分 / 停用词 / ROUND_HALF_UP 舍入
│   │   └── permissions.py           # 功能权限树（5 菜单组 / 43 权限点 / 4 默认角色）
│   ├── routers/                     # 接入层：9 组 REST + SSE 接口
│   │   ├── auth.py       org.py     knowledge.py   chat.py
│   │   ├── faq.py        gaps.py    dashboard.py   sysconfig.py
│   │   └── dialogue.py             # 任务型对话：流程清单 / 状态 / 重置 / 工单
│   ├── services/                    # 引擎层
│   │   ├── parser.py     # 多格式解析 + 清洗（去页码/页眉/点线/重复行）
│   │   ├── chunker.py    # 标题感知切片 + 句边界回退 + 重叠窗口
│   │   ├── embedder.py   # 向量化 / 稀疏权重 / IDF / DF 统计
│   │   ├── retriever.py  # 混合检索：向量 + BM25 + RRF + MMR + 绝对相关性
│   │   ├── acl.py        # 四维数据权限引擎（含内存 ACL 缓存与版本号失效）
│   │   ├── llm.py        # 大模型适配层（local 抽取式 / OpenAI 兼容 SSE）
│   │   ├── composer.py   # 提示词编排 + 引用卡片 + 本地答案生成
│   │   ├── agent.py      # Agent 端 8 步链路 + 4 个工具
│   │   ├── ingest.py     # 导入流水线（解析→清洗→切片→落库→DF→向量化）
│   │   ├── faq.py        # 聚类挖掘 / 候选管理 / 缓存加速
│   │   ├── gap.py        # 知识缺口识别与转建
│   │   ├── metrics.py    # 埋点采集与看板聚合
│   │   ├── reranker.py   # ★ 重排序：off / local 精排 / remote 模型（可开关，默认关闭）
│   │   ├── hyde.py       # ★ HyDE 假设文档检索（需外部大模型，未配置时自动不生效）
│   │   ├── evaluator.py  # ★ RAGAS 风格五指标评分 + Bad Case 定位（启发式 / LLM 裁判）
│   │   ├── kg.py         # ★ 轻量知识图谱：三元组抽取 / 查询 / 提纯（SQLite，可开关）
│   │   ├── dialogue.py   # ★ Slot / Flow 任务型多轮对话（槽位收集 / 挂起恢复 / 让位检索）
│   │   ├── flowgraph.py  # ★ LangGraph 适配层（可选，未安装时回退自研状态机）
│   │   └── seed.py       # 幂等种子：知识 / 组织 / 权限 / 116 条历史问答回放
│   └── utils/
│       ├── archive.py     # 自研 ZIP 打包器（生成 .docx）
│       ├── pdf.py         # 自研中文 PDF 生成器 + DOCX 生成
│       └── jstime.py      # 对齐 JS Date 语义的日期工具
├── scripts/
│   ├── verify-extra.py              # ★ 补充端到端核验（100 项断言，纯 Python 零依赖）
│   ├── smoke-test.js                # 端到端冒烟测试（99 项断言，含真实 SSE 链路、自带状态还原）
│   ├── check-templates.js           # 前端模板静态校验（防生产构建静默白屏）
│   ├── browser-check.js             # 真实浏览器渲染 + 问答交互验证（CDP，零依赖）
│   └── eval-rag.py                  # ★ RAGAS 风格效果评测 + Bad Case 导出 + 开关 A/B 对比
├── eval/                            # ★ 评测资产
│   ├── qa.csv                       # 评测集：20 条 问题 + 参考答案 + 期望命中知识单元
│   ├── report.json                  # 评测报告（自动生成）
│   └── badcases.csv                 # Bad Case 清单（自动生成）
├── docs/                            # 文档与截图
│   ├── 验收评审报告.md               # 评审结论 / 四套验收结果 / 5 处缺陷修复记录
│   ├── 提交截图/                     # 提交用页面截图（桌面端整页 + 移动端真机视口）
│   └── screenshots/                 # 真实浏览器验证自动留存的截图（9 张）
├── legacy-node/                     # 归档：改造前的 Node.js 参考实现（只读对照，不参与运行）
└── web/
    ├── index.html                   # 单页入口
    ├── css/app.css                  # 完整浅色主题样式
    ├── vendor/                      # vue / echarts / marked / highlight（本地化）
    └── js/
        ├── api.js                   # REST + SSE（POST 流式帧解析）
        ├── store.js                 # 全局状态（登录态 / 权限 / 菜单 / Toast / 路由）
        ├── ui.js                    # 9 个通用组件 + 工具函数
        ├── app.js                   # 应用入口：布局、路由、会话恢复
        └── views/                   # 6 个页面
            ├── login.js  chat.js  knowledge.js
            └── sedimentation.js  dashboard.js  org.js
```

---

## 核心设计

### 1. RAG 端：混合检索与相关性判定

**导入流水线**（`app/services/ingest.py`）：

```
原始文件 → 解析（PDF/DOCX/MD/TXT） → 清洗 → 标题感知切片 → 落库
        → 词频/DF 统计 → 哈希向量化（并发 12）→ 就绪
```

切片默认 **460 字 / 重叠 80 字**（`config.RAG` 可在线调整）。导入任务落 `ingest_jobs` 表，前端按 700ms 轮询进度条。

**检索链路**（`app/services/retriever.py`）：

| 步骤         | 实现                                          |
| ------------ | --------------------------------------------- |
| ① 向量召回   | 512 维哈希嵌入余弦相似度 Top-24               |
| ② 关键词召回 | BM25（k1=1.4, b=0.72）Top-24                  |
| ③ 融合       | RRF（k=60）                                   |
| ④ 去冗余     | MMR 重排（λ=0.72）                            |
| ⑤ 相关性剪枝 | `floor = max(minScore×0.6, topRelevance×0.5)` |

**关键设计：绝对相关性度量，而非相对归一化**

RRF 是排名融合，天然会把最高分归一化为 1.0 —— 这会导致「最不相关的那条也是满分」，阈值形同虚设、知识缺口永远为 0。因此本项目额外引入**绝对相关性**：

```js
relevance = 0.5 × min(1, vecScore / 0.45) + 0.5 × min(1, kwAbs)
```

其中 `kwAbs` 是**绝对关键词覆盖率**（分母不是本次候选集的 IDF 总和，而是预先算好的 `queryIdfBudget`），使「什么问题都答 1.0 分」不再可能。

实测：命中问题相关性落在 **0.57 ~ 0.73**，未命中问题落在 **0.07 ~ 0.21**，`minScore = 0.3` 的判定边界非常清晰。

**中文分词**：中文单字 + 相邻二元组 + 英文数字按词；并对「疑问泛化词」（怎么 / 如何 / 多少 / 是否 / 可以 / 需要…）扩充停用词表 —— 小语料下这些词 IDF 会异常偏高，进而主导相似度、污染检索结果。

### 2. 权限端：四维混合数据权限引擎

**四类权限实体**（`doc_acl` 表，单个知识单元独立配置）：

| 实体         | 语义     | 说明                                               |
| ------------ | -------- | -------------------------------------------------- |
| `global`     | 全局公开 | 所有登录用户可访问                                 |
| `department` | 部门共享 | 授权部门**及其全部下级部门**成员可访问（向下继承） |
| `role`       | 角色可见 | 拥有该角色的用户可访问                             |
| `user`       | 个人专属 | 仅指定人员可访问                                   |

**判定规则**：**充分条件 OR 逻辑** —— 命中任意一类即放行；**默认无任何公开权限**，未配置任何实体的知识单元对所有人都不可访问。

**性能设计**：内存 ACL 缓存 + 规则签名（`acl.signature`）。任何 `doc_acl` 变更都会 bump 版本号使缓存即时失效，做到「配置即刻生效」且不牺牲检索性能。

**可验证性**：`POST /api/knowledge/acl/simulate` 支持对任意「用户 / 部门 + 角色组合」做权限试算，管理员在控制台可直接验证 OR 逻辑与继承关系。

### 3. Agent 端：动态鉴权问答链路

`app/services/agent.py` 的 `run_turn()` 是完整 8 步链路，每一步都通过 SSE `trace` 事件实时推送给前端可视化：

```
① 意图识别与规划   知识咨询 / 寒暄闲聊 / 平台元问题
② 多轮改写         短问题承接上一轮主题，扩写检索式
③ 工具 · FAQ 缓存  命中已发布 FAQ 则跳过检索与生成，毫秒直出
④ 工具 · 混合检索  向量 + BM25 → RRF → MMR → 相关性剪枝
⑤ 工具 · 鉴权裁剪  逐切片 ACL 判定 → allowed / denied 分流
⑥ 工具 · 缺口上报  未命中或低置信时写入知识缺口清单
⑦ 提示词编排       仅授权切片进入 Prompt（编号引用 [n]）
⑧ 流式生成 + 审计  逐字输出、Token 计量、全链路落库
```

**安全边界（这是整个项目的核心红线）**：

- 无权切片**在进入 Prompt 之前就被裁掉** —— 不是「生成后过滤」，而是「根本不进上下文」
- 召回命中无权内容时，通过 SSE `notice` 事件向前端推送提示：**「部分参考资料因权限受限无法展示」**，并给出受限知识单元**标题**（仅标题，便于走权限申请流程）
- 受限引用卡片的 `excerpt` 字段**恒为 `null`**，不返回任何正文
- 完整召回 / 放行 / 拦截明细写入 `qa_logs`，供运营看板的「安全拦截」模块审计

> 冒烟测试中有一项**逐切片比对断言**：拉取被拦截知识单元的全部切片，逐条检查其正文是否以任意 24 字连续片段出现在回答中 —— 结果为 0 泄漏。

**SSE 协议与取消语义**：采用 `POST` + `text/event-stream`，前端用 `fetch` 的 `ReadableStream` 手写帧解析（`web/js/api.js` 的 `parseFrame`），事件序列为 `open → trace* → citations? → notice? → delta* → done`。

客户端中途关闭页面时需要中断生成，但取消监听有个陷阱：**必须挂 `res` 而不是 `req`**。Node.js v16 起 `http.IncomingMessage` 的 `'close'` 事件语义已从「连接断开」改为「请求体读取完毕即触发」，挂在 `req` 上会在 `express.json()` 解析完 body 的瞬间就 abort，导致 `delta` 恒为 0 而其余事件全部正常。正确写法：

```js
res.on("close", () => {
  if (!res.writableEnded) controller.abort();
});
```

`npm run smoke` 第 4b 组直连真实 SSE 端点断言 delta 帧数，`npm run browser` 则驱动真实 DOM 点击验证正文确实渲染到页面上。

### 4. 沉淀端：FAQ 自进化与知识缺口

```
会话日志（仅 ok / cache_hit 且有答案的流水）
        ↓ 语义聚类
  问题簇（单链聚合：与簇内任一成员相似度 ≥ 0.42 即归入）
        ↓ 频次 ≥ 5
  FAQ 候选（自动蒸馏标准应答草稿 + 关联知识单元）
        ↓ 人工审核 / 编辑 / 合并 / 驳回
  发布上线 → 写入 FAQ 高速缓存（精确归一化命中 + 语义近邻命中）
        ↓
  后续同类提问毫秒直出，不再调用向量检索与大模型
```

**单链聚类而非质心聚类**：小语料下质心会被簇内长尾样本拖偏，导致本该聚成一簇的变体被拆散。改为「与簇内任一成员达标即归入」，稳定得多。

**只沉淀可信问答**：挖掘只取 `status IN ('ok','cache_hit')` 且答案非空的流水 —— 避免把「未命中问题」和「权限被拦截问题」沉淀成 FAQ 候选（这两类恰恰是需要补知识、而不是需要固化答案的）。

**知识缺口**：未命中/低置信提问自动归入缺口清单，按频次聚合、给出建议分类，支持「一键转建知识补充任务」并可直接粘贴正文完成闭环导入。

**缓存为什么把同簇问法也收录进来**：一条 FAQ 发布后，除了标准问法，还会把来源候选聚类出的
**用户真实问过的说法**一并作为缓存键（命中时 `mode=variant`）。

原因是本地哈希嵌入对短问句的语义相似度本来就偏弱 —— 实测「年假怎么算」与「年假如何计算」
只有 0.25，甚至低于它与不相关的「差旅住宿费怎么报」（0.40）。这种情况下靠调低阈值去覆盖变体
只会换来误命中；而聚类样本是真实问法，直接作为键既提高命中率又不损失精度。
实测修复前后：同簇变体「生鲜食品破损如何申请退款」从 `ok`（走了完整检索）变为 `cache_hit`（毫秒直出）。

### 5. 运营端：指标采集与数据大盘

`page_views` / `qa_logs` / `audit_logs` / `doc_cite_stats` 四张埋点表，支撑看板全部指标：

- 访问量趋势（PV / UV，14 天）
- 知识单元总量与切片数、知识覆盖率（被引用文档 / 总文档）
- 高频提问排行（30 天 Top-10）
- 热门知识单元排行（引用次数 Top-10）
- Token 消耗趋势（Prompt / Completion 分列）
- 响应延时分布（6 档分桶）
- 权限拦截趋势与最近拦截明细（完整拦截 / 部分受限）

---

### 6. 增强端：Rerank 重排序、HyDE 与知识图谱提纯（均可开关）

课件第十一章的检索增强与第十四章的图谱提纯已落地，但**默认全部关闭** —— 保证零依赖基线行为与
改造前逐位一致，既有 199 项验收断言无需任何修改即可继续通过。

**Rerank 重排序**（`app/services/reranker.py`）三档：

| 档位          | 说明                                                                                  | 依赖     |
| ------------- | ------------------------------------------------------------------------------------- | -------- |
| `off`（默认） | 不启用，呈现顺序按绝对相关性，与改造前完全一致                                        | 无       |
| `local`       | 本地精排：词项加权命中密度 + 短语级连击 + 标题命中 + 数值命中 + 长切片稀释惩罚        | 无       |
| `remote`      | 调用远端 Rerank 模型（OpenAI 兼容 `/rerank` 或 DashScope 风格），失败自动降级 `local` | 外部 API |

本地精排不是"假装重排"：BM25 对「长切片里夹着一句相关话」和「短切片整段对得上问题」
一视同仁，而精排显式惩罚长度稀释、奖励短语连击与标题命中。实测（20 条评测集 A/B）：

```
客户投诉怎么升级       首位：区域销售返点核算/四、发放时间  →  客户投诉升级与赔付标准
销售返点怎么算         首位：一、适用对象                  →  二、返点阶梯
年假可以休几天         次位：一、适用范围                  →  二、年假天数
```

**HyDE 假设文档检索**（`app/services/hyde.py`）：先让大模型写一段"假设存在于知识库中的
原文"，再用它去检索，把口语化问题拉到文档的语义空间。仅在配置了外部大模型时才真正生效
（内置抽取式生成器依赖检索结果，无法凭空产出假设文档），生成失败静默回退原查询。

**在线开关**（无需重启）：

```bash
# 查看
curl -H "Authorization: Bearer <token>" http://127.0.0.1:8787/api/config/rag-params

# 开启本地精排
curl -X PUT -H "Authorization: Bearer <token>" -H "Content-Type: application/json" \
  -d '{"rerankEnabled":true,"rerankProvider":"local"}' \
  http://127.0.0.1:8787/api/config/rag-params
```

也可用环境变量预设：`KH_RERANK_ENABLED=true` / `KH_RERANK_PROVIDER=local|remote` /
`KH_RERANK_MODEL=bge-reranker-v2-m3` / `KH_HYDE_ENABLED=true` / `KH_KG_ENABLED=true`。

**知识图谱提纯**（`app/services/kg.py`）—— 课件第十四章 Bad Case 案例三的解法：

> 向量检索返回的是一整段切片，切片里同时夹着背景说明、其他操作、注意事项，
> 模型容易把不同语境下的内容拼在一起，导致**事实归因错误**。
> 图谱把长文本压缩成「实体 — 关系 — 实体」的短事实，只保留原文明确出现的逻辑。

课件用 Neo4j 存储，本项目用两张 SQLite 表（`kg_entities` / `kg_relations`）实现，保持零依赖；
`document_id` 承担课件里 `item_name` 的作用，隔离不同文档的同名实体。

抽取效果（规则抽取，零外部依赖）：

```
返点阶梯  —比例→ 季度回款额低于 300 万元的，返点比例 1.5%
返点阶梯  —比例→ 超过 1000 万元部分，返点比例 5%
账号与口令 —要求→ 口令长度不少于 12 位，须包含大小写字母、数字与符号，90 天强制更换
投诉分级  —事实→ 一级（重大） | 涉及人身安全、媒体曝光、群体投诉、监管介入 | 15 分钟 | 4 小时
```

两种抽取方式：`local` 规则抽取（默认，识别限额/时限/比例/审批/禁止/赔付/扣减等中文规章句式，
并把原文表格行整行提纯为事实）、`llm` 模型抽取（需外部大模型，失败回退规则）。

⚠️ **权限**：图谱查询只接受**已通过四维鉴权**的切片 id 集合，未授权内容不会以"事实"的形式漏出，
与主体检索同一套权限口径。

开启后需重建一次图谱：

```bash
curl -X PUT -H "Authorization: Bearer <token>" -H "Content-Type: application/json" \
  -d '{"kgEnabled":true,"kgProvider":"local"}' \
  http://127.0.0.1:8787/api/config/rag-params
curl -X POST -H "Authorization: Bearer <token>" http://127.0.0.1:8787/api/knowledge/kg/rebuild
```

---

### 7. 评测端：RAGAS 风格效果闭环

> 改造前：只能证明"系统没崩"，无法证明"效果好"。补上评测后，
> 改了切片大小、TopK、重排或提示词，都能立刻判断是变好还是退化。

五项指标（`app/services/evaluator.py`），口径对齐课件第十四章：

| 指标               | 含义                               | 低分说明             |
| ------------------ | ---------------------------------- | -------------------- |
| Context Precision  | 检索切片中有用内容占比（排序加权） | 噪声多，证据不干净   |
| Context Recall     | 参考答案要点被检索到的比例         | 检索没召回，错失切片 |
| Faithfulness       | 答案陈述能否被上下文支撑           | 模型在编（幻觉）     |
| Answer Relevancy   | 答案是否真正回答了问题             | 跑题或废话           |
| Answer Correctness | 与参考答案的吻合度                 | 答非所问或表述发散   |

两种评分模式自动切换：`heuristic`（零依赖、离线可用）与 `llm`（LLM-as-a-judge，需外部大模型），
前者是后者的降级兜底。每条样本还会按课件 Bad Case 三案例给出**定位结论**（是检索问题、
噪声问题还是提示词问题）。

```bash
python scripts/eval-rag.py                 # 按当前配置评测 20 条
python scripts/eval-rag.py --compare       # 基线 vs 本地精排 A/B 对比
python scripts/eval-rag.py --compare --kg  # 基线 vs 本地精排 + 知识图谱提纯
python scripts/eval-rag.py --mode llm      # 用外部大模型当裁判
python scripts/eval-rag.py --limit 5 -v    # 只跑 5 条并逐条打印诊断
```

产物：`eval/report.json`（全量明细）、`eval/badcases.csv`（待优化清单）。
评测集 `eval/qa.csv` 为 20 条人工整理的「问题 + 参考答案 + 期望命中的知识单元」，覆盖全部 8 个示例文档。

**实测 A/B（20 条评测集，heuristic 模式，三组同条件对比）**：

| 指标                | ① 基线（全关闭） | ② 本地精排       | ③ 精排 + 知识图谱    |
| ------------------- | ---------------- | ---------------- | -------------------- |
| 忠实度 Faithfulness | 0.6341           | 0.7195（+13.5%） | **0.7482（+18.0%）** |
| 答案正确性          | 0.4742           | 0.4822（+1.7%）  | **0.5658（+19.3%）** |
| 回答相关性          | 0.5119           | 0.5081（−0.7%）  | **0.5361（+4.7%）**  |
| 上下文召回率        | 0.9631           | 0.9631           | 0.9631               |
| 上下文精确率        | 0.8203           | 0.7812（−4.8%）  | 0.7812（−4.8%）      |
| **综合**            | 0.6807           | 0.6908（+1.5%）  | **0.7189（+5.6%）**  |

Bad Case 数量：12 → 10（开精排）→ **8（再加图谱）**。

> 上表在**干净基线库**（8 份文档 / 39 个切片）上跑出。指标会随语料集合变化有 ±1% 波动
> （IDF 统计依赖当前文档集合），做对比时请在同一份库上跑，用 `--compare` 一次得出两组数。

诚实解读：

- **知识图谱是收益最大的一项**：忠实度 +18%、答案正确性 +19.3%，因为它把长切片里的噪声压掉、
  只留下原文明确陈述的事实，模型不再把不同语境的内容拼在一起（正是课件案例三要解决的问题）。
- **本地精排是真实权衡**：答案更忠于证据（+13.5%），但"参考答案用词覆盖率"口径的精确率 −4.8%，
  综合只 +1.5%。接 `remote` 档的真实 Rerank 交叉编码模型后这两项通常可同时改善。
- **上下文精确率下降是精排的代价，不是缺陷**：精排把"关键词密度高但答非所问"的切片换了位置，
  换来的是忠实度提升；若你的场景更看重精确率，可把 `alpha` 调低（更偏向量语义）。
- `alpha`（精排/相关性融合权重，默认 0.65）实测在 0.2~0.8 区间不敏感，无需调参。

### 8. 对话端：Slot / Flow 多轮任务对话

> 改造前：会话只是「历史回放」——每轮问答彼此独立，问到一半去查个资料，回来就得从头再说一遍。
> 补上任务编排后，系统能像课件第十三章「电商小二」那样：**认出你在办什么事 → 追问缺的信息 → 中途插问不丢上下文 → 补齐后真的去执行**。

**三分流**（`app/services/agent.py` Step 1）：一句话进来先判方向——

| 分流         | 判定                   | 去向                     |
| ------------ | ---------------------- | ------------------------ |
| **任务流程** | 命中某条 Flow 的触发词 | 交给对话引擎，走槽位收集 |
| **信息检索** | 普通提问               | 走完整 RAG 鉴权检索链路  |
| **闲聊**     | 打招呼、致谢等         | 直接回应，不检索不建任务 |

**核心模型**（`app/services/dialogue.py`）：

- `DialogueState`：`shared` 全局记忆 + `tasks{active, paused}` —— 一个用户同时只有一个活跃任务，
  其余挂起并可恢复
- `Flow`：由 `triggers`（触发词）+ `slots`（待填槽位，含类型与提示语）+ `action`（执行动作）声明，
  新增业务流程只需往 `BUILTIN_FLOWS` 里加一条，不碰引擎代码
- `TaskInstance`：任务实例，记录已填槽位、当前待问槽位、创建与更新时间

**三条真实业务闭环**（都落库，不是演示假动作）：

| Flow                              | 槽位           | 执行动作                                  |
| --------------------------------- | -------------- | ----------------------------------------- |
| `access_request` 申请知识查阅权限 | 知识单元、事由 | 生成 `service_requests` 工单 + 写审计日志 |
| `gap_report` 反馈知识缺口         | 主题、描述     | 调 `gap.record_gap` 沉淀为待办缺口        |
| `faq_suggest` 建议沉淀为标准问答  | 问题、标准答案 | 写入 `faq_candidates` 候选池待审核        |

**四个关键行为**（均端到端实测）：

1. **槽位追问**：「我要申请权限」→ 反问「请问要查阅哪个知识单元？」，逐槽收敛
2. **让位机制**：任务进行中突然问「年假怎么算」→ 引擎认出这是咨询而非槽位值，
   让位给 RAG 检索正常作答，**任务不丢**
3. **任务提示**：检索回答末尾自动追加「『申请知识查阅权限』还在等您，回复内容即可继续」
4. **任务切换**：任务中说出另一条 Flow 的触发词 → 挂起当前、切换新任务；原任务仍在 `paused` 里可恢复

**LangGraph 适配**（`app/services/flowgraph.py`）：课件用的 LangGraph `StateGraph` 在这里是**可选项**。

```mermaid
START → collect（收集本轮槽位）→ 校验
         ├─ 槽位不合法 ──────────────→ END（回问同一槽位）
         └─ 合法 → advance（推进到下一槽位）
                    ├─ 还有空槽 → END（问下一个）
                    └─ 槽满 → action（执行业务动作）→ END
```

`DIALOGUE.engine` 三档：`auto`（装了 LangGraph 就用，否则回退）/ `builtin`（强制自研状态机）/
`langgraph`（强制走图）。**未安装 langgraph 时自动回退自研状态机，行为完全一致**——
这是本项目一贯的做法：外部编排框架是加速器，不是必需品。

**开关**（默认开启，因为它零依赖且只在命中触发词时介入）：

```bash
# 关闭任务型对话（回到纯问答）
KH_DIALOGUE_ENABLED=false

# 强制走自研状态机 / 强制走 LangGraph
KH_DIALOGUE_ENGINE=builtin
KH_DIALOGUE_ENGINE=langgraph

# 想用 LangGraph 图编排时（可选，不装也能跑）
pip install langgraph
```

对应接口：`GET /api/dialogue/flows`（可办业务清单）、`GET /api/dialogue/state`（当前状态）、
`POST /api/dialogue/reset`（重置）、`GET /api/dialogue/requests`（工单列表）、
`POST /api/dialogue/requests/:id/close`（结单）。

---

## 与课程技术栈的对照

对照《AI 全能开发》课件（Python / Linux / Docker / MySQL / FastAPI / 大模型概述 / 低代码 /
Git / LangChain / LangGraph / 掌柜智库 / 电商小二 / 项目评估）：

| RAG 环节     | 课件方案（掌柜智库）    | 本项目                               | 状态                         |
| ------------ | ----------------------- | ------------------------------------ | ---------------------------- |
| 文档解析     | MinerU API 转 Markdown  | 内置解析器 + PyPDF2 降级             | 降级（可无损替换）           |
| 文本切片     | chunk_id + item_name    | 标题感知智能切片                     | 已对齐                       |
| 向量化       | BGE-M3 稠密 + 稀疏      | 512 维哈希嵌入，可切远端 Embedding   | 可切换                       |
| 向量库       | Milvus                  | 内存倒排 + SQLite（接口可平滑替换）  | 可切换                       |
| 多路召回     | 向量 + BM25 并行        | 向量 + BM25 并行                     | **已对齐**                   |
| 结果融合     | RRF 倒数排名融合        | RRF 融合（k=60）                     | **已对齐**                   |
| 重排序       | Rerank 交叉编码模型     | MMR + 可开关的三档精排               | **已补齐**                   |
| 查询增强     | HyDE 假设文档嵌入       | 查询改写 + 意图分类 + 可开关 HyDE    | **已补齐**                   |
| 答案生成     | LLM + 提示词工程        | 内置抽取式 / 可接 OpenAI 兼容 LLM    | 可切换                       |
| 效果评测     | RAGAS 四指标 + Bad Case | 五指标 + Bad Case + A/B 对比         | **已补齐**                   |
| 知识图谱提纯 | Neo4j「实体—关系—实体」 | SQLite 轻量三元组（规则/模型双抽取） | **已补齐**（换存储保零依赖） |
| 工作流编排   | LangGraph `StateGraph`  | 自研状态机 + 可选 LangGraph 适配层   | **已补齐**（装了才用）       |
| 多轮任务对话 | Slot + Flow 任务编排    | 三分流 + 槽位收集 + 挂起恢复         | **已补齐**                   |

课件中本项目未采用的部分（Milvus / MongoDB / Docker Compose / MCP 工具）：多为**需要外部中间件**
的生产化组件。本项目刻意保持「pip 装 6 个包、断网可跑、一条命令启动」的教学与演示定位，
这些组件可在需要时按同一接口接入。

其中 LangGraph 与 Slot/Flow 两项**已做适配而非照搬**：课件用 LangGraph 驱动状态机，这里把「图」做成
可选加速层——装了走 `StateGraph`，没装走自研状态机，两条路径行为一致。原因是 LangGraph 会连带升级
`langchain-core`，与项目里已有的 `langchain-text-splitters` 版本要求冲突（见[常见问题](#常见问题)）。
对本项目而言，任务编排的核心价值在于**状态模型与槽位收敛**，而不在于用哪个框架驱动它。

### ⚠️ 一处必须说清楚的偏离：LangChain 全线自研替代

课件里 **LangChain 是 RAG 主线**（Document Loader / Text Splitter / VectorStore / Retriever / Chain /
LCEL / LangSmith 观测），而本项目**没有 import 任何 langchain 模块**，整条链路自研：

| 课件用 LangChain 做的事                     | 本项目对应实现                                          |
| ------------------------------------------- | ------------------------------------------------------- |
| `PyPDFLoader` / `UnstructuredLoader`        | `parser.py`：PyPDF2 + python-docx + 自研 PDF 内容流兜底 |
| `RecursiveCharacterTextSplitter`            | `chunker.py`：标题感知切片 + 句边界回退 + 重叠窗口      |
| `HuggingFaceEmbeddings`                     | `embedder.py`：FNV-1a 哈希嵌入 + TF-IDF + L2 归一化     |
| `FAISS` / `Milvus` VectorStore              | `retriever.py`：内存倒排 + SQLite 持久化                |
| `EnsembleRetriever` + `BM25Retriever`       | `retriever.py`：向量 + BM25 双路召回                    |
| `ContextualCompressionRetriever` / Reranker | `reranker.py`：三档精排 + RRF 融合                      |
| `RetrievalQA` / LCEL Chain                  | `agent.py`：8 步链路 + 鉴权裁剪 + 引用溯源              |

**好处**：零依赖、断网可跑、算法全程可控——能精确演示 RRF 的 `k=60`、MMR 的 `λ=0.72`、
精排的 `alpha=0.65` 这些参数到底在做什么，而不是把参数交给框架默认值。
**代价**：与 LangChain 生态没有代码级继承关系，代码本身证明不了「会用 LangChain」。

如果求职方向强调 LangChain 生态，**建议额外加一个 `langchain_adapter.py`**：
用 LCEL 把同一套检索串起来，保留现有自研实现作为零依赖兜底，两边能力都能体现。
本项目的检索层接口（`retriever.search()` → `[{chunk, score, ...}]`）本来就是照着可替换设计的。

反过来，本项目有而课件项目**没有**的企业级能力：

- **四维混合数据权限**（全局 / 部门 / 角色 / 个人）+ 部门树向下继承 + 版本号缓存失效，且过滤发生在**检索期**
- **FAQ 自进化沉淀**：问答日志聚类 → 候选 → 人工审核 → 发布 → 语义缓存命中
- **知识缺口闭环**：未命中问题自动聚集 → 指派 → 一键转建知识单元
- **零依赖算法层**：JWT、scrypt 口令、BM25、RRF、MMR、哈希嵌入、PDF/ZIP 生成全部标准库实现

---

## 页面导览

| 页面                   | 核心能力                                                                                                                             |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| **登录页**             | 左右分栏品牌页 + 一键填充演示账号                                                                                                    |
| **AI 智能问答工作台**  | 历史会话侧边栏、智能联想、流式打字机、Agent 执行链路折叠、权限缺失气泡、引用溯源卡片（悬浮看详情）、数据权限自检抽屉                 |
| **知识维护与导入中心** | 四维权限概览、台账卡片/列表双视图、导入抽屉（单文件 + 文件夹拖拽递归 + 进度条）、详情抽屉（切片 / 解析日志）、权限配置弹窗（含试算） |
| **知识沉淀与运营管理** | 三 Tab：FAQ 候选挖掘审核发布区 / 已发布 FAQ 与缓存探测区 / 知识缺口清单区                                                            |
| **运营看板与数据大盘** | 8 个统计卡、5 个 ECharts 图表、高频提问榜、知识热度榜、安全拦截明细、审计流水双 Tab、审计详情弹窗                                    |
| **组织架构与系统配置** | 四 Tab：部门树 CRUD / 用户账号管理 / 角色权限卡 + 功能权限树 / 模型服务配置与连通性测试                                              |

---

## 响应式与移动端适配

**桌面端是主力操作界面**（236px 常驻侧栏 + 多列网格 + 宽表格），移动端是「随时查看 + 轻操作」的补充。
两者共用同一套 Vue 组件与接口，**只靠 CSS 断点切换布局**，没有第二套模板，也没有按 UA 分发的分支。

| 断点                | 布局变化                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| > 1100px            | **桌面完整版**：侧栏常驻、grid-2/3/4 多列、表格原样展开                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ≤ 1150px            | 问答工作台与分栏页收为单栏（原有规则）；聊天历史侧栏隐藏                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ≤ 1100px            | grid-3 → 2 列、grid-2 → 1 列（轨道用 `minmax(0, 1fr)`，避免被图表/表格的 min-content 撑宽）                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ≤ 900px             | 侧栏转为**离屏抽屉**（顶栏汉堡按钮唤出：带遮罩、点遮罩或选完菜单自动收起）；grid-2/3/4 全部收敛为单列（`minmax(0, 1fr)`）；**知识卡片操作按钮**（详情 / 编辑 / 数据权限 / 停用 / 重建索引 / 删除 **静态单行排布**，窄屏放不下时自动换行）与**卡片头部工具条**自动换行，不再横向溢出卡片或视口；**ECharts 图表**通过 `ResizeObserver` 跟随容器尺寸自适应；页签**换行铺开**并收紧内边距；表格容器内横向滚动并带**右侧滚动提示**；侧滑抽屉与弹窗改全宽；顶栏隐藏「知识单元 / 模型」标签；按钮 ≥36px、小按钮 ≥32px 可点高度 |
| ≤ 560px             | 统计卡数值字号下调、内容区留白收紧、登录页只留表单                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| 支持 `dvh` 的浏览器 | 窄屏用 `100dvh`，问答工作台高度按 `calc(100dvh - 顶栏)` 计算，避免手机地址栏把输入框顶出屏幕                                                                                                                                                                                                                                                                                                                                                                                                                            |
| 触摸设备            | 关闭点击高亮延迟、`touch-action: manipulation`、`-webkit-text-size-adjust: 100%`                                                                                                                                                                                                                                                                                                                                                                                                                                        |

**桌面端零回归（A/B 实测）**：所有适配规则都写在 `@media` / `@supports` 内；
新增的汉堡按钮与遮罩层在桌面端由 `display:none` 保证「不参与布局」。
在 1280 / 1366 / 1440 / 1600 / 1920 五档宽度下，对「含适配段」与「去掉适配段」的样式做
逐属性 A/B —— 核心组件的 computed style 与几何量**完全一致**。

移动端实测（390×844 真机视口，真实触摸事件驱动）：**21 项断言全部通过** ——
登录页无溢出、控制台无横向滚动条、抽屉可唤出/可命中点击/选后自动收起、五个页面正常渲染；
并额外校验**汉堡按钮三条横线居中**（±1px）、**顶栏控件等高**、**组织架构页 4 个页签换行且不横向滚动**。
截图见 `docs/提交截图/` 中 `14-` ~ `17-` 的「移动端」系列。

**移动端深度优化（数值化回归）**：用 CDP `getBoundingClientRect` 逐元素扫描，修正了三类窄屏溢出 ——
① 知识卡片 6 个操作按钮因 `.ku-actions` 缺 `flex-wrap` 而把「删除」挤出视口（right=394 > 390）；
② 安全拦截图因 `.grid-2` 的 `1fr` 被 ECharts 画布 min-content 撑成 674px（容器仅 340px）；
③ 审计卡片头部工具条 `.flex` 640px 不换行溢出。
修复后同一视口下**溢出元素由 12 处降为 0**，图表宽度回到 340px；桌面端 1280 / 1440 / 1600 / 1920 四档复测**零溢出、零异常**。

**知识维护操作区与 FAQ 标签优化（2026-09-27）**：桌面端知识卡片把六个操作按钮
（详情 / 编辑 / 数据权限 / 停用 / 重建索引 / 删除）排成**静态一行**（不折叠、无下拉）；
配套把 `.ku-grid` 最小列宽由 300px 提到 360px，保证各档位（含 1080 的 2 列）都放得下，
窄屏放不下时自动换行、绝不挤出卡片。FAQ 候选卡片的「聚合 / 置信度 / 状态」标签组在窄屏改为整体换行，
消除 390px 下「待审核」标签被挤出右缘的问题。桌面端 1024 → 1920、移动端 360 / 390 / 768 复测**零溢出**。

---

## API 一览

| 模块 | 接口                                                                                                                                                                                                                                                                                                     |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 认证 | `POST /api/auth/login`、`GET /api/auth/me`、`POST /api/auth/logout`、`PUT /api/auth/password`、`GET /api/auth/bootstrap`                                                                                                                                                                                 |
| 组织 | `GET/POST/PUT/DELETE /api/org/departments`、`/users`、`/roles`、`GET /api/org/permission-tree`、`GET /api/org/subjects`                                                                                                                                                                                  |
| 知识 | `GET /api/knowledge/documents`、`POST /api/knowledge/documents`、`GET/PUT /api/knowledge/documents/:id/acl`、`POST /api/knowledge/acl/simulate`、`POST /api/knowledge/upload`、`POST /api/knowledge/upload-batch`、`GET /api/knowledge/jobs`、`GET /api/knowledge/chunks`、`GET /api/knowledge/overview` |
| 问答 | `POST /api/chat/stream`（SSE）、`POST /api/chat/ask`（非流式，供自动化测试）、会话 CRUD、`GET /api/chat/suggestions`、`GET /api/chat/my-permissions`、`GET /api/chat/agent/tools`                                                                                                                        |
| 沉淀 | `POST /api/faq/mine`、`GET/PUT /api/faq/candidates`、`POST /api/faq/candidates/:id/publish`、`POST /api/faq/candidates/merge`、`GET/PUT/DELETE /api/faq/faqs`、`POST /api/faq/cache/probe`                                                                                                               |
| 缺口 | `GET /api/gaps`、`GET /api/gaps/demands`、`PUT /api/gaps/:id`、`POST /api/gaps/:id/task`                                                                                                                                                                                                                 |
| 看板 | `GET /api/dashboard/dashboard`、`/qa-logs`、`/qa-logs/:id`、`/audit-logs`、`/security`、`POST /api/dashboard/visit`                                                                                                                                                                                      |
| 对话 | `GET /api/dialogue/flows`、`GET /api/dialogue/state`、`POST /api/dialogue/reset`、`GET /api/dialogue/requests`、`POST /api/dialogue/requests/:id/close`                                                                                                                                                  |
| 图谱 | `GET /api/knowledge/kg/stats`、`POST /api/knowledge/kg/rebuild`                                                                                                                                                                                                                                          |
| 配置 | `GET/PUT /api/config/model`、`POST /api/config/model/test`、`GET /api/config/system`、`GET/PUT /api/config/rag-params`                                                                                                                                                                                   |

**SSE 事件协议**（`POST /api/chat/stream`）：

| 事件        | 载荷                                                            |
| ----------- | --------------------------------------------------------------- |
| `open`      | 时间戳 + 当前用户                                               |
| `trace`     | `{ seq, name, detail, at }` Agent 链路步骤                      |
| `citations` | `{ allowed: [...], blocked: [...] }` 引用卡片（blocked 无正文） |
| `notice`    | 权限受限提示气泡                                                |
| `delta`     | `{ text }` 逐字增量                                             |
| `done`      | 完整统计（Token / 耗时 / 召回数 / 审计 ID）                     |
| `error`     | 异常信息                                                        |

---

## 端到端场景演示

### 场景一：跨部门财务与薪酬制度问答隔离

1. 用 `zhangsan`（销售部）登录，在工作台提问 **「高管薪酬与股权激励方案包含哪些内容？」**
   → 返回状态 `permission_blocked`，回答明确提示「检测到相关制度文档但无权查阅」，并弹出权限受限气泡
2. 用 `lihr`（人力资源部）登录，提同一问题
   → 正常作答，引用卡片显示《高管薪酬与股权激励细则》，鉴权依据标注「命中【部门共享】权限（人力资源部）」
3. 用 `wangzong`（管理层角色）登录，提同一问题
   → 同样放行，依据是**角色维度**授权

同一条问题、同一个检索链路，三种身份三种结果 —— 差异全部来自鉴权裁剪，而非检索。

### 场景二：客服高频退换货 FAQ 沉淀与缺口补足

1. **挖掘**：`zhishiku` 登录 → 知识沉淀页 → 点击「触发 FAQ 挖掘」
   → 「生鲜食品破损如何退款」相关问题簇聚合出 **10 种问法、54 次提问、置信度 0.886** 的高频候选
2. **审核发布**：编辑标准应答 → 发布上线 → 缓存条目 +1
3. **加速验证**：再用任意账号提同类问题 → 状态变为 `cache_hit`，链路跳过向量检索与大模型生成，毫秒直出标准应答
4. **缺口补足**：提一个知识库里没有的问题（如「海外直邮保税仓清关延误要怎么处理？」）
   → 状态 `no_hit`（最高相关性仅 0.12），自动沉淀至知识缺口清单 → 「一键转建」粘贴正文，即可完成一次知识补全闭环

### 场景三：任务型多轮对话（可中断、可恢复）

用 `zhangsan` 登录，连着说四句话，观察系统如何「记住你在办的事」：

| 轮次 | 你说                   | 系统反应                                                                         |
| ---- | ---------------------- | -------------------------------------------------------------------------------- |
| 1    | 我要申请知识查阅权限   | 认出 `access_request`，反问「请问要查阅哪个知识单元？」                          |
| 2    | 建议沉淀为 FAQ         | 认出另一条 Flow → **挂起**权限申请、切换 `faq_suggest`，问「请问是哪一个问题？」 |
| 3    | 年假怎么算             | 认出这是**咨询**而非槽位值 → 让位给 RAG 检索，正常回答年假规则                   |
| 4    | 高管薪酬与股权激励细则 | 回到挂起任务继续填槽 → 槽位补齐 → 生成工单并写审计                               |

第 3 轮是关键：中途插问不会污染槽位，也不会丢任务；回答末尾还会带一句
「『申请知识查阅权限』还在等您」提醒你回来。

在「组织架构与系统配置」页可看到生成的工单，`GET /api/dialogue/state` 能看到
`active` 与 `paused` 两个任务列表。

---

## 验证与测试

### 补充端到端核验（纯 Python，覆盖其余接口）

```bash
python scripts/verify-extra.py                        # 自动探测 8787~8796
python scripts/verify-extra.py http://127.0.0.1:8788  # 显式指定
```

零第三方依赖（只用 `urllib`），覆盖冒烟测试未触及的 **8 组、100 项断言**：

| 组  | 内容                                                                                            |
| --- | ----------------------------------------------------------------------------------------------- |
| A   | 引导信息、401 拦截、登出、改密（含旧密码失效与还原）                                            |
| B   | 文本直建 → 作业轮询 → 详情 → 切片 → 元数据 → 权限读写 → 试算拒绝/放行 → 启停 → 重建索引 → 删除  |
| C   | `.md` / `.txt` / `.docx` / `.pdf` 四种格式上传 + 批量导入 + 非法格式拒绝 + `/datasets` 静态资源 |
| D   | FAQ 手工新建 / 编辑 / 停启 / 缓存探测 / 候选合并 / 删除                                         |
| E   | 知识缺口需求列表 / 状态流转 / **一键转建补全任务（含正文入库）**                                |
| F   | 部门 / 用户 / 角色 CRUD，含三级部门路径、内置角色禁删、非法角色编码拦截                         |
| G   | 模型参数读写、连通性测试、运行状态、检索参数                                                    |
| H   | PV 埋点、审计流水过滤、403 拦截、`/api` 未匹配 404、SPA 兜底                                    |

脚本自带**兜底清扫**：即便中途中断，下次运行也会把遗留的「联调 / 探测」实体一并删除，可反复运行。

### 前端模板静态校验

```bash
npm run check:templates
```

生产版 Vue（`vue.global.prod.js`）的运行时编译器在模板语法出错时**不会在界面上报错**，只会静默产出空渲染函数 —— 表现为白屏。该脚本在最小 `vm` 沙箱里加载 vendor 的 Vue 构建（内置 DOM 实体解码垫片），逐个编译 `ui.js` / `views/*.js` / `app.js` 中的 **16 个模板**，把这类问题挡在交付之前。

### 端到端冒烟测试

```bash
npm run smoke
```

自动探测服务端口（8787~8795），无需参数。也可显式指定：

```bash
KH_BASE=http://127.0.0.1:8788 npm run smoke
```

覆盖 11 组、**99 项断言**：

| 组  | 内容                                                                   |
| --- | ---------------------------------------------------------------------- |
| 1   | 服务健康检查与索引规模                                                 |
| 2   | 登录认证与 RBAC 功能权限（含 403 拦截、401 未登录）                    |
| 2b  | **前置准备**：临时停用已发布 FAQ，保证 RAG 断言不被缓存命中干扰        |
| 3   | **场景一**：跨部门隔离 + 逐切片比对零泄漏断言                          |
| 4   | 正常问答链路、引用溯源、多轮上下文改写                                 |
| 4b  | **真实 SSE 流式链路**：直连 `/chat/stream` 断言 delta 帧数与拼接正文   |
| 5   | **场景二**：聚类 → 审核 → 发布 → 缓存命中 → 停用失效 → 恢复            |
| 6   | 知识缺口自动沉淀与建议分类                                             |
| 7   | 四维权限试算、部门树继承、权限实体数据源、**知识单元元数据更新（改）** |
| 8   | 运营看板全指标、审计流水、安全拦截视图                                 |
| 9   | 前端全部静态资源可达性 + SPA 路由兜底                                  |

**幂等性**：第 5 节会把测试问题沉淀为已发布 FAQ，若不处理，第二次运行第 3/4/4b 节就会被缓存直接命中（`status=cache_hit`），导致「≥6 步链路」「引用编号 `[n]`」断言落空。因此测试自带 2b 前置准备与后置清理 —— 开跑前临时停用已有的已发布 FAQ、跑完删除本次新发布的 FAQ 并恢复原状态；第 7 节的元数据更新断言同样会在改完后还原原值。**可在同一份数据上无限次重复运行，断言数恒为 99/99。**

> 注意：除 FAQ 状态外，测试仍会真实写入问答流水、知识缺口与 PV 埋点（这些是只增的运营数据，不影响断言）。若想让演示数据完全回归初始态，执行 `python -m app.services.seed --reset`。

### 真实浏览器渲染与交互验证

```bash
npm run browser          # 找不到本机 Chrome / Edge 时自动跳过（退出码 0）
npm run verify:full      # 同上，但找不到浏览器时判定为失败
```

零外部依赖：用 Node 内置的 `WebSocket` 直连本机 Chrome / Edge 的 CDP 调试端口，无头渲染并**真实驱动一次问答**。
（该脚本与 `smoke-test.js` 均为 Node 编写但**只用到 Node 内置模块**，与后端实现语言无关，可直接验证 Python 后端。）

验证内容包括：

1. **整站渲染**：注入演示账号令牌后逐路由巡检 5 个业务页，检查正文长度、侧栏高亮、ECharts canvas 是否绘制、横向溢出与顶栏右边界是否越界，并把截图写入**系统临时目录**（可用 `KH_SHOT_DIR` 指定；仓库内只保留人工精选的 `docs/提交截图/`）。
2. **知识单元编辑弹窗**：在知识维护页找到「编辑」按钮并真实点击，断言弹窗打开、标题正确、表单字段数 ≥ 3、且已回填当前知识单元标题（覆盖验收标准「增删改查」中的「改」）。
3. **问答交互**：真实 DOM 操作 —— 向 `.chat-input` 写入问题、派发 `input` 事件、点击「发送」按钮，然后轮询等待流式输出结束，断言 **AI 回复消息数 ≥ 1、引用溯源卡片数 ≥ 1、正文含 `[n]` 引用编号**。
4. **权限拦截的 UI 呈现**：切换为销售部普通用户提问高管薪酬，断言权限受限气泡出现、回答明确声明无权、且不泄漏受限正文。
5. **控制台诊断**：捕获 `Runtime.exceptionThrown` 与 `console.error`，任何一条都判失败。

> **为什么必须有这一步**：下面这条真实 Bug 只有真实浏览器能发现 —— `/api/chat/ask`（非流式）走的是「收集事件后一次性返回」的分支，不涉及客户端断开的取消逻辑；而 `/chat/stream` 曾在请求体解析完成的瞬间就被 `AbortController.abort()`，逐字循环第一轮即 `break`，表现为 `trace` / `citations` / `done` 全部正常、唯独 `delta` 恒为 0、`completionTokens=1`、`genMs≈4ms` 的**静默空回答**。API 层测试全绿却把 Bug 完整掩盖了。
> Python 侧从一开始就绕开了这个坑：`app/routers/chat.py` 的 SSE 用**独立工作线程 + `asyncio.Queue` + `threading.Event` 显式取消**，不复用任何与请求体相关的生命周期语义，`emit` 只由链路自身驱动。第 4b 组断言与 `browser-check` 的问答交互环节共同守住它。

### 一键复验

```bash
python scripts/verify-extra.py    # 补充核验（100 项，纯 Python）
npm run verify                    # 模板校验 + 冒烟测试 + 浏览器验证
```

任一环节失败即非零退出。三者可叠加，互不依赖。

### 验收评审报告

对照需求书 2.9.1 – 2.9.10 的逐条验收结论、技术路线一致性分析、边界输入实测、
已知问题与整改建议，见 [`docs/验收评审报告.md`](docs/验收评审报告.md)。

---

## 常见问题

**Q：启动报 `ModuleNotFoundError: No module named 'fastapi'`（或 `uvicorn` / `httpx`）？**
A：**99% 是解释器选错了**，不是依赖没装。项目自带的 `.venv` 里已经装好了全部依赖，所以：

1. 看 PyCharm 底部 Terminal 的提示符前面有没有 `(.venv)`，没有就说明当前不是虚拟环境；
2. 到 `Settings → Project: KnowledgeBase_Hub → Python Interpreter`，
   确认选中的是 **`.venv\Scripts\python.exe`**（设置页顶部应显示 `Python 3.12.8 (KnowledgeBase_Hub)`）；
3. 改完解释器后**要重新运行** `run.py`（正在跑的进程仍用旧解释器）。

如果你确实想在别的解释器里跑，那才需要 `pip install -r requirements.txt`。

**Q：需要装 Node.js 吗？要 `npm install` 吗？**
A：**都不需要**。后端是纯 Python；`package.json` 里没有任何 `dependencies`，
那 3 个 `.js` 验收脚本只用了 Node 内置能力（`fetch` / `WebSocket` / `child_process`）。
只有你想跑前端白屏检测或真实浏览器验证时才需要 Node，且直接 `npm run xxx` 即可。
纯 Python 的 `scripts/verify-extra.py`（100 项断言）不需要 Node。

**Q：`.venv` 可以删吗？删了怎么办？**
A：可以删，它不在版本控制里（`.gitignore` 已忽略），删掉不影响源码。
重建只要一分多钟，命令见 [关于虚拟环境](#关于虚拟环境)。
另外一个注意点：`.venv` 记录的是**绝对路径**，如果你移动或重命名了项目目录，
旧环境会失效（报 `Fatal error in launcher` 之类）—— 删掉重建即可。

**Q：`pip install` 很慢或超时？**
A：换国内镜像：`pip install -r requirements.txt -i https://pypi.tuna.tsinghua.edu.cn/simple`。

**Q：端口被占用怎么办？**
A：服务会自动向后探测空闲端口（最多 10 个），启动横幅里会打印实际地址。也可用 `PORT=9000 python run.py` 显式指定。

**Q：Windows 控制台启动横幅是乱码？**
A：`run.py` 已强制把 stdout/stderr 切到 UTF-8。若仍乱码，在终端先执行 `chcp 65001`，或在 PyCharm 的
`Settings → Editor → General → Console` 里把默认编码设为 UTF-8。

**Q：Python 后端和 `legacy-node/` 里的 Node 后端是什么关系？**
A：Node 版是**改造前的实现**，已归档只读。Python 版是逐模块等价移植：库表结构、路由路径、响应字段、
算法常量全部一致，**同一份数据库文件两种实现都能读写、账号可互相登录**。
若你想亲手验证，可 `cd legacy-node && npm install && npm start`，再用同一套 `npm run smoke` 对比输出。

**Q：如何接入真实大模型？**
A：登录 `admin` → 组织架构与系统配置页 → 「模型服务」Tab → 填写 `provider=openai`、`baseURL`、`apiKey`、`model` → 保存并「测试连通性」。任何 OpenAI 兼容接口（含国内各家兼容网关、Ollama）均可。未配置时使用内置抽取式生成器，回答基于授权切片抽取组装，仍带完整引用编号。

**Q：为什么有些问题的回答是「部分参考资料因权限受限无法展示」？**
A：这是**预期行为**。说明检索命中了与你问题高度相关的知识单元，但你的部门 / 角色不在授权范围内。系统不会因为「答不上来」就改口，也不会把无权内容混进回答。如需访问，请联系知识管理员申请授权。

**Q：数据库文件在哪？怎么重置？**
A：`data/knowledgebase-hub.db`。执行 `python -m app.services.seed --reset` 即可清库重建
（含 8 份知识文档、39 个切片、7 部门、7 用户、4 角色、43 权限点、9 条权限实体、116 条历史问答回放）。
删掉该文件后启动也会自动重建。

**Q：`pip install langgraph` 之后报 `langchain-text-splitters` 版本冲突，要不要紧？**
A：装 langgraph 会连带把 `langchain-core` 升到 1.x，而项目里已有的 `langchain-text-splitters 0.3.x`
要求 `langchain-core < 1.0`，于是 pip 会打印一条依赖冲突警告。**对本项目没有影响**——
项目运行时不 import 任何 langchain 模块，`flowgraph.available()` 只是 import 探测一下 LangGraph 在不在，
探测失败就回退自研状态机，行为完全一致。三种选择：

- 不装 → 走自研状态机（默认路径，零依赖，推荐）
- 装了 → 自动走 LangGraph `StateGraph`，忽略那条 pip 警告即可
- 装了想退回 → `KH_DIALOGUE_ENGINE=builtin`，或 `pip uninstall langgraph`

若你确实要用到 `langchain-text-splitters`，别同时装 langgraph，改用
`KH_DIALOGUE_ENGINE=builtin` 即可。

**Q：上传的 PDF 解析不出文字？**
A：PDF 解析走「PyPDF2 → 异常即降级自研内容流解析器」两级链路。
对于**扫描件或纯图片 PDF**，任何纯文本解析器都取不到内容（需 OCR，不在本项目范围内）；
对于文字型 PDF（含本项目自己生成的），自研兜底能正常抽出中文，`parse_log` 里可以看到实际使用的引擎。

---

## 需求对照表

| 需求条目                                         | 实现位置                                                                                                                  |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| 单文档上传 + 批量/文件夹拖拽导入                 | `app/routers/knowledge.py` `upload` / `upload-batch`；`web/js/views/knowledge.js`（`webkitGetAsEntry` 递归）              |
| 自动清洗 / 切片 / 向量化索引                     | `app/services/parser.py` `clean_blocks`、`app/services/chunker.py`、`app/services/embedder.py`、`app/services/ingest.py`  |
| 知识单元生命周期管理                             | `documents.status`（parsing / indexing / ready / failed / disabled）+ 启用停用 / 重建索引 / 删除                          |
| 知识单元增删改查（CRUD）                         | `app/routers/knowledge.py` `POST/PUT/DELETE /documents`；前端「编辑」弹窗（元数据）+「详情」抽屉（切片）+「数据权限」弹窗 |
| 用户 / 角色 / 部门树管理                         | `app/routers/org.py`、`app/core/permissions.py`、`web/js/views/org.js`                                                    |
| 菜单 + 操作功能权限控制                          | `app/deps.py` `require_perm`、`db` 的 `permissions` / `role_permissions` / `user_roles`                                   |
| 四维混合数据权限（OR 逻辑 + 部门继承）           | `app/services/acl.py` `evaluate()` / `filter_candidates()` / `is_descendant_or_self()`                                    |
| 基于登录态的知识检索与鉴权过滤                   | `app/services/retriever.py` → `app/services/acl.py` → `app/services/composer.py`                                          |
| 未授权拦截提示                                   | `app/services/composer.py` `build_denied_notice`、`app/services/agent.py` `blocked_answer` + `notice` 事件                |
| 知识引用溯源卡片                                 | `app/services/composer.py` `build_citations`、`web/js/views/chat.js` `.cite-card` / `.cite-pop`                           |
| 多轮上下文                                       | `app/services/agent.py` `load_history` / `rewrite_query` / `config.RAG['resumeCtxRounds']`                                |
| 流式 Markdown 渲染                               | `app/routers/chat.py` SSE、`web/js/api.js` `streamChat`、`web/js/ui.js` `kh-md`                                           |
| Agent 访问量 PV / UV                             | `page_views` 表、`metrics.pv_trend()`、`POST /api/dashboard/visit`                                                        |
| 知识单元总量 / 高分提问 / 热门知识排行           | `metrics.totals()` / `top_questions()` / `top_cited_documents()`                                                          |
| Token 消耗统计 / 响应延时分布                    | `qa_logs` 的 token 与 latency 字段、`metrics.token_trend()` / `latency_distribution()`                                    |
| 会话日志高频问题聚类                             | `app/services/faq.py` `mine()`（单链聚合）                                                                                |
| 候选 FAQ 自动推荐 + 人工审核发布                 | `faqs` / `faq_candidates` 表、`app/routers/faq.py`                                                                        |
| FAQ 高速缓存匹配加速                             | `app/services/faq.py` `match_cache()`（精确归一化 + 语义近邻）、`bump_hit()`                                              |
| 未命中知识缺口识别                               | `app/services/gap.py` `record_gap()`、`suggest_category()`                                                                |
| 页面：知识维护与导入中心                         | `web/js/views/knowledge.js`                                                                                               |
| 页面：AI 智能问答工作台                          | `web/js/views/chat.js`                                                                                                    |
| 页面：沉淀与运营管理（候选 / 已发布 / 缺口三区） | `web/js/views/sedimentation.js`                                                                                           |
| 页面：运营看板与数据大盘                         | `web/js/views/dashboard.js`                                                                                               |
| 页面：组织架构与系统配置                         | `web/js/views/org.js`                                                                                                     |

---

## 与 Node 版的一致性验证结论

改造为 Python 后，用**同一份数据库快照的两个副本**分别启动 Node 与 Python 实例，
对两者跑同一套 `scripts/smoke-test.js`，逐行 diff 输出。结论：

| 验证项                                                  | 结果                                                                                                   |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| 库表结构（26 张表，表名/列名/索引）                     | ✅ 完全一致；同一份 `.db` 可被两种实现交替读写                                                         |
| 种子数据规模                                            | ✅ 权限 43 / 角色 4 / 角色权限 84 / 部门 7 / 用户 7 / 文档 8 / 切片 39 / ACL 9 / 词项 2660 —— 逐项相同 |
| 文本切片                                                | ✅ 8 份文档 → 39 个切片，**逐块内容逐字节一致**                                                        |
| 向量嵌入                                                | ✅ 512 维逐维数值一致；序列化字符串**字节级一致**                                                      |
| 检索统计（topRelevance / keywordCoverage / queryTerms） | ✅ 完全一致（`queryTerms` 顺序也已对齐为分词顺序）                                                     |
| 口令散列                                                | ✅ `hashlib.scrypt(N=16384,r=8,p=1,dklen=64)` 与 `crypto.scryptSync` 互相验证通过                      |
| JWT                                                     | ✅ HS256 + base64url 无填充，token 跨实现可互认                                                        |
| API 路由                                                | ✅ Node 75 条路由全部覆盖（差异仅为路径参数命名 `{id}` vs `{conv_id}`，URL 语义相同）                  |
| 端到端冒烟                                              | ✅ 双方均 **99/99** 通过，且**同一条**软提示（同簇变体问法的语义近邻缓存未命中）                       |
| 冒烟输出逐行 diff                                       | ✅ 除端口号、数据库文件名、各自耗时测量值外**无任何差异**                                              |
| 补充核验（其余接口）                                    | ✅ **100/100** 通过                                                                                    |
| 真实浏览器                                              | ✅ 5 个路由全渲染、0 未捕获异常、0 `console.error`、SSE 流式与权限拦截 UI 均正常                       |

### 移植过程中发现并修复的真实缺陷

| 缺陷                   | 现象                                                                                               | 修复                                                                      |
| ---------------------- | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| 切片重叠语义           | `flush()` 前快照 buffer，导致首块携带整段前文（1362 字 vs 1000 字）                                | 改为 `flush()` 后读取（buffer 此时已被置为 overlap 尾部）                 |
| 向量序列化格式         | Python 输出 `1e-05` 而 JS 输出 `0.00001`，数值相同但字符串不同                                     | 新增 `_js_number()`：`f'{v:.5f}'` + 去尾零 + `-0`→`0`                     |
| 集合去重顺序           | `list(set(...))` 是哈希序，与 JS `[...new Set(...)]`（插入序）不一致，影响 `queryTerms` 与浮点累加 | 改用 `dict.fromkeys(...)`（检索器 / 编排器 / FAQ 三处）                   |
| 浮点舍入               | Python 内置 `round` 是银行家舍入，与 JS `toFixed` 不同                                             | 改用 `Decimal(ROUND_HALF_UP)`                                             |
| SSE 取消语义           | Node v16+ 的 `req.on('close')` 语义变化曾导致静默空回答                                            | Python 侧改用独立线程 + `asyncio.Queue` + 显式 `abort` 事件，从设计上规避 |
| `builtin` 文档重建索引 | Node 侧 `findSourceFile` 取不到路径（死代码）                                                      | Python 侧优先回落 `datasets/<filename>`，重建索引可用                     |
| `/api/gaps` 307 重定向 | Express 把 `''` 重定向到 `'/'`                                                                     | 同时注册 `''` 与 `'/'`，无重定向                                          |
| Windows 进程内存读取   | `ctypes` 未声明函数原型，伪句柄 `-1` 溢出被静默吞掉，恒返回 0                                      | 补 `argtypes`/`restype`，并加 Linux `/proc` 与 macOS 分支                 |
| 模块命名冲突           | `app/utils/dateutil.py` 会遮蔽第三方 `dateutil`                                                    | 重命名为 `app/utils/jstime.py`                                            |
