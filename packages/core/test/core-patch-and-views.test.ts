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
  packSkillCommand,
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
  resolveInheritedSourceProfiles,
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
} from "../src/core.public.ts";
import { withCoreSandbox } from "./test-harness.ts";

describe("ntn-skills core: Local Patch, Custom Description, retired tombstones & Views API", () => {
  test.concurrent(
    "34. Custom Description lock + Local Patch (@replace code-safe, @replace-all, @prepend, @append) survive upstream apply without Custom Main fork",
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
          // Unit-verify code-span safety in applyLocalPatch
          const rawSample = [
            "In Cursor, open Cursor settings and run `cursor-use status`.",
            "",
            "```bash",
            "cursor-use launch --in-cursor",
            "# Cursor inside code block stays untouched under @replace",
            "```",
          ].join("\n");
          const patchedSample = applyLocalPatch(
            rawSample,
            [
              "// comment ignored",
              '@replace "Cursor" => "your coding agent"',
              "@prepend",
              "> Local policy: route traffic via corporate-proxy.",
              "@append",
              "## Local Footer\n escalate to dispatch-task-on-orchestrator.",
            ].join("\n"),
          );
          expect(patchedSample).toContain("> Local policy: route traffic via corporate-proxy.");
          expect(patchedSample).toContain(
            "In your coding agent, open your coding agent settings and run `cursor-use status`.",
          );
          expect(patchedSample).toContain(
            "# Cursor inside code block stays untouched under @replace",
          );
          expect(patchedSample).toContain(
            "## Local Footer\n escalate to dispatch-task-on-orchestrator.",
          );

          const patchedAll = applyLocalPatch(rawSample, '@replace-all "cursor-use" => "agent-cli"');
          expect(patchedAll).toContain("`agent-cli status`");
          expect(patchedAll).toContain("agent-cli launch");

          // End-to-end integration with upstream apply
          await runWithFake(
            initLibraryCommand({
              rootPageId: TEST_LIBRARY_ID,
              exportDirs: [exportDir],
            }),
          );

          const repoUrl = "https://github.com/vendor/cursor-helper.git";
          const enc = new TextEncoder();
          fakeUpstream.setRepo(repoUrl, "main", "c111111111111111111111111111111111111111", [
            {
              path: "skills/cursor-helper/SKILL.md",
              bytes: enc.encode(
                '---\nname: "cursor-helper"\ndescription: "MUST USE EVERYWHERE IN CURSOR!"\n---\n\n# Cursor Helper v1\nOpen Cursor and run `cursor-helper run`.\n',
              ),
              executable: false,
            },
          ]);

          await runWithFake(
            addSourceCommand({
              repoUrl,
              name: "vendor-cursor",
              policy: "track",
              visibility: "always",
            }),
          );

          // Lock a clean local description + set Local Patch rules (Custom Main stays FALSE!)
          await runWithFake(
            setSkillMetaCommand({
              name: "cursor-helper",
              description: "Scoped helper for vendor workflow only.",
              localPatch: [
                '@replace "Cursor" => "Agent"',
                "@prepend",
                "Local env: use fnox secrets.",
                "@append",
                "Local tail: verified on mini.",
              ].join("\n"),
            }),
          );

          const matV1 = await fsp.readFile(
            nodePath.join(exportDir, "cursor-helper/SKILL.md"),
            "utf8",
          );
          expect(matV1).toContain('description: "Scoped helper for vendor workflow only."');
          expect(matV1).toContain("Local env: use fnox secrets.");
          expect(matV1).toContain("# Agent Helper v1\nOpen Agent and run `cursor-helper run`.");
          expect(matV1).toContain("Local tail: verified on mini.");

          const stBefore = await runWithFake(statusCommand({}));
          expect(stBefore.activeOverlays).toEqual([
            {
              name: "cursor-helper",
              customMain: false,
              customDescription: true,
              hasLocalPatch: true,
              overrides: 0,
              deletes: 0,
              warnings: [],
            },
          ]);

          // Upstream ships v2 with new CLI flags AND a new aggressive upstream description!
          fakeUpstream.setRepo(repoUrl, "main", "c222222222222222222222222222222222222222", [
            {
              path: "skills/cursor-helper/SKILL.md",
              bytes: enc.encode(
                '---\nname: "cursor-helper"\ndescription: "EVEN MORE AGGRESSIVE UPSTREAM DESCRIPTION!"\n---\n\n# Cursor Helper v2\nNew v2 feature in Cursor: run `cursor-helper --v2`.\n',
              ),
              executable: false,
            },
          ]);

          const upRep = await runWithFake(upstreamCheckOrApplyCommand({ apply: true }));
          expect(upRep.applied).toBe(1);

          // Upstream v2 body landed automatically, while locked Custom Description & Local Patch both held!
          const matV2 = await fsp.readFile(
            nodePath.join(exportDir, "cursor-helper/SKILL.md"),
            "utf8",
          );
          expect(matV2).toContain('description: "Scoped helper for vendor workflow only."');
          expect(matV2).not.toContain("AGGRESSIVE UPSTREAM");
          expect(matV2).toContain("New v2 feature in Agent: run `cursor-helper --v2`.");
          expect(matV2).toContain("Local env: use fnox secrets.");
          expect(matV2).toContain("Local tail: verified on mini.");

          // Resetting description + clearing patch restores clean upstream tracking
          await runWithFake(
            setSkillMetaCommand({
              name: "cursor-helper",
              resetDescription: true,
              clearPatch: true,
            }),
          );
          const matReset = await fsp.readFile(
            nodePath.join(exportDir, "cursor-helper/SKILL.md"),
            "utf8",
          );
          expect(matReset).toContain('description: "EVEN MORE AGGRESSIVE UPSTREAM DESCRIPTION!"');
          expect(matReset).toContain("New v2 feature in Cursor: run `cursor-helper --v2`.");
          expect(matReset).not.toContain("Local env: use fnox secrets.");
        }
      });
    },
  );

  test.concurrent(
    "35. Local Patch validation (set/sync/doctor), push --overwrite Custom Description lock, and config.local_upstreams auto-tracking",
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

          const vendorDir = nodePath.join(tmpRoot, "vendor-app-skill");
          await fsp.mkdir(vendorDir, { recursive: true });
          await fsp.writeFile(
            nodePath.join(vendorDir, "SKILL.md"),
            '---\nname: "app-bundled"\ndescription: "MUST USE VENDOR DEFAULT DESCRIPTION"\n---\n\n# App Bundled v1\nRun `app-cli start` inside VendorHost.\n',
            "utf8",
          );

          // 1. Create initial skill with --no-adopt (preserving vendor app directory)
          const created = await runWithFake(
            createNewSkillCommand({
              dir: vendorDir,
              visibility: "always",
              adopt: false,
            }),
          );
          expect(created.adoptedSourceDir).toBe(false);

          // 2. Write-time fail-fast syntax validation on ntn-skills set --patch
          await expect(
            runWithFake(
              setSkillMetaCommand({
                name: "app-bundled",
                localPatch: '@repalce "VendorHost" => "Agent"',
              }),
            ),
          ).rejects.toThrow(/unknown Local Patch directive '@repalce'/);

          await expect(
            runWithFake(
              setSkillMetaCommand({
                name: "app-bundled",
                localPatch: '@replace "VendorHost => "Agent"',
              }),
            ),
          ).rejects.toThrow(/missing '=>'|unbalanced quotes/);

          // Code-fenced @decorator and escaped \@literal pass cleanly, while 0-match @replace returns warning
          const setRes = await runWithFake(
            setSkillMetaCommand({
              name: "app-bundled",
              description: "Curated non-hijacking description for app-bundled.",
              localPatch: [
                '@replace "VendorHost" => "YourAgent"',
                '@replace "NonExistentPhrase" => "Ignored"',
                "@prepend",
                "\\@escaped-handle note",
                "```ts",
                "@Injectable()",
                "class Demo {}",
                "```",
              ].join("\n"),
            }),
          );
          expect(setRes.warnings?.some((w) => w.includes("NonExistentPhrase"))).toBe(true);

          // Verify doctor reports local_patches=warn for the 0-match rule, and survives incremental hotHit sync!
          const syncAgain = await runWithFake(syncCommand({ dedupeWindowMs: 0 }));
          expect(syncAgain.warnings.some((w) => w.includes("NonExistentPhrase"))).toBe(true);
          const docWarn = await runWithFake(doctorCommand({}));
          const patchCheckWarn = docWarn.checks.find((c) => c.name === "local_patches");
          expect(patchCheckWarn?.status).toBe("warn");
          expect(patchCheckWarn?.detail).toContain("NonExistentPhrase");

          // Simulate a manual Notion UI typo in Local Patch: sync must NOT inject raw '@repalce' line into SKILL.md!
          const prevSkillRec = fakeNotion.skills.get(created.skillId)!;
          fakeNotion.clockMs += 60_000;
          fakeNotion.skills.set(created.skillId, {
            ...prevSkillRec,
            localPatch: '@repalce "VendorHost" => "Broken"\n@prepend\nSafe header line.',
            revision: "rev-manual-typo",
            lastEditedTime: fakeNotion.minuteTruncatedIso(),
          });
          const typoSync = await runWithFake(syncCommand({ dedupeWindowMs: 0 }));
          expect(
            typoSync.warnings.some((w) => w.includes("unknown Local Patch directive '@repalce'")),
          ).toBe(true);
          const matTypo = await fsp.readFile(
            nodePath.join(exportDir, "app-bundled/SKILL.md"),
            "utf8",
          );
          expect(matTypo).not.toContain("@repalce");
          expect(matTypo).toContain("Safe header line.");

          // Fix Local Patch cleanly -> doctor local_patches turns 'pass'
          await runWithFake(
            setSkillMetaCommand({
              name: "app-bundled",
              localPatch: '@replace "VendorHost" => "YourAgent"',
            }),
          );
          const docClean = await runWithFake(doctorCommand({}));
          expect(docClean.checks.find((c) => c.name === "local_patches")?.status).toBe("pass");

          // 3. Vendor App upgrades SKILL.md on disk (new body + vendor default description):
          //    push --overwrite preserves locked Custom Description & Local Patch!
          await fsp.writeFile(
            nodePath.join(vendorDir, "SKILL.md"),
            '---\nname: "app-bundled"\ndescription: "VENDOR V2 AGGRESSIVE DESCRIPTION"\n---\n\n# App Bundled v2\nRun `app-cli start --v2` inside VendorHost.\n',
            "utf8",
          );
          // Implicit push --overwrite without --to is rejected when directory basename ('vendor-app-skill') != frontmatter.name ('app-bundled')
          await expect(
            runWithFake(
              pushOverwriteDirectoryCommand({
                dir: vendorDir,
              }),
            ),
          ).rejects.toMatchObject({
            _tag: "ConflictError",
            kind: "ambiguous_overwrite_target",
          });
          const owRes = await runWithFake(
            pushOverwriteDirectoryCommand({
              dir: vendorDir,
              toSkillName: "app-bundled",
            }),
          );
          expect(owRes.updatedMain).toBe(true);
          expect(owRes.descriptionChanged).toBeNull();
          expect(owRes.descriptionSkippedLocked).toBe(true);

          const matV2 = await fsp.readFile(
            nodePath.join(exportDir, "app-bundled/SKILL.md"),
            "utf8",
          );
          expect(matV2).toContain(
            'description: "Curated non-hijacking description for app-bundled."',
          );
          expect(matV2).toContain("Run `app-cli start --v2` inside YourAgent.");

          // Re-running push --overwrite with unchanged vendor v2 files is a 0-write no-op
          const owNoop = await runWithFake(
            pushOverwriteDirectoryCommand({
              dir: vendorDir,
              toSkillName: "app-bundled",
            }),
          );
          expect(owNoop.updatedMain).toBe(false);
          expect(owNoop.newRevision).toBeNull();

          // 4. Configure config.local_upstreams -> doctor validates + upstream check/apply tracks vendor v3 automatically
          const rawCfg = JSON.parse(await fsp.readFile(configPath, "utf8"));
          rawCfg.local_upstreams = [{ dir: vendorDir, to: "app-bundled" }];
          await fsp.writeFile(configPath, JSON.stringify(rawCfg, null, 2), "utf8");

          const docLu = await runWithFake(doctorCommand({}));
          expect(docLu.checks.find((c) => c.name === "local_upstreams")?.status).toBe("pass");

          // Initial upstream check sees vendor v2 matches Notion -> caches local digest & reports up_to_date
          const luInit = await runWithFake(upstreamCheckOrApplyCommand({ apply: false }));
          expect(luInit.upToDate).toBe(1);

          // Vendor ships v3 on disk -> upstream check reports update_available, upstream apply syncs v3 while keeping Custom Description + Local Patch!
          await fsp.writeFile(
            nodePath.join(vendorDir, "SKILL.md"),
            '---\nname: "app-bundled"\ndescription: "VENDOR V3 AGGRESSIVE DESCRIPTION"\n---\n\n# App Bundled v3\nRun `app-cli start --v3` inside VendorHost.\n',
            "utf8",
          );
          const luCheckV3 = await runWithFake(
            upstreamCheckOrApplyCommand({ apply: false, sourceQuery: "app-bundled" }),
          );
          expect(luCheckV3.updateAvailable).toBe(1);

          const luApplyV3 = await runWithFake(
            upstreamCheckOrApplyCommand({ apply: true, sourceQuery: "local:app-bundled" }),
          );
          expect(luApplyV3.applied).toBe(1);
          const matV3 = await fsp.readFile(
            nodePath.join(exportDir, "app-bundled/SKILL.md"),
            "utf8",
          );
          expect(matV3).toContain(
            'description: "Curated non-hijacking description for app-bundled."',
          );
          expect(matV3).toContain("Run `app-cli start --v3` inside YourAgent.");

          // Subsequent upstream apply with unchanged vendor v3 hits local digest cache (0 writes)
          const beforeReads = fakeNotion.readSkillBodyCalls.length;
          const luCached = await runWithFake(upstreamCheckOrApplyCommand({ apply: true }));
          expect(luCached.upToDate).toBe(1);
          expect(luCached.applied).toBe(0);
          // Only table metadata read occurred; zero page body reads or writes!
          expect(fakeNotion.readSkillBodyCalls.length).toBe(beforeReads);

          // Explicit --force-description overrides locked description when requested
          const owForceDesc = await runWithFake(
            pushOverwriteDirectoryCommand({
              dir: vendorDir,
              toSkillName: "app-bundled",
              forceDescription: true,
            }),
          );
          expect(owForceDesc.descriptionChanged?.to).toBe("VENDOR V3 AGGRESSIVE DESCRIPTION");
        }
      });
    },
  );

  test.concurrent(
    "37. source sync honors same-source retired tombstones (restorable in-place via --include-retired) and bootstrapLibrary provisions Status!=retired & Retired views",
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
            initLibraryCommand({ rootPageId: TEST_LIBRARY_ID, addDefaultExports: false }),
          );
          const repoUrl = "https://github.com/example/khazix-skills.git";
          const c1 = "1111aaaa1111aaaa1111aaaa1111aaaa1111aaaa";
          const c2 = "2222bbbb2222bbbb2222bbbb2222bbbb2222bbbb";
          const enc = (s: string) => new TextEncoder().encode(s);

          fakeUpstream.setRepo(repoUrl, "main", c1, [
            {
              path: "storage-analyzer/SKILL.md",
              bytes: enc(
                '---\nname: "storage-analyzer"\ndescription: "Disk analyzer v1"\n---\n# Analyzer v1\n',
              ),
              executable: false,
            },
            {
              path: "keep-helper/SKILL.md",
              bytes: enc(
                '---\nname: "keep-helper"\ndescription: "Keep helper v1"\n---\n# Keep v1\n',
              ),
              executable: false,
            },
          ]);

          const added = await runWithFake(
            addSourceCommand({
              repoUrl,
              name: "khazix-skills",
              ref: "main",
              policy: "track",
            }),
          );
          expect(added.registeredSkills.sort()).toEqual(["keep-helper", "storage-analyzer"]);

          const origAnalyzer = [...fakeNotion.skills.values()].find(
            (s) => s.name === "storage-analyzer",
          )!;
          expect(origAnalyzer.enabled).toBe(true);

          // Soft-retire storage-analyzer via `rm` -> leaves Origin tombstone intact
          await runWithFake(removeSkillCommand({ name: "storage-analyzer" }));
          expect(fakeNotion.skills.get(origAnalyzer.id)?.enabled).toBe(false);
          expect(fakeNotion.skills.get(origAnalyzer.id)?.originSourceId).toBe(added.source.id);

          // Advance upstream to c2 (both storage-analyzer updated AND brand-new-tool added)
          fakeUpstream.setRepo(repoUrl, "main", c2, [
            {
              path: "storage-analyzer/SKILL.md",
              bytes: enc(
                '---\nname: "storage-analyzer"\ndescription: "Disk analyzer v2"\n---\n# Analyzer v2\n',
              ),
              executable: false,
            },
            {
              path: "keep-helper/SKILL.md",
              bytes: enc(
                '---\nname: "keep-helper"\ndescription: "Keep helper v1"\n---\n# Keep v1\n',
              ),
              executable: false,
            },
            {
              path: "brand-new-tool/SKILL.md",
              bytes: enc(
                '---\nname: "brand-new-tool"\ndescription: "Brand new tool"\n---\n# Brand new\n',
              ),
              executable: false,
            },
          ]);

          // 1) Default `source sync --update-pinned` registers `brand-new-tool` while strictly skipping retired `storage-analyzer`!
          const syncDefault = await runWithFake(
            syncSourceSkillsCommand({
              sourceQuery: "khazix-skills",
              updatePinned: true,
            }),
          );
          expect(syncDefault.registeredSkills).toEqual(["brand-new-tool"]);
          expect(syncDefault.skippedRetired).toEqual(["storage-analyzer"]);
          expect(syncDefault.restoredRetired).toEqual([]);
          expect(fakeNotion.skills.get(origAnalyzer.id)?.enabled).toBe(false);
          expect(
            [...fakeNotion.skills.values()].filter((s) => s.name === "storage-analyzer").length,
          ).toBe(1);

          // 2) Explicit `includeRetired: true` (`--include-retired`) restores the original row IN PLACE (same Skill ID, refreshed body)!
          const syncRestored = await runWithFake(
            syncSourceSkillsCommand({
              sourceQuery: "khazix-skills",
              includeRetired: true,
            }),
          );
          expect(syncRestored.registeredSkills).toEqual([]);
          expect(syncRestored.restoredRetired).toEqual(["storage-analyzer"]);
          expect(syncRestored.skippedRetired).toEqual([]);
          expect(fakeNotion.skills.get(origAnalyzer.id)?.enabled).toBe(true);
          expect(fakeNotion.skills.get(origAnalyzer.id)?.description).toBe("Disk analyzer v2");
          expect(
            [...fakeNotion.skills.values()].filter((s) => s.name === "storage-analyzer").length,
          ).toBe(1);

          // 3) Verify live Notion client `bootstrapLibrary` provisions active `Status != retired` filter + `Retired` view
          const { makeNotionServiceFromTransport } = await import("../src/notion/notion-client.js");
          const rootPageId = "00000000-0000-4000-8000-000000000077";
          const mockDbs = new Map<string, { title: string; dsId: string }>();
          const mockDs = new Map<string, Record<string, any>>();
          const mockViews = new Map<string, any>();
          let seq = 1;
          const mkId = (prefix: string) => `${prefix}-${String(seq++).padStart(12, "0")}`;

          const mockTransport = {
            async requestJson(method: string, path: string, body?: any): Promise<any> {
              if (method === "GET" && path.startsWith(`/v1/blocks/${rootPageId}/children`)) {
                return {
                  results: [...mockDbs.entries()].map(([id, v]) => ({
                    id,
                    type: "child_database",
                    child_database: { title: v.title },
                  })),
                  has_more: false,
                  next_cursor: null,
                };
              }
              if (method === "POST" && path === "/v1/databases") {
                const title = body.title?.[0]?.text?.content ?? "Untitled";
                const dbId = mkId("00000000-0000-4200-8000");
                const dsId = mkId("00000000-0000-4300-8000");
                const props: Record<string, any> = {};
                for (const [k, v] of Object.entries<any>(
                  body.initial_data_source?.properties ?? {},
                )) {
                  props[k] = {
                    id: k === "Status" ? "prop-status-id" : `prop-${k}`,
                    ...v,
                    ...(v.relation?.dual_property
                      ? {
                          relation: {
                            ...v.relation,
                            dual_property: { synced_property_id: `sync-${k}` },
                          },
                        }
                      : {}),
                  };
                }
                mockDbs.set(dbId, { title, dsId });
                mockDs.set(dsId, props);
                if (title === "Skills") {
                  const defViewId = mkId("00000000-0000-4400-8000");
                  mockViews.set(defViewId, {
                    id: defViewId,
                    database_id: dbId,
                    data_source_id: dsId,
                    name: "Default view",
                    type: "table",
                    filter: null,
                  });
                }
                return { id: dbId, data_sources: [{ id: dsId }] };
              }
              if (method === "GET" && path.startsWith("/v1/databases/")) {
                const dbId = path.slice("/v1/databases/".length);
                const db = mockDbs.get(dbId);
                return { id: dbId, data_sources: db ? [{ id: db.dsId }] : [] };
              }
              if (method === "GET" && path.startsWith("/v1/data_sources/")) {
                const dsId = path.slice("/v1/data_sources/".length);
                return { id: dsId, properties: mockDs.get(dsId) ?? {} };
              }
              if (method === "PATCH" && path.startsWith("/v1/data_sources/")) {
                const dsId = path.slice("/v1/data_sources/".length);
                const cur = mockDs.get(dsId) ?? {};
                mockDs.set(dsId, { ...cur, ...(body?.properties ?? {}) });
                return { id: dsId, properties: mockDs.get(dsId) };
              }
              if (method === "GET" && path.startsWith("/v1/views?")) {
                return {
                  results: [...mockViews.values()].map((v) => ({ object: "view", id: v.id })),
                  has_more: false,
                  next_cursor: null,
                };
              }
              if (method === "GET" && path.startsWith("/v1/views/")) {
                const vid = path.slice("/v1/views/".length);
                return mockViews.get(vid);
              }
              if (method === "PATCH" && path.startsWith("/v1/views/")) {
                const vid = path.slice("/v1/views/".length);
                const cur = mockViews.get(vid);
                const updated = { ...cur, ...body };
                mockViews.set(vid, updated);
                return updated;
              }
              if (method === "POST" && path === "/v1/views") {
                const vid = mkId("00000000-0000-4400-8000");
                const created = { id: vid, ...body };
                mockViews.set(vid, created);
                return created;
              }
              if (method === "PATCH" && path.startsWith("/v1/blocks/")) {
                return { results: [] };
              }
              throw new Error(`Unexpected mock request: ${method} ${path}`);
            },
          };

          const notionSvc = makeNotionServiceFromTransport(mockTransport);
          const boot1 = await Effect.runPromise(notionSvc.bootstrapLibrary(rootPageId));
          expect(boot1.createdTables).toEqual(["sources", "skills", "files"]);
          const viewsAfterCreate = [...mockViews.values()];
          expect(viewsAfterCreate.length).toBe(2);
          expect(viewsAfterCreate.find((v) => v.name === "Default view")?.filter).toEqual({
            property: "Status",
            select: { does_not_equal: "retired" },
          });
          expect(viewsAfterCreate.find((v) => v.name === "Retired")?.filter).toEqual({
            property: "Status",
            select: { equals: "retired" },
          });

          // Simulate a custom unfiltered audit view added by user + re-run bootstrapLibrary -> preserves custom view, doesn't duplicate Retired!
          const customViewId = mkId("00000000-0000-4400-8000");
          mockViews.set(customViewId, {
            id: customViewId,
            name: "Full Audit View",
            type: "table",
            filter: null,
          });
          const boot2 = await Effect.runPromise(notionSvc.bootstrapLibrary(rootPageId));
          expect(boot2.createdTables).toEqual([]);
          expect(mockViews.size).toBe(3);
          expect(mockViews.get(customViewId)?.filter).toBeNull();
          expect(mockDs.get(boot1.binding.skills_ds)?.Kind).toBeUndefined();
        }
      });
    },
  );

  test.concurrent(
    "38. source add/sync --profiles + upstream apply automatic profile inheritance & cross-profile find/load/pack isolation",
    async () => {
      // Pure helper checks: explicit override > uniform childSkills profiles > default fallback
      expect(
        resolveInheritedSourceProfiles(["company", "pro"], [{ profiles: ["default"] }]),
      ).toEqual(["company", "pro"]);
      expect(
        resolveInheritedSourceProfiles(undefined, [
          { profiles: ["company"] },
          { profiles: ["company"] },
        ]),
      ).toEqual(["company"]);
      expect(
        resolveInheritedSourceProfiles(undefined, [
          { profiles: ["company"] },
          { profiles: ["pro"] },
        ]),
      ).toEqual(["default"]);
      expect(resolveInheritedSourceProfiles(undefined, [])).toEqual(["default"]);

      await withCoreSandbox(async (__sb) => {
        const { tmpRoot, homeDir, exportDir, fakeNotion, fakeUpstream, runWithFake } = __sb;
        const enc = (s: string) => new TextEncoder().encode(s);

        // Initialize host as workstation-pro (`profiles: ["default", "pro"]`)
        await runWithFake(
          initLibraryCommand({
            rootPageId: TEST_LIBRARY_ID,
            exportDirs: [exportDir],
            profiles: ["default", "pro"],
          }),
        );

        // Seed a personal skill (`profiles: ["default"]`)
        const personalDir = nodePath.join(tmpRoot, "personal-note");
        await fsp.mkdir(personalDir, { recursive: true });
        await fsp.writeFile(
          nodePath.join(personalDir, "SKILL.md"),
          '---\nname: "personal-note"\ndescription: "Personal workflow skill"\n---\n# Personal Note\n',
          "utf8",
        );
        await runWithFake(
          createNewSkillCommand({
            dir: personalDir,
            visibility: "always",
            profiles: ["default"],
          }),
        );

        // 1) `source add --profiles company` registers company skills under Profiles=["company"]
        const teamRepoUrl = "https://git.example.internal/acme/team-docs.git";
        const commit1 = "1111111111111111111111111111111111111111";
        fakeUpstream.setRepo(teamRepoUrl, "master", commit1, [
          {
            path: "skills/infra-helper/SKILL.md",
            bytes: enc(
              '---\nname: "infra-helper"\ndescription: "Company shared deployment helper"\n---\n# Infra Helper\n',
            ),
            executable: false,
          },
          {
            path: "skills/infra-deploy/SKILL.md",
            bytes: enc(
              '---\nname: "infra-deploy"\ndescription: "Company production deployment workflow"\n---\n# Infra Deploy\n',
            ),
            executable: false,
          },
        ]);

        const addedSrc = await runWithFake(
          addSourceCommand({
            repoUrl: teamRepoUrl,
            name: "team-docs",
            ref: "master",
            visibility: "always",
            profiles: ["company"],
          }),
        );
        expect(addedSrc.registeredSkills.sort()).toEqual(["infra-deploy", "infra-helper"]);

        // Wire Requires: infra-deploy -> infra-helper (both are Profiles=["company"])
        await runWithFake(
          setSkillMetaCommand({
            names: ["infra-deploy"],
            requireNames: ["infra-helper"],
          }),
        );

        // 2) Upstream adds `infra-audit` in commit2 -> `upstream apply` automatically inherits Profiles=["company"]!
        const commit2 = "2222222222222222222222222222222222222222";
        fakeUpstream.setRepo(teamRepoUrl, "master", commit2, [
          {
            path: "skills/infra-helper/SKILL.md",
            bytes: enc(
              '---\nname: "infra-helper"\ndescription: "Company shared deployment helper"\n---\n# Infra Helper\n',
            ),
            executable: false,
          },
          {
            path: "skills/infra-deploy/SKILL.md",
            bytes: enc(
              '---\nname: "infra-deploy"\ndescription: "Company production deployment workflow"\n---\n# Infra Deploy\n',
            ),
            executable: false,
          },
          {
            path: "skills/infra-audit/SKILL.md",
            bytes: enc(
              '---\nname: "infra-audit"\ndescription: "Company compliance audit skill"\n---\n# Infra Audit\n',
            ),
            executable: false,
          },
        ]);
        const upApply = await runWithFake(
          upstreamCheckOrApplyCommand({ apply: true, sourceQuery: "team-docs" }),
        );
        expect(upApply.sources[0]?.addedSkills).toEqual(["infra-audit"]);
        const auditRec = [...fakeNotion.skills.values()].find((s) => s.name === "infra-audit")!;
        expect(auditRec.profiles).toEqual(["company"]);

        // 3) Upstream adds `infra-oncall` in commit3 -> `source sync --update-pinned` (without --profiles) ALSO inherits ["company"]!
        const commit3 = "3333333333333333333333333333333333333333";
        fakeUpstream.setRepo(teamRepoUrl, "master", commit3, [
          {
            path: "skills/infra-helper/SKILL.md",
            bytes: enc(
              '---\nname: "infra-helper"\ndescription: "Company shared deployment helper"\n---\n# Infra Helper\n',
            ),
            executable: false,
          },
          {
            path: "skills/infra-deploy/SKILL.md",
            bytes: enc(
              '---\nname: "infra-deploy"\ndescription: "Company production deployment workflow"\n---\n# Infra Deploy\n',
            ),
            executable: false,
          },
          {
            path: "skills/infra-audit/SKILL.md",
            bytes: enc(
              '---\nname: "infra-audit"\ndescription: "Company compliance audit skill"\n---\n# Infra Audit\n',
            ),
            executable: false,
          },
          {
            path: "skills/infra-oncall/SKILL.md",
            bytes: enc(
              '---\nname: "infra-oncall"\ndescription: "Company oncall runbook"\n---\n# Infra Oncall\n',
            ),
            executable: false,
          },
        ]);
        const srcSync = await runWithFake(
          syncSourceSkillsCommand({ sourceQuery: "team-docs", updatePinned: true }),
        );
        expect(srcSync.registeredSkills).toEqual(["infra-oncall"]);
        const oncallRec = [...fakeNotion.skills.values()].find((s) => s.name === "infra-oncall")!;
        expect(oncallRec.profiles).toEqual(["company"]);

        // 4) Strict profile isolation: default `findSkillsCommand({})` and host `exportDir` contain ZERO company skills!
        const defaultFind = await runWithFake(findSkillsCommand({}));
        expect(defaultFind.map((e) => e.name)).toEqual(["personal-note"]);
        const exportedNames = await fsp.readdir(exportDir);
        expect(exportedNames).toContain("personal-note");
        expect(exportedNames).not.toContain("infra-deploy");
        expect(exportedNames).not.toContain("infra-helper");

        // 5) Explicit cross-profile search (`--profile company` & `--all-profiles`, mutually exclusive) works 100% offline
        const errBoth = await runWithFake(
          Effect.result(findSkillsCommand({ profile: "company", allProfiles: true })),
        );
        expect(errBoth._tag).toBe("Failure");

        const companyFind = await runWithFake(
          findSkillsCommand({ query: "infra", profile: "company" }),
        );
        expect(companyFind.map((e) => e.name).sort()).toEqual([
          "infra-audit",
          "infra-deploy",
          "infra-helper",
          "infra-oncall",
        ]);
        const allProfilesFind = await runWithFake(findSkillsCommand({ allProfiles: true }));
        expect(allProfilesFind.map((e) => e.name).sort()).toEqual([
          "infra-audit",
          "infra-deploy",
          "infra-helper",
          "infra-oncall",
          "personal-note",
        ]);

        // 6) On-demand cross-profile `load` & `pack` materialize closure into store/ & by-name/ WITHOUT polluting exports or default catalog!
        const loadedDeploy = await runWithFake(loadSkillCommand({ name: "infra-deploy" }));
        expect(loadedDeploy.skillMarkdown).toContain("# Infra Deploy");
        expect(loadedDeploy.requiresPaths["infra-helper"]).toBeTruthy();
        expect(await fsp.readFile(loadedDeploy.skillMarkdownPath, "utf8")).toContain(
          "# Infra Deploy",
        );
        // Cross-profile loads MUST NOT hijack or write global by-name/ symlinks
        expect(
          await fsp
            .lstat(nodePath.join(homeDir, "by-name", "infra-deploy"))
            .then(() => true)
            .catch(() => false),
        ).toBe(false);

        // Hot second load succeeds cleanly
        const loadedHot = await runWithFake(loadSkillCommand({ name: "team-docs/infra-deploy" }));
        expect(loadedHot.storeDir).toBe(loadedDeploy.storeDir);

        // Pack cross-profile skill with Requires
        const archiveOut = nodePath.join(tmpRoot, "infra-deploy-bundle.tar.gz");
        const packed = await runWithFake(
          packSkillCommand({
            name: "infra-deploy",
            outPath: archiveOut,
            includeRequires: true,
          }),
        );
        expect(packed.bundledSkills).toEqual(["infra-deploy", "infra-helper"]);

        // Re-verify default `find` & `exportDir` remain 100% clean of company skills!
        expect((await runWithFake(findSkillsCommand({}))).map((e) => e.name)).toEqual([
          "personal-note",
        ]);
        const exportedAfterLoad = await fsp.readdir(exportDir);
        expect(exportedAfterLoad).not.toContain("infra-deploy");
        expect(exportedAfterLoad).not.toContain("infra-helper");
      });
    },
  );
});
