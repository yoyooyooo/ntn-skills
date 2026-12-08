import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as nodePath from "node:path";
import { TEST_LIBRARY_ID, removeInternalCachePath } from "@ntn-skills/core";
import { Effect } from "effect";
import { FakeUpstreamBackend } from "../../core/test/fakes.ts";
import { cleanupSandboxTrashBucket, withProcessEnvLock } from "../../core/test/preload.ts";
import { WireNotionTransportTwin } from "../../core/test/wire-notion-twin.ts";
import { runCli } from "../src/main.ts";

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
        expect(rInfoMiss.status).toBe(1);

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
        expect(rInfoPath.stdout.trim()).toContain("store");

        const rLoadPath = await invokeCli(["load", "native-two", "--path-only"], layer);
        expect(rLoadPath.status).toBe(0);
        expect(rLoadPath.stdout.trim()).toContain("store");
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
          "https://git-internal.tailnet-demo.ts.net/acme/team-docs.git",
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
            "https://git-internal.tailnet-demo.ts.net/acme/team-docs.git",
            "--name",
            "team-docs",
            "--ref",
            "master",
            "--profiles",
            "company",
          ],
          layer,
        );
        expect(rAddCompany.status).toBe(0);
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
});
