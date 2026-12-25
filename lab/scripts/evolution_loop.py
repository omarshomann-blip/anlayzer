#!/usr/bin/env python3
"""
Phase 5 Champion vs Challenger Evolution Loop Orchestrator for ChessLab v5.0 (scriptRev = 532).
- Supports continuous multi-hypothesis sessions (up to 35 min or 3 auto-merges/24h)
  when continuousEnabled=true in lab/state/remote_control.json — NEVER stops after first rejected round!
- Rejects no-op evaluations (identical digest SHA or unchanged active tuned_params) with explicit reason
  instead of silent fitness_below_noise_margin:+0.00<12.0.
- Uses isolated realGamesMetrics noiseMarginRealGames (default 3.5).
- Suppresses scattered per-round Telegram alerts and emits ONE consolidated Arabic session report
  with AI summary ("ملخص الذكاء الاصطناعي") via FAST_PROVIDER_ORDER (Groq -> OpenRouter -> Gemini).
"""
from __future__ import annotations

import json
import os
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Tuple

SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parents[1]
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from ai_analyst import trim_to_max_lines
from api_quota_tracker import FAST_PROVIDER_ORDER, call_with_fallback
from audit_checks import verify_anchor_sha
from judges import check_subset_regression_guard
from manifest_builder import build_status_manifest
from state_guard import (
    archive_old_logs,
    can_auto_merge,
    record_auto_merge,
    record_defect_attempt,
    safe_read_json,
    safe_write_json,
)
from telegram_notify import send_event_alert

SCRIPT_REV = 532
SCHEMA_VERSION = "5.0"
DEFAULT_NOISE_MARGIN_REAL = 3.5
DEFAULT_MAX_SESSION_MINUTES = 35
DEFAULT_MAX_HYPOTHESES_PER_SESSION = 4

CONFIG_FILE = REPO_ROOT / "lab" / "config" / "lab_config.json"
LOCK_FILE = REPO_ROOT / "lab" / "state" / "lock_state.json"
REMOTE_CONTROL_FILE = REPO_ROOT / "lab" / "state" / "remote_control.json"
TUNED_PARAMS_FILE = REPO_ROOT / "lab" / "state" / "tuned_params.json"
BASELINE_BY_CAP_FILE = REPO_ROOT / "lab" / "state" / "baseline_by_cap.json"
LATEST_CVC_FILE = REPO_ROOT / "lab" / "state" / "latest_cvc.json"
DIGEST_FILE = REPO_ROOT / "lab" / "state" / "digest.json"
LEGACY_DIGEST_FILE = REPO_ROOT / "lab" / "state" / "latest_digest.json"
LEARNING_LOG_FILE = REPO_ROOT / "lab" / "state" / "learning_log.jsonl"


def _now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _load_json(path: Path) -> Optional[Dict[str, Any]]:
    if not path.is_file():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else None
    except Exception:
        return None


def _get_noise_margin(cfg: Dict[str, Any], tp_data: Optional[Dict[str, Any]] = None) -> float:
    env_raw = os.environ.get("NOISE_MARGIN", "").strip()
    if env_raw:
        try:
            return float(env_raw)
        except ValueError:
            pass
    tp_params = (tp_data or {}).get("params") if isinstance(tp_data, dict) else {}
    if isinstance(tp_params, dict) and tp_params.get("noiseMarginRealGames") is not None:
        try:
            return float(tp_params["noiseMarginRealGames"])
        except (TypeError, ValueError):
            pass
    evo = cfg.get("evolution") or {}
    return float(evo.get("noiseMarginRealGames", DEFAULT_NOISE_MARGIN_REAL))


def _extract_cp_loss_cap(digest: Optional[Dict[str, Any]], tp_data: Optional[Dict[str, Any]] = None) -> Optional[int]:
    if isinstance(digest, dict):
        tp_used = digest.get("tunedParamsUsed")
        if isinstance(tp_used, dict):
            raw = tp_used.get("cpLossCap")
            if raw is None and isinstance(tp_used.get("values"), dict):
                raw = tp_used["values"].get("cpLossCap")
            if raw is not None:
                try:
                    return int(float(raw))
                except (TypeError, ValueError):
                    pass
    if isinstance(tp_data, dict):
        params = tp_data.get("params")
        if isinstance(params, dict) and params.get("cpLossCap") is not None:
            try:
                return int(float(params["cpLossCap"]))
            except (TypeError, ValueError):
                pass
    return None


