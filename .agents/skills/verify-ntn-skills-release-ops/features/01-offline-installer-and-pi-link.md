# Feature 01 — Offline `install.sh` Bare-Repo Bootstrap, Tag Selection & `.bun-lock.sha256` Idempotency

## Sub-features

- `scripts/install.sh --repo file://<bare> --with-pi`
- Latest stable `vX.Y.Z` tag auto-selection via `git ls-remote --tags`
- `.bun-lock.sha256` stamp skipping redundant `bun install` on unchanged lockfile
- Fail-closed exit when `$NTN_SKILLS_HOME/release` exists as a non-git directory
- Passive 1-line `stderr` version-skew hint on `sync`/`doctor` (zero code mutation) and atomic `ntn-skills self-update [--check]` / `sync --self-update` tag switch + bundled guide refresh

## How to get to it (user POV)

Users install or upgrade `ntn-skills` via `curl -fsSL .../install.sh | bash -s -- --with-pi` without breaking existing `~/.pi/agent/extensions/ntn-skills` links or re-installing unchanged dependencies.

## Driving it with `verify-pack.ts`

```bash
bun run pack:verify
```

## Gotchas

- `install.sh` checks out `FETCH_HEAD` into `$NTN_SKILLS_HOME/release` as a real `.git` repository; `syncReleaseSnapshotIdempotent` preserves `release/scripts/` whenever `release/.git` is present, and `readBundledSkill()` resolves `release/skills/ntn-skills/SKILL.md` directly.
