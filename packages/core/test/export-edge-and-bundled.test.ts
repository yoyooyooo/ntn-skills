import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as nodePath from "node:path";
import { Effect } from "effect";
import { makeIsolatedExecTmpRoot, removeIsolatedExecTmpRoot } from "../../../scripts/exec-tmp.ts";
import { installBundledSkill, uninstallBundledSkill } from "../../cli/src/bundled-skill.ts";
import {
  ConflictError,
  TEST_LIBRARY_ID,
  addSourceCommand,
  attachSkillsBatchCommand,
  classifySensitiveFile,
  createNewSkillCommand,
  detachSkillsBatchCommand,
  editOrPullSkillCommand,
  exportCommand,
  initLibraryCommand,
  migrateSkillsCommand,
  planExportTarget,
  publishExportTarget,
  pushWorkdirCommand,
  removeInternalCachePath,
  scanLocalSkillDirectory,
  setSkillMetaCommand,
  syncCommand,
  upstreamCheckOrApplyCommand,
} from "../src/core.public.ts";
import { FakeUpstreamBackend } from "./fakes.ts";
import {
  cleanupMasterGitPairTemplate,
  cloneGitPairFixture,
  retainMasterGitPairTemplate,
  runTestGitAsync,
} from "./git-cow-fixture.ts";
import { cleanupSandboxTrashBucket } from "./preload.ts";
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

        // #10 regression: External symlink containing `_bundled/ntn-skills` OUTSIDE storeRoot MUST NOT be treated as bundled!
        await fsp.rm(slot, { recursive: true, force: true });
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
});
