"""Defect registry, escalation policy, sequential numeric prompt writer, and update-lock controller.

ChessLab v6.0 (rev 600):
- Escalates on:
  1. Any open `blocker` (`>= 1` distinct game).
  2. Any open `significant` appearing in `>= 2` distinct games.
  3. Batch of `>= 6` open distinct non-blocker defects.
  4. Manual `forcePromptRequested` from Telegram.
- Persistent sequential numeric naming: `lab/prompts/{promptSeq}.md` (`1.md`, `2.md`, `3.md`, ...).
  `promptSeq` lives in `state.json`, starts at 1, increments +1, and NEVER resets on updates.
- Writes `lab/prompts/latest_prompt.md` ONLY as a silent internal mirror (never exposed as user filename).
- Telegram attachment always uses exact numeric filename `{promptSeq}.md`.
- Includes side-by-side Analyzer vs Oracle comparison, game ratings/levels (`غير متوفر في اللقطة` when absent),
  auto-extracted code snippets with line numbers, root-cause family grouping, Oracle-first gate warnings,
  mandatory verification reminders (zero `|| true`), and optional zero-edit advisory AI notes placed ABOVE
  the programmatically protected raw evidence block.
"""

from __future__ import annotations

import hashlib
import json
import re
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from .ai_reviewer import call_advisory_ai
from .storage import (
    CONSTITUTION_PATH,
    LATEST_PROMPT_PATH,
    REPO_ROOT,
    atomic_write_text,
    count_open_defects,
    get_numbered_prompt_path,
    send_telegram_document,
    utc_now_iso,
)

MISSING_LABEL = "غير متوفر في اللقطة"

_CODE_SEARCH_TARGETS: Dict[str, List[Tuple[str, str]]] = {
    "oracle_verifier": [
        ("lab/core/oracle_verifier.py", "def _expected_class"),
        ("lab/core/oracle_verifier.py", "def compare_analyzer_with_oracle"),
    ],
    "fifty_move": [
        ("lab/core/oracle_verifier.py", "can_claim_fifty_moves"),
        ("lab/core/game_factory.py", "halfmove"),
    ],
    "mate": [
        ("lab/core/oracle_verifier.py", "if is_best:"),
        ("scripts/analyze_pgn.py", "def classify_move_v4"),
    ],
    "zero_loss": [
        ("scripts/analyze_pgn.py", "def classify_move_v4"),
        ("src/review/classifier.ts", "classifyMove"),
    ],
    "accuracy": [
        ("scripts/analyze_pgn.py", "def compute_calibrated_move_accuracy"),
        ("src/review/math.ts", "winPct"),
    ],
    "default": [
        ("scripts/analyze_pgn.py", "def classify_move_v4"),
        ("src/review/classifier.ts", "classifyMove"),
    ],
}


def _defect_id_from_fp(fingerprint: str) -> str:
    return "D-" + hashlib.sha1(fingerprint.encode("utf-8")).hexdigest()[:8].upper()


def _val_or_missing(val: Any) -> str:
    if val is None or val == "":
        return MISSING_LABEL
    if isinstance(val, list):
        return ", ".join(str(x) for x in val) if val else MISSING_LABEL
    return str(val)


def format_game_rating_summary(game_meta: Optional[Dict[str, Any]], ev: Optional[Dict[str, Any]] = None) -> str:
    """Format honest game ratings/levels strictly from snapshot fields without inventing values."""
    src_obj = game_meta if isinstance(game_meta, dict) else {}
    ev_obj = ev if isinstance(ev, dict) else {}

    source = src_obj.get("source") or ev_obj.get("source")
    time_control = src_obj.get("timeControl") or ev_obj.get("timeControl")
    category = src_obj.get("category") or ev_obj.get("category")
    rating = src_obj.get("rating") if src_obj.get("rating") is not None else ev_obj.get("rating")
    white_rating = src_obj.get("whiteRating") if src_obj.get("whiteRating") is not None else ev_obj.get("whiteRating")
    black_rating = src_obj.get("blackRating") if src_obj.get("blackRating") is not None else ev_obj.get("blackRating")
    halfmove = src_obj.get("halfmoveClock") if src_obj.get("halfmoveClock") is not None else ev_obj.get("halfmoveClock")
    ply = ev_obj.get("ply")

    parts = [f"المصدر: `{_val_or_missing(source)}`"]
    src_low = str(source or "").lower()
    if src_low == "stockfish":
        matchup = (
            f"{white_rating} vs {black_rating}"
            if (white_rating is not None and black_rating is not None)
            else _val_or_missing(rating)
        )
        parts.append(f"مستويات المواجهة: `{matchup}`")
    elif src_low == "edgecase":
        parts.append(f"الفئة: `{_val_or_missing(category)}`")
        parts.append(f"halfmoveClock: `{_val_or_missing(halfmove)}`")
        parts.append(f"ply: `{_val_or_missing(ply)}`")
    else:
        if white_rating is not None or black_rating is not None:
            parts.append(f"التصنيف (أبيض/أسود): `{_val_or_missing(white_rating)} / {_val_or_missing(black_rating)}`")
        else:
            parts.append(f"التصنيف: `{_val_or_missing(rating)}`")
        parts.append(f"التحكم بالوقت: `{_val_or_missing(time_control)}`")
    return " | ".join(parts)


