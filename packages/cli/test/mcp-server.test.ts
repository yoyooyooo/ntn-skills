import { describe, expect, test } from "bun:test";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as nodePath from "node:path";
import { PassThrough } from "node:stream";
import {
  TEST_LIBRARY_ID,
  createNewSkillCommand,
  makeStoreService,
  removeInternalCachePath,
  setSkillMetaCommand,
  syncCommand,
} from "@ntn-skills/core";
import { Effect } from "effect";
import {
  FakeNotionBackend,
  FakeUpstreamBackend,
  makeCoreFakeLayer,
} from "../../core/test/fakes.js";
import { cleanupSandboxTrashBucket } from "../../core/test/preload.ts";
import {
  DEFAULT_MCP_INSTRUCTIONS,
  type JsonRpcResponse,
  runStdioMcpServer,
} from "../src/mcp-server.js";

async function exchangeStdio(args: {
  readonly lines: ReadonlyArray<string>;
  readonly options: Parameters<typeof runStdioMcpServer>[0];
  readonly useCrLf?: boolean;
  readonly splitChunks?: boolean;
}): Promise<JsonRpcResponse[]> {
  const input = new PassThrough();
  const output = new PassThrough();
  let rawOut = "";
  output.setEncoding("utf8");
  output.on("data", (chunk: string) => {
    rawOut += chunk;
  });

  const serverPromise = runStdioMcpServer({
    ...args.options,
    input,
    output,
  });

  const sep = args.useCrLf ? "\r\n" : "\n";
  const payload = `${args.lines.join(sep)}${sep}`;
  if (args.splitChunks) {
    for (let i = 0; i < payload.length; i += 17) {
      input.write(payload.slice(i, i + 17));
    }
  } else {
    input.write(payload);
  }
  input.end();

  await serverPromise;
  output.end();

  const outLines = rawOut
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  return outLines.map((l) => JSON.parse(l) as JsonRpcResponse);
}

