#!/usr/bin/env bash
set -euo pipefail

# Safe sequential Git push helper with jittered backoff and optional regeneration.
# Usage:
#   scripts/git_safe_push.sh --message "msg [skip ci]" [--regen-cmd "cmd"] -- path1 [path2 ...]

MESSAGE=""
REGEN_CMD=""
BRANCH="${GIT_SAFE_PUSH_BRANCH:-main}"
MAX_RETRIES="${GIT_SAFE_PUSH_RETRIES:-6}"
PATHS=()

while [[ $# -gt 0 ]]; do
  case "$1" in
    --message|-m)
      [[ $# -ge 2 ]] || { echo "git_safe_push: missing value for $1" >&2; exit 2; }
      MESSAGE="$2"
      shift 2
      ;;
    --regen-cmd)
      [[ $# -ge 2 ]] || { echo "git_safe_push: missing value for $1" >&2; exit 2; }
      REGEN_CMD="$2"
      shift 2
      ;;
    --branch)
      [[ $# -ge 2 ]] || { echo "git_safe_push: missing value for $1" >&2; exit 2; }
      BRANCH="$2"
      shift 2
      ;;
    --max-retries)
      [[ $# -ge 2 ]] || { echo "git_safe_push: missing value for $1" >&2; exit 2; }
      MAX_RETRIES="$2"
      shift 2
      ;;
    --)
      shift
      while [[ $# -gt 0 ]]; do
        PATHS+=("$1")
        shift
      done
      ;;
    *)
      echo "git_safe_push: unexpected argument '$1'" >&2
      exit 2
      ;;
  esac
done

if [[ -z "$MESSAGE" ]]; then
  echo "git_safe_push: --message is required" >&2
  exit 2
fi

if [[ "${#PATHS[@]}" -eq 0 ]]; then
  echo "git_safe_push: at least one path after -- is required" >&2
  exit 2
fi

if [[ "$MESSAGE" != *"[skip ci]"* ]]; then
  MESSAGE="${MESSAGE} [skip ci]"
fi

if ! git config user.name >/dev/null 2>&1; then
  git config user.name "github-actions[bot]"
fi
if ! git config user.email >/dev/null 2>&1; then
  git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
fi

sleep_jitter() {
  local attempt="$1"
  local base=$((attempt * 2))
  if (( base > 10 )); then
    base=10
  fi
  local jitter=$((RANDOM % 3))
  local wait_s=$((base + jitter))
  if (( wait_s < 2 )); then
    wait_s=2
  fi
  if (( wait_s > 12 )); then
    wait_s=12
  fi
  echo "git_safe_push: retry $attempt/$MAX_RETRIES after ${wait_s}s..." >&2
  sleep "$wait_s"
}

stage_paths() {
  for p in "${PATHS[@]}"; do
    if [[ -e "$p" || -L "$p" ]]; then
      git add -- "$p"
    elif git ls-files --error-unmatch -- "$p" >/dev/null 2>&1; then
      git add -u -- "$p"
    fi
  done
}

if [[ -n "$REGEN_CMD" ]]; then
  for attempt in $(seq 1 "$MAX_RETRIES"); do
    git fetch origin "$BRANCH"
    git reset --hard "origin/${BRANCH}"
    bash -c "$REGEN_CMD"
    stage_paths
    if git diff --cached --quiet; then
      echo "git_safe_push: no changes to commit for specified paths."
      exit 0
    fi
    git commit -m "$MESSAGE"
    if git push origin "HEAD:${BRANCH}"; then
      echo "git_safe_push: pushed regenerated commit on attempt ${attempt}."
      exit 0
    fi
    echo "git_safe_push: push failed on attempt ${attempt}." >&2
    if (( attempt == MAX_RETRIES )); then
      echo "git_safe_push: exhausted ${MAX_RETRIES} retries (regen mode)." >&2
      exit 1
    fi
    sleep_jitter "$attempt"
  done
else
  stage_paths
  if git diff --cached --quiet; then
    echo "git_safe_push: no changes to commit for specified paths."
    exit 0
  fi
  git commit -m "$MESSAGE"
  for attempt in $(seq 1 "$MAX_RETRIES"); do
    if git push origin "HEAD:${BRANCH}"; then
      echo "git_safe_push: pushed commit on attempt ${attempt}."
      exit 0
    fi
    echo "git_safe_push: push failed on attempt ${attempt}, pulling --rebase..." >&2
    git fetch origin "$BRANCH"
    if ! git rebase "origin/${BRANCH}"; then
      echo "git_safe_push: rebase conflict detected, aborting rebase." >&2
      if [[ -d .git/rebase-merge || -d .git/rebase-apply ]]; then
        git rebase --abort
      fi
      exit 1
    fi
    if (( attempt == MAX_RETRIES )); then
      echo "git_safe_push: exhausted ${MAX_RETRIES} retries (rebase mode)." >&2
      exit 1
    fi
    sleep_jitter "$attempt"
  done
fi

exit 1
