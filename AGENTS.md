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
- `packages/cli/src`: CLI commands, bundled self-contained `ntn-skills` guide (`assets/ntn-skills/SKILL.md`), unattended `upstream check|apply`, and native OS timer management (`schedule`).
- `packages/pi-extension/src`: Thin Pi extension (`$skill` inline injection + `skill_find` / `skill_load`).
- `ops/dagu/`: Reference Dagu DAG template exported by `ntn-skills schedule export --target dagu`.
- `verification/`: Formal TLA+ specifications and counterexample configs (see `.pi/skills/verify-ntn-skills/SKILL.md`).
- `.pi/skills/verify-ntn-skills/`: Live sandbox verification skill & feature map driving compiled `dist/bin.js`, local bare Git remotes, and the isolated Notion test library (`NTN_SKILLS_TEST_ONLY=1`).

## Quality Gates

```bash
bun run lint
bun run typecheck
NTN_SKILLS_TEST_ONLY=1 bun run test
```
