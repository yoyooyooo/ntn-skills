import { afterAll, describe, expect, test } from "bun:test";
import * as fsp from "node:fs/promises";
import * as nodePath from "node:path";
import { Effect, Layer } from "effect";
import {
  NotionPort,
  StoreLiveLayer,
  TEST_LIBRARY_ID,
  UpstreamLiveLayer,
  attachSkillsBatchCommand,
  createNewSkillCommand,
  detachSkillsBatchCommand,
  editOrPullSkillCommand,
  initLibraryCommand,
  migrateSkillsCommand,
  setSkillMetaCommand,
  upstreamCheckOrApplyCommand,
} from "../src/core.public.ts";
import type { FakeNotionBackend } from "./fakes.ts";
import {
  cleanupMasterGitPairTemplate,
  cloneGitPairFixture,
  retainMasterGitPairTemplate,
  runTestGitAsync,
} from "./git-cow-fixture.ts";
import { withCoreSandbox } from "./test-harness.ts";

async function setupLiveGitEnv(args: {
  readonly tmpRoot: string;
  readonly homeDir: string;
  readonly configPath: string;
  readonly exportDir: string;
  readonly fakeNotion: FakeNotionBackend;
}) {
  const storeLayer = StoreLiveLayer({ homeDir: args.homeDir, configPath: args.configPath });
  const liveGitLayer = Layer.mergeAll(
    storeLayer,
    Layer.succeed(NotionPort, args.fakeNotion.toService()),
    UpstreamLiveLayer.pipe(Layer.provide(storeLayer)),
  );
  const runLiveGit = <A, E>(eff: Effect.Effect<A, E, any>): Promise<A> =>
    Effect.runPromise(eff.pipe(Effect.provide(liveGitLayer)));
  const repos = await cloneGitPairFixture(args.tmpRoot);
  await runLiveGit(
    initLibraryCommand({
      rootPageId: TEST_LIBRARY_ID,
      exportDirs: [args.exportDir],
    }),
  );
  return { runLiveGit, ...repos };
}

async function seedAlphaAndDep(
  tmpRoot: string,
  runLiveGit: <A, E>(eff: Effect.Effect<A, E, any>) => Promise<A>,
) {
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
  return { depCreated, alphaCreated, originalAlphaId: alphaCreated.skillId };
}

describe("ntn-skills core: full-direction provenance state machine (CoW Git fixture)", () => {
  retainMasterGitPairTemplate();
  afterAll(async () => {
    await cleanupMasterGitPairTemplate();
  });

  test.concurrent(
    "36a. Notion -> Repo A graduation (dry-run + push) & Repo A roundtrip (Description + Local Patch bake)",
    async () => {
      await withCoreSandbox(async ({ tmpRoot, homeDir, configPath, exportDir, fakeNotion }) => {
        const { runLiveGit, workA } = await setupLiveGitEnv({
          tmpRoot,
          homeDir,
          configPath,
          exportDir,
          fakeNotion,
        });
        const { depCreated, originalAlphaId } = await seedAlphaAndDep(tmpRoot, runLiveGit);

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
      });
    },
  );

  test.concurrent(
    "36b. Repo A -> Repo B cross-repo causal anti-retire migration & Repo B -> Notion detach (--rm-from-repo)",
    async () => {
      await withCoreSandbox(
        async ({ tmpRoot, homeDir, configPath, exportDir, trashBucketDir, fakeNotion }) => {
          const { runLiveGit, workA, workB } = await setupLiveGitEnv({
            tmpRoot,
            homeDir,
            configPath,
            exportDir,
            fakeNotion,
          });
          const { depCreated, originalAlphaId } = await seedAlphaAndDep(tmpRoot, runLiveGit);

          await runLiveGit(
            migrateSkillsCommand({
              names: ["alpha-flow"],
              toRepoDir: workA,
              sourceQuery: "my-skills",
              subdir: "skills/ops",
              push: true,
            }),
          );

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

          const upAfterCross = await runLiveGit(upstreamCheckOrApplyCommand({ apply: true }));
          expect(upAfterCross.failed).toBe(0);
          const afterCrossRec = fakeNotion.skills.get(originalAlphaId)!;
          expect(afterCrossRec.enabled).toBe(true);
          expect(afterCrossRec.originSourceId).toBe(crossRes.targetSourceId);
          expect(afterCrossRec.requiresIds).toEqual([depCreated.skillId]);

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
          const trashedItems = await fsp.readdir(trashBucketDir).catch(() => [] as string[]);
          expect(trashedItems.length).toBeGreaterThan(0);
        },
      );
    },
  );

  test.concurrent(
    "36c. Manual repo push unattachedDraftMatches discovery & attach --all-matching batch claim",
    async () => {
      await withCoreSandbox(async ({ tmpRoot, homeDir, configPath, exportDir, fakeNotion }) => {
        const { runLiveGit, workA } = await setupLiveGitEnv({
          tmpRoot,
          homeDir,
          configPath,
          exportDir,
          fakeNotion,
        });
        const { depCreated } = await seedAlphaAndDep(tmpRoot, runLiveGit);

        await runLiveGit(
          migrateSkillsCommand({
            names: ["alpha-flow"],
            toRepoDir: workA,
            sourceQuery: "my-skills",
            subdir: "skills/ops",
            push: true,
          }),
        );

        await runLiveGit(
          editOrPullSkillCommand({
            name: "helper-dep",
            targetDir: nodePath.join(workA, "skills/helper-dep"),
            clean: true,
          }),
        );
        await runTestGitAsync(workA, ["add", "skills/helper-dep"]);
        await runTestGitAsync(workA, ["commit", "-q", "-m", "feat: add helper-dep manually"]);
        await runTestGitAsync(workA, ["push", "-q", "origin", "main"]);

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
      });
    },
  );

  test.concurrent(
    "36d. Multi-machine --push preflight: stale clean clone auto fast-forwards & diverged local branch aborts cleanly",
    async () => {
      await withCoreSandbox(async ({ tmpRoot, homeDir, configPath, exportDir, fakeNotion }) => {
        const { runLiveGit, workA } = await setupLiveGitEnv({
          tmpRoot,
          homeDir,
          configPath,
          exportDir,
          fakeNotion,
        });
        await seedAlphaAndDep(tmpRoot, runLiveGit);

        // CoW-copy workA into workA2 (Machine 2 clone tracking same bareA origin)
        const workA2 = nodePath.join(tmpRoot, "work-a-machine2");
        await fsp.cp(workA, workA2, { recursive: true });

        // Machine 1 advances Repo A on remote while Machine 2 stays behind
        await fsp.writeFile(nodePath.join(workA, "MACHINE1.md"), "machine 1 update\n", "utf8");
        await runTestGitAsync(workA, ["add", "MACHINE1.md"]);
        await runTestGitAsync(workA, ["commit", "-q", "-m", "chore: machine 1 advance"]);
        await runTestGitAsync(workA, ["push", "-q", "origin", "main"]);

        const ffRes = await runLiveGit(
          migrateSkillsCommand({
            names: ["alpha-flow"],
            toRepoDir: workA2,
            sourceQuery: "my-skills",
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
        await runTestGitAsync(workA, ["add", "DIVERGE.md"]);
        await runTestGitAsync(workA, [
          "commit",
          "-q",
          "-m",
          "chore: local diverged commit on machine 1",
        ]);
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
      });
    },
  );
});