def _extract_code_snippet(
    rel_path: str,
    symbol_hint: str,
    repo_root: Path = REPO_ROOT,
    radius_before: int = 4,
    radius_after: int = 18,
) -> Optional[Tuple[str, int, int, str]]:
    """Safely extract bounded source snippet with line numbers from the local repository."""
    if not rel_path or rel_path.startswith("/") or ".." in rel_path:
        return None
    full_path = (repo_root / rel_path).resolve()
    try:
        full_path.relative_to(repo_root.resolve())
    except ValueError:
        return None
    if not full_path.is_file():
        return None

    try:
        lines = full_path.read_text(encoding="utf-8", errors="replace").splitlines()
    except OSError:
        return None
    if not lines:
        return None

    hit_idx = -1
    hint = (symbol_hint or "").strip()
    if hint:
        for i, line in enumerate(lines):
            if hint in line:
                hit_idx = i
                break
    if hit_idx < 0:
        return None

    start = max(0, hit_idx - radius_before)
    end = min(len(lines), hit_idx + radius_after)
    numbered = "\n".join(f"{idx + 1}: {lines[idx]}" for idx in range(start, end))
    return rel_path, start + 1, end, numbered


def _classify_root_cause_family(defect: Dict[str, Any]) -> str:
    fp = str(defect.get("fingerprint") or "").lower()
    cat = str(defect.get("category") or "").lower()
    ev = defect.get("evidence") or {}
    san = str(ev.get("san") or "").strip()
    best_san = str(ev.get("oracleBestSan") or "").strip()
    actual = str(ev.get("actual") or ev.get("classification") or "").lower()
    expected = str(ev.get("expected") or "").lower()
    game_id = str(ev.get("gameId") or "").lower()

    if san and best_san and san == best_san and expected in ("blunder", "mistake", "inaccuracy"):
        return "بوابة المرجع — نقلة مثلى قبل فحص المات (is_best priority)"
    if "fifty_move" in game_id or "edge_fifty_move" in fp or "near_fifty" in fp or (
        expected == "good" and isinstance(ev.get("oracleWinLoss"), (int, float)) and float(ev["oracleWinLoss"]) >= 0.25
    ):
        return "بوابة المرجع — تقييد التعادل (قاعدة 50 نقلة / التكرار الثلاثي)"
    if "mate" in fp or "mate" in cat:
        return "تصنيف المات وانتقالات التقييم (allowed_mate / missed_mate / slower_mate)"
    if "zero" in fp or (
        ev.get("oracleWinLoss") == 0.0 and ev.get("oracleCpLossCapped") == 0.0 and actual in ("blunder", "mistake", "inaccuracy")
    ):
        return "تضخم الخسارة الصفرية (zero-loss vs best)"
    if "accuracy" in fp or "caps" in fp or "acpl" in fp:
        return "معادلات الدقة وCAPS والترتيب النسبي"
    if "vs_best" in fp:
        return "تباين تصنيف النقلة المثلى/الممتازة بين المحلل والمرجع"
    return "تباين عام في التصنيف أو التحقق"


