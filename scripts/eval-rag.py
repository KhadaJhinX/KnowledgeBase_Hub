#!/usr/bin/env python3
"""RAG 效果评测（RAGAS 风格） + Bad Case 导出 + Rerank/HyDE 开关 A/B 对比。

用法：
    python scripts/eval-rag.py                      # 跑默认评测集，当前服务配置
    python scripts/eval-rag.py --compare            # 基线(off) 与 本地精排(local) 对比
    python scripts/eval-rag.py --mode llm           # 用外部大模型当裁判（需已配置）
    python scripts/eval-rag.py --limit 8 --verbose  # 只跑前 8 条并打印每条诊断

五项指标（对齐课件第十四章）：
    Context Precision / Context Recall / Faithfulness / Answer Relevancy / Answer Correctness

前置：服务已启动（默认 http://127.0.0.1:8787），并用 admin 登录（全量权限，
保证受权限约束的知识单元也能被评测集覆盖）。
"""

import argparse
import csv
import json
import os
import sys
import time
import urllib.error
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)

from app.services import evaluator

METRICS = [
    "contextPrecision",
    "contextRecall",
    "faithfulness",
    "answerRelevancy",
    "answerCorrectness",
]
METRIC_CN = {
    "contextPrecision": "上下文精确率",
    "contextRecall": "上下文召回率",
    "faithfulness": "忠实度",
    "answerRelevancy": "回答相关性",
    "answerCorrectness": "答案正确性",
}


# ------------------------------------------------------------------ HTTP
def http(method, base, path, token=None, body=None, timeout=180):
    url = base.rstrip("/") + path
    data = (
        json.dumps(body, ensure_ascii=False).encode("utf-8")
        if body is not None
        else None
    )
    req = urllib.request.Request(url, data=data, method=method)
    req.add_header("Content-Type", "application/json")
    if token:
        req.add_header("Authorization", f"Bearer {token}")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8")
            return json.loads(raw) if raw else {}
    except urllib.error.HTTPError as e:
        detail = e.read().decode("utf-8", "ignore")
        raise RuntimeError(f"{method} {path} -> {e.code} {detail[:200]}") from None


def login(base, username, password):
    r = http(
        "POST",
        base,
        "/api/auth/login",
        body={"username": username, "password": password},
    )
    tok = (r.get("data") or r).get("token") or r.get("token")
    if not tok:
        raise RuntimeError(f"登录失败：{str(r)[:200]}")
    return tok


def ask(base, token, question):
    """非流式问答：答案由 delta 事件拼接，引用取 allowed 列表。"""
    r = http("POST", base, "/api/chat/ask", token, {"question": question})
    result = r.get("result") or {}
    answer = "".join(
        (e.get("payload") or {}).get("text", "")
        for e in (r.get("events") or [])
        if e.get("type") == "delta"
    ).strip()
    cites = (result.get("citations") or {}).get("allowed") or []
    return {"answer": answer, "citations": cites, "status": result.get("status")}


_chunk_cache = {}


def chunk_contents(base, token, document_id):
    """按文档缓存切片正文（评测需要完整证据文本，引用卡片只有 120 字摘要）。"""
    if document_id in _chunk_cache:
        return _chunk_cache[document_id]
    out = {}
    try:
        r = http(
            "GET",
            base,
            f"/api/knowledge/chunks?documentId={document_id}&pageSize=200",
            token,
        )
        for it in r.get("items") or []:
            out[it["id"]] = it.get("content") or ""
    except Exception:
        pass
    _chunk_cache[document_id] = out
    return out


def rag_params(base, token):
    return http("GET", base, "/api/config/rag-params", token)


def switch_rerank(base, token, enabled, provider="local"):
    return http(
        "PUT",
        base,
        "/api/config/rag-params",
        token,
        {"rerankEnabled": enabled, "rerankProvider": provider},
    )


def switch_kg(base, token, enabled, provider="local"):
    return http(
        "PUT",
        base,
        "/api/config/rag-params",
        token,
        {"kgEnabled": enabled, "kgProvider": provider},
    )


def rebuild_kg(base, token):
    """重建全部文档的知识图谱（开关打开后必须执行一次）。"""
    return http("POST", base, "/api/knowledge/kg/rebuild", token)


