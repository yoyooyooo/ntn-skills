import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as nodePath from "node:path";
import {
  type CatalogEntry,
  type LoadedSkillResult,
  type SkillEntrypointResolution,
  type SkillPacketFileSummary,
  collectSkillPacketInventory,
  formatCatalogEntryInventoryBadge,
  formatCatalogEntryQualifiedName,
  normalizeSkillSlug,
  normalizeUuid,
  parseSkillFrontmatter,
  resolveStorePaths,
  sha256Hex,
} from "@ntn-skills/core";

export interface UnmanagedLocalSkillEntry {
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly dir: string;
  readonly realDir: string;
  readonly markdown: string;
  readonly revHash: string;
  readonly packetFiles: ReadonlyArray<SkillPacketFileSummary>;
  readonly entrypointResolution: SkillEntrypointResolution;
  readonly scopeLabel: "workspace" | "user";
}

export function makeFileIdentityKey(
  libraryId: string,
  skillId: string,
  effectiveRev: string,
  relPath = "SKILL.md",
): string {
  const cleanRel =
    relPath
      .trim()
      .replace(/\\/g, "/")
      .replace(/^(?:\.\/)+/, "") || "SKILL.md";
  return `${normalizeUuid(libraryId)}:${normalizeUuid(skillId)}:${effectiveRev}:${cleanRel}`;
}

export function makeLocalFileIdentityKey(
  realDir: string,
  revHash: string,
  relPath = "SKILL.md",
): string {
  const cleanRel =
    relPath
      .trim()
      .replace(/\\/g, "/")
      .replace(/^(?:\.\/)+/, "") || "SKILL.md";
  return `local:${realDir}:${revHash}:${cleanRel}`;
}

export function hasActiveCatalogFileIdentity(
  activeSet: ReadonlySet<string>,
  libraryId: string,
  skillId: string,
  effectiveRev: string,
  relPath = "SKILL.md",
): boolean {
  const cleanRel =
    relPath
      .trim()
      .replace(/\\/g, "/")
      .replace(/^(?:\.\/)+/, "") || "SKILL.md";
  const fourTuple = makeFileIdentityKey(libraryId, skillId, effectiveRev, cleanRel);
  if (activeSet.has(fourTuple)) return true;
  if (cleanRel === "SKILL.md") {
    const legacyThreeTuple = `${normalizeUuid(libraryId)}:${normalizeUuid(skillId)}:${effectiveRev}`;
    return activeSet.has(legacyThreeTuple);
  }
  return false;
}

export function hasActiveLocalFileIdentity(
  activeSet: ReadonlySet<string>,
  realDir: string,
  revHash: string,
  relPath = "SKILL.md",
): boolean {
  const cleanRel =
    relPath
      .trim()
      .replace(/\\/g, "/")
      .replace(/^(?:\.\/)+/, "") || "SKILL.md";
  const fourTuple = makeLocalFileIdentityKey(realDir, revHash, cleanRel);
  if (activeSet.has(fourTuple)) return true;
  if (cleanRel === "SKILL.md") {
    return activeSet.has(`local:${realDir}:${revHash}`);
  }
  return false;
}

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export function formatStandaloneSupportingFileBlock(args: {
  readonly skillName: string;
  readonly dir: string;
  readonly path: string;
  readonly content: string;
}): string {
  const safeContent = args.content.trimEnd().replace(/<\/(skill(?:-file)?)(?=[\s>])/gi, "&lt;/$1");
  return `<skill-file skill="${escapeXmlAttr(args.skillName)}" dir="${escapeXmlAttr(args.dir)}" path="${escapeXmlAttr(args.path)}">\n${safeContent}\n</skill-file>`;
}

