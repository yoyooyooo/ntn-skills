---
name: "ntn-skills"
description: "Maintain Notion 3-table Skills library, upstream Git sources, and sync schedules via ntn-skills CLI. Use ONLY to manage skills/sources/timers; NEVER load for consuming skills."
---

# ntn-skills — Control-Plane Maintenance & Scheduling Guide

## 0. 5-Second Maintenance Decision Table & Two Operational Red Lines

| Scenario | Canonical Command / Loop | Mechanism & Convergence Outcome |
| :--- | :--- | :--- |
| **1. Zero-fork description / host patch** | `ntn-skills set "<name-or-source/name>" --description "..."` / `--patch '@replace "old" => "new"'` | Keeps `Custom Main = false`; upstream Git updates stack local description locks and patches losslessly |
| **2. Edit body / scripts in sandbox** | `WORKDIR=$(ntn-skills edit "<name-or-source/name>")` -> test locally -> `ntn-skills diff "<name-or-source/name>" --remote` -> `ntn-skills push "<name-or-source/name>"` | Edits inside isolated `work/` sandbox, checks remote baseline drift, refreshes exports on push, and retires workdir to OS Trash |
| **3. Rescue accidental in-place edits** | `ntn-skills push "<dir>" --to "<name-or-source/name>" --overwrite --adopt` | Adopts unpacked export directory or dirty `:copy` back into Notion, moves local dir to Trash, and restores managed symlink / sealed `:copy` |
| **4. Graduate back to Git repository** | Owned repo push: `ntn-skills migrate "<name-or-source/name...>" --to-repo <repo> --push` (alias `graduate`)<br>Protected-branch PR: `ntn-skills migrate "<name-or-source/name...>" --to-repo <repo> --pr` (never `reset-overlay`/`rm` pre-merge; post-merge run `ntn-skills sync --upstream [--all]` for same-source, or `ntn-skills attach <name> --source <src> --clear-patches` for new drafts / cross-repo) | `--push` atomically rebinds in place and zeroes overlays; `--pr` keeps Notion overlays as pre-merge fallback, then post-merge same-source `sync --upstream` auto-zeroes `Custom Main`, baked `Local Patch`, and redundant overlays (unbound drafts / cross-repo rebind via `attach --clear-patches`) |
| **5. Provenance-aware exit / cross-repo move** | Third-party repo: `ntn-skills rm "<name-or-source/name>"`<br>Owned repo: `ntn-skills rm "<name-or-source/name...>" --rm-from-repo --push`<br>Cross-repo move: `ntn-skills migrate "<name-or-source/name...>" --to-repo <repo-B> --from-repo <repo-A> --push` | Third-party soft-retires with anti-reimport tombstone; owned repo deletes bilaterally from Git + moves Notion row to Trash; **`--from-repo` is strictly for cross-repo `Repo A != Repo B`** (never pass `--from-repo` for same-repo graduation) |

### Two Operational Red Lines (Never Violate)
1. **Red Line 1 — Never edit consumer projections or `store/` in place**: Never directly edit or `chmod` force-write `~/.agents/skills/` symlinks, managed `:copy` directories (sealed read-only by default), or `~/.local/share/ntn-skills/store/` snapshots; always disambiguate duplicate active skill names across sources as `<source>/<name>`.
2. **Red Line 2 — Never modify skill pages via generic Notion MCP or page-write tools (such as `notion-update-page`)**: Generic page writes corrupt the row-1 read-only `Upstream Files` child page anchor, `Preview Hash` / `Revision` digest locks, chunked long code blocks, and Base64 binary attachment contracts.

## 1. Core Mental Model & Hard Invariants

1. **Strict Consumer vs. Maintainer Separation**
   - **Everyday skill consumption**: Read local exported paths directly per system prompt, or use `skill_find` / `skill_load` / `$skill` (`$source/skill` for cross-source duplicates) in MCP / Pi; **never** invoke maintenance commands from this guide during ordinary tasks.
   - **Management & operations**: Always use the `ntn-skills` CLI (`~/.local/bin/ntn-skills` when `~/.local/bin` is absent from non-login `PATH`). Non-interactive CLI calls auto-detach `stdin` by default (no `</dev/null` needed; pass `ntn-skills run --stdin ...` only when piping standard input into a script). Pass `--json` for structured parsing.
   - **Global `--json` error envelope**: Passing `--json` anywhere on any command (across business conflicts, missing flags, or unexpected exceptions) guarantees a single valid JSON object on `stdout`: `{ ok: false, error: { code, tag, kind, exitCode, message, details, hints } }`.
