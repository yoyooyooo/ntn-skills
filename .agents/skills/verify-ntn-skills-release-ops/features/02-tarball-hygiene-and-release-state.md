# Feature 02 — npm Tarball Protocol Hygiene & Immutable Release Tag State Machine

## Sub-features

- Atomic `bun run build` (`scripts/build-cli.ts`) generation of untracked/gitignored `packages/cli/assets/ntn-skills/SKILL.md` from sole repository SSoT `skills/ntn-skills/SKILL.md`
- `bun pm pack` manifest & asset audit (`workspace:*`, `catalog:`, `@ntn-skills/*` leak block, `./docs/assets/` URL rewrite check, byte-for-byte `assets/ntn-skills/SKILL.md` parity, and unpacked `node_modules/ntn-skills/dist/bin.js skill --path` runtime isolation)
- Standalone Node `dist/bin.js` probes (`--version`, exit `2` `[ConfigError]`, stdio `mcp` JSON-RPC)
- `packages/cli/src/release-policy.ts` (`chooseVersion` monotonic floor over `v2.7.0+` tags while workspace `package.json` stays `0.3.0` on `main`)

## How to get to it (user POV)

Maintainers run `bun run release patch --precheck` to verify gates and tag an isolated release commit without polluting `main` with release-bump commits or tracked build copies.

## Driving it with CLI & Test harness

```bash
bun run build </dev/null && bun run pack:verify </dev/null
bun test packages/cli/test/release-semver-state.test.ts </dev/null
```

## Gotchas

- Always run `bun run build` before `npm pack` / `bun pm pack` in a fresh checkout because `packages/cli/assets/` is a gitignored build artifact staged atomically from `skills/ntn-skills/SKILL.md`.
- Never manually bump `version` in `package.json` on `main`: `scripts/verify-governance.ts` locks mainline versions to `0.3.0` (unless `NTN_SKILLS_RELEASE_COMMIT=1`), and `.github/workflows/publish.yml` verifies that the tagged release commit modifies **only** the `version` fields of the 4 workspace `package.json` files relative to `origin/main`.
