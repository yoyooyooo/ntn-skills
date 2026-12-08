# Feature 05 — Agent Host Consumption, Stdio MCP & Formal TLA+ / Fault-Injection Gates

Covers read-only agent consumption surfaces (`ntn-skills mcp` JSON-RPC stdio server, `skill-catalog` 2-hop pure file reads, Pi `$skill` / `skill_find` / `skill_load`), plus the deterministic quality & TLA+ formal model-checking suite.

## Sub-features

- `ntn-skills find [<query>] [--source <source>] [--profile <p> | --all-profiles]`, `ntn-skills info <name-or-source/name> [--path]`, `ntn-skills load <name-or-source/name> [--path-only]` & `ntn-skills pack <name-or-source/name> [-o <archive>]` (including cross-profile exact-name/slug fallback into read-only `store/` & `by-name/` without polluting host `exports`)
- `ntn-skills mcp` (`initialize`, `tools/list`, `skill_find`, `skill_load`)
- Auto-synthesized `skill-catalog/SKILL.md` + `references/<scene>.md` & `references/sources/<source>.md` pointing to `by-name/<slug>/SKILL.md` & `by-source/<source>/<slug>/SKILL.md`
- `NTN_SKILLS_TEST_ONLY=1 bun run check` (`governance:verify` + `lint` + `typecheck` + `build+pack:verify` + `test`)
- `verification/run-tlc.sh` (6 TLA+ models + 21 single-fault counterexamples: `SyncOverlapWindow.tla`, `ImmutableStorePublish.tla`, `PiPrefetchInFlight.tla`, `ProvenanceCausalMigrate.tla`, `PushOrderedCrashRecovery.tla`, `ExportCoexistenceAndCopyGuard.tla`)

## How to get to it (user POV)

Everyday coding agents consume skills locally with 0 ms latency and zero Notion awareness, while maintainers run deterministic fault-injection tests and TLA+ statechart checks before releasing.

## Driving it with CLI & Git harness

```bash
source "$VERIFY_ROOT/env.sh"

# 1. Local find + load + Stdio MCP handshake over compiled dist/bin.js
$NTN_BIN find "verify" --json </dev/null > "$EVIDENCE_DIR/05-find.json"
$NTN_BIN load verify-flow --path-only </dev/null > "$EVIDENCE_DIR/05-load.txt"
$NTN_BIN info verify-flow --path </dev/null > "$EVIDENCE_DIR/05-info-path.txt"
$NTN_BIN pack verify-flow -o "$EVIDENCE_DIR/verify-flow.zip" </dev/null
printf '%s\n%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"verify","version":"1.0"}}}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"skill_find","arguments":{"query":"verify"}}}' \
  | $NTN_BIN mcp > "$EVIDENCE_DIR/05-mcp.jsonl"
grep -q 'verify-dep' "$EVIDENCE_DIR/05-mcp.jsonl"

# 2. Deterministic quality gate (from repo root)
(cd "$REPO_ROOT" && NTN_SKILLS_TEST_ONLY=1 bun run check </dev/null)

# 3. Formal TLA+ model checking (when TLA2TOOLS_JAR is present)
if [[ -n "${TLA2TOOLS_JAR:-}" && -f "${TLA2TOOLS_JAR}" ]]; then
  (cd "$REPO_ROOT" && bash verification/run-tlc.sh </dev/null)
fi
```

## Gotchas

- Notion REST API has no cross-page transaction or server-side CAS; never collapse non-atomic remote calls into fake single TLA+ transitions. Remote crash-recovery invariants are proven via deterministic fault-injection tests (`FakeNotionBackend.failAfterWriteOnce` and partial preview-hash self-healing).
- Pi extension TUI widgets must remain gated strictly on `ctx.mode === "tui"` (headless RPC hosts set `ctx.hasUI === true`).
