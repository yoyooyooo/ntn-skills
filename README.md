<h1 align="center">ntn-skills</h1>
<p align="center">Notion 3-table control plane and zero-latency local skill runtime for AI coding agents.</p>
<p align="center">
  <a href="./README.md">English</a> · <a href="./README.zh-CN.md">简体中文</a>
</p>
<p align="center">
  <a href="#quick-start">Quick Start</a> ·
  <a href="#how-it-works">How It Works</a> ·
  <a href="#how-it-compares">How It Compares</a> ·
  <a href="#cli-reference">CLI Reference</a> ·
  <a href="#security-privacy--data-boundaries">Security</a> ·
  <a href="./INSTALL.md">Agent Setup (<code>INSTALL.md</code>)</a> ·
  <a href="./skills/ntn-skills/SKILL.md">Built-in Guide (<code>SKILL.md</code>)</a>
</p>

---

`ntn-skills` turns a **3-table Notion database** (`Sources`, `Skills`, `Files`) into a visual, cross-machine control plane for your AI Agent skills — while keeping **everyday skill consumption 100% local, immutable, and zero-latency** via standard symlinks (`~/.agents/skills`), managed directory copies (e.g. cloud sandboxes), and an auto-synthesized local directory skill (`skill-catalog`).

No MCP tool overhead on every prompt. No bloated git-submodule choreography across machines. Just clean local files for every agent host, and a clean Notion cockpit for you.

<p align="center">
  <img src="./docs/assets/01-skills-control-plane.png" alt="ntn-skills Skills table Active and Retired views in Notion" width="100%" />
</p>
<p align="center">
  <sub><b>Skills Control Plane</b> — <code>Active</code> &amp; <code>Retired</code> views governing 3-tier visibility (<code>always</code> / <code>discoverable</code> / <code>manual</code>), machine/workspace <code>Profiles</code>, <code>Scenes</code>, locked descriptions, and declarative <code>Local Patch</code> hooks.</sub>
</p>

---

## Quick Start

Paste this single sentence into **Claude Code, Cursor, Pi, Codex, Grok Bot, Antigravity**, or any coding agent with shell access:

```text
Read https://raw.githubusercontent.com/yoyooyooo/ntn-skills/main/INSTALL.md and set up ntn-skills for me.
```

Your agent will inspect your machine, install the CLI (linking the built-in `ntn-skills` guide), help you store your Notion token in a `0600` local file (never pasted into chat), automatically create the 3 Notion tables on a blank page, enable background sync, and verify everything with `ntn-skills doctor` (`6/6 pass`).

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

---

## Prerequisites & Supported Platforms

