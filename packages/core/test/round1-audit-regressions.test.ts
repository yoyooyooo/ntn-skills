import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as nodePath from "node:path";
import { fileURLToPath } from "node:url";
import { Effect } from "effect";
import { installBundledSkill } from "../../cli/src/bundled-skill.ts";
import {
  AuthError,
  ConflictError,
  NotionApiError,
  PreviewDriftError,
  StoreError,
  StorePort,
  TEST_LIBRARY_ID,
  UpstreamError,
  abortWorkdirCommand,
  abortWorkdirsBatchCommand,
  addSourceCommand,
  assertSafeAdoptTarget,
  assertTestModeSafeTargetPath,
  atomicReplaceDirectorySymlink,
  cleanWorkdirsWithReportCommand,
  createNewSkillCommand,
  createNewSkillsBatchCommand,
  diffWorkdirCommand,
  doctorCommand,
  editOrPullSkillCommand,
  exportCommand,
  formatStructuredCliError,
  infoSourceCommand,
  initLibraryCommand,
  inspectAdoptTargetSafety,
  isDirectChildOfWorkRoot,
  loadExportSpecFile,
  loadSkillCommand,
  looksLikeExplicitFilesystemPath,
  moveToSystemTrash,
  planExportTarget,
  publishExportTarget,
  pushOverwriteDirectoryCommand,
  pushWorkdirCommand,
  pushWorkdirsBatchCommand,
  reconcileLocalUpstreamsCommand,
  removeInternalCachePath,
  resolveConfiguredExports,
  resolveHomePath,
  resolveSkillLocalPaths,
  resolveSpecRelativePath,
  resolveStorePaths,
  resolveWorkdirTarget,
  setSkillMetaCommand,
  sha256Hex,
  statusCommand,
  syncCommand,
  syncSourceSkillsCommand,
  unsealDirectoryTreeWritable,
  upstreamCheckOrApplyCommand,
  withScopedEnvOverrides,
} from "../src/core.public.ts";
import {
  auditExportRootsOffline,
  auditLocalUpstreamsOffline,
  auditOpenWorkdirsOffline,
  collectLibraryCatalogWarnings,
  readBackgroundJobReportsOffline,
} from "../src/sync/workbench-audit.ts";
import { cleanupSandboxTrashBucket, withProcessEnvLock } from "./preload.ts";
import { withCoreSandbox } from "./test-harness.ts";

const REPO_ROOT = nodePath.resolve(
  nodePath.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
);