2. **Immutable Read-Only `store/` & Sealed `:copy` by Default**
   - `~/.local/share/ntn-skills/store/<lib8>/<skill-id>/<effectiveRev>/` is an immutable `0444/0555` snapshot. `:copy` exported directories are likewise sealed `0444/0555` by default with `.ntn-managed-copy.json` (schema v2 full-file SHA-256 manifest: locally altered copies trigger the `dirty_managed_copy` guard instead of silent clobbering; verified clean v2 copies are physically released on revision updates, symlink switches, or retirement, whereas `--force` dirty overwrites and legacy manifest-less copies move to OS Trash).
   - Declare `<dir>:copy:writable` (or `"writable": true` in export config) only when a target host runtime must write cache/state files inside skill directories.
3. **Minimal 3-Table (`Sources` / `Skills` / `Files`) SSoT Rules**
   - `Skills` page body is the sole home for native or overridden `SKILL.md`; `Skills.Name` and `Skills.Description` are the sole authority for materialized frontmatter `name`/`description` (all other valid frontmatter fields are preserved verbatim).
   - Upstream Git-backed Skill pages mount a read-only `Upstream Files` child page at row 1. Consumers use the Git SSoT while `Custom Main = false`; modifying `SKILL.md` via `edit -> push` sets `Custom Main = true` automatically.
   - `Files` stores only non-`SKILL.md` native supporting files and partial overlays (`Status = override` or `Status = delete` tombstones masking upstream files). Only the `Skills` main body renders as native Notion rich-text blocks for web reading; all UTF-8 supporting text files (including `.md`, scripts, and configs) are stored as `ntn-text` code blocks for 100% byte-lossless `Files.SHA256` fidelity and compact transfer volume (graduate multi-file reference docs needing native GFM/math rendering into a Git Source and jump via `Upstream Files`). Small binaries `<= 200 KB` (e.g. PNG icons) round-trip losslessly via Base64; **never encode audio, archives, or compiled binaries as `.b85` / `.b64` or `>= 32 KB` Base64/Base85 strings disguised as text inside Notion code blocks** (triggers `encoded_binary_payload` soft warning and bloats Notion block chunks & `catalog.json`):
     - **Mature skill package**: Run `ntn-skills graduate <name> --to-repo <owned-skills-repo> --push` into an owned Git Source (stores binaries and multi-file sources natively; `Files` rows reset to zero).
     - **Draft or single large asset**: Commit non-text/large files under top-level `assets/<skill-slug>/<file>` in an owned skills repo (no `SKILL.md`, so never scanned as a standalone skill), push, and populate `External URL` (prefer exact commit-SHA GitHub Raw URLs; private repos reuse local `GITHUB_TOKEN` / `gh` auth automatically) + `SHA256` on the Notion `Files` row with an empty page body.
4. **Provenance-Safe Deletion & Environment Isolation**
   - **Third-party tombstones vs. owned-repo bilateral removal**: Retire unwanted third-party sub-skills via `ntn-skills rm <name-or-source/name>` (soft-marks `Status=retired, Enabled=false, Visibility=manual`, preserving the `Origin` tombstone against re-import while withdrawing local exports). For **owned Git repositories** (bound in `config.json` `local_upstreams` as `{"dir": "<repo-dir>", "source": "<source-name>"}` or passed via `--from-repo <repo-dir>` matching `Source.repoUrl`), run `ntn-skills rm <name-or-source/name...> --rm-from-repo --push` for one-step bilateral cleanup (verifies clean Git worktree and `realpath` boundary, deletes the repo subdirectory, commits & pushes, advances `Pinned Commit`, and moves Notion `Skills` + `Files` pages to Notion Trash `archived/in_trash=true`; passing `--rm-from-repo` on unregistered third-party repos is hard-blocked; pure native or upstream-deleted pages with zero re-import risk can also pass `--archive` to move to Notion Trash).
   - `NTN_SKILLS_CONFIG` / `NTN_SKILLS_HOME` (or `--library <uuid>`) switch target libraries; setting `NTN_SKILLS_TEST_ONLY=1` (with `NTN_SKILLS_PROTECTED_LIBRARY_IDS` / `NTN_SKILLS_TEST_LIBRARY_ID`) hard-blocks writes to protected production libraries.

## 2. Read-Only Inspection, Execution & Local Sync

