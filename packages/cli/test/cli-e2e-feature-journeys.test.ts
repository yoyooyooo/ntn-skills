import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as nodePath from "node:path";
import {
  NotionPort,
  StoreLiveLayer,
  TEST_LIBRARY_ID,
  UpstreamLiveLayer,
  removeInternalCachePath,
} from "@ntn-skills/core";
import { Effect, Layer } from "effect";
import { cleanupSandboxTrashBucket } from "../../core/test/preload.ts";
import { WireNotionTransportTwin } from "../../core/test/wire-notion-twin.ts";
import { runCli } from "../src/main.ts";

let e2eCliMutex: Promise<unknown> = Promise.resolve();

async function invokeCliE2E(
  argv: ReadonlyArray<string>,
  coreLayer: any,
): Promise<{ readonly status: number; readonly stdout: string; readonly stderr: string }> {
  const prev = e2eCliMutex;
  let release!: () => void;
  e2eCliMutex = new Promise<void>((r) => {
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

  console.log = (...args: unknown[]) => outChunks.push(args.map(String).join(" "));
  console.error = (...args: unknown[]) => errChunks.push(args.map(String).join(" "));
  console.warn = (...args: unknown[]) => errChunks.push(args.map(String).join(" "));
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

function initBareAndClone(
  remotesDir: string,
  rootDir: string,
  name: string,
): {
  readonly bareDir: string;
  readonly workDir: string;
} {
  const bareDir = nodePath.join(remotesDir, `${name}.git`);
  const workDir = nodePath.join(rootDir, `work-${name}`);
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: "Verify",
    GIT_AUTHOR_EMAIL: "verify@ntn-skills.local",
    GIT_COMMITTER_NAME: "Verify",
    GIT_COMMITTER_EMAIL: "verify@ntn-skills.local",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  execFileSync("git", ["init", "--bare", "-q", "-b", "main", bareDir], { env: gitEnv });
  execFileSync("git", ["-C", bareDir, "config", "uploadpack.allowReachableSHA1InWant", "true"], {
    env: gitEnv,
  });
  execFileSync("git", ["-C", bareDir, "config", "uploadpack.allowAnySHA1InWant", "true"], {
    env: gitEnv,
  });
  execFileSync("git", ["init", "-q", "-b", "main", workDir], { env: gitEnv });
  execFileSync("git", ["-C", workDir, "config", "user.name", "Verify"], { env: gitEnv });
  execFileSync("git", ["-C", workDir, "config", "user.email", "verify@ntn-skills.local"], {
    env: gitEnv,
  });
  execFileSync("git", ["-C", workDir, "remote", "add", "origin", `file://${bareDir}`], {
    env: gitEnv,
  });
  return { bareDir, workDir };
}

describe("Codified E2E CLI journeys across bare Git remotes & Wire-Twin", () => {
  test("Full 7-journey CLI lifecycle across real bare Git remotes, Wire-Twin & all CLI subcommands", async () => {
    const tmp = await fsp.mkdtemp(nodePath.join(os.tmpdir(), "ntn-cli-e2e-journeys-"));
    try {
      const homeDir = nodePath.join(tmp, "home");
      const configDir = nodePath.join(tmp, "config");
      const configPath = nodePath.join(configDir, "config.json");
      const exportAgents = nodePath.join(tmp, "export-agents");
      const exportCopy = nodePath.join(tmp, "export-copy");
      const remotesDir = nodePath.join(tmp, "remotes");
      await fsp.mkdir(configDir, { recursive: true });
      await fsp.mkdir(remotesDir, { recursive: true });
      await fsp.writeFile(
        nodePath.join(configDir, "credentials.env"),
        "NOTION_TOKEN=ntn_wire_twin_token\n",
        { mode: 0o600 },
      );

      const repoA = initBareAndClone(remotesDir, tmp, "a");
      const repoB = initBareAndClone(remotesDir, tmp, "b");
      await fsp.writeFile(nodePath.join(repoA.workDir, "README.md"), "# repo-a\n", "utf8");
      execFileSync("git", ["-C", repoA.workDir, "add", "README.md"]);
      execFileSync("git", ["-C", repoA.workDir, "commit", "-q", "-m", "init a"]);
      execFileSync("git", ["-C", repoA.workDir, "push", "-q", "-u", "origin", "main"]);

      await fsp.writeFile(nodePath.join(repoB.workDir, "README.md"), "# repo-b\n", "utf8");
      execFileSync("git", ["-C", repoB.workDir, "add", "README.md"]);
      execFileSync("git", ["-C", repoB.workDir, "commit", "-q", "-m", "init b"]);
      execFileSync("git", ["-C", repoB.workDir, "push", "-q", "-u", "origin", "main"]);

      const twin = new WireNotionTransportTwin();
      twin.seedRootPage(TEST_LIBRARY_ID);
      const storeLayer = StoreLiveLayer({ homeDir, configPath });
      const layer = Layer.mergeAll(
        storeLayer,
        Layer.succeed(NotionPort, twin.toNotionService({ homeDir, configPath })),
        UpstreamLiveLayer.pipe(Layer.provide(storeLayer)),
      );

      const rInit = await invokeCliE2E(
        [
          "init",
          "--root",
          TEST_LIBRARY_ID,
          "--export",
          exportAgents,
          "--export",
          `${exportCopy}:copy`,
          "--no-seed-self",
          "--json",
        ],
        layer,
      );
      expect(rInit.status).toBe(0);

      const depDir = nodePath.join(tmp, "src-dep");
      const mainDir = nodePath.join(tmp, "src-main");
      await fsp.mkdir(depDir, { recursive: true });
      await fsp.mkdir(nodePath.join(mainDir, "scripts"), { recursive: true });
      await fsp.writeFile(
        nodePath.join(depDir, "SKILL.md"),
        '---\nname: "verify-dep"\ndescription: "Dependency skill"\n---\n# Verify Dep\n',
        "utf8",
      );
      await fsp.writeFile(
        nodePath.join(mainDir, "SKILL.md"),
        '---\nname: "verify-flow"\ndescription: "Draft flow"\n---\n# Verify Flow\nUse OldEditor.\n',
        "utf8",
      );
      await fsp.writeFile(
        nodePath.join(mainDir, "scripts/check.sh"),
        "#!/usr/bin/env bash\necho ok\n",
        { mode: 0o755 },
      );

      const rNewDep = await invokeCliE2E(
        ["new", depDir, "--discoverable", "--no-adopt", "--json"],
        layer,
      );
      expect(rNewDep.status).toBe(0);
      const rNewMain = await invokeCliE2E(
        ["new", mainDir, "--always", "--scenes", "automation", "--no-adopt", "--json"],
        layer,
      );
      expect(rNewMain.status).toBe(0);
      const origId = JSON.parse(rNewMain.stdout).skillId as string;

      const rEdit1 = await invokeCliE2E(["edit", "verify-flow", "--json"], layer);
      expect(rEdit1.status).toBe(0);
      const wdir1 = JSON.parse(rEdit1.stdout).workdir as string;
      await fsp.appendFile(nodePath.join(wdir1, "SKILL.md"), "\nEdited in workdir.\n", "utf8");
      const rDiff = await invokeCliE2E(["diff", wdir1, "--remote", "--json"], layer);
      expect(rDiff.status).toBe(0);
      const rPush = await invokeCliE2E(["push", wdir1, "--json"], layer);
      expect(rPush.status).toBe(0);

      const rBadPatch = await invokeCliE2E(
        ["set", "verify-flow", "--patch", '@repalce "a" => "b"'],
        layer,
      );
      expect(rBadPatch.status).toBe(2);

      const rZeroPatch = await invokeCliE2E(
        ["set", "verify-flow", "--patch", '@replace "MissingPhraseXYZ" => "X"'],
        layer,
      );
      expect(rZeroPatch.status).toBe(0);
      const rDocWarn = await invokeCliE2E(["doctor", "--json"], layer);
      expect(
        JSON.parse(rDocWarn.stdout).checks.find((c: any) => c.name === "local_patches")?.status,
      ).toBe("warn");

      const rSetValid = await invokeCliE2E(
        [
          "set",
          "verify-flow",
          "--require",
          "verify-dep",
          "--description",
          "Locked flow description",
          "--patch",
          '@replace "OldEditor" => "CodingAgent"',
        ],
        layer,
      );
      expect(rSetValid.status).toBe(0);

      expect((await fsp.lstat(nodePath.join(exportAgents, "verify-flow"))).isSymbolicLink()).toBe(
        true,
      );
      expect(
        (await fsp.stat(nodePath.join(exportCopy, "verify-flow/.ntn-managed-copy.json"))).isFile(),
      ).toBe(true);
      const adhocExport = nodePath.join(tmp, "export-adhoc");
      const rExp = await invokeCliE2E(
        ["export", "--to", adhocExport, "--skills", "verify-flow", "--json"],
        layer,
      );
      expect(rExp.status).toBe(0);

      const rGrad = await invokeCliE2E(
        [
          "graduate",
          "verify-flow",
          "--to-repo",
          repoA.workDir,
          "--source",
          "repo-a",
          "--subdir",
          "skills/ops",
          "--push",
          "--json",
        ],
        layer,
      );
      expect(rGrad.status).toBe(0);
      const gradMd = await fsp.readFile(
        nodePath.join(repoA.workDir, "skills/ops/verify-flow/SKILL.md"),
        "utf8",
      );
      expect(gradMd).toContain("Use CodingAgent.");

      const rMig = await invokeCliE2E(
        [
          "migrate",
          "verify-flow",
          "--to-repo",
          repoB.workDir,
          "--source",
          "repo-b",
          "--from-repo",
          repoA.workDir,
          "--push",
          "--json",
        ],
        layer,
      );
      expect(rMig.status).toBe(0);

      const rUpCheck = await invokeCliE2E(["upstream", "check", "--json"], layer);
      expect(rUpCheck.status).toBe(0);
      const rUpApply = await invokeCliE2E(["upstream", "apply", "--json"], layer);
      expect(rUpApply.status).toBe(0);

      const rDetach = await invokeCliE2E(
        ["detach", "verify-flow", "--rm-from-repo", repoB.workDir, "--push", "--json"],
        layer,
      );
      expect(rDetach.status).toBe(0);
      const rInfoDetached = await invokeCliE2E(["info", "verify-flow", "--json"], layer);
      const detachedInfo = JSON.parse(rInfoDetached.stdout);
      expect(detachedInfo.skillId).toBe(origId);
      expect(detachedInfo.originSourceId).toBeNull();

      const extRepo = initBareAndClone(remotesDir, tmp, "ext");
      await fsp.mkdir(nodePath.join(extRepo.workDir, "skills/ext-alpha"), { recursive: true });
      await fsp.writeFile(
        nodePath.join(extRepo.workDir, "skills/ext-alpha/SKILL.md"),
        '---\nname: "ext-alpha"\ndescription: "External skill"\n---\n# Ext Alpha\n',
        "utf8",
      );
      execFileSync("git", ["-C", extRepo.workDir, "add", "-A"]);
      execFileSync("git", ["-C", extRepo.workDir, "commit", "-q", "-m", "seed ext-alpha"]);
      execFileSync("git", ["-C", extRepo.workDir, "push", "-q", "-u", "origin", "main"]);

      const rSrcAdd = await invokeCliE2E(
        [
          "source",
          "add",
          `file://${extRepo.bareDir}`,
          "--name",
          "ext-src",
          "--root",
          "skills",
          "--discoverable",
          "--json",
        ],
        layer,
      );
      expect(rSrcAdd.status).toBe(0);
      expect((await invokeCliE2E(["source", "list", "--json"], layer)).status).toBe(0);
      expect((await invokeCliE2E(["source", "info", "ext-src", "--json"], layer)).status).toBe(0);
      expect(
        (await invokeCliE2E(["source", "set", "ext-src", "--policy", "track"], layer)).status,
      ).toBe(0);
      expect((await invokeCliE2E(["source", "sync", "ext-src", "--json"], layer)).status).toBe(0);
      expect(
        (
          await invokeCliE2E(
            ["attach", "--source", "ext-src", "--all-matching", "--dry-run", "--json"],
            layer,
          )
        ).status,
      ).toBe(0);
      expect((await invokeCliE2E(["reset-overlay", "ext-alpha"], layer)).status).toBe(0);

      expect((await invokeCliE2E(["sync", "--dry-run", "--json"], layer)).status).toBe(0);
      expect((await invokeCliE2E(["find", "verify", "--json"], layer)).status).toBe(0);
      expect((await invokeCliE2E(["load", "verify-dep", "--path-only"], layer)).status).toBe(0);
      expect((await invokeCliE2E(["info", "verify-flow", "--path"], layer)).status).toBe(0);
      const zipOut = nodePath.join(tmp, "verify-flow.zip");
      expect((await invokeCliE2E(["pack", "verify-flow", "-o", zipOut], layer)).status).toBe(0);

      const rEdit2 = await invokeCliE2E(["edit", "verify-dep", "--json"], layer);
      const wdir2 = JSON.parse(rEdit2.stdout).workdir as string;
      expect((await invokeCliE2E(["work", "list", "--json"], layer)).status).toBe(0);
      expect((await invokeCliE2E(["abort", wdir2], layer)).status).toBe(0);
      expect((await invokeCliE2E(["work", "clean", "--days", "7", "--json"], layer)).status).toBe(
        0,
      );
      expect(
        (
          await invokeCliE2E(
            ["pull", "verify-dep", nodePath.join(tmp, "pulled-dep"), "--clean"],
            layer,
          )
        ).status,
      ).toBe(0);
      expect((await invokeCliE2E(["status", "--days", "30", "--json"], layer)).status).toBe(0);
      expect((await invokeCliE2E(["telemetry", "--hours", "24", "--json"], layer)).status).toBe(0);
      expect((await invokeCliE2E(["rm", "verify-dep", "--json"], layer)).status).toBe(2);
      expect((await invokeCliE2E(["rm", "verify-dep", "--force", "--json"], layer)).status).toBe(0);
      expect((await invokeCliE2E(["mcp", "--help"], layer)).status).toBe(0);

      const bundledDest = nodePath.join(tmp, "export-bundled");
      expect((await invokeCliE2E(["skill", "--path"], layer)).status).toBe(0);
      expect(
        (await invokeCliE2E(["skill", "--install", "--dest", bundledDest, "--json"], layer)).status,
      ).toBe(0);
      expect(
        (await invokeCliE2E(["skill", "--uninstall", "--dest", bundledDest, "--json"], layer))
          .status,
      ).toBe(0);
      expect((await invokeCliE2E(["schedule", "run", "sync", "--json"], layer)).status).toBe(0);
      expect((await invokeCliE2E(["schedule", "export", "dagu"], layer)).status).toBe(0);
      expect((await invokeCliE2E(["schedule", "status", "--json"], layer)).status).toBe(0);
      expect((await invokeCliE2E(["schedule", "install", "--help"], layer)).status).toBe(0);
      expect((await invokeCliE2E(["schedule", "uninstall", "--help"], layer)).status).toBe(0);
    } finally {
      await removeInternalCachePath(tmp).catch(() => undefined);
      await cleanupSandboxTrashBucket(tmp);
    }
  });

  test("Multi-source & cross-profile load/pack/info E2E contract: fail-closed duplicate_name, --all-profiles & export/by-name isolation", async () => {
    const tmp = await fsp.mkdtemp(nodePath.join(os.tmpdir(), "ntn-cli-e2e-multisource-"));
    try {
      const homeDir = nodePath.join(tmp, "home");
      const configDir = nodePath.join(tmp, "config");
      const configPath = nodePath.join(configDir, "config.json");
      const exportAgents = nodePath.join(tmp, "export-agents");
      const exportCopy = nodePath.join(tmp, "export-copy");
      const remotesDir = nodePath.join(tmp, "remotes");
      await fsp.mkdir(configDir, { recursive: true });
      await fsp.mkdir(remotesDir, { recursive: true });
      await fsp.writeFile(
        nodePath.join(configDir, "credentials.env"),
        "NOTION_TOKEN=ntn_wire_twin_token\n",
        { mode: 0o600 },
      );

      const seedRemoteSkillRepo = async (
        repoSlug: string,
        skills: ReadonlyArray<{ readonly slug: string; readonly heading: string }>,
      ) => {
        const repo = initBareAndClone(remotesDir, tmp, repoSlug);
        for (const sk of skills) {
          const skDir = nodePath.join(repo.workDir, "skills", sk.slug);
          await fsp.mkdir(skDir, { recursive: true });
          await fsp.writeFile(
            nodePath.join(skDir, "SKILL.md"),
            `---\nname: "${sk.slug}"\ndescription: "${sk.heading} skill"\n---\n# ${sk.heading}\n`,
            "utf8",
          );
        }
        execFileSync("git", ["-C", repo.workDir, "add", "-A"]);
        execFileSync("git", ["-C", repo.workDir, "commit", "-q", "-m", `seed ${repoSlug}`]);
        execFileSync("git", ["-C", repo.workDir, "push", "-q", "-u", "origin", "main"]);
        return repo;
      };

      const alphaRepo = await seedRemoteSkillRepo("alpha", [
        { slug: "deploy-kit", heading: "Alpha Deploy" },
      ]);
      const betaRepo = await seedRemoteSkillRepo("beta", [
        { slug: "deploy-kit", heading: "Beta Deploy" },
      ]);
      const teamRepo = await seedRemoteSkillRepo("team", [
        { slug: "deploy-kit", heading: "Team Deploy" },
        { slug: "team-only", heading: "Team Only" },
      ]);

      const twin = new WireNotionTransportTwin();
      twin.seedRootPage(TEST_LIBRARY_ID);
      const storeLayer = StoreLiveLayer({ homeDir, configPath });
      const layer = Layer.mergeAll(
        storeLayer,
        Layer.succeed(NotionPort, twin.toNotionService({ homeDir, configPath })),
        UpstreamLiveLayer.pipe(Layer.provide(storeLayer)),
      );

      expect(
        (
          await invokeCliE2E(
            [
              "init",
              "--root",
              TEST_LIBRARY_ID,
              "--export",
              exportAgents,
              "--export",
              `${exportCopy}:copy`,
              "--profile",
              "default",
              "--no-seed-self",
              "--json",
            ],
            layer,
          )
        ).status,
      ).toBe(0);

      expect(
        (
          await invokeCliE2E(
            [
              "source",
              "add",
              `file://${alphaRepo.bareDir}`,
              "--name",
              "alpha-src",
              "--always",
              "--profiles",
              "default",
              "--json",
            ],
            layer,
          )
        ).status,
      ).toBe(0);
      expect((await invokeCliE2E(["set", "alpha-src/deploy-kit", "--disable"], layer)).status).toBe(
        0,
      );

      expect(
        (
          await invokeCliE2E(
            [
              "source",
              "add",
              `file://${betaRepo.bareDir}`,
              "--name",
              "beta-src",
              "--visibility",
              "manual",
              "--profiles",
              "default",
              "--json",
            ],
            layer,
          )
        ).status,
      ).toBe(0);
      expect((await invokeCliE2E(["set", "beta-src/deploy-kit", "--disable"], layer)).status).toBe(
        0,
      );

      expect(
        (
          await invokeCliE2E(
            [
              "source",
              "add",
              `file://${teamRepo.bareDir}`,
              "--name",
              "team-src",
              "--always",
              "--profiles",
              "team",
              "--json",
            ],
            layer,
          )
        ).status,
      ).toBe(0);

      expect(
        (
          await invokeCliE2E(
            ["set", "alpha-src/deploy-kit", "beta-src/deploy-kit", "--enable"],
            layer,
          )
        ).status,
      ).toBe(0);
      expect((await invokeCliE2E(["sync", "--full", "--json"], layer)).status).toBe(0);

      for (const bad of ["/deploy-kit", "deploy-kit/", "$$deploy-kit", "alpha-src/deploy-kit/x"]) {
        const rBad = await invokeCliE2E(["load", bad, "--path-only"], layer);
        expect(rBad.status).toBe(2);
        expect(rBad.stderr).toContain("[ConfigError]");
      }

      const rAmbLoad = await invokeCliE2E(["load", "deploy-kit"], layer);
      expect(rAmbLoad.status).toBe(2);
      expect(rAmbLoad.stderr).toContain("[ConflictError]");
      expect(rAmbLoad.stderr).toContain("alpha-src/deploy-kit, beta-src/deploy-kit");
      const rAmbPack = await invokeCliE2E(
        ["pack", "deploy-kit", "-o", nodePath.join(tmp, "amb.zip")],
        layer,
      );
      expect(rAmbPack.status).toBe(2);
      expect(rAmbPack.stderr).toContain("[ConflictError]");
      const rAmbInfo = await invokeCliE2E(["info", "deploy-kit"], layer);
      expect(rAmbInfo.status).toBe(2);
      expect(rAmbInfo.stderr).toContain("[ConflictError]");
      const rAmbAllInfo = await invokeCliE2E(["info", "deploy-kit", "--all-profiles"], layer);
      expect(rAmbAllInfo.status).toBe(2);
      expect(rAmbAllInfo.stderr).toContain(
        "alpha-src/deploy-kit, beta-src/deploy-kit, team-src/deploy-kit",
      );

      expect((await invokeCliE2E(["set", "beta-src/deploy-kit", "--disable"], layer)).status).toBe(
        0,
      );
      expect((await invokeCliE2E(["sync", "--full", "--json"], layer)).status).toBe(0);

      const exportAgentsBefore = (await fsp.readdir(exportAgents)).sort();
      const exportCopyBefore = (await fsp.readdir(exportCopy)).sort();
      expect(exportAgentsBefore).not.toContain("team-only");
      expect(exportCopyBefore).not.toContain("team-only");
      const byNameDeployBefore = await fsp.realpath(
        nodePath.join(homeDir, "by-name", "deploy-kit"),
      );
      expect(
        await fsp.readFile(nodePath.join(homeDir, "by-name", "deploy-kit", "SKILL.md"), "utf8"),
      ).toContain("# Alpha Deploy");

      const rTeam = await invokeCliE2E(["load", "team-src/deploy-kit", "--path-only"], layer);
      expect(rTeam.status).toBe(0);
      const teamStorePath = rTeam.stdout.trim().split("\n").pop()!.trim();
      expect(await fsp.readFile(nodePath.join(teamStorePath, "SKILL.md"), "utf8")).toContain(
        "# Team Deploy",
      );
      expect(
        await fsp.readFile(
          nodePath.join(homeDir, "by-source", "team-src", "deploy-kit", "SKILL.md"),
          "utf8",
        ),
      ).toContain("# Team Deploy");

      const rTeamOnly = await invokeCliE2E(["load", "team-only", "--path-only"], layer);
      expect(rTeamOnly.status).toBe(0);
      expect(
        await fsp.readFile(
          nodePath.join(homeDir, "by-source", "team-src", "team-only", "SKILL.md"),
          "utf8",
        ),
      ).toContain("# Team Only");

      expect(
        (await invokeCliE2E(["load", "team-src/deploy-kit", "--path-only"], layer)).status,
      ).toBe(0);
      expect((await invokeCliE2E(["info", "team-src/deploy-kit", "--json"], layer)).status).toBe(0);
      expect((await invokeCliE2E(["sync", "--json"], layer)).status).toBe(0);
      expect(
        await fsp.readFile(
          nodePath.join(homeDir, "by-source", "team-src", "deploy-kit", "SKILL.md"),
          "utf8",
        ),
      ).toContain("# Team Deploy");

      expect((await fsp.readdir(exportAgents)).sort()).toEqual(exportAgentsBefore);
      expect((await fsp.readdir(exportCopy)).sort()).toEqual(exportCopyBefore);
      expect(
        await fsp.readFile(nodePath.join(exportAgents, "deploy-kit", "SKILL.md"), "utf8"),
      ).toContain("# Alpha Deploy");
      expect(
        await fsp.readFile(nodePath.join(exportCopy, "deploy-kit", "SKILL.md"), "utf8"),
      ).toContain("# Alpha Deploy");
      expect(await fsp.realpath(nodePath.join(homeDir, "by-name", "deploy-kit"))).toBe(
        byNameDeployBefore,
      );
      expect(
        await fsp
          .lstat(nodePath.join(homeDir, "by-name", "team-only"))
          .then(() => true)
          .catch(() => false),
      ).toBe(false);
    } finally {
      await removeInternalCachePath(tmp).catch(() => undefined);
      await cleanupSandboxTrashBucket(tmp);
    }
  });
});
