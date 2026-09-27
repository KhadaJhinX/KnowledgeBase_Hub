"""统一错误类型与异常处理。

对齐 Node 参考实现的错误响应体：{ code, message }（部分场景附带额外字段，
例如权限不足时附带 need 列表）。HTTP 状态码映射规则也保持一致。
"""

from fastapi import Request
from fastapi.responses import JSONResponse


class ApiError(Exception):
    def __init__(self, status, code, message, extra=None):
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message
        self.extra = extra or {}

    def body(self):
        data = {"code": self.code, "message": self.message}
        data.update(self.extra)
        return data


# 错误码 -> HTTP 状态。服务层用 `err.code = 'XXX'` 抛出的普通异常也要映射到
# 正确的 HTTP 状态，否则会出现「message 说资源不存在、状态码却是 500」的不一致。
_STATUS_BY_CODE = {
    "BAD_REQUEST": 400,
    "UNSUPPORTED_FORMAT": 400,
    "EMPTY_CONTENT": 400,
    "INVALID_PARAM": 400,
    "UNAUTHORIZED": 401,
    "AUTH_FAILED": 401,
    "FORBIDDEN": 403,
    "PERMISSION_DENIED": 403,
    "NOT_FOUND": 404,
    "CONFLICT": 409,
    "DUPLICATE": 409,
    "TOO_MANY_REQUESTS": 429,
}


def status_for(code, fallback_status=500):
    """Node 侧的错误码 -> HTTP 状态映射。"""
    return _STATUS_BY_CODE.get(code, fallback_status)


async def api_error_handler(request: Request, exc: ApiError):
    return JSONResponse(status_code=exc.status, content=exc.body())


async def unhandled_error_handler(request: Request, exc: Exception):
    # 与 Node 侧一致地打印到服务端日志，便于排查
    print(f"[error] {request.method} {request.url.path} - {exc}")
    code = getattr(exc, "code", None) or "INTERNAL_ERROR"
    status = status_for(code, getattr(exc, "status", 500) or 500)
    return JSONResponse(
        status_code=status,
        content={
            "code": code,
            "message": getattr(exc, "message", None) or str(exc) or "服务器内部错误",
        },
    )
