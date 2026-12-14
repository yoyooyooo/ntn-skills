import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fsp from "node:fs/promises";
import * as nodePath from "node:path";
import { Effect, Layer } from "effect";
import {
  ConflictError,
  NotFoundError,
  NotionPort,
  StoreLiveLayer,
  StorePort,
  TEST_LIBRARY_ID,
  UpstreamLiveLayer,
  addSourceCommand,
  attachSkillsBatchCommand,
  auditSkillReverseReferencesOffline,
  bakeLocalPatchPreservingFrontmatter,
  configShowCommand,
  createNewSkillCommand,
  createNewSkillsBatchCommand,
  detachSkillsBatchCommand,
  doctorCommand,
  editOrPullSkillCommand,
  evaluateRoutingHygieneOffline,
  initLibraryCommand,
  loadSkillCommand,
  migrateSkillsCommand,
  parseLocalPatch,
  parseSkillFrontmatter,
  pushWorkdirCommand,
  removeSkillsBatchCommand,
  retainUnabsorbedLocalPatchAliases,
  setSkillMetaCommand,
  statusCommand,
  syncCommand,
  updateConfigIgnoreCommand,
  upstreamCheckOrApplyCommand,
  writeStoredCredentials,
} from "../src/core.public.ts";
import { decodeSkillPage } from "../src/notion/notion-client.ts";
import {
  cleanupMasterGitPairTemplate,
  cloneGitPairFixture,
  retainMasterGitPairTemplate,
  runTestGitAsync,
} from "./git-cow-fixture.ts";
import { withCoreSandbox } from "./test-harness.ts";

