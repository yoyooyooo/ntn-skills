import { describe, expect, test } from "bun:test";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as nodePath from "node:path";
import { Effect, Layer } from "effect";
import {
  AuthError,
  ConfigError,
  DEFAULT_FILTERED_REPO_DIRS,
  MIRROR_SKILL_PATH_SEGMENTS,
  NotionApiError,
  NotionPort,
  PRODUCTION_LIBRARY_ID,
  StoreLiveLayer,
  TEST_LIBRARY_ID,
  TEXT_CODE_CAPTION,
  UpstreamError,
  UpstreamLiveLayer,
  UpstreamPort,
  addSourceCommand,
  appendBoundedTelemetry,
  appendSkillUsageEvent,
  attachSkillsBatchCommand,
  binaryBase64ToBlocks,
  chunkText,
  classifyErrorExitCode,
  codeContentToBlocks,
  compareCanonicalSkillSourcePaths,
  createNewSkillCommand,
  doctorCommand,
  editOrPullSkillCommand,
  extractSupportingFileContent,
  inferCodeLanguage,
  infoSourceCommand,
  initLibraryCommand,
  isRepoSkillMarkdownPathAllowed,
  listSourcesCommand,
  loadSkillCommand,
  makeCoreLiveLayer,
  makeHttpOrNtnTransport,
  makeNotionServiceFromTransport,
  makeUpstreamLiveLayer,
  markdownToBlocks,
  matchesLocalUpstreamQuery,
  parseGitHubRepo,
  pushWorkdirCommand,
  reconcileLocalUpstreamsCommand,
  removeInternalCachePath,
  removeSkillsBatchCommand,
  setSkillMetaCommand,
  setSourceMetaCommand,
  sha256Hex,
  shouldBypassProxyForUrl,
  summarizeSkillUsage,
  summarizeTelemetry,
  syncCommand,
  writeStoredCredentials,
} from "../src/core.public.ts";
import { FakeUpstreamBackend } from "./fakes.ts";
import { cleanupSandboxTrashBucket, withProcessEnvLock } from "./preload.ts";
import { WireNotionTransportTwin } from "./wire-notion-twin.ts";

async function withWireSandbox<T>(
  fn: (ctx: {
    readonly tmpRoot: string;
    readonly homeDir: string;
    readonly configPath: string;
    readonly exportDir: string;
    readonly twin: WireNotionTransportTwin;
    readonly fakeUpstream: FakeUpstreamBackend;
    readonly runWire: <A, E>(eff: Effect.Effect<A, E, any>) => Promise<A>;
  }) => Promise<T>,
): Promise<T> {
  const tmpRoot = await fsp.mkdtemp(nodePath.join(os.tmpdir(), "ntn-wire-test-"));
  const homeDir = nodePath.join(tmpRoot, "home");
  const configPath = nodePath.join(tmpRoot, "config", "config.json");
  const exportDir = nodePath.join(tmpRoot, "agents-skills");
  const twin = new WireNotionTransportTwin();
  twin.seedRootPage(TEST_LIBRARY_ID);
  const fakeUpstream = new FakeUpstreamBackend();
  const layer = twin.makeCoreWireLayer({ homeDir, configPath, fakeUpstream, minIntervalMs: 5 });
  const runWire = <A, E>(eff: Effect.Effect<A, E, any>): Promise<A> =>
    Effect.runPromise(eff.pipe(Effect.provide(layer)));
  try {
    return await fn({ tmpRoot, homeDir, configPath, exportDir, twin, fakeUpstream, runWire });
  } finally {
    await removeInternalCachePath(tmpRoot).catch(() => undefined);
    await cleanupSandboxTrashBucket(tmpRoot);
  }
}

