#!/usr/bin/env python3
"""
Phase 4: Smart Observer, Surgical Hypothesis Generator & Learning Log Writer.

STRICT ISOLATION RULE:
  This script MUST NEVER read any file inside `holdout/`. Attempting to pass a path
  resolving inside `holdout/` raises PermissionError immediately.

Reads ONLY:
  - digest.json (from benchmark run)
  - judges_report.json (from scripts/judges.py)
  - learning_log.jsonl

Outputs:
  - Top 3 recurring defects with exact numeric counts & surgical hypothesis.
  - Optional external model provider patch proposal (ONLY when OBSERVER_ENABLE_LLM=1
    AND OBSERVER_API_KEY is present in os.environ) restricted strictly outside PROTECTED_PATHS.txt.
  - Appends a JSONL record to learning_log.jsonl.

Env vars (os.environ only):
  OBSERVER_DIGEST_PATH      Path to digest.json
  OBSERVER_JUDGES_PATH      Path to judges_report.json
  OBSERVER_LEARNING_LOG     Path to learning_log.jsonl (default: learning_log.jsonl)
  OBSERVER_OUTPUT_PATH      Optional path to write observer_report.json
  OBSERVER_ENABLE_LLM       "1" to invoke configured external model endpoint for challenger patch proposal
  OBSERVER_API_URL          Optional OpenAI-compatible chat completions endpoint
  OBSERVER_API_KEY          Optional API key secret (never logged or written to files)
  OBSERVER_MODEL            Optional model identifier
"""
from __future__ import annotations

import json
import os
import sys
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional

REPO_ROOT = Path(__file__).resolve().parent.parent
SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from judges import check_protected_path_violations  # noqa: E402

FORBIDDEN_HOLDOUT_DIR = (REPO_ROOT / "holdout").resolve()


def _assert_not_holdout(path_str: str) -> Path:
    p = Path(path_str).resolve()
    if p == FORBIDDEN_HOLDOUT_DIR or FORBIDDEN_HOLDOUT_DIR in p.parents or "holdout" in p.name.lower():
        raise PermissionError("OBSERVER_ISOLATION_VIOLATION: auto_observer.py is forbidden from reading holdout files.")
    return p


