"""文本工具：中英混合分词、停用词、归一化、断句、数值格式化。

与 Node 参考实现 legacy-node/server/utils/index.js 的文本部分逐行对齐。
分词策略（中文单字 + 相邻二元组、英文数字按词）是 RAG 端行为一致性的根基，
此处刻意不用 jieba 等外部分词器：二元切分无需词典、确定性强，
在制度类短文本语料上召回率优于词典分词，且保证两种实现结果完全可比。
"""

import json
import re
from decimal import ROUND_HALF_UP, Decimal

CJK = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]")
LATIN_NUM = re.compile(r"[a-zA-Z0-9_]+")

_ZW = re.compile(r"[\u200b-\u200f\ufeff]")
_NBSP = re.compile(r"\u00a0")
_SPACES = re.compile(r"[ \t]+")
_BLANKS = re.compile(r"\n{3,}")
_CRLF = re.compile(r"\r\n?")
_SENT = re.compile(r"(?<=[。！？；!?;\n])")


def tokenize(text):
    """中英混合分词：中文单字 + 相邻二元组；英文/数字按词切分并小写。

    与 Node 实现一致，逐 UTF-16 码元扫描；非中英数字符一律视为分隔符。
    """
    tokens = []
    if not text:
        return tokens
    clean = str(text).lower()
    n = len(clean)
    buf = ""
    for i in range(n):
        ch = clean[i]
        if CJK.fullmatch(ch):
            if buf:
                tokens.append(buf)
                buf = ""
            tokens.append(ch)
            if i + 1 < n and CJK.fullmatch(clean[i + 1]):
                tokens.append(ch + clean[i + 1])
        elif LATIN_NUM.fullmatch(ch):
            buf += ch
        else:
            if buf:
                tokens.append(buf)
                buf = ""
    if buf:
        tokens.append(buf)
    return [t for t in tokens if 0 < len(t) <= 24]


# 除常见虚词外，特别收录「疑问泛化词」（怎么/如何/多少/是否…）。
# 原因：在小规模语料中这类词出现频次低、IDF 反而偏高，
# 若不剔除会主导相似度计算，导致语义无关的提问互相误判为同一簇。
STOPWORDS = frozenset(
    [
        "的",
        "了",
        "是",
        "在",
        "我",
        "有",
        "和",
        "就",
        "不",
        "人",
        "都",
        "一",
        "一个",
        "上",
        "也",
        "很",
        "到",
        "说",
        "要",
        "去",
        "你",
        "会",
        "着",
        "没有",
        "看",
        "好",
        "自己",
        "这",
        "那",
        "之",
        "与",
        "及",
        "或",
        "为",
        "以",
        "而",
        "则",
        "其",
        "该",
        "所",
        "等",
        "把",
        "被",
        "让",
        "给",
        "对",
        "从",
        "向",
        "于",
        "并",
        "但",
        "还",
        "再",
        "又",
        "才",
        "就是",
        "什么",
        "怎么",
        "怎样",
        "咋",
        "如何",
        "为何",
        "哪些",
        "哪个",
        "哪里",
        "多少",
        "多久",
        "几年",
        "几天",
        "几位",
        "是否",
        "能否",
        "有无",
        "有没有",
        "可以",
        "可否",
        "可不可以",
        "需要",
        "须要",
        "应该",
        "应当",
        "必须",
        "要求",
        "请问",
        "麻烦",
        "帮我",
        "一下",
        "一下下",
        "吗",
        "呢",
        "吧",
        "啊",
        "呀",
        "哦",
        "the",
        "a",
        "an",
        "of",
        "to",
        "is",
        "are",
        "and",
        "or",
        "in",
        "on",
        "for",
        "how",
        "what",
        "when",
        "where",
        "which",
        "who",
        "many",
        "much",
    ]
)


def is_stopword(token):
    return token in STOPWORDS


def normalize_text(raw):
    """文本归一化：统一换行、去零宽字符、合并空白。"""
    s = str(raw if raw is not None else "")
    s = _CRLF.sub("\n", s)
    s = _ZW.sub("", s)
    s = _NBSP.sub(" ", s)
    s = _SPACES.sub(" ", s)
    s = _BLANKS.sub("\n\n", s)
    return s.strip()


def split_sentences(text):
    """依据标点切句，用于抽取式生成器与聚类展示（保留句尾标点）。"""
    out = []
    for s in _SENT.split(str(text if text is not None else "")):
        s = s.strip()
        if len(s) > 1:
            out.append(s)
    return out


def clamp(v, lo, hi):
    return max(lo, min(hi, v))


def round4(v, n=4):
    """四舍五入到 n 位小数，语义对齐 JS 的 Number(x.toFixed(n))。

    注意不能直接用内置 round()：Python 采用银行家舍入（round-half-even），
    例如 round(0.5) == 0 而 JS 的 toFixed 给出 '0.5'。这里以最短十进制表示为基准做
    ROUND_HALF_UP，与 V8 的 toFixed 行为一致，确保看板指标与置信度数值可比。
    """
    try:
        x = float(v)
    except (TypeError, ValueError):
        return 0.0
    q = Decimal(1).scaleb(-n)
    return float(Decimal(repr(x)).quantize(q, rounding=ROUND_HALF_UP))


def safe_json_parse(s, fallback=None):
    try:
        return json.loads(s)
    except Exception:
        return fallback
