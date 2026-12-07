#!/usr/bin/env -S bun
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cliDir = path.join(repoRoot, "packages", "cli");
const binPath = path.join(cliDir, "dist", "bin.js");
const tmpPackDir = fs.mkdtempSync(path.join(os.tmpdir(), "ntn-verify-pack-"));

interface ExecResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

function runAsync(
  cmd: string,
  args: ReadonlyArray<string>,
  options: {
    readonly cwd?: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly stdinText?: string;
  } = {},
): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, [...args], {
      cwd: options.cwd ?? repoRoot,
      env: options.env ?? process.env,
      stdio: [options.stdinText !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ code: code ?? 1, stdout: stdout.trim(), stderr: stderr.trim() });
    });
    if (options.stdinText !== undefined && child.stdin) {
      child.stdin.write(options.stdinText);
      child.stdin.end();
    }
  });
}

async function runOrThrow(
  cmd: string,
  args: ReadonlyArray<string>,
  cwd = repoRoot,
): Promise<string> {
  const r = await runAsync(cmd, args, { cwd });
  if (r.code !== 0) {
    throw new Error(`${cmd} ${args.join(" ")} failed (${r.code}):\n${r.stderr || r.stdout}`);
  }
  return r.stdout;
}

const t0 = performance.now();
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
  if (!fs.existsSync(binPath)) {
    throw new Error(`Missing built CLI bundle at ${binPath}; run 'bun run build' first.`);
  }
  const expectedVer = JSON.parse(fs.readFileSync(path.join(cliDir, "package.json"), "utf8"))
    .version as string;

  const smokeEnv: NodeJS.ProcessEnv = {
    ...process.env,
    NTN_SKILLS_HOME: path.join(tmpPackDir, "smoke-home"),
    NTN_SKILLS_CONFIG: path.join(tmpPackDir, "smoke-config.json"),
    NTN_SKILLS_TRASH_DIR: path.join(tmpPackDir, "smoke-trash"),
  };

  // 2. Run tarball audit + 3 standalone Node runtime binary smokes concurrently
  const [tarballName, verRes, errExitRes, mcpRes] = await Promise.all([
    (async () => {
      const packDir = path.join(tmpPackDir, "tarball");
      fs.mkdirSync(packDir, { recursive: true });
      await runOrThrow("bun", ["pm", "pack", "--destination", packDir], cliDir);
      const tarballs = fs.readdirSync(packDir).filter((f) => f.endsWith(".tgz"));
      if (tarballs.length !== 1) {
        throw new Error(`Expected exactly 1 .tgz tarball, found ${tarballs.length}`);
      }
      const tarballPath = path.join(packDir, tarballs[0]!);
      const [packedPkgRaw, packedReadmeRaw, packedReadmeZhRaw, tarEntriesRaw] = await Promise.all([
        runOrThrow("tar", ["-xOf", tarballPath, "package/package.json"]),
        runOrThrow("tar", ["-xOf", tarballPath, "package/README.md"]),
        runOrThrow("tar", ["-xOf", tarballPath, "package/README.zh-CN.md"]),
        runOrThrow("tar", ["-tf", tarballPath]),
      ]);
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
      const tarEntries = tarEntriesRaw.split("\n");
      for (const requiredFile of [
        "package/dist/bin.js",
        "package/assets/ntn-skills/SKILL.md",
        "package/README.md",
        "package/README.zh-CN.md",
      ]) {
        if (!tarEntries.includes(requiredFile)) {
          throw new Error(`Packed tarball is missing required file: ${requiredFile}`);
        }
      }
      if (tarEntries.some((entry) => entry.startsWith("package/docs/"))) {
        throw new Error("Packed tarball unexpectedly bundled docs/ assets");
      }
      if (
        packedReadmeRaw.includes("./docs/assets/") ||
        packedReadmeZhRaw.includes("./docs/assets/")
      ) {
        throw new Error("Packed README leaked unrewritten ./docs/assets/ relative URL");
      }
      return tarballs[0]!;
    })(),
    runAsync("node", [binPath, "--version"], { env: smokeEnv }),
    runAsync("node", [binPath, "new"], { env: smokeEnv }),
    runAsync("node", [binPath, "mcp"], {
      env: smokeEnv,
      stdinText: `${[
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-03-26" },
        }),
        JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
        JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
      ].join("\n")}\n`,
    }),
  ]);

  if (verRes.code !== 0 || !verRes.stdout.includes(expectedVer)) {
    throw new Error(
      `CLI --version smoke failed (code=${verRes.code}): expected '${expectedVer}', got '${verRes.stdout || verRes.stderr}'`,
    );
  }
  if (errExitRes.code !== 2 || !errExitRes.stderr.includes("[ConfigError]")) {
    throw new Error(
      `CLI boundary exit-2 smoke failed (code=${errExitRes.code}): stderr='${errExitRes.stderr}'`,
    );
  }
  if (mcpRes.code !== 0) {
    throw new Error(`CLI stdio MCP smoke failed (code=${mcpRes.code}): ${mcpRes.stderr}`);
  }
  const mcpFrames = mcpRes.stdout
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  const mcpTools = (mcpFrames[1]?.result?.tools ?? []).map((t: { name: string }) => t.name);
  if (
    mcpFrames.length !== 2 ||
    mcpFrames[0]?.result?.serverInfo?.name !== "ntn-skills" ||
    mcpTools.join(",") !== "skill_find,skill_load"
  ) {
    throw new Error(`CLI stdio MCP handshake mismatch: ${mcpRes.stdout}`);
  }

  const elapsedMs = Math.round(performance.now() - t0);
  console.log(
    `[verify-pack] OK (${elapsedMs}ms): ${tarballName} verified + 3 Node binary smokes (--version=${verRes.stdout}, exit=2, mcp stdio)`,
  );
} finally {
  fs.rmSync(tmpPackDir, { recursive: true, force: true });
}
