import { afterAll, describe, expect, test } from "bun:test";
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
import {
  cleanupMasterGitPairTemplate,
  cloneGitPairFixture,
  runTestGit,
} from "./git-cow-fixture.ts";
import { withCoreSandbox } from "./test-harness.ts";

describe("ntn-skills core: full-direction provenance state machine (CoW Git fixture)", () => {
  afterAll(async () => {
    await cleanupMasterGitPairTemplate();
  });

  test("36. Full Provenance State Machine: Notion -> Repo A (graduate) -> Repo A roundtrip -> Repo A -> Repo B (anti-retire causal migrate) -> Notion (detach --rm-from-repo) + attach --all-matching", async () => {
    await withCoreSandbox(
      async ({ tmpRoot, homeDir, configPath, exportDir, trashBucketDir, fakeNotion }) => {
        const storeLayer = StoreLiveLayer({ homeDir, configPath });
        const liveGitLayer = Layer.mergeAll(
          storeLayer,
          Layer.succeed(NotionPort, fakeNotion.toService()),
          UpstreamLiveLayer.pipe(Layer.provide(storeLayer)),
        );
        const runLiveGit = <A, E>(eff: Effect.Effect<A, E, any>): Promise<A> =>
          Effect.runPromise(eff.pipe(Effect.provide(liveGitLayer)));

        const gitExec = (cwd: string, args: string[]) => runTestGit(cwd, args);
        const { bareA, bareB, workA, workB } = await cloneGitPairFixture(tmpRoot);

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
        expect(
          [...fakeNotion.files.values()].filter((f) => f.skillId === originalAlphaId).length,
        ).toBe(0);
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
        expect(repoAMdV2).toContain(
          'description: "Refined production description for alpha-flow."',
        );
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
        const matAfterDet = await fsp.readFile(
          nodePath.join(exportDir, "alpha-flow/SKILL.md"),
          "utf8",
        );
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
        const divSkill = await runLiveGit(
          createNewSkillCommand({ dir: divDir, visibility: "manual" }),
        );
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
        // Positive forensic assertion: retired repo directory was moved to sandbox trash (never permanent rm or host ~/.Trash)
        const trashedItems = await fsp.readdir(trashBucketDir).catch(() => [] as string[]);
        expect(trashedItems.length).toBeGreaterThan(0);
      },
    );
  });
});
