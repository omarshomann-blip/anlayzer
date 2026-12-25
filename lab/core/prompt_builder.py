"""Defect registry, escalation policy, full prompt writer, and update-lock controller.

ChessLab v6.0 (rev 600):
- Escalates on:
  1. Any open `blocker` (`>= 1` distinct game).
  2. Any open `significant` appearing in `>= 2` distinct games.
  3. Batch of `>= 6` open distinct non-blocker defects.
  4. Manual `forcePromptRequested` from Telegram.
- Writes `lab/prompts/latest_prompt.md`, sends via Telegram `sendDocument`, and locks
  `state.json` to `WAITING_FOR_UPDATE` with `lockedCommitSha` & `lockedAnalyzerHash`.
"""

from __future__ import annotations

import hashlib
from typing import Any, Dict, List, Optional, Tuple

from .storage import (
    CONSTITUTION_PATH,
    LATEST_PROMPT_PATH,
    atomic_write_text,
    count_open_defects,
    send_telegram_document,
    utc_now_iso,
)


def _defect_id_from_fp(fingerprint: str) -> str:
    return "D-" + hashlib.sha1(fingerprint.encode("utf-8")).hexdigest()[:8].upper()


def merge_defects(
    defects_store: Dict[str, Any],
    new_defects: List[Dict[str, Any]],
    game_id: str,
) -> int:
    """Merge newly detected defects into `defects.json` by unified root-cause fingerprint.

    Returns number of new distinct defects added in this game.
    """
    now = utc_now_iso()
    rows: List[Dict[str, Any]] = list(defects_store.get("openDefects") or [])
    by_fp = {str(r.get("fingerprint")): r for r in rows if r.get("fingerprint")}
    added_new = 0

    for d in new_defects:
        fp = str(d.get("fingerprint") or "").strip()
        if not fp:
            continue
        sev = str(d.get("severity") or "minor")
        if sev not in ("blocker", "significant", "minor"):
            sev = "minor"

        if fp in by_fp:
            rec = by_fp[fp]
            rec["occurrenceCount"] = int(rec.get("occurrenceCount") or 1) + 1
            rec["lastSeenUtc"] = now
            dids = list(rec.get("distinctGameIds") or [])
            if game_id and game_id not in dids:
                dids.append(game_id)
            rec["distinctGameIds"] = dids
            # Escalate severity if newly seen as more severe
            rank = {"minor": 1, "significant": 2, "blocker": 3}
            if rank.get(sev, 1) > rank.get(str(rec.get("severity") or "minor"), 1):
                rec["severity"] = sev
            if rec.get("status") == "verified_fixed":
                rec["status"] = "reopened"
            elif rec.get("status") == "sent_in_prompt" and len(dids) > int(rec.get("sentGameCount") or len(dids)):
                rec["status"] = "reopened"
            if d.get("evidence") and len(rec.get("evidenceList") or []) < 8:
                ev_list = list(rec.get("evidenceList") or [])
                ev_list.append(d["evidence"])
                rec["evidenceList"] = ev_list
        else:
            rec = {
                "id": _defect_id_from_fp(fp),
                "fingerprint": fp,
                "severity": sev,
                "category": str(d.get("category") or "general"),
                "distinctGameIds": [game_id] if game_id else [],
                "occurrenceCount": 1,
                "affectedFiles": list(d.get("affectedFiles") or ["scripts/analyze_pgn.py"]),
                "evidence": d.get("evidence") or {},
                "evidenceList": [d.get("evidence")] if d.get("evidence") else [],
                "rootCauseHypothesis": str(d.get("rootCauseHypothesis") or ""),
                "status": "open",
                "firstSeenUtc": now,
                "lastSeenUtc": now,
            }
            rows.append(rec)
            by_fp[fp] = rec
            added_new += 1

    defects_store["openDefects"] = rows
    return added_new


