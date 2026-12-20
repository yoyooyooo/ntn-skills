import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fsp from "node:fs/promises";
import * as nodePath from "node:path";
import { Context, Effect, Layer } from "effect";
import { AuthError, ConflictError, type StoreError, UpstreamError } from "../domain/errors.ts";
import type { MaterializedFile } from "../domain/models.ts";
import {
  IGNORED_MANAGED_COPY_BASENAMES,
  computeSubtreeDigest,
  extractFileUrlPath,
  normalizeGitRemoteUrl,
  normalizeRepoIdentity,
  normalizeSkillSlug,
  parseGitHubRepoUrl,
  parseGitRemoteUrl,
  parseNestedSkillRootPattern,
  parseRootPrefixes,
  parseSkillFrontmatter,
  redactUrlCredentials,
  resolveCanonicalSkillName,
  sha256Hex,
} from "../domain/policy.ts";
import { directNodeFetch } from "../notion/notion-client.ts";
import { readStoredCredentials } from "../store/credentials.ts";
import {
  DEAD_PROC_TMP_RE,
  StorePort,
  isProcessAlive,
  removeInternalCachePath,
  repoGitCacheKey,
} from "../store/store.ts";

export interface DiscoveredRepoSkill {
  readonly name: string;
  readonly description: string;
  readonly disableModelInvocation: boolean;
  readonly sourcePath: string;
  readonly rawSkillMarkdown: string;
  readonly relativeFiles: ReadonlyArray<string>;
}

export const ALWAYS_IGNORED_REPO_DIRS: ReadonlySet<string> = new Set([
  ".git",
  "node_modules",
  ".worktree",
  ".worktrees",
  ".cache",
  ".state",
  "__pycache__",
  "vendor",
  ".venv",
  "skill-snapshots",
  "notion-stage",
]);

export const DEFAULT_FILTERED_REPO_DIRS: ReadonlySet<string> = new Set([
  "dist",
  "build",
  "test",
  "tests",
  "testdata",
  "__tests__",
  "fixtures",
  "fixture",
  "e2e",
  ".agents",
  ".agent",
  ".pi",
  ".cursor",
  ".codex",
  ".gemini",
  ".opencode",
  ".windsurf",
  ".cline",
  ".roo",
  ".github",
  ".skillshare",
  ".automations",
  "automations",
  ".vc",
  "harness",
]);

export const MIRROR_SKILL_PATH_SEGMENTS: ReadonlySet<string> = new Set([
  "agents",
  ".agents",
  "agent",
  ".agent",
  "pi",
  ".pi",
  "claude-code",
  "claude-plugin",
  "claude",
  ".claude",
  "cursor-plugin",
  "cursor",
  ".cursor",
  "codex-plugin",
  "codex",
  ".codex",
  "gemini",
  ".gemini",
  "opencode",
  ".opencode",
  "windsurf",
  ".windsurf",
  "cline",
  ".cline",
  "roo",
  ".roo",
  ".github",
  ".skillshare",
  "dist",
  "build",
  "out",
  "examples",
  "example",
  "samples",
  "sample",
  "mirror",
  "mirrors",
  "archive",
  "archived",
  "deprecated",
  "legacy",
  "automations",
]);

interface RepoSkillDirMatch {
  readonly segment: string;
  readonly kind: "literal" | "nested-skill";
  readonly fallbackName: string;
}

function directoryHasFilteredSegment(segs: ReadonlyArray<string>): boolean {
  return segs.some(
    (seg) =>
      DEFAULT_FILTERED_REPO_DIRS.has(seg.toLowerCase()) ||
      ALWAYS_IGNORED_REPO_DIRS.has(seg.toLowerCase()),
  );
}

function matchRepoSkillDirectory(
  dir: string,
  prefixes: ReadonlyArray<string>,
): RepoSkillDirMatch | null {
  if (dir === "." || prefixes.length === 0) return null;
  const dirSegs = dir.split("/");
  let best: (RepoSkillDirMatch & { readonly rank: number }) | null = null;
  for (const segment of prefixes) {
    const nested = parseNestedSkillRootPattern(segment);
    if (nested) {
      const prefixSegs = nested.prefix ? nested.prefix.split("/") : [];
      if (dirSegs.length !== prefixSegs.length + 2) continue;
      let aligned = true;
      for (let i = 0; i < prefixSegs.length; i++) {
        if (dirSegs[i] !== prefixSegs[i]) {
          aligned = false;
          break;
        }
      }
      if (!aligned) continue;
      const parent = dirSegs[prefixSegs.length] ?? "";
      if (dirSegs[prefixSegs.length + 1] !== "skill") continue;
      if (
        !parent ||
        parent === "." ||
        parent === ".." ||
        parent.includes("*") ||
        DEFAULT_FILTERED_REPO_DIRS.has(parent.toLowerCase()) ||
        ALWAYS_IGNORED_REPO_DIRS.has(parent.toLowerCase())
      ) {
        continue;
      }
      const cand = {
        segment,
        kind: "nested-skill" as const,
        fallbackName: parent,
        rank: 10_000 + segment.length,
      };
      if (!best || cand.rank > best.rank) best = cand;
      continue;
    }
    if (segment.includes("*")) continue;
    if (!(dir === segment || dir.startsWith(`${segment}/`))) continue;
    const tailSegs = dirSegs.slice(segment.split("/").length);
    if (directoryHasFilteredSegment(tailSegs)) continue;
    const fallbackName = dirSegs[dirSegs.length - 1];
    if (!fallbackName) continue;
    const cand = {
      segment,
      kind: "literal" as const,
      fallbackName,
      rank: segment.length,
    };
    if (!best || cand.rank > best.rank) best = cand;
  }
  if (!best) return null;
  return { segment: best.segment, kind: best.kind, fallbackName: best.fallbackName };
}

export function isRepoSkillMarkdownPathAllowed(mdPath: string, rootPrefix?: string): boolean {
  if (mdPath !== "SKILL.md" && !mdPath.endsWith("/SKILL.md")) return false;
  const dir = mdPath === "SKILL.md" ? "." : mdPath.slice(0, -"/SKILL.md".length);
  const dirSegs = dir === "." ? [] : dir.split("/");
  if (dirSegs.some((seg) => ALWAYS_IGNORED_REPO_DIRS.has(seg.toLowerCase()))) {
    return false;
  }
  const prefixes = parseRootPrefixes(rootPrefix);
  if (prefixes.length === 0) {
    return !dirSegs.some((seg) => DEFAULT_FILTERED_REPO_DIRS.has(seg.toLowerCase()));
  }
  return matchRepoSkillDirectory(dir, prefixes) !== null;
}

export function compareCanonicalSkillSourcePaths(
  dirA: string,
  dirB: string,
  skillName?: string,
): number {
  const score = (rawDir: string) => {
    const dir =
      rawDir === "" || rawDir === "." ? "." : rawDir.replace(/^\.\/+|^\/+|\/+$/g, "") || ".";
    const segs = dir === "." ? [] : dir.split("/");
    const lowerSegs = segs.map((s) => s.toLowerCase());
    const ancestorSegs = lowerSegs.slice(0, -1);
    const skillLower = (skillName ?? "").trim().toLowerCase();
    const skillSlug = normalizeSkillSlug(skillLower);
    let mirrorCount = ancestorSegs.filter((s) => MIRROR_SKILL_PATH_SEGMENTS.has(s)).length;
    if (
      lowerSegs.length === 1 &&
      MIRROR_SKILL_PATH_SEGMENTS.has(lowerSegs[0]!) &&
      lowerSegs[0] !== skillLower &&
      lowerSegs[0] !== skillSlug
    ) {
      mirrorCount++;
    }
    const hiddenCount = segs.filter((s) => s.startsWith(".")).length;
    let layoutTier = 3;
    if (lowerSegs.length === 2 && lowerSegs[0] === "skills") {
      layoutTier = 0;
    } else if (
      (lowerSegs.length === 3 && lowerSegs[1] === "skills") ||
      (lowerSegs.length === 4 && lowerSegs[0] === "plugins" && lowerSegs[2] === "skills")
    ) {
      layoutTier = 1;
    } else if (
      (lowerSegs.length >= 3 && lowerSegs[0] === "skills") ||
      dir === "." ||
      lowerSegs.length === 1
    ) {
      layoutTier = 2;
    }
    return { mirrorCount, hiddenCount, layoutTier, depth: segs.length, dir };
  };
  const a = score(dirA);
  const b = score(dirB);
  if (a.mirrorCount !== b.mirrorCount) return a.mirrorCount - b.mirrorCount;
  if (a.hiddenCount !== b.hiddenCount) return a.hiddenCount - b.hiddenCount;
  if (a.layoutTier !== b.layoutTier) return a.layoutTier - b.layoutTier;
  if (a.depth !== b.depth) return a.depth - b.depth;
  return a.dir.localeCompare(b.dir);
}

export function selectCanonicalRepoSkills(args: {
  readonly repoUrl: string;
  readonly allFilePaths: ReadonlyArray<string>;
  readonly skillMarkdownByPath: ReadonlyMap<string, string>;
  readonly rootPrefix?: string;
}): ReadonlyArray<DiscoveredRepoSkill> {
  const parsedRemote = parseGitRemoteUrl(args.repoUrl);
  const repoTail =
    parsedRemote?.pathSegments[parsedRemote.pathSegments.length - 1] ||
    args.repoUrl
      .trim()
      .replace(/\/+$/, "")
      .replace(/\.git$/i, "")
      .split(/[/:]/)
      .filter(Boolean)
      .pop() ||
    "root-skill";
  const prefixes = parseRootPrefixes(args.rootPrefix);
  const bestByKey = new Map<string, DiscoveredRepoSkill>();
  const segmentHits = new Map<string, Map<string, string>>();
  const sortedMdPaths = [...args.skillMarkdownByPath.keys()].sort((a, b) => a.localeCompare(b));

  for (const mdPath of sortedMdPaths) {
    if (!isRepoSkillMarkdownPathAllowed(mdPath, args.rootPrefix)) continue;
    const dir = mdPath === "SKILL.md" ? "." : mdPath.slice(0, -"/SKILL.md".length);
    const matched = prefixes.length > 0 ? matchRepoSkillDirectory(dir, prefixes) : null;
    const prefix = dir === "." ? "" : `${dir}/`;
    const relFiles = args.allFilePaths
      .filter((p) => (prefix === "" ? true : p.startsWith(prefix)) && !p.split("/").includes(".."))
      .map((p) => (prefix === "" ? p : p.slice(prefix.length)))
      .sort((a, b) => a.localeCompare(b));
    const rawText = args.skillMarkdownByPath.get(mdPath) ?? "";
    const parsed = parseSkillFrontmatter(rawText);
    const fallbackName = dir === "." ? repoTail : (matched?.fallbackName ?? dir.split("/").pop()!);
    const finalName = resolveCanonicalSkillName(parsed.name, fallbackName);
    if (!finalName) continue;

    const candidate: DiscoveredRepoSkill = {
      name: finalName,
      description: parsed.description || "",
      disableModelInvocation: parsed.disableModelInvocation,
      sourcePath: dir,
      rawSkillMarkdown: rawText,
      relativeFiles: relFiles,
    };
    const dedupKey = normalizeSkillSlug(finalName) || finalName.toLowerCase();
    if (matched) {
      let bySegment = segmentHits.get(dedupKey);
      if (!bySegment) {
        bySegment = new Map();
        segmentHits.set(dedupKey, bySegment);
      }
      const prevPath = bySegment.get(matched.segment);
      if (
        !prevPath ||
        compareCanonicalSkillSourcePaths(candidate.sourcePath, prevPath, finalName) < 0
      ) {
        bySegment.set(matched.segment, candidate.sourcePath);
      }
    }
    const prev = bestByKey.get(dedupKey);
    if (
      !prev ||
      compareCanonicalSkillSourcePaths(candidate.sourcePath, prev.sourcePath, finalName) < 0
    ) {
      bestByKey.set(dedupKey, candidate);
    }
  }

  const collisions: string[] = [];
  for (const dedupKey of [...segmentHits.keys()].sort((a, b) => a.localeCompare(b))) {
    const bySegment = segmentHits.get(dedupKey)!;
    if (bySegment.size < 2) continue;
    const displayName = bestByKey.get(dedupKey)?.name ?? dedupKey;
    const parts = [...bySegment.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]))
      .map(([segment, sourcePath]) => `'${sourcePath}' (root '${segment}')`);
    collisions.push(`'${displayName}' from ${parts.join(" and ")}`);
  }
  if (collisions.length > 0) {
    throw new ConflictError({
      kind: "duplicate_name",
      message: `Duplicate skill name ${collisions.join("; ")} discovered from multiple root prefixes in the same source. Narrow --root or rename one of the skills.`,
      details: collisions,
    });
  }

  return [...bestByKey.values()].sort((a, b) => a.sourcePath.localeCompare(b.sourcePath));
}

