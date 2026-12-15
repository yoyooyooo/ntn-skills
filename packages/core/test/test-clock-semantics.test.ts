import { describe, expect, test } from "bun:test";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as nodePath from "node:path";
import { Clock, Deferred, Duration, Effect, Exit, Fiber, Layer } from "effect";
import { TestClock } from "effect/testing";
import {
  NotionPort,
  StoreLiveLayer,
  StorePort,
  TEST_LIBRARY_ID,
  UpstreamPort,
  cleanWorkdirsCommand,
  createNewSkillCommand,
  editOrPullSkillCommand,
  initLibraryCommand,
  removeInternalCachePath,
  setSkillMetaCommand,
  syncCommand,
  upstreamCheckOrApplyCommand,
} from "../src/core.public.ts";
import { FakeNotionBackend, FakeUpstreamBackend, makeCoreFakeLayer } from "./fakes.ts";
import { cleanupSandboxTrashBucket } from "./preload.ts";
import { WireNotionTransportTwin } from "./wire-notion-twin.ts";

async function withClockSandbox<T>(
  fn: (ctx: {
    readonly tmpRoot: string;
    readonly homeDir: string;
    readonly configPath: string;
    readonly exportDir: string;
  }) => Promise<T>,
): Promise<T> {
  const tmpRoot = await fsp.mkdtemp(nodePath.join(os.tmpdir(), "ntn-testclock-"));
  const homeDir = nodePath.join(tmpRoot, "home");
  const configPath = nodePath.join(tmpRoot, "config", "config.json");
  const exportDir = nodePath.join(tmpRoot, "export-agents");
  try {
    return await fn({ tmpRoot, homeDir, configPath, exportDir });
  } finally {
    await removeInternalCachePath(tmpRoot).catch(() => undefined);
    await cleanupSandboxTrashBucket(tmpRoot);
  }
}

// Round-trips through libuv's fs threadpool + macrotask queue so forked fibers finish pending fs ops before TestClock advances
const flushIoTurn = Effect.promise(async () => {
  await fsp.stat(os.tmpdir()).catch(() => undefined);
  await new Promise<void>((r) => setImmediate(r));
});

function stepTestClockWithIo(totalMs: number, stepMs: number): Effect.Effect<void> {
  return Effect.gen(function* () {
    let remaining = totalMs;
    while (remaining > 0) {
      yield* flushIoTurn;
      const delta = Math.min(stepMs, remaining);
      yield* TestClock.adjust(Duration.millis(delta));
      remaining -= delta;
    }
    yield* flushIoTurn;
  });
}

function driveFiberWithTestClock<A, E>(
  fiber: Fiber.Fiber<A, E>,
  stepMs: number,
  maxVirtualMs = 120_000,
): Effect.Effect<void> {
  return Effect.gen(function* () {
    let advanced = 0;
    while (fiber.pollUnsafe() === undefined && advanced < maxVirtualMs) {
      yield* flushIoTurn;
      if (fiber.pollUnsafe() !== undefined) break;
      yield* TestClock.adjust(Duration.millis(stepMs));
      advanced += stepMs;
    }
  });
}

