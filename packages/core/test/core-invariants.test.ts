import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as nodePath from "node:path";
import { Effect } from "effect";
import {
  type ConflictError,
  PRODUCTION_LIBRARY_ID,
  type SkillRecord,
  TEST_LIBRARY_ID,
  UPSTREAM_FILES_PAGE_TITLE,
  addSourceCommand,
  applyAuthoritativeFrontmatter,
  attachSkillCommand,
  binaryBase64ToBlocks,
  computeOverlapWindowIso,
  createNewSkillCommand,
  decodeSupportingFilePayload,
  detachSkillCommand,
  diffWorkdirCommand,
  doctorCommand,
  editOrPullSkillCommand,
  expandBundlesAndSkills,
  exportCommand,
  extractSkillPageContent,
  extractSupportingFileContent,
  findSkillsCommand,
  initLibraryCommand,
  listSourcesCommand,
  loadExportSpecFile,
  loadSkillCommand,
  makeNotionServiceFromTransport,
  makeStoreService,
  markdownToBlocks,
  moveToSystemTrash,
  parseSkillFrontmatter,
  publishExportTarget,
  pushWorkdirCommand,
  removeInternalCachePath,
  removeSkillCommand,
  renderBlocksToMarkdown,
  repoGitCacheKey,
  resetOverlayCommand,
  resolveConfiguredExports,
  resolveExportSelection,
  resolveStorePaths,
  setSkillMetaCommand,
  setSourceMetaCommand,
  sha256Hex,
  shouldBypassProxyForUrl,
  statusCommand,
  syncCommand,
  syncSourceSkillsCommand,
  upstreamCheckOrApplyCommand,
} from "../src/core.public.ts";
import { FakeNotionBackend, FakeUpstreamBackend, makeCoreFakeLayer } from "./fakes.ts";

