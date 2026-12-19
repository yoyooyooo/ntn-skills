import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as nodePath from "node:path";
import {
  StorePort,
  TEST_LIBRARY_ID,
  collectSkillPacketInventory,
  createNewSkillCommand,
  detectBunSpecificRuntimeUsage,
  detectHardcodedStorePathsInText,
  formatLoadedSkillBlock,
  inferInterpreterByExtension,
  inferSkillEntrypointFromFiles,
  initLibraryCommand,
  isExemptFromPortabilityPathScan,
  isProcessAlive,
  isRunnableSkillFileCandidate,
  normalizeRelativeSkillSubpath,
  parseNodeVersionTypeScriptSupport,
  parseShebangInvocation,
  removeInternalCachePath,
  resolveCredentialsEnvPath,
  resolveExecutableInPath,
  resolveSkillSubpathWithinDir,
  runSkillScriptCommand,
  setSkillMetaCommand,
  writeStoredCredentials,
} from "@ntn-skills/core";
import { Effect, Fiber, type Layer } from "effect";
import { FakeUpstreamBackend } from "../../core/test/fakes.ts";
import { withProcessEnvLock } from "../../core/test/preload.ts";
import { cleanupSandboxTrashBucket } from "../../core/test/preload.ts";
import { WireNotionTransportTwin } from "../../core/test/wire-notion-twin.ts";
import { extractRunPassthroughArgv, normalizeCliArgvForJson, runCli } from "../src/main.ts";
import { createMcpMessageHandler } from "../src/mcp-server.ts";

let cliMutex: Promise<unknown> = Promise.resolve();

async function invokeCliCapture(
  argv: ReadonlyArray<string>,
  coreLayer: Layer.Layer<any>,
): Promise<{ readonly status: number; readonly stdout: string; readonly stderr: string }> {
  const prev = cliMutex;
  let release!: () => void;
  cliMutex = new Promise<void>((r) => {
    release = r;
  });
  await prev;

  const outChunks: string[] = [];
  const errChunks: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  const origWarn = console.warn;
  const origOutWrite = process.stdout.write.bind(process.stdout);
  const origErrWrite = process.stderr.write.bind(process.stderr);
  const prevExitCode = process.exitCode;
  process.exitCode = 0;

  console.log = (...args: unknown[]) => outChunks.push(args.map(String).join(" "));
  console.error = (...args: unknown[]) => errChunks.push(args.map(String).join(" "));
  console.warn = (...args: unknown[]) => errChunks.push(args.map(String).join(" "));
  (process.stdout as any).write = (chunk: any) => {
    outChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  };
  (process.stderr as any).write = (chunk: any) => {
    errChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  };

  try {
    await Effect.runPromise(runCli(argv, { coreLayer }));
    const status = typeof process.exitCode === "number" ? process.exitCode : 0;
    return {
      status,
      stdout: outChunks.join("\n").trim(),
      stderr: errChunks.join("\n").trim(),
    };
  } finally {
    console.log = origLog;
    console.error = origErr;
    console.warn = origWarn;
    process.stdout.write = origOutWrite;
    process.stderr.write = origErrWrite;
    process.exitCode = prevExitCode;
    release();
  }
}

