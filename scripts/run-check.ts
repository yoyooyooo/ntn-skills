#!/usr/bin/env -S bun
import { spawn } from "node:child_process";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

interface StepResult {
  readonly name: string;
  readonly code: number;
  readonly durationMs: number;
  readonly output: string;
}

function runStep(name: string, cmd: string, args: ReadonlyArray<string>): Promise<StepResult> {
  const t0 = performance.now();
  return new Promise((resolve) => {
    const child = spawn(cmd, [...args], {
      cwd: repoRoot,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        NTN_SKILLS_TEST_ONLY: "1",
      },
    });
    let output = "";
    child.stdout?.on("data", (d) => {
      output += String(d);
    });
    child.stderr?.on("data", (d) => {
      output += String(d);
    });
    child.on("close", (code) => {
      resolve({
        name,
        code: code ?? 1,
        durationMs: Math.round(performance.now() - t0),
        output: output.trim(),
      });
    });
  });
}

const t0 = performance.now();
const [govRes, lintRes, typecheckRes, buildAndPackRes, testRes] = await Promise.all([
  runStep("governance:verify", "bun", ["scripts/verify-governance.ts"]),
  runStep("lint", "bunx", ["biome", "check", "."]),
  runStep("typecheck", "bunx", ["tsgo", "--noEmit", "-p", "tsconfig.typecheck.json"]),
  (async (): Promise<StepResult> => {
    const s0 = performance.now();
    const b = await runStep("build", "bun", ["scripts/build-cli.ts"]);
    if (b.code !== 0) return b;
    const p = await runStep("pack:verify", "bun", ["scripts/verify-pack.ts"]);
    return {
      name: "build+pack:verify",
      code: p.code,
      durationMs: Math.round(performance.now() - s0),
      output: [b.output, p.output].filter(Boolean).join("\n"),
    };
  })(),
  runStep("test", "bun", ["scripts/run-tests-parallel.ts"]),
]);

const allSteps = [govRes, lintRes, typecheckRes, buildAndPackRes, testRes];
const wallMs = Math.round(performance.now() - t0);
let failed = false;
for (const s of allSteps) {
  const tag = s.code === 0 ? "PASS" : "FAIL";
  console.log(`[check:${tag}] ${s.name.padEnd(18)} ${String(s.durationMs).padStart(5)}ms`);
  if (s.code !== 0) {
    failed = true;
    if (s.output) {
      process.stderr.write(`\n--- ${s.name} output ---\n${s.output}\n`);
    }
  }
}
console.log(`[check] Completed all 5 gates in ${wallMs}ms wall-clock.`);
if (failed) process.exit(1);
