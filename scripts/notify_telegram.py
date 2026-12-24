#!/usr/bin/env python3
"""
Minimal stdlib-only Telegram alert sender for benchmark safety guards.

Reads SECRET and TELEPHONE strictly from os.environ.
- Never prints, logs, or includes credentials in error output.
- Silently exits 0 when credentials are missing.
- Sends one concise summary message on canary failure, -11 crash,
  TimingReconcileOK=false, or benchmark completion.

Env vars (os.environ only):
  SECRET               Telegram bot token (optional secret)
  TELEPHONE            Target Telegram chat ID (optional secret)
  NOTIFY_EVENT         e.g. completed | canary_failed | engine_crash | timing_mismatch | anchor_mismatch
  NOTIFY_DIGEST_PATH   Optional path to digest.json for structured metrics
  NOTIFY_MESSAGE       Optional short extra context line
"""
from __future__ import annotations

import json
import os
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Dict, Optional


def _load_digest(path_str: str) -> Optional[Dict[str, Any]]:
    if not path_str:
        return None
    p = Path(path_str)
    if not p.is_file():
        return None
    try:
        data = json.loads(p.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else None
    except Exception:
        return None


def _format_duration_sec(ms: Any) -> str:
    if not isinstance(ms, (int, float)):
        return "-"
    sec = max(0, int(round(ms / 1000.0)))
    m, s = divmod(sec, 60)
    return f"{m}m{s:02d}s" if m else f"{s}s"


def build_alert_text(
    event: str,
    digest: Optional[Dict[str, Any]] = None,
    extra_message: str = "",
) -> str:
    evt = (event or "completed").strip()
    if not digest:
        msg = f"[ChessLab] event={evt}"
        if extra_message.strip():
            msg += f" | {extra_message.strip()[:280]}"
        return msg

    status = str(digest.get("overallStatus") or "UNKNOWN")
    comp = digest.get("completedGames", 0)
    exp = digest.get("expectedGames", 0)
    p24 = digest.get("pass24Count", 0)
    timing_ok = digest.get("timingReconcileOk")
    dur = _format_duration_sec(digest.get("totalDurationMs"))
    errs = digest.get("errorsBySignature") or {}
    anom_total = sum(int(v.get("count") or 0) for v in errs.values() if isinstance(v, dict))
    rev = digest.get("scriptRev", "-")
    mode = digest.get("suiteMode", "-")
    text = (
        f"[ChessLab rev{rev}] {evt} | {status} | mode={mode} | "
        f"games={comp}/{exp} | 24/24={p24} | anomalies={anom_total} | "
        f"timingOK={timing_ok} | dur={dur}"
    )
    if extra_message.strip():
        text += f"\n{extra_message.strip()[:220]}"
    return text[:3900]


def send_telegram_alert() -> int:
    token = os.environ.get("SECRET", "").strip()
    chat_id = os.environ.get("TELEPHONE", "").strip()
    if not token or not chat_id:
        return 0

    event = os.environ.get("NOTIFY_EVENT", "completed").strip()
    digest_path = os.environ.get("NOTIFY_DIGEST_PATH", "").strip()
    extra_msg = os.environ.get("NOTIFY_MESSAGE", "").strip()
    digest = _load_digest(digest_path)
    text = build_alert_text(event=event, digest=digest, extra_message=extra_msg)

    url = f"https://api.telegram.org/bot{token}/sendMessage"
    payload = urllib.parse.urlencode({"chat_id": chat_id, "text": text}).encode("utf-8")
    req = urllib.request.Request(url, data=payload, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=12) as resp:
            _ = resp.status
    except (urllib.error.URLError, urllib.error.HTTPError, OSError):
        # Intentionally suppress exception text so bot token URL is never leaked.
        print("WARN: Telegram notification delivery failed.")
    return 0


def main() -> int:
    return send_telegram_alert()


if __name__ == "__main__":
    raise SystemExit(main())
