"""ChessLab V9 Clean Dataset Foundation (`lab/tuner/v9_dataset.py`).

Design Principles:
- Versioned strict schema (`DATASET_SCHEMA_VERSION = "v9.0"`).
- Hard-forbids `holdout`, `locked_holdout`, and `anchor83` sources from training
  inputs, validation inputs, and cache keys.
- Requires independent Stockfish UCI reference evaluations (version, binary
  SHA-256, Threads, Hash, depth/node budget, consistent White POV, raw evals,
  multi-budget stability check). NEVER falls back to `scripts/analyze_pgn.py`.
- Single explicit unit per numeric field (centipawns `cp`; `winLoss` percentage
  strictly in `[0.0, 100.0]` — never guesses decimal ratios `<= 1.0`).
- Complete-game dataset separation (`training` / `validation` / `locked_holdout`)
  keyed by `gameId`, `movesFingerprint`, and `sourceHash` so positions from the
  same game never leak across splits.
- Legacy `lab/tuner/corpus.jsonl` is preserved untouched on disk and explicitly
  classified as `untrusted_legacy`.
"""

from __future__ import annotations

import hashlib
import json
import math
import os
import re
import shutil
import subprocess
from collections import Counter
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Set, Tuple

DATASET_SCHEMA_VERSION = "v9.0"
BUILDER_VERSION = "v9.0.0"
LEGACY_CORPUS_STATUS = "untrusted_legacy"

# Explicit, canonical units (never auto-converted or guessed)
UNIT_SPEC: Dict[str, str] = {
    "referenceEvaluationBefore": "cp_white_pov",
    "referenceEvaluationAfter": "cp_white_pov",
    "cpLoss": "cp_non_negative",
    "winLoss": "percent_0_100",
    "referenceConfidence": "ratio_0_1",
}

REQUIRED_FIELDS: Tuple[str, ...] = (
    "gameId",
    "positionHash",
    "fen",
    "playedMoveUci",
    "playedMoveSan",
    "referenceBestMove",
    "referenceEvaluationBefore",
    "referenceEvaluationAfter",
    "cpLoss",
    "winLoss",
    "referenceDepth",
    "referenceNodes",
    "engineVersion",
    "engineHash",
    "source",
    "sourceHash",
    "evaluationStatus",
    "referenceConfidence",
)

ALLOWED_SPLITS: Tuple[str, ...] = ("training", "validation", "locked_holdout")
ALLOWED_SOURCES: Set[str] = frozenset({
    "lichess_public_pgn",
    "chesscom_public_pgn",
    "stockfish_selfplay_clean",
    "curated_public_endgames",
    "manual_verified_pgn",
})
FORBIDDEN_SOURCE_TOKENS: Tuple[str, ...] = (
    "holdout",
    "locked_holdout",
    "anchor83",
    "anchor_83",
    "final_test",
    "holdout_seed",
    "holdout_stockfish",
    "deterministic_repo_seed",
    "analyzer_self_label",
)
FORBIDDEN_PATH_PARTS: Tuple[str, ...] = (
    "lab/data/holdout",
    "/holdout/",
    "holdout_games.json",
    "lab/data/anchor83",
    "anchor83.sha256",
    "anchor_83.sha256",
    "locked_holdout",
)
VALID_EVAL_STATUSES: Set[str] = frozenset({"valid", "tablebase_exact"})
INCONCLUSIVE_EVAL_STATUSES: Set[str] = frozenset({
    "inconclusive",
    "inconclusive_oracle_depth",
    "inconclusive_analyzer_depth",
    "incomplete_search",
    "unstable_eval",
    "missing_reference_eval",
    "invalid_fen",
    "invalid_move",
})

MIN_REFERENCE_DEPTH = 16
MIN_REFERENCE_NODES = 10000
MAX_CP_ABS = 10000.0
_UCI_RE = re.compile(r"^[a-h][1-8][a-h][1-8][qrbn]?$")
_SHA256_RE = re.compile(r"^[0-9a-f]{64}$")


