---
name: verify-ntn-skills
description: Project-local end-to-end verification skill and feature map for ntn-skills (CLI dist/bin.js, full-direction Notion <-> Git provenance state machine, zero-fork Local Patch/Custom Description, stdio MCP, Pi extension, and TLA+ invariants). Use for /maintain-verification-skill or before shipping changes to sync, edit, migrate, store, Notion client, or Pi extension.
---

# Verify ntn-skills

Drives the compiled `packages/cli/dist/bin.js` binary across all CLI subcommands against an isolated filesystem sandbox, real local bare Git repositories (`repo-a.git` and `repo-b.git`), and either:
1. **Offline Loopback Wire-Twin Mode (`--twin`, or automatic when `NOTION_TOKEN` is absent)** — runs `scripts/sandbox/wire-twin-server.ts` on `http://127.0.0.1:<ephemeral-port>` so tokenless CI and offline sessions exercise 100% of the Feature Map against the real `dist/bin.js` binary in `< 2s` (complementing the automated in-process journey suite in `packages/cli/test/cli-e2e-feature-journeys.test.ts`); or
2. **Live Notion Sandbox Mode** — targets an explicitly supplied Notion integration test page (`NTN_SKILLS_TEST_LIBRARY_ID`, paired with `NTN_SKILLS_PROTECTED_LIBRARY_IDS`) under kernel-enforced production write locks (`NTN_SKILLS_TEST_ONLY=1`).

For formal TLA+ state-machine proofs and `/statechart` projections, use [`verify-ntn-skills-formal`](../verify-ntn-skills-formal/SKILL.md). For installer, tarball, and release state-machine checks, use [`verify-ntn-skills-release-ops`](../verify-ntn-skills-release-ops/SKILL.md).

## Launch

`ntn-skills` is a short-lived CLI (plus on-demand `mcp` stdio mode). Build the standalone bundle once, then provision a fresh isolated sandbox per verification pass:

```bash
bun run build </dev/null

EVIDENCE_DIR="$(mktemp -d "${TMPDIR:-/tmp}/ntn-verify-evidence.XXXXXX")"
# Pass --twin for instant offline loopback twin mode, or omit to use ~/.config/ntn-skills/credentials.env (auto-falls back to --twin if token absent)
VERIFY_ROOT="$(scripts/sandbox/setup-sandbox.sh --twin "$EVIDENCE_DIR" </dev/null)"
# shellcheck source=/dev/null
source "$VERIFY_ROOT/env.sh"
```

`scripts/sandbox/setup-sandbox.sh` performs 4 isolated setup steps without touching `~/.config/ntn-skills` or `~/.agents/skills`:
1. Allocates `$VERIFY_ROOT/{home,config,export-agents,export-copy}` and copies only `NOTION_TOKEN` (mode `0600`) from `~/.config/ntn-skills/credentials.env` (if present).
2. Exports `NTN_SKILLS_TEST_ONLY=1`, `NTN_SKILLS_PROTECTED_LIBRARY_IDS` (defaults to synthetic `00000000-0000-4000-8000-000000000001`), and `NTN_SKILLS_TEST_LIBRARY_ID` (defaults to synthetic `00000000-0000-4000-8000-000000000002` in `--twin` mode) in `$VERIFY_ROOT/env.sh`.
3. Initializes two real bare Git remotes (`$VERIFY_ROOT/remotes/repo-a.git` and `repo-b.git` with SHA-1 fetch enabled) and two working clones (`$VERIFY_ROOT/work-a` and `$VERIFY_ROOT/work-b`).
4. Bootstraps/binds the 3 Notion tables (`Sources`, `Skills`, `Files`) on `$NTN_SKILLS_TEST_LIBRARY_ID` via `$NTN_BIN init`.

Teardown is mandatory after every run (including failed runs):

```bash
scripts/sandbox/cleanup-sandbox.sh "$VERIFY_ROOT" "$EVIDENCE_DIR" </dev/null
```

## Doctor

Run the read-only health & isolation preflight before driving any feature, and again after any unexpected failure:

```bash
scripts/sandbox/doctor-sandbox.sh "$VERIFY_ROOT" </dev/null
```

