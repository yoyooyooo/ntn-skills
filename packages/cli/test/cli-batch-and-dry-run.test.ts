import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as nodePath from "node:path";
import {
  TEST_LIBRARY_ID,
  addSourceCommand,
  initLibraryCommand,
  removeInternalCachePath,
  syncCommand,
} from "@ntn-skills/core";
import { Effect } from "effect";
import { FakeUpstreamBackend } from "../../core/test/fakes.ts";
import { cleanupSandboxTrashBucket, withProcessEnvLock } from "../../core/test/preload.ts";
import { WireNotionTransportTwin } from "../../core/test/wire-notion-twin.ts";
import { normalizeCliArgvForJson, runCli } from "../src/main.ts";

let cliConsoleMutex: Promise<unknown> = Promise.resolve();

async function invokeCli(
  argv: ReadonlyArray<string>,
  coreLayer: ReturnType<WireNotionTransportTwin["makeCoreWireLayer"]>,
): Promise<{ readonly status: number; readonly stdout: string; readonly stderr: string }> {
  const prev = cliConsoleMutex;
  let release!: () => void;
  cliConsoleMutex = new Promise<void>((r) => {
    release = r;
  });
  await prev;
  const outChunks: string[] = [];
  const errChunks: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  const origWarn = console.warn;
  const origOutWrite = process.stdout.write.bind(process.stdout);
  const origErrWrite = process.stderr.write.bind(process.stderr);
  const prevExitCode = process.exitCode;
  process.exitCode = 0;

  console.log = (...args: unknown[]) => {
    outChunks.push(args.map(String).join(" "));
  };
  console.error = (...args: unknown[]) => {
    errChunks.push(args.map(String).join(" "));
  };
  console.warn = (...args: unknown[]) => {
    errChunks.push(args.map(String).join(" "));
  };
  (process.stdout as any).write = (chunk: any) => {
    outChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  };
  (process.stderr as any).write = (chunk: any) => {
    errChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  };

  try {
    await Effect.runPromise(runCli(argv, { coreLayer }));
    const status = typeof process.exitCode === "number" ? process.exitCode : 0;
    return { status, stdout: outChunks.join("\n"), stderr: errChunks.join("\n") };
  } catch (err) {
    errChunks.push(String(err));
    const status =
      typeof process.exitCode === "number" && process.exitCode !== 0 ? process.exitCode : 1;
    return { status, stdout: outChunks.join("\n"), stderr: errChunks.join("\n") };
  } finally {
    console.log = origLog;
    console.error = origErr;
    console.warn = origWarn;
    process.stdout.write = origOutWrite;
    process.stderr.write = origErrWrite;
    process.exitCode = prevExitCode;
    release();
  }
}

