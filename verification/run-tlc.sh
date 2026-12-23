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
mkdir -p "$META_ROOT/tmp"
export TMPDIR="$META_ROOT/tmp"
cleanup() {
  rm -rf "$META_ROOT" "$SCRIPT_DIR"/*_TTrace_* >/dev/null 2>&1 || true
}
trap cleanup EXIT

cd "$SCRIPT_DIR"

# Each entry: KIND|SPEC|CFG|EXPECTED_INVARIANT
CHECKS=(
  "OK|SyncOverlapWindow|SyncOverlapWindow.cfg|"
  "BROKEN|SyncOverlapWindow|SyncOverlapWindow_Broken_NoOverlap.cfg|InvSettledMatchesRemote"
  "BROKEN|SyncOverlapWindow|SyncOverlapWindow_Broken_NoSettledBit.cfg|InvSettledMatchesRemote"
  "OK|ImmutableStorePublish|ImmutableStorePublish.cfg|"
  "BROKEN|ImmutableStorePublish|ImmutableStorePublish_Broken_TornPackage.cfg|InvNoTornPackage"
  "BROKEN|ImmutableStorePublish|ImmutableStorePublish_Broken_DanglingExport.cfg|InvNoDanglingExport"
  "OK|PiPrefetchInFlight|PiPrefetchInFlight.cfg|"
  "BROKEN|PiPrefetchInFlight|PiPrefetchInFlight_Broken_StaleVersion.cfg|InvNoStaleVersionDelivered"
  "BROKEN|PiPrefetchInFlight|PiPrefetchInFlight_Broken_KillPeerWaiter.cfg|InvEscapeNeverKillsPeerWaiter"
  "BROKEN|PiPrefetchInFlight|PiPrefetchInFlight_Broken_SubpathDropped.cfg|InvSupportingSubpathNeverDropped"
  "OK|ProvenanceCausalMigrate|ProvenanceCausalMigrate.cfg|"
  "BROKEN|ProvenanceCausalMigrate|ProvenanceCausalMigrate_Broken_CrossOrder.cfg|InvNoFalseRetireDuringCrossMigrate"
  "BROKEN|ProvenanceCausalMigrate|ProvenanceCausalMigrate_Broken_SameRepoGhost.cfg|InvNoDuplicateRepoSkillPaths"
  "BROKEN|ProvenanceCausalMigrate|ProvenanceCausalMigrate_Broken_ZeroForkRetire.cfg|InvZeroForkCustomNeverSilentlyRetired"
  "BROKEN|ProvenanceCausalMigrate|ProvenanceCausalMigrate_Broken_RelocateRace.cfg|InvSameRepoRelocateConvergesActive"
  "BROKEN|ProvenanceCausalMigrate|ProvenanceCausalMigrate_Broken_PrematurePrRebind.cfg|InvUnmergedPrNeverPrematurelyRebindsOrRetires"
  "OK|PushOrderedCrashRecovery|PushOrderedCrashRecovery.cfg|"
  "BROKEN|PushOrderedCrashRecovery|PushOrderedCrashRecovery_Broken_EarlyTrash.cfg|InvNoLostLocalEditOnCrash"
  "BROKEN|PushOrderedCrashRecovery|PushOrderedCrashRecovery_Broken_NoSelfHeal.cfg|InvPartialPushSelfHealsWithoutFalseDrift"
  "BROKEN|PushOrderedCrashRecovery|PushOrderedCrashRecovery_Broken_UnlockedDesc.cfg|InvPushedDescriptionSurvivesUpstreamApply"
  "BROKEN|PushOrderedCrashRecovery|PushOrderedCrashRecovery_Broken_RetrySelfLock.cfg|InvNoSelfDriftLockOnRetry"
  "BROKEN|PushOrderedCrashRecovery|PushOrderedCrashRecovery_Broken_StaleDescOnAutoReset.cfg|InvAutoResetMainSyncsUpstreamDesc"
  "OK|ExportCoexistenceAndCopyGuard|ExportCoexistenceAndCopyGuard.cfg|"
  "BROKEN|ExportCoexistenceAndCopyGuard|ExportCoexistenceAndCopyGuard_Broken_ForeignClobber.cfg|InvForeignEntryUntouchedBySync"
  "BROKEN|ExportCoexistenceAndCopyGuard|ExportCoexistenceAndCopyGuard_Broken_DoubleTrash.cfg|InvNoBundledTransitionCrash"
  "BROKEN|ExportCoexistenceAndCopyGuard|ExportCoexistenceAndCopyGuard_Broken_CopyUninstall.cfg|InvBundledCopyCleanUninstall"
  "BROKEN|ExportCoexistenceAndCopyGuard|ExportCoexistenceAndCopyGuard_Broken_UnsealedCopy.cfg|InvDefaultCopySealedAgainstSilentWrite"
  "BROKEN|ExportCoexistenceAndCopyGuard|ExportCoexistenceAndCopyGuard_Broken_DirtyCopyClobber.cfg|InvDirtyManagedCopyNeverSilentlyLost"
  "BROKEN|ExportCoexistenceAndCopyGuard|ExportCoexistenceAndCopyGuard_Broken_BundledDiscoverableShadow.cfg|InvBundledYieldsToDiscoverableSelf"
)

CPU_CORES="$(getconf _NPROCESSORS_ONLN 2>/dev/null || sysctl -n hw.ncpu 2>/dev/null || echo 4)"
MAX_PARALLEL="${TLC_MAX_PARALLEL:-$(( CPU_CORES > 8 ? 10 : CPU_CORES * 2 ))}"

PIDS=()
ACTIVE=0
for idx in "${!CHECKS[@]}"; do
  IFS='|' read -r _kind spec cfg _inv <<< "${CHECKS[$idx]}"
  "$JAVA_BIN" -XX:+TieredCompilation -XX:TieredStopAtLevel=1 -XX:+UseSerialGC -Xms32m -Xmx256m \
    -Djava.io.tmpdir="$META_ROOT/tmp" \
    -cp "$JAR" tlc2.TLC -workers 1 -deadlock \
    -metadir "$META_ROOT/m-$idx" -config "$cfg" "${spec}.tla" \
    </dev/null > "$META_ROOT/run-$idx.log" 2>&1 &
  PIDS[$idx]="$!"
  ACTIVE=$((ACTIVE + 1))
  if [ "$ACTIVE" -ge "$MAX_PARALLEL" ]; then
    wait "${PIDS[$((idx - MAX_PARALLEL + 1))]}" || true
    ACTIVE=$((ACTIVE - 1))
  fi
done

OK_COUNT=0
BROKEN_COUNT=0
for idx in "${!CHECKS[@]}"; do
  IFS='|' read -r kind spec cfg expected_inv <<< "${CHECKS[$idx]}"
  log="$META_ROOT/run-$idx.log"
  if [ "$kind" = "OK" ]; then
    if ! wait "${PIDS[$idx]}"; then
      echo "ERROR: ${cfg} (${spec}.tla) failed!" >&2
      cat "$log" >&2
      exit 1
    fi
    summary="$(grep -E "states generated, [0-9,]+ distinct states found" "$log" | tail -n 1)"
    echo ">>> [PASS] ${cfg} — ${summary}"
    OK_COUNT=$((OK_COUNT + 1))
  else
    if wait "${PIDS[$idx]}"; then
      echo "ERROR: ${cfg} unexpectedly passed without triggering ${expected_inv}!" >&2
      cat "$log" >&2
      exit 1
    fi
    violation="$(grep -E "Error: Invariant ${expected_inv} is violated" "$log" | head -n 1 || true)"
    if [ -z "$violation" ]; then
      echo "ERROR: ${cfg} failed, but did NOT violate expected invariant '${expected_inv}'!" >&2
      cat "$log" >&2
      exit 1
    fi
    echo ">>> [COUNTEREXAMPLE] ${cfg} — ${violation}"
    BROKEN_COUNT=$((BROKEN_COUNT + 1))
  fi
done

echo "All ${OK_COUNT} TLA+ safety models + ${BROKEN_COUNT} single-fault counterexample specs verified."
