import { describe, expect, test } from "bun:test";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as nodePath from "node:path";
import {
  TEST_LIBRARY_ID,
  findSkillsCommand,
  initLibraryCommand,
  loadSkillCommand,
  removeInternalCachePath,
  syncCommand,
  writeStoredCredentials,
} from "@ntn-skills/core";
import { Effect } from "effect";
import { FakeUpstreamBackend } from "../../core/test/fakes.ts";
import { cleanupSandboxTrashBucket, withProcessEnvLock } from "../../core/test/preload.ts";
import { WireNotionTransportTwin } from "../../core/test/wire-notion-twin.ts";
import { registerNtnSkillsExtension } from "../../pi-extension/src/index.ts";
import { normalizeCliArgvForJson, runCli } from "../src/main.ts";
import { createMcpMessageHandler } from "../src/mcp-server.ts";

let cliMutex: Promise<unknown> = Promise.resolve();

async function invokeCli(
  argv: ReadonlyArray<string>,
  coreLayer: ReturnType<WireNotionTransportTwin["makeCoreWireLayer"]>,
): Promise<{ readonly status: number; readonly stdout: string; readonly stderr: string }> {
  const prev = cliMutex;
  let release!: () => void;
  cliMutex = new Promise<void>((r) => {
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

describe("CLI, MCP & Pi-extension surface for Control-Plane Governance (Slices 1-4)", () => {
  test("Executable CLI journey: config show/ignore, new --draft, status provenance/drafts, batch set flags & no-op pruning, rm --into/--superseded-by, load --path-only stderr purity, info retired, doctor --strict, MCP & Pi $alias", async () => {
    await withProcessEnvLock(async () => {
      const tmp = await fsp.mkdtemp(nodePath.join(os.tmpdir(), "ntn-cli-gov-"));
      const homeDir = nodePath.join(tmp, "home");
      const configPath = nodePath.join(tmp, "config.json");
      const exportDir = nodePath.join(tmp, "export-agents");
      const prevHome = process.env.HOME;
      const prevNtnHome = process.env.NTN_SKILLS_HOME;
      const prevNtnCfg = process.env.NTN_SKILLS_CONFIG;
      process.env.HOME = homeDir;
      process.env.NTN_SKILLS_HOME = nodePath.join(homeDir, ".local/share/ntn-skills");
      process.env.NTN_SKILLS_CONFIG = configPath;

      try {
        await fsp.mkdir(homeDir, { recursive: true });
        await fsp.mkdir(exportDir, { recursive: true });

        const twin = new WireNotionTransportTwin();
        twin.seedRootPage(TEST_LIBRARY_ID);
        const fakeUpstream = new FakeUpstreamBackend();
        const layer = twin.makeCoreWireLayer({
          homeDir: process.env.NTN_SKILLS_HOME,
          configPath,
          fakeUpstream,
        });
        const runCore = <A, E>(eff: Effect.Effect<A, E, any>) =>
          Effect.runPromise(eff.pipe(Effect.provide(layer)));

        await writeStoredCredentials({ notionToken: "synthetic-test-token", configPath });
        await runCore(
          initLibraryCommand({
            rootPageId: TEST_LIBRARY_ID,
            exportDirs: [exportDir],
            noSeedSelf: true,
          }),
        );

        // 1. normalizeCliArgvForJson supports all 11 new value-taking flags before --json
        expect(
          normalizeCliArgvForJson(["rm", "old-tool", "--json", "--into", "new-tool"])
            .normalizedArgv,
        ).toEqual(["rm", "old-tool", "--into", "new-tool", "--json"]);
        expect(
          normalizeCliArgvForJson([
            "config",
            "ignore",
            "--json",
            "--add",
            "ext-*",
            "--target",
            exportDir,
          ]).normalizedArgv,
        ).toEqual(["config", "ignore", "--add", "ext-*", "--target", exportDir, "--json"]);

        // 2. config show & config ignore executable CLI parity
        const rCfgShow0 = await invokeCli(["config", "show", "--json"], layer);
        expect(rCfgShow0.status).toBe(0);
        expect(JSON.parse(rCfgShow0.stdout).routingHygiene).toBe("auto");

        const rCfgShowHuman = await invokeCli(["config", "show"], layer);
        expect(rCfgShowHuman.status).toBe(0);
        expect(rCfgShowHuman.stdout).toContain("Routing Hygiene:  auto");

        const rIgnBad = await invokeCli(
          ["config", "ignore", "--add", "bad/slash", "--json"],
          layer,
        );
        expect(rIgnBad.status).toBe(2);
        expect(JSON.parse(rIgnBad.stdout).ok).toBe(false);

        const rIgnAdd = await invokeCli(
          ["config", "ignore", "--add", "ext-*,ext-companion", "--json"],
          layer,
        );
        expect(rIgnAdd.status).toBe(0);
        expect(JSON.parse(rIgnAdd.stdout).patterns).toEqual(["ext-*", "ext-companion"]);

        const rIgnRm = await invokeCli(["config", "ignore", "--rm", "ext-*", "--no-sync"], layer);
        expect(rIgnRm.status).toBe(0);
        expect(rIgnRm.stdout).toContain("ext-companion");

        const rIgnTarget = await invokeCli(
          ["config", "ignore", "--target", exportDir, "--add", "local-skip", "--dry-run", "--json"],
          layer,
        );
        expect(rIgnTarget.status).toBe(0);
        expect(JSON.parse(rIgnTarget.stdout).scope).toBe("target");

        // 3. new --draft vs permanent native active + status output
        const mkSkillDir = async (slug: string, desc: string) => {
          const d = nodePath.join(tmp, "src-skills", slug);
          await fsp.mkdir(d, { recursive: true });
          await fsp.writeFile(
            nodePath.join(d, "SKILL.md"),
            `---\nname: "${slug}"\ndescription: "${desc}"\n---\n# ${slug}\nBody for ${slug}.\n`,
            "utf8",
          );
          return d;
        };

        const dLegacy = await mkSkillDir("legacy-deploy", "Legacy deploy helper");
        const dModern = await mkSkillDir("modern-deploy", "Modern unified deploy helper");
        const dCaller = await mkSkillDir("release-runner", "Release runner workflow");
        const dOrphan = await mkSkillDir("orphan-retired", "Soon retired without successor");

        expect(
          (await invokeCli(["new", dLegacy, "--discoverable", "--draft", "--json"], layer)).status,
        ).toBe(0);
        expect(
          (await invokeCli(["new", dModern, "--discoverable", "--scenes", "ops", "--json"], layer))
            .status,
        ).toBe(0);
        expect(
          (await invokeCli(["new", dCaller, "--always", "--scenes", "ops", "--json"], layer))
            .status,
        ).toBe(0);
        expect((await invokeCli(["new", dOrphan, "--manual", "--json"], layer)).status).toBe(0);

        const rStatus1 = await invokeCli(["status"], layer);
        expect(rStatus1.status).toBe(0);
        expect(rStatus1.stdout).toContain("native=4, upstream=0");
        expect(rStatus1.stdout).toContain("Drafts:       1 incubating/dirty skill(s)");
        expect(rStatus1.stdout).toContain("legacy-deploy");

        // Promote legacy-deploy to --active and wire release-runner --add-require legacy-deploy
        expect((await invokeCli(["set", "legacy-deploy", "--active"], layer)).status).toBe(0);
        const rStatus2 = await invokeCli(["status", "--json"], layer);
        expect(JSON.parse(rStatus2.stdout).drafts.total).toBe(0);

        expect(
          (
            await invokeCli(
              [
                "set",
                "release-runner",
                "--add-require",
                "legacy-deploy",
                "--set-profiles",
                "default",
                "--set-scenes",
                "ops,ci",
              ],
              layer,
            )
          ).status,
        ).toBe(0);

        // No-op pruning reports unchanged=1
        const rNoop = await invokeCli(
          ["set", "release-runner", "--set-profiles", "default", "--json"],
          layer,
        );
        expect(rNoop.status).toBe(0);
        expect(JSON.parse(rNoop.stdout)).toMatchObject({
          updatedSkills: [],
          unchanged: 1,
        });

        // Pre-flight gate blocks set --disable and rm without --into/--force (exit 2)
        const rDisableBlocked = await invokeCli(
          ["set", "legacy-deploy", "--disable", "--json"],
          layer,
        );
        expect(rDisableBlocked.status).toBe(2);
        expect(JSON.parse(rDisableBlocked.stdout).error.code).toBe("reverse_reference");

        const rRmBlocked = await invokeCli(["rm", "legacy-deploy", "--json"], layer);
        expect(rRmBlocked.status).toBe(2);
        expect(JSON.parse(rRmBlocked.stdout).error.code).toBe("reverse_reference");

        // Merge lineage via --superseded-by (alias of --into) + --rewire-requires
        const rMerge = await invokeCli(
          [
            "rm",
            "legacy-deploy",
            "--superseded-by",
            "modern-deploy",
            "--rewire-requires",
            "--json",
          ],
          layer,
        );
        expect(rMerge.status).toBe(0);
        const mergeJson = JSON.parse(rMerge.stdout);
        expect(mergeJson.supersededInto).toBe("modern-deploy");
        expect(mergeJson.rewiredDependents).toEqual(["release-runner"]);

        // Also add an extra CLI alias via --add-alias and remove a temporary one via --rm-alias
        expect(
          (await invokeCli(["set", "modern-deploy", "--add-alias", "deploy-v0,temp-alias"], layer))
            .status,
        ).toBe(0);
        expect(
          (await invokeCli(["set", "modern-deploy", "--rm-alias", "temp-alias"], layer)).status,
        ).toBe(0);

        // load --path-only stdout MUST be 100% pure path, with deprecation warning exclusively on stderr!
        const rLoadAlias = await invokeCli(["load", "legacy-deploy", "--path-only"], layer);
        expect(rLoadAlias.status).toBe(0);
        const purePath = rLoadAlias.stdout.trim();
        expect(purePath.includes("\n")).toBe(false);
        expect((await fsp.stat(nodePath.join(purePath, "SKILL.md"))).isFile()).toBe(true);
        expect(rLoadAlias.stderr).toContain(
          "[ntn-skills] Deprecated alias 'legacy-deploy' -> 'modern-deploy'; update callers to 'modern-deploy'.",
        );

        // info on alias resolves to modern-deploy and writes deprecation to stderr
        const rInfoAlias = await invokeCli(["info", "deploy-v0", "--json"], layer);
        expect(rInfoAlias.status).toBe(0);
        expect(JSON.parse(rInfoAlias.stdout)).toMatchObject({
          name: "modern-deploy",
          resolvedFromAlias: "deploy-v0",
        });
        expect(rInfoAlias.stderr).toContain("Deprecated alias 'deploy-v0' -> 'modern-deploy'");

        // Retire orphan-retired without successor -> info & load report retired explicitly (exit 2)
        expect((await invokeCli(["rm", "orphan-retired"], layer)).status).toBe(0);
        const rInfoRetired = await invokeCli(["info", "orphan-retired", "--json"], layer);
        expect(rInfoRetired.status).toBe(2);
        expect(JSON.parse(rInfoRetired.stdout).error.message).toContain("retired");

        // MCP skill_load via deprecated alias includes 1-line deprecation notice in <skill> block
        const mcpHandler = createMcpMessageHandler({
          version: "2.0.0-dev",
          runCore: (eff) => runCore(eff),
        });
        const mcpResp = await mcpHandler({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "skill_load", arguments: { name: "legacy-deploy" } },
        });
        const mcpText = (mcpResp as any)?.result?.content?.[0]?.text ?? "";
        expect(mcpText).toContain(
          "Deprecated alias 'legacy-deploy' -> 'modern-deploy'; update callers to 'modern-deploy'.",
        );

        // Pi-extension $legacy-deploy AND skill_load({ name: "legacy-deploy" }) resolve to modern-deploy with deprecation notice
        let beforeStartHandler: any = null;
        const registeredPiTools = new Map<string, any>();
        const mockPi: any = {
          on(ev: string, fn: any) {
            if (ev === "before_agent_start") beforeStartHandler = fn;
          },
          registerCommand() {},
          registerTool(toolDef: any) {
            registeredPiTools.set(toolDef.name, toolDef);
          },
          sendMessage() {},
          registerMessageRenderer() {},
          registerToolRenderer() {},
        };
        await runCore(syncCommand({ full: true, dedupeWindowMs: 0 }));
        await runCore(loadSkillCommand({ name: "modern-deploy" }));
        registerNtnSkillsExtension(mockPi, undefined, layer);
        const piInjected = await beforeStartHandler(
          { prompt: "Please deploy with $legacy-deploy now", systemPrompt: "" },
          {
            cwd: tmp,
            mode: "rpc",
            sessionManager: { getBranch: () => [] },
            ui: { notify() {}, setStatus() {}, onTerminalInput: () => () => {} },
          },
        );
        expect(piInjected?.message?.content).toContain(
          "Deprecated alias 'legacy-deploy' -> 'modern-deploy'; update callers to 'modern-deploy'.",
        );

        const piSkillLoadTool = registeredPiTools.get("skill_load");
        expect(piSkillLoadTool).toBeTruthy();
        const piToolAliasRes = await piSkillLoadTool.execute("call-alias-1", {
          name: "legacy-deploy",
        });
        expect(piToolAliasRes?.content?.[0]?.text ?? "").toContain(
          "Deprecated alias 'legacy-deploy' -> 'modern-deploy'; update callers to 'modern-deploy'.",
        );

        // Also verify offline snapshot fallback in Pi skill_load preserves resolvedFromAlias deprecation notice
        const offlinePiTools = new Map<string, any>();
        const offlineMockPi: any = {
          on() {},
          registerCommand() {},
          registerTool(toolDef: any) {
            offlinePiTools.set(toolDef.name, toolDef);
          },
          sendMessage() {},
          registerMessageRenderer() {},
          registerToolRenderer() {},
        };
        registerNtnSkillsExtension(
          offlineMockPi,
          {
            load: () => Promise.reject(new Error("simulated offline load failure")),
            syncIncremental: () => Promise.resolve(),
            readCatalogEntries: async () => ({
              updatedAt: new Date().toISOString(),
              catalogEntries: await runCore(findSkillsCommand({})),
              allProfileEntries: await runCore(findSkillsCommand({ allProfiles: true })),
              localSkillDirs: new Map(),
            }),
          },
          layer,
        );
        const offlineAliasRes = await offlinePiTools
          .get("skill_load")
          .execute("call-offline-alias", { name: "legacy-deploy" });
        expect(offlineAliasRes?.content?.[0]?.text ?? "").toContain(
          "Deprecated alias 'legacy-deploy' -> 'modern-deploy'; update callers to 'modern-deploy'.",
        );

        // [P1-2] Cross-profile canonical skill MUST outrank single OR duplicate host-profile aliases across info, MCP --scenes, Pi $skill, and Pi skill_load!
        const dAliasClaimA = await mkSkillDir("alias-claim-a", "Host alias claimant A");
        const dAliasClaimB = await mkSkillDir("alias-claim-b", "Host alias claimant B");
        const dCanonOps = await mkSkillDir("canonical-ops", "Canonical ops-profile skill");
        expect(
          (
            await invokeCli(
              ["new", dAliasClaimA, "--discoverable", "--scenes", "other", "--json"],
              layer,
            )
          ).status,
        ).toBe(0);
        expect(
          (
            await invokeCli(
              ["new", dAliasClaimB, "--discoverable", "--scenes", "other", "--json"],
              layer,
            )
          ).status,
        ).toBe(0);
        expect(
          (
            await invokeCli(
              [
                "new",
                dCanonOps,
                "--discoverable",
                "--profiles",
                "ops",
                "--scenes",
                "ops",
                "--json",
              ],
              layer,
            )
          ).status,
        ).toBe(0);
        expect(
          (
            await invokeCli(
              ["set", "alias-claim-a", "alias-claim-b", "--add-alias", "canonical-ops"],
              layer,
            )
          ).status,
        ).toBe(0);

        const rInfoCanon = await invokeCli(["info", "canonical-ops", "--json"], layer);
        expect(rInfoCanon.status).toBe(0);
        const infoCanonJson = JSON.parse(rInfoCanon.stdout);
        expect(infoCanonJson.name).toBe("canonical-ops");
        expect(infoCanonJson.profiles).toEqual(["ops"]);
        expect(infoCanonJson.resolvedFromAlias).toBeUndefined();

        // MCP with allowedScenes: ["ops"] resolves canonical-ops (scenes=["ops"]) rather than the two host aliases (scenes=["other"])!
        const mcpScopedHandler = createMcpMessageHandler({
          version: "2.0.0-dev",
          allowedScenes: ["ops"],
          runCore: (eff) => runCore(eff),
        });
        const mcpCanonResp = await mcpScopedHandler({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "skill_load", arguments: { name: "canonical-ops" } },
        });
        const mcpCanonText = (mcpCanonResp as any)?.result?.content?.[0]?.text ?? "";
        expect((mcpCanonResp as any)?.result?.isError).not.toBe(true);
        expect(mcpCanonText).toContain('name="canonical-ops"');
        expect(mcpCanonText).not.toContain("Deprecated alias");

        // MCP --scenes pre-check also resolves active-profile aliases (Pass 3) and rejects out-of-scene aliases before loading
        const mcpScopedAliasOk = await mcpScopedHandler({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "skill_load", arguments: { name: "legacy-deploy" } },
        });
        expect((mcpScopedAliasOk as any)?.result?.isError).not.toBe(true);
        expect((mcpScopedAliasOk as any)?.result?.content?.[0]?.text ?? "").toContain(
          "Deprecated alias 'legacy-deploy' -> 'modern-deploy'",
        );

        // Pi skill_load and $canonical-ops both resolve cleanly to canonical-ops without duplicate-alias error!
        const piCanonToolRes = await piSkillLoadTool.execute("call-canon-1", {
          name: "canonical-ops",
        });
        const piCanonToolText = piCanonToolRes?.content?.[0]?.text ?? "";
        expect(piCanonToolText).toContain('name="canonical-ops"');
        expect(piCanonToolText).not.toContain("Deprecated alias");

        const piCanonPromptRes = await beforeStartHandler(
          { prompt: "Execute $canonical-ops and $native/canonical-ops", systemPrompt: "" },
          {
            cwd: tmp,
            mode: "rpc",
            sessionManager: { getBranch: () => [] },
            ui: { notify() {}, setStatus() {}, onTerminalInput: () => () => {} },
          },
        );
        expect(piCanonPromptRes?.message?.content ?? "").toContain('name="canonical-ops"');
        expect(piCanonPromptRes?.message?.content ?? "").not.toContain("Deprecated alias");

        // Clean up duplicate aliases before strict doctor checks
        expect(
          (
            await invokeCli(
              ["set", "alias-claim-a", "alias-claim-b", "--rm-alias", "canonical-ops"],
              layer,
            )
          ).status,
        ).toBe(0);

        // doctor --strict fails (exit 1) when an enabled discoverable skill has empty scenes, and passes (exit 0) once fixed!
        expect((await invokeCli(["set", "modern-deploy", "--clear-scenes"], layer)).status).toBe(0);
        const rDocStrictFail = await invokeCli(["doctor", "--strict", "--json"], layer);
        expect(rDocStrictFail.status).toBe(1);
        expect(JSON.parse(rDocStrictFail.stdout).ok).toBe(false);

        // [P1-4] config.json "routing_hygiene": "strict" ALSO fails bare 'ntn-skills doctor' (exit 1) without --strict!
        const rawCfgStrict = JSON.parse(await fsp.readFile(configPath, "utf8"));
        rawCfgStrict.routing_hygiene = "strict";
        await fsp.writeFile(configPath, JSON.stringify(rawCfgStrict, null, 2), "utf8");
        const rDocCfgStrictFail = await invokeCli(["doctor", "--json"], layer);
        expect(rDocCfgStrictFail.status).toBe(1);
        const docCfgStrictJson = JSON.parse(rDocCfgStrictFail.stdout);
        expect(docCfgStrictJson.ok).toBe(false);
        expect(docCfgStrictJson.checks.find((c: any) => c.name === "routing_hygiene")?.status).toBe(
          "fail",
        );

        expect(
          (await invokeCli(["set", "modern-deploy", "--set-scenes", "ops"], layer)).status,
        ).toBe(0);
        const rDocCfgStrictPass = await invokeCli(["doctor", "--json"], layer);
        expect(rDocCfgStrictPass.status).toBe(0);
        expect(JSON.parse(rDocCfgStrictPass.stdout).ok).toBe(true);
        const rDocStrictPass = await invokeCli(["doctor", "--strict", "--json"], layer);
        expect(rDocStrictPass.status).toBe(0);
        expect(JSON.parse(rDocStrictPass.stdout).ok).toBe(true);
      } finally {
        if (prevHome === undefined) Reflect.deleteProperty(process.env, "HOME");
        else process.env.HOME = prevHome;
        if (prevNtnHome === undefined) Reflect.deleteProperty(process.env, "NTN_SKILLS_HOME");
        else process.env.NTN_SKILLS_HOME = prevNtnHome;
        if (prevNtnCfg === undefined) Reflect.deleteProperty(process.env, "NTN_SKILLS_CONFIG");
        else process.env.NTN_SKILLS_CONFIG = prevNtnCfg;
        await removeInternalCachePath(tmp).catch(() => undefined);
        await cleanupSandboxTrashBucket(tmp).catch(() => undefined);
      }
    });
  });
});
