"""知源 · 企业知识库管理平台 —— 一键启动脚本（Python / FastAPI 后端）。

在 PyCharm 中直接右键本文件 → Run 'run' 即可，无需配置任何启动参数。

等价的三种启动方式：
    python run.py
    python -m app.main
    uvicorn app.main:app --host 127.0.0.1 --port 8787

可选环境变量：
    PORT=9000            指定端口（默认 8787，被占用时自动向后探测 10 个）
    HOST=0.0.0.0         指定监听地址（默认 127.0.0.1）
    KH_DB_FILE=...       指定数据库文件（默认 data/knowledgebase-hub.db）
    KH_DATA_DIR=...      指定数据目录
    KH_LLM_PROVIDER=openai           切换到大模型（需同时配置 KH_LLM_BASE_URL / KH_LLM_API_KEY / KH_LLM_MODEL）
    KH_JWT_SECRET=...    自定义 JWT 密钥
"""

import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

# 保证控制台中文输出正常（Windows 默认 GBK 会导致启动横幅乱码）
if os.name == "nt":
    try:
        sys.stdout.reconfigure(encoding="utf-8")
        sys.stderr.reconfigure(encoding="utf-8")
    except Exception:
        pass

from app.main import run

if __name__ == "__main__":
    run()