describe("In-process CLI surface, exit-code contracts & standalone bundle smoke", () => {
  test("1. --help & argument boundary checks execute 100% in-process (<25ms)", async () => {
    const tmp = await fsp.mkdtemp(nodePath.join(os.tmpdir(), "ntn-cli-inproc-"));
    try {
      const twin = new WireNotionTransportTwin();
      twin.seedRootPage(TEST_LIBRARY_ID);
      const layer = twin.makeCoreWireLayer({
        homeDir: nodePath.join(tmp, "home"),
        configPath: nodePath.join(tmp, "config.json"),
        fakeUpstream: new FakeUpstreamBackend(),
      });

      for (const [sub, expectedFlags] of [
        ["sync", ["--upstream", "--all", "--include-manual", "--dry-run", "--full", "--coalesce"]],
        ["export", ["--dry-run", "--spec", "--skills"]],
        ["new", ["--pending", "--exclude", "--include-symlinks", "--dry-run"]],
        ["push", ["--pending", "--exclude", "--overwrite", "--to", "--dry-run"]],
        ["pull", ["--into", "--manifest", "--save", "--prune", "--check", "--clean"]],
      ] as const) {
        const h = await invokeCli([sub, "--help"], layer);
        expect(h.status).toBe(0);
        for (const fl of expectedFlags) expect(h.stdout).toContain(fl);
        expect(h.stdout).not.toContain("--kind");
      }

      // Argument boundary checks -> exit code 2 + [ConfigError]
      for (const badArgs of [
        ["new"],
        ["new", "--pending"],
        ["new", "--pending", "--always", "--name", "foo"],
        ["new", "--adopt", "--no-adopt", tmp],
        ["new", "--always", "--manual", tmp],
        ["push"],
        ["push", "--overwrite", "--pending", tmp],
        ["push", "--overwrite", tmp, tmp],
        ["push", tmp],
        ["sync", "--all"],
        ["upstream", "check", "foo", "--all"],
        ["upstream", "apply", "foo", "--include-manual"],
      ]) {
        const r = await invokeCli(badArgs, layer);
        expect(r.status).toBe(2);
        expect(r.stderr).toContain("[ConfigError]");
      }
    } finally {
      await removeInternalCachePath(tmp).catch(() => undefined);
      await cleanupSandboxTrashBucket(tmp);
    }
  });

  test("2. end-to-end in-process CLI command matrix over WireNotionTransportTwin (human + --json + bundled skill conflicts)", async () => {
    await withProcessEnvLock(async () => {
      const tmp = await fsp.mkdtemp(nodePath.join(os.tmpdir(), "ntn-cli-matrix-"));
      const prevHome = process.env.NTN_SKILLS_HOME;
      const prevCfg = process.env.NTN_SKILLS_CONFIG;
      const prevTok = process.env.NOTION_TOKEN;
      const homeDir = nodePath.join(tmp, "home");
      const configPath = nodePath.join(tmp, "config.json");
      const expDir = nodePath.join(tmp, "agents-skills");
      const adhocDir = nodePath.join(tmp, "adhoc-export");
      process.env.NTN_SKILLS_HOME = homeDir;
      process.env.NTN_SKILLS_CONFIG = configPath;
      process.env.NOTION_TOKEN = "ntn_cli_matrix_token";

      try {
        const twin = new WireNotionTransportTwin();
        twin.seedRootPage(TEST_LIBRARY_ID);
        const fakeUpstream = new FakeUpstreamBackend();
        const enc = (s: string) => new TextEncoder().encode(s);
        fakeUpstream.setRepo(
          "https://github.com/acme/cli-suite-skills",
          "main",
          "1111111111111111111111111111111111111111",
          [
            {
              path: "skills/up-alpha/SKILL.md",
              bytes: enc(
                '---\nname: "up-alpha"\ndescription: "Upstream alpha"\n---\n# Up Alpha v1\n',
              ),
              executable: false,
            },
          ],
        );
        const layer = twin.makeCoreWireLayer({ homeDir, configPath, fakeUpstream });

        // 1) init (--json) + doctor
        const rInit = await invokeCli(
          ["init", "--root", TEST_LIBRARY_ID, "--export", expDir, "--no-seed-self", "--json"],
          layer,
        );
        expect(rInit.status).toBe(0);
        expect(JSON.parse(rInit.stdout).libraryId).toBe(TEST_LIBRARY_ID);

        const rDoc = await invokeCli(["doctor"], layer);
        expect(rDoc.status).toBe(0);
        expect(rDoc.stdout).toContain("ntn-skills doctor: OK");

        // 2) skill (--path, --install, foreign conflict protection, --force, --uninstall)
        const skDest = nodePath.join(tmp, "bundled-dest");
        await fsp.mkdir(skDest, { recursive: true });
        const rSkPath = await invokeCli(["skill", "--path"], layer);
        expect(rSkPath.status).toBe(0);
        expect(rSkPath.stdout).toContain("SKILL.md");

        const rSkInst = await invokeCli(["skill", "--install", "--dest", skDest, "--json"], layer);
        expect(rSkInst.status).toBe(0);
        expect(JSON.parse(rSkInst.stdout).status).toBe("installed");

        const rSkUninst = await invokeCli(["skill", "--uninstall", "--dest", skDest], layer);
        expect(rSkUninst.status).toBe(0);

        // Foreign directory at bundled target blocks without --force, yields exit code 2
        await fsp.mkdir(nodePath.join(skDest, "ntn-skills"), { recursive: true });
        await fsp.writeFile(nodePath.join(skDest, "ntn-skills/README.md"), "user-owned", "utf8");
        const rSkConflict = await invokeCli(["skill", "--install", "--dest", skDest], layer);
        expect(rSkConflict.status).toBe(2);
        expect(rSkConflict.stderr).toContain("[ConflictError]");

        const rSkForce = await invokeCli(
          ["skill", "--install", "--dest", skDest, "--force"],
          layer,
        );
        expect(rSkForce.status).toBe(0);

        // 3) new (dry-run + single + batch) -> set -> find -> info (hit + miss) -> load (--path-only + full)
        const nativeDir = nodePath.join(tmp, "native-one");
        const nativeTwo = nodePath.join(tmp, "native-two");
        await fsp.mkdir(nativeDir, { recursive: true });
        await fsp.mkdir(nativeTwo, { recursive: true });
        await fsp.writeFile(
          nodePath.join(nativeDir, "SKILL.md"),
          '---\nname: "native-one"\ndescription: "Native one skill"\n---\n# Native One\nRun LegacyTool.\n',
          "utf8",
        );
        await fsp.writeFile(
          nodePath.join(nativeTwo, "SKILL.md"),
          '---\nname: "native-two"\ndescription: "Native two skill"\n---\n# Native Two\n',
          "utf8",
        );

        const rNewDry = await invokeCli(
          ["new", nativeDir, nativeTwo, "--discoverable", "--dry-run"],
          layer,
        );
        expect(rNewDry.status).toBe(0);
        expect(rNewDry.stdout).toContain("[dry-run]");

        const rNew1 = await invokeCli(
          ["new", nativeDir, "--always", "--scenes", "ops", "--no-adopt"],
          layer,
        );
        expect(rNew1.status).toBe(0);
        expect(rNew1.stdout).toContain("Created native skill 'native-one'");

        const rNew2 = await invokeCli(
          ["new", nativeTwo, "--manual", "--no-adopt", "--json"],
          layer,
        );
        expect(rNew2.status).toBe(0);
        expect(JSON.parse(rNew2.stdout).name).toBe("native-two");

        const rSet = await invokeCli(
          [
            "set",
            "native-one",
            "--description",
            "Pinned custom desc",
            "--patch",
            '@replace "LegacyTool" => "ModernTool"',
            "--add-scene",
            "ci",
          ],
          layer,
        );
        expect(rSet.status).toBe(0);
        expect(rSet.stdout).toContain("native-one");

        const rFind = await invokeCli(["find", "native", "--visibility", "always"], layer);
        expect(rFind.status).toBe(0);
        expect(rFind.stdout).toContain("[always] native-one");
        expect(rFind.stdout).not.toContain("{router}");

        const rInfoOk = await invokeCli(["info", "native-one"], layer);
        expect(rInfoOk.status).toBe(0);
        expect(rInfoOk.stdout).toContain("Custom Desc:    true");
        expect(rInfoOk.stdout).toContain("By-Name Path:");
        expect(rInfoOk.stdout).not.toContain("Kind:");

        const rInfoMiss = await invokeCli(["info", "no-such-skill"], layer);
        expect(rInfoMiss.status).toBe(2);

        // info --no-materialize keeps manual skill unmaterialized; plain `info` auto-materializes by default!
        const rInfoNoMat = await invokeCli(["info", "native-two", "--no-materialize"], layer);
        expect(rInfoNoMat.status).toBe(0);
        expect(rInfoNoMat.stdout).toContain("(not materialized");

        const rInfoAutoMat = await invokeCli(["info", "native-two"], layer);
        expect(rInfoAutoMat.status).toBe(0);
        expect(rInfoAutoMat.stdout).toContain("By-Name Path:");
        expect(rInfoAutoMat.stdout).not.toContain("(not materialized");

        const rInfoPath = await invokeCli(["info", "native-two", "--path"], layer);
        expect(rInfoPath.status).toBe(0);
        expect(rInfoPath.stdout.trim()).toContain("by-name/native-two");

        const rLoadPath = await invokeCli(["load", "native-two", "--path-only"], layer);
        expect(rLoadPath.status).toBe(0);
        expect(rLoadPath.stdout.trim()).toContain("by-name/native-two");
        expect(rInfoPath.stdout.trim()).toBe(rLoadPath.stdout.trim());

        const rLoadFull = await invokeCli(["load", "native-two"], layer);
        expect(rLoadFull.status).toBe(0);
        expect(rLoadFull.stdout).toContain("# Native Two");

        // 4) sync (--dry-run, --coalesce, --full) + export (--dry-run, --to --skills) + status + telemetry
        expect((await invokeCli(["sync", "--dry-run"], layer)).status).toBe(0);
        expect((await invokeCli(["sync", "--coalesce"], layer)).status).toBe(0);
        expect(
          (
            await invokeCli(
              ["export", "--to", adhocDir, "--skills", "native-one,native-two", "--dry-run"],
              layer,
            )
          ).status,
        ).toBe(0);
        const rExpLive = await invokeCli(
          ["export", "--to", adhocDir, "--skills", "native-one,native-two"],
          layer,
        );
        expect(rExpLive.status).toBe(0);

        const rStatus = await invokeCli(["status"], layer);
        expect(rStatus.status).toBe(0);
        expect(rStatus.stdout).toContain("always=1");
        expect(rStatus.stdout).not.toContain("routers=");

        const rTel = await invokeCli(["telemetry", "--hours", "12", "--json"], layer);
        expect(rTel.status).toBe(0);
        expect(JSON.parse(rTel.stdout).windowHours).toBe(12);

        // 5) edit -> work list -> diff -> push --dry-run -> push -> edit -> abort -> work clean -> pull --clean
        const rEdit = await invokeCli(["edit", "native-two", "--json"], layer);
        expect(rEdit.status).toBe(0);
        const editWorkdir = JSON.parse(rEdit.stdout).workdir as string;
        await fsp.writeFile(
          nodePath.join(editWorkdir, "SKILL.md"),
          '---\nname: "native-two"\ndescription: "Native two v2"\n---\n# Native Two Updated\n',
          "utf8",
        );
        expect((await invokeCli(["work", "list"], layer)).stdout).toContain("native-two");
        expect((await invokeCli(["diff", editWorkdir, "--remote"], layer)).status).toBe(0);
        expect((await invokeCli(["push", editWorkdir, "--dry-run"], layer)).status).toBe(0);
        expect((await invokeCli(["push", editWorkdir], layer)).status).toBe(0);

        const rEdit2 = await invokeCli(["edit", "native-two", "--json"], layer);
        const editWorkdir2 = JSON.parse(rEdit2.stdout).workdir as string;
        expect((await invokeCli(["abort", editWorkdir2], layer)).status).toBe(0);
        expect((await invokeCli(["work", "clean", "--days", "0"], layer)).status).toBe(0);

        const cleanPullDir = nodePath.join(tmp, "clean-pulled");
        expect(
          (await invokeCli(["pull", "native-two", cleanPullDir, "--clean"], layer)).status,
        ).toBe(0);

        // 6) source add / list / set / sync + upstream check / apply + reset-overlay + detach + rm + schedule export
        const rSrcAdd = await invokeCli(
          [
            "source",
            "add",
            "https://github.com/acme/cli-suite-skills",
            "--name",
            "cli-suite-skills",
            "--discoverable",
            "--scenes",
            "ops",
          ],
          layer,
        );
        expect(rSrcAdd.status).toBe(0);
        expect((await invokeCli(["source", "list"], layer)).stdout).toContain("cli-suite-skills");
        expect(
          (
            await invokeCli(
              [
                "source",
                "set",
                "cli-suite-skills",
                "--policy",
                "track",
                "--root",
                "skills, plugins/extra/",
              ],
              layer,
            )
          ).status,
        ).toBe(0);
        const rSrcListWithRoot = await invokeCli(["source", "list"], layer);
        expect(rSrcListWithRoot.stdout).toContain("root=skills,plugins/extra");
        const rSrcInfo = await invokeCli(["source", "info", "cli-suite-skills"], layer);
        expect(rSrcInfo.status).toBe(0);
        expect(rSrcInfo.stdout).toContain("Root Prefix:    skills,plugins/extra");
        const rSrcClearRoot = await invokeCli(
          ["source", "set", "cli-suite-skills", "--root", ""],
          layer,
        );
        expect(rSrcClearRoot.status).toBe(0);
        const rSrcInfoCleared = await invokeCli(
          ["source", "info", "cli-suite-skills", "--json"],
          layer,
        );
        expect(JSON.parse(rSrcInfoCleared.stdout).rootPrefix).toBe("");
        expect(
          (await invokeCli(["source", "sync", "cli-suite-skills", "--prune", "--dry-run"], layer))
            .status,
        ).toBe(0);
        expect(
          (await invokeCli(["source", "sync", "cli-suite-skills", "--prune"], layer)).status,
        ).toBe(0);
        const rFindBySrc = await invokeCli(["find", "--source", "cli-suite-skills"], layer);
        expect(rFindBySrc.status).toBe(0);
        expect(rFindBySrc.stdout).toContain("up-alpha [src:cli-suite-skills]");
        const rInfoScoped = await invokeCli(["info", "cli-suite-skills/up-alpha"], layer);
        expect(rInfoScoped.status).toBe(0);
        expect(rInfoScoped.stdout).toContain("Source:         cli-suite-skills (cli-suite-skills)");
        expect(rInfoScoped.stdout).toContain("By-Name Path:");
        expect(rInfoScoped.stdout).toContain("By-Source Path:");
        const rInfoScopedJson = await invokeCli(
          ["info", "cli-suite-skills/up-alpha", "--json"],
          layer,
        );
        expect(rInfoScopedJson.status).toBe(0);
        const parsedScopedInfo = JSON.parse(rInfoScopedJson.stdout);
        expect(parsedScopedInfo.byNamePath).toContain(nodePath.join("by-name", "up-alpha"));
        expect(parsedScopedInfo.bySourcePath).toContain(
          nodePath.join("by-source", "cli-suite-skills", "up-alpha"),
        );

        // pack: single-skill .zip, directory output .tar.gz (--path-only), and --json metadata
        const packOutDir = nodePath.join(tmp, "packed-out");
        await fsp.mkdir(packOutDir, { recursive: true });
        const zipOutPath = nodePath.join(packOutDir, "native-one.zip");
        const rPackZip = await invokeCli(["pack", "native-one", "-o", zipOutPath], layer);
        expect(rPackZip.status).toBe(0);
        expect(rPackZip.stdout).toContain("Packed 'native-one'");
        expect((await fsp.stat(zipOutPath)).size).toBeGreaterThan(60);

        const rPackTgzPath = await invokeCli(
          ["pack", "cli-suite-skills/up-alpha", "-o", packOutDir, "--format", "tgz", "--path-only"],
          layer,
        );
        expect(rPackTgzPath.status).toBe(0);
        expect(rPackTgzPath.stdout.trim()).toBe(nodePath.join(packOutDir, "up-alpha.tar.gz"));
        expect((await fsp.stat(rPackTgzPath.stdout.trim())).size).toBeGreaterThan(60);

        // Cross-profile CLI surfaces: source add --profiles company, find --profile / --all-profiles, info / load / pack fallback
        expect(
          (
            await invokeCli(
              [
                "init",
                "--root",
                TEST_LIBRARY_ID,
                "--profile",
                "default,pro",
                "--no-default-exports",
                "--no-seed-self",
              ],
              layer,
            )
          ).status,
        ).toBe(0);
        fakeUpstream.setRepo(
          "https://git.example.com/acme/team-docs.git",
          "master",
          "4444444444444444444444444444444444444444",
          [
            {
              path: "skills/infra-deploy/SKILL.md",
              bytes: enc(
                '---\nname: "infra-deploy"\ndescription: "Company deploy skill"\n---\n# Infra Deploy CLI\n',
              ),
              executable: false,
            },
          ],
        );
        const rAddCompany = await invokeCli(
          [
            "source",
            "add",
            "https://git.example.com/acme/team-docs.git",
            "--name",
            "team-docs",
            "--profiles",
            "company",
          ],
          layer,
        );
        expect(rAddCompany.status).toBe(0);
        // Omitting --ref auto-detected `master`, and omitting --visibility emitted the manual visibility Tip!
        expect(rAddCompany.stdout).toContain("(ref=master)");
        expect(rAddCompany.stdout).toContain("Tip: Skills default to visibility=manual");
        expect(
          (
            await invokeCli(
              [
                "source",
                "add",
                "https://git.example.com/acme/conflict-vis.git",
                "--always",
                "--manual",
              ],
              layer,
            )
          ).status,
        ).toBe(2);
        expect(
          (await invokeCli(["source", "sync", "team-docs", "--discoverable", "--manual"], layer))
            .status,
        ).toBe(2);
        const rSourceSyncVis = await invokeCli(
          ["source", "sync", "team-docs", "--discoverable", "--dry-run"],
          layer,
        );
        expect(rSourceSyncVis.status).toBe(0);

        // Make off-profile `team-docs` (profiles=["company"]) unreachable on this host (profiles=["default","pro"]):
        // `sync --upstream --all` soft-skips with exit 0 instead of failing with exit 75!
        fakeUpstream.commits.delete("https://git.example.com/acme/team-docs.git@master");
        const rSyncUpOffProf = await invokeCli(["sync", "--upstream", "--all"], layer);
        expect(rSyncUpOffProf.status).toBe(0);
        expect(rSyncUpOffProf.stdout).toContain("skippedOffProfile=1");
        expect(rSyncUpOffProf.stdout).toContain("[skipped_unreachable_off_profile_source]");
        // Restore `team-docs` commit map for downstream assertions
        fakeUpstream.commits.set(
          "https://git.example.com/acme/team-docs.git@master",
          "4444444444444444444444444444444444444444",
        );

        expect((await invokeCli(["find", "infra-deploy"], layer)).stdout).toContain(
          "No matching skills",
        );
        expect(
          (await invokeCli(["find", "infra-deploy", "--profile", "company"], layer)).stdout,
        ).toContain("infra-deploy");
        expect(
          (await invokeCli(["find", "infra-deploy", "--all-profiles"], layer)).stdout,
        ).toContain("infra-deploy");
        expect(
          (
            await invokeCli(
              ["find", "infra-deploy", "--profile", "company", "--all-profiles"],
              layer,
            )
          ).status,
        ).toBe(2);
        const rInfoCompanyNoMat = await invokeCli(
          ["info", "infra-deploy", "--no-materialize"],
          layer,
        );
        expect(rInfoCompanyNoMat.status).toBe(0);
        expect(rInfoCompanyNoMat.stdout).toContain("Profiles:       company");
        const rInfoCompanyMat = await invokeCli(["info", "infra-deploy", "--path"], layer);
        expect(rInfoCompanyMat.status).toBe(0);
        expect(rInfoCompanyMat.stdout.trim().length).toBeGreaterThan(10);
        const rLoadCompany = await invokeCli(["load", "infra-deploy", "--path-only"], layer);
        expect(rLoadCompany.status).toBe(0);
        const rPackCompany = await invokeCli(
          ["pack", "infra-deploy", "-o", packOutDir, "--path-only"],
          layer,
        );
        expect(rPackCompany.status).toBe(0);
        expect(
          (await invokeCli(["source", "sync", "team-docs", "--profiles", "company"], layer)).status,
        ).toBe(0);

        // CLI migrate --pr (--dry-run & live + no-diff) and attach --rm-from-repo (--dry-run & live) human output
        const cliBare = nodePath.join(tmp, "cli-pr-bare.git");
        const cliWork = nodePath.join(tmp, "cli-pr-work");
        const cliOldRepo = nodePath.join(tmp, "cli-old-repo");
        await fsp.mkdir(cliBare, { recursive: true });
        await fsp.mkdir(cliWork, { recursive: true });
        await fsp.mkdir(nodePath.join(cliOldRepo, "skills", "up-alpha"), { recursive: true });
        await fsp.writeFile(
          nodePath.join(cliOldRepo, "skills", "up-alpha", "SKILL.md"),
          "# old\n",
          "utf8",
        );
        const gitEnv = {
          ...process.env,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "t@e.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "t@e.com",
        };
        spawnSync("git", ["init", "--bare", "-q", "-b", "main"], { cwd: cliBare, env: gitEnv });
        spawnSync("git", ["init", "-q", "-b", "main"], { cwd: cliWork, env: gitEnv });
        spawnSync("git", ["config", "user.name", "Test"], { cwd: cliWork, env: gitEnv });
        spawnSync("git", ["config", "user.email", "t@e.com"], { cwd: cliWork, env: gitEnv });
        spawnSync("git", ["config", "commit.gpgsign", "false"], { cwd: cliWork, env: gitEnv });
        spawnSync("git", ["remote", "add", "origin", `file://${cliBare}`], {
          cwd: cliWork,
          env: gitEnv,
        });
        await fsp.writeFile(nodePath.join(cliWork, "README.md"), "# init\n", "utf8");
        spawnSync("git", ["add", "README.md"], { cwd: cliWork, env: gitEnv });
        spawnSync("git", ["commit", "-q", "-m", "init"], { cwd: cliWork, env: gitEnv });
        spawnSync("git", ["push", "-q", "origin", "main"], { cwd: cliWork, env: gitEnv });

        const cliFakeGh = nodePath.join(tmp, "cli-fake-gh");
        await fsp.writeFile(
          cliFakeGh,
          '#!/usr/bin/env bash\necho "https://github.com/acme/cli-pr/pull/7"\n',
          { encoding: "utf8", mode: 0o755 },
        );
        const prevGh = process.env.NTN_SKILLS_GH_BIN;
        process.env.NTN_SKILLS_GH_BIN = cliFakeGh;
        try {
          const rPrDry = await invokeCli(
            [
              "migrate",
              "native-one",
              "--to-repo",
              cliWork,
              "--pr",
              "--base",
              "main",
              "--branch",
              "feat/cli-pr-dry",
              "--dry-run",
            ],
            layer,
          );
          expect(rPrDry.status).toBe(0);
          expect(rPrDry.stdout).toContain("[dry-run] Migrate PR preview");

          const rPrLive = await invokeCli(
            [
              "migrate",
              "native-one",
              "--to-repo",
              cliWork,
              "--source",
              "cli-pr-src",
              "--pr",
              "--base",
              "main",
              "--branch",
              "feat/cli-pr-live",
            ],
            layer,
          );
          expect(rPrLive.status).toBe(0);
          expect(rPrLive.stdout).toContain(
            "Opened PR for 1 skill(s) -> https://github.com/acme/cli-pr/pull/7",
          );
          expect(rPrLive.stdout).toContain(
            "Next (after PR merges into main): ntn-skills attach native-one",
          );

          const prSha = spawnSync("git", ["rev-parse", "refs/heads/feat/cli-pr-live"], {
            cwd: cliBare,
            encoding: "utf8",
          }).stdout.trim();
          spawnSync("git", ["update-ref", "refs/heads/main", prSha], {
            cwd: cliBare,
            env: gitEnv,
          });
          const rPrNoop = await invokeCli(
            [
              "graduate",
              "native-one",
              "--to-repo",
              cliWork,
              "--pr",
              "--base",
              "main",
              "--branch",
              "feat/cli-pr-noop",
            ],
            layer,
          );
          expect(rPrNoop.status).toBe(0);
          expect(rPrNoop.stdout).toContain("Already up to date with origin/main");
        } finally {
          if (prevGh === undefined) Reflect.deleteProperty(process.env, "NTN_SKILLS_GH_BIN");
          else process.env.NTN_SKILLS_GH_BIN = prevGh;
        }

        spawnSync("git", ["init", "-q", "-b", "main"], { cwd: cliOldRepo, env: gitEnv });
        spawnSync("git", ["remote", "add", "origin", "https://github.com/acme/cli-suite-skills"], {
          cwd: cliOldRepo,
          env: gitEnv,
        });
        const rAttachDry = await invokeCli(
          [
            "attach",
            "up-alpha",
            "--source",
            "team-docs",
            "--path",
            "skills/infra-deploy",
            "--rm-from-repo",
            cliOldRepo,
            "--dry-run",
          ],
          layer,
        );
        expect(rAttachDry.status).toBe(0);
        expect(rAttachDry.stdout).toContain("[dry-run] Attach preview");

        expect((await invokeCli(["upstream", "check"], layer)).status).toBe(0);
        expect((await invokeCli(["upstream", "check", "--all"], layer)).status).toBe(0);
        expect((await invokeCli(["upstream", "check", "--include-manual"], layer)).status).toBe(0);

        fakeUpstream.setRepo(
          "https://github.com/acme/cli-suite-skills",
          "main",
          "2222222222222222222222222222222222222222",
          [
            {
              path: "skills/up-alpha/SKILL.md",
              bytes: enc(
                '---\nname: "up-alpha"\ndescription: "Upstream alpha"\n---\n# Up Alpha v2\n',
              ),
              executable: false,
            },
          ],
        );
        const rOneShotDry = await invokeCli(["sync", "--upstream", "--all", "--dry-run"], layer);
        expect(rOneShotDry.status).toBe(0);
        expect(rOneShotDry.stdout).toContain("Upstream dry-run");
        expect(rOneShotDry.stdout).toContain("[dry-run] Sync preview");

        const rOneShotJson = await invokeCli(["sync", "--upstream", "--all", "--json"], layer);
        expect(rOneShotJson.status).toBe(0);
        const parsedOneShot = JSON.parse(rOneShotJson.stdout);
        expect(parsedOneShot.upstream.applied).toBeGreaterThanOrEqual(1);
        expect(parsedOneShot.catalogCount).toBeGreaterThanOrEqual(1);

        const rApplySyncIdem = await invokeCli(["upstream", "apply", "--all", "--sync"], layer);
        expect(rApplySyncIdem.status).toBe(0);
        expect(rApplySyncIdem.stdout).toContain("Synced ");

        expect((await invokeCli(["reset-overlay", "up-alpha"], layer)).status).toBe(0);
        expect((await invokeCli(["detach", "up-alpha"], layer)).status).toBe(0);
        expect((await invokeCli(["rm", "native-two", "--dry-run"], layer)).status).toBe(0);
        expect((await invokeCli(["rm", "native-two"], layer)).status).toBe(0);
        const rRmArch = await invokeCli(["rm", "native-two", "--archive"], layer);
        expect(rRmArch.status).toBe(0);
        expect(rRmArch.stdout).toContain("notion=archived");

        const daguAllCli = await invokeCli(["schedule", "export", "dagu"], layer);
        expect(daguAllCli.status).toBe(0);
        expect(daguAllCli.stdout).toContain('ALL_SOURCES: "true"');
        expect(daguAllCli.stdout).toContain('MAX_SOURCES: "0"');
        expect(daguAllCli.stdout).toContain("timeout_sec: 1200");

        const daguTrackCli = await invokeCli(["schedule", "export", "dagu", "--track-only"], layer);
        expect(daguTrackCli.status).toBe(0);
        expect(daguTrackCli.stdout).toContain('ALL_SOURCES: "false"');
        expect(daguTrackCli.stdout).toContain('MAX_SOURCES: "10"');

        const ghaAllCli = await invokeCli(["schedule", "export", "github-actions"], layer);
        expect(ghaAllCli.status).toBe(0);
        expect(ghaAllCli.stdout).toContain("upstream apply --all");
        expect(ghaAllCli.stdout).not.toContain("--max-sources");

        const ghaTrackCli = await invokeCli(
          ["schedule", "export", "github-actions", "--track-only"],
          layer,
        );
        expect(ghaTrackCli.status).toBe(0);
        expect(ghaTrackCli.stdout).toContain("--max-sources 10");

        expect((await invokeCli(["schedule", "export", "crontab"], layer)).status).toBe(0);
        expect(
          (await invokeCli(["upstream", "apply", "--all", "--full", "--sync"], layer)).status,
        ).toBe(0);
        expect((await invokeCli(["schedule", "run", "upstream", "--all"], layer)).status).toBe(0);
      } finally {
        if (prevHome === undefined) Reflect.deleteProperty(process.env, "NTN_SKILLS_HOME");
        else process.env.NTN_SKILLS_HOME = prevHome;
        if (prevCfg === undefined) Reflect.deleteProperty(process.env, "NTN_SKILLS_CONFIG");
        else process.env.NTN_SKILLS_CONFIG = prevCfg;
        if (prevTok === undefined) Reflect.deleteProperty(process.env, "NOTION_TOKEN");
        else process.env.NOTION_TOKEN = prevTok;
        await removeInternalCachePath(tmp).catch(() => undefined);
        await cleanupSandboxTrashBucket(tmp);
      }
    });
  });

  test("3. Batch 2 lifecycle UX: export collision triage, push --overwrite --adopt, multi-source duplicate guard, --json structured errors, skill-name workdirs, stderr hints & offline status/doctor", async () => {
    await withProcessEnvLock(async () => {
      const tmp = await fsp.mkdtemp(nodePath.join(os.tmpdir(), "ntn-cli-batch2-"));
      const prevHome = process.env.NTN_SKILLS_HOME;
      const prevCfg = process.env.NTN_SKILLS_CONFIG;
      const prevTok = process.env.NOTION_TOKEN;
      const homeDir = nodePath.join(tmp, "home");
      const configPath = nodePath.join(tmp, "config.json");
      const expDir = nodePath.join(tmp, "agents-skills");
      const copyExpDir = nodePath.join(tmp, "box-workflows");
      process.env.NTN_SKILLS_HOME = homeDir;
      process.env.NTN_SKILLS_CONFIG = configPath;
      process.env.NOTION_TOKEN = "ntn_cli_batch2_token";

      try {
        const twin = new WireNotionTransportTwin();
        twin.seedRootPage(TEST_LIBRARY_ID);
        const fakeUpstream = new FakeUpstreamBackend();
        const enc = (s: string) => new TextEncoder().encode(s);
        fakeUpstream.setRepo(
          "https://github.com/acme/source-alpha",
          "main",
          "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          [
            {
              path: "skills/shared-linter/SKILL.md",
              bytes: enc(
                '---\nname: "shared-linter"\ndescription: "Alpha linter"\n---\n# Alpha Linter\n',
              ),
              executable: false,
            },
            {
              path: "skills/third-party-helper/SKILL.md",
              bytes: enc(
                '---\nname: "third-party-helper"\ndescription: "Helper"\n---\n# Helper v1\n',
              ),
              executable: false,
            },
          ],
        );
        fakeUpstream.setRepo(
          "https://github.com/acme/source-beta",
          "main",
          "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
          [
            {
              path: "skills/shared-linter/SKILL.md",
              bytes: enc(
                '---\nname: "shared-linter"\ndescription: "Beta linter"\n---\n# Beta Linter\n',
              ),
              executable: false,
            },
          ],
        );
        const layer = twin.makeCoreWireLayer({ homeDir, configPath, fakeUpstream });

        expect(
          (
            await invokeCli(
              [
                "init",
                "--root",
                TEST_LIBRARY_ID,
                "--export",
                `${expDir},${copyExpDir}:copy`,
                "--profile",
                "default",
                "--no-seed-self",
              ],
              layer,
            )
          ).status,
        ).toBe(0);

        // 2.3: --json structured error on missing skill in `info` -> exit 2 + JSON on stdout
        const missJson = await invokeCli(["info", "ghost-skill", "--json"], layer);
        expect(missJson.status).toBe(2);
        const parsedMiss = JSON.parse(missJson.stdout);
        expect(parsedMiss.ok).toBe(false);
        expect(parsedMiss.error.tag).toBe("NotFoundError");
        expect(parsedMiss.error.exitCode).toBe(2);
        expect(Array.isArray(parsedMiss.error.hints)).toBe(true);

        // Seed native skill `ops-runner` (always) + inactive-profile skill `vault-only` (profile=ops-team)
        const opsSrc = nodePath.join(tmp, "src-ops-runner");
        const vaultSrc = nodePath.join(tmp, "src-vault-only");
        await fsp.mkdir(opsSrc, { recursive: true });
        await fsp.mkdir(vaultSrc, { recursive: true });
        await fsp.writeFile(
          nodePath.join(opsSrc, "SKILL.md"),
          '---\nname: "ops-runner"\ndescription: "Ops runner v1"\n---\n# Ops Runner v1\n',
          "utf8",
        );
        await fsp.writeFile(
          nodePath.join(vaultSrc, "SKILL.md"),
          '---\nname: "vault-only"\ndescription: "Ops team only"\n---\n# Vault Only\n',
          "utf8",
        );
        const newSingleJson = await invokeCli(
          ["new", opsSrc, "--always", "--no-adopt", "--json"],
          layer,
        );
        expect(newSingleJson.status).toBe(0);
        const parsedNewSingle = JSON.parse(newSingleJson.stdout);
        expect(parsedNewSingle.ok).toBe(true);
        expect(parsedNewSingle.name).toBe("ops-runner");
        expect(parsedNewSingle.created).toHaveLength(1);

        expect(
          (
            await invokeCli(
              ["new", vaultSrc, "--discoverable", "--profiles", "ops-team", "--no-adopt"],
              layer,
            )
          ).status,
        ).toBe(0);

        // 2.5: `find` 0 matches in active profile -> offline cross-profile hint on stderr, valid JSON [] on stdout
        const findCrossJson = await invokeCli(["find", "vault-only", "--json"], layer);
        expect(findCrossJson.status).toBe(0);
        expect(JSON.parse(findCrossJson.stdout)).toEqual([]);
        expect(findCrossJson.stderr).toContain("--profile ops-team");
        expect(findCrossJson.stderr).toContain("--all-profiles");

        // 2.1: Export-root 3-way split (colliding plain dir, brand-new dir, broken managed link) + push --overwrite --adopt self-heal
        await fsp.unlink(nodePath.join(expDir, "ops-runner"));
        await fsp.mkdir(nodePath.join(expDir, "ops-runner"), { recursive: true });
        await fsp.writeFile(
          nodePath.join(expDir, "ops-runner", "SKILL.md"),
          '---\nname: "ops-runner"\ndescription: "Ops runner rescued"\n---\n# Ops Runner Rescued\n',
          "utf8",
        );
        await fsp.mkdir(nodePath.join(expDir, "brand-new-local"), { recursive: true });
        await fsp.writeFile(
          nodePath.join(expDir, "brand-new-local", "SKILL.md"),
          '---\nname: "brand-new-local"\ndescription: "New"\n---\n# New\n',
          "utf8",
        );
        await fsp.symlink(
          nodePath.join(tmp, "external-missing-target"),
          nodePath.join(expDir, "external-dead"),
        );

        const syncPending = await invokeCli(["sync", "--full", "--json"], layer);
        expect(syncPending.status).toBe(0);
        const parsedSync = JSON.parse(syncPending.stdout);
        expect(parsedSync.localPending.unmanagedNewSkills.map((u: any) => u.name)).toEqual([
          "brand-new-local",
        ]);
        expect(parsedSync.localPending.unmanagedLocalSkills.map((u: any) => u.name)).toEqual([
          "brand-new-local",
        ]);
        expect(
          parsedSync.localPending.danglingLinks.some((d: any) => d.name === "external-dead"),
        ).toBe(true);
        expect(
          parsedSync.localPending.collidingExportDirs.some(
            (c: any) => c.name === "ops-runner" && c.rescueCommand.includes("--overwrite --adopt"),
          ),
        ).toBe(true);
        expect(
          parsedSync.warnings.some((w: string) => w.includes("migrate via 'ntn-skills new'")),
        ).toBe(false);

        // Broken managed store link detected by doctor as FAIL!
        await fsp.symlink(
          nodePath.join(homeDir, "store", "dead-pkg"),
          nodePath.join(expDir, "broken-managed"),
        );
        const docBroken = await invokeCli(["doctor", "--json"], layer);
        expect(docBroken.status).toBe(1);
        expect(
          JSON.parse(docBroken.stdout).checks.some(
            (c: any) => c.name.startsWith("export:") && c.status === "fail",
          ),
        ).toBe(true);
        await fsp.unlink(nodePath.join(expDir, "external-dead"));
        await fsp.unlink(nodePath.join(expDir, "broken-managed"));

        // Self-heal colliding dir inside configured export root via `push <dir> --to ops-runner --overwrite` (default adopt=true!)
        const pushHeal = await invokeCli(
          [
            "push",
            nodePath.join(expDir, "ops-runner"),
            "--to",
            "ops-runner",
            "--overwrite",
            "--json",
          ],
          layer,
        );
        expect(pushHeal.status).toBe(0);
        const parsedHeal = JSON.parse(pushHeal.stdout);
        expect(parsedHeal.adoptedSourceDir).toBe(true);
        expect(parsedHeal.exportedAtSourcePath).toBe(true);
        expect((await fsp.lstat(nodePath.join(expDir, "ops-runner"))).isSymbolicLink()).toBe(true);
        await removeInternalCachePath(nodePath.join(expDir, "brand-new-local"));

        // 2.2: Multi-source duplicate active skill name (`source-alpha/shared-linter` vs `source-beta/shared-linter`)
        expect(
          (
            await invokeCli(
              [
                "source",
                "add",
                "https://github.com/acme/source-alpha",
                "--name",
                "source-alpha",
                "--always",
              ],
              layer,
            )
          ).status,
        ).toBe(0);
        // Force second source with colliding active skill via Notion table row + sync
        const addBeta = await invokeCli(
          [
            "source",
            "add",
            "https://github.com/acme/source-beta",
            "--name",
            "source-beta",
            "--always",
          ],
          layer,
        );
        expect(addBeta.status).toBe(0);
        // Register colliding skill under source-beta in Notion twin so both sources have active `shared-linter`
        const catBeforeDup = JSON.parse(
          await fsp.readFile(nodePath.join(homeDir, "catalog.json"), "utf8"),
        );
        const libSnap = catBeforeDup.libraries[TEST_LIBRARY_ID];
        const betaSrcId = (Object.values(libSnap.sources) as any[]).find(
          (s) => s.name === "source-beta",
        ).id as string;
        const alphaLinter = (Object.values(libSnap.skills) as any[]).find(
          (s) => s.name === "shared-linter",
        );
        const cfgRaw = JSON.parse(await fsp.readFile(configPath, "utf8"));
        const skillsDs = cfgRaw.libraries[TEST_LIBRARY_ID].skills_ds as string;
        const seedRes = await twin.fetchImpl("https://api.notion.com/v1/pages", {
          method: "POST",
          headers: {
            authorization: "Bearer ntn_cli_batch2_token",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            parent: { type: "data_source_id", data_source_id: skillsDs },
            properties: {
              Name: { type: "title", title: [{ text: { content: "shared-linter" } }] },
              Description: { type: "rich_text", rich_text: [{ text: { content: "Beta linter" } }] },
              Enabled: { type: "checkbox", checkbox: true },
              Status: { type: "select", select: { name: "active" } },
              Visibility: { type: "select", select: { name: "always" } },
              Profiles: { type: "multi_select", multi_select: [{ name: "default" }] },
              Origin: { type: "relation", relation: [{ id: betaSrcId }] },
              "Source Path": {
                type: "rich_text",
                rich_text: [{ text: { content: "skills/shared-linter" } }],
              },
              "Custom Main": { type: "checkbox", checkbox: false },
              Revision: { type: "rich_text", rich_text: [{ text: { content: "rev-beta-1" } }] },
            },
            children: [
              {
                object: "block",
                type: "heading_1",
                heading_1: { rich_text: [{ type: "text", text: { content: "Beta Linter" } }] },
              },
            ],
          }),
        });
        expect(seedRes.status).toBe(200);
        expect(alphaLinter).toBeTruthy();
        const syncDup = await invokeCli(["sync", "--full", "--json"], layer);
        expect(syncDup.status).toBe(0);
        const syncDupParsed = JSON.parse(syncDup.stdout);
        expect(
          syncDupParsed.warnings.some(
            (w: string) =>
              w.includes("source-alpha/shared-linter") &&
              w.includes("source-beta/shared-linter") &&
              w.includes("ntn-skills rm"),
          ),
        ).toBe(true);
        // Bare `by-name/shared-linter` MUST be skipped, while `by-source/<src>/shared-linter` exist!
        expect(
          await fsp
            .lstat(nodePath.join(homeDir, "by-name", "shared-linter"))
            .then(() => true)
            .catch(() => false),
        ).toBe(false);
        expect(
          (
            await fsp.lstat(nodePath.join(homeDir, "by-source", "source-alpha", "shared-linter"))
          ).isSymbolicLink(),
        ).toBe(true);
        expect(
          (
            await fsp.lstat(nodePath.join(homeDir, "by-source", "source-beta", "shared-linter"))
          ).isSymbolicLink(),
        ).toBe(true);

        for (const sub of ["info", "load", "pack"] as const) {
          const rJson = await invokeCli([sub, "shared-linter", "--json"], layer);
          expect(rJson.status).toBe(2);
          const errObj = JSON.parse(rJson.stdout);
          expect(errObj.ok).toBe(false);
          expect(errObj.error.kind).toBe("duplicate_name");
          expect(errObj.error.details).toEqual([
            "source-alpha/shared-linter",
            "source-beta/shared-linter",
          ]);
        }
        const rHumanDup = await invokeCli(["info", "shared-linter"], layer);
        expect(rHumanDup.status).toBe(2);
        expect(rHumanDup.stderr).toContain("  - source-alpha/shared-linter");
        expect(rHumanDup.stderr).toContain("Hint:");
        expect((await invokeCli(["info", "source-alpha/shared-linter"], layer)).status).toBe(0);

        // 2.4 & 2.5: Duplicate `edit` protection, pipe-safe single-line stdout + stderr hints, skill-name diff/push/abort & dirty work clean guard
        await invokeCli(
          ["set", "source-alpha/third-party-helper", "--patch", '@append "\\nPatched footer"'],
          layer,
        );
        const editUp = await invokeCli(["edit", "source-alpha/third-party-helper"], layer);
        expect(editUp.status).toBe(0);
        expect(editUp.stdout.trim().split("\n")).toHaveLength(1);
        expect(editUp.stderr).toContain("diff");
        expect(editUp.stderr).toContain("zero-fork");
        expect(editUp.stderr).toContain("Local Patch");
        const upWorkdir = editUp.stdout.trim();

        // Second `edit` on clean workdir reuses it by default!
        const editReuseClean = await invokeCli(["edit", "third-party-helper"], layer);
        expect(editReuseClean.status).toBe(0);
        expect(editReuseClean.stdout.trim()).toBe(upWorkdir);
        expect(editReuseClean.stderr).toContain("Reused existing clean workspace");

        // Modify workdir -> plain `edit` blocks with ConflictError, `--reuse` succeeds, `diff <skill>` works by skill name!
        await fsp.writeFile(
          nodePath.join(upWorkdir, "SKILL.md"),
          '---\nname: "third-party-helper"\ndescription: "Helper"\n---\n# Helper Custom Overlay\n',
          "utf8",
        );
        const editDirtyBlocked = await invokeCli(["edit", "third-party-helper", "--json"], layer);
        expect(editDirtyBlocked.status).toBe(2);
        expect(JSON.parse(editDirtyBlocked.stdout).error.kind).toBe("dirty_worktree");

        const editDirtyReuse = await invokeCli(["edit", "third-party-helper", "--reuse"], layer);
        expect(editDirtyReuse.status).toBe(0);
        expect(editDirtyReuse.stdout.trim()).toBe(upWorkdir);

        const diffByName = await invokeCli(["diff", "third-party-helper"], layer);
        expect(diffByName.status).toBe(0);
        expect(diffByName.stdout).toContain("SKILL.md");

        // `work clean --days 0` skips dirty workdir unless `--force-dirty`!
        const cleanSkipDirty = await invokeCli(["work", "clean", "--days", "0", "--json"], layer);
        expect(cleanSkipDirty.status).toBe(0);
        expect(JSON.parse(cleanSkipDirty.stdout).skippedDirty).toHaveLength(1);

        // `abort --unchanged` skips dirty workdir!
        const abortUnchanged = await invokeCli(["abort", "--unchanged", "--json"], layer);
        expect(abortUnchanged.status).toBe(0);
        expect(JSON.parse(abortUnchanged.stdout).skippedDirty).toHaveLength(1);

        // `push <skill>` by skill name pushes and emits Custom Main=true overlay hint on stderr!
        const pushByName = await invokeCli(["push", "third-party-helper"], layer);
        expect(pushByName.status).toBe(0);
        expect(pushByName.stderr).toContain("Custom Main=true");
        expect(pushByName.stderr).toContain("reset-overlay");

        // Missing workdir by skill name suggests `ntn-skills edit`, never `push --overwrite`!
        const diffNoWork = await invokeCli(["diff", "ops-runner"], layer);
        expect(diffNoWork.status).toBe(2);
        expect(diffNoWork.stderr).toContain('ntn-skills edit "ops-runner"');
        expect(diffNoWork.stderr).not.toContain("--overwrite");

        // 2.3: Batch `push` all-transient 503 preserves exit code 75!
        const editTransient = await invokeCli(["edit", "ops-runner"], layer);
        const transientWd = editTransient.stdout.trim();
        await fsp.writeFile(
          nodePath.join(transientWd, "SKILL.md"),
          '---\nname: "ops-runner"\ndescription: "Ops v3"\n---\n# Ops v3\n',
          "utf8",
        );
        twin.enqueueFault({
          method: "POST",
          pathIncludes: "/query",
          mode: { kind: "http", status: 503, message: "Temporary outage" },
          count: 20,
        });
        twin.enqueueFault({
          method: "GET",
          pathIncludes: "/v1/pages/",
          mode: { kind: "http", status: 503, message: "Temporary outage" },
          count: 20,
        });
        const batchTransient = await invokeCli(["push", "--pending", "--json"], layer);
        expect(batchTransient.status).toBe(75);
        expect(JSON.parse(batchTransient.stdout).recommendedExitCode).toBe(75);
        twin.faults = [];

        // 2.6: `schedule run sync-full` persists `logs/sync-last-report.json` & skips dirty workdir, and offline `status --all-profiles` surfaces all 4 dimensions!
        const schedSync = await invokeCli(["schedule", "run", "sync-full", "--json"], layer);
        expect(schedSync.status).toBe(0);
        const lastSyncFile = nodePath.join(homeDir, "logs", "sync-last-report.json");
        expect((await fsp.stat(lastSyncFile)).isFile()).toBe(true);

        const statusOffline = await invokeCli(["status", "--all-profiles", "--json"], layer);
        expect(statusOffline.status).toBe(0);
        const parsedStatus = JSON.parse(statusOffline.stdout);
        expect(parsedStatus.profileScope.mode).toBe("all-profiles");
        expect(parsedStatus.openWorkdirs.dirty).toBe(1);
        expect(parsedStatus.backgroundReports.lastSync.job).toBe("sync-full");
        expect(parsedStatus.catalogWarnings.length).toBeGreaterThan(0);

        // `abort <skill>` by skill name cleans up `ops-runner` workdir
        expect((await invokeCli(["abort", "ops-runner"], layer)).status).toBe(0);

        // 2.5: `rm` on third-party upstream skill emits soft-retired anti-reimport tombstone notice!
        const rmThirdParty = await invokeCli(["rm", "third-party-helper"], layer);
        expect(rmThirdParty.status).toBe(0);
        expect(rmThirdParty.stdout).toContain("anti-reimport tombstone");
        expect(rmThirdParty.stderr).toContain("anti-reimport tombstone");

        // 2.5: `graduate --pr` to unregistered repo (`targetSourceId === null`) emits pre-merge warning, `source add "<repoUrl>"`, and `sync --upstream`!
        const prBare = nodePath.join(tmp, "unreg-bare.git");
        const prWork = nodePath.join(tmp, "unreg-work");
        await fsp.mkdir(prBare, { recursive: true });
        await fsp.mkdir(prWork, { recursive: true });
        const gitEnv = {
          ...process.env,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "t@e.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "t@e.com",
        };
        spawnSync("git", ["init", "--bare", "-q", "-b", "main"], { cwd: prBare, env: gitEnv });
        spawnSync("git", ["init", "-q", "-b", "main"], { cwd: prWork, env: gitEnv });
        spawnSync("git", ["config", "user.name", "Test"], { cwd: prWork, env: gitEnv });
        spawnSync("git", ["config", "user.email", "t@e.com"], { cwd: prWork, env: gitEnv });
        spawnSync("git", ["config", "commit.gpgsign", "false"], { cwd: prWork, env: gitEnv });
        spawnSync("git", ["remote", "add", "origin", `file://${prBare}`], {
          cwd: prWork,
          env: gitEnv,
        });
        await fsp.writeFile(nodePath.join(prWork, "README.md"), "# unreg\n", "utf8");
        spawnSync("git", ["add", "README.md"], { cwd: prWork, env: gitEnv });
        spawnSync("git", ["commit", "-q", "-m", "init"], { cwd: prWork, env: gitEnv });
        spawnSync("git", ["push", "-q", "origin", "main"], { cwd: prWork, env: gitEnv });

        const fakeGh = nodePath.join(tmp, "fake-gh-b2");
        await fsp.writeFile(
          fakeGh,
          '#!/usr/bin/env bash\necho "https://github.com/acme/unreg-repo/pull/1"\n',
          { encoding: "utf8", mode: 0o755 },
        );
        const prevGh = process.env.NTN_SKILLS_GH_BIN;
        process.env.NTN_SKILLS_GH_BIN = fakeGh;
        try {
          const gradPr = await invokeCli(
            [
              "graduate",
              "ops-runner",
              "--to-repo",
              prWork,
              "--pr",
              "--base",
              "main",
              "--branch",
              "feat/grad-ops",
            ],
            layer,
          );
          expect(gradPr.status).toBe(0);
          expect(gradPr.stdout).toContain(
            "Do NOT run 'ntn-skills reset-overlay' or 'ntn-skills rm'",
          );
          expect(gradPr.stdout).toContain(`ntn-skills source add "file://${prBare}"`);
          expect(gradPr.stdout).toContain("ntn-skills sync --upstream");
        } finally {
          if (prevGh === undefined) Reflect.deleteProperty(process.env, "NTN_SKILLS_GH_BIN");
          else process.env.NTN_SKILLS_GH_BIN = prevGh;
        }
      } finally {
        if (prevHome === undefined) Reflect.deleteProperty(process.env, "NTN_SKILLS_HOME");
        else process.env.NTN_SKILLS_HOME = prevHome;
        if (prevCfg === undefined) Reflect.deleteProperty(process.env, "NTN_SKILLS_CONFIG");
        else process.env.NTN_SKILLS_CONFIG = prevCfg;
        if (prevTok === undefined) Reflect.deleteProperty(process.env, "NOTION_TOKEN");
        else process.env.NOTION_TOKEN = prevTok;
        await removeInternalCachePath(tmp).catch(() => undefined);
        await cleanupSandboxTrashBucket(tmp);
      }
    });
  });
  test("10. [P0-B3/B4 & P1-B5/B7/B8] Global --json error trap ({ code, tag }), pre-subcommand --json, rm <source>/<skill> hints & info --profile/--all-profiles", async () => {
    const tmp = await fsp.mkdtemp(nodePath.join(os.tmpdir(), "ntn-cli-r1-json-"));
    try {
      const twin = new WireNotionTransportTwin();
      twin.seedRootPage(TEST_LIBRARY_ID);
      const fakeUpstream = new FakeUpstreamBackend();
      const homeDir = nodePath.join(tmp, "home");
      const configPath = nodePath.join(tmp, "config.json");
      const exportDir = nodePath.join(tmp, "exports");
      const layer = twin.makeCoreWireLayer({
        homeDir,
        configPath,
        fakeUpstream,
      });

      await withProcessEnvLock(async () => {
        const prevHome = process.env.NTN_SKILLS_HOME;
        const prevCfg = process.env.NTN_SKILLS_CONFIG;
        const prevTok = process.env.NOTION_TOKEN;
        process.env.NTN_SKILLS_HOME = homeDir;
        process.env.NTN_SKILLS_CONFIG = configPath;
        process.env.NOTION_TOKEN = "ntn_test_token";
        try {
          await Effect.runPromise(
            initLibraryCommand({
              rootPageId: TEST_LIBRARY_ID,
              addDefaultExports: false,
              exportDirs: [exportDir],
              profiles: ["default"],
            }).pipe(Effect.provide(layer)),
          );

          // 1) Pre-subcommand and mid-command --json normalization
          const preJson = await invokeCli(["--json", "find"], layer);
          expect(preJson.status).toBe(0);
          expect(Array.isArray(JSON.parse(preJson.stdout))).toBe(true);

          const midJson = await invokeCli(["source", "--json", "list"], layer);
          expect(midJson.status).toBe(0);
          expect(Array.isArray(JSON.parse(midJson.stdout))).toBe(true);

          // 2) --help --json and --version --json emit valid JSON on stdout
          const helpJson = await invokeCli(["find", "--help", "--json"], layer);
          expect(helpJson.status).toBe(0);
          expect(JSON.parse(helpJson.stdout).ok).toBe(true);

          const verJson = await invokeCli(["--version", "--json"], layer);
          expect(verJson.status).toBe(0);
          expect(JSON.parse(verJson.stdout).ok).toBe(true);

          // 3) Usage errors with --json ALWAYS output 100% JSON.parse-able { ok: false, error: { code: "usage_error", tag: "UsageError" } }
          for (const badArgv of [
            ["find", "--unknown-flag-xyz", "--json"],
            ["--json", "unknown-subcmd-xyz"],
            ["source", "--json"],
            // [P1-B1] Missing value before `--json` must NOT swallow `--json` as the value of `--days` / `--source`
            ["work", "clean", "--days", "--json"],
            ["attach", "nonexistent-skill", "--source", "--json"],
          ]) {
            const badRes = await invokeCli(badArgv, layer);
            expect(badRes.status).toBe(2);
            const parsed = JSON.parse(badRes.stdout);
            expect(parsed.ok).toBe(false);
            expect(parsed.error.code).toBe("usage_error");
            expect(parsed.error.tag).toBe("UsageError");
            expect(parsed.error.exitCode).toBe(2);
          }
          expect(normalizeCliArgvForJson(["work", "clean", "--days", "--json"])).toEqual({
            asJson: true,
            normalizedArgv: ["work", "clean", "--days", "--json"],
          });
          expect(
            normalizeCliArgvForJson(["rm", "missing-skill", "--rm-from-repo", "--json"]),
          ).toEqual({
            asJson: true,
            normalizedArgv: ["rm", "missing-skill", "--rm-from-repo", "--json"],
          });

          // 4) Domain error includes BOTH code and tag
          const missLoad = await invokeCli(["load", "nonexistent-skill", "--json"], layer);
          expect(missLoad.status).toBe(2);
          const missParsed = JSON.parse(missLoad.stdout);
          expect(missParsed.ok).toBe(false);
          expect(missParsed.error.code).toBe("not_found");
          expect(missParsed.error.tag).toBe("NotFoundError");

          // [P1-B1] Boolean `--rm-from-repo` on `rm` followed immediately by `--json` emits valid JSON error on stdout
          const missRmRepoJson = await invokeCli(
            ["rm", "missing-skill", "--rm-from-repo", "--json"],
            layer,
          );
          expect(missRmRepoJson.status).toBe(2);
          const missRmParsed = JSON.parse(missRmRepoJson.stdout);
          expect(missRmParsed.ok).toBe(false);
          expect(missRmParsed.error.code).toBe("not_found");
          expect(missRmParsed.error.tag).toBe("NotFoundError");
          expect(missRmParsed.error.exitCode).toBe(2);

          // 5) Multi-source duplicate skill: rm outputs qualified <source>/<skill> hints, info supports --profile & --all-profiles
          const repoA = "https://github.com/acme/cli-alpha";
          const repoB = "https://github.com/acme/cli-beta";
          const sha = "1111111111111111111111111111111111111111";
          fakeUpstream.setRepo(repoA, "main", sha, [
            {
              path: "skills/dup-tool/SKILL.md",
              bytes: new TextEncoder().encode(
                '---\nname: "dup-tool"\ndescription: "Alpha dup"\n---\n# Alpha\n',
              ),
              executable: false,
            },
          ]);
          fakeUpstream.setRepo(repoB, "main", sha, [
            {
              path: "skills/dup-tool/SKILL.md",
              bytes: new TextEncoder().encode(
                '---\nname: "dup-tool"\ndescription: "Beta dup"\n---\n# Beta\n',
              ),
              executable: false,
            },
          ]);
          await Effect.runPromise(
            addSourceCommand({
              name: "cli-alpha",
              repoUrl: repoA,
              ref: "main",
              policy: "manual",
              registerAll: true,
              profiles: ["work"],
            }).pipe(Effect.provide(layer)),
          );
          await Effect.runPromise(
            addSourceCommand({
              name: "cli-beta",
              repoUrl: repoB,
              ref: "main",
              policy: "track",
              registerAll: true,
            }).pipe(Effect.provide(layer)),
          );
          // Force second colliding `dup-tool` under cli-beta in WireNotionTransportTwin (addSourceCommand guards duplicates by default)
          const catBeforeDup = JSON.parse(
            await fsp.readFile(nodePath.join(homeDir, "catalog.json"), "utf8"),
          );
          const libSnap = catBeforeDup.libraries[TEST_LIBRARY_ID];
          const betaSrcId = (Object.values(libSnap.sources) as any[]).find(
            (s) => s.name === "cli-beta",
          ).id as string;
          const cfgRaw = JSON.parse(await fsp.readFile(configPath, "utf8"));
          const skillsDs = cfgRaw.libraries[TEST_LIBRARY_ID].skills_ds as string;
          await twin.fetchImpl("https://api.notion.com/v1/pages", {
            method: "POST",
            headers: {
              authorization: "Bearer ntn_test_token",
              "content-type": "application/json",
            },
            body: JSON.stringify({
              parent: { type: "data_source_id", data_source_id: skillsDs },
              properties: {
                Name: { type: "title", title: [{ text: { content: "dup-tool" } }] },
                Description: { type: "rich_text", rich_text: [{ text: { content: "Beta dup" } }] },
                Enabled: { type: "checkbox", checkbox: true },
                Status: { type: "select", select: { name: "active" } },
                Visibility: { type: "select", select: { name: "always" } },
                Profiles: { type: "multi_select", multi_select: [{ name: "default" }] },
                Origin: { type: "relation", relation: [{ id: betaSrcId }] },
                "Source Path": {
                  type: "rich_text",
                  rich_text: [{ text: { content: "skills/dup-tool" } }],
                },
              },
            }),
          });
          await Effect.runPromise(
            syncCommand({ full: true, force: true, dedupeWindowMs: 0 }).pipe(Effect.provide(layer)),
          );

          // Active profile is default, so bare `info dup-tool` resolves active-profile `cli-beta/dup-tool` cleanly!
          const infoActive = await invokeCli(["info", "dup-tool", "--json"], layer);
          expect(infoActive.status).toBe(0);
          expect(JSON.parse(infoActive.stdout).originRepoUrl).toBe(repoB);

          // `--profile work` resolves `cli-alpha/dup-tool`, while `--all-profiles` detects ambiguity across both!
          const infoWork = await invokeCli(
            ["info", "dup-tool", "--profile", "work", "--json"],
            layer,
          );
          expect(infoWork.status).toBe(0);
          expect(JSON.parse(infoWork.stdout).originRepoUrl).toBe(repoA);

          const infoAllAmbig = await invokeCli(
            ["info", "dup-tool", "--all-profiles", "--json"],
            layer,
          );
          expect(infoAllAmbig.status).toBe(2);
          expect(JSON.parse(infoAllAmbig.stdout).error.code).toBe("duplicate_name");

          // `rm cli-beta/dup-tool` preserves qualified `cli-beta/dup-tool` in output & nextActions
          const rmScoped = await invokeCli(["rm", "cli-beta/dup-tool"], layer);
          expect(rmScoped.status).toBe(0);
          expect(rmScoped.stdout).toContain("cli-beta/dup-tool");
        } finally {
          if (prevHome === undefined) Reflect.deleteProperty(process.env, "NTN_SKILLS_HOME");
          else process.env.NTN_SKILLS_HOME = prevHome;
          if (prevCfg === undefined) Reflect.deleteProperty(process.env, "NTN_SKILLS_CONFIG");
          else process.env.NTN_SKILLS_CONFIG = prevCfg;
          if (prevTok === undefined) Reflect.deleteProperty(process.env, "NOTION_TOKEN");
          else process.env.NOTION_TOKEN = prevTok;
        }
      });
    } finally {
      await removeInternalCachePath(tmp).catch(() => undefined);
      await cleanupSandboxTrashBucket(tmp);
    }
  });

  test("7. ntn-skills pull --into / --clean downstream projection: default bake-patch, --with-requires, SHA-256 idempotency, empty-subdir prune, Git dirty guard & root/nested/secret boundaries", async () => {
    const tmp = await fsp.mkdtemp(nodePath.join(os.tmpdir(), "ntn-cli-pull-downstream-"));
    try {
      const homeDir = nodePath.join(tmp, "home");
      const configPath = nodePath.join(tmp, "config", "config.json");
      const exportDir = nodePath.join(tmp, "export-agents");

      const twin = new WireNotionTransportTwin();
      twin.seedRootPage(TEST_LIBRARY_ID, "CLI Downstream Pull Test");
      const fakeUpstream = new FakeUpstreamBackend();
      const enc = (s: string) => new TextEncoder().encode(s);

      const ssoRepo = "https://github.com/acme/owned-skills.git";
      const c1 = "1111111111111111111111111111111111111111";
      fakeUpstream.setRepo(ssoRepo, "main", c1, [
        {
          path: "skills/proj-dep/SKILL.md",
          bytes: enc(
            '---\nname: "proj-dep"\ndescription: "Shared dependency"\n---\n\n# Shared Dependency\n',
          ),
          executable: false,
        },
        {
          path: "skills/proj-alpha/SKILL.md",
          bytes: enc(
            '---\nname: "proj-alpha"\ndescription: "Upstream alpha"\n---\n\n# Alpha\n\nRun OldHostTool now.\n',
          ),
          executable: false,
        },
        {
          path: "skills/proj-alpha/scripts/run.sh",
          bytes: enc("#!/usr/bin/env bash\necho alpha\n"),
          executable: true,
        },
      ]);

      const layer = twin.makeCoreWireLayer({
        homeDir,
        configPath,
        fakeUpstream,
        minIntervalMs: 1,
      });

      await withProcessEnvLock(async () => {
        const prevHome = process.env.NTN_SKILLS_HOME;
        const prevCfg = process.env.NTN_SKILLS_CONFIG;
        const prevTok = process.env.NOTION_TOKEN;
        process.env.NTN_SKILLS_HOME = homeDir;
        process.env.NTN_SKILLS_CONFIG = configPath;
        process.env.NOTION_TOKEN = "ntn_test_token";
        try {
          await Effect.runPromise(
            initLibraryCommand({
              rootPageId: TEST_LIBRARY_ID,
              exportDirs: [exportDir],
              profiles: ["default"],
            }).pipe(Effect.provide(layer)),
          );
          await Effect.runPromise(
            addSourceCommand({
              repoUrl: ssoRepo,
              name: "owned-skills",
              visibility: "discoverable",
              profiles: ["default"],
              scenes: ["ops"],
            }).pipe(Effect.provide(layer)),
          );

          // Wire Requires (proj-alpha -> proj-dep) and add a Local Patch on proj-alpha
          expect(
            (
              await invokeCli(
                [
                  "set",
                  "proj-alpha",
                  "--require",
                  "proj-dep",
                  "--patch",
                  '@replace "OldHostTool" => "TargetHostTool"',
                ],
                layer,
              )
            ).status,
          ).toBe(0);

          // Initialize downstream Git repository with an existing unrelated team-native skill
          const downstreamRepo = nodePath.join(tmp, "downstream-handbook");
          const downstreamSkillsDir = nodePath.join(downstreamRepo, "skills");
          const teamNativeDir = nodePath.join(downstreamSkillsDir, "team-native");
          await fsp.mkdir(teamNativeDir, { recursive: true });
          await fsp.writeFile(
            nodePath.join(teamNativeDir, "SKILL.md"),
            '---\nname: "team-native"\ndescription: "Team owned skill"\n---\n\n# Team Native\n',
            "utf8",
          );
          expect(spawnSync("git", ["init", "-q"], { cwd: downstreamRepo }).status).toBe(0);
          expect(
            spawnSync("git", ["config", "user.email", "ci@acme.test"], { cwd: downstreamRepo })
              .status,
          ).toBe(0);
          expect(
            spawnSync("git", ["config", "user.name", "Acme CI"], { cwd: downstreamRepo }).status,
          ).toBe(0);
          expect(spawnSync("git", ["add", "-A"], { cwd: downstreamRepo }).status).toBe(0);
          expect(
            spawnSync("git", ["commit", "-q", "-m", "chore: initial handbook"], {
              cwd: downstreamRepo,
            }).status,
          ).toBe(0);

          // 1) --dry-run writes 0 bytes while previewing proj-alpha + proj-dep (via Requires)
          const rDry = await invokeCli(
            [
              "pull",
              "proj-alpha",
              "--into",
              downstreamSkillsDir,
              "--with-requires",
              "--dry-run",
              "--json",
            ],
            layer,
          );
          expect(rDry.status).toBe(0);
          const dryJson = JSON.parse(rDry.stdout);
          expect(dryJson.dryRun).toBe(true);
          expect(dryJson.totalSkills).toBe(2);
          expect(dryJson.updatedCount).toBe(2);
          expect(await fsp.readdir(downstreamSkillsDir)).toEqual(["team-native"]);

          // 2) Real pull --into with --with-requires materializes both skills, bakes Local Patch by default, leaves team-native & Notion Origin intact
          const rPull1 = await invokeCli(
            ["pull", "proj-alpha", "--into", downstreamSkillsDir, "--with-requires", "--json"],
            layer,
          );
          expect(rPull1.status).toBe(0);
          const pull1Json = JSON.parse(rPull1.stdout);
          expect(pull1Json.updatedCount).toBe(2);
          expect(pull1Json.upToDateCount).toBe(0);
          expect((await fsp.readdir(downstreamSkillsDir)).sort()).toEqual([
            "proj-alpha",
            "proj-dep",
            "team-native",
          ]);
          const alphaMdPath = nodePath.join(downstreamSkillsDir, "proj-alpha", "SKILL.md");
          const alphaMd1 = await fsp.readFile(alphaMdPath, "utf8");
          expect(alphaMd1).toContain("Run TargetHostTool now.");
          expect(alphaMd1).not.toContain("OldHostTool");
          const runShStat = await fsp.stat(
            nodePath.join(downstreamSkillsDir, "proj-alpha", "scripts", "run.sh"),
          );
          expect((runShStat.mode & 0o111) !== 0).toBe(true);

          // Verify Notion Origin stayed owned-skills (zero SSoT rebinding)
          const rInfoAlpha = await invokeCli(["info", "proj-alpha", "--json"], layer);
          expect(JSON.parse(rInfoAlpha.stdout).originSourceName).toBe("owned-skills");

          // Commit downstream projection in Git
          expect(spawnSync("git", ["add", "-A"], { cwd: downstreamRepo }).status).toBe(0);
          expect(
            spawnSync("git", ["commit", "-q", "-m", "chore: project skills"], {
              cwd: downstreamRepo,
            }).status,
          ).toBe(0);

          // 3) Byte-level idempotency: second identical pull reports up_to_date with 0 writes (preserves mtimeMs)
          const mtimeBefore = (await fsp.stat(alphaMdPath)).mtimeMs;
          const rPull2 = await invokeCli(
            ["pull", "proj-alpha", "--into", downstreamSkillsDir, "--with-requires", "--json"],
            layer,
          );
          expect(rPull2.status).toBe(0);
          const pull2Json = JSON.parse(rPull2.stdout);
          expect(pull2Json.updatedCount).toBe(0);
          expect(pull2Json.upToDateCount).toBe(2);
          expect((await fsp.stat(alphaMdPath)).mtimeMs).toBe(mtimeBefore);

          // 4) --no-bake-patch outputs unpatched upstream SKILL.md; conflicting flags fail closed
          expect(
            (
              await invokeCli(
                [
                  "pull",
                  "proj-alpha",
                  "--into",
                  downstreamSkillsDir,
                  "--bake-patch",
                  "--no-bake-patch",
                  "--json",
                ],
                layer,
              )
            ).status,
          ).toBe(2);
          const rawOutDir = nodePath.join(tmp, "unbaked-alpha");
          expect(
            (
              await invokeCli(
                ["pull", "proj-alpha", rawOutDir, "--clean", "--no-bake-patch"],
                layer,
              )
            ).status,
          ).toBe(0);
          expect(await fsp.readFile(nodePath.join(rawOutDir, "SKILL.md"), "utf8")).toContain(
            "Run OldHostTool now.",
          );

          // 5) Boundary guards: Git repo root, parent directory with nested */SKILL.md, and foreign SKILL.md occupant
          const rGitRootBlock = await invokeCli(
            ["pull", "proj-alpha", downstreamRepo, "--clean", "--json"],
            layer,
          );
          expect(rGitRootBlock.status).toBe(2);
          expect(JSON.parse(rGitRootBlock.stdout).error.code).toBe("unsafe_adopt_target");

          const rNestedBlock = await invokeCli(
            ["pull", "proj-alpha", downstreamSkillsDir, "--clean", "--json"],
            layer,
          );
          expect(rNestedBlock.status).toBe(2);
          expect(JSON.parse(rNestedBlock.stdout).error.code).toBe("nested_skill_overlap");

          const rForeignBlock = await invokeCli(
            ["pull", "proj-alpha", teamNativeDir, "--clean", "--json"],
            layer,
          );
          expect(rForeignBlock.status).toBe(2);
          expect(JSON.parse(rForeignBlock.stdout).error.code).toBe("foreign_target");

          // 6) Git uncommitted changes guard (dirty_worktree) + --force override + empty stale subdirectory pruning
          const legacyNestedFile = nodePath.join(
            downstreamSkillsDir,
            "proj-alpha",
            "legacy",
            "nested",
            "obsolete.txt",
          );
          await fsp.mkdir(nodePath.dirname(legacyNestedFile), { recursive: true });
          await fsp.writeFile(legacyNestedFile, "uncommitted local scratch\n", "utf8");

          const rDirtyBlock = await invokeCli(
            ["pull", "proj-alpha", "--into", downstreamSkillsDir, "--json"],
            layer,
          );
          expect(rDirtyBlock.status).toBe(2);
          expect(JSON.parse(rDirtyBlock.stdout).error.code).toBe("dirty_worktree");

          // Commit the legacy nested file, then pull cleanly -> removes obsolete.txt AND prunes empty legacy/nested & legacy dirs!
          expect(spawnSync("git", ["add", "-A"], { cwd: downstreamRepo }).status).toBe(0);
          expect(
            spawnSync("git", ["commit", "-q", "-m", "chore: committed legacy file"], {
              cwd: downstreamRepo,
            }).status,
          ).toBe(0);
          const rCleanPrune = await invokeCli(
            ["pull", "proj-alpha", "--into", downstreamSkillsDir, "--json"],
            layer,
          );
          expect(rCleanPrune.status).toBe(0);
          expect(JSON.parse(rCleanPrune.stdout).items[0].removed).toEqual([
            "legacy/nested/obsolete.txt",
          ]);
          expect(
            await fsp
              .stat(nodePath.join(downstreamSkillsDir, "proj-alpha", "legacy"))
              .then(() => true)
              .catch(() => false),
          ).toBe(false);

          // Uncommitted modification to tracked SKILL.md blocked without --force, overwritten cleanly with --force
          await fsp.writeFile(alphaMdPath, `${alphaMd1}\nLocal uncommitted edit\n`, "utf8");
          expect(
            (
              await invokeCli(
                ["pull", "proj-alpha", "--into", downstreamSkillsDir, "--json"],
                layer,
              )
            ).status,
          ).toBe(2);
          expect(
            (
              await invokeCli(
                ["pull", "proj-alpha", "--into", downstreamSkillsDir, "--force", "--json"],
                layer,
              )
            ).status,
          ).toBe(0);
          expect(await fsp.readFile(alphaMdPath, "utf8")).toBe(alphaMd1);

          // 7) Secret scanner gate blocks pulling skill with inline live credential
          const secretToken = ["ghp_", "9".repeat(32)].join("");
          fakeUpstream.setRepo(ssoRepo, "main", "2222222222222222222222222222222222222222", [
            {
              path: "skills/proj-dep/SKILL.md",
              bytes: enc(
                '---\nname: "proj-dep"\ndescription: "Shared dependency"\n---\n\n# Shared Dependency\n',
              ),
              executable: false,
            },
            {
              path: "skills/proj-alpha/SKILL.md",
              bytes: enc(
                `---\nname: "proj-alpha"\ndescription: "Upstream alpha"\n---\n\nToken: ${secretToken}\n`,
              ),
              executable: false,
            },
          ]);
          expect(
            (await invokeCli(["upstream", "apply", "owned-skills", "--sync"], layer)).status,
          ).toBe(0);
          const rSecretBlock = await invokeCli(
            ["pull", "proj-alpha", nodePath.join(tmp, "secret-target"), "--clean", "--json"],
            layer,
          );
          expect(rSecretBlock.status).toBe(2);
          expect(JSON.parse(rSecretBlock.stdout).error.code).toBe("sensitive_files");
        } finally {
          if (prevHome === undefined) Reflect.deleteProperty(process.env, "NTN_SKILLS_HOME");
          else process.env.NTN_SKILLS_HOME = prevHome;
          if (prevCfg === undefined) Reflect.deleteProperty(process.env, "NTN_SKILLS_CONFIG");
          else process.env.NTN_SKILLS_CONFIG = prevCfg;
          if (prevTok === undefined) Reflect.deleteProperty(process.env, "NOTION_TOKEN");
          else process.env.NOTION_TOKEN = prevTok;
        }
      });
    } finally {
      await removeInternalCachePath(tmp).catch(() => undefined);
      await cleanupSandboxTrashBucket(tmp);
    }
  });

  test("8. ntn-skills pull .ntn-pull.json manifest lifecycle: --save, zero SKILL.md comment injection, --check exit 0/3, committed target_diverged guard, subset pull & safe --prune", async () => {
    const tmp = await fsp.mkdtemp(nodePath.join(os.tmpdir(), "ntn-cli-pull-manifest-"));
    try {
      const homeDir = nodePath.join(tmp, "home");
      const configPath = nodePath.join(tmp, "config", "config.json");
      const exportDir = nodePath.join(tmp, "export-agents");

      const twin = new WireNotionTransportTwin();
      twin.seedRootPage(TEST_LIBRARY_ID, "CLI Pull Manifest Test");
      const fakeUpstream = new FakeUpstreamBackend();
      const enc = (s: string) => new TextEncoder().encode(s);

      const ssoRepo = "https://github.com/acme/private-ssot.git";
      const c1 = "1111111111111111111111111111111111111111";
      const alphaV1 = '---\nname: "proj-alpha"\ndescription: "Alpha v1"\n---\n# Alpha V1\n';
      const betaV1 = '---\nname: "proj-beta"\ndescription: "Beta v1"\n---\n# Beta V1\n';
      fakeUpstream.setRepo(ssoRepo, "main", c1, [
        { path: "skills/proj-alpha/SKILL.md", bytes: enc(alphaV1), executable: false },
        { path: "skills/proj-beta/SKILL.md", bytes: enc(betaV1), executable: false },
      ]);

      const layer = twin.makeCoreWireLayer({
        homeDir,
        configPath,
        fakeUpstream,
        minIntervalMs: 1,
      });

      await withProcessEnvLock(async () => {
        const prevHome = process.env.NTN_SKILLS_HOME;
        const prevCfg = process.env.NTN_SKILLS_CONFIG;
        const prevTok = process.env.NOTION_TOKEN;
        const prevCwd = process.cwd();
        process.env.NTN_SKILLS_HOME = homeDir;
        process.env.NTN_SKILLS_CONFIG = configPath;
        process.env.NOTION_TOKEN = "ntn_test_token";
        try {
          await Effect.runPromise(
            initLibraryCommand({
              rootPageId: TEST_LIBRARY_ID,
              exportDirs: [exportDir],
              profiles: ["default"],
            }).pipe(Effect.provide(layer)),
          );
          await Effect.runPromise(
            addSourceCommand({
              repoUrl: ssoRepo,
              name: "private-ssot",
              visibility: "discoverable",
              profiles: ["default"],
              scenes: ["ops"],
            }).pipe(Effect.provide(layer)),
          );

          const downstreamRepo = nodePath.join(tmp, "team-docs");
          const downstreamSkillsDir = nodePath.join(downstreamRepo, "skills");
          const teamNativeDir = nodePath.join(downstreamSkillsDir, "team-native");
          await fsp.mkdir(teamNativeDir, { recursive: true });
          await fsp.writeFile(
            nodePath.join(teamNativeDir, "SKILL.md"),
            '---\nname: "team-native"\ndescription: "Repo-native skill"\n---\n\n# Team Native\n',
            "utf8",
          );
          expect(spawnSync("git", ["init", "-q"], { cwd: downstreamRepo }).status).toBe(0);
          expect(
            spawnSync("git", ["config", "user.email", "ci@acme.test"], { cwd: downstreamRepo })
              .status,
          ).toBe(0);
          expect(
            spawnSync("git", ["config", "user.name", "Acme CI"], { cwd: downstreamRepo }).status,
          ).toBe(0);
          expect(spawnSync("git", ["add", "-A"], { cwd: downstreamRepo }).status).toBe(0);
          expect(
            spawnSync("git", ["commit", "-q", "-m", "chore: init"], { cwd: downstreamRepo }).status,
          ).toBe(0);

          // 1) Bootstrap .ntn-pull.json at Git root via --into + --save
          const rSave1 = await invokeCli(
            ["pull", "proj-alpha", "--into", downstreamSkillsDir, "--save", "--json"],
            layer,
          );
          expect(rSave1.status).toBe(0);
          const save1Json = JSON.parse(rSave1.stdout);
          const manifestPath = nodePath.join(downstreamRepo, ".ntn-pull.json");
          expect(await fsp.realpath(save1Json.manifestPath)).toBe(await fsp.realpath(manifestPath));
          expect(save1Json.manifestUpdated).toBe(true);

          // Projected SKILL.md MUST remain 100% pure upstream bytes (zero HTML fingerprint comments!)
          const alphaMdPath = nodePath.join(downstreamSkillsDir, "proj-alpha", "SKILL.md");
          expect(await fsp.readFile(alphaMdPath, "utf8")).toBe(alphaV1);
          expect(await fsp.readFile(alphaMdPath, "utf8")).not.toContain("<!--");
          expect(await fsp.readdir(nodePath.join(downstreamSkillsDir, "proj-alpha"))).toEqual([
            "SKILL.md",
          ]);

          // Manifest MUST NOT leak upstream repo URLs, Notion UUIDs, or absolute paths
          const rawManifest1 = await fsp.readFile(manifestPath, "utf8");
          expect(rawManifest1).not.toContain("private-ssot");
          expect(rawManifest1).not.toContain(ssoRepo);
          expect(rawManifest1).not.toContain(downstreamRepo);
          const parsedManifest1 = JSON.parse(rawManifest1);
          expect(parsedManifest1.schemaVersion).toBe(1);
          expect(parsedManifest1.into).toBe("skills");
          expect(parsedManifest1.skills).toEqual(["proj-alpha"]);
          expect(parsedManifest1.state["skills/proj-alpha"].skill).toBe("proj-alpha");
          expect(parsedManifest1.state["skills/proj-alpha"].tree).toMatch(/^[0-9a-f]{16}$/);

          expect(spawnSync("git", ["add", "-A"], { cwd: downstreamRepo }).status).toBe(0);
          expect(
            spawnSync("git", ["commit", "-q", "-m", "chore: save pull manifest"], {
              cwd: downstreamRepo,
            }).status,
          ).toBe(0);

          // 2) Auto-discovered zero-arg `ntn-skills pull` & `--check` from inside downstream Git repo (even from nested subdir!)
          process.chdir(downstreamSkillsDir);
          const mtimeBefore = (await fsp.stat(manifestPath)).mtimeMs;
          const rCheck0 = await invokeCli(["pull", "--check", "--json"], layer);
          expect(rCheck0.status).toBe(0);
          expect(JSON.parse(rCheck0.stdout).ok).toBe(true);
          expect(JSON.parse(rCheck0.stdout).upToDateCount).toBe(1);

          const rIdem = await invokeCli(["pull", "--json"], layer);
          expect(rIdem.status).toBe(0);
          expect(JSON.parse(rIdem.stdout).manifestUpdated).toBe(false);
          expect((await fsp.stat(manifestPath)).mtimeMs).toBe(mtimeBefore);

          // 3) Upstream advances -> `--check` exits 3 (outdated), then zero-arg `pull` fast-forwards cleanly without --force
          const alphaV2 = '---\nname: "proj-alpha"\ndescription: "Alpha v2"\n---\n# Alpha V2\n';
          fakeUpstream.setRepo(ssoRepo, "main", "2222222222222222222222222222222222222222", [
            { path: "skills/proj-alpha/SKILL.md", bytes: enc(alphaV2), executable: false },
            { path: "skills/proj-beta/SKILL.md", bytes: enc(betaV1), executable: false },
          ]);
          expect(
            (await invokeCli(["upstream", "apply", "private-ssot", "--sync"], layer)).status,
          ).toBe(0);

          const rCheckOutdated = await invokeCli(["pull", "--check", "--json"], layer);
          expect(rCheckOutdated.status).toBe(3);
          const checkOutJson = JSON.parse(rCheckOutdated.stdout);
          expect(checkOutJson.ok).toBe(false);
          expect(checkOutJson.outdatedCount).toBe(1);

          const rFastFwd = await invokeCli(["pull", "--json"], layer);
          expect(rFastFwd.status).toBe(0);
          expect(await fsp.readFile(alphaMdPath, "utf8")).toBe(alphaV2);
          expect(spawnSync("git", ["add", "-A"], { cwd: downstreamRepo }).status).toBe(0);
          expect(
            spawnSync("git", ["commit", "-q", "-m", "chore: bump alpha v2"], {
              cwd: downstreamRepo,
            }).status,
          ).toBe(0);
          expect((await invokeCli(["pull", "--check"], layer)).status).toBe(0);

          // 4) Committed downstream hand-edit (clean git worktree!) -> `--check` exits 3 (diverged) and `pull` blocks with target_diverged (exit 2) until `--force`
          await fsp.writeFile(alphaMdPath, `${alphaV2}\nDownstream committed fork\n`, "utf8");
          expect(spawnSync("git", ["add", "-A"], { cwd: downstreamRepo }).status).toBe(0);
          expect(
            spawnSync("git", ["commit", "-q", "-m", "docs: local downstream fork"], {
              cwd: downstreamRepo,
            }).status,
          ).toBe(0);

          const rCheckDiv = await invokeCli(["pull", "--check", "--json"], layer);
          expect(rCheckDiv.status).toBe(3);
          expect(JSON.parse(rCheckDiv.stdout).divergedCount).toBe(1);

          const rBlockDiv = await invokeCli(["pull", "--json"], layer);
          expect(rBlockDiv.status).toBe(2);
          expect(JSON.parse(rBlockDiv.stdout).error.code).toBe("target_diverged");

          const rHealDiv = await invokeCli(["pull", "--force", "--json"], layer);
          expect(rHealDiv.status).toBe(0);
          expect(await fsp.readFile(alphaMdPath, "utf8")).toBe(alphaV2);
          expect(spawnSync("git", ["add", "-A"], { cwd: downstreamRepo }).status).toBe(0);
          expect(
            spawnSync("git", ["commit", "-q", "-m", "chore: restore upstream alpha"], {
              cwd: downstreamRepo,
            }).status,
          ).toBe(0);

          // 5) Add proj-beta via `--save`, test positional subset pull & undeclared skill rejection
          expect((await invokeCli(["pull", "proj-beta", "--json"], layer)).status).toBe(2);
          expect((await invokeCli(["pull", "proj-beta", "--save", "--json"], layer)).status).toBe(
            0,
          );
          const parsedManifest2 = JSON.parse(await fsp.readFile(manifestPath, "utf8"));
          expect(parsedManifest2.skills).toEqual(["proj-alpha", "proj-beta"]);
          expect((await invokeCli(["pull", "proj-alpha", "--json"], layer)).status).toBe(0);
          expect((await invokeCli(["pull", "proj-alpha", "--prune", "--json"], layer)).status).toBe(
            2,
          );
          expect(spawnSync("git", ["add", "-A"], { cwd: downstreamRepo }).status).toBe(0);
          expect(
            spawnSync("git", ["commit", "-q", "-m", "chore: add beta"], { cwd: downstreamRepo })
              .status,
          ).toBe(0);

          // 6) Remove proj-beta from .ntn-pull.json -> `--check` reports staleManagedCount=1 (exit 3); `--prune` retires proj-beta while preserving unmanaged team-native!
          parsedManifest2.skills = ["proj-alpha"];
          await fsp.writeFile(
            manifestPath,
            `${JSON.stringify(parsedManifest2, null, 2)}\n`,
            "utf8",
          );
          expect(spawnSync("git", ["add", "-A"], { cwd: downstreamRepo }).status).toBe(0);
          expect(
            spawnSync("git", ["commit", "-q", "-m", "chore: drop beta from manifest"], {
              cwd: downstreamRepo,
            }).status,
          ).toBe(0);

          const rCheckStale = await invokeCli(["pull", "--check", "--json"], layer);
          expect(rCheckStale.status).toBe(3);
          expect(JSON.parse(rCheckStale.stdout).staleManagedCount).toBe(1);

          // Without --prune, state retains proj-beta so a subsequent --prune still knows it was managed
          const rNoPrune = await invokeCli(["pull", "--json"], layer);
          expect(rNoPrune.status).toBe(0);
          expect(JSON.parse(rNoPrune.stdout).warnings[0]).toContain("--prune");

          // With --prune, proj-beta is retired to Trash while unmanaged team-native stays untouched
          const rPruneDry = await invokeCli(["pull", "--prune", "--dry-run"], layer);
          expect(rPruneDry.status).toBe(0);
          expect(rPruneDry.stdout).toContain("[would_prune] proj-beta");
          const rPrune = await invokeCli(["pull", "--prune", "--json"], layer);
          expect(rPrune.status).toBe(0);
          expect(JSON.parse(rPrune.stdout).prunedCount).toBe(1);
          expect((await fsp.readdir(downstreamSkillsDir)).sort()).toEqual([
            "proj-alpha",
            "team-native",
          ]);
          const parsedManifest3 = JSON.parse(await fsp.readFile(manifestPath, "utf8"));
          expect(parsedManifest3.state["skills/proj-beta"]).toBeUndefined();
          expect((await invokeCli(["pull", "--check"], layer)).status).toBe(0);

          // 7) Monorepo unrelated sibling commit MUST NOT churn rev or fail `--check` on unchanged proj-alpha
          const prevAlphaRev = parsedManifest3.state["skills/proj-alpha"].rev;
          const betaV2 = '---\nname: "proj-beta"\ndescription: "Beta v2"\n---\n# Beta V2\n';
          const gammaV1 = '---\nname: "proj-gamma"\ndescription: "Gamma v1"\n---\n# Gamma V1\n';
          fakeUpstream.setRepo(ssoRepo, "main", "3333333333333333333333333333333333333333", [
            { path: "skills/proj-alpha/SKILL.md", bytes: enc(alphaV2), executable: false },
            { path: "skills/proj-beta/SKILL.md", bytes: enc(betaV2), executable: false },
            { path: "skills/proj-gamma/SKILL.md", bytes: enc(gammaV1), executable: false },
          ]);
          expect(
            (await invokeCli(["upstream", "apply", "private-ssot", "--sync"], layer)).status,
          ).toBe(0);
          expect((await invokeCli(["pull", "--check", "--json"], layer)).status).toBe(0);
          const rMonorepoNoop = await invokeCli(["pull", "--json"], layer);
          expect(rMonorepoNoop.status).toBe(0);
          expect(JSON.parse(rMonorepoNoop.stdout).manifestUpdated).toBe(false);
          expect(
            JSON.parse(await fsp.readFile(manifestPath, "utf8")).state["skills/proj-alpha"].rev,
          ).toBe(prevAlphaRev);

          // 8) Passive `--into` awareness: ad-hoc pull of unmanaged skill leaves .ntn-pull.json untouched, while ad-hoc pull of managed skill enforces target_diverged & updates state
          expect(
            (
              await invokeCli(
                ["pull", "proj-gamma", "--into", downstreamSkillsDir, "--json"],
                layer,
              )
            ).status,
          ).toBe(0);
          expect(JSON.parse(await fsp.readFile(manifestPath, "utf8")).skills).toEqual([
            "proj-alpha",
          ]);
          expect(
            JSON.parse(await fsp.readFile(manifestPath, "utf8")).state["skills/proj-gamma"],
          ).toBeUndefined();
          await removeInternalCachePath(nodePath.join(downstreamSkillsDir, "proj-gamma"));

          const alphaV3 = '---\nname: "proj-alpha"\ndescription: "Alpha v3"\n---\n# Alpha V3\n';
          fakeUpstream.setRepo(ssoRepo, "main", "4444444444444444444444444444444444444444", [
            { path: "skills/proj-alpha/SKILL.md", bytes: enc(alphaV3), executable: false },
            { path: "skills/proj-beta/SKILL.md", bytes: enc(betaV2), executable: false },
            { path: "skills/proj-gamma/SKILL.md", bytes: enc(gammaV1), executable: false },
          ]);
          expect(
            (await invokeCli(["upstream", "apply", "private-ssot", "--sync"], layer)).status,
          ).toBe(0);
          const rPassiveManaged = await invokeCli(
            ["pull", "proj-alpha", "--into", downstreamSkillsDir, "--json"],
            layer,
          );
          expect(rPassiveManaged.status).toBe(0);
          expect(JSON.parse(rPassiveManaged.stdout).manifestUpdated).toBe(true);
          expect(spawnSync("git", ["add", "-A"], { cwd: downstreamRepo }).status).toBe(0);
          expect(
            spawnSync("git", ["commit", "-q", "-m", "chore: passive sync alpha v3"], {
              cwd: downstreamRepo,
            }).status,
          ).toBe(0);
          expect((await invokeCli(["pull", "--check"], layer)).status).toBe(0);

          // 9) Object overrides (`as`, custom `into`, `withRequires`, `bakePatch`), `--manifest <dir>`, missing/diverged stale prune & `--save --prune` safety
          expect(
            (await invokeCli(["set", "proj-beta", "--require", "proj-gamma"], layer)).status,
          ).toBe(0);
          const overrideManifestObj = {
            schemaVersion: 1,
            into: "skills",
            defaults: { withRequires: false, bakePatch: true },
            skills: [
              "proj-alpha",
              {
                name: "private-ssot/proj-beta",
                as: "beta-custom",
                into: "alt-skills",
                withRequires: true,
                bakePatch: false,
              },
            ],
            state: JSON.parse(await fsp.readFile(manifestPath, "utf8")).state,
          };
          await fsp.writeFile(
            manifestPath,
            `${JSON.stringify(overrideManifestObj, null, 2)}\n`,
            "utf8",
          );
          const rCheckMissing = await invokeCli(["pull", "--check"], layer);
          expect(rCheckMissing.status).toBe(3);
          expect(rCheckMissing.stdout).toContain("[missing]");

          const rApplyOverrides = await invokeCli(["pull", "--manifest", downstreamRepo], layer);
          expect(rApplyOverrides.status).toBe(0);
          expect(rApplyOverrides.stdout).toContain("Updated manifest:");
          expect(
            await fsp.readFile(
              nodePath.join(downstreamRepo, "alt-skills", "beta-custom", "SKILL.md"),
              "utf8",
            ),
          ).toContain("Beta v2");
          expect(
            await fsp.readFile(
              nodePath.join(downstreamRepo, "alt-skills", "proj-gamma", "SKILL.md"),
              "utf8",
            ),
          ).toBe(gammaV1);

          // Qualified/alias selector matching (`beta-custom` and `private-ssot/proj-alpha`)
          expect((await invokeCli(["pull", "beta-custom"], layer)).status).toBe(0);
          expect(
            (await invokeCli(["pull", "private-ssot/proj-alpha", "--save"], layer)).status,
          ).toBe(0);
          expect(spawnSync("git", ["add", "-A"], { cwd: downstreamRepo }).status).toBe(0);
          expect(
            spawnSync("git", ["commit", "-q", "-m", "chore: commit override skills"], {
              cwd: downstreamRepo,
            }).status,
          ).toBe(0);

          // Diverged stale directory + already_absent stale directory during `--check` and `--prune`
          await fsp.writeFile(
            nodePath.join(downstreamRepo, "alt-skills", "beta-custom", "SKILL.md"),
            `${betaV2}\nHand edited stale skill\n`,
            "utf8",
          );
          await removeInternalCachePath(nodePath.join(downstreamRepo, "alt-skills", "proj-gamma"));
          const shrunkManifest = JSON.parse(await fsp.readFile(manifestPath, "utf8"));
          shrunkManifest.skills = ["proj-alpha"];
          await fsp.writeFile(manifestPath, `${JSON.stringify(shrunkManifest, null, 2)}\n`, "utf8");
          expect(spawnSync("git", ["add", "-A"], { cwd: downstreamRepo }).status).toBe(0);
          expect(
            spawnSync("git", ["commit", "-q", "-m", "chore: shrink manifest with diverged stale"], {
              cwd: downstreamRepo,
            }).status,
          ).toBe(0);

          const rCheckDivStale = await invokeCli(["pull", "--check", "--prune"], layer);
          expect(rCheckDivStale.status).toBe(3);
          expect(rCheckDivStale.stdout).toContain("[diverged] proj-beta");
          expect((await invokeCli(["pull", "--prune", "--json"], layer)).status).toBe(2);
          const rForcePrune = await invokeCli(["pull", "--prune", "--force", "--json"], layer);
          expect(rForcePrune.status).toBe(0);
          expect(JSON.parse(rForcePrune.stdout).prunedCount).toBe(2);

          // 10) Custom new `--manifest <path> --into <dir> --save` creation
          const customManifest = nodePath.join(downstreamRepo, "custom.pull.json");
          expect(
            (
              await invokeCli(
                ["pull", "proj-gamma", "--manifest", customManifest, "--save", "--json"],
                layer,
              )
            ).status,
          ).toBe(2);
          expect(
            (
              await invokeCli(
                [
                  "pull",
                  "proj-gamma",
                  "--manifest",
                  customManifest,
                  "--into",
                  nodePath.join(downstreamRepo, "alt-skills"),
                  "--save",
                  "--json",
                ],
                layer,
              )
            ).status,
          ).toBe(0);

          // 10b) Multiple distinct `as` projections of the same skill, `.env` blockedFiles prune guard, empty `skills: []` prune & readonly `--check`
          await fsp.writeFile(
            customManifest,
            `${JSON.stringify(
              {
                schemaVersion: 1,
                into: "alt-skills",
                skills: [
                  { name: "proj-gamma", as: "gamma-one" },
                  { name: "proj-gamma", as: "gamma-two" },
                ],
                state: JSON.parse(await fsp.readFile(customManifest, "utf8")).state,
              },
              null,
              2,
            )}\n`,
            "utf8",
          );
          expect(
            (await invokeCli(["pull", "--manifest", customManifest, "--json"], layer)).status,
          ).toBe(0);
          expect(
            await fsp.readFile(
              nodePath.join(downstreamRepo, "alt-skills", "gamma-one", "SKILL.md"),
              "utf8",
            ),
          ).toBe(gammaV1);
          expect(
            await fsp.readFile(
              nodePath.join(downstreamRepo, "alt-skills", "gamma-two", "SKILL.md"),
              "utf8",
            ),
          ).toBe(gammaV1);

          // Put a gitignored `.env` inside stale `alt-skills/proj-gamma`: unforced `--prune` MUST refuse (`sensitive_files`)
          await fsp.writeFile(nodePath.join(downstreamRepo, ".gitignore"), ".env\n", "utf8");
          await fsp.writeFile(
            nodePath.join(downstreamRepo, "alt-skills", "proj-gamma", ".env"),
            "SECRET_KEY=123\n",
            "utf8",
          );
          expect(spawnSync("git", ["add", "-A"], { cwd: downstreamRepo }).status).toBe(0);
          expect(
            spawnSync("git", ["commit", "-q", "-m", "chore: dual gamma projections"], {
              cwd: downstreamRepo,
            }).status,
          ).toBe(0);
          const rBlockedEnvPrune = await invokeCli(
            ["pull", "--manifest", customManifest, "--prune", "--json"],
            layer,
          );
          expect(rBlockedEnvPrune.status).toBe(2);
          expect(JSON.parse(rBlockedEnvPrune.stdout).error.code).toBe("sensitive_files");
          expect(
            (
              await invokeCli(
                ["pull", "--manifest", customManifest, "--prune", "--force", "--json"],
                layer,
              )
            ).status,
          ).toBe(0);

          // Empty `skills: []` manifest retires remaining managed projections cleanly via `--prune`
          const emptySkillsManifest = JSON.parse(await fsp.readFile(customManifest, "utf8"));
          emptySkillsManifest.skills = [];
          await fsp.writeFile(
            customManifest,
            `${JSON.stringify(emptySkillsManifest, null, 2)}\n`,
            "utf8",
          );
          expect(spawnSync("git", ["add", "-A"], { cwd: downstreamRepo }).status).toBe(0);
          expect(
            spawnSync("git", ["commit", "-q", "-m", "chore: empty custom manifest"], {
              cwd: downstreamRepo,
            }).status,
          ).toBe(0);
          expect(
            (await invokeCli(["pull", "--manifest", customManifest, "--check"], layer)).status,
          ).toBe(3);
          expect(
            (await invokeCli(["pull", "--manifest", customManifest, "--prune", "--json"], layer))
              .status,
          ).toBe(0);
          expect(JSON.parse(await fsp.readFile(customManifest, "utf8")).state).toEqual({});

          // `pull --check` succeeds cleanly when host config is `readonly: true`
          const rawHostCfg = JSON.parse(await fsp.readFile(configPath, "utf8"));
          rawHostCfg.readonly = true;
          await fsp.writeFile(configPath, `${JSON.stringify(rawHostCfg, null, 2)}\n`, "utf8");
          expect((await invokeCli(["pull", "--check", "--json"], layer)).status).toBe(0);
          Reflect.deleteProperty(rawHostCfg, "readonly");
          await fsp.writeFile(configPath, `${JSON.stringify(rawHostCfg, null, 2)}\n`, "utf8");

          // 11) Flag conflict & schema/symlink security boundary rejections
          expect((await invokeCli(["pull", "--check", "--save"], layer)).status).toBe(2);
          expect((await invokeCli(["pull", "--clean"], layer)).status).toBe(2);
          expect(
            (
              await invokeCli(
                ["pull", "proj-alpha", nodePath.join(tmp, "leaf"), "--clean", "--save"],
                layer,
              )
            ).status,
          ).toBe(2);
          expect((await invokeCli(["pull", "--manifest", "   "], layer)).status).toBe(2);

          const outsideDir = nodePath.join(tmp, "outside-escape");
          await fsp.mkdir(outsideDir, { recursive: true });
          const symInRepo = nodePath.join(downstreamRepo, "sym-escape");
          await fsp.symlink(outsideDir, symInRepo);
          const symManifest = nodePath.join(downstreamRepo, "sym-manifest.json");
          await fsp.symlink(customManifest, symManifest);
          expect((await invokeCli(["pull", "--manifest", symManifest], layer)).status).toBe(2);

          const badManifest = nodePath.join(tmp, "bad-pull.json");
          for (const badPayload of [
            "{not-json",
            "[]",
            JSON.stringify({ schemaVersion: 1, into: "skills", skills: [], extra: 1 }),
            JSON.stringify({ schemaVersion: 2, into: "skills", skills: ["proj-alpha"] }),
            JSON.stringify({ schemaVersion: 1, into: "", skills: ["proj-alpha"] }),
            JSON.stringify({ schemaVersion: 1, into: "../escape", skills: ["proj-alpha"] }),
            JSON.stringify({ schemaVersion: 1, into: ".git/hooks", skills: ["proj-alpha"] }),
            JSON.stringify({
              schemaVersion: 1,
              into: "skills",
              defaults: [],
              skills: ["proj-alpha"],
            }),
            JSON.stringify({
              schemaVersion: 1,
              into: "skills",
              defaults: { unknownFlag: true },
              skills: ["proj-alpha"],
            }),
            JSON.stringify({ schemaVersion: 1, into: "skills", skills: "not-array" }),
            JSON.stringify({ schemaVersion: 1, into: "skills", skills: ["  "] }),
            JSON.stringify({ schemaVersion: 1, into: "skills", skills: [123] }),
            JSON.stringify({ schemaVersion: 1, into: "skills", skills: [{ bad: 1 }] }),
            JSON.stringify({ schemaVersion: 1, into: "skills", skills: [{ name: "" }] }),
            JSON.stringify({
              schemaVersion: 1,
              into: "skills",
              skills: [{ name: "proj-alpha", as: "../bad" }],
            }),
            JSON.stringify({
              schemaVersion: 1,
              into: "skills",
              skills: [{ name: "proj-alpha", into: "" }],
            }),
            JSON.stringify({
              schemaVersion: 1,
              into: "skills",
              skills: [{ name: "proj-alpha", bakePatch: "yes" }],
            }),
            JSON.stringify({ schemaVersion: 1, into: "skills", skills: ["proj-alpha"], state: [] }),
            JSON.stringify({
              schemaVersion: 1,
              into: "skills",
              skills: ["proj-alpha"],
              state: { "skills/proj-alpha": { skill: "proj-alpha", rev: "bad", tree: "bad" } },
            }),
            JSON.stringify({
              schemaVersion: 1,
              into: "skills",
              skills: ["proj-alpha"],
              state: {
                "skills/proj-alpha": {
                  skill: "proj-alpha",
                  rev: "0123456789abcdef",
                  tree: "0123456789abcdef",
                },
                "./skills/proj-alpha": {
                  skill: "proj-alpha",
                  rev: "0123456789abcdef",
                  tree: "0123456789abcdef",
                },
              },
            }),
            JSON.stringify({
              schemaVersion: 1,
              into: "skills",
              skills: ["proj-alpha"],
              state: {
                ".": {
                  skill: "proj-alpha",
                  rev: "0123456789abcdef",
                  tree: "0123456789abcdef",
                },
              },
            }),
            JSON.stringify({
              schemaVersion: 1,
              into: "skills",
              skills: ["proj-alpha"],
              state: {
                "skills/proj-alpha": {
                  skill: "proj-alpha",
                  rev: "0123456789abcdef",
                  tree: "0123456789abcdef",
                  extraField: true,
                },
              },
            }),
          ]) {
            await fsp.writeFile(badManifest, badPayload, "utf8");
            expect(
              (await invokeCli(["pull", "--manifest", badManifest, "--json"], layer)).status,
            ).toBe(2);
          }

          const symEscapeManifest = nodePath.join(downstreamRepo, "escape-via-sym.json");
          await fsp.writeFile(
            symEscapeManifest,
            JSON.stringify({
              schemaVersion: 1,
              into: "sym-escape/skills",
              skills: ["proj-alpha"],
            }),
            "utf8",
          );
          expect(
            (await invokeCli(["pull", "--manifest", symEscapeManifest, "--json"], layer)).status,
          ).toBe(2);
        } finally {
          process.chdir(prevCwd);
          if (prevHome === undefined) Reflect.deleteProperty(process.env, "NTN_SKILLS_HOME");
          else process.env.NTN_SKILLS_HOME = prevHome;
          if (prevCfg === undefined) Reflect.deleteProperty(process.env, "NTN_SKILLS_CONFIG");
          else process.env.NTN_SKILLS_CONFIG = prevCfg;
          if (prevTok === undefined) Reflect.deleteProperty(process.env, "NOTION_TOKEN");
          else process.env.NOTION_TOKEN = prevTok;
        }
      });
    } finally {
      await removeInternalCachePath(tmp).catch(() => undefined);
      await cleanupSandboxTrashBucket(tmp);
    }
  });
});
