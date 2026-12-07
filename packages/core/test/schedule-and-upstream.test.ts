import { afterAll, describe, expect, test } from "bun:test";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as nodePath from "node:path";
import { Effect, Layer } from "effect";
import {
  AuthError,
  ConfigError,
  NotionApiError,
  PreviewDriftError,
  StoreLiveLayer,
  TEST_LIBRARY_ID,
  type UpstreamBatchReport,
  UpstreamError,
  UpstreamLiveLayer,
  UpstreamPort,
  addSourceCommand,
  appendBoundedJobLog,
  classifyErrorExitCode,
  editOrPullSkillCommand,
  exportScheduleTemplateCommand,
  findSkillsCommand,
  initLibraryCommand,
  inspectCredentialsStatus,
  installScheduleCommand,
  loadSkillCommand,
  parseCredentialsEnvText,
  parseDailyClock,
  parseDurationSeconds,
  pickCanonicalLsRemoteSha,
  pushWorkdirCommand,
  readStoredCredentials,
  removeInternalCachePath,
  removeSkillCommand,
  repoGitCacheKey,
  runScheduledJobCommand,
  setSkillMetaCommand,
  setSourceMetaCommand,
  statusScheduleCommand,
  syncCommand,
  syncSourceSkillsCommand,
  uninstallScheduleCommand,
  upstreamCheckOrApplyCommand,
  writeStoredCredentials,
} from "../src/core.public.ts";
import { FakeNotionBackend, FakeUpstreamBackend, makeCoreFakeLayer } from "./fakes.ts";
import {
  cleanupMasterGitPairTemplate,
  cloneGitPairFixture,
  retainMasterGitPairTemplate,
  runTestGitAsync,
} from "./git-cow-fixture.ts";
import { cleanupSandboxTrashBucket } from "./preload.ts";

