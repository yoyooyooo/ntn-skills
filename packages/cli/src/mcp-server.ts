import type { Readable, Writable } from "node:stream";
import {
  type CatalogEntry,
  type NotionPort,
  type SkillVisibility,
  type StorePort,
  type UpstreamPort,
  findSkillsCommand,
  formatLoadedSkillBlock,
  formatSkillCatalogOverview,
  formatSkillFindResults,
  loadSkillCommand,
  matchesAllowedScenes,
  matchesSourceFilter,
  normalizeSkillSlug,
  syncCommand,
} from "@ntn-skills/core";
import type { Effect } from "effect";

export const DEFAULT_MCP_PROTOCOL_VERSION = "2025-03-26";
export const SUPPORTED_MCP_PROTOCOL_VERSIONS = new Set(["2024-11-05", "2025-03-26", "2025-06-18"]);

export const DEFAULT_MCP_INSTRUCTIONS =
  "On-demand Notion skills catalog. Use skill_find to discover specialized skills not already in top-level context and skill_load to read a matched skill; skip for routine coding/Q&A.";

const VALID_VISIBILITIES = new Set<SkillVisibility>(["always", "discoverable", "manual"]);

const READ_ONLY_TOOL_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

export type JsonRpcId = string | number | null;

export interface JsonRpcRequest {
  readonly jsonrpc?: unknown;
  readonly id?: JsonRpcId;
  readonly method?: unknown;
  readonly params?: unknown;
}

export interface JsonRpcResponse {
  readonly jsonrpc: "2.0";
  readonly id: JsonRpcId;
  readonly result?: unknown;
  readonly error?: {
    readonly code: number;
    readonly message: string;
    readonly data?: unknown;
  };
}

export interface McpServerOptions {
  readonly version: string;
  readonly libraryId?: string;
  readonly allowedScenes?: ReadonlyArray<string>;
  readonly instructions?: string;
  readonly runCore: <A, E>(
    eff: Effect.Effect<A, E, NotionPort | StorePort | UpstreamPort>,
  ) => Promise<A>;
}

function formatErrorMessage(err: unknown): string {
  if (err && typeof err === "object" && "message" in err) {
    return String((err as { readonly message: unknown }).message);
  }
  return String(err);
}

function makeToolResult(text: string, isError = false) {
  return {
    content: [{ type: "text" as const, text }],
    ...(isError ? { isError: true } : {}),
  };
}

function buildResolvedInstructions(
  customInstructions: string | undefined,
  allowedScenes: ReadonlyArray<string>,
): string {
  const base =
    customInstructions !== undefined ? customInstructions.trim() : DEFAULT_MCP_INSTRUCTIONS;
  if (allowedScenes.length === 0) return base;
  const scopeNote = `Scoped to scenes: ${allowedScenes.join(", ")}.`;
  return base ? `${base} ${scopeNote}` : scopeNote;
}

function buildToolDefinitions(allowedScenes: ReadonlyArray<string>) {
  const scopeSuffix =
    allowedScenes.length > 0 ? ` Scoped to scenes: ${allowedScenes.join(", ")}.` : "";
  return [
    {
      name: "skill_find",
      description: `Search the local skills catalog by keyword query, scene, and/or upstream source (returns top ranked matches; omit all filters to view scene & source summary). Call skill_load(name) to read a matched skill.${scopeSuffix}`,
      inputSchema: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "Keywords matching skill name, description, upstream source, or scene",
          },
          scene: {
            type: "string",
            description: "Exact scene filter (e.g. ops, coding)",
          },
          source: {
            type: "string",
            description:
              "Upstream Origin Source name or slug filter (e.g. pstack, lark, firecrawl, or 'native')",
          },
          visibility: {
            type: "string",
            enum: ["always", "discoverable", "manual"],
            description:
              "Optional visibility filter (defaults to discoverable when only scene is set)",
          },
          limit: {
            type: "integer",
            minimum: 1,
            maximum: 50,
            default: 20,
            description: "Max results to return (default 20, max 50)",
          },
        },
        additionalProperties: false,
      },
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
    },
    {
      name: "skill_load",
      description: `Load one skill by canonical name, hyphenated slug, or '<source>/<skill>' and return its SKILL.md content, local directory path, and Requires paths.${scopeSuffix}`,
      inputSchema: {
        type: "object",
        properties: {
          name: {
            type: "string",
            description:
              "Exact skill name, hyphenated slug, or '<source>/<skill>' to materialize and read",
          },
          refresh: {
            type: "boolean",
            description: "Force an incremental sync before loading",
          },
        },
        required: ["name"],
        additionalProperties: false,
      },
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
    },
  ];
}

