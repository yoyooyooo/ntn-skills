# Feature 02 — npm Tarball Protocol Hygiene & Immutable Release Tag State Machine

## Sub-features

- `bun pm pack` manifest audit (`workspace:*`, `catalog:`, `@ntn-skills/*` leak block, `./docs/assets/` URL rewrite check)
- Standalone Node `dist/bin.js` probes (`--version`, exit `2` `[ConfigError]`, stdio `mcp` JSON-RPC)
- `packages/cli/src/release-policy.ts` (`chooseVersion` monotonic floor over `v2.7.0+` tags while workspace `package.json` stays `0.3.0` on `main`)

## How to get to it (user POV)

Maintainers run `bun run release patch --precheck` to verify gates and tag an isolated release commit without polluting `main` with release-bump commits.

## Driving it with CLI & Test harness

```bash
bun run build && bun run pack:verify </dev/null
bun test packages/cli/test/release-semver-state.test.ts </dev/null
```

## Gotchas

- Never manually bump `version` in `package.json` on `main`: `.github/workflows/publish.yml` verifies that the tagged release commit modifies **only** the `version` fields of the 4 workspace `package.json` files relative to `origin/main`.