def _detect_oracle_gate_warnings(defect: Dict[str, Any]) -> List[str]:
    """Flag contradictions where the requested/expected class contradicts objective numbers."""
    warnings: List[str] = []
    ev = defect.get("evidence") or {}
    expected = str(ev.get("expected") or "").strip().lower()
    owl = ev.get("oracleWinLoss")
    ocp = ev.get("oracleCpLossCapped")
    san = str(ev.get("san") or "").strip()
    best_san = str(ev.get("oracleBestSan") or "").strip()

    try:
        owl_f = float(owl) if owl is not None else None
    except (TypeError, ValueError):
        owl_f = None
    try:
        ocp_f = float(ocp) if ocp is not None else None
    except (TypeError, ValueError):
        ocp_f = None

    if expected == "miss" and owl_f is not None and owl_f < 0.01:
        warnings.append(
            f"تحذير بوابة المرجع: الطلب يصنّف النقلة `miss` لكن `oracleWinLoss={owl_f}` (< 0.01) — راجع المرجع قبل تعديل المحلل."
        )
    if expected in ("blunder", "mistake") and owl_f == 0.0 and ocp_f == 0.0:
        warnings.append(
            "تحذير بوابة المرجع: الطلب يصنّف النقلة `blunder/mistake` لكن الخسارة صفرية (`0.0 / 0.0`) — افحص أفق البحث و`oracle_verifier.py` أولاً."
        )
    if san and best_san and san == best_san and expected in ("blunder", "mistake", "inaccuracy"):
        warnings.append(
            f"تحذير بوابة المرجع: النقلة الملعوبة `{san}` مطابقة لأفضل نقلة محرك `oracleBestSan={best_san}` لكن المتوقع `{expected}` — تحقّق من ترتيب فحص `is_best` قبل المات في `oracle_verifier.py`."
        )
    if expected == "good" and owl_f is not None and owl_f >= 0.25:
        warnings.append(
            f"تحذير بوابة المرجع: المتوقع `good` رغم خسارة كبيرة `oracleWinLoss={owl_f}` — تحقّق من شروط التعادل الحقيقي (`can_claim_fifty_moves` / `is_repetition(3)`) في `oracle_verifier.py`."
        )
    return warnings


def _pick_snippets_for_defects(selected_defects: List[Dict[str, Any]], repo_root: Path = REPO_ROOT) -> List[Tuple[str, int, int, str]]:
    wanted_keys: List[str] = []
    for d in selected_defects:
        fp = str(d.get("fingerprint") or "").lower()
        ev = d.get("evidence") or {}
        san = str(ev.get("san") or "").strip()
        best_san = str(ev.get("oracleBestSan") or "").strip()
        if san and best_san and san == best_san:
            wanted_keys.append("oracle_verifier")
        elif "fifty_move" in str(ev.get("gameId") or "").lower() or "edge_fifty_move" in fp:
            wanted_keys.append("fifty_move")
        elif "mate" in fp:
            wanted_keys.append("mate")
        elif "accuracy" in fp or "caps" in fp:
            wanted_keys.append("accuracy")
        elif "vs_best" in fp:
            wanted_keys.append("zero_loss")
        else:
            wanted_keys.append("default")

    dedup_keys = list(dict.fromkeys(wanted_keys))[:3]
    out: List[Tuple[str, int, int, str]] = []
    seen_targets = set()
    for key in dedup_keys:
        for rel_path, hint in _CODE_SEARCH_TARGETS.get(key, []):
            tk = (rel_path, hint)
            if tk in seen_targets:
                continue
            seen_targets.add(tk)
            snip = _extract_code_snippet(rel_path, hint, repo_root=repo_root)
            if snip:
                out.append(snip)
            if len(out) >= 4:
                return out
    return out