export interface UpstreamService {
  readonly resolveHeadCommit: (
    repoUrl: string,
    ref: string,
  ) => Effect.Effect<string, UpstreamError | AuthError>;
  readonly resolveDefaultBranchAndCommit?: (
    repoUrl: string,
  ) => Effect.Effect<
    { readonly ref: string; readonly commitSha: string },
    UpstreamError | AuthError
  >;
  readonly fetchSubtree: (args: {
    readonly repoUrl: string;
    readonly commitSha: string;
    readonly sourcePath: string;
  }) => Effect.Effect<ReadonlyArray<MaterializedFile>, UpstreamError | AuthError | StoreError>;
  readonly scanRepoSkills: (args: {
    readonly repoUrl: string;
    readonly commitSha: string;
    readonly rootPrefix?: string;
  }) => Effect.Effect<
    ReadonlyArray<DiscoveredRepoSkill>,
    UpstreamError | AuthError | StoreError | ConflictError
  >;
  readonly renderUpstreamFilesIndex: (args: {
    readonly repoUrl: string;
    readonly commitSha: string;
    readonly sourcePath: string;
    readonly files: ReadonlyArray<MaterializedFile>;
  }) => string;
  readonly downloadExternalAsset: (args: {
    readonly url: string;
    readonly expectedSha256?: string;
  }) => Effect.Effect<Uint8Array, UpstreamError | AuthError | StoreError>;
}

export class UpstreamPort extends Context.Service<UpstreamPort, UpstreamService>()(
  "@ntn-skills/core/UpstreamPort",
) {}

export function parseGitHubRepo(
  repoUrl: string,
): { readonly owner: string; readonly repo: string } | null {
  return parseGitHubRepoUrl(repoUrl);
}

export function parseLsRemoteSymrefHead(lsRemoteStdout: string): {
  readonly ref: string | null;
  readonly commitSha: string | null;
} {
  let detectedRef: string | null = null;
  let commitSha: string | null = null;
  for (const rawLine of lsRemoteStdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const symMatch = line.match(/^ref:\s+(\S+)\s+HEAD$/);
    if (symMatch?.[1]) {
      const target = symMatch[1];
      detectedRef = target.startsWith("refs/heads/") ? target.slice("refs/heads/".length) : target;
      continue;
    }
    const shaMatch = line.match(/^([0-9a-f]{40})\s+HEAD$/i);
    if (shaMatch?.[1]) {
      commitSha = shaMatch[1].toLowerCase();
    }
  }
  return { ref: detectedRef, commitSha };
}

export function pickCanonicalLsRemoteSha(lsRemoteStdout: string, ref: string): string | null {
  const cleanRef = ref.trim() || "HEAD";
  const rows: Array<{ readonly sha: string; readonly refName: string }> = [];
  for (const rawLine of lsRemoteStdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const [sha, refName] = line.split(/\s+/);
    if (sha && /^[0-9a-f]{40}$/i.test(sha)) {
      rows.push({ sha: sha.toLowerCase(), refName: refName ?? "" });
    }
  }
  if (rows.length === 0) return null;
  const candidates =
    cleanRef === "HEAD"
      ? ["HEAD"]
      : cleanRef.startsWith("refs/")
        ? cleanRef.endsWith("^{}")
          ? [cleanRef, cleanRef.slice(0, -3)]
          : [`${cleanRef}^{}`, cleanRef]
        : [`refs/heads/${cleanRef}`, `refs/tags/${cleanRef}^{}`, `refs/tags/${cleanRef}`, cleanRef];
  for (const targetRef of candidates) {
    const exact = rows.find((r) => r.refName === targetRef);
    if (exact) return exact.sha;
  }
  return null;
}

const TAILSCALE_DOMAIN_SUFFIX = [".ts", ".net"].join("");
const DEFAULT_INTERNAL_NO_PROXY = `${TAILSCALE_DOMAIN_SUFFIX},.local,.lan,.internal,.home.arpa,localhost,127.0.0.1,::1`;
const PROXY_ENV_KEYS = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
] as const;

function extractHostAndPortForProxyCheck(rawUrl: string): {
  readonly host: string;
  readonly effectivePort: string | null;
} | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  const parsed = parseGitRemoteUrl(trimmed);
  if (parsed?.host) {
    const effectivePort =
      parsed.port ||
      (parsed.scheme === "https"
        ? "443"
        : parsed.scheme === "http"
          ? "80"
          : parsed.scheme === "ssh"
            ? "22"
            : null);
    return { host: parsed.host, effectivePort };
  }
  try {
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
      const u = new URL(trimmed);
      const proto = u.protocol.replace(/:$/, "").toLowerCase();
      const effectivePort = u.port || (proto === "https" ? "443" : proto === "http" ? "80" : null);
      return { host: u.hostname.replace(/^\[|\]$/g, "").toLowerCase(), effectivePort };
    }
  } catch {
    // ignore malformed URL
  }
  return null;
}

function matchesNoProxySpec(
  host: string,
  effectivePort: string | null,
  rawNoProxySpec: string,
): boolean {
  if (!rawNoProxySpec.trim()) return false;
  for (const rawEntry of rawNoProxySpec.split(",")) {
    const entry = rawEntry.trim().toLowerCase();
    if (!entry) continue;
    if (entry === "*") return true;

    let ruleHost = entry;
    let rulePort: string | null = null;
    const ipv6BracketMatch = entry.match(/^\[([0-9a-f:]+)\](?::(\d+))?$/i);
    if (ipv6BracketMatch?.[1]) {
      ruleHost = ipv6BracketMatch[1].toLowerCase();
      rulePort = ipv6BracketMatch[2] ?? null;
    } else {
      const hostPortMatch = entry.match(/^([^:]+):(\d+)$/);
      if (hostPortMatch?.[1] && hostPortMatch[2]) {
        ruleHost = hostPortMatch[1];
        rulePort = hostPortMatch[2];
      }
    }

    if (rulePort !== null && effectivePort !== rulePort) {
      continue;
    }
    if (ruleHost === "*") return true;

    const normRule = ruleHost.startsWith("*.") ? ruleHost.slice(1) : ruleHost;
    if (normRule.startsWith(".")) {
      const bare = normRule.slice(1);
      if (bare && (host === bare || host.endsWith(normRule))) {
        return true;
      }
    } else if (host === normRule || host.endsWith(`.${normRule}`)) {
      return true;
    }
  }
  return false;
}

export function shouldBypassProxyForUrl(rawUrl: string, noProxyEnv?: string): boolean {
  const trimmed = rawUrl.trim();
  if (trimmed.startsWith("/") || /^file:(?:\/\/|\/)/i.test(trimmed)) {
    return true;
  }
  const extracted = extractHostAndPortForProxyCheck(rawUrl);
  if (!extracted) return false;
  const { host, effectivePort } = extracted;
  if (
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "::1" ||
    host === "0.0.0.0" ||
    (!host.includes(".") && !host.includes(":"))
  ) {
    return true;
  }
  if (
    host.endsWith(TAILSCALE_DOMAIN_SUFFIX) ||
    host.endsWith(".local") ||
    host.endsWith(".lan") ||
    host.endsWith(".internal") ||
    host.endsWith(".home.arpa")
  ) {
    return true;
  }
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const a = Number(ipv4[1]);
    const b = Number(ipv4[2]);
    if (a === 10 || a === 127) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    // Tailscale CGNAT 100.64.0.0/10
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  const effectiveNoProxy = noProxyEnv ?? (process.env.NO_PROXY || process.env.no_proxy || "");
  if (effectiveNoProxy && matchesNoProxySpec(host, effectivePort, effectiveNoProxy)) {
    return true;
  }
  return false;
}

export function hasActiveProxyEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return PROXY_ENV_KEYS.some((k) => Boolean(env[k]?.trim()));
}

export function isProxyOrGatewayInterceptionError(errText: string): boolean {
  if (!errText) return false;
  return /received http code \d+ from proxy|proxy connect|connect tunnel failed|could not resolve proxy|proxy authentication|407 |returned error: (?:403|502|503|504)\b|http\/[12](?:\.[01])?\s+(?:403|502|503|504)\b|\bhttp (?:403|502|503|504)\b|status code (?:403|502|503|504)\b|failed to connect to .* port|couldn't connect to server|connection refused|econnrefused|connection reset|econnreset|timed out|etimedout|empty reply from server|recv failure|ssl_error_syscall|unexpected eof|tls handshake/i.test(
    errText,
  );
}

export function isSshTransientHandshakeError(errText: string): boolean {
  if (!errText) return false;
  return /kex_exchange_identification|connection closed by .* port|connection reset by peer|broken pipe/i.test(
    errText,
  );
}

const SINGLE_COMMIT_OR_OBJECT_ERROR_RE =
  /not our ref|unadvertised object|couldn't find remote ref|could not find remote ref|remote ref .* does not exist|no such ref|bad object|reference is not a tree|unable to read tree|did not match any file\(s\) known to git|want [0-9a-f]{7,40} not valid|missing object/i;