def evaluate_escalation(
    defects_store: Dict[str, Any],
    config: Dict[str, Any],
    force_prompt: bool = False,
) -> Tuple[bool, str, List[Dict[str, Any]]]:
    """Check whether escalation rules trigger prompt generation now."""
    esc = config.get("escalation") or {}
    blocker_req = int(esc.get("blockerImmediateCount") or 1)
    sig_games_req = int(esc.get("significantRepeatGames") or 2)
    minor_batch_req = int(esc.get("minorBatchThreshold") or 6)

    eligible = [
        d for d in (defects_store.get("openDefects") or [])
        if d.get("status") in ("open", "reopened")
    ]
    if force_prompt:
        return True, "طلب يدوي مباشر من المستخدم (اصنع برومبت الآن)", eligible

    blockers = [d for d in eligible if d.get("severity") == "blocker"]
    if len(blockers) >= blocker_req:
        return True, f"تصعيد فوري لوجود {len(blockers)} عيب blocker", blockers

    repeated_sigs = [
        d for d in eligible
        if d.get("severity") == "significant" and len(d.get("distinctGameIds") or []) >= sig_games_req
    ]
    if repeated_sigs:
        return (
            True,
            f"تصعيد لتكرار {len(repeated_sigs)} عيب significant في مباراتين مختلفتين أو أكثر",
            repeated_sigs + [d for d in eligible if d not in repeated_sigs],
        )

    non_blockers = [d for d in eligible if d.get("severity") in ("significant", "minor")]
    if len(non_blockers) >= minor_batch_req:
        return True, f"اكتمال دفعة {len(non_blockers)} عيوب مميزة مفتوحة", non_blockers

    return False, "", []


def build_prompt_markdown(
    selected_defects: List[Dict[str, Any]],
    reason: str,
    commit_sha: Optional[str],
    analyzer_hash: str,
    games_since_prompt: Dict[str, Any],
    prompt_id: str,
) -> str:
    """Build the complete, self-contained fix prompt for Google AI Studio."""
    constitution = ""
    if CONSTITUTION_PATH.is_file():
        constitution = CONSTITUTION_PATH.read_text(encoding="utf-8").strip()

    lines: List[str] = [
        f"# برومبت إصلاح جذري — ChessLab v6.0 (`{prompt_id}`)",
        "",
        f"- **التاريخ (UTC):** `{utc_now_iso()}`",
        f"- **سبب التصعيد:** {reason}",
        f"- **Commit SHA المقفل:** `{commit_sha or 'unknown'}`",
        f"- **Analyzer SHA-256 المقفل:** `{analyzer_hash}`",
        (
            f"- **مباريات منذ آخر برومبت:** `{games_since_prompt.get('total', 0)}` "
            f"(Chess.com: `{games_since_prompt.get('chesscom', 0)}`, "
            f"Lichess: `{games_since_prompt.get('lichess', 0)}`, "
            f"Stockfish: `{games_since_prompt.get('stockfish', 0)}`, "
            f"EdgeCase: `{games_since_prompt.get('edgeCase', 0)}`)"
        ),
        "",
        "## إلزاميات الإصلاح الدائمة",
        "1. أصلح السبب الجذري **وكافة الحالات المماثلة** داخل الملف المتأثر فقط بالكامل — لا ترقيع فردي.",
        "2. يُمنع لمس أي ملف سليم غير مرتبط بهذه العيوب.",
        "3. احفظ العقود وأسماء الحقول المشتركة بين `scripts/analyze_pgn.py` و`src/review/*` و`lab/core/*`.",
        "4. أضف اختبار انحدار حتمي يعيد إنتاج كل عيب ويثبت إصلاحه قبل التسليم.",
        "5. بعد رفع التحديث إلى GitHub، يجب أن يتغير `analyzerHash` الفعلي لملفات المحلل حتى يقبل النظام استئناف الحلقة (تغيير `lab/state/*` وحده لا يكفي).",
        "",
        f"## العيوب المرصودة بالأدلة ({len(selected_defects)})",
    ]

    if not selected_defects:
        lines.append("\nلا توجد عيوب مفتوحة مسجلة حالياً — تم توليد هذا التقرير بطلب يدوي لمراجعة الحالة الحالية.")
    else:
        for idx, d in enumerate(selected_defects, start=1):
            lines.extend([
                "",
                f"### {idx}. [{d.get('severity', 'minor').upper()}] `{d.get('id')}` — `{d.get('fingerprint')}`",
                f"- **التصنيف:** `{d.get('category')}`",
                f"- **المباريات المختلفة:** `{', '.join(d.get('distinctGameIds') or [])}` (التكرار: `{d.get('occurrenceCount', 1)}`)",
                f"- **الملفات المتأثرة:** `{', '.join(d.get('affectedFiles') or [])}`",
                f"- **الفرضية الجذرية:** {d.get('rootCauseHypothesis')}",
                "- **الدليل القابل لإعادة الإنتاج:**",
                "```json",
                __import__("json").dumps(d.get("evidence") or {}, ensure_ascii=False, indent=2),
                "```",
            ])

    if constitution:
        lines.extend(["", "---", "", "## المرجع الدستوري الثابت", "", constitution])

    return "\n".join(lines) + "\n"


