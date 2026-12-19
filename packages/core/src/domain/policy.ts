import { createHash } from "node:crypto";
import * as nodePath from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Effect } from "effect";
import { ConfigError, ConflictError, NotFoundError } from "./errors.ts";
import type {
  CatalogEntry,
  ConfigFile,
  ExportMode,
  ExportTarget,
  FileRecord,
  LibrarySnapshotState,
  MaterializedFile,
  SkillRecord,
  SourceRecord,
} from "./models.ts";

export const VENDOR_TAMED_SENTINEL_FILE = ".ntn-vendor-tamed.json";

export const IGNORED_MANAGED_COPY_BASENAMES: ReadonlySet<string> = new Set([
  ".ntn-manifest.json",
  ".ntn-managed-copy.json",
  VENDOR_TAMED_SENTINEL_FILE,
  ".DS_Store",
  "Thumbs.db",
  "desktop.ini",
]);

export function parseExportDirSpec(
  rawSpec: string,
  defaultMode: ExportMode = "symlink",
  explicitWritable?: boolean,
): {
  readonly dir: string;
  readonly mode: ExportMode;
  readonly writable?: boolean;
} {
  const trimmed = rawSpec.trim();
  if (trimmed.endsWith(":copy:writable")) {
    return {
      dir: trimmed.slice(0, -":copy:writable".length),
      mode: "copy",
      writable: explicitWritable ?? true,
    };
  }
  if (trimmed.endsWith(":copy:readonly")) {
    return {
      dir: trimmed.slice(0, -":copy:readonly".length),
      mode: "copy",
      ...(explicitWritable ? { writable: true } : {}),
    };
  }
  if (trimmed.endsWith(":copy")) {
    return {
      dir: trimmed.slice(0, -5),
      mode: "copy",
      ...(explicitWritable ? { writable: true } : {}),
    };
  }
  if (trimmed.endsWith(":symlink")) {
    return { dir: trimmed.slice(0, -8), mode: "symlink" };
  }
  return {
    dir: trimmed,
    mode: defaultMode,
    ...(defaultMode === "copy" && explicitWritable ? { writable: true } : {}),
  };
}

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

export function hasInvalidRootPrefixTraversal(raw?: string | null): boolean {
  if (!raw) return false;
  for (const part of raw.split(",")) {
    const cleaned = part.trim().replace(/\\/g, "/");
    if (!cleaned) continue;
    if (cleaned.split("/").some((seg) => seg === "..")) {
      return true;
    }
  }
  return false;
}

export function parseRootPrefixes(raw?: string | null): ReadonlyArray<string> {
  if (!raw) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const part of raw.split(",")) {
    const cleaned = part
      .trim()
      .replace(/\\/g, "/")
      .replace(/\/{2,}/g, "/")
      .replace(/^\.\/+|^\/+|\/+$/g, "")
      .split("/")
      .filter((seg) => seg.length > 0 && seg !== "." && seg !== "..")
      .join("/");
    if (!cleaned || cleaned === ".") continue;
    if (!seen.has(cleaned)) {
      seen.add(cleaned);
      out.push(cleaned);
    }
  }
  return out;
}

export function normalizeRootPrefixSpec(raw?: string | null): string {
  return parseRootPrefixes(raw).join(",");
}

export function parseNestedSkillRootPattern(segment: string): { readonly prefix: string } | null {
  const segs = segment.split("/");
  if (segs.length < 2) return null;
  if (segs[segs.length - 1] !== "skill" || segs[segs.length - 2] !== "*") return null;
  const base = segs.slice(0, -2);
  if (base.some((s) => s.length === 0 || s.includes("*"))) return null;
  return { prefix: base.join("/") };
}

export function describeInvalidRootPrefix(raw?: string | null): string | null {
  if (!raw) return null;
  if (hasInvalidRootPrefixTraversal(raw)) {
    return `Invalid --root prefix '${raw}': parent traversal ('..') is not allowed.`;
  }
  for (const prefix of parseRootPrefixes(raw)) {
    if (!prefix.includes("*")) continue;
    if (!parseNestedSkillRootPattern(prefix)) {
      return `Invalid --root prefix '${raw}': '*' is only allowed as the single wildcard segment in '*/skill' or '<prefix>/*/skill' (rejected '${prefix}').`;
    }
  }
  return null;
}

function sourcePathWithinOneRootPrefix(cleanDir: string, prefix: string): boolean {
  const nested = parseNestedSkillRootPattern(prefix);
  if (nested) {
    const base = nested.prefix ? nested.prefix.split("/") : [];
    const dirSegs = cleanDir.split("/");
    if (dirSegs.length < base.length + 2) return false;
    for (let i = 0; i < base.length; i++) {
      if (dirSegs[i] !== base[i]) return false;
    }
    const parent = dirSegs[base.length] ?? "";
    if (!parent || parent === "." || parent === ".." || parent.includes("*")) return false;
    return dirSegs[base.length + 1] === "skill";
  }
  if (prefix.includes("*")) return false;
  return cleanDir === prefix || cleanDir.startsWith(`${prefix}/`);
}

export function isPathWithinRootPrefixes(
  sourcePath: string,
  rootPrefixSpec?: string | null,
): boolean {
  const prefixes = parseRootPrefixes(rootPrefixSpec);
  if (prefixes.length === 0) return true;
  const trimmed = sourcePath.trim();
  if (!trimmed) return false;
  const cleanDir =
    trimmed
      .replace(/\\/g, "/")
      .replace(/\/{2,}/g, "/")
      .replace(/^\.\/+|^\/+|\/+$/g, "") || ".";
  if (cleanDir === ".") return false;
  return prefixes.some((p) => sourcePathWithinOneRootPrefix(cleanDir, p));
}

export function expandRootPrefixForPaths(
  currentRootPrefix: string | undefined | null,
  candidatePaths: ReadonlyArray<string>,
): string | null {
  const existing = parseRootPrefixes(currentRootPrefix);
  if (existing.length === 0) return null;
  let merged = existing.join(",");
  let changed = false;
  for (const rawPath of candidatePaths) {
    const normCandidates = parseRootPrefixes(rawPath);
    if (normCandidates.length === 0) continue;
    const cleanPath = normCandidates[0]!;
    if (!isPathWithinRootPrefixes(cleanPath, merged)) {
      merged = normalizeRootPrefixSpec(`${merged},${cleanPath}`);
      changed = true;
    }
  }
  return changed ? merged : null;
}

export function libShortHash(libraryId: string): string {
  return normalizeUuid(libraryId).replace(/-/g, "").slice(0, 8);
}

export const SKILL_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const EXTERNAL_MANAGED_SKILL_COMMENT_RE = /<!--\s*([a-z0-9_.-]+)-managed-skill\b/i;
export const EXTERNAL_SKILLS_MARKER_FILE_RE = /^\.([a-z0-9_.-]*)-skills\.marker$/i;

export function extractExternalManagedSkillComment(
  headText: string,
): { readonly manager: string; readonly matchedComment: string } | null {
  const m = headText.match(EXTERNAL_MANAGED_SKILL_COMMENT_RE);
  if (!m?.[1]) return null;
  return {
    manager: m[1].trim().toLowerCase(),
    matchedComment: m[0],
  };
}

export function matchesSimpleGlob(candidate: string, pattern: string): boolean {
  const trimmedCandidate = candidate.trim();
  const trimmedPattern = pattern.trim();
  if (!trimmedCandidate || !trimmedPattern) return false;
  const escaped = trimmedPattern.replace(/[.+^${}()|[\]\\?]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`, "i").test(trimmedCandidate);
}

export function matchesAnySimpleGlob(candidate: string, patterns?: ReadonlyArray<string>): boolean {
  if (!patterns || patterns.length === 0) return false;
  return patterns.some((p) => matchesSimpleGlob(candidate, p));
}

export function isValidSkillSlug(raw: string): boolean {
  return SKILL_SLUG_RE.test(raw);
}

export function normalizeSkillSlug(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

export function resolveCanonicalSkillName(preferred?: string, fallback?: string): string {
  const pref = (preferred ?? "").trim();
  if (pref && isValidSkillSlug(pref)) return pref;
  const isAsciiOnly = pref.length > 0 && /^[\x20-\x7E]+$/.test(pref);
  if (isAsciiOnly) {
    const prefSlug = normalizeSkillSlug(pref);
    if (prefSlug) return prefSlug;
  }
  const fbSlug = normalizeSkillSlug(fallback ?? "");
  if (fbSlug) return fbSlug;
  return normalizeSkillSlug(pref);
}

export interface ParsedGitRemoteUrl {
  readonly raw: string;
  readonly normalizedUrl: string;
  readonly scheme: "https" | "http" | "ssh" | "git" | "file" | "unknown";
  readonly user: string | null;
  readonly host: string;
  readonly port: string | null;
  readonly pathSegments: ReadonlyArray<string>;
  readonly filePath: string | null;
  readonly originOrigin: string | null;
}

export interface ParsedGitPrRemote {
  readonly scheme: "https" | "http" | "ssh" | "file";
  readonly host: string;
  readonly originOrigin: string | null;
  readonly ownerRepo: string;
}

export function extractFileUrlPath(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!/^file:(?:\/\/|\/)/i.test(trimmed)) return null;
  try {
    return nodePath.resolve(fileURLToPath(trimmed));
  } catch {
    try {
      return nodePath.resolve(decodeURIComponent(new URL(trimmed).pathname));
    } catch {
      const fallback = trimmed.replace(/^file:(?:\/\/)?/i, "");
      return fallback ? nodePath.resolve(fallback) : null;
    }
  }
}

export function hasEmbeddedHttpCredentials(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!/^https?:\/\//i.test(trimmed)) return false;
  if (/^https?:\/\/[^/@\s]*:[^/@\s]+@/i.test(trimmed)) return true;
  try {
    const u = new URL(trimmed);
    return Boolean(u.password);
  } catch {
    return false;
  }
}

export function redactUrlCredentials(text: string): string {
  if (!text) return text;
  return text.replace(
    /(https?:\/\/)([^/@\s:]*):([^/@\s]+)@/gi,
    (_match, scheme: string, user: string) => `${scheme}${user}:***@`,
  );
}

function splitCleanRepoPathSegments(rawPath: string): ReadonlyArray<string> {
  let decoded = rawPath;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    // preserve rawPath if malformed percent escape
  }
  return decoded
    .replace(/\\/g, "/")
    .replace(/[#?].*$/, "")
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "")
    .replace(/\/+$/, "")
    .split("/")
    .filter(Boolean);
}

export function parseGitRemoteUrl(rawUrl?: string | null): ParsedGitRemoteUrl | null {
  const trimmed = rawUrl?.trim() ?? "";
  if (!trimmed) return null;

  const isFileUri = /^file:(?:\/\/|\/)/i.test(trimmed);
  const isLocalPath =
    !isFileUri &&
    (trimmed.startsWith("/") ||
      trimmed.startsWith("./") ||
      trimmed.startsWith("../") ||
      trimmed.startsWith("~/") ||
      /^[A-Za-z]:[\\/]/.test(trimmed));
  if (isFileUri || isLocalPath) {
    const filePath = isFileUri
      ? extractFileUrlPath(trimmed)
      : trimmed.startsWith("~/")
        ? trimmed
        : nodePath.resolve(trimmed);
    if (!filePath) return null;
    const segs = filePath
      .replace(/\\/g, "/")
      .replace(/\/+$/, "")
      .replace(/\.git$/i, "")
      .replace(/\/+$/, "")
      .split("/")
      .filter(Boolean);
    const normalizedUrl =
      isFileUri && !/^file:\/\//i.test(trimmed) ? pathToFileURL(filePath).toString() : trimmed;
    return {
      raw: trimmed,
      normalizedUrl,
      scheme: "file",
      user: null,
      host: "",
      port: null,
      pathSegments: segs,
      filePath,
      originOrigin: null,
    };
  }

  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    try {
      const u = new URL(trimmed);
      const proto = u.protocol.replace(/:$/, "").toLowerCase();
      const scheme: ParsedGitRemoteUrl["scheme"] =
        proto === "https" || proto === "http" || proto === "ssh" || proto === "git"
          ? proto
          : "unknown";
      const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
      const port = u.port || null;
      let user: string | null = null;
      if (u.username) {
        try {
          user = decodeURIComponent(u.username);
        } catch {
          user = u.username;
        }
      }
      let normalizedUrl = trimmed;
      if (
        (scheme === "https" || scheme === "http") &&
        (Boolean(u.password) || /^https?:\/\/[^/@\s]*:[^/@\s]+@/i.test(trimmed))
      ) {
        const sanitized = new URL(trimmed);
        sanitized.password = "";
        normalizedUrl = sanitized.toString();
        if (
          !trimmed.endsWith("/") &&
          sanitized.pathname === "/" &&
          !sanitized.search &&
          !sanitized.hash
        ) {
          normalizedUrl = normalizedUrl.slice(0, -1);
        }
      }
      const pathSegments = splitCleanRepoPathSegments(u.pathname);
      const originOrigin =
        scheme === "https" || scheme === "http"
          ? u.origin
          : scheme === "ssh" && host
            ? `https://${host}`
            : null;
      return {
        raw: trimmed,
        normalizedUrl,
        scheme,
        user,
        host,
        port,
        pathSegments,
        filePath: null,
        originOrigin,
      };
    } catch {
      return null;
    }
  }

  // SCP-like SSH syntax: `[user@]host:org/repo.git` -> `ssh://[user@]host/org/repo.git`
  const scpMatch = trimmed.match(/^(?:([^@/\s:]+)@)?(\[[0-9a-fA-F:]+\]|[^:/\s]+):([^:\s].*)$/);
  if (scpMatch?.[2] && scpMatch[3]) {
    const user = scpMatch[1] ?? null;
    const rawAuthorityHost = scpMatch[2].toLowerCase();
    const host = rawAuthorityHost.replace(/^\[|\]$/g, "");
    const rawPathPart = scpMatch[3];
    const isIpv6Literal =
      rawAuthorityHost.startsWith("[") && rawAuthorityHost.endsWith("]") && host.includes(":");
    const hasValidScpHost = Boolean(user) || host.includes(".") || isIpv6Literal;
    const looksLikeScp = hasValidScpHost && !/^\d+$/.test(rawPathPart);
    if (host && looksLikeScp) {
      const cleanRelUriPath = rawPathPart.replace(/^\/+/, "");
      const userPrefix = user ? `${user}@` : "";
      const normalizedUrl = `ssh://${userPrefix}${rawAuthorityHost}/${cleanRelUriPath}`;
      const pathSegments = splitCleanRepoPathSegments(cleanRelUriPath);
      return {
        raw: trimmed,
        normalizedUrl,
        scheme: "ssh",
        user,
        host,
        port: null,
        pathSegments,
        filePath: null,
        originOrigin: `https://${host}`,
      };
    }
  }

  return null;
}

export function normalizeGitRemoteUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";
  const parsed = parseGitRemoteUrl(trimmed);
  return parsed ? parsed.normalizedUrl : trimmed;
}

export function expandActiveRepoCommitVariants(
  repoUrl: string,
  commitSha: string,
): ReadonlyArray<{ readonly repoUrl: string; readonly commitSha: string }> {
  const raw = repoUrl.trim();
  if (!raw) return [];
  const norm = normalizeGitRemoteUrl(raw);
  if (norm && norm !== raw) {
    return [
      { repoUrl: raw, commitSha },
      { repoUrl: norm, commitSha },
    ];
  }
  return [{ repoUrl: raw, commitSha }];
}

