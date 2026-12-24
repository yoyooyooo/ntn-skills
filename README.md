<h1 align="center">ntn-skills</h1>
<p align="center">Notion 3-table control plane and zero-latency local skill runtime for AI coding agents.</p>
<p align="center">
  <a href="./README.md">English</a> · <a href="./README.zh-CN.md">简体中文</a>
</p>
<p align="center">
  <a href="#quick-start">Quick Start</a> ·
  <a href="#skill-lifecycle">Skill Lifecycle</a> ·
  <a href="#best-practices-human--agent-collaboration">Best Practices</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#cli-reference">CLI Reference</a> ·
  <a href="#how-it-compares">How It Compares</a> ·
  <a href="#security-privacy--data-boundaries">Security</a> ·
  <a href="./INSTALL.md">Agent Setup (<code>INSTALL.md</code>)</a> ·
  <a href="./skills/ntn-skills/SKILL.md">Built-in Guide (<code>SKILL.md</code>)</a>
</p>

`ntn-skills` turns a **3-table Notion database** (`Sources`, `Skills`, `Files`) into a visual, cross-machine control plane for your AI Agent skills — while keeping **everyday skill consumption 100% local, immutable, and zero-latency** via standard symlinks (`~/.agents/skills`), sealed read-only directory copies (`:copy`), and an auto-synthesized local directory skill (`skill-catalog`).

No MCP tool overhead on every prompt. No bloated git-submodule choreography across machines. Just clean local files for every agent host, and a clean Notion cockpit for you.

<p align="center">
  <img src="./docs/assets/01-skills-control-plane.png" alt="ntn-skills Skills table Active and Retired views in Notion" width="100%" />
</p>
<p align="center">
  <sub><b>Skills Control Plane</b> — <code>Active</code> &amp; <code>Retired</code> views governing 3-tier visibility (<code>always</code> / <code>discoverable</code> / <code>manual</code>), machine/workspace <code>Profiles</code>, <code>Scenes</code>, locked descriptions, and declarative <code>Local Patch</code> hooks.</sub>
</p>

## Quick Start

Paste this single sentence into **Claude Code, Cursor, Pi, Codex, Antigravity, Windsurf**, or any coding agent with shell access:

```text
Read https://raw.githubusercontent.com/yoyooyooo/ntn-skills/main/INSTALL.md and set up ntn-skills for me.
```

Your agent will inspect your machine, install the CLI (seeding the built-in `ntn-skills` guide on blank libraries and yielding automatically when your library governs `ntn-skills`), help you store your Notion token in a `0600` local file (never pasted into chat), create the 3 Notion tables, enable background sync, and verify everything with `ntn-skills doctor`.

<details>
<summary>Prefer manual installation?</summary>

```bash
# 1. Install CLI via npm / Bun (Node >= 20 or Bun >= 1.2), or use install.sh --with-pi for Pi extension
npm install -g ntn-skills && ntn-skills skill --install
# Alternative (with Pi extension): curl -fsSL https://raw.githubusercontent.com/yoyooyooo/ntn-skills/main/scripts/install.sh | bash -s -- --with-pi

# 2. Save your Notion Integration token (0600 permissions; respects XDG_CONFIG_HOME)
mkdir -p "${XDG_CONFIG_HOME:-$HOME/.config}/ntn-skills"
cat > "${XDG_CONFIG_HOME:-$HOME/.config}/ntn-skills/credentials.env" <<'EOF'
NOTION_TOKEN=ntn_your_token_here
# Optional: GITHUB_TOKEN=ghp_...
EOF
chmod 600 "${XDG_CONFIG_HOME:-$HOME/.config}/ntn-skills/credentials.env"

# 3. Bootstrap a blank Notion page (defaults to prefetch=discoverable) + initial sync
ntn-skills init --root "https://www.notion.so/your-page-url"

# 4. Enable native background sync (launchd on macOS / systemd on Linux)
ntn-skills schedule install

# 5. Verify health (expect 0 fail)
ntn-skills doctor --strict
ntn-skills skill                # Print built-in agent guide shipped with this binary
```

</details>

