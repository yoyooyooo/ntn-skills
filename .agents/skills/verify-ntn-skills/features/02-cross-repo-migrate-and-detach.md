# Feature 02 — Cross-Repo Migration (`Repo A -> Repo B`) & Detach Back to Notion (`Repo B -> Notion`)

Verifies causal anti-retire ordering when moving a skill from `Repo A` to `Repo B` (pushing `Repo B` and flipping Notion `Origin` **before** removing the directory from `Repo A` so `upstream apply` never retires the skill), and detaching a Git-backed skill cleanly back into pure Notion-native storage (`Origin = null`).

## Sub-features

- `ntn-skills migrate <name...> --to-repo <work-b> --source <src-b> --from-repo <work-a> --push`
- `ntn-skills attach <name...> --source <src-b> [--clear-patches] --rm-from-repo <work-a> [--push] [--dry-run]` (causal cross-repo rebind & old-repo cleanup when target skill already landed in `Repo B`, e.g. after merging a `--pr`)
- `ntn-skills upstream apply` immediately after cross-repo migration (verifying `0` false retirements)
- `ntn-skills detach <name...> --rm-from-repo <work-b> --push`

## How to get to it (user POV)

When a skill outgrows a monorepo (`my-skills`) into its own standalone repository—or needs to be pulled out of Git back into Notion for free-form restructuring—the user runs `migrate --from-repo ... --to-repo ... --push` or `detach --rm-from-repo ... --push`.

## Driving it with CLI & Git harness

```bash
source "$VERIFY_ROOT/env.sh"

# Prerequisite: 'verify-flow' is attached to 'repo-a' at skills/ops/verify-flow (from Feature 01)
ORIG_ID="$($NTN_BIN info verify-flow --json </dev/null | node -e 'console.log(JSON.parse(require("node:fs").readFileSync(0,"utf8")).skillId)')"

# 1. Cross-repo migrate: repo-a -> repo-b, cleaning work-a AFTER Notion Origin flips to repo-b
$NTN_BIN migrate verify-flow \
  --to-repo "$VERIFY_ROOT/work-b" \
  --source repo-b \
  --from-repo "$VERIFY_ROOT/work-a" \
  --push --json </dev/null > "$EVIDENCE_DIR/02-cross-migrate.json"

# 2. Run upstream apply across all tracked sources -> verify-flow MUST stay active!
$NTN_BIN upstream apply --json </dev/null > "$EVIDENCE_DIR/02-upstream-after-cross.json"

# 3. Detach from repo-b back to pure Notion-native + remove from work-b
$NTN_BIN set verify-flow --patch '@append
Detached note baked into Notion.' </dev/null
$NTN_BIN detach verify-flow --rm-from-repo "$VERIFY_ROOT/work-b" --push --json </dev/null > "$EVIDENCE_DIR/02-detach.json"

$NTN_BIN info verify-flow --json </dev/null > "$EVIDENCE_DIR/02-info-after-detach.json"
node -e '
  const fs = require("node:fs");
  const info = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  if (info.skillId !== process.argv[2]) throw new Error("Skill ID broke across Repo A -> Repo B -> Notion!");
  if (info.originSourceId !== null) throw new Error("Expected originSourceId === null after detach!");
  if (info.overlays.length !== 1) throw new Error("Expected supporting script persisted in Files table!");
  const mat = fs.readFileSync(process.argv[3], "utf8");
  if (!mat.includes("Detached note baked into Notion.")) throw new Error("Expected baked Local Patch after detach!");
' "$EVIDENCE_DIR/02-info-after-detach.json" "$ORIG_ID" "$VERIFY_ROOT/export-agents/verify-flow/SKILL.md"
```

## Gotchas

- Never manually delete a skill's folder in `Repo A` and run `upstream apply` before rebinding Notion `Origin` to `Repo B`: `upstream apply` treats deleted upstream folders on uncustomized skills as upstream retirement (`Status = retired`). Always use `migrate --to-repo ... --from-repo ... --push`.
- Local bare Git remotes created outside `scripts/sandbox/setup-sandbox.sh` need `uploadpack.allowReachableSHA1InWant=true` so shallow SHA-1 fetches succeed.
