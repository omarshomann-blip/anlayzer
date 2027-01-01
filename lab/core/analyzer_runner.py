"""Runs the REAL chess analyzer (`scripts/analyze_pgn.py`) in an isolated temp directory.

ChessLab — Captures crashes, timeouts, NaN/Infinity, and missing fields as blocker defects.
Zero fake outputs, zero leftover `results/` directories.
"""

from __future__ import annotations

import json
import math
import os
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from .storage import REPO_ROOT, redact_secrets


def _find_nan_paths(obj: Any, path: str = "$", out: Optional[List[str]] = None) -> List[str]:
    if out is None:
        out = []
    if len(out) >= 12:
        return out
    if isinstance(obj, float) and (math.isnan(obj) or math.isinf(obj)):
        out.append(f"{path}={obj}")
    elif isinstance(obj, dict):
        for k, v in obj.items():
            _find_nan_paths(v, f"{path}.{k}", out)
    elif isinstance(obj, list):
        for i, v in enumerate(obj):
            _find_nan_paths(v, f"{path}[{i}]", out)
    return out


def validate_analyzer_payload(payload: Any, game_id: str) -> List[Dict[str, Any]]:
    """Validate structural integrity of the real analyzer output JSON."""
    defects: List[Dict[str, Any]] = []
    if not isinstance(payload, dict):
        defects.append({
            "fingerprint": "analyzer_output_not_object",
            "severity": "blocker",
            "category": "analyzer_schema",
            "affectedFiles": ["scripts/analyze_pgn.py"],
            "evidence": {"gameId": game_id, "field": "root", "actual": type(payload).__name__, "expected": "dict"},
            "rootCauseHypothesis": "المحلل أعاد JSON غير مطابق للكائن الجذري المتوقع.",
        })
        return defects

    nan_paths = _find_nan_paths(payload)
    if nan_paths:
        defects.append({
            "fingerprint": "analyzer_nan_or_infinity",
            "severity": "blocker",
            "category": "numeric_integrity",
            "affectedFiles": ["scripts/analyze_pgn.py"],
            "evidence": {"gameId": game_id, "field": "numeric", "actual": nan_paths[:5], "expected": "finite numbers"},
            "rootCauseHypothesis": "ظهور قيم NaN أو Infinity داخل مخرجات المحلل.",
        })

    report = payload.get("report")
    if not isinstance(report, dict):
        defects.append({
            "fingerprint": "analyzer_missing_report_object",
            "severity": "blocker",
            "category": "analyzer_schema",
            "affectedFiles": ["scripts/analyze_pgn.py"],
            "evidence": {"gameId": game_id, "field": "report", "actual": None, "expected": "dict with moves"},
            "rootCauseHypothesis": "مخرجات المحلل تفتقد الكائن report.",
        })
        return defects

    moves = report.get("moves")
    if not isinstance(moves, list):
        defects.append({
            "fingerprint": "analyzer_missing_moves_list",
            "severity": "blocker",
            "category": "analyzer_schema",
            "affectedFiles": ["scripts/analyze_pgn.py"],
            "evidence": {"gameId": game_id, "field": "report.moves", "actual": type(moves).__name__, "expected": "list"},
            "rootCauseHypothesis": "مخرجات المحلل تفتقد قائمة النقلات report.moves.",
        })
        return defects

    for idx, mv in enumerate(moves):
        if not isinstance(mv, dict):
            defects.append({
                "fingerprint": "analyzer_move_not_object",
                "severity": "blocker",
                "category": "analyzer_schema",
                "affectedFiles": ["scripts/analyze_pgn.py"],
                "evidence": {"gameId": game_id, "ply": idx + 1, "actual": type(mv).__name__, "expected": "dict"},
                "rootCauseHypothesis": "أحد عناصر report.moves ليس كائناً صالحاً.",
            })
            break
        missing = [f for f in ("ply", "san", "classification") if mv.get(f) is None]
        if missing:
            defects.append({
                "fingerprint": f"analyzer_move_missing_fields:{','.join(sorted(missing))}",
                "severity": "blocker",
                "category": "analyzer_schema",
                "affectedFiles": ["scripts/analyze_pgn.py"],
                "evidence": {
                    "gameId": game_id,
                    "ply": mv.get("ply", idx + 1),
                    "fen": mv.get("fenBefore") or mv.get("fen"),
                    "field": ",".join(missing),
                    "actual": None,
                    "expected": "non-null values",
                },
                "rootCauseHypothesis": f"حقول أساسية مفقودة في نقلة التقرير: {', '.join(missing)}.",
            })
            break

    return defects


