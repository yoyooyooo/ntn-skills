# ntn-skills — Agent Setup Protocol

> **Audience**: Coding Agents (Claude Code, Cursor, Pi, Codex, Antigravity, Windsurf, or any custom CLI/IDE agent) executing setup on behalf of a user.
>
> **Goal**: Install `ntn-skills`, bootstrap (or bind) a 3-table Notion Skills Library, configure local zero-latency exports, enable background sync, and verify everything passes `ntn-skills doctor --json`.

---

## Non-Negotiable Safety Rules

1. **Never ask the user to paste secrets into chat.** Guide the user to write `NOTION_TOKEN` (and optional `GITHUB_TOKEN`) directly into `~/.config/ntn-skills/credentials.env` with `chmod 600`. Never print secret values in terminal output or replies.
2. **Never overwrite or delete existing non-managed skill directories.** Before choosing export directories, inspect `~/.agents/skills` and `~/.claude/skills`. If either already contains non-managed skills, ask the user whether to export to a separate directory first (via `--export <dir>`) or migrate existing skills later.
3. **Use `--json` when parsing command output.** Non-interactive CLI calls auto-detach `stdin` by default (pass `ntn-skills run --stdin` only when piping input into a skill script), and `--json` guarantees a single structured JSON payload on `stdout` across both successes and errors.
4. **Verify with `ntn-skills doctor --json`.** Do not declare setup complete until `"ok": true` is confirmed.

---

## Step 1 — Inspect Local Environment (Automatic, Read-Only)

Run a quick read-only probe to detect OS, `git`, `bun`, existing `ntn-skills`, existing skill folders, and whether Pi (`~/.pi/agent`) is present:

```bash
uname -s
command -v git bun ntn-skills || true
ls -la ~/.agents/skills ~/.claude/skills ~/.pi/agent 2>/dev/null || true
ls -la ~/.config/ntn-skills/credentials.env ~/.config/ntn-skills/config.json 2>/dev/null || true
```

---

## Step 2 — Install or Upgrade `ntn-skills` CLI

Run the idempotent installer (add `--with-pi` if the user uses Pi; add `--install-bun` if Bun is missing and the user agrees):

```bash
curl -fsSL https://raw.githubusercontent.com/yoyooyooo/ntn-skills/main/scripts/install.sh | bash
# For Pi users (enables $skill inline loading + skill_find / skill_load tools):
# curl -fsSL https://raw.githubusercontent.com/yoyooyooo/ntn-skills/main/scripts/install.sh | bash -s -- --with-pi
```

Ensure `~/.local/bin` is on `PATH` (or invoke `~/.local/bin/ntn-skills` explicitly) and confirm:

```bash
ntn-skills --version
ntn-skills skill --path   # Built-in management guide shipped with the binary
```

---

## Step 3 — Collect Minimal User Authorization (2 Prerequisites)

If `~/.config/ntn-skills/credentials.env` does not yet exist (and `NOTION_TOKEN` is not set in the environment), ask the user to complete these two quick steps in Notion and report back **only the Notion page URL** (plus their preferred export directory if Step 1 detected existing non-managed skills):

1. **Create a Notion Integration & save token locally** (do **not** paste token into chat):
   - Open `https://www.notion.so/profile/integrations` -> create an **Internal Integration** -> copy the token (`ntn_...`).
   - Run locally in their terminal:
     ```bash
     mkdir -p ~/.config/ntn-skills
     cat > ~/.config/ntn-skills/credentials.env <<'EOF'
     NOTION_TOKEN=ntn_your_token_here
     # Optional: avoids GitHub API rate limits & enables private GitHub skill repos
     # GITHUB_TOKEN=ghp_your_token_here
     EOF
     chmod 600 ~/.config/ntn-skills/credentials.env
     ```
2. **Choose & share a Notion Root Page**:
   - **First-time user**: Create a blank Notion page (e.g., `Agent Skills`), click `...` -> **Connections** -> add your Integration, and share the page URL with the Agent.
   - **Adding a 2nd machine**: Open your existing `ntn-skills` Library root page and share its URL with the Agent.

