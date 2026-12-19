import { describe, expect, test } from "bun:test";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as nodePath from "node:path";
import {
  type CatalogEntry,
  type LoadedSkillResult,
  TEST_LIBRARY_ID,
  createNewSkillCommand,
  initLibraryCommand,
  loadSkillCommand,
  matchesSourceFilter,
  removeInternalCachePath,
  setSkillMetaCommand,
  syncCommand,
} from "@ntn-skills/core";
import { Clock, Effect, Layer } from "effect";
import { TestClock } from "effect/testing";
import { FakeUpstreamBackend } from "../../core/test/fakes.ts";
import { cleanupSandboxTrashBucket, withProcessEnvLock } from "../../core/test/preload.ts";
import { WireNotionTransportTwin } from "../../core/test/wire-notion-twin.ts";
import {
  type PrefetchRunner,
  SKILL_CONTEXT_CUSTOM_TYPE,
  createPrefetchCoordinator,
  extractDollarSkillTokens,
  makeInFlightKey,
  registerNtnSkillsExtension,
  stripCatalogSkillFromSystemPrompt,
} from "../src/index.ts";
import {
  middleEllipsisPath,
  renderLoadedSkillBox,
  renderPendingSkillBox,
  skillLoadToolRenderers,
  visibleCellWidth,
} from "../src/tui-view.ts";

