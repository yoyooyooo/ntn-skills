#!/usr/bin/env -S bun
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildIsolatedTestProcessEnv,
  captureRealHostHomeDir,
  makeIsolatedExecTmpRoot,
  removeIsolatedExecTmpRoot,
  sweepDeadProcessTestDirs,
} from "./exec-tmp.ts";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const realHostHome = captureRealHostHomeDir();
process.env.NTN_SKILLS_REAL_HOME = realHostHome;
sweepDeadProcessTestDirs(repoRoot);

// LPT-balanced concurrent worker shards with isolated TMPDIR roots (avoids APFS shared-tmp VFS contention)
const SHARDS: ReadonlyArray<{ readonly name: string; readonly files: ReadonlyArray<string> }> = [
  {
    name: "provenance-and-clock",
    files: [
      "packages/core/test/architecture-invariants.test.ts",
      "packages/core/test/core-provenance-migrate.test.ts",
      "packages/core/test/test-clock-semantics.test.ts",
      "packages/cli/test/mcp-server.test.ts",
      "packages/cli/test/bundled-skill.test.ts",
      "packages/cli/test/release-semver-state.test.ts",
      "packages/cli/test/cli-e2e-feature-journeys.test.ts",
    ],
  },
  {
    name: "statechart-oracle-fuzz",
    files: [
      "packages/core/test/property-and-state-fuzz.test.ts",
      "packages/core/test/export-edge-and-bundled.test.ts",
      "packages/pi-extension/test/pi-extension.test.ts",
    ],
  },
  {
    name: "wire-upstream-and-schedule",
    files: [
      "packages/core/test/wire-notion-and-upstream.test.ts",
      "packages/core/test/upstream-git-waterfall.test.ts",
      "packages/core/test/schedule-and-upstream.test.ts",
      "packages/core/test/scheduler-and-release-sync.test.ts",
      "packages/core/test/round1-audit-regressions.test.ts",
      "packages/core/test/co-tenancy-radar-and-taming.test.ts",
    ],
  },
  {
    name: "core-and-cli",
    files: [
      "packages/cli/test/cli-batch-and-dry-run.test.ts",
      "packages/core/test/core-sync-and-store.test.ts",
      "packages/core/test/core-edit-and-batch.test.ts",
      "packages/core/test/core-export-and-env.test.ts",
      "packages/core/test/core-patch-and-views.test.ts",
    ],
  },
];

// Auto-assign any newly added packages/*/test/*.test.ts file deterministically across shards
const mutableShards = SHARDS.map((s) => ({ name: s.name, files: [...s.files] }));
const assigned = new Set(mutableShards.flatMap((s) => s.files));
let rr = 0;
for (const pkg of ["core", "cli", "pi-extension"]) {
  const dir = path.join(repoRoot, "packages", pkg, "test");
  for (const f of fs.readdirSync(dir).sort()) {
    if (!f.endsWith(".test.ts")) continue;
    const rel = `packages/${pkg}/test/${f}`;
    if (!assigned.has(rel)) {
      mutableShards[rr % mutableShards.length]!.files.push(rel);
      assigned.add(rel);
      rr++;
    }
  }
}

const runTmpRoot = makeIsolatedExecTmpRoot(repoRoot, "ntn-test-run-");
const cleanupRunTmp = () => {
  removeIsolatedExecTmpRoot(repoRoot, runTmpRoot);
  sweepDeadProcessTestDirs(repoRoot);
};
process.on("SIGINT", () => {
  cleanupRunTmp();
  process.exit(130);
});
process.on("SIGTERM", () => {
  cleanupRunTmp();
  process.exit(143);
});
process.on("SIGHUP", () => {
  cleanupRunTmp();
  process.exit(129);
});

const t0 = performance.now();
let results: Array<{
  name: string;
  code: number;
  durationMs: number;
  output: string;
}> = [];

try {
  results = await Promise.all(
    mutableShards.map(
      (shard) =>
        new Promise<{
          name: string;
          code: number;
          durationMs: number;
          output: string;
        }>((resolve) => {
          const shardTmp = path.join(runTmpRoot, shard.name);
          const isolated = buildIsolatedTestProcessEnv(process.env, shardTmp, realHostHome);
          const s0 = performance.now();
          const child = spawn(
            "bun",
            ["test", "--concurrent", "--max-concurrency=16", "--timeout", "20000", ...shard.files],
            {
              cwd: repoRoot,
              stdio: ["ignore", "pipe", "pipe"],
              env: {
                ...isolated.env,
                UV_THREADPOOL_SIZE: process.env.UV_THREADPOOL_SIZE ?? "8",
              },
            },
          );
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
} finally {
  cleanupRunTmp();
}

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
console.log(`[test-parallel] Completed ${mutableShards.length} shards in ${wallMs}ms wall-clock.`);
if (failed) process.exit(1);