const REPO_LEVEL_UNREACHABLE_OR_AUTH_RE =
  /could not resolve host|could not resolve hostname|could not resolve proxy|enotfound|eai_again|nodename nor servname provided|temporary failure in name resolution|name or service not known|failed to connect to|couldn't connect to server|could not connect to server|connection refused|econnrefused|connection reset|econnreset|connection timed out|operation timed out|timed out|etimedout|network is unreachable|enetunreach|no route to host|ehostunreach|empty reply from server|recv failure|ssl_error_syscall|unexpected eof|tls handshake|unable to access|kex_exchange_identification|connection closed by|broken pipe|permission denied|host key verification failed|could not read from remote repository|received http code \d+ from proxy|proxy connect|connect tunnel failed|proxy authentication|\b407\b|returned error: (?:401|403|404|500|502|503|504)\b|http\/[12](?:\.[01])?\s+(?:401|403|404|500|502|503|504)\b|\bhttp (?:401|403|404|500|502|503|504)\b|status code (?:401|403|404|500|502|503|504)\b|authentication failed|could not read username|terminal prompts disabled|access denied|unauthorized|forbidden|repository ['"].*['"] not found|repository not found|does not appear to be a git repository|project not found/i;

export function isRepoLevelUnreachableOrAuthFailure(msg: string): boolean {
  if (!msg) return false;
  if (SINGLE_COMMIT_OR_OBJECT_ERROR_RE.test(msg)) {
    return false;
  }
  return REPO_LEVEL_UNREACHABLE_OR_AUTH_RE.test(msg);
}

function makeSafeUpstreamError(url: string, message: string): UpstreamError {
  return new UpstreamError({
    url: redactUrlCredentials(url),
    message: redactUrlCredentials(message),
  });
}

function coerceSafeUpstreamError(err: unknown, fallbackUrl: string): UpstreamError | AuthError {
  if (err instanceof AuthError) {
    const cleanMsg = redactUrlCredentials(err.message);
    return cleanMsg === err.message
      ? err
      : new AuthError({ provider: err.provider, message: cleanMsg });
  }
  if (err instanceof UpstreamError) {
    const cleanUrl = err.url !== undefined ? redactUrlCredentials(err.url) : undefined;
    const cleanMsg = redactUrlCredentials(err.message);
    return cleanUrl === err.url && cleanMsg === err.message
      ? err
      : new UpstreamError({
          ...(cleanUrl !== undefined ? { url: cleanUrl } : {}),
          message: cleanMsg,
        });
  }
  return makeSafeUpstreamError(fallbackUrl, String(err));
}

function isSparseProtocolFallbackCandidate(errText: string): boolean {
  if (!errText) return false;
  return /filter[^\n]*not (?:supported|recognized)|invalid filter-spec|unknown option[^\n]*filter|does not support[^\n]*filter|unadvertised object|not our ref|dumb http transport/i.test(
    errText,
  );
}

function isGitCredentialPromptDisabledError(errText: string): boolean {
  if (!errText) return false;
  return /could not read Username|terminal prompts disabled|Authentication failed for/i.test(
    errText,
  );
}

function isNonGitHubHttpRemote(rawUrl: string): boolean {
  const norm = normalizeGitRemoteUrl(rawUrl);
  if (!/^https?:\/\//i.test(norm)) return false;
  if (parseGitHubRepo(norm)) return false;
  return !/^https?:\/\/([^/]+\.)?github(usercontent)?\.com(?:\/|$)/i.test(norm);
}

export function buildGitSubprocessEnv(
  bypassProxy: boolean,
  extraEnv?: Readonly<Record<string, string>>,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  const existingNoProxy = env.NO_PROXY || env.no_proxy || "";
  const mergedNoProxy = Array.from(
    new Set(
      `${existingNoProxy},${DEFAULT_INTERNAL_NO_PROXY}`
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ).join(",");
  env.NO_PROXY = mergedNoProxy;
  env.no_proxy = mergedNoProxy;
  if (bypassProxy) {
    for (const k of PROXY_ENV_KEYS) {
      Reflect.deleteProperty(env, k);
    }
  }
  if (extraEnv) {
    for (const [k, v] of Object.entries(extraEnv)) {
      env[k] = v;
    }
  }
  return env;
}

const STALE_GIT_LOCK_FILES = [
  "shallow.lock",
  "config.lock",
  "HEAD.lock",
  "index.lock",
  "packed-refs.lock",
] as const;

async function cleanStaleGitRepoLocks(gitCacheDir: string): Promise<void> {
  await Promise.all(
    STALE_GIT_LOCK_FILES.map((name) =>
      fsp.rm(nodePath.join(gitCacheDir, name), { force: true }).catch(() => undefined),
    ),
  );
}

async function sweepDeadProcessRepoTmpDirs(reposRoot: string): Promise<void> {
  const tmpRoot = nodePath.join(reposRoot, ".tmp");
  const names = await fsp.readdir(tmpRoot).catch(() => [] as string[]);
  await Promise.all(
    names.map(async (name) => {
      const m = name.match(DEAD_PROC_TMP_RE);
      if (m && !isProcessAlive(Number(m[1]))) {
        await removeInternalCachePath(nodePath.join(tmpRoot, name)).catch(() => undefined);
      }
    }),
  );
}

const repoGitLocks = new Map<string, Promise<unknown>>();
async function withRepoGitLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = repoGitLocks.get(key) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(fn);
  repoGitLocks.set(key, next);
  try {
    return await next;
  } finally {
    if (repoGitLocks.get(key) === next) {
      repoGitLocks.delete(key);
    }
  }
}

async function runCmd(
  bin: string,
  args: ReadonlyArray<string>,
  opts?: {
    readonly cwd?: string;
    readonly timeoutMs?: number;
    readonly bypassProxy?: boolean;
    readonly preserveUrlScopedProxy?: boolean;
    readonly extraEnv?: Readonly<Record<string, string>>;
  },
): Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }> {
  const timeoutMs = opts?.timeoutMs ?? 60_000;
  const bypassProxy = Boolean(opts?.bypassProxy);
  const finalArgs =
    bypassProxy && bin === "git" && !opts?.preserveUrlScopedProxy
      ? ["-c", "http.proxy=", "-c", "https.proxy=", ...args]
      : [...args];
  return new Promise((resolve, reject) => {
    const child = spawn(bin, finalArgs, {
      cwd: opts?.cwd,
      stdio: ["ignore", "pipe", "pipe"],
      env: buildGitSubprocessEnv(bypassProxy, opts?.extraEnv),
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
    }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (c) => {
      stdout += c;
    });
    child.stderr.on("data", (c) => {
      stderr += c;
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      const cleanMsg = redactUrlCredentials(err.message);
      if (cleanMsg !== err.message) {
        err.message = cleanMsg;
      }
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(
          new Error(
            redactUrlCredentials(`${bin} ${args.join(" ")} timed out after ${timeoutMs}ms`),
          ),
        );
      } else {
        resolve({ code: code ?? 1, stdout, stderr: redactUrlCredentials(stderr) });
      }
    });
  });
}

export async function hasGitUrlScopedProxy(repoUrl: string, cwd?: string): Promise<boolean> {
  const normUrl = normalizeGitRemoteUrl(repoUrl);
  if (!/^https?:\/\//i.test(normUrl)) return false;
  for (const key of ["http.proxy", "https.proxy"] as const) {
    const probe = await runCmd(
      "git",
      ["-c", "http.proxy=", "-c", "https.proxy=", "config", "--get-urlmatch", key, normUrl],
      { ...(cwd ? { cwd } : {}), timeoutMs: 3_000 },
    ).catch(() => ({ code: 1, stdout: "", stderr: "" }));
    if (probe.code === 0 && probe.stdout.trim().length > 0) {
      return true;
    }
  }
  return false;
}

let cachedGhCliToken: string | null | undefined;
async function resolveGitHubToken(configPath?: string): Promise<string | null> {
  const envTok = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (envTok?.trim()) return envTok.trim();
  const stored = await readStoredCredentials(configPath);
  if (stored.githubToken?.trim()) return stored.githubToken.trim();
  if (cachedGhCliToken !== undefined) return cachedGhCliToken;
  try {
    const r = await runCmd("gh", ["auth", "token"], { timeoutMs: 5_000 });
    cachedGhCliToken = r.code === 0 && r.stdout.trim() ? r.stdout.trim() : null;
  } catch {
    cachedGhCliToken = null;
  }
  return cachedGhCliToken;
}

function normalizeAndValidateSubpath(
  rawSourcePath: string,
  repoUrl: string,
  commitSha: string,
): { readonly cleanSub: string; readonly segments: ReadonlyArray<string> } {
  if (rawSourcePath.includes("\0")) {
    throw makeSafeUpstreamError(
      repoUrl,
      `Unsafe null byte in upstream subpath for ${repoUrl}@${commitSha.slice(0, 12)}`,
    );
  }
  const normalized = rawSourcePath
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\/+|^\/+|\/+$/g, "");
  const cleanSub = normalized === "" ? "." : normalized;
  if (cleanSub === ".") {
    return { cleanSub: ".", segments: [] };
  }
  const segments = cleanSub.split("/").filter(Boolean);
  if (segments.some((seg) => seg === "." || seg === "..")) {
    throw makeSafeUpstreamError(
      repoUrl,
      `Unsafe traversal in upstream subpath '${rawSourcePath}' (${repoUrl}@${commitSha.slice(0, 12)})`,
    );
  }
  return { cleanSub, segments };
}

async function resolveVerifiedSubtreeDir(args: {
  readonly treeRoot: string;
  readonly rawSourcePath: string;
  readonly repoUrl: string;
  readonly commitSha: string;
}): Promise<string | null> {
  const { treeRoot, rawSourcePath, repoUrl, commitSha } = args;
  const { cleanSub, segments } = normalizeAndValidateSubpath(rawSourcePath, repoUrl, commitSha);
  const rootLst = await fsp.lstat(treeRoot).catch((err: any) => {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return null;
    throw err;
  });
  if (!rootLst) return null;
  if (rootLst.isSymbolicLink()) {
    throw makeSafeUpstreamError(
      repoUrl,
      `Refusing symlink tree root for ${repoUrl}@${commitSha.slice(0, 12)}`,
    );
  }
  if (!rootLst.isDirectory()) return null;
  const realTreeRoot = await fsp.realpath(treeRoot);

  let curDir = treeRoot;
  let curLst = rootLst;
  for (const seg of segments) {
    curDir = nodePath.join(curDir, seg);
    const lst = await fsp.lstat(curDir).catch((err: any) => {
      if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return null;
      throw err;
    });
    if (!lst) return null;
    if (lst.isSymbolicLink()) {
      throw makeSafeUpstreamError(
        repoUrl,
        `Refusing symlink in upstream subpath '${rawSourcePath || "."}' (${repoUrl}@${commitSha.slice(0, 12)})`,
      );
    }
    curLst = lst;
  }
  if (!curLst.isDirectory()) return null;

  const realTargetDir = await fsp.realpath(curDir);
  const isContained =
    cleanSub === "."
      ? realTargetDir === realTreeRoot
      : realTargetDir.startsWith(realTreeRoot + nodePath.sep);
  if (!isContained) {
    throw makeSafeUpstreamError(
      repoUrl,
      `Upstream subpath '${rawSourcePath || "."}' escapes tree root (${repoUrl}@${commitSha.slice(0, 12)})`,
    );
  }
  return realTargetDir;
}