```bash
# Print the latest authoritative guide bundled with the installed CLI binary (or install/remove the bundled skill symlink)
ntn-skills skill [--path] [--install [--dest ~/.agents/skills] [--force]] [--uninstall] [--json]

# Search local catalog cache offline (zero network calls; filters by config.profiles by default, pass --profile <p> or --all-profiles to inspect across profiles)
ntn-skills find [query] [--scene <scene>] [--source <source>] [--visibility always|discoverable|manual] [--profile <p> | --all-profiles] [--json]

# Inspect single skill metadata & logical symlink path (falls back across profiles by exact name/slug; auto-materializes to by-name/ without polluting host exports unless --no-materialize)
ntn-skills info <name-or-source/name> [--no-materialize] [--profile <p> | --all-profiles] [--json]

# Materialize on demand and emit self-describing SkillPacket (includes Files: & Entrypoints: inventory for multi-file skills, verbatim body, plus optional relative text subfiles such as references/guide.md)
ntn-skills load <name-or-source/name> [<file...>] [--refresh] [--json]

# Resolve logical root directory or relative supporting file path (auto-materializes; blocks .. traversal and missing paths)
ntn-skills path <name-or-source/name> [<subpath>] [--refresh] [--json]

# Execute a skill entrypoint or script in caller's current cwd (omitting <script> infers deterministically via package.json#bin -> unique script -> scripts/<slug>.* -> src/cli.* / scripts/{main,run,cli}.*; adaptive runtime cascade bun -> node(>=22.6) / node -> bun / python3 -> python / sh -> bash / pwsh -> powershell; injects SKILL_DIR/NTN_SKILL_DIR/NTN_SKILL_NAME/NTN_SKILL_REV and isolates Python bytecode cache; pass --stdin when piping input)
ntn-skills run [--runner <program>] [--stdin] [--refresh] [--json] <name-or-source/name> [<script>] [--] [<arg...>]

# Package a skill (including enabled skills outside active machine profiles) into a shareable archive (normalizes top-level <slug>/, bakes Local Patch, strips local paths; supports .zip / .tar.gz & --with-requires)
ntn-skills pack <name-or-source/name> [-o|--out <file-or-dir>] [--format zip|tar.gz] [--with-requires] [--path-only] [--refresh] [--json]

# Incremental sync (default 2m overlap window), full reconciliation (--full), or zero-write preview (--dry-run)
# Note: sync is strictly one-way read-only from Notion and never pushes local edits; --dry-run previews pulled, plannedMaterializations, plannedExports, plannedPrunes, and localPending
# Add --upstream [--all] for a one-shot "Upstream Git -> Notion reconciliation (--all includes track + manual non-pinned sources) + Notion -> local materialization/export" loop
ntn-skills sync [--upstream [--all | --include-manual] [--concurrency 6] [--max-sources <n>] [--timeout-sec <sec>] [--report-file <path>] [--strict-drift]] [--full] [--dry-run] [--coalesce] [--self-update] [--json]

# Check or atomically upgrade release/.git to the latest stable vX.Y.Z tag (exclusive lock, blocks dirty worktree & active sync/push locks, syncs .bun-lock.sha256, refreshes bundled guide; normal sync/doctor only emits a passive single-line skew hint on stderr)
ntn-skills self-update [--check] [--target <vX.Y.Z>] [--json]

# Idempotently project skills into target host directories (supports --dry-run, attribute filters, exact --skills allowlists, --exclude, Requires closure, and declarative --spec files)
# Note: exact --skills mode ignores global visibility/profiles/scenes, closes Requires by default (--no-requires disables), omits skill-catalog by default, auto-materializes manual skills, seals :copy read-only (:copy:writable opts in), and coexists safely with unmanaged dirs
ntn-skills export [--to <dir[:symlink|:copy|:copy:writable]>] [--skills <a,b>] [--exclude <c>] [--with-requires | --no-requires] [--no-router] [--profile <p>] [--scene <s>] [--mode symlink|copy] [--writable] [--force] [--include-non-default] [--dry-run] [--json]
ntn-skills export --spec <export-spec.json> [--exclude <c>] [--with-requires | --no-requires] [--no-router] [--mode symlink|copy] [--writable] [--force] [--dry-run] [--json]

# Bootstrap a blank Notion page (creates 3 tables + bidirectional relations, configures default Status != retired view and Retired archive view via Views API) or bind an existing library on a new machine
ntn-skills init --root "<notion-page-url>" [--export ~/.agents/skills] [--export '${HOME}/.custom-agent/workflows:copy'] [--mode symlink|copy] [--profile default] [--json]

# Inspect effective machine config & export targets, or atomically update 0600 global export_ignore / per-target exports[i].exclude patterns (blocks path-separator injection)
ntn-skills config show [--json]
ntn-skills config ignore [--add <pattern...>] [--rm <pattern...>] [--target <export-dir>] [--no-sync] [--dry-run] [--json]

# End-to-end health audit (0600 credentials, Notion connectivity, routing_hygiene, 4-plane reverse references & catalog cache, path_portability, authoring_portability, retained_resource_stub, export conflicts, background sync; --strict requires non-empty Profiles/Scenes and upgrades routing_hygiene + catalog_warnings to exit 1 while keeping path_portability, authoring_portability, and retained_resource_stub as soft warnings)
ntn-skills doctor [--strict] [--json]

# Offline workbench & governance summary (zero network calls; supports --profile <p> or --all-profiles across Visibility distribution, draft pool, active overlays, open work/ sandboxes, export conflicts, store/ & repos/ disk usage + pending GC, local_upstreams, scheduler reports, Host Radar warnings, and 30-day Hot Loads)
ntn-skills status [--days 30] [--profile <p> | --all-profiles] [--json]

# Reachability-driven local storage GC (zero network calls; protects active snapshots across catalog.json + by-name/ + by-source/ + exports/ symlinks & :copy markers + 24h grace window, prunes orphan store/ revisions, stale repos/{trees,subtrees}, and retired repos/git caches with offline git gc --prune=14.days.ago; --dry-run writes zero bytes)
ntn-skills gc [--dry-run] [--grace-hours 24] [--no-git-gc] [--library <uuid>] [--json]

# Start built-in read-only stdio MCP server (exposes skill_find and skill_load with supporting files bundling, profile / all_profiles, and multi-source disambiguation to Claude Desktop / Cursor / Antigravity / any MCP host)
ntn-skills mcp [--library <uuid>] [--scenes <a,b>] [--instructions "<text>"]

# Inspect upstream Git sources (including persisted Root Prefix), open edit workspaces, and local request telemetry
ntn-skills source list [--json]
ntn-skills source info <source> [--json]
ntn-skills work list [--json]
ntn-skills telemetry [--hours 24] [--json]
```