export function parseGitHubRepoUrl(
  repoUrl: string,
): { readonly owner: string; readonly repo: string } | null {
  const parsed = parseGitRemoteUrl(repoUrl);
  if (!parsed) return null;
  if (
    (parsed.scheme === "https" ||
      parsed.scheme === "http" ||
      parsed.scheme === "ssh" ||
      parsed.scheme === "git") &&
    parsed.host === "github.com" &&
    parsed.pathSegments.length === 2
  ) {
    return { owner: parsed.pathSegments[0]!, repo: parsed.pathSegments[1]! };
  }
  return null;
}

export function parseGitRemoteForPr(rawUrl: string): ParsedGitPrRemote | null {
  const parsed = parseGitRemoteUrl(rawUrl);
  if (!parsed) return null;
  if (parsed.scheme === "file") {
    const segs = parsed.pathSegments;
    if (segs.length === 0) return null;
    const ownerRepo =
      segs.length >= 2 ? `${segs[segs.length - 2]}/${segs[segs.length - 1]}` : `local/${segs[0]}`;
    return { scheme: "file", host: "", originOrigin: null, ownerRepo };
  }
  if (parsed.scheme === "https" || parsed.scheme === "http") {
    if (!parsed.host || parsed.pathSegments.length < 2) return null;
    const host = parsed.port ? `${parsed.host}:${parsed.port}` : parsed.host;
    return {
      scheme: parsed.scheme,
      host,
      originOrigin: parsed.originOrigin,
      ownerRepo: parsed.pathSegments.join("/"),
    };
  }
  if (parsed.scheme === "ssh") {
    if (!parsed.host || parsed.pathSegments.length < 2) return null;
    return {
      scheme: "ssh",
      host: parsed.host,
      originOrigin: parsed.originOrigin,
      ownerRepo: parsed.pathSegments.join("/"),
    };
  }
  return null;
}

export function normalizeRepoIdentity(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";
  const gh = parseGitHubRepoUrl(trimmed);
  if (gh) return `github.com/${gh.owner.toLowerCase()}/${gh.repo.toLowerCase()}`;
  const parsed = parseGitRemoteUrl(trimmed);
  if (parsed) {
    if (parsed.scheme === "file" && parsed.filePath) {
      return `file:${parsed.filePath.replace(/\/+$/, "").replace(/\.git$/i, "")}`;
    }
    if (parsed.host && parsed.pathSegments.length > 0) {
      return `${parsed.host}/${parsed.pathSegments.join("/").toLowerCase()}`;
    }
  }
  return trimmed
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "")
    .replace(/\/+$/, "")
    .toLowerCase();
}

export function deriveDefaultSourceNameFromUrl(repoUrl: string): string {
  const trimmed = repoUrl.trim();
  const parsed = parseGitRemoteUrl(trimmed);
  if (parsed) {
    if (parsed.scheme === "file") {
      const tail = parsed.pathSegments[parsed.pathSegments.length - 1];
      if (tail) return tail;
    } else if (parsed.pathSegments.length > 0) {
      return parsed.pathSegments.join("/");
    } else if (parsed.host) {
      return parsed.host;
    }
  }
  return trimmed.replace(/\/+$/, "").replace(/\.git$/i, "") || "source";
}

export function deriveRepoSlugFromUrl(repoUrl?: string | null): string | null {
  const raw = repoUrl?.trim();
  if (!raw) return null;
  const parsed = parseGitRemoteUrl(raw);
  const segs = parsed
    ? parsed.pathSegments
    : raw
        .replace(/\.git$/i, "")
        .replace(/\/+$/, "")
        .split(/[/:]/)
        .filter(Boolean);
  const tail = segs[segs.length - 1];
  if (!tail) return null;
  if (tail.toLowerCase() === "skills" && segs.length >= 2) {
    const owner = segs[segs.length - 2]!;
    const ownerSlug = normalizeSkillSlug(owner);
    if (ownerSlug) return ownerSlug;
  }
  const slug = normalizeSkillSlug(tail);
  return slug || null;
}

export function normalizeSourceSlug(
  sourceName?: string | null,
  repoUrl?: string | null,
): string | null {
  const nameSlug = sourceName ? normalizeSkillSlug(sourceName) : "";
  if (nameSlug) return nameSlug;
  return deriveRepoSlugFromUrl(repoUrl);
}

