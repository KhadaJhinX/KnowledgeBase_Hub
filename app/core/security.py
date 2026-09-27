"""安全工具：ID 生成、时间、口令散列、JWT(HS256 手工实现)。

与 Node 参考实现 legacy-node/server/utils/index.js 的对应部分逐行对齐。

口令散列刻意选用标准库的 scrypt，参数与 Node 的 crypto.scryptSync 默认值一致
（N=16384, r=8, p=1, dklen=64），因此两个实现产出的 salt/hash 可以互相验证，
数据库可以在 Node 后端与 Python 后端之间自由切换而无需重建账号。
"""

import base64
import hashlib
import hmac
import json
import os
import secrets
import time
from datetime import datetime, timezone

from .. import config

ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz"


# ------------------------------------------------------------------ ID / 时间
def uid(prefix="", length=12):
    """生成短 ID：len 个随机字节逐个对字母表取模。"""
    raw = os.urandom(length)
    out = "".join(ALPHABET[b % len(ALPHABET)] for b in raw)
    return f"{prefix}_{out}" if prefix else out


def now_iso():
    """ISO-8601 UTC 毫秒精度，格式与 JS 的 new Date().toISOString() 一致。"""
    return (
        datetime.now(timezone.utc)
        .isoformat(timespec="milliseconds")
        .replace("+00:00", "Z")
    )


def day_key(d=None):
    """取 YYYY-MM-DD。"""
    if d is None:
        return datetime.now(timezone.utc).strftime("%Y-%m-%d")
    if isinstance(d, str):
        return d[:10]
    if isinstance(d, datetime):
        return d.strftime("%Y-%m-%d")
    return datetime.fromtimestamp(d, timezone.utc).strftime("%Y-%m-%d")


# ------------------------------------------------------------------ 口令
SCRYPT_N = 16384
SCRYPT_R = 8
SCRYPT_P = 1
SCRYPT_DKLEN = 64


def hash_password(plain, salt=None):
    """返回 {'salt': 32位hex, 'hash': 128位hex}，salt 为 hex 字符串本身（与 Node 一致）。"""
    if salt is None:
        salt = secrets.token_hex(16)
    digest = hashlib.scrypt(
        str(plain).encode("utf-8"),
        salt=salt.encode("utf-8"),
        n=SCRYPT_N,
        r=SCRYPT_R,
        p=SCRYPT_P,
        dklen=SCRYPT_DKLEN,
    )
    return {"salt": salt, "hash": digest.hex()}


def verify_password(plain, salt, password_hash):
    if not salt or not password_hash:
        return False
    try:
        digest = hashlib.scrypt(
            str(plain).encode("utf-8"),
            salt=str(salt).encode("utf-8"),
            n=SCRYPT_N,
            r=SCRYPT_R,
            p=SCRYPT_P,
            dklen=SCRYPT_DKLEN,
        )
    except Exception:
        return False
    return hmac.compare_digest(digest.hex(), str(password_hash))


# ------------------------------------------------------------------ JWT (HS256)
def _b64url(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def _b64url_decode(s: str) -> bytes:
    pad = "=" * (-len(s) % 4)
    return base64.urlsafe_b64decode(s + pad)


def _json_bytes(obj) -> bytes:
    # Node 的 JSON.stringify 不输出多余空格；ensure_ascii=False 保证中文按 UTF-8 编码
    return json.dumps(obj, separators=(",", ":"), ensure_ascii=False).encode("utf-8")


def sign_token(payload, expires_in_sec=None):
    if expires_in_sec is None:
        expires_in_sec = config.JWT["expiresInSec"]
    header = {"alg": "HS256", "typ": "JWT"}
    iat = int(time.time())
    body = dict(payload)
    body["iss"] = config.JWT["issuer"]
    body["iat"] = iat
    body["exp"] = iat + expires_in_sec
    p1 = _b64url(_json_bytes(header))
    p2 = _b64url(_json_bytes(body))
    sig = hmac.new(
        config.JWT["secret"].encode("utf-8"),
        f"{p1}.{p2}".encode("ascii"),
        hashlib.sha256,
    ).digest()
    return f"{p1}.{p2}.{_b64url(sig)}"


def verify_token(token):
    if not token or not isinstance(token, str):
        return None
    parts = token.split(".")
    if len(parts) != 3:
        return None
    p1, p2, p3 = parts
    expect = hmac.new(
        config.JWT["secret"].encode("utf-8"),
        f"{p1}.{p2}".encode("ascii"),
        hashlib.sha256,
    ).digest()
    try:
        got = _b64url_decode(p3)
    except Exception:
        return None
    if not hmac.compare_digest(expect, got):
        return None
    try:
        body = json.loads(_b64url_decode(p2).decode("utf-8"))
    except Exception:
        return None
    if not body.get("exp") or body["exp"] < int(time.time()):
        return None
    return body
