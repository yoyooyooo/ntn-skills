import { createHash } from "node:crypto";
import type {
  CatalogEntry,
  ExportTarget,
  FileRecord,
  MaterializedFile,
  SkillRecord,
  SourceRecord,
} from "./models.ts";

export function sha256Hex(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}

export function normalizeUuid(raw: string): string {
  const trimmed = raw.trim();
  const hexMatch = trimmed.match(
    /([0-9a-fA-F]{8})-?([0-9a-fA-F]{4})-?([0-9a-fA-F]{4})-?([0-9a-fA-F]{4})-?([0-9a-fA-F]{12})/,
  );
  if (!hexMatch) {
    return trimmed.toLowerCase();
  }
  return `${hexMatch[1]}-${hexMatch[2]}-${hexMatch[3]}-${hexMatch[4]}-${hexMatch[5]}`.toLowerCase();
}

export function libShortHash(libraryId: string): string {
  return normalizeUuid(libraryId).replace(/-/g, "").slice(0, 8);
}

/**
 * Compute Notion incremental query window start: `watermark - 2 minutes`.
 * Notion `last_edited_time` is truncated to whole minutes (`:00.000Z`), so strict `>` misses same-minute edits.
 */
export function computeOverlapWindowIso(watermarkIso: string, overlapMs = 120_000): string {
  const ms = Date.parse(watermarkIso);
  if (Number.isNaN(ms)) {
    return new Date(0).toISOString();
  }
  return new Date(Math.max(0, ms - overlapMs)).toISOString();
}

export interface ParsedFrontmatter {
  readonly name?: string;
  readonly description?: string;
  readonly disableModelInvocation: boolean;
  readonly extraLines: ReadonlyArray<string>;
  readonly body: string;
  readonly hasFrontmatter: boolean;
}

function unquoteYamlScalar(val: string): string {
  const s = val.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    if (s.startsWith('"')) {
      try {
        return JSON.parse(s) as string;
      } catch {
        return s.slice(1, -1);
      }
    }
    return s.slice(1, -1).replace(/''/g, "'");
  }
  return s;
}