function extractRepoOwnerSlug(repoUrl?: string | null): string | null {
  const raw = repoUrl?.trim();
  if (!raw) return null;
  const parsed = parseGitRemoteUrl(raw);
  const segs = parsed
    ? parsed.pathSegments
    : raw
        .replace(/[#?].*$/, "")
        .replace(/\.git$/i, "")
        .replace(/\/+$/, "")
        .split("/")
        .filter(Boolean);
  if (segs.length >= 2) {
    return normalizeSkillSlug(segs[segs.length - 2]!) || null;
  }
  return null;
}

function normalizeRepoComparable(raw?: string | null): {
  readonly full: string | null;
  readonly ownerRepo: string | null;
} {
  const trimmed = raw?.trim();
  if (!trimmed) return { full: null, ownerRepo: null };
  const parsed = parseGitRemoteUrl(trimmed);
  if (parsed && (parsed.host || parsed.scheme === "file")) {
    const segs = parsed.pathSegments.map((s) => s.toLowerCase());
    const ownerRepo = segs.length >= 2 ? `${segs[segs.length - 2]}/${segs[segs.length - 1]}` : null;
    const full =
      parsed.scheme === "file" && parsed.filePath
        ? `file:${parsed.filePath
            .replace(/\/+$/, "")
            .replace(/\.git$/i, "")
            .toLowerCase()}`
        : parsed.host && segs.length > 0
          ? `${parsed.host}/${segs.join("/")}`
          : trimmed.toLowerCase();
    return { full, ownerRepo };
  }
  const noGit = trimmed
    .toLowerCase()
    .replace(/[#?].*$/, "")
    .replace(/\/+$/, "")
    .replace(/\.git$/, "");
  const segs = noGit.split("/").filter(Boolean);
  const ownerRepo = segs.length >= 2 ? `${segs[segs.length - 2]}/${segs[segs.length - 1]}` : null;
  return { full: noGit || null, ownerRepo };
}

function isSourceRecordMap(
  input: Readonly<Record<string, SourceRecord>> | ReadonlyMap<string, SourceRecord>,
): input is ReadonlyMap<string, SourceRecord> {
  return input instanceof Map;
}

const sourceSlugMapCache = new WeakMap<object, ReadonlyMap<string, string>>();

export function buildDisambiguatedSourceSlugMap(
  sourcesById?: Readonly<Record<string, SourceRecord>> | ReadonlyMap<string, SourceRecord>,
): ReadonlyMap<string, string> {
  if (!sourcesById) return new Map<string, string>();
  const cached = sourceSlugMapCache.get(sourcesById as object);
  if (cached) return cached;

  const out = new Map<string, string>();
  const list: SourceRecord[] = isSourceRecordMap(sourcesById)
    ? [...sourcesById.values()]
    : Object.values(sourcesById);
  if (list.length === 0) {
    sourceSlugMapCache.set(sourcesById as object, out);
    return out;
  }

  const sorted = [...list].sort((a, b) => normalizeUuid(a.id).localeCompare(normalizeUuid(b.id)));
  const byBase = new Map<string, SourceRecord[]>();
  for (const src of sorted) {
    const base = normalizeSourceSlug(src.name, src.repoUrl);
    if (!base) continue;
    const bucket = byBase.get(base) ?? [];
    bucket.push(src);
    byBase.set(base, bucket);
  }

  const taken = new Set<string>(["native"]);
  for (const [base, bucket] of byBase) {
    if (bucket.length === 1 && !taken.has(base)) {
      out.set(bucket[0]!.id, base);
      taken.add(base);
    }
  }
  for (const [base, bucket] of byBase) {
    if (bucket.length === 1 && out.has(bucket[0]!.id)) continue;
    const ownerCandidates = bucket.map((src) => {
      const owner = extractRepoOwnerSlug(src.repoUrl);
      return owner && owner !== base ? `${owner}-${base}` : null;
    });
    const candidateCounts = new Map<string, number>();
    for (const c of ownerCandidates) {
      if (c) candidateCounts.set(c, (candidateCounts.get(c) ?? 0) + 1);
    }
    bucket.forEach((src, idx) => {
      const cleanId = normalizeUuid(src.id).replace(/-/g, "");
      const ownerCand = ownerCandidates[idx];
      const fallbacks = [
        ownerCand && candidateCounts.get(ownerCand) === 1 ? ownerCand : null,
        `${base}-${cleanId.slice(0, 6)}`,
        `${base}-${cleanId.slice(0, 8)}`,
        `${base}-${cleanId.slice(0, 12)}`,
        `${base}-${idx + 1}`,
      ];
      let chosen = fallbacks.find((c): c is string => Boolean(c) && !taken.has(c!));
      if (!chosen) {
        let n = 2;
        while (taken.has(`${base}-${n}`)) n++;
        chosen = `${base}-${n}`;
      }
      taken.add(chosen);
      out.set(src.id, chosen);
    });
  }
  sourceSlugMapCache.set(sourcesById as object, out);
  return out;
}

export function disambiguateCatalogEntriesSourceSlugs(
  entries: ReadonlyArray<CatalogEntry>,
  sourcesById?: Readonly<Record<string, SourceRecord>> | ReadonlyMap<string, SourceRecord>,
): ReadonlyArray<CatalogEntry> {
  const hydrated = entries.map((e) => hydrateCatalogEntrySource(e, sourcesById));
  const hasAuthoritativeSources = sourcesById
    ? isSourceRecordMap(sourcesById)
      ? sourcesById.size > 0
      : Object.keys(sourcesById).length > 0
    : false;
  if (hasAuthoritativeSources) {
    return hydrated;
  }
  const sourceIdsPerStoredSlug = new Map<string, Set<string>>();
  const synthSources = new Map<string, SourceRecord>();
  for (const e of hydrated) {
    if (!e.originSourceId) continue;
    const storedSlug = e.originSourceSlug?.trim();
    if (storedSlug) {
      const ids = sourceIdsPerStoredSlug.get(storedSlug) ?? new Set<string>();
      ids.add(e.originSourceId);
      sourceIdsPerStoredSlug.set(storedSlug, ids);
    }
    if (!synthSources.has(e.originSourceId)) {
      synthSources.set(e.originSourceId, {
        id: e.originSourceId,
        name: e.originSourceName ?? e.originSourceSlug ?? "",
        repoUrl: e.originRepoUrl ?? "",
        ref: e.originRef ?? "main",
        pinnedCommit: e.originPinnedCommit ?? "",
        policy: "track",
        enabled: true,
        lastChecked: null,
        lastEditedTime: e.lastEditedTime,
      });
    }
  }
  if (synthSources.size <= 1) return hydrated;
  const slugMap = buildDisambiguatedSourceSlugMap(synthSources);
  return hydrated.map((e) => {
    if (!e.originSourceId) return e;
    const storedSlug = e.originSourceSlug?.trim();
    if (
      storedSlug &&
      storedSlug !== "native" &&
      (sourceIdsPerStoredSlug.get(storedSlug)?.size ?? 0) <= 1
    ) {
      return e;
    }
    const disambiguated = slugMap.get(e.originSourceId);
    if (!disambiguated || disambiguated === e.originSourceSlug) return e;
    return { ...e, originSourceSlug: disambiguated };
  });
}

export function splitScopedSkillTarget(rawTarget: string): {
  readonly scopedSource: string;
  readonly skillName: string;
  readonly invalid?: boolean;
} {
  let trimmed = rawTarget.trim();
  if (!trimmed) {
    return { scopedSource: "", skillName: "" };
  }
  if (trimmed.startsWith("$")) {
    const afterDollar = trimmed.slice(1);
    if (!afterDollar || afterDollar.startsWith("/") || afterDollar.startsWith("$")) {
      return { scopedSource: "", skillName: "", invalid: true };
    }
    trimmed = afterDollar.trim();
  }
  if (trimmed.startsWith("/") || trimmed.endsWith("/") || trimmed.includes("$")) {
    return { scopedSource: "", skillName: "", invalid: true };
  }
  const parts = trimmed.split("/");
  if (parts.length === 1) {
    return { scopedSource: "", skillName: parts[0]!.trim() };
  }
  if (parts.length === 2) {
    const scopedSource = parts[0]!.trim();
    const skillName = parts[1]!.trim();
    if (!scopedSource || !skillName) {
      return { scopedSource: "", skillName: "", invalid: true };
    }
    return { scopedSource, skillName };
  }
  return { scopedSource: "", skillName: "", invalid: true };
}

export function formatInvalidSkillTargetMessage(rawTarget: string): string {
  return `Invalid skill target '${rawTarget}'. Expected '<skill>' or '<source>/<skill>' (if using '$source/skill' in a shell, quote with single quotes so '$source' is not expanded to empty).`;
}

export interface QualifiedSkillCandidateLike {
  readonly name: string;
  readonly originSourceId: string | null;
  readonly originSourceName?: string | null;
  readonly originSourceSlug?: string | null;
  readonly originRepoUrl?: string | null;
}

export function formatQualifiedSkillCandidate(
  item: QualifiedSkillCandidateLike,
  sourcesById?: Readonly<Record<string, SourceRecord>> | ReadonlyMap<string, SourceRecord>,
): string {
  if (!item.originSourceId && !item.originRepoUrl) {
    return `native/${item.name}`;
  }
  let lookedUp: SourceRecord | undefined;
  if (item.originSourceId && sourcesById) {
    lookedUp = isSourceRecordMap(sourcesById)
      ? sourcesById.get(item.originSourceId)
      : sourcesById[item.originSourceId];
  }
  const slug =
    resolveEntrySourceInfo(
      {
        originSourceId: item.originSourceId,
        originSourceName: item.originSourceName ?? lookedUp?.name ?? null,
        originSourceSlug: item.originSourceSlug ?? null,
        originRepoUrl: item.originRepoUrl ?? lookedUp?.repoUrl ?? null,
      },
      sourcesById,
    ).sourceSlug ??
    item.originSourceId ??
    "native";
  return `${slug}/${item.name}`;
}

export function formatCatalogEntryQualifiedName(
  entry: Pick<
    CatalogEntry,
    | "skillId"
    | "name"
    | "originSourceId"
    | "originSourceName"
    | "originSourceSlug"
    | "originRepoUrl"
  >,
  hasDuplicateSlug = false,
  sourcesById?: Readonly<Record<string, SourceRecord>> | ReadonlyMap<string, SourceRecord>,
): string {
  if (entry.skillId.startsWith("_router-")) {
    return entry.name;
  }
  const srcSlug = resolveEntrySourceInfo(entry, sourcesById).sourceSlug;
  if (srcSlug) {
    return `${srcSlug}/${entry.name}`;
  }
  if (hasDuplicateSlug) {
    return `native/${entry.name}`;
  }
  return entry.name;
}

export function isSkillAndSourceEnabled(
  sk: Pick<SkillRecord, "enabled" | "originSourceId">,
  sourcesById: Readonly<Record<string, SourceRecord>> | ReadonlyMap<string, SourceRecord>,
): boolean {
  if (!sk.enabled) return false;
  if (sk.originSourceId) {
    const src = isSourceRecordMap(sourcesById)
      ? sourcesById.get(sk.originSourceId)
      : sourcesById[sk.originSourceId];
    if (!src || !src.enabled) return false;
  }
  return true;
}

export function resolveScopedSkillFromPool<T extends QualifiedSkillCandidateLike>(args: {
  readonly pool: ReadonlyArray<T>;
  readonly rawTarget: string;
  readonly skillName: string;
  readonly scopedSource: string;
  readonly sourcesById?: Readonly<Record<string, SourceRecord>> | ReadonlyMap<string, SourceRecord>;
  readonly checkAmbiguity: boolean;
  readonly getId: (item: T) => string;
  readonly formatCandidate?: (item: T) => string;
  readonly pickTieWinner?: (matches: ReadonlyArray<T>) => T;
}): Effect.Effect<T | null, ConflictError> {
  const needle = args.skillName.toLowerCase();
  const needleSlug = normalizeSkillSlug(args.skillName);
  const dedupedById = new Map<string, T>();
  for (const item of args.pool) {
    if (args.scopedSource) {
      let repoUrl = item.originRepoUrl ?? null;
      if (!repoUrl && item.originSourceId && args.sourcesById) {
        const src = isSourceRecordMap(args.sourcesById)
          ? args.sourcesById.get(item.originSourceId)
          : args.sourcesById[item.originSourceId];
        repoUrl = src?.repoUrl ?? null;
      }
      if (
        !matchesSourceFilter(
          {
            originSourceId: item.originSourceId,
            originSourceName: item.originSourceName ?? null,
            originSourceSlug: item.originSourceSlug ?? null,
            originRepoUrl: repoUrl,
          },
          args.scopedSource,
          args.sourcesById,
        )
      ) {
        continue;
      }
    }
    const key = normalizeUuid(args.getId(item));
    if (!dedupedById.has(key)) {
      dedupedById.set(key, item);
    }
  }
  const scopedPool = [...dedupedById.values()];
  const formatItem =
    args.formatCandidate ?? ((item: T) => formatQualifiedSkillCandidate(item, args.sourcesById));
  const pickWinner = args.pickTieWinner ?? ((matches: ReadonlyArray<T>) => matches[0]!);

  const failAmbiguous = (matches: ReadonlyArray<T>): Effect.Effect<never, ConflictError> => {
    const labels = [...new Set(matches.map(formatItem))].sort((a, b) => a.localeCompare(b));
    return Effect.fail(
      new ConflictError({
        kind: "duplicate_name",
        message: `Multiple active skills match '${args.rawTarget}' (${labels.join(", ")}); specify '<source>/<skill>' explicitly.`,
        details: labels,
        hints: labels.map((c) => `ntn-skills info "${c}"`),
      }),
    );
  };

  const exact = scopedPool.filter((s) => s.name.toLowerCase() === needle);
  if (exact.length > 1 && args.checkAmbiguity) {
    return failAmbiguous(exact);
  }
  if (exact.length >= 1) {
    return Effect.succeed(pickWinner(exact));
  }
  if (!needleSlug) return Effect.succeed(null);
  const bySlug = scopedPool.filter((s) => normalizeSkillSlug(s.name) === needleSlug);
  if (bySlug.length > 1 && args.checkAmbiguity) {
    return failAmbiguous(bySlug);
  }
  if (bySlug.length >= 1) {
    return Effect.succeed(pickWinner(bySlug));
  }
  return Effect.succeed(null);
}

export function findSkillOrFail(
  libState: LibrarySnapshotState,
  name: string,
  opts?: { readonly includeDisabled?: boolean },
): Effect.Effect<SkillRecord, ConfigError | NotFoundError | ConflictError> {
  const { scopedSource, skillName, invalid } = splitScopedSkillTarget(name);
  if (invalid) {
    return Effect.fail(new ConfigError({ message: formatInvalidSkillTargetMessage(name) }));
  }
  if (!skillName) {
    return Effect.fail(
      new NotFoundError({ entity: "skill", target: name, message: `Skill '${name}' not found.` }),
    );
  }

  const allSkills = Object.values(libState.skills);
  const activePool = allSkills.filter((s) => isSkillAndSourceEnabled(s, libState.sources));
  const pickNewest = (matches: ReadonlyArray<SkillRecord>): SkillRecord =>
    [...matches].sort((a, b) => b.lastEditedTime.localeCompare(a.lastEditedTime))[0]!;

  return Effect.gen(function* () {
    const activeFound = yield* resolveScopedSkillFromPool({
      pool: activePool,
      rawTarget: name,
      skillName,
      scopedSource,
      sourcesById: libState.sources,
      checkAmbiguity: !scopedSource,
      getId: (s) => s.id,
      pickTieWinner: pickNewest,
    });
    if (activeFound) return activeFound;
    if (opts?.includeDisabled) {
      const disabledPool = allSkills
        .filter((s) => !isSkillAndSourceEnabled(s, libState.sources))
        .sort(
          (a, b) =>
            Number(b.enabled) - Number(a.enabled) ||
            b.lastEditedTime.localeCompare(a.lastEditedTime),
        );
      const disabledFound = yield* resolveScopedSkillFromPool({
        pool: disabledPool,
        rawTarget: name,
        skillName,
        scopedSource,
        sourcesById: libState.sources,
        checkAmbiguity: false,
        getId: (s) => s.id,
      });
      if (disabledFound) return disabledFound;
    }
    return yield* Effect.fail(
      new NotFoundError({ entity: "skill", target: name, message: `Skill '${name}' not found.` }),
    );
  });
}

export const SUPERSEDED_BY_PREFIX_RE =
  /^\[Superseded by:\s*([a-z0-9]+(?:-[a-z0-9]+)*(?:\/[a-z0-9]+(?:-[a-z0-9]+)*)?)\]\s*/i;

export function parseSupersededByTarget(description?: string | null): string | null {
  if (!description) return null;
  const m = description.trim().match(SUPERSEDED_BY_PREFIX_RE);
  return m?.[1] ? m[1].trim().toLowerCase() : null;
}

export function formatSupersededByDescription(description: string, targetLabel: string): string {
  const cleanTarget = targetLabel.trim().toLowerCase();
  const stripped = (description ?? "").trim().replace(SUPERSEDED_BY_PREFIX_RE, "").trim();
  const prefix = `[Superseded by: ${cleanTarget}]`;
  return stripped ? `${prefix} ${stripped}`.slice(0, 1900) : prefix;
}

export function collectCatalogEntryAliases(
  entry: Pick<CatalogEntry, "name" | "aliases" | "localPatch">,
  extraAliases?: Iterable<string>,
): ReadonlyArray<string> {
  const canonicalSlug = normalizeSkillSlug(entry.name) || entry.name.trim().toLowerCase();
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (raw: string) => {
    const clean = raw.trim().toLowerCase();
    if (!clean || clean === canonicalSlug || !isValidSkillSlug(clean) || seen.has(clean)) return;
    seen.add(clean);
    out.push(clean);
  };
  for (const a of entry.aliases ?? []) push(a);
  if (entry.localPatch?.trim()) {
    for (const a of parseLocalPatch(entry.localPatch).aliases) push(a);
  }
  if (extraAliases) {
    for (const a of extraAliases) push(a);
  }
  return out;
}

export function collectSkillRecordDirectAliases(
  skill: Pick<SkillRecord, "name" | "aliases" | "localPatch">,
  rawMainMarkdown?: string | null,
): ReadonlyArray<string> {
  const canonicalSlug = normalizeSkillSlug(skill.name) || skill.name.trim().toLowerCase();
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (raw: string) => {
    const clean = raw.trim().toLowerCase();
    if (!clean || clean === canonicalSlug || !isValidSkillSlug(clean) || seen.has(clean)) return;
    seen.add(clean);
    out.push(clean);
  };
  for (const a of skill.aliases ?? []) push(a);
  if (skill.localPatch?.trim()) {
    for (const a of parseLocalPatch(skill.localPatch).aliases) push(a);
  }
  if (rawMainMarkdown) {
    const fm = parseSkillFrontmatter(rawMainMarkdown);
    for (const a of fm.aliases ?? []) push(a);
  }
  return out;
}

export interface ResolvedCatalogEntryWithLineage {
  readonly entry: CatalogEntry;
  readonly resolvedFromAlias?: string;
}

export function resolveCatalogEntryWithLineageOrFail(args: {
  readonly entries: ReadonlyArray<CatalogEntry>;
  readonly target: string;
  readonly skillId?: string;
  readonly libraryId?: string;
  readonly canonicalOnly?: boolean;
  readonly sourcesRecord?: Readonly<Record<string, SourceRecord>>;
  readonly skillsRecord?: Readonly<Record<string, SkillRecord>>;
  readonly mainHashCache?: LibrarySnapshotState["mainHashCache"];
}): Effect.Effect<ResolvedCatalogEntryWithLineage | null, ConfigError | ConflictError> {
  const normLib = args.libraryId ? normalizeUuid(args.libraryId) : null;
  const libHydrated = args.entries
    .filter((e) => !normLib || normalizeUuid(e.libraryId) === normLib)
    .map((e) => hydrateCatalogEntrySource(e, args.sourcesRecord));

  if (args.skillId?.trim()) {
    const targetId = normalizeUuid(args.skillId.trim());
    const foundById = libHydrated.find((e) => normalizeUuid(e.skillId) === targetId) ?? null;
    if (!foundById) return Effect.succeed(null);
    let resolvedFromAlias: string | undefined;
    if (args.target?.trim()) {
      const parsedTgt = splitScopedSkillTarget(args.target);
      if (!parsedTgt.invalid && parsedTgt.skillName) {
        const reqSlug =
          normalizeSkillSlug(parsedTgt.skillName) || parsedTgt.skillName.toLowerCase();
        const entrySlug = normalizeSkillSlug(foundById.name) || foundById.name.toLowerCase();
        if (reqSlug && reqSlug !== entrySlug) {
          resolvedFromAlias = reqSlug;
        }
      }
    }
    if (args.canonicalOnly && resolvedFromAlias) {
      return Effect.succeed(null);
    }
    return Effect.succeed({
      entry: foundById,
      ...(resolvedFromAlias ? { resolvedFromAlias } : {}),
    });
  }

  const { scopedSource, skillName, invalid } = splitScopedSkillTarget(args.target);
  if (invalid) {
    return Effect.fail(new ConfigError({ message: formatInvalidSkillTargetMessage(args.target) }));
  }
  if (!skillName) {
    return Effect.succeed(null);
  }

  return Effect.gen(function* () {
    // 1. Canonical active skill name or <source>/<name> ALWAYS takes strict precedence.
    const canonical = yield* resolveScopedSkillFromPool({
      pool: libHydrated,
      rawTarget: args.target,
      skillName,
      scopedSource,
      ...(args.sourcesRecord ? { sourcesById: args.sourcesRecord } : {}),
      checkAmbiguity: true,
      getId: (e) => e.skillId,
      formatCandidate: (e) => formatCatalogEntryQualifiedName(e, true, args.sourcesRecord),
    });
    if (canonical) {
      return { entry: canonical };
    }
    if (args.canonicalOnly) {
      return null;
    }

    const needleSlug = normalizeSkillSlug(skillName) || skillName.toLowerCase();
    if (!needleSlug) return null;

    const failAmbiguousAlias = (
      matches: ReadonlyArray<CatalogEntry>,
    ): Effect.Effect<never, ConflictError> => {
      const labels = [
        ...new Set(
          matches.map((e) => formatCatalogEntryQualifiedName(e, true, args.sourcesRecord)),
        ),
      ].sort((a, b) => a.localeCompare(b));
      return Effect.fail(
        new ConflictError({
          kind: "duplicate_name",
          message: `Multiple active skills claim alias '${args.target}' (${labels.join(", ")}); specify '<source>/<skill>' explicitly.`,
          details: labels,
          hints: labels.map((c) => `ntn-skills info "${c}"`),
        }),
      );
    };

    // 2. Direct alias match across active entries (frontmatter aliases + Local Patch @alias + optional Aliases property).
    const aliasMatches: CatalogEntry[] = [];
    const seenIds = new Set<string>();
    for (const item of libHydrated) {
      if (
        scopedSource &&
        !matchesSourceFilter(
          {
            originSourceId: item.originSourceId,
            originSourceName: item.originSourceName ?? null,
            originSourceSlug: item.originSourceSlug ?? null,
            originRepoUrl: item.originRepoUrl ?? null,
          },
          scopedSource,
          args.sourcesRecord,
        )
      ) {
        continue;
      }
      const rawSk = args.skillsRecord?.[item.skillId];
      const cachedRawMd = args.mainHashCache?.[item.skillId]?.rawBody;
      const extraFromLib = rawSk ? collectSkillRecordDirectAliases(rawSk, cachedRawMd) : undefined;
      const allAliases = collectCatalogEntryAliases(item, extraFromLib);
      if (allAliases.includes(needleSlug)) {
        const normId = normalizeUuid(item.skillId);
        if (!seenIds.has(normId)) {
          seenIds.add(normId);
          aliasMatches.push(item);
        }
      }
    }
    if (aliasMatches.length > 1) {
      return yield* failAmbiguousAlias(aliasMatches);
    }
    if (aliasMatches.length === 1) {
      return { entry: aliasMatches[0]!, resolvedFromAlias: needleSlug };
    }

    // 3. Soft-retired [Superseded by: <target>] tombstone chain in libState.skills (cycle-guarded).
    if (args.skillsRecord) {
      const allLibSkills = Object.values(args.skillsRecord);
      const matchingTombstones = allLibSkills.filter((sk) => {
        if (args.sourcesRecord && isSkillAndSourceEnabled(sk, args.sourcesRecord)) return false;
        if (!parseSupersededByTarget(sk.description)) return false;
        if (scopedSource) {
          const src = sk.originSourceId ? args.sourcesRecord?.[sk.originSourceId] : undefined;
          if (
            !matchesSourceFilter(
              {
                originSourceId: sk.originSourceId,
                originSourceName: src?.name ?? null,
                originSourceSlug: null,
                originRepoUrl: src?.repoUrl ?? null,
              },
              scopedSource,
              args.sourcesRecord,
            )
          ) {
            return false;
          }
        }
        const skLower = sk.name.toLowerCase();
        const skSlug = normalizeSkillSlug(sk.name);
        return skLower === skillName.toLowerCase() || skSlug === needleSlug;
      });

      const resolvedSuccessors = new Map<string, CatalogEntry>();
      for (const tomb of matchingTombstones) {
        const visited = new Set<string>([normalizeUuid(tomb.id), needleSlug]);
        let nextTarget = parseSupersededByTarget(tomb.description);
        for (let hop = 0; hop < 8 && nextTarget; hop++) {
          const hopKey = nextTarget.toLowerCase();
          if (visited.has(hopKey)) break;
          visited.add(hopKey);

          const parsedHop = splitScopedSkillTarget(nextTarget);
          if (parsedHop.invalid || !parsedHop.skillName) break;

          const activeHop = yield* resolveScopedSkillFromPool({
            pool: libHydrated,
            rawTarget: nextTarget,
            skillName: parsedHop.skillName,
            scopedSource: parsedHop.scopedSource,
            ...(args.sourcesRecord ? { sourcesById: args.sourcesRecord } : {}),
            checkAmbiguity: true,
            getId: (e) => e.skillId,
            formatCandidate: (e) => formatCatalogEntryQualifiedName(e, true, args.sourcesRecord),
          });
          if (activeHop) {
            resolvedSuccessors.set(normalizeUuid(activeHop.skillId), activeHop);
            break;
          }

          const hopSlug =
            normalizeSkillSlug(parsedHop.skillName) || parsedHop.skillName.toLowerCase();
          const hopTomb = allLibSkills.find((cand) => {
            if (visited.has(normalizeUuid(cand.id))) return false;
            if (args.sourcesRecord && isSkillAndSourceEnabled(cand, args.sourcesRecord))
              return false;
            if (parsedHop.scopedSource) {
              const src = cand.originSourceId
                ? args.sourcesRecord?.[cand.originSourceId]
                : undefined;
              if (
                !matchesSourceFilter(
                  {
                    originSourceId: cand.originSourceId,
                    originSourceName: src?.name ?? null,
                    originSourceSlug: null,
                    originRepoUrl: src?.repoUrl ?? null,
                  },
                  parsedHop.scopedSource,
                  args.sourcesRecord,
                )
              ) {
                return false;
              }
            }
            return (
              cand.name.toLowerCase() === parsedHop.skillName.toLowerCase() ||
              normalizeSkillSlug(cand.name) === hopSlug
            );
          });
          if (!hopTomb) break;
          visited.add(normalizeUuid(hopTomb.id));
          nextTarget = parseSupersededByTarget(hopTomb.description);
        }
      }

      const succList = [...resolvedSuccessors.values()];
      if (succList.length > 1) {
        return yield* failAmbiguousAlias(succList);
      }
      if (succList.length === 1) {
        return { entry: succList[0]!, resolvedFromAlias: needleSlug };
      }
    }

    return null;
  });
}

export function findRetiredSkillMatch(args: {
  readonly libState: LibrarySnapshotState | null | undefined;
  readonly target: string;
}): { readonly skill: SkillRecord; readonly supersededBy: string | null } | null {
  if (!args.libState) return null;
  const { scopedSource, skillName, invalid } = splitScopedSkillTarget(args.target);
  if (invalid || !skillName) return null;
  const needleLower = skillName.toLowerCase();
  const needleSlug = normalizeSkillSlug(skillName);
  const candidates = Object.values(args.libState.skills).filter((sk) => {
    const isRetired =
      sk.status === "retired" || (!sk.enabled && parseSupersededByTarget(sk.description) !== null);
    if (!isRetired) return false;
    if (scopedSource) {
      const src = sk.originSourceId ? args.libState!.sources[sk.originSourceId] : undefined;
      if (
        !matchesSourceFilter(
          {
            originSourceId: sk.originSourceId,
            originSourceName: src?.name ?? null,
            originSourceSlug: null,
            originRepoUrl: src?.repoUrl ?? null,
          },
          scopedSource,
          args.libState!.sources,
        )
      ) {
        return false;
      }
    }
    return (
      sk.name.toLowerCase() === needleLower ||
      (needleSlug.length > 0 && normalizeSkillSlug(sk.name) === needleSlug)
    );
  });
  if (candidates.length === 0) return null;
  const chosen = [...candidates].sort((a, b) =>
    b.lastEditedTime.localeCompare(a.lastEditedTime),
  )[0]!;
  return {
    skill: chosen,
    supersededBy: parseSupersededByTarget(chosen.description),
  };
}

export function resolveUniqueCatalogEntryOrFail(args: {
  readonly entries: ReadonlyArray<CatalogEntry>;
  readonly target: string;
  readonly skillId?: string;
  readonly libraryId?: string;
  readonly sourcesRecord?: Readonly<Record<string, SourceRecord>>;
  readonly skillsRecord?: Readonly<Record<string, SkillRecord>>;
  readonly mainHashCache?: LibrarySnapshotState["mainHashCache"];
}): Effect.Effect<CatalogEntry | null, ConfigError | ConflictError> {
  return resolveCatalogEntryWithLineageOrFail(args).pipe(
    Effect.map((res) => (res ? res.entry : null)),
  );
}

export function resolveEntrySourceInfo(
  entry: Pick<
    CatalogEntry,
    "originSourceId" | "originSourceName" | "originSourceSlug" | "originRepoUrl"
  >,
  sourcesById?: Readonly<Record<string, SourceRecord>> | ReadonlyMap<string, SourceRecord>,
): { readonly sourceName: string | null; readonly sourceSlug: string | null } {
  let lookedUp: SourceRecord | undefined;
  if (entry.originSourceId && sourcesById) {
    lookedUp = isSourceRecordMap(sourcesById)
      ? sourcesById.get(entry.originSourceId)
      : sourcesById[entry.originSourceId];
  }
  const sourceName =
    entry.originSourceName?.trim() ||
    lookedUp?.name?.trim() ||
    deriveRepoSlugFromUrl(entry.originRepoUrl ?? lookedUp?.repoUrl) ||
    null;
  const disambiguatedSlug =
    entry.originSourceId && sourcesById
      ? buildDisambiguatedSourceSlugMap(sourcesById).get(entry.originSourceId)
      : undefined;
  const sourceSlug =
    disambiguatedSlug ||
    entry.originSourceSlug?.trim() ||
    normalizeSourceSlug(sourceName, entry.originRepoUrl ?? lookedUp?.repoUrl) ||
    null;
  return { sourceName, sourceSlug };
}

export function hydrateCatalogEntrySource(
  entry: CatalogEntry,
  sourcesById?: Readonly<Record<string, SourceRecord>> | ReadonlyMap<string, SourceRecord>,
): CatalogEntry {
  if (!entry.originSourceId && !entry.originRepoUrl) return entry;
  const info = resolveEntrySourceInfo(entry, sourcesById);
  if (entry.originSourceName === info.sourceName && entry.originSourceSlug === info.sourceSlug) {
    return entry;
  }
  return {
    ...entry,
    originSourceName: info.sourceName,
    originSourceSlug: info.sourceSlug,
  };
}

export function matchesSourceFilter(
  entry: Pick<
    CatalogEntry,
    "originSourceId" | "originSourceName" | "originSourceSlug" | "originRepoUrl"
  >,
  rawSourceFilter: string,
  sourcesById?: Readonly<Record<string, SourceRecord>> | ReadonlyMap<string, SourceRecord>,
): boolean {
  const q = rawSourceFilter.trim().toLowerCase();
  if (!q) return true;
  if (q === "native") {
    return !entry.originSourceId && !entry.originRepoUrl;
  }
  const qSlug = normalizeSkillSlug(q);
  if (entry.originSourceId && entry.originSourceId.toLowerCase() === q) return true;
  const info = resolveEntrySourceInfo(entry, sourcesById);
  if (info.sourceSlug && (info.sourceSlug === q || (qSlug && info.sourceSlug === qSlug))) {
    return true;
  }
  if (info.sourceName) {
    const nameLower = info.sourceName.toLowerCase();
    if (nameLower === q || (qSlug && normalizeSkillSlug(info.sourceName) === qSlug)) {
      return true;
    }
  }
  if (entry.originRepoUrl) {
    const repoCmp = normalizeRepoComparable(entry.originRepoUrl);
    const qCmp = normalizeRepoComparable(q);
    if (repoCmp.full && qCmp.full && repoCmp.full === qCmp.full) return true;
    const parsedQ = parseGitRemoteUrl(q);
    const qHasExplicitHost = Boolean(parsedQ && (parsedQ.host || parsedQ.scheme === "file"));
    if (
      !qHasExplicitHost &&
      repoCmp.ownerRepo &&
      (repoCmp.ownerRepo === q || repoCmp.ownerRepo === qCmp.ownerRepo)
    ) {
      return true;
    }
  }
  return false;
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
  readonly aliases?: ReadonlyArray<string>;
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
  let aliases: ReadonlyArray<string> | undefined;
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
      } else if (rawKey === "aliases") {
        const parsedAliases: string[] = [];
        const seenAliases = new Set<string>();
        const pushAlias = (rawItem: string) => {
          const clean = unquoteYamlScalar(rawItem).trim().toLowerCase();
          if (clean && isValidSkillSlug(clean) && !seenAliases.has(clean)) {
            seenAliases.add(clean);
            parsedAliases.push(clean);
          }
        };
        const cleanRhs = rhs.replace(/\s+#.*$/, "").trim();
        if (cleanRhs.startsWith("[") && cleanRhs.endsWith("]")) {
          const inner = cleanRhs.slice(1, -1).trim();
          if (inner.length > 0) {
            for (const part of inner.split(",")) {
              pushAlias(part);
            }
          }
        } else if (cleanRhs.length === 0 && blockLines.length > 1) {
          for (const bl of blockLines.slice(1)) {
            const itemMatch = bl.match(/^\s*-\s*(.+)$/);
            if (itemMatch?.[1]) {
              pushAlias(itemMatch[1].replace(/\s+#.*$/, ""));
            }
          }
        } else if (cleanRhs.length > 0) {
          pushAlias(cleanRhs);
        }
        aliases = parsedAliases;
      }
      extraLines.push(...blockLines);
    }
  }

  return {
    ...(name !== undefined ? { name } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(aliases && aliases.length > 0 ? { aliases } : {}),
    disableModelInvocation,
    extraLines,
    body: restBody,
    hasFrontmatter: true,
  };
}

export interface ReplacePatchRule {
  readonly from: string;
  readonly to: string;
  readonly codeSafe: boolean;
  readonly line: number;
}

export interface LocalPatchIssue {
  readonly kind: "syntax" | "no_match";
  readonly line: number;
  readonly message: string;
}

export interface ParsedLocalPatch {
  readonly aliases: ReadonlyArray<string>;
  readonly replaces: ReadonlyArray<ReplacePatchRule>;
  readonly prepends: ReadonlyArray<string>;
  readonly appends: ReadonlyArray<string>;
  readonly issues: ReadonlyArray<LocalPatchIssue>;
}

function hasUnbalancedOuterQuote(token: string): boolean {
  if (token.startsWith('"')) {
    return !/^"(?:\\.|[^"\\])*"$/.test(token);
  }
  if (token.startsWith("'")) {
    return !/^'(?:''|[^'])*'$/.test(token);
  }
  return false;
}

function parseReplaceSpecWithDiag(
  spec: string,
  line: number,
  directive: "@replace" | "@replace-all",
): {
  readonly rule: { readonly from: string; readonly to: string } | null;
  readonly error: string | null;
} {
  const quotedMatch = spec.match(
    /^(?:"((?:\\.|[^"\\])*)"|'((?:''|[^'])*)')\s*=>\s*(?:"((?:\\.|[^"\\])*)"|'((?:''|[^'])*)')$/,
  );
  if (quotedMatch) {
    const from =
      quotedMatch[1] !== undefined
        ? unquoteYamlScalar(`"${quotedMatch[1]}"`)
        : unquoteYamlScalar(`'${quotedMatch[2] ?? ""}'`);
    const to =
      quotedMatch[3] !== undefined
        ? unquoteYamlScalar(`"${quotedMatch[3]}"`)
        : unquoteYamlScalar(`'${quotedMatch[4] ?? ""}'`);
    if (from.length === 0) {
      return { rule: null, error: `Line ${line}: '${directive}' match pattern cannot be empty.` };
    }
    return { rule: { from, to }, error: null };
  }
  const arrowIdx = spec.indexOf("=>");
  if (arrowIdx < 0) {
    return {
      rule: null,
      error: `Line ${line}: '${directive}' is missing '=>' (expected '${directive} "from" => "to"').`,
    };
  }
  const rawLeft = spec.slice(0, arrowIdx).trim();
  const rawRight = spec.slice(arrowIdx + 2).trim();
  if (hasUnbalancedOuterQuote(rawLeft) || hasUnbalancedOuterQuote(rawRight)) {
    return {
      rule: null,
      error: `Line ${line}: '${directive}' has unbalanced quotes in '${spec}'.`,
    };
  }
  const from = unquoteYamlScalar(rawLeft);
  const to = unquoteYamlScalar(rawRight);
  if (from.length === 0) {
    return { rule: null, error: `Line ${line}: '${directive}' match pattern cannot be empty.` };
  }
  return { rule: { from, to }, error: null };
}

