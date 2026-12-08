# Feature 01 — Incubate Drafts in Notion, Graduate to Git, and Solidify Overlays

Covers creating a Notion-native draft (`Origin = null`), iterating via `edit -> diff -> push`, graduating into a Git repository (`migrate` / `graduate --push`) without losing `Skill ID` or `Requires`, roundtripping Notion overlays/patches back into Git with zero leftover `Files` rows, and claiming manually pushed drafts via `attach --all-matching`.

## Sub-features

- `ntn-skills init --root <page-id> [--export <dir[:copy]>]` (bootstrapped idempotently by `scripts/sandbox/setup-sandbox.sh`)
- `ntn-skills new <dir> [--always|--discoverable] [--no-adopt]` (including supporting scripts & sensitive-file blocking)
- `ntn-skills edit <name>` -> `diff --remote` -> `push`
- `ntn-skills migrate <name...> --to-repo <work-a> --source <src> [--push | --pr [--branch <branch>] [--base <base>]]` (`graduate` transition, `roundtrip` transition, and zero-pollution isolated worktree PR mode for protected branches & self-hosted Forgejo / Gitea / GHE repos)
- `ntn-skills attach --source <src> --all-matching` (claiming orphan Notion drafts after manual `git push`)

## How to get to it (user POV)

A user authors a rough skill locally or in Notion, iterates across sessions, then runs `ntn-skills graduate <name> --to-repo ~/.../my-skills --push` to solidify it into Git while keeping all Notion metadata (`Visibility`, `Profiles`, `Scenes`, `Requires`) and consumer symlinks unbroken.

## Driving it with CLI & Git harness

```bash
source "$VERIFY_ROOT/env.sh"

# 1. Create a dependency draft + primary draft with executable script
mkdir -p "$VERIFY_ROOT/src-dep" "$VERIFY_ROOT/src-main/scripts"
cat > "$VERIFY_ROOT/src-dep/SKILL.md" <<'EOF'
---
name: "verify-dep"
description: "Dependency skill for verification"
---
# Verify Dep
EOF
cat > "$VERIFY_ROOT/src-main/SKILL.md" <<'EOF'
---
name: "verify-flow"
description: "Draft skill description"
---
# Verify Flow
Run `scripts/check.sh` inside OldEditor.
EOF
printf '#!/usr/bin/env bash\necho ok\n' > "$VERIFY_ROOT/src-main/scripts/check.sh"
chmod +x "$VERIFY_ROOT/src-main/scripts/check.sh"

$NTN_BIN new "$VERIFY_ROOT/src-dep" --discoverable --no-adopt --json </dev/null > "$EVIDENCE_DIR/01-new-dep.json"
$NTN_BIN new "$VERIFY_ROOT/src-main" --always --scenes automation --no-adopt --json </dev/null > "$EVIDENCE_DIR/01-new-main.json"
ORIG_ID="$(node -e 'console.log(JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")).skillId)' "$EVIDENCE_DIR/01-new-main.json")"

# 2. Add Requires + Local Patch, then graduate into work-a (auto-creates Source 'repo-a')
$NTN_BIN set verify-flow --require verify-dep --patch '@replace "OldEditor" => "CodingAgent"' </dev/null
$NTN_BIN graduate verify-flow --to-repo "$VERIFY_ROOT/work-a" --source repo-a --subdir skills/ops --push --json </dev/null > "$EVIDENCE_DIR/01-graduate.json"

# 3. Assert Skill ID unchanged, overlays archived to 0, Local Patch baked & cleared, Requires intact
$NTN_BIN info verify-flow --json </dev/null > "$EVIDENCE_DIR/01-info-after-grad.json"
node -e '
  const fs = require("node:fs");
  const info = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  if (info.skillId !== process.argv[2]) throw new Error("Skill ID changed!");
  if (info.overlays.length !== 0) throw new Error("Expected 0 overlays after graduate!");
  if ((info.localPatch || "") !== "") throw new Error("Expected localPatch cleared after graduate!");
  if (info.requiresIds.length !== 1) throw new Error("Requires edge lost!");
  const md = fs.readFileSync(process.argv[3], "utf8");
  if (!md.includes("inside CodingAgent.")) throw new Error("Local Patch was not baked into Git SKILL.md!");
' "$EVIDENCE_DIR/01-info-after-grad.json" "$ORIG_ID" "$VERIFY_ROOT/work-a/skills/ops/verify-flow/SKILL.md"
```

## Gotchas

- `new` inside a configured export root (`$VERIFY_ROOT/export-agents/<name>`) adopts and moves the folder to OS Trash by default; pass `--no-adopt` when importing from external directories outside export roots if the source folder must remain on disk.
- Notion truncates `last_edited_time` to the minute; `ntn-skills` uses `readYourWrites` + 2-minute overlap windows so immediate readback after `graduate` converges without waiting 60 seconds.