describe("Effect TestClock zero-wall-clock deterministic concurrency, backoff & TTL proofs", () => {
  test.concurrent(
    "1. StorePort.withExclusiveLock: fiber contention wakeup & exact 30,000ms timeout fire in 0ms wall-clock",
    async () => {
      await withClockSandbox(async ({ homeDir, configPath }) => {
        const storeLayer = StoreLiveLayer({ homeDir, configPath });
        const envLayer = Layer.mergeAll(storeLayer, TestClock.layer());

        const result = await Effect.runPromise(
          Effect.gen(function* () {
            yield* TestClock.setTime(Date.parse("2026-12-06T08:00:00.000Z"));
            const store = yield* StorePort;
            const holderEntered = yield* Deferred.make<void>();
            const releaseHolder = yield* Deferred.make<void>();

            // Scenario A: Contended waiter suspends on Effect.sleep and wakes immediately once holder releases
            const holderFiber = yield* store
              .withExclusiveLock(
                "sync-test",
                Effect.gen(function* () {
                  yield* Deferred.succeed(holderEntered, undefined);
                  yield* Deferred.await(releaseHolder);
                  return "holder-done";
                }),
              )
              .pipe(Effect.forkChild);

            yield* Deferred.await(holderEntered);
            const waiterFiber = yield* store
              .withExclusiveLock("sync-test", Effect.succeed("waiter-acquired"), 2_000)
              .pipe(Effect.forkChild);

            // Advance 1,000ms virtual time while holder still holds lock -> waiter stays suspended
            yield* stepTestClockWithIo(1_000, 200);
            expect(waiterFiber.pollUnsafe()).toBeUndefined();

            // Release holder and advance 250ms -> waiter wakes and acquires cleanly
            yield* Deferred.succeed(releaseHolder, undefined);
            yield* Fiber.join(holderFiber);
            yield* driveFiberWithTestClock(waiterFiber, 100, 5_000);
            const waiterVal = yield* Fiber.join(waiterFiber);
            expect(waiterVal).toBe("waiter-acquired");

            // Scenario B: Held past 30,000ms production default deadline -> fails deterministically with StoreError
            const holdForever = yield* Deferred.make<void>();
            const entered2 = yield* Deferred.make<void>();
            const permanentHolder = yield* store
              .withExclusiveLock(
                "deadlock-guard",
                Effect.gen(function* () {
                  yield* Deferred.succeed(entered2, undefined);
                  yield* Deferred.await(holdForever);
                }),
              )
              .pipe(Effect.forkChild);
            yield* Deferred.await(entered2);

            const doomedWaiter = yield* store
              .withExclusiveLock("deadlock-guard", Effect.void, 30_000)
              .pipe(Effect.forkChild);

            // Flush fs so doomedWaiter enters contention loop, then step 28,000ms (< 30s deadline)
            yield* flushIoTurn;
            yield* flushIoTurn;
            yield* stepTestClockWithIo(28_000, 2_000);
            expect(doomedWaiter.pollUnsafe()).toBeUndefined();

            yield* driveFiberWithTestClock(doomedWaiter, 500, 10_000);
            const exit = yield* Fiber.await(doomedWaiter);
            yield* Deferred.succeed(holdForever, undefined);
            yield* Fiber.join(permanentHolder);
            return exit;
          }).pipe(Effect.provide(envLayer)),
        );

        expect(Exit.isFailure(result)).toBe(true);
        expect(String(result)).toContain("Timed out waiting 30000ms for lock 'deadlock-guard'");
      });
    },
  );

  test.concurrent(
    "2. WireNotionTransportTwin + makeHttpOrNtnTransport: minIntervalMs rate-limit, 429 Retry-After (3s) & 502 backoff (400ms) suspend on TestClock",
    async () => {
      await withClockSandbox(async ({ homeDir, configPath, exportDir }) => {
        const twin = new WireNotionTransportTwin();
        twin.seedRootPage(TEST_LIBRARY_ID);
        const wireLayer = twin.makeCoreWireLayer({
          homeDir,
          configPath,
          fakeUpstream: new FakeUpstreamBackend(),
          minIntervalMs: 280,
          useExternalClock: true,
        });
        const envLayer = Layer.mergeAll(wireLayer, TestClock.layer());

        const wallStart = performance.now();
        await Effect.runPromise(
          Effect.gen(function* () {
            yield* TestClock.setTime(Date.parse("2026-12-06T09:00:00.000Z"));

            // Bootstrap makes multiple sequential HTTP calls spaced by minIntervalMs=280ms
            const initFiber = yield* initLibraryCommand({
              rootPageId: TEST_LIBRARY_ID,
              exportDirs: [exportDir],
            }).pipe(Effect.forkChild);
            yield* driveFiberWithTestClock(initFiber, 300, 30_000);
            yield* Fiber.join(initFiber);

            // Inject 429 Retry-After=3s followed by 502 (400ms backoff) on /query
            twin.enqueueFault({
              method: "POST",
              pathIncludes: "/query",
              mode: { kind: "http", status: 429, retryAfterSec: 3 },
              count: 1,
            });
            twin.enqueueFault({
              method: "POST",
              pathIncludes: "/query",
              mode: { kind: "http", status: 502 },
              count: 1,
            });

            const syncFiber = yield* syncCommand({ full: true, dedupeWindowMs: 0 }).pipe(
              Effect.forkChild,
            );

            // Drive initial fs reads + minIntervalMs=280ms slot until the 429 response is observed
            let guardSteps = 0;
            while (!twin.requestLog.some((r) => r.status === 429) && guardSteps < 20) {
              yield* flushIoTurn;
              if (twin.requestLog.some((r) => r.status === 429)) break;
              yield* TestClock.adjust("100 millis");
              guardSteps++;
            }
            expect(twin.requestLog.some((r) => r.status === 429)).toBe(true);

            // At +2,500ms after hitting 429, 3s Retry-After has NOT elapsed yet!
            yield* flushIoTurn;
            yield* TestClock.adjust("2500 millis");
            yield* flushIoTurn;
            expect(syncFiber.pollUnsafe()).toBeUndefined();

            // Advance past 3s Retry-After + 400ms 502 backoff + minInterval slots
            yield* driveFiberWithTestClock(syncFiber, 400, 20_000);
            const syncRes = yield* Fiber.join(syncFiber);
            expect(syncRes.libraryId).toBe(TEST_LIBRARY_ID);
          }).pipe(Effect.provide(envLayer)),
        );
        // Over 9,000ms of virtual HTTP rate-limits & retry backoffs verified without real sleep!
        expect(performance.now() - wallStart).toBeLessThan(2_500);
      });
    },
  );

  test.concurrent(
    "3. syncCommand 5s dedupeWindowMs, Store 14-day retention GC & cleanWorkdirsCommand 7-day TTL driven purely by TestClock",
    async () => {
      await withClockSandbox(async ({ tmpRoot, homeDir, configPath, exportDir }) => {
        const fakeNotion = new FakeNotionBackend();
        const fakeUpstream = new FakeUpstreamBackend();
        fakeNotion.seedLibrary(TEST_LIBRARY_ID);
        const coreLayer = makeCoreFakeLayer({
          homeDir,
          configPath,
          fakeNotion,
          fakeUpstream,
        });
        const envLayer = Layer.mergeAll(coreLayer, TestClock.layer());

        await Effect.runPromise(
          Effect.gen(function* () {
            const tBase = Date.parse("2026-12-06T08:00:00.000Z");
            yield* TestClock.setTime(tBase);
            fakeNotion.clockMs = tBase;

            yield* initLibraryCommand({ rootPageId: TEST_LIBRARY_ID, exportDirs: [exportDir] });
            const draftDir = nodePath.join(tmpRoot, "clock-skill");
            yield* Effect.promise(async () => {
              await fsp.mkdir(draftDir, { recursive: true });
              await fsp.writeFile(
                nodePath.join(draftDir, "SKILL.md"),
                '---\nname: "clock-skill"\ndescription: "v1"\n---\n# v1\n',
                "utf8",
              );
            });
            yield* createNewSkillCommand({ dir: draftDir, visibility: "always", adopt: false });

            // 1) Dedupe window (5,000ms): coalesces at +4s, executes fresh query at +6s
            const beforeReq = fakeNotion.requestCount;
            yield* TestClock.adjust("4 seconds");
            const syncAt4s = yield* syncCommand({ dedupeWindowMs: 5_000 });
            expect(syncAt4s.coalesced).toBe(true);
            expect(fakeNotion.requestCount).toBe(beforeReq);

            yield* TestClock.adjust("2 seconds");
            const syncAt6s = yield* syncCommand({ dedupeWindowMs: 5_000 });
            expect(syncAt6s.coalesced).toBe(false);
            expect(fakeNotion.requestCount).toBeGreaterThan(beforeReq);

            // 2) Reachability + 24h grace GC: at +12h (< 24h grace) v1 is protected alongside v2;
            //    after +20h (v1=32h > 24h, v2=20h < 24h) v1 is pruned while v2 stays under 24h grace alongside v3;
            //    after +2 days (both v2 & v3 > 24h) only the active catalog revision v4 remains!
            const store = yield* StorePort;
            const lib8 = TEST_LIBRARY_ID.replace(/-/g, "").slice(0, 8);
            const skillId = [...fakeNotion.skills.keys()][0]!;

            yield* TestClock.adjust(Duration.hours(12));
            fakeNotion.clockMs = yield* Clock.currentTimeMillis;
            yield* setSkillMetaCommand({ name: "clock-skill", description: "v2" });
            const revsAt12h = yield* Effect.promise(() =>
              fsp.readdir(nodePath.join(store.paths.storeRoot, lib8, skillId)),
            );
            expect(revsAt12h.filter((r) => !r.startsWith(".")).length).toBe(2);

            yield* TestClock.adjust(Duration.hours(20));
            fakeNotion.clockMs = yield* Clock.currentTimeMillis;
            yield* setSkillMetaCommand({ name: "clock-skill", description: "v3" });
            const revsAt32h = yield* Effect.promise(() =>
              fsp.readdir(nodePath.join(store.paths.storeRoot, lib8, skillId)),
            );
            expect(revsAt32h.filter((r) => !r.startsWith(".")).length).toBe(2);

            yield* TestClock.adjust(Duration.days(2));
            fakeNotion.clockMs = yield* Clock.currentTimeMillis;
            yield* setSkillMetaCommand({ name: "clock-skill", description: "v4" });
            const revsOnDisk = yield* Effect.promise(() =>
              fsp.readdir(nodePath.join(store.paths.storeRoot, lib8, skillId)),
            );
            expect(revsOnDisk.filter((r) => !r.startsWith(".")).length).toBe(1);

            // 3) Workdir 7-day TTL: kept at +6 days, trashed at +8 days
            yield* editOrPullSkillCommand({ name: "clock-skill" });
            yield* TestClock.adjust(Duration.days(6));
            const kept = yield* cleanWorkdirsCommand(7);
            expect(kept.length).toBe(0);

            yield* TestClock.adjust(Duration.days(2));
            const cleaned = yield* cleanWorkdirsCommand(7);
            expect(cleaned.length).toBe(1);
          }).pipe(Effect.provide(envLayer)),
        );
      });
    },
  );

  test.concurrent(
    "4. upstreamCheckOrApplyCommand timeoutSec & Effect.timeoutOption interrupt hung source in 0ms via TestClock",
    async () => {
      await withClockSandbox(async ({ homeDir, configPath, exportDir }) => {
        const fakeNotion = new FakeNotionBackend();
        fakeNotion.seedLibrary(TEST_LIBRARY_ID);
        const storeLayer = StoreLiveLayer({ homeDir, configPath });
        const baseEnvLayer = Layer.mergeAll(
          storeLayer,
          Layer.succeed(NotionPort, fakeNotion.toService()),
          TestClock.layer(),
        );

        const report = await Effect.runPromise(
          Effect.gen(function* () {
            const enteredHung = yield* Deferred.make<void>();
            const slowUpstreamLayer = Layer.succeed(UpstreamPort, {
              resolveHeadCommit: (repoUrl) =>
                repoUrl.includes("hung-repo")
                  ? Deferred.succeed(enteredHung, undefined).pipe(
                      Effect.andThen(Effect.sleep("60 seconds")),
                      Effect.as("a".repeat(40)),
                    )
                  : Effect.succeed("b".repeat(40)),
              fetchSubtree: () =>
                Effect.succeed([
                  {
                    path: "SKILL.md",
                    bytes: new TextEncoder().encode(
                      '---\nname: "demo"\ndescription: "demo"\n---\n# demo\n',
                    ),
                    executable: false,
                  },
                ]),
              scanRepoSkills: () =>
                Effect.succeed([
                  {
                    name: "demo",
                    description: "demo",
                    sourcePath: ".",
                    rawSkillMarkdown: '---\nname: "demo"\ndescription: "demo"\n---\n# demo\n',
                    relativeFiles: ["SKILL.md"],
                  },
                ]),
              renderUpstreamFilesIndex: () => "# Upstream Files\n",
              downloadExternalAsset: () => Effect.succeed(new Uint8Array()),
            });

            yield* TestClock.setTime(Date.parse("2026-12-06T10:00:00.000Z"));
            yield* initLibraryCommand({
              rootPageId: TEST_LIBRARY_ID,
              exportDirs: [exportDir],
            }).pipe(Effect.provide(slowUpstreamLayer));

            const nowIso = fakeNotion.minuteTruncatedIso();
            for (const [idx, name, url] of [
              [1, "hung-src-1", "https://github.com/acme/hung-repo-1"],
              [2, "hung-src-2", "https://github.com/acme/hung-repo-2"],
              [3, "skipped-src", "https://github.com/acme/fast-repo"],
            ] as const) {
              const id = `00000000-0000-4900-8000-00000000000${idx}`;
              fakeNotion.sources.set(id, {
                id,
                name,
                repoUrl: url,
                ref: "main",
                pinnedCommit: "c".repeat(40),
                policy: "track",
                enabled: true,
                lastChecked: null,
                lastEditedTime: nowIso,
              });
            }
            yield* syncCommand({ full: true, dedupeWindowMs: 0 }).pipe(
              Effect.provide(slowUpstreamLayer),
            );

            const batchFiber = yield* upstreamCheckOrApplyCommand({
              apply: false,
              concurrency: 2,
              timeoutSec: 5,
            }).pipe(Effect.provide(slowUpstreamLayer), Effect.forkChild);

            // Synchronize until hung-repo enters Effect.sleep("60 seconds") before advancing virtual clock
            yield* Deferred.await(enteredHung);
            yield* flushIoTurn;
            yield* TestClock.adjust("6 seconds");
            yield* flushIoTurn;
            return yield* Fiber.join(batchFiber);
          }).pipe(Effect.provide(baseEnvLayer)),
        );

        expect(report.recommendedExitCode).toBe(75);
        expect(report.sources.some((s) => s.error?.includes("timed out"))).toBe(true);
        expect(report.sources.some((s) => s.status === "skipped_deadline")).toBe(true);
      });
    },
  );
});