describe("ntn-skills v2 unattended upstream & native schedule contracts", () => {
  retainMasterGitPairTemplate();
  afterAll(async () => {
    await cleanupMasterGitPairTemplate();
  });

  async function withSchedSandbox<T>(
    fn: (ctx: {
      readonly tmpRoot: string;
      readonly homeDir: string;
      readonly configPath: string;
      readonly fakeNotion: FakeNotionBackend;
      readonly fakeUpstream: FakeUpstreamBackend;
      readonly runWithFake: <A, E>(eff: Effect.Effect<A, E, any>) => Promise<A>;
    }) => Promise<T>,
  ): Promise<T> {
    const tmpRoot = await fsp.mkdtemp(nodePath.join(os.tmpdir(), "ntn-sched-test-"));
    const homeDir = nodePath.join(tmpRoot, "home");
    const configPath = nodePath.join(tmpRoot, "config", "config.json");
    const fakeNotion = new FakeNotionBackend();
    const fakeUpstream = new FakeUpstreamBackend();
    fakeNotion.seedLibrary(TEST_LIBRARY_ID);
    const layer = makeCoreFakeLayer({ homeDir, configPath, fakeNotion, fakeUpstream });
    const runWithFake = <A, E>(eff: Effect.Effect<A, E, any>): Promise<A> =>
      Effect.runPromise(eff.pipe(Effect.provide(layer)));
    try {
      return await fn({ tmpRoot, homeDir, configPath, fakeNotion, fakeUpstream, runWithFake });
    } finally {
      await removeInternalCachePath(tmpRoot).catch(() => undefined);
      await cleanupSandboxTrashBucket(tmpRoot);
    }
  }

  test("1. credentials.env enforces 0600 permissions, whitelist parsing, and zero secret leakage", async () => {
    await withSchedSandbox(async ({ configPath }) => {
      const parsed = parseCredentialsEnvText(
        [
          "# comment",
          'export NOTION_API_TOKEN="ntn_secret_abc"',
          "GH_TOKEN='ghp_secret_xyz'",
          "UNTRUSTED_VAR=should_be_ignored",
        ].join("\n"),
      );
      expect(parsed.notionToken).toBe("ntn_secret_abc");
      expect(parsed.githubToken).toBe("ghp_secret_xyz");

      const writtenPath = await writeStoredCredentials({
        notionToken: "ntn_live_test_123",
        githubToken: "ghs_live_test_456",
        configPath,
      });
      const st1 = await fsp.stat(writtenPath);
      expect(st1.mode & 0o777).toBe(0o600);

      // Loosen permissions artificially -> readStoredCredentials must auto-tighten back to 0600
      await fsp.chmod(writtenPath, 0o644);
      const readBack = await readStoredCredentials(configPath);
      expect(readBack.notionToken).toBe("ntn_live_test_123");
      expect(readBack.githubToken).toBe("ghs_live_test_456");
      const st2 = await fsp.stat(writtenPath);
      expect(st2.mode & 0o777).toBe(0o600);

      const inspected = await inspectCredentialsStatus(configPath);
      expect(inspected.exists).toBe(true);
      expect(inspected.modeOctal).toBe("0600");
      expect(inspected.hasNotionToken).toBe(true);
      expect(inspected.hasGithubToken).toBe(true);
      expect(JSON.stringify(inspected)).not.toContain("ntn_live_test_123");
    });
  });

  test("2. upstream apply performs zero subtree fetches and zero Notion writes when up-to-date", async () => {
    await withSchedSandbox(async ({ fakeNotion, fakeUpstream, runWithFake }) => {
      await runWithFake(
        initLibraryCommand({ rootPageId: TEST_LIBRARY_ID, addDefaultExports: false }),
      );
      const sha1 = "1111111111111111111111111111111111111111";
      const repoA = "https://github.com/acme/repo-a";
      const repoB = "https://github.com/acme/repo-b";

      fakeUpstream.setRepo(repoA, "main", sha1, [
        {
          path: "skills/alpha/SKILL.md",
          bytes: new TextEncoder().encode(
            '---\nname: "alpha"\ndescription: "Alpha"\n---\n\n# Alpha v1\n',
          ),
          executable: false,
        },
      ]);
      fakeUpstream.setRepo(repoB, "main", sha1, [
        {
          path: "skills/beta/SKILL.md",
          bytes: new TextEncoder().encode(
            '---\nname: "beta"\ndescription: "Beta"\n---\n\n# Beta v1\n',
          ),
          executable: false,
        },
      ]);

      await runWithFake(addSourceCommand({ repoUrl: repoA, name: "repo-a" }));
      await runWithFake(addSourceCommand({ repoUrl: repoB, name: "repo-b" }));

      const fetchesBefore = fakeUpstream.fetchCount;
      const notionReqsBefore = fakeNotion.requestCount;

      const noopApply = await runWithFake(upstreamCheckOrApplyCommand({ apply: true }));
      expect(noopApply.checked).toBe(2);
      expect(noopApply.upToDate).toBe(2);
      expect(noopApply.applied).toBe(0);
      expect(noopApply.recommendedExitCode).toBe(0);
      // Zero subtree downloads & only the 3 read-only queryDelta requests (zero Notion mutations!)
      expect(fakeUpstream.fetchCount - fetchesBefore).toBe(0);
      expect(fakeNotion.requestCount - notionReqsBefore).toBe(3);
    });
  });

  test("3. per-source fault isolation, --max-sources throttling, --strict-drift (exit 3), and permanent vs transient exit codes (75 / 2)", async () => {
    await withSchedSandbox(async ({ tmpRoot, fakeNotion, fakeUpstream, runWithFake }) => {
      await runWithFake(
        initLibraryCommand({ rootPageId: TEST_LIBRARY_ID, addDefaultExports: false }),
      );
      const sha1 = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
      const sha2 = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
      const sha3 = "cccccccccccccccccccccccccccccccccccccccc";

      const repo1 = "https://github.com/acme/s1-broken";
      const repo2 = "https://github.com/acme/s2-ready";
      const repo3 = "https://github.com/acme/s3-throttled";

      for (const [url, nm] of [
        [repo1, "sk-one"],
        [repo2, "sk-two"],
        [repo3, "sk-three"],
      ] as const) {
        fakeUpstream.setRepo(url, "main", sha1, [
          {
            path: `skills/${nm}/SKILL.md`,
            bytes: new TextEncoder().encode(`---\nname: "${nm}"\ndescription: "D"\n---\n\n# v1\n`),
            executable: false,
          },
        ]);
        await runWithFake(addSourceCommand({ repoUrl: url, name: url.split("/").pop()! }));
      }

      // Break repo1 transiently (remove head ref so resolveHeadCommit fails transiently), advance repo2 & repo3 to sha2
      fakeUpstream.commits.delete(`${repo1}@main`);
      fakeUpstream.setRepo(repo2, "main", sha2, [
        {
          path: "skills/sk-two/SKILL.md",
          bytes: new TextEncoder().encode('---\nname: "sk-two"\ndescription: "D"\n---\n\n# v2\n'),
          executable: false,
        },
      ]);
      fakeUpstream.setRepo(repo3, "main", sha2, [
        {
          path: "skills/sk-three/SKILL.md",
          bytes: new TextEncoder().encode('---\nname: "sk-three"\ndescription: "D"\n---\n\n# v2\n'),
          executable: false,
        },
      ]);

      const rep1 = await runWithFake(upstreamCheckOrApplyCommand({ apply: true, maxSources: 1 }));
      expect(rep1.failed).toBe(1);
      expect(rep1.retryableFailures).toBe(1);
      expect(rep1.applied).toBe(1);
      expect(rep1.skippedLimit).toBe(1);
      expect(rep1.recommendedExitCode).toBe(75); // EX_TEMPFAIL because s1 failed transiently while s2 still succeeded!

      // Restore s1 to sha1, let s3 apply cleanly, and induce preview drift on sk-three + advance s3 to sha3 with strictDrift=true
      fakeUpstream.commits.set(`${repo1}@main`, sha1);
      const rep2 = await runWithFake(upstreamCheckOrApplyCommand({ apply: true }));
      expect(rep2.applied).toBe(1);
      expect(rep2.recommendedExitCode).toBe(0);

      const skThree = [...fakeNotion.skills.values()].find((s) => s.name === "sk-three")!;
      const prevBody = fakeNotion.skillBodies.get(skThree.id)!;
      fakeNotion.clockMs += 120_000;
      fakeNotion.skillBodies.set(skThree.id, {
        ...prevBody,
        rawMarkdown: "# Unchecked Web Edit",
        lastEditedTime: fakeNotion.minuteTruncatedIso(),
      });
      fakeNotion.skills.set(skThree.id, {
        ...skThree,
        lastEditedTime: fakeNotion.minuteTruncatedIso(),
      });
      await runWithFake(syncCommand({ dedupeWindowMs: 0 }));

      fakeUpstream.setRepo(repo3, "main", sha3, [
        {
          path: "skills/sk-three/SKILL.md",
          bytes: new TextEncoder().encode('---\nname: "sk-three"\ndescription: "D"\n---\n\n# v3\n'),
          executable: false,
        },
      ]);

      const reportPath = nodePath.join(tmpRoot, "reports", "upstream.json");
      const repDrift = await runWithFake(
        upstreamCheckOrApplyCommand({
          apply: true,
          strictDrift: true,
          reportFile: reportPath,
        }),
      );
      expect(repDrift.driftWarningsCount).toBe(1);
      expect(repDrift.recommendedExitCode).toBe(3);

      const savedReport = JSON.parse(await fsp.readFile(reportPath, "utf8")) as UpstreamBatchReport;
      expect(savedReport.recommendedExitCode).toBe(3);
      expect(savedReport.applied).toBe(1);

      // Verify authoritative semantic exit code classifier across all error classes
      expect(classifyErrorExitCode(new AuthError({ provider: "notion", message: "401" }))).toBe(2);
      expect(classifyErrorExitCode(new ConfigError({ message: "bad flag" }))).toBe(2);
      expect(
        classifyErrorExitCode(
          new PreviewDriftError({ skillId: "x", skillName: "s", message: "drift" }),
        ),
      ).toBe(3);
      expect(
        classifyErrorExitCode(new NotionApiError({ message: "503", status: 503, retryable: true })),
      ).toBe(75);
      expect(
        classifyErrorExitCode(
          new NotionApiError({ message: "400", status: 400, retryable: false }),
        ),
      ).toBe(2);
      expect(
        classifyErrorExitCode(
          new UpstreamError({ url: repo2, message: "Subpath 'x' not found in repo" }),
        ),
      ).toBe(2);
      expect(
        classifyErrorExitCode(new UpstreamError({ url: repo2, message: "git fetch timed out" })),
      ).toBe(75);
    });
  });

  test("4. schedule install/status/uninstall (darwin + linux), 2MiBx2 log rotation, and dagu/github-actions/crontab exports", async () => {
    await withSchedSandbox(async ({ tmpRoot, homeDir, configPath, runWithFake }) => {
      expect(await Effect.runPromise(parseDurationSeconds("12m"))).toBe(720);
      expect(await Effect.runPromise(parseDurationSeconds("2h"))).toBe(7200);
      await expect(Effect.runPromise(parseDurationSeconds("10s"))).rejects.toThrow();
      expect(await Effect.runPromise(parseDailyClock("4:05"))).toEqual({
        hour: 4,
        minute: 5,
        normalized: "04:05",
      });

      // Bounded log rotation keeps only active + .1
      const rotLog = nodePath.join(tmpRoot, "logs", "rot.log");
      await appendBoundedJobLog(rotLog, "A".repeat(200), 100);
      await appendBoundedJobLog(rotLog, "B".repeat(50), 100);
      await appendBoundedJobLog(rotLog, "C".repeat(120), 100);
      await appendBoundedJobLog(rotLog, "D".repeat(20), 100);
      const logDirEntries = (await fsp.readdir(nodePath.dirname(rotLog))).sort();
      expect(logDirEntries).toEqual(["rot.log", "rot.log.1"]);

      await runWithFake(
        initLibraryCommand({ rootPageId: TEST_LIBRARY_ID, addDefaultExports: false }),
      );

      // Run scheduled jobs directly (`sync`, `sync-full`, `upstream`)
      const rSync = await runWithFake(runScheduledJobCommand({ job: "sync" }));
      expect(rSync.ok).toBe(true);
      expect(rSync.exitCode).toBe(0);

      const rFull = await runWithFake(runScheduledJobCommand({ job: "sync-full" }));
      expect(rFull.ok).toBe(true);

      const rUp = await runWithFake(runScheduledJobCommand({ job: "upstream" }));
      expect(rUp.ok).toBe(true);
      expect(
        await fsp
          .stat(nodePath.join(homeDir, "logs", "upstream-last-report.json"))
          .then(() => true)
          .catch(() => false),
      ).toBe(true);

      // Darwin install retires legacy com.yoyo.ntn-skills-sync.plist and installs io.ntn-skills.*
      const agentsDir = nodePath.join(tmpRoot, "LaunchAgents");
      const binLink = nodePath.join(tmpRoot, "bin", "ntn-skills");
      await fsp.mkdir(agentsDir, { recursive: true });
      const legacyPlist = nodePath.join(agentsDir, "com.yoyo.ntn-skills-sync.plist");
      await fsp.writeFile(legacyPlist, "<plist/>", "utf8");

      const instDarwin = await runWithFake(
        installScheduleCommand({
          syncEvery: "15m",
          fullAt: "03:30",
          upstreamEvery: "2h",
          platformOverride: "darwin",
          launchAgentsDir: agentsDir,
          binLinkPath: binLink,
          skipOsActivation: true,
          skipPreflight: true,
        }),
      );
      expect(instDarwin.installedUnits.length).toBe(3);
      expect(instDarwin.retiredUnits).toContain(legacyPlist);
      expect(
        await fsp
          .stat(legacyPlist)
          .then(() => true)
          .catch(() => false),
      ).toBe(false);

      const statusDarwin = await runWithFake(
        statusScheduleCommand({
          platformOverride: "darwin",
          launchAgentsDir: agentsDir,
          binLinkPath: binLink,
          skipOsQuery: true,
        }),
      );
      expect(statusDarwin.wrapperExists).toBe(true);
      expect(statusDarwin.units.every((u) => u.installed)).toBe(true);

      const uninstDarwin = await runWithFake(
        uninstallScheduleCommand({
          platformOverride: "darwin",
          launchAgentsDir: agentsDir,
          skipOsActivation: true,
        }),
      );
      expect(uninstDarwin.removedUnits.length).toBe(3);

      // Linux systemd --user unit generation
      const systemdDir = nodePath.join(tmpRoot, "systemd-user");
      const instLinux = await runWithFake(
        installScheduleCommand({
          syncEvery: "10m",
          fullAt: "05:00",
          platformOverride: "linux",
          systemdUserDir: systemdDir,
          binLinkPath: binLink,
          skipOsActivation: true,
          skipPreflight: true,
        }),
      );
      expect(instLinux.installedUnits.length).toBe(2);
      expect(
        await fsp.readFile(nodePath.join(systemdDir, "ntn-skills-sync.timer"), "utf8"),
      ).toContain("OnUnitActiveSec=600s");

      // Export templates (`dagu`, `github-actions`, `crontab`)
      const daguTpl = await runWithFake(
        exportScheduleTemplateCommand({ target: "dagu", every: "2h" }),
      );
      expect(daguTpl.content).toContain("type: graph");
      expect(daguTpl.content).toContain("--max-sources");
      expect(daguTpl.content).toContain("</dev/null");

      const ghaTpl = await runWithFake(
        exportScheduleTemplateCommand({ target: "github-actions", every: "1h" }),
      );
      expect(ghaTpl.content).toContain("secrets.NOTION_TOKEN");
      expect(ghaTpl.content).toContain("upstream apply");

      const cronTpl = await runWithFake(
        exportScheduleTemplateCommand({ target: "crontab", every: "3h" }),
      );
      expect(cronTpl.content).toContain("schedule run sync");
      expect(cronTpl.content).toContain("</dev/null");
    });
  });

  test("5. subtree digest pruning (0 writes + stable effectiveRev), auto-discover/retire/detach deleted skills, overlay stale drift & redundant auto-retire", async () => {
    await withSchedSandbox(async ({ tmpRoot, fakeNotion, fakeUpstream, runWithFake }) => {
      await runWithFake(
        initLibraryCommand({ rootPageId: TEST_LIBRARY_ID, addDefaultExports: false }),
      );
      const enc = (s: string) => new TextEncoder().encode(s);
      const repo = "https://github.com/acme/monorepo-skills";
      const c1 = "1111111111111111111111111111111111111111";
      const c2 = "2222222222222222222222222222222222222222";
      const c3 = "3333333333333333333333333333333333333333";

      fakeUpstream.setRepo(repo, "main", c1, [
        {
          path: "skills/unchanged-sk/SKILL.md",
          bytes: enc('---\nname: "unchanged-sk"\ndescription: "Steady"\n---\n# Unchanged v1\n'),
          executable: false,
        },
        {
          path: "skills/evolving-sk/SKILL.md",
          bytes: enc('---\nname: "evolving-sk"\ndescription: "Evolves"\n---\n# Evolving v1\n'),
          executable: false,
        },
        {
          path: "skills/evolving-sk/scripts/run.sh",
          bytes: enc("#!/usr/bin/env bash\necho upstream-v1\n"),
          executable: true,
        },
        {
          path: "skills/to-retire-sk/SKILL.md",
          bytes: enc('---\nname: "to-retire-sk"\ndescription: "Temp"\n---\n# Temp\n'),
          executable: false,
        },
        {
          path: "skills/custom-del-sk/SKILL.md",
          bytes: enc('---\nname: "custom-del-sk"\ndescription: "Custom"\n---\n# Upstream base\n'),
          executable: false,
        },
        {
          path: "skills/custom-del-sk/references/ref.md",
          bytes: enc("# Reference kept\n"),
          executable: false,
        },
      ]);

      await runWithFake(addSourceCommand({ repoUrl: repo, name: "monorepo" }));
      await runWithFake(setSkillMetaCommand({ name: "unchanged-sk", defaultContext: true }));

      // Record unchanged-sk initial effectiveRev & materializedPath
      const unchangedBefore = await runWithFake(loadSkillCommand({ name: "unchanged-sk" }));

      // Add local override on evolving-sk/scripts/run.sh
      const localOverrideScript = "#!/usr/bin/env bash\necho local-hotfix\n";
      const wEvolve = await runWithFake(editOrPullSkillCommand({ name: "evolving-sk" }));
      await fsp.writeFile(nodePath.join(wEvolve.workdir, "scripts/run.sh"), localOverrideScript);
      await runWithFake(pushWorkdirCommand({ workdir: wEvolve.workdir }));

      // Customize custom-del-sk SKILL.md (sets customMain = true)
      const wCustom = await runWithFake(editOrPullSkillCommand({ name: "custom-del-sk" }));
      await fsp.writeFile(
        nodePath.join(wCustom.workdir, "SKILL.md"),
        '---\nname: "custom-del-sk"\ndescription: "Custom"\n---\n# My Custom Main\n',
      );
      await runWithFake(pushWorkdirCommand({ workdir: wCustom.workdir }));

      // Advance repo to c2:
      // - unchanged-sk: identical bytes!
      // - evolving-sk: upstream changes scripts/run.sh to v2 (diverges from override base v1!)
      // - to-retire-sk: deleted upstream (no local customization -> auto-retire!)
      // - custom-del-sk: deleted upstream (has customMain -> auto-detach & warn!)
      // - brand-new-sk: newly added upstream -> auto-discover!
      fakeUpstream.setRepo(repo, "main", c2, [
        {
          path: "skills/unchanged-sk/SKILL.md",
          bytes: enc('---\nname: "unchanged-sk"\ndescription: "Steady"\n---\n# Unchanged v1\n'),
          executable: false,
        },
        {
          path: "skills/evolving-sk/SKILL.md",
          bytes: enc('---\nname: "evolving-sk"\ndescription: "Evolves"\n---\n# Evolving v2\n'),
          executable: false,
        },
        {
          path: "skills/evolving-sk/scripts/run.sh",
          bytes: enc("#!/usr/bin/env bash\necho upstream-v2-diverged\n"),
          executable: true,
        },
        {
          path: "skills/brand-new-sk/SKILL.md",
          bytes: enc('---\nname: "brand-new-sk"\ndescription: "New"\n---\n# Brand New\n'),
          executable: false,
        },
      ]);

      const repC2 = await runWithFake(upstreamCheckOrApplyCommand({ apply: true }));
      expect(repC2.applied).toBe(1);
      const itemC2 = repC2.sources[0]!;
      expect(itemC2.prunedSkills).toEqual(["unchanged-sk"]);
      expect(itemC2.updatedSkills).toEqual(["evolving-sk"]);
      expect(itemC2.addedSkills).toEqual(["brand-new-sk"]);
      expect(itemC2.retiredSkills).toEqual(["to-retire-sk"]);
      expect(itemC2.previewDriftWarnings.some((w) => w.includes("custom-del-sk"))).toBe(true);
      expect(itemC2.previewDriftWarnings.some((w) => w.includes("scripts/run.sh"))).toBe(true);

      // unchanged-sk effectiveRev and store path MUST remain 100% identical despite Source Pinned Commit advancing!
      const unchangedAfter = await runWithFake(loadSkillCommand({ name: "unchanged-sk" }));
      expect(unchangedAfter.entry.effectiveRev).toBe(unchangedBefore.entry.effectiveRev);
      expect(unchangedAfter.storeDir).toBe(unchangedBefore.storeDir);

      // to-retire-sk is retired; brand-new-sk is discoverable; custom-del-sk is preserved & loadable with its reference!
      expect(await runWithFake(findSkillsCommand({ query: "to-retire-sk" }))).toHaveLength(0);
      expect(await runWithFake(findSkillsCommand({ query: "brand-new-sk" }))).toHaveLength(1);
      const loadedDetached = await runWithFake(loadSkillCommand({ name: "custom-del-sk" }));
      expect(loadedDetached.entry.originSourceId).toBeNull();
      expect(
        await fsp.readFile(nodePath.join(loadedDetached.storeDir, "references/ref.md"), "utf8"),
      ).toContain("Reference kept");

      // Advance repo to c3: upstream merges identical localOverrideScript into evolving-sk/scripts/run.sh!
      fakeUpstream.setRepo(repo, "main", c3, [
        {
          path: "skills/unchanged-sk/SKILL.md",
          bytes: enc('---\nname: "unchanged-sk"\ndescription: "Steady"\n---\n# Unchanged v1\n'),
          executable: false,
        },
        {
          path: "skills/evolving-sk/SKILL.md",
          bytes: enc('---\nname: "evolving-sk"\ndescription: "Evolves"\n---\n# Evolving v3\n'),
          executable: false,
        },
        {
          path: "skills/evolving-sk/scripts/run.sh",
          bytes: enc(localOverrideScript),
          executable: true,
        },
        {
          path: "skills/brand-new-sk/SKILL.md",
          bytes: enc('---\nname: "brand-new-sk"\ndescription: "New"\n---\n# Brand New\n'),
          executable: false,
        },
      ]);

      const repC3 = await runWithFake(upstreamCheckOrApplyCommand({ apply: true }));
      expect(repC3.applied).toBe(1);
      expect(repC3.sources[0]!.prunedSkills?.sort()).toEqual(["brand-new-sk", "unchanged-sk"]);

      // Redundant override on evolving-sk MUST be auto-archived!
      const evolvingAfterC3 = (await runWithFake(findSkillsCommand({ query: "evolving-sk" })))[0]!;
      expect(evolvingAfterC3.overlays).toHaveLength(0);
    });
  });

  test("UpstreamLiveLayer self-heals stale bare-repo shallow.lock/config.lock and dead-process .tmp dirs after SIGKILL", async () => {
    await withSchedSandbox(async ({ tmpRoot, homeDir, configPath }) => {
      const { workA: originRepo, bareB: bareTemplate } = await cloneGitPairFixture(tmpRoot);
      const skillSubdir = nodePath.join(originRepo, "skills", "lock-heal-sk");
      await fsp.mkdir(skillSubdir, { recursive: true });
      await fsp.writeFile(
        nodePath.join(skillSubdir, "SKILL.md"),
        '---\nname: "lock-heal-sk"\ndescription: "Self-healing git lock test"\n---\n# Heal OK\n',
        "utf8",
      );
      await runTestGitAsync(originRepo, ["add", "."]);
      await runTestGitAsync(originRepo, ["commit", "-q", "-m", "add skill"]);
      const commitSha = (
        await fsp.readFile(nodePath.join(originRepo, ".git", "refs", "heads", "main"), "utf8")
      ).trim();

      const repoUrl = `file://${originRepo}`;
      const gitKey = repoGitCacheKey(repoUrl);
      const bareCacheDir = nodePath.join(homeDir, "repos", "git", gitKey);
      await fsp.mkdir(nodePath.dirname(bareCacheDir), { recursive: true });
      await fsp.cp(bareTemplate, bareCacheDir, { recursive: true });
      // Simulate SIGKILL mid-fetch leaving shallow.lock, config.lock, and a dead-PID .tmp dir
      await fsp.writeFile(nodePath.join(bareCacheDir, "shallow.lock"), "deadbeef\n", "utf8");
      await fsp.writeFile(nodePath.join(bareCacheDir, "config.lock"), "deadbeef\n", "utf8");
      const orphanTmp = nodePath.join(homeDir, "repos", ".tmp", "gsub-99999999-sigkill-orphan");
      await fsp.mkdir(orphanTmp, { recursive: true });

      const liveLayer = UpstreamLiveLayer.pipe(
        Layer.provideMerge(StoreLiveLayer({ homeDir, configPath })),
      );
      const files = await Effect.runPromise(
        Effect.gen(function* () {
          const up = yield* UpstreamPort;
          return yield* up.fetchSubtree({
            repoUrl,
            commitSha,
            sourcePath: "skills/lock-heal-sk",
          });
        }).pipe(Effect.provide(liveLayer)),
      );

      expect(files.map((f) => f.path)).toEqual(["SKILL.md"]);
      const exists = (p: string) =>
        fsp
          .stat(p)
          .then(() => true)
          .catch(() => false);
      expect(await exists(nodePath.join(bareCacheDir, "shallow.lock"))).toBe(false);
      expect(await exists(nodePath.join(bareCacheDir, "config.lock"))).toBe(false);
      expect(await exists(orphanTmp)).toBe(false);
      const remainingTmp = await fsp
        .readdir(nodePath.join(homeDir, "repos", ".tmp"))
        .catch(() => []);
      expect(remainingTmp).toEqual([]);
    });
  });

  test("7. Pinned Commit == HEAD stale/empty-path/out-of-prefix retirement, canonical Source Path relocation, and custom skill protection across upstream & source sync --prune", async () => {
    await withSchedSandbox(async ({ fakeNotion, fakeUpstream, runWithFake }) => {
      await runWithFake(
        initLibraryCommand({ rootPageId: TEST_LIBRARY_ID, addDefaultExports: false }),
      );
      const enc = (s: string) => new TextEncoder().encode(s);
      const sameSha = "7777777777777777777777777777777777777777";
      const repo = "https://github.com/acme/hygiene-suite";

      fakeUpstream.setRepo(repo, "main", sameSha, [
        {
          path: "pstack/skills/no-prose/SKILL.md",
          bytes: enc(
            '---\nname: "no-prose"\ndescription: "Canonical No Prose"\n---\n# Canonical\n',
          ),
          executable: false,
        },
        {
          path: "skills/keep-ok/SKILL.md",
          bytes: enc('---\nname: "keep-ok"\ndescription: "Valid"\n---\n# Valid\n'),
          executable: false,
        },
        {
          path: "skills/empty-recoverable/SKILL.md",
          bytes: enc(
            '---\nname: "empty-recoverable"\ndescription: "Recoverable"\n---\n# Recoverable\n',
          ),
          executable: false,
        },
        {
          path: "third_party/redocly/skills/redocly/SKILL.md",
          bytes: enc('---\nname: "redocly"\ndescription: "Outside prefix"\n---\n# Redocly\n'),
          executable: false,
        },
        {
          path: "third_party/custom-locked/SKILL.md",
          bytes: enc('---\nname: "custom-locked"\ndescription: "Outside"\n---\n# Locked\n'),
          executable: false,
        },
      ]);

      const added = await runWithFake(
        addSourceCommand({ repoUrl: repo, name: "HygieneSrc", policy: "track" }),
      );
      const srcId = added.source.id;
      const ts = fakeNotion.minuteTruncatedIso();

      const noProseSk = [...fakeNotion.skills.values()].find((s) => s.name === "no-prose")!;
      const noProseOrigId = noProseSk.id;
      fakeNotion.skills.set(noProseOrigId, {
        ...noProseSk,
        sourcePath: "harness/pstack/claude-code/skills/no-prose",
        visibility: "discoverable",
        scenes: ["pstack"],
        lastEditedTime: ts,
      });
      const recovSk = [...fakeNotion.skills.values()].find((s) => s.name === "empty-recoverable")!;
      fakeNotion.skills.set(recovSk.id, { ...recovSk, sourcePath: "", lastEditedTime: ts });

      const stubId = fakeNotion.nextId();
      fakeNotion.skills.set(stubId, {
        id: stubId,
        name: "hygiene-stub",
        description: "v1 stub",
        enabled: true,
        visibility: "manual",
        profiles: ["default"],
        scenes: [],
        requiresIds: [],
        originSourceId: srcId,
        sourcePath: "",
        customMain: false,
        revision: "rev-v1",
        previewHash: "",
        lastEditedTime: ts,
      });
      const deletedBuildId = fakeNotion.nextId();
      fakeNotion.skills.set(deletedBuildId, {
        id: deletedBuildId,
        name: "firecrawl-build",
        description: "deleted build skill",
        enabled: true,
        visibility: "manual",
        profiles: ["default"],
        scenes: [],
        requiresIds: [],
        originSourceId: srcId,
        sourcePath: "skills/build/firecrawl-build",
        customMain: false,
        revision: "rev-v1",
        previewHash: "",
        lastEditedTime: ts,
      });
      await runWithFake(
        setSkillMetaCommand({
          name: "custom-locked",
          description: "User curated description",
          localPatch: "@append\n## Local rule",
        }),
      );
      await runWithFake(
        setSourceMetaCommand({
          sourceQuery: "HygieneSrc",
          rootPrefix: "pstack/skills,skills",
        }),
      );

      expect(fakeNotion.sources.get(srcId)?.pinnedCommit).toBe(sameSha);

      const syncDry = await runWithFake(
        syncSourceSkillsCommand({
          sourceQuery: "HygieneSrc",
          prune: true,
          dryRun: true,
        }),
      );
      expect(syncDry.rootPrefix).toBe("pstack/skills,skills");
      expect(syncDry.repairedSourcePaths.sort()).toEqual([
        "empty-recoverable:skills/empty-recoverable",
        "no-prose:harness/pstack/claude-code/skills/no-prose->pstack/skills/no-prose",
      ]);
      expect(syncDry.toRetire).toEqual(["firecrawl-build", "hygiene-stub", "redocly"]);
      expect(syncDry.retiredSkills).toEqual(["firecrawl-build", "hygiene-stub", "redocly"]);
      expect(syncDry.protectedSkills).toEqual(["custom-locked"]);
      expect(fakeNotion.skills.get(stubId)?.enabled).toBe(true);

      const checkRep = await runWithFake(upstreamCheckOrApplyCommand({ apply: false }));
      expect(checkRep.updateAvailable).toBe(1);
      const checkItem = checkRep.sources[0]!;
      expect(checkItem.status).toBe("update_available");
      expect(checkItem.currentCommit).toBe(sameSha);
      expect(checkItem.latestCommit).toBe(sameSha);
      expect(checkItem.retiredSkills).toEqual(["firecrawl-build", "hygiene-stub", "redocly"]);
      expect(checkItem.relocatedSkills).toEqual([
        "empty-recoverable:skills/empty-recoverable",
        "no-prose:harness/pstack/claude-code/skills/no-prose->pstack/skills/no-prose",
      ]);
      expect(checkItem.protectedSkills).toEqual(["custom-locked"]);

      const dryApplyRep = await runWithFake(
        upstreamCheckOrApplyCommand({ apply: true, dryRun: true }),
      );
      expect(dryApplyRep.sources[0]?.status).toBe("dry_run");
      expect(dryApplyRep.sources[0]?.retiredSkills).toEqual([
        "firecrawl-build",
        "hygiene-stub",
        "redocly",
      ]);
      expect(fakeNotion.skills.get(stubId)?.enabled).toBe(true);

      const liveApplyRep = await runWithFake(upstreamCheckOrApplyCommand({ apply: true }));
      expect(liveApplyRep.applied).toBe(1);
      const appliedItem = liveApplyRep.sources[0]!;
      expect(appliedItem.retiredSkills).toEqual(["firecrawl-build", "hygiene-stub", "redocly"]);
      expect(appliedItem.relocatedSkills).toEqual([
        "empty-recoverable:skills/empty-recoverable",
        "no-prose:harness/pstack/claude-code/skills/no-prose->pstack/skills/no-prose",
      ]);
      expect(appliedItem.protectedSkills).toEqual(["custom-locked"]);
      expect(appliedItem.prunedSkills).toEqual(["keep-ok"]);
      expect(appliedItem.previewDriftWarnings.some((w) => w.includes("custom-locked"))).toBe(true);

      const noProseAfter = fakeNotion.skills.get(noProseOrigId)!;
      expect(noProseAfter.enabled).toBe(true);
      expect(noProseAfter.sourcePath).toBe("pstack/skills/no-prose");
      expect(noProseAfter.visibility).toBe("discoverable");
      expect(noProseAfter.scenes).toEqual(["pstack"]);
      expect(fakeNotion.skills.get(recovSk.id)?.sourcePath).toBe("skills/empty-recoverable");
      expect(fakeNotion.skills.get(stubId)?.enabled).toBe(false);
      expect(fakeNotion.skills.get(deletedBuildId)?.enabled).toBe(false);
      const redoclyAfter = [...fakeNotion.skills.values()].find((s) => s.name === "redocly")!;
      expect(redoclyAfter.enabled).toBe(false);
      const lockedAfter = [...fakeNotion.skills.values()].find((s) => s.name === "custom-locked")!;
      expect(lockedAfter.enabled).toBe(true);
      expect(lockedAfter.originSourceId).toBe(srcId);
      expect(lockedAfter.customDescription).toBe(true);

      const convergedCheck = await runWithFake(upstreamCheckOrApplyCommand({ apply: false }));
      expect(convergedCheck.upToDate).toBe(1);
      expect(convergedCheck.sources[0]?.status).toBe("up_to_date");
      expect(convergedCheck.sources[0]?.hasUpdate).toBe(false);
      expect(convergedCheck.sources[0]?.protectedSkills).toEqual(["custom-locked"]);

      const extraStaleId = fakeNotion.nextId();
      fakeNotion.skills.set(extraStaleId, {
        id: extraStaleId,
        name: "manual-stale-stub",
        description: "stale",
        enabled: true,
        visibility: "manual",
        profiles: ["default"],
        scenes: [],
        requiresIds: [],
        originSourceId: srcId,
        sourcePath: "",
        customMain: false,
        revision: "rev-v1",
        previewHash: "",
        lastEditedTime: fakeNotion.minuteTruncatedIso(),
      });
      await runWithFake(syncCommand({ full: true, dedupeWindowMs: 0 }));
      const prunedBySync = await runWithFake(
        syncSourceSkillsCommand({ sourceQuery: "HygieneSrc", prune: true }),
      );
      expect(prunedBySync.retiredSkills).toEqual(["manual-stale-stub"]);
      expect(prunedBySync.protectedSkills).toEqual(["custom-locked"]);
      expect(fakeNotion.skills.get(extraStaleId)?.enabled).toBe(false);
    });
  });

  test("8. One-shot --all (track + manual, skipping pinned), cross-source & same-batch duplicate/tombstone safety, supporting-file alignment, ls-remote ref canonicalization & source sync --update-pinned refresh", async () => {
    // 8a) pickCanonicalLsRemoteSha prevents refs/heads/changeset-release/main from hijacking main
    const lsSample = [
      "7e48a35d550bdd5b792a138e461fab9e608dcae9\trefs/heads/changeset-release/main",
      "f5457eab66a1f086deb6a0052bad0df7003a9b96\trefs/heads/main",
    ].join("\n");
    expect(pickCanonicalLsRemoteSha(lsSample, "main")).toBe(
      "f5457eab66a1f086deb6a0052bad0df7003a9b96",
    );
    const lsTagSample = [
      "1111111111111111111111111111111111111111\trefs/tags/v1.2.0",
      "2222222222222222222222222222222222222222\trefs/tags/v1.2.0^{}",
    ].join("\n");
    expect(pickCanonicalLsRemoteSha(lsTagSample, "v1.2.0")).toBe(
      "2222222222222222222222222222222222222222",
    );
    expect(pickCanonicalLsRemoteSha(lsTagSample, "refs/tags/v1.2.0")).toBe(
      "2222222222222222222222222222222222222222",
    );
    expect(pickCanonicalLsRemoteSha("not-a-sha\tHEAD\n", "main")).toBeNull();

    await withSchedSandbox(async ({ tmpRoot, fakeNotion, fakeUpstream, runWithFake }) => {
      const exportDir = nodePath.join(tmpRoot, "export-dir");
      await runWithFake(
        initLibraryCommand({
          rootPageId: TEST_LIBRARY_ID,
          exportDirs: [exportDir],
        }),
      );
      const enc = (s: string) => new TextEncoder().encode(s);
      const c1 = "1111111111111111111111111111111111111111";
      const c2 = "2222222222222222222222222222222222222222";
      const c3 = "3333333333333333333333333333333333333333";

      const trackRepo = "https://github.com/acme/track-design";
      const manualRepoA = "https://github.com/acme/baoyu-design";
      const manualRepoB = "https://github.com/acme/emil-design";
      const pinnedRepo = "https://github.com/acme/frozen-history";

      fakeUpstream.setRepo(trackRepo, "main", c1, [
        {
          path: "skills/animate/SKILL.md",
          bytes: enc('---\nname: "animate"\ndescription: "Track animate"\n---\n# Animate v1\n'),
          executable: false,
        },
      ]);
      fakeUpstream.setRepo(manualRepoA, "main", c1, [
        {
          path: "plugins/omp/skills/open-artifact/SKILL.md",
          bytes: enc(
            '---\nname: "open-artifact"\ndescription: "Old singular"\n---\n# Open Artifact\n',
          ),
          executable: false,
        },
        {
          path: "artifact-types/docs/SKILL.md",
          bytes: enc('---\nname: "docs"\ndescription: "Docs v1"\n---\n# Docs Body v1\n'),
          executable: false,
        },
        {
          path: "artifact-types/docs/scripts/old.sh",
          bytes: enc("#!/bin/sh\necho old\n"),
          executable: true,
        },
        {
          path: "artifact-types/retired-tomb/SKILL.md",
          bytes: enc('---\nname: "retired-tomb"\ndescription: "Will retire"\n---\n# Tomb\n'),
          executable: false,
        },
        {
          path: "artifact-types/custom-guarded/SKILL.md",
          bytes: enc(
            '---\nname: "custom-guarded"\ndescription: "Upstream desc v1"\n---\n# Upstream Guarded v1\n',
          ),
          executable: false,
        },
      ]);
      fakeUpstream.setRepo(manualRepoB, "main", c1, [
        {
          path: "skills/gestures/SKILL.md",
          bytes: enc('---\nname: "gestures"\ndescription: "Gestures v1"\n---\n# Gestures v1\n'),
          executable: false,
        },
      ]);
      fakeUpstream.setRepo(pinnedRepo, "main", c1, [
        {
          path: "skills/frozen-sk/SKILL.md",
          bytes: enc('---\nname: "frozen-sk"\ndescription: "Frozen v1"\n---\n# Frozen v1\n'),
          executable: false,
        },
      ]);

      await runWithFake(
        addSourceCommand({ repoUrl: trackRepo, name: "TrackDesign", policy: "track" }),
      );
      await runWithFake(
        addSourceCommand({
          repoUrl: manualRepoA,
          name: "ManualBaoyu",
          policy: "manual",
          rootPrefix: "artifact-types,plugins/omp/skills",
          visibility: "always",
        }),
      );
      await runWithFake(
        addSourceCommand({ repoUrl: manualRepoB, name: "ManualEmil", policy: "manual" }),
      );
      const pinnedAdded = await runWithFake(
        addSourceCommand({ repoUrl: pinnedRepo, name: "PinnedHistory", policy: "pinned" }),
      );

      await runWithFake(removeSkillCommand({ name: "retired-tomb" }));
      await runWithFake(
        setSkillMetaCommand({
          name: "custom-guarded",
          description: "Locked custom description",
          localPatch: "@append\n## Local Guard Rule",
        }),
      );

      fakeUpstream.setRepo(manualRepoA, "main", c2, [
        {
          path: "plugins/omp/skills/open-artifacts/SKILL.md",
          bytes: enc(
            '---\nname: "open-artifacts"\ndescription: "New plural"\n---\n# Open Artifacts\n',
          ),
          executable: false,
        },
        {
          path: "artifact-types/docs/SKILL.md",
          bytes: enc('---\nname: "docs"\ndescription: "Docs v2"\n---\n# Docs Body v2\n'),
          executable: false,
        },
        {
          path: "artifact-types/docs/scripts/new.sh",
          bytes: enc("#!/bin/sh\necho new-v2\n"),
          executable: true,
        },
        {
          path: "artifact-types/retired-tomb/SKILL.md",
          bytes: enc('---\nname: "retired-tomb"\ndescription: "Still in repo"\n---\n# Tomb v2\n'),
          executable: false,
        },
        {
          path: "e2e/fixtures/team-poll/SKILL.md",
          bytes: enc('---\nname: "team-poll"\ndescription: "Fixture"\n---\n# Fixture\n'),
          executable: false,
        },
        {
          path: "artifact-types/custom-guarded/SKILL.md",
          bytes: enc(
            '---\nname: "custom-guarded"\ndescription: "Upstream desc v2"\n---\n# Upstream Guarded v2\n',
          ),
          executable: false,
        },
        {
          path: "artifact-types/shared-new/SKILL.md",
          bytes: enc(
            '---\nname: "shared-new"\ndescription: "Claimed by ManualBaoyu"\n---\n# Shared New\n',
          ),
          executable: false,
        },
      ]);
      fakeUpstream.setRepo(manualRepoB, "main", c2, [
        {
          path: "skills/gestures/SKILL.md",
          bytes: enc('---\nname: "gestures"\ndescription: "Gestures v1"\n---\n# Gestures v1\n'),
          executable: false,
        },
        {
          path: "skills/animate/SKILL.md",
          bytes: enc('---\nname: "animate"\ndescription: "Cross-source dup"\n---\n# Dup\n'),
          executable: false,
        },
        {
          path: "skills/shared-new/SKILL.md",
          bytes: enc('---\nname: "shared-new"\ndescription: "Same-batch dup"\n---\n# Dup 2\n'),
          executable: false,
        },
        {
          path: "skills/fix-layout-shift/SKILL.md",
          bytes: enc(
            '---\nname: "fix-layout-shift"\ndescription: "New layout skill"\n---\n# Fix Layout Shift\n',
          ),
          executable: false,
        },
      ]);
      fakeUpstream.setRepo(pinnedRepo, "main", c2, [
        {
          path: "skills/frozen-sk/SKILL.md",
          bytes: enc('---\nname: "frozen-sk"\ndescription: "Unwanted v2"\n---\n# Unwanted v2\n'),
          executable: false,
        },
      ]);

      const defaultCheck = await runWithFake(upstreamCheckOrApplyCommand({ apply: false }));
      expect(defaultCheck.totalCandidates).toBe(1);
      expect(defaultCheck.skippedPinned).toBe(1);
      expect(defaultCheck.skippedPinnedSources).toEqual(["PinnedHistory"]);

      const dryAll = await runWithFake(
        upstreamCheckOrApplyCommand({
          apply: true,
          dryRun: true,
          includeManual: true,
          syncLocal: true,
        }),
      );
      expect(dryAll.totalCandidates).toBe(3);
      expect(dryAll.skippedPinned).toBe(1);
      expect(dryAll.addedSkillsCount).toBe(3);
      expect(dryAll.updatedSkillsCount).toBe(2);
      expect(dryAll.retiredSkillsCount).toBe(1);
      expect(dryAll.skippedExistingCount).toBe(2);
      expect(dryAll.skippedRetiredCount).toBe(1);
      expect(dryAll.localSync?.dryRun).toBe(true);
      expect(fakeNotion.sources.get(pinnedAdded.source.id)?.pinnedCommit).toBe(c1);

      const liveAll = await runWithFake(
        upstreamCheckOrApplyCommand({
          apply: true,
          includeManual: true,
          syncLocal: true,
        }),
      );
      expect(liveAll.recommendedExitCode).toBe(0);
      expect(liveAll.applied).toBe(2);
      expect(liveAll.upToDate).toBe(1);
      expect(liveAll.skippedPinned).toBe(1);
      expect(liveAll.addedSkillsCount).toBe(3);
      expect(liveAll.updatedSkillsCount).toBe(2);
      expect(liveAll.retiredSkillsCount).toBe(1);
      expect(liveAll.skippedExistingCount).toBe(2);
      expect(liveAll.skippedRetiredCount).toBe(1);
      expect(liveAll.localSync).toBeDefined();
      expect(fakeNotion.sources.get(pinnedAdded.source.id)?.pinnedCommit).toBe(c1);

      const docsExportDir = nodePath.join(exportDir, "docs");
      expect(await fsp.readFile(nodePath.join(docsExportDir, "SKILL.md"), "utf8")).toContain(
        "# Docs Body v2",
      );
      expect(
        await fsp
          .stat(nodePath.join(docsExportDir, "scripts/old.sh"))
          .then(() => true)
          .catch(() => false),
      ).toBe(false);
      expect(await fsp.readFile(nodePath.join(docsExportDir, "scripts/new.sh"), "utf8")).toContain(
        "echo new-v2",
      );

      const guardedMd = await fsp.readFile(
        nodePath.join(exportDir, "custom-guarded/SKILL.md"),
        "utf8",
      );
      expect(guardedMd).toContain('description: "Locked custom description"');
      expect(guardedMd).toContain("# Upstream Guarded v2");
      expect(guardedMd).toContain("## Local Guard Rule");

      expect(await runWithFake(findSkillsCommand({ query: "retired-tomb" }))).toHaveLength(0);
      expect(await runWithFake(findSkillsCommand({ query: "team-poll" }))).toHaveLength(0);
      expect((await runWithFake(findSkillsCommand({ query: "open-artifact" })))[0]?.name).toBe(
        "open-artifacts",
      );

      const secondDry = await runWithFake(
        upstreamCheckOrApplyCommand({
          apply: true,
          dryRun: true,
          includeManual: true,
          syncLocal: true,
        }),
      );
      expect(secondDry.upToDate).toBe(3);
      expect(secondDry.updateAvailable).toBe(0);
      expect(secondDry.addedSkillsCount).toBe(0);
      expect(secondDry.updatedSkillsCount).toBe(0);
      expect(secondDry.retiredSkillsCount).toBe(0);

      // 8b) source sync --update-pinned ALSO refreshes modified SKILL.md bodies & revisions on valid skills
      fakeUpstream.setRepo(manualRepoB, "main", c3, [
        {
          path: "skills/gestures/SKILL.md",
          bytes: enc(
            '---\nname: "gestures"\ndescription: "Gestures v3"\n---\n# Gestures Refreshed v3\n',
          ),
          executable: false,
        },
        {
          path: "skills/fix-layout-shift/SKILL.md",
          bytes: enc(
            '---\nname: "fix-layout-shift"\ndescription: "New layout skill"\n---\n# Fix Layout Shift\n',
          ),
          executable: false,
        },
      ]);
      const srcSyncDry = await runWithFake(
        syncSourceSkillsCommand({
          sourceQuery: "ManualEmil",
          updatePinned: true,
          dryRun: true,
        }),
      );
      expect(srcSyncDry.updatedSkills).toEqual(["gestures"]);
      const srcSyncLive = await runWithFake(
        syncSourceSkillsCommand({
          sourceQuery: "ManualEmil",
          updatePinned: true,
        }),
      );
      expect(srcSyncLive.updatedSkills).toEqual(["gestures"]);
      const loadedGestures = await runWithFake(loadSkillCommand({ name: "gestures" }));
      expect(loadedGestures.skillMarkdown).toContain("# Gestures Refreshed v3");
      expect(loadedGestures.entry.description).toBe("Gestures v3");
    });
  });
});
