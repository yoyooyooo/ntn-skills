---
name: verify-ntn-skills-release-ops
description: Project-local verification skill for ntn-skills packaging, offline installer (scripts/install.sh), release tag/semver state machine (scripts/release.ts & publish.yml), and scheduler/Dagu operational templates. Use before publishing a release or editing scripts/*, .github/workflows/*, ops/dagu/*, or package.json files.
---

# Verify ntn-skills Release, Installer & Operational Surfaces

Verifies the delivery and host-installation artifacts that sit outside core business logic: the npm tarball (`bun run pack:verify`), standalone Node binary probes (`dist/bin.js`), the curl/bash installer (`scripts/install.sh`), the immutable-tag release state machine (`scripts/release.ts` + `packages/cli/src/release-policy.ts`), and the committed Dagu schedule template (`ops/dagu/ntn-skills-upstream-sync.yaml`).

## Launch

Build the CLI bundle and allocate an evidence folder outside the workspace:

```bash
bun run build
REL_EVIDENCE="$(mktemp -d "${TMPDIR:-/tmp}/ntn-release-evidence.XXXXXX")"
```

## Doctor

Verify monorepo version parity, governance rules, and shell syntax before running packaging or installer probes:

```bash
bun scripts/verify-governance.ts </dev/null | tee "$REL_EVIDENCE/00-governance.log"
```

## Drive

Run the concurrent pack + Node binary + offline `install.sh` bare-repo smoke suite, plus the release semver & scheduler SSoT suite:

```bash
bun run pack:verify </dev/null | tee "$REL_EVIDENCE/01-pack-verify.log"
bun test packages/cli/test/release-semver-state.test.ts packages/core/test/scheduler-and-release-sync.test.ts </dev/null | tee "$REL_EVIDENCE/02-release-ops-tests.log"
```

See [`features/README.md`](features/README.md) for individual verification journeys across the installer, npm tarball hygiene, and scheduler templates.

## Evidence

- `$REL_EVIDENCE/00-governance.log` — proves 3-way CLI/docs/feature-map parity, TLA+ sync digests, `AGENTS.md` rule ledger, and shell syntax;
- `$REL_EVIDENCE/01-pack-verify.log` — proves `.tgz` dependency hygiene (zero `workspace:*` / `catalog:` leaks, rewritten README image URLs), Node binary `--version`, exit-code `2`, `mcp` JSON-RPC handshake, and offline `install.sh` bare-repo installation + `.bun-lock.sha256` idempotency;
- `$REL_EVIDENCE/02-release-ops-tests.log` — proves semver monotonic tag floor and `ops/dagu` XDG template parity.

## Cleanup

`scripts/verify-pack.ts` removes its temporary pack and installer sandboxes in a `finally` block while leaving `$REL_EVIDENCE` intact. Verify `$REL_EVIDENCE` still contains all logs after driving:

```bash
ls -la "$REL_EVIDENCE"
```

## Helpers

- `scripts/verify-pack.ts` — concurrent tarball audit, 3 Node runtime smokes, and offline `scripts/install.sh` bare-repo install/upgrade probe.
- `scripts/verify-governance.ts` — zero-network static governance gate (`< 80ms`).
- `scripts/release.ts` (`--dry-run` / `--precheck`) — release plan inspector backed by `packages/cli/src/release-policy.ts`.