**Prerequisites**: macOS (`launchd`, Finder Trash) or Linux / WSL2 (`systemd --user`, XDG Trash); `git` plus **Node.js `>= 20`** or **[Bun](https://bun.sh) `>= 1.2.0`**; and a [Notion Internal Integration](https://www.notion.so/profile/integrations) token connected to one Notion root page. Compatible out of the box with Claude Code, Codex, Cursor, Pi, Antigravity, Windsurf, and any host reading Markdown skills from disk.

## Skill Lifecycle

```mermaid
flowchart TD
  S1["1. Intake & Draft: source add | new [--pending]"] --> S2["2. 3-Tier Projection: sync -> immutable store/ (always | discoverable | manual)"]
  S2 --> S3A["3a. Zero-Fork Tuning: set --description / --patch (Custom Main = false)"]
  S2 --> S3B["3b. Sandbox Overlay: edit -> test -> diff --remote -> push (or push --overwrite --adopt)"]
  S3B -- "reset-overlay (instant revert)" --> S2
  S3A --> S4A["4a. Direct Graduation: migrate / graduate --to-repo <repo> --push"]
  S3B --> S4A
  S3A --> S4B["4b. Protected PR: migrate --pr -> post-merge sync --upstream --all | attach --clear-patches"]
  S3B --> S4B
  S4A --> S2
  S4B --> S2
  S2 --> S5["5. Provenance Exit: rm <src/name> [--into <target>] | rm --rm-from-repo --push | cross-repo migrate"]
```

| Stage | Canonical Command(s) | Control-Plane & Local Convergence |
| :--- | :--- | :--- |
| **1. Intake & Draft** | `source add <url> [--root skills]` / `new [<dir...>] [--pending]` | Creates `Sources` + `Skills` rows; adopts in-place drafts to OS Trash only after remote commit + local `store/` verification (prints 3-plane `Landing Receipt`) |
| **2. 3-Tier Projection** | `sync [--full \| --upstream --all]` / `export` | Queries Data Sources (2m overlap window, subtree-hash pruning) into `0444/0555` `store/`, logical `by-name/` & `by-source/` symlinks, and sealed `:copy` targets |
| **3. Customization** | `set <name> --description / --patch` or `edit -> diff --remote -> push` | Locks `Custom Description` / `Local Patch` (`Custom Main = false`) or applies `Files` `override\|delete` overlays (`Custom Main = true`), atomically advancing `effectiveRev` |
| **4. Git Graduation** | `migrate <name> --to-repo <dir> [--push \| --pr]` | `--push` rebinds `Origin` & zeroes overlays immediately; `--pr` preserves Notion overlays pre-merge (post-merge: `sync --upstream --all` or `attach --clear-patches`) |
| **5. Provenance Exit** | `rm <src/name> [--into <target>]` / `rm ... --rm-from-repo --push` | Third-party keeps `Status = retired` tombstone (`--into` rewires `Requires` & registers `@alias`); owned repo deletes bilaterally + moves Notion pages to Trash |

<p align="center">
  <img src="./docs/assets/03-skill-side-peek.png" alt="ntn-skills Skill Side Peek drawer showing Upstream Files and SKILL.md overlay" width="100%" />
</p>
<p align="center">
  <sub><b>Skill Side Peek &amp; Zero-Fork Overlay</b> — Inspecting <code>k8s-incident-triage</code> with <code>Source Path</code>, <code>Requires</code>, <code>Revision</code>, the read-only <code>Upstream Files</code> child page at row 1, and an inline <code>SKILL.md</code> overlay.</sub>
</p>

## Best Practices (Human × Agent Collaboration)

1. **Separate 99% Consumer Mode from 1% Maintainer Mode**: Everyday sessions read `~/.agents/skills/<name>` (`always`), `skill-catalog` -> `by-name/<name>/SKILL.md` (`discoverable`), or `$skill` / `skill_load` (`manual`) with zero Notion API calls. Agents load `ntn-skills` (`ntn-skills skill`) only when managing skills, never edit `exports/`/`:copy`/`store/` in place (rescue accidental edits via `push "<dir>" --to "<source/name>" --overwrite --adopt`), and never call generic Notion page tools (`notion-update-page`).
2. **Guard context budget with 3-tier `Visibility`**: Keep `always` lean (~10–30 foundational routers/guards), index ~50–250 domain skills as `discoverable` across 5–8 `Scenes`, and park 1,000+ community imports in `manual` (promoting 30-day `Hot Loads` from `ntn-skills status`).
3. **Prefer zero-fork `set` over full forks**: Lock triggers via `set <skill> --description "..."` and `--patch '@replace "OldHost" => "your agent"'` (keeps `Custom Main = false` so upstream updates flow automatically; code blocks & inline backticks are skipped safely). Escalate to `edit -> push` only when modifying scripts or rewriting bodies.
4. **Bind owned checkouts in `local_upstreams`**: Register personal/team repos (or `"readonly": true` desktop `.app` folders) in `config.json` so `sync --upstream --all` advances `Pinned Commit` and auto-zeroes absorbed `Custom Main`, `Local Patch`, and `Files` overlays post-merge.
5. **Isolate surfaces with `Profiles` & `<source>/<skill>`**: Scope each host via `config.profiles` (inspect across profiles via `--profile <p>` or `--all-profiles`), disambiguate colliding slugs as `<source>/<skill>`, and use `rm <old> --into <target>` to preserve `@alias` lineage and rewire `Requires`.

## Architecture

```mermaid
flowchart LR
  subgraph Control["Notion Control Plane (Human Visual Cockpit)"]
    SRC["Sources (Git Repos)"] --> SKL["Skills (Routing & SKILL.md)"]
    FIL["Files (Assets & Overlays)"] --> SKL
  end
  subgraph Local["Local Runtime ($XDG_DATA_HOME/ntn-skills)"]
    CAT["catalog.json & manifest.json"] --> STO["Immutable Store (0444/0555 · by-name/ & by-source/)"]
  end
  subgraph Hosts["Host-Agnostic Zero-Latency Consumption"]
    EXP["~/.agents/skills/ or sealed :copy"] --> ANY["Any Agent Host (2-hop local Read)"]
    PI["Pi Extension & Built-in stdio MCP"]
  end
  Control -- "12m delta sync (launchd / systemd)" --> CAT
  STO -- "Atomic Symlink / Sealed Copy" --> EXP
  CAT --> PI
  STO --> PI
```

### Minimal 3-Table Notion Schema & Local `config.json`

| Table | Purpose | Key Properties |
| :--- | :--- | :--- |
| **`Sources`** | Upstream & private Git skill repositories | `Name`, `Repo URL`, `Ref`, `Pinned Commit`, `Policy` (`track \| pinned \| manual`), `Root Prefix`, `Enabled`, `Last Checked`, `Skills` |
| **`Skills`** | Master catalog, 3-tier routing, zero-fork patches & `SKILL.md` body | `Name` (`a-b-c` slug), `Description`, `Enabled`, `Visibility` (`always \| discoverable \| manual`), `Profiles`, `Scenes`, `Requires`, `Origin`, `Source Path`, `Custom Main`, `Custom Description`, `Local Patch`, `Status` (`active \| draft \| retired`), `Revision`, `Preview Hash`, `Supporting Files` |
| **`Files`** | Native supporting files (`ntn-text` lossless code blocks) & diff overlays | `Name`, `Skill`, `Path`, `Status` (`override \| delete`), `Executable`, `SHA256`, `External URL`, `Attachment` |

> **Subtree-Hash Pruning & Asset Boundaries**: Unmodified upstream skills store **0 rows** in `Files` (row 1 mounts a read-only `Upstream Files` child page). `Sources.Root Prefix` supports comma-separated roots and nested `*/skill` discovery while filtering `test/fixtures/.agents/dist` mirrors so untouched siblings incur **0 Notion writes**. Large binaries belong in Git Sources or `External URL + SHA256` (`doctor` flags inline `encoded_binary_payload` and `retained_resource_stub`).

<p align="center">
  <img src="./docs/assets/02-sources-and-files.png" alt="ntn-skills Sources and Files tables in Notion showing subtree-hash pruning" width="100%" />
</p>

```jsonc
{
  "profiles": ["default", "pro"],
  "export_ignore": ["acme-internal-*"],
  "local_upstreams": [{ "dir": "~/code/my-skills", "source": "my-skills" }],
  "exports": [
    { "dir": "~/.agents/skills", "profiles": ["default", "pro"], "default_only": true, "mode": "symlink" },
    { "dir": "${HOME}/.custom-agent/workflows", "profiles": ["default"], "default_only": true, "mode": "copy" }
  ]
}
```

## CLI Reference

All commands auto-detach `stdin` in non-interactive runs and emit `{ ok: false, error: { code, tag, kind, exitCode, message, details, hints } }` on `stdout` when `--json` fails. See [`skills/ntn-skills/SKILL.md`](./skills/ntn-skills/SKILL.md) (`ntn-skills skill`) for exhaustive flags.

```bash
# Setup, configuration, health & self-update (:copy seals 0444/0555 by default; use :copy:writable when runtime writes inside skill dirs)
ntn-skills init [--root <notion-page-url>] [--export ~/.agents/skills] [--export '${HOME}/.custom-agent/workflows:copy'] [--mode symlink|copy] [--profile default,pro] [--prefetch discoverable]
ntn-skills skill [--path] [--install [--dest ~/.agents/skills] [--force]] [--uninstall]
ntn-skills config show [--json]
ntn-skills config ignore [--add <pattern...>] [--rm <pattern...>] [--target <export-dir>] [--no-sync] [--dry-run] [--json]
ntn-skills doctor [--strict] [--json]
ntn-skills status [--days 30] [--profile <p> | --all-profiles] [--json]
ntn-skills gc [--dry-run] [--grace-hours 24] [--no-git-gc] [--json]
ntn-skills self-update [--check] [--target <vX.Y.Z>] [--json]
ntn-skills telemetry [--hours 24] [--json]

# One-way sync, offline catalog lookup, self-describing SkillPacket load, script execution & projection
ntn-skills sync [--upstream [--all | --include-manual] [--strict-drift]] [--full] [--dry-run] [--coalesce] [--self-update] [--json]
ntn-skills find [query] [--scene <scene>] [--source <source>] [--visibility always|discoverable|manual] [--profile <p> | --all-profiles] [--json]
ntn-skills info <name-or-source/name> [--no-materialize] [--profile <p> | --all-profiles] [--json]
ntn-skills load <name-or-source/name> [<file...>] [--refresh] [--json]
ntn-skills path <name-or-source/name> [<subpath>] [--refresh] [--json]
ntn-skills run [--runner <program>] [--stdin] [--refresh] [--json] <name-or-source/name> [<script>] [--] [<arg...>]
ntn-skills pack <name-or-source/name> [-o <file-or-dir>] [--format zip|tar.gz] [--with-requires] [--path-only] [--refresh] [--json]
ntn-skills export [--to <dir[:symlink|:copy|:copy:writable]> --skills a,b | --spec ./exports.spec.json] [--exclude c] [--with-requires | --no-requires] [--no-router] [--force] [--dry-run] [--json]

# Sandbox editing, rescue adoption, declarative tuning, Git graduation & lineage-safe retirement
WORKDIR=$(ntn-skills edit "<name-or-source/name>" [--reuse | --new])
ntn-skills diff "<workdir-or-name-or-source/name>" --remote
ntn-skills push [<workdir-or-name-or-source/name...>] [--pending] [--exclude <name,...>] [--dry-run] [--force] [--json]
ntn-skills push <plain-dir> --overwrite [--to <name-or-source/name>] [--adopt | --no-adopt] [--force-description] [--dry-run] [--json]
ntn-skills abort [<workdir-or-name-or-source/name...>] [--unchanged] [--dry-run] [--json]
ntn-skills work list [--json]
ntn-skills work clean [--days 7] [--force-dirty] [--dry-run] [--json]
ntn-skills new [<dir...>] [--pending] [--name <slug>] [--always | --discoverable | --manual] [--draft] [--profiles default] [--scenes ops] [--adopt | --no-adopt] [--dry-run] [--json]
ntn-skills set [<name-or-source/name...>] [--always | --discoverable | --manual] [--enable | --disable] [--add-profile <p>] [--add-scene <s>] [--require <dep>] [--add-alias <slug>] [--rm-alias <slug>] [--description <text> | --reset-description] [--patch <rules> | --clear-patch]
ntn-skills migrate <name-or-source/name...> --to-repo ~/code/my-skills [--from-repo <old-repo>] [--push | --pr [--branch <b>] [--base main]] [--dry-run] [--json] # alias: graduate
ntn-skills pull [<name-or-source/name...>] [--into <parent-dir>] [--manifest <path>] [--save] [--prune] [--check] [--with-requires] [--no-bake-patch] [--force] [--dry-run] [--json] # or: pull <name> <skill-dir> --clean
ntn-skills attach [<name-or-source/name...>] --source <source> [--path <subdir>] [--all-matching] [--clear-patches] [--rm-from-repo <old-repo> [--push]] [--dry-run]
ntn-skills detach <name-or-source/name...> [--no-bake-patch] [--rm-from-repo <local-git-repo> [--push]] [--dry-run]
ntn-skills reset-overlay <name-or-source/name> [<file-path>]
ntn-skills rm <name-or-source/name...> [--into <target> [--rewire-requires] | --force] [--rm-from-repo [--from-repo <owned-git-repo>] [--push]] [--archive] [--dry-run] [--json]

# Upstream Git sources, background timers & stdio MCP server
ntn-skills source add <repo-url> [--name <name>] [--ref main] [--root skills] [--policy track|pinned|manual] [--profiles company] [--discoverable] [--scenes ops,coding]
ntn-skills source list | info <source> | set <source> [--policy ...] [--root ...] | sync <source> [--prune] [--update-pinned]
ntn-skills upstream check [<source>] [--all] [--strict-drift] | apply [<source>] [--all] [--sync] [--dry-run]
ntn-skills schedule install [--sync-every 12m] [--full-at 04:12] | status | run <sync|sync-full|upstream> | uninstall | export <dagu|github-actions|crontab>
ntn-skills mcp [--library <uuid>] [--scenes ops,coding] [--instructions "<text>"]
```

### Built-in Read-Only MCP Server & Pi Extension

- **Read-Only `stdio` MCP (`ntn-skills mcp`)**: Exposes `skill_find` (`query`, `scene`, `source`, `visibility`, `profile`, `all_profiles`) and `skill_load` (`name`, `<source>/<skill>`, optional `files: ["references/guide.md"]` bundling, logical `Requires` paths) with `readOnlyHint: true`. Register `{ "command": "ntn-skills", "args": ["mcp"] }` in any MCP host.
- **Pi Extension (`install.sh --with-pi`)**: Unifies workspace `.agents/skills` (`$local/<skill>`) and Notion skills (`$skill`, `$source/skill`, `$native/skill`, `$skill/<subpath>` with 4-tuple file-level dedup), preserves Pi's structured `<codemode>` / `<mcp_servers>` prompt blocks, enforces a `tool_call` `realpath` read-only write guard over `store/` and sealed `:copy` paths, and provides `/skills` workbench diagnostics.

## How It Compares

| Dimension | Plain local / Git symlinks | Multi-Agent Gateway / Runtime | `ntn-skills` |
| :--- | :--- | :--- | :--- |
| **Source of truth** | Local folders & Git commits; manual cross-machine sync | Local `library.json` + desktop/TUI/CLI; optional encrypted sync | Notion 3-table control plane + Git upstreams -> immutable `0444/0555` local snapshots |
| **Scale & governance** | Flat list; DIY filtering and lifecycle tracking | Per-agent toggles, `off-here`, and single-skill router | 50–1,000+ skills; Notion `Scenes`/`Profiles`/`Visibility`/`Status` views + 30-day `Hot Loads` |
| **Upstream & patching** | Submodules or full Git forks | Git updates (skips local edits unless `--replace-edits`) | Subtree-pruned `track\|pinned\|manual` repos, zero-fork `Local Patch`, overlays & `--push`/`--pr` graduation |
| **Context & slicing** | All linked skills at top level unless manually split | Per-agent/project `link`/`copy` + local router | `always`/`discoverable`/`manual`, `skill-catalog`, `--skills`/`bundles`/`--spec`, `Requires` closure & strict cloud `scope` |
| **Trade-offs & fit** | Zero SaaS dependency; best for `< 20` static skills | Offline-first runtime orchestration (models, MCPs, prompts) | Requires Notion token + periodic sync; best for multi-upstream, multi-machine skill fleets (pairs cleanly with a Multi-Agent Gateway) |

## Multi-Tenant Co-Tenancy, Local App Sources & Scoped Cloud Workers

- **5-Tier Conflict State Machine & Bypass Radar**: Distinguishes healthy/dirty managed slots, physical `slotCollisions` (`same_origin_unpacked` rescue vs. `foreign_occupant` protection), cross-slug `[name_shadowing]`, coexisting external tools (`export_ignore` / tool fingerprints), and `unmanagedNewDirs` (`new --pending`). `auto_audit_host_dirs` (default `true`) and `extra_audit_dirs` audit non-exported host roots read-only under `Host Radar:`.
- **Repo-less Local App Governance**: `local_upstreams[].readonly: true` syncs `.app`-bundled skills one-way while hard-blocking reverse repo writes; missing cross-machine `file://` sources soft-skip (`skipped_unreachable_local_source`); `foreign_tame` (`mode: "trash" | "vendor"`) isolates external auto-injected skills under `<vendor_dir>/<slug>/.ntn-vendor-tamed.json` after secret scanning.
- **Restricted Cloud Worker Fence (`scope` & `readonly`)**: Declare `"readonly": true` and `"scope": { "profiles": ["cursor"], "strict": true, "readonly": true }` in `config.json` to push filters to Notion (pulling only in-scope skills + `Requires` closure), block out-of-scope queries (`scope_restricted`, exit `2`) and mutations (`readonly_mode`, exit `2`), and discover ephemeral Linux credentials at `/dev/shm/ntn-skills-$UID/credentials.env` (`0700`/`0600`).

## Security, Privacy & Data Boundaries

- **Zero Consumer-Time Network Access & Sealed Snapshots**: Everyday sessions read `0444/0555` local files; network calls occur only during explicit CLI commands or scheduled sync jobs. Local telemetry (`2 MiB` rotation) never leaves your machine.
- **Fail-Closed Secret & Portability Guards**: `credentials.env` enforces `0600` permissions; `new`, `push`, and `migrate` block out-of-root symlinks, sensitive filenames, and inline PEM/API tokens across all text files; `doctor` audits `path_portability`, `authoring_portability`, `encoded_binary_payload`, and `retained_resource_stub`.
- **Two-Tier Deletion Safety & Formal Verification**: User directories, edit sandboxes (`work clean` protects dirty sandboxes unless `--force-dirty`), and `--force` dirty `:copy` dirs retire to OS Trash, while rebuildable caches (`ntn-skills gc`) and verified clean v2 `:copy` snapshots release disk blocks directly. Core sync, store publish, provenance migration, crash recovery, `:copy`/bundled coexistence, and Pi prefetch invariants are verified by 6 TLA+ models + 23 counterexample specs under [`verification/`](./verification).

## Upgrade, Uninstall & Development

```bash
# Upgrade CLI (npm or git-backed release/.git install)
npm install -g ntn-skills@latest   # or: ntn-skills self-update

# Uninstall local runtime cleanly (never deletes your Notion database)
ntn-skills schedule uninstall && ntn-skills skill --uninstall

# Contributor quality gates
bun install
NTN_SKILLS_TEST_ONLY=1 bun run check   # Governance, biome lint, tsgo typecheck, build+pack smoke & parallel tests
bash verification/run-tlc.sh           # 6 TLA+ safety models + 23 single-fault counterexample configs
```

[Contributing (`CONTRIBUTING.md`)](./CONTRIBUTING.md) · [Security (`SECURITY.md`)](./SECURITY.md) · [Changelog (`CHANGELOG.md`)](./CHANGELOG.md) · [MIT License (`LICENSE`)](./LICENSE)
