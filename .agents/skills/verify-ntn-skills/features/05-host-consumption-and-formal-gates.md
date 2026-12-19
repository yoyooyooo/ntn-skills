# Feature 05 — Zero-Ceremony Agent Host Consumption, Stdio MCP, Pi Unified Addressing & Formal TLA+ Gates

Covers read-only agent consumption surfaces (`find` inventory badges, self-describing `SkillPacket` on `load [<files...>]`, logical `path`, deterministic single-entrypoint `run [<script>]`, `ntn-skills mcp` JSON-RPC stdio server, `skill-catalog` 2-hop reads, Pi unified local+Notion `$skill[/subpath]` + `tool_call` read-only write-guard, and hidden legacy `--path-only`/`info --path` compatibility), plus the TLA+ formal model-checking suite.

## Sub-features

- `ntn-skills find [<query>]` (`[N files, M scripts]` badges), `ntn-skills load <name> [<file...>]` (`Files:` + `Entrypoints:`, verbatim `SKILL.md`, zero `store/` physical path leaks, zero lecture noise)
- `ntn-skills path <name> [<subpath>]` & `ntn-skills run <name> [<script>] [-- <args...>]` (deterministic single-entrypoint inference across `package.json#bin` -> unique script -> `scripts/<slug>.*` same-name tie-breaker -> `src/cli.*` / `scripts/{main,run,cli}.*`, test/demo/bundle filtering, extensionless shebang discovery, adaptive runtime cascade `bun -> node (>=22.6)` / `node -> bun` / `python3 -> python` / `sh -> bash` / `pwsh -> powershell`, `SKILL_DIR`/`NTN_SKILL_DIR` `realpath` + GC lease, `PYTHONDONTWRITEBYTECODE=1`)
- Hidden backward-compatible CLI aliases (`load --path-only`, `info --path`, `info --file`) returning single-line logical `displayDir`
- `ntn-skills mcp` (`initialize`, `tools/list`, `skill_find`, `skill_load` with `files`)
- Pi extension (`packages/pi-extension`: unified unmanaged local + Notion `$skill`/`skill_load`/`skill_find`, `$skill/subpath` 4-tuple active-context dedup, `read` path normalization, and `tool_call` `realpath` read-only write-guard)
- `verification/run-tlc.sh` (6 TLA+ models + 22 single-fault counterexamples)

## How to get to it (user POV)

Coding agents discover, read, and execute skills locally with zero `store/` hash leakage, zero stdin-redirect ceremony, and automatic entrypoint inference, while maintainers run deterministic fault-injection tests and TLA+ model checking before releasing.

## Driving it with CLI & Git harness

```bash
source "$VERIFY_ROOT/env.sh"

# 1. Local find inventory badge + self-describing load (with supporting file) + logical path + omitted-<script> run
$NTN_BIN find "verify" > "$EVIDENCE_DIR/05-find.txt"
grep -q "\[2 files, 1 script\]" "$EVIDENCE_DIR/05-find.txt"
$NTN_BIN find "verify" --json > "$EVIDENCE_DIR/05-find.json"

$NTN_BIN load verify-flow references/guide.md > "$EVIDENCE_DIR/05-load-packet.txt"
grep -q "Files:" "$EVIDENCE_DIR/05-load-packet.txt"
grep -q "Entrypoints:" "$EVIDENCE_DIR/05-load-packet.txt"
grep -q "Reference details for verify-flow." "$EVIDENCE_DIR/05-load-packet.txt"
! grep -q "Read-only snapshot" "$EVIDENCE_DIR/05-load-packet.txt"
! grep -q "$VERIFY_ROOT/home/store" "$EVIDENCE_DIR/05-load-packet.txt"

$NTN_BIN path verify-flow > "$EVIDENCE_DIR/05-path-root.txt"
$NTN_BIN path verify-flow scripts/check.sh > "$EVIDENCE_DIR/05-path-script.txt"
! grep -q "$VERIFY_ROOT/home/store" "$EVIDENCE_DIR/05-path-root.txt"

$NTN_BIN run verify-flow > "$EVIDENCE_DIR/05-run-inferred.txt"
grep -q "^ok:" "$EVIDENCE_DIR/05-run-inferred.txt"

# 2. Hidden legacy compatibility (--path-only & info --path) returns logical displayDir without store/ leak
$NTN_BIN load verify-flow --path-only > "$EVIDENCE_DIR/05-load-legacy.txt"
$NTN_BIN info verify-flow --path > "$EVIDENCE_DIR/05-info-legacy.txt"
! grep -q "$VERIFY_ROOT/home/store" "$EVIDENCE_DIR/05-load-legacy.txt"
! grep -q "$VERIFY_ROOT/home/store" "$EVIDENCE_DIR/05-info-legacy.txt"
$NTN_BIN pack verify-flow -o "$EVIDENCE_DIR/verify-flow.zip"

# 3. Stdio MCP handshake + skill_find + skill_load(files) over compiled dist/bin.js
printf '%s\n%s\n%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"verify","version":"1.0"}}}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"skill_find","arguments":{"query":"verify"}}}' \
  '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"skill_load","arguments":{"name":"verify-flow","files":["references/guide.md"]}}}' \
  | $NTN_BIN mcp > "$EVIDENCE_DIR/05-mcp.jsonl"
grep -q 'verify-dep' "$EVIDENCE_DIR/05-mcp.jsonl"
grep -q 'Reference details for verify-flow.' "$EVIDENCE_DIR/05-mcp.jsonl"

# 4. Pi extension unified local+Notion addressing, $skill/subpath dedup & read-only guard + TLA+ gates
(cd "$REPO_ROOT" && NTN_SKILLS_TEST_ONLY=1 bun test packages/pi-extension/test/pi-extension.test.ts)
(cd "$REPO_ROOT" && bash verification/run-tlc.sh)
```

## Gotchas

- `displayDir` exposes logical symlink paths (`exports -> by-name -> by-source`) so agents never copy 135-char `store/<lib8>/<uuid>/<sha64>` paths into prose, while `run` resolves `realpath` at spawn time and holds an `active-runs` GC lease so concurrent `sync` symlink flips never tear multi-file reads.
- Pi extension TUI widgets must remain gated strictly on `ctx.mode === "tui"` (headless RPC hosts set `ctx.hasUI === true`).
