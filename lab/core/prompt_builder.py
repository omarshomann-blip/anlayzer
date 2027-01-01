"""Defect registry, escalation policy, sequential numeric prompt writer, and update-lock controller.

ChessLab dynamic escalation rules (version read from lab/config.json):
- Escalates on:
  1. Any open `blocker` (`>= 1` distinct game).
  2. Any open `significant` appearing in `>= 5` distinct games (configurable via `escalation.significantRepeatGames`).
  3. Batch of `>= 6` open distinct non-blocker defects.
  4. Manual `forcePromptRequested` from Telegram.
- Uncapped defect batching when escalating: emits ALL open/reopened eligible defects in a single `N.md`.
- Persistent sequential numeric naming: `lab/prompts/{promptSeq}.md` (`1.md`, `2.md`, `3.md`, ...).
  `promptSeq` lives in `state.json`, starts at 1, increments +1, and NEVER resets on updates.
- Writes `lab/prompts/latest_prompt.md` ONLY as a silent internal mirror (never exposed as user filename).
- Telegram attachment always uses exact numeric filename `{promptSeq}.md`.
- Includes:
  - Unified `%` units in side-by-side Analyzer vs Oracle comparison tables (raw JSON values untouched).
  - Exact field mapping (`analyzerWinLoss`, `analyzerCpLoss`, `analyzerEvalBefore/After`, `analyzerDepth`, `oracleEvalBefore/After`, `oracleDepth`).
  - Synced `rootCauseHypothesis` derived from latest attached evidence (separating optional `أول رصد`).
  - AST-based (Python) and brace-balanced (TypeScript) real function-body code snippets.
  - Strict advisory AI validation (rejects truncated/contradictory prose with explicit skip reason).
  - Pre-flight Completeness Gate (`validate_prompt_completeness`) before writing/sending `N.md`.
"""

from __future__ import annotations

import ast
import hashlib
import json
import math
import re
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from .ai_reviewer import (
    call_advisory_ai,
    fact_check_advisory_sentences,
    is_truncated_advisory_text,
    validate_advisory_text,
)
from .oracle_verifier import is_canonical_expected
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

_CORE_CLASSIFICATION_ANALYZER_NUMS = ("analyzerWinLoss", "winLoss")
_CORE_CLASSIFICATION_ANALYZER_CP = ("analyzerCpLoss", "cpLoss", "cpLossCapped")
_CORE_CLASSIFICATION_ORACLE_NUMS = ("oracleWinLoss",)
_CORE_CLASSIFICATION_ORACLE_CP = ("oracleCpLossCapped",)


def is_legacy_or_incomplete_defect(defect: Dict[str, Any]) -> Tuple[bool, List[str]]:
    """Classify legacy/incomplete/non-canonical defects at read/render time WITHOUT deleting `defects.json`."""
    reasons: List[str] = []
    if not isinstance(defect, dict):
        return True, ["invalid_defect_object"]
    ev = defect.get("evidence") if isinstance(defect.get("evidence"), dict) else {}
    cat = str(defect.get("category") or "").strip().lower()
    fp = str(defect.get("fingerprint") or "").strip()
    field = str(ev.get("field") or "").strip() or None
    expected = ev.get("expected")

    if fp.upper().startswith("ERR_") or cat == "logic_error":
        reasons.append("non_deterministic_ai_legacy_defect")

    if expected is not None and str(expected).strip() != "":
        if not is_canonical_expected(expected, field=field):
            reasons.append("non_canonical_expected")

    if cat == "classification_mismatch":
        san = str(ev.get("san") or "").strip()
        if not san:
            reasons.append("missing_san")
        has_a_wl = _first_non_none(ev.get("analyzerWinLoss"), ev.get("winLoss")) is not None
        has_a_cp = _first_non_none(ev.get("analyzerCpLoss"), ev.get("cpLoss"), ev.get("cpLossCapped")) is not None
        has_o_wl = ev.get("oracleWinLoss") is not None
        has_o_cp = ev.get("oracleCpLossCapped") is not None
        has_a_depth = _first_non_none(ev.get("analyzerDepth"), ev.get("depth"), ev.get("depthBefore")) is not None
        has_o_depth = ev.get("oracleDepth") is not None
        if not (has_a_wl and has_a_cp and has_o_wl and has_o_cp and has_a_depth and has_o_depth):
            reasons.append("missing_core_comparison_numbers")

    return (len(reasons) > 0), reasons


def _hash_game_ids(defect: Dict[str, Any], analyzer_hash: Optional[str]) -> List[str]:
    """Return distinct game IDs observed strictly under `analyzer_hash` (safe fallback when absent)."""
    if not analyzer_hash:
        return [str(g) for g in (defect.get("distinctGameIds") or []) if g]
    hmap = defect.get("hashGameIds")
    if isinstance(hmap, dict):
        return [str(g) for g in (hmap.get(analyzer_hash) or []) if g]
    # Legacy defects created before per-hash tracking do NOT count toward the current analyzerHash's 5-game bar
    return []

