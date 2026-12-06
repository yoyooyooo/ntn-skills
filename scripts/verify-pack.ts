#!/usr/bin/env -S bun
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cliDir = path.join(repoRoot, "packages", "cli");
const tmpPackDir = fs.mkdtempSync(path.join(os.tmpdir(), "ntn-verify-pack-"));

function runOrThrow(cmd: string, args: string[], cwd = repoRoot): string {
  const r = spawnSync(cmd, args, {
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
  });
  if (r.status !== 0) {
    throw new Error(`${cmd} ${args.join(" ")} failed (${r.status}):\n${r.stderr || r.stdout}`);
  }
  return r.stdout.trim();
}

try {
  // 1. Validate .github/release.config.json & version parity across all configured versionFiles offline
  const relCfg = JSON.parse(
    fs.readFileSync(path.join(repoRoot, ".github", "release.config.json"), "utf8"),
  ) as { versionFiles: string[] };
  const versions = new Set<string>();
  for (const vf of relCfg.versionFiles) {
    const pkgJson = JSON.parse(fs.readFileSync(path.join(repoRoot, vf), "utf8"));
    if (typeof pkgJson.version !== "string" || !pkgJson.version.trim()) {
      throw new Error(`Missing version in ${vf}`);
    }
    versions.add(pkgJson.version);
  }
  if (versions.size !== 1) {
    throw new Error(
      `Monorepo version drift across release.config.json versionFiles: ${[...versions].join(", ")}`,
    );
  }

  // 2. Pack npm tarball and audit published manifest & file list
  runOrThrow("bun", ["pm", "pack", "--destination", tmpPackDir], cliDir);
  const tarballs = fs.readdirSync(tmpPackDir).filter((f) => f.endsWith(".tgz"));
  if (tarballs.length !== 1) {
    throw new Error(`Expected exactly 1 .tgz tarball, found ${tarballs.length}`);
  }
  const tarballPath = path.join(tmpPackDir, tarballs[0]!);
  const packedPkgRaw = runOrThrow("tar", ["-xOf", tarballPath, "package/package.json"]);
  const packedPkg = JSON.parse(packedPkgRaw);
  const depsJson = JSON.stringify(packedPkg.dependencies ?? {});
  const allDepsJson = JSON.stringify({
    dependencies: packedPkg.dependencies,
    devDependencies: packedPkg.devDependencies,
    overrides: packedPkg.overrides,
  });
  if (
    allDepsJson.includes("catalog:") ||
    depsJson.includes("workspace:") ||
    depsJson.includes("@ntn-skills/")
  ) {
    throw new Error(`Packed package.json leaked internal dependency protocol: ${depsJson}`);
  }

  const tarEntries = runOrThrow("tar", ["-tf", tarballPath]).split("\n");
  for (const requiredFile of [
    "package/dist/bin.js",
    "package/assets/ntn-skills/SKILL.md",
    "package/README.md",
  ]) {
    if (!tarEntries.includes(requiredFile)) {
      throw new Error(`Packed tarball is missing required file: ${requiredFile}`);
    }
  }

  // 3. Standalone Node runtime smoke check on built bundle
  const expectedVer = JSON.parse(
    fs.readFileSync(path.join(cliDir, "package.json"), "utf8"),
  ).version;
  const outVer = runOrThrow("node", ["packages/cli/dist/bin.js", "--version"]);
  if (!outVer.includes(expectedVer)) {
    throw new Error(`CLI --version mismatch: expected '${expectedVer}', got '${outVer}'`);
  }
  console.log(
    `[verify-pack] OK: ${tarballs[0]} verified (deps clean, files intact, node smoke=${outVer})`,
  );
} finally {
  fs.rmSync(tmpPackDir, { recursive: true, force: true });
}
