#!/usr/bin/env bun
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, copyFile, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, "..");
const cliDir = path.join(repoRoot, "packages/cli");
const distDir = path.join(cliDir, "dist");
const outBin = path.join(distDir, "bin.js");

async function atomicWriteText(destPath: string, content: string, mode?: number): Promise<void> {
  await mkdir(path.dirname(destPath), { recursive: true });
  const tmpPath = `${destPath}.${process.pid}.${randomUUID().slice(0, 8)}.bun-build`;
  try {
    await writeFile(tmpPath, content, "utf8");
    if (mode !== undefined) {
      await chmod(tmpPath, mode);
    }
    await rename(tmpPath, destPath);
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => undefined);
    throw err;
  }
}

async function atomicCopy(srcPath: string, destPath: string): Promise<void> {
  await mkdir(path.dirname(destPath), { recursive: true });
  const tmpPath = `${destPath}.${process.pid}.${randomUUID().slice(0, 8)}.bun-build`;
  try {
    await copyFile(srcPath, tmpPath);
    await rename(tmpPath, destPath);
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => undefined);
    throw err;
  }
}

await mkdir(distDir, { recursive: true });
const tmpBuildBin = path.join(distDir, `.bin.${process.pid}.${randomUUID().slice(0, 8)}.js`);

const build = spawnSync(
  process.execPath,
  [
    "build",
    path.join(cliDir, "src/bin.ts"),
    "--outfile",
    tmpBuildBin,
    "--target",
    "node",
    "--format",
    "esm",
    "--external",
    "effect",
    "--external",
    "@effect/platform-node",
  ],
  { cwd: repoRoot, stdio: "inherit" },
);
if (build.status !== 0) {
  await rm(tmpBuildBin, { force: true }).catch(() => undefined);
  process.exit(build.status ?? 1);
}

let builtCode = await readFile(tmpBuildBin, "utf8");
await rm(tmpBuildBin, { force: true }).catch(() => undefined);
builtCode = builtCode.replace(/^(#!.*\r?\n)+/, "");
await atomicWriteText(outBin, `#!/usr/bin/env node\n${builtCode}`, 0o755);

for (const doc of ["README.md", "README.zh-CN.md"]) {
  const raw = await readFile(path.join(repoRoot, doc), "utf8");
  const rewritten = raw
    .replaceAll("./skills/ntn-skills/SKILL.md", "./assets/ntn-skills/SKILL.md")
    .replaceAll(
      "](./verification)",
      "](https://github.com/yoyooyooo/ntn-skills/tree/main/verification)",
    )
    .replaceAll(
      "./docs/assets/",
      "https://raw.githubusercontent.com/yoyooyooo/ntn-skills/main/docs/assets/",
    );
  await atomicWriteText(path.join(cliDir, doc), rewritten);
}

for (const doc of ["INSTALL.md", "LICENSE", "CHANGELOG.md", "CONTRIBUTING.md", "SECURITY.md"]) {
  await atomicCopy(path.join(repoRoot, doc), path.join(cliDir, doc));
}
await atomicCopy(
  path.join(repoRoot, "skills/ntn-skills/SKILL.md"),
  path.join(cliDir, "assets/ntn-skills/SKILL.md"),
);

console.log("[build-cli] Built standalone Node/Bun ESM CLI at packages/cli/dist/bin.js");
