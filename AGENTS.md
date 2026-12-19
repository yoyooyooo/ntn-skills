# ntn-skills — Engineering Contracts

Notion 3-table (`Sources` / `Skills` / `Files`) skill control-plane synchronizer, CLI, stdio MCP server, and Pi extension (Agent Skill distribution/sync only; no host provisioning or fleet orchestration).

## Hard Invariants

1. **Zero Consumer RPC & Sealed Projections**: Consumers read immutable `0444/0555` snapshots via logical symlinks (`exports` -> `by-name` -> `by-source`, zero `store/` leaks) or `.ntn-managed-copy.json` v2 sealed `:copy` dirs (`:copy:writable` opt-in; modified copies fail with `dirty_managed_copy`; gate: `ExportCoexistenceAndCopyGuard.tla`).
2. **Test / Production Fuse**: Tests/sandboxes enforce `NTN_SKILLS_TEST_ONLY=1` on `fakes.ts`, `WireNotionTransportTwin`, or isolated `NTN_SKILLS_TEST_LIBRARY_ID` — never mutating production Notion (gate: `verify-governance`).
3. **Target Disambiguation & Profile Isolation**: `<source>/<skill>` parsing and `ConflictError(duplicate_name)` live only in `packages/core/src/domain/policy.ts`. `load`/`info` prefer active profiles (`--all-profiles` checks all); cross-profile loads never overwrite `export_dirs` or `by-name/`.
4. **Non-Atomic Remote & Formal Sync**: Preserve ordered `Files -> SKILL.md -> Skills` recovery, post-materialize `new` adoption, and overlap delta sync. After editing `verification/manifest.json` targets, run `bash verification/run-tlc.sh` then `bun scripts/verify-governance.ts --update-formal-sync`.
5. **Runtime & Packaging**: Verify `.ntn-manifest.json` before `rename` + `0444/0555` seal; trash user paths via `moveToSystemTrash`; use Effect `Clock` over `setTimeout`; keep `core.public.ts` as sole barrel and `skills/ntn-skills/SKILL.md` as sole guide SSoT; gate Pi TUI on `ctx.mode === "tui"`; avoid `argv[1]` `realpath`.

## Quality Gate

Non-TTY CLI calls auto-detach stdin (`run --stdin` opts in; playbooks: `.agents/skills/verify-ntn-skills*`):

```bash
bun run check
bun run test:coverage
bash verification/run-tlc.sh
```