describe("ntn-skills v2 core invariants & behavioral contracts", () => {
  let tmpRoot = "";
  let homeDir = "";
  let configPath = "";
  let exportDir = "";
  let copyExportDir = "";
  let fakeNotion: FakeNotionBackend;
  let fakeUpstream: FakeUpstreamBackend;

  beforeEach(async () => {
    tmpRoot = await fsp.mkdtemp(nodePath.join(os.tmpdir(), "ntn-v2-test-"));
    homeDir = nodePath.join(tmpRoot, "home");
    configPath = nodePath.join(tmpRoot, "config", "config.json");
    exportDir = nodePath.join(tmpRoot, "agents-skills");
    copyExportDir = nodePath.join(tmpRoot, "box-workflows");
    fakeNotion = new FakeNotionBackend();
    fakeUpstream = new FakeUpstreamBackend();
    fakeNotion.seedLibrary(TEST_LIBRARY_ID);
    process.env.NTN_SKILLS_TEST_ONLY = "1";
  });

  afterEach(async () => {
    if (tmpRoot) {
      await removeInternalCachePath(tmpRoot).catch(() => undefined);
    }
  });

  const runWithFake = <A, E>(eff: Effect.Effect<A, E, any>): Promise<A> => {
    const layer = makeCoreFakeLayer({
      homeDir,
      configPath,
      fakeNotion,
      fakeUpstream,
    });
    return Effect.runPromise(eff.pipe(Effect.provide(layer)));
  };

  test("1. overlap window, authoritative frontmatter, and row-1 Upstream Files child page isolation", async () => {
    // 2-minute overlap window protects against Notion's minute-truncated `:00.000Z` timestamps
    expect(computeOverlapWindowIso("2026-12-01T08:05:42.900Z")).toBe("2026-12-01T08:03:42.900Z");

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
  });

  test("2. same-minute edit detection, flock deduplication, 4-tier sets, hot-hit 0 requests, and foreign dir protection", async () => {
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
    const runShStat = await fsp.stat(nodePath.join(exportDir, "alpha-default", "scripts/run.sh"));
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
  });

  test("3. upstream source, External URL SHA256 waterfall, edit/diff/push conflict & 503 readback recovery, preview drift warning, reset-overlay, detach", async () => {
    await runWithFake(
      initLibraryCommand({ rootPageId: TEST_LIBRARY_ID, addDefaultExports: false }),
    );
    const repoUrl = "https://github.com/acme/demo-skills";
    const commit1 = "1111111111111111111111111111111111111111";
    const commit2 = "2222222222222222222222222222222222222222";

    fakeUpstream.setRepo(repoUrl, "main", commit1, [
      {
        path: "skills/web-tool/SKILL.md",
        bytes: new TextEncoder().encode(
          '---\nname: "web-tool"\ndescription: "Upstream web tool"\n---\n\n# Upstream v1\n',
        ),
        executable: false,
      },
      {
        path: "skills/web-tool/references/guide.md",
        bytes: new TextEncoder().encode("# Upstream Guide v1\n"),
        executable: false,
      },
      {
        path: "skills/web-tool/references/obsolete.md",
        bytes: new TextEncoder().encode("Obsolete file\n"),
        executable: false,
      },
    ]);

    const added = await runWithFake(addSourceCommand({ repoUrl, ref: "main", policy: "track" }));
    expect(added.registeredSkills).toEqual(["web-tool"]);

    // Pull isolated workspace A and workspace B concurrently
    const workA = await runWithFake(editOrPullSkillCommand({ name: "web-tool" }));
    const workB = await runWithFake(editOrPullSkillCommand({ name: "web-tool" }));
    expect(workA.workdir).not.toBe(workB.workdir);

    // Modify guide.md and delete obsolete.md in workA; inject simulated 503 AFTER server persisted write to prove readback recovery!
    await fsp.writeFile(
      nodePath.join(workA.workdir, "references/guide.md"),
      "# Custom Guide Overlay\n",
      "utf8",
    );
    await fsp.unlink(nodePath.join(workA.workdir, "references/obsolete.md"));
    const diffA = await runWithFake(diffWorkdirCommand({ workdir: workA.workdir, remote: true }));
    expect(diffA.remoteDrifted).toBe(false);
    expect(diffA.items.map((i) => `${i.path}:${i.plannedAction}`)).toEqual([
      "references/guide.md:upsert_file_override",
      "references/obsolete.md:upsert_file_delete_overlay",
    ]);

    fakeNotion.failAfterWriteOnce = true; // Simulate Notion returning 503 after saving the file page!
    const pushA = await runWithFake(pushWorkdirCommand({ workdir: workA.workdir }));
    expect(pushA.updatedFiles).toBe(2);
    expect(pushA.workdirCleaned).toBe(true);
    // Verify no duplicate file pages were created during 503 recovery!
    const skillFilesAfterPush = [...fakeNotion.files.values()].filter(
      (f) => f.skillId === workA.meta.skillId,
    );
    expect(skillFilesAfterPush.length).toBe(2);

    // Now try pushing stale workB without --force -> MUST fail with baseline_drift ConflictError and preserve workB!
    await fsp.writeFile(nodePath.join(workB.workdir, "SKILL.md"), "# Conflicting Edit\n", "utf8");
    let caughtConflict: ConflictError | null = null;
    try {
      await runWithFake(pushWorkdirCommand({ workdir: workB.workdir }));
    } catch (err: any) {
      caughtConflict = err;
    }
    expect(caughtConflict).toBeTruthy();
    expect(
      await fsp
        .stat(workB.workdir)
        .then(() => true)
        .catch(() => false),
    ).toBe(true);

    // Simulate accidental human edit on Notion preview while Custom Main=false -> must emit explicit warning and block silent overwrite on upstream apply!
    const prevBody = fakeNotion.skillBodies.get(workA.meta.skillId)!;
    fakeNotion.clockMs += 120_000;
    fakeNotion.skillBodies.set(workA.meta.skillId, {
      ...prevBody,
      rawMarkdown: "# Accidental Unchecked Preview Edit",
      lastEditedTime: fakeNotion.minuteTruncatedIso(),
    });
    const skBefore = fakeNotion.skills.get(workA.meta.skillId)!;
    fakeNotion.skills.set(workA.meta.skillId, {
      ...skBefore,
      lastEditedTime: fakeNotion.minuteTruncatedIso(),
    });

    const syncWarnRes = await runWithFake(syncCommand({ dedupeWindowMs: 0 }));
    const driftWarning = syncWarnRes.warnings.find((w) => w.includes("未进入消费"));
    expect(driftWarning).toBeDefined();
    expect(driftWarning).toContain("reset-overlay");
    expect(driftWarning).toContain("ntn-skills edit");
    expect(driftWarning).toContain("Custom Main=true");
    expect(driftWarning).not.toContain("ntn-skills detach");

    // Advance upstream to commit2 and run `upstream apply` -> refuses overwriting drifted preview, updates pinnedCommit & Upstream Files child!
    fakeUpstream.setRepo(repoUrl, "main", commit2, [
      {
        path: "skills/web-tool/SKILL.md",
        bytes: new TextEncoder().encode(
          '---\nname: "web-tool"\ndescription: "Upstream web tool"\n---\n\n# Upstream v2\n',
        ),
        executable: false,
      },
      {
        path: "skills/web-tool/references/guide.md",
        bytes: new TextEncoder().encode("# Upstream Guide v2\n"),
        executable: false,
      },
    ]);
    const applyRes = await runWithFake(upstreamCheckOrApplyCommand({ apply: true }));
    expect(applyRes.sources[0]!.previewDriftWarnings.length).toBe(2);
    expect(applyRes.sources[0]!.previewDriftWarnings.some((w) => w.includes("Custom Main"))).toBe(
      true,
    );
    expect(
      applyRes.sources[0]!.previewDriftWarnings.some((w) => w.includes("references/guide.md")),
    ).toBe(true);
    // And consumer STILL gets authoritative Upstream v2 (because Custom Main=false), with our guide.md overlay!
    const loadedV2 = await runWithFake(loadSkillCommand({ name: "web-tool" }));
    expect(loadedV2.skillMarkdown).toContain("# Upstream v2");
    expect(
      await fsp.readFile(nodePath.join(loadedV2.storeDir, "references/guide.md"), "utf8"),
    ).toContain("# Custom Guide Overlay");

    // External URL + SHA256 verification & GitHub private asset AuthError
    const assetBytes = new TextEncoder().encode("BINARY-PAYLOAD-123");
    const assetSha = sha256Hex(assetBytes);
    const assetUrl = "https://api.github.com/repos/acme/private/releases/assets/99";
    fakeUpstream.assets.set(assetUrl, { bytes: assetBytes, requireGithubAuth: true });

    const fileId = fakeNotion.nextId();
    fakeNotion.clockMs += 120_000;
    fakeNotion.files.set(fileId, {
      id: fileId,
      skillId: workA.meta.skillId,
      path: "assets/tool.bin",
      status: "override",
      externalUrl: assetUrl,
      sha256: assetSha,
      executable: true,
      attachmentUrls: [],
      lastEditedTime: fakeNotion.minuteTruncatedIso(),
    });
    const prevGhToken = process.env.GITHUB_TOKEN;
    Reflect.deleteProperty(process.env, "GITHUB_TOKEN");
    await expect(
      runWithFake(loadSkillCommand({ name: "web-tool", refresh: true })),
    ).rejects.toThrow();

    process.env.GITHUB_TOKEN = "ghs_test_token";
    const loadedWithAsset = await runWithFake(
      loadSkillCommand({ name: "web-tool", refresh: true }),
    );
    expect(
      await fsp.readFile(nodePath.join(loadedWithAsset.storeDir, "assets/tool.bin"), "utf8"),
    ).toBe("BINARY-PAYLOAD-123");
    if (prevGhToken === undefined) Reflect.deleteProperty(process.env, "GITHUB_TOKEN");
    else process.env.GITHUB_TOKEN = prevGhToken;

    // Reset overlay -> reverts back to clean upstream guide.md
    await runWithFake(resetOverlayCommand({ name: "web-tool", path: "references/guide.md" }));
    const afterReset = await runWithFake(loadSkillCommand({ name: "web-tool" }));
    expect(
      await fsp.readFile(nodePath.join(afterReset.storeDir, "references/guide.md"), "utf8"),
    ).toContain("# Upstream Guide v2");

    // Detach -> converts upstream skill into pure native skill and archives Upstream Files child page!
    const detached = await runWithFake(detachSkillCommand({ name: "web-tool" }));
    expect(detached.skillName).toBe("web-tool");
    const postDetachSkill = fakeNotion.skills.get(workA.meta.skillId)!;
    expect(postDetachSkill.originSourceId).toBeNull();
    expect(fakeNotion.skillBodies.get(workA.meta.skillId)!.upstreamPageId).toBeNull();
  });

  test("4. store retention GC (14 days AND >= 3 versions AND active export protection) & production guard", async () => {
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
            { path: "SKILL.md", bytes: new TextEncoder().encode(`# v${i}`), executable: false },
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
          return yield* svc.archivePage({ libraryId: PRODUCTION_LIBRARY_ID, pageId: skillId });
        }),
      ),
    ).rejects.toThrow(/Blocked write to production library/);
  });

  test("5. rm retires skill and withdraws local export cleanly", async () => {
    await runWithFake(
      initLibraryCommand({ rootPageId: TEST_LIBRARY_ID, addDefaultExports: false }),
    );
    const store = makeStoreService({ homeDir, configPath });
    const cfg = await Effect.runPromise(store.readConfig());
    await Effect.runPromise(
      store.writeConfig({
        ...cfg,
        exports: [{ dir: exportDir, profiles: ["default"], default_only: true, mode: "symlink" }],
      }),
    );

    const tmpSkill = nodePath.join(tmpRoot, "temp-rm-skill");
    await fsp.mkdir(tmpSkill, { recursive: true });
    await fsp.writeFile(
      nodePath.join(tmpSkill, "SKILL.md"),
      '---\nname: "ephemeral-skill"\ndescription: "Will be retired"\n---\n\n# Ephemeral\n',
      "utf8",
    );
    await runWithFake(createNewSkillCommand({ dir: tmpSkill, defaultContext: true }));
    expect(await fsp.readdir(exportDir)).toContain("ephemeral-skill");

    // Regression guard: `load --refresh` and duplicate `publishImmutablePackage` against an already-sealed `0555` store package MUST NOT throw EACCES on macOS APFS!
    const refreshed = await runWithFake(
      loadSkillCommand({ name: "ephemeral-skill", refresh: true }),
    );
    const dupDir = await Effect.runPromise(
      store.publishImmutablePackage({
        libraryId: TEST_LIBRARY_ID,
        skillId: refreshed.entry.skillId,
        effectiveRev: refreshed.entry.effectiveRev,
        files: [
          {
            path: "SKILL.md",
            bytes: new TextEncoder().encode(refreshed.skillMarkdown),
            executable: false,
          },
        ],
      }),
    );
    expect(dupDir).toBe(refreshed.storeDir);

    await runWithFake(removeSkillCommand({ name: "ephemeral-skill" }));
    expect(await fsp.readdir(exportDir)).not.toContain("ephemeral-skill");

    // Regression guard: recreating a same-name skill after `rm` (retired row still in libState.skills)
    // and running `setSkillMetaCommand` MUST update the newly created active skill, NOT the historical retired row!
    const recreated = await runWithFake(
      createNewSkillCommand({ dir: tmpSkill, defaultContext: false }),
    );
    expect(recreated.skillId).not.toBe(refreshed.entry.skillId);
    await runWithFake(
      setSkillMetaCommand({
        name: "ephemeral-skill",
        defaultContext: true,
        addScenes: ["ops", "ci"],
      }),
    );
    const activeAfterSet = await runWithFake(findSkillsCommand({ query: "ephemeral-skill" }));
    expect(activeAfterSet).toHaveLength(1);
    expect(activeAfterSet[0]?.skillId).toBe(recreated.skillId);
    expect(activeAfterSet[0]?.visibility).toBe("always");
    expect(activeAfterSet[0]?.scenes.sort()).toEqual(["ci", "ops"]);
    expect(await fsp.readdir(exportDir)).toContain("ephemeral-skill");
  });

  test("6. nested list first-child indentation preserved & bounded repo cache GC", async () => {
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

    const extracted = await extractSkillPageContent(topBlocks, async (id) => childrenMap[id] ?? []);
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
  });

  test("7. source add --root filters dist/snapshots, source set/sync discovers missing skills & repairs sourcePath, and workdir ignores runtime secrets", async () => {
    await runWithFake(
      initLibraryCommand({ rootPageId: TEST_LIBRARY_ID, addDefaultExports: false }),
    );
    const repoUrl = "https://git.example.com/team/workos.git";
    const c1 = "aaaa111111111111111111111111111111111111";
    const c2 = "bbbb222222222222222222222222222222222222";
    const enc = (s: string) => new TextEncoder().encode(s);

    fakeUpstream.setRepo(repoUrl, "main", c1, [
      {
        path: "dist/workos-0.1.0/workos/SKILL.md",
        bytes: enc('---\nname: "workos"\ndescription: "OLD DIST"\n---\n# Old\n'),
        executable: false,
      },
      {
        path: "skill-snapshots/use-memory/SKILL.md",
        bytes: enc('---\nname: "use-memory"\ndescription: "SNAPSHOT"\n---\n# Snap\n'),
        executable: false,
      },
      {
        path: "skills/workos/SKILL.md",
        bytes: enc('---\nname: "workos"\ndescription: "Canonical WorkOS"\n---\n# WorkOS\n'),
        executable: false,
      },
    ]);

    const added = await runWithFake(
      addSourceCommand({
        repoUrl,
        name: "workos",
        ref: "main",
        policy: "manual",
        rootPrefix: "skills",
      }),
    );
    expect(added.registeredSkills).toEqual(["workos"]);

    // Update policy and ref via source set
    await runWithFake(
      setSourceMetaCommand({ sourceQuery: "workos", policy: "track", ref: "main" }),
    );

    // Add a new skill on upstream commit c2 and clear sourcePath on existing workos row to test repair + discover
    fakeUpstream.setRepo(repoUrl, "main", c2, [
      {
        path: "skills/workos/SKILL.md",
        bytes: enc('---\nname: "workos"\ndescription: "Canonical WorkOS"\n---\n# WorkOS v2\n'),
        executable: false,
      },
      {
        path: "skills/mainline-guard/SKILL.md",
        bytes: enc('---\nname: "mainline-guard"\ndescription: "Guard mainline"\n---\n# Guard\n'),
        executable: false,
      },
    ]);
    const prevWorkos = (await runWithFake(findSkillsCommand({ query: "workos" })))[0]!;
    await runWithFake(
      fakeNotion.toService().updateSkillProps({
        libraryId: TEST_LIBRARY_ID,
        skillId: prevWorkos.skillId,
        sourcePath: "",
      }),
    );

    const synced = await runWithFake(
      syncSourceSkillsCommand({ sourceQuery: "workos", rootPrefix: "skills", updatePinned: true }),
    );
    expect(synced.commitSha).toBe(c2);
    expect(synced.registeredSkills).toEqual(["mainline-guard"]);
    expect(synced.repairedSourcePaths).toEqual(["workos:skills/workos"]);

    // Ensure createNewSkillCommand ignores .cache / .state / .env runtime secrets
    const secretSkillDir = nodePath.join(tmpRoot, "secret-guarded");
    await fsp.mkdir(nodePath.join(secretSkillDir, ".cache"), { recursive: true });
    await fsp.mkdir(nodePath.join(secretSkillDir, ".state"), { recursive: true });
    await fsp.writeFile(
      nodePath.join(secretSkillDir, "SKILL.md"),
      '---\nname: "secret-guarded"\ndescription: "No secrets"\n---\n# Clean\n',
      "utf8",
    );
    await fsp.writeFile(nodePath.join(secretSkillDir, ".cache/token.json"), '{"tok":"x"}', "utf8");
    await fsp.writeFile(nodePath.join(secretSkillDir, ".state/sess.json"), '{"s":"y"}', "utf8");
    await fsp.writeFile(nodePath.join(secretSkillDir, ".env"), "SECRET=1\n", "utf8");
    const created = await runWithFake(createNewSkillCommand({ dir: secretSkillDir }));
    expect(created.uploadedFiles).toBe(0);
  });

  test("8. binary Base64 lossless roundtrip (PNG icon) & oversized payload guard without orphan page", async () => {
    await runWithFake(
      initLibraryCommand({ rootPageId: TEST_LIBRARY_ID, addDefaultExports: false }),
    );

    // Real PNG magic header + NUL bytes + non-UTF8 0x80..0xff bytes
    const pngBytes = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44,
      0x52, 0xff, 0xfe, 0x80, 0x99, 0x00, 0x42, 0xc3, 0x28,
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
  });

  test("9. full draft -> tune -> pull --clean -> attach graduation & upstream apply auto-reset of Custom Main + delete tombstones", async () => {
    await runWithFake(
      initLibraryCommand({ rootPageId: TEST_LIBRARY_ID, addDefaultExports: false }),
    );
    const enc = (s: string) => new TextEncoder().encode(s);
    const myRepo = "https://github.com/acme/my-personal-skills";
    const c1 = "aaaa000000000000000000000000000000000001";
    const c2 = "bbbb000000000000000000000000000000000002";
    const c3 = "cccc000000000000000000000000000000000003";

    // Seed personal repo with one existing skill so source exists
    fakeUpstream.setRepo(myRepo, "main", c1, [
      {
        path: "skills/seed-sk/SKILL.md",
        bytes: enc('---\nname: "seed-sk"\ndescription: "Seed"\n---\n# Seed\n'),
        executable: false,
      },
    ]);
    await runWithFake(addSourceCommand({ repoUrl: myRepo, name: "my-skills" }));

    // 1) Create a pure Notion draft skill with old.sh
    const draftDir = nodePath.join(tmpRoot, "draft-flow");
    await fsp.mkdir(nodePath.join(draftDir, "scripts"), { recursive: true });
    await fsp.writeFile(
      nodePath.join(draftDir, "SKILL.md"),
      '---\nname: "flow-guard"\ndescription: "Draft flow"\n---\n\n# Flow v1\n',
      "utf8",
    );
    await fsp.writeFile(nodePath.join(draftDir, "scripts/old.sh"), "#!/bin/sh\necho old\n", "utf8");
    const draftCreated = await runWithFake(
      createNewSkillCommand({ dir: draftDir, defaultContext: true, scenes: ["workflow"] }),
    );

    // 2) Tune in Notion: rename old.sh -> new.sh & refine SKILL.md
    const w1 = await runWithFake(editOrPullSkillCommand({ name: "flow-guard" }));
    await moveToSystemTrash(nodePath.join(w1.workdir, "scripts/old.sh"));
    await fsp.writeFile(
      nodePath.join(w1.workdir, "scripts/new.sh"),
      "#!/bin/sh\necho tuned\n",
      "utf8",
    );
    await fsp.chmod(nodePath.join(w1.workdir, "scripts/new.sh"), 0o755);
    await fsp.writeFile(
      nodePath.join(w1.workdir, "SKILL.md"),
      '---\nname: "flow-guard"\ndescription: "Draft flow"\n---\n\n# Flow Tuned\n',
      "utf8",
    );
    await runWithFake(pushWorkdirCommand({ workdir: w1.workdir }));

    // 3) Export clean tree into a simulated Git repo directory (pre-populated with a stale file to verify cleanup & no .ntn-skill.json)
    const gitSubdir = nodePath.join(tmpRoot, "git-checkout", "skills", "flow-guard");
    await fsp.mkdir(nodePath.join(gitSubdir, "scripts"), { recursive: true });
    await fsp.writeFile(nodePath.join(gitSubdir, "scripts/stale.sh"), "stale", "utf8");
    const cleanRes = await runWithFake(
      editOrPullSkillCommand({ name: "flow-guard", targetDir: gitSubdir, clean: true }),
    );
    expect(cleanRes.removedStaleFiles).toBe(1);
    expect(
      await fsp
        .stat(nodePath.join(gitSubdir, ".ntn-skill.json"))
        .then(() => true)
        .catch(() => false),
    ).toBe(false);
    expect(
      await fsp
        .stat(nodePath.join(gitSubdir, "scripts/stale.sh"))
        .then(() => true)
        .catch(() => false),
    ).toBe(false);

    // Commit clean tree into myRepo @ c2 and run `attach`!
    const committedMain = await fsp.readFile(nodePath.join(gitSubdir, "SKILL.md"));
    const committedScript = await fsp.readFile(nodePath.join(gitSubdir, "scripts/new.sh"));
    fakeUpstream.setRepo(myRepo, "main", c2, [
      {
        path: "skills/seed-sk/SKILL.md",
        bytes: enc('---\nname: "seed-sk"\ndescription: "Seed"\n---\n# Seed\n'),
        executable: false,
      },
      {
        path: "skills/flow-guard/SKILL.md",
        bytes: new Uint8Array(committedMain),
        executable: false,
      },
      {
        path: "skills/flow-guard/scripts/new.sh",
        bytes: new Uint8Array(committedScript),
        executable: true,
      },
    ]);

    const attached = await runWithFake(
      attachSkillCommand({ name: "flow-guard", sourceQuery: "my-skills" }),
    );
    expect(attached.skillId).toBe(draftCreated.skillId); // Preserved exact Skill ID!
    expect(attached.sourcePath).toBe("skills/flow-guard");
    expect(attached.archivedFiles).toBe(1);
    expect(attached.remainingOverrides).toBe(0);
    expect(attached.customMain).toBe(false);

    const afterAttach = (await runWithFake(findSkillsCommand({ query: "flow-guard" })))[0]!;
    expect(afterAttach.visibility).toBe("always");
    expect(afterAttach.scenes).toEqual(["workflow"]);
    expect(afterAttach.overlays).toHaveLength(0);

    // 4) Patch an upstream-backed skill via Overlay (Custom Main + delete scripts/new.sh + add scripts/v2.sh), then merge into Git c3 -> upstream apply auto-clears ALL!
    const w2 = await runWithFake(editOrPullSkillCommand({ name: "flow-guard" }));
    await moveToSystemTrash(nodePath.join(w2.workdir, "scripts/new.sh"));
    await fsp.writeFile(nodePath.join(w2.workdir, "scripts/v2.sh"), "#!/bin/sh\necho v2\n", "utf8");
    await fsp.writeFile(
      nodePath.join(w2.workdir, "SKILL.md"),
      '---\nname: "flow-guard"\ndescription: "Draft flow"\n---\n\n# Flow V2 Overlay\n',
      "utf8",
    );
    await runWithFake(pushWorkdirCommand({ workdir: w2.workdir }));

    const patchedEntry = (await runWithFake(findSkillsCommand({ query: "flow-guard" })))[0]!;
    expect(patchedEntry.customMain).toBe(true);
    expect(patchedEntry.overlays).toHaveLength(2); // 1 delete + 1 override

    // Export patched tree cleanly and commit to Git c3
    await runWithFake(
      editOrPullSkillCommand({ name: "flow-guard", targetDir: gitSubdir, clean: true }),
    );
    fakeUpstream.setRepo(myRepo, "main", c3, [
      {
        path: "skills/seed-sk/SKILL.md",
        bytes: enc('---\nname: "seed-sk"\ndescription: "Seed"\n---\n# Seed\n'),
        executable: false,
      },
      {
        path: "skills/flow-guard/SKILL.md",
        bytes: new Uint8Array(await fsp.readFile(nodePath.join(gitSubdir, "SKILL.md"))),
        executable: false,
      },
      {
        path: "skills/flow-guard/scripts/v2.sh",
        bytes: new Uint8Array(await fsp.readFile(nodePath.join(gitSubdir, "scripts/v2.sh"))),
        executable: true,
      },
    ]);

    const applyC3 = await runWithFake(upstreamCheckOrApplyCommand({ apply: true }));
    expect(applyC3.applied).toBe(1);

    const convergedEntry = (await runWithFake(findSkillsCommand({ query: "flow-guard" })))[0]!;
    expect(convergedEntry.customMain).toBe(false); // Auto-reset back to false!
    expect(convergedEntry.overlays).toHaveLength(0); // Both override & delete tombstone auto-archived!
  });

  test("10. bootstrapLibrary creates 3 tables idempotently on blank page, init supports custom exports/profiles, and doctor diagnoses health & foreign conflicts", async () => {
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
    const prevNotion = process.env.NOTION_TOKEN;
    process.env.NOTION_TOKEN = "ntn_fake_test_token";
    try {
      await runWithFake(syncCommand({ libraryId: blankRoot, full: true, dedupeWindowMs: 0 }));
      await fsp.mkdir(customExport, { recursive: true });
      const healthy = await runWithFake(doctorCommand({ libraryId: blankRoot }));
      expect(healthy.ok).toBe(true);
      expect(healthy.checks.find((c) => c.name === "notion_connection")?.status).toBe("pass");
      expect(healthy.checks.find((c) => c.name === `export:${customExport}`)?.status).toBe("pass");

      // Drop a non-managed directory into customExport -> doctor warns instead of failing silently
      await fsp.mkdir(nodePath.join(customExport, "legacy-local-skill"), { recursive: true });
      const withForeign = await runWithFake(doctorCommand({ libraryId: blankRoot }));
      expect(withForeign.ok).toBe(true);
      const expCheck = withForeign.checks.find((c) => c.name === `export:${customExport}`);
      expect(expCheck?.status).toBe("warn");
      expect(expCheck?.detail).toContain("legacy-local-skill");
    } finally {
      if (prevNotion === undefined) Reflect.deleteProperty(process.env, "NOTION_TOKEN");
      else process.env.NOTION_TOKEN = prevNotion;
    }
  });

  test("11. Visibility (always | discoverable | manual), auto-synthesized skill-catalog router, static manifest.json, and status governance report", async () => {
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
    const dirRouter = await makeLocal("v-router", "lark-domain-router", "Strategy router for Lark");
    const dirDisc = await makeLocal("v-disc", "lark-sheet-helper", "Spreadsheet specialist");
    const dirManual = await makeLocal("v-manual", "obscure-game-shader", "Rare manual-only skill");

    await runWithFake(createNewSkillCommand({ dir: dirAlways, visibility: "always" }));
    await runWithFake(
      createNewSkillCommand({
        dir: dirRouter,
        visibility: "discoverable",
        kind: "router",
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
      `On-demand index of 2 specialized skills by scene (collab); skill files live at ${byNameDir}/<name>/SKILL.md. Read ONLY when top-level skills do not cover a specialized workflow/tool in these scenes; skip for routine coding/Q&A, or use skill_find directly if available.`,
    );
    expect(catalogMain).toContain(
      `Open the matching scene file below, then read \`${byNameDir}/<name>/SKILL.md\`.`,
    );
    expect(catalogMain).toContain(
      "## Strategy Routers\n- **lark-domain-router**: Strategy router for Lark",
    );
    // Strategy router excluded from scene sample preview to avoid duplicate printing
    expect(catalogMain).toContain("- `references/collab.md` (2): lark-sheet-helper");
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
      routers: 1,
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
      routers: 1,
    });
    expect(st.drafts.total).toBe(4);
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
    expect(multiHit[0]?.name).toBe("Github Cicd Bootstrap");
    const slugLoaded = await runWithFake(loadSkillCommand({ name: "github-cicd-bootstrap" }));
    expect(slugLoaded.entry.name).toBe("Github Cicd Bootstrap");
  });

  test("12. init defaults to prefetch=discoverable, source add supports --visibility/--scenes, and set supports multi-skill & --source batch updates", async () => {
    const expDir = nodePath.join(tmpRoot, "batch-export");
    const initRes = await runWithFake(
      initLibraryCommand({
        rootPageId: TEST_LIBRARY_ID,
        exportDirs: [expDir],
      }),
    );
    expect(initRes.exports).toHaveLength(1);

    const repoUrl = "https://github.com/acme/my-skills-demo.git";
    const sha = "abababababababababababababababababababab";
    fakeUpstream.setRepo(repoUrl, "main", sha, [
      {
        path: "skills/s1/SKILL.md",
        bytes: new TextEncoder().encode('---\nname: "s1"\ndescription: "Skill 1"\n---\n\n# S1\n'),
        executable: false,
      },
      {
        path: "skills/s2/SKILL.md",
        bytes: new TextEncoder().encode('---\nname: "s2"\ndescription: "Skill 2"\n---\n\n# S2\n'),
        executable: false,
      },
      {
        path: "skills/r1/SKILL.md",
        bytes: new TextEncoder().encode('---\nname: "r1"\ndescription: "Router 1"\n---\n\n# R1\n'),
        executable: false,
      },
    ]);

    const added = await runWithFake(
      addSourceCommand({
        repoUrl,
        name: "my-skills-demo",
        visibility: "discoverable",
        scenes: ["ops"],
      }),
    );
    expect(added.registeredSkills.sort()).toEqual(["r1", "s1", "s2"]);

    // Because init defaulted to prefetch="discoverable", skill-catalog is immediately synthesized AND all 3 have ready store paths!
    const expEntries1 = await fsp.readdir(expDir);
    expect(expEntries1).toEqual(["skill-catalog"]);
    const opsRef = await fsp.readFile(
      nodePath.join(expDir, "skill-catalog/references/ops.md"),
      "utf8",
    );
    expect(opsRef).toContain(
      `Load a skill by reading \`${nodePath.join(homeDir, "by-name")}/<name>/SKILL.md\`.`,
    );
    expect(opsRef).not.toContain("Entry:");
    expect(opsRef).not.toContain("ntn-skills load");
    expect((await fsp.readdir(nodePath.join(homeDir, "by-name"))).sort()).toEqual([
      "r1",
      "s1",
      "s2",
    ]);

    // Batch promote s1 & r1 to always, mark r1 as router, and batch add scene 'automation' to entire source
    const batch1 = await runWithFake(
      setSkillMetaCommand({
        names: ["s1", "r1"],
        visibility: "always",
      }),
    );
    expect(batch1.updatedSkills).toEqual(["r1", "s1"]);

    await runWithFake(setSkillMetaCommand({ name: "r1", kind: "router" }));
    const batchSrc = await runWithFake(
      setSkillMetaCommand({
        sourceQuery: "my-skills-demo",
        addScenes: ["automation"],
      }),
    );
    expect(batchSrc.updatedSkills).toEqual(["r1", "s1", "s2"]);

    const expEntries2 = (await fsp.readdir(expDir)).sort();
    expect(expEntries2).toEqual(["r1", "s1", "skill-catalog"]);
  });

  test("13. in-place local incubation inside export dir (~/.agents/skills/<temp>) seamlessly adopts into Notion as always symlink or discoverable catalog entry", async () => {
    const expDir = nodePath.join(tmpRoot, "incubate-export");
    await runWithFake(
      initLibraryCommand({
        rootPageId: TEST_LIBRARY_ID,
        exportDirs: [expDir],
      }),
    );

    const incAlwaysDir = nodePath.join(expDir, "local-proto-always");
    await fsp.mkdir(nodePath.join(incAlwaysDir, "scripts"), { recursive: true });
    await fsp.writeFile(
      nodePath.join(incAlwaysDir, "SKILL.md"),
      '---\nname: "local-proto-always"\ndescription: "Incubated locally then promoted to always"\n---\n\n# Local Proto Always\n',
    );
    await fsp.writeFile(
      nodePath.join(incAlwaysDir, "scripts/check.sh"),
      "#!/usr/bin/env bash\necho ok\n",
      { mode: 0o755 },
    );

    // Background sync during local incubation leaves the plain directory untouched AND surfaces it in localPending!
    const syncDuringInc = await runWithFake(syncCommand({ full: true, dedupeWindowMs: 0 }));
    expect((await fsp.lstat(incAlwaysDir)).isSymbolicLink()).toBe(false);
    expect(syncDuringInc.pulled).toEqual({ added: [], updated: [], removed: [] });
    expect(syncDuringInc.localPending.unmanagedLocalSkills.map((u) => u.name)).toEqual([
      "local-proto-always",
    ]);

    // Promote to Notion as `always` -> adopts in-place without ConflictError and turns into a managed symlink!
    const adoptedA = await runWithFake(
      createNewSkillCommand({
        dir: incAlwaysDir,
        visibility: "always",
        scenes: ["ops"],
      }),
    );
    expect(adoptedA.adoptedSourceDir).toBe(true);
    expect(adoptedA.uploadedFiles).toBe(1);
    expect((await fsp.lstat(incAlwaysDir)).isSymbolicLink()).toBe(true);
    expect(await fsp.readFile(nodePath.join(incAlwaysDir, "scripts/check.sh"), "utf8")).toContain(
      "echo ok",
    );

    // Case B: Incubate plain unmanaged skill folder inside expDir, then adopt as `discoverable` -> moves plain dir to Trash & enters skill-catalog!
    const incDiscDir = nodePath.join(expDir, "local-proto-disc");
    await fsp.mkdir(incDiscDir, { recursive: true });
    await fsp.writeFile(
      nodePath.join(incDiscDir, "SKILL.md"),
      '---\nname: "local-proto-disc"\ndescription: "Incubated locally then adopted as discoverable"\n---\n\n# Local Proto Discoverable\n',
    );
    const adoptedB = await runWithFake(
      createNewSkillCommand({
        dir: incDiscDir,
        visibility: "discoverable",
        scenes: ["coding"],
      }),
    );
    expect(adoptedB.adoptedSourceDir).toBe(true);
    expect(await fsp.lstat(incDiscDir).catch(() => null)).toBeNull();
    const codingCatalog = await fsp.readFile(
      nodePath.join(expDir, "skill-catalog/references/coding.md"),
      "utf8",
    );
    expect(codingCatalog).toContain("local-proto-disc");

    await fsp.mkdir(nodePath.dirname(configPath), { recursive: true });
    await fsp.writeFile(
      nodePath.join(nodePath.dirname(configPath), "credentials.env"),
      "NOTION_TOKEN=ntn_test_token\n",
      { mode: 0o600 },
    );
    // Open an edit workdir without pushing -> sync surfaces it in localPending.openWorkdirs; steady sync reports pulled=empty
    const openWork = await runWithFake(editOrPullSkillCommand({ name: "local-proto-always" }));
    const syncWithOpenWork = await runWithFake(syncCommand({ dedupeWindowMs: 0 }));
    expect(syncWithOpenWork.pulled).toEqual({ added: [], updated: [], removed: [] });
    expect(syncWithOpenWork.localPending.unmanagedLocalSkills).toEqual([]);
    expect(syncWithOpenWork.localPending.openWorkdirs.map((w) => w.skillName)).toEqual([
      "local-proto-always",
    ]);
    await moveToSystemTrash(openWork.workdir);

    const doc = await runWithFake(doctorCommand({}));
    const expCheck = doc.checks.find((c) => c.name.startsWith("export:"));
    expect(expCheck?.status).toBe("pass");
  });

  test("14. Grok Box style ${HOME}/agent-data/workflows:copy + ~/.agents/skills:symlink dual export targets, literal ${HOME} expansion, and doctor managed-copy recognition", async () => {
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
        { dir: "~/.agents/skills", profiles: ["default"], default_only: true, mode: "symlink" },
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
      expect((await fsp.lstat(nodePath.join(agentsDir, "box-daily-check"))).isSymbolicLink()).toBe(
        true,
      );
      expect(
        (await fsp.lstat(nodePath.join(workflowsDir, "box-daily-check"))).isSymbolicLink(),
      ).toBe(false);
      expect((await fsp.lstat(nodePath.join(workflowsDir, "box-daily-check"))).isDirectory()).toBe(
        true,
      );
      expect((await fsp.lstat(nodePath.join(workflowsDir, "skill-catalog"))).isSymbolicLink()).toBe(
        false,
      );
      expect(
        await fsp.readFile(nodePath.join(workflowsDir, "skill-catalog/references/ops.md"), "utf8"),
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

  test("15. XDG_DATA_HOME and XDG_CONFIG_HOME act as native defaults for store/config/credentials without custom NTN_SKILLS_* vars", async () => {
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
      expect(paths.manifestPath).toBe(nodePath.join(customXdgData, "ntn-skills", "manifest.json"));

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
      expect((await fsp.stat(nodePath.join(customXdgData, "custom-skills"))).isDirectory()).toBe(
        true,
      );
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

  test("16. Legacy stale Files.SHA256 property does not trigger false remote drift when decoded remote bytes match baseline, while real remote edits still block push", async () => {
    await runWithFake(
      initLibraryCommand({
        rootPageId: TEST_LIBRARY_ID,
        exportDirs: [exportDir],
      }),
    );

    const srcDir = nodePath.join(tmpRoot, "legacy-skill-src");
    await fsp.mkdir(nodePath.join(srcDir, "references"), { recursive: true });
    await fsp.writeFile(
      nodePath.join(srcDir, "SKILL.md"),
      [
        "---",
        "name: legacy-hash-skill",
        "description: Skill with legacy file sha256 property",
        "---",
        "",
        "# Legacy Skill",
        "",
      ].join("\n"),
    );
    await fsp.writeFile(
      nodePath.join(srcDir, "references", "checklist.md"),
      "# Checklist v1\n- item a\n",
    );

    await runWithFake(
      createNewSkillCommand({
        dir: srcDir,
        visibility: "always",
        adopt: false,
      }),
    );

    // Simulate a V1-migrated Files row where the Notion SHA256 text property holds a stale hash,
    // while the actual Notion page body blocks still decode to "# Checklist v1\n- item a\n".
    const fileRec = [...fakeNotion.files.values()].find(
      (f) => f.path === "references/checklist.md",
    );
    expect(fileRec).toBeDefined();
    if (!fileRec) throw new Error("Expected supporting file record");
    fakeNotion.files.set(fileRec.id, {
      ...fileRec,
      sha256: "832626ea00000000000000000000000000000000000000000000000000000000",
    });

    await runWithFake(syncCommand({ full: true }));
    const editRes = await runWithFake(editOrPullSkillCommand({ name: "legacy-hash-skill" }));
    await fsp.writeFile(
      nodePath.join(editRes.workdir, "references", "checklist.md"),
      "# Checklist v2\n- item a\n- item b\n",
    );

    // Remote diff verifies decoded remote bytes against baseline -> 0 false drift!
    const diffClean = await runWithFake(
      diffWorkdirCommand({ workdir: editRes.workdir, remote: true }),
    );
    expect(diffClean.remoteDrifted).toBe(false);

    // Push succeeds without --force and self-heals the Notion Files.SHA256 property!
    const pushRes = await runWithFake(pushWorkdirCommand({ workdir: editRes.workdir }));
    expect(pushRes.updatedFiles).toBe(1);
    expect(pushRes.workdirCleaned).toBe(true);
    const healedRec = fakeNotion.files.get(fileRec.id);
    expect(healedRec?.sha256).toBe(sha256Hex("# Checklist v2\n- item a\n- item b\n"));

    // Conversely, if someone genuinely edits the remote file body after baseline, push is blocked!
    const editRes2 = await runWithFake(editOrPullSkillCommand({ name: "legacy-hash-skill" }));
    await fsp.writeFile(
      nodePath.join(editRes2.workdir, "references", "checklist.md"),
      "# Checklist v3 (local)\n",
    );
    fakeNotion.fileBodies.set(fileRec.id, "```markdown\n# Concurrent remote change\n```");
    fakeNotion.files.set(fileRec.id, {
      ...(fakeNotion.files.get(fileRec.id) ?? fileRec),
      sha256: sha256Hex("# Concurrent remote change\n"),
    });

    const diffDrifted = await runWithFake(
      diffWorkdirCommand({ workdir: editRes2.workdir, remote: true }),
    );
    expect(diffDrifted.remoteDrifted).toBe(true);
    await expect(runWithFake(pushWorkdirCommand({ workdir: editRes2.workdir }))).rejects.toThrow(
      /drifted since edit baseline/,
    );
  });

  test("17. Cold-sync fault isolation skips broken upstream source without blocking healthy skills, listSources works on cold catalog, and Tailscale/LAN URLs bypass proxy", async () => {
    // 17a. Proxy bypass classifier for Tailscale / LAN vs public GitHub
    expect(shouldBypassProxyForUrl("https://ags-mini.tail9146e0.ts.net/jackie/workos.git")).toBe(
      true,
    );
    expect(shouldBypassProxyForUrl("http://100.88.12.34:8080/repo.git")).toBe(true);
    expect(shouldBypassProxyForUrl("http://192.168.1.50/git/skills.git")).toBe(true);
    expect(shouldBypassProxyForUrl("git@mini:jackie/skills.git")).toBe(true);
    expect(shouldBypassProxyForUrl("https://github.com/yoyooyooo/ntn-skills.git")).toBe(false);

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
  });

  test("18. disable-model-invocation frontmatter maps to manual visibility by default and overrides repo-wide --discoverable import", async () => {
    expect(
      parseSkillFrontmatter(
        "---\nname: s-a\ndescription: desc\ndisable-model-invocation: true\n---\n# Body\n",
      ).disableModelInvocation,
    ).toBe(true);
    expect(
      parseSkillFrontmatter(
        "---\nname: s-b\ndescription: desc\ndisable-model-invocation: 'yes'\n---\n# Body\n",
      ).disableModelInvocation,
    ).toBe(true);
    expect(
      parseSkillFrontmatter(
        "---\nname: s-c\ndescription: desc\ndisable-model-invocation: false\nmetadata:\n  disable-model-invocation: true\n---\n# Body\n",
      ).disableModelInvocation,
    ).toBe(false);

    const prevUmask = process.umask(0o002);
    try {
      await runWithFake(
        initLibraryCommand({
          rootPageId: TEST_LIBRARY_ID,
          exportDirs: [exportDir],
        }),
      );
    } finally {
      process.umask(prevUmask);
    }
    if (process.platform !== "win32") {
      const cfgStat = await fsp.stat(configPath);
      expect(cfgStat.mode & 0o777).toBe(0o600);
    }

    // (a) createNewSkillCommand defaults to manual when disable-model-invocation: true, unless visibility is explicitly provided
    const manualNativeDir = nodePath.join(tmpRoot, "manual-native-skill");
    await fsp.mkdir(manualNativeDir, { recursive: true });
    await fsp.writeFile(
      nodePath.join(manualNativeDir, "SKILL.md"),
      [
        "---",
        'name: "manual-only-draft"',
        'description: "Explicitly invoked rehearsal skill"',
        "disable-model-invocation: true",
        "---",
        "",
        "# Manual Only Draft",
      ].join("\n"),
    );

    const createdManual = await runWithFake(
      createNewSkillCommand({
        dir: manualNativeDir,
        adopt: false,
      }),
    );
    expect(createdManual.visibility).toBe("manual");

    const manualLoaded = await runWithFake(loadSkillCommand({ name: "manual-only-draft" }));
    expect(manualLoaded.entry.visibility).toBe("manual");
    const roundtrippedMd = await fsp.readFile(
      nodePath.join(manualLoaded.storeDir, "SKILL.md"),
      "utf8",
    );
    expect(roundtrippedMd).toContain("disable-model-invocation: true");

    const explicitOverrideDir = nodePath.join(tmpRoot, "explicit-discoverable-skill");
    await fsp.mkdir(explicitOverrideDir, { recursive: true });
    await fsp.writeFile(
      nodePath.join(explicitOverrideDir, "SKILL.md"),
      [
        "---",
        'name: "explicit-override-draft"',
        'description: "Caller explicitly requested discoverable"',
        'disable-model-invocation: "true"',
        "---",
        "",
        "# Explicit Override",
      ].join("\n"),
    );

    const createdOverride = await runWithFake(
      createNewSkillCommand({
        dir: explicitOverrideDir,
        visibility: "discoverable",
        scenes: ["ops"],
        adopt: false,
      }),
    );
    expect(createdOverride.visibility).toBe("discoverable");

    // (b) addSourceCommand with visibility: "discoverable" keeps normal skills discoverable while forcing disable-model-invocation: true child skills to manual
    const mixedRepoUrl = "https://github.com/acme/mixed-invocation-skills.git";
    const mixedCommit = "1234567890abcdef1234567890abcdef12345678";
    fakeUpstream.setRepo(mixedRepoUrl, "main", mixedCommit, [
      {
        path: "skills/normal-ops/SKILL.md",
        bytes: new TextEncoder().encode(
          '---\nname: "normal-ops"\ndescription: "Auto-routed ops skill"\n---\n\n# Normal Ops\n',
        ),
        executable: false,
      },
      {
        path: "skills/blind-rehearsal/SKILL.md",
        bytes: new TextEncoder().encode(
          '---\nname: "blind-rehearsal"\ndescription: "Operator-triggered rehearsal"\ndisable-model-invocation: true\n---\n\n# Blind Rehearsal\n',
        ),
        executable: false,
      },
    ]);

    const addedMixed = await runWithFake(
      addSourceCommand({
        repoUrl: mixedRepoUrl,
        name: "mixed-invocation",
        visibility: "discoverable",
        scenes: ["ops"],
      }),
    );
    expect(addedMixed.registeredSkills.sort()).toEqual(["blind-rehearsal", "normal-ops"]);

    const foundDiscoverable = await runWithFake(findSkillsCommand({ visibility: "discoverable" }));
    expect(foundDiscoverable.map((e) => e.name).sort()).toEqual([
      "explicit-override-draft",
      "normal-ops",
    ]);

    const foundManual = await runWithFake(findSkillsCommand({ visibility: "manual" }));
    expect(foundManual.map((e) => e.name).sort()).toEqual(["blind-rehearsal", "manual-only-draft"]);

    const opsCatalogRef = await fsp.readFile(
      nodePath.join(exportDir, "skill-catalog/references/ops.md"),
      "utf8",
    );
    expect(opsCatalogRef).toContain("normal-ops");
    expect(opsCatalogRef).toContain("explicit-override-draft");
    expect(opsCatalogRef).not.toContain("blind-rehearsal");
    expect(opsCatalogRef).not.toContain("manual-only-draft");

    const loadedRehearsal = await runWithFake(loadSkillCommand({ name: "blind-rehearsal" }));
    expect(
      await fsp.readFile(nodePath.join(loadedRehearsal.storeDir, "SKILL.md"), "utf8"),
    ).toContain("disable-model-invocation: true");
  });

  test("19. exact skills allowlist selects discoverable/manual/cross-profile skills by name or slug, skips global always & default router, warns on missing, and auto-materializes manual skills", async () => {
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
    const crossProfileDir = await makeSeed("cross-prof", "cross-profile-only", "# Cross Profile");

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
    expect(focusedEntries).toEqual(["Fancy Tool Suite", "cross-profile-only", "manual-secret-ops"]);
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
  });

  test("20. include_requires recursively expands multi-hop & cyclic dependencies and exclude filters both explicit and global modes", async () => {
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

    const makeSkill = async (name: string, visibility: "always" | "discoverable" | "manual") => {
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
  });

  test("21. copy mode safely coexists with unmanaged foreign directories across add, update, withdrawal, and blocks same-name overwrite", async () => {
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
    expect(await fsp.readFile(nodePath.join(mixedDir, "alpha-copy/SKILL.md"), "utf8")).toContain(
      "# Alpha v1",
    );
    const alphaMarker = JSON.parse(
      await fsp.readFile(nodePath.join(mixedDir, "alpha-copy/.ntn-managed-copy.json"), "utf8"),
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
    expect(await fsp.readFile(nodePath.join(mixedDir, "alpha-copy/SKILL.md"), "utf8")).toContain(
      "# Alpha v2 Updated",
    );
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
  });

  test("22. bundles composition (with cycle guard), config.include_exports with fault isolation, doctor inspection, and export --spec 3 JSON shapes with relative paths", async () => {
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
    expect(doc.checks.some((c) => c.name === "include_exports" && c.status === "warn")).toBe(true);
    expect(
      doc.checks.some(
        (c) =>
          c.name === `export:${nodePath.join(specDir, "out-from-include")}` && c.status === "pass",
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
        { dir: "./rel-arr-2", bundles: ["base-pack"], skills: ["skill-three"], mode: "symlink" },
      ]),
    );
    const resArr = await runWithFake(exportCommand({ specPath: specArrPath }));
    expect(resArr.targets.length).toBe(2);
    expect((await fsp.readdir(nodePath.join(specDir, "rel-arr-1"))).sort()).toEqual(["skill-one"]);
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
    expect((await fsp.readdir(nodePath.join(specDir, "rel-single"))).sort()).toEqual(["skill-two"]);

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
      kind: "skill",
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
    const dupErr = await runWithFake(exportCommand({ specPath: dupSpecPath }).pipe(Effect.flip));
    expect(dupErr._tag).toBe("ConfigError");
  });

  test("23. markdownToBlocks preserves nested list hierarchy (2-level Notion cap), concurrent sibling has_children prefetch keeps deterministic order, and sync skips redundant GET /v1/pages", async () => {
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
      ["- top item", "  - child a", "  - grand a1", "  - tabbed child b", "- next top"].join("\n"),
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
    const renderedConcurrent = await renderBlocksToMarkdown(siblingTopBlocks, async (blockId) => {
      activeFetches++;
      peakConcurrency = Math.max(peakConcurrency, activeFetches);
      const idx = Number(blockId.replace("item-", ""));
      await new Promise((r) => setTimeout(r, (6 - idx) * 8));
      activeFetches--;
      return [
        {
          id: `child-${idx}`,
          type: "bulleted_list_item",
          has_children: false,
          bulleted_list_item: { rich_text: [{ type: "text", plain_text: `Sub ${idx + 1}` }] },
        },
      ];
    });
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
    await runWithFake(createNewSkillCommand({ dir: seedDir, visibility: "always", adopt: false }));
    fakeNotion.readSkillBodyCalls.length = 0;
    fakeNotion.clockMs += 180_000;
    for (const [id, sk] of fakeNotion.skills.entries()) {
      fakeNotion.skills.set(id, { ...sk, lastEditedTime: fakeNotion.minuteTruncatedIso() });
    }
    await runWithFake(syncCommand({ dedupeWindowMs: 0 }));
    expect(fakeNotion.readSkillBodyCalls.length).toBeGreaterThan(0);
    expect(fakeNotion.readSkillBodyCalls.every((c) => c.skipPageMeta === true)).toBe(true);
  });

  test("24. syncCommand isolates per-entry export conflicts without blocking catalog, by-name, manifest, MCP, or healthy exports", async () => {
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
    expect((await fsp.lstat(nodePath.join(exportDir, "stale-always"))).isSymbolicLink()).toBe(true);

    // Pre-seed two non-managed conflicting entries in exportDir:
    // 1) external non-managed symlink (`agent-kit -> <external>`)
    // 2) non-managed plain directory (`imile-deploy/SKILL.md`, no .ntn-managed-copy.json)
    const externalAgentKitDir = nodePath.join(tmpRoot, "external-agent-kit");
    await fsp.mkdir(externalAgentKitDir, { recursive: true });
    const externalAgentKitBody = "# External Agent Kit (Untouched)\n";
    await fsp.writeFile(
      nodePath.join(externalAgentKitDir, "SKILL.md"),
      externalAgentKitBody,
      "utf8",
    );
    const conflictSymlinkPath = nodePath.join(exportDir, "agent-kit");
    await fsp.symlink(externalAgentKitDir, conflictSymlinkPath);

    const conflictDirPath = nodePath.join(exportDir, "imile-deploy");
    await fsp.mkdir(conflictDirPath, { recursive: true });
    const conflictDirBody = "# Local Unmanaged Imile Deploy (Untouched)\n";
    await fsp.writeFile(nodePath.join(conflictDirPath, "SKILL.md"), conflictDirBody, "utf8");

    // Advance Notion server clock and stage remote changes directly in FakeNotionBackend:
    // - Demote `stale-always` -> discoverable (should be reaped from exportDir)
    // - Add conflicting `always` skills (`agent-kit`, `imile-deploy`)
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
        kind: "skill",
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
      name: "agent-kit",
      description: "Notion agent-kit conflicting with external symlink",
      visibility: "always",
      body: "# Notion Agent Kit\n",
    });
    addRemoteSkill({
      name: "imile-deploy",
      description: "Notion imile-deploy conflicting with unmanaged directory",
      visibility: "always",
      body: "# Notion Imile Deploy\n",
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
      "agent-kit",
      "healthy-always",
      "imile-deploy",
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
    expect(exportNames).toEqual(["agent-kit", "healthy-always", "imile-deploy", "skill-catalog"]);
    expect((await fsp.lstat(nodePath.join(exportDir, "healthy-always"))).isSymbolicLink()).toBe(
      true,
    );
    expect(
      await fsp.readFile(nodePath.join(exportDir, "healthy-always", "SKILL.md"), "utf8"),
    ).toContain("# Healthy Always");
    expect((await fsp.lstat(nodePath.join(exportDir, "skill-catalog"))).isSymbolicLink()).toBe(
      true,
    );
    expect(
      await fsp.readFile(nodePath.join(exportDir, "skill-catalog", "references", "ops.md"), "utf8"),
    ).toContain("new-skill");
    expect(await fsp.lstat(nodePath.join(exportDir, "stale-always")).catch(() => null)).toBeNull();

    // 4. Both non-managed conflicting entries remain completely untouched (0 overwrite)
    expect((await fsp.lstat(conflictSymlinkPath)).isSymbolicLink()).toBe(true);
    expect(await fsp.readlink(conflictSymlinkPath)).toBe(externalAgentKitDir);
    expect(await fsp.readFile(nodePath.join(externalAgentKitDir, "SKILL.md"), "utf8")).toBe(
      externalAgentKitBody,
    );

    expect((await fsp.lstat(conflictDirPath)).isDirectory()).toBe(true);
    expect(
      await fsp.stat(nodePath.join(conflictDirPath, ".ntn-managed-copy.json")).catch(() => null),
    ).toBeNull();
    expect(await fsp.readFile(nodePath.join(conflictDirPath, "SKILL.md"), "utf8")).toBe(
      conflictDirBody,
    );

    // 5. SyncReport.warnings clearly reports both skipped conflicts with paths and details
    const symlinkWarn = syncReport.warnings.find(
      (w) => w.includes("agent-kit") && w.includes("non-managed symlink"),
    );
    const dirWarn = syncReport.warnings.find(
      (w) => w.includes("imile-deploy") && w.includes("non-managed directory"),
    );
    expect(symlinkWarn).toBeDefined();
    expect(symlinkWarn).toContain(conflictSymlinkPath);
    expect(symlinkWarn).toContain(externalAgentKitDir);
    expect(dirWarn).toBeDefined();
    expect(dirWarn).toContain(conflictDirPath);

    // 6. doctorCommand still reports `warn` on the export directory exposing both unmanaged entries
    const doctorReport = await runWithFake(doctorCommand({}));
    expect(doctorReport.ok).toBe(true);
    const expCheck = doctorReport.checks.find((c) => c.name === `export:${exportDir}`);
    expect(expCheck?.status).toBe("warn");
    expect(expCheck?.detail).toContain("agent-kit");
    expect(expCheck?.detail).toContain("imile-deploy");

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
      "agent-kit:foreign_symlink",
      "imile-deploy:foreign_directory",
    ]);
    expect(skippedResult.warnings).toHaveLength(2);
    expect(skippedResult.exportedDirs).toEqual([nodePath.join(exportDir, "healthy-always")]);
  });

  test("25. stale mainHashCache eviction after remote previewHash/revision update, settled=false finalization outside delta window, and real web-edit preservation across metadata edits", async () => {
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

    const alphaId = [...fakeNotion.skills.values()].find((s) => s.name === "alpha-preview")!.id;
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
    expect(catAfterWarn1.libraries[TEST_LIBRARY_ID]!.mainHashCache[alphaId]?.settled).toBe(false);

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
    expect(catBetaUnsettled.libraries[TEST_LIBRARY_ID]!.mainHashCache[betaId]?.settled).toBe(false);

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
    expect(catBetaSettled.libraries[TEST_LIBRARY_ID]!.mainHashCache[betaId]?.settled).toBe(true);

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
  });

  test("26. upstream apply self-heals interrupted writeSkillBody-before-updateSkillProps partial state while still blocking genuine web preview drift", async () => {
    await runWithFake(
      initLibraryCommand({
        rootPageId: TEST_LIBRARY_ID,
        exportDirs: [exportDir],
      }),
    );

    const repoUrl = "https://github.com/acme/partial-apply-skills";
    const commit1 = "b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1";
    const commit2 = "b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2";
    const skillA_v1 = "---\nname: heal-me\ndescription: Heal v1\n---\n\n# Heal v1\n";
    const skillA_v2 =
      "---\nname: heal-me\ndescription: Heal v2\n---\n\n# Heal v2\n\n- parent\n  - nested child\n";
    const skillB_v1 = "---\nname: drifted-me\ndescription: Drift v1\n---\n\n# Drift v1\n";
    const skillB_v2 = "---\nname: drifted-me\ndescription: Drift v2\n---\n\n# Drift v2\n";

    const enc = (t: string) => new TextEncoder().encode(t);
    fakeUpstream.setRepo(repoUrl, "main", commit1, [
      { path: "skills/heal-me/SKILL.md", bytes: enc(skillA_v1), executable: false },
      { path: "skills/drifted-me/SKILL.md", bytes: enc(skillB_v1), executable: false },
    ]);

    await runWithFake(addSourceCommand({ repoUrl, name: "PartialApplyRepo" }));
    await runWithFake(syncCommand({ dedupeWindowMs: 0, nowMs: fakeNotion.clockMs }));

    const healId = [...fakeNotion.skills.values()].find((s) => s.name === "heal-me")!.id;
    const driftId = [...fakeNotion.skills.values()].find((s) => s.name === "drifted-me")!.id;

    // Advance upstream to commit2
    fakeUpstream.setRepo(repoUrl, "main", commit2, [
      { path: "skills/heal-me/SKILL.md", bytes: enc(skillA_v2), executable: false },
      { path: "skills/drifted-me/SKILL.md", bytes: enc(skillB_v2), executable: false },
    ]);

    // Simulate interrupted first upstream apply on `heal-me`:
    // body blocks were already written as commit2's rendered Notion markdown,
    // while `Preview Hash` & `Revision` properties were NOT yet updated!
    fakeNotion.clockMs += 120_000;
    const renderedTargetA = await renderBlocksToMarkdown(
      markdownToBlocks("# Heal v2\n\n- parent\n  - nested child"),
      async () => [],
    );
    fakeNotion.skillBodies.set(healId, {
      ...fakeNotion.skillBodies.get(healId)!,
      rawMarkdown: renderedTargetA,
      lastEditedTime: fakeNotion.minuteTruncatedIso(),
    });
    // Meanwhile `drifted-me` has a genuine human web edit that does NOT match commit2!
    fakeNotion.skillBodies.set(driftId, {
      ...fakeNotion.skillBodies.get(driftId)!,
      rawMarkdown: "# Genuine Human Web Edit",
      lastEditedTime: fakeNotion.minuteTruncatedIso(),
    });

    const applyRes = await runWithFake(
      upstreamCheckOrApplyCommand({ apply: true, sourceQuery: "PartialApplyRepo" }),
    );
    const repoRes = applyRes.sources.find((r) => r.sourceName === "PartialApplyRepo")!;
    // `heal-me` self-healed cleanly with matching previewHash & updated description, 0 drift warning!
    expect(repoRes.previewDriftWarnings.some((w) => w.includes("heal-me"))).toBe(false);
    expect(fakeNotion.skills.get(healId)!.previewHash).toBe(sha256Hex(renderedTargetA));
    expect(fakeNotion.skills.get(healId)!.description).toBe("Heal v2");

    // `drifted-me` still blocked silent overwrite and emitted a previewDriftWarning!
    expect(repoRes.previewDriftWarnings.some((w) => w.includes("drifted-me"))).toBe(true);
    expect(fakeNotion.skillBodies.get(driftId)!.rawMarkdown).toBe("# Genuine Human Web Edit");
  });

  test("27. createNewSkillCommand preserves nested YAML metadata & HTML comments roundtrip, honors explicit adopt=false (--no-adopt), and reports export-root placement", async () => {
    await runWithFake(
      initLibraryCommand({
        rootPageId: TEST_LIBRARY_ID,
        exportDirs: [exportDir],
      }),
    );

    const rexSkillMd = [
      "---",
      "name: rex-test",
      "description: Use the rex CLI to manage Rex sessions, open tabs, arrange panes, run commands, inspect terminal output, and control connected Rex apps.",
      "metadata:",
      '  rex-stub: "2"',
      "---",
      '<!-- Installed by "rex skill setup". Remove it with "rex skill remove". -->',
      "",
      "Run `rex __internal skill --feature-session-naming=false` and follow the guide it prints. The guide comes from",
      "the installed Rex CLI, so it describes the commands available in that version.",
      "",
      "If the command fails, the installed Rex version predates the guide. Start with",
      "`rex whoami --json`, then use `rex --help` and `rex COMMAND --help`.",
      "",
    ].join("\n");

    // 1) Pure Notion block roundtrip preserves nested YAML metadata and HTML comment verbatim
    const parsedRex = parseSkillFrontmatter(rexSkillMd);
    expect(parsedRex.extraLines).toEqual(["metadata:", '  rex-stub: "2"']);
    const blocks = markdownToBlocks(
      `---\n${parsedRex.extraLines.join("\n")}\n---\n\n${parsedRex.body.trim()}`,
    );
    const renderedFromNotion = await renderBlocksToMarkdown(blocks, async () => []);
    const materializedRex = applyAuthoritativeFrontmatter(
      renderedFromNotion,
      parsedRex.name!,
      parsedRex.description!,
    );
    expect(materializedRex).toContain('metadata:\n  rex-stub: "2"');
    expect(materializedRex).toContain(
      '<!-- Installed by "rex skill setup". Remove it with "rex skill remove". -->',
    );
    expect(materializedRex).toContain("`rex __internal skill --feature-session-naming=false`");
    expect(materializedRex).toContain("`rex whoami --json`");

    // 2) Export-root adopt with visibility=always replaces with managed symlink and sets exportedAtSourcePath=true
    const rexDir = nodePath.join(exportDir, "rex-test");
    await fsp.mkdir(rexDir, { recursive: true });
    await fsp.writeFile(nodePath.join(rexDir, "SKILL.md"), rexSkillMd, "utf8");
    const createdAlways = await runWithFake(
      createNewSkillCommand({
        dir: rexDir,
        visibility: "always",
        scenes: ["ops", "coding"],
      }),
    );
    expect(createdAlways.adoptedSourceDir).toBe(true);
    expect(createdAlways.adoptedFromExportRoot).toBe(true);
    expect(createdAlways.exportedAtSourcePath).toBe(true);
    expect((await fsp.lstat(rexDir)).isSymbolicLink()).toBe(true);
    const exportedContent = await fsp.readFile(nodePath.join(rexDir, "SKILL.md"), "utf8");
    expect(exportedContent).toContain('metadata:\n  rex-stub: "2"');
    expect(exportedContent).toContain(
      '<!-- Installed by "rex skill setup". Remove it with "rex skill remove". -->',
    );

    // 3) Export-root adopt with default visibility (discoverable) reports exportedAtSourcePath=false
    const discDir = nodePath.join(exportDir, "local-disc-default");
    await fsp.mkdir(discDir, { recursive: true });
    await fsp.writeFile(
      nodePath.join(discDir, "SKILL.md"),
      "---\nname: local-disc-default\ndescription: Default discoverable inside export root\n---\n\n# Body\n",
      "utf8",
    );
    const createdDisc = await runWithFake(createNewSkillCommand({ dir: discDir }));
    expect(createdDisc.visibility).toBe("discoverable");
    expect(createdDisc.adoptedSourceDir).toBe(true);
    expect(createdDisc.adoptedFromExportRoot).toBe(true);
    expect(createdDisc.exportedAtSourcePath).toBe(false);
    expect(await fsp.lstat(discDir).catch(() => null)).toBeNull();

    // 4) Explicit adopt=false (--no-adopt) inside export root keeps the local source directory untouched
    const keepDir = nodePath.join(exportDir, "local-no-adopt");
    await fsp.mkdir(keepDir, { recursive: true });
    await fsp.writeFile(
      nodePath.join(keepDir, "SKILL.md"),
      "---\nname: local-no-adopt\ndescription: Kept local with --no-adopt\n---\n\n# Keep\n",
      "utf8",
    );
    const createdNoAdopt = await runWithFake(
      createNewSkillCommand({
        dir: keepDir,
        visibility: "discoverable",
        adopt: false,
      }),
    );
    expect(createdNoAdopt.adoptedSourceDir).toBe(false);
    expect(createdNoAdopt.adoptedFromExportRoot).toBe(false);
    expect(createdNoAdopt.exportedAtSourcePath).toBe(false);
    expect((await fsp.lstat(keepDir)).isDirectory()).toBe(true);
    expect((await fsp.lstat(keepDir)).isSymbolicLink()).toBe(false);
  });
});