export function createMcpMessageHandler(options: McpServerOptions) {
  const allowedScenes = (options.allowedScenes ?? []).map((s) => s.trim()).filter(Boolean);
  const allowedSceneLower = new Set(allowedScenes.map((s) => s.toLowerCase()));
  const resolvedInstructions = buildResolvedInstructions(options.instructions, allowedScenes);
  const tools = buildToolDefinitions(allowedScenes);
  const libOpt = options.libraryId ? { libraryId: options.libraryId } : {};

  const queryCatalogWithColdSync = async (args: {
    readonly query?: string;
    readonly scene?: string;
    readonly source?: string;
    readonly visibility?: SkillVisibility;
  }): Promise<ReadonlyArray<CatalogEntry>> => {
    const queryArgs = { ...args, ...libOpt };
    try {
      const items = await options.runCore(findSkillsCommand(queryArgs));
      if (items.length > 0 || args.query || args.scene || args.source || args.visibility) {
        return items;
      }
      await options
        .runCore(syncCommand({ ...libOpt, dedupeWindowMs: 5_000 }))
        .catch(() => undefined);
      return await options.runCore(findSkillsCommand(queryArgs));
    } catch {
      await options.runCore(syncCommand({ ...libOpt, dedupeWindowMs: 0 }));
      return await options.runCore(findSkillsCommand(queryArgs));
    }
  };

  const handleSkillFind = async (rawArgs: Record<string, unknown>) => {
    const query = typeof rawArgs.query === "string" ? rawArgs.query.trim() : "";
    const scene = typeof rawArgs.scene === "string" ? rawArgs.scene.trim() : "";
    const source = typeof rawArgs.source === "string" ? rawArgs.source.trim() : "";
    const rawVis = rawArgs.visibility;
    const rawLimit = rawArgs.limit;

    if (rawArgs.query !== undefined && typeof rawArgs.query !== "string") {
      return makeToolResult("Invalid argument 'query': expected string.", true);
    }
    if (rawArgs.scene !== undefined && typeof rawArgs.scene !== "string") {
      return makeToolResult("Invalid argument 'scene': expected string.", true);
    }
    if (rawArgs.source !== undefined && typeof rawArgs.source !== "string") {
      return makeToolResult("Invalid argument 'source': expected string.", true);
    }
    let visibility: SkillVisibility | undefined;
    if (rawVis !== undefined) {
      if (typeof rawVis !== "string" || !VALID_VISIBILITIES.has(rawVis as SkillVisibility)) {
        return makeToolResult(
          "Invalid argument 'visibility': expected 'always', 'discoverable', or 'manual'.",
          true,
        );
      }
      visibility = rawVis as SkillVisibility;
    }
    let limit: number | undefined;
    if (rawLimit !== undefined) {
      if (typeof rawLimit !== "number" || !Number.isFinite(rawLimit)) {
        return makeToolResult("Invalid argument 'limit': expected number.", true);
      }
      limit = rawLimit;
    }

    const hasQuery = query.length > 0;
    const hasScene = scene.length > 0;
    const hasSource = source.length > 0;
    const hasVis = visibility !== undefined;

    if (hasScene && allowedSceneLower.size > 0 && !allowedSceneLower.has(scene.toLowerCase())) {
      return makeToolResult(
        `No matching skills found in allowed scenes (${allowedScenes.join(", ")}).`,
      );
    }

    if (!hasQuery && !hasScene && !hasSource && !hasVis) {
      const all = await queryCatalogWithColdSync({});
      const scoped =
        allowedScenes.length > 0
          ? all.filter((e) => matchesAllowedScenes(e.scenes, allowedScenes))
          : all;
      const overview = formatSkillCatalogOverview(scoped, { allowedScenes });
      return makeToolResult(overview.text);
    }

    const effectiveVisibility: SkillVisibility | undefined =
      hasScene && !hasSource && !hasQuery && !hasVis ? "discoverable" : visibility;

    const rawItems = await queryCatalogWithColdSync({
      ...(hasQuery ? { query } : {}),
      ...(hasScene ? { scene } : {}),
      ...(hasSource ? { source } : {}),
      ...(effectiveVisibility ? { visibility: effectiveVisibility } : {}),
    });
    const scopedItems =
      allowedScenes.length > 0
        ? rawItems.filter((e) => matchesAllowedScenes(e.scenes, allowedScenes))
        : rawItems;

    let omittedManualCount = 0;
    if (hasScene && !hasSource && !hasQuery && !hasVis) {
      const manualItems = await options
        .runCore(findSkillsCommand({ scene, visibility: "manual", ...libOpt }))
        .catch(() => [] as ReadonlyArray<CatalogEntry>);
      omittedManualCount =
        allowedScenes.length > 0
          ? manualItems.filter((e) => matchesAllowedScenes(e.scenes, allowedScenes)).length
          : manualItems.length;
    }

    const formatted = formatSkillFindResults({
      items: scopedItems,
      ...(limit !== undefined ? { limit } : {}),
      hasSceneFilter: hasScene,
      hasSourceFilter: hasSource,
      ...(omittedManualCount > 0 && hasScene ? { omittedManualCount, sceneName: scene } : {}),
    });
    return makeToolResult(formatted.text);
  };

  const handleSkillLoad = async (rawArgs: Record<string, unknown>) => {
    const rawName = rawArgs.name;
    if (typeof rawName !== "string" || !rawName.trim()) {
      return makeToolResult("Missing required argument 'name' (non-empty string).", true);
    }
    if (rawArgs.refresh !== undefined && typeof rawArgs.refresh !== "boolean") {
      return makeToolResult("Invalid argument 'refresh': expected boolean.", true);
    }
    const name = rawName.trim();
    const refresh = rawArgs.refresh === true;

    // Pre-check scene scope against local catalog before triggering cold materialization
    if (allowedScenes.length > 0 && !refresh) {
      const all = await options
        .runCore(findSkillsCommand({ ...libOpt }))
        .catch(() => [] as ReadonlyArray<CatalogEntry>);
      const slashIdx = name.indexOf("/");
      const scopedSrc = slashIdx > 0 ? name.slice(0, slashIdx).trim() : "";
      const skillPart = slashIdx > 0 ? name.slice(slashIdx + 1).trim() : name;
      const lower = skillPart.toLowerCase();
      const slug = normalizeSkillSlug(skillPart);
      const pool = scopedSrc ? all.filter((e) => matchesSourceFilter(e, scopedSrc)) : all;
      const localMatch =
        pool.find((e) => e.name.toLowerCase() === lower) ??
        (slug ? pool.find((e) => normalizeSkillSlug(e.name) === slug) : undefined);
      if (localMatch && !matchesAllowedScenes(localMatch.scenes, allowedScenes)) {
        return makeToolResult(
          `Skill '${localMatch.name}' is outside allowed scenes (${allowedScenes.join(", ")}).`,
          true,
        );
      }
    }

    const loaded = await options.runCore(
      loadSkillCommand({
        name,
        refresh,
        ...libOpt,
      }),
    );

    if (allowedScenes.length > 0 && !matchesAllowedScenes(loaded.entry.scenes, allowedScenes)) {
      return makeToolResult(
        `Skill '${loaded.entry.name}' is outside allowed scenes (${allowedScenes.join(", ")}).`,
        true,
      );
    }

    const text = formatLoadedSkillBlock({
      name: loaded.entry.name,
      dir: loaded.storeDir,
      markdown: loaded.skillMarkdown,
      requiresPaths: loaded.requiresPaths,
    });
    return makeToolResult(text);
  };

  return async function handleMessage(raw: unknown): Promise<JsonRpcResponse | null> {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid Request" },
      };
    }

    const msg = raw as JsonRpcRequest;
    const hasId = Object.prototype.hasOwnProperty.call(msg, "id") && msg.id !== undefined;
    const id: JsonRpcId = hasId ? (msg.id ?? null) : null;

    if (typeof msg.method !== "string" || !msg.method) {
      if (!hasId) return null;
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32600, message: "Invalid Request: missing string 'method'" },
      };
    }

    // Notifications (no id) are silently acknowledged without a response
    if (!hasId) {
      return null;
    }

    const params =
      msg.params && typeof msg.params === "object" && !Array.isArray(msg.params)
        ? (msg.params as Record<string, unknown>)
        : {};

    if (msg.method === "initialize") {
      const requestedVersion =
        typeof params.protocolVersion === "string" ? params.protocolVersion.trim() : "";
      const protocolVersion = SUPPORTED_MCP_PROTOCOL_VERSIONS.has(requestedVersion)
        ? requestedVersion
        : DEFAULT_MCP_PROTOCOL_VERSION;
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion,
          capabilities: {
            tools: {
              listChanged: false,
            },
          },
          serverInfo: {
            name: "ntn-skills",
            version: options.version,
          },
          instructions: resolvedInstructions,
        },
      };
    }

    if (msg.method === "ping") {
      return {
        jsonrpc: "2.0",
        id,
        result: {},
      };
    }

    if (msg.method === "tools/list") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          tools,
        },
      };
    }

    if (msg.method === "tools/call") {
      const toolName = typeof params.name === "string" ? params.name : "";
      const toolArgs =
        params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
          ? (params.arguments as Record<string, unknown>)
          : {};

      try {
        if (toolName === "skill_find") {
          return {
            jsonrpc: "2.0",
            id,
            result: await handleSkillFind(toolArgs),
          };
        }
        if (toolName === "skill_load") {
          return {
            jsonrpc: "2.0",
            id,
            result: await handleSkillLoad(toolArgs),
          };
        }
        return {
          jsonrpc: "2.0",
          id,
          result: makeToolResult(`Unknown tool: '${toolName}'.`, true),
        };
      } catch (err) {
        return {
          jsonrpc: "2.0",
          id,
          result: makeToolResult(formatErrorMessage(err), true),
        };
      }
    }

    return {
      jsonrpc: "2.0",
      id,
      error: {
        code: -32601,
        message: `Method not found: ${msg.method}`,
      },
    };
  };
}

