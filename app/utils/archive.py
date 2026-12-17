"""极简 ZIP 打包器（标准库 zlib + struct）：用于生成真实可解析的 .docx 示例文档。

移植自 Node 参考实现 legacy-node/server/utils/zip.js，产出结构一致（UTF-8 文件名标志 0x0800、
deflate 压缩且仅在更小时启用、中央目录 + EOCD），可被 Word / python-docx / zipfile 正常打开。
"""

import struct
import zlib
from datetime import datetime

_CRC_TABLE = []
for _n in range(256):
    _c = _n
    for _ in range(8):
        _c = (0xEDB88320 ^ (_c >> 1)) if (_c & 1) else (_c >> 1)
    _CRC_TABLE.append(_c)


def crc32(buf: bytes) -> int:
    c = 0xFFFFFFFF
    for b in buf:
        c = _CRC_TABLE[(c ^ b) & 0xFF] ^ (c >> 8)
    return (c ^ 0xFFFFFFFF) & 0xFFFFFFFF


def _dos_datetime(d=None):
    d = d or datetime.now()
    tm = ((d.hour & 0x1F) << 11) | ((d.minute & 0x3F) << 5) | ((d.second // 2) & 0x1F)
    dt = (((d.year - 1980) & 0x7F) << 9) | ((d.month & 0xF) << 5) | (d.day & 0x1F)
    return tm, dt


def create_zip(entries, when=None):
    """entries: [{'name': str, 'content': str|bytes}] -> bytes

    when: 可选的固定时间（datetime）。传入时条目时间戳固定，**产出的字节完全可复现**
          —— 示例文档（datasets/*.docx）借它避免「首启重新生成 → 字节变化 → git 工作区变脏」。
          省略则用当前时间。
    """
    tm, dt = _dos_datetime(when)
    chunks = []
    central = []
    offset = 0

    for e in entries:
        name_buf = e["name"].encode("utf-8")
        content = e["content"]
        raw = content if isinstance(content, bytes) else str(content).encode("utf-8")
        co = zlib.compressobj(6, zlib.DEFLATED, -15)
        comp = co.compress(raw) + co.flush()
        use_deflate = len(comp) < len(raw)
        data = comp if use_deflate else raw
        method = 8 if use_deflate else 0
        crc = crc32(raw)

        local = bytearray(30 + len(name_buf))
        struct.pack_into(
            "<IHHHHHIIIHH",
            local,
            0,
            0x04034B50,
            20,
            0x0800,
            method,
            tm,
            dt,
            crc,
            len(data),
            len(raw),
            len(name_buf),
            0,
        )
        local[30 : 30 + len(name_buf)] = name_buf
        chunks.append(bytes(local))
        chunks.append(data)

        cd = bytearray(46 + len(name_buf))
        struct.pack_into(
            "<IHHHHHHIIIHHHHHII",
            cd,
            0,
            0x02014B50,
            20,
            20,
            0x0800,
            method,
            tm,
            dt,
            crc,
            len(data),
            len(raw),
            len(name_buf),
            0,
            0,
            0,
            0,
            0,
            offset,
        )
        cd[46 : 46 + len(name_buf)] = name_buf
        central.append(bytes(cd))

        offset += len(local) + len(data)

    cd_buf = b"".join(central)
    eocd = bytearray(22)
    struct.pack_into(
        "<IHHHHIIH",
        eocd,
        0,
        0x06054B50,
        0,
        0,
        len(entries),
        len(entries),
        len(cd_buf),
        offset,
        0,
    )

    return b"".join(chunks) + cd_buf + bytes(eocd)
