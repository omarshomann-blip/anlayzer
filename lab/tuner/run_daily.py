"""Daily isolated tuner entrypoint (`python3 -m lab.tuner.run_daily [--dry-run]`).

- Respects `tuned_params.json.enabled`.
- Supports `--dry-run` (and `TUNER_DRY_RUN=1`): never opens a PR, never sends Telegram,
  never modifies `tuned_params.json`, and prints full 70/30 split + QWK/Brier/loss report.
- Never pushes directly to `main`; writes candidate only on an isolated branch PR when all
  acceptance gates pass and notifies Telegram with inline Approve / Reject buttons.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request
from collections import Counter
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence

from lab.core.storage import get_lab_version, get_version_label, redact_secrets
from .build_corpus import load_corpus_jsonl, stratified_train_holdout_split
from .optimizer import run_coordinate_search

REPO_ROOT = Path(__file__).resolve().parents[2]
MIN_LABELED_ROWS = 20


def _clean_secret(val: str) -> str:
    v = re.sub(r"[\u200b-\u200f\u202a-\u202e\ufeff]", "", val or "")
    return v.strip().strip('"').strip("'")


def _send_telegram_text(text: str, buttons: Optional[list[list[Dict[str, str]]]] = None) -> bool:
    token = _clean_secret(os.environ.get("TELEGRAM_BOT_TOKEN", ""))
    chat_id = _clean_secret(os.environ.get("TELEGRAM_CHAT_ID", ""))
    if not token or not chat_id:
        print(f"TELEGRAM_SKIPPED token_present={bool(token)} chat_id_present={bool(chat_id)}")
        return False
    payload: Dict[str, Any] = {
        "chat_id": chat_id,
        "text": redact_secrets(text)[:3800],
        "disable_web_page_preview": True,
    }
    if buttons:
        payload["reply_markup"] = {"inline_keyboard": buttons}
    req = urllib.request.Request(
        f"https://api.telegram.org/bot{token}/sendMessage",
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            res = json.loads(raw) if raw else {}
            ok = bool(res.get("ok"))
            print(f"TELEGRAM_HTTP={resp.status} ok={str(ok).lower()}")
            return ok
    except urllib.error.HTTPError as exc:
        print(f"TELEGRAM_HTTP={exc.code} ok=false")
        return False
    except Exception as exc:
        print(f"TELEGRAM_ERROR={type(exc).__name__} ok=false")
        return False


def _send_telegram_with_buttons(text: str, buttons: list[list[Dict[str, str]]]) -> bool:
    return _send_telegram_text(text, buttons=buttons)


def _create_github_pr(branch: str, title: str, body: str) -> tuple[Optional[int], str]:
    token = (os.environ.get("GH_PAT") or os.environ.get("GITHUB_TOKEN") or "").strip()
    repo = os.environ.get("GITHUB_REPOSITORY", "").strip()
    if not token or not repo:
        return None, "missing GITHUB_TOKEN/GH_PAT or GITHUB_REPOSITORY"
    req = urllib.request.Request(
        f"https://api.github.com/repos/{repo}/pulls",
        data=json.dumps({"title": title, "head": branch, "base": "main", "body": body}).encode("utf-8"),
        headers={
            "Authorization": f"Bearer {token}",
            "Accept": "application/vnd.github+json",
            "User-Agent": f"ChessLab-Tuner/{get_lab_version()[0]}",
            "Content-Type": "application/json",
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            data = json.loads(resp.read().decode("utf-8", errors="replace"))
            num = int(data["number"]) if data.get("number") else None
            return (num, "ok") if num is not None else (None, "missing PR number in GitHub response")
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", errors="replace")[:260]
        return None, f"HTTP {exc.code}: {redact_secrets(detail)}"
    except Exception as exc:
        return None, f"{type(exc).__name__}: {redact_secrets(str(exc))[:220]}"


def _run_acceptance_gates() -> tuple[bool, str]:
    """Run all 3 mandatory acceptance gates before opening any tuned_params.json PR."""
    env = dict(os.environ)
    env.setdefault("PYTHONUNBUFFERED", "1")
    gates = [
        ("math_checks", [sys.executable, "-m", "lab.core.math_checks"], env),
        ("golden_test.py", [sys.executable, "scripts/golden_test.py"], env),
    ]
    bench_env = dict(env)
    bench_env["BENCHMARK_MODE"] = "1"
    bench_env["NO_CLOUD_EVAL"] = "1"
    bench_env["NO_TABLEBASE"] = "1"
    bench_env.setdefault("BENCHMARK_SINGLE_GAME", "scholars_mate_trap")
    gates.append(("benchmark_runner.py", [sys.executable, "scripts/benchmark_runner.py"], bench_env))

    for label, cmd, gate_env in gates:
        proc = subprocess.run(
            cmd,
            cwd=str(REPO_ROOT),
            env=gate_env,
            capture_output=True,
            text=True,
            check=False,
        )
        if proc.returncode != 0:
            tail = (proc.stderr or proc.stdout or "").strip()[-400:]
            return False, f"{label} (exit={proc.returncode}): {redact_secrets(tail)}"
    return True, "ok"


def _is_labeled_row(row: Dict[str, Any]) -> bool:
    lbl = str(row.get("label") or row.get("oracleLabel") or "").strip().lower()
    wl = row.get("winLossPct")
    if wl is None:
        wl = row.get("winLoss")
    return bool(lbl) and (wl is not None)


def _run_daily_inner(dry_run: bool = False, corpus_override: Optional[Path] = None) -> int:
    tp_path = REPO_ROOT / "tuned_params.json"
    if not tp_path.is_file():
        msg = "ℹ️ المُحسِّن اليومي (auto-tuner.yml): ملف tuned_params.json غير موجود — تم الإنهاء بدون فتح PR."
        print(msg)
        if not dry_run:
            _send_telegram_text(msg)
        return 0
    base_params = json.loads(tp_path.read_text(encoding="utf-8"))
    if not base_params.get("enabled", True):
        msg = "ℹ️ المُحسِّن اليومي (auto-tuner.yml): الميزة معطّلة (tuned_params.json.enabled=false) — تم التخطي بأمان."
        print(msg)
        if not dry_run:
            _send_telegram_text(msg)
        return 0

    corpus_path = corpus_override or (REPO_ROOT / "lab" / "tuner" / "corpus.jsonl")
    from .v9_dataset import (
        LEGACY_CORPUS_STATUS,
        classify_legacy_corpus_file,
        is_forbidden_path,
        validate_v9_dataset,
    )

    path_blocked, path_reason = is_forbidden_path(corpus_path)
    if path_blocked:
        report = {
            "mode": "dry_run" if dry_run else "live",
            "accepted": False,
            "reason": f"forbidden_corpus_path:{path_reason}",
            "corpusPath": str(corpus_path),
            "prBlocked": True,
        }
        print(json.dumps(report, ensure_ascii=False, indent=2))
        return 0 if dry_run else 1

    corpus_exists = corpus_path.is_file()
    rows, unstable_count = load_corpus_jsonl(corpus_path, exclude_unstable=True)
    v9_validation = validate_v9_dataset(rows, min_valid_rows=MIN_LABELED_ROWS) if rows else {
        "accepted": False,
        "leakageDetected": False,
        "totalRecords": 0,
        "validRecords": 0,
        "rejectedRecords": 0,
        "errorCounts": {"corpus_empty_or_missing": 1},
    }
    if not v9_validation.get("accepted"):
        legacy_info = classify_legacy_corpus_file(corpus_path) if corpus_exists else {"status": LEGACY_CORPUS_STATUS, "exists": False}
        report = {
            "mode": "dry_run" if dry_run else "live",
            "accepted": False,
            "reason": "v9_corpus_validation_failed",
            "legacyStatus": legacy_info.get("status", LEGACY_CORPUS_STATUS),
            "corpusPath": str(corpus_path),
            "stableRows": len(rows),
            "unstableExcluded": unstable_count,
            "v9Validation": v9_validation,
            "prBlocked": True,
            "metricsBefore": None,
            "metricsAfter": None,
        }
        print(json.dumps(report, ensure_ascii=False, indent=2))
        if not dry_run:
            _send_telegram_text(
                "ℹ️ المُحسِّن (auto-tuner.yml): تم إيقاف التشغيل وحظر فتح PR.\n"
                f"السبب: فشل التحقق من مجموعة البيانات وفق معيار ChessLab V9 "
                f"(valid={v9_validation.get('validRecords', 0)}, rejected={v9_validation.get('rejectedRecords', 0)}, "
                f"leakage={v9_validation.get('leakageDetected', False)})."
            )
        return 0 if dry_run else 1

    train_rows, holdout_rows = stratified_train_holdout_split(rows, holdout_ratio=0.30) if rows else ([], [])
    labeled_rows: List[Dict[str, Any]] = [r for r in rows if _is_labeled_row(r)]
    labeled_train, labeled_holdout = stratified_train_holdout_split(labeled_rows, holdout_ratio=0.30) if labeled_rows else ([], [])
    band_counts = dict(sorted(Counter(str(r.get("band") or "unknown") for r in rows).items()))

    if len(labeled_rows) < MIN_LABELED_ROWS:
        reason = "insufficient_stockfish_labeled_rows"
        report = {
            "mode": "dry_run" if dry_run else "live",
            "accepted": False,
            "reason": reason,
            "corpusPath": str(corpus_path),
            "stableRows": len(rows),
            "unstableExcluded": unstable_count,
            "labeledRows": len(labeled_rows),
            "trainCount": len(train_rows),
            "holdoutCount": len(holdout_rows),
            "bands": band_counts,
            "prBlocked": True,
            "metricsBefore": None,
            "metricsAfter": None,
        }
        print(json.dumps(report, ensure_ascii=False, indent=2))
        return 0 if dry_run else 1

    result = run_coordinate_search(labeled_train, labeled_holdout, base_params, rounds=3, max_step_fraction=0.10)
    summary = {
        "mode": "dry_run" if dry_run else "live",
        "accepted": result["accepted"],
        "reason": result["reason"],
        "stableRows": len(rows),
        "labeledRows": len(labeled_rows),
        "unstableExcluded": unstable_count,
        "trainCount": len(labeled_train),
        "holdoutCount": len(labeled_holdout),
        "bands": band_counts,
        "trainBase": result["baseTrain"],
        "trainCand": result["candTrain"],
        "holdoutBase": result["baseHoldout"],
        "holdoutCand": result["candHoldout"],
    }
    print(json.dumps(summary, ensure_ascii=False, indent=2))

    if dry_run:
        print(
            f"DRY_RUN_SUMMARY accepted={result['accepted']} reason={result['reason']} "
            f"train={len(labeled_train)} holdout={len(labeled_holdout)} "
            f"holdoutLoss={result['baseHoldout']['loss']}->{result['candHoldout']['loss']} "
            f"QWK={result['baseHoldout']['qwk']}->{result['candHoldout']['qwk']} "
            f"Brier={result['baseHoldout']['brier']}->{result['candHoldout']['brier']}"
        )
        return 0

    if not result["accepted"]:
        msg = (
            f"ℹ️ المُحسِّن اليومي (auto-tuner.yml): لا يوجد تحسّن يستحق فتح PR.\n"
            f"السبب الحرفي: {result['reason']}\n"
            f"العينات المقيّمة: {len(labeled_rows)} (تدريب {len(labeled_train)} / محجوب {len(labeled_holdout)} / غير مستقر {unstable_count})\n"
            f"Holdout loss: {result['baseHoldout']['loss']} ← {result['candHoldout']['loss']} | "
            f"QWK: {result['baseHoldout']['qwk']} ← {result['candHoldout']['qwk']} | "
            f"Brier: {result['baseHoldout']['brier']} ← {result['candHoldout']['brier']}"
        )
        _send_telegram_text(msg)
        return 0

    delta_hold = (result["baseHoldout"]["loss"] - result["candHoldout"]["loss"]) / max(1e-9, result["baseHoldout"]["loss"]) * 100.0
    gates_ok, gate_detail = _run_acceptance_gates()
    if not gates_ok:
        err_msg = f"⛔ المُحسِّن اليومي (auto-tuner.yml): فشلت بوابة القبول — تم إلغاء فتح PR.\nالسبب الحرفي: {gate_detail}"
        print(err_msg, file=sys.stderr)
        _send_telegram_text(err_msg)
        return 1

    branch = f"tuner/auto-{int(time.time())}"
    subprocess.run(["git", "config", "user.name", "chesslab-tuner-bot"], cwd=str(REPO_ROOT), check=True)
    subprocess.run(["git", "config", "user.email", "actions@users.noreply.github.com"], cwd=str(REPO_ROOT), check=True)
    subprocess.run(["git", "checkout", "-b", branch], cwd=str(REPO_ROOT), check=True)
    tp_path.write_text(json.dumps(result["candidateParams"], indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    subprocess.run(["git", "add", "tuned_params.json"], cwd=str(REPO_ROOT), check=True)
    subprocess.run(["git", "commit", "-m", "chore(tuner): propose calibrated tuned_params.json"], cwd=str(REPO_ROOT), check=True)
    subprocess.run(["git", "push", "origin", branch], cwd=str(REPO_ROOT), check=True)

    body = (
        f"Automated isolated tuner proposal (modifies `tuned_params.json` ONLY).\n\n"
        f"- Stable corpus: {len(rows)} (labeled: {len(labeled_rows)}, excluded unstable: {unstable_count})\n"
        f"- Train/Holdout split: {len(labeled_train)} / {len(labeled_holdout)}\n"
        f"- Train loss: {result['baseTrain']['loss']} -> {result['candTrain']['loss']} (QWK {result['candTrain']['qwk']})\n"
        f"- Holdout loss: {result['baseHoldout']['loss']} -> {result['candHoldout']['loss']} ({delta_hold:.2f}% better, Brier {result['candHoldout']['brier']})\n"
        f"- Gates passed: math_checks, golden_test.py, benchmark_runner.py\n"
    )
    pr_num, pr_err = _create_github_pr(branch, f"tuner: update tuned_params.json ({delta_hold:.2f}% holdout gain)", body)
    if pr_num is None:
        fail_msg = (
            f"⛔ المُحسِّن اليومي (auto-tuner.yml): تم دفع الفرع `{branch}` لكن تعذر فتح PR.\n"
            f"السبب الحرفي: {pr_err}\n"
            "تأكد من صلاحيات workflow: contents: write و pull-requests: write."
        )
        print(fail_msg, file=sys.stderr)
        _send_telegram_text(fail_msg)
        return 1

    _send_telegram_with_buttons(
        f"📊 مقترح مُحسِّن ChessLab {get_version_label()} (PR #{pr_num})\n"
        f"تحسّن Holdout: {delta_hold:.2f}%\n"
        f"QWK: {result['baseHoldout']['qwk']} ← {result['candHoldout']['qwk']}\n"
        f"Brier: {result['baseHoldout']['brier']} ← {result['candHoldout']['brier']}\n"
        f"البوابات: math_checks ✅ | golden_test ✅ | benchmark_runner ✅\n"
        "الملف المتأثر الوحيد: tuned_params.json\n"
        "(سيظهر زر التراجع فور الدمج.)",
        [[
            {"text": f"✅ موافقة ودمج #{pr_num}", "callback_data": f"tuner_approve:{pr_num}"},
            {"text": f"❌ رفض وإغلاق #{pr_num}", "callback_data": f"tuner_reject:{pr_num}"},
        ]],
    )
    return 0


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = argparse.ArgumentParser(description=f"ChessLab {get_version_label()} daily isolated mathematical tuner.")
    parser.add_argument("--dry-run", action="store_true", help="Evaluate only: no PR, no Telegram, no tuned_params.json writes.")
    parser.add_argument("--corpus", default="", help="Optional path to corpus.jsonl override.")
    args = parser.parse_args(argv)

    dry_run = bool(args.dry_run) or (os.environ.get("TUNER_DRY_RUN", "0").strip() == "1")
    corpus_override = Path(args.corpus) if args.corpus.strip() else None
    try:
        return _run_daily_inner(dry_run=dry_run, corpus_override=corpus_override)
    except Exception as exc:
        safe = redact_secrets(f"{type(exc).__name__}: {exc}")[:500]
        err_msg = f"⛔ المُحسِّن اليومي (auto-tuner.yml): خطأ غير متوقع — لم يُفتح PR.\nالسبب الحرفي: {safe}"
        print(err_msg, file=sys.stderr)
        if not dry_run:
            _send_telegram_text(err_msg)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
