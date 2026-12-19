---
name: verify-ntn-skills-formal
description: Project-local formal verification skill for ntn-skills (6 TLA+ state machines, 21 safety invariants, 22 single-fault counterexample specs, and /statechart views). Use before or after modifying sync watermarks, store publishing/GC, Pi $skill prefetching, provenance migrate/detach/PR/attach, ordered remote push recovery, or symlink/copy/bundled exports, and for /maintain-formal-verification-skill.
---

# Formally Verify ntn-skills State Machines

`ntn-skills` guards its six highest-consequence concurrency, crash-recovery, and multi-repository ordering invariants with TLA+ model checking (`verification/*.tla`), paired 1-to-1 with single-fault counterexample configs (`verification/*_Broken_*.cfg`), operator-language view projections (`verification/views/*.view.mjs`), and a deterministic code-sync ledger (`verification/manifest.json`).

## When a Change Touches Verified Code

Check the table below (mirrored machine-readably in `verification/manifest.json`) whenever a change edits any covered file:

| Model (`verification/`) | Covered Source Files & Entry Points | Plain-Language Promise & Harm Prevented | Single-Fault Counterexamples (`Able to fail`) |
| :--- | :--- | :--- | :--- |
| **`SyncOverlapWindow.tla`** | `packages/core/src/sync/sync-engine.ts` (`syncCommand`, `mainHashCache`, overlap watermark), `packages/core/src/domain/policy.ts`, `packages/core/src/notion/notion-client.ts` | Converges local `SKILL.md` to Notion even when web edits overlap an active sync or occur inside the same `:00.000Z` truncated server minute. | `_Broken_NoOverlap.cfg`, `_Broken_NoSettledBit.cfg` → `InvSettledMatchesRemote` |
| **`ImmutableStorePublish.tla`** | `packages/core/src/store/store.ts` (`publishImmutablePackage`, `pruneStore`), `packages/core/src/sync/sync-engine.ts` (`publishExportTarget`, `gcCommand`) | Readers never see a half-written package in `store/`, and reachability GC (`KeepRecentCount = 0`) never prunes an active or in-flight export target. | `_Broken_TornPackage.cfg` → `InvNoTornPackage`; `_Broken_DanglingExport.cfg` → `InvNoDanglingExport` |
| **`PiPrefetchInFlight.tla`** | `packages/pi-extension/src/index.ts`, `packages/pi-extension/src/local-and-guard.ts` (`makeInFlightKey`, `createPrefetchCoordinator`, 4-tuple file-level active-context dedup, unified local+Notion addressing & `tool_call` read-only guard) | Catalog revision upgrades mid-prefetch never deliver stale content, `Escape` never aborts a peer waiter, and a loaded `SKILL.md` never drops a subsequent `$skill/subpath` load. | `_Broken_StaleVersion.cfg` → `InvNoStaleVersionDelivered`; `_Broken_KillPeerWaiter.cfg` → `InvEscapeNeverKillsPeerWaiter`; `_Broken_SubpathDropped.cfg` → `InvSupportingSubpathNeverDropped` |
| **`ProvenanceCausalMigrate.tla`** | `packages/core/src/edit/provenance-migrate.ts` (`migrateSkillsCommand`, `attachSkillsBatchCommand`, `detachSkillsBatchCommand`), `packages/core/src/edit/edit-engine.ts` (`upstreamCheckOrApplyCommand`) | Cross-repo, protected-branch PR (`--pr` + post-merge `attach --rm-from-repo`), and two-step same-repo subdir relocations never prematurely rebind, falsely retire, or duplicate `SKILL.md`; zero-fork patches auto-detach instead of retiring on upstream delete. | `_Broken_CrossOrder.cfg` → `InvNoFalseRetireDuringCrossMigrate`; `_Broken_SameRepoGhost.cfg` → `InvNoDuplicateRepoSkillPaths`; `_Broken_ZeroForkRetire.cfg` → `InvZeroForkCustomNeverSilentlyRetired`; `_Broken_RelocateRace.cfg` → `InvSameRepoRelocateConvergesActive`; `_Broken_PrematurePrRebind.cfg` → `InvUnmergedPrNeverPrematurelyRebindsOrRetires` |
| **`PushOrderedCrashRecovery.tla`** | `packages/core/src/edit/edit-engine.ts` (`computeLocalDiff`, `pushSingleWorkdirInternal`, `createNewSkillCommand` post-materialize adoption, `withRetryableReadback`, `upstreamCheckOrApplyCommand`), `packages/core/src/notion/notion-client.ts` | Crashed pushes preserve `<workdir>` and resume idempotently without `--force`, half-applied bodies self-heal, `Custom Description` locks on push, and `autoResetCustomMain` syncs upstream `Description`. | `_Broken_EarlyTrash.cfg` → `InvNoLostLocalEditOnCrash`; `_Broken_NoSelfHeal.cfg` → `InvPartialPushSelfHealsWithoutFalseDrift`; `_Broken_UnlockedDesc.cfg` → `InvPushedDescriptionSurvivesUpstreamApply`; `_Broken_RetrySelfLock.cfg` → `InvNoSelfDriftLockOnRetry`; `_Broken_StaleDescOnAutoReset.cfg` → `InvAutoResetMainSyncsUpstreamDesc` |
| **`ExportCoexistenceAndCopyGuard.tla`** | `packages/core/src/sync/sync-engine.ts` (`planExportTarget`, `publishExportTarget`, `inspectManagedCopyDir`), `packages/cli/src/bundled-skill.ts` (`installBundledSkill`, `uninstallBundledSkill`), `packages/core/src/store/store.ts`, `packages/core/src/edit/batch-commands.ts` | `sync`/`export` never overwrite non-managed foreign folders or symlinks; default `:copy` seals `0444/0555` against silent writes; `.ntn-managed-copy.json` v2 SHA-256 checks never overwrite or trash `dirty_managed_copy` edits; bundled `:copy` force/uninstall stay symmetric. | `_Broken_ForeignClobber.cfg` → `InvForeignEntryUntouchedBySync`; `_Broken_DoubleTrash.cfg` → `InvNoBundledTransitionCrash`; `_Broken_CopyUninstall.cfg` → `InvBundledCopyCleanUninstall`; `_Broken_UnsealedCopy.cfg` → `InvDefaultCopySealedAgainstSilentWrite`; `_Broken_DirtyCopyClobber.cfg` → `InvDirtyManagedCopyNeverSilentlyLost` |