def normalize_analyzer_output(payload: Dict[str, Any], duration_sec: float) -> Dict[str, Any]:
    """Extract a clean, uniform summary view from `scripts/analyze_pgn.py` JSON."""
    report = payload.get("report") or {}
    moves = report.get("moves") or []
    summary = report.get("summary") or {}
    pro = report.get("proMetrics") or {}
    white_sum = summary.get("white") or {}
    black_sum = summary.get("black") or {}

    return {
        "schemaVersion": payload.get("schemaVersion"),
        "scriptRev": payload.get("scriptRev"),
        "engineName": (payload.get("engineMeta") or {}).get("engineName"),
        "durationSec": round(duration_sec, 2),
        "plies": len(moves),
        "result": report.get("result") or (report.get("headers") or {}).get("Result"),
        "winner": report.get("winner"),
        "whiteAccuracy": white_sum.get("accuracy"),
        "blackAccuracy": black_sum.get("accuracy"),
        "whiteCaps": (pro.get("white") or {}).get("caps") if isinstance(pro.get("white"), dict) else None,
        "blackCaps": (pro.get("black") or {}).get("caps") if isinstance(pro.get("black"), dict) else None,
        "whiteAcpl": white_sum.get("acpl"),
        "blackAcpl": black_sum.get("acpl"),
        "moves": moves,
        "rawSummary": {
            "white": white_sum,
            "black": black_sum,
            "classificationCounts": report.get("classificationCounts"),
            "coachingBySide": report.get("coachingBySide"),
        },
        "positions": payload.get("positions") or [],
    }


