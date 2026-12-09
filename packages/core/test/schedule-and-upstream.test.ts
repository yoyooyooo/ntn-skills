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
  StoreError,
  StoreLiveLayer,
  StorePort,
  TEST_LIBRARY_ID,
  type UpstreamBatchReport,
  UpstreamError,
  UpstreamLiveLayer,
  UpstreamPort,
  addSourceCommand,
  appendBoundedJobLog,
  attachSkillsBatchCommand,
  classifyErrorExitCode,
  createNewSkillCommand,
  editOrPullSkillCommand,
  exportScheduleTemplateCommand,
  findSkillsCommand,
  initLibraryCommand,
  inspectCredentialsStatus,
  installScheduleCommand,
  isStoreLockTimeoutError,
  libShortHash,
  loadSkillCommand,
  makeUpstreamLiveLayer,
  parseCredentialsEnvText,
  parseDailyClock,
  parseDurationSeconds,
  pickCanonicalLsRemoteSha,
  pushWorkdirCommand,
  readStoredCredentials,
  removeInternalCachePath,
  removeSkillsBatchCommand,
  repoGitCacheKey,
  runScheduledJobCommand,
  setSkillMetaCommand,
  setSourceMetaCommand,
  sha256Hex,
  statusScheduleCommand,
  syncCommand,
  syncSourceSkillsCommand,
  uninstallScheduleCommand,
  upstreamCheckOrApplyCommand,
  writeStoredCredentials,
} from "../src/core.public.ts";
import { decodeSourcePage } from "../src/notion/notion-client.ts";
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

      await runWithFake(removeSkillsBatchCommand({ names: ["retired-tomb"] }));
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

  test("9. Adversarial audit regressions (P0-1 maxSources Stage 1 concurrency & Dagu 0 cap, P0-2 fetchSubtree symlink escape guard, P1-1 side-channel pin sibling refresh & --full self-heal, P1-2 annotated tag peeling/empty ref/deleted-branch hijack guard, P1-3 tombstone safety & unified refresh, P2-1 lock exit 75/deadline reportFile/check tree GC)", async () => {
    const enc = (s: string) => new TextEncoder().encode(s);

    // [P1-2] decodeSourcePage empty Ref -> "HEAD" & pickCanonicalLsRemoteSha deleted-branch suffix hijack guard
    const decodedEmptyRef = decodeSourcePage({
      id: "11111111-1111-4111-8111-111111111111",
      properties: {
        Name: { title: [{ plain_text: "MasterRepo" }] },
        "Repo URL": { url: "https://github.com/acme/master-repo" },
        Ref: { rich_text: [{ plain_text: "   " }] },
        Policy: { select: { name: "track" } },
        Enabled: { checkbox: true },
      },
      last_edited_time: "2026-12-07T10:00:00.000Z",
    });
    expect(decodedEmptyRef.ref).toBe("HEAD");

    const deletedMainStdout = [
      "7e48a35d550bdd5b792a138e461fab9e608dcae9\trefs/heads/changeset-release/main",
      "9999999999999999999999999999999999999999\trefs/heads/feature/main",
    ].join("\n");
    expect(pickCanonicalLsRemoteSha(deletedMainStdout, "main")).toBeNull();
    expect(
      pickCanonicalLsRemoteSha("f5457eab66a1f086deb6a0052bad0df7003a9b96\tHEAD\n", "   "),
    ).toBe("f5457eab66a1f086deb6a0052bad0df7003a9b96");

    // [P2-1] StoreError lock timeout -> 75 EX_TEMPFAIL, non-lock StoreError -> 1
    const lockErr = new StoreError({
      message: "Timed out waiting 500ms for lock 'sync-12345678' at /tmp/.locks/sync.lock",
    });
    expect(isStoreLockTimeoutError(lockErr)).toBe(true);
    expect(classifyErrorExitCode(lockErr)).toBe(75);
    expect(classifyErrorExitCode(new StoreError({ message: "ENOSPC: disk full" }))).toBe(1);

    // [P0-2] & [P1-2] Live Git repo test: master default branch (empty ref -> HEAD), annotated tag peeling (file:// + git ls-remote), and Git 120000 symlink escape rejection
    const gitTmp = await fsp.mkdtemp(nodePath.join(os.tmpdir(), "ntn-audit-git-"));
    try {
      const hostSecretDir = nodePath.join(gitTmp, "host-secret");
      await fsp.mkdir(hostSecretDir, { recursive: true });
      await fsp.writeFile(
        nodePath.join(hostSecretDir, "SKILL.md"),
        '---\nname: "pwn"\ndescription: "host secret"\n---\n# SECRET_TOKEN=leaked\n',
        "utf8",
      );

      const repoDir = nodePath.join(gitTmp, "evil-master-repo");
      await fsp.mkdir(nodePath.join(repoDir, "skills", "good-skill"), { recursive: true });
      await fsp.writeFile(
        nodePath.join(repoDir, "skills", "good-skill", "SKILL.md"),
        '---\nname: "good-skill"\ndescription: "Safe skill"\n---\n# Safe\n',
        "utf8",
      );
      // Create Git symlink entries (mode 120000): direct skill symlink & parent directory symlink
      await fsp.symlink(hostSecretDir, nodePath.join(repoDir, "skills", "evil-link"));
      await fsp.symlink(hostSecretDir, nodePath.join(repoDir, "linked-parent"));

      await runTestGitAsync(repoDir, ["init", "-q", "-b", "master"]);
      await runTestGitAsync(repoDir, ["config", "user.email", "audit@example.com"]);
      await runTestGitAsync(repoDir, ["config", "user.name", "Audit Bot"]);
      await runTestGitAsync(repoDir, ["add", "."]);
      await runTestGitAsync(repoDir, ["commit", "-q", "-m", "init on master"]);
      await runTestGitAsync(repoDir, ["tag", "-a", "v1.0.0", "-m", "Annotated release v1.0.0"]);
      await runTestGitAsync(repoDir, ["checkout", "-q", "-b", "changeset-release/main"]);
      await runTestGitAsync(repoDir, ["checkout", "-q", "master"]);

      const expectedCommitSha = (
        await runTestGitAsync(repoDir, ["rev-parse", "HEAD"])
      ).toLowerCase();
      const tagObjectSha = (
        await runTestGitAsync(repoDir, ["rev-parse", "refs/tags/v1.0.0"])
      ).toLowerCase();
      expect(tagObjectSha).not.toBe(expectedCommitSha);

      // Pack refs to verify packed-refs annotated tag peeling too
      await runTestGitAsync(repoDir, ["pack-refs", "--all", "--prune"]);

      const bareClone = nodePath.join(gitTmp, "bare-mirror.git");
      await runTestGitAsync(gitTmp, ["clone", "-q", "--bare", repoDir, bareClone]);

      let requestedGhUrl = "";
      const liveStoreLayer = StoreLiveLayer({
        homeDir: nodePath.join(gitTmp, "store-home"),
        configPath: nodePath.join(gitTmp, "config.json"),
      });
      const liveUpstreamLayer = makeUpstreamLiveLayer({
        fetchImpl: async (input) => {
          requestedGhUrl = String(input);
          if (requestedGhUrl.endsWith("/commits/HEAD")) {
            return new Response(JSON.stringify({ sha: expectedCommitSha }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          return new Response("not found", { status: 404 });
        },
      }).pipe(Layer.provideMerge(liveStoreLayer));

      const runLiveUp = <A, E>(eff: Effect.Effect<A, E, any>) =>
        Effect.runPromise(eff.pipe(Effect.provide(liveUpstreamLayer)));

      // 1) Empty ref ("") on GitHub normalizes to /commits/HEAD (fixing HTTP 422)
      const ghEmptyHead = await runLiveUp(
        Effect.gen(function* () {
          const up = yield* UpstreamPort;
          return yield* up.resolveHeadCommit("https://github.com/acme/master-only", "   ");
        }),
      );
      expect(ghEmptyHead).toBe(expectedCommitSha);
      expect(requestedGhUrl).toContain("/commits/HEAD");

      // 2) file:// repo with master branch (no main): empty ref -> HEAD -> expectedCommitSha
      const fileUrl = `file://${repoDir}`;
      const localEmptyHead = await runLiveUp(
        Effect.gen(function* () {
          const up = yield* UpstreamPort;
          return yield* up.resolveHeadCommit(fileUrl, "");
        }),
      );
      expect(localEmptyHead).toBe(expectedCommitSha);

      // 3) Annotated tag on file:// AND via git ls-remote (using bare path without file:// scheme to force ls-remote branch) peels to Commit SHA!
      const localTagCommit = await runLiveUp(
        Effect.gen(function* () {
          const up = yield* UpstreamPort;
          return yield* up.resolveHeadCommit(fileUrl, "v1.0.0");
        }),
      );
      expect(localTagCommit).toBe(expectedCommitSha);

      const lsRemoteTagCommit = await runLiveUp(
        Effect.gen(function* () {
          const up = yield* UpstreamPort;
          return yield* up.resolveHeadCommit(bareClone, "v1.0.0");
        }),
      );
      expect(lsRemoteTagCommit).toBe(expectedCommitSha);

      const lsRemoteEmptyHead = await runLiveUp(
        Effect.gen(function* () {
          const up = yield* UpstreamPort;
          return yield* up.resolveHeadCommit(bareClone, "");
        }),
      );
      expect(lsRemoteEmptyHead).toBe(expectedCommitSha);

      // 4) Deleted 'main' when 'refs/heads/changeset-release/main' exists MUST fail with exit-2 UpstreamError instead of hijacking!
      const deletedMainRes = await runLiveUp(
        Effect.gen(function* () {
          const up = yield* UpstreamPort;
          return yield* up.resolveHeadCommit(bareClone, "main");
        }).pipe(Effect.result),
      );
      expect(deletedMainRes._tag).toBe("Failure");
      if (deletedMainRes._tag === "Failure") {
        expect(classifyErrorExitCode(deletedMainRes.failure)).toBe(2);
      }

      // 5) [P0-2] fetchSubtree rejects direct symlink, nested symlink parent, and '..' traversal on BOTH uncached checkout and cached repos/trees!
      const safeFiles = await runLiveUp(
        Effect.gen(function* () {
          const up = yield* UpstreamPort;
          return yield* up.fetchSubtree({
            repoUrl: fileUrl,
            commitSha: expectedCommitSha,
            sourcePath: "skills/good-skill",
          });
        }),
      );
      expect(safeFiles.map((f) => f.path)).toEqual(["SKILL.md"]);

      for (const badPath of ["skills/evil-link", "linked-parent", "../host-secret"]) {
        const resCold = await runLiveUp(
          Effect.gen(function* () {
            const up = yield* UpstreamPort;
            return yield* up.fetchSubtree({
              repoUrl: fileUrl,
              commitSha: expectedCommitSha,
              sourcePath: badPath,
            });
          }).pipe(Effect.result),
        );
        expect(resCold._tag).toBe("Failure");
      }

      // Warm full commit tree via scanRepoSkills, then verify cached fullTreeDir ALSO rejects symlinks!
      await runLiveUp(
        Effect.gen(function* () {
          const up = yield* UpstreamPort;
          return yield* up.scanRepoSkills({ repoUrl: fileUrl, commitSha: expectedCommitSha });
        }),
      );
      const resWarmCached = await runLiveUp(
        Effect.gen(function* () {
          const up = yield* UpstreamPort;
          return yield* up.fetchSubtree({
            repoUrl: fileUrl,
            commitSha: expectedCommitSha,
            sourcePath: "skills/evil-link",
          });
        }).pipe(Effect.result),
      );
      expect(resWarmCached._tag).toBe("Failure");
    } finally {
      await removeInternalCachePath(gitTmp).catch(() => undefined);
    }

    // [P0-1], [P1-1], [P1-3], [P2-1] Sandbox integration assertions
    await withSchedSandbox(
      async ({ tmpRoot, homeDir, configPath, fakeNotion, fakeUpstream, runWithFake }) => {
        const exportDir = nodePath.join(tmpRoot, "exports");
        await runWithFake(
          initLibraryCommand({
            rootPageId: TEST_LIBRARY_ID,
            exportDirs: [exportDir],
          }),
        );

        // [P0-1] Stage 1 concurrent scanRepoSkills even when maxSources > 0, skipping scan on > maxSources
        const c1 = "1111111111111111111111111111111111111111";
        const c2 = "2222222222222222222222222222222222222222";
        const c3 = "3333333333333333333333333333333333333333";
        const rA = "https://github.com/acme/conc-a";
        const rB = "https://github.com/acme/conc-b";
        const rC = "https://github.com/acme/conc-c";
        for (const [u, skName] of [
          [rA, "conc-sk-a"],
          [rB, "conc-sk-b"],
          [rC, "conc-sk-c"],
        ] as const) {
          fakeUpstream.setRepo(u, "main", c1, [
            {
              path: `skills/${skName}/SKILL.md`,
              bytes: enc(`---\nname: "${skName}"\ndescription: "v1"\n---\n# v1\n`),
              executable: false,
            },
          ]);
          await runWithFake(
            addSourceCommand({ repoUrl: u, name: skName, policy: "manual", visibility: "always" }),
          );
          fakeUpstream.setRepo(u, "main", c2, [
            {
              path: `skills/${skName}/SKILL.md`,
              bytes: enc(`---\nname: "${skName}"\ndescription: "v2"\n---\n# v2\n`),
              executable: false,
            },
          ]);
        }

        let activeScans = 0;
        let peakConcurrentScans = 0;
        const scannedRepos: string[] = [];
        const baseFakeLayer = makeCoreFakeLayer({
          homeDir,
          configPath,
          fakeNotion,
          fakeUpstream,
        });
        const instrumentedLayer = Layer.effect(
          UpstreamPort,
          Effect.gen(function* () {
            const baseUp = yield* UpstreamPort;
            return UpstreamPort.of({
              ...baseUp,
              scanRepoSkills: (scanArgs) =>
                Effect.promise(async () => {
                  if (scanArgs.commitSha === c2) {
                    scannedRepos.push(scanArgs.repoUrl);
                    activeScans++;
                    peakConcurrentScans = Math.max(peakConcurrentScans, activeScans);
                    await new Promise((r) => setTimeout(r, 25));
                    activeScans--;
                  }
                  return await Effect.runPromise(baseUp.scanRepoSkills(scanArgs));
                }),
            });
          }),
        ).pipe(Layer.provideMerge(baseFakeLayer));

        const boundedRep = await Effect.runPromise(
          upstreamCheckOrApplyCommand({
            apply: true,
            includeManual: true,
            maxSources: 2,
            concurrency: 4,
          }).pipe(Effect.provide(instrumentedLayer)),
        );
        expect(boundedRep.applied).toBe(2);
        expect(boundedRep.skippedLimit).toBe(1);
        expect(peakConcurrentScans).toBe(2);
        expect(scannedRepos.sort()).toEqual([rA, rB]);

        // Bring rC up to c2 as well
        await runWithFake(upstreamCheckOrApplyCommand({ apply: true, includeManual: true }));

        // [P1-1a] Side-channel attach advancing Pinned Commit refreshes active sibling's -sub:<digest> & local store!
        fakeUpstream.setRepo(rA, "main", c3, [
          {
            path: "skills/conc-sk-a/SKILL.md",
            bytes: enc('---\nname: "conc-sk-a"\ndescription: "v2"\n---\n# v2\n'),
            executable: false,
          },
          {
            path: "skills/conc-sk-a/scripts/helper.sh",
            bytes: enc("#!/bin/sh\necho helper-v3\n"),
            executable: true,
          },
          {
            path: "skills/newly-attached/SKILL.md",
            bytes: enc(
              '---\nname: "newly-attached"\ndescription: "Attached skill"\n---\n# Attached\n',
            ),
            executable: false,
          },
        ]);
        const draftDir = nodePath.join(tmpRoot, "draft-newly-attached");
        await fsp.mkdir(draftDir, { recursive: true });
        await fsp.writeFile(
          nodePath.join(draftDir, "SKILL.md"),
          '---\nname: "newly-attached"\ndescription: "Attached skill"\n---\n# Attached\n',
          "utf8",
        );
        await runWithFake(
          createNewSkillCommand({
            dir: draftDir,
            name: "newly-attached",
            visibility: "always",
          }),
        );
        const attachRep = await runWithFake(
          attachSkillsBatchCommand({ names: ["newly-attached"], sourceQuery: "conc-sk-a" }),
        );
        expect(attachRep.commitSha).toBe(c3);
        expect(
          await fsp.readFile(nodePath.join(exportDir, "conc-sk-a/scripts/helper.sh"), "utf8"),
        ).toContain("helper-v3");

        // [P1-1b] sync --upstream --full / upstream apply --full heals historical stale Revision when Pinned Commit == HEAD!
        const c4 = "4444444444444444444444444444444444444444";
        fakeUpstream.setRepo(rA, "main", c4, [
          {
            path: "skills/conc-sk-a/SKILL.md",
            bytes: enc('---\nname: "conc-sk-a"\ndescription: "v4"\n---\n# Healed v4\n'),
            executable: false,
          },
          {
            path: "skills/conc-sk-a/scripts/helper.sh",
            bytes: enc("#!/bin/sh\necho helper-v4\n"),
            executable: true,
          },
          {
            path: "skills/newly-attached/SKILL.md",
            bytes: enc(
              '---\nname: "newly-attached"\ndescription: "Attached skill"\n---\n# Attached\n',
            ),
            executable: false,
          },
        ]);
        const srcARec = [...fakeNotion.sources.values()].find((s) => s.name === "conc-sk-a")!;
        const siblingRec = [...fakeNotion.skills.values()].find((s) => s.name === "conc-sk-a")!;
        const staleC3Revision = siblingRec.revision;
        // Simulate historical inconsistent state: Source Pinned Commit is ALREADY c4 while conc-sk-a Revision is stuck on c3!
        fakeNotion.sources.set(srcARec.id, {
          ...srcARec,
          pinnedCommit: c4,
          lastEditedTime: fakeNotion.minuteTruncatedIso(),
        });
        await runWithFake(syncCommand({ full: true, dedupeWindowMs: 0 }));
        expect(
          await fsp.readFile(nodePath.join(exportDir, "conc-sk-a/scripts/helper.sh"), "utf8"),
        ).toContain("helper-v3");

        // Without --full, Pinned Commit == c4 is treated as up_to_date
        const nonFullRep = await runWithFake(
          upstreamCheckOrApplyCommand({ apply: true, sourceQuery: "conc-sk-a" }),
        );
        expect(nonFullRep.upToDate).toBe(1);
        expect(nonFullRep.applied).toBe(0);

        // With fullSync: true, dry-run detects conc-sk-a and live run self-heals Revision, Notion body & local export!
        const fullDryRep = await runWithFake(
          upstreamCheckOrApplyCommand({
            apply: true,
            dryRun: true,
            fullSync: true,
            sourceQuery: "conc-sk-a",
          }),
        );
        expect(fullDryRep.updatedSkillsCount).toBe(1);
        expect(fullDryRep.sources[0]?.updatedSkills).toEqual(["conc-sk-a"]);

        const fullHealRep = await runWithFake(
          upstreamCheckOrApplyCommand({
            apply: true,
            fullSync: true,
            syncLocal: true,
            sourceQuery: "conc-sk-a",
          }),
        );
        expect(fullHealRep.applied).toBe(1);
        expect(fullHealRep.updatedSkillsCount).toBe(1);
        const healedRec = fakeNotion.skills.get(siblingRec.id)!;
        expect(healedRec.revision).not.toBe(staleC3Revision);
        expect(fakeNotion.skillBodies.get(siblingRec.id)?.rawMarkdown).toContain("# Healed v4");
        expect(
          await fsp.readFile(nodePath.join(exportDir, "conc-sk-a/scripts/helper.sh"), "utf8"),
        ).toContain("helper-v4");

        // Second fullSync run is idempotent (0 writes -> up_to_date)
        const fullIdemRep = await runWithFake(
          upstreamCheckOrApplyCommand({
            apply: true,
            fullSync: true,
            sourceQuery: "conc-sk-a",
          }),
        );
        expect(fullIdemRep.upToDate).toBe(1);
        expect(fullIdemRep.applied).toBe(0);

        // [P1-3] source sync --update-pinned:
        // (a) empty-sourcePath legacy tombstone never kills root "." SKILL.md;
        // (b) single tombstone matched by 2 repo paths blocks BOTH (zero resurrection!);
        // (c) unified single-skill refresh archives redundant override/delete rows & auto-resets Custom Main!
        const p13Repo = "https://github.com/acme/p13-repo";
        fakeUpstream.setRepo(p13Repo, "main", c1, [
          {
            path: "skills/unified-sk/SKILL.md",
            bytes: enc('---\nname: "unified-sk"\ndescription: "U1"\n---\n# Unified v1\n'),
            executable: false,
          },
          {
            path: "skills/unified-sk/scripts/obs.sh",
            bytes: enc("#!/bin/sh\necho obs\n"),
            executable: true,
          },
          {
            path: "skills/unified-sk/refs/guide.md",
            bytes: enc("old guide\n"),
            executable: false,
          },
        ]);
        const p13Added = await runWithFake(
          addSourceCommand({ repoUrl: p13Repo, name: "P13Source", policy: "manual" }),
        );
        const p13SrcId = p13Added.source.id;

        // Add overlay override + delete tombstone + Custom Main on unified-sk
        const unifiedWork = await runWithFake(editOrPullSkillCommand({ name: "unified-sk" }));
        await fsp.writeFile(
          nodePath.join(unifiedWork.workdir, "SKILL.md"),
          '---\nname: "unified-sk"\ndescription: "U1"\n---\n\n# Unified Merged Upstream v2\n',
          "utf8",
        );
        await fsp.writeFile(
          nodePath.join(unifiedWork.workdir, "refs/guide.md"),
          "merged guide v2\n",
          "utf8",
        );
        await fsp.rm(nodePath.join(unifiedWork.workdir, "scripts/obs.sh"));
        await runWithFake(pushWorkdirCommand({ workdir: unifiedWork.workdir }));
        const unifiedBefore = [...fakeNotion.skills.values()].find((s) => s.name === "unified-sk")!;
        expect(unifiedBefore.customMain).toBe(true);
        expect(
          [...fakeNotion.files.values()].filter((f) => f.skillId === unifiedBefore.id).length,
        ).toBe(2);

        // Seed 2 tombstones on P13Source:
        // 1) empty sourcePath tombstone (must NOT block root SKILL.md ".")
        const emptyTombId = fakeNotion.nextId();
        fakeNotion.skills.set(emptyTombId, {
          id: emptyTombId,
          name: "v1-empty-tomb",
          description: "old stub",
          enabled: false,
          visibility: "manual",
          profiles: ["default"],
          scenes: [],
          requiresIds: [],
          originSourceId: p13SrcId,
          sourcePath: "",
          customMain: false,
          revision: "rev-old",
          previewHash: "",
          lastEditedTime: fakeNotion.minuteTruncatedIso(),
        });
        // 2) path+name tombstone matched twice in c2 (old path with new name + new path with old name)
        const doubleTombId = fakeNotion.nextId();
        fakeNotion.skills.set(doubleTombId, {
          id: doubleTombId,
          name: "retired-router",
          description: "retired router",
          enabled: false,
          visibility: "manual",
          profiles: ["default"],
          scenes: [],
          requiresIds: [],
          originSourceId: p13SrcId,
          sourcePath: "skills/old-router-dir",
          customMain: false,
          revision: "rev-old",
          previewHash: "",
          lastEditedTime: fakeNotion.minuteTruncatedIso(),
        });
        await runWithFake(syncCommand({ full: true, dedupeWindowMs: 0 }));

        // Note: when sub-skills exist, selectCanonicalRepoSkills prefers sub-skills unless root is standalone,
        // so test empty-sourcePath tombstone against a standalone root-skill repo first:
        const rootRepo = "https://github.com/acme/root-only-repo";
        fakeUpstream.setRepo(rootRepo, "main", c1, [
          {
            path: "SKILL.md",
            bytes: enc('---\nname: "root-only-skill"\ndescription: "Root"\n---\n# Root\n'),
            executable: false,
          },
        ]);
        const rootSrcAdded = await runWithFake(
          addSourceCommand({ repoUrl: rootRepo, name: "RootOnlySrc", policy: "manual" }),
        );
        // Retire root-only-skill with a DIFFERENT name & empty sourcePath, then add a new root skill at c2
        const rootSk = [...fakeNotion.skills.values()].find((s) => s.name === "root-only-skill")!;
        fakeNotion.skills.delete(rootSk.id);
        const rootEmptyTomb = fakeNotion.nextId();
        fakeNotion.skills.set(rootEmptyTomb, {
          id: rootEmptyTomb,
          name: "unrelated-legacy-stub",
          description: "empty path tombstone",
          enabled: false,
          visibility: "manual",
          profiles: ["default"],
          scenes: [],
          requiresIds: [],
          originSourceId: rootSrcAdded.source.id,
          sourcePath: "",
          customMain: false,
          revision: "rev-0",
          previewHash: "",
          lastEditedTime: fakeNotion.minuteTruncatedIso(),
        });
        await runWithFake(syncCommand({ full: true, dedupeWindowMs: 0 }));
        const rootSyncRes = await runWithFake(
          syncSourceSkillsCommand({ sourceQuery: "RootOnlySrc", updatePinned: true }),
        );
        expect(rootSyncRes.registeredSkills).toEqual(["root-only-skill"]);
        expect(rootSyncRes.skippedRetired).toEqual([]);

        // Now advance p13Repo to c2 with double-tombstone collision + upstream catching up to unified-sk overlays & Custom Main!
        fakeUpstream.setRepo(p13Repo, "main", c2, [
          {
            path: "skills/unified-sk/SKILL.md",
            bytes: enc(
              '---\nname: "unified-sk"\ndescription: "U1"\n---\n# Unified Merged Upstream v2\n',
            ),
            executable: false,
          },
          {
            path: "skills/unified-sk/refs/guide.md",
            bytes: enc("merged guide v2\n"),
            executable: false,
          },
          {
            path: "skills/old-router-dir/SKILL.md",
            bytes: enc(
              '---\nname: "renamed-at-tomb-path"\ndescription: "Same path as tombstone"\n---\n# A\n',
            ),
            executable: false,
          },
          {
            path: "skills/new-router-dir/SKILL.md",
            bytes: enc(
              '---\nname: "retired-router"\ndescription: "Same name as tombstone"\n---\n# B\n',
            ),
            executable: false,
          },
        ]);

        const p13SyncRes = await runWithFake(
          syncSourceSkillsCommand({ sourceQuery: "P13Source", updatePinned: true }),
        );
        expect(p13SyncRes.registeredSkills).toEqual([]);
        expect(p13SyncRes.skippedRetired.length).toBe(2);
        expect(
          [...fakeNotion.skills.values()].some(
            (s) => s.enabled && (s.name === "retired-router" || s.name === "renamed-at-tomb-path"),
          ),
        ).toBe(false);

        const unifiedAfter = fakeNotion.skills.get(unifiedBefore.id)!;
        expect(unifiedAfter.customMain).toBe(false);
        expect(
          [...fakeNotion.files.values()].filter((f) => f.skillId === unifiedBefore.id),
        ).toHaveLength(0);

        // [P2-1] (a) MODE=check prunes expired (>1h) unprotected repos/trees/* while keeping protected & fresh trees
        const treesRoot = nodePath.join(homeDir, "repos", "trees");
        const protectedKey = sha256Hex(`${p13Repo}@${c2}`).slice(0, 24);
        const expiredUnprotectedDir = nodePath.join(treesRoot, "deadbeef0000111122223333");
        const protectedTreeDir = nodePath.join(treesRoot, protectedKey);
        const freshUnprotectedDir = nodePath.join(treesRoot, "fresh0000000111122223333");
        for (const d of [expiredUnprotectedDir, protectedTreeDir, freshUnprotectedDir]) {
          await fsp.mkdir(d, { recursive: true });
          await fsp.writeFile(nodePath.join(d, ".ntn-tree-ready"), "ok\n", "utf8");
        }
        const twoHoursAgo = new Date(Date.now() - 2 * 3_600_000);
        await fsp.utimes(expiredUnprotectedDir, twoHoursAgo, twoHoursAgo);
        await fsp.utimes(protectedTreeDir, twoHoursAgo, twoHoursAgo);

        await runWithFake(upstreamCheckOrApplyCommand({ apply: false, includeManual: true }));
        expect(
          await fsp
            .stat(expiredUnprotectedDir)
            .then(() => true)
            .catch(() => false),
        ).toBe(false);
        expect(
          await fsp
            .stat(protectedTreeDir)
            .then(() => true)
            .catch(() => false),
        ).toBe(true);
        expect(
          await fsp
            .stat(freshUnprotectedDir)
            .then(() => true)
            .catch(() => false),
        ).toBe(true);

        // [P2-1] (b) Trailing sync-<lib8> lock contention respects remaining timeoutSec budget, maps to exit 75, AND writes fallback reportFile!
        const fallbackReportPath = nodePath.join(tmpRoot, "lock-timeout-report.json");
        const syncLockName = `sync-${TEST_LIBRARY_ID.slice(0, 8)}`;
        const lockContendedResult = await runWithFake(
          Effect.gen(function* () {
            const store = yield* StorePort;
            return yield* store.withExclusiveLock(
              syncLockName,
              upstreamCheckOrApplyCommand({
                apply: true,
                includeManual: true,
                syncLocal: true,
                timeoutSec: 0.15,
                reportFile: fallbackReportPath,
              }).pipe(Effect.result),
              5_000,
            );
          }),
        );
        expect(lockContendedResult._tag).toBe("Failure");
        if (lockContendedResult._tag === "Failure") {
          expect(classifyErrorExitCode(lockContendedResult.failure)).toBe(75);
        }
        const fallbackJson = JSON.parse(
          await fsp.readFile(fallbackReportPath, "utf8"),
        ) as UpstreamBatchReport;
        expect(fallbackJson.recommendedExitCode).toBe(75);
        expect(fallbackJson.retryableFailures).toBeGreaterThanOrEqual(1);
        expect(fallbackJson.error).toContain("Timed out waiting");
        expect(fallbackJson.checked).toBeGreaterThan(0);

        // Also verify outer upstream-<lib8> lock timeout writes fallback reportFile with exit 75!
        const outerReportPath = nodePath.join(tmpRoot, "outer-lock-report.json");
        const upstreamLockName = `upstream-${libShortHash(TEST_LIBRARY_ID)}`;
        const outerContended = await runWithFake(
          Effect.gen(function* () {
            const store = yield* StorePort;
            return yield* store.withExclusiveLock(
              upstreamLockName,
              upstreamCheckOrApplyCommand({
                apply: true,
                timeoutSec: 0.1,
                reportFile: outerReportPath,
              }).pipe(Effect.result),
              5_000,
            );
          }),
        );
        expect(outerContended._tag).toBe("Failure");
        const outerJson = JSON.parse(
          await fsp.readFile(outerReportPath, "utf8"),
        ) as UpstreamBatchReport;
        expect(outerJson.recommendedExitCode).toBe(75);
        expect(outerJson.error).toContain("Timed out waiting");
      },
    );
  });
});
