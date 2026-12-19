# ntn-skills Verification Feature Map

Maintained feature map for `.agents/skills/verify-ntn-skills/SKILL.md` (compatible with `/maintain-verification-skill`). Every feature file defines user-observable surfaces, real CLI + Git + Notion sandbox drive steps, proof assertions, and known gotchas.

## Feature Index

| Feature | File | Primary Surfaces |
| :--- | :--- | :--- |
| **1. Incubate, Graduate & Roundtrip** | [`01-incubate-and-graduate.md`](01-incubate-and-graduate.md) | `init`, `new`, `edit/diff/push`, `migrate` (`graduate`), `attach --all-matching` |
| **2. Cross-Repo Migrate & Detach** | [`02-cross-repo-migrate-and-detach.md`](02-cross-repo-migrate-and-detach.md) | `migrate --from-repo --to-repo --push`, `detach --rm-from-repo --push`, `upstream apply` |
| **3. Zero-Fork Customization & Validation** | [`03-zero-fork-customization.md`](03-zero-fork-customization.md) | `set --description`, `set --patch`, `push --overwrite`, `doctor` (`local_patches`) |
| **4. Local App Upstreams & Multi-Profile Exports** | [`04-local-upstreams-and-exports.md`](04-local-upstreams-and-exports.md) | `config.local_upstreams`, `upstream check/apply`, `export` (`:symlink` & `:copy`) |
| **5. Host Consumption & Formal Invariants** | [`05-host-consumption-and-formal-gates.md`](05-host-consumption-and-formal-gates.md) | `find`, `load [files...]`, `path`, `run [<script>]`, `mcp` stdio server, `skill-catalog`, Pi local+Notion `$skill[/subpath]` & write-guard |
| **6. Workspace Hygiene, Sources & Recovery** | [`06-workspace-hygiene-and-recovery.md`](06-workspace-hygiene-and-recovery.md) | `work list/clean`, `abort`, `pull --clean`, `reset-overlay`, `source list/info/add/set/sync`, `rm`, `status`, `telemetry` |
| **7. Unattended Schedule, Self-Update & Bundled Guide** | [`07-unattended-schedule-and-skill-guide.md`](07-unattended-schedule-and-skill-guide.md) | `schedule install/status/run/uninstall/export`, `self-update [--check]`, `sync --self-update`, `skill --path/--install/--uninstall` |