class DataLeakageError(ValueError):
    """Raised when a forbidden holdout/anchor83 source or path enters training/cache inputs."""


class ReferenceEngineUnavailableError(RuntimeError):
    """Raised when independent Stockfish UCI engine cannot be launched (no analyzer fallback)."""


def is_forbidden_path(path_value: str | Path) -> Tuple[bool, str]:
    """Return `(True, reason)` if `path_value` points to holdout, anchor83, or locked test data."""
    norm = str(path_value or "").replace("\\", "/").strip().lower()
    if not norm:
        return False, ""
    for marker in FORBIDDEN_PATH_PARTS:
        if marker in norm:
            return True, f"forbidden_path_marker:{marker}"
    parts = [p for p in norm.split("/") if p]
    for p in parts:
        if p in ("holdout", "anchor83", "locked_holdout"):
            return True, f"forbidden_path_segment:{p}"
    return False, ""


def assert_path_allowed_for_training(path_value: str | Path) -> Path:
    """Guard enforcing strict isolation from holdout and anchor83 files."""
    blocked, reason = is_forbidden_path(path_value)
    if blocked:
        raise DataLeakageError(f"Path forbidden for training/cache: {path_value} ({reason})")
    return Path(path_value)


def is_forbidden_source(source_name: str) -> Tuple[bool, str]:
    """Return `(True, reason)` if `source_name` refers to holdout, anchor83, or unverified seed labels."""
    low = str(source_name or "").strip().lower()
    if not low:
        return True, "empty_source"
    for tok in FORBIDDEN_SOURCE_TOKENS:
        if tok in low:
            return True, f"forbidden_source_token:{tok}"
    return False, ""


def _is_finite_number(val: Any) -> bool:
    return isinstance(val, (int, float)) and not isinstance(val, bool) and math.isfinite(float(val))


def validate_win_loss_unit(record: Dict[str, Any]) -> Tuple[bool, str]:
    """Validate explicit `winLoss` percentage unit (`0.0..100.0`) with zero ratio guessing.

    Rejects:
    - Non-numeric, NaN, Inf, or out-of-range (`< 0` or `> 100`) values.
    - Records explicitly tagged with non-percentage units (e.g. `winLossUnit: "ratio"`).
    - Contradictory legacy aliases (`winLossPct` != `winLoss` by > 1e-4, or `winLossPct` missing/mismatched).
    """
    declared_unit = str(record.get("winLossUnit") or UNIT_SPEC["winLoss"]).strip().lower()
    if declared_unit not in ("percent_0_100", "percent", "%"):
        return False, f"invalid_win_loss_unit:{declared_unit}"

    wl = record.get("winLoss")
    if not _is_finite_number(wl):
        return False, "win_loss_missing_or_non_finite"
    wl_f = float(wl)
    if wl_f < 0.0 or wl_f > 100.0:
        return False, f"win_loss_out_of_range:{wl_f}"

    if "winLossRatio" in record and record.get("winLossRatio") is not None:
        return False, "ambiguous_dual_unit_field:winLossRatio"

    if "winLossPct" in record and record.get("winLossPct") is not None:
        wlp = record.get("winLossPct")
        if not _is_finite_number(wlp):
            return False, "win_loss_pct_non_finite"
        if abs(float(wlp) - wl_f) > 1e-3:
            return False, f"win_loss_unit_mismatch:{wl_f}_vs_{float(wlp)}"

    # Detect likely un-normalized ratio mistake when cpLoss is huge yet winLoss is tiny decimal
    cp_loss = record.get("cpLoss")
    if _is_finite_number(cp_loss) and float(cp_loss) >= 150.0 and 0.0 < wl_f < 1.0:
        return False, f"suspected_ratio_instead_of_percent:winLoss={wl_f}_with_cpLoss={cp_loss}"

    return True, "ok"