`scripts/sandbox/doctor-sandbox.sh` verifies:
1. `packages/cli/dist/bin.js` exists and reports the current `packages/cli/package.json` version;
2. Attempting a mutating command against the protected production library ID (`$NTN_SKILLS_PROTECTED_LIBRARY_IDS`, default `00000000-0000-4000-8000-000000000001`) fails closed with `[ConflictError] Blocked write to production library` (exit code `2`);
3. `$NTN_BIN doctor --json </dev/null` against `$NTN_SKILLS_TEST_LIBRARY_ID` returns `"ok": true` with `0` failed checks;
4. Both local Git checkouts (`work-a`, `work-b`) push cleanly to their bare remotes.

When `--twin` is active (or `NOTION_TOKEN` is absent), `scripts/sandbox/setup-sandbox.sh` launches `scripts/sandbox/wire-twin-server.ts` on `127.0.0.1` (recording its PID in `$VERIFY_ROOT/twin.pid`) so all 7 feature journeys run end-to-end against `dist/bin.js` offline without `verified-unreachable` skips.

## Drive

Always source `$VERIFY_ROOT/env.sh` and invoke `$NTN_BIN` with `</dev/null` on non-interactive commands so subprocesses never hang on stdin:

```bash
source "$VERIFY_ROOT/env.sh"
$NTN_BIN status --json </dev/null | tee "$EVIDENCE_DIR/status.json"
$NTN_BIN doctor --json </dev/null | tee "$EVIDENCE_DIR/doctor.json"
```

Drive mapped user journeys in [`features/README.md`](features/README.md). Never mutate `$VERIFY_ROOT/home/store/` in place (snapshots are `0444/0555` immutable), and never bypass `$NTN_BIN` with internal TypeScript setters when proving CLI journeys.

## Evidence

All proof artifacts are written to `$EVIDENCE_DIR` (outside `$VERIFY_ROOT` so `cleanup-sandbox.sh` never deletes them):
- Command transcripts and JSON outputs (`*.json`, `*.log`);
- Pre/post `Skill ID` continuity assertions across `new -> migrate (Repo A) -> migrate (Repo B) -> detach (Notion)`;
- Direct Notion `Files` count verification (`overlays: []` after graduation, persisted count after `detach`);
- Materialized `$VERIFY_ROOT/export-agents/<skill>/SKILL.md` snapshots proving `Custom Description` locks, `Local Patch` materialization, and `Requires:` path injection;
- Final `$EVIDENCE_DIR/cleanup-summary.json` confirming test rows were archived (`in_trash: true`) in `$NTN_SKILLS_TEST_LIBRARY_ID`.

## Cleanup

```bash
scripts/sandbox/cleanup-sandbox.sh "$VERIFY_ROOT" "$EVIDENCE_DIR" </dev/null
```

`scripts/sandbox/cleanup-sandbox.sh`:
1. Queries active `Sources`, `Skills`, and `Files` pages inside `$NTN_SKILLS_TEST_LIBRARY_ID` (strictly refusing to run if the target ID is not `$NTN_SKILLS_TEST_LIBRARY_ID`) and archives test rows (`in_trash: true`) while preserving the 3 empty Notion data sources for fast future runs;
2. Moves `$VERIFY_ROOT` to the OS Trash (`/usr/bin/trash` on macOS, `gio trash` / XDG Trash on Linux — never `rm -rf` user paths);
3. Leaves `$EVIDENCE_DIR` intact and verifies proof files remain readable after teardown.

## Helpers

- `scripts/sandbox/setup-sandbox.sh [--twin] <evidence-dir>` — creates `$VERIFY_ROOT`, bare Git remotes, isolated config/trash, and live or loopback Wire-Twin Notion binding; prints `$VERIFY_ROOT` to stdout.
- `scripts/sandbox/wire-twin-server.ts <url-out-file> [<root-page-id>]` — ephemeral `127.0.0.1` Notion REST protocol twin backing `--twin` mode.
- `scripts/sandbox/doctor-sandbox.sh <verify-root>` — verifies binary build, production write-block guard, test library health, and Git remotes.
- `scripts/sandbox/cleanup-sandbox.sh <verify-root> <evidence-dir>` — stops any `twin.pid` started by setup (or archives live Notion test rows), trashes `$VERIFY_ROOT`, and confirms `$EVIDENCE_DIR` survived.
- `verification/run-tlc.sh` — runs TLC formal model checking across the 6 safety + 21 single-fault counterexample TLA+ specs when `TLA2TOOLS_JAR` is available.
