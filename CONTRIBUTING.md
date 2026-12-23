# Contributing to ntn-skills

Thank you for your interest in contributing to `ntn-skills`.

## Prerequisites

- macOS or Linux
- `git`
- [Bun](https://bun.sh) `>= 1.2.0`

## Development Setup & Verification

```bash
git clone https://github.com/yoyooyooo/ntn-skills.git
cd ntn-skills
bun install

# Run all quality gates before opening a PR:
NTN_SKILLS_TEST_ONLY=1 bun run check   # Runs governance, biome lint, tsgo typecheck, build+pack smoke & parallel tests
bash verification/run-tlc.sh           # Runs 6 TLA+ formal safety models + 23 counterexample configs
```

`skills/ntn-skills/SKILL.md` is the sole repository SSoT for the bundled CLI guide; `bun run build` populates the gitignored `packages/cli/assets/ntn-skills/SKILL.md` artifact atomically before packaging (`scripts/verify-pack.ts` verifies byte-for-byte tarball parity).

If you change user-facing behavior, flags, or workflows, update both `README.md` and `README.zh-CN.md` (plus `INSTALL.md` if setup steps change) so English and Simplified Chinese documentation stay aligned.

## Engineering Rules

- **Linear History**: Use clean, focused commits suitable for rebase-merging onto `main`.
- **Never Mutate Production Notion Libraries in Tests**: Unit tests must use the deterministic fake backends in `packages/core/test/fakes.ts`. Live smoke tests must enable `NTN_SKILLS_TEST_ONLY=1` against a dedicated test page.
- **Two-Tier Deletion Safety**: Use `moveToSystemTrash` (never raw `fs.rm` / `unlink`) when retiring user-visible directories, edit workdirs, foreign items, or `--force` dirty/legacy `:copy` folders. Internal rebuildable caches (`store/`, `repos/`) and verified clean v2 `:copy` snapshots release physical disk blocks directly via `removeInternalCachePath` (enforced by the AST gate in `scripts/governance-rules.ts`).
