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

---

`ntn-skills` turns a **3-table Notion database** (`Sources`, `Skills`, `Files`) into a visual, cross-machine control plane for your AI Agent skills — while keeping **everyday skill consumption 100% local, immutable, and zero-latency** via standard symlinks (`~/.agents/skills`), sealed read-only directory copies (`:copy`), and an auto-synthesized local directory skill (`skill-catalog`).

No MCP tool overhead on every prompt. No bloated git-submodule choreography across machines. Just clean local files for every agent host, and a clean Notion cockpit for you.

<p align="center">
  <img src="./docs/assets/01-skills-control-plane.png" alt="ntn-skills Skills table Active and Retired views in Notion" width="100%" />
</p>
<p align="center">
  <sub><b>Skills Control Plane</b> — <code>Active</code> &amp; <code>Retired</code> views governing 3-tier visibility (<code>always</code> / <code>discoverable</code> / <code>manual</code>), machine/workspace <code>Profiles</code>, <code>Scenes</code>, locked descriptions, and declarative <code>Local Patch</code> hooks.</sub>
</p>

---

## Quick Start

Paste this single sentence into **Claude Code, Cursor, Pi, Codex, Antigravity, Windsurf**, or any coding agent with shell access:

```text
Read https://raw.githubusercontent.com/yoyooyooo/ntn-skills/main/INSTALL.md and set up ntn-skills for me.
```

