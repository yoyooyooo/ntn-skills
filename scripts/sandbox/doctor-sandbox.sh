#!/usr/bin/env bash
set -euo pipefail

ARG_VERIFY_ROOT="${1:?Usage: doctor-sandbox.sh <verify-root>}"
VERIFY_ROOT="$ARG_VERIFY_ROOT"
# shellcheck source=/dev/null
source "$VERIFY_ROOT/env.sh"
VERIFY_ROOT="$ARG_VERIFY_ROOT"
export VERIFY_ROOT
export NTN_BIN_JS="${NTN_BIN_JS:-$REPO_ROOT/packages/cli/dist/bin.js}"

PROBE_DIR="$(mktemp -d "${TMPDIR:-/tmp}/ntn-doc-probe.XXXXXX")"
trap 'rm -rf "$PROBE_DIR"' EXIT

# Run version check, production write-guard check, test-library doctor & Git remote probes concurrently
EXPECTED_VER="$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$REPO_ROOT/packages/cli/package.json" | head -n 1)"

(node "$NTN_BIN_JS" --version </dev/null | awk '{print $NF}' | sed -E 's/^v//; s/\+[0-9a-f]+$//' > "$PROBE_DIR/ver.txt") &
P_VER=$!

PRIMARY_PROTECTED_ID="${NTN_SKILLS_PROTECTED_LIBRARY_IDS:-00000000-0000-4000-8000-000000000001}"
PRIMARY_PROTECTED_ID="${PRIMARY_PROTECTED_ID%%,*}"

(
  set +e
  node "$NTN_BIN_JS" init --root "$PRIMARY_PROTECTED_ID" </dev/null > "$PROBE_DIR/guard.out" 2>&1
  printf '%s' "$?" > "$PROBE_DIR/guard.rc"
) &
P_GUARD=$!

P_DOC=""
if [[ -s "$VERIFY_ROOT/config/credentials.env" ]]; then
  (node "$NTN_BIN_JS" doctor --json </dev/null > "$EVIDENCE_DIR/00-doctor-preflight.json") &
  P_DOC=$!
fi

(git -C "$VERIFY_ROOT/work-a" ls-remote origin >/dev/null && git -C "$VERIFY_ROOT/work-b" ls-remote origin >/dev/null) &
P_GIT=$!

wait "$P_VER" "$P_GUARD" "$P_GIT"
if [[ -n "$P_DOC" ]]; then
  wait "$P_DOC"
fi

# 1. Binary version freshness check
ACTUAL_VER="$(tr -d '\r\n' < "$PROBE_DIR/ver.txt")"
if [[ "$ACTUAL_VER" != "$EXPECTED_VER" ]]; then
  echo "[FAIL] dist/bin.js version ($ACTUAL_VER) != packages/cli/package.json ($EXPECTED_VER). Run 'bun run build'." >&2
  exit 1
fi

# 2. Production write-guard check: attempting to init/mutate protected production library MUST fail closed with exit 2
GUARD_RC="$(cat "$PROBE_DIR/guard.rc")"
GUARD_OUT="$(cat "$PROBE_DIR/guard.out")"
if [[ "$GUARD_RC" -ne 2 || "$GUARD_OUT" != *"Blocked write to production library"* ]]; then
  echo "[FAIL] Production guard did not fail closed with exit 2 & production_guard message (rc=$GUARD_RC): $GUARD_OUT" >&2
  exit 1
fi

# 3. Live Notion test library doctor check (if credentials present)
if [[ -s "$VERIFY_ROOT/config/credentials.env" ]]; then
  if ! grep -q '"ok"[[:space:]]*:[[:space:]]*true' "$EVIDENCE_DIR/00-doctor-preflight.json"; then
    echo "[FAIL] Sandbox doctor returned ok=false:" >&2
    cat "$EVIDENCE_DIR/00-doctor-preflight.json" >&2
    exit 1
  fi
fi

echo "[PASS] Sandbox doctor healthy (cli=v$ACTUAL_VER, testLib=$NTN_SKILLS_TEST_LIBRARY_ID, prodGuard=locked)."
