#!/usr/bin/env bash
set -euo pipefail

VERIFY_ROOT="${1:?Usage: doctor-sandbox.sh <verify-root>}"
# shellcheck source=/dev/null
source "$VERIFY_ROOT/env.sh"

# 1. Binary version freshness check
EXPECTED_VER="$(node -e 'console.log(JSON.parse(require("node:fs").readFileSync(process.env.REPO_ROOT + "/packages/cli/package.json", "utf8")).version)')"
ACTUAL_VER="$($NTN_BIN --version </dev/null | awk '{print $NF}' | sed 's/^v//')"
if [[ "$ACTUAL_VER" != "$EXPECTED_VER" ]]; then
  echo "[FAIL] dist/bin.js version ($ACTUAL_VER) != packages/cli/package.json ($EXPECTED_VER). Run 'bun run build'." >&2
  exit 1
fi

# 2. Production write-guard check: attempting to init/mutate protected production library MUST fail closed with exit 2
set +e
GUARD_OUT="$($NTN_BIN init --root 40c5636c-236e-80e1-b440-c6d4b8310b72 </dev/null 2>&1)"
GUARD_RC=$?
set -e
if [[ "$GUARD_RC" -ne 2 || "$GUARD_OUT" != *"Blocked write to production library"* ]]; then
  echo "[FAIL] Production guard did not fail closed with exit 2 & production_guard message (rc=$GUARD_RC): $GUARD_OUT" >&2
  exit 1
fi

# 3. Live Notion test library doctor check (if credentials present)
if [[ -s "$VERIFY_ROOT/config/credentials.env" ]]; then
  DOC_JSON="$($NTN_BIN doctor --json </dev/null)"
  printf '%s\n' "$DOC_JSON" > "$EVIDENCE_DIR/00-doctor-preflight.json"
  OK_VAL="$(printf '%s' "$DOC_JSON" | node -e 'const d=JSON.parse(require("node:fs").readFileSync(0,"utf8")); console.log(Boolean(d.ok));')"
  if [[ "$OK_VAL" != "true" ]]; then
    echo "[FAIL] Sandbox doctor returned ok=false:" >&2
    printf '%s\n' "$DOC_JSON" >&2
    exit 1
  fi
fi

# 4. Git remotes reachable
git -C "$VERIFY_ROOT/work-a" ls-remote origin >/dev/null
git -C "$VERIFY_ROOT/work-b" ls-remote origin >/dev/null

echo "[PASS] Sandbox doctor healthy (cli=v$ACTUAL_VER, testLib=$NTN_SKILLS_TEST_LIBRARY_ID, prodGuard=locked)."
