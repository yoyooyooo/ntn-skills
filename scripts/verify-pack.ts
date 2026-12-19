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
const cliDir = path.join(repoRoot, "packages", "cli");
const binPath = path.join(cliDir, "dist", "bin.js");
const tmpPackDir = makeIsolatedExecTmpRoot(repoRoot, "ntn-verify-pack-");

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

function runBytesOrThrow(
  cmd: string,
  args: ReadonlyArray<string>,
  cwd = repoRoot,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, [...args], {
      cwd,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const outChunks: Buffer[] = [];
    let stderr = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      outChunks.push(Buffer.from(chunk));
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`${cmd} ${args.join(" ")} failed (${code}):\n${stderr.trim()}`));
        return;
      }
      resolve(Buffer.concat(outChunks));
    });
  });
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

  const isolatedSmoke = buildIsolatedTestProcessEnv(
    process.env,
    path.join(tmpPackDir, "smoke-sandbox"),
    realHostHome,
  );
  const smokeEnv: NodeJS.ProcessEnv = {
    ...isolatedSmoke.env,
    NTN_SKILLS_HOME: path.join(tmpPackDir, "smoke-home"),
    NTN_SKILLS_CONFIG: path.join(tmpPackDir, "smoke-config.json"),
    NTN_SKILLS_TRASH_DIR: path.join(tmpPackDir, "smoke-trash"),
  };

  // 2. Run tarball audit + 3 standalone Node runtime binary smokes + offline install.sh bare-repo probe concurrently
  const [tarballName, verRes, errExitRes, mcpRes, installProbeSummary, twinSandboxSummary] =
    await Promise.all([
      (async () => {
        const packDir = path.join(tmpPackDir, "tarball");
        fs.mkdirSync(packDir, { recursive: true });
        await runOrThrow("bun", ["pm", "pack", "--destination", packDir], cliDir);
        const tarballs = fs.readdirSync(packDir).filter((f) => f.endsWith(".tgz"));
        if (tarballs.length !== 1) {
          throw new Error(`Expected exactly 1 .tgz tarball, found ${tarballs.length}`);
        }
        const tarballPath = path.join(packDir, tarballs[0]!);
        const [packedPkgRaw, packedReadmeRaw, packedReadmeZhRaw, packedSkillBytes, tarEntriesRaw] =
          await Promise.all([
            runOrThrow("tar", ["-xOf", tarballPath, "package/package.json"]),
            runOrThrow("tar", ["-xOf", tarballPath, "package/README.md"]),
            runOrThrow("tar", ["-xOf", tarballPath, "package/README.zh-CN.md"]),
            runBytesOrThrow("tar", ["-xOf", tarballPath, "package/assets/ntn-skills/SKILL.md"]),
            runOrThrow("tar", ["-tf", tarballPath]),
          ]);
        const rootSkillBytes = fs.readFileSync(path.join(repoRoot, "skills/ntn-skills/SKILL.md"));
        if (Buffer.compare(packedSkillBytes, rootSkillBytes) !== 0) {
          throw new Error(
            "SSoT drift in packed tarball: package/assets/ntn-skills/SKILL.md !== skills/ntn-skills/SKILL.md",
          );
        }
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
        const unpackedHost = path.join(packDir, "unpacked-host");
        const unpackedPkgDir = path.join(unpackedHost, "node_modules/ntn-skills");
        fs.mkdirSync(path.join(unpackedHost, "skills/ntn-skills"), { recursive: true });
        fs.writeFileSync(
          path.join(unpackedHost, "skills/ntn-skills/SKILL.md"),
          "# Unrelated Host Skill\n",
          "utf8",
        );
        fs.mkdirSync(unpackedPkgDir, { recursive: true });
        fs.mkdirSync(path.join(unpackedHost, "node_modules/@effect"), { recursive: true });
        fs.symlinkSync(
          fs.realpathSync(path.join(cliDir, "node_modules/effect")),
          path.join(unpackedHost, "node_modules/effect"),
        );
        fs.symlinkSync(
          fs.realpathSync(path.join(cliDir, "node_modules/@effect/platform-node")),
          path.join(unpackedHost, "node_modules/@effect/platform-node"),
        );
        await runOrThrow("tar", [
          "-xzf",
          tarballPath,
          "--strip-components=1",
          "-C",
          unpackedPkgDir,
        ]);
        const unpackedSkillRes = await runAsync(
          "node",
          [path.join(unpackedPkgDir, "dist/bin.js"), "skill", "--path"],
          { env: smokeEnv },
        );
        const expectedPackagedAsset = fs.realpathSync(
          path.join(unpackedPkgDir, "assets/ntn-skills/SKILL.md"),
        );
        const actualPackagedAsset =
          unpackedSkillRes.code === 0 && fs.existsSync(unpackedSkillRes.stdout)
            ? fs.realpathSync(unpackedSkillRes.stdout)
            : "";
        if (unpackedSkillRes.code !== 0 || actualPackagedAsset !== expectedPackagedAsset) {
          throw new Error(
            `Unpacked tarball node_modules binary failed 'skill --path': ${unpackedSkillRes.stderr || unpackedSkillRes.stdout}`,
          );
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
      (async () => {
        const instRoot = path.join(tmpPackDir, "installer-probe");
        const fakeOriginWork = path.join(instRoot, "origin-work");
        const fakeOriginBare = path.join(instRoot, "origin.git");
        const fakeUserHome = path.join(instRoot, "user-home");
        const fakeNtnHome = path.join(fakeUserHome, ".local/share/ntn-skills");
        const fakeBinDir = path.join(fakeUserHome, ".local/bin");
        fs.mkdirSync(path.join(fakeOriginWork, "packages/cli/src"), { recursive: true });
        fs.mkdirSync(path.join(fakeOriginWork, "packages/pi-extension"), { recursive: true });
        fs.mkdirSync(path.join(fakeOriginWork, "skills/ntn-skills"), { recursive: true });
        fs.mkdirSync(fakeOriginBare, { recursive: true });
        fs.mkdirSync(fakeUserHome, { recursive: true });

        const lockContent = "lock-probe-v1\n";
        const crypto = await import("node:crypto");
        const lockSha = crypto.createHash("sha256").update(lockContent).digest("hex");
        fs.writeFileSync(
          path.join(fakeOriginWork, "package.json"),
          '{"name":"ntn-skills","version":"2.7.0"}\n',
          "utf8",
        );
        fs.writeFileSync(path.join(fakeOriginWork, "bun.lock"), lockContent, "utf8");
        fs.copyFileSync(
          path.join(repoRoot, "skills/ntn-skills/SKILL.md"),
          path.join(fakeOriginWork, "skills/ntn-skills/SKILL.md"),
        );
        fs.writeFileSync(
          path.join(fakeOriginWork, "packages/cli/src/bin.ts"),
          [
            'import * as fs from "node:fs";',
            'import { fileURLToPath } from "node:url";',
            'if (process.argv.includes("--version")) { console.log("ntn-skills 2.7.0"); process.exit(0); }',
            'if (process.argv[2] === "skill") {',
            '  const p = fileURLToPath(new URL("../../../skills/ntn-skills/SKILL.md", import.meta.url));',
            '  console.log(process.argv.includes("--path") ? p : fs.readFileSync(p, "utf8"));',
            "  process.exit(0);",
            "}",
            "process.exit(0);",
            "",
          ].join("\n"),
          "utf8",
        );
        fs.writeFileSync(
          path.join(fakeOriginWork, "packages/pi-extension/package.json"),
          '{"name":"@ntn-skills/pi-extension"}\n',
          "utf8",
        );

        const gitEnv = {
          ...process.env,
          GIT_AUTHOR_NAME: "Verify",
          GIT_AUTHOR_EMAIL: "verify@ntn-skills.local",
          GIT_COMMITTER_NAME: "Verify",
          GIT_COMMITTER_EMAIL: "verify@ntn-skills.local",
          GIT_CONFIG_NOSYSTEM: "1",
        };
        await runAsync("git", ["init", "--bare", "-q", "-b", "main"], {
          cwd: fakeOriginBare,
          env: gitEnv,
        });
        await runAsync("git", ["init", "-q", "-b", "main"], { cwd: fakeOriginWork, env: gitEnv });
        await runAsync("git", ["remote", "add", "origin", `file://${fakeOriginBare}`], {
          cwd: fakeOriginWork,
          env: gitEnv,
        });
        await runAsync("git", ["add", "-A"], { cwd: fakeOriginWork, env: gitEnv });
        await runAsync("git", ["commit", "-q", "-m", "init"], { cwd: fakeOriginWork, env: gitEnv });
        await runAsync("git", ["tag", "v2.7.0"], { cwd: fakeOriginWork, env: gitEnv });
        await runAsync("git", ["push", "-q", "origin", "main", "--tags"], {
          cwd: fakeOriginWork,
          env: gitEnv,
        });
        await runAsync("git", ["config", "uploadpack.allowReachableSHA1InWant", "true"], {
          cwd: fakeOriginBare,
          env: gitEnv,
        });

        // Place bun shim in $HOME/.bun/bin (slot #1 of install.sh PATH, ahead of /opt/homebrew/bin on macOS)
        const shimBinDir = path.join(fakeUserHome, ".bun", "bin");
        const installCountFile = path.join(instRoot, "bun-install.count");
        fs.mkdirSync(shimBinDir, { recursive: true });
        const realBun = process.execPath;
        fs.writeFileSync(
          path.join(shimBinDir, "bun"),
          `#!/bin/sh\nif [ "$1" = "install" ]; then\n  echo "$*" >> "${installCountFile}"\n  mkdir -p ./node_modules/.bun/effect@4.1.7/node_modules/effect/src ./node_modules/.bun/effect@4.1.7/node_modules/effect/dist ./node_modules/.bun/typebox@1.3.27\n  echo "export {};" > ./node_modules/.bun/effect@4.1.7/node_modules/effect/src/index.ts\n  echo "export const x = 1;" > ./node_modules/.bun/effect@4.1.7/node_modules/effect/dist/index.js\n  echo "export declare const x: number;" > ./node_modules/.bun/effect@4.1.7/node_modules/effect/dist/index.d.ts\n  exit 0\nfi\nexec "${realBun}" "$@"\n`,
          { mode: 0o755 },
        );

        const instScript = path.join(repoRoot, "scripts", "install.sh");
        const isolatedInst = buildIsolatedTestProcessEnv(
          process.env,
          path.join(instRoot, "env-sandbox"),
          realHostHome,
        );
        const baseInstEnv: NodeJS.ProcessEnv = {
          ...isolatedInst.env,
          HOME: fakeUserHome,
          XDG_CONFIG_HOME: path.join(fakeUserHome, ".config"),
          XDG_DATA_HOME: path.join(fakeUserHome, ".local/share"),
          XDG_STATE_HOME: path.join(fakeUserHome, ".local/state"),
          XDG_CACHE_HOME: path.join(fakeUserHome, ".cache"),
          NTN_SKILLS_HOME: fakeNtnHome,
          XDG_BIN_HOME: fakeBinDir,
          PATH: `${shimBinDir}:${process.env.PATH ?? ""}`,
        };

        // 2a) Non-git existing release dir MUST fail closed (exit 1)
        const nonGitHome = path.join(instRoot, "non-git-home");
        fs.mkdirSync(path.join(nonGitHome, "release"), { recursive: true });
        const nonGitRes = await runAsync(
          "bash",
          [instScript, "--repo", `file://${fakeOriginBare}`],
          {
            env: { ...baseInstEnv, NTN_SKILLS_HOME: nonGitHome },
          },
        );
        if (nonGitRes.code === 0 || !nonGitRes.stderr.includes("not a git repository")) {
          throw new Error(`install.sh did not reject non-git release dir: ${nonGitRes.stderr}`);
        }

        // 2b) Fresh offline install (--with-pi) resolves v2.7.0 tag, writes .bun-lock.sha256, links wrapper & Pi ext
        const firstInst = await runAsync(
          "bash",
          [instScript, "--repo", `file://${fakeOriginBare}`, "--with-pi"],
          { env: baseInstEnv },
        );
        if (firstInst.code !== 0 || !firstInst.stdout.includes("ntn-skills 2.7.0")) {
          throw new Error(
            `install.sh fresh offline run failed (${firstInst.code}): ${firstInst.stderr || firstInst.stdout}`,
          );
        }
        const stampVal = fs
          .readFileSync(path.join(fakeNtnHome, "release/.bun-lock.sha256"), "utf8")
          .trim();
        if (stampVal !== lockSha) {
          throw new Error(`install.sh .bun-lock.sha256 mismatch: ${stampVal} != ${lockSha}`);
        }
        if (
          !fs.lstatSync(path.join(fakeUserHome, ".pi/agent/extensions/ntn-skills")).isSymbolicLink()
        ) {
          throw new Error("install.sh --with-pi did not create Pi extension symlink");
        }
        if (fs.existsSync(path.join(fakeNtnHome, "release/packages/cli/assets"))) {
          throw new Error("install.sh source checkout unexpectedly created packages/cli/assets");
        }
        const skillProbe = await runAsync(
          path.join(fakeBinDir, "ntn-skills"),
          ["skill", "--path"],
          { env: baseInstEnv },
        );
        const expectedReleaseSkill = fs.realpathSync(
          path.join(fakeNtnHome, "release/skills/ntn-skills/SKILL.md"),
        );
        const actualReleaseSkill =
          skillProbe.code === 0 && fs.existsSync(skillProbe.stdout)
            ? fs.realpathSync(skillProbe.stdout)
            : "";
        if (skillProbe.code !== 0 || actualReleaseSkill !== expectedReleaseSkill) {
          throw new Error(
            `Installed wrapper failed to resolve skills/ntn-skills/SKILL.md without assets/: ${skillProbe.stderr || skillProbe.stdout}`,
          );
        }

        // 2c) Second idempotent upgrade run MUST skip bun install when bun.lock SHA256 is unchanged
        const secondInst = await runAsync(
          "bash",
          [instScript, "--repo", `file://${fakeOriginBare}`, "--with-pi"],
          { env: baseInstEnv },
        );
        if (
          secondInst.code !== 0 ||
          !secondInst.stdout.includes("Dependencies up to date (bun.lock unchanged)")
        ) {
          throw new Error(`install.sh second run was not idempotent: ${secondInst.stdout}`);
        }
        const countLines = fs
          .readFileSync(installCountFile, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean);
        if (countLines.length !== 1) {
          throw new Error(
            `Expected bun install to run exactly once across 2 install.sh runs, ran ${countLines.length}`,
          );
        }
        if (!countLines[0]?.includes("--production")) {
          throw new Error(
            `Expected install.sh to invoke bun install --production, got: ${countLines[0]}`,
          );
        }
        if (
          fs.existsSync(
            path.join(
              fakeNtnHome,
              "release/node_modules/.bun/effect@4.1.7/node_modules/effect/src",
            ),
          ) ||
          fs.existsSync(
            path.join(
              fakeNtnHome,
              "release/node_modules/.bun/effect@4.1.7/node_modules/effect/dist/index.d.ts",
            ),
          ) ||
          fs.existsSync(path.join(fakeNtnHome, "release/node_modules/.bun/typebox@1.3.27"))
        ) {
          throw new Error(
            "install.sh did not strip non-runtime effect/src, .d.ts, or typebox payload",
          );
        }

        // 2d) Legacy dev-dependency node_modules triggers one-time slimming reinstall even when bun.lock SHA256 matches
        fs.mkdirSync(path.join(fakeNtnHome, "release/node_modules/typescript"), {
          recursive: true,
        });
        const slimInst = await runAsync(
          "bash",
          [instScript, "--repo", `file://${fakeOriginBare}`, "--with-pi"],
          { env: baseInstEnv },
        );
        if (
          slimInst.code !== 0 ||
          fs.existsSync(path.join(fakeNtnHome, "release/node_modules/typescript"))
        ) {
          throw new Error(
            `install.sh did not slim legacy dev node_modules: ${slimInst.stderr || slimInst.stdout}`,
          );
        }

        // 2e) Publish v2.8.0 tag on bare origin, verify passive stderr version-skew hint (zero code mutation)
        // and atomic 'self-update --check' + 'self-update' checkout + bundled skill refresh!
        fs.writeFileSync(
          path.join(fakeOriginWork, "package.json"),
          '{"name":"ntn-skills","version":"2.8.0"}\n',
          "utf8",
        );
        fs.appendFileSync(
          path.join(fakeOriginWork, "skills/ntn-skills/SKILL.md"),
          "\n<!-- probe v2.8.0 -->\n",
          "utf8",
        );
        await runAsync("git", ["add", "-A"], { cwd: fakeOriginWork, env: gitEnv });
        await runAsync("git", ["commit", "-q", "-m", "release v2.8.0"], {
          cwd: fakeOriginWork,
          env: gitEnv,
        });
        await runAsync("git", ["tag", "v2.8.0"], { cwd: fakeOriginWork, env: gitEnv });
        await runAsync("git", ["push", "-q", "origin", "main", "--tags"], {
          cwd: fakeOriginWork,
          env: gitEnv,
        });

        const { NTN_SKILLS_QUIET: _ignoredQuiet, ...skewBaseEnv } = baseInstEnv;
        const skewEnv: NodeJS.ProcessEnv = {
          ...skewBaseEnv,
          NTN_SKILLS_CONFIG: path.join(fakeUserHome, ".config/ntn-skills/config.json"),
        };
        const docSkewRes = await runAsync("node", [binPath, "doctor", "--json"], { env: skewEnv });
        if (!docSkewRes.stderr.includes("Update available: v2.7.0 -> v2.8.0")) {
          throw new Error(
            `Expected passive stderr skew hint on doctor, got stderr='${docSkewRes.stderr}'`,
          );
        }
        JSON.parse(docSkewRes.stdout);
        const prePkgVer = JSON.parse(
          fs.readFileSync(path.join(fakeNtnHome, "release/package.json"), "utf8"),
        ).version;
        if (prePkgVer !== "2.7.0") {
          throw new Error(`doctor unexpectedly mutated release checkout version to ${prePkgVer}`);
        }

        const checkUpRes = await runAsync("node", [binPath, "self-update", "--check", "--json"], {
          env: skewEnv,
        });
        const checkUpJson = JSON.parse(checkUpRes.stdout);
        if (
          checkUpRes.code !== 0 ||
          !checkUpJson.updateAvailable ||
          checkUpJson.targetTag !== "v2.8.0"
        ) {
          throw new Error(`self-update --check failed: ${checkUpRes.stdout || checkUpRes.stderr}`);
        }

        const applyUpRes = await runAsync("node", [binPath, "self-update", "--json"], {
          env: skewEnv,
        });
        const applyUpJson = JSON.parse(applyUpRes.stdout);
        if (applyUpRes.code !== 0 || !applyUpJson.updated || applyUpJson.targetTag !== "v2.8.0") {
          throw new Error(`self-update failed: ${applyUpRes.stdout || applyUpRes.stderr}`);
        }
        const postPkgVer = JSON.parse(
          fs.readFileSync(path.join(fakeNtnHome, "release/package.json"), "utf8"),
        ).version;
        if (postPkgVer !== "2.8.0") {
          throw new Error(
            `Expected release/package.json version 2.8.0 after self-update, got ${postPkgVer}`,
          );
        }
        return "install.sh(fresh+idempotent+prod-slim+pi+self-update)";
      })(),
      (async () => {
        const sandboxTmp = path.join(tmpPackDir, "sandbox-tmp");
        const sandboxEvidence = path.join(tmpPackDir, "sandbox-evidence");
        const sandboxCleanupEvidence = path.join(tmpPackDir, "sandbox-cleanup-evidence");
        const sandboxTrash = path.join(tmpPackDir, "sandbox-trash");
        fs.mkdirSync(sandboxTmp, { recursive: true });
        fs.mkdirSync(sandboxEvidence, { recursive: true });
        fs.mkdirSync(sandboxCleanupEvidence, { recursive: true });
        fs.mkdirSync(sandboxTrash, { recursive: true });
        const sandboxScriptsDir = path.join(repoRoot, "scripts/sandbox");
        const isolatedSandbox = buildIsolatedTestProcessEnv(
          process.env,
          path.join(tmpPackDir, "sandbox-host"),
          realHostHome,
        );
        const sandboxEnv: NodeJS.ProcessEnv = {
          ...isolatedSandbox.env,
          TMPDIR: sandboxTmp,
          NTN_SKILLS_VERIFY_OUTER_TRASH: sandboxTrash,
        };
        const setupRes = await runAsync(
          "bash",
          [path.join(sandboxScriptsDir, "setup-sandbox.sh"), "--twin", sandboxEvidence],
          { env: sandboxEnv },
        );
        if (setupRes.code !== 0 || !setupRes.stdout) {
          throw new Error(
            `setup-sandbox.sh --twin failed (${setupRes.code}): ${setupRes.stderr || setupRes.stdout}`,
          );
        }
        const verifyRoot = setupRes.stdout.split("\n").pop()!.trim();
        let cleanRes: ExecResult | null = null;
        try {
          const docRes = await runAsync(
            "bash",
            [path.join(sandboxScriptsDir, "doctor-sandbox.sh"), verifyRoot],
            { env: sandboxEnv },
          );
          if (docRes.code !== 0 || !docRes.stdout.includes("prodGuard=locked")) {
            throw new Error(
              `doctor-sandbox.sh --twin failed (${docRes.code}): ${docRes.stderr || docRes.stdout}`,
            );
          }
        } finally {
          cleanRes = await runAsync(
            "bash",
            [
              path.join(sandboxScriptsDir, "cleanup-sandbox.sh"),
              verifyRoot,
              sandboxCleanupEvidence,
            ],
            { env: sandboxEnv },
          );
        }
        if (cleanRes && cleanRes.code !== 0) {
          throw new Error(
            `cleanup-sandbox.sh --twin failed (${cleanRes.code}): ${cleanRes.stderr || cleanRes.stdout}`,
          );
        }
        if (!fs.existsSync(path.join(sandboxCleanupEvidence, "cleanup-summary.json"))) {
          throw new Error(
            "cleanup-sandbox.sh did not honor explicit $2 <evidence-dir> over env.sh EVIDENCE_DIR",
          );
        }
        return "verify-sandbox(--twin+prodGuard)";
      })(),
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
    `[verify-pack] OK (${elapsedMs}ms): ${tarballName} verified + 3 Node binary smokes (--version=${verRes.stdout}, exit=2, mcp stdio) + ${installProbeSummary} + ${twinSandboxSummary}`,
  );
} finally {
  removeIsolatedExecTmpRoot(repoRoot, tmpPackDir);
  sweepDeadProcessTestDirs(repoRoot);
}
