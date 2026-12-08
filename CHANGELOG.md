# Changelog

All notable changes to `ntn-skills` are documented in this file.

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
