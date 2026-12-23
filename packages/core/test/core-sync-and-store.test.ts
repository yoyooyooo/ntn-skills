import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as nodePath from "node:path";
import * as nodeZlib from "node:zlib";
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
} from "../src/core.public.ts";
import { withCoreSandbox } from "./test-harness.ts";

describe("ntn-skills core: sync, overlap window, visibility, store GC & markdown invariants", () => {
  test.concurrent(
    "1. overlap window, authoritative frontmatter, and row-1 Upstream Files child page isolation",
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
          // 2-minute overlap window protects against Notion's minute-truncated `:00.000Z` timestamps
          expect(computeOverlapWindowIso("2026-12-01T08:05:42.900Z")).toBe(
            "2026-12-01T08:03:42.900Z",
          );

          // Authoritative Name & Description override while preserving custom frontmatter fields
          const raw = [
            "---",
            'name: "stale-name"',
            'description: "stale-desc"',
            "disable-model-invocation: true",
            "allowed-tools: Bash(git:*)",
            "---",
            "",
            "# Body Heading",
            "Hello world.",
          ].join("\n");

          const synthesized = applyAuthoritativeFrontmatter(
            raw,
            "canonical-skill",
            "Canonical description",
          );
          expect(synthesized).toContain('name: "canonical-skill"');
          expect(synthesized).toContain('description: "Canonical description"');
          expect(synthesized).toContain("disable-model-invocation: true");
          expect(synthesized).toContain("allowed-tools: Bash(git:*)");
          expect(synthesized).not.toContain("stale-name");

          // Row-1 `Upstream Files` child_page block is cleanly skipped when reading SKILL.md
          const bodyBlocks = markdownToBlocks("# Real Skill Title\n\n```sh\necho 'hi'\n```");
          const blocksWithChild = [
            {
              id: "00000000000040008000000000000091",
              type: "child_page",
              child_page: { title: UPSTREAM_FILES_PAGE_TITLE },
            },
            ...bodyBlocks,
          ];
          const extracted = await extractSkillPageContent(blocksWithChild, async () => []);
          expect(extracted.upstreamFilesPageId).toBe("00000000-0000-4000-8000-000000000091");
          expect(extracted.rawMarkdown).toContain("# Real Skill Title");
          expect(extracted.rawMarkdown).not.toContain(UPSTREAM_FILES_PAGE_TITLE);
        }
      });
    },
  );

  test.concurrent(
    "2. same-minute edit detection, flock deduplication, 4-tier sets, hot-hit 0 requests, and foreign dir protection",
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
          const store = makeStoreService({ homeDir, configPath });
          const cfg = await Effect.runPromise(store.readConfig());
          await Effect.runPromise(
            store.writeConfig({
              ...cfg,
              exports: [
                { dir: exportDir, profiles: ["default"], default_only: true, mode: "symlink" },
                { dir: copyExportDir, profiles: ["box"], default_only: true, mode: "copy" },
              ],
            }),
          );

          // Pre-create a foreign non-managed skill directory in exportDir — sync MUST NOT touch or delete it!
          const foreignSkillDir = nodePath.join(exportDir, "foreign-local-skill");
          await fsp.mkdir(foreignSkillDir, { recursive: true });
          await fsp.writeFile(nodePath.join(foreignSkillDir, "SKILL.md"), "# Foreign\n", "utf8");

          // Create:
          // - `dep-helper` (Default=false, Enabled=true) — required by `alpha-default`
          // - `disabled-dep` (Enabled=false) — must NEVER be resurrected
          // - `alpha-default` (Default=true, Profiles=["default", "box"], Requires=[dep-helper, disabled-dep])
          // - `long-tail-tool` (Default=false, Profiles=["default"])
          const localTmpSkill = nodePath.join(tmpRoot, "src-dep");
          await fsp.mkdir(localTmpSkill, { recursive: true });
          await fsp.writeFile(
            nodePath.join(localTmpSkill, "SKILL.md"),
            '---\nname: "dep-helper"\ndescription: "Dependency helper"\n---\n\n# Dep Helper\n',
            "utf8",
          );
          await runWithFake(createNewSkillCommand({ dir: localTmpSkill, defaultContext: false }));

          const localAlpha = nodePath.join(tmpRoot, "src-alpha");
          await fsp.mkdir(nodePath.join(localAlpha, "scripts"), { recursive: true });
          await fsp.writeFile(
            nodePath.join(localAlpha, "SKILL.md"),
            '---\nname: "alpha-default"\ndescription: "Alpha default skill"\n---\n\n# Alpha v1\n',
            "utf8",
          );
          await fsp.writeFile(
            nodePath.join(localAlpha, "scripts/run.sh"),
            "#!/bin/sh\necho alpha\n",
            "utf8",
          );
          await runWithFake(
            createNewSkillCommand({
              dir: localAlpha,
              profiles: ["default", "box"],
              defaultContext: true,
            }),
          );
          await runWithFake(
            setSkillMetaCommand({
              name: "alpha-default",
              requireNames: ["dep-helper"],
            }),
          );

          const localTail = nodePath.join(tmpRoot, "src-tail");
          await fsp.mkdir(localTail, { recursive: true });
          await fsp.writeFile(
            nodePath.join(localTail, "SKILL.md"),
            '---\nname: "long-tail-tool"\ndescription: "Long tail skill"\n---\n\n# Long Tail\n',
            "utf8",
          );
          await runWithFake(
            createNewSkillCommand({ dir: localTail, profiles: ["default"], defaultContext: false }),
          );

          // Verify 4-tier export boundaries:
          // - `alpha-default` is exported to BOTH symlink `exportDir` and copy `copyExportDir`
          // - `dep-helper` is materialized in `store/` via Requires, but NOT in `exportDir`!
          // - `long-tail-tool` is in `catalog.json`, NOT in `exportDir`, and NOT materialized yet!
          // - `foreign-local-skill` remains untouched!
          const exportedNames = await fsp.readdir(exportDir);
          expect(exportedNames.sort()).toEqual(["alpha-default", "foreign-local-skill"]);
          const boxNames = await fsp.readdir(copyExportDir);
          expect(boxNames).toEqual(["alpha-default"]);
          expect(
            await fsp.readFile(nodePath.join(copyExportDir, "alpha-default", "SKILL.md"), "utf8"),
          ).toContain("# Alpha v1");

          // Executable bit preserved on `scripts/run.sh`
          const runShStat = await fsp.stat(
            nodePath.join(exportDir, "alpha-default", "scripts/run.sh"),
          );
          expect((runShStat.mode & 0o111) !== 0).toBe(true);

          // Flock deduplication: immediate second sync within dedupeWindow coalesces with 0 remote requests!
          const reqBeforeCoalesce = fakeNotion.requestCount;
          const coalescedRes = await runWithFake(syncCommand({ dedupeWindowMs: 60_000 }));
          expect(coalescedRes.coalesced).toBe(true);
          expect(fakeNotion.requestCount).toBe(reqBeforeCoalesce);

          // Same-minute DOUBLE web edit in Notion (`last_edited_time` truncated to `:00.000Z`, Revision NOT changed!)
          const alphaEntry = (await runWithFake(findSkillsCommand({ query: "alpha-default" })))[0]!;
          // Edit #1 at 08:01:15Z -> Notion truncates last_edited_time to 08:01:00.000Z
          fakeNotion.clockMs = Date.parse("2026-12-01T08:01:15.000Z");
          fakeNotion.skillBodies.set(alphaEntry.skillId, {
            rawMarkdown: "# Alpha Edited Once At 08:01:15",
            upstreamFilesMarkdown: null,
            upstreamPageId: null,
            lastEditedTime: fakeNotion.minuteTruncatedIso(),
          });
          const skRec = fakeNotion.skills.get(alphaEntry.skillId)!;
          fakeNotion.skills.set(alphaEntry.skillId, {
            ...skRec,
            lastEditedTime: fakeNotion.minuteTruncatedIso(),
          });
          await runWithFake(syncCommand({ dedupeWindowMs: 0, nowMs: fakeNotion.clockMs }));
          expect(
            await fsp.readFile(nodePath.join(exportDir, "alpha-default", "SKILL.md"), "utf8"),
          ).toContain("# Alpha Edited Once At 08:01:15");

          // Edit #2 at 08:01:50Z (STILL in the exact same integer minute -> last_edited_time stays 08:01:00.000Z!)
          fakeNotion.clockMs = Date.parse("2026-12-01T08:01:50.000Z");
          fakeNotion.skillBodies.set(alphaEntry.skillId, {
            rawMarkdown: "# Alpha Edited TWICE In Same Minute",
            upstreamFilesMarkdown: null,
            upstreamPageId: null,
            lastEditedTime: fakeNotion.minuteTruncatedIso(),
          });
          await runWithFake(syncCommand({ dedupeWindowMs: 0, nowMs: fakeNotion.clockMs }));
          const updatedMd = await fsp.readFile(
            nodePath.join(exportDir, "alpha-default", "SKILL.md"),
            "utf8",
          );
          expect(updatedMd).toContain("# Alpha Edited TWICE In Same Minute");

          // Once >= 2 minutes pass (08:04:00Z), one sync seals `settled=true`, and subsequent steady-state sync makes 0 body reads!
          fakeNotion.clockMs = Date.parse("2026-12-01T08:04:00.000Z");
          await runWithFake(syncCommand({ dedupeWindowMs: 0, nowMs: fakeNotion.clockMs }));

          // Lazy load long-tail skill -> materializes into store/, NEVER enters default exportDir, second load = 0 HTTP requests!
          const loaded1 = await runWithFake(loadSkillCommand({ name: "long-tail-tool" }));
          expect(loaded1.skillMarkdown).toContain("# Long Tail");
          expect(await fsp.readdir(exportDir)).not.toContain("long-tail-tool");

          const reqBeforeHotLoad = fakeNotion.requestCount;
          const loaded2 = await runWithFake(loadSkillCommand({ name: "long-tail-tool" }));
          expect(loaded2.storeDir).toBe(loaded1.storeDir);
          expect(fakeNotion.requestCount).toBe(reqBeforeHotLoad);
        }
      });
    },
  );

  test.concurrent(
    "4. store retention GC (14 days AND >= 3 versions AND active export protection) & production guard",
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
          const skillId = "00000000-0000-4000-8000-000000000099";
          const nowMs = Date.parse("2026-12-20T00:00:00.000Z");

          // Publish 5 versions: v1 (30d old, exported!), v2 (25d old), v3 (20d old), v4 (10d old), v5 (1d old)
          const agesDays = [30, 25, 20, 10, 1];
          const dirs: string[] = [];
          for (let i = 0; i < agesDays.length; i++) {
            const rev = sha256Hex(`rev-${i}`);
            const d = await Effect.runPromise(
              store.publishImmutablePackage({
                libraryId: TEST_LIBRARY_ID,
                skillId,
                effectiveRev: rev,
                files: [
                  {
                    path: "SKILL.md",
                    bytes: new TextEncoder().encode(`# v${i}`),
                    executable: false,
                  },
                ],
              }),
            );
            // Rewrite manifest publishedAt for deterministic age testing
            const mf = nodePath.join(d, ".ntn-manifest.json");
            await fsp.chmod(d, 0o755);
            await fsp.chmod(mf, 0o644);
            const parsed = JSON.parse(await fsp.readFile(mf, "utf8"));
            parsed.publishedAt = new Date(nowMs - agesDays[i]! * 86_400_000).toISOString();
            await fsp.writeFile(mf, JSON.stringify(parsed), "utf8");
            await fsp.chmod(mf, 0o444);
            await fsp.chmod(d, 0o555);
            dirs.push(d);
          }

          // Protect dirs[0] (v1, 30d old) as active export target.
          // Top 3 newest are dirs[4] (1d), dirs[3] (10d), dirs[2] (20d — kept because top 3!).
          // dirs[1] (25d old, rank 4) is the ONLY version older than 14d AND outside top 3 AND unprotected!
          const pruned = await Effect.runPromise(
            store.pruneStore({
              protectedDirs: new Set([dirs[0]!]),
              nowMs,
              minKeepVersions: 3,
              retentionDays: 14,
            }),
          );
          expect(pruned).toEqual([dirs[1]!]);
          expect(
            await fsp
              .stat(dirs[0]!)
              .then(() => true)
              .catch(() => false),
          ).toBe(true);
          expect(
            await fsp
              .stat(dirs[2]!)
              .then(() => true)
              .catch(() => false),
          ).toBe(true);

          // Verify NTN_SKILLS_TEST_ONLY=1 blocks writes to production library
          fakeNotion.seedLibrary(PRODUCTION_LIBRARY_ID);
          await expect(
            runWithFake(
              Effect.gen(function* () {
                const svc = fakeNotion.toService();
                return yield* svc.archivePage({
                  libraryId: PRODUCTION_LIBRARY_ID,
                  pageId: skillId,
                });
              }),
            ),
          ).rejects.toThrow(/Blocked write to production library/);
        }
      });
    },
  );

  test.concurrent(
    "6. nested list first-child indentation preserved & bounded repo cache GC",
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
          const childrenMap: Record<string, any[]> = {
            "ul-parent": [
              {
                id: "ul-child-1",
                type: "bulleted_list_item",
                has_children: true,
                bulleted_list_item: { rich_text: [{ type: "text", plain_text: "Child A" }] },
              },
              {
                id: "ul-child-2",
                type: "bulleted_list_item",
                has_children: false,
                bulleted_list_item: { rich_text: [{ type: "text", plain_text: "Child B" }] },
              },
            ],
            "ul-child-1": [
              {
                id: "ul-grand-1",
                type: "bulleted_list_item",
                has_children: false,
                bulleted_list_item: { rich_text: [{ type: "text", plain_text: "Grandchild A1" }] },
              },
            ],
            "ol-parent": [
              {
                id: "ol-child-1",
                type: "bulleted_list_item",
                has_children: false,
                bulleted_list_item: { rich_text: [{ type: "text", plain_text: "Sub 1" }] },
              },
              {
                id: "ol-child-2",
                type: "bulleted_list_item",
                has_children: false,
                bulleted_list_item: { rich_text: [{ type: "text", plain_text: "Sub 2" }] },
              },
            ],
          };

          const topBlocks = [
            {
              id: "ul-parent",
              type: "bulleted_list_item",
              has_children: true,
              bulleted_list_item: { rich_text: [{ type: "text", plain_text: "Parent Bullet" }] },
            },
            {
              id: "ol-parent",
              type: "numbered_list_item",
              has_children: true,
              numbered_list_item: { rich_text: [{ type: "text", plain_text: "Parent Number" }] },
            },
          ];

          const extracted = await extractSkillPageContent(
            topBlocks,
            async (id) => childrenMap[id] ?? [],
          );
          expect(extracted.rawMarkdown).toBe(
            [
              "- Parent Bullet",
              "  - Child A",
              "    - Grandchild A1",
              "  - Child B",
              "1. Parent Number",
              "   - Sub 1",
              "   - Sub 2",
            ].join("\n"),
          );

          // Bounded repo cache GC: protect active repo trees/subtrees/git & fresh grace-window dirs, prune old unreferenced caches
          const store = makeStoreService({ homeDir, configPath });
          const repoUrl = "https://github.com/acme/demo";
          const activeCommit = "1111111111111111111111111111111111111111";
          const staleCommit = "2222222222222222222222222222222222222222";
          const freshCommit = "3333333333333333333333333333333333333333";

          const activeTreeKey = sha256Hex(`${repoUrl}@${activeCommit}`).slice(0, 24);
          const staleTreeKey = sha256Hex(`${repoUrl}@${staleCommit}`).slice(0, 24);
          const freshTreeKey = sha256Hex(`${repoUrl}@${freshCommit}`).slice(0, 24);
          const staleSubKey = `${sha256Hex(repoUrl).slice(0, 12)}-${staleCommit.slice(0, 16)}-aaaaaaaaaaaa`;
          const activeSubKey = `${sha256Hex(repoUrl).slice(0, 12)}-${activeCommit.slice(0, 16)}-bbbbbbbbbbbb`;

          const activeGitKey = repoGitCacheKey(repoUrl);
          const staleGitKey = repoGitCacheKey("https://github.com/acme/retired-repo");

          const treesRoot = nodePath.join(store.paths.reposRoot, "trees");
          const subtreesRoot = nodePath.join(store.paths.reposRoot, "subtrees");
          const gitRoot = nodePath.join(store.paths.reposRoot, "git");
          const tmpRepoRoot = nodePath.join(store.paths.reposRoot, ".tmp");

          for (const p of [
            nodePath.join(treesRoot, activeTreeKey),
            nodePath.join(treesRoot, staleTreeKey),
            nodePath.join(treesRoot, freshTreeKey),
            nodePath.join(subtreesRoot, activeSubKey),
            nodePath.join(subtreesRoot, staleSubKey),
            nodePath.join(gitRoot, activeGitKey),
            nodePath.join(gitRoot, staleGitKey),
            nodePath.join(tmpRepoRoot, "extract-stale"),
            nodePath.join(tmpRepoRoot, "gsub-99999999-dead-proc"),
          ]) {
            await fsp.mkdir(p, { recursive: true });
          }

          const nowMs = Date.now();
          const oldTime = new Date(nowMs - 16 * 86_400_000);
          await fsp.utimes(nodePath.join(treesRoot, staleTreeKey), oldTime, oldTime);
          await fsp.utimes(nodePath.join(subtreesRoot, staleSubKey), oldTime, oldTime);
          await fsp.utimes(nodePath.join(gitRoot, activeGitKey), oldTime, oldTime);
          await fsp.utimes(nodePath.join(gitRoot, staleGitKey), oldTime, oldTime);
          await fsp.utimes(nodePath.join(tmpRepoRoot, "extract-stale"), oldTime, oldTime);

          const pruned = await Effect.runPromise(
            store.pruneStore({
              protectedDirs: new Set(),
              activeRepoCommits: [{ repoUrl, commitSha: activeCommit }],
              nowMs,
            }),
          );

          expect(pruned.length).toBe(5);
          const exists = (p: string) =>
            fsp
              .stat(p)
              .then(() => true)
              .catch(() => false);
          expect(await exists(nodePath.join(treesRoot, activeTreeKey))).toBe(true);
          expect(await exists(nodePath.join(treesRoot, freshTreeKey))).toBe(true);
          expect(await exists(nodePath.join(treesRoot, staleTreeKey))).toBe(false);
          expect(await exists(nodePath.join(subtreesRoot, activeSubKey))).toBe(true);
          expect(await exists(nodePath.join(subtreesRoot, staleSubKey))).toBe(false);
          expect(await exists(nodePath.join(gitRoot, activeGitKey))).toBe(true);
          expect(await exists(nodePath.join(gitRoot, staleGitKey))).toBe(false);
          expect(await exists(nodePath.join(tmpRepoRoot, "extract-stale"))).toBe(false);
          expect(await exists(nodePath.join(tmpRepoRoot, "gsub-99999999-dead-proc"))).toBe(false);
        }
      });
    },
  );

  test.concurrent(
    "8. binary Base64 lossless roundtrip (PNG icon) & oversized payload guard without orphan page",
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

          // Real PNG magic header + NUL bytes + non-UTF8 0x80..0xff bytes
          const pngBytes = new Uint8Array([
            0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48,
            0x44, 0x52, 0xff, 0xfe, 0x80, 0x99, 0x00, 0x42, 0xc3, 0x28,
          ]);

          // Verify Notion block-level Base64 serialization & extraction roundtrip
          const blocks = binaryBase64ToBlocks(Buffer.from(pngBytes).toString("base64"));
          const extractedPayload = await extractSupportingFileContent(
            blocks,
            "assets/icon.png",
            async () => [],
          );
          const restoredFromBlocks = decodeSupportingFilePayload(extractedPayload);
          expect(Array.from(restoredFromBlocks)).toEqual(Array.from(pngBytes));

          // Create skill with binary PNG file and verify materialized store bytes match 100%
          const binSkillDir = nodePath.join(tmpRoot, "pet-skill");
          await fsp.mkdir(nodePath.join(binSkillDir, "assets"), { recursive: true });
          await fsp.writeFile(
            nodePath.join(binSkillDir, "SKILL.md"),
            '---\nname: "pet-skill"\ndescription: "Binary icon test"\n---\n# Pet\n',
            "utf8",
          );
          await fsp.writeFile(nodePath.join(binSkillDir, "assets/icon.png"), pngBytes);

          const created = await runWithFake(createNewSkillCommand({ dir: binSkillDir }));
          expect(created.uploadedFiles).toBe(1);

          const loaded = await runWithFake(loadSkillCommand({ name: "pet-skill" }));
          const onDiskPng = new Uint8Array(
            await fsp.readFile(nodePath.join(loaded.storeDir, "assets/icon.png")),
          );
          expect(sha256Hex(onDiskPng)).toBe(sha256Hex(pngBytes));
          expect(Array.from(onDiskPng)).toEqual(Array.from(pngBytes));

          // Edit -> modify binary icon -> push roundtrip
          const edited = await runWithFake(editOrPullSkillCommand({ name: "pet-skill" }));
          const pngBytesV2 = new Uint8Array([...pngBytes, 0xde, 0xad, 0xbe, 0xef, 0x00]);
          await fsp.writeFile(nodePath.join(edited.workdir, "assets/icon.png"), pngBytesV2);
          const pushed = await runWithFake(pushWorkdirCommand({ workdir: edited.workdir }));
          expect(pushed.updatedFiles).toBe(1);

          const loadedV2 = await runWithFake(loadSkillCommand({ name: "pet-skill" }));
          const onDiskPngV2 = new Uint8Array(
            await fsp.readFile(nodePath.join(loadedV2.storeDir, "assets/icon.png")),
          );
          expect(sha256Hex(onDiskPngV2)).toBe(sha256Hex(pngBytesV2));

          // Oversized binary (> 200 KB) must fail cleanly BEFORE creating an orphan Notion skill page
          const hugeDir = nodePath.join(tmpRoot, "huge-bin-skill");
          await fsp.mkdir(hugeDir, { recursive: true });
          await fsp.writeFile(
            nodePath.join(hugeDir, "SKILL.md"),
            '---\nname: "huge-bin-skill"\ndescription: "Too big"\n---\n# Huge\n',
            "utf8",
          );
          const hugeBytes = new Uint8Array(210 * 1024);
          hugeBytes[0] = 0x89;
          hugeBytes[1] = 0x00;
          hugeBytes[2] = 0xff;
          await fsp.writeFile(nodePath.join(hugeDir, "video.bin"), hugeBytes);

          const skillCountBefore = fakeNotion.skills.size;
          await expect(runWithFake(createNewSkillCommand({ dir: hugeDir }))).rejects.toThrow(
            /exceeds the 200 KB inline Notion limit/,
          );
          expect(fakeNotion.skills.size).toBe(skillCountBefore);
        }
      });
    },
  );

  test.concurrent(
    "11. Visibility (always | discoverable | manual), auto-synthesized skill-catalog router, static manifest.json, and status governance report",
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
          const exportDir = nodePath.join(tmpRoot, "vis-export");
          await runWithFake(
            initLibraryCommand({
              rootPageId: TEST_LIBRARY_ID,
              exportDirs: [exportDir],
            }),
          );

          // 1) Create an `always` skill, two `discoverable` skills (one strategy router + one ops skill with Requires), and one `manual` skill
          const makeLocal = async (sub: string, name: string, desc: string) => {
            const d = nodePath.join(tmpRoot, sub);
            await fsp.mkdir(d, { recursive: true });
            await fsp.writeFile(
              nodePath.join(d, "SKILL.md"),
              `---\nname: "${name}"\ndescription: "${desc}"\n---\n\n# ${name}\n`,
              "utf8",
            );
            return d;
          };

          const dirAlways = await makeLocal("v-always", "core-always", "Always loaded daily skill");
          const dirRouter = await makeLocal(
            "v-router",
            "lark-domain-router",
            "Strategy router for Lark",
          );
          const dirDisc = await makeLocal("v-disc", "lark-sheet-helper", "Spreadsheet specialist");
          const dirManual = await makeLocal(
            "v-manual",
            "obscure-game-shader",
            "Rare manual-only skill",
          );

          await runWithFake(createNewSkillCommand({ dir: dirAlways, visibility: "always" }));
          await runWithFake(
            createNewSkillCommand({
              dir: dirRouter,
              visibility: "discoverable",
              scenes: ["collab"],
            }),
          );
          await runWithFake(
            createNewSkillCommand({
              dir: dirDisc,
              visibility: "discoverable",
              scenes: ["collab"],
            }),
          );
          await runWithFake(
            setSkillMetaCommand({
              name: "lark-sheet-helper",
              requireNames: ["core-always"],
            }),
          );
          await runWithFake(
            createNewSkillCommand({
              dir: dirManual,
              visibility: "manual",
              scenes: ["gamedev"],
            }),
          );

          // 2) Export dir must contain ONLY `core-always` + auto-synthesized `skill-catalog` (NOT individual discoverable/manual symlinks!)
          const exported = (await fsp.readdir(exportDir)).sort();
          expect(exported).toEqual(["core-always", "skill-catalog"]);

          const byNameDir = nodePath.join(homeDir, "by-name");
          const catalogMain = await fsp.readFile(
            nodePath.join(exportDir, "skill-catalog", "SKILL.md"),
            "utf8",
          );
          expect(catalogMain).toContain(
            `On-demand index of 2 specialized skills by scene; skill files live at ${byNameDir}/<name>/SKILL.md. Read ONLY when top-level skills do not cover a specialized workflow or tool; skip for routine coding/Q&A, or use skill_find directly if available.`,
          );
          expect(catalogMain).toContain(
            "To search all skills (including manual skills) or materialize on demand, run `",
          );
          expect(catalogMain).toContain(
            `Open the matching scene file below, then read \`${byNameDir}/<name>/SKILL.md\`.`,
          );
          expect(catalogMain).toContain(
            "- `references/collab.md` (2): lark-domain-router, lark-sheet-helper",
          );
          expect(catalogMain).not.toContain("obscure-game-shader"); // manual stays out of router noise!

          const collabRef = await fsp.readFile(
            nodePath.join(exportDir, "skill-catalog", "references", "collab.md"),
            "utf8",
          );
          expect(collabRef).toContain(
            `# collab (2)\nLoad a skill by reading \`${byNameDir}/<name>/SKILL.md\`.`,
          );
          // Strategy router sorted first, compact single-line format, zero UUID/SHA256/CLI noise
          expect(collabRef.indexOf("lark-domain-router")).toBeLessThan(
            collabRef.indexOf("lark-sheet-helper"),
          );
          expect(collabRef).toContain(
            "- **lark-sheet-helper**: Spreadsheet specialist *(requires: core-always)*",
          );
          expect(collabRef).not.toContain("Entry:");
          expect(collabRef).not.toContain("ntn-skills load");
          expect(collabRef).not.toMatch(/[0-9a-f]{64}/);

          // Verify by-name symlinks for materialized enabled skills
          expect((await fsp.readdir(byNameDir)).sort()).toEqual([
            "core-always",
            "lark-domain-router",
            "lark-sheet-helper",
          ]);
          expect(
            await fsp.readFile(nodePath.join(byNameDir, "lark-sheet-helper", "SKILL.md"), "utf8"),
          ).toContain("# lark-sheet-helper");

          // 3) Static manifest.json written cleanly with exact visibility & router metadata
          const manifestPath = nodePath.join(homeDir, "manifest.json");
          const manifest = JSON.parse(await fsp.readFile(manifestPath, "utf8"));
          expect(manifest.schemaVersion).toBe(2);
          expect(manifest.counts).toEqual({
            total: 4,
            always: 1,
            discoverable: 2,
            manual: 1,
          });
          expect(manifest.exports[0]?.routerSkill).toBe("skill-catalog");

          // 4) On-demand load records usage telemetry, populates by-name link, and `statusCommand` surfaces drafts + hot loads
          await runWithFake(loadSkillCommand({ name: "obscure-game-shader" }));
          await runWithFake(loadSkillCommand({ name: "obscure-game-shader" }));
          expect((await fsp.readdir(byNameDir)).sort()).toEqual([
            "core-always",
            "lark-domain-router",
            "lark-sheet-helper",
            "obscure-game-shader",
          ]);

          // Stale/broken symlinks and disabled skills in by-name are directly unlinked on sync
          await fsp.symlink(
            nodePath.join(tmpRoot, "missing-store-target"),
            nodePath.join(byNameDir, "dangling-stale-skill"),
          );
          await runWithFake(setSkillMetaCommand({ name: "lark-sheet-helper", enable: false }));
          expect((await fsp.readdir(byNameDir)).sort()).toEqual([
            "core-always",
            "lark-domain-router",
            "obscure-game-shader",
          ]);
          await runWithFake(setSkillMetaCommand({ name: "lark-sheet-helper", enable: true }));
          const st = await runWithFake(statusCommand({ days: 7 }));
          expect(st.counts).toEqual({
            sources: 0,
            totalEnabled: 4,
            always: 1,
            discoverable: 2,
            manual: 1,
            native: 4,
            upstream: 0,
          });
          expect(st.drafts.total).toBe(0);
          expect(st.topOnDemandLoads[0]?.skillName).toBe("obscure-game-shader");
          expect(st.topOnDemandLoads[0]?.loads).toBe(2);
          expect(st.topOnDemandLoads[0]?.visibility).toBe("manual");

          // Multi-word tokenized search & space/hyphen slug normalization on load
          const dirSpaced = await makeLocal(
            "v-spaced",
            "Github Cicd Bootstrap",
            "Bootstrap GitHub Actions CI, tag-driven release scripts, and npm Trusted Publishing for new repositories.",
          );
          await runWithFake(
            createNewSkillCommand({
              dir: dirSpaced,
              name: "Github Cicd Bootstrap",
              visibility: "discoverable",
              scenes: ["coding", "ops"],
            }),
          );
          const multiHit = await runWithFake(
            findSkillsCommand({
              query: "npm OIDC Trusted Publishing GitHub Actions CI tag release TypeScript CLI",
            }),
          );
          expect(multiHit[0]?.name).toBe("github-cicd-bootstrap");
          const slugLoaded = await runWithFake(loadSkillCommand({ name: "github-cicd-bootstrap" }));
          expect(slugLoaded.entry.name).toBe("github-cicd-bootstrap");
        }
      });
    },
  );

  test.concurrent(
    "17. Cold-sync fault isolation skips broken upstream source without blocking healthy skills, listSources works on cold catalog, and Tailscale/LAN URLs bypass proxy",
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
          // 17a. Proxy bypass classifier for Tailscale / LAN vs public GitHub
          const magicDnsSuffix = [".ts", ".net"].join("");
          expect(
            shouldBypassProxyForUrl(`https://git.example${magicDnsSuffix}/acme/workos.git`),
          ).toBe(true);
          expect(shouldBypassProxyForUrl("http://100.88.12.34:8080/repo.git")).toBe(true);
          expect(shouldBypassProxyForUrl("http://192.168.1.50/git/skills.git")).toBe(true);
          expect(shouldBypassProxyForUrl("git@lan-box:acme/skills.git")).toBe(true);
          expect(shouldBypassProxyForUrl("https://github.com/yoyooyooo/ntn-skills.git")).toBe(
            false,
          );

          // 17b. Bind library without initial sync (`noSync: true`), seed one healthy native skill + one broken upstream source
          await runWithFake(
            initLibraryCommand({
              rootPageId: TEST_LIBRARY_ID,
              exportDirs: [exportDir],
              noSync: true,
            }),
          );

          const healthyDir = nodePath.join(tmpRoot, "healthy-native");
          await fsp.mkdir(healthyDir, { recursive: true });
          await fsp.writeFile(
            nodePath.join(healthyDir, "SKILL.md"),
            "---\nname: healthy-native-skill\ndescription: Healthy skill\n---\n\n# Healthy\n",
          );
          await runWithFake(
            createNewSkillCommand({
              dir: healthyDir,
              visibility: "always",
              adopt: false,
            }),
          );

          // Seed a broken Source pointing to a nonexistent commit SHA + an `always` skill bound to it
          const binding = fakeNotion.bindings.get(TEST_LIBRARY_ID)!;
          const brokenSrc = await Effect.runPromise(
            fakeNotion.toService().createSourcePage({
              libraryId: TEST_LIBRARY_ID,
              sourcesDs: binding.sources_ds,
              name: "broken-upstream",
              repoUrl: "https://github.com/acme/missing-repo.git",
              ref: "main",
              pinnedCommit: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
              policy: "track",
              enabled: true,
            }),
          );
          await Effect.runPromise(
            fakeNotion.toService().createSkillPage({
              libraryId: TEST_LIBRARY_ID,
              skillsDs: binding.skills_ds,
              name: "broken-up-skill",
              description: "Skill on broken commit",
              enabled: true,
              visibility: "always",
              profiles: ["default"],
              scenes: ["ops"],
              requiresIds: [],
              originSourceId: brokenSrc.id,
              sourcePath: "skills/broken-up-skill",
              customMain: false,
              revision: "rev-1",
              previewHash: "",
              markdownBody: "# Mirror",
            }),
          );

          // Wipe local catalog.json to simulate a brand-new cold machine encountering a broken upstream source!
          const paths = resolveStorePaths({ homeDir, configPath });
          await moveToSystemTrash(paths.catalogPath).catch(() => undefined);

          // listSourcesCommand succeeds immediately on a cold catalog WITHOUT materializing the broken upstream skill!
          const listedSources = await runWithFake(listSourcesCommand());
          expect(listedSources.map((s) => s.name)).toContain("broken-upstream");

          // Full cold sync isolates the broken upstream skill into `warnings` while materializing & exporting `healthy-native-skill`!
          const syncRep = await runWithFake(syncCommand({ full: true }));
          expect(syncRep.warnings.some((w) => w.includes("broken-up-skill"))).toBe(true);
          expect(
            (await fsp.lstat(nodePath.join(exportDir, "healthy-native-skill"))).isSymbolicLink(),
          ).toBe(true);
          expect(
            await fsp
              .lstat(nodePath.join(exportDir, "broken-up-skill"))
              .then(() => true)
              .catch(() => false),
          ).toBe(false);
        }
      });
    },
  );

  test.concurrent(
    "23. markdownToBlocks preserves nested list hierarchy (2-level Notion cap), concurrent sibling has_children prefetch keeps deterministic order, and sync skips redundant GET /v1/pages",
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
          // 1. Ordered list with indented unordered sub-items roundtrips cleanly without resetting numbering
          const orderedWithSub = ["1. default", "  - sub a", "  - sub b", "2. second"].join("\n");
          const blocks = markdownToBlocks(orderedWithSub);
          expect(blocks.length).toBe(2);
          expect(blocks[0]!.type).toBe("numbered_list_item");
          expect(blocks[0]!.numbered_list_item.children?.length).toBe(2);
          expect(blocks[0]!.numbered_list_item.children[0].type).toBe("bulleted_list_item");
          expect(blocks[1]!.type).toBe("numbered_list_item");
          expect(blocks[1]!.numbered_list_item.children).toBeUndefined();

          const roundtrippedOrdered = await renderBlocksToMarkdown(blocks, async () => []);
          expect(roundtrippedOrdered).toBe(
            ["1. default", "   - sub a", "   - sub b", "2. second"].join("\n"),
          );

          // 2. Unordered parent preserves exact 2-space indent; >2-level input safely flattens into level-1 children (Notion API 2-level cap)
          const deepNested = [
            "- top item",
            "  - child a",
            "    - grand a1",
            "\t- tabbed child b",
            "- next top",
          ].join("\n");
          const deepBlocks = markdownToBlocks(deepNested);
          expect(deepBlocks.length).toBe(2);
          expect(deepBlocks[0]!.bulleted_list_item.children?.length).toBe(3);
          for (const child of deepBlocks[0]!.bulleted_list_item.children) {
            expect(child[child.type]?.children).toBeUndefined();
          }
          const roundtrippedDeep = await renderBlocksToMarkdown(deepBlocks, async () => []);
          expect(roundtrippedDeep).toBe(
            ["- top item", "  - child a", "  - grand a1", "  - tabbed child b", "- next top"].join(
              "\n",
            ),
          );

          // 3. Concurrent sibling has_children prefetch runs in parallel (<=4) and preserves exact original order
          const siblingTopBlocks = Array.from({ length: 6 }, (_, idx) => ({
            id: `item-${idx}`,
            type: "numbered_list_item",
            has_children: true,
            numbered_list_item: { rich_text: [{ type: "text", plain_text: `Parent ${idx + 1}` }] },
          }));
          let activeFetches = 0;
          let peakConcurrency = 0;
          const renderedConcurrent = await renderBlocksToMarkdown(
            siblingTopBlocks,
            async (blockId) => {
              activeFetches++;
              peakConcurrency = Math.max(peakConcurrency, activeFetches);
              const idx = Number(blockId.replace("item-", ""));
              for (let hop = 0; hop < 6 - idx; hop++) {
                await Promise.resolve();
              }
              activeFetches--;
              return [
                {
                  id: `child-${idx}`,
                  type: "bulleted_list_item",
                  has_children: false,
                  bulleted_list_item: {
                    rich_text: [{ type: "text", plain_text: `Sub ${idx + 1}` }],
                  },
                },
              ];
            },
          );
          expect(peakConcurrency).toBeGreaterThan(1);
          expect(peakConcurrency).toBeLessThanOrEqual(4);
          expect(renderedConcurrent).toBe(
            Array.from(
              { length: 6 },
              (_, idx) => `${idx + 1}. Parent ${idx + 1}\n   - Sub ${idx + 1}`,
            ).join("\n"),
          );

          // 4. readSkillBody({ skipPageMeta: true }) skips GET /v1/pages/<id> while default still fetches page metadata
          const requestedUrls: string[] = [];
          const notionSvc = makeNotionServiceFromTransport({
            requestJson: async (method, urlPath) => {
              requestedUrls.push(`${method} ${urlPath}`);
              if (urlPath.startsWith("/v1/pages/")) {
                return { last_edited_time: "2026-12-02T10:00:00.000Z" };
              }
              return {
                results: [
                  {
                    id: "blk-1",
                    type: "paragraph",
                    has_children: false,
                    paragraph: { rich_text: [{ type: "text", plain_text: "Hello body" }] },
                  },
                ],
                has_more: false,
                next_cursor: null,
              };
            },
          });

          const pageId = "00000000-0000-4000-8000-000000000777";
          const skippedRes = await Effect.runPromise(
            notionSvc.readSkillBody(pageId, { skipPageMeta: true }),
          );
          expect(skippedRes.rawMarkdown).toBe("Hello body");
          expect(requestedUrls).toEqual([`GET /v1/blocks/${pageId}/children?page_size=100`]);

          requestedUrls.length = 0;
          const fullRes = await Effect.runPromise(notionSvc.readSkillBody(pageId));
          expect(fullRes.lastEditedTime).toBe("2026-12-02T10:00:00.000Z");
          expect(requestedUrls.some((u) => u === `GET /v1/pages/${pageId}`)).toBe(true);

          // 5. syncCommand uses skipPageMeta: true when refreshing skill bodies
          await runWithFake(
            initLibraryCommand({ rootPageId: TEST_LIBRARY_ID, addDefaultExports: false }),
          );
          const seedDir = nodePath.join(tmpRoot, "seed-23");
          await fsp.mkdir(seedDir, { recursive: true });
          await fsp.writeFile(
            nodePath.join(seedDir, "SKILL.md"),
            '---\nname: "skip-meta-check"\ndescription: "Test skipPageMeta"\n---\n\n# Body\n',
          );
          await runWithFake(
            createNewSkillCommand({ dir: seedDir, visibility: "always", adopt: false }),
          );
          fakeNotion.readSkillBodyCalls.length = 0;
          fakeNotion.clockMs += 180_000;
          for (const [id, sk] of fakeNotion.skills.entries()) {
            fakeNotion.skills.set(id, { ...sk, lastEditedTime: fakeNotion.minuteTruncatedIso() });
          }
          await runWithFake(syncCommand({ dedupeWindowMs: 0 }));
          expect(fakeNotion.readSkillBodyCalls.length).toBeGreaterThan(0);
          expect(fakeNotion.readSkillBodyCalls.every((c) => c.skipPageMeta === true)).toBe(true);
        }
      });
    },
  );

  test.concurrent(
    "24. syncCommand isolates per-entry export conflicts without blocking catalog, by-name, manifest, MCP, or healthy exports",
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
          await fsp.mkdir(nodePath.dirname(configPath), { recursive: true });
          await fsp.writeFile(
            nodePath.join(nodePath.dirname(configPath), "credentials.env"),
            "NOTION_TOKEN=ntn_test_token\n",
            { mode: 0o600 },
          );

          await runWithFake(
            initLibraryCommand({
              rootPageId: TEST_LIBRARY_ID,
              exportDirs: [exportDir],
            }),
          );

          // Seed an initially exported managed `stale-always` skill so we also verify stale reap still runs alongside conflicts
          const seedStaleDir = nodePath.join(tmpRoot, "seed-stale-always");
          await fsp.mkdir(seedStaleDir, { recursive: true });
          await fsp.writeFile(
            nodePath.join(seedStaleDir, "SKILL.md"),
            '---\nname: "stale-always"\ndescription: "Previously exported managed skill"\n---\n\n# Stale Always\n',
            "utf8",
          );
          const createdStale = await runWithFake(
            createNewSkillCommand({ dir: seedStaleDir, visibility: "always", adopt: false }),
          );
          expect((await fsp.lstat(nodePath.join(exportDir, "stale-always"))).isSymbolicLink()).toBe(
            true,
          );

          // Pre-seed two non-managed conflicting entries in exportDir:
          // 1) external non-managed symlink (`acme-kit -> <external>`)
          // 2) non-managed plain directory (`infra-deploy/SKILL.md`, no .ntn-managed-copy.json)
          const externalAcmeKitDir = nodePath.join(tmpRoot, "external-acme-kit");
          await fsp.mkdir(externalAcmeKitDir, { recursive: true });
          const externalAgentKitBody = "# External Agent Kit (Untouched)\n";
          await fsp.writeFile(
            nodePath.join(externalAcmeKitDir, "SKILL.md"),
            externalAgentKitBody,
            "utf8",
          );
          const conflictSymlinkPath = nodePath.join(exportDir, "acme-kit");
          await fsp.symlink(externalAcmeKitDir, conflictSymlinkPath);

          const conflictDirPath = nodePath.join(exportDir, "infra-deploy");
          await fsp.mkdir(conflictDirPath, { recursive: true });
          const conflictDirBody = "# Local Unmanaged Infra Deploy (Untouched)\n";
          await fsp.writeFile(nodePath.join(conflictDirPath, "SKILL.md"), conflictDirBody, "utf8");

          // Advance Notion server clock and stage remote changes directly in FakeNotionBackend:
          // - Demote `stale-always` -> discoverable (should be reaped from exportDir)
          // - Add conflicting `always` skills (`acme-kit`, `infra-deploy`)
          // - Add healthy `always` skill (`healthy-always`)
          // - Add new `discoverable` skill (`new-skill`)
          fakeNotion.clockMs += 180_000;
          const editedIso = fakeNotion.minuteTruncatedIso();
          const prevStale = fakeNotion.skills.get(createdStale.skillId)!;
          fakeNotion.skills.set(createdStale.skillId, {
            ...prevStale,
            visibility: "discoverable",
            defaultContext: false,
            lastEditedTime: editedIso,
          });

          const addRemoteSkill = (args: {
            name: string;
            description: string;
            visibility: "always" | "discoverable";
            scenes?: string[];
            body: string;
          }) => {
            const id = fakeNotion.nextId();
            const rec: SkillRecord = {
              id,
              name: args.name,
              description: args.description,
              enabled: true,
              visibility: args.visibility,
              defaultContext: args.visibility === "always",
              profiles: ["default"],
              scenes: args.scenes ?? [],
              originSourceId: null,
              sourcePath: "",
              customMain: false,
              requiresIds: [],
              revision: "r1",
              previewHash: "",
              lastEditedTime: editedIso,
            };
            fakeNotion.skills.set(id, rec);
            fakeNotion.skillBodies.set(id, {
              rawMarkdown: args.body,
              upstreamFilesMarkdown: null,
              upstreamPageId: null,
              lastEditedTime: editedIso,
            });
            return rec;
          };

          addRemoteSkill({
            name: "acme-kit",
            description: "Notion acme-kit conflicting with external symlink",
            visibility: "always",
            body: "# Notion Agent Kit\n",
          });
          addRemoteSkill({
            name: "infra-deploy",
            description: "Notion infra-deploy conflicting with unmanaged directory",
            visibility: "always",
            body: "# Notion Infra Deploy\n",
          });
          addRemoteSkill({
            name: "healthy-always",
            description: "Healthy always skill without conflict",
            visibility: "always",
            body: "# Healthy Always\n",
          });
          addRemoteSkill({
            name: "new-skill",
            description: "Fresh discoverable skill for MCP and catalog",
            visibility: "discoverable",
            scenes: ["ops"],
            body: "# New Discoverable Skill Body\n",
          });

          // 1. syncCommand MUST succeed without throwing ConflictError
          const syncReport = await runWithFake(syncCommand({ dedupeWindowMs: 0 }));
          expect(syncReport.coalesced).toBe(false);
          expect(syncReport.pulled.added).toEqual([
            "acme-kit",
            "healthy-always",
            "infra-deploy",
            "new-skill",
          ]);

          // 2. catalog.json, by-name/, manifest.json are all committed & updated; find/load find `new-skill` immediately
          const store = makeStoreService({ homeDir, configPath });
          const catalog = await Effect.runPromise(store.readCatalog());
          expect(catalog.entries.some((e) => e.name === "new-skill")).toBe(true);
          expect(catalog.entries.some((e) => e.name === "healthy-always")).toBe(true);

          const manifest = JSON.parse(await fsp.readFile(store.paths.manifestPath, "utf8")) as {
            skills: Array<{ name: string }>;
          };
          expect(manifest.skills.some((s) => s.name === "new-skill")).toBe(true);
          expect(manifest.skills.some((s) => s.name === "healthy-always")).toBe(true);

          const byNameNewSkillMd = await fsp.readFile(
            nodePath.join(store.paths.byNameRoot, "new-skill", "SKILL.md"),
            "utf8",
          );
          expect(byNameNewSkillMd).toContain("# New Discoverable Skill Body");

          const foundNew = await runWithFake(findSkillsCommand({ query: "new-skill" }));
          expect(foundNew.map((e) => e.name)).toContain("new-skill");
          const loadedNew = await runWithFake(loadSkillCommand({ name: "new-skill" }));
          expect(loadedNew.skillMarkdown).toContain("# New Discoverable Skill Body");

          // 3. Non-conflicting `healthy-always` and `skill-catalog` exported; stale managed `stale-always` reaped
          const exportNames = (await fsp.readdir(exportDir)).sort();
          expect(exportNames).toEqual([
            "acme-kit",
            "healthy-always",
            "infra-deploy",
            "skill-catalog",
          ]);
          expect(
            (await fsp.lstat(nodePath.join(exportDir, "healthy-always"))).isSymbolicLink(),
          ).toBe(true);
          expect(
            await fsp.readFile(nodePath.join(exportDir, "healthy-always", "SKILL.md"), "utf8"),
          ).toContain("# Healthy Always");
          expect(
            (await fsp.lstat(nodePath.join(exportDir, "skill-catalog"))).isSymbolicLink(),
          ).toBe(true);
          expect(
            await fsp.readFile(
              nodePath.join(exportDir, "skill-catalog", "references", "ops.md"),
              "utf8",
            ),
          ).toContain("new-skill");
          expect(
            await fsp.lstat(nodePath.join(exportDir, "stale-always")).catch(() => null),
          ).toBeNull();

          // 4. Both non-managed conflicting entries remain completely untouched (0 overwrite)
          expect((await fsp.lstat(conflictSymlinkPath)).isSymbolicLink()).toBe(true);
          expect(await fsp.readlink(conflictSymlinkPath)).toBe(externalAcmeKitDir);
          expect(await fsp.readFile(nodePath.join(externalAcmeKitDir, "SKILL.md"), "utf8")).toBe(
            externalAgentKitBody,
          );

          expect((await fsp.lstat(conflictDirPath)).isDirectory()).toBe(true);
          expect(
            await fsp
              .stat(nodePath.join(conflictDirPath, ".ntn-managed-copy.json"))
              .catch(() => null),
          ).toBeNull();
          expect(await fsp.readFile(nodePath.join(conflictDirPath, "SKILL.md"), "utf8")).toBe(
            conflictDirBody,
          );

          // 5. SyncReport.warnings clearly reports both skipped conflicts with paths and details
          const symlinkWarn = syncReport.warnings.find(
            (w) => w.includes("acme-kit") && w.includes("non-managed symlink"),
          );
          const dirWarn = syncReport.warnings.find(
            (w) => w.includes("infra-deploy") && w.includes("non-managed directory"),
          );
          expect(symlinkWarn).toBeDefined();
          expect(symlinkWarn).toContain(conflictSymlinkPath);
          expect(symlinkWarn).toContain(externalAcmeKitDir);
          expect(dirWarn).toBeDefined();
          expect(dirWarn).toContain(conflictDirPath);

          // 6. doctorCommand still reports `warn` on the export directory exposing both unmanaged entries
          const doctorReport = await runWithFake(doctorCommand({}));
          expect(doctorReport.ok).toBe(true);
          const expCheck = doctorReport.checks.find((c) => c.name === `export:${exportDir}`);
          expect(expCheck?.status).toBe("warn");
          expect(expCheck?.detail).toContain("acme-kit");
          expect(expCheck?.detail).toContain("infra-deploy");

          // 7. publishExportTarget keeps strict default ("error") while returning structured skippedConflicts in "skip" mode
          const alwaysEntries = catalog.entries.filter((e) => e.visibility === "always");
          const defaultConflict = await Effect.runPromise(
            publishExportTarget({
              target: { dir: exportDir, mode: "symlink" },
              selectedEntries: alwaysEntries,
              storeRoot: store.paths.storeRoot,
            }).pipe(Effect.flip),
          );
          expect((defaultConflict as ConflictError)._tag).toBe("ConflictError");
          expect((defaultConflict as ConflictError).kind).toBe("foreign_target");

          const skippedResult = await Effect.runPromise(
            publishExportTarget({
              target: { dir: exportDir, mode: "symlink" },
              selectedEntries: alwaysEntries,
              storeRoot: store.paths.storeRoot,
              onConflict: "skip",
            }),
          );
          expect(skippedResult.skippedConflicts.map((c) => `${c.name}:${c.kind}`).sort()).toEqual([
            "acme-kit:foreign_symlink",
            "infra-deploy:foreign_directory",
          ]);
          expect(skippedResult.warnings).toHaveLength(2);
          expect(skippedResult.exportedDirs).toEqual([nodePath.join(exportDir, "healthy-always")]);
        }
      });
    },
  );

  test.concurrent(
    "25. stale mainHashCache eviction after remote previewHash/revision update, settled=false finalization outside delta window, and real web-edit preservation across metadata edits",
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

          const repoUrl = "https://github.com/acme/cache-state-skills";
          const commit1 = "a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1";
          const skillMd1 = [
            "---",
            "name: alpha-preview",
            "description: Alpha upstream preview skill",
            "---",
            "",
            "# Alpha v1",
          ].join("\n");
          const otherSkillMd = [
            "---",
            "name: beta-preview",
            "description: Beta upstream preview skill",
            "---",
            "",
            "# Beta v1",
          ].join("\n");
          const enc = (t: string) => new TextEncoder().encode(t);
          fakeUpstream.setRepo(repoUrl, "main", commit1, [
            { path: "skills/alpha-preview/SKILL.md", bytes: enc(skillMd1), executable: false },
            { path: "skills/beta-preview/SKILL.md", bytes: enc(otherSkillMd), executable: false },
          ]);

          await runWithFake(addSourceCommand({ repoUrl, name: "CacheStateRepo" }));
          await runWithFake(syncCommand({ dedupeWindowMs: 0, nowMs: fakeNotion.clockMs }));

          const alphaId = [...fakeNotion.skills.values()].find(
            (s) => s.name === "alpha-preview",
          )!.id;
          const betaId = [...fakeNotion.skills.values()].find((s) => s.name === "beta-preview")!.id;

          // 1) Simulate a web edit caught in the same minute (settled=false) -> drift warning emitted
          fakeNotion.clockMs += 180_000;
          const editTs1 = fakeNotion.minuteTruncatedIso();
          const prevAlphaBody = fakeNotion.skillBodies.get(alphaId)!;
          fakeNotion.skillBodies.set(alphaId, {
            ...prevAlphaBody,
            rawMarkdown: "# Unconsumed Web Edit v1",
            lastEditedTime: editTs1,
          });
          fakeNotion.skills.set(alphaId, {
            ...fakeNotion.skills.get(alphaId)!,
            lastEditedTime: editTs1,
          });

          const warnSync1 = await runWithFake(
            syncCommand({ dedupeWindowMs: 0, nowMs: fakeNotion.clockMs }),
          );
          expect(warnSync1.warnings.some((w) => w.includes("alpha-preview"))).toBe(true);
          const store = makeStoreService(resolveStorePaths({ homeDir, configPath }));
          const catAfterWarn1 = await Effect.runPromise(store.readCatalog());
          expect(catAfterWarn1.libraries[TEST_LIBRARY_ID]!.mainHashCache[alphaId]?.settled).toBe(
            false,
          );

          // 2) While drift still exists in Notion body, someone edits only Scenes metadata (metaUnchanged=false, previewHash unchanged):
          //    sync must recheck body and KEEP reporting genuine web drift!
          fakeNotion.clockMs += 180_000;
          const editTs2 = fakeNotion.minuteTruncatedIso();
          fakeNotion.skills.set(alphaId, {
            ...fakeNotion.skills.get(alphaId)!,
            scenes: ["ops"],
            lastEditedTime: editTs2,
          });
          const warnSync2 = await runWithFake(
            syncCommand({ dedupeWindowMs: 0, nowMs: fakeNotion.clockMs }),
          );
          expect(warnSync2.warnings.some((w) => w.includes("alpha-preview"))).toBe(true);

          // 3) Another machine runs reset-overlay / upstream apply updating body + previewHash + revision (metaUnchanged=false):
          //    local incremental sync MUST evict stale mainHashCache and report 0 false warnings (and 0 extra body fetches)!
          fakeNotion.clockMs += 180_000;
          const editTs3 = fakeNotion.minuteTruncatedIso();
          const cleanBodyV2 = "# Alpha v2 Clean";
          const cleanHashV2 = sha256Hex(cleanBodyV2);
          fakeNotion.skillBodies.set(alphaId, {
            ...prevAlphaBody,
            rawMarkdown: cleanBodyV2,
            lastEditedTime: editTs3,
          });
          fakeNotion.skills.set(alphaId, {
            ...fakeNotion.skills.get(alphaId)!,
            previewHash: cleanHashV2,
            revision: "rev-remote-reset-v2",
            lastEditedTime: editTs3,
          });

          fakeNotion.readSkillBodyCalls.length = 0;
          const cleanSync = await runWithFake(
            syncCommand({ dedupeWindowMs: 0, nowMs: fakeNotion.clockMs }),
          );
          expect(cleanSync.warnings).toEqual([]);
          expect(fakeNotion.readSkillBodyCalls.some((c) => c.skillPageId === alphaId)).toBe(false);
          const catClean = await Effect.runPromise(store.readCatalog());
          expect(catClean.libraries[TEST_LIBRARY_ID]!.mainHashCache[alphaId]).toBeUndefined();

          // 4) Legacy pre-existing catalog with stale mainHashCache (older lastEditedTime != sk.lastEditedTime, mismatched hash)
          //    when remote body already matches sk.previewHash -> both incremental and --full self-heal to 0 warnings!
          const poisonedCat = await Effect.runPromise(store.readCatalog());
          const poisonedLib = poisonedCat.libraries[TEST_LIBRARY_ID]!;
          await Effect.runPromise(
            store.writeCatalog({
              ...poisonedCat,
              libraries: {
                ...poisonedCat.libraries,
                [TEST_LIBRARY_ID]: {
                  ...poisonedLib,
                  mainHashCache: {
                    ...poisonedLib.mainHashCache,
                    [alphaId]: {
                      lastEditedTime: editTs1,
                      settled: false,
                      rawBody: "# Stale Old Cached Body",
                      rawBodySha256: sha256Hex("# Stale Old Cached Body"),
                      upstreamFilesPageId: null,
                    },
                  },
                },
              },
            }),
          );

          const healedSync = await runWithFake(
            syncCommand({ dedupeWindowMs: 0, nowMs: fakeNotion.clockMs + 180_000 }),
          );
          expect(healedSync.warnings).toEqual([]);
          const catHealed = await Effect.runPromise(store.readCatalog());
          expect(catHealed.libraries[TEST_LIBRARY_ID]!.mainHashCache[alphaId]?.lastEditedTime).toBe(
            editTs3,
          );
          expect(catHealed.libraries[TEST_LIBRARY_ID]!.mainHashCache[alphaId]?.settled).toBe(true);

          // 5) settled=false entry that ages out of watermark overlap window still finalizes once isMinuteSettled=true
          //    and catches a same-minute second edit!
          fakeNotion.clockMs += 180_000;
          const betaMinuteTs = fakeNotion.minuteTruncatedIso();
          const prevBetaBody = fakeNotion.skillBodies.get(betaId)!;
          // First edit inside betaMinuteTs happens to match previewHash (e.g. partial/noop touch) -> cached with settled=false
          fakeNotion.skills.set(betaId, {
            ...fakeNotion.skills.get(betaId)!,
            lastEditedTime: betaMinuteTs,
          });
          const betaSyncUnsettled = await runWithFake(
            syncCommand({ dedupeWindowMs: 0, nowMs: fakeNotion.clockMs }),
          );
          expect(betaSyncUnsettled.warnings).toEqual([]);
          const catBetaUnsettled = await Effect.runPromise(store.readCatalog());
          expect(catBetaUnsettled.libraries[TEST_LIBRARY_ID]!.mainHashCache[betaId]?.settled).toBe(
            false,
          );

          // Second edit in the SAME minute mutates beta's body (same minute-truncated lastEditedTime)
          fakeNotion.skillBodies.set(betaId, {
            ...prevBetaBody,
            rawMarkdown: "# Same-Minute Second Web Edit On Beta",
            lastEditedTime: betaMinuteTs,
          });

          // Advance clock by 10 minutes and touch alpha so watermark advances past beta's overlap window (beta NOT in delta!)
          fakeNotion.clockMs += 600_000;
          const farLaterTs = fakeNotion.minuteTruncatedIso();
          fakeNotion.skills.set(alphaId, {
            ...fakeNotion.skills.get(alphaId)!,
            scenes: ["ops", "coding"],
            lastEditedTime: farLaterTs,
          });
          const settledSync = await runWithFake(
            syncCommand({ dedupeWindowMs: 0, nowMs: fakeNotion.clockMs }),
          );
          expect(settledSync.warnings.some((w) => w.includes("beta-preview"))).toBe(true);
          const catBetaSettled = await Effect.runPromise(store.readCatalog());
          expect(catBetaSettled.libraries[TEST_LIBRARY_ID]!.mainHashCache[betaId]?.settled).toBe(
            true,
          );

          // Steady-state sync after settling makes 0 body reads for beta
          fakeNotion.readSkillBodyCalls.length = 0;
          const steadyAfterSettle = await runWithFake(
            syncCommand({ dedupeWindowMs: 0, nowMs: fakeNotion.clockMs + 60_000 }),
          );
          expect(steadyAfterSettle.warnings.some((w) => w.includes("beta-preview"))).toBe(true);
          expect(fakeNotion.readSkillBodyCalls.some((c) => c.skillPageId === betaId)).toBe(false);

          // Resetting overlay on beta clears drift cleanly on the spot
          await runWithFake(resetOverlayCommand({ name: "beta-preview", path: "SKILL.md" }));
          const afterReset = await runWithFake(
            syncCommand({ dedupeWindowMs: 0, nowMs: fakeNotion.clockMs + 120_000 }),
          );
          expect(afterReset.warnings).toEqual([]);
        }
      });
    },
  );

  test.concurrent(
    "28. sync --dry-run proves strictly zero disk writes while accurately reporting pulled, plannedMaterializations, plannedExports, plannedPrunes, localPending, and warnings",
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

          fakeNotion.clockMs = Date.now();
          const sKeep = seedFakeSkill({
            name: "dry-keep",
            description: "Will be updated remotely",
            visibility: "always",
            markdownBody: "# Keep v1\n",
          });
          const sRetire = seedFakeSkill({
            name: "dry-retire",
            description: "Will be disabled remotely",
            visibility: "always",
            markdownBody: "# Retire v1\n",
          });
          const sDisc = seedFakeSkill({
            name: "dry-disc",
            description: "Discoverable skill",
            visibility: "discoverable",
            markdownBody: "# Disc\n",
          });
          const sConflict = seedFakeSkill({
            name: "dry-conflict",
            description: "Will conflict with unmanaged foreign dir on export",
            visibility: "always",
            markdownBody: "# Conflict\n",
          });

          // Place a foreign unmanaged directory for dry-conflict BEFORE first sync, plus an unmanaged extra skill
          const foreignConflictDir = nodePath.join(exportDir, "dry-conflict");
          await fsp.mkdir(foreignConflictDir, { recursive: true });
          await fsp.writeFile(nodePath.join(foreignConflictDir, "SKILL.md"), "# Foreign\n", "utf8");

          const unmanagedDir = nodePath.join(exportDir, "local-unmanaged");
          await fsp.mkdir(unmanagedDir, { recursive: true });
          await fsp.writeFile(
            nodePath.join(unmanagedDir, "SKILL.md"),
            "---\nname: local-unmanaged\ndescription: Unmanaged\n---\n# Local\n",
            "utf8",
          );

          // Seed an uninitialized Notion Source (no pinnedCommit and no skills)
          seedFakeSource({
            name: "uninit-src",
            repoUrl: "https://github.com/example/uninit-src.git",
            ref: "main",
            pinnedCommit: "",
            policy: "track",
          });

          await runWithFake(syncCommand({ full: true, dedupeWindowMs: 0 }));

          // Open an unpushed edit workdir so localPending.openWorkdirs is non-empty
          const work = await runWithFake(editOrPullSkillCommand({ name: "dry-disc" }));
          expect(work.workdir).toBeTruthy();

          // Seed 4 historical store versions for dry-keep so the oldest (>14d) qualifies for plannedPrunes
          const paths = resolveStorePaths({ homeDir, configPath });
          const lib8 = TEST_LIBRARY_ID.replace(/-/g, "").slice(0, 8);
          const oldStoreBase = nodePath.join(paths.storeRoot, lib8, sKeep.id);
          const oldRevDir = nodePath.join(oldStoreBase, "0000000000000000oldrev1");
          await fsp.mkdir(oldRevDir, { recursive: true });
          const veryOldIso = new Date(Date.now() - 30 * 86_400_000).toISOString();
          await fsp.writeFile(
            nodePath.join(oldRevDir, ".ntn-manifest.json"),
            JSON.stringify({
              effectiveRev: "0000000000000000oldrev1",
              publishedAt: veryOldIso,
              files: [],
            }),
            "utf8",
          );
          for (const extraIdx of [2, 3, 4]) {
            const rdir = nodePath.join(oldStoreBase, `0000000000000000oldrev${extraIdx}`);
            await fsp.mkdir(rdir, { recursive: true });
            await fsp.writeFile(
              nodePath.join(rdir, ".ntn-manifest.json"),
              JSON.stringify({
                effectiveRev: `0000000000000000oldrev${extraIdx}`,
                publishedAt: new Date(Date.now() - extraIdx * 3_600_000).toISOString(),
                files: [],
              }),
              "utf8",
            );
          }

          // Mutate remote Notion state AFTER baseline sync: add 1, update 1, disable 1
          fakeNotion.clockMs = Date.now() + 180_000;
          seedFakeSkill({
            name: "dry-added",
            description: "Brand new remote skill",
            visibility: "always",
            markdownBody: "# Added\n",
          });
          mutateFakeSkill(sKeep.id, {
            markdownBody: "# Keep v2 updated remotely\n",
            revision: "rev-v2",
            lastEditedTime: new Date(Date.now() + 180_000).toISOString(),
          });
          mutateFakeSkill(sRetire.id, {
            enabled: false,
            lastEditedTime: new Date(Date.now() + 180_000).toISOString(),
          });
          expect(sDisc.id).toBeTruthy();
          expect(sConflict.id).toBeTruthy();

          // Snapshot every single file & mtime under homeDir and exportDir before sync --dry-run
          const snapshotTree = async (root: string): Promise<Record<string, string>> => {
            const out: Record<string, string> = {};
            const walk = async (cur: string, rel: string) => {
              const entries = await fsp.readdir(cur).catch(() => [] as string[]);
              for (const name of entries.sort()) {
                const full = nodePath.join(cur, name);
                const childRel = rel ? `${rel}/${name}` : name;
                const lst = await fsp.lstat(full);
                if (lst.isSymbolicLink()) {
                  out[childRel] = `L:${await fsp.readlink(full)}:${lst.mtimeMs}`;
                } else if (lst.isDirectory()) {
                  out[childRel] = `D:${lst.mtimeMs}`;
                  await walk(full, childRel);
                } else {
                  const bytes = await fsp.readFile(full);
                  out[childRel] = `F:${sha256Hex(bytes)}:${lst.mtimeMs}`;
                }
              }
            };
            await walk(root, "");
            return out;
          };

          const beforeHome = await snapshotTree(homeDir);
          const beforeExport = await snapshotTree(exportDir);

          const dryRep = await runWithFake(syncCommand({ dryRun: true, dedupeWindowMs: 0 }));

          const afterHome = await snapshotTree(homeDir);
          const afterExport = await snapshotTree(exportDir);

          // Hard invariant: strictly ZERO disk mutations (catalog, manifest, store, by-name, locks, exports untouched!)
          expect(afterHome).toEqual(beforeHome);
          expect(afterExport).toEqual(beforeExport);

          // Accurate dry-run report assertions
          expect(dryRep.dryRun).toBe(true);
          expect(dryRep.materializedCount).toBe(0);
          expect(dryRep.exportedCount).toBe(0);
          expect(dryRep.prunedCount).toBe(0);
          expect(dryRep.pulled.added).toEqual(["dry-added"]);
          expect(dryRep.pulled.updated).toEqual(["dry-keep"]);
          expect(dryRep.pulled.removed).toEqual(["dry-retire"]);
          expect(dryRep.catalogCount).toBe(4);
          expect(dryRep.visibilityCounts).toEqual({ always: 3, discoverable: 1, manual: 0 });
          expect(dryRep.plannedMaterializations).toContain("dry-added");
          expect(dryRep.plannedMaterializations).toContain("dry-keep");
          expect(dryRep.plannedPrunes?.some((p) => p.endsWith("0000000000000000oldrev1"))).toBe(
            true,
          );
          expect(dryRep.plannedExports?.length).toBe(1);

          const expPlan = dryRep.plannedExports![0]!;
          expect(expPlan.dest).toBe(exportDir);
          expect(expPlan.mode).toBe("symlink");
          expect(expPlan.wouldWrite).toContain("dry-added");
          expect(expPlan.wouldWrite).toContain("dry-keep");
          expect(expPlan.wouldRemove).toEqual(["dry-retire"]);
          expect(
            expPlan.wouldSkipConflicts.some(
              (c) => c.name === "dry-conflict" && c.kind === "foreign_directory",
            ),
          ).toBe(true);
          expect(expPlan.routerIncluded).toBe(true);
          expect(expPlan.totalSkills).toBe(3); // dry-added, dry-keep, skill-catalog (dry-conflict skipped)

          expect(dryRep.localPending.openWorkdirs.map((w) => w.skillName)).toEqual(["dry-disc"]);
          expect(dryRep.localPending.unmanagedLocalSkills.map((u) => u.name)).toContain(
            "local-unmanaged",
          );
          expect(dryRep.localPending.uninitializedSources).toEqual(["uninit-src"]);
          expect(dryRep.warnings.some((w) => w.includes("dry-conflict"))).toBe(true);
        }
      });
    },
  );

  test.concurrent(
    "33. slug canonicalization, doctor non-slug warning, materialized Requires hints, and compact formatLoadedSkillBlock",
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
          expect(resolveCanonicalSkillName("Astra commit-range review", "fallback")).toBe(
            "astra-commit-range-review",
          );
          expect(resolveCanonicalSkillName("得到大脑（Get笔记）", "getnote")).toBe("getnote");
          expect(resolveCanonicalSkillName("纯中文标题", "纯中文目录")).toBe("");

          await runWithFake(
            initLibraryCommand({
              rootPageId: TEST_LIBRARY_ID,
              exportDirs: [exportDir],
            }),
          );

          // Reject pure non-ASCII skill name without explicit English --name
          const cnDir = nodePath.join(tmpRoot, "纯中文草稿");
          await fsp.mkdir(cnDir, { recursive: true });
          await fsp.writeFile(
            nodePath.join(cnDir, "SKILL.md"),
            '---\nname: "纯中文草稿"\ndescription: "测试纯中文拦截"\n---\n\n# 中文正文\n',
          );
          await expect(
            runWithFake(
              createNewSkillCommand({ dir: cnDir, visibility: "discoverable", adopt: false }),
            ),
          ).rejects.toThrow(/slug/i);

          // Succeeds when explicit --name <slug> is given
          const createdCn = await runWithFake(
            createNewSkillCommand({
              dir: cnDir,
              name: "team-weekly-report",
              visibility: "discoverable",
              scenes: ["collab"],
              adopt: false,
            }),
          );
          expect(createdCn.name).toBe("team-weekly-report");

          // Create dependency + consumer with long routing description, verify materialized SKILL.md & formatLoadedSkillBlock
          const depDir = nodePath.join(tmpRoot, "dep-tool");
          await fsp.mkdir(depDir, { recursive: true });
          await fsp.writeFile(
            nodePath.join(depDir, "SKILL.md"),
            '---\nname: "dep-tool"\ndescription: "Base CLI helper"\n---\n\n# Dep Tool\n',
          );
          await runWithFake(
            createNewSkillCommand({ dir: depDir, visibility: "manual", adopt: false }),
          );

          const mainDir = nodePath.join(tmpRoot, "use-dep");
          await fsp.mkdir(mainDir, { recursive: true });
          const veryLongDesc = `${"Trigger on many keywords and long routing guidance. ".repeat(6)}Final sentence.`;
          await fsp.writeFile(
            nodePath.join(mainDir, "SKILL.md"),
            `---\nname: "Use Dep"\ndescription: ${JSON.stringify(veryLongDesc)}\ndisable-model-invocation: false\n---\n\n# Use Dep Execution Guide\nRun dep-tool.\n`,
          );
          const createdMain = await runWithFake(
            createNewSkillCommand({
              dir: mainDir,
              visibility: "always",
              scenes: ["ops", "coding", "research", "design"],
              adopt: false,
            }),
          );
          expect(createdMain.name).toBe("use-dep");
          await runWithFake(
            setSkillMetaCommand({ names: ["use-dep"], requireNames: ["dep-tool"] }),
          );

          // Simulate someone editing Skills.Name in Notion UI back to spaces/uppercase -> consumer export still uses safe slug & doctor warns!
          const skRec = fakeNotion.skills.get(createdMain.skillId)!;
          fakeNotion.skills.set(createdMain.skillId, {
            ...skRec,
            name: "Use Dep With Spaces",
            lastEditedTime: new Date(Date.now() + 60_000).toISOString(),
          });
          await runWithFake(syncCommand({ full: true, dedupeWindowMs: 0 }));

          const exportedItems = (await fsp.readdir(exportDir)).sort();
          expect(exportedItems).toContain("use-dep-with-spaces");
          expect(exportedItems).not.toContain("Use Dep With Spaces");

          const matMd = await fsp.readFile(
            nodePath.join(exportDir, "use-dep-with-spaces", "SKILL.md"),
            "utf8",
          );
          expect(matMd).toContain('name: "use-dep-with-spaces"');
          expect(matMd).toContain("Requires: dep-tool=");

          const docRep = await runWithFake(doctorCommand({}));
          const nameCheck = docRep.checks.find((c) => c.name === "skill_names");
          expect(nameCheck?.status).toBe("warn");
          expect(nameCheck?.detail).toContain("Use Dep With Spaces");

          // formatLoadedSkillBlock strips routing name/description frontmatter, deduplicates Requires, and omits duplicate location attribute
          const block = formatLoadedSkillBlock({
            name: "use-dep",
            dir: "/store/use-dep",
            markdown: matMd,
            requiresPaths: { "dep-tool": "/store/dep-tool" },
          });
          expect(block).toContain('<skill name="use-dep" path="/store/use-dep">');
          expect(block).not.toContain("location=");
          expect(block).not.toContain("Trigger on many keywords");
          expect(block).toContain("disable-model-invocation: false");
          expect(block.match(/Requires:/g)?.length).toBe(1);
          expect(block).toContain("# Use Dep Execution Guide");
        }
      });
    },
  );

  test.concurrent(
    "38. legacy catalog.json with deprecated kind fields decodes seamlessly after upgrade",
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
          const dirLegacy = nodePath.join(tmpRoot, "v-legacy-kind");
          await fsp.mkdir(dirLegacy, { recursive: true });
          await fsp.writeFile(
            nodePath.join(dirLegacy, "SKILL.md"),
            '---\nname: "legacy-kind-skill"\ndescription: "Legacy catalog test"\n---\n\n# legacy-kind-skill\n',
            "utf8",
          );
          await runWithFake(createNewSkillCommand({ dir: dirLegacy, visibility: "discoverable" }));

          const catalogPath = nodePath.join(homeDir, "catalog.json");
          const rawCat = JSON.parse(await fsp.readFile(catalogPath, "utf8"));
          for (const entry of rawCat.entries) {
            entry.kind = "router";
          }
          for (const lib of Object.values(rawCat.libraries) as any[]) {
            for (const sk of Object.values(lib.skills) as any[]) {
              sk.kind = "router";
            }
          }
          await fsp.writeFile(catalogPath, JSON.stringify(rawCat, null, 2), "utf8");

          const found = await runWithFake(findSkillsCommand({ query: "legacy-kind-skill" }));
          expect(found.map((e) => e.name)).toEqual(["legacy-kind-skill"]);
        }
      });
    },
  );

  test.concurrent(
    "39. first-class Source addressing: by-source symlinks, unscened skill-catalog Sources buckets, source-qualified find/load, and legacy catalog hydration",
    async () => {
      await withCoreSandbox(async (__sb) => {
        const {
          homeDir,
          exportDir,
          fakeUpstream,
          runWithFake,
          seedFakeSource,
          seedFakeSkill,
          mutateFakeSkill,
        } = __sb;

        await runWithFake(
          initLibraryCommand({
            rootPageId: TEST_LIBRARY_ID,
            exportDirs: [exportDir],
          }),
        );

        const enc = (s: string) => new TextEncoder().encode(s);
        const pstackCommit = "7777777777777777777777777777777777777777";
        fakeUpstream.setRepo("https://github.com/cursor/plugins", "main", pstackCommit, [
          {
            path: "pstack/skills/architect/SKILL.md",
            bytes: enc(
              '---\nname: "architect"\ndescription: "Sketch types and module boundaries"\n---\n# Architect\n',
            ),
            executable: false,
          },
          {
            path: "pstack/skills/create-mode/SKILL.md",
            bytes: enc(
              '---\nname: "create-mode"\ndescription: "Create a custom workflow mode"\n---\n# Create Mode\n',
            ),
            executable: false,
          },
          {
            path: "pstack/skills/arena/SKILL.md",
            bytes: enc(
              '---\nname: "arena"\ndescription: "Spawn N parallel candidates"\n---\n# Arena\n',
            ),
            executable: false,
          },
        ]);

        const srcPstack = seedFakeSource({
          name: "Pstack",
          repoUrl: "https://github.com/cursor/plugins",
          ref: "main",
          pinnedCommit: pstackCommit,
          policy: "track",
        });
        const skArch = seedFakeSkill({
          name: "architect",
          description: "Sketch types and module boundaries",
          visibility: "discoverable",
          scenes: [],
          originSourceId: srcPstack.id,
          sourcePath: "pstack/skills/architect",
          markdownBody:
            '---\nname: "architect"\ndescription: "Sketch types and module boundaries"\n---\n# Architect\n',
        });
        seedFakeSkill({
          name: "create-mode",
          description: "Create a custom workflow mode",
          visibility: "discoverable",
          scenes: [],
          originSourceId: srcPstack.id,
          sourcePath: "pstack/skills/create-mode",
          markdownBody:
            '---\nname: "create-mode"\ndescription: "Create a custom workflow mode"\n---\n# Create Mode\n',
        });
        seedFakeSkill({
          name: "arena",
          description: "Spawn N parallel candidates",
          visibility: "manual",
          scenes: [],
          originSourceId: srcPstack.id,
          sourcePath: "pstack/skills/arena",
          markdownBody:
            '---\nname: "arena"\ndescription: "Spawn N parallel candidates"\n---\n# Arena\n',
        });

        await runWithFake(syncCommand({ full: true, dedupeWindowMs: 0 }));

        // 1) Materialized discoverable members exist under by-source/pstack/<skill>/SKILL.md
        const bySourcePstack = nodePath.join(homeDir, "by-source", "pstack");
        const archMd = await fsp.readFile(
          nodePath.join(bySourcePstack, "architect", "SKILL.md"),
          "utf8",
        );
        expect(archMd).toContain("# Architect");
        const createMd = await fsp.readFile(
          nodePath.join(bySourcePstack, "create-mode", "SKILL.md"),
          "utf8",
        );
        expect(createMd).toContain("# Create Mode");

        // 2) skill-catalog groups unscened upstream discoverable skills under ## Sources -> references/sources/pstack.md
        const catDir = nodePath.join(exportDir, "skill-catalog");
        const catMain = await fsp.readFile(nodePath.join(catDir, "SKILL.md"), "utf8");
        expect(catMain).toContain("## Sources");
        expect(catMain).toContain("`references/sources/pstack.md` (2): architect, create-mode");
        const pstackRef = await fsp.readFile(
          nodePath.join(catDir, "references", "sources", "pstack.md"),
          "utf8",
        );
        expect(pstackRef).toContain("# Pstack (2)");
        expect(pstackRef).toContain(
          `${nodePath.join(homeDir, "by-source")}/pstack/<name>/SKILL.md`,
        );

        // 3) Keyword search & explicit source filter find all 3 members even when skill names lack 'pstack'
        const byKeyword = await runWithFake(findSkillsCommand({ query: "pstack" }));
        expect(byKeyword.map((e) => e.name).sort()).toEqual(["architect", "arena", "create-mode"]);
        const bySourceFilter = await runWithFake(findSkillsCommand({ source: "Pstack" }));
        expect(bySourceFilter.map((e) => e.name)).toEqual(["architect", "arena", "create-mode"]);

        // 4) Source-qualified on-demand load ('pstack/arena') materializes manual skill & updates by-source symlink
        const loadedArena = await runWithFake(loadSkillCommand({ name: "pstack/arena" }));
        expect(loadedArena.skillMarkdown).toContain("# Arena");
        const arenaBySource = await fsp.readFile(
          nodePath.join(bySourcePstack, "arena", "SKILL.md"),
          "utf8",
        );
        expect(arenaBySource).toContain("# Arena");

        // 5) Legacy catalog.json without originSourceName/originSourceSlug hydrates seamlessly
        const catalogPath = nodePath.join(homeDir, "catalog.json");
        const rawCat = JSON.parse(await fsp.readFile(catalogPath, "utf8"));
        for (const e of rawCat.entries) {
          e.originSourceName = undefined;
          e.originSourceSlug = undefined;
        }
        await fsp.writeFile(catalogPath, JSON.stringify(rawCat, null, 2), "utf8");
        const hydratedFind = await runWithFake(findSkillsCommand({ source: "pstack" }));
        expect(hydratedFind.length).toBe(3);
        expect(hydratedFind[0]?.originSourceSlug).toBe("pstack");

        // 6) Disabling/retiring a skill removes its stale by-source symlink on next sync
        mutateFakeSkill(skArch.id, { enabled: false });
        await runWithFake(syncCommand({ full: true, dedupeWindowMs: 0 }));
        const afterDisable = await fsp
          .lstat(nodePath.join(bySourcePstack, "architect"))
          .catch(() => null);
        expect(afterDisable).toBeNull();
      });
    },
  );

  test.concurrent(
    "40. packSkillCommand builds clean shareable .zip and .tar.gz archives (top-level <slug>/, baked Local Patch, portable/stripped Requires, 0755 scripts, PAX long paths)",
    async () => {
      await withCoreSandbox(async (__sb) => {
        const { tmpRoot, exportDir, runWithFake } = __sb;
        await runWithFake(
          initLibraryCommand({
            rootPageId: TEST_LIBRARY_ID,
            exportDirs: [exportDir],
          }),
        );

        const depDir = nodePath.join(tmpRoot, "dep-helper");
        await fsp.mkdir(depDir, { recursive: true });
        await fsp.writeFile(
          nodePath.join(depDir, "SKILL.md"),
          '---\nname: "dep-helper"\ndescription: "Shared helper skill"\n---\n# Dep Helper\n',
          "utf8",
        );
        await runWithFake(createNewSkillCommand({ dir: depDir, visibility: "discoverable" }));

        const mainDir = nodePath.join(tmpRoot, "share-target");
        const deepRelDir =
          "references/very-deeply-nested-architecture-documentation-folder-exceeding-ustar-100-byte-header-limit";
        await fsp.mkdir(nodePath.join(mainDir, "scripts"), { recursive: true });
        await fsp.mkdir(nodePath.join(mainDir, deepRelDir), { recursive: true });
        await fsp.writeFile(
          nodePath.join(mainDir, "SKILL.md"),
          '---\nname: "share-target"\ndescription: "Shareable skill"\n---\n# Share Target\nUse OldEndpoint.\n',
          "utf8",
        );
        await fsp.writeFile(
          nodePath.join(mainDir, "scripts", "run.sh"),
          "#!/usr/bin/env bash\necho ok\n",
          { encoding: "utf8", mode: 0o755 },
        );
        await fsp.writeFile(
          nodePath.join(mainDir, deepRelDir, "guide.md"),
          "# Deep Guide\n",
          "utf8",
        );

        await runWithFake(createNewSkillCommand({ dir: mainDir, visibility: "manual" }));
        await runWithFake(
          setSkillMetaCommand({
            name: "share-target",
            requireNames: ["dep-helper"],
            localPatch: '@replace "OldEndpoint" => "NewEndpoint"',
          }),
        );

        // 1) Standalone .zip auto-materializes manual skill, bakes Local Patch, strips local Requires machine paths, and preserves 0755/0644 modes
        const zipPath = nodePath.join(tmpRoot, "out", "share-target.zip");
        const zipRes = await runWithFake(
          packSkillCommand({ name: "share-target", outPath: zipPath }),
        );
        expect(zipRes.format).toBe("zip");
        expect(zipRes.bundledSkills).toEqual(["share-target"]);
        expect(zipRes.fileCount).toBe(3);

        const unzipDir = nodePath.join(tmpRoot, "unzipped");
        await fsp.mkdir(unzipDir, { recursive: true });
        const rawZip = await fsp.readFile(zipPath);
        const eocdOffset = rawZip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
        expect(eocdOffset).toBeGreaterThan(0);
        const totalEntries = rawZip.readUInt16LE(eocdOffset + 10);
        let cdPtr = rawZip.readUInt32LE(eocdOffset + 16);
        for (let i = 0; i < totalEntries; i++) {
          expect(rawZip.readUInt32LE(cdPtr)).toBe(0x02014b50);
          const method = rawZip.readUInt16LE(cdPtr + 10);
          const compSize = rawZip.readUInt32LE(cdPtr + 20);
          const nameLen = rawZip.readUInt16LE(cdPtr + 28);
          const extraLen = rawZip.readUInt16LE(cdPtr + 30);
          const commentLen = rawZip.readUInt16LE(cdPtr + 32);
          const extAttr = rawZip.readUInt32LE(cdPtr + 38);
          const localHdrOff = rawZip.readUInt32LE(cdPtr + 42);
          const entryName = rawZip.subarray(cdPtr + 46, cdPtr + 46 + nameLen).toString("utf8");
          const localNameLen = rawZip.readUInt16LE(localHdrOff + 26);
          const localExtraLen = rawZip.readUInt16LE(localHdrOff + 28);
          const dataStart = localHdrOff + 30 + localNameLen + localExtraLen;
          const compSlice = rawZip.subarray(dataStart, dataStart + compSize);
          const fileBytes =
            method === 8 ? nodeZlib.inflateRawSync(compSlice) : Buffer.from(compSlice);
          const outFile = nodePath.join(unzipDir, entryName);
          await fsp.mkdir(nodePath.dirname(outFile), { recursive: true });
          await fsp.writeFile(outFile, fileBytes);
          const unixMode = (extAttr >>> 16) & 0o777;
          if (unixMode) await fsp.chmod(outFile, unixMode);
          cdPtr += 46 + nameLen + extraLen + commentLen;
        }

        const extractedMd = await fsp.readFile(
          nodePath.join(unzipDir, "share-target", "SKILL.md"),
          "utf8",
        );
        expect(extractedMd).toContain("Use NewEndpoint.");
        expect(extractedMd).not.toContain(tmpRoot);
        expect(extractedMd).not.toContain("Requires:");
        const mdMode =
          (await fsp.stat(nodePath.join(unzipDir, "share-target", "SKILL.md"))).mode & 0o777;
        const shMode =
          (await fsp.stat(nodePath.join(unzipDir, "share-target", "scripts", "run.sh"))).mode &
          0o777;
        expect(mdMode & 0o200).toBeGreaterThan(0); // writable (not read-only 0444!)
        expect(shMode & 0o111).toBeGreaterThan(0); // executable 0755 preserved!

        // 2) .tar.gz with includeRequires=true bundles sibling dependency & handles >100-byte PAX paths
        const tgzPath = nodePath.join(tmpRoot, "out", "bundle.tar.gz");
        const tgzRes = await runWithFake(
          packSkillCommand({
            name: "share-target",
            outPath: tgzPath,
            includeRequires: true,
          }),
        );
        expect(tgzRes.format).toBe("tar.gz");
        expect(tgzRes.bundledSkills).toEqual(["share-target", "dep-helper"]);

        const untarDir = nodePath.join(tmpRoot, "untarred");
        await fsp.mkdir(untarDir, { recursive: true });
        const tarExtract = spawnSync("tar", ["-xzf", tgzPath, "-C", untarDir], {
          encoding: "utf8",
        });
        expect(tarExtract.status).toBe(0);

        const bundledMd = await fsp.readFile(
          nodePath.join(untarDir, "share-target", "SKILL.md"),
          "utf8",
        );
        expect(bundledMd).toContain("Requires: dep-helper=../dep-helper");
        expect(bundledMd).not.toContain(tmpRoot);
        const deepGuide = await fsp.readFile(
          nodePath.join(untarDir, "share-target", deepRelDir, "guide.md"),
          "utf8",
        );
        expect(deepGuide).toContain("# Deep Guide");
        const depMd = await fsp.readFile(nodePath.join(untarDir, "dep-helper", "SKILL.md"), "utf8");
        expect(depMd).toContain("# Dep Helper");
      });
    },
  );

  test.concurrent(
    "41. Batch 3 touchpoints: read-only edit boundary in formatLoadedSkillBlock & skill-catalog, colliding <source>/<slug> scene references, and governance gate checks",
    async () => {
      const { synthesizeSkillCatalogPackage } = await import("../src/core.public.ts");

      // 1) formatLoadedSkillBlock omits read-only control-plane lecture, keeps SKILL.md verbatim, and self-describes multi-file packets
      const blk = formatLoadedSkillBlock({
        name: "shared-linter",
        qualifiedName: "source-alpha/shared-linter",
        dir: "/logical/by-source/source-alpha/shared-linter",
        markdown: '---\nname: "shared-linter"\ndescription: "Alpha"\n---\n# Alpha Linter\n',
        packetFiles: [
          { path: "scripts/lint.py", sizeBytes: 512, executable: true },
          { path: "references/rules.md", sizeBytes: 2048, executable: false },
        ],
      });
      expect(blk).not.toContain("Read-only snapshot");
      expect(blk).not.toContain("exports/:copy/store/");
      expect(blk).toContain("Files: scripts/lint.py* (512B), references/rules.md (2KB)");
      expect(blk).toContain(
        'Entrypoints: ntn-skills run "source-alpha/shared-linter" (runs scripts/lint.py)',
      );

      // 2) synthesizeSkillCatalogPackage uses <source>/<slug> & by-source/<source>/<slug> for cross-source colliding discoverable skills
      const mkEntry = (partial: Record<string, any>): any => ({
        libraryId: TEST_LIBRARY_ID,
        skillId: partial.skillId,
        name: partial.name,
        description: partial.description,
        enabled: true,
        visibility: partial.visibility ?? "discoverable",
        profiles: ["default"],
        scenes: ["coding"],
        requiresIds: [],
        originSourceId: partial.originSourceId ?? null,
        originSourceName: partial.originSourceName ?? null,
        originSourceSlug: partial.originSourceSlug ?? null,
        originRepoUrl: partial.originRepoUrl ?? null,
        originRef: "main",
        originPinnedCommit: "111111111111",
        sourcePath: `skills/${partial.name}`,
        customMain: false,
        revision: "rev-1",
        previewHash: "hash-1",
        effectiveRev: `eff-${partial.skillId}`,
        materializedPath: `/store/${partial.skillId}`,
        warnings: [],
        overlays: [],
        lastEditedTime: "2026-12-08T00:00:00.000Z",
      });

      const alphaLint = mkEntry({
        skillId: "00000000-0000-4000-8000-00000000a111",
        name: "shared-linter",
        description: "Alpha TypeScript linter rules",
        originSourceId: "src-alpha",
        originSourceName: "Source Alpha",
        originSourceSlug: "source-alpha",
        originRepoUrl: "https://github.com/acme/source-alpha.git",
      });
      const betaLint = mkEntry({
        skillId: "00000000-0000-4000-8000-00000000b222",
        name: "shared-linter",
        description: "Beta Rust linter rules",
        originSourceId: "src-beta",
        originSourceName: "Source Beta",
        originSourceSlug: "source-beta",
        originRepoUrl: "https://github.com/acme/source-beta.git",
      });
      const uniqueFmt = mkEntry({
        skillId: "00000000-0000-4000-8000-00000000c333",
        name: "unique-formatter",
        description: "Unique formatter workflow",
        originSourceId: "src-alpha",
        originSourceName: "Source Alpha",
        originSourceSlug: "source-alpha",
        originRepoUrl: "https://github.com/acme/source-alpha.git",
      });

      const synth = synthesizeSkillCatalogPackage({
        routerName: "skill-catalog",
        discoverableEntries: [alphaLint, betaLint, uniqueFmt],
        allEntriesById: new Map([
          [alphaLint.skillId, alphaLint],
          [betaLint.skillId, betaLint],
          [uniqueFmt.skillId, uniqueFmt],
        ]),
        byNameRoot: "/data/ntn-skills/by-name",
        bySourceRoot: "/data/ntn-skills/by-source",
        cliCommand: "ntn-skills",
      });
      const decode = (p: string) =>
        new TextDecoder().decode(synth.files.find((f) => f.path === p)!.bytes);
      const mainCatalogMd = decode("SKILL.md");
      expect(mainCatalogMd).toContain("Read-only snapshot");
      expect(mainCatalogMd).toContain('ntn-skills edit "<qualifiedName>"');
      expect(mainCatalogMd).toContain(
        "- `references/coding.md` (3): source-alpha/shared-linter, source-beta/shared-linter, unique-formatter",
      );

      const codingRefMd = decode("references/coding.md");
      expect(codingRefMd).toContain("/data/ntn-skills/by-source/<source>/<slug>/SKILL.md");
      expect(codingRefMd).toContain(
        "- **source-alpha/shared-linter**: Alpha TypeScript linter rules *(path: `/data/ntn-skills/by-source/source-alpha/shared-linter/SKILL.md`)*",
      );
      expect(codingRefMd).toContain(
        "- **source-beta/shared-linter**: Beta Rust linter rules *(path: `/data/ntn-skills/by-source/source-beta/shared-linter/SKILL.md`)*",
      );
      expect(codingRefMd).toContain("- **unique-formatter**: Unique formatter workflow");
      expect(codingRefMd).not.toContain("source-alpha/unique-formatter");

      // 3) verify-governance SKILL.md byte-parity, red-line markers & public sanitization scanner (via subprocess so scripts/ stays outside library coverage denominator)
      const repoRoot = nodePath.resolve(import.meta.dir, "../../..");
      const govCheck = spawnSync(
        process.execPath,
        [
          "-e",
          `
          import * as fs from "node:fs";
          import { scanTextForPublicRepoViolations, verifyPublicDocsHygiene, verifySkillMdGovernance } from "./scripts/verify-governance.ts";
          const rootB = fs.readFileSync("skills/ntn-skills/SKILL.md");
          const assetB = fs.existsSync("packages/cli/assets/ntn-skills/SKILL.md")
            ? fs.readFileSync("packages/cli/assets/ntn-skills/SKILL.md")
            : rootB;
          if (verifySkillMdGovernance(rootB).length !== 0) process.exit(10);
          if (verifySkillMdGovernance(rootB, assetB).length !== 0) process.exit(11);
          if (!verifySkillMdGovernance(rootB, Buffer.from("# drift"))[0]?.includes("SSoT byte drift")) process.exit(12);
          if (verifySkillMdGovernance(Buffer.from("# x"), Buffer.from("# x")).length < 5) process.exit(13);
          if (verifyPublicDocsHygiene([{ relPath: "README.md", content: fs.readFileSync("README.md", "utf8") }]).length !== 0) process.exit(16);
          if (verifyPublicDocsHygiene([{ relPath: "README.md", content: "ntn-skills load foo --path-only </dev/null\\n".repeat(360) }]).length < 3) process.exit(17);
          if (scanTextForPublicRepoViolations("doc.md", "Incubate a Notion draft skill.").length !== 0) process.exit(14);
          const dirty = ["Team " + ["A","G","S"].join(""), ["Gr","ok"].join("") + " " + ["Open","Bot"].join("") + " " + ["Ra","ft"].join(""), ["dev","Space"].join("") + " " + ["im","ile"].join(""), "https://a." + ["ts",".","net"].join("") + " " + ["/Users/","yoyo"].join("")].join("\\n");
          if (scanTextForPublicRepoViolations("s.md", dirty).length < 8) process.exit(15);
          `,
        ],
        { cwd: repoRoot, encoding: "utf8" },
      );
      expect(govCheck.status).toBe(0);

      // 4) Exercise exportCommand router synthesis + doctorCommand/statusCommand offline & live workbench audits
      await withCoreSandbox(async (__sb) => {
        const { tmpRoot, configPath, exportDir, copyExportDir, runWithFake, mutateFakeSkill } =
          __sb;
        const {
          editOrPullSkillCommand,
          exportCommand,
          statusCommand,
          unsealDirectoryTreeWritable,
        } = await import("../src/core.public.ts");
        await runWithFake(
          initLibraryCommand({
            rootPageId: TEST_LIBRARY_ID,
            exportDirs: [exportDir, `${copyExportDir}:copy`],
          }),
        );
        for (const [nm, vis] of [
          ["audit-always", "always"],
          ["audit-disc", "discoverable"],
        ] as const) {
          const d = nodePath.join(tmpRoot, nm);
          await fsp.mkdir(d, { recursive: true });
          await fsp.writeFile(
            nodePath.join(d, "SKILL.md"),
            `---\nname: "${nm}"\ndescription: "Desc ${nm}"\n---\n# ${nm}\n`,
            "utf8",
          );
          await runWithFake(
            createNewSkillCommand({ dir: d, visibility: vis, scenes: ["ops"], adopt: false }),
          );
        }
        const expRep = await runWithFake(exportCommand({}));
        const expSlice = await runWithFake(
          exportCommand({ toDir: nodePath.join(tmpRoot, "slice-out"), skills: ["audit-disc"] }),
        );
        expect(expSlice.targets.length).toBe(1);

        const edited = await runWithFake(editOrPullSkillCommand({ name: "audit-always" }));
        await fsp.writeFile(
          nodePath.join(edited.workdir, "SKILL.md"),
          '---\nname: "audit-always"\ndescription: "Changed"\n---\n# Dirty Workdir\n',
          "utf8",
        );
        mutateFakeSkill(edited.meta.skillId, { revision: "rev-drifted-99" });

        await unsealDirectoryTreeWritable(nodePath.join(copyExportDir, "audit-always"));
        await fsp.writeFile(
          nodePath.join(copyExportDir, "audit-always", "SKILL.md"),
          "# Dirty Managed Copy\n",
          "utf8",
        );
        const aliveTarget = nodePath.join(tmpRoot, "ext-alive-dir");
        await fsp.mkdir(aliveTarget, { recursive: true });
        await fsp.symlink(aliveTarget, nodePath.join(exportDir, "ext-alive-link"));
        await fsp.writeFile(nodePath.join(exportDir, "foreign.txt"), "note\n", "utf8");

        const nonGitLu = nodePath.join(tmpRoot, "non-git-lu");
        await fsp.mkdir(nonGitLu, { recursive: true });
        const rawCfg = JSON.parse(await fsp.readFile(configPath, "utf8"));
        rawCfg.local_upstreams = [
          { dir: nodePath.join(tmpRoot, "missing-lu"), source: "missing-src" },
          { dir: nonGitLu, source: "nongit-src" },
        ];
        await fsp.writeFile(configPath, JSON.stringify(rawCfg, null, 2), "utf8");

        const doc = await runWithFake(doctorCommand({}));
        expect(doc.checks.some((c) => c.name === "local_upstreams" && c.status === "warn")).toBe(
          true,
        );
        expect(doc.checks.some((c) => c.name === "open_workdirs" && c.status === "warn")).toBe(
          true,
        );
        expect(doc.checks.some((c) => c.detail.includes("locally modified :copy dir"))).toBe(true);

        const stProf = await runWithFake(statusCommand({ profile: "default" }));
        expect(stProf.profileScope.mode).toBe("profile");
      });
    },
  );
});