export function parseLocalPatch(rawPatch?: string): ParsedLocalPatch {
  const rawNormalized = (rawPatch ?? "").replace(/\r\n/g, "\n");
  if (!rawNormalized.trim()) {
    return { aliases: [], replaces: [], prepends: [], appends: [], issues: [] };
  }

  const aliases: string[] = [];
  const seenAliases = new Set<string>();
  const replaces: ReplacePatchRule[] = [];
  const prepends: string[] = [];
  const appends: string[] = [];
  const issues: LocalPatchIssue[] = [];
  let section: "prepend" | "append" = "prepend";
  let buffer: string[] = [];
  let inCodeFence = false;

  const flushBuffer = () => {
    const text = buffer.join("\n").trim();
    if (text.length > 0) {
      if (section === "prepend") prepends.push(text);
      else appends.push(text);
    }
    buffer = [];
  };

  const lines = rawNormalized.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const lineNo = i + 1;
    const trimmed = line.trim();
    if (trimmed.startsWith("```")) {
      inCodeFence = !inCodeFence;
      buffer.push(line);
      continue;
    }
    if (inCodeFence) {
      buffer.push(line);
      continue;
    }
    if (buffer.length === 0 && trimmed.startsWith("//")) continue;
    if (trimmed.startsWith("\\@")) {
      buffer.push(line.replace(/^(\s*)\\@/, "$1@"));
      continue;
    }
    const aliasMatch = trimmed.match(/^@alias(?:\s+(.*))?$/i);
    if (aliasMatch) {
      flushBuffer();
      const arg = (aliasMatch[1] ?? "").trim();
      if (!arg) {
        issues.push({
          kind: "syntax",
          line: lineNo,
          message: `Line ${lineNo}: '@alias' is missing skill slug argument(s) (expected '@alias <old-slug>[, <old-slug2>...]').`,
        });
        continue;
      }
      const tokens = arg
        .split(/[\s,]+/)
        .map((t) => unquoteYamlScalar(t).trim().toLowerCase())
        .filter(Boolean);
      if (tokens.length === 0) {
        issues.push({
          kind: "syntax",
          line: lineNo,
          message: `Line ${lineNo}: '@alias' requires at least one valid skill slug.`,
        });
        continue;
      }
      for (const tok of tokens) {
        if (!isValidSkillSlug(tok)) {
          issues.push({
            kind: "syntax",
            line: lineNo,
            message: `Line ${lineNo}: '@alias' has invalid skill slug '${tok}' (expected lowercase hyphenated slug a-z, 0-9, -).`,
          });
        } else if (!seenAliases.has(tok)) {
          seenAliases.add(tok);
          aliases.push(tok);
        }
      }
      continue;
    }
    const prepMatch = trimmed.match(/^@prepend(?:\s+(.*))?$/i);
    if (prepMatch) {
      flushBuffer();
      section = "prepend";
      if (prepMatch[1]?.trim()) buffer.push(prepMatch[1]);
      continue;
    }
    const appMatch = trimmed.match(/^@append(?:\s+(.*))?$/i);
    if (appMatch) {
      flushBuffer();
      section = "append";
      if (appMatch[1]?.trim()) buffer.push(appMatch[1]);
      continue;
    }
    const repAll = trimmed.match(/^@replace-all(?:\s+(.*))?$/i);
    if (repAll) {
      flushBuffer();
      const arg = (repAll[1] ?? "").trim();
      if (!arg) {
        issues.push({
          kind: "syntax",
          line: lineNo,
          message: `Line ${lineNo}: '@replace-all' is missing '"from" => "to"' arguments.`,
        });
        continue;
      }
      const specRes = parseReplaceSpecWithDiag(arg, lineNo, "@replace-all");
      if (specRes.error) {
        issues.push({ kind: "syntax", line: lineNo, message: specRes.error });
      } else if (specRes.rule) {
        replaces.push({ ...specRes.rule, codeSafe: false, line: lineNo });
      }
      continue;
    }
    const repSafe = trimmed.match(/^@replace(?:\s+(.*))?$/i);
    if (repSafe) {
      flushBuffer();
      const arg = (repSafe[1] ?? "").trim();
      if (!arg) {
        issues.push({
          kind: "syntax",
          line: lineNo,
          message: `Line ${lineNo}: '@replace' is missing '"from" => "to"' arguments.`,
        });
        continue;
      }
      const specRes = parseReplaceSpecWithDiag(arg, lineNo, "@replace");
      if (specRes.error) {
        issues.push({ kind: "syntax", line: lineNo, message: specRes.error });
      } else if (specRes.rule) {
        replaces.push({ ...specRes.rule, codeSafe: true, line: lineNo });
      }
      continue;
    }
    const unknownDirective = trimmed.match(/^@([a-zA-Z][a-zA-Z0-9_-]*)(?:\s|$)/);
    if (unknownDirective) {
      flushBuffer();
      issues.push({
        kind: "syntax",
        line: lineNo,
        message: `Line ${lineNo}: unknown Local Patch directive '@${unknownDirective[1]}' (supported: @alias, @replace, @replace-all, @prepend, @append; escape literal '@' with '\\@').`,
      });
      continue;
    }
    buffer.push(line);
  }
  flushBuffer();

  return { aliases, replaces, prepends, appends, issues };
}