export async function isManagedExportDirOrLink(dir: string): Promise<boolean> {
  const copyMarker = await fsp
    .stat(nodePath.join(dir, ".ntn-managed-copy.json"))
    .then((st) => st.isFile())
    .catch(() => false);
  if (copyMarker) return true;
  const lst = await fsp.lstat(dir).catch(() => null);
  if (!lst?.isSymbolicLink()) return false;
  const paths = resolveStorePaths();
  const [realDir, realStore, realByName, realBySource] = await Promise.all([
    fsp.realpath(dir).catch(() => null),
    fsp.realpath(paths.storeRoot).catch(() => nodePath.resolve(paths.storeRoot)),
    fsp.realpath(paths.byNameRoot).catch(() => nodePath.resolve(paths.byNameRoot)),
    fsp.realpath(paths.bySourceRoot).catch(() => nodePath.resolve(paths.bySourceRoot)),
  ]);
  if (!realDir) return false;
  const isUnder = (root: string) =>
    realDir === root || realDir.startsWith(`${root}${nodePath.sep}`);
  return isUnder(realStore) || isUnder(realByName) || isUnder(realBySource);
}

export async function discoverUnmanagedLocalSkills(
  cwd: string,
): Promise<Map<string, UnmanagedLocalSkillEntry>> {
  const out = new Map<string, UnmanagedLocalSkillEntry>();
  const homeDir = process.env.HOME?.trim() || os.homedir();
  const resolvedCwd = nodePath.resolve(cwd);
  const resolvedHome = nodePath.resolve(homeDir);
  const sameAsHome =
    resolvedCwd === resolvedHome ||
    (await Promise.all([
      fsp.realpath(resolvedCwd).catch(() => resolvedCwd),
      fsp.realpath(resolvedHome).catch(() => resolvedHome),
    ]).then(([a, b]) => a === b));

  const roots: Array<{ readonly dir: string; readonly scope: "workspace" | "user" }> = [
    ...(sameAsHome
      ? []
      : [
          { dir: nodePath.join(resolvedCwd, ".pi", "skills"), scope: "workspace" as const },
          { dir: nodePath.join(resolvedCwd, ".agents", "skills"), scope: "workspace" as const },
          { dir: nodePath.join(resolvedCwd, ".claude", "skills"), scope: "workspace" as const },
        ]),
    { dir: nodePath.join(resolvedHome, ".pi", "agent", "skills"), scope: "user" as const },
    { dir: nodePath.join(resolvedHome, ".agents", "skills"), scope: "user" as const },
    { dir: nodePath.join(resolvedHome, ".claude", "skills"), scope: "user" as const },
  ];

  const seenRealDirs = new Set<string>();
  for (const r of roots) {
    const dirents = await fsp.readdir(r.dir, { withFileTypes: true }).catch(() => []);
    dirents.sort((a, b) => a.name.localeCompare(b.name));
    for (const d of dirents) {
      if (d.name.startsWith(".")) continue;
      const fullDir = nodePath.join(r.dir, d.name);
      if (await isManagedExportDirOrLink(fullDir)) continue;
      const mdPath = nodePath.join(fullDir, "SKILL.md");
      const md = await fsp.readFile(mdPath, "utf8").catch(() => null);
      if (md === null) continue;
      const realDir = await fsp.realpath(fullDir).catch(() => nodePath.resolve(fullDir));
      const parsed = parseSkillFrontmatter(md);
      const rawName = (parsed.hasFrontmatter && parsed.name?.trim()) || d.name;
      const slug = normalizeSkillSlug(rawName) || normalizeSkillSlug(d.name) || d.name;
      if (out.has(slug) || seenRealDirs.has(realDir)) continue;
      seenRealDirs.add(realDir);
      const description =
        (parsed.hasFrontmatter && parsed.description?.trim()) || "Local unmanaged skill";
      const inv = await collectSkillPacketInventory(realDir, rawName).catch(() => ({
        packetFiles: [] as ReadonlyArray<SkillPacketFileSummary>,
        entrypointResolution: { kind: "none" as const, candidates: [] as ReadonlyArray<string> },
      }));
      const revHash = sha256Hex(
        `${md}\u0000${inv.packetFiles.map((f) => `${f.path}:${f.sizeBytes}:${f.executable}`).join("|")}`,
      ).slice(0, 16);
      const rec: UnmanagedLocalSkillEntry = {
        slug,
        name: rawName,
        description,
        dir: fullDir,
        realDir,
        markdown: md,
        revHash,
        packetFiles: inv.packetFiles,
        entrypointResolution: inv.entrypointResolution,
        scopeLabel: r.scope,
      };
      out.set(slug, rec);
      if (d.name !== slug && !out.has(d.name)) {
        out.set(d.name, rec);
      }
    }
  }
  return out;
}

