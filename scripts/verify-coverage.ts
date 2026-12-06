#!/usr/bin/env -S bun
import { spawnSync } from "node:child_process";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// Hard line-coverage floors protecting core protocol, CLI entrypoint, parser & host adapters from regression
const REQUIRED_LINE_FLOORS: Record<string, number> = {
  "All files": 84.0,
  "packages/core/src/notion/notion-client.ts": 85.0,
  "packages/core/src/notion/markdown-blocks.ts": 88.0,
  "packages/core/src/domain/policy.ts": 87.0,
  "packages/cli/src/main.ts": 80.0,
  "packages/cli/src/mcp-server.ts": 85.0,
  "packages/pi-extension/src/index.ts": 82.0,
};

const r = spawnSync(
  "bun",
  [
    "test",
    "--coverage",
    "--concurrent",
    "--max-concurrency=16",
    "--timeout",
    "20000",
    "packages/core/test",
    "packages/cli/test",
    "packages/pi-extension/test",
  ],
  {
    cwd: repoRoot,
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
    env: {
      ...process.env,
      NTN_SKILLS_TEST_ONLY: "1",
      NTN_FUZZ_TRACES: process.env.NTN_FUZZ_TRACES ?? "20",
      UV_THREADPOOL_SIZE: process.env.UV_THREADPOOL_SIZE ?? "16",
    },
  },
);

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