export function stripLocalPatchAliasDirectives(rawPatch?: string): string {
  const rawNormalized = (rawPatch ?? "").replace(/\r\n/g, "\n");
  if (!rawNormalized.trim()) return "";
  const kept: string[] = [];
  let inCodeFence = false;
  for (const line of rawNormalized.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.startsWith("```")) {
      inCodeFence = !inCodeFence;
      kept.push(line);
      continue;
    }
    if (!inCodeFence && /^@alias(?:\s|$)/i.test(trimmed)) {
      continue;
    }
    kept.push(line);
  }
  return kept.join("\n").trim();
}

export function updateLocalPatchAliases(
  rawPatch: string | undefined,
  opts: {
    readonly add?: ReadonlyArray<string>;
    readonly remove?: ReadonlyArray<string>;
    readonly excludeSelfSlug?: string;
  },
): string {
  const existing = parseLocalPatch(rawPatch).aliases;
  const selfSlug = opts.excludeSelfSlug ? normalizeSkillSlug(opts.excludeSelfSlug) : "";
  const removeSet = new Set((opts.remove ?? []).map((r) => r.trim().toLowerCase()).filter(Boolean));
  const nextAliases: string[] = [];
  const seen = new Set<string>();
  const push = (raw: string) => {
    const clean = raw.trim().toLowerCase();
    if (
      !clean ||
      clean === selfSlug ||
      removeSet.has(clean) ||
      !isValidSkillSlug(clean) ||
      seen.has(clean)
    ) {
      return;
    }
    seen.add(clean);
    nextAliases.push(clean);
  };
  for (const a of existing) push(a);
  for (const a of opts.add ?? []) push(a);
  const bodyWithoutAliases = stripLocalPatchAliasDirectives(rawPatch);
  const aliasLine = nextAliases.length > 0 ? `@alias ${nextAliases.join(", ")}` : "";
  if (aliasLine && bodyWithoutAliases) {
    return `${aliasLine}\n${bodyWithoutAliases}`;
  }
  return aliasLine || bodyWithoutAliases;
}

export function validateLocalPatchSyntax(rawPatch?: string): ReadonlyArray<LocalPatchIssue> {
  return parseLocalPatch(rawPatch).issues;
}

function replaceOutsideCodeSpansWithCount(
  text: string,
  from: string,
  to: string,
): { readonly output: string; readonly matches: number } {
  const parts = text.split(/(```[\s\S]*?```|`[^`\n]+`)/g);
  let matches = 0;
  const output = parts
    .map((part, idx) => {
      if (idx % 2 !== 0) return part;
      const split = part.split(from);
      matches += split.length - 1;
      return split.join(to);
    })
    .join("");
  return { output, matches };
}

export function applyLocalPatchWithDiagnostics(
  markdownBody: string,
  rawPatch?: string,
): { readonly body: string; readonly issues: ReadonlyArray<LocalPatchIssue> } {
  const parsed = parseLocalPatch(rawPatch);
  const issues: LocalPatchIssue[] = [...parsed.issues];
  if (parsed.replaces.length === 0 && parsed.prepends.length === 0 && parsed.appends.length === 0) {
    return { body: markdownBody, issues };
  }
  let out = markdownBody;
  for (const r of parsed.replaces) {
    let matches = 0;
    if (r.codeSafe) {
      const rep = replaceOutsideCodeSpansWithCount(out, r.from, r.to);
      out = rep.output;
      matches = rep.matches;
    } else {
      const split = out.split(r.from);
      matches = split.length - 1;
      out = split.join(r.to);
    }
    if (matches === 0) {
      const preview = r.from.length > 48 ? `${r.from.slice(0, 45)}...` : r.from;
      issues.push({
        kind: "no_match",
        line: r.line,
        message: `Line ${r.line}: ${r.codeSafe ? "@replace" : "@replace-all"} matched 0 occurrences of ${JSON.stringify(preview)}.`,
      });
    }
  }
  const blocks: string[] = [];
  if (parsed.prepends.length > 0) blocks.push(parsed.prepends.join("\n\n"));
  const cleanCore = out.replace(/^\n+/, "").replace(/\s+$/, "");
  if (cleanCore.length > 0) blocks.push(cleanCore);
  if (parsed.appends.length > 0) blocks.push(parsed.appends.join("\n\n"));
  return { body: blocks.join("\n\n"), issues };
}

export function applyLocalPatch(markdownBody: string, rawPatch?: string): string {
  return applyLocalPatchWithDiagnostics(markdownBody, rawPatch).body;
}

/**
 * Authoritative SKILL.md synthesizer:
 * Overwrites `name` and `description` from Notion `Skills` properties while preserving all other valid frontmatter fields.
 */
export function applyAuthoritativeFrontmatterWithDiagnostics(
  rawMarkdown: string,
  authoritativeName: string,
  authoritativeDescription: string,
  requiresPaths?: Readonly<Record<string, string>>,
  localPatch?: string,
): { readonly markdown: string; readonly patchIssues: ReadonlyArray<LocalPatchIssue> } {
  const parsed = parseSkillFrontmatter(rawMarkdown);
  const canonicalName = normalizeSkillSlug(authoritativeName) || authoritativeName.trim();
  const headerLines = [
    "---",
    `name: ${JSON.stringify(canonicalName)}`,
    `description: ${JSON.stringify(authoritativeDescription)}`,
    ...parsed.extraLines,
    "---",
  ];
  const reqPairs = Object.entries(requiresPaths ?? {})
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`);
  const reqLine = reqPairs.length > 0 ? `\nRequires: ${reqPairs.join(", ")}\n` : "";
  const patched = applyLocalPatchWithDiagnostics(parsed.body, localPatch);
  const cleanBody = patched.body.replace(/^\n+/, "").replace(/\s+$/, "");
  const markdown =
    cleanBody.length > 0
      ? `${headerLines.join("\n")}${reqLine}\n${cleanBody}\n`
      : `${headerLines.join("\n")}${reqLine}\n`;
  return { markdown, patchIssues: patched.issues };
}

