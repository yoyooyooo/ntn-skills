# Feature 06 — Workspace Hygiene, Source Lifecycle, Overlay Reset, Governance Status & Telemetry

Covers the day-2 operational and recovery CLI subcommands: inspecting and cleaning edit workdirs (`work list`, `work clean`, `abort`), reachability-driven local storage garbage collection (`gc`), pulling clean directories (`pull --clean`), surgical vs full overlay rollback (`reset-overlay`), source lifecycle (`source list`, `source info`, `source add --root`, `source set --root`, `source sync --prune --include-retired`), soft retirement (`rm`), library governance (`status`), and request/usage telemetry (`telemetry`).

## Sub-features

- `ntn-skills edit <name>` -> `work list` -> `abort <workdir>` -> `work clean --days 7`
- `ntn-skills pull [<name...>] [--into <parent-dir>] [--manifest <path>] [--save] [--prune] [--check] [--with-requires] [--no-bake-patch] [--force] [--dry-run]` / `ntn-skills pull <name> <target-dir> --clean`
- `ntn-skills reset-overlay <name> [<path>]`
- `ntn-skills source list`, `source info <src>`, `source add [--root <prefix>] [--profiles <p1,p2>]`, `source set [--root <prefix>]`, `source sync [--prune] [--include-retired] [--profiles <p1,p2>]` (plus automatic uniform `childSkills` profile inheritance on `source sync` & `upstream apply`)
- `ntn-skills rm <name...> [--rm-from-repo [--from-repo <dir>] [--push]] [--archive] [--dry-run]` (soft retire tombstone for third-party sources; owned-repo bilateral Git + Notion Trash removal via `local_upstreams`)
- `ntn-skills gc [--dry-run] [--grace-hours 24] [--no-git-gc] [--json]`
- `ntn-skills status [--days 30]` & `ntn-skills telemetry [--hours 24]`

## How to get to it (user POV)

During multi-day skill maintenance, operators inspect pending edit directories, abort stale edits, roll back an unwanted overlay file on an upstream skill, soft-retire deprecated skills without deleting Notion pages, restore a retired upstream skill when needed, and review 30-day usage/request telemetry.

## Driving it with CLI & Git harness

```bash
source "$VERIFY_ROOT/env.sh"

# 1. Open edit workdir, inspect via work list, then abort cleanly
WDIR="$($NTN_BIN edit verify-dep)"
$NTN_BIN work list --json > "$EVIDENCE_DIR/06-work-list.json"
$NTN_BIN abort "$WDIR"
$NTN_BIN work clean --days 7 --json > "$EVIDENCE_DIR/06-work-clean.json"

# 2. Pull clean snapshot to external folder
$NTN_BIN pull verify-dep "$VERIFY_ROOT/pulled-dep" --clean
test -f "$VERIFY_ROOT/pulled-dep/SKILL.md"

# 3. Source lifecycle + soft rm + source sync --include-retired + reset-overlay + status + telemetry
$NTN_BIN source list --json > "$EVIDENCE_DIR/06-sources.json"
$NTN_BIN source info repo-a --json > "$EVIDENCE_DIR/06-source-info.json"
$NTN_BIN source set repo-a --policy track
$NTN_BIN status --days 30 --json > "$EVIDENCE_DIR/06-status.json"
$NTN_BIN gc --dry-run --json > "$EVIDENCE_DIR/06-gc-dry-run.json"
$NTN_BIN gc --json > "$EVIDENCE_DIR/06-gc.json"
$NTN_BIN telemetry --hours 24 --json > "$EVIDENCE_DIR/06-telemetry.json"

# Reverse-reference guard blocks bare rm verify-dep (exit 2), then rm --into verify-flow rewires lineage cleanly (exit 0)
set +e
$NTN_BIN rm verify-dep --json > "$EVIDENCE_DIR/06-rm-blocked.json"
RM_RC=$?
set -e
test "$RM_RC" -eq 2
$NTN_BIN rm verify-dep --into verify-flow --json > "$EVIDENCE_DIR/06-rm.json"
```

## Gotchas

- `rm` sets `Enabled = false, Visibility = manual, Status = retired` while preserving `Origin` so default `source sync` and `upstream apply` never resurrect retired upstream skills unless `--include-retired` is passed explicitly (`ntn-skills source sync <src> --include-retired`).
- `reset-overlay <name> <path>` resets a single file override/tombstone (or `SKILL.md` web preview drift), whereas omitting `<path>` resets `Custom Main = false` and archives all `Files` overlays on that skill.