def emit_prompt_and_lock(
    state: Dict[str, Any],
    defects_store: Dict[str, Any],
    selected_defects: List[Dict[str, Any]],
    reason: str,
    commit_sha: Optional[str],
    analyzer_hash: str,
    send_telegram: bool = True,
) -> Dict[str, Any]:
    """Write `lab/prompts/latest_prompt.md`, send Telegram attachment, and lock `WAITING_FOR_UPDATE`."""
    now = utc_now_iso()
    cycle = int(state.get("updateCycle") or 0) + 1
    prompt_id = f"P-{cycle:03d}-{now[:10].replace('-', '')}"

    md = build_prompt_markdown(
        selected_defects=selected_defects,
        reason=reason,
        commit_sha=commit_sha,
        analyzer_hash=analyzer_hash,
        games_since_prompt=state.get("gamesSinceLastPrompt") or {},
        prompt_id=prompt_id,
    )
    atomic_write_text(LATEST_PROMPT_PATH, md)

    # Mark included defects as sent_in_prompt
    selected_ids = {d.get("id") for d in selected_defects}
    for d in defects_store.get("openDefects") or []:
        if d.get("id") in selected_ids and d.get("status") in ("open", "reopened"):
            d["status"] = "sent_in_prompt"
            d["sentGameCount"] = len(d.get("distinctGameIds") or [])

    history = list(defects_store.get("promptHistory") or [])
    history.append({
        "id": prompt_id,
        "sentAtUtc": now,
        "reason": reason,
        "defectsCount": len(selected_defects),
        "defectIds": [d.get("id") for d in selected_defects],
        "lockedCommitSha": commit_sha,
        "lockedAnalyzerHash": analyzer_hash,
    })
    defects_store["promptHistory"] = history[-50:]

    state["status"] = "WAITING_FOR_UPDATE"
    state["statusReason"] = f"تم إصدار البرومبت {prompt_id}: {reason}"
    state["lockedCommitSha"] = commit_sha
    state["lockedAnalyzerHash"] = analyzer_hash
    state["lockedAtUtc"] = now
    state["updateCycle"] = cycle
    state["lastPromptSent"] = {
        "id": prompt_id,
        "sentAtUtc": now,
        "defectsCount": len(selected_defects),
        "reason": reason,
    }
    state["gamesSinceLastPrompt"] = {
        "total": 0,
        "chesscom": 0,
        "lichess": 0,
        "stockfish": 0,
        "edgeCase": 0,
    }
    state["openDefectsCount"] = count_open_defects(defects_store)

    tg_ok = False
    tg_msg = "skipped"
    if send_telegram:
        caption = (
            f"ChessLab v6.0 — جاهز برومبت جديد ({prompt_id})\n"
            f"السبب: {reason}\n"
            f"عدد العيوب: {len(selected_defects)} | الحالة: WAITING_FOR_UPDATE\n"
            f"انسخ الملف المرفق إلى Google AI Studio ثم ارفع التحديث."
        )
        tg_ok, tg_msg = send_telegram_document(LATEST_PROMPT_PATH, caption)

    return {
        "promptId": prompt_id,
        "path": str(LATEST_PROMPT_PATH),
        "telegramOk": tg_ok,
        "telegramDetail": tg_msg,
    }
