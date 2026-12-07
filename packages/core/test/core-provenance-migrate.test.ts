import { afterAll, describe, expect, test } from "bun:test";
import * as fsp from "node:fs/promises";
import * as nodePath from "node:path";
import { Effect, Layer } from "effect";
import {
  NotionPort,
  StoreLiveLayer,
  StorePort,
  TEST_LIBRARY_ID,
  UpstreamLiveLayer,
  addSourceCommand,
  attachSkillsBatchCommand,
  createNewSkillCommand,
  detachSkillsBatchCommand,
  doctorCommand,
  editOrPullSkillCommand,
  initLibraryCommand,
  loadSkillCommand,
  migrateSkillsCommand,
  normalizePrUrlForOrigin,
  normalizeRepoIdentity,
  parseGitRemoteForPr,
  pushWorkdirCommand,
  removeGitTrackedSubdirSafely,
  removeSkillCommand,
  removeSkillsBatchCommand,
  resolveInheritedSourceProfiles,
  setSkillMetaCommand,
  splitScopedSkillTarget,
  syncSourceSkillsCommand,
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
          // Headless TCC safety: Git repo removals use lstat+realpath+fsp.rm after Git clean check (ZERO ~/.Trash calls!)
          const trashedItems = await fsp.readdir(trashBucketDir).catch(() => [] as string[]);
          expect(trashedItems).toEqual([]);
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

  test("36e. Protected-branch / self-hosted Forgejo PR mode (migrate --pr isolated worktree + fake gh + .ts.net GH_HOST & https:// URL normalization + no-diff skip) & post-merge attach --rm-from-repo --push causal cleanup", async () => {
    // 1) Pure URL parser & Forgejo/Gitea http:// -> https:// PR URL normalization
    expect(
      parseGitRemoteForPr("https://git-internal.tailnet-demo.ts.net/acme/team-docs.git"),
    ).toEqual({
      scheme: "https",
      host: "git-internal.tailnet-demo.ts.net",
      originOrigin: "https://git-internal.tailnet-demo.ts.net",
      ownerRepo: "acme/team-docs",
    });
    expect(parseGitRemoteForPr("git@git-internal.tailnet-demo.ts.net:acme/team-docs.git")).toEqual({
      scheme: "ssh",
      host: "git-internal.tailnet-demo.ts.net",
      originOrigin: "https://git-internal.tailnet-demo.ts.net",
      ownerRepo: "acme/team-docs",
    });
    expect(parseGitRemoteForPr("ssh://git@github.com/yoyooyooo/ntn-skills.git")).toEqual({
      scheme: "ssh",
      host: "github.com",
      originOrigin: "https://github.com",
      ownerRepo: "yoyooyooo/ntn-skills",
    });
    expect(
      parseGitRemoteForPr("https://git-internal.tailnet-demo.ts.net:8443/acme/team-docs.git"),
    ).toEqual({
      scheme: "https",
      host: "git-internal.tailnet-demo.ts.net:8443",
      originOrigin: "https://git-internal.tailnet-demo.ts.net:8443",
      ownerRepo: "acme/team-docs",
    });
    expect(parseGitRemoteForPr("file:///tmp/acme/team-docs.git")).toEqual({
      scheme: "file",
      host: "",
      originOrigin: null,
      ownerRepo: "acme/team-docs",
    });
    expect(parseGitRemoteForPr("")).toBeNull();
    expect(parseGitRemoteForPr("https://invalid-single-seg.ts.net/onlyone")).toBeNull();
    expect(
      normalizePrUrlForOrigin(
        "Creating pull request...\nhttp://git-internal.tailnet-demo.ts.net:3000/acme/team-docs/pull/42\n",
        "https://git-internal.tailnet-demo.ts.net/acme/team-docs.git",
      ),
    ).toBe("https://git-internal.tailnet-demo.ts.net/acme/team-docs/pull/42");
    expect(
      normalizePrUrlForOrigin(
        "http://git-internal.tailnet-demo.ts.net:3000/acme/team-docs/pull/42\n",
        "git@git-internal.tailnet-demo.ts.net:acme/team-docs.git",
      ),
    ).toBe("https://git-internal.tailnet-demo.ts.net/acme/team-docs/pull/42");
    expect(
      normalizePrUrlForOrigin(
        "https://github.com/yoyooyooo/ntn-skills/pull/31\n",
        "https://github.com/yoyooyooo/ntn-skills.git",
      ),
    ).toBe("https://github.com/yoyooyooo/ntn-skills/pull/31");
    expect(splitScopedSkillTarget("/alpha-flow").invalid).toBe(true);
    expect(splitScopedSkillTarget("$/alpha-flow").invalid).toBe(true);
    expect(splitScopedSkillTarget("team-docs/").invalid).toBe(true);
    expect(splitScopedSkillTarget("a/b/c").invalid).toBe(true);
    expect(splitScopedSkillTarget("$team-docs/alpha-flow")).toEqual({
      scopedSource: "team-docs",
      skillName: "alpha-flow",
    });
    expect(
      resolveInheritedSourceProfiles(undefined, [
        { profiles: ["company"] },
        { profiles: ["company", "pro"] },
      ]),
    ).toEqual(["company"]);
    expect(resolveInheritedSourceProfiles(undefined, [], [{ profiles: ["company"] }])).toEqual([
      "company",
    ]);

    await withCoreSandbox(
      async ({ tmpRoot, homeDir, configPath, exportDir, trashBucketDir, fakeNotion }) => {
        const { runLiveGit, workA, workB, bareB } = await setupLiveGitEnv({
          tmpRoot,
          homeDir,
          configPath,
          exportDir,
          fakeNotion,
        });
        const bareBUrl = `file://${bareB}`;
        const { originalAlphaId } = await seedAlphaAndDep(tmpRoot, runLiveGit);

        // Graduate alpha-flow into Repo A (my-skills) first, then add a Local Patch on it
        await runLiveGit(
          migrateSkillsCommand({
            names: ["alpha-flow"],
            toRepoDir: workA,
            sourceQuery: "my-skills",
            subdir: "skills/ops",
            push: true,
          }),
        );
        const oldMySkillsSourceId = fakeNotion.skills.get(originalAlphaId)!.originSourceId!;
        await runLiveGit(
          setSkillMetaCommand({
            name: "alpha-flow",
            localPatch: '@replace "ModernAgent" => "AcmeCorpAgent"',
          }),
        );

        // Set up Repo B (team-docs) with protected `master` branch and local git insteadOf redirect
        await runTestGitAsync(workB, ["checkout", "-q", "-b", "master"]);
        await fsp.writeFile(nodePath.join(workB, "TEAM.md"), "# AGS Team Docs\n", "utf8");
        await runTestGitAsync(workB, ["add", "TEAM.md"]);
        await runTestGitAsync(workB, ["commit", "-q", "-m", "chore: init master"]);
        await runTestGitAsync(workB, ["push", "-q", "origin", "master"]);
        await runTestGitAsync(bareB, ["symbolic-ref", "HEAD", "refs/heads/master"]);

        const teamHttpsUrl = "https://git-internal.tailnet-demo.ts.net/acme/team-docs.git";
        await runTestGitAsync(workB, ["remote", "set-url", "origin", teamHttpsUrl]);
        await runTestGitAsync(workB, ["config", `url.${bareBUrl}.insteadOf`, teamHttpsUrl]);

        // Put workB onto a completely unrelated WIP branch with uncommitted dirty files!
        await runTestGitAsync(workB, ["checkout", "-q", "-b", "wip/unrelated-local-work"]);
        await fsp.writeFile(nodePath.join(workB, "WIP_UNTRACKED.txt"), "do not touch!\n", "utf8");
        await fsp.writeFile(nodePath.join(workB, "TEAM.md"), "# Local dirty edit\n", "utf8");

        // Build fake `gh` executable recording argv & env (GH_HOST, HTTP_PROXY)
        const ghLogPath = nodePath.join(tmpRoot, "fake-gh-invocations.jsonl");
        const fakeGhBin = nodePath.join(tmpRoot, "fake-gh");
        await fsp.writeFile(
          fakeGhBin,
          `#!/usr/bin/env bun
import * as fs from "node:fs";
const record = {
  argv: process.argv.slice(2),
  ghHost: process.env.GH_HOST ?? null,
  httpProxy: process.env.HTTP_PROXY ?? null,
  httpsProxy: process.env.HTTPS_PROXY ?? null,
  noProxy: process.env.NO_PROXY ?? null,
};
fs.appendFileSync(${JSON.stringify(ghLogPath)}, JSON.stringify(record) + "\\n", "utf8");
console.log("http://git-internal.tailnet-demo.ts.net:3000/acme/team-docs/pull/42");
`,
          { encoding: "utf8", mode: 0o755 },
        );

        // Boundary checks: --pr + --push, --pr + --from-repo, --branch without --pr, --branch === --base, attach --push without --rm-from-repo
        expect(
          (
            await runLiveGit(
              Effect.result(
                migrateSkillsCommand({
                  names: ["alpha-flow"],
                  toRepoDir: workB,
                  pr: true,
                  push: true,
                }),
              ),
            )
          )._tag,
        ).toBe("Failure");
        expect(
          (
            await runLiveGit(
              Effect.result(
                migrateSkillsCommand({
                  names: ["alpha-flow"],
                  toRepoDir: workB,
                  pr: true,
                  fromRepoDir: workA,
                }),
              ),
            )
          )._tag,
        ).toBe("Failure");
        expect(
          (
            await runLiveGit(
              Effect.result(
                migrateSkillsCommand({
                  names: ["alpha-flow"],
                  toRepoDir: workB,
                  prBranch: "feat/no-pr-flag",
                }),
              ),
            )
          )._tag,
        ).toBe("Failure");
        expect(
          (
            await runLiveGit(
              Effect.result(
                migrateSkillsCommand({
                  names: ["alpha-flow"],
                  toRepoDir: workB,
                  pr: true,
                  prBase: "master",
                  prBranch: "master",
                }),
              ),
            )
          )._tag,
        ).toBe("Failure");
        expect(
          (
            await runLiveGit(
              Effect.result(
                attachSkillsBatchCommand({
                  names: ["alpha-flow"],
                  sourceQuery: "my-skills",
                  push: true,
                }),
              ),
            )
          )._tag,
        ).toBe("Failure");

        const prevGhBin = process.env.NTN_SKILLS_GH_BIN;
        const prevHttpProxy = process.env.HTTP_PROXY;
        const prevHttpsProxy = process.env.HTTPS_PROXY;
        process.env.NTN_SKILLS_GH_BIN = fakeGhBin;
        process.env.HTTP_PROXY = "http://127.0.0.1:9";
        process.env.HTTPS_PROXY = "http://127.0.0.1:9";
        try {
          // Dry-run --pr preview performs zero Git pushes and zero gh invocations
          const prDry = await runLiveGit(
            migrateSkillsCommand({
              names: ["alpha-flow"],
              toRepoDir: workB,
              sourceQuery: "team-docs",
              pr: true,
              prBase: "master",
              prBranch: "feat/sync-alpha-flow",
              dryRun: true,
            }),
          );
          expect(prDry.dryRun).toBe(true);
          expect(prDry.prMode).toBe(true);
          expect(prDry.prBase).toBe("master");
          expect(prDry.prBranch).toBe("feat/sync-alpha-flow");
          expect(prDry.reboundInNotion).toBe(false);
          expect(
            await fsp
              .stat(ghLogPath)
              .then(() => true)
              .catch(() => false),
          ).toBe(false);

          // Live --pr execution from isolated worktree while workB is on dirty wip/unrelated-local-work!
          const prRes = await runLiveGit(
            migrateSkillsCommand({
              names: ["alpha-flow"],
              toRepoDir: workB,
              sourceQuery: "team-docs",
              pr: true,
              prBase: "master",
              prBranch: "feat/sync-alpha-flow",
              prTitle: "feat(skills): add alpha-flow",
              prBody: "Automated PR body",
            }),
          );
          expect(prRes.prMode).toBe(true);
          expect(prRes.alreadyUpToDate).toBe(false);
          expect(prRes.committedAndPushed).toBe(true);
          expect(prRes.reboundInNotion).toBe(false);
          expect(prRes.prUrl).toBe(
            "https://git-internal.tailnet-demo.ts.net/acme/team-docs/pull/42",
          );

          // Verify fake gh received GH_HOST=git-internal.tailnet-demo.ts.net, stripped HTTP_PROXY, and exact -R acme/team-docs
          const ghCalls = (await fsp.readFile(ghLogPath, "utf8"))
            .trim()
            .split("\n")
            .map((l) => JSON.parse(l));
          expect(ghCalls.length).toBe(1);
          expect(ghCalls[0].ghHost).toBe("git-internal.tailnet-demo.ts.net");
          expect(ghCalls[0].httpProxy).toBeNull();
          expect(ghCalls[0].httpsProxy).toBeNull();
          expect(ghCalls[0].noProxy).toContain(".ts.net");
          expect(ghCalls[0].argv).toEqual([
            "pr",
            "create",
            "--base",
            "master",
            "--head",
            "feat/sync-alpha-flow",
            "--title",
            "feat(skills): add alpha-flow",
            "--body",
            "Automated PR body",
            "-R",
            "acme/team-docs",
          ]);

          // Verify 0 pollution in workB: still on wip/unrelated-local-work, dirty files intact, 0 leftover worktrees or temp dirs!
          const curBranch = (
            await runTestGitAsync(workB, ["rev-parse", "--abbrev-ref", "HEAD"])
          ).trim();
          expect(curBranch).toBe("wip/unrelated-local-work");
          expect(await fsp.readFile(nodePath.join(workB, "WIP_UNTRACKED.txt"), "utf8")).toBe(
            "do not touch!\n",
          );
          expect(await fsp.readFile(nodePath.join(workB, "TEAM.md"), "utf8")).toBe(
            "# Local dirty edit\n",
          );
          expect(
            await fsp
              .stat(nodePath.join(workB, "skills/alpha-flow"))
              .then(() => true)
              .catch(() => false),
          ).toBe(false);
          const wtList = await runTestGitAsync(workB, ["worktree", "list"]);
          expect(wtList).not.toContain("ntn-pr-worktree-");
          const dotGitEntries = await fsp.readdir(nodePath.join(workB, ".git"));
          expect(dotGitEntries.some((n) => n.startsWith("ntn-pr-worktree-"))).toBe(false);

          // Verify causal invariant while PR is unmerged: Notion still points to my-skills, Local Patch preserved, workA intact!
          const midSkill = fakeNotion.skills.get(originalAlphaId)!;
          expect(midSkill.originSourceId).toBe(oldMySkillsSourceId);
          expect(midSkill.localPatch).toContain("AcmeCorpAgent");
          expect(
            await fsp
              .stat(nodePath.join(workA, "skills/ops/alpha-flow/SKILL.md"))
              .then(() => true)
              .catch(() => false),
          ).toBe(true);

          // Simulate rebase-merge of PR branch into bareB `master` on server
          const prHeadSha = (
            await runTestGitAsync(bareB, ["rev-parse", "refs/heads/feat/sync-alpha-flow"])
          ).trim();
          await runTestGitAsync(bareB, ["update-ref", "refs/heads/master", prHeadSha]);

          // Re-running migrate --pr against already-merged master detects 0 diff -> alreadyUpToDate=true, 0 new gh calls!
          const noopPr = await runLiveGit(
            migrateSkillsCommand({
              names: ["alpha-flow"],
              toRepoDir: workB,
              sourceQuery: "team-docs",
              pr: true,
              prBase: "master",
              prBranch: "feat/sync-alpha-flow-noop",
            }),
          );
          expect(noopPr.alreadyUpToDate).toBe(true);
          expect(noopPr.committedAndPushed).toBe(false);
          expect(noopPr.prUrl).toBeNull();
          const ghCallsAfterNoop = (await fsp.readFile(ghLogPath, "utf8")).trim().split("\n");
          expect(ghCallsAfterNoop.length).toBe(1);

          // Existing local branch collision & invalid branch name guards
          expect(
            (
              await runLiveGit(
                Effect.result(
                  migrateSkillsCommand({
                    names: ["alpha-flow"],
                    toRepoDir: workB,
                    pr: true,
                    prBase: "master",
                    prBranch: "wip/unrelated-local-work",
                  }),
                ),
              )
            )._tag,
          ).toBe("Failure");
          expect(
            (
              await runLiveGit(
                Effect.result(
                  migrateSkillsCommand({
                    names: ["alpha-flow"],
                    toRepoDir: workB,
                    pr: true,
                    prBase: "master",
                    prBranch: "-bad..branch",
                  }),
                ),
              )
            )._tag,
          ).toBe("Failure");
        } finally {
          if (prevGhBin === undefined) Reflect.deleteProperty(process.env, "NTN_SKILLS_GH_BIN");
          else process.env.NTN_SKILLS_GH_BIN = prevGhBin;
          if (prevHttpProxy === undefined) Reflect.deleteProperty(process.env, "HTTP_PROXY");
          else process.env.HTTP_PROXY = prevHttpProxy;
          if (prevHttpsProxy === undefined) Reflect.deleteProperty(process.env, "HTTPS_PROXY");
          else process.env.HTTPS_PROXY = prevHttpsProxy;
        }

        // Register Source `team-docs` pointing to bareBUrl@master (offline local bare repo) for post-merge attach --rm-from-repo!
        const { source: teamSource } = await runLiveGit(
          addSourceCommand({
            name: "team-docs",
            repoUrl: bareBUrl,
            ref: "master",
            policy: "track",
          }),
        );

        // Reject --rm-from-repo when pointing at the exact same repository as target --source
        const workBSame = nodePath.join(tmpRoot, "work-b-same");
        await fsp.cp(workB, workBSame, { recursive: true });
        await runTestGitAsync(workBSame, ["remote", "set-url", "origin", bareBUrl]);
        expect(
          (
            await runLiveGit(
              Effect.result(
                attachSkillsBatchCommand({
                  names: ["alpha-flow"],
                  sourceQuery: "team-docs",
                  rmFromRepoDir: workBSame,
                }),
              ),
            )
          )._tag,
        ).toBe("Failure");

        // Dry-run attach --rm-from-repo previews oldDir removal without mutating Notion or deleting workA
        const attachDry = await runLiveGit(
          attachSkillsBatchCommand({
            names: ["alpha-flow"],
            sourceQuery: "team-docs",
            clearPatches: true,
            rmFromRepoDir: workA,
            push: true,
            dryRun: true,
          }),
        );
        expect(attachDry.dryRun).toBe(true);
        expect(attachDry.attached[0]?.oldSourceId).toBe(oldMySkillsSourceId);
        expect(attachDry.attached[0]?.removedOldRepoDir).toBe(
          nodePath.join(workA, "skills/ops/alpha-flow"),
        );
        expect(fakeNotion.skills.get(originalAlphaId)?.originSourceId).toBe(oldMySkillsSourceId);
        expect(
          await fsp
            .stat(nodePath.join(workA, "skills/ops/alpha-flow/SKILL.md"))
            .then(() => true)
            .catch(() => false),
        ).toBe(true);

        // Live attach --rm-from-repo --push atomically rebinds Notion FIRST, then trashes & pushes workA removal!
        const attachLive = await runLiveGit(
          attachSkillsBatchCommand({
            names: ["alpha-flow"],
            sourceQuery: "team-docs",
            clearPatches: true,
            rmFromRepoDir: workA,
            push: true,
          }),
        );
        expect(attachLive.dryRun).toBe(false);
        expect(attachLive.pushedOldRepoCommit).toBeTruthy();
        expect(attachLive.attached[0]?.sourceId).toBe(teamSource.id);
        expect(attachLive.attached[0]?.clearedPatches).toBe(true);
        expect(attachLive.attached[0]?.removedOldRepoDir).toBe(
          nodePath.join(workA, "skills/ops/alpha-flow"),
        );
        expect(
          await fsp
            .stat(nodePath.join(workA, "skills/ops/alpha-flow"))
            .then(() => true)
            .catch(() => false),
        ).toBe(false);
        expect(fakeNotion.sources.get(oldMySkillsSourceId)?.pinnedCommit).toBe(
          attachLive.pushedOldRepoCommit!,
        );
        // Headless TCC safety: attach --rm-from-repo uses lstat+realpath+fsp.rm (ZERO ~/.Trash calls!)
        const trashed = await fsp.readdir(trashBucketDir).catch(() => [] as string[]);
        expect(trashed).toEqual([]);

        // Subsequent upstream apply across all sources keeps alpha-flow 100% active on team-docs with baked patch!
        const upCheck = await runLiveGit(upstreamCheckOrApplyCommand({ apply: true }));
        expect(upCheck.failed).toBe(0);
        const finalRec = fakeNotion.skills.get(originalAlphaId)!;
        expect(finalRec.enabled).toBe(true);
        expect(finalRec.originSourceId).toBe(teamSource.id);
        expect(finalRec.localPatch ?? "").toBe("");
        const exportedMd = await fsp.readFile(
          nodePath.join(exportDir, "alpha-flow/SKILL.md"),
          "utf8",
        );
        expect(exportedMd).toContain("AcmeCorpAgent");

        // Cross-profile authoring: when host profiles exclude 'company' (e.g. ['default', 'pro']),
        // edit/pull/push and new-skill duplicate guard still resolve 'company'-profile skills offline!
        await runLiveGit(
          Effect.gen(function* () {
            const store = yield* StorePort;
            const cfg = yield* store.readConfig();
            yield* store.writeConfig({
              ...cfg,
              profiles: ["default", "pro"],
              exports: cfg.exports.map((ex) => ({ ...ex, profiles: ["default", "pro"] })),
            });
          }),
        );
        await runLiveGit(
          setSkillMetaCommand({
            names: ["alpha-flow"],
            addProfiles: ["company"],
            rmProfiles: ["default"],
          }),
        );
        const catAfterProfile = await runLiveGit(
          Effect.gen(function* () {
            const store = yield* StorePort;
            return yield* store.readCatalog();
          }),
        );
        expect(catAfterProfile.entries.some((e) => e.name === "alpha-flow")).toBe(false);

        const editedCompany = await runLiveGit(
          editOrPullSkillCommand({ name: "team-docs/alpha-flow" }),
        );
        expect(editedCompany.meta.skillName).toBe("alpha-flow");
        const editedMd = await fsp.readFile(
          nodePath.join(editedCompany.workdir, "SKILL.md"),
          "utf8",
        );
        expect(editedMd).toContain("AcmeCorpAgent");
        await fsp.writeFile(
          nodePath.join(editedCompany.workdir, "SKILL.md"),
          editedMd.replace("AcmeCorpAgent", "AcmeCorpAgentV2"),
          "utf8",
        );
        const pushedCompany = await runLiveGit(
          pushWorkdirCommand({ workdir: editedCompany.workdir }),
        );
        expect(pushedCompany.updatedMain).toBe(true);

        // Duplicate guard on createNewSkillCommand also catches active cross-profile skills
        const dupDraftDir = nodePath.join(tmpRoot, "dup-alpha-flow");
        await fsp.mkdir(dupDraftDir, { recursive: true });
        await fsp.writeFile(
          nodePath.join(dupDraftDir, "SKILL.md"),
          "---\nname: alpha-flow\ndescription: dup\n---\n# Dup\n",
          "utf8",
        );
        const dupRes = await runLiveGit(Effect.result(createNewSkillCommand({ dir: dupDraftDir })));
        expect(dupRes._tag).toBe("Failure");

        // Shell-expanded empty "$unset/alpha-flow" -> "/alpha-flow" MUST fail closed instead of hitting alpha-flow!
        expect(
          (await runLiveGit(Effect.result(editOrPullSkillCommand({ name: "/alpha-flow" }))))._tag,
        ).toBe("Failure");
        expect(
          (await runLiveGit(Effect.result(loadSkillCommand({ name: "/alpha-flow" }))))._tag,
        ).toBe("Failure");
        // Literal '$source/skill' resolves cleanly
        const editedWithDollar = await runLiveGit(
          editOrPullSkillCommand({ name: "$team-docs/alpha-flow" }),
        );
        expect(editedWithDollar.meta.skillName).toBe("alpha-flow");

        // --rm-from-repo rejects non-git directories and mismatched repository origins
        expect(
          (
            await runLiveGit(
              Effect.result(
                attachSkillsBatchCommand({
                  names: ["alpha-flow"],
                  sourceQuery: "my-skills",
                  sourcePath: "skills/ops/alpha-flow",
                  rmFromRepoDir: tmpRoot,
                }),
              ),
            )
          )._tag,
        ).toBe("Failure");
        expect(
          (
            await runLiveGit(
              Effect.result(
                attachSkillsBatchCommand({
                  names: ["alpha-flow"],
                  sourceQuery: "my-skills",
                  sourcePath: "skills/ops/alpha-flow",
                  rmFromRepoDir: workA,
                }),
              ),
            )
          )._tag,
        ).toBe("Failure");

        // Retired tombstone cannot be resurrected by migrate or edit
        await runLiveGit(removeSkillCommand({ name: "helper-dep" }));
        expect(
          (
            await runLiveGit(
              Effect.result(
                migrateSkillsCommand({
                  names: ["helper-dep"],
                  toRepoDir: workB,
                }),
              ),
            )
          )._tag,
        ).toBe("Failure");
      },
    );
  });

  test("36f. Owned-repo bilateral rm (--rm-from-repo / --from-repo / --push / --archive), third-party repo guard, local_upstreams source binding & context-router preservation", async () => {
    await withCoreSandbox(async ({ tmpRoot, homeDir, configPath, exportDir, fakeNotion }) => {
      const { runLiveGit, workA, bareA, workB, bareB } = await setupLiveGitEnv({
        tmpRoot,
        homeDir,
        configPath,
        exportDir,
        fakeNotion,
      });
      const bareAUrl = nodePath.isAbsolute(bareA) ? `file://${bareA}` : bareA;
      const bareBUrl = nodePath.isAbsolute(bareB) ? `file://${bareB}` : bareB;

      // 1. Seed external third-party repo (workB -> bareBUrl, NOT registered in local_upstreams)
      await fsp.mkdir(nodePath.join(workB, "skills/ext-arena"), { recursive: true });
      await fsp.writeFile(
        nodePath.join(workB, "skills/ext-arena/SKILL.md"),
        '---\nname: "ext-arena"\ndescription: "External open-source skill"\n---\n# Ext Arena\n',
        "utf8",
      );
      await runTestGitAsync(workB, ["add", "-A"]);
      await runTestGitAsync(workB, ["commit", "-q", "-m", "seed ext-arena"]);
      await runTestGitAsync(workB, ["push", "-q", "origin", "HEAD"]);
      await runLiveGit(
        addSourceCommand({
          repoUrl: bareBUrl,
          name: "ExtOpenSource",
          ref: "main",
          policy: "manual",
        }),
      );

      // 2. Seed owned repo (workA -> bareAUrl) with context-router (must keep!) + firecrawl-router + opencli-router
      for (const slug of ["context-router", "firecrawl-router", "opencli-router"]) {
        await fsp.mkdir(nodePath.join(workA, `skills/${slug}`), { recursive: true });
        await fsp.writeFile(
          nodePath.join(workA, `skills/${slug}/SKILL.md`),
          `---\nname: "${slug}"\ndescription: "Router ${slug}"\n---\n# ${slug}\n`,
          "utf8",
        );
      }
      await runTestGitAsync(workA, ["add", "-A"]);
      await runTestGitAsync(workA, ["commit", "-q", "-m", "seed my-skills routers"]);
      await runTestGitAsync(workA, ["push", "-q", "origin", "HEAD"]);
      const mySkillsSrc = await runLiveGit(
        addSourceCommand({
          repoUrl: bareAUrl,
          name: "my-skills",
          ref: "main",
          rootPrefix: "skills",
          policy: "track",
          visibility: "discoverable",
        }),
      );

      // 3. Seed pure Notion-native skill with a supporting file
      const nativeDir = nodePath.join(tmpRoot, "subagent-mode-router");
      await fsp.mkdir(nodePath.join(nativeDir, "references"), { recursive: true });
      await fsp.writeFile(
        nodePath.join(nativeDir, "SKILL.md"),
        '---\nname: "subagent-mode-router"\ndescription: "Native router"\n---\n# Subagent Mode Router\n',
        "utf8",
      );
      await fsp.writeFile(nodePath.join(nativeDir, "references/note.md"), "legacy note\n", "utf8");
      const nativeCreated = await runLiveGit(
        createNewSkillCommand({ dir: nativeDir, visibility: "manual", adopt: false }),
      );

      // 4. Register owned repo workA in config.json local_upstreams with source: "my-skills"
      const rawCfg = JSON.parse(await fsp.readFile(configPath, "utf8"));
      rawCfg.local_upstreams = [{ dir: workA, source: "my-skills" }];
      await fsp.writeFile(configPath, JSON.stringify(rawCfg, null, 2), "utf8");

      // Verify doctor passes on source-bound local_upstreams (does NOT demand root SKILL.md)
      const doc = await runLiveGit(doctorCommand({}));
      expect(doc.checks.find((c) => c.name === "local_upstreams")?.status).toBe("pass");

      // Verify upstream check skips source-bound local_upstreams in local dir scanner without error
      const upCheck0 = await runLiveGit(
        upstreamCheckOrApplyCommand({ apply: false, includeManual: true }),
      );
      expect(upCheck0.failed).toBe(0);

      // 5. Ownership boundary guards: reject --rm-from-repo on external open-source repo & mismatched --from-repo
      const emptyErr = await runLiveGit(Effect.result(removeSkillsBatchCommand({ names: [] })));
      expect(emptyErr._tag).toBe("Failure");

      const pushNoRmErr = await runLiveGit(
        Effect.result(removeSkillsBatchCommand({ names: ["firecrawl-router"], push: true })),
      );
      expect(pushNoRmErr._tag).toBe("Failure");

      const extBlocked = await runLiveGit(
        Effect.result(removeSkillsBatchCommand({ names: ["ext-arena"], rmFromRepo: true })),
      );
      expect(extBlocked._tag).toBe("Failure");
      if (extBlocked._tag === "Failure") {
        expect(String(extBlocked.failure.message)).toContain("external third-party repository");
      }

      const mismatchBlocked = await runLiveGit(
        Effect.result(
          removeSkillsBatchCommand({
            names: ["ext-arena"],
            fromRepoDir: workA,
          }),
        ),
      );
      expect(mismatchBlocked._tag).toBe("Failure");
      if (mismatchBlocked._tag === "Failure") {
        expect(String(mismatchBlocked.failure.message)).toContain("does not match Source");
      }

      const nativeRmRepoBlocked = await runLiveGit(
        Effect.result(
          removeSkillsBatchCommand({ names: ["subagent-mode-router"], rmFromRepo: true }),
        ),
      );
      expect(nativeRmRepoBlocked._tag).toBe("Failure");

      // Plain rm on external skill soft-retires & keeps tombstone in Notion (no ownedRepoHints)
      const extSoft = await runLiveGit(removeSkillsBatchCommand({ names: ["ext-arena"] }));
      expect(extSoft.items[0]?.action).toBe("retired");
      expect(extSoft.ownedRepoHints).toEqual([]);
      expect(fakeNotion.skills.get(extSoft.items[0]!.skillId)?.enabled).toBe(false);

      // 6. Plain rm on owned-repo skill soft-retires AND emits friendly ownedRepoHints!
      const ownedSoft = await runLiveGit(removeSkillsBatchCommand({ names: ["firecrawl-router"] }));
      expect(ownedSoft.items[0]?.action).toBe("retired");
      expect(ownedSoft.ownedRepoHints.length).toBe(1);
      expect(ownedSoft.ownedRepoHints[0]?.sourceName).toBe("my-skills");
      expect(ownedSoft.ownedRepoHints[0]?.localRepoDir).toBe(nodePath.resolve(workA));

      // Nested sibling guard: reject if someone nests another SKILL.md inside target dir
      const nestedFile = nodePath.join(workA, "skills/opencli-router/sub-child/SKILL.md");
      await fsp.mkdir(nodePath.dirname(nestedFile), { recursive: true });
      await fsp.writeFile(nestedFile, "---\nname: sub\ndescription: sub\n---\n", "utf8");
      const nestedErr = await runLiveGit(
        Effect.result(removeSkillsBatchCommand({ names: ["opencli-router"], rmFromRepo: true })),
      );
      expect(nestedErr._tag).toBe("Failure");
      await fsp.rm(nodePath.join(workA, "skills/opencli-router/sub-child"), {
        recursive: true,
        force: true,
      });

      // 7. Dry-run bilateral rm previews removal without touching disk or Notion
      const dryBi = await runLiveGit(
        removeSkillsBatchCommand({
          names: ["firecrawl-router", "opencli-router"],
          rmFromRepo: true,
          push: true,
          dryRun: true,
        }),
      );
      expect(dryBi.dryRun).toBe(true);
      expect(dryBi.items.map((i) => i.action)).toEqual(["archived", "archived"]);
      expect(
        await fsp
          .stat(nodePath.join(workA, "skills/firecrawl-router/SKILL.md"))
          .then(() => true)
          .catch(() => false),
      ).toBe(true);

      // 8. Live bilateral rm --rm-from-repo --push (covers 1 already-retired + 1 active skill, plus overlay cleanup!)
      // Add a file overlay on opencli-router to verify child Files archival too
      const editOpen = await runLiveGit(editOrPullSkillCommand({ name: "opencli-router" }));
      await fsp.writeFile(nodePath.join(editOpen.workdir, "extra.txt"), "temp overlay\n", "utf8");
      await runLiveGit(pushWorkdirCommand({ workdir: editOpen.workdir }));

      const oldPin = fakeNotion.sources.get(mySkillsSrc.source.id)!.pinnedCommit;
      const liveBi = await runLiveGit(
        removeSkillsBatchCommand({
          names: ["firecrawl-router", "opencli-router"],
          rmFromRepo: true,
          push: true,
        }),
      );
      expect(liveBi.dryRun).toBe(false);
      expect(liveBi.items.map((i) => i.action)).toEqual(["archived", "archived"]);
      expect(
        liveBi.items.find((i) => i.skillName === "opencli-router")?.archivedSupportingFiles,
      ).toBe(1);
      const newPin = fakeNotion.sources.get(mySkillsSrc.source.id)!.pinnedCommit;
      expect(newPin).not.toBe(oldPin);
      expect(Object.values(liveBi.pushedRepoCommits)[0]).toBe(newPin);

      // Deleted from workA AND archived from Notion (zero tombstones left!)
      for (const it of liveBi.items) {
        expect(fakeNotion.skills.has(it.skillId)).toBe(false);
        expect(
          await fsp
            .stat(nodePath.join(workA, `skills/${it.skillName}`))
            .then(() => true)
            .catch(() => false),
        ).toBe(false);
      }

      // context-router MUST remain untouched in workA, active in Notion, and present in catalog!
      expect(
        await fsp
          .stat(nodePath.join(workA, "skills/context-router/SKILL.md"))
          .then(() => true)
          .catch(() => false),
      ).toBe(true);
      const catAfter = await runLiveGit(
        Effect.gen(function* () {
          const store = yield* StorePort;
          return yield* store.readCatalog();
        }),
      );
      expect(catAfter.entries.some((e) => e.name === "context-router" && e.enabled)).toBe(true);
      expect(catAfter.entries.some((e) => e.name === "firecrawl-router")).toBe(false);
      expect(catAfter.entries.some((e) => e.name === "opencli-router")).toBe(false);

      // Zero re-import on source sync --dry-run and upstream check!
      const srcDry = await runLiveGit(
        syncSourceSkillsCommand({ sourceQuery: "my-skills", dryRun: true }),
      );
      expect(srcDry.registeredSkills).toEqual([]);
      expect(srcDry.retiredSkills).toEqual([]);
      const upCheckAfter = await runLiveGit(
        upstreamCheckOrApplyCommand({ apply: false, includeManual: true }),
      );
      expect(upCheckAfter.sources.find((s) => s.sourceName === "my-skills")?.status).toBe(
        "up_to_date",
      );

      // 9. Standalone rm --archive on pure Notion-native skill archives skill + child Files rows
      expect([...fakeNotion.files.values()].some((f) => f.skillId === nativeCreated.skillId)).toBe(
        true,
      );
      const nativeArch = await runLiveGit(
        removeSkillsBatchCommand({ names: ["subagent-mode-router"], archive: true }),
      );
      expect(nativeArch.items[0]?.action).toBe("archived");
      expect(nativeArch.items[0]?.archivedSupportingFiles).toBe(1);
      expect(fakeNotion.skills.has(nativeCreated.skillId)).toBe(false);
      expect([...fakeNotion.files.values()].some((f) => f.skillId === nativeCreated.skillId)).toBe(
        false,
      );
    });
  });

  test("36g. R3 adversarial audit regressions: zero-Trash TCC safety, push-failure transactional rollback, branch/archive anti-resurrection guards, bidirectional URL normalization & desktop local_upstreams coexistence", async () => {
    // 1. Bidirectional URL normalization across SSH SCP, ssh://, https://, trailing .git/ & self-hosted .ts.net
    const ghScp = normalizeRepoIdentity("git@github.com:yoyooyooo/my-skills.git");
    const ghHttps = normalizeRepoIdentity("https://github.com/yoyooyooo/my-skills");
    const ghHttpsGitSlash = normalizeRepoIdentity("https://github.com/Yoyooyooo/My-Skills.git/");
    const ghSshUrl = normalizeRepoIdentity("ssh://git@github.com/yoyooyooo/my-skills.git");
    expect(ghScp).toBe("github.com/yoyooyooo/my-skills");
    expect(ghHttps).toBe(ghScp);
    expect(ghHttpsGitSlash).toBe(ghScp);
    expect(ghSshUrl).toBe(ghScp);

    const tsScp = normalizeRepoIdentity("git@git-internal.tailnet-demo.ts.net:acme/team-docs.git");
    const tsHttps = normalizeRepoIdentity(
      "https://git-internal.tailnet-demo.ts.net/acme/team-docs",
    );
    const tsHttpPort = normalizeRepoIdentity(
      "http://git-internal.tailnet-demo.ts.net:3000/acme/team-docs.git/",
    );
    expect(tsScp).toBe("git-internal.tailnet-demo.ts.net/acme/team-docs");
    expect(tsHttps).toBe(tsScp);
    expect(tsHttpPort).toBe(tsScp);

    await withCoreSandbox(
      async ({ tmpRoot, homeDir, configPath, exportDir, trashBucketDir, fakeNotion }) => {
        const { runLiveGit, workA, bareA, workB, bareB } = await setupLiveGitEnv({
          tmpRoot,
          homeDir,
          configPath,
          exportDir,
          fakeNotion,
        });
        const bareAUrl = nodePath.isAbsolute(bareA) ? `file://${bareA}` : bareA;
        const bareBUrl = nodePath.isAbsolute(bareB) ? `file://${bareB}` : bareB;

        // 2. Seed removeGitTrackedSubdirSafely symlink & escape red-line tests
        const outsideDir = nodePath.join(tmpRoot, "outside-secret");
        await fsp.mkdir(outsideDir, { recursive: true });
        await fsp.writeFile(nodePath.join(outsideDir, "secret.txt"), "keep\n", "utf8");
        const symInRepo = nodePath.join(workA, "skills/sym-escape");
        await fsp.mkdir(nodePath.join(workA, "skills"), { recursive: true });
        await fsp.symlink(outsideDir, symInRepo);
        await expect(removeGitTrackedSubdirSafely(workA, "skills/sym-escape")).rejects.toThrow(
          /symlink/i,
        );
        await expect(removeGitTrackedSubdirSafely(workA, ".")).rejects.toThrow(/root-level/i);
        await expect(removeGitTrackedSubdirSafely(workA, "../outside-secret")).rejects.toThrow();
        await expect(removeGitTrackedSubdirSafely(workA, ".git/refs")).rejects.toThrow();
        await fsp.unlink(symInRepo);
        expect(await fsp.readFile(nodePath.join(outsideDir, "secret.txt"), "utf8")).toBe("keep\n");

        // 3. Seed owned repo workA (context-router + lark-router) & third-party repo workB (pstack-keep)
        for (const slug of ["context-router", "lark-router"]) {
          await fsp.mkdir(nodePath.join(workA, `skills/${slug}`), { recursive: true });
          await fsp.writeFile(
            nodePath.join(workA, `skills/${slug}/SKILL.md`),
            `---\nname: "${slug}"\ndescription: "Owned ${slug}"\n---\n# ${slug}\n`,
            "utf8",
          );
        }
        await runTestGitAsync(workA, ["add", "-A"]);
        await runTestGitAsync(workA, ["commit", "-q", "-m", "seed owned skills"]);
        await runTestGitAsync(workA, ["push", "-q", "origin", "HEAD"]);
        const mySkillsSrc = await runLiveGit(
          addSourceCommand({
            repoUrl: bareAUrl,
            name: "my-skills",
            ref: "main",
            rootPrefix: "skills",
            policy: "track",
            visibility: "discoverable",
          }),
        );

        await fsp.mkdir(nodePath.join(workB, "skills/pstack-keep"), { recursive: true });
        await fsp.writeFile(
          nodePath.join(workB, "skills/pstack-keep/SKILL.md"),
          '---\nname: "pstack-keep"\ndescription: "Third party skill"\n---\n# Pstack Keep\n',
          "utf8",
        );
        await runTestGitAsync(workB, ["add", "-A"]);
        await runTestGitAsync(workB, ["commit", "-q", "-m", "seed pstack-keep"]);
        await runTestGitAsync(workB, ["push", "-q", "origin", "HEAD"]);
        await runLiveGit(
          addSourceCommand({
            repoUrl: bareBUrl,
            name: "Pstack",
            ref: "main",
            rootPrefix: "skills",
            policy: "track",
            visibility: "discoverable",
          }),
        );

        // 4. Desktop single-skill local_upstreams coexistence alongside source-bound Git local_upstreams
        const desktopSkillDir = nodePath.join(tmpRoot, "desktop-single-skill");
        await fsp.mkdir(desktopSkillDir, { recursive: true });
        await fsp.writeFile(
          nodePath.join(desktopSkillDir, "SKILL.md"),
          '---\nname: "desktop-app-helper"\ndescription: "v1 desktop skill"\n---\n# V1\n',
          "utf8",
        );
        const desktopCreated = await runLiveGit(
          createNewSkillCommand({ dir: desktopSkillDir, visibility: "discoverable", adopt: false }),
        );
        const cfg = JSON.parse(await fsp.readFile(configPath, "utf8"));
        cfg.local_upstreams = [
          { dir: workA, source: "my-skills" },
          { dir: desktopSkillDir, to: "desktop-app-helper" },
        ];
        await fsp.writeFile(configPath, JSON.stringify(cfg, null, 2), "utf8");

        // Update desktop single-skill directory and run upstream apply -> desktop skill updates cleanly while my-skills stays Git-Source managed!
        await fsp.writeFile(
          nodePath.join(desktopSkillDir, "SKILL.md"),
          '---\nname: "desktop-app-helper"\ndescription: "v2 desktop skill updated"\n---\n# V2 Updated\n',
          "utf8",
        );
        const upCoexist = await runLiveGit(
          upstreamCheckOrApplyCommand({ apply: true, includeManual: true }),
        );
        expect(upCoexist.failed).toBe(0);
        expect(fakeNotion.skills.get(desktopCreated.skillId)?.description).toBe(
          "v2 desktop skill updated",
        );

        // Missing-origin local_upstreams entry MUST be rejected even when source: "my-skills" is set
        const noOriginRepo = nodePath.join(tmpRoot, "no-origin-git");
        await fsp.mkdir(noOriginRepo, { recursive: true });
        await runTestGitAsync(noOriginRepo, ["init", "-q"]);
        cfg.local_upstreams = [{ dir: noOriginRepo, source: "my-skills" }];
        await fsp.writeFile(configPath, JSON.stringify(cfg, null, 2), "utf8");
        const noOriginBlocked = await runLiveGit(
          Effect.result(removeSkillsBatchCommand({ names: ["lark-router"], rmFromRepo: true })),
        );
        expect(noOriginBlocked._tag).toBe("Failure");

        // Restore valid local_upstreams
        cfg.local_upstreams = [
          { dir: workA, source: "my-skills" },
          { dir: desktopSkillDir, to: "desktop-app-helper" },
        ];
        await fsp.writeFile(configPath, JSON.stringify(cfg, null, 2), "utf8");

        // 5. Anti-resurrection --archive guards:
        // 5a. --rm-from-repo + --archive WITHOUT --push -> blocked
        const rmArchiveNoPush = await runLiveGit(
          Effect.result(
            removeSkillsBatchCommand({
              names: ["lark-router"],
              rmFromRepo: true,
              archive: true,
              push: false,
            }),
          ),
        );
        expect(rmArchiveNoPush._tag).toBe("Failure");

        // 5b. Standalone `rm pstack-keep --archive` while pstack-keep still exists at Pstack HEAD -> blocked!
        await runLiveGit(removeSkillsBatchCommand({ names: ["pstack-keep"] })); // soft retire tombstone
        const tombstoneEraseBlocked = await runLiveGit(
          Effect.result(removeSkillsBatchCommand({ names: ["pstack-keep"], archive: true })),
        );
        expect(tombstoneEraseBlocked._tag).toBe("Failure");
        if (tombstoneEraseBlocked._tag === "Failure") {
          expect(String(tombstoneEraseBlocked.failure.message)).toContain(
            "anti-reimport tombstone",
          );
        }

        // 5c. Once upstream Pstack genuinely deletes pstack-keep at HEAD, `rm pstack-keep --archive` succeeds!
        await runTestGitAsync(workB, ["rm", "-rf", "-q", "skills/pstack-keep"]);
        await runTestGitAsync(workB, ["commit", "-q", "-m", "upstream deletes pstack-keep"]);
        await runTestGitAsync(workB, ["push", "-q", "origin", "HEAD"]);
        const obsoleteTombstoneArchived = await runLiveGit(
          removeSkillsBatchCommand({ names: ["pstack-keep"], archive: true }),
        );
        expect(obsoleteTombstoneArchived.items[0]?.action).toBe("archived");

        // 6. Dirty worktree guard on `rm --rm-from-repo` EVEN WITHOUT `--push`!
        const dirtyDraft = nodePath.join(workA, "skills/lark-router/LOCAL_WIP.md");
        await fsp.writeFile(dirtyDraft, "unsaved draft\n", "utf8");
        const dirtyNoPushBlocked = await runLiveGit(
          Effect.result(
            removeSkillsBatchCommand({ names: ["lark-router"], rmFromRepo: true, push: false }),
          ),
        );
        expect(dirtyNoPushBlocked._tag).toBe("Failure");
        expect(await fsp.readFile(dirtyDraft, "utf8")).toBe("unsaved draft\n");
        await fsp.rm(dirtyDraft, { force: true });

        // 7. Tracked branch mismatch guard: local repo on feature branch != Source.ref ('main') -> blocked!
        await runTestGitAsync(workA, ["checkout", "-q", "-b", "wip/wrong-branch"]);
        const wrongBranchBlocked = await runLiveGit(
          Effect.result(
            removeSkillsBatchCommand({ names: ["lark-router"], rmFromRepo: true, push: true }),
          ),
        );
        expect(wrongBranchBlocked._tag).toBe("Failure");
        if (wrongBranchBlocked._tag === "Failure") {
          expect(String(wrongBranchBlocked.failure.message)).toContain("does not match Source");
        }
        await runTestGitAsync(workA, ["checkout", "-q", "main"]);
        await runTestGitAsync(workA, ["branch", "-D", "wip/wrong-branch"]);

        // 8. Transactional rollback on `git push` failure (offline / broken remote):
        // Neither Notion Pinned Commit nor Notion Skill page may change, AND local workA HEAD + files MUST roll back cleanly!
        const savedOrigin = (await runTestGitAsync(workA, ["remote", "get-url", "origin"])).trim();
        const preHeadSha = (await runTestGitAsync(workA, ["rev-parse", "HEAD"])).trim();
        const preNotionPin = fakeNotion.sources.get(mySkillsSrc.source.id)!.pinnedCommit;
        const larkSkillEntry = [...fakeNotion.skills.values()].find(
          (s) => s.name === "lark-router",
        )!;
        await runTestGitAsync(workA, [
          "remote",
          "set-url",
          "origin",
          nodePath.join(tmpRoot, "offline-nonexistent-remote.git"),
        ]);

        const pushFail = await runLiveGit(
          Effect.result(
            removeSkillsBatchCommand({ names: ["lark-router"], rmFromRepo: true, push: true }),
          ),
        );
        expect(pushFail._tag).toBe("Failure");

        // Verify 100% Notion & Git rollback atomicity!
        expect(fakeNotion.sources.get(mySkillsSrc.source.id)!.pinnedCommit).toBe(preNotionPin);
        expect(fakeNotion.skills.get(larkSkillEntry.id)?.enabled).toBe(true);
        expect((await runTestGitAsync(workA, ["rev-parse", "HEAD"])).trim()).toBe(preHeadSha);
        expect((await runTestGitAsync(workA, ["status", "--porcelain"])).trim()).toBe("");
        expect(
          await fsp
            .stat(nodePath.join(workA, "skills/lark-router/SKILL.md"))
            .then(() => true)
            .catch(() => false),
        ).toBe(true);

        // Restore remote and run bilateral rm --rm-from-repo --push -> succeeds with ZERO Trash bucket entries!
        await runTestGitAsync(workA, ["remote", "set-url", "origin", savedOrigin]);
        await fsp.rm(trashBucketDir, { recursive: true, force: true }).catch(() => undefined);

        const okBi = await runLiveGit(
          removeSkillsBatchCommand({ names: ["lark-router"], rmFromRepo: true, push: true }),
        );
        expect(okBi.items[0]?.action).toBe("archived");
        expect(fakeNotion.skills.has(larkSkillEntry.id)).toBe(false);
        const postTrashEntries = await fsp.readdir(trashBucketDir).catch(() => [] as string[]);
        expect(postTrashEntries).toEqual([]);
        // Full recovery remains intact in Git history!
        const gitRecovered = await runTestGitAsync(workA, [
          "show",
          "HEAD~1:skills/lark-router/SKILL.md",
        ]);
        expect(gitRecovered).toContain('name: "lark-router"');
      },
    );
  });
});
