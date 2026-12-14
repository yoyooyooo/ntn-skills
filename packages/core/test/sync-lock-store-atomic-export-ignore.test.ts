import { describe, expect, test } from "bun:test";
import * as fsp from "node:fs/promises";
import * as nodePath from "node:path";
import { Deferred, Effect, Fiber, Layer } from "effect";
import {
  NotionPort,
  type NotionService,
  StoreLiveLayer,
  StorePort,
  TEST_LIBRARY_ID,
  addSourceCommand,
  computeSubtreeDigest,
  doctorCommand,
  initLibraryCommand,
  loadSkillCommand,
  mergeExportExcludeLists,
  resolveConfiguredExports,
  resolveStorePaths,
  runScheduledJobCommand,
  sha256Hex,
  statusCommand,
  syncCommand,
  syncSourceSkillsCommand,
  upstreamCheckOrApplyCommand,
} from "../src/core.public.ts";
import { withCoreSandbox } from "./test-harness.ts";

const enc = new TextEncoder();

describe("P0 cross-process sync/store mutual exclusion, atomic store self-heal & P2 export_ignore union", () => {
  test("1. P0 lock coordination: source sync & upstream apply hold library sync lock across Skill+Source writes; concurrent schedule run sync coalesces and interactive sync waits cleanly", async () => {
    await withCoreSandbox(
      async ({ homeDir, configPath, exportDir, fakeNotion, fakeUpstream, runWithFake }) => {
        await runWithFake(
          initLibraryCommand({
            rootPageId: TEST_LIBRARY_ID,
            exportDirs: [exportDir],
            prefetch: "discoverable",
          }),
        );

        const repoUrl = "https://github.com/acme/fleet-skills.git";
        const commitV1 = "1111111111111111111111111111111111111111";
        const commitV2 = "2222222222222222222222222222222222222222";
        const commitV3 = "3333333333333333333333333333333333333333";

        fakeUpstream.commits.set(`${repoUrl}@main`, commitV1);
        fakeUpstream.trees.set(`${repoUrl}@${commitV1}`, [
          {
            path: "skills/bottleneck-audit/SKILL.md",
            bytes: enc.encode(
              "---\nname: bottleneck-audit\ndescription: V1 single file\n---\n# V1\n",
            ),
            executable: false,
          },
          {
            path: "skills/ops-toolkit/SKILL.md",
            bytes: enc.encode(
              "---\nname: ops-toolkit\ndescription: Toolkit v1\n---\n# Toolkit V1\n",
            ),
            executable: false,
          },
          {
            path: "skills/ops-toolkit/references/a.md",
            bytes: enc.encode("# Ref A\n"),
            executable: false,
          },
          {
            path: "skills/ops-toolkit/references/b.md",
            bytes: enc.encode("# Ref B\n"),
            executable: false,
          },
          {
            path: "skills/ops-toolkit/references/c.md",
            bytes: enc.encode("# Ref C\n"),
            executable: false,
          },
          {
            path: "skills/ops-toolkit/references/d.md",
            bytes: enc.encode("# Ref D\n"),
            executable: false,
          },
        ]);

        await runWithFake(
          addSourceCommand({
            repoUrl,
            name: "fleet-skills",
            ref: "main",
            visibility: "discoverable",
          }),
        );

        // Age catalog lastSyncedAt > 5s so scheduled sync will NOT time-dedupe unless lock-contended
        const paths = resolveStorePaths({ homeDir, configPath });
        const catBefore = JSON.parse(await fsp.readFile(paths.catalogPath, "utf8"));
        catBefore.libraries[TEST_LIBRARY_ID].lastSyncedAt = "2026-12-01T07:00:00.000Z";
        await fsp.writeFile(paths.catalogPath, JSON.stringify(catBefore, null, 2), "utf8");

        // Advance upstream main to commitV2 (bottleneck-audit: 1 -> 3 files; ops-toolkit: 5 -> 6 files)
        fakeNotion.clockMs += 180_000;
        fakeUpstream.commits.set(`${repoUrl}@main`, commitV2);
        fakeUpstream.trees.set(`${repoUrl}@${commitV2}`, [
          {
            path: "skills/bottleneck-audit/SKILL.md",
            bytes: enc.encode(
              "---\nname: bottleneck-audit\ndescription: V2 three files\n---\n# V2\n",
            ),
            executable: false,
          },
          {
            path: "skills/bottleneck-audit/scripts/cross_check.py",
            bytes: enc.encode("#!/usr/bin/env python3\nprint('ok-v2')\n"),
            executable: true,
          },
          {
            path: "skills/bottleneck-audit/references/runbook.md",
            bytes: enc.encode("# Runbook V2\n"),
            executable: false,
          },
          {
            path: "skills/ops-toolkit/SKILL.md",
            bytes: enc.encode(
              "---\nname: ops-toolkit\ndescription: Toolkit v2\n---\n# Toolkit V2\n",
            ),
            executable: false,
          },
          {
            path: "skills/ops-toolkit/references/a.md",
            bytes: enc.encode("# Ref A\n"),
            executable: false,
          },
          {
            path: "skills/ops-toolkit/references/b.md",
            bytes: enc.encode("# Ref B\n"),
            executable: false,
          },
          {
            path: "skills/ops-toolkit/references/c.md",
            bytes: enc.encode("# Ref C\n"),
            executable: false,
          },
          {
            path: "skills/ops-toolkit/references/d.md",
            bytes: enc.encode("# Ref D\n"),
            executable: false,
          },
          {
            path: "skills/ops-toolkit/scripts/extra.sh",
            bytes: enc.encode("#!/usr/bin/env bash\necho v2\n"),
            executable: true,
          },
        ]);

        // Intercept Notion updateSourceProps right when Skill.revision already jumped to V2 but Source.pinnedCommit is still V1!
        const baseNotion = fakeNotion.toService();
        const storeLayer = StoreLiveLayer({ homeDir, configPath });
        const upstreamLayer = fakeUpstream.toLayer().pipe(Layer.provide(storeLayer));

        const outcome = await Effect.runPromise(
          Effect.gen(function* () {
            const enteredTornWindow = yield* Deferred.make<void>();
            const releaseTornWindow = yield* Deferred.make<void>();
            let trapArmed = true;

            const hookedNotion: NotionService = {
              ...baseNotion,
              updateSourceProps: (uArgs) =>
                Effect.gen(function* () {
                  if (trapArmed && uArgs.pinnedCommit === commitV2) {
                    trapArmed = false;
                    yield* Deferred.succeed(enteredTornWindow, undefined);
                    yield* Deferred.await(releaseTornWindow);
                  }
                  return yield* baseNotion.updateSourceProps(uArgs);
                }),
            };

            const hookedLayer = Layer.mergeAll(
              storeLayer,
              Layer.succeed(NotionPort, hookedNotion),
              upstreamLayer,
            );

            return yield* Effect.gen(function* () {
              const sourceSyncFiber = yield* syncSourceSkillsCommand({
                sourceQuery: "fleet-skills",
                updatePinned: true,
              }).pipe(Effect.forkChild);

              yield* Deferred.await(enteredTornWindow);

              // Verify we are genuinely inside the torn Notion window: Skill.revision is V2 while Source.pinnedCommit is still V1!
              const liveSrc = [...fakeNotion.sources.values()][0]!;
              const liveAuditSk = [...fakeNotion.skills.values()].find(
                (s) => s.name === "bottleneck-audit",
              )!;
              expect(liveSrc.pinnedCommit).toBe(commitV1);
              expect(liveAuditSk.revision).toContain("-sub:");

              // 1) Background 12-minute `schedule run sync` runs concurrently -> MUST coalesce cleanly instead of poisoning store/!
              const scheduledRes = yield* syncCommand({
                libraryId: TEST_LIBRARY_ID,
                full: false,
                dedupeWindowMs: 5_000,
                coalesceOnLockContention: true,
                coalesceLockWaitMs: 30,
              });
              expect(scheduledRes.coalesced).toBe(true);
              expect(scheduledRes.materializedCount).toBe(0);

              // Also verify full runScheduledJobCommand({ job: 'sync' }) records coalesced report cleanly while lock is held
              const schedJobFiber = yield* runScheduledJobCommand({
                job: "sync",
                libraryId: TEST_LIBRARY_ID,
              }).pipe(Effect.forkChild);

              // 2) Interactive `sync` runs concurrently -> MUST wait for lock release and never observe torn state
              const interactiveSyncFiber = yield* syncCommand({
                libraryId: TEST_LIBRARY_ID,
                dedupeWindowMs: 0,
              }).pipe(Effect.forkChild);

              const schedJobRes = yield* Fiber.join(schedJobFiber);
              expect(schedJobRes.exitCode).toBe(0);
              expect(schedJobRes.syncReport?.coalesced).toBe(true);

              yield* Deferred.succeed(releaseTornWindow, undefined);
              const srcSyncRes = yield* Fiber.join(sourceSyncFiber);
              const intSyncRes = yield* Fiber.join(interactiveSyncFiber);
              return { srcSyncRes, intSyncRes };
            }).pipe(Effect.provide(hookedLayer));
          }),
        );

        expect(outcome.srcSyncRes.updatedSkills).toEqual(["bottleneck-audit", "ops-toolkit"]);
        expect(outcome.intSyncRes.warnings).toEqual([]);

        const loadedAudit = await runWithFake(loadSkillCommand({ name: "bottleneck-audit" }));
        await expect(
          fsp.stat(nodePath.join(loadedAudit.storeDir, "scripts/cross_check.py")),
        ).resolves.toMatchObject({ size: expect.any(Number) });
        await expect(
          fsp.stat(nodePath.join(loadedAudit.storeDir, "references/runbook.md")),
        ).resolves.toMatchObject({ size: expect.any(Number) });

        const loadedToolkit = await runWithFake(loadSkillCommand({ name: "ops-toolkit" }));
        await expect(
          fsp.stat(nodePath.join(loadedToolkit.storeDir, "scripts/extra.sh")),
        ).resolves.toMatchObject({ size: expect.any(Number) });

        // 3) Also verify `upstream apply` holds the library sync lock across Stage 2 Notion mutations
        fakeNotion.clockMs += 180_000;
        fakeUpstream.commits.set(`${repoUrl}@main`, commitV3);
        fakeUpstream.trees.set(`${repoUrl}@${commitV3}`, [
          ...(fakeUpstream.trees.get(`${repoUrl}@${commitV2}`) ?? []),
          {
            path: "skills/bottleneck-audit/scripts/v3_probe.py",
            bytes: enc.encode("print('v3')\n"),
            executable: true,
          },
        ]);

        await Effect.runPromise(
          Effect.gen(function* () {
            const enteredV3Window = yield* Deferred.make<void>();
            const releaseV3Window = yield* Deferred.make<void>();
            let trapV3 = true;
            const hookedNotionV3: NotionService = {
              ...baseNotion,
              updateSourceProps: (uArgs) =>
                Effect.gen(function* () {
                  if (trapV3 && uArgs.pinnedCommit === commitV3) {
                    trapV3 = false;
                    yield* Deferred.succeed(enteredV3Window, undefined);
                    yield* Deferred.await(releaseV3Window);
                  }
                  return yield* baseNotion.updateSourceProps(uArgs);
                }),
            };
            const layerV3 = Layer.mergeAll(
              storeLayer,
              Layer.succeed(NotionPort, hookedNotionV3),
              upstreamLayer,
            );
            return yield* Effect.gen(function* () {
              const upFiber = yield* upstreamCheckOrApplyCommand({
                apply: true,
                syncLocal: true,
              }).pipe(Effect.forkChild);
              yield* Deferred.await(enteredV3Window);

              const contendedBgSync = yield* syncCommand({
                libraryId: TEST_LIBRARY_ID,
                coalesceOnLockContention: true,
                coalesceLockWaitMs: 30,
                dedupeWindowMs: 0,
              });
              expect(contendedBgSync.coalesced).toBe(true);

              yield* Deferred.succeed(releaseV3Window, undefined);
              const upRep = yield* Fiber.join(upFiber);
              expect(upRep.applied).toBe(1);
            }).pipe(Effect.provide(layerV3));
          }),
        );

        const loadedAuditV3 = await runWithFake(loadSkillCommand({ name: "bottleneck-audit" }));
        await expect(
          fsp.stat(nodePath.join(loadedAuditV3.storeDir, "scripts/v3_probe.py")),
        ).resolves.toMatchObject({ size: expect.any(Number) });
      },
    );
  });

  test("2. P0 cross-host torn Notion skew guard + atomic sibling staging & self-healing of broken/incomplete/unsealed store snapshots", async () => {
    await withCoreSandbox(
      async ({
        homeDir,
        configPath,
        exportDir,
        fakeNotion,
        fakeUpstream,
        runWithFake,
        seedFakeSkill,
        seedFakeFile,
      }) => {
        await runWithFake(
          initLibraryCommand({
            rootPageId: TEST_LIBRARY_ID,
            exportDirs: [exportDir],
            prefetch: "discoverable",
          }),
        );

        const repoUrl = "https://github.com/acme/core-skills.git";
        const commitOld = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        const commitNew = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
        const newSubtree: Array<{ path: string; bytes: Uint8Array; executable: boolean }> = [
          {
            path: "SKILL.md",
            bytes: enc.encode(
              "---\nname: net-check\ndescription: Network check\n---\n# Net Check\n",
            ),
            executable: false,
          },
          {
            path: "scripts/ip_check.py",
            bytes: enc.encode("#!/usr/bin/env python3\nprint('ip-ok')\n"),
            executable: true,
          },
          {
            path: "references/notes.md",
            bytes: enc.encode("# Notes\n"),
            executable: false,
          },
        ];
        const newSubDigest = computeSubtreeDigest(newSubtree);

        fakeUpstream.commits.set(`${repoUrl}@main`, commitOld);
        fakeUpstream.trees.set(`${repoUrl}@${commitOld}`, [
          {
            path: "skills/net-check/SKILL.md",
            bytes: enc.encode("---\nname: net-check\ndescription: Old 1-file\n---\n# Old\n"),
            executable: false,
          },
        ]);
        fakeUpstream.trees.set(
          `${repoUrl}@${commitNew}`,
          newSubtree.map((f) => ({ ...f, path: `skills/net-check/${f.path}` })),
        );

        await runWithFake(
          addSourceCommand({
            repoUrl,
            name: "core-skills",
            ref: "main",
            visibility: "discoverable",
          }),
        );

        // Simulate cross-host torn Notion snapshot where Skill.revision jumped to newSubDigest
        // while Source.pinnedCommit is still commitOld AND upstream HEAD has not pushed commitNew yet:
        // sync MUST fail-closed for that skill without writing a poisoned store/<newRev> directory!
        const skRec = [...fakeNotion.skills.values()].find((s) => s.name === "net-check")!;
        fakeNotion.clockMs += 180_000;
        fakeNotion.skills.set(skRec.id, {
          ...skRec,
          revision: `rev-skew-sub:${newSubDigest}`,
          lastEditedTime: fakeNotion.minuteTruncatedIso(),
        });

        const syncSkewFailClosed = await runWithFake(syncCommand({ dedupeWindowMs: 0 }));
        expect(
          syncSkewFailClosed.warnings.some((w) =>
            w.includes("Transient upstream/catalog revision skew"),
          ),
        ).toBe(true);

        // Once upstream HEAD advances to commitNew (even before Source.pinnedCommit updates!), retry resolves HEAD & heals!
        fakeUpstream.commits.set(`${repoUrl}@main`, commitNew);
        const syncSkewHealed = await runWithFake(syncCommand({ dedupeWindowMs: 0 }));
        expect(
          syncSkewHealed.warnings.some((w) =>
            w.includes("Transient upstream/catalog revision skew"),
          ),
        ).toBe(false);

        // Advance Source.pinnedCommit to commitNew as well
        const srcRec = [...fakeNotion.sources.values()][0]!;
        fakeNotion.sources.set(srcRec.id, { ...srcRec, pinnedCommit: commitNew });
        await runWithFake(syncCommand({ dedupeWindowMs: 0 }));

        const loadedClean = await runWithFake(loadSkillCommand({ name: "net-check" }));
        const targetStoreDir = loadedClean.storeDir;
        const effectiveRev = loadedClean.entry.effectiveRev;

        // Verify v2 manifest fields & absence of leftover .tmp-* / .broken-* sibling dirs
        const manifestV2 = JSON.parse(
          await fsp.readFile(nodePath.join(targetStoreDir, ".ntn-manifest.json"), "utf8"),
        );
        expect(manifestV2.schemaVersion).toBe(2);
        expect(manifestV2.baseSubtreeDigest).toBe(newSubDigest);
        expect(typeof manifestV2.treeSha256).toBe("string");
        const siblingNames = await fsp.readdir(nodePath.dirname(targetStoreDir));
        expect(siblingNames.some((n) => n.includes(".tmp-") || n.includes(".broken-"))).toBe(false);

        // Corruption Case A: Legacy raced 1-file store directory (valid v1 manifest for 1 file, missing scripts/ip_check.py & baseSubtreeDigest!)
        await fsp.chmod(targetStoreDir, 0o755);
        await fsp.chmod(nodePath.join(targetStoreDir, "scripts"), 0o755);
        await fsp.chmod(nodePath.join(targetStoreDir, "scripts/ip_check.py"), 0o644);
        await fsp.rm(nodePath.join(targetStoreDir, "scripts"), { recursive: true, force: true });
        await fsp.chmod(nodePath.join(targetStoreDir, "references"), 0o755);
        await fsp.chmod(nodePath.join(targetStoreDir, "references/notes.md"), 0o644);
        await fsp.rm(nodePath.join(targetStoreDir, "references"), { recursive: true, force: true });
        const skillMdBytes = await fsp.readFile(nodePath.join(targetStoreDir, "SKILL.md"));
        await fsp.chmod(nodePath.join(targetStoreDir, ".ntn-manifest.json"), 0o644);
        await fsp.writeFile(
          nodePath.join(targetStoreDir, ".ntn-manifest.json"),
          JSON.stringify(
            {
              effectiveRev,
              publishedAt: new Date().toISOString(),
              files: [{ path: "SKILL.md", sha256: sha256Hex(skillMdBytes), executable: false }],
            },
            null,
            2,
          ),
          "utf8",
        );
        await fsp.chmod(nodePath.join(targetStoreDir, ".ntn-manifest.json"), 0o444);
        await fsp.chmod(targetStoreDir, 0o555);

        // `load` MUST detect legacy raced incomplete snapshot and automatically self-heal all 3 files!
        const healedViaLoad = await runWithFake(loadSkillCommand({ name: "net-check" }));
        expect(healedViaLoad.storeDir).toBe(targetStoreDir);
        await expect(
          fsp.stat(nodePath.join(targetStoreDir, "scripts/ip_check.py")),
        ).resolves.toMatchObject({ size: expect.any(Number) });
        await expect(
          fsp.stat(nodePath.join(targetStoreDir, "references/notes.md")),
        ).resolves.toMatchObject({ size: expect.any(Number) });

        // Corruption Case B: Unsealed root + extra unmanifested rogue file + missing file -> `sync` self-heals!
        await fsp.chmod(targetStoreDir, 0o755);
        await fsp.writeFile(nodePath.join(targetStoreDir, "rogue.txt"), "intruder", "utf8");
        await fsp.chmod(nodePath.join(targetStoreDir, "scripts"), 0o755);
        await fsp.chmod(nodePath.join(targetStoreDir, "scripts/ip_check.py"), 0o644);
        await fsp.unlink(nodePath.join(targetStoreDir, "scripts/ip_check.py"));

        await runWithFake(syncCommand({ dedupeWindowMs: 0 }));
        await expect(
          fsp.stat(nodePath.join(targetStoreDir, "scripts/ip_check.py")),
        ).resolves.toMatchObject({ size: expect.any(Number) });
        await expect(fsp.stat(nodePath.join(targetStoreDir, "rogue.txt"))).rejects.toThrow();
        const healedRootStat = await fsp.lstat(targetStoreDir);
        expect(healedRootStat.mode & 0o222).toBe(0);

        // Corruption Case C: Native skill with overlay missing on disk -> `sync --full` self-heals!
        const nativeSk = seedFakeSkill({
          name: "native-checker",
          description: "Native skill with script overlay",
          visibility: "always",
          markdownBody: "# Native Checker\n",
        });
        seedFakeFile({
          skillId: nativeSk.id,
          path: "scripts/run.sh",
          status: "override",
          content: "```bash\n#!/usr/bin/env bash\necho ok\n```",
          executable: true,
        });
        await runWithFake(syncCommand({ full: true, dedupeWindowMs: 0 }));
        const loadedNative = await runWithFake(loadSkillCommand({ name: "native-checker" }));
        await fsp.chmod(loadedNative.storeDir, 0o755);
        await fsp.chmod(nodePath.join(loadedNative.storeDir, "scripts"), 0o755);
        await fsp.chmod(nodePath.join(loadedNative.storeDir, "scripts/run.sh"), 0o644);
        await fsp.unlink(nodePath.join(loadedNative.storeDir, "scripts/run.sh"));

        await runWithFake(syncCommand({ full: true, dedupeWindowMs: 0 }));
        await expect(
          fsp.stat(nodePath.join(loadedNative.storeDir, "scripts/run.sh")),
        ).resolves.toMatchObject({ size: expect.any(Number) });

        // Dead-PID orphan `.tmp-<deadPid>-<nonce>` sibling dir is reaped by pruneStore without evicting live versions
        const deadStageDir = `${targetStoreDir}.tmp-99999999-deadbeef`;
        await fsp.mkdir(deadStageDir, { recursive: true });
        await fsp.writeFile(nodePath.join(deadStageDir, "partial.txt"), "half", "utf8");
        const prunedDead = await runWithFake(
          Effect.gen(function* () {
            const store = yield* StorePort;
            return yield* store.pruneStore({
              protectedDirs: new Set([targetStoreDir, loadedNative.storeDir]),
            });
          }),
        );
        expect(prunedDead.some((p) => p.endsWith(".tmp-99999999-deadbeef"))).toBe(true);
        await expect(fsp.stat(deadStageDir)).rejects.toThrow();
        await expect(fsp.stat(targetStoreDir)).resolves.toMatchObject({
          mode: expect.any(Number),
        });
        expect(homeDir).toBeTruthy();
        expect(configPath).toBeTruthy();
      },
    );
  });

  test("3. P2 export_ignore global union inheritance: merges top-level export_ignore into primary exports[*].exclude, silencing slot collisions & [name_shadowing] without duplicate exclude lists", async () => {
    expect(mergeExportExcludeLists(undefined, undefined)).toBeUndefined();
    expect(mergeExportExcludeLists(undefined, [])).toEqual([]);
    expect(
      mergeExportExcludeLists(
        ["browser-companion", "local-runtime"],
        ["LOCAL-RUNTIME", "per-target"],
      ),
    ).toEqual(["browser-companion", "local-runtime", "per-target"]);

    await withCoreSandbox(
      async ({ tmpRoot, configPath, exportDir, runWithFake, seedFakeSkill }) => {
        const secondExportDir = nodePath.join(tmpRoot, "claude-skills");
        const bypassRadarDir = nodePath.join(tmpRoot, "codex-skills");
        await fsp.mkdir(exportDir, { recursive: true });
        await fsp.mkdir(secondExportDir, { recursive: true });
        await fsp.mkdir(bypassRadarDir, { recursive: true });

        await runWithFake(
          initLibraryCommand({
            rootPageId: TEST_LIBRARY_ID,
            exportDirs: [exportDir, secondExportDir],
            prefetch: "discoverable",
          }),
        );

        // Seed active Notion skills matching the ignored external app names + a normal managed skill
        seedFakeSkill({
          name: "browser-companion",
          description: "Catalog browser skill",
          visibility: "always",
          markdownBody: "# Managed Browser Companion\n",
        });
        seedFakeSkill({
          name: "local-runtime",
          description: "Catalog local runtime skill",
          visibility: "discoverable",
          markdownBody: "# Managed Local Runtime\n",
        });
        seedFakeSkill({
          name: "claude-only-skip",
          description: "Skipped only on second export target",
          visibility: "always",
          markdownBody: "# Claude Only Skip\n",
        });
        seedFakeSkill({
          name: "steady-helper",
          description: "Normal managed always skill",
          visibility: "always",
          markdownBody: "# Steady Helper\n",
        });

        // Pre-populate external directories in BOTH primary export roots AND extra_audit_dirs
        for (const root of [exportDir, secondExportDir, bypassRadarDir]) {
          for (const extName of ["browser-companion", "local-runtime"]) {
            const dir = nodePath.join(root, extName);
            await fsp.mkdir(dir, { recursive: true });
            await fsp.writeFile(
              nodePath.join(dir, "SKILL.md"),
              `---\nname: ${extName}\ndescription: External host copy\n---\n# External ${extName}\n`,
              "utf8",
            );
          }
        }

        // Configure ONLY top-level `export_ignore` (no duplicate `exclude` needed in exportDir!)
        const cfgRaw = JSON.parse(await fsp.readFile(configPath, "utf8"));
        cfgRaw.exports[1].exclude = ["browser-companion", "claude-only-skip"];
        cfgRaw.export_ignore = ["browser-companion", "local-runtime"];
        cfgRaw.extra_audit_dirs = [bypassRadarDir];
        cfgRaw.auto_audit_host_dirs = false;
        await fsp.writeFile(configPath, JSON.stringify(cfgRaw, null, 2), "utf8");

        const store = await runWithFake(
          Effect.gen(function* () {
            return yield* StorePort;
          }),
        );
        const parsedCfg = await Effect.runPromise(store.readConfig());
        const resolved = await Effect.runPromise(resolveConfiguredExports(parsedCfg, configPath));
        expect(resolved.targets[0]?.target.exclude).toEqual(["browser-companion", "local-runtime"]);
        expect(resolved.targets[1]?.target.exclude).toEqual([
          "browser-companion",
          "local-runtime",
          "claude-only-skip",
        ]);

        const syncRep = await runWithFake(syncCommand({ dedupeWindowMs: 0 }));
        expect(syncRep.warnings).toEqual([]);
        expect(syncRep.localPending.collidingExportDirs).toEqual([]);
        expect(syncRep.localPending.shadowingExportDirs).toEqual([]);
        expect(syncRep.localPending.unmanagedNewSkills).toEqual([]);

        // Target 1 receives steady-helper + claude-only-skip; Target 2 receives steady-helper (per-target exclude preserved!)
        const target1Entries = await fsp.readdir(exportDir);
        expect(target1Entries).toContain("steady-helper");
        expect(target1Entries).toContain("claude-only-skip");
        const target2Entries = await fsp.readdir(secondExportDir);
        expect(target2Entries).toContain("steady-helper");
        expect(target2Entries).not.toContain("claude-only-skip");

        // External directories inside primary exports remain intact & non-symlinked
        for (const root of [exportDir, secondExportDir]) {
          for (const extName of ["browser-companion", "local-runtime"]) {
            const lst = await fsp.lstat(nodePath.join(root, extName));
            expect(lst.isSymbolicLink()).toBe(false);
            expect(lst.isDirectory()).toBe(true);
          }
        }

        const st = await runWithFake(statusCommand());
        expect(st.catalogWarnings).toEqual([]);
        expect(st.exportAudit.collidingDirs).toEqual([]);
        expect(st.exportAudit.shadowingDirs).toEqual([]);
        expect(st.exportAudit.unmanagedNewDirs).toEqual([]);
        expect(
          st.exportAudit.targets.every(
            (t) =>
              t.collidingDirs.length === 0 &&
              t.shadowingDirs.length === 0 &&
              t.ignoredEntries
                .map((i) => i.name)
                .sort()
                .join(",") === "browser-companion,local-runtime",
          ),
        ).toBe(true);

        const doc = await runWithFake(doctorCommand({}));
        expect(
          doc.checks
            .filter((c) => c.name.startsWith("export:") || c.name.startsWith("host_radar:"))
            .every((c) => c.status === "pass"),
        ).toBe(true);
      },
    );
  });
});