## Run the Formal Check (< 2s)

```bash
bash verification/run-tlc.sh
bun scripts/verify-governance.ts
```

Prerequisites: Java 21 (`JAVA_BIN` or Homebrew `openjdk@21`) and `tla2tools.jar` v1.8.0 at `~/.cache/tla2tools/tla2tools.jar` (or `TLA2TOOLS_JAR`). `run-tlc.sh` executes all 6 safety proofs and all 22 single-fault counterexample specs concurrently with an isolated `java.io.tmpdir`, asserting that every `*_Broken_*.cfg` fails on its exact named invariant and cleaning all `-metadir`, `tlc-*`, and `*_TTrace_*` artifacts on exit.

## Inspecting Statecharts & Counterexamples

Read every TLA+ state graph or invariant counterexample with the pstack `/statechart` skill, passing the matching view module in `verification/views/<Model>.view.mjs` (for `ImmutableStorePublish`, pass `--config verification/ImmutableStorePublish_Chart.cfg` to stay within the 500-state chart budget) and pointing `--out` at a scratch directory outside the repo.

- **Distinguishing a real bug from model drift**: Replay every counterexample step-by-step against the covered TypeScript functions. If every step can happen in the real code, report or fix the product bug without weakening any `INVARIANT`. If an indivisible action in `.tla` no longer matches the real code's step boundaries, update the `.tla` model from the code first, prove each invariant still fails on its `*_Broken_*.cfg`, and only then refresh `verification/manifest.json`.

## Advancing the Code-Sync Record (`verification/manifest.json`)

`scripts/verify-governance.ts` hashes every covered source file against `verification/manifest.json` (`coveredFileDigests` + `baseCommit`). Whenever you intentionally change a covered source file:
1. Audit the diff against the covering `.tla` model(s) (or run `/maintain-formal-verification-skill`);
2. Update the `.tla` model / `*_Broken_*.cfg` if step granularity or state fields changed, and re-run `bash verification/run-tlc.sh`;
3. Run `bun scripts/verify-governance.ts --update-formal-sync` **only after** confirming the TLA+ models accurately describe the current code.

## What Is Out of Scope

- Notion's server-side storage internals and network TLS framing are outside the TLA+ boundary; HTTP pagination, `429 Retry-After`, `commit_then_503` wire recovery, and >2000-char Markdown AST chunking are proven in `packages/core/test/wire-notion-and-upstream.test.ts` and the 18-action Statechart Oracle in `packages/core/test/property-and-state-fuzz.test.ts`.