## 3. Modifying Existing Skills (`edit -> diff -> push` Loop)

```bash
# 1) Pull latest remote tree into isolated sandbox work/<name>-<hash>/ (prints path on single stdout line; reuses clean workdir by default, blocks dirty unpushed workdir unless --reuse or parallel --new)
WORKDIR=$(ntn-skills edit "<name-or-source/name>" [--reuse | --new])

# 2) Edit files inside "$WORKDIR":
#    - Update SKILL.md body or frontmatter description
#    - Add/modify supporting files (e.g. references/guide.md, scripts/check.sh; .sh or +x preserves executable bit)
#    - Delete a supporting file: move it out of the workdir (e.g. to OS Trash); push archives the Files row on native skills or writes a Status=delete tombstone masking upstream files

# 3) Check remote drift by skill name (pass exact "$WORKDIR" path only when disambiguating multiple concurrent --new sandboxes for the same skill)
ntn-skills diff "<name-or-source/name>" --remote

# 4) (Optional) Validate without writing to Notion while keeping the workdir
ntn-skills push "<name-or-source/name>" --dry-run

# 5) Ordered push (Files -> SKILL.md -> Skills properties -> local sync -> moves workdir to OS Trash; emits non-blocking authoring_portability soft warnings on owned skills)
ntn-skills push "<name-or-source/name>"

# 6) Batch-push multiple or all open workdirs (--pending scans work/; isolates single baseline-drift failures and runs 1 coalesced local sync at the end)
ntn-skills push [<workdir-or-name-or-source/name...>] [--pending] [--exclude <name,...>] [--dry-run] [--force] [--library <uuid>] [--json]

# 7) Overwrite or rescue-adopt an existing Notion skill from a plain directory (requires --overwrite or --to <name-or-source/name> when .ntn-skill.json is absent; directories inside configured export roots auto-adopt to Trash and restore managed symlink/sealed :copy unless --no-adopt)
ntn-skills push <plain-dir> --overwrite [--to <name-or-source/name>] [--adopt | --no-adopt] [--force-description] [--dry-run] [--library <uuid>] [--json]

# 8) Discard one/more edit sandboxes, or sweep all clean unchanged sandboxes (--unchanged preserves dirty unpushed sandboxes)
ntn-skills abort [<workdir-or-name-or-source/name...>] [--unchanged] [--dry-run] [--library <uuid>] [--json]
```

- **One-way three-channel boundary**: `sync` strictly pulls read-only from Notion; creating/adopting runs through `new`; modifying existing skills runs through `edit -> diff --remote -> push` (rescuing unpacked export edits uses `push "<dir>" --to "<name-or-source/name>" --overwrite --adopt`).
- **Dual fail-closed sensitive file & inline secret scanner**: Before uploading, `new`, `push`, and `migrate` block out-of-root symlinks, high-risk filenames (`.env` / `.envrc` / `*/*.env.*` except `*.example`/`*.sample`/`*.template`/`*.dist`, `.aws/credentials`, `credentials.{json,yaml,yml,toml,ini}`, `secrets.*`, `token.json`/`.netrc`/`.git-credentials`/`.pypirc`, `*.pem`/`*.p12`/`*.pfx`/`id_(rsa|dsa|ecdsa|ed25519)*`, `*.key` except non-secret `i18n`/`keymap`/`shortcut` descriptors, and `.npmrc` with `_authToken`), and scan **all text files (including template allowlist files)** for PEM private-key headers and high-confidence tokens (`ntn_`, `secret_`, `gh[pousr]_`, `github_pat_`, `sk-(proj|ant|live)-`, `AKIA...`), reporting relative paths only without echoing secret contents.
- **Crash-idempotent retry vs. remote conflict**: If a prior `push` timed out or hit `503` after writing blocks/files but before committing `Revision`, **do not pass `--force`** — simply re-run `ntn-skills push "<workdir-or-name-or-source/name>"` to recognize its own partial write and converge idempotently. Only genuine concurrent edits trigger `Remote drift detected` / `baseline_drift` — **never pass `--force` without explicit user authorization**; inspect remote changes first or `abort` and re-run `edit`.
- **Prune stale workspaces (dirty sandboxes protected by default)**: `ntn-skills work clean [--days 7] [--force-dirty] [--dry-run] [--json]` skips modified sandboxes (reported in `skippedDirty`) unless `--force-dirty` moves them to OS Trash.