def _load_json_safe(path_str: str) -> Optional[Dict[str, Any]]:
    if not path_str:
        return None
    p = _assert_not_holdout(path_str)
    if not p.is_file():
        return None
    try:
        data = json.loads(p.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else None
    except Exception:
        return None


def _load_learning_history(log_path: Path, limit: int = 20) -> List[Dict[str, Any]]:
    if not log_path.is_file():
        return []
    rows: List[Dict[str, Any]] = []
    for raw in log_path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line:
            continue
        try:
            obj = json.loads(line)
            if isinstance(obj, dict):
                rows.append(obj)
        except Exception:
            continue
    return rows[-limit:]


def extract_top_defects(digest: Dict[str, Any], max_items: int = 3) -> List[Dict[str, Any]]:
    errs = digest.get("errorsBySignature") or {}
    ranked: List[Dict[str, Any]] = []
    for sig, bucket in errs.items():
        if not isinstance(bucket, dict):
            continue
        cnt = int(bucket.get("count") or 0)
        if cnt <= 0:
            continue
        samples = bucket.get("samples") or []
        ranked.append({
            "signature": str(sig),
            "count": cnt,
            "sampleGameId": samples[0].get("game_id") if samples else None,
            "sampleMove": samples[0].get("move") if samples else None,
            "sampleReason": samples[0].get("reason") if samples else None,
        })
    ranked.sort(key=lambda r: (-r["count"], r["signature"]))
    return ranked[:max_items]


def build_surgical_hypothesis(defects: List[Dict[str, Any]], judges_report: Optional[Dict[str, Any]]) -> str:
    if not defects:
        return "لا توجد عيوب متكررة مرصودة في digest.json الحالي؛ حافظ على خط الأساس ولا تدخل تعديلاً غير مبرر."
    top = defects[0]
    j_score = judges_report.get("fitnessScore") if isinstance(judges_report, dict) else None
    return (
        f"العيب الأعلى تكراراً هو '{top['signature']}' بعدد {top['count']} "
        f"(مثال: {top.get('sampleGameId') or '-'}/{top.get('sampleMove') or '-'}). "
        f"الفرضية الجراحية: عزل السبب الجذري في منطق التحليل/التقارير خارج المسارات المحمية "
        f"والتحقق عبر golden_test وcanary ورفع Fitness Score فوق خط الأساس ({j_score})."
    )


def _request_llm_proposal(defects: List[Dict[str, Any]], hypothesis: str) -> Optional[Dict[str, Any]]:
    if os.environ.get("OBSERVER_ENABLE_LLM", "").strip() != "1":
        return None
    api_url = os.environ.get("OBSERVER_API_URL", "").strip()
    api_key = os.environ.get("OBSERVER_API_KEY", "").strip()
    model = os.environ.get("OBSERVER_MODEL", "").strip()
    if not api_url or not api_key or not model:
        print("OBSERVER_LLM: skipped (OBSERVER_API_URL / OBSERVER_API_KEY / OBSERVER_MODEL incomplete).")
        return None

    prompt = (
        "Propose ONE minimal, surgical patch plan (JSON only with keys: targetFile, reason, patchSummary) "
        "fixing the top recurring chess-analyzer defect WITHOUT touching PROTECTED_PATHS.txt or holdout.\n"
        f"Defects: {json.dumps(defects, ensure_ascii=False)}\n"
        f"Hypothesis: {hypothesis}"
    )
    body = json.dumps({
        "model": model,
        "messages": [{"role": "user", "content": prompt}],
        "temperature": 0.1,
    }).encode("utf-8")
    req = urllib.request.Request(
        api_url,
        data=body,
        headers={
            "Content-Type": "application/json",
            "Authorization": f"Bearer {api_key}",
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=25) as resp:
            parsed = json.loads(resp.read().decode("utf-8", errors="replace"))
        content = (((parsed.get("choices") or [{}])[0]).get("message") or {}).get("content") or ""
        if isinstance(content, str) and content.strip():
            # Verify any cited targetFile respects PROTECTED_PATHS.txt
            try:
                proposal = json.loads(content)
                if isinstance(proposal, dict) and proposal.get("targetFile"):
                    viols = check_protected_path_violations([str(proposal["targetFile"])])
                    if viols:
                        print(f"OBSERVER_LLM_BLOCKED: targetFile is protected ({viols}).")
                        return None
                return {"rawProposal": content[:2000], "model": model}
            except Exception:
                return {"rawProposal": content[:2000], "model": model}
    except (urllib.error.URLError, urllib.error.HTTPError, OSError) as exc:
        print(f"OBSERVER_LLM_WARN: provider call failed ({type(exc).__name__}).")
    return None


def main() -> int:
    digest_path = os.environ.get("OBSERVER_DIGEST_PATH", "").strip()
    judges_path = os.environ.get("OBSERVER_JUDGES_PATH", "").strip()
    log_path_str = os.environ.get("OBSERVER_LEARNING_LOG", str(REPO_ROOT / "learning_log.jsonl")).strip()
    out_path_str = os.environ.get("OBSERVER_OUTPUT_PATH", "").strip()

    digest = _load_json_safe(digest_path) or {}
    judges_report = _load_json_safe(judges_path)
    log_path = _assert_not_holdout(log_path_str)
    history = _load_learning_history(log_path)

    top_defects = extract_top_defects(digest, max_items=3)
    hypothesis = build_surgical_hypothesis(top_defects, judges_report)
    proposal = _request_llm_proposal(top_defects, hypothesis)

    entry: Dict[str, Any] = {
        "timestampUtc": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "kind": "observer_analysis",
        "scriptRev": digest.get("scriptRev"),
        "fitnessScore": judges_report.get("fitnessScore") if isinstance(judges_report, dict) else None,
        "topDefects": top_defects,
        "hypothesis": hypothesis,
        "priorEntriesCount": len(history),
        "llmProposalGenerated": proposal is not None,
    }
    if proposal is not None:
        entry["proposal"] = proposal

    log_path.parent.mkdir(parents=True, exist_ok=True)
    with log_path.open("a", encoding="utf-8") as fh:
        fh.write(json.dumps(entry, ensure_ascii=False) + "\n")

    if out_path_str:
        op = _assert_not_holdout(out_path_str)
        op.parent.mkdir(parents=True, exist_ok=True)
        op.write_text(json.dumps(entry, ensure_ascii=False, indent=2), encoding="utf-8")

    print(f"OBSERVER_SUMMARY: defects={len(top_defects)} llmProposal={proposal is not None}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