def validate_v9_record(
    record: Any,
    min_depth: int = MIN_REFERENCE_DEPTH,
    min_nodes: int = MIN_REFERENCE_NODES,
    allow_unlisted_source: bool = False,
) -> Tuple[bool, List[str]]:
    """Strictly validate a single V9 dataset record against schema, provenance, and units."""
    errors: List[str] = []
    if not isinstance(record, dict):
        return False, ["record_not_dict"]

    schema_ver = str(record.get("datasetVersion") or record.get("schemaVersion") or "").strip()
    if schema_ver != DATASET_SCHEMA_VERSION:
        errors.append(f"invalid_dataset_version:{schema_ver or 'missing'}")

    for field in REQUIRED_FIELDS:
        if field not in record or record[field] is None or (isinstance(record[field], str) and not record[field].strip()):
            errors.append(f"missing_field:{field}")

    if errors:
        return False, errors

    src = str(record.get("source") or "").strip()
    src_bad, src_reason = is_forbidden_source(src)
    if src_bad:
        errors.append(src_reason)
    elif not allow_unlisted_source and src not in ALLOWED_SOURCES:
        errors.append(f"source_not_in_allowlist:{src}")

    for path_key in ("sourcePath", "inputPath", "filePath", "splitLock"):
        pval = record.get(path_key)
        if pval:
            pbad, preason = is_forbidden_path(str(pval))
            if pbad:
                errors.append(f"{path_key}:{preason}")
            if str(pval).strip().lower() in ("anchor83", "holdout", "locked_holdout") and path_key == "splitLock":
                errors.append(f"forbidden_split_lock:{pval}")

    status = str(record.get("evaluationStatus") or "").strip().lower()
    if status not in VALID_EVAL_STATUSES:
        errors.append(f"evaluation_status_not_accepted:{status}")

    # Reject analyzer self-labeling or unverified seed labels
    eval_src = str(record.get("evalSource") or "").strip().lower()
    if eval_src in ("analyze_pgn", "analyzer_self_label", "deterministic_repo_seed", "mock", "synthetic"):
        errors.append(f"non_independent_eval_source:{eval_src}")

    # Engine provenance checks
    eng_hash = str(record.get("engineHash") or "").strip().lower()
    if not _SHA256_RE.match(eng_hash):
        errors.append("invalid_engine_hash_sha256")
    src_hash = str(record.get("sourceHash") or "").strip().lower()
    if not _SHA256_RE.match(src_hash):
        errors.append("invalid_source_hash_sha256")
    pos_hash = str(record.get("positionHash") or "").strip().lower()
    if len(pos_hash) < 16:
        errors.append("invalid_position_hash")

    # UCI checks
    played_uci = str(record.get("playedMoveUci") or "").strip().lower()
    best_uci = str(record.get("referenceBestMove") or "").strip().lower()
    if not _UCI_RE.match(played_uci):
        errors.append(f"invalid_played_move_uci:{played_uci}")
    if not _UCI_RE.match(best_uci):
        errors.append(f"invalid_reference_best_move:{best_uci}")

    # FEN structural check (basic 6-field sanity)
    fen = str(record.get("fen") or "").strip()
    if len(fen.split()) != 6:
        errors.append("invalid_fen_field_count")

    # Numeric field checks
    for cp_key in ("referenceEvaluationBefore", "referenceEvaluationAfter"):
        val = record.get(cp_key)
        if not _is_finite_number(val) or abs(float(val)) > MAX_CP_ABS:
            errors.append(f"invalid_cp_value:{cp_key}")

    cp_loss = record.get("cpLoss")
    if not _is_finite_number(cp_loss) or float(cp_loss) < 0.0 or float(cp_loss) > MAX_CP_ABS:
        errors.append("invalid_cp_loss")

    wl_ok, wl_err = validate_win_loss_unit(record)
    if not wl_ok:
        errors.append(wl_err)

    depth = record.get("referenceDepth")
    if not isinstance(depth, int) or isinstance(depth, bool) or depth < min_depth:
        errors.append(f"insufficient_reference_depth:{depth}<{min_depth}")

    nodes = record.get("referenceNodes")
    if not isinstance(nodes, int) or isinstance(nodes, bool) or nodes < min_nodes:
        errors.append(f"insufficient_reference_nodes:{nodes}<{min_nodes}")

    conf = record.get("referenceConfidence")
    if not _is_finite_number(conf) or not (0.0 <= float(conf) <= 1.0):
        errors.append("invalid_reference_confidence")

    if record.get("unstable") is True:
        errors.append("unstable_position_excluded")

    return len(errors) == 0, errors


