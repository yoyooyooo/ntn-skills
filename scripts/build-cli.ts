#!/usr/bin/env bun
import { spawnSync } from "node:child_process";
import { chmod, copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, "..");
const cliDir = path.join(repoRoot, "packages/cli");
const distDir = path.join(cliDir, "dist");
const outBin = path.join(distDir, "bin.js");

await mkdir(distDir, { recursive: true });

const build = spawnSync(
  process.execPath,
  [
    "build",
    path.join(cliDir, "src/bin.ts"),
    "--outfile",
    outBin,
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
  process.exit(build.status ?? 1);
}

let builtCode = await readFile(outBin, "utf8");
builtCode = builtCode.replace(/^(#!.*\r?\n)+/, "");
await writeFile(outBin, `#!/usr/bin/env node\n${builtCode}`, "utf8");
await chmod(outBin, 0o755);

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
  await writeFile(path.join(cliDir, doc), rewritten, "utf8");
}

for (const doc of ["INSTALL.md", "LICENSE", "CHANGELOG.md", "CONTRIBUTING.md", "SECURITY.md"]) {
  await copyFile(path.join(repoRoot, doc), path.join(cliDir, doc));
}
await mkdir(path.join(cliDir, "assets/ntn-skills"), { recursive: true });
await copyFile(
  path.join(repoRoot, "skills/ntn-skills/SKILL.md"),
  path.join(cliDir, "assets/ntn-skills/SKILL.md"),
);

console.log("[build-cli] Built standalone Node/Bun ESM CLI at packages/cli/dist/bin.js");