## 4. Drafts, Metadata, Overlays & Draft-to-Git Lifecycle

### 4.1 Lifecycle Commands
```bash
# Create native Notion draft/owned skill(s) from local folder(s) containing valid SKILL.md (name/description frontmatter)
# Notes: --profiles / --scenes / --add-profile / --add-scene / --require accept comma lists (ops,ci) or repeated flags; mutating commands (new / set / push / attach / detach / reset-overlay / rm / source add / upstream apply) auto-refresh catalog.json and configured exports; default visibility is discoverable (skills with disable-model-invocation: true auto-route to manual)
# In-place export directories or --adopt strictly follow "local validate & secret scan -> remote Notion commit -> local store/ & by-name/ verification -> move source dir to Trash & link managed projection" (100% untouched on any prior failure) and print a 3-plane Landing Receipt (export roots / skill-catalog / by-name)
# Batch mode (<dir...> or --pending across unmanaged export dirs, requiring explicit visibility; skips external symlinks unless --include-symlinks) isolates per-item failures in failed[] and runs 1 coalesced sync at the end
ntn-skills new [<dir...>] [--pending] [--exclude <name,...>] [--include-symlinks] [--name <name>] [--visibility always|discoverable|manual | --always | --discoverable | --manual | --default] [--draft] [--profiles default,work] [--scenes ops,ci] [--adopt | --no-adopt] [--dry-run] [--library <uuid>] [--json]

# Declaratively update metadata on one or more skills (push+sync dual lock with unchanged no-op pruning; --disable blocks active reverse references without altering Status=draft; supports @alias lineage)
ntn-skills set [<name-or-source/name...>] [--source <source-name-or-id>] \
  [--visibility always|discoverable|manual | --always | --discoverable | --manual] \
  [--enable | --disable [--force]] [--draft | --active] \
  [--set-profiles <p...> | --add-profile <p> --rm-profile <p>] \
  [--set-scenes <s...> | --clear-scenes | --add-scene <s> --rm-scene <s>] [--allow-empty-routing] \
  [--require <dep1,dep2> | --add-require <dep...> --rm-require <dep...>] \
  [--add-alias <slug...> --rm-alias <slug...>] \
  [--description <text> | --reset-description] \
  [--patch <rules> | --clear-patch] [--dry-run] [--json]

# Provenance migration / draft graduation / overlay upstreaming / cross-repo move (preserves Skill ID, Visibility, Profiles, Scenes, and Requires; supports direct --push or isolated zero-pollution worktree --pr; --from-repo is strictly for cross-repo Repo A != Repo B)
ntn-skills migrate <name-or-source/name...> --to-repo <local-git-repo> [--source <source-name>] [--subdir skills] [--from-repo <old-git-repo>] [--push | --pr [--branch <branch>] [--base <base-ref>] [--title "<title>"] [--body "<body>"]] [--message "<msg>"] [--no-bake-patch] [--dry-run] [--json]
ntn-skills graduate <name-or-source/name...> --to-repo <local-git-repo> [--push | --pr [--branch <branch>] [--base <base-ref>] [--title "<title>"] [--body "<body>"]] [--dry-run]

# Manual step-by-step export, batch rebind, and cross-repo old-checkout retirement (attach --rm-from-repo trashes & commits old repo path strictly after Notion Origin rebinds)
ntn-skills pull [<name-or-source/name...>] [--into <parent-dir>] [--manifest <path>] [--save] [--prune] [--check] [--with-requires] [--bake-patch | --no-bake-patch] [--force] [--dry-run] [--json]
ntn-skills pull <name-or-source/name> <git-repo-skill-dir> --clean [--no-bake-patch] [--check] [--force] [--dry-run] [--json]
ntn-skills attach [<name-or-source/name...>] --source <source-name-or-id> [--path <repo-relative-dir>] [--all-matching] [--clear-patches] [--rm-from-repo <old-git-repo> [--push] [--message "<msg>"]] [--dry-run] [--json]

# Revert local customizations on an upstream skill back to clean upstream truth (<path> reverts a single file or SKILL.md preview drift; omitting <path> resets Custom Main=false and archives all Files overlays)
ntn-skills reset-overlay <name-or-source/name> [<path>]

# Detach upstream Git skill(s) back into standalone native Notion skill(s) (bakes active Local Patch, persists supporting files, removes Upstream Files child page; optional --rm-from-repo [--push] removes clean old repo subdir)
ntn-skills detach <name-or-source/name...> [--no-bake-patch] [--rm-from-repo <local-git-repo> [--push]] [--dry-run]

# Retire, merge lineage, or bilaterally remove skill(s): enforces 4-plane reverse-reference gate (Requires / config.json / Local Patch / prose mentions); --into <target> (alias --superseded-by) registers @alias on <target>, rewires active Requires, and writes [Superseded by: <target>] tombstone (untargeted removal with active dependents requires --force)
ntn-skills rm <name-or-source/name...> [--into <target> [--rewire-requires] | --force] [--rm-from-repo [--from-repo <local-git-repo>] [--push] [--message "<msg>"]] [--archive] [--dry-run] [--json]
```

