#!/usr/bin/env python3
"""
Lightweight status manifest builder for Android mobile dashboard (ChessLab v5.0, scriptRev = 510).
Writes lab/state/status_manifest.json so the phone reads all 5 phase statuses in a single small GET.
"""
from __future__ import annotations

import json
import os
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional

REPO_ROOT = Path(__file__).resolve().parents[2]
STATE_DIR = REPO_ROOT / "lab" / "state"
STATUS_FILE = STATE_DIR / "status_manifest.json"
QUEUE_FILE = REPO_ROOT / "lab" / "data" / "queue" / "pending_games.json"
HOLDOUT_FILE = REPO_ROOT / "lab" / "data" / "holdout" / "holdout_games.json"
CONFIG_FILE = REPO_ROOT / "lab" / "config" / "lab_config.json"


def _load_json(path: Path) -> Optional[Dict[str, Any]]:
    if not path.is_file():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else None
    except Exception:
        return None


def _read_anchor_sha() -> str:
    p = REPO_ROOT / "lab" / "data" / "anchor83.sha256"
    if not p.is_file():
        return ""
    return p.read_text(encoding="utf-8").strip().split()[0]


def _read_learning_count() -> int:
    p = STATE_DIR / "learning_log.jsonl"
    if not p.is_file():
        return 0
    return sum(1 for ln in p.read_text(encoding="utf-8").splitlines() if ln.strip())


def build_status_manifest(extra_note: str = "") -> Dict[str, Any]:
    cfg = _load_json(CONFIG_FILE) or {}
    digest = _load_json(STATE_DIR / "latest_digest.json")
    cvc = _load_json(STATE_DIR / "latest_cvc.json")
    hyp = _load_json(STATE_DIR / "hypothesis.json")
    queue = _load_json(QUEUE_FILE) or {}
    lock = _load_json(STATE_DIR / "lock_state.json") or {}
    remote = _load_json(STATE_DIR / "remote_control.json") or {}
    ledger = _load_json(STATE_DIR / "api_quota_ledger.json") or {}
    anchor_sha = _read_anchor_sha()
    auto_enabled = os.environ.get("AUTO_LOOP_ENABLED", "false").strip().lower() == "true"
    paused = bool(remote.get("paused"))

    phases: List[Dict[str, Any]] = [
        {
            "phase": 1,
            "title": "السلامة والتليجرام والمرجع",
            "status": "ready" if anchor_sha else "warn",
            "summary": f"Anchor 83 موثّق ({anchor_sha[:10]}…)" if anchor_sha else "بانتظار بصمة Anchor 83",
        },
        {
            "phase": 2,
            "title": "holdout الأعمى والقضاة",
            "status": "ready" if HOLDOUT_FILE.is_file() else "warn",
            "summary": "معزول برمجياً مع 24 فحصاً و3 قضاة",
        },
        {
            "phase": 3,
            "title": "مصنع المباريات المجدول",
            "status": "ready",
            "summary": f"حجم الطابور: {int(queue.get('count') or 0)} مباراة",
        },
        {
            "phase": 4,
            "title": "المراقب الذكي وسجل التعلم",
            "status": "ready" if hyp else "idle",
            "summary": f"قيود سجل التعلم: {_read_learning_count()}",
        },
        {
            "phase": 5,
            "title": "البطل ضد المنافس",
            "status": "active" if (auto_enabled and not lock.get("emergencyStop")) else "paused",
            "summary": str((cvc or {}).get("decision") or ("جاهز وموقوف مؤقتاً" if not auto_enabled else "قيد الانتظار")),
        },
    ]

    manifest: Dict[str, Any] = {
        "schemaVersion": "5.0",
        "scriptRev": 510,
        "updatedUtc": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "anchorSha256": anchor_sha,
        "approvedSuiteModes": cfg.get("approvedSuiteModes") or [],
        "autoLoopEnabled": auto_enabled,
        "paused": paused,
        "emergencyStop": bool(lock.get("emergencyStop")),
        "queueCount": int(queue.get("count") or 0),
        "learningLogCount": _read_learning_count(),
        "latestDigestStatus": (digest or {}).get("overallStatus") if digest else None,
        "latestCvcDecision": (cvc or {}).get("decision") if cvc else None,
        "latestCvcRound": (cvc or {}).get("round") if cvc else 0,
        "quotaSummary": {
            k: str(((ledger.get("providerSummary") or {}).get(k) or {}).get("status") or "unknown")
            for k in ("gemini", "groq", "openrouter")
        },
        "note": extra_note or ("موقوف مؤقتاً من تليجرام (/pause)" if paused else "جاهز للتشغيل من الهاتف"),
        "phases": phases,
    }
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    STATUS_FILE.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return manifest


def main() -> int:
    m = build_status_manifest(os.environ.get("MANIFEST_NOTE", "").strip())
    print(f"MANIFEST_DONE: rev={m['scriptRev']} phases={len(m['phases'])} queue={m['queueCount']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