async function readAllTreeFiles(rootDir: string, currentRel = ""): Promise<MaterializedFile[]> {
  const absDir = currentRel ? nodePath.join(rootDir, currentRel) : rootDir;
  const entries = await fsp.readdir(absDir, { withFileTypes: true }).catch(() => []);
  const out: MaterializedFile[] = [];
  for (const e of entries) {
    if (e.isSymbolicLink()) continue;
    if (
      e.name === ".git" ||
      e.name === "node_modules" ||
      IGNORED_MANAGED_COPY_BASENAMES.has(e.name)
    ) {
      continue;
    }
    const rel = currentRel ? `${currentRel}/${e.name}` : e.name;
    const full = nodePath.join(rootDir, rel);
    if (e.isDirectory()) {
      out.push(...(await readAllTreeFiles(rootDir, rel)));
    } else if (e.isFile()) {
      const [bytes, st] = await Promise.all([fsp.readFile(full), fsp.stat(full)]);
      const executable = (st.mode & 0o111) !== 0 || rel.toLowerCase().endsWith(".sh");
      out.push({ path: rel, bytes: new Uint8Array(bytes), executable });
    }
  }
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

async function fetchWithSafeAuthRedirect(
  doFetch: typeof fetch,
  initialUrl: string,
  init: RequestInit,
  maxRedirects = 5,
  allowDirectProxyFallback = false,
): Promise<Response> {
  let currentUrl = initialUrl;
  let currentHeaders: Record<string, string> = {
    ...((init.headers as Record<string, string> | undefined) ?? {}),
  };
  const fetchOneHop = async (
    hopUrl: string,
    hopHeaders: Record<string, string>,
  ): Promise<Response> => {
    const hopInit: RequestInit = {
      ...init,
      headers: hopHeaders,
      redirect: "manual",
    };
    if (allowDirectProxyFallback && hasActiveProxyEnv() && shouldBypassProxyForUrl(hopUrl)) {
      return directNodeFetch(hopUrl, hopInit);
    }
    let res: Response;
    try {
      res = await doFetch(hopUrl, hopInit);
    } catch (err) {
      if (allowDirectProxyFallback && hasActiveProxyEnv()) {
        return directNodeFetch(hopUrl, hopInit);
      }
      throw err;
    }
    if (
      allowDirectProxyFallback &&
      hasActiveProxyEnv() &&
      (res.status === 407 ||
        res.status === 502 ||
        res.status === 503 ||
        res.status === 504 ||
        (res.status === 403 &&
          !res.headers.get("x-github-request-id") &&
          !res.headers.get("x-ratelimit-remaining")))
    ) {
      const directRes = await directNodeFetch(hopUrl, hopInit).catch(() => null);
      if (directRes) return directRes;
    }
    return res;
  };
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const res = await fetchOneHop(currentUrl, currentHeaders);
    if (![301, 302, 303, 307, 308].includes(res.status)) {
      return res;
    }
    const loc = res.headers.get("location");
    if (!loc || hop === maxRedirects) {
      return res;
    }
    const nextUrl = new URL(loc, currentUrl);
    if (nextUrl.origin !== new URL(currentUrl).origin) {
      const { Authorization: _dropAuth, authorization: _dropLower, ...rest } = currentHeaders;
      currentHeaders = rest;
    }
    currentUrl = nextUrl.toString();
  }
  return fetchOneHop(currentUrl, currentHeaders);
}