export function parseSkillFrontmatter(markdown: string): ParsedFrontmatter {
  const normalized = markdown.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n") && normalized !== "---") {
    return {
      disableModelInvocation: false,
      extraLines: [],
      body: normalized,
      hasFrontmatter: false,
    };
  }
  const closeIdx = normalized.indexOf("\n---", 3);
  if (closeIdx < 0) {
    return {
      disableModelInvocation: false,
      extraLines: [],
      body: normalized,
      hasFrontmatter: false,
    };
  }
  const afterClose = closeIdx + 4;
  if (afterClose < normalized.length && normalized[afterClose] !== "\n") {
    return {
      disableModelInvocation: false,
      extraLines: [],
      body: normalized,
      hasFrontmatter: false,
    };
  }
  const fmBlock = normalized.slice(4, closeIdx);
  const restBody = normalized.slice(afterClose).replace(/^\n+/, "");
  const lines = fmBlock.split("\n");

  let name: string | undefined;
  let description: string | undefined;
  let disableModelInvocation = false;
  const extraLines: string[] = [];

  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    const keyMatch = line.match(/^([A-Za-z0-9_-]+|"[^"]+"|'[^']+')\s*:\s*(.*)$/);
    if (!keyMatch) {
      if (line.trim().length > 0) extraLines.push(line);
      i++;
      continue;
    }
    const rawKey = unquoteYamlScalar(keyMatch[1]!);
    const rhs = keyMatch[2]!;
    const blockLines: string[] = [line];
    i++;
    while (
      i < lines.length &&
      (lines[i]!.startsWith("  ") || lines[i]!.startsWith("\t") || lines[i]!.trim() === "")
    ) {
      blockLines.push(lines[i]!);
      i++;
    }
    while (blockLines.length > 1 && blockLines[blockLines.length - 1]!.trim() === "") {
      blockLines.pop();
    }

    if (rawKey === "name") {
      name = unquoteYamlScalar(rhs);
    } else if (rawKey === "description") {
      if (rhs === "|" || rhs === ">" || rhs === "|-" || rhs === ">-") {
        const indented = blockLines.slice(1).map((l) => l.replace(/^ {2}|\t/, ""));
        description = rhs.startsWith(">") ? indented.join(" ").trim() : indented.join("\n").trim();
      } else {
        description = unquoteYamlScalar(rhs);
      }
    } else {
      if (rawKey === "disable-model-invocation") {
        const scalar = rhs.replace(/\s+#.*$/, "").trim();
        disableModelInvocation = /^['"]?(true|yes|1)['"]?$/i.test(scalar);
      }
      extraLines.push(...blockLines);
    }
  }

  return {
    ...(name !== undefined ? { name } : {}),
    ...(description !== undefined ? { description } : {}),
    disableModelInvocation,
    extraLines,
    body: restBody,
    hasFrontmatter: true,
  };
}

/**
 * Authoritative SKILL.md synthesizer:
 * Overwrites `name` and `description` from Notion `Skills` properties while preserving all other valid frontmatter fields.
 */
export function applyAuthoritativeFrontmatter(
  rawMarkdown: string,
  authoritativeName: string,
  authoritativeDescription: string,
): string {
  const parsed = parseSkillFrontmatter(rawMarkdown);
  const headerLines = [
    "---",
    `name: ${JSON.stringify(authoritativeName)}`,
    `description: ${JSON.stringify(authoritativeDescription)}`,
    ...parsed.extraLines,
    "---",
  ];
  const cleanBody = parsed.body.replace(/^\n+/, "").replace(/\s+$/, "");
  return cleanBody.length > 0
    ? `${headerLines.join("\n")}\n\n${cleanBody}\n`
    : `${headerLines.join("\n")}\n`;
}

export function stripFrontmatterOnly(rawMarkdown: string): string {
  const parsed = parseSkillFrontmatter(rawMarkdown);
  return parsed.hasFrontmatter ? parsed.body : rawMarkdown.replace(/\r\n/g, "\n");
}

export interface EffectiveRevInput {
  readonly originPinnedCommit: string | null;
  readonly sourcePath: string;
  readonly customMain: boolean;
  readonly name: string;
  readonly description: string;
  readonly mainContentIdentity: string;
  readonly overlays: ReadonlyArray<{
    readonly path: string;
    readonly status: "override" | "delete";
    readonly contentIdentity: string;
    readonly executable: boolean;
  }>;
  readonly requiresRevs: ReadonlyArray<{
    readonly skillId: string;
    readonly effectiveRev: string;
  }>;
}

export function computeEffectiveRev(input: EffectiveRevInput): string {
  const sortedOverlays = [...input.overlays].sort((a, b) => a.path.localeCompare(b.path));
  const sortedRequires = [...input.requiresRevs].sort((a, b) => a.skillId.localeCompare(b.skillId));
  const canonical = JSON.stringify({
    v: 2,
    commit: input.originPinnedCommit ?? null,
    sourcePath: input.sourcePath,
    customMain: input.customMain,
    name: input.name,
    description: input.description,
    main: input.mainContentIdentity,
    overlays: sortedOverlays,
    requires: sortedRequires,
  });
  return sha256Hex(canonical);
}

export function matchesProfiles(
  skillProfiles: ReadonlyArray<string>,
  allowedProfiles: ReadonlyArray<string> | undefined,
): boolean {
  if (!allowedProfiles || allowedProfiles.length === 0) {
    return true;
  }
  const effectiveSkillProfiles = skillProfiles.length > 0 ? skillProfiles : ["default"];
  return effectiveSkillProfiles.some((p) => allowedProfiles.includes(p));
}

export function matchesScenes(
  skillScenes: ReadonlyArray<string>,
  requiredScenes: ReadonlyArray<string> | undefined,
): boolean {
  if (!requiredScenes || requiredScenes.length === 0) {
    return true;
  }
  return skillScenes.some((s) => requiredScenes.includes(s));
}

/**
 * Four-tier strict collection boundaries:
 * 1. Effective skills = Skill.Enabled && (!Origin || Source.Enabled) && Kind !== "prompt" (unless explicitly requested)
 * 2. Machine catalog = Effective ∩ machineProfiles
 * 3. Default export = Machine candidates ∩ ExportRule.profiles ∩ DefaultContext=true (unless explicit scene/include_non_default)
 * 4. Materialized store closure = Target skills + transitive enabled Requires (never resurrects disabled skills, never adds to export)
 */
export function filterEffectiveSkills(
  skills: Iterable<SkillRecord>,
  sourcesById: ReadonlyMap<string, SourceRecord>,
): SkillRecord[] {
  const result: SkillRecord[] = [];
  for (const sk of skills) {
    if (!sk.enabled) continue;
    if (sk.kind === "prompt") continue;
    if (sk.originSourceId) {
      const src = sourcesById.get(sk.originSourceId);
      if (!src || !src.enabled) continue;
    }
    result.push(sk);
  }
  return result;
}

export function filterCatalogSkills(
  effectiveSkills: ReadonlyArray<SkillRecord>,
  machineProfiles?: ReadonlyArray<string>,
): SkillRecord[] {
  return effectiveSkills.filter((sk) => matchesProfiles(sk.profiles, machineProfiles));
}

export function selectExportSkills(
  catalogSkills: ReadonlyArray<SkillRecord>,
  target: ExportTarget,
): SkillRecord[] {
  const includeAll = target.include_all === true || target.include_non_default === true;
  const requireAlways = includeAll ? false : target.default_only !== false;
  const hasExplicitScene = Boolean(target.scenes && target.scenes.length > 0);
  return catalogSkills.filter((sk) => {
    if (!matchesProfiles(sk.profiles, target.profiles)) return false;
    if (!matchesScenes(sk.scenes, target.scenes)) return false;
    if (requireAlways && !hasExplicitScene && sk.visibility !== "always") return false;
    if (!includeAll && hasExplicitScene && sk.visibility === "manual") return false;
    return true;
  });
}

export function computeRequiresClosure(
  seedSkillIds: Iterable<string>,
  effectiveById: ReadonlyMap<string, SkillRecord>,
): { readonly closureIds: Set<string>; readonly missingOrDisabled: Map<string, string[]> } {
  const closureIds = new Set<string>();
  const missingOrDisabled = new Map<string, string[]>();
  const queue = [...seedSkillIds];

  while (queue.length > 0) {
    const currentId = queue.shift()!;
    if (closureIds.has(currentId)) continue;
    const sk = effectiveById.get(currentId);
    if (!sk) continue;
    closureIds.add(currentId);
    for (const reqId of sk.requiresIds) {
      if (!effectiveById.has(reqId)) {
        const list = missingOrDisabled.get(currentId) ?? [];
        list.push(reqId);
        missingOrDisabled.set(currentId, list);
        continue;
      }
      if (!closureIds.has(reqId)) {
        queue.push(reqId);
      }
    }
  }
  return { closureIds, missingOrDisabled };
}

export function isScriptLikePath(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  return (
    lower.endsWith(".sh") ||
    lower.endsWith(".bash") ||
    lower.endsWith(".zsh") ||
    lower.endsWith(".py") ||
    lower.endsWith(".ts") ||
    lower.endsWith(".mts") ||
    lower.endsWith(".js") ||
    lower.endsWith(".mjs") ||
    lower.endsWith(".cjs") ||
    lower.endsWith(".json") ||
    lower.endsWith(".yaml") ||
    lower.endsWith(".yml") ||
    lower.endsWith(".toml") ||
    lower.endsWith(".sql")
  );
}

export function inferCodeLanguage(filePath: string): string {
  const ext = filePath.split(".").pop()?.toLowerCase() ?? "";
  const map: Record<string, string> = {
    sh: "shell",
    bash: "bash",
    zsh: "shell",
    py: "python",
    ts: "typescript",
    mts: "typescript",
    js: "javascript",
    mjs: "javascript",
    cjs: "javascript",
    json: "json",
    yaml: "yaml",
    yml: "yaml",
    toml: "toml",
    sql: "sql",
    md: "markdown",
  };
  return map[ext] ?? "plain text";
}

export function normalizeOverlayFiles(files: Iterable<FileRecord>): FileRecord[] {
  const result: FileRecord[] = [];
  for (const f of files) {
    if (!f.path || f.path === "SKILL.md") continue;
    result.push(f);
  }
  return result.sort((a, b) => a.path.localeCompare(b.path));
}

export function computeSubtreeDigest(files: ReadonlyArray<MaterializedFile>): string {
  const canonicalItems = files
    .filter((f) => f.path !== ".ntn-tree-ready")
    .slice()
    .sort((a, b) => a.path.localeCompare(b.path))
    .map((f) => [f.path, sha256Hex(f.bytes), f.executable] as const);
  return sha256Hex(JSON.stringify(canonicalItems)).slice(0, 24);
}

export function extractSubtreeDigestFromIndex(markdown: string): string | null {
  const m = markdown.match(/Subtree\s+`([0-9a-f]{16,64})`/i);
  return m?.[1] ? m[1].toLowerCase() : null;
}

export function extractSubtreeDigestFromRevision(revision: string): string | null {
  const m = revision.match(/(?:^|-)sub:([0-9a-f]{16,64})$/i);
  return m?.[1] ? m[1].toLowerCase() : null;
}

export function formatSha256WithBase(sha256: string, baseSha256?: string): string {
  const cleanSha = sha256.trim().toLowerCase();
  const cleanBase = baseSha256?.trim().toLowerCase() ?? "";
  if (!cleanSha) return "";
  if (cleanBase && /^[0-9a-f]{64}$/.test(cleanBase)) {
    return `${cleanSha} (base:${cleanBase})`;
  }
  return cleanSha;
}

export function parseSha256WithBase(raw: string): {
  readonly sha256: string;
  readonly baseSha256?: string;
} {
  const trimmed = raw.trim();
  const m = trimmed.match(/^([0-9a-f]{64})(?:\s*\(base:([0-9a-f]{64})\))?$/i);
  if (!m) {
    return { sha256: trimmed };
  }
  return {
    sha256: m[1]!.toLowerCase(),
    ...(m[2] ? { baseSha256: m[2].toLowerCase() } : {}),
  };
}

export function selectDiscoverableSkills(
  catalogSkills: ReadonlyArray<SkillRecord>,
  target: ExportTarget,
): SkillRecord[] {
  if (target.router?.enabled === false) return [];
  if (target.include_all === true || target.include_non_default === true) return [];
  if (target.scenes && target.scenes.length > 0) return [];
  return catalogSkills.filter((sk) => {
    if (!matchesProfiles(sk.profiles, target.profiles)) return false;
    return sk.visibility === "discoverable";
  });
}

function sanitizeSceneSlug(raw: string): string {
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "general";
}

export function synthesizeSkillCatalogPackage(args: {
  readonly routerName: string;
  readonly discoverableEntries: ReadonlyArray<CatalogEntry>;
  readonly allEntriesById: ReadonlyMap<string, CatalogEntry>;
}): { readonly effectiveRev: string; readonly files: ReadonlyArray<MaterializedFile> } {
  const enc = new TextEncoder();
  const sorted = [...args.discoverableEntries].sort((a, b) => {
    if (a.kind === "router" && b.kind !== "router") return -1;
    if (a.kind !== "router" && b.kind === "router") return 1;
    return a.name.localeCompare(b.name);
  });

  const formatHowToLoad = (e: CatalogEntry): string => {
    if (e.materializedPath) {
      return `Read \`${e.materializedPath}/SKILL.md\``;
    }
    return `Run \`ntn-skills load "${e.name}" --path-only </dev/null\` then read \`<dir>/SKILL.md\``;
  };

  const formatEntryBullet = (e: CatalogEntry): string => {
    const reqNames = e.requiresIds
      .map((id) => args.allEntriesById.get(id)?.name)
      .filter((n): n is string => Boolean(n));
    const kindBadge = e.kind === "router" ? " `[strategy-router]`" : "";
    const desc = e.description.replace(/\s+/g, " ").trim() || "(no description)";
    const lines = [`- **${e.name}**${kindBadge}: ${desc}`, `  - Entry: ${formatHowToLoad(e)}`];
    if (reqNames.length > 0) {
      lines.push(`  - Requires: ${reqNames.map((n) => `\`${n}\``).join(", ")}`);
    }
    return lines.join("\n");
  };

  const groups = new Map<string, CatalogEntry[]>();
  for (const e of sorted) {
    const keys = e.scenes.length > 0 ? e.scenes.map(sanitizeSceneSlug) : ["general"];
    for (const k of new Set(keys)) {
      const list = groups.get(k) ?? [];
      list.push(e);
      groups.set(k, list);
    }
  }

  const orderedGroupKeys = [...groups.keys()].sort((a, b) => {
    if (a === "general") return 1;
    if (b === "general") return -1;
    return a.localeCompare(b);
  });

  const files: MaterializedFile[] = [];
  const groupSummaryLines: string[] = [];

  for (const gk of orderedGroupKeys) {
    const items = groups.get(gk)!;
    const relPath = `references/${gk}.md`;
    const sampleNames = items
      .slice(0, 5)
      .map((i) => `\`${i.name}\``)
      .join(", ");
    groupSummaryLines.push(
      `| \`${gk}\` | ${items.length} | [references/${gk}.md](${relPath}) | ${sampleNames}${items.length > 5 ? ", ..." : ""} |`,
    );

    const refMd = [
      `# ${args.routerName} — ${gk} (${items.length})`,
      "",
      "Read the target skill's `SKILL.md` directly when a local `store/` path is listed, or materialize it on demand via `ntn-skills load`.",
      "",
      ...items.map(formatEntryBullet),
      "",
    ].join("\n");
    files.push({
      path: relPath,
      bytes: enc.encode(refMd),
      executable: false,
    });
  }

  const strategyRouters = sorted.filter((e) => e.kind === "router");
  const routerSection =
    strategyRouters.length > 0
      ? [
          "## 1. Domain Strategy Routers (Check First)",
          "",
          ...strategyRouters.map(formatEntryBullet),
          "",
        ]
      : [];

  const mainMd = [
    "---",
    `name: ${JSON.stringify(args.routerName)}`,
    `description: ${JSON.stringify(
      `Local directory of ${sorted.length} discoverable on-demand skills grouped by domain/scene. Read this catalog whenever a task touches a specialized workflow, tool, or domain not covered by top-level always-visible skills.`,
    )}`,
    "---",
    "",
    `# ${args.routerName} (${sorted.length} Discoverable Skills)`,
    "",
    "Use this local index to discover and load specialized skills without cluttering default context:",
    "1. Check **Strategy Routers** below (if any match your domain) or open the matching domain file under `references/`.",
    '2. Follow the **Entry** instruction for the chosen skill (`Read` its immutable `SKILL.md` path directly, or run `ntn-skills load "<name>" --path-only </dev/null` if not yet materialized).',
    "",
    ...routerSection,
    "## Domain Index",
    "",
    "| Domain / Scene | Count | Index File | Highlights |",
    "| :--- | :---: | :--- | :--- |",
    ...groupSummaryLines,
    "",
  ].join("\n");

  files.unshift({
    path: "SKILL.md",
    bytes: enc.encode(mainMd),
    executable: false,
  });

  const effectiveRev = sha256Hex(JSON.stringify(files.map((f) => [f.path, sha256Hex(f.bytes)])));
  return { effectiveRev, files };
}
