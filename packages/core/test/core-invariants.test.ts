import { afterEach, beforeEach, describe, expect, test } from "bun:test";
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

  const seedFakeSkill = (args: {
    readonly name: string;
    readonly description: string;
    readonly visibility?: "always" | "discoverable" | "manual";
    readonly markdownBody: string;
    readonly enabled?: boolean;
  }): SkillRecord => {
    const id = fakeNotion.nextId();
    const iso = fakeNotion.minuteTruncatedIso();
    const rec: SkillRecord = {
      id,
      name: args.name,
      description: args.description,
      enabled: args.enabled ?? true,
      visibility: args.visibility ?? "always",
      profiles: ["default"],
      scenes: [],
      requiresIds: [],
      originSourceId: null,
      sourcePath: "",
      customMain: false,
      revision: "rev-seed",
      previewHash: "",
      lastEditedTime: iso,
    };
    fakeNotion.skills.set(id, rec);
    fakeNotion.skillBodies.set(id, {
      rawMarkdown: args.markdownBody,
      upstreamFilesMarkdown: null,
      upstreamPageId: null,
      lastEditedTime: iso,
    });
    return rec;
  };

  const mutateFakeSkill = (
    skillId: string,
    patch: {
      readonly markdownBody?: string;
      readonly revision?: string;
      readonly enabled?: boolean;
      readonly description?: string;
      readonly lastEditedTime?: string;
    },
  ) => {
    const cur = fakeNotion.skills.get(skillId)!;
    const iso = patch.lastEditedTime ?? new Date(Date.now() + 180_000).toISOString();
    fakeNotion.skills.set(skillId, {
      ...cur,
      ...(patch.revision !== undefined ? { revision: patch.revision } : {}),
      ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
      ...(patch.description !== undefined ? { description: patch.description } : {}),
      lastEditedTime: iso,
    });
    if (patch.markdownBody !== undefined) {
      const prevBody = fakeNotion.skillBodies.get(skillId);
      fakeNotion.skillBodies.set(skillId, {
        rawMarkdown: patch.markdownBody,
        upstreamFilesMarkdown: prevBody?.upstreamFilesMarkdown ?? null,
        upstreamPageId: prevBody?.upstreamPageId ?? null,
        lastEditedTime: iso,
      });
    }
  };

  const seedFakeFile = (args: {
    readonly skillId: string;
    readonly path: string;
    readonly status: "override" | "delete";
    readonly content: string;
    readonly executable?: boolean;
  }) => {
    const id = fakeNotion.nextId();
    const iso = fakeNotion.minuteTruncatedIso();
    const sha = sha256Hex(args.content);
    fakeNotion.files.set(id, {
      id,
      skillId: args.skillId,
      path: args.path,
      status: args.status,
      externalUrl: "",
      attachmentUrls: [],
      sha256: sha,
      executable: Boolean(args.executable),
      lastEditedTime: iso,
    });
    fakeNotion.fileBodies.set(id, args.content);
    return { id };
  };

  const seedFakeSource = (args: {
    readonly name: string;
    readonly repoUrl: string;
    readonly ref: string;
    readonly pinnedCommit: string;
    readonly policy: "track" | "pinned" | "manual";
  }) => {
    const id = fakeNotion.nextId();
    const iso = fakeNotion.minuteTruncatedIso();
    fakeNotion.sources.set(id, {
      id,
      name: args.name,
      repoUrl: args.repoUrl,
      ref: args.ref,
      pinnedCommit: args.pinnedCommit,
      policy: args.policy,
      enabled: true,
      lastChecked: null,
      lastEditedTime: iso,
    });
    return { id };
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

    // Ensure createNewSkillCommand ignores .cache / .state runtime dirs while fail-closing on .env secrets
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
    await fsp.writeFile(nodePath.join(secretSkillDir, ".env"), "SECRET=TOP_SECRET_VALUE\n", "utf8");
    let blockedErr: unknown = null;
    try {
      await runWithFake(createNewSkillCommand({ dir: secretSkillDir }));
    } catch (e) {
      blockedErr = e;
    }
    expect(blockedErr).not.toBeNull();
    expect(String(blockedErr)).toContain(".env");
    expect(String(blockedErr)).not.toContain("TOP_SECRET_VALUE");

    await fsp.unlink(nodePath.join(secretSkillDir, ".env"));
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
    expect(multiHit[0]?.name).toBe("github-cicd-bootstrap");
    const slugLoaded = await runWithFake(loadSkillCommand({ name: "github-cicd-bootstrap" }));
    expect(slugLoaded.entry.name).toBe("github-cicd-bootstrap");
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
    expect(focusedEntries).toEqual(["cross-profile-only", "fancy-tool-suite", "manual-secret-ops"]);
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

  test("28. sync --dry-run proves strictly zero disk writes while accurately reporting pulled, plannedMaterializations, plannedExports, plannedPrunes, localPending, and warnings", async () => {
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
    expect(dryRep.plannedPrunes?.some((p) => p.endsWith("0000000000000000oldrev1"))).toBe(true);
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
  });

  test("29. export --dry-run proves strictly zero disk writes for new targets, existing targets with removals/conflicts, and strict-mode conflict errors", async () => {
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
    await fsp.writeFile(nodePath.join(conflictEntry, "SKILL.md"), "# Foreign manual\n", "utf8");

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
    expect(skipPlan.targets[0]!.wouldSkipConflicts?.map((c) => c.name)).toEqual(["exp-manual"]);
    expect((await fsp.readdir(partialTarget)).sort()).toEqual(beforePartialEntries);

    // 3) No --to / --spec global export --dry-run delegates to sync --dry-run with zero writes
    const globalPlan = await runWithFake(exportCommand({ dryRun: true }));
    expect(globalPlan.dryRun).toBe(true);
    expect(globalPlan.targets.length).toBe(1);
    expect(globalPlan.targets[0]!.dir).toBe(exportDir);
    expect(await fsp.readFile(paths.catalogPath, "utf8")).toBe(beforeCatalogBytes);
  });

  test("30. sensitive file scanner + batch new (<dir1> <dir2>, --pending, --exclude, --include-symlinks, --dry-run, adopt-before-sync order, per-item fault isolation)", async () => {
    await runWithFake(
      initLibraryCommand({
        rootPageId: TEST_LIBRARY_ID,
        exportDirs: [exportDir],
      }),
    );
    fakeNotion.clockMs = Date.now();
    seedFakeSkill({
      name: "already-in-notion",
      description: "Existing remote skill",
      visibility: "discoverable",
      markdownBody: "# Remote\n",
    });
    await runWithFake(syncCommand({ full: true, dedupeWindowMs: 0 }));

    // A) Unit-verify sensitive file classification & symlink escape detection
    expect(classifySensitiveFile(".env")).not.toBeNull();
    expect(classifySensitiveFile("sub/.env.local")).not.toBeNull();
    expect(classifySensitiveFile(".env.production")).not.toBeNull();
    expect(classifySensitiveFile(".env.example")).toBeNull();
    expect(classifySensitiveFile(".env.sample")).toBeNull();
    expect(classifySensitiveFile(".env.template")).toBeNull();
    expect(classifySensitiveFile(".env.dist")).toBeNull();
    expect(classifySensitiveFile("certs/private.key")).not.toBeNull();
    expect(classifySensitiveFile("tls.pem")).not.toBeNull();
    expect(classifySensitiveFile("keys/id_rsa")).not.toBeNull();
    expect(classifySensitiveFile("keys/id_ed25519")).not.toBeNull();
    expect(classifySensitiveFile("keys/id_rsa.pub")).toBeNull();
    expect(classifySensitiveFile("google_credentials.json")).not.toBeNull();
    expect(classifySensitiveFile("app_secret.json")).not.toBeNull();
    expect(classifySensitiveFile("token.json")).not.toBeNull();
    expect(classifySensitiveFile("secrets.yaml")).not.toBeNull();
    expect(classifySensitiveFile(".netrc")).not.toBeNull();
    expect(
      classifySensitiveFile(
        ".npmrc",
        new TextEncoder().encode("registry=https://registry.npmjs.org/\n"),
      ),
    ).toBeNull();
    expect(
      classifySensitiveFile(
        ".npmrc",
        new TextEncoder().encode("//registry.npmjs.org/:_authToken=npm_SUPER_SECRET_123\n"),
      ),
    ).not.toBeNull();

    // Symlink escape detection
    const escapeSkillDir = nodePath.join(tmpRoot, "escape-skill");
    const outsideFile = nodePath.join(tmpRoot, "outside-secret.txt");
    await fsp.mkdir(escapeSkillDir, { recursive: true });
    await fsp.writeFile(outsideFile, "OUTSIDE_SECRET_DO_NOT_LEAK", "utf8");
    await fsp.writeFile(
      nodePath.join(escapeSkillDir, "SKILL.md"),
      "---\nname: escape-skill\ndescription: Escape\n---\n# Escape\n",
      "utf8",
    );
    await fsp.symlink(outsideFile, nodePath.join(escapeSkillDir, "leak.txt"));
    const escapeScan = await scanLocalSkillDirectory(escapeSkillDir);
    expect(escapeScan.blockedFiles.length).toBe(1);
    expect(escapeScan.blockedFiles[0]!.path).toBe("leak.txt");
    expect(escapeScan.blockedFiles[0]!.reason).toContain("escapes");

    // B) Validation errors for batch new
    let errNoArgs: unknown = null;
    try {
      await runWithFake(createNewSkillsBatchCommand({}));
    } catch (e) {
      errNoArgs = e;
    }
    expect((errNoArgs as ConfigError)._tag).toBe("ConfigError");

    let errPendingNoVis: unknown = null;
    try {
      await runWithFake(createNewSkillsBatchCommand({ pending: true }));
    } catch (e) {
      errPendingNoVis = e;
    }
    expect((errPendingNoVis as ConfigError)._tag).toBe("ConfigError");
    expect(String(errPendingNoVis)).toContain("--pending");

    let errMultiName: unknown = null;
    try {
      await runWithFake(
        createNewSkillsBatchCommand({ pending: true, visibility: "always", name: "custom" }),
      );
    } catch (e) {
      errMultiName = e;
    }
    expect((errMultiName as ConfigError)._tag).toBe("ConfigError");

    // C) Populate exportDir with rich pending scenarios
    const healthyA = nodePath.join(exportDir, "pending-alpha");
    await fsp.mkdir(healthyA, { recursive: true });
    await fsp.writeFile(
      nodePath.join(healthyA, "SKILL.md"),
      "---\nname: pending-alpha\ndescription: Healthy skill A\n---\n# Alpha\n",
      "utf8",
    );
    // .env.example MUST be allowed through!
    await fsp.writeFile(nodePath.join(healthyA, ".env.example"), "API_KEY=replace-me\n", "utf8");

    const healthyB = nodePath.join(exportDir, "pending-beta");
    await fsp.mkdir(healthyB, { recursive: true });
    await fsp.writeFile(
      nodePath.join(healthyB, "SKILL.md"),
      "---\nname: pending-beta\ndescription: Healthy skill B\n---\n# Beta\n",
      "utf8",
    );

    const excludedDir = nodePath.join(exportDir, "pending-skip-me");
    await fsp.mkdir(excludedDir, { recursive: true });
    await fsp.writeFile(
      nodePath.join(excludedDir, "SKILL.md"),
      "---\nname: Pending Skip Me\ndescription: Excluded\n---\n# Skip\n",
      "utf8",
    );

    const noSkillMdDir = nodePath.join(exportDir, "not-a-skill-folder");
    await fsp.mkdir(noSkillMdDir, { recursive: true });
    await fsp.writeFile(nodePath.join(noSkillMdDir, "README.md"), "# Random\n", "utf8");

    // Plain file inside export root (ignored silently)
    await fsp.writeFile(nodePath.join(exportDir, "random-note.txt"), "hello", "utf8");

    const sensitiveDir = nodePath.join(exportDir, "pending-leaky");
    await fsp.mkdir(sensitiveDir, { recursive: true });
    await fsp.writeFile(
      nodePath.join(sensitiveDir, "SKILL.md"),
      "---\nname: pending-leaky\ndescription: Has secret\n---\n# Leaky\n",
      "utf8",
    );
    await fsp.writeFile(
      nodePath.join(sensitiveDir, ".env"),
      "SECRET_TOKEN=NEVER_PRINT_ME\n",
      "utf8",
    );
    await fsp.writeFile(
      nodePath.join(sensitiveDir, "server.key"),
      "PRIVATE_KEY_NEVER_PRINT\n",
      "utf8",
    );

    const dupDir = nodePath.join(exportDir, "already-in-notion");
    await fsp.mkdir(dupDir, { recursive: true });
    await fsp.writeFile(
      nodePath.join(dupDir, "SKILL.md"),
      "---\nname: already-in-notion\ndescription: Conflict\n---\n# Dup\n",
      "utf8",
    );

    const externalTarget = nodePath.join(tmpRoot, "ext-linked-skill-src");
    await fsp.mkdir(externalTarget, { recursive: true });
    await fsp.writeFile(
      nodePath.join(externalTarget, "SKILL.md"),
      "---\nname: ext-linked-skill\ndescription: Linked externally\n---\n# External\n",
      "utf8",
    );
    const externalSymlink = nodePath.join(exportDir, "ext-linked-skill");
    await fsp.symlink(externalTarget, externalSymlink);

    // D) Run `new --pending --always --dry-run` -> strictly zero Notion writes and zero trash
    const beforeSkillCount = fakeNotion.skills.size;
    const dryBatch = await runWithFake(
      createNewSkillsBatchCommand({
        dirs: [healthyA], // Duplicate with --pending should deduplicate cleanly
        pending: true,
        visibility: "always",
        exclude: ["pending-skip-me"],
        dryRun: true,
      }),
    );
    expect(dryBatch.dryRun).toBe(true);
    expect(dryBatch.synced).toBe(false);
    expect(fakeNotion.skills.size).toBe(beforeSkillCount);
    expect((await fsp.lstat(healthyA)).isDirectory()).toBe(true);
    expect((await fsp.lstat(healthyA)).isSymbolicLink()).toBe(false);

    expect(dryBatch.created.map((c) => c.name).sort()).toEqual(["pending-alpha", "pending-beta"]);
    const dryAlpha = dryBatch.created.find((c) => c.name === "pending-alpha")!;
    expect(dryAlpha.fileCount).toBe(2); // SKILL.md + .env.example
    expect(dryAlpha.totalBytes).toBeGreaterThan(0);
    expect(dryAlpha.willAdopt).toBe(true);
    expect(dryAlpha.willExportAtSourcePath).toBe(true);

    expect(
      dryBatch.skipped.some(
        (s) =>
          s.name === "ext-linked-skill" &&
          s.reason === "external_symlink" &&
          s.target === externalTarget,
      ),
    ).toBe(true);
    expect(
      dryBatch.skipped.some(
        (s) => s.name === "not-a-skill-folder" && s.reason === "missing_skill_md",
      ),
    ).toBe(true);
    expect(dryBatch.skipped.some((s) => s.reason === "excluded")).toBe(true);

    const dryBlocked = dryBatch.failed.find((f) => f.name === "pending-leaky")!;
    expect(dryBlocked.blocked).toBe(true);
    expect(dryBlocked.blockedFiles.map((b) => b.path)).toEqual([".env", "server.key"]);
    expect(dryBlocked.error).not.toContain("NEVER_PRINT_ME");
    expect(dryBlocked.error).not.toContain("PRIVATE_KEY_NEVER_PRINT");

    const dryConflict = dryBatch.failed.find((f) => f.name === "already-in-notion")!;
    expect(dryConflict.conflict).toBe(true);
    expect(dryConflict.error).toContain("--overwrite");

    // E) Run LIVE `new --pending --always` -> healthy skills upload, adopt -> trash BEFORE single sync -> recreated as managed symlinks!
    const liveBatch = await runWithFake(
      createNewSkillsBatchCommand({
        pending: true,
        visibility: "always",
        exclude: ["pending-skip-me"],
      }),
    );
    expect(liveBatch.dryRun).toBe(false);
    expect(liveBatch.synced).toBe(true);
    expect(liveBatch.created.map((c) => c.name).sort()).toEqual(["pending-alpha", "pending-beta"]);
    for (const item of liveBatch.created) {
      expect(item.adoptedSourceDir).toBe(true);
      expect(item.adoptedFromExportRoot).toBe(true);
      expect(item.exportedAtSourcePath).toBe(true);
      expect((await fsp.lstat(item.dir)).isSymbolicLink()).toBe(true);
    }
    // Verify .env.example was actually uploaded & materialized into the store!
    const alphaEnvExample = await fsp.readFile(nodePath.join(healthyA, ".env.example"), "utf8");
    expect(alphaEnvExample).toBe("API_KEY=replace-me\n");

    // Verify failed items were isolated and NOT trashed
    expect(liveBatch.failed.map((f) => f.name).sort()).toEqual([
      "already-in-notion",
      "pending-leaky",
    ]);
    expect((await fsp.lstat(sensitiveDir)).isDirectory()).toBe(true);
    expect((await fsp.lstat(dupDir)).isDirectory()).toBe(true);

    // F) Explicit `--include-symlinks` picks up ext-linked-skill
    const withSym = await runWithFake(
      createNewSkillsBatchCommand({
        pending: true,
        visibility: "discoverable",
        includeSymlinks: true,
        exclude: ["pending-skip-me", "pending-leaky", "already-in-notion"],
      }),
    );
    expect(withSym.created.map((c) => c.name)).toEqual(["ext-linked-skill"]);
    expect(withSym.failed).toEqual([]);

    // G) Explicit multi-dir `<dir1> <dir2>` outside export root
    const ext1 = nodePath.join(tmpRoot, "batch-dir-1");
    const ext2 = nodePath.join(tmpRoot, "batch-dir-2");
    await fsp.mkdir(ext1, { recursive: true });
    await fsp.mkdir(ext2, { recursive: true });
    await fsp.writeFile(
      nodePath.join(ext1, "SKILL.md"),
      "---\nname: batch-dir-1\ndescription: Explicit 1\n---\n# 1\n",
      "utf8",
    );
    await fsp.writeFile(
      nodePath.join(ext2, "SKILL.md"),
      "---\nname: batch-dir-2\ndescription: Explicit 2\n---\n# 2\n",
      "utf8",
    );
    const explicitBatch = await runWithFake(
      createNewSkillsBatchCommand({ dirs: [ext1, ext2], visibility: "discoverable" }),
    );
    expect(explicitBatch.created.map((c) => c.name).sort()).toEqual(["batch-dir-1", "batch-dir-2"]);
    expect(explicitBatch.failed).toEqual([]);
    expect(explicitBatch.synced).toBe(true);
  });

  test("31. push --pending batches multiple workdirs, isolates baseline drift failures, respects --exclude, and coalesces sync", async () => {
    await runWithFake(
      initLibraryCommand({
        rootPageId: TEST_LIBRARY_ID,
        exportDirs: [exportDir],
      }),
    );

    const skA = seedFakeSkill({
      name: "work-alpha",
      description: "Alpha desc",
      visibility: "always",
      markdownBody: "# Alpha v1\n",
    });
    const skB = seedFakeSkill({
      name: "work-beta",
      description: "Beta desc",
      visibility: "always",
      markdownBody: "# Beta v1\n",
    });
    seedFakeSkill({
      name: "work-gamma",
      description: "Gamma desc",
      visibility: "always",
      markdownBody: "# Gamma v1\n",
    });
    await runWithFake(syncCommand({ full: true, dedupeWindowMs: 0 }));

    const wA = await runWithFake(editOrPullSkillCommand({ name: "work-alpha" }));
    const wB = await runWithFake(editOrPullSkillCommand({ name: "work-beta" }));
    const wC = await runWithFake(editOrPullSkillCommand({ name: "work-gamma" }));

    await fsp.writeFile(
      nodePath.join(wA.workdir, "SKILL.md"),
      "---\nname: work-alpha\ndescription: Alpha desc v2\n---\n# Alpha v2\n",
      "utf8",
    );
    await fsp.writeFile(
      nodePath.join(wB.workdir, "SKILL.md"),
      "---\nname: work-beta\ndescription: Beta desc\n---\n# Beta local edit\n",
      "utf8",
    );
    await fsp.writeFile(
      nodePath.join(wC.workdir, "SKILL.md"),
      "---\nname: work-gamma\ndescription: Gamma desc\n---\n# Gamma local edit\n",
      "utf8",
    );

    // Induce remote baseline drift on work-beta
    mutateFakeSkill(skB.id, {
      markdownBody: "# Beta concurrent remote web edit\n",
      revision: "rev-remote-drift",
      lastEditedTime: new Date(Date.now() + 180_000).toISOString(),
    });

    // 1) Dry-run preview does not push or trash anything
    const dryPush = await runWithFake(
      pushWorkdirsBatchCommand({ pending: true, exclude: ["work-gamma"], dryRun: true }),
    );
    expect(dryPush.dryRun).toBe(true);
    expect(dryPush.pushed.map((p) => p.skillName).sort()).toEqual(["work-alpha", "work-beta"]);
    expect(dryPush.skipped.map((s) => s.skillName)).toEqual(["work-gamma"]);
    expect(dryPush.synced).toBe(false);
    expect((await fsp.stat(wA.workdir)).isDirectory()).toBe(true);

    // 2) Live push --pending: work-alpha succeeds & is trashed; work-beta fails drift & is preserved; work-gamma skipped & preserved
    const livePush = await runWithFake(
      pushWorkdirsBatchCommand({ pending: true, exclude: ["work-gamma"] }),
    );
    expect(livePush.dryRun).toBe(false);
    expect(livePush.synced).toBe(true);
    expect(livePush.pushed.map((p) => p.skillName)).toEqual(["work-alpha"]);
    expect(livePush.pushed[0]!.workdirCleaned).toBe(true);
    expect(livePush.skipped.map((s) => s.skillName)).toEqual(["work-gamma"]);
    expect(livePush.failed.length).toBe(1);
    expect(livePush.failed[0]!.skillName).toBe("work-beta");
    expect(livePush.failed[0]!.code).toBe("baseline_drift");

    // Verify workA trashed, workB & workC preserved, and remote/local store updated for work-alpha
    expect(await fsp.stat(wA.workdir).catch(() => null)).toBeNull();
    expect((await fsp.stat(wB.workdir)).isDirectory()).toBe(true);
    expect((await fsp.stat(wC.workdir)).isDirectory()).toBe(true);
    expect(fakeNotion.skills.get(skA.id)!.description).toBe("Alpha desc v2");
    const exportedAlpha = await fsp.readFile(
      nodePath.join(exportDir, "work-alpha", "SKILL.md"),
      "utf8",
    );
    expect(exportedAlpha).toContain("# Alpha v2");
  });

  test("32. push plain local directory: fails without --overwrite/--to, previews exact diff in --dry-run, blocks sensitive files, overwrites both native & upstream skills, and preserves source directory", async () => {
    await runWithFake(
      initLibraryCommand({
        rootPageId: TEST_LIBRARY_ID,
        exportDirs: [exportDir],
      }),
    );

    // Seed native skill with 2 supporting files (keep-mod.md and old-del.md)
    const nativeSk = seedFakeSkill({
      name: "native-target",
      description: "Original native desc",
      visibility: "always",
      markdownBody: "# Native v1\n",
    });
    seedFakeFile({
      skillId: nativeSk.id,
      path: "references/keep-mod.md",
      status: "override",
      content: "old reference v1\n",
    });
    const oldFileRec = seedFakeFile({
      skillId: nativeSk.id,
      path: "references/old-del.md",
      status: "override",
      content: "to be deleted\n",
    });

    // Seed upstream Git-backed skill (Custom Main=false) with 2 upstream supporting files
    const upCommit = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
    const upRepo = "https://github.com/example/upstream-ow.git";
    fakeUpstream.setRepo(upRepo, "main", upCommit, [
      {
        path: "skills/up-target/SKILL.md",
        bytes: new TextEncoder().encode(
          "---\nname: up-target\ndescription: Upstream original desc\n---\n# Upstream v1\n",
        ),
        executable: false,
      },
      {
        path: "skills/up-target/scripts/keep.sh",
        bytes: new TextEncoder().encode("#!/bin/sh\necho v1\n"),
        executable: true,
      },
      {
        path: "skills/up-target/docs/remove-me.md",
        bytes: new TextEncoder().encode("# Remove me\n"),
        executable: false,
      },
    ]);
    await runWithFake(
      addSourceCommand({
        repoUrl: upRepo,
        name: "up-ow-src",
        visibility: "always",
      }),
    );
    await runWithFake(syncCommand({ full: true, dedupeWindowMs: 0 }));

    // A) Plain directory WITHOUT .ntn-skill.json -> pushWorkdirCommand fails with ConfigError guiding to --overwrite/--to
    const plainNativeDir = nodePath.join(tmpRoot, "plain-native-src");
    await fsp.mkdir(nodePath.join(plainNativeDir, "references"), { recursive: true });
    await fsp.mkdir(nodePath.join(plainNativeDir, "scripts"), { recursive: true });
    await fsp.writeFile(
      nodePath.join(plainNativeDir, "SKILL.md"),
      "---\nname: native-target\ndescription: Overwritten native desc\n---\n# Native v2 overwritten\n",
      "utf8",
    );
    await fsp.writeFile(
      nodePath.join(plainNativeDir, "references/keep-mod.md"),
      "updated reference v2\n",
      "utf8",
    );
    await fsp.writeFile(
      nodePath.join(plainNativeDir, "scripts/new.sh"),
      "#!/bin/sh\necho hello\n",
      "utf8",
    );

    let plainPushErr: unknown = null;
    try {
      await runWithFake(pushWorkdirCommand({ workdir: plainNativeDir }));
    } catch (e) {
      plainPushErr = e;
    }
    expect((plainPushErr as ConfigError)._tag).toBe("ConfigError");
    expect(String(plainPushErr)).toContain("--overwrite");

    // B) Workdir with .ntn-skill.json + mismatched --to fails with ConfigError guard
    const realWork = await runWithFake(editOrPullSkillCommand({ name: "native-target" }));
    let mismatchErr: unknown = null;
    try {
      await runWithFake(
        pushOverwriteDirectoryCommand({ dir: realWork.workdir, toSkillName: "up-target" }),
      );
    } catch (e) {
      mismatchErr = e;
    }
    expect((mismatchErr as ConfigError)._tag).toBe("ConfigError");

    // C) Sensitive file guard on overwrite (--dry-run reports blocked, live throws ConflictError)
    await fsp.writeFile(
      nodePath.join(plainNativeDir, ".env"),
      "API_KEY=DO_NOT_LEAK_OVERWRITE\n",
      "utf8",
    );
    const blockedDry = await runWithFake(
      pushOverwriteDirectoryCommand({ dir: plainNativeDir, dryRun: true }),
    );
    expect(blockedDry.blocked).toBe(true);
    expect(blockedDry.blockedFiles.map((b) => b.path)).toEqual([".env"]);

    let blockedLive: unknown = null;
    try {
      await runWithFake(pushOverwriteDirectoryCommand({ dir: plainNativeDir }));
    } catch (e) {
      blockedLive = e;
    }
    expect((blockedLive as ConflictError).kind).toBe("sensitive_files");
    expect(String(blockedLive)).not.toContain("DO_NOT_LEAK_OVERWRITE");
    await fsp.unlink(nodePath.join(plainNativeDir, ".env"));

    // D) Native skill overwrite --dry-run (0 remote writes, exact per-file diff)
    const beforeNativeRev = fakeNotion.skills.get(nativeSk.id)!.revision;
    const nativeDry = await runWithFake(
      pushOverwriteDirectoryCommand({ dir: plainNativeDir, dryRun: true }),
    );
    expect(nativeDry.overwrite).toBe(true);
    expect(nativeDry.dryRun).toBe(true);
    expect(nativeDry.targetSkillId).toBe(nativeSk.id);
    expect(nativeDry.targetSkillName).toBe("native-target");
    expect(nativeDry.descriptionChanged).toEqual({
      from: "Original native desc",
      to: "Overwritten native desc",
    });
    expect(nativeDry.willSetCustomMain).toBe(false);
    expect(nativeDry.updatedMain).toBe(true);
    expect(nativeDry.updatedFiles).toBe(3);
    expect(nativeDry.sourceDirPreserved).toBe(true);
    expect(nativeDry.items.map((i) => `${i.change}:${i.path}:${i.plannedAction}`)).toEqual([
      "modified:SKILL.md:update_skill_main",
      "modified:references/keep-mod.md:upsert_file_override",
      "deleted:references/old-del.md:archive_native_file",
      "added:scripts/new.sh:upsert_file_override",
    ]);
    expect(fakeNotion.skills.get(nativeSk.id)!.revision).toBe(beforeNativeRev);

    // E) Native skill LIVE overwrite (via explicit --to slug) -> updates remote + syncs store + PRESERVES source dir!
    const nativeLive = await runWithFake(
      pushOverwriteDirectoryCommand({ dir: plainNativeDir, toSkillName: "native-target" }),
    );
    expect(nativeLive.dryRun).toBe(false);
    expect(nativeLive.updatedMain).toBe(true);
    expect(nativeLive.updatedFiles).toBe(3);
    expect(nativeLive.workdirCleaned).toBe(false);
    expect(nativeLive.sourceDirPreserved).toBe(true);

    // Source directory MUST still exist completely untouched
    expect((await fsp.stat(plainNativeDir)).isDirectory()).toBe(true);
    expect(await fsp.readFile(nodePath.join(plainNativeDir, "scripts/new.sh"), "utf8")).toContain(
      "echo hello",
    );

    // Remote and exported store must reflect add / modify / archive
    expect(fakeNotion.files.has(oldFileRec.id)).toBe(false);
    expect(
      await fsp.readFile(nodePath.join(exportDir, "native-target/SKILL.md"), "utf8"),
    ).toContain("# Native v2 overwritten");
    expect(
      await fsp.readFile(nodePath.join(exportDir, "native-target/references/keep-mod.md"), "utf8"),
    ).toBe("updated reference v2\n");
    expect(
      await fsp.readFile(nodePath.join(exportDir, "native-target/scripts/new.sh"), "utf8"),
    ).toContain("echo hello");
    expect(
      await fsp
        .stat(nodePath.join(exportDir, "native-target/references/old-del.md"))
        .catch(() => null),
    ).toBeNull();

    // F) Upstream Git-backed skill direct overwrite (Custom Main=true + override + delete tombstone + source preserved)
    const plainUpDir = nodePath.join(tmpRoot, "plain-up-src");
    await fsp.mkdir(nodePath.join(plainUpDir, "scripts"), { recursive: true });
    await fsp.writeFile(
      nodePath.join(plainUpDir, "SKILL.md"),
      "---\nname: up-target\ndescription: Upstream customized desc\n---\n# Upstream Custom Main v2\n",
      "utf8",
    );
    await fsp.writeFile(
      nodePath.join(plainUpDir, "scripts/keep.sh"),
      "#!/bin/sh\necho customized-v2\n",
      "utf8",
    );
    await fsp.writeFile(nodePath.join(plainUpDir, "extra.md"), "# Extra overlay\n", "utf8");
    // Notice docs/remove-me.md is absent -> must generate upstream delete tombstone!

    const upDry = await runWithFake(
      pushOverwriteDirectoryCommand({ dir: plainUpDir, dryRun: true }),
    );
    expect(upDry.willSetCustomMain).toBe(true);
    expect(upDry.items.map((i) => `${i.change}:${i.path}:${i.plannedAction}`)).toEqual([
      "modified:SKILL.md:update_skill_main",
      "deleted:docs/remove-me.md:upsert_file_delete_overlay",
      "added:extra.md:upsert_file_override",
      "modified:scripts/keep.sh:upsert_file_override",
    ]);

    const upLive = await runWithFake(pushOverwriteDirectoryCommand({ dir: plainUpDir }));
    expect(upLive.dryRun).toBe(false);
    expect(upLive.willSetCustomMain).toBe(true);
    expect(upLive.workdirCleaned).toBe(false);
    expect(upLive.sourceDirPreserved).toBe(true);
    expect((await fsp.stat(plainUpDir)).isDirectory()).toBe(true);

    const updatedUpRecord = fakeNotion.skills.get(upLive.targetSkillId)!;
    expect(updatedUpRecord.customMain).toBe(true);
    expect(updatedUpRecord.description).toBe("Upstream customized desc");

    const upFiles = [...fakeNotion.files.values()].filter(
      (f) => f.skillId === upLive.targetSkillId,
    );
    expect(upFiles.some((f) => f.path === "docs/remove-me.md" && f.status === "delete")).toBe(true);
    expect(upFiles.some((f) => f.path === "extra.md" && f.status === "override")).toBe(true);
    expect(upFiles.some((f) => f.path === "scripts/keep.sh" && f.status === "override")).toBe(true);

    expect(await fsp.readFile(nodePath.join(exportDir, "up-target/SKILL.md"), "utf8")).toContain(
      "# Upstream Custom Main v2",
    );
    expect(await fsp.readFile(nodePath.join(exportDir, "up-target/extra.md"), "utf8")).toBe(
      "# Extra overlay\n",
    );
    expect(
      await fsp.stat(nodePath.join(exportDir, "up-target/docs/remove-me.md")).catch(() => null),
    ).toBeNull();
  });

  test("33. slug canonicalization, doctor non-slug warning, materialized Requires hints, and compact formatLoadedSkillBlock", async () => {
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
      runWithFake(createNewSkillCommand({ dir: cnDir, visibility: "discoverable", adopt: false })),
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
    await runWithFake(createNewSkillCommand({ dir: depDir, visibility: "manual", adopt: false }));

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
    await runWithFake(setSkillMetaCommand({ names: ["use-dep"], requireNames: ["dep-tool"] }));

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
  });

  test("34. Custom Description lock + Local Patch (@replace code-safe, @replace-all, @prepend, @append) survive upstream apply without Custom Main fork", async () => {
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
        "> Local policy: route traffic via resin.",
        "@append",
        "## Local Footer\n escalate to dispatch-task-on-multica.",
      ].join("\n"),
    );
    expect(patchedSample).toContain("> Local policy: route traffic via resin.");
    expect(patchedSample).toContain(
      "In your coding agent, open your coding agent settings and run `cursor-use status`.",
    );
    expect(patchedSample).toContain("# Cursor inside code block stays untouched under @replace");
    expect(patchedSample).toContain("## Local Footer\n escalate to dispatch-task-on-multica.");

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

    const matV1 = await fsp.readFile(nodePath.join(exportDir, "cursor-helper/SKILL.md"), "utf8");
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
    const matV2 = await fsp.readFile(nodePath.join(exportDir, "cursor-helper/SKILL.md"), "utf8");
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
    const matReset = await fsp.readFile(nodePath.join(exportDir, "cursor-helper/SKILL.md"), "utf8");
    expect(matReset).toContain('description: "EVEN MORE AGGRESSIVE UPSTREAM DESCRIPTION!"');
    expect(matReset).toContain("New v2 feature in Cursor: run `cursor-helper --v2`.");
    expect(matReset).not.toContain("Local env: use fnox secrets.");
  });

  test("35. Local Patch validation (set/sync/doctor), push --overwrite Custom Description lock, and config.local_upstreams auto-tracking", async () => {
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
    const matTypo = await fsp.readFile(nodePath.join(exportDir, "app-bundled/SKILL.md"), "utf8");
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
    const owRes = await runWithFake(
      pushOverwriteDirectoryCommand({
        dir: vendorDir,
      }),
    );
    expect(owRes.updatedMain).toBe(true);
    expect(owRes.descriptionChanged).toBeNull();
    expect(owRes.descriptionSkippedLocked).toBe(true);

    const matV2 = await fsp.readFile(nodePath.join(exportDir, "app-bundled/SKILL.md"), "utf8");
    expect(matV2).toContain('description: "Curated non-hijacking description for app-bundled."');
    expect(matV2).toContain("Run `app-cli start --v2` inside YourAgent.");

    // Re-running push --overwrite with unchanged vendor v2 files is a 0-write no-op
    const owNoop = await runWithFake(
      pushOverwriteDirectoryCommand({
        dir: vendorDir,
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
    const matV3 = await fsp.readFile(nodePath.join(exportDir, "app-bundled/SKILL.md"), "utf8");
    expect(matV3).toContain('description: "Curated non-hijacking description for app-bundled."');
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
        forceDescription: true,
      }),
    );
    expect(owForceDesc.descriptionChanged?.to).toBe("VENDOR V3 AGGRESSIVE DESCRIPTION");
  });

  test("36. Full Provenance State Machine: Notion -> Repo A (graduate) -> Repo A roundtrip -> Repo A -> Repo B (anti-retire causal migrate) -> Notion (detach --rm-from-repo) + attach --all-matching", async () => {
    const storeLayer = StoreLiveLayer({ homeDir, configPath });
    const liveGitLayer = Layer.mergeAll(
      storeLayer,
      Layer.succeed(NotionPort, fakeNotion.toService()),
      UpstreamLiveLayer.pipe(Layer.provide(storeLayer)),
    );
    const runLiveGit = <A, E>(eff: Effect.Effect<A, E, any>): Promise<A> =>
      Effect.runPromise(eff.pipe(Effect.provide(liveGitLayer)));

    const gitExec = (cwd: string, args: string[]) => {
      const r = spawnSync("git", args, {
        cwd,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
        },
        encoding: "utf8",
      });
      if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
      return r.stdout.trim();
    };

    // Set up two real local bare Git remotes (Repo A = my-skills, Repo B = standalone-cli) + working trees
    const bareA = nodePath.join(tmpRoot, "repo-a.git");
    const bareB = nodePath.join(tmpRoot, "repo-b.git");
    const workA = nodePath.join(tmpRoot, "work-repo-a");
    const workB = nodePath.join(tmpRoot, "work-repo-b");
    for (const [bare, work] of [
      [bareA, workA],
      [bareB, workB],
    ] as const) {
      await fsp.mkdir(bare, { recursive: true });
      gitExec(bare, ["init", "--bare", "-b", "main"]);
      gitExec(bare, ["config", "uploadpack.allowReachableSHA1InWant", "true"]);
      gitExec(bare, ["config", "uploadpack.allowAnySHA1InWant", "true"]);
      await fsp.mkdir(work, { recursive: true });
      gitExec(work, ["init", "-b", "main"]);
      gitExec(work, ["config", "user.name", "Test"]);
      gitExec(work, ["config", "user.email", "test@example.com"]);
      gitExec(work, ["remote", "add", "origin", `file://${bare}`]);
      await fsp.writeFile(nodePath.join(work, "README.md"), "# Test Repo\n", "utf8");
      gitExec(work, ["add", "README.md"]);
      gitExec(work, ["commit", "-m", "init"]);
      gitExec(work, ["push", "-u", "origin", "main"]);
    }

    await runLiveGit(
      initLibraryCommand({
        rootPageId: TEST_LIBRARY_ID,
        exportDirs: [exportDir],
      }),
    );

    // 1. Create helper dependency + primary Notion-native draft skill with supporting script
    const depDir = nodePath.join(tmpRoot, "draft-dep");
    await fsp.mkdir(depDir, { recursive: true });
    await fsp.writeFile(
      nodePath.join(depDir, "SKILL.md"),
      '---\nname: "helper-dep"\ndescription: "Helper dep skill"\n---\n\n# Helper Dep\n',
      "utf8",
    );
    const depCreated = await runLiveGit(
      createNewSkillCommand({ dir: depDir, visibility: "discoverable", adopt: false }),
    );

    const alphaDir = nodePath.join(tmpRoot, "draft-alpha");
    await fsp.mkdir(nodePath.join(alphaDir, "scripts"), { recursive: true });
    await fsp.writeFile(
      nodePath.join(alphaDir, "SKILL.md"),
      '---\nname: "alpha-flow"\ndescription: "Initial draft description"\n---\n\n# Alpha Flow\nRun `scripts/run.sh` in LegacyHost.\n',
      "utf8",
    );
    await fsp.writeFile(
      nodePath.join(alphaDir, "scripts/run.sh"),
      "#!/usr/bin/env bash\necho alpha-v1\n",
      { mode: 0o755 },
    );
    const alphaCreated = await runLiveGit(
      createNewSkillCommand({
        dir: alphaDir,
        visibility: "always",
        profiles: ["default"],
        scenes: ["automation"],
        adopt: false,
      }),
    );
    await runLiveGit(
      setSkillMetaCommand({
        name: "alpha-flow",
        requireNames: ["helper-dep"],
        localPatch: '@replace "LegacyHost" => "ModernAgent"',
      }),
    );
    const originalAlphaId = alphaCreated.skillId;

    // 2. Transition 1 (Notion -> Repo A): migrate --to-repo workA --source my-skills --push (auto-creates Source!)
    const dryGrad = await runLiveGit(
      migrateSkillsCommand({
        names: ["alpha-flow"],
        toRepoDir: workA,
        sourceQuery: "my-skills",
        subdir: "skills/ops",
        push: true,
        dryRun: true,
      }),
    );
    expect(dryGrad.createdSource).toBe(true);
    expect(dryGrad.items[0]?.transition).toBe("graduate");

    const gradRes = await runLiveGit(
      migrateSkillsCommand({
        names: ["alpha-flow"],
        toRepoDir: workA,
        sourceQuery: "my-skills",
        subdir: "skills/ops",
        push: true,
      }),
    );
    expect(gradRes.createdSource).toBe(true);
    expect(gradRes.reboundInNotion).toBe(true);
    expect(gradRes.items[0]?.skillId).toBe(originalAlphaId);
    expect(gradRes.items[0]?.bakedLocalPatch).toBe(true);

    // Verify Skill ID, Visibility, Scenes, Requires all survived intact, Files rows archived to 0, Local Patch baked & cleared!
    const afterGradRec = fakeNotion.skills.get(originalAlphaId)!;
    expect(afterGradRec.originSourceId).toBe(gradRes.targetSourceId);
    expect(afterGradRec.sourcePath).toBe("skills/ops/alpha-flow");
    expect(afterGradRec.visibility).toBe("always");
    expect(afterGradRec.scenes).toEqual(["automation"]);
    expect(afterGradRec.requiresIds).toEqual([depCreated.skillId]);
    expect(afterGradRec.localPatch ?? "").toBe("");
    expect([...fakeNotion.files.values()].filter((f) => f.skillId === originalAlphaId).length).toBe(
      0,
    );
    const repoAMd = await fsp.readFile(
      nodePath.join(workA, "skills/ops/alpha-flow/SKILL.md"),
      "utf8",
    );
    expect(repoAMd).toContain("Run `scripts/run.sh` in ModernAgent.");

    // 3. Transition 2 (Repo A + Notion Patch -> Repo A roundtrip):
    //    Apply a hot description & Local Patch in Notion, then solidify back into Repo A (auto-reuses skills/ops/alpha-flow!)
    await runLiveGit(
      setSkillMetaCommand({
        name: "alpha-flow",
        description: "Refined production description for alpha-flow.",
        localPatch: "@append\n## Operational Note\nAlways verify exit code 0.",
      }),
    );
    const rtRes = await runLiveGit(
      migrateSkillsCommand({
        names: ["alpha-flow"],
        toRepoDir: workA,
        push: true,
      }),
    );
    expect(rtRes.items[0]?.transition).toBe("roundtrip");
    expect(rtRes.items[0]?.destRelPath).toBe("skills/ops/alpha-flow");
    const afterRtRec = fakeNotion.skills.get(originalAlphaId)!;
    expect(afterRtRec.customDescription).toBe(false);
    expect(afterRtRec.localPatch ?? "").toBe("");
    const repoAMdV2 = await fsp.readFile(
      nodePath.join(workA, "skills/ops/alpha-flow/SKILL.md"),
      "utf8",
    );
    expect(repoAMdV2).toContain('description: "Refined production description for alpha-flow."');
    expect(repoAMdV2).toContain("## Operational Note\nAlways verify exit code 0.");

    // 4. Transition 3 (Repo A -> Repo B cross-repo migration with anti-retire causal order):
    const crossRes = await runLiveGit(
      migrateSkillsCommand({
        names: ["alpha-flow"],
        toRepoDir: workB,
        sourceQuery: "standalone-alpha",
        fromRepoDir: workA,
        push: true,
      }),
    );
    expect(crossRes.items[0]?.transition).toBe("cross_repo");
    expect(crossRes.createdSource).toBe(true);
    expect(crossRes.pushedOldRepoCommit).toBeTruthy();
    // Old directory removed from Repo A, new directory committed in Repo B
    expect(
      await fsp
        .stat(nodePath.join(workA, "skills/ops/alpha-flow"))
        .then(() => true)
        .catch(() => false),
    ).toBe(false);
    expect(
      await fsp
        .stat(nodePath.join(workB, "skills/alpha-flow/SKILL.md"))
        .then(() => true)
        .catch(() => false),
    ).toBe(true);
    // Running upstream apply across all sources does NOT retire alpha-flow!
    const upAfterCross = await runLiveGit(upstreamCheckOrApplyCommand({ apply: true }));
    expect(upAfterCross.failed).toBe(0);
    const afterCrossRec = fakeNotion.skills.get(originalAlphaId)!;
    expect(afterCrossRec.enabled).toBe(true);
    expect(afterCrossRec.originSourceId).toBe(crossRes.targetSourceId);
    expect(afterCrossRec.requiresIds).toEqual([depCreated.skillId]);

    // 5. Transition 4 (Repo B -> Notion detach with --rm-from-repo --push):
    await runLiveGit(
      setSkillMetaCommand({
        name: "alpha-flow",
        localPatch: '@replace "ModernAgent" => "DetachedNativeAgent"',
      }),
    );
    const detRes = await runLiveGit(
      detachSkillsBatchCommand({
        names: ["alpha-flow"],
        rmFromRepoDir: workB,
        push: true,
      }),
    );
    expect(detRes.detached[0]?.skillId).toBe(originalAlphaId);
    expect(detRes.detached[0]?.persistedSupportingFiles).toBe(1);
    expect(detRes.detached[0]?.bakedLocalPatch).toBe(true);
    expect(detRes.pushedOldRepoCommit).toBeTruthy();
    const afterDetRec = fakeNotion.skills.get(originalAlphaId)!;
    expect(afterDetRec.originSourceId).toBeNull();
    expect(afterDetRec.localPatch ?? "").toBe("");
    const matAfterDet = await fsp.readFile(nodePath.join(exportDir, "alpha-flow/SKILL.md"), "utf8");
    expect(matAfterDet).toContain("Run `scripts/run.sh` in DetachedNativeAgent.");

    // 6. Manual push to Repo A + upstream apply unattachedDraftMatches hint + attach --all-matching!
    await runLiveGit(
      editOrPullSkillCommand({
        name: "helper-dep",
        targetDir: nodePath.join(workA, "skills/helper-dep"),
        clean: true,
      }),
    );
    gitExec(workA, ["add", "skills/helper-dep"]);
    gitExec(workA, ["commit", "-m", "feat: add helper-dep manually"]);
    gitExec(workA, ["push", "origin", "main"]);

    const upOrphanCheck = await runLiveGit(
      upstreamCheckOrApplyCommand({ apply: true, sourceQuery: "my-skills" }),
    );
    expect(upOrphanCheck.sources[0]?.unattachedDraftMatches).toEqual(["helper-dep"]);

    const claimRes = await runLiveGit(
      attachSkillsBatchCommand({
        sourceQuery: "my-skills",
        allMatching: true,
      }),
    );
    expect(claimRes.attached.map((a) => a.skillName)).toEqual(["helper-dep"]);
    expect(fakeNotion.skills.get(depCreated.skillId)?.originSourceId).toBe(claimRes.sourceId);

    // 7. Multi-machine --push preflight: stale clean clone auto fast-forwards via git pull --ff-only
    const workA2 = nodePath.join(tmpRoot, "work-a-machine2");
    gitExec(tmpRoot, ["clone", bareA, workA2]);
    gitExec(workA2, ["config", "user.email", "test@example.com"]);
    gitExec(workA2, ["config", "user.name", "Test User"]);

    // Machine 1 advances Repo A on remote while Machine 2 stays behind
    await fsp.writeFile(nodePath.join(workA, "MACHINE1.md"), "machine 1 update\n", "utf8");
    gitExec(workA, ["add", "MACHINE1.md"]);
    gitExec(workA, ["commit", "-m", "chore: machine 1 advance"]);
    gitExec(workA, ["push", "origin", "main"]);

    // Machine 2 (stale but clean) graduates alpha-flow with --push -> auto pulls --ff-only and succeeds!
    const ffRes = await runLiveGit(
      migrateSkillsCommand({
        names: ["alpha-flow"],
        toRepoDir: workA2,
        push: true,
      }),
    );
    expect(ffRes.committedAndPushed).toBe(true);
    expect(
      await fsp
        .stat(nodePath.join(workA2, "MACHINE1.md"))
        .then(() => true)
        .catch(() => false),
    ).toBe(true);

    // 8. Diverged local branch aborts cleanly BEFORE writing files or mutating Notion
    await fsp.writeFile(nodePath.join(workA, "DIVERGE.md"), "local diverged commit\n", "utf8");
    gitExec(workA, ["add", "DIVERGE.md"]);
    gitExec(workA, ["commit", "-m", "chore: local diverged commit on machine 1"]);
    const divDir = nodePath.join(tmpRoot, "diverge-check");
    await fsp.mkdir(divDir, { recursive: true });
    await fsp.writeFile(
      nodePath.join(divDir, "SKILL.md"),
      "---\nname: diverge-check\ndescription: Diverged repo preflight guard test.\n---\n\n# diverge-check\n",
      "utf8",
    );
    const divSkill = await runLiveGit(createNewSkillCommand({ dir: divDir, visibility: "manual" }));
    let divergeErr: unknown = null;
    try {
      await runLiveGit(
        migrateSkillsCommand({
          names: ["diverge-check"],
          toRepoDir: workA,
          push: true,
        }),
      );
    } catch (e) {
      divergeErr = e;
    }
    expect(String(divergeErr)).toContain("pull --ff-only");
    expect(
      await fsp
        .stat(nodePath.join(workA, "skills/diverge-check"))
        .then(() => true)
        .catch(() => false),
    ).toBe(false);
    expect(fakeNotion.skills.get(divSkill.skillId)?.originSourceId).toBeNull();
  });

  test("37. source sync honors same-source retired tombstones (restorable in-place via --include-retired) and bootstrapLibrary provisions Status!=retired & Retired views", async () => {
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
        bytes: enc('---\nname: "keep-helper"\ndescription: "Keep helper v1"\n---\n# Keep v1\n'),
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
        bytes: enc('---\nname: "keep-helper"\ndescription: "Keep helper v1"\n---\n# Keep v1\n'),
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
          for (const [k, v] of Object.entries<any>(body.initial_data_source?.properties ?? {})) {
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
  });

  test("38. legacy catalog.json with deprecated kind fields decodes seamlessly after upgrade", async () => {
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
  });
});