export function makeUpstreamLiveLayer(options?: {
  readonly fetchImpl?: typeof fetch;
  readonly allowDirectProxyFallback?: boolean;
  readonly gitTimeoutMs?: {
    readonly lsRemote?: number;
    readonly sparseFetch?: number;
    readonly fullFetch?: number;
  };
  readonly sshRetryBackoffMs?: number;
}): Layer.Layer<UpstreamPort, never, StorePort> {
  const doFetch: typeof fetch =
    options?.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  const allowDirectHttpFallback = options?.allowDirectProxyFallback ?? !options?.fetchImpl;
  const lsRemoteTimeoutMs = options?.gitTimeoutMs?.lsRemote ?? 30_000;
  const sparseFetchTimeoutMs = options?.gitTimeoutMs?.sparseFetch ?? 60_000;
  const fullFetchTimeoutMs = options?.gitTimeoutMs?.fullFetch ?? 120_000;
  const sshRetryBackoffMs = options?.sshRetryBackoffMs ?? 500;
  const NEGATIVE_REPO_CACHE_TTL_MS = 30_000;
  return Layer.effect(
    UpstreamPort,
    Effect.gen(function* () {
      const store = yield* StorePort;
      const negativeRepoCache = new Map<
        string,
        { readonly expiresAtMs: number; readonly message: string }
      >();
      const verifiedDirectBypassRepos = new Set<string>();

      const getRepoCacheKey = (rawUrl: string): string =>
        normalizeRepoIdentity(rawUrl) || normalizeGitRemoteUrl(rawUrl).toLowerCase();

      const checkNegativeRepoCache = (repoUrl: string): void => {
        const key = getRepoCacheKey(repoUrl);
        if (!key) return;
        const hit = negativeRepoCache.get(key);
        if (!hit) return;
        if (Date.now() > hit.expiresAtMs) {
          negativeRepoCache.delete(key);
          return;
        }
        throw makeSafeUpstreamError(repoUrl, hit.message);
      };

      const recordNegativeRepoFailure = (repoUrl: string, message: string): void => {
        const cleanMessage = redactUrlCredentials(message);
        if (!isRepoLevelUnreachableOrAuthFailure(cleanMessage)) return;
        const key = getRepoCacheKey(repoUrl);
        if (!key) return;
        negativeRepoCache.set(key, {
          expiresAtMs: Date.now() + NEGATIVE_REPO_CACHE_TTL_MS,
          message: cleanMessage,
        });
      };

      const runGitRemoteWithProxyFallback = async (
        repoUrl: string,
        gitArgs: ReadonlyArray<string>,
        opts?: {
          readonly cwd?: string;
          readonly timeoutMs?: number;
          readonly extraEnv?: Readonly<Record<string, string>>;
        },
      ): Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }> => {
        const normUrl = normalizeGitRemoteUrl(repoUrl);
        const key = getRepoCacheKey(normUrl);
        const preserveUrlScopedProxy = await hasGitUrlScopedProxy(normUrl, opts?.cwd);
        const initialBypass =
          shouldBypassProxyForUrl(normUrl) ||
          (key.length > 0 && verifiedDirectBypassRepos.has(key));
        const canRetryDirect =
          !initialBypass &&
          (isNonGitHubHttpRemote(normUrl) || /^https?:\/\//i.test(normUrl)) &&
          hasActiveProxyEnv();
        const isSshRemote = /^ssh:\/\//i.test(normUrl);

        let firstErr: unknown = null;
        let firstRes: {
          readonly code: number;
          readonly stdout: string;
          readonly stderr: string;
        } | null = null;
        try {
          firstRes = await runCmd("git", gitArgs, {
            ...opts,
            bypassProxy: initialBypass,
            preserveUrlScopedProxy,
          });
          if (firstRes.code === 0) {
            return firstRes;
          }
        } catch (err) {
          firstErr = err;
        }

        const errText = firstErr
          ? String(firstErr)
          : `${firstRes?.stderr ?? ""}\n${firstRes?.stdout ?? ""}`;
        if (isSshRemote && isSshTransientHandshakeError(errText)) {
          if (sshRetryBackoffMs > 0) {
            await Effect.runPromise(Effect.sleep(sshRetryBackoffMs));
          }
          return await runCmd("git", gitArgs, {
            ...opts,
            bypassProxy: initialBypass,
            preserveUrlScopedProxy,
          });
        }
        if (canRetryDirect && isProxyOrGatewayInterceptionError(errText)) {
          const retryRes = await runCmd("git", gitArgs, {
            ...opts,
            bypassProxy: true,
            preserveUrlScopedProxy,
          });
          if (retryRes.code === 0 && key.length > 0) {
            verifiedDirectBypassRepos.add(key);
          }
          return retryRes;
        }

        if (firstErr) {
          throw firstErr;
        }
        return firstRes!;
      };

      const runGitRemoteOrRecordFailure = async (args: {
        readonly repoUrl: string;
        readonly normUrl: string;
        readonly gitArgs: ReadonlyArray<string>;
        readonly errPrefix: string;
        readonly cwd?: string;
        readonly timeoutMs?: number;
      }): Promise<string> => {
        let res: { readonly code: number; readonly stdout: string; readonly stderr: string };
        try {
          res = await runGitRemoteWithProxyFallback(args.normUrl, args.gitArgs, {
            ...(args.cwd ? { cwd: args.cwd } : {}),
            ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}),
          });
        } catch (err) {
          const msg = redactUrlCredentials(`${args.errPrefix}: ${String(err)}`);
          recordNegativeRepoFailure(args.normUrl, msg);
          throw makeSafeUpstreamError(args.repoUrl, msg);
        }
        if (res.code !== 0) {
          const msg = redactUrlCredentials(
            `${args.errPrefix}: ${res.stderr.trim() || `git exited ${res.code}`}`,
          );
          recordNegativeRepoFailure(args.normUrl, msg);
          throw makeSafeUpstreamError(args.repoUrl, msg);
        }
        return res.stdout;
      };

      let sweptDeadTmpOnce = false;
      const ensureDeadTmpSwept = async (): Promise<void> => {
        if (sweptDeadTmpOnce) return;
        sweptDeadTmpOnce = true;
        await sweepDeadProcessRepoTmpDirs(store.paths.reposRoot);
      };

      const withCrossProcessRepoGitLock = <T>(
        repoLockKey: string,
        gitCacheDir: string,
        fn: () => Promise<T>,
      ): Promise<T> =>
        withRepoGitLock(repoLockKey, async () => {
          await ensureDeadTmpSwept();
          await fsp.mkdir(gitCacheDir, { recursive: true });
          type Outcome =
            | { readonly ok: true; readonly value: T }
            | { readonly ok: false; readonly error: unknown };
          const outcome = await Effect.runPromise(
            store.withExclusiveLock(
              `repo-git-${repoLockKey}`,
              Effect.promise(async (): Promise<Outcome> => {
                await cleanStaleGitRepoLocks(gitCacheDir);
                try {
                  return { ok: true, value: await fn() };
                } catch (error) {
                  return { ok: false, error };
                }
              }),
              180_000,
            ),
          );
          if (!outcome.ok) throw outcome.error;
          return outcome.value;
        });

      const ensureBareGitCacheConfig = async (
        gitCacheDir: string,
        repoUrl: string,
        partialClone: boolean,
      ): Promise<void> => {
        const hasHead = await fsp
          .stat(nodePath.join(gitCacheDir, "HEAD"))
          .then(() => true)
          .catch(() => false);
        if (!hasHead) {
          await runCmd("git", ["init", "--bare", "-q"], { cwd: gitCacheDir });
        }
        const cfgPath = nodePath.join(gitCacheDir, "config");
        const desired = [
          "[core]",
          "\trepositoryformatversion = 0",
          "\tfilemode = true",
          "\tbare = true",
          "\thooksPath = hooks",
          "[gc]",
          "\tauto = 0",
          '[remote "origin"]',
          `\turl = ${repoUrl}`,
          ...(partialClone ? ["\tpromisor = true", "\tpartialclonefilter = blob:none"] : []),
          "",
        ].join("\n");
        const existing = await fsp.readFile(cfgPath, "utf8").catch(() => "");
        if (existing !== desired) {
          await fsp.writeFile(cfgPath, desired, "utf8");
        }
      };

      const fetchedRepoCommits = new Set<string>();

      const resolveLocalFileGitDir = async (repoUrl: string): Promise<string | null> => {
        const abs = extractFileUrlPath(repoUrl);
        if (!abs) return null;
        try {
          const dotGitObjects = await fsp
            .stat(nodePath.join(abs, ".git", "objects"))
            .catch(() => null);
          if (dotGitObjects?.isDirectory()) return nodePath.join(abs, ".git");
          const bareObjects = await fsp.stat(nodePath.join(abs, "objects")).catch(() => null);
          if (bareObjects?.isDirectory()) return abs;
        } catch {
          // fall through
        }
        return null;
      };

      const readLocalGitDefaultBranch = async (gitDir: string): Promise<string | null> => {
        const sym = await runCmd("git", ["--git-dir", gitDir, "symbolic-ref", "--quiet", "HEAD"], {
          cwd: gitDir,
          timeoutMs: 5_000,
        }).catch(() => ({ code: 1, stdout: "", stderr: "" }));
        const raw = sym.stdout.trim();
        if (sym.code === 0 && raw) {
          return raw.startsWith("refs/heads/") ? raw.slice("refs/heads/".length) : raw;
        }
        return null;
      };

      const readLocalGitRefSha = async (gitDir: string, ref: string): Promise<string | null> => {
        const cleanRef = ref.trim() || "HEAD";
        const specs =
          cleanRef === "HEAD"
            ? ["HEAD^{commit}"]
            : cleanRef.startsWith("refs/")
              ? [`${cleanRef.replace(/\^\{\}$/, "")}^{commit}`]
              : [
                  `refs/heads/${cleanRef}^{commit}`,
                  `refs/tags/${cleanRef}^{commit}`,
                  `${cleanRef}^{commit}`,
                ];
        for (const spec of specs) {
          const rev = await runCmd(
            "git",
            ["--git-dir", gitDir, "rev-parse", "--verify", "--quiet", spec],
            { cwd: gitDir, timeoutMs: 10_000 },
          ).catch(() => ({ code: 1, stdout: "", stderr: "" }));
          const sha = rev.stdout.trim();
          if (rev.code === 0 && /^[0-9a-f]{40}$/i.test(sha)) {
            return sha.toLowerCase();
          }
        }
        return null;
      };

      const fullTreeInFlight = new Map<string, Promise<string>>();
      const ensureFullCommitTree = (repoUrl: string, commitSha: string): Promise<string> => {
        const normRepoUrl = normalizeGitRemoteUrl(repoUrl);
        const treeKey = sha256Hex(`${normRepoUrl}@${commitSha.trim()}`).slice(0, 24);
        const existingFlight = fullTreeInFlight.get(treeKey);
        if (existingFlight) return existingFlight;
        const p = ensureFullCommitTreeImpl(repoUrl, commitSha, treeKey).finally(() => {
          fullTreeInFlight.delete(treeKey);
        });
        fullTreeInFlight.set(treeKey, p);
        return p;
      };

      const ensureFullCommitTreeImpl = async (
        repoUrl: string,
        commitSha: string,
        treeKey: string,
      ): Promise<string> => {
        await ensureDeadTmpSwept();
        const cachedTreeDir = nodePath.join(store.paths.reposRoot, "trees", treeKey);
        const marker = nodePath.join(cachedTreeDir, ".ntn-tree-ready");
        if (
          await fsp
            .stat(marker)
            .then(() => true)
            .catch(() => false)
        ) {
          return cachedTreeDir;
        }
        const normRepoUrl = normalizeGitRemoteUrl(repoUrl);
        checkNegativeRepoCache(normRepoUrl);

        const tmpBase = nodePath.join(
          store.paths.reposRoot,
          ".tmp",
          `extract-${process.pid}-${randomUUID()}`,
        );
        const archivePath = nodePath.join(tmpBase, "repo.tar.gz");
        const unpackDir = nodePath.join(tmpBase, "unpack");
        await fsp.mkdir(unpackDir, { recursive: true });

        try {
          const gh = parseGitHubRepo(repoUrl);
          let extractedRoot: string | null = null;

          if (gh) {
            try {
              const codeloadUrl = `https://codeload.github.com/${gh.owner}/${gh.repo}/tar.gz/${commitSha}`;
              let res = await fetchWithSafeAuthRedirect(
                doFetch,
                codeloadUrl,
                {
                  signal: AbortSignal.timeout(90_000),
                },
                5,
                allowDirectHttpFallback,
              );
              if (res.status === 404 || res.status === 401 || res.status === 403) {
                const token = await resolveGitHubToken(store.paths.configPath);
                if (token) {
                  res = await fetchWithSafeAuthRedirect(
                    doFetch,
                    `https://api.github.com/repos/${gh.owner}/${gh.repo}/tarball/${commitSha}`,
                    {
                      headers: {
                        Authorization: `Bearer ${token}`,
                        Accept: "application/vnd.github+json",
                        "User-Agent": "ntn-skills-v2",
                      },
                      signal: AbortSignal.timeout(90_000),
                    },
                    5,
                    allowDirectHttpFallback,
                  );
                }
              }
              if (res.ok) {
                const ab = await res.arrayBuffer();
                await fsp.writeFile(archivePath, new Uint8Array(ab));
                const untar = await runCmd("tar", ["-xzf", archivePath, "-C", unpackDir]);
                if (untar.code === 0) {
                  const subdirs = await fsp.readdir(unpackDir);
                  if (subdirs.length === 1) {
                    extractedRoot = nodePath.join(unpackDir, subdirs[0]!);
                  }
                }
              }
            } catch {
              // Codeload timeout or proxy reset -> fall back cleanly to shallow git fetch below
            }
          }

          // 2) Fallback to shallow git fetch + archive (supports self-hosted Forgejo/Gitea/GitLab/GHE & SSH)
          if (!extractedRoot) {
            const repoLockKey = repoGitCacheKey(normRepoUrl);
            const gitCacheDir = nodePath.join(store.paths.reposRoot, "git", repoLockKey);
            extractedRoot = await withCrossProcessRepoGitLock(
              repoLockKey,
              gitCacheDir,
              async () => {
                const localGitDir = await resolveLocalFileGitDir(normRepoUrl);
                if (localGitDir && /^[0-9a-f]{40}$/i.test(commitSha)) {
                  const subOut = nodePath.join(unpackDir, "git-tree");
                  await fsp.mkdir(subOut, { recursive: true });
                  const tmpIndex = nodePath.join(tmpBase, "checkout.idx");
                  const directCo = await runCmd(
                    "git",
                    [
                      `--git-dir=${localGitDir}`,
                      `--work-tree=${subOut}`,
                      "checkout",
                      "-q",
                      "-f",
                      commitSha,
                      "--",
                      ".",
                    ],
                    {
                      cwd: localGitDir,
                      timeoutMs: 60_000,
                      extraEnv: { GIT_INDEX_FILE: tmpIndex },
                    },
                  );
                  if (directCo.code === 0) return subOut;
                }
                await ensureBareGitCacheConfig(gitCacheDir, normRepoUrl, false);
                const commitKey = `full:${gitCacheDir}@${commitSha}`;
                let refSpec = "FETCH_HEAD";
                if (fetchedRepoCommits.has(commitKey) && /^[0-9a-f]{40}$/i.test(commitSha)) {
                  refSpec = commitSha;
                } else {
                  await runGitRemoteOrRecordFailure({
                    repoUrl,
                    normUrl: normRepoUrl,
                    gitArgs: [
                      "-c",
                      "gc.auto=0",
                      "fetch",
                      "-q",
                      "--depth",
                      "1",
                      "origin",
                      commitSha,
                    ],
                    errPrefix: `Failed fetching ${repoUrl}@${commitSha}`,
                    cwd: gitCacheDir,
                    timeoutMs: fullFetchTimeoutMs,
                  });
                  if (/^[0-9a-f]{40}$/i.test(commitSha)) fetchedRepoCommits.add(commitKey);
                }
                const subOut = nodePath.join(unpackDir, "git-tree");
                await fsp.mkdir(subOut, { recursive: true });
                const tmpIndex = nodePath.join(tmpBase, "checkout.idx");
                const coRes = await runCmd(
                  "git",
                  [
                    `--git-dir=${gitCacheDir}`,
                    `--work-tree=${subOut}`,
                    "checkout",
                    "-q",
                    "-f",
                    refSpec,
                    "--",
                    ".",
                  ],
                  {
                    cwd: gitCacheDir,
                    timeoutMs: 120_000,
                    extraEnv: { GIT_INDEX_FILE: tmpIndex },
                  },
                );
                if (coRes.code !== 0) {
                  throw makeSafeUpstreamError(
                    repoUrl,
                    `Failed checking out tree for ${repoUrl}@${commitSha}: ${coRes.stderr.trim()}`,
                  );
                }
                return subOut;
              },
            );
          }

          await fsp.writeFile(
            nodePath.join(extractedRoot, ".ntn-tree-ready"),
            `${commitSha}\n`,
            "utf8",
          );
          await fsp.mkdir(nodePath.dirname(cachedTreeDir), { recursive: true });
          try {
            await fsp.rename(extractedRoot, cachedTreeDir);
          } catch (err: any) {
            if (err?.code !== "EEXIST" && err?.code !== "ENOTEMPTY") throw err;
          }
          return cachedTreeDir;
        } finally {
          await removeInternalCachePath(tmpBase).catch(() => undefined);
        }
      };

      return UpstreamPort.of({
        resolveDefaultBranchAndCommit: (repoUrl) =>
          Effect.tryPromise({
            try: async () => {
              const normUrl = normalizeGitRemoteUrl(repoUrl);
              const localGitDir = await resolveLocalFileGitDir(normUrl);
              if (localGitDir) {
                const localBranch = await readLocalGitDefaultBranch(localGitDir);
                if (localBranch) {
                  const localSha = await readLocalGitRefSha(localGitDir, localBranch);
                  if (localSha) return { ref: localBranch, commitSha: localSha };
                }
                for (const candidate of ["HEAD", "main", "master"]) {
                  const fallbackSha = await readLocalGitRefSha(localGitDir, candidate);
                  if (fallbackSha) {
                    return { ref: localBranch ?? candidate, commitSha: fallbackSha };
                  }
                }
                throw makeSafeUpstreamError(
                  repoUrl,
                  `Could not resolve default branch or HEAD commit in ${repoUrl}`,
                );
              }

              checkNegativeRepoCache(normUrl);

              let ghApiDefaultBranch: string | null = null;
              const gh = parseGitHubRepo(normUrl);
              if (gh) {
                try {
                  const token = await resolveGitHubToken(store.paths.configPath);
                  const headers: Record<string, string> = {
                    Accept: "application/vnd.github+json",
                    "User-Agent": "ntn-skills-v2",
                  };
                  if (token) headers.Authorization = `Bearer ${token}`;
                  const repoRes = await fetchWithSafeAuthRedirect(
                    doFetch,
                    `https://api.github.com/repos/${gh.owner}/${gh.repo}`,
                    { headers, signal: AbortSignal.timeout(15_000) },
                    5,
                    allowDirectHttpFallback,
                  ).catch(() => null);
                  if (repoRes?.ok) {
                    const repoJson = (await repoRes.json().catch(() => null)) as {
                      default_branch?: string;
                    } | null;
                    const branch = repoJson?.default_branch?.trim();
                    if (branch) {
                      ghApiDefaultBranch = branch;
                      const commitRes = await fetchWithSafeAuthRedirect(
                        doFetch,
                        `https://api.github.com/repos/${gh.owner}/${gh.repo}/commits/${encodeURIComponent(branch)}`,
                        { headers, signal: AbortSignal.timeout(15_000) },
                        5,
                        allowDirectHttpFallback,
                      ).catch(() => null);
                      if (commitRes?.ok) {
                        const commitJson = (await commitRes.json().catch(() => null)) as {
                          sha?: string;
                        } | null;
                        if (commitJson?.sha && /^[0-9a-f]{40}$/i.test(commitJson.sha)) {
                          return { ref: branch, commitSha: commitJson.sha.toLowerCase() };
                        }
                      }
                    }
                  }
                } catch {
                  // Fall back to single-RTT git ls-remote --symref below
                }
              }

              const lsStdout = await runGitRemoteOrRecordFailure({
                repoUrl,
                normUrl,
                gitArgs: ["ls-remote", "--symref", normUrl, "HEAD"],
                errPrefix: `Cannot resolve default branch on ${repoUrl}`,
                timeoutMs: lsRemoteTimeoutMs,
              });

              const sym = parseLsRemoteSymrefHead(lsStdout);
              if (sym.commitSha) {
                return {
                  ref: sym.ref || ghApiDefaultBranch || "HEAD",
                  commitSha: sym.commitSha,
                };
              }

              const fallbackRef = sym.ref || ghApiDefaultBranch || "main";
              const fallbackLs = await runGitRemoteWithProxyFallback(
                normUrl,
                [
                  "ls-remote",
                  normUrl,
                  fallbackRef,
                  `refs/heads/${fallbackRef}`,
                  "refs/heads/master",
                ],
                { timeoutMs: lsRemoteTimeoutMs },
              );
              if (fallbackLs.code === 0 && fallbackLs.stdout.trim()) {
                const fbSha = pickCanonicalLsRemoteSha(fallbackLs.stdout, fallbackRef);
                if (fbSha) return { ref: fallbackRef, commitSha: fbSha };
                const masterSha = pickCanonicalLsRemoteSha(fallbackLs.stdout, "master");
                if (masterSha) return { ref: "master", commitSha: masterSha };
              }
              throw makeSafeUpstreamError(
                repoUrl,
                `HEAD or default branch not found in remote ${repoUrl}`,
              );
            },
            catch: (err) => coerceSafeUpstreamError(err, repoUrl),
          }),

        resolveHeadCommit: (repoUrl, ref) =>
          Effect.tryPromise({
            try: async () => {
              const normUrl = normalizeGitRemoteUrl(repoUrl);
              const cleanRef = ref.trim() || "HEAD";
              if (/^[0-9a-f]{40}$/i.test(cleanRef)) {
                return cleanRef.toLowerCase();
              }
              const localGitDir = await resolveLocalFileGitDir(normUrl);
              if (localGitDir) {
                const localSha = await readLocalGitRefSha(localGitDir, cleanRef);
                if (localSha) return localSha;
                throw makeSafeUpstreamError(repoUrl, `Ref '${cleanRef}' not found in ${repoUrl}`);
              }
              checkNegativeRepoCache(normUrl);
              const gh = parseGitHubRepo(normUrl);
              if (gh) {
                try {
                  const token = await resolveGitHubToken(store.paths.configPath);
                  const headers: Record<string, string> = {
                    Accept: "application/vnd.github+json",
                    "User-Agent": "ntn-skills-v2",
                  };
                  if (token) headers.Authorization = `Bearer ${token}`;
                  const res = await fetchWithSafeAuthRedirect(
                    doFetch,
                    `https://api.github.com/repos/${gh.owner}/${gh.repo}/commits/${encodeURIComponent(cleanRef)}`,
                    { headers, signal: AbortSignal.timeout(15_000) },
                    5,
                    allowDirectHttpFallback,
                  ).catch(() => null);
                  if (res?.ok) {
                    const json = (await res.json().catch(() => null)) as { sha?: string } | null;
                    if (json?.sha && /^[0-9a-f]{40}$/i.test(json.sha)) {
                      return json.sha.toLowerCase();
                    }
                  }
                } catch {
                  // Fall back to git ls-remote when GitHub API stream times out or resets
                }
              }

              const lsRemoteRefs =
                cleanRef === "HEAD"
                  ? ["HEAD"]
                  : cleanRef.startsWith("refs/")
                    ? cleanRef.endsWith("^{}")
                      ? [cleanRef, cleanRef.slice(0, -3)]
                      : [cleanRef, `${cleanRef}^{}`]
                    : [
                        cleanRef,
                        `refs/heads/${cleanRef}`,
                        `refs/tags/${cleanRef}`,
                        `refs/tags/${cleanRef}^{}`,
                      ];
              const lsStdout = await runGitRemoteOrRecordFailure({
                repoUrl,
                normUrl,
                gitArgs: ["ls-remote", normUrl, ...lsRemoteRefs],
                errPrefix: `Cannot resolve ref '${cleanRef}' on ${repoUrl}`,
                timeoutMs: lsRemoteTimeoutMs,
              });
              const resolvedSha = lsStdout.trim()
                ? pickCanonicalLsRemoteSha(lsStdout, cleanRef)
                : null;
              if (!resolvedSha) {
                throw makeSafeUpstreamError(
                  repoUrl,
                  `Ref '${cleanRef}' not found in remote ${repoUrl}`,
                );
              }
              return resolvedSha;
            },
            catch: (err) => coerceSafeUpstreamError(err, repoUrl),
          }),

        fetchSubtree: ({ repoUrl, commitSha, sourcePath }) =>
          Effect.tryPromise({
            try: async () => {
              const normRepoUrl = normalizeGitRemoteUrl(repoUrl);
              const { cleanSub } = normalizeAndValidateSubpath(sourcePath, repoUrl, commitSha);
              const fullTreeKey = sha256Hex(`${normRepoUrl}@${commitSha.trim()}`).slice(0, 24);
              const fullTreeDir = nodePath.join(store.paths.reposRoot, "trees", fullTreeKey);
              const fullTreeReady = await fsp
                .stat(nodePath.join(fullTreeDir, ".ntn-tree-ready"))
                .then((s) => s.isFile())
                .catch(() => false);
              if (fullTreeReady) {
                const verifiedCachedDir = await resolveVerifiedSubtreeDir({
                  treeRoot: fullTreeDir,
                  rawSourcePath: sourcePath,
                  repoUrl,
                  commitSha,
                });
                if (verifiedCachedDir) {
                  return (await readAllTreeFiles(verifiedCachedDir)).filter(
                    (f) => f.path !== ".ntn-tree-ready",
                  );
                }
              }
              if (cleanSub !== ".") {
                const subKey = `${sha256Hex(normRepoUrl).slice(0, 12)}-${commitSha.slice(0, 16)}-${sha256Hex(cleanSub).slice(0, 12)}`;
                const subCacheDir = nodePath.join(store.paths.reposRoot, "subtrees", subKey);
                const subReady = await fsp
                  .stat(nodePath.join(subCacheDir, ".ntn-tree-ready"))
                  .then((s) => s.isFile())
                  .catch(() => false);
                if (subReady) {
                  const verifiedSubCache = await resolveVerifiedSubtreeDir({
                    treeRoot: subCacheDir,
                    rawSourcePath: ".",
                    repoUrl,
                    commitSha,
                  });
                  if (verifiedSubCache) {
                    return (await readAllTreeFiles(verifiedSubCache)).filter(
                      (f) => f.path !== ".ntn-tree-ready",
                    );
                  }
                }

                const gh = parseGitHubRepo(repoUrl);
                if (gh) {
                  try {
                    const token = await resolveGitHubToken(store.paths.configPath);
                    const headers: Record<string, string> = {
                      Accept: "application/vnd.github+json",
                      "User-Agent": "ntn-skills-v2",
                      ...(token ? { Authorization: `Bearer ${token}` } : {}),
                    };
                    const treeUrl = `https://api.github.com/repos/${gh.owner}/${gh.repo}/git/trees/${commitSha}:${cleanSub}?recursive=1`;
                    const treeRes = await fetchWithSafeAuthRedirect(
                      doFetch,
                      treeUrl,
                      {
                        headers,
                        signal: AbortSignal.timeout(15_000),
                      },
                      5,
                      allowDirectHttpFallback,
                    );
                    if (treeRes.ok) {
                      const treeJson = (await treeRes.json()) as {
                        truncated?: boolean;
                        tree?: Array<{ path: string; mode: string; type: string; sha: string }>;
                      };
                      const blobs = (treeJson.tree ?? []).filter(
                        (it) =>
                          it.type === "blob" &&
                          it.mode !== "120000" &&
                          !it.path.startsWith("/") &&
                          !it.path.split("/").some((seg) => seg === "." || seg === ".."),
                      );
                      if (!treeJson.truncated && blobs.length > 0 && blobs.length <= 24) {
                        const tmpSub = nodePath.join(
                          store.paths.reposRoot,
                          ".tmp",
                          `sub-${process.pid}-${randomUUID()}`,
                        );
                        await fsp.mkdir(tmpSub, { recursive: true });
                        try {
                          for (let i = 0; i < blobs.length; i += 6) {
                            const batch = blobs.slice(i, i + 6);
                            await Promise.all(
                              batch.map(async (b) => {
                                const rawUrl = `https://raw.githubusercontent.com/${gh.owner}/${gh.repo}/${commitSha}/${cleanSub}/${b.path}`;
                                let r = await fetchWithSafeAuthRedirect(
                                  doFetch,
                                  rawUrl,
                                  {
                                    headers: token ? { Authorization: `Bearer ${token}` } : {},
                                    signal: AbortSignal.timeout(20_000),
                                  },
                                  5,
                                  allowDirectHttpFallback,
                                );
                                if (!r.ok && token) {
                                  r = await fetchWithSafeAuthRedirect(
                                    doFetch,
                                    `https://api.github.com/repos/${gh.owner}/${gh.repo}/git/blobs/${b.sha}`,
                                    {
                                      headers: {
                                        ...headers,
                                        Accept: "application/vnd.github.raw+json",
                                      },
                                      signal: AbortSignal.timeout(20_000),
                                    },
                                    5,
                                    allowDirectHttpFallback,
                                  );
                                }
                                if (!r.ok) throw new Error(`HTTP ${r.status} fetching ${rawUrl}`);
                                let blobBytes = new Uint8Array(await r.arrayBuffer());
                                const ct = (r.headers.get("content-type") ?? "").toLowerCase();
                                if (ct.includes("application/json")) {
                                  try {
                                    const parsed = JSON.parse(
                                      new TextDecoder().decode(blobBytes),
                                    ) as {
                                      encoding?: string;
                                      content?: string;
                                    };
                                    if (
                                      parsed.encoding === "base64" &&
                                      typeof parsed.content === "string"
                                    ) {
                                      blobBytes = new Uint8Array(
                                        Buffer.from(parsed.content.replace(/\s+/g, ""), "base64"),
                                      );
                                    }
                                  } catch {
                                    // Keep raw bytes if file itself happens to be JSON
                                  }
                                }
                                const dest = nodePath.join(tmpSub, b.path);
                                await fsp.mkdir(nodePath.dirname(dest), { recursive: true });
                                await fsp.writeFile(dest, blobBytes);
                                const isExec =
                                  b.mode === "100755" || b.path.toLowerCase().endsWith(".sh");
                                await fsp.chmod(dest, isExec ? 0o755 : 0o644);
                              }),
                            );
                          }
                          await fsp.writeFile(
                            nodePath.join(tmpSub, ".ntn-tree-ready"),
                            `${commitSha}\n`,
                            "utf8",
                          );
                          await fsp.mkdir(nodePath.dirname(subCacheDir), { recursive: true });
                          await fsp.rename(tmpSub, subCacheDir).catch(() => undefined);
                          return (await readAllTreeFiles(subCacheDir)).filter(
                            (f) => f.path !== ".ntn-tree-ready",
                          );
                        } finally {
                          await removeInternalCachePath(tmpSub).catch(() => undefined);
                        }
                      }
                    }
                  } catch {
                    // Fall back to full commit tarball / git archive below
                  }
                }

                // Use blob:none sparse subpath git checkout before falling back to full-repo tarball
                // (covers non-GitHub remotes AND GitHub skills when API is rate-limited/unauthenticated or >24 files).
                {
                  checkNegativeRepoCache(normRepoUrl);
                  const repoLockKey = repoGitCacheKey(normRepoUrl);
                  const gitCacheDir = nodePath.join(store.paths.reposRoot, "git", repoLockKey);
                  const sparseArchive = await withCrossProcessRepoGitLock(
                    repoLockKey,
                    gitCacheDir,
                    async () => {
                      const localGitDir = await resolveLocalFileGitDir(normRepoUrl);
                      if (localGitDir && /^[0-9a-f]{40}$/i.test(commitSha)) {
                        const tmpSub = nodePath.join(
                          store.paths.reposRoot,
                          ".tmp",
                          `gsub-${process.pid}-${randomUUID()}`,
                        );
                        const unpackSub = nodePath.join(tmpSub, "unpack");
                        await fsp.mkdir(unpackSub, { recursive: true });
                        const tmpIndex = nodePath.join(tmpSub, "checkout.idx");
                        const directCo = await runCmd(
                          "git",
                          [
                            `--git-dir=${localGitDir}`,
                            `--work-tree=${unpackSub}`,
                            "checkout",
                            "-q",
                            "-f",
                            commitSha,
                            "--",
                            cleanSub,
                          ],
                          {
                            cwd: localGitDir,
                            timeoutMs: 45_000,
                            extraEnv: { GIT_INDEX_FILE: tmpIndex },
                          },
                        ).catch(() => ({ code: 1, stdout: "", stderr: "" }));
                        if (directCo.code === 0) {
                          return { tmpSub, unpackSub, coCode: 0 };
                        }
                        await removeInternalCachePath(tmpSub).catch(() => undefined);
                      }
                      await ensureBareGitCacheConfig(gitCacheDir, normRepoUrl, true);
                      const commitKey = `sparse:${gitCacheDir}@${commitSha}`;
                      let refSpec = "FETCH_HEAD";
                      if (fetchedRepoCommits.has(commitKey) && /^[0-9a-f]{40}$/i.test(commitSha)) {
                        refSpec = commitSha;
                      } else {
                        let fetchRes: {
                          readonly code: number;
                          readonly stdout: string;
                          readonly stderr: string;
                        } | null = null;
                        let fetchThrown: unknown = null;
                        try {
                          fetchRes = await runGitRemoteWithProxyFallback(
                            normRepoUrl,
                            [
                              "-c",
                              "gc.auto=0",
                              "fetch",
                              "-q",
                              "--depth",
                              "1",
                              "--filter=blob:none",
                              "origin",
                              commitSha,
                            ],
                            { cwd: gitCacheDir, timeoutMs: sparseFetchTimeoutMs },
                          );
                        } catch (err) {
                          fetchThrown = err;
                        }
                        if (fetchThrown || !fetchRes || fetchRes.code !== 0) {
                          const errDetail = fetchThrown
                            ? String(fetchThrown)
                            : fetchRes?.stderr.trim() ||
                              fetchRes?.stdout.trim() ||
                              `git fetch exited ${fetchRes?.code ?? 1}`;
                          if (
                            !fetchThrown &&
                            (isSparseProtocolFallbackCandidate(errDetail) ||
                              (Boolean(gh) && isGitCredentialPromptDisabledError(errDetail)))
                          ) {
                            return null;
                          }
                          const msg = redactUrlCredentials(
                            `Failed fetching ${repoUrl}@${commitSha}: ${errDetail}`,
                          );
                          recordNegativeRepoFailure(normRepoUrl, msg);
                          throw makeSafeUpstreamError(repoUrl, msg);
                        }
                        if (/^[0-9a-f]{40}$/i.test(commitSha)) fetchedRepoCommits.add(commitKey);
                      }
                      const tmpSub = nodePath.join(
                        store.paths.reposRoot,
                        ".tmp",
                        `gsub-${process.pid}-${randomUUID()}`,
                      );
                      const unpackSub = nodePath.join(tmpSub, "unpack");
                      await fsp.mkdir(unpackSub, { recursive: true });
                      const tmpIndex = nodePath.join(tmpSub, "checkout.idx");
                      let coRes: {
                        readonly code: number;
                        readonly stdout: string;
                        readonly stderr: string;
                      } | null = null;
                      let coThrown: unknown = null;
                      try {
                        // Stage only the target subtree into GIT_INDEX_FILE via `read-tree`, then
                        // materialize via `checkout-index -a -f` so Git batches all missing promisor
                        // blobs into a single packfile fetch instead of N per-file round-trips.
                        const rtRes = await runGitRemoteWithProxyFallback(
                          normRepoUrl,
                          [
                            `--git-dir=${gitCacheDir}`,
                            `--work-tree=${unpackSub}`,
                            "read-tree",
                            `--prefix=${cleanSub}/`,
                            `${refSpec}:${cleanSub}`,
                          ],
                          {
                            cwd: gitCacheDir,
                            timeoutMs: 45_000,
                            extraEnv: { GIT_INDEX_FILE: tmpIndex },
                          },
                        );
                        coRes =
                          rtRes.code === 0
                            ? await runGitRemoteWithProxyFallback(
                                normRepoUrl,
                                [
                                  `--git-dir=${gitCacheDir}`,
                                  `--work-tree=${unpackSub}`,
                                  "checkout-index",
                                  "-q",
                                  "-a",
                                  "-f",
                                ],
                                {
                                  cwd: gitCacheDir,
                                  timeoutMs: sparseFetchTimeoutMs,
                                  extraEnv: { GIT_INDEX_FILE: tmpIndex },
                                },
                              )
                            : rtRes;
                      } catch (err) {
                        coThrown = err;
                      }
                      if (coThrown || !coRes || coRes.code !== 0) {
                        await removeInternalCachePath(tmpSub).catch(() => undefined);
                        const coDetail = coThrown
                          ? String(coThrown)
                          : coRes?.stderr.trim() ||
                            coRes?.stdout.trim() ||
                            `git checkout exited ${coRes?.code ?? 1}`;
                        if (
                          /did not match any file\(s\) known to git|not a valid object name|failed to unpack tree object|not a tree/i.test(
                            coDetail,
                          )
                        ) {
                          throw makeSafeUpstreamError(
                            repoUrl,
                            `Subpath '${sourcePath || "."}' not found in ${repoUrl}@${commitSha.slice(0, 12)}`,
                          );
                        }
                        if (
                          coThrown ||
                          (!isSparseProtocolFallbackCandidate(coDetail) &&
                            !(Boolean(gh) && isGitCredentialPromptDisabledError(coDetail)))
                        ) {
                          const msg = redactUrlCredentials(
                            `Failed checking out '${cleanSub}' for ${repoUrl}@${commitSha}: ${coDetail}`,
                          );
                          recordNegativeRepoFailure(normRepoUrl, msg);
                          throw makeSafeUpstreamError(repoUrl, msg);
                        }
                        return null;
                      }
                      return { tmpSub, unpackSub, coCode: coRes.code };
                    },
                  ).catch((err) => {
                    if (err instanceof UpstreamError || err instanceof AuthError) {
                      throw err;
                    }
                    return null;
                  });
                  if (sparseArchive) {
                    const { tmpSub, unpackSub, coCode } = sparseArchive;
                    try {
                      if (coCode === 0) {
                        const verifiedInnerDir = await resolveVerifiedSubtreeDir({
                          treeRoot: unpackSub,
                          rawSourcePath: sourcePath,
                          repoUrl,
                          commitSha,
                        });
                        if (verifiedInnerDir) {
                          await fsp.writeFile(
                            nodePath.join(verifiedInnerDir, ".ntn-tree-ready"),
                            `${commitSha}\n`,
                            "utf8",
                          );
                          await fsp.mkdir(nodePath.dirname(subCacheDir), { recursive: true });
                          await fsp.rename(verifiedInnerDir, subCacheDir).catch(() => undefined);
                          const finalSubDir = await resolveVerifiedSubtreeDir({
                            treeRoot: subCacheDir,
                            rawSourcePath: ".",
                            repoUrl,
                            commitSha,
                          });
                          if (finalSubDir) {
                            return (await readAllTreeFiles(finalSubDir)).filter(
                              (f) => f.path !== ".ntn-tree-ready",
                            );
                          }
                        }
                      }
                    } finally {
                      await removeInternalCachePath(tmpSub).catch(() => undefined);
                    }
                  }
                }
              }

              const treeRoot = await ensureFullCommitTree(repoUrl, commitSha);
              const verifiedTargetDir = await resolveVerifiedSubtreeDir({
                treeRoot,
                rawSourcePath: sourcePath,
                repoUrl,
                commitSha,
              });
              if (!verifiedTargetDir) {
                throw makeSafeUpstreamError(
                  repoUrl,
                  `Subpath '${sourcePath || "."}' not found in ${repoUrl}@${commitSha.slice(0, 12)}`,
                );
              }
              const files = await readAllTreeFiles(verifiedTargetDir);
              return files.filter((f) => f.path !== ".ntn-tree-ready");
            },
            catch: (err) => coerceSafeUpstreamError(err, repoUrl),
          }),

        scanRepoSkills: ({ repoUrl, commitSha, rootPrefix }) =>
          Effect.tryPromise({
            try: async () => {
              const normRepoUrl = normalizeGitRemoteUrl(repoUrl);
              const fullTreeKey = sha256Hex(`${normRepoUrl}@${commitSha.trim()}`).slice(0, 24);
              const fullTreeDir = nodePath.join(store.paths.reposRoot, "trees", fullTreeKey);
              const fullTreeReady = await fsp
                .stat(nodePath.join(fullTreeDir, ".ntn-tree-ready"))
                .then((s) => s.isFile())
                .catch(() => false);
              if (fullTreeReady) {
                const cachedFiles = (await readAllTreeFiles(fullTreeDir)).filter(
                  (f) => f.path !== ".ntn-tree-ready",
                );
                const mdByPath = new Map<string, string>();
                for (const f of cachedFiles) {
                  if (isRepoSkillMarkdownPathAllowed(f.path, rootPrefix)) {
                    mdByPath.set(f.path, new TextDecoder().decode(f.bytes));
                  }
                }
                return selectCanonicalRepoSkills({
                  repoUrl,
                  allFilePaths: cachedFiles.map((f) => f.path),
                  skillMarkdownByPath: mdByPath,
                  ...(rootPrefix !== undefined ? { rootPrefix } : {}),
                });
              }

              const gh = parseGitHubRepo(repoUrl);
              if (gh) {
                try {
                  const token = await resolveGitHubToken(store.paths.configPath);
                  const headers: Record<string, string> = {
                    Accept: "application/vnd.github+json",
                    "User-Agent": "ntn-skills-v2",
                    ...(token ? { Authorization: `Bearer ${token}` } : {}),
                  };
                  const tRes = await fetchWithSafeAuthRedirect(
                    doFetch,
                    `https://api.github.com/repos/${gh.owner}/${gh.repo}/git/trees/${commitSha}?recursive=1`,
                    { headers, signal: AbortSignal.timeout(20_000) },
                    5,
                    allowDirectHttpFallback,
                  );
                  if (tRes.ok) {
                    const tJson = (await tRes.json()) as {
                      truncated?: boolean;
                      tree?: Array<{ path: string; type: string; sha: string }>;
                    };
                    const blobs = (tJson.tree ?? []).filter((it) => it.type === "blob");
                    if (!tJson.truncated && blobs.length > 0) {
                      const mdBlobs = blobs.filter((b) =>
                        isRepoSkillMarkdownPathAllowed(b.path, rootPrefix),
                      );
                      // For multi-skill repos (>16 SKILL.md), warm local SSD via 1 tarball first so both scanRepoSkills and all subsequent fetchSubtree calls read locally.
                      let warmedViaTarball = false;
                      if (mdBlobs.length > 16) {
                        const warmedDir = await ensureFullCommitTree(repoUrl, commitSha).catch(
                          () => null,
                        );
                        if (warmedDir) {
                          const cachedFiles = (await readAllTreeFiles(warmedDir)).filter(
                            (f) => f.path !== ".ntn-tree-ready",
                          );
                          const mdByPath = new Map<string, string>();
                          for (const f of cachedFiles) {
                            if (isRepoSkillMarkdownPathAllowed(f.path, rootPrefix)) {
                              mdByPath.set(f.path, new TextDecoder().decode(f.bytes));
                            }
                          }
                          warmedViaTarball = true;
                          return selectCanonicalRepoSkills({
                            repoUrl,
                            allFilePaths: cachedFiles.map((f) => f.path),
                            skillMarkdownByPath: mdByPath,
                            ...(rootPrefix !== undefined ? { rootPrefix } : {}),
                          });
                        }
                      }
                      if (!warmedViaTarball) {
                        const mdTexts = new Map<string, string>();
                        for (let i = 0; i < mdBlobs.length; i += 8) {
                          const batch = mdBlobs.slice(i, i + 8);
                          await Promise.all(
                            batch.map(async (mb) => {
                              const rawUrl = `https://raw.githubusercontent.com/${gh.owner}/${gh.repo}/${commitSha}/${mb.path}`;
                              let r = await fetchWithSafeAuthRedirect(
                                doFetch,
                                rawUrl,
                                {
                                  headers: token ? { Authorization: `Bearer ${token}` } : {},
                                  signal: AbortSignal.timeout(15_000),
                                },
                                5,
                                allowDirectHttpFallback,
                              ).catch(() => null);
                              if ((!r || !r.ok) && token) {
                                r = await fetchWithSafeAuthRedirect(
                                  doFetch,
                                  `https://api.github.com/repos/${gh.owner}/${gh.repo}/git/blobs/${mb.sha}`,
                                  {
                                    headers: {
                                      ...headers,
                                      Accept: "application/vnd.github.raw+json",
                                    },
                                    signal: AbortSignal.timeout(15_000),
                                  },
                                  5,
                                  allowDirectHttpFallback,
                                );
                              }
                              if (!r || !r.ok) throw new Error(`Failed reading ${mb.path}`);
                              mdTexts.set(mb.path, await r.text());
                            }),
                          );
                        }
                        return selectCanonicalRepoSkills({
                          repoUrl,
                          allFilePaths: blobs.map((b) => b.path),
                          skillMarkdownByPath: mdTexts,
                          ...(rootPrefix !== undefined ? { rootPrefix } : {}),
                        });
                      }
                    }
                  }
                } catch {
                  // Fall back to full commit tree extraction below
                }
              }
              const treeRoot = await ensureFullCommitTree(repoUrl, commitSha);
              const allFiles = (await readAllTreeFiles(treeRoot)).filter(
                (f) => f.path !== ".ntn-tree-ready",
              );
              const mdByPath = new Map<string, string>();
              for (const smd of allFiles) {
                if (isRepoSkillMarkdownPathAllowed(smd.path, rootPrefix)) {
                  mdByPath.set(smd.path, new TextDecoder().decode(smd.bytes));
                }
              }
              return selectCanonicalRepoSkills({
                repoUrl,
                allFilePaths: allFiles.map((f) => f.path),
                skillMarkdownByPath: mdByPath,
                ...(rootPrefix !== undefined ? { rootPrefix } : {}),
              });
            },
            catch: (err) =>
              err instanceof ConflictError ? err : coerceSafeUpstreamError(err, repoUrl),
          }),

        renderUpstreamFilesIndex: ({ repoUrl, commitSha, sourcePath, files }) => {
          const gh = parseGitHubRepo(repoUrl);
          const cleanSub = sourcePath.replace(/^\.\/+|^\/+|\/+$/g, "");
          const prefix = cleanSub && cleanSub !== "." ? `${cleanSub}/` : "";
          const subtreeDigest = computeSubtreeDigest(files);
          const lines: string[] = [
            `> 只读上游文件索引 · Commit \`${commitSha.slice(0, 12)}\` · Subtree \`${subtreeDigest}\` · Path \`${cleanSub || "."}\``,
            "",
          ];
          for (const f of files) {
            if (f.path === ".ntn-tree-ready") continue;
            if (gh) {
              const ghUrl = `https://github.com/${gh.owner}/${gh.repo}/blob/${commitSha}/${prefix}${f.path}`;
              lines.push(`- [${f.path}](${ghUrl})${f.executable ? " *(executable)*" : ""}`);
            } else {
              lines.push(`- \`${f.path}\`${f.executable ? " *(executable)*" : ""}`);
            }
          }
          return lines.join("\n");
        },

        downloadExternalAsset: ({ url, expectedSha256 }) =>
          Effect.gen(function* () {
            const normSha = expectedSha256?.trim().toLowerCase() ?? "";
            if (normSha) {
              const cached = yield* store.getCachedAsset(normSha);
              if (cached) return cached;
            }

            const isGitHubApiAsset = /^https:\/\/api\.github\.com\//i.test(url);
            const isGitHubHost = /^https:\/\/([^/]+\.)?github(usercontent)?\.com\//i.test(url);

            const bytes = yield* Effect.tryPromise({
              try: async () => {
                const headers: Record<string, string> = {
                  "User-Agent": "ntn-skills-v2",
                };
                let token: string | null = null;
                if (isGitHubApiAsset || isGitHubHost) {
                  token = await resolveGitHubToken(store.paths.configPath);
                  if (isGitHubApiAsset) {
                    headers.Accept = "application/octet-stream";
                    if (!token) {
                      throw new AuthError({
                        provider: "github",
                        message: `Private GitHub API asset requires GITHUB_TOKEN or authenticated 'gh': ${url}`,
                      });
                    }
                  }
                  if (token && isGitHubApiAsset) {
                    headers.Authorization = `Bearer ${token}`;
                  }
                }

                if (shouldBypassProxyForUrl(url)) {
                  const tmpAsset = nodePath.join(
                    store.paths.reposRoot,
                    ".tmp",
                    `asset-${process.pid}-${randomUUID()}`,
                  );
                  await fsp.mkdir(nodePath.dirname(tmpAsset), { recursive: true });
                  try {
                    const dl = await runCmd(
                      "curl",
                      ["-fsSL", "--noproxy", "*", "--max-time", "30", "-o", tmpAsset, url],
                      { timeoutMs: 35_000, bypassProxy: true },
                    );
                    if (dl.code === 0) {
                      const buf = await fsp.readFile(tmpAsset);
                      return new Uint8Array(buf);
                    }
                  } finally {
                    await removeInternalCachePath(tmpAsset).catch(() => undefined);
                  }
                }

                let res = await fetchWithSafeAuthRedirect(
                  doFetch,
                  url,
                  {
                    headers,
                    signal: AbortSignal.timeout(30_000),
                  },
                  5,
                  allowDirectHttpFallback,
                );
                if (
                  (res.status === 401 || res.status === 403 || res.status === 404) &&
                  isGitHubHost &&
                  !headers.Authorization
                ) {
                  token = token ?? (await resolveGitHubToken(store.paths.configPath));
                  if (!token) {
                    throw new AuthError({
                      provider: "github",
                      message: `GitHub asset returned HTTP ${res.status} and no GITHUB_TOKEN is available: ${url}`,
                    });
                  }
                  res = await fetchWithSafeAuthRedirect(
                    doFetch,
                    url,
                    {
                      headers: { ...headers, Authorization: `Bearer ${token}` },
                      signal: AbortSignal.timeout(30_000),
                    },
                    5,
                    allowDirectHttpFallback,
                  );
                }

                if (res.status === 401 || res.status === 403) {
                  throw new AuthError({
                    provider: isGitHubHost || isGitHubApiAsset ? "github" : "external",
                    message: redactUrlCredentials(
                      `Asset download unauthorized (HTTP ${res.status}): ${url}`,
                    ),
                  });
                }
                if (!res.ok) {
                  throw makeSafeUpstreamError(
                    url,
                    `Asset download failed (HTTP ${res.status}): ${url}`,
                  );
                }
                return new Uint8Array(await res.arrayBuffer());
              },
              catch: (err) => coerceSafeUpstreamError(err, url),
            });

            if (normSha) {
              const actual = sha256Hex(bytes);
              if (actual !== normSha) {
                return yield* Effect.fail(
                  makeSafeUpstreamError(
                    url,
                    `External asset SHA256 mismatch for ${url}: expected ${normSha}, got ${actual}`,
                  ),
                );
              }
              yield* store.putCachedAsset(normSha, bytes);
            }

            return bytes;
          }),
      });
    }),
  );
}

export const UpstreamLiveLayer = makeUpstreamLiveLayer();
