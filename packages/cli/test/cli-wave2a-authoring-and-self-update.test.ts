import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as nodePath from "node:path";
import {
  NotionApiError,
  NotionPort,
  StoreLiveLayer,
  TEST_LIBRARY_ID,
  addSourceCommand,
  checkReleaseVersionSkew,
  compareSemverTags,
  detectEncodedBinaryPayloadInFile,
  detectRetainedResourceStubInText,
  initLibraryCommand,
  makeNotionServiceFromTransport,
  parseSemverTag,
  removeInternalCachePath,
  resolveCredentialsEnvPath,
  resolveStorePaths,
  selfUpdateCommand,
  writeStoredCredentials,
} from "@ntn-skills/core";
import { Effect, Layer } from "effect";
import { FakeUpstreamBackend } from "../../core/test/fakes.ts";
import { cleanupSandboxTrashBucket, withProcessEnvLock } from "../../core/test/preload.ts";
import { WireNotionTransportTwin } from "../../core/test/wire-notion-twin.ts";
import { runCli } from "../src/main.ts";

let cliLock: Promise<unknown> = Promise.resolve();

async function invokeCliCaptured(
  argv: ReadonlyArray<string>,
  coreLayer: Layer.Layer<any>,
): Promise<{ readonly status: number; readonly stdout: string; readonly stderr: string }> {
  const prev = cliLock;
  let release!: () => void;
  cliLock = new Promise<void>((r) => {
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
    process.exitCode = prevExitCode ?? 0;
    release();
  }
}

describe("Wave 2A (AH-1687): post-materialize new adoption + Landing Receipt, owned portability warnings & release self-update", () => {
  test("1. new preserves source dir on pre-materialize failure, prints 3-plane Landing Receipt without store/ leaks, and emits owned-only authoring_portability soft warnings", async () => {
    await withProcessEnvLock(async () => {
      const tmpRoot = await fsp.mkdtemp(nodePath.join(os.tmpdir(), "ntn-wave2a-auth-"));
      const homeDir = nodePath.join(tmpRoot, "home");
      const configPath = nodePath.join(tmpRoot, "config", "config.json");
      const exportRoot = nodePath.join(tmpRoot, "agents-skills");
      await fsp.mkdir(exportRoot, { recursive: true });
      const storePaths = resolveStorePaths({ homeDir, configPath });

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

      const prevConfigEnv = process.env.NTN_SKILLS_CONFIG;
      const prevHomeEnv = process.env.NTN_SKILLS_HOME;
      const prevQuiet = process.env.NTN_SKILLS_QUIET;
      process.env.NTN_SKILLS_CONFIG = configPath;
      process.env.NTN_SKILLS_HOME = homeDir;
      process.env.NTN_SKILLS_QUIET = "1";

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
            exportDirs: [exportRoot],
            addDefaultExports: false,
            profiles: ["default"],
          }),
        );

        // 1a) Crash/failure during post-upload materialization MUST leave export-root source dir 100% untouched!
        const crashDir = nodePath.join(exportRoot, "crash-safe-skill");
        await fsp.mkdir(nodePath.join(crashDir, "scripts"), { recursive: true });
        await fsp.writeFile(
          nodePath.join(crashDir, "SKILL.md"),
          "---\nname: crash-safe-skill\ndescription: Crash safe new test\n---\n# Crash Safe\n",
        );
        await fsp.writeFile(
          nodePath.join(crashDir, "scripts", "run.sh"),
          "#!/usr/bin/env bash\necho ok\n",
        );

        const isolatedTwin = new WireNotionTransportTwin();
        isolatedTwin.seedRootPage(TEST_LIBRARY_ID);
        const isolatedHome = nodePath.join(tmpRoot, "crash-home");
        const isolatedConfig = nodePath.join(tmpRoot, "crash-config", "config.json");
        const baseIsolatedLayer = isolatedTwin.makeCoreWireLayer({
          homeDir: isolatedHome,
          configPath: isolatedConfig,
          fakeUpstream,
          minIntervalMs: 1,
        });
        await Effect.runPromise(
          initLibraryCommand({
            rootPageId: TEST_LIBRARY_ID,
            exportDirs: [exportRoot],
            addDefaultExports: false,
            profiles: ["default"],
          }).pipe(Effect.provide(baseIsolatedLayer)),
        );

        let createdPageSeen = false;
        const failingNotionLayer = Layer.succeed(
          NotionPort,
          makeNotionServiceFromTransport(
            {
              request: <T>(args: {
                readonly method: "GET" | "POST" | "PATCH";
                readonly path: string;
                readonly body?: unknown;
                readonly query?: Record<string, string | undefined>;
              }): Effect.Effect<T, any> => {
                if (args.method === "POST" && args.path === "/v1/pages") {
                  const b = args.body as any;
                  if (b?.properties?.Name) {
                    createdPageSeen = true;
                  }
                }
                if (
                  createdPageSeen &&
                  args.method === "GET" &&
                  args.path.includes("/blocks/") &&
                  args.path.endsWith("/children")
                ) {
                  return Effect.fail(
                    new NotionApiError({
                      status: 503,
                      code: "service_unavailable",
                      message: "Simulated readback failure during post-create materialization",
                    }),
                  );
                }
                return isolatedTwin.asTransport().request<T>(args);
              },
            },
            { minIntervalMs: 1 },
          ),
        );
        const isolatedStoreLayer = StoreLiveLayer({
          homeDir: isolatedHome,
          configPath: isolatedConfig,
        });
        const failingLayer = Layer.mergeAll(
          isolatedStoreLayer,
          failingNotionLayer,
          fakeUpstream.toLayer().pipe(Layer.provide(isolatedStoreLayer)),
        );

        const failedNew = await invokeCliCaptured(["new", crashDir, "--always"], failingLayer);
        expect(failedNew.status).not.toBe(0);
        const crashLst = await fsp.lstat(crashDir);
        expect(crashLst.isDirectory()).toBe(true);
        expect(crashLst.isSymbolicLink()).toBe(false);
        expect(await fsp.readFile(nodePath.join(crashDir, "scripts", "run.sh"), "utf8")).toContain(
          "echo ok",
        );
        await removeInternalCachePath(crashDir);

        // 1b) Discoverable skill incubated inside exportRoot: adopted AFTER store/ + by-name/ verified,
        // prints 3-plane Landing Receipt with zero store/ physical leak, plus owned authoring_portability warning
        const discDir = nodePath.join(exportRoot, "owned-disc");
        await fsp.mkdir(nodePath.join(discDir, "scripts"), { recursive: true });
        await fsp.writeFile(nodePath.join(discDir, "scripts", "foo.py"), "print('hello')\n");
        await fsp.writeFile(
          nodePath.join(discDir, "SKILL.md"),
          [
            "---",
            "name: owned-disc",
            "description: Owned discoverable skill with non-portable snippet",
            "---",
            "# Owned Discoverable",
            "Read `<skill_dir>/references/notes.md`.",
            "```bash",
            "python3 scripts/foo.py --check",
            "```",
            "",
          ].join("\n"),
        );

        const resDisc = await invokeCliCaptured(
          ["new", discDir, "--discoverable", "--scenes", "ops"],
          coreLayer,
        );
        expect(resDisc.status).toBe(0);
        expect(resDisc.stdout).toContain("Landing Receipt:");
        expect(resDisc.stdout).toContain("export roots:");
        expect(resDisc.stdout).toContain("visibility=discoverable; indexed in skill-catalog");
        expect(resDisc.stdout).toContain("skill-catalog: indexed");
        expect(resDisc.stdout).toContain("by-name:");
        expect(resDisc.stdout).not.toContain(storePaths.storeRoot);
        expect(resDisc.stdout).toContain("[authoring_portability]");
        expect(await fsp.lstat(discDir).catch(() => null)).toBeNull();
        const byNameLink = nodePath.join(storePaths.byNameRoot, "owned-disc");
        expect((await fsp.lstat(byNameLink)).isSymbolicLink()).toBe(true);

        // 1c) Always skill incubated inside exportRoot: adopted and replaced in-place by managed symlink
        const alwaysDir = nodePath.join(exportRoot, "owned-always");
        await fsp.mkdir(alwaysDir, { recursive: true });
        await fsp.writeFile(
          nodePath.join(alwaysDir, "SKILL.md"),
          "---\nname: owned-always\ndescription: Clean portable owned skill\n---\n# Always\n",
        );
        const resAlways = await invokeCliCaptured(
          ["new", alwaysDir, "--always", "--scenes", "ops"],
          coreLayer,
        );
        expect(resAlways.status).toBe(0);
        expect(resAlways.stdout).toContain(`export roots:  ${alwaysDir}`);
        expect((await fsp.lstat(alwaysDir)).isSymbolicLink()).toBe(true);

        // 1d) Third-party upstream Git skill with bare relative calls & <skill_dir> MUST produce 0 authoring_portability warnings!
        const upUrl = "https://github.com/example/third-party-skills.git";
        const enc = new TextEncoder();
        fakeUpstream.setRepo(upUrl, "main", "a".repeat(40), [
          {
            path: "skills/ext-tool/SKILL.md",
            bytes: enc.encode(
              [
                "---",
                "name: ext-tool",
                "description: External upstream skill",
                "---",
                "Open `<skill_dir>/config`.",
                "```bash",
                "python3 scripts/ext.py",
                "```",
                "",
              ].join("\n"),
            ),
            executable: false,
          },
          {
            path: "skills/ext-tool/scripts/ext.py",
            bytes: enc.encode("print('ext')\n"),
            executable: false,
          },
        ]);
        await runCore(
          addSourceCommand({
            repoUrl: upUrl,
            name: "third-party",
            visibility: "always",
            profiles: ["default"],
            scenes: ["ops"],
          }),
        );

        // edit -> push on owned-disc surfaces soft authoring_portability warning without failing (exit 0)
        const editRes = await invokeCliCaptured(["edit", "owned-disc"], coreLayer);
        expect(editRes.status).toBe(0);
        const workdir = editRes.stdout.trim();
        await fsp.appendFile(nodePath.join(workdir, "SKILL.md"), "\nUpdated notes.\n", "utf8");
        const pushRes = await invokeCliCaptured(["push", "owned-disc", "--json"], coreLayer);
        expect(pushRes.status).toBe(0);
        const pushJson = JSON.parse(pushRes.stdout);
        expect(pushJson.ok).toBe(true);
        expect(pushJson.warnings.some((w: string) => w.includes("[authoring_portability]"))).toBe(
          true,
        );

        // doctor --strict keeps authoring_portability as warn (exit 0) and ignores third-party upstream ext-tool!
        const docRes = await invokeCliCaptured(["doctor", "--strict", "--json"], coreLayer);
        expect(docRes.status).toBe(0);
        const docJson = JSON.parse(docRes.stdout);
        expect(docJson.ok).toBe(true);
        const authCheck = docJson.checks.find((c: any) => c.name === "authoring_portability");
        expect(authCheck).toBeDefined();
        expect(authCheck.status).toBe("warn");
        expect(authCheck.detail).toContain("owned-disc");
        expect(authCheck.detail).not.toContain("ext-tool");
      } finally {
        if (prevConfigEnv === undefined) Reflect.deleteProperty(process.env, "NTN_SKILLS_CONFIG");
        else process.env.NTN_SKILLS_CONFIG = prevConfigEnv;
        if (prevHomeEnv === undefined) Reflect.deleteProperty(process.env, "NTN_SKILLS_HOME");
        else process.env.NTN_SKILLS_HOME = prevHomeEnv;
        if (prevQuiet === undefined) Reflect.deleteProperty(process.env, "NTN_SKILLS_QUIET");
        else process.env.NTN_SKILLS_QUIET = prevQuiet;
        await removeInternalCachePath(tmpRoot).catch(() => undefined);
        await cleanupSandboxTrashBucket(tmpRoot);
      }
    });
  });

  test("2. release/.git passive version skew hint (stderr-only, offline fail-open) and lock-guarded self-update + sync --self-update", async () => {
    await withProcessEnvLock(async () => {
      const tmpRoot = await fsp.mkdtemp(nodePath.join(os.tmpdir(), "ntn-selfup-"));
      const homeDir = nodePath.join(tmpRoot, "home");
      const configPath = nodePath.join(tmpRoot, "config", "config.json");
      const storePaths = resolveStorePaths({ homeDir, configPath });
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

      const prevConfigEnv = process.env.NTN_SKILLS_CONFIG;
      const prevHomeEnv = process.env.NTN_SKILLS_HOME;
      const prevReleaseEnv = process.env.NTN_SKILLS_RELEASE_DIR;
      const prevQuiet = process.env.NTN_SKILLS_QUIET;

      try {
        expect(parseSemverTag("v2.14.0")?.version).toBe("2.14.0");
        expect(parseSemverTag("2.0.0-dev")).toBeNull();
        expect(
          compareSemverTags(parseSemverTag("v2.14.0")!, parseSemverTag("v2.13.1")!),
        ).toBeGreaterThan(0);

        const originBare = nodePath.join(tmpRoot, "origin.git");
        const authorWork = nodePath.join(tmpRoot, "author");
        const releaseDir = nodePath.join(homeDir, "release");
        const exportRoot = nodePath.join(tmpRoot, "exports");
        await fsp.mkdir(exportRoot, { recursive: true });

        execFileSync("git", ["init", "--bare", "-q", originBare]);
        execFileSync("git", ["clone", "-q", originBare, authorWork]);
        execFileSync("git", ["-C", authorWork, "config", "user.email", "test@example.com"]);
        execFileSync("git", ["-C", authorWork, "config", "user.name", "Test"]);

        await fsp.mkdir(nodePath.join(authorWork, "skills", "ntn-skills"), { recursive: true });
        await fsp.mkdir(nodePath.join(authorWork, "packages", "cli", "assets", "ntn-skills"), {
          recursive: true,
        });
        await fsp.writeFile(
          nodePath.join(authorWork, "package.json"),
          '{"name":"ntn-skills","version":"2.13.1"}\n',
        );
        await fsp.writeFile(nodePath.join(authorWork, "bun.lock"), "lockfile-v1\n");
        const skillV1 = "---\nname: ntn-skills\ndescription: Guide v2.13.1\n---\n# v2.13.1\n";
        await fsp.writeFile(nodePath.join(authorWork, "skills", "ntn-skills", "SKILL.md"), skillV1);
        await fsp.writeFile(
          nodePath.join(authorWork, "packages", "cli", "assets", "ntn-skills", "SKILL.md"),
          skillV1,
        );
        execFileSync("git", ["-C", authorWork, "add", "."]);
        execFileSync("git", ["-C", authorWork, "commit", "-q", "-m", "release v2.13.1"]);
        execFileSync("git", ["-C", authorWork, "tag", "v2.13.1"]);
        execFileSync("git", ["-C", authorWork, "push", "-q", "origin", "HEAD", "--tags"]);

        // Shallow-install v2.13.1 into releaseDir just like scripts/install.sh
        await fsp.mkdir(nodePath.join(releaseDir, "node_modules"), { recursive: true });
        execFileSync("git", ["-C", releaseDir, "init", "-q"]);
        execFileSync("git", ["-C", releaseDir, "remote", "add", "origin", originBare]);
        execFileSync("git", ["-C", releaseDir, "fetch", "-q", "--depth", "1", "origin", "v2.13.1"]);
        execFileSync("git", ["-C", releaseDir, "checkout", "-q", "--detach", "FETCH_HEAD"]);
        const { createHash } = await import("node:crypto");
        const lockSha = createHash("sha256").update("lockfile-v1\n", "utf8").digest("hex");
        await fsp.writeFile(nodePath.join(releaseDir, ".bun-lock.sha256"), `${lockSha}\n`);

        process.env.NTN_SKILLS_CONFIG = configPath;
        process.env.NTN_SKILLS_HOME = homeDir;
        process.env.NTN_SKILLS_RELEASE_DIR = releaseDir;
        process.env.NTN_SKILLS_QUIET = "";

        await writeStoredCredentials({
          configPath,
          notionToken: "ntn_test_fake_token",
        });
        await runCore(
          initLibraryCommand({
            rootPageId: TEST_LIBRARY_ID,
            exportDirs: [exportRoot],
            addDefaultExports: false,
            profiles: ["default"],
          }),
        );

        // Publish v2.14.0 & v2.14.1 on origin
        await fsp.writeFile(
          nodePath.join(authorWork, "package.json"),
          '{"name":"ntn-skills","version":"2.14.0"}\n',
        );
        const skillV2 = "---\nname: ntn-skills\ndescription: Guide v2.14.0\n---\n# v2.14.0\n";
        await fsp.writeFile(nodePath.join(authorWork, "skills", "ntn-skills", "SKILL.md"), skillV2);
        await fsp.writeFile(
          nodePath.join(authorWork, "packages", "cli", "assets", "ntn-skills", "SKILL.md"),
          skillV2,
        );
        execFileSync("git", ["-C", authorWork, "add", "."]);
        execFileSync("git", ["-C", authorWork, "commit", "-q", "-m", "release v2.14.0"]);
        execFileSync("git", ["-C", authorWork, "tag", "v2.14.0"]);
        await fsp.writeFile(
          nodePath.join(authorWork, "package.json"),
          '{"name":"ntn-skills","version":"2.14.1"}\n',
        );
        execFileSync("git", ["-C", authorWork, "add", "."]);
        execFileSync("git", ["-C", authorWork, "commit", "-q", "-m", "release v2.14.1"]);
        execFileSync("git", ["-C", authorWork, "tag", "v2.14.1"]);
        execFileSync("git", ["-C", authorWork, "push", "-q", "origin", "HEAD", "--tags"]);

        // Plain sync --json emits passive 1-line hint on stderr ONLY, keeping stdout valid JSON and NOT mutating releaseDir!
        const syncSkew = await invokeCliCaptured(["sync", "--json"], coreLayer);
        expect(syncSkew.status).toBe(0);
        const parsedSync = JSON.parse(syncSkew.stdout);
        expect(parsedSync.libraryId).toBe(TEST_LIBRARY_ID);
        expect(syncSkew.stderr).toContain("Update available: v2.13.1 -> v2.14.1");
        expect(
          JSON.parse(await fsp.readFile(nodePath.join(releaseDir, "package.json"), "utf8")).version,
        ).toBe("2.13.1");

        // Cache hit path on checkReleaseVersionSkew + offline fail-open when release/.git is absent
        const cachedSkew = await runCore(checkReleaseVersionSkew({ releaseDir, passive: true }));
        expect(cachedSkew.fromCache).toBe(true);
        expect(cachedSkew.updateAvailable).toBe(true);
        const missingGitSkew = await runCore(
          checkReleaseVersionSkew({
            releaseDir: nodePath.join(tmpRoot, "nonexistent"),
            passive: true,
          }),
        );
        expect(missingGitSkew.available).toBe(false);
        expect(missingGitSkew.reason).toBe("no_release_git");
        const nonPassiveMissing = await invokeCliCaptured(
          ["self-update", "--check", "--json"],
          coreLayer,
        );
        expect(nonPassiveMissing.status).toBe(0);

        // Invalid --target tag rejected with ConfigError (exit 2)
        const badTargetRes = await invokeCliCaptured(
          ["self-update", "--target", "not-a-semver", "--json"],
          coreLayer,
        );
        expect(badTargetRes.status).toBe(2);
        expect(JSON.parse(badTargetRes.stdout).error.tag).toBe("ConfigError");

        // Offline fail-open fallback to cached tags and local tags when origin is unreachable,
        // plus dev_checkout ("2.0.0-dev") and no_remote_tags branches
        const devRepo = nodePath.join(tmpRoot, "dev-checkout");
        await fsp.mkdir(devRepo, { recursive: true });
        execFileSync("git", ["-C", devRepo, "init", "-q"]);
        execFileSync("git", ["-C", devRepo, "config", "user.email", "test@example.com"]);
        execFileSync("git", ["-C", devRepo, "config", "user.name", "Test"]);
        await fsp.writeFile(
          nodePath.join(devRepo, "package.json"),
          '{"name":"ntn-skills","version":"2.0.0-dev"}\n',
        );
        execFileSync("git", ["-C", devRepo, "add", "."]);
        execFileSync("git", ["-C", devRepo, "commit", "-q", "-m", "dev"]);
        execFileSync("git", ["-C", devRepo, "remote", "add", "origin", "/nonexistent-origin.git"]);
        const devSkew = await runCore(
          checkReleaseVersionSkew({ releaseDir: devRepo, passive: true, forceFetch: true }),
        );
        expect(devSkew.reason).toBe("dev_checkout");

        const noTagsRepo = nodePath.join(tmpRoot, "notags-checkout");
        await fsp.mkdir(noTagsRepo, { recursive: true });
        execFileSync("git", ["-C", noTagsRepo, "init", "-q"]);
        execFileSync("git", ["-C", noTagsRepo, "config", "user.email", "test@example.com"]);
        execFileSync("git", ["-C", noTagsRepo, "config", "user.name", "Test"]);
        await fsp.writeFile(
          nodePath.join(noTagsRepo, "package.json"),
          '{"name":"ntn-skills","version":"2.9.0"}\n',
        );
        execFileSync("git", ["-C", noTagsRepo, "add", "."]);
        execFileSync("git", ["-C", noTagsRepo, "commit", "-q", "-m", "notags"]);
        execFileSync("git", [
          "-C",
          noTagsRepo,
          "remote",
          "add",
          "origin",
          "/nonexistent-origin.git",
        ]);
        const noTagsSkew = await runCore(
          checkReleaseVersionSkew({ releaseDir: noTagsRepo, passive: true, forceFetch: true }),
        );
        expect(noTagsSkew.reason).toBe("no_remote_tags");
        execFileSync("git", ["-C", noTagsRepo, "tag", "v2.9.0"]);
        const localFallbackSkew = await runCore(
          checkReleaseVersionSkew({ releaseDir: noTagsRepo, passive: true, forceFetch: true }),
        );
        expect(localFallbackSkew.reason).toBe("up_to_date");

        // self-update --check --json
        const checkRes = await invokeCliCaptured(["self-update", "--check", "--json"], coreLayer);
        expect(checkRes.status).toBe(0);
        const checkJson = JSON.parse(checkRes.stdout);
        expect(checkJson.ok).toBe(true);
        expect(checkJson.checkOnly).toBe(true);
        expect(checkJson.updateAvailable).toBe(true);
        expect(checkJson.targetTag).toBe("v2.14.1");

        // Active push-* lock blocks self-update cleanly with lock_busy
        const pushLockDir = nodePath.join(
          storePaths.locksRoot,
          `push-${TEST_LIBRARY_ID.slice(0, 8)}.lock`,
        );
        await fsp.mkdir(pushLockDir, { recursive: true });
        await fsp.writeFile(
          nodePath.join(pushLockDir, "owner.json"),
          JSON.stringify({
            pid: process.pid,
            lockName: `push-${TEST_LIBRARY_ID.slice(0, 8)}`,
            acquiredAtMs: Date.now(),
          }),
        );
        const blockedByLock = await invokeCliCaptured(["self-update", "--json"], coreLayer);
        expect(blockedByLock.status).toBe(2);
        expect(JSON.parse(blockedByLock.stdout).error.code).toBe("lock_busy");
        await removeInternalCachePath(pushLockDir);

        // Dirty tracked worktree blocks self-update with dirty_worktree
        await fsp.writeFile(
          nodePath.join(releaseDir, "package.json"),
          '{"name":"ntn-skills","version":"2.13.1","dirty":true}\n',
        );
        const blockedByDirty = await invokeCliCaptured(["self-update", "--json"], coreLayer);
        expect(blockedByDirty.status).toBe(2);
        expect(JSON.parse(blockedByDirty.stdout).error.code).toBe("dirty_worktree");
        execFileSync("git", ["-C", releaseDir, "checkout", "--", "package.json"]);

        // Explicit --target v2.14.0 upgrades cleanly and refreshes bundled ntn-skills guide
        const stepUp = await invokeCliCaptured(
          ["self-update", "--target", "v2.14.0", "--json"],
          coreLayer,
        );
        expect(stepUp.status).toBe(0);
        const stepUpJson = JSON.parse(stepUp.stdout);
        expect(stepUpJson.updated).toBe(true);
        expect(stepUpJson.targetTag).toBe("v2.14.0");
        expect(stepUpJson.bundledSkillRefreshed).toBe(true);
        expect(
          await fsp.readFile(nodePath.join(exportRoot, "ntn-skills", "SKILL.md"), "utf8"),
        ).toContain("# v2.14.0");

        // Idempotent no-op when already at v2.14.0
        const noopUp = await runCore(selfUpdateCommand({ releaseDir, targetTag: "v2.14.0" }));
        expect(noopUp.updated).toBe(false);

        // sync --self-update upgrades from v2.14.0 -> latest v2.14.1 AFTER sync lock releases
        const syncAndUp = await invokeCliCaptured(["sync", "--self-update", "--json"], coreLayer);
        expect(syncAndUp.status).toBe(0);
        const syncAndUpJson = JSON.parse(syncAndUp.stdout);
        expect(syncAndUpJson.selfUpdate.updated).toBe(true);
        expect(syncAndUpJson.selfUpdate.targetTag).toBe("v2.14.1");
        expect(
          JSON.parse(await fsp.readFile(nodePath.join(releaseDir, "package.json"), "utf8")).version,
        ).toBe("v2.14.1".slice(1));

        // Bump bun.lock in v2.14.2 with a fast offline bunBinary shim to exercise dependency install + @ntn-skills/core symlink
        await fsp.mkdir(nodePath.join(authorWork, "packages", "core"), { recursive: true });
        await fsp.writeFile(
          nodePath.join(authorWork, "packages", "core", "package.json"),
          '{"name":"@ntn-skills/core","version":"2.14.2"}\n',
        );
        await fsp.writeFile(nodePath.join(authorWork, "bun.lock"), "lockfile-v2-changed\n");
        await fsp.writeFile(
          nodePath.join(authorWork, "package.json"),
          '{"name":"ntn-skills","version":"2.14.2"}\n',
        );
        execFileSync("git", ["-C", authorWork, "add", "."]);
        execFileSync("git", ["-C", authorWork, "commit", "-q", "-m", "release v2.14.2"]);
        execFileSync("git", ["-C", authorWork, "tag", "v2.14.2"]);
        execFileSync("git", ["-C", authorWork, "push", "-q", "origin", "HEAD", "--tags"]);

        const fakeBunShim = nodePath.join(tmpRoot, "fake-bun.sh");
        await fsp.writeFile(fakeBunShim, "#!/bin/sh\nmkdir -p ./node_modules\nexit 0\n", {
          mode: 0o755,
        });
        const depUp = await runCore(
          selfUpdateCommand({
            releaseDir,
            targetTag: "v2.14.2",
            bunBinary: fakeBunShim,
          }),
        );
        expect(depUp.updated).toBe(true);
        expect(depUp.dependenciesInstalled).toBe(true);
        expect(
          (
            await fsp.lstat(nodePath.join(releaseDir, "node_modules", "@ntn-skills", "core"))
          ).isSymbolicLink(),
        ).toBe(true);

        // Partial self-update recovery (P1 regression): if git tag is already at v2.14.2 but .bun-lock.sha256 is stale
        // from an interrupted bun install, re-running self-update retries and completes dependency sync!
        await fsp.writeFile(nodePath.join(releaseDir, ".bun-lock.sha256"), "stale-interrupted\n");
        const retryDepUp = await runCore(
          selfUpdateCommand({
            releaseDir,
            targetTag: "v2.14.2",
            bunBinary: fakeBunShim,
          }),
        );
        expect(retryDepUp.updated).toBe(true);
        expect(retryDepUp.dependenciesInstalled).toBe(true);
      } finally {
        if (prevConfigEnv === undefined) Reflect.deleteProperty(process.env, "NTN_SKILLS_CONFIG");
        else process.env.NTN_SKILLS_CONFIG = prevConfigEnv;
        if (prevHomeEnv === undefined) Reflect.deleteProperty(process.env, "NTN_SKILLS_HOME");
        else process.env.NTN_SKILLS_HOME = prevHomeEnv;
        if (prevReleaseEnv === undefined)
          Reflect.deleteProperty(process.env, "NTN_SKILLS_RELEASE_DIR");
        else process.env.NTN_SKILLS_RELEASE_DIR = prevReleaseEnv;
        if (prevQuiet === undefined) Reflect.deleteProperty(process.env, "NTN_SKILLS_QUIET");
        else process.env.NTN_SKILLS_QUIET = prevQuiet;
        await removeInternalCachePath(tmpRoot).catch(() => undefined);
        await cleanupSandboxTrashBucket(tmpRoot);
      }
    });
  });

  test("3. encoded_binary_payload soft warnings (.b85/.b64, >=32KB embedded Base64 & multi-line Base85) and fileBodyCache eviction after archive/full-sync", async () => {
    expect(
      detectEncodedBinaryPayloadInFile({
        relPath: "scripts/normal.ts",
        rawText: "export const x = 'small-token';\n",
        skillName: "demo",
      }),
    ).toHaveLength(0);
    expect(
      detectEncodedBinaryPayloadInFile({
        relPath: "references/separators.txt",
        rawText: `${"-".repeat(36_000)}\n`,
        skillName: "demo",
      }),
    ).toHaveLength(0);

    const b85Lines = Array.from(
      { length: 420 },
      () => "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz!#$%&()*+-;<=>?@^_",
    ).join("\n");
    const b85InlineHits = detectEncodedBinaryPayloadInFile({
      relPath: "references/audio_dump.txt",
      rawText: `Header note\n${b85Lines}\nFooter\n`,
      skillName: "demo",
    });
    expect(b85InlineHits).toHaveLength(1);
    expect(b85InlineHits[0]!.kind).toBe("encoded_binary_payload");
    expect(b85InlineHits[0]!.line).toBe(2);

    await withProcessEnvLock(async () => {
      const tmpRoot = await fsp.mkdtemp(nodePath.join(os.tmpdir(), "ntn-encbin-"));
      const homeDir = nodePath.join(tmpRoot, "home");
      const configPath = nodePath.join(tmpRoot, "config", "config.json");
      const exportRoot = nodePath.join(tmpRoot, "exports");
      await fsp.mkdir(exportRoot, { recursive: true });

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

      const prevConfigEnv = process.env.NTN_SKILLS_CONFIG;
      const prevHomeEnv = process.env.NTN_SKILLS_HOME;
      const prevQuiet = process.env.NTN_SKILLS_QUIET;
      try {
        process.env.NTN_SKILLS_CONFIG = configPath;
        process.env.NTN_SKILLS_HOME = homeDir;
        process.env.NTN_SKILLS_QUIET = "1";

        await writeStoredCredentials({
          configPath,
          notionToken: "ntn_test_fake_token",
        });

        await runCore(
          initLibraryCommand({
            rootPageId: TEST_LIBRARY_ID,
            exportDirs: [exportRoot],
            addDefaultExports: false,
            profiles: ["default"],
          }),
        );

        const draftDir = nodePath.join(tmpRoot, "voice-draft");
        await fsp.mkdir(nodePath.join(draftDir, "references"), { recursive: true });
        await fsp.mkdir(nodePath.join(draftDir, "scripts"), { recursive: true });
        await fsp.writeFile(
          nodePath.join(draftDir, "SKILL.md"),
          '---\nname: "voice-draft"\ndescription: "Voice draft skill"\n---\n# Voice Draft\n',
          "utf8",
        );
        await fsp.writeFile(
          nodePath.join(draftDir, "references", "ref_sample.wav.gz.b85"),
          "ABzY8|3M;a0{@(P1$Y!!\n",
          "utf8",
        );
        const bigB64 = Buffer.from(
          Array.from({ length: 26_000 }, (_, idx) => (idx * 73 + 19) & 0xff),
        ).toString("base64");
        await fsp.writeFile(
          nodePath.join(draftDir, "scripts", "runner.mjs"),
          `const PAYLOAD_GZ_B64 = "${bigB64}";\nconsole.log(PAYLOAD_GZ_B64.length);\n`,
          "utf8",
        );

        const newRes = await invokeCliCaptured(
          ["new", draftDir, "--no-adopt", "--discoverable", "--json"],
          coreLayer,
        );
        expect(newRes.status).toBe(0);
        const newJson = JSON.parse(newRes.stdout);
        expect(newJson.warnings.some((w: string) => w.includes("encoded_binary_payload"))).toBe(
          true,
        );

        const docRes = await invokeCliCaptured(["doctor", "--json"], coreLayer);
        expect(docRes.status).toBe(0);
        const docJson = JSON.parse(docRes.stdout);
        const authCheck = docJson.checks.find((c: any) => c.name === "authoring_portability");
        expect(authCheck.status).toBe("warn");
        expect(authCheck.detail).toContain("voice-draft");

        const storePaths = resolveStorePaths({ homeDir, configPath });
        const catBefore = JSON.parse(await fsp.readFile(storePaths.catalogPath, "utf8"));
        const libBefore = catBefore.libraries[TEST_LIBRARY_ID];
        expect(Object.keys(libBefore.fileBodyCache).length).toBe(2);

        // Removing the encoded files via edit -> push archives the Files rows and immediately evicts their fileBodyCache entries!
        const editRes = await invokeCliCaptured(["edit", "voice-draft"], coreLayer);
        expect(editRes.status).toBe(0);
        const workdir = editRes.stdout.trim();
        await fsp.unlink(nodePath.join(workdir, "references", "ref_sample.wav.gz.b85"));
        await fsp.writeFile(
          nodePath.join(workdir, "scripts", "runner.mjs"),
          "console.log('clean runner');\n",
          "utf8",
        );
        const pushRes = await invokeCliCaptured(["push", "voice-draft", "--json"], coreLayer);
        expect(pushRes.status).toBe(0);
        const pushJson = JSON.parse(pushRes.stdout);
        expect(pushJson.warnings ?? []).toHaveLength(0);

        const catAfter = JSON.parse(await fsp.readFile(storePaths.catalogPath, "utf8"));
        const libAfter = catAfter.libraries[TEST_LIBRARY_ID];
        expect(Object.keys(libAfter.fileBodyCache).length).toBe(1);

        const docCleanRes = await invokeCliCaptured(["doctor", "--json"], coreLayer);
        const docCleanJson = JSON.parse(docCleanRes.stdout);
        const authClean = docCleanJson.checks.find((c: any) => c.name === "authoring_portability");
        expect(authClean.status).toBe("pass");
      } finally {
        if (prevConfigEnv === undefined) Reflect.deleteProperty(process.env, "NTN_SKILLS_CONFIG");
        else process.env.NTN_SKILLS_CONFIG = prevConfigEnv;
        if (prevHomeEnv === undefined) Reflect.deleteProperty(process.env, "NTN_SKILLS_HOME");
        else process.env.NTN_SKILLS_HOME = prevHomeEnv;
        if (prevQuiet === undefined) Reflect.deleteProperty(process.env, "NTN_SKILLS_QUIET");
        else process.env.NTN_SKILLS_QUIET = prevQuiet;
        await removeInternalCachePath(tmpRoot).catch(() => undefined);
        await cleanupSandboxTrashBucket(tmpRoot);
      }
    });
  });

  test("4. retained_resource_stub doctor check flags retained & exact-byte non-md stubs and skips encoded_binary_payload on pure Git-backed owned skills", async () => {
    const sampleSha = "a".repeat(64);
    expect(
      detectRetainedResourceStubInText({
        relPath: "references/notes.md",
        rawText: `This page manages an exact retained resource. Its description is editable.\nSHA-256: ${sampleSha}\nBytes: 512\n`,
      }),
    ).toHaveLength(0);
    const retainedHit = detectRetainedResourceStubInText({
      relPath: "evals/evals.json",
      rawText: `This page manages an exact retained resource. Its description is editable; the file bytes are retained separately.\nSHA-256: ${sampleSha}\nBytes: 1839\n`,
    });
    expect(retainedHit).toEqual([{ file: "evals/evals.json", line: 1, sha256: sampleSha }]);
    const exactByteHit = detectRetainedResourceStubInText({
      relPath: "scripts/notion_write.sh",
      rawText: `This page manages an exact-byte resource. Its description is editable; the file bytes are retained separately.\nSHA-256: ${sampleSha}\nBytes: 3930\n`,
    });
    expect(exactByteHit).toEqual([{ file: "scripts/notion_write.sh", line: 1, sha256: sampleSha }]);

    await withProcessEnvLock(async () => {
      const tmpRoot = await fsp.mkdtemp(nodePath.join(os.tmpdir(), "ntn-retstub-"));
      const homeDir = nodePath.join(tmpRoot, "home");
      const configPath = nodePath.join(tmpRoot, "config", "config.json");
      const exportRoot = nodePath.join(tmpRoot, "exports");
      const ownedRepoDir = nodePath.join(tmpRoot, "owned-repo");
      await fsp.mkdir(exportRoot, { recursive: true });
      await fsp.mkdir(ownedRepoDir, { recursive: true });
      execFileSync("git", ["init", "-q"], { cwd: ownedRepoDir });
      const ownedRepoUrl = "https://github.com/example/my-owned-skills.git";
      execFileSync("git", ["remote", "add", "origin", ownedRepoUrl], { cwd: ownedRepoDir });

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

      const prevConfigEnv = process.env.NTN_SKILLS_CONFIG;
      const prevHomeEnv = process.env.NTN_SKILLS_HOME;
      const prevQuiet = process.env.NTN_SKILLS_QUIET;
      try {
        process.env.NTN_SKILLS_CONFIG = configPath;
        process.env.NTN_SKILLS_HOME = homeDir;
        process.env.NTN_SKILLS_QUIET = "1";

        await writeStoredCredentials({
          configPath,
          notionToken: "ntn_test_fake_token",
        });

        await runCore(
          initLibraryCommand({
            rootPageId: TEST_LIBRARY_ID,
            exportDirs: [exportRoot],
            addDefaultExports: false,
            profiles: ["default"],
          }),
        );
        const cfgJson = JSON.parse(await fsp.readFile(configPath, "utf8"));
        cfgJson.local_upstreams = [{ dir: ownedRepoDir, source: "my-owned" }];
        await fsp.writeFile(configPath, `${JSON.stringify(cfgJson, null, 2)}\n`, "utf8");

        // Owned Git-backed skill carrying a >=32 KB self-contained Base64 bundle (not stored in Notion blocks)
        const bigB64 = Buffer.from(
          Array.from({ length: 26_000 }, (_, idx) => (idx * 59 + 11) & 0xff),
        ).toString("base64");
        const enc = new TextEncoder();
        fakeUpstream.setRepo(ownedRepoUrl, "main", "b".repeat(40), [
          {
            path: "skills/bundled-cli/SKILL.md",
            bytes: enc.encode(
              '---\nname: "bundled-cli"\ndescription: "Owned Git-backed bundled CLI"\n---\n# Bundled CLI\n',
            ),
          },
          {
            path: "skills/bundled-cli/scripts/cli",
            bytes: enc.encode(`const BUNDLE_B64 = "${bigB64}";\nconsole.log(BUNDLE_B64.length);\n`),
          },
        ]);
        await runCore(
          addSourceCommand({
            repoUrl: ownedRepoUrl,
            name: "my-owned",
            visibility: "discoverable",
            profiles: ["default"],
            scenes: ["ops"],
          }),
        );

        // Native skill containing a 9-line retained-resource placeholder stub
        const stubDir = nodePath.join(tmpRoot, "legacy-stub-skill");
        await fsp.mkdir(nodePath.join(stubDir, "scripts"), { recursive: true });
        await fsp.writeFile(
          nodePath.join(stubDir, "SKILL.md"),
          '---\nname: "legacy-stub-skill"\ndescription: "Skill with retained stub"\n---\n# Legacy Stub\n',
          "utf8",
        );
        await fsp.writeFile(
          nodePath.join(stubDir, "scripts", "smoke.sh"),
          [
            "This page manages an exact retained resource. Its description is editable; the file bytes are retained separately.",
            `SHA-256: ${sampleSha}`,
            "Bytes: 1368",
            "",
          ].join("\n"),
          "utf8",
        );
        const newStubRes = await invokeCliCaptured(
          ["new", stubDir, "--no-adopt", "--discoverable", "--scenes", "ops", "--json"],
          coreLayer,
        );
        expect(newStubRes.status).toBe(0);

        const docWarnRes = await invokeCliCaptured(["doctor", "--json"], coreLayer);
        expect(docWarnRes.status).toBe(0);
        const docWarnJson = JSON.parse(docWarnRes.stdout);
        const stubCheck = docWarnJson.checks.find((c: any) => c.name === "retained_resource_stub");
        expect(stubCheck).toBeDefined();
        expect(stubCheck.status).toBe("warn");
        expect(stubCheck.detail).toContain("legacy-stub-skill [scripts/smoke.sh:1]");

        // Pure Git-backed owned skill without Notion file overlays passes authoring_portability!
        const authCheck = docWarnJson.checks.find((c: any) => c.name === "authoring_portability");
        expect(authCheck).toBeDefined();
        expect(authCheck.status).toBe("pass");

        // Hydrating the stub transitions retained_resource_stub to pass
        const editRes = await invokeCliCaptured(["edit", "legacy-stub-skill"], coreLayer);
        expect(editRes.status).toBe(0);
        const workdir = editRes.stdout.trim();
        await fsp.writeFile(
          nodePath.join(workdir, "scripts", "smoke.sh"),
          "#!/usr/bin/env bash\necho hydrated\n",
          "utf8",
        );
        const pushRes = await invokeCliCaptured(["push", "legacy-stub-skill", "--json"], coreLayer);
        expect(pushRes.status).toBe(0);

        const docPassRes = await invokeCliCaptured(["doctor", "--json"], coreLayer);
        const docPassJson = JSON.parse(docPassRes.stdout);
        const stubPassCheck = docPassJson.checks.find(
          (c: any) => c.name === "retained_resource_stub",
        );
        expect(stubPassCheck).toBeDefined();
        expect(stubPassCheck.status).toBe("pass");
      } finally {
        if (prevConfigEnv === undefined) Reflect.deleteProperty(process.env, "NTN_SKILLS_CONFIG");
        else process.env.NTN_SKILLS_CONFIG = prevConfigEnv;
        if (prevHomeEnv === undefined) Reflect.deleteProperty(process.env, "NTN_SKILLS_HOME");
        else process.env.NTN_SKILLS_HOME = prevHomeEnv;
        if (prevQuiet === undefined) Reflect.deleteProperty(process.env, "NTN_SKILLS_QUIET");
        else process.env.NTN_SKILLS_QUIET = prevQuiet;
        await removeInternalCachePath(tmpRoot).catch(() => undefined);
        await cleanupSandboxTrashBucket(tmpRoot);
      }
    });
  });
});