def _generate_advisory_ai_block(
    selected_defects: List[Dict[str, Any]],
    config: Optional[Dict[str, Any]],
    cooldowns: Optional[Dict[str, float]],
    families: Dict[str, List[Dict[str, Any]]],
    gate_warnings: List[str],
) -> Tuple[Optional[str], str]:
    """Run zero-edit advisory roles (`oracle_trial`, `root_cause_plan`) via unified priority router."""
    if not config or not selected_defects:
        return None, "deterministic_only"

    compact_defects = []
    for d in selected_defects[:10]:
        ev = d.get("evidence") or {}
        compact_defects.append({
            "id": d.get("id"),
            "severity": d.get("severity"),
            "fingerprint": d.get("fingerprint"),
            "san": ev.get("san"),
            "oracleBestSan": ev.get("oracleBestSan"),
            "winLoss": ev.get("winLoss"),
            "cpLossCapped": ev.get("cpLossCapped"),
            "oracleWinLoss": ev.get("oracleWinLoss"),
            "oracleCpLossCapped": ev.get("oracleCpLossCapped"),
            "actual": ev.get("actual") or ev.get("classification"),
            "expected": ev.get("expected"),
            "mateEvent": ev.get("mateEvent"),
            "gameId": ev.get("gameId"),
        })

    prompt = (
        "أنت مستشار تشخيص قراءة فقط لمختبر شطرنج ChessLab v6.0 (يُمنع اقتراح تعديل تلقائي أو اختراع أي رقم غير موجود أدناه).\n"
        "قدّم قسمين مختصرين بالعربية الواضحة:\n"
        "1) **محاكمة المرجع (Oracle Trial):** هل العيب سببه `scripts/analyze_pgn.py` أم `lab/core/oracle_verifier.py` أم أفق البحث؟ استند حرفياً للأرقام المرفقة.\n"
        "2) **التشخيص الجذري المجمّع (Root-Cause Plan):** خطة قصيرة مرتبة حسب عائلة السبب الجذري دون لمس أي ملف سليم.\n"
        "إذا غاب رقم قل: غير متوفر في اللقطة.\n"
        f"Families: {json.dumps({k: [x.get('id') for x in v] for k, v in families.items()}, ensure_ascii=False)}\n"
        f"OracleWarnings: {json.dumps(gate_warnings, ensure_ascii=False)}\n"
        f"Defects: {json.dumps(compact_defects, ensure_ascii=False)}"
    )
    text, provider, _ = call_advisory_ai(prompt, config, cooldowns=cooldowns, max_output_tokens=850)
    if text:
        clean = re.sub(r"```+", "'''", text.strip())[:2400]
        return clean, provider
    return None, "deterministic_fallback"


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
            rank = {"minor": 1, "significant": 2, "blocker": 3}
            if rank.get(sev, 1) > rank.get(str(rec.get("severity") or "minor"), 1):
                rec["severity"] = sev
            if rec.get("status") == "verified_fixed":
                rec["status"] = "reopened"
            elif rec.get("status") == "sent_in_prompt" and len(dids) > int(rec.get("sentGameCount") or len(dids)):
                rec["status"] = "reopened"
            if d.get("evidence"):
                rec["evidence"] = d["evidence"]
                rec["lastGameId"] = game_id
                ev_list = list(rec.get("evidenceList") or [])
                ev_list.append(d["evidence"])
                rec["evidenceList"] = ev_list[-8:]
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
    last_game_meta: Optional[Dict[str, Any]] = None,
    config: Optional[Dict[str, Any]] = None,
    cooldowns: Optional[Dict[str, float]] = None,
    enable_ai_advisory: bool = False,
    repo_root: Path = REPO_ROOT,
) -> str:
    """Build the complete, self-contained fix prompt for Google AI Studio."""
    constitution = ""
    if CONSTITUTION_PATH.is_file():
        constitution = CONSTITUTION_PATH.read_text(encoding="utf-8").strip()

    families: Dict[str, List[Dict[str, Any]]] = {}
    all_warnings: List[str] = []
    for d in selected_defects:
        fam = _classify_root_cause_family(d)
        families.setdefault(fam, []).append(d)
        for w in _detect_oracle_gate_warnings(d):
            all_warnings.append(f"`{d.get('id')}`: {w}")

    ai_text: Optional[str] = None
    ai_provider = "deterministic_only"
    if enable_ai_advisory and config and selected_defects:
        ai_text, ai_provider = _generate_advisory_ai_block(
            selected_defects, config, cooldowns, families, all_warnings
        )

    lines: List[str] = [
        f"# برومبت إصلاح جذري — ChessLab v6.0 (`{prompt_id}.md`)",
        "",
        f"- **رقم البرومبت المتسلسل:** `{prompt_id}` (ملف: `lab/prompts/{prompt_id}.md`)",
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
        f"- **ملخص آخر مباراة مرصودة:** {format_game_rating_summary(last_game_meta)}",
        "",
        "## إلزاميات الإصلاح الدائمة",
        "1. أصلح السبب الجذري **وكافة الحالات المماثلة** داخل الملف المتأثر فقط بالكامل — لا ترقيع فردي.",
        "2. يُمنع لمس أي ملف سليم غير مرتبط بهذه العيوب أو لمس `lab/state/*` أو `lab/data/anchor83.sha256` أو `tuned_params.json`.",
        "3. احفظ العقود وأسماء الحقول المشتركة بين `scripts/analyze_pgn.py` و`src/review/*` و`lab/core/*`.",
        "4. أضف اختبار انحدار حتمي يعيد إنتاج كل عيب ويثبت إصلاحه قبل التسليم.",
        "5. بعد رفع التحديث إلى GitHub، يجب أن يتغير `analyzerHash` الفعلي لملفات المحلل حتى يقبل النظام استئناف الحلقة (تغيير `lab/state/*` وحده لا يكفي).",
        "",
    ]

    # Advisory AI section strictly ABOVE the programmatically protected raw evidence block
    if ai_text:
        lines.extend([
            f"## مراجعة استشارية (قراءة وتشخيص فقط — المصدر: `{ai_provider}`)",
            "",
            ai_text,
            "",
        ])
    elif enable_ai_advisory:
        lines.extend([
            "## مراجعة استشارية (بديل حتمي — لا تتوفر استجابة AI صالحة حالياً)",
            "- اعتمد بالكامل على بوابة المرجع ومقارنة الأدلة الخام المحمية أدناه دون اختراع أرقام.",
            "",
        ])

    if all_warnings:
        lines.extend(["## بوابة المرجع أولاً (Oracle-First Gate Warnings)"])
        for w in all_warnings:
            lines.append(f"- ⚠️ {w}")
        lines.append("")

    if families:
        lines.extend(["## تجميع العيوب حسب عائلة السبب الجذري"])
        for fam, members in families.items():
            ids_str = ", ".join(f"`{m.get('id')}`" for m in members)
            lines.append(f"- **{fam}** ({len(members)}): {ids_str}")
        lines.append("")

    snippets = _pick_snippets_for_defects(selected_defects, repo_root=repo_root)
    if snippets:
        lines.extend(["## مقتطفات الكود المشتبه بها تلقائياً (بأرقام الأسطر)"])
        for rel_path, s_line, e_line, code in snippets:
            lang = "typescript" if rel_path.endswith(".ts") else "python"
            lines.extend([
                f"### `{rel_path}` (الأسطر {s_line}–{e_line})",
                f"```{lang}",
                code,
                "```",
                "",
            ])

    lines.append(f"## الأدلة الخام المحمية برمجياً ({len(selected_defects)})")
    if not selected_defects:
        lines.append("\nلا توجد عيوب مفتوحة مسجلة حالياً — تم توليد هذا التقرير بطلب يدوي لمراجعة الحالة الحالية.")
    else:
        for idx, d in enumerate(selected_defects, start=1):
            ev = d.get("evidence") or {}
            lines.extend([
                "",
                f"### {idx}. [{d.get('severity', 'minor').upper()}] `{d.get('id')}` — `{d.get('fingerprint')}`",
                f"- **التصنيف:** `{d.get('category')}` | **عائلة السبب:** {_classify_root_cause_family(d)}",
                f"- **المباريات المختلفة:** `{', '.join(d.get('distinctGameIds') or [])}` (التكرار: `{d.get('occurrenceCount', 1)}`)",
                f"- **تفاصيل المباراة / التصنيف:** {format_game_rating_summary(None, ev)}",
                f"- **الملفات المتأثرة:** `{', '.join(d.get('affectedFiles') or [])}`",
                f"- **الفرضية الجذرية:** {d.get('rootCauseHypothesis')}",
                "- **مقارنة المحلل مقابل المرجع جنباً إلى جنب:**",
                "| الحقل | المحلل (Analyzer) | المرجع (Oracle) |",
                "| --- | --- | --- |",
                f"| التصنيف | `{_val_or_missing(ev.get('actual') or ev.get('classification'))}` | `{_val_or_missing(ev.get('expected'))}` |",
                f"| التقييم قبل/بعد | `{_val_or_missing(ev.get('analyzerEvalBefore') if ev.get('analyzerEvalBefore') is not None else ev.get('evalBefore'))}` / `{_val_or_missing(ev.get('analyzerEvalAfter') if ev.get('analyzerEvalAfter') is not None else ev.get('evalAfter'))}` | `{_val_or_missing(ev.get('oracleEvalBefore'))}` / `{_val_or_missing(ev.get('oracleEvalAfter'))}` |",
                f"| winLoss | `{_val_or_missing(ev.get('winLoss'))}` | `{_val_or_missing(ev.get('oracleWinLoss'))}` |",
                f"| cpLossCapped | `{_val_or_missing(ev.get('cpLossCapped'))}` | `{_val_or_missing(ev.get('oracleCpLossCapped'))}` |",
                f"| العمق / المات | `depth={_val_or_missing(ev.get('analyzerDepth') if ev.get('analyzerDepth') is not None else ev.get('depth'))}` / `mateEvent={_val_or_missing(ev.get('mateEvent'))}` / `mateIn={_val_or_missing(ev.get('analyzerMateIn') if ev.get('analyzerMateIn') is not None else ev.get('mateIn'))}` | `oracleBestSan={_val_or_missing(ev.get('oracleBestSan'))}` / `oracleMateIn={_val_or_missing(ev.get('oracleMateIn'))}` / `oraclePv={_val_or_missing(ev.get('oraclePv'))}` |",
                "- **الدليل الكامل القابل لإعادة الإنتاج (JSON):**",
                "```json",
                json.dumps(ev, ensure_ascii=False, indent=2),
                "```",
            ])

    lines.extend([
        "",
        "## تذكير إلزامي قبل التسليم (ممنوع استخدام `|| true`)",
        "1. شغّل `python3 scripts/golden_test.py` و`python3 scripts/benchmark_runner.py` (بدون `|| true`) ووثّق النتيجة الصريحة.",
        "2. زامن الحزمة `src/components/lab/labBundle.ts` و`src/components/lab/workflowTemplates.ts` (و`src/review/backendBundle.ts` عند تعديل أي من ملفات الخلفية السبعة) تطابقاً بايت ببايت.",
        "3. تحقّق من بقاء `lab/state/{control,state,defects,seen_hashes}.json` و`lab/data/anchor83.sha256` و`tuned_params.json` محمية دون لمس.",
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
    config: Optional[Dict[str, Any]] = None,
    cooldowns: Optional[Dict[str, float]] = None,
    last_game_meta: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """Write `lab/prompts/{promptSeq}.md` (+ silent internal mirror), send `{promptSeq}.md` to Telegram, and lock."""
    now = utc_now_iso()
    cycle = int(state.get("updateCycle") or 0) + 1
    prompt_seq = int(state.get("promptSeq") or 0) + 1
    prompt_id = str(prompt_seq)
    numbered_path = get_numbered_prompt_path(prompt_seq)

    md = build_prompt_markdown(
        selected_defects=selected_defects,
        reason=reason,
        commit_sha=commit_sha,
        analyzer_hash=analyzer_hash,
        games_since_prompt=state.get("gamesSinceLastPrompt") or {},
        prompt_id=prompt_id,
        last_game_meta=last_game_meta or state.get("lastGame"),
        config=config,
        cooldowns=cooldowns,
        enable_ai_advisory=bool(config),
    )
    # Write sequential numbered prompt AND silent internal mirror
    atomic_write_text(numbered_path, md)
    atomic_write_text(LATEST_PROMPT_PATH, md)

    selected_ids = {d.get("id") for d in selected_defects}
    for d in defects_store.get("openDefects") or []:
        if d.get("id") in selected_ids and d.get("status") in ("open", "reopened"):
            d["status"] = "sent_in_prompt"
            d["sentGameCount"] = len(d.get("distinctGameIds") or [])

    history = list(defects_store.get("promptHistory") or [])
    history.append({
        "id": prompt_id,
        "promptSeq": prompt_seq,
        "filename": f"{prompt_seq}.md",
        "sentAtUtc": now,
        "reason": reason,
        "defectsCount": len(selected_defects),
        "defectIds": [d.get("id") for d in selected_defects],
        "lockedCommitSha": commit_sha,
        "lockedAnalyzerHash": analyzer_hash,
    })
    defects_store["promptHistory"] = history[-50:]

    state["status"] = "WAITING_FOR_UPDATE"
    state["statusReason"] = f"تم إصدار البرومبت {prompt_seq}.md: {reason}"
    state["lockedCommitSha"] = commit_sha
    state["lockedAnalyzerHash"] = analyzer_hash
    state["lockedAtUtc"] = now
    state["updateCycle"] = cycle
    state["promptSeq"] = prompt_seq
    state["lastPromptSent"] = {
        "id": prompt_id,
        "promptSeq": prompt_seq,
        "filename": f"{prompt_seq}.md",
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
            f"ChessLab v6.0 — جاهز برومبت جديد ({prompt_seq}.md)\n"
            f"السبب: {reason}\n"
            f"عدد العيوب: {len(selected_defects)} | الحالة: WAITING_FOR_UPDATE\n"
            f"انسخ الملف المرفق ({prompt_seq}.md) إلى Google AI Studio ثم ارفع التحديث."
        )
        tg_ok, tg_msg = send_telegram_document(numbered_path, caption)

    return {
        "promptId": prompt_id,
        "promptSeq": prompt_seq,
        "filename": f"{prompt_seq}.md",
        "path": str(numbered_path),
        "mirrorPath": str(LATEST_PROMPT_PATH),
        "telegramOk": tg_ok,
        "telegramDetail": tg_msg,
    }