export function applyAuthoritativeFrontmatter(
  rawMarkdown: string,
  authoritativeName: string,
  authoritativeDescription: string,
  requiresPaths?: Readonly<Record<string, string>>,
  localPatch?: string,
): string {
  return applyAuthoritativeFrontmatterWithDiagnostics(
    rawMarkdown,
    authoritativeName,
    authoritativeDescription,
    requiresPaths,
    localPatch,
  ).markdown;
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
  readonly localPatch?: string;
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
  const trimmedPatch = stripLocalPatchAliasDirectives(input.localPatch);
  const canonical = JSON.stringify({
    v: 2,
    commit: input.originPinnedCommit ?? null,
    sourcePath: input.sourcePath,
    customMain: input.customMain,
    name: input.name,
    description: input.description,
    ...(trimmedPatch ? { localPatch: trimmedPatch } : {}),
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
 * 1. Effective skills = Skill.Enabled && (!Origin || Source.Enabled)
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
    if (!isSkillAndSourceEnabled(sk, sourcesById)) continue;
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

const CODE_LANGUAGE_BY_EXT: ReadonlyMap<string, string> = new Map<string, string>([
  ["sh", "shell"],
  ["bash", "bash"],
  ["zsh", "shell"],
  ["fish", "shell"],
  ["ps1", "powershell"],
  ["py", "python"],
  ["pyi", "python"],
  ["ts", "typescript"],
  ["tsx", "typescript"],
  ["mts", "typescript"],
  ["cts", "typescript"],
  ["js", "javascript"],
  ["jsx", "javascript"],
  ["mjs", "javascript"],
  ["cjs", "javascript"],
  ["json", "json"],
  ["jsonc", "json"],
  ["yaml", "yaml"],
  ["yml", "yaml"],
  ["toml", "toml"],
  ["sql", "sql"],
  ["md", "markdown"],
  ["mdx", "markdown"],
  ["rs", "rust"],
  ["go", "go"],
  ["swift", "swift"],
  ["c", "c"],
  ["h", "c"],
  ["cc", "c++"],
  ["cpp", "c++"],
  ["cxx", "c++"],
  ["hpp", "c++"],
  ["hh", "c++"],
  ["cs", "c#"],
  ["java", "java"],
  ["kt", "kotlin"],
  ["kts", "kotlin"],
  ["rb", "ruby"],
  ["php", "php"],
  ["lua", "lua"],
  ["pl", "perl"],
  ["pm", "perl"],
  ["r", "r"],
  ["dart", "dart"],
  ["scala", "scala"],
  ["ex", "elixir"],
  ["exs", "elixir"],
  ["erl", "erlang"],
  ["hs", "haskell"],
  ["clj", "clojure"],
  ["cljs", "clojure"],
  ["ml", "ocaml"],
  ["mli", "ocaml"],
  ["nix", "nix"],
  ["css", "css"],
  ["scss", "scss"],
  ["sass", "sass"],
  ["less", "less"],
  ["html", "html"],
  ["htm", "html"],
  ["xml", "xml"],
  ["svg", "xml"],
  ["plist", "xml"],
  ["graphql", "graphql"],
  ["gql", "graphql"],
  ["proto", "protobuf"],
  ["dockerfile", "docker"],
  ["mk", "makefile"],
  ["glsl", "glsl"],
  ["vert", "glsl"],
  ["frag", "glsl"],
  ["diff", "diff"],
  ["patch", "diff"],
  ["mmd", "mermaid"],
  ["mermaid", "mermaid"],
  ["tex", "latex"],
  ["wasm", "webassembly"],
  ["wat", "webassembly"],
]);

export function inferCodeLanguage(filePath: string): string {
  const base = (filePath.split(/[\\/]/).pop() ?? filePath).toLowerCase();
  if (base === "dockerfile" || base.startsWith("dockerfile.")) {
    return "docker";
  }
  if (base === "makefile" || base === "gnumakefile" || base.startsWith("makefile.")) {
    return "makefile";
  }
  if (
    base === ".bashrc" ||
    base === ".bash_profile" ||
    base === ".zshrc" ||
    base === ".zprofile" ||
    base === ".profile"
  ) {
    return "shell";
  }
  const dotIdx = base.lastIndexOf(".");
  const ext = dotIdx >= 0 ? base.slice(dotIdx + 1) : "";
  return CODE_LANGUAGE_BY_EXT.get(ext) ?? "plain text";
}

export function normalizeOverlayFiles(files: Iterable<FileRecord>): FileRecord[] {
  const result: FileRecord[] = [];
  for (const f of files) {
    if (!f.path || f.path === "SKILL.md") continue;
    result.push(f);
  }
  return result.sort(
    (a, b) =>
      a.path.localeCompare(b.path) ||
      a.lastEditedTime.localeCompare(b.lastEditedTime) ||
      a.id.localeCompare(b.id),
  );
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

export function matchesSkillNameOrSlug(skillName: string, query: string): boolean {
  const trimmed = query.trim();
  if (!trimmed) return false;
  if (skillName.toLowerCase() === trimmed.toLowerCase()) return true;
  const querySlug = normalizeSkillSlug(trimmed);
  return querySlug.length > 0 && normalizeSkillSlug(skillName) === querySlug;
}

export function matchesSkillExcludeEntry(skillName: string, excludeEntry: string): boolean {
  const trimmed = excludeEntry.trim();
  if (!trimmed) return false;
  if (trimmed.includes("*")) {
    if (matchesSimpleGlob(skillName, trimmed)) return true;
    const slug = normalizeSkillSlug(skillName);
    return slug.length > 0 && matchesSimpleGlob(slug, trimmed);
  }
  return matchesSkillNameOrSlug(skillName, trimmed);
}

export function mergeExportExcludeLists(
  globalExportIgnore: ReadonlyArray<string> | undefined,
  targetExclude: ReadonlyArray<string> | undefined,
  extraExclude?: ReadonlyArray<string> | undefined,
): ReadonlyArray<string> | undefined {
  const hasGlobal = Boolean(globalExportIgnore?.some((s) => s.trim().length > 0));
  const hasExtra = Boolean(extraExclude?.some((s) => s.trim().length > 0));
  if (!hasGlobal && !hasExtra && targetExclude === undefined) {
    return undefined;
  }
  const merged: string[] = [];
  const seen = new Set<string>();
  const appendAll = (items: ReadonlyArray<string> | undefined): void => {
    if (!items) return;
    for (const raw of items) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      const key = trimmed.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(trimmed);
    }
  };
  appendAll(globalExportIgnore);
  appendAll(targetExclude);
  appendAll(extraExclude);
  return merged;
}

export function findSkillByNameOrSlug(
  skills: ReadonlyArray<SkillRecord>,
  query: string,
  sourcesById?: Readonly<Record<string, SourceRecord>> | ReadonlyMap<string, SourceRecord>,
): SkillRecord | undefined {
  const trimmed = query.trim();
  if (!trimmed) return undefined;
  const { scopedSource, skillName, invalid } = splitScopedSkillTarget(trimmed);
  if (invalid || !skillName) return undefined;
  const scopedPool = scopedSource
    ? skills.filter((sk) => {
        let repoUrl: string | null = null;
        if (sk.originSourceId && sourcesById) {
          const src = isSourceRecordMap(sourcesById)
            ? sourcesById.get(sk.originSourceId)
            : sourcesById[sk.originSourceId];
          repoUrl = src?.repoUrl ?? null;
        }
        return matchesSourceFilter(
          { originSourceId: sk.originSourceId, originRepoUrl: repoUrl },
          scopedSource,
          sourcesById,
        );
      })
    : skills;
  const lower = skillName.toLowerCase();
  const exact = scopedPool.find((sk) => sk.name.toLowerCase() === lower);
  if (exact) return exact;
  const slug = normalizeSkillSlug(skillName);
  if (!slug) return undefined;
  const byCanonicalSlug = scopedPool.find((sk) => normalizeSkillSlug(sk.name) === slug);
  if (byCanonicalSlug) return byCanonicalSlug;
  const aliasMatches = scopedPool.filter((sk) =>
    collectSkillRecordDirectAliases(sk).includes(slug),
  );
  return aliasMatches.length === 1 ? aliasMatches[0] : undefined;
}

function isSkillExcluded(
  skill: SkillRecord,
  excludeList: ReadonlyArray<string> | undefined,
): boolean {
  if (!excludeList || excludeList.length === 0) return false;
  return excludeList.some((ex) => matchesSkillExcludeEntry(skill.name, ex));
}

export interface ExpandedBundlesAndSkills {
  readonly explicitNames: ReadonlyArray<string>;
  readonly missingBundles: ReadonlyArray<string>;
  readonly isExplicitMode: boolean;
}

export function expandBundlesAndSkills(
  target: ExportTarget,
  bundles?: Readonly<Record<string, ReadonlyArray<string>>>,
): ExpandedBundlesAndSkills {
  const explicitNames: string[] = [];
  const seenNames = new Set<string>();
  const missingBundles: string[] = [];
  const seenMissingBundles = new Set<string>();
  const visitedBundles = new Set<string>();

  const pushSkillName = (raw: string): void => {
    const trimmed = raw.trim();
    if (!trimmed || seenNames.has(trimmed)) return;
    seenNames.add(trimmed);
    explicitNames.push(trimmed);
  };

  const hasBundle = (name: string): boolean =>
    Boolean(bundles && Object.prototype.hasOwnProperty.call(bundles, name));

  const expandBundle = (rawBundleName: string): void => {
    const bundleName = rawBundleName.trim();
    if (!bundleName || visitedBundles.has(bundleName)) return;
    visitedBundles.add(bundleName);

    if (!hasBundle(bundleName)) {
      if (!seenMissingBundles.has(bundleName)) {
        seenMissingBundles.add(bundleName);
        missingBundles.push(bundleName);
      }
      return;
    }

    const items = bundles![bundleName] ?? [];
    for (const rawItem of items) {
      const item = rawItem.trim();
      if (!item) continue;
      if (hasBundle(item) && item !== bundleName) {
        expandBundle(item);
      } else {
        pushSkillName(item);
      }
    }
  };

  for (const b of target.bundles ?? []) {
    expandBundle(b);
  }
  for (const s of target.skills ?? []) {
    pushSkillName(s);
  }

  const isExplicitMode =
    target.skills !== undefined ||
    target.bundles !== undefined ||
    explicitNames.length > 0 ||
    missingBundles.length > 0;
  return { explicitNames, missingBundles, isExplicitMode };
}

export interface ResolveExportSelectionInput {
  readonly allEffectiveSkills: ReadonlyArray<SkillRecord>;
  readonly catalogSkills: ReadonlyArray<SkillRecord>;
  readonly target: ExportTarget;
  readonly bundles?: Readonly<Record<string, ReadonlyArray<string>>>;
  readonly sourcesById?: Readonly<Record<string, SourceRecord>> | ReadonlyMap<string, SourceRecord>;
}

export interface ResolveExportSelectionResult {
  readonly mode: "explicit" | "filtered";
  readonly selected: ReadonlyArray<SkillRecord>;
  readonly discoverable: ReadonlyArray<SkillRecord>;
  readonly missingSkills: ReadonlyArray<string>;
  readonly missingBundles: ReadonlyArray<string>;
  readonly missingOrDisabledRequires: ReadonlyMap<string, ReadonlyArray<string>>;
  readonly resolvedRouterEnabled: boolean;
}

export function resolveExportSelection(
  input: ResolveExportSelectionInput,
): ResolveExportSelectionResult {
  const { allEffectiveSkills, catalogSkills, target, bundles, sourcesById } = input;
  const effectiveById = new Map(allEffectiveSkills.map((sk) => [sk.id, sk]));
  const expanded = expandBundlesAndSkills(target, bundles);

  if (expanded.isExplicitMode) {
    const seedIds = new Set<string>();
    const missingSkills: string[] = [];
    const seenMissing = new Set<string>();

    for (const rawName of expanded.explicitNames) {
      const matched = findSkillByNameOrSlug(allEffectiveSkills, rawName, sourcesById);
      if (matched) {
        seedIds.add(matched.id);
      } else if (!seenMissing.has(rawName)) {
        seenMissing.add(rawName);
        missingSkills.push(rawName);
      }
    }

    const shouldIncludeRequires = target.include_requires ?? true;
    let selectedIds: Set<string>;
    let missingOrDisabledRequires: Map<string, string[]>;
    if (shouldIncludeRequires) {
      const closure = computeRequiresClosure(seedIds, effectiveById);
      selectedIds = closure.closureIds;
      missingOrDisabledRequires = closure.missingOrDisabled;
    } else {
      selectedIds = seedIds;
      missingOrDisabledRequires = new Map();
    }

    const selected = [...selectedIds]
      .map((id) => effectiveById.get(id))
      .filter((sk): sk is SkillRecord => Boolean(sk) && !isSkillExcluded(sk!, target.exclude))
      .sort((a, b) => a.name.localeCompare(b.name));

    const routerName = (target.router?.name ?? "skill-catalog").trim() || "skill-catalog";
    const routerExcluded = Boolean(
      target.exclude?.some((ex) => matchesSkillExcludeEntry(routerName, ex)),
    );
    const resolvedRouterEnabled =
      !routerExcluded && (target.router ? target.router.enabled : false);
    const discoverable = resolvedRouterEnabled
      ? catalogSkills.filter(
          (sk) =>
            matchesProfiles(sk.profiles, target.profiles) &&
            sk.visibility === "discoverable" &&
            !isSkillExcluded(sk, target.exclude),
        )
      : [];

    return {
      mode: "explicit",
      selected,
      discoverable,
      missingSkills,
      missingBundles: expanded.missingBundles,
      missingOrDisabledRequires,
      resolvedRouterEnabled,
    };
  }

  const baseSelected = selectExportSkills(catalogSkills, target);
  let selectedCandidates: ReadonlyArray<SkillRecord>;
  let missingOrDisabledRequires: Map<string, string[]>;
  if (target.include_requires === true) {
    const closure = computeRequiresClosure(
      baseSelected.map((sk) => sk.id),
      effectiveById,
    );
    selectedCandidates = [...closure.closureIds]
      .map((id) => effectiveById.get(id))
      .filter((sk): sk is SkillRecord => Boolean(sk));
    missingOrDisabledRequires = closure.missingOrDisabled;
  } else {
    selectedCandidates = baseSelected;
    missingOrDisabledRequires = new Map();
  }

  const selected = selectedCandidates
    .filter((sk) => !isSkillExcluded(sk, target.exclude))
    .sort((a, b) => a.name.localeCompare(b.name));
  const routerName = (target.router?.name ?? "skill-catalog").trim() || "skill-catalog";
  const routerExcluded = Boolean(
    target.exclude?.some((ex) => matchesSkillExcludeEntry(routerName, ex)),
  );
  const resolvedRouterEnabled = !routerExcluded && target.router?.enabled !== false;
  const discoverable = selectDiscoverableSkills(catalogSkills, target).filter(
    (sk) => !isSkillExcluded(sk, target.exclude),
  );

  return {
    mode: "filtered",
    selected,
    discoverable,
    missingSkills: [],
    missingBundles: [],
    missingOrDisabledRequires,
    resolvedRouterEnabled,
  };
}

function sanitizeSceneSlug(raw: string): string {
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "general";
}

export function summarizeCatalogDescription(raw: string, maxChars = 140): string {
  const flat = raw.replace(/\s+/g, " ").trim();
  if (!flat) return "(no description)";
  if (flat.length <= maxChars) return flat;
  const window = flat.slice(0, maxChars);
  const sentenceEnd = window.search(/(?:\.\s+|。\s*|；\s*)/);
  if (sentenceEnd >= 24 && sentenceEnd <= maxChars - 1) {
    const endChar = window[sentenceEnd]!;
    const cut = endChar === "." ? sentenceEnd + 1 : sentenceEnd + 1;
    return window.slice(0, cut).trim();
  }
  return `${flat.slice(0, maxChars - 3).trimEnd()}...`;
}

export function synthesizeSkillCatalogPackage(args: {
  readonly routerName: string;
  readonly discoverableEntries: ReadonlyArray<CatalogEntry>;
  readonly allEntriesById: ReadonlyMap<string, CatalogEntry>;
  readonly conflictingSlugs?: ReadonlySet<string>;
  readonly byNameEligibleIds?: ReadonlySet<string>;
  readonly byNameRoot?: string;
  readonly bySourceRoot?: string;
  readonly cliCommand?: string;
}): { readonly effectiveRev: string; readonly files: ReadonlyArray<MaterializedFile> } {
  const enc = new TextEncoder();
  const normalizedByNameRoot = args.byNameRoot?.trim().replace(/\/+$/, "");
  const normalizedBySourceRoot = args.bySourceRoot?.trim().replace(/\/+$/, "");
  const cliCmd = args.cliCommand?.trim() || "ntn-skills";
  const allKnownPool = new Map<string, CatalogEntry>();
  for (const [id, entry] of args.allEntriesById) {
    allKnownPool.set(id, entry);
  }
  for (const entry of args.discoverableEntries) {
    if (!allKnownPool.has(entry.skillId)) {
      allKnownPool.set(entry.skillId, entry);
    }
  }
  const disambiguatedPool = disambiguateCatalogEntriesSourceSlugs([...allKnownPool.values()]);
  const disambiguatedById = new Map(disambiguatedPool.map((e) => [e.skillId, e]));
  const slugCounts = new Map<string, number>();
  for (const e of disambiguatedPool) {
    if (!e.enabled) continue;
    const sl = normalizeSkillSlug(e.name) || e.name.toLowerCase();
    slugCounts.set(sl, (slugCounts.get(sl) ?? 0) + 1);
  }

  const sorted = args.discoverableEntries
    .map((e) => disambiguatedById.get(e.skillId) ?? e)
    .sort((a, b) => {
      const byName = a.name.localeCompare(b.name);
      if (byName !== 0) return byName;
      const sa = resolveEntrySourceInfo(a).sourceSlug ?? "";
      const sb = resolveEntrySourceInfo(b).sourceSlug ?? "";
      return sa.localeCompare(sb);
    });

  const isCollidingEntry = (e: CatalogEntry): boolean => {
    const sl = normalizeSkillSlug(e.name) || e.name.toLowerCase();
    if (args.conflictingSlugs?.has(sl)) return true;
    if (args.byNameEligibleIds && !args.byNameEligibleIds.has(e.skillId)) return true;
    return (slugCounts.get(sl) ?? 0) > 1;
  };

  const formatDisplayLabel = (e: CatalogEntry, forceBare = false): string => {
    const slug = normalizeSkillSlug(e.name) || e.name;
    if (!forceBare && isCollidingEntry(e)) {
      const srcSlug = resolveEntrySourceInfo(e).sourceSlug ?? "native";
      return `${srcSlug}/${slug}`;
    }
    return slug;
  };

  const formatEntryBullet = (e: CatalogEntry, explicitSourceBucketSlug?: string): string => {
    const slug = normalizeSkillSlug(e.name) || e.name;
    const colliding = !explicitSourceBucketSlug && isCollidingEntry(e);
    const entrySourceSlug = resolveEntrySourceInfo(e).sourceSlug;
    const bucketSourceSlug = entrySourceSlug ?? "native";
    const sourceSlug = explicitSourceBucketSlug ?? (colliding ? bucketSourceSlug : undefined);
    const loadTarget = sourceSlug ? `${sourceSlug}/${slug}` : slug;
    const bulletLabel = colliding && sourceSlug ? `${sourceSlug}/${slug}` : slug;
    const reqNames = e.requiresIds
      .map((id) => {
        const dep = disambiguatedById.get(id) ?? args.allEntriesById.get(id);
        return dep ? formatDisplayLabel(dep) : undefined;
      })
      .filter((n): n is string => Boolean(n));
    const desc = summarizeCatalogDescription(e.description, 140);
    const reqSuffix = reqNames.length > 0 ? ` *(requires: ${reqNames.join(", ")})*` : "";
    const bySourcePathSuffix =
      colliding && e.materializedPath && normalizedBySourceRoot
        ? ` *(path: \`${normalizedBySourceRoot}/${bucketSourceSlug}/${slug}/SKILL.md\`)*`
        : "";
    const unmaterializedSuffix = !e.materializedPath
      ? ` *(load via \`${cliCmd} load "${loadTarget}"\`)*`
      : "";
    return `- **${bulletLabel}**: ${desc}${reqSuffix}${bySourcePathSuffix}${unmaterializedSuffix}`;
  };

  const groups = new Map<string, CatalogEntry[]>();
  const sourceGroups = new Map<
    string,
    { readonly sourceName: string; readonly items: CatalogEntry[] }
  >();
  for (const e of sorted) {
    if (e.scenes.length === 0) {
      const srcInfo = resolveEntrySourceInfo(e);
      if (srcInfo.sourceSlug) {
        const existing = sourceGroups.get(srcInfo.sourceSlug);
        if (existing) {
          existing.items.push(e);
        } else {
          sourceGroups.set(srcInfo.sourceSlug, {
            sourceName: srcInfo.sourceName ?? srcInfo.sourceSlug,
            items: [e],
          });
        }
        continue;
      }
    }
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
  const orderedSourceKeys = [...sourceGroups.keys()].sort((a, b) => a.localeCompare(b));

  const files: MaterializedFile[] = [];
  const groupSummaryLines: string[] = [];
  const sourceSummaryLines: string[] = [];
  const sceneLoadLine = normalizedByNameRoot
    ? `Load a skill by reading \`${normalizedByNameRoot}/<name>/SKILL.md\`.`
    : `Load a skill via \`${cliCmd} load "<name>"\`.`;

  for (const gk of orderedGroupKeys) {
    const items = groups.get(gk)!;
    const relPath = `references/${gk}.md`;
    const sampleNames = items.slice(0, 4).map((i) => formatDisplayLabel(i));
    const sampleSuffix =
      sampleNames.length > 0 ? `: ${sampleNames.join(", ")}${items.length > 4 ? "..." : ""}` : "";
    groupSummaryLines.push(`- \`${relPath}\` (${items.length})${sampleSuffix}`);
    const hasCollidingInScene = items.some((i) => isCollidingEntry(i));
    const perSceneLoadLine =
      hasCollidingInScene && normalizedByNameRoot && normalizedBySourceRoot
        ? `Load a skill by reading \`${normalizedByNameRoot}/<name>/SKILL.md\` (for \`<source>/<slug>\` entries, read \`${normalizedBySourceRoot}/<source>/<slug>/SKILL.md\`).`
        : sceneLoadLine;

    const refMd = [
      `# ${gk} (${items.length})`,
      perSceneLoadLine,
      "",
      ...items.map((e) => formatEntryBullet(e)),
      "",
    ].join("\n");
    files.push({
      path: relPath,
      bytes: enc.encode(refMd),
      executable: false,
    });
  }

  for (const sk of orderedSourceKeys) {
    const group = sourceGroups.get(sk)!;
    const relPath = `references/sources/${sk}.md`;
    const sampleNames = group.items.slice(0, 4).map((i) => normalizeSkillSlug(i.name) || i.name);
    const sampleSuffix =
      sampleNames.length > 0
        ? `: ${sampleNames.join(", ")}${group.items.length > 4 ? "..." : ""}`
        : "";
    sourceSummaryLines.push(`- \`${relPath}\` (${group.items.length})${sampleSuffix}`);
    const srcLoadLine = normalizedBySourceRoot
      ? `Load a skill from '${group.sourceName}' by reading \`${normalizedBySourceRoot}/${sk}/<name>/SKILL.md\`.`
      : sceneLoadLine;
    const refMd = [
      `# ${group.sourceName} (${group.items.length})`,
      srcLoadLine,
      "",
      ...group.items.map((e) => formatEntryBullet(e, sk)),
      "",
    ].join("\n");
    files.push({
      path: relPath,
      bytes: enc.encode(refMd),
      executable: false,
    });
  }

  const hasSourcesSection = sourceSummaryLines.length > 0;
  const materializedCount = sorted.filter((e) => Boolean(e.materializedPath)).length;
  const unmaterializedCount = sorted.length - materializedCount;
  const topLoadInstruction = normalizedByNameRoot
    ? unmaterializedCount > 0
      ? `Open the matching scene${hasSourcesSection ? " or source" : ""} file below: ${materializedCount} materialized skill(s) are ready at \`${normalizedByNameRoot}/<name>/SKILL.md\`${normalizedBySourceRoot ? ` (or \`${normalizedBySourceRoot}/<source>/<name>/SKILL.md\`)` : ""}, while ${unmaterializedCount} unmaterialized skill(s) marked *(load via ...)* must be fetched via \`${cliCmd} load "<name>"\`.`
      : hasSourcesSection
        ? `Open the matching scene or source file below, then read \`${normalizedByNameRoot}/<name>/SKILL.md\`${normalizedBySourceRoot ? ` (or \`${normalizedBySourceRoot}/<source>/<name>/SKILL.md\`)` : ""}.`
        : `Open the matching scene file below, then read \`${normalizedByNameRoot}/<name>/SKILL.md\`.`
    : hasSourcesSection
      ? `Open the matching scene or source file below, then run \`${cliCmd} load "<name>"\`.`
      : `Open the matching scene file below, then run \`${cliCmd} load "<name>"\`.`;
  const cliSearchInstruction = `To search all skills (including manual skills) or materialize on demand, run \`${cliCmd} find "<query>" [--source <source>]\` and \`${cliCmd} load "<name>"\`.`;
  const readOnlyBoundaryInstruction = `Read-only snapshot: never edit exports/\`:copy\`/\`store/\` in place or via generic Notion page tools; modify skills only via \`${cliCmd} edit "<qualifiedName>"\` -> local test -> \`${cliCmd} diff --remote\` -> \`${cliCmd} push\`.`;

  const byNameDescClause = normalizedByNameRoot
    ? unmaterializedCount > 0
      ? `; ${materializedCount} materialized at ${normalizedByNameRoot}/<name>/SKILL.md, ${unmaterializedCount} on-demand via ${cliCmd} load`
      : `; skill files live at ${normalizedByNameRoot}/<name>/SKILL.md`
    : "";
  const topDescription = `On-demand index of ${sorted.length} specialized skills by scene${byNameDescClause}. Read ONLY when top-level skills do not cover a specialized workflow or tool; skip for routine coding/Q&A, or use skill_find directly if available.`;

  const sections: string[] = [];
  if (groupSummaryLines.length > 0) {
    sections.push("## Scenes", ...groupSummaryLines, "");
  }
  if (sourceSummaryLines.length > 0) {
    sections.push("## Sources", ...sourceSummaryLines, "");
  }
  if (sections.length === 0) {
    sections.push("## Scenes", "");
  }

  const mainMd = [
    "---",
    `name: ${JSON.stringify(args.routerName)}`,
    `description: ${JSON.stringify(topDescription)}`,
    "---",
    "",
    `# ${args.routerName} (${sorted.length})`,
    topLoadInstruction,
    cliSearchInstruction,
    readOnlyBoundaryInstruction,
    "",
    ...sections,
  ].join("\n");

  files.unshift({
    path: "SKILL.md",
    bytes: enc.encode(mainMd),
    executable: false,
  });

  const effectiveRev = sha256Hex(JSON.stringify(files.map((f) => [f.path, sha256Hex(f.bytes)])));
  return { effectiveRev, files };
}

export function matchesAllowedScenes(
  entryScenes: ReadonlyArray<string>,
  allowedScenes: ReadonlyArray<string> | undefined,
): boolean {
  if (!allowedScenes || allowedScenes.length === 0) return true;
  const allowedLower = new Set(allowedScenes.map((s) => s.trim().toLowerCase()).filter(Boolean));
  if (allowedLower.size === 0) return true;
  return entryScenes.some((s) => allowedLower.has(s.trim().toLowerCase()));
}

export interface ResolvedStrictScope {
  readonly profiles: ReadonlyArray<string>;
  readonly profileSetLower: ReadonlySet<string>;
  readonly skills: ReadonlyArray<string>;
  readonly bareSkillNames: ReadonlyArray<string>;
  readonly bareSkillSlugSet: ReadonlySet<string>;
  readonly qualifiedSkillSlugSet: ReadonlySet<string>;
}

export function isReadonlyMode(
  config?: Pick<ConfigFile, "readonly" | "scope"> | null,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const raw = env.NTN_SKILLS_READONLY?.trim().toLowerCase();
  if (raw === "0" || raw === "false") return false;
  if (raw === "1" || raw === "true") return true;
  return Boolean(config?.readonly || config?.scope?.readonly);
}

export function assertWritableConfigOrFail(
  config: Pick<ConfigFile, "readonly" | "scope"> | null | undefined,
  actionLabel = "mutating command",
  env: NodeJS.ProcessEnv = process.env,
): Effect.Effect<void, ConflictError> {
  if (!isReadonlyMode(config, env)) {
    return Effect.void;
  }
  return Effect.fail(
    new ConflictError({
      kind: "readonly_mode",
      message: `Blocked ${actionLabel}: ntn-skills is configured in read-only mode (set NTN_SKILLS_READONLY=0 to override temporarily).`,
    }),
  );
}

export function resolveStrictScopeOrFail(
  config?: Pick<ConfigFile, "scope"> | null,
): Effect.Effect<ResolvedStrictScope | null, ConflictError> {
  if (config?.scope?.strict !== true) {
    return Effect.succeed(null);
  }
  const profiles = [...new Set((config.scope.profiles ?? []).map((p) => p.trim()).filter(Boolean))];
  const skills = [...new Set((config.scope.skills ?? []).map((s) => s.trim()).filter(Boolean))];
  if (profiles.length === 0 && skills.length === 0) {
    return Effect.fail(
      new ConflictError({
        kind: "scope_restricted",
        message:
          "Configuration enables scope.strict=true without declaring any allowed scope.profiles or scope.skills.",
      }),
    );
  }
  const bareNames = new Set<string>();
  const bareSlugs = new Set<string>();
  const qualifiedSlugs = new Set<string>();
  for (const rawTarget of skills) {
    const parsed = splitScopedSkillTarget(rawTarget);
    if (!parsed.invalid && parsed.scopedSource) {
      const srcSlug = normalizeSourceSlug(parsed.scopedSource);
      const skSlug = normalizeSkillSlug(parsed.skillName) || parsed.skillName.toLowerCase();
      if (srcSlug && skSlug) {
        qualifiedSlugs.add(`${srcSlug}/${skSlug}`);
      }
      bareNames.add(parsed.skillName);
    } else {
      bareNames.add(rawTarget);
      const skSlug = normalizeSkillSlug(rawTarget) || rawTarget.toLowerCase();
      if (skSlug) bareSlugs.add(skSlug);
    }
  }
  return Effect.succeed({
    profiles,
    profileSetLower: new Set(profiles.map((p) => p.toLowerCase())),
    skills,
    bareSkillNames: [...bareNames],
    bareSkillSlugSet: bareSlugs,
    qualifiedSkillSlugSet: qualifiedSlugs,
  });
}

export function matchesStrictScopeSeed(
  skill: Pick<SkillRecord, "name" | "profiles" | "originSourceId">,
  scope: ResolvedStrictScope,
  sourcesById?: ReadonlyMap<string, SourceRecord>,
): boolean {
  if (scope.profiles.length > 0 && matchesProfiles(skill.profiles, scope.profiles)) {
    return true;
  }
  const skSlug = normalizeSkillSlug(skill.name) || skill.name.trim().toLowerCase();
  if (
    scope.bareSkillSlugSet.has(skSlug) ||
    scope.bareSkillSlugSet.has(skill.name.trim().toLowerCase())
  ) {
    return true;
  }
  if (scope.qualifiedSkillSlugSet.size > 0) {
    const src = skill.originSourceId ? sourcesById?.get(skill.originSourceId) : undefined;
    const srcSlug = src ? normalizeSourceSlug(src.name, src.repoUrl) : "native";
    if (srcSlug && scope.qualifiedSkillSlugSet.has(`${srcSlug}/${skSlug}`)) {
      return true;
    }
  }
  return false;
}

export function isProfileAllowedInStrictScope(
  profile: string,
  scope: ResolvedStrictScope,
): boolean {
  return scope.profileSetLower.has(profile.trim().toLowerCase());
}

export function formatSkillCatalogOverview(
  entries: ReadonlyArray<CatalogEntry>,
  options?: { readonly allowedScenes?: ReadonlyArray<string> },
): {
  readonly text: string;
  readonly discoverableCount: number;
  readonly totalCount: number;
} {
  const allowedScenes = (options?.allowedScenes ?? []).map((s) => s.trim()).filter(Boolean);
  const allowedLower =
    allowedScenes.length > 0 ? new Set(allowedScenes.map((s) => s.toLowerCase())) : null;

  if (entries.length === 0) {
    return {
      text:
        allowedScenes.length > 0
          ? `Catalog is empty (scoped to scenes: ${allowedScenes.join(", ")}).`
          : "Catalog is empty.",
      discoverableCount: 0,
      totalCount: 0,
    };
  }

  const disc = entries.filter((e) => e.visibility === "discoverable");
  const sceneCounts = new Map<string, number>();
  const sourceCounts = new Map<string, number>();
  for (const e of disc) {
    if (e.scenes.length === 0 && !allowedLower) {
      const srcInfo = resolveEntrySourceInfo(e);
      if (srcInfo.sourceSlug) {
        sourceCounts.set(srcInfo.sourceSlug, (sourceCounts.get(srcInfo.sourceSlug) ?? 0) + 1);
        continue;
      }
    }
    const rawScenes = e.scenes.length > 0 ? e.scenes : ["general"];
    const scs = allowedLower
      ? rawScenes.filter((s) => allowedLower.has(s.trim().toLowerCase()))
      : rawScenes;
    for (const s of scs) {
      sceneCounts.set(s, (sceneCounts.get(s) ?? 0) + 1);
    }
  }
  const summary =
    [...sceneCounts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([s, c]) => `${s} (${c})`)
      .join(", ") || "(none)";
  const sourceSummary = [...sourceCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([s, c]) => `${s} (${c})`)
    .join(", ");
  const scopePrefix = allowedScenes.length > 0 ? ` (scenes: ${allowedScenes.join(", ")})` : "";
  const sourceClause = sourceSummary ? `; sources: ${sourceSummary}` : "";
  const text = `Catalog overview${scopePrefix}: ${disc.length} discoverable skills (${entries.length} total) across scenes: ${summary}${sourceClause}.\nPass \`query\` (keywords), \`scene\`, and/or \`source\` to search specific skills.`;
  return {
    text,
    discoverableCount: disc.length,
    totalCount: entries.length,
  };
}

export function formatSkillFindResults(args: {
  readonly items: ReadonlyArray<CatalogEntry>;
  readonly limit?: number;
  readonly hasSceneFilter: boolean;
  readonly hasSourceFilter?: boolean;
  readonly omittedManualCount?: number;
  readonly sceneName?: string;
}): {
  readonly text: string;
  readonly shownCount: number;
  readonly totalCount: number;
} {
  const rawLimit = typeof args.limit === "number" && Number.isFinite(args.limit) ? args.limit : 20;
  const maxLimit = Math.min(50, Math.max(1, Math.floor(rawLimit)));
  const shown = args.items.slice(0, maxLimit);
  const fmt = (i: CatalogEntry): string => {
    const visTag = i.visibility !== "discoverable" ? ` [${i.visibility}]` : "";
    const srcSlug = !args.hasSourceFilter ? resolveEntrySourceInfo(i).sourceSlug : null;
    const srcTag = srcSlug ? ` [src:${srcSlug}]` : "";
    const sceneTag = !args.hasSceneFilter && i.scenes.length > 0 ? ` (${i.scenes.join(",")})` : "";
    const flatDesc = i.description.replace(/\s+/g, " ").trim();
    const shortDesc = flatDesc.length > 200 ? `${flatDesc.slice(0, 197)}...` : flatDesc;
    const invBadge = formatCatalogEntryInventoryBadge(i);
    const invTag = invBadge ? ` ${invBadge}` : "";
    return `- ${i.name}${invTag}${visTag}${srcTag}${sceneTag}: ${shortDesc}`;
  };

  const lines = shown.length === 0 ? ["No matching skills found in catalog."] : shown.map(fmt);
  if (args.items.length > maxLimit) {
    lines.push(
      `... showing top ${maxLimit} of ${args.items.length} matches (narrow \`query\` or pass \`scene\`/\`source\`/\`visibility\`).`,
    );
  }
  if (args.omittedManualCount && args.omittedManualCount > 0 && args.sceneName) {
    lines.push(
      `(${args.omittedManualCount} manual skill(s) in scene '${args.sceneName}' omitted; pass \`query\` or \`visibility: "manual"\` to search them.)`,
    );
  }
  return {
    text: lines.join("\n"),
    shownCount: shown.length,
    totalCount: args.items.length,
  };
}

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function escapeSupportingFileWrapperCollision(content: string): string {
  return content.replace(/<\/(skill(?:-file)?)(?=[\s>])/gi, "&lt;/$1");
}

export interface SkillPacketFileSummary {
  readonly path: string;
  readonly sizeBytes: number;
  readonly executable: boolean;
  readonly hasShebang?: boolean;
}

export interface SkillEntrypointResolution {
  readonly kind: "none" | "single" | "ambiguous";
  readonly defaultScript?: string;
  readonly candidates: ReadonlyArray<string>;
}

const NON_ENTRYPOINT_TOP_DIRS = new Set([
  "tests",
  "test",
  "__tests__",
  "assets",
  "references",
  "docs",
  "examples",
  "templates",
  "fixtures",
  "demo",
  "demos",
]);

const RUNNABLE_SCRIPT_EXTENSIONS = new Set([
  ".py",
  ".sh",
  ".bash",
  ".zsh",
  ".ts",
  ".mts",
  ".cts",
  ".tsx",
  ".js",
  ".mjs",
  ".cjs",
  ".ps1",
]);

const NON_EXECUTABLE_DATA_EXTENSIONS = new Set([
  ".md",
  ".markdown",
  ".mdx",
  ".json",
  ".jsonl",
  ".yaml",
  ".yml",
  ".toml",
  ".ini",
  ".cfg",
  ".conf",
  ".txt",
  ".log",
  ".out",
  ".exit",
  ".lock",
  ".lockb",
  ".tla",
  ".mmd",
  ".dot",
  ".csv",
  ".tsv",
  ".sql",
  ".html",
  ".css",
  ".svg",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".ico",
  ".pdf",
  ".zip",
  ".tar",
  ".gz",
  ".zst",
  ".wasm",
]);

const CANONICAL_ENTRYPOINT_PATHS: ReadonlyArray<string> = [
  "src/cli.ts",
  "src/cli.mts",
  "src/cli.cts",
  "src/cli.tsx",
  "src/cli.js",
  "src/cli.mjs",
  "src/cli.cjs",
  "src/cli.py",
  "src/cli.sh",
  "scripts/main.py",
  "scripts/main.ts",
  "scripts/main.mts",
  "scripts/main.cts",
  "scripts/main.tsx",
  "scripts/main.js",
  "scripts/main.mjs",
  "scripts/main.cjs",
  "scripts/main.sh",
  "scripts/run.py",
  "scripts/run.ts",
  "scripts/run.mts",
  "scripts/run.cts",
  "scripts/run.tsx",
  "scripts/run.js",
  "scripts/run.mjs",
  "scripts/run.cjs",
  "scripts/run.sh",
  "scripts/cli.py",
  "scripts/cli.ts",
  "scripts/cli.mts",
  "scripts/cli.cts",
  "scripts/cli.tsx",
  "scripts/cli.js",
  "scripts/cli.mjs",
  "scripts/cli.cjs",
  "scripts/cli.sh",
];

export function isRunnableSkillFileCandidate(file: {
  readonly path: string;
  readonly executable: boolean;
  readonly hasShebang?: boolean;
}): boolean {
  const rel = file.path.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
  if (!rel || rel === "SKILL.md") return false;
  const parts = rel.split("/");
  for (let i = 0; i < parts.length - 1; i++) {
    const dirSeg = parts[i]!.toLowerCase();
    if (NON_ENTRYPOINT_TOP_DIRS.has(dirSeg)) return false;
  }
  const baseLower = parts[parts.length - 1]!.toLowerCase();
  if (
    baseLower === "package.json" ||
    baseLower === "package-lock.json" ||
    baseLower === "bun.lock" ||
    baseLower === "bun.lockb" ||
    baseLower === "__init__.py" ||
    baseLower === "conftest.py" ||
    baseLower === "setup.py" ||
    baseLower.startsWith("readme") ||
    baseLower.startsWith("tsconfig") ||
    baseLower.startsWith("vitest.config.") ||
    baseLower.startsWith("jest.config.") ||
    baseLower.startsWith("eslint.config.") ||
    baseLower.startsWith("biome.") ||
    baseLower.startsWith("test_") ||
    baseLower.endsWith(".d.ts") ||
    baseLower.endsWith(".d.mts") ||
    baseLower.endsWith(".d.cts") ||
    baseLower.endsWith(".min.js") ||
    baseLower.endsWith(".min.mjs") ||
    baseLower.endsWith(".min.cjs") ||
    baseLower.endsWith("_test.py") ||
    /\.(?:test|spec)\.[a-z0-9]+$/i.test(baseLower)
  ) {
    return false;
  }
  const dotIdx = baseLower.lastIndexOf(".");
  const ext = dotIdx >= 0 ? baseLower.slice(dotIdx) : "";
  if (ext && RUNNABLE_SCRIPT_EXTENSIONS.has(ext)) return true;
  return (file.executable || Boolean(file.hasShebang)) && !NON_EXECUTABLE_DATA_EXTENSIONS.has(ext);
}

function extractCandidateStemLower(relPath: string): string {
  const base = relPath.split("/").pop()!.toLowerCase();
  const dotIdx = base.lastIndexOf(".");
  if (dotIdx <= 0) return base;
  const ext = base.slice(dotIdx);
  if (RUNNABLE_SCRIPT_EXTENSIONS.has(ext)) {
    return base.slice(0, dotIdx);
  }
  return base;
}

export function inferSkillEntrypointFromFiles(args: {
  readonly files: ReadonlyArray<SkillPacketFileSummary>;
  readonly skillName?: string;
  readonly packageJsonBin?: unknown;
}): SkillEntrypointResolution {
  const existingByPath = new Map(
    args.files.map((f) => [f.path.replace(/\\/g, "/").replace(/^(?:\.\/)+/, ""), f]),
  );

  // 1. package.json#bin deterministic priority
  const normalizeBinTarget = (val: unknown): string | null => {
    if (typeof val !== "string" || !val.trim()) return null;
    const cleaned = val
      .trim()
      .replace(/\\/g, "/")
      .replace(/^(?:\.\/)+/, "");
    const segs = cleaned.split("/");
    for (let i = 0; i < segs.length - 1; i++) {
      if (NON_ENTRYPOINT_TOP_DIRS.has(segs[i]!.toLowerCase())) return null;
    }
    return existingByPath.has(cleaned) ? cleaned : null;
  };
  let binMatch: string | null = null;
  if (typeof args.packageJsonBin === "string") {
    binMatch = normalizeBinTarget(args.packageJsonBin);
  } else if (args.packageJsonBin && typeof args.packageJsonBin === "object") {
    const rec = args.packageJsonBin as Record<string, unknown>;
    const slug = args.skillName ? normalizeSkillSlug(args.skillName) : "";
    if (slug && rec[slug]) {
      binMatch = normalizeBinTarget(rec[slug]);
    } else if (args.skillName && rec[args.skillName]) {
      binMatch = normalizeBinTarget(rec[args.skillName]);
    } else {
      const validTargets = [
        ...new Set(
          Object.values(rec)
            .map(normalizeBinTarget)
            .filter((v): v is string => Boolean(v)),
        ),
      ];
      if (validTargets.length === 1) {
        binMatch = validTargets[0]!;
      }
    }
  }

  const runnableCandidates = args.files
    .filter((f) => isRunnableSkillFileCandidate(f))
    .map((f) => f.path.replace(/\\/g, "/").replace(/^(?:\.\/)+/, ""))
    .sort((a, b) => a.localeCompare(b));

  if (binMatch) {
    const allCands = runnableCandidates.includes(binMatch)
      ? runnableCandidates
      : [binMatch, ...runnableCandidates];
    return { kind: "single", defaultScript: binMatch, candidates: allCands };
  }

  // 2. Unique runnable script
  if (runnableCandidates.length === 0) {
    return { kind: "none", candidates: [] };
  }
  if (runnableCandidates.length === 1) {
    return {
      kind: "single",
      defaultScript: runnableCandidates[0]!,
      candidates: runnableCandidates,
    };
  }

  // 3. Same-name main entrypoint (`scripts/<skill-slug>[.<ext>]` or `bin/<skill-slug>[.<ext>]`)
  const skillSlug = args.skillName ? normalizeSkillSlug(args.skillName) : "";
  if (skillSlug) {
    const skillNames = new Set([skillSlug, skillSlug.replace(/-/g, "_")]);
    const directScriptHits = runnableCandidates.filter((rel) => {
      const segs = rel.split("/");
      if (segs.length !== 2) return false;
      const dir = segs[0]!.toLowerCase();
      if (dir !== "scripts" && dir !== "bin") return false;
      return skillNames.has(extractCandidateStemLower(rel));
    });
    if (directScriptHits.length === 1) {
      return {
        kind: "single",
        defaultScript: directScriptHits[0]!,
        candidates: runnableCandidates,
      };
    }
    if (directScriptHits.length === 0) {
      const rootHits = runnableCandidates.filter((rel) => {
        if (rel.includes("/")) return false;
        return skillNames.has(extractCandidateStemLower(rel));
      });
      if (rootHits.length === 1) {
        return {
          kind: "single",
          defaultScript: rootHits[0]!,
          candidates: runnableCandidates,
        };
      }
    }
  }

  // 4. Canonical entrypoint whitelist (`src/cli.*` or `scripts/{main,run,cli}.*`)
  const runnableSet = new Set(runnableCandidates);
  const canonicalHits = CANONICAL_ENTRYPOINT_PATHS.filter((p) => runnableSet.has(p));
  if (canonicalHits.length === 1) {
    return {
      kind: "single",
      defaultScript: canonicalHits[0]!,
      candidates: runnableCandidates,
    };
  }

  return { kind: "ambiguous", candidates: runnableCandidates };
}

export function formatCompactByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${Math.max(0, Math.round(bytes || 0))}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1).replace(/\.0$/, "")}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1).replace(/\.0$/, "")}MB`;
}

export function formatCatalogEntryInventoryBadge(entry: {
  readonly fileCount?: number;
  readonly scriptCount?: number;
}): string {
  const fc = entry.fileCount ?? 0;
  const sc = entry.scriptCount ?? 0;
  if (fc <= 0 && sc <= 0) return "";
  const parts: string[] = [];
  if (fc > 0) parts.push(`${fc} ${fc === 1 ? "file" : "files"}`);
  if (sc > 0) parts.push(`${sc} ${sc === 1 ? "script" : "scripts"}`);
  return `[${parts.join(", ")}]`;
}

export function formatLoadedSkillBlock(args: {
  readonly name: string;
  readonly dir: string;
  readonly markdown: string;
  readonly requiresPaths?: Readonly<Record<string, string>>;
  readonly qualifiedName?: string;
  readonly resolvedFromAlias?: string;
  readonly packetFiles?: ReadonlyArray<SkillPacketFileSummary>;
  readonly entrypointResolution?: SkillEntrypointResolution;
  readonly supportingFiles?: ReadonlyArray<{
    readonly path: string;
    readonly content: string;
  }>;
}): string {
  const parsed = parseSkillFrontmatter(args.markdown);
  let bodyText = parsed.hasFrontmatter ? parsed.body.replace(/^\n+/, "") : args.markdown;
  let inlineReqLine = "";
  const leadingReqMatch = bodyText.match(/^Requires:\s*([^\n]+)\n+/);
  if (leadingReqMatch) {
    inlineReqLine = leadingReqMatch[1]!.trim();
    bodyText = bodyText.slice(leadingReqMatch[0].length);
  }
  const pairs = Object.entries(args.requiresPaths ?? {}).map(([k, v]) => `${k}=${v}`);
  const mergedReq = pairs.length > 0 ? pairs.join(", ") : inlineReqLine;
  const reqLine = mergedReq ? `\nRequires: ${mergedReq}` : "";
  const editTarget = args.qualifiedName?.trim() || args.name;
  const supportingInventory = (args.packetFiles ?? []).filter((f) => f.path !== "SKILL.md");
  let inventoryLines = "";
  if (supportingInventory.length > 0) {
    const MAX_SHOWN_FILES = 8;
    const shown = supportingInventory
      .slice(0, MAX_SHOWN_FILES)
      .map((f) => `${f.path}${f.executable ? "*" : ""} (${formatCompactByteSize(f.sizeBytes)})`);
    const moreSuffix =
      supportingInventory.length > MAX_SHOWN_FILES
        ? `, +${supportingInventory.length - MAX_SHOWN_FILES} more`
        : "";
    inventoryLines += `\nFiles: ${shown.join(", ")}${moreSuffix}`;
    const ep =
      args.entrypointResolution ??
      inferSkillEntrypointFromFiles({ files: supportingInventory, skillName: args.name });
    if (ep.kind === "single" && ep.defaultScript) {
      inventoryLines += `\nEntrypoints: ntn-skills run "${editTarget}" (runs ${ep.defaultScript})`;
    } else if (ep.candidates.length > 0) {
      const shownEp = ep.candidates.slice(0, 4).map((c) => `ntn-skills run "${editTarget}" "${c}"`);
      const epMore = ep.candidates.length > 4 ? ` (+${ep.candidates.length - 4} more)` : "";
      inventoryLines += `\nEntrypoints: ${shownEp.join(" | ")}${epMore}`;
    }
  }
  const extraFrontmatter =
    parsed.hasFrontmatter && parsed.extraLines.length > 0
      ? `---\n${parsed.extraLines.join("\n")}\n---\n\n`
      : "";
  const aliasLine =
    args.resolvedFromAlias &&
    normalizeSkillSlug(args.resolvedFromAlias) !== normalizeSkillSlug(args.name)
      ? `Deprecated alias '${args.resolvedFromAlias}' -> '${editTarget}'; update callers to '${editTarget}'.\n`
      : "";
  const cleanPayload = `${extraFrontmatter}${bodyText.trim()}`.trim();
  const supportingSection =
    args.supportingFiles && args.supportingFiles.length > 0
      ? `\n\n${args.supportingFiles
          .map(
            (sf) =>
              `<skill-file path="${escapeXmlAttr(sf.path)}">\n${escapeSupportingFileWrapperCollision(sf.content.trimEnd())}\n</skill-file>`,
          )
          .join("\n\n")}`
      : "";
  return `<skill name="${args.name}" path="${args.dir}">\n${aliasLine}References are relative to ${args.dir}.${reqLine}${inventoryLines}\n\n${cleanPayload}${supportingSection}\n</skill>`;
}

export function formatLoadedSourceBlock(args: {
  readonly sourceSlug: string;
  readonly sourceName: string;
  readonly repoUrl?: string | null;
  readonly bySourceDir?: string;
  readonly members: ReadonlyArray<CatalogEntry>;
}): string {
  const sorted = [...args.members].sort((a, b) => a.name.localeCompare(b.name));
  const pathAttr = args.bySourceDir ? ` path="${args.bySourceDir}"` : "";
  const repoAttr = args.repoUrl ? ` repo="${args.repoUrl}"` : "";
  const bullets = sorted.map((m) => {
    const slug = normalizeSkillSlug(m.name) || m.name;
    const desc = summarizeCatalogDescription(m.description, 150);
    const sceneSuffix = m.scenes.length > 0 ? ` [${m.scenes.join(",")}]` : "";
    return `- **${slug}**${sceneSuffix}: ${desc}`;
  });
  return [
    `<skill-source name="${args.sourceSlug}" title="${args.sourceName.replace(/"/g, "'")}" skills="${sorted.length}"${pathAttr}${repoAttr}>`,
    `Repository skill index for '${args.sourceName}' (${sorted.length} skill${sorted.length === 1 ? "" : "s"}). Call \`skill_load("${args.sourceSlug}/<skill-name>")\` to load only the specific member skill(s) needed for this task:`,
    "",
    ...bullets,
    "</skill-source>",
  ].join("\n");
}
