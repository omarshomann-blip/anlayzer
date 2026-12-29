"""ChessLab v8.0 — Main 50-game stress campaign orchestrator (`python -m lab.main`).

Clean Foundation — Epoch Architecture:
1. Read `state.json` & `control.json`; read version/rev/campaignTargetGames dynamically from `lab/config.json`.
2. If `analyzerHash` changed vs the stored epoch hash, automatically archive the previous epoch
   verbatim into `lab/archive/{old_epoch}/` and start a clean next epoch at count 0 (preserving `promptSeq`).
3. Honor `pause` and manual `/release` (`release_now` / `generate_prompt` / `forcePromptRequested`).
4. Deduplicate games strictly by legal-moves fingerprint (`compute_moves_fingerprint`), ignoring PGN headers/dates.
5. Phase 1 (balanced exploration across sources/ratings/lengths/time controls).
6. Phase 2 (`WATCHLIST` targeted expansion without stopping prematurely).
7. Phase 3 (`CONFIRMED` promotion only across >= 2 strata with material impact).
8. Stop for Batch Release prompt ONLY on 1 of 4 strict conditions:
   (a) all 4 distinct `CONFIRMED` root families populated (`over_penalize`, `under_penalize`, `missed_forced_mate`, `numeric_or_sign`),
   (b) `campaignGamesAnalyzed >= campaignTargetGames` (50),
   (c) deterministic non-legacy `BLOCKER` reproduced independently >= 2 times on current Epoch,
   (d) manual Telegram `/release`.
9. AI has ZERO defect-creation authority (advisory summary only for `CURRENT_RELEASE_BRIEF.md`).
"""

from __future__ import annotations

import os
import sys
import time
from typing import Any, Dict, List

from .core.ai_reviewer import run_triple_review
from .core.analyzer_runner import run_real_analyzer
from .core.game_factory import generate_next_game
from .core.oracle_verifier import verify_game_with_oracle
from .core.prompt_builder import (
    emit_prompt_and_lock,
    evaluate_escalation,
    merge_defects,
)
from .core.storage import (
    LATEST_PROMPT_PATH,
    REPO_ROOT,
    ROOT_FAMILIES,
    auto_archive_epoch,
    classify_root_family,
    commit_and_push,
    compute_analyzer_hash,
    compute_moves_fingerprint,
    count_open_defects,
    ensure_state_files,
    format_repair_prompt_alert,
    get_campaign_target,
    get_current_commit_sha,
    get_lab_version,
    get_version_label,
    load_config,
    load_control,
    load_defects,
    load_seen_hashes,
    load_state,
    record_seen_game,
    redact_secrets,
    reset_control,
    save_defects,
    save_seen_hashes,
    save_state,
    send_telegram_text,
    trigger_workflow_handoff,
    upsert_clustered_bucket,
    verify_new_update,
)


def _state_commit_paths(include_prompt: bool = False, numbered_prompt_path: str | None = None) -> List[str]:
    paths = [
        "lab/state/control.json",
        "lab/state/state.json",
        "lab/state/defects.json",
        "lab/state/seen_hashes.json",
    ]
    if include_prompt:
        if numbered_prompt_path:
            p = os.path.relpath(numbered_prompt_path, REPO_ROOT)
            if p not in paths:
                paths.append(p)
        if LATEST_PROMPT_PATH.is_file():
            paths.append("lab/prompts/latest_prompt.md")
    return paths


def _length_bucket(plies: Any) -> str:
    try:
        n = int(plies or 0)
    except (TypeError, ValueError):
        return "unknown_len"
    if n < 40:
        return "short_lt40"
    if n <= 100:
        return "mid_40_100"
    return "long_gt100"