def compute_position_hash(fen: str) -> str:
    norm = " ".join((fen or "").strip().split()[:4])
    return hashlib.sha256(norm.encode("utf-8")).hexdigest()[:24]


def compute_file_sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(65536), b""):
            h.update(chunk)
    return h.hexdigest().lower()


def build_cache_key(
    source_paths: Sequence[str | Path],
    engine_binary_hash: str,
    engine_config: Dict[str, Any],
    reference_settings: Dict[str, Any],
    schema_version: str = DATASET_SCHEMA_VERSION,
    builder_version: str = BUILDER_VERSION,
) -> str:
    """Build deterministic V9 cache key (forbids holdout and anchor83 inputs)."""
    source_digests: List[Dict[str, str]] = []
    for sp in sorted((str(x) for x in source_paths)):
        p = assert_path_allowed_for_training(sp)
        digest = compute_file_sha256(p) if p.is_file() else "missing"
        source_digests.append({"path": str(sp).replace("\\", "/"), "sha256": digest})

    payload = {
        "schemaVersion": schema_version,
        "builderVersion": builder_version,
        "engineBinaryHash": str(engine_binary_hash or "").strip().lower(),
        "engineConfig": engine_config,
        "referenceSettings": reference_settings,
        "sources": source_digests,
    }
    raw = json.dumps(payload, sort_keys=True, ensure_ascii=False, separators=(",", ":"))
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def split_complete_games(
    records: Sequence[Dict[str, Any]],
    train_ratio: float = 0.70,
    validation_ratio: float = 0.15,
) -> Dict[str, List[Dict[str, Any]]]:
    """Deterministically partition records into `training`, `validation`, and `locked_holdout` by COMPLETE game.

    Guarantees that NO `gameId`, `movesFingerprint`, or `sourceHash` appears in
    more than one split (zero intra-game leakage).
    """
    if not (0.0 < train_ratio < 1.0) or not (0.0 <= validation_ratio < 1.0) or (train_ratio + validation_ratio >= 1.0):
        raise ValueError(f"Invalid split ratios: train={train_ratio}, validation={validation_ratio}")

    # Group by connected game identity (gameId, movesFingerprint, sourceHash)
    game_to_rows: Dict[str, List[Dict[str, Any]]] = {}
    alias_to_key: Dict[str, str] = {}

    for rec in records:
        gid = str(rec.get("gameId") or "").strip()
        mfp = str(rec.get("movesFingerprint") or "").strip()
        shash = str(rec.get("sourceHash") or "").strip()
        if not gid:
            raise ValueError("Cannot split record without gameId")

        keys = [k for k in (f"g:{gid}", f"m:{mfp}" if mfp else "", f"s:{shash}" if shash else "") if k]
        canonical = None
        for k in keys:
            if k in alias_to_key:
                canonical = alias_to_key[k]
                break
        if canonical is None:
            canonical = keys[0]
        for k in keys:
            alias_to_key[k] = canonical
        game_to_rows.setdefault(canonical, []).append(rec)

    ordered_games = sorted(
        game_to_rows.keys(),
        key=lambda k: hashlib.sha256(f"chesslab-v9-split:{k}".encode("utf-8")).hexdigest(),
    )
    n_games = len(ordered_games)
    splits: Dict[str, List[Dict[str, Any]]] = {
        "training": [],
        "validation": [],
        "locked_holdout": [],
    }
    if n_games == 0:
        return splits

    # Ensure deterministic non-empty splits when n_games >= 3
    if n_games >= 3:
        n_train = max(1, int(round(n_games * train_ratio)))
        n_val = max(1, int(round(n_games * validation_ratio)))
        if n_train + n_val >= n_games:
            n_train = max(1, n_games - 2)
            n_val = 1
    else:
        n_train = n_games
        n_val = 0

    for idx, gkey in enumerate(ordered_games):
        if idx < n_train:
            bucket = "training"
        elif idx < n_train + n_val:
            bucket = "validation"
        else:
            bucket = "locked_holdout"
        splits[bucket].extend(game_to_rows[gkey])
    return splits


