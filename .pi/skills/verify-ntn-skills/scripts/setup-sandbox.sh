#!/usr/bin/env bash
set -euo pipefail

EVIDENCE_DIR="${1:?Usage: setup-sandbox.sh <evidence-dir>}"
mkdir -p "$EVIDENCE_DIR"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../../../.." && pwd)"
NTN_BIN_JS="$REPO_ROOT/packages/cli/dist/bin.js"

if [[ ! -f "$NTN_BIN_JS" ]]; then
  (cd "$REPO_ROOT" && bun run build >/dev/null)
fi

PROD_LIB_ID="40c5636c-236e-80e1-b440-c6d4b8310b72"
TEST_LIB_ID="${NTN_SKILLS_TEST_LIBRARY_ID:-4295636c-236e-81e2-b468-ca0aecc3877e}"

VERIFY_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/ntn-verify-sandbox.XXXXXX")"
mkdir -p "$VERIFY_ROOT/home" "$VERIFY_ROOT/config" "$VERIFY_ROOT/export-agents" "$VERIFY_ROOT/export-copy" "$VERIFY_ROOT/remotes"

# Copy NOTION_TOKEN into isolated 0600 credentials.env without echoing secrets
DEFAULT_CRED="${XDG_CONFIG_HOME:-$HOME/.config}/ntn-skills/credentials.env"
if [[ -n "${NOTION_TOKEN:-}" ]]; then
  printf 'NOTION_TOKEN=%s\n' "$NOTION_TOKEN" > "$VERIFY_ROOT/config/credentials.env"
  chmod 600 "$VERIFY_ROOT/config/credentials.env"
elif [[ -f "$DEFAULT_CRED" ]]; then
  grep -E '^(NOTION_TOKEN|GITHUB_TOKEN)=' "$DEFAULT_CRED" > "$VERIFY_ROOT/config/credentials.env" || true
  chmod 600 "$VERIFY_ROOT/config/credentials.env"
fi

# Provision two real bare Git remotes (repo-a.git & repo-b.git) + working clones (work-a & work-b)
for pair in "repo-a.git:work-a" "repo-b.git:work-b"; do
  bare_name="${pair%%:*}"
  work_name="${pair##*:}"
  bare_dir="$VERIFY_ROOT/remotes/$bare_name"
  work_dir="$VERIFY_ROOT/$work_name"

  git init --bare -b main "$bare_dir" >/dev/null
  git -C "$bare_dir" config uploadpack.allowReachableSHA1InWant true
  git -C "$bare_dir" config uploadpack.allowAnySHA1InWant true

  git init -b main "$work_dir" >/dev/null
  git -C "$work_dir" config user.name "ntn-verify"
  git -C "$work_dir" config user.email "verify@ntn-skills.local"
  git -C "$work_dir" remote add origin "file://$bare_dir"
  printf '# %s\n' "$work_name" > "$work_dir/README.md"
  git -C "$work_dir" add README.md
  git -C "$work_dir" commit -m "chore: init $work_name" >/dev/null
  git -C "$work_dir" push -u origin main >/dev/null 2>&1
done

cat > "$VERIFY_ROOT/env.sh" <<EOF
export REPO_ROOT="$REPO_ROOT"
export VERIFY_ROOT="$VERIFY_ROOT"
export EVIDENCE_DIR="$EVIDENCE_DIR"
export NTN_SKILLS_HOME="$VERIFY_ROOT/home"
export NTN_SKILLS_CONFIG="$VERIFY_ROOT/config/config.json"
export NTN_SKILLS_TEST_ONLY="1"
export NTN_SKILLS_PROTECTED_LIBRARY_IDS="$PROD_LIB_ID"
export NTN_SKILLS_TEST_LIBRARY_ID="$TEST_LIB_ID"
export NTN_BIN="node $NTN_BIN_JS"
EOF

# shellcheck source=/dev/null
source "$VERIFY_ROOT/env.sh"

if [[ -s "$VERIFY_ROOT/config/credentials.env" ]]; then
  $NTN_BIN init \
    --root "$TEST_LIB_ID" \
    --export "$VERIFY_ROOT/export-agents" \
    --export "$VERIFY_ROOT/export-copy:copy" \
    --json </dev/null > "$EVIDENCE_DIR/00-init.json"
fi

printf '%s\n' "$VERIFY_ROOT"
