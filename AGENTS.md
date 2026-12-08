# ntn-skills — Architecture & Agent Engineering Guide

`ntn-skills` is a Notion 3-table (`Sources` / `Skills` / `Files`) skill control-plane synchronizer, CLI, and lightweight Pi extension.

## Core Principles & Hard Invariants

1. **Zero-Latency Local Consumption**: Everyday agent sessions read immutable local files (`0444/0555`) via atomic symlinks or managed directory copies. No background daemon, no runtime Notion API calls during normal skill consumption, and no custom URI handles.
2. **Focused Scope**: Manages and distributes Agent Skills only; host provisioning and general fleet orchestration remain out of scope.
3. **Test Isolation Guard**: Automated and end-to-end tests against live Notion must target an isolated test library with `NTN_SKILLS_TEST_ONLY=1` alongside `NTN_SKILLS_PROTECTED_LIBRARY_IDS` / `NTN_SKILLS_TEST_LIBRARY_ID`. Never write test fixtures to a user's production library.
4. **Single Source of Truth**:
   - `Skills` page body is the sole storage for native `SKILL.md` content; `Skills.Name` and `Skills.Description` are authoritative for materialized frontmatter `name` and `description` (preserving all other valid frontmatter keys).
   - Upstream Git-backed skill pages mount a read-only `Upstream Files` child page at row 1 (automatically skipped when reading `SKILL.md` body).
   - `Files` stores only non-`SKILL.md` draft assets and upstream `override | delete` overlays.
5. **Consistency & Lifecycle Guarantees**:
   - **Local**: Full tree + `.ntn-manifest.json` verified in staging before atomic `rename` into `store/<lib8>/<skill-id>/<effectiveRev>/`; bounded GC preserves `< 14d` AND newest `3` versions AND all active export/catalog targets.
   - **Remote**: `push` acquires a per-skill local flock, verifies remote baseline hashes, applies ordered writes (`Files` -> `SKILL.md` -> `Skills` properties), performs readback recovery on transient HTTP 503/timeouts, and preserves `<workdir>` on conflict.
   - **Trash-Only Cleanup**: Never permanently unlink user or workspace files; move retired local artifacts to the OS Trash (`/usr/bin/trash` on macOS, XDG Trash on Linux).
6. **Pi Extension Boundaries**:
   - Gate interactive TUI components strictly on `ctx.mode === "tui"` (headless RPC hosts may set `hasUI === true` without supporting interactive TUI widgets).
   - Avoid import-time `realpath(process.argv[1])` assumptions so standalone compiled Bun binaries (`/$bunfs/root/pi`) load cleanly.

## Repository Layout

- `packages/core/src/{domain,notion,upstream,store,sync,edit,schedule,runtime}`: Effect-based core engine (`core.public.ts` is the sole package barrel).
- `packages/cli/src`: CLI commands, pure release semver state machine (`release-policy.ts`), bundled self-contained `ntn-skills` guide (`assets/ntn-skills/SKILL.md`), and stdio MCP server (`mcp-server.ts`).
- `packages/pi-extension/src`: Thin Pi extension (`$skill` inline injection + `skill_find` / `skill_load`).
- `ops/dagu/`: Reference Dagu DAG template exported by `ntn-skills schedule export dagu`.
- `verification/`: 6 TLA+ formal models, 21 single-fault counterexample configs, `/statechart` views (`verification/views/*.view.mjs`), and code-sync manifest (`verification/manifest.json`).
- `.pi/skills/` (mirrored at `.cursor/skills/`):
  - `verify-ntn-skills`: End-to-end CLI & 7-card feature map verification skill (offline loopback `--twin` mode or live Notion test library).
  - `verify-ntn-skills-formal`: Formal TLA+ & `/statechart` verification skill (`verification/run-tlc.sh`).
  - `verify-ntn-skills-release-ops`: Tarball, `install.sh`, `release.ts`, and scheduler/Dagu verification skill.

## Rule Enforcement Ledger

Every architectural invariant is enforced mechanically before or during CI (`scripts/verify-governance.ts` verifies that every gate below stays present):

| Rule / Mistake Class Prevented | Enforcing Gate(s) |
| :--- | :--- |
| Production Notion library never mutated during tests or verification | `packages/core/src/notion/notion-client.ts` (`NTN_SKILLS_TEST_ONLY=1`), `.pi/skills/verify-ntn-skills/scripts/doctor-sandbox.sh` |
| Sensitive credentials (`credentials.env`, `*.env`, keys, `.npmrc` tokens) & escaping symlinks never uploaded | `packages/core/src/edit/skill-dir-scan.ts`, `packages/core/test/export-edge-and-bundled.test.ts` |
| Minute-truncated Notion delta sync converges without stale cache misses | `verification/SyncOverlapWindow.tla`, `packages/core/test/property-and-state-fuzz.test.ts` |
| Immutable `0444/0555` store publish & retention GC never expose torn or dangling exports | `verification/ImmutableStorePublish.tla`, `packages/core/src/store/store.ts` |
| Cross-repo migration, same-repo subdir relocation & zero-fork customization never falsely retire or duplicate skills | `verification/ProvenanceCausalMigrate.tla`, `packages/core/src/edit/provenance-migrate.ts`, `packages/core/test/core-provenance-migrate.test.ts` |
| Non-atomic 3-step remote push preserves `<workdir>` on crash, self-heals body-before-props & locks `Custom Description` | `verification/PushOrderedCrashRecovery.tla`, `packages/core/src/edit/edit-engine.ts`, `packages/core/test/property-and-state-fuzz.test.ts` |
| `:symlink`, `:copy`, `_bundled` & foreign user directories coexist without clobbering or double-trashing | `verification/ExportCoexistenceAndCopyGuard.tla`, `packages/cli/src/bundled-skill.ts`, `packages/core/src/sync/sync-engine.ts` |
| Pi `$skill` prefetch keys by `effectiveRev` and ref-counts `Escape` cancellation; TUI gated on `ctx.mode === "tui"` | `verification/PiPrefetchInFlight.tla`, `packages/pi-extension/src/index.ts`, `packages/pi-extension/test/pi-extension.test.ts` |
| Zero wall-clock `setTimeout` flake in core concurrency/backoff/TTL & isolated `TMPDIR`/`NTN_SKILLS_TRASH_DIR` per test run | `packages/core/test/test-clock-semantics.test.ts`, `scripts/run-tests-parallel.ts`, `scripts/verify-coverage.ts` |
| Tarball dependency hygiene, Node binary smokes, offline `install.sh` idempotency & immutable release tags | `scripts/verify-pack.ts`, `packages/cli/src/release-policy.ts`, `packages/cli/test/release-semver-state.test.ts` |
| Dagu XDG template, bundled `SKILL.md` parity & red lines, all CLI commands, Feature Map, public-repo sanitization & TLA+ code-sync digests never drift | `scripts/verify-governance.ts`, `ops/dagu/ntn-skills-upstream-sync.yaml`, `packages/core/test/scheduler-and-release-sync.test.ts` |

## Quality Gates

```bash
NTN_SKILLS_TEST_ONLY=1 bun run check
bun run test:coverage
bash verification/run-tlc.sh
```