export function localSkillToLoadedResult(local: UnmanagedLocalSkillEntry): LoadedSkillResult {
  const syntheticEntry: CatalogEntry = {
    libraryId: "00000000-0000-4000-8000-000000000000",
    skillId: `local-${sha256Hex(local.realDir).slice(0, 24)}`,
    name: local.name,
    description: local.description,
    enabled: true,
    status: "active",
    visibility: "always",
    profiles: ["local"],
    scenes: ["local"],
    requiresIds: [],
    originSourceId: null,
    originSourceName: "Local Unmanaged",
    originSourceSlug: "local",
    originRepoUrl: null,
    originRef: null,
    originPinnedCommit: null,
    sourcePath: local.dir,
    customMain: false,
    revision: local.revHash,
    previewHash: local.revHash,
    effectiveRev: local.revHash,
    materializedPath: local.realDir,
    fileCount: local.packetFiles.length,
    scriptCount: local.entrypointResolution.candidates.length,
    warnings: [],
    overlays: [],
    lastEditedTime: "",
  };
  return {
    entry: syntheticEntry,
    storeDir: local.realDir,
    displayDir: local.dir,
    skillMarkdownPath: nodePath.join(local.dir, "SKILL.md"),
    skillMarkdown: local.markdown,
    requiresPaths: {},
    packetFiles: local.packetFiles,
    entrypointResolution: local.entrypointResolution,
  };
}

export function formatLocalSkillFindLines(args: {
  readonly localSkills: ReadonlyMap<string, UnmanagedLocalSkillEntry>;
  readonly query?: string;
  readonly catalogEntries: ReadonlyArray<CatalogEntry>;
}): string[] {
  const uniqueLocals = new Map<string, UnmanagedLocalSkillEntry>();
  for (const item of args.localSkills.values()) {
    if (!uniqueLocals.has(item.realDir)) uniqueLocals.set(item.realDir, item);
  }
  const q = (args.query ?? "").trim().toLowerCase();
  const qTokens = q ? q.split(/\s+/).filter(Boolean) : [];
  const lines: string[] = [];
  for (const loc of [...uniqueLocals.values()].sort((a, b) => a.slug.localeCompare(b.slug))) {
    if (qTokens.length > 0) {
      const hay = `${loc.slug} ${loc.name} ${loc.description} local ${loc.dir}`.toLowerCase();
      if (!qTokens.every((tok) => hay.includes(tok))) continue;
    }
    const shadowed = args.catalogEntries
      .filter(
        (ce) =>
          ce.enabled &&
          (ce.name.toLowerCase() === loc.name.toLowerCase() ||
            (normalizeSkillSlug(ce.name) || ce.name) === loc.slug),
      )
      .map((ce) => formatCatalogEntryQualifiedName(ce, true));
    const shadowBadge =
      shadowed.length > 0 ? `[local · shadows ${shadowed.join(", ")}]` : "[local]";
    const invBadge = formatCatalogEntryInventoryBadge({
      fileCount: loc.packetFiles.length,
      scriptCount: loc.entrypointResolution.candidates.length,
    });
    const invPart = invBadge ? ` ${invBadge}` : "";
    const shortDesc =
      loc.description.length > 180 ? `${loc.description.slice(0, 177)}...` : loc.description;
    lines.push(`- ${loc.slug}${invPart} ${shadowBadge}: ${shortDesc}`);
  }
  return lines;
}

export type ParsedDollarSkillRef =
  | { readonly kind: "source_index"; readonly sourceKey: string }
  | { readonly kind: "bare_skill"; readonly skillName: string; readonly subpath?: string }
  | {
      readonly kind: "scoped_skill";
      readonly sourceKey: string;
      readonly skillName: string;
      readonly subpath?: string;
    };

