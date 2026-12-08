import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fsp from "node:fs/promises";
import * as nodePath from "node:path";
import { Context, Effect, Layer } from "effect";
import { AuthError, type StoreError, UpstreamError } from "../domain/errors.ts";
import type { MaterializedFile } from "../domain/models.ts";
import {
  IGNORED_MANAGED_COPY_BASENAMES,
  computeSubtreeDigest,
  normalizeSkillSlug,
  parseRootPrefixes,
  parseSkillFrontmatter,
  resolveCanonicalSkillName,
  sha256Hex,
} from "../domain/policy.ts";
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
  if (dir === ".") return false;
  const matched = prefixes.filter((p) => dir === p || dir.startsWith(`${p}/`));
  if (matched.length === 0) return false;
  const bestPrefix = matched.reduce((a, b) => (b.length > a.length ? b : a));
  const prefixSegCount = bestPrefix.split("/").length;
  const tailSegs = dirSegs.slice(prefixSegCount);
  return !tailSegs.some((seg) => DEFAULT_FILTERED_REPO_DIRS.has(seg.toLowerCase()));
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
  const repoTail =
    args.repoUrl
      .trim()
      .replace(/\/+$/, "")
      .replace(/\.git$/i, "")
      .split(/[/:]/)
      .filter(Boolean)
      .pop() || "root-skill";
  const bestByKey = new Map<string, DiscoveredRepoSkill>();
  const sortedMdPaths = [...args.skillMarkdownByPath.keys()].sort((a, b) => a.localeCompare(b));

  for (const mdPath of sortedMdPaths) {
    if (!isRepoSkillMarkdownPathAllowed(mdPath, args.rootPrefix)) continue;
    const dir = mdPath === "SKILL.md" ? "." : mdPath.slice(0, -"/SKILL.md".length);
    const prefix = dir === "." ? "" : `${dir}/`;
    const relFiles = args.allFilePaths
      .filter((p) => (prefix === "" ? true : p.startsWith(prefix)))
      .map((p) => (prefix === "" ? p : p.slice(prefix.length)))
      .sort((a, b) => a.localeCompare(b));
    const rawText = args.skillMarkdownByPath.get(mdPath) ?? "";
    const parsed = parseSkillFrontmatter(rawText);
    const fallbackName = dir === "." ? repoTail : dir.split("/").pop()!;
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
    const prev = bestByKey.get(dedupKey);
    if (
      !prev ||
      compareCanonicalSkillSourcePaths(candidate.sourcePath, prev.sourcePath, finalName) < 0
    ) {
      bestByKey.set(dedupKey, candidate);
    }
  }

  return [...bestByKey.values()].sort((a, b) => a.sourcePath.localeCompare(b.sourcePath));
}

export interface UpstreamService {
  readonly resolveHeadCommit: (
    repoUrl: string,
    ref: string,
  ) => Effect.Effect<string, UpstreamError | AuthError>;
  readonly fetchSubtree: (args: {
    readonly repoUrl: string;
    readonly commitSha: string;
    readonly sourcePath: string;
  }) => Effect.Effect<ReadonlyArray<MaterializedFile>, UpstreamError | AuthError | StoreError>;
  readonly scanRepoSkills: (args: {
    readonly repoUrl: string;
    readonly commitSha: string;
    readonly rootPrefix?: string;
  }) => Effect.Effect<ReadonlyArray<DiscoveredRepoSkill>, UpstreamError | AuthError | StoreError>;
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
  const cleaned = repoUrl
    .trim()
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "")
    .replace(/\/+$/, "");
  const httpsMatch = cleaned.match(/^https?:\/\/github\.com\/([^/]+)\/([^/]+)$/i);
  if (httpsMatch) {
    return { owner: httpsMatch[1]!, repo: httpsMatch[2]! };
  }
  const sshMatch = cleaned.match(/^(?:[^@\s]+@)?github\.com:([^/]+)\/([^/]+)$/i);
  if (sshMatch) {
    return { owner: sshMatch[1]!, repo: sshMatch[2]! };
  }
  const sshUrlMatch = cleaned.match(
    /^ssh:\/\/(?:[^@\s]+@)?github\.com(?::\d+)?\/([^/]+)\/([^/]+)$/i,
  );
  if (sshUrlMatch) {
    return { owner: sshUrlMatch[1]!, repo: sshUrlMatch[2]! };
  }
  return null;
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

