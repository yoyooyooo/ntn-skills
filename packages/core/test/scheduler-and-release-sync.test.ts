import { describe, expect, test } from "bun:test";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as nodePath from "node:path";
import { fileURLToPath } from "node:url";
import { Effect } from "effect";
import {
  AuthError,
  ConflictError,
  PRODUCTION_LIBRARY_ID,
  TEST_LIBRARY_ID,
  classifyErrorExitCode,
  createNewSkillCommand,
  exportScheduleTemplateCommand,
  initLibraryCommand,
  installScheduleCommand,
  isMacOsTccProtectedPath,
  parseDailyClock,
  parseDurationSeconds,
  reconcileLocalUpstreamsCommand,
  removeInternalCachePath,
  runScheduledJobCommand,
  sha256Hex,
  statusScheduleCommand,
  syncReleaseSnapshotIdempotent,
  uninstallScheduleCommand,
} from "../src/core.public.ts";
import { FakeUpstreamBackend } from "./fakes.ts";
import { cleanupSandboxTrashBucket } from "./preload.ts";
import { WireNotionTransportTwin } from "./wire-notion-twin.ts";

const repoRoot = nodePath.resolve(nodePath.dirname(fileURLToPath(import.meta.url)), "../../..");

describe("Scheduler release snapshot, clean-room preflight, Dagu SSoT & local_upstreams contracts", () => {
  test.concurrent(
    "1. ops/dagu/ntn-skills-upstream-sync.yaml stays byte-identical to exportScheduleTemplateCommand({ target: 'dagu' })",
    async () => {
      const tmpRoot = await fsp.mkdtemp(nodePath.join(os.tmpdir(), "ntn-sched-dagu-"));
      try {
        const twin = new WireNotionTransportTwin();
        twin.seedRootPage(TEST_LIBRARY_ID);
        const layer = twin.makeCoreWireLayer({
          homeDir: nodePath.join(tmpRoot, "home"),
          configPath: nodePath.join(tmpRoot, "config.json"),
          fakeUpstream: new FakeUpstreamBackend(),
        });
        const run = <A, E>(eff: Effect.Effect<A, E, any>) =>
          Effect.runPromise(eff.pipe(Effect.provide(layer)));

        await run(
          initLibraryCommand({
            rootPageId: TEST_LIBRARY_ID,
            exportDirs: [nodePath.join(tmpRoot, "exp")],
          }),
        );
        const exported = await run(
          exportScheduleTemplateCommand({
            target: "dagu",
            libraryId: TEST_LIBRARY_ID,
            every: "2h",
          }),
        );
        const committedYaml = await fsp.readFile(
          nodePath.join(repoRoot, "ops/dagu/ntn-skills-upstream-sync.yaml"),
          "utf8",
        );
        expect(exported.content.replace(TEST_LIBRARY_ID, "${NTN_SKILLS_LIBRARY_ID}")).toBe(
          committedYaml,
        );

        const gha = await run(
          exportScheduleTemplateCommand({
            target: "github-actions",
            libraryId: TEST_LIBRARY_ID,
            every: "45m",
          }),
        );
        expect(gha.content).toContain("actions/checkout@v7");
        expect(gha.content).toContain("*/45 * * * *");
        expect(Effect.runSync(Effect.result(parseDurationSeconds("bad-dur")))._tag).toBe("Failure");
        expect(Effect.runSync(Effect.result(parseDurationSeconds("15s")))._tag).toBe("Failure");
        expect(Effect.runSync(Effect.result(parseDailyClock("not-a-clock")))._tag).toBe("Failure");
        expect(Effect.runSync(Effect.result(parseDailyClock("25:61")))._tag).toBe("Failure");
        expect(classifyErrorExitCode(null)).toBe(1);
        expect(classifyErrorExitCode({ _tag: "StoreError", message: "disk full" })).toBe(1);
      } finally {
        await removeInternalCachePath(tmpRoot).catch(() => undefined);
        await cleanupSandboxTrashBucket(tmpRoot);
      }
    },
  );

  test.concurrent(
    "2. syncReleaseSnapshotIdempotent: retires stale packages/cli/assets while syncing skills/ntn-skills/SKILL.md, skips unchanged bun.lock, trashes duplicate typebox & protects git-backed scripts/",
    async () => {
      const tmpRoot = await fsp.mkdtemp(nodePath.join(os.tmpdir(), "ntn-rel-snap-"));
      try {
        const srcRepo = nodePath.join(tmpRoot, "src-repo");
        const relGit = nodePath.join(tmpRoot, "rel-git");
        const relPlain = nodePath.join(tmpRoot, "rel-plain");
        const lockContent = "lockfile-v1-content\n";
        const lockSha = sha256Hex(new TextEncoder().encode(lockContent));

        for (const d of [
          "packages/core/src",
          "packages/cli/src",
          "packages/cli/assets/ntn-skills",
          "packages/pi-extension/src",
          "skills/ntn-skills",
          "skills/ntn-skills/scripts",
        ]) {
          await fsp.mkdir(nodePath.join(srcRepo, d), { recursive: true });
        }
        await fsp.writeFile(
          nodePath.join(srcRepo, "skills/ntn-skills/scripts/helper.sh"),
          "#!/bin/sh\necho ok\n",
          { mode: 0o755 },
        );
        await fsp.writeFile(nodePath.join(srcRepo, "package.json"), '{"name":"root"}\n', "utf8");
        await fsp.writeFile(nodePath.join(srcRepo, "bun.lock"), lockContent, "utf8");
        await fsp.writeFile(nodePath.join(srcRepo, "tsconfig.base.json"), "{}\n", "utf8");
        for (const pkg of ["core", "cli", "pi-extension"]) {
          await fsp.writeFile(
            nodePath.join(srcRepo, "packages", pkg, "package.json"),
            `{"name":"${pkg}"}\n`,
            "utf8",
          );
          await fsp.writeFile(
            nodePath.join(srcRepo, "packages", pkg, "tsconfig.json"),
            "{}\n",
            "utf8",
          );
          await fsp.writeFile(
            nodePath.join(srcRepo, "packages", pkg, "src", "index.ts"),
            `export const pkg = "${pkg}";\n`,
            "utf8",
          );
        }
        await fsp.writeFile(
          nodePath.join(srcRepo, "packages/cli/assets/ntn-skills/SKILL.md"),
          "# Bundled CLI Asset\n",
          "utf8",
        );
        await fsp.writeFile(
          nodePath.join(srcRepo, "skills/ntn-skills/SKILL.md"),
          "# Root Skill\n",
          "utf8",
        );

        // Case A: Git-backed releaseRoot with matching .bun-lock.sha256, stale src file, stale dist/, duplicate typebox, and scripts/
        await fsp.mkdir(nodePath.join(relGit, ".git"), { recursive: true });
        await fsp.mkdir(nodePath.join(relGit, "node_modules/typebox"), { recursive: true });
        await fsp.mkdir(nodePath.join(relGit, "packages/cli/dist"), { recursive: true });
        await fsp.mkdir(nodePath.join(relGit, "packages/cli/assets/ntn-skills"), {
          recursive: true,
        });
        await fsp.writeFile(
          nodePath.join(relGit, "packages/cli/assets/ntn-skills/SKILL.md"),
          "# Stale Build Artifact\n",
          "utf8",
        );
        await fsp.mkdir(nodePath.join(relGit, "packages/core/src"), { recursive: true });
        await fsp.mkdir(nodePath.join(relGit, "scripts"), { recursive: true });
        await fsp.writeFile(nodePath.join(relGit, "scripts/install.sh"), "#!/bin/sh\n", "utf8");
        await fsp.writeFile(
          nodePath.join(relGit, "packages/core/src/obsolete.ts"),
          "old\n",
          "utf8",
        );
        await fsp.writeFile(nodePath.join(relGit, ".bun-lock.sha256"), `${lockSha}\n`, "utf8");

        // Pass `/usr/bin/false` as bunBin to PROVE unchanged bun.lock triggers 0 `bun install` calls!
        await syncReleaseSnapshotIdempotent(srcRepo, relGit, "/usr/bin/false");

        expect(
          await fsp.readFile(nodePath.join(relGit, "skills/ntn-skills/SKILL.md"), "utf8"),
        ).toBe("# Root Skill\n");
        expect(
          await fsp
            .stat(nodePath.join(relGit, "packages/cli/assets"))
            .then(() => true)
            .catch(() => false),
        ).toBe(false);
        expect(
          await fsp
            .stat(nodePath.join(relGit, "packages/core/src/obsolete.ts"))
            .then(() => true)
            .catch(() => false),
        ).toBe(false);
        expect(
          await fsp
            .stat(nodePath.join(relGit, "packages/cli/dist"))
            .then(() => true)
            .catch(() => false),
        ).toBe(false);
        expect(
          await fsp
            .stat(nodePath.join(relGit, "node_modules/typebox"))
            .then(() => true)
            .catch(() => false),
        ).toBe(false);
        // Git-backed scripts/ MUST remain untouched!
        expect(
          await fsp
            .stat(nodePath.join(relGit, "scripts/install.sh"))
            .then(() => true)
            .catch(() => false),
        ).toBe(true);

        // Case B: Non-git snapshot releaseRoot prunes legacy scripts/ and runs mock bunBin once when node_modules is absent
        const mockBun = nodePath.join(tmpRoot, "mock-bun.sh");
        await fsp.writeFile(mockBun, "#!/bin/sh\nmkdir -p ./node_modules/.ok\nexit 0\n", {
          mode: 0o755,
        });
        await fsp.mkdir(nodePath.join(relPlain, "scripts"), { recursive: true });
        await fsp.writeFile(nodePath.join(relPlain, "scripts/legacy.sh"), "old\n", "utf8");
        await syncReleaseSnapshotIdempotent(srcRepo, relPlain, mockBun);
        expect(
          await fsp
            .stat(nodePath.join(relPlain, "scripts"))
            .then(() => true)
            .catch(() => false),
        ).toBe(false);
        expect(
          await fsp
            .stat(nodePath.join(relPlain, "node_modules/.ok"))
            .then(() => true)
            .catch(() => false),
        ).toBe(true);
        // Executable bit (0o755) MUST be preserved across release snapshot copy (#9)!
        const helperStat = await fsp.stat(
          nodePath.join(relPlain, "skills/ntn-skills/scripts/helper.sh"),
        );
        expect(helperStat.mode & 0o111).not.toBe(0);

        // Case C (#9): Pre-existing node_modules WITHOUT .bun-lock.sha256 MUST still run bun install once!
        const relUnverified = nodePath.join(tmpRoot, "rel-unverified");
        await fsp.mkdir(nodePath.join(relUnverified, "node_modules/partial"), { recursive: true });
        await syncReleaseSnapshotIdempotent(srcRepo, relUnverified, mockBun);
        expect(
          await fsp
            .stat(nodePath.join(relUnverified, "node_modules/.ok"))
            .then(() => true)
            .catch(() => false),
        ).toBe(true);

        // TCC path detection
        const home = process.env.HOME?.trim() || os.homedir();
        expect(
          isMacOsTccProtectedPath(
            nodePath.join(home, "Documents/code/ntn-skills"),
            nodePath.join(home, ".local/share/ntn-skills"),
          ),
        ).toBe(true);
        expect(
          isMacOsTccProtectedPath(
            nodePath.join(home, ".local/share/ntn-skills/release"),
            nodePath.join(home, ".local/share/ntn-skills"),
          ),
        ).toBe(false);
      } finally {
        await removeInternalCachePath(tmpRoot).catch(() => undefined);
        await cleanupSandboxTrashBucket(tmpRoot);
      }
    },
  );

  test.concurrent(
    "3. runScheduledJobCommand (sync / sync-full / upstream / failure classification), schedule status/uninstall, and local_upstreams dryRun/maxSources/AuthError",
    async () => {
      const tmpRoot = await fsp.mkdtemp(nodePath.join(os.tmpdir(), "ntn-sched-jobs-"));
      try {
        const homeDir = nodePath.join(tmpRoot, "home");
        const configPath = nodePath.join(tmpRoot, "config", "config.json");
        const exportDir = nodePath.join(tmpRoot, "exp");
        const twin = new WireNotionTransportTwin();
        twin.seedRootPage(TEST_LIBRARY_ID);
        const fakeUpstream = new FakeUpstreamBackend();
        const layer = twin.makeCoreWireLayer({ homeDir, configPath, fakeUpstream });
        const run = <A, E>(eff: Effect.Effect<A, E, any>) =>
          Effect.runPromise(eff.pipe(Effect.provide(layer)));

        await run(initLibraryCommand({ rootPageId: TEST_LIBRARY_ID, exportDirs: [exportDir] }));

        const rSync = await run(runScheduledJobCommand({ job: "sync" }));
        expect(rSync.ok).toBe(true);
        expect(rSync.exitCode).toBe(0);

        const rFull = await run(runScheduledJobCommand({ job: "sync-full" }));
        expect(rFull.ok).toBe(true);
        expect(rFull.summary).toContain("cleanedWorkdirs=");

        const rUp = await run(runScheduledJobCommand({ job: "upstream" }));
        expect(rUp.ok).toBe(true);

        // Unknown library triggers error catch branch -> exitCode 2
        const rFail = await run(
          runScheduledJobCommand({
            job: "sync",
            libraryId: "00000000-0000-4000-8000-000000000099",
          }),
        );
        expect(rFail.ok).toBe(false);
        expect(rFail.exitCode).toBe(2);

        // Unsupported OS platform on installScheduleCommand fails closed with ConfigError
        const winErr = await run(
          Effect.result(
            installScheduleCommand({
              platformOverride: "win32" as any,
              skipPreflight: true,
              skipOsActivation: true,
            }),
          ),
        );
        expect(winErr._tag).toBe("Failure");

        // Darwin & Linux optional upstream unit toggle + status + uninstall
        const launchDir = nodePath.join(tmpRoot, "LaunchAgents");
        const sysdDir = nodePath.join(tmpRoot, "systemd-user");
        const binLink = nodePath.join(tmpRoot, "bin", "ntn-skills");
        await fsp.mkdir(nodePath.dirname(binLink), { recursive: true });
        await fsp.symlink("/tmp/stale-wrapper-target", binLink);
        await fsp.mkdir(launchDir, { recursive: true });
        await fsp.writeFile(
          nodePath.join(launchDir, "com.yoyo.ntn-skills-sync.plist"),
          "<plist/>",
          "utf8",
        );
        const d1 = await run(
          installScheduleCommand({
            platformOverride: "darwin",
            launchAgentsDir: launchDir,
            binLinkPath: binLink,
            upstreamEvery: "2h",
            skipPreflight: true,
            skipOsActivation: true,
          }),
        );
        expect(d1.retiredUnits.some((u) => u.includes("com.yoyo.ntn-skills-sync"))).toBe(true);
        expect(d1.installedUnits.length).toBe(3);
        // Re-install without upstreamEvery retires optional io.ntn-skills.upstream.plist
        const d2 = await run(
          installScheduleCommand({
            platformOverride: "darwin",
            launchAgentsDir: launchDir,
            binLinkPath: binLink,
            skipPreflight: true,
            skipOsActivation: true,
          }),
        );
        expect(d2.installedUnits.length).toBe(2);
        const stDarwin = await run(
          statusScheduleCommand({
            platformOverride: "darwin",
            launchAgentsDir: launchDir,
            skipOsQuery: true,
          }),
        );
        expect(stDarwin.units.filter((u) => u.installed).length).toBe(2);
        const unDarwin = await run(
          uninstallScheduleCommand({
            platformOverride: "darwin",
            launchAgentsDir: launchDir,
            skipOsActivation: true,
          }),
        );
        expect(unDarwin.removedUnits.length).toBe(2);

        await run(
          installScheduleCommand({
            platformOverride: "linux",
            systemdUserDir: sysdDir,
            binLinkPath: binLink,
            upstreamEvery: "1h",
            skipPreflight: true,
            skipOsActivation: true,
          }),
        );
        await run(
          installScheduleCommand({
            platformOverride: "linux",
            systemdUserDir: sysdDir,
            binLinkPath: binLink,
            skipPreflight: true,
            skipOsActivation: true,
          }),
        );
        const stLinux = await run(
          statusScheduleCommand({
            platformOverride: "linux",
            systemdUserDir: sysdDir,
            skipOsQuery: true,
          }),
        );
        expect(stLinux.units.filter((u) => u.installed).length).toBe(2);
        const unLinux = await run(
          uninstallScheduleCommand({
            platformOverride: "linux",
            systemdUserDir: sysdDir,
            skipOsActivation: true,
          }),
        );
        expect(unLinux.removedUnits.length).toBeGreaterThanOrEqual(4);

        // local_upstreams edge matrix: missing SKILL.md, missing frontmatter name, unknown target, dryRun, maxSources, AuthError & production_guard
        const skSrc = nodePath.join(tmpRoot, "seed-lu");
        await fsp.mkdir(skSrc, { recursive: true });
        await fsp.writeFile(
          nodePath.join(skSrc, "SKILL.md"),
          '---\nname: "lu-skill"\ndescription: "Seed"\n---\n# Seed\n',
          "utf8",
        );
        await run(
          createNewSkillCommand({
            dir: skSrc,
            visibility: "manual",
            scenes: ["ops"],
            adopt: false,
          }),
        );
        const catDoc = JSON.parse(
          await fsp.readFile(nodePath.join(homeDir, "catalog.json"), "utf8"),
        );
        const libState = catDoc.libraries[TEST_LIBRARY_ID];

        const dirNoMain = nodePath.join(tmpRoot, "lu-no-main");
        const dirNoName = nodePath.join(tmpRoot, "lu-no-name");
        const dirValid = nodePath.join(tmpRoot, "lu-valid");
        await fsp.mkdir(dirNoMain, { recursive: true });
        await fsp.writeFile(nodePath.join(dirNoMain, "README.md"), "hi\n", "utf8");
        await fsp.mkdir(dirNoName, { recursive: true });
        await fsp.writeFile(
          nodePath.join(dirNoName, "SKILL.md"),
          "# No frontmatter name\n",
          "utf8",
        );
        await fsp.mkdir(dirValid, { recursive: true });
        await fsp.writeFile(
          nodePath.join(dirValid, "SKILL.md"),
          '---\nname: "lu-skill"\ndescription: "Updated"\n---\n# Updated v2\n',
          "utf8",
        );

        const edgeItems = await run(
          reconcileLocalUpstreamsCommand({
            libraryId: TEST_LIBRARY_ID,
            libState,
            candidates: [
              { dir: dirValid, to: "lu-skill", enabled: false },
              { dir: dirNoMain, to: "lu-skill" },
              { dir: dirNoName },
              { dir: dirValid, to: "unknown-skill-slug" },
            ],
            apply: true,
            initialProcessedUpdates: 0,
          }),
        );
        expect(edgeItems.map((i) => i.status)).toEqual(["failed", "failed", "failed"]);

        const maxLim = await run(
          reconcileLocalUpstreamsCommand({
            libraryId: TEST_LIBRARY_ID,
            libState,
            candidates: [{ dir: dirValid, to: "lu-skill" }],
            apply: true,
            maxSources: 1,
            initialProcessedUpdates: 1,
          }),
        );
        expect(maxLim[0]?.status).toBe("skipped_limit");

        const dryItems = await run(
          reconcileLocalUpstreamsCommand({
            libraryId: TEST_LIBRARY_ID,
            libState,
            candidates: [{ dir: dirValid, to: "lu-skill" }],
            apply: true,
            dryRun: true,
            initialProcessedUpdates: 0,
          }),
        );
        expect(dryItems[0]?.status).toBe("dry_run");

        // Live apply updates Notion & writes digest cache; second run hits cache with status="up_to_date"
        const appliedItems = await run(
          reconcileLocalUpstreamsCommand({
            libraryId: TEST_LIBRARY_ID,
            libState,
            candidates: [{ dir: dirValid, to: "lu-skill" }],
            apply: true,
            initialProcessedUpdates: 0,
          }),
        );
        expect(appliedItems[0]?.status).toBe("applied");
        const freshCatDoc = JSON.parse(
          await fsp.readFile(nodePath.join(homeDir, "catalog.json"), "utf8"),
        );
        const cachedItems = await run(
          reconcileLocalUpstreamsCommand({
            libraryId: TEST_LIBRARY_ID,
            libState: freshCatDoc.libraries[TEST_LIBRARY_ID],
            candidates: [{ dir: dirValid, to: "lu-skill" }],
            apply: true,
            initialProcessedUpdates: 0,
          }),
        );
        expect(cachedItems[0]?.status).toBe("up_to_date");

        // Batch deadline timeout branch + transient HTTP 503 NotionApiError per-source isolation (retryable=true)
        await fsp.writeFile(
          nodePath.join(dirValid, "SKILL.md"),
          '---\nname: "lu-skill"\ndescription: "Updated"\n---\n# Updated v2.5\n',
          "utf8",
        );
        const timedOutItems = await run(
          reconcileLocalUpstreamsCommand({
            libraryId: TEST_LIBRARY_ID,
            libState: freshCatDoc.libraries[TEST_LIBRARY_ID],
            candidates: [{ dir: dirValid, to: "lu-skill" }],
            apply: true,
            deadlineMs: twin.clockMs + 1_000,
            timeoutSec: 1,
            initialProcessedUpdates: 0,
          }),
        );
        expect(timedOutItems[0]?.status).toBe("failed");
        expect(timedOutItems[0]?.error).toContain("timed out before batch deadline");

        twin.faults.push({
          mode: { kind: "http", status: 503, message: "Upstream Notion 503" },
          remaining: 12,
        });
        const retryableFailItems = await run(
          reconcileLocalUpstreamsCommand({
            libraryId: TEST_LIBRARY_ID,
            libState: freshCatDoc.libraries[TEST_LIBRARY_ID],
            candidates: [{ dir: dirValid, to: "lu-skill" }],
            apply: true,
            initialProcessedUpdates: 0,
          }),
        );
        twin.faults = [];
        expect(retryableFailItems[0]?.status).toBe("failed");
        expect(retryableFailItems[0]?.retryable).toBe(true);

        // Production guard fail-fast propagation
        await fsp.writeFile(
          nodePath.join(dirValid, "SKILL.md"),
          '---\nname: "lu-skill"\ndescription: "Updated"\n---\n# Updated v3\n',
          "utf8",
        );
        const rawCfg = JSON.parse(await fsp.readFile(configPath, "utf8"));
        rawCfg.libraries[PRODUCTION_LIBRARY_ID] = rawCfg.libraries[TEST_LIBRARY_ID];
        await fsp.writeFile(configPath, JSON.stringify(rawCfg, null, 2), "utf8");
        const prodGuardRes = await run(
          Effect.result(
            reconcileLocalUpstreamsCommand({
              libraryId: PRODUCTION_LIBRARY_ID,
              libState,
              candidates: [{ dir: dirValid, to: "lu-skill" }],
              apply: true,
              initialProcessedUpdates: 0,
            }),
          ),
        );
        expect(prodGuardRes._tag).toBe("Failure");
        if (prodGuardRes._tag === "Failure") {
          expect(prodGuardRes.failure).toBeInstanceOf(ConflictError);
        }

        // Invalid Notion token -> AuthError fail-fast propagation (not swallowed into item.status="failed")
        const badAuthLayer = twin.makeCoreWireLayer({
          homeDir,
          configPath,
          fakeUpstream,
          notionToken: "invalid_token",
        });
        const authFail = await Effect.runPromise(
          Effect.result(
            reconcileLocalUpstreamsCommand({
              libraryId: TEST_LIBRARY_ID,
              libState,
              candidates: [{ dir: dirValid, to: "lu-skill" }],
              apply: true,
              initialProcessedUpdates: 0,
            }).pipe(Effect.provide(badAuthLayer)),
          ),
        );
        expect(authFail._tag).toBe("Failure");
        if (authFail._tag === "Failure") {
          expect(authFail.failure).toBeInstanceOf(AuthError);
        }
      } finally {
        await removeInternalCachePath(tmpRoot).catch(() => undefined);
        await cleanupSandboxTrashBucket(tmpRoot);
      }
    },
  );
});