- **OS**: macOS (launchd background timer, Finder Trash) and Linux (systemd user timer, XDG Trash). Windows is supported via WSL2.
- **Runtime**: `git` plus **Node.js `>= 20`** (via `npm install -g ntn-skills`) or **[Bun](https://bun.sh) `>= 1.2.0`**.
- **Notion**: A [Notion Internal Integration](https://www.notion.so/profile/integrations) token granted access to one blank Notion page (or an existing `ntn-skills` root page).
- **Host Compatibility**: Works out of the box with Claude Code, Codex, Cursor, Pi, Antigravity, Grok Bot (`${HOME}/agent-data/workflows:copy`), and any agent reading Markdown skills from disk.

---

## How It Works

You do **not** need to memorize CLI flags for daily use. `ntn-skills` separates **what you do as a human** from **how your agents consume or maintain skills**.

### 1. The Human Perspective (What You Care About)

1. **Tweaking Properties Directly in Notion (Desktop or Mobile)**
   - **What you do**: Change `Visibility` (`always` for top-level daily skills, `discoverable` for curated on-demand skills indexed into `skill-catalog`, `manual` for silent external reserves), edit `Description` triggers, organize `Scenes` / `Profiles`, or uncheck `Enabled`.
   - **How it takes effect**: Just close the tab. Each machine's 12-minute background sync updates local symlinks and rebuilds `skill-catalog` automatically — or tell your agent *"sync my skills"* (`ntn-skills sync`) to apply immediately.

2. **Editing `SKILL.md` Body Text in Notion (One Important Distinction)**
   - **Notion-native draft skills (`Origin` is empty)**: The Notion page body *is* the single source of truth. Any edit you make in Notion flows straight to your machines on sync (`ntn-skills sync --full` forces an immediate body refresh if Notion omits page-body timestamps).
   - **Upstream Git skills (`Origin` is set)**: By default (`Custom Main` unchecked), the Notion page body is a **read-only preview mirror** of the upstream Git file, and local consumption follows Git. If you intentionally edit an upstream skill's body in Notion and want machines to consume your version, **check `Custom Main`** (otherwise `sync` surfaces a drift warning so you never wonder why a web edit didn't go live).

3. **Live-Patching an Upstream Skill Without Forking Its Repo**
   - **What you do**: Tell your agent in plain language: *"Add our local directory conventions and a helper script to the `dagu` skill and push the patch to Notion so I can test it this week."*
   - **What happens**: Your agent runs an isolated `edit -> diff --remote -> push` cycle, setting `Custom Main = true` and recording `override / delete` entries in `Files`. Every machine immediately consumes the merged UnionFS snapshot (Upstream Git + Notion overlay).
   - **Two clean exits**:
     - Discard the experiment: say *"Revert local overlays on `dagu`"* (`reset-overlay`) to snap back to clean upstream in one second.
     - Graduate into your personal Git repo (or move across repos): run `ntn-skills migrate dagu --to-repo ~/Documents/code/personal/my-skills --push` (alias `graduate`) to auto fast-forward clean local repos (`git pull --ff-only`), bake patches into Git, push, and rebind in place—archiving redundant Notion overlays and clearing baked patches/locks with zero `Skill ID` or `Requires` breakage.

4. **Incubating a Temporary Local Skill First, Then Saving It to Notion**
   - **Incubate locally**: Have your agent create a plain local skill folder right inside `~/.agents/skills/<temp-skill>/` and iterate across local sessions without touching Notion (background sync never touches unmanaged local folders, and `sync` reports unmanaged local candidates under `Local Pending`).
   - **Save & adopt in place**: Once happy, tell your agent *"Save `<temp-skill>` to Notion"* (`ntn-skills new ~/.agents/skills/<temp-skill> [--always | --discoverable]`). After Notion upload succeeds, `ntn-skills` automatically moves the temporary folder to OS Trash and seamlessly replaces it with an immutable managed symlink (`always`) or indexes it into `skill-catalog` (`discoverable`).

5. **Collecting Huge External Repos + Checking Governance Health**
   - Import 200-skill community repos safely as `manual` (zero context cost); import your own primary repo with `--discoverable`.
   - Run `ntn-skills status` anytime to see 30-day on-demand `Hot Loads` (promote frequent winners to `always`), active `Overlays`, and `Draft Buffer` candidates ready to graduate to Git.

<p align="center">
  <img src="./docs/assets/03-skill-side-peek.png" alt="ntn-skills Skill Side Peek drawer showing Upstream Files and SKILL.md overlay" width="100%" />
</p>
<p align="center">
  <sub><b>Skill Side Peek &amp; Zero-Fork Overlay</b> — Inspecting <code>k8s-incident-triage</code> with <code>Source Path</code>, <code>Requires</code>, <code>Revision</code>, the read-only <code>Upstream Files</code> child page at row 1, and an inline <code>SKILL.md</code> overlay.</sub>
</p>

### 2. The Agent Perspective (99% Consumer Mode vs. 1% Maintainer Mode)

| Mode | When Active | What the Agent Sees & Does |
| :--- | :--- | :--- |
| **Consumer Mode (99% of sessions)** | Normal coding, research, design, and ops tasks | **Zero Notion awareness, zero network calls**:<br>1. **`always` skills**: Linked directly at `~/.agents/skills/<name>` (or copied for `:copy` targets) for `0 ms` reads.<br>2. **`discoverable` skills**: Every host sees one auto-synthesized read-only skill **`skill-catalog`**. When a specialized task arises, the agent reads `skill-catalog/SKILL.md` -> `references/<scene>.md` -> directly `Read`s the pre-materialized local `store/.../SKILL.md` (two pure file reads, no plugins required).<br>3. **`manual` skills**: Hidden from default context and `skill-catalog`; woken on demand via `$skill` / `skill_find` / `skill_load` in Pi, MCP, or `ntn-skills load`.<br>4. **Read-only rule**: `store/` snapshots are `0444/0555` immutable; agents never edit them in place. |
| **Maintainer Mode (1% of sessions)** | Only when you ask to set up, import, create, patch, or diagnose skills | Reads the built-in **`ntn-skills`** guide shipped with the CLI (or runs `ntn-skills skill`), executes isolated `new / set / edit / diff --remote / push` workflows, and moves temporary workdirs to OS Trash on completion. |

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
(0444/0555 · always + discoverable prefetched)"]
  end

  subgraph Hosts["Host-Agnostic Zero-Latency Consumption"]
    EXP["~/.agents/skills/ or :copy target
(always skills + auto skill-catalog)"]
    ANY["Any Agent Host (Claude Code / Codex / Grok Bot / Cursor / Antigravity)
2-hop pure file Read"]
    PI["Pi Extension
($skill inline injection + skill_find / skill_load)"]
  end

  SRC --> SKL
  FIL --> SKL
  Control -- "12m delta sync
(launchd / systemd)" --> CAT
  CAT --> STO
  STO -- "Atomic Symlink / Copy" --> EXP
  EXP --> ANY
  CAT --> PI
  STO --> PI
```

---

## Minimal 3-Table Notion Schema

Created automatically by `ntn-skills init --root <blank-page-url>` (which also configures the default `Skills` view to filter `Status != retired` and adds a dedicated `Retired` archive view via the Notion Views API):

| Table | Purpose | Key Properties |
| :--- | :--- | :--- |
| **`Sources`** | Upstream & private Git skill repositories | `Name`, `Repo URL`, `Ref`, `Pinned Commit`, `Policy` (`track \| pinned \| manual`), `Enabled`, `Last Checked`, `Skills` |
| **`Skills`** | Master catalog, 3-tier routing, zero-fork customization & `SKILL.md` body | `Name` (lowercase `a-b-c` slug), `Description`, `Enabled`, `Visibility` (`always \| discoverable \| manual`), `Profiles`, `Scenes`, `Requires`, `Origin`, `Source Path`, `Custom Main`, `Custom Description`, `Local Patch`, `Status` (`active \| draft \| retired`), `Revision`, `Preview Hash`, `Supporting Files` |
| **`Files`** | Draft supporting files & upstream diff overlays | `Name`, `Skill`, `Path`, `Status` (`override \| delete`), `Executable`, `SHA256`, `External URL`, `Attachment` |

> **Subtree-Hash Pruning & Zero Redundancy**: Unmodified upstream skills store **0 rows** in `Files` (an auto-maintained read-only `Upstream Files` child page at row 1 of each Skill page shows the upstream file tree). When a multi-skill upstream repo gets a new commit, untouched sibling skills incur **0 Notion writes** and keep a stable `effectiveRev`.

<p align="center">
  <img src="./docs/assets/02-sources-and-files.png" alt="ntn-skills Sources and Files tables in Notion showing subtree-hash pruning" width="100%" />
</p>
<p align="center">
  <sub><b>Sources &amp; Files Tables</b> — <code>track</code> / <code>pinned</code> / <code>manual</code> Git repositories paired with a zero-redundancy <code>Files</code> table storing only draft assets and <code>override | delete</code> overlays (unmodified upstream skills take 0 rows).</sub>
</p>

### How Notion Fields & Local `config.json` Work Together

Notion owns **logical intent**, each machine's `~/.config/ntn-skills/config.json` owns **physical host mounts**, and **Notion database views are purely human dashboards**—`ntn-skills` queries the underlying Data Source directly, so filtering, sorting, grouping, or adding custom views in Notion never alters CLI sync or local exports:

1. **`Visibility` × `Profiles` × `Scenes` (Three Orthogonal Axes)**
   - **`Visibility` (Context budget & recommended watermarks)**:
     - `always` (**aim for ~15–30** foundational workflows & `router` skills): Linked directly into default host folders and visible in every session's prompt;
     - `discoverable` (**~50–250** regular domain skills): Pre-materialized locally under `by-name/` behind an $O(1)$ constant-size index (`skill-catalog` or `skill_find`), keeping prompt cost flat regardless of library size;
     - `manual` (**unbounded, 1,000+** community/long-tail imports): Metadata-indexed only, woken on explicit `$skill`, `skill_load`, `Requires`, or `ntn-skills load`.
   - **`Profiles` (Where a skill lands — machine, agent, or org boundary)**: Intersects `Skills.Profiles` (empty defaults to `["default"]`) with top-level `config.profiles` and per-target `exports[i].profiles`.
     - *Machine-bound skills*: Tag desktop-only tools (e.g. `ego-browser`) with `["pro"]` and include `"pro"` only in that machine's `config.json`—headless workers never see them.
     - *Agent-specific skills*: Export shared skills (`["default"]`) to `~/.agents/skills`, and target host-specific skills (`["claude"]`, `["cursor"]`) via per-directory `exports` rules (`profiles`, `skills`, or `exclude`).
     - *Workspace isolation*: Isolate work/internal skills under `["company"]` to keep your personal `default` plane clean.
     ```jsonc
     // Desktop workstation (~/.config/ntn-skills/config.json): mounts shared + desktop-only ("pro") skills
     { "profiles": ["default", "pro"], "exports": [{ "dir": "~/.agents/skills", "profiles": ["default", "pro"], "default_only": true, "mode": "symlink" }] }
     // Headless worker / server: same Notion library, automatically skips "pro" & "company" skills
     { "profiles": ["default"], "exports": [{ "dir": "~/.agents/skills", "profiles": ["default"], "default_only": true, "mode": "symlink" }] }
     ```
   - **`Scenes` (Catalog sharding, scoped projection & MCP sandboxing)**:
     - *Physical `skill-catalog` sharding*: Splits `discoverable` skills into per-scene files (`skill-catalog/references/<scene>.md`; untagged entries fall back to `references/general.md`) so second-hop reads stay compact.
     - *High-leverage curation*: Tag your **`discoverable`** skills into **5–8 coarse buckets** (`coding`, `ops`, `design`, `research`, `automation`) so `general.md` doesn't bloat—there is no need to tag hundreds of `manual` long-tail skills.
     - *Scoped exports & MCP hard boundaries*: Setting `scenes` on an export target (`export --to <dir> --scene mobile` or `exports[i].scenes`) promotes matching `always` **and** `discoverable` skills into that folder; passing `ntn-skills mcp --scenes ops,coding` enforces a server-side allowlist on both `skill_find` and `skill_load`.
2. **Zero-Fork Upstream Customization (3 Tiers)**
   - **Tier ① Lock routing boundaries (`Custom Description`)**: Upstream skills often ship overly broad *"MUST USE"* descriptions that collide on a shared plane. Setting `Custom Description = true` (or `ntn-skills set <name> --description "..."`) keeps your tailored routing description intact across `upstream apply` updates while continuing to track upstream `SKILL.md` body changes.
   - **Tier ② Declarative materialization hooks (`Local Patch`)**: Adapt upstream `SKILL.md` content during local materialization without setting `Custom Main = true` (included in `effectiveRev`):
     - `@replace "Cursor" => "your coding agent"`: Replaces prose terms while **automatically skipping fenced code blocks and inline backticks** so real CLI binary names stay intact (use `@replace-all` to include code spans);
     - `@prepend` / `@append`: Inject local credential/proxy rules at the top or workflow notes at the bottom (plain text without `@` directives defaults to `@prepend`).
     - **Built-in validation**: `ntn-skills set --patch` rejects malformed directives/quotes up front; if a manual Notion edit introduces a typo or an upstream update leaves a `@replace` rule with `0` matches, `sync` (safely skipping broken directive lines without polluting `SKILL.md`), `doctor` (`local_patches`), and `info` surface actionable warnings.
   - **Tier ③ File overlays & full body takeover (`Files` Overlay / `Custom Main`)**: Use `edit -> push` for supporting-file `override | delete` rows, reserving `Custom Main = true` only when replacing the entire `SKILL.md`.
3. **Tracking Desktop App-Bundled Local Skill Folders (`local_upstreams`)**
   - When a closed-source desktop app ships skills locally on disk (e.g. `/Applications/SomeApp.app/.../skills/<name>`) with no Git repo, import once with `ntn-skills new <dir> --no-adopt` and add `"local_upstreams": [{ "dir": "...", "to": "<name>" }]` to that machine's `~/.config/ntn-skills/config.json`.
   - `upstream check | apply` (and scheduled background runs) hash the local directory tree: **0 Notion body reads/writes** while the app is unchanged, and automatic `Custom Description`-safe + `Local Patch`-preserving sync whenever the app updates (manual `push <dir> --overwrite` likewise honors `Custom Description` unless `--force-description` is passed).
4. **Pausing vs. Soft Archiving (`Enabled` vs. `Status = retired`)**
   - Uncheck `Enabled` to pause temporarily; run `ntn-skills rm <name>` (`Enabled = false`, `Visibility = manual`, `Status = retired`) to soft-archive obsolete skills—withdrawing local links across all machines while keeping active views clean (`init` automatically filters the default view by `Status != retired` and creates a separate `Retired` view).
   - **Removing unwanted skills from an upstream Git source (keep the tombstone—do NOT delete the Notion row)**: When a tracked upstream repository includes skills you don't want, retire them via `ntn-skills rm <name>` while keeping `Origin` intact. That `retired` row acts as a permanent tombstone so `ntn-skills upstream apply` and `ntn-skills source sync` never re-download them on future commits (pass `--include-retired` to `source sync` or `ntn-skills set <name> --enable` if you ever want to restore one in place). Moving the Notion page to Trash erases its `Origin` tombstone and can cause future upstream force-pushes or `source sync` runs to re-import it.
   - **Optional one-click `Retire` / `Restore` buttons in Notion UI**: Because Notion's REST API treats `Button` properties as read-only, `init` cannot create them via API—but you can add a `Retire` button (`Enabled -> Unchecked`, `Visibility -> manual`, `Status -> retired`, shown in active views) and a companion `Restore` button (`Enabled -> Checked`, `Status -> active`, shown only in the `Retired` view) for safe one-click lifecycle toggles without touching Trash.

---

## CLI Reference

### Setup, Built-in Guide & Diagnostics
```bash
# Omit --root when re-initializing if default_library is already set in XDG config
ntn-skills init [--root <notion-page-url>] [--export ~/.agents/skills] [--export '${HOME}/agent-data/workflows:copy'] [--profile default] [--prefetch discoverable]
ntn-skills skill [--path] [--install [--dest ~/.agents/skills] [--force]] [--uninstall]
ntn-skills doctor [--json]
ntn-skills status [--days 30] [--json]
ntn-skills sync [--full] [--dry-run] [--coalesce] [--json]
ntn-skills find [query] [--scene <scene>] [--visibility always|discoverable|manual] [--json]
ntn-skills info <name> [--json]
ntn-skills load <name> [--refresh] [--path-only]
```

### Targeted & Declarative Exports
```bash
# Reconcile all configured exports (including config.json `include_exports`)
ntn-skills export [--dry-run] [--json]

# Project an exact allowlist (name or slug; includes manual skills, auto-closes Requires, omits skill-catalog by default)
ntn-skills export --to <dir> --skills skill-a,skill-b [--exclude noisy-dep] [--with-requires | --no-requires] [--no-router] [--mode symlink|copy] [--dry-run] [--json]

# Batch-project from a standalone JSON spec (`{ bundles?, exports }`, `ExportTarget[]`, or single `ExportTarget`)
# Relative target `dir` paths resolve against the spec file's directory; `copy` mode safely coexists with unmanaged folders
ntn-skills export --spec ./exports.spec.json [--dry-run] [--json]
```

In `~/.config/ntn-skills/config.json`, you can also declare reusable top-level `bundles` (`Record<string, string[]>`) and external manifest files via `include_exports` (`string[]`, supporting `~` and `${HOME}`). Each export target supports `skills`, `bundles`, `exclude`, and `include_requires` alongside `profiles`, `scenes`, `router`, and `mode`.

### Editing, Batch Metadata, Drafts & Overlay Tuning
```bash
# Safe isolated edit workflow (never mutates read-only store/)
WORKDIR=$(ntn-skills edit "<name>")
ntn-skills diff "$WORKDIR" --remote
ntn-skills push "$WORKDIR" [--dry-run]
ntn-skills push [<workdir...>] [--pending] [--exclude <name,...>] [--dry-run] [--force] [--json]
ntn-skills push <plain-dir> --overwrite [--to <skill-name>] [--force-description] [--dry-run] [--json]   # Direct overwrite (preserves source dir & locked Custom Description)
ntn-skills abort "$WORKDIR"

# Create/adopt single or batch Notion-native skills (--pending requires explicit visibility; --dry-run previews conflicts & sensitive files)
ntn-skills new [<dir...>] [--pending] [--exclude <name,...>] [--include-symlinks] [--name <name>] [--visibility always|discoverable|manual | --always | --discoverable | --manual] [--profiles default] [--scenes ops] [--adopt | --no-adopt] [--dry-run] [--json]
ntn-skills set [<name...>] [--source <source-name>] \
  [--visibility always|discoverable|manual | --always | --discoverable | --manual] \
  [--enable|--disable] [--add-profile <p>] [--rm-profile <p>] [--add-scene <s>] [--rm-scene <s>] [--require <dep>] \
  [--description <text> | --reset-description] [--patch <rules> | --clear-patch]

# Full-direction provenance transitions (Notion -> Repo A, Repo A roundtrip, Repo A -> Repo B, Repo -> Notion)
ntn-skills migrate <name...> --to-repo <local-git-repo> [--source <source-name>] [--subdir skills] [--from-repo <old-git-repo>] [--push] [--dry-run]
ntn-skills graduate <name...> --to-repo <local-git-repo> [--push] [--dry-run]   # Alias for migrate
ntn-skills pull <name> <git-repo-skill-dir> --clean [--bake-patch]
ntn-skills attach [<name...>] --source <source-name> [--path <repo-relative-dir>] [--all-matching] [--clear-patches]
ntn-skills detach <name...> [--no-bake-patch] [--rm-from-repo <local-git-repo> [--push]] [--dry-run]
ntn-skills reset-overlay <name> [<file-path>]
ntn-skills rm <name>   # Soft retire (never hard-deletes)
```

### Upstream Git Sources & Scheduling
```bash
# Onboard Git repos (community repos default to manual; pass --discoverable for personal primary repos)
ntn-skills source add <repo-url> [--name <name>] [--ref main] [--root skills] [--policy track|pinned|manual] [--discoverable] [--scenes ops,coding]
ntn-skills source list
ntn-skills source sync <name> [--update-pinned] [--include-retired]
ntn-skills upstream check [<source>]
ntn-skills upstream apply [<source>] [--dry-run] [--max-sources 10] [--timeout-sec 180]

# Native OS background timers (macOS launchd / Linux systemd) & CI/CD exports
ntn-skills schedule install [--sync-every 12m] [--full-at 04:12] [--upstream-every 6h]
ntn-skills schedule status
ntn-skills schedule uninstall
ntn-skills schedule export --target dagu|github-actions|crontab
```

---

## Built-in Read-Only MCP Server (`ntn-skills mcp`)

Any MCP-compatible agent host (such as Antigravity `agy`, Claude Code, Cursor, or Windsurf) can discover and load skills on demand over standard `stdio` JSON-RPC 2.0 without duplicating `skill-catalog` prompts:

```bash
ntn-skills mcp [--library <uuid>] [--scenes ops,coding] [--instructions "<text>"]
```

Exposes two read-only tools (`readOnlyHint: true`):
- **`skill_find`**: Empty call returns a compact per-scene discoverable count overview; keyword/scene queries return ranked, truncated matches.
- **`skill_load`**: Materializes and returns a matched skill (by canonical name or slug) along with its local directory and `Requires` paths.

Example `mcp_config.json` (with `eager: true` for hosts such as `agy` that support eager tool loading):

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

Use `"args": ["mcp", "--scenes", "ops,coding"]` to scope a host or profile to specific scenes.

---

## Pi Extension

Install with `--with-pi` (or link `packages/pi-extension` into `~/.pi/agent/extensions/ntn-skills`) to unlock:
- **Inline `$skill-name` triggers**: Type `$my-long-tail-skill` in any prompt — even if its `Visibility` is `discoverable` or `manual` — and Pi automatically materializes it into the immutable local store and injects its path into the turn;
- **`skill_find` & `skill_load` tools**: Search the local catalog by keyword, `scene`, or `visibility` (0 network requests), load long-tail skills on demand, and record `Hot Loads` usage counts.

---

## How It Compares

Different setups manage Agent Skills at different scales and along different layers of the stack. Rather than competing with local dotfiles or multi-agent control planes, `ntn-skills` focuses specifically on the **large-scale skill knowledge, upstream tracking, and tiered local distribution layer**.

Three common paradigms:

1. **Plain local / Git symlinks** (e.g. dotfiles, `skills.sh`, manual symlinks): Fastest to start, zero external dependencies, and full Git/editor transparency.
2. **Multi-agent control planes / gateways** (e.g. [Magpie](https://usemagpie.ai)): All-in-one control planes for model routing/fallbacks, local gateways and budgets, shared MCP servers (including an MCP router), global instructions, and local skill distribution/routing (`magpie-skills`) — offline-first, zero external SaaS required, out-of-the-box setup (with optional end-to-end encrypted WebDAV, S3, or GitHub sync).
3. **`ntn-skills`**: A Notion 3-table skill control plane (`Sources`, `Skills`, `Files`) paired with upstream Git tracking and non-destructive overlay hot-patching, 3-tier visibility (`always` / `discoverable` / `manual`) over zero-hash `by-name/` links, exact allowlist / `Requires` dependency-closed multi-target exports, and on-demand local materialization via the Pi extension or `ntn-skills mcp`.

| Dimension | Plain local / Git symlinks | Multi-agent control planes (e.g. [Magpie](https://usemagpie.ai)) | `ntn-skills` |
| :--- | :--- | :--- | :--- |
| **Source of truth & authoring UX** | Local folders and Git commits; full editor/PR control, manual cross-machine sync | Local library folder + config (`library.json`), desktop/TUI/web UI and CLI; optional encrypted WebDAV/S3/GitHub sync | Notion 3-table database + Git upstreams; visual web/mobile metadata & draft editing, pulled one-way into immutable local snapshots (`0444/0555`) |
| **Scale & multi-view governance** | Transparent for a flat list; lacks structured filtering, usage visibility, or lifecycle states at scale | Per-agent toggles, per-machine `off-here`, per-project assignment, and optional single-skill router (`routed` / `direct`); filesystem-centric rather than relational views | Built for 50–1,000+ skills; filter and group in Notion by `Scenes`, `Profiles`, `Visibility`, `Origin`, and `Status`, backed by local 30-day `Hot Loads`, `Overlays`, and `Draft Buffer` reports |
| **Upstream tracking & hot-patching** | Git submodules, forks, or re-running installers; customizing upstream skills usually requires maintaining forks | Built-in GitHub/git skill updates and optional `auto-update`; locally edited skills are preserved (skipped unless overwritten with `--replace-edits`) rather than overlay-merged | Multi-skill repo tracking (`track` / `pinned` / `manual`) with subtree-hash pruning; non-destructive Notion overlays (`Custom Main` + `Files` diffs) merged over upstream Git, one-command `reset-overlay`, and clean graduation back to Git |
| **Context budget & multi-target slicing** | Linked skills sit at the top level unless split manually; dependency closure and per-runtime slicing are DIY | Per-agent & per-project assignment (`link` / `copy`) plus `magpie-skills` router (`routed` / `direct`) to keep prompts compact | 3-tier visibility, zero-hash `by-name/` symlinks with compact `skill-catalog`, declarative multi-directory slicing (`--skills`, `bundles`, `--spec`, `symlink` / `copy`) with automatic `Requires` closure, plus `ntn-skills mcp` and Pi `$skill` on-demand loading |
| **External dependencies & best fit** | Filesystem + Git only; ideal for `< 20` stable skills or single-repo teams | Offline-first, zero SaaS dependency, out-of-the-box; ideal when you want one tool for models, routing, MCPs, global instructions, and a lightweight-to-moderate skill library | **Trade-off**: requires a Notion account/token and periodic sync; heavier than needed for `< 20` skills. Best for curating 50–1,000+ skills across multiple upstreams, machines, and hosts with zero consumer-time network calls |

### Honest Trade-Offs

- **Requires Notion & periodic sync**: `ntn-skills` relies on a Notion Integration token for its control plane, and web edits propagate on the next background sync (or manual `ntn-skills sync`) rather than instantaneously offline.
- **Heavier than needed below ~20 skills**: If you only maintain a small set of stable skills, plain local/Git symlinks or a control plane like Magpie is lighter and simpler to operate.
- **Single-responsibility by design**: `ntn-skills` intentionally leaves model routing, API gateways, shared global instructions, and general MCP proxying to dedicated control planes.

### Recommended Combination

`ntn-skills` and multi-agent control planes such as [Magpie](https://usemagpie.ai) complement each other cleanly at different layers:

- **Use Magpie for the runtime & gateway layer**: model subscriptions and API keys, routing groups and fallbacks, local gateway budgets, shared global instructions, and distributing MCP servers to every local agent.
- **Use `ntn-skills` for the large-scale skill knowledge layer**: visual Notion evolution across hundreds to thousands of skills, upstream Git tracking with reversible overlays, and tiered local materialization (`~/.agents/skills`, `:copy` sandboxes, and allowlist/`Requires` slices).
- **Wiring them together**: register `ntn-skills mcp` in Magpie with `--local` (kept to this machine so cross-machine sync never overwrites machine-local paths) and, if Magpie's MCP Router is enabled, mark it `direct` so each agent connects directly to the local stdio server — while `ntn-skills export` remains the single writer for skill directories:

```bash
# Distribute `ntn-skills mcp` locally via Magpie (never synced to other machines)
magpie library mcp add ntn-skills ntn-skills mcp agents=claude,codex --local

# If Magpie MCP Router is enabled, keep `ntn-skills` as a direct per-agent stdio entry
magpie library mcp router ntn-skills direct
```

---

## Security, Privacy & Data Boundaries

- **Zero Consumer-Time Network Access**: Everyday skill consumption reads immutable local files (`0444/0555`) under `$XDG_DATA_HOME/ntn-skills/store/` (default `~/.local/share/ntn-skills/store/`). Network requests to `api.notion.com` and your configured Git remotes happen only during explicit CLI invocations or scheduled sync jobs.
- **Local-Only Credentials, Fail-Closed Secret Scan & Telemetry**: `credentials.env` lives under `$XDG_CONFIG_HOME/ntn-skills/` (default `~/.config/ntn-skills/credentials.env`) with enforced `0600` permissions. Before uploading to Notion, `new` and `push` run a fail-closed scan blocking out-of-root symlinks and sensitive files (`.env`/`.env.*` except `.env.example`/`.sample`/`.template`/`.dist`, `*.pem`/`*.key`/`*.p12`/`*.pfx`/`id_rsa`/`id_ed25519`/`id_ecdsa`, `*credentials*.json`/`*secret*.json`/`token.json`/`secrets.yaml`/`.netrc`, and `.npmrc` containing `_authToken`) without ever printing file contents. Usage counters (`telemetry/usage.jsonl`) and bounded sync logs (`2 MiB` rotation) never leave your machine.
- **Foreign Directory Guard & Trash-Only Cleanup**: `export` never overwrites unmanaged files or symlinks inside host skill directories. Workdir and expired cache cleanups move files to the OS Trash rather than permanently unlinking them; retiring skills in Notion marks `Status = retired`.
- **Formal Verification**: Core concurrency locks, overlap-window delta sync, and atomic snapshot switching are verified with TLA+ specifications under [`verification/`](./verification).

---

## Scope & Non-Goals

- **Focused on Agent Skills**: `ntn-skills` governs Markdown/script-based Agent Skills (`SKILL.md` + supporting references/scripts). It is **not** an MCP server proxy, secret manager, or general machine provisioning tool.
- **One-Way Three-Channel Architecture by Design**: `ntn-skills sync` strictly pulls from Notion/Git to local snapshots (with `--dry-run` zero-write previews) and reports `Local Pending` items without silently pushing local scratch edits to Notion. Creating/adopting goes through `new` (including `--pending` & `--dry-run`), and updating existing skills goes through `edit -> diff --remote -> push` (including batch `push --pending`) or explicit single-directory `push <dir> --overwrite | --to <name>`.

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
bun run check   # Runs biome lint + tsc typecheck + 28 invariant & unit tests
```

- [Contributing Guide (`CONTRIBUTING.md`)](./CONTRIBUTING.md)
- [Security Policy (`SECURITY.md`)](./SECURITY.md)
- [Changelog (`CHANGELOG.md`)](./CHANGELOG.md)
- [MIT License (`LICENSE`)](./LICENSE)