def validate_v9_dataset(
    records: Sequence[Dict[str, Any]],
    min_valid_rows: int = 20,
    min_depth: int = MIN_REFERENCE_DEPTH,
    min_nodes: int = MIN_REFERENCE_NODES,
    allow_unlisted_source: bool = False,
) -> Dict[str, Any]:
    """Run all V9 acceptance gates on a collection of dataset records."""
    accepted: List[Dict[str, Any]] = []
    rejected: List[Dict[str, Any]] = []
    error_counts: Counter[str] = Counter()
    seen_pos_moves: Set[Tuple[str, str]] = set()
    leakage_detected = False

    for idx, rec in enumerate(records):
        ok, errs = validate_v9_record(
            rec,
            min_depth=min_depth,
            min_nodes=min_nodes,
            allow_unlisted_source=allow_unlisted_source,
        )
        if not ok:
            for e in errs:
                error_counts[e.split(":")[0]] += 1
                if "forbidden_" in e:
                    leakage_detected = True
            rejected.append({"index": idx, "errors": errs})
            continue
        dedup_key = (str(rec["positionHash"]).lower(), str(rec["playedMoveUci"]).lower())
        if dedup_key in seen_pos_moves:
            error_counts["duplicate_position_move"] += 1
            rejected.append({"index": idx, "errors": ["duplicate_position_move"]})
            continue
        seen_pos_moves.add(dedup_key)
        accepted.append(rec)

    gate_ok = (not leakage_detected) and len(accepted) >= min_valid_rows and len(rejected) == 0
    return {
        "schemaVersion": DATASET_SCHEMA_VERSION,
        "accepted": gate_ok,
        "leakageDetected": leakage_detected,
        "totalRecords": len(records),
        "validRecords": len(accepted),
        "rejectedRecords": len(rejected),
        "minValidRowsRequired": min_valid_rows,
        "errorCounts": dict(sorted(error_counts.items())),
        "sampleRejections": rejected[:10],
    }


def classify_legacy_corpus_file(path: Path) -> Dict[str, Any]:
    """Inspect a legacy `corpus.jsonl` file and confirm why it is untrusted for V9 training."""
    if not path.is_file():
        return {
            "status": LEGACY_CORPUS_STATUS,
            "exists": False,
            "trustedForTraining": False,
            "reason": "file_missing",
        }
    total = 0
    labeled = 0
    holdout_contaminated = 0
    unverified_seed = 0
    missing_v9_fields = 0

    for line in path.read_text(encoding="utf-8", errors="replace").splitlines():
        raw = line.strip()
        if not raw:
            continue
        try:
            obj = json.loads(raw)
        except json.JSONDecodeError:
            missing_v9_fields += 1
            continue
        if not isinstance(obj, dict):
            continue
        total += 1
        src = str(obj.get("source") or "").lower()
        esrc = str(obj.get("evalSource") or "").lower()
        if "holdout" in src or "anchor83" in src:
            holdout_contaminated += 1
        if esrc == "deterministic_repo_seed" or obj.get("stockfishEvaluated") is False:
            unverified_seed += 1
        if (obj.get("label") or obj.get("oracleLabel")) and (obj.get("winLossPct") is not None or obj.get("winLoss") is not None):
            labeled += 1
        ok, _ = validate_v9_record(obj, allow_unlisted_source=False)
        if not ok:
            missing_v9_fields += 1

    return {
        "status": LEGACY_CORPUS_STATUS,
        "exists": True,
        "path": str(path),
        "trustedForTraining": False,
        "totalRows": total,
        "labeledRows": labeled,
        "holdoutContaminatedRows": holdout_contaminated,
        "unverifiedSeedRows": unverified_seed,
        "invalidV9SchemaRows": missing_v9_fields,
    }


