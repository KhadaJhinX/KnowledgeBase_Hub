"""知识缺口闭环服务。

  - 检索未命中（no_hit）或置信度偏低（low_conf）的提问自动入池
  - 按「归一化问题 + 部门」聚合频次，形成知识建设需求
  - 支持一键转建为知识补充任务（生成待补充知识单元草稿）

对齐 Node 参考实现 legacy-node/server/services/gap.js。
"""

from .. import db
from ..core.security import now_iso, uid
from . import acl
from .faq import normalize_question

CATEGORY_KEYWORDS = [
    {
        "category": "财务报销",
        "kw": ["报销", "差旅", "发票", "费用", "打款", "付款", "预算", "税率", "开票"],
    },
    {
        "category": "人力资源",
        "kw": [
            "薪酬",
            "工资",
            "绩效",
            "考核",
            "招聘",
            "入职",
            "离职",
            "社保",
            "公积金",
            "年假",
            "假期",
            "加班",
        ],
    },
    {
        "category": "客服售后",
        "kw": [
            "退款",
            "退货",
            "换货",
            "物流",
            "快递",
            "破损",
            "投诉",
            "售后",
            "保价",
            "清关",
            "保税",
            "直邮",
        ],
    },
    {
        "category": "产品技术",
        "kw": ["接口", "api", "部署", "性能", "数据库", "故障", "排障", "配置", "升级"],
    },
    {
        "category": "行政管理",
        "kw": ["办公", "物资", "用车", "差旅申请", "会议室", "门禁", "工位"],
    },
    {
        "category": "合规安全",
        "kw": ["合规", "审计", "权限", "保密", "数据安全", "隐私"],
    },
]


def suggest_category(question):
    q = str(question or "")
    best = {"category": "综合业务", "score": 0}
    for item in CATEGORY_KEYWORDS:
        score = sum(1 for k in item["kw"] if k in q)
        if score > best["score"]:
            best = {"category": item["category"], "score": score}
    return best["category"]


def record_gap(question, department_id=None, user_id=None, score=0, reason="no_hit"):
    """记录缺口（命中频次自增）。"""
    normalized = normalize_question(question)
    if not normalized or len(normalized) < 3:
        return None
    now = now_iso()
    existing = db.get(
        "SELECT * FROM gaps WHERE normalized=? AND (department_id IS ? OR department_id = ?)",
        normalized,
        department_id,
        department_id,
    )
    if existing:
        db.run(
            "UPDATE gaps SET freq = freq + 1, max_score = MAX(max_score, ?), question = ?, "
            "sample_user = COALESCE(?, sample_user), "
            "reason = CASE WHEN reason='low_conf' AND ?='no_hit' THEN 'no_hit' ELSE reason END, "
            "updated_at=? WHERE id=?",
            score,
            question,
            user_id,
            reason,
            now,
            existing["id"],
        )
        return db.get("SELECT * FROM gaps WHERE id=?", existing["id"])
    gap_id = uid("gap")
    db.run(
        "INSERT INTO gaps(id,question,normalized,department_id,sample_user,freq,max_score,reason,"
        "suggested_category,status,created_at,updated_at) VALUES(?,?,?,?,?,1,?,?,?,'open',?,?)",
        gap_id,
        question,
        normalized,
        department_id,
        user_id,
        score,
        reason,
        suggest_category(question),
        now,
        now,
    )
    return db.get("SELECT * FROM gaps WHERE id=?", gap_id)


def list_gaps(status=None, department_id=None, keyword="", min_freq=None, order="freq"):
    cond, params = [], []
    if status:
        cond.append("g.status=?")
        params.append(status)
    if department_id:
        cond.append("g.department_id=?")
        params.append(department_id)
    if keyword:
        cond.append("(g.question LIKE ? OR g.suggested_category LIKE ?)")
        params += [f"%{keyword}%", f"%{keyword}%"]
    if min_freq:
        cond.append("g.freq >= ?")
        params.append(min_freq)
    where = f"WHERE {' AND '.join(cond)}" if cond else ""
    order_by = (
        "g.updated_at DESC" if order == "recent" else "g.freq DESC, g.max_score DESC"
    )
    rows = db.all_rows(
        "SELECT g.*, d.name AS department_name, u.display_name AS sample_user_name, "
        "doc.title AS task_doc_title, doc.code AS task_doc_code "
        "FROM gaps g LEFT JOIN departments d ON d.id = g.department_id "
        "LEFT JOIN users u ON u.id = g.sample_user "
        "LEFT JOIN documents doc ON doc.id = g.task_doc_id "
        f"{where} ORDER BY {order_by} LIMIT 500",
        *params,
    )
    return [
        {
            **r,
            "severity": "high"
            if r["freq"] >= 10
            else ("medium" if r["freq"] >= 4 else "low"),
        }
        for r in rows
    ]


