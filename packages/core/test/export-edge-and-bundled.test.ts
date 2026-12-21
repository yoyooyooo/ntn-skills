import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as nodePath from "node:path";
import { Effect } from "effect";
import { makeIsolatedExecTmpRoot, removeIsolatedExecTmpRoot } from "../../../scripts/exec-tmp.ts";
import { installBundledSkill, uninstallBundledSkill } from "../../cli/src/bundled-skill.ts";
import {
  ConflictError,
  type ManagedCopyMarker,
  StorePort,
  TEST_LIBRARY_ID,
  addSourceCommand,
  assertTestModeSafeTargetPath,
  atomicWriteJson,
  attachSkillsBatchCommand,
  classifySensitiveFile,
  createNewSkillCommand,
  detachSkillsBatchCommand,
  editOrPullSkillCommand,
  exportCommand,
  initLibraryCommand,
  inspectManagedCopyDir,
  migrateSkillsCommand,
  moveToSystemTrash,
  planExportTarget,
  publishExportTarget,
  pushWorkdirCommand,
  removeInternalCachePath,
  removeSkillsBatchCommand,
  resolveRealHostHomeDir,
  scanLocalSkillDirectory,
  setSkillMetaCommand,
  syncCommand,
  unsealDirectoryTreeWritable,
  upstreamCheckOrApplyCommand,
} from "../src/core.public.ts";
import { FakeUpstreamBackend } from "./fakes.ts";
import {
  cleanupMasterGitPairTemplate,
  cloneGitPairFixture,
  retainMasterGitPairTemplate,
  runTestGitAsync,
} from "./git-cow-fixture.ts";
import {
  cleanupSandboxTrashBucket,
  getSandboxTrashBucketDir,
  withProcessEnvLock,
} from "./preload.ts";
import { AutoAdvanceClock } from "./test-clock.ts";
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
      // #3 regressions: .envrc, infix .env.*, credentials.{yaml,toml}, .aws/credentials, custom id_* SSH keys
      expect(classifySensitiveFile(".envrc")).toBe("environment secrets file");
      expect(classifySensitiveFile("credentials.env.local")).toBe("environment secrets file");
      expect(classifySensitiveFile("config/prod.env.bak")).toBe("environment secrets file");
      expect(classifySensitiveFile("credentials.yaml")).toBe("credential or secret file");
      expect(classifySensitiveFile(".aws/credentials")).toBe("credential or secret file");
      expect(classifySensitiveFile("keys/id_ed25519_work")).toBe("private key or certificate");
      expect(classifySensitiveFile("keys/id_ed25519_work.pub")).toBeNull();
      expect(classifySensitiveFile(".git-credentials")).toBe("credential or secret file");
      expect(classifySensitiveFile(".pypirc")).toBe("credential or secret file");
      expect(
        classifySensitiveFile(
          ".npmrc",
          new TextEncoder().encode("//registry.npmjs.org/:_authToken=npm_secret\n"),
        ),
      ).toBe("npm credentials file (_authToken)");

      // Templates, clean .npmrc, JSON schemas/policies, and plain-text non-key .key files MUST pass (#3)
      expect(classifySensitiveFile(".env.example")).toBeNull();
      expect(classifySensitiveFile("example.env")).toBeNull();
      expect(classifySensitiveFile("config/app.template.env")).toBeNull();
      expect(classifySensitiveFile("assets/templates/job.env.git-head.example")).toBeNull();
      expect(classifySensitiveFile("schemas/aws-secrets-manager-policy.json")).toBeNull();
      expect(classifySensitiveFile("schemas/external-secrets-schema.json")).toBeNull();
      expect(
        classifySensitiveFile("assets/i18n.key", new TextEncoder().encode("welcome_title\n")),
      ).toBeNull();
      expect(
        classifySensitiveFile("server.key", new TextEncoder().encode("PRIVATE_KEY_NEVER_PRINT\n")),
      ).toBe("private key or certificate");
      // Content-level secret detection MUST block live tokens or PEM keys even inside template files (#3)!
      expect(
        classifySensitiveFile(
          "config/my.template.env",
          new TextEncoder().encode("NOTION_TOKEN=ntn_1234567890123456789012345\n"),
        ),
      ).toContain("embedded live credential or API token");
      expect(
        classifySensitiveFile(
          "assets/tls.key",
          new TextEncoder().encode("-----BEGIN PRIVATE KEY-----\nabc\n"),
        ),
      ).toContain("private key");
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
        await removeInternalCachePath(slot);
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

        // #10 regression: External symlink containing `_bundled/ntn-skills` OUTSIDE storeRoot MUST NOT be treated as bundled!
        await removeInternalCachePath(slot);
        const fakeOutsideBundled = nodePath.join(tmpRoot, "outside-store/_bundled/ntn-skills/rev1");
        await fsp.mkdir(fakeOutsideBundled, { recursive: true });
        await fsp.symlink(fakeOutsideBundled, slot);
        await expect(uninstallBundledSkill({ destDir, storeRoot })).rejects.toBeInstanceOf(
          ConflictError,
        );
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

        // #1a: Same-repo migrate WITHOUT --push MUST NOT delete old subdir!
        const noPushReloc = await run(
          migrateSkillsCommand({
            names: ["reloc-skill"],
            toRepoDir: workA,
            sourceQuery: "repo-a",
            subdir: "skills/staging",
            push: false,
          }),
        );
        expect(noPushReloc.items[0]?.removedOldRepoDir).toBeNull();
        expect(
          await fsp
            .stat(nodePath.join(workA, "skills/ops/reloc-skill/SKILL.md"))
            .then(() => true)
            .catch(() => false),
        ).toBe(true);
        // Clean up untracked staging dir before testing dirty/nested/rollback guards
        await fsp.rm(nodePath.join(workA, "skills/staging"), { recursive: true, force: true });

        // #1b: Dirty uncommitted file in old subdir MUST fail closed with dirty_worktree ConflictError!
        const dirtyFile = nodePath.join(workA, "skills/ops/reloc-skill/UNCOMMITTED.txt");
        await fsp.writeFile(dirtyFile, "precious-local-draft\n", "utf8");
        const dirtyRes = await run(
          Effect.result(
            migrateSkillsCommand({
              names: ["reloc-skill"],
              toRepoDir: workA,
              sourceQuery: "repo-a",
              subdir: "skills/moved",
              push: true,
            }),
          ),
        );
        expect(dirtyRes._tag).toBe("Failure");
        if (dirtyRes._tag === "Failure") {
          expect(dirtyRes.failure).toBeInstanceOf(ConflictError);
          expect((dirtyRes.failure as ConflictError).kind).toBe("dirty_worktree");
        }
        expect(await fsp.readFile(dirtyFile, "utf8")).toBe("precious-local-draft\n");
        await fsp.rm(dirtyFile, { force: true });

        // #1c: Nested sibling SKILL.md inside old subdir MUST fail closed with nested_skill_overlap!
        const nestedSiblingDir = nodePath.join(workA, "skills/ops/reloc-skill/nested-sib");
        await fsp.mkdir(nestedSiblingDir, { recursive: true });
        await fsp.writeFile(
          nodePath.join(nestedSiblingDir, "SKILL.md"),
          '---\nname: "nested-sib"\ndescription: "Nested sibling"\n---\n# Sibling\n',
          "utf8",
        );
        await runTestGitAsync(workA, ["add", "skills/ops/reloc-skill/nested-sib/SKILL.md"]);
        await runTestGitAsync(workA, ["commit", "-q", "-m", "chore: nested sibling"]);
        await runTestGitAsync(workA, ["push", "-q", "origin", "main"]);
        const nestedRes = await run(
          Effect.result(
            migrateSkillsCommand({
              names: ["reloc-skill"],
              toRepoDir: workA,
              sourceQuery: "repo-a",
              subdir: "skills/moved",
              push: true,
            }),
          ),
        );
        expect(nestedRes._tag).toBe("Failure");
        if (nestedRes._tag === "Failure") {
          expect(nestedRes.failure).toBeInstanceOf(ConflictError);
          expect((nestedRes.failure as ConflictError).kind).toBe("nested_skill_overlap");
        }
        await runTestGitAsync(workA, ["rm", "-rf", "-q", "skills/ops/reloc-skill/nested-sib"]);
        await runTestGitAsync(workA, ["commit", "-q", "-m", "chore: remove nested sibling"]);
        await runTestGitAsync(workA, ["push", "-q", "origin", "main"]);

        // #1d: Broken remote `git push` during same-repo relocate MUST roll back commit AND restore old subdir!
        const origOrigin = await runTestGitAsync(workA, ["remote", "get-url", "origin"]);
        await runTestGitAsync(workA, [
          "remote",
          "set-url",
          "origin",
          nodePath.join(tmpRoot, "missing-bare-remote.git"),
        ]);
        const preFailHead = await runTestGitAsync(workA, ["rev-parse", "HEAD"]);
        const pushFailRes = await run(
          Effect.result(
            migrateSkillsCommand({
              names: ["reloc-skill"],
              toRepoDir: workA,
              sourceQuery: "repo-a",
              subdir: "skills/moved",
              push: true,
            }),
          ),
        );
        expect(pushFailRes._tag).toBe("Failure");
        const postFailHead = await runTestGitAsync(workA, ["rev-parse", "HEAD"]);
        expect(postFailHead).toBe(preFailHead);
        expect(
          await fsp
            .stat(nodePath.join(workA, "skills/ops/reloc-skill/SKILL.md"))
            .then(() => true)
            .catch(() => false),
        ).toBe(true);
        expect(
          await fsp
            .stat(nodePath.join(workA, "skills/moved/reloc-skill"))
            .then(() => true)
            .catch(() => false),
        ).toBe(false);
        await runTestGitAsync(workA, ["remote", "set-url", "origin", origOrigin]);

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

  test.concurrent(
    "5. First-principles audit regressions (#2 @prepend + unreachable pinnedCommit store fallback, #4 noexec tmp fallback, #5 crash retry without --force, #6 AST autoResetCustomMain + desc sync, #7 fast client clock, #8 resurrected delete row)",
    async () => {
      const tmpRoot = await fsp.mkdtemp(nodePath.join(os.tmpdir(), "ntn-audit-reg5-"));
      try {
        // Verify #4 [P0]: when system tmpdir is non-executable/unusable, exec-tmp falls back to <repoRoot>/.cache/exec-tmp and cleans 0555 trees + empty .cache on exit!
        const fakeRepoRoot = nodePath.join(tmpRoot, "fake-repo");
        const nonExecTmp = nodePath.join(tmpRoot, "noexec-tmp");
        await fsp.mkdir(fakeRepoRoot, { recursive: true });
        await fsp.mkdir(nonExecTmp, { mode: 0o444 });
        await fsp.chmod(nonExecTmp, 0o444);
        const fallbackRoot = makeIsolatedExecTmpRoot(fakeRepoRoot, "ntn-noexec-", nonExecTmp);
        expect(fallbackRoot.startsWith(nodePath.join(fakeRepoRoot, ".cache", "exec-tmp"))).toBe(
          true,
        );
        const roSub = nodePath.join(fallbackRoot, "ro-pkg");
        await fsp.mkdir(roSub, { recursive: true });
        await fsp.writeFile(nodePath.join(roSub, "SKILL.md"), "# RO\n", { mode: 0o444 });
        await fsp.chmod(roSub, 0o555);
        await fsp.chmod(fallbackRoot, 0o555);
        removeIsolatedExecTmpRoot(fakeRepoRoot, fallbackRoot);
        expect(
          await fsp
            .stat(nodePath.join(fakeRepoRoot, ".cache"))
            .then(() => true)
            .catch(() => false),
        ).toBe(false);
        await fsp.chmod(nonExecTmp, 0o755);

        const homeDir = nodePath.join(tmpRoot, "home");
        const configPath = nodePath.join(tmpRoot, "config.json");
        const exportDir = nodePath.join(tmpRoot, "export");
        const twin = new WireNotionTransportTwin();
        twin.seedRootPage(TEST_LIBRARY_ID);
        const fakeUpstream = new FakeUpstreamBackend();
        // Client clock is +10 minutes AHEAD of Notion server clock (#7)!
        const fastClientClock = new AutoAdvanceClock(twin.clockMs + 10 * 60_000);
        const { Layer } = await import("effect");
        const layer = twin
          .makeCoreWireLayer({
            homeDir,
            configPath,
            fakeUpstream,
            useExternalClock: true,
          })
          .pipe(Layer.provideMerge(fastClientClock.toLayer()));
        const run = <A, E>(eff: Effect.Effect<A, E, any>) =>
          Effect.runPromise(eff.pipe(Effect.provide(layer)));

        await run(initLibraryCommand({ rootPageId: TEST_LIBRARY_ID, exportDirs: [exportDir] }));

        const repoUrl = "https://github.com/acme/audit-repo";
        const c1 = "1".repeat(40);
        const c2 = "2".repeat(40);
        const c3 = "3".repeat(40);
        const enc = (s: string) => new TextEncoder().encode(s);

        fakeUpstream.setRepo(repoUrl, "main", c1, [
          {
            path: "skills/prepend-detach/SKILL.md",
            bytes: enc(
              '---\nname: "prepend-detach"\ndescription: "Prepend skill"\nallowed-tools: Bash\n---\n# Core Body\n',
            ),
            executable: false,
          },
          {
            path: "skills/prepend-detach/scripts/run.sh",
            bytes: enc("#!/bin/sh\necho keep-on-detach\n"),
            executable: true,
          },
          {
            path: "skills/ast-reset/SKILL.md",
            bytes: enc(
              '---\nname: "ast-reset"\ndescription: "Old upstream desc"\n---\n# Old Body\n',
            ),
            executable: false,
          },
          {
            path: "skills/ast-reset/docs/up.txt",
            bytes: enc("upstream-doc-v1\n"),
            executable: false,
          },
        ]);
        await run(
          addSourceCommand({
            name: "audit-repo",
            repoUrl,
            ref: "main",
            policy: "track",
            visibility: "always",
            scenes: ["ops"],
          }),
        );
        await run(syncCommand({ full: true, dedupeWindowMs: 0 }));

        // #6 setup: Fork `ast-reset` locally with a ```sh code fence (which Notion normalizes to ```shell)
        const wAst = await run(editOrPullSkillCommand({ name: "ast-reset" }));
        await fsp.writeFile(
          nodePath.join(wAst.workdir, "SKILL.md"),
          '---\nname: "ast-reset"\ndescription: "Old upstream desc"\n---\n# Merged Body\n\n```sh\necho merged\n```\n',
          "utf8",
        );
        await fsp.mkdir(nodePath.join(wAst.workdir, "docs"), { recursive: true });
        await fsp.writeFile(nodePath.join(wAst.workdir, "docs/note.txt"), "v1-overlay\n", "utf8");
        await run(pushWorkdirCommand({ workdir: wAst.workdir }));

        // #8: Delete upstream-backed docs/up.txt via edit -> push (creates Status=delete tombstone), then resurrect it!
        const wDel = await run(editOrPullSkillCommand({ name: "ast-reset" }));
        await fsp.rm(nodePath.join(wDel.workdir, "docs/up.txt"));
        await run(pushWorkdirCommand({ workdir: wDel.workdir }));

        const wResurrect = await run(editOrPullSkillCommand({ name: "ast-reset" }));
        expect(
          Object.keys(wResurrect.meta.deletedUpstreamShaByPath ?? {}).includes("docs/up.txt"),
        ).toBe(true);
        await fsp.mkdir(nodePath.join(wResurrect.workdir, "docs"), { recursive: true });
        await fsp.writeFile(
          nodePath.join(wResurrect.workdir, "docs/up.txt"),
          "v2-resurrected\n",
          "utf8",
        );
        await run(pushWorkdirCommand({ workdir: wResurrect.workdir }));

        // #2 setup: Apply @prepend zero-fork patch to `prepend-detach`
        await run(
          setSkillMetaCommand({
            name: "prepend-detach",
            localPatch: '@prepend "PREPEND_BANNER"',
          }),
        );
        await run(syncCommand({ full: false, dedupeWindowMs: 0 }));

        // Advance upstream to c2:
        // - Evict c1 from fakeUpstream.trees to simulate force-pushed/GC'd pinnedCommit so auto-detach MUST fall back to local store/ snapshot (#2)!
        // - `prepend-detach` folder is DELETED upstream (#2 auto-detach must preserve YAML frontmatter + allowed-tools: Bash + PREPEND_BANNER!)
        // - `ast-reset` upstream merges the exact ```sh code block AND updates description to "New merged upstream desc" (#6 autoResetCustomMain + desc sync!)
        fakeUpstream.trees.delete(`${repoUrl}@${c1}`);
        fakeUpstream.setRepo(repoUrl, "main", c2, [
          {
            path: "skills/ast-reset/SKILL.md",
            bytes: enc(
              '---\nname: "ast-reset"\ndescription: "New merged upstream desc"\n---\n# Merged Body\n\n```sh\necho merged\n```\n',
            ),
            executable: false,
          },
          {
            path: "skills/ast-reset/docs/up.txt",
            bytes: enc("upstream-doc-v1\n"),
            executable: false,
          },
        ]);
        const upApplyRep = await run(upstreamCheckOrApplyCommand({ apply: true }));
        expect(upApplyRep.failed).toBe(0);
        await run(syncCommand({ full: false, dedupeWindowMs: 0 }));

        // Verify #2: `prepend-detach` stayed exported, starts with valid YAML frontmatter, preserves `allowed-tools: Bash` AND `PREPEND_BANNER`!
        const detachedMd = await fsp.readFile(
          nodePath.join(exportDir, "prepend-detach/SKILL.md"),
          "utf8",
        );
        expect(detachedMd.startsWith("---\nname:")).toBe(true);
        expect(detachedMd).toContain("allowed-tools: Bash");
        expect(detachedMd).toContain("PREPEND_BANNER");
        expect(
          await fsp.readFile(nodePath.join(exportDir, "prepend-detach/scripts/run.sh"), "utf8"),
        ).toContain("keep-on-detach");

        // Verify #6: `ast-reset` auto-reset `customMain -> false` AND adopted `"New merged upstream desc"`, and propagates c3 upstream edits automatically!
        const astMdAfterMerge = await fsp.readFile(
          nodePath.join(exportDir, "ast-reset/SKILL.md"),
          "utf8",
        );
        expect(astMdAfterMerge).toContain('description: "New merged upstream desc"');
        fakeUpstream.setRepo(repoUrl, "main", c3, [
          {
            path: "skills/ast-reset/SKILL.md",
            bytes: enc(
              '---\nname: "ast-reset"\ndescription: "Third upstream desc"\n---\n# Third Upstream Body\n',
            ),
            executable: false,
          },
          {
            path: "skills/ast-reset/docs/up.txt",
            bytes: enc("upstream-doc-v1\n"),
            executable: false,
          },
        ]);
        await run(upstreamCheckOrApplyCommand({ apply: true }));
        await run(syncCommand({ full: false, dedupeWindowMs: 0 }));
        const astMdC3 = await fsp.readFile(nodePath.join(exportDir, "ast-reset/SKILL.md"), "utf8");
        expect(astMdC3).toContain("# Third Upstream Body");
        expect(astMdC3).toContain('description: "Third upstream desc"');

        // Verify #5: Crash on Step 3 (`PATCH /v1/pages/`) after Step 2 body upload -> immediate retry WITHOUT `--force` succeeds idempotently!
        const wCrash = await run(editOrPullSkillCommand({ name: "prepend-detach" }));
        await fsp.writeFile(
          nodePath.join(wCrash.workdir, "SKILL.md"),
          '---\nname: "prepend-detach"\ndescription: "Idempotent retry desc"\n---\n# Idempotent Retry Body\n',
          "utf8",
        );
        twin.enqueueFault({
          method: "PATCH",
          pathIncludes: "/v1/pages/",
          mode: { kind: "http", status: 503, message: "Step 3 crash" },
          count: 10,
        });
        const crashedPush = await run(
          Effect.result(pushWorkdirCommand({ workdir: wCrash.workdir })),
        );
        expect(crashedPush._tag).toBe("Failure");
        twin.faults = [];
        // Retry WITHOUT `force: true` MUST succeed!
        const resumedPush = await run(pushWorkdirCommand({ workdir: wCrash.workdir }));
        expect(resumedPush.newRevision).toBeTruthy();
        expect(resumedPush.newRevision).not.toBe(wCrash.meta.baseRevision);
        expect(resumedPush.workdirCleaned).toBe(true);

        // Verify #7: Even though `fastClientClock` is +10 min ahead of `twin.clockMs`, active server minute is NOT settled prematurely!
        await run(syncCommand({ full: false, dedupeWindowMs: 0 }));
        const catBeforeSecondSameMin = JSON.parse(
          await fsp.readFile(nodePath.join(homeDir, "catalog.json"), "utf8"),
        );
        expect(
          catBeforeSecondSameMin.libraries[TEST_LIBRARY_ID].mainHashCache[wCrash.meta.skillId]
            .settled,
        ).toBe(false);

        // Second edit inside the SAME server minute is still picked up cleanly on incremental sync!
        const wSameMin2 = await run(editOrPullSkillCommand({ name: "prepend-detach" }));
        await fsp.writeFile(
          nodePath.join(wSameMin2.workdir, "SKILL.md"),
          '---\nname: "prepend-detach"\ndescription: "Second same-minute server edit"\n---\n# Same-Minute V2\n',
          "utf8",
        );
        await run(pushWorkdirCommand({ workdir: wSameMin2.workdir }));
        await run(syncCommand({ full: false, dedupeWindowMs: 0 }));
        const sameMinMd = await fsp.readFile(
          nodePath.join(exportDir, "prepend-detach/SKILL.md"),
          "utf8",
        );
        expect(sameMinMd).toContain("# Same-Minute V2");
      } finally {
        await removeInternalCachePath(tmpRoot).catch(() => undefined);
        await cleanupSandboxTrashBucket(tmpRoot);
      }
    },
  );

  test.concurrent(
    "6. NTN_SKILLS_REAL_HOME isolation & production_guard block all writes, symlinks, copies, and Trash operations targeting real host HOME",
    async () => {
      const tmpRoot = await fsp.mkdtemp(nodePath.join(os.tmpdir(), "ntn-real-home-guard-"));
      try {
        const realHome = resolveRealHostHomeDir();
        expect(realHome).toBeTruthy();
        const activeHome = nodePath.resolve(process.env.HOME ?? "");
        expect(activeHome).not.toBe(nodePath.resolve(realHome!));
        expect(activeHome.startsWith(`${nodePath.resolve(realHome!)}${nodePath.sep}`)).toBe(false);
        for (const xdgKey of [
          "XDG_CONFIG_HOME",
          "XDG_DATA_HOME",
          "XDG_STATE_HOME",
          "XDG_CACHE_HOME",
          "NTN_SKILLS_TRASH_DIR",
        ] as const) {
          const val = nodePath.resolve(process.env[xdgKey] ?? "");
          expect(val.startsWith(`${nodePath.resolve(realHome!)}${nodePath.sep}`)).toBe(false);
        }

        // Simulate a fake protected "real host HOME" directory inside tmpRoot so we never touch the actual host HOME even if a guard were buggy
        const simulatedRealHome = nodePath.join(tmpRoot, "simulated-real-home");
        const simulatedAgentsDir = nodePath.join(simulatedRealHome, ".agents/skills");
        const escapeSymlinkParent = nodePath.join(tmpRoot, "symlink-into-real-home");
        await fsp.mkdir(simulatedRealHome, { recursive: true });
        await fsp.symlink(simulatedRealHome, escapeSymlinkParent);

        await withProcessEnvLock(async () => {
          const prevReal = process.env.NTN_SKILLS_REAL_HOME;
          process.env.NTN_SKILLS_REAL_HOME = simulatedRealHome;
          try {
            // 1) Direct path & symlink-ancestor escape guard checks
            expect(() =>
              assertTestModeSafeTargetPath(simulatedAgentsDir, "test-export"),
            ).toThrowError(/Blocked test-export targeting real host HOME/);
            expect(() =>
              assertTestModeSafeTargetPath(
                nodePath.join(escapeSymlinkParent, ".agents/skills/foo"),
                "symlink-escape",
              ),
            ).toThrowError(/Blocked symlink-escape targeting real host HOME/);

            // 2) Store & filesystem write primitives fail closed with ConflictError(production_guard)
            await expect(
              atomicWriteJson(nodePath.join(simulatedRealHome, ".config/ntn-skills/config.json"), {
                ok: true,
              }),
            ).rejects.toMatchObject({ _tag: "ConflictError", kind: "production_guard" });
            await expect(moveToSystemTrash(simulatedRealHome)).rejects.toMatchObject({
              _tag: "ConflictError",
              kind: "production_guard",
            });
            await expect(removeInternalCachePath(simulatedRealHome)).rejects.toMatchObject({
              _tag: "ConflictError",
              kind: "production_guard",
            });

            // 3) Bundled skill install/uninstall into real HOME fails closed
            await expect(
              installBundledSkill({
                destDir: simulatedAgentsDir,
                storeRoot: nodePath.join(tmpRoot, "safe-store"),
              }),
            ).rejects.toMatchObject({ _tag: "ConflictError", kind: "production_guard" });
            await expect(
              uninstallBundledSkill({
                destDir: simulatedAgentsDir,
                storeRoot: nodePath.join(tmpRoot, "safe-store"),
              }),
            ).rejects.toMatchObject({ _tag: "ConflictError", kind: "production_guard" });

            // 4) initLibraryCommand & syncCommand targeting real HOME export dir fail closed with zero directories created!
            const twin = new WireNotionTransportTwin();
            twin.seedRootPage(TEST_LIBRARY_ID);
            const layer = twin.makeCoreWireLayer({
              homeDir: nodePath.join(tmpRoot, "safe-home"),
              configPath: nodePath.join(tmpRoot, "safe-config.json"),
              fakeUpstream: new FakeUpstreamBackend(),
            });
            const initBlocked = await Effect.runPromise(
              Effect.result(
                initLibraryCommand({
                  rootPageId: TEST_LIBRARY_ID,
                  exportDirs: [simulatedAgentsDir],
                }),
              ).pipe(Effect.provide(layer)),
            );
            expect(initBlocked._tag).toBe("Failure");
            if (initBlocked._tag === "Failure") {
              expect(initBlocked.failure).toMatchObject({
                _tag: "ConflictError",
                kind: "production_guard",
              });
            }
            expect(
              await fsp
                .stat(simulatedAgentsDir)
                .then(() => true)
                .catch(() => false),
            ).toBe(false);
          } finally {
            if (prevReal === undefined) {
              Reflect.deleteProperty(process.env, "NTN_SKILLS_REAL_HOME");
            } else {
              process.env.NTN_SKILLS_REAL_HOME = prevReal;
            }
          }
        });
      } finally {
        await removeInternalCachePath(tmpRoot).catch(() => undefined);
        await cleanupSandboxTrashBucket(tmpRoot);
      }
    },
  );

  test.concurrent(
    "7. :copy default read-only sealing (0444/0555), :copy:writable opt-in, .ntn-managed-copy.json v2 SHA-256 manifest, v1 upgrade, and dirty_managed_copy protection across update, symlink switch & retirement",
    async () => {
      const tmpRoot = await fsp.mkdtemp(nodePath.join(os.tmpdir(), "ntn-copy-v2-guard-"));
      try {
        const homeDir = nodePath.join(tmpRoot, "home");
        const configPath = nodePath.join(tmpRoot, "config.json");
        const sealedCopyRoot = nodePath.join(tmpRoot, "sealed-copy-exports");
        const writableCopyRoot = nodePath.join(tmpRoot, "writable-copy-exports");
        const adhocCopyRoot = nodePath.join(tmpRoot, "adhoc-copy-exports");

        const twin = new WireNotionTransportTwin();
        twin.seedRootPage(TEST_LIBRARY_ID);
        const fakeUpstream = new FakeUpstreamBackend();
        const enc = (s: string) => new TextEncoder().encode(s);
        fakeUpstream.setRepo(
          "https://github.com/acme/ops-kit",
          "main",
          "1111111111111111111111111111111111111111",
          [
            {
              path: "skills/deploy-guard/SKILL.md",
              bytes: enc(
                '---\nname: "deploy-guard"\ndescription: "Deploy guard v1"\n---\n# Deploy Guard V1\n',
              ),
              executable: false,
            },
            {
              path: "skills/deploy-guard/scripts/run.sh",
              bytes: enc("#!/usr/bin/env bash\necho v1\n"),
              executable: true,
            },
          ],
        );
        const layer = twin.makeCoreWireLayer({ homeDir, configPath, fakeUpstream });
        const run = <A, E>(eff: Effect.Effect<A, E, any>): Promise<A> =>
          Effect.runPromise(eff.pipe(Effect.provide(layer)));

        // 1) Configure one default `:copy` target (read-only sealed) and one `:copy:writable` target
        const initRes = await run(
          initLibraryCommand({
            rootPageId: TEST_LIBRARY_ID,
            exportDirs: [`${sealedCopyRoot}:copy`, `${writableCopyRoot}:copy:writable`],
          }),
        );
        expect(initRes.exports[0]).toMatchObject({ dir: sealedCopyRoot, mode: "copy" });
        expect(initRes.exports[0]?.writable).toBeUndefined();
        expect(initRes.exports[1]).toMatchObject({
          dir: writableCopyRoot,
          mode: "copy",
          writable: true,
        });

        await run(
          addSourceCommand({
            repoUrl: "https://github.com/acme/ops-kit",
            name: "ops-kit",
            ref: "main",
            policy: "track",
            visibility: "always",
          }),
        );
        await run(syncCommand({ full: true, dedupeWindowMs: 0 }));

        const sealedDir = nodePath.join(sealedCopyRoot, "deploy-guard");
        const writableDir = nodePath.join(writableCopyRoot, "deploy-guard");

        // 2) Verify default `:copy` permissions (dir=0555, SKILL.md=0444, scripts/run.sh=0555, marker=0444) & v2 manifest
        const sealedDirMode = (await fsp.stat(sealedDir)).mode & 0o777;
        const sealedScriptsDirMode =
          (await fsp.stat(nodePath.join(sealedDir, "scripts"))).mode & 0o777;
        const sealedMdMode = (await fsp.stat(nodePath.join(sealedDir, "SKILL.md"))).mode & 0o777;
        const sealedShMode =
          (await fsp.stat(nodePath.join(sealedDir, "scripts/run.sh"))).mode & 0o777;
        const sealedMarkerMode =
          (await fsp.stat(nodePath.join(sealedDir, ".ntn-managed-copy.json"))).mode & 0o777;
        expect(sealedDirMode).toBe(0o555);
        expect(sealedScriptsDirMode).toBe(0o555);
        expect(sealedMdMode).toBe(0o444);
        expect(sealedShMode).toBe(0o555);
        expect(sealedMarkerMode).toBe(0o444);

        // Silent unprivileged write or new file creation inside sealed `:copy` fails with EACCES
        await expect(
          fsp.writeFile(nodePath.join(sealedDir, "SKILL.md"), "hacked\n", "utf8"),
        ).rejects.toThrow();
        await expect(
          fsp.writeFile(nodePath.join(sealedDir, "ROGUE.md"), "hacked\n", "utf8"),
        ).rejects.toThrow();

        const markerV2 = JSON.parse(
          await fsp.readFile(nodePath.join(sealedDir, ".ntn-managed-copy.json"), "utf8"),
        ) as ManagedCopyMarker;
        expect(markerV2.version).toBe(2);
        expect(markerV2.qualifiedName).toBe("ops-kit/deploy-guard");
        expect(Object.keys(markerV2.files ?? {}).sort()).toEqual(["SKILL.md", "scripts/run.sh"]);
        expect((await inspectManagedCopyDir(sealedDir)).dirty).toBe(false);

        // Verify `:copy:writable` target remained writable (`0755` dir, `0644` SKILL.md, `0755` scripts/run.sh, `writable: true`)
        expect((await fsp.stat(writableDir)).mode & 0o200).toBeGreaterThan(0);
        expect(
          (await fsp.stat(nodePath.join(writableDir, "SKILL.md"))).mode & 0o200,
        ).toBeGreaterThan(0);
        const writableMarker = JSON.parse(
          await fsp.readFile(nodePath.join(writableDir, ".ntn-managed-copy.json"), "utf8"),
        ) as ManagedCopyMarker;
        expect(writableMarker.writable).toBe(true);

        // 3) Backward compatibility: legacy v1 `.ntn-managed-copy.json` ({ skillId, effectiveRev }) upgrades cleanly to v2 + sealed
        await unsealDirectoryTreeWritable(sealedDir);
        await fsp.writeFile(
          nodePath.join(sealedDir, ".ntn-managed-copy.json"),
          JSON.stringify({ skillId: markerV2.skillId, effectiveRev: markerV2.effectiveRev }),
          "utf8",
        );
        const trashBucketDir = getSandboxTrashBucketDir(tmpRoot);
        const listTrashEntries = async () =>
          (await fsp.readdir(trashBucketDir).catch(() => [] as string[])).sort();
        await removeInternalCachePath(trashBucketDir).catch(() => undefined);

        const v1Insp = await inspectManagedCopyDir(sealedDir);
        expect(v1Insp.version).toBe(1);
        expect(v1Insp.dirty).toBe(false);
        await run(syncCommand({ full: true, dedupeWindowMs: 0 }));
        const upgradedInsp = await inspectManagedCopyDir(sealedDir);
        expect(upgradedInsp.version).toBe(2);
        expect((await fsp.stat(sealedDir)).mode & 0o777).toBe(0o555);
        // Legacy v1 lacks file digests, so fail-closed upgrade preserves the retiring v1 directory in Trash
        expect((await listTrashEntries()).some((n) => n.startsWith("deploy-guard.retiring-"))).toBe(
          true,
        );
        await removeInternalCachePath(trashBucketDir).catch(() => undefined);

        // 4) Clean v2 upstream update (`c1 -> c2`) smoothly unseals old copy, atomically replaces, re-seals new copy, and physically deletes retiring dir with ZERO Trash entries!
        fakeUpstream.setRepo(
          "https://github.com/acme/ops-kit",
          "main",
          "2222222222222222222222222222222222222222",
          [
            {
              path: "skills/deploy-guard/SKILL.md",
              bytes: enc(
                '---\nname: "deploy-guard"\ndescription: "Deploy guard v2"\n---\n# Deploy Guard V2\n',
              ),
              executable: false,
            },
            {
              path: "skills/deploy-guard/scripts/run.sh",
              bytes: enc("#!/usr/bin/env bash\necho v2\n"),
              executable: true,
            },
          ],
        );
        await run(upstreamCheckOrApplyCommand({ apply: true, syncLocal: true }));
        expect(await fsp.readFile(nodePath.join(sealedDir, "SKILL.md"), "utf8")).toContain(
          "# Deploy Guard V2",
        );
        expect((await fsp.stat(sealedDir)).mode & 0o777).toBe(0o555);
        expect(await listTrashEntries()).toEqual([]);
        expect((await fsp.readdir(sealedCopyRoot)).some((n) => n.includes(".retiring-"))).toBe(
          false,
        );

        // 5) Local tampering (modified SKILL.md + added EXTRA.md + deleted scripts/run.sh):
        //    a) syncCommand NEVER overwrites on upstream c3 update, preserves all local edits, and emits dirty_managed_copy rescue command!
        await unsealDirectoryTreeWritable(sealedDir);
        await fsp.writeFile(
          nodePath.join(sealedDir, "SKILL.md"),
          '---\nname: "deploy-guard"\ndescription: "Local unsaved edit"\n---\n# Local Precious Edits\n',
          "utf8",
        );
        await fsp.writeFile(nodePath.join(sealedDir, "EXTRA.md"), "extra local note\n", "utf8");
        await fsp.unlink(nodePath.join(sealedDir, "scripts/run.sh"));

        const dirtyInsp = await inspectManagedCopyDir(sealedDir);
        expect(dirtyInsp.dirty).toBe(true);
        expect(dirtyInsp.modifiedFiles).toEqual(["SKILL.md"]);
        expect(dirtyInsp.addedFiles).toEqual(["EXTRA.md"]);
        expect(dirtyInsp.deletedFiles).toEqual(["scripts/run.sh"]);

        fakeUpstream.setRepo(
          "https://github.com/acme/ops-kit",
          "main",
          "3333333333333333333333333333333333333333",
          [
            {
              path: "skills/deploy-guard/SKILL.md",
              bytes: enc(
                '---\nname: "deploy-guard"\ndescription: "Deploy guard v3"\n---\n# Deploy Guard V3\n',
              ),
              executable: false,
            },
            {
              path: "skills/deploy-guard/scripts/run.sh",
              bytes: enc("#!/usr/bin/env bash\necho v3\n"),
              executable: true,
            },
          ],
        );
        await run(upstreamCheckOrApplyCommand({ apply: true }));
        const syncOnDirty = await run(syncCommand({ full: true, dedupeWindowMs: 0 }));
        expect(
          syncOnDirty.warnings.some(
            (w) =>
              w.includes("[dirty_managed_copy]") &&
              w.includes(
                `ntn-skills push "${sealedDir}" --to "ops-kit/deploy-guard" --overwrite --adopt`,
              ),
          ),
        ).toBe(true);
        // Sealed dir still holds local precious edits, while clean writableDir updated to V3!
        expect(await fsp.readFile(nodePath.join(sealedDir, "SKILL.md"), "utf8")).toContain(
          "# Local Precious Edits",
        );
        expect(await fsp.readFile(nodePath.join(sealedDir, "EXTRA.md"), "utf8")).toBe(
          "extra local note\n",
        );
        expect(await fsp.readFile(nodePath.join(writableDir, "SKILL.md"), "utf8")).toContain(
          "# Deploy Guard V3",
        );

        //    b) Switching sealedCopyRoot from `:copy` -> `:symlink` ALSO preserves dirty copy without trashing!
        await run(
          Effect.gen(function* () {
            const store = yield* StorePort;
            const cfg = yield* store.readConfig();
            yield* store.writeConfig({
              ...cfg,
              exports: [
                { dir: sealedCopyRoot, profiles: ["default"], default_only: true, mode: "symlink" },
                ...cfg.exports.slice(1),
              ],
            });
          }),
        );
        const syncSwitchBlocked = await run(syncCommand({ full: true, dedupeWindowMs: 0 }));
        expect(
          syncSwitchBlocked.warnings.some(
            (w) => w.includes("[dirty_managed_copy]") && w.includes("switching :copy -> :symlink"),
          ),
        ).toBe(true);
        expect((await fsp.lstat(sealedDir)).isSymbolicLink()).toBe(false);
        expect(await fsp.readFile(nodePath.join(sealedDir, "SKILL.md"), "utf8")).toContain(
          "# Local Precious Edits",
        );

        //    c) Direct `exportCommand` (onConflict="error") fails closed with ConflictError(dirty_managed_copy), while `force: true` moves dirty copy to Trash and installs clean snapshot!
        await run(
          exportCommand({
            toDir: `${adhocCopyRoot}:copy`,
            skills: ["ops-kit/deploy-guard"],
          }),
        );
        const adhocSkillDir = nodePath.join(adhocCopyRoot, "deploy-guard");
        await unsealDirectoryTreeWritable(adhocSkillDir);
        await fsp.writeFile(nodePath.join(adhocSkillDir, "TAMPERED.txt"), "dirty\n", "utf8");
        await expect(
          run(
            exportCommand({
              toDir: adhocCopyRoot,
              skills: ["ops-kit/deploy-guard"],
              mode: "copy",
            }),
          ),
        ).rejects.toMatchObject({
          _tag: "ConflictError",
          kind: "dirty_managed_copy",
          details: ["added: TAMPERED.txt"],
        });
        // Clean writableDir updated to V3 in step 5a with ZERO Trash entries; now verify `--force` on dirty adhocSkillDir DOES preserve retiring dirty copy in Trash!
        expect(await listTrashEntries()).toEqual([]);
        await run(
          exportCommand({
            toDir: adhocCopyRoot,
            skills: ["ops-kit/deploy-guard"],
            mode: "copy",
            force: true,
          }),
        );
        expect(
          await fsp
            .stat(nodePath.join(adhocSkillDir, "TAMPERED.txt"))
            .then(() => true)
            .catch(() => false),
        ).toBe(false);
        expect((await fsp.stat(adhocSkillDir)).mode & 0o777).toBe(0o555);
        const dirtyExportTrashed = await listTrashEntries();
        const trashedRetiringDir = dirtyExportTrashed.find((n) =>
          n.startsWith("deploy-guard.retiring-"),
        );
        expect(trashedRetiringDir).toBeDefined();
        expect(
          await fsp.readFile(
            nodePath.join(trashBucketDir, trashedRetiringDir!, "TAMPERED.txt"),
            "utf8",
          ),
        ).toBe("dirty\n");
        await removeInternalCachePath(trashBucketDir).catch(() => undefined);

        // Also verify clean v2 `:copy` -> `:symlink` -> `:copy` mode transitions produce ZERO Trash entries
        await run(
          exportCommand({
            toDir: `${adhocCopyRoot}:symlink`,
            skills: ["ops-kit/deploy-guard"],
          }),
        );
        expect((await fsp.lstat(adhocSkillDir)).isSymbolicLink()).toBe(true);
        await run(
          exportCommand({
            toDir: `${adhocCopyRoot}:copy`,
            skills: ["ops-kit/deploy-guard"],
          }),
        );
        expect((await fsp.lstat(adhocSkillDir)).isSymbolicLink()).toBe(false);
        expect(await listTrashEntries()).toEqual([]);

        //    d) Retirement / withdrawal (`removeSkillsBatchCommand`): clean writableDir is physically removed with ZERO Trash entries, while dirty sealedDir is preserved untouched with rescue warning!
        await run(removeSkillsBatchCommand({ names: ["ops-kit/deploy-guard"] }));
        const afterRetireSync = await run(syncCommand({ full: true, dedupeWindowMs: 0 }));
        expect(
          afterRetireSync.warnings.some(
            (w) => w.includes("[dirty_managed_copy]") && w.includes("retiring"),
          ),
        ).toBe(true);
        expect(
          await fsp
            .stat(writableDir)
            .then(() => true)
            .catch(() => false),
        ).toBe(false);
        expect(await listTrashEntries()).toEqual([]);
        expect(await fsp.readFile(nodePath.join(sealedDir, "SKILL.md"), "utf8")).toContain(
          "# Local Precious Edits",
        );

        // 6) Bundled skill `:copy` mode: clean mode switches/uninstall physically release with ZERO Trash entries, while `--force` on dirty copy preserves it in Trash
        const bundledDest = nodePath.join(tmpRoot, "bundled-copy-dest");
        const storeRoot = nodePath.join(homeDir, "store");
        await installBundledSkill({ destDir: `${bundledDest}:copy`, storeRoot });
        const bundledCopyDir = nodePath.join(bundledDest, "ntn-skills");
        expect((await fsp.stat(bundledCopyDir)).mode & 0o777).toBe(0o555);
        await installBundledSkill({ destDir: `${bundledDest}:symlink`, storeRoot });
        expect((await fsp.lstat(bundledCopyDir)).isSymbolicLink()).toBe(true);
        await installBundledSkill({ destDir: `${bundledDest}:copy`, storeRoot });
        expect((await fsp.stat(bundledCopyDir)).mode & 0o777).toBe(0o555);
        const cleanBundledUninst = await uninstallBundledSkill({ destDir: bundledDest, storeRoot });
        expect(cleanBundledUninst.status).toBe("removed");
        expect(await listTrashEntries()).toEqual([]);

        await installBundledSkill({ destDir: `${bundledDest}:copy`, storeRoot });
        await unsealDirectoryTreeWritable(bundledCopyDir);
        await fsp.writeFile(nodePath.join(bundledCopyDir, "SKILL.md"), "# Tampered bundled\n");
        await expect(
          installBundledSkill({ destDir: bundledDest, storeRoot, mode: "copy" }),
        ).rejects.toMatchObject({ _tag: "ConflictError", kind: "dirty_managed_copy" });
        await expect(
          uninstallBundledSkill({ destDir: bundledDest, storeRoot }),
        ).rejects.toMatchObject({ _tag: "ConflictError", kind: "dirty_managed_copy" });
        const forcedBundledUninst = await uninstallBundledSkill({
          destDir: bundledDest,
          storeRoot,
          force: true,
        });
        expect(forcedBundledUninst.status).toBe("removed");
        expect((await listTrashEntries()).some((n) => n.startsWith("ntn-skills."))).toBe(true);
      } finally {
        await removeInternalCachePath(tmpRoot).catch(() => undefined);
        await cleanupSandboxTrashBucket(tmpRoot);
      }
    },
  );
});