export function parseDollarSkillReference(args: {
  readonly rawToken: string;
  readonly isKnownSource: (seg: string) => boolean;
  readonly isKnownLocalOrBareSkill: (seg: string) => boolean;
}): ParsedDollarSkillRef {
  const token = args.rawToken.trim();
  if (token.endsWith("/") || token.endsWith("/*")) {
    return { kind: "source_index", sourceKey: token.replace(/\/\*?$/, "") };
  }
  const parts = token.split("/").filter(Boolean);
  if (parts.length <= 1) {
    return { kind: "bare_skill", skillName: token };
  }
  const seg0 = parts[0]!;
  const seg1 = parts[1]!;
  const seg0Lower = seg0.toLowerCase();
  const seg0IsSource = seg0Lower === "native" || seg0Lower === "local" || args.isKnownSource(seg0);
  if (parts.length === 2) {
    if (seg0IsSource) {
      return { kind: "scoped_skill", sourceKey: seg0, skillName: seg1 };
    }
    return { kind: "bare_skill", skillName: seg0, subpath: seg1 };
  }
  // 3+ segments: when seg0 is a known source ('native', 'local', or catalog source), treat as $source/skill/subpath
  if (seg0IsSource) {
    return {
      kind: "scoped_skill",
      sourceKey: seg0,
      skillName: seg1,
      subpath: parts.slice(2).join("/"),
    };
  }
  return {
    kind: "bare_skill",
    skillName: seg0,
    subpath: parts.slice(1).join("/"),
  };
}

const GUARDED_WRITE_TOOL_NAMES = new Set([
  "write",
  "edit",
  "multi_edit",
  "write_file",
  "edit_file",
  "create_file",
  "replace_in_file",
  "apply_patch",
  "patch",
  "delete_file",
]);

function extractWriteToolTargetPaths(input: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const key of ["file_path", "path", "target_file", "filePath", "filename"]) {
    const val = input[key];
    if (typeof val === "string" && val.trim()) out.push(val.trim());
  }
  if (Array.isArray(input.edits)) {
    for (const item of input.edits) {
      if (item && typeof item === "object") {
        for (const k of ["file_path", "path", "filePath"]) {
          const v = (item as Record<string, unknown>)[k];
          if (typeof v === "string" && v.trim()) out.push(v.trim());
        }
      }
    }
  }
  return out;
}

function resolveNearestExistingRealpathSync(absTarget: string): {
  readonly existingAbs: string;
  readonly realExisting: string;
  readonly remainder: string;
} | null {
  let current = nodePath.resolve(absTarget);
  const tailSegments: string[] = [];
  while (true) {
    try {
      const realExisting = fs.realpathSync(current);
      return {
        existingAbs: current,
        realExisting,
        remainder: tailSegments.reverse().join(nodePath.sep),
      };
    } catch {
      const parent = nodePath.dirname(current);
      if (parent === current) return null;
      tailSegments.push(nodePath.basename(current));
      current = parent;
    }
  }
}

function isSameOrDescendantPath(candidate: string, root: string): boolean {
  return candidate === root || candidate.startsWith(`${root}${nodePath.sep}`);
}