describe("Skill subpath addressing (path / info --file), supporting-file load, zero-state script runner (run) & path_portability doctor check", () => {
  test("1. path, info --file, load [files...], MCP skill_load(files), run passthrough/env/cwd, and hardcoded_store_path warnings", async () => {
    await withProcessEnvLock(async () => {
      const tmpRoot = await fsp.mkdtemp(nodePath.join(os.tmpdir(), "ntn-path-run-test-"));
      const homeDir = nodePath.join(tmpRoot, "home");
      const configPath = nodePath.join(tmpRoot, "config", "config.json");
      const exportDir = nodePath.join(tmpRoot, "agents-skills");
      const callerWorkDir = nodePath.join(tmpRoot, "caller-project");
      await fsp.mkdir(callerWorkDir, { recursive: true });

      const twin = new WireNotionTransportTwin();
      twin.seedRootPage(TEST_LIBRARY_ID);
      const fakeUpstream = new FakeUpstreamBackend();
      const coreLayer = twin.makeCoreWireLayer({
        homeDir,
        configPath,
        fakeUpstream,
        minIntervalMs: 1,
      });
      const runCore = <A, E>(eff: Effect.Effect<A, E, any>) =>
        Effect.runPromise(eff.pipe(Effect.provide(coreLayer)));

      try {
        await writeStoredCredentials({
          configPath,
          notionToken: "ntn_test_fake_token",
        });
        expect(
          await fsp.stat(resolveCredentialsEnvPath(configPath)).then((s) => s.mode & 0o777),
        ).toBe(0o600);

        await runCore(
          initLibraryCommand({
            rootPageId: TEST_LIBRARY_ID,
            exportSpecs: [exportDir],
            addDefaultExports: false,
            profiles: ["default"],
          }),
        );

        // Create a dependency skill + main skill with executable script, 0444 extension-only script, reference doc, binary asset, and an initial hardcoded by-name path
        const depSrcDir = nodePath.join(tmpRoot, "seed-base-helper");
        await fsp.mkdir(depSrcDir, { recursive: true });
        await fsp.mkdir(nodePath.join(depSrcDir, "scripts"), { recursive: true });
        await fsp.writeFile(
          nodePath.join(depSrcDir, "SKILL.md"),
          '---\nname: "base-helper"\ndescription: "Base dependency skill"\n---\n# Base Helper\n',
          "utf8",
        );
        // Extensionless 0555 Python script on dependency skill (zero Requires) to verify PYTHONDONTWRITEBYTECODE=1 & NTN_SKILL_REQUIRES_JSON clearing
        await fsp.writeFile(
          nodePath.join(depSrcDir, "scripts", "extless-py"),
          [
            "#!/usr/bin/env python3",
            "import json, os",
            'print(json.dumps({"noBytecode": os.environ.get("PYTHONDONTWRITEBYTECODE"), "req": os.environ.get("NTN_SKILL_REQUIRES_JSON")}))',
            "",
          ].join("\n"),
          { encoding: "utf8", mode: 0o755 },
        );
        await runCore(
          createNewSkillCommand({
            dir: depSrcDir,
            visibility: "discoverable",
            profiles: ["default"],
            scenes: ["ops"],
            adopt: false,
          }),
        );

        const mainSrcDir = nodePath.join(tmpRoot, "seed-cron-tool");
        await fsp.mkdir(nodePath.join(mainSrcDir, "scripts"), { recursive: true });
        await fsp.mkdir(nodePath.join(mainSrcDir, "references"), { recursive: true });
        await fsp.mkdir(nodePath.join(mainSrcDir, "assets"), { recursive: true });
        await fsp.writeFile(
          nodePath.join(mainSrcDir, "SKILL.md"),
          [
            "---",
            'name: "cron-tool"',
            'description: "Cron helper with bundled scripts"',
            "---",
            "# Cron Tool",
            "",
            "Legacy hardcoded example: python3 ~/.local/share/ntn-skills/by-name/cron-tool/scripts/echo_env.py",
            "",
          ].join("\n"),
          "utf8",
        );
        await fsp.writeFile(
          nodePath.join(mainSrcDir, "references", "stream-spec.md"),
          "# Stream Spec\nAlways anchor dates in UTC+8.\n",
          "utf8",
        );
        // Binary PNG header stub (contains NUL bytes)
        await fsp.writeFile(
          nodePath.join(mainSrcDir, "assets", "icon.bin"),
          new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]),
        );
        // 1) Executable script with shebang
        const execPyPath = nodePath.join(mainSrcDir, "scripts", "echo_env.py");
        await fsp.writeFile(
          execPyPath,
          [
            "#!/usr/bin/env python3",
            "import json, os, sys",
            "payload = {",
            '  "argv": sys.argv[1:],',
            '  "cwd": os.getcwd(),',
            '  "skillDir": os.environ.get("NTN_SKILL_DIR"),',
            '  "skillName": os.environ.get("NTN_SKILL_NAME"),',
            '  "requires": json.loads(os.environ.get("NTN_SKILL_REQUIRES_JSON", "{}")),',
            '  "noBytecode": os.environ.get("PYTHONDONTWRITEBYTECODE"),',
            "}",
            "if '--fail-code' in sys.argv:",
            "  idx = sys.argv.index('--fail-code')",
            "  sys.exit(int(sys.argv[idx + 1]))",
            "print(json.dumps(payload))",
            "",
          ].join("\n"),
          { encoding: "utf8", mode: 0o755 },
        );
        // 2) Non-executable (0644 -> sealed 0444 in store) Python script WITHOUT shebang to test extension inference
        await fsp.writeFile(
          nodePath.join(mainSrcDir, "scripts", "plain_ext.py"),
          'import sys\nprint("PLAIN_EXT:" + "|".join(sys.argv[1:]))\n',
          { encoding: "utf8", mode: 0o644 },
        );
        // 3) Non-executable (0644 -> sealed 0444) script WITH env -S shebang
        await fsp.writeFile(
          nodePath.join(mainSrcDir, "scripts", "shebang_0444.custom"),
          '#!/usr/bin/env -S FOO=1 python3\nimport os, sys\nprint("SHEBANG_0444:" + str(os.environ.get("FOO")) + ":" + ",".join(sys.argv[1:]))\n',
          { encoding: "utf8", mode: 0o644 },
        );
        // 4) Long-sleeping script writing child PID for fiber-interruption, SIGTERM forwarding, and GC lease tests
        await fsp.writeFile(
          nodePath.join(mainSrcDir, "scripts", "hold_pid.py"),
          [
            "#!/usr/bin/env python3",
            "import os, pathlib, sys, time",
            "pathlib.Path(sys.argv[1]).write_text(str(os.getpid()), encoding='utf-8')",
            "time.sleep(30)",
            "",
          ].join("\n"),
          { encoding: "utf8", mode: 0o755 },
        );

        await runCore(
          createNewSkillCommand({
            dir: mainSrcDir,
            visibility: "manual",
            profiles: ["default"],
            scenes: ["ops"],
            adopt: false,
          }),
        );
        await runCore(
          setSkillMetaCommand({
            names: ["cron-tool"],
            requireNames: ["base-helper"],
            addAliases: ["legacy-cron-tool"],
          }),
        );

        // 1) `ntn-skills path` resolves root and relative file, auto-materializing manual skill & preserving stdout purity on alias
        const rRootPath = await invokeCliCapture(["path", "cron-tool"], coreLayer);
        expect(rRootPath.status).toBe(0);
        expect(rRootPath.stdout).not.toContain("/store/");
        expect(rRootPath.stdout).toContain("/by-name/cron-tool");
        const storeDir = rRootPath.stdout;
        const realPinnedStoreDir = await fsp.realpath(storeDir);

        const rAliasFilePath = await invokeCliCapture(
          ["path", "legacy-cron-tool", "scripts/echo_env.py"],
          coreLayer,
        );
        expect(rAliasFilePath.status).toBe(0);
        expect(rAliasFilePath.stdout).toBe(nodePath.join(storeDir, "scripts", "echo_env.py"));
        expect(rAliasFilePath.stderr).toContain(
          "Deprecated alias 'legacy-cron-tool' -> 'cron-tool'",
        );

        // `info --path --file` parity
        const rInfoFile = await invokeCliCapture(
          ["info", "cron-tool", "--path", "--file", "references/stream-spec.md"],
          coreLayer,
        );
        expect(rInfoFile.status).toBe(0);
        expect(rInfoFile.stdout).toBe(nodePath.join(storeDir, "references", "stream-spec.md"));

        // Reject blank `--file ' '` and prevent cross-profile fallback when `--profile` is explicit
        const rBlankFile = await invokeCliCapture(
          ["info", "cron-tool", "--file", "   ", "--no-materialize", "--json"],
          coreLayer,
        );
        expect(rBlankFile.status).toBe(2);

        const rWrongProfileFile = await invokeCliCapture(
          [
            "info",
            "cron-tool",
            "--profile",
            "other",
            "--file",
            "references/stream-spec.md",
            "--json",
          ],
          coreLayer,
        );
        expect(rWrongProfileFile.status).toBe(2);
        expect(JSON.parse(rWrongProfileFile.stdout).error.tag).toBe("NotFoundError");

        // Rejects `..` traversal and missing files with exit code 2
        const rTraversal = await invokeCliCapture(
          ["path", "cron-tool", "../escape.txt", "--json"],
          coreLayer,
        );
        expect(rTraversal.status).toBe(2);
        expect(JSON.parse(rTraversal.stdout).ok).toBe(false);

        const rMissing = await invokeCliCapture(
          ["path", "cron-tool", "scripts/nonexistent.py", "--json"],
          coreLayer,
        );
        expect(rMissing.status).toBe(2);
        const missingJson = JSON.parse(rMissing.stdout);
        expect(missingJson.error.tag).toBe("NotFoundError");
        expect(missingJson.error.message).toContain("scripts/echo_env.py");

        const rAbsSubpath = await invokeCliCapture(
          ["path", "cron-tool", "/etc/passwd", "--json"],
          coreLayer,
        );
        expect(rAbsSubpath.status).toBe(2);

        const rInternalMeta = await invokeCliCapture(
          ["path", "cron-tool", ".ntn-manifest.json", "--json"],
          coreLayer,
        );
        expect(rInternalMeta.status).toBe(2);

        const rInternalNestedSegment = await invokeCliCapture(
          ["path", "cron-tool", ".ntn-internal/secret.json", "--json"],
          coreLayer,
        );
        expect(rInternalNestedSegment.status).toBe(2);

        // 2) `ntn-skills load <skill> <file...>` & MCP `skill_load({ name, files })`
        const rLoadPathOnlyFiles = await invokeCliCapture(
          ["load", "cron-tool", "references/stream-spec.md", "--path-only"],
          coreLayer,
        );
        expect(rLoadPathOnlyFiles.status).toBe(0);
        expect(rLoadPathOnlyFiles.stdout).toBe(
          nodePath.join(storeDir, "references", "stream-spec.md"),
        );

        // `load --path-only --json` succeeds on binary assets without reading/rejecting file contents
        const rLoadPathOnlyBinaryJson = await invokeCliCapture(
          ["load", "cron-tool", "assets/icon.bin", "--path-only", "--json"],
          coreLayer,
        );
        expect(rLoadPathOnlyBinaryJson.status).toBe(0);
        expect(JSON.parse(rLoadPathOnlyBinaryJson.stdout).paths).toEqual([
          nodePath.join(storeDir, "assets", "icon.bin"),
        ]);

        const rLoadWithRef = await invokeCliCapture(
          [
            "load",
            "cron-tool",
            "references/stream-spec.md",
            "SKILL.md",
            "references/stream-spec.md",
          ],
          coreLayer,
        );
        expect(rLoadWithRef.status).toBe(0);
        expect(rLoadWithRef.stdout).toContain('<skill-file path="references/stream-spec.md">');
        expect(rLoadWithRef.stdout).toContain("Always anchor dates in UTC+8.");

        const rLoadDirErr = await invokeCliCapture(
          ["load", "cron-tool", "references", "--json"],
          coreLayer,
        );
        expect(rLoadDirErr.status).toBe(2);
        expect(JSON.parse(rLoadDirErr.stdout).error.message).toContain("is a directory");

        const rLoadBinary = await invokeCliCapture(
          ["load", "cron-tool", "assets/icon.bin", "--json"],
          coreLayer,
        );
        expect(rLoadBinary.status).toBe(2);
        expect(JSON.parse(rLoadBinary.stdout).error.message).toContain("ntn-skills path");

        const mcpHandler = createMcpMessageHandler({
          version: "2.0.0-test",
          runCore,
        });
        const mcpRes = await mcpHandler({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "skill_load",
            arguments: {
              name: "cron-tool",
              files: ["references/stream-spec.md"],
            },
          },
        });
        const mcpText = (mcpRes?.result as any)?.content?.[0]?.text ?? "";
        expect(mcpText).toContain('<skill-file path="references/stream-spec.md">');
        expect(mcpText).toContain("Always anchor dates in UTC+8.");

        // 3) `ntn-skills run`: shorthand script resolution (`echo_env.py` -> `scripts/echo_env.py`), caller cwd preserved,
        //    verbatim passthrough of `--help` and `--json` AFTER <script>, and `--json` BEFORE <script> for structured CLI capture!
        const prevCwd = process.cwd();
        const realCallerCwd = await fsp.realpath(callerWorkDir);
        const prevNoBytecode = process.env.PYTHONDONTWRITEBYTECODE;
        const prevOuterReq = process.env.NTN_SKILL_REQUIRES_JSON;
        Reflect.deleteProperty(process.env, "PYTHONDONTWRITEBYTECODE");
        process.chdir(realCallerCwd);
        try {
          // `--json` BEFORE <script> enables structured CLI JSON output, while `--help` and `--json` AFTER <script> pass straight to Python!
          const rRunStructured = await invokeCliCapture(
            [
              "run",
              "--json",
              "cron-tool",
              "echo_env.py",
              "--",
              "--help",
              "--json",
              "--session-iso",
              "2026-12-17T01:50:51-06:00",
            ],
            coreLayer,
          );
          expect(rRunStructured.status).toBe(0);
          const runJson = JSON.parse(rRunStructured.stdout);
          expect(runJson.ok).toBe(true);
          expect(runJson.relativePath).toBe("scripts/echo_env.py");
          const scriptOut = JSON.parse(runJson.stdout.trim());
          expect(scriptOut.argv).toEqual([
            "--help",
            "--json",
            "--session-iso",
            "2026-12-17T01:50:51-06:00",
          ]);
          expect(await fsp.realpath(scriptOut.cwd)).toBe(realCallerCwd);
          expect(scriptOut.skillDir).toBe(realPinnedStoreDir);
          expect(scriptOut.skillName).toBe("cron-tool");
          expect(typeof scriptOut.requires["base-helper"]).toBe("string");
          expect(scriptOut.noBytecode).toBe("1");

          // Non-executable 0444 script without shebang runs via extension fallback (`plain_ext.py` -> `python3`)
          // AND `--json` placed AFTER <script> without `--` is NOT hijacked by ntn-skills!
          const rRunPlain = await invokeCliCapture(
            ["--json", "run", "cron-tool", "plain_ext.py", "--json", "--flag"],
            coreLayer,
          );
          expect(rRunPlain.status).toBe(0);
          const plainParsed = JSON.parse(rRunPlain.stdout);
          expect(plainParsed.stdout.trim()).toBe("PLAIN_EXT:--json|--flag");

          // 0444 script with `#!/usr/bin/env -S` shebang + explicit `--runner` override + directory target error
          const rRunShebang0444 = await invokeCliCapture(
            ["run", "--json", "cron-tool", "shebang_0444.custom", "a", "b"],
            coreLayer,
          );
          expect(rRunShebang0444.status).toBe(0);
          expect(JSON.parse(rRunShebang0444.stdout).stdout.trim()).toBe("SHEBANG_0444:1:a,b");

          // Separate boolean operand `--refresh false` before `<skill>` is not miscounted as positional
          const rRunRefreshFalse = await invokeCliCapture(
            ["run", "--json", "--refresh", "false", "cron-tool", "plain_ext.py", "after"],
            coreLayer,
          );
          expect(rRunRefreshFalse.status).toBe(0);
          expect(JSON.parse(rRunRefreshFalse.stdout).stdout.trim()).toBe("PLAIN_EXT:after");

          // 0555 extensionless Python script gets PYTHONDONTWRITEBYTECODE=1 AND does NOT inherit outer NTN_SKILL_REQUIRES_JSON
          process.env.NTN_SKILL_REQUIRES_JSON = '{"outer-leak":"/tmp/fake"}';
          const rRunExtless = await invokeCliCapture(
            ["run", "--json", "base-helper", "extless-py"],
            coreLayer,
          );
          expect(rRunExtless.status).toBe(0);
          const extlessOut = JSON.parse(JSON.parse(rRunExtless.stdout).stdout.trim());
          expect(extlessOut.noBytecode).toBe("1");
          expect(extlessOut.req).toBeNull();

          const rRunExplicitRunner = await invokeCliCapture(
            ["run", "--json", "--runner", "python3", "legacy-cron-tool", "plain_ext.py", "ok"],
            coreLayer,
          );
          expect(rRunExplicitRunner.status).toBe(0);
          expect(JSON.parse(rRunExplicitRunner.stdout).stdout.trim()).toBe("PLAIN_EXT:ok");
          expect(rRunExplicitRunner.stderr).toContain("Deprecated alias 'legacy-cron-tool'");

          const rRunDirErr = await invokeCliCapture(
            ["run", "--json", "cron-tool", "scripts"],
            coreLayer,
          );
          expect(rRunDirErr.status).toBe(2);
          expect(JSON.parse(rRunDirErr.stdout).error.message).toContain("is a directory");

          // Non-zero exit code propagates cleanly
          const rRunExit = await invokeCliCapture(
            ["run", "--json", "cron-tool", "echo_env.py", "--fail-code", "17"],
            coreLayer,
          );
          expect(rRunExit.status).toBe(17);
          expect(JSON.parse(rRunExit.stdout).ok).toBe(false);

          // Programmatic Effect fiber interruption + active-run snapshot lease protection during pruneStore
          const pidFile1 = nodePath.join(tmpRoot, "hold1.pid");
          const listenersBefore =
            process.listenerCount("SIGINT") + process.listenerCount("SIGTERM");
          const runFiber = Effect.runFork(
            runSkillScriptCommand({
              name: "cron-tool",
              script: "hold_pid.py",
              args: [pidFile1],
              captureOutput: true,
            }).pipe(Effect.provide(coreLayer)),
          );
          let childPid1 = 0;
          for (let attempt = 0; attempt < 100; attempt++) {
            const raw = await fsp.readFile(pidFile1, "utf8").catch(() => "");
            if (raw.trim()) {
              childPid1 = Number(raw.trim());
              break;
            }
            await new Promise((r) => setTimeout(r, 15));
          }
          expect(childPid1).toBeGreaterThan(0);

          // While `hold_pid.py` is running, active-run lease protects `storeDir` even if pruneStore runs with protectedDirs=[] and retentionDays=0!
          const prunedWhileRunning = await runCore(
            Effect.gen(function* () {
              const st = yield* StorePort;
              return yield* st.pruneStore({
                protectedDirs: [],
                minKeepVersions: 0,
                retentionDays: 0,
                nowMs: Date.now() + 10 * 86_400_000,
              });
            }),
          );
          expect(prunedWhileRunning).not.toContain(await fsp.realpath(storeDir));
          expect(await fsp.stat(storeDir).then((s) => s.isDirectory())).toBe(true);

          await Effect.runPromise(Fiber.interrupt(runFiber));
          const listenersAfter = process.listenerCount("SIGINT") + process.listenerCount("SIGTERM");
          expect(listenersAfter).toBe(listenersBefore);
          for (let attempt = 0; attempt < 60 && isProcessAlive(childPid1); attempt++) {
            await new Promise((r) => setTimeout(r, 15));
          }
          expect(isProcessAlive(childPid1)).toBe(false);
        } finally {
          if (prevNoBytecode === undefined)
            Reflect.deleteProperty(process.env, "PYTHONDONTWRITEBYTECODE");
          else process.env.PYTHONDONTWRITEBYTECODE = prevNoBytecode;
          if (prevOuterReq === undefined)
            Reflect.deleteProperty(process.env, "NTN_SKILL_REQUIRES_JSON");
          else process.env.NTN_SKILL_REQUIRES_JSON = prevOuterReq;
          process.chdir(prevCwd);
        }

        // Real `bin.ts` subprocess SIGTERM forwarding test: parent exits 143 and child is terminated cleanly (not orphaned)
        const pidFile2 = nodePath.join(tmpRoot, "hold2.pid");
        const binEntry = nodePath.resolve(import.meta.dir, "../src/bin.ts");
        const subProc = spawn(
          process.execPath,
          [binEntry, "run", "cron-tool", "hold_pid.py", pidFile2],
          {
            cwd: realCallerCwd,
            env: {
              ...process.env,
              NTN_SKILLS_HOME: homeDir,
              NTN_SKILLS_CONFIG: configPath,
              NTN_SKILLS_TEST_ONLY: "1",
              NTN_SKILLS_TEST_LIBRARY_ID: TEST_LIBRARY_ID,
            },
            stdio: "ignore",
          },
        );
        let childPid2 = 0;
        let subExitCode: number | null = null;
        try {
          for (let attempt = 0; attempt < 400; attempt++) {
            const raw = await fsp.readFile(pidFile2, "utf8").catch(() => "");
            if (raw.trim()) {
              childPid2 = Number(raw.trim());
              break;
            }
            await new Promise((r) => setTimeout(r, 20));
          }
          expect(childPid2).toBeGreaterThan(0);
          subExitCode = await new Promise<number | null>((resolve) => {
            subProc.once("close", (code) => resolve(code));
            subProc.kill("SIGTERM");
          });
        } finally {
          if (subProc.exitCode === null && subProc.signalCode === null) {
            subProc.kill("SIGKILL");
          }
        }
        expect(subExitCode).toBe(143);
        for (let attempt = 0; attempt < 60 && isProcessAlive(childPid2); attempt++) {
          await new Promise((r) => setTimeout(r, 15));
        }
        expect(isProcessAlive(childPid2)).toBe(false);

        // 4) `doctor` & `pack` report `path_portability` / `[hardcoded_store_path]` warning (without failing `doctor.ok`),
        //    and ignore auto-injected `Requires: base-helper=/.../store/...` once body hardcoded path is removed!
        const rDocWarn = await invokeCliCapture(["doctor", "--json"], coreLayer);
        const docWarnJson = JSON.parse(rDocWarn.stdout);
        expect(docWarnJson.ok).toBe(true);
        const portCheckWarn = docWarnJson.checks.find((c: any) => c.name === "path_portability");
        expect(portCheckWarn?.status).toBe("warn");
        expect(portCheckWarn?.detail).toContain("cron-tool");

        const packOutPath = nodePath.join(tmpRoot, "cron-tool.zip");
        const rPackWarn = await invokeCliCapture(
          ["pack", "cron-tool", "--out", packOutPath, "--json"],
          coreLayer,
        );
        expect(rPackWarn.status).toBe(0);
        expect(JSON.parse(rPackWarn.stdout).warnings?.[0]).toContain("[hardcoded_store_path]");

        // Clean up hardcoded path via `edit -> push` and verify `path_portability` turns `pass`
        const rEdit = await invokeCliCapture(["edit", "cron-tool"], coreLayer);
        expect(rEdit.status).toBe(0);
        const workdir = rEdit.stdout.trim();
        await fsp.writeFile(
          nodePath.join(workdir, "SKILL.md"),
          [
            "---",
            'name: "cron-tool"',
            'description: "Cron helper with bundled scripts"',
            "---",
            "# Cron Tool",
            "",
            "Clean portable invocation: ntn-skills run cron-tool echo_env.py -- --session-iso <ISO>",
            "",
          ].join("\n"),
          "utf8",
        );
        const rPushClean = await invokeCliCapture(["push", workdir, "--json"], coreLayer);
        expect(rPushClean.status).toBe(0);
        expect(JSON.parse(rPushClean.stdout).warnings).toEqual([]);

        const rDocPass = await invokeCliCapture(["doctor", "--json"], coreLayer);
        const portCheckPass = JSON.parse(rDocPass.stdout).checks.find(
          (c: any) => c.name === "path_portability",
        );
        expect(portCheckPass?.status).toBe("pass");

        // `--with-requires` pack scans required dependency skills for hardcoded store paths too
        const rEditDep = await invokeCliCapture(["edit", "base-helper"], coreLayer);
        expect(rEditDep.status).toBe(0);
        const depWorkdir = rEditDep.stdout.trim();
        await fsp.writeFile(
          nodePath.join(depWorkdir, "SKILL.md"),
          '---\nname: "base-helper"\ndescription: "Base dependency skill"\n---\n# Base Helper\nBad path: ~/.local/share/ntn-skills/by-name/base-helper/SKILL.md\n',
          "utf8",
        );
        const rPushDep = await invokeCliCapture(["push", depWorkdir, "--json"], coreLayer);
        expect(rPushDep.status).toBe(0);
        expect(JSON.parse(rPushDep.stdout).warnings?.[0]).toContain("SKILL.md:6");

        const packWithReqPath = nodePath.join(tmpRoot, "cron-tool-with-req.zip");
        const rPackWithReq = await invokeCliCapture(
          ["pack", "cron-tool", "--with-requires", "--out", packWithReqPath, "--json"],
          coreLayer,
        );
        expect(rPackWithReq.status).toBe(0);
        expect(JSON.parse(rPackWithReq.stdout).warnings?.[0]).toContain("base-helper");
      } finally {
        await cleanupSandboxTrashBucket(tmpRoot);
        await removeInternalCachePath(tmpRoot);
      }
    });
  });

  test("2. pure unit coverage for shebang/extension parsers, subpath normalizer, and portability exemptions", async () => {
    // Verify in-tree symlink pointing to `.ntn-manifest.json` is blocked by resolveSkillSubpathWithinDir
    const symTmp = await fsp.mkdtemp(nodePath.join(os.tmpdir(), "ntn-sym-meta-"));
    try {
      await fsp.mkdir(nodePath.join(symTmp, "docs"), { recursive: true });
      await fsp.writeFile(nodePath.join(symTmp, ".ntn-manifest.json"), '{"secret":1}', "utf8");
      await fsp.symlink("../.ntn-manifest.json", nodePath.join(symTmp, "docs", "leak.json"));
      const leakRes = await Effect.runPromise(
        Effect.result(
          resolveSkillSubpathWithinDir({
            storeDir: symTmp,
            qualifiedName: "demo",
            subpath: "docs/leak.json",
          }),
        ),
      );
      expect(leakRes._tag).toBe("Failure");
    } finally {
      await removeInternalCachePath(symTmp);
    }

    expect(parseShebangInvocation("#!/bin/sh\necho hi")).toEqual({
      command: "/bin/sh",
      prefixArgs: [],
    });
    expect(
      parseShebangInvocation("#!/usr/bin/env -S -i -u OLD_KEY FOO=bar -- python3 -u\nprint(1)"),
    ).toEqual({
      command: "python3",
      prefixArgs: ["-u"],
      env: { FOO: "bar" },
      unsetEnv: ["OLD_KEY"],
      clearEnv: true,
    });
    expect(parseShebangInvocation("#!/usr/bin/python3 -u\nprint(1)")).toEqual({
      command: "/usr/bin/python3",
      prefixArgs: ["-u"],
    });
    expect(parseShebangInvocation("no shebang")).toBeNull();

    expect(inferInterpreterByExtension("a.sh")?.command).toBe("sh");
    expect(inferInterpreterByExtension("a.bash")?.command).toBe("bash");
    expect(inferInterpreterByExtension("a.zsh")?.command).toBe("zsh");
    expect(inferInterpreterByExtension("a.ts")?.command).toBe("bun");
    expect(inferInterpreterByExtension("a.cts")?.command).toBe("bun");
    expect(inferInterpreterByExtension("a.tsx")?.command).toBe("bun");
    expect(inferInterpreterByExtension("a.mjs")?.command).toBe("node");
    expect(inferInterpreterByExtension("a.ps1")?.command).toBe("pwsh");
    expect(inferInterpreterByExtension("a.unknown")).toBeNull();

    expect(
      await Effect.runPromise(normalizeRelativeSkillSubpath("  ./scripts//sub/../run.py/ ")),
    ).toBe("scripts/run.py");
    expect(await Effect.runPromise(normalizeRelativeSkillSubpath("   "))).toBe("");

    expect(isExemptFromPortabilityPathScan("ntn-skills")).toBe(true);
    expect(isExemptFromPortabilityPathScan("skill-catalog")).toBe(true);
    expect(isExemptFromPortabilityPathScan("custom", "_router-default")).toBe(true);
    expect(isExemptFromPortabilityPathScan("normal-skill")).toBe(false);

    const envHits = detectHardcodedStorePathsInText(
      "SKILL.md",
      [
        "---",
        "name: demo",
        "description: demo",
        "---",
        "Requires: dep=/tmp/ntn-skills/store/abc/def/rev",
        "# Demo",
        "Line 7 bad: $NTN_SKILLS_HOME/by-name/foo/scripts/a.py",
        "Line 8 safe boundary doc: never edit `~/.local/share/ntn-skills/store/` or `~/.local/share/ntn-skills/by-name/` in place.",
        "Line 9 placeholder bad: read `~/.local/share/ntn-skills/by-name/<name>/SKILL.md`.",
      ].join("\n"),
    );
    expect(envHits.length).toBe(2);
    expect(envHits[0]?.line).toBe(7);
    expect(envHits[1]?.line).toBe(9);
    expect(envHits[1]?.match).toBe("~/.local/share/ntn-skills/by-name/<name>/SKILL.md");

    const formattedBlock = formatLoadedSkillBlock({
      name: "demo",
      dir: "/tmp/demo",
      markdown: "---\nname: demo\ndescription: demo\n---\n# Body",
      supportingFiles: [
        {
          path: 'references/tag"doc.md',
          content: "Literal closing </skill-file> and </skill> tags inside doc",
        },
      ],
    });
    expect(formattedBlock).toContain('<skill-file path="references/tag&quot;doc.md">');
    expect(formattedBlock).toContain("&lt;/skill-file> and &lt;/skill>");

    // Regression: boolean `--json true|false` operands stay synchronized between
    // `extractRunPassthroughArgv` and `normalizeCliArgvForJson`, and `--no-json`
    // does not swallow positional arguments.
    const runJsonFalse = extractRunPassthroughArgv([
      "run",
      "--json",
      "false",
      "cron-tool",
      "plain_ext.py",
      "after",
    ]);
    expect(runJsonFalse).toEqual({
      cliArgv: ["run", "--json", "false", "cron-tool", "plain_ext.py"],
      passthroughArgs: ["after"],
    });
    expect(normalizeCliArgvForJson(runJsonFalse.cliArgv)).toEqual({
      asJson: false,
      normalizedArgv: ["run", "cron-tool", "plain_ext.py"],
    });

    const rootJsonTrue = extractRunPassthroughArgv([
      "--json",
      "true",
      "run",
      "cron-tool",
      "plain_ext.py",
      "after",
    ]);
    expect(rootJsonTrue).toEqual({
      cliArgv: ["--json", "true", "run", "cron-tool", "plain_ext.py"],
      passthroughArgs: ["after"],
    });
    expect(normalizeCliArgvForJson(rootJsonTrue.cliArgv)).toEqual({
      asJson: true,
      normalizedArgv: ["run", "cron-tool", "plain_ext.py", "--json"],
    });

    const runNoJson = extractRunPassthroughArgv([
      "run",
      "--no-json",
      "cron-tool",
      "plain_ext.py",
      "after",
    ]);
    expect(runNoJson).toEqual({
      cliArgv: ["run", "--no-json", "cron-tool", "plain_ext.py"],
      passthroughArgs: ["after"],
    });
    expect(normalizeCliArgvForJson(runNoJson.cliArgv)).toEqual({
      asJson: false,
      normalizedArgv: ["run", "cron-tool", "plain_ext.py"],
    });
  });

  test("3. Wave 1A (AH-1685): displayDir 4-tier priority, self-describing SkillPacket, find file counts, deterministic run inference, stdin detach/--stdin, and hidden legacy flags", async () => {
    await withProcessEnvLock(async () => {
      const tmpRoot = await fsp.mkdtemp(nodePath.join(os.tmpdir(), "ntn-wave1a-ux-"));
      const homeDir = nodePath.join(tmpRoot, "home");
      const configPath = nodePath.join(tmpRoot, "config.json");
      const exportDir = nodePath.join(tmpRoot, "export-agents");
      const prevHome = process.env.NTN_SKILLS_HOME;
      const prevCfg = process.env.NTN_SKILLS_CONFIG;
      process.env.NTN_SKILLS_HOME = homeDir;
      process.env.NTN_SKILLS_CONFIG = configPath;

      try {
        const twin = new WireNotionTransportTwin();
        twin.seedRootPage(TEST_LIBRARY_ID);
        const coreLayer = twin.makeCoreWireLayer({
          homeDir,
          configPath,
          notionToken: "ntn_wave1a_tok",
          fakeUpstream: new FakeUpstreamBackend(),
        });
        const runCore = <A, E>(eff: Effect.Effect<A, E, any>) =>
          Effect.runPromise(eff.pipe(Effect.provide(coreLayer)));

        await runCore(
          initLibraryCommand({
            rootPageId: TEST_LIBRARY_ID,
            exportDirs: [exportDir],
            profiles: ["default"],
          }),
        );

        // 1) Single-file `always` skill -> displayDir resolves to exportDir/<slug>, 0 extra Files:/Entrypoints: lines
        const singleSrc = nodePath.join(tmpRoot, "src-single");
        await fsp.mkdir(singleSrc, { recursive: true });
        await fsp.writeFile(
          nodePath.join(singleSrc, "SKILL.md"),
          '---\nname: "always-doc"\ndescription: "Pure markdown guide"\n---\n# Always Doc\nKeep `${SKILL_DIR}` literal.\n',
          "utf8",
        );
        await runCore(
          createNewSkillCommand({ dir: singleSrc, visibility: "always", adopt: false }),
        );

        // 2) Multi-file `discoverable` skill with canonical `src/cli.py` + helper + stdin reader -> displayDir resolves to by-name/<slug>
        const multiSrc = nodePath.join(tmpRoot, "src-multi");
        await fsp.mkdir(nodePath.join(multiSrc, "src"), { recursive: true });
        await fsp.mkdir(nodePath.join(multiSrc, "scripts"), { recursive: true });
        await fsp.mkdir(nodePath.join(multiSrc, "tests"), { recursive: true });
        await fsp.writeFile(
          nodePath.join(multiSrc, "SKILL.md"),
          '---\nname: "multi-canon"\ndescription: "Canonical CLI entrypoint skill"\n---\n# Multi Canon\n',
          "utf8",
        );
        await fsp.writeFile(
          nodePath.join(multiSrc, "src/cli.py"),
          [
            "import json, os, sys",
            "data = sys.stdin.read() if '--read-stdin' in sys.argv else ''",
            "print(json.dumps({",
            "  'skill_dir': os.environ.get('SKILL_DIR'),",
            "  'ntn_skill_dir': os.environ.get('NTN_SKILL_DIR'),",
            "  'pycache': os.environ.get('PYTHONPYCACHEPREFIX'),",
            "  'nobyte': os.environ.get('PYTHONDONTWRITEBYTECODE'),",
            "  'stdin': data,",
            "  'args': sys.argv[1:],",
            "}))",
          ].join("\n"),
          "utf8",
        );
        await fsp.writeFile(
          nodePath.join(multiSrc, "scripts/helper.py"),
          "print('helper')\n",
          "utf8",
        );
        await fsp.writeFile(
          nodePath.join(multiSrc, "tests/test_cli.py"),
          "print('ignored test')\n",
          "utf8",
        );
        await runCore(
          createNewSkillCommand({ dir: multiSrc, visibility: "discoverable", adopt: false }),
        );

        // 3) Ambiguous multi-script skill (`scripts/a.py` + `scripts/b.py`) + package.json#bin skill
        const ambigSrc = nodePath.join(tmpRoot, "src-ambig");
        await fsp.mkdir(nodePath.join(ambigSrc, "scripts"), { recursive: true });
        await fsp.writeFile(
          nodePath.join(ambigSrc, "SKILL.md"),
          '---\nname: "ambig-tool"\ndescription: "Two scripts"\n---\n# Ambig\n',
          "utf8",
        );
        await fsp.writeFile(nodePath.join(ambigSrc, "scripts/a.py"), "print('A')\n", "utf8");
        await fsp.writeFile(nodePath.join(ambigSrc, "scripts/b.py"), "print('B')\n", "utf8");
        await runCore(
          createNewSkillCommand({ dir: ambigSrc, visibility: "discoverable", adopt: false }),
        );

        const binPkgSrc = nodePath.join(tmpRoot, "src-pkgbin");
        await fsp.mkdir(nodePath.join(binPkgSrc, "tools"), { recursive: true });
        await fsp.writeFile(
          nodePath.join(binPkgSrc, "SKILL.md"),
          '---\nname: "pkg-bin-tool"\ndescription: "Package bin entrypoint"\n---\n# PkgBin\n',
          "utf8",
        );
        await fsp.writeFile(
          nodePath.join(binPkgSrc, "package.json"),
          JSON.stringify({ name: "pkg-bin-tool", bin: "./tools/entry.js" }),
          "utf8",
        );
        await fsp.writeFile(
          nodePath.join(binPkgSrc, "tools/entry.js"),
          "console.log('PKGBIN:' + process.argv.slice(2).join(','));\n",
          "utf8",
        );
        await fsp.writeFile(
          nodePath.join(binPkgSrc, "tools/other.js"),
          "console.log('OTHER');\n",
          "utf8",
        );
        await runCore(
          createNewSkillCommand({ dir: binPkgSrc, visibility: "discoverable", adopt: false }),
        );

        // Verify 4-tier displayDir & SkillPacket formatting
        const loadAlways = await invokeCliCapture(["load", "always-doc"], coreLayer);
        expect(loadAlways.status).toBe(0);
        expect(loadAlways.stdout).toContain(`path="${nodePath.join(exportDir, "always-doc")}"`);
        expect(loadAlways.stdout).not.toContain("/store/");
        expect(loadAlways.stdout).not.toContain("Files:");
        expect(loadAlways.stdout).not.toContain("Read-only snapshot");
        expect(loadAlways.stdout).toContain("Keep `${SKILL_DIR}` literal.");

        const loadMulti = await invokeCliCapture(["load", "multi-canon"], coreLayer);
        expect(loadMulti.status).toBe(0);
        expect(loadMulti.stdout).toContain(
          `path="${nodePath.join(homeDir, "by-name", "multi-canon")}"`,
        );
        expect(loadMulti.stdout).not.toContain("/store/");
        expect(loadMulti.stdout).toContain("Files:");
        expect(loadMulti.stdout).toContain(
          'Entrypoints: ntn-skills run "multi-canon" (runs src/cli.py)',
        );

        // `find` shows `[N files, M scripts]` badge for multi-file skills and 0 badge for single-file skills
        const findOut = await invokeCliCapture(["find"], coreLayer);
        expect(findOut.status).toBe(0);
        expect(findOut.stdout).toContain("multi-canon [3 files, 2 scripts]");
        expect(findOut.stdout).not.toContain("always-doc [");

        // Hidden flags are omitted from `--help` while continuing to work silently and returning logical displayDir
        const loadHelp = await invokeCliCapture(["load", "--help"], coreLayer);
        expect(loadHelp.stdout).not.toContain("--path-only");
        const infoHelp = await invokeCliCapture(["info", "--help"], coreLayer);
        expect(infoHelp.stdout).not.toContain("--file");

        const hiddenPathOnly = await invokeCliCapture(
          ["load", "always-doc", "--path-only"],
          coreLayer,
        );
        expect(hiddenPathOnly.status).toBe(0);
        expect(hiddenPathOnly.stdout).toBe(nodePath.join(exportDir, "always-doc"));

        // Deterministic `run` without `<script>`: canonical `src/cli.py` + `package.json#bin` + non-TTY stdin detached by default!
        const runCanon = await invokeCliCapture(
          ["run", "--json", "multi-canon", "--", "--read-stdin", "--ok"],
          coreLayer,
        );
        expect(runCanon.status).toBe(0);
        const canonEnv = JSON.parse(JSON.parse(runCanon.stdout).stdout.trim());
        expect(canonEnv.skill_dir).toBe(canonEnv.ntn_skill_dir);
        expect(canonEnv.skill_dir).toContain("/store/");
        expect(canonEnv.nobyte).toBe("1");
        expect(typeof canonEnv.pycache).toBe("string");
        expect(canonEnv.stdin).toBe("");
        expect(canonEnv.args).toEqual(["--read-stdin", "--ok"]);

        const runPkgBin = await invokeCliCapture(
          ["run", "--json", "pkg-bin-tool", "--", "x", "y"],
          coreLayer,
        );
        expect(runPkgBin.status).toBe(0);
        expect(JSON.parse(runPkgBin.stdout).stdout.trim()).toBe("PKGBIN:x,y");

        // 0-script and ambiguous >1-script errors return exit code 2 with Entrypoints menu
        const runNoScript = await invokeCliCapture(["run", "--json", "always-doc"], coreLayer);
        expect(runNoScript.status).toBe(2);
        expect(JSON.parse(runNoScript.stdout).error.message).toContain("no runnable script");

        const runAmbig = await invokeCliCapture(["run", "--json", "ambig-tool"], coreLayer);
        expect(runAmbig.status).toBe(2);
        const ambigErr = JSON.parse(runAmbig.stdout).error;
        expect(ambigErr.details).toEqual(["scripts/a.py", "scripts/b.py"]);
      } finally {
        if (prevHome === undefined) Reflect.deleteProperty(process.env, "NTN_SKILLS_HOME");
        else process.env.NTN_SKILLS_HOME = prevHome;
        if (prevCfg === undefined) Reflect.deleteProperty(process.env, "NTN_SKILLS_CONFIG");
        else process.env.NTN_SKILLS_CONFIG = prevCfg;
        await removeInternalCachePath(tmpRoot).catch(() => undefined);
      }
    });
  });

  test("4. v2.14.1 (AH-1689): adaptive interpreter cascade (bun->node TS, node->bun JS, python3->python), same-name entrypoint tie-breaker, test/demo/bundle filtering, and extensionless shebang discovery", async () => {
    // 4a. Pure unit assertions for Node TS version matrix & Bun-specific API detector
    expect(parseNodeVersionTypeScriptSupport("v24.23.0")).toEqual({
      supported: true,
      extraArgs: [],
      version: "v24.23.0",
    });
    expect(parseNodeVersionTypeScriptSupport("v23.6.0")).toEqual({
      supported: true,
      extraArgs: [],
      version: "v23.6.0",
    });
    expect(parseNodeVersionTypeScriptSupport("v23.5.1")).toEqual({
      supported: true,
      extraArgs: ["--experimental-strip-types"],
      version: "v23.5.1",
    });
    expect(parseNodeVersionTypeScriptSupport("v22.18.0")).toEqual({
      supported: true,
      extraArgs: [],
      version: "v22.18.0",
    });
    expect(parseNodeVersionTypeScriptSupport("22.12.0")).toEqual({
      supported: true,
      extraArgs: ["--experimental-strip-types"],
      version: "v22.12.0",
    });
    expect(parseNodeVersionTypeScriptSupport("v22.5.9").supported).toBe(false);
    expect(parseNodeVersionTypeScriptSupport("v20.11.0").supported).toBe(false);
    expect(parseNodeVersionTypeScriptSupport("not-a-version")).toEqual({
      supported: false,
      extraArgs: [],
      version: "not-a-version",
    });

    expect(detectBunSpecificRuntimeUsage("const s = Bun.serve({ port: 0 });")).toBe(true);
    expect(detectBunSpecificRuntimeUsage('import { Database } from "bun:sqlite";')).toBe(true);
    expect(detectBunSpecificRuntimeUsage('const b = require("bun");')).toBe(true);
    expect(detectBunSpecificRuntimeUsage("console.log(import.meta.dir);")).toBe(true);
    expect(
      detectBunSpecificRuntimeUsage(
        'import * as fs from "node:fs"; console.log(import.meta.dirname, Boolean(fs));',
      ),
    ).toBe(false);

    // 4b. Candidate filtering & same-name entrypoint disambiguation
    expect(
      isRunnableSkillFileCandidate({ path: "scripts/check-layout.test.mjs", executable: false }),
    ).toBe(false);
    expect(isRunnableSkillFileCandidate({ path: "scripts/foo.spec.mts", executable: false })).toBe(
      false,
    );
    expect(isRunnableSkillFileCandidate({ path: "scripts/audio_test.py", executable: false })).toBe(
      false,
    );
    expect(isRunnableSkillFileCandidate({ path: "scripts/__init__.py", executable: false })).toBe(
      false,
    );
    expect(isRunnableSkillFileCandidate({ path: "scripts/conftest.py", executable: false })).toBe(
      false,
    );
    expect(isRunnableSkillFileCandidate({ path: "scripts/types.d.mts", executable: false })).toBe(
      false,
    );
    expect(
      isRunnableSkillFileCandidate({ path: "demo/assets/three.core.min.js", executable: false }),
    ).toBe(false);
    expect(
      isRunnableSkillFileCandidate({ path: "scripts/assets/bundle.js", executable: false }),
    ).toBe(false);
    expect(isRunnableSkillFileCandidate({ path: "scripts/bundle.min.js", executable: false })).toBe(
      false,
    );
    expect(isRunnableSkillFileCandidate({ path: "scripts/spec.tla", executable: true })).toBe(
      false,
    );
    expect(isRunnableSkillFileCandidate({ path: "scripts/extless-cli", executable: false })).toBe(
      false,
    );
    expect(
      isRunnableSkillFileCandidate({
        path: "scripts/extless-cli",
        executable: false,
        hasShebang: true,
      }),
    ).toBe(true);
    expect(isRunnableSkillFileCandidate({ path: "scripts/view.tsx", executable: false })).toBe(
      true,
    );
    expect(isRunnableSkillFileCandidate({ path: "scripts/entry.cts", executable: false })).toBe(
      true,
    );

    // Same-name tie-breaker (hyphenated & underscore & root fallback, plus dual-extension ambiguity guard)
    const sameNameRes = inferSkillEntrypointFromFiles({
      skillName: "demo-scraper",
      files: [
        { path: "scripts/broker.js", sizeBytes: 100, executable: false },
        { path: "scripts/driver.js", sizeBytes: 100, executable: false },
        { path: "scripts/demo-scraper.js", sizeBytes: 200, executable: false },
        { path: "scripts/demo-scraper.test.mjs", sizeBytes: 80, executable: false },
        { path: "demo/assets/three.min.js", sizeBytes: 500, executable: false },
      ],
    });
    expect(sameNameRes).toEqual({
      kind: "single",
      defaultScript: "scripts/demo-scraper.js",
      candidates: ["scripts/broker.js", "scripts/demo-scraper.js", "scripts/driver.js"],
    });

    const snakeNameRes = inferSkillEntrypointFromFiles({
      skillName: "arm-helper",
      files: [
        { path: "scripts/util.py", sizeBytes: 50, executable: false },
        { path: "scripts/arm_helper.py", sizeBytes: 150, executable: false },
      ],
    });
    expect(snakeNameRes.kind).toBe("single");
    expect(snakeNameRes.defaultScript).toBe("scripts/arm_helper.py");

    const rootSameNameRes = inferSkillEntrypointFromFiles({
      skillName: "root-cli",
      files: [
        { path: "root-cli.py", sizeBytes: 120, executable: false },
        { path: "scripts/helper.py", sizeBytes: 80, executable: false },
      ],
    });
    expect(rootSameNameRes.kind).toBe("single");
    expect(rootSameNameRes.defaultScript).toBe("root-cli.py");

    const dualSameNameAmbig = inferSkillEntrypointFromFiles({
      skillName: "render-tool",
      files: [
        { path: "scripts/render_tool.py", sizeBytes: 120, executable: false },
        { path: "scripts/render_tool.sh", sizeBytes: 80, executable: true },
      ],
    });
    expect(dualSameNameAmbig.kind).toBe("ambiguous");

    // P2-3 & P2-4 regressions: nested `scripts/fixtures/*` rejected in `packageJsonBin`, and `scripts/cli.cjs` wins canonical tie-break
    const nestedFixtureBinRes = inferSkillEntrypointFromFiles({
      skillName: "cjs-canon",
      packageJsonBin: "scripts/fixtures/mock.js",
      files: [
        { path: "scripts/fixtures/mock.js", sizeBytes: 50, executable: true },
        { path: "scripts/helper.cjs", sizeBytes: 60, executable: false },
        { path: "scripts/cli.cjs", sizeBytes: 90, executable: false },
      ],
    });
    expect(nestedFixtureBinRes).toEqual({
      kind: "single",
      defaultScript: "scripts/cli.cjs",
      candidates: ["scripts/cli.cjs", "scripts/helper.cjs"],
    });

    // 4c. End-to-end PATH-isolated execution & extensionless shebang discovery
    await withProcessEnvLock(async () => {
      const tmpRoot = await fsp.mkdtemp(nodePath.join(os.tmpdir(), "ntn-ah1689-"));
      const homeDir = nodePath.join(tmpRoot, "home");
      const configPath = nodePath.join(tmpRoot, "config.json");
      const exportDir = nodePath.join(tmpRoot, "export-agents");
      const prevHome = process.env.NTN_SKILLS_HOME;
      const prevCfg = process.env.NTN_SKILLS_CONFIG;
      const prevPath = process.env.PATH ?? "";
      process.env.NTN_SKILLS_HOME = homeDir;
      process.env.NTN_SKILLS_CONFIG = configPath;

      try {
        // Verify resolveExecutableInPath skips directories named like binaries & handles Windows PATHEXT
        const pathDirA = nodePath.join(tmpRoot, "path-a");
        const pathDirB = nodePath.join(tmpRoot, "path-b");
        await fsp.mkdir(nodePath.join(pathDirA, "bun"), { recursive: true });
        await fsp.mkdir(pathDirB, { recursive: true });
        const fakeBunFile = nodePath.join(pathDirB, "bun");
        await fsp.writeFile(fakeBunFile, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
        expect(resolveExecutableInPath("bun", `${pathDirA}:${pathDirB}`, "darwin")).toBe(
          fakeBunFile,
        );
        // P2-2 regression: relative PATH entries (`.` / `./rel`) and relative command paths (`./bun`) are ignored
        expect(resolveExecutableInPath("bun", `.:./rel:${pathDirA}`, "darwin")).toBeNull();
        expect(resolveExecutableInPath("./bun", pathDirB, "darwin")).toBeNull();
        const winDir = nodePath.join(tmpRoot, "win-bin");
        await fsp.mkdir(winDir, { recursive: true });
        const fakePwshExe = nodePath.join(winDir, "pwsh.exe");
        await fsp.writeFile(fakePwshExe, "stub", "utf8");
        expect(resolveExecutableInPath("pwsh", winDir, "win32", ".COM;.EXE;.CMD")).toBe(
          fakePwshExe,
        );

        const realNode = resolveExecutableInPath("node", prevPath);
        const realBun = resolveExecutableInPath("bun", prevPath);
        const realSh = resolveExecutableInPath("sh", prevPath) ?? "/bin/sh";
        expect(realNode).not.toBeNull();
        expect(realBun).not.toBeNull();

        const twin = new WireNotionTransportTwin();
        twin.seedRootPage(TEST_LIBRARY_ID);
        const coreLayer = twin.makeCoreWireLayer({
          homeDir,
          configPath,
          notionToken: "ntn_ah1689_tok",
          fakeUpstream: new FakeUpstreamBackend(),
        });
        const runCore = <A, E>(eff: Effect.Effect<A, E, any>) =>
          Effect.runPromise(eff.pipe(Effect.provide(coreLayer)));

        await runCore(
          initLibraryCommand({
            rootPageId: TEST_LIBRARY_ID,
            exportDirs: [exportDir],
            profiles: ["default"],
          }),
        );

        // Create skill with:
        // 1) portable TS script (`#!/usr/bin/env bun` + `+x` + TS type annotations)
        // 2) Bun-API TS script (`Bun.version`)
        // 3) JS script (`#!/usr/bin/env node`)
        // 4) Python script (`#!/nonexistent/python3 -u`)
        // 5) TSX script (`scripts/view.tsx`)
        const polySrc = nodePath.join(tmpRoot, "src-poly");
        await fsp.mkdir(nodePath.join(polySrc, "scripts"), { recursive: true });
        await fsp.writeFile(
          nodePath.join(polySrc, "SKILL.md"),
          '---\nname: "poly-runner"\ndescription: "Adaptive runtime cascade fixture"\n---\n# Poly\n',
          "utf8",
        );
        await fsp.writeFile(
          nodePath.join(polySrc, "scripts/portable.ts"),
          '#!/usr/bin/env bun\nconst label: string = "NODE_TS_OK";\nconsole.log(label, process.argv.slice(2).join(","));\n',
          { mode: 0o755 },
        );
        await fsp.writeFile(
          nodePath.join(polySrc, "scripts/bun-api.ts"),
          "#!/usr/bin/env bun\nconsole.log(Bun.version, import.meta.dir);\n",
          { mode: 0o755 },
        );
        await fsp.writeFile(
          nodePath.join(polySrc, "scripts/mjs-tool.mjs"),
          '#!/usr/bin/env node\nconsole.log("BUN_JS_OK", process.argv.slice(2).join(","));\n',
          { mode: 0o755 },
        );
        await fsp.writeFile(
          nodePath.join(polySrc, "scripts/py-job.py"),
          '#!/nonexistent/python3 -u\nimport sys\nprint("PY_FALLBACK_OK", ",".join(sys.argv[1:]))\n',
          { mode: 0o755 },
        );
        await fsp.writeFile(
          nodePath.join(polySrc, "scripts/view.tsx"),
          'console.log("tsx");\n',
          "utf8",
        );
        await fsp.writeFile(
          nodePath.join(polySrc, "scripts/env-i.mjs"),
          '#!/usr/bin/env -S -i node\nconsole.log("ENV_I_OK", process.env.SECRET_OUTER ?? "CLEARED", Boolean(process.env.SKILL_DIR));\n',
          { mode: 0o755 },
        );
        await fsp.writeFile(
          nodePath.join(polySrc, "scripts/bash-flags.bash"),
          '#!/nonexistent/bash -eu\necho "BASH_EU:$-"\n',
          { mode: 0o755 },
        );
        await runCore(
          createNewSkillCommand({ dir: polySrc, visibility: "discoverable", adopt: false }),
        );

        // Create skill with extensionless non-+x shebang script (`0644`)
        const extlessSrc = nodePath.join(tmpRoot, "src-extless");
        await fsp.mkdir(nodePath.join(extlessSrc, "scripts"), { recursive: true });
        await fsp.writeFile(
          nodePath.join(extlessSrc, "SKILL.md"),
          '---\nname: "extless-tool"\ndescription: "Extensionless non-exec shebang script"\n---\n# Extless\n',
          "utf8",
        );
        const extlessScript = nodePath.join(extlessSrc, "scripts/extless-cli");
        await fsp.writeFile(extlessScript, `#!/bin/sh\necho "EXTLESS_OK:$1"\n`, { mode: 0o644 });
        await fsp.chmod(extlessScript, 0o644);
        const invCheck = await collectSkillPacketInventory(extlessSrc, "extless-tool");
        expect(invCheck.entrypointResolution).toEqual({
          kind: "single",
          defaultScript: "scripts/extless-cli",
          candidates: ["scripts/extless-cli"],
        });
        await runCore(
          createNewSkillCommand({ dir: extlessSrc, visibility: "discoverable", adopt: false }),
        );

        const runExtless = await invokeCliCapture(
          ["run", "--json", "extless-tool", "--", "hello"],
          coreLayer,
        );
        expect(runExtless.status).toBe(0);
        expect(JSON.parse(runExtless.stdout).stdout.trim()).toBe("EXTLESS_OK:hello");

        // (A) Node-only PATH (no `bun`): `portable.ts` (`#!/usr/bin/env bun` + `+x`) succeeds via `node`!
        const nodeOnlyBin = nodePath.join(tmpRoot, "node-only-bin");
        await fsp.mkdir(nodeOnlyBin, { recursive: true });
        await fsp.symlink(realNode!, nodePath.join(nodeOnlyBin, "node"));
        await fsp.symlink(realSh, nodePath.join(nodeOnlyBin, "sh"));
        process.env.PATH = nodeOnlyBin;

        const resNodeTs = await runCore(
          runSkillScriptCommand({
            name: "poly-runner",
            script: "scripts/portable.ts",
            args: ["a1", "a2"],
            captureOutput: true,
          }),
        );
        expect(resNodeTs.exitCode).toBe(0);
        expect(resNodeTs.stdout?.trim()).toBe("NODE_TS_OK a1,a2");

        // `bun-api.ts` under Node fallback fails and appends clear Bun-specific runtime API hint
        const resBunApiOnNode = await runCore(
          runSkillScriptCommand({
            name: "poly-runner",
            script: "scripts/bun-api.ts",
            captureOutput: true,
          }),
        );
        expect(resBunApiOnNode.exitCode).not.toBe(0);
        expect(resBunApiOnNode.stderr).toContain("Bun-specific runtime APIs");

        // `.tsx` without `bun` fails with explicit JSX/.tsx explanation
        const resTsxNoBun = await Effect.runPromise(
          Effect.result(
            runSkillScriptCommand({
              name: "poly-runner",
              script: "scripts/view.tsx",
              captureOutput: true,
            }).pipe(Effect.provide(coreLayer)),
          ),
        );
        expect(resTsxNoBun._tag).toBe("Failure");
        if (resTsxNoBun._tag === "Failure") {
          expect(resTsxNoBun.failure.message).toContain("JSX/.tsx");
        }

        // (B) Simulated Node v22.12.0 wrapper injects `--experimental-strip-types`, and Node v20.11.0 rejects cleanly
        const node22Bin = nodePath.join(tmpRoot, "node22-bin");
        await fsp.mkdir(node22Bin, { recursive: true });
        const node22Stub = nodePath.join(node22Bin, "node");
        await fsp.writeFile(
          node22Stub,
          `#!${realSh}\nif [ "$1" = "--version" ]; then echo "v22.12.0"; exit 0; fi\necho "ARGS:$1"\n`,
          { mode: 0o755 },
        );
        process.env.PATH = node22Bin;
        const resNode22 = await runCore(
          runSkillScriptCommand({
            name: "poly-runner",
            script: "scripts/portable.ts",
            captureOutput: true,
          }),
        );
        expect(resNode22.exitCode).toBe(0);
        expect(resNode22.stdout?.trim()).toBe("ARGS:--experimental-strip-types");

        const node20Bin = nodePath.join(tmpRoot, "node20-bin");
        await fsp.mkdir(node20Bin, { recursive: true });
        await fsp.writeFile(
          nodePath.join(node20Bin, "node"),
          `#!${realSh}\nif [ "$1" = "--version" ]; then echo "v20.11.0"; exit 0; fi\nexit 0\n`,
          { mode: 0o755 },
        );
        process.env.PATH = node20Bin;
        const resNode20 = await Effect.runPromise(
          Effect.result(
            runSkillScriptCommand({
              name: "poly-runner",
              script: "scripts/portable.ts",
              captureOutput: true,
            }).pipe(Effect.provide(coreLayer)),
          ),
        );
        expect(resNode20._tag).toBe("Failure");
        if (resNode20._tag === "Failure") {
          expect(resNode20.failure.message).toContain("v20.11.0");
          expect(resNode20.failure.message).toContain("Node >= 22.6");
        }

        // (C) Bun-only PATH (no `node`): `mjs-tool.mjs` (`#!/usr/bin/env node`) succeeds via `bun`!
        const bunOnlyBin = nodePath.join(tmpRoot, "bun-only-bin");
        await fsp.mkdir(bunOnlyBin, { recursive: true });
        await fsp.symlink(realBun!, nodePath.join(bunOnlyBin, "bun"));
        process.env.PATH = bunOnlyBin;
        const resBunJs = await runCore(
          runSkillScriptCommand({
            name: "poly-runner",
            script: "scripts/mjs-tool.mjs",
            args: ["k1"],
            captureOutput: true,
          }),
        );
        expect(resBunJs.exitCode).toBe(0);
        expect(resBunJs.stdout?.trim()).toBe("BUN_JS_OK k1");

        // (D) `python3 -> python` fallback (preserving `-u` flag from shebang) & Python 2.7 rejection
        const pyFallbackBin = nodePath.join(tmpRoot, "py-fallback-bin");
        await fsp.mkdir(pyFallbackBin, { recursive: true });
        await fsp.writeFile(
          nodePath.join(pyFallbackBin, "python"),
          `#!${realSh}\nif [ "$1" = "--version" ]; then echo "Python 3.12.7"; exit 0; fi\necho "PY3_STUB:$1:$3"\n`,
          { mode: 0o755 },
        );
        process.env.PATH = pyFallbackBin;
        const resPyFallback = await runCore(
          runSkillScriptCommand({
            name: "poly-runner",
            script: "scripts/py-job.py",
            args: ["p1"],
            captureOutput: true,
          }),
        );
        expect(resPyFallback.exitCode).toBe(0);
        expect(resPyFallback.stdout?.trim()).toBe("PY3_STUB:-u:p1");

        const py2OnlyBin = nodePath.join(tmpRoot, "py2-only-bin");
        await fsp.mkdir(py2OnlyBin, { recursive: true });
        await fsp.writeFile(
          nodePath.join(py2OnlyBin, "python"),
          `#!${realSh}\nif [ "$1" = "--version" ]; then echo "Python 2.7.18" >&2; exit 0; fi\nexit 0\n`,
          { mode: 0o755 },
        );
        process.env.PATH = py2OnlyBin;
        const resPy2 = await Effect.runPromise(
          Effect.result(
            runSkillScriptCommand({
              name: "poly-runner",
              script: "scripts/py-job.py",
              captureOutput: true,
            }).pipe(Effect.provide(coreLayer)),
          ),
        );
        expect(resPy2._tag).toBe("Failure");
        if (resPy2._tag === "Failure") {
          expect(resPy2.failure.message).toContain("no Python 3 interpreter");
        }

        // (E) P1-1 regression: `#!/usr/bin/env -S -i node` resolves `node` from caller PATH while clearing inherited env vars!
        const resEnvI = await runCore(
          runSkillScriptCommand({
            name: "poly-runner",
            script: "scripts/env-i.mjs",
            env: { PATH: nodeOnlyBin, SECRET_OUTER: "SHOULD_NOT_LEAK" },
            captureOutput: true,
          }),
        );
        expect(resEnvI.exitCode).toBe(0);
        expect(resEnvI.stdout?.trim()).toBe("ENV_I_OK CLEARED true");

        // (F) P1-2 regression: `#!/nonexistent/bash -eu` preserves `-eu` shebang flags when falling back to `bash` in PATH!
        const resBashFlags = await runCore(
          runSkillScriptCommand({
            name: "poly-runner",
            script: "scripts/bash-flags.bash",
            env: { PATH: prevPath },
            captureOutput: true,
          }),
        );
        expect(resBashFlags.exitCode).toBe(0);
        const bashFlagsLine = resBashFlags.stdout?.trim() ?? "";
        expect(bashFlagsLine.startsWith("BASH_EU:")).toBe(true);
        expect(bashFlagsLine).toContain("e");
        expect(bashFlagsLine).toContain("u");
      } finally {
        process.env.PATH = prevPath;
        if (prevHome === undefined) Reflect.deleteProperty(process.env, "NTN_SKILLS_HOME");
        else process.env.NTN_SKILLS_HOME = prevHome;
        if (prevCfg === undefined) Reflect.deleteProperty(process.env, "NTN_SKILLS_CONFIG");
        else process.env.NTN_SKILLS_CONFIG = prevCfg;
        await removeInternalCachePath(tmpRoot).catch(() => undefined);
      }
    });
  });
});