### 4.2 Three-Stage Evolution Workflow (Draft -> Overlay Tuning -> Git Graduation)
- **Stage 1 — Draft incubation**: Run `ntn-skills new <dir>` to incubate scratch skills in Notion without ceremony, iterating across machines via `edit -> push`.
- **Stage 2 — Live tuning (zero-fork patches + overlays)**:
  - **Zero-fork tuning (preferred; keeps `Custom Main = false` to track upstream updates)**: Lock local routing triggers via `ntn-skills set <name-or-source/name> --description "..."` (`Custom Description` survives `upstream apply` and `push --overwrite`); apply declarative `Local Patch` rules via `--patch` (`@replace "from" => "to"` skips fenced code blocks & inline backticks automatically; `@replace-all` replaces globally; `@prepend` / `@append` add local guardrails). `set --patch` validates syntax upfront while `sync`, `doctor` (`local_patches`), and `info` flag zero-match rules.
  - **Desktop `.app` skill tracking**: Seed via `ntn-skills new <app-skill-dir> [--name <distinct-slug>] --no-adopt` and bind `"local_upstreams": [{ "dir": "<app-skill-dir>", "to": "<skill-name>", "readonly": true }]` in `~/.config/ntn-skills/config.json` for one-way SHA-256 delta sync on `upstream check | apply`.
  - **File overlays / full body takeover**: Modify supporting scripts via `edit -> push` (`Files` `override | delete`); edit `SKILL.md` (`Custom Main = true`) only for full rewrites, reverting anytime with `reset-overlay`.
- **Stage 3 — Provenance transitions (graduation / PR convergence / cross-repo move / detach)**:
  - **Direct graduation & same-source subdir move**: `ntn-skills migrate <name-or-source/name...> --to-repo <repo-dir> [--subdir <dir>] --push` (or `graduate`; never pass `--from-repo` for same-repo graduation). Pre-validates clean target/old paths (`dirty_worktree`) and no parent/child `SKILL.md` nesting (`nested_skill_overlap`, exit `2`); without `--push` writes preview files without deleting old paths; with `--push` runs `git pull --ff-only`, handles APFS case-only renames, rolls back commit + old dir if `git push` fails, and atomically updates Notion `Origin`/`Source Path` while clearing absorbed overlays, `Local Patch`, and description locks.
  - **Protected-branch (`main`/`master`) & self-hosted Forgejo / Gitea / GHE PR mode (`--pr`)**: When direct pushes are blocked (e.g. `https://git.example.com/org/team-skills.git` or protected GitHub branches), run `ntn-skills migrate <name-or-source/name...> --to-repo <repo-dir> --pr [--branch <branch>] [--base <base>] [--title "..."]`. Builds an isolated `<gitDir>/ntn-pr-worktree-*` (never touches `--to-repo` working tree; auto-bypasses proxies on LAN / Tailscale MagicDNS hosts, injects `GH_HOST`, normalizes PR URLs to `https://`, and skips empty diffs). Because the PR is not yet merged (and `--rebase` rewrites SHAs), `--pr` keeps `reboundInNotion=false` and forbids `--from-repo` (never run `reset-overlay` or `rm` pre-merge): once merged, same-source skills converge and reset `Custom Main = false` via `ntn-skills sync --upstream [--all]` (or `upstream apply "<source>"`); unregistered repos run `ntn-skills source add "<repoUrl>"` first, and new drafts / cross-repo PRs finalize via `ntn-skills attach <name-or-source/name...> --source "<source>" --clear-patches [--rm-from-repo <old-repo> --push]`.
  - **Cross-repo move (`Repo A -> Repo B`, `--from-repo` strictly `Repo A != Repo B`)**: Direct push uses `migrate ... --to-repo <repo-B> --source <source-B> --from-repo <repo-A> --push`; already-merged `Repo B` code uses `attach ... --source <source-B> --clear-patches --rm-from-repo <repo-A> --push` (strictly rebinds Notion `Origin` before cleaning `Repo A`).
  - **Detach back to native Notion**: `ntn-skills detach <name-or-source/name...> [--rm-from-repo <repo-dir> --push]`.
  - **One-way clean downstream projection (`pull --into` / `.ntn-pull.json` / `pull --clean`)**: Project one or more skills into a downstream repository or external container (`<parent-dir>/<slug>/`) without rebinding Notion `Origin`, injecting comments into `SKILL.md`, or leaving `.ntn-*` files inside skill directories. Pass `--save` to persist declared skills and 16-hex `rev`/`tree` digests in the target repository's `.ntn-pull.json` (`state` map outside `skills/`): subsequent `ntn-skills pull` run inside that target repository (or via `--manifest <path>` from elsewhere) auto-discovers `.ntn-pull.json`, fast-forwards clean projections, blocks committed downstream hand-edits (`target_diverged`, exit `2` unless `--force`), retires removed managed directories safely via `--prune` (leaving unmanaged sibling skills untouched), and audits alignment read-only via `--check` (exit `0` aligned, exit `3` outdated/missing/diverged/stale).