def stats():
    rows = db.all_rows(
        "SELECT status, COUNT(*) AS c, SUM(freq) AS f FROM gaps GROUP BY status"
    )
    out = {
        "open": 0,
        "tasked": 0,
        "resolved": 0,
        "ignored": 0,
        "totalFreq": 0,
        "total": 0,
    }
    for r in rows:
        out[r["status"]] = r["c"]
        out["total"] += r["c"]
        out["totalFreq"] += r["f"] or 0
    return out


def update_gap(
    gap_id, status=None, suggested_category=None, task_doc_id=None, actor=None
):
    cur = db.get("SELECT * FROM gaps WHERE id=?", gap_id)
    if not cur:
        err = ValueError("知识缺口不存在")
        err.code = "NOT_FOUND"
        raise err
    db.run(
        "UPDATE gaps SET status=COALESCE(?,status), suggested_category=COALESCE(?,suggested_category), "
        "task_doc_id=COALESCE(?,task_doc_id), updated_at=? WHERE id=?",
        status,
        suggested_category,
        task_doc_id,
        now_iso(),
        gap_id,
    )
    acl.write_audit(
        actor,
        "gap",
        "update",
        gap_id,
        {"status": status, "suggestedCategory": suggested_category},
    )
    return db.get("SELECT * FROM gaps WHERE id=?", gap_id)


def create_task(
    gap_id, title=None, category=None, description=None, owner_id=None, actor=None
):
    """一键转建知识补充任务：生成待补充知识单元草稿，并回填关联。"""
    gap = db.get("SELECT * FROM gaps WHERE id=?", gap_id)
    if not gap:
        err = ValueError("知识缺口不存在")
        err.code = "NOT_FOUND"
        raise err
    doc_id = uid("doc")
    now = now_iso()
    final_title = title or f"【知识补全】{gap['question'][:40]}"
    seq = int((db.get("SELECT COUNT(*) AS c FROM documents") or {}).get("c") or 0) + 1
    code = f"KU-{now[:10].replace('-', '')}-{seq:04d}"
    db.run(
        "INSERT INTO documents(id,code,title,filename,ext,size,category,source,status,enabled,chunk_count,"
        "token_count,char_count,version,description,parse_log,owner_id,created_at,updated_at) "
        "VALUES(?,?,?,NULL,NULL,0,?,'gap-task','draft',1,0,0,0,1,?,?,?,?,?)",
        doc_id,
        code,
        final_title,
        category or gap["suggested_category"] or "综合业务",
        description
        or (
            f"由知识缺口一键转建：原始提问「{gap['question']}」，累计提问 {gap['freq']} 次，"
            f"最高相似度 {gap['max_score']}。请补充对应制度/说明文档后完成上传与切片。"
        ),
        "[]",
        owner_id or (actor or {}).get("id"),
        now,
        now,
    )
    db.run(
        "UPDATE gaps SET status='tasked', task_doc_id=?, updated_at=? WHERE id=?",
        doc_id,
        now,
        gap_id,
    )
    acl.write_audit(
        actor, "gap", "create-task", gap_id, {"docId": doc_id, "title": final_title}
    )
    return {
        "gap": db.get("SELECT * FROM gaps WHERE id=?", gap_id),
        "document": db.get("SELECT * FROM documents WHERE id=?", doc_id),
    }


def demands():
    """缺口 -> 建设需求汇总（按建议分类聚合）。"""
    return db.all_rows(
        "SELECT suggested_category AS category, COUNT(*) AS items, SUM(freq) AS totalFreq, "
        "MAX(max_score) AS maxScore, MIN(created_at) AS firstSeen FROM gaps "
        "WHERE status IN ('open','tasked') GROUP BY suggested_category ORDER BY totalFreq DESC"
    )
