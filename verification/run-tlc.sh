#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
JAR="${TLA2TOOLS_JAR:-}"
if [ -z "$JAR" ]; then
  if [ -f "$HOME/.local/share/tla2tools/tla2tools.jar" ]; then
    JAR="$HOME/.local/share/tla2tools/tla2tools.jar"
  else
    JAR="$HOME/.cache/tla2tools/tla2tools.jar"
  fi
fi
if [ ! -f "$JAR" ]; then
  echo "ERROR: tla2tools.jar not found at $JAR. Set TLA2TOOLS_JAR=/path/to/tla2tools.jar" >&2
  exit 1
fi

JAVA_BIN="${JAVA_BIN:-java}"
if ! "$JAVA_BIN" -version >/dev/null 2>&1; then
  for cand in /opt/homebrew/opt/openjdk@21/bin/java /opt/homebrew/opt/openjdk/bin/java; do
    if [ -x "$cand" ]; then
      JAVA_BIN="$cand"
      break
    fi
  done
fi

META_ROOT="$(mktemp -d /tmp/ntn-skills-tlc-XXXXXX)"
cleanup() {
  rm -rf "$META_ROOT" "$SCRIPT_DIR"/*_TTrace_* >/dev/null 2>&1 || true
}
trap cleanup EXIT

cd "$SCRIPT_DIR"
MODELS=(SyncOverlapWindow ImmutableStorePublish PiPrefetchInFlight)
OK_PIDS=()
BROKEN_PIDS=()

# Launch all 6 TLC model checks (3 safety proofs + 3 counterexample specs) concurrently
for m in "${MODELS[@]}"; do
  "$JAVA_BIN" -XX:+TieredCompilation -XX:TieredStopAtLevel=1 -XX:+UseParallelGC \
    -cp "$JAR" tlc2.TLC -workers 1 -deadlock \
    -metadir "$META_ROOT/$m-ok" -config "${m}.cfg" "${m}.tla" \
    </dev/null > "$META_ROOT/${m}_ok.log" 2>&1 &
  OK_PIDS+=("$!")

  "$JAVA_BIN" -XX:+TieredCompilation -XX:TieredStopAtLevel=1 -XX:+UseParallelGC \
    -cp "$JAR" tlc2.TLC -workers 1 -deadlock \
    -metadir "$META_ROOT/$m-broken" -config "${m}_Broken.cfg" "${m}.tla" \
    </dev/null > "$META_ROOT/${m}_broken.log" 2>&1 &
  BROKEN_PIDS+=("$!")
done

for i in "${!MODELS[@]}"; do
  m="${MODELS[$i]}"
  if ! wait "${OK_PIDS[$i]}"; then
    echo "ERROR: ${m}.cfg failed!" >&2
    cat "$META_ROOT/${m}_ok.log" >&2
    exit 1
  fi
  summary="$(grep -E "states generated, [0-9,]+ distinct states found" "$META_ROOT/${m}_ok.log" | tail -n 1)"
  echo ">>> [PASS] ${m}.cfg — ${summary}"

  if wait "${BROKEN_PIDS[$i]}"; then
    echo "ERROR: ${m}_Broken.cfg unexpectedly passed without counterexample!" >&2
    cat "$META_ROOT/${m}_broken.log" >&2
    exit 1
  fi
  violation="$(grep -E "Error: Invariant .* is violated" "$META_ROOT/${m}_broken.log" | head -n 1)"
  if [ -z "$violation" ]; then
    echo "ERROR: ${m}_Broken.cfg failed without an invariant violation!" >&2
    cat "$META_ROOT/${m}_broken.log" >&2
    exit 1
  fi
  echo ">>> [COUNTEREXAMPLE] ${m}_Broken.cfg — ${violation}"
done

echo "All 3 TLA+ models + 3 counterexample specifications verified in parallel."