### 4.3 Four Portable Skill Authoring Templates (Zero Bare Relative Paths or Unbound `<skill_dir>`)
1. **Pure reference (`SKILL.md` + `references/*.md`)**: Keep `SKILL.md` focused on triggers and workflow; split deep tables/specs into `references/spec.md` for on-demand `ntn-skills load <name> references/spec.md` (or `$<name>/references/spec.md` in Pi).
2. **Single self-contained script (`scripts/main.py` or `scripts/run.sh`)**: Use PEP-723 `#!/usr/bin/env -S uv run --script` inline dependencies for Python; invoke via `ntn-skills run <name> -- <args...>` and read bundled assets via `$SKILL_DIR/assets/...` (never write bare `python3 scripts/foo.py` or unbound `<skill_dir>`).
3. **Multi-file CLI tool (`package.json#bin` or `src/cli.ts`)**: Expose a single canonical entrypoint in `package.json` `"bin"` or `src/cli.ts` for `ntn-skills run <name> -- <args...>` in caller `cwd`; when multiple peer scripts exist, pass `ntn-skills run <name> scripts/<tool>.ts -- <args...>`.
4. **Config template & local tests (`.env.example` + `tests/`)**: Commit only `.env.example` / `config.template.json` (keep real secrets in host env or external `0600` files to avoid `sensitive_files` blocks); place unit tests under `tests/` so deterministic entrypoint inference stays unambiguous.

## 5. Upstream Git Sources, Drift Guards & Scheduling / CI

### 5.1 Onboarding & Reconciling Upstream Git Sources
```bash
# Register a Git repo source and import discovered SKILL.md entries (--root persists one or comma-separated subdir prefixes, including */skill or tasks/*/skill where parent dir names the skill and only skill/ files are packaged; duplicate names across two roots in one Source fail with duplicate_name; filters test/tests/fixtures/e2e/.agents/.agent/.pi/.cursor/.codex/.automations/harness/dist/build mirrors; skills with disable-model-invocation: true auto-route to manual)
ntn-skills source add <repo-url> [--name <source-name>] [--ref main] [--policy track|pinned|manual] [--root skills] [--visibility manual|discoverable|always | --discoverable | --always | --manual] [--profiles company] [--scenes ops,coding]

# Update policy, branch ref, persisted Root Prefix (pass --root "" to clear), or enabled state
ntn-skills source set <source> [--policy track|pinned|manual] [--ref <branch>] [--root <prefix,...>] [--enable | --disable]

# Discover newly added SKILL.md files on an existing source, heal empty/mirror-shadowed Source Path, and optionally --prune missing/out-of-root sub-skills (preserves customized overlays; inherits Profiles/Visibility from active siblings when omitted; keeps disable-model-invocation: true as manual)
ntn-skills source sync <source> [--root <subdir>] [--prune] [--dry-run] [--update-pinned] [--include-retired] [--visibility manual|discoverable|always | --discoverable | --always | --manual] [--profiles <p1,p2>] [--json]

# Read-only check for new commits or stale paths on track sources (pass --all / --include-manual to check all enabled non-pinned sources)
ntn-skills upstream check [<source>] [--all | --include-manual] [--concurrency 6] [--timeout-sec 120] [--report-file <path>] [--strict-drift] [--json]

# Apply upstream commits (--all advances all track + manual non-pinned sources to HEAD; records cross-source duplicates & retired tombstones in skippedExisting/skippedRetired, prunes unchanged subtrees with 0 Notion writes, preserves Custom Main/Local Patch/Custom Description/Files overrides; --sync guarantees local materialization even when 0 sources advance)
ntn-skills upstream apply [<source>] [--all | --include-manual] [--sync] [--full] [--concurrency 6] [--dry-run] [--max-sources <n>] [--timeout-sec 900] [--report-file <path>] [--strict-drift] [--json]
```