function findSealedManagedCopyAncestorSync(absTarget: string): {
  readonly dir: string;
  readonly qualifiedName: string | null;
} | null {
  let current = nodePath.resolve(absTarget);
  while (true) {
    const markerPath = nodePath.join(current, ".ntn-managed-copy.json");
    try {
      const st = fs.statSync(markerPath);
      if (st.isFile()) {
        try {
          const raw = JSON.parse(fs.readFileSync(markerPath, "utf8")) as {
            writable?: unknown;
            qualifiedName?: unknown;
            skillName?: unknown;
          };
          if (raw.writable === true) return null;
          const qn =
            (typeof raw.qualifiedName === "string" && raw.qualifiedName.trim()) ||
            (typeof raw.skillName === "string" && raw.skillName.trim()) ||
            nodePath.basename(current);
          return { dir: current, qualifiedName: qn };
        } catch {
          // Fail closed if .ntn-managed-copy.json exists as a file but is corrupted/unreadable
          return { dir: current, qualifiedName: nodePath.basename(current) };
        }
      }
    } catch {
      // keep walking upward
    }
    const parent = nodePath.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

export function inspectManagedReadOnlyWriteGuard(args: {
  readonly toolName: string;
  readonly input: Record<string, unknown> | undefined;
  readonly cwd: string;
  readonly lookupSkillNameById?: (skillId: string) => string | undefined;
}): { readonly block: true; readonly reason: string } | undefined {
  const normalizedTool = args.toolName.trim().toLowerCase();
  if (!GUARDED_WRITE_TOOL_NAMES.has(normalizedTool) || !args.input) return undefined;

  const rawTargets = extractWriteToolTargetPaths(args.input);
  if (rawTargets.length === 0) return undefined;

  const storePaths = resolveStorePaths();
  const projectRealpathSync = (p: string): string => {
    const abs = nodePath.resolve(p);
    const nearest = resolveNearestExistingRealpathSync(abs);
    if (!nearest) return abs;
    return nearest.remainder
      ? nodePath.join(nearest.realExisting, nearest.remainder)
      : nearest.realExisting;
  };
  const realWorkRoot = projectRealpathSync(storePaths.workRoot);
  const realStoreRoot = projectRealpathSync(storePaths.storeRoot);
  const realByNameRoot = projectRealpathSync(storePaths.byNameRoot);
  const realBySourceRoot = projectRealpathSync(storePaths.bySourceRoot);
  const home = process.env.HOME?.trim() || os.homedir();

  for (const raw of rawTargets) {
    let cleaned = raw.trim();
    if (cleaned === "~") cleaned = home;
    else if (cleaned.startsWith("~/") || cleaned.startsWith("~\\")) {
      cleaned = nodePath.join(home, cleaned.slice(2));
    }
    const absTarget = nodePath.isAbsolute(cleaned)
      ? nodePath.resolve(cleaned)
      : nodePath.resolve(args.cwd || process.cwd(), cleaned);

    // 1. Explicitly ALLOW real files inside work/<name>-<hash>/** (strictly checked on projected realpath so symlinks inside work/ pointing into store/ or sealed :copy cannot bypass the guard!)
    const nearest = resolveNearestExistingRealpathSync(absTarget);
    const projectedReal = nearest
      ? nearest.remainder
        ? nodePath.join(nearest.realExisting, nearest.remainder)
        : nearest.realExisting
      : absTarget;
    if (isSameOrDescendantPath(projectedReal, realWorkRoot)) {
      continue;
    }

    // 2. Check sealed `:copy` directory marker (allowing `:copy:writable`)
    const sealedCopy =
      findSealedManagedCopyAncestorSync(absTarget) ??
      (nearest ? findSealedManagedCopyAncestorSync(projectedReal) : null);
    if (sealedCopy) {
      const targetName = sealedCopy.qualifiedName ?? "<skill>";
      return {
        block: true,
        reason: `Blocked write to read-only managed skill copy '${sealedCopy.dir}'. Modify via: ntn-skills edit "${targetName}" -> test -> ntn-skills push "${targetName}".`,
      };
    }

    // 3. Check if resolved realpath lands inside storeRoot, byNameRoot, or bySourceRoot (catches managed export symlinks too!)
    if (
      isSameOrDescendantPath(projectedReal, realStoreRoot) ||
      isSameOrDescendantPath(projectedReal, realByNameRoot) ||
      isSameOrDescendantPath(projectedReal, realBySourceRoot)
    ) {
      let inferredName = "<skill>";
      if (isSameOrDescendantPath(projectedReal, realStoreRoot)) {
        const rel = nodePath.relative(realStoreRoot, projectedReal).split(nodePath.sep);
        const maybeSkillId = rel[1];
        if (maybeSkillId) {
          const fromLookup = args.lookupSkillNameById?.(normalizeUuid(maybeSkillId));
          if (fromLookup) {
            inferredName = fromLookup;
          } else {
            const mdCandidate = rel[2]
              ? nodePath.join(realStoreRoot, rel[0]!, maybeSkillId, rel[2], "SKILL.md")
              : "";
            if (mdCandidate) {
              try {
                const parsed = parseSkillFrontmatter(fs.readFileSync(mdCandidate, "utf8"));
                if (parsed.name?.trim()) inferredName = parsed.name.trim();
              } catch {
                // fallback
              }
            }
          }
        }
      }
      return {
        block: true,
        reason: `Blocked write to read-only managed skill snapshot '${raw}'. Modify via: ntn-skills edit "${inferredName}" -> test -> ntn-skills push "${inferredName}".`,
      };
    }
  }

  return undefined;
}
