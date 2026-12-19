# Feature 07 — Unattended Native Timers (`schedule`) & Built-in Agent Guide (`skill`)

Covers self-bootstrapping the built-in `ntn-skills` maintenance skill (`skill --path | --install | --uninstall`) and managing unattended background synchronization via OS timers or external orchestrators (`schedule install | status | run | uninstall | export`).

## Sub-features

- `ntn-skills skill [--path | --install [--dest <dir>] [--force] | --uninstall]`
- `ntn-skills schedule run <sync | sync-full | upstream> [--all]`
- `ntn-skills schedule export <dagu | github-actions | crontab> [--track-only]`
- `ntn-skills schedule install | status | uninstall`
- `ntn-skills self-update [--check] [--target <vX.Y.Z>]` & `ntn-skills sync --self-update`

## How to get to it (user POV)

On a new machine, `install.sh` links the bundled `ntn-skills` guide into `~/.agents/skills`, and the operator either enables native `launchd`/`systemd` background timers via `ntn-skills schedule install` or exports a declarative Dagu / GitHub Actions / Crontab template via `ntn-skills schedule export`.

## Driving it with CLI & Git harness

```bash
source "$VERIFY_ROOT/env.sh"

# 1. Built-in guide path, install into isolated export dir, and uninstall
$NTN_BIN skill --path > "$EVIDENCE_DIR/07-skill-path.txt"
$NTN_BIN skill --install --dest "$VERIFY_ROOT/export-bundled" --json > "$EVIDENCE_DIR/07-skill-install.json"
test -L "$VERIFY_ROOT/export-bundled/ntn-skills"
$NTN_BIN skill --uninstall --dest "$VERIFY_ROOT/export-bundled" --json > "$EVIDENCE_DIR/07-skill-uninstall.json"

# 2. Execute managed scheduled jobs & export external scheduler templates
$NTN_BIN schedule run sync --json > "$EVIDENCE_DIR/07-sched-run-sync.json"
$NTN_BIN schedule export dagu > "$EVIDENCE_DIR/07-dagu.yaml"
$NTN_BIN schedule export crontab > "$EVIDENCE_DIR/07-crontab.txt"
$NTN_BIN schedule status --json > "$EVIDENCE_DIR/07-sched-status.json"
```

## Gotchas

- Never run `ntn-skills schedule install` or `schedule uninstall` without isolated `LaunchAgents` / `systemd` paths on a shared developer machine unless intentionally updating the host's live background timers, because `launchctl` / `systemctl --user` mutate global user session timers. Use `schedule run` + `schedule export` + `schedule status` in shared verification sessions, and rely on `packages/core/test/scheduler-and-release-sync.test.ts` for isolated `launchAgentsDir` / `systemdUserDir` unit lifecycle checks.
