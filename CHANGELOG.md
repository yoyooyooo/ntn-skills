# Changelog

All notable changes to `ntn-skills` are documented in this file.

## [2.15.0 – 2.16.1] - 2026-12-24

### Added & Fixed
- **Clean Downstream Projection & `.ntn-pull.json` Manifest (`ntn-skills pull`)**: Added `--into <parent-dir>`, declarative `.ntn-pull.json` (`--manifest`, `--save`, `--prune`, `--check` exit `0`/`3`), 16-hex `rev`/`tree` drift tracking (`target_diverged` guard against clobbering committed downstream edits), and strictly zero `SKILL.md` comment or `.ntn-*` file injection inside projected skill directories.
- **Bundled Guide Coexistence**: Automatically retires redundant `_bundled` symlinks when the active Notion library already manages `ntn-skills` as `discoverable`.

## [2.14.5] - 2026-12-21

### Added & Fixed
- **Physical Cleanup of Verified Clean `:copy` Snapshots**: Verified unmodified v2 `.ntn-managed-copy.json` exports release disk blocks directly during updates, mode switches, and retirements while preserving OS Trash protection for `--force` dirty copies and legacy v1 directories.
- **Static Content & Storage Hygiene (`doctor`)**: Added `retained_resource_stub` detection, Notion-scoped `encoded_binary_payload` soft warnings (zero false positives on Git-backed binary assets), `authoring_portability`, `path_portability`, and orphan cache eviction.
- **Ordered `Files` Commit & Headless GitHub Tarball Fallback**: Commit Notion block children before updating `Files.SHA256` metadata to prevent torn reads, and automatically fall back to authenticated GitHub API tarballs when headless `git fetch` lacks interactive HTTPS credentials.

## [2.14.0 – 2.14.1] - 2026-12-19

### Added
- **Zero-Ceremony Agent Consumption & Execution**: Logical `displayDir` symlink paths (`exports -> by-name -> by-source`, zero raw `store/` hash leakage), self-describing `SkillPacket` headers (`Files:` and `Entrypoints:`), `ntn-skills path` and `ntn-skills run` (with deterministic `<script>` inference, adaptive `bun <-> node` / `python3` runtime cascade, and default `stdin` detach), supporting-file bundling in `load` / `skill_load`, and `ntn-skills self-update`.
- **Unified Local + Notion Pi Addressing**: Workspace `.agents/skills` discovery alongside Notion skills, `$skill/<subpath>` 4-tuple file-level deduplication, and `tool_call` `realpath` read-only write guard.

## [2.12.0 – 2.13.1] - 2026-12-16 to 2026-12-19

### Added
- **Strict Visibility Scope Fence & Ephemeral Cloud Credentials**: Server-side Notion filter pushdown (`scope.strict` + `Requires` closure), `readonly` mutation lock (`readonly_mode` / `scope_restricted` exit `2`), Linux `/dev/shm/ntn-skills-$UID/credentials.env` tmpfs discovery, and batched `git read-tree` sparse GitHub subtree pulls.

## [2.10.0 – 2.11.0] - 2026-12-14 to 2026-12-15

### Added & Fixed
- **Reachability Storage GC (`ntn-skills gc`)**: 24h grace-window reachability collection across `store/` revisions, expired `repos/{trees,subtrees}`, offline bare-repo `git gc --prune=14.days.ago`, and live-PID / `active-runs` lease protection (chained automatically into `schedule run sync-full`).
- **Lossless `ntn-text` Supporting Files & Alias Lineage Governance**: All UTF-8 `Files` entries store as lossless `ntn-text` code blocks; added `@alias` / `aliases:` lineage, `rm --into` (`--superseded-by`) automatic `Requires` rewiring, 4-plane reverse-reference gates, `ntn-skills config show|ignore`, and `doctor --strict` routing hygiene.

## [2.6.0 – 2.9.2] - 2026-12-05 to 2026-12-14

### Added
- **4-Layer Source Addressing, Multi-Root Nested Discovery & Co-Tenancy**: `by-source/<source>/<slug>` symlinks, two-stage Pi `$source/` autocomplete, `ntn-skills pack`, comma-separated `Root Prefix` with `*/skill` nested discovery, protected-branch `migrate --pr` isolated worktrees, one-shot `sync --upstream [--all]`, sealed read-only `:copy` exports, 5-tier export conflict classification, `Host Radar`, `local_upstreams[].readonly`, and `foreign_tame`.

## [2.0.1] - 2026-12-03

### Fixed
- **Per-Skill Fault Isolation & Cold-Sync Checkpoint Resume**: A single unreachable or force-pushed upstream Git source no longer aborts full-library `sync`; healthy skills materialize and export normally while surfacing targeted warnings, and intermediate Notion body caches checkpoint to disk so interrupted cold syncs resume with zero duplicate requests.
- **Cold-Sync Pruning & Concurrency**: Initial cold sync now skips `readSkillBody` on non-prefetched `manual` skills and parallelizes Notion page reads and snapshot materializations (`concurrency: 4`).
- **Source & Upstream Recovery Without Full-Sync Deadlock**: `source list`, `source set`, `source sync`, and `upstream check/apply` now query table metadata directly without requiring a prior full snapshot materialization.
- **Automatic Proxy Bypass for Tailscale & LAN Remotes**: Upstream Git and asset fetches automatically bypass `HTTP(S)_PROXY` for Tailscale MagicDNS, `.local`, `localhost`, RFC1918 private IPs, and Tailscale CGNAT (`100.64.0.0/10`) hosts.
- **Release Tag Alignment in `scripts/install.sh`**: `install.sh` now defaults to the latest stable `vX.Y.Z` release tag so `ntn-skills --version` matches the published npm release.

## [2.0.0] - 2026-12-03

### Added
- **Minimal 3-Table Notion Control Plane**: One-command `ntn-skills init` auto-bootstraps `Sources`, `Skills`, and `Files` tables with bidirectional relations on any blank Notion page.
- **3-Tier `Visibility` Routing (`always | discoverable | manual`)**:
  - `always`: Top-level host symlinks or managed directory copies;
  - `discoverable`: Auto-synthesized immutable local `skill-catalog` skill sharded by `Scenes`, pinning `Kind = router` strategy routers at the top with pre-materialized `store/` paths for 2-hop zero-plugin `Read` access across any agent host;
  - `manual`: Silent long-tail reserve woken on demand via `$skill`, `skill_find`/`skill_load`, `Requires`, or `ntn-skills load`.
- **Static `manifest.json` & `ntn-skills status`**: Machine-readable lockfile and governance summary covering Visibility distribution, Notion draft buffer, active upstream overlays, and 30-day local `Hot Loads`.
- **Three-Stage Skill Evolution**: Local incubation (`new` with automatic in-place adoption), isolated live overlay patching (`edit -> diff --remote -> push` & `reset-overlay`), and lossless Git graduation (`pull --clean`, `attach`, and subtree-pruned `upstream apply` auto-reconciliation).
- **Built-in Agent Guide & Diagnostics**: `ntn-skills skill` (`--path`, `--install`, `--uninstall`), `ntn-skills doctor`, precise `sync` pulled-diff & local-pending reporting, XDG Base Directory support (`XDG_DATA_HOME` / `XDG_CONFIG_HOME`), and native `launchd` / `systemd` / `dagu` / `github-actions` / `crontab` scheduling.