def detect_independent_stockfish(explicit_path: Optional[str] = None) -> Dict[str, Any]:
    """Probe an independent Stockfish UCI binary and return version + binary SHA-256."""
    candidates = [
        (explicit_path or "").strip(),
        os.environ.get("STOCKFISH_PATH", "").strip(),
        shutil.which("stockfish") or "",
        "/usr/local/bin/stockfish",
        "/usr/games/stockfish",
    ]
    sf_path: Optional[Path] = None
    for cand in candidates:
        if not cand:
            continue
        p = Path(cand)
        if p.is_file() and os.access(str(p), os.X_OK):
            sf_path = p.resolve()
            break
    if sf_path is None:
        raise ReferenceEngineUnavailableError(
            "Independent Stockfish binary unavailable. Refusing to fall back to analyze_pgn.py or mock labels."
        )

    version = "unknown"
    proc = subprocess.run(
        [str(sf_path)],
        input="uci\nquit\n",
        capture_output=True,
        text=True,
        timeout=10,
        check=False,
    )
    for line in (proc.stdout or "").splitlines():
        if line.startswith("id name "):
            version = line.removeprefix("id name ").strip()
            break
    return {
        "path": str(sf_path),
        "version": version,
        "sha256": compute_file_sha256(sf_path),
    }


