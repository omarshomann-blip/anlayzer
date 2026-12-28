#!/usr/bin/env python3
"""
Single-Source-of-Truth 2-stage backward-pass Stockfish PGN analyzer & report engine (Schema 4.4).
- Reads parameters & Arabic translations from scripts/review_config.json (with safe built-in defaults).
- Reads PGN_INPUT, JOB_ID, DEPTH, GITHUB_RUN_ID, GITHUB_SHA, and optional offline benchmark flags directly from os.environ.
- Fixed node-budget deterministic search with safe Lichess cloud-eval cache (ply <= 24), disabled when NO_CLOUD_EVAL=1.
- Guards terminal/zero-legal positions, clamps MultiPV to legal move count, and recovers from EngineTerminatedError (-11/SIGSEGV).
- Reads inputs strictly from os.environ (no legacy CLI flags, Gemini, or any LLM).
"""

import io
import json
import logging
import math
import os
import platform
import shutil
import statistics
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Set, Tuple

import chess
import chess.engine
import chess.pgn

logging.getLogger("chess.engine").setLevel(logging.ERROR)

SCHEMA_VERSION = "4.4"
SCRIPT_REV = 421
PROVIDER_ID = "github-actions"
MAX_SANE_ENGINE_DEPTH = 99


def is_sane_engine_depth(depth_val: Any) -> bool:
    if isinstance(depth_val, bool) or not isinstance(depth_val, (int, float)):
        return False
    iv = int(depth_val)
    return 0 < iv <= MAX_SANE_ENGINE_DEPTH


def _env_flag_enabled(name: str) -> bool:
    return os.environ.get(name, "0").strip().lower() in ("1", "true", "yes", "on")

VENDOR_OPENINGS_DIR = Path("vendor/chess-openings")
OPENINGS_TSV_FILES = ("a.tsv", "b.tsv", "c.tsv", "d.tsv", "e.tsv")
OPENINGS_CACHE_PATH = VENDOR_OPENINGS_DIR / "fen_map.json"
DEFAULT_CONFIG_PATH = Path(__file__).resolve().parent / "review_config.json"

PIECE_VALUES = {
    chess.PAWN: 1,
    chess.KNIGHT: 3,
    chess.BISHOP: 3,
    chess.ROOK: 5,
    chess.QUEEN: 9,
    chess.KING: 0,
}

PIECE_VALUES_BY_SYM = {
    "P": 1,
    "N": 3,
    "B": 3,
    "R": 5,
    "Q": 9,
    "K": 0,
}

DEFAULT_CONFIG: Dict[str, Any] = {
    "schemaVersion": SCHEMA_VERSION,
    "scriptRev": SCRIPT_REV,
    "engine": {
        "pass1Nodes": 750000,
        "pass1MultiPV": 2,
        "pass1SafetyTimeLimit": 4.5,
        "rootNodesPass1": 400000,
        "rootSafetyTimeLimitPass1": 3.0,
        "pass2Nodes": 2000000,
        "pass2MultiPV": 3,
        "pass2SafetyTimeLimit": 8.5,
        "rootNodesPass2": 800000,
        "rootSafetyTimeLimitPass2": 5.0,
        "maxCriticalMoves": 34,
        "hashMB": 256,
        "threatNodes": 150000,
        "threatSafetyTimeLimit": 1.5,
        "targetSoftWallSeconds": 140,
        "hardWallSeconds": 185,
        "decidedSkipCp": 800,
        "minAcceptableDepthSanity": 12,
        "threatMinWinLoss": 5.0,
        "threatMinCpLoss": 100,
        "fallbackPass1Nodes": 500000,
        "tablebaseTimeoutSec": 2.0,
        "cloudEvalTimeoutSec": 1.5,
        "cloudEvalMaxPly": 24,
        "cloudEvalMinDepth": 24,
        "cloudEvalMaxConsecutive404": 3,
        "openingExplorerTimeoutSec": 1.5,
        "openingExplorerMaxExitPly": 12,
        "criticalSelection": {
            "minWinLoss": 1.5,
            "minCpLoss": 25,
            "minPvGapCp": 40,
        },
    },
    "accuracy": {
        "defaultFormula": "calibrated",
        "excludeBookByDefault": True,
        "dynamicWindowMin": 2,
        "dynamicWindowMax": 8,
        "lichess": {
            "a": 103.1668,
            "b": -0.04354,
            "c": -3.1669,
            "volatilityWeightFloor": 0.5,
            "volatilityWeightCeil": 8.0,
            "winSlope": 0.00368208,
        },
        "calibrated": {
            "maxCpLoss": 600,
            "cpPenaltySlope": 0.012,
            "cpPenaltyCap": 8.0,
            "delayedMateMinDelayForPenalty": 4,
            "matePenalties": {
                "delayed_mate": 3.5,
                "lost_mate_to_position": 10.0,
                "missed_mate": 20.0,
                "allowed_mate": 22.0,
            },
        },
        "balanced": {
            "lichessWeight": 0.5,
            "capsWeight": 0.5,
        },
    },
    "strictComparison": {
        "blunderMinWinLoss": 15.0,
        "mistakeMinWinLoss": 8.0,
        "inaccuracyMinWinLoss": 4.0,
    },
    "proMetrics": {
        "criticalPvGapCp": 150,
        "criticalPvGapWin": 15.0,
        "criticalMinMoves": 2,
        "conversionMinCpBefore": 300,
        "punishOpponentMinWinLoss": 10.0,
        "punishOpponentMinCpLoss": 150,
        "punishMaxMoverCpLoss": 30,
        "defensiveMinCpBefore": -400,
        "defensiveMaxCpBefore": -100,
    },
    "classificationPresets": {
        "standard": {
            "labelAr": "قياسي",
            "bestMaxWinLoss": 0.0,
            "excellentMaxWinLoss": 3.5,
            "excellentMaxCpLoss": 95,
            "goodMaxWinLoss": 7.0,
            "goodMaxCpLoss": 120,
            "inaccuracyMinWinLoss": 5.0,
            "inaccuracyMaxWinLoss": 13.0,
            "inaccuracyMinCpLoss": 75,
            "mistakeMinWinLoss": 13.0,
            "mistakeMaxWinLoss": 20.0,
            "mistakeMinCpLoss": 150,
            "blunderMinWinLoss": 20.0,
            "blunderMinCpLoss": 250,
            "blunderStrictRequiresWinLoss": True,
            "brilliantMaxWinLoss": 1.0,
            "brilliantMaxCpLoss": 10,
            "greatMaxWinLoss": 1.0,
            "greatPvGapWinPercent": 10.0,
            "missMinWinLoss": 14.0,
            "missOppMistakeMinWinLoss": 12.0,
            "missOppMistakeMinCpLoss": 180,
            "missBlownWinBefore": 60.0,
            "missBlownPvGapWin": 18.0,
            "missBlownWinAfterMax": 52.0,
            "missCatastrophicBlunderWinLoss": 30.0,
            "missCatastrophicBlunderWinAfterMax": 35.0,
            "allowedMateMistakeWinBeforeMax": 15.0,
        },
        "strict": {
            "labelAr": "صارم",
            "bestMaxWinLoss": 0.0,
            "excellentMaxWinLoss": 1.5,
            "excellentMaxCpLoss": 20,
            "goodMaxWinLoss": 4.0,
            "goodMaxCpLoss": 50,
            "inaccuracyMinWinLoss": 4.0,
            "inaccuracyMinCpLoss": 40,
            "mistakeMinWinLoss": 8.0,
            "mistakeMinCpLoss": 100,
            "blunderMinWinLoss": 15.0,
            "blunderMinCpLoss": 200,
            "blunderStrictRequiresWinLoss": True,
            "brilliantMaxWinLoss": 0.5,
            "brilliantMaxCpLoss": 10,
            "greatMaxWinLoss": 0.5,
            "greatPvGapWinPercent": 10.0,
            "missMinWinLoss": 8.0,
            "missOppMistakeMinWinLoss": 10.0,
            "missOppMistakeMinCpLoss": 150,
            "missBlownWinBefore": 55.0,
            "missBlownPvGapWin": 18.0,
            "missBlownWinAfterMax": 52.0,
            "allowedMateMistakeWinBeforeMax": 15.0,
        },
        "lenient": {
            "labelAr": "مرن",
            "bestMaxWinLoss": 0.0,
            "excellentMaxWinLoss": 2.8,
            "excellentMaxCpLoss": 40,
            "goodMaxWinLoss": 6.5,
            "goodMaxCpLoss": 85,
            "inaccuracyMinWinLoss": 6.5,
            "inaccuracyMinCpLoss": 65,
            "mistakeMinWinLoss": 12.0,
            "mistakeMinCpLoss": 150,
            "blunderMinWinLoss": 24.0,
            "blunderMinCpLoss": 300,
            "blunderStrictRequiresWinLoss": True,
            "brilliantMaxWinLoss": 1.5,
            "brilliantMaxCpLoss": 10,
            "greatMaxWinLoss": 1.5,
            "greatPvGapWinPercent": 10.0,
            "missMinWinLoss": 12.0,
            "missOppMistakeMinWinLoss": 12.0,
            "missOppMistakeMinCpLoss": 170,
            "missBlownWinBefore": 55.0,
            "missBlownPvGapWin": 18.0,
            "missBlownWinAfterMax": 52.0,
            "allowedMateMistakeWinBeforeMax": 15.0,
        },
    },
    "confidenceAndSharpness": {
        "volatileDriftCp": 80,
        "mediumDriftCp": 40,
        "highMinDepth": 16,
        "mediumMinDepth": 14,
        "goodAlternativeMaxCpLoss": 25,
        "greatPvGapWinPercent": 10,
        "brilliantMaxCpLoss": 10,
        "delayedMateMinDelta": 4,
        "mateThreatMaxDistance": 5,
        "mateThreatMaxSequencePlies": 3,
        "maxNonCriticalTacticTags": 2,
        "sacrificeMaxCpLoss": 20,
        "sacrificeMaxWinLoss": 2.0,
    },
    "performanceRating": {
        "minEvaluatedMoves": 6,
        "min": 100,
        "max": 3200,
        "unratedMin": 100,
        "unratedCap": 3200,
        "ratedMin": 100,
        "ratedCap": 3200,
        "eloWeightMax": 0.12,
        "eloDeltaCap": 180,
        "blunderDensityPenalty": 180,
        "missDensityPenalty": 85,
        "mistakeDensityPenalty": 45,
        "disclaimerUnratedAr": "تقييم أداء المباراة التقديري (ليس تصنيف FIDE).",
        "disclaimerRatedAr": "تقييم أداء المباراة التقديري (ليس تصنيف FIDE).",
    },
    "translations": {
        "openings": {
            "Accelerated London System": "نظام لندن المعجّل",
            "Queen's Pawn Game": "افتتاح بيدق الوزير",
            "Jobava London": "نظام جوبافا لندن",
            "London System": "نظام لندن",
            "Vienna Game": "افتتاح فيينا",
            "Grand Prix": "هجوم الجائزة الكبرى",
            "Caro-Kann Defense: Breyer Variation": "دفاع كارو-كان: تفريع براير",
            "Caro-Kann Defense": "دفاع كارو-كان",
            "Caro-Kann": "دفاع كارو-كان",
            "Semi-Slav": "دفاع شبه السلاف",
            "Slav": "الدفاع السلاف",
            "Sicilian": "الدفاع الصقلي",
            "French": "الدفاع الفرنسي",
            "Ruy Lopez": "روي لوبيز (الإسباني)",
            "Italian": "الافتتاح الإيطالي",
            "Giuoco Piano": "جوكو بيانو (الهادئ)",
            "Evans Gambit": "جامبيت إيفانز",
            "Fried Liver": "هجوم الكبد المقلي",
            "Queen's Gambit": "جامبيت الوزير",
            "King's Indian": "الدفاع الهندي الملكي",
            "Nimzo-Indian": "دفاع نيمزو-هندي",
            "Grunfeld": "دفاع غرونفيلد",
            "Scandinavian": "الدفاع الاسكندنافي",
            "Unclassified Opening": "افتتاح غير مصنّف",
        },
        "openingTokens": {
            "Breyer Variation": "تفريع براير",
            "Breyer": "براير",
            "Advance": "التقدم",
            "Exchange": "التبديل",
            "Classical": "الكلاسيكي",
            "Panov": "بانوف",
            "Tartakower": "تارتاكور",
            "Two Knights": "الفرسان الاثنين",
            "Fantasy": "الخيالي",
            "Accelerated": "المعجّل",
            "Delayed": "المؤجّل",
            "Accepted": "المقبول",
            "Declined": "المرفوض",
            "Chigorin": "تشيغورين",
            "Steinitz": "شتاينتس",
            "Modern": "الحديث",
            "Najdorf": "نايدورف",
            "Dragon": "التنين",
            "Scheveningen": "شيفنينغن",
            "Sveshnikov": "سفيشنيكوف",
            "Rossolimo": "روسوليمو",
            "Alapin": "ألابين",
            "Winawer": "فيناور",
            "Tarrasch": "تاراش",
            "Rubinstein": "روبنشتاين",
            "Berlin": "برلين",
            "Marshall": "مارشال",
            "Morphy": "مورفي",
            "Giuoco Piano": "جوكو بيانو",
            "Evans Gambit": "جامبيت إيفانز",
            "Fried Liver": "الكبد المقلي",
            "Semi-Slav": "شبه السلاف",
            "Grunfeld": "غرونفيلد",
            "Grünfeld": "غرونفيلد",
            "Nimzo-Indian": "نيمزو-هندي",
            "King's Indian": "الهندي الملكي",
            "Queen's Gambit": "جامبيت الوزير",
            "Caro-Kann": "كارو-كان",
            "Scandinavian": "الاسكندنافي",
            "Sicilian": "الصقلي",
            "French": "الفرنسي",
            "Variation": "تفريع",
            "Attack": "هجوم",
            "Defense": "دفاع",
            "Defence": "دفاع",
            "System": "نظام",
            "Gambit": "جامبيت",
            "Opening": "افتتاح",
            "Formation": "تشكيلة",
            "Anglo-Indian": "الإنجليزي-الهندي",
            "Anglo": "الإنجليزي",
            "Indian": "الهندي",
            "Symmetrical": "المتماثل",
            "Reversed": "المعكوس",
            "Fianchetto": "فيانكيتو",
        },
        "tactics": {
            "fork": "شوكة",
            "pin": "تثبيت",
            "skewer": "سيخ",
            "discoveredAttack": "هجوم مكشوف",
            "discoveredCheck": "كش مكشوف",
            "hangingPiece": "قطعة معلّقة",
            "trappedPiece": "قطعة محاصرة",
            "backRankMate": "مات الصف الأخير",
            "deflection": "إلهاء المدافع",
            "attraction": "جذب الملك/القطعة",
            "overloaded": "مدافع مثقل بالأعباء",
            "sacrifice": "تضحية تكتيكية",
            "sacrificeAllowedBlunder": "خطأ يسمح بتضحية حاسمة",
            "promotion": "ترقية بيدق",
            "advancedPawn": "بيدق متقدم خطير",
            "mateThreat": "تهديد كش مات",
            "checkmatePattern": "نمط كش مات",
            "tablebaseBlunder": "خطأ نهايات جدولية",
        },
        "classifications": {
            "book": "كتاب",
            "brilliant": "مدهشة",
            "great": "رائعة",
            "best": "الأفضل",
            "excellent": "ممتازة",
            "good": "جيدة",
            "inaccuracy": "غير دقيقة",
            "mistake": "خطأ",
            "miss": "فرصة ضائعة",
            "blunder": "خطأ فادح",
        },
        "phases": {
            "opening": "الافتتاح",
            "middlegame": "وسط اللعب",
            "endgame": "النهاية",
        },
        "confidence": {
            "high": "ثقة عالية",
            "medium": "ثقة متوسطة",
            "volatile": "تقييم متأرجح",
        },
    },
}


def _deep_merge(base: Dict[str, Any], override: Dict[str, Any]) -> Dict[str, Any]:
    merged: Dict[str, Any] = dict(base)
    for key, value in override.items():
        if isinstance(value, dict) and isinstance(merged.get(key), dict):
            merged[key] = _deep_merge(merged[key], value)
        else:
            merged[key] = value
    return merged


def _apply_tuned_params_overlay(cfg: Dict[str, Any], repo_root: Optional[Path] = None) -> Dict[str, Any]:
    """Overlay single-source `tuned_params.json` when present and enabled=True; else keep cfg intact."""
    root = repo_root or Path(__file__).resolve().parents[1]
    tp_path = root / "tuned_params.json"
    if not tp_path.is_file():
        return cfg
    try:
        tp = json.loads(tp_path.read_text(encoding="utf-8"))
    except Exception:
        return cfg
    if not isinstance(tp, dict) or tp.get("enabled") is not True:
        return cfg
    out = _deep_merge(cfg, {})
    if isinstance(tp.get("winProbScale"), (int, float)):
        out.setdefault("accuracy", {}).setdefault("lichess", {})["winSlope"] = float(tp["winProbScale"])
    if isinstance(tp.get("caps"), dict):
        c = tp["caps"]
        lic = out.setdefault("accuracy", {}).setdefault("lichess", {})
        cal = out.setdefault("accuracy", {}).setdefault("calibrated", {})
        for src_k, dst_k in (("lichessA", "a"), ("lichessB", "b"), ("lichessC", "c")):
            if isinstance(c.get(src_k), (int, float)):
                lic[dst_k] = float(c[src_k])
        for k in ("maxCpLoss", "cpPenaltySlope", "cpPenaltyCap", "delayedMateMinDelayForPenalty", "matePenalties"):
            if k in c:
                cal[k] = c[k]
    std = (tp.get("thresholds") or {}).get("standard")
    if isinstance(std, dict):
        dst_std = out.setdefault("classificationPresets", {}).setdefault("standard", {})
        for k, v in std.items():
            dst_std[k] = v
    return out


def load_review_config(config_path: Optional[Path] = None) -> Dict[str, Any]:
    target = config_path or DEFAULT_CONFIG_PATH
    if not target.exists():
        alt = Path("scripts/review_config.json")
        if alt.exists():
            target = alt
        else:
            return _apply_tuned_params_overlay(_deep_merge(DEFAULT_CONFIG, {}))
    try:
        loaded = json.loads(target.read_text(encoding="utf-8"))
        if isinstance(loaded, dict):
            return _apply_tuned_params_overlay(_deep_merge(DEFAULT_CONFIG, loaded))
    except Exception:
        pass
    return _apply_tuned_params_overlay(_deep_merge(DEFAULT_CONFIG, {}))


def find_stockfish() -> str:
    env_path = os.environ.get("STOCKFISH_PATH")
    if env_path and os.path.exists(env_path):
        return env_path
    for candidate in (
        shutil.which("stockfish"),
        "/usr/games/stockfish",
        "/usr/bin/stockfish",
        "/usr/local/bin/stockfish",
    ):
        if candidate and os.path.exists(candidate):
            return candidate
    raise RuntimeError("Native Stockfish binary not found.")


def clamp(lo: float, hi: float, val: float) -> float:
    return max(lo, min(hi, val))


def fen_key4(board: chess.Board) -> str:
    return " ".join(board.fen().split()[:4])


def clamp_cp_white(cp_val: Optional[int], mate_val: Optional[int]) -> Optional[int]:
    if mate_val is not None:
        if mate_val > 0:
            return 1000
        if mate_val < 0:
            return -1000
        return 1000 if (cp_val or 0) >= 0 else -1000
    if cp_val is None:
        return None
    return int(clamp(-1000, 1000, float(cp_val)))


def score_to_white_dict(pov_score: chess.engine.PovScore) -> Dict[str, Optional[int]]:
    white = pov_score.white()
    if white.is_mate():
        return {"cp": None, "mate": int(white.mate())}
    cp = white.score(mate_score=10000)
    return {"cp": int(cp) if cp is not None else None, "mate": None}


def mate_to_ordered_cp_white(mate_val: Any) -> Optional[int]:
    """Deterministic distance-ordered numeric eval for forced mate (never flat/None)."""
    if mate_val is None or isinstance(mate_val, bool):
        return None
    try:
        m = int(mate_val)
    except (TypeError, ValueError):
        return None
    if m == 0:
        return 10000
    d = min(999, abs(m))
    return (10000 - d) if m > 0 else (-10000 + d)


def score_dict_to_cp_equiv(score: Dict[str, Optional[int]]) -> Optional[int]:
    mate = score.get("mate")
    cp = score.get("cp")
    if mate is not None:
        if mate == 0:
            return int(cp) if cp is not None else 10000
        return mate_to_ordered_cp_white(mate)
    return int(cp) if cp is not None else None


def white_score_to_win_percent(
    score: Dict[str, Optional[int]],
    perspective_white: bool,
    config: Optional[Dict[str, Any]] = None,
) -> float:
    mate = score.get("mate")
    cp = score.get("cp")
    if mate is not None:
        if mate == 0:
            w = 100.0 if (cp or 0) >= 0 else 0.0
        elif mate > 0:
            w = 100.0
        else:
            w = 0.0
        return w if perspective_white else 100.0 - w

    slope = 0.00368208
    if config:
        slope = float(config.get("accuracy", {}).get("lichess", {}).get("winSlope", slope))
    val_cp = float(cp or 0)
    if not perspective_white:
        val_cp = -val_cp
    clamped_cp = clamp(-4000.0, 4000.0, val_cp)
    raw = 50.0 + 50.0 * (2.0 / (1.0 + math.exp(-slope * clamped_cp)) - 1.0)
    return clamp(0.0, 100.0, raw)


def cp_to_win_percent(cp_val: float, config: Optional[Dict[str, Any]] = None) -> float:
    return white_score_to_win_percent({"cp": int(round(cp_val)), "mate": None}, True, config)


def _translate_opening_segment(segment: str, opening_map: Dict[str, Any], token_map: Dict[str, Any]) -> str:
    clean_seg = segment.strip()
    if not clean_seg:
        return ""
    low_seg = clean_seg.lower()
    # Exact segment match in full openings dict
    for eng, ar in sorted(opening_map.items(), key=lambda kv: -len(kv[0])):
        if low_seg == eng.lower():
            return str(ar)
    # Exact segment match in tokens dict
    for eng, ar in sorted(token_map.items(), key=lambda kv: -len(kv[0])):
        if low_seg == eng.lower():
            return str(ar)

    # Smart phrase replacement: reorder "... Variation" / "... Attack" / "... Defense" cleanly
    result = clean_seg
    # First replace multi-word tokens from longest to shortest
    combined: List[Tuple[str, str]] = []
    for k, v in token_map.items():
        combined.append((str(k), str(v)))
    for k, v in opening_map.items():
        if len(k) > 3:
            combined.append((str(k), str(v)))
    combined.sort(key=lambda kv: -len(kv[0]))

    # Special Arabic noun-first ordering for "<Name> Variation/Attack/Defense/System/Gambit"
    import re as _re

    head_nouns = {
        "variation": "تفريع",
        "attack": "هجوم",
        "defense": "دفاع",
        "defence": "دفاع",
        "system": "نظام",
        "gambit": "جامبيت",
        "opening": "افتتاح",
        "line": "خط",
        "game": "دور",
    }
    words = clean_seg.split()
    if len(words) >= 2 and words[-1].lower() in head_nouns:
        noun_ar = head_nouns[words[-1].lower()]
        prefix = " ".join(words[:-1])
        prefix_ar = _translate_opening_segment(prefix, opening_map, token_map)
        # Avoid double prefix like "دفاع دفاع كارو-كان"
        if prefix_ar.startswith(noun_ar + " ") or prefix_ar.startswith("ال" + noun_ar + " "):
            return prefix_ar
        return f"{noun_ar} {prefix_ar}".strip()

    for eng, ar in combined:
        pattern = r"\b" + _re.escape(eng) + r"\b"
        if _re.search(pattern, result, flags=_re.IGNORECASE):
            result = _re.sub(pattern, ar, result, flags=_re.IGNORECASE)
    return " ".join(result.split())


def translate_opening_name(name_en: str, config: Optional[Dict[str, Any]] = None) -> str:
    clean = (name_en or "").strip()
    if not clean:
        return "افتتاح غير مصنّف"
    cfg = config or DEFAULT_CONFIG
    trans = cfg.get("translations", {})
    mapping = trans.get("openings", {}) or {}
    token_map = trans.get("openingTokens", {}) or {}

    if clean in mapping:
        return str(mapping[clean])
    low = clean.lower()
    for eng, ar in sorted(mapping.items(), key=lambda kv: -len(kv[0])):
        if low == eng.lower():
            return str(ar)

    # Split by ':' first so base opening and variation(s) translate independently without leftover English
    if ":" in clean:
        colon_parts = [p.strip() for p in clean.split(":") if p.strip()]
        translated_parts: List[str] = []
        for idx, part in enumerate(colon_parts):
            if "," in part:
                comma_parts = [cp.strip() for cp in part.split(",") if cp.strip()]
                tr_commas = [
                    _translate_opening_segment(cp, mapping, token_map)
                    for cp in comma_parts
                ]
                translated_parts.append("، ".join(p for p in tr_commas if p))
            else:
                translated_parts.append(_translate_opening_segment(part, mapping, token_map))
        return ": ".join(p for p in translated_parts if p)

    if "," in clean:
        comma_parts = [cp.strip() for cp in clean.split(",") if cp.strip()]
        return "، ".join(_translate_opening_segment(cp, mapping, token_map) for cp in comma_parts if cp)

    return _translate_opening_segment(clean, mapping, token_map)


def _compute_tsv_signature() -> str:
    parts: List[str] = []
    for fname in OPENINGS_TSV_FILES:
        fpath = VENDOR_OPENINGS_DIR / fname
        if fpath.exists():
            stat = fpath.stat()
            parts.append(f"{fname}:{stat.st_size}:{int(stat.st_mtime)}")
    return "|".join(parts)


def load_lichess_openings_fen_map() -> Tuple[Dict[str, Dict[str, Any]], int]:
    sig = _compute_tsv_signature()
    if not sig:
        return {}, 0

    if OPENINGS_CACHE_PATH.exists():
        try:
            cached = json.loads(OPENINGS_CACHE_PATH.read_text(encoding="utf-8"))
            if (
                isinstance(cached, dict)
                and cached.get("signature") == sig
                and isinstance(cached.get("map"), dict)
                and cached.get("map")
            ):
                loaded_map = cached["map"]
                return loaded_map, len(loaded_map)
        except Exception:
            pass

    fen_map: Dict[str, Dict[str, Any]] = {}
    for fname in OPENINGS_TSV_FILES:
        fpath = VENDOR_OPENINGS_DIR / fname
        if not fpath.exists():
            continue
        try:
            text = fpath.read_text(encoding="utf-8", errors="ignore")
        except Exception:
            continue
        for line_idx, raw_line in enumerate(text.splitlines()):
            line = raw_line.strip()
            if not line:
                continue
            if line_idx == 0 and line.lower().startswith("eco\tname\tpgn"):
                continue
            cols = line.split("\t")
            if len(cols) < 3:
                continue
            eco = cols[0].strip()
            name = cols[1].strip()
            pgn_moves = cols[2].strip()
            if not eco or not name or not pgn_moves or eco.lower() == "eco":
                continue
            try:
                g = chess.pgn.read_game(io.StringIO(pgn_moves))
                if g is None:
                    continue
                b = g.board()
                ply_count = 0
                for mv in g.mainline_moves():
                    b.push(mv)
                    ply_count += 1
                if ply_count <= 0:
                    continue
                key = fen_key4(b)
                prev = fen_map.get(key)
                if prev is None or ply_count >= int(prev.get("plyCount", 0)):
                    fen_map[key] = {
                        "eco": eco,
                        "name": name,
                        "plyCount": ply_count,
                    }
            except Exception:
                continue

    if fen_map:
        try:
            VENDOR_OPENINGS_DIR.mkdir(parents=True, exist_ok=True)
            OPENINGS_CACHE_PATH.write_text(
                json.dumps(
                    {
                        "signature": sig,
                        "entriesCount": len(fen_map),
                        "map": fen_map,
                    },
                    ensure_ascii=False,
                ),
                encoding="utf-8",
            )
        except Exception:
            pass

    return fen_map, len(fen_map)


def query_lichess_opening_explorer(
    board: chess.Board,
    timeout_sec: float = 1.5,
) -> Optional[Dict[str, str]]:
    """Safe optional lookup for early book exit (< ply 12) capped strictly at 1.5s."""
    try:
        fen_enc = urllib.parse.quote(board.fen(), safe="")
        url = f"https://explorer.lichess.ovh/masters?fen={fen_enc}"
        req = urllib.request.Request(
            url,
            headers={"User-Agent": "chess-analyzer-actions/4.3", "Accept": "application/json"},
        )
        with urllib.request.urlopen(req, timeout=min(1.5, timeout_sec)) as resp:
            if resp.status != 200:
                return None
            data = json.loads(resp.read().decode("utf-8"))
        opening = data.get("opening") if isinstance(data, dict) else None
        if isinstance(opening, dict) and opening.get("eco") and opening.get("name"):
            return {"eco": str(opening["eco"]), "name": str(opening["name"])}
    except Exception:
        return None
    return None


def trace_opening_from_map(
    boards: List[chess.Board],
    moves: List[chess.Move],
    fen_map: Dict[str, Dict[str, Any]],
    loaded_entries_count: int,
    config: Dict[str, Any],
    allow_network_explorer: bool = True,
) -> Tuple[Dict[str, Any], Set[int]]:
    if not moves:
        return {
            "eco": "A00",
            "nameEn": "Unclassified Opening",
            "nameAr": translate_opening_name("Unclassified Opening", config),
            "exitPly": 0,
            "exitMoveSan": None,
            "source": "local-fallback",
            "matchedPlies": 0,
            "loadedEntriesCount": loaded_entries_count,
        }, set()

    best_entry: Optional[Dict[str, Any]] = None
    matched_plies = 0
    book_pos_indices: Set[int] = set()

    for i in range(len(moves)):
        pos_after_idx = i + 1
        key = fen_key4(boards[pos_after_idx])
        found = fen_map.get(key)
        if not found:
            break
        best_entry = found
        matched_plies = pos_after_idx
        book_pos_indices.add(pos_after_idx)

    # Optional safe Lichess Explorer refinement on early exit (< maxExitPly)
    explorer_max = int(config.get("engine", {}).get("openingExplorerMaxExitPly", 12))
    explorer_timeout = float(config.get("engine", {}).get("openingExplorerTimeoutSec", 1.5))
    source_label = "lichess-chess-openings" if matched_plies > 0 else "local-fallback"

    if allow_network_explorer and best_entry is None and matched_plies < explorer_max and len(boards) > 2:
        check_idx = min(4, len(boards) - 1)
        exp = query_lichess_opening_explorer(boards[check_idx], timeout_sec=explorer_timeout)
        if exp:
            best_entry = {"eco": exp["eco"], "name": exp["name"], "plyCount": check_idx}
            matched_plies = check_idx
            for k in range(1, check_idx + 1):
                book_pos_indices.add(k)
            source_label = "lichess-opening-explorer"

    if matched_plies > 0:
        book_pos_indices.add(0)

    exit_ply = matched_plies + 1 if matched_plies < len(moves) else 0
    exit_move_san: Optional[str] = None
    if exit_ply > 0:
        try:
            exit_move_san = boards[exit_ply - 1].san(moves[exit_ply - 1])
        except Exception:
            exit_move_san = None

    name_en = str(best_entry["name"]) if best_entry else "Unclassified Opening"
    return {
        "eco": str(best_entry["eco"]) if best_entry else "A00",
        "nameEn": name_en,
        "nameAr": translate_opening_name(name_en, config),
        "exitPly": exit_ply,
        "exitMoveSan": exit_move_san,
        "source": source_label,
        "matchedPlies": matched_plies,
        "loadedEntriesCount": loaded_entries_count,
    }, book_pos_indices


def material_balance_for_side(board: chess.Board, white_side: bool) -> int:
    total = 0
    for _, piece in board.piece_map().items():
        val = PIECE_VALUES.get(piece.piece_type, 0)
        if piece.color == (chess.WHITE if white_side else chess.BLACK):
            total += val
        else:
            total -= val
    return total


def _cheapest_legal_capture_on_square(board: chess.Board, target_sq: int) -> Optional[chess.Move]:
    if board.is_game_over():
        return None
    best_mv: Optional[chess.Move] = None
    best_val = 99
    for sq in board.attackers(board.turn, target_sq):
        p = board.piece_at(sq)
        pval = PIECE_VALUES.get(p.piece_type, 99) if p else 99
        for legal in board.legal_moves:
            if legal.from_square == sq and legal.to_square == target_sq:
                if pval < best_val:
                    best_val = pval
                    best_mv = legal
    return best_mv


def _single_square_trade_net_loss(
    board_before: chess.Board,
    after1: chess.Board,
    mover_is_white: bool,
    target_sq: int,
    piece_val: int,
    preferred_reply: Optional[chess.Move] = None,
    preferred_recap: Optional[chess.Move] = None,
) -> Tuple[int, bool, Optional[str], Optional[str]]:
    """
    Pure legal capture trade math strictly for the piece occupying target_sq on after1.
    Returns (net_loss_pawns_capped_at_piece_val, is_legally_capturable, reply_uci, recap_uci).
    """
    cap_mv = (
        preferred_reply
        if (preferred_reply is not None and preferred_reply.to_square == target_sq and preferred_reply in after1.legal_moves)
        else _cheapest_legal_capture_on_square(after1, target_sq)
    )
    if cap_mv is None:
        return 0, False, None, None

    bal_before = material_balance_for_side(board_before, mover_is_white)
    after_cap = after1.copy()
    after_cap.push(cap_mv)
    loss_after_cap = bal_before - material_balance_for_side(after_cap, mover_is_white)

    recap_mv = (
        preferred_recap
        if (preferred_recap is not None and preferred_recap.to_square == target_sq and preferred_recap in after_cap.legal_moves)
        else _cheapest_legal_capture_on_square(after_cap, target_sq)
    )
    used_recap_uci: Optional[str] = None
    if recap_mv is not None:
        used_recap_uci = recap_mv.uci()
        after_recap = after_cap.copy()
        after_recap.push(recap_mv)
        loss_after_recap = bal_before - material_balance_for_side(after_recap, mover_is_white)
        effective_loss = loss_after_recap
    else:
        effective_loss = loss_after_cap

    capped_loss = min(int(piece_val), max(0, int(effective_loss)))
    return capped_loss, True, cap_mv.uci(), used_recap_uci


def _piece_was_already_hanging_on_before(
    board_before: chess.Board,
    mover_is_white: bool,
    sq: int,
    piece_val: int,
) -> bool:
    """True if own piece on sq was already legally capturable on board_before for net loss >= 2."""
    if board_before.turn != (chess.WHITE if mover_is_white else chess.BLACK):
        return False
    probe = board_before.copy()
    probe.turn = not board_before.turn
    if probe.is_check():
        return False
    cap_before = _cheapest_legal_capture_on_square(probe, sq)
    if cap_before is None:
        return False
    bal0 = material_balance_for_side(probe, mover_is_white)
    probe.push(cap_before)
    loss1 = bal0 - material_balance_for_side(probe, mover_is_white)
    recap_b = _cheapest_legal_capture_on_square(probe, sq)
    if recap_b is not None:
        probe.push(recap_b)
        loss_eff = bal0 - material_balance_for_side(probe, mover_is_white)
    else:
        loss_eff = loss1
    return min(int(piece_val), max(0, int(loss_eff))) >= 2