def _compute_session_duration_sec(local_t0: float) -> float:
    raw_epoch = os.environ.get("SESSION_START_EPOCH", "").strip()
    if raw_epoch:
        try:
            start_epoch = float(raw_epoch)
            if start_epoch > 1_000_000_000:
                return max(1.0, time.time() - start_epoch)
        except ValueError:
            pass
    return max(0.0, time.monotonic() - local_t0)


def load_baseline_for_cap(cp_loss_cap: Optional[int], path: Optional[Path] = None) -> Optional[Dict[str, Any]]:
    if cp_loss_cap is None:
        return None
    data = _load_json(path or BASELINE_BY_CAP_FILE) or {}
    entry = (data.get("baselines") or {}).get(str(int(cp_loss_cap)))
    return entry if isinstance(entry, dict) else None


def save_baseline_for_cap(
    cp_loss_cap: Optional[int],
    digest: Optional[Dict[str, Any]],
    judges: Optional[Dict[str, Any]] = None,
    path: Optional[Path] = None,
) -> Optional[Dict[str, Any]]:
    if cp_loss_cap is None or not isinstance(digest, dict):
        return None
    target = path or BASELINE_BY_CAP_FILE
    data = _load_json(target) or {}
    baselines = data.get("baselines") if isinstance(data.get("baselines"), dict) else {}
    mb = digest.get("metricsBreakdown") or {}
    real_m = mb.get("realGamesMetrics") or {}
    sum_m = digest.get("summaryMetrics") or {}
    entry = {
        "cpLossCap": int(cp_loss_cap),
        "savedAtUtc": _now_iso(),
        "scriptRev": SCRIPT_REV,
        "fitnessScore": float((judges or {}).get("fitnessScore") or 0.0) if isinstance(judges, dict) else None,
        "realGames": {
            "count": real_m.get("count"),
            "meanCaps": real_m.get("meanCaps"),
            "meanAcpl": real_m.get("meanAcpl"),
            "criticalAccuracy": real_m.get("criticalAccuracy"),
            "horizonProtectedRatio": real_m.get("horizonProtectedRatio"),
        },
        "summaryMetrics": {
            "meanCaps": sum_m.get("meanCaps"),
            "meanAcpl": sum_m.get("meanAcpl"),
        },
        "contentSha256": digest.get("contentSha256"),
    }
    baselines[str(int(cp_loss_cap))] = entry
    safe_write_json(
        target,
        {
            "schemaVersion": SCHEMA_VERSION,
            "scriptRev": SCRIPT_REV,
            "updatedAtUtc": _now_iso(),
            "baselines": baselines,
        },
    )
    return entry


def verify_hypothesis_mutates_param(
    hypothesis: Optional[Dict[str, Any]],
    champion_params: Optional[Dict[str, Any]] = None,
    challenger_params: Optional[Dict[str, Any]] = None,
) -> Tuple[bool, str]:
    """Ensures a parameter-tuning hypothesis actually mutated an active tuned_params.json field."""
    if not isinstance(hypothesis, dict):
        return True, "no_hypothesis_meta"
    target = str(hypothesis.get("targetParam") or "").strip()
    if not target:
        return True, "code_level_hypothesis"
    if not isinstance(champion_params, dict) or not isinstance(challenger_params, dict):
        return True, "params_snapshot_unavailable"
    if target not in challenger_params:
        return False, f"param_not_active:{target}"
    if champion_params.get(target) == challenger_params.get(target):
        return False, f"no_param_mutation:{target}={challenger_params.get(target)}"
    return True, "mutated"