describe("Round-1 blind-audit regressions: cross-platform safety, adopt/workdir guards, copy ignore & multi-source disambiguation", () => {
  test("1. [P0-A2/A3/A4] Windows path expansion, trailing-slash stripping, .cache/exec-tmp dangling symlink escape guard, 0o444 asset overwrite & win32 junction replace", async () => {
    const tmp = await fsp.mkdtemp(nodePath.join(os.tmpdir(), "ntn-r1-a234-"));
    const fakeHome = nodePath.join(tmp, "home");
    const fakeXdgCfg = nodePath.join(tmp, "xdg-cfg");
    const fakeXdgData = nodePath.join(tmp, "xdg-data");
    await fsp.mkdir(fakeHome, { recursive: true });

    const repoExecTmp = nodePath.join(REPO_ROOT, ".cache", "exec-tmp");
    const escapeSandbox = nodePath.join(repoExecTmp, `r1-escape-test-${process.pid}-${Date.now()}`);
    try {
      // 1) resolveHomePath supports `~\`, `$HOME\`, `${HOME}\`, `$XDG_*\` and strips trailing `/` or `\`
      await withScopedEnvOverrides(
        {
          HOME: fakeHome,
          XDG_CONFIG_HOME: fakeXdgCfg,
          XDG_DATA_HOME: fakeXdgData,
        },
        async () => {
          expect(resolveHomePath("~")).toBe(nodePath.resolve(fakeHome));
          expect(resolveHomePath("~\\agents\\skills\\")).toBe(
            nodePath.join(nodePath.resolve(fakeHome), "agents", "skills"),
          );
          expect(resolveHomePath("~/agents/skills///")).toBe(
            nodePath.join(nodePath.resolve(fakeHome), "agents", "skills"),
          );
          expect(resolveHomePath("$HOME\\sub\\leaf\\")).toBe(
            nodePath.join(nodePath.resolve(fakeHome), "sub", "leaf"),
          );
          expect(resolveHomePath("${HOME}\\sub2\\")).toBe(
            nodePath.join(nodePath.resolve(fakeHome), "sub2"),
          );
          expect(resolveHomePath("$XDG_CONFIG_HOME\\ntn-skills\\config.json")).toBe(
            nodePath.join(nodePath.resolve(fakeXdgCfg), "ntn-skills", "config.json"),
          );
          expect(resolveHomePath("${XDG_CONFIG_HOME}\\ntn-skills\\")).toBe(
            nodePath.join(nodePath.resolve(fakeXdgCfg), "ntn-skills"),
          );
          expect(resolveHomePath("$XDG_DATA_HOME\\ntn-skills\\")).toBe(
            nodePath.join(nodePath.resolve(fakeXdgData), "ntn-skills"),
          );
          expect(resolveHomePath("${XDG_DATA_HOME}\\ntn-skills\\")).toBe(
            nodePath.join(nodePath.resolve(fakeXdgData), "ntn-skills"),
          );
          // [P2-A1] Redundant leading separators (`~//foo`, `~\\foo`) never collapse to filesystem root `/foo`
          expect(resolveHomePath("~//agents//skills//")).toBe(
            nodePath.join(nodePath.resolve(fakeHome), "agents", "skills"),
          );
          expect(resolveHomePath("~\\\\agents\\\\skills\\\\")).toBe(
            nodePath.join(nodePath.resolve(fakeHome), "agents", "skills"),
          );
          expect(resolveHomePath("$HOME//sub//leaf")).toBe(
            nodePath.join(nodePath.resolve(fakeHome), "sub", "leaf"),
          );
          // [P1-A1] Windows backslash home/XDG prefixes inside external `--spec` / `include_exports` JSON expand to user home
          const specDir = nodePath.join(tmp, "external-specs");
          await fsp.mkdir(specDir, { recursive: true });
          const winSpecFile = nodePath.join(specDir, "win-exports.json");
          await fsp.writeFile(
            winSpecFile,
            JSON.stringify({
              exports: [
                { dir: "~\\.agents\\skills:copy" },
                { dir: "$HOME\\.codex\\skills" },
                { dir: "${XDG_CONFIG_HOME}\\ntn-skills\\custom" },
              ],
            }),
            "utf8",
          );
          expect(resolveSpecRelativePath("~\\.agents\\skills", winSpecFile)).toBe(
            nodePath.join(nodePath.resolve(fakeHome), ".agents", "skills"),
          );
          const loadedWinSpec = await Effect.runPromise(
            loadExportSpecFile({ specPath: winSpecFile }),
          );
          expect(loadedWinSpec.targets[0]?.dir).toBe(
            nodePath.join(nodePath.resolve(fakeHome), ".agents", "skills"),
          );
          expect(loadedWinSpec.targets[0]?.mode).toBe("copy");
          expect(loadedWinSpec.targets[1]?.dir).toBe(
            nodePath.join(nodePath.resolve(fakeHome), ".codex", "skills"),
          );
          expect(loadedWinSpec.targets[2]?.dir).toBe(
            nodePath.join(nodePath.resolve(fakeXdgCfg), "ntn-skills", "custom"),
          );
        },
      );

      // 2) [P0-A3] production_guard allows genuine <repoRoot>/.cache/exec-tmp paths,
      //    blocks arbitrary `.cache/exec-tmp` substrings under real HOME,
      //    and blocks BOTH live and dangling symlinks inside `<repoRoot>/.cache/exec-tmp` escaping into real HOME!
      const mockRealHome = nodePath.join(tmp, "mock-real-home");
      const mockRealAgents = nodePath.join(mockRealHome, ".agents", "skills");
      await fsp.mkdir(mockRealAgents, { recursive: true });
      await fsp.mkdir(escapeSandbox, { recursive: true });
      const liveEscapeLink = nodePath.join(escapeSandbox, "live-home-link");
      const danglingEscapeLink = nodePath.join(escapeSandbox, "dangling-leaf-link");
      await fsp.symlink(mockRealAgents, liveEscapeLink);
      await fsp.symlink(
        nodePath.join(mockRealAgents, "nonexistent-victim-skill"),
        danglingEscapeLink,
      );

      await withProcessEnvLock(async () => {
        const prevRealHome = process.env.NTN_SKILLS_REAL_HOME;
        const prevTestOnly = process.env.NTN_SKILLS_TEST_ONLY;
        process.env.NTN_SKILLS_REAL_HOME = mockRealHome;
        process.env.NTN_SKILLS_TEST_ONLY = "1";
        try {
          // Genuine file inside repo `.cache/exec-tmp` is permitted even if repo itself were under realHome
          expect(() =>
            assertTestModeSafeTargetPath(nodePath.join(escapeSandbox, "safe-child.txt"), "write"),
          ).not.toThrow();

          // Forged `.cache/exec-tmp` substring directly inside real HOME is blocked!
          expect(() =>
            assertTestModeSafeTargetPath(
              nodePath.join(mockRealHome, "forged", ".cache", "exec-tmp", "evil"),
              "write",
            ),
          ).toThrow(ConflictError);

          // Live symlink inside `<repoRoot>/.cache/exec-tmp` pointing into real HOME is blocked!
          expect(() =>
            assertTestModeSafeTargetPath(nodePath.join(liveEscapeLink, "pwn.txt"), "write"),
          ).toThrow(/Blocked write targeting real host HOME/);

          // Dangling leaf symlink inside `<repoRoot>/.cache/exec-tmp` pointing into real HOME is ALSO blocked!
          expect(() => assertTestModeSafeTargetPath(danglingEscapeLink, "write")).toThrow(
            /Blocked write targeting real host HOME/,
          );
        } finally {
          if (prevRealHome === undefined)
            Reflect.deleteProperty(process.env, "NTN_SKILLS_REAL_HOME");
          else process.env.NTN_SKILLS_REAL_HOME = prevRealHome;
          if (prevTestOnly === undefined)
            Reflect.deleteProperty(process.env, "NTN_SKILLS_TEST_ONLY");
          else process.env.NTN_SKILLS_TEST_ONLY = prevTestOnly;
        }
      });

      // 3) [P0-A4] atomicReplaceDirectorySymlink works under simulated `win32` ("junction" + pre-unlink) and POSIX
      const targetA = nodePath.join(tmp, "target-a");
      const targetB = nodePath.join(tmp, "target-b");
      await fsp.mkdir(targetA, { recursive: true });
      await fsp.mkdir(targetB, { recursive: true });
      await fsp.writeFile(nodePath.join(targetA, "marker.txt"), "A", "utf8");
      await fsp.writeFile(nodePath.join(targetB, "marker.txt"), "B", "utf8");
      const winLink = nodePath.join(tmp, "links", "win-junction");
      await atomicReplaceDirectorySymlink(targetA, winLink, { platform: "win32" });
      expect(await fsp.readFile(nodePath.join(winLink, "marker.txt"), "utf8")).toBe("A");
      await atomicReplaceDirectorySymlink(targetB, winLink, { platform: "win32" });
      expect(await fsp.readFile(nodePath.join(winLink, "marker.txt"), "utf8")).toBe("B");

      // 4) [P0-A4] putCachedAsset idempotently handles existing 0o444 read-only file & corrupted file without leaking `.tmp`
      await withCoreSandbox(async ({ homeDir, runWithFake }) => {
        const payload = new TextEncoder().encode("immutable asset bytes");
        const sha = sha256Hex(payload);
        const dest1 = await runWithFake(
          Effect.gen(function* () {
            const store = yield* StorePort;
            return yield* store.putCachedAsset(sha, payload);
          }),
        );
        const st1 = await fsp.stat(dest1);
        expect(st1.mode & 0o222).toBe(0);
        // Second putCachedAsset on identical 0o444 file hits fast path without EPERM or .tmp leak
        const dest2 = await runWithFake(
          Effect.gen(function* () {
            const store = yield* StorePort;
            return yield* store.putCachedAsset(sha, payload);
          }),
        );
        expect(dest2).toBe(dest1);
        // Corrupt the 0o444 file on disk and ensure putCachedAsset unseals & heals it cleanly
        await fsp.chmod(dest1, 0o644);
        await fsp.writeFile(dest1, "corrupted", "utf8");
        await fsp.chmod(dest1, 0o444);
        await runWithFake(
          Effect.gen(function* () {
            const store = yield* StorePort;
            return yield* store.putCachedAsset(sha, payload);
          }),
        );
        const assetEntries = await fsp.readdir(nodePath.join(homeDir, "assets"));
        expect(assetEntries.filter((n) => n.endsWith(".tmp"))).toEqual([]);
      });
    } finally {
      await fsp.rm(escapeSandbox, { recursive: true, force: true }).catch(() => undefined);
      await removeInternalCachePath(tmp).catch(() => undefined);
      await cleanupSandboxTrashBucket(tmp);
    }
  });

  test("2. [P0-A5 & P1-A1..A4] :copy v2 ignores .DS_Store/.ntn-managed-copy.json, blockedFiles (.env) marks workdir dirty, export suffix stripping, and _bundled/_router-* rescue hints", async () => {
    await withCoreSandbox(
      async ({ tmpRoot, homeDir, copyExportDir, fakeUpstream, runWithFake, seedFakeSkill }) => {
        await runWithFake(
          initLibraryCommand({
            rootPageId: TEST_LIBRARY_ID,
            addDefaultExports: false,
            exportDirs: [`${copyExportDir}:copy`],
          }),
        );

        // 1) [P1-A2] initLibraryCommand & resolveConfiguredExports strip `:copy` suffix cleanly
        const cfgAfterInit = await runWithFake(
          Effect.gen(function* () {
            const store = yield* StorePort;
            return yield* store.readConfig();
          }),
        );
        expect(cfgAfterInit.exports[0]?.dir).toBe(copyExportDir);
        expect(cfgAfterInit.exports[0]?.mode).toBe("copy");

        // Manually inject raw `:copy:writable` suffix in config.json to verify legacy config tolerance
        const legacyCopyDir = nodePath.join(tmpRoot, "legacy-copy-dir");
        await runWithFake(
          Effect.gen(function* () {
            const store = yield* StorePort;
            yield* store.writeConfig({
              ...cfgAfterInit,
              exports: [
                ...cfgAfterInit.exports,
                { dir: `${legacyCopyDir}:copy:writable`, mode: "symlink" },
              ],
            });
          }),
        );
        const resolvedExps = await runWithFake(
          Effect.gen(function* () {
            const store = yield* StorePort;
            const cfg = yield* store.readConfig();
            return yield* resolveConfiguredExports(cfg, store.paths.configPath);
          }),
        );
        const legacyResolved = resolvedExps.targets.find((t) => t.target.dir === legacyCopyDir);
        expect(legacyResolved?.target.mode).toBe("copy");
        expect(legacyResolved?.target.writable).toBe(true);

        // 2) [P0-A5] Upstream repo containing `.DS_Store` & `.ntn-managed-copy.json` never deadlocks `:copy` into `dirty_managed_copy`
        const repoUrl = "https://github.com/acme/copy-ignore-kit";
        const commit = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        fakeUpstream.setRepo(repoUrl, "main", commit, [
          {
            path: "skills/clean-copy/SKILL.md",
            bytes: new TextEncoder().encode(
              '---\nname: "clean-copy"\ndescription: "Clean copy test"\n---\n# Clean Copy\n',
            ),
            executable: false,
          },
          {
            path: "skills/clean-copy/.DS_Store",
            bytes: new Uint8Array([0, 1, 2, 3]),
            executable: false,
          },
          {
            path: "skills/clean-copy/.ntn-managed-copy.json",
            bytes: new TextEncoder().encode('{"stale":true}\n'),
            executable: false,
          },
          {
            path: "skills/clean-copy/scripts/run.sh",
            bytes: new TextEncoder().encode("#!/usr/bin/env bash\necho ok\n"),
            executable: true,
          },
        ]);
        await runWithFake(
          addSourceCommand({
            name: "copy-ignore-kit",
            repoUrl,
            ref: "main",
            policy: "track",
            registerAll: true,
            visibility: "discoverable",
          }),
        );
        await runWithFake(
          exportCommand({
            toDir: `${copyExportDir}:copy`,
            skills: ["clean-copy"],
          }),
        );
        // Inject `.DS_Store`, `Thumbs.db`, and `desktop.ini` into exported `:copy` target and re-export: must NOT report dirty_managed_copy!
        const exportedCopySkillDir = nodePath.join(copyExportDir, "clean-copy");
        await fsp.chmod(exportedCopySkillDir, 0o755);
        await fsp.writeFile(nodePath.join(exportedCopySkillDir, ".DS_Store"), "finder-noise");
        await fsp.writeFile(nodePath.join(exportedCopySkillDir, "Thumbs.db"), "explorer-thumbs");
        await fsp.writeFile(
          nodePath.join(exportedCopySkillDir, "desktop.ini"),
          "[.ShellClassInfo]",
        );
        await fsp.chmod(exportedCopySkillDir, 0o555);
        const reexportRep = await runWithFake(
          exportCommand({
            toDir: `${copyExportDir}:copy`,
            skills: ["clean-copy"],
          }),
        );
        expect(reexportRep.targets[0]?.skippedConflicts ?? []).toEqual([]);

        // 3) [P2-A3] Tampered `_bundled` (ntn-skills) and `_router-*` (skill-catalog) `:copy` targets emit dedicated rescue hints!
        seedFakeSkill({
          name: "catalog-member",
          description: "Discoverable skill",
          visibility: "discoverable",
          markdownBody: "# Discoverable\n",
        });
        await installBundledSkill({
          destDir: `${copyExportDir}:copy`,
          storeRoot: nodePath.join(homeDir, "store"),
        });
        await runWithFake(syncCommand({ force: true, dedupeWindowMs: 0 }));

        const bundledCopyDir = nodePath.join(copyExportDir, "ntn-skills");
        const routerCopyDir = nodePath.join(copyExportDir, "skill-catalog");
        await unsealDirectoryTreeWritable(bundledCopyDir);
        await fsp.appendFile(nodePath.join(bundledCopyDir, "SKILL.md"), "\n# local tamper\n");
        await unsealDirectoryTreeWritable(routerCopyDir);
        await fsp.appendFile(nodePath.join(routerCopyDir, "SKILL.md"), "\n# router tamper\n");

        const stAfterTamper = await runWithFake(statusCommand());
        const dirtyBundled = stAfterTamper.exportAudit.dirtyManagedCopies.find(
          (d) => d.name === "ntn-skills",
        );
        const dirtyRouter = stAfterTamper.exportAudit.dirtyManagedCopies.find(
          (d) => d.name === "skill-catalog",
        );
        expect(dirtyBundled?.rescueCommand).toBe(
          `ntn-skills skill --install --dest "${copyExportDir}:copy" --force`,
        );
        expect(dirtyRouter?.rescueCommand).toBe(
          `ntn-skills export --to "${copyExportDir}:copy" --force`,
        );

        // Ad-hoc export on tampered router copy fails closed with the dedicated `--force` rescue hint
        await expect(
          runWithFake(exportCommand({ toDir: `${copyExportDir}:copy`, dryRun: true })),
        ).rejects.toThrow(`ntn-skills export --to "${copyExportDir}:copy" --force`);

        // 4) [P1-A1] Adding a blocked file (`.env`) inside an otherwise untouched workdir marks it DIRTY everywhere
        const editRes = await runWithFake(editOrPullSkillCommand({ name: "clean-copy" }));
        await fsp.writeFile(nodePath.join(editRes.workdir, ".env"), "SECRET_KEY=hunter2\n", "utf8");

        const diffRep = await runWithFake(diffWorkdirCommand({ workdir: editRes.workdir }));
        expect(diffRep.blockedFiles?.map((b) => b.path)).toContain(".env");

        const statusWithEnv = await runWithFake(statusCommand());
        expect(statusWithEnv.openWorkdirs.dirty).toBe(1);
        expect(statusWithEnv.openWorkdirs.clean).toBe(0);
        expect(
          statusWithEnv.openWorkdirs.items[0]?.changedPaths.some((p) => p.includes(".env")),
        ).toBe(true);

        // `abort --unchanged` and `work clean` MUST skip the `.env`-tainted workdir!
        const abortUnchanged = await runWithFake(abortWorkdirsBatchCommand({ unchanged: true }));
        expect(abortUnchanged.trashedWorkdirs).toEqual([]);
        expect(abortUnchanged.skippedDirty.length).toBe(1);

        const cleanRep = await runWithFake(cleanWorkdirsWithReportCommand({ olderThanDays: 0 }));
        expect(cleanRep.cleaned).toEqual([]);
        expect(cleanRep.skippedDirty.length).toBe(1);
        expect(fs.existsSync(nodePath.join(editRes.workdir, ".env"))).toBe(true);
      },
    );
  });

  test("3. [P0-B1 & P0-B2] assertSafeAdoptTarget blocks dangerous roots & protects symlinks; bare workdir resolution ignores cwd hijack; abort/push preserve external workdirs", async () => {
    await withCoreSandbox(
      async ({ tmpRoot, homeDir, configPath, exportDir, runWithFake, seedFakeSkill }) => {
        const childExportDir = nodePath.join(exportDir, "nested-profile-root");
        await fsp.mkdir(childExportDir, { recursive: true });
        await runWithFake(
          initLibraryCommand({
            rootPageId: TEST_LIBRARY_ID,
            addDefaultExports: false,
            exportDirs: [exportDir, childExportDir],
          }),
        );
        seedFakeSkill({
          name: "alpha-tool",
          description: "Alpha tool",
          markdownBody: "# Alpha v1\n",
        });
        await runWithFake(syncCommand({ force: true, dedupeWindowMs: 0 }));

        const storePaths = resolveStorePaths({ homeDir, configPath });
        const fakeCwd = nodePath.join(tmpRoot, "user-project-cwd");
        await fsp.mkdir(fakeCwd, { recursive: true });
        const gitRepoSkill = nodePath.join(tmpRoot, "git-repo-skill");
        await fsp.mkdir(nodePath.join(gitRepoSkill, ".git"), { recursive: true });
        await fsp.writeFile(
          nodePath.join(gitRepoSkill, "SKILL.md"),
          '---\nname: "git-bound"\ndescription: "Git repo root"\n---\n# Git\n',
          "utf8",
        );

        const safetyCtx = {
          storePaths,
          configuredExportDirs: [exportDir, `${childExportDir}:copy`],
          cwd: fakeCwd,
          homeDir: nodePath.join(tmpRoot, "sandbox-user-home"),
        };
        await fsp.mkdir(safetyCtx.homeDir, { recursive: true });

        // High-risk targets MUST all report `safe: false` and throw `ConflictError(unsafe_adopt_target)`!
        for (const badTarget of [
          nodePath.parse(tmpRoot).root,
          safetyCtx.homeDir,
          fakeCwd,
          storePaths.homeDir,
          storePaths.storeRoot,
          storePaths.workRoot,
          nodePath.dirname(configPath),
          exportDir,
          childExportDir, // Nested child export root itself MUST be rejected despite residing inside parent exportDir!
          gitRepoSkill,
        ]) {
          const insp = await inspectAdoptTargetSafety(badTarget, safetyCtx);
          expect(insp.safe).toBe(false);
          let caught: unknown;
          try {
            await assertSafeAdoptTarget(badTarget, safetyCtx);
          } catch (err) {
            caught = err;
          }
          expect(caught).toBeInstanceOf(ConflictError);
          expect((caught as ConflictError).kind).toBe("unsafe_adopt_target");
        }

        // Explicit `--adopt` on a `.git` repo root fails on `new` (single & batch) and `push --overwrite`,
        // while default auto-adopt inside export root skips trashing a nested `.git` repo root safely!
        await expect(
          runWithFake(
            createNewSkillCommand({
              dir: gitRepoSkill,
              adopt: true,
            }),
          ),
        ).rejects.toThrow(/Refusing --adopt/);

        await expect(
          runWithFake(
            pushOverwriteDirectoryCommand({
              dir: gitRepoSkill,
              toSkillName: "alpha-tool",
              adopt: true,
            }),
          ),
        ).rejects.toThrow(/Refusing --adopt/);

        await expect(
          runWithFake(
            createNewSkillsBatchCommand({
              dirs: [gitRepoSkill],
              adopt: true,
            }),
          ),
        ).rejects.toThrow(/Refusing --adopt/);

        // Symlink inside export root pointing to a sealed 0o444 external directory:
        // `--adopt` unlinks/trashes ONLY the symlink and NEVER runs `unsealDirectoryTreeWritable` on the target!
        const sealedExternal = nodePath.join(tmpRoot, "sealed-external-skill");
        await fsp.mkdir(sealedExternal, { recursive: true });
        const sealedMd = nodePath.join(sealedExternal, "SKILL.md");
        await fsp.writeFile(
          sealedMd,
          '---\nname: "alpha-tool"\ndescription: "From symlink"\n---\n# Symlink Body\n',
          "utf8",
        );
        await fsp.chmod(sealedMd, 0o444);
        const exportSymlink = nodePath.join(exportDir, "alpha-tool");
        await fsp.unlink(exportSymlink).catch(() => undefined);
        await fsp.symlink(sealedExternal, exportSymlink);

        // Use trailing slash on sourceDir to prove `nodePath.resolve` prevents `lstat("symlink/")` dereferencing!
        const pushSymlinkRep = await runWithFake(
          pushOverwriteDirectoryCommand({
            dir: `${exportSymlink}/`,
            toSkillName: "alpha-tool",
            adopt: true,
          }),
        );
        expect(pushSymlinkRep.adoptedSourceDir).toBe(true);
        // Sealed external target file permissions MUST remain untouched (`0o444`, zero write bits)!
        const sealedStatAfter = await fsp.stat(sealedMd);
        expect(sealedStatAfter.mode & 0o222).toBe(0);

        // [P0-B2] Bare skill name resolution MUST NOT be hijacked by an ordinary `./alpha-tool` folder in `cwd`!
        expect(looksLikeExplicitFilesystemPath("alpha-tool")).toBe(false);
        expect(looksLikeExplicitFilesystemPath("my-src/alpha-tool")).toBe(false);
        expect(looksLikeExplicitFilesystemPath("./alpha-tool")).toBe(true);
        expect(looksLikeExplicitFilesystemPath("../alpha-tool")).toBe(true);
        expect(looksLikeExplicitFilesystemPath("~/alpha-tool")).toBe(true);
        expect(looksLikeExplicitFilesystemPath("C:\\work\\alpha-tool")).toBe(true);

        const managedEdit = await runWithFake(editOrPullSkillCommand({ name: "alpha-tool" }));
        expect(await isDirectChildOfWorkRoot(managedEdit.workdir, storePaths.workRoot)).toBe(true);

        const hijackDir = nodePath.join(fakeCwd, "alpha-tool");
        await fsp.mkdir(hijackDir, { recursive: true });
        await fsp.writeFile(nodePath.join(hijackDir, "README.md"), "unrelated folder", "utf8");

        const origCwd = process.cwd();
        process.chdir(fakeCwd);
        try {
          // Bare `"alpha-tool"` resolves to the managed workspace in `workRoot`, ignoring `./alpha-tool` in `cwd`!
          const resolvedBare = await runWithFake(
            resolveWorkdirTarget({ target: "alpha-tool", mode: "diff" }),
          );
          expect(resolvedBare.workdir).toBe(managedEdit.workdir);

          // Managed workspace folder basename also resolves directly inside `workRoot`
          const resolvedByFolder = await runWithFake(
            resolveWorkdirTarget({
              target: nodePath.basename(managedEdit.workdir),
              mode: "push",
            }),
          );
          expect(resolvedByFolder.workdir).toBe(managedEdit.workdir);

          // Explicit `./alpha-tool` DOES inspect the filesystem path and suggests `--overwrite`
          await expect(
            runWithFake(resolveWorkdirTarget({ target: "./alpha-tool", mode: "push" })),
          ).rejects.toThrow(/--overwrite/);
        } finally {
          process.chdir(origCwd);
        }

        // External pulled directory (`pull alpha-tool <externalDir>`):
        // - `abort` MUST reject with `ConflictError(foreign_target)` and leave directory intact!
        // - `push` (single and batch) MUST push changes to Notion WITHOUT trashing the external directory!
        const externalPullDir = nodePath.join(
          tmpRoot,
          "external-business-checkout",
          "alpha-pulled",
        );
        await runWithFake(
          editOrPullSkillCommand({
            name: "alpha-tool",
            targetDir: externalPullDir,
          }),
        );
        expect(await isDirectChildOfWorkRoot(externalPullDir, storePaths.workRoot)).toBe(false);

        await expect(runWithFake(abortWorkdirCommand(externalPullDir))).rejects.toThrow(
          /outside managed workspaces root/,
        );
        await expect(
          runWithFake(abortWorkdirsBatchCommand({ targets: [externalPullDir] })),
        ).rejects.toThrow(/outside managed workspaces root/);
        expect(fs.existsSync(nodePath.join(externalPullDir, "SKILL.md"))).toBe(true);

        await fsp.writeFile(
          nodePath.join(externalPullDir, "SKILL.md"),
          '---\nname: "alpha-tool"\ndescription: "Alpha tool"\n---\n# Alpha External Push v2\n',
          "utf8",
        );
        const singleExtPush = await runWithFake(
          pushWorkdirCommand({ workdir: externalPullDir, force: true }),
        );
        expect(singleExtPush.workdirCleaned).toBe(false);
        expect(fs.existsSync(nodePath.join(externalPullDir, "SKILL.md"))).toBe(true);

        await fsp.writeFile(
          nodePath.join(externalPullDir, "SKILL.md"),
          '---\nname: "alpha-tool"\ndescription: "Alpha tool"\n---\n# Alpha External Batch Push v3\n',
          "utf8",
        );
        const batchExtPush = await runWithFake(
          pushWorkdirsBatchCommand({ dirs: [externalPullDir], force: true }),
        );
        expect(batchExtPush.pushed.length).toBe(1);
        expect(batchExtPush.pushed[0]?.workdirCleaned).toBe(false);
        expect(fs.existsSync(nodePath.join(externalPullDir, "SKILL.md"))).toBe(true);
      },
    );
  });

  test("4. [P0-B4 & P1-B5..B7] Multi-source collision disambiguation, by-source/native/<slug> symlinks, cross-profile conflict scope, local_upstreams native/<skill> & absorbed localPatch auto-zero", async () => {
    await withCoreSandbox(
      async ({
        tmpRoot,
        homeDir,
        exportDir,
        fakeNotion,
        fakeUpstream,
        runWithFake,
        seedFakeSkill,
      }) => {
        await runWithFake(
          initLibraryCommand({
            rootPageId: TEST_LIBRARY_ID,
            addDefaultExports: false,
            exportDirs: [exportDir],
          }),
        );

        // 1) [P1-B5] Native skill creates `by-source/native/<slug>` symlink, even when colliding with an upstream skill!
        const nativeSk = seedFakeSkill({
          name: "shared-helper",
          description: "Native helper",
          visibility: "discoverable",
          markdownBody: "# Native Shared Helper\n",
        });
        const repoA = "https://github.com/acme/source-alpha";
        const repoB = "https://github.com/acme/source-beta";
        const sha1 = "1111111111111111111111111111111111111111";
        const sha2 = "2222222222222222222222222222222222222222";
        fakeUpstream.setRepo(repoA, "main", sha1, [
          {
            path: "skills/shared-helper/SKILL.md",
            bytes: new TextEncoder().encode(
              '---\nname: "shared-helper"\ndescription: "Alpha helper"\n---\n# Alpha Shared Helper\n',
            ),
            executable: false,
          },
          {
            path: "skills/patch-absorb/SKILL.md",
            bytes: new TextEncoder().encode(
              '---\nname: "patch-absorb"\ndescription: "Patch absorb test"\n---\n## Usage\nRun v1 command.\n',
            ),
            executable: false,
          },
        ]);
        fakeUpstream.setRepo(repoB, "main", sha1, [
          {
            path: "skills/shared-helper/SKILL.md",
            bytes: new TextEncoder().encode(
              '---\nname: "shared-helper"\ndescription: "Beta helper"\n---\n# Beta Shared Helper\n',
            ),
            executable: false,
          },
        ]);

        await runWithFake(
          addSourceCommand({
            name: "source-alpha",
            repoUrl: repoA,
            ref: "main",
            policy: "track",
            registerAll: true,
            visibility: "discoverable",
          }),
        );
        await runWithFake(
          addSourceCommand({
            name: "source-beta",
            repoUrl: repoB,
            ref: "main",
            policy: "track",
            registerAll: true,
            visibility: "discoverable",
          }),
        );
        // Seed colliding active `shared-helper` rows under source-alpha and source-beta (since addSourceCommand guards duplicates by default)
        const srcAlpha = [...fakeNotion.sources.values()].find((s) => s.name === "source-alpha")!;
        const srcBeta = [...fakeNotion.sources.values()].find((s) => s.name === "source-beta")!;
        seedFakeSkill({
          name: "shared-helper",
          description: "Alpha helper",
          visibility: "discoverable",
          markdownBody: "# Alpha Shared Helper\n",
          originSourceId: srcAlpha.id,
          sourcePath: "skills/shared-helper",
        });
        seedFakeSkill({
          name: "shared-helper",
          description: "Beta helper",
          visibility: "discoverable",
          markdownBody: "# Beta Shared Helper\n",
          originSourceId: srcBeta.id,
          sourcePath: "skills/shared-helper",
        });
        await runWithFake(syncCommand({ force: true, dedupeWindowMs: 0 }));

        // Verify `by-source/native/shared-helper/SKILL.md` exists and resolves cleanly!
        const nativeBySourceMd = nodePath.join(
          homeDir,
          "by-source",
          "native",
          "shared-helper",
          "SKILL.md",
        );
        expect(await fsp.readFile(nativeBySourceMd, "utf8")).toContain("# Native Shared Helper");
        const loadedNative = await runWithFake(loadSkillCommand({ name: "native/shared-helper" }));
        expect(loadedNative.entry.skillId).toBe(nativeSk.id);
        const localPaths = await resolveSkillLocalPaths(
          resolveStorePaths({ homeDir }),
          loadedNative.entry,
        );
        expect(localPaths.bySourcePath).toBe(
          nodePath.join(homeDir, "by-source", "native", "shared-helper"),
        );

        // `skill-catalog` scene file MUST reference `by-source/native/shared-helper/SKILL.md` (not missing `by-name/shared-helper`)!
        expect(fs.existsSync(nodePath.join(homeDir, "by-name", "shared-helper"))).toBe(false);
        expect(fs.existsSync(nativeBySourceMd)).toBe(true);

        // 2) [P0-B4] Shadowing vs Physical Slot Collision in export root matching multiple active sources lists ALL `<source>/<slug>` candidates!
        const collidingPlainDir = nodePath.join(exportDir, "shared-helper");
        await fsp.mkdir(collidingPlainDir, { recursive: true });
        await fsp.writeFile(
          nodePath.join(collidingPlainDir, "SKILL.md"),
          '---\nname: "shared-helper"\ndescription: "Local unmanaged copy"\n---\n# Local\n',
          "utf8",
        );
        // While all 3 `shared-helper` skills are `discoverable` (not in `default_only` desiredSlots), it is classified as `shadowingDirs` (never suggesting `--overwrite --adopt`)
        const stShadow = await runWithFake(statusCommand());
        const shadowItem = stShadow.exportAudit.shadowingDirs.find(
          (s) => s.name === "shared-helper",
        );
        expect(shadowItem).toBeDefined();
        expect(shadowItem!.shadowedCandidates).toEqual([
          "native/shared-helper",
          "source-alpha/shared-helper",
          "source-beta/shared-helper",
        ]);
        expect(shadowItem!.warningMessage).not.toContain("--overwrite --adopt");

        // Promoting native/shared-helper to `always` places `shared-helper` into `desiredSlots` -> `collidingDirs` (`same_origin_unpacked`) listing all 3 `<source>/shared-helper` candidates!
        fakeNotion.skills.set(nativeSk.id, {
          ...fakeNotion.skills.get(nativeSk.id)!,
          visibility: "always",
        });
        await runWithFake(syncCommand({ dedupeWindowMs: 0 }));
        const stCollision = await runWithFake(statusCommand());
        const colItem = stCollision.exportAudit.collidingDirs.find(
          (c) => c.name === "shared-helper",
        );
        expect(colItem).toBeDefined();
        expect(colItem!.collisionClass).toBe("same_origin_unpacked");
        expect(colItem!.rescueCommand).toContain('--to "<source>/shared-helper"');
        expect(colItem!.rescueCommand).toContain("native/shared-helper");
        expect(colItem!.rescueCommand).toContain("source-alpha/shared-helper");
        expect(colItem!.rescueCommand).toContain("source-beta/shared-helper");
        fakeNotion.skills.set(nativeSk.id, {
          ...fakeNotion.skills.get(nativeSk.id)!,
          visibility: "discoverable",
        });
        await runWithFake(syncCommand({ dedupeWindowMs: 0 }));

        // 3) [P1-B6] `local_upstreams` bound to `native/shared-helper` preserves `"native/shared-helper"` prefix instead of colliding!
        const localNativeDir = nodePath.join(tmpRoot, "local-native-upstream", "shared-helper");
        await fsp.mkdir(localNativeDir, { recursive: true });
        await fsp.writeFile(
          nodePath.join(localNativeDir, "SKILL.md"),
          '---\nname: "shared-helper"\ndescription: "Native helper updated from local_upstreams"\n---\n# Updated From Local Upstream\n',
          "utf8",
        );
        await runWithFake(
          Effect.gen(function* () {
            const store = yield* StorePort;
            const cfg = yield* store.readConfig();
            yield* store.writeConfig({
              ...cfg,
              local_upstreams: [{ dir: localNativeDir, to: "native/shared-helper" }],
            });
          }),
        );
        const luRep = await runWithFake(
          upstreamCheckOrApplyCommand({
            libraryId: TEST_LIBRARY_ID,
            apply: true,
          }),
        );
        expect(luRep.sources.some((i) => i.status === "applied")).toBe(true);
        const reloadedNative = await runWithFake(
          loadSkillCommand({ name: "native/shared-helper" }),
        );
        expect(reloadedNative.skillMarkdown).toContain("# Updated From Local Upstream");

        // 4) [P1-B7] Upstream absorbing a `localPatch` edit automatically zeroes `localPatch = ""` without false conflict warning!
        const patchSkill = [...fakeNotion.skills.values()].find((s) => s.name === "patch-absorb")!;
        fakeNotion.skills.set(patchSkill.id, {
          ...patchSkill,
          localPatch: '@replace "Run v1 command." => "Run v2 command."',
        });
        // Advance upstream repoA to `sha2` where `SKILL.md` natively has `Run v2 command.`!
        fakeUpstream.setRepo(repoA, "main", sha2, [
          {
            path: "skills/shared-helper/SKILL.md",
            bytes: new TextEncoder().encode(
              '---\nname: "shared-helper"\ndescription: "Alpha helper"\n---\n# Alpha Shared Helper\n',
            ),
            executable: false,
          },
          {
            path: "skills/patch-absorb/SKILL.md",
            bytes: new TextEncoder().encode(
              '---\nname: "patch-absorb"\ndescription: "Patch absorb test"\n---\n## Usage\nRun v2 command.\n',
            ),
            executable: false,
          },
        ]);
        const upApply = await runWithFake(
          upstreamCheckOrApplyCommand({ apply: true, sourceQuery: "source-alpha" }),
        );
        expect(
          upApply.sources
            .flatMap((s: any) => s.driftWarnings ?? s.warnings ?? [])
            .filter((w: string) => w.includes("patch-absorb")),
        ).toEqual([]);
        expect(fakeNotion.skills.get(patchSkill.id)?.localPatch).toBe("");

        // Also verify `customMain = true` + `localPatch` auto-zeroes when upstream absorbs the baked customMain + localPatch!
        const sha3 = "3333333333333333333333333333333333333333";
        const curPatchSk = fakeNotion.skills.get(patchSkill.id)!;
        fakeNotion.skills.set(patchSkill.id, {
          ...curPatchSk,
          customMain: true,
          markdownBody: "## Usage\nRun v2 command.\n",
          localPatch: "@append\n## Notes\nBaked note.",
        });
        fakeUpstream.setRepo(repoA, "main", sha3, [
          {
            path: "skills/shared-helper/SKILL.md",
            bytes: new TextEncoder().encode(
              '---\nname: "shared-helper"\ndescription: "Alpha helper"\n---\n# Alpha Shared Helper\n',
            ),
            executable: false,
          },
          {
            path: "skills/patch-absorb/SKILL.md",
            bytes: new TextEncoder().encode(
              '---\nname: "patch-absorb"\ndescription: "Patch absorb test"\n---\n## Usage\nRun v2 command.\n\n## Notes\nBaked note.\n',
            ),
            executable: false,
          },
        ]);
        const syncSrcRep = await runWithFake(
          syncSourceSkillsCommand({ sourceQuery: "source-alpha", updatePinned: true }),
        );
        expect(syncSrcRep.warnings.filter((w) => w.includes("patch-absorb"))).toEqual([]);
        expect(fakeNotion.skills.get(patchSkill.id)?.customMain).toBe(false);
        expect(fakeNotion.skills.get(patchSkill.id)?.localPatch).toBe("");

        // [P1-C1] `Custom Main = true` + `--no-bake-patch`: when upstream absorbs ONLY the raw customMain body
        // (`rawMatches === true`) while a host-specific `localPatch` remains unbaked (`bakedMatches === false`),
        // `sync --upstream` / `upstream apply` resets `customMain = false` WITHOUT wiping the unabsorbed `localPatch`!
        const sha4 = "4444444444444444444444444444444444444444";
        const hostOnlyPatch = "@append\n## Host-Only\nKeep this local-only rule.";
        const skBeforeNoBake = fakeNotion.skills.get(patchSkill.id)!;
        const prevBodyEntry = fakeNotion.skillBodies.get(patchSkill.id);
        fakeNotion.skillBodies.set(patchSkill.id, {
          rawMarkdown: "## Usage\nRun v3 body without host patch.\n",
          upstreamPageId: prevBodyEntry?.upstreamPageId ?? null,
          lastEditedTime: fakeNotion.minuteTruncatedIso(),
        });
        fakeNotion.skills.set(patchSkill.id, {
          ...skBeforeNoBake,
          customMain: true,
          localPatch: hostOnlyPatch,
        });
        fakeUpstream.setRepo(repoA, "main", sha4, [
          {
            path: "skills/shared-helper/SKILL.md",
            bytes: new TextEncoder().encode(
              '---\nname: "shared-helper"\ndescription: "Alpha helper"\n---\n# Alpha Shared Helper\n',
            ),
            executable: false,
          },
          {
            path: "skills/patch-absorb/SKILL.md",
            bytes: new TextEncoder().encode(
              '---\nname: "patch-absorb"\ndescription: "Patch absorb test"\n---\n## Usage\nRun v3 body without host patch.\n',
            ),
            executable: false,
          },
        ]);
        const noBakeApplyRep = await runWithFake(
          upstreamCheckOrApplyCommand({ apply: true, sourceQuery: "source-alpha" }),
        );
        expect(
          noBakeApplyRep.sources
            .flatMap((s: any) => s.driftWarnings ?? s.warnings ?? [])
            .filter((w: string) => w.includes("patch-absorb")),
        ).toEqual([]);
        expect(fakeNotion.skills.get(patchSkill.id)?.customMain).toBe(false);
        expect(fakeNotion.skills.get(patchSkill.id)?.localPatch).toBe(hostOnlyPatch);
      },
    );
  });

  test("5. Offline workbench-audit edge branches: drifted open workdirs, local_upstreams git/skill health & background job log reports", async () => {
    await withCoreSandbox(
      async ({
        tmpRoot,
        homeDir,
        exportDir,
        fakeUpstream,
        runWithFake,
        seedFakeSkill,
        mutateFakeSkill,
        seedFakeSource,
      }) => {
        await runWithFake(
          initLibraryCommand({
            rootPageId: TEST_LIBRARY_ID,
            addDefaultExports: false,
            exportDirs: [exportDir],
          }),
        );
        fakeUpstream.setRepo(
          "https://github.com/acme/local-owned-kit",
          "main",
          "1111111111111111111111111111111111111111",
          [
            {
              path: "skills/drift-probe/SKILL.md",
              bytes: new TextEncoder().encode(
                '---\nname: "drift-probe"\ndescription: "Initial desc"\n---\n# Drift Probe v1\n',
              ),
              executable: false,
            },
          ],
        );
        const src = seedFakeSource({
          name: "local-owned-kit",
          repoUrl: "https://github.com/acme/local-owned-kit",
          ref: "main",
          pinnedCommit: "1111111111111111111111111111111111111111",
          policy: "track",
        });
        const sk = seedFakeSkill({
          name: "drift-probe",
          description: "Initial desc",
          markdownBody: "# Drift Probe v1\n",
          originSourceId: src.id,
          sourcePath: "skills/drift-probe",
          customMain: true,
        });
        await runWithFake(syncCommand({ force: true, dedupeWindowMs: 0 }));
        const edited = await runWithFake(editOrPullSkillCommand({ name: "drift-probe" }));
        await fsp.appendFile(nodePath.join(edited.workdir, "SKILL.md"), "\nLocal edit\n");
        mutateFakeSkill(sk.id, {
          revision: "rev-drifted-next",
          description: "Changed remote desc",
        });
        await runWithFake(syncCommand({ force: true, dedupeWindowMs: 0 }));

        // Prepare git & non-git local_upstreams, plain-file export collision, dangling/alive links, and job logs
        await fsp.unlink(nodePath.join(exportDir, "drift-probe")).catch(() => undefined);
        await fsp.writeFile(
          nodePath.join(exportDir, "drift-probe"),
          "plain-file-collision",
          "utf8",
        );
        await fsp.symlink(
          nodePath.join(tmpRoot, "nonexistent-target"),
          nodePath.join(exportDir, "dangling-ext-link"),
        );
        const aliveExtTarget = nodePath.join(tmpRoot, "alive-ext-dir");
        await fsp.mkdir(aliveExtTarget, { recursive: true });
        await fsp.symlink(aliveExtTarget, nodePath.join(exportDir, "alive-ext-link"));

        const gitRepoDir = nodePath.join(tmpRoot, "owned-git-checkout");
        await fsp.mkdir(gitRepoDir, { recursive: true });
        spawnSync("git", ["init", "-b", "main"], { cwd: gitRepoDir });
        spawnSync("git", ["config", "user.email", "test@example.com"], { cwd: gitRepoDir });
        spawnSync("git", ["config", "user.name", "Test"], { cwd: gitRepoDir });
        spawnSync(
          "git",
          ["remote", "add", "origin", "https://github.com/acme/local-owned-kit.git"],
          { cwd: gitRepoDir },
        );
        await fsp.writeFile(nodePath.join(gitRepoDir, "README.md"), "# Owned\n", "utf8");
        spawnSync("git", ["add", "."], { cwd: gitRepoDir });
        spawnSync("git", ["commit", "-m", "init"], { cwd: gitRepoDir });
        await fsp.writeFile(nodePath.join(gitRepoDir, "uncommitted.txt"), "dirty\n", "utf8");

        const nonGitSourceDir = nodePath.join(tmpRoot, "non-git-source-dir");
        await fsp.mkdir(nonGitSourceDir, { recursive: true });
        const localSkillNoMd = nodePath.join(tmpRoot, "local-skill-no-md");
        await fsp.mkdir(localSkillNoMd, { recursive: true });

        const logsDir = nodePath.join(homeDir, "logs");
        await fsp.mkdir(logsDir, { recursive: true });
        await fsp.writeFile(
          nodePath.join(logsDir, "sync-last-report.json"),
          JSON.stringify({
            job: "sync",
            libraryId: TEST_LIBRARY_ID,
            startedAt: "2026-12-08T00:00:00.000Z",
            finishedAt: "2026-12-08T00:00:01.000Z",
            durationMs: 1000,
            ok: true,
            exitCode: 0,
            warningsCount: 0,
            warnings: [],
            summary: "ok",
          }),
          "utf8",
        );
        await fsp.writeFile(
          nodePath.join(logsDir, "upstream-last-report.json"),
          JSON.stringify({
            finishedAt: "2026-12-08T00:00:02.000Z",
            mode: "check",
            checked: 2,
            upToDate: 2,
            applied: 0,
            failed: 0,
            driftWarningsCount: 0,
            recommendedExitCode: 0,
          }),
          "utf8",
        );

        await runWithFake(
          Effect.gen(function* () {
            const store = yield* StorePort;
            const cfg = yield* store.readConfig();
            yield* store.writeConfig({
              ...cfg,
              exports: [
                { dir: exportDir, mode: "symlink" },
                { dir: nodePath.join(tmpRoot, "missing-export-root"), mode: "copy" },
              ],
              local_upstreams: [
                { dir: nodePath.join(tmpRoot, "does-not-exist"), source: "local-owned-kit" },
                { dir: nonGitSourceDir, source: "local-owned-kit" },
                { dir: gitRepoDir, source: "local-owned-kit" },
                { dir: localSkillNoMd, to: "drift-probe" },
              ],
            });
          }),
        );

        const st = await runWithFake(statusCommand());
        expect(st.openWorkdirs.items[0]?.status).toBe("dirty_and_drifted");
        expect(st.exportAudit.externalDanglingLinks.length).toBe(1);
        expect(st.exportAudit.collidingDirs.some((c) => c.kind === "plain_file")).toBe(true);
        expect(st.localUpstreams.length).toBe(4);

        const bgReports = await readBackgroundJobReportsOffline(homeDir);
        expect(bgReports.lastSync?.ok).toBe(true);
        expect(bgReports.lastUpstream?.checked).toBe(2);

        const warningsFiltered = collectLibraryCatalogWarnings({
          entries: [],
          libState: {
            ...(await runWithFake(
              Effect.gen(function* () {
                const store = yield* StorePort;
                return (yield* store.readCatalog()).libraries[TEST_LIBRARY_ID]!;
              }),
            )),
            skills: {
              [sk.id]: { ...sk, enabled: true, profiles: ["work"], localPatch: "{broken-json" },
            },
          },
          activeProfiles: ["default"],
          includeAllProfiles: false,
        });
        expect(warningsFiltered).toEqual([]);

        const docRep = await runWithFake(doctorCommand({}));
        expect(docRep.checks.length).toBeGreaterThan(0);
      },
    );
  });

  test("6. Structured error taxonomy, resolveWorkdirTarget/setSkillMeta/local_upstreams/batch-new validation & XDG headless trash fallback", async () => {
    // 1) formatStructuredCliError covers every domain error variant & fallback internal_error
    expect(
      formatStructuredCliError(new AuthError({ provider: "notion", message: "bad token" })).code,
    ).toBe("auth_error");
    expect(
      formatStructuredCliError(
        new NotionApiError({
          status: 503,
          code: "service_unavailable",
          message: "down",
          retryable: true,
        }),
      ).kind,
    ).toBe("notion_transient");
    expect(
      formatStructuredCliError(
        new NotionApiError({ status: 400, code: "", message: "bad req", retryable: false }),
      ).code,
    ).toBe("notion_api");
    expect(
      formatStructuredCliError(
        new UpstreamError({ url: "https://example.com", message: "HTTP 404 not found" }),
      ).code,
    ).toBe("upstream_not_found");
    expect(
      formatStructuredCliError(new PreviewDriftError({ skillName: "s", message: "drifted" })).code,
    ).toBe("preview_drift");
    expect(
      formatStructuredCliError(new StoreError({ path: "/tmp/x", message: "disk full" })).code,
    ).toBe("store_io");
    expect(formatStructuredCliError(new Error("unexpected crash")).code).toBe("internal_error");

    await withCoreSandbox(
      async ({ tmpRoot, exportDir, fakeUpstream, runWithFake, seedFakeSkill }) => {
        await runWithFake(
          initLibraryCommand({
            rootPageId: TEST_LIBRARY_ID,
            addDefaultExports: false,
            exportDirs: [exportDir],
          }),
        );
        const repoUrl = "https://github.com/acme/meta-kit";
        const sha = "1111111111111111111111111111111111111111";
        fakeUpstream.setRepo(repoUrl, "main", sha, [
          {
            path: "skills/meta-tool/SKILL.md",
            bytes: new TextEncoder().encode(
              '---\nname: "meta-tool"\ndescription: "Meta tool"\n---\n# Meta Tool\n',
            ),
            executable: false,
          },
        ]);
        await runWithFake(
          addSourceCommand({
            name: "meta-kit",
            repoUrl,
            ref: "main",
            policy: "track",
            registerAll: true,
          }),
        );
        seedFakeSkill({
          name: "disabled-dep",
          description: "Disabled dependency",
          enabled: false,
          markdownBody: "# Disabled\n",
        });
        await runWithFake(syncCommand({ force: true, dedupeWindowMs: 0 }));

        // 2) infoSourceCommand & setSkillMetaCommand validation branches
        const srcInfo = await runWithFake(infoSourceCommand({ sourceQuery: "meta-kit" }));
        expect(srcInfo.source.name).toBe("meta-kit");

        await expect(
          runWithFake(
            setSkillMetaCommand({ name: "meta-tool", description: "x", resetDescription: true }),
          ),
        ).rejects.toThrow(/Cannot combine --description/);
        await expect(
          runWithFake(
            setSkillMetaCommand({ name: "meta-tool", localPatch: "@append\nx", clearPatch: true }),
          ),
        ).rejects.toThrow(/Cannot combine --patch/);
        await expect(
          runWithFake(setSkillMetaCommand({ name: "meta-tool", localPatch: "@unknown_bad_op" })),
        ).rejects.toThrow(/Invalid Local Patch syntax/);
        await expect(runWithFake(setSkillMetaCommand({}))).rejects.toThrow(
          /Specify at least one skill/,
        );
        await expect(
          runWithFake(setSkillMetaCommand({ name: "meta-tool", requireNames: ["disabled-dep"] })),
        ).rejects.toThrow(/not found/);

        // 3) resolveWorkdirTarget error & duplicate-open-workspace branches
        const plainNonWorkdir = nodePath.join(tmpRoot, "plain-non-workdir");
        await fsp.mkdir(plainNonWorkdir, { recursive: true });
        await expect(
          runWithFake(resolveWorkdirTarget({ target: plainNonWorkdir, mode: "diff" })),
        ).rejects.toThrow(/is not an 'ntn-skills edit' workspace/);
        await expect(
          runWithFake(
            resolveWorkdirTarget({ target: nodePath.join(tmpRoot, "no-such-dir"), mode: "diff" }),
          ),
        ).rejects.toThrow(/Edit workspace directory not found/);
        await expect(
          runWithFake(resolveWorkdirTarget({ target: "unopened-skill", mode: "diff" })),
        ).rejects.toThrow(/No open edit workspace found/);

        await runWithFake(editOrPullSkillCommand({ name: "meta-tool" }));
        await runWithFake(editOrPullSkillCommand({ name: "meta-tool", forceNewWorkdir: true }));
        await expect(
          runWithFake(resolveWorkdirTarget({ target: "meta-tool", mode: "diff" })),
        ).rejects.toThrow(/Multiple open edit workspaces match/);

        // 4) local_upstreams check / dryRun / maxSources=0 / failed status accounting in upstreamCheckOrApplyCommand
        const luCleanDir = nodePath.join(tmpRoot, "lu-meta-tool");
        await fsp.mkdir(luCleanDir, { recursive: true });
        await fsp.writeFile(
          nodePath.join(luCleanDir, "SKILL.md"),
          '---\nname: "meta-tool"\ndescription: "Updated via LU"\n---\n# Meta Tool LU\n',
          "utf8",
        );
        const luMissingDir = nodePath.join(tmpRoot, "lu-missing-dir");
        await runWithFake(
          Effect.gen(function* () {
            const store = yield* StorePort;
            const cfg = yield* store.readConfig();
            yield* store.writeConfig({
              ...cfg,
              local_upstreams: [
                { dir: luCleanDir, to: "meta-tool" },
                { dir: luMissingDir, to: "meta-tool" },
              ],
            });
          }),
        );
        const checkOnly = await runWithFake(upstreamCheckOrApplyCommand({ apply: false }));
        expect(checkOnly.updateAvailable).toBeGreaterThanOrEqual(1);
        expect(checkOnly.failed).toBeGreaterThanOrEqual(1);
        const dryOnly = await runWithFake(
          upstreamCheckOrApplyCommand({ apply: true, dryRun: true }),
        );
        expect(dryOnly.sources.some((s) => s.status === "dry_run")).toBe(true);
        await expect(
          runWithFake(upstreamCheckOrApplyCommand({ apply: true, maxSources: 0 })),
        ).rejects.toThrow(/--max-sources must be an integer >= 1/);

        // 5) createNewSkillsBatchCommand validation failures (missing_skill_md, invalid_skill_name, duplicate_name)
        const dirNoMd = nodePath.join(tmpRoot, "batch-no-md");
        await fsp.mkdir(dirNoMd, { recursive: true });
        const dirBadName = nodePath.join(tmpRoot, "!!!");
        await fsp.mkdir(dirBadName, { recursive: true });
        await fsp.writeFile(
          nodePath.join(dirBadName, "SKILL.md"),
          '---\nname: "!!!"\ndescription: "bad"\n---\n# Bad\n',
          "utf8",
        );
        const dirDup = nodePath.join(tmpRoot, "batch-dup");
        await fsp.mkdir(dirDup, { recursive: true });
        await fsp.writeFile(
          nodePath.join(dirDup, "SKILL.md"),
          '---\nname: "meta-tool"\ndescription: "dup"\n---\n# Dup\n',
          "utf8",
        );
        const batchFailRep = await runWithFake(
          createNewSkillsBatchCommand({
            dirs: [dirNoMd, dirBadName, dirDup],
            adopt: false,
          }),
        );
        expect(batchFailRep.failed.map((f) => f.code)).toEqual([
          "missing_skill_md",
          "invalid_skill_name",
          "duplicate_name",
        ]);

        // 6) Headless XDG Trash fallback in moveToSystemTrash
        const xdgTrashSandbox = nodePath.join(tmpRoot, "xdg-data-trash");
        const victimDir = nodePath.join(tmpRoot, "trash-me-headless");
        await fsp.mkdir(victimDir, { recursive: true });
        await fsp.writeFile(nodePath.join(victimDir, "note.txt"), "bye", "utf8");
        await withProcessEnvLock(async () => {
          const prevTrash = process.env.NTN_SKILLS_TRASH_DIR;
          const prevHeadless = process.env.NTN_SKILLS_HEADLESS;
          Reflect.deleteProperty(process.env, "NTN_SKILLS_TRASH_DIR");
          process.env.NTN_SKILLS_HEADLESS = "1";
          try {
            await withScopedEnvOverrides({ XDG_DATA_HOME: xdgTrashSandbox }, async () => {
              await moveToSystemTrash(victimDir);
            });
          } finally {
            if (prevTrash === undefined)
              Reflect.deleteProperty(process.env, "NTN_SKILLS_TRASH_DIR");
            else process.env.NTN_SKILLS_TRASH_DIR = prevTrash;
            if (prevHeadless === undefined)
              Reflect.deleteProperty(process.env, "NTN_SKILLS_HEADLESS");
            else process.env.NTN_SKILLS_HEADLESS = prevHeadless;
          }
        });
        expect(fs.existsSync(victimDir)).toBe(false);
        const trashedFiles = await fsp.readdir(nodePath.join(xdgTrashSandbox, "Trash", "files"));
        expect(trashedFiles.some((n) => n.startsWith("trash-me-headless."))).toBe(true);
      },
    );
  });
});
