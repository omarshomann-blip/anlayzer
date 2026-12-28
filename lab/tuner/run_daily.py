"""Daily isolated tuner entrypoint (`python3 -m lab.tuner.run_daily`).

- Respects `tuned_params.json.enabled` (exits cleanly 0 if disabled or corpus absent).
- Never pushes directly to `main`; writes candidate only on an isolated branch PR when all
  acceptance gates pass and notifies Telegram with inline Approve / Reject buttons.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Dict, Optional

from lab.core.storage import redact_secrets
from .build_corpus import load_corpus_jsonl, stratified_train_holdout_split
from .optimizer import run_coordinate_search

REPO_ROOT = Path(__file__).resolve().parents[2]


def _send_telegram_with_buttons(text: str, buttons: list[list[Dict[str, str]]]) -> bool:
    token = os.environ.get("TELEGRAM_BOT_TOKEN", "").strip()
    chat_id = os.environ.get("TELEGRAM_CHAT_ID", "").strip()
    if not token or not chat_id:
        return False
    payload: Dict[str, Any] = {
        "chat_id": chat_id,
        "text": redact_secrets(text)[:3800],
        "disable_web_page_preview": True,
        "reply_markup": {"inline_keyboard": buttons},
    }
    req = urllib.request.Request(
        f"https://api.telegram.org/bot{token}/sendMessage",
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            res = json.loads(resp.read().decode("utf-8", errors="replace"))
            return bool(res.get("ok"))
    except Exception:
        return False


def _create_github_pr(branch: str, title: str, body: str) -> Optional[int]:
    token = (os.environ.get("GH_PAT") or os.environ.get("GITHUB_TOKEN") or "").strip()
    repo = os.environ.get("GITHUB_REPOSITORY", "").strip()
    if not token or not repo:
        return None
    req = urllib.request.Request(
        f"https://api.github.com/repos/{repo}/pulls",
        data=json.dumps({"title": title, "head": branch, "base": "main", "body": body}).encode("utf-8"),
        headers={
            "Authorization": f"Bearer {token}",
            "Accept": "application/vnd.github+json",
            "User-Agent": "ChessLab-Tuner/7.0",
            "Content-Type": "application/json",
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            data = json.loads(resp.read().decode("utf-8", errors="replace"))
            return int(data["number"]) if data.get("number") else None
    except urllib.error.HTTPError:
        return None
    except Exception:
        return None


def main() -> int:
    tp_path = REPO_ROOT / "tuned_params.json"
    if not tp_path.is_file():
        print("tuned_params.json missing — tuner exits cleanly.")
        return 0
    base_params = json.loads(tp_path.read_text(encoding="utf-8"))
    if not base_params.get("enabled", True):
        print("tuned_params.json.enabled is false — tuner skipped safely.")
        return 0

    corpus_path = REPO_ROOT / "lab" / "tuner" / "corpus.jsonl"
    rows, unstable_count = load_corpus_jsonl(corpus_path, exclude_unstable=True)
    if len(rows) < 20:
        print(f"Insufficient stable corpus rows ({len(rows)} < 20, excluded unstable={unstable_count}) — skipping PR.")
        return 0

    train_rows, holdout_rows = stratified_train_holdout_split(rows, holdout_ratio=0.30)
    result = run_coordinate_search(train_rows, holdout_rows, base_params, rounds=3, max_step_fraction=0.10)
    print(json.dumps({
        "accepted": result["accepted"],
        "reason": result["reason"],
        "unstableExcluded": unstable_count,
        "trainBase": result["baseTrain"],
        "trainCand": result["candTrain"],
        "holdoutBase": result["baseHoldout"],
        "holdoutCand": result["candHoldout"],
    }, ensure_ascii=False, indent=2))

    if not result["accepted"]:
        return 0

    # In dry-run / CI-without-PR-mode exit cleanly after reporting
    if os.environ.get("TUNER_DRY_RUN", "0") == "1":
        return 0

    # Run 6 math checks before creating PR
    proc = subprocess.run([sys.executable, "-m", "lab.core.math_checks"], cwd=str(REPO_ROOT), check=False)
    if proc.returncode != 0:
        print("Math checks failed — aborting PR creation.", file=sys.stderr)
        return 1

    branch = f"tuner/auto-{int(time.time())}"
    subprocess.run(["git", "config", "user.name", "chesslab-tuner-bot"], cwd=str(REPO_ROOT), check=True)
    subprocess.run(["git", "config", "user.email", "actions@users.noreply.github.com"], cwd=str(REPO_ROOT), check=True)
    subprocess.run(["git", "checkout", "-b", branch], cwd=str(REPO_ROOT), check=True)
    tp_path.write_text(json.dumps(result["candidateParams"], indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    subprocess.run(["git", "add", "tuned_params.json"], cwd=str(REPO_ROOT), check=True)
    subprocess.run(["git", "commit", "-m", "chore(tuner): propose calibrated tuned_params.json"], cwd=str(REPO_ROOT), check=True)
    subprocess.run(["git", "push", "origin", branch], cwd=str(REPO_ROOT), check=True)

    delta_hold = (result["baseHoldout"]["loss"] - result["candHoldout"]["loss"]) / max(1e-9, result["baseHoldout"]["loss"]) * 100.0
    body = (
        f"Automated isolated tuner proposal (modifies `tuned_params.json` ONLY).\n\n"
        f"- Stable corpus: {len(rows)} (excluded unstable: {unstable_count})\n"
        f"- Train loss: {result['baseTrain']['loss']} -> {result['candTrain']['loss']} (QWK {result['candTrain']['qwk']})\n"
        f"- Holdout loss: {result['baseHoldout']['loss']} -> {result['candHoldout']['loss']} ({delta_hold:.2f}% better, Brier {result['candHoldout']['brier']})\n"
    )
    pr_num = _create_github_pr(branch, f"tuner: update tuned_params.json ({delta_hold:.2f}% holdout gain)", body)
    if pr_num is not None:
        _send_telegram_with_buttons(
            f"📊 مقترح مُحسِّن ChessLab v7.0 (PR #{pr_num})\n"
            f"تحسّن Holdout: {delta_hold:.2f}%\n"
            f"QWK: {result['baseHoldout']['qwk']} ← {result['candHoldout']['qwk']}\n"
            f"Brier: {result['baseHoldout']['brier']} ← {result['candHoldout']['brier']}\n"
            "الملف المتأثر الوحيد: tuned_params.json",
            [[
                {"text": f"✅ موافقة ودمج #{pr_num}", "callback_data": f"tuner_approve:{pr_num}"},
                {"text": f"❌ رفض #{pr_num}", "callback_data": f"tuner_reject:{pr_num}"},
            ]],
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
