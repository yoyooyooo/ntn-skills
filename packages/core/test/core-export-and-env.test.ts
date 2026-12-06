import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as nodePath from "node:path";
import { Effect, Layer } from "effect";
import {
  type ConfigError,
  type ConflictError,
  NotionPort,
  PRODUCTION_LIBRARY_ID,
  type SkillRecord,
  StoreLiveLayer,
  TEST_LIBRARY_ID,
  UPSTREAM_FILES_PAGE_TITLE,
  UpstreamLiveLayer,
  addSourceCommand,
  applyAuthoritativeFrontmatter,
  applyLocalPatch,
  attachSkillCommand,
  attachSkillsBatchCommand,
  binaryBase64ToBlocks,
  classifySensitiveFile,
  computeOverlapWindowIso,
  createNewSkillCommand,
  createNewSkillsBatchCommand,
  decodeSupportingFilePayload,
  detachSkillCommand,
  detachSkillsBatchCommand,
  diffWorkdirCommand,
  doctorCommand,
  editOrPullSkillCommand,
  expandBundlesAndSkills,
  exportCommand,
  extractSkillPageContent,
  extractSupportingFileContent,
  findSkillsCommand,
  formatLoadedSkillBlock,
  initLibraryCommand,
  listSourcesCommand,
  loadExportSpecFile,
  loadSkillCommand,
  makeNotionServiceFromTransport,
  makeStoreService,
  markdownToBlocks,
  migrateSkillsCommand,
  moveToSystemTrash,
  parseSkillFrontmatter,
  publishExportTarget,
  pushOverwriteDirectoryCommand,
  pushWorkdirCommand,
  pushWorkdirsBatchCommand,
  removeInternalCachePath,
  removeSkillCommand,
  renderBlocksToMarkdown,
  repoGitCacheKey,
  resetOverlayCommand,
  resolveCanonicalSkillName,
  resolveConfiguredExports,
  resolveExportSelection,
  resolveStorePaths,
  scanLocalSkillDirectory,
  setSkillMetaCommand,
  setSourceMetaCommand,
  sha256Hex,
  shouldBypassProxyForUrl,
  statusCommand,
  syncCommand,
  syncSourceSkillsCommand,
  upstreamCheckOrApplyCommand,
  writeStoredCredentials,
} from "../src/core.public.ts";
import { makeCoreFakeLayer } from "./fakes.ts";
import { withProcessEnvLock } from "./preload.ts";
import { withCoreSandbox } from "./test-harness.ts";