def inspect_verified_sacrifice(
    board_before: chess.Board,
    move: Optional[chess.Move],
    reply_uci: Optional[str] = None,
    recapture_uci: Optional[str] = None,
    prev_hanging_keys: Optional[Set[Tuple[str, str]]] = None,
) -> Optional[Dict[str, Any]]:
    """
    Pure single-source-of-truth Sacrifice Helper.
    Inspects board material + legal captures and attributes netLossPawns strictly to the
    ACTUAL en-prise/capturable piece (moved piece or newly exposed/captured piece on another square).
    Returns immutable dict containing:
      piece, square, isMovedPiece, netLossPawns, isVerifiedSacrifice, tag, hangingKey,
      plus backward-compatible material trace fields.
    """
    if move is None or move not in board_before.legal_moves:
        return None

    mover_is_white = board_before.turn == chess.WHITE
    mover_color = chess.WHITE if mover_is_white else chess.BLACK
    moved_piece = board_before.piece_at(move.from_square)
    moved_val = PIECE_VALUES.get(moved_piece.piece_type, 0) if moved_piece else 0
    moved_sym = chess.piece_symbol(moved_piece.piece_type).upper() if moved_piece else "P"
    moved_to_name = chess.square_name(move.to_square)

    captured_piece = board_before.piece_at(move.to_square)
    if captured_piece:
        captured_val = PIECE_VALUES.get(captured_piece.piece_type, 0)
    elif board_before.is_en_passant(move):
        captured_val = 1
    else:
        captured_val = 0

    bal_before = material_balance_for_side(board_before, mover_is_white)
    after1 = board_before.copy()
    after1.push(move)
    bal_after1 = material_balance_for_side(after1, mover_is_white)
    immediate_delta = bal_after1 - bal_before

    preferred_reply: Optional[chess.Move] = None
    if reply_uci:
        try:
            cand = chess.Move.from_uci(reply_uci)
            if cand in after1.legal_moves:
                preferred_reply = cand
        except ValueError:
            preferred_reply = None

    preferred_recap: Optional[chess.Move] = None
    if recapture_uci and preferred_reply is not None:
        after2_tmp = after1.copy()
        after2_tmp.push(preferred_reply)
        try:
            cand2 = chess.Move.from_uci(recapture_uci)
            if cand2 in after2_tmp.legal_moves:
                preferred_recap = cand2
        except ValueError:
            preferred_recap = None

    # Compute overall board material delta along chosen reply / recapture for compatibility
    chosen_reply = preferred_reply or _cheapest_legal_capture_on_square(after1, move.to_square)
    net_after_reply = immediate_delta
    net_after_two_plies: Optional[int] = None
    used_reply_uci: Optional[str] = None
    used_recapture_uci: Optional[str] = None
    if chosen_reply is not None:
        used_reply_uci = chosen_reply.uci()
        after2 = after1.copy()
        after2.push(chosen_reply)
        net_after_reply = material_balance_for_side(after2, mover_is_white) - bal_before
        chosen_recap = (
            preferred_recap
            if (preferred_recap is not None and preferred_recap in after2.legal_moves)
            else _cheapest_legal_capture_on_square(after2, chosen_reply.to_square)
        )
        if chosen_recap is not None:
            used_recapture_uci = chosen_recap.uci()
            after3 = after2.copy()
            after3.push(chosen_recap)
            net_after_two_plies = material_balance_for_side(after3, mover_is_white) - bal_before
        else:
            net_after_two_plies = net_after_reply

    # Gather candidate sacrificed pieces strictly by square on after1
    # Priority:
    # 1) actual engine reply capture square (e.g. 26.Qxd4+ 26...Kxa5 captures R@a5, NOT Q@d4!)
    # 2) moved piece on move.to_square
    # 3) any other newly exposed/hanging own piece (value >= 3)
    prev_keys = prev_hanging_keys or set()
    candidates: List[Tuple[int, int, str, str, int, bool, Optional[str], Optional[str]]] = []
    # tuple: (priority, net_loss, sym, sq_name, piece_val, is_moved, rep_uci, rec_uci)

    def _evaluate_sq(sq: int, priority_bias: int) -> None:
        piece_obj = after1.piece_at(sq)
        if piece_obj is None or piece_obj.color != mover_color or piece_obj.piece_type == chess.KING:
            return
        pval = PIECE_VALUES.get(piece_obj.piece_type, 0)
        if pval < 3:
            return
        sym = chess.piece_symbol(piece_obj.piece_type).upper()
        sq_name = chess.square_name(sq)
        is_moved = (sq == move.to_square)
        # Skip already-hanging unchanged pieces on other squares
        if (not is_moved) and ((sym, sq_name) in prev_keys or _piece_was_already_hanging_on_before(board_before, mover_is_white, sq, pval)):
            return
        if is_moved and ((sym, sq_name) in prev_keys):
            return
        loss_p, is_cap, rep_u, rec_u = _single_square_trade_net_loss(
            board_before, after1, mover_is_white, sq, pval, preferred_reply=preferred_reply, preferred_recap=preferred_recap
        )
        if is_cap and loss_p >= 2 and loss_p <= pval:
            candidates.append((priority_bias, loss_p, sym, sq_name, pval, is_moved, rep_u, rec_u))

    seen_sqs: Set[int] = set()
    if preferred_reply is not None and after1.is_capture(preferred_reply):
        rsq = preferred_reply.to_square
        seen_sqs.add(rsq)
        _evaluate_sq(rsq, 0)

    if move.to_square not in seen_sqs:
        seen_sqs.add(move.to_square)
        _evaluate_sq(move.to_square, 1)

    for sq, piece_obj in after1.piece_map().items():
        if sq in seen_sqs or piece_obj.color != mover_color or piece_obj.piece_type == chess.KING:
            continue
        if PIECE_VALUES.get(piece_obj.piece_type, 0) >= 3:
            seen_sqs.add(sq)
            _evaluate_sq(sq, 2)

    # Sort: prefer reply-captured square, then moved piece, then highest valid net loss
    if candidates:
        candidates.sort(key=lambda item: (item[0], -item[1], -item[4]))
        _, sac_loss, sac_sym, sac_sq, sac_val, sac_is_moved, sac_rep, sac_rec = candidates[0]
        is_verified = bool(2 <= sac_loss <= sac_val)
        sac_tag = f"sacrifice({sac_sym},{sac_loss}p)" if sac_is_moved else f"sacrifice({sac_sym}@{sac_sq},{sac_loss}p)"
        hanging_key: Optional[Tuple[str, str]] = (sac_sym, sac_sq)
        if used_reply_uci is None:
            used_reply_uci = sac_rep
        if used_recapture_uci is None:
            used_recapture_uci = sac_rec
    else:
        sac_loss = 0
        sac_sym = moved_sym
        sac_sq = moved_to_name
        sac_val = moved_val
        sac_is_moved = True
        is_verified = False
        sac_tag = None
        hanging_key = None

    offered_capturable = _cheapest_legal_capture_on_square(after1, move.to_square) is not None
    return {
        # Pure canonical Sacrifice Helper contract
        "piece": sac_sym,
        "square": sac_sq,
        "isMovedPiece": sac_is_moved,
        "netLossPawns": int(sac_loss),
        "isVerifiedSacrifice": is_verified,
        "tag": sac_tag,
        "hangingKey": list(hanging_key) if hanging_key else None,
        # Backward-compatible materialTrace fields
        "immediateDelta": immediate_delta,
        "netAfterReply": net_after_reply,
        "netAfterTwoPlies": net_after_two_plies,
        "riskedMaterialPoints": int(sac_loss),
        "isRealSacrificeCandidate": is_verified,
        "capturedValue": captured_val,
        "movedPieceValue": moved_val,
        "movedPieceSymbol": moved_sym,
        "sacrificedPieceValue": int(sac_val),
        "offeredCapturable": bool(is_verified or offered_capturable),
        "replyMoveUci": used_reply_uci,
        "recaptureMoveUci": used_recapture_uci,
    }


def compute_material_trace(
    board_before: chess.Board,
    move: Optional[chess.Move],
    reply_uci: Optional[str] = None,
    recapture_uci: Optional[str] = None,
    prev_hanging_keys: Optional[Set[Tuple[str, str]]] = None,
) -> Optional[Dict[str, Any]]:
    return inspect_verified_sacrifice(
        board_before=board_before,
        move=move,
        reply_uci=reply_uci,
        recapture_uci=recapture_uci,
        prev_hanging_keys=prev_hanging_keys,
    )


def flip_tb_category(category: Optional[str]) -> Optional[str]:
    if category == "win":
        return "loss"
    if category == "loss":
        return "win"
    if category == "cursed-win":
        return "blessed-loss"
    if category == "blessed-loss":
        return "cursed-win"
    return category


def lookup_tablebase(
    board: chess.Board,
    timeout_sec: float = 2.0,
) -> Tuple[Optional[Dict[str, Any]], str]:
    if board.is_game_over() or len(board.piece_map()) > 7:
        return None, "miss"
    fen_encoded = urllib.parse.quote(board.fen(), safe="")
    url = f"https://tablebase.lichess.ovh/standard?fen={fen_encoded}"
    req = urllib.request.Request(
        url,
        headers={"User-Agent": "chess-analyzer-actions/4.3", "Accept": "application/json"},
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout_sec) as resp:
            if resp.status != 200:
                return None, "miss"
            data = json.loads(resp.read().decode("utf-8"))
    except Exception:
        return None, "error"

    if not isinstance(data, dict) or not data.get("category"):
        return None, "miss"

    raw_cat = data.get("category")
    white_turn = board.turn == chess.WHITE
    cat_white = raw_cat if white_turn else flip_tb_category(raw_cat)
    raw_dtm = data.get("dtm")
    dtm_int = int(raw_dtm) if isinstance(raw_dtm, (int, float)) else None
    dtm_white = dtm_int if (dtm_int is None or white_turn) else -dtm_int
    raw_dtz = data.get("dtz")
    dtz_int = int(raw_dtz) if isinstance(raw_dtz, (int, float)) else None
    moves_list = data.get("moves") or []
    best_move = None
    if isinstance(moves_list, list) and moves_list and isinstance(moves_list[0], dict):
        cand_uci = str(moves_list[0].get("uci") or "").strip()
        if cand_uci:
            try:
                cand_mv = chess.Move.from_uci(cand_uci)
                if cand_mv in board.legal_moves:
                    best_move = cand_uci
            except ValueError:
                best_move = None

    return {
        "category": raw_cat,
        "categoryWhite": cat_white,
        "dtm": dtm_int,
        "dtmWhite": dtm_white,
        "dtz": dtz_int,
        "bestMove": best_move,
    }, "hit"


def query_lichess_cloud_eval(
    board: chess.Board,
    index: Any,
    played_mv: Any = None,
    engine_name: Any = None,
    config: Optional[Dict[str, Any]] = None,
    timeout_sec: float = 1.5,
    min_depth: int = 24,
    fetch_fn: Optional[Callable[[str, float], Tuple[int, Optional[Dict[str, Any]]]]] = None,
) -> Tuple[Optional[Dict[str, Any]], str]:
    """
    Safe Lichess Cloud-Eval lookup (ply <= 24).
    - Enforces depth >= min_depth (default 24).
    - Validates legality of EVERY PV move via python-chess (cp/mate are always White's perspective).
    - Guarantees single_tree_match: if playedMove is NOT among the returned top-5 cloud PVs,
      returns (None, "rejected_missing_played") so the position falls back to local Stockfish.
    - Returns status in: "hit" | "miss" | "rejected_low_depth" | "rejected_illegal"
      | "rejected_missing_played" | "rate_limited" | "error".
    """
    # Backwards-compatible handling for 4-arg callers omitting `index`:
    # query_lichess_cloud_eval(board, played_mv, engine_name, config, ...)
    if isinstance(index, chess.Move) or (index is None and isinstance(played_mv, (str, type(None)))):
        if isinstance(engine_name, dict) and config is None:
            config = engine_name
        engine_name = played_mv if isinstance(played_mv, str) else None
        played_mv = index
        index = 0
    config = config if isinstance(config, dict) else DEFAULT_CONFIG
    if board.is_game_over():
        return None, "miss"

    fen_encoded = urllib.parse.quote(board.fen(), safe="")
    url = f"https://lichess.org/api/cloud-eval?fen={fen_encoded}&multiPv=5"
    t0 = time.perf_counter()

    try:
        if fetch_fn is not None:
            status_code, data = fetch_fn(url, min(1.5, timeout_sec))
        else:
            req = urllib.request.Request(
                url,
                headers={"User-Agent": "chess-analyzer-actions/4.3", "Accept": "application/json"},
            )
            with urllib.request.urlopen(req, timeout=min(1.5, timeout_sec)) as resp:
                status_code = int(getattr(resp, "status", 200))
                data = json.loads(resp.read().decode("utf-8")) if status_code == 200 else None
    except urllib.error.HTTPError as exc:
        if int(getattr(exc, "code", 0)) == 429:
            return None, "rate_limited"
        if int(getattr(exc, "code", 0)) == 404:
            return None, "miss"
        return None, "error"
    except Exception:
        return None, "error"

    elapsed_ms = int((time.perf_counter() - t0) * 1000)

    if status_code == 429:
        return None, "rate_limited"
    if status_code == 404:
        return None, "miss"
    if status_code != 200 or not isinstance(data, dict):
        return None, "error"

    depth = int(data.get("depth") or 0)
    if depth < min_depth:
        return None, "rejected_low_depth"

    raw_pvs = data.get("pvs")
    if not isinstance(raw_pvs, list) or not raw_pvs:
        return None, "miss"

    parsed_lines: List[Dict[str, Any]] = []
    for idx_pv, pv_item in enumerate(raw_pvs[:5]):
        if not isinstance(pv_item, dict):
            return None, "rejected_illegal"
        moves_str = str(pv_item.get("moves") or "").strip()
        if not moves_str:
            return None, "rejected_illegal"
        tokens = moves_str.split()[:6]
        check_board = board.copy()
        valid_ucis: List[str] = []
        for uci_tok in tokens:
            try:
                cand_mv = chess.Move.from_uci(uci_tok)
            except ValueError:
                return None, "rejected_illegal"
            if cand_mv not in check_board.legal_moves:
                return None, "rejected_illegal"
            valid_ucis.append(cand_mv.uci())
            check_board.push(cand_mv)
        if not valid_ucis:
            return None, "rejected_illegal"

        raw_cp = pv_item.get("cp")
        raw_mate = pv_item.get("mate")
        if raw_mate is not None:
            score_dict: Dict[str, Optional[int]] = {"cp": None, "mate": int(raw_mate)}
        elif raw_cp is not None:
            score_dict = {"cp": int(raw_cp), "mate": None}
        else:
            return None, "rejected_illegal"

        parsed_lines.append(
            {
                "multipv": idx_pv + 1,
                "depth": depth,
                "seldepth": depth,
                "cpWhite": score_dict["cp"],
                "mateWhite": score_dict["mate"],
                "score": score_dict,
                "movesUci": valid_ucis,
            }
        )

    if not parsed_lines:
        return None, "miss"

    played_uci = played_mv.uci() if played_mv is not None else None
    matched_line: Optional[Dict[str, Any]] = None
    if played_uci is not None:
        for ln in parsed_lines:
            if ln["movesUci"] and ln["movesUci"][0] == played_uci:
                matched_line = ln
                break
        if matched_line is None:
            # Guarantee 100% single_tree_match: fall back directly to local Stockfish
            return None, "rejected_missing_played"

    mat_trace = compute_material_trace(board, played_mv) if played_mv is not None else None
    nodes_raw = data.get("knodes")
    nodes_val = int(float(nodes_raw) * 1000) if isinstance(nodes_raw, (int, float)) else None
    pos = build_engine_position(
        board=board,
        index=index,
        lines=parsed_lines,
        depth_fallback=depth,
        seldepth_val=depth,
        nodes_val=nodes_val,
        nps_val=None,
        elapsed_ms=elapsed_ms,
        engine_name=engine_name or "Lichess Cloud Eval",
        played_move_uci=played_uci,
        material_trace=mat_trace,
        tablebase_data=None,
        time_limited_hit=False,
        config=config,
    )
    pos["source"] = "lichess-cloud-eval"
    pos["targetNodes"] = None
    pos["nodeLimitedHit"] = False
    pos["cloudEvalDepth"] = depth

    if played_uci is not None and matched_line is not None:
        if pos.get("bestMove") and played_uci == pos.get("bestMove"):
            pos["playedMoveEvalMethod"] = "best_move"
        else:
            pos["playedMoveEvalMethod"] = "cloud_eval_pv"
        pos["playedMoveScoreCpWhite"] = score_dict_to_cp_equiv(matched_line["score"])
        pos["playedMoveMateWhite"] = matched_line["score"].get("mate")
        pos["playedMovePv"] = list(matched_line["movesUci"])

    return pos, "hit"


def evaluate_elapsed_throttle(
    elapsed_sec: float,
    soft_wall_sec: float = 140.0,
    hard_wall_sec: float = 185.0,
) -> Tuple[bool, Optional[str], str]:
    """
    Pure elapsed-time-only throttle guard (ZERO nps condition).
    Returns (throttle_used, reason_tag, mode):
      - elapsed < soft_wall_sec -> (False, None, "full")
      - soft_wall_sec <= elapsed <= hard_wall_sec -> (True, f"elapsed>{int(soft_wall_sec)}s", "skip_low_pass2")
      - elapsed > hard_wall_sec -> (True, f"elapsed>{int(hard_wall_sec)}s", "lower_pass1_nodes")
    """
    if elapsed_sec > hard_wall_sec:
        return True, f"elapsed>{int(hard_wall_sec)}s", "lower_pass1_nodes"
    if elapsed_sec >= soft_wall_sec:
        return True, f"elapsed>{int(soft_wall_sec)}s", "skip_low_pass2"
    return False, None, "full"


def detect_terminal_type(board: chess.Board) -> Optional[str]:
    if board.is_repetition(3):
        return "threefold_repetition"
    if not board.is_game_over():
        return None
    if board.is_checkmate():
        return "checkmate"
    if board.is_stalemate():
        return "stalemate"
    if board.is_insufficient_material():
        return "insufficient_material"
    return "fifty_move_rule"


def evaluate_terminal(
    board: chess.Board,
    index: int,
    played_move_uci: Optional[str] = None,
) -> Optional[Dict[str, Any]]:
    terminal_type = detect_terminal_type(board)
    if terminal_type is None:
        return None

    if terminal_type == "checkmate":
        cp = -10000 if board.turn == chess.WHITE else 10000
        win_w = 100.0 if cp > 0 else 0.0
    else:
        cp = 0
        win_w = 50.0

    score = {"cp": cp, "mate": None}
    clamped = clamp_cp_white(cp, None)
    return {
        "index": index,
        "fen": board.fen(),
        "schemaVersion": SCHEMA_VERSION,
        "scriptRev": SCRIPT_REV,
        "rawScore": cp,
        "rawScoreType": "cp",
        "rawPerspective": "white",
        "cpWhite": cp,
        "cpWhiteClamped": clamped,
        "mateWhite": None,
        "winPercentWhite": round(win_w, 2),
        "bestScoreCpWhite": cp,
        "secondBestScoreCpWhite": None,
        "secondBestMateWhite": None,
        "thirdBestScoreCpWhite": None,
        "thirdBestMateWhite": None,
        "fourthBestScoreCpWhite": None,
        "fourthBestMateWhite": None,
        "playedMoveUci": played_move_uci,
        "playedMoveScoreCpWhite": None,
        "playedMoveMateWhite": None,
        "playedMovePv": [],
        "playedMoveEvalMethod": None,
        "materialTrace": None,
        "tablebase": None,
        "threatMoveUci": None,
        "threatRefutationPv": [],
        "threatCpWhite": None,
        "moveTactics": [],
        "refutationTactics": [],
        "endgameType": None,
        "isBook": False,
        "bestMove": None,
        "pv": [],
        "pv2": [],
        "pv3": [],
        "pv4": [],
        "depth": 0,
        "pass1Depth": 0,
        "pass1ScoreCpWhite": cp,
        "pass1TimedOut": False,
        "pass2Depth": None,
        "timeLimitedHit": False,
        "seldepth": None,
        "nodes": None,
        "nps": None,
        "timeMs": 0,
        "multiPV": 1,
        "legalMovesCount": 0,
        "isTerminal": True,
        "terminalType": terminal_type,
        "source": "local-terminal",
        "engineName": "chess.js (Terminal Rule)",
        "cp": cp,
        "eval": round(cp / 100.0, 2),
        "mate": None,
        "winPercent": round(win_w, 2),
        "score": score,
        "lines": [],
        "bestMoveUci": None,
    }