def _check_github_rate_limit(state: Dict[str, Any]) -> None:
    """Measure real GitHub API rate limit if a token is available (no fake numbers)."""
    token = (os.environ.get("GH_PAT") or os.environ.get("GITHUB_TOKEN") or "").strip()
    if not token:
        return
    import json
    import urllib.request

    ver, _ = get_lab_version()
    req = urllib.request.Request(
        "https://api.github.com/rate_limit",
        headers={
            "Authorization": f"Bearer {token}",
            "Accept": "application/vnd.github+json",
            "User-Agent": f"ChessLab/{ver}",
        },
        method="GET",
    )
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            data = json.loads(resp.read().decode("utf-8", errors="replace"))
            core = (data.get("resources") or {}).get("core") or {}
            state.setdefault("apiHealth", {})["github"] = {
                "configured": True,
                "httpStatus": resp.status,
                "remaining": core.get("remaining"),
                "limit": core.get("limit"),
                "resetUtc": core.get("reset"),
                "quotaSource": "ترويسة/نقطة GitHub API المباشرة",
                "lastCheckedUtc": state.get("lastUpdatedUtc"),
            }
    except Exception:
        pass


def _update_campaign_buckets(
    state: Dict[str, Any],
    defects: Dict[str, Any],
    det_defects: List[Dict[str, Any]],
    *,
    epoch_id: str,
    game_id: str,
    stratum: str,
    total_games_in_epoch: int,
) -> None:
    """Cluster deterministic defects into 4 canonical families and promote WATCHLIST -> CONFIRMED."""
    watched = defects.setdefault("watchedBuckets", {})
    confirmed = defects.setdefault("confirmedBuckets", {})
    if not isinstance(watched, dict):
        watched = {}
        defects["watchedBuckets"] = watched
    if not isinstance(confirmed, dict):
        confirmed = {}
        defects["confirmedBuckets"] = confirmed

    for d in det_defects:
        if not isinstance(d, dict):
            continue
        if str(d.get("status") or "") == "inconclusive_depth":
            continue
        ev = d.get("evidence") if isinstance(d.get("evidence"), dict) else {}
        cat = str(d.get("category") or "unknown")
        fam = str(d.get("rootFamily") or "").strip()
        if fam not in ROOT_FAMILIES:
            fam = classify_root_family(
                category=cat,
                direction=str(d.get("direction") or ""),
                canonical_rule=str(d.get("canonicalRule") or d.get("fingerprint") or ""),
                analyzer_label=str(ev.get("actual") or ""),
                oracle_label=str(ev.get("expected") or ""),
            )
        canon_rule = str(d.get("canonicalRule") or d.get("fingerprint") or cat)
        sev = str(d.get("severity") or "minor")
        wl_raw = ev.get("oracleWinLoss")
        if wl_raw is None:
            wl_raw = ev.get("analyzerWinLoss")
        try:
            wl_impact = float(wl_raw) if wl_raw is not None else 0.0
            if wl_impact > 1.0:
                wl_impact = wl_impact / 100.0
        except (TypeError, ValueError):
            wl_impact = 0.0

        example = {
            "gameId": game_id,
            "stratum": stratum,
            "ply": ev.get("ply"),
            "san": ev.get("san"),
            "actual": ev.get("actual"),
            "expected": ev.get("expected"),
            "analyzerDepth": ev.get("analyzerDepth"),
            "oracleDepth": ev.get("oracleDepth"),
            "winLossImpact": round(abs(wl_impact), 4),
        }
        key, entry = upsert_clustered_bucket(
            watched,
            epoch_id=epoch_id,
            category=cat,
            direction=fam,
            canonical_rule=canon_rule,
            severity=sev,
            game_id=game_id,
            stratum=stratum,
            win_loss_impact=wl_impact,
            affected_files=d.get("affectedFiles") or ["scripts/analyze_pgn.py"],
            affected_functions=d.get("affectedFunctions") or [],
            example=example,
            max_examples=5,
            total_games_in_epoch=total_games_in_epoch,
        )

        # Promote WATCHLIST -> CONFIRMED only when reproduced across >= 2 strata with material impact
        distinct_games = len(entry.get("distinctGames") or [])
        distinct_strata = len(entry.get("strataSeen") or [])
        avg_impact = float(entry.get("avgWinLossImpact") or 0.0)
        is_material = avg_impact >= 0.02 or sev == "blocker" or fam == "missed_forced_mate"
        if distinct_games >= 2 and distinct_strata >= 2 and is_material:
            confirmed[key] = dict(entry)
            confirmed[key]["confirmed"] = True

    state["watchedBuckets"] = watched
    state["confirmedBuckets"] = confirmed


