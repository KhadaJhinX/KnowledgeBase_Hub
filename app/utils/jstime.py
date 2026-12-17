"""日期工具：对齐 JS 的 Date 语义（用于看板时间窗口与埋点回放）。"""

from datetime import datetime, timedelta, timezone


def now():
    return datetime.now(timezone.utc)


def iso(dt):
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return (
        dt.astimezone(timezone.utc)
        .isoformat(timespec="milliseconds")
        .replace("+00:00", "Z")
    )


def days_ago_iso(days):
    """等价于 JS 的 new Date(Date.now() - days*86400_000).toISOString()。"""
    return iso(now() - timedelta(days=days))


def range_days(n):
    """最近 n 天的日期键（升序），与 JS 端 rangeDays 一致。"""
    base = now()
    return [
        (base - timedelta(days=i)).strftime("%Y-%m-%d") for i in range(n - 1, -1, -1)
    ]