def run_real_analyzer(
    pgn_text: str,
    game_id: str,
    config: Dict[str, Any],
    repo_root: Optional[Path] = None,
) -> Tuple[Optional[Dict[str, Any]], List[Dict[str, Any]], float]:
    """Execute `scripts/analyze_pgn.py` cleanly via os.environ inside an isolated temp dir.

    Returns: (normalized_result_or_none, blocker_defects, duration_sec)
    """
    root = repo_root or REPO_ROOT
    entrypoint_rel = str(config.get("analyzerEntrypoint") or "scripts/analyze_pgn.py")
    entrypoint = root / entrypoint_rel
    timeout_sec = int((config.get("runner") or {}).get("analyzerTimeoutSec") or 180)
    depth = int(config.get("analyzerDepth") or 16)

    if not entrypoint.is_file():
        return None, [{
            "fingerprint": "analyzer_entrypoint_missing",
            "severity": "blocker",
            "category": "analyzer_missing",
            "affectedFiles": [entrypoint_rel],
            "evidence": {"gameId": game_id, "field": "entrypoint", "actual": "missing", "expected": entrypoint_rel},
            "rootCauseHypothesis": f"ملف المحلل الحقيقي غير موجود في المسار المتوقع: {entrypoint_rel}.",
        }], 0.0

    job_id = f"v6_{game_id}_{int(time.time())}"
    safe_job_id = "".join(ch if ch.isalnum() or ch in "_-" else "_" for ch in job_id)[:64]

    env = os.environ.copy()
    env["JOB_ID"] = safe_job_id
    env["PGN_INPUT"] = pgn_text
    env["DEPTH"] = str(depth)
    env["BENCHMARK_MODE"] = "1"
    env["NO_CLOUD_EVAL"] = "1"
    env["NO_TABLEBASE"] = "1"
    env["PYTHONUNBUFFERED"] = "1"

    started = time.monotonic()
    with tempfile.TemporaryDirectory(prefix="chesslab_analyzer_") as tmp_dir:
        # Symlink review_config.json so analyzer reads the real config without polluting repo
        tmp_path = Path(tmp_dir)
        cfg_src = root / "scripts" / "review_config.json"
        if cfg_src.is_file():
            scripts_dir = tmp_path / "scripts"
            scripts_dir.mkdir(parents=True, exist_ok=True)
            (scripts_dir / "review_config.json").write_bytes(cfg_src.read_bytes())

        try:
            proc = subprocess.run(
                [sys.executable, str(entrypoint)],
                cwd=tmp_dir,
                env=env,
                capture_output=True,
                text=True,
                timeout=timeout_sec,
                check=False,
            )
        except subprocess.TimeoutExpired:
            dur = time.monotonic() - started
            return None, [{
                "fingerprint": "analyzer_timeout",
                "severity": "blocker",
                "category": "analyzer_crash",
                "affectedFiles": [entrypoint_rel],
                "evidence": {
                    "gameId": game_id,
                    "field": "durationSec",
                    "actual": round(dur, 2),
                    "expected": f"<= {timeout_sec}",
                    "error": f"Timeout after {timeout_sec}s",
                },
                "rootCauseHypothesis": "المحلل تجاوز المهلة الزمنية المحددة لتحليل المباراة.",
            }], dur
        except Exception as exc:
            dur = time.monotonic() - started
            return None, [{
                "fingerprint": "analyzer_spawn_error",
                "severity": "blocker",
                "category": "analyzer_crash",
                "affectedFiles": [entrypoint_rel],
                "evidence": {
                    "gameId": game_id,
                    "error": redact_secrets(str(exc))[:300],
                },
                "rootCauseHypothesis": "فشل تشغيل عملية المحلل الحقيقي.",
            }], dur

        dur = time.monotonic() - started
        out_file = tmp_path / "results" / f"{safe_job_id}.json"
        if proc.returncode != 0:
            err_tail = redact_secrets((proc.stderr or proc.stdout or "").strip())[-400:]
            invalid_payload: Optional[Dict[str, Any]] = None
            if out_file.is_file():
                try:
                    cand = json.loads(out_file.read_text(encoding="utf-8"))
                    if isinstance(cand, dict) and (cand.get("invalidInput") is True or cand.get("status") == "invalid_input"):
                        invalid_payload = cand
                except Exception:
                    invalid_payload = None
            if invalid_payload is not None or proc.returncode == 2 or "INVALID_INPUT (" in err_tail:
                reason = str((invalid_payload or {}).get("reason") or "invalid_input")
                detail = str((invalid_payload or {}).get("message") or err_tail)[:300]
                return None, [{
                    "fingerprint": f"invalid_input:{reason}",
                    "severity": "minor",
                    "category": "invalid_input",
                    "affectedFiles": ["lab/core/game_factory.py"],
                    "evidence": {
                        "gameId": game_id,
                        "field": "pgn_or_fen",
                        "actual": reason,
                        "expected": "valid_non_empty_pgn_and_legal_fen",
                        "returncode": proc.returncode,
                        "error": detail,
                    },
                    "rootCauseHypothesis": f"تم رفض مدخل شطرنجي غير صالح ({reason}) قبل تشغيل Stockfish — ليس انهياراً في المحلل.",
                }], dur
            return None, [{
                "fingerprint": f"analyzer_exit_nonzero:{proc.returncode}",
                "severity": "blocker",
                "category": "analyzer_crash",
                "affectedFiles": [entrypoint_rel],
                "evidence": {
                    "gameId": game_id,
                    "field": "returncode",
                    "actual": proc.returncode,
                    "expected": 0,
                    "error": err_tail,
                },
                "rootCauseHypothesis": "انهار المحلل أثناء معالجة المباراة وأعاد رمز خروج غير صفري.",
            }], dur

        if not out_file.is_file():
            return None, [{
                "fingerprint": "analyzer_output_file_missing",
                "severity": "blocker",
                "category": "analyzer_schema",
                "affectedFiles": [entrypoint_rel],
                "evidence": {
                    "gameId": game_id,
                    "field": "output_file",
                    "actual": "missing",
                    "expected": f"results/{safe_job_id}.json",
                },
                "rootCauseHypothesis": "اكتمل المحلل برمز خروج 0 لكنه لم يكتب ملف JSON المتوقع.",
            }], dur

        try:
            payload = json.loads(out_file.read_text(encoding="utf-8"))
        except Exception as exc:
            return None, [{
                "fingerprint": "analyzer_invalid_json",
                "severity": "blocker",
                "category": "analyzer_schema",
                "affectedFiles": [entrypoint_rel],
                "evidence": {
                    "gameId": game_id,
                    "error": redact_secrets(str(exc))[:300],
                },
                "rootCauseHypothesis": "ملف JSON الصادر عن المحلل غير قابل للقراءة.",
            }], dur

    defects = validate_analyzer_payload(payload, game_id)
    if any(d["severity"] == "blocker" for d in defects):
        return normalize_analyzer_output(payload, dur) if isinstance(payload, dict) else None, defects, dur
    return normalize_analyzer_output(payload, dur), defects, dur