def main() -> int:
    started = time.monotonic()
    config = load_config()
    ver_label = get_version_label()
    _, rev_num = get_lab_version()
    campaign_target = get_campaign_target(config)
    tz_name = str(config.get("timezone") or "Africa/Cairo")
    watch_paths = list(config.get("analyzerWatchPaths") or [])
    runner_cfg = config.get("runner") or {}
    # Strictly stay below the 44m (2640s) workflow timeout so handoff/save always completes cleanly
    configured_run_sec = max(60, int(runner_cfg.get("maxRunMinutes") or 36) * 60)
    max_run_sec = min(configured_run_sec, 2340)
    max_games_per_run = max(1, int(runner_cfg.get("maxGamesPerRun") or 8))
    per_game_timeout_sec = max(60, int(runner_cfg.get("perGameTimeoutSec") or 240))
    sleep_sec = max(0, int(runner_cfg.get("sleepBetweenGamesSec") or 2))
    branch = os.environ.get("GITHUB_REF_NAME", "").strip() or str(runner_cfg.get("branch") or "main")
    max_retries = int(runner_cfg.get("maxGitPushRetries") or 5)
    workflow_file = str(runner_cfg.get("workflowFile") or "chesslab-loop.yml")
    seen_limit = int((config.get("diversity") or {}).get("seenHashesLimit") or 5000)

    ensure_state_files(limit=seen_limit)
    state = load_state()
    control = load_control()
    defects = load_defects()
    seen = load_seen_hashes(limit=seen_limit)

    cur_hash = compute_analyzer_hash(watch_paths)
    cur_sha = get_current_commit_sha()

    # Auto-archive previous epoch whenever analyzerHash genuinely changes
    prev_hash = state.get("analyzerHash")
    if prev_hash and prev_hash != cur_hash and state.get("status") != "PAUSED_MANUAL":
        old_epoch = str(state.get("epochId") or "epoch-001")
        arch = auto_archive_epoch(old_epoch, cur_hash, cur_sha)
        state = arch["state"]
        defects = load_defects()
        seen = load_seen_hashes(limit=seen_limit)
        print(f"Auto-archived {old_epoch} -> {arch['archivedTo']}; started {arch['newEpochId']}", flush=True)

    epoch_id = str(state.get("epochId") or "epoch-001")
    state["commitSha"] = cur_sha
    state["analyzerHash"] = cur_hash
    state["campaignTargetGames"] = campaign_target

    # Manual pause command
    if control.get("command") == "pause":
        state["status"] = "PAUSED_MANUAL"
        state["statusReason"] = f"تم الإيقاف مؤقتاً بواسطة {control.get('requestedBy') or 'telegram'}."
        state["currentGame"] = None
        reset_control()
        save_state(state, tz_name=tz_name)
        ok, msg = commit_and_push(
            _state_commit_paths(),
            f"chore(chesslab): pause manually (rev {rev_num})",
            branch,
            min(2, max_retries),
            git_timeout=25,
        )
        print(f"Paused cleanly: push_ok={ok} {msg}")
        return 0 if ok else 1

    # Manual batch release / prompt request works from any status
    if control.get("forcePromptRequested") or control.get("command") in ("generate_prompt", "release_now"):
        _, reason, selected = evaluate_escalation(
            defects, config, force_prompt=True, analyzer_hash=cur_hash, state=state
        )
        res = emit_prompt_and_lock(
            state,
            defects,
            selected,
            reason,
            cur_sha,
            cur_hash,
            send_telegram=True,
            config=config,
            cooldowns={},
            last_game_meta=state.get("lastGame"),
        )
        reset_control()
        save_defects(defects)
        save_state(state, tz_name=tz_name)
        ok, msg = commit_and_push(
            _state_commit_paths(include_prompt=True, numbered_prompt_path=res["path"]),
            f"chore(chesslab): emit manual release prompt {res['filename']} (rev {rev_num})",
            branch,
            min(2, max_retries),
            git_timeout=25,
        )
        print(f"Manual release prompt {res['filename']} emitted: tg={res['telegramOk']} push_ok={ok} {msg}")
        return 0 if ok else 1

    # Resume command (with strict SHA-256 analyzerHash gate if locked)
    if control.get("command") == "run":
        if state["status"] == "WAITING_FOR_UPDATE":
            accepted, reason_ar, cur_hash, cur_sha = verify_new_update(state, watch_paths)
            if not accepted:
                state["statusReason"] = reason_ar
                reset_control()
                save_state(state, tz_name=tz_name)
                commit_and_push(_state_commit_paths(), "chore(chesslab): resume rejected (no analyzer change)", branch, max_retries)
                print(f"Resume rejected: {reason_ar}")
                return 0
            old_epoch = str(state.get("epochId") or "epoch-001")
            arch = auto_archive_epoch(old_epoch, cur_hash, cur_sha)
            state = arch["state"]
            defects = load_defects()
            seen = load_seen_hashes(limit=seen_limit)
            epoch_id = str(state.get("epochId") or "epoch-001")
            state["status"] = "RUNNING"
            state["statusReason"] = reason_ar
            state["lockedCommitSha"] = None
            state["lockedAnalyzerHash"] = None
            state["lockedAtUtc"] = None
            state["lastError"] = None
            reset_control()
            save_state(state, tz_name=tz_name)
            send_telegram_text(
                f"ChessLab {ver_label} ({epoch_id}) — تم قبول الاستئناف بعد تحديث حقيقي وأرشفة {old_epoch}.\n"
                f"commit: {(cur_sha or '-')[:10]} | analyzerHash: {cur_hash[:12]}…"
            )
        else:
            state["status"] = "RUNNING"
            state["statusReason"] = f"تم التشغيل/الاستئناف بواسطة {control.get('requestedBy') or 'telegram'}."
            state["lastError"] = None
            reset_control()
            save_state(state, tz_name=tz_name)

    if state["status"] != "RUNNING":
        print(f"ChessLab {ver_label} ({epoch_id}) exiting: status={state['status']} ({state.get('statusReason')})")
        return 1 if state["status"] == "ERROR_STOPPED" else 0

    gemini_cooldowns: Dict[str, float] = {}
    games_this_run = 0
    _check_github_rate_limit(state)

    print(
        f"ChessLab {ver_label} ({epoch_id}) loop started: status={state['status']} "
        f"maxRunSec={max_run_sec}s maxGamesPerRun={max_games_per_run} perGameBudget={per_game_timeout_sec}s",
        flush=True,
    )

    try:
        while True:
            elapsed = time.monotonic() - started
            stop_reason: str | None = None
            if elapsed >= max_run_sec:
                stop_reason = f"maxRunMinutes ({elapsed:.0f}s >= {max_run_sec}s)"
            elif games_this_run >= max_games_per_run:
                stop_reason = f"maxGamesPerRun ({games_this_run}/{max_games_per_run})"
            if stop_reason is not None:
                print(f"Safe checkpoint & handoff triggered: {stop_reason}.", flush=True)
                state["currentGame"] = None
                save_state(state, tz_name=tz_name)
                ok, msg = commit_and_push(
                    _state_commit_paths(),
                    f"chore(chesslab): handoff after {games_this_run} games ({epoch_id}, rev {rev_num})",
                    branch,
                    max_retries,
                )
                if not ok:
                    return 1
                h_ok, h_msg = trigger_workflow_handoff(workflow_file=workflow_file, branch=branch)
                print(f"Handoff result: ok={h_ok} {h_msg}", flush=True)
                return 0

            control = load_control()
            if control.get("command") == "pause":
                state["status"] = "PAUSED_MANUAL"
                state["statusReason"] = "تم الإيقاف مؤقتاً بناءً على طلب المستخدم."
                state["currentGame"] = None
                reset_control()
                save_state(state, tz_name=tz_name)
                commit_and_push(
                    _state_commit_paths(),
                    f"chore(chesslab): pause cleanly ({epoch_id}, rev {rev_num})",
                    branch,
                    min(2, max_retries),
                    git_timeout=25,
                )
                return 0
            if control.get("forcePromptRequested") or control.get("command") in ("generate_prompt", "release_now"):
                _, reason, selected = evaluate_escalation(
                    defects, config, force_prompt=True, analyzer_hash=cur_hash, state=state
                )
                res = emit_prompt_and_lock(
                    state,
                    defects,
                    selected,
                    reason,
                    cur_sha,
                    cur_hash,
                    send_telegram=True,
                    config=config,
                    cooldowns=gemini_cooldowns,
                    last_game_meta=state.get("lastGame"),
                )
                reset_control()
                save_defects(defects)
                save_state(state, tz_name=tz_name)
                commit_and_push(
                    _state_commit_paths(include_prompt=True, numbered_prompt_path=res["path"]),
                    f"chore(chesslab): manual release prompt {res['filename']} ({epoch_id}, rev {rev_num})",
                    branch,
                    min(2, max_retries),
                    git_timeout=25,
                )
                return 0

            # Phase 1 & 2: balanced diverse exploration + WATCHLIST steering
            total_all = int(state.get("totalGamesAllTime") or 0)
            avoid_source = state.get("lastDefectSource")
            avoid_bands = list(state.get("recentDefectBands") or [])
            game_meta = generate_next_game(
                config,
                seen,
                total_all,
                avoid_source=str(avoid_source) if avoid_source else None,
                avoid_bands=[str(b) for b in avoid_bands if b],
            )
            game_id = str(game_meta["id"])
            source = str(game_meta["source"])
            rating_band = str(game_meta.get("ratingBand") or "unknown")
            moves_fp = compute_moves_fingerprint(game_meta.get("pgn") or "")

            state["currentGame"] = {
                "id": game_id,
                "source": source,
                "rating": game_meta.get("rating"),
                "whiteRating": game_meta.get("whiteRating"),
                "blackRating": game_meta.get("blackRating"),
                "ratingBand": rating_band,
                "timeControl": game_meta.get("timeControl"),
                "category": game_meta.get("category"),
                "halfmoveClock": game_meta.get("halfmoveClock"),
                "movesFingerprint": moves_fp,
            }
            save_state(state, tz_name=tz_name)

            # Run real analyzer -> deterministic oracle -> read-only AI summary (ZERO defects from AI)
            print(
                f"[{epoch_id} run#{games_this_run + 1}/{max_games_per_run} t={time.monotonic() - started:.0f}s] "
                f"START game_id={game_id} source={source} band={rating_band}",
                flush=True,
            )
            t0 = time.monotonic()
            analyzer_result, analyzer_defects, _ = run_real_analyzer(
                game_meta["pgn"], game_id, config, repo_root=REPO_ROOT
            )
            t_an = time.monotonic() - t0
            print(
                f"[{epoch_id} {game_id}] analyzer done in {t_an:.1f}s "
                f"(plies={(analyzer_result or {}).get('plies')}, defects={len(analyzer_defects)})",
                flush=True,
            )
            t_or0 = time.monotonic()
            oracle_result, oracle_defects = verify_game_with_oracle(
                game_meta["pgn"], game_id, analyzer_result, config, game_meta=game_meta
            )
            t_or = time.monotonic() - t_or0
            print(
                f"[{epoch_id} {game_id}] oracle done in {t_or:.1f}s "
                f"(ran={oracle_result.get('oracleRan')}, timedOut={oracle_result.get('oracleTimedOut')}, defects={len(oracle_defects)})",
                flush=True,
            )
            det_defects = analyzer_defects + oracle_defects
            t_ai0 = time.monotonic()
            review = run_triple_review(
                game_meta=game_meta,
                analyzer_result=analyzer_result,
                oracle_result=oracle_result,
                deterministic_defects=det_defects,
                games_since_prompt=state.get("gamesSinceLastPrompt") or {},
                config=config,
                cooldowns=gemini_cooldowns,
            )
            t_ai = time.monotonic() - t_ai0
            duration_sec = round(time.monotonic() - t0, 2)
            if duration_sec > per_game_timeout_sec:
                print(
                    f"[{epoch_id} {game_id}] WARNING: game exceeded perGameTimeoutSec "
                    f"({duration_sec:.1f}s > {per_game_timeout_sec}s)",
                    flush=True,
                )
            print(
                f"[{epoch_id} {game_id}] review done in {t_ai:.1f}s (total={duration_sec:.1f}s)",
                flush=True,
            )

            plies_count = (analyzer_result or {}).get("plies")
            len_bucket = _length_bucket(plies_count)
            stratum = f"{source}:{rating_band}:{len_bucket}"

            # Strictly deterministic defects only — AI NEVER writes into defects.json
            new_defects_added = merge_defects(
                defects,
                det_defects,
                game_id,
                game_meta=game_meta,
                analyzer_hash=cur_hash,
            )
            record_seen_game(
                seen,
                str(game_meta.get("pgnHash") or moves_fp),
                game_id,
                limit=seen_limit,
                moves_fingerprint=moves_fp,
            )

            campaign_analyzed = int(state.get("campaignGamesAnalyzed") or 0) + 1
            state["campaignGamesAnalyzed"] = campaign_analyzed

            _update_campaign_buckets(
                state,
                defects,
                det_defects,
                epoch_id=epoch_id,
                game_id=game_id,
                stratum=stratum,
                total_games_in_epoch=campaign_analyzed,
            )

            if det_defects:
                state["lastDefectSource"] = source
                recent_bands = [str(b) for b in (state.get("recentDefectBands") or []) if b]
                if rating_band and rating_band not in recent_bands:
                    recent_bands.append(rating_band)
                state["recentDefectBands"] = recent_bands[-3:]
            elif state.get("lastDefectSource") == source:
                state["lastDefectSource"] = None

            gsp = dict(state.get("gamesSinceLastPrompt") or {})
            gsp["total"] = int(gsp.get("total") or 0) + 1
            if source in ("chesscom", "lichess", "stockfish", "edgeCase"):
                gsp[source] = int(gsp.get(source) or 0) + 1
            state["gamesSinceLastPrompt"] = gsp
            state["totalGamesAllTime"] = total_all + 1
            state["currentGame"] = None
            state["lastGame"] = {
                "id": game_id,
                "source": source,
                "rating": game_meta.get("rating"),
                "whiteRating": game_meta.get("whiteRating"),
                "blackRating": game_meta.get("blackRating"),
                "ratingBand": rating_band,
                "lengthBucket": len_bucket,
                "stratum": stratum,
                "timeControl": game_meta.get("timeControl"),
                "category": game_meta.get("category"),
                "halfmoveClock": game_meta.get("halfmoveClock"),
                "plies": plies_count,
                "durationSec": duration_sec,
                "movesFingerprint": moves_fp,
                "analyzerCaps": {
                    "white": (analyzer_result or {}).get("whiteCaps"),
                    "black": (analyzer_result or {}).get("blackCaps"),
                },
                "oracleCaps": (oracle_result.get("metrics") or {}).get("caps"),
                "newDefectsCount": new_defects_added,
                "geminiVerdict": review.get("geminiVerdict"),
                "groqVerdict": review.get("groqVerdict"),
                "openrouterVerdict": review.get("openrouterVerdict"),
                "advisorySummary": review.get("geminiSummary") or "",
            }
            state["openDefectsCount"] = count_open_defects(defects)
            for k, v in (review.get("apiHealthPatch") or {}).items():
                state.setdefault("apiHealth", {})[k] = v

            save_defects(defects)
            save_seen_hashes(seen)
            save_state(state, tz_name=tz_name)
            games_this_run += 1

            # Phase 3: Stop for Batch Release prompt ONLY on 1 of the 4 v8.0 conditions
            should_escalate, esc_reason, esc_defects = evaluate_escalation(
                defects, config, force_prompt=False, analyzer_hash=cur_hash, state=state
            )
            if should_escalate:
                p_res = emit_prompt_and_lock(
                    state,
                    defects,
                    esc_defects,
                    esc_reason,
                    cur_sha,
                    cur_hash,
                    send_telegram=True,
                    config=config,
                    cooldowns=gemini_cooldowns,
                    last_game_meta=state.get("lastGame"),
                )
                save_defects(defects)
                save_state(state, tz_name=tz_name)
                ok, msg = commit_and_push(
                    _state_commit_paths(include_prompt=True, numbered_prompt_path=p_res["path"]),
                    f"chore(chesslab): batch release {p_res['filename']} ({epoch_id}, {campaign_analyzed}/{campaign_target}, rev {rev_num})",
                    branch,
                    min(2, max_retries),
                    git_timeout=25,
                )
                print(f"Batch Release {p_res['filename']}: tg={p_res['telegramOk']} push_ok={ok} {msg}")
                return 0 if ok else 1

            ok, msg = commit_and_push(
                _state_commit_paths(),
                f"chore(chesslab): campaign {campaign_analyzed}/{campaign_target} {game_id} ({stratum}, {epoch_id}, rev {rev_num})",
                branch,
                max_retries,
            )
            if not ok:
                state["status"] = "ERROR_STOPPED"
                state["lastError"] = msg[:500]
                state["statusReason"] = "فشل رفع الحالة إلى GitHub."
                save_state(state, tz_name=tz_name)
                return 1

            print(
                f"[{epoch_id} {game_id}] SAVED & PUSHED campaign={campaign_analyzed}/{campaign_target} "
                f"run={games_this_run}/{max_games_per_run} t={time.monotonic() - started:.0f}s",
                flush=True,
            )
            if sleep_sec > 0:
                time.sleep(sleep_sec)

    except Exception as exc:
        err_text = redact_secrets(f"{type(exc).__name__}: {exc}")[:500]
        state["status"] = "ERROR_STOPPED"
        state["statusReason"] = "توقفت الحلقة بسبب خطأ تقني فادح."
        state["lastError"] = err_text
        state["currentGame"] = None
        save_state(state, tz_name=tz_name)
        commit_and_push(
            _state_commit_paths(),
            f"chore(chesslab): fatal error stop ({epoch_id}, rev {rev_num})",
            branch,
            max_retries,
            notify_on_failure=False,
        )
        send_telegram_text(
            format_repair_prompt_alert(
                "lab/main.py",
                err_text,
                "أصلح سبب توقف الحلقة (ERROR_STOPPED) مع الحفاظ على حماية ملفات lab/state وlab/archive وعدم فقدان أوامر control.json.",
            )
        )
        print(f"FATAL ERROR: {err_text}", file=sys.stderr, flush=True)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
