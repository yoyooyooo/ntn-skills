import type { Readable, Writable } from "node:stream";
import {
  type CatalogEntry,
  ConflictError,
  type NotionPort,
  type SkillVisibility,
  type StorePort,
  type UpstreamPort,
  findSkillsCommand,
  formatCatalogEntryQualifiedName,
  formatLoadedSkillBlock,
  formatSkillCatalogOverview,
  formatSkillFindResults,
  loadSkillCommand,
  loadSkillSupportingFilesEffect,
  matchesAllowedScenes,
  resolveCatalogEntryWithLineageOrFail,
  syncCommand,
} from "@ntn-skills/core";
import type { Effect } from "effect";

export const DEFAULT_MCP_PROTOCOL_VERSION = "2025-03-26";
export const SUPPORTED_MCP_PROTOCOL_VERSIONS = new Set(["2024-11-05", "2025-03-26", "2025-06-18"]);

export const DEFAULT_MCP_INSTRUCTIONS =
  'On-demand Notion skills catalog. Use skill_find to discover specialized skills not already in top-level context and skill_load to read a matched skill; skip for routine coding/Q&A. Exported paths, :copy dirs, and store/ are read-only snapshots—never edit them in place or via generic Notion page tools; modify skills only via `ntn-skills edit "<qualifiedName>"` -> local test -> `ntn-skills diff --remote` -> `ntn-skills push`.';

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
    const errRec = err as Record<string, unknown>;
    const msg = String(errRec.message);
    const details = Array.isArray(errRec.details)
      ? (errRec.details.filter(
          (d): d is string => typeof d === "string" && d.trim().length > 0,
        ) as string[])
      : [];
    const kind = typeof errRec.kind === "string" ? errRec.kind : "";
    if (kind === "duplicate_name" && details.length > 0) {
      const sample = details[0]!;
      return `${msg}\nCandidates:\n${details.map((c) => `  - ${c}`).join("\n")}\nHint: call skill_load({ name: "${sample}" }) with an explicit '<source>/<skill>'.`;
    }
    return msg;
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
          profile: {
            type: "string",
            description:
              "Optional profile filter (e.g. company, pro) to search an inactive or specific profile offline",
          },
          all_profiles: {
            type: "boolean",
            description:
              "Search across all profiles in the local catalog snapshot, including inactive profiles",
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
      description: `Load one skill by canonical name, hyphenated slug, or '<source>/<skill>' and return its SKILL.md content, optional supporting text files, local directory path, and Requires paths.${scopeSuffix}`,
      inputSchema: {
        type: "object",
        properties: {
          name: {
            type: "string",
            description:
              "Exact skill name, hyphenated slug, or '<source>/<skill>' to materialize and read",
          },
          files: {
            type: "array",
            items: { type: "string" },
            maxItems: 20,
            description:
              "Optional relative supporting text file paths inside the skill (e.g. ['references/guide.md']) to append inside the loaded skill block",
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
    readonly profile?: string;
    readonly allProfiles?: boolean;
  }): Promise<ReadonlyArray<CatalogEntry>> => {
    const queryArgs = { ...args, ...libOpt };
    try {
      const items = await options.runCore(findSkillsCommand(queryArgs));
      if (
        items.length > 0 ||
        args.query ||
        args.scene ||
        args.source ||
        args.visibility ||
        args.profile ||
        args.allProfiles
      ) {
        return items;
      }
      await options
        .runCore(syncCommand({ ...libOpt, dedupeWindowMs: 5_000 }))
        .catch(() => undefined);
      return await options.runCore(findSkillsCommand(queryArgs));
    } catch (err) {
      if (err instanceof ConflictError) {
        throw err;
      }
      await options.runCore(syncCommand({ ...libOpt, dedupeWindowMs: 0 }));
      return await options.runCore(findSkillsCommand(queryArgs));
    }
  };

  const handleSkillFind = async (rawArgs: Record<string, unknown>) => {
    const query = typeof rawArgs.query === "string" ? rawArgs.query.trim() : "";
    const scene = typeof rawArgs.scene === "string" ? rawArgs.scene.trim() : "";
    const source = typeof rawArgs.source === "string" ? rawArgs.source.trim() : "";
    const profile = typeof rawArgs.profile === "string" ? rawArgs.profile.trim() : "";
    const rawAllProfiles = rawArgs.all_profiles;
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
    if (rawArgs.profile !== undefined && typeof rawArgs.profile !== "string") {
      return makeToolResult("Invalid argument 'profile': expected string.", true);
    }
    if (rawAllProfiles !== undefined && typeof rawAllProfiles !== "boolean") {
      return makeToolResult("Invalid argument 'all_profiles': expected boolean.", true);
    }
    const allProfiles = rawAllProfiles === true;
    if (profile.length > 0 && allProfiles) {
      return makeToolResult("Cannot combine 'profile' with 'all_profiles'.", true);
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
    const hasProfile = profile.length > 0;
    const profileFilterArgs = {
      ...(hasProfile ? { profile } : {}),
      ...(allProfiles ? { allProfiles: true } : {}),
    };

    if (hasScene && allowedSceneLower.size > 0 && !allowedSceneLower.has(scene.toLowerCase())) {
      return makeToolResult(
        `No matching skills found in allowed scenes (${allowedScenes.join(", ")}).`,
      );
    }

    if (!hasQuery && !hasScene && !hasSource && !hasVis) {
      const all = await queryCatalogWithColdSync(profileFilterArgs);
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
      ...profileFilterArgs,
    });
    const scopedItems =
      allowedScenes.length > 0
        ? rawItems.filter((e) => matchesAllowedScenes(e.scenes, allowedScenes))
        : rawItems;

    let omittedManualCount = 0;
    if (hasScene && !hasSource && !hasQuery && !hasVis) {
      const manualItems = await options
        .runCore(
          findSkillsCommand({ scene, visibility: "manual", ...profileFilterArgs, ...libOpt }),
        )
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
    if (scopedItems.length === 0 && !hasProfile && !allProfiles) {
      const rawCross = await options
        .runCore(
          findSkillsCommand({
            ...(hasQuery ? { query } : {}),
            ...(hasScene ? { scene } : {}),
            ...(hasSource ? { source } : {}),
            ...(effectiveVisibility ? { visibility: effectiveVisibility } : {}),
            allProfiles: true,
            ...libOpt,
          }),
        )
        .catch(() => [] as ReadonlyArray<CatalogEntry>);
      const crossItems =
        allowedScenes.length > 0
          ? rawCross.filter((e) => matchesAllowedScenes(e.scenes, allowedScenes))
          : rawCross;
      if (crossItems.length > 0) {
        const inactiveProfiles = [...new Set(crossItems.flatMap((m) => m.profiles))].sort();
        const sampleProf = inactiveProfiles[0];
        const sampleNames = crossItems.slice(0, 5).map((m) => formatCatalogEntryQualifiedName(m));
        const moreSuffix = crossItems.length > 5 ? `, +${crossItems.length - 5} more` : "";
        const profSuggestion = sampleProf
          ? `profile: "${sampleProf}" or all_profiles: true`
          : "all_profiles: true";
        return makeToolResult(
          `${formatted.text}\nHint: 0 matches in active machine profile, but ${crossItems.length} matching skill(s) exist in inactive profile(s) [${inactiveProfiles.join(", ")}] (${sampleNames.join(", ")}${moreSuffix}). Re-run skill_find with ${profSuggestion}, or call skill_load directly.`,
        );
      }
    }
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
    let requestedFiles: string[] = [];
    if (rawArgs.files !== undefined) {
      if (
        !Array.isArray(rawArgs.files) ||
        rawArgs.files.length > 20 ||
        !rawArgs.files.every((f) => typeof f === "string" && f.trim().length > 0)
      ) {
        return makeToolResult(
          "Invalid argument 'files': expected an array of up to 20 non-empty relative file path strings.",
          true,
        );
      }
      requestedFiles = rawArgs.files.map((f) => (f as string).trim());
    }
    const name = rawName.trim();
    const refresh = rawArgs.refresh === true;

    // Pre-check scene scope against local catalog before triggering cold materialization
    if (allowedScenes.length > 0 && !refresh) {
      const all = await options
        .runCore(findSkillsCommand({ ...libOpt }))
        .catch(() => [] as ReadonlyArray<CatalogEntry>);
      const allProf = await options
        .runCore(findSkillsCommand({ allProfiles: true, ...libOpt }))
        .catch(() => [] as ReadonlyArray<CatalogEntry>);
      let localMatch: CatalogEntry | null = null;
      const passes = [
        { pool: all, canonicalOnly: true },
        { pool: allProf, canonicalOnly: true },
        { pool: all, canonicalOnly: false },
        { pool: allProf, canonicalOnly: false },
      ] as const;
      for (const pass of passes) {
        if (pass.pool.length === 0) continue;
        const resolved = await options.runCore(
          resolveCatalogEntryWithLineageOrFail({
            entries: pass.pool,
            target: name,
            ...(pass.canonicalOnly ? { canonicalOnly: true } : {}),
            ...libOpt,
          }),
        );
        if (resolved) {
          localMatch = resolved.entry;
          break;
        }
      }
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

    const qualifiedName = formatCatalogEntryQualifiedName(loaded.entry);
    const supportingFiles =
      requestedFiles.length > 0
        ? await options.runCore(
            loadSkillSupportingFilesEffect({
              storeDir: loaded.storeDir,
              qualifiedName,
              files: requestedFiles,
            }),
          )
        : [];

    const text = formatLoadedSkillBlock({
      name: loaded.entry.name,
      qualifiedName,
      dir: loaded.displayDir,
      markdown: loaded.skillMarkdown,
      requiresPaths: loaded.requiresPaths,
      ...(loaded.packetFiles ? { packetFiles: loaded.packetFiles } : {}),
      ...(loaded.entrypointResolution ? { entrypointResolution: loaded.entrypointResolution } : {}),
      ...(loaded.resolvedFromAlias ? { resolvedFromAlias: loaded.resolvedFromAlias } : {}),
      ...(supportingFiles.length > 0 ? { supportingFiles } : {}),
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