- **Unchecked `Custom Main` web-preview drift warning**: If a human edits an upstream skill's Notion page body while `Custom Main = false`, `sync` and `upstream apply` preserve the web blocks without silent overwrite and emit a drift warning (consumers still read the Git SSoT). Run `ntn-skills reset-overlay <name> SKILL.md` to discard the web edit, or run `edit -> modify -> push` to adopt it (`Custom Main = true`).
- **Standard exit codes (for Dagu / CI / schedulers)**: `0` = success (including up-to-date zero writes); `2` = terminal config, flag, auth, or missing-subpath error (do not retry blindly); `3` = unchecked `Custom Main` web-preview drift under `--strict-drift`; `75` (`EX_TEMPFAIL`) = transient network, Notion `429`/`5xx`, Git timeout, or `--timeout-sec` batch deadline (safe to retry).

### 5.2 Native Background Timers & External Scheduler Templates (`schedule`)
```bash
# Idempotently install/update native OS timers (macOS launchd io.ntn-skills.* / Linux systemd --user; stores 0600 ~/.config/ntn-skills/credentials.env, handles macOS TCC runtime dirs, and preflights under env -i)
ntn-skills schedule install [--sync-every 12m] [--full-at 04:12] [--upstream-every <dur>] [--library <uuid>]

# Check timer health, credential readiness (redacted), and recent sync/upstream log summaries
ntn-skills schedule status [--json]

# Run a managed job once (2 MiB x 2 log rotation; sync-full also cleans >7d clean orphan workdirs and chains lightweight gc)
ntn-skills schedule run <sync | sync-full | upstream> [--all] [--max-sources <n>] [--timeout-sec <sec>] [--strict-drift]

# Stop and remove native timers (moves unit files to OS Trash)
ntn-skills schedule uninstall

# Export external scheduler templates (Dagu YAML / GitHub Actions Workflow / POSIX Crontab)
ntn-skills schedule export <dagu | github-actions | crontab> [--track-only] [--every 2h] [--max-sources <n>] [--timeout-sec <sec>] [--library <uuid>]
```

## 6. Multi-Tenant Host Co-Tenancy, Local App Sources & Scoped Cloud Workers

- **Slot Collision vs. Name Shadowing**: Physical `slotCollisions` allow `push --overwrite --adopt` **only** on `same_origin_unpacked`; `foreign_occupant` entries and non-slot `shadowingDirs` (`[name_shadowing]`, e.g. `acme-swarm` declaring `name: swarm`) **must never** use `push --overwrite --adopt` — disable the external injector, add an `export_ignore` / target `ignore` pattern, or import under a distinct slug via `ntn-skills new "<dir>" --name "<distinct-slug>"`. Unqualified `push <dir> --overwrite` without `--to` blocks mismatched `frontmatter.name` or foreign fingerprints with `ambiguous_overwrite_target`.
- **Read-Only Host Bypass Radar**: `auto_audit_host_dirs` (default `true`) and `extra_audit_dirs` scan non-exported standard host directories read-only, reporting cross-directory `[name_shadowing]` under `Host Radar:` in `status` and `doctor` without double-counting `Exports:`.
- **Read-Only Local App Sources & Foreign Taming**: `local_upstreams` with `"readonly": true` syncs one-way into Notion while hard-blocking reverse repo mutations across `rm --rm-from-repo`, `migrate --to-repo/--from-repo`, `attach --rm-from-repo`, and `detach --rm-from-repo` (including cross-clone remote URL matching). Unreachable cross-machine `file://` sources soft-skip with `skipped_unreachable_local_source` across `sync`, `export`, and `sync --upstream`. Unswitchable external injectors can configure `foreign_tame` (`{ "match": "acme-*", "mode": "vendor", "require_external_fingerprint": true, "vendor_dir": "~/.local/share/ntn-skills/vendor" }`): `vendor_dir` always acts as the parent container (`<vendor_dir>/<slug>`), writing a `.ntn-vendor-tamed.json` sentinel after `scanLocalSkillDirectory` secret scanning and retiring stale files via OS Trash.
- **Cloud VM Restricted Scope Fence & Read-Only Lock (`scope` / `readonly`)**: Ephemeral or multi-tenant cloud workers can set `"readonly": true` and `"scope": { "profiles": ["cursor"], "skills": [], "strict": true, "readonly": true }` in `config.json`: `sync` pushes filters down to Notion and pulls only the `Requires` transitive closure plus referenced `Sources`/`Files` (zero out-of-scope metadata on disk); `find`/`info`/`load`/`pack`/`export`/`status`/`mcp` reject out-of-scope targets or `--all-profiles` with `scope_restricted` (exit `2`); read-only mode blocks all write commands (including `sync --upstream`) with `readonly_mode` (exit `2`, overridable via `NTN_SKILLS_READONLY=0|1`); Linux runtime auto-discovers `0700` `/dev/shm/ntn-skills-$UID/credentials.env` (`0600`) tmpfs credentials to avoid persistent disk secrets.
