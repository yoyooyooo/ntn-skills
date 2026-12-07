# Feature 04 — Local App Upstreams (`config.local_upstreams`) & Multi-Target Exports

Covers tracking closed-source desktop app skill directories via `config.json` `local_upstreams` (hash-cached `upstream check | apply` preserving `Custom Description` & `Local Patch`), alongside `:symlink` and `:copy` export reconciliation.

## Sub-features

- `config.json` `local_upstreams: [{ dir, to, enabled? }]`
- `ntn-skills upstream check | apply [<local-target>] [--all | --include-manual] [--sync] [--full]`
- `ntn-skills sync [--upstream [--all | --include-manual] [--dry-run]]`
- `ntn-skills export [--to <dir> --skills ... | --spec ... | --dry-run]`
- Dual `:symlink` (`export-agents`) and `:copy` (`export-copy` with `.ntn-managed-copy.json`) targets

## How to get to it (user POV)

Users point `local_upstreams` at an app-bundled local directory once after `new --no-adopt`; background `upstream apply` syncs app updates into Notion while honoring `Custom Description` locks, and `sync` projects skills to both symlink hosts and sandbox `:copy` hosts.

## Driving it with CLI & Git harness

```bash
source "$VERIFY_ROOT/env.sh"

# Verify both symlink and managed-copy exports materialized from setup-sandbox.sh
test -L "$VERIFY_ROOT/export-agents/verify-flow"
test -f "$VERIFY_ROOT/export-copy/verify-flow/.ntn-managed-copy.json"
test -f "$VERIFY_ROOT/export-agents/skill-catalog/SKILL.md"
```

## Gotchas

- `:copy` mode only manages directories containing `.ntn-managed-copy.json` and never overwrites pre-existing unmanaged directories of the same name.
- `local_upstreams` caches `(dirDigest, skillRevision)` in `$NTN_SKILLS_HOME/local-upstreams-state.json` so unchanged directories incur zero Notion page-body reads.
