#!/usr/bin/env bash
set -euo pipefail

USE_TWIN=0
if [[ "${1:-}" == "--twin" ]]; then
  USE_TWIN=1
  shift
fi

EVIDENCE_DIR="${1:?Usage: setup-sandbox.sh [--twin] <evidence-dir>}"
mkdir -p "$EVIDENCE_DIR"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
NTN_BIN_JS="$REPO_ROOT/packages/cli/dist/bin.js"

if [[ ! -f "$NTN_BIN_JS" ]]; then
  (cd "$REPO_ROOT" && bun run build >/dev/null)
fi

SYNTHETIC_PROD_LIB_ID="00000000-0000-4000-8000-000000000001"
SYNTHETIC_TEST_LIB_ID="00000000-0000-4000-8000-000000000002"
PROD_LIB_ID="${NTN_SKILLS_PROTECTED_LIBRARY_IDS:-$SYNTHETIC_PROD_LIB_ID}"
if [[ "$USE_TWIN" -eq 0 && -z "${NTN_SKILLS_TEST_LIBRARY_ID:-}" ]]; then
  # Live Notion verification requires an explicit NTN_SKILLS_TEST_LIBRARY_ID; fall back to offline Wire-Twin when unset.
  USE_TWIN=1
fi
TEST_LIB_ID="${NTN_SKILLS_TEST_LIBRARY_ID:-$SYNTHETIC_TEST_LIB_ID}"
REAL_HOST_HOME="${NTN_SKILLS_REAL_HOME:-$HOME}"

VERIFY_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/ntn-verify-sandbox.XXXXXX")"
mkdir -p "$VERIFY_ROOT/user-home/.config" "$VERIFY_ROOT/user-home/.local/share" "$VERIFY_ROOT/user-home/.local/state" "$VERIFY_ROOT/user-home/.cache" "$VERIFY_ROOT/home" "$VERIFY_ROOT/config" "$VERIFY_ROOT/export-agents" "$VERIFY_ROOT/export-copy" "$VERIFY_ROOT/remotes" "$VERIFY_ROOT/trash"

# Copy NOTION_TOKEN into isolated 0600 credentials.env without echoing secrets (or fall back automatically to local loopback Wire-Twin!)
DEFAULT_CRED="${XDG_CONFIG_HOME:-$HOME/.config}/ntn-skills/credentials.env"
if [[ "$USE_TWIN" -eq 0 ]]; then
  if [[ -n "${NOTION_TOKEN:-}" ]]; then
    printf 'NOTION_TOKEN=%s\n' "$NOTION_TOKEN" > "$VERIFY_ROOT/config/credentials.env"
    chmod 600 "$VERIFY_ROOT/config/credentials.env"
  elif [[ -f "$DEFAULT_CRED" ]]; then
    grep -E '^(NOTION_TOKEN|GITHUB_TOKEN)=' "$DEFAULT_CRED" > "$VERIFY_ROOT/config/credentials.env" || true
    chmod 600 "$VERIFY_ROOT/config/credentials.env"
  fi
  if [[ ! -s "$VERIFY_ROOT/config/credentials.env" ]]; then
    USE_TWIN=1
  fi
fi

API_BASE_EXPORT=""
TWIN_PID=""
if [[ "$USE_TWIN" -eq 1 ]]; then
  printf 'NOTION_TOKEN=ntn_wire_twin_token\n' > "$VERIFY_ROOT/config/credentials.env"
  chmod 600 "$VERIFY_ROOT/config/credentials.env"
  bun "$SCRIPT_DIR/wire-twin-server.ts" "$VERIFY_ROOT/twin.url" "$TEST_LIB_ID" </dev/null >/dev/null 2>&1 &
  TWIN_PID="$!"
  printf '%s\n' "$TWIN_PID" > "$VERIFY_ROOT/twin.pid"
fi