_CODE_SEARCH_TARGETS: Dict[str, List[Tuple[str, str]]] = {
    "oracle_verifier": [
        ("lab/core/oracle_verifier.py", "def classify_from_win_loss"),
        ("lab/core/oracle_verifier.py", "def compare_analyzer_with_oracle"),
    ],
    "best_penalized": [
        ("scripts/analyze_pgn.py", "def compute_move_win_and_cp_loss_v4"),
        ("scripts/analyze_pgn.py", "def classify_move_v4_with_rule"),
        ("src/review/classifier.ts", "export function classifyMoveDeterministically"),
    ],
    "fifty_move": [
        ("lab/core/oracle_verifier.py", "def classify_from_win_loss"),
        ("lab/core/game_factory.py", "def _pick_edge_case_game"),
    ],
    "mate": [
        ("lab/core/oracle_verifier.py", "def compute_safe_delta"),
        ("scripts/analyze_pgn.py", "def classify_move_v4_with_rule"),
    ],
    "miss_threshold": [
        ("scripts/analyze_pgn.py", "def classify_move_v4_with_rule"),
        ("src/review/classifier.ts", "export function classifyMoveDeterministically"),
        ("lab/core/oracle_verifier.py", "def classify_from_win_loss"),
    ],
    "eval_depth_gap": [
        ("scripts/analyze_pgn.py", "def compute_move_win_and_cp_loss_v4"),
        ("lab/core/oracle_verifier.py", "def compare_analyzer_with_oracle"),
    ],
    "zero_loss": [
        ("scripts/analyze_pgn.py", "def classify_move_v4_with_rule"),
        ("src/review/classifier.ts", "export function classifyMoveDeterministically"),
    ],
    "accuracy": [
        ("scripts/analyze_pgn.py", "def compute_calibrated_move_accuracy"),
        ("src/review/math.ts", "winPct"),
    ],
    "default": [
        ("scripts/analyze_pgn.py", "def classify_move_v4_with_rule"),
        ("scripts/analyzer_core/classifier.py", "def classify_move_v4_with_rule"),
        ("src/review/classifier.ts", "export function classifyMoveDeterministically"),
        ("lab/core/oracle_verifier.py", "def compare_analyzer_with_oracle"),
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


def _first_non_none(*vals: Any) -> Any:
    for v in vals:
        if v is not None and v != "":
            return v
    return None


def _to_float_or_none(val: Any) -> Optional[float]:
    if val is None or isinstance(val, bool) or val == "":
        return None
    try:
        f = float(val)
        return f if math.isfinite(f) else None
    except (TypeError, ValueError):
        return None


def format_win_loss_pct(val: Any, is_oracle_ratio: bool = False) -> str:
    """Format winLoss consistently as percentage (%) without mutating raw JSON."""
    f = _to_float_or_none(val)
    if f is None:
        return MISSING_LABEL
    if is_oracle_ratio and 0.0 <= abs(f) <= 1.0:
        pct = f * 100.0
    else:
        pct = f
    return f"{pct:.2f}%"


def format_game_rating_summary(game_meta: Optional[Dict[str, Any]], ev: Optional[Dict[str, Any]] = None) -> str:
    """Format honest game ratings/levels strictly from snapshot fields without inventing values."""
    src_obj = game_meta if isinstance(game_meta, dict) else {}
    ev_obj = ev if isinstance(ev, dict) else {}

    source = _first_non_none(ev_obj.get("source"), src_obj.get("source"))
    time_control = _first_non_none(ev_obj.get("timeControl"), src_obj.get("timeControl"))
    category = _first_non_none(ev_obj.get("category"), src_obj.get("category"))
    rating_band = _first_non_none(ev_obj.get("ratingBand"), src_obj.get("ratingBand"))
    rating = _first_non_none(ev_obj.get("rating"), src_obj.get("rating"))
    white_rating = _first_non_none(ev_obj.get("whiteRating"), src_obj.get("whiteRating"))
    black_rating = _first_non_none(ev_obj.get("blackRating"), src_obj.get("blackRating"))
    halfmove = _first_non_none(ev_obj.get("halfmoveClock"), src_obj.get("halfmoveClock"))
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
    if rating_band:
        parts.append(f"النطاق: `{rating_band}`")
    return " | ".join(parts)


def _lab_version_label(config: Optional[Dict[str, Any]] = None) -> str:
    """Return dynamic ChessLab version label (e.g. 'v7.0') read from config / lab/config.json."""
    ver = ""
    if isinstance(config, dict):
        ver = str(config.get("schemaVersion") or "").strip()
    if not ver:
        cfg_path = Path(__file__).resolve().parents[1] / "config.json"
        if cfg_path.is_file():
            try:
                loaded = json.loads(cfg_path.read_text(encoding="utf-8"))
                ver = str(loaded.get("schemaVersion") or "").strip()
            except Exception:
                ver = ""
    if not ver:
        ver = "8.0"
    return ver if ver.startswith("v") else f"v{ver}"


def _pick_python_governing_branch(
    func_node: ast.AST,
    target_rule_code: Optional[str],
    actual_cls: Optional[str],
    expected_cls: Optional[str],
    extra_tokens: Optional[List[str]] = None,
) -> Optional[ast.If]:
    """Find the narrowest `if` AST node matching ruleCode, mate tokens, or actual/expected class."""
    extras = [str(x).strip().lower() for x in (extra_tokens or []) if x and str(x).strip()]
    tokens = [t.strip().lower() for t in (target_rule_code, actual_cls, expected_cls) if t and str(t).strip()] + extras
    if not tokens:
        return None
    best_node: Optional[ast.If] = None
    best_score = 0
    best_span = 10**9
    for node in ast.walk(func_node):
        if not isinstance(node, ast.If):
            continue
        start_l = node.lineno
        end_l = getattr(node, "end_lineno", start_l)
        span = end_l - start_l + 1
        if span > 120:
            continue
        seg = ast.unparse(node) if hasattr(ast, "unparse") else ""
        low = seg.lower()
        score = 0
        if target_rule_code and str(target_rule_code).lower() in low:
            score += 10
        for ext in extras:
            if ext in low:
                score += 6
        if actual_cls and (f'"{actual_cls.lower()}"' in low or f"'{actual_cls.lower()}'" in low):
            score += 3
        if expected_cls and (f'"{expected_cls.lower()}"' in low or f"'{expected_cls.lower()}'" in low):
            score += 2
        if score > best_score or (score == best_score and score > 0 and span < best_span):
            best_score = score
            best_span = span
            best_node = node
    return best_node if best_score > 0 else None


def _extract_python_ast_snippet(
    rel_path: str,
    lines: List[str],
    source: str,
    symbol_hint: str,
    max_lines: int = 120,
    target_rule_code: Optional[str] = None,
    actual_cls: Optional[str] = None,
    expected_cls: Optional[str] = None,
    extra_tokens: Optional[List[str]] = None,
) -> Optional[Tuple[str, int, int, str]]:
    """Extract real Python governing conditional branch or concise function body via AST."""
    hint_clean = (symbol_hint or "").strip()
    func_name = ""
    m = re.match(r"^(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)", hint_clean)
    if m:
        func_name = m.group(1)

    try:
        tree = ast.parse(source)
    except SyntaxError:
        return None

    target_node: Optional[ast.AST] = None
    if func_name:
        for node in ast.walk(tree):
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name == func_name:
                target_node = node
                break
    if target_node is None and hint_clean:
        hit_lineno = -1
        for i, line in enumerate(lines, start=1):
            if hint_clean in line:
                hit_lineno = i
                break
        if hit_lineno > 0:
            best_span = 10**9
            for node in ast.walk(tree):
                if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                    end_l = getattr(node, "end_lineno", node.lineno)
                    if node.lineno <= hit_lineno <= end_l and (end_l - node.lineno) < best_span:
                        target_node = node
                        best_span = end_l - node.lineno

    if target_node is None:
        return None

    s_line = target_node.lineno  # 1-indexed
    e_line = getattr(target_node, "end_lineno", s_line)

    # Prefer the governing conditional branch inside long functions without dropping its body
    if (e_line - s_line + 1) > max_lines:
        branch = _pick_python_governing_branch(
            target_node, target_rule_code, actual_cls, expected_cls, extra_tokens=extra_tokens
        )
        if branch is not None:
            b_start = max(s_line, branch.lineno - 3)
            b_end = min(e_line, getattr(branch, "end_lineno", branch.lineno) + 3)
            rows: List[str] = [f"{s_line}: {lines[s_line - 1]}"]
            if b_start > s_line + 1:
                rows.append(f"... (الفرع الحاكم داخل `{getattr(target_node, 'name', func_name)}` أسطر {b_start}–{b_end}) ...")
            rows.extend(f"{ln}: {lines[ln - 1]}" for ln in range(b_start, b_end + 1))
            return rel_path, b_start, b_end, "\n".join(rows)

        # Fallback: locate the first matching keyword line inside the function and center around it
        search_toks = [t.strip().lower() for t in (extra_tokens or []) if t and str(t).strip()]
        if target_rule_code:
            search_toks.insert(0, str(target_rule_code).lower())
        match_line: Optional[int] = None
        for ln in range(s_line, e_line + 1):
            low_l = lines[ln - 1].lower()
            if any(tok in low_l for tok in search_toks):
                match_line = ln
                break
        if match_line is not None:
            half = max(20, max_lines // 2)
            w_start = max(s_line, match_line - half)
            w_end = min(e_line, match_line + half)
            rows = [f"{s_line}: {lines[s_line - 1]}"] if w_start > s_line else []
            if w_start > s_line + 1:
                rows.append(f"... (نافذة مركّزة حول السطر {match_line} داخل `{getattr(target_node, 'name', func_name)}`) ...")
            rows.extend(f"{ln}: {lines[ln - 1]}" for ln in range(w_start, w_end + 1))
            return rel_path, w_start, w_end, "\n".join(rows)

        # Final bounded slice from start of function (keeps contiguous logic intact)
        w_end = min(e_line, s_line + max_lines - 1)
        numbered = "\n".join(f"{ln}: {lines[ln - 1]}" for ln in range(s_line, w_end + 1))
        return rel_path, s_line, w_end, numbered

    numbered = "\n".join(f"{ln}: {lines[ln - 1]}" for ln in range(s_line, e_line + 1))
    return rel_path, s_line, e_line, numbered


def _find_ts_enclosing_branch(
    lines: List[str],
    func_start: int,
    func_end: int,
    target_rule_code: Optional[str],
    actual_cls: Optional[str],
    expected_cls: Optional[str],
    extra_tokens: Optional[List[str]] = None,
) -> Optional[Tuple[int, int]]:
    """Find the narrowest brace-matched `if (...) { ... }` block matching ruleCode or actual/expected class."""
    candidates: List[Tuple[str, int]] = []
    if target_rule_code:
        candidates.append((str(target_rule_code).lower(), 10))
    for ext in (extra_tokens or []):
        if ext and str(ext).strip():
            candidates.append((str(ext).strip().lower(), 6))
    if actual_cls:
        candidates.append((f'"{actual_cls.lower()}"', 3))
        candidates.append((f"'{actual_cls.lower()}'", 3))
    if expected_cls:
        candidates.append((f'"{expected_cls.lower()}"', 2))
        candidates.append((f"'{expected_cls.lower()}'", 2))
    if not candidates:
        return None

    best_hit: Optional[int] = None
    best_score = 0
    for i in range(func_start, func_end + 1):
        low = lines[i].lower()
        score = sum(w for tok, w in candidates if tok in low)
        if score > best_score:
            best_score = score
            best_hit = i
    if best_hit is None:
        return None

    # Walk backwards to nearest enclosing `if (` or `else if (`
    branch_start = best_hit
    for j in range(best_hit, max(func_start, best_hit - 18) - 1, -1):
        st = lines[j].strip()
        if st.startswith(("if (", "if(", "} else if", "else if", "else {")):
            branch_start = j
            break

    brace_depth = 0
    seen_open = False
    branch_end = min(func_end, best_hit + 10)
    for j in range(branch_start, func_end + 1):
        code_part = lines[j].split("//", 1)[0]
        for ch in code_part:
            if ch == "{":
                brace_depth += 1
                seen_open = True
            elif ch == "}" and seen_open:
                brace_depth -= 1
                if brace_depth == 0:
                    branch_end = j
                    break
        if seen_open and brace_depth == 0:
            break
    if (branch_end - branch_start + 1) > 45:
        b_s = max(func_start, best_hit - 6)
        b_e = min(func_end, best_hit + 10)
        return b_s, b_e
    return branch_start, branch_end


def _extract_ts_brace_snippet(
    rel_path: str,
    lines: List[str],
    symbol_hint: str,
    max_lines: int = 120,
    target_rule_code: Optional[str] = None,
    actual_cls: Optional[str] = None,
    expected_cls: Optional[str] = None,
    extra_tokens: Optional[List[str]] = None,
) -> Optional[Tuple[str, int, int, str]]:
    """Extract real TypeScript governing conditional branch or brace-balanced function body."""
    hint = (symbol_hint or "").strip()
    hit_idx = -1
    if hint:
        for i, line in enumerate(lines):
            if hint in line:
                hit_idx = i
                break
    if hit_idx < 0:
        return None

    brace_depth = 0
    seen_open = False
    end_idx = min(len(lines) - 1, hit_idx + max_lines - 1)
    for i in range(hit_idx, len(lines)):
        code_part = lines[i].split("//", 1)[0]
        for ch in code_part:
            if ch == "{":
                brace_depth += 1
                seen_open = True
            elif ch == "}" and seen_open:
                brace_depth -= 1
                if brace_depth == 0:
                    end_idx = i
                    break
        if seen_open and brace_depth == 0:
            break

    s_line = hit_idx + 1
    e_line = end_idx + 1
    if (e_line - s_line + 1) > max_lines:
        branch = _find_ts_enclosing_branch(
            lines, hit_idx, end_idx, target_rule_code, actual_cls, expected_cls, extra_tokens=extra_tokens
        )
        if branch is not None:
            b_s, b_e = branch[0] + 1, branch[1] + 1
            rows: List[str] = [f"{s_line}: {lines[s_line - 1]}"]
            if b_s > s_line + 1:
                rows.append(f"... (الفرع الحاكم داخل `{hint}` أسطر {b_s}–{b_e}) ...")
            rows.extend(f"{ln}: {lines[ln - 1]}" for ln in range(b_s, b_e + 1))
            return rel_path, b_s, b_e, "\n".join(rows)

        w_end = min(e_line, s_line + max_lines - 1)
        numbered = "\n".join(f"{ln}: {lines[ln - 1]}" for ln in range(s_line, w_end + 1))
        return rel_path, s_line, w_end, numbered

    numbered = "\n".join(f"{ln}: {lines[ln - 1]}" for ln in range(s_line, e_line + 1))
    return rel_path, s_line, e_line, numbered


def _extract_code_snippet(
    rel_path: str,
    symbol_hint: str,
    repo_root: Path = REPO_ROOT,
    radius_before: int = 4,
    radius_after: int = 18,
    target_rule_code: Optional[str] = None,
    actual_cls: Optional[str] = None,
    expected_cls: Optional[str] = None,
    extra_tokens: Optional[List[str]] = None,
) -> Optional[Tuple[str, int, int, str]]:
    """Safely extract real governing branch or function body snippet with line numbers."""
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
        source = full_path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return None
    lines = source.splitlines()
    if not lines:
        return None

    if rel_path.endswith(".py"):
        ast_snip = _extract_python_ast_snippet(
            rel_path,
            lines,
            source,
            symbol_hint,
            target_rule_code=target_rule_code,
            actual_cls=actual_cls,
            expected_cls=expected_cls,
            extra_tokens=extra_tokens,
        )
        if ast_snip is not None:
            return ast_snip
    elif rel_path.endswith((".ts", ".tsx", ".js")):
        ts_snip = _extract_ts_brace_snippet(
            rel_path,
            lines,
            symbol_hint,
            target_rule_code=target_rule_code,
            actual_cls=actual_cls,
            expected_cls=expected_cls,
            extra_tokens=extra_tokens,
        )
        if ts_snip is not None:
            return ts_snip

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
    div_type = str(ev.get("divergenceType") or "").lower()

    if cat in ("invalid_input", "pgn_invalid") or fp.startswith("invalid_input:") or "empty_pgn" in fp or "invalid_fen" in fp:
        return "مدخلات شطرنجية غير صالحة (empty_pgn / invalid_fen / invalid_input)"
    if cat in ("analyzer_crash", "analyzer_missing", "analyzer_schema") or fp.startswith("analyzer_exit_nonzero") or fp in ("analyzer_timeout", "analyzer_spawn_error"):
        return "أخطاء تشغيل أو انهيار عملية المحلل (analyzer_crash / exit_nonzero)"
    if div_type == "best_move_penalized" or "best_move_penalized" in fp or (
        san and best_san and san == best_san and expected in ("best", "excellent", "brilliant", "great")
        and actual in ("inaccuracy", "mistake", "blunder", "miss")
    ):
        return "معاقبة أفضل نقلة محرك (bestMove == san penalized)"
    if div_type == "oracle_best_move_flagged" or "best_move_flagged" in fp or (
        san and best_san and san == best_san and expected in ("blunder", "mistake", "inaccuracy")
    ):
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
    if div_type == "eval_depth_gap" or fp.startswith("oracle_eval_gap:"):
        return "تباين عمق البحث والتقييم بين المحلل والمرجع (eval/depth gap)"
    if fp.startswith("oracle_cls_gap:"):
        if "miss_vs_" in fp or "_vs_miss" in fp or actual == "miss" or expected == "miss":
            return "عتبات تصنيف الفرص الضائعة (miss vs inaccuracy/mistake)"
        if "vs_best" in fp:
            return "تباين تصنيف النقلة المثلى/الممتازة بين المحلل والمرجع"
        return "تباين عتبات تصنيف النقلات بين المحلل والمرجع (oracle_cls_gap)"
    if ("accuracy" in fp or "caps" in fp or "acpl" in fp or cat in ("accuracy", "caps", "acpl")):
        return "معادلات الدقة وCAPS والترتيب النسبي"
    if "miss_vs_" in fp or "_vs_miss" in fp or actual == "miss" or expected == "miss":
        return "عتبات تصنيف الفرص الضائعة (miss vs inaccuracy/mistake)"
    if "vs_best" in fp:
        return "تباين تصنيف النقلة المثلى/الممتازة بين المحلل والمرجع"
    return "تباين عام في التصنيف أو التحقق"


def _detect_oracle_gate_warnings(defect: Dict[str, Any]) -> List[str]:
    """Flag contradictions where the requested/expected class contradicts objective numbers."""
    warnings: List[str] = []
    ev = defect.get("evidence") or {}
    expected = str(ev.get("expected") or "").strip().lower()
    actual = str(ev.get("actual") or ev.get("classification") or "").strip().lower()
    owl_f = _to_float_or_none(ev.get("oracleWinLoss"))
    ocp_f = _to_float_or_none(ev.get("oracleCpLossCapped"))
    san = str(ev.get("san") or "").strip()
    best_san = str(ev.get("oracleBestSan") or "").strip()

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
    if san and best_san and san == best_san and expected == "best" and actual in ("inaccuracy", "mistake", "blunder", "miss"):
        warnings.append(
            f"تنبيه المحلل: النقلة `{san}` مطابقة لـ `oracleBestSan={best_san}` (`oracleWinLoss={format_win_loss_pct(owl_f, True)}`) لكن المحلل عاقبها بتصنيف `{actual}` — افحص اختيار `bestMove` وعمق البحث في `scripts/analyze_pgn.py`."
        )
    if expected == "good" and owl_f is not None and owl_f >= 0.25:
        warnings.append(
            f"تحذير بوابة المرجع: المتوقع `good` رغم خسارة كبيرة `oracleWinLoss={owl_f}` — تحقّق من شروط التعادل الحقيقي (`can_claim_fifty_moves` / `is_repetition(3)`) في `oracle_verifier.py`."
        )
    return warnings


def _build_synced_hypothesis(defect: Dict[str, Any]) -> str:
    """Always align the displayed rootCauseHypothesis with the latest attached evidence."""
    ev = defect.get("evidence") or {}
    orig = str(defect.get("rootCauseHypothesis") or "").strip()
    ply = ev.get("ply")
    san = str(ev.get("san") or "").strip()
    actual = _first_non_none(ev.get("actual"), ev.get("classification"))
    expected = ev.get("expected")
    best_san = str(ev.get("oracleBestSan") or "").strip()

    # Check if existing hypothesis references a stale ply/san from an older occurrence
    if ply is not None and san:
        stale_ply_match = re.search(r"ply\s+(\d+)", orig)
        has_stale_ply = bool(stale_ply_match and int(stale_ply_match.group(1)) != int(ply))
        has_stale_san = bool(re.search(r"النقلة\s+([^\s:]+)", orig) and san not in orig)
        if orig and not has_stale_ply and not has_stale_san:
            return orig
        if best_san and san == best_san and str(expected).lower() == "best":
            return (
                f"النقلة {san} عند ply {ply} مطابقة لأفضل نقلة محرك (oracleBestSan={best_san}، "
                f"oracleWinLoss={format_win_loss_pct(ev.get('oracleWinLoss'), True)}) لكن المحلل أعطاها {actual} "
                f"({format_win_loss_pct(_first_non_none(ev.get('analyzerWinLoss'), ev.get('winLoss')), False)} / "
                f"{_val_or_missing(_first_non_none(ev.get('analyzerCpLoss'), ev.get('cpLossCapped')))}cp)."
            )
        return (
            f"اختلاف تصنيف النقلة {san} عند ply {ply}: المحلل أعطى {actual} "
            f"({format_win_loss_pct(_first_non_none(ev.get('analyzerWinLoss'), ev.get('winLoss')), False)}) "
            f"بينما Oracle العميق أعطى {expected} "
            f"({format_win_loss_pct(ev.get('oracleWinLoss'), True)}، أفضل نقلة: {best_san or MISSING_LABEL})."
        )
    return orig or MISSING_LABEL


def _pick_snippets_for_defects(selected_defects: List[Dict[str, Any]], repo_root: Path = REPO_ROOT) -> List[Tuple[str, int, int, str]]:
    wanted_items: List[Tuple[str, Optional[str], Optional[str], Optional[str], List[str]]] = []
    for d in selected_defects:
        fp = str(d.get("fingerprint") or "").lower()
        cat = str(d.get("category") or "").lower()
        ev = d.get("evidence") or {}
        san = str(ev.get("san") or "").strip()
        best_san = str(ev.get("oracleBestSan") or "").strip()
        div_type = str(ev.get("divergenceType") or "").lower()
        rc = _first_non_none(ev.get("ruleCode"), ev.get("classificationRuleCode"))
        act = _first_non_none(ev.get("actual"), ev.get("classification"))
        exp = ev.get("expected")
        extra_tokens: List[str] = []
        a_me = str(_first_non_none(ev.get("analyzerMateEvent"), ev.get("mateEvent")) or "").strip()
        o_me = str(ev.get("oracleMateEvent") or "").strip()
        if a_me:
            extra_tokens.append(a_me)
        if o_me:
            extra_tokens.append(o_me)
        if "mate" in fp or "mate" in cat or a_me or o_me:
            extra_tokens.extend(["mate_events", "slower_mate", "delayed_mate", "allowed_mate"])
        if div_type == "best_move_penalized" or "best_move_penalized" in fp:
            key = "best_penalized"
        elif san and best_san and san == best_san and str(exp or "").lower() in ("blunder", "mistake", "inaccuracy"):
            key = "oracle_verifier"
        elif "fifty_move" in str(ev.get("gameId") or "").lower() or "edge_fifty_move" in fp:
            key = "fifty_move"
        elif "mate" in fp:
            key = "mate"
        elif div_type == "eval_depth_gap" or fp.startswith("oracle_eval_gap:"):
            key = "eval_depth_gap"
        elif fp.startswith("oracle_cls_gap:"):
            key = "miss_threshold" if ("miss" in fp) else "default"
        elif ("accuracy" in fp or "caps" in fp or "acpl" in fp or cat in ("accuracy", "caps", "acpl")):
            key = "accuracy"
        elif "miss_vs_" in fp or "_vs_miss" in fp:
            key = "miss_threshold"
        elif "vs_best" in fp:
            key = "zero_loss"
        else:
            key = "default"
        wanted_items.append((key, str(rc) if rc else None, str(act) if act else None, str(exp) if exp else None, extra_tokens))

    out: List[Tuple[str, int, int, str]] = []
    seen_targets = set()
    for key, rc, act, exp, extra_toks in wanted_items[:6]:
        for rel_path, hint in _CODE_SEARCH_TARGETS.get(key, []):
            tk = (rel_path, hint, rc, act, exp)
            if tk in seen_targets or (rel_path, hint) in {(x[0], x[1]) for x in out}:
                continue
            seen_targets.add(tk)
            snip = _extract_code_snippet(
                rel_path,
                hint,
                repo_root=repo_root,
                target_rule_code=rc,
                actual_cls=act,
                expected_cls=exp,
                extra_tokens=extra_toks,
            )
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
) -> Tuple[Optional[str], str, Optional[str]]:
    """Run zero-edit advisory roles (`oracle_trial`, `root_cause_plan`) with strict truncation/contradiction filtering."""
    if not config or not selected_defects:
        return None, "deterministic_only", None

    compact_defects = []
    for d in selected_defects[:12]:
        ev = d.get("evidence") or {}
        compact_defects.append({
            "id": d.get("id"),
            "severity": d.get("severity"),
            "fingerprint": d.get("fingerprint"),
            "divergenceType": ev.get("divergenceType"),
            "san": ev.get("san"),
            "oracleBestSan": ev.get("oracleBestSan"),
            "analyzerWinLossPct": _first_non_none(ev.get("analyzerWinLoss"), ev.get("winLoss")),
            "analyzerCpLoss": _first_non_none(ev.get("analyzerCpLoss"), ev.get("cpLossCapped")),
            "oracleWinLossPct": round(float(ev["oracleWinLoss"]) * 100.0, 2)
            if (_to_float_or_none(ev.get("oracleWinLoss")) is not None and float(ev["oracleWinLoss"]) <= 1.0)
            else ev.get("oracleWinLoss"),
            "oracleCpLossCapped": ev.get("oracleCpLossCapped"),
            "actual": _first_non_none(ev.get("actual"), ev.get("classification")),
            "expected": ev.get("expected"),
            "mateEvent": _first_non_none(ev.get("analyzerMateEvent"), ev.get("mateEvent")),
            "gameId": ev.get("gameId"),
        })

    ver_label = _lab_version_label(config)
    prompt = (
        f"أنت مستشار تشخيص قراءة فقط لمختبر شطرنج ChessLab {ver_label} (يُمنع اقتراح تعديل تلقائي أو اختراع أي رقم غير موجود أدناه).\n"
        "ملاحظة هامة: معادلات CAPS موجودة في `scripts/analyze_pgn.py` وليس في `lab/core/oracle_verifier.py`.\n"
        "قدّم قسمين مختصرين بالعربية الواضحة (كاملَين غير مبتورَين):\n"
        "1) **محاكمة المرجع (Oracle Trial):** هل العيب سببه `scripts/analyze_pgn.py` أم `lab/core/oracle_verifier.py` أم عمق البحث؟ استند حرفياً للأرقام المرفقة.\n"
        "2) **التشخيص الجذري المجمّع (Root-Cause Plan):** خطة قصيرة مرتبة حسب عائلة السبب الجذري دون لمس أي ملف سليم.\n"
        "إذا غاب رقم قل: غير متوفر في اللقطة.\n"
        f"Families: {json.dumps({k: [x.get('id') for x in v] for k, v in families.items()}, ensure_ascii=False)}\n"
        f"OracleWarnings: {json.dumps(gate_warnings, ensure_ascii=False)}\n"
        f"Defects: {json.dumps(compact_defects, ensure_ascii=False)}"
    )
    text, provider, meta = call_advisory_ai(
        prompt,
        config,
        cooldowns=cooldowns,
        max_output_tokens=1100,
        validator=lambda candidate: validate_advisory_text(candidate, selected_defects),
        deadline_sec=int((config.get("ai") or {}).get("advisoryDeadlineSec") or 45),
        timeout_override_sec=10,
    )
    if text:
        clean = re.sub(r"```+", "'''", text.strip())[:2800]
        ok, bad_reason = validate_advisory_text(clean, selected_defects)
        if not ok:
            return None, "deterministic_fallback", f"{provider}:{bad_reason}"
        fact_checked, dropped = fact_check_advisory_sentences(clean, defects=selected_defects)
        if not fact_checked.strip():
            return None, "deterministic_fallback", f"{provider}:fact_check_stripped_all({len(dropped)})"
        if dropped:
            return (
                fact_checked,
                f"{provider}+fact_checked",
                f"stripped={len(dropped)}",
            )
        return fact_checked, provider, None
    skip_detail = ""
    if isinstance(meta, dict):
        rej = meta.get("rejectedReasons") or {}
        if rej:
            skip_detail = "; ".join(f"{k}={v}" for k, v in rej.items())
        else:
            skip_detail = ", ".join(f"{k}={v}" for k, v in meta.items() if v)
    return None, "deterministic_fallback", skip_detail or "no_valid_ai_response"


def _pick_diverse_examples(ev_list: List[Dict[str, Any]], max_examples: int = 5) -> List[Dict[str, Any]]:
    """Keep up to `max_examples` unique examples prioritizing distinct ratingBand/source diversity."""
    if not ev_list:
        return []
    seen_keys = set()
    unique: List[Dict[str, Any]] = []
    for ev in reversed(ev_list):
        if not isinstance(ev, dict):
            continue
        k = (ev.get("gameId"), ev.get("ply"), ev.get("san"))
        if k in seen_keys:
            continue
        seen_keys.add(k)
        unique.append(ev)

    chosen: List[Dict[str, Any]] = []
    used_bands = set()
    # First pass: one per unique (source, ratingBand)
    for ev in unique:
        bk = (ev.get("source"), ev.get("ratingBand"))
        if bk not in used_bands:
            chosen.append(ev)
            used_bands.add(bk)
            if len(chosen) >= max_examples:
                return chosen
    # Second pass: fill remaining unique examples
    for ev in unique:
        if ev not in chosen:
            chosen.append(ev)
            if len(chosen) >= max_examples:
                return chosen
    return chosen


def _evidence_key(ev: Dict[str, Any]) -> Tuple[str, Optional[int], str]:
    gid = str(ev.get("gameId") or "").strip()
    ply_raw = ev.get("ply")
    try:
        ply_val: Optional[int] = int(ply_raw) if ply_raw is not None and ply_raw != "" else None
    except (TypeError, ValueError):
        ply_val = None
    fld = str(ev.get("field") or "classification").strip()
    return (gid, ply_val, fld)


def _evidence_completeness_score(ev: Dict[str, Any]) -> int:
    if not isinstance(ev, dict):
        return 0
    score = 0
    if str(ev.get("san") or "").strip():
        score += 4
    if _first_non_none(ev.get("analyzerWinLoss"), ev.get("winLoss")) is not None:
        score += 2
    if _first_non_none(ev.get("analyzerCpLoss"), ev.get("cpLoss"), ev.get("cpLossCapped")) is not None:
        score += 2
    if ev.get("oracleWinLoss") is not None:
        score += 2
    if ev.get("oracleCpLossCapped") is not None:
        score += 2
    if _first_non_none(ev.get("analyzerEvalBefore"), ev.get("evalBefore")) is not None:
        score += 1
    if _first_non_none(ev.get("oracleEvalBefore"), ev.get("oracleEvalAfter")) is not None:
        score += 1
    if _first_non_none(ev.get("analyzerDepth"), ev.get("depth")) is not None:
        score += 1
    if ev.get("oracleDepth") is not None:
        score += 1
    return score


def _merge_evidence_entry(existing: Dict[str, Any], incoming: Dict[str, Any]) -> Dict[str, Any]:
    """Merge two evidence dicts for the same (gameId, ply, field), never wiping complete fields with None."""
    merged = dict(existing)
    for k, v in incoming.items():
        if v is None or v == "":
            continue
        if isinstance(v, list) and not v and merged.get(k):
            continue
        merged[k] = v
    return merged


def merge_defects(
    defects_store: Dict[str, Any],
    new_defects: List[Dict[str, Any]],
    game_id: str,
    game_meta: Optional[Dict[str, Any]] = None,
    analyzer_hash: Optional[str] = None,
) -> int:
    """Merge newly detected defects into `defects.json` by unified root-cause fingerprint.

    Deduplicates evidence strictly by `(gameId, ply, field)` and NEVER allows an incomplete
    entry (missing `san`, eval, `winLoss`, or `cpLoss`) to overwrite complete oracle evidence.
    Tracks `hashGameIds: {analyzerHash: [...]}` so 5-game repeat escalation counts ONLY new
    games analyzed under the current `analyzerHash`. Preserves `firstEvidence` separately.
    """
    now = utc_now_iso()
    rows: List[Dict[str, Any]] = list(defects_store.get("openDefects") or [])
    by_fp = {str(r.get("fingerprint")): r for r in rows if r.get("fingerprint")}
    added_new = 0
    meta_patch: Dict[str, Any] = {}
    if isinstance(game_meta, dict):
        for mk in ("source", "rating", "whiteRating", "blackRating", "timeControl", "category", "halfmoveClock", "ratingBand"):
            if game_meta.get(mk) is not None:
                meta_patch[mk] = game_meta.get(mk)

    for d in new_defects:
        fp = str(d.get("fingerprint") or "").strip()
        if not fp:
            continue
        sev = str(d.get("severity") or "minor")
        if sev not in ("blocker", "significant", "minor"):
            sev = "minor"

        raw_ev = dict(d.get("evidence") or {})
        if game_id and not raw_ev.get("gameId"):
            raw_ev["gameId"] = game_id
        for mk, mv in meta_patch.items():
            if raw_ev.get(mk) is None:
                raw_ev[mk] = mv

        if fp in by_fp:
            rec = by_fp[fp]
            rec["occurrenceCount"] = int(rec.get("occurrenceCount") or 1) + 1
            rec["lastSeenUtc"] = now
            dids = list(rec.get("distinctGameIds") or [])
            if game_id and game_id not in dids:
                dids.append(game_id)
            rec["distinctGameIds"] = dids
            if analyzer_hash:
                hmap = dict(rec.get("hashGameIds") or {}) if isinstance(rec.get("hashGameIds"), dict) else {}
                h_ids = list(hmap.get(analyzer_hash) or [])
                if game_id and game_id not in h_ids:
                    h_ids.append(game_id)
                hmap[analyzer_hash] = h_ids
                rec["hashGameIds"] = hmap
                rec["lastAnalyzerHash"] = analyzer_hash
            rank = {"minor": 1, "significant": 2, "blocker": 3}
            if rank.get(sev, 1) > rank.get(str(rec.get("severity") or "minor"), 1):
                rec["severity"] = sev
            if rec.get("status") == "verified_fixed":
                rec["status"] = "reopened"
            elif rec.get("status") == "sent_in_prompt" and len(dids) > int(rec.get("sentGameCount") or len(dids)):
                rec["status"] = "reopened"
            if raw_ev:
                if not rec.get("firstEvidence") and rec.get("evidence"):
                    rec["firstEvidence"] = rec["evidence"]
                    rec["firstRootCauseHypothesis"] = rec.get("rootCauseHypothesis")

                existing_ev = rec.get("evidence") if isinstance(rec.get("evidence"), dict) else {}
                existing_score = _evidence_completeness_score(existing_ev)
                incoming_score = _evidence_completeness_score(raw_ev)
                same_slot = bool(existing_ev) and (_evidence_key(existing_ev) == _evidence_key(raw_ev))

                # Update primary `evidence` only if incoming is strictly richer OR same slot merged safely
                if same_slot:
                    rec["evidence"] = _merge_evidence_entry(existing_ev, raw_ev)
                elif incoming_score >= existing_score or (
                    existing_score < 6 and incoming_score > 0
                ):
                    rec["evidence"] = raw_ev
                # Keep `lastGameId` updated even if we preserved richer primary evidence
                rec["lastGameId"] = game_id

                if rec["evidence"] is raw_ev or same_slot:
                    if d.get("rootCauseHypothesis") and (same_slot or incoming_score >= existing_score):
                        rec["rootCauseHypothesis"] = str(d["rootCauseHypothesis"])
                    elif not rec.get("rootCauseHypothesis"):
                        rec["rootCauseHypothesis"] = _build_synced_hypothesis({
                            **rec,
                            "evidence": rec["evidence"],
                            "rootCauseHypothesis": "",
                        })

                # Deduplicate evidenceList strictly by (gameId, ply, field)
                ev_list = list(rec.get("evidenceList") or [])
                in_key = _evidence_key(raw_ev)
                matched_idx = None
                for idx, item in enumerate(ev_list):
                    if isinstance(item, dict) and _evidence_key(item) == in_key:
                        matched_idx = idx
                        break
                if matched_idx is not None:
                    ev_list[matched_idx] = _merge_evidence_entry(ev_list[matched_idx], raw_ev)
                else:
                    ev_list.append(raw_ev)
                rec["evidenceList"] = _pick_diverse_examples(ev_list, max_examples=5)
        else:
            hmap_init: Dict[str, List[str]] = {}
            if analyzer_hash and game_id:
                hmap_init[analyzer_hash] = [game_id]
            rec = {
                "id": _defect_id_from_fp(fp),
                "fingerprint": fp,
                "severity": sev,
                "category": str(d.get("category") or "general"),
                "distinctGameIds": [game_id] if game_id else [],
                "hashGameIds": hmap_init,
                "lastAnalyzerHash": analyzer_hash,
                "occurrenceCount": 1,
                "affectedFiles": list(d.get("affectedFiles") or ["scripts/analyze_pgn.py"]),
                "firstEvidence": raw_ev or None,
                "evidence": raw_ev,
                "evidenceList": [raw_ev] if raw_ev else [],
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
    analyzer_hash: Optional[str] = None,
    state: Optional[Dict[str, Any]] = None,
) -> Tuple[bool, str, List[Dict[str, Any]]]:
    """ChessLab v8.0 Batch Release escalation gate (4 strict stop conditions ONLY).

    Stop for Batch Release prompt ONLY when one of these holds:
      (a) All 4 distinct CONFIRMED root-cause families are populated (`over_penalize`,
          `under_penalize`, `missed_forced_mate`, `numeric_or_sign`).
      (b) `campaignGamesAnalyzed >= campaignTargetGames` (default 50).
      (c) Deterministic non-legacy BLOCKER reproduced independently >= 2 times on current Epoch.
      (d) Manual Telegram `/release` (`force_prompt=True`).
    """
    from .storage import ROOT_FAMILIES, get_campaign_target

    all_open = [
        d for d in (defects_store.get("openDefects") or [])
        if d.get("status") != "verified_fixed"
    ]
    open_blockers = [d for d in all_open if d.get("severity") == "blocker"]

    complete_eligible: List[Dict[str, Any]] = []
    for d in all_open:
        if d.get("status") not in ("open", "reopened"):
            continue
        is_legacy, _ = is_legacy_or_incomplete_defect(d)
        if is_legacy:
            continue
        complete_eligible.append(d)

    ordered = open_blockers + [d for d in complete_eligible if d not in open_blockers]

    # (d) Manual /release request
    if force_prompt:
        return True, "طلب إصدار دفعة يدوي مباشر عبر تليجرام (/release)", ordered

    # (c) Deterministic non-legacy BLOCKER reproduced independently >= 2 times on current Epoch
    blocker_repro_req = int(((config.get("escalation") or {}).get("blockerRepeatGames")) or 2)
    confirmed_blockers = [
        d for d in open_blockers
        if d.get("status") in ("open", "reopened")
        and not is_legacy_or_incomplete_defect(d)[0]
        and (
            len(_hash_game_ids(d, analyzer_hash)) >= blocker_repro_req
            if analyzer_hash
            else len(d.get("distinctGameIds") or []) >= blocker_repro_req
        )
    ]
    if confirmed_blockers:
        return (
            True,
            f"إعادة إنتاج BLOCKER حتمي ({len(confirmed_blockers)}) مرتين مستقلتين على الأقل في الدورة الحالية",
            ordered,
        )

    # (a) All 4 distinct CONFIRMED root-cause families filled
    confirmed_buckets = (
        defects_store.get("confirmedBuckets")
        if isinstance(defects_store.get("confirmedBuckets"), dict)
        else {}
    )
    if isinstance(state, dict) and isinstance(state.get("confirmedBuckets"), dict):
        confirmed_buckets = {**confirmed_buckets, **state["confirmedBuckets"]}
    confirmed_families = {
        str(v.get("direction") or "")
        for v in confirmed_buckets.values()
        if isinstance(v, dict)
    } & set(ROOT_FAMILIES)
    if len(confirmed_families) >= len(ROOT_FAMILIES):
        return (
            True,
            f"اكتمال العائلات الجذرية المؤكدة الأربع ({', '.join(sorted(confirmed_families))}) — جاهز لإصدار دفعة واحدة",
            ordered,
        )

    # (b) Campaign target games reached
    target_games = get_campaign_target(config)
    analyzed = int((state or {}).get("campaignGamesAnalyzed") or 0)
    if state is not None and analyzed >= target_games:
        return (
            True,
            f"اكتمال حملة الضغط الميداني ({analyzed} / {target_games} مباراة) — جاهز لإصدار الدفعة",
            ordered,
        )

    return False, "", []


def summarize_defect_accounting(
    defects_store: Optional[Dict[str, Any]],
    selected_defects: List[Dict[str, Any]],
    analyzer_hash: Optional[str] = None,
    config: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """Reconcile exact open counts against included and deferred defects (matching defects.json & state.json)."""
    sig_req = int(((config or {}).get("escalation") or {}).get("significantRepeatGames") or 5)
    source_rows = list((defects_store or {}).get("openDefects") or [])
    if not source_rows and selected_defects:
        source_rows = list(selected_defects)

    all_open = [d for d in source_rows if d.get("status") != "verified_fixed"]
    totals = {"blocker": 0, "significant": 0, "minor": 0}
    included_counts = {"blocker": 0, "significant": 0, "minor": 0}
    selected_ids = {str(d.get("id") or "") for d in selected_defects}
    deferred: List[Dict[str, Any]] = []

    for d in all_open:
        sev = str(d.get("severity") or "minor")
        if sev not in totals:
            sev = "minor"
        totals[sev] += 1
        did = str(d.get("id") or "")
        if did in selected_ids:
            included_counts[sev] += 1
            continue
        is_legacy, legacy_reasons = is_legacy_or_incomplete_defect(d)
        if is_legacy:
            reason = f"legacy_incomplete ({', '.join(legacy_reasons)})"
        elif d.get("status") == "sent_in_prompt":
            reason = "sent_in_prompt (أُرسل سابقاً بانتظار تحديث أو إعادة ظهور)"
        elif sev == "significant":
            cnt = len(_hash_game_ids(d, analyzer_hash))
            reason = f"waiting_repeat_games ({cnt}/{sig_req} على analyzerHash الحالي)"
        else:
            reason = "waiting_minor_batch"
        deferred.append({
            "id": did,
            "severity": sev,
            "fingerprint": str(d.get("fingerprint") or ""),
            "status": str(d.get("status") or "open"),
            "reason": reason,
        })

    return {
        "totalOpen": totals,
        "totalOpenAll": sum(totals.values()),
        "included": included_counts,
        "includedAll": sum(included_counts.values()),
        "deferredCount": len(deferred),
        "deferred": deferred,
    }


def validate_prompt_completeness(
    md: str,
    selected_defects: List[Dict[str, Any]],
) -> Tuple[bool, List[str]]:
    """Pre-flight Completeness Gate verifying prompt integrity before saving or sending."""
    issues: List[str] = []
    text = (md or "").strip()
    if not text:
        return False, ["empty_prompt"]
    if text.count("```") % 2 != 0:
        issues.append("unclosed_code_fence")
    if text.endswith(("<", "|<", "**")):
        issues.append("truncated_tail")

    adv_match = re.search(r"## مراجعة استشارية \(قراءة وتشخيص فقط[^\n]*\n([\s\S]*?)(?=\n## )", text)
    if adv_match:
        adv_body = adv_match.group(1).strip()
        is_trunc, trunc_why = is_truncated_advisory_text(adv_body)
        if is_trunc:
            issues.append(f"advisory_truncated:{trunc_why}")

    for d in selected_defects:
        did = str(d.get("id") or "")
        ev = d.get("evidence") or {}
        if did and did not in text:
            issues.append(f"missing_defect_id:{did}")

        # Block escalating non-legacy classification_mismatch missing san or core numbers
        if str(d.get("category") or "").lower() == "classification_mismatch":
            is_leg, leg_reasons = is_legacy_or_incomplete_defect(d)
            if is_leg and not (d.get("severity") == "blocker" and "legacy_incomplete" in text):
                issues.append(f"incomplete_classification_mismatch:{did}({','.join(leg_reasons)})")

        a_wl = _first_non_none(ev.get("analyzerWinLoss"), ev.get("winLoss"))
        if a_wl is not None:
            if f"| winLoss | `{MISSING_LABEL}`" in text and did in text:
                section_m = re.search(rf"`{re.escape(did)}`[\s\S]{{0,1800}}?```json", text)
                if section_m and f"| winLoss | `{MISSING_LABEL}`" in section_m.group(0):
                    issues.append(f"missing_analyzer_winloss_in_table:{did}")
        ply = ev.get("ply")
        san = str(ev.get("san") or "").strip()
        if did and ply is not None and san:
            hyp_m = re.search(rf"`{re.escape(did)}`[\s\S]{{0,900}}?- \*\*الفرضية الجذرية:\*\* ([^\n]+)", text)
            if hyp_m:
                hyp_line = hyp_m.group(1)
                ply_m = re.search(r"ply\s+(\d+)", hyp_line)
                if ply_m and int(ply_m.group(1)) != int(ply):
                    issues.append(f"hypothesis_ply_mismatch:{did}({ply_m.group(1)}!={ply})")
                if "النقلة " in hyp_line and san not in hyp_line:
                    issues.append(f"hypothesis_san_mismatch:{did}(expected {san})")

    return (len(issues) == 0), issues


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
    defects_store: Optional[Dict[str, Any]] = None,
) -> str:
    """Build the complete, self-contained fix prompt for Google AI Studio."""
    constitution = ""
    if CONSTITUTION_PATH.is_file():
        constitution = CONSTITUTION_PATH.read_text(encoding="utf-8").strip()

    # Always pin every open blocker at the top in rendering order
    ordered_defects = [d for d in selected_defects if d.get("severity") == "blocker"] + [
        d for d in selected_defects if d.get("severity") != "blocker"
    ]
    accounting = summarize_defect_accounting(defects_store, ordered_defects, analyzer_hash, config)

    families: Dict[str, List[Dict[str, Any]]] = {}
    all_warnings: List[str] = []
    for d in ordered_defects:
        fam = _classify_root_cause_family(d)
        families.setdefault(fam, []).append(d)
        for w in _detect_oracle_gate_warnings(d):
            all_warnings.append(f"`{d.get('id')}`: {w}")

    ai_text: Optional[str] = None
    ai_provider = "deterministic_only"
    ai_skip_reason: Optional[str] = None
    if enable_ai_advisory and config and ordered_defects:
        ai_text, ai_provider, ai_skip_reason = _generate_advisory_ai_block(
            ordered_defects, config, cooldowns, families, all_warnings
        )

    tot = accounting["totalOpen"]
    inc = accounting["included"]
    ver_label = _lab_version_label(config)
    lines: List[str] = [
        f"# برومبت إصلاح جذري — ChessLab {ver_label} (`{prompt_id}.md`)",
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
        "## محاسبة العيوب المفتوحة (مطابقة لـ `defects.json` و`state.json`)",
        f"- **إجمالي العيوب المفتوحة:** `{accounting['totalOpenAll']}` (`blocker={tot['blocker']}`, `significant={tot['significant']}`, `minor={tot['minor']}`)",
        f"- **المدرجة في هذا البرومبت:** `{accounting['includedAll']}` (`blocker={inc['blocker']}`, `significant={inc['significant']}`, `minor={inc['minor']}`)",
        f"- **المؤجلة / المستبعدة مع السبب:** `{accounting['deferredCount']}`",
    ]
    for df in accounting["deferred"]:
        lines.append(f"  - `{df['id']}` [{df['severity'].upper()}] (`{df['fingerprint']}`): {df['reason']}")

    lines.extend([
        "",
        "## إلزاميات الإصلاح الدائمة",
        "1. أصلح السبب الجذري **وكافة الحالات المماثلة** داخل الملف المتأثر فقط بالكامل — لا ترقيع فردي.",
        "2. يُمنع لمس أي ملف سليم غير مرتبط بهذه العيوب أو لمس `lab/state/*` أو `lab/archive/*` أو `lab/data/anchor83.sha256` أو `tuned_params.json`.",
        "3. احفظ العقود وأسماء الحقول المشتركة بين `scripts/analyze_pgn.py` و`scripts/analyzer_core/*` و`src/review/*` و`lab/core/*`.",
        "4. أضف اختبار انحدار حتمي يعيد إنتاج كل عيب ويثبت إصلاحه قبل التسليم.",
        "5. بعد رفع التحديث إلى GitHub، يجب أن يتغير `analyzerHash` الفعلي لملفات المحلل حتى يبدأ النظام دورة (Epoch) جديدة تلقائياً (تغيير `lab/state/*` أو `lab/archive/*` وحده لا يكفي).",
        "",
    ])

    # Advisory AI section strictly ABOVE the programmatically protected raw evidence block
    if ai_text:
        note = f" — ملاحظة تدقيق: `{ai_skip_reason}`" if ai_skip_reason else ""
        lines.extend([
            f"## مراجعة استشارية (قراءة وتشخيص فقط — المصدر: `{ai_provider}`{note})",
            "",
            ai_text,
            "",
        ])
    elif enable_ai_advisory:
        skip_line = f" (السبب: `{ai_skip_reason}`)" if ai_skip_reason else ""
        lines.extend([
            f"## مراجعة استشارية (تم التخطي — بديل حتمي){skip_line}",
            "- تم تخطي النص الاستشاري غير الصالح/المبتور أو المتعذّر؛ اعتمد بالكامل على بوابة المرجع ومقارنة الأدلة الخام المحمية أدناه دون اختراع أرقام.",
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

    lines.append(f"## الأدلة الخام المحمية برمجياً ({len(ordered_defects)})")
    if not ordered_defects:
        lines.append("\nلا توجد عيوب مفتوحة مسجلة حالياً — تم توليد هذا التقرير بطلب يدوي لمراجعة الحالة الحالية.")
    else:
        for idx, d in enumerate(ordered_defects, start=1):
            ev = d.get("evidence") or {}
            is_leg, leg_reasons = is_legacy_or_incomplete_defect(d)
            leg_badge = f" — **⚠️ `legacy_incomplete` ({', '.join(leg_reasons)})**" if is_leg else ""
            # Only borrow game metadata from last_game_meta when gameId strictly matches (never fabricate!)
            matched_meta = (
                last_game_meta
                if isinstance(last_game_meta, dict)
                and ev.get("gameId")
                and last_game_meta.get("id") == ev.get("gameId")
                else None
            )
            a_eval_b = _first_non_none(ev.get("analyzerEvalBefore"), ev.get("evalBefore"), ev.get("cpBeforeWhite"))
            a_eval_a = _first_non_none(ev.get("analyzerEvalAfter"), ev.get("evalAfter"), ev.get("cpAfterWhite"))
            o_eval_b = _first_non_none(ev.get("oracleEvalBefore"))
            o_eval_a = _first_non_none(ev.get("oracleEvalAfter"))
            a_wl_str = format_win_loss_pct(_first_non_none(ev.get("analyzerWinLoss"), ev.get("winLoss")), is_oracle_ratio=False)
            o_wl_str = format_win_loss_pct(ev.get("oracleWinLoss"), is_oracle_ratio=True)
            a_cp = _first_non_none(ev.get("analyzerCpLoss"), ev.get("cpLossCapped"))
            o_cp = ev.get("oracleCpLossCapped")
            a_depth = _first_non_none(ev.get("analyzerDepth"), ev.get("depth"), ev.get("depthBefore"))
            a_mate_ev = _first_non_none(ev.get("analyzerMateEvent"), ev.get("mateEvent"))
            a_mate_in = _first_non_none(ev.get("analyzerMateIn"), ev.get("mateIn"), ev.get("mateMoves"))
            o_depth = ev.get("oracleDepth")
            synced_hyp = _build_synced_hypothesis(d)

            lines.extend([
                "",
                f"### {idx}. [{d.get('severity', 'minor').upper()}] `{d.get('id')}` — `{d.get('fingerprint')}`{leg_badge}",
                f"- **الحالة:** `{d.get('status', 'open')}` | **التصنيف:** `{d.get('category')}` | **عائلة السبب:** {_classify_root_cause_family(d)}",
                f"- **المباريات المختلفة:** `{', '.join(d.get('distinctGameIds') or [])}` (التكرار: `{d.get('occurrenceCount', 1)}` | على `analyzerHash` الحالي: `{len(_hash_game_ids(d, analyzer_hash))}`)",
                f"- **تفاصيل المباراة / التصنيف:** {format_game_rating_summary(matched_meta, ev)}",
                f"- **الملفات المتأثرة:** `{', '.join(d.get('affectedFiles') or [])}`",
                f"- **الفرضية الجذرية:** {synced_hyp}",
            ])
            first_ev = d.get("firstEvidence")
            if isinstance(first_ev, dict) and (
                first_ev.get("ply") != ev.get("ply") or first_ev.get("gameId") != ev.get("gameId")
            ):
                lines.append(
                    f"- **أول رصد (سابق):** `{first_ev.get('gameId')}` | `ply {first_ev.get('ply')}` | `{first_ev.get('san')}` "
                    f"(`{first_ev.get('actual')}` مقابل `{first_ev.get('expected')}`)"
                )

            diverse_examples = _pick_diverse_examples(list(d.get("evidenceList") or []), max_examples=5)
            if len(diverse_examples) > 1:
                ex_parts = [
                    f"{ex.get('gameId')}/ply {ex.get('ply')} `{ex.get('san')}` ({ex.get('ratingBand') or ex.get('source') or 'n/a'})"
                    for ex in diverse_examples
                ]
                lines.append(f"- **أمثلة متنوعة عبر النطاقات ({len(diverse_examples)}):** " + " • ".join(ex_parts))

            lines.extend([
                "- **مقارنة المحلل مقابل المرجع جنباً إلى جنب (وحدة `winLoss` موحّدة بـ `%`، والقيم الخام محفوظة داخل JSON):**",
                "| الحقل | المحلل (Analyzer) | المرجع (Oracle) |",
                "| --- | --- | --- |",
                f"| التصنيف | `{_val_or_missing(_first_non_none(ev.get('actual'), ev.get('classification')))}` | `{_val_or_missing(ev.get('expected'))}` |",
                f"| التقييم قبل/بعد | `{_val_or_missing(a_eval_b)}` / `{_val_or_missing(a_eval_a)}` | `{_val_or_missing(o_eval_b)}` / `{_val_or_missing(o_eval_a)}` |",
                f"| winLoss (%) | `{a_wl_str}` | `{o_wl_str}` |",
                f"| cpLossCapped | `{_val_or_missing(a_cp)}` | `{_val_or_missing(o_cp)}` |",
                f"| العمق / المات | `depth={_val_or_missing(a_depth)}` / `mateEvent={_val_or_missing(a_mate_ev)}` / `mateIn={_val_or_missing(a_mate_in)}` | `depth={_val_or_missing(o_depth)}` / `oracleBestSan={_val_or_missing(ev.get('oracleBestSan'))}` / `oracleMateIn={_val_or_missing(ev.get('oracleMateIn'))}` / `oraclePv={_val_or_missing(ev.get('oraclePv'))}` |",
                "- **الدليل الكامل القابل لإعادة الإنتاج (JSON):**",
                "```json",
                json.dumps(ev, ensure_ascii=False, indent=2),
                "```",
            ])

    lines.extend([
        "",
        "## تذكير إلزامي قبل التسليم (ممنوع استخدام `|| true`)",
        "1. شغّل `python3 scripts/golden_test.py` و`python3 scripts/benchmark_runner.py` (بدون `|| true`) ووثّق النتيجة الصريحة.",
        "2. زامن الحزمة `src/components/lab/labBundle.ts` و`src/components/lab/workflowTemplates.ts` و`src/review/backendBundle.ts` تلقائياً عبر `python3 scripts/build_bundles.py`.",
        "3. تحقّق من بقاء `lab/state/*` و`lab/archive/*` و`lab/data/anchor83.sha256` و`tuned_params.json` محمية دون لمس.",
    ])

    if constitution:
        lines.extend([
            "",
            "---",
            "",
            "## المرجع الدستوري الثابت",
            f"> **ملاحظة تسمية:** الملفات الصادرة للمستخدم تُحفظ وتُرسل بترقيم تسلسلي رقمي (`lab/prompts/1.md`, `2.md`, ...) ويُستخدم `latest_prompt.md` كمرآة داخلية صامتة فقط.",
            "",
            constitution,
        ])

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
    """Write `lab/prompts/{promptSeq}.md` (+ silent internal mirror), validate completeness, send, and lock."""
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
        defects_store=defects_store,
    )

    # Pre-flight Completeness Gate: retry deterministically (without AI advisory) if AI text broke checks
    is_complete, completeness_issues = validate_prompt_completeness(md, selected_defects)
    if not is_complete and config:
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
            enable_ai_advisory=False,
            defects_store=defects_store,
        )
        is_complete, completeness_issues = validate_prompt_completeness(md, selected_defects)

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
        "completenessPassed": is_complete,
        "completenessIssues": completeness_issues,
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
        "completenessPassed": is_complete,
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
        ver_label = _lab_version_label(config)
        caption = (
            f"ChessLab {ver_label} — جاهز برومبت جديد ({prompt_seq}.md)\n"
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
        "completenessPassed": is_complete,
        "completenessIssues": completeness_issues,
        "telegramOk": tg_ok,
        "telegramDetail": tg_msg,
    }
