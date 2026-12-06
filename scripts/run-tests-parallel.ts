#!/usr/bin/env -S bun
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// LPT-balanced worker shards: isolates heavy Git subprocess suite from fast concurrent in-memory/wire/fuzz suites
const SHARDS: ReadonlyArray<{ readonly name: string; readonly files: ReadonlyArray<string> }> = [
  {
    name: "provenance-git",
    files: ["packages/core/test/core-provenance-migrate.test.ts"],
  },
  {
    name: "wire-and-fuzz",
    files: [
      "packages/core/test/wire-notion-and-upstream.test.ts",
      "packages/core/test/property-and-state-fuzz.test.ts",
      "packages/core/test/schedule-and-upstream.test.ts",
    ],
  },
  {
    name: "core-and-hosts",
    files: [
      "packages/core/test/core-sync-and-store.test.ts",
      "packages/core/test/core-edit-and-batch.test.ts",
      "packages/core/test/core-export-and-env.test.ts",
      "packages/core/test/core-patch-and-views.test.ts",
      "packages/cli/test/mcp-server.test.ts",
      "packages/cli/test/cli-batch-and-dry-run.test.ts",
      "packages/cli/test/bundled-skill.test.ts",
      "packages/pi-extension/test/pi-extension.test.ts",
    ],
  },
];

// Ensure no test file in packages/*/test/*.test.ts was omitted from SHARDS
const assigned = new Set(SHARDS.flatMap((s) => s.files));
for (const pkg of ["core", "cli", "pi-extension"]) {
  const dir = path.join(repoRoot, "packages", pkg, "test");
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith(".test.ts")) continue;
    const rel = `packages/${pkg}/test/${f}`;
    if (!assigned.has(rel)) {
      throw new Error(`Unassigned test file '${rel}' — add it to scripts/run-tests-parallel.ts`);
    }
  }
}

const t0 = performance.now();
const results = await Promise.all(
  SHARDS.map(
    (shard) =>
      new Promise<{
        name: string;
        code: number;
        durationMs: number;
        output: string;
      }>((resolve) => {
        const s0 = performance.now();
        const child = spawn("bun", ["test", "--timeout", "20000", ...shard.files], {
          cwd: repoRoot,
          stdio: ["ignore", "pipe", "pipe"],
          env: { ...process.env, NTN_SKILLS_TEST_ONLY: "1" },
        });
        let out = "";
        child.stdout.on("data", (d) => {
          out += String(d);
        });
        child.stderr.on("data", (d) => {
          out += String(d);
        });
        child.on("close", (code) => {
          resolve({
            name: shard.name,
            code: code ?? 1,
            durationMs: Math.round(performance.now() - s0),
            output: out,
          });
        });
      }),
  ),
);

const wallMs = Math.round(performance.now() - t0);
let failed = false;
for (const r of results) {
  const status = r.code === 0 ? "PASS" : "FAIL";
  console.log(`=== [${status}] shard:${r.name} (${r.durationMs}ms) ===`);
  if (r.code !== 0) {
    failed = true;
    process.stderr.write(r.output);
  } else {
    const summaryLines = r.output
      .split("\n")
      .filter((l) => /^\s*\d+\s+(pass|fail)|^Ran\s+\d+\s+tests/.test(l));
    for (const sl of summaryLines) console.log(`  ${sl.trim()}`);
  }
}
console.log(`[test-parallel] Completed ${SHARDS.length} shards in ${wallMs}ms wall-clock.`);
if (failed) process.exit(1);