describe("ntn-skills stdio MCP server contracts", () => {
  async function withMcpSandbox<T>(
    fn: (ctx: {
      readonly tmpRoot: string;
      readonly homeDir: string;
      readonly configPath: string;
      readonly runCore: <A, E>(eff: Effect.Effect<A, E, any>) => Promise<A>;
    }) => Promise<T>,
  ): Promise<T> {
    const tmpRoot = await fsp.mkdtemp(nodePath.join(os.tmpdir(), "ntn-mcp-test-"));
    const homeDir = nodePath.join(tmpRoot, "home");
    const configPath = nodePath.join(tmpRoot, "config", "config.json");
    const fakeNotion = new FakeNotionBackend();
    const fakeUpstream = new FakeUpstreamBackend();
    fakeNotion.seedLibrary(TEST_LIBRARY_ID);

    const store = makeStoreService({ homeDir, configPath });
    await Effect.runPromise(
      store.writeConfig({
        version: 2,
        default_library: TEST_LIBRARY_ID,
        libraries: { [TEST_LIBRARY_ID]: fakeNotion.bindings.get(TEST_LIBRARY_ID)! },
        prefetch: "exports-only",
        exports: [],
      }),
    );

    const layer = makeCoreFakeLayer({
      homeDir,
      configPath,
      fakeNotion,
      fakeUpstream,
    });
    const runCore = <A, E>(eff: Effect.Effect<A, E, any>): Promise<A> =>
      Effect.runPromise(eff.pipe(Effect.provide(layer)));
    const seedSkill = async (opts: {
      name: string;
      description: string;
      body: string;
      visibility: "always" | "discoverable" | "manual";
      scenes: string[];
    }) => {
      const dir = nodePath.join(tmpRoot, "seeds", opts.name.replace(/\s+/g, "_"));
      await fsp.mkdir(dir, { recursive: true });
      await fsp.writeFile(
        nodePath.join(dir, "SKILL.md"),
        `---\nname: ${JSON.stringify(opts.name)}\ndescription: ${JSON.stringify(opts.description)}\n---\n\n${opts.body}\n`,
      );
      await runCore(
        createNewSkillCommand({
          dir,
          visibility: opts.visibility,
          scenes: opts.scenes,
          adopt: false,
        }),
      );
    };

    const longDesc = `Automated npm OIDC trusted publishing workflow ${"detail ".repeat(40)}tail-marker`;
    await seedSkill({
      name: "Npm Publish",
      description: longDesc,
      body: "# Npm Publish Guide\nUse OIDC trusted publishing.",
      visibility: "discoverable",
      scenes: ["ops", "release"],
    });
    await seedSkill({
      name: "Docker Build",
      description: "Build reproducible container images in CI",
      body: "# Docker Build Guide",
      visibility: "discoverable",
      scenes: ["ops"],
    });
    await seedSkill({
      name: "Secret Manual Ops",
      description: "Manual incident runbook for emergency recovery",
      body: "# Secret Manual Ops Body\nFollow checklist carefully.",
      visibility: "manual",
      scenes: ["ops"],
    });
    await seedSkill({
      name: "Base Helper",
      description: "Shared prerequisite helper skill",
      body: "# Base Helper Body",
      visibility: "manual",
      scenes: ["ops"],
    });
    await seedSkill({
      name: "Design System",
      description: "UI tokens and typography guidelines",
      body: "# Design System Body",
      visibility: "discoverable",
      scenes: ["design"],
    });

    await runCore(
      setSkillMetaCommand({
        names: ["Secret Manual Ops"],
        requireNames: ["Base Helper"],
      }),
    );
    await runCore(syncCommand({ full: true, dedupeWindowMs: 0 }));

    try {
      return await fn({ tmpRoot, homeDir, configPath, runCore });
    } finally {
      await removeInternalCachePath(tmpRoot).catch(() => undefined);
      await cleanupSandboxTrashBucket(tmpRoot);
    }
  }

  test("1. initialize (default & custom instructions + protocol negotiation), silent notifications, ping, tools/list, and JSON-RPC error codes", async () => {
    await withMcpSandbox(async ({ runCore }) => {
      const responses = await exchangeStdio({
        useCrLf: true,
        splitChunks: true,
        options: {
          version: "0.3.0-test",
          runCore,
        },
        lines: [
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: { protocolVersion: "2024-11-05" },
          }),
          JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
          JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: {} }),
          JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }),
          JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }),
          JSON.stringify({ jsonrpc: "2.0", id: 4, method: "resources/list" }),
          "{not-valid-json",
        ],
      });

      // Notifications produce no response: 1(init), 2(ping), 3(tools/list), 4(unknown), parse error
      expect(responses.length).toBe(5);

      expect(responses[0]!.id).toBe(1);
      const initRes = responses[0]!.result as {
        protocolVersion: string;
        capabilities: { tools: { listChanged: boolean } };
        serverInfo: { name: string; version: string };
        instructions: string;
      };
      expect(initRes.protocolVersion).toBe("2024-11-05");
      expect(initRes.capabilities).toEqual({ tools: { listChanged: false } });
      expect(initRes.serverInfo).toEqual({ name: "ntn-skills", version: "0.3.0-test" });
      expect(initRes.instructions).toBe(DEFAULT_MCP_INSTRUCTIONS);

      expect(responses[1]!).toEqual({ jsonrpc: "2.0", id: 2, result: {} });

      const listRes = responses[2]!.result as {
        tools: Array<{ name: string; annotations: Record<string, boolean> }>;
      };
      expect(listRes.tools.map((t) => t.name)).toEqual(["skill_find", "skill_load"]);
      for (const tool of listRes.tools) {
        expect(tool.annotations).toEqual({
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        });
      }

      expect(responses[3]!.error?.code).toBe(-32601);
      expect(responses[4]!.id).toBeNull();
      expect(responses[4]!.error?.code).toBe(-32700);

      // Custom --instructions + --scenes scope note + unsupported protocolVersion falls back to 2025-03-26
      const customResponses = await exchangeStdio({
        options: {
          version: "0.3.0-test",
          instructions: "Custom host instructions.",
          allowedScenes: ["ops"],
          runCore,
        },
        lines: [
          JSON.stringify({
            jsonrpc: "2.0",
            id: "init-custom",
            method: "initialize",
            params: { protocolVersion: "2099-01-01" },
          }),
        ],
      });
      const customInit = customResponses[0]!.result as {
        protocolVersion: string;
        instructions: string;
      };
      expect(customInit.protocolVersion).toBe("2025-03-26");
      expect(customInit.instructions).toBe("Custom host instructions. Scoped to scenes: ops.");
    });
  });

  test("2. skill_find supports empty overview, scene-focused manual hint, multi-word ranking, truncation, limit, and --scenes scoping", async () => {
    await withMcpSandbox(async ({ runCore }) => {
      const res = await exchangeStdio({
        options: { version: "0.3.0", runCore },
        lines: [
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "skill_find", arguments: {} },
          }),
          JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: "skill_find", arguments: { scene: "ops" } },
          }),
          JSON.stringify({
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: { name: "skill_find", arguments: { query: "npm OIDC publishing" } },
          }),
          JSON.stringify({
            jsonrpc: "2.0",
            id: 4,
            method: "tools/call",
            params: { name: "skill_find", arguments: { scene: "ops", limit: 1 } },
          }),
          JSON.stringify({
            jsonrpc: "2.0",
            id: 5,
            method: "tools/call",
            params: { name: "skill_find", arguments: { source: "native" } },
          }),
        ],
      });

      const textOf = (r: JsonRpcResponse) =>
        (r.result as { content: Array<{ text: string }> }).content[0]?.text ?? "";

      // Empty call -> overview with scene counts (never dumps all skills)
      const overviewText = textOf(res[0]!);
      expect(overviewText).toContain("Catalog overview: 3 discoverable skills (5 total)");
      expect(overviewText).toContain("ops (2)");
      expect(overviewText).toContain("design (1)");

      // Scene-only call focuses on discoverable and hints omitted manual count
      const sceneText = textOf(res[1]!);
      expect(sceneText).toContain("- npm-publish:");
      expect(sceneText).toContain("- docker-build:");
      expect(sceneText).not.toContain("Secret Manual Ops");
      expect(sceneText).toContain("2 manual skill(s) in scene 'ops' omitted");

      // Multi-word query matches Npm Publish, truncates description to <= 200 chars, no hash noise
      const queryText = textOf(res[2]!);
      expect(queryText).toContain("- npm-publish (ops,release):");
      expect(queryText).toContain("...");
      expect(queryText).not.toContain("tail-marker");

      // Limit=1 caps shown entries and appends summary line
      const limitText = textOf(res[3]!);
      expect(limitText).toContain("showing top 1 of 2 matches");
      expect(textOf(res[4]!)).toContain("npm-publish");

      // Scoped --scenes design restricts both empty overview and cross-scene queries
      const scopedRes = await exchangeStdio({
        options: { version: "0.3.0", allowedScenes: ["design"], runCore },
        lines: [
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "skill_find", arguments: {} },
          }),
          JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: "skill_find", arguments: { query: "npm OIDC" } },
          }),
          JSON.stringify({
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: { name: "skill_find", arguments: { scene: "ops" } },
          }),
        ],
      });

      expect(textOf(scopedRes[0]!)).toContain("1 discoverable skills (1 total)");
      expect(textOf(scopedRes[0]!)).not.toContain("ops (");
      expect(textOf(scopedRes[1]!)).toContain("No matching skills found");
      expect(textOf(scopedRes[2]!)).toContain("allowed scenes (design)");
    });
  });

  test("3. skill_load supports slug matching, on-demand manual materialization with Requires, missing skill isError, and --scenes enforcement", async () => {
    await withMcpSandbox(async ({ runCore }) => {
      const res = await exchangeStdio({
        options: { version: "0.3.0", runCore },
        lines: [
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "skill_load", arguments: { name: "secret-manual-ops" } },
          }),
          JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: "skill_load", arguments: { name: "does-not-exist-skill" } },
          }),
        ],
      });

      const loadOk = res[0]!.result as { content: Array<{ text: string }>; isError?: boolean };
      expect(loadOk.isError).toBeUndefined();
      const loadedText = loadOk.content[0]!.text;
      expect(loadedText).toContain('<skill name="secret-manual-ops"');
      expect(loadedText).not.toContain("location=");
      expect(loadedText).not.toContain("description:");
      expect(loadedText).toContain("Requires: base-helper=");
      expect(loadedText).toContain("# Secret Manual Ops Body");

      const loadMissing = res[1]!.result as { content: Array<{ text: string }>; isError?: boolean };
      expect(loadMissing.isError).toBe(true);
      expect(loadMissing.content[0]!.text).toContain("not found");

      // Enforcing --scenes design blocks loading an ops-only skill with isError: true
      const scopedRes = await exchangeStdio({
        options: { version: "0.3.0", allowedScenes: ["design"], runCore },
        lines: [
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "skill_load", arguments: { name: "npm-publish" } },
          }),
          JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: "skill_load", arguments: { name: "design-system" } },
          }),
        ],
      });

      const blocked = scopedRes[0]!.result as {
        content: Array<{ text: string }>;
        isError?: boolean;
      };
      expect(blocked.isError).toBe(true);
      expect(blocked.content[0]!.text).toContain("outside allowed scenes");

      const allowed = scopedRes[1]!.result as {
        content: Array<{ text: string }>;
        isError?: boolean;
      };
      expect(allowed.isError).toBeUndefined();
      expect(allowed.content[0]!.text).toContain('<skill name="design-system"');
    });
  });

  test("4. stdio framing handles chunked CRLF streams, malformed JSON parse errors (-32700), and clean EOF shutdown", async () => {
    await withMcpSandbox(async ({ homeDir, configPath }) => {
      const responses = await exchangeStdio({
        useCrLf: true,
        splitChunks: true,
        options: { homeDir, configPath },
        lines: [
          "{broken-json",
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: { protocolVersion: "2025-03-26" },
          }),
          JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
          JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
        ],
      });
      expect(responses.length).toBe(3);
      expect(responses[0]!.error?.code).toBe(-32700);
      expect(responses[1]!.id).toBe(1);
      expect((responses[1]!.result as { serverInfo: { name: string } }).serverInfo.name).toBe(
        "ntn-skills",
      );
      expect(responses[2]!.id).toBe(2);
      expect(
        (responses[2]!.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name),
      ).toEqual(["skill_find", "skill_load"]);
    });
  });

  test("5. Batch 3 MCP contracts: read-only edit boundary, multi-source duplicate skill_load disambiguation, and cross-profile skill_find hints", async () => {
    const tmpRoot = await fsp.mkdtemp(nodePath.join(os.tmpdir(), "ntn-mcp-batch3-"));
    const homeDir = nodePath.join(tmpRoot, "home");
    const configPath = nodePath.join(tmpRoot, "config", "config.json");
    const fakeNotion = new FakeNotionBackend();
    const fakeUpstream = new FakeUpstreamBackend();
    fakeNotion.seedLibrary(TEST_LIBRARY_ID);
    const enc = (s: string) => new TextEncoder().encode(s);

    fakeUpstream.setRepo(
      "https://github.com/acme/source-alpha",
      "main",
      "1111111111111111111111111111111111111111",
      [
        {
          path: "skills/shared-linter/SKILL.md",
          bytes: enc(
            '---\nname: "shared-linter"\ndescription: "Alpha linter"\n---\n# Alpha Linter\n',
          ),
          executable: false,
        },
      ],
    );
    fakeUpstream.setRepo(
      "https://github.com/acme/source-beta",
      "main",
      "2222222222222222222222222222222222222222",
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

    const store = makeStoreService({ homeDir, configPath });
    await Effect.runPromise(
      store.writeConfig({
        version: 2,
        default_library: TEST_LIBRARY_ID,
        libraries: { [TEST_LIBRARY_ID]: fakeNotion.bindings.get(TEST_LIBRARY_ID)! },
        profiles: ["default"],
        prefetch: "discoverable",
        exports: [],
      }),
    );
    const layer = makeCoreFakeLayer({ homeDir, configPath, fakeNotion, fakeUpstream });
    const runCore = <A, E>(eff: Effect.Effect<A, E, any>): Promise<A> =>
      Effect.runPromise(eff.pipe(Effect.provide(layer)));

    try {
      const { addSourceCommand } = await import("@ntn-skills/core");
      await runCore(
        addSourceCommand({
          repoUrl: "https://github.com/acme/source-alpha",
          name: "source-alpha",
          visibility: "discoverable",
          scenes: ["ops"],
        }),
      );
      const betaAdded = await runCore(
        addSourceCommand({
          repoUrl: "https://github.com/acme/source-beta",
          name: "source-beta",
          visibility: "discoverable",
          scenes: ["ops"],
        }),
      );
      // Seed second active colliding skill row under source-beta + company-only skill
      const dupId = "00000000-0000-4000-8000-000000009991";
      const nowIso = new Date().toISOString();
      fakeNotion.skills.set(dupId, {
        id: dupId,
        name: "shared-linter",
        description: "Beta linter",
        enabled: true,
        status: "active",
        visibility: "discoverable",
        profiles: ["default"],
        scenes: ["ops"],
        requiresIds: [],
        originSourceId: betaAdded.source.id,
        sourcePath: "skills/shared-linter",
        customMain: false,
        customDescription: false,
        localPatch: "",
        revision: "rev-beta-1",
        previewHash: "hash-beta-1",
        lastEditedTime: nowIso,
      });
      fakeNotion.skillBodies.set(dupId, {
        rawMarkdown: "# Beta Linter\n",
        upstreamFilesMarkdown: null,
        upstreamPageId: null,
        lastEditedTime: nowIso,
      });

      const compDir = nodePath.join(tmpRoot, "company-runbook");
      await fsp.mkdir(compDir, { recursive: true });
      await fsp.writeFile(
        nodePath.join(compDir, "SKILL.md"),
        '---\nname: "company-runbook"\ndescription: "Enterprise deploy playbook"\n---\n# Company Runbook\n',
        "utf8",
      );
      await runCore(
        createNewSkillCommand({
          dir: compDir,
          visibility: "discoverable",
          profiles: ["company"],
          scenes: ["ops"],
          adopt: false,
        }),
      );
      await runCore(syncCommand({ full: true, dedupeWindowMs: 0 }));

      expect(DEFAULT_MCP_INSTRUCTIONS).toContain('ntn-skills edit "<qualifiedName>"');
      expect(DEFAULT_MCP_INSTRUCTIONS).toContain("read-only snapshots");

      const responses = await exchangeStdio({
        options: { version: "0.3.0", allowedScenes: ["ops"], runCore },
        lines: [
          // 1) Bare colliding skill_load -> isError with explicit <source>/<skill> candidates
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "skill_load", arguments: { name: "shared-linter" } },
          }),
          // 2) Scoped skill_load -> succeeds and injects read-only boundary with source-beta/shared-linter
          JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: "skill_load", arguments: { name: "source-beta/shared-linter" } },
          }),
          // 3) Active-profile skill_find for company skill -> 0 matches + cross-profile hint
          JSON.stringify({
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: { name: "skill_find", arguments: { query: "company-runbook" } },
          }),
          // 4) skill_find with profile: "company" -> matches offline
          JSON.stringify({
            jsonrpc: "2.0",
            id: 4,
            method: "tools/call",
            params: {
              name: "skill_find",
              arguments: { query: "company-runbook", profile: "company" },
            },
          }),
          // 5) skill_find with all_profiles: true -> matches across default + company
          JSON.stringify({
            jsonrpc: "2.0",
            id: 5,
            method: "tools/call",
            params: {
              name: "skill_find",
              arguments: { query: "company-runbook", all_profiles: true },
            },
          }),
          // 6) Combining profile + all_profiles -> validation error
          JSON.stringify({
            jsonrpc: "2.0",
            id: 6,
            method: "tools/call",
            params: {
              name: "skill_find",
              arguments: { query: "company", profile: "company", all_profiles: true },
            },
          }),
        ],
      });

      const r1 = responses[0]!.result as { content: Array<{ text: string }>; isError?: boolean };
      expect(r1.isError).toBe(true);
      expect(r1.content[0]!.text).toContain("source-alpha/shared-linter");
      expect(r1.content[0]!.text).toContain("source-beta/shared-linter");

      const r2 = responses[1]!.result as { content: Array<{ text: string }>; isError?: boolean };
      expect(r2.isError).toBeUndefined();
      expect(r2.content[0]!.text).toContain("# Beta Linter");
      expect(r2.content[0]!.text).toContain("/by-source/source-beta/shared-linter");
      expect(r2.content[0]!.text).not.toContain("/store/");
      expect(r2.content[0]!.text).not.toContain("Read-only snapshot");

      const r3 = responses[2]!.result as { content: Array<{ text: string }>; isError?: boolean };
      expect(r3.content[0]!.text).toContain("No matching skills found");
      expect(r3.content[0]!.text).toContain('profile: "company"');
      expect(r3.content[0]!.text).toContain("all_profiles: true");

      const r4 = responses[3]!.result as { content: Array<{ text: string }> };
      expect(r4.content[0]!.text).toContain("- company-runbook (ops):");

      const r5 = responses[4]!.result as { content: Array<{ text: string }> };
      expect(r5.content[0]!.text).toContain("- company-runbook (ops):");

      const r6 = responses[5]!.result as { content: Array<{ text: string }>; isError?: boolean };
      expect(r6.isError).toBe(true);
      expect(r6.content[0]!.text).toContain("Cannot combine 'profile' with 'all_profiles'");
    } finally {
      await removeInternalCachePath(tmpRoot).catch(() => undefined);
      await cleanupSandboxTrashBucket(tmpRoot);
    }
  });
});
