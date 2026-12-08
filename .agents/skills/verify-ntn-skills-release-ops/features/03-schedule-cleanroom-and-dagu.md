# Feature 03 — TCC Release Snapshot Sync & Dagu / GitHub Actions Template Parity

## Sub-features

- `syncReleaseSnapshotIdempotent` (`skills/ntn-skills/SKILL.md` SSoT sync into `release/skills/`, retirement of stale untracked `release/packages/cli/assets` & `dist/` build artifacts to OS Trash, and duplicate `typebox` peer cleanup)
- `ops/dagu/ntn-skills-upstream-sync.yaml` byte-parity with `ntn-skills schedule export dagu`

## How to get to it (user POV)

Operators running `ntn-skills schedule install` from `~/Documents/...` on macOS get a self-contained TCC-safe snapshot under `~/.local/share/ntn-skills/release`, or deploy `ops/dagu/ntn-skills-upstream-sync.yaml` directly to Dagu.

## Driving it with Test harness

```bash
bun test packages/core/test/scheduler-and-release-sync.test.ts </dev/null
```

## Gotchas

- Whenever `exportScheduleTemplateCommand({ target: "dagu" })` in `packages/core/src/schedule/scheduler.ts` changes, `ops/dagu/ntn-skills-upstream-sync.yaml` must be regenerated in the same commit or `scheduler-and-release-sync.test.ts` will fail.