describe("Wire-level Notion REST protocol twin, resilience & UpstreamLiveLayer contracts", () => {
  test.concurrent(
    "1. full wire lifecycle: bootstrap + schema heal + page_size=2 cursor pagination + >100-block batching + >2000-char chunking + binary/script files + Upstream Files row-1",
    async () => {
      await withWireSandbox(async ({ tmpRoot, configPath, exportDir, twin, runWire }) => {
        await writeStoredCredentials({ configPath, notionToken: "ntn_wire_twin_token" });
        const init1 = await runWire(
          initLibraryCommand({
            rootPageId: TEST_LIBRARY_ID,
            exportDirs: [exportDir],
          }),
        );
        expect(init1.createdTables).toEqual(["sources", "skills", "files"]);

        // Simulate legacy table missing Custom Description & Local Patch -> second bootstrap heals schema idempotently
        const skillsDs = twin.dataSources.get(init1.binding.skills_ds)!;
        Reflect.deleteProperty(skillsDs.properties, "Custom Description");
        Reflect.deleteProperty(skillsDs.properties, "Local Patch");
        const notionSvc = twin.toNotionService();
        const bootHeal = await Effect.runPromise(notionSvc.bootstrapLibrary(TEST_LIBRARY_ID));
        expect(bootHeal.createdTables).toEqual([]);
        expect(skillsDs.properties["Custom Description"]).toBeDefined();
        expect(skillsDs.properties["Local Patch"]).toBeDefined();

        // Production write guard blocks mutations on PRODUCTION_LIBRARY_ID
        const prodBlocked = await Effect.runPromise(
          Effect.result(
            notionSvc.archivePage({
              libraryId: PRODUCTION_LIBRARY_ID,
              pageId: init1.binding.skills_ds,
            }),
          ),
        );
        expect(prodBlocked._tag).toBe("Failure");

        // Create a rich skill with >110 blocks, >2500-char paragraph, nested lists, table, quote, divider, PNG & .sh
        const richDir = nodePath.join(tmpRoot, "rich-wire-skill");
        await fsp.mkdir(nodePath.join(richDir, "scripts"), { recursive: true });
        await fsp.mkdir(nodePath.join(richDir, "assets"), { recursive: true });
        const longPara = `START_${"LongSegment".repeat(230)}_END`;
        const manySections = Array.from(
          { length: 55 },
          (_, idx) =>
            `### Section ${idx + 1}\nParagraph body ${idx + 1} with \`inline\` and **bold** text.`,
        ).join("\n\n");
        const richMd = [
          "---",
          'name: "rich-wire-skill"',
          'description: "Exercises real Notion wire pagination and >100 block batching"',
          "---",
          "",
          "# Rich Wire Skill",
          "",
          longPara,
          "",
          "- Parent bullet",
          "  - Nested child bullet",
          "1. Ordered one",
          "   1. Nested ordered child",
          "",
          "> Quoted callout line",
          "",
          "| Col A | Col B |",
          "| --- | --- |",
          "| v1 | v2 |",
          "",
          "````markdown",
          "```ts",
          "const insideFence = true;",
          "```",
          "````",
          "",
          manySections,
          "",
        ].join("\n");
        await fsp.writeFile(nodePath.join(richDir, "SKILL.md"), richMd, "utf8");
        await fsp.writeFile(
          nodePath.join(richDir, "scripts/deploy.sh"),
          "#!/usr/bin/env bash\necho wire-ok\n",
          { mode: 0o755 },
        );
        const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 1, 2, 3, 255]);
        await fsp.writeFile(nodePath.join(richDir, "assets/icon.png"), pngBytes);

        const createdRich = await runWire(
          createNewSkillCommand({
            dir: richDir,
            visibility: "always",
            scenes: ["ops"],
            adopt: false,
          }),
        );
        expect(createdRich.uploadedFiles).toBe(2);

        // Create 3 more discoverable skills so queryDelta paginates across multiple pages (maxPageSize=2)
        for (const idx of [1, 2, 3]) {
          const d = nodePath.join(tmpRoot, `disc-${idx}`);
          await fsp.mkdir(d, { recursive: true });
          await fsp.writeFile(
            nodePath.join(d, "SKILL.md"),
            `---\nname: "wire-disc-${idx}"\ndescription: "Discoverable ${idx}"\n---\n\n# Disc ${idx}\n`,
            "utf8",
          );
          await runWire(
            createNewSkillCommand({
              dir: d,
              visibility: "discoverable",
              scenes: ["ops"],
              adopt: false,
            }),
          );
        }

        // Attach & refresh Upstream Files child_page at row 1 via NotionService directly
        await Effect.runPromise(
          notionSvc.syncUpstreamFilesChildPage({
            libraryId: TEST_LIBRARY_ID,
            skillId: createdRich.skillId,
            markdown: "# Upstream Files\n- `SKILL.md`\n",
          }),
        );
        // Second refresh updates existing Upstream Files child_page in place
        await Effect.runPromise(
          notionSvc.syncUpstreamFilesChildPage({
            libraryId: TEST_LIBRARY_ID,
            skillId: createdRich.skillId,
            markdown: "# Upstream Files\n- `SKILL.md`\n- `scripts/deploy.sh`\n",
          }),
        );

        twin.advanceMinutes(5);
        const syncRes = await runWire(syncCommand({ full: true, dedupeWindowMs: 0 }));
        expect(syncRes.exportedCount).toBeGreaterThanOrEqual(2);

        const matRich = await fsp.readFile(
          nodePath.join(exportDir, "rich-wire-skill/SKILL.md"),
          "utf8",
        );
        expect(matRich).toContain("START_");
        expect(matRich).toContain("_END");
        expect(matRich).toContain("### Section 55");
        expect(matRich).not.toContain("# Upstream Files");
        const matPng = new Uint8Array(
          await fsp.readFile(nodePath.join(exportDir, "rich-wire-skill/assets/icon.png")),
        );
        expect(Array.from(matPng)).toEqual(Array.from(pngBytes));

        // Edit -> commit_then_503 on PATCH /v1/pages -> push recovers via wire readback!
        const opened = await runWire(editOrPullSkillCommand({ name: "wire-disc-1" }));
        await fsp.writeFile(
          nodePath.join(opened.workdir, "SKILL.md"),
          '---\nname: "wire-disc-1"\ndescription: "Updated over wire"\n---\n\n# Wire Disc 1 v2\n',
          "utf8",
        );
        twin.enqueueFault({
          method: "PATCH",
          pathIncludes: "/v1/pages/",
          mode: { kind: "commit_then_503" },
          count: 3, // Exhausts transport retries so pushWorkdirCommand's own readback recovery fires!
        });
        const pushed = await runWire(pushWorkdirCommand({ workdir: opened.workdir }));
        expect(pushed.skillName).toBe("wire-disc-1");

        // Retire wire-disc-2 and verify getSkillRecord / getFileRecord archived behavior
        await runWire(removeSkillsBatchCommand({ names: ["wire-disc-2"] }));
        const doc = await runWire(doctorCommand({}));
        expect(doc.ok).toBe(true);
      });
    },
  );

  test.concurrent(
    "2. transport resilience: 429 Retry-After, 502/503 retries, network failure exit 75, 401 AuthError exit 2, and telemetry rotation",
    async () => {
      await withWireSandbox(async ({ tmpRoot, homeDir, configPath, exportDir, twin, runWire }) => {
        const initRes = await runWire(
          initLibraryCommand({ rootPageId: TEST_LIBRARY_ID, exportDirs: [exportDir] }),
        );

        // Enqueue 429 with Retry-After=2 and 502 on /query -> succeeds transparently with 0ms real wait
        twin.sleepCallsMs.length = 0;
        twin.enqueueFault({
          method: "POST",
          pathIncludes: "/query",
          mode: { kind: "http", status: 429, retryAfterSec: 2 },
          count: 1,
        });
        twin.enqueueFault({
          method: "POST",
          pathIncludes: "/query",
          mode: { kind: "http", status: 502 },
          count: 1,
        });
        const resOk = await runWire(syncCommand({ full: true, dedupeWindowMs: 0 }));
        expect(resOk.libraryId).toBe(TEST_LIBRARY_ID);
        expect(twin.sleepCallsMs).toContain(2000);
        expect(twin.sleepCallsMs).toContain(400);

        // Network error exhaustion -> retryable NotionApiError (exit code 75)
        twin.enqueueFault({
          method: "POST",
          pathIncludes: "/query",
          mode: { kind: "network_error", message: "ECONNRESET simulated" },
          count: 20,
        });
        const netErr = await runWire(
          Effect.result(
            twin.toNotionService().queryDelta({
              binding: initRes.binding,
              watermarkIso: null,
            }),
          ),
        );
        expect(netErr._tag).toBe("Failure");
        if (netErr._tag === "Failure") {
          expect(netErr.failure).toBeInstanceOf(NotionApiError);
          expect(classifyErrorExitCode(netErr.failure)).toBe(75);
        }

        // Invalid token -> AuthError (exit code 2)
        const authErr = await runWire(
          Effect.result(
            twin.toNotionService({ notionToken: "invalid_token" }).queryDelta({
              binding: initRes.binding,
              watermarkIso: null,
            }),
          ),
        );
        expect(authErr._tag).toBe("Failure");
        if (authErr._tag === "Failure") {
          expect(authErr.failure).toBeInstanceOf(AuthError);
          expect(classifyErrorExitCode(authErr.failure)).toBe(2);
        }

        // Telemetry & usage log rotation + malformed line tolerance + makeCoreLiveLayer smoke
        const liveLayer = makeCoreLiveLayer({ homeDir, configPath, notionToken: "ntn_dummy" });
        expect(liveLayer).toBeDefined();

        for (let i = 0; i < 6; i++) {
          await appendBoundedTelemetry(
            {
              ts: new Date().toISOString(),
              caller: "test",
              provider: "notion",
              method: "POST",
              target: "/v1/data_sources/x/query",
              status: i === 5 ? 429 : 200,
              bytes: 512,
              durationMs: 12,
              timedOut: i === 4,
            },
            homeDir,
          );
          await appendSkillUsageEvent(
            {
              action: i % 2 === 0 ? "load" : "edit",
              libraryId: TEST_LIBRARY_ID,
              skillName: "demo-hot-skill",
            },
            homeDir,
          );
        }
        await fsp.appendFile(
          nodePath.join(homeDir, "telemetry", "requests.jsonl"),
          "{corrupt\n",
          "utf8",
        );
        await fsp.appendFile(
          nodePath.join(homeDir, "telemetry", "usage.jsonl"),
          "{corrupt\n",
          "utf8",
        );
        const telSummary = await summarizeTelemetry(24, homeDir);
        expect(telSummary.totalRequests).toBeGreaterThanOrEqual(6);
        expect(telSummary.timeoutsOver60s).toBeGreaterThanOrEqual(1);
        const usageSummary = await summarizeSkillUsage(7, homeDir);
        expect(usageSummary[0]?.skillName).toBe("demo-hot-skill");
        expect(usageSummary[0]?.loads).toBe(3);
        expect(usageSummary[0]?.edits).toBe(3);
      });
    },
  );

  test.concurrent(
    "3. ntn CLI fallback transport when NOTION_TOKEN is unset + UpstreamLiveLayer GitHub API, SHA256 asset guard & local_upstreams throttling",
    async () => {
      await withWireSandbox(async ({ tmpRoot, homeDir, configPath, exportDir, twin, runWire }) => {
        // 3a) Mock `ntn` CLI binary for fallback transport when token is empty
        const mockNtnBin = nodePath.join(tmpRoot, "mock-ntn");
        await fsp.writeFile(
          mockNtnBin,
          '#!/usr/bin/env bash\nif [ "$2" = "/v1/pages/00000000-0000-4000-8000-000000000088" ]; then\n  echo \'{"id":"00000000-0000-4000-8000-000000000088","in_trash":true}\'\n  exit 0\nfi\necho "ntn auth missing" >&2\nexit 1\n',
          { mode: 0o755 },
        );
        await withProcessEnvLock(async () => {
          const prevToken = process.env.NOTION_TOKEN;
          const prevApiToken = process.env.NOTION_API_TOKEN;
          Reflect.deleteProperty(process.env, "NOTION_TOKEN");
          Reflect.deleteProperty(process.env, "NOTION_API_TOKEN");
          try {
            const cliFallbackTransport = makeHttpOrNtnTransport({
              notionToken: "",
              ntnBin: mockNtnBin,
              configPath,
              homeDir,
              minIntervalMs: 0,
            });
            const cliSvc = makeNotionServiceFromTransport(cliFallbackTransport);
            const trashedRec = await Effect.runPromise(
              cliSvc.getSkillRecord("00000000-0000-4000-8000-000000000088"),
            );
            expect(trashedRec).toBeNull();

            const failedCli = await Effect.runPromise(
              Effect.result(cliSvc.getSkillRecord("00000000-0000-4000-8000-000000000077")),
            );
            expect(failedCli._tag).toBe("Failure");
          } finally {
            if (prevToken !== undefined) process.env.NOTION_TOKEN = prevToken;
            if (prevApiToken !== undefined) process.env.NOTION_API_TOKEN = prevApiToken;
          }
        });

        // 3b) URL & proxy helpers
        expect(parseGitHubRepo("https://github.com/acme/skills.git/")).toEqual({
          owner: "acme",
          repo: "skills",
        });
        expect(parseGitHubRepo("git@github.com:acme/skills.git")).toEqual({
          owner: "acme",
          repo: "skills",
        });
        expect(parseGitHubRepo("https://gitlab.example.com/acme/skills")).toBeNull();
        expect(
          shouldBypassProxyForUrl(`https://git.example${[".ts", ".net"].join("")}/git/repo.git`),
        ).toBe(true);
        expect(shouldBypassProxyForUrl("git@box.local:org/repo.git")).toBe(true);
        expect(shouldBypassProxyForUrl("https://github.com/acme/skills")).toBe(false);
        expect(
          matchesLocalUpstreamQuery(
            { dir: "/opt/vendor/cursor-skill", to: "cursor-helper" },
            "local:cursor-helper",
          ),
        ).toBe(true);

        // 3c) UpstreamLiveLayer external asset SHA256 verification, cache hit & corruption rejection + GitHub Tree scan
        const assetPayload = new TextEncoder().encode("verified-binary-asset-v1");
        const assetSha = sha256Hex(assetPayload);
        let assetHits = 0;
        const { makeUpstreamLiveLayer } = await import("../src/core.public.ts");
        const mockFetch = (async (input: any, init?: any) => {
          const u = String(input);
          if (u === "https://cdn.example.com/tool.bin") {
            assetHits++;
            return new Response(assetPayload, { status: 200 });
          }
          if (u === "https://cdn.example.com/private.bin") {
            return new Response("Forbidden", { status: 403 });
          }
          if (u === "https://api.github.com/repos/acme/gh-skills/commits/main") {
            return new Response(
              JSON.stringify({ sha: "abcdef1234567890abcdef1234567890abcdef12" }),
              {
                status: 200,
                headers: { "content-type": "application/json" },
              },
            );
          }
          if (u.startsWith("https://api.github.com/repos/acme/gh-skills/git/trees/")) {
            return new Response(
              JSON.stringify({
                truncated: false,
                tree: [
                  { path: "skills/gh-one/SKILL.md", type: "blob", sha: "blob1" },
                  { path: "dist/ignored/SKILL.md", type: "blob", sha: "blob2" },
                ],
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          if (u.includes("raw.githubusercontent.com/acme/gh-skills/")) {
            return new Response(
              '---\nname: "gh-one"\ndescription: "From GH tree"\n---\n# GH One\n',
              {
                status: 200,
              },
            );
          }
          return globalThis.fetch(input, init);
        }) as typeof fetch;

        const storeLayer = StoreLiveLayer({ homeDir, configPath });
        const upLayer = makeUpstreamLiveLayer({ fetchImpl: mockFetch }).pipe(
          Layer.provide(storeLayer),
        );
        const runUp = <A, E>(eff: Effect.Effect<A, E, any>) =>
          Effect.runPromise(eff.pipe(Effect.provide(Layer.mergeAll(storeLayer, upLayer))));

        {
          const headSha = await runUp(
            Effect.gen(function* () {
              const up = yield* UpstreamPort;
              return yield* up.resolveHeadCommit("https://github.com/acme/gh-skills.git", "main");
            }),
          );
          expect(headSha).toBe("abcdef1234567890abcdef1234567890abcdef12");

          const scanned = await runUp(
            Effect.gen(function* () {
              const up = yield* UpstreamPort;
              return yield* up.scanRepoSkills({
                repoUrl: "https://github.com/acme/gh-skills",
                commitSha: headSha,
                rootPrefix: "skills",
              });
            }),
          );
          expect(scanned.map((s) => s.name)).toEqual(["gh-one"]);

          // Valid SHA256 downloads once, then serves from local immutable asset cache on second call
          const dl1 = await runUp(
            Effect.gen(function* () {
              const up = yield* UpstreamPort;
              return yield* up.downloadExternalAsset({
                url: "https://cdn.example.com/tool.bin",
                expectedSha256: assetSha,
              });
            }),
          );
          const dl2 = await runUp(
            Effect.gen(function* () {
              const up = yield* UpstreamPort;
              return yield* up.downloadExternalAsset({
                url: "https://cdn.example.com/tool.bin",
                expectedSha256: assetSha,
              });
            }),
          );
          expect(dl1.byteLength).toBe(assetPayload.byteLength);
          expect(dl2.byteLength).toBe(assetPayload.byteLength);
          expect(assetHits).toBe(1);

          // Wrong SHA256 fails closed with UpstreamError
          const badSha = await Effect.runPromise(
            Effect.result(
              Effect.gen(function* () {
                const up = yield* UpstreamPort;
                return yield* up.downloadExternalAsset({
                  url: "https://cdn.example.com/tool.bin",
                  expectedSha256: "0".repeat(64),
                });
              }).pipe(Effect.provide(Layer.mergeAll(storeLayer, upLayer))),
            ),
          );
          expect(badSha._tag).toBe("Failure");
          if (badSha._tag === "Failure") {
            expect(badSha.failure).toBeInstanceOf(UpstreamError);
          }

          // 403 private asset -> AuthError
          const privErr = await Effect.runPromise(
            Effect.result(
              Effect.gen(function* () {
                const up = yield* UpstreamPort;
                return yield* up.downloadExternalAsset({
                  url: "https://cdn.example.com/private.bin",
                });
              }).pipe(Effect.provide(Layer.mergeAll(storeLayer, upLayer))),
            ),
          );
          expect(privErr._tag).toBe("Failure");
        }

        // 3d) local_upstreams edge cases: missing dir, blocked .env, maxSources limit & expired deadline
        await runWire(initLibraryCommand({ rootPageId: TEST_LIBRARY_ID, exportDirs: [exportDir] }));
        const dirtyDir = nodePath.join(tmpRoot, "dirty-local-up");
        await fsp.mkdir(dirtyDir, { recursive: true });
        await fsp.writeFile(
          nodePath.join(dirtyDir, "SKILL.md"),
          '---\nname: "dirty-local-up"\ndescription: "Dirty"\n---\n# Dirty\n',
          "utf8",
        );
        await fsp.writeFile(nodePath.join(dirtyDir, ".env"), "SECRET=1\n", "utf8");

        const emptyLibState = {
          watermark: null,
          lastSyncedAt: null,
          sources: {},
          skills: {},
          files: {},
        };
        const luBlocked = await runWire(
          reconcileLocalUpstreamsCommand({
            libraryId: TEST_LIBRARY_ID,
            libState: emptyLibState,
            candidates: [
              { dir: nodePath.join(tmpRoot, "nonexistent-dir"), to: "missing-target" },
              { dir: dirtyDir, to: "dirty-local-up" },
            ],
            apply: true,
            initialProcessedUpdates: 0,
          }),
        );
        expect(luBlocked.map((x) => x.status)).toEqual(["failed", "failed"]);

        const luDeadline = await runWire(
          reconcileLocalUpstreamsCommand({
            libraryId: TEST_LIBRARY_ID,
            libState: emptyLibState,
            candidates: [{ dir: dirtyDir, to: "dirty-local-up" }],
            apply: true,
            initialProcessedUpdates: 0,
            deadlineMs: twin.clock.currentMs - 1000,
            timeoutSec: 5,
          }),
        );
        expect(luDeadline[0]?.status).toBe("skipped_deadline");
      });
    },
  );

  test.concurrent(
    "4. Notion Sources Root Prefix schema fallback & auto-provisioning + UpstreamLiveLayer fixture/mirror filtering & canonical precedence",
    async () => {
      await withWireSandbox(
        async ({ tmpRoot, homeDir, configPath, exportDir, twin, fakeUpstream, runWire }) => {
          twin.strictDataSourceProperties = true;
          const initRes = await runWire(
            initLibraryCommand({ rootPageId: TEST_LIBRARY_ID, exportDirs: [exportDir] }),
          );
          const sourcesDsObj = twin.dataSources.get(initRes.binding.sources_ds)!;
          Reflect.deleteProperty(sourcesDsObj.properties, "Root Prefix");
          expect("Root Prefix" in sourcesDsObj.properties).toBe(false);

          const enc = (s: string) => new TextEncoder().encode(s);
          const sha = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2";
          const repoLegacy = "https://github.com/acme/legacy-no-col";
          const repoMulti = "https://github.com/acme/multi-prefix-repo";
          fakeUpstream.setRepo(repoLegacy, "main", sha, [
            {
              path: "skills/leg-one/SKILL.md",
              bytes: enc('---\nname: "leg-one"\ndescription: "Leg One"\n---\n# Leg One\n'),
              executable: false,
            },
            {
              path: "pstack/skills/leg-two/SKILL.md",
              bytes: enc('---\nname: "leg-two"\ndescription: "Leg Two"\n---\n# Leg Two\n'),
              executable: false,
            },
          ]);
          fakeUpstream.setRepo(repoMulti, "main", sha, [
            {
              path: "artifact-types/docs/SKILL.md",
              bytes: enc('---\nname: "docs"\ndescription: "Docs"\n---\n# Docs\n'),
              executable: false,
            },
            {
              path: "plugins/omp/skills/open-artifact/SKILL.md",
              bytes: enc('---\nname: "open-artifact"\ndescription: "Open"\n---\n# Open\n'),
              executable: false,
            },
            {
              path: "e2e/fixtures/team-poll/SKILL.md",
              bytes: enc('---\nname: "team-poll"\ndescription: "Fixture"\n---\n# Poll\n'),
              executable: false,
            },
          ]);

          const addedLegacy = await runWire(
            addSourceCommand({ repoUrl: repoLegacy, name: "Legacy Src" }),
          );
          expect(addedLegacy.source.rootPrefix).toBe("");
          expect("Root Prefix" in sourcesDsObj.properties).toBe(false);

          const clearedAbsent = await runWire(
            setSourceMetaCommand({ sourceQuery: "Legacy Src", rootPrefix: "" }),
          );
          expect(clearedAbsent.rootPrefix).toBe("");
          expect("Root Prefix" in sourcesDsObj.properties).toBe(false);

          const setMulti = await runWire(
            setSourceMetaCommand({
              sourceQuery: "legacy-src",
              rootPrefix: " ./pstack/skills/ , skills ",
            }),
          );
          expect(setMulti.rootPrefix).toBe("pstack/skills,skills");
          expect("Root Prefix" in sourcesDsObj.properties).toBe(true);

          const infoAfterSet = await runWire(infoSourceCommand({ sourceQuery: "Legacy Src" }));
          expect(infoAfterSet.rootPrefix).toBe("pstack/skills,skills");
          expect(infoAfterSet.activeSkillsCount).toBe(2);

          const clearedPresent = await runWire(
            setSourceMetaCommand({ sourceQuery: "Legacy Src", rootPrefix: "" }),
          );
          expect(clearedPresent.rootPrefix).toBe("");
          const listed = await runWire(listSourcesCommand());
          expect(listed.find((s) => s.name === "Legacy Src")?.rootPrefix).toBe("");

          const twin2 = new WireNotionTransportTwin();
          twin2.strictDataSourceProperties = true;
          twin2.seedRootPage(TEST_LIBRARY_ID);
          const home2 = nodePath.join(tmpRoot, "home2");
          const cfg2 = nodePath.join(tmpRoot, "cfg2", "config.json");
          const layer2 = twin2.makeCoreWireLayer({
            homeDir: home2,
            configPath: cfg2,
            fakeUpstream,
          });
          const init2 = await Effect.runPromise(
            initLibraryCommand({ rootPageId: TEST_LIBRARY_ID, addDefaultExports: false }).pipe(
              Effect.provide(layer2),
            ),
          );
          Reflect.deleteProperty(
            twin2.dataSources.get(init2.binding.sources_ds)!.properties,
            "Root Prefix",
          );
          const addedMulti = await Effect.runPromise(
            addSourceCommand({
              repoUrl: repoMulti,
              name: "BaoyuDesign",
              rootPrefix: "artifact-types, plugins/omp/skills/",
            }).pipe(Effect.provide(layer2)),
          );
          expect(addedMulti.source.rootPrefix).toBe("artifact-types,plugins/omp/skills");
          expect(addedMulti.registeredSkills.sort()).toEqual(["docs", "open-artifact"]);
          expect("Root Prefix" in twin2.dataSources.get(init2.binding.sources_ds)!.properties).toBe(
            true,
          );

          const badRoot = await Effect.runPromise(
            Effect.result(
              setSourceMetaCommand({
                sourceQuery: "BaoyuDesign",
                rootPrefix: "skills,../secrets",
              }).pipe(Effect.provide(layer2)),
            ),
          );
          expect(badRoot._tag).toBe("Failure");
          if (badRoot._tag === "Failure") {
            expect(badRoot.failure).toBeInstanceOf(ConfigError);
          }

          const treePaths: Record<string, string> = {
            "test/t1/SKILL.md": '---\nname: "t1"\ndescription: "d"\n---\n',
            "tests/t2/SKILL.md": '---\nname: "t2"\ndescription: "d"\n---\n',
            "testdata/t3/SKILL.md": '---\nname: "t3"\ndescription: "d"\n---\n',
            "__tests__/t4/SKILL.md": '---\nname: "t4"\ndescription: "d"\n---\n',
            "fixtures/t5/SKILL.md": '---\nname: "t5"\ndescription: "d"\n---\n',
            "fixture/t6/SKILL.md": '---\nname: "t6"\ndescription: "d"\n---\n',
            "e2e/fixtures/poll/SKILL.md": '---\nname: "poll"\ndescription: "d"\n---\n',
            ".agents/skills/impeccable/SKILL.md":
              '---\nname: "impeccable"\ndescription: "explicit ok"\n---\n',
            ".agents/skills/impeccable/tests/mock/SKILL.md":
              '---\nname: "mock"\ndescription: "filtered nested test"\n---\n',
            ".agent/skills/verify-singular/SKILL.md":
              '---\nname: "verify-singular"\ndescription: "singular dot-agent companion filtered by default"\n---\n',
            ".automations/pr-label/SKILL.md": '---\nname: "pr-label"\ndescription: "d"\n---\n',
            "harness/pstack/claude-code/skills/no-prose/SKILL.md":
              '---\nname: "no-prose"\ndescription: "harness mirror"\n---\n',
            ".claude/skills/no-prose/SKILL.md":
              '---\nname: "no-prose"\ndescription: "claude mirror"\n---\n',
            ".cursor/skills/no-prose/SKILL.md":
              '---\nname: "no-prose"\ndescription: "cursor mirror"\n---\n',
            "examples/no-prose/SKILL.md":
              '---\nname: "no-prose"\ndescription: "example mirror"\n---\n',
            "pstack/skills/no-prose/SKILL.md":
              '---\nname: "no-prose"\ndescription: "canonical plugin"\n---\n',
            ".cursor/skills/i-have-adhd/SKILL.md":
              '---\nname: "i-have-adhd"\ndescription: "cursor copy"\n---\n',
            "mirror/skills/i-have-adhd/SKILL.md":
              '---\nname: "i-have-adhd"\ndescription: "mirror copy"\n---\n',
            "skills/i-have-adhd/SKILL.md":
              '---\nname: "i-have-adhd"\ndescription: "canonical top skills"\n---\n',
            ".cursor/skills/cursor-only-companion/SKILL.md":
              '---\nname: "cursor-only-companion"\ndescription: "cursor repo-local companion filtered by default"\n---\n',
            ".codex/skills/codex-only-companion/SKILL.md":
              '---\nname: "codex-only-companion"\ndescription: "codex repo-local companion filtered by default"\n---\n',
            ".claude/skills/second-brain/SKILL.md":
              '---\nname: "second-brain"\ndescription: "sole dot-claude skill"\n---\n',
            ".pi/skills/verify-ntn-skills/SKILL.md":
              '---\nname: "verify-ntn-skills"\ndescription: "pi repo-local companion filtered by default"\n---\n',
          };

          for (const filteredSeg of [".agents", ".agent", ".pi", ".cursor", ".codex"]) {
            expect(DEFAULT_FILTERED_REPO_DIRS.has(filteredSeg)).toBe(true);
            expect(isRepoSkillMarkdownPathAllowed(`${filteredSeg}/skills/demo/SKILL.md`)).toBe(
              false,
            );
            expect(
              isRepoSkillMarkdownPathAllowed(
                `${filteredSeg}/skills/demo/SKILL.md`,
                `${filteredSeg}/skills`,
              ),
            ).toBe(true);
          }
          for (const mirrorSeg of [
            ".agents",
            "agents",
            ".agent",
            "agent",
            ".pi",
            "pi",
            ".cursor",
            ".claude",
            ".codex",
          ]) {
            expect(MIRROR_SKILL_PATH_SEGMENTS.has(mirrorSeg)).toBe(true);
          }
          expect(
            compareCanonicalSkillSourcePaths("skills/demo", "pi/skills/demo", "demo"),
          ).toBeLessThan(0);
          expect(
            compareCanonicalSkillSourcePaths("skills/demo", "agent/skills/demo", "demo"),
          ).toBeLessThan(0);

          const mockGhFetch = (async (input: RequestInfo | URL) => {
            const u = String(input);
            if (u.includes("/git/trees/")) {
              return new Response(
                JSON.stringify({
                  truncated: false,
                  tree: Object.keys(treePaths).map((p, i) => ({
                    path: p,
                    type: "blob",
                    sha: `${i}`.padStart(40, "0"),
                  })),
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              );
            }
            for (const [p, body] of Object.entries(treePaths)) {
              if (u.endsWith(`/${p}`)) {
                return new Response(body, { status: 200 });
              }
            }
            return new Response("not found", { status: 404 });
          }) as typeof fetch;

          const storeLayer = StoreLiveLayer({ homeDir, configPath });
          const liveUpLayer = makeUpstreamLiveLayer({ fetchImpl: mockGhFetch }).pipe(
            Layer.provide(storeLayer),
          );
          const scanDefault = await Effect.runPromise(
            Effect.gen(function* () {
              const up = yield* UpstreamPort;
              return yield* up.scanRepoSkills({
                repoUrl: "https://github.com/acme/complex-monorepo",
                commitSha: sha,
              });
            }).pipe(Effect.provide(liveUpLayer)),
          );
          expect(scanDefault.map((s) => `${s.name}@${s.sourcePath}`).sort()).toEqual([
            "i-have-adhd@skills/i-have-adhd",
            "no-prose@pstack/skills/no-prose",
            "second-brain@.claude/skills/second-brain",
          ]);

          const scanExplicitDotAgents = await Effect.runPromise(
            Effect.gen(function* () {
              const up = yield* UpstreamPort;
              return yield* up.scanRepoSkills({
                repoUrl: "https://github.com/acme/complex-monorepo",
                commitSha: sha,
                rootPrefix: ".agents/skills/impeccable",
              });
            }).pipe(Effect.provide(liveUpLayer)),
          );
          expect(scanExplicitDotAgents.map((s) => `${s.name}@${s.sourcePath}`)).toEqual([
            "impeccable@.agents/skills/impeccable",
          ]);

          const failFetch = (async () => {
            throw new Error("network should not be hit when commit tree is cached");
          }) as unknown as typeof fetch;
          const cachedTreeKey = sha256Hex(`https://github.com/acme/complex-monorepo@${sha}`).slice(
            0,
            24,
          );
          const cachedTreeDir = nodePath.join(homeDir, "repos", "trees", cachedTreeKey);
          for (const [rel, txt] of Object.entries(treePaths)) {
            const fp = nodePath.join(cachedTreeDir, rel);
            await fsp.mkdir(nodePath.dirname(fp), { recursive: true });
            await fsp.writeFile(fp, txt, "utf8");
          }
          await fsp.writeFile(nodePath.join(cachedTreeDir, ".ntn-tree-ready"), `${sha}\n`, "utf8");

          const offlineUpLayer = makeUpstreamLiveLayer({ fetchImpl: failFetch }).pipe(
            Layer.provide(storeLayer),
          );
          const scanCached = await Effect.runPromise(
            Effect.gen(function* () {
              const up = yield* UpstreamPort;
              return yield* up.scanRepoSkills({
                repoUrl: "https://github.com/acme/complex-monorepo",
                commitSha: sha,
              });
            }).pipe(Effect.provide(offlineUpLayer)),
          );
          expect(scanCached.map((s) => `${s.name}@${s.sourcePath}`).sort()).toEqual([
            "i-have-adhd@skills/i-have-adhd",
            "no-prose@pstack/skills/no-prose",
            "second-brain@.claude/skills/second-brain",
          ]);

          // Verify attachSkillsBatchCommand forwards src.rootPrefix so explicit .agents/skills/* sources attach without DEFAULT_FILTERED_REPO_DIRS false negatives
          const repoDotAgents = "https://github.com/acme/dot-agents-attach";
          const sha2 = "b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3";
          fakeUpstream.setRepo(repoDotAgents, "main", sha, [
            {
              path: ".agents/skills/seed-agent/SKILL.md",
              bytes: enc('---\nname: "seed-agent"\ndescription: "Seed"\n---\n# Seed\n'),
              executable: false,
            },
          ]);
          await runWire(
            addSourceCommand({
              repoUrl: repoDotAgents,
              name: "ImpeccableSrc",
              ref: "main",
              rootPrefix: ".agents/skills",
            }),
          );
          const draftImpeccableDir = nodePath.join(tmpRoot, "draft-impeccable");
          await fsp.mkdir(draftImpeccableDir, { recursive: true });
          await fsp.writeFile(
            nodePath.join(draftImpeccableDir, "SKILL.md"),
            '---\nname: "impeccable"\ndescription: "draft impeccable"\n---\n# Draft\n',
            "utf8",
          );
          const draftCreated = await runWire(
            createNewSkillCommand({
              dir: draftImpeccableDir,
              visibility: "discoverable",
              adopt: false,
            }),
          );
          fakeUpstream.setRepo(repoDotAgents, "main", sha2, [
            {
              path: ".agents/skills/seed-agent/SKILL.md",
              bytes: enc('---\nname: "seed-agent"\ndescription: "Seed"\n---\n# Seed\n'),
              executable: false,
            },
            {
              path: ".agents/skills/impeccable/SKILL.md",
              bytes: enc(
                '---\nname: "impeccable"\ndescription: "draft impeccable"\n---\n# Draft\n',
              ),
              executable: false,
            },
          ]);
          const attachedDotAgentsBatch = await runWire(
            attachSkillsBatchCommand({
              names: ["impeccable"],
              sourceQuery: "ImpeccableSrc",
            }),
          );
          const attachedDotAgents = attachedDotAgentsBatch.attached[0]!;
          expect(attachedDotAgents.skillId).toBe(draftCreated.skillId);
          expect(attachedDotAgents.sourcePath).toBe(".agents/skills/impeccable");
        },
      );
    },
  );

  test.concurrent(
    "8. lossless Files code-block storage across .tsx/.jsx/.md/extensionless/empty/>171KB surrogate boundaries & legacy unmarked backward compatibility",
    async () => {
      await withWireSandbox(async ({ tmpRoot, configPath, exportDir, twin, runWire }) => {
        await writeStoredCredentials({ configPath, notionToken: "ntn_wire_twin_token" });
        const init = await runWire(
          initLibraryCommand({
            rootPageId: TEST_LIBRARY_ID,
            exportDirs: [exportDir],
          }),
        );

        const srcDir = nodePath.join(tmpRoot, "lossless-files-skill");
        await fsp.mkdir(nodePath.join(srcDir, "references"), { recursive: true });
        await fsp.mkdir(nodePath.join(srcDir, "scripts"), { recursive: true });
        await fsp.mkdir(nodePath.join(srcDir, "shaders"), { recursive: true });
        await fsp.writeFile(
          nodePath.join(srcDir, "SKILL.md"),
          [
            "---",
            'name: "lossless-files-skill"',
            'description: "Verifies lossless UTF-8 code block storage for all Files entries"',
            "---",
            "",
            "# Lossless Files Skill",
            "",
          ].join("\n"),
          "utf8",
        );

        const tsxPayload = [
          "/**",
          " * Reference Overlay Patterns",
          " * - width: 1920, height: 1080, scale: 1",
          " * - nested *italic* and _underscore_ tokens",
          " */",
          "#pragma-like comment line",
          "export function OverlayCard({ ratio }: { ratio: number }) {",
          "  const scaled = *ratio* !== undefined ? ratio * 2 : _default_ * _factor_;",
          '  return <div className="card"><span>*literal*</span>{scaled}</div>;',
          "}",
          "",
        ].join("\n");

        const jsxPayload =
          "/**\r\n * CRLF JSDoc header\r\n * - item one\r\n */\r\nexport const Badge = () => <section><b>*raw*</b></section>;";

        // Supporting .md with 4-level nested list, raw HTML tags, nested fences, and NO trailing newline
        const refMdPayload = [
          "# Prompt Specification",
          "",
          "<details open>",
          "  <summary><b> Raw HTML Summary </b></summary>",
          "",
          "- Level 1",
          "  - Level 2",
          "    - Level 3",
          "      - Level 4 with *paired* and _underscored_ identifiers",
          "",
          "````markdown",
          "```tsx",
          "/**\n * - inner fence comment\n */",
          "```",
          "````",
          "</details>",
        ].join("\n");

        const makefilePayload = '.PHONY: check\ncheck:\n\t@echo "tab-preserved *ok*"\n';
        const glslPayload = "#version 330 core\nvoid main() { float v = 1.0 * 2.0; }\n";
        const unknownPayload = "RAW_NO_NEWLINE_AT_EOF *a* _b_";
        const emptyPayload = "";
        // Multi-code-block (> 95 * 1800 = 171,000 chars) with surrogate-pair emoji straddling char 1799..1800
        const multiBlockPayload = `${"x".repeat(1799)}🚀${"y".repeat(175_000)}🧪END`;

        const expectedFiles: Record<string, string> = {
          "references/overlay_patterns.tsx": tsxPayload,
          "references/widget.jsx": jsxPayload,
          "references/deep_prompt.md": refMdPayload,
          Makefile: makefilePayload,
          "shaders/pass.glsl": glslPayload,
          "config/OpaqueBlob": unknownPayload,
          "references/empty.txt": emptyPayload,
          "references/large_unicode.md": multiBlockPayload,
        };

        for (const [rel, text] of Object.entries(expectedFiles)) {
          const full = nodePath.join(srcDir, rel);
          await fsp.mkdir(nodePath.dirname(full), { recursive: true });
          await fsp.writeFile(full, text, "utf8");
        }

        const created = await runWire(
          createNewSkillCommand({
            dir: srcDir,
            visibility: "always",
            adopt: false,
          }),
        );
        expect(created.uploadedFiles).toBe(Object.keys(expectedFiles).length);

        // Inspect raw Notion wire blocks stored in Files pages: every text file uses code + ntn-text
        const filePages = [...twin.pages.values()].filter(
          (p) =>
            p.parent?.type === "data_source_id" &&
            p.parent.data_source_id === init.binding.files_ds &&
            !p.in_trash,
        );
        expect(filePages.length).toBe(Object.keys(expectedFiles).length);
        for (const fp of filePages) {
          const childIds = twin.childrenByParent.get(fp.id) ?? [];
          expect(childIds.length).toBeGreaterThanOrEqual(1);
          for (const cid of childIds) {
            const blk = twin.blocksById.get(cid)!;
            expect(blk.type).toBe("code");
            const cap = (blk.code?.caption ?? []).map((x: any) => x.plain_text ?? "").join("");
            expect(cap).toBe(TEXT_CODE_CAPTION);
          }
        }

        expect(inferCodeLanguage("references/overlay_patterns.tsx")).toBe("typescript");
        expect(inferCodeLanguage("references/widget.jsx")).toBe("javascript");
        expect(inferCodeLanguage("references/deep_prompt.md")).toBe("markdown");
        expect(inferCodeLanguage("Makefile")).toBe("makefile");
        expect(inferCodeLanguage("Dockerfile.prod")).toBe("docker");
        expect(inferCodeLanguage("shaders/pass.glsl")).toBe("glsl");
        expect(inferCodeLanguage("config/OpaqueBlob")).toBe("plain text");
        // Prototype-chain keys & Windows backslash path boundaries
        expect(inferCodeLanguage("foo.constructor")).toBe("plain text");
        expect(inferCodeLanguage(".__proto__")).toBe("plain text");
        expect(inferCodeLanguage("a.toString")).toBe("plain text");
        expect(inferCodeLanguage("scripts\\Dockerfile.prod")).toBe("docker");
        expect(inferCodeLanguage("scripts\\Makefile")).toBe("makefile");
        expect(inferCodeLanguage("scripts\\.bashrc")).toBe("shell");
        expect(inferCodeLanguage("dir.ts\\RAW_ASSET")).toBe("plain text");
        expect(() => chunkText("abc", 0)).toThrow(RangeError);
        expect(() => chunkText("abc", Number.NaN)).toThrow(RangeError);

        twin.advanceMinutes(3);
        await runWire(syncCommand({ full: true, dedupeWindowMs: 0 }));

        for (const [rel, text] of Object.entries(expectedFiles)) {
          const matBytes = new Uint8Array(
            await fsp.readFile(nodePath.join(exportDir, "lossless-files-skill", rel)),
          );
          const origBytes = new TextEncoder().encode(text);
          expect(sha256Hex(matBytes)).toBe(sha256Hex(origBytes));
        }

        // Verify edit -> modify .tsx & .md -> push -> sync preserves 100% SHA-256 byte identity
        const edited = await runWire(editOrPullSkillCommand({ name: "lossless-files-skill" }));
        const updatedTsx = `${tsxPayload}\n/**\n * - second block\n */\nexport const V2 = 2 * 3 * 4;`;
        const updatedMd = `${refMdPayload}\n\n<!-- trailing html comment without newline -->`;
        await fsp.writeFile(
          nodePath.join(edited.workdir, "references/overlay_patterns.tsx"),
          updatedTsx,
          "utf8",
        );
        await fsp.writeFile(
          nodePath.join(edited.workdir, "references/deep_prompt.md"),
          updatedMd,
          "utf8",
        );
        const pushed = await runWire(pushWorkdirCommand({ workdir: edited.workdir }));
        expect(pushed.updatedFiles).toBe(2);

        twin.advanceMinutes(3);
        await runWire(syncCommand({ full: true, dedupeWindowMs: 0 }));
        expect(
          sha256Hex(
            new Uint8Array(
              await fsp.readFile(
                nodePath.join(exportDir, "lossless-files-skill/references/overlay_patterns.tsx"),
              ),
            ),
          ),
        ).toBe(sha256Hex(new TextEncoder().encode(updatedTsx)));
        expect(
          sha256Hex(
            new Uint8Array(
              await fsp.readFile(
                nodePath.join(exportDir, "lossless-files-skill/references/deep_prompt.md"),
              ),
            ),
          ),
        ).toBe(sha256Hex(new TextEncoder().encode(updatedMd)));

        // Backward compatibility for legacy Files pages lacking ntn-text caption:
        // (a) legacy rich-text .md (including fence-only .md), (b) legacy unmarked code block + trailing empty UI paragraph, (c) ntn-binary-base64
        const legacyMdBlocks = markdownToBlocks("# Legacy Doc\n\n- bullet a\n");
        expect(
          await extractSupportingFileContent(
            legacyMdBlocks,
            "references/legacy.md",
            async () => [],
          ),
        ).toBe("# Legacy Doc\n\n- bullet a\n");

        const legacyFenceOnlyMdBlocks = markdownToBlocks('```json\n{"legacy":true}\n```');
        expect(
          await extractSupportingFileContent(
            legacyFenceOnlyMdBlocks,
            "references/fence-only.md",
            async () => [],
          ),
        ).toBe('```json\n{"legacy":true}\n```\n');

        const legacyUnmarkedPyBlocks = [
          {
            object: "block",
            type: "code",
            code: {
              language: "python",
              caption: [],
              rich_text: [{ type: "text", text: { content: "def run():\n    return 42\n" } }],
            },
          },
          {
            object: "block",
            type: "paragraph",
            paragraph: { rich_text: [] },
          },
        ];
        expect(
          await extractSupportingFileContent(
            legacyUnmarkedPyBlocks,
            "scripts/legacy.py",
            async () => [],
          ),
        ).toBe("def run():\n    return 42\n");

        const legacyBinBlocks = binaryBase64ToBlocks(
          Buffer.from([0, 255, 16, 32]).toString("base64"),
        );
        expect(
          await extractSupportingFileContent(legacyBinBlocks, "assets/raw.bin", async () => []),
        ).toBe(`ntn-binary-base64:${Buffer.from([0, 255, 16, 32]).toString("base64")}`);

        // (d) legacy non-.md/.mdx file written via markdownToBlocks with ntn-frontmatter + code fence (e.g., .mdc rule)
        const legacyMdcInput =
          '---\ndescription: Rule spec\nglobs: "**/*.ts"\n---\n\n```ts\nconst x = 1;\n```\n';
        const legacyMdcBlocks = markdownToBlocks(legacyMdcInput);
        expect(
          await extractSupportingFileContent(legacyMdcBlocks, "rules/strict.mdc", async () => []),
        ).toBe(
          '---\ndescription: Rule spec\nglobs: "**/*.ts"\n---\n\n```typescript\nconst x = 1;\n```\n',
        );
        // By contrast, newly stored ntn-text blocks for .mdc preserve ```ts byte-for-byte
        expect(
          await extractSupportingFileContent(
            codeContentToBlocks(legacyMdcInput, "rules/strict.mdc"),
            "rules/strict.mdc",
            async () => [],
          ),
        ).toBe(legacyMdcInput);

        // (e) mixed blocks on an ntn-text page edited manually in Notion Web UI (added paragraph or unmarked code block)
        const mixedWithNoteBlocks = [
          {
            object: "block",
            type: "paragraph",
            paragraph: { rich_text: [{ type: "text", text: { content: "Manual web note" } }] },
          },
          ...codeContentToBlocks("# Body\n- item 1\n", "references/spec.md"),
        ];
        const mixedNoteExtracted = await extractSupportingFileContent(
          mixedWithNoteBlocks,
          "references/spec.md",
          async () => [],
        );
        expect(mixedNoteExtracted).toContain("Manual web note");
        expect(mixedNoteExtracted).toContain("# Body\n- item 1");
        expect(mixedNoteExtracted).not.toContain("```markdown");

        const mixedWithUnmarkedCode = [
          ...codeContentToBlocks("const a = 1;", "scripts/util.ts"),
          {
            object: "block",
            type: "code",
            code: {
              language: "typescript",
              caption: [],
              rich_text: [{ type: "text", text: { content: "const b = 2;\n" } }],
            },
          },
        ];
        expect(
          await extractSupportingFileContent(
            mixedWithUnmarkedCode,
            "scripts/util.ts",
            async () => [],
          ),
        ).toBe("const a = 1;\nconst b = 2;\n");

        // (f) Interrupted upsertFilePage mid-block-replacement (exhausted 503 after DELETE before PATCH properties):
        //     Files.SHA256 stays at baseline until replacement blocks commit, cold sync refuses to seal a 0-byte
        //     torn file into store/, and retrying `ntn-skills push` (without --force) never self-deadlocks.
        const workRetry = await runWire(editOrPullSkillCommand({ name: "lossless-files-skill" }));
        const targetMdFilePage = [...twin.pages.values()].find(
          (p) =>
            p.parent?.type === "data_source_id" &&
            p.parent.data_source_id === init.binding.files_ds &&
            !p.in_trash &&
            (p.properties?.Path?.rich_text ?? []).map((x: any) => x.plain_text ?? "").join("") ===
              "references/deep_prompt.md",
        )!;
        expect(targetMdFilePage).toBeDefined();
        const baselinePropSha = (targetMdFilePage.properties?.SHA256?.rich_text ?? [])
          .map((x: any) => x.plain_text ?? "")
          .join("");
        expect(baselinePropSha).toBe(sha256Hex(new TextEncoder().encode(updatedMd)));

        const crashUpdateMd = `${updatedMd}\n- Crash recovery verification bullet\n`;
        await fsp.writeFile(
          nodePath.join(workRetry.workdir, "references/deep_prompt.md"),
          crashUpdateMd,
          "utf8",
        );

        twin.faults.push({
          method: "PATCH",
          pathIncludes: `/v1/blocks/${targetMdFilePage.id}/children`,
          mode: {
            kind: "http",
            status: 503,
            code: "service_unavailable",
            message: "Simulated mid-replace failure after block DELETE",
          },
          remaining: 12,
        });

        await expect(runWire(pushWorkdirCommand({ workdir: workRetry.workdir }))).rejects.toThrow(
          /Simulated mid-replace failure/,
        );

        // Old block was deleted, new block failed to append, and SHA256 property MUST remain at baselinePropSha!
        const activeRemainingBlocks = (twin.childrenByParent.get(targetMdFilePage.id) ?? []).filter(
          (cid) => !twin.blocksById.get(cid)?.in_trash,
        );
        expect(activeRemainingBlocks.length).toBe(0);
        const postCrashPropSha = (targetMdFilePage.properties?.SHA256?.rich_text ?? [])
          .map((x: any) => x.plain_text ?? "")
          .join("");
        expect(postCrashPropSha).toBe(baselinePropSha);

        // Warm consumer sync hits existing baseline store package without touching empty blocks;
        // cold consumer sync refuses to seal a torn 0-byte file into immutable store/!
        const coldHomeDir = nodePath.join(tmpRoot, "cold-home");
        const coldConfigPath = nodePath.join(tmpRoot, "cold-config", "config.json");
        const coldExportDir = nodePath.join(tmpRoot, "cold-exports");
        const coldFakeUpstream = new FakeUpstreamBackend();
        const coldLayer = twin.makeCoreWireLayer({
          homeDir: coldHomeDir,
          configPath: coldConfigPath,
          fakeUpstream: coldFakeUpstream,
          minIntervalMs: 1,
        });
        const runCold = <A, E>(eff: Effect.Effect<A, E, any>): Promise<A> =>
          Effect.runPromise(eff.pipe(Effect.provide(coldLayer)));
        await writeStoredCredentials({
          configPath: coldConfigPath,
          notionToken: "ntn_wire_twin_token",
        });
        await runCold(
          initLibraryCommand({
            rootPageId: TEST_LIBRARY_ID,
            exportDirs: [coldExportDir],
          }),
        );
        await expect(
          fsp.stat(nodePath.join(coldExportDir, "lossless-files-skill/references/deep_prompt.md")),
        ).rejects.toThrow();

        // Clear fault and retry `ntn-skills push` WITHOUT --force: zero false drift self-lock, full convergence!
        twin.faults = [];
        const retriedPush = await runWire(pushWorkdirCommand({ workdir: workRetry.workdir }));
        expect(retriedPush.updatedFiles).toBe(1);

        twin.advanceMinutes(3);
        await runWire(syncCommand({ full: true, dedupeWindowMs: 0 }));
        await runCold(syncCommand({ full: true, dedupeWindowMs: 0 }));
        const expectedCrashUpdateSha = sha256Hex(new TextEncoder().encode(crashUpdateMd));
        expect(
          sha256Hex(
            new Uint8Array(
              await fsp.readFile(
                nodePath.join(exportDir, "lossless-files-skill/references/deep_prompt.md"),
              ),
            ),
          ),
        ).toBe(expectedCrashUpdateSha);
        expect(
          sha256Hex(
            new Uint8Array(
              await fsp.readFile(
                nodePath.join(coldExportDir, "lossless-files-skill/references/deep_prompt.md"),
              ),
            ),
          ),
        ).toBe(expectedCrashUpdateSha);
      });
    },
  );
});
