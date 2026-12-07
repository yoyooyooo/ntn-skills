import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as nodePath from "node:path";
import { Effect } from "effect";
import { installBundledSkill, uninstallBundledSkill } from "../../cli/src/bundled-skill.ts";
import {
  ConflictError,
  TEST_LIBRARY_ID,
  attachSkillsBatchCommand,
  classifySensitiveFile,
  createNewSkillCommand,
  detachSkillsBatchCommand,
  exportCommand,
  initLibraryCommand,
  migrateSkillsCommand,
  planExportTarget,
  publishExportTarget,
  removeInternalCachePath,
  scanLocalSkillDirectory,
  syncCommand,
  upstreamCheckOrApplyCommand,
} from "../src/core.public.ts";
import { FakeUpstreamBackend } from "./fakes.ts";
import {
  cleanupMasterGitPairTemplate,
  cloneGitPairFixture,
  retainMasterGitPairTemplate,
} from "./git-cow-fixture.ts";
import { cleanupSandboxTrashBucket } from "./preload.ts";
import { WireNotionTransportTwin } from "./wire-notion-twin.ts";

beforeAll(() => {
  retainMasterGitPairTemplate();
});

afterAll(async () => {
  await cleanupMasterGitPairTemplate();
});

describe("Sensitive scanner (Bug 1), same-repo relocate (Bug 3), bundled copy symmetry (Bug 4) & exportCommand edge invariants", () => {
  test.concurrent(
    "1. Bug 1 regression: classifySensitiveFile & scanLocalSkillDirectory block credentials.env, *.env, .git-credentials, .pypirc & escaping symlinks while allowing templates",
    async () => {
      expect(classifySensitiveFile("credentials.env")).toBe("environment secrets file");
      expect(classifySensitiveFile("config/prod.env")).toBe("environment secrets file");
      expect(classifySensitiveFile(".env.production")).toBe("environment secrets file");
      expect(classifySensitiveFile(".git-credentials")).toBe("credential or secret file");
      expect(classifySensitiveFile(".pypirc")).toBe("credential or secret file");
      expect(
        classifySensitiveFile(
          ".npmrc",
          new TextEncoder().encode("//registry.npmjs.org/:_authToken=npm_secret\n"),
        ),
      ).toBe("npm credentials file (_authToken)");

      // Templates & clean .npmrc MUST pass
      expect(classifySensitiveFile(".env.example")).toBeNull();
      expect(classifySensitiveFile("example.env")).toBeNull();
      expect(classifySensitiveFile("config/app.template.env")).toBeNull();
      expect(
        classifySensitiveFile(
          ".npmrc",
          new TextEncoder().encode("registry=https://registry.npmjs.org/\n"),
        ),
      ).toBeNull();

      const tmpRoot = await fsp.mkdtemp(nodePath.join(os.tmpdir(), "ntn-scan-bug1-"));
      try {
        const outsideSecret = nodePath.join(tmpRoot, "outside.txt");
        await fsp.writeFile(outsideSecret, "secret\n", "utf8");
        const skillDir = nodePath.join(tmpRoot, "my-skill");
        await fsp.mkdir(nodePath.join(skillDir, "sub"), { recursive: true });
        await fsp.writeFile(
          nodePath.join(skillDir, "SKILL.md"),
          '---\nname: "my-skill"\ndescription: "Test"\n---\n# Test\n',
          "utf8",
        );
        await fsp.writeFile(nodePath.join(skillDir, "credentials.env"), "NOTION_TOKEN=x\n", "utf8");
        await fsp.writeFile(nodePath.join(skillDir, "example.env"), "FOO=bar\n", "utf8");
        await fsp.symlink(outsideSecret, nodePath.join(skillDir, "escape-link.txt"));
        await fsp.symlink(
          nodePath.join(skillDir, "nonexistent.txt"),
          nodePath.join(skillDir, "broken-link.txt"),
        );
        await fsp.symlink(
          nodePath.join(skillDir, "example.env"),
          nodePath.join(skillDir, "sub/internal-link.env.example"),
        );

        const scan = await scanLocalSkillDirectory(skillDir);
        expect(scan.blockedFiles.map((b) => b.path)).toEqual([
          "broken-link.txt",
          "credentials.env",
          "escape-link.txt",
        ]);
        expect(scan.files.has("example.env")).toBe(true);
        expect(scan.files.has("sub/internal-link.env.example")).toBe(true);
      } finally {
        await removeInternalCachePath(tmpRoot).catch(() => undefined);
      }
    },
  );

  test.concurrent(
    "2. Bug 4a & 4b regression: bundled-skill :copy mode force-replace over foreign symlink (no double-trash ENOENT) & symmetric :copy uninstall",
    async () => {
      const tmpRoot = await fsp.mkdtemp(nodePath.join(os.tmpdir(), "ntn-bundled-bug4-"));
      try {
        const storeRoot = nodePath.join(tmpRoot, "store");
        const destDir = nodePath.join(tmpRoot, "agents-skills");
        const foreignTarget = nodePath.join(tmpRoot, "foreign-ntn-target");
        await fsp.mkdir(destDir, { recursive: true });
        await fsp.mkdir(foreignTarget, { recursive: true });

        // Plant a non-managed foreign symlink at destDir/ntn-skills
        const slot = nodePath.join(destDir, "ntn-skills");
        await fsp.symlink(foreignTarget, slot);

        // Without --force -> ConflictError
        await expect(
          installBundledSkill({ destDir, storeRoot, mode: "copy", force: false }),
        ).rejects.toBeInstanceOf(ConflictError);

        // Bug 4a: With mode="copy" & force=true over foreign symlink -> MUST succeed cleanly without double-trash ENOENT!
        const inst1 = await installBundledSkill({ destDir, storeRoot, mode: "copy", force: true });
        expect(inst1.status).toBe("installed");
        expect((await fsp.lstat(slot)).isDirectory()).toBe(true);

        // Second install in copy mode is idempotent ("up_to_date")
        const inst2 = await installBundledSkill({ destDir, storeRoot, mode: "copy" });
        expect(inst2.status).toBe("up_to_date");

        // Bug 4b: uninstallBundledSkill on :copy bundled directory removes it cleanly!
        const un1 = await uninstallBundledSkill({ destDir, storeRoot });
        expect(un1.status).toBe("removed");
        const un2 = await uninstallBundledSkill({ destDir, storeRoot });
        expect(un2.status).toBe("not_installed");

        // Library-managed :copy directory (bundled !== true) returns "managed_by_library" on both install & uninstall
        await fsp.mkdir(slot, { recursive: true });
        await fsp.writeFile(
          nodePath.join(slot, ".ntn-managed-copy.json"),
          JSON.stringify({ skillId: "real-lib-uuid", effectiveRev: "rev1" }),
          "utf8",
        );
        const instLib = await installBundledSkill({ destDir, storeRoot, mode: "copy" });
        expect(instLib.status).toBe("managed_by_library");
        const unLib = await uninstallBundledSkill({ destDir, storeRoot });
        expect(unLib.status).toBe("managed_by_library");

        // Non-managed plain file or directory rejects without --force, and replaces cleanly with --force
        await fsp.rm(slot, { recursive: true, force: true });
        await fsp.writeFile(slot, "plain-foreign-file\n", "utf8");
        await expect(
          installBundledSkill({ destDir, storeRoot, mode: "symlink", force: false }),
        ).rejects.toBeInstanceOf(ConflictError);
        await expect(uninstallBundledSkill({ destDir, storeRoot })).rejects.toBeInstanceOf(
          ConflictError,
        );
        const forcedSym = await installBundledSkill({
          destDir,
          storeRoot,
          mode: "symlink",
          force: true,
        });
        expect(forcedSym.status).toBe("installed");
        // Convert existing bundled symlink -> bundled copy
        const symToCopy = await installBundledSkill({ destDir, storeRoot, mode: "copy" });
        expect(symToCopy.status).toBe("installed");
      } finally {
        await removeInternalCachePath(tmpRoot).catch(() => undefined);
        await cleanupSandboxTrashBucket(tmpRoot);
      }
    },
  );

  test.concurrent(
    "3. Bug 3 regression: same-repo subdir relocation (`skills/reloc -> skills/ops/reloc`) atomically removes old subdir in single Git commit with zero duplicate-slug collision",
    async () => {
      const tmpRoot = await fsp.mkdtemp(nodePath.join(os.tmpdir(), "ntn-reloc-bug3-"));
      try {
        const { workA } = await cloneGitPairFixture(tmpRoot);
        const homeDir = nodePath.join(tmpRoot, "home");
        const configPath = nodePath.join(tmpRoot, "config.json");
        const exportDir = nodePath.join(tmpRoot, "export");
        const twin = new WireNotionTransportTwin();
        twin.seedRootPage(TEST_LIBRARY_ID);
        // Use real UpstreamLiveLayer so local file:// bare repo commits & scans are exercised end-to-end!
        const { StoreLiveLayer, UpstreamLiveLayer } = await import("../src/core.public.ts");
        const { Layer } = await import("effect");
        const storeLayer = StoreLiveLayer({ homeDir, configPath });
        const upLayer = UpstreamLiveLayer.pipe(Layer.provide(storeLayer));
        const notionLayer = Layer.succeed(
          (await import("../src/core.public.ts")).NotionPort,
          twin.toNotionService(),
        );
        const liveGitLayer = Layer.mergeAll(storeLayer, upLayer, notionLayer);
        const run = <A, E>(eff: Effect.Effect<A, E, any>) =>
          Effect.runPromise(eff.pipe(Effect.provide(liveGitLayer)));

        await run(initLibraryCommand({ rootPageId: TEST_LIBRARY_ID, exportDirs: [exportDir] }));

        const draftDir = nodePath.join(tmpRoot, "draft-reloc");
        await fsp.mkdir(draftDir, { recursive: true });
        await fsp.writeFile(
          nodePath.join(draftDir, "SKILL.md"),
          '---\nname: "reloc-skill"\ndescription: "Relocatable skill"\n---\n# Relocatable\n',
          "utf8",
        );
        await run(
          createNewSkillCommand({
            dir: draftDir,
            visibility: "always",
            scenes: ["ops"],
            adopt: false,
          }),
        );

        // Step 1: Graduate to workA under default `skills/reloc-skill`
        const grad = await run(
          migrateSkillsCommand({
            names: ["reloc-skill"],
            toRepoDir: workA,
            sourceQuery: "repo-a",
            push: true,
          }),
        );
        expect(grad.items[0]?.destRelPath).toBe("skills/reloc-skill");

        // Step 2: Same-repo subdir relocation to `skills/ops/reloc-skill` (preview dry-run first, then live --push)
        const dryReloc = await run(
          migrateSkillsCommand({
            names: ["reloc-skill"],
            toRepoDir: workA,
            sourceQuery: "repo-a",
            subdir: "skills/ops",
            push: true,
            dryRun: true,
          }),
        );
        expect(dryReloc.items[0]?.removedOldRepoDir).toBe(
          nodePath.join(workA, "skills/reloc-skill"),
        );

        const reloc = await run(
          migrateSkillsCommand({
            names: ["reloc-skill"],
            toRepoDir: workA,
            sourceQuery: "repo-a",
            subdir: "skills/ops",
            push: true,
          }),
        );
        expect(reloc.items[0]?.transition).toBe("roundtrip");
        expect(reloc.items[0]?.destRelPath).toBe("skills/ops/reloc-skill");
        expect(
          await fsp
            .stat(nodePath.join(workA, "skills/reloc-skill"))
            .then(() => true)
            .catch(() => false),
        ).toBe(false);
        expect(
          await fsp
            .stat(nodePath.join(workA, "skills/ops/reloc-skill/SKILL.md"))
            .then(() => true)
            .catch(() => false),
        ).toBe(true);

        // Subsequent upstream apply MUST find exactly 1 skill in Repo A with zero duplicate active slug errors!
        const upRep = await run(upstreamCheckOrApplyCommand({ apply: true }));
        expect(upRep.failed).toBe(0);
        const syncRep = await run(syncCommand({ full: true, dedupeWindowMs: 0 }));
        expect(syncRep.warnings).toEqual([]);

        // Exercise attachSkillsBatchCommand & detachSkillsBatchCommand boundary guards & dry-run
        const emptyAttach = await run(
          attachSkillsBatchCommand({ sourceQuery: "repo-a", allMatching: true }),
        );
        expect(emptyAttach.attached).toEqual([]);
        const clearAttach = await run(
          attachSkillsBatchCommand({
            sourceQuery: "repo-a",
            names: ["reloc-skill"],
            clearPatches: true,
          }),
        );
        expect(clearAttach.attached.length).toBe(1);
        const badPathAttach = await run(
          Effect.result(
            attachSkillsBatchCommand({
              sourceQuery: "repo-a",
              names: ["reloc-skill"],
              sourcePath: "skills/nonexistent-subdir",
            }),
          ),
        );
        expect(badPathAttach._tag).toBe("Failure");
        const emptyDetachErr = await run(Effect.result(detachSkillsBatchCommand({ names: [] })));
        expect(emptyDetachErr._tag).toBe("Failure");
        const pushWithoutRepoErr = await run(
          Effect.result(detachSkillsBatchCommand({ names: ["reloc-skill"], push: true })),
        );
        expect(pushWithoutRepoErr._tag).toBe("Failure");
        const dryDetach = await run(
          detachSkillsBatchCommand({
            names: ["reloc-skill"],
            rmFromRepoDir: workA,
            dryRun: true,
          }),
        );
        expect(dryDetach.detached[0]?.skillName).toBe("reloc-skill");
      } finally {
        await removeInternalCachePath(tmpRoot).catch(() => undefined);
        await cleanupSandboxTrashBucket(tmpRoot);
      }
    },
  );

  test.concurrent(
    "4. exportCommand & planExportTarget/publishExportTarget edge contracts: duplicate active slug (error vs skip), --spec duplicate dir, cold --dry-run & outside-catalog export",
    async () => {
      const tmpRoot = await fsp.mkdtemp(nodePath.join(os.tmpdir(), "ntn-exp-edges-"));
      try {
        const homeDir = nodePath.join(tmpRoot, "home");
        const configPath = nodePath.join(tmpRoot, "config.json");
        const exportDir = nodePath.join(tmpRoot, "export-main");
        const twin = new WireNotionTransportTwin();
        twin.seedRootPage(TEST_LIBRARY_ID);
        const layer = twin.makeCoreWireLayer({
          homeDir,
          configPath,
          fakeUpstream: new FakeUpstreamBackend(),
        });
        const run = <A, E>(eff: Effect.Effect<A, E, any>) =>
          Effect.runPromise(eff.pipe(Effect.provide(layer)));

        await run(
          initLibraryCommand({
            rootPageId: TEST_LIBRARY_ID,
            exportDirs: [exportDir],
            profiles: ["default"],
          }),
        );

        // Create a cross-profile manual skill ("pro-only-tool", profile=["pro"]) outside default profile catalog
        const proDir = nodePath.join(tmpRoot, "pro-only-tool");
        await fsp.mkdir(proDir, { recursive: true });
        await fsp.writeFile(
          nodePath.join(proDir, "SKILL.md"),
          '---\nname: "pro-only-tool"\ndescription: "Pro profile skill"\n---\n# Pro Only\n',
          "utf8",
        );
        await run(
          createNewSkillCommand({
            dir: proDir,
            visibility: "manual",
            profiles: ["pro"],
            scenes: ["ops"],
            adopt: false,
          }),
        );

        // Delete local catalog.json to exercise cold-catalog `exportCommand({ dryRun: true })` AND live `materializeSkillOutsideCatalog`
        await fsp.rm(nodePath.join(homeDir, "catalog.json"), { force: true });
        const adhocOut = nodePath.join(tmpRoot, "adhoc-out");
        const coldDry = await run(
          exportCommand({
            toDir: adhocOut,
            skills: ["pro-only-tool"],
            dryRun: true,
          }),
        );
        expect(coldDry.dryRun).toBe(true);
        expect(coldDry.targets[0]?.wouldWrite).toEqual(["pro-only-tool"]);

        const liveOutside = await run(
          exportCommand({
            toDir: adhocOut,
            skills: ["pro-only-tool"],
            mode: "copy",
          }),
        );
        expect(liveOutside.targets[0]?.exportedCount).toBe(1);
        // Switch adhocOut from :copy -> :symlink in place!
        const switched = await run(
          exportCommand({
            toDir: adhocOut,
            skills: ["pro-only-tool"],
            mode: "symlink",
          }),
        );
        expect(switched.targets[0]?.exportedCount).toBe(1);
        expect((await fsp.lstat(nodePath.join(adhocOut, "pro-only-tool"))).isSymbolicLink()).toBe(
          true,
        );

        // Spec file declaring duplicate target directories MUST fail with ConfigError
        const badSpecPath = nodePath.join(tmpRoot, "dup-spec.json");
        await fsp.writeFile(
          badSpecPath,
          JSON.stringify([{ dir: adhocOut }, { dir: adhocOut }]),
          "utf8",
        );
        const dupSpecRes = await run(Effect.result(exportCommand({ specPath: badSpecPath })));
        expect(dupSpecRes._tag).toBe("Failure");

        // Duplicate active skill slug in Notion: `onConflict: "error"` rejects with ConflictError, `"skip"` isolates & skips both
        const fakeEntries: any[] = [
          {
            libraryId: TEST_LIBRARY_ID,
            skillId: "id-1",
            name: "dup-slug",
            effectiveRev: "r1",
            materializedPath: proDir,
          },
          {
            libraryId: TEST_LIBRARY_ID,
            skillId: "id-2",
            name: "Dup Slug",
            effectiveRev: "r2",
            materializedPath: proDir,
          },
        ];
        const dupTarget = { dir: nodePath.join(tmpRoot, "dup-dest"), mode: "symlink" as const };
        const storeRoot = nodePath.join(homeDir, "store");
        const planErr = await Effect.runPromise(
          Effect.result(
            planExportTarget({
              target: dupTarget,
              selectedEntries: fakeEntries,
              storeRoot,
              onConflict: "error",
            }),
          ),
        );
        expect(planErr._tag).toBe("Failure");

        const planSkip = await Effect.runPromise(
          planExportTarget({
            target: dupTarget,
            selectedEntries: fakeEntries,
            storeRoot,
            onConflict: "skip",
          }),
        );
        expect(planSkip.wouldSkipConflicts[0]?.kind).toBe("duplicate_name");

        const pubSkip = await Effect.runPromise(
          publishExportTarget({
            target: dupTarget,
            selectedEntries: fakeEntries,
            storeRoot,
            onConflict: "skip",
          }),
        );
        expect(pubSkip.skippedConflicts[0]?.kind).toBe("duplicate_name");
        expect(pubSkip.exportedDirs).toEqual([]);

        // planExportTarget foreign_symlink & foreign_file conflict branches (skip vs error)
        const foreignDest = nodePath.join(tmpRoot, "foreign-dest");
        await fsp.mkdir(foreignDest, { recursive: true });
        await fsp.symlink("/tmp/unmanaged-ext-skill", nodePath.join(foreignDest, "ext-sym"));
        await fsp.writeFile(nodePath.join(foreignDest, "ext-file"), "plain\n", "utf8");
        const foreignEntries: any[] = [
          {
            libraryId: TEST_LIBRARY_ID,
            skillId: "id-sym",
            name: "ext-sym",
            effectiveRev: "r1",
            materializedPath: proDir,
          },
          {
            libraryId: TEST_LIBRARY_ID,
            skillId: "id-file",
            name: "ext-file",
            effectiveRev: "r1",
            materializedPath: proDir,
          },
        ];
        const foreignSkip = await Effect.runPromise(
          planExportTarget({
            target: { dir: foreignDest, mode: "symlink" },
            selectedEntries: foreignEntries,
            storeRoot,
            onConflict: "skip",
          }),
        );
        expect(foreignSkip.wouldSkipConflicts.map((c) => c.kind)).toEqual([
          "foreign_symlink",
          "foreign_file",
        ]);
        const foreignErr = await Effect.runPromise(
          Effect.result(
            planExportTarget({
              target: { dir: foreignDest, mode: "symlink" },
              selectedEntries: [foreignEntries[0]],
              storeRoot,
              onConflict: "error",
            }),
          ),
        );
        expect(foreignErr._tag).toBe("Failure");
      } finally {
        await removeInternalCachePath(tmpRoot).catch(() => undefined);
        await cleanupSandboxTrashBucket(tmpRoot);
      }
    },
  );
});