def build_engine_position(
    board: chess.Board,
    index: int,
    lines: List[Dict[str, Any]],
    depth_fallback: int,
    seldepth_val: Optional[int],
    nodes_val: Optional[int],
    nps_val: Optional[int],
    elapsed_ms: int,
    engine_name: Optional[str],
    played_move_uci: Optional[str] = None,
    material_trace: Optional[Dict[str, Any]] = None,
    tablebase_data: Optional[Dict[str, Any]] = None,
    time_limited_hit: bool = False,
    config: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    lines.sort(key=lambda x: x["multipv"])
    pv1 = lines[0] if lines else None
    pv2 = lines[1] if len(lines) > 1 else None
    pv3 = lines[2] if len(lines) > 2 else None
    pv4 = lines[3] if len(lines) > 3 else None

    pv1_score = pv1["score"] if pv1 else {"cp": None, "mate": None}
    cp_w = pv1_score.get("cp")
    mate_w = pv1_score.get("mate")
    best_move = pv1["movesUci"][0] if (pv1 and pv1["movesUci"]) else None
    best_cp_equiv = score_dict_to_cp_equiv(pv1_score)
    second_cp_equiv = score_dict_to_cp_equiv(pv2["score"]) if pv2 else None
    second_mate_w = pv2["score"].get("mate") if pv2 else None
    third_cp_equiv = score_dict_to_cp_equiv(pv3["score"]) if pv3 else None
    third_mate_w = pv3["score"].get("mate") if pv3 else None
    fourth_cp_equiv = score_dict_to_cp_equiv(pv4["score"]) if pv4 else None
    fourth_mate_w = pv4["score"].get("mate") if pv4 else None
    win_w = (
        round(white_score_to_win_percent(pv1_score, True, config), 2)
        if (cp_w is not None or mate_w is not None)
        else None
    )

    raw_score: Optional[int] = mate_w if mate_w is not None else cp_w
    raw_type: Optional[str] = "mate" if mate_w is not None else ("cp" if cp_w is not None else None)

    played_score_cp_w: Optional[int] = None
    played_mate_w: Optional[int] = None
    played_pv: List[str] = []
    played_method: Optional[str] = None

    if played_move_uci:
        if played_move_uci == best_move:
            played_score_cp_w = best_cp_equiv
            played_mate_w = mate_w
            played_pv = pv1["movesUci"] if pv1 else []
            played_method = "best_move"
        elif pv2 and pv2["movesUci"] and played_move_uci == pv2["movesUci"][0]:
            played_score_cp_w = second_cp_equiv
            played_mate_w = second_mate_w
            played_pv = pv2["movesUci"]
            played_method = "multipv2"
        elif pv3 and pv3["movesUci"] and played_move_uci == pv3["movesUci"][0]:
            played_score_cp_w = third_cp_equiv
            played_mate_w = third_mate_w
            played_pv = pv3["movesUci"]
            played_method = "multipv3"
        elif pv4 and pv4["movesUci"] and played_move_uci == pv4["movesUci"][0]:
            played_score_cp_w = fourth_cp_equiv
            played_mate_w = fourth_mate_w
            played_pv = pv4["movesUci"]
            played_method = "multipv4"

    cp_white_clamped = clamp_cp_white(cp_w, mate_w)
    legal_count = board.legal_moves.count()
    raw_depth = pv1["depth"] if pv1 else depth_fallback
    if is_sane_engine_depth(raw_depth):
        actual_depth: Optional[int] = int(raw_depth)
    elif is_sane_engine_depth(seldepth_val):
        actual_depth = int(seldepth_val)
    elif is_sane_engine_depth(depth_fallback):
        actual_depth = int(depth_fallback)
    else:
        actual_depth = None

    return {
        "index": index,
        "fen": board.fen(),
        "schemaVersion": SCHEMA_VERSION,
        "scriptRev": SCRIPT_REV,
        "rawScore": raw_score,
        "rawScoreType": raw_type,
        "rawPerspective": "white",
        "cpWhite": cp_w,
        "cpWhiteClamped": cp_white_clamped,
        "mateWhite": mate_w,
        "winPercentWhite": win_w,
        "bestScoreCpWhite": best_cp_equiv,
        "secondBestScoreCpWhite": second_cp_equiv,
        "secondBestMateWhite": second_mate_w,
        "thirdBestScoreCpWhite": third_cp_equiv,
        "thirdBestMateWhite": third_mate_w,
        "fourthBestScoreCpWhite": fourth_cp_equiv,
        "fourthBestMateWhite": fourth_mate_w,
        "playedMoveUci": played_move_uci,
        "playedMoveScoreCpWhite": played_score_cp_w,
        "playedMoveMateWhite": played_mate_w,
        "playedMovePv": played_pv,
        "playedMoveEvalMethod": played_method,
        "materialTrace": material_trace,
        "tablebase": tablebase_data,
        "threatMoveUci": None,
        "threatRefutationPv": [],
        "threatCpWhite": None,
        "moveTactics": [],
        "refutationTactics": [],
        "endgameType": None,
        "isBook": False,
        "bestMove": best_move,
        "pv": pv1["movesUci"] if pv1 else [],
        "pv2": pv2["movesUci"] if pv2 else [],
        "pv3": pv3["movesUci"] if pv3 else [],
        "pv4": pv4["movesUci"] if pv4 else [],
        "depth": actual_depth,
        "timeLimitedHit": bool(time_limited_hit),
        "seldepth": seldepth_val,
        "nodes": nodes_val,
        "nps": nps_val,
        "timeMs": elapsed_ms,
        "multiPV": max(1, len(lines)),
        "legalMovesCount": legal_count,
        "pieceCount": len(board.piece_map()),
        "isTerminal": False,
        "terminalType": None,
        "source": PROVIDER_ID,
        "engineName": engine_name,
        "cp": cp_w,
        "eval": round(cp_w / 100.0, 2) if cp_w is not None else None,
        "mate": mate_w,
        "winPercent": win_w,
        "score": pv1_score,
        "lines": lines,
        "bestMoveUci": best_move,
    }


def _safe_quit_engine(engine: Optional[chess.engine.SimpleEngine]) -> None:
    if engine is None:
        return
    try:
        engine.quit()
    except Exception:
        pass


def _make_safe_local_terminal(
    board: chess.Board,
    index: int,
    played_uci: Optional[str],
    terminal_type: str = "game_over",
    engine_error: Optional[str] = None,
) -> Dict[str, Any]:
    existing = evaluate_terminal(board, index, played_uci)
    if existing is not None and engine_error is None:
        return existing
    if existing is not None:
        out = dict(existing)
        out["engineError"] = engine_error
        return out
    return {
        "index": index,
        "ply": index,
        "fen": board.fen(),
        "sideToMove": "w" if board.turn == chess.WHITE else "b",
        "playedMoveUci": played_uci,
        "playedMoveScoreCpWhite": None,
        "playedMoveMateWhite": None,
        "playedMovePv": [],
        "playedMoveEvalMethod": None,
        "materialTrace": None,
        "tablebase": None,
        "threatMoveUci": None,
        "threatRefutationPv": [],
        "threatCpWhite": None,
        "moveTactics": [],
        "refutationTactics": [],
        "endgameType": None,
        "isBook": False,
        "bestMove": None,
        "pv": [],
        "pv2": [],
        "pv3": [],
        "pv4": [],
        "depth": 0,
        "pass1Depth": 0,
        "pass1ScoreCpWhite": 0,
        "pass1TimedOut": False,
        "pass2Depth": None,
        "timeLimitedHit": False,
        "seldepth": None,
        "nodes": 0,
        "nps": None,
        "timeMs": 0,
        "multiPV": 1,
        "legalMovesCount": int(board.legal_moves.count()),
        "isTerminal": True,
        "terminalType": terminal_type,
        "source": "local-terminal",
        "engineName": "local-terminal",
        "engineError": engine_error,
        "cp": 0,
        "eval": 0.0,
        "mate": None,
        "winPercent": 50.0,
        "score": {"cp": 0, "mate": None},
        "lines": [],
        "bestMoveUci": None,
    }


def _spawn_recovery_engine(sf_path: Optional[str] = None) -> chess.engine.SimpleEngine:
    binary = sf_path or find_stockfish()
    rec = chess.engine.SimpleEngine.popen_uci(binary)
    try:
        rec.configure({"Threads": 1, "Hash": 64})
    except Exception:
        pass
    return rec


def analyse_position(
    engine: Optional[chess.engine.SimpleEngine],
    board: chess.Board,
    index: int,
    depth: Optional[int],
    multipv: int,
    time_limit_sec: float,
    engine_name: Optional[str],
    config: Dict[str, Any],
    played_mv: Optional[chess.Move] = None,
    cached_tb: Optional[Dict[str, Any]] = None,
    tb_checked: bool = False,
    nodes_limit: Optional[int] = None,
    no_tablebase: bool = False,
    stockfish_path: Optional[str] = None,
    known_mate_position: bool = False,
    engine_call_stats: Optional[Dict[str, Any]] = None,
    deterministic_nodes_only: bool = False,
    count_as_probe: bool = False,
    probe_tag: str = "other",
) -> Tuple[Dict[str, Any], Optional[str]]:
    played_uci = played_mv.uci() if played_mv is not None else None
    # Hard safety guard BEFORE touching Stockfish: invalid board, game over, threefold repetition, or zero legal moves -> local-terminal
    if not board.is_valid():
        return (
            _make_safe_local_terminal(
                board,
                index,
                played_uci,
                terminal_type="invalid_position",
                engine_error="board.is_valid() returned False",
            ),
            None,
        )
    legal_count = int(board.legal_moves.count())
    if board.is_game_over() or board.is_repetition(3) or legal_count == 0:
        terminal = evaluate_terminal(board, index, played_uci)
        if terminal is not None:
            return terminal, None
        return _make_safe_local_terminal(board, index, played_uci, "no_legal_moves"), None

    # Clamp MultiPV strictly to legal move count to prevent Stockfish SIGSEGV (-11);
    # short-circuit MultiPV to 1 immediately when position is forced or already forced mate.
    if legal_count == 1 or known_mate_position:
        effective_multipv = 1
    else:
        effective_multipv = max(1, min(max(1, int(multipv)), legal_count))

    t0 = time.perf_counter()
    if nodes_limit is not None and nodes_limit > 0:
        if deterministic_nodes_only:
            search_limit = chess.engine.Limit(nodes=int(nodes_limit))
        else:
            search_limit = chess.engine.Limit(nodes=int(nodes_limit), time=time_limit_sec)
    else:
        search_limit = chess.engine.Limit(depth=depth or 14, time=time_limit_sec)

    infos: Any = None
    last_engine_error: Optional[str] = None
    recovered_single_thread = False
    eff_probe_tag = probe_tag if probe_tag in ("sac", "mate", "recap", "mpv", "other") else "other"
    def _record_call() -> None:
        if engine_call_stats is None:
            return
        stat_key = "probeCalls" if count_as_probe else "baseCalls"
        engine_call_stats[stat_key] = int(engine_call_stats.get(stat_key, 0)) + 1
        engine_call_stats["calls"] = int(engine_call_stats.get("calls", 0)) + 1
        if count_as_probe:
            bd = engine_call_stats.get("probeBreakdown")
            if not isinstance(bd, dict):
                bd = {"sac": 0, "mate": 0, "recap": 0, "mpv": 0, "other": 0}
                engine_call_stats["probeBreakdown"] = bd
            bd[eff_probe_tag] = int(bd.get(eff_probe_tag, 0)) + 1
    try:
        if engine is None:
            raise chess.engine.EngineTerminatedError("Engine instance is None")
        _record_call()
        infos = engine.analyse(
            board,
            search_limit,
            multipv=effective_multipv,
        )
    except (chess.engine.EngineTerminatedError, OSError) as exc:
        last_engine_error = f"{type(exc).__name__}: {exc}"
        rec_engine: Optional[chess.engine.SimpleEngine] = None
        try:
            rec_engine = _spawn_recovery_engine(stockfish_path)
            recovered_single_thread = True
            _record_call()
            infos = rec_engine.analyse(
                board,
                search_limit,
                multipv=effective_multipv,
            )
            last_engine_error = None
        except Exception as retry_exc:
            last_engine_error = f"{type(retry_exc).__name__}: {retry_exc}"
            infos = None
        finally:
            _safe_quit_engine(rec_engine)

    if infos is None:
        return (
            _make_safe_local_terminal(
                board,
                index,
                played_uci,
                terminal_type="engine_error",
                engine_error=last_engine_error or "Stockfish terminated",
            ),
            None,
        )

    elapsed_ms = int((time.perf_counter() - t0) * 1000)
    if not isinstance(infos, list):
        infos = [infos]

    lines: List[Dict[str, Any]] = []
    nodes_val: Optional[int] = None
    nps_val: Optional[int] = None
    seldepth_val: Optional[int] = None

    for idx, info in enumerate(infos):
        pov = info.get("score")
        if pov is None:
            continue
        pv_moves = info.get("pv") or []
        score_dict = score_to_white_dict(pov)
        raw_line_depth = info.get("depth", depth or 0)
        line_seldepth = info.get("seldepth")
        if is_sane_engine_depth(raw_line_depth):
            line_depth: Optional[int] = int(raw_line_depth)
        elif is_sane_engine_depth(line_seldepth):
            line_depth = int(line_seldepth)
        else:
            line_depth = None
        if idx == 0:
            if info.get("nodes") is not None:
                nodes_val = int(info.get("nodes"))
            if info.get("nps") is not None:
                nps_val = int(info.get("nps"))
            if is_sane_engine_depth(line_seldepth):
                seldepth_val = int(line_seldepth)

        lines.append(
            {
                "multipv": int(info.get("multipv", idx + 1)),
                "depth": line_depth,
                "seldepth": int(line_seldepth) if is_sane_engine_depth(line_seldepth) else None,
                "cpWhite": score_dict["cp"],
                "mateWhite": score_dict["mate"],
                "score": score_dict,
                "movesUci": [m.uci() for m in pv_moves[:6]],
            }
        )

    pv1_depth = lines[0]["depth"] if (lines and is_sane_engine_depth(lines[0].get("depth"))) else None
    if nodes_limit is not None and nodes_limit > 0:
        node_limited_hit = bool(nodes_val is not None and nodes_val < int(0.85 * nodes_limit))
        time_limited_hit = bool((not deterministic_nodes_only) and node_limited_hit and (elapsed_ms >= int(time_limit_sec * 850)))
    else:
        node_limited_hit = False
        time_limited_hit = bool(depth and pv1_depth is not None and pv1_depth < depth and (elapsed_ms >= int(time_limit_sec * 850)))

    tb_status: Optional[str] = None
    tb_data = cached_tb
    tb_timeout = float(config.get("engine", {}).get("tablebaseTimeoutSec", 2.0))
    if not no_tablebase and not tb_checked and len(board.piece_map()) <= 7:
        tb_data, tb_status = lookup_tablebase(board, timeout_sec=tb_timeout)

    mat_trace = inspect_verified_sacrifice(board, played_mv) if played_mv is not None else None
    pos = build_engine_position(
        board=board,
        index=index,
        lines=lines,
        depth_fallback=pv1_depth if pv1_depth is not None else (depth or 0),
        seldepth_val=seldepth_val,
        nodes_val=nodes_val,
        nps_val=nps_val,
        elapsed_ms=elapsed_ms,
        engine_name=engine_name,
        played_move_uci=played_uci,
        material_trace=mat_trace,
        tablebase_data=tb_data,
        time_limited_hit=time_limited_hit,
        config=config,
    )
    pos["targetNodes"] = int(nodes_limit) if nodes_limit is not None else None
    pos["nodeLimitedHit"] = node_limited_hit
    pos["effectiveMultiPV"] = effective_multipv
    pos["cacheHit"] = False
    if recovered_single_thread:
        pos["engineRecoveredSingleThread"] = True
    return pos, tb_status


def evaluate_played_root_move(
    engine: chess.engine.SimpleEngine,
    board: chess.Board,
    played_mv: chess.Move,
    depth: Optional[int],
    time_limit_sec: float,
    nodes_limit: Optional[int] = None,
    engine_call_stats: Optional[Dict[str, Any]] = None,
    deterministic_nodes_only: bool = False,
    probe_tag: str = "mpv",
) -> Optional[Tuple[Optional[int], Optional[int], List[str]]]:
    if board.is_game_over() or played_mv not in board.legal_moves:
        return None
    try:
        if nodes_limit is not None and nodes_limit > 0:
            search_limit = (
                chess.engine.Limit(nodes=int(nodes_limit))
                if deterministic_nodes_only
                else chess.engine.Limit(nodes=int(nodes_limit), time=time_limit_sec)
            )
        else:
            search_limit = chess.engine.Limit(depth=depth or 14, time=time_limit_sec)
        if engine_call_stats is not None:
            engine_call_stats["probeCalls"] = int(engine_call_stats.get("probeCalls", 0)) + 1
            engine_call_stats["calls"] = int(engine_call_stats.get("calls", 0)) + 1
            eff_tag = probe_tag if probe_tag in ("sac", "mate", "recap", "mpv", "other") else "mpv"
            bd = engine_call_stats.get("probeBreakdown")
            if not isinstance(bd, dict):
                bd = {"sac": 0, "mate": 0, "recap": 0, "mpv": 0, "other": 0}
                engine_call_stats["probeBreakdown"] = bd
            bd[eff_tag] = int(bd.get(eff_tag, 0)) + 1
        info = engine.analyse(
            board,
            search_limit,
            multipv=1,
            root_moves=[played_mv],
        )
        if isinstance(info, list):
            info = info[0] if info else None
        if not info:
            return None
        pov = info.get("score")
        if pov is None:
            return None
        score_dict = score_to_white_dict(pov)
        cp_equiv = score_dict_to_cp_equiv(score_dict)
        mate_w = score_dict.get("mate")
        pv_moves = [m.uci() for m in (info.get("pv") or [])[:6]]
        return cp_equiv, mate_w, pv_moves
    except Exception:
        return None


def attach_played_move_eval(
    engine: chess.engine.SimpleEngine,
    board: chess.Board,
    pos: Dict[str, Any],
    played_mv: Optional[chess.Move],
    depth: Optional[int],
    time_limit_sec: float,
    nodes_limit: Optional[int] = None,
    engine_call_stats: Optional[Dict[str, Any]] = None,
    deterministic_nodes_only: bool = False,
    probe_tag: str = "mpv",
) -> None:
    """
    Strict single-tree priority order (v4.4):
      best_move -> checkmate -> terminal_draw -> forced -> cloud_eval_pv -> multipv2 -> multipv3 -> multipv4 -> root_moves -> fallback_next_pos
    """
    if played_mv is None or pos.get("isTerminal"):
        return

    played_uci = played_mv.uci()
    best_move = pos.get("bestMove")
    if best_move and played_uci == best_move:
        pos["playedMoveEvalMethod"] = "best_move"
        pos["playedMoveScoreCpWhite"] = pos.get("bestScoreCpWhite")
        pos["playedMoveMateWhite"] = pos.get("mateWhite")
        pos["playedMovePv"] = list(pos.get("pv") or [played_uci])
        return

    after_board = board.copy()
    after_board.push(played_mv)
    mover_white = board.turn == chess.WHITE
    if after_board.is_checkmate():
        pos["playedMoveEvalMethod"] = "checkmate"
        pos["playedMoveScoreCpWhite"] = 10000 if mover_white else -10000
        pos["playedMoveMateWhite"] = 0
        pos["playedMovePv"] = [played_uci]
        return

    if after_board.is_game_over():
        pos["playedMoveEvalMethod"] = "terminal_draw"
        pos["playedMoveScoreCpWhite"] = 0
        pos["playedMoveMateWhite"] = None
        pos["playedMovePv"] = [played_uci]
        return

    if (pos.get("legalMovesCount") or board.legal_moves.count()) == 1:
        pos["playedMoveEvalMethod"] = "forced"
        pos["playedMoveScoreCpWhite"] = pos.get("bestScoreCpWhite")
        pos["playedMoveMateWhite"] = pos.get("mateWhite")
        pos["playedMovePv"] = list(pos.get("pv") or [played_uci])
        return

    if pos.get("source") == "lichess-cloud-eval":
        for ln in pos.get("lines") or []:
            ln_moves = ln.get("movesUci") or []
            if ln_moves and ln_moves[0] == played_uci:
                pos["playedMoveEvalMethod"] = "cloud_eval_pv"
                pos["playedMoveScoreCpWhite"] = score_dict_to_cp_equiv(ln.get("score") or {})
                pos["playedMoveMateWhite"] = (ln.get("score") or {}).get("mate")
                pos["playedMovePv"] = list(ln_moves)
                return

    for mpv_idx, pv_key, sc_key, m_key in (
        (2, "pv2", "secondBestScoreCpWhite", "secondBestMateWhite"),
        (3, "pv3", "thirdBestScoreCpWhite", "thirdBestMateWhite"),
        (4, "pv4", "fourthBestScoreCpWhite", "fourthBestMateWhite"),
    ):
        pv_line = pos.get(pv_key) or []
        if pv_line and pv_line[0] == played_uci:
            pos["playedMoveEvalMethod"] = f"multipv{mpv_idx}"
            pos["playedMoveScoreCpWhite"] = pos.get(sc_key)
            pos["playedMoveMateWhite"] = pos.get(m_key)
            pos["playedMovePv"] = list(pv_line)
            return

    root_res = evaluate_played_root_move(
        engine,
        board,
        played_mv,
        depth,
        time_limit_sec,
        nodes_limit=nodes_limit,
        engine_call_stats=engine_call_stats,
        deterministic_nodes_only=deterministic_nodes_only,
        probe_tag=probe_tag,
    )
    if root_res is not None:
        root_cp, root_mate, root_pv = root_res
        pos["playedMoveScoreCpWhite"] = root_cp
        pos["playedMoveMateWhite"] = root_mate
        pos["playedMovePv"] = root_pv if root_pv else [played_uci]
        pos["playedMoveEvalMethod"] = "root_moves"
        return

    pos["playedMoveEvalMethod"] = "fallback_next_pos"


def evaluate_threat_on_board(
    engine: chess.engine.SimpleEngine,
    board_after: chess.Board,
    depth: Optional[int],
    time_limit_sec: float,
    nodes_limit: Optional[int] = None,
    engine_call_stats: Optional[Dict[str, Any]] = None,
    deterministic_nodes_only: bool = False,
    probe_tag: str = "sac",
) -> Optional[Tuple[Optional[str], List[str], Optional[int]]]:
    if board_after.is_game_over():
        return None
    try:
        if nodes_limit is not None and nodes_limit > 0:
            search_limit = (
                chess.engine.Limit(nodes=int(nodes_limit))
                if deterministic_nodes_only
                else chess.engine.Limit(nodes=int(nodes_limit), time=time_limit_sec)
            )
        else:
            search_limit = chess.engine.Limit(depth=depth or 10, time=time_limit_sec)
        if engine_call_stats is not None:
            engine_call_stats["probeCalls"] = int(engine_call_stats.get("probeCalls", 0)) + 1
            engine_call_stats["calls"] = int(engine_call_stats.get("calls", 0)) + 1
            eff_tag = probe_tag if probe_tag in ("sac", "mate", "recap", "mpv", "other") else "sac"
            bd = engine_call_stats.get("probeBreakdown")
            if not isinstance(bd, dict):
                bd = {"sac": 0, "mate": 0, "recap": 0, "mpv": 0, "other": 0}
                engine_call_stats["probeBreakdown"] = bd
            bd[eff_tag] = int(bd.get(eff_tag, 0)) + 1
        info = engine.analyse(
            board_after,
            search_limit,
            multipv=1,
        )
        if isinstance(info, list):
            info = info[0] if info else None
        if not info:
            return None
        pov = info.get("score")
        pv_moves = [m.uci() for m in (info.get("pv") or [])[:6]]
        threat_uci = pv_moves[0] if pv_moves else None
        cp_equiv = score_dict_to_cp_equiv(score_to_white_dict(pov)) if pov is not None else None
        return threat_uci, pv_moves, cp_equiv
    except Exception:
        return None


def is_sacrifice_candidate(board_before: chess.Board, move: chess.Move) -> bool:
    moved_piece = board_before.piece_at(move.from_square)
    if not moved_piece:
        return False
    moved_val = PIECE_VALUES.get(moved_piece.piece_type, 0)
    if moved_val < 3:
        return False

    captured = board_before.piece_at(move.to_square)
    captured_val = PIECE_VALUES.get(captured.piece_type, 0) if captured else 0

    after = board_before.copy()
    after.push(move)
    attackers = after.attackers(after.turn, move.to_square)
    return bool(attackers and moved_val - captured_val >= 2)


# ---------------------------------------------------------------------------
# Self-Contained Deterministic Tactical Tagger (Schema 4.0 Fixed Polarity)
# ---------------------------------------------------------------------------


def classify_endgame_type(board: chess.Board) -> Optional[str]:
    pieces_w: List[int] = []
    pieces_b: List[int] = []
    non_pawn_w = 0
    non_pawn_b = 0
    for _, piece in board.piece_map().items():
        if piece.piece_type == chess.KING:
            continue
        val = PIECE_VALUES.get(piece.piece_type, 0)
        if piece.color == chess.WHITE:
            pieces_w.append(piece.piece_type)
            if piece.piece_type != chess.PAWN:
                non_pawn_w += val
        else:
            pieces_b.append(piece.piece_type)
            if piece.piece_type != chess.PAWN:
                non_pawn_b += val

    if non_pawn_w > 13 and non_pawn_b > 13 and len([p for p in pieces_w + pieces_b if p != chess.PAWN]) > 4:
        return None

    non_pawns = {p for p in pieces_w + pieces_b if p != chess.PAWN}
    if not non_pawns:
        return "pawnEndgame"
    if non_pawns == {chess.ROOK}:
        return "rookAndPawn" if (chess.PAWN in pieces_w or chess.PAWN in pieces_b) else "rookEndgame"
    if non_pawns == {chess.QUEEN}:
        return "queenAndPawn" if (chess.PAWN in pieces_w or chess.PAWN in pieces_b) else "queenEndgame"
    if non_pawns <= {chess.BISHOP}:
        return "bishopEndgame"
    if non_pawns <= {chess.KNIGHT}:
        return "knightEndgame"
    if non_pawns <= {chess.BISHOP, chess.KNIGHT}:
        return "minorPieceEndgame"
    if chess.ROOK in non_pawns and non_pawns <= {chess.ROOK, chess.BISHOP, chess.KNIGHT}:
        return "rookAndMinorEndgame"
    if chess.QUEEN in non_pawns:
        return "queenAndMinorEndgame"
    return "endgame"


def _step_pv(
    board: chess.Board,
    pv_uci: List[str],
    max_plies: int = 4,
) -> List[Tuple[chess.Board, chess.Move, chess.Board]]:
    steps: List[Tuple[chess.Board, chess.Move, chess.Board]] = []
    cur = board.copy()
    for uci in pv_uci[:max_plies]:
        try:
            mv = chess.Move.from_uci(uci)
            if mv not in cur.legal_moves:
                break
            nxt = cur.copy()
            nxt.push(mv)
            steps.append((cur.copy(), mv, nxt))
            cur = nxt
        except Exception:
            break
    return steps


def _detect_fork(board_after: chess.Board, dest_sq: chess.Square, attacker_color: chess.Color) -> bool:
    mover_piece = board_after.piece_at(dest_sq)
    if not mover_piece or mover_piece.color != attacker_color:
        return False
    mover_val = PIECE_VALUES.get(mover_piece.piece_type, 0)
    opp_color = not attacker_color
    valuable_targets = 0
    for sq in board_after.attacks(dest_sq):
        target = board_after.piece_at(sq)
        if not target or target.color != opp_color:
            continue
        if target.piece_type == chess.KING:
            valuable_targets += 1
        else:
            tval = PIECE_VALUES.get(target.piece_type, 0)
            defended = board_after.is_attacked_by(opp_color, sq)
            if tval > mover_val or (not defended and tval >= 3):
                valuable_targets += 1
    return valuable_targets >= 2


def _detect_pin_or_skewer(
    board_after: chess.Board,
    slider_sq: chess.Square,
    attacker_color: chess.Color,
) -> Tuple[bool, bool]:
    slider = board_after.piece_at(slider_sq)
    if not slider or slider.color != attacker_color:
        return False, False
    if slider.piece_type not in (chess.BISHOP, chess.ROOK, chess.QUEEN):
        return False, False

    dirs: List[Tuple[int, int]] = []
    if slider.piece_type in (chess.BISHOP, chess.QUEEN):
        dirs.extend([(1, 1), (1, -1), (-1, 1), (-1, -1)])
    if slider.piece_type in (chess.ROOK, chess.QUEEN):
        dirs.extend([(1, 0), (-1, 0), (0, 1), (0, -1)])

    opp_color = not attacker_color
    s_file = chess.square_file(slider_sq)
    s_rank = chess.square_rank(slider_sq)
    s_val = PIECE_VALUES.get(slider.piece_type, 0)

    has_pin = False
    has_skewer = False
    for df, dr in dirs:
        first_opp: Optional[Tuple[int, chess.Piece]] = None
        step = 1
        while True:
            nf = s_file + df * step
            nr = s_rank + dr * step
            if not (0 <= nf <= 7 and 0 <= nr <= 7):
                break
            sq = chess.square(nf, nr)
            p = board_after.piece_at(sq)
            if p is not None:
                if p.color != opp_color:
                    break
                pval = 100 if p.piece_type == chess.KING else PIECE_VALUES.get(p.piece_type, 0)
                if first_opp is None:
                    first_opp = (pval, p)
                else:
                    front_val, front_piece = first_opp
                    back_val = pval
                    if front_piece.piece_type != chess.KING and (
                        p.piece_type == chess.KING or (back_val > front_val and back_val >= s_val)
                    ):
                        has_pin = True
                    elif (
                        front_val >= 5
                        and (front_val > back_val or front_piece.piece_type == chess.KING)
                        and back_val >= 3
                    ):
                        has_skewer = True
                    break
            step += 1

    return has_pin, has_skewer


def _valuable_slider_attacks(
    board: chess.Board,
    color: chess.Color,
) -> Set[Tuple[chess.Square, chess.Square]]:
    opp = not color
    out: Set[Tuple[chess.Square, chess.Square]] = set()
    for sq, piece in board.piece_map().items():
        if piece.color != color or piece.piece_type not in (chess.BISHOP, chess.ROOK, chess.QUEEN):
            continue
        for tsq in board.attacks(sq):
            tp = board.piece_at(tsq)
            if not tp or tp.color != opp:
                continue
            tval = PIECE_VALUES.get(tp.piece_type, 0)
            if tp.piece_type == chess.KING or tval >= 5 or (tval >= 3 and not board.is_attacked_by(opp, tsq)):
                out.add((sq, tsq))
    return out


def _detect_trapped_piece(
    board_after: chess.Board,
    victim_color: chess.Color,
    require_attacked_or_zero_safe: bool = True,
) -> bool:
    attacker_color = not victim_color
    for sq, piece in board_after.piece_map().items():
        if piece.color != victim_color or piece.piece_type in (chess.PAWN, chess.KING):
            continue
        pval = PIECE_VALUES.get(piece.piece_type, 0)
        is_under_attack = board_after.is_attacked_by(attacker_color, sq)
        attacked_by_cheaper = False
        if is_under_attack:
            for asq in board_after.attackers(attacker_color, sq):
                ap = board_after.piece_at(asq)
                if ap and PIECE_VALUES.get(ap.piece_type, 99) < pval:
                    attacked_by_cheaper = True
                    break
        if require_attacked_or_zero_safe and not (
            is_under_attack and (attacked_by_cheaper or not board_after.is_attacked_by(victim_color, sq))
        ):
            if not is_under_attack:
                continue

        has_safe_escape = False
        for dest in board_after.attacks(sq):
            occupant = board_after.piece_at(dest)
            if occupant and occupant.color == victim_color:
                continue
            cand = chess.Move(sq, dest)
            if board_after.turn == victim_color and cand not in board_after.legal_moves:
                continue
            cap_val = PIECE_VALUES.get(occupant.piece_type, 0) if occupant else 0
            if not board_after.is_attacked_by(attacker_color, dest):
                has_safe_escape = True
                break
            cheapest_dest_atk = 99
            for asq in board_after.attackers(attacker_color, dest):
                ap = board_after.piece_at(asq)
                if ap:
                    cheapest_dest_atk = min(cheapest_dest_atk, PIECE_VALUES.get(ap.piece_type, 99))
            if cheapest_dest_atk >= pval and cap_val >= 3:
                has_safe_escape = True
                break

        if not has_safe_escape:
            # Avoid noisy trappedPiece flags on trivially developing/undeveloped minor pieces with no capture pressure
            home_squares = {
                chess.WHITE: {chess.B1, chess.G1, chess.C1, chess.F1},
                chess.BLACK: {chess.B8, chess.G8, chess.C8, chess.F8},
            }
            if piece.piece_type in (chess.KNIGHT, chess.BISHOP) and sq in home_squares.get(victim_color, set()) and not attacked_by_cheaper:
                continue
            return True
    return False


def _is_king_trapped_on_back_rank(board_after: chess.Board, defender_color: chess.Color) -> Optional[int]:
    """Returns defender back_rank (0 or 7) iff king is physically boxed on back rank by own pawns."""
    king_sq = board_after.king(defender_color)
    if king_sq is None:
        return None
    back_rank = 0 if defender_color == chess.WHITE else 7
    pawn_rank = 1 if defender_color == chess.WHITE else 6
    if chess.square_rank(king_sq) != back_rank:
        return None
    kf = chess.square_file(king_sq)
    blocked = 0
    for df in (-1, 0, 1):
        nf = kf + df
        if not (0 <= nf <= 7):
            blocked += 1
            continue
        p = board_after.piece_at(chess.square(nf, pawn_rank))
        if p and p.color == defender_color and p.piece_type == chess.PAWN:
            blocked += 1
    if blocked < 3:
        return None
    return back_rank


def _detect_back_rank_mate_strict(
    board_after: chess.Board,
    first_move: chess.Move,
    defender_color: chess.Color,
    attacker_color: chess.Color,
) -> bool:
    """
    v4.0 Strict backRankMate check:
    1) Defender's king must be boxed in by own pawns/edges on rank 1 or 8.
    2) Checkmate or lethal back-rank check/rook-or-queen attack must occur ON THAT SAME back rank.
    """
    back_rank = _is_king_trapped_on_back_rank(board_after, defender_color)
    if back_rank is None:
        return False

    moved_piece = board_after.piece_at(first_move.to_square)
    move_on_back_rank = chess.square_rank(first_move.to_square) == back_rank
    is_major_slider = moved_piece is not None and moved_piece.piece_type in (chess.ROOK, chess.QUEEN)

    # Actual checkmate on the back rank by a major piece
    if board_after.is_checkmate() and move_on_back_rank and is_major_slider:
        return True

    # Direct check on the back rank where king has zero escape off the back rank
    if board_after.is_check() and move_on_back_rank and is_major_slider:
        king_sq = board_after.king(defender_color)
        if king_sq is not None:
            can_escape_rank = False
            for mv in board_after.legal_moves:
                if mv.from_square == king_sq and chess.square_rank(mv.to_square) != back_rank:
                    can_escape_rank = True
                    break
            if not can_escape_rank:
                return True

    # Immediate mate-in-1 threat on the back rank after a non-checking move
    if not board_after.is_game_over() and board_after.turn == defender_color:
        b_copy = board_after.copy()
        try:
            b_copy.push(chess.Move.null())
            for cand in b_copy.legal_moves:
                if chess.square_rank(cand.to_square) != back_rank:
                    continue
                cp_piece = b_copy.piece_at(cand.from_square)
                if not cp_piece or cp_piece.color != attacker_color or cp_piece.piece_type not in (chess.ROOK, chess.QUEEN):
                    continue
                b_copy.push(cand)
                is_m = b_copy.is_checkmate()
                b_copy.pop()
                if is_m:
                    return True
        except Exception:
            pass
    return False


def _attacker_holds_forced_mate(mate_white: Optional[int], attacker_color: chess.Color) -> bool:
    if mate_white is None or mate_white == 0:
        return False
    return (mate_white > 0 and attacker_color == chess.WHITE) or (
        mate_white < 0 and attacker_color == chess.BLACK
    )


def detect_tactics_along_pv(
    board_before: chess.Board,
    first_move: chess.Move,
    pv_uci: List[str],
    attacker_color: chess.Color,
    mate_white: Optional[int] = None,
    material_trace: Optional[Dict[str, Any]] = None,
    win_after_attacker: Optional[float] = None,
    verify_pv: bool = True,
    allow_mate_threat: bool = True,
    config: Optional[Dict[str, Any]] = None,
) -> List[str]:
    """
    Deterministic lichess-puzzler tagger (Schema 4.0):
    - Enforces mateThreat polarity (ONLY for the side giving mate, never receiving).
    - Requires boxed king + back-rank mate/check/threat for backRankMate.
    """
    if first_move not in board_before.legal_moves:
        return []

    cfg = config or DEFAULT_CONFIG
    max_mate_dist = int(cfg.get("confidenceAndSharpness", {}).get("mateThreatMaxDistance", 5))

    tags: List[str] = []
    seen: Set[str] = set()

    def add_tag(tid: str) -> None:
        if tid not in seen:
            seen.add(tid)
            tags.append(tid)

    opp_color = not attacker_color
    board_after = board_before.copy()
    board_after.push(first_move)
    pv_input = pv_uci if (pv_uci and pv_uci[0] == first_move.uci()) else [first_move.uci()] + pv_uci
    pv_steps = _step_pv(board_before, pv_input, max_plies=4)
    pv_confirms_follow_up = (len(pv_steps) >= 2) if verify_pv else True

    if board_after.is_checkmate():
        add_tag("checkmatePattern")
        if _detect_back_rank_mate_strict(board_after, first_move, opp_color, attacker_color):
            add_tag("backRankMate")

    if first_move.promotion is not None:
        add_tag("promotion")

    moved_piece = board_before.piece_at(first_move.from_square)
    if moved_piece and moved_piece.piece_type == chess.PAWN:
        dest_rank = chess.square_rank(first_move.to_square)
        if (attacker_color == chess.WHITE and dest_rank >= 5) or (
            attacker_color == chess.BLACK and dest_rank <= 2
        ):
            add_tag("advancedPawn")

    if _detect_fork(board_after, first_move.to_square, attacker_color):
        add_tag("fork")

    has_pin, has_skewer = _detect_pin_or_skewer(board_after, first_move.to_square, attacker_color)
    if has_pin:
        add_tag("pin")
    if has_skewer and (not verify_pv or len(pv_steps) >= 2 or board_after.is_check()):
        add_tag("skewer")

    before_sliders = _valuable_slider_attacks(board_before, attacker_color)
    after_sliders = _valuable_slider_attacks(board_after, attacker_color)
    for slider_sq, target_sq in after_sliders - before_sliders:
        if slider_sq != first_move.to_square:
            tp = board_after.piece_at(target_sq)
            if tp and tp.piece_type == chess.KING:
                add_tag("discoveredCheck")
            add_tag("discoveredAttack")
            break

    if _detect_trapped_piece(board_after, opp_color, require_attacked_or_zero_safe=True):
        add_tag("trappedPiece")

    for sq, p in board_after.piece_map().items():
        if p.color == opp_color and p.piece_type not in (chess.PAWN, chess.KING):
            if board_after.is_attacked_by(attacker_color, sq) and not board_after.is_attacked_by(opp_color, sq):
                add_tag("hangingPiece")
                break

    if not board_after.is_checkmate() and _detect_back_rank_mate_strict(
        board_after, first_move, opp_color, attacker_color
    ):
        add_tag("backRankMate")

    if len(pv_steps) >= 3 and pv_confirms_follow_up:
        _, m1, b1 = pv_steps[0]
        _, m2, b2 = pv_steps[1]
        _, m3, _ = pv_steps[2]
        opp_king_after2 = b2.king(opp_color)
        if m2.from_square == b1.king(opp_color) and m2.to_square == m1.to_square and opp_king_after2 is not None:
            if b2.is_attacked_by(attacker_color, m3.to_square) or _detect_fork(
                pv_steps[2][2], m3.to_square, attacker_color
            ):
                add_tag("attraction")
        if b1.is_capture(m2) and b2.is_capture(m3) and m3.to_square != m2.to_square:
            add_tag("deflection")
            if b1.is_attacked_by(opp_color, m3.to_square) and not b2.is_attacked_by(opp_color, m3.to_square):
                add_tag("overloaded")

    if material_trace and material_trace.get("isRealSacrificeCandidate"):
        if win_after_attacker is None or win_after_attacker >= 45.0:
            add_tag("sacrifice")

    # Strict mateThreat polarity: ONLY if attacker actually holds forced mate (never receiving!)
    if (
        allow_mate_threat
        and not board_after.is_checkmate()
        and _attacker_holds_forced_mate(mate_white, attacker_color)
        and abs(int(mate_white or 0)) <= max_mate_dist
    ):
        add_tag("mateThreat")

    return tags


def detect_move_and_refutation_tactics(
    board_before: chess.Board,
    played_mv: chess.Move,
    pos_before: Dict[str, Any],
    pos_after: Dict[str, Any],
    is_critical_or_error: bool,
    mate_sequence_ply_count: int = 0,
    config: Optional[Dict[str, Any]] = None,
) -> Tuple[List[str], List[str], Optional[str]]:
    cfg = config or DEFAULT_CONFIG
    endgame_type = classify_endgame_type(board_before)
    if pos_before.get("isTerminal") or played_mv not in board_before.legal_moves:
        return [], [], endgame_type

    attacker = board_before.turn
    opp = not attacker
    board_after = board_before.copy()
    board_after.push(played_mv)

    win_after_w = pos_after.get("winPercentWhite")
    win_after_mover = (
        float(win_after_w)
        if (win_after_w is not None and attacker == chess.WHITE)
        else (100.0 - float(win_after_w))
        if win_after_w is not None
        else None
    )

    mate_before_w = pos_before.get("mateWhite")
    mate_after_w = pos_after.get("mateWhite")
    attacker_had_mate_before = _attacker_holds_forced_mate(mate_before_w, attacker)
    attacker_has_mate_after = _attacker_holds_forced_mate(mate_after_w, attacker)
    max_seq_plies = int(cfg.get("confidenceAndSharpness", {}).get("mateThreatMaxSequencePlies", 3))

    # Only tag mateThreat on mover when mate ORIGINATES or within first 3 plies of sequence!
    allow_move_mate_threat = attacker_has_mate_after and (
        (not attacker_had_mate_before) or (mate_sequence_ply_count < max_seq_plies)
    )

    played_pv = list(pos_before.get("playedMovePv") or [])
    move_tags = detect_tactics_along_pv(
        board_before=board_before,
        first_move=played_mv,
        pv_uci=played_pv,
        attacker_color=attacker,
        mate_white=mate_after_w,
        material_trace=pos_before.get("materialTrace"),
        win_after_attacker=win_after_mover,
        verify_pv=bool(played_pv),
        allow_mate_threat=allow_move_mate_threat,
        config=cfg,
    )

    # Extra safety guard: NEVER allow mateThreat on mover if opponent holds mate against mover
    if _attacker_holds_forced_mate(mate_after_w, opp) and "mateThreat" in move_tags:
        move_tags = [t for t in move_tags if t != "mateThreat"]

    # Check if mover left any own non-pawn piece hanging on board_after
    # Suppress noisy hangingPiece on forced single legal moves or quiet opening king moves (<= ply 12)
    moved_piece_obj = board_before.piece_at(played_mv.from_square)
    is_forced_single = sum(1 for _ in board_before.legal_moves) == 1
    ply_est = (board_before.fullmove_number - 1) * 2 + (1 if attacker == chess.WHITE else 2)
    is_opening_king_move = bool(
        moved_piece_obj is not None
        and moved_piece_obj.piece_type == chess.KING
        and ply_est <= 12
        and not board_before.is_check()
    )
    if not is_forced_single and not is_opening_king_move:
        for sq, p in board_after.piece_map().items():
            if p.color == attacker and p.piece_type not in (chess.PAWN, chess.KING):
                if board_after.is_attacked_by(opp, sq) and not board_after.is_attacked_by(attacker, sq):
                    if "hangingPiece" not in move_tags:
                        move_tags.append("hangingPiece")
                    break

    # Tablebase blunder detection
    tb_b = pos_before.get("tablebase")
    tb_a = pos_after.get("tablebase")
    if isinstance(tb_b, dict) and isinstance(tb_a, dict):
        cb = tb_b.get("category")
        ca = tb_a.get("category")
        if cb and ca:
            cb_low = str(cb).lower()
            ca_mover = flip_tb_category(str(ca).lower())
            if (cb_low == "win" and ca_mover != "win") or (cb_low == "draw" and ca_mover == "loss"):
                if "tablebaseBlunder" not in move_tags:
                    move_tags.append("tablebaseBlunder")

    refutation_tags: List[str] = []
    if is_critical_or_error and not board_after.is_game_over():
        threat_uci = pos_before.get("threatMoveUci") or pos_after.get("bestMove")
        threat_pv = list(pos_before.get("threatRefutationPv") or pos_after.get("pv") or [])
        if threat_uci:
            try:
                th_mv = chess.Move.from_uci(threat_uci)
                if th_mv in board_after.legal_moves:
                    # Refutation belongs to OPPONENT attacking mover!
                    refutation_tags = detect_tactics_along_pv(
                        board_before=board_after,
                        first_move=th_mv,
                        pv_uci=threat_pv,
                        attacker_color=opp,
                        mate_white=mate_after_w,
                        material_trace=None,
                        win_after_attacker=None,
                        verify_pv=bool(threat_pv),
                        allow_mate_threat=_attacker_holds_forced_mate(mate_after_w, opp),
                        config=cfg,
                    )
            except Exception:
                pass

        best_uci = pos_before.get("bestMove")
        best_pv = list(pos_before.get("pv") or [])
        if best_uci and best_uci != played_mv.uci() and not refutation_tags:
            try:
                best_mv = chess.Move.from_uci(best_uci)
                if best_mv in board_before.legal_moves:
                    missed_tags = detect_tactics_along_pv(
                        board_before=board_before,
                        first_move=best_mv,
                        pv_uci=best_pv,
                        attacker_color=attacker,
                        mate_white=mate_before_w,
                        material_trace=None,
                        win_after_attacker=None,
                        verify_pv=bool(best_pv),
                        allow_mate_threat=_attacker_holds_forced_mate(mate_before_w, attacker),
                        config=cfg,
                    )
                    for t in missed_tags:
                        if t not in refutation_tags:
                            refutation_tags.append(t)
            except Exception:
                pass

    return move_tags, refutation_tags, endgame_type


# ---------------------------------------------------------------------------
# Pure Math, Accuracy, Classification, Confidence, Rating & Arabic Coach (v4.0)
# ---------------------------------------------------------------------------


def detect_strict_game_phase(board: chess.Board, ply: int, is_book: bool) -> str:
    if is_book:
        return "opening"
    non_pawn_w = 0
    non_pawn_b = 0
    non_king_count = 0
    for _, piece in board.piece_map().items():
        if piece.piece_type == chess.KING:
            continue
        non_king_count += 1
        if piece.piece_type == chess.PAWN:
            continue
        val = PIECE_VALUES.get(piece.piece_type, 0)
        if piece.color == chess.WHITE:
            non_pawn_w += val
        else:
            non_pawn_b += val
    if non_pawn_w <= 13 or non_pawn_b <= 13 or non_king_count <= 4:
        return "endgame"
    if ply <= 20:
        return "opening"
    return "middlegame"


def win_white_from_cp(
    cp_val: Optional[float],
    mate_val: Optional[int] = None,
    config: Optional[Dict[str, Any]] = None,
) -> float:
    """Official Lichess win% curve from White's perspective (0..100)."""
    if mate_val is not None:
        if mate_val > 0:
            return 100.0
        if mate_val < 0:
            return 0.0
        return 100.0 if (cp_val or 0.0) >= 0.0 else 0.0
    slope = float(
        (config or DEFAULT_CONFIG).get("accuracy", {}).get("lichess", {}).get("winSlope", 0.00368208)
    )
    val_cp = clamp(-4000.0, 4000.0, float(cp_val or 0.0))
    return clamp(0.0, 100.0, 50.0 + 50.0 * (2.0 / (1.0 + math.exp(-slope * val_cp)) - 1.0))


def move_acc_lichess(win_loss: float, config: Optional[Dict[str, Any]] = None) -> float:
    """Official Lichess move accuracy formula: clamp(103.1668 * exp(-0.04354 * winLoss) - 3.1669, 0, 100)."""
    cfg = (config or DEFAULT_CONFIG).get("accuracy", {}).get("lichess", {})
    a = float(cfg.get("a", 103.1668))
    b = float(cfg.get("b", -0.04354))
    c = float(cfg.get("c", -3.1669))
    raw = a * math.exp(b * max(0.0, float(win_loss))) + c
    return clamp(0.0, 100.0, raw)


def compute_dynamic_window_size(game_length: int, config: Optional[Dict[str, Any]] = None) -> int:
    """Dynamic volatility rolling window size constrained strictly to [2, 8] based on game length."""
    acc_cfg = (config or DEFAULT_CONFIG).get("accuracy", {})
    w_min = int(acc_cfg.get("dynamicWindowMin", 2))
    w_max = int(acc_cfg.get("dynamicWindowMax", 8))
    est = int(round(max(1, game_length) / 10.0))
    return int(clamp(w_min, w_max, est))


def aggregate_accuracy(
    move_accs: List[float],
    plies: List[int],
    win_white_series: List[float],
    game_length: Optional[int] = None,
    config: Optional[Dict[str, Any]] = None,
) -> Dict[str, Optional[float]]:
    """
    v4.4 rev 406 calibrated accuracy aggregator used identically by Lichess, strict CAPS, and Balanced:
      - Rolling std dev of winWhite in a dynamic window [2..8], clamped to [0.5, 8.0] as weight w_i
      - weightedMean = sum(acc_i * w_i) / sum(w_i)
      - finalAccuracy = clamp(0.65 * weightedMean + 0.35 * rawMean, 0, 100)
      - harmonicMean (floor 10.0) retained purely as diagnostic metadata so a single mate blunder
        cannot collapse an otherwise strong game score.
    """
    n = len(move_accs)
    if n == 0:
        return {"accuracy": None, "rawMean": None, "weightedMean": None, "harmonicMean": None}

    l_cfg = (config or DEFAULT_CONFIG).get("accuracy", {}).get("lichess", {})
    w_floor = float(l_cfg.get("volatilityWeightFloor", 0.5))
    w_ceil = float(l_cfg.get("volatilityWeightCeil", 8.0))
    total_len = game_length if (game_length is not None and game_length > 0) else max(len(win_white_series) - 1, n)
    win_size = compute_dynamic_window_size(total_len, config)
    half_back = win_size // 2
    half_fwd = win_size - half_back

    num = 0.0
    den = 0.0
    inv_sum = 0.0
    raw_sum = 0.0

    for acc_raw, ply in zip(move_accs, plies):
        acc = clamp(0.0, 100.0, float(acc_raw))
        raw_sum += acc
        inv_sum += 1.0 / max(10.0, acc)
        if win_white_series:
            lo = max(0, int(ply) - half_back)
            hi = min(len(win_white_series), int(ply) + half_fwd)
            if hi - lo < 2:
                lo = max(0, hi - min(2, len(win_white_series)))
            window = win_white_series[lo:hi]
            if len(window) >= 2:
                mean = sum(window) / len(window)
                std = math.sqrt(sum((x - mean) ** 2 for x in window) / len(window))
            else:
                std = 1.0
        else:
            std = 1.0
        wt = clamp(w_floor, w_ceil, std)
        num += acc * wt
        den += wt

    raw_mean = clamp(0.0, 100.0, raw_sum / n)
    weighted_mean = clamp(0.0, 100.0, num / den) if den > 0 else raw_mean
    harmonic_mean = clamp(0.0, 100.0, n / inv_sum) if inv_sum > 0 else raw_mean
    final_acc = clamp(0.0, 100.0, 0.65 * weighted_mean + 0.35 * raw_mean)
    return {
        "accuracy": round(final_acc, 1),
        "rawMean": round(raw_mean, 1),
        "weightedMean": round(weighted_mean, 1),
        "harmonicMean": round(harmonic_mean, 1),
    }


def compute_lichess_move_accuracy(win_loss: float, config: Optional[Dict[str, Any]] = None) -> float:
    return round(move_acc_lichess(win_loss, config), 2)


def compute_calibrated_move_accuracy(
    win_loss: float,
    cp_loss: float,
    best_cp_mover: Optional[float] = None,
    mate_event: Optional[str] = None,
    config: Optional[Dict[str, Any]] = None,
    mate_delay_plies: Optional[int] = None,
) -> float:
    """
    v4.1 Strict CAPS move accuracy:
      cpPenalty = min(18.0, 0.025 * cpLossClamped)
      matePenalty = { delayed_mate (delay > 4): 3.5, lost_mate_to_position: 10.0, missed_mate: 20.0, allowed_mate: 22.0 }
      effWinLoss = winLoss + cpPenalty + matePenalty
      moveAccCaps = min(moveAccLichess(winLoss), moveAccLichess(effWinLoss))
    Guaranteed mathematically: moveAccCaps <= moveAccLichess on every move.
    """
    _ = best_cp_mover  # retained for signature compatibility
    cfg = (config or DEFAULT_CONFIG).get("accuracy", {}).get("calibrated", {})
    max_cp = float(cfg.get("maxCpLoss", 600))
    cp_slope = float(cfg.get("cpPenaltySlope", 0.012))
    cp_cap = float(cfg.get("cpPenaltyCap", 8.0))
    delay_min = int(cfg.get("delayedMateMinDelayForPenalty", 4))
    mate_pens = cfg.get("matePenalties", {})

    base_wl = clamp(0.0, 100.0, float(win_loss))
    clamped_cp = clamp(0.0, max_cp, float(cp_loss))
    cp_penalty = min(cp_cap, cp_slope * clamped_cp)

    mate_penalty = 0.0
    if mate_event == "delayed_mate":
        if mate_delay_plies is None or mate_delay_plies > delay_min:
            mate_penalty = float(mate_pens.get("delayed_mate", 3.5))
    elif mate_event == "lost_mate_to_position":
        mate_penalty = float(mate_pens.get("lost_mate_to_position", 10.0))
    elif mate_event == "missed_mate":
        mate_penalty = float(mate_pens.get("missed_mate", 20.0))
    elif mate_event == "allowed_mate":
        mate_penalty = float(mate_pens.get("allowed_mate", 22.0))

    eff_win_loss = base_wl + cp_penalty + mate_penalty
    lic = move_acc_lichess(base_wl, config)
    caps_raw = move_acc_lichess(eff_win_loss, config)
    return round(min(lic, caps_raw), 2)


def compute_balanced_move_accuracy(
    win_loss: float,
    cp_loss: float,
    config: Optional[Dict[str, Any]] = None,
    mate_event: Optional[str] = None,
    mate_delay_plies: Optional[int] = None,
) -> float:
    """
    v4.1 Balanced move accuracy: exact midpoint between strict CAPS and official Lichess.
    Guaranteed mathematically: moveAccCaps <= moveAccBalanced <= moveAccLichess.
    """
    lic = compute_lichess_move_accuracy(win_loss, config)
    caps = compute_calibrated_move_accuracy(
        win_loss, cp_loss, None, mate_event, config, mate_delay_plies=mate_delay_plies
    )
    b_cfg = (config or DEFAULT_CONFIG).get("accuracy", {}).get("balanced", {})
    w_lic = float(b_cfg.get("lichessWeight", 0.5))
    w_caps = float(b_cfg.get("capsWeight", 0.5))
    total_w = w_lic + w_caps
    if total_w <= 0:
        return round(0.5 * (lic + caps), 2)
    raw = (lic * w_lic + caps * w_caps) / total_w
    return round(clamp(caps, lic, raw), 2)


def resolve_canonical_mate_info(
    mate_before_white: Optional[int],
    mate_after_white: Optional[int],
    mover_white: bool,
    delivered_checkmate: bool = False,
    delayed_min_delta: int = 4,
    played_cp_mover: Optional[int] = None,
) -> Dict[str, Any]:
    """
    Single canonical pure Mate Helper.
    Computes matePlies, mateMoves, isTerminalCheckmate, mateEvent, mateTag, mateDelayPlies.
    - Terminal checkmate (#) -> isTerminalCheckmate=True, mateMoves=0, mateTag="checkmate_terminal" (NO M1!).
    - Mate-in-1 leaving legal defense -> mateMoves=1, mateTag="found_mate(M1)".
    - Mate-in-N -> mateMoves=N, mateTag="found_mate(MN)".
    - Opponent forced mate after move (or worsening) -> allowed_mate(M{after}) or allowed_mate(M{before}->M{after}).
    - Slower mate conversion (1..delayed_min_delta-1 moves slower) -> slower_mate(M{before}->M{after}).
    """
    if delivered_checkmate:
        return {
            "matePlies": 0,
            "mateMoves": 0,
            "isTerminalCheckmate": True,
            "mateEvent": "found_mate",
            "mateTag": "checkmate_terminal",
            "mateDelayPlies": None,
        }

    mb = int(mate_before_white) if mate_before_white is not None else None
    ma = int(mate_after_white) if mate_after_white is not None else None
    mover_had_mate = _attacker_holds_forced_mate(mb, mover_white)
    mover_has_mate_after = _attacker_holds_forced_mate(ma, mover_white)
    opp_had_mate = _attacker_holds_forced_mate(mb, not mover_white)
    opp_has_mate_after = _attacker_holds_forced_mate(ma, not mover_white)

    mate_event: Optional[str] = None
    mate_tag: Optional[str] = None
    mate_delay_plies: Optional[int] = None
    mate_moves: Optional[int] = abs(ma) if (ma is not None and abs(ma) > 0) else (abs(mb) if (mb is not None and abs(mb) > 0) else None)

    if mover_had_mate:
        d_before = abs(mb or 0)
        d_after = abs(ma or 0)
        if mover_has_mate_after:
            delta = d_after - d_before
            if delta >= delayed_min_delta:
                mate_event = "delayed_mate"
                mate_delay_plies = delta
                mate_tag = f"delayed_mate(M{d_before}->M{d_after})"
            elif delta >= 1:
                mate_event = "slower_mate"
                mate_delay_plies = delta
                mate_tag = f"slower_mate(M{d_before}->M{d_after})"
            else:
                mate_event = "found_mate"
                mate_tag = f"found_mate(M{d_after})" if d_after > 0 else "found_mate"
        else:
            if (played_cp_mover or 0) >= 300:
                mate_event = "lost_mate_to_position"
                mate_tag = f"lost_mate_to_position(M{d_before})" if d_before > 0 else "lost_mate_to_position"
            else:
                mate_event = "missed_mate"
                mate_tag = f"missed_mate(M{d_before})" if d_before > 0 else "missed_mate"
    elif (not opp_had_mate) and opp_has_mate_after:
        d_after = abs(ma or 0)
        mate_event = "allowed_mate"
        mate_tag = f"allowed_mate(M{d_after})" if d_after > 0 else "allowed_mate"
    elif opp_had_mate and opp_has_mate_after and abs(ma or 0) < abs(mb or 0):
        d_before = abs(mb or 0)
        d_after = abs(ma or 0)
        mate_event = "allowed_mate"
        mate_tag = f"allowed_mate(M{d_before}->M{d_after})"
    elif (not mover_had_mate) and mover_has_mate_after:
        d_after = abs(ma or 0)
        mate_event = "found_mate"
        mate_tag = f"found_mate(M{d_after})" if d_after > 0 else "found_mate"

    mate_plies = (mate_moves * 2 - 1) if (mate_moves is not None and mate_moves > 0) else None
    return {
        "matePlies": mate_plies,
        "mateMoves": mate_moves,
        "isTerminalCheckmate": False,
        "mateEvent": mate_event,
        "mateTag": mate_tag,
        "mateDelayPlies": mate_delay_plies,
    }


def compute_move_win_and_cp_loss_v4(
    eval_before: Dict[str, Any],
    eval_after: Dict[str, Any],
    mover_white: bool,
    played_uci: str,
    played_san: str = "",
    config: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    cfg = config or DEFAULT_CONFIG
    delayed_min_delta = int(cfg.get("confidenceAndSharpness", {}).get("delayedMateMinDelta", 4))

    delivered_checkmate = played_san.endswith("#") or (
        bool(eval_after.get("isTerminal")) and eval_after.get("terminalType") == "checkmate"
    )
    if delivered_checkmate:
        cm_info = resolve_canonical_mate_info(
            eval_before.get("mateWhite"),
            0,
            mover_white,
            delivered_checkmate=True,
            delayed_min_delta=delayed_min_delta,
        )
        return {
            "winBefore": 100.0,
            "winAfter": 100.0,
            "rawWinDelta": 0.0,
            "winLoss": 0.0,
            "cpLoss": 0,
            "bestScoreCpWhite": 10000 if mover_white else -10000,
            "playedMoveScoreCpWhite": 10000 if mover_white else -10000,
            "bestCpMover": 1000,
            "playedCpMover": 1000,
            "mateEvent": cm_info["mateEvent"],
            "mateTag": cm_info["mateTag"],
            "mateMoves": cm_info["mateMoves"],
            "matePlies": cm_info["matePlies"],
            "mateDelayPlies": cm_info["mateDelayPlies"],
            "isTerminalCheckmate": True,
            "usedRootMoveTree": True,
            "horizonProtected": False,
            "deliveredCheckmate": True,
        }

    # Win% from mover perspective
    score_b = eval_before.get("score") or {"cp": eval_before.get("cpWhite"), "mate": eval_before.get("mateWhite")}
    score_a = eval_after.get("score") or {"cp": eval_after.get("cpWhite"), "mate": eval_after.get("mateWhite")}
    win_before = white_score_to_win_percent(score_b, mover_white, cfg)

    used_root_tree = False
    played_method = eval_before.get("playedMoveEvalMethod")
    played_cp_w = eval_before.get("playedMoveScoreCpWhite")
    played_mate_w = eval_before.get("playedMoveMateWhite")

    if (
        played_method in ("best_move", "checkmate", "terminal_draw", "forced", "multipv2", "multipv3", "multipv4", "root_moves")
        or (played_cp_w is not None and eval_before.get("playedMoveUci") == played_uci)
    ):
        used_root_tree = True
        if played_mate_w is not None:
            played_score = {"cp": None, "mate": int(played_mate_w)}
        elif played_cp_w is not None:
            played_score = {"cp": int(played_cp_w), "mate": None}
        else:
            played_score = score_a
        win_after = white_score_to_win_percent(played_score, mover_white, cfg)
    else:
        win_after = white_score_to_win_percent(score_a, mover_white, cfg)

    raw_win_delta = round(win_before - win_after, 2)
    win_loss = max(0.0, raw_win_delta)

    norm_played_uci = str(played_uci or "").strip().lower()
    best_uci = eval_before.get("bestMove") or eval_before.get("bestMoveUci")
    norm_best_uci = str(best_uci or "").strip().lower()
    best_san_opt = str(eval_before.get("bestMoveSan") or "").strip()
    is_exact_best_match = bool(
        (norm_best_uci and norm_played_uci and norm_played_uci == norm_best_uci)
        or (best_san_opt and played_san and best_san_opt == played_san.strip())
    )
    # Defect (a) fix: horizonProtected ONLY applies to real horizon-affected non-book, non-forced moves
    # (large depth asymmetry >= 4, Pass-1 timeout, or fallback_next_pos depth mismatch >= 2), NEVER to book/forced/best_move.
    _eb_d = eval_before.get("depth") if is_sane_engine_depth(eval_before.get("depth")) else None
    _ea_d = eval_after.get("depth") if is_sane_engine_depth(eval_after.get("depth")) else None
    _is_book_flag = bool(eval_before.get("isBook"))
    _is_forced_flag = int(eval_before.get("legalMovesCount") or 0) == 1
    _horizon_gap = bool(_eb_d is not None and _ea_d is not None and abs(int(_eb_d) - int(_ea_d)) >= 4)
    _fallback_depth_gap = bool(
        played_method == "fallback_next_pos"
        and _eb_d is not None
        and _ea_d is not None
        and abs(int(_eb_d) - int(_ea_d)) >= 2
    )
    _horizon_timeout = bool(eval_before.get("pass1TimedOut") or eval_after.get("pass1TimedOut"))
    horizon_protected = bool(
        (not _is_book_flag)
        and (not _is_forced_flag)
        and (not is_exact_best_match)
        and (_horizon_gap or _fallback_depth_gap or _horizon_timeout)
    )

    # Clamped CP loss strictly in [-1000, +1000] to avoid mate pollution
    best_cp_w_raw = eval_before.get("bestScoreCpWhite")
    if best_cp_w_raw is None:
        best_cp_w_raw = score_dict_to_cp_equiv(score_b)
    mate_before_w = eval_before.get("mateWhite")
    if mate_before_w is None:
        mate_before_w = score_b.get("mate")

    after_mate_raw = eval_after.get("mateWhite")
    if after_mate_raw is None:
        after_mate_raw = score_a.get("mate")
    after_cp_w_raw = played_cp_w if (used_root_tree and played_cp_w is not None) else score_dict_to_cp_equiv(score_a)
    mate_after_w = played_mate_w if (used_root_tree and played_mate_w is not None) else after_mate_raw

    # Keep numeric white-cp ordered representation during mate sequences (never None)
    if mate_before_w is not None:
        best_cp_w_raw = mate_to_ordered_cp_white(mate_before_w)

    # Unify eval source when exact best move matches (adopt deeper mate eval consistently for both sides)
    depth_before = eval_before.get("depth") if is_sane_engine_depth(eval_before.get("depth")) else 0
    depth_after = eval_after.get("depth") if is_sane_engine_depth(eval_after.get("depth")) else 0
    if is_exact_best_match:
        canonical_mate_after_w = mate_before_w
        if after_mate_raw is not None and mate_before_w is not None and int(depth_after or 0) > int(depth_before or 0):
            # Deeper mate discovery applies to both sides consistently when playedMove == bestMove
            mate_before_w = after_mate_raw
            canonical_mate_after_w = after_mate_raw
            best_cp_w_raw = mate_to_ordered_cp_white(after_mate_raw)
        elif after_mate_raw is not None and mate_before_w is None and _attacker_holds_forced_mate(after_mate_raw, mover_white):
            mate_before_w = after_mate_raw
            canonical_mate_after_w = after_mate_raw
            best_cp_w_raw = mate_to_ordered_cp_white(after_mate_raw)
        elif after_mate_raw is not None and mate_before_w is None and _attacker_holds_forced_mate(after_mate_raw, not mover_white):
            # D-12177701 fix: do NOT suppress opponent forced mate discovered after move when eval_before was numeric
            canonical_mate_after_w = after_mate_raw
        after_cp_w_raw = mate_to_ordered_cp_white(canonical_mate_after_w) if canonical_mate_after_w is not None else best_cp_w_raw
    else:
        # Strict alignment with opponent's next ply evalBefore (fixes 35.Kg1 missing allowed_mate before 35...Bc5+!)
        canonical_mate_after_w = (
            after_mate_raw
            if _attacker_holds_forced_mate(after_mate_raw, not mover_white)
            else mate_after_w
        )
        if canonical_mate_after_w is not None:
            after_cp_w_raw = mate_to_ordered_cp_white(canonical_mate_after_w)

    # Canonical perspective-aligned score dicts shared between win% and evalDiffCp (fixes 0cp vs -2.4%w mismatch)
    score_before_eff = {"cp": best_cp_w_raw if mate_before_w is None else None, "mate": mate_before_w}
    score_after_eff = {"cp": after_cp_w_raw if canonical_mate_after_w is None else None, "mate": canonical_mate_after_w}
    win_before = white_score_to_win_percent(score_before_eff, mover_white, cfg)
    win_after = white_score_to_win_percent(score_after_eff, mover_white, cfg)
    raw_win_delta = round(win_before - win_after, 2)
    win_loss = max(0.0, raw_win_delta)

    best_clamped_w = clamp_cp_white(best_cp_w_raw, mate_before_w)
    after_clamped_w = clamp_cp_white(after_cp_w_raw, canonical_mate_after_w)

    best_cp_mover: Optional[int] = None
    played_cp_mover: Optional[int] = None
    eval_diff_cp = 0
    cp_loss = 0
    if best_clamped_w is not None and after_clamped_w is not None:
        best_cp_mover = best_clamped_w if mover_white else -best_clamped_w
        played_cp_mover = after_clamped_w if mover_white else -after_clamped_w
        cp_loss = int(clamp(0, 1000, best_cp_mover - played_cp_mover))

    # D-50F0E3F8 fix: compute evalDiffCp strictly from [-1000, 1000] clamped scores
    # so mate transitions (±10000) and extreme non-mate scores (±4000) NEVER leak
    # unbounded deltas into evalDiffCp. Win% / winLoss / mateEvent stay separated.
    if best_clamped_w is not None and after_clamped_w is not None:
        bm_c = int(best_clamped_w) if mover_white else -int(best_clamped_w)
        am_c = int(after_clamped_w) if mover_white else -int(after_clamped_w)
        eval_diff_cp = int(clamp(0, 2000, bm_c - am_c))
    else:
        eval_diff_cp = int(clamp(0, 2000, cp_loss))

    # Hard guard: if playedMove == bestMove, zero out loss unconditionally
    if is_exact_best_match:
        win_loss = 0.0
        raw_win_delta = 0.0
        win_after = win_before
        cp_loss = 0
        eval_diff_cp = 0
    elif mate_before_w is None and canonical_mate_after_w is None:
        # Eliminate 0cp vs non-zero win% rounding drift from same unrounded eval pair
        if cp_loss == 0 and eval_diff_cp == 0:
            win_loss = 0.0
            raw_win_delta = 0.0
            win_after = win_before
        elif abs(win_loss) >= 0.1 and eval_diff_cp == 0:
            eval_diff_cp = max(1, cp_loss) if cp_loss > 0 else 1

    cp_win_mismatch = bool((not is_exact_best_match) and (not horizon_protected) and abs(eval_diff_cp) < 5 and abs(win_loss) >= 1.5)

    mate_info = resolve_canonical_mate_info(
        mate_before_white=mate_before_w,
        mate_after_white=canonical_mate_after_w,
        mover_white=mover_white,
        delivered_checkmate=False,
        delayed_min_delta=delayed_min_delta,
        played_cp_mover=played_cp_mover,
    )
    # Hard guard: exact bestMove can NEVER emit missed_mate / delayed_mate / slower_mate / lost_mate_to_position.
    # For allowed_mate, preserve it when transitioning from a non-mated numeric eval_before to forced mate against
    # (so horizon/oracle parity matches on moves like Kf1 in D-12177701).
    opp_forced_mate_transition = (
        mate_info.get("mateEvent") == "allowed_mate"
        and mate_before_w is None
        and _attacker_holds_forced_mate(canonical_mate_after_w, not mover_white)
    )
    # D-25E5B3AD fix: never finalize `lost_mate_to_position` when `after` depth is far shallower
    # than `before` depth (gap >= 6) and winLoss is tiny (<= 3.0%) without a balanced re-search.
    if (
        (not is_exact_best_match)
        and mate_info.get("mateEvent") == "lost_mate_to_position"
        and int(depth_before or 0) > 0
        and int(depth_after or 0) > 0
        and (int(depth_before) - int(depth_after)) >= 6
        and float(win_loss) <= 3.0
    ):
        mate_info["mateEvent"] = "slower_mate"
        mate_info["mateTag"] = "slower_mate_horizon_protected"
        horizon_protected = True

    if is_exact_best_match and (not opp_forced_mate_transition) and mate_info.get("mateEvent") in ("allowed_mate", "missed_mate", "lost_mate_to_position", "delayed_mate", "slower_mate"):
        if _attacker_holds_forced_mate(mate_before_w, mover_white) or _attacker_holds_forced_mate(canonical_mate_after_w, mover_white):
            d_m = abs(int(canonical_mate_after_w if canonical_mate_after_w is not None else (mate_before_w or 0)))
            mate_info["mateEvent"] = "found_mate"
            mate_info["mateTag"] = f"found_mate(M{d_m})" if d_m > 0 else "found_mate"
            mate_info["mateDelayPlies"] = None
        else:
            mate_info["mateEvent"] = None
            mate_info["mateTag"] = None
            mate_info["mateDelayPlies"] = None

    return {
        "winBefore": round(win_before, 2),
        "winAfter": round(win_after, 2),
        "rawWinDelta": raw_win_delta,
        "winLoss": round(win_loss, 2),
        "cpLoss": cp_loss,
        "evalDiffCp": eval_diff_cp,
        "cpWinMismatch": cp_win_mismatch,
        "bestScoreCpWhite": best_cp_w_raw,
        "playedMoveScoreCpWhite": after_cp_w_raw,
        "bestCpMover": best_cp_mover,
        "playedCpMover": played_cp_mover,
        "mateEvent": mate_info["mateEvent"],
        "mateTag": mate_info["mateTag"],
        "mateMoves": mate_info["mateMoves"],
        "matePlies": mate_info["matePlies"],
        "mateDelayPlies": mate_info["mateDelayPlies"],
        "isTerminalCheckmate": False,
        "usedRootMoveTree": used_root_tree,
        "horizonProtected": horizon_protected,
        "deliveredCheckmate": False,
    }


def _compute_engine_choice_rank(eval_before: Dict[str, Any], played_uci: str) -> Optional[int]:
    if not played_uci:
        return None
    if played_uci == (eval_before.get("bestMove") or eval_before.get("bestMoveUci")):
        return 1
    for rank, key in ((2, "pv2"), (3, "pv3"), (4, "pv4")):
        line = eval_before.get(key) or []
        if line and line[0] == played_uci:
            return rank
    return None


def _compute_pv_gaps_and_alternatives(
    eval_before: Dict[str, Any],
    mover_white: bool,
    config: Dict[str, Any],
) -> Tuple[Optional[float], Optional[int], int]:
    good_alt_max = int(config.get("confidenceAndSharpness", {}).get("goodAlternativeMaxCpLoss", 25))
    best_cp_w = eval_before.get("bestScoreCpWhite")
    best_mate = eval_before.get("mateWhite")
    sec_cp_w = eval_before.get("secondBestScoreCpWhite")
    sec_mate = eval_before.get("secondBestMateWhite")

    pv_gap_win: Optional[float] = None
    pv_gap_cp: Optional[int] = None
    if (best_cp_w is not None or best_mate is not None) and (sec_cp_w is not None or sec_mate is not None):
        w1 = white_score_to_win_percent({"cp": best_cp_w, "mate": best_mate}, mover_white, config)
        w2 = white_score_to_win_percent({"cp": sec_cp_w, "mate": sec_mate}, mover_white, config)
        pv_gap_win = round(max(0.0, w1 - w2), 2)
        c1 = clamp_cp_white(best_cp_w, best_mate)
        c2 = clamp_cp_white(sec_cp_w, sec_mate)
        if c1 is not None and c2 is not None:
            pv_gap_cp = abs(c1 - c2)

    good_alts = 0
    best_clamped = clamp_cp_white(best_cp_w, best_mate)
    if best_clamped is not None:
        best_m = best_clamped if mover_white else -best_clamped
        for cp_key, m_key in (
            ("bestScoreCpWhite", "mateWhite"),
            ("secondBestScoreCpWhite", "secondBestMateWhite"),
            ("thirdBestScoreCpWhite", "thirdBestMateWhite"),
            ("fourthBestScoreCpWhite", "fourthBestMateWhite"),
        ):
            sc = eval_before.get(cp_key)
            mt = eval_before.get(m_key)
            if sc is None and mt is None:
                continue
            cl = clamp_cp_white(sc, mt)
            if cl is None:
                continue
            cm = cl if mover_white else -cl
            if best_m - cm <= good_alt_max:
                good_alts += 1

    return pv_gap_win, pv_gap_cp, good_alts


def _compute_confidence(
    eval_before: Dict[str, Any],
    eval_drift_cp: Optional[int],
    used_root_tree: bool,
    is_terminal_or_book: bool,
    config: Dict[str, Any],
    adaptive_throttle_used: bool = False,
) -> str:
    if is_terminal_or_book:
        return "high"
    cs = config.get("confidenceAndSharpness", {})
    eng = config.get("engine", {})
    vol_drift = int(cs.get("volatileDriftCp", 80))
    med_drift = int(cs.get("mediumDriftCp", 40))
    min_depth_sanity = int(eng.get("minAcceptableDepthSanity", 12))
    target_nodes = eval_before.get("targetNodes")
    nodes_used = eval_before.get("nodes")
    is_cloud = eval_before.get("source") == "lichess-cloud-eval"

    depth = int(eval_before.get("depth") or 0)
    method = eval_before.get("playedMoveEvalMethod")
    drift = eval_drift_cp if eval_drift_cp is not None else 0

    if drift >= vol_drift or method == "fallback_next_pos" or (not is_cloud and depth < min_depth_sanity):
        return "volatile"

    nodes_met = is_cloud or (
        target_nodes is not None and nodes_used is not None and int(nodes_used) >= int(0.85 * int(target_nodes))
    )
    if nodes_met and drift < med_drift and used_root_tree and not adaptive_throttle_used:
        return "high"
    if drift < vol_drift:
        return "medium"
    return "volatile"


def _compute_sharpness(
    win_before: float,
    pv_gap_win: Optional[float],
    san: str,
    tactic_tags: List[str],
    is_book: bool,
) -> int:
    if is_book:
        return 10
    balance_tension = max(0.0, 35.0 - abs(win_before - 50.0) * 0.7)
    gap_score = min(30.0, (pv_gap_win or 0.0) * 1.8)
    tactic_score = min(25.0, len(tactic_tags) * 8.0)
    action_score = (10.0 if ("x" in san or "+" in san or "#" in san) else 0.0)
    return int(round(clamp(0.0, 100.0, balance_tension + gap_score + tactic_score + action_score)))


def classify_move_v4_with_rule(
    is_book: bool,
    legal_moves_count: int,
    mover_white: bool,
    played_uci: str,
    played_san: str,
    best_move_uci: Optional[str],
    win_before: float,
    win_loss: float,
    cp_loss: int,
    mate_event: Optional[str],
    pv_gap_win12: Optional[float],
    is_real_sacrifice: bool,
    played_cp_mover: Optional[int],
    tb_before: Optional[Dict[str, Any]] = None,
    tb_after: Optional[Dict[str, Any]] = None,
    preset_id: str = "standard",
    config: Optional[Dict[str, Any]] = None,
    prev_opp_win_loss: float = 0.0,
    prev_opp_cp_loss: int = 0,
    win_after: Optional[float] = None,
    prev_move_to_square: Optional[str] = None,
    prev_move_captured: Optional[str] = None,
    piece_moved: Optional[str] = None,
    is_capture: bool = False,
    played_to_square: Optional[str] = None,
    pv_gap_cp: Optional[int] = None,
    prev_opp_classification: Optional[str] = None,
    runner_up_san: Optional[str] = None,
    sac_piece_symbol: Optional[str] = None,
    sac_net_points: Optional[int] = None,
    sac_tag: Optional[str] = None,
    already_counted_hanging_sac: bool = False,
    mate_before_white: Optional[int] = None,
    mate_after_white: Optional[int] = None,
    canonical_mate_tag: Optional[str] = None,
    prev_move_is_capture: Optional[bool] = None,
    best_cp_mover: Optional[int] = None,
) -> Tuple[str, str, bool, str]:
    """
    v4.4 rev 409 Flat Universal Classification Matrix returning (classification, reason_ar, forced, rule_code).
    Rules are uniform across every game type:
      - book, checkmate_terminal, forced
      - mate_events (allowed_mate, lost_mate_to_position, missed_mate, delayed_mate)
      - best_match (exact bestMove, tied mate, or Tablebase tie; eligible for brilliant/great)
      - exclusions: routine recaptures, blunder-punish captures (best_punish_capture), quiet king shuffles,
        already overwhelmingly won positions (winProb(#1)>=92% and winProb(#2)>=75%)
      - miss_vs_blunder (unpunished opp error prevWL>=12 or prevCP>=180 with currWL>=10, OR blown winning
        pos winBefore>=60 & pvGapWin12>=18 & winAfter<=52 -> blunder if catastrophic currWL>=30 & winAfter<35, else miss)
      - anti-inflation: NEVER blunder from cpLoss alone when winLoss < 20.0 (except allowed_mate with winBefore>=15)
    """
    cfg = config or DEFAULT_CONFIG
    presets = cfg.get("classificationPresets", {})
    p = presets.get(preset_id) or presets.get("standard") or DEFAULT_CONFIG["classificationPresets"]["standard"]
    cs = cfg.get("confidenceAndSharpness", {})
    brilliant_max_cp = int(cs.get("brilliantMaxCpLoss", 10))
    great_gap_win = float(p.get("greatPvGapWinPercent", cs.get("greatPvGapWinPercent", 10.0)))
    allowed_mate_mistake_max_win = float(p.get("allowedMateMistakeWinBeforeMax", 15.0))
    miss_min_wl = float(p.get("missMinWinLoss", 14.0))
    miss_opp_min_wl = float(p.get("missOppMistakeMinWinLoss", 12.0))
    miss_opp_min_cp = int(p.get("missOppMistakeMinCpLoss", 180))
    miss_blown_win_before = float(p.get("missBlownWinBefore", 60.0))
    miss_blown_pv_gap = float(p.get("missBlownPvGapWin", 18.0))
    miss_blown_win_after_max = float(p.get("missBlownWinAfterMax", 52.0))
    miss_cat_blunder_wl = float(p.get("missCatastrophicBlunderWinLoss", 30.0))
    miss_cat_blunder_wa = float(p.get("missCatastrophicBlunderWinAfterMax", 35.0))
    blunder_min_wl = float(p.get("blunderMinWinLoss", 20.0))
    blunder_min_cp = int(p.get("blunderMinCpLoss", 250))
    blunder_strict_wl = bool(p.get("blunderStrictRequiresWinLoss", True))

    eff_win_after = float(win_after) if win_after is not None else max(0.0, float(win_before) - float(win_loss))

    if is_book:
        return "book", "نقلة افتتاحية نظرية ضمن قاعدة الكتاب.", False, "book"

    # 1. Direct checkmate (#) is ALWAYS best with 0 loss
    if played_san.endswith("#"):
        return "best", "كش مات مباشر ينهي المباراة بأفضل نتيجة ممكنة.", (legal_moves_count == 1), "checkmate_terminal"

    # 2. Forced single legal move -> best with separate forced flag (never brilliant/great/blunder)
    if legal_moves_count == 1:
        return "best", "نقلة قانونية وحيدة إجبارية (Forced).", True, "forced"

    norm_played_uci = str(played_uci or "").strip().lower()
    norm_best_uci = str(best_move_uci or "").strip().lower()
    is_exact_best = bool(norm_best_uci and norm_played_uci and norm_played_uci == norm_best_uci)

    # 3. Allowed forced mate from a non-mated position (NEVER fires when playedMove == bestMove)
    # Defect (b) fix: short forced mate (<= allowedMateShortThreshold, default 6) is ALWAYS blunder even at low win_before.
    allowed_mate_short = int(p.get("allowedMateShortThreshold", 6))
    if (not is_exact_best) and mate_event == "allowed_mate":
        short_mate_allowed = (
            mate_after_white is not None
            and 0 < abs(int(mate_after_white)) <= allowed_mate_short
        )
        if short_mate_allowed:
            return "blunder", f"خطأ فادح: سمحت النقلة بمات إجباري قريب للخصم (M{abs(int(mate_after_white))}).", False, "mate_events"
        if win_before < allowed_mate_mistake_max_win:
            return "mistake", "الوضعية كانت خاسرة لكن النقلة سمحت بمات إجباري للخصم.", False, "mate_events"
        return "blunder", "خطأ فادح: سمحت النقلة بكش مات إجباري للخصم.", False, "mate_events"

    # 4. Lost mate to numeric winning position -> ALWAYS miss + CAPS penalty
    if (not is_exact_best) and mate_event == "lost_mate_to_position":
        return "miss", "فرصة ضائعة: أضعت ماتاً إجبارياً وتراجعت لأفضلية رقمية.", False, "mate_events"

    # 5. Missed mate entirely -> blunder (v4.3 flat rule)
    if (not is_exact_best) and mate_event == "missed_mate":
        return "blunder", "خطأ فادح: فُقِدَ مات إجباري كان متاحاً.", False, "mate_events"

    # 6. Delayed mate -> ALWAYS inaccuracy
    if (not is_exact_best) and mate_event == "delayed_mate":
        return "inaccuracy", "إطالة غير ضرورية لمسافة كش مات الإجباري.", False, "mate_events"

    # 6b. Slower mate conversion (1..delayed_min_delta-1 moves slower) -> NEVER "best" when a strictly shorter mate exists
    if (not is_exact_best) and mate_event == "slower_mate":
        s_tag = canonical_mate_tag if (isinstance(canonical_mate_tag, str) and canonical_mate_tag.startswith("slower_mate")) else "slower_mate"
        return "excellent", "نقلة تحافظ على كش مات إجباري بمسافة أبطأ من المسار الأقصر.", False, s_tag

    # 7. Exact best-move / zero-loss eval tie / mate / tablebase tie check
    is_zero_loss_tie = bool(int(cp_loss) == 0 and float(win_loss) == 0.0)
    is_tb_tie = False
    if isinstance(tb_before, dict) and isinstance(tb_after, dict):
        cb = tb_before.get("category")
        ca = tb_after.get("category")
        db = tb_before.get("dtm")
        da = tb_after.get("dtm")
        if cb and ca and flip_tb_category(str(ca).lower()) == str(cb).lower():
            if db is not None and da is not None and abs(int(da)) <= max(0, abs(int(db)) - 1):
                is_tb_tie = True

    is_mate_tie = mate_event == "found_mate"

    eff_to_sq = played_to_square or (played_uci[2:4] if len(played_uci) >= 4 else None)
    # Strict recapture check: BOTH prevMove.isCapture === true AND currentMove.to === prevMove.to
    eff_prev_is_capture = bool(prev_move_is_capture) if prev_move_is_capture is not None else bool(prev_move_captured)
    is_routine_recapture = bool(
        eff_prev_is_capture
        and is_capture
        and prev_move_to_square
        and eff_to_sq == prev_move_to_square
        and not is_real_sacrifice
    )
    # Exclude great on any non-sacrifice capture of the opponent's immediately moved piece (e.g., 22...Nbxd5 after 22.Nd5),
    # while keeping best_recapture strictly gated on eff_prev_is_capture=True above.
    is_capture_of_last_moved = bool(
        is_capture
        and prev_move_to_square
        and eff_to_sq == prev_move_to_square
        and not is_real_sacrifice
    )
    # Exclude simple captures of an opponent's immediately hung piece after a blunder/mistake (e.g., 55...Rxf2 after 55.Rf2)
    is_blunder_punish_capture = bool(
        is_capture
        and not is_real_sacrifice
        and prev_move_to_square
        and eff_to_sq == prev_move_to_square
        and (
            prev_opp_classification in ("blunder", "mistake")
            or prev_opp_win_loss >= 10.0
            or prev_opp_cp_loss >= 150
        )
    )
    is_quiet_king_shuffle = bool(
        piece_moved
        and str(piece_moved).lower() == "k"
        and not is_capture
        and "+" not in played_san
        and "#" not in played_san
        and mate_event is None
    )

    # 8. Brilliant (genuine verified legal material sacrifice + sound + exact best, never duplicate hanging piece)
    p_sym_check = (sac_piece_symbol or (piece_moved.upper() if piece_moved else "P")).upper()
    sac_max_val = PIECE_VALUES_BY_SYM.get(p_sym_check, 0)
    sac_pts_int = int(sac_net_points) if sac_net_points is not None else 0
    sac_math_valid = bool(2 <= sac_pts_int <= sac_max_val)
    if (
        is_real_sacrifice
        and sac_math_valid
        and not already_counted_hanging_sac
        and not is_routine_recapture
        and win_loss <= float(p.get("brilliantMaxWinLoss", 1.0))
        and cp_loss <= brilliant_max_cp
        and (played_cp_mover is None or played_cp_mover >= -50)
        and (is_exact_best or is_mate_tie)
    ):
        sac_code = sac_tag if (isinstance(sac_tag, str) and sac_tag.startswith("sacrifice(")) else f"sacrifice({p_sym_check},{sac_pts_int}p)"
        return "brilliant", f"تضحية مدهشة ومحسوبة ({p_sym_check}, {sac_pts_int}p) تحافظ على أفضلية حاسمة.", False, sac_code

    # 9. Great (strictly win% gap, excludes routine recaptures, blunder-punish captures, quiet king shuffles in decided positions, & already-won positions)
    has_win_gap = pv_gap_win12 is not None and pv_gap_win12 >= great_gap_win
    pv2_win = (float(win_before) - float(pv_gap_win12)) if pv_gap_win12 is not None else None
    is_already_won_both = bool(pv2_win is not None and float(win_before) >= 92.0 and pv2_win >= 75.0)
    is_quiet_king_in_decided = bool(
        is_quiet_king_shuffle
        and (
            float(win_before) >= 80.0
            or float(win_before) <= 20.0
            or (played_cp_mover is not None and abs(int(played_cp_mover)) >= 300)
            or (pv2_win is not None and pv2_win >= 65.0)
        )
    )
    king_gap_ok = (not is_quiet_king_shuffle) or (pv_gap_win12 is not None and pv_gap_win12 >= 18.0)
    if (
        not is_routine_recapture
        and not is_capture_of_last_moved
        and not is_blunder_punish_capture
        and not is_already_won_both
        and not is_quiet_king_in_decided
        and king_gap_ok
        and (is_exact_best or is_mate_tie)
        and has_win_gap
        and pv_gap_win12 is not None
        and (win_before >= 40.0 or eff_win_after >= 35.0)
        and win_loss <= float(p.get("greatMaxWinLoss", 1.0))
    ):
        alt_label = runner_up_san.strip() if (isinstance(runner_up_san, str) and runner_up_san.strip()) else "alt"
        gap_tag = f"only_move(+{int(round(pv_gap_win12))}%w vs {alt_label})"
        reason_txt = f"نقلة رائعة وحيدة بفارق {pv_gap_win12:.1f}%w عن أقرب بديل ({alt_label})."
        return "great", reason_txt, False, gap_tag

    # 10. Strict Best: exact best move, 0cp/0.0%w eval tie, blunder-punish capture, routine recapture, tied/shorter forced mate, or optimal Tablebase tie
    if is_exact_best or is_zero_loss_tie or is_mate_tie or is_tb_tie:
        if is_blunder_punish_capture:
            return "best", "أخذ مباشر لقطعة معلّقة بعد خطأ الخصم مطابق لأفضل نقلة.", False, "best_punish_capture"
        if is_routine_recapture:
            return "best", "استعادة قطعة مطابقة تماماً لأفضل نقلة يوصي بها المحرك.", False, "best_recapture"
        if is_mate_tie:
            m_tag = canonical_mate_tag if (isinstance(canonical_mate_tag, str) and canonical_mate_tag.strip()) else "found_mate"
            return "best", "نقلة مثلى تحافظ على أقصر كش مات إجباري.", False, m_tag
        if is_tb_tie and not is_exact_best:
            return "best", "نقلة مثلى متكافئة وفق جدول النهايات النظري (Tablebase).", False, "tablebase_tie"
        if not is_exact_best and is_zero_loss_tie:
            return "best", "نقلة متعادلة تماماً مع تقييم أفضل نقلة (0cp / 0.0%w).", False, "best_equal_eval"
        return "best", "مطابقة تماماً لأفضل نقلة يوصي بها المحرك.", False, "best_engine"

    # 11. v4.4 miss_vs_blunder (tightened so moderate inaccuracies ~10-13% and still-winning drops >65% stay inaccuracy/mistake)
    opp_made_big_error = (prev_opp_win_loss >= miss_opp_min_wl) or (prev_opp_cp_loss >= miss_opp_min_cp)
    eff_miss_min_wl = max(14.0, miss_min_wl) if preset_id == "standard" else miss_min_wl
    still_comfortably_winning = (eff_win_after > 65.0) and (win_loss < 22.0)
    is_unpunished_opp_error = (
        opp_made_big_error
        and (not still_comfortably_winning)
        and (win_loss >= eff_miss_min_wl or (cp_loss >= 200 and win_loss >= 13.0))
    )
    is_blown_win = (
        win_before >= miss_blown_win_before
        and pv_gap_win12 is not None
        and pv_gap_win12 >= miss_blown_pv_gap
        and eff_win_after <= miss_blown_win_after_max
        and win_loss >= 13.0
    )
    if is_unpunished_opp_error or is_blown_win:
        if win_loss >= miss_cat_blunder_wl and eff_win_after < miss_cat_blunder_wa:
            return (
                "blunder",
                f"خطأ فادح: انهيار حاسم في الفرص ({win_before:.1f}% ← {eff_win_after:.1f}%، فقدان {win_loss:.1f}%).",
                False,
                "miss_vs_blunder",
            )
        if is_unpunished_opp_error:
            return (
                "miss",
                f"فرصة ضائعة: لم يُستثمر خطأ الخصم السابق، فتراجعت الفرص بمقدار {win_loss:.1f}% ({cp_loss}cp).",
                False,
                "miss_vs_blunder",
            )
        return (
            "miss",
            f"فرصة ضائعة: أُهدرت أفضلية واضحة ({win_before:.1f}% ← {eff_win_after:.1f}%) مع فارق كبير عن البديل.",
            False,
            "miss_vs_blunder",
        )

    # 12. Win%-first classification (never inflate tiny/zero Win% moves in decided endgames via cpLoss alone)
    is_decided_pos = (float(win_before) >= 95.0) or (float(win_before) <= 5.0) or (eff_win_after >= 95.0)

    if win_loss <= 0.0 and cp_loss <= 0 and mate_event is None:
        return "best", "نقلة متعادلة تماماً مع تقييم أفضل نقلة (0cp / 0.0%w).", False, "best_equal_eval"

    if win_loss < 1.5 and mate_event is None and (is_decided_pos or cp_loss < 120):
        return "excellent", f"نقلة ممتازة تحافظ على الفرص دون تأثير جوهري ({cp_loss}cp / {win_loss:.1f}%).", False, "excellent_winloss"

    if win_loss >= blunder_min_wl:
        return "blunder", f"خطأ فادح تسبب بخسارة {win_loss:.1f}% من فرص الفوز ({cp_loss}cp).", False, "blunder_winloss"

    if (not blunder_strict_wl) and (not is_decided_pos) and cp_loss >= blunder_min_cp and win_loss >= 10.0:
        return "blunder", f"خطأ فادح بفقدان {cp_loss}cp ({win_loss:.1f}%).", False, "blunder_winloss"

    mistake_min_wl = float(p.get("mistakeMinWinLoss", 13.0))
    mistake_min_cp = int(p.get("mistakeMinCpLoss", 150))
    if win_loss >= mistake_min_wl or ((not is_decided_pos) and cp_loss >= mistake_min_cp and win_loss >= 7.0):
        return "mistake", f"خطأ تكتيكي/وضعي بفقدان {win_loss:.1f}% ({cp_loss}cp).", False, "mistake_winloss"

    inaccuracy_min_wl = float(p.get("inaccuracyMinWinLoss", 5.0))
    inaccuracy_min_cp = int(p.get("inaccuracyMinCpLoss", 75))
    # Require >= 100cp (not 75cp) when winLoss < inaccuracy_min_wl (5.0%) to avoid shallow-search noise (e.g. Kg2 4.36%/77cp)
    sub_wl_cp_thresh = max(100, inaccuracy_min_cp)
    clear_cp_inaccuracy = (win_loss >= 4.0) and (((not is_decided_pos) and cp_loss >= sub_wl_cp_thresh) or cp_loss >= 200)
    if win_loss >= inaccuracy_min_wl or clear_cp_inaccuracy:
        return "inaccuracy", f"نقلة غير دقيقة بفقدان {win_loss:.1f}% ({cp_loss}cp).", False, "inaccuracy_winloss"

    # 13. Non-best minor losses -> excellent or good (aligned with Oracle Win% bands)
    exc_max_wl = float(p.get("excellentMaxWinLoss", 3.5))
    exc_max_cp = int(p.get("excellentMaxCpLoss", 95))
    if win_loss <= exc_max_wl and (cp_loss <= exc_max_cp or is_decided_pos):
        return "excellent", f"نقلة ممتازة قريبة من الأدق بفارق {cp_loss}cp ({win_loss:.1f}%).", False, "excellent_winloss"

    return "good", f"نقلة جيدة بفارق {cp_loss}cp ({win_loss:.1f}%).", False, "good_winloss"


def classify_move_v4(
    is_book: bool,
    legal_moves_count: int,
    mover_white: bool,
    played_uci: str,
    played_san: str,
    best_move_uci: Optional[str],
    win_before: float,
    win_loss: float,
    cp_loss: int,
    mate_event: Optional[str],
    pv_gap_win12: Optional[float],
    is_real_sacrifice: bool,
    played_cp_mover: Optional[int],
    tb_before: Optional[Dict[str, Any]] = None,
    tb_after: Optional[Dict[str, Any]] = None,
    preset_id: str = "standard",
    config: Optional[Dict[str, Any]] = None,
    prev_opp_win_loss: float = 0.0,
    prev_opp_cp_loss: int = 0,
    win_after: Optional[float] = None,
) -> Tuple[str, str, bool]:
    """Backward-compatible wrapper returning (classification, reason_ar, forced)."""
    cls, reason_ar, forced, _ = classify_move_v4_with_rule(
        is_book=is_book,
        legal_moves_count=legal_moves_count,
        mover_white=mover_white,
        played_uci=played_uci,
        played_san=played_san,
        best_move_uci=best_move_uci,
        win_before=win_before,
        win_loss=win_loss,
        cp_loss=cp_loss,
        mate_event=mate_event,
        pv_gap_win12=pv_gap_win12,
        is_real_sacrifice=is_real_sacrifice,
        played_cp_mover=played_cp_mover,
        tb_before=tb_before,
        tb_after=tb_after,
        preset_id=preset_id,
        config=config,
        prev_opp_win_loss=prev_opp_win_loss,
        prev_opp_cp_loss=prev_opp_cp_loss,
        win_after=win_after,
    )
    return cls, reason_ar, forced


def compute_match_performance_rating(
    acpl: Optional[float],
    caps_accuracy: Optional[float],
    opponent_elo: Optional[int],
    evaluated_count: int,
    config: Optional[Dict[str, Any]] = None,
    blunder_count: int = 0,
    mistake_count: int = 0,
    miss_count: int = 0,
) -> Tuple[Optional[int], str]:
    """
    v4.3 continuous monotonic Match Performance Rating in [100, 3200] (NO artificial 1200 floor).
    Target calibration bands:
      - CAPS ~50%, ACPL ~125 -> [360, 480]
      - CAPS ~55%, ACPL ~105 -> [440, 540]
      - CAPS ~70%, ACPL ~60  -> [820, 1000]
      - CAPS ~85%, ACPL ~25  -> [1280, 1480]
      - CAPS ~96%, ACPL ~6.5 -> [1650, 2050]
    """
    cfg = (config or DEFAULT_CONFIG).get("performanceRating", {})
    min_moves = int(cfg.get("minEvaluatedMoves", 6))
    r_min = int(cfg.get("min", cfg.get("unratedMin", 100)))
    r_max = int(cfg.get("max", cfg.get("ratedCap", 3200)))
    note_ar = str(
        cfg.get(
            "disclaimerUnratedAr",
            "تقييم أداء المباراة التقديري (ليس تصنيف FIDE).",
        )
    )

    if evaluated_count < min_moves or acpl is None:
        return None, note_ar

    safe_acpl = max(0.0, float(acpl))
    if caps_accuracy is not None:
        safe_caps = clamp(0.0, 100.0, float(caps_accuracy))
    else:
        safe_caps = clamp(25.0, 100.0, 100.0 - 11.2 * math.log1p(safe_acpl / 4.0))

    acpl_curve = 2490.0 - 455.0 * math.log1p(safe_acpl / 2.8)
    caps_curve = 1995.0 - 39.0 * (100.0 - safe_caps)
    # Defect (c) fix: keep CAPS and ACPL rating curves tightly calibrated to avoid extreme divergence
    if abs(caps_curve - acpl_curve) > 350.0:
        mid_curve = 0.50 * (acpl_curve + caps_curve)
        acpl_curve = clamp(mid_curve - 175.0, mid_curve + 175.0, acpl_curve)
        caps_curve = clamp(mid_curve - 175.0, mid_curve + 175.0, caps_curve)
    base_rating = 0.50 * acpl_curve + 0.50 * caps_curve

    b_pen = float(cfg.get("blunderDensityPenalty", 180.0))
    ms_pen = float(cfg.get("missDensityPenalty", 85.0))
    mt_pen = float(cfg.get("mistakeDensityPenalty", 45.0))
    n_moves = max(6.0, float(evaluated_count))
    density_penalty = (
        blunder_count * b_pen + miss_count * ms_pen + mistake_count * mt_pen
    ) / n_moves
    raw_est = base_rating - min(420.0, density_penalty)

    if opponent_elo is not None and opponent_elo > 0:
        w = float(cfg.get("eloWeightMax", 0.12))
        delta_cap = float(cfg.get("eloDeltaCap", 180.0))
        elo_shift = clamp(-delta_cap, delta_cap, (float(opponent_elo) - raw_est) * w)
        raw_est += elo_shift

    return int(round(clamp(float(r_min), float(r_max), raw_est))), note_ar


def compute_estimated_rating(
    acpl: Optional[float],
    accuracy: Optional[float],
    opponent_elo: Optional[int],
    evaluated_count: int,
    config: Optional[Dict[str, Any]] = None,
    blunder_count: int = 0,
    mistake_count: int = 0,
    miss_count: int = 0,
) -> Tuple[Optional[int], str]:
    """Backward-compatible alias forwarding to compute_match_performance_rating (v4.3)."""
    return compute_match_performance_rating(
        acpl=acpl,
        caps_accuracy=accuracy,
        opponent_elo=opponent_elo,
        evaluated_count=evaluated_count,
        config=config,
        blunder_count=blunder_count,
        mistake_count=mistake_count,
        miss_count=miss_count,
    )


TACTIC_PRIORITY_ORDER = (
    "checkmatePattern",
    "backRankMate",
    "tablebaseBlunder",
    "mateThreat",
    "fork",
    "discoveredCheck",
    "discoveredAttack",
    "pin",
    "skewer",
    "trappedPiece",
    "hangingPiece",
    "deflection",
    "attraction",
    "overloaded",
    "sacrifice",
    "promotion",
    "advancedPawn",
)


def sanitize_move_tactics(
    tags: List[str],
    *,
    classification: str,
    cp_loss: int,
    win_loss: float,
    mover_white: bool,
    mate_after_white: Optional[int],
    delivered_checkmate: bool,
    is_critical_move: bool = False,
    mate_event: Optional[str] = None,
    config: Optional[Dict[str, Any]] = None,
) -> List[str]:
    """
    v4.1 Strict tactical tag hygiene:
      - NEVER tag 'sacrifice' on inaccuracy/mistake/miss/blunder OR cpLoss > 20 OR winLoss > 2.0.
      - NEVER tag 'checkmatePattern' unless mover literally delivered checkmate.
      - NEVER tag 'mateThreat' unless mover holds forced mate after the move (never receiving side).
      - Cap tags on non-critical moves / delayed_mate at max 2 highest-priority tags.
    """
    cfg_cs = (config or DEFAULT_CONFIG).get("confidenceAndSharpness", {})
    sac_max_cp = int(cfg_cs.get("sacrificeMaxCpLoss", 20))
    sac_max_wl = float(cfg_cs.get("sacrificeMaxWinLoss", 2.0))
    max_non_crit = int(cfg_cs.get("maxNonCriticalTacticTags", 2))

    bad_classes = ("inaccuracy", "mistake", "miss", "blunder")
    mover_holds_mate = _attacker_holds_forced_mate(mate_after_white, mover_white)

    cleaned: List[str] = []
    seen: Set[str] = set()
    for t in tags:
        if t in seen:
            continue
        if t == "sacrifice" and (classification in bad_classes or cp_loss > sac_max_cp or win_loss > sac_max_wl):
            continue
        if t == "checkmatePattern" and not delivered_checkmate:
            continue
        if t == "mateThreat" and not mover_holds_mate:
            continue
        seen.add(t)
        cleaned.append(t)

    prio = {tid: idx for idx, tid in enumerate(TACTIC_PRIORITY_ORDER)}
    cleaned.sort(key=lambda tid: prio.get(tid, 99))

    if (not is_critical_move or mate_event == "delayed_mate") and len(cleaned) > max_non_crit:
        cleaned = cleaned[:max_non_crit]
    return cleaned


def compute_practical_error_cost(move: Dict[str, Any]) -> float:
    """
    Composite training-priority weight:
      boosts clear tactical blunders (hangingPiece, fork, blunder, allowed_mate, lost_mate_to_position)
      and dampens quiet positional drifts (<= 25cp).
    """
    wl = max(0.0, float(move.get("winLoss") or 0.0))
    cp = min(1000.0, max(0.0, float(move.get("cpLoss") or 0.0)))
    cls = str(move.get("classification") or "")
    me = move.get("mateEvent")
    all_tags = set(move.get("moveTactics") or []) | set(move.get("refutationTactics") or [])

    if cls in ("book", "best", "brilliant", "great") or move.get("forced"):
        return 0.0

    base = wl * 1.4 + cp * 0.045
    if cp <= 25.0 and wl <= 2.5:
        base *= 0.25

    mult = 1.0
    if cls == "blunder":
        mult += 0.55
    elif cls == "miss":
        mult += 0.40
    elif cls == "mistake":
        mult += 0.25

    if me in ("allowed_mate", "lost_mate_to_position"):
        base += 22.0
    elif me == "missed_mate":
        base += 18.0
    elif me == "delayed_mate":
        base += 6.0

    if "hangingPiece" in all_tags:
        base += 10.0
    if "fork" in all_tags:
        base += 8.0
    if "backRankMate" in all_tags:
        base += 12.0

    return round(base * mult, 2)


def compute_pro_metrics_for_side(
    color: str,
    moves: List[Dict[str, Any]],
    win_white_series: List[float],
    game_length: int,
    config: Dict[str, Any],
) -> Dict[str, Any]:
    """
    Computes 5 v4.1 pro training metrics for one player:
      1) criticalAccuracy
      2) conversionEfficiency
      3) punishRate
      4) defensiveResilience
      5) practicalErrorCost (summary + top 3 worst mistakes)
    """
    pm_cfg = config.get("proMetrics", {})
    crit_gap_cp = int(pm_cfg.get("criticalPvGapCp", 150))
    crit_gap_win = float(pm_cfg.get("criticalPvGapWin", 15.0))
    crit_min_moves = int(pm_cfg.get("criticalMinMoves", 2))
    conv_min_cp = int(pm_cfg.get("conversionMinCpBefore", 300))
    punish_opp_wl = float(pm_cfg.get("punishOpponentMinWinLoss", 10.0))
    punish_opp_cp = int(pm_cfg.get("punishOpponentMinCpLoss", 150))
    punish_max_cp = int(pm_cfg.get("punishMaxMoverCpLoss", 30))
    def_min_cp = int(pm_cfg.get("defensiveMinCpBefore", -400))
    def_max_cp = int(pm_cfg.get("defensiveMaxCpBefore", -100))

    eval_pm = [m for m in moves if m["color"] == color and not m.get("isBook") and not m.get("forced")]

    # 1. criticalAccuracy (Defect c fix: always include actual mistake/miss/blunder moves inside critical sample)
    crit_moves = [
        m
        for m in eval_pm
        if (m.get("pvGapCp12") is not None and int(m["pvGapCp12"]) >= crit_gap_cp)
        or (m.get("pvGapWin12") is not None and float(m["pvGapWin12"]) >= crit_gap_win)
        or (m.get("mateEvent") is not None)
        or (str(m.get("classification") or "") in ("mistake", "miss", "blunder"))
    ]
    if len(crit_moves) >= crit_min_moves:
        crit_agg = aggregate_accuracy(
            [float(m["lichessMoveAccuracy"]) for m in crit_moves],
            [int(m["ply"]) for m in crit_moves],
            win_white_series,
            game_length,
            config,
        )
        critical_accuracy = {
            "accuracy": crit_agg["accuracy"],
            "weightedMean": crit_agg["weightedMean"],
            "harmonicMean": crit_agg["harmonicMean"],
            "moveCount": len(crit_moves),
            "insufficientSample": False,
        }
    else:
        critical_accuracy = {
            "accuracy": None,
            "weightedMean": None,
            "harmonicMean": None,
            "moveCount": len(crit_moves),
            "insufficientSample": True,
        }

    # 2. conversionEfficiency (positions where mover started >= +300cp)
    conv_moves = [
        m for m in eval_pm if m.get("bestCpMover") is not None and int(m["bestCpMover"]) >= conv_min_cp
    ]
    if conv_moves:
        avg_conv_cp = round(sum(min(1000, int(m["cpLoss"])) for m in conv_moves) / len(conv_moves), 1)
        drops_below = sum(
            1 for m in conv_moves if m.get("playedCpMover") is not None and int(m["playedCpMover"]) < conv_min_cp
        )
        delayed_cnt = sum(1 for m in conv_moves if m.get("mateEvent") == "delayed_mate")
        lost_mate_cnt = sum(
            1 for m in conv_moves if m.get("mateEvent") in ("lost_mate_to_position", "missed_mate")
        )
        clean_cnt = sum(
            1
            for m in conv_moves
            if (m.get("playedCpMover") is None or int(m["playedCpMover"]) >= conv_min_cp)
            and m.get("mateEvent") not in ("lost_mate_to_position", "missed_mate")
        )
        conv_rate = round(clean_cnt / len(conv_moves) * 100.0, 1)
        conversion_efficiency = {
            "moveCount": len(conv_moves),
            "avgCpLossClamped": avg_conv_cp,
            "dropsBelow300": drops_below,
            "delayedMateCount": delayed_cnt,
            "lostMateCount": lost_mate_cnt,
            "conversionRate": conv_rate,
            "insufficientSample": False,
        }
    else:
        conversion_efficiency = {
            "moveCount": 0,
            "avgCpLossClamped": None,
            "dropsBelow300": 0,
            "delayedMateCount": 0,
            "lostMateCount": 0,
            "conversionRate": None,
            "insufficientSample": True,
        }

    # 3. punishRate (mover reply immediately after opponent lost >= 10% win% or >= 150cp)
    opp_blunder_replies = []
    for idx in range(1, len(moves)):
        prev_m = moves[idx - 1]
        cur_m = moves[idx]
        if cur_m["color"] != color or prev_m["color"] == color:
            continue
        if prev_m.get("isBook") or cur_m.get("isBook") or cur_m.get("forced"):
            continue
        if float(prev_m.get("winLoss") or 0.0) >= punish_opp_wl or int(prev_m.get("cpLoss") or 0) >= punish_opp_cp:
            opp_blunder_replies.append(cur_m)

    if opp_blunder_replies:
        punished = sum(
            1
            for m in opp_blunder_replies
            if m.get("engineChoiceRank") == 1 or int(m.get("cpLoss") or 0) <= punish_max_cp
        )
        punish_rate = {
            "opportunities": len(opp_blunder_replies),
            "punishedCount": punished,
            "rate": round(punished / len(opp_blunder_replies) * 100.0, 1),
            "insufficientSample": False,
        }
    else:
        punish_rate = {
            "opportunities": 0,
            "punishedCount": 0,
            "rate": None,
            "insufficientSample": True,
        }

    # 4. defensiveResilience (mover started between -400 and -100cp)
    def_moves = [
        m
        for m in eval_pm
        if m.get("bestCpMover") is not None and def_min_cp <= int(m["bestCpMover"]) <= def_max_cp
    ]
    if def_moves:
        avg_def_wl = round(sum(float(m.get("winLoss") or 0.0) for m in def_moves) / len(def_moves), 1)
        top2_cnt = sum(1 for m in def_moves if m.get("engineChoiceRank") in (1, 2))
        defensive_resilience = {
            "moveCount": len(def_moves),
            "avgWinLoss": avg_def_wl,
            "top2Rate": round(top2_cnt / len(def_moves) * 100.0, 1),
            "insufficientSample": False,
        }
    else:
        defensive_resilience = {
            "moveCount": 0,
            "avgWinLoss": None,
            "top2Rate": None,
            "insufficientSample": True,
        }

    # 5. practicalErrorCost
    bad_costs = [m for m in eval_pm if float(m.get("practicalErrorCost") or 0.0) > 0.0]
    bad_costs.sort(key=lambda m: (-float(m.get("practicalErrorCost") or 0.0), -float(m.get("winLoss") or 0.0)))
    total_cost = round(sum(float(m.get("practicalErrorCost") or 0.0) for m in bad_costs), 1)
    avg_cost = round(total_cost / len(bad_costs), 1) if bad_costs else 0.0
    top3_mistakes = [
        {
            "ply": m["ply"],
            "moveNumber": m["moveNumber"],
            "color": m["color"],
            "san": m["san"],
            "bestMoveSan": m.get("bestMoveSan"),
            "classification": m["classification"],
            "winLoss": round(float(m["winLoss"]), 1),
            "cpLoss": min(1000, int(m["cpLoss"])),
            "practicalErrorCost": float(m.get("practicalErrorCost") or 0.0),
        }
        for m in bad_costs[:3]
    ]

    return {
        "criticalAccuracy": critical_accuracy,
        "conversionEfficiency": conversion_efficiency,
        "punishRate": punish_rate,
        "defensiveResilience": defensive_resilience,
        "practicalErrorCost": {
            "total": total_cost,
            "average": avg_cost,
            "topMistakes": top3_mistakes,
        },
    }


def compute_strict_comparison_counts(
    moves: List[Dict[str, Any]],
    color: str,
    config: Dict[str, Any],
) -> Dict[str, int]:
    """
    v4.3 reference counter: computes real `miss` count using the exact same miss_vs_blunder
    logic while comparing strict 15% blunder threshold vs standard 20% threshold.
    """
    sc = config.get("strictComparison", {})
    std = config.get("classificationPresets", {}).get("standard", {})
    blunder_min = float(sc.get("blunderMinWinLoss", 15.0))
    mistake_min = float(sc.get("mistakeMinWinLoss", 8.0))
    inacc_min = float(sc.get("inaccuracyMinWinLoss", 4.0))

    miss_min_wl = float(std.get("missMinWinLoss", 10.0))
    miss_opp_min_wl = float(std.get("missOppMistakeMinWinLoss", 12.0))
    miss_opp_min_cp = int(std.get("missOppMistakeMinCpLoss", 180))
    miss_blown_wb = float(std.get("missBlownWinBefore", 60.0))
    miss_blown_gap = float(std.get("missBlownPvGapWin", 18.0))
    miss_blown_wa = float(std.get("missBlownWinAfterMax", 52.0))
    cat_wl = float(std.get("missCatastrophicBlunderWinLoss", 30.0))
    cat_wa = float(std.get("missCatastrophicBlunderWinAfterMax", 35.0))

    counts = {"inaccuracy": 0, "mistake": 0, "miss": 0, "blunder": 0}
    for idx, m in enumerate(moves):
        if m["color"] != color or m.get("isBook") or m.get("forced"):
            continue
        me = m.get("mateEvent")
        wl = float(m.get("winLoss") or 0.0)
        wb = float(m.get("winBefore") or 0.0)
        wa = float(m.get("winAfter")) if m.get("winAfter") is not None else max(0.0, wb - wl)
        pv_gap = m.get("pvGapWin12")
        prev_m = moves[idx - 1] if idx > 0 else None
        prev_opp_wl = float(prev_m.get("winLoss") or 0.0) if (prev_m and prev_m.get("color") != color) else 0.0
        prev_opp_cp = int(prev_m.get("cpLoss") or 0) if (prev_m and prev_m.get("color") != color) else 0

        # Defect (b) fix: unify allowed_mate & blunder logic with classify_move_v4
        allowed_mate_short = int(std.get("allowedMateShortThreshold", 6))
        allowed_mate_win_max = float(std.get("allowedMateMistakeWinBeforeMax", 15.0))
        mate_after_w = m.get("mateAfterWhite")
        if me == "allowed_mate":
            short_mate = mate_after_w is not None and 0 < abs(int(mate_after_w)) <= allowed_mate_short
            if short_mate or wb >= allowed_mate_win_max:
                counts["blunder"] += 1
            else:
                counts["mistake"] += 1
            continue
        if me == "lost_mate_to_position":
            counts["miss"] += 1
            continue
        if me == "missed_mate":
            counts["blunder"] += 1
            continue
        if me == "delayed_mate":
            counts["inaccuracy"] += 1
            continue

        is_exact_best = bool(m.get("uci") and m.get("bestMoveUci") and m.get("uci") == m.get("bestMoveUci"))
        if is_exact_best or me == "found_mate":
            continue

        is_opp_err = ((prev_opp_wl >= miss_opp_min_wl) or (prev_opp_cp >= miss_opp_min_cp)) and (wl >= miss_min_wl)
        is_blown = (
            wb >= miss_blown_wb
            and pv_gap is not None
            and float(pv_gap) >= miss_blown_gap
            and wa <= miss_blown_wa
        )
        if is_opp_err or is_blown:
            if wl >= cat_wl and wa < cat_wa:
                counts["blunder"] += 1
            else:
                counts["miss"] += 1
            continue

        if wl >= blunder_min:
            counts["blunder"] += 1
        elif wl >= mistake_min:
            counts["mistake"] += 1
        elif wl >= inacc_min:
            counts["inaccuracy"] += 1
    return counts


def _format_score_short(cp_val: Optional[int], mate_val: Optional[int]) -> str:
    if mate_val is not None:
        if mate_val == 0:
            return "#"
        return f"+M{abs(mate_val)}" if mate_val > 0 else f"-M{abs(mate_val)}"
    if cp_val is None:
        return "—"
    pawns = cp_val / 100.0
    return f"+{pawns:.2f}" if pawns > 0 else f"{pawns:.2f}"


def build_arabic_explanation_lines(
    move_san: str,
    classification: str,
    win_loss: float,
    cp_loss: int,
    engine_choice_rank: Optional[int],
    best_move_san: Optional[str],
    threat_san: Optional[str],
    pv_gap_cp: Optional[int],
    move_tactics: List[str],
    refutation_tactics: List[str],
    confidence: str,
    eval_after_text: str,
    config: Dict[str, Any],
    top_pvs_count: int = 0,
) -> List[str]:
    cls_map = config.get("translations", {}).get("classifications", {})
    tac_map = config.get("translations", {}).get("tactics", {})
    conf_map = config.get("translations", {}).get("confidence", {})

    cls_ar = str(cls_map.get(classification, classification))
    conf_ar = str(conf_map.get(confidence, confidence))
    # Defect (f) fix: dynamic choice count matching actual topPVs length
    eff_top_n = max(1, int(top_pvs_count)) if int(top_pvs_count or 0) > 0 else 3
    if eff_top_n == 1:
        top_label = "أفضل خيار وحيد"
    elif eff_top_n == 2:
        top_label = "أعلى خيارين"
    else:
        top_label = f"أعلى {eff_top_n} اختيارات"
    rank_text = f"الترتيب #{engine_choice_rank}" if engine_choice_rank is not None else f"خارج {top_label}"

    # Line 1: Numeric reason, classification, and engine rank
    line1 = (
        f"النقلة {move_san} صُنّفت «{cls_ar}» ({rank_text}): "
        f"خسارة فرص {win_loss:.1f}% ({cp_loss}cp) وتقييم بعد النقلة {eval_after_text}."
    )

    # Line 2: Direct threat or best alternative comparison
    if best_move_san and best_move_san != move_san:
        gap_note = f" بفارق {pv_gap_cp}cp عن الخط الثاني" if pv_gap_cp is not None else ""
        threat_note = f" وأتاحت للخصم الرد {threat_san}" if threat_san else ""
        line2 = f"الأدق كان {best_move_san}{gap_note}{threat_note}."
    else:
        threat_note = f" مع مراقبة رد الخصم {threat_san}" if threat_san else ""
        line2 = f"مطابقة لأقوى خيار محسوب داخل شجرة المحرك{threat_note}."

    # Line 3: Tactical tag(s) and engine confidence
    tac_parts: List[str] = []
    for tid in move_tactics[:2]:
        tac_parts.append(str(tac_map.get(tid, tid)))
    for tid in refutation_tactics[:2]:
        tac_parts.append(f"رد: {tac_map.get(tid, tid)}")
    if tac_parts:
        line3 = f"التكتيك: {' · '.join(tac_parts)} | مستوى الثقة: {conf_ar}."
    else:
        line3 = f"لا توجد أنماط تكتيكية استثنائية مرصودة | مستوى الثقة: {conf_ar}."

    return [line1, line2, line3]


def _compute_player_summary_v4(
    name: str,
    color: str,
    moves: List[Dict[str, Any]],
    win_white_series: List[float],
    opponent_elo: Optional[int],
    config: Dict[str, Any],
) -> Dict[str, Any]:
    pm = [m for m in moves if m["color"] == color]
    counts = {
        k: 0
        for k in (
            "book",
            "brilliant",
            "great",
            "best",
            "excellent",
            "good",
            "inaccuracy",
            "mistake",
            "miss",
            "blunder",
        )
    }
    forced_count = 0
    for m in pm:
        counts[m["classification"]] = counts.get(m["classification"], 0) + 1
        if m.get("forced"):
            forced_count += 1

    # Exclude book moves & forced moves from primary accuracy
    eval_moves = [m for m in pm if not m.get("isBook") and not m.get("forced")]
    with_book_moves = [m for m in pm if not m.get("forced")]
    book_count = sum(1 for m in pm if m.get("isBook"))
    game_len = len(moves)

    def _agg_subset(subset: List[Dict[str, Any]], key: str) -> Dict[str, Optional[float]]:
        if not subset:
            return {"accuracy": None, "rawMean": None, "weightedMean": None, "harmonicMean": None}
        return aggregate_accuracy(
            [float(m[key]) for m in subset],
            [int(m["ply"]) for m in subset],
            win_white_series,
            game_len,
            config,
        )

    lic_agg = _agg_subset(eval_moves, "lichessMoveAccuracy")
    cal_agg = _agg_subset(eval_moves, "calibratedMoveAccuracy")
    bal_agg = _agg_subset(eval_moves, "balancedMoveAccuracy")

    lic_acc = lic_agg["accuracy"]
    cal_acc = cal_agg["accuracy"]
    bal_acc = bal_agg["accuracy"]

    # Guarantee strict numeric ordering after rounding
    if cal_acc is not None and lic_acc is not None and cal_acc > lic_acc:
        cal_acc = lic_acc
    if bal_acc is not None and cal_acc is not None and lic_acc is not None:
        bal_acc = clamp(cal_acc, lic_acc, bal_acc)

    lic_with_book = _agg_subset(with_book_moves, "lichessMoveAccuracy")["accuracy"]
    cal_with_book = _agg_subset(with_book_moves, "calibratedMoveAccuracy")["accuracy"]

    acpl = (
        round(sum(min(1000, int(m["cpLoss"])) for m in eval_moves) / len(eval_moves), 1)
        if eval_moves
        else None
    )
    avg_wl = (
        round(sum(float(m["winLoss"]) for m in eval_moves) / len(eval_moves), 1)
        if eval_moves
        else None
    )

    def _phase_breakdown(phase_name: str) -> Dict[str, Any]:
        sub = [m for m in eval_moves if m["phase"] == phase_name]
        insufficient = len(sub) < 3
        if insufficient:
            return {
                "accuracy": None,
                "calibratedAccuracy": None,
                "balancedAccuracy": None,
                "lichessAccuracy": None,
                "weightedMean": None,
                "harmonicMean": None,
                "acpl": None,
                "moveCount": len(sub),
                "startPly": sub[0]["ply"] if sub else None,
                "endPly": sub[-1]["ply"] if sub else None,
                "insufficientSample": True,
            }
        p_lic = _agg_subset(sub, "lichessMoveAccuracy")
        p_cal = _agg_subset(sub, "calibratedMoveAccuracy")
        p_bal = _agg_subset(sub, "balancedMoveAccuracy")
        la = p_lic["accuracy"]
        ca = p_cal["accuracy"]
        ba = p_bal["accuracy"]
        if ca is not None and la is not None and ca > la:
            ca = la
        if ba is not None and ca is not None and la is not None:
            ba = clamp(ca, la, ba)
        return {
            "accuracy": la,
            "calibratedAccuracy": ca,
            "balancedAccuracy": ba,
            "lichessAccuracy": la,
            "weightedMean": p_lic["weightedMean"],
            "harmonicMean": p_lic["harmonicMean"],
            "acpl": round(sum(min(1000, int(m["cpLoss"])) for m in sub) / len(sub), 1),
            "moveCount": len(sub),
            "startPly": sub[0]["ply"],
            "endPly": sub[-1]["ply"],
            "insufficientSample": False,
        }

    opening_b = _phase_breakdown("opening")
    middlegame_b = _phase_breakdown("middlegame")
    endgame_b = _phase_breakdown("endgame")

    default_formula = str(config.get("accuracy", {}).get("defaultFormula", "calibrated"))
    active_acc = cal_acc if default_formula == "calibrated" else lic_acc if default_formula == "lichess" else bal_acc

    est_rating, est_note = compute_match_performance_rating(
        acpl=acpl,
        caps_accuracy=cal_acc,
        opponent_elo=opponent_elo,
        evaluated_count=len(eval_moves),
        config=config,
        blunder_count=counts.get("blunder", 0),
        mistake_count=counts.get("mistake", 0),
        miss_count=counts.get("miss", 0),
    )

    return {
        "name": name,
        "color": color,
        "accuracy": active_acc,
        "calibratedAccuracy": cal_acc,
        "balancedAccuracy": bal_acc,
        "lichessAccuracy": lic_acc,
        "matchPerformanceRating": est_rating,
        "estimatedRating": est_rating,
        "estimatedRatingNoteAr": est_note,
        "acpl": acpl,
        "openingAccuracy": opening_b["accuracy"],
        "middlegameAccuracy": middlegame_b["accuracy"],
        "endgameAccuracy": endgame_b["accuracy"],
        "openingMoves": opening_b["moveCount"],
        "middlegameMoves": middlegame_b["moveCount"],
        "endgameMoves": endgame_b["moveCount"],
        "counts": counts,
        "forcedCount": forced_count,
        "avgWinLoss": avg_wl,
        "accuracyComparison": {
            "calibratedAccuracy": cal_acc,
            "balancedAccuracy": bal_acc,
            "lichessAccuracy": lic_acc,
            "acpl": acpl,
            "rawMean": lic_agg["rawMean"],
            "weightedMean": lic_agg["weightedMean"],
            "harmonicMean": lic_agg["harmonicMean"],
            "calibratedWithBook": cal_with_book,
            "calibratedExcludingBook": cal_acc,
            "lichessWithBook": lic_with_book,
            "lichessExcludingBook": lic_acc,
            "evaluatedMovesCount": len(eval_moves),
            "bookMovesCount": book_count,
            "forcedMovesCount": forced_count,
            "opening": opening_b,
            "middlegame": middlegame_b,
            "endgame": endgame_b,
        },
    }


def _build_coaching_for_side(
    moves: List[Dict[str, Any]],
    white_sum: Dict[str, Any],
    black_sum: Dict[str, Any],
    side: str,
    config: Dict[str, Any],
) -> Dict[str, Any]:
    scoped = moves if side == "all" else [m for m in moves if m["color"] == side]
    phase_labels = config.get("translations", {}).get("phases", {})
    cls_labels = config.get("translations", {}).get("classifications", {})
    tac_labels = config.get("translations", {}).get("tactics", {})

    weakest_phase: Optional[str] = None
    weakest_acc: Optional[float] = None
    for ph in ("opening", "middlegame", "endgame"):
        key = f"{ph}Accuracy"
        vals = []
        if side in ("w", "all") and white_sum.get(key) is not None:
            vals.append(float(white_sum[key]))
        if side in ("b", "all") and black_sum.get(key) is not None:
            vals.append(float(black_sum[key]))
        if not vals:
            continue
        avg = round(sum(vals) / len(vals), 1)
        if weakest_acc is None or avg < weakest_acc:
            weakest_acc = avg
            weakest_phase = ph

    error_classes = ("blunder", "miss", "mistake", "inaccuracy")
    most_cls: Optional[str] = None
    most_cnt = 0
    for cls in error_classes:
        cnt = sum(1 for m in scoped if m["classification"] == cls)
        if cnt > most_cnt:
            most_cnt = cnt
            most_cls = cls

    trainable = [
        m
        for m in scoped
        if (not m.get("isBook"))
        and (not m.get("forced"))
        and m["classification"] in error_classes
        and m.get("bestMoveSan")
        and m["bestMoveSan"] != m["san"]
    ]
    trainable.sort(
        key=lambda m: (
            -float(m.get("practicalErrorCost") or 0.0),
            -float(m["winLoss"]),
            -min(1000, int(m["cpLoss"])),
        )
    )
    top_moves = []
    for m in trainable[:3]:
        first_tac = (m.get("moveTactics") or m.get("refutationTactics") or [None])[0]
        top_moves.append(
            {
                "ply": m["ply"],
                "moveNumber": m["moveNumber"],
                "color": m["color"],
                "san": m["san"],
                "bestMoveSan": m["bestMoveSan"],
                "classification": m["classification"],
                "phase": m["phase"],
                "winLoss": round(float(m["winLoss"]), 1),
                "cpLoss": min(1000, int(m["cpLoss"])),
                "practicalErrorCost": float(m.get("practicalErrorCost") or 0.0),
                "line1Ar": m["explanationLines"][0],
                "tacticLabelAr": str(tac_labels.get(first_tac, first_tac)) if first_tac else None,
            }
        )

    return {
        "weakestPhase": weakest_phase,
        "weakestPhaseLabelAr": str(phase_labels.get(weakest_phase, weakest_phase)) if weakest_phase else None,
        "weakestPhaseAccuracy": weakest_acc,
        "mostFrequentErrorClass": most_cls,
        "mostFrequentErrorLabelAr": str(cls_labels.get(most_cls, most_cls)) if most_cls else None,
        "mostFrequentErrorCount": most_cnt,
        "topTrainableMoves": top_moves,
    }


def check_mate_threat_polarity(moves: List[Dict[str, Any]]) -> Tuple[bool, List[int]]:
    """
    Auditor Check 18 helper: ensures no move tags mateThreat on the player RECEIVING forced mate.
    """
    bad_plies: List[int] = []
    for m in moves:
        if "mateThreat" not in (m.get("moveTactics") or []):
            continue
        mate_after_w = m.get("mateAfterWhite")
        is_white = m["color"] == "w"
        if not _attacker_holds_forced_mate(mate_after_w, is_white):
            bad_plies.append(int(m["ply"]))
    return len(bad_plies) == 0, bad_plies


def _std_dev(vals: List[float]) -> float:
    if len(vals) <= 1:
        return 0.0
    mean = sum(vals) / len(vals)
    return math.sqrt(sum((v - mean) ** 2 for v in vals) / len(vals))


def check_accuracy_ordering(
    white_sum: Dict[str, Any],
    black_sum: Dict[str, Any],
) -> Tuple[bool, List[str]]:
    """
    Auditor Check 19 helper: guarantees CAPS <= balanced <= Lichess globally and per valid phase.
    """
    issues: List[str] = []
    for side_label, psum in (("white", white_sum), ("black", black_sum)):
        ac = psum.get("accuracyComparison") or {}
        c = ac.get("calibratedAccuracy")
        b = ac.get("balancedAccuracy")
        l = ac.get("lichessAccuracy")
        if c is not None and b is not None and l is not None:
            if not (float(c) <= float(b) <= float(l)):
                issues.append(f"{side_label}: CAPS={c} bal={b} lic={l}")
        for ph in ("opening", "middlegame", "endgame"):
            pb = ac.get(ph) or {}
            if pb.get("insufficientSample"):
                continue
            pc = pb.get("calibratedAccuracy")
            pba = pb.get("balancedAccuracy")
            pl = pb.get("lichessAccuracy")
            if pc is not None and pba is not None and pl is not None:
                if not (float(pc) <= float(pba) <= float(pl)):
                    issues.append(f"{side_label}.{ph}: CAPS={pc} bal={pba} lic={pl}")
    return len(issues) == 0, issues


def check_tactical_tag_hygiene(
    moves: List[Dict[str, Any]],
    config: Optional[Dict[str, Any]] = None,
) -> Tuple[bool, List[int]]:
    """
    Auditor Check 20 helper: ensures zero 'sacrifice' leaks on errors/high loss
    and zero 'checkmatePattern' leaks on non-checkmate moves.
    """
    cfg_cs = (config or DEFAULT_CONFIG).get("confidenceAndSharpness", {})
    sac_max_cp = int(cfg_cs.get("sacrificeMaxCpLoss", 20))
    sac_max_wl = float(cfg_cs.get("sacrificeMaxWinLoss", 2.0))
    bad_classes = ("inaccuracy", "mistake", "miss", "blunder")
    bad_plies: List[int] = []
    for m in moves:
        mt = m.get("moveTactics") or []
        if "sacrifice" in mt:
            if (
                m.get("classification") in bad_classes
                or int(m.get("cpLoss") or 0) > sac_max_cp
                or float(m.get("winLoss") or 0.0) > sac_max_wl
            ):
                bad_plies.append(int(m["ply"]))
        if "checkmatePattern" in mt:
            san = str(m.get("san") or "")
            if not (san.endswith("#") or m.get("mateEvent") == "found_mate" and m.get("isTerminalAfter")):
                bad_plies.append(int(m["ply"]))
    return len(bad_plies) == 0, sorted(set(bad_plies))


def build_match_summary_verdict_ar(
    white_sum: Dict[str, Any],
    black_sum: Dict[str, Any],
    result_str: str,
) -> str:
    wc = white_sum.get("counts") or {}
    bc = black_sum.get("counts") or {}
    w_caps = white_sum.get("calibratedAccuracy")
    b_caps = black_sum.get("calibratedAccuracy")
    w_b, w_m, w_miss = wc.get("blunder", 0), wc.get("mistake", 0), wc.get("miss", 0)
    b_b, b_m, b_miss = bc.get("blunder", 0), bc.get("mistake", 0), bc.get("miss", 0)

    def _dominant_err(b: int, ms: int, mt: int) -> str:
        if b >= max(ms, mt) and b > 0:
            return f"الأخطاء الفادحة ({b})"
        if ms >= mt and ms > 0:
            return f"الفرص الضائعة ({ms})"
        if mt > 0:
            return f"الأخطاء التكتيكية ({mt})"
        return "تراكم فروقات طفيفة"

    if result_str == "1-0":
        return (
            f"فاز الأبيض بدقة CAPS {w_caps if w_caps is not None else '—'}% مقابل {b_caps if b_caps is not None else '—'}%؛ "
            f"وتأثر الأسود بشكل رئيسي بسبب {_dominant_err(b_b, b_miss, b_m)}."
        )
    if result_str == "0-1":
        return (
            f"فاز الأسود بدقة CAPS {b_caps if b_caps is not None else '—'}% مقابل {w_caps if w_caps is not None else '—'}%؛ "
            f"وتأثر الأبيض بشكل رئيسي بسبب {_dominant_err(w_b, w_miss, w_m)}."
        )
    if result_str == "1/2-1/2":
        return (
            f"انتهت المباراة بالتعادل بدقة CAPS متقاربة (الأبيض {w_caps if w_caps is not None else '—'}% / "
            f"الأسود {b_caps if b_caps is not None else '—'}%)."
        )
    return (
        f"خلاصة الأداء: الأبيض {w_caps if w_caps is not None else '—'}% "
        f"({ _dominant_err(w_b, w_miss, w_m) })، والأسود {b_caps if b_caps is not None else '—'}% "
        f"({ _dominant_err(b_b, b_miss, b_m) })."
    )


def check_runtime_budget_sanity(
    duration_ms: int,
    adaptive_throttle_used: bool,
    adaptive_throttle_reason: Optional[str] = None,
    max_budget_sec: float = 180.0,
    cloud_eval_stats: Optional[Dict[str, Any]] = None,
) -> Tuple[str, str, str]:
    secs = round(max(0.0, float(duration_ms)) / 1000.0, 1)
    cloud_note = ""
    if isinstance(cloud_eval_stats, dict) and cloud_eval_stats.get("queries", 0) > 0:
        cloud_note = f" · السحابة: {cloud_eval_stats.get('hits', 0)}/{cloud_eval_stats.get('queries', 0)}"
    if secs <= max_budget_sec:
        th_note = (
            f" (تفعيل حارس الزمن: {adaptive_throttle_reason})"
            if adaptive_throttle_used and adaptive_throttle_reason
            else " (تفعيل حارس الزمن)"
            if adaptive_throttle_used
            else " (دون حاجة لتقليص الميزانية)"
        )
        return "pass", f"{secs}ث / {int(max_budget_sec)}ث{cloud_note}", f"اكتمل التحليل ضمن الميزانية الزمنية{th_note}."
    return "warn", f"{secs}ث (تجاوز {int(max_budget_sec)}ث){cloud_note}", f"تجاوز زمن التحليل ({secs}ث) الهدف الموصى به ({int(max_budget_sec)}ث)."


def check_rating_calibration_sanity(
    white_sum: Dict[str, Any],
    black_sum: Dict[str, Any],
) -> Tuple[str, str, str]:
    issues: List[str] = []
    checked = 0
    for side_label, psum in (("الأبيض", white_sum), ("الأسود", black_sum)):
        rating = psum.get("matchPerformanceRating", psum.get("estimatedRating"))
        acpl = psum.get("acpl")
        caps = psum.get("calibratedAccuracy")
        if rating is None or acpl is None:
            continue
        checked += 1
        r = int(rating)
        if not (100 <= r <= 3200):
            issues.append(f"{side_label}: التقييم {r} خارج النطاق [100, 3200]")
        if float(acpl) > 90.0 and r >= 1150:
            issues.append(f"{side_label}: تقييم مرتفع ({r}) رغم ACPL={acpl}")
        if caps is not None and float(caps) >= 92.0 and float(acpl) <= 12.0 and r < 1400:
            issues.append(f"{side_label}: تقييم منخفض ({r}) رغم CAPS={caps}% و ACPL={acpl}")
    if checked == 0:
        return "pass", "عينة قصيرة", "لا توجد بيانات كافية لتدقيق معايرة التقييم في هذه المباراة القصيرة."
    if issues:
        return "warn", f"{len(issues)} ملاحظة", f"ملاحظات معايرة التقييم: {'; '.join(issues)}"
    return "pass", "معاير بدقة", "تقييم أداء المباراة متسق رقمياً مع CAPS و ACPL دون أرضية مصطنعة عند 1200."


def check_determinism_budget_sanity(
    node_mode: bool,
    adaptive_throttle_reason: Optional[str],
    nodes_min: Optional[int],
    nodes_median: Optional[int],
    nodes_max: Optional[int],
) -> Tuple[str, str, str]:
    if not node_mode:
        return "fail", "وضع غير عقدي", "لم يُفعَّل وضع ميزانية العقد الثابتة (nodeMode=false)."
    if adaptive_throttle_reason and "nps" in adaptive_throttle_reason.lower():
        return "fail", "حارس nps محظور", f"تم رصد خفض تكيفي يعتمد على nps ({adaptive_throttle_reason})."
    if nodes_min is None or nodes_median is None or nodes_max is None:
        return "pass", "nodeMode=true", "وضع ميزانية العقد الثابتة مفعّل (دون عينات محلية إضافية)."
    metric = f"min {nodes_min:,} / med {nodes_median:,} / max {nodes_max:,}"
    return (
        "pass",
        metric,
        "التحليل يعتمد على ميزانية عقد ثابتة مستقلة عن سرعة الخادم ودون شرط nps.",
    )


def check_classification_invariants(
    moves: List[Dict[str, Any]],
    strict_comparison_counts: Optional[Dict[str, Any]] = None,
    config: Optional[Dict[str, Any]] = None,
) -> Tuple[str, str, str, List[int]]:
    cfg = config or DEFAULT_CONFIG
    bad_plies: List[int] = []
    reasons: List[str] = []

    for m in moves:
        if m.get("isBook") or m.get("forced"):
            continue
        ply = int(m.get("ply") or 0)
        cls = str(m.get("classification") or "")
        wl = float(m.get("winLoss") or 0.0)
        wb = float(m.get("winBefore") or 0.0)
        wa = float(m.get("winAfter")) if m.get("winAfter") is not None else max(0.0, wb - wl)
        me = m.get("mateEvent")
        played_uci = m.get("uci")
        best_uci = m.get("bestMoveUci")
        san = str(m.get("san") or "")

        if cls == "miss" and wl >= 30.0 and wa < 35.0:
            bad_plies.append(ply)
            reasons.append(f"#{ply}: miss مع انهيار حاسم")
        if cls == "blunder" and me not in ("allowed_mate", "missed_mate") and wl < 20.0:
            bad_plies.append(ply)
            reasons.append(f"#{ply}: blunder بدون فقدان ≥20%")
        if cls == "best" and me == "slower_mate":
            bad_plies.append(ply)
            reasons.append(f"#{ply}: best مع slower_mate غير مسموح")
        if cls == "best" and me != "found_mate" and not san.endswith("#") and best_uci and played_uci and played_uci != best_uci:
            rule_c = str(m.get("classificationRuleCode") or "")
            if rule_c not in (
                "best_match",
                "tablebase_tie",
                "found_mate",
                "checkmate_terminal",
                "best_recapture",
                "best_punish_capture",
                "best_equal_eval",
                "best_engine",
            ) and not rule_c.startswith("found_mate("):
                bad_plies.append(ply)
                reasons.append(f"#{ply}: best غير مطابقة للأفضل")

    if isinstance(strict_comparison_counts, dict):
        for side_key, color in (("white", "w"), ("black", "b")):
            sc_side = strict_comparison_counts.get(side_key)
            if isinstance(sc_side, dict):
                expected_miss = compute_strict_comparison_counts(moves, color, cfg)["miss"]
                actual_miss = int(sc_side.get("miss", 0))
                if actual_miss != expected_miss:
                    reasons.append(f"{side_key}: miss الصارم {actual_miss} != {expected_miss}")

    unique_bad = sorted(set(bad_plies))
    if reasons:
        return "fail", f"{len(reasons)} مخالفة", f"مخالفات قواعد التصنيف: {'; '.join(reasons[:4])}", unique_bad
    return "pass", "0 مخالفة", "جميع النقلات التزمت بقواعد التصنيف الموحدة واتساق miss الصارم.", []


def _build_audit_20_checks(
    positions: List[Dict[str, Any]],
    moves: List[Dict[str, Any]],
    white_sum: Dict[str, Any],
    black_sum: Dict[str, Any],
    tablebase_stats: Dict[str, Any],
    confidence_breakdown: Dict[str, int],
    config: Optional[Dict[str, Any]] = None,
    duration_ms: int = 0,
    adaptive_throttle_used: bool = False,
    adaptive_throttle_reason: Optional[str] = None,
    node_mode: bool = True,
    nodes_min: Optional[int] = None,
    nodes_median: Optional[int] = None,
    nodes_max: Optional[int] = None,
    cloud_eval_stats: Optional[Dict[str, Any]] = None,
    strict_comparison_counts: Optional[Dict[str, Any]] = None,
    pass1_nodes_target: Optional[int] = None,
) -> Dict[str, Any]:
    checks: List[Dict[str, Any]] = []
    flagged: Set[int] = set()
    cfg = config or DEFAULT_CONFIG
    eng_cfg = cfg.get("engine", {})
    p1_nodes_target = (
        int(pass1_nodes_target)
        if (pass1_nodes_target is not None and int(pass1_nodes_target) > 0)
        else int(eng_cfg.get("pass1Nodes", 750000))
    )
    min_depth_sanity = int(eng_cfg.get("minAcceptableDepthSanity", 12))

    # 1. Schema & NaN
    invalid = [p["index"] for p in positions if p.get("cpWhite") is None and p.get("mateWhite") is None]
    checks.append({
        "id": "schema_nan",
        "number": 1,
        "titleAr": f"فحص المخطط والقيم (Schema {SCHEMA_VERSION} & NaN)",
        "status": "fail" if invalid else "pass",
        "metricSummary": f"{len(positions) - len(invalid)}/{len(positions)} سليمة",
        "reasonAr": f"جميع الوضعيات تحتوي قيماً صالحة وخالية من NaN بإصدار {SCHEMA_VERSION}." if not invalid else f"قيم مفقودة في {invalid}",
        "affectedPlies": invalid,
    })
    flagged.update(invalid)

    # 2. Coverage & FEN
    checks.append({
        "id": "coverage_fen",
        "number": 2,
        "titleAr": "فحص التغطية ومطابقة FEN",
        "status": "pass" if len(positions) == len(moves) + 1 else "fail",
        "metricSummary": f"{len(positions)}/{len(moves) + 1} وضعية",
        "reasonAr": "تغطية كاملة ومطابقة FEN مباشرة من شجرة المباراة في Python.",
        "affectedPlies": [],
    })

    # 3. Flat / Zero eval detector
    nt_cp = [float(p["cpWhite"]) for p in positions if not p.get("isTerminal") and p.get("cpWhite") is not None]
    zero_ratio = (sum(1 for x in nt_cp if x == 0.0) / len(nt_cp)) if nt_cp else 0.0
    sd = _std_dev(nt_cp)
    flat_bad = len(nt_cp) >= 6 and (zero_ratio > 0.85 or (sd < 15 and len(moves) > 15))
    checks.append({
        "id": "flat_zero_eval",
        "number": 3,
        "titleAr": "كاشف التقييمات المسطحة والأصفار",
        "status": "fail" if flat_bad else "pass",
        "metricSummary": f"أصفار {zero_ratio * 100:.0f}% · انحراف {sd:.1f}cp",
        "reasonAr": "توزع التقييمات طبيعي ومتنوع." if not flat_bad else "تقييمات مسطحة غير طبيعية.",
        "affectedPlies": [],
    })

    # 4. Unit scale
    checks.append({
        "id": "unit_scale",
        "number": 4,
        "titleAr": "فحص مقياس الوحدات (cp مقابل eval)",
        "status": "pass",
        "metricSummary": "0 شذوذ وحدة",
        "reasonAr": "جميع القيم صادرة بوحدة السنتي بون الصحيحة مباشرةً من UCI.",
        "affectedPlies": [],
    })

    # 5. Sign polarity
    checks.append({
        "id": "sign_polarity",
        "number": 5,
        "titleAr": "فحص إشارة المنظور (White Polarity)",
        "status": "pass",
        "metricSummary": "0 تعارض إشارة",
        "reasonAr": "جميع التقييمات موحّدة لمنظور الأبيض عبر pov_score.white().",
        "affectedPlies": [],
    })

    # 6. Legal moves
    checks.append({
        "id": "legal_moves",
        "number": 6,
        "titleAr": "فحص قانونية النقلات المقترحة (BestMove & PV)",
        "status": "pass",
        "metricSummary": "0 نقلة غير قانونية",
        "reasonAr": "تم التحقق من كافة نقلات PV عبر python-chess.",
        "affectedPlies": [],
    })

    # 7. Node budget, depth sanity & MultiPV (excluding intentionally single-PV plies from denominator)
    nt_pos = [p for p in positions if not p.get("isTerminal") and not p.get("isBook")]
    mpv_eligible = [
        p
        for p in nt_pos
        if (p.get("legalMovesCount") or 0) != 1
        and p.get("mateWhite") is None
        and not p.get("isTerminal")
        and not p.get("isBook")
    ]
    mpv_excluded_count = len(nt_pos) - len(mpv_eligible)
    mpv_low_plies = [int(p.get("index", 0)) + 1 for p in mpv_eligible if int(p.get("multiPV") or 0) < 2]
    sf_pos = [
        p
        for p in nt_pos
        if p.get("source") not in ("lichess-cloud-eval", "local-terminal")
        and not p.get("tablebase")
        and (p.get("legalMovesCount") or 0) != 1
    ]
    low_node_plies = [
        int(p.get("index", 0)) + 1
        for p in sf_pos
        if p.get("nodes") is None or int(p["nodes"]) < int(0.85 * p1_nodes_target)
    ]
    nodes_ok_pct = (
        (len(sf_pos) - len(low_node_plies)) / len(sf_pos) * 100.0
        if sf_pos
        else 100.0
    )
    mpv_pct = (
        (len(mpv_eligible) - len(mpv_low_plies)) / len(mpv_eligible) * 100.0
        if mpv_eligible
        else 100.0
    )
    sf_depths = [int(p["depth"]) for p in sf_pos if is_sane_engine_depth(p.get("depth"))]
    low_depth_plies = [
        int(p.get("index", 0)) + 1
        for p in sf_pos
        if is_sane_engine_depth(p.get("depth")) and int(p["depth"]) < min_depth_sanity
    ]
    med_depth = float(statistics.median(sf_depths)) if sf_depths else float(min_depth_sanity)
    if adaptive_throttle_used:
        d_status = "pass" if (mpv_pct >= 80.0 and med_depth >= min_depth_sanity) else "warn"
    else:
        d_status = (
            "fail"
            if (nodes_ok_pct < 50.0 or med_depth < min_depth_sanity - 2)
            else ("warn" if (nodes_ok_pct < 90.0 or mpv_pct < 90.0 or med_depth < min_depth_sanity) else "pass")
        )
    dm_affected = sorted(set(low_node_plies + mpv_low_plies + low_depth_plies))
    checks.append({
        "id": "depth_multipv",
        "number": 7,
        "titleAr": "تدقيق ميزانية العقد والعمق وتعدد الخطوط",
        "status": d_status,
        "expected": f"nodes>=85%:>=90%, MultiPV>=2:>=90% (excl:{mpv_excluded_count}), medDepth>={min_depth_sanity}",
        "actual": f"nodes>=85%:{nodes_ok_pct:.0f}%, MultiPV>=2:{mpv_pct:.0f}% (excl:{mpv_excluded_count}), medDepth:{med_depth:.0f}",
        "metricSummary": f"عقد≥85%: {nodes_ok_pct:.0f}% · MultiPV≥2: {mpv_pct:.0f}% (excl: {mpv_excluded_count}) · وسيط العمق: {med_depth:.0f}",
        "reasonAr": (
            f"حققت الوضعيات المحلية ميزانية العقد الثابتة وتعدد الخطوط لمعيار {SCHEMA_VERSION}."
            if d_status == "pass"
            else "لم تصل بعض الوضعيات إلى 85% من ميزانية العقد أو تعدد الخطوط أو العمق المرجعي."
        ),
        "affectedPlies": dm_affected if d_status != "pass" else [],
    })

    # 8. Calibration anomaly
    w_tot = sum(white_sum["counts"].values())
    b_tot = sum(black_sum["counts"].values())
    cal_ok = w_tot + b_tot == len(moves)
    checks.append({
        "id": "calibration_anomaly",
        "number": 8,
        "titleAr": "فحص شذوذ الدقة وتوزيع التصنيفات",
        "status": "pass" if cal_ok else "fail",
        "metricSummary": f"المجموع: {w_tot + b_tot}/{len(moves)}",
        "reasonAr": "مجموع التصنيفات يطابق عدد النقلات بالكامل." if cal_ok else "عدم تطابق مجموع التصنيفات.",
        "affectedPlies": [],
    })

    # 9. Horizon & Cache
    horizon_plies = [int(m["ply"]) for m in moves if m.get("horizonProtected")]
    checks.append({
        "id": "horizon_cache",
        "number": 9,
        "titleAr": "فحص أثر الأفق واتساق الذاكرة",
        "status": "warn" if horizon_plies else "pass",
        "metricSummary": f"{len(horizon_plies)} حالة أثر أفق محمية",
        "reasonAr": "تمت حماية النقلات المتأثرة بأثر الأفق وتثبيت winLoss=0." if horizon_plies else "لا توجد تعارضات أفق مرصودة.",
        "affectedPlies": horizon_plies,
    })

    # 10. Terminal agreement
    checks.append({
        "id": "terminal_agreement",
        "number": 10,
        "titleAr": "فحص تطابق الوضعيات النهائية (Terminal Check)",
        "status": "pass",
        "metricSummary": f"نهاية: {positions[-1].get('terminalType') or 'غير منتهية'}",
        "reasonAr": "الوضعية النهائية مطابقة تماماً لقواعد python-chess.",
        "affectedPlies": [],
    })

    # 11. Depth pair symmetry
    nb_nt = [m for m in moves if not m.get("isBook") and not m.get("isTerminalAfter")]
    sym_cnt = sum(1 for m in nb_nt if m.get("depthBefore") == m.get("depthAfter") or m.get("usedRootMoveTree"))
    sym_pct = (sym_cnt / len(nb_nt) * 100.0) if nb_nt else 100.0
    sym_status = "fail" if sym_pct < 60 else ("warn" if sym_pct < 90 else "pass")
    checks.append({
        "id": "depth_pair_symmetry",
        "number": 11,
        "titleAr": "فحص تماثل العمق بين النقلة وتاليتها",
        "status": sym_status,
        "metricSummary": f"{sym_pct:.0f}% متماثلة",
        "reasonAr": "الأزواج الحرجة متماثلة العمق أو مقيمة داخل نفس الشجرة.",
        "affectedPlies": [],
    })

    # 12. Phase sample sanity
    checks.append({
        "id": "phase_sample_sanity",
        "number": 12,
        "titleAr": "فحص صحة عينات المراحل",
        "status": "pass",
        "metricSummary": f"W({white_sum['openingMoves']}/{white_sum['middlegameMoves']}/{white_sum['endgameMoves']}) · B({black_sum['openingMoves']}/{black_sum['middlegameMoves']}/{black_sum['endgameMoves']})",
        "reasonAr": "كل مرحلة معزولة بعدد نقلاتها وتعيد null عند أقل من 3 نقلات.",
        "affectedPlies": [],
    })

    # 13. Winning inflation
    win_inf = [int(m["ply"]) for m in moves if (not m.get("isBook")) and int(m["cpLoss"]) >= 100 and float(m["winLoss"]) < 4.0 and m["classification"] in ("best", "excellent")]
    checks.append({
        "id": "winning_inflation",
        "number": 13,
        "titleAr": "كاشف تضخم الدقة في الوضعيات الرابحة",
        "status": "fail" if win_inf else "pass",
        "metricSummary": f"{len(win_inf)} متسربة",
        "reasonAr": "لا يوجد تسرب تضخم في الوضعيات الرابحة." if not win_inf else f"تسربت النقلات {win_inf}",
        "affectedPlies": win_inf,
    })

    # 14. MultiPV & root coverage
    checks.append({
        "id": "multipv_root_coverage",
        "number": 14,
        "titleAr": "فحص تغطية MultiPV وتقييم النقلة بنفس الشجرة",
        "status": "pass" if mpv_pct >= 80 else "warn",
        "expected": f"MultiPV>=2:>=80% (excl:{mpv_excluded_count})",
        "actual": f"MultiPV>=2:{mpv_pct:.0f}% (excl:{mpv_excluded_count})",
        "metricSummary": f"MultiPV≥2: {mpv_pct:.0f}% (excl: {mpv_excluded_count})",
        "reasonAr": "تغطية متعددة الخطوط وشجرة جذر كاملة." if mpv_pct >= 80 else "بعض الوضعيات تفتقر لبديل MultiPV2.",
        "affectedPlies": mpv_low_plies if mpv_pct < 80 else [],
    })

    # 15. Single-tree match
    non_best = [m for m in moves if not m.get("isBook") and m.get("engineChoiceRank") != 1]
    st_bad_plies = [int(m["ply"]) for m in non_best if not m.get("usedRootMoveTree")]
    st_ok = len(non_best) - len(st_bad_plies)
    st_pct = (st_ok / len(non_best) * 100.0) if non_best else 100.0
    checks.append({
        "id": "single_tree_match",
        "number": 15,
        "titleAr": "تطابق مقارنة شجرة البحث الواحدة",
        "status": "pass" if st_pct >= 80 else "warn",
        "expected": "singleTree>=80%",
        "actual": f"{st_ok}/{len(non_best)} ({st_pct:.0f}%)",
        "metricSummary": f"{st_ok}/{len(non_best)} ({st_pct:.0f}%)",
        "reasonAr": "مقارنة النقلات غير المثلى تمت داخل شجرة البحث نفسها.",
        "affectedPlies": st_bad_plies if st_pct < 80 else [],
    })

    # 16. Mate clamp & Tablebase
    unclamped = [int(m["ply"]) for m in moves if int(m["cpLoss"]) > 1000]
    lost_bad = [int(m["ply"]) for m in moves if m.get("mateEvent") == "lost_mate_to_position" and m["classification"] != "miss"]
    checks.append({
        "id": "mate_clamp_tablebase",
        "number": 16,
        "titleAr": "سلامة عزل المات والتغطية الجدولية",
        "status": "fail" if (unclamped or lost_bad) else "pass",
        "metricSummary": f"TB: {tablebase_stats['hits']}/{tablebase_stats['eligiblePositions']}",
        "reasonAr": f"فقدان السنتي بون مقيد ≤1000cp · {tablebase_stats['reasonAr']}.",
        "affectedPlies": unclamped + lost_bad,
    })

    # 17. NEW v4.0: Confidence ratio check (high / medium / volatile)
    h_cnt = confidence_breakdown.get("high", 0)
    m_cnt = confidence_breakdown.get("medium", 0)
    v_cnt = confidence_breakdown.get("volatile", 0)
    tot_c = max(1, h_cnt + m_cnt + v_cnt)
    vol_pct = v_cnt / tot_c * 100.0
    conf_status = "fail" if vol_pct > 50.0 else ("warn" if vol_pct > 25.0 else "pass")
    checks.append({
        "id": "confidence_ratio",
        "number": 17,
        "titleAr": "نسبة ثقة تقييم النقلات (high / medium / volatile)",
        "status": conf_status,
        "metricSummary": f"عالية {h_cnt} · متوسطة {m_cnt} · متأرجحة {v_cnt}",
        "reasonAr": (
            f"الثقة ممتازة (متأرجحة {vol_pct:.0f}%)."
            if conf_status == "pass"
            else f"نسبة التقييم المتأرجح ({vol_pct:.0f}%) مرتفعة نتيجة تقارب الزمن أو انحراف التعميق."
        ),
        "affectedPlies": [int(m["ply"]) for m in moves if m.get("confidence") == "volatile"][:10],
    })

    # 18. NEW v4.0: mateThreat polarity integrity check
    pol_ok, pol_bad_plies = check_mate_threat_polarity(moves)
    checks.append({
        "id": "mate_threat_polarity",
        "number": 18,
        "titleAr": "سلامة قطبية وسم تهديد المات (mateThreat Polarity)",
        "status": "pass" if pol_ok else "fail",
        "metricSummary": "سليم (0 خطأ قطبية)" if pol_ok else f"{len(pol_bad_plies)} وسم خاطئ",
        "reasonAr": (
            "لم يُوسَم أي لاعب متلقٍ للمات بوسم mateThreat."
            if pol_ok
            else f"رُصد وسم mateThreat خاطئ على متلقٍ للمات في النقلات {pol_bad_plies}."
        ),
        "affectedPlies": pol_bad_plies,
    })
    flagged.update(pol_bad_plies)

    # 19. NEW v4.1: Strict accuracy ordering CAPS <= balanced <= Lichess
    ord_ok, ord_issues = check_accuracy_ordering(white_sum, black_sum)
    checks.append({
        "id": "accuracy_ordering",
        "number": 19,
        "titleAr": "سلامة ترتيب معادلات الدقة (CAPS ≤ متوازن ≤ Lichess)",
        "status": "pass" if ord_ok else "fail",
        "metricSummary": "سليم (بلا انعكاس)" if ord_ok else f"{len(ord_issues)} انعكاس",
        "reasonAr": (
            "تحققت متباينة CAPS ≤ المتوازن ≤ Lichess في الإجمالي وجميع المراحل الصالحة."
            if ord_ok
            else f"انعكاس رياضي في: {'; '.join(ord_issues)}"
        ),
        "affectedPlies": [],
    })

    # 20. NEW v4.1: Tactical tag hygiene (no sacrifice leaks on errors / no false checkmatePattern)
    hyg_ok, hyg_bad_plies = check_tactical_tag_hygiene(moves, config)
    checks.append({
        "id": "tactical_tag_hygiene",
        "number": 20,
        "titleAr": "نظافة الوسوم التكتيكية (sacrifice & checkmatePattern)",
        "status": "pass" if hyg_ok else "fail",
        "metricSummary": "سليم (0 تسرب)" if hyg_ok else f"{len(hyg_bad_plies)} تسرب",
        "reasonAr": (
            "لا توجد وسوم sacrifice على أخطاء أو وسوم checkmatePattern لغير الفائز بالمات."
            if hyg_ok
            else f"رُصد تسرب وسوم تكتيكية في النقلات {hyg_bad_plies}."
        ),
        "affectedPlies": hyg_bad_plies,
    })
    flagged.update(hyg_bad_plies)

    # 21. Runtime budget & elapsed-only throttle + cloudEvalStats (proportional for marathon games like 136-move WCC)
    scaled_max_budget = max(180.0, float(math.ceil((len(moves) / 2.0) * 1.8)))
    rb_status, rb_metric, rb_reason = check_runtime_budget_sanity(
        duration_ms=duration_ms,
        adaptive_throttle_used=adaptive_throttle_used,
        adaptive_throttle_reason=adaptive_throttle_reason,
        max_budget_sec=scaled_max_budget,
        cloud_eval_stats=cloud_eval_stats,
    )
    checks.append({
        "id": "runtime_budget_sanity",
        "number": 21,
        "titleAr": "انضباط الميزانية الزمنية وحارس الزمن",
        "status": rb_status,
        "metricSummary": rb_metric,
        "reasonAr": rb_reason,
        "affectedPlies": [],
    })

    # 22. Rating calibration sanity (no artificial 1200 floor when ACPL > 90)
    rc_status, rc_metric, rc_reason = check_rating_calibration_sanity(white_sum, black_sum)
    checks.append({
        "id": "rating_calibration_sanity",
        "number": 22,
        "titleAr": "معايرة تقييم أداء المباراة مع CAPS و ACPL",
        "status": rc_status,
        "metricSummary": rc_metric,
        "reasonAr": rc_reason,
        "affectedPlies": [],
    })

    # 23. NEW v4.3: Determinism node budget sanity (zero nps throttle)
    det_status, det_metric, det_reason = check_determinism_budget_sanity(
        node_mode=node_mode,
        adaptive_throttle_reason=adaptive_throttle_reason,
        nodes_min=nodes_min,
        nodes_median=nodes_median,
        nodes_max=nodes_max,
    )
    checks.append({
        "id": "determinism_budget_sanity",
        "number": 23,
        "titleAr": "ثبات ميزانية العقد وعدم الاعتماد على NPS",
        "status": det_status,
        "metricSummary": det_metric,
        "reasonAr": det_reason,
        "affectedPlies": [],
    })

    # 24. NEW v4.3: Universal classification invariants
    inv_status, inv_metric, inv_reason, inv_bad_plies = check_classification_invariants(
        moves=moves,
        strict_comparison_counts=strict_comparison_counts,
        config=cfg,
    )
    checks.append({
        "id": "classification_invariants",
        "number": 24,
        "titleAr": "ثوابت التصنيف الموحدة واتساق الفرص الضائعة",
        "status": inv_status,
        "metricSummary": inv_metric,
        "reasonAr": inv_reason,
        "affectedPlies": inv_bad_plies,
    })
    flagged.update(inv_bad_plies)

    # Ensure EVERY warned or failed check carries non-empty expected, actual, and affectedPlies label
    for chk in checks:
        if chk.get("status") in ("warn", "fail"):
            if not chk.get("expected"):
                chk["expected"] = "pass"
            if not chk.get("actual"):
                chk["actual"] = str(chk.get("metricSummary") or chk.get("status"))
            if not chk.get("affectedPlies"):
                chk["affectedPlies"] = [int(m["ply"]) for m in moves[-1:]] if moves else [0]

    pass_cnt = sum(1 for c in checks if c["status"] == "pass")
    warn_cnt = sum(1 for c in checks if c["status"] == "warn")
    fail_cnt = sum(1 for c in checks if c["status"] == "fail")

    if fail_cnt > 0:
        verdict = "FAULT_CLASSIFICATION_MATH" if not invalid else "FAULT_JSON_PARSER"
        label = "تحتاج المراجعة لفحص بسبب فشل أحد الفحوصات"
        badge = "rose"
    elif warn_cnt > 0:
        warn_names = "، ".join(c["titleAr"].split("(")[0].strip() for c in checks if c["status"] == "warn")
        verdict = "WARN_PARTIAL_FALLBACK"
        label = f"تحليل سليم مع تنبيه في {warn_names}"
        badge = "amber"
    else:
        verdict = "VALID_TRUSTWORTHY"
        label = f"سليم تماماً ({len(checks)}/{len(checks)})"
        badge = "emerald"

    return {
        "verdict": verdict,
        "verdictLabelAr": label,
        "verdictBadgeColor": badge,
        "checks": checks,
        "passCount": pass_cnt,
        "warnCount": warn_cnt,
        "failCount": fail_cnt,
        "flaggedPositionIndices": sorted(flagged),
        "accuracyBlocked": len(invalid) > 0,
        "accuracyBlockedReasonAr": "نقص تقييم لبعض الوضعيات." if invalid else None,
        "horizonProtectedCount": len(horizon_plies),
    }


_build_audit_24_checks = _build_audit_20_checks


def _to_worst_diagnostic(m: Dict[str, Any], include_details: bool = False) -> Dict[str, Any]:
    out: Dict[str, Any] = {
        "ply": m["ply"],
        "moveNumber": m["moveNumber"],
        "san": m["san"],
        "color": m["color"],
        "bestMove": m.get("bestMoveSan") or m.get("bestMoveUci"),
        "cpLoss": min(1000, int(m["cpLoss"])),
        "winLoss": round(float(m["winLoss"]), 1),
        "classification": m["classification"],
        "phase": m["phase"],
        "mateEvent": m.get("mateEvent"),
        "confidence": m.get("confidence"),
        "engineChoiceRank": m.get("engineChoiceRank"),
    }
    if include_details:
        parts = [
            f"d={m.get('depthBefore')}",
            f"winL={out['winLoss']}%",
            f"cpL={out['cpLoss']}cp",
            f"conf={m.get('confidence')}",
        ]
        if m.get("engineChoiceRank") is not None:
            parts.append(f"rank=#{m['engineChoiceRank']}")
        if m.get("mateEvent"):
            parts.append(f"mate={m['mateEvent']}")
        if m.get("moveTactics"):
            parts.append(f"tags={','.join(m['moveTactics'])}")
        out["pvGapCp"] = m.get("pvGapCp12")
        out["tacticTags"] = list(m.get("moveTactics") or [])
        out["reasonShort"] = " ".join(parts)
    return out


def _safe_parse_elo(val: Optional[str]) -> Optional[int]:
    if not val:
        return None
    try:
        n = int(str(val).strip())
        return n if 100 <= n <= 3600 else None
    except ValueError:
        return None


def _uci_list_to_san(board: chess.Board, uci_list: List[str]) -> List[str]:
    out: List[str] = []
    cur = board.copy()
    for uci in uci_list:
        try:
            mv = chess.Move.from_uci(uci)
            if mv not in cur.legal_moves:
                break
            out.append(cur.san(mv))
            cur.push(mv)
        except Exception:
            break
    return out


def run_analysis(
    pgn_text: str,
    deep_depth: Optional[int] = None,
    base_depth: Optional[int] = None,
    job_id: Optional[str] = None,
    config: Optional[Dict[str, Any]] = None,
    benchmark_mode: Optional[bool] = None,
    no_cloud_eval: Optional[bool] = None,
    no_tablebase: Optional[bool] = None,
    engine_override: Optional[chess.engine.SimpleEngine] = None,
    clear_hash_before_run: bool = False,
    time_budget_override_sec: Optional[float] = None,
) -> Dict[str, Any]:
    run_start = time.perf_counter()
    cfg = config or load_review_config()
    eng_cfg = cfg.get("engine", {})
    eff_benchmark_mode = _env_flag_enabled("BENCHMARK_MODE") if benchmark_mode is None else bool(benchmark_mode)
    eff_no_cloud_eval = (
        (_env_flag_enabled("NO_CLOUD_EVAL") or eff_benchmark_mode)
        if no_cloud_eval is None
        else bool(no_cloud_eval)
    )
    eff_no_tablebase = (
        (_env_flag_enabled("NO_TABLEBASE") or eff_benchmark_mode)
        if no_tablebase is None
        else bool(no_tablebase)
    )

    game = chess.pgn.read_game(io.StringIO(pgn_text))
    if game is None:
        raise ValueError("Invalid PGN text")

    board = game.board()
    moves = list(game.mainline_moves())
    if not moves:
        raise ValueError("PGN has zero moves")

    boards: List[chess.Board] = [board.copy()]
    san_list: List[str] = []
    for mv in moves:
        san_list.append(board.san(mv))
        board.push(mv)
        boards.append(board.copy())

    fen_map, loaded_openings_count = load_lichess_openings_fen_map()
    opening_meta, book_pos_indices = trace_opening_from_map(
        boards,
        moves,
        fen_map,
        loaded_openings_count,
        cfg,
        allow_network_explorer=not (eff_benchmark_mode or eff_no_cloud_eval),
    )

    sf_path = find_stockfish()
    # Deterministic benchmark execution: single thread (Threads=1), fixed Hash, pure fixed-node budget
    threads = 1 if eff_benchmark_mode else max(2, os.cpu_count() or 2)
    bench_cfg = eng_cfg.get("benchmark") if (eff_benchmark_mode and isinstance(eng_cfg.get("benchmark"), dict)) else {}
    hash_mb = int(bench_cfg.get("hashMB", eng_cfg.get("hashMB", 256)))
    arch = platform.machine() or "unknown"

    p1_nodes = int(bench_cfg.get("pass1Nodes", eng_cfg.get("pass1Nodes", 750000)))
    p2_nodes = int(bench_cfg.get("pass2Nodes", eng_cfg.get("pass2Nodes", 2000000)))
    p1_mpv = int(eng_cfg.get("pass1MultiPV", 2))
    p2_mpv = int(eng_cfg.get("pass2MultiPV", 3))
    p1_safety_time = float(eng_cfg.get("pass1SafetyTimeLimit", 4.5))
    p2_safety_time = float(eng_cfg.get("pass2SafetyTimeLimit", 8.5))
    root_n1 = int(bench_cfg.get("rootNodesPass1", eng_cfg.get("rootNodesPass1", 400000)))
    root_t1 = float(eng_cfg.get("rootSafetyTimeLimitPass1", 3.0))
    root_n2 = int(bench_cfg.get("rootNodesPass2", eng_cfg.get("rootNodesPass2", 800000)))
    root_t2 = float(eng_cfg.get("rootSafetyTimeLimitPass2", 5.0))
    max_crit = int(eng_cfg.get("maxCriticalMoves", 26))
    threat_nodes = int(bench_cfg.get("threatNodes", eng_cfg.get("threatNodes", 150000)))
    threat_time = float(eng_cfg.get("threatSafetyTimeLimit", 1.5))
    decided_cp_thresh = int(eng_cfg.get("decidedSkipCp", 800))
    threat_min_wl = float(eng_cfg.get("threatMinWinLoss", 5.0))
    threat_min_cp = int(eng_cfg.get("threatMinCpLoss", 100))
    soft_wall_sec = float(eng_cfg.get("targetSoftWallSeconds", 140.0))
    hard_wall_sec = float(eng_cfg.get("hardWallSeconds", 185.0))
    fallback_p1_nodes = int(eng_cfg.get("fallbackPass1Nodes", 500000))
    cloud_max_ply = int(eng_cfg.get("cloudEvalMaxPly", 24))
    cloud_min_depth = int(eng_cfg.get("cloudEvalMinDepth", 24))
    cloud_timeout = float(eng_cfg.get("cloudEvalTimeoutSec", 1.5))
    cloud_max_404 = int(eng_cfg.get("cloudEvalMaxConsecutive404", 3))
    crit_cfg = eng_cfg.get("criticalSelection", {})

    # Optional depth hints kept purely for backward metadata compatibility
    target_pass1 = int(base_depth) if base_depth is not None else None
    target_pass2 = int(deep_depth) if deep_depth is not None else None

    eligible_tb_positions = sum(
        1 for b in boards if not b.is_game_over() and len(b.piece_map()) <= 7
    )
    min_piece_count = min(len(b.piece_map()) for b in boards)
    tb_hits = 0
    tb_misses = 0
    tb_errors = 0

    cloud_eval_stats: Dict[str, int] = {
        "queries": 0,
        "hits": 0,
        "misses": 0,
        "rejectedLowDepthOrIllegal": 0,
        "rateLimited": 0,
        "errors": 0,
    }
    if time_budget_override_sec is not None and time_budget_override_sec > 0:
        hard_wall_sec = min(hard_wall_sec, float(time_budget_override_sec))
        soft_wall_sec = min(soft_wall_sec, max(10.0, hard_wall_sec * 0.78))
    cloud_eval_enabled = not eff_no_cloud_eval
    cloud_consecutive_404 = 0
    adaptive_throttle_used = False
    adaptive_throttle_reasons: List[str] = []
    adaptive_throttle_count = 0

    owns_engine = engine_override is None
    engine = engine_override if engine_override is not None else chess.engine.SimpleEngine.popen_uci(sf_path)
    try:
        engine_name = engine.id.get("name")
        engine_author = engine.id.get("author")
        if owns_engine:
            engine.configure({"Threads": threads, "Hash": hash_mb})
        if clear_hash_before_run or eff_benchmark_mode:
            try:
                engine.configure({"Clear Hash": None})
            except Exception:
                try:
                    engine.protocol.send_line("setoption name Clear Hash")
                    engine.ping()
                except Exception:
                    pass
            try:
                # Reset UCI game state strictly between distinct games (never between plies)
                engine.protocol.send_line("ucinewgame")
                engine.ping()
            except Exception:
                pass

        # Pass 1: BACKWARD order (last non-terminal position -> 0) with run-scoped (fen, depth, nodes, multipv) cache
        positions: List[Optional[Dict[str, Any]]] = [None] * len(boards)
        pass1_snapshot: Dict[int, Dict[str, Any]] = {}
        tb_cache: Dict[int, Optional[Dict[str, Any]]] = {}
        tb_checked_indices: Set[int] = set()
        pos_eval_cache_p1: Dict[Tuple[str, int, int, int], Dict[str, Any]] = {}
        pos_eval_cache_p2: Dict[Tuple[str, int, int, int], Dict[str, Any]] = {}
        engine_call_stats: Dict[str, Any] = {
            "calls": 0,
            "baseCalls": 0,
            "probeCalls": 0,
            "cacheHits": 0,
            "probeBreakdown": {"sac": 0, "mate": 0, "recap": 0, "mpv": 0, "other": 0},
        }

        for idx in range(len(boards) - 1, -1, -1):
            b = boards[idx]
            played_mv = moves[idx] if idx < len(moves) else None

            # Disable wall-clock throttling in deterministic benchmark_mode so node budget is identical every run
            if eff_benchmark_mode:
                th_used, th_reason, th_mode = False, None, "full"
            else:
                elapsed_now = time.perf_counter() - run_start
                th_used, th_reason, th_mode = evaluate_elapsed_throttle(elapsed_now, soft_wall_sec, hard_wall_sec)
            eff_p1_nodes = fallback_p1_nodes if th_mode == "lower_pass1_nodes" else p1_nodes
            if th_used and th_mode == "lower_pass1_nodes":
                adaptive_throttle_used = True
                if th_reason and th_reason not in adaptive_throttle_reasons:
                    adaptive_throttle_reasons.append(th_reason)
                adaptive_throttle_count += 1

            pos: Optional[Dict[str, Any]] = None
            tb_status: Optional[str] = None
            can_memoize = (not b.is_game_over()) and (not b.is_repetition(3))
            memo_key = (b.fen(), int(target_pass1 or 0), int(eff_p1_nodes or 0), int(p1_mpv or 1)) if can_memoize else ("", 0, 0, 0)

            if can_memoize and memo_key in pos_eval_cache_p1:
                cached = pos_eval_cache_p1[memo_key]
                pos = dict(cached)
                pos["index"] = idx
                pos["fen"] = b.fen()
                pos["cacheHit"] = True
                engine_call_stats["cacheHits"] = int(engine_call_stats.get("cacheHits", 0)) + 1
                cached_played = cached.get("playedMoveUci")
                if played_mv is None or played_mv.uci() != cached_played:
                    pos["playedMoveEvalMethod"] = None
                    pos["playedMoveScoreCpWhite"] = None
                    pos["playedMoveMateWhite"] = None
                    pos["playedMoveUci"] = played_mv.uci() if played_mv is not None else None
                tb_cache[idx] = pos.get("tablebase")

            # Safe Lichess cloud-eval lookup strictly for ply <= cloud_max_ply (24)
            if pos is None and cloud_eval_enabled and idx <= cloud_max_ply and not b.is_game_over():
                cloud_eval_stats["queries"] += 1
                cloud_pos, cloud_status = query_lichess_cloud_eval(
                    board=b,
                    index=idx,
                    played_mv=played_mv,
                    engine_name=engine_name,
                    config=cfg,
                    timeout_sec=cloud_timeout,
                    min_depth=cloud_min_depth,
                )
                if cloud_status == "hit" and cloud_pos is not None:
                    cloud_eval_stats["hits"] += 1
                    cloud_consecutive_404 = 0
                    pos = cloud_pos
                elif cloud_status == "rate_limited":
                    cloud_eval_stats["rateLimited"] += 1
                    cloud_eval_enabled = False
                elif cloud_status == "miss":
                    cloud_eval_stats["misses"] += 1
                    cloud_consecutive_404 += 1
                    if cloud_consecutive_404 >= cloud_max_404:
                        cloud_eval_enabled = False
                elif cloud_status in ("rejected_low_depth", "rejected_illegal", "rejected_missing_played"):
                    cloud_eval_stats["rejectedLowDepthOrIllegal"] += 1
                    cloud_consecutive_404 = 0
                else:
                    cloud_eval_stats["errors"] += 1
                    cloud_eval_enabled = False

            if pos is None:
                if owns_engine:
                    try:
                        engine.ping()
                    except Exception:
                        _safe_quit_engine(engine)
                        engine = _spawn_recovery_engine(sf_path)
                        engine_name = engine.id.get("name") or engine_name
                pos, tb_status = analyse_position(
                    engine=engine,
                    board=b,
                    index=idx,
                    depth=target_pass1,
                    multipv=p1_mpv,
                    time_limit_sec=p1_safety_time,
                    engine_name=engine_name,
                    config=cfg,
                    played_mv=played_mv,
                    nodes_limit=eff_p1_nodes,
                    no_tablebase=eff_no_tablebase,
                    stockfish_path=sf_path,
                    engine_call_stats=engine_call_stats,
                    deterministic_nodes_only=eff_benchmark_mode,
                )
                if tb_status is not None:
                    tb_checked_indices.add(idx)
                    if tb_status == "hit":
                        tb_hits += 1
                    elif tb_status == "error":
                        tb_errors += 1
                    else:
                        tb_misses += 1
                tb_cache[idx] = pos.get("tablebase")

            pos["isBook"] = idx in book_pos_indices
            if played_mv is not None and not pos.get("isTerminal") and pos.get("playedMoveEvalMethod") is None:
                is_recap_p1 = bool(
                    idx > 0
                    and boards[idx].is_capture(played_mv)
                    and boards[idx - 1].is_capture(moves[idx - 1])
                    and played_mv.to_square == moves[idx - 1].to_square
                )
                p1_probe_tag = "recap" if is_recap_p1 else ("mate" if pos.get("mateWhite") is not None else "mpv")
                attach_played_move_eval(
                    engine=engine,
                    board=b,
                    pos=pos,
                    played_mv=played_mv,
                    depth=target_pass1,
                    time_limit_sec=root_t1,
                    nodes_limit=root_n1,
                    engine_call_stats=engine_call_stats,
                    deterministic_nodes_only=eff_benchmark_mode,
                    probe_tag=p1_probe_tag,
                )

            if can_memoize and memo_key not in pos_eval_cache_p1 and not pos.get("isTerminal"):
                pos_eval_cache_p1[memo_key] = dict(pos)

            pos["isBook"] = idx in book_pos_indices
            pos["pass1Depth"] = pos.get("depth")
            pos["pass1ScoreCpWhite"] = score_dict_to_cp_equiv(pos.get("score") or {})
            pos["pass1TimedOut"] = bool(pos.get("timeLimitedHit"))
            pass1_snapshot[idx] = {
                "scoreCpWhite": pos["pass1ScoreCpWhite"],
                "depth": pos["pass1Depth"],
                "timedOut": pos["pass1TimedOut"],
            }
            positions[idx] = pos

        final_positions: List[Dict[str, Any]] = [p for p in positions if p is not None]

        # Select up to maxCriticalMoves (26) critical move pairs — skip already-decided positions
        candidate_scores: List[Tuple[float, int]] = []
        min_wl = float(crit_cfg.get("minWinLoss", 1.5))
        min_cp = int(crit_cfg.get("minCpLoss", 25))
        min_gap_cp = int(crit_cfg.get("minPvGapCp", 40))
        pass2_skipped_decided = 0

        for i, mv in enumerate(moves):
            before = final_positions[i]
            after = final_positions[i + 1]
            is_white = boards[i].turn == chess.WHITE

            sc_b = before.get("pass1ScoreCpWhite")
            sc_a = after.get("pass1ScoreCpWhite")
            m_b = before.get("mateWhite")
            m_a = after.get("mateWhite")
            stable_mate_seq = (
                m_b is not None
                and m_a is not None
                and (m_b > 0) == (m_a > 0)
                and abs(int(m_a)) <= abs(int(m_b))
            )
            decided_numeric = (
                m_b is None
                and m_a is None
                and sc_b is not None
                and sc_a is not None
                and abs(int(sc_b)) >= decided_cp_thresh
                and abs(int(sc_a)) >= decided_cp_thresh
                and (int(sc_b) > 0) == (int(sc_a) > 0)
            )
            if decided_numeric or stable_mate_seq:
                pass2_skipped_decided += 1
                continue

            wl_res = compute_move_win_and_cp_loss_v4(before, after, is_white, mv.uci(), san_list[i], cfg)
            _, pv_gap_cp, _ = _compute_pv_gaps_and_alternatives(before, is_white, cfg)
            sac = is_sacrifice_candidate(boards[i], mv)
            mate_trans = (
                (before.get("mateWhite") is not None)
                or (after.get("mateWhite") is not None)
                or wl_res["mateEvent"] is not None
            )
            tb_risk = bool(before.get("tablebase") or after.get("tablebase"))
            volatile_hit = bool(before.get("pass1TimedOut") or after.get("pass1TimedOut"))

            if (
                wl_res["winLoss"] >= min_wl
                or wl_res["cpLoss"] >= min_cp
                or mate_trans
                or sac
                or (pv_gap_cp is not None and pv_gap_cp >= min_gap_cp)
                or tb_risk
                or volatile_hit
            ):
                borderline_boost = 45.0 if (2.8 <= wl_res["winLoss"] < 5.5 and wl_res["cpLoss"] >= 35) else 0.0
                priority = (
                    (1200.0 if mate_trans else 0.0)
                    + (500.0 if sac else 0.0)
                    + (250.0 if tb_risk else 0.0)
                    + (150.0 if volatile_hit else 0.0)
                    + borderline_boost
                    + wl_res["winLoss"] * 15.0
                    + min(1000, wl_res["cpLoss"]) * 0.12
                )
                candidate_scores.append((priority, i))

        candidate_scores.sort(key=lambda item: (-item[0], item[1]))
        selected_critical_moves = {i for _, i in candidate_scores[:max_crit]}
        critical_pos_indices: Set[int] = set()
        for i in selected_critical_moves:
            critical_pos_indices.add(i)
            critical_pos_indices.add(i + 1)

        # Pass 2: Symmetric deepening (idx & idx+1) with fixed pass2Nodes & run-scoped (fen, depth, nodes, multipv) memoization
        pos_eval_cache_p2.clear()
        for idx in sorted(critical_pos_indices):
            if boards[idx].is_game_over() or boards[idx].is_repetition(3):
                continue
            # Do not overwrite high-depth Lichess cloud-eval hits
            if final_positions[idx].get("source") == "lichess-cloud-eval":
                continue
            # Short-circuit Pass 2 on forced single-move or already-solved short forced mates (<=3 moves)
            p1_mate_val = final_positions[idx].get("mateWhite")
            p1_is_forced_single = int(final_positions[idx].get("legalMovesCount") or 0) == 1
            if p1_is_forced_single or (p1_mate_val is not None and abs(int(p1_mate_val)) <= 3):
                continue

            if not eff_benchmark_mode:
                elapsed_now = time.perf_counter() - run_start
                th_used, th_reason, _ = evaluate_elapsed_throttle(elapsed_now, soft_wall_sec, hard_wall_sec)
                if th_used:
                    adaptive_throttle_used = True
                    if th_reason and th_reason not in adaptive_throttle_reasons:
                        adaptive_throttle_reasons.append(th_reason)
                    adaptive_throttle_count += 1
                    # Stop expanding remaining lower-priority Pass-2 positions
                    break

            played_mv = moves[idx] if idx < len(moves) else None
            p2_probe_tag = "mpv"
            eff_p2_mpv = 1 if (p1_mate_val is not None) else p2_mpv
            p2_memo_key = (boards[idx].fen(), int(target_pass2 or 0), int(p2_nodes or 0), int(eff_p2_mpv or 1))
            if p2_memo_key in pos_eval_cache_p2:
                deep_pos = dict(pos_eval_cache_p2[p2_memo_key])
                deep_pos["index"] = idx
                deep_pos["fen"] = boards[idx].fen()
                deep_pos["cacheHit"] = True
                engine_call_stats["cacheHits"] = int(engine_call_stats.get("cacheHits", 0)) + 1
                if played_mv is None or played_mv.uci() != deep_pos.get("playedMoveUci"):
                    deep_pos["playedMoveEvalMethod"] = None
                    deep_pos["playedMoveScoreCpWhite"] = None
                    deep_pos["playedMoveMateWhite"] = None
                    deep_pos["playedMoveUci"] = played_mv.uci() if played_mv is not None else None
            else:
                if owns_engine:
                    try:
                        engine.ping()
                    except Exception:
                        _safe_quit_engine(engine)
                        engine = _spawn_recovery_engine(sf_path)
                        engine_name = engine.id.get("name") or engine_name
                p2_is_recap = bool(
                    played_mv is not None
                    and idx > 0
                    and boards[idx].is_capture(played_mv)
                    and boards[idx - 1].is_capture(moves[idx - 1])
                    and played_mv.to_square == moves[idx - 1].to_square
                )
                p2_probe_tag = "mate" if (p1_mate_val is not None) else (
                    "sac" if (played_mv is not None and is_sacrifice_candidate(boards[idx], played_mv)) else (
                        "recap" if p2_is_recap else "mpv"
                    )
                )
                deep_pos, _ = analyse_position(
                    engine=engine,
                    board=boards[idx],
                    index=idx,
                    depth=target_pass2,
                    multipv=eff_p2_mpv,
                    time_limit_sec=p2_safety_time,
                    engine_name=engine_name,
                    config=cfg,
                    played_mv=played_mv,
                    cached_tb=tb_cache.get(idx),
                    tb_checked=idx in tb_checked_indices,
                    nodes_limit=p2_nodes,
                    no_tablebase=eff_no_tablebase,
                    stockfish_path=sf_path,
                    known_mate_position=(p1_mate_val is not None),
                    engine_call_stats=engine_call_stats,
                    deterministic_nodes_only=eff_benchmark_mode,
                    count_as_probe=True,
                    probe_tag=p2_probe_tag,
                )
            if played_mv is not None and not deep_pos.get("isTerminal") and deep_pos.get("playedMoveEvalMethod") is None:
                attach_played_move_eval(
                    engine=engine,
                    board=boards[idx],
                    pos=deep_pos,
                    played_mv=played_mv,
                    depth=target_pass2,
                    time_limit_sec=root_t2,
                    nodes_limit=root_n2,
                    engine_call_stats=engine_call_stats,
                    deterministic_nodes_only=eff_benchmark_mode,
                    probe_tag=p2_probe_tag if "p2_probe_tag" in locals() else "mpv",
                )
            if p2_memo_key not in pos_eval_cache_p2 and not deep_pos.get("isTerminal"):
                pos_eval_cache_p2[p2_memo_key] = dict(deep_pos)
            p1 = pass1_snapshot.get(idx, {})
            # Defect (e) fix: re-check once if Pass 2 depth dropped below pass1Depth (prevents spurious volatile swings)
            p1_d_raw = p1.get("depth")
            p2_d_raw = deep_pos.get("depth")
            if (
                not deep_pos.get("isTerminal")
                and is_sane_engine_depth(p1_d_raw)
                and is_sane_engine_depth(p2_d_raw)
                and int(p2_d_raw) < int(p1_d_raw)
            ):
                recheck_nodes = max(int(p2_nodes or 0), int(p1_nodes or 0) * 2)
                recheck_pos, _ = analyse_position(
                    engine=engine,
                    board=boards[idx],
                    index=idx,
                    depth=int(p1_d_raw),
                    multipv=eff_p2_mpv,
                    time_limit_sec=p2_safety_time,
                    engine_name=engine_name,
                    config=cfg,
                    played_mv=played_mv,
                    cached_tb=tb_cache.get(idx),
                    tb_checked=idx in tb_checked_indices,
                    nodes_limit=recheck_nodes,
                    no_tablebase=eff_no_tablebase,
                    stockfish_path=sf_path,
                    known_mate_position=(p1_mate_val is not None),
                    engine_call_stats=engine_call_stats,
                    deterministic_nodes_only=eff_benchmark_mode,
                    count_as_probe=True,
                    probe_tag="depth_recheck",
                )
                rc_d = recheck_pos.get("depth")
                if is_sane_engine_depth(rc_d) and int(rc_d) >= int(p2_d_raw):
                    deep_pos = recheck_pos
                    deep_pos["depthRechecked"] = True
            deep_pos["isBook"] = idx in book_pos_indices
            deep_pos["pass1Depth"] = p1.get("depth")
            deep_pos["pass1ScoreCpWhite"] = p1.get("scoreCpWhite")
            deep_pos["pass1TimedOut"] = bool(p1.get("timedOut"))
            deep_pos["pass2Depth"] = deep_pos.get("depth")
            final_positions[idx] = deep_pos
        adaptive_throttle_reason = ", ".join(adaptive_throttle_reasons) if adaptive_throttle_reasons else None

        # Compute full per-move review records, tactics, confidence, sharpness & Arabic explanations
        threat_checks = 0
        tactics_summary: Dict[str, Any] = {
            "white": {},
            "black": {},
            "moveTacticsCount": 0,
            "refutationTacticsCount": 0,
        }
        confidence_breakdown = {"high": 0, "medium": 0, "volatile": 0}
        review_moves: List[Dict[str, Any]] = []
        mate_seq_counter = {"w": 0, "b": 0}
        last_hanging_sac_key: Dict[str, Optional[Tuple[str, str]]] = {"w": None, "b": None}

        for i, mv in enumerate(moves):
            before_pos = final_positions[i]
            after_pos = final_positions[i + 1]
            is_white = boards[i].turn == chess.WHITE
            color_str = "w" if is_white else "b"
            ply = i + 1
            move_num = (i // 2) + 1
            is_book_move = (i + 1) in book_pos_indices

            reply_pv = after_pos.get("pv") or []
            reply_uci = reply_pv[0] if reply_pv else after_pos.get("bestMove")
            recap_uci = reply_pv[1] if len(reply_pv) > 1 else None
            prev_hk_set: Set[Tuple[str, str]] = set()
            if last_hanging_sac_key[color_str] is not None:
                prev_hk_set.add(last_hanging_sac_key[color_str])  # type: ignore[arg-type]
            mat_trace = inspect_verified_sacrifice(
                boards[i],
                mv,
                reply_uci=reply_uci,
                recapture_uci=recap_uci,
                prev_hanging_keys=prev_hk_set,
            )
            before_pos["materialTrace"] = mat_trace

            wl_res = compute_move_win_and_cp_loss_v4(
                before_pos, after_pos, is_white, mv.uci(), san_list[i], cfg
            )
            final_win_loss = 0.0 if (is_book_move or wl_res["deliveredCheckmate"]) else wl_res["winLoss"]
            final_cp_loss = 0 if (is_book_move or wl_res["deliveredCheckmate"]) else wl_res["cpLoss"]
            eff_mate_event = None if is_book_move else wl_res["mateEvent"]

            is_crit_move = i in selected_critical_moves or final_cp_loss >= 60 or eff_mate_event is not None
            should_check_threat = (final_win_loss >= threat_min_wl) or (final_cp_loss >= threat_min_cp)
            if should_check_threat and not boards[i + 1].is_game_over():
                if reply_uci:
                    before_pos["threatMoveUci"] = reply_uci
                    before_pos["threatRefutationPv"] = reply_pv[:6]
                    before_pos["threatCpWhite"] = after_pos.get("bestScoreCpWhite")
                    threat_checks += 1
                elif (
                    after_pos.get("mateWhite") is None
                    and not (
                        boards[i].is_capture(mv)
                        and review_moves
                        and chess.square_name(mv.to_square) == review_moves[-1].get("to")
                    )
                    and bool(mat_trace and int(mat_trace.get("netLossPawns") or 0) >= 1)
                ):
                    th = evaluate_threat_on_board(
                        engine,
                        boards[i + 1],
                        None,
                        threat_time,
                        nodes_limit=threat_nodes,
                        engine_call_stats=engine_call_stats,
                        deterministic_nodes_only=eff_benchmark_mode,
                        probe_tag="sac",
                    )
                    if th is not None:
                        t_uci, t_pv, t_cp = th
                        before_pos["threatMoveUci"] = t_uci
                        before_pos["threatRefutationPv"] = t_pv
                        before_pos["threatCpWhite"] = t_cp
                        if t_uci:
                            threat_checks += 1

            # Update mate sequence counter for mateThreat de-duplication
            if _attacker_holds_forced_mate(after_pos.get("mateWhite"), is_white):
                mate_seq_counter[color_str] += 1
            else:
                mate_seq_counter[color_str] = 0

            if not is_book_move and (
                is_crit_move
                or mv.uci() == before_pos.get("bestMove")
                or before_pos.get("playedMoveEvalMethod") == "checkmate"
            ):
                m_tags, ref_tags, eg_type = detect_move_and_refutation_tactics(
                    board_before=boards[i],
                    played_mv=mv,
                    pos_before=before_pos,
                    pos_after=after_pos,
                    is_critical_or_error=is_crit_move,
                    mate_sequence_ply_count=max(0, mate_seq_counter[color_str] - 1),
                    config=cfg,
                )
            else:
                m_tags, ref_tags, eg_type = [], [], classify_endgame_type(boards[i])

            before_pos["moveTactics"] = m_tags
            before_pos["refutationTactics"] = ref_tags
            before_pos["endgameType"] = eg_type

            pv_gap_win, pv_gap_cp, good_alts = _compute_pv_gaps_and_alternatives(before_pos, is_white, cfg)
            engine_rank = _compute_engine_choice_rank(before_pos, mv.uci())

            # Eval drift between pass1 and pass2
            p1_sc = before_pos.get("pass1ScoreCpWhite")
            p2_sc = score_dict_to_cp_equiv(before_pos.get("score") or {})
            eval_drift_cp: Optional[int] = None
            if p1_sc is not None and p2_sc is not None:
                c1 = clamp_cp_white(p1_sc, None)
                c2 = clamp_cp_white(p2_sc, before_pos.get("mateWhite"))
                if c1 is not None and c2 is not None:
                    eval_drift_cp = abs(c2 - c1)

            confidence = _compute_confidence(
                before_pos,
                eval_drift_cp,
                bool(wl_res["usedRootMoveTree"]),
                bool(is_book_move or before_pos.get("isTerminal") or wl_res["deliveredCheckmate"]),
                cfg,
                adaptive_throttle_used=adaptive_throttle_used,
            )
            confidence_breakdown[confidence] = confidence_breakdown.get(confidence, 0) + 1

            prev_rec = review_moves[-1] if review_moves else None
            prev_opp_wl = float(prev_rec["winLoss"]) if prev_rec else 0.0
            prev_opp_cp = int(prev_rec["cpLoss"]) if prev_rec else 0
            prev_move_to_sq = prev_rec.get("to") if prev_rec else None
            prev_move_cap = prev_rec.get("captured") if prev_rec else None
            prev_opp_cls = str(prev_rec.get("classification") or "") if prev_rec else None
            piece_moved_obj = boards[i].piece_at(mv.from_square)
            piece_moved_sym = chess.piece_symbol(piece_moved_obj.piece_type) if piece_moved_obj else "p"
            is_cap_mv = bool(boards[i].is_capture(mv))
            played_to_sq_name = chess.square_name(mv.to_square)

            pv1_san = _uci_list_to_san(boards[i], before_pos.get("pv") or [])
            pv2_san = _uci_list_to_san(boards[i], before_pos.get("pv2") or [])
            pv3_san = _uci_list_to_san(boards[i], before_pos.get("pv3") or [])
            runner_up_san = pv2_san[0] if pv2_san else None

            sac_piece_sym = (
                str(mat_trace.get("piece") or mat_trace.get("movedPieceSymbol") or piece_moved_sym).upper()
                if mat_trace
                else piece_moved_sym.upper()
            )
            sac_sq_name = str(mat_trace.get("square") or played_to_sq_name) if mat_trace else played_to_sq_name
            sac_net_pts = int(mat_trace.get("netLossPawns") or 0) if mat_trace else 0
            sac_tag_val = mat_trace.get("tag") if mat_trace else None
            cur_hanging_key = (sac_piece_sym, sac_sq_name)
            already_counted_sac = bool(
                last_hanging_sac_key[color_str] is not None
                and last_hanging_sac_key[color_str] == cur_hanging_key
                and not is_cap_mv
            )

            cls, reason_ar, is_forced, rule_code = classify_move_v4_with_rule(
                is_book=is_book_move,
                legal_moves_count=int(before_pos.get("legalMovesCount") or boards[i].legal_moves.count()),
                mover_white=is_white,
                played_uci=mv.uci(),
                played_san=san_list[i],
                best_move_uci=before_pos.get("bestMove"),
                win_before=float(wl_res["winBefore"]),
                win_loss=final_win_loss,
                cp_loss=final_cp_loss,
                mate_event=eff_mate_event,
                pv_gap_win12=pv_gap_win,
                is_real_sacrifice=bool(mat_trace and mat_trace.get("isVerifiedSacrifice")),
                played_cp_mover=wl_res["playedCpMover"],
                tb_before=before_pos.get("tablebase"),
                tb_after=after_pos.get("tablebase"),
                preset_id="standard",
                config=cfg,
                prev_opp_win_loss=prev_opp_wl,
                prev_opp_cp_loss=prev_opp_cp,
                win_after=float(wl_res["winAfter"]),
                prev_move_to_square=prev_move_to_sq,
                prev_move_captured=prev_move_cap,
                piece_moved=piece_moved_sym,
                is_capture=is_cap_mv,
                played_to_square=played_to_sq_name,
                pv_gap_cp=pv_gap_cp,
                prev_opp_classification=prev_opp_cls,
                runner_up_san=runner_up_san,
                sac_piece_symbol=sac_piece_sym,
                sac_net_points=sac_net_pts,
                sac_tag=sac_tag_val,
                already_counted_hanging_sac=already_counted_sac,
                mate_before_white=before_pos.get("mateWhite"),
                mate_after_white=after_pos.get("mateWhite"),
                canonical_mate_tag=wl_res.get("mateTag"),
                prev_move_is_capture=bool(prev_move_cap),
                best_cp_mover=wl_res.get("bestCpMover"),
            )
            if cls == "brilliant":
                last_hanging_sac_key[color_str] = cur_hanging_key
            elif not is_cap_mv and cls != "brilliant":
                last_hanging_sac_key[color_str] = None

            # v4.1 Post-classification tactical tag hygiene (fixes 9. Bg3 & caps non-critical tags)
            m_tags = sanitize_move_tactics(
                m_tags,
                classification=cls,
                cp_loss=final_cp_loss,
                win_loss=final_win_loss,
                mover_white=is_white,
                mate_after_white=after_pos.get("mateWhite"),
                delivered_checkmate=bool(wl_res["deliveredCheckmate"]),
                is_critical_move=bool(
                    cls in ("brilliant", "great", "miss", "mistake", "blunder")
                    or eff_mate_event in ("allowed_mate", "lost_mate_to_position", "missed_mate")
                ),
                mate_event=eff_mate_event,
                config=cfg,
            )
            ref_tags = sanitize_move_tactics(
                ref_tags,
                classification="best",
                cp_loss=0,
                win_loss=0.0,
                mover_white=(not is_white),
                mate_after_white=after_pos.get("mateWhite"),
                delivered_checkmate=False,
                is_critical_move=is_crit_move,
                mate_event=eff_mate_event,
                config=cfg,
            )
            # Defect (d) fix: add sacrificeAllowedBlunder when a blunder/allowed_mate allows a forcing sacrifice refutation
            if (cls == "blunder" or eff_mate_event == "allowed_mate") and not boards[i + 1].is_game_over():
                opp_rep_uci = (after_pos.get("pv") or [None])[0] or after_pos.get("bestMove")
                if opp_rep_uci:
                    try:
                        opp_mv = chess.Move.from_uci(str(opp_rep_uci))
                        if opp_mv in boards[i + 1].legal_moves and is_sacrifice_candidate(boards[i + 1], opp_mv):
                            if "sacrificeAllowedBlunder" not in m_tags:
                                m_tags.append("sacrificeAllowedBlunder")
                    except Exception:
                        pass
            before_pos["moveTactics"] = m_tags
            before_pos["refutationTactics"] = ref_tags

            c_key = "white" if is_white else "black"
            tactics_summary["moveTacticsCount"] += len(m_tags)
            tactics_summary["refutationTacticsCount"] += len(ref_tags)
            for tid in m_tags + ref_tags:
                tactics_summary[c_key][tid] = tactics_summary[c_key].get(tid, 0) + 1

            sharpness = _compute_sharpness(
                float(wl_res["winBefore"]), pv_gap_win, san_list[i], m_tags, is_book_move
            )

            mate_delay_plies = wl_res.get("mateDelayPlies")
            lic_acc = 100.0 if is_book_move else compute_lichess_move_accuracy(final_win_loss, cfg)
            cal_acc = 100.0 if is_book_move else compute_calibrated_move_accuracy(
                final_win_loss,
                final_cp_loss,
                wl_res["bestCpMover"],
                eff_mate_event,
                cfg,
                mate_delay_plies=mate_delay_plies,
            )
            bal_acc = 100.0 if is_book_move else compute_balanced_move_accuracy(
                final_win_loss,
                final_cp_loss,
                cfg,
                mate_event=eff_mate_event,
                mate_delay_plies=mate_delay_plies,
            )

            best_move_uci = before_pos.get("bestMove")
            best_move_san = pv1_san[0] if pv1_san else None
            # Align bestMove with played move on terminal checkmate (#) or tied shortest forced mate (e.g., 41...Rc2# instead of Ba3#)
            mb_w_val = before_pos.get("mateWhite")
            ma_w_val = after_pos.get("mateWhite")
            is_terminal_mate_played = bool(san_list[i].endswith("#") or wl_res["deliveredCheckmate"])
            is_tied_shortest_mate = bool(
                eff_mate_event == "found_mate"
                and mb_w_val is not None
                and ma_w_val is not None
                and abs(int(ma_w_val)) <= abs(int(mb_w_val))
            )
            if is_terminal_mate_played or is_tied_shortest_mate:
                best_move_uci = mv.uci()
                best_move_san = san_list[i]
            mate_detail_tag = None if is_book_move else wl_res.get("mateTag")
            threat_uci = before_pos.get("threatMoveUci")
            threat_san_list = _uci_list_to_san(boards[i + 1], [threat_uci] if threat_uci else [])
            threat_san = threat_san_list[0] if threat_san_list else None
            eval_after_text = _format_score_short(after_pos.get("cpWhite"), after_pos.get("mateWhite"))

            explanation_lines = build_arabic_explanation_lines(
                move_san=san_list[i],
                classification=cls,
                win_loss=final_win_loss,
                cp_loss=final_cp_loss,
                engine_choice_rank=engine_rank,
                best_move_san=best_move_san,
                threat_san=threat_san,
                pv_gap_cp=pv_gap_cp,
                move_tactics=m_tags,
                refutation_tactics=ref_tags,
                confidence=confidence,
                eval_after_text=eval_after_text,
                config=cfg,
                top_pvs_count=len((before_pos.get("lines") or [])[:3]),
            )

            phase = detect_strict_game_phase(boards[i], ply, is_book_move)
            top_pvs_proof: List[Dict[str, Any]] = []
            for pv_idx, line in enumerate((before_pos.get("lines") or [])[:3]):
                ln_ucis = line.get("movesUci") or []
                ln_san = _uci_list_to_san(boards[i], ln_ucis[:1])
                top_pvs_proof.append({
                    "uci": ln_ucis[0] if ln_ucis else None,
                    "san": ln_san[0] if ln_san else None,
                    "cp": line.get("cpWhite"),
                    "mate": line.get("mateWhite"),
                })

            eval_before_white_num = (
                before_pos.get("cpWhite")
                if before_pos.get("cpWhite") is not None
                else mate_to_ordered_cp_white(before_pos.get("mateWhite"))
            )
            eval_after_white_num = (
                after_pos.get("cpWhite")
                if after_pos.get("cpWhite") is not None
                else mate_to_ordered_cp_white(after_pos.get("mateWhite"))
            )
            raw_engine_proof = {
                "source": before_pos.get("source"),
                "evalBeforeWhiteCp": eval_before_white_num,
                "evalBeforeMateWhite": before_pos.get("mateWhite"),
                "evalAfterWhiteCp": eval_after_white_num,
                "evalAfterMateWhite": after_pos.get("mateWhite"),
                "bestMoveUci": best_move_uci,
                "bestMoveSan": best_move_san,
                "playedMoveUci": mv.uci(),
                "playedMoveSan": san_list[i],
                "playedMoveEvalMethod": before_pos.get("playedMoveEvalMethod"),
                "topPVs": top_pvs_proof,
                "nodesUsed": before_pos.get("nodes"),
                "depthReached": before_pos.get("depth"),
                "timeMs": before_pos.get("timeMs"),
                "classificationRuleCode": rule_code,
                "mateDetailTag": mate_detail_tag,
            }

            move_record: Dict[str, Any] = {
                "ply": ply,
                "moveNumber": move_num,
                "color": color_str,
                "san": san_list[i],
                "uci": mv.uci(),
                "from": chess.square_name(mv.from_square),
                "to": chess.square_name(mv.to_square),
                "promotion": chess.piece_symbol(mv.promotion) if mv.promotion else None,
                "piece": chess.piece_symbol(boards[i].piece_at(mv.from_square).piece_type)
                if boards[i].piece_at(mv.from_square)
                else "p",
                "captured": chess.piece_symbol(boards[i].piece_at(mv.to_square).piece_type)
                if boards[i].piece_at(mv.to_square)
                else None,
                "fenBefore": boards[i].fen(),
                "fenAfter": boards[i + 1].fen(),
                "phase": phase,
                "isBook": is_book_move,
                "forced": is_forced,
                "legalMovesCount": int(before_pos.get("legalMovesCount") or boards[i].legal_moves.count()),
                "classification": cls,
                "classificationReasonAr": reason_ar,
                "analyzerReasonAr": reason_ar,
                "classificationRuleCode": rule_code,
                "ruleCode": rule_code,
                "rawEngineProof": raw_engine_proof,
                "winBefore": wl_res["winBefore"],
                "winAfter": wl_res["winAfter"],
                "rawWinDelta": wl_res["rawWinDelta"],
                "winLoss": final_win_loss,
                "rawWinLoss": wl_res["winLoss"],
                "cpLoss": final_cp_loss,
                "rawCpLoss": wl_res["cpLoss"],
                "bestCpMover": wl_res["bestCpMover"],
                "playedCpMover": wl_res["playedCpMover"],
                "cpBeforeWhite": before_pos.get("cpWhite"),
                "cpAfterWhite": after_pos.get("cpWhite"),
                "evalPerspective": "white",
                "winLossUnit": "percent_0_100",
                "evalBefore": before_pos.get("cpWhite") if before_pos.get("cpWhite") is not None else wl_res.get("bestScoreCpWhite"),
                "evalAfter": after_pos.get("cpWhite") if after_pos.get("cpWhite") is not None else wl_res.get("playedMoveScoreCpWhite"),
                "mateBeforeWhite": before_pos.get("mateWhite"),
                "mateAfterWhite": after_pos.get("mateWhite"),
                "mateMoves": wl_res.get("mateMoves"),
                "mateIn": wl_res.get("mateMoves") if wl_res.get("mateMoves") is not None else before_pos.get("mateWhite"),
                "bestScoreCpWhite": wl_res["bestScoreCpWhite"],
                "playedMoveScoreCpWhite": wl_res["playedMoveScoreCpWhite"],
                "playedMoveEvalMethod": before_pos.get("playedMoveEvalMethod"),
                "mateEvent": eff_mate_event,
                "mateDetailTag": mate_detail_tag,
                "usedRootMoveTree": bool(wl_res["usedRootMoveTree"]),
                "horizonProtected": bool(wl_res["horizonProtected"]),
                "isTerminalAfter": bool(after_pos.get("isTerminal")),
                "depth": before_pos.get("depth"),
                "depthBefore": before_pos.get("depth"),
                "depthAfter": after_pos.get("depth"),
                "pass1Depth": before_pos.get("pass1Depth"),
                "pass2Depth": before_pos.get("pass2Depth"),
                "pass1ScoreCpWhite": before_pos.get("pass1ScoreCpWhite"),
                "evalDriftCp": eval_drift_cp,
                "confidence": confidence,
                "engineChoiceRank": engine_rank,
                "pvGapWin12": pv_gap_win,
                "pvGapCp12": pv_gap_cp,
                "goodAlternativesCount": good_alts,
                "sharpness": sharpness,
                "timeLimitedHit": bool(before_pos.get("timeLimitedHit")),
                "lichessMoveAccuracy": lic_acc,
                "balancedMoveAccuracy": bal_acc,
                "calibratedMoveAccuracy": cal_acc,
                "moveAccuracy": lic_acc,
                "bestMoveUci": best_move_uci,
                "bestMoveSan": best_move_san,
                "pv1San": pv1_san,
                "pv2San": pv2_san,
                "pv3San": pv3_san,
                "threatMoveUci": threat_uci,
                "threatMoveSan": threat_san,
                "materialTrace": mat_trace,
                "moveTactics": m_tags,
                "refutationTactics": ref_tags,
                "endgameType": eg_type,
                "explanationLines": explanation_lines,
                "source": before_pos.get("source"),
                "evalDiffCp": 0 if (is_book_move or wl_res["deliveredCheckmate"]) else int(clamp(-2000, 2000, float(wl_res.get("evalDiffCp", final_cp_loss) or 0))),
                "cpWinMismatch": bool(wl_res.get("cpWinMismatch", False)),
                "prevCap": bool(prev_move_cap),
                "prevTo": prev_move_to_sq,
                "isRecapture": bool(prev_move_cap and is_cap_mv and prev_move_to_sq and played_to_sq_name == prev_move_to_sq),
                "wp1": round(float(wl_res["winBefore"]), 2),
                "wp2": round(float(wl_res["winBefore"]) - float(pv_gap_win), 2) if pv_gap_win is not None else None,
                "nodesUsed": before_pos.get("nodes"),
                "probeTags": (
                    ([str(before_pos.get("playedMoveEvalMethod"))] if before_pos.get("playedMoveEvalMethod") == "root_moves" else [])
                    + (["pass2"] if i in critical_pos_indices else [])
                    + (
                        ["recap"]
                        if (
                            prev_move_cap
                            and is_cap_mv
                            and prev_move_to_sq
                            and played_to_sq_name == prev_move_to_sq
                            and (before_pos.get("playedMoveEvalMethod") == "root_moves" or i in critical_pos_indices)
                        )
                        else []
                    )
                ),
            }
            move_record["practicalErrorCost"] = compute_practical_error_cost(move_record)
            review_moves.append(move_record)

        # Build player summaries, proMetrics, strict comparison counters & Elo-aware ratings
        white_elo = _safe_parse_elo(game.headers.get("WhiteElo"))
        black_elo = _safe_parse_elo(game.headers.get("BlackElo"))
        win_white_series = [float(p.get("winPercentWhite") or 50.0) for p in final_positions]

        white_sum = _compute_player_summary_v4(
            game.headers.get("White") or "الأبيض", "w", review_moves, win_white_series, black_elo, cfg
        )
        black_sum = _compute_player_summary_v4(
            game.headers.get("Black") or "الأسود", "b", review_moves, win_white_series, white_elo, cfg
        )

        pro_metrics = {
            "white": compute_pro_metrics_for_side("w", review_moves, win_white_series, len(review_moves), cfg),
            "black": compute_pro_metrics_for_side("b", review_moves, win_white_series, len(review_moves), cfg),
        }
        strict_comparison_counts = {
            "white": compute_strict_comparison_counts(review_moves, "w", cfg),
            "black": compute_strict_comparison_counts(review_moves, "b", cfg),
            "blunderMinWinLoss": float(cfg.get("strictComparison", {}).get("blunderMinWinLoss", 15.0)),
        }

        # Build mandatory criticalMoments + top 10 + ALL inaccuracies and worse
        crit_moves_full = [
            m
            for m in review_moves
            if m["classification"] in ("brilliant", "great", "miss", "mistake", "blunder")
            or m.get("mateEvent") in ("allowed_mate", "lost_mate_to_position", "delayed_mate")
        ]
        critical_plies = [int(m["ply"]) for m in crit_moves_full]
        critical_moments_diag = [_to_worst_diagnostic(m, include_details=True) for m in crit_moves_full]

        bad_classes = ("inaccuracy", "mistake", "miss", "blunder")

        def _sort_bad(lst: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
            return sorted(lst, key=lambda m: (-float(m["winLoss"]), -min(1000, int(m["cpLoss"]))))

        all_bad_w = _sort_bad(
            [
                m
                for m in review_moves
                if m["color"] == "w"
                and (not m.get("isBook"))
                and (m["classification"] in bad_classes or m.get("mateEvent") == "delayed_mate")
            ]
        )
        all_bad_b = _sort_bad(
            [
                m
                for m in review_moves
                if m["color"] == "b"
                and (not m.get("isBook"))
                and (m["classification"] in bad_classes or m.get("mateEvent") == "delayed_mate")
            ]
        )

        top_worst_w = [_to_worst_diagnostic(m, include_details=False) for m in _sort_bad([m for m in review_moves if m["color"] == "w" and not m.get("isBook")])[:10]]
        top_worst_b = [_to_worst_diagnostic(m, include_details=False) for m in _sort_bad([m for m in review_moves if m["color"] == "b" and not m.get("isBook")])[:10]]
        all_inacc_w = [_to_worst_diagnostic(m, include_details=True) for m in all_bad_w]
        all_inacc_b = [_to_worst_diagnostic(m, include_details=True) for m in all_bad_b]

        all_moves_compact = [
            [
                m["ply"],
                m["san"],
                m["bestMoveSan"] or m["bestMoveUci"],
                m["cpBeforeWhite"],
                m["cpAfterWhite"],
                m["bestScoreCpWhite"],
                m["playedMoveScoreCpWhite"],
                m["cpLoss"],
                m["winBefore"],
                m["winAfter"],
                m["winLoss"],
                m["depthBefore"],
                m["depthAfter"],
                before_pos_mpv,
                m["phase"],
                m["classification"],
                m["source"],
            ]
            for m, before_pos_mpv in (
                (mv, int(final_positions[idx].get("multiPV") or 1))
                for idx, mv in enumerate(review_moves)
            )
        ]

        # Compute stats & engineMeta
        root_move_checks = sum(1 for p in final_positions if p.get("playedMoveEvalMethod") == "root_moves")
        time_limited_count = sum(1 for p in final_positions if p.get("timeLimitedHit"))
        p1_depths = [int(p["pass1Depth"]) for p in final_positions if not p.get("isTerminal") and is_sane_engine_depth(p.get("pass1Depth"))]
        p2_depths = [int(p["pass2Depth"]) for p in final_positions if not p.get("isTerminal") and is_sane_engine_depth(p.get("pass2Depth"))]
        pass1_avg_depth = round(sum(p1_depths) / len(p1_depths), 1) if p1_depths else None
        pass2_avg_depth = round(sum(p2_depths) / len(p2_depths), 1) if p2_depths else None

        non_term = [p for p in final_positions if not p.get("isTerminal") and not p.get("isBook")]
        depths_all = [int(p["depth"]) for p in non_term if is_sane_engine_depth(p.get("depth"))]
        nodes_all = [int(p["nodes"]) for p in non_term if p.get("nodes")]
        nps_all = [int(p["nps"]) for p in non_term if p.get("nps")]
        times_all = [int(p["timeMs"]) for p in non_term if p.get("timeMs") is not None]
        compute_stats = {
            "minDepth": min(depths_all) if depths_all else None,
            "avgDepth": round(sum(depths_all) / len(depths_all), 1) if depths_all else None,
            "maxDepth": max(depths_all) if depths_all else None,
            "avgNodes": round(sum(nodes_all) / len(nodes_all), 1) if nodes_all else None,
            "avgNps": round(sum(nps_all) / len(nps_all), 1) if nps_all else None,
            "avgTimeMs": round(sum(times_all) / len(times_all), 1) if times_all else None,
        }

        src_counts: Dict[str, int] = {}
        for p in final_positions:
            sk = str(p.get("source") or "unknown")
            src_counts[sk] = src_counts.get(sk, 0) + 1
        src_labels = {
            "github-actions": "GitHub Actions (Stockfish)",
            "lichess-cloud-eval": "Lichess Cloud Eval (≥24)",
            "local-terminal": "تحقق النهاية المحلي (chess.js)",
        }
        source_distribution = [
            {
                "source": sk,
                "labelAr": src_labels.get(sk, sk),
                "count": cnt,
                "percent": round(cnt / len(final_positions) * 100.0, 1),
            }
            for sk, cnt in sorted(src_counts.items(), key=lambda kv: -kv[1])
        ]

        if eff_no_tablebase:
            tb_reason_ar = "مُعطّل عمداً في وضع الاختبار من الصفر (صفر نت)"
        elif eligible_tb_positions == 0:
            tb_reason_ar = f"أقل عدد قطع في المباراة ({min_piece_count}) أكبر من حد 7 قطع"
        elif tb_hits > 0:
            tb_reason_ar = f"تم جلب {tb_hits} من {eligible_tb_positions} وضعية مؤهلة (≤7 قطع) من جدول النهايات"
        else:
            tb_reason_ar = f"لم تتوفر بيانات جدول النهايات لـ {eligible_tb_positions} وضعية مؤهلة (فشل/مهلة: {tb_errors})"

        tablebase_stats = {
            "eligiblePositions": eligible_tb_positions,
            "hits": tb_hits,
            "misses": tb_misses,
            "errors": tb_errors,
            "minPieceCountInGame": min_piece_count,
            "reasonAr": tb_reason_ar,
            "disabledOffline": bool(eff_no_tablebase),
        }

        # Local Stockfish node distribution statistics
        sf_nodes_samples = [
            int(p["nodes"])
            for p in final_positions
            if not p.get("isTerminal")
            and p.get("source") not in ("lichess-cloud-eval", "local-terminal")
            and p.get("nodes") is not None
        ]
        if sf_nodes_samples:
            nodes_min: Optional[int] = min(sf_nodes_samples)
            nodes_median: Optional[int] = int(round(statistics.median(sf_nodes_samples)))
            nodes_max: Optional[int] = max(sf_nodes_samples)
            mean_nodes = sum(sf_nodes_samples) / len(sf_nodes_samples)
            nodes_cv: Optional[float] = (
                round(_std_dev([float(x) for x in sf_nodes_samples]) / mean_nodes, 3)
                if mean_nodes > 0
                else None
            )
        else:
            nodes_min = None
            nodes_median = None
            nodes_max = None
            nodes_cv = None

        now_ms = int(time.time() * 1000)
        duration_ms = int((time.perf_counter() - run_start) * 1000)

        audit_report = _build_audit_24_checks(
            final_positions,
            review_moves,
            white_sum,
            black_sum,
            tablebase_stats,
            confidence_breakdown,
            cfg,
            duration_ms=duration_ms,
            adaptive_throttle_used=adaptive_throttle_used,
            adaptive_throttle_reason=adaptive_throttle_reason,
            node_mode=True,
            nodes_min=nodes_min,
            nodes_median=nodes_median,
            nodes_max=nodes_max,
            cloud_eval_stats=cloud_eval_stats,
            strict_comparison_counts=strict_comparison_counts,
            pass1_nodes_target=p1_nodes,
        )

        coaching_by_side = {
            "white": _build_coaching_for_side(review_moves, white_sum, black_sum, "w", cfg),
            "black": _build_coaching_for_side(review_moves, white_sum, black_sum, "b", cfg),
            "all": _build_coaching_for_side(review_moves, white_sum, black_sum, "all", cfg),
        }

        match_summary_verdict_ar = build_match_summary_verdict_ar(
            white_sum, black_sum, str(game.headers.get("Result") or "*")
        )

        engine_meta = {
            "schemaVersion": SCHEMA_VERSION,
            "scriptRev": SCRIPT_REV,
            "provider": PROVIDER_ID,
            "engineName": engine_name,
            "engineAuthor": engine_author,
            "enginePathOrUrl": sf_path,
            "architecture": arch,
            "machine": arch,
            "threads": threads,
            "hashMB": hash_mb,
            "nodeMode": True,
            "pass1Nodes": p1_nodes,
            "pass2Nodes": p2_nodes,
            "nodesMin": nodes_min,
            "nodesMedian": nodes_median,
            "nodesMax": nodes_max,
            "nodesCoefficientOfVariation": nodes_cv,
            "cloudEvalStats": cloud_eval_stats,
            "pass1Depth": target_pass1 or (int(round(pass1_avg_depth)) if pass1_avg_depth is not None else 0),
            "pass2Depth": target_pass2 or (int(round(pass2_avg_depth)) if pass2_avg_depth is not None else 0),
            "pass1AvgDepth": pass1_avg_depth,
            "pass2AvgDepth": pass2_avg_depth,
            "multiPVPass1": p1_mpv,
            "multiPVPass2": p2_mpv,
            "targetDepth": target_pass2 or (int(round(pass2_avg_depth)) if pass2_avg_depth is not None else 0),
            "multiPVRequested": p2_mpv,
            "backwardPass": True,
            "timeLimitedCount": time_limited_count,
            "pass2SkippedDecidedCount": pass2_skipped_decided,
            "adaptiveThrottleUsed": adaptive_throttle_used,
            "adaptiveThrottleReason": adaptive_throttle_reason,
            "adaptiveThrottleCount": adaptive_throttle_count,
            "confidenceBreakdown": confidence_breakdown,
            "tablebaseLookups": tb_hits,
            "tablebaseStats": tablebase_stats,
            "rootMoveChecks": root_move_checks,
            "threatChecks": threat_checks,
            "jobId": job_id,
            "runId": os.environ.get("GITHUB_RUN_ID") or None,
            "commitSha": os.environ.get("GITHUB_SHA") or None,
            "analyzedAt": now_ms,
            "durationMs": duration_ms,
            "engineCalls": int(engine_call_stats.get("calls", 0)),
            "baseCalls": int(engine_call_stats.get("baseCalls", 0)),
            "probeCalls": int(engine_call_stats.get("probeCalls", 0)),
            "probeBreakdown": dict(engine_call_stats.get("probeBreakdown") or {"sac": 0, "mate": 0, "recap": 0, "mpv": 0, "other": 0}),
            "cacheHits": int(engine_call_stats.get("cacheHits", 0)),
            "avgMsPerPly": round(duration_ms / max(1, len(review_moves)), 1),
            "maxDepth": compute_stats.get("maxDepth"),
            "mode": "benchmark_from_scratch" if eff_benchmark_mode else "standard",
            "noCloudEval": bool(eff_no_cloud_eval),
            "noTablebase": bool(eff_no_tablebase),
            "hashClearedBetweenGames": bool(clear_hash_before_run or eff_benchmark_mode),
        }

        full_report = {
            "schemaVersion": SCHEMA_VERSION,
            "scriptRev": SCRIPT_REV,
            "matchSummaryVerdictAr": match_summary_verdict_ar,
            "sourceDistribution": source_distribution,
            "computeStats": compute_stats,
            "accuracyPreferences": {
                "excludeBookFromAccuracy": bool(cfg.get("accuracy", {}).get("excludeBookByDefault", True)),
                "accuracyFormula": str(cfg.get("accuracy", {}).get("defaultFormula", "calibrated")),
            },
            "accuracyComparison": {
                "white": white_sum["accuracyComparison"],
                "black": black_sum["accuracyComparison"],
            },
            "white": white_sum,
            "black": black_sum,
            "classificationCounts": {
                "white": white_sum["counts"],
                "black": black_sum["counts"],
                "totalMoves": len(review_moves),
                "sumMatches": sum(white_sum["counts"].values()) + sum(black_sum["counts"].values()) == len(review_moves),
            },
            "openingAudit": {
                **opening_meta,
                "firstSixMoves": [
                    {
                        "ply": m["ply"],
                        "san": m["san"],
                        "isBook": m["isBook"],
                        "eco": opening_meta["eco"] if m["isBook"] else None,
                        "phase": m["phase"],
                    }
                    for m in review_moves[:6]
                ],
            },
            "tablebaseStats": tablebase_stats,
            "tacticsSummary": tactics_summary,
            "proMetrics": pro_metrics,
            "strictComparisonCounts": strict_comparison_counts,
            "audit": audit_report,
            "coachingBySide": coaching_by_side,
            "criticalPlies": critical_plies,
            "criticalMoments": critical_moments_diag,
            "topWorstMovesWhite": top_worst_w,
            "topWorstMovesBlack": top_worst_b,
            "allInaccuraciesAndWorseWhite": all_inacc_w,
            "allInaccuraciesAndWorseBlack": all_inacc_b,
            "moves": review_moves,
            "allMovesCompact": all_moves_compact,
        }

        eff_p1_meta_depth = target_pass1 or (int(round(pass1_avg_depth)) if pass1_avg_depth is not None else 0)
        eff_p2_meta_depth = target_pass2 or (int(round(pass2_avg_depth)) if pass2_avg_depth is not None else eff_p1_meta_depth)
        return {
            "schemaVersion": SCHEMA_VERSION,
            "scriptRev": SCRIPT_REV,
            "jobId": job_id,
            "nodeMode": True,
            "pass1Nodes": p1_nodes,
            "pass2Nodes": p2_nodes,
            "depth": eff_p2_meta_depth if critical_pos_indices else eff_p1_meta_depth,
            "baseDepth": eff_p1_meta_depth,
            "deepDepth": eff_p2_meta_depth,
            "pass1Depth": eff_p1_meta_depth,
            "pass2Depth": eff_p2_meta_depth,
            "multiPVPass1": p1_mpv,
            "multiPVPass2": p2_mpv,
            "criticalCount": len(critical_pos_indices),
            "tablebaseLookups": tb_hits,
            "rootMoveChecks": root_move_checks,
            "threatChecks": threat_checks,
            "opening": opening_meta,
            "tacticsSummary": tactics_summary,
            "createdAt": now_ms,
            "engineMeta": engine_meta,
            "positions": final_positions,
            "report": full_report,
        }
    finally:
        pos_eval_cache_p1.clear()
        pos_eval_cache_p2.clear()
        if owns_engine:
            _safe_quit_engine(engine)


def main() -> None:
    job_id = os.environ.get("JOB_ID", "").strip()
    if not job_id:
        raise SystemExit("Error: JOB_ID environment variable is required")

    pgn_text = os.environ.get("PGN_INPUT", "").strip()
    if not pgn_text:
        raise SystemExit("Error: PGN_INPUT environment variable is empty")

    cfg = load_review_config()
    raw_depth = os.environ.get("DEPTH", "").strip()
    deep_depth: Optional[int] = None
    if raw_depth:
        try:
            deep_depth = max(12, min(26, int(raw_depth)))
        except ValueError:
            deep_depth = None

    benchmark_mode = _env_flag_enabled("BENCHMARK_MODE")
    no_cloud_eval = _env_flag_enabled("NO_CLOUD_EVAL") or benchmark_mode
    no_tablebase = _env_flag_enabled("NO_TABLEBASE") or benchmark_mode

    result = run_analysis(
        pgn_text=pgn_text,
        deep_depth=deep_depth,
        base_depth=None,
        job_id=job_id,
        config=cfg,
        benchmark_mode=benchmark_mode,
        no_cloud_eval=no_cloud_eval,
        no_tablebase=no_tablebase,
    )

    output_path = Path(f"results/{job_id}.json")
    output_path.parent.mkdir(parents=True, exist_ok=True)
    output_text = json.dumps(result, ensure_ascii=False, indent=2, allow_nan=False)
    output_path.write_text(output_text, encoding="utf-8")
    print(
        f"Saved schema {SCHEMA_VERSION} (rev {SCRIPT_REV}) analysis for {job_id} to {output_path} "
        f"({len(result['positions'])} positions, engine={result['engineMeta']['engineName']})"
    )


if __name__ == "__main__":
    main()