function extractHostForProxyCheck(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
      const u = new URL(trimmed);
      return u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    }
  } catch {
    // try scp-like git@host:path below
  }
  const scpMatch = trimmed.match(/^(?:[^@\s]+@)?([^:/\s]+):/);
  if (scpMatch?.[1]) {
    return scpMatch[1].replace(/^\[|\]$/g, "").toLowerCase();
  }
  return null;
}

export function shouldBypassProxyForUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (trimmed.startsWith("/") || /^file:\/\//i.test(trimmed)) {
    return true;
  }
  const host = extractHostForProxyCheck(rawUrl);
  if (!host) return false;
  if (
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "::1" ||
    host === "0.0.0.0" ||
    !host.includes(".")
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
  return false;
}

function buildSubprocessEnv(bypassProxy: boolean): NodeJS.ProcessEnv {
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
    for (const k of [
      "HTTP_PROXY",
      "HTTPS_PROXY",
      "ALL_PROXY",
      "http_proxy",
      "https_proxy",
      "all_proxy",
    ]) {
      Reflect.deleteProperty(env, k);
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
    readonly extraEnv?: Readonly<Record<string, string>>;
  },
): Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }> {
  const timeoutMs = opts?.timeoutMs ?? 60_000;
  const bypassProxy = Boolean(opts?.bypassProxy);
  const finalArgs =
    bypassProxy && bin === "git" ? ["-c", "http.proxy=", "-c", "https.proxy=", ...args] : [...args];
  return new Promise((resolve, reject) => {
    const child = spawn(bin, finalArgs, {
      cwd: opts?.cwd,
      stdio: ["ignore", "pipe", "pipe"],
      env: opts?.extraEnv
        ? { ...buildSubprocessEnv(bypassProxy), ...opts.extraEnv }
        : buildSubprocessEnv(bypassProxy),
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
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(new Error(`${bin} ${args.join(" ")} timed out after ${timeoutMs}ms`));
      } else {
        resolve({ code: code ?? 1, stdout, stderr });
      }
    });
  });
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
    throw new UpstreamError({
      url: repoUrl,
      message: `Unsafe null byte in upstream subpath for ${repoUrl}@${commitSha.slice(0, 12)}`,
    });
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
    throw new UpstreamError({
      url: repoUrl,
      message: `Unsafe traversal in upstream subpath '${rawSourcePath}' (${repoUrl}@${commitSha.slice(0, 12)})`,
    });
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
    throw new UpstreamError({
      url: repoUrl,
      message: `Refusing symlink tree root for ${repoUrl}@${commitSha.slice(0, 12)}`,
    });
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
      throw new UpstreamError({
        url: repoUrl,
        message: `Refusing symlink in upstream subpath '${rawSourcePath || "."}' (${repoUrl}@${commitSha.slice(0, 12)})`,
      });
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
    throw new UpstreamError({
      url: repoUrl,
      message: `Upstream subpath '${rawSourcePath || "."}' escapes tree root (${repoUrl}@${commitSha.slice(0, 12)})`,
    });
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
): Promise<Response> {
  let currentUrl = initialUrl;
  let currentHeaders: Record<string, string> = {
    ...((init.headers as Record<string, string> | undefined) ?? {}),
  };
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const res = await doFetch(currentUrl, {
      ...init,
      headers: currentHeaders,
      redirect: "manual",
    });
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
  return doFetch(currentUrl, { ...init, headers: currentHeaders, redirect: "manual" });
}