Your agent will inspect your machine, install the CLI (linking the built-in `ntn-skills` guide), help you store your Notion token in a `0600` local file (never pasted into chat), automatically create the 3 Notion tables on a blank page, enable background sync, and verify everything with `ntn-skills doctor`.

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
ntn-skills doctor
ntn-skills skill                # Print built-in agent guide shipped with this binary
```

</details>

### Prerequisites & Supported Platforms

- **OS**: macOS (`launchd` background timer, Finder Trash) and Linux (`systemd --user` timer, XDG Trash). Windows is supported via WSL2.
- **Runtime**: `git` plus **Node.js `>= 20`** (via `npm install -g ntn-skills`) or **[Bun](https://bun.sh) `>= 1.2.0`**.
- **Notion**: A [Notion Internal Integration](https://www.notion.so/profile/integrations) token granted access to one blank Notion page (or an existing `ntn-skills` root page).
- **Host Compatibility**: Works out of the box with Claude Code, Codex, Cursor, Pi, Antigravity, Windsurf, Custom Agent (`${HOME}/.custom-agent/workflows:copy`), and any agent reading Markdown skills from disk.

---

## Skill Lifecycle

Every skill flows through five deterministic stages — from scratch incubation or upstream Git onboarding, through zero-latency local consumption and progressive zero-fork/sandbox customization, to Git graduation and provenance-aware retirement:

```mermaid
flowchart TD
  S1["1. Intake & Draft
source add repo-url | new dir / new --pending"]
  S2["2. SSoT & 3-Tier Projection
Notion 3-Table Control Plane -> sync -> Immutable store/ (0444/0555)
always: symlinks / sealed :copy | discoverable: skill-catalog | manual: $skill / load"]
  S3A["3a. Zero-Fork Tuning (Preferred)
set skill --description / --patch
Custom Main = false (tracks upstream automatically)"]
  S3B["3b. Sandbox Overlay Loop
edit -> local test -> diff --remote -> push
Custom Main = true + Files override/delete
(or rescue: push dir --to source/name --overwrite --adopt)"]
  S4A["4a. Owned-Repo Direct Graduation
migrate / graduate skill --to-repo repo --push
Atomic Git push + Notion rebind + zero overlays"]
  S4B["4b. Protected-Branch PR & Auto-Convergence
migrate skill --to-repo repo --pr (never reset-overlay / rm pre-merge)
Post-merge: same-source -> sync --upstream --all | new/cross-repo -> attach --clear-patches"]
  S5["5. Provenance-Aware Exit
Third-party: rm source/name (soft retired tombstone)
Owned repo: rm source/name --rm-from-repo --push (bilateral retire + Trash)
Cross-repo (A != B): migrate name --to-repo B --from-repo A --push"]

  S1 --> S2
  S2 --> S3A
  S2 --> S3B
  S3B -- "reset-overlay (instant revert)" --> S2
  S3A --> S4A
  S3B --> S4A
  S3A --> S4B
  S3B --> S4B
  S4A --> S2
  S4B --> S2
  S2 --> S5
```

| Stage | Scenario | Canonical Command(s) | Control-Plane State | Local Projection |
| :--- | :--- | :--- | :--- | :--- |
| **1. Intake & Draft** | Import Git repos or adopt local scratch skills | `source add <url> [--root skills]` / `new [<dir...>] [--pending]` | Creates `Sources` + `Skills` rows (`Origin` bound or empty native draft) | Adopts local dir into Trash and replaces with managed symlink or `skill-catalog` index |
| **2. SSoT & 3-Tier Projection** | Pull Notion/Git truth into read-only local files | `sync [--full \| --upstream --all]` / `export` | Reads Data Sources (2m overlap window; subtree-hash pruning) | Publishes `0444/0555` `store/`, `by-name/`, `by-source/`, symlinks, and sealed `:copy` |
| **3. Progressive Customization** | Tune triggers/wording or patch scripts/body | `set <name> --description / --patch` or `edit -> diff --remote -> push` | Locks `Custom Description` / `Local Patch`, or sets `Custom Main = true` + `Files` overlays | Materializes merged UnionFS snapshot (`effectiveRev` updates atomically across hosts) |
| **4. Graduation & Convergence** | Solidify drafts/overlays back into Git | `migrate <name> --to-repo <dir> [--push \| --pr]` (post-merge: `sync --upstream --all` or `attach <name> --source <src> --clear-patches`) | `--push` rebinds & clears overlays immediately; `--pr` keeps Notion overlays pre-merge (**never** `reset-overlay` or `rm` before merge): post-merge, same-source skills auto-zero via `sync --upstream --all`, while unbound drafts / cross-repo PRs rebind via `attach --clear-patches` | Converges back to clean upstream-backed snapshot with zero `Skill ID` or `Requires` breakage |
| **5. Provenance-Aware Exit** | Retire unwanted skills or relocate across repos | `rm <source/name>` / `rm <source/name> --rm-from-repo --push` / `migrate <name> --to-repo B --from-repo A --push` | Third-party keeps `Status = retired` tombstone; owned repo moves row to Notion Trash; cross-repo rebinds `Origin` | Withdraws active symlinks / `:copy` directories across all synced machines |

<p align="center">
  <img src="./docs/assets/03-skill-side-peek.png" alt="ntn-skills Skill Side Peek drawer showing Upstream Files and SKILL.md overlay" width="100%" />
</p>
<p align="center">
  <sub><b>Skill Side Peek &amp; Zero-Fork Overlay</b> — Inspecting <code>k8s-incident-triage</code> with <code>Source Path</code>, <code>Requires</code>, <code>Revision</code>, the read-only <code>Upstream Files</code> child page at row 1, and an inline <code>SKILL.md</code> overlay.</sub>
</p>

| Agent Mode | When Active | What the Agent Sees & Does |
| :--- | :--- | :--- |
| **Consumer Mode (99% of sessions)** | Everyday coding, research, design, and ops work | **Zero Notion awareness, zero network calls**: reads `always` skills directly from `~/.agents/skills/<name>` (or sealed `:copy`), discovers `discoverable` skills in 2 pure file reads via `skill-catalog`, and wakes `manual` reserves on demand via `$skill`, `skill_find` / `skill_load`, or `ntn-skills load`. Never edits `exports/`, `:copy`, or `store/` in place. |
| **Maintainer Mode (1% of sessions)** | Only when asked to install, import, author, patch, or audit skills | Loads the built-in **`ntn-skills`** guide (`ntn-skills skill`), runs `set` or isolated `edit -> diff --remote -> push` / `migrate` workflows, and moves temporary workspaces to OS Trash. |

---

## Best Practices (Human × Agent Collaboration)

1. **Keep projections read-only; Agents use `edit/push` (never generic Notion APIs); Humans tweak on web & converge via `sync`**
   - *Practice*: Agents modify skills exclusively via `ntn-skills edit "<source/name>" -> test -> diff --remote -> push` (or rescue accidental in-place edits via `push "<dir>" --to "<source/name>" --overwrite --adopt`), never editing `~/.agents/skills/`, `:copy`, or `store/` directly and never calling generic Notion page tools (`notion-update-page`). Humans freely edit properties or draft bodies in Notion web/mobile (checking `Custom Main` when intentionally overriding an upstream body).
   - *Why*: `store/` and `:copy` exports are sealed (`0444/0555` + v2 SHA-256 manifest) to prevent silent drift, while generic Notion page writes corrupt row-1 `Upstream Files` anchors, `Preview Hash` / `Revision` locks, and chunked code/binary blocks.
2. **Guard context budget with `always / discoverable / manual` 3-tier visibility**
   - *Practice*: Keep `always` lean (**~15–30** daily foundations & routers), curate **50–250** domain skills as `discoverable` across **5–8 coarse `Scenes`** (`coding`, `ops`, `design`, `research`, `automation`), and park **1,000+** external repo imports in `manual`. Review `ntn-skills status` periodically to promote 30-day `Hot Loads`.
   - *Why*: Top-level prompt cost stays $O(1)$ regardless of library size while every `discoverable` skill remains reachable in two local file reads.
3. **Climb the progressive customization ladder (`set` patches before `edit` forks)**
   - *Practice*: Start with `ntn-skills set <skill> --description "..."` (locks `Custom Description`) and `--patch '@replace "OldHost" => "your agent"'` (`Local Patch` skips fenced code blocks and inline backticks automatically). Escalate to `edit -> push` (`Files` overlays or `Custom Main = true`) only when changing scripts or rewriting the body.
   - *Why*: Keeping `Custom Main = false` lets upstream Git improvements flow in automatically without merge chores, while `doctor` / `sync` validate patch syntax and flag zero-match rules.
4. **Bind owned checkouts in `local_upstreams` for dual-entry editing & `sync --upstream` auto-zeroing**
   - *Practice*: Register your personal/team skill repos (and desktop app-bundled skill folders) under `local_upstreams` in `~/.config/ntn-skills/config.json`, then run `ntn-skills sync --upstream --all` manually or on a schedule.
   - *Why*: Whether you graduate via `migrate --push`, merge a same-source `--pr` branch (never run `reset-overlay` or `rm` before the PR merges; unbound new drafts or cross-repo PRs run `attach <name> --source <src> --clear-patches` post-merge), or commit directly in Git, `sync --upstream --all` advances `Pinned Commit` and automatically resets `Custom Main = false`, absorbed `Local Patch`, and redundant overlays once upstream matches.
5. **Isolate resident surfaces with `Profiles`; inspect & disambiguate across profiles with `--profile` and `<source>/<skill>`**
   - *Practice*: Scope each machine's `config.profiles` (e.g. `["default", "pro"]` on desktop, `["default"]` on servers, `["company"]` for internal runbooks). Query inactive profiles on demand via `find/status --profile <p>` (or `--all-profiles` in CLI, MCP, and Pi), and qualify multi-source duplicate names as `<source>/<skill>` (or `$source/skill`).
   - *Why*: Keeps daily workspaces clutter-free without polluting host exports, while eliminating silent wrong-source picks when two repositories define the same skill slug.
6. **Match exit commands to skill provenance**
   - *Practice*: Use `ntn-skills rm <source/name>` for unwanted third-party skills, `ntn-skills rm <name...> --rm-from-repo --push` for owned `local_upstreams` repos, and `ntn-skills migrate <name...> --to-repo <repo-B> --from-repo <repo-A> --push` when moving across repos (`--from-repo` is strictly for cross-repo `Repo A != Repo B`).
   - *Why*: Preserves anti-reimport tombstones on third-party upstreams, performs transactional Git + Notion Trash cleanup on owned repos, and prevents `Skill ID` or `Requires` breakage during cross-repo moves.

---

## Architecture

```mermaid
flowchart LR
  subgraph Control["Notion Control Plane (Human Visual Cockpit)"]
    SRC["Sources
(Upstream & Private Git Repos)"]
    SKL["Skills
(Visibility / Scenes / SKILL.md)"]
    FIL["Files
(Draft Assets & Overlay Diffs)"]
  end

  subgraph Local["Local Runtime ($XDG_DATA_HOME/ntn-skills)"]
    CAT["catalog.json & manifest.json
(Delta Watermark + Static Lockfile)"]
    STO["Immutable Store
(0444/0555 · by-name/ & by-source/)"]
  end

  subgraph Hosts["Host-Agnostic Zero-Latency Consumption"]
    EXP["~/.agents/skills/ or sealed :copy target
(always skills + auto skill-catalog)"]
    ANY["Any Agent Host (Claude Code / Codex / Cursor / Antigravity / Custom Agent)
2-hop pure file Read"]
    PI["Pi Extension & Built-in MCP
($skill / skill_find / skill_load)"]
  end

  SRC --> SKL
  FIL --> SKL
  Control -- "12m delta sync (launchd / systemd)" --> CAT
  CAT --> STO
  STO -- "Atomic Symlink / Sealed Copy" --> EXP
  EXP --> ANY
  CAT --> PI
  STO --> PI
```

---

## Minimal 3-Table Notion Schema

Created automatically by `ntn-skills init --root <blank-page-url>` (which also configures the default `Skills` view to filter `Status != retired` and adds a dedicated `Retired` archive view via the Notion Views API; Notion views remain pure human dashboards as `ntn-skills` queries Data Sources directly):

| Table | Purpose | Key Properties |
| :--- | :--- | :--- |
| **`Sources`** | Upstream & private Git skill repositories | `Name`, `Repo URL`, `Ref`, `Pinned Commit`, `Policy` (`track \| pinned \| manual`), `Root Prefix`, `Enabled`, `Last Checked`, `Skills` |
| **`Skills`** | Master catalog, 3-tier routing, zero-fork customization & `SKILL.md` body | `Name` (lowercase `a-b-c` slug), `Description`, `Enabled`, `Visibility` (`always \| discoverable \| manual`), `Profiles`, `Scenes`, `Requires`, `Origin`, `Source Path`, `Custom Main`, `Custom Description`, `Local Patch`, `Status` (`active \| draft \| retired`), `Revision`, `Preview Hash`, `Supporting Files` |
| **`Files`** | Draft supporting files & upstream diff overlays | `Name`, `Skill`, `Path`, `Status` (`override \| delete`), `Executable`, `SHA256`, `External URL`, `Attachment` |

> **Subtree-Hash Pruning & Zero Redundancy**: Unmodified upstream skills store **0 rows** in `Files` (an auto-maintained read-only `Upstream Files` child page at row 1 of each Skill page shows the upstream file tree). `Sources.Root Prefix` persists comma-separated subdirectory scopes, including nested `*/skill` and `tasks/*/skill` (the skill name defaults to the parent directory, and only files inside `skill/` are packaged; the same name from two roots is an error), while filtering `test/fixtures/dist` mirrors; untouched sibling skills incur **0 Notion writes** on new upstream commits.

<p align="center">
  <img src="./docs/assets/02-sources-and-files.png" alt="ntn-skills Sources and Files tables in Notion showing subtree-hash pruning" width="100%" />
</p>
<p align="center">
  <sub><b>Sources &amp; Files Tables</b> — <code>track</code> / <code>pinned</code> / <code>manual</code> Git repositories with persisted <code>Root Prefix</code>, paired with a zero-redundancy <code>Files</code> table storing only draft assets and <code>override | delete</code> overlays.</sub>
</p>

### How Notion Fields & Local `config.json` Work Together

Notion owns **logical intent**, each machine's `~/.config/ntn-skills/config.json` owns **physical host mounts**, and Notion database views are purely human dashboards (`ntn-skills` queries Data Sources directly):

- **`Visibility` (When a skill enters context)**:
  - `always` (~15–30 foundational workflows & routers): linked directly into host folders and visible in every turn;
  - `discoverable` (~50–250 domain skills): pre-materialized under `by-name/` & `by-source/` behind `skill-catalog` ($O(1)$ prompt cost);
  - `manual` (1,000+ community reserves): metadata-indexed only, materialized on demand via `$skill`, `skill_load`, `Requires`, or `load`.
- **`Profiles` (Where a skill lands)**: intersects `Skills.Profiles` (empty defaults to `["default"]`) with `config.profiles` and per-target `exports[i].profiles` across machines (`pro`), hosts (`claude`, `cursor`), or org boundaries (`company`).
- **`Scenes` (Catalog sharding & MCP sandboxing)**: shards `skill-catalog/references/<scene>.md` (colliding cross-source entries auto-disambiguate as `<source>/<slug>` pointing to `by-source/<source>/<slug>/SKILL.md`), promotes scene exports via `export --scene`, and enforces server-side allowlists via `ntn-skills mcp --scenes ops,coding`.
- **Optional Notion UI `Retire` / `Restore` buttons**: add a `Retire` button (`Enabled -> Unchecked`, `Visibility -> manual`, `Status -> retired`) in active views and a `Restore` button (`Enabled -> Checked`, `Status -> active`) in the `Retired` view for one-click web toggles without touching Notion Trash.

```jsonc
{
  "profiles": ["default", "pro"],
  "local_upstreams": [{ "dir": "~/code/my-skills", "source": "my-skills" }],
  "bundles": { "core-ops": ["dagu-automation", "k8s-incident-triage"] },
  "include_exports": ["~/code/team-workspace/exports.spec.json"],
  "exports": [
    { "dir": "~/.agents/skills", "profiles": ["default", "pro"], "default_only": true, "mode": "symlink" },
    { "dir": "${HOME}/.custom-agent/workflows", "profiles": ["default"], "default_only": true, "mode": "copy" }
  ]
}
```

---

## CLI Reference

All commands support `--json` (emitting structured `{ ok: false, error: { code, tag, kind, exitCode, message, details, hints } }` payloads on error) and non-interactive `</dev/null` invocation.

### Setup, Inspection, Packaging & Sync
```bash
# Bootstrap or bind library (`:copy` seals exports read-only 0444/0555 by default; use `:copy:writable` when runtime writes inside skill dirs)
ntn-skills init [--root <notion-page-url>] [--export ~/.agents/skills] [--export '${HOME}/.custom-agent/workflows:copy'] [--mode symlink|copy] [--profile default,pro] [--prefetch discoverable]
ntn-skills skill [--path] [--install [--dest ~/.agents/skills] [--force]] [--uninstall]
ntn-skills doctor [--json]
ntn-skills status [--days 30] [--profile <p> | --all-profiles] [--json]
ntn-skills telemetry [--hours 24] [--json]

# One-way sync (add --upstream [--all] to reconcile track + manual Git sources and materialize locally in one shot)
ntn-skills sync [--upstream [--all | --include-manual] [--strict-drift]] [--full] [--dry-run] [--coalesce] [--json]

# Offline catalog search, on-demand read-only store materialization, and portable archive packaging
ntn-skills find [query] [--scene <scene>] [--source <source>] [--visibility always|discoverable|manual] [--profile <p> | --all-profiles] [--json]
ntn-skills info <name-or-source/name> [--path] [--file <subpath>] [--no-materialize] [--profile <p> | --all-profiles] [--json]
ntn-skills load <name-or-source/name> [<file...>] [--refresh] [--path-only] [--json]
ntn-skills path <name-or-source/name> [<subpath>] [--refresh] [--json]
ntn-skills run [--runner <program>] [--refresh] [--json] <name-or-source/name> <script> [--] [<arg...>]
ntn-skills pack <name-or-source/name> [-o <file-or-dir>] [--format zip|tar.gz] [--with-requires] [--path-only] [--refresh] [--json]
```

### Targeted & Declarative Exports
```bash
# Reconcile configured exports (including config.json `bundles` and `include_exports`)
ntn-skills export [--force] [--dry-run] [--json]

# Project an exact allowlist (auto-materializes manual skills, closes Requires by default, supports :copy & :copy:writable)
ntn-skills export --to <dir[:symlink|:copy|:copy:writable]> --skills skill-a,skill-b [--exclude noisy-dep] [--with-requires | --no-requires] [--no-router] [--mode symlink|copy] [--writable] [--force] [--dry-run] [--json]
ntn-skills export --spec ./exports.spec.json [--mode symlink|copy] [--writable] [--force] [--dry-run] [--json]
```

### Editing, Rescue Adoption, Metadata & Provenance Lifecycle
```bash
# Isolated workspace loop (`diff`, `push`, and `abort` accept either "$WORKDIR" or `<name-or-source/name>` directly!)
WORKDIR=$(ntn-skills edit "<name-or-source/name>" [--reuse | --new])
ntn-skills diff "<workdir-or-name-or-source/name>" --remote
ntn-skills push [<workdir-or-name-or-source/name...>] [--pending] [--exclude <name,...>] [--dry-run] [--force] [--json]
ntn-skills abort [<workdir-or-name-or-source/name...>] [--unchanged] [--dry-run] [--json]
ntn-skills work list [--json]
ntn-skills work clean [--days 7] [--force-dirty] [--dry-run] [--json]   # Skips dirty workdirs unless --force-dirty
ntn-skills gc [--dry-run] [--grace-hours 24] [--no-git-gc] [--json]     # Reachability GC for store/ & repos/ caches

# Rescue/overwrite from a plain directory (auto-adopts & restores symlink/sealed :copy inside export roots; or pass --adopt / --no-adopt)
ntn-skills push <plain-dir> --overwrite [--to <name-or-source/name>] [--adopt | --no-adopt] [--force-description] [--dry-run] [--json]

# Create/adopt drafts & zero-fork declarative tuning
ntn-skills new [<dir...>] [--pending] [--exclude <name,...>] [--include-symlinks] [--name <slug>] [--always | --discoverable | --manual] [--profiles default] [--scenes ops] [--adopt | --no-adopt] [--dry-run] [--json]
ntn-skills set [<name-or-source/name...>] [--source <source>] [--always | --discoverable | --manual] [--enable | --disable] \
  [--add-profile <p>] [--rm-profile <p>] [--add-scene <s>] [--rm-scene <s>] [--require <dep>] \
  [--description <text> | --reset-description] [--patch <rules> | --clear-patch]

# Graduation (--push or protected-branch --pr), cross-repo move (--from-repo only when Repo A != Repo B), overlay reset & retirement
ntn-skills migrate <name-or-source/name...> --to-repo ~/code/my-skills [--source <src>] [--subdir skills] [--from-repo <old-repo>] [--push | --pr [--branch <b>] [--base main]] [--dry-run] [--json]
ntn-skills graduate <name-or-source/name...> --to-repo ~/code/my-skills [--push | --pr [--branch <b>] [--base main]] [--dry-run]
ntn-skills pull <name-or-source/name> <git-repo-skill-dir> --clean [--bake-patch]
ntn-skills attach [<name-or-source/name...>] --source <source> [--path <subdir>] [--all-matching] [--clear-patches] [--rm-from-repo <old-repo> [--push]] [--dry-run]
ntn-skills detach <name-or-source/name...> [--no-bake-patch] [--rm-from-repo <local-git-repo> [--push]] [--dry-run]
ntn-skills reset-overlay <name-or-source/name> [<file-path>]
ntn-skills rm <name-or-source/name...> [--rm-from-repo [--from-repo <owned-git-repo>] [--push]] [--archive] [--dry-run] [--json]
```

### Upstream Git Sources & Scheduling
```bash
# Manage Git sources (persists --root prefixes; community repos default to manual, pass --discoverable for primary repos)
ntn-skills source add <repo-url> [--name <name>] [--ref main] [--root skills] [--policy track|pinned|manual] [--profiles company] [--discoverable] [--scenes ops,coding]
ntn-skills source list [--json]
ntn-skills source info <source> [--json]
ntn-skills source set <source> [--policy track|pinned|manual] [--ref <branch>] [--root <prefix,...>] [--enable | --disable]
ntn-skills source sync <source> [--root <subdir>] [--prune] [--update-pinned] [--include-retired] [--visibility manual|discoverable|always | --discoverable] [--profiles <p1,p2>] [--dry-run] [--json]
ntn-skills upstream check [<source>] [--all | --include-manual] [--strict-drift] [--json]
ntn-skills upstream apply [<source>] [--all | --include-manual] [--sync] [--full] [--dry-run] [--max-sources 10] [--timeout-sec 900] [--strict-drift] [--json]

# Native OS background timers (macOS launchd / Linux systemd) & external scheduler templates
ntn-skills schedule install [--sync-every 12m] [--full-at 04:12] [--upstream-every 6h]
ntn-skills schedule status [--json]
ntn-skills schedule run <sync | sync-full | upstream> [--all] [--max-sources <n>] [--timeout-sec <sec>] [--strict-drift]
ntn-skills schedule uninstall
ntn-skills schedule export <dagu | github-actions | crontab> [--track-only] [--every 2h] [--max-sources <n>] [--timeout-sec <sec>]
```

---

## Built-in Read-Only MCP Server (`ntn-skills mcp`)

Any MCP-compatible agent host (such as Claude Code, Cursor, Antigravity `agy`, or Windsurf) can discover and load skills on demand over standard `stdio` JSON-RPC 2.0 without duplicating `skill-catalog` prompts:

```bash
ntn-skills mcp [--library <uuid>] [--scenes ops,coding] [--instructions "<text>"]
```

Exposes two read-only tools (`readOnlyHint: true`):
- **`skill_find`**: Empty call returns a compact per-scene discoverable count overview; supports `query`, `scene`, `source`, `visibility`, `profile`, and `all_profiles` (emitting actionable cross-profile hints when active-profile search returns 0 matches while inactive profiles match).
- **`skill_load`**: Loads by `<name>`, slug, or `<source>/<skill>` with optional `files` (`['references/guide.md']`) to bundle supporting text docs in one call, enforces multi-source duplicate disambiguation, returns local `Requires` paths, and injects the read-only `ntn-skills edit "<qualifiedName>"` boundary declaration.

Example `mcp_config.json` (pass `"args": ["mcp", "--scenes", "ops,coding"]` to scope a host to specific scenes):

```json
{
  "mcpServers": {
    "ntn-skills": {
      "command": "ntn-skills",
      "args": ["mcp"],
      "eager": true
    }
  }
}
```

---

## Pi Extension

Install with `--with-pi` (or link `packages/pi-extension` into `~/.pi/agent/extensions/ntn-skills`) to unlock:
- **Inline `$skill` & `$source/skill` triggers**: Type `$my-skill`, `$source/my-skill`, or `$native/my-skill` in any prompt — automatically disambiguates multi-source collisions, falls back offline to inactive-profile snapshots in `catalog.json` / `store/`, and emits actionable diagnostics on collisions or missing scoped skills while ignoring ordinary `$var` tokens in headless/RPC mode.
- **`skill_find`, `skill_load` & `/skills`**: Zero-network catalog search with `profile` / `all_profiles` support, `skill_load({ name, files })` supporting-file bundling, and `Hot Loads` tracking, while `/skills` surfaces `localPending` (`unmanagedNewSkills`, `collidingExportDirs`, `dirtyManagedCopies`, `shadowingExportDirs`, `danglingLinks`) and duplicate-slug warnings.

---

## How It Compares

Different setups manage Agent Skills along different layers of the stack. Rather than competing with local dotfiles or multi-agent runtime gateways, `ntn-skills` focuses specifically on the **large-scale skill knowledge, upstream tracking, and tiered local distribution layer**:

1. **Plain local / Git symlinks** (dotfiles, `skills.sh`, manual symlinks): fastest to start, zero external dependencies, full Git/editor transparency.
2. **Multi-Agent Gateway / Runtime**: unified model routing/fallbacks, local API gateways and budgets, shared MCP server multiplexing, global instructions, and local per-agent tool routing — offline-first runtime orchestration.
3. **`ntn-skills`**: Notion 3-table control plane (`Sources`, `Skills`, `Files`) paired with upstream Git tracking, zero-fork `Local Patch` & reversible overlays, 3-tier visibility (`always` / `discoverable` / `manual`), dependency-closed multi-target exports, and on-demand MCP / Pi materialization.

| Dimension | Plain local / Git symlinks | Multi-Agent Gateway / Runtime | `ntn-skills` |
| :--- | :--- | :--- | :--- |
| **Source of truth & authoring UX** | Local folders and Git commits; full editor/PR control, manual cross-machine sync | Local library folder + config (`library.json`), desktop/TUI/web UI and CLI; optional encrypted WebDAV/S3/GitHub sync | Notion 3-table database + Git upstreams; visual web/mobile metadata & draft editing, pulled one-way into immutable local snapshots (`0444/0555`) |
| **Scale & multi-view governance** | Transparent for a flat list; lacks structured filtering, usage visibility, or lifecycle states at scale | Per-agent toggles, per-machine `off-here`, per-project assignment, and optional single-skill router (`routed` / `direct`) | Built for 50–1,000+ skills; filter/group in Notion by `Scenes`, `Profiles`, `Visibility`, `Origin`, and `Status`, backed by offline `status` & 30-day `Hot Loads` |
| **Upstream tracking & hot-patching** | Git submodules or forks; customizing upstream skills usually requires maintaining forks | Built-in GitHub/git updates and optional `auto-update`; locally edited skills are skipped unless `--replace-edits` | `track` / `pinned` / `manual` repos with `Root Prefix` & subtree-hash pruning; zero-fork `Local Patch` + Notion overlays, `reset-overlay`, and `--push` / `--pr` Git graduation |
| **Context budget & multi-target slicing** | Linked skills sit at the top level unless split manually; dependency closure is DIY | Per-agent & per-project assignment (`link` / `copy`) plus single-entry local skill router (`routed` / `direct`) | 3-tier visibility, `by-name/` & `by-source/` links with compact `skill-catalog`, declarative slicing (`--skills`, `bundles`, `--spec`, sealed `:copy`) with `Requires` closure |
| **External dependencies & best fit** | Filesystem + Git only; ideal for `< 20` stable skills or single-repo teams | Offline-first, zero SaaS dependency; ideal for unified models, routing, MCPs, global instructions, and moderate skill sets | **Trade-off**: requires a Notion token and periodic sync; best for curating 50–1,000+ skills across multiple upstreams, machines, and hosts with zero consumer-time network calls |

### Honest Trade-Offs

- **Requires Notion & periodic sync**: `ntn-skills` relies on a Notion Integration token for its control plane, and web edits propagate on the next background sync (or manual `ntn-skills sync`) rather than instantaneously offline.
- **Heavier than needed below ~20 skills**: For a small, static set of skills, plain local/Git symlinks or a local Multi-Agent Gateway / Runtime library is lighter to operate.
- **Single-responsibility by design**: `ntn-skills` intentionally leaves model routing, API gateways, shared global instructions, and general MCP proxying to dedicated control planes.

### Recommended Combination

Pair a **Multi-Agent Gateway / Runtime** for the execution layer (models, fallbacks, budgets, global instructions, and local MCP distribution) with **`ntn-skills`** for the large-scale skill knowledge layer — registering `ntn-skills mcp` as a direct local `stdio` MCP entry (or mounting `~/.agents/skills` / `:copy` projections) on each agent host so skill reads remain 100% local and zero-latency.

---

## Security, Privacy & Data Boundaries

- **Zero Consumer-Time Network Access & Sealed Snapshots**: Everyday consumption reads immutable local files (`0444/0555`) under `$XDG_DATA_HOME/ntn-skills/store/` and sealed `:copy` exports (`.ntn-managed-copy.json` v2 SHA-256 dirty guard prevents clobbering local edits). Network calls happen only during explicit CLI invocations or scheduled sync jobs.
- **Local-Only Credentials & Fail-Closed Secret Scanner**: `credentials.env` enforces `0600` permissions under `$XDG_CONFIG_HOME/ntn-skills/`. Before uploading, `new`, `push`, and `migrate` block out-of-root symlinks, sensitive filenames (`.env*`, private keys, `*credentials*`, `secrets.*`, `.netrc`, `_authToken` `.npmrc`), and inline PEM/API tokens without printing secret contents. Local usage telemetry and rotated `2 MiB` sync logs never leave your machine.
- **Real-HOME Test Isolation, Trash-Only Cleanup & Formal Verification**: Automated tests enforce `NTN_SKILLS_TEST_ONLY=1` and real-`HOME` write blocks. Cleanups move retired local workspaces/artifacts to OS Trash (`work clean` preserves dirty workspaces unless `--force-dirty`). Core overlap-window sync, immutable publish, provenance migration, crash recovery, `:copy` coexistence, and Pi prefetch invariants are model-checked with 6 TLA+ specifications under [`verification/`](./verification).

---

## Scope & Non-Goals

- **Focused on Agent Skills**: `ntn-skills` governs Markdown/script-based Agent Skills (`SKILL.md` + supporting references/scripts). It is **not** an MCP server proxy, secret manager, or general machine provisioning tool.
- **One-Way Three-Channel Architecture by Design**: `ntn-skills sync` strictly pulls from Notion/Git into read-only local snapshots (with `--dry-run` zero-write previews) and reports `localPending` items without silently pushing local scratch edits to Notion. Creating/adopting goes through `new`, zero-fork metadata/patch tuning goes through `set`, and content modifications go through `edit -> diff --remote -> push` (or `migrate` / `graduate` into Git).

---

## Upgrade & Uninstall

```bash
# Upgrade to the latest release (preserves config, credentials, and local store)
npm install -g ntn-skills@latest   # or re-run scripts/install.sh if installed from source

# Uninstall cleanly (never deletes your Notion database)
ntn-skills schedule uninstall
ntn-skills skill --uninstall
# Then move ~/.local/share/ntn-skills, ~/.config/ntn-skills, and ~/.local/bin/ntn-skills to Trash
```

---

## Development, Contributing & License

```bash
bun install
NTN_SKILLS_TEST_ONLY=1 bun run check   # Runs governance, biome lint, tsc typecheck, pack smoke & parallel invariant/unit test suites
bash verification/run-tlc.sh           # Runs 6 TLA+ formal models + 21 counterexample configs
```

- [Contributing Guide (`CONTRIBUTING.md`)](./CONTRIBUTING.md)
- [Security Policy (`SECURITY.md`)](./SECURITY.md)
- [Changelog (`CHANGELOG.md`)](./CHANGELOG.md)
- [MIT License (`LICENSE`)](./LICENSE)

## Multi-Tenant Host Co-Tenancy, Bypass Radar & Local App Governance

- **5-Tier Export & Host Conflict State Machine**:
  1. **Managed**: healthy store symlinks / `:copy`, broken store links (`danglingLinks`), and locally modified `:copy` (`dirtyManagedCopies`).
  2. **Physical Slot Collisions (`slotCollisions` / `collidingDirs`)**: only entries occupying a target's active `desiredSlots`, split into `same_origin_unpacked` (eligible for `ntn-skills push "<dir>" --to "<source>/<skill>" --overwrite --adopt`) and `foreign_occupant` (external tool fingerprint, external symlink, plain file, or mismatched `frontmatter.name` — never suggests `--overwrite --adopt`).
  3. **Name Shadowing (`shadowingDirs` / `[name_shadowing]`)**: non-slot directories (e.g. `acme-swarm`) whose `SKILL.md` declares `name: swarm` matching an active managed skill across `always`, `discoverable`, or `manual`. Never suggests `--overwrite --adopt`; surfaces remediation in `sync`, `status`, `doctor`, and Pi `/skills`.
  4. **Coexisting External / Ignored (`externalManagedDirs` / `ignoredEntries`)**: dot-hidden system dirs (`.system`), `ignore` / `export_ignore` globs (e.g. `"acme-*"`), and external-fingerprinted skills (`<!-- <tool>-managed-skill -->`, `.*-skills.marker`, `.sync-manifest.json`, or `/Applications/*.app/...` symlinks) without unexempted shadowing.
  5. **Unmanaged New Drafts (`unmanagedNewDirs`)**: plain user drafts eligible for `ntn-skills new --pending`.
- **Cross-Host Read-Only Bypass Radar (`extra_audit_dirs` & `auto_audit_host_dirs`)**: automatically audits existing standard host roots (`~/.codex/skills`, `~/.pi/agent/skills`, `~/.omp/agent/skills`, `~/.agents/skills`, `~/.claude/skills`) not in `exports` in strict read-only mode (`auto_audit_host_dirs: true` by default) to detect cross-directory `[name_shadowing]` and stale managed remnants (kept separate in `Host Radar:` without double-counting `Exports:`).
- **Repo-less Local App Governance**:
  - `local_upstreams[].readonly: true`: one-way SHA-256 sync from read-only local `.app` skill directories into Notion (preserving authoritative `Name`, `Custom Description`, `Visibility`, and `Local Patch`) while hard-blocking reverse repo writes across `rm --rm-from-repo`, `migrate --to-repo` / `--from-repo`, `attach --rm-from-repo`, and `detach --rm-from-repo` (including cross-clone remote identity checks).
  - `file://` Sources missing on another machine soft-skip across `sync`, `export --to/--spec`, `sync --upstream`, and `status` (`skipped_unreachable_local_source`, exit code `0`, `doctor` stays healthy).
  - `foreign_tame`: declarative `"trash"` or incremental `"vendor"` rules (default `require_external_fingerprint: true`; `vendor_dir` acts as a parent container writing `<vendor_dir>/<slug>/.ntn-vendor-tamed.json`, scans via `scanLocalSkillDirectory` before copying, refuses non-empty foreign folders without `.ntn-vendor-tamed.json`, and retires obsolete files strictly via OS Trash):

```json
{
  "export_ignore": ["acme-internal-*"],
  "auto_audit_host_dirs": true,
  "extra_audit_dirs": ["~/.custom-host/skills"],
  "local_upstreams": [
    { "dir": "/Applications/Acme.app/Contents/Resources/skills/acme-helper", "to": "acme-helper", "readonly": true }
  ],
  "foreign_tame": [
    {
      "match": "acme-*",
      "mode": "vendor",
      "require_external_fingerprint": true,
      "vendor_dir": "~/.local/share/ntn-skills/vendor"
    }
  ]
}
```
