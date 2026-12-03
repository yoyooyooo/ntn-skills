---
name: verify-v2-invariants
description: Verify ntn-skills v2 local-layer formal TLA+ statecharts, non-atomic Notion API boundaries, and TypeScript fault-injection regressions.
---

# Verify ntn-skills v2 Invariants

Use this project skill (alongside `/statechart` modeling discipline) whenever modifying `sync-engine.ts`, `store.ts`, `edit-engine.ts`, `notion-client.ts`, or `packages/pi-extension/src/index.ts`.

## 1. Honest Boundary Calibration (Remote vs Local)

Notion REST API provides **no cross-page transaction**, **no atomic properties+blocks update**, and **no server-side conditional CAS**. Never collapse non-atomic remote calls into fake single TLA+ transitions:

- **Local Strong Guarantees (Formally Verified in `verification/`)**:
  1. `SyncOverlapWindow.tla` <-> `packages/core/src/domain/policy.ts` (`computeOverlapWindowIso`) + `packages/core/src/sync/sync-engine.ts` (`settled` minute-bucket bit):
     - Notion truncates `last_edited_time` to `:00.000Z`. Using `>= watermark - 2min` plus re-reading unsettled minute buckets guarantees convergence after same-minute double web edits.
  2. `ImmutableStorePublish.tla` <-> `packages/core/src/store/store.ts` (`publishImmutablePackage`, `pruneStore`) + `packages/core/src/sync/sync-engine.ts` (`publishExportTarget`):
     - Full file tree + `.ntn-manifest.json` are verified in staging before atomic `rename` into read-only `store/<lib8>/<skill-id>/<sha>/`; symlinks switch via `symlink(tmp) -> rename`; retention GC preserves `< 14d` OR newest 3 versions OR active export targets.
  3. `PiPrefetchInFlight.tla` <-> `packages/pi-extension/src/index.ts` (`createPrefetchCoordinator`):
     - `inFlight` keys include `(libraryId, skillId, effectiveRev)` so upstream `Pinned Commit` upgrades never coalesce onto stale prefetches; `Escape` detaches only the caller's `turnToken` and aborts `AbortController` iff `waiters.size === 0`.

- **Remote Pragmatic Guarantees (Tested via Deterministic Fault Injection)**:
  - Same-host `flock` + pre-write baseline hash check (`ConflictError` preserves `<workdir>`) + ordered writes (`Files` -> `SKILL.md` preserving row-1 `Upstream Files` child page -> `Skills` props/Revision) + `withRetryableReadback` on HTTP 503/timeout before retry.

## 2. Verification Commands

1. **Deterministic Unit & Fault-Injection Suite** (`NTN_SKILLS_TEST_ONLY=1`):
   ```bash
   NTN_SKILLS_TEST_ONLY=1 bun run test
   ```
2. **TLC Model Checking (< 5s total, 3 valid + 3 counterexample specs)**:
   ```bash
   TLA2TOOLS_JAR=/path/to/tla2tools.jar bash verification/run-tlc.sh
   ```
3. **Code Guard Fault-Injection Regression Check**:
   - Temporarily remove a guard in TypeScript (e.g., change `rec.waiters.size === 0` in `packages/pi-extension/src/index.ts` to `true`, or set `overlapMinutes = 0` in `computeOverlapWindowIso`), verify `bun test` fails immediately on the corresponding invariant test, then restore and re-verify green.