def evaluate_gate(
    champion_judges: Dict[str, Any],
    challenger_judges: Dict[str, Any],
    champion_digest: Optional[Dict[str, Any]] = None,
    challenger_digest: Optional[Dict[str, Any]] = None,
    noise_margin: float = DEFAULT_NOISE_MARGIN_REAL,
    hypothesis: Optional[Dict[str, Any]] = None,
    champion_params: Optional[Dict[str, Any]] = None,
    challenger_params: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    reasons: List[str] = []
    c_fit = float(champion_judges.get("fitnessScore") or 0.0)
    n_fit = float(challenger_judges.get("fitnessScore") or 0.0)
    delta = round(n_fit - c_fit, 2)

    # Pre-flight: reject no-op hypotheses & identical digest self-comparisons explicitly
    param_ok, param_reason = verify_hypothesis_mutates_param(hypothesis, champion_params, challenger_params)
    if not param_ok:
        reasons.append(param_reason)

    if isinstance(champion_digest, dict) and isinstance(challenger_digest, dict):
        c_sha = str(champion_digest.get("contentSha256") or "")
        n_sha = str(challenger_digest.get("contentSha256") or "")
        if c_sha and n_sha and c_sha == n_sha:
            reasons.append("no_op_identical_digest")

    j1_ok = bool((challenger_judges.get("judges") or {}).get("judge1", {}).get("passed"))
    j3_ok = not bool((challenger_judges.get("judges") or {}).get("judge3", {}).get("veto")) and bool(
        (challenger_judges.get("judges") or {}).get("judge3", {}).get("passed")
    )
    if not j1_ok:
        reasons.append("judge1_integrity_failed")
    if not j3_ok:
        reasons.append("judge3_efficiency_or_protection_failed")

    # Check cpLossCap parity so different caps never trigger inflated ACPL/CAPS deltas
    c_cap = _extract_cp_loss_cap(champion_digest)
    n_cap = _extract_cp_loss_cap(challenger_digest)
    baseline_mismatch = c_cap is not None and n_cap is not None and c_cap != n_cap
    if baseline_mismatch:
        reasons.append(f"baseline_cap_mismatch:{c_cap}->{n_cap}")

    if "no_op_identical_digest" not in reasons and not baseline_mismatch and n_fit < c_fit + noise_margin:
        reasons.append(f"fitness_below_noise_margin:{delta:+.2f}<{noise_margin}")

    if isinstance(champion_digest, dict) and isinstance(challenger_digest, dict):
        if int(challenger_digest.get("crashCount") or 0) > int(champion_digest.get("crashCount") or 0):
            reasons.append("crash_count_regression")
        if int(challenger_digest.get("allowedMateDowngrades") or 0) > int(champion_digest.get("allowedMateDowngrades") or 0):
            reasons.append("allowed_mate_regression")
        if str(challenger_digest.get("schemaVersion")) != SCHEMA_VERSION:
            reasons.append("schema_version_mismatch")
        ch_can = (challenger_digest.get("canarySummary") or {}).get("passed")
        cl_can = (champion_digest.get("canarySummary") or {}).get("passed")
        if ch_can is not None and cl_can is not None and int(cl_can) < int(ch_can):
            reasons.append("canary_regression")
        if (challenger_digest.get("expectationFlags") or {}).get("canaryPassed") is False:
            reasons.append("canary_failed")
        if not baseline_mismatch:
            reasons.extend(check_subset_regression_guard(champion_digest, challenger_digest))

    accepted = len(reasons) == 0
    return {
        "accepted": accepted,
        "decision": "ACCEPTED" if accepted else "REJECTED",
        "championFitness": c_fit,
        "challengerFitness": n_fit,
        "delta": delta,
        "noiseMargin": noise_margin,
        "baselineMismatch": baseline_mismatch,
        "championCpLossCap": c_cap,
        "challengerCpLossCap": n_cap,
        "failedGate": None if accepted else reasons[0],
        "reasons": reasons or ["all_gates_passed"],
    }


def _next_round_number(log_path: Optional[Path] = None) -> int:
    lp = log_path or LEARNING_LOG_FILE
    if not lp.is_file():
        return 1
    max_r = 0
    for line in lp.read_text(encoding="utf-8").splitlines():
        try:
            obj = json.loads(line)
            if isinstance(obj, dict):
                max_r = max(max_r, int(obj.get("round") or 0))
        except Exception:
            continue
    return max_r + 1


def _append_learning_row(record: Dict[str, Any], log_path: Optional[Path] = None) -> None:
    lp = log_path or LEARNING_LOG_FILE
    lp.parent.mkdir(parents=True, exist_ok=True)
    with lp.open("a", encoding="utf-8") as fh:
        fh.write(json.dumps(record, ensure_ascii=False) + "\n")
    archive_old_logs(lp)


def _generate_session_ai_summary(
    session_payload: Dict[str, Any],
    call_fn: Optional[Callable[..., Any]] = None,
    ledger_path: Optional[Path] = None,
) -> Tuple[str, Optional[str]]:
    prompt = (
        f"أنت محلل جلسة تطور ذاتي في ChessLab v5.0 (rev {SCRIPT_REV}).\n"
        "قواعد إلزامية صارمة:\n"
        "- اكتب بالعربية الفصحى المختصرة جداً (بحد أقصى 4 أسطر قصيرة، بلا مقدمات أو Markdown أو اختراع أرقام).\n"
        "- قارن أرقام الجلسة الحالية بأرقام الجلسة/خط الأساس السابق (previousBaseline) وتحقق من تطابق cpLossCap قبل وصف أي رقم بأنه 'انهيار' أو تراجع خطير.\n"
        "- إذا تغيّر cpLossCap أو غاب خط الأساس المطابق فاذكر ذلك بوضوح بدلاً من تضخيم الفارق.\n"
        "- لخّص ما تحقق أو رُفض في الجلسة، أخطر عيب متبقٍ، وهل تُترك الحلقة تكمل أم يحتاج الأمر تدخلاً من Google AI Studio.\n"
        f"بيانات الجلسة:\n{json.dumps(session_payload, ensure_ascii=False)}"
    )
    provider, raw_reply, _ = call_with_fallback(
        prompt=prompt,
        ledger_path=ledger_path,
        call_fn=call_fn,
        order=FAST_PROVIDER_ORDER,
    )
    if provider and raw_reply:
        return trim_to_max_lines(raw_reply, 4), provider
    return "تعذر توليد ملخص الذكاء الاصطناعي حالياً (تظهر الأرقام الخام أعلاه).", None


def build_consolidated_session_report(
    mode: str,
    duration_sec: float,
    timeline: List[Dict[str, Any]],
    digest: Optional[Dict[str, Any]],
    stop_reason: str = "",
    call_fn: Optional[Callable[..., Any]] = None,
    ledger_path: Optional[Path] = None,
) -> str:
    """
    Builds ONE consolidated Arabic Telegram session report containing:
      (a) Duration, run mode, and number of rounds executed
      (b) Exact timeline of checks, hypotheses, deltas, merge/reject/stop reasons
      (c) Side-by-side realGamesMetrics vs edgeCasesMetrics, Anchor, Canary, tuned_params status
      (d) "ملخص الذكاء الاصطناعي" section appended at the bottom
    """
    d = digest or {}
    mb = d.get("metricsBreakdown") or {}
    real_m = mb.get("realGamesMetrics") or {}
    edge_m = mb.get("edgeCasesMetrics") or {}
    canary = d.get("canarySummary") or {}
    aud = d.get("auditChecks") or {}
    tp_used = d.get("tunedParamsUsed") or {}
    tp_loaded = bool(tp_used.get("loadedFromFile")) if isinstance(tp_used, dict) else False

    mins = round(max(0.0, duration_sec) / 60.0, 1)
    lines = [
        f"📋 تقرير الجلسة الموحد — ChessLab v{SCHEMA_VERSION} rev{SCRIPT_REV}",
        f"• الوضع: {mode} | المدة: {mins} د ({duration_sec:.0f}ث) | الجولات المنفّذة: {len(timeline)}",
    ]
    if stop_reason:
        lines.append(f"• سبب التوقف/الختام: {stop_reason}")

    lines.append("")
    lines.append("🕒 الخط الزمني للجلسة:")
    if timeline:
        for idx, item in enumerate(timeline[:8], 1):
            dec = item.get("decision") or "-"
            hid = item.get("hypothesisId") or "-"
            delta_s = f"{float(item.get('delta') or 0.0):+.2f}"
            reason = item.get("failedGate") or item.get("reason") or "ok"
            lines.append(f"{idx}) {hid} → {dec} (Δ={delta_s} | السبب: {reason})")
    else:
        lines.append("• لم تُنفّذ فرضيات جديدة (فحص خط الأساس فقط).")

    lines.extend([
        "",
        "📊 مقارنة القياسات المعزولة:",
        f"• المباريات الحقيقية ({real_m.get('count', 0)}): CAPS={real_m.get('meanCaps', '-')} | ACPL={real_m.get('meanAcpl', '-')} | crit={real_m.get('criticalAccuracy', '-')} | HP={real_m.get('horizonProtectedRatio', '-')}",
        f"• الحالات الحدّية ({edge_m.get('count', 0)}): CAPS={edge_m.get('meanCaps', '-')} | ACPL={edge_m.get('meanAcpl', '-')}",
        f"• الثوابت: Anchor={d.get('anchorOk', '-')} | Canary={canary.get('passed', '-')}/{canary.get('total', '-')} | Audit={aud.get('passedCount', '-')}/{aud.get('totalCount', '-')}",
        f"• tuned_params.json: {'مفعّل ومُسجّل ✅' if tp_loaded else 'غير مسجّل ⚠️'} (cpLossCap={tp_used.get('cpLossCap', '-')})",
    ])

    cur_cap = _extract_cp_loss_cap(d)
    prev_baseline = load_baseline_for_cap(cur_cap)
    ai_payload = {
        "mode": mode,
        "durationMin": mins,
        "roundsExecuted": len(timeline),
        "stopReason": stop_reason,
        "cpLossCap": cur_cap,
        "previousBaseline": prev_baseline,
        "timeline": [
            {"id": x.get("hypothesisId"), "decision": x.get("decision"), "delta": x.get("delta"), "reason": x.get("failedGate")}
            for x in timeline[:6]
        ],
        "realGames": real_m,
        "edgeCases": edge_m,
        "audit": f"{aud.get('passedCount', '-')}/{aud.get('totalCount', '-')}",
        "tunedParamsLoaded": tp_loaded,
    }
    ai_text, ai_provider = _generate_session_ai_summary(ai_payload, call_fn=call_fn, ledger_path=ledger_path)
    header = f"🧠 ملخص الذكاء الاصطناعي ({ai_provider}):" if ai_provider else "🧠 ملخص الذكاء الاصطناعي:"
    lines.extend(["", header, ai_text])
    return "\n".join(lines)[:3900]


def run_continuous_evolution_session(
    hypotheses: Optional[List[Dict[str, Any]]] = None,
    evaluator_fn: Optional[Callable[[Dict[str, Any], Dict[str, Any]], Dict[str, Any]]] = None,
    max_session_minutes: int = DEFAULT_MAX_SESSION_MINUTES,
    max_hypotheses: int = DEFAULT_MAX_HYPOTHESES_PER_SESSION,
    noise_margin: Optional[float] = None,
    send_report: bool = True,
    call_fn: Optional[Callable[..., Any]] = None,
    log_path: Optional[Path] = None,
    digest: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """
    Runs a continuous multi-hypothesis session without stopping on the first rejected hypothesis.
    Stops only on: time budget (35m), daily auto-merge cap (3/24h), pause/emergencyStop,
    or all candidate hypotheses exhausted.
    """
    t0 = time.monotonic()
    deadline = t0 + max(1, int(max_session_minutes)) * 60
    cfg = _load_json(CONFIG_FILE) or {}
    tp_data = _load_json(TUNED_PARAMS_FILE) or {}
    margin = noise_margin if noise_margin is not None else _get_noise_margin(cfg, tp_data)
    merge_mode = os.environ.get("AUTO_MERGE_MODE", "pr").strip().lower()
    anchor_ok, anchor_sha, _ = verify_anchor_sha(REPO_ROOT)

    timeline: List[Dict[str, Any]] = []
    merges_in_session = 0
    stop_reason = "اكتملت قائمة الفرضيات المتاحة"

    candidates = list(hypotheses or [])
    if not candidates:
        hyp_doc = _load_json(REPO_ROOT / "lab" / "state" / "hypothesis.json") or {}
        if hyp_doc.get("topDefects"):
            candidates = list(hyp_doc["topDefects"])

    for hyp in candidates[:max(1, max_hypotheses)]:
        if time.monotonic() >= deadline:
            stop_reason = f"بلوغ سقف الجلسة ({max_session_minutes} دقيقة)"
            break
        remote = _load_json(REMOTE_CONTROL_FILE) or {}
        if remote.get("paused") is True:
            stop_reason = "إيقاف مؤقت من تليجرام (/pause)"
            break
        lock = _load_json(LOCK_FILE) or {}
        if lock.get("emergencyStop") is True:
            stop_reason = "تفعيل إيقاف الطوارئ"
            break
        if merge_mode == "auto_merge":
            m_ok, m_cnt, m_reason = can_auto_merge()
            if not m_ok:
                stop_reason = f"بلوغ سقف الدمج اليومي ({m_cnt}/3: {m_reason})"
                break

        hid = str(hyp.get("id") or hyp.get("signature") or "hyp_unknown")
        if evaluator_fn is not None:
            res = evaluator_fn(hyp, {"noiseMargin": margin})
        else:
            res = {
                "accepted": False,
                "decision": "REJECTED",
                "championFitness": 0.0,
                "challengerFitness": 0.0,
                "delta": 0.0,
                "noiseMargin": margin,
                "failedGate": "no_active_challenger_diff",
                "reasons": ["no_active_challenger_diff"],
            }

        round_num = _next_round_number(log_path)
        decision = "MERGED" if (res.get("accepted") and merge_mode == "auto_merge") else ("PR_OPENED" if res.get("accepted") else "REJECTED")
        if decision == "MERGED":
            merges_in_session += 1
            record_auto_merge(os.environ.get("GITHUB_SHA", hid), f"round {round_num} {hid}")

        record = {
            "schemaVersion": SCHEMA_VERSION,
            "scriptRev": SCRIPT_REV,
            "timestampUtc": _now_iso(),
            "round": round_num,
            "kind": "continuous_evolution",
            "hypothesisId": hid,
            "targetParam": hyp.get("targetParam"),
            "mergeMode": merge_mode,
            "decision": decision,
            "accepted": bool(res.get("accepted")),
            "championFitness": float(res.get("championFitness") or 0.0),
            "challengerFitness": float(res.get("challengerFitness") or 0.0),
            "delta": float(res.get("delta") or 0.0),
            "noiseMargin": margin,
            "failedGate": res.get("failedGate"),
            "reasons": list(res.get("reasons") or []),
            "anchorSha256": anchor_sha,
        }
        safe_write_json(LATEST_CVC_FILE, record)
        _append_learning_row(record, log_path=log_path)
        record_defect_attempt(
            defect_id=hid,
            improved=bool(res.get("accepted")),
            reason=str(res.get("failedGate") or "accepted"),
        )
        timeline.append(record)
        # Continue looping even when decision == "REJECTED"!

    elapsed_sec = _compute_session_duration_sec(t0)
    cur_digest = digest if digest is not None else (_load_json(DIGEST_FILE) or _load_json(LEGACY_DIGEST_FILE) or {})
    report_text = build_consolidated_session_report(
        mode="continuous",
        duration_sec=elapsed_sec,
        timeline=timeline,
        digest=cur_digest,
        stop_reason=stop_reason,
        call_fn=call_fn,
    )
    if send_report:
        send_event_alert("session_report", report_text)
    build_status_manifest(extra_note=f"جلسة متتابعة ({len(timeline)} جولات): {stop_reason}")
    return {
        "mode": "continuous",
        "roundsExecuted": len(timeline),
        "mergesInSession": merges_in_session,
        "stopReason": stop_reason,
        "timeline": timeline,
        "reportText": report_text,
    }


def main() -> int:
    t0 = time.monotonic()
    enabled = os.environ.get("AUTO_LOOP_ENABLED", "").strip().lower() == "true"
    remote = _load_json(REMOTE_CONTROL_FILE) or {}
    cont_enabled = bool(remote.get("continuousEnabled", remote.get("continuousMode", False)))

    if not enabled and not cont_enabled:
        reason = "AUTO_LOOP_ENABLED != 'true' و continuousEnabled=false"
        print(f"AUTO_LOOP_DISABLED: {reason}")
        build_status_manifest(extra_note=f"توقف التطوير التلقائي: {reason}")
        return 0

    if remote.get("paused") is True:
        reason = "تم الإيقاف المؤقت من تليجرام (/pause)"
        print(f"REMOTE_PAUSED: {reason}")
        build_status_manifest(extra_note=reason)
        return 0

    lock = _load_json(LOCK_FILE) or {}
    if lock.get("emergencyStop") is True:
        reason = "توقف طوارئ مفعل في lab/state/lock_state.json"
        print(f"EMERGENCY_STOP_ACTIVE: {reason}")
        build_status_manifest(extra_note=reason)
        return 0

    anchor_ok, anchor_sha, _ = verify_anchor_sha(REPO_ROOT)
    if not anchor_ok:
        print("ANCHOR83_MISMATCH: aborting evolution loop.")
        send_event_alert("error", "توقفت جولة التطور الذاتي بسبب عدم تطابق بصمة Anchor 83.", error_line="ANCHOR83_MISMATCH")
        build_status_manifest(extra_note="فشل مطابقة بصمة Anchor 83 SHA-256")
        return 1

    cfg = _load_json(CONFIG_FILE) or {}
    tp_data = _load_json(TUNED_PARAMS_FILE) or {}
    noise_margin = _get_noise_margin(cfg, tp_data)
    merge_mode = os.environ.get("AUTO_MERGE_MODE", "pr").strip().lower()
    hyp_id = os.environ.get("HYPOTHESIS_ID", "manual_round").strip()
    branch = os.environ.get("CHALLENGER_BRANCH", "challenger/manual").strip()
    session_mode = "continuous" if cont_enabled else os.environ.get("EVOLUTION_SESSION_MODE", "single").strip().lower()

    champ_j_path = os.environ.get("CHAMPION_JUDGES_PATH", "").strip()
    chall_j_path = os.environ.get("CHALLENGER_JUDGES_PATH", "").strip()
    champ_j = _load_json(Path(champ_j_path)) if champ_j_path else None
    chall_j = _load_json(Path(chall_j_path)) if chall_j_path else None
    champ_d = _load_json(Path(os.environ.get("CHAMPION_DIGEST_PATH", ""))) if os.environ.get("CHAMPION_DIGEST_PATH", "").strip() else None
    chall_d = _load_json(Path(os.environ.get("CHALLENGER_DIGEST_PATH", ""))) if os.environ.get("CHALLENGER_DIGEST_PATH", "").strip() else None
    hyp_doc = _load_json(REPO_ROOT / "lab" / "state" / "hypothesis.json") or {}
    selected_hyp = hyp_doc.get("selectedHypothesis") if isinstance(hyp_doc.get("selectedHypothesis"), dict) else None
    if selected_hyp and hyp_id == "manual_round":
        hyp_id = str(selected_hyp.get("id") or hyp_id)

    active_cap = _extract_cp_loss_cap(chall_d or champ_d, tp_data)
    if session_mode == "continuous":
        # Continuous multi-hypothesis evaluation mode (always active when continuousEnabled=true)
        def _eval_from_env(hyp: Dict[str, Any], _meta: Dict[str, Any]) -> Dict[str, Any]:
            c_params = ((champ_d or {}).get("tunedParamsUsed") or {}).get("values") if isinstance(champ_d, dict) else None
            n_params = (tp_data.get("params") if isinstance(tp_data, dict) else None)
            if champ_j and chall_j:
                return evaluate_gate(
                    champ_j,
                    chall_j,
                    champ_d,
                    chall_d,
                    noise_margin=noise_margin,
                    hypothesis=hyp,
                    champion_params=c_params,
                    challenger_params=n_params,
                )
            return {
                "accepted": False,
                "decision": "REJECTED",
                "championFitness": 0.0,
                "challengerFitness": 0.0,
                "delta": 0.0,
                "noiseMargin": noise_margin,
                "failedGate": "no_active_challenger_diff",
                "reasons": ["no_active_challenger_diff"],
            }

        res_sess = run_continuous_evolution_session(
            evaluator_fn=_eval_from_env,
            max_session_minutes=int((cfg.get("evolution") or {}).get("maxSessionMinutes", DEFAULT_MAX_SESSION_MINUTES)),
            noise_margin=noise_margin,
            send_report=(os.environ.get("SUPPRESS_ROUND_ALERTS", "0") != "1"),
            digest=chall_d or champ_d,
        )
        save_baseline_for_cap(active_cap, chall_d or champ_d, chall_j or champ_j)
        print(f"CVC_SESSION_DONE: rounds={res_sess['roundsExecuted']} merges={res_sess['mergesInSession']} stop={res_sess['stopReason']}")
        return 0

    if not champ_j or not chall_j:
        missing = []
        if not champ_j:
            missing.append("تقرير قضاة البطل (champion)")
        if not chall_j:
            missing.append("تقرير قضاة المنافس (challenger)")
        reason = f"تخطي المقارنة لعدم اكتمال: {', '.join(missing)}"
        print(f"CVC_SKIP: {reason}")
        build_status_manifest(extra_note=reason)
        return 0

    c_params = ((champ_d or {}).get("tunedParamsUsed") or {}).get("values") if isinstance(champ_d, dict) else None
    n_params = ((chall_d or {}).get("tunedParamsUsed") or {}).get("values") if isinstance(chall_d, dict) else (tp_data.get("params") if isinstance(tp_data, dict) else None)
    res = evaluate_gate(
        champ_j,
        chall_j,
        champ_d,
        chall_d,
        noise_margin=noise_margin,
        hypothesis=selected_hyp,
        champion_params=c_params,
        challenger_params=n_params,
    )
    round_num = _next_round_number()
    final_status = "REJECTED"
    if res["accepted"]:
        if merge_mode == "auto_merge":
            merge_ok, _, merge_reason = can_auto_merge()
            if merge_ok:
                final_status = "MERGED"
                record_auto_merge(os.environ.get("GITHUB_SHA", branch), f"round {round_num} {hyp_id}")
            else:
                final_status = "PR_OPENED"
                res["reasons"].append(merge_reason)
        else:
            final_status = "PR_OPENED"

    record = {
        "schemaVersion": SCHEMA_VERSION,
        "scriptRev": SCRIPT_REV,
        "timestampUtc": _now_iso(),
        "round": round_num,
        "kind": "champion_vs_challenger",
        "hypothesisId": hyp_id,
        "challengerBranch": branch,
        "mergeMode": merge_mode,
        "decision": final_status,
        "accepted": res["accepted"],
        "championFitness": res["championFitness"],
        "challengerFitness": res["challengerFitness"],
        "delta": res["delta"],
        "noiseMargin": noise_margin,
        "failedGate": res["failedGate"],
        "reasons": res["reasons"],
        "anchorSha256": anchor_sha,
    }
    LATEST_CVC_FILE.parent.mkdir(parents=True, exist_ok=True)
    safe_write_json(LATEST_CVC_FILE, record)
    _append_learning_row(record)
    record_defect_attempt(
        defect_id=hyp_id,
        improved=bool(res["accepted"]),
        reason=str(res["failedGate"] or "accepted"),
    )
    build_status_manifest(extra_note=f"الجولة {round_num}: {final_status} (فارق {res['delta']:+.2f})")

    save_baseline_for_cap(active_cap, chall_d or champ_d, chall_j or champ_j)
    # Send ONE consolidated Arabic report (with AI summary) instead of scattered spam
    if os.environ.get("SUPPRESS_ROUND_ALERTS", "0") != "1":
        report_text = build_consolidated_session_report(
            mode=session_mode,
            duration_sec=_compute_session_duration_sec(t0),
            timeline=[record],
            digest=chall_d or champ_d,
            stop_reason="انتهت الجولة" if final_status != "REJECTED" else f"رُفضت الفرضية ({res['failedGate']})",
        )
        send_event_alert("session_report", report_text)

    print(f"CVC_DONE: round={round_num} decision={final_status} delta={res['delta']:+.2f} gate={res['failedGate'] or 'ok'}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
