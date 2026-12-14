import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as nodePath from "node:path";
import { Effect, Layer } from "effect";
import {
  type ConfigError,
  type ConflictError,
  LOCAL_UPSTREAM_SOURCE_PATH,
  NotFoundError,
  NotionPort,
  PRODUCTION_LIBRARY_ID,
  type SkillRecord,
  StoreLiveLayer,
  TEST_LIBRARY_ID,
  UPSTREAM_FILES_PAGE_TITLE,
  UpstreamLiveLayer,
  ZERO_BASE_SHA256,
  addSourceCommand,
  applyAuthoritativeFrontmatter,
  applyLocalPatch,
  attachSkillsBatchCommand,
  binaryBase64ToBlocks,
  classifySensitiveFile,
  computeOverlapWindowIso,
  createNewSkillCommand,
  createNewSkillsBatchCommand,
  decodeSupportingFilePayload,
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
  makeHttpOrNtnTransport,
  makeNotionServiceFromTransport,
  makeStoreService,
  markdownToBlocks,
  migrateSkillsCommand,
  moveToSystemTrash,
  normalizeOverlayFiles,
  normalizeUuid,
  packSkillCommand,
  parseSkillFrontmatter,
  publishExportTarget,
  pushOverwriteDirectoryCommand,
  pushWorkdirCommand,
  pushWorkdirsBatchCommand,
  reconcileLocalUpstreamsCommand,
  removeInternalCachePath,
  removeSkillsBatchCommand,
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
import { makeCoreFakeLayer } from "./fakes.ts";
import { withCoreSandbox } from "./test-harness.ts";
import { WireNotionTransportTwin } from "./wire-notion-twin.ts";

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
          await runWithFake(removeSkillsBatchCommand({ names: ["storage-analyzer"] }));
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

  test.concurrent(
    "39a. local_upstreams (1:1 to mode) preserves Custom Main, Custom Description, (base:<sha>) file overrides & delete tombstones, auto-resets absorbed Custom Main, and supports reset-overlay",
    async () => {
      await withCoreSandbox(async (__sb) => {
        const { tmpRoot, configPath, exportDir, fakeNotion, runWithFake } = __sb;
        await runWithFake(
          initLibraryCommand({
            rootPageId: TEST_LIBRARY_ID,
            exportDirs: [exportDir],
            profiles: ["default", "ops-host"],
          }),
        );

        // 1) Seed local upstream directory v1 and ingest into Notion
        const vendorDir = nodePath.join(tmpRoot, "vendor-tool");
        await fsp.mkdir(nodePath.join(vendorDir, "scripts"), { recursive: true });
        await fsp.mkdir(nodePath.join(vendorDir, "docs"), { recursive: true });
        await fsp.writeFile(
          nodePath.join(vendorDir, "SKILL.md"),
          '---\nname: "vendor-tool"\ndescription: "Vendor v1 description"\n---\n\n# Vendor Tool v1\nBase upstream workflow v1.\n',
          "utf8",
        );
        await fsp.writeFile(
          nodePath.join(vendorDir, "scripts/keep-synced.sh"),
          "#!/usr/bin/env bash\necho keep-v1\n",
          { encoding: "utf8", mode: 0o755 },
        );
        await fsp.writeFile(
          nodePath.join(vendorDir, "scripts/user-tuned.sh"),
          "#!/usr/bin/env bash\necho tuned-v1\n",
          { encoding: "utf8", mode: 0o755 },
        );
        await fsp.writeFile(
          nodePath.join(vendorDir, "docs/obsolete.md"),
          "# Obsolete Doc v1\n",
          "utf8",
        );

        const created = await runWithFake(
          createNewSkillCommand({
            dir: vendorDir,
            visibility: "always",
            profiles: ["default", "ops-host"],
            scenes: ["tooling"],
            adopt: false,
          }),
        );

        const rawCfg = JSON.parse(await fsp.readFile(configPath, "utf8"));
        rawCfg.local_upstreams = [{ dir: vendorDir, to: "vendor-tool" }];
        await fsp.writeFile(configPath, JSON.stringify(rawCfg, null, 2), "utf8");

        // 2) Description-only frontmatter edit via edit -> push locks customDescription WITHOUT falsely setting customMain
        const descEdit = await runWithFake(editOrPullSkillCommand({ name: "vendor-tool" }));
        const descOnlyMd = (
          await fsp.readFile(nodePath.join(descEdit.workdir, "SKILL.md"), "utf8")
        ).replace(
          'description: "Vendor v1 description"',
          'description: "Operator description from frontmatter"',
        );
        await fsp.writeFile(nodePath.join(descEdit.workdir, "SKILL.md"), descOnlyMd, "utf8");
        const descDiff = await runWithFake(diffWorkdirCommand({ workdir: descEdit.workdir }));
        expect(descDiff.descriptionChanged?.to).toBe("Operator description from frontmatter");
        expect(descDiff.items).toEqual([]);
        const descPush = await runWithFake(pushWorkdirCommand({ workdir: descEdit.workdir }));
        expect(descPush.updatedMain).toBe(false);
        expect(descPush.customMainActive).toBe(false);
        expect(fakeNotion.skills.get(created.skillId)?.customMain).toBe(false);
        expect(fakeNotion.skills.get(created.skillId)?.customDescription).toBe(true);

        // Lock final curated description via set --description, then customize SKILL.md + files via edit -> push
        await runWithFake(
          setSkillMetaCommand({
            name: "vendor-tool",
            description: "Curated operator description",
          }),
        );

        const work = await runWithFake(editOrPullSkillCommand({ name: "vendor-tool" }));
        await fsp.writeFile(
          nodePath.join(work.workdir, "SKILL.md"),
          '---\nname: "vendor-tool"\ndescription: "Curated operator description"\n---\n\n# Vendor Tool Operator Fork\nCustom operator instructions.\n',
          "utf8",
        );
        await fsp.writeFile(
          nodePath.join(work.workdir, "scripts/user-tuned.sh"),
          "#!/usr/bin/env bash\necho user-custom-tuned\n",
          { encoding: "utf8", mode: 0o755 },
        );
        await fsp.writeFile(
          nodePath.join(work.workdir, "scripts/user-extra.sh"),
          "#!/usr/bin/env bash\necho user-extra-only\n",
          { encoding: "utf8", mode: 0o755 },
        );
        await moveToSystemTrash(nodePath.join(work.workdir, "docs/obsolete.md"));

        const fullDiff = await runWithFake(diffWorkdirCommand({ workdir: work.workdir }));
        expect(fullDiff.items.find((i) => i.path === "docs/obsolete.md")?.plannedAction).toBe(
          "upsert_file_delete_overlay",
        );

        const pushed = await runWithFake(pushWorkdirCommand({ workdir: work.workdir }));
        expect(pushed.updatedMain).toBe(true);
        expect(pushed.customMainActive).toBe(true);

        const afterPushSk = fakeNotion.skills.get(created.skillId)!;
        expect(afterPushSk.customMain).toBe(true);
        expect(afterPushSk.customDescription).toBe(true);
        const afterPushFiles = [...fakeNotion.files.values()].filter(
          (f) => f.skillId === created.skillId,
        );
        expect(afterPushFiles.find((f) => f.path === "scripts/user-tuned.sh")?.baseSha256).toBe(
          sha256Hex("#!/usr/bin/env bash\necho tuned-v1\n"),
        );
        expect(afterPushFiles.find((f) => f.path === "scripts/user-extra.sh")?.baseSha256).toBe(
          "0".repeat(64),
        );
        expect(afterPushFiles.find((f) => f.path === "docs/obsolete.md")?.status).toBe("delete");
        expect(
          afterPushFiles.find((f) => f.path === "scripts/keep-synced.sh")?.baseSha256,
        ).toBeUndefined();

        // 3) Upstream directory upgrades to v2 (changing SKILL.md, keep-synced.sh, user-tuned.sh, obsolete.md, and adding new-v2.sh)
        await fsp.writeFile(
          nodePath.join(vendorDir, "SKILL.md"),
          '---\nname: "vendor-tool"\ndescription: "AGGRESSIVE VENDOR V2 DESCRIPTION"\n---\n\n# Vendor Tool v2\nUpstream v2 body.\n',
          "utf8",
        );
        await fsp.writeFile(
          nodePath.join(vendorDir, "scripts/keep-synced.sh"),
          "#!/usr/bin/env bash\necho keep-v2\n",
          { encoding: "utf8", mode: 0o755 },
        );
        await fsp.writeFile(
          nodePath.join(vendorDir, "scripts/user-tuned.sh"),
          "#!/usr/bin/env bash\necho tuned-v2\n",
          { encoding: "utf8", mode: 0o755 },
        );
        await fsp.writeFile(
          nodePath.join(vendorDir, "docs/obsolete.md"),
          "# Obsolete Doc v2\n",
          "utf8",
        );
        await fsp.writeFile(
          nodePath.join(vendorDir, "scripts/new-v2.sh"),
          "#!/usr/bin/env bash\necho new-v2\n",
          { encoding: "utf8", mode: 0o755 },
        );

        const applyV2 = await runWithFake(
          upstreamCheckOrApplyCommand({ apply: true, sourceQuery: "local:vendor-tool" }),
        );
        expect(applyV2.applied).toBe(1);
        expect(
          applyV2.sources[0]?.previewDriftWarnings.some((w) => w.includes("scripts/user-tuned.sh")),
        ).toBe(true);

        // Verify Notion governance attributes + user overlays survived while unmodified files advanced to v2!
        const skAfterV2 = fakeNotion.skills.get(created.skillId)!;
        expect(skAfterV2.visibility).toBe("always");
        expect(skAfterV2.profiles).toEqual(["default", "ops-host"]);
        expect(skAfterV2.scenes).toEqual(["tooling"]);
        expect(skAfterV2.customMain).toBe(true);
        expect(skAfterV2.customDescription).toBe(true);
        expect(skAfterV2.description).toBe("Curated operator description");

        const expRoot = nodePath.join(exportDir, "vendor-tool");
        const expMdV2 = await fsp.readFile(nodePath.join(expRoot, "SKILL.md"), "utf8");
        expect(expMdV2).toContain('description: "Curated operator description"');
        expect(expMdV2).toContain("# Vendor Tool Operator Fork");
        expect(expMdV2).not.toContain("Upstream v2 body.");
        expect(await fsp.readFile(nodePath.join(expRoot, "scripts/keep-synced.sh"), "utf8")).toBe(
          "#!/usr/bin/env bash\necho keep-v2\n",
        );
        expect(await fsp.readFile(nodePath.join(expRoot, "scripts/new-v2.sh"), "utf8")).toBe(
          "#!/usr/bin/env bash\necho new-v2\n",
        );
        expect(await fsp.readFile(nodePath.join(expRoot, "scripts/user-tuned.sh"), "utf8")).toBe(
          "#!/usr/bin/env bash\necho user-custom-tuned\n",
        );
        expect(await fsp.readFile(nodePath.join(expRoot, "scripts/user-extra.sh"), "utf8")).toBe(
          "#!/usr/bin/env bash\necho user-extra-only\n",
        );
        expect(
          await fsp
            .stat(nodePath.join(expRoot, "docs/obsolete.md"))
            .then(() => true)
            .catch(() => false),
        ).toBe(false);

        // 4) Upstream v3 absorbs user's SKILL.md body & user-tuned.sh and deletes docs/obsolete.md -> auto-resets customMain=false!
        // Also remove unmodified scripts/new-v2.sh upstream to verify unmodified upstream file archival,
        // and switch local_upstreams entry to omit `to` (auto-resolving target from SKILL.md frontmatter name).
        const cfgNoTo = JSON.parse(await fsp.readFile(configPath, "utf8"));
        cfgNoTo.local_upstreams = [{ dir: vendorDir }];
        await fsp.writeFile(configPath, JSON.stringify(cfgNoTo, null, 2), "utf8");
        await fsp.writeFile(
          nodePath.join(vendorDir, "SKILL.md"),
          '---\nname: "vendor-tool"\ndescription: "Vendor v3 upstream description"\n---\n\n# Vendor Tool Operator Fork\nCustom operator instructions.\n',
          "utf8",
        );
        await fsp.writeFile(
          nodePath.join(vendorDir, "scripts/user-tuned.sh"),
          "#!/usr/bin/env bash\necho user-custom-tuned\n",
          { encoding: "utf8", mode: 0o755 },
        );
        await moveToSystemTrash(nodePath.join(vendorDir, "docs/obsolete.md"));
        await moveToSystemTrash(nodePath.join(vendorDir, "scripts/new-v2.sh"));

        fakeNotion.failAfterWriteOnce = true;
        const applyV3 = await runWithFake(upstreamCheckOrApplyCommand({ apply: true }));
        expect(applyV3.applied).toBe(1);
        const skAfterV3 = fakeNotion.skills.get(created.skillId)!;
        expect(skAfterV3.customMain).toBe(false);
        expect(skAfterV3.customDescription).toBe(true);
        expect(skAfterV3.description).toBe("Curated operator description");
        const filesAfterV3 = [...fakeNotion.files.values()].filter(
          (f) => f.skillId === created.skillId,
        );
        expect(
          filesAfterV3.find((f) => f.path === "scripts/user-tuned.sh")?.baseSha256,
        ).toBeUndefined();
        expect(filesAfterV3.some((f) => f.path === "docs/obsolete.md")).toBe(false);
        expect(filesAfterV3.some((f) => f.path === "scripts/new-v2.sh")).toBe(false);
        expect(await fsp.readFile(nodePath.join(expRoot, "scripts/user-tuned.sh"), "utf8")).toBe(
          "#!/usr/bin/env bash\necho user-custom-tuned\n",
        );
        expect(await fsp.readFile(nodePath.join(expRoot, "scripts/user-extra.sh"), "utf8")).toBe(
          "#!/usr/bin/env bash\necho user-extra-only\n",
        );

        // 4b) Zero-fork Local Patch on local_upstreams skill auto-clears when upstream absorbs the patched text
        await runWithFake(
          setSkillMetaCommand({
            name: "vendor-tool",
            localPatch: '@replace "Custom operator instructions." => "Absorbed v4 instructions."',
          }),
        );
        await fsp.writeFile(
          nodePath.join(vendorDir, "SKILL.md"),
          '---\nname: "vendor-tool"\ndescription: "Vendor v4 upstream description"\n---\n\n# Vendor Tool Operator Fork\nAbsorbed v4 instructions.\n',
          "utf8",
        );
        fakeNotion.failAfterWriteOnce = true;
        const applyV4 = await runWithFake(upstreamCheckOrApplyCommand({ apply: true }));
        expect(applyV4.applied).toBe(1);
        expect(fakeNotion.skills.get(created.skillId)?.localPatch).toBe("");

        // 5) resetOverlayCommand & set --reset-description cleanly restore a customized local_upstreams skill back to local upstream
        const work2 = await runWithFake(editOrPullSkillCommand({ name: "vendor-tool" }));
        await fsp.writeFile(
          nodePath.join(work2.workdir, "SKILL.md"),
          '---\nname: "vendor-tool"\ndescription: "Curated operator description"\n---\n\n# Temporary Divergent Fork\n',
          "utf8",
        );
        await fsp.writeFile(
          nodePath.join(work2.workdir, "scripts/keep-synced.sh"),
          "#!/usr/bin/env bash\necho temporary-divergent\n",
          { encoding: "utf8", mode: 0o755 },
        );
        await runWithFake(pushWorkdirCommand({ workdir: work2.workdir }));
        expect(fakeNotion.skills.get(created.skillId)?.customMain).toBe(true);

        const resetRes = await runWithFake(resetOverlayCommand({ name: "vendor-tool" }));
        expect(resetRes.resetMain).toBe(true);
        expect(resetRes.archivedOverlays).toBeGreaterThanOrEqual(2);
        expect(fakeNotion.skills.get(created.skillId)?.customMain).toBe(false);
        expect(await fsp.readFile(nodePath.join(expRoot, "scripts/keep-synced.sh"), "utf8")).toBe(
          "#!/usr/bin/env bash\necho keep-v2\n",
        );
        expect(
          await fsp
            .stat(nodePath.join(expRoot, "scripts/user-extra.sh"))
            .then(() => true)
            .catch(() => false),
        ).toBe(false);

        await runWithFake(setSkillMetaCommand({ name: "vendor-tool", resetDescription: true }));
        expect(fakeNotion.skills.get(created.skillId)?.customDescription).toBe(false);
        expect(fakeNotion.skills.get(created.skillId)?.description).toBe(
          "Vendor v4 upstream description",
        );

        // 6) Explicit manual pushOverwriteDirectoryCommand retains force-overwrite semantics even when customMain=true
        const work3 = await runWithFake(editOrPullSkillCommand({ name: "vendor-tool" }));
        await fsp.writeFile(
          nodePath.join(work3.workdir, "SKILL.md"),
          '---\nname: "vendor-tool"\ndescription: "Vendor v3 upstream description"\n---\n\n# Manual Custom Fork Before Force Overwrite\n',
          "utf8",
        );
        await runWithFake(pushWorkdirCommand({ workdir: work3.workdir }));
        expect(fakeNotion.skills.get(created.skillId)?.customMain).toBe(true);

        const manualForceDir = nodePath.join(tmpRoot, "manual-force-dir");
        await fsp.mkdir(manualForceDir, { recursive: true });
        await fsp.writeFile(
          nodePath.join(manualForceDir, "SKILL.md"),
          '---\nname: "vendor-tool"\ndescription: "Manual Overwrite Desc"\n---\n\n# Explicitly Force Overwritten\n',
          "utf8",
        );
        const forceRep = await runWithFake(
          pushOverwriteDirectoryCommand({ dir: manualForceDir, toSkillName: "vendor-tool" }),
        );
        expect(forceRep.updatedMain).toBe(true);
        expect(await fsp.readFile(nodePath.join(expRoot, "SKILL.md"), "utf8")).toContain(
          "# Explicitly Force Overwritten",
        );
      });
    },
  );

  test.concurrent(
    "39b. pure user-created native skill (not in local_upstreams) keeps direct write semantics on edit -> push without overlay markers",
    async () => {
      await withCoreSandbox(async (__sb) => {
        const { tmpRoot, exportDir, fakeNotion, runWithFake } = __sb;
        await runWithFake(
          initLibraryCommand({
            rootPageId: TEST_LIBRARY_ID,
            exportDirs: [exportDir],
          }),
        );

        const seedDir = nodePath.join(tmpRoot, "pure-native-helper");
        await fsp.mkdir(nodePath.join(seedDir, "scripts"), { recursive: true });
        await fsp.mkdir(nodePath.join(seedDir, "docs"), { recursive: true });
        await fsp.writeFile(
          nodePath.join(seedDir, "SKILL.md"),
          '---\nname: "pure-native-helper"\ndescription: "Initial native description"\n---\n\n# Pure Native Helper v1\n',
          "utf8",
        );
        await fsp.writeFile(
          nodePath.join(seedDir, "scripts/a.sh"),
          "#!/usr/bin/env bash\necho a-v1\n",
          { encoding: "utf8", mode: 0o755 },
        );
        await fsp.writeFile(nodePath.join(seedDir, "docs/drop.md"), "# Drop Me\n", "utf8");

        const created = await runWithFake(
          createNewSkillCommand({
            dir: seedDir,
            visibility: "always",
            adopt: false,
          }),
        );

        const work = await runWithFake(editOrPullSkillCommand({ name: "pure-native-helper" }));
        await fsp.writeFile(
          nodePath.join(work.workdir, "SKILL.md"),
          '---\nname: "pure-native-helper"\ndescription: "Updated native description"\n---\n\n# Pure Native Helper v2\n',
          "utf8",
        );
        await fsp.writeFile(
          nodePath.join(work.workdir, "scripts/a.sh"),
          "#!/usr/bin/env bash\necho a-v2\n",
          { encoding: "utf8", mode: 0o755 },
        );
        await fsp.writeFile(
          nodePath.join(work.workdir, "scripts/b.sh"),
          "#!/usr/bin/env bash\necho b-v1\n",
          { encoding: "utf8", mode: 0o755 },
        );
        await moveToSystemTrash(nodePath.join(work.workdir, "docs/drop.md"));

        const diff = await runWithFake(diffWorkdirCommand({ workdir: work.workdir }));
        expect(diff.items.find((i) => i.path === "docs/drop.md")?.plannedAction).toBe(
          "archive_native_file",
        );

        const pushRep = await runWithFake(pushWorkdirCommand({ workdir: work.workdir }));
        expect(pushRep.updatedMain).toBe(true);
        expect(pushRep.customMainActive).toBe(false);

        const liveSk = fakeNotion.skills.get(created.skillId)!;
        expect(liveSk.customMain).toBe(false);
        expect(Boolean(liveSk.customDescription)).toBe(false);
        expect(liveSk.description).toBe("Updated native description");

        const liveFiles = [...fakeNotion.files.values()].filter(
          (f) => f.skillId === created.skillId,
        );
        expect(liveFiles.map((f) => f.path).sort()).toEqual(["scripts/a.sh", "scripts/b.sh"]);
        for (const lf of liveFiles) {
          expect(lf.status).toBe("override");
          expect(lf.baseSha256).toBeUndefined();
        }

        await expect(
          runWithFake(resetOverlayCommand({ name: "pure-native-helper" })),
        ).rejects.toBeInstanceOf(NotFoundError);
      });
    },
  );

  test.concurrent(
    "39c. readYourWrites.fileIds defeats Notion data_sources/query index lag across upstream apply, standalone local_upstreams & auto-detach",
    async () => {
      await withCoreSandbox(async (__sb) => {
        const { tmpRoot, homeDir, configPath, exportDir, fakeUpstream } = __sb;
        const twin = new WireNotionTransportTwin();
        twin.seedRootPage(TEST_LIBRARY_ID);

        let lagFilesQuery = false;
        const frozenFilesById = new Map<string, any>();

        const laggedFetch: typeof fetch = async (input, init) => {
          const urlStr =
            typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
          const parsedUrl = new URL(urlStr);
          const method = (init?.method ?? "GET").toUpperCase();
          const dsQueryMatch = parsedUrl.pathname.match(/^\/v1\/data_sources\/([^/]+)\/query$/);
          const realRes = await twin.fetchImpl(input, init);
          if (lagFilesQuery && method === "POST" && dsQueryMatch) {
            const dsId = dsQueryMatch[1]!.toLowerCase();
            const dsMeta = twin.dataSources.get(dsId);
            if (dsMeta?.title.toLowerCase() === "files" && realRes.ok) {
              const payload = (await realRes.json()) as {
                object: string;
                results?: any[];
                has_more?: boolean;
                next_cursor?: string | null;
              };
              const laggedResults = (payload.results ?? [])
                .filter((p) => frozenFilesById.has(p.id))
                .map((p) => frozenFilesById.get(p.id));
              return new Response(
                JSON.stringify({
                  ...payload,
                  results: laggedResults,
                }),
                {
                  status: 200,
                  headers: {
                    "content-type": "application/json",
                    date: new Date(twin.clockMs).toUTCString(),
                    "x-notion-server-time-ms": String(twin.clockMs),
                  },
                },
              );
            }
          }
          return realRes;
        };

        const storeLayer = StoreLiveLayer({ homeDir, configPath });
        const notionService = makeNotionServiceFromTransport(
          makeHttpOrNtnTransport({
            notionToken: "ntn_test_lag_token",
            minIntervalMs: 0,
            fetchImpl: laggedFetch,
            homeDir,
            configPath,
          }),
        );
        const wireLayer = Layer.mergeAll(
          storeLayer,
          Layer.succeed(NotionPort, notionService),
          fakeUpstream.toLayer().pipe(Layer.provide(storeLayer)),
        ).pipe(Layer.provideMerge(twin.clock.toLayer()));

        const runWire = <A, E>(eff: Effect.Effect<A, E, any>) =>
          Effect.runPromise(eff.pipe(Effect.provide(wireLayer)));

        const initRes = await runWire(
          initLibraryCommand({
            rootPageId: TEST_LIBRARY_ID,
            exportDirs: [exportDir],
          }),
        );

        // Seed local_upstreams skill v1 with 1 existing script
        const vendorDir = nodePath.join(tmpRoot, "lagged-vendor-skill");
        await fsp.mkdir(nodePath.join(vendorDir, "scripts"), { recursive: true });
        await fsp.writeFile(
          nodePath.join(vendorDir, "SKILL.md"),
          '---\nname: "lagged-vendor-skill"\ndescription: "Lagged v1"\n---\n\n# Lagged Vendor Skill v1\n',
          "utf8",
        );
        await fsp.writeFile(
          nodePath.join(vendorDir, "scripts/existing.sh"),
          "#!/usr/bin/env bash\necho existing-v1\n",
          { encoding: "utf8", mode: 0o755 },
        );

        await runWire(
          createNewSkillCommand({
            dir: vendorDir,
            visibility: "always",
            adopt: false,
          }),
        );

        // Also seed a Git Source skill with a base script + zero-fork Custom Description so upstream deletion triggers auto-detach
        const enc = (s: string) => new TextEncoder().encode(s);
        const repoUrl = "https://github.com/example/fixture-upstream.git";
        const sha1 = "1111111111111111111111111111111111111111";
        const sha2 = "2222222222222222222222222222222222222222";
        fakeUpstream.setRepo(repoUrl, "main", sha1, [
          {
            path: "skills/fixture-keep/SKILL.md",
            bytes: enc('---\nname: "fixture-keep"\ndescription: "Keep v1"\n---\n# Keep v1\n'),
            executable: false,
          },
          {
            path: "skills/fixture-detach/SKILL.md",
            bytes: enc('---\nname: "fixture-detach"\ndescription: "Detach v1"\n---\n# Detach v1\n'),
            executable: false,
          },
          {
            path: "skills/fixture-detach/scripts/base-kept.sh",
            bytes: enc("#!/usr/bin/env bash\necho base-kept-v1\n"),
            executable: true,
          },
        ]);
        await runWire(
          addSourceCommand({
            repoUrl,
            name: "fixture-upstream",
            ref: "main",
            visibility: "always",
          }),
        );
        await runWire(
          setSkillMetaCommand({
            name: "fixture-detach",
            description: "Customized description protecting fixture-detach",
          }),
        );

        const rawCfg = JSON.parse(await fsp.readFile(configPath, "utf8"));
        rawCfg.local_upstreams = [{ dir: vendorDir, to: "lagged-vendor-skill" }];
        await fsp.writeFile(configPath, JSON.stringify(rawCfg, null, 2), "utf8");

        // Freeze the Files data_source query index right BEFORE new/updated Files pages are written!
        for (const p of twin.pages.values()) {
          if (
            p.parent?.type === "data_source_id" &&
            p.parent.data_source_id === initRes.binding.files_ds &&
            !p.in_trash &&
            !p.archived
          ) {
            frozenFilesById.set(p.id, JSON.parse(JSON.stringify(p)));
          }
        }
        lagFilesQuery = true;

        // 1) Upgrade local_upstreams (update existing.sh + add new-lagged.sh) AND delete fixture-detach upstream in sha2
        await fsp.writeFile(
          nodePath.join(vendorDir, "SKILL.md"),
          '---\nname: "lagged-vendor-skill"\ndescription: "Lagged v2"\n---\n\n# Lagged Vendor Skill v2\n',
          "utf8",
        );
        await fsp.writeFile(
          nodePath.join(vendorDir, "scripts/existing.sh"),
          "#!/usr/bin/env bash\necho existing-v2\n",
          { encoding: "utf8", mode: 0o755 },
        );
        await fsp.writeFile(
          nodePath.join(vendorDir, "scripts/new-lagged.sh"),
          "#!/usr/bin/env bash\necho brand-new-under-lag\n",
          { encoding: "utf8", mode: 0o755 },
        );
        fakeUpstream.setRepo(repoUrl, "main", sha2, [
          {
            path: "skills/fixture-keep/SKILL.md",
            bytes: enc('---\nname: "fixture-keep"\ndescription: "Keep v2"\n---\n# Keep v2\n'),
            executable: false,
          },
        ]);

        const upRep = await runWire(upstreamCheckOrApplyCommand({ apply: true }));
        expect(upRep.applied).toBe(2);

        // Despite 100% stale files_ds/query responses, primary-key readYourWrites.fileIds materialized every script immediately!
        const expVendor = nodePath.join(exportDir, "lagged-vendor-skill");
        expect(await fsp.readFile(nodePath.join(expVendor, "scripts/existing.sh"), "utf8")).toBe(
          "#!/usr/bin/env bash\necho existing-v2\n",
        );
        expect(await fsp.readFile(nodePath.join(expVendor, "scripts/new-lagged.sh"), "utf8")).toBe(
          "#!/usr/bin/env bash\necho brand-new-under-lag\n",
        );
        const laggedStat = await fsp.stat(nodePath.join(expVendor, "scripts/new-lagged.sh"));
        expect((laggedStat.mode & 0o111) !== 0).toBe(true);

        const expDetached = nodePath.join(exportDir, "fixture-detach");
        expect(await fsp.readFile(nodePath.join(expDetached, "scripts/base-kept.sh"), "utf8")).toBe(
          "#!/usr/bin/env bash\necho base-kept-v1\n",
        );

        // 2) Standalone reconcileLocalUpstreamsCommand ALSO forwards readYourWrites.fileIds under files_ds/query lag!
        await fsp.writeFile(
          nodePath.join(vendorDir, "scripts/standalone-lagged.sh"),
          "#!/usr/bin/env bash\necho standalone-ryw\n",
          { encoding: "utf8", mode: 0o755 },
        );
        const catSnap = JSON.parse(
          await fsp.readFile(nodePath.join(homeDir, "catalog.json"), "utf8"),
        );
        const standaloneItems = await runWire(
          reconcileLocalUpstreamsCommand({
            libraryId: TEST_LIBRARY_ID,
            libState: catSnap.libraries[TEST_LIBRARY_ID],
            candidates: [{ dir: vendorDir, to: "lagged-vendor-skill" }],
            apply: true,
            initialProcessedUpdates: 0,
          }),
        );
        expect(standaloneItems[0]?.status).toBe("applied");
        expect(
          await fsp.readFile(nodePath.join(expVendor, "scripts/standalone-lagged.sh"), "utf8"),
        ).toBe("#!/usr/bin/env bash\necho standalone-ryw\n");

        // 3) [RA-P1-2] Subsequent metadata update (advancing Skills.Revision without passing fileIds in RYW)
        // MUST NOT wipe recently written scripts when files_ds/query is STILL lagging!
        await runWire(
          setSkillMetaCommand({
            name: "lagged-vendor-skill",
            description: "Metadata update while files_ds/query still lags",
          }),
        );
        expect(await fsp.readFile(nodePath.join(expVendor, "scripts/new-lagged.sh"), "utf8")).toBe(
          "#!/usr/bin/env bash\necho brand-new-under-lag\n",
        );
        expect(
          await fsp.readFile(nodePath.join(expVendor, "scripts/standalone-lagged.sh"), "utf8"),
        ).toBe("#!/usr/bin/env bash\necho standalone-ryw\n");

        // 4) [RA-P1-2] Follow-up upstream apply AND edit -> push while files_ds/query still lags
        // MUST reuse known filePageId via primary-key readback and create ZERO duplicate Files pages!
        await fsp.writeFile(
          nodePath.join(vendorDir, "scripts/new-lagged.sh"),
          "#!/usr/bin/env bash\necho brand-new-under-lag-v2\n",
          { encoding: "utf8", mode: 0o755 },
        );
        const upRep2 = await runWire(
          upstreamCheckOrApplyCommand({ apply: true, sourceQuery: "lagged-vendor-skill" }),
        );
        expect(upRep2.applied).toBe(1);
        expect(await fsp.readFile(nodePath.join(expVendor, "scripts/new-lagged.sh"), "utf8")).toBe(
          "#!/usr/bin/env bash\necho brand-new-under-lag-v2\n",
        );

        const laggedEdit = await runWire(editOrPullSkillCommand({ name: "lagged-vendor-skill" }));
        await fsp.writeFile(
          nodePath.join(laggedEdit.workdir, "scripts/standalone-lagged.sh"),
          "#!/usr/bin/env bash\necho standalone-customized-under-lag\n",
          { encoding: "utf8", mode: 0o755 },
        );
        await runWire(pushWorkdirCommand({ workdir: laggedEdit.workdir }));
        expect(
          await fsp.readFile(nodePath.join(expVendor, "scripts/standalone-lagged.sh"), "utf8"),
        ).toBe("#!/usr/bin/env bash\necho standalone-customized-under-lag\n");

        const catAfterLaggedEdits = JSON.parse(
          await fsp.readFile(nodePath.join(homeDir, "catalog.json"), "utf8"),
        );
        const vendorSkillEntry = Object.values(
          catAfterLaggedEdits.libraries[TEST_LIBRARY_ID].skills as Record<string, SkillRecord>,
        ).find((s) => s.name === "lagged-vendor-skill")!;
        const activeVendorFilePages = [...twin.pages.values()].filter(
          (p) =>
            p.parent?.type === "data_source_id" &&
            p.parent.data_source_id === initRes.binding.files_ds &&
            !p.in_trash &&
            !p.archived &&
            p.properties?.Skill?.relation?.some(
              (r: { id: string }) => normalizeUuid(r.id) === normalizeUuid(vendorSkillEntry.id),
            ),
        );
        const activeVendorPaths = activeVendorFilePages
          .map((p) => p.properties?.Path?.rich_text?.[0]?.plain_text ?? "")
          .sort();
        expect(activeVendorPaths).toEqual([
          "scripts/existing.sh",
          "scripts/new-lagged.sh",
          "scripts/standalone-lagged.sh",
        ]);

        // 5) [RB-P2-1] Manual detachSkillsBatchCommand ALSO forwards readYourWrites.fileIds under files_ds/query lag!
        const sha3 = "3333333333333333333333333333333333333333";
        fakeUpstream.setRepo(repoUrl, "main", sha3, [
          {
            path: "skills/fixture-keep/SKILL.md",
            bytes: enc('---\nname: "fixture-keep"\ndescription: "Keep v3"\n---\n# Keep v3\n'),
            executable: false,
          },
          {
            path: "skills/fixture-keep/scripts/manual-detach.sh",
            bytes: enc("#!/usr/bin/env bash\necho manual-detach-ok\n"),
            executable: true,
          },
        ]);
        await runWire(
          upstreamCheckOrApplyCommand({ apply: true, sourceQuery: "fixture-upstream" }),
        );
        const manualDetached = await runWire(detachSkillsBatchCommand({ names: ["fixture-keep"] }));
        expect(manualDetached.detached[0]?.persistedSupportingFiles).toBe(1);
        expect(
          await fsp.readFile(
            nodePath.join(exportDir, "fixture-keep/scripts/manual-detach.sh"),
            "utf8",
          ),
        ).toBe("#!/usr/bin/env bash\necho manual-detach-ok\n");
      });
    },
  );

  test.concurrent(
    "39d. [P0-1 & RB-P1-2] cross-machine asymmetric local_upstreams edit, offline ENOENT edit without 'to', and remote baseline drift guardrail",
    async () => {
      await withCoreSandbox(async (__sb) => {
        const { tmpRoot, configPath, exportDir, fakeNotion, fakeUpstream, runWithFake } = __sb;
        await runWithFake(
          initLibraryCommand({
            rootPageId: TEST_LIBRARY_ID,
            exportDirs: [exportDir],
          }),
        );

        // 1) Host A creates and binds `cross-host-tool` via local_upstreams
        const hostAVendorDir = nodePath.join(tmpRoot, "host-a-vendor");
        await fsp.mkdir(nodePath.join(hostAVendorDir, "scripts"), { recursive: true });
        await fsp.writeFile(
          nodePath.join(hostAVendorDir, "SKILL.md"),
          '---\nname: "cross-host-tool"\ndescription: "Upstream v1 desc"\n---\n\n# Cross Host Tool v1\n',
          "utf8",
        );
        await fsp.writeFile(
          nodePath.join(hostAVendorDir, "scripts/base.sh"),
          "#!/usr/bin/env bash\necho base-v1\n",
          { encoding: "utf8", mode: 0o755 },
        );
        await fsp.writeFile(
          nodePath.join(hostAVendorDir, "scripts/remove-on-b.sh"),
          "#!/usr/bin/env bash\necho remove-v1\n",
          { encoding: "utf8", mode: 0o755 },
        );

        const cfgA = JSON.parse(await fsp.readFile(configPath, "utf8"));
        cfgA.local_upstreams = [{ dir: hostAVendorDir, to: "cross-host-tool" }];
        await fsp.writeFile(configPath, JSON.stringify(cfgA, null, 2), "utf8");

        const created = await runWithFake(
          createNewSkillCommand({
            dir: hostAVendorDir,
            visibility: "always",
            adopt: false,
          }),
        );
        expect(fakeNotion.skills.get(created.skillId)?.sourcePath).toBe(LOCAL_UPSTREAM_SOURCE_PATH);
        expect(Boolean(fakeNotion.skills.get(created.skillId)?.previewHash)).toBe(true);

        // Verify statusCommand & doctorCommand remain 100% healthy with local-upstream sentinel
        const stA = await runWithFake(statusCommand({}));
        expect(stA.counts.native).toBeGreaterThanOrEqual(1);
        expect(stA.drafts.items.some((d) => d.name === "cross-host-tool")).toBe(false);
        const docA = await runWithFake(doctorCommand({}));
        expect(docA.checks.find((c) => c.name === "local_upstreams")?.status).toBe("pass");

        // 2) Host B (separate isolated XDG home WITHOUT local_upstreams) edits all 5 dimensions and pushes!
        const hostBHome = nodePath.join(tmpRoot, "host-b-home");
        const hostBConfigPath = nodePath.join(hostBHome, "config.json");
        const hostBExport = nodePath.join(tmpRoot, "host-b-export");
        await fsp.mkdir(hostBHome, { recursive: true });
        await fsp.mkdir(hostBExport, { recursive: true });
        const hostBLayer = makeCoreFakeLayer({
          homeDir: hostBHome,
          configPath: hostBConfigPath,
          fakeNotion,
          fakeUpstream,
        });
        const runOnHostB = <A, E>(eff: Effect.Effect<A, E, any>) =>
          Effect.runPromise(eff.pipe(Effect.provide(hostBLayer)));

        await runOnHostB(
          initLibraryCommand({
            rootPageId: TEST_LIBRARY_ID,
            exportDirs: [hostBExport],
          }),
        );

        const workB = await runOnHostB(editOrPullSkillCommand({ name: "cross-host-tool" }));
        await fsp.writeFile(
          nodePath.join(workB.workdir, "SKILL.md"),
          '---\nname: "cross-host-tool"\ndescription: "Host B customized desc"\n---\n\n# Cross Host Tool Customized On Host B\n',
          "utf8",
        );
        await fsp.writeFile(
          nodePath.join(workB.workdir, "scripts/base.sh"),
          "#!/usr/bin/env bash\necho base-host-b-custom\n",
          { encoding: "utf8", mode: 0o755 },
        );
        await fsp.writeFile(
          nodePath.join(workB.workdir, "scripts/added-on-b.sh"),
          "#!/usr/bin/env bash\necho added-on-b\n",
          { encoding: "utf8", mode: 0o755 },
        );
        await moveToSystemTrash(nodePath.join(workB.workdir, "scripts/remove-on-b.sh"));

        const diffB = await runOnHostB(diffWorkdirCommand({ workdir: workB.workdir }));
        expect(diffB.items.find((i) => i.path === "scripts/remove-on-b.sh")?.plannedAction).toBe(
          "upsert_file_delete_overlay",
        );

        const pushB = await runOnHostB(pushWorkdirCommand({ workdir: workB.workdir }));
        expect(pushB.customMainActive).toBe(true);
        expect(fakeNotion.skills.get(created.skillId)?.customMain).toBe(true);
        expect(fakeNotion.skills.get(created.skillId)?.customDescription).toBe(true);

        // Running reset-overlay on Host B (without bound local_upstreams) fails closed with ConfigError
        await expect(
          runOnHostB(resetOverlayCommand({ name: "cross-host-tool" })),
        ).rejects.toMatchObject({
          _tag: "ConfigError",
        });

        // 3) Back on Host A: run upstream apply BOTH with unchanged directory AND after upstream v2 upgrade!
        await runWithFake(upstreamCheckOrApplyCommand({ apply: true }));
        await fsp.writeFile(
          nodePath.join(hostAVendorDir, "SKILL.md"),
          '---\nname: "cross-host-tool"\ndescription: "Upstream v2 desc"\n---\n\n# Cross Host Tool v2\n',
          "utf8",
        );
        await fsp.writeFile(
          nodePath.join(hostAVendorDir, "scripts/base.sh"),
          "#!/usr/bin/env bash\necho base-v2\n",
          { encoding: "utf8", mode: 0o755 },
        );
        await fsp.writeFile(
          nodePath.join(hostAVendorDir, "scripts/new-from-a.sh"),
          "#!/usr/bin/env bash\necho new-from-a\n",
          { encoding: "utf8", mode: 0o755 },
        );
        const applyV2OnA = await runWithFake(upstreamCheckOrApplyCommand({ apply: true }));
        expect(applyV2OnA.applied).toBe(1);
        expect(applyV2OnA.driftWarningsCount).toBeGreaterThanOrEqual(1);

        const expA = nodePath.join(exportDir, "cross-host-tool");
        const matMainA = await fsp.readFile(nodePath.join(expA, "SKILL.md"), "utf8");
        expect(matMainA).toContain('description: "Host B customized desc"');
        expect(matMainA).toContain("# Cross Host Tool Customized On Host B");
        expect(await fsp.readFile(nodePath.join(expA, "scripts/base.sh"), "utf8")).toBe(
          "#!/usr/bin/env bash\necho base-host-b-custom\n",
        );
        expect(await fsp.readFile(nodePath.join(expA, "scripts/added-on-b.sh"), "utf8")).toBe(
          "#!/usr/bin/env bash\necho added-on-b\n",
        );
        expect(await fsp.readFile(nodePath.join(expA, "scripts/new-from-a.sh"), "utf8")).toBe(
          "#!/usr/bin/env bash\necho new-from-a\n",
        );
        expect(
          await fsp
            .stat(nodePath.join(expA, "scripts/remove-on-b.sh"))
            .then(() => true)
            .catch(() => false),
        ).toBe(false);

        // 4) [RB-P1-2] Offline ENOENT when `to` is omitted in config.local_upstreams
        const transientDir = nodePath.join(tmpRoot, "offline-mount-tool");
        const transientParkedDir = nodePath.join(tmpRoot, "offline-mount-tool.unmounted");
        await fsp.mkdir(nodePath.join(transientDir, "scripts"), { recursive: true });
        await fsp.writeFile(
          nodePath.join(transientDir, "SKILL.md"),
          '---\nname: "offline-mount-tool"\ndescription: "Mount v1"\n---\n\n# Mount Tool v1\n',
          "utf8",
        );
        await fsp.writeFile(
          nodePath.join(transientDir, "scripts/mount.sh"),
          "#!/usr/bin/env bash\necho mount-v1\n",
          { encoding: "utf8", mode: 0o755 },
        );
        const cfgOmitTo = JSON.parse(await fsp.readFile(configPath, "utf8"));
        cfgOmitTo.local_upstreams = [{ dir: transientDir }];
        await fsp.writeFile(configPath, JSON.stringify(cfgOmitTo, null, 2), "utf8");

        const mountCreated = await runWithFake(
          createNewSkillCommand({ dir: transientDir, visibility: "always", adopt: false }),
        );
        // Simulate offline mount (ENOENT)
        await fsp.rename(transientDir, transientParkedDir);
        const offlineWork = await runWithFake(
          editOrPullSkillCommand({ name: "offline-mount-tool" }),
        );
        await fsp.writeFile(
          nodePath.join(offlineWork.workdir, "SKILL.md"),
          '---\nname: "offline-mount-tool"\ndescription: "Offline edited desc"\n---\n\n# Offline Edited Body\n',
          "utf8",
        );
        await moveToSystemTrash(nodePath.join(offlineWork.workdir, "scripts/mount.sh"));
        await runWithFake(pushWorkdirCommand({ workdir: offlineWork.workdir }));
        expect(fakeNotion.skills.get(mountCreated.skillId)?.customMain).toBe(true);
        expect(fakeNotion.skills.get(mountCreated.skillId)?.customDescription).toBe(true);

        // Remount and run upstream apply -> offline edits & deletion tombstone survive!
        await fsp.rename(transientParkedDir, transientDir);
        await runWithFake(upstreamCheckOrApplyCommand({ apply: true }));
        const expMount = nodePath.join(exportDir, "offline-mount-tool");
        expect(await fsp.readFile(nodePath.join(expMount, "SKILL.md"), "utf8")).toContain(
          "# Offline Edited Body",
        );
        expect(
          await fsp
            .stat(nodePath.join(expMount, "scripts/mount.sh"))
            .then(() => true)
            .catch(() => false),
        ).toBe(false);

        // 5) [P0-1] Source-host baseline drift guardrail (direct Notion Web UI edit while customMain=false)
        await runWithFake(resetOverlayCommand({ name: "offline-mount-tool" }));
        expect(fakeNotion.skills.get(mountCreated.skillId)?.customMain).toBe(false);
        fakeNotion.skillBodies.set(mountCreated.skillId, {
          rawMarkdown: "# Direct Web UI Unmarked Edit\n",
          upstreamPageId: null,
          lastEditedTime: new Date().toISOString(),
        });
        const curMountSk = fakeNotion.skills.get(mountCreated.skillId)!;
        fakeNotion.skills.set(mountCreated.skillId, {
          ...curMountSk,
          revision: "web-direct-rev",
          lastEditedTime: new Date().toISOString(),
        });
        await runWithFake(syncCommand({ full: true }));

        const driftCheck = await runWithFake(
          upstreamCheckOrApplyCommand({ apply: false, strictDrift: true }),
        );
        expect(driftCheck.driftWarningsCount).toBe(1);
        expect(driftCheck.recommendedExitCode).toBe(3);

        const driftApply = await runWithFake(
          upstreamCheckOrApplyCommand({ apply: true, strictDrift: true }),
        );
        expect(driftApply.driftWarningsCount).toBe(1);
        expect(driftApply.recommendedExitCode).toBe(3);
        expect(fakeNotion.skillBodies.get(mountCreated.skillId)?.rawMarkdown).toContain(
          "# Direct Web UI Unmarked Edit",
        );

        // 6) Legacy un-stamped page (sourcePath="", previewHash="") with pre-existing cache entry
        // ALSO refuses silent clobber when remote Revision advanced unexpectedly!
        const legacyDir = nodePath.join(tmpRoot, "legacy-unstamped-tool");
        await fsp.mkdir(legacyDir, { recursive: true });
        await fsp.writeFile(
          nodePath.join(legacyDir, "SKILL.md"),
          '---\nname: "legacy-unstamped-tool"\ndescription: "Legacy v1"\n---\n\n# Legacy v1\n',
          "utf8",
        );
        const legacyCreated = await runWithFake(
          createNewSkillCommand({ dir: legacyDir, visibility: "always", adopt: false }),
        );
        const cfgLegacy = JSON.parse(await fsp.readFile(configPath, "utf8"));
        cfgLegacy.local_upstreams = [{ dir: legacyDir, to: "legacy-unstamped-tool" }];
        await fsp.writeFile(configPath, JSON.stringify(cfgLegacy, null, 2), "utf8");
        // First upstream apply backfills sentinel when content already matches
        await runWithFake(upstreamCheckOrApplyCommand({ apply: true }));
        expect(fakeNotion.skills.get(legacyCreated.skillId)?.sourcePath).toBe(
          LOCAL_UPSTREAM_SOURCE_PATH,
        );
        // Strip sentinel & previewHash to simulate pre-upgrade historical row while cache holds prior revision,
        // then simulate remote edit advancing revision + body!
        const curLegacy = fakeNotion.skills.get(legacyCreated.skillId)!;
        fakeNotion.skills.set(legacyCreated.skillId, {
          ...curLegacy,
          sourcePath: "",
          previewHash: "",
          revision: "remote-advanced-rev",
          lastEditedTime: new Date().toISOString(),
        });
        fakeNotion.skillBodies.set(legacyCreated.skillId, {
          rawMarkdown: "# Historical Unstamped Remote Edit\n",
          upstreamPageId: null,
          lastEditedTime: new Date().toISOString(),
        });
        await runWithFake(syncCommand({ full: true }));
        const legacyGuardRep = await runWithFake(
          upstreamCheckOrApplyCommand({ apply: true, strictDrift: true }),
        );
        expect(legacyGuardRep.driftWarningsCount).toBe(1);
        expect(legacyGuardRep.recommendedExitCode).toBe(3);
        expect(fakeNotion.skillBodies.get(legacyCreated.skillId)?.rawMarkdown).toContain(
          "# Historical Unstamped Remote Edit",
        );
      });
    },
  );

  test.concurrent(
    "39e. [RA-P1-1..4, RB-P1-1 & P2] lock-free check, self-contained External URL absorption, 3-way file base migration, push --overwrite parity, reset-overlay missing SKILL.md guard & workdir/duplicate guards",
    async () => {
      await withCoreSandbox(async (__sb) => {
        const { tmpRoot, homeDir, configPath, exportDir, fakeNotion, runWithFake } = __sb;
        await runWithFake(
          initLibraryCommand({
            rootPageId: TEST_LIBRARY_ID,
            exportDirs: [exportDir],
          }),
        );

        const vendorDir = nodePath.join(tmpRoot, "edge-vendor-tool");
        await fsp.mkdir(nodePath.join(vendorDir, "scripts"), { recursive: true });
        await fsp.writeFile(
          nodePath.join(vendorDir, "SKILL.md"),
          '---\nname: "edge-vendor-tool"\ndescription: "Edge v1"\n---\n\n# Edge Vendor v1\n',
          "utf8",
        );
        await fsp.writeFile(
          nodePath.join(vendorDir, "scripts/mod-then-del-up.sh"),
          "#!/usr/bin/env bash\necho v1\n",
          { encoding: "utf8", mode: 0o755 },
        );
        await fsp.writeFile(
          nodePath.join(vendorDir, "scripts/ext-absorb.sh"),
          "#!/usr/bin/env bash\necho ext-v1\n",
          { encoding: "utf8", mode: 0o755 },
        );

        const cfg = JSON.parse(await fsp.readFile(configPath, "utf8"));
        cfg.local_upstreams = [{ dir: vendorDir, to: "edge-vendor-tool" }];
        await fsp.writeFile(configPath, JSON.stringify(cfg, null, 2), "utf8");

        const created = await runWithFake(
          createNewSkillCommand({ dir: vendorDir, visibility: "always", adopt: false }),
        );

        // 1) [RA-P1-1] `upstream check` & `upstream apply --dry-run` write ZERO local-upstreams-state.json
        const cacheFilePath = nodePath.join(homeDir, "local-upstreams-state.json");
        await runWithFake(upstreamCheckOrApplyCommand({ apply: false }));
        await runWithFake(upstreamCheckOrApplyCommand({ apply: true, dryRun: true }));
        expect(
          await fsp
            .stat(cacheFilePath)
            .then(() => true)
            .catch(() => false),
        ).toBe(false);

        // Customize SKILL.md, modify `mod-then-del-up.sh`, and add user-only `collide-later.sh`
        const work1 = await runWithFake(editOrPullSkillCommand({ name: "edge-vendor-tool" }));
        await fsp.writeFile(
          nodePath.join(work1.workdir, "SKILL.md"),
          '---\nname: "edge-vendor-tool"\ndescription: "Edge v1"\n---\n\n# Custom Main Active\n',
          "utf8",
        );
        await fsp.writeFile(
          nodePath.join(work1.workdir, "scripts/mod-then-del-up.sh"),
          "#!/usr/bin/env bash\necho user-mod\n",
          { encoding: "utf8", mode: 0o755 },
        );
        await fsp.writeFile(
          nodePath.join(work1.workdir, "scripts/collide-later.sh"),
          "#!/usr/bin/env bash\necho user-added\n",
          { encoding: "utf8", mode: 0o755 },
        );
        await runWithFake(pushWorkdirCommand({ workdir: work1.workdir }));

        // Seed an External URL overlay row with empty body blocks for `scripts/ext-absorb.sh` ([RA-P1-3])
        const absorbedContent = "#!/usr/bin/env bash\necho absorbed-from-ext-url\n";
        const absorbedSha = sha256Hex(new TextEncoder().encode(absorbedContent));
        const extFileRow = [...fakeNotion.files.values()].find(
          (f) => f.skillId === created.skillId && f.path === "scripts/ext-absorb.sh",
        )!;
        fakeNotion.files.set(extFileRow.id, {
          ...extFileRow,
          externalUrl: "https://example.invalid/ext-absorb.sh",
          sha256: absorbedSha,
          baseSha256: sha256Hex(new TextEncoder().encode("#!/usr/bin/env bash\necho ext-v1\n")),
          executable: true,
          lastEditedTime: new Date().toISOString(),
        });
        fakeNotion.fileBodies.delete(extFileRow.id);

        // Also seed an older duplicate FileRecord for deterministic normalizeOverlayFiles tie-breaking (P2)
        const dupOldId = "00000000-0000-4000-8000-000000000099";
        fakeNotion.files.set(dupOldId, {
          ...extFileRow,
          id: dupOldId,
          externalUrl: "",
          sha256: sha256Hex(new TextEncoder().encode("stale-dup")),
          lastEditedTime: "2020-01-01T00:00:00.000Z",
        });
        expect(
          normalizeOverlayFiles([
            fakeNotion.files.get(extFileRow.id)!,
            fakeNotion.files.get(dupOldId)!,
          ]).map((f) => f.id),
        ).toEqual([dupOldId, extFileRow.id]);

        // 2) Upstream changes:
        // - `ext-absorb.sh` absorbs exact `absorbedContent` ([RA-P1-3])
        // - `mod-then-del-up.sh` is deleted upstream ([RA-P1-4] base -> ZERO_BASE_SHA256)
        // - `collide-later.sh` is added upstream with different bytes ([RA-P1-4] ZERO_BASE_SHA256 -> newUpSha)
        await moveToSystemTrash(nodePath.join(vendorDir, "scripts/mod-then-del-up.sh"));
        await fsp.writeFile(nodePath.join(vendorDir, "scripts/ext-absorb.sh"), absorbedContent, {
          encoding: "utf8",
          mode: 0o755,
        });
        const upCollideContent = "#!/usr/bin/env bash\necho upstream-colliding-version\n";
        const upCollideSha = sha256Hex(new TextEncoder().encode(upCollideContent));
        await fsp.writeFile(
          nodePath.join(vendorDir, "scripts/collide-later.sh"),
          upCollideContent,
          {
            encoding: "utf8",
            mode: 0o755,
          },
        );

        // [RA-P1-1] check, dry-run, and apply ALL surface the 2 drift warnings & strictDrift exit code 3!
        const checkDrift = await runWithFake(
          upstreamCheckOrApplyCommand({ apply: false, strictDrift: true }),
        );
        expect(checkDrift.driftWarningsCount).toBe(2);
        expect(checkDrift.recommendedExitCode).toBe(3);

        const dryDrift = await runWithFake(
          upstreamCheckOrApplyCommand({ apply: true, dryRun: true, strictDrift: true }),
        );
        expect(dryDrift.driftWarningsCount).toBe(2);
        expect(dryDrift.recommendedExitCode).toBe(3);

        const applyDrift = await runWithFake(
          upstreamCheckOrApplyCommand({ apply: true, strictDrift: true }),
        );
        expect(applyDrift.driftWarningsCount).toBe(2);
        expect(applyDrift.recommendedExitCode).toBe(3);

        // Verify stale duplicate was archived, External URL absorbed into self-contained body ([RA-P1-3]),
        // and 3-way baseSha256 migrations landed ([RA-P1-4])!
        expect(fakeNotion.files.has(dupOldId)).toBe(false);
        const absorbedRow = fakeNotion.files.get(extFileRow.id)!;
        expect(absorbedRow.externalUrl).toBe("");
        expect(absorbedRow.baseSha256).toBeUndefined();
        expect(Boolean(fakeNotion.fileBodies.get(extFileRow.id))).toBe(true);
        expect(
          await fsp.readFile(
            nodePath.join(exportDir, "edge-vendor-tool/scripts/ext-absorb.sh"),
            "utf8",
          ),
        ).toBe(absorbedContent);

        const migratedDelUpRow = [...fakeNotion.files.values()].find(
          (f) => f.skillId === created.skillId && f.path === "scripts/mod-then-del-up.sh",
        )!;
        expect(migratedDelUpRow.baseSha256).toBe(ZERO_BASE_SHA256);

        const migratedCollideRow = [...fakeNotion.files.values()].find(
          (f) => f.skillId === created.skillId && f.path === "scripts/collide-later.sh",
        )!;
        expect(migratedCollideRow.baseSha256).toBe(upCollideSha);

        // Now if user deletes BOTH `mod-then-del-up.sh` and `collide-later.sh`:
        // `mod-then-del-up.sh` archives cleanly (no orphan tombstone), while `collide-later.sh` writes a delete tombstone!
        const work2 = await runWithFake(editOrPullSkillCommand({ name: "edge-vendor-tool" }));
        await moveToSystemTrash(nodePath.join(work2.workdir, "scripts/mod-then-del-up.sh"));
        await moveToSystemTrash(nodePath.join(work2.workdir, "scripts/collide-later.sh"));
        const diff2 = await runWithFake(diffWorkdirCommand({ workdir: work2.workdir }));
        expect(
          diff2.items.find((i) => i.path === "scripts/mod-then-del-up.sh")?.plannedAction,
        ).toBe("archive_native_file");
        expect(diff2.items.find((i) => i.path === "scripts/collide-later.sh")?.plannedAction).toBe(
          "upsert_file_delete_overlay",
        );
        await runWithFake(pushWorkdirCommand({ workdir: work2.workdir }));

        // 3) [RA-P1-4] Manual pushOverwriteDirectoryCommand on local_upstreams skill preserves overlay invariants across upstream apply
        const manualDir = nodePath.join(tmpRoot, "manual-ow-edge");
        await fsp.mkdir(nodePath.join(manualDir, "scripts"), { recursive: true });
        await fsp.writeFile(
          nodePath.join(manualDir, "SKILL.md"),
          '---\nname: "edge-vendor-tool"\ndescription: "Manual OW Desc"\n---\n\n# Manual OW Body\n',
          "utf8",
        );
        await fsp.writeFile(
          nodePath.join(manualDir, "scripts/manual-only.sh"),
          "#!/usr/bin/env bash\necho manual-only\n",
          { encoding: "utf8", mode: 0o755 },
        );
        await runWithFake(
          pushOverwriteDirectoryCommand({
            dir: manualDir,
            toSkillName: "edge-vendor-tool",
            forceDescription: true,
          }),
        );
        await runWithFake(upstreamCheckOrApplyCommand({ apply: true }));
        const expEdge = nodePath.join(exportDir, "edge-vendor-tool");
        expect(await fsp.readFile(nodePath.join(expEdge, "SKILL.md"), "utf8")).toContain(
          "# Manual OW Body",
        );
        expect(await fsp.readFile(nodePath.join(expEdge, "scripts/manual-only.sh"), "utf8")).toBe(
          "#!/usr/bin/env bash\necho manual-only\n",
        );
        expect(
          await fsp
            .stat(nodePath.join(expEdge, "scripts/ext-absorb.sh"))
            .then(() => true)
            .catch(() => false),
        ).toBe(false);

        // 4) [RB-P1-1] resetOverlayCommand refuses empty / missing-SKILL.md mountpoint BEFORE wiping remote files
        await moveToSystemTrash(nodePath.join(vendorDir, "SKILL.md"));
        await expect(
          runWithFake(resetOverlayCommand({ name: "edge-vendor-tool" })),
        ).rejects.toMatchObject({
          _tag: "StoreError",
        });
        expect(fakeNotion.skillBodies.get(created.skillId)?.rawMarkdown).toContain(
          "# Manual OW Body",
        );
        await fsp.writeFile(
          nodePath.join(vendorDir, "SKILL.md"),
          '---\nname: "edge-vendor-tool"\ndescription: "Edge v1"\n---\n\n# Edge Vendor v1\n',
          "utf8",
        );

        // [RB-P1-1] Pre-encoding quota check fails closed BEFORE archiving alphabetically-earlier `scripts/manual-only.sh`
        const oversizedBin = nodePath.join(vendorDir, "scripts/zzz-oversized.bin");
        await fsp.writeFile(oversizedBin, new Uint8Array(210_000));
        await expect(
          runWithFake(resetOverlayCommand({ name: "edge-vendor-tool" })),
        ).rejects.toMatchObject({
          _tag: "StoreError",
        });
        expect(
          [...fakeNotion.files.values()].some(
            (f) => f.skillId === created.skillId && f.path === "scripts/manual-only.sh",
          ),
        ).toBe(true);
        await moveToSystemTrash(oversizedBin);

        // 5) [P2] Guard against pointing local_upstreams at an active edit workdir + raw 32-hex libraryId normalization
        const openEdit = await runWithFake(editOrPullSkillCommand({ name: "edge-vendor-tool" }));
        const catNow = JSON.parse(
          await fsp.readFile(nodePath.join(homeDir, "catalog.json"), "utf8"),
        );
        const rawHexLibId = TEST_LIBRARY_ID.replace(/-/g, "");
        const p2Items = await runWithFake(
          reconcileLocalUpstreamsCommand({
            libraryId: rawHexLibId,
            libState: catNow.libraries[TEST_LIBRARY_ID],
            candidates: [
              { dir: openEdit.workdir, to: "edge-vendor-tool" },
              { dir: vendorDir, to: "edge-vendor-tool" },
            ],
            apply: true,
            initialProcessedUpdates: 0,
          }),
        );
        expect(p2Items[0]?.status).toBe("failed");
        expect(p2Items[0]?.error).toContain("active 'ntn-skills edit' workspace");
        expect(["up_to_date", "applied"]).toContain(p2Items[1]?.status ?? "");

        // 6) [P3] push --overwrite auto-resetting customMain -> false refreshes previewHash even when updatedMain=false
        await runWithFake(resetOverlayCommand({ name: "edge-vendor-tool" }));
        const curEdge = fakeNotion.skills.get(created.skillId)!;
        fakeNotion.skills.set(created.skillId, {
          ...curEdge,
          description: "Edge v1",
          customMain: true,
          customDescription: false,
          previewHash: "",
          lastEditedTime: new Date().toISOString(),
        });
        await runWithFake(syncCommand({ full: true }));
        const p3Rep = await runWithFake(
          pushOverwriteDirectoryCommand({
            dir: vendorDir,
            toSkillName: "edge-vendor-tool",
          }),
        );
        expect(p3Rep.noChanges).toBe(false);
        expect(p3Rep.updatedMain).toBe(false);
        expect(fakeNotion.skills.get(created.skillId)?.customMain).toBe(false);
        expect(Boolean(fakeNotion.skills.get(created.skillId)?.previewHash)).toBe(true);
      });
    },
  );

  test.concurrent(
    "39f. [R2 P0-1..4] Git Source local_upstreams zero phantom Files, detach --rm-from-repo local-upstream guard & lagged batch detach/migrate, stale baseEntry.pageId anti-hijack, and ntn CLI 404 object_not_found parsing",
    async () => {
      await withCoreSandbox(async (__sb) => {
        const { tmpRoot, homeDir, configPath, exportDir, fakeNotion, fakeUpstream, runWithFake } =
          __sb;
        await runWithFake(
          initLibraryCommand({
            rootPageId: TEST_LIBRARY_ID,
            exportDirs: [exportDir],
          }),
        );

        // ------------------------------------------------------------------
        // 1) [P0-1] Git Source-backed skills in config.local_upstreams:
        //    - readonly sub-skill lock emits 0 warnings and 0 phantom Files overrides
        //    - stale non-readonly entry after migration to Git Source skips overwrite, emits warning, and preserves sourcePath
        // ------------------------------------------------------------------
        const enc = (s: string) => new TextEncoder().encode(s);
        const gitRepoUrl = "https://github.com/example/r2-git-source.git";
        const gitSha1 = "aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111";
        fakeUpstream.setRepo(gitRepoUrl, "main", gitSha1, [
          {
            path: "skills/locked-git-sub/SKILL.md",
            bytes: enc(
              '---\nname: "locked-git-sub"\ndescription: "Git sub v1"\n---\n# Locked Git Sub\n',
            ),
            executable: false,
          },
          {
            path: "skills/locked-git-sub/scripts/from-git.sh",
            bytes: enc("#!/usr/bin/env bash\necho from-git\n"),
            executable: true,
          },
          {
            path: "skills/graduated-tool/SKILL.md",
            bytes: enc(
              '---\nname: "graduated-tool"\ndescription: "Graduated v1"\n---\n# Graduated Tool\n',
            ),
            executable: false,
          },
          {
            path: "skills/graduated-tool/scripts/grad-base.sh",
            bytes: enc("#!/usr/bin/env bash\necho grad-base\n"),
            executable: true,
          },
        ]);
        await runWithFake(
          addSourceCommand({
            repoUrl: gitRepoUrl,
            name: "r2-git-source",
            ref: "main",
            visibility: "always",
          }),
        );

        const localLockedCloneDir = nodePath.join(tmpRoot, "local-locked-git-sub");
        const localStaleGradDir = nodePath.join(tmpRoot, "local-stale-graduated");
        await fsp.mkdir(nodePath.join(localLockedCloneDir, "scripts"), { recursive: true });
        await fsp.mkdir(nodePath.join(localStaleGradDir, "scripts"), { recursive: true });
        await fsp.writeFile(
          nodePath.join(localLockedCloneDir, "SKILL.md"),
          '---\nname: "locked-git-sub"\ndescription: "Local clone copy"\n---\n# Local Clone Copy\n',
          "utf8",
        );
        await fsp.writeFile(
          nodePath.join(localLockedCloneDir, "scripts/from-git.sh"),
          "#!/usr/bin/env bash\necho local-clone-script\n",
          { encoding: "utf8", mode: 0o755 },
        );
        await fsp.writeFile(
          nodePath.join(localStaleGradDir, "SKILL.md"),
          '---\nname: "graduated-tool"\ndescription: "Graduated v1"\n---\n# Graduated Tool\n',
          "utf8",
        );
        await fsp.writeFile(
          nodePath.join(localStaleGradDir, "scripts/grad-base.sh"),
          "#!/usr/bin/env bash\necho grad-base\n",
          { encoding: "utf8", mode: 0o755 },
        );

        const cfgRoOnly = JSON.parse(await fsp.readFile(configPath, "utf8"));
        cfgRoOnly.local_upstreams = [
          { dir: localLockedCloneDir, to: "r2-git-source/locked-git-sub", readonly: true },
        ];
        await fsp.writeFile(configPath, JSON.stringify(cfgRoOnly, null, 2), "utf8");

        const roApply = await runWithFake(
          upstreamCheckOrApplyCommand({ apply: true, strictDrift: true }),
        );
        expect(roApply.recommendedExitCode).toBe(0);
        expect(roApply.driftWarningsCount).toBe(0);

        const cfgWithStale = JSON.parse(await fsp.readFile(configPath, "utf8"));
        cfgWithStale.local_upstreams = [
          { dir: localLockedCloneDir, to: "r2-git-source/locked-git-sub", readonly: true },
          { dir: localStaleGradDir, to: "graduated-tool" },
        ];
        await fsp.writeFile(configPath, JSON.stringify(cfgWithStale, null, 2), "utf8");

        const staleApply = await runWithFake(upstreamCheckOrApplyCommand({ apply: true }));
        expect(staleApply.upToDate).toBeGreaterThanOrEqual(2);

        const lockedGitRec = [...fakeNotion.skills.values()].find(
          (s) => s.name === "locked-git-sub",
        )!;
        const gradGitRec = [...fakeNotion.skills.values()].find(
          (s) => s.name === "graduated-tool",
        )!;
        expect(lockedGitRec.sourcePath).toBe("skills/locked-git-sub");
        expect(gradGitRec.sourcePath).toBe("skills/graduated-tool");
        expect(
          [...fakeNotion.files.values()].filter(
            (f) => f.skillId === lockedGitRec.id || f.skillId === gradGitRec.id,
          ),
        ).toEqual([]);

        // Even if localStaleGradDir modifies ONLY SKILL.md while keeping `scripts/grad-base.sh` identical to Git,
        // `scripts/grad-base.sh` is NEVER poured into Notion Files table as a phantom override and sourcePath stays untouched!
        await fsp.writeFile(
          nodePath.join(localStaleGradDir, "SKILL.md"),
          '---\nname: "graduated-tool"\ndescription: "Graduated v1"\n---\n# Local Modified Body Only\n',
          "utf8",
        );
        const partialGitLuApply = await runWithFake(
          upstreamCheckOrApplyCommand({ apply: true, sourceQuery: "local:graduated-tool" }),
        );
        expect(partialGitLuApply.applied).toBe(1);
        expect(fakeNotion.skills.get(gradGitRec.id)?.sourcePath).toBe("skills/graduated-tool");
        expect(fakeNotion.skills.get(gradGitRec.id)?.customMain).toBe(true);
        expect([...fakeNotion.files.values()].filter((f) => f.skillId === gradGitRec.id)).toEqual(
          [],
        );

        // Reset local_upstreams for subsequent steps
        cfgWithStale.local_upstreams = [];
        await fsp.writeFile(configPath, JSON.stringify(cfgWithStale, null, 2), "utf8");

        // ------------------------------------------------------------------
        // 2) [P0-2] detachSkillsBatchCommand --rm-from-repo NEVER deletes `<repo>/local-upstream`
        // ------------------------------------------------------------------
        const realGitRepo = nodePath.join(tmpRoot, "guard-git-repo");
        await fsp.mkdir(nodePath.join(realGitRepo, "local-upstream"), { recursive: true });
        const preciousFile = nodePath.join(realGitRepo, "local-upstream", "precious.txt");
        await fsp.writeFile(preciousFile, "DO-NOT-DELETE\n", "utf8");
        const runGit = (gitArgs: string[]) => {
          const r = spawnSync("git", gitArgs, { cwd: realGitRepo, encoding: "utf8" });
          if (r.status !== 0) throw new Error(`git ${gitArgs.join(" ")} failed: ${r.stderr}`);
        };
        runGit(["init", "-b", "main"]);
        runGit(["config", "user.email", "ci@example.invalid"]);
        runGit(["config", "user.name", "CI Fixture"]);
        runGit(["remote", "add", "origin", "https://github.com/example/unrelated-repo.git"]);
        runGit(["add", "."]);
        runGit(["commit", "-m", "seed local-upstream folder"]);

        const sentinelVendorDir = nodePath.join(tmpRoot, "sentinel-vendor-dir");
        await fsp.mkdir(nodePath.join(sentinelVendorDir, "scripts"), { recursive: true });
        await fsp.writeFile(
          nodePath.join(sentinelVendorDir, "SKILL.md"),
          '---\nname: "sentinel-detach-tool"\ndescription: "Sentinel v1"\n---\n# Sentinel v1\n',
          "utf8",
        );
        await fsp.writeFile(
          nodePath.join(sentinelVendorDir, "scripts/s.sh"),
          "#!/usr/bin/env bash\necho s1\n",
          { encoding: "utf8", mode: 0o755 },
        );
        const cfgSentinel = JSON.parse(await fsp.readFile(configPath, "utf8"));
        cfgSentinel.local_upstreams = [{ dir: sentinelVendorDir, to: "sentinel-detach-tool" }];
        await fsp.writeFile(configPath, JSON.stringify(cfgSentinel, null, 2), "utf8");
        const sentinelCreated = await runWithFake(
          createNewSkillCommand({ dir: sentinelVendorDir, visibility: "always", adopt: false }),
        );
        expect(fakeNotion.skills.get(sentinelCreated.skillId)?.sourcePath).toBe(
          LOCAL_UPSTREAM_SOURCE_PATH,
        );

        const detachBatchRep = await runWithFake(
          detachSkillsBatchCommand({
            names: ["sentinel-detach-tool"],
            rmFromRepoDir: realGitRepo,
          }),
        );
        expect(detachBatchRep.detached[0]?.removedRepoDir).toBeNull();
        expect(await fsp.readFile(preciousFile, "utf8")).toBe("DO-NOT-DELETE\n");
        expect(fakeNotion.skills.get(sentinelCreated.skillId)?.sourcePath).toBe("");

        // Cross-repo --rm-from-repo mismatch on actual Git Source skill ALSO fails closed with ConfigError!
        await expect(
          runWithFake(
            detachSkillsBatchCommand({
              names: ["graduated-tool"],
              rmFromRepoDir: realGitRepo,
            }),
          ),
        ).rejects.toMatchObject({ _tag: "ConfigError" });

        // ------------------------------------------------------------------
        // 3) [P0-3] pushSingleWorkdirInternal NEVER hijacks rebound baseEntry.pageId or crashes on 404 pageId
        // ------------------------------------------------------------------
        const dirSkillA = nodePath.join(tmpRoot, "hijack-skill-a");
        const dirSkillB = nodePath.join(tmpRoot, "hijack-skill-b");
        await fsp.mkdir(nodePath.join(dirSkillA, "scripts"), { recursive: true });
        await fsp.mkdir(nodePath.join(dirSkillB, "scripts"), { recursive: true });
        await fsp.writeFile(
          nodePath.join(dirSkillA, "SKILL.md"),
          '---\nname: "hijack-skill-a"\ndescription: "A"\n---\n# Skill A\n',
          "utf8",
        );
        await fsp.writeFile(
          nodePath.join(dirSkillA, "scripts/shared.sh"),
          "#!/usr/bin/env bash\necho from-a-v1\n",
          { encoding: "utf8", mode: 0o755 },
        );
        await fsp.writeFile(
          nodePath.join(dirSkillA, "scripts/vanish.sh"),
          "#!/usr/bin/env bash\necho vanish-v1\n",
          { encoding: "utf8", mode: 0o755 },
        );
        await fsp.writeFile(
          nodePath.join(dirSkillB, "SKILL.md"),
          '---\nname: "hijack-skill-b"\ndescription: "B"\n---\n# Skill B\n',
          "utf8",
        );
        const skA = await runWithFake(
          createNewSkillCommand({ dir: dirSkillA, visibility: "always", adopt: false }),
        );
        const skB = await runWithFake(
          createNewSkillCommand({ dir: dirSkillB, visibility: "always", adopt: false }),
        );

        const workA = await runWithFake(editOrPullSkillCommand({ name: "hijack-skill-a" }));
        const reboundPageId = workA.meta.baseFiles["scripts/shared.sh"]!.pageId!;
        const vanishedPageId = workA.meta.baseFiles["scripts/vanish.sh"]!.pageId!;

        // Rebind `reboundPageId` in Notion to `skB`, and permanently purge `vanishedPageId` (404)!
        const origReboundRow = fakeNotion.files.get(reboundPageId)!;
        fakeNotion.files.set(reboundPageId, {
          ...origReboundRow,
          skillId: skB.skillId,
          sha256: sha256Hex(enc("#!/usr/bin/env bash\necho owned-by-b\n")),
          lastEditedTime: new Date().toISOString(),
        });
        fakeNotion.fileBodies.set(reboundPageId, "#!/usr/bin/env bash\necho owned-by-b\n");
        fakeNotion.files.delete(vanishedPageId);
        fakeNotion.fileBodies.delete(vanishedPageId);

        await fsp.writeFile(
          nodePath.join(workA.workdir, "scripts/shared.sh"),
          "#!/usr/bin/env bash\necho updated-on-a-v2\n",
          { encoding: "utf8", mode: 0o755 },
        );
        await moveToSystemTrash(nodePath.join(workA.workdir, "scripts/vanish.sh"));

        await runWithFake(pushWorkdirCommand({ workdir: workA.workdir, force: true }));

        // Skill B's rebound page MUST be 100% untouched, while Skill A created its own fresh page!
        expect(fakeNotion.files.get(reboundPageId)?.skillId).toBe(skB.skillId);
        expect(fakeNotion.fileBodies.get(reboundPageId)).toBe(
          "#!/usr/bin/env bash\necho owned-by-b\n",
        );
        const newSkillARow = [...fakeNotion.files.values()].find(
          (f) => f.skillId === skA.skillId && f.path === "scripts/shared.sh",
        )!;
        expect(newSkillARow.id).not.toBe(reboundPageId);
        expect(
          await fsp.readFile(nodePath.join(exportDir, "hijack-skill-a/scripts/shared.sh"), "utf8"),
        ).toBe("#!/usr/bin/env bash\necho updated-on-a-v2\n");

        // ------------------------------------------------------------------
        // 4) [P0-4 & P0-2b] ntn CLI 404 object_not_found parsing + Wire-Twin 404 RYW & lagged CLI detachSkillsBatchCommand
        // ------------------------------------------------------------------
        const mockNtn404 = nodePath.join(tmpRoot, "mock-ntn-404");
        await fsp.writeFile(
          mockNtn404,
          [
            "#!/usr/bin/env bash",
            'if [[ "$2" == *00000000-0000-4000-8000-000000000404* ]]; then',
            '  echo "error: Public API request failed (404 Not Found object_not_found): Could not find page with ID: 00000000-0000-4000-8000-000000000404." >&2',
            "  exit 5",
            "fi",
            'echo "error: Public API request failed (400 Bad Request validation_error): Invalid property." >&2',
            "exit 5",
            "",
          ].join("\n"),
          { mode: 0o755 },
        );
        const isolatedEmptyCfgPath = nodePath.join(tmpRoot, "no-creds", "config.json");
        const ntnCliSvc = makeNotionServiceFromTransport(
          makeHttpOrNtnTransport({
            notionToken: "",
            ntnBin: mockNtn404,
            configPath: isolatedEmptyCfgPath,
            homeDir: nodePath.join(tmpRoot, "no-creds"),
            minIntervalMs: 0,
          }),
        );
        const missingFileRec = await Effect.runPromise(
          ntnCliSvc.getFileRecord("00000000-0000-4000-8000-000000000404"),
        );
        expect(missingFileRec).toBeNull();
        const missingSkillRec = await Effect.runPromise(
          ntnCliSvc.getSkillRecord("00000000-0000-4000-8000-000000000404"),
        );
        expect(missingSkillRec).toBeNull();
        const badReqRes = await Effect.runPromise(
          Effect.result(ntnCliSvc.getFileRecord("00000000-0000-4000-8000-000000000400")),
        );
        expect(badReqRes._tag).toBe("Failure");
        if (badReqRes._tag === "Failure") {
          expect(badReqRes.failure).toMatchObject({
            _tag: "NotionApiError",
            status: 400,
            code: "validation_error",
            retryable: false,
          });
        }

        // Also verify Wire-Twin lagged `detachSkillsBatchCommand` preserves newly added overlay file AND `syncCommand` RYW survives 404 fileId!
        const wireHome = nodePath.join(tmpRoot, "wire-p04-home");
        const wireExport = nodePath.join(tmpRoot, "wire-p04-export");
        await fsp.mkdir(wireHome, { recursive: true });
        await fsp.mkdir(wireExport, { recursive: true });
        const twin = new WireNotionTransportTwin();
        let lagTwinFilesQuery = false;
        const laggedFetch: typeof fetch = async (input, init) => {
          const url =
            typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (
            lagTwinFilesQuery &&
            (init?.method ?? "GET").toUpperCase() === "POST" &&
            /\/v1\/data_sources\/[^/]+\/query$/.test(url) &&
            url.includes(normalizeUuid(wireInit.binding.files_ds))
          ) {
            return new Response(
              JSON.stringify({ object: "list", results: [], has_more: false, next_cursor: null }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          return twin.fetchImpl(input, init);
        };
        const wireStorePaths = resolveStorePaths(wireHome);
        const wireStoreLayer = StoreLiveLayer(wireStorePaths);
        const wireLayer = Layer.mergeAll(
          wireStoreLayer,
          Layer.succeed(
            NotionPort,
            makeNotionServiceFromTransport(
              makeHttpOrNtnTransport({
                notionToken: "ntn_test_wire_token",
                fetchImpl: laggedFetch,
                minIntervalMs: 0,
                homeDir: wireHome,
                configPath: wireStorePaths.configPath,
              }),
            ),
          ),
          fakeUpstream.toLayer().pipe(Layer.provide(wireStoreLayer)),
        );
        const runWire = <A, E>(eff: Effect.Effect<A, E, any>) =>
          Effect.runPromise(eff.pipe(Effect.provide(wireLayer)));
        const wireInit = await runWire(
          initLibraryCommand({ rootPageId: TEST_LIBRARY_ID, exportDirs: [wireExport] }),
        );
        await runWire(
          addSourceCommand({
            repoUrl: gitRepoUrl,
            name: "r2-git-source",
            ref: "main",
            visibility: "always",
          }),
        );
        lagTwinFilesQuery = true;
        const wEdit = await runWire(editOrPullSkillCommand({ name: "graduated-tool" }));
        await fsp.writeFile(
          nodePath.join(wEdit.workdir, "scripts/lagged-overlay.sh"),
          "#!/usr/bin/env bash\necho survived-cli-detach\n",
          { encoding: "utf8", mode: 0o755 },
        );
        await runWire(pushWorkdirCommand({ workdir: wEdit.workdir }));
        const cliDetached = await runWire(detachSkillsBatchCommand({ names: ["graduated-tool"] }));
        expect(cliDetached.detached[0]?.persistedSupportingFiles).toBe(2);
        expect(
          await fsp.readFile(
            nodePath.join(wireExport, "graduated-tool/scripts/lagged-overlay.sh"),
            "utf8",
          ),
        ).toBe("#!/usr/bin/env bash\necho survived-cli-detach\n");

        // RYW with a permanently purged (HTTP 404 object_not_found) fileId self-heals smoothly without throwing!
        const ryw404Rep = await runWire(
          syncCommand({
            dedupeWindowMs: 0,
            readYourWrites: { fileIds: ["00000000-0000-4000-8000-000000009404"] },
          }),
        );
        expect(ryw404Rep.libraryId).toBe(normalizeUuid(TEST_LIBRARY_ID));
      });
    },
  );

  test.concurrent(
    "39g. [R3 P0-1..3] local_upstreams in-export adopt protection, Phase-1/2 lagged pinnedCommit & deferred RYW fileIds, and detach --rm-from-repo no-origin/gitRoot guards",
    async () => {
      await withCoreSandbox(async (__sb) => {
        const { tmpRoot, configPath, exportDir, fakeNotion, fakeUpstream, runWithFake } = __sb;
        await runWithFake(
          initLibraryCommand({
            rootPageId: TEST_LIBRARY_ID,
            exportDirs: [exportDir],
          }),
        );

        const enc = (s: string) => new TextEncoder().encode(s);

        // ------------------------------------------------------------------
        // 1) [P0-1] Non-readonly `local_upstreams` inside `exportDir` (with `export_ignore`)
        //    is NEVER trashed/adopted during `upstreamCheckOrApplyCommand` delegation, and
        //    `adopt: true` fails closed with `unsafe_adopt_target` across all create/overwrite paths
        // ------------------------------------------------------------------
        const r3RepoUrl = "https://github.com/example/r3-git-source.git";
        const r3Commit1 = "1111aaaa1111aaaa1111aaaa1111aaaa1111aaaa";
        fakeUpstream.setRepo(r3RepoUrl, "main", r3Commit1, [
          {
            path: "skills/in-export-git-tool/SKILL.md",
            bytes: enc(
              '---\nname: "in-export-git-tool"\ndescription: "In-export Git v1"\n---\n# In-Export Git v1\n',
            ),
            executable: false,
          },
          {
            path: "skills/in-export-git-tool/scripts/base.sh",
            bytes: enc("#!/usr/bin/env bash\necho base-v1\n"),
            executable: true,
          },
        ]);
        await runWithFake(
          addSourceCommand({
            repoUrl: r3RepoUrl,
            name: "r3-git-source",
            ref: "main",
            visibility: "always",
          }),
        );

        const inExportLuDir = nodePath.join(exportDir, "in-export-local-src");
        await fsp.mkdir(nodePath.join(inExportLuDir, "scripts"), { recursive: true });
        await fsp.writeFile(
          nodePath.join(inExportLuDir, "SKILL.md"),
          '---\nname: "in-export-git-tool"\ndescription: "In-export Git v1"\n---\n# Local Overlay Inside Export Root\n',
          "utf8",
        );
        await fsp.writeFile(
          nodePath.join(inExportLuDir, "scripts/base.sh"),
          "#!/usr/bin/env bash\necho base-v1\n",
          { encoding: "utf8", mode: 0o755 },
        );

        const cfg1 = JSON.parse(await fsp.readFile(configPath, "utf8"));
        cfg1.export_ignore = ["in-export-local-src"];
        cfg1.local_upstreams = [{ dir: inExportLuDir, to: "r3-git-source/in-export-git-tool" }];
        await fsp.writeFile(configPath, JSON.stringify(cfg1, null, 2), "utf8");

        const luInExportApply = await runWithFake(
          upstreamCheckOrApplyCommand({
            apply: true,
            sourceQuery: "local:r3-git-source/in-export-git-tool",
          }),
        );
        expect(luInExportApply.applied).toBe(1);
        // Source directory inside exportDir MUST survive untouched on disk (never auto-adopted to Trash)!
        expect(await fsp.readFile(nodePath.join(inExportLuDir, "SKILL.md"), "utf8")).toContain(
          "# Local Overlay Inside Export Root",
        );
        const inExportSkillRec = [...fakeNotion.skills.values()].find(
          (s) => s.name === "in-export-git-tool",
        )!;
        expect(inExportSkillRec.customMain).toBe(true);

        // Explicit `adopt: true` on any enabled `local_upstreams` dir MUST fail closed across all 3 commands!
        await expect(
          runWithFake(
            pushOverwriteDirectoryCommand({
              dir: inExportLuDir,
              toSkillName: "r3-git-source/in-export-git-tool",
              adopt: true,
            }),
          ),
        ).rejects.toMatchObject({ _tag: "ConflictError", kind: "unsafe_adopt_target" });
        await expect(
          runWithFake(
            createNewSkillCommand({
              dir: inExportLuDir,
              name: "blocked-adopt-single",
              adopt: true,
            }),
          ),
        ).rejects.toMatchObject({ _tag: "ConflictError", kind: "unsafe_adopt_target" });
        await expect(
          runWithFake(
            createNewSkillsBatchCommand({
              dirs: [inExportLuDir],
              adopt: true,
            }),
          ),
        ).rejects.toMatchObject({ _tag: "ConflictError", kind: "unsafe_adopt_target" });

        // Clear local_upstreams before testing P0-3 detach on `in-export-git-tool`
        cfg1.local_upstreams = [];
        await fsp.writeFile(configPath, JSON.stringify(cfg1, null, 2), "utf8");

        // ------------------------------------------------------------------
        // 2) [P0-3] `detachSkillsBatchCommand --rm-from-repo` enforces valid Git checkout (even on dryRun),
        //    blocks unrelated no-`origin` Git repos, and anchors removal to `gitRoot` (not nested subdir)
        // ------------------------------------------------------------------
        const plainNonGitDir = nodePath.join(tmpRoot, "plain-non-git-dir");
        await fsp.mkdir(nodePath.join(plainNonGitDir, "skills/in-export-git-tool"), {
          recursive: true,
        });
        await fsp.writeFile(
          nodePath.join(plainNonGitDir, "skills/in-export-git-tool/SKILL.md"),
          "PLAIN-DIR-KEEP\n",
          "utf8",
        );
        await expect(
          runWithFake(
            detachSkillsBatchCommand({
              names: ["in-export-git-tool"],
              rmFromRepoDir: plainNonGitDir,
              dryRun: true,
            }),
          ),
        ).rejects.toMatchObject({ _tag: "ConfigError" });
        expect(
          await fsp.readFile(
            nodePath.join(plainNonGitDir, "skills/in-export-git-tool/SKILL.md"),
            "utf8",
          ),
        ).toBe("PLAIN-DIR-KEEP\n");

        // Unrelated local `git init` repository WITHOUT `origin` remote MUST fail closed!
        const noOriginRepo = nodePath.join(tmpRoot, "no-origin-local-git");
        await fsp.mkdir(nodePath.join(noOriginRepo, "skills/in-export-git-tool"), {
          recursive: true,
        });
        const noOriginSkillMd = nodePath.join(noOriginRepo, "skills/in-export-git-tool/SKILL.md");
        await fsp.writeFile(noOriginSkillMd, "NO-ORIGIN-DO-NOT-DELETE\n", "utf8");
        const runGitIn = (cwd: string, gitArgs: string[]) => {
          const r = spawnSync("git", gitArgs, { cwd, encoding: "utf8" });
          if (r.status !== 0) throw new Error(`git ${gitArgs.join(" ")} failed: ${r.stderr}`);
        };
        runGitIn(noOriginRepo, ["init", "-b", "main"]);
        runGitIn(noOriginRepo, ["config", "user.email", "ci@example.invalid"]);
        runGitIn(noOriginRepo, ["config", "user.name", "CI Fixture"]);
        runGitIn(noOriginRepo, ["add", "."]);
        runGitIn(noOriginRepo, ["commit", "-m", "seed local skill without origin"]);

        await expect(
          runWithFake(
            detachSkillsBatchCommand({
              names: ["in-export-git-tool"],
              rmFromRepoDir: noOriginRepo,
            }),
          ),
        ).rejects.toMatchObject({ _tag: "ConfigError" });
        expect(await fsp.readFile(noOriginSkillMd, "utf8")).toBe("NO-ORIGIN-DO-NOT-DELETE\n");

        // Genuine origin-matched Git clone passed via a nested subdirectory `nested/sub` removes
        // `<gitRoot>/skills/in-export-git-tool` and NEVER touches `<gitRoot>/nested/sub/skills/...`!
        const matchingRepo = nodePath.join(tmpRoot, "matching-r3-clone");
        const rootSkillSubdir = nodePath.join(matchingRepo, "skills/in-export-git-tool");
        const nestedSubArg = nodePath.join(matchingRepo, "nested/sub");
        const decoyNestedSkillMd = nodePath.join(
          nestedSubArg,
          "skills/in-export-git-tool/SKILL.md",
        );
        await fsp.mkdir(rootSkillSubdir, { recursive: true });
        await fsp.mkdir(nodePath.dirname(decoyNestedSkillMd), { recursive: true });
        await fsp.writeFile(
          nodePath.join(rootSkillSubdir, "SKILL.md"),
          '---\nname: "in-export-git-tool"\ndescription: "In-export Git v1"\n---\n# Tracked At Git Root\n',
          "utf8",
        );
        await fsp.writeFile(decoyNestedSkillMd, "DECOY-NESTED-KEEP\n", "utf8");
        runGitIn(matchingRepo, ["init", "-b", "main"]);
        runGitIn(matchingRepo, ["config", "user.email", "ci@example.invalid"]);
        runGitIn(matchingRepo, ["config", "user.name", "CI Fixture"]);
        runGitIn(matchingRepo, ["remote", "add", "origin", r3RepoUrl]);
        runGitIn(matchingRepo, ["add", "."]);
        runGitIn(matchingRepo, ["commit", "-m", "seed root skill and nested decoy"]);

        const realRootSkillSubdir = await fsp.realpath(rootSkillSubdir);
        const detachedFromSub = await runWithFake(
          detachSkillsBatchCommand({
            names: ["in-export-git-tool"],
            rmFromRepoDir: nestedSubArg,
          }),
        );
        expect(detachedFromSub.detached[0]?.removedRepoDir).toBe(realRootSkillSubdir);
        expect(await fsp.stat(rootSkillSubdir).catch(() => null)).toBeNull();
        expect(await fsp.readFile(decoyNestedSkillMd, "utf8")).toBe("DECOY-NESTED-KEEP\n");

        // ------------------------------------------------------------------
        // 3) [P0-2] Same-run Phase 1 (`C1 -> C2`) + Phase 2 (`local_upstreams` -> `pushOverwriteDirectoryCommand`)
        //    under simultaneous `sources_ds/query` AND `files_ds/query` lag over `WireNotionTransportTwin`:
        //    - reads fresh `C2` via `getSourceRecord` (0 false `customMain`, 0 phantom `Files` override)
        //    - `deferSync: true` + `touchedFileIds`/`archivedFileIds` RYW materializes & evicts immediately
        // ------------------------------------------------------------------
        const wireHome = nodePath.join(tmpRoot, "wire-r3-home");
        const wireExport = nodePath.join(tmpRoot, "wire-r3-export");
        const wireCfgPath = nodePath.join(wireHome, "config.json");
        await fsp.mkdir(wireHome, { recursive: true });
        await fsp.mkdir(wireExport, { recursive: true });

        const twin = new WireNotionTransportTwin();
        twin.seedRootPage(TEST_LIBRARY_ID);

        let lagSourcesQuery = false;
        let lagFilesQuery = false;
        const frozenSourcesById = new Map<string, any>();
        const frozenFilesById = new Map<string, any>();

        const laggedFetch: typeof fetch = async (input, init) => {
          const urlStr =
            typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
          const parsedUrl = new URL(urlStr);
          const method = (init?.method ?? "GET").toUpperCase();
          const dsQueryMatch = parsedUrl.pathname.match(/^\/v1\/data_sources\/([^/]+)\/query$/);
          const realRes = await twin.fetchImpl(input, init);
          if (method === "POST" && dsQueryMatch && realRes.ok) {
            const dsId = dsQueryMatch[1]!.toLowerCase();
            const dsMeta = twin.dataSources.get(dsId);
            const dsTitle = dsMeta?.title.toLowerCase() ?? "";
            if (lagSourcesQuery && dsTitle === "sources") {
              const payload = (await realRes.json()) as {
                object: string;
                results?: any[];
              };
              const laggedResults = (payload.results ?? [])
                .filter((p) => frozenSourcesById.has(p.id))
                .map((p) => frozenSourcesById.get(p.id));
              return new Response(
                JSON.stringify({
                  ...payload,
                  results: laggedResults,
                  has_more: false,
                  next_cursor: null,
                }),
                {
                  status: 200,
                  headers: {
                    "content-type": "application/json",
                    date: new Date(twin.clockMs).toUTCString(),
                    "x-notion-server-time-ms": String(twin.clockMs),
                  },
                },
              );
            }
            if (lagFilesQuery && dsTitle === "files") {
              const payload = (await realRes.json()) as {
                object: string;
                results?: any[];
              };
              const laggedResults = (payload.results ?? [])
                .filter((p) => frozenFilesById.has(p.id))
                .map((p) => frozenFilesById.get(p.id));
              return new Response(
                JSON.stringify({
                  ...payload,
                  results: laggedResults,
                  has_more: false,
                  next_cursor: null,
                }),
                {
                  status: 200,
                  headers: {
                    "content-type": "application/json",
                    date: new Date(twin.clockMs).toUTCString(),
                    "x-notion-server-time-ms": String(twin.clockMs),
                  },
                },
              );
            }
          }
          return realRes;
        };

        const wireStoreLayer = StoreLiveLayer({ homeDir: wireHome, configPath: wireCfgPath });
        const wireLayer = Layer.mergeAll(
          wireStoreLayer,
          Layer.succeed(
            NotionPort,
            makeNotionServiceFromTransport(
              makeHttpOrNtnTransport({
                notionToken: "ntn_test_r3_lag_token",
                minIntervalMs: 0,
                fetchImpl: laggedFetch,
                homeDir: wireHome,
                configPath: wireCfgPath,
              }),
            ),
          ),
          fakeUpstream.toLayer().pipe(Layer.provide(wireStoreLayer)),
        ).pipe(Layer.provideMerge(twin.clock.toLayer()));

        const runWire = <A, E>(eff: Effect.Effect<A, E, any>) =>
          Effect.runPromise(eff.pipe(Effect.provide(wireLayer)));

        const wireInit = await runWire(
          initLibraryCommand({ rootPageId: TEST_LIBRARY_ID, exportDirs: [wireExport] }),
        );
        const lagRepoUrl = "https://github.com/example/r3-lag-source.git";
        const c1 = "1111111111111111111111111111111111111111";
        const c2 = "2222222222222222222222222222222222222222";
        fakeUpstream.setRepo(lagRepoUrl, "main", c1, [
          {
            path: "skills/lag-git-tool/SKILL.md",
            bytes: enc(
              '---\nname: "lag-git-tool"\ndescription: "Lag Git v1"\n---\n# Lag Git Body V1\n',
            ),
            executable: false,
          },
          {
            path: "skills/lag-git-tool/scripts/base.sh",
            bytes: enc("#!/usr/bin/env bash\necho base-c1\n"),
            executable: true,
          },
        ]);
        await runWire(
          addSourceCommand({
            repoUrl: lagRepoUrl,
            name: "r3-lag-source",
            ref: "main",
            visibility: "always",
          }),
        );

        // Snapshot C1 `Sources` raw pages in `twin` before advancing Git upstream to C2
        for (const p of twin.pages.values()) {
          if (p.parentDsId === normalizeUuid(wireInit.binding.sources_ds) && !p.archived) {
            frozenSourcesById.set(p.id, structuredClone(p.raw));
          }
        }

        // Advance Git upstream to C2 AND point non-readonly `local_upstreams` to C2 + `scripts/local-addon.sh`
        fakeUpstream.setRepo(lagRepoUrl, "main", c2, [
          {
            path: "skills/lag-git-tool/SKILL.md",
            bytes: enc(
              '---\nname: "lag-git-tool"\ndescription: "Lag Git v2"\n---\n# Lag Git Body V2\n',
            ),
            executable: false,
          },
          {
            path: "skills/lag-git-tool/scripts/base.sh",
            bytes: enc("#!/usr/bin/env bash\necho base-c2\n"),
            executable: true,
          },
        ]);
        const lagLocalDir = nodePath.join(tmpRoot, "lag-local-c2-dir");
        await fsp.mkdir(nodePath.join(lagLocalDir, "scripts"), { recursive: true });
        await fsp.writeFile(
          nodePath.join(lagLocalDir, "SKILL.md"),
          '---\nname: "lag-git-tool"\ndescription: "Lag Git v2"\n---\n# Lag Git Body V2\n',
          "utf8",
        );
        await fsp.writeFile(
          nodePath.join(lagLocalDir, "scripts/base.sh"),
          "#!/usr/bin/env bash\necho base-c2\n",
          { encoding: "utf8", mode: 0o755 },
        );
        await fsp.writeFile(
          nodePath.join(lagLocalDir, "scripts/local-addon.sh"),
          "#!/usr/bin/env bash\necho addon-from-local-upstream\n",
          { encoding: "utf8", mode: 0o755 },
        );

        const wireCfg = JSON.parse(await fsp.readFile(wireCfgPath, "utf8"));
        wireCfg.local_upstreams = [{ dir: lagLocalDir, to: "r3-lag-source/lag-git-tool" }];
        await fsp.writeFile(wireCfgPath, JSON.stringify(wireCfg, null, 2), "utf8");

        // Turn ON simultaneous `sources_ds/query` (frozen at C1) and `files_ds/query` (frozen empty) lag!
        lagSourcesQuery = true;
        lagFilesQuery = true;

        const combinedApply = await runWire(upstreamCheckOrApplyCommand({ apply: true }));
        expect(combinedApply.applied).toBe(2);

        // Inspect authoritative twin state (bypassing laggedFetch):
        // - `customMain` MUST stay `false` (compared against fresh C2, NOT stale C1!)
        // - `Files` table MUST have 0 phantom override for `scripts/base.sh`, and only 1 row for `scripts/local-addon.sh`
        const authSnap = await Effect.runPromise(
          twin.toNotionService().queryDelta({
            libraryId: TEST_LIBRARY_ID,
            binding: wireInit.binding,
            watermarkIso: null,
          }),
        );
        const authSkill = authSnap.skills.find((s) => s.name === "lag-git-tool")!;
        expect(authSkill.customMain).toBe(false);
        const authFiles = authSnap.files.filter((f) => f.skillId === authSkill.id);
        expect(authFiles.map((f) => f.path)).toEqual(["scripts/local-addon.sh"]);

        // Both C2 `scripts/base.sh` AND RYW-forwarded `scripts/local-addon.sh` MUST already be materialized in export!
        expect(
          await fsp.readFile(nodePath.join(wireExport, "lag-git-tool/scripts/base.sh"), "utf8"),
        ).toBe("#!/usr/bin/env bash\necho base-c2\n");
        expect(
          await fsp.readFile(
            nodePath.join(wireExport, "lag-git-tool/scripts/local-addon.sh"),
            "utf8",
          ),
        ).toBe("#!/usr/bin/env bash\necho addon-from-local-upstream\n");

        // Now freeze `files_ds/query` WITH the unarchived `scripts/local-addon.sh` page, remove `scripts/local-addon.sh`
        // locally, and verify `archivedFileIds` RYW forwarding evicts it immediately without stale resurrection!
        for (const p of twin.pages.values()) {
          if (p.parentDsId === normalizeUuid(wireInit.binding.files_ds) && !p.archived) {
            frozenFilesById.set(p.id, structuredClone(p.raw));
          }
        }
        await moveToSystemTrash(nodePath.join(lagLocalDir, "scripts/local-addon.sh"));
        const evictApply = await runWire(
          upstreamCheckOrApplyCommand({
            apply: true,
            sourceQuery: "local:r3-lag-source/lag-git-tool",
          }),
        );
        expect(evictApply.applied).toBe(1);
        expect(
          await fsp
            .stat(nodePath.join(wireExport, "lag-git-tool/scripts/local-addon.sh"))
            .catch(() => null),
        ).toBeNull();
      });
    },
  );
});
