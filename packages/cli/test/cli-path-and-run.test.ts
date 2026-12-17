import { describe, expect, test } from "bun:test";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as nodePath from "node:path";
import {
  TEST_LIBRARY_ID,
  createNewSkillCommand,
  detectHardcodedStorePathsInText,
  inferInterpreterByExtension,
  initLibraryCommand,
  isExemptFromPortabilityPathScan,
  normalizeRelativeSkillSubpath,
  parseShebangInvocation,
  removeInternalCachePath,
  resolveCredentialsEnvPath,
  setSkillMetaCommand,
  writeStoredCredentials,
} from "@ntn-skills/core";
import { Effect, type Layer } from "effect";
import { FakeUpstreamBackend } from "../../core/test/fakes.ts";
import { cleanupSandboxTrashBucket } from "../../core/test/preload.ts";
import { WireNotionTransportTwin } from "../../core/test/wire-notion-twin.ts";
import { runCli } from "../src/main.ts";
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
      await fsp.writeFile(
        nodePath.join(depSrcDir, "SKILL.md"),
        '---\nname: "base-helper"\ndescription: "Base dependency skill"\n---\n# Base Helper\n',
        "utf8",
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
        '#!/usr/bin/env -S FOO=1 python3\nimport sys\nprint("SHEBANG_0444:" + ",".join(sys.argv[1:]))\n',
        { encoding: "utf8", mode: 0o644 },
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
      expect(rRootPath.stdout).toContain("/store/");
      const storeDir = rRootPath.stdout;

      const rAliasFilePath = await invokeCliCapture(
        ["path", "legacy-cron-tool", "scripts/echo_env.py"],
        coreLayer,
      );
      expect(rAliasFilePath.status).toBe(0);
      expect(rAliasFilePath.stdout).toBe(nodePath.join(storeDir, "scripts", "echo_env.py"));
      expect(rAliasFilePath.stderr).toContain("Deprecated alias 'legacy-cron-tool' -> 'cron-tool'");

      // `info --path --file` parity
      const rInfoFile = await invokeCliCapture(
        ["info", "cron-tool", "--path", "--file", "references/stream-spec.md"],
        coreLayer,
      );
      expect(rInfoFile.status).toBe(0);
      expect(rInfoFile.stdout).toBe(nodePath.join(storeDir, "references", "stream-spec.md"));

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

      // 2) `ntn-skills load <skill> <file...>` & MCP `skill_load({ name, files })`
      const rLoadPathOnlyFiles = await invokeCliCapture(
        ["load", "cron-tool", "references/stream-spec.md", "--path-only"],
        coreLayer,
      );
      expect(rLoadPathOnlyFiles.status).toBe(0);
      expect(rLoadPathOnlyFiles.stdout).toBe(
        nodePath.join(storeDir, "references", "stream-spec.md"),
      );

      const rLoadWithRef = await invokeCliCapture(
        ["load", "cron-tool", "references/stream-spec.md", "SKILL.md", "references/stream-spec.md"],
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
        expect(scriptOut.skillDir).toBe(storeDir);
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
        expect(JSON.parse(rRunShebang0444.stdout).stdout.trim()).toBe("SHEBANG_0444:a,b");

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
      } finally {
        process.chdir(prevCwd);
      }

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
    } finally {
      await cleanupSandboxTrashBucket(tmpRoot);
      await removeInternalCachePath(tmpRoot);
    }
  });

  test("2. pure unit coverage for shebang/extension parsers, subpath normalizer, and portability exemptions", async () => {
    expect(parseShebangInvocation("#!/bin/sh\necho hi")).toEqual({
      command: "/bin/sh",
      prefixArgs: [],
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
      "references/ops.md",
      "Run python3 $NTN_SKILLS_HOME/by-name/foo/scripts/a.py and ${HOME}/.local/share/ntn-skills/store/abc/SKILL.md",
    );
    expect(envHits.length).toBe(2);
  });
});
