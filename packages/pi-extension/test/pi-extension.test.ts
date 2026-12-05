import { describe, expect, test } from "bun:test";
import type { CatalogEntry, LoadedSkillResult } from "@ntn-skills/core";
import {
  type PrefetchRunner,
  SKILL_CONTEXT_CUSTOM_TYPE,
  createPrefetchCoordinator,
  extractDollarSkillTokens,
  makeInFlightKey,
  registerNtnSkillsExtension,
  stripCatalogSkillFromSystemPrompt,
} from "../src/index.ts";
import { visibleCellWidth } from "../src/tui-view.ts";

function makeSampleEntry(overrides: Partial<CatalogEntry> = {}): CatalogEntry {
  return {
    libraryId: "00000000-0000-4000-8000-000000000002",
    skillId: "11111111-2222-3333-4444-555555555555",
    name: "dagu-cli",
    description: "Operate Dagu workflows",
    enabled: true,
    visibility: "manual",
    kind: "skill",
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
  };

  return { pi, handlers, tools, commands, messageRenderers };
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

  test("2. OpenBot RPC mode (`ctx.mode === 'rpc'` with `ctx.hasUI === true`) disables all TUI widgets/display while injecting `$foo` cleanly", async () => {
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

    const runner: PrefetchRunner = {
      load: async () => {
        loadCalls++;
        await new Promise((r) => setTimeout(r, 30));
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
    await new Promise((r) => setTimeout(r, 5));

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
});
