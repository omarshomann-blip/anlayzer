"""analyzer_core.engine_io — Engine I/O, config loading, tablebase/cloud-eval, terminal & search helpers.

Mechanically extracted from scripts/analyze_pgn.py (ChessLab v8.0) with ZERO logic,
threshold, formula, or Arabic text changes.
"""

import io
import json
import logging
import math
import os
import platform
import shutil
import statistics
import sys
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


DEFAULT_CONFIG_PATH = Path(__file__).resolve().parents[1] / "review_config.json"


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
    root = repo_root or Path(__file__).resolve().parents[2]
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


def _extract_engine_crash_info(
    engine: Optional[Any],
    exc: Optional[BaseException] = None,
) -> Tuple[Optional[int], str]:
    returncode: Optional[int] = None
    stderr_text = ""
    if engine is not None:
        proto = getattr(engine, "protocol", None)
        for obj in (
            getattr(proto, "transport", None) if proto is not None else None,
            getattr(engine, "transport", None),
            getattr(proto, "process", None) if proto is not None else None,
            getattr(engine, "process", None),
        ):
            if obj is None:
                continue
            if returncode is None:
                rc = getattr(obj, "returncode", None)
                if callable(getattr(obj, "get_returncode", None)):
                    try:
                        rc = obj.get_returncode()
                    except Exception:
                        pass
                if rc is not None:
                    try:
                        returncode = int(rc)
                    except (TypeError, ValueError):
                        pass
            if not stderr_text:
                se = getattr(obj, "stderr", None)
                if se is not None and callable(getattr(se, "read", None)):
                    try:
                        raw = se.read()
                        if isinstance(raw, bytes):
                            stderr_text = raw.decode("utf-8", errors="replace").strip()
                        elif isinstance(raw, str):
                            stderr_text = raw.strip()
                    except Exception:
                        pass
    if returncode is None and exc is not None:
        msg = str(exc)
        marker = "exit code:"
        if marker in msg:
            tail = msg.split(marker, 1)[1].split(")", 1)[0].strip()
            try:
                returncode = int(tail)
            except ValueError:
                pass
    if len(stderr_text) > 1000:
        stderr_text = stderr_text[-1000:]
    return returncode, stderr_text


def _log_engine_crash(
    *,
    stage: str,
    game_id: str,
    ply: Optional[int],
    fen: str,
    last_move: Optional[str],
    stockfish_path: Optional[str],
    threads: Optional[int],
    hash_mb: Optional[int],
    engine: Optional[Any],
    exc: BaseException,
    will_retry: bool,
) -> None:
    returncode, stderr_text = _extract_engine_crash_info(engine, exc)
    print(
        f"[ENGINE_CRASH] stage={stage} will_retry={will_retry} "
        f"game_id={game_id} ply={ply} last_move={last_move or 'none'} "
        f"stockfish_path={stockfish_path or 'unknown'} Threads={threads} Hash={hash_mb} "
        f"returncode={returncode} error={type(exc).__name__}: {exc} "
        f"fen={fen} stderr={stderr_text or 'empty'}",
        file=sys.stderr,
        flush=True,
    )


def _safe_quit_engine(engine: Optional[chess.engine.SimpleEngine]) -> None:
    if engine is None:
        return
    try:
        engine.quit()
    except Exception:
        pass
    try:
        close_fn = getattr(engine, "close", None)
        if callable(close_fn):
            close_fn()
    except Exception:
        pass
    proto = getattr(engine, "protocol", None)
    for obj in (
        getattr(proto, "transport", None) if proto is not None else None,
        getattr(engine, "transport", None),
        getattr(proto, "process", None) if proto is not None else None,
        getattr(engine, "process", None),
    ):
        if obj is None:
            continue
        try:
            rc = getattr(obj, "returncode", None)
            if callable(getattr(obj, "get_returncode", None)):
                rc = obj.get_returncode()
            if rc is not None:
                continue
        except Exception:
            pass
        try:
            term_fn = getattr(obj, "terminate", None)
            if callable(term_fn):
                term_fn()
        except Exception:
            pass
        try:
            kill_fn = getattr(obj, "kill", None)
            if callable(kill_fn):
                kill_fn()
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


def _spawn_recovery_engine(
    sf_path: Optional[str] = None,
    threads: int = 1,
    hash_mb: int = 64,
) -> chess.engine.SimpleEngine:
    binary = sf_path or find_stockfish()
    rec = chess.engine.SimpleEngine.popen_uci(binary)
    try:
        rec.configure({"Threads": max(1, int(threads)), "Hash": max(16, int(hash_mb))})
        proto = getattr(rec, "protocol", None)
        if proto is not None and callable(getattr(proto, "send_line", None)):
            proto.send_line("ucinewgame")
        ping_fn = getattr(rec, "ping", None)
        if callable(ping_fn):
            ping_fn()
    except Exception:
        _safe_quit_engine(rec)
        raise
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
    game_id: str = "unknown",
    last_move_uci: Optional[str] = None,
    threads_used: int = 1,
    hash_mb_used: int = 128,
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
        _log_engine_crash(
            stage="analyse_position",
            game_id=game_id,
            ply=index,
            fen=board.fen(),
            last_move=last_move_uci or played_uci,
            stockfish_path=stockfish_path,
            threads=threads_used,
            hash_mb=hash_mb_used,
            engine=engine,
            exc=exc,
            will_retry=True,
        )
        _safe_quit_engine(engine)
        rec_engine: Optional[chess.engine.SimpleEngine] = None
        try:
            rec_engine = _spawn_recovery_engine(stockfish_path, threads=1, hash_mb=64)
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
            _log_engine_crash(
                stage="analyse_position_retry",
                game_id=game_id,
                ply=index,
                fen=board.fen(),
                last_move=last_move_uci or played_uci,
                stockfish_path=stockfish_path,
                threads=1,
                hash_mb=64,
                engine=rec_engine,
                exc=retry_exc,
                will_retry=False,
            )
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
    if not board.is_valid() or board.is_game_over() or board.legal_moves.count() == 0 or played_mv not in board.legal_moves:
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
    except (chess.engine.EngineTerminatedError, OSError) as exc:
        _log_engine_crash(
            stage="evaluate_played_root_move",
            game_id="unknown",
            ply=None,
            fen=board.fen(),
            last_move=played_mv.uci(),
            stockfish_path=None,
            threads=None,
            hash_mb=None,
            engine=engine,
            exc=exc,
            will_retry=False,
        )
        return None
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
    if not board_after.is_valid() or board_after.is_game_over() or board_after.legal_moves.count() == 0:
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
    except (chess.engine.EngineTerminatedError, OSError) as exc:
        _log_engine_crash(
            stage="evaluate_threat_on_board",
            game_id="unknown",
            ply=None,
            fen=board_after.fen(),
            last_move=None,
            stockfish_path=None,
            threads=None,
            hash_mb=None,
            engine=engine,
            exc=exc,
            will_retry=False,
        )
        return None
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


# Cross-module bindings (loaded after local definitions to avoid circular imports)

from .scoring import (
    clamp_cp_white,
    score_dict_to_cp_equiv,
    score_to_white_dict,
    white_score_to_win_percent,
)
from .tactics_meta import (
    compute_material_trace,
    inspect_verified_sacrifice,
)