describe("ntn-skills core: export slicing, bundles, copy/symlink coexistence & XDG/env boundaries", () => {
  test.concurrent(
    "10. bootstrapLibrary creates 3 tables idempotently on blank page, init supports custom exports/profiles, and doctor diagnoses health & foreign conflicts",
    async () => {
      await withCoreSandbox(async (__sb) => {
        const {
          tmpRoot,
          homeDir,
          configPath,
          exportDir,
          copyExportDir,
          fakeNotion,
          fakeUpstream,
          runWithFake,
          seedFakeSkill,
          mutateFakeSkill,
          seedFakeFile,
          seedFakeSource,
        } = __sb;
        {
          const blankRoot = "00000000-0000-4000-8000-000000000098";

          // --no-create fails on blank page
          await expect(
            runWithFake(
              initLibraryCommand({
                rootPageId: blankRoot,
                createMissingTables: false,
              }),
            ),
          ).rejects.toThrow();

          // Default init bootstraps all 3 tables on blank page + custom export dir & profile
          const customExport = nodePath.join(tmpRoot, "custom-agent-skills");
          const first = await runWithFake(
            initLibraryCommand({
              rootPageId: blankRoot,
              exportDirs: [customExport],
              profiles: ["default", "work"],
            }),
          );
          expect(first.createdTables).toEqual(["sources", "skills", "files"]);
          expect(first.exports).toHaveLength(1);
          expect(first.exports[0]?.dir).toBe(customExport);
          expect(first.exports[0]?.profiles).toEqual(["default", "work"]);

          // Second init on the same page is idempotent (0 newly created tables)
          const second = await runWithFake(
            initLibraryCommand({
              rootPageId: blankRoot,
            }),
          );
          expect(second.createdTables).toEqual([]);
          expect(second.binding).toEqual(first.binding);

          // Sync & doctor healthy check
          await writeStoredCredentials({ configPath, notionToken: "ntn_fake_test_token" });
          await runWithFake(syncCommand({ libraryId: blankRoot, full: true, dedupeWindowMs: 0 }));
          await fsp.mkdir(customExport, { recursive: true });
          const healthy = await runWithFake(doctorCommand({ libraryId: blankRoot }));
          expect(healthy.ok).toBe(true);
          expect(healthy.checks.find((c) => c.name === "notion_connection")?.status).toBe("pass");
          expect(healthy.checks.find((c) => c.name === `export:${customExport}`)?.status).toBe(
            "pass",
          );

          // Drop a non-managed directory into customExport -> doctor warns instead of failing silently
          await fsp.mkdir(nodePath.join(customExport, "legacy-local-skill"), { recursive: true });
          const withForeign = await runWithFake(doctorCommand({ libraryId: blankRoot }));
          expect(withForeign.ok).toBe(true);
          const expCheck = withForeign.checks.find((c) => c.name === `export:${customExport}`);
          expect(expCheck?.status).toBe("warn");
          expect(expCheck?.detail).toContain("legacy-local-skill");
        }
      });
    },
  );

  test.concurrent(
    "14. Grok Box style ${HOME}/agent-data/workflows:copy + ~/.agents/skills:symlink dual export targets, literal ${HOME} expansion, and doctor managed-copy recognition",
    async () => {
      await withCoreSandbox(async (__sb) => {
        const {
          tmpRoot,
          homeDir,
          configPath,
          exportDir,
          copyExportDir,
          fakeNotion,
          fakeUpstream,
          runWithFake,
          seedFakeSkill,
          mutateFakeSkill,
          seedFakeFile,
          seedFakeSource,
        } = __sb;
        await withProcessEnvLock(async () => {
          const prevHome = process.env.HOME;
          process.env.HOME = tmpRoot;
          try {
            const initRes = await runWithFake(
              initLibraryCommand({
                rootPageId: TEST_LIBRARY_ID,
                exportDirs: ["~/.agents/skills:symlink", "${HOME}/agent-data/workflows:copy"],
              }),
            );
            expect(initRes.exports).toEqual([
              {
                dir: "~/.agents/skills",
                profiles: ["default"],
                default_only: true,
                mode: "symlink",
              },
              {
                dir: "${HOME}/agent-data/workflows",
                profiles: ["default"],
                default_only: true,
                mode: "copy",
              },
            ]);

            const workflowsDir = nodePath.join(tmpRoot, "agent-data/workflows");
            const agentsDir = nodePath.join(tmpRoot, ".agents/skills");

            // Incubate a temporary workflow directly inside ${HOME}/agent-data/workflows/<name> and adopt into Notion!
            const localWf = nodePath.join(workflowsDir, "box-daily-check");
            await fsp.mkdir(localWf, { recursive: true });
            await fsp.writeFile(
              nodePath.join(localWf, "SKILL.md"),
              '---\nname: "box-daily-check"\ndescription: "Grok box daily check"\n---\n\n# Box Daily Check\n',
            );
            const adopted = await runWithFake(
              createNewSkillCommand({
                dir: localWf,
                visibility: "always",
                scenes: ["ops"],
              }),
            );
            expect(adopted.adoptedSourceDir).toBe(true);

            // Add one discoverable skill -> verify skill-catalog is materialized as a REAL directory in workflowsDir (copy) and symlink in agentsDir!
            const discSrc = nodePath.join(tmpRoot, "disc-src");
            await fsp.mkdir(discSrc, { recursive: true });
            await fsp.writeFile(
              nodePath.join(discSrc, "SKILL.md"),
              '---\nname: "box-hidden-ops"\ndescription: "On-demand ops skill"\n---\n\n# Box Hidden Ops\n',
            );
            await runWithFake(
              createNewSkillCommand({
                dir: discSrc,
                visibility: "discoverable",
                scenes: ["ops"],
                adopt: true,
              }),
            );

            // Verify ~/.agents/skills has symlinks while ${HOME}/agent-data/workflows has physical copy directories!
            expect(
              (await fsp.lstat(nodePath.join(agentsDir, "box-daily-check"))).isSymbolicLink(),
            ).toBe(true);
            expect(
              (await fsp.lstat(nodePath.join(workflowsDir, "box-daily-check"))).isSymbolicLink(),
            ).toBe(false);
            expect(
              (await fsp.lstat(nodePath.join(workflowsDir, "box-daily-check"))).isDirectory(),
            ).toBe(true);
            expect(
              (await fsp.lstat(nodePath.join(workflowsDir, "skill-catalog"))).isSymbolicLink(),
            ).toBe(false);
            expect(
              await fsp.readFile(
                nodePath.join(workflowsDir, "skill-catalog/references/ops.md"),
                "utf8",
              ),
            ).toContain("box-hidden-ops");

            // Doctor recognizes both symlink surface AND managed-copy surface as 100% clean `pass`!
            await fsp.mkdir(nodePath.dirname(configPath), { recursive: true });
            await fsp.writeFile(
              nodePath.join(nodePath.dirname(configPath), "credentials.env"),
              "NOTION_TOKEN=ntn_test_token\n",
              { mode: 0o600 },
            );
            const doc = await runWithFake(doctorCommand({}));
            const expChecks = doc.checks.filter((c) => c.name.startsWith("export:"));
            expect(expChecks).toHaveLength(2);
            expect(expChecks.every((c) => c.status === "pass")).toBe(true);
          } finally {
            if (prevHome === undefined) Reflect.deleteProperty(process.env, "HOME");
            else process.env.HOME = prevHome;
          }
        });
      });
    },
  );

  test.concurrent(
    "15. XDG_DATA_HOME and XDG_CONFIG_HOME act as native defaults for store/config/credentials without custom NTN_SKILLS_* vars",
    async () => {
      await withCoreSandbox(async (__sb) => {
        const {
          tmpRoot,
          homeDir,
          configPath,
          exportDir,
          copyExportDir,
          fakeNotion,
          fakeUpstream,
          runWithFake,
          seedFakeSkill,
          mutateFakeSkill,
          seedFakeFile,
          seedFakeSource,
        } = __sb;
        await withProcessEnvLock(async () => {
          const prevXdgData = process.env.XDG_DATA_HOME;
          const prevXdgCfg = process.env.XDG_CONFIG_HOME;
          const prevNtnHome = process.env.NTN_SKILLS_HOME;
          const prevNtnCfg = process.env.NTN_SKILLS_CONFIG;

          const customXdgData = nodePath.join(tmpRoot, "xdg-data");
          const customXdgCfg = nodePath.join(tmpRoot, "xdg-config");
          process.env.XDG_DATA_HOME = customXdgData;
          process.env.XDG_CONFIG_HOME = customXdgCfg;
          Reflect.deleteProperty(process.env, "NTN_SKILLS_HOME");
          Reflect.deleteProperty(process.env, "NTN_SKILLS_CONFIG");

          try {
            const paths = resolveStorePaths();
            expect(paths.homeDir).toBe(nodePath.join(customXdgData, "ntn-skills"));
            expect(paths.configPath).toBe(nodePath.join(customXdgCfg, "ntn-skills", "config.json"));
            expect(paths.manifestPath).toBe(
              nodePath.join(customXdgData, "ntn-skills", "manifest.json"),
            );

            const xdgLayer = makeCoreFakeLayer({
              homeDir: paths.homeDir,
              configPath: paths.configPath,
              fakeNotion,
              fakeUpstream,
            });

            const expDir = nodePath.join(tmpRoot, "xdg-exports");
            await Effect.runPromise(
              initLibraryCommand({
                rootPageId: TEST_LIBRARY_ID,
                exportDirs: ["${XDG_DATA_HOME}/custom-skills", expDir],
              }).pipe(Effect.provide(xdgLayer)),
            );

            const writtenCfg = JSON.parse(await fsp.readFile(paths.configPath, "utf8"));
            expect(writtenCfg.default_library).toBe(TEST_LIBRARY_ID);
            expect(
              (await fsp.stat(nodePath.join(customXdgData, "custom-skills"))).isDirectory(),
            ).toBe(true);
          } finally {
            if (prevXdgData === undefined) Reflect.deleteProperty(process.env, "XDG_DATA_HOME");
            else process.env.XDG_DATA_HOME = prevXdgData;
            if (prevXdgCfg === undefined) Reflect.deleteProperty(process.env, "XDG_CONFIG_HOME");
            else process.env.XDG_CONFIG_HOME = prevXdgCfg;
            if (prevNtnHome === undefined) Reflect.deleteProperty(process.env, "NTN_SKILLS_HOME");
            else process.env.NTN_SKILLS_HOME = prevNtnHome;
            if (prevNtnCfg === undefined) Reflect.deleteProperty(process.env, "NTN_SKILLS_CONFIG");
            else process.env.NTN_SKILLS_CONFIG = prevNtnCfg;
          }
        });
      });
    },
  );

  test.concurrent(
    "19. exact skills allowlist selects discoverable/manual/cross-profile skills by name or slug, skips global always & default router, warns on missing, and auto-materializes manual skills",
    async () => {
      await withCoreSandbox(async (__sb) => {
        const {
          tmpRoot,
          homeDir,
          configPath,
          exportDir,
          copyExportDir,
          fakeNotion,
          fakeUpstream,
          runWithFake,
          seedFakeSkill,
          mutateFakeSkill,
          seedFakeFile,
          seedFakeSource,
        } = __sb;
        {
          const store = makeStoreService({ homeDir, configPath });
          const focusedDir = nodePath.join(tmpRoot, "focused-target");
          const withRouterDir = nodePath.join(tmpRoot, "focused-with-router");
          const adhocDir = nodePath.join(tmpRoot, "adhoc-manual-export");

          await Effect.runPromise(
            store.writeConfig({
              version: 2,
              default_library: TEST_LIBRARY_ID,
              libraries: { [TEST_LIBRARY_ID]: fakeNotion.bindings.get(TEST_LIBRARY_ID)! },
              profiles: ["default"],
              prefetch: "exports-only",
              exports: [
                {
                  dir: focusedDir,
                  skills: [
                    "fancy-tool-suite",
                    "manual-secret-ops",
                    "cross-profile-only",
                    "typo-missing-skill",
                  ],
                  include_requires: false,
                  mode: "symlink",
                },
                {
                  dir: withRouterDir,
                  skills: ["manual-secret-ops"],
                  include_requires: false,
                  router: { enabled: true },
                  mode: "symlink",
                },
              ],
            }),
          );

          const makeSeed = async (dirName: string, name: string, body: string): Promise<string> => {
            const dir = nodePath.join(tmpRoot, "seeds-19", dirName);
            await fsp.mkdir(dir, { recursive: true });
            await fsp.writeFile(
              nodePath.join(dir, "SKILL.md"),
              `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(`Desc for ${name}`)}\n---\n\n${body}\n`,
            );
            return dir;
          };

          const alwaysDir = await makeSeed("always-global", "always-global", "# Always Global");
          const discoverableDir = await makeSeed("fancy", "Fancy Tool Suite", "# Fancy Tool Suite");
          const manualDir = await makeSeed("manual-ops", "manual-secret-ops", "# Manual Ops");
          const unprematManualDir = await makeSeed(
            "manual-cold",
            "cold-manual-skill",
            "# Cold Manual Skill Body",
          );
          const crossProfileDir = await makeSeed(
            "cross-prof",
            "cross-profile-only",
            "# Cross Profile",
          );

          await runWithFake(
            createNewSkillCommand({
              dir: alwaysDir,
              visibility: "always",
              profiles: ["default"],
              adopt: false,
            }),
          );
          await runWithFake(
            createNewSkillCommand({
              dir: discoverableDir,
              visibility: "discoverable",
              profiles: ["default"],
              scenes: ["tools"],
              adopt: false,
            }),
          );
          await runWithFake(
            createNewSkillCommand({
              dir: manualDir,
              visibility: "manual",
              profiles: ["default"],
              adopt: false,
            }),
          );
          await runWithFake(
            createNewSkillCommand({
              dir: unprematManualDir,
              visibility: "manual",
              profiles: ["default"],
              adopt: false,
            }),
          );
          await runWithFake(
            createNewSkillCommand({
              dir: crossProfileDir,
              visibility: "manual",
              profiles: ["isolated"],
              adopt: false,
            }),
          );

          const syncRep = await runWithFake(syncCommand({ full: true, dedupeWindowMs: 0 }));

          // Focused target gets exact slug-matched discoverable + manual + cross-profile skills, NO always-global, NO skill-catalog
          const focusedEntries = (await fsp.readdir(focusedDir)).sort();
          expect(focusedEntries).toEqual([
            "cross-profile-only",
            "fancy-tool-suite",
            "manual-secret-ops",
          ]);
          expect(
            await fsp.readFile(nodePath.join(focusedDir, "manual-secret-ops/SKILL.md"), "utf8"),
          ).toContain("# Manual Ops");
          expect(
            await fsp.readFile(nodePath.join(focusedDir, "cross-profile-only/SKILL.md"), "utf8"),
          ).toContain("# Cross Profile");

          // Missing skill name must emit a warning, never silently swallowed
          expect(syncRep.warnings.some((w) => w.includes("typo-missing-skill"))).toBe(true);

          // Explicit router: { enabled: true } still generates skill-catalog on allowlist target
          const routerEntries = (await fsp.readdir(withRouterDir)).sort();
          expect(routerEntries).toEqual(["manual-secret-ops", "skill-catalog"]);

          // Verify cold-manual-skill was NOT materialized yet (prefetch=exports-only)
          const preCatalog = await Effect.runPromise(store.readCatalog());
          const coldEntryBefore = preCatalog.entries.find((e) => e.name === "cold-manual-skill");
          expect(coldEntryBefore?.materializedPath).toBeNull();

          // Ad-hoc exportCommand auto-materializes cold manual skill into store/, updates by-name + catalog.json, and publishes it
          const expRes = await runWithFake(
            exportCommand({
              toDir: adhocDir,
              skills: ["cold-manual-skill", "nonexistent-adhoc"],
              mode: "copy",
            }),
          );
          expect(expRes.warnings.some((w) => w.includes("nonexistent-adhoc"))).toBe(true);
          const adhocNames = (await fsp.readdir(adhocDir)).sort();
          expect(adhocNames).toEqual(["cold-manual-skill"]);
          expect(
            await fsp.readFile(nodePath.join(adhocDir, "cold-manual-skill/SKILL.md"), "utf8"),
          ).toContain("# Cold Manual Skill Body");

          const postCatalog = await Effect.runPromise(store.readCatalog());
          const coldEntryAfter = postCatalog.entries.find((e) => e.name === "cold-manual-skill");
          expect(coldEntryAfter?.materializedPath).toBeTruthy();
          const byNameLink = await fsp.readlink(
            nodePath.join(store.paths.byNameRoot, "cold-manual-skill"),
          );
          expect(byNameLink).toBe(coldEntryAfter!.materializedPath!);
        }
      });
    },
  );

  test.concurrent(
    "20. include_requires recursively expands multi-hop & cyclic dependencies and exclude filters both explicit and global modes",
    async () => {
      await withCoreSandbox(async (__sb) => {
        const {
          tmpRoot,
          homeDir,
          configPath,
          exportDir,
          copyExportDir,
          fakeNotion,
          fakeUpstream,
          runWithFake,
          seedFakeSkill,
          mutateFakeSkill,
          seedFakeFile,
          seedFakeSource,
        } = __sb;
        {
          const store = makeStoreService({ homeDir, configPath });
          const globalExportDir = nodePath.join(tmpRoot, "global-filtered-export");

          await Effect.runPromise(
            store.writeConfig({
              version: 2,
              default_library: TEST_LIBRARY_ID,
              libraries: { [TEST_LIBRARY_ID]: fakeNotion.bindings.get(TEST_LIBRARY_ID)! },
              prefetch: "exports-only",
              exports: [
                {
                  dir: globalExportDir,
                  default_only: true,
                  include_requires: true,
                  exclude: ["dep-b", "noisy-discoverable"],
                  mode: "symlink",
                },
              ],
            }),
          );

          const makeSkill = async (
            name: string,
            visibility: "always" | "discoverable" | "manual",
          ) => {
            const d = nodePath.join(tmpRoot, "seeds-20", name);
            await fsp.mkdir(d, { recursive: true });
            await fsp.writeFile(
              nodePath.join(d, "SKILL.md"),
              `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(`Skill ${name}`)}\n---\n\n# ${name}\n`,
            );
            return await runWithFake(
              createNewSkillCommand({ dir: d, visibility, scenes: ["ops"], adopt: false }),
            );
          };

          await makeSkill("root-a", "always");
          await makeSkill("dep-b", "manual");
          await makeSkill("dep-c", "manual");
          await makeSkill("cycle-d", "manual");
          await makeSkill("cycle-e", "manual");
          await makeSkill("noisy-discoverable", "discoverable");
          await makeSkill("kept-discoverable", "discoverable");

          // Multi-hop: root-a -> dep-b -> dep-c; cycle: cycle-d <-> cycle-e
          await runWithFake(setSkillMetaCommand({ names: ["root-a"], requireNames: ["dep-b"] }));
          await runWithFake(setSkillMetaCommand({ names: ["dep-b"], requireNames: ["dep-c"] }));
          await runWithFake(setSkillMetaCommand({ names: ["cycle-d"], requireNames: ["cycle-e"] }));
          await runWithFake(setSkillMetaCommand({ names: ["cycle-e"], requireNames: ["cycle-d"] }));

          await runWithFake(syncCommand({ full: true, dedupeWindowMs: 0 }));

          // Global mode with include_requires=true expands root-a -> dep-b -> dep-c, then exclude removes dep-b and noisy-discoverable
          const globalNames = (await fsp.readdir(globalExportDir)).sort();
          expect(globalNames).toEqual(["dep-c", "root-a", "skill-catalog"]);
          const opsRef = await fsp.readFile(
            nodePath.join(globalExportDir, "skill-catalog/references/ops.md"),
            "utf8",
          );
          expect(opsRef).toContain("kept-discoverable");
          expect(opsRef).not.toContain("noisy-discoverable");

          // Explicit mode defaults include_requires=true (multi-hop A -> B -> C + cyclic D <-> E)
          const closureDir = nodePath.join(tmpRoot, "explicit-closure");
          await runWithFake(
            exportCommand({
              toDir: closureDir,
              skills: ["root-a", "cycle-d"],
              mode: "copy",
            }),
          );
          expect((await fsp.readdir(closureDir)).sort()).toEqual([
            "cycle-d",
            "cycle-e",
            "dep-b",
            "dep-c",
            "root-a",
          ]);

          // Explicit mode with exclude removes transitive dependency even though included by closure
          const excludedDir = nodePath.join(tmpRoot, "explicit-excluded");
          await runWithFake(
            exportCommand({
              toDir: excludedDir,
              skills: ["root-a"],
              exclude: ["dep-b"],
              mode: "copy",
            }),
          );
          expect((await fsp.readdir(excludedDir)).sort()).toEqual(["dep-c", "root-a"]);

          // Explicit mode with includeRequires: false disables transitive closure
          const noReqDir = nodePath.join(tmpRoot, "explicit-no-requires");
          await runWithFake(
            exportCommand({
              toDir: noReqDir,
              skills: ["root-a"],
              includeRequires: false,
              mode: "copy",
            }),
          );
          expect((await fsp.readdir(noReqDir)).sort()).toEqual(["root-a"]);
        }
      });
    },
  );

  test.concurrent(
    "21. copy mode safely coexists with unmanaged foreign directories across add, update, withdrawal, and blocks same-name overwrite",
    async () => {
      await withCoreSandbox(async (__sb) => {
        const {
          tmpRoot,
          homeDir,
          configPath,
          exportDir,
          copyExportDir,
          fakeNotion,
          fakeUpstream,
          runWithFake,
          seedFakeSkill,
          mutateFakeSkill,
          seedFakeFile,
          seedFakeSource,
        } = __sb;
        {
          const store = makeStoreService({ homeDir, configPath });
          const mixedDir = nodePath.join(tmpRoot, "host-mixed-skills");
          const foreignDir = nodePath.join(mixedDir, "foreign-builtin");
          await fsp.mkdir(foreignDir, { recursive: true });
          await fsp.writeFile(
            nodePath.join(foreignDir, "SKILL.md"),
            "# Host Builtin Skill (Untouched)\n",
          );

          await Effect.runPromise(
            store.writeConfig({
              version: 2,
              default_library: TEST_LIBRARY_ID,
              libraries: { [TEST_LIBRARY_ID]: fakeNotion.bindings.get(TEST_LIBRARY_ID)! },
              prefetch: "exports-only",
              exports: [],
            }),
          );

          const seedSkill = async (name: string, body: string) => {
            const d = nodePath.join(tmpRoot, "seeds-21", name);
            await fsp.mkdir(d, { recursive: true });
            await fsp.writeFile(
              nodePath.join(d, "SKILL.md"),
              `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(`Desc ${name}`)}\n---\n\n${body}\n`,
            );
            return await runWithFake(
              createNewSkillCommand({ dir: d, visibility: "manual", adopt: false }),
            );
          };

          await seedSkill("alpha-copy", "# Alpha v1");
          await seedSkill("beta-copy", "# Beta v1");
          await seedSkill("foreign-builtin", "# Colliding Name");
          await runWithFake(syncCommand({ full: true, dedupeWindowMs: 0 }));

          // 1. Initial copy export alongside foreign-builtin
          await runWithFake(
            exportCommand({
              toDir: mixedDir,
              skills: ["alpha-copy", "beta-copy"],
              mode: "copy",
            }),
          );
          expect((await fsp.readdir(mixedDir)).sort()).toEqual([
            "alpha-copy",
            "beta-copy",
            "foreign-builtin",
          ]);
          expect(
            await fsp.readFile(nodePath.join(mixedDir, "alpha-copy/SKILL.md"), "utf8"),
          ).toContain("# Alpha v1");
          const alphaMarker = JSON.parse(
            await fsp.readFile(
              nodePath.join(mixedDir, "alpha-copy/.ntn-managed-copy.json"),
              "utf8",
            ),
          );
          expect(alphaMarker.effectiveRev).toBeTruthy();
          expect(await fsp.readFile(nodePath.join(foreignDir, "SKILL.md"), "utf8")).toBe(
            "# Host Builtin Skill (Untouched)\n",
          );

          // 2. Update alpha-copy in Notion and re-export -> copy updates while foreign-builtin stays untouched
          fakeNotion.clockMs += 180_000;
          const edited = await runWithFake(editOrPullSkillCommand({ name: "alpha-copy" }));
          await fsp.writeFile(
            nodePath.join(edited.workdir, "SKILL.md"),
            '---\nname: "alpha-copy"\ndescription: "Desc alpha-copy"\n---\n\n# Alpha v2 Updated\n',
          );
          await runWithFake(pushWorkdirCommand({ workdir: edited.workdir }));

          await runWithFake(
            exportCommand({
              toDir: mixedDir,
              skills: ["alpha-copy", "beta-copy"],
              mode: "copy",
            }),
          );
          expect(
            await fsp.readFile(nodePath.join(mixedDir, "alpha-copy/SKILL.md"), "utf8"),
          ).toContain("# Alpha v2 Updated");
          expect(await fsp.readFile(nodePath.join(foreignDir, "SKILL.md"), "utf8")).toBe(
            "# Host Builtin Skill (Untouched)\n",
          );

          // 3. Remove beta-copy from allowlist -> managed copy automatically withdrawn, foreign-builtin intact
          await runWithFake(
            exportCommand({
              toDir: mixedDir,
              skills: ["alpha-copy"],
              mode: "copy",
            }),
          );
          expect((await fsp.readdir(mixedDir)).sort()).toEqual(["alpha-copy", "foreign-builtin"]);
          expect(await fsp.readFile(nodePath.join(foreignDir, "SKILL.md"), "utf8")).toBe(
            "# Host Builtin Skill (Untouched)\n",
          );

          // 4. Attempting to export a skill with the SAME name as foreign-builtin must fail with ConflictError
          const conflictErr = await runWithFake(
            exportCommand({
              toDir: mixedDir,
              skills: ["foreign-builtin"],
              mode: "copy",
            }).pipe(Effect.flip),
          );
          expect((conflictErr as ConflictError)._tag).toBe("ConflictError");
          expect((conflictErr as ConflictError).kind).toBe("foreign_target");
        }
      });
    },
  );

  test.concurrent(
    "22. bundles composition (with cycle guard), config.include_exports with fault isolation, doctor inspection, and export --spec 3 JSON shapes with relative paths",
    async () => {
      await withCoreSandbox(async (__sb) => {
        const {
          tmpRoot,
          homeDir,
          configPath,
          exportDir,
          copyExportDir,
          fakeNotion,
          fakeUpstream,
          runWithFake,
          seedFakeSkill,
          mutateFakeSkill,
          seedFakeFile,
          seedFakeSource,
        } = __sb;
        {
          const store = makeStoreService({ homeDir, configPath });
          const specDir = nodePath.join(tmpRoot, "specs");
          await fsp.mkdir(specDir, { recursive: true });
          await fsp.mkdir(nodePath.dirname(configPath), { recursive: true });
          await fsp.writeFile(
            nodePath.join(nodePath.dirname(configPath), "credentials.env"),
            "NOTION_TOKEN=ntn_test_token\n",
            { mode: 0o600 },
          );

          const includedSpecPath = nodePath.join(specDir, "team-projection.json");
          const missingSpecPath = nodePath.join(specDir, "does-not-exist.json");
          await fsp.writeFile(
            includedSpecPath,
            JSON.stringify(
              {
                bundles: {
                  "local-override": ["base-pack", "skill-two"],
                  "cycle-a": ["cycle-b", "skill-one"],
                  "cycle-b": ["cycle-a", "skill-three"],
                },
                exports: [
                  {
                    dir: "./out-from-include",
                    bundles: ["local-override", "cycle-a"],
                    mode: "copy",
                  },
                  {
                    dir: "./out-bad-bundle",
                    bundles: ["unknown-bundle-name"],
                    mode: "copy",
                  },
                ],
              },
              null,
              2,
            ),
          );

          await Effect.runPromise(
            store.writeConfig({
              version: 2,
              default_library: TEST_LIBRARY_ID,
              libraries: { [TEST_LIBRARY_ID]: fakeNotion.bindings.get(TEST_LIBRARY_ID)! },
              prefetch: "exports-only",
              bundles: {
                "base-pack": ["skill-one"],
                "local-override": ["skill-never-used"],
              },
              include_exports: [includedSpecPath, missingSpecPath],
              exports: [
                {
                  dir: exportDir,
                  default_only: true,
                  mode: "symlink",
                },
              ],
            }),
          );

          const seedSkill = async (name: string, visibility: "always" | "manual") => {
            const d = nodePath.join(tmpRoot, "seeds-22", name);
            await fsp.mkdir(d, { recursive: true });
            await fsp.writeFile(
              nodePath.join(d, "SKILL.md"),
              `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(`Desc ${name}`)}\n---\n\n# ${name}\n`,
            );
            return await runWithFake(createNewSkillCommand({ dir: d, visibility, adopt: false }));
          };

          await seedSkill("global-always", "always");
          await seedSkill("skill-one", "manual");
          await seedSkill("skill-two", "manual");
          await seedSkill("skill-three", "manual");

          // 1. Sync runs cleanly despite missing include_exports file, warns clearly, resolves relative dir & cyclic bundles
          const syncRep = await runWithFake(syncCommand({ full: true, dedupeWindowMs: 0 }));
          expect(syncRep.warnings.some((w) => w.includes("does-not-exist.json"))).toBe(true);
          expect(syncRep.warnings.some((w) => w.includes("unknown-bundle-name"))).toBe(true);

          expect((await fsp.readdir(exportDir)).sort()).toEqual(["global-always"]);
          expect((await fsp.readdir(nodePath.join(specDir, "out-from-include"))).sort()).toEqual([
            "skill-one",
            "skill-three",
            "skill-two",
          ]);
          // Unknown bundle must NOT leak global always skills into target directory
          expect((await fsp.readdir(nodePath.join(specDir, "out-bad-bundle"))).sort()).toEqual([]);

          // 2. doctorCommand checks all expanded include_exports targets and reports missing include as warn (ok: true)
          const doc = await runWithFake(doctorCommand({}));
          expect(doc.ok).toBe(true);
          expect(doc.checks.some((c) => c.name === "include_exports" && c.status === "warn")).toBe(
            true,
          );
          expect(
            doc.checks.some(
              (c) =>
                c.name === `export:${nodePath.join(specDir, "out-from-include")}` &&
                c.status === "pass",
            ),
          ).toBe(true);

          // 3. exportCommand({ specPath }) supports all 3 valid JSON shapes + relative dir resolution
          // Shape A: { bundles?, exports }
          const specObjPath = nodePath.join(specDir, "shape-obj.json");
          await fsp.writeFile(
            specObjPath,
            JSON.stringify({
              bundles: { extra: ["base-pack", "skill-two"] },
              exports: [{ dir: "./rel-obj", bundles: ["extra"], mode: "copy" }],
            }),
          );
          const resObj = await runWithFake(exportCommand({ specPath: specObjPath }));
          expect(resObj.targets.length).toBe(1);
          expect((await fsp.readdir(nodePath.join(specDir, "rel-obj"))).sort()).toEqual([
            "skill-one",
            "skill-two",
          ]);

          // Shape B: ExportTarget[] array
          const specArrPath = nodePath.join(specDir, "shape-arr.json");
          await fsp.writeFile(
            specArrPath,
            JSON.stringify([
              { dir: "./rel-arr-1", skills: ["skill-one"], mode: "copy" },
              {
                dir: "./rel-arr-2",
                bundles: ["base-pack"],
                skills: ["skill-three"],
                mode: "symlink",
              },
            ]),
          );
          const resArr = await runWithFake(exportCommand({ specPath: specArrPath }));
          expect(resArr.targets.length).toBe(2);
          expect((await fsp.readdir(nodePath.join(specDir, "rel-arr-1"))).sort()).toEqual([
            "skill-one",
          ]);
          expect((await fsp.readdir(nodePath.join(specDir, "rel-arr-2"))).sort()).toEqual([
            "skill-one",
            "skill-three",
          ]);

          // Shape C: Single ExportTarget object
          const specSinglePath = nodePath.join(specDir, "shape-single.json");
          await fsp.writeFile(
            specSinglePath,
            JSON.stringify({ dir: "./rel-single", skills: ["skill-two"], mode: "copy" }),
          );
          const resSingle = await runWithFake(exportCommand({ specPath: specSinglePath }));
          expect(resSingle.targets.length).toBe(1);
          expect((await fsp.readdir(nodePath.join(specDir, "rel-single"))).sort()).toEqual([
            "skill-two",
          ]);

          // Pure policy unit checks for expandBundlesAndSkills & loadExportSpecFile/resolveConfiguredExports
          const cfg = await Effect.runPromise(store.readConfig());
          const resolvedCfg = await Effect.runPromise(resolveConfiguredExports(cfg, configPath));
          expect(resolvedCfg.targets.length).toBe(3);
          expect(resolvedCfg.warnings.length).toBe(1);
          const loadedSpec = await Effect.runPromise(
            loadExportSpecFile({ specPath: specSinglePath, baseBundles: cfg.bundles }),
          );
          expect(loadedSpec.targets[0]!.dir).toBe(nodePath.join(specDir, "rel-single"));
          const expBundles = expandBundlesAndSkills(
            { dir: "/tmp/x", bundles: ["a"], mode: "copy" },
            { a: ["b", "x"], b: ["a", "y"] },
          );
          expect(expBundles.explicitNames).toEqual(["y", "x"]);
          expect(expBundles.isExplicitMode).toBe(true);
          const selEmpty = resolveExportSelection({
            allEffectiveSkills: [],
            catalogSkills: [],
            target: { dir: "/tmp/x", skills: ["missing"], mode: "copy" },
          });
          expect(selEmpty.missingSkills).toEqual(["missing"]);
          expect(selEmpty.resolvedRouterEnabled).toBe(false);

          // Explicit empty skills: [] must stay in explicit mode (never leak global always skills)
          const fakeAlways: SkillRecord = {
            id: "00000000-0000-4999-a000-000000000001",
            name: "should-not-leak",
            description: "Always skill",
            enabled: true,
            visibility: "always",
            profiles: ["default"],
            scenes: [],
            requiresIds: [],
            originSourceId: null,
            sourcePath: "",
            customMain: false,
            revision: "r1",
            previewHash: "",
            lastEditedTime: "2026-12-01T08:00:00.000Z",
          };
          const selExplicitEmpty = resolveExportSelection({
            allEffectiveSkills: [fakeAlways],
            catalogSkills: [fakeAlways],
            target: { dir: "/tmp/x", skills: [], mode: "copy" },
          });
          expect(selExplicitEmpty.mode).toBe("explicit");
          expect(selExplicitEmpty.selected).toEqual([]);
          expect(selExplicitEmpty.resolvedRouterEnabled).toBe(false);

          // Duplicate target directory inside a spec file fails cleanly before publishing
          const dupSpecPath = nodePath.join(specDir, "dup-dir.json");
          await fsp.writeFile(
            dupSpecPath,
            JSON.stringify([
              { dir: "./same-dir", skills: ["skill-one"], mode: "copy" },
              { dir: "./same-dir", skills: ["skill-two"], mode: "copy" },
            ]),
          );
          const dupErr = await runWithFake(
            exportCommand({ specPath: dupSpecPath }).pipe(Effect.flip),
          );
          expect(dupErr._tag).toBe("ConfigError");
        }
      });
    },
  );

  test.concurrent(
    "29. export --dry-run proves strictly zero disk writes for new targets, existing targets with removals/conflicts, and strict-mode conflict errors",
    async () => {
      await withCoreSandbox(async (__sb) => {
        const {
          tmpRoot,
          homeDir,
          configPath,
          exportDir,
          copyExportDir,
          fakeNotion,
          fakeUpstream,
          runWithFake,
          seedFakeSkill,
          mutateFakeSkill,
          seedFakeFile,
          seedFakeSource,
        } = __sb;
        {
          await runWithFake(
            initLibraryCommand({
              rootPageId: TEST_LIBRARY_ID,
              exportDirs: [exportDir],
            }),
          );

          seedFakeSkill({
            name: "exp-alpha",
            description: "Alpha always skill",
            visibility: "always",
            markdownBody: "# Alpha\n",
          });
          seedFakeSkill({
            name: "exp-beta",
            description: "Beta always skill",
            visibility: "always",
            markdownBody: "# Beta\n",
          });
          seedFakeSkill({
            name: "exp-manual",
            description: "Manual skill not yet materialized",
            visibility: "manual",
            markdownBody: "# Manual\n",
          });

          await runWithFake(syncCommand({ full: true, dedupeWindowMs: 0 }));

          const paths = resolveStorePaths({ homeDir, configPath });
          const beforeCatalogBytes = await fsp.readFile(paths.catalogPath, "utf8");
          const beforeManifestBytes = await fsp.readFile(paths.manifestPath, "utf8");

          // 1) Ad-hoc export --dry-run to a brand-new directory MUST NOT create the directory or touch catalog/manifest
          const brandNewTarget = nodePath.join(tmpRoot, "brand-new-dry-export");
          const adhocPlan = await runWithFake(
            exportCommand({
              toDir: brandNewTarget,
              skills: ["exp-alpha", "exp-manual"],
              dryRun: true,
            }),
          );
          expect(adhocPlan.dryRun).toBe(true);
          expect(adhocPlan.exportedDirs).toEqual([]);
          expect(await fsp.stat(brandNewTarget).catch(() => null)).toBeNull();
          expect(await fsp.readFile(paths.catalogPath, "utf8")).toBe(beforeCatalogBytes);
          expect(await fsp.readFile(paths.manifestPath, "utf8")).toBe(beforeManifestBytes);
          expect(adhocPlan.targets.length).toBe(1);
          expect(adhocPlan.targets[0]!.wouldWrite).toEqual(["exp-alpha", "exp-manual"]);
          expect(adhocPlan.targets[0]!.wouldRemove).toEqual([]);
          expect(adhocPlan.targets[0]!.routerIncluded).toBe(false);
          expect(adhocPlan.targets[0]!.exportedCount).toBe(2);

          // 2) Existing target with 1 up-to-date skill (exp-alpha), 1 stale managed skill to remove (exp-beta), and 1 foreign conflict (exp-manual)
          const partialTarget = nodePath.join(tmpRoot, "existing-dry-export");
          await runWithFake(
            exportCommand({
              toDir: partialTarget,
              skills: ["exp-alpha", "exp-beta"],
              mode: "symlink",
            }),
          );
          const conflictEntry = nodePath.join(partialTarget, "exp-manual");
          await fsp.mkdir(conflictEntry, { recursive: true });
          await fsp.writeFile(
            nodePath.join(conflictEntry, "SKILL.md"),
            "# Foreign manual\n",
            "utf8",
          );

          const beforePartialEntries = (await fsp.readdir(partialTarget)).sort();

          // 2a) Strict mode (default onConflict="error") still fails with ConflictError without modifying disk
          let strictErr: unknown = null;
          try {
            await runWithFake(
              exportCommand({
                toDir: partialTarget,
                skills: ["exp-alpha", "exp-manual"],
                dryRun: true,
              }),
            );
          } catch (e) {
            strictErr = e;
          }
          expect(strictErr).not.toBeNull();
          expect((strictErr as ConflictError).kind).toBe("foreign_target");
          expect((await fsp.readdir(partialTarget)).sort()).toEqual(beforePartialEntries);

          // 2b) onConflict="skip" reports wouldWrite, wouldRemove, wouldSkipConflicts without touching disk
          const skipPlan = await runWithFake(
            exportCommand({
              toDir: partialTarget,
              skills: ["exp-alpha", "exp-manual"],
              onConflict: "skip",
              dryRun: true,
            }),
          );
          expect(skipPlan.dryRun).toBe(true);
          expect(skipPlan.targets[0]!.wouldWrite).toEqual([]); // exp-alpha up to date, exp-manual conflicted
          expect(skipPlan.targets[0]!.wouldRemove).toEqual(["exp-beta"]);
          expect(skipPlan.targets[0]!.wouldSkipConflicts?.map((c) => c.name)).toEqual([
            "exp-manual",
          ]);
          expect((await fsp.readdir(partialTarget)).sort()).toEqual(beforePartialEntries);

          // 3) No --to / --spec global export --dry-run delegates to sync --dry-run with zero writes
          const globalPlan = await runWithFake(exportCommand({ dryRun: true }));
          expect(globalPlan.dryRun).toBe(true);
          expect(globalPlan.targets.length).toBe(1);
          expect(globalPlan.targets[0]!.dir).toBe(exportDir);
          expect(await fsp.readFile(paths.catalogPath, "utf8")).toBe(beforeCatalogBytes);
        }
      });
    },
  );
});
