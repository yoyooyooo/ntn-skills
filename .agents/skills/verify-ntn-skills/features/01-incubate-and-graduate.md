# Feature 01 — Incubate Drafts in Notion, Post-Materialize Adoption + Landing Receipt, and Graduate to Git

Covers creating Notion-native skills (`Origin = null`), post-commit & post-materialize crash-safe adoption of export-root directories with a 3-plane `Landing Receipt` (`export roots`, `skill-catalog`, `by-name`), iterating via `edit -> diff -> push`, and graduating into a Git repository (`migrate` / `graduate --push`) without losing `Skill ID` or `Requires`.

## Sub-features

- `ntn-skills init --root <page-id> [--export <dir[:copy]>]` (bootstrapped idempotently by `scripts/sandbox/setup-sandbox.sh`)
- `ntn-skills new <dir> [--always|--discoverable|--manual] [--adopt|--no-adopt]` (post-materialize Trash adoption, 3-plane `Landing Receipt` with zero `store/` physical leak, owned `authoring_portability` soft warnings, and sensitive-file blocking)
- `ntn-skills edit <name>` -> `diff <name> --remote` -> `push <name>`
- `ntn-skills migrate <name...> --to-repo <work-a> --source <src> [--push | --pr [--branch <branch>] [--base <base>]]` (`graduate` transition, `roundtrip` transition, and zero-pollution isolated worktree PR mode)
- `ntn-skills attach --source <src> --all-matching`

## How to get to it (user POV)

A user incubates a skill directly inside `~/.agents/skills/<slug>` (or an external directory), runs `ntn-skills new` to commit and adopt it cleanly with an explicit `Landing Receipt`, then runs `ntn-skills graduate <name> --to-repo ~/.../my-skills --push` to solidify it into Git while keeping all Notion metadata and consumer symlinks unbroken.

## Driving it with CLI & Git harness

```bash
source "$VERIFY_ROOT/env.sh"

# 1. Incubate a discoverable skill directly inside export-agents to verify post-materialize adoption & 3-plane Landing Receipt
mkdir -p "$VERIFY_ROOT/export-agents/verify-dep"
cat > "$VERIFY_ROOT/export-agents/verify-dep/SKILL.md" <<'SKILL_EOF'
---
name: "verify-dep"
description: "Dependency skill for verification"
---
# Verify Dep
SKILL_EOF

$NTN_BIN new "$VERIFY_ROOT/export-agents/verify-dep" --discoverable --scenes automation > "$EVIDENCE_DIR/01-new-dep-receipt.txt"
grep -q "Landing Receipt:" "$EVIDENCE_DIR/01-new-dep-receipt.txt"
grep -q "skill-catalog: indexed" "$EVIDENCE_DIR/01-new-dep-receipt.txt"
! grep -q "$VERIFY_ROOT/home/store" "$EVIDENCE_DIR/01-new-dep-receipt.txt"
test ! -e "$VERIFY_ROOT/export-agents/verify-dep"
test -L "$VERIFY_ROOT/home/by-name/verify-dep"

# 2. Create primary multi-file draft (1 script + 1 reference doc)
mkdir -p "$VERIFY_ROOT/src-main/scripts" "$VERIFY_ROOT/src-main/references"
cat > "$VERIFY_ROOT/src-main/SKILL.md" <<'SKILL_EOF'
---
name: "verify-flow"
description: "Draft skill description"
---
# Verify Flow
Run `ntn-skills run verify-flow` inside OldEditor.
SKILL_EOF
cat > "$VERIFY_ROOT/src-main/references/guide.md" <<'SKILL_EOF'
# Guide
Reference details for verify-flow.
SKILL_EOF
printf '#!/usr/bin/env bash\necho "ok:$SKILL_DIR"\n' > "$VERIFY_ROOT/src-main/scripts/check.sh"
chmod +x "$VERIFY_ROOT/src-main/scripts/check.sh"

$NTN_BIN new "$VERIFY_ROOT/src-main" --always --scenes automation --no-adopt --json > "$EVIDENCE_DIR/01-new-main.json"
ORIG_ID="$(node -e 'console.log(JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")).skillId)' "$EVIDENCE_DIR/01-new-main.json")"

# 3. Add Requires + Local Patch, then graduate into work-a (auto-creates Source 'repo-a')
$NTN_BIN set verify-flow --require verify-dep --patch '@replace "OldEditor" => "CodingAgent"'
$NTN_BIN graduate verify-flow --to-repo "$VERIFY_ROOT/work-a" --source repo-a --subdir skills/ops --push --json > "$EVIDENCE_DIR/01-graduate.json"

# 4. Assert Skill ID unchanged, overlays archived to 0, Local Patch baked & cleared, Requires intact
$NTN_BIN info verify-flow --json > "$EVIDENCE_DIR/01-info-after-grad.json"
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

- `new` inside a configured export root (`$VERIFY_ROOT/export-agents/<name>`) commits to Notion and verifies `store/` + `by-name/` materialization on disk **before** moving the local folder to OS Trash (for `discoverable` skills, the top-level export folder is removed and indexed in `skill-catalog`; for `always` skills, it is replaced in-place with a managed symlink or sealed `:copy`).
- Notion truncates `last_edited_time` to the minute; `ntn-skills` uses `readYourWrites` + 2-minute overlap windows so immediate readback after `graduate` converges without waiting 60 seconds.