export async function runStdioMcpServer(
  options: McpServerOptions & {
    readonly input?: Readable;
    readonly output?: Writable;
  },
): Promise<void> {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const handleMessage = createMcpMessageHandler(options);

  const prevQuiet = process.env.NTN_SKILLS_QUIET;
  if (prevQuiet === undefined) {
    process.env.NTN_SKILLS_QUIET = "1";
  }

  const writeResponse = async (resp: JsonRpcResponse): Promise<void> => {
    const line = `${JSON.stringify(resp)}\n`;
    if (!output.write(line)) {
      await new Promise<void>((resolve) => {
        output.once("drain", resolve);
      });
    }
  };

  let chain: Promise<void> = Promise.resolve();
  const enqueueLine = (rawLine: string): void => {
    const trimmed = rawLine.trim();
    if (!trimmed) return;
    chain = chain.then(async () => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        await writeResponse({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error" },
        });
        return;
      }
      const resp = await handleMessage(parsed);
      if (resp !== null) {
        await writeResponse(resp);
      }
    });
  };

  let buffer = "";
  try {
    await new Promise<void>((resolve, reject) => {
      input.setEncoding("utf8");
      input.on("data", (chunk: string) => {
        buffer += chunk;
        let idx = buffer.indexOf("\n");
        while (idx !== -1) {
          const line = buffer.slice(0, idx).replace(/\r$/, "");
          buffer = buffer.slice(idx + 1);
          enqueueLine(line);
          idx = buffer.indexOf("\n");
        }
      });
      input.on("end", () => {
        if (buffer.trim().length > 0) {
          enqueueLine(buffer.replace(/\r$/, ""));
          buffer = "";
        }
        chain.then(resolve, reject);
      });
      input.on("error", reject);
      if (typeof input.resume === "function") {
        input.resume();
      }
    });
  } finally {
    if (prevQuiet === undefined) {
      Reflect.deleteProperty(process.env, "NTN_SKILLS_QUIET");
    }
  }
}