# ------------------------------------------------------------------ 评测
def run_cases(base, token, cases, mode, verbose=False):
    results = []
    for i, c in enumerate(cases, 1):
        q = c["question"]
        try:
            got = ask(base, token, q)
            ctx = []
            for cite in got["citations"]:
                body = chunk_contents(base, token, cite.get("documentId"))
                txt = body.get(cite.get("chunkId"))
                if txt:
                    ctx.append(txt)
            ev = evaluator.evaluate_case(q, got["answer"], ctx, c["ground_truth"], mode)
        except Exception as e:
            ev = {
                "scores": {k: 0 for k in METRICS},
                "overall": 0,
                "mode": "error",
                "diagnosis": f"评测调用失败：{e}",
            }
            got = {"answer": "", "citations": [], "status": "error"}
        rec = {
            "question": q,
            "category": c.get("category", ""),
            "expectDoc": c.get("expect_doc", ""),
            "answer": (got.get("answer") or "")[:300],
            "contexts": len(got["citations"]),
            "status": got.get("status"),
            **ev,
        }
        results.append(rec)
        if verbose:
            print(
                f"  [{i:>2}] {q[:34]:<36} {rec['overall']:.3f}  {rec['diagnosis'][:44]}"
            )
    return results


def summarize(results):
    return evaluator.aggregate(
        [
            {"scores": r["scores"], "overall": r["overall"], "mode": r.get("mode")}
            for r in results
        ]
    )


def bad_cases(results, threshold=0.6):
    bad = []
    for r in results:
        low = [k for k, v in r["scores"].items() if v < 0.5]
        if r["overall"] < threshold or low:
            bad.append(r)
    return bad


def print_table(title, summary):
    print(f"\n{title}")
    print("  " + "-" * 62)
    for k in METRICS:
        v = summary["average"][k]
        bar = "█" * round(v * 20)
        print(f"  {METRIC_CN[k]:<8} {k:<18} {v:.4f}  {bar}")
    print("  " + "-" * 62)
    print(
        f"  综合得分 {summary['overall']:.4f}   样本 {summary['count']}   评分模式 {summary['mode']}"
    )
    print(
        f"  最弱指标 {METRIC_CN.get(summary['weakest'], summary['weakest'])}"
        f"（优先优化这一项）"
    )


def write_report(path, summary, results, bad):
    with open(path, "w", encoding="utf-8") as f:
        json.dump(
            {
                "summary": summary,
                "badCases": bad,
                "results": [
                    {k: v for k, v in r.items() if k != "scores"}
                    | {"scores": r["scores"]}
                    for r in results
                ],
            },
            f,
            ensure_ascii=False,
            indent=2,
        )


def write_badcases(path, bad):
    with open(path, "w", encoding="utf-8", newline="") as f:
        w = csv.writer(f)
        w.writerow(["question", "overall"] + METRICS + ["diagnosis", "answer"])
        for r in bad:
            w.writerow(
                [r["question"], r["overall"]]
                + [r["scores"].get(k) for k in METRICS]
                + [r.get("diagnosis", ""), (r.get("answer") or "")[:200]]
            )


