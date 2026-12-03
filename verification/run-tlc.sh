#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
JAR="${TLA2TOOLS_JAR:-$HOME/.local/share/tla2tools/tla2tools.jar}"
if [ ! -f "$JAR" ]; then
  echo "ERROR: tla2tools.jar not found at $JAR. Set TLA2TOOLS_JAR=/path/to/tla2tools.jar" >&2
  exit 1
fi

META_ROOT="$(mktemp -d /tmp/ntn-skills-tlc-XXXXXX)"
cleanup() {
  if [ -x /usr/bin/trash ]; then
    /usr/bin/trash "$META_ROOT" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

cd "$SCRIPT_DIR"
for m in SyncOverlapWindow ImmutableStorePublish PiPrefetchInFlight; do
  echo ">>> Checking $m.cfg (expect PASS)"
  java -XX:+UseParallelGC -cp "$JAR" tlc2.TLC -deadlock -metadir "$META_ROOT/$m-ok" -config "${m}.cfg" "${m}.tla" </dev/null
  echo ">>> Checking ${m}_Broken.cfg (expect COUNTEREXAMPLE)"
  if java -XX:+UseParallelGC -cp "$JAR" tlc2.TLC -deadlock -metadir "$META_ROOT/$m-broken" -config "${m}_Broken.cfg" "${m}.tla" </dev/null > "$META_ROOT/${m}_broken.log" 2>&1; then
    echo "ERROR: ${m}_Broken.cfg unexpectedly passed without counterexample!" >&2
    exit 1
  fi
  grep -E "Error: Invariant .* is violated" "$META_ROOT/${m}_broken.log"
done

echo "All 3 TLA+ models + 3 counterexample specifications verified."