export function makeUpstreamLiveLayer(options?: {
  readonly fetchImpl?: typeof fetch;
}): Layer.Layer<UpstreamPort, never, StorePort> {
  const doFetch: typeof fetch =
    options?.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  return Layer.effect(
    UpstreamPort,
    Effect.gen(function* () {
      const store = yield* StorePort;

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
        const trimmed = repoUrl.trim();
        if (!/^file:\/\//i.test(trimmed)) return null;
        try {
          const abs = nodePath.resolve(new URL(trimmed).pathname);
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
        const treeKey = sha256Hex(`${repoUrl.trim()}@${commitSha.trim()}`).slice(0, 24);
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
              let res = await fetchWithSafeAuthRedirect(doFetch, codeloadUrl, {
                signal: AbortSignal.timeout(90_000),
              });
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
            const bypassProxy = shouldBypassProxyForUrl(repoUrl);
            const repoLockKey = repoGitCacheKey(repoUrl);
            const gitCacheDir = nodePath.join(store.paths.reposRoot, "git", repoLockKey);
            extractedRoot = await withCrossProcessRepoGitLock(
              repoLockKey,
              gitCacheDir,
              async () => {
                const localGitDir = await resolveLocalFileGitDir(repoUrl);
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
                await ensureBareGitCacheConfig(gitCacheDir, repoUrl, false);
                const commitKey = `full:${gitCacheDir}@${commitSha}`;
                let refSpec = "FETCH_HEAD";
                if (fetchedRepoCommits.has(commitKey) && /^[0-9a-f]{40}$/i.test(commitSha)) {
                  refSpec = commitSha;
                } else {
                  const fetchRes = await runCmd(
                    "git",
                    ["-c", "gc.auto=0", "fetch", "-q", "--depth", "1", "origin", commitSha],
                    {
                      cwd: gitCacheDir,
                      timeoutMs: 120_000,
                      bypassProxy,
                    },
                  );
                  if (fetchRes.code !== 0) {
                    throw new UpstreamError({
                      url: repoUrl,
                      message: `Failed fetching ${repoUrl}@${commitSha}: ${fetchRes.stderr.trim()}`,
                    });
                  }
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
                  throw new UpstreamError({
                    url: repoUrl,
                    message: `Failed checking out tree for ${repoUrl}@${commitSha}: ${coRes.stderr.trim()}`,
                  });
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
        resolveHeadCommit: (repoUrl, ref) =>
          Effect.tryPromise({
            try: async () => {
              const cleanRef = ref.trim() || "HEAD";
              if (/^[0-9a-f]{40}$/i.test(cleanRef)) {
                return cleanRef.toLowerCase();
              }
              const localGitDir = await resolveLocalFileGitDir(repoUrl);
              if (localGitDir) {
                const localSha = await readLocalGitRefSha(localGitDir, cleanRef);
                if (localSha) return localSha;
                throw new UpstreamError({
                  url: repoUrl,
                  message: `Ref '${cleanRef}' not found in ${repoUrl}`,
                });
              }
              const gh = parseGitHubRepo(repoUrl);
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
              const ls = await runCmd("git", ["ls-remote", repoUrl, ...lsRemoteRefs], {
                timeoutMs: 30_000,
                bypassProxy: shouldBypassProxyForUrl(repoUrl),
              });
              if (ls.code !== 0) {
                throw new UpstreamError({
                  url: repoUrl,
                  message: `Cannot resolve ref '${cleanRef}' on ${repoUrl}: ${ls.stderr.trim() || `ls-remote exited ${ls.code}`}`,
                });
              }
              const resolvedSha = ls.stdout.trim()
                ? pickCanonicalLsRemoteSha(ls.stdout, cleanRef)
                : null;
              if (!resolvedSha) {
                throw new UpstreamError({
                  url: repoUrl,
                  message: `Ref '${cleanRef}' not found in remote ${repoUrl}`,
                });
              }
              return resolvedSha;
            },
            catch: (err) =>
              err instanceof UpstreamError || err instanceof AuthError
                ? err
                : new UpstreamError({ url: repoUrl, message: String(err) }),
          }),

        fetchSubtree: ({ repoUrl, commitSha, sourcePath }) =>
          Effect.tryPromise({
            try: async () => {
              const { cleanSub } = normalizeAndValidateSubpath(sourcePath, repoUrl, commitSha);
              const fullTreeKey = sha256Hex(`${repoUrl.trim()}@${commitSha.trim()}`).slice(0, 24);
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
                const subKey = `${sha256Hex(repoUrl.trim()).slice(0, 12)}-${commitSha.slice(0, 16)}-${sha256Hex(cleanSub).slice(0, 12)}`;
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
                    const treeRes = await fetchWithSafeAuthRedirect(doFetch, treeUrl, {
                      headers,
                      signal: AbortSignal.timeout(15_000),
                    });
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
                                let r = await fetchWithSafeAuthRedirect(doFetch, rawUrl, {
                                  headers: token ? { Authorization: `Bearer ${token}` } : {},
                                  signal: AbortSignal.timeout(20_000),
                                });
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

                // For non-GitHub remotes (file://, local bare repos, Forgejo/Gitea/GHE), use sparse subpath git checkout first;
                // for GitHub remotes with >24 files (e.g. Archify, last30days), skip slow blob:none promisor roundtrips and use 1-shot codeload tarball in ensureFullCommitTree below!
                if (!gh) {
                  const bypassProxy = shouldBypassProxyForUrl(repoUrl);
                  const repoLockKey = repoGitCacheKey(repoUrl);
                  const gitCacheDir = nodePath.join(store.paths.reposRoot, "git", repoLockKey);
                  const sparseArchive = await withCrossProcessRepoGitLock(
                    repoLockKey,
                    gitCacheDir,
                    async () => {
                      const localGitDir = await resolveLocalFileGitDir(repoUrl);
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
                      await ensureBareGitCacheConfig(gitCacheDir, repoUrl, true);
                      const commitKey = `sparse:${gitCacheDir}@${commitSha}`;
                      let refSpec = "FETCH_HEAD";
                      if (fetchedRepoCommits.has(commitKey) && /^[0-9a-f]{40}$/i.test(commitSha)) {
                        refSpec = commitSha;
                      } else {
                        const fetchRes = await runCmd(
                          "git",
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
                          { cwd: gitCacheDir, timeoutMs: 60_000, bypassProxy },
                        ).catch(() => ({ code: 1, stdout: "", stderr: "" }));
                        if (fetchRes.code !== 0) return null;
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
                      const coRes = await runCmd(
                        "git",
                        [
                          `--git-dir=${gitCacheDir}`,
                          `--work-tree=${unpackSub}`,
                          "checkout",
                          "-q",
                          "-f",
                          refSpec,
                          "--",
                          cleanSub,
                        ],
                        {
                          cwd: gitCacheDir,
                          timeoutMs: 45_000,
                          bypassProxy,
                          extraEnv: { GIT_INDEX_FILE: tmpIndex },
                        },
                      ).catch(() => ({ code: 1, stdout: "", stderr: "" }));
                      if (coRes.code !== 0) {
                        await removeInternalCachePath(tmpSub).catch(() => undefined);
                        return null;
                      }
                      return { tmpSub, unpackSub, coCode: coRes.code };
                    },
                  ).catch(() => null);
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
                throw new UpstreamError({
                  url: repoUrl,
                  message: `Subpath '${sourcePath || "."}' not found in ${repoUrl}@${commitSha.slice(0, 12)}`,
                });
              }
              const files = await readAllTreeFiles(verifiedTargetDir);
              return files.filter((f) => f.path !== ".ntn-tree-ready");
            },
            catch: (err) =>
              err instanceof UpstreamError || err instanceof AuthError
                ? err
                : new UpstreamError({ url: repoUrl, message: String(err) }),
          }),

        scanRepoSkills: ({ repoUrl, commitSha, rootPrefix }) =>
          Effect.tryPromise({
            try: async () => {
              const fullTreeKey = sha256Hex(`${repoUrl.trim()}@${commitSha.trim()}`).slice(0, 24);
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
                              let r = await fetchWithSafeAuthRedirect(doFetch, rawUrl, {
                                headers: token ? { Authorization: `Bearer ${token}` } : {},
                                signal: AbortSignal.timeout(15_000),
                              }).catch(() => null);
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
              err instanceof UpstreamError || err instanceof AuthError
                ? err
                : new UpstreamError({ url: repoUrl, message: String(err) }),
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

                let res = await fetchWithSafeAuthRedirect(doFetch, url, {
                  headers,
                  signal: AbortSignal.timeout(30_000),
                });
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
                  res = await fetchWithSafeAuthRedirect(doFetch, url, {
                    headers: { ...headers, Authorization: `Bearer ${token}` },
                    signal: AbortSignal.timeout(30_000),
                  });
                }

                if (res.status === 401 || res.status === 403) {
                  throw new AuthError({
                    provider: isGitHubHost || isGitHubApiAsset ? "github" : "external",
                    message: `Asset download unauthorized (HTTP ${res.status}): ${url}`,
                  });
                }
                if (!res.ok) {
                  throw new UpstreamError({
                    url,
                    message: `Asset download failed (HTTP ${res.status}): ${url}`,
                  });
                }
                return new Uint8Array(await res.arrayBuffer());
              },
              catch: (err) =>
                err instanceof AuthError || err instanceof UpstreamError
                  ? err
                  : new UpstreamError({ url, message: String(err) }),
            });

            if (normSha) {
              const actual = sha256Hex(bytes);
              if (actual !== normSha) {
                return yield* Effect.fail(
                  new UpstreamError({
                    url,
                    message: `External asset SHA256 mismatch for ${url}: expected ${normSha}, got ${actual}`,
                  }),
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