describe("Arena-Converged Control-Plane Governance (Slices 1-4)", () => {
  beforeAll(() => {
    retainMasterGitPairTemplate();
  });
  afterAll(async () => {
    await cleanupMasterGitPairTemplate();
  });
  test("Slice 1: Orthogonal provenance (native vs upstream) vs lifecycle Status ('draft' | 'active' | 'retired'), zero store remat on status toggle, and --disable bug fix", async () => {
    await withCoreSandbox(async ({ tmpRoot, exportDir, fakeNotion, fakeUpstream, runWithFake }) => {
      await runWithFake(
        initLibraryCommand({ rootPageId: TEST_LIBRARY_ID, exportDirs: [exportDir] }),
      );
      // 1. decodeSkillPage decodes Status select + optional Aliases multi_select/rich_text
      const decodedDraft = decodeSkillPage({
        id: "11111111-1111-1111-1111-111111111111",
        last_edited_time: "2026-12-13T00:00:00.000Z",
        properties: {
          Name: { type: "title", title: [{ plain_text: "draft-demo" }] },
          Status: { type: "select", select: { name: "draft" } },
          Aliases: {
            type: "multi_select",
            multi_select: [{ name: "old-demo" }, { name: "INVALID SLUG!!" }],
          },
        },
      });
      expect(decodedDraft.status).toBe("draft");
      expect(decodedDraft.aliases).toEqual(["old-demo"]);

      const decodedRichAliases = decodeSkillPage({
        id: "22222222-2222-2222-2222-222222222222",
        last_edited_time: "2026-12-13T00:00:00.000Z",
        properties: {
          Name: { type: "title", title: [{ plain_text: "active-demo" }] },
          Status: { type: "select", select: { name: "active" } },
          Aliases: {
            type: "rich_text",
            rich_text: [{ plain_text: "legacy-a, legacy-b" }],
          },
        },
      });
      expect(decodedRichAliases.status).toBe("active");
      expect(decodedRichAliases.aliases).toEqual(["legacy-a", "legacy-b"]);

      // 2. Create 1 permanent active native skill, 1 incubating --draft native skill, and 1 upstream skill
      const permDir = nodePath.join(tmpRoot, "perm-native");
      const draftDir = nodePath.join(tmpRoot, "incubating-draft");
      await fsp.mkdir(permDir, { recursive: true });
      await fsp.mkdir(draftDir, { recursive: true });
      await fsp.writeFile(
        nodePath.join(permDir, "SKILL.md"),
        '---\nname: "perm-native"\ndescription: "Permanent native skill"\n---\n# Perm Native\n',
      );
      await fsp.writeFile(
        nodePath.join(draftDir, "SKILL.md"),
        '---\nname: "incubating-draft"\ndescription: "Incubating draft skill"\n---\n# Draft\n',
      );

      const upRepo = "https://github.com/acme/team-skills.git";
      fakeUpstream.setRepo(upRepo, "main", "1111111111111111111111111111111111111111", [
        {
          path: "skills/up-helper/SKILL.md",
          bytes: new TextEncoder().encode(
            '---\nname: "up-helper"\ndescription: "Upstream skill"\n---\n# Up Helper\n',
          ),
          executable: false,
        },
      ]);
      await runWithFake(
        addSourceCommand({
          repoUrl: upRepo,
          name: "acme-src",
          ref: "main",
          visibility: "discoverable",
        }),
      );

      const createdPerm = await runWithFake(
        createNewSkillCommand({ dir: permDir, visibility: "always" }),
      );
      expect(createdPerm.status).toBe("active");

      const createdDraft = await runWithFake(
        createNewSkillCommand({ dir: draftDir, visibility: "discoverable", draft: true }),
      );
      expect(createdDraft.status).toBe("draft");

      // Batch creation with draft: true
      const batchDraftDir = nodePath.join(tmpRoot, "batch-draft-item");
      await fsp.mkdir(batchDraftDir, { recursive: true });
      await fsp.writeFile(
        nodePath.join(batchDraftDir, "SKILL.md"),
        '---\nname: "batch-draft-item"\ndescription: "Batch draft skill"\n---\n# Batch Draft\n',
      );
      const batchCreated = await runWithFake(
        createNewSkillsBatchCommand({
          dirs: [batchDraftDir],
          visibility: "discoverable",
          draft: true,
        }),
      );
      expect(batchCreated.created).toHaveLength(1);
      expect(fakeNotion.skills.get(batchCreated.created[0]!.skillId!)?.status).toBe("draft");

      // StatusReport counts native=3, upstream=1, while drafts contains ONLY the 2 status='draft' skills!
      const st1 = await runWithFake(statusCommand({}));
      expect(st1.counts).toMatchObject({
        sources: 1,
        totalEnabled: 4,
        native: 3,
        upstream: 1,
      });
      expect(st1.drafts.total).toBe(2);
      expect(st1.drafts.items.map((d) => d.name).sort()).toEqual([
        "batch-draft-item",
        "incubating-draft",
      ]);
      expect(
        await fsp.lstat(nodePath.join(exportDir, "perm-native")).then((s) => s.isSymbolicLink()),
      ).toBe(true);

      // 3. Toggling draft -> active does NOT change effectiveRev or rematerialize store/
      const loadedBeforeToggle = await runWithFake(loadSkillCommand({ name: "incubating-draft" }));
      await runWithFake(
        setSkillMetaCommand({
          names: ["incubating-draft", "batch-draft-item"],
          status: "active",
        }),
      );
      const loadedAfterToggle = await runWithFake(loadSkillCommand({ name: "incubating-draft" }));
      expect(loadedAfterToggle.entry.effectiveRev).toBe(loadedBeforeToggle.entry.effectiveRev);
      expect(loadedAfterToggle.storeDir).toBe(loadedBeforeToggle.storeDir);

      const stAfterActive = await runWithFake(statusCommand({}));
      expect(stAfterActive.drafts.total).toBe(0);

      // Dirty open edit workspace puts an active skill into drafts temporarily
      const edited = await runWithFake(editOrPullSkillCommand({ name: "perm-native" }));
      await fsp.appendFile(nodePath.join(edited.workdir, "SKILL.md"), "\nLocal dirty line\n");
      const stDirty = await runWithFake(statusCommand({}));
      expect(stDirty.drafts.items.map((d) => d.name)).toEqual(["perm-native"]);

      // 4. --disable bug fix: disabling an active skill keeps status='active' (never clobbers to 'draft')!
      await runWithFake(setSkillMetaCommand({ name: "incubating-draft", enable: false }));
      expect(fakeNotion.skills.get(createdDraft.skillId)?.enabled).toBe(false);
      expect(fakeNotion.skills.get(createdDraft.skillId)?.status).toBe("active");

      // Re-enabling a retired tombstone restores status='active'
      await runWithFake(removeSkillsBatchCommand({ names: ["batch-draft-item"] }));
      const retiredId = batchCreated.created[0]!.skillId!;
      expect(fakeNotion.skills.get(retiredId)?.status).toBe("retired");
      await runWithFake(setSkillMetaCommand({ name: "batch-draft-item", enable: true }));
      expect(fakeNotion.skills.get(retiredId)?.enabled).toBe(true);
      expect(fakeNotion.skills.get(retiredId)?.status).toBe("active");
    });
  });

  test("Slice 2: Dual-anchor alias lineage (frontmatter aliases + Local Patch @alias + tombstone), canonical precedence, collision warning, 4-plane reverse-ref audit & rm --into / set --disable gates", async () => {
    // Pure unit checks for frontmatter & Local Patch @alias parsing + baking + upstream absorption retention
    const fmInline = parseSkillFrontmatter(
      '---\nname: "modern-tool"\ndescription: "Modern"\naliases: [old-one, "old-two", INVALID_BAD!]\n---\n# Body\n',
    );
    expect(fmInline.aliases).toEqual(["old-one", "old-two"]);

    const fmBlock = parseSkillFrontmatter(
      '---\nname: "modern-tool"\ndescription: "Modern"\naliases:\n  - block-alpha\n  - "block-beta"\n---\n# Body\n',
    );
    expect(fmBlock.aliases).toEqual(["block-alpha", "block-beta"]);

    const lp = parseLocalPatch(
      '@alias old-slug-a, old-slug-b\n@replace "Legacy" => "Modern"\n@append\nTail note',
    );
    expect(lp.aliases).toEqual(["old-slug-a", "old-slug-b"]);

    const baked = bakeLocalPatchPreservingFrontmatter(
      '---\nname: "modern-tool"\ndescription: "Modern"\naliases:\n  - existing-alias\n---\n\nUse Legacy tool.\n',
      '@alias old-slug-a\n@replace "Legacy" => "Modern"',
    );
    expect(baked).toContain("Use Modern tool.");
    expect(baked).not.toContain("@alias");
    expect(parseSkillFrontmatter(baked).aliases).toEqual(["existing-alias", "old-slug-a"]);

    // Retain unabsorbed @alias when upstream absorbs @replace content patch
    expect(
      retainUnabsorbedLocalPatchAliases(
        '@alias kept-alias, absorbed-alias\n@replace "A" => "B"',
        '---\nname: "x"\ndescription: "d"\naliases: [absorbed-alias]\n---\nB\n',
      ),
    ).toBe("@alias kept-alias");

    await withCoreSandbox(
      async ({
        tmpRoot,
        homeDir,
        configPath,
        exportDir,
        fakeNotion,
        fakeUpstream,
        runWithFake,
      }) => {
        await runWithFake(
          initLibraryCommand({ rootPageId: TEST_LIBRARY_ID, exportDirs: [exportDir] }),
        );
        const mkDir = async (
          slug: string,
          md: string,
          extraFile?: { path: string; body: string },
        ) => {
          const d = nodePath.join(tmpRoot, slug);
          await fsp.mkdir(d, { recursive: true });
          await fsp.writeFile(nodePath.join(d, "SKILL.md"), md, "utf8");
          if (extraFile) {
            const fp = nodePath.join(d, extraFile.path);
            await fsp.mkdir(nodePath.dirname(fp), { recursive: true });
            await fsp.writeFile(fp, extraFile.body, "utf8");
          }
          return d;
        };

        const dOld = await mkDir(
          "legacy-helper",
          '---\nname: "legacy-helper"\ndescription: "Legacy helper"\n---\n# Legacy Helper\n',
        );
        const dNew = await mkDir(
          "unified-helper",
          '---\nname: "unified-helper"\ndescription: "Unified helper"\naliases: [fm-legacy-helper]\n---\n# Unified Helper\n',
        );
        const dConsumer = await mkDir(
          "workflow-caller",
          [
            "---",
            'name: "workflow-caller"',
            'description: "Calls helper"',
            "---",
            "Requires: legacy-helper",
            "Run `ntn-skills load legacy-helper --path-only` or read `~/.agents/skills/unified-helper/SKILL.md`.",
          ].join("\n"),
          {
            path: "references/steps.md",
            body: 'Invoke `skill_load("legacy-helper")` or inspect `by-name/legacy-helper/SKILL.md`.',
          },
        );

        const oldCreated = await runWithFake(
          createNewSkillCommand({ dir: dOld, visibility: "discoverable" }),
        );
        const newCreated = await runWithFake(
          createNewSkillCommand({ dir: dNew, visibility: "discoverable" }),
        );
        const callerCreated = await runWithFake(
          createNewSkillCommand({ dir: dConsumer, visibility: "discoverable" }),
        );
        await runWithFake(
          setSkillMetaCommand({
            name: "workflow-caller",
            requireNames: ["legacy-helper"],
            localPatch: "@append\nUse $legacy-helper for tasks.",
          }),
        );

        // Frontmatter alias on unified-helper works immediately without creating by-name/fm-legacy-helper symlink!
        const fmLoaded = await runWithFake(loadSkillCommand({ name: "fm-legacy-helper" }));
        expect(fmLoaded.entry.name).toBe("unified-helper");
        expect(fmLoaded.resolvedFromAlias).toBe("fm-legacy-helper");
        expect(fmLoaded.skillMarkdown).not.toContain("@alias");
        expect(
          await fsp
            .lstat(nodePath.join(homeDir, "by-name", "fm-legacy-helper"))
            .then(() => true)
            .catch(() => false),
        ).toBe(false);
        expect(
          await fsp
            .lstat(nodePath.join(exportDir, "fm-legacy-helper"))
            .then(() => true)
            .catch(() => false),
        ).toBe(false);

        // 4-plane audit flags `~/.agents/skills/unified-helper/` because unified-helper is discoverable (not always)!
        const stNonAlwaysWarn = await runWithFake(statusCommand({}));
        expect(
          stNonAlwaysWarn.catalogWarnings.some(
            (w) =>
              w.includes("~/.agents/skills/unified-helper/") &&
              w.includes("visibility='discoverable'"),
          ),
        ).toBe(true);

        // Gate 1: set --disable on legacy-helper fails closed with ConflictError('reverse_reference') without --force
        await expect(
          runWithFake(setSkillMetaCommand({ name: "legacy-helper", enable: false })),
        ).rejects.toMatchObject({
          _tag: "ConflictError",
          kind: "reverse_reference",
        });

        // Gate 2: rm legacy-helper without --into or --force fails closed listing active dependents
        await expect(
          runWithFake(removeSkillsBatchCommand({ names: ["legacy-helper"] })),
        ).rejects.toMatchObject({
          _tag: "ConflictError",
          kind: "reverse_reference",
        });

        // Co-removed batch check: dry-run removing BOTH workflow-caller and legacy-helper has 0 external dependents!
        const coRemoveDry = await runWithFake(
          removeSkillsBatchCommand({
            names: ["workflow-caller", "legacy-helper"],
            dryRun: true,
          }),
        );
        expect(coRemoveDry.items).toHaveLength(2);

        // Merge lineage: rm legacy-helper --into unified-helper (even with --archive!)
        // Registers @alias legacy-helper on unified-helper's Local Patch AND rewires workflow-caller's Requires!
        const merged = await runWithFake(
          removeSkillsBatchCommand({
            names: ["legacy-helper"],
            intoTarget: "unified-helper",
            archive: true,
          }),
        );
        expect(merged.supersededInto).toBe("unified-helper");
        expect(merged.registeredAliases).toContain("legacy-helper");
        expect(merged.rewiredDependents).toEqual(["workflow-caller"]);
        expect(fakeNotion.skills.has(oldCreated.skillId)).toBe(false);
        expect(fakeNotion.skills.get(callerCreated.skillId)?.requiresIds).toEqual([
          newCreated.skillId,
        ]);
        expect(fakeNotion.skills.get(newCreated.skillId)?.localPatch).toContain(
          "@alias legacy-helper",
        );

        // Loading archived 'legacy-helper' seamlessly redirects to 'unified-helper' via @alias!
        const redirected = await runWithFake(loadSkillCommand({ name: "legacy-helper" }));
        expect(redirected.entry.skillId).toBe(newCreated.skillId);
        expect(redirected.entry.name).toBe("unified-helper");
        expect(redirected.resolvedFromAlias).toBe("legacy-helper");

        // Canonical precedence across profiles: if an active skill named 'legacy-helper' is created in profile 'ops',
        // canonical 'legacy-helper' strictly beats unified-helper's @alias!
        const dCanonCross = await mkDir(
          "canon-reborn",
          '---\nname: "legacy-helper"\ndescription: "Canonical reborn"\n---\n# Canonical Reborn\n',
        );
        const reborn = await runWithFake(
          createNewSkillCommand({
            dir: dCanonCross,
            profiles: ["ops"],
            visibility: "discoverable",
          }),
        );
        const canonWins = await runWithFake(loadSkillCommand({ name: "legacy-helper" }));
        expect(canonWins.entry.skillId).toBe(reborn.skillId);
        expect(canonWins.resolvedFromAlias).toBeUndefined();

        // Soft-retire reborn without successor -> retired-without-successor NotFoundError when no alias exists
        await runWithFake(
          setSkillMetaCommand({ name: "unified-helper", rmAliases: ["legacy-helper"] }),
        );
        await runWithFake(removeSkillsBatchCommand({ names: ["legacy-helper"], force: true }));
        await expect(runWithFake(loadSkillCommand({ name: "legacy-helper" }))).rejects.toThrow(
          /retired/,
        );

        // Alias collision across overlapping profiles -> catalog warning + ConflictError('duplicate_name') on bare load
        const dClaimB = await mkDir(
          "second-claimant",
          '---\nname: "second-claimant"\ndescription: "Second claimant"\n---\n# Second\n',
        );
        await runWithFake(createNewSkillCommand({ dir: dClaimB, visibility: "discoverable" }));
        await runWithFake(
          setSkillMetaCommand({ name: "unified-helper", addAliases: ["shared-old-slug"] }),
        );
        await runWithFake(
          setSkillMetaCommand({ name: "second-claimant", addAliases: ["shared-old-slug"] }),
        );
        const stCollision = await runWithFake(statusCommand({}));
        expect(
          stCollision.catalogWarnings.some((w) =>
            w.includes("Duplicate active skill alias 'shared-old-slug'"),
          ),
        ).toBe(true);
        await expect(
          runWithFake(loadSkillCommand({ name: "shared-old-slug" })),
        ).rejects.toMatchObject({
          _tag: "ConflictError",
          kind: "duplicate_name",
        });

        //Requires profile mismatch check + config.json reverse-reference check
        await runWithFake(
          setSkillMetaCommand({
            name: "workflow-caller",
            setProfiles: ["default", "team-b"],
          }),
        );
        const rawCfg = JSON.parse(await fsp.readFile(configPath, "utf8"));
        rawCfg.bundles = { coreBundle: ["missing-from-bundle"] };
        await fsp.writeFile(configPath, JSON.stringify(rawCfg, null, 2), "utf8");
        const catDoc = await runWithFake(
          Effect.gen(function* () {
            const st = yield* StorePort;
            return yield* st.readCatalog();
          }),
        );
        const auditRep = auditSkillReverseReferencesOffline({
          libState: catDoc.libraries[TEST_LIBRARY_ID],
          config: rawCfg,
          entries: catDoc.entries,
        });
        expect(auditRep.hits.some((h) => h.kind === "requires_profile_mismatch")).toBe(true);
        expect(auditRep.hits.some((h) => h.kind === "config_bundle" && h.broken)).toBe(true);

        // Upstream absorption preserves @alias on tracked upstream skill when @replace is absorbed
        const upRepo = "https://github.com/acme/absorb-skills.git";
        fakeUpstream.setRepo(upRepo, "main", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", [
          {
            path: "skills/tracked-tool/SKILL.md",
            bytes: new TextEncoder().encode(
              '---\nname: "tracked-tool"\ndescription: "Tracked"\n---\nUse OldWord here.\n',
            ),
            executable: false,
          },
        ]);
        await runWithFake(
          addSourceCommand({ repoUrl: upRepo, name: "absorb-src", ref: "main", policy: "track" }),
        );
        await runWithFake(
          setSkillMetaCommand({
            name: "tracked-tool",
            localPatch: '@alias tracked-old-name\n@replace "OldWord" => "NewWord"',
          }),
        );
        fakeUpstream.setRepo(upRepo, "main", "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", [
          {
            path: "skills/tracked-tool/SKILL.md",
            bytes: new TextEncoder().encode(
              '---\nname: "tracked-tool"\ndescription: "Tracked"\n---\nUse NewWord here.\n',
            ),
            executable: false,
          },
        ]);
        await runWithFake(upstreamCheckOrApplyCommand({ apply: true, includeManual: true }));
        await runWithFake(syncCommand({ dedupeWindowMs: 0 }));
        const viaRetainedAlias = await runWithFake(loadSkillCommand({ name: "tracked-old-name" }));
        expect(viaRetainedAlias.entry.name).toBe("tracked-tool");
        expect(viaRetainedAlias.entry.localPatch).toBe("@alias tracked-old-name");

        // local_upstreams absorption also retains unabsorbed @alias when @replace content patch is absorbed
        const localVendorDir = await mkDir(
          "local-vendor-app",
          '---\nname: "local-vendor-app"\ndescription: "Vendor app v1"\n---\nRun VendorOldCmd.\n',
        );
        await runWithFake(
          createNewSkillCommand({ dir: localVendorDir, visibility: "discoverable", adopt: false }),
        );
        const cfgForLu = JSON.parse(await fsp.readFile(configPath, "utf8"));
        cfgForLu.local_upstreams = [{ dir: localVendorDir, to: "local-vendor-app" }];
        await fsp.writeFile(configPath, JSON.stringify(cfgForLu, null, 2), "utf8");
        await runWithFake(
          setSkillMetaCommand({
            name: "local-vendor-app",
            localPatch: '@alias vendor-legacy-app\n@replace "VendorOldCmd" => "VendorNewCmd"',
          }),
        );
        await fsp.writeFile(
          nodePath.join(localVendorDir, "SKILL.md"),
          '---\nname: "local-vendor-app"\ndescription: "Vendor app v2"\n---\nRun VendorNewCmd.\n',
          "utf8",
        );
        await runWithFake(upstreamCheckOrApplyCommand({ apply: true }));
        await runWithFake(syncCommand({ dedupeWindowMs: 0 }));
        const loadedLuAlias = await runWithFake(loadSkillCommand({ name: "vendor-legacy-app" }));
        expect(loadedLuAlias.entry.name).toBe("local-vendor-app");
        expect(loadedLuAlias.entry.localPatch).toBe("@alias vendor-legacy-app");

        // Also exercise customMain=true + @alias + @replace absorption on local_upstreams
        const luWork = await runWithFake(editOrPullSkillCommand({ name: "local-vendor-app" }));
        await fsp.writeFile(
          nodePath.join(luWork.workdir, "SKILL.md"),
          '---\nname: "local-vendor-app"\ndescription: "Vendor app v2"\n---\nRun CustomForkOldCmd.\n',
          "utf8",
        );
        await runWithFake(pushWorkdirCommand({ workdir: luWork.workdir }));
        await runWithFake(
          setSkillMetaCommand({
            name: "local-vendor-app",
            localPatch: '@alias vendor-legacy-app\n@replace "CustomForkOldCmd" => "VendorV3Cmd"',
          }),
        );
        await fsp.writeFile(
          nodePath.join(localVendorDir, "SKILL.md"),
          '---\nname: "local-vendor-app"\ndescription: "Vendor app v3"\n---\nRun VendorV3Cmd.\n',
          "utf8",
        );
        await runWithFake(upstreamCheckOrApplyCommand({ apply: true }));
        await runWithFake(syncCommand({ dedupeWindowMs: 0 }));
        const loadedLuV3 = await runWithFake(loadSkillCommand({ name: "vendor-legacy-app" }));
        expect(loadedLuV3.entry.customMain).toBe(false);
        expect(loadedLuV3.entry.localPatch).toBe("@alias vendor-legacy-app");
      },
    );
  });

  test("Slice 3 & Slice 4: Batch set no-op pruning, config show/ignore 0600 & path validation, and context-triggered routing_hygiene ('off' | 'auto' | 'strict' + doctor --strict)", async () => {
    await withCoreSandbox(async ({ tmpRoot, configPath, exportDir, fakeNotion, runWithFake }) => {
      await writeStoredCredentials({ notionToken: "synthetic-test-token", configPath });
      await runWithFake(
        initLibraryCommand({ rootPageId: TEST_LIBRARY_ID, exportDirs: [exportDir] }),
      );
      const dA = nodePath.join(tmpRoot, "hygiene-alpha");
      const dManual = nodePath.join(tmpRoot, "hygiene-manual");
      await fsp.mkdir(dA, { recursive: true });
      await fsp.mkdir(dManual, { recursive: true });
      await fsp.writeFile(
        nodePath.join(dA, "SKILL.md"),
        '---\nname: "hygiene-alpha"\ndescription: "Alpha"\n---\n# Alpha\n',
      );
      await fsp.writeFile(
        nodePath.join(dManual, "SKILL.md"),
        '---\nname: "hygiene-manual"\ndescription: "Manual"\n---\n# Manual\n',
      );

      const createdA = await runWithFake(
        createNewSkillCommand({ dir: dA, visibility: "discoverable" }),
      );
      await runWithFake(createNewSkillCommand({ dir: dManual, visibility: "manual" }));

      // 1. Slice 3: No-op pruning skips updateSkillProps & keeps Revision unchanged!
      const revBeforeNoop = fakeNotion.skills.get(createdA.skillId)!.revision;
      const noopRes = await runWithFake(
        setSkillMetaCommand({
          name: "hygiene-alpha",
          visibility: "discoverable",
          addProfiles: ["default"],
        }),
      );
      expect(noopRes.updatedSkills).toEqual([]);
      expect(noopRes.unchanged).toBe(1);
      expect(noopRes.unchangedSkills).toEqual(["hygiene-alpha"]);
      expect(fakeNotion.skills.get(createdA.skillId)!.revision).toBe(revBeforeNoop);

      // Dry-run previews mutation without touching Notion
      const dryRes = await runWithFake(
        setSkillMetaCommand({
          name: "hygiene-alpha",
          addScenes: ["ops"],
          dryRun: true,
        }),
      );
      expect(dryRes.dryRun).toBe(true);
      expect(dryRes.updatedSkills).toEqual(["hygiene-alpha"]);
      expect(fakeNotion.skills.get(createdA.skillId)!.scenes).toEqual([]);

      // Validation guards on setSkillMetaCommand
      await expect(
        runWithFake(
          setSkillMetaCommand({
            name: "hygiene-alpha",
            setProfiles: ["default"],
            addProfiles: ["extra"],
          }),
        ),
      ).rejects.toThrow(/Cannot combine --set-profiles/);
      await expect(
        runWithFake(
          setSkillMetaCommand({
            name: "hygiene-alpha",
            clearScenes: true,
            addScenes: ["ops"],
          }),
        ),
      ).rejects.toThrow(/Cannot combine --clear-scenes/);
      await expect(
        runWithFake(
          setSkillMetaCommand({
            name: "hygiene-alpha",
            addAliases: ["hygiene-alpha"],
          }),
        ),
      ).rejects.toThrow(/own canonical slug/);
      await expect(
        runWithFake(
          setSkillMetaCommand({
            name: "hygiene-alpha",
            addAliases: ["BAD SLUG!"],
          }),
        ),
      ).rejects.toThrow(/Invalid alias slug/);
      await expect(
        runWithFake(
          setSkillMetaCommand({
            name: "hygiene-alpha",
            addRequireNames: ["hygiene-alpha"],
          }),
        ),
      ).rejects.toThrow(/cannot require itself/);

      // 2. Slice 3: config show & config ignore (global + --target, 0600 perms, reject '/')
      const shown0 = await runWithFake(configShowCommand());
      expect(shown0.routingHygiene).toBe("auto");
      expect(shown0.exportIgnore).toEqual([]);

      await expect(
        runWithFake(updateConfigIgnoreCommand({ add: ["nested/path"] })),
      ).rejects.toThrow(/path separators/);
      await expect(
        runWithFake(updateConfigIgnoreCommand({ target: "/nonexistent/export/dir", add: ["a"] })),
      ).rejects.toMatchObject({ _tag: "NotFoundError", entity: "export" });

      const ignDry = await runWithFake(
        updateConfigIgnoreCommand({ add: ["ext-*", "ext-companion"], dryRun: true }),
      );
      expect(ignDry.dryRun).toBe(true);
      expect(ignDry.patterns).toEqual(["ext-*", "ext-companion"]);
      expect((await runWithFake(configShowCommand())).exportIgnore).toEqual([]);

      const ignLive = await runWithFake(
        updateConfigIgnoreCommand({ add: ["ext-*", "ext-companion"] }),
      );
      expect(ignLive.changed).toBe(true);
      expect(ignLive.synced).toBe(true);
      const stMode = (await fsp.stat(configPath)).mode & 0o777;
      expect(stMode).toBe(0o600);

      const ignRm = await runWithFake(updateConfigIgnoreCommand({ rm: ["ext-*"], noSync: true }));
      expect(ignRm.patterns).toEqual(["ext-companion"]);
      expect(ignRm.synced).toBe(false);

      const targetIgn = await runWithFake(
        updateConfigIgnoreCommand({ target: exportDir, add: ["local-skip-*"], noSync: true }),
      );
      expect(targetIgn.scope).toBe("target");
      expect(targetIgn.patterns).toEqual(["local-skip-*"]);

      // 3. Slice 4: Routing hygiene modes ('auto' -> 'strict' -> 'off')
      // In single-profile 'default'-only library with 0 scenes, 'auto' emits 0 routing warnings even if profiles=[]!
      await runWithFake(setSkillMetaCommand({ name: "hygiene-alpha", setProfiles: [] }));
      const docAutoSingle = await runWithFake(doctorCommand({}));
      expect(docAutoSingle.checks.find((c) => c.name === "routing_hygiene")?.status).toBe("pass");

      // Once multi-profile or scene taxonomy becomes active on another skill, 'auto' warns!
      const dBeta = nodePath.join(tmpRoot, "hygiene-beta");
      await fsp.mkdir(dBeta, { recursive: true });
      await fsp.writeFile(
        nodePath.join(dBeta, "SKILL.md"),
        '---\nname: "hygiene-beta"\ndescription: "Beta"\n---\n# Beta\n',
      );
      await runWithFake(
        createNewSkillCommand({
          dir: dBeta,
          profiles: ["default", "workstation"],
          scenes: ["automation"],
          visibility: "discoverable",
        }),
      );
      const docAutoMulti = await runWithFake(doctorCommand({}));
      expect(docAutoMulti.checks.find((c) => c.name === "routing_hygiene")?.status).toBe("warn");
      expect(docAutoMulti.ok).toBe(true);

      // doctor --strict upgrades routing_hygiene & catalog_warnings to 'fail' (ok: false)!
      const docStrictFail = await runWithFake(doctorCommand({ strict: true }));
      expect(docStrictFail.ok).toBe(false);
      expect(docStrictFail.checks.find((c) => c.name === "routing_hygiene")?.status).toBe("fail");

      // Under config.routing_hygiene = 'strict': syncCommand NEVER blocks, while set --always / clearing scenes fails closed unless allowEmptyRouting!
      const cfgStrict = JSON.parse(await fsp.readFile(configPath, "utf8"));
      cfgStrict.routing_hygiene = "strict";
      await fsp.writeFile(configPath, JSON.stringify(cfgStrict, null, 2), "utf8");

      await runWithFake(syncCommand({ full: true, dedupeWindowMs: 0 }));

      await expect(
        runWithFake(setSkillMetaCommand({ name: "hygiene-alpha", visibility: "always" })),
      ).rejects.toMatchObject({ _tag: "ConflictError", kind: "routing_hygiene" });

      await expect(
        runWithFake(setSkillMetaCommand({ name: "hygiene-beta", clearScenes: true })),
      ).rejects.toMatchObject({ _tag: "ConflictError", kind: "routing_hygiene" });

      // Escape hatch --allow-empty-routing succeeds
      await runWithFake(
        setSkillMetaCommand({
          name: "hygiene-alpha",
          visibility: "always",
          allowEmptyRouting: true,
        }),
      );

      // Populate profiles + scenes on hygiene-alpha -> doctor --strict passes routing_hygiene!
      // Note: hygiene-manual remains manual with empty scenes and is 100% exempt even in strict mode!
      await runWithFake(
        setSkillMetaCommand({
          name: "hygiene-alpha",
          setProfiles: ["default"],
          setScenes: ["core"],
        }),
      );
      const catClean = await runWithFake(
        Effect.gen(function* () {
          const st = yield* StorePort;
          return yield* st.readCatalog();
        }),
      );
      const strictEval = evaluateRoutingHygieneOffline({
        mode: "strict",
        libState: catClean.libraries[TEST_LIBRARY_ID],
        entries: catClean.entries,
      });
      expect(strictEval.warnings).toEqual([]);

      // 'off' disables all routing hygiene warnings
      const offEval = evaluateRoutingHygieneOffline({
        mode: "off",
        libState: catClean.libraries[TEST_LIBRARY_ID],
        entries: catClean.entries,
      });
      expect(offEval.warnings).toEqual([]);
    });
  });

  test("P1 Regressions: [P1-1] @alias lineage across pull --clean/graduate/migrate/detach/attach --clear-patches, [P1-2] cross-profile canonical precedence over duplicate host aliases, [P1-3] self-Requires pruning on rm child --into parent, and [P1-4] config routing_hygiene='strict' doctor failure", async () => {
    await withCoreSandbox(async ({ tmpRoot, homeDir, configPath, exportDir, fakeNotion }) => {
      await writeStoredCredentials({ notionToken: "synthetic-test-token", configPath });
      const storeLayer = StoreLiveLayer({ homeDir, configPath });
      const liveGitLayer = Layer.mergeAll(
        storeLayer,
        Layer.succeed(NotionPort, fakeNotion.toService()),
        UpstreamLiveLayer.pipe(Layer.provide(storeLayer)),
      );
      const runLive = <A, E>(eff: Effect.Effect<A, E, any>): Promise<A> =>
        Effect.runPromise(eff.pipe(Effect.provide(liveGitLayer)));

      const { workA, workB } = await cloneGitPairFixture(tmpRoot);
      await runLive(
        initLibraryCommand({
          rootPageId: TEST_LIBRARY_ID,
          exportDirs: [exportDir],
        }),
      );

      const mkSkill = async (slug: string, body: string) => {
        const dir = nodePath.join(tmpRoot, "p1-seed", slug);
        await fsp.mkdir(dir, { recursive: true });
        await fsp.writeFile(nodePath.join(dir, "SKILL.md"), body, "utf8");
        return dir;
      };

      // ------------------------------------------------------------------
      // [P1-1] Preserve @alias across pull --clean, graduate, migrate, detach, and attach --clear-patches
      // ------------------------------------------------------------------
      const oldDir = await mkSkill(
        "old-consolidated",
        '---\nname: "old-consolidated"\ndescription: "Old helper"\n---\n# Old\n',
      );
      const targetDir = await mkSkill(
        "target-consolidated",
        '---\nname: "target-consolidated"\ndescription: "Target helper"\n---\nUse LegacyPhrase in workflow.\n',
      );
      await runLive(
        createNewSkillCommand({
          dir: oldDir,
          visibility: "discoverable",
          profiles: ["default"],
          scenes: ["ops"],
        }),
      );
      const createdTarget = await runLive(
        createNewSkillCommand({
          dir: targetDir,
          visibility: "discoverable",
          profiles: ["default"],
          scenes: ["ops"],
        }),
      );

      // Consolidate old-consolidated into target-consolidated with --archive (zero tombstone left!)
      await runLive(
        removeSkillsBatchCommand({
          names: ["old-consolidated"],
          intoTarget: "target-consolidated",
          archive: true,
        }),
      );
      await runLive(
        setSkillMetaCommand({
          name: "target-consolidated",
          localPatch: '@alias old-consolidated\n@replace "LegacyPhrase" => "ModernPhrase"',
        }),
      );

      // 1) pull --clean bakes @alias into YAML frontmatter aliases: [...] without double-applying @replace
      const cleanPullDir = nodePath.join(tmpRoot, "clean-pulled-target");
      await runLive(
        editOrPullSkillCommand({
          name: "target-consolidated",
          targetDir: cleanPullDir,
          clean: true,
          bakePatch: true,
        }),
      );
      const pulledCleanMd = await fsp.readFile(nodePath.join(cleanPullDir, "SKILL.md"), "utf8");
      expect(pulledCleanMd).toContain("Use ModernPhrase in workflow.");
      expect(pulledCleanMd).not.toContain("@alias");
      expect(parseSkillFrontmatter(pulledCleanMd).aliases).toEqual(["old-consolidated"]);
      expect((await runLive(loadSkillCommand({ name: "old-consolidated" }))).entry.name).toBe(
        "target-consolidated",
      );

      // 2) graduate (Notion-native -> Git repo-a) clears localPatch="" while baking aliases into Git SKILL.md
      const gradRep = await runLive(
        migrateSkillsCommand({
          names: ["target-consolidated"],
          toRepoDir: workA,
          sourceName: "repo-a",
          push: true,
        }),
      );
      expect(gradRep.committedAndPushed).toBe(true);
      expect(fakeNotion.skills.get(createdTarget.skillId)?.localPatch ?? "").toBe("");
      const gradRepoMd = await fsp.readFile(
        nodePath.join(workA, "skills/target-consolidated/SKILL.md"),
        "utf8",
      );
      expect(parseSkillFrontmatter(gradRepoMd).aliases).toEqual(["old-consolidated"]);
      expect(gradRepoMd).toContain("Use ModernPhrase in workflow.");
      const loadedAfterGrad = await runLive(loadSkillCommand({ name: "old-consolidated" }));
      expect(loadedAfterGrad.entry.skillId).toBe(createdTarget.skillId);
      expect(loadedAfterGrad.resolvedFromAlias).toBe("old-consolidated");

      // 3) cross-repo migrate (repo-a -> repo-b) merges existing frontmatter aliases + newly added @alias
      await runLive(
        setSkillMetaCommand({
          name: "target-consolidated",
          addAliases: ["second-legacy"],
        }),
      );
      await runLive(
        migrateSkillsCommand({
          names: ["target-consolidated"],
          toRepoDir: workB,
          fromRepoDir: workA,
          sourceName: "repo-b",
          push: true,
        }),
      );
      expect(fakeNotion.skills.get(createdTarget.skillId)?.localPatch ?? "").toBe("");
      const migRepoMd = await fsp.readFile(
        nodePath.join(workB, "skills/target-consolidated/SKILL.md"),
        "utf8",
      );
      expect(parseSkillFrontmatter(migRepoMd).aliases).toEqual([
        "old-consolidated",
        "second-legacy",
      ]);
      expect((await runLive(loadSkillCommand({ name: "old-consolidated" }))).entry.name).toBe(
        "target-consolidated",
      );
      expect((await runLive(loadSkillCommand({ name: "second-legacy" }))).entry.name).toBe(
        "target-consolidated",
      );

      // 4) detach (repo-b -> Notion-native) bakes @alias into Notion ntn-frontmatter block & clears localPatch=""
      await runLive(
        setSkillMetaCommand({
          name: "target-consolidated",
          addAliases: ["third-legacy"],
        }),
      );
      await runLive(
        detachSkillsBatchCommand({
          names: ["target-consolidated"],
          rmFromRepoDir: workB,
          push: true,
        }),
      );
      expect(fakeNotion.skills.get(createdTarget.skillId)?.originSourceId).toBeNull();
      expect(fakeNotion.skills.get(createdTarget.skillId)?.localPatch ?? "").toBe("");
      for (const aliasName of ["old-consolidated", "second-legacy", "third-legacy"]) {
        const detLoaded = await runLive(loadSkillCommand({ name: aliasName }));
        expect(detLoaded.entry.skillId).toBe(createdTarget.skillId);
        expect(detLoaded.resolvedFromAlias).toBe(aliasName);
      }

      // 5) attach --clear-patches clears body patch directives while retaining unabsorbed @alias!
      const upAttachSkillDir = nodePath.join(workA, "skills/attach-survivor");
      await fsp.mkdir(upAttachSkillDir, { recursive: true });
      await fsp.writeFile(
        nodePath.join(upAttachSkillDir, "SKILL.md"),
        '---\nname: "attach-survivor"\ndescription: "Upstream attach survivor"\n---\n# Upstream Survivor\n',
        "utf8",
      );
      await runTestGitAsync(workA, ["add", "skills/attach-survivor"]);
      await runTestGitAsync(workA, ["commit", "-q", "-m", "feat: add attach-survivor"]);
      await runTestGitAsync(workA, ["push", "-q", "origin", "main"]);
      await runLive(
        addSourceCommand({
          repoUrl: gradRep.repoOriginUrl,
          name: "repo-a-attach",
          ref: "main",
        }),
      );
      // Detach attach-survivor to native, merge an old skill into it, add a body @append, then re-attach with --clear-patches
      await runLive(detachSkillsBatchCommand({ names: ["attach-survivor"] }));
      await runLive(
        setSkillMetaCommand({
          name: "attach-survivor",
          setProfiles: ["default"],
          setScenes: ["ops"],
        }),
      );
      const dPreAttachOld = await mkSkill(
        "pre-attach-old",
        '---\nname: "pre-attach-old"\ndescription: "Merged before attach"\n---\n# Old\n',
      );
      await runLive(
        createNewSkillCommand({
          dir: dPreAttachOld,
          visibility: "discoverable",
          profiles: ["default"],
          scenes: ["ops"],
        }),
      );
      await runLive(
        removeSkillsBatchCommand({
          names: ["pre-attach-old"],
          intoTarget: "attach-survivor",
          archive: true,
        }),
      );
      await runLive(
        setSkillMetaCommand({
          name: "attach-survivor",
          localPatch: "@alias pre-attach-old\n@append\nTemporary local body note",
        }),
      );
      const attachCleared = await runLive(
        attachSkillsBatchCommand({
          names: ["attach-survivor"],
          sourceQuery: "repo-a-attach",
          clearPatches: true,
        }),
      );
      expect(attachCleared.attached[0]?.clearedPatches).toBe(true);
      const postAttachLoaded = await runLive(loadSkillCommand({ name: "pre-attach-old" }));
      expect(postAttachLoaded.entry.name).toBe("attach-survivor");
      expect(postAttachLoaded.resolvedFromAlias).toBe("pre-attach-old");
      expect(postAttachLoaded.entry.localPatch).toBe("@alias pre-attach-old");
      expect(postAttachLoaded.skillMarkdown).not.toContain("Temporary local body note");

      // ------------------------------------------------------------------
      // [P1-2] Canonical active skill in inactive profile outranks single OR duplicate host-profile aliases
      // ------------------------------------------------------------------
      const dClaim1 = await mkSkill(
        "host-claimant-one",
        '---\nname: "host-claimant-one"\ndescription: "Claimant 1"\n---\n# Claimant 1\n',
      );
      const dClaim2 = await mkSkill(
        "host-claimant-two",
        '---\nname: "host-claimant-two"\ndescription: "Claimant 2"\n---\n# Claimant 2\n',
      );
      const dCanonOps = await mkSkill(
        "canonical-ops",
        '---\nname: "canonical-ops"\ndescription: "Canonical ops skill"\n---\n# Canonical Ops\n',
      );
      await runLive(
        createNewSkillCommand({
          dir: dClaim1,
          visibility: "discoverable",
          profiles: ["default"],
          scenes: ["ops"],
        }),
      );
      await runLive(
        createNewSkillCommand({
          dir: dClaim2,
          visibility: "discoverable",
          profiles: ["default"],
          scenes: ["ops"],
        }),
      );
      const createdCanonOps = await runLive(
        createNewSkillCommand({
          dir: dCanonOps,
          visibility: "discoverable",
          profiles: ["ops"],
          scenes: ["ops"],
        }),
      );
      await runLive(
        setSkillMetaCommand({
          names: ["host-claimant-one", "host-claimant-two"],
          addAliases: ["canonical-ops"],
        }),
      );
      // Even though TWO active 'default'-profile skills claim @alias canonical-ops,
      // loading 'canonical-ops' resolves straight to the 'ops'-profile canonical skill without ConflictError!
      const loadedCanonOps = await runLive(loadSkillCommand({ name: "canonical-ops" }));
      expect(loadedCanonOps.entry.skillId).toBe(createdCanonOps.skillId);
      expect(loadedCanonOps.entry.name).toBe("canonical-ops");
      expect(loadedCanonOps.resolvedFromAlias).toBeUndefined();

      // Remove duplicate alias so doctor --strict below sees zero alias-collision warnings
      await runLive(
        setSkillMetaCommand({
          names: ["host-claimant-one", "host-claimant-two"],
          rmAliases: ["canonical-ops"],
        }),
      );

      // ------------------------------------------------------------------
      // [P1-3] Prune self-Requires when consolidating rm <sub-helper> --into <parent-skill>
      // ------------------------------------------------------------------
      const dParent = await mkSkill(
        "parent-suite",
        '---\nname: "parent-suite"\ndescription: "Parent suite"\n---\n# Parent Suite\n',
      );
      const dChild = await mkSkill(
        "sub-helper",
        '---\nname: "sub-helper"\ndescription: "Sub helper"\n---\n# Sub Helper\n',
      );
      const createdParent = await runLive(
        createNewSkillCommand({
          dir: dParent,
          visibility: "discoverable",
          profiles: ["default"],
          scenes: ["ops"],
        }),
      );
      await runLive(
        createNewSkillCommand({
          dir: dChild,
          visibility: "discoverable",
          profiles: ["default"],
          scenes: ["ops"],
        }),
      );
      await runLive(
        setSkillMetaCommand({
          name: "parent-suite",
          requireNames: ["sub-helper"],
        }),
      );
      expect(fakeNotion.skills.get(createdParent.skillId)?.requiresIds).toHaveLength(1);

      const drySelfPrune = await runLive(
        removeSkillsBatchCommand({
          names: ["sub-helper"],
          intoTarget: "parent-suite",
          dryRun: true,
        }),
      );
      expect(drySelfPrune.rewiredDependents).toEqual(["parent-suite"]);

      const consolidatedChild = await runLive(
        removeSkillsBatchCommand({
          names: ["sub-helper"],
          intoTarget: "parent-suite",
        }),
      );
      expect(consolidatedChild.rewiredDependents).toEqual(["parent-suite"]);
      expect(fakeNotion.skills.get(createdParent.skillId)?.requiresIds).toEqual([]);
      expect((await runLive(loadSkillCommand({ name: "sub-helper" }))).entry.skillId).toBe(
        createdParent.skillId,
      );

      const docAfterSelfPrune = await runLive(doctorCommand({ strict: true }));
      expect(docAfterSelfPrune.ok).toBe(true);
      expect(docAfterSelfPrune.checks.find((c) => c.name === "catalog_warnings")?.status).toBe(
        "pass",
      );
      expect(docAfterSelfPrune.checks.find((c) => c.name === "routing_hygiene")?.status).toBe(
        "pass",
      );

      // ------------------------------------------------------------------
      // [P1-4] config.json "routing_hygiene": "strict" MUST fail doctorCommand({}) without strict: true
      // ------------------------------------------------------------------
      const cfgObj = JSON.parse(await fsp.readFile(configPath, "utf8"));
      cfgObj.routing_hygiene = "strict";
      await fsp.writeFile(configPath, JSON.stringify(cfgObj, null, 2), "utf8");
      await runLive(
        setSkillMetaCommand({
          name: "parent-suite",
          clearScenes: true,
          allowEmptyRouting: true,
        }),
      );
      const docCfgStrict = await runLive(doctorCommand({}));
      expect(docCfgStrict.ok).toBe(false);
      expect(docCfgStrict.checks.find((c) => c.name === "routing_hygiene")?.status).toBe("fail");
    });
  });
});