# Provision two real bare Git remotes (repo-a.git & repo-b.git) + working clones concurrently while Wire-Twin boots
GIT_PIDS=()
for pair in "repo-a.git:work-a" "repo-b.git:work-b"; do
  (
    bare_name="${pair%%:*}"
    work_name="${pair##*:}"
    bare_dir="$VERIFY_ROOT/remotes/$bare_name"
    work_dir="$VERIFY_ROOT/$work_name"

    git init --bare -q -b main "$bare_dir"
    cat >> "$bare_dir/config" <<GCFG
[uploadpack]
	allowReachableSHA1InWant = true
	allowAnySHA1InWant = true
GCFG

    git init -q -b main "$work_dir"
    cat >> "$work_dir/.git/config" <<WCFG
[user]
	name = ntn-verify
	email = verify@ntn-skills.local
[remote "origin"]
	url = file://$bare_dir
	fetch = +refs/heads/*:refs/remotes/origin/*
WCFG
    printf '# %s\n' "$work_name" > "$work_dir/README.md"
    git -C "$work_dir" add README.md
    git -C "$work_dir" -c gc.auto=0 commit -q -m "chore: init $work_name"
    git -C "$work_dir" -c gc.auto=0 push -q -u origin main
  ) &
  GIT_PIDS+=("$!")
done

if [[ "$USE_TWIN" -eq 1 ]]; then
  for _ in $(seq 1 250); do
    [[ -s "$VERIFY_ROOT/twin.url" ]] && break
    sleep 0.02
  done
  if [[ ! -s "$VERIFY_ROOT/twin.url" ]]; then
    kill "$TWIN_PID" 2>/dev/null || true
    echo "[FAIL] Local Wire-Twin server failed to start." >&2
    exit 1
  fi
  TWIN_URL="$(tr -d '\r\n' < "$VERIFY_ROOT/twin.url")"
  API_BASE_EXPORT="export NTN_SKILLS_NOTION_API_BASE=\"$TWIN_URL\""
fi

cat > "$VERIFY_ROOT/env.sh" <<EOF
export REPO_ROOT="$REPO_ROOT"
export VERIFY_ROOT="$VERIFY_ROOT"
export EVIDENCE_DIR="$EVIDENCE_DIR"
export NTN_SKILLS_REAL_HOME="$REAL_HOST_HOME"
export HOME="$VERIFY_ROOT/user-home"
export XDG_CONFIG_HOME="$VERIFY_ROOT/user-home/.config"
export XDG_DATA_HOME="$VERIFY_ROOT/user-home/.local/share"
export XDG_STATE_HOME="$VERIFY_ROOT/user-home/.local/state"
export XDG_CACHE_HOME="$VERIFY_ROOT/user-home/.cache"
export NTN_SKILLS_HOME="$VERIFY_ROOT/home"
export NTN_SKILLS_CONFIG="$VERIFY_ROOT/config/config.json"
export NTN_SKILLS_TRASH_DIR="$VERIFY_ROOT/trash"
export NTN_SKILLS_TEST_ONLY="1"
export NTN_SKILLS_PROTECTED_LIBRARY_IDS="$PROD_LIB_ID"
export NTN_SKILLS_TEST_LIBRARY_ID="$TEST_LIB_ID"
export NTN_BIN_JS="$NTN_BIN_JS"
export NTN_BIN="node $NTN_BIN_JS"
$API_BASE_EXPORT
EOF

# shellcheck source=/dev/null
source "$VERIFY_ROOT/env.sh"

if [[ -s "$VERIFY_ROOT/config/credentials.env" ]]; then
  node "$NTN_BIN_JS" init \
    --root "$TEST_LIB_ID" \
    --export "$VERIFY_ROOT/export-agents" \
    --export "$VERIFY_ROOT/export-copy:copy" \
    --json </dev/null > "$EVIDENCE_DIR/00-init.json"
fi

for gp in "${GIT_PIDS[@]}"; do
  wait "$gp"
done

printf '%s\n' "$VERIFY_ROOT"
