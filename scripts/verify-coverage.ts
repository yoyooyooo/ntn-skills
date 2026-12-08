#!/usr/bin/env -S bun
import { spawnSync } from "node:child_process";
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

// Hard line-coverage floors protecting core protocol, CLI entrypoint, parser & host adapters from regression
const REQUIRED_LINE_FLOORS: Record<string, number> = {
  "All files": 90.0,
  "packages/core/src/notion/notion-client.ts": 85.0,
  "packages/core/src/notion/markdown-blocks.ts": 88.0,
  "packages/core/src/domain/policy.ts": 87.0,
  "packages/core/src/edit/edit-engine.ts": 88.0,
  "packages/core/src/edit/provenance-migrate.ts": 80.0,
  "packages/core/src/edit/local-upstreams.ts": 90.0,
  "packages/core/src/edit/skill-dir-scan.ts": 90.0,
  "packages/core/src/sync/sync-engine.ts": 85.0,
  "packages/core/src/sync/workbench-audit.ts": 85.0,
  "packages/core/src/schedule/scheduler.ts": 85.0,
  "packages/core/src/upstream/upstream.ts": 85.0,
  "packages/cli/src/main.ts": 80.0,
  "packages/cli/src/bundled-skill.ts": 90.0,
  "packages/cli/src/mcp-server.ts": 85.0,
  "packages/cli/src/release-policy.ts": 95.0,
  "packages/pi-extension/src/index.ts": 82.0,
};

const covTmpRoot = makeIsolatedExecTmpRoot(repoRoot, "ntn-cov-run-");
const isolated = buildIsolatedTestProcessEnv(process.env, covTmpRoot, realHostHome);
const cleanupCovTmp = () => {
  removeIsolatedExecTmpRoot(repoRoot, covTmpRoot);
  sweepDeadProcessTestDirs(repoRoot);
};
process.on("SIGINT", () => {
  cleanupCovTmp();
  process.exit(130);
});
process.on("SIGTERM", () => {
  cleanupCovTmp();
  process.exit(143);
});

let r: ReturnType<typeof spawnSync>;
try {
  r = spawnSync(
    "bun",
    [
      "test",
      "--coverage",
      "--concurrent",
      "--max-concurrency=16",
      "--timeout",
      "25000",
      "packages/core/test",
      "packages/cli/test",
      "packages/pi-extension/test",
    ],
    {
      cwd: repoRoot,
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
      env: {
        ...isolated.env,
        NTN_FUZZ_TRACES: process.env.NTN_FUZZ_TRACES ?? "16",
        UV_THREADPOOL_SIZE: process.env.UV_THREADPOOL_SIZE ?? "16",
      },
    },
  );
} finally {
  cleanupCovTmp();
}

const combined = `${r.stdout}\n${r.stderr}`;
process.stdout.write(r.stdout);
process.stderr.write(r.stderr);

if (r.status !== 0) {
  process.exit(r.status ?? 1);
}

const actualByFile = new Map<string, number>();
for (const line of combined.split("\n")) {
  const m = line.match(/^\s*([^|]+?)\s*\|\s*([\d.]+)\s*\|\s*([\d.]+)\s*\|/);
  if (m) {
    actualByFile.set(m[1]!.trim(), Number(m[3]));
  }
}

const violations: string[] = [];
for (const [target, minPct] of Object.entries(REQUIRED_LINE_FLOORS)) {
  const actual = actualByFile.get(target);
  if (actual === undefined) {
    violations.push(`Missing coverage row for '${target}'`);
  } else if (actual < minPct) {
    violations.push(`${target}: line coverage ${actual.toFixed(2)}% < floor ${minPct.toFixed(2)}%`);
  }
}

if (violations.length > 0) {
  console.error(
    `\n[verify-coverage] Coverage floor check FAILED:\n  - ${violations.join("\n  - ")}`,
  );
  process.exit(1);
}
console.log(
  `[verify-coverage] OK: All ${Object.keys(REQUIRED_LINE_FLOORS).length} coverage floors satisfied (overall=${actualByFile.get("All files")?.toFixed(2)}%).`,
);