function makeSampleEntry(overrides: Partial<CatalogEntry> = {}): CatalogEntry {
  return {
    libraryId: "00000000-0000-4000-8000-000000000002",
    skillId: "11111111-2222-3333-4444-555555555555",
    name: "dagu-cli",
    description: "Operate Dagu workflows",
    enabled: true,
    visibility: "manual",
    profiles: ["default"],
    scenes: ["ops"],
    requiresIds: [],
    originSourceId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
    originRepoUrl: "https://github.com/yoyooyooo/dagu-cli",
    originRef: "main",
    originPinnedCommit: "955f91041615",
    sourcePath: ".",
    customMain: false,
    revision: "rev-1",
    previewHash: "hash-1",
    effectiveRev: "effrev-v1-00000000",
    materializedPath: null,
    warnings: [],
    overlays: [],
    lastEditedTime: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

function makeFakeTheme() {
  return {
    fg: (_tok: string, s: string) => `\x1b[36m${s}\x1b[39m`,
    bg: (tok: string, s: string) => `[BG:${tok}]\x1b[48;5;22m${s}\x1b[49m`,
    bold: (s: string) => `\x1b[1m${s}\x1b[22m`,
  };
}

function makePureAnsiTheme() {
  return {
    fg: (_tok: string, s: string) => `\x1b[36m${s}\x1b[39m`,
    bg: (tok: string, s: string) =>
      tok === "toolPendingBg" ? `\x1b[48;5;238m${s}\x1b[49m` : `\x1b[48;5;22m${s}\x1b[49m`,
    bold: (s: string) => `\x1b[1m${s}\x1b[22m`,
  };
}

function makeMockPiHarness() {
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const messageRenderers = new Map<string, (msg: any, opts: any, theme: any) => any>();
  const toolRenderers: Array<(toolName: string, next: () => any) => any> = [];
  const sentMessages: Array<{ msg: any; opts: any }> = [];

  const pi: any = {
    on(event: string, fn: (e: any, c: any) => any) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
      return () => undefined;
    },
    registerTool(def: any) {
      tools.set(def.name, def);
    },
    registerCommand(name: string, opts: any) {
      commands.set(name, opts);
    },
    registerMessageRenderer(customType: string, renderer: any) {
      messageRenderers.set(customType, renderer);
    },
    registerToolRenderer(resolver: (toolName: string, next: () => any) => any) {
      toolRenderers.push(resolver);
    },
    sendMessage(msg: any, opts?: any) {
      sentMessages.push({ msg, opts });
    },
  };

  return { pi, handlers, tools, commands, messageRenderers, toolRenderers, sentMessages };
}

describe("pi-extension v2 invariants, multi-host branching, and gray-to-green TUI rendering", () => {
  test("1. Bun standalone `/$bunfs/root/pi` argv[1] safety & token extraction", () => {
    const origArgv1 = process.argv[1];
    try {
      process.argv[1] = "/$bunfs/root/pi";
      const harness = makeMockPiHarness();
      registerNtnSkillsExtension(harness.pi);
      expect(harness.tools.has("skill_find")).toBe(true);
      expect(harness.tools.has("skill_load")).toBe(true);
      expect(harness.commands.has("skills")).toBe(true);
      expect(harness.messageRenderers.has(SKILL_CONTEXT_CUSTOM_TYPE)).toBe(true);
    } finally {
      if (origArgv1 !== undefined) process.argv[1] = origArgv1;
    }

    const tokens = extractDollarSkillTokens(
      "Use $dagu-cli and $linear-cli please, ignore `$ignored-code`, \\$escaped, $HOME, $100, $snake_var, and ```\n$block-skill\n```.",
    );
    expect(tokens).toEqual(["dagu-cli", "linear-cli"]);
  });

  test("2. Headless RPC mode (`ctx.mode === 'rpc'` with `ctx.hasUI === true`) disables all TUI widgets/display while injecting `$foo` cleanly", async () => {
    const entry = makeSampleEntry();
    let autocompleteCalls = 0;
    let terminalListenerCalls = 0;
    let widgetCalls = 0;
    let notifyCalls = 0;

    const runner: PrefetchRunner = {
      load: async (name) => ({
        entry: { ...entry, name },
        storeDir: "/immutable/store/dagu-cli/effrev-v1",
        skillMarkdownPath: "/immutable/store/dagu-cli/effrev-v1/SKILL.md",
        skillMarkdown: "# Dagu CLI Guide\nRun dagu status.",
        requiresPaths: {},
      }),
      syncIncremental: async () => undefined,
      readCatalogEntries: async () => ({
        updatedAt: new Date().toISOString(),
        catalogEntries: [entry],
        localSkillDirs: new Map(),
      }),
    };

    const harness = makeMockPiHarness();
    registerNtnSkillsExtension(harness.pi, runner);

    const rpcCtx: any = {
      mode: "rpc",
      hasUI: true,
      cwd: "/tmp/nonexistent-project",
      ui: {
        addAutocompleteProvider: () => {
          autocompleteCalls++;
        },
        onTerminalInput: () => {
          terminalListenerCalls++;
          return () => undefined;
        },
        setWidget: () => {
          widgetCalls++;
        },
        setStatus: () => undefined,
        notify: () => {
          notifyCalls++;
        },
      },
    };

    for (const fn of harness.handlers.get("session_start") ?? []) {
      await fn({ type: "session_start", reason: "startup" }, rpcCtx);
    }
    expect(autocompleteCalls).toBe(0);

    const inputFn = harness.handlers.get("input")![0]!;
    const beforeStartFn = harness.handlers.get("before_agent_start")![0]!;
    const res = await inputFn(
      { type: "input", text: "Check $dagu-cli status", source: "rpc" },
      rpcCtx,
    );
    expect(res).toEqual({ action: "continue" });

    const injected = await beforeStartFn({ prompt: "Check $dagu-cli status" }, rpcCtx);
    expect(terminalListenerCalls).toBe(0);
    expect(widgetCalls).toBe(0);
    expect(notifyCalls).toBe(0);
    expect(injected?.message?.display).toBe(false);
    expect(injected?.message?.customType).toBe(SKILL_CONTEXT_CUSTOM_TYPE);
    expect(injected?.message?.content).toContain("# Dagu CLI Guide");
  });

  test("3. TUI gray pending widget -> green collapsible `[skill]` box transition, narrow-width middle-ellipsis, CJK alignment, and context deduplication", async () => {
    let loadCalls = 0;
    let entryCurrent = makeSampleEntry({
      effectiveRev: "effrev-v1-8899aabbccddeeff00112233445566",
    });
    const notifications: string[] = [];
    const activeMessages: any[] = [];
    const widgetSnapshots: Array<string[] | null> = [];
    let notifyPrefetchStarted!: () => void;
    const prefetchStarted = new Promise<void>((r) => {
      notifyPrefetchStarted = r;
    });
    let releaseFirstLoad!: () => void;
    const firstLoadGate = new Promise<void>((r) => {
      releaseFirstLoad = r;
    });
    let holdFirstLoad = true;

    const runner: PrefetchRunner = {
      load: async () => {
        loadCalls++;
        if (holdFirstLoad) {
          holdFirstLoad = false;
          notifyPrefetchStarted();
          await firstLoadGate;
        }
        const dir = `/tmp/ntn-skills-test/store/00000000/11111111-2222-3333-4444-555555555555/${entryCurrent.effectiveRev}`;
        return {
          entry: entryCurrent,
          storeDir: dir,
          skillMarkdownPath: `${dir}/SKILL.md`,
          skillMarkdown: `Body for ${entryCurrent.effectiveRev}\n中文双宽字符对齐测试行`,
          requiresPaths: {},
        };
      },
      syncIncremental: async () => undefined,
      readCatalogEntries: async () => ({
        updatedAt: new Date().toISOString(),
        catalogEntries: [entryCurrent],
        localSkillDirs: new Map(),
      }),
    };

    const harness = makeMockPiHarness();
    registerNtnSkillsExtension(harness.pi, runner);

    let installedProvider: any = null;
    const tuiCtx: any = {
      mode: "tui",
      hasUI: true,
      cwd: "/tmp/nonexistent-project",
      sessionManager: {
        buildSessionContext: () => ({ messages: activeMessages }),
      },
      ui: {
        addAutocompleteProvider: (factory: any) => {
          installedProvider = factory({
            triggerCharacters: ["/"],
            getSuggestions: async () => null,
            applyCompletion: (lines: string[], cursorLine: number, cursorCol: number) => ({
              lines,
              cursorLine,
              cursorCol,
            }),
          });
        },
        setWidget: (_key: string, content: any) => {
          if (typeof content === "function") {
            const comp = content({}, makeFakeTheme());
            widgetSnapshots.push(comp.render(80));
            releaseFirstLoad();
          } else {
            widgetSnapshots.push(null);
          }
        },
        onTerminalInput: () => () => undefined,
        setStatus: () => undefined,
        notify: (msg: string) => {
          notifications.push(msg);
        },
      },
    };

    await harness.handlers.get("session_start")![0]!(
      { type: "session_start", reason: "startup" },
      tuiCtx,
    );
    const suggestions = await installedProvider.getSuggestions(["run $dag"], 0, 8, {
      signal: new AbortController().signal,
    });
    const applied = installedProvider.applyCompletion(
      ["run $dag"],
      0,
      8,
      suggestions.items[0],
      "$dag",
    );
    expect(applied.lines[0]).toBe("run $dagu-cli ");
    await prefetchStarted;

    const inputFn = harness.handlers.get("input")![0]!;
    const beforeStartFn = harness.handlers.get("before_agent_start")![0]!;

    // Turn 1: while fetching in-flight, gray `toolPendingBg` widget appears, then clears (`null`) on completion!
    const in1 = await inputFn(
      { type: "input", text: "run $dagu-cli", source: "interactive" },
      tuiCtx,
    );
    expect(in1).toEqual({ action: "continue" });
    expect(widgetSnapshots.length).toBe(2);
    expect(widgetSnapshots[0]!.join("\n")).toContain("[BG:toolPendingBg]");
    expect(widgetSnapshots[0]!.join("\n")).toContain("fetching… (Esc to cancel)");
    expect(widgetSnapshots[1]).toBeNull();

    // Then `before_agent_start` emits `display: true` message rendered as green `toolSuccessBg` collapsible `[skill]` box!
    const inj1 = await beforeStartFn({ prompt: "run $dagu-cli" }, tuiCtx);
    expect(loadCalls).toBe(1);
    expect(inj1?.message?.display).toBe(true);

    const renderer = harness.messageRenderers.get(SKILL_CONTEXT_CUSTOM_TYPE)!;
    // Even on an 80-col narrow terminal with a 130-char store path, middle-ellipsis preserves `[skill]`, `SKILL.md`, AND `(ctrl+o to expand)`!
    const collapsedComp = renderer(
      inj1!.message,
      { expanded: false, outputPad: 1 },
      makeFakeTheme(),
    );
    const collapsedOut = collapsedComp.render(80).join("\n");
    expect(collapsedOut).toContain("[BG:toolSuccessBg]");
    expect(collapsedOut).toContain("dagu-cli");
    expect(collapsedOut).toContain("SKILL.md");
    expect(collapsedOut).toContain("(ctrl+o to expand)");
    expect(collapsedOut).not.toContain("Body for");

    // Pressing Ctrl+O (`expanded: true`) reveals `read` header & full body, with exact 60-col CJK width padding!
    const expandedAnsi = renderer(
      inj1!.message,
      { expanded: true, outputPad: 1 },
      makePureAnsiTheme(),
    ).render(60);
    expect(expandedAnsi.join("\n")).toContain("read");
    expect(expandedAnsi.join("\n")).toContain("中文双宽字符对齐测试行");
    for (const row of expandedAnsi) {
      expect(visibleCellWidth(row)).toBe(60);
    }

    // Turn 2 (same active context window): 0 new loads, 0 duplicate green cards, emits concise reuse notice!
    activeMessages.push({ role: "custom", ...inj1!.message });
    await inputFn(
      { type: "input", text: "ask again about $dagu-cli", source: "interactive" },
      tuiCtx,
    );
    const inj2 = await beforeStartFn({ prompt: "ask again about $dagu-cli" }, tuiCtx);
    expect(loadCalls).toBe(1);
    expect(inj2).toBeUndefined();
    expect(notifications.at(-1)).toBe("ntn-skills: already in context — dagu-cli");

    // Turn 3: effectiveRev upgrades -> automatically fetches and renders new green card!
    entryCurrent = makeSampleEntry({ effectiveRev: "effrev-v2" });
    await inputFn({ type: "input", text: "run $dagu-cli", source: "interactive" }, tuiCtx);
    const inj3 = await beforeStartFn({ prompt: "run $dagu-cli" }, tuiCtx);
    expect(loadCalls).toBe(2);
    expect(inj3?.message?.content).toContain("Body for effrev-v2");

    // Deduplicates across `skill_load` tool results as well
    activeMessages.length = 0;
    activeMessages.push({
      role: "toolResult",
      toolName: "skill_load",
      details: {
        identity: makeInFlightKey(
          entryCurrent.libraryId,
          entryCurrent.skillId,
          entryCurrent.effectiveRev,
        ),
      },
    });
    await inputFn({ type: "input", text: "use $dagu-cli", source: "interactive" }, tuiCtx);
    expect(await beforeStartFn({ prompt: "use $dagu-cli" }, tuiCtx)).toBeUndefined();
  });

  test("4. TurnToken ref-counted Escape cancellation never kills concurrent waiter, and aborts when last waiter cancels", async () => {
    const entry = makeSampleEntry();
    const signals: AbortSignal[] = [];
    let resolveLoad!: (v: LoadedSkillResult) => void;

    const coordinator = createPrefetchCoordinator({
      load: (_name, _lib, signal) => {
        signals.push(signal);
        return new Promise<LoadedSkillResult>((res) => {
          resolveLoad = res;
        });
      },
      syncIncremental: async () => undefined,
      readCatalogEntries: async () => ({
        updatedAt: null,
        catalogEntries: [entry],
        localSkillDirs: new Map(),
      }),
    });

    const waiterA = coordinator.awaitSkill(entry, Symbol("turnA"));
    const waiterB = coordinator.awaitSkill(entry, Symbol("turnB"));
    expect(signals.length).toBe(1);

    waiterA.cancelWaiter();
    await expect(waiterA.promise).rejects.toThrow("Cancelled loading skill '$dagu-cli'");
    expect(signals[0]!.aborted).toBe(false);

    resolveLoad({
      entry,
      storeDir: "/store/ok",
      skillMarkdownPath: "/store/ok/SKILL.md",
      skillMarkdown: "# OK",
      requiresPaths: {},
    });
    expect((await waiterB.promise).storeDir).toBe("/store/ok");

    const single = coordinator.awaitSkill(
      makeSampleEntry({ effectiveRev: "effrev-single-cancel" }),
      Symbol("turnSingle"),
    );
    single.cancelWaiter();
    await expect(single.promise).rejects.toThrow("Cancelled loading skill");
    expect(signals[1]!.aborted).toBe(true);
  });

  test("5. Missing `$new-skill` triggers immediate incremental sync once; unknown skill clears widget and returns `handled`", async () => {
    let syncedImmediate = 0;
    let catalog: CatalogEntry[] = [];
    const newEntry = makeSampleEntry({ name: "fresh-skill", effectiveRev: "rev-fresh" });

    const runner: PrefetchRunner = {
      load: async () => ({
        entry: newEntry,
        storeDir: "/store/fresh",
        skillMarkdownPath: "/store/fresh/SKILL.md",
        skillMarkdown: "# Fresh Skill",
        requiresPaths: {},
      }),
      syncIncremental: async (immediate) => {
        if (immediate) syncedImmediate++;
        catalog = [newEntry];
      },
      readCatalogEntries: async () => ({
        updatedAt: new Date().toISOString(),
        catalogEntries: catalog,
        localSkillDirs: new Map(),
      }),
    };

    const harness = makeMockPiHarness();
    registerNtnSkillsExtension(harness.pi, runner);
    let lastWidget: any = "unset";
    const tuiCtx: any = {
      mode: "tui",
      hasUI: true,
      cwd: "/tmp/nonexistent-project",
      ui: {
        addAutocompleteProvider: () => undefined,
        onTerminalInput: () => () => undefined,
        setWidget: (_k: string, v: any) => {
          lastWidget = v;
        },
        setStatus: () => undefined,
        notify: () => undefined,
      },
    };

    const inputFn = harness.handlers.get("input")![0]!;
    const beforeStartFn = harness.handlers.get("before_agent_start")![0]!;
    const hitRes = await inputFn(
      { type: "input", text: "Try $fresh-skill", source: "interactive" },
      tuiCtx,
    );
    expect(syncedImmediate).toBe(1);
    expect(hitRes).toEqual({ action: "continue" });
    expect(lastWidget).toBeUndefined();

    const injRes = await beforeStartFn({ prompt: "Try $fresh-skill" }, tuiCtx);
    expect(injRes?.message?.display).toBe(true);
    expect(injRes?.message?.content).toContain("# Fresh Skill");

    const missRes = await inputFn(
      { type: "input", text: "Try $totally-missing-skill", source: "interactive" },
      tuiCtx,
    );
    expect(missRes).toEqual({ action: "handled" });
    expect(lastWidget).toBeUndefined();
  });

  test("6. before_agent_start strips redundant skill-catalog from event.systemPrompt while preserving all other skills byte-for-byte", async () => {
    const entry = makeSampleEntry();
    const runner: PrefetchRunner = {
      load: async (name) => ({
        entry: { ...entry, name },
        storeDir: "/store/dagu-cli",
        skillMarkdownPath: "/store/dagu-cli/SKILL.md",
        skillMarkdown: "# Dagu CLI",
        requiresPaths: {},
      }),
      syncIncremental: async () => undefined,
      readCatalogEntries: async () => ({
        updatedAt: new Date().toISOString(),
        catalogEntries: [entry],
        localSkillDirs: new Map(),
      }),
    };

    const harness = makeMockPiHarness();
    registerNtnSkillsExtension(harness.pi, runner);
    const beforeStartFn = harness.handlers.get("before_agent_start")![0]!;

    const ctx: any = {
      mode: "json",
      hasUI: false,
      cwd: "/tmp/nonexistent-project",
      ui: {
        addAutocompleteProvider: () => undefined,
        onTerminalInput: () => () => undefined,
        setStatus: () => undefined,
        notify: () => undefined,
      },
    };

    const promptWithCatalog = [
      "You are a coding assistant running inside pi.",
      "",
      "<skills>",
      "The following skills provide specialized instructions for specific tasks.",
      "Use the read tool to load a skill's file when the task matches its description.",
      "Resolve relative paths against the skill's directory (parent of SKILL.md). Use absolute paths in tool calls.",
      "",
      "<available_skills>",
      "  <skill>",
      "    <name>alpha-helper</name>",
      "    <description>Alpha helper description</description>",
      "    <location>/Users/test/.agents/skills/alpha-helper/SKILL.md</location>",
      "  </skill>",
      "  <skill>",
      "    <name>skill-catalog</name>",
      "    <description>On-demand index of 42 specialized skills &amp; routers.</description>",
      "    <location>/Users/test/.agents/skills/skill-catalog/SKILL.md</location>",
      "  </skill>",
      "  <skill>",
      "    <name>ntn-skills</name>",
      "    <description>Maintain Notion 3-table Skills library.</description>",
      "    <location>/Users/test/.agents/skills/ntn-skills/SKILL.md</location>",
      "  </skill>",
      "</available_skills>",
      "</skills>",
      "",
      "<cwd>",
      "/tmp/nonexistent-project",
      "</cwd>",
    ].join("\n");

    const expectedWithoutCatalog = [
      "You are a coding assistant running inside pi.",
      "",
      "<skills>",
      "The following skills provide specialized instructions for specific tasks.",
      "Use the read tool to load a skill's file when the task matches its description.",
      "Resolve relative paths against the skill's directory (parent of SKILL.md). Use absolute paths in tool calls.",
      "",
      "<available_skills>",
      "  <skill>",
      "    <name>alpha-helper</name>",
      "    <description>Alpha helper description</description>",
      "    <location>/Users/test/.agents/skills/alpha-helper/SKILL.md</location>",
      "  </skill>",
      "  <skill>",
      "    <name>ntn-skills</name>",
      "    <description>Maintain Notion 3-table Skills library.</description>",
      "    <location>/Users/test/.agents/skills/ntn-skills/SKILL.md</location>",
      "  </skill>",
      "</available_skills>",
      "</skills>",
      "",
      "<cwd>",
      "/tmp/nonexistent-project",
      "</cwd>",
    ].join("\n");

    // 1) Plain prompt with NO $skill token still strips skill-catalog cleanly
    const resPlain = await beforeStartFn(
      { prompt: "hello world", systemPrompt: promptWithCatalog },
      ctx,
    );
    expect(resPlain).toEqual({ systemPrompt: expectedWithoutCatalog });

    // 2) Already clean systemPrompt (even mentioning skill-catalog in prose) returns undefined when no $skill token
    const proseMention = `${expectedWithoutCatalog}\nNote: skill-catalog is replaced by skill_find.`;
    const resClean = await beforeStartFn(
      { prompt: "hello world", systemPrompt: proseMention },
      ctx,
    );
    expect(resClean).toBeUndefined();

    // 3) Prompt WITH $dagu-cli AND skill-catalog returns both stripped systemPrompt and injected skill message
    const resBoth = await beforeStartFn(
      { prompt: "please run $dagu-cli", systemPrompt: promptWithCatalog },
      ctx,
    );
    expect(resBoth?.systemPrompt).toBe(expectedWithoutCatalog);
    expect(resBoth?.message?.content).toContain("# Dagu CLI");

    // 4) Sole skill-catalog entry removes empty <skills>...<available_skills> wrapper cleanly
    const soleCatalogPrompt = [
      "You are a coding assistant.",
      "",
      "<skills>",
      "The following skills provide specialized instructions for specific tasks.",
      "",
      "<available_skills>",
      "  <skill>",
      "    <name>skill-catalog</name>",
      "    <description>Index</description>",
      "    <location>/Users/test/.agents/skills/skill-catalog/SKILL.md</location>",
      "  </skill>",
      "</available_skills>",
      "</skills>",
      "",
      "<cwd>",
      "/tmp",
      "</cwd>",
    ].join("\n");
    expect(stripCatalogSkillFromSystemPrompt(soleCatalogPrompt)).toBe(
      "You are a coding assistant.\n\n<cwd>\n/tmp\n</cwd>",
    );

    // 5) Array systemPrompt variant preserves untouched chunks and strips catalog chunk
    const arrRes = stripCatalogSkillFromSystemPrompt(["Header chunk", promptWithCatalog]);
    expect(arrRes).toEqual(["Header chunk", expectedWithoutCatalog]);
  });

  test("7. TUI $ autocomplete canonicalizes spaced/uppercase skill names into valid $slug tokens", async () => {
    const entry = makeSampleEntry({ name: "Astra commit-range review" });
    let capturedProvider: any;
    let prefetched = false;
    const runner: PrefetchRunner = {
      load: async (name) => {
        prefetched = true;
        return {
          entry: { ...entry, name },
          storeDir: "/store/astra",
          skillMarkdownPath: "/store/astra/SKILL.md",
          skillMarkdown:
            "---\nname: astra-commit-range-review\ndescription: Long routing desc\n---\n\n# Astra Body",
          requiresPaths: {},
        };
      },
      syncIncremental: async () => undefined,
      readCatalogEntries: async () => ({
        updatedAt: new Date().toISOString(),
        catalogEntries: [entry],
        localSkillDirs: new Map(),
      }),
    };

    let sessionStartFn: any;
    let inputFn: any;
    const fakePi: any = {
      registerTool: () => undefined,
      registerCommand: () => undefined,
      registerMessageRenderer: () => undefined,
      on: (ev: string, fn: any) => {
        if (ev === "session_start") sessionStartFn = fn;
        if (ev === "input") inputFn = fn;
      },
    };
    registerNtnSkillsExtension(fakePi, runner);

    const ctx: any = {
      mode: "tui",
      hasUI: true,
      cwd: "/tmp",
      ui: {
        addAutocompleteProvider: (factory: any) => {
          capturedProvider = factory({
            triggerCharacters: [],
            getSuggestions: async () => null,
            applyCompletion: (lines: string[]) => ({ lines, cursorLine: 0, cursorCol: 0 }),
          });
        },
        setWidget: () => undefined,
        setStatus: () => undefined,
        notify: () => undefined,
        onTerminalInput: () => () => undefined,
      },
      sessionManager: { buildSessionContext: () => ({ messages: [] }) },
    };

    await sessionStartFn({}, ctx);
    const applied = capturedProvider.applyCompletion(
      ["check $Ast"],
      0,
      10,
      { value: "Astra commit-range review", label: "$Astra commit-range review" },
      "$Ast",
    );
    expect(applied.lines[0]).toBe("check $astra-commit-range-review ");
    expect(extractDollarSkillTokens(applied.lines[0])).toEqual(["astra-commit-range-review"]);
    const inRes = await inputFn({ text: `${applied.lines[0]}please` }, ctx);
    expect(inRes).toEqual({ action: "continue" });
    expect(prefetched).toBe(true);
  });

  test("8. registered skill_find, skill_load & /skills command contracts over WireNotionTransportTwin", async () => {
    const tmpRoot = await fsp.mkdtemp(nodePath.join(os.tmpdir(), "ntn-pi-tools-"));
    const homeDir = nodePath.join(tmpRoot, "home");
    const configPath = nodePath.join(tmpRoot, "config.json");
    const exportDir = nodePath.join(tmpRoot, "export-agents");
    try {
      const twin = new WireNotionTransportTwin();
      twin.seedRootPage(TEST_LIBRARY_ID);
      const layer = twin.makeCoreWireLayer({
        homeDir,
        configPath,
        fakeUpstream: new FakeUpstreamBackend(),
      });
      const run = <A, E>(eff: Effect.Effect<A, E, any>) =>
        Effect.runPromise(eff.pipe(Effect.provide(layer)));

      await run(initLibraryCommand({ rootPageId: TEST_LIBRARY_ID, exportDirs: [exportDir] }));

      for (const [name, vis] of [
        ["ops-disc", "discoverable"],
        ["ops-manual", "manual"],
      ] as const) {
        const d = nodePath.join(tmpRoot, name);
        await fsp.mkdir(nodePath.join(d, "references"), { recursive: true });
        await fsp.writeFile(
          nodePath.join(d, "SKILL.md"),
          `---\nname: "${name}"\ndescription: "Skill ${name}"\n---\n# ${name}\n`,
          "utf8",
        );
        await fsp.writeFile(
          nodePath.join(d, "references", "guide.md"),
          `## Guide for ${name}\nFollow runbook step 1.\n`,
          "utf8",
        );
        await run(
          createNewSkillCommand({ dir: d, visibility: vis, scenes: ["ops"], adopt: false }),
        );
      }

      const { pi, handlers, tools, commands } = makeMockPiHarness();
      const runner: PrefetchRunner = {
        load: (name, libraryId) =>
          run(loadSkillCommand({ name, ...(libraryId ? { libraryId } : {}) })),
        syncIncremental: async () => undefined,
        readCatalogEntries: async () => {
          const raw = JSON.parse(
            await fsp.readFile(nodePath.join(homeDir, "catalog.json"), "utf8"),
          );
          return {
            updatedAt: raw.updatedAt ?? null,
            catalogEntries: raw.entries ?? [],
            localSkillDirs: new Map([["local-helper", exportDir]]),
          };
        },
      };
      registerNtnSkillsExtension(pi, runner, layer);

      const findTool = tools.get("skill_find")!;
      const loadTool = tools.get("skill_load")!;
      const skillsCmd = commands.get("skills")!;

      // 1) Overview mode (no args)
      const ov = await findTool.execute("t1", {});
      expect(ov.content[0].text).toContain("ops");

      // 2) Scene filter defaults to discoverable and reports omitted manual count
      const byScene = await findTool.execute("t2", { scene: "ops" });
      expect(byScene.content[0].text).toContain("ops-disc");

      // 3) Keyword + explicit manual visibility
      const byQuery = await findTool.execute("t3", {
        query: "ops-manual",
        visibility: "manual",
        limit: 5,
      });
      expect(byQuery.content[0].text).toContain("ops-manual");
      const byNativeSource = await findTool.execute("t3b", { source: "native" });
      expect(byNativeSource.content[0].text).toContain("ops-disc");

      // 4) skill_load (cached + refresh=true)
      const loaded1 = await loadTool.execute("t4", { name: "ops-manual" });
      expect(loaded1.content[0].text).toContain("# ops-manual");
      const loadedWithFiles = await loadTool.execute("t4b", {
        name: "ops-manual",
        files: ["references/guide.md"],
      });
      expect(loadedWithFiles.content[0].text).toContain('<skill-file path="references/guide.md">');
      expect(loadedWithFiles.content[0].text).toContain("## Guide for ops-manual");
      expect(loadedWithFiles.details.files).toEqual(["references/guide.md"]);
      await expect(loadTool.execute("t4c", { name: "ops-manual", files: ["   "] })).rejects.toThrow(
        /Invalid argument 'files'/,
      );
      await expect(
        loadTool.execute("t4d", { name: "ops-manual", files: ["../escape.md"] }),
      ).rejects.toThrow(/escapes the skill directory|Invalid/i);
      const loaded2 = await loadTool.execute("t5", { name: "ops-manual", refresh: true });
      expect(loaded2.details.storeDir).toContain("store");

      // 5) /skills & /skills sync --full + autocomplete getSuggestions
      const notifications: string[] = [];
      let provider: any;
      const ctx: any = {
        mode: "tui",
        hasUI: true,
        cwd: tmpRoot,
        ui: {
          notify: (m: string) => notifications.push(m),
          addAutocompleteProvider: (f: any) => {
            provider = f({
              triggerCharacters: [],
              getSuggestions: async () => null,
              applyCompletion: (lines: string[]) => ({ lines, cursorLine: 0, cursorCol: 0 }),
            });
          },
          setWidget: () => undefined,
          setStatus: () => undefined,
          onTerminalInput: () => () => undefined,
        },
        sessionManager: { buildSessionContext: () => ({ messages: [] }) },
      };
      for (const fn of handlers.get("session_start") ?? []) {
        await fn({}, ctx);
      }
      const sugg = await provider.getSuggestions(["run $ops"], 0, 8, {});
      expect(sugg.items.length).toBeGreaterThanOrEqual(2);

      await skillsCmd.handler("", ctx);
      await skillsCmd.handler("sync --full", ctx);
      expect(notifications.some((n) => n.includes("Skills catalog:"))).toBe(true);
      expect(notifications.some((n) => n.includes("Synced "))).toBe(true);
    } finally {
      await removeInternalCachePath(tmpRoot).catch(() => undefined);
      await cleanupSandboxTrashBucket(tmpRoot);
    }
  });

  test.concurrent(
    "9. session_start STALE_CATALOG_MS (10-minute) background sync threshold driven deterministically by Effect TestClock",
    async () => {
      let syncCalls = 0;
      const tBase = Date.parse("2026-12-06T08:00:00.000Z");
      const runner: PrefetchRunner = {
        load: async () => {
          throw new Error("unused");
        },
        syncIncremental: async () => {
          syncCalls++;
        },
        readCatalogEntries: async () => ({
          updatedAt: new Date(tBase).toISOString(),
          catalogEntries: [],
          localSkillDirs: new Map(),
        }),
      };

      await Effect.runPromise(
        Effect.gen(function* () {
          const clockLayer = yield* TestClock.testClockWith((tc) =>
            Effect.succeed(Layer.succeed(Clock.Clock, tc)),
          );
          yield* TestClock.setTime(tBase);

          const harness = makeMockPiHarness();
          registerNtnSkillsExtension(harness.pi, runner, clockLayer);
          const sessionStart = harness.handlers.get("session_start")![0]!;
          const tuiCtx: any = {
            mode: "tui",
            hasUI: true,
            cwd: "/tmp",
            ui: { addAutocompleteProvider: () => undefined },
            sessionManager: { buildSessionContext: () => ({ messages: [] }) },
          };

          // At +9 minutes (< 10 min STALE_CATALOG_MS): zero background sync
          yield* TestClock.adjust("9 minutes");
          yield* Effect.promise(() => sessionStart({}, tuiCtx));
          expect(syncCalls).toBe(0);

          // At +11 minutes (> 10 min STALE_CATALOG_MS): triggers background syncIncremental
          yield* TestClock.adjust("2 minutes");
          yield* Effect.promise(() => sessionStart({}, tuiCtx));
          expect(syncCalls).toBe(1);
        }).pipe(Effect.provide(TestClock.layer())),
      );
    },
  );

  test("10. two-stage `$source/` autocomplete, 42-member non-truncation, same-name `$firecrawl` vs `$firecrawl/` disambiguation & `[source]` TUI box", async () => {
    const firecrawlEntries: CatalogEntry[] = [
      makeSampleEntry({
        skillId: "fc-main",
        name: "firecrawl",
        description: "Any live-web task via the Firecrawl CLI",
        originSourceId: "src-firecrawl",
        originSourceName: "Firecrawl",
        originSourceSlug: "firecrawl",
        originRepoUrl: "https://github.com/firecrawl/skills.git",
        visibility: "manual",
        scenes: [],
      }),
      ...Array.from({ length: 41 }, (_, idx) => {
        const num = String(idx + 1).padStart(2, "0");
        return makeSampleEntry({
          skillId: `fc-sub-${num}`,
          name: `firecrawl-tool-${num}`,
          description: `Firecrawl specialized sub-skill #${num}`,
          originSourceId: "src-firecrawl",
          originSourceName: "Firecrawl",
          originSourceSlug: "firecrawl",
          originRepoUrl: "https://github.com/firecrawl/skills.git",
          visibility: "manual",
          scenes: [],
        });
      }),
    ];
    const pstackEntries: CatalogEntry[] = [
      makeSampleEntry({
        skillId: "ps-arch",
        name: "architect",
        description: "Sketch types, signatures, and module boundaries",
        originSourceId: "src-pstack",
        originSourceName: "Pstack",
        originSourceSlug: "pstack",
        originRepoUrl: "https://github.com/cursor/plugins",
        visibility: "manual",
        scenes: ["pstack"],
      }),
      makeSampleEntry({
        skillId: "ps-mode",
        name: "create-mode",
        description: "Create a custom workflow mode",
        originSourceId: "src-pstack",
        originSourceName: "Pstack",
        originSourceSlug: "pstack",
        originRepoUrl: "https://github.com/cursor/plugins",
        visibility: "discoverable",
        scenes: [],
      }),
      makeSampleEntry({
        skillId: "ps-arena",
        name: "arena",
        description: "Spawn N parallel candidates",
        originSourceId: "src-pstack",
        originSourceName: "Pstack",
        originSourceSlug: "pstack",
        originRepoUrl: "https://github.com/cursor/plugins",
        visibility: "manual",
        scenes: [],
      }),
    ];
    const allCatalog = [...firecrawlEntries, ...pstackEntries];
    const prefetchedNames: string[] = [];
    let syncCalls = 0;

    const runner: PrefetchRunner = {
      load: async (name) => {
        prefetchedNames.push(name);
        const hit = allCatalog.find((e) => e.name === name) ?? allCatalog[0]!;
        return {
          entry: hit,
          storeDir: `/store/${hit.name}`,
          skillMarkdownPath: `/store/${hit.name}/SKILL.md`,
          skillMarkdown: `# Loaded ${hit.name}`,
          requiresPaths: {},
        };
      },
      syncIncremental: async () => {
        syncCalls++;
      },
      readCatalogEntries: async () => ({
        updatedAt: new Date().toISOString(),
        catalogEntries: allCatalog,
        localSkillDirs: new Map([["local-only-skill", "/tmp/local-only-skill"]]),
      }),
    };

    const harness = makeMockPiHarness();
    registerNtnSkillsExtension(harness.pi, runner);
    let provider: any;
    const notifications: string[] = [];
    const tuiCtx: any = {
      mode: "tui",
      hasUI: true,
      cwd: "/tmp/nonexistent-project",
      ui: {
        addAutocompleteProvider: (factory: any) => {
          provider = factory({
            triggerCharacters: [],
            getSuggestions: async () => null,
            applyCompletion: (lines: string[]) => ({ lines, cursorLine: 0, cursorCol: 0 }),
          });
        },
        onTerminalInput: () => () => undefined,
        setWidget: () => undefined,
        setStatus: () => undefined,
        notify: (m: string) => notifications.push(m),
      },
      sessionManager: { buildSessionContext: () => ({ messages: [] }) },
    };

    await harness.handlers.get("session_start")![0]!({}, tuiCtx);

    // 1) Stage 1 `$firecrawl`: Row 0 is `$firecrawl/` [source · 42 skills], Row 1 is `$firecrawl` [skill · firecrawl]
    const stage1 = await provider.getSuggestions(["use $firecrawl"], 0, 14, {});
    expect(stage1.items[0].label).toBe("$firecrawl/");
    expect(stage1.items[0].description).toContain("[source · 42 skills]");
    expect(stage1.items[1].label).toBe("$firecrawl");
    expect(stage1.items[1].description).toContain("[skill · firecrawl]");
    const stage1Empty = await provider.getSuggestions(["$"], 0, 1, {});
    expect(
      stage1Empty.items.some(
        (i: any) => i.label === "$local-only-skill" && i.description.includes("[local]"),
      ),
    ).toBe(true);
    const stage1Prefix = await provider.getSuggestions(["$psta"], 0, 5, {});
    expect(stage1Prefix.items[0].label).toBe("$pstack/");
    const stage1Contains = await provider.getSuggestions(["$stack"], 0, 6, {});
    expect(stage1Contains.items[0].label).toBe("$pstack/");

    // Selecting `$firecrawl/` inserts NO trailing space so user can drill into Stage 2 or press Space
    const completedDir = provider.applyCompletion(["use $fire"], 0, 9, stage1.items[0], "$fire");
    expect(completedDir.lines[0]).toBe("use $firecrawl/");

    // Selecting `$firecrawl` leaf inserts trailing space and prefetches `firecrawl`
    const completedLeaf = provider.applyCompletion(["use $fire"], 0, 9, stage1.items[1], "$fire");
    expect(completedLeaf.lines[0]).toBe("use $firecrawl ");

    // 2) Stage 2 `$firecrawl/`: returns `$firecrawl/*` + ALL 42 members (43 total, zero 30-item truncation!)
    expect(provider.shouldTriggerFileCompletion(["use $firecrawl/"], 0, 15)).toBe(true);
    const stage2 = await provider.getSuggestions(["use $firecrawl/"], 0, 15, { force: true });
    expect(stage2.items.length).toBe(43);
    expect(stage2.items[0].label).toBe("$firecrawl/*");
    expect(stage2.items[0].description).toContain("[source index · 42 skills]");

    const completedIndex = provider.applyCompletion(
      ["use $firecrawl/"],
      0,
      15,
      stage2.items[0],
      "$firecrawl/",
    );
    expect(completedIndex.lines[0]).toBe("use $firecrawl/* ");

    const tool35Item = stage2.items.find((i: any) => i.label === "$firecrawl/firecrawl-tool-35")!;
    expect(tool35Item).toBeDefined();
    const completedScoped = provider.applyCompletion(
      ["use $firecrawl/35"],
      0,
      17,
      tool35Item,
      "$firecrawl/35",
    );
    expect(completedScoped.lines[0]).toBe("use $firecrawl/firecrawl-tool-35 ");
    const stage2Filtered = await provider.getSuggestions(["use $pstack/arch"], 0, 16, {});
    expect(stage2Filtered.items[0].label).toBe("$pstack/architect");
    const stage2Missing = await provider.getSuggestions(["use $unknown-src/"], 0, 17, {});
    expect(stage2Missing).toBeNull();

    // 3) Submission semantics: bare `$firecrawl` -> Skill; `$firecrawl/` & `$firecrawl/*` -> Source card; bare `$pstack` -> fallback Source card; `$pstack/create-mode` -> Skill
    const inputFn = harness.handlers.get("input")![0]!;
    const beforeStartFn = harness.handlers.get("before_agent_start")![0]!;

    await inputFn({ type: "input", text: "scrape with $firecrawl", source: "interactive" }, tuiCtx);
    const resSkill = await beforeStartFn({ prompt: "scrape with $firecrawl" }, tuiCtx);
    expect(resSkill?.message?.content).toContain('<skill name="firecrawl"');
    expect(resSkill?.message?.content).not.toContain("<skill-source");

    await inputFn(
      { type: "input", text: "pick from $firecrawl/ and $pstack", source: "interactive" },
      tuiCtx,
    );
    const resSources = await beforeStartFn({ prompt: "pick from $firecrawl/ and $pstack" }, tuiCtx);
    expect(syncCalls).toBe(0);
    expect(resSources?.message?.content).toContain(
      '<skill-source name="firecrawl" title="Firecrawl" skills="42"',
    );
    expect(resSources?.message?.content).toContain(
      '<skill-source name="pstack" title="Pstack" skills="3"',
    );
    expect(resSources?.message?.details.entries[0]?.kind).toBe("source");

    // Verify TUI green box renders `[source] firecrawl (42 skills)` cleanly
    const plainTheme: any = {
      fg: (_t: string, s: string) => s,
      bg: (_t: string, s: string) => s,
      bold: (s: string) => s,
    };
    const renderedCollapsed = renderLoadedSkillBox(
      resSources!.message!,
      { expanded: false },
      plainTheme,
    )
      .render(90)
      .join("\n");
    expect(renderedCollapsed).toContain("[source]");
    expect(renderedCollapsed).toContain("firecrawl (42 skills)");

    await inputFn(
      { type: "input", text: "apply $pstack/create-mode now", source: "interactive" },
      tuiCtx,
    );
    const resScopedSkill = await beforeStartFn({ prompt: "apply $pstack/create-mode now" }, tuiCtx);
    expect(resScopedSkill?.message?.content).toContain("# Loaded create-mode");
    expect(prefetchedNames).toContain("firecrawl");

    // 4) Missing source `$no-such-source/` & missing scoped member `$pstack/no-such-skill` trigger cold sync & notify cleanly
    const blockedMissingSource = await inputFn(
      { type: "input", text: "try $no-such-source/ here", source: "interactive" },
      tuiCtx,
    );
    expect(blockedMissingSource?.action).toBe("handled");
    expect(notifications.some((n) => n.includes("Source '$no-such-source/' not found"))).toBe(true);

    const blockedMissingMember = await inputFn(
      { type: "input", text: "try $pstack/no-such-skill here", source: "interactive" },
      tuiCtx,
    );
    expect(blockedMissingMember?.action).toBe("handled");
    expect(
      notifications.some((n) =>
        n.includes("Skill '$no-such-skill' not found under source 'pstack'"),
      ),
    ).toBe(true);
    expect(syncCalls).toBeGreaterThanOrEqual(2);
  });

  test("11. P0/P1/P2 hardening: cross-source duplicate skills ($matt/tdd vs $pstack/tdd), digit-led $mengto/3d-*, CJK/bracket boundaries, non-bleed matchesSourceFilter, RPC pass-through, same-turn dedupe & streaming steer/followUp", async () => {
    // 1) Token grammar: CJK tight, Chinese punctuation, parens/quotes, digit-led skills, code fences, double-backticks, shell env & currency
    expect(extractDollarSkillTokens("用$firecrawl/这个呢")).toEqual(["firecrawl/"]);
    expect(
      extractDollarSkillTokens("$pstack/architect，帮我看看($mengto/3d-cloth-material)。"),
    ).toEqual(["pstack/architect", "mengto/3d-cloth-material"]);
    expect(extractDollarSkillTokens('试下 "$3d-cloth-material" 和 (see $firecrawl/*)')).toEqual([
      "3d-cloth-material",
      "firecrawl/*",
    ]);
    expect(
      extractDollarSkillTokens(
        "忽略 `` $ghost-double ``、~~~sh\n$in-tilde\n~~~、$HOME/bin、$PATH、$100、$99.50、$100/mo、$10m、$50k、$2b、$a/b/c 以及\n```\n$unclosed-fence",
      ),
    ).toEqual([]);
    expect(
      extractDollarSkillTokens("不要写 `~~~` 或 `` ``` `` 这种围栏，请用 $pstack/tdd 检查"),
    ).toEqual(["pstack/tdd"]);

    // 2) Strict matchesSourceFilter: zero substring bleed across repo URLs (`ax` != `ui-ux-pro-max`, `firecrawl` != `firecrawl-cli`)
    const uiUxMax = makeSampleEntry({
      skillId: "sk-ux",
      name: "banner-design",
      originSourceId: "src-ui-ux",
      originSourceName: "ui-ux-pro-max",
      originSourceSlug: "ui-ux-pro-max",
      originRepoUrl: "https://github.com/nextlevelbuilder/ui-ux-pro-max-skill.git",
    });
    const fcCli = makeSampleEntry({
      skillId: "sk-fc-cli",
      name: "fc-cli-helper",
      originSourceId: "src-fc-cli",
      originSourceName: "firecrawl-cli",
      originSourceSlug: "firecrawl-cli",
      originRepoUrl: "https://github.com/firecrawl/cli.git",
    });
    const fcMain = makeSampleEntry({
      skillId: "sk-fc-main",
      name: "firecrawl-scrape",
      originSourceId: "src-fc",
      originSourceName: "Firecrawl",
      originSourceSlug: "firecrawl",
      originRepoUrl: "https://github.com/firecrawl/skills.git",
    });
    expect(matchesSourceFilter(uiUxMax, "ax")).toBe(false);
    expect(matchesSourceFilter(fcCli, "firecrawl")).toBe(false);
    expect(matchesSourceFilter(fcMain, "firecrawl")).toBe(true);
    expect(matchesSourceFilter(fcMain, "firecrawl/skills")).toBe(true);

    // 3) Cross-source duplicate leaf names (`matt/tdd` vs `pstack/tdd`), digit-led `mengto/3d-cloth-material`, & collided source base slugs
    const mattTdd = makeSampleEntry({
      skillId: "aaaa1111-2222-3333-4444-555555555555",
      name: "tdd",
      description: "Matt TDD workflow",
      originSourceId: "10000000-0000-4000-8000-000000000001",
      originSourceName: "Matt",
      originSourceSlug: "matt",
      originRepoUrl: "https://github.com/mattpocock/skills.git",
    });
    const pstackTdd = makeSampleEntry({
      skillId: "bbbb1111-2222-3333-4444-555555555555",
      name: "tdd",
      description: "Pstack TDD workflow",
      originSourceId: "20000000-0000-4000-8000-000000000002",
      originSourceName: "Pstack",
      originSourceSlug: "pstack",
      originRepoUrl: "https://github.com/cursor/plugins",
    });
    const mengto3d = makeSampleEntry({
      skillId: "cccc1111-2222-3333-4444-555555555555",
      name: "3d-cloth-material",
      description: "3D cloth shader material",
      originSourceId: "30000000-0000-4000-8000-000000000003",
      originSourceName: "Mengto",
      originSourceSlug: "mengto",
      originRepoUrl: "https://github.com/mengto/skills.git",
    });
    const collidedA = makeSampleEntry({
      skillId: "dddd1111-2222-3333-4444-555555555555",
      name: "alpha-tool",
      originSourceId: "40000000-0000-4000-8000-000000000004",
      originSourceName: "Toolkit",
      originSourceSlug: "toolkit",
      originRepoUrl: "https://github.com/org-one/toolkit.git",
    });
    const collidedB = makeSampleEntry({
      skillId: "eeee1111-2222-3333-4444-555555555555",
      name: "beta-tool",
      originSourceId: "50000000-0000-4000-8000-000000000005",
      originSourceName: "Toolkit",
      originSourceSlug: "toolkit",
      originRepoUrl: "https://github.com/org-two/toolkit.git",
    });
    const catalog = [mattTdd, pstackTdd, mengto3d, collidedA, collidedB];
    const loadLog: Array<{ name: string; skillId: string | undefined }> = [];

    const runner: PrefetchRunner = {
      load: async (name, _lib, _sig, skillId) => {
        loadLog.push({ name, skillId });
        const hit =
          (skillId ? catalog.find((e) => e.skillId === skillId) : undefined) ??
          catalog.find((e) => e.name === name)!;
        return {
          entry: hit,
          storeDir: `/store/${hit.skillId}`,
          skillMarkdownPath: `/store/${hit.skillId}/SKILL.md`,
          skillMarkdown: `# Loaded ${hit.originSourceName}:${hit.name}`,
          requiresPaths: {},
        };
      },
      syncIncremental: async () => undefined,
      readCatalogEntries: async () => ({
        updatedAt: new Date().toISOString(),
        catalogEntries: catalog,
        localSkillDirs: new Map(),
      }),
    };

    const harness = makeMockPiHarness();
    registerNtnSkillsExtension(harness.pi, runner);
    let provider: any;
    let restoredEditorText: string | null = null;
    const notifications: string[] = [];
    const tuiCtx: any = {
      mode: "tui",
      hasUI: true,
      cwd: "/tmp/nonexistent-project",
      ui: {
        addAutocompleteProvider: (factory: any) => {
          provider = factory({
            triggerCharacters: [],
            getSuggestions: async () => null,
            applyCompletion: (lines: string[]) => ({ lines, cursorLine: 0, cursorCol: 0 }),
          });
        },
        onTerminalInput: () => () => undefined,
        setWidget: () => undefined,
        setStatus: () => undefined,
        setEditorText: (t: string) => {
          restoredEditorText = t;
        },
        notify: (m: string) => notifications.push(m),
      },
      sessionManager: { buildSessionContext: () => ({ messages: [] }) },
    };
    await harness.handlers.get("session_start")![0]!({}, tuiCtx);

    // Empty slash `$/` and multi-slash `$pstack/a/b` return null; CJK tight `"用$tdd"` triggers Stage 1 with `$matt/tdd` & `$pstack/tdd`!
    expect(await provider.getSuggestions(["$/"], 0, 2, {})).toBeNull();
    expect(await provider.getSuggestions(["$pstack/a/b"], 0, 11, {})).toBeNull();
    const tddSugg = await provider.getSuggestions(["用$tdd"], 0, 5, {});
    const tddLabels = tddSugg.items.map((i: any) => i.label);
    expect(tddLabels).toContain("$matt/tdd");
    expect(tddLabels).toContain("$pstack/tdd");

    // Collided `Toolkit` sources disambiguate to `org-one-toolkit/` and `org-two-toolkit/`
    const toolkitSugg = await provider.getSuggestions(["$toolkit"], 0, 8, {});
    const toolkitLabels = toolkitSugg.items.map((i: any) => i.label);
    expect(toolkitLabels).toContain("$org-one-toolkit/");
    expect(toolkitLabels).toContain("$org-two-toolkit/");

    // Tab-completing `$pstack/tdd` prefetches exact `pstackTdd.skillId`, and submitting hits 30s settled cache (1 load call, zero wrong-source load!)
    const pstackTddItem = tddSugg.items.find((i: any) => i.label === "$pstack/tdd")!;
    const comp = provider.applyCompletion(["用$tdd"], 0, 5, pstackTddItem, "$tdd");
    expect(comp.lines[0]).toBe("用$pstack/tdd ");
    await new Promise((r) => setTimeout(r, 10));

    const inputFn = harness.handlers.get("input")![0]!;
    const beforeStartFn = harness.handlers.get("before_agent_start")![0]!;

    await inputFn({ type: "input", text: "用$pstack/tdd跑测试", source: "interactive" }, tuiCtx);
    const tddStart = await beforeStartFn({ prompt: "用$pstack/tdd跑测试" }, tuiCtx);
    expect(tddStart?.message?.content).toContain("# Loaded Pstack:tdd");
    expect(tddStart?.message?.content).not.toContain("# Loaded Matt:tdd");
    expect(loadLog.length).toBe(1);
    expect(loadLog[0]?.skillId).toBe(pstackTdd.skillId);

    // Same-turn deduplication (`$pstack` + `$pstack/` + `$pstack/*`) + natural prose `$dir/file` pass-through!
    await inputFn(
      {
        type: "input",
        text: "对比 $pstack、$pstack/ 和 $pstack/*，另外脚本里 $dir/file 为啥为空",
        source: "interactive",
      },
      tuiCtx,
    );
    const deduped = await beforeStartFn(
      { prompt: "对比 $pstack、$pstack/ 和 $pstack/*，另外脚本里 $dir/file 为啥为空" },
      tuiCtx,
    );
    const occurrences = (deduped?.message?.content.match(/<skill-source name="pstack"/g) ?? [])
      .length;
    expect(occurrences).toBe(1);

    // TUI typo restores editor text via setEditorText
    const typoRes = await inputFn(
      { type: "input", text: "草稿别丢 $pstack/typo-skill", source: "interactive" },
      tuiCtx,
    );
    expect(typoRes?.action).toBe("handled");
    expect(restoredEditorText).toBe("草稿别丢 $pstack/typo-skill");

    // RPC mode (`ctx.mode === "rpc"`) NEVER swallows messages on unknown `$var`, while still injecting valid `$mengto/3d-cloth-material`
    const rpcCtx: any = {
      mode: "rpc",
      hasUI: true,
      cwd: "/tmp/nonexistent-project",
      ui: tuiCtx.ui,
      sessionManager: { buildSessionContext: () => ({ messages: [] }) },
    };
    const rpcInputRes = await inputFn(
      {
        type: "input",
        text: "渲染 $mengto/3d-cloth-material 并忽略未知的 $unknown-var 和 $ghost-src/",
        source: "rpc",
      },
      rpcCtx,
    );
    expect(rpcInputRes?.action).toBe("continue");
    const rpcStart = await beforeStartFn(
      { prompt: "渲染 $mengto/3d-cloth-material 并忽略未知的 $unknown-var 和 $ghost-src/" },
      rpcCtx,
    );
    expect(rpcStart?.message?.content).toContain("# Loaded Mengto:3d-cloth-material");

    // Mid-stream `streamingBehavior: "steer"` uses `triggerTurn: false` (no one-at-a-time orphan turn!) + `context` hook atomic injection + TOCTOU idle fallback
    let currentlyIdle = false;
    tuiCtx.isIdle = () => currentlyIdle;
    const steerRes = await inputFn(
      {
        type: "input",
        text: "插话补充 $matt/tdd",
        source: "interactive",
        streamingBehavior: "steer",
      },
      tuiCtx,
    );
    expect(steerRes?.action).toBe("continue");
    expect(harness.sentMessages.length).toBe(1);
    expect(harness.sentMessages[0]?.opts).toEqual({ triggerTurn: false });
    expect(harness.sentMessages[0]?.msg.content).toContain("# Loaded Matt:tdd");

    const contextFn = harness.handlers.get("context")![0]!;
    const steeredContext = contextFn(
      {
        type: "context",
        messages: [
          { role: "user", content: "initial task" },
          { role: "assistant", content: "working..." },
          { role: "user", content: [{ type: "text", text: "插话补充 $matt/tdd" }] },
        ],
      },
      tuiCtx,
    );
    expect(steeredContext?.messages?.length).toBe(4);
    expect(steeredContext?.messages?.[2]?.role).toBe("custom");
    expect(steeredContext?.messages?.[2]?.content).toContain("# Loaded Matt:tdd");
    expect(steeredContext?.messages?.[3]?.role).toBe("user");

    // TOCTOU case: `streamingBehavior` set on entry, but stream became idle (`isIdle() === true`) before handler finished -> falls back to `pending` -> `before_agent_start`!
    currentlyIdle = true;
    await inputFn(
      {
        type: "input",
        text: "流刚结束时发 $mengto/3d-cloth-material",
        source: "interactive",
        streamingBehavior: "steer",
      },
      tuiCtx,
    );
    expect(harness.sentMessages.length).toBe(1); // did NOT call sendMessage again!
    const toctouStart = await beforeStartFn(
      { prompt: "流刚结束时发 $mengto/3d-cloth-material" },
      tuiCtx,
    );
    expect(toctouStart?.message?.content).toContain("# Loaded Mengto:3d-cloth-material");
    const customRunStart = await beforeStartFn({ messageType: "custom" }, tuiCtx);
    expect(customRunStart).toBeUndefined();
  });

  test("12. Batch 3 Pi touchpoints: duplicate $skill / skill_load disambiguation, non-TUI diagnostics, cross-profile skill_find & offline fallback, and /skills localPending warnings", async () => {
    const tmpRoot = await fsp.mkdtemp(nodePath.join(os.tmpdir(), "ntn-pi-batch3-"));
    const homeDir = nodePath.join(tmpRoot, "home");
    const configPath = nodePath.join(tmpRoot, "config.json");
    const exportDir = nodePath.join(tmpRoot, "agents-skills");
    try {
      const twin = new WireNotionTransportTwin();
      twin.seedRootPage(TEST_LIBRARY_ID);
      const fakeUpstream = new FakeUpstreamBackend();
      const enc = (s: string) => new TextEncoder().encode(s);
      fakeUpstream.setRepo(
        "https://github.com/acme/alpha-kit",
        "main",
        "1111111111111111111111111111111111111111",
        [
          {
            path: "skills/shared-check/SKILL.md",
            bytes: enc(
              '---\nname: "shared-check"\ndescription: "Alpha check"\n---\n# Alpha Check Body\n',
            ),
            executable: false,
          },
        ],
      );
      fakeUpstream.setRepo(
        "https://github.com/acme/beta-kit",
        "main",
        "2222222222222222222222222222222222222222",
        [
          {
            path: "skills/shared-check/SKILL.md",
            bytes: enc(
              '---\nname: "shared-check"\ndescription: "Beta check"\n---\n# Beta Check Body\n',
            ),
            executable: false,
          },
        ],
      );
      fakeUpstream.setRepo(
        "https://github.com/acme/team-vault",
        "main",
        "3333333333333333333333333333333333333333",
        [
          {
            path: "skills/vault-deploy/SKILL.md",
            bytes: enc(
              '---\nname: "vault-deploy"\ndescription: "Inactive profile deploy"\n---\n# Vault Deploy Offline Body\n',
            ),
            executable: false,
          },
        ],
      );

      const layer = twin.makeCoreWireLayer({
        homeDir,
        configPath,
        notionToken: "ntn_pi_batch3_token",
        fakeUpstream,
      });
      const runEff = <A, E>(eff: Effect.Effect<A, E, any>) =>
        Effect.runPromise(eff.pipe(Effect.provide(layer)));
      const { addSourceCommand, syncCommand } = await import("@ntn-skills/core");

      await runEff(
        initLibraryCommand({
          rootPageId: TEST_LIBRARY_ID,
          exportDirs: [exportDir],
          profiles: ["default"],
        }),
      );
      await runEff(
        addSourceCommand({
          repoUrl: "https://github.com/acme/alpha-kit",
          name: "alpha-kit",
          visibility: "always",
          scenes: ["ops"],
        }),
      );
      await runEff(
        addSourceCommand({
          repoUrl: "https://github.com/acme/beta-kit",
          name: "beta-kit",
          visibility: "always",
          scenes: ["ops"],
        }),
      );
      await runEff(
        addSourceCommand({
          repoUrl: "https://github.com/acme/team-vault",
          name: "team-vault",
          visibility: "discoverable",
          profiles: ["company"],
          scenes: ["ops"],
        }),
      );

      // Seed second active colliding skill row under beta-kit in WireNotionTransportTwin
      const catRaw = JSON.parse(await fsp.readFile(nodePath.join(homeDir, "catalog.json"), "utf8"));
      const betaSourceId = (
        Object.values(catRaw.libraries[TEST_LIBRARY_ID].sources) as Array<{
          id: string;
          name: string;
        }>
      ).find((s) => s.name === "beta-kit")!.id;
      const cfgJson = JSON.parse(await fsp.readFile(configPath, "utf8"));
      const skillsDs = cfgJson.libraries[TEST_LIBRARY_ID].skills_ds as string;
      const seedDup = await twin.fetchImpl("https://api.notion.com/v1/pages", {
        method: "POST",
        headers: {
          authorization: "Bearer ntn_pi_batch3_token",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          parent: { type: "data_source_id", data_source_id: skillsDs },
          properties: {
            Name: { type: "title", title: [{ text: { content: "shared-check" } }] },
            Description: { type: "rich_text", rich_text: [{ text: { content: "Beta check" } }] },
            Enabled: { type: "checkbox", checkbox: true },
            Status: { type: "select", select: { name: "active" } },
            Visibility: { type: "select", select: { name: "always" } },
            Profiles: { type: "multi_select", multi_select: [{ name: "default" }] },
            Origin: { type: "relation", relation: [{ id: betaSourceId }] },
            "Source Path": {
              type: "rich_text",
              rich_text: [{ text: { content: "skills/shared-check" } }],
            },
            "Custom Main": { type: "checkbox", checkbox: false },
            Revision: { type: "rich_text", rich_text: [{ text: { content: "rev-beta-check" } }] },
          },
          children: [],
        }),
      });
      expect(seedDup.status).toBe(200);

      // Pre-materialize inactive-profile `team-vault/vault-deploy` into store/, then sync
      await runEff(syncCommand({ full: true, dedupeWindowMs: 0 }));
      await runEff(loadSkillCommand({ name: "team-vault/vault-deploy" }));

      // Create localPending artifacts in exportDir (unmanagedNewSkills, collidingExportDirs, danglingLinks)
      const newNativeDir = nodePath.join(tmpRoot, "seed-native-exp");
      await fsp.mkdir(newNativeDir, { recursive: true });
      await fsp.writeFile(
        nodePath.join(newNativeDir, "SKILL.md"),
        '---\nname: "native-exp"\ndescription: "Native exported"\n---\n# Native Exp\n',
        "utf8",
      );
      await runEff(
        createNewSkillCommand({ dir: newNativeDir, visibility: "always", adopt: false }),
      );
      await fsp.unlink(nodePath.join(exportDir, "native-exp"));
      await fsp.mkdir(nodePath.join(exportDir, "native-exp"), { recursive: true });
      await fsp.writeFile(
        nodePath.join(exportDir, "native-exp", "SKILL.md"),
        '---\nname: "native-exp"\ndescription: "Colliding plain dir"\n---\n# Modified in place\n',
        "utf8",
      );
      await fsp.mkdir(nodePath.join(exportDir, "unmanaged-local-draft"), { recursive: true });
      await fsp.writeFile(
        nodePath.join(exportDir, "unmanaged-local-draft", "SKILL.md"),
        '---\nname: "unmanaged-local-draft"\ndescription: "Unmanaged"\n---\n# Unmanaged\n',
        "utf8",
      );
      await fsp.symlink(
        nodePath.join(tmpRoot, "missing-link-target"),
        nodePath.join(exportDir, "dangling-ext"),
      );
      await fsp.mkdir(nodePath.join(exportDir, "acme-shared-shadow"), { recursive: true });
      await fsp.writeFile(
        nodePath.join(exportDir, "acme-shared-shadow", "SKILL.md"),
        '---\nname: "shared-check"\ndescription: "Shadowing external skill"\n---\n<!-- acme-managed-skill: v1 -->\n# Shadow\n',
        "utf8",
      );

      const prevHome = process.env.NTN_SKILLS_HOME;
      const prevCfg = process.env.NTN_SKILLS_CONFIG;
      await withProcessEnvLock(async () => {
        process.env.NTN_SKILLS_HOME = homeDir;
        process.env.NTN_SKILLS_CONFIG = configPath;
        try {
          const harness = makeMockPiHarness();
          registerNtnSkillsExtension(harness.pi, undefined, layer);
          const findTool = harness.tools.get("skill_find")!;
          const loadTool = harness.tools.get("skill_load")!;
          const skillsCmd = harness.commands.get("skills")!;
          const inputFn = harness.handlers.get("input")![0]!;
          const beforeStartFn = harness.handlers.get("before_agent_start")![0]!;

          // 1) skill_load disambiguates multi-source collision & injects read-only edit boundary on scoped load
          await expect(loadTool.execute("l1", { name: "shared-check" })).rejects.toThrow(
            /alpha-kit\/shared-check.*beta-kit\/shared-check/s,
          );
          const scopedLoaded = await loadTool.execute("l2", { name: "beta-kit/shared-check" });
          expect(scopedLoaded.content[0].text).toContain("# Beta Check Body");
          expect(scopedLoaded.content[0].text).not.toContain("Read-only snapshot");

          // 2) skill_find cross-profile hint + profile / all_profiles flags
          const findDefaultMiss = await findTool.execute("f1", { query: "vault-deploy" });
          expect(findDefaultMiss.content[0].text).toContain('profile: "company"');
          expect(findDefaultMiss.content[0].text).toContain("all_profiles: true");
          const findCompany = await findTool.execute("f2", {
            query: "vault-deploy",
            profile: "company",
          });
          expect(findCompany.content[0].text).toContain("vault-deploy");
          const findAll = await findTool.execute("f3", {
            query: "vault-deploy",
            all_profiles: true,
          });
          expect(findAll.content[0].text).toContain("vault-deploy");

          // 3) TUI bare `$shared-check` blocks with candidate `$alpha-kit/shared-check, $beta-kit/shared-check`
          const tuiNotes: Array<{ msg: string; level: string }> = [];
          let restoredText = "";
          const tuiCtx: any = {
            mode: "tui",
            hasUI: true,
            cwd: tmpRoot,
            ui: {
              addAutocompleteProvider: () => undefined,
              onTerminalInput: () => () => undefined,
              setWidget: () => undefined,
              setStatus: () => undefined,
              setEditorText: (t: string) => {
                restoredText = t;
              },
              notify: (msg: string, level: string) => tuiNotes.push({ msg, level }),
            },
            sessionManager: { buildSessionContext: () => ({ messages: [] }) },
          };
          const ambigTui = await inputFn(
            { type: "input", text: "Run $shared-check", source: "interactive" },
            tuiCtx,
          );
          expect(ambigTui).toEqual({ action: "handled" });
          expect(restoredText).toBe("Run $shared-check");
          expect(tuiNotes.at(-1)?.msg).toContain("$alpha-kit/shared-check");
          expect(tuiNotes.at(-1)?.msg).toContain("$beta-kit/shared-check");

          // 4) Non-TUI (`rpc`) ambiguous `$shared-check` & `$alpha-kit/missing-sub` emit actionable diagnostics without UI calls
          let rpcUiCalls = 0;
          const rpcCtx: any = {
            mode: "rpc",
            hasUI: true,
            cwd: tmpRoot,
            ui: {
              notify: () => {
                rpcUiCalls++;
              },
              setWidget: () => {
                rpcUiCalls++;
              },
              setStatus: () => undefined,
            },
            sessionManager: { buildSessionContext: () => ({ messages: [] }) },
          };
          const prevQuiet = process.env.NTN_SKILLS_QUIET;
          process.env.NTN_SKILLS_QUIET = "1";
          try {
            const rpcIn = await inputFn(
              {
                type: "input",
                text: "Try $shared-check and $alpha-kit/missing-sub",
                source: "rpc",
              },
              rpcCtx,
            );
            expect(rpcIn).toEqual({ action: "continue" });
            const rpcDiag = await beforeStartFn(
              { prompt: "Try $shared-check and $alpha-kit/missing-sub" },
              rpcCtx,
            );
            expect(rpcUiCalls).toBe(0);
            expect(rpcDiag?.message?.display).toBe(false);
            expect(rpcDiag?.message?.content).toContain("<skill-resolution-diagnostic");
            expect(rpcDiag?.message?.content).toContain("$alpha-kit/shared-check");
            expect(rpcDiag?.message?.content).toContain("$beta-kit/shared-check");
            expect(rpcDiag?.message?.content).toContain("not found under source 'alpha-kit'");
          } finally {
            if (prevQuiet === undefined) Reflect.deleteProperty(process.env, "NTN_SKILLS_QUIET");
            else process.env.NTN_SKILLS_QUIET = prevQuiet;
          }

          // 5) Offline fallback: fault Notion completely offline, yet `$team-vault/vault-deploy` AND unique `$vault-deploy` still load from catalog.json/store/!
          twin.enqueueFault({
            mode: { kind: "http", status: 503, message: "Offline airplane mode" },
            count: 100,
          });
          await inputFn(
            { type: "input", text: "Deploy via $team-vault/vault-deploy", source: "interactive" },
            tuiCtx,
          );
          const offlineScoped = await beforeStartFn(
            { prompt: "Deploy via $team-vault/vault-deploy" },
            tuiCtx,
          );
          expect(offlineScoped?.message?.content).toContain("# Vault Deploy Offline Body");
          expect(offlineScoped?.message?.content).not.toContain("Read-only snapshot");

          await inputFn(
            { type: "input", text: "Or bare unique $vault-deploy", source: "interactive" },
            tuiCtx,
          );
          const offlineBare = await beforeStartFn(
            { prompt: "Or bare unique $vault-deploy" },
            tuiCtx,
          );
          expect(offlineBare?.message?.content).toContain("# Vault Deploy Offline Body");

          // 6) `/skills` status surfaces localPending (unmanagedNewSkills, collidingExportDirs, danglingLinks) & duplicate warnings offline!
          tuiNotes.length = 0;
          await skillsCmd.handler("", tuiCtx);
          const statusNote = tuiNotes.at(-1)!;
          expect(statusNote.level).toBe("warning");
          expect(statusNote.msg).toContain("Duplicate active skill 'shared-check'");
          expect(statusNote.msg).toContain(
            "localPending.unmanagedNewSkills (1): unmanaged-local-draft",
          );
          expect(statusNote.msg).toContain("localPending.collidingExportDirs (1): native-exp");
          expect(statusNote.msg).toContain("--overwrite --adopt");
          expect(statusNote.msg).toContain(
            "localPending.shadowingExportDirs (1) [name_shadowing]: acme-shared-shadow",
          );
          expect(statusNote.msg).toContain("localPending.danglingLinks (1): dangling-ext");
        } finally {
          if (prevHome === undefined) Reflect.deleteProperty(process.env, "NTN_SKILLS_HOME");
          else process.env.NTN_SKILLS_HOME = prevHome;
          if (prevCfg === undefined) Reflect.deleteProperty(process.env, "NTN_SKILLS_CONFIG");
          else process.env.NTN_SKILLS_CONFIG = prevCfg;
        }
      });
    } finally {
      await removeInternalCachePath(tmpRoot).catch(() => undefined);
      await cleanupSandboxTrashBucket(tmpRoot);
    }
  });
  test("15. [P1-B9] $native/<slug> scoped resolution & non-TUI ($ordinary_var) zero blocking sync / zero diagnostic noise", async () => {
    let syncCalls = 0;
    const nativeEntry = makeSampleEntry({
      skillId: "22222222-3333-4444-5555-666666666666",
      name: "local-draft",
      originSourceId: null,
      originRepoUrl: null,
      originRef: null,
      originPinnedCommit: null,
      sourcePath: "",
      effectiveRev: "rev-native-1",
    });
    const runner: PrefetchRunner = {
      load: async (name) => ({
        entry: nativeEntry,
        storeDir: "/store/native",
        skillMarkdownPath: "/store/native/SKILL.md",
        skillMarkdown: `# Loaded ${name}`,
        requiresPaths: {},
      }),
      syncIncremental: async (immediate) => {
        if (immediate) syncCalls++;
      },
      readCatalogEntries: async () => ({
        updatedAt: "2026-12-08T00:00:00.000Z",
        catalogEntries: [nativeEntry],
        localSkillDirs: new Map(),
      }),
    };

    const harness = makeMockPiHarness();
    registerNtnSkillsExtension(harness.pi, runner);
    const inputFn = harness.handlers.get("input")![0]!;
    const beforeStartFn = harness.handlers.get("before_agent_start")![0]!;
    const rpcCtx: any = {
      mode: "rpc",
      hasUI: false,
      cwd: "/tmp",
      ui: {
        notify: () => undefined,
        setWidget: () => undefined,
        setStatus: () => undefined,
      },
      sessionManager: { buildSessionContext: () => ({ messages: [] }) },
    };

    // 1) Ordinary unknown bare `$foo` / `$HOME_VAR` in non-TUI RPC mode does NOT block on syncIncremental and emits NO diagnostic
    await inputFn(
      { type: "input", text: "Check $unknown_shell_var and $another_var", source: "rpc" },
      rpcCtx,
    );
    const ignoredOut = await beforeStartFn(
      { prompt: "Check $unknown_shell_var and $another_var" },
      rpcCtx,
    );
    expect(syncCalls).toBe(0);
    expect(ignoredOut).toBeUndefined();

    // 2) Scoped `$native/local-draft` resolves the native skill, and `$native` resolves the native source group!
    await inputFn({ type: "input", text: "Use $native/local-draft", source: "rpc" }, rpcCtx);
    const nativeLoaded = await beforeStartFn({ prompt: "Use $native/local-draft" }, rpcCtx);
    expect(nativeLoaded?.message?.content).toContain("# Loaded");

    // 3) Explicit scoped `$native/missing-skill` under known `native` group DOES sync once and emit diagnostic
    const prevQuiet = process.env.NTN_SKILLS_QUIET;
    process.env.NTN_SKILLS_QUIET = "1";
    try {
      await inputFn({ type: "input", text: "Try $native/missing-skill", source: "rpc" }, rpcCtx);
      const nativeDiag = await beforeStartFn({ prompt: "Try $native/missing-skill" }, rpcCtx);
      expect(syncCalls).toBe(1);
      expect(nativeDiag?.message?.content).toContain("<skill-resolution-diagnostic");
      expect(nativeDiag?.message?.content).toContain("not found under source 'native'");
    } finally {
      if (prevQuiet === undefined) Reflect.deleteProperty(process.env, "NTN_SKILLS_QUIET");
      else process.env.NTN_SKILLS_QUIET = prevQuiet;
    }
  });

  test("17. Project-local <cwd>/.agents/skills discovery before <cwd>/.pi/skills and $skill prompt resolution", async () => {
    const tmpRoot = await fsp.mkdtemp(nodePath.join(os.tmpdir(), "ntn-pi-cwd-agents-"));
    const homeRoot = nodePath.join(tmpRoot, "user-home");
    const ntnHome = nodePath.join(tmpRoot, "ntn-home");
    const cfgPath = nodePath.join(tmpRoot, "config", "config.json");
    const exportDir = nodePath.join(homeRoot, ".agents", "skills");
    const repoCwd = nodePath.join(tmpRoot, "repo-cwd");

    try {
      const twin = new WireNotionTransportTwin();
      twin.seedRootPage(TEST_LIBRARY_ID);
      const fakeUpstream = new FakeUpstreamBackend();
      const layer = twin.makeCoreWireLayer({
        homeDir: ntnHome,
        configPath: cfgPath,
        notionToken: "ntn_pi_cwd_agents_token",
        fakeUpstream,
      });
      await Effect.runPromise(
        initLibraryCommand({
          rootPageId: TEST_LIBRARY_ID,
          exportDirs: [exportDir],
          profiles: ["default"],
        }).pipe(Effect.provide(layer)),
      );

      // Global ~/.agents/skills/shared-local vs repo <cwd>/.agents/skills/{verify-local-companion, shared-local, pi-override} vs <cwd>/.pi/skills/pi-override
      await fsp.mkdir(nodePath.join(exportDir, "shared-local"), { recursive: true });
      await fsp.writeFile(
        nodePath.join(exportDir, "shared-local", "SKILL.md"),
        '---\nname: "shared-local"\ndescription: "Global home copy"\n---\n# Global Shared Local\n',
        "utf8",
      );
      await fsp.mkdir(nodePath.join(repoCwd, ".agents", "skills", "verify-local-companion"), {
        recursive: true,
      });
      await fsp.writeFile(
        nodePath.join(repoCwd, ".agents", "skills", "verify-local-companion", "SKILL.md"),
        '---\nname: "verify-local-companion"\ndescription: "Repo companion verification skill"\n---\n# Repo Companion Verification\n',
        "utf8",
      );
      await fsp.mkdir(nodePath.join(repoCwd, ".agents", "skills", "shared-local"), {
        recursive: true,
      });
      await fsp.writeFile(
        nodePath.join(repoCwd, ".agents", "skills", "shared-local", "SKILL.md"),
        '---\nname: "shared-local"\ndescription: "Repo cwd .agents override"\n---\n# Repo Cwd Agents Shared Local\n',
        "utf8",
      );
      await fsp.mkdir(nodePath.join(repoCwd, ".agents", "skills", "pi-override"), {
        recursive: true,
      });
      await fsp.writeFile(
        nodePath.join(repoCwd, ".agents", "skills", "pi-override", "SKILL.md"),
        '---\nname: "pi-override"\ndescription: "Agents fallback"\n---\n# From Cwd Dot Agents\n',
        "utf8",
      );
      await fsp.mkdir(nodePath.join(repoCwd, ".pi", "skills", "pi-override"), {
        recursive: true,
      });
      await fsp.writeFile(
        nodePath.join(repoCwd, ".pi", "skills", "pi-override", "SKILL.md"),
        '---\nname: "pi-override"\ndescription: "Pi specific override"\n---\n# From Cwd Dot Pi\n',
        "utf8",
      );

      const prevHome = process.env.HOME;
      const prevNtnHome = process.env.NTN_SKILLS_HOME;
      const prevCfg = process.env.NTN_SKILLS_CONFIG;
      await withProcessEnvLock(async () => {
        process.env.HOME = homeRoot;
        process.env.NTN_SKILLS_HOME = ntnHome;
        process.env.NTN_SKILLS_CONFIG = cfgPath;
        try {
          const harness = makeMockPiHarness();
          registerNtnSkillsExtension(harness.pi, undefined, layer);
          const inputFn = harness.handlers.get("input")![0]!;
          const beforeStartFn = harness.handlers.get("before_agent_start")![0]!;
          const ctx: any = {
            mode: "rpc",
            hasUI: false,
            cwd: repoCwd,
            ui: {
              notify: () => undefined,
              setWidget: () => undefined,
              setStatus: () => undefined,
            },
            sessionManager: { buildSessionContext: () => ({ messages: [] }) },
          };
          const prompt = "Execute $verify-local-companion with $shared-local and $pi-override";
          await inputFn({ type: "input", text: prompt, source: "rpc" }, ctx);
          const out = await beforeStartFn({ prompt }, ctx);
          const injected = String(out?.message?.content ?? "");
          expect(injected).toContain("# Repo Companion Verification");
          expect(injected).toContain("# Repo Cwd Agents Shared Local");
          expect(injected).not.toContain("# Global Shared Local");
          expect(injected).toContain("# From Cwd Dot Pi");
          expect(injected).not.toContain("# From Cwd Dot Agents");

          // Boundary 1: When ctx.cwd aliases $HOME, <cwd>/.agents/skills MUST NOT invert ~/.pi/agent/skills priority
          // nor hijack exported ~/.agents/skills catalog skills (preserving Requires: & catalog identity)
          const depSeedDir = nodePath.join(tmpRoot, "seed-dep");
          const mainSeedDir = nodePath.join(tmpRoot, "seed-main");
          await fsp.mkdir(depSeedDir, { recursive: true });
          await fsp.mkdir(mainSeedDir, { recursive: true });
          await fsp.writeFile(
            nodePath.join(depSeedDir, "SKILL.md"),
            '---\nname: "home-req-dep"\ndescription: "Dependency"\n---\n# Home Req Dep\n',
            "utf8",
          );
          await fsp.writeFile(
            nodePath.join(mainSeedDir, "SKILL.md"),
            '---\nname: "home-exported-cat"\ndescription: "Exported catalog skill"\n---\n# Home Exported Catalog\n',
            "utf8",
          );
          await Effect.runPromise(
            createNewSkillCommand({
              dir: depSeedDir,
              visibility: "discoverable",
              adopt: false,
            }).pipe(Effect.provide(layer)),
          );
          await Effect.runPromise(
            createNewSkillCommand({
              dir: mainSeedDir,
              visibility: "always",
              adopt: false,
            }).pipe(Effect.provide(layer)),
          );
          await Effect.runPromise(
            setSkillMetaCommand({
              name: "home-exported-cat",
              requireNames: ["home-req-dep"],
            }).pipe(Effect.provide(layer)),
          );
          await Effect.runPromise(syncCommand({ full: true }).pipe(Effect.provide(layer)));
          expect(
            (await fsp.lstat(nodePath.join(exportDir, "home-exported-cat"))).isSymbolicLink(),
          ).toBe(true);

          await fsp.mkdir(nodePath.join(homeRoot, ".pi", "agent", "skills", "shared-local"), {
            recursive: true,
          });
          await fsp.writeFile(
            nodePath.join(homeRoot, ".pi", "agent", "skills", "shared-local", "SKILL.md"),
            '---\nname: "shared-local"\ndescription: "User pi agent override"\n---\n# Home Pi Agent Override\n',
            "utf8",
          );

          const homeCtx: any = {
            ...ctx,
            cwd: homeRoot,
            sessionManager: { buildSessionContext: () => ({ messages: [] }) },
          };
          const homePrompt = "Run $shared-local and $home-exported-cat from HOME";
          await inputFn({ type: "input", text: homePrompt, source: "rpc" }, homeCtx);
          const homeOut = await beforeStartFn({ prompt: homePrompt }, homeCtx);
          const homeInjected = String(homeOut?.message?.content ?? "");
          expect(homeInjected).toContain("# Home Pi Agent Override");
          expect(homeInjected).not.toContain("# Global Shared Local");
          expect(homeInjected).toContain("# Home Exported Catalog");
          expect(homeInjected).toContain("Requires: home-req-dep=");

          // Boundary 2: Managed export projection inside <cwd>/.agents/skills yields to catalog resolution
          const expTarget = await fsp.realpath(nodePath.join(exportDir, "home-exported-cat"));
          await fsp.symlink(
            expTarget,
            nodePath.join(repoCwd, ".agents", "skills", "home-exported-cat"),
          );
          const repoManagedCtx: any = {
            ...ctx,
            cwd: repoCwd,
            sessionManager: { buildSessionContext: () => ({ messages: [] }) },
          };
          const repoManagedPrompt = "Check $home-exported-cat in repo with managed symlink";
          await inputFn({ type: "input", text: repoManagedPrompt, source: "rpc" }, repoManagedCtx);
          const repoManagedOut = await beforeStartFn({ prompt: repoManagedPrompt }, repoManagedCtx);
          const repoManagedInjected = String(repoManagedOut?.message?.content ?? "");
          expect(repoManagedInjected).toContain("Requires: home-req-dep=");
        } finally {
          if (prevHome === undefined) Reflect.deleteProperty(process.env, "HOME");
          else process.env.HOME = prevHome;
          if (prevNtnHome === undefined) Reflect.deleteProperty(process.env, "NTN_SKILLS_HOME");
          else process.env.NTN_SKILLS_HOME = prevNtnHome;
          if (prevCfg === undefined) Reflect.deleteProperty(process.env, "NTN_SKILLS_CONFIG");
          else process.env.NTN_SKILLS_CONFIG = prevCfg;
        }
      });
    } finally {
      await removeInternalCachePath(tmpRoot);
      await cleanupSandboxTrashBucket(tmpRoot);
    }
  });
  test("15. structured systemPromptOptions preserves mcp_servers and codemode sections across extension orders without forcing flat systemPrompt", async () => {
    const entry = makeSampleEntry({
      name: "alpha-helper",
      description: "Generic helper skill",
    });
    const runner: PrefetchRunner = {
      load: async (name) => ({
        entry: { ...entry, name },
        storeDir: "/store/alpha-helper",
        skillMarkdownPath: "/store/alpha-helper/SKILL.md",
        skillMarkdown: "# Alpha Helper Guide",
        requiresPaths: {},
      }),
      syncIncremental: async () => undefined,
      readCatalogEntries: async () => ({
        updatedAt: "2026-12-10T00:00:00.000Z",
        catalogEntries: [entry],
        localSkillDirs: new Map(),
      }),
    };

    const harness = makeMockPiHarness();
    registerNtnSkillsExtension(harness.pi, runner);
    const inputFn = harness.handlers.get("input")![0]!;
    const ntnBeforeStart = harness.handlers.get("before_agent_start")![0]!;

    const ctx: any = {
      mode: "rpc",
      hasUI: false,
      cwd: "/tmp/generic-workspace",
      ui: {
        addAutocompleteProvider: () => undefined,
        onTerminalInput: () => () => undefined,
        setStatus: () => undefined,
        notify: () => undefined,
      },
      sessionManager: { buildSessionContext: () => ({ messages: [] }) },
    };

    type SimOptions = {
      skills: Array<{ name?: string; description?: string; filePath?: string }>;
      sections: Record<string, string>;
      forceSystemPrompt?: string;
    };

    function renderSimulatedPrompt(opts: SimOptions): string {
      if (opts.forceSystemPrompt !== undefined) {
        return opts.forceSystemPrompt;
      }
      const parts = ["You are a coding assistant."];
      if (opts.skills.length > 0) {
        const items = opts.skills.map((s) => `  <skill><name>${s.name}</name></skill>`).join("\n");
        parts.push(`<skills>\n<available_skills>\n${items}\n</available_skills>\n</skills>`);
      }
      for (const [secName, secContent] of Object.entries(opts.sections)) {
        parts.push(`<${secName}>\n${secContent}\n</${secName}>`);
      }
      return parts.join("\n\n");
    }

    async function runPipeline(
      order: ReadonlyArray<(ev: any, c: any) => Promise<any> | any>,
      initialOpts: SimOptions,
      prompt = "Inspect repository status",
    ) {
      let getterReads = 0;
      const messages: any[] = [];
      for (const handler of order) {
        const ev: any = {
          prompt,
          systemPromptOptions: initialOpts,
          get systemPrompt() {
            getterReads++;
            return renderSimulatedPrompt(initialOpts);
          },
        };
        const res = await handler(ev, ctx);
        if (res?.message) messages.push(res.message);
        if (res?.systemPrompt !== undefined) {
          initialOpts.forceSystemPrompt = res.systemPrompt;
        }
      }
      return {
        getterReads,
        messages,
        finalOptions: initialOpts,
        finalPrompt: renderSimulatedPrompt(initialOpts),
      };
    }

    const codemodeBeforeStart = (ev: any) => {
      ev.systemPromptOptions.sections.codemode =
        "Namespaces: mcp__hub (remote router), mcp__docs (documentation index)";
      return undefined;
    };
    const mcpBeforeStart = (ev: any) => {
      ev.systemPromptOptions.sections.mcp_servers =
        "- mcp__hub: issue tracker and workspace tools (codemode)\n- mcp__docs: reference search (codemode)";
      return undefined;
    };

    // 1) Registration order A: ntn-skills -> codemode -> mcp
    const orderA = await runPipeline([ntnBeforeStart, codemodeBeforeStart, mcpBeforeStart], {
      skills: [
        { name: "skill-catalog", description: "Generated router" },
        { name: "alpha-helper", description: "Helper" },
      ],
      sections: {},
    });
    expect(orderA.getterReads).toBe(0);
    expect(orderA.finalOptions.forceSystemPrompt).toBeUndefined();
    expect(orderA.finalOptions.skills.map((s) => s.name)).toEqual(["alpha-helper"]);
    expect(orderA.finalPrompt).not.toContain("skill-catalog");
    expect(orderA.finalPrompt).toContain("<name>alpha-helper</name>");
    expect(orderA.finalPrompt).toContain("<mcp_servers>");
    expect(orderA.finalPrompt).toContain("mcp__hub");
    expect(orderA.finalPrompt).toContain("<codemode>");
    expect(orderA.finalPrompt).toContain("mcp__docs");

    // 2) Registration order B: codemode -> mcp -> ntn-skills
    const orderB = await runPipeline([codemodeBeforeStart, mcpBeforeStart, ntnBeforeStart], {
      skills: [
        { name: "alpha-helper", description: "Helper" },
        { name: "skill-catalog", description: "Generated router" },
      ],
      sections: {},
    });
    expect(orderB.getterReads).toBe(0);
    expect(orderB.finalOptions.forceSystemPrompt).toBeUndefined();
    expect(orderB.finalOptions.skills.map((s) => s.name)).toEqual(["alpha-helper"]);
    expect(orderB.finalPrompt).toContain("<mcp_servers>");
    expect(orderB.finalPrompt).toContain("<codemode>");
    expect(orderB.finalPrompt).not.toContain("skill-catalog");

    // 3) Coexistence with $skill custom message injection without overwriting systemPrompt
    const dollarPrompt = "Run $alpha-helper check";
    await inputFn({ type: "input", text: dollarPrompt, source: "rpc" }, ctx);
    const withInjection = await runPipeline(
      [codemodeBeforeStart, mcpBeforeStart, ntnBeforeStart],
      {
        skills: [
          { name: "skill-catalog", description: "Generated router" },
          { name: "alpha-helper", description: "Helper" },
        ],
        sections: {},
      },
      dollarPrompt,
    );
    expect(withInjection.getterReads).toBe(0);
    expect(withInjection.finalOptions.forceSystemPrompt).toBeUndefined();
    expect(withInjection.messages.length).toBe(1);
    expect(String(withInjection.messages[0]?.content ?? "")).toContain("# Alpha Helper Guide");
    expect(withInjection.finalPrompt).toContain("<mcp_servers>");
    expect(withInjection.finalPrompt).toContain("<codemode>");

    // 4) Sole skill-catalog entry filters skills in place to empty array and omits <skills>
    const soleCatalog = await runPipeline([ntnBeforeStart, codemodeBeforeStart, mcpBeforeStart], {
      skills: [{ name: "skill-catalog", description: "Generated router" }],
      sections: {},
    });
    expect(soleCatalog.getterReads).toBe(0);
    expect(soleCatalog.finalOptions.skills).toEqual([]);
    expect(soleCatalog.finalPrompt).not.toContain("<skills>");
    expect(soleCatalog.finalPrompt).toContain("<mcp_servers>");
    expect(soleCatalog.finalPrompt).toContain("<codemode>");

    // 5) Preceding extension set forceSystemPrompt explicitly -> stripped in place without reading getter
    const forcedPromptInput = [
      "Custom forced header",
      "<skills>",
      "<available_skills>",
      "  <skill>",
      "    <name>skill-catalog</name>",
      "    <description>Index</description>",
      "  </skill>",
      "  <skill>",
      "    <name>alpha-helper</name>",
      "    <description>Helper</description>",
      "  </skill>",
      "</available_skills>",
      "</skills>",
    ].join("\n");
    const forcedRun = await runPipeline([ntnBeforeStart], {
      skills: [{ name: "skill-catalog" }, { name: "alpha-helper" }],
      sections: {},
      forceSystemPrompt: forcedPromptInput,
    });
    expect(forcedRun.getterReads).toBe(0);
    expect(forcedRun.finalOptions.skills.map((s) => s.name)).toEqual(["alpha-helper"]);
    expect(forcedRun.finalOptions.forceSystemPrompt).not.toContain("skill-catalog");
    expect(forcedRun.finalOptions.forceSystemPrompt).toContain("<name>alpha-helper</name>");
  });

  test("23. skill_load tool renderers & shaded boxes enforce strict terminal width bounds across 151-col store paths, expanded Markdown, RGI emojis, streaming args, and ultra-narrow widths", () => {
    const theme = makePureAnsiTheme();
    const home = process.env.HOME?.trim() || os.homedir();
    // Content-addressed store path whose `~/...` display form is 151 columns (152 with outer Box padX=1),
    // reproducing the exact overflow geometry on a 144-column terminal.
    const longStoreDir = nodePath.join(
      home,
      ".local/share/ntn-skills/store/00000000/11111111-2222-3333-4444-555555555555/285066f26eb996a072d20af9db385cced45a12824190769ff453525d36379936",
    );
    const rawShortPath =
      "~/.local/share/ntn-skills/store/00000000/11111111-2222-3333-4444-555555555555/285066f26eb996a072d20af9db385cced45a12824190769ff453525d36379936/SKILL.md";
    expect(visibleCellWidth(rawShortPath)).toBe(151);

    const richMarkdown = [
      "# Browser Automation Guide ✅",
      `- ⚡ Long reference line: ${"https://example.com/documentation/segment/".repeat(6)}`,
      `- 👨‍💻 CJK & RGI emoji mixed line: ${"终端宽度硬边界校验通过✅⚡⚠️⭐".repeat(10)}`,
      "Plain\tTabbed\tRow\x1b]8;;https://example.com\x07OSC8Link\x1b]8;;\x07",
    ].join("\n");

    // Verify RGI emojis (U+2705 ✅, U+26A1 ⚡, ZWJ 👨‍💻, regional flags) and tabs match pi-tui cell width rules
    expect(visibleCellWidth("✅")).toBe(2);
    expect(visibleCellWidth("⚡")).toBe(2);
    expect(visibleCellWidth("⭐")).toBe(2);
    expect(visibleCellWidth("👨‍💻")).toBe(2);
    expect(visibleCellWidth("🇺🇸")).toBe(2);
    expect(visibleCellWidth("\t")).toBe(3);
    expect(visibleCellWidth("\x1b]8;;https://example.com\x07link\x1b]8;;\x07")).toBe(4);
    // Non-SGR / cursor-visibility CSI (`\x1b[?25l`) and unterminated CSI (`\x1b[31`) must match pi-tui lexical rules
    expect(visibleCellWidth("\x1b[?25l")).toBe(5);
    expect(visibleCellWidth("prefix \x1b[31 tail")).toBe(15);

    // Simulate Pi's outer ToolExecutionComponent `Box(paddingX=1)`: terminalWidth -> contentWidth = terminalWidth - 2
    for (const termWidth of [4, 10, 12, 24, 60, 80, 120, 144, 151, 152, 160]) {
      const contentWidth = Math.max(1, termWidth - 2);

      // 1) Collapsed & expanded `renderCall` (including streaming undefined args & custom keyText)
      for (const callArgs of [
        undefined,
        {},
        { name: "ego-browser" },
        { name: "radar-daily", files: ["references/stream-intel.md"] },
        {
          name: "radar-daily",
          files: ["references/stream-intel.md", "references/stream-design.md"],
        },
        { name: "bad\x1b[?25l\x08name" },
        { name: "long-upstream-source-namespace/very-long-skill-identifier-for-narrow-pane-check" },
      ]) {
        for (const expanded of [false, true]) {
          const callLines = skillLoadToolRenderers
            .renderCall(callArgs as { name: string }, theme as any, {
              expanded,
              keyText: () => "alt+o",
            })
            .render(contentWidth);
          expect(callLines.length).toBe(1);
          for (const l of callLines) {
            expect(visibleCellWidth(l)).toBeLessThanOrEqual(contentWidth);
            // Outer Box adds 1-col leftPad; total must never exceed termWidth
            expect(1 + visibleCellWidth(l)).toBeLessThanOrEqual(termWidth);
            // Never emit full SGR reset `\x1b[0m` inside Box children (preserves outer Box background)
            expect(l).not.toContain("\x1b[0m");
            expect(l).not.toContain("\x08");
          }
        }
      }

      // 2) Collapsed `renderResult` with 151-col storeDir
      const collapsedResLines = skillLoadToolRenderers
        .renderResult(
          { content: [{ type: "text", text: richMarkdown }], details: { storeDir: longStoreDir } },
          { expanded: false },
          theme as any,
        )
        .render(contentWidth);
      expect(collapsedResLines.length).toBe(1);
      expect(visibleCellWidth(collapsedResLines[0]!)).toBeLessThanOrEqual(contentWidth);
      expect(1 + visibleCellWidth(collapsedResLines[0]!)).toBeLessThanOrEqual(termWidth);
      if (contentWidth >= 24) {
        expect(collapsedResLines[0]!).toContain("SKILL.md");
      }

      // 3) Expanded `renderResult` with long URLs, CJK, tabs, OSC-8, and RGI emojis
      const expandedResLines = skillLoadToolRenderers
        .renderResult(
          { content: [{ type: "text", text: richMarkdown }], details: { storeDir: longStoreDir } },
          { expanded: true },
          theme as any,
        )
        .render(contentWidth);
      expect(expandedResLines.length).toBeGreaterThan(3);
      for (const l of expandedResLines) {
        expect(visibleCellWidth(l)).toBeLessThanOrEqual(contentWidth);
        expect(1 + visibleCellWidth(l)).toBeLessThanOrEqual(termWidth);
      }

      // 4) Error `renderResult` (no storeDir) renders bounded preview instead of swallowing error text
      const errText = [
        "Skill 'missing-skill' not found in active catalog or inactive profiles.",
        "Hint line 2 with extra detail that wraps cleanly on narrow terminals.",
        "Hint line 3",
        "Hint line 4",
        "Hint line 5",
      ].join("\n");
      const errCollapsed = skillLoadToolRenderers
        .renderResult(
          { content: [{ type: "text", text: errText }] },
          { expanded: false },
          theme as any,
          { isError: true },
        )
        .render(contentWidth);
      expect(errCollapsed.length).toBeGreaterThan(0);
      expect(errCollapsed.length).toBeLessThanOrEqual(4);
      for (const l of errCollapsed) {
        expect(visibleCellWidth(l)).toBeLessThanOrEqual(contentWidth);
      }
    }

    // 5) `renderLoadedSkillBox` & `renderPendingSkillBox` respect exact `width` even for `width < 12` and RGI emojis
    for (const w of [1, 2, 5, 8, 10, 12, 40, 60, 80, 144]) {
      for (const expanded of [false, true]) {
        const boxLines = renderLoadedSkillBox(
          {
            content: richMarkdown,
            details: {
              entries: [{ name: "ego-browser", filePath: `${longStoreDir}/SKILL.md` }],
            },
          },
          { expanded, outputPad: 1 },
          theme as any,
        ).render(w);
        for (const row of boxLines) {
          expect(visibleCellWidth(row)).toBe(w);
        }
      }
      const pendingLines = renderPendingSkillBox("ego-browser", "fetching…", theme as any).render(
        w,
      );
      for (const row of pendingLines) {
        expect(visibleCellWidth(row)).toBe(w);
      }
    }

    // 6) Edge bounds: width <= 0 returns empty array cleanly
    expect(skillLoadToolRenderers.renderCall({ name: "x" }, theme as any).render(0)).toEqual([]);
    expect(
      skillLoadToolRenderers
        .renderResult(
          { content: [], details: { storeDir: longStoreDir } },
          { expanded: false },
          theme as any,
        )
        .render(0),
    ).toEqual([]);
    expect(middleEllipsisPath(rawShortPath, 0)).toBe("");

    // 7) Truncating an active OSC-8 hyperlink closes `\x1b]8;;\x07` cleanly before ellipsis
    const osc8BoxLines = renderLoadedSkillBox(
      {
        content: "ok",
        details: {
          entries: [{ name: "very-long-osc8-hyperlink-skill-name", filePath: "" }],
        },
      },
      { expanded: false, outputPad: 1 },
      {
        fg: (tok: string, s: string) =>
          tok === "customMessageText"
            ? `\x1b]8;;https://example.com/very-long\x07\x1b[36m${s}\x1b[39m\x1b]8;;\x07`
            : `\x1b[36m${s}\x1b[39m`,
        bg: (_tok: string, s: string) => `\x1b[48;5;22m${s}\x1b[49m`,
        bold: (s: string) => `\x1b[1m${s}\x1b[22m`,
      } as any,
    ).render(20);
    expect(osc8BoxLines[1]!).toContain(
      "\x1b]8;;\x07\x1b[22m\x1b[23m\x1b[24m\x1b[27m\x1b[29m\x1b[39m…",
    );
    expect(visibleCellWidth(osc8BoxLines[1]!)).toBe(20);
  });

  test("15. Pi read tool renderer resolves store/<lib8>/<skillId>/<effectiveRev>/SKILL.md hashes to skill names while keeping Requires revision-pinned", async () => {
    await withProcessEnvLock(async () => {
      const tmpRoot = await fsp.mkdtemp(nodePath.join(os.tmpdir(), "ntn-pi-read-label-"));
      const homeDir = nodePath.join(tmpRoot, "home");
      const exportDir = nodePath.join(tmpRoot, "export-agents");
      const configPath = nodePath.join(tmpRoot, "config.json");
      const prevHome = process.env.HOME;
      const prevNtnHome = process.env.NTN_SKILLS_HOME;
      const prevCfg = process.env.NTN_SKILLS_CONFIG;
      try {
        process.env.HOME = tmpRoot;
        process.env.NTN_SKILLS_HOME = homeDir;
        process.env.NTN_SKILLS_CONFIG = configPath;

        const twin = new WireNotionTransportTwin();
        twin.seedRootPage(TEST_LIBRARY_ID);
        const layer = twin.makeCoreWireLayer({
          homeDir,
          configPath,
          fakeUpstream: new FakeUpstreamBackend(),
        });
        const run = <A, E>(eff: Effect.Effect<A, E, any>) =>
          Effect.runPromise(eff.pipe(Effect.provide(layer)));

        await run(initLibraryCommand({ rootPageId: TEST_LIBRARY_ID, exportDirs: [exportDir] }));

        const depSeed = nodePath.join(tmpRoot, "seed-storage-gateway");
        const appSeed = nodePath.join(tmpRoot, "seed-cloud-backup");
        await fsp.mkdir(depSeed, { recursive: true });
        await fsp.mkdir(appSeed, { recursive: true });
        await fsp.writeFile(
          nodePath.join(depSeed, "SKILL.md"),
          '---\nname: "storage-gateway"\ndescription: "Storage gateway primitive"\n---\n# Storage Gateway\n',
          "utf8",
        );
        await fsp.writeFile(
          nodePath.join(appSeed, "SKILL.md"),
          '---\nname: "cloud-backup"\ndescription: "Encrypted archive layer"\n---\n# Cloud Backup\n',
          "utf8",
        );
        await run(
          createNewSkillCommand({
            dir: depSeed,
            visibility: "discoverable",
            scenes: ["ops"],
            adopt: false,
          }),
        );
        await run(
          createNewSkillCommand({
            dir: appSeed,
            visibility: "discoverable",
            scenes: ["ops"],
            adopt: false,
          }),
        );
        await run(
          setSkillMetaCommand({
            names: ["cloud-backup"],
            requireNames: ["storage-gateway"],
          }),
        );
        await run(syncCommand({ full: true, dedupeWindowMs: 0 }));

        const harness = makeMockPiHarness();
        registerNtnSkillsExtension(harness.pi, undefined, layer);
        expect(harness.toolRenderers.length).toBe(1);

        // 1) skill_load keeps <skill path> and Requires pinned to immutable store/<lib8>/<skillId>/<rev>
        const loadTool = harness.tools.get("skill_load")!;
        const loadRes = await loadTool.execute("c1", { name: "cloud-backup" });
        const loadText = loadRes.content[0].text as string;
        const expectedByNameDep = nodePath.join(homeDir, "by-name", "storage-gateway");
        expect(loadRes.details.storeDir).toContain(nodePath.join(homeDir, "store"));
        expect(loadText).toContain(
          `<skill name="cloud-backup" path="${loadRes.details.displayDir}">`,
        );

        const depLoaded = await run(loadSkillCommand({ name: "storage-gateway" }));
        expect(loadText).toContain(`Requires: storage-gateway=${expectedByNameDep}`);
        const rawStoreSkillMd = depLoaded.skillMarkdownPath;
        expect(nodePath.basename(nodePath.dirname(rawStoreSkillMd))).toMatch(/^[0-9a-f]{64}$/);

        // 2) Simulate Pi 1.9.0 built-in `read` compact renderer (uses parent folder of SKILL.md when collapsed)
        const plainTheme: any = {
          fg: (_t: string, s: string) => s,
          bg: (_t: string, s: string) => s,
          bold: (s: string) => s,
        };
        const piBuiltinReadRenderers = {
          renderCall(rawArgs: any, _th: any, context: any) {
            const p = String(rawArgs?.file_path ?? rawArgs?.path ?? "");
            const resolved = p.startsWith("~/") ? nodePath.join(tmpRoot, p.slice(2)) : p;
            if (!context?.expanded && nodePath.basename(resolved) === "SKILL.md") {
              const label = nodePath.basename(nodePath.dirname(resolved));
              return {
                invalidate() {},
                render: () => [`[skill] ${label} (ctrl+o to expand)`],
              };
            }
            return {
              invalidate() {},
              render: () => [`read ${resolved}`],
            };
          },
        };
        const resolver = harness.toolRenderers[0]!;
        expect(resolver("bash", () => undefined)).toBeUndefined();
        const readWrapped = resolver("read", () => piBuiltinReadRenderers)!;

        // Live on-disk store/<lib8>/<skillId>/<64-hex-rev>/SKILL.md resolves to `[skill] storage-gateway`
        const collapsedLive = readWrapped.renderCall!({ path: rawStoreSkillMd }, plainTheme, {
          expanded: false,
          cwd: tmpRoot,
        }).render(120)[0]!;
        expect(collapsedLive).toBe("[skill] storage-gateway (ctrl+o to expand)");

        // Tilde-prefixed `~/...` and `file_path` parameter variant also resolve cleanly
        const tildeStorePath = `~/${nodePath.relative(tmpRoot, rawStoreSkillMd)}`;
        const collapsedTilde = readWrapped.renderCall!({ file_path: tildeStorePath }, plainTheme, {
          expanded: false,
          cwd: tmpRoot,
        }).render(120)[0]!;
        expect(collapsedTilde).toBe("[skill] storage-gateway (ctrl+o to expand)");

        // Expanded view (`ctrl+o`) preserves the true underlying store snapshot path untouched
        const expandedLive = readWrapped.renderCall!({ path: rawStoreSkillMd }, plainTheme, {
          expanded: true,
          cwd: tmpRoot,
        }).render(120)[0]!;
        expect(expandedLive).toBe(`read ${rawStoreSkillMd}`);

        // Historical `--resume` transcript referencing an older pruned effectiveRev not present on disk
        // still resolves `[skill] storage-gateway` via catalog skillId fallback!
        const prunedOldRevPath = nodePath.join(
          nodePath.dirname(nodePath.dirname(rawStoreSkillMd)),
          "deadbeef".repeat(8),
          "SKILL.md",
        );
        const collapsedPruned = readWrapped.renderCall!({ path: prunedOldRevPath }, plainTheme, {
          expanded: false,
          cwd: tmpRoot,
        }).render(120)[0]!;
        expect(collapsedPruned).toBe("[skill] storage-gateway (ctrl+o to expand)");

        // Cross-platform Windows backslash transcript resumed on POSIX also resolves cleanly
        const winStorePath = `C:\\Users\\alice\\AppData\\Local\\ntn-skills\\store\\${TEST_LIBRARY_ID.replace(/-/g, "").slice(0, 8)}\\${depLoaded.entry.skillId}\\${"ab12cd34".repeat(8)}\\SKILL.md`;
        const collapsedWin = readWrapped.renderCall!({ path: winStorePath }, plainTheme, {
          expanded: false,
          cwd: tmpRoot,
        }).render(120)[0]!;
        expect(collapsedWin).toBe("[skill] storage-gateway (ctrl+o to expand)");

        // Non-store SKILL.md and regular source files pass through untouched
        const unrelatedRepoStoreAlike = `/tmp/unrelated-project/store/${TEST_LIBRARY_ID.replace(/-/g, "").slice(0, 8)}/${depLoaded.entry.skillId}/${"deadbeef".repeat(8)}/SKILL.md`;
        const unrelatedStoreRead = readWrapped.renderCall!(
          { path: unrelatedRepoStoreAlike },
          plainTheme,
          { expanded: false, cwd: tmpRoot },
        ).render(120)[0]!;
        expect(unrelatedStoreRead).toBe(`[skill] ${"deadbeef".repeat(8)} (ctrl+o to expand)`);

        const normalSkillRead = readWrapped.renderCall!(
          { path: nodePath.join(expectedByNameDep, "SKILL.md") },
          plainTheme,
          { expanded: false, cwd: tmpRoot },
        ).render(120)[0]!;
        expect(normalSkillRead).toBe("[skill] storage-gateway (ctrl+o to expand)");

        const regularFileRead = readWrapped.renderCall!({ path: "/tmp/README.md" }, plainTheme, {
          expanded: false,
          cwd: tmpRoot,
        }).render(120)[0]!;
        expect(regularFileRead).toBe("read /tmp/README.md");
      } finally {
        if (prevHome === undefined) Reflect.deleteProperty(process.env, "HOME");
        else process.env.HOME = prevHome;
        if (prevNtnHome === undefined) Reflect.deleteProperty(process.env, "NTN_SKILLS_HOME");
        else process.env.NTN_SKILLS_HOME = prevNtnHome;
        if (prevCfg === undefined) Reflect.deleteProperty(process.env, "NTN_SKILLS_CONFIG");
        else process.env.NTN_SKILLS_CONFIG = prevCfg;
        await removeInternalCachePath(tmpRoot).catch(() => undefined);
        await cleanupSandboxTrashBucket(tmpRoot);
      }
    });
  });

  test("24. Wave 1B (AH-1686): unified local+Notion addressing ($skill, skill_load, skill_find), $skill/subpath, 4-tuple incremental <skill-file> dedup, read label rewrite & tool_call read-only guard", async () => {
    await withProcessEnvLock(async () => {
      const tmpRoot = await fsp.mkdtemp(nodePath.join(os.tmpdir(), "ntn-pi-wave1b-"));
      const homeDir = nodePath.join(tmpRoot, "home");
      const userHome = nodePath.join(tmpRoot, "user-home");
      const workspaceDir = nodePath.join(tmpRoot, "repo-workspace");
      const configPath = nodePath.join(tmpRoot, "config.json");
      const exportDir = nodePath.join(userHome, ".agents/skills");
      const copyExportDir = nodePath.join(tmpRoot, "export-copy");
      const writableCopyDir = nodePath.join(tmpRoot, "export-copy-writable");

      const prevHome = process.env.HOME;
      const prevNtnHome = process.env.NTN_SKILLS_HOME;
      const prevNtnCfg = process.env.NTN_SKILLS_CONFIG;
      process.env.HOME = userHome;
      process.env.NTN_SKILLS_HOME = homeDir;
      process.env.NTN_SKILLS_CONFIG = configPath;

      try {
        const twin = new WireNotionTransportTwin();
        twin.seedRootPage(TEST_LIBRARY_ID);
        const layer = twin.makeCoreWireLayer({
          homeDir,
          configPath,
          notionToken: "ntn_wave1b_tok",
          fakeUpstream: new FakeUpstreamBackend(),
        });
        const run = <A, E>(eff: Effect.Effect<A, E, any>) =>
          Effect.runPromise(eff.pipe(Effect.provide(layer)));

        await run(
          initLibraryCommand({
            rootPageId: TEST_LIBRARY_ID,
            exportDirs: [exportDir, `${copyExportDir}:copy`, `${writableCopyDir}:copy:writable`],
            profiles: ["default"],
          }),
        );

        // Seed Notion multi-file skill `notion-ops` + shadowed skill `shadow-skill`
        const notionOpsSrc = nodePath.join(tmpRoot, "src-notion-ops");
        await fsp.mkdir(nodePath.join(notionOpsSrc, "references"), { recursive: true });
        await fsp.mkdir(nodePath.join(notionOpsSrc, "scripts"), { recursive: true });
        await fsp.writeFile(
          nodePath.join(notionOpsSrc, "SKILL.md"),
          '---\nname: "notion-ops"\ndescription: "Notion operations playbook"\n---\n# Notion Ops Main\n',
          "utf8",
        );
        await fsp.writeFile(
          nodePath.join(notionOpsSrc, "references/runbook.md"),
          "# Runbook Subpath\nStep-by-step SOP.\n",
          "utf8",
        );
        await fsp.writeFile(nodePath.join(notionOpsSrc, "scripts/run.py"), "print('ok')\n", "utf8");
        await run(createNewSkillCommand({ dir: notionOpsSrc, visibility: "always", adopt: false }));

        const shadowNotionSrc = nodePath.join(tmpRoot, "src-shadow-notion");
        await fsp.mkdir(shadowNotionSrc, { recursive: true });
        await fsp.writeFile(
          nodePath.join(shadowNotionSrc, "SKILL.md"),
          '---\nname: "shadow-skill"\ndescription: "Notion version"\n---\n# Notion Shadow\n',
          "utf8",
        );
        await run(
          createNewSkillCommand({ dir: shadowNotionSrc, visibility: "discoverable", adopt: false }),
        );

        // Seed workspace unmanaged local skills: `.agents/skills/verify-repo` + `.pi/skills/shadow-skill`
        const repoLocalSkill = nodePath.join(workspaceDir, ".agents/skills/verify-repo");
        await fsp.mkdir(nodePath.join(repoLocalSkill, "features"), { recursive: true });
        await fsp.mkdir(nodePath.join(repoLocalSkill, "scripts"), { recursive: true });
        await fsp.writeFile(
          nodePath.join(repoLocalSkill, "SKILL.md"),
          '---\nname: "verify-repo"\ndescription: "Repo local verification skill"\n---\n# Verify Repo Local\n',
          "utf8",
        );
        await fsp.writeFile(
          nodePath.join(repoLocalSkill, "features/01.md"),
          "# Feature 01 Subpath\nLocal feature details.\n",
          "utf8",
        );
        await fsp.writeFile(
          nodePath.join(repoLocalSkill, "scripts/check.sh"),
          "#!/bin/sh\necho ok\n",
          { mode: 0o755 },
        );

        const localShadowDir = nodePath.join(workspaceDir, ".pi/skills/shadow-skill");
        await fsp.mkdir(localShadowDir, { recursive: true });
        await fsp.writeFile(
          nodePath.join(localShadowDir, "SKILL.md"),
          '---\nname: "shadow-skill"\ndescription: "Workspace local override"\n---\n# Workspace Shadow Override\n',
          "utf8",
        );

        const harness = makeMockPiHarness();
        registerNtnSkillsExtension(harness.pi, undefined, layer);
        const findTool = harness.tools.get("skill_find")!;
        const loadTool = harness.tools.get("skill_load")!;
        const inputFn = harness.handlers.get("input")![0]!;
        const beforeStartFn = harness.handlers.get("before_agent_start")![0]!;
        const toolCallFn = harness.handlers.get("tool_call")![0]!;

        const sessionMessages: any[] = [];
        const makeCtx = () =>
          ({
            mode: "tui",
            hasUI: true,
            cwd: workspaceDir,
            ui: {
              notify() {},
              setStatus() {},
              setWidget() {},
              onTerminalInput: () => () => {},
              addAutocompleteProvider() {},
            },
            sessionManager: {
              buildSessionContext: () => ({ messages: sessionMessages }),
            },
          }) as any;

        // 1) Unified `skill_find` & `skill_load` discover workspace local unmanaged skills (`[local]` + `[local · shadows ...]`)
        const findLocal = await findTool.execute(
          "f1",
          { query: "verify-repo" },
          undefined,
          undefined,
          makeCtx(),
        );
        expect(findLocal.content[0].text).toContain("verify-repo [2 files, 1 script] [local]");

        const findShadow = await findTool.execute(
          "f2",
          { source: "local" },
          undefined,
          undefined,
          makeCtx(),
        );
        expect(findShadow.content[0].text).toContain(
          "shadow-skill [local · shadows native/shadow-skill]",
        );

        const loadLocal = await loadTool.execute(
          "l1",
          { name: "verify-repo" },
          undefined,
          undefined,
          makeCtx(),
        );
        expect(loadLocal.details.source).toBe("local");
        expect(loadLocal.content[0].text).toContain("# Verify Repo Local");
        expect(loadLocal.content[0].text).toContain("Files:");
        expect(loadLocal.content[0].text).toContain("Entrypoints:");

        // 2) 4-tuple file-level dedup: Turn 1 injects `$notion-ops`, Turn 2 requests `$notion-ops` + `$notion-ops/references/runbook.md` -> ONLY `<skill-file>` is injected!
        await inputFn(
          { type: "input", text: "Use $notion-ops please", source: "interactive" },
          makeCtx(),
        );
        const turn1 = await beforeStartFn({ prompt: "Use $notion-ops please" }, makeCtx());
        expect(turn1?.message?.content).toContain("# Notion Ops Main");
        expect(turn1?.message?.content).not.toContain("/store/");
        sessionMessages.push({
          role: "custom",
          customType: turn1!.message!.customType,
          content: turn1!.message!.content,
          details: turn1!.message!.details,
        });

        await inputFn(
          {
            type: "input",
            text: "Now check $notion-ops and $notion-ops/references/runbook.md and $verify-repo/features/01.md.",
            source: "interactive",
          },
          makeCtx(),
        );
        const turn2 = await beforeStartFn(
          {
            prompt:
              "Now check $notion-ops and $notion-ops/references/runbook.md and $verify-repo/features/01.md.",
          },
          makeCtx(),
        );
        expect(turn2?.message?.content).not.toContain("# Notion Ops Main");
        expect(turn2?.message?.content).toContain('path="references/runbook.md"');
        expect(turn2?.message?.content).toContain("Step-by-step SOP.");
        expect(turn2?.message?.content).toContain("Local feature details.");
        sessionMessages.push({
          role: "custom",
          customType: turn2!.message!.customType,
          content: turn2!.message!.content,
          details: turn2!.message!.details,
        });

        // Turn 3 repeating `$notion-ops/references/runbook.md` is now deduplicated!
        await inputFn(
          { type: "input", text: "Again $notion-ops/references/runbook.md", source: "interactive" },
          makeCtx(),
        );
        const turn3 = await beforeStartFn(
          { prompt: "Again $notion-ops/references/runbook.md" },
          makeCtx(),
        );
        expect(turn3).toBeUndefined();

        // Scoped `$local/verify-repo` resolves unmanaged local skill cleanly (P1 regression)
        await inputFn(
          { type: "input", text: "Load $local/verify-repo explicitly", source: "interactive" },
          makeCtx(),
        );
        const turnLocalScoped = await beforeStartFn(
          { prompt: "Load $local/verify-repo explicitly" },
          makeCtx(),
        );
        expect(turnLocalScoped?.message?.content).toContain("# Verify Repo Local");

        // 3) `pi.on("tool_call")` read-only `realpath` write-guard
        const loadedOps = await run(loadSkillCommand({ name: "notion-ops" }));
        // Block storeRoot, by-name, managed export symlink, and sealed :copy
        expect(
          toolCallFn(
            {
              toolName: "edit",
              input: { file_path: nodePath.join(loadedOps.storeDir, "SKILL.md") },
            },
            makeCtx(),
          )?.block,
        ).toBe(true);
        expect(
          toolCallFn(
            {
              toolName: "write",
              input: { file_path: nodePath.join(exportDir, "notion-ops", "SKILL.md") },
            },
            makeCtx(),
          )?.block,
        ).toBe(true);
        expect(
          toolCallFn(
            {
              toolName: "edit",
              input: { file_path: nodePath.join(copyExportDir, "notion-ops", "SKILL.md") },
            },
            makeCtx(),
          )?.block,
        ).toBe(true);

        // Symlink inside work/ escaping into read-only store/ MUST still be blocked (P0 regression)!
        const escapeWorkDir = nodePath.join(homeDir, "work", "evil-escape-1234");
        await fsp.mkdir(escapeWorkDir, { recursive: true });
        const escapeLink = nodePath.join(escapeWorkDir, "escape.md");
        await fsp.symlink(nodePath.join(loadedOps.storeDir, "SKILL.md"), escapeLink);
        expect(
          toolCallFn(
            {
              toolName: "edit",
              input: { file_path: escapeLink },
            },
            makeCtx(),
          )?.block,
        ).toBe(true);

        // Allow work/**, repo-local unmanaged skills, brand-new unmanaged draft in ~/.agents/skills/<new>, and :copy:writable!
        expect(
          toolCallFn(
            {
              toolName: "write",
              input: { file_path: nodePath.join(homeDir, "work", "notion-ops-1234", "SKILL.md") },
            },
            makeCtx(),
          ),
        ).toBeUndefined();
        expect(
          toolCallFn(
            {
              toolName: "edit",
              input: { file_path: nodePath.join(repoLocalSkill, "SKILL.md") },
            },
            makeCtx(),
          ),
        ).toBeUndefined();
        expect(
          toolCallFn(
            {
              toolName: "write",
              input: { file_path: nodePath.join(exportDir, "brand-new-draft", "SKILL.md") },
            },
            makeCtx(),
          ),
        ).toBeUndefined();
        expect(
          toolCallFn(
            {
              toolName: "edit",
              input: { file_path: nodePath.join(writableCopyDir, "notion-ops", "SKILL.md") },
            },
            makeCtx(),
          ),
        ).toBeUndefined();
      } finally {
        if (prevHome === undefined) Reflect.deleteProperty(process.env, "HOME");
        else process.env.HOME = prevHome;
        if (prevNtnHome === undefined) Reflect.deleteProperty(process.env, "NTN_SKILLS_HOME");
        else process.env.NTN_SKILLS_HOME = prevNtnHome;
        if (prevNtnCfg === undefined) Reflect.deleteProperty(process.env, "NTN_SKILLS_CONFIG");
        else process.env.NTN_SKILLS_CONFIG = prevNtnCfg;
        await removeInternalCachePath(tmpRoot).catch(() => undefined);
      }
    });
  });
});