# ------------------------------------------------------------------ 主流程
def main():
    ap = argparse.ArgumentParser(description="RAG 效果评测（RAGAS 风格）")
    ap.add_argument("--base", default="http://127.0.0.1:8787")
    ap.add_argument("--user", default="admin")
    ap.add_argument("--password", default="admin123")
    ap.add_argument(
        "--set", dest="dataset", default=os.path.join(ROOT, "eval", "qa.csv")
    )
    ap.add_argument("--mode", default="auto", choices=["auto", "heuristic", "llm"])
    ap.add_argument("--limit", type=int, default=0)
    ap.add_argument("--compare", action="store_true", help="基线(off) 与 实验组 对比")
    ap.add_argument(
        "--kg", action="store_true", help="实验组同时开启知识图谱提纯（自动重建图谱）"
    )
    ap.add_argument("--verbose", action="store_true")
    ap.add_argument("--out", default=os.path.join(ROOT, "eval", "report.json"))
    ap.add_argument("--badcases", default=os.path.join(ROOT, "eval", "badcases.csv"))
    args = ap.parse_args()

    with open(args.dataset, encoding="utf-8-sig") as f:
        cases = list(csv.DictReader(f))
    if args.limit:
        cases = cases[: args.limit]

    print(f"评测集：{args.dataset}（{len(cases)} 条）  服务：{args.base}")
    token = login(args.base, args.user, args.password)

    params = rag_params(args.base, token)
    initial = params.get("rerank") or {}
    kg_init = params.get("kg") or {}
    restore = {
        "rerankEnabled": bool(initial.get("enabled")),
        "rerankProvider": initial.get("provider") or "local",
        "kgEnabled": bool(kg_init.get("enabled")),
        "kgProvider": (kg_init.get("provider") or "local"),
    }
    print(
        f"当前重排：{initial.get('provider')}（enabled={initial.get('enabled')}）"
        f"｜知识图谱：enabled={kg_init.get('enabled')}"
    )

    def setup_experiment():
        """实验组：本地精排（+ 可选知识图谱）。"""
        switch_rerank(args.base, token, True, "local")
        if args.kg:
            switch_kg(args.base, token, True, "local")
            info = rebuild_kg(args.base, token)
            print(
                f"  图谱重建：{info.get('relations')} 条事实 / {info.get('entities')} 个实体"
                f"（{info.get('documents')} 个知识单元）"
            )
        return "本地精排" + (" + 知识图谱提纯" if args.kg else "")

    try:
        if args.compare:
            switch_rerank(args.base, token, False)
            switch_kg(args.base, token, False)
            print("\n▶ 对照组：重排关闭（基线 MMR）")
            base_res = run_cases(args.base, token, cases, args.mode, args.verbose)
            base_sum = summarize(base_res)

            tag = setup_experiment()
            print(f"\n▶ 实验组：{tag}")
            exp_res = run_cases(args.base, token, cases, args.mode, args.verbose)
            exp_sum = summarize(exp_res)

            print_table("【对照组】基线（增强全部关闭）", base_sum)
            print_table(f"【实验组】{tag}", exp_sum)
            print("\n  指标对比（实验 - 对照）")
            print("  " + "-" * 62)
            up = 0
            for k in METRICS:
                d = exp_sum["average"][k] - base_sum["average"][k]
                if d > 0:
                    up += 1
                flag = "↑" if d > 0.0005 else ("↓" if d < -0.0005 else "=")
                print(
                    f"  {METRIC_CN[k]:<8} {base_sum['average'][k]:.4f} → "
                    f"{exp_sum['average'][k]:.4f}  {flag} {d:+.4f}"
                )
            print("  " + "-" * 62)
            d0 = exp_sum["overall"] - base_sum["overall"]
            print(
                f"  综合 {base_sum['overall']:.4f} → {exp_sum['overall']:.4f}  "
                f"{'↑' if d0 > 0 else '↓'} {d0:+.4f}（{up}/{len(METRICS)} 项提升）"
            )

            write_report(args.out, exp_sum, exp_res, bad_cases(exp_res))
            write_badcases(args.badcases, bad_cases(exp_res))
            print(
                f"\n报告：{args.out}\nBad Case：{args.badcases}（{len(bad_cases(exp_res))} 条）"
            )
            return 0

        if args.kg:
            setup_experiment()
        print("\n▶ 评测中")
        results = run_cases(args.base, token, cases, args.mode, args.verbose)
        summary = summarize(results)
        print_table("【评测结果】", summary)

        bad = bad_cases(results)
        if bad:
            print(f"\n  Bad Case（{len(bad)} 条，已导出）：")
            for r in bad[:8]:
                print(
                    f"    · {r['question'][:32]:<34} {r['overall']:.3f}  {r['diagnosis'][:46]}"
                )
        write_report(args.out, summary, results, bad)
        write_badcases(args.badcases, bad)
        print(f"\n报告：{args.out}\nBad Case：{args.badcases}（{len(bad)} 条）")
        return 0
    finally:
        try:
            switch_rerank(
                args.base, token, restore["rerankEnabled"], restore["rerankProvider"]
            )
            switch_kg(args.base, token, restore["kgEnabled"], restore["kgProvider"])
        except Exception:
            pass


if __name__ == "__main__":
    t0 = time.time()
    rc = main()
    print(f"\n耗时 {int(time.time() - t0)}s")
    sys.exit(rc or 0)
