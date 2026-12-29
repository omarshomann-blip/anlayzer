"""Thin GitHub Actions runner (`python3 -m lab.core.check_keys`) for live API key verification.

ChessLab v6.0 (rev 600):
- Reuses the exact shared client (`lab/core/ai_reviewer.py`) used by `chesslab-loop.yml`.
- Never reads or modifies any `lab/state/*` file and never unlocks `PAUSED_MANUAL` / `WAITING_FOR_UPDATE`.
- Always delivers a secret-redacted Arabic report to Telegram via `try/finally`.
"""

from __future__ import annotations

import json
import os
import sys
import urllib.error
import urllib.request
from typing import Any, Dict

from .ai_reviewer import check_all_ai_keys, format_key_check_report_ar
from .storage import load_config, redact_secrets, send_telegram_text, get_version_label


def fetch_github_quota() -> Dict[str, Any]:
    token = (os.environ.get("GH_PAT") or os.environ.get("GITHUB_TOKEN") or "").strip()
    if not token:
        return {"configured": False, "httpStatus": None, "remaining": None, "limit": None}
    req = urllib.request.Request(
        "https://api.github.com/rate_limit",
        headers={
            "Authorization": f"Bearer {token}",
            "Accept": "application/vnd.github+json",
            "User-Agent": "ChessLab/6.0",
        },
        method="GET",
    )
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            data = json.loads(resp.read().decode("utf-8", errors="replace"))
            core = (data.get("resources") or {}).get("core") or {}
            return {
                "configured": True,
                "httpStatus": resp.status,
                "remaining": core.get("remaining"),
                "limit": core.get("limit"),
            }
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8", errors="replace") if exc.fp else ""
        return {
            "configured": True,
            "httpStatus": exc.code,
            "errorSnippet": redact_secrets(body)[:120],
        }
    except Exception as exc:
        return {
            "configured": True,
            "httpStatus": 0,
            "errorSnippet": redact_secrets(str(exc))[:120],
        }


def main() -> int:
    report_text = ""
    exit_code = 0
    try:
        config = load_config()
        result = check_all_ai_keys(config, timeout_sec=12)
        gh_quota = fetch_github_quota()
        report_text = format_key_check_report_ar(result, github_quota=gh_quota)
    except Exception as exc:
        err_safe = redact_secrets(f"{type(exc).__name__}: {exc}")[:600]
        report_text = (
            f"فحص المفاتيح الفعلي — GitHub Actions (ChessLab {get_version_label()})\n"
            f"❌ حدث خطأ تقني غير متوقع أثناء الفحص:\n{err_safe}"
        )
        exit_code = 1
    finally:
        safe_msg = redact_secrets(report_text)[:3800]
        print(safe_msg)
        tg_ok, tg_detail = send_telegram_text(safe_msg)
        print(f"Telegram delivery: ok={tg_ok} detail={redact_secrets(tg_detail)[:120]}")
        if not tg_ok:
            exit_code = 1
    return exit_code


if __name__ == "__main__":
    raise SystemExit(main())