---

## Step 4 — Bootstrap Notion 3-Table Library & Global Config (Single Idempotent Command)

Once `credentials.env` is in place and the user provides `<NOTION_PAGE_URL>`, run `ntn-skills init`:

- **Default setup** (exports to `~/.agents/skills` with `prefetch: discoverable`):
  ```bash
  # New/small library (creates or binds 3 tables + runs initial sync):
  ntn-skills init --root "<NOTION_PAGE_URL>" --json

  # Existing large library (100+ skills or external Git sources):
  # Bind config immediately (<2s), then run initial cold-start sync with a generous timeout (>=600s or background job):
  # ntn-skills init --root "<NOTION_PAGE_URL>" --no-create --no-sync --json
  # ntn-skills sync --json
  ```
- **Custom or multi-surface export directories** (e.g., a custom agent runtime `${HOME}/.custom-agent/workflows` using sealed read-only `:copy` mode — or `:copy:writable` when the host writes runtime state inside skill directories — alongside `~/.agents/skills` using `symlink`, or `~/.claude/skills`):
  ```bash
  # Single custom directory (sealed read-only copy mode):
  ntn-skills init --root "<NOTION_PAGE_URL>" --export '${HOME}/.custom-agent/workflows' --mode copy --json
  # Dual surfaces (custom agent workflows as sealed copy + Claude/Cursor/Pi ~/.agents/skills as symlink):
  ntn-skills init --root "<NOTION_PAGE_URL>" --export ~/.agents/skills --export '${HOME}/.custom-agent/workflows:copy' --json
  ```
- **Machine profile filtering** (optional, e.g., `--profile default,work`):
  ```bash
  ntn-skills init --root "<NOTION_PAGE_URL>" --profile default,work --json
  ```

What `ntn-skills init` handles automatically and idempotently:
1. **Blank page**: Creates the 3-table schema (`Sources`, `Skills`, `Files`) with bidirectional relations (`Origin <-> Skills`, `Skill <-> Supporting Files`, `Requires`) and `Active` / `Retired` views. **Existing library**: Binds the 3 tables without modifying them.
2. Writes `~/.config/ntn-skills/config.json`.
3. Links the built-in `ntn-skills` management guide into primary export directories on blank libraries (yielding automatically whenever the Notion library itself governs an enabled `ntn-skills` skill), keeping a brand-new Notion library 100% clean with 0 external seed rows.
4. Runs the first `sync --full` and exports `always` skills as top-level symlinks plus an auto-generated `skill-catalog` index for `discoverable` skills.

---

## Step 5 — Enable Background Sync & Verify with `doctor`

Install the native OS background sync timer (`launchd` on macOS, `systemd` on Linux; runs fast overlap-window incremental sync every 12 minutes + daily full reconciliation):

```bash
ntn-skills schedule install --json
```

Run the end-to-end health check:

```bash
ntn-skills doctor --json
```

Confirm `"ok": true` and that `credentials`, `config`, `notion_connection`, `catalog_cache`, `export:*`, and `background_sync` are healthy.

---

## Step 6 — Optional Onboarding Offer (After `"ok": true`)

Report the setup summary clearly to the user (Library ID, 3 table status, export directory, exported skill count, background sync active). Then offer two optional next steps:

1. **Import an existing upstream or private Git skill repo**:
   ```bash
   # Community/reference repo (defaults to Visibility=manual; zero context cost):
   ntn-skills source add <git-repo-url> --name <source-name> [--root skills] --policy track
   # User's own primary skill repo (auto-indexed into skill-catalog via --discoverable):
   ntn-skills source add <git-repo-url> --name <source-name> [--root skills] --policy track --discoverable
   ```
2. **Import local standalone skills into the Notion Draft Buffer**:
   ```bash
   ntn-skills new <local-skill-dir> --visibility discoverable
   ```