def evaluate_position_reference_uci(
    fen: str,
    played_move_uci: str,
    *,
    stockfish_path: Optional[str] = None,
    threads: int = 1,
    hash_mb: int = 64,
    depth_primary: int = 18,
    depth_stability: int = 20,
    syzygy_path: Optional[str] = None,
) -> Dict[str, Any]:
    """Evaluate a single position with an independent Stockfish UCI engine process.

    Raises ReferenceEngineUnavailableError if Stockfish or python-chess is absent.
    Never falls back to `scripts/analyze_pgn.py`.
    """
    eng_info = detect_independent_stockfish(stockfish_path)
    try:
        import chess  # type: ignore
        import chess.engine  # type: ignore
    except ImportError as exc:
        raise ReferenceEngineUnavailableError(
            "python-chess is required for independent Stockfish UCI evaluation."
        ) from exc

    board = chess.Board(fen)
    if not board.is_valid():
        return {
            "evaluationStatus": "invalid_fen",
            "fen": fen,
            "playedMoveUci": played_move_uci,
            "referenceBestMove": None,
        }
    try:
        move = chess.Move.from_uci(played_move_uci.strip().lower())
    except ValueError:
        return {
            "evaluationStatus": "invalid_move",
            "fen": fen,
            "playedMoveUci": played_move_uci,
            "referenceBestMove": None,
        }
    if move not in board.legal_moves:
        return {
            "evaluationStatus": "invalid_move",
            "fen": fen,
            "playedMoveUci": played_move_uci,
            "referenceBestMove": None,
        }

    engine = chess.engine.SimpleEngine.popen_uci(eng_info["path"])
    try:
        cfg: Dict[str, Any] = {"Threads": max(1, int(threads)), "Hash": max(16, int(hash_mb))}
        if syzygy_path and Path(syzygy_path).is_dir():
            cfg["SyzygyPath"] = str(Path(syzygy_path).resolve())
        engine.configure(cfg)

        info_b1 = engine.analyse(board, chess.engine.Limit(depth=depth_primary))
        info_b2 = engine.analyse(board, chess.engine.Limit(depth=depth_stability))
        score_b1 = info_b1.get("score")
        score_b2 = info_b2.get("score")
        pv1 = info_b1.get("pv") or []
        pv2 = info_b2.get("pv") or []
        if score_b1 is None or score_b2 is None or not pv1 or not pv2:
            return {
                "evaluationStatus": "incomplete_search",
                "fen": fen,
                "playedMoveUci": played_move_uci,
                "referenceBestMove": None,
            }

        cp_b1 = score_b1.white().score(mate_score=1000)
        cp_b2 = score_b2.white().score(mate_score=1000)
        if cp_b1 is None or cp_b2 is None:
            return {
                "evaluationStatus": "incomplete_search",
                "fen": fen,
                "playedMoveUci": played_move_uci,
                "referenceBestMove": None,
            }

        best_flipped = pv1[0].uci() != pv2[0].uci()
        swing = abs(float(cp_b2) - float(cp_b1))
        unstable = best_flipped and swing >= 100.0

        board_after = board.copy(stack=False)
        san = board.san(move)
        board_after.push(move)
        info_a = engine.analyse(board_after, chess.engine.Limit(depth=depth_stability))
        score_a = info_a.get("score")
        if score_a is None:
            return {
                "evaluationStatus": "incomplete_search",
                "fen": fen,
                "playedMoveUci": played_move_uci,
                "referenceBestMove": pv2[0].uci(),
            }
        cp_a = score_a.white().score(mate_score=1000)
        if cp_a is None:
            return {
                "evaluationStatus": "incomplete_search",
                "fen": fen,
                "playedMoveUci": played_move_uci,
                "referenceBestMove": pv2[0].uci(),
            }

        mover_white = board.turn
        win_scale = 0.00368208
        wb = 100.0 / (1.0 + math.exp(-win_scale * (cp_b2 if mover_white else -cp_b2)))
        wa = 100.0 / (1.0 + math.exp(-win_scale * (cp_a if mover_white else -cp_a)))
        win_loss = max(0.0, min(100.0, wb - wa))
        cp_loss = max(0.0, (cp_b2 - cp_a) if mover_white else (cp_a - cp_b2))

        return {
            "datasetVersion": DATASET_SCHEMA_VERSION,
            "positionHash": compute_position_hash(fen),
            "fen": fen,
            "playedMoveUci": move.uci(),
            "playedMoveSan": san,
            "referenceBestMove": pv2[0].uci(),
            "referenceEvaluationBefore": float(cp_b2),
            "referenceEvaluationAfter": float(cp_a),
            "cpLoss": round(float(cp_loss), 2),
            "winLoss": round(float(win_loss), 4),
            "winLossUnit": UNIT_SPEC["winLoss"],
            "referenceDepth": int(info_b2.get("depth") or depth_stability),
            "referenceNodes": int(info_b2.get("nodes") or 0),
            "engineVersion": eng_info["version"],
            "engineHash": eng_info["sha256"],
            "engineConfig": {"Threads": max(1, int(threads)), "Hash": max(16, int(hash_mb))},
            "evalSource": "independent_stockfish_uci",
            "evaluationStatus": "unstable_eval" if unstable else "valid",
            "unstable": unstable,
            "evalSwingAcrossDepthsCp": round(swing, 2),
            "bestMoveFlippedAcrossDepths": best_flipped,
            "referenceConfidence": 0.5 if unstable else 0.95,
        }
    finally:
        try:
            engine.quit()
        except Exception:
            pass
