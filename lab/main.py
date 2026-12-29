"""ChessLab v6.0 (rev 600) — Main game-by-game continuous orchestrator (`python -m lab.main`).

Strict 11-step loop:
1. Read `state.json` & `control.json`.
2. If `command == 'pause'`: switch to `PAUSED_MANUAL`, reset control, commit/push, exit 0.
3. If `WAITING_FOR_UPDATE` and `command == 'run'`: verify real analyzerHash change via `verify_new_update`.
   Reject resume if only `lab/state/*` changed. On accept, notify Telegram ONCE (allowed event #3).
4. If `forcePromptRequested` or `command == 'generate_prompt'`: generate & send `latest_prompt.md`, lock, exit 0.
5. Exit cleanly if status is `PAUSED_MANUAL`, `WAITING_FOR_UPDATE`, or `ERROR_STOPPED`.
6. Generate next diverse legal game (`game_factory`).
7. Save `currentGame` into `state.json`.
8. Run real analyzer (`analyzer_runner`) -> deterministic oracle (`oracle_verifier`) -> triple AI review (`ai_reviewer`).
9. Update `defects.json`, `seen_hashes.json`, `state.json` & atomic `commit_and_push` (zero `|| true`).
10. Evaluate escalation -> if triggered, write & send `latest_prompt.md` (allowed event #1), lock, push, exit 0.
11. Re-check `control.json`; hand off cleanly via `workflow_dispatch` when nearing `runner.maxRunMinutes`.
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
    _hash_game_ids,
    emit_prompt_and_lock,
    evaluate_escalation,
    is_legacy_or_incomplete_defect,
    merge_defects,
)
from .core.storage import (
    CONTROL_PATH,
    DEFECTS_PATH,
    LATEST_PROMPT_PATH,
    REPO_ROOT,
    SEEN_HASHES_PATH,
    STATE_PATH,
    commit_and_push,
    compute_analyzer_hash,
    count_open_defects,
    format_repair_prompt_alert,
    get_current_commit_sha,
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


def _check_github_rate_limit(state: Dict[str, Any]) -> None:
    """Measure real GitHub API rate limit if a token is available (no fake numbers)."""
    token = (os.environ.get("GH_PAT") or os.environ.get("GITHUB_TOKEN") or "").strip()
    if not token:
        return
    import json
    import urllib.request

    req = urllib.request.Request(
        "https://api.github.com/rate_limit",
        headers={
            "Authorization": f"Bearer {token}",
            "Accept": "application/vnd.github+json",
            "User-Agent": "ChessLab/6.0",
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


def main() -> int:
    started = time.monotonic()
    config = load_config()
    _raw_ver = str(config.get("schemaVersion") or "7.0").strip()
    ver_label = _raw_ver if _raw_ver.startswith("v") else f"v{_raw_ver}"
    rev_num = int(config.get("scriptRev") or 700)
    tz_name = str(config.get("timezone") or "Africa/Cairo")
    watch_paths = list(config.get("analyzerWatchPaths") or [])
    runner_cfg = config.get("runner") or {}
    max_run_sec = max(60, int(runner_cfg.get("maxRunMinutes") or 48) * 60)
    sleep_sec = max(0, int(runner_cfg.get("sleepBetweenGamesSec") or 2))
    branch = os.environ.get("GITHUB_REF_NAME", "").strip() or str(runner_cfg.get("branch") or "main")
    max_retries = int(runner_cfg.get("maxGitPushRetries") or 5)
    workflow_file = str(runner_cfg.get("workflowFile") or "chesslab-loop.yml")
    seen_limit = int((config.get("diversity") or {}).get("seenHashesLimit") or 5000)

    state = load_state()
    control = load_control()
    defects = load_defects()
    seen = load_seen_hashes(limit=seen_limit)

    cur_hash = compute_analyzer_hash(watch_paths)
    cur_sha = get_current_commit_sha()
    state["commitSha"] = cur_sha
    state["analyzerHash"] = cur_hash

    # Step 2: Manual pause command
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

    # Step 3: Manual prompt request works from any status
    if control.get("forcePromptRequested") or control.get("command") == "generate_prompt":
        _, reason, selected = evaluate_escalation(defects, config, force_prompt=True, analyzer_hash=cur_hash)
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
            f"chore(chesslab): emit manual prompt {res['filename']} (rev {rev_num})",
            branch,
            min(2, max_retries),
            git_timeout=25,
        )
        print(f"Manual prompt {res['filename']} emitted: tg={res['telegramOk']} push_ok={ok} {msg}")
        return 0 if ok else 1

    # Step 4: Resume command (with strict SHA-256 analyzerHash gate if locked)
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
            # Real update verified — allowed silent-policy event #3
            state["status"] = "RUNNING"
            state["statusReason"] = reason_ar
            state["lockedCommitSha"] = None
            state["lockedAnalyzerHash"] = None
            state["lockedAtUtc"] = None
            state["lastError"] = None
            reset_control()
            save_state(state, tz_name=tz_name)
            send_telegram_text(
                f"ChessLab {ver_label} — تم قبول الاستئناف بعد التحقق من تحديث حقيقي في المحلل.\n"
                f"commit: {(cur_sha or '-')[:10]} | analyzerHash: {cur_hash[:12]}…"
            )
        else:
            state["status"] = "RUNNING"
            state["statusReason"] = f"تم التشغيل/الاستئناف بواسطة {control.get('requestedBy') or 'telegram'}."
            state["lastError"] = None
            reset_control()
            save_state(state, tz_name=tz_name)

    # Step 5: Stop quietly if not RUNNING
    if state["status"] != "RUNNING":
        print(f"ChessLab {ver_label} exiting quietly: status={state['status']} ({state.get('statusReason')})")
        return 0

    gemini_cooldowns: Dict[str, float] = {}
    games_this_run = 0
    _check_github_rate_limit(state)

    try:
        while True:
            elapsed = time.monotonic() - started
            if elapsed >= max_run_sec:
                print(f"Approaching maxRunMinutes ({elapsed:.0f}s); dispatching safe handoff.")
                state["currentGame"] = None
                save_state(state, tz_name=tz_name)
                ok, msg = commit_and_push(
                    _state_commit_paths(),
                    f"chore(chesslab): handoff after {games_this_run} games (rev {rev_num})",
                    branch,
                    max_retries,
                )
                if not ok:
                    return 1
                h_ok, h_msg = trigger_workflow_handoff(workflow_file=workflow_file, branch=branch)
                print(f"Handoff result: ok={h_ok} {h_msg}")
                return 0

            # Re-check control before starting next game
            control = load_control()
            if control.get("command") == "pause":
                state["status"] = "PAUSED_MANUAL"
                state["statusReason"] = "تم الإيقاف مؤقتاً بناءً على طلب المستخدم."
                state["currentGame"] = None
                reset_control()
                save_state(state, tz_name=tz_name)
                commit_and_push(
                    _state_commit_paths(),
                    f"chore(chesslab): pause cleanly (rev {rev_num})",
                    branch,
                    min(2, max_retries),
                    git_timeout=25,
                )
                return 0
            if control.get("forcePromptRequested") or control.get("command") == "generate_prompt":
                _, reason, selected = evaluate_escalation(defects, config, force_prompt=True, analyzer_hash=cur_hash)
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
                    f"chore(chesslab): manual prompt {res['filename']} (rev {rev_num})",
                    branch,
                    min(2, max_retries),
                    git_timeout=25,
                )
                return 0

            # Step 6: Generate next diverse legal game (forced source + rating-band rotation after defects)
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
            rating_band = str(game_meta.get("ratingBand") or "")

            # Step 7: Record currentGame in state.json
            state["currentGame"] = {
                "id": game_id,
                "source": source,
                "rating": game_meta.get("rating"),
                "whiteRating": game_meta.get("whiteRating"),
                "blackRating": game_meta.get("blackRating"),
                "ratingBand": rating_band or None,
                "timeControl": game_meta.get("timeControl"),
                "category": game_meta.get("category"),
                "halfmoveClock": game_meta.get("halfmoveClock"),
            }
            save_state(state, tz_name=tz_name)

            # Step 8: Run real analyzer -> deterministic oracle -> zero-edit triple AI review
            t0 = time.monotonic()
            analyzer_result, analyzer_defects, _ = run_real_analyzer(
                game_meta["pgn"], game_id, config, repo_root=REPO_ROOT
            )
            oracle_result, oracle_defects = verify_game_with_oracle(
                game_meta["pgn"], game_id, analyzer_result, config, game_meta=game_meta
            )
            det_defects = analyzer_defects + oracle_defects
            review = run_triple_review(
                game_meta=game_meta,
                analyzer_result=analyzer_result,
                oracle_result=oracle_result,
                deterministic_defects=det_defects,
                games_since_prompt=state.get("gamesSinceLastPrompt") or {},
                config=config,
                cooldowns=gemini_cooldowns,
            )
            duration_sec = round(time.monotonic() - t0, 2)

            # Step 9: Merge defects (AI restricted strictly to minor semantic notes), update rotation memory, seen_hashes & state
            _forbidden_ai_cats = {"classification_mismatch", "tactical_mate_error", "logic_error"}
            ai_minor_only = [
                d for d in (review.get("aiDefects") or [])
                if str(d.get("severity") or "").lower() == "minor"
                and str(d.get("category") or "").lower() not in _forbidden_ai_cats
            ]
            all_defects = det_defects + ai_minor_only
            new_defects_added = merge_defects(
                defects,
                all_defects,
                game_id,
                game_meta=game_meta,
                analyzer_hash=cur_hash,
            )
            record_seen_game(seen, str(game_meta.get("pgnHash") or ""), game_id, limit=seen_limit)

            if all_defects:
                state["lastDefectSource"] = source
                recent_bands = [str(b) for b in (state.get("recentDefectBands") or []) if b]
                if rating_band and rating_band not in recent_bands:
                    recent_bands.append(rating_band)
                # Keep last 3 visited defect bands so other bands are prioritized before wrapping around
                state["recentDefectBands"] = recent_bands[-3:]
            elif state.get("lastDefectSource") == source:
                # Clear source avoidance once a clean rotated pass happens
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
                "ratingBand": rating_band or None,
                "timeControl": game_meta.get("timeControl"),
                "category": game_meta.get("category"),
                "halfmoveClock": game_meta.get("halfmoveClock"),
                "plies": (analyzer_result or {}).get("plies"),
                "durationSec": duration_sec,
                "analyzerCaps": {
                    "white": (analyzer_result or {}).get("whiteCaps"),
                    "black": (analyzer_result or {}).get("blackCaps"),
                },
                "oracleCaps": (oracle_result.get("metrics") or {}).get("caps"),
                "newDefectsCount": new_defects_added,
                "geminiVerdict": review.get("geminiVerdict"),
                "groqVerdict": review.get("groqVerdict"),
                "openrouterVerdict": review.get("openrouterVerdict"),
            }
            state["openDefectsCount"] = count_open_defects(defects)
            for k, v in (review.get("apiHealthPatch") or {}).items():
                state.setdefault("apiHealth", {})[k] = v

            save_defects(defects)
            save_seen_hashes(seen)
            save_state(state, tz_name=tz_name)
            games_this_run += 1

            # Step 10: Check escalation -> emit prompt + lock WAITING_FOR_UPDATE (allowed event #1)
            should_escalate, esc_reason, esc_defects = evaluate_escalation(
                defects, config, force_prompt=False, analyzer_hash=cur_hash
            )
            # Defense-in-depth guard: never lock WAITING_FOR_UPDATE without a confirmed non-legacy blocker
            # or a non-legacy significant defect with distinctGameIds >= sig_req on the current analyzerHash.
            if should_escalate:
                sig_req = int(((config.get("escalation") or {}).get("significantRepeatGames")) or 5)
                has_valid_trigger = any(
                    not is_legacy_or_incomplete_defect(d)[0]
                    and d.get("status") in ("open", "reopened")
                    and (
                        (d.get("severity") == "blocker" and len(_hash_game_ids(d, cur_hash)) >= 1)
                        or (d.get("severity") == "significant" and len(_hash_game_ids(d, cur_hash)) >= sig_req)
                    )
                    for d in esc_defects
                )
                if not has_valid_trigger:
                    should_escalate = False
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
                    f"chore(chesslab): game {game_id} escalated -> {p_res['filename']} (rev {rev_num})",
                    branch,
                    min(2, max_retries),
                    git_timeout=25,
                )
                print(f"Escalated {p_res['filename']}: tg={p_res['telegramOk']} push_ok={ok} {msg}")
                return 0 if ok else 1

            ok, msg = commit_and_push(
                _state_commit_paths(),
                f"chore(chesslab): verified game {game_id} ({source}) total={state['totalGamesAllTime']} (rev {rev_num})",
                branch,
                max_retries,
            )
            if not ok:
                state["status"] = "ERROR_STOPPED"
                state["lastError"] = msg[:500]
                state["statusReason"] = "فشل رفع الحالة إلى GitHub."
                save_state(state, tz_name=tz_name)
                return 1

            if sleep_sec > 0:
                time.sleep(sleep_sec)

    except Exception as exc:
        err_text = redact_secrets(f"{type(exc).__name__}: {exc}")[:500]
        state["status"] = "ERROR_STOPPED"
        state["statusReason"] = "توقفت الحلقة بسبب خطأ تقني فادح."
        state["lastError"] = err_text
        state["currentGame"] = None
        save_state(state, tz_name=tz_name)
        commit_and_push(_state_commit_paths(), f"chore(chesslab): fatal error stop (rev {rev_num})", branch, max_retries, notify_on_failure=False)
        # Allowed silent-policy event #2: fatal technical error with ready-to-copy repair prompt
        send_telegram_text(
            format_repair_prompt_alert(
                "lab/main.py",
                err_text,
                "أصلح سبب توقف الحلقة (ERROR_STOPPED) مع الحفاظ على حماية ملفات lab/state الأربعة وعدم فقدان أوامر control.json.",
            )
        )
        print(f"FATAL ERROR: {err_text}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
