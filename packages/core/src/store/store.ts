import { AsyncLocalStorage } from "node:async_hooks";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as nodePath from "node:path";
import { fileURLToPath } from "node:url";
import { Clock, Context, Duration, Effect, Layer, Schema } from "effect";
import { ConfigError, ConflictError, StoreError } from "../domain/errors.ts";
import {
  type CatalogDocument,
  CatalogDocumentSchema,
  type ConfigFile,
  ConfigFileSchema,
  type MaterializedFile,
} from "../domain/models.ts";
import { libShortHash, normalizeUuid, sha256Hex } from "../domain/policy.ts";

export interface ScopedEnvOverrides {
  readonly HOME?: string;
  readonly XDG_CONFIG_HOME?: string;
  readonly XDG_DATA_HOME?: string;
  readonly XDG_STATE_HOME?: string;
  readonly XDG_CACHE_HOME?: string;
  readonly NTN_SKILLS_HOME?: string | null;
  readonly NTN_SKILLS_CONFIG?: string | null;
}

const scopedEnvStorage = new AsyncLocalStorage<ScopedEnvOverrides>();

export function withScopedEnvOverrides<T>(
  overrides: ScopedEnvOverrides,
  fn: () => Promise<T>,
): Promise<T> {
  const parent = scopedEnvStorage.getStore();
  return scopedEnvStorage.run({ ...parent, ...overrides }, fn);
}

function readScopedOrProcessEnv(key: keyof ScopedEnvOverrides): string | undefined {
  const scoped = scopedEnvStorage.getStore();
  if (scoped && key in scoped) {
    const val = scoped[key];
    return val === null ? undefined : val;
  }
  return process.env[key];
}

export function resolveRealHostHomeDir(): string | null {
  const fromEnv = process.env.NTN_SKILLS_REAL_HOME?.trim();
  if (fromEnv) return nodePath.resolve(fromEnv);
  try {
    const fromPw = os.userInfo().homedir?.trim();
    if (fromPw) return nodePath.resolve(fromPw);
  } catch {
    // ignore container environments without passwd entry
  }
  return null;
}

/**
 * Resolves all existing and intermediate/dangling symlink components along `absPath`
 * so a dangling symlink inside `.cache/exec-tmp` pointing into real `$HOME` is caught
 * before creation/write rather than masked by `fs.realpathSync` throwing `ENOENT`.
 */
function resolveCanonicalTargetPath(absPath: string, maxHops = 40): string {
  let current = nodePath.resolve(absPath);
  for (let hop = 0; hop < maxHops; hop++) {
    try {
      return fs.realpathSync(current);
    } catch {
      // Peel non-existent tail segments until we reach the deepest existing lstat-able entry
    }
    let probe = current;
    let resolvedViaLink = false;
    while (true) {
      let lst: fs.Stats | null = null;
      try {
        lst = fs.lstatSync(probe);
      } catch {
        lst = null;
      }
      if (lst) {
        const suffix = nodePath.relative(probe, current);
        if (lst.isSymbolicLink()) {
          let linkTarget: string;
          try {
            linkTarget = fs.readlinkSync(probe);
          } catch {
            return current;
          }
          const nextBase = nodePath.resolve(nodePath.dirname(probe), linkTarget);
          current = suffix ? nodePath.resolve(nextBase, suffix) : nextBase;
          resolvedViaLink = true;
          break;
        }
        try {
          const realProbe = fs.realpathSync(probe);
          return suffix ? nodePath.join(realProbe, suffix) : realProbe;
        } catch {
          return current;
        }
      }
      const parent = nodePath.dirname(probe);
      if (parent === probe) {
        return current;
      }
      probe = parent;
    }
    if (!resolvedViaLink) {
      return current;
    }
  }
  return current;
}

function isSameOrSubpath(candidate: string, root: string): boolean {
  if (process.platform === "win32") {
    const lc = candidate.toLowerCase();
    const lr = root.toLowerCase();
    return lc === lr || lc.startsWith(`${lr}${nodePath.sep}`);
  }
  return candidate === root || candidate.startsWith(`${root}${nodePath.sep}`);
}

function detectRepoRoot(): string | null {
  try {
    let dir = nodePath.dirname(fileURLToPath(import.meta.url));
    for (let depth = 0; depth < 7; depth++) {
      if (fs.existsSync(nodePath.join(dir, "bunfig.toml"))) {
        return dir;
      }
      const parent = nodePath.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch {
    // ignore non-file module URLs
  }
  return null;
}

const REPO_ROOT_ABS = detectRepoRoot();
const REPO_EXEC_TMP_ROOT_ABS = REPO_ROOT_ABS
  ? nodePath.join(REPO_ROOT_ABS, ".cache", "exec-tmp")
  : null;

/**
 * Hard kernel test-isolation guard: when `NTN_SKILLS_TEST_ONLY=1` is active, block any
 * write, symlink, copy, chmod, lock, trash, or delete whose target path resolves inside
 * the host user's real HOME directory (`NTN_SKILLS_REAL_HOME` / `os.userInfo().homedir`).
 */
export function assertTestModeSafeTargetPath(targetPath: string, operation = "write"): void {
  if (process.env.NTN_SKILLS_TEST_ONLY !== "1") return;
  const realHome = resolveRealHostHomeDir();
  if (!realHome) return;

  const normRealHome = nodePath.resolve(realHome);
  let canonicalRealHome = normRealHome;
  try {
    canonicalRealHome = fs.realpathSync(normRealHome);
  } catch {
    // keep normRealHome
  }

  const candidateAbs = nodePath.resolve(targetPath);
  const candidateReal = resolveCanonicalTargetPath(candidateAbs);
  if (REPO_ROOT_ABS && REPO_EXEC_TMP_ROOT_ABS) {
    const canonicalRepoExecTmpRoot = nodePath.join(
      resolveCanonicalTargetPath(REPO_ROOT_ABS),
      ".cache",
      "exec-tmp",
    );
    if (
      (isSameOrSubpath(candidateAbs, REPO_EXEC_TMP_ROOT_ABS) ||
        isSameOrSubpath(candidateAbs, canonicalRepoExecTmpRoot)) &&
      isSameOrSubpath(candidateReal, canonicalRepoExecTmpRoot)
    ) {
      return;
    }
  }

  if (
    isSameOrSubpath(candidateAbs, normRealHome) ||
    isSameOrSubpath(candidateAbs, canonicalRealHome) ||
    isSameOrSubpath(candidateReal, normRealHome) ||
    isSameOrSubpath(candidateReal, canonicalRealHome)
  ) {
    throw new ConflictError({
      kind: "production_guard",
      message: `Blocked ${operation} targeting real host HOME (${candidateAbs}) while NTN_SKILLS_TEST_ONLY=1 (NTN_SKILLS_REAL_HOME=${normRealHome}).`,
      details: [`operation=${operation}`, `target=${candidateAbs}`, `realHome=${normRealHome}`],
    });
  }
}

export function assertTestModeSafeTargetPathEffect(
  targetPath: string,
  operation = "write",
): Effect.Effect<void, ConflictError> {
  return Effect.try({
    try: () => assertTestModeSafeTargetPath(targetPath, operation),
    catch: (err) =>
      err instanceof ConflictError
        ? err
        : new ConflictError({
            kind: "production_guard",
            message: String(err),
          }),
  });
}

export interface StorePaths {
  readonly homeDir: string;
  readonly configPath: string;
  readonly catalogPath: string;
  readonly manifestPath: string;
  readonly storeRoot: string;
  readonly byNameRoot: string;
  readonly bySourceRoot: string;
  readonly reposRoot: string;
  readonly assetsRoot: string;
  readonly workRoot: string;
  readonly locksRoot: string;
}

export function currentHomeDir(): string {
  return readScopedOrProcessEnv("HOME")?.trim() || process.env.USERPROFILE?.trim() || os.homedir();
}

export function currentXdgDataHome(): string {
  const raw = readScopedOrProcessEnv("XDG_DATA_HOME")?.trim();
  return raw ? resolveHomePath(raw) : nodePath.join(currentHomeDir(), ".local", "share");
}

export function currentXdgConfigHome(): string {
  const raw = readScopedOrProcessEnv("XDG_CONFIG_HOME")?.trim();
  return raw ? resolveHomePath(raw) : nodePath.join(currentHomeDir(), ".config");
}

export function currentXdgStateHome(): string {
  const raw = readScopedOrProcessEnv("XDG_STATE_HOME")?.trim();
  return raw ? resolveHomePath(raw) : nodePath.join(currentHomeDir(), ".local", "state");
}

export function currentXdgCacheHome(): string {
  const raw = readScopedOrProcessEnv("XDG_CACHE_HOME")?.trim();
  return raw ? resolveHomePath(raw) : nodePath.join(currentHomeDir(), ".cache");
}

function resolveRelativeSubpath(baseDir: string, rawSubpath: string, winStyle: boolean): string {
  const normalizedSub = winStyle ? rawSubpath.replace(/\\/g, nodePath.sep) : rawSubpath;
  const cleaned = normalizedSub.replace(/^[\\/]+|[\\/]+$/g, "");
  return cleaned ? nodePath.resolve(baseDir, cleaned) : nodePath.resolve(baseDir);
}

export function resolveHomePath(rawPath: string): string {
  const home = nodePath.resolve(currentHomeDir());
  const trimmed = rawPath.trim();
  if (trimmed === "~" || trimmed === "$HOME" || trimmed === "${HOME}") return home;
  if (trimmed.startsWith("~/")) return resolveRelativeSubpath(home, trimmed.slice(2), false);
  if (trimmed.startsWith("~\\")) return resolveRelativeSubpath(home, trimmed.slice(2), true);
  if (trimmed.startsWith("$HOME/")) return resolveRelativeSubpath(home, trimmed.slice(6), false);
  if (trimmed.startsWith("$HOME\\")) return resolveRelativeSubpath(home, trimmed.slice(6), true);
  if (trimmed.startsWith("${HOME}/")) return resolveRelativeSubpath(home, trimmed.slice(8), false);
  if (trimmed.startsWith("${HOME}\\")) return resolveRelativeSubpath(home, trimmed.slice(8), true);

  const xdgConfig =
    readScopedOrProcessEnv("XDG_CONFIG_HOME")?.trim() || nodePath.join(home, ".config");
  const xdgData =
    readScopedOrProcessEnv("XDG_DATA_HOME")?.trim() || nodePath.join(home, ".local", "share");
  if (trimmed === "$XDG_CONFIG_HOME" || trimmed === "${XDG_CONFIG_HOME}") {
    return nodePath.resolve(xdgConfig);
  }
  if (trimmed.startsWith("$XDG_CONFIG_HOME/")) {
    return resolveRelativeSubpath(xdgConfig, trimmed.slice(17), false);
  }
  if (trimmed.startsWith("$XDG_CONFIG_HOME\\")) {
    return resolveRelativeSubpath(xdgConfig, trimmed.slice(17), true);
  }
  if (trimmed.startsWith("${XDG_CONFIG_HOME}/")) {
    return resolveRelativeSubpath(xdgConfig, trimmed.slice(19), false);
  }
  if (trimmed.startsWith("${XDG_CONFIG_HOME}\\")) {
    return resolveRelativeSubpath(xdgConfig, trimmed.slice(19), true);
  }
  if (trimmed === "$XDG_DATA_HOME" || trimmed === "${XDG_DATA_HOME}") {
    return nodePath.resolve(xdgData);
  }
  if (trimmed.startsWith("$XDG_DATA_HOME/")) {
    return resolveRelativeSubpath(xdgData, trimmed.slice(15), false);
  }
  if (trimmed.startsWith("$XDG_DATA_HOME\\")) {
    return resolveRelativeSubpath(xdgData, trimmed.slice(15), true);
  }
  if (trimmed.startsWith("${XDG_DATA_HOME}/")) {
    return resolveRelativeSubpath(xdgData, trimmed.slice(17), false);
  }
  if (trimmed.startsWith("${XDG_DATA_HOME}\\")) {
    return resolveRelativeSubpath(xdgData, trimmed.slice(17), true);
  }
  return nodePath.resolve(trimmed);
}

export function resolveStorePaths(overrides?: {
  readonly homeDir?: string;
  readonly configPath?: string;
}): StorePaths {
  const defaultDataDir = nodePath.join(currentXdgDataHome(), "ntn-skills");
  const defaultConfigFile = nodePath.join(currentXdgConfigHome(), "ntn-skills", "config.json");
  const homeDir = resolveHomePath(
    overrides?.homeDir ?? (readScopedOrProcessEnv("NTN_SKILLS_HOME")?.trim() || defaultDataDir),
  );
  const configPath = resolveHomePath(
    overrides?.configPath ??
      (readScopedOrProcessEnv("NTN_SKILLS_CONFIG")?.trim() || defaultConfigFile),
  );
  return {
    homeDir,
    configPath,
    catalogPath: nodePath.join(homeDir, "catalog.json"),
    manifestPath: nodePath.join(homeDir, "manifest.json"),
    storeRoot: nodePath.join(homeDir, "store"),
    byNameRoot: nodePath.join(homeDir, "by-name"),
    bySourceRoot: nodePath.join(homeDir, "by-source"),
    reposRoot: nodePath.join(homeDir, "repos"),
    assetsRoot: nodePath.join(homeDir, "assets"),
    workRoot: nodePath.join(homeDir, "work"),
    locksRoot: nodePath.join(homeDir, ".locks"),
  };
}

export const DEAD_PROC_TMP_RE = /^(?:extract|sub|gsub|asset)-(\d+)-/;
export const STORE_STAGE_DIR_RE = /\.(?:tmp|broken)-(\d+)-[0-9a-z-]+$/i;

export function repoGitCacheKey(repoUrl: string): string {
  return sha256Hex(repoUrl.trim()).slice(0, 16);
}

export function isStrictDescendantPath(candidatePath: string, rootDir: string): boolean {
  const cand = nodePath.resolve(candidatePath);
  const root = nodePath.resolve(rootDir);
  if (process.platform === "win32") {
    return cand.toLowerCase() !== root.toLowerCase() && isSameOrSubpath(cand, root);
  }
  return cand !== root && isSameOrSubpath(cand, root);
}

export async function removeContainedInternalCachePath(
  targetPath: string,
  allowedRootDir: string,
): Promise<void> {
  const resolvedTarget = nodePath.resolve(targetPath);
  const resolvedRoot = nodePath.resolve(allowedRootDir);
  if (!isStrictDescendantPath(resolvedTarget, resolvedRoot)) {
    throw new Error(`Refusing to remove cache path outside '${resolvedRoot}': '${resolvedTarget}'`);
  }
  const lst = await fsp.lstat(resolvedTarget).catch(() => null);
  if (!lst) return;
  const realRoot = await fsp.realpath(resolvedRoot).catch(() => resolvedRoot);
  if (lst.isSymbolicLink()) {
    const parentDir = nodePath.dirname(resolvedTarget);
    const realParent = await fsp.realpath(parentDir).catch(() => parentDir);
    const parentSameAsRoot =
      process.platform === "win32"
        ? realParent.toLowerCase() === realRoot.toLowerCase()
        : realParent === realRoot;
    if (!parentSameAsRoot && !isStrictDescendantPath(realParent, realRoot)) {
      throw new Error(
        `Refusing to remove symlink parent '${realParent}' escaping boundary '${realRoot}'`,
      );
    }
  } else {
    const realTarget = await fsp.realpath(resolvedTarget).catch(() => resolvedTarget);
    if (!isStrictDescendantPath(realTarget, realRoot)) {
      throw new Error(
        `Refusing to remove realpath '${realTarget}' escaping boundary '${realRoot}'`,
      );
    }
  }
  await removeInternalCachePath(resolvedTarget);
}

export async function measurePathBytes(absPath: string, concurrency = 32): Promise<number> {
  const rootLst = await fsp.lstat(absPath).catch(() => null);
  if (!rootLst) return 0;
  if (!rootLst.isDirectory()) return rootLst.size;

  let total = rootLst.size;
  const dirQueue: string[] = [nodePath.resolve(absPath)];
  const statBatchSize = Math.max(4, Math.min(128, concurrency));

  while (dirQueue.length > 0) {
    const currentDirs = dirQueue.splice(0, statBatchSize);
    const dirListings = await Promise.all(
      currentDirs.map(async (dir) => {
        const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
        return { dir, entries };
      }),
    );
    const pendingStats: string[] = [];
    for (const { dir, entries } of dirListings) {
      for (const entry of entries) {
        const full = nodePath.join(dir, entry.name);
        if (entry.isDirectory()) {
          dirQueue.push(full);
        }
        pendingStats.push(full);
      }
    }
    for (let i = 0; i < pendingStats.length; i += statBatchSize) {
      const slice = pendingStats.slice(i, i + statBatchSize);
      const sizes = await Promise.all(
        slice.map((p) =>
          fsp
            .lstat(p)
            .then((s) => s.size)
            .catch(() => 0),
        ),
      );
      for (const sz of sizes) total += sz;
    }
  }
  return total;
}

export interface RepoGitBareCacheInspection {
  readonly isBareRepo: boolean;
  readonly packCount: number;
  readonly packGarbageFiles: ReadonlyArray<string>;
  readonly packGarbageBytes: number;
  readonly looseObjectCount: number;
  readonly expiredLooseObjectCount: number;
  readonly staleActiveRefNames: ReadonlyArray<string>;
  readonly needsCompaction: boolean;
}

const TEMP_GIT_ARTIFACT_RE = /^(?:tmp_|\.tmp)|\.tmp$/i;
const GIT_LOOSE_PRUNE_EXPIRE_MS = 14 * 86_400_000;
const GIT_AUTO_LOOSE_THRESHOLD = 6_700;

export async function inspectRepoGitBareCacheReadOnly(args: {
  readonly gitDir: string;
  readonly activeCommitShas: ReadonlySet<string>;
  readonly nowMs: number;
  readonly garbageGraceMs?: number;
}): Promise<RepoGitBareCacheInspection> {
  const garbageGraceMs = args.garbageGraceMs ?? 3_600_000;
  const hasHead = await fsp
    .lstat(nodePath.join(args.gitDir, "HEAD"))
    .then((s) => s.isFile() || s.isSymbolicLink())
    .catch(() => false);
  if (!hasHead) {
    return {
      isBareRepo: false,
      packCount: 0,
      packGarbageFiles: [],
      packGarbageBytes: 0,
      looseObjectCount: 0,
      expiredLooseObjectCount: 0,
      staleActiveRefNames: [],
      needsCompaction: false,
    };
  }

  let packCount = 0;
  let nonCruftPackCount = 0;
  let cruftPackCount = 0;
  let expiredCruftPackCount = 0;
  const packGarbageFiles: string[] = [];
  let packGarbageBytes = 0;
  const packDir = nodePath.join(args.gitDir, "objects", "pack");
  const packDirNames = await fsp.readdir(packDir).catch(() => [] as string[]);
  const cruftMtimesStems = new Set(
    packDirNames
      .filter((n) => n.endsWith(".mtimes") && !TEMP_GIT_ARTIFACT_RE.test(n))
      .map((n) => n.slice(0, -".mtimes".length)),
  );
  for (const name of packDirNames) {
    if (name.startsWith(".") && !name.startsWith(".tmp")) continue;
    const full = nodePath.join(packDir, name);
    const lst = await fsp.lstat(full).catch(() => null);
    if (!lst?.isFile()) continue;
    if (name.endsWith(".pack") && !TEMP_GIT_ARTIFACT_RE.test(name)) {
      packCount++;
      const stem = name.slice(0, -".pack".length);
      if (cruftMtimesStems.has(stem)) {
        cruftPackCount++;
        if (args.nowMs - lst.mtimeMs >= GIT_LOOSE_PRUNE_EXPIRE_MS) {
          expiredCruftPackCount++;
        }
      } else {
        nonCruftPackCount++;
      }
      continue;
    }
    if (TEMP_GIT_ARTIFACT_RE.test(name) && args.nowMs - lst.mtimeMs >= garbageGraceMs) {
      packGarbageFiles.push(full);
      packGarbageBytes += lst.size;
    }
  }

  let looseObjectCount = 0;
  let expiredLooseObjectCount = 0;
  const objectsDir = nodePath.join(args.gitDir, "objects");
  const fanoutDirs = (await fsp.readdir(objectsDir).catch(() => [] as string[])).filter((d) =>
    /^[0-9a-f]{2}$/i.test(d),
  );
  for (const fan of fanoutDirs) {
    const fanPath = nodePath.join(objectsDir, fan);
    const objNames = await fsp.readdir(fanPath).catch(() => [] as string[]);
    for (const objName of objNames) {
      if (objName.startsWith("tmp_obj_")) {
        const lst = await fsp.lstat(nodePath.join(fanPath, objName)).catch(() => null);
        if (lst?.isFile() && args.nowMs - lst.mtimeMs >= garbageGraceMs) {
          packGarbageFiles.push(nodePath.join(fanPath, objName));
          packGarbageBytes += lst.size;
        }
        continue;
      }
      const lst = await fsp.lstat(nodePath.join(fanPath, objName)).catch(() => null);
      if (!lst?.isFile()) continue;
      looseObjectCount++;
      if (args.nowMs - lst.mtimeMs >= GIT_LOOSE_PRUNE_EXPIRE_MS) {
        expiredLooseObjectCount++;
      }
    }
  }

  const normalizedActiveShas = new Set<string>();
  for (const sha of args.activeCommitShas) {
    const clean = sha.trim().toLowerCase();
    if (/^[0-9a-f]{40}$/.test(clean)) normalizedActiveShas.add(clean);
  }
  const activeRefMap = new Map<string, string>();
  const packedRefsRaw = await fsp
    .readFile(nodePath.join(args.gitDir, "packed-refs"), "utf8")
    .catch(() => "");
  if (packedRefsRaw) {
    for (const rawLine of packedRefsRaw.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#") || line.startsWith("^")) continue;
      const m = line.match(/^([0-9a-f]{40,64})\s+refs\/ntn\/active\/([^\s]+)$/i);
      if (m?.[1] && m[2]) {
        activeRefMap.set(m[2], m[1].toLowerCase());
      }
    }
  }
  const staleActiveRefNames: string[] = [];
  const activeRefsDir = nodePath.join(args.gitDir, "refs", "ntn", "active");
  for (const refName of await fsp.readdir(activeRefsDir).catch(() => [] as string[])) {
    if (refName.startsWith(".")) continue;
    const rawRef = (
      await fsp.readFile(nodePath.join(activeRefsDir, refName), "utf8").catch(() => "")
    )
      .trim()
      .toLowerCase();
    activeRefMap.set(refName, rawRef);
  }
  for (const [refName, rawRef] of activeRefMap) {
    if (!rawRef || !normalizedActiveShas.has(rawRef) || refName !== rawRef.slice(0, 16)) {
      staleActiveRefNames.push(refName);
    }
  }

  const needsCompaction =
    packGarbageFiles.length > 0 ||
    nonCruftPackCount > 1 ||
    cruftPackCount > 1 ||
    expiredCruftPackCount > 0 ||
    staleActiveRefNames.length > 0 ||
    expiredLooseObjectCount > 0 ||
    looseObjectCount >= GIT_AUTO_LOOSE_THRESHOLD;

  return {
    isBareRepo: true,
    packCount,
    packGarbageFiles,
    packGarbageBytes,
    looseObjectCount,
    expiredLooseObjectCount,
    staleActiveRefNames,
    needsCompaction,
  };
}

function runLocalGitCacheCmd(
  gitDir: string,
  gitArgs: ReadonlyArray<string>,
  timeoutMs = 120_000,
): Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn("git", ["--no-lazy-fetch", `--git-dir=${gitDir}`, ...gitArgs], {
      cwd: gitDir,
      env: {
        ...process.env,
        GIT_NO_LAZY_FETCH: "1",
        GIT_TERMINAL_PROMPT: "0",
        GIT_CONFIG_NOSYSTEM: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try {
          child.kill("SIGTERM");
        } catch {}
        resolve({ code: 124, stdout, stderr: "git cache command timed out" });
      }
    }, timeoutMs);
    timer.unref?.();
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (d: string) => {
      stdout += d;
    });
    child.stderr?.on("data", (d: string) => {
      stderr += d;
    });
    child.on("error", (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ code: 1, stdout, stderr: String(err) });
      }
    });
    child.on("close", (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ code: code ?? 1, stdout, stderr });
      }
    });
  });
}

export async function compactRepoGitBareCache(args: {
  readonly gitDir: string;
  readonly reposGitRoot: string;
  readonly activeCommitShas: ReadonlySet<string>;
  readonly nowMs: number;
  readonly garbageGraceMs?: number;
}): Promise<{
  readonly bytesBefore: number;
  readonly bytesAfter: number;
  readonly freedBytes: number;
  readonly compacted: boolean;
}> {
  const resolvedGitDir = nodePath.resolve(args.gitDir);
  const resolvedGitRoot = nodePath.resolve(args.reposGitRoot);
  if (!isStrictDescendantPath(resolvedGitDir, resolvedGitRoot)) {
    throw new Error(
      `Refusing to compact bare git cache outside '${resolvedGitRoot}': '${resolvedGitDir}'`,
    );
  }
  assertTestModeSafeTargetPath(resolvedGitDir, "compact-repo-git-cache");

  const inspection = await inspectRepoGitBareCacheReadOnly({
    gitDir: resolvedGitDir,
    activeCommitShas: args.activeCommitShas,
    nowMs: args.nowMs,
    ...(args.garbageGraceMs !== undefined ? { garbageGraceMs: args.garbageGraceMs } : {}),
  });
  const bytesBefore = await measurePathBytes(resolvedGitDir);
  if (!inspection.isBareRepo || !inspection.needsCompaction) {
    return { bytesBefore, bytesAfter: bytesBefore, freedBytes: 0, compacted: false };
  }

  const desiredRefByName = new Map<string, string>();
  for (const rawSha of args.activeCommitShas) {
    const clean = rawSha.trim().toLowerCase();
    if (!/^[0-9a-f]{40}$/.test(clean)) continue;
    const existsRes = await runLocalGitCacheCmd(
      resolvedGitDir,
      ["cat-file", "-e", `${clean}^{commit}`],
      10_000,
    );
    if (existsRes.code === 0) {
      const refShort = clean.slice(0, 16);
      desiredRefByName.set(refShort, clean);
      await runLocalGitCacheCmd(
        resolvedGitDir,
        ["update-ref", `refs/ntn/active/${refShort}`, clean],
        10_000,
      );
    }
  }

  const activeRefsDir = nodePath.join(resolvedGitDir, "refs", "ntn", "active");
  for (const refName of await fsp.readdir(activeRefsDir).catch(() => [] as string[])) {
    if (refName.startsWith(".")) continue;
    if (!desiredRefByName.has(refName)) {
      await runLocalGitCacheCmd(
        resolvedGitDir,
        ["update-ref", "-d", `refs/ntn/active/${refName}`],
        10_000,
      );
    }
  }
  const packedRefsRes = await runLocalGitCacheCmd(
    resolvedGitDir,
    ["for-each-ref", "--format=%(refname:short)", "refs/ntn/active"],
    10_000,
  );
  if (packedRefsRes.code === 0 && packedRefsRes.stdout.trim()) {
    for (const line of packedRefsRes.stdout.split(/\r?\n/)) {
      const shortName = line.trim().replace(/^ntn\/active\//, "");
      if (shortName && !desiredRefByName.has(shortName)) {
        await runLocalGitCacheCmd(
          resolvedGitDir,
          ["update-ref", "-d", `refs/ntn/active/${shortName}`],
          10_000,
        );
      }
    }
  }

  for (const garbageFile of inspection.packGarbageFiles) {
    if (isStrictDescendantPath(garbageFile, resolvedGitDir)) {
      await removeContainedInternalCachePath(garbageFile, resolvedGitDir).catch(() => undefined);
    }
  }

  await runLocalGitCacheCmd(resolvedGitDir, ["gc", "--quiet", "--prune=14.days.ago"], 120_000);

  const bytesAfter = await measurePathBytes(resolvedGitDir);
  return {
    bytesBefore,
    bytesAfter,
    freedBytes: Math.max(0, bytesBefore - bytesAfter),
    compacted: true,
  };
}

export function formatLibrarySyncLockName(libraryId: string): string {
  return `sync-${normalizeUuid(libraryId).slice(0, 8)}`;
}

export const LIVE_PID_STAGE_MAX_AGE_MS = 2 * 3_600_000;

export async function inspectActiveDiskLocksReadOnly(
  locksRoot: string,
  nowMs: number,
): Promise<ReadonlyArray<string>> {
  const entries = await fsp.readdir(locksRoot, { withFileTypes: true }).catch(() => []);
  const active: string[] = [];
  for (const e of entries) {
    if (!e.isDirectory() || !e.name.endsWith(".lock")) continue;
    const lockDir = nodePath.join(locksRoot, e.name);
    const ownerFile = nodePath.join(lockDir, "owner.json");
    try {
      const raw = await fsp.readFile(ownerFile, "utf8");
      const owner = JSON.parse(raw) as {
        pid?: number;
        lockName?: string;
        acquiredAt?: string;
        acquiredAtMs?: number;
      };
      if (typeof owner.pid !== "number" || !isProcessAlive(owner.pid)) continue;
      const acquiredMs =
        typeof owner.acquiredAtMs === "number"
          ? owner.acquiredAtMs
          : typeof owner.acquiredAt === "string"
            ? Date.parse(owner.acquiredAt)
            : Number.NaN;
      if (Number.isFinite(acquiredMs) && nowMs - acquiredMs > STALE_LOCK_MAX_AGE_MS) continue;
      active.push(owner.lockName || e.name.slice(0, -".lock".length));
    } catch {
      const st = await fsp.lstat(lockDir).catch(() => null);
      if (st && nowMs - st.mtimeMs <= ORPHAN_LOCK_INIT_GRACE_MS) {
        active.push(e.name.slice(0, -".lock".length));
      }
    }
  }
  return active.sort();
}

export async function pruneExpiredRepoTrees(args: {
  readonly reposRoot: string;
  readonly activeRepoCommits: ReadonlyArray<{
    readonly repoUrl: string;
    readonly commitSha: string;
  }>;
  readonly nowMs: number;
  readonly repoTreeGraceMs?: number;
  readonly dryRun?: boolean;
}): Promise<string[]> {
  const graceMs = args.repoTreeGraceMs ?? 3_600_000;
  const dryRun = Boolean(args.dryRun);
  const protectedTreeKeys = new Set<string>();
  for (const rc of args.activeRepoCommits) {
    const repoUrl = rc.repoUrl.trim();
    const commitSha = rc.commitSha.trim();
    if (repoUrl && commitSha) {
      protectedTreeKeys.add(sha256Hex(`${repoUrl}@${commitSha}`).slice(0, 24));
    }
  }
  const pruned: string[] = [];
  const treesRoot = nodePath.join(args.reposRoot, "trees");
  for (const name of await fsp.readdir(treesRoot).catch(() => [] as string[])) {
    if (name.startsWith(".") || protectedTreeKeys.has(name)) continue;
    const full = nodePath.join(treesRoot, name);
    const st = await fsp.lstat(full).catch(() => null);
    if (!st || (!st.isDirectory() && !st.isSymbolicLink())) continue;
    if (args.nowMs - st.mtimeMs <= graceMs) continue;
    const targetToDelete = st.isSymbolicLink()
      ? nodePath.resolve(full)
      : await fsp.realpath(full).catch(() => nodePath.resolve(full));
    if (!dryRun) await removeContainedInternalCachePath(full, treesRoot);
    pruned.push(targetToDelete);
  }
  return pruned;
}

export async function removeInternalCachePath(absTargetPath: string): Promise<void> {
  const resolved = nodePath.resolve(absTargetPath);
  assertTestModeSafeTargetPath(resolved, "remove");
  try {
    await fsp.rm(resolved, { recursive: true, force: true });
  } catch (err: any) {
    if (err?.code === "EACCES" || err?.code === "EPERM" || err?.code === "ENOTEMPTY") {
      await unsealDirectoryTreeWritable(resolved);
      await fsp.rm(resolved, { recursive: true, force: true });
    } else {
      throw err;
    }
  }
}

export async function moveToSystemTrash(absTargetPath: string): Promise<void> {
  const resolved = nodePath.resolve(absTargetPath);
  assertTestModeSafeTargetPath(resolved, "trash");

  const sandboxTrash = process.env.NTN_SKILLS_TRASH_DIR?.trim();
  if (sandboxTrash) {
    assertTestModeSafeTargetPath(sandboxTrash, "trash-dest");
    await unsealDirectoryTreeWritable(resolved);
    const tmpBase = nodePath.resolve(os.tmpdir());
    const relFromTmp = nodePath.relative(tmpBase, resolved);
    const bucket =
      !relFromTmp.startsWith("..") && !nodePath.isAbsolute(relFromTmp)
        ? (relFromTmp.split(nodePath.sep)[0] ?? "_root")
        : "_ext";
    const targetBucketDir = nodePath.join(sandboxTrash, bucket);
    await fsp.mkdir(targetBucketDir, { recursive: true });
    const dest = nodePath.join(
      targetBucketDir,
      `${nodePath.basename(resolved)}.${Date.now()}-${randomUUID().slice(0, 8)}`,
    );
    try {
      await fsp.rename(resolved, dest);
    } catch (err: any) {
      if (err?.code === "EXDEV") {
        await fsp.cp(resolved, dest, { recursive: true, verbatimSymlinks: true });
        await removeInternalCachePath(resolved);
      } else {
        throw err;
      }
    }
    return;
  }

  const moveToXdgTrash = async (): Promise<void> => {
    const xdgData =
      readScopedOrProcessEnv("XDG_DATA_HOME") || nodePath.join(currentHomeDir(), ".local", "share");
    const trashFiles = nodePath.join(xdgData, "Trash", "files");
    assertTestModeSafeTargetPath(trashFiles, "xdg-trash-dest");
    await fsp.mkdir(trashFiles, { recursive: true });
    const dest = nodePath.join(
      trashFiles,
      `${nodePath.basename(resolved)}.${Date.now()}-${randomUUID().slice(0, 8)}`,
    );
    try {
      await fsp.rename(resolved, dest);
    } catch (err: any) {
      if (err?.code === "EXDEV") {
        await fsp.cp(resolved, dest, { recursive: true, verbatimSymlinks: true });
        await removeInternalCachePath(resolved);
      } else {
        throw err;
      }
    }
  };

  await unsealDirectoryTreeWritable(resolved);
  const isHeadlessDaemon =
    process.env.NTN_SKILLS_HEADLESS === "1" || Boolean(process.env.NTN_SKILLS_CALLER?.trim());
  if (process.platform === "darwin" && !isHeadlessDaemon) {
    const darwinTrashOk = await new Promise<boolean>((resolve) => {
      const child = spawn("/usr/bin/trash", [resolved], { stdio: ["ignore", "pipe", "pipe"] });
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          try {
            child.kill("SIGKILL");
          } catch {}
          resolve(false);
        }
      }, 4_000);
      timer.unref?.();
      child.on("error", () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(false);
        }
      });
      child.on("close", (code) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(code === 0);
        }
      });
    });
    if (darwinTrashOk) return;
  }

  // Headless macOS TCC-safe fallback & Linux / POSIX XDG Trash specification (zero permanent deletion!)
  await moveToXdgTrash();
}

export async function unsealDirectoryTreeWritable(targetPath: string): Promise<void> {
  const resolvedTarget = nodePath.resolve(targetPath);
  try {
    const st = await fsp.lstat(resolvedTarget);
    if (st.isSymbolicLink()) return;
    if (st.isFile()) {
      const exec = (st.mode & 0o111) !== 0;
      await fsp.chmod(resolvedTarget, exec ? 0o755 : 0o644).catch(() => undefined);
      return;
    }
    if (!st.isDirectory()) return;
    await fsp.chmod(resolvedTarget, 0o755);
    const entries = await fsp.readdir(resolvedTarget, { withFileTypes: true });
    if (entries.length > 0) {
      await Promise.all(
        entries.map((e) => unsealDirectoryTreeWritable(nodePath.join(resolvedTarget, e.name))),
      );
    }
  } catch {
    // ignore missing
  }
}

export async function atomicReplaceDirectorySymlink(
  targetDir: string,
  linkPath: string,
  options?: { readonly platform?: NodeJS.Platform },
): Promise<void> {
  const resolvedLinkPath = nodePath.resolve(linkPath);
  const parentDir = nodePath.dirname(resolvedLinkPath);
  assertTestModeSafeTargetPath(resolvedLinkPath, "symlink-dir");
  await fsp.mkdir(parentDir, { recursive: true });
  const platform = options?.platform ?? process.platform;
  const effectiveTarget = platform === "win32" ? nodePath.resolve(targetDir) : targetDir;
  const tmpLink = nodePath.join(
    parentDir,
    `.ntn-link-${nodePath.basename(resolvedLinkPath)}-${process.pid}-${randomUUID().slice(0, 8)}`,
  );
  const linkType = platform === "win32" ? "junction" : "dir";
  await fsp.symlink(effectiveTarget, tmpLink, linkType);
  try {
    if (platform === "win32") {
      const existingLst = await fsp.lstat(resolvedLinkPath).catch(() => null);
      if (existingLst?.isSymbolicLink()) {
        await fsp
          .unlink(resolvedLinkPath)
          .catch(() => fsp.rm(resolvedLinkPath, { recursive: true, force: true }));
      }
    }
    await fsp.rename(tmpLink, resolvedLinkPath);
  } catch (err) {
    await fsp
      .unlink(tmpLink)
      .catch(() => fsp.rm(tmpLink, { recursive: true, force: true }).catch(() => undefined));
    throw err;
  }
}

export async function sealDirectoryTreeReadOnly(dir: string): Promise<void> {
  const entries = await fsp.readdir(dir, { withFileTypes: true });
  for (const e of entries) {
    const full = nodePath.join(dir, e.name);
    if (e.isDirectory()) {
      await sealDirectoryTreeReadOnly(full);
    } else if (e.isFile()) {
      const st = await fsp.lstat(full);
      const exec = (st.mode & 0o111) !== 0;
      await fsp.chmod(full, exec ? 0o555 : 0o444);
    }
  }
  await fsp.chmod(dir, 0o555);
}

async function sealStagingChildrenReadOnly(stagingDir: string): Promise<void> {
  const entries = await fsp.readdir(stagingDir, { withFileTypes: true });
  for (const e of entries) {
    const full = nodePath.join(stagingDir, e.name);
    if (e.isDirectory()) {
      await sealDirectoryTreeReadOnly(full);
    } else if (e.isFile()) {
      const st = await fsp.lstat(full);
      const exec = (st.mode & 0o111) !== 0;
      await fsp.chmod(full, exec ? 0o555 : 0o444);
    }
  }
}

const STALE_LOCK_MAX_AGE_MS = 2 * 3_600_000;
const ORPHAN_LOCK_INIT_GRACE_MS = 15_000;

const HeldLibrarySyncLocksRef = Context.Reference<ReadonlySet<string>>(
  "@ntn-skills/core/HeldLibrarySyncLocks",
  { defaultValue: () => new Set<string>() },
);

export interface StorePackageExpectation {
  readonly requireSkillMd?: boolean;
  readonly expectedSubtreeDigest?: string | null;
  readonly requiredOverlayPaths?: ReadonlyArray<string>;
  readonly deletedOverlayPaths?: ReadonlyArray<string>;
  readonly exactFiles?: ReadonlyArray<{
    readonly path: string;
    readonly sha256: string;
    readonly size: number;
    readonly executable: boolean;
  }>;
}

interface StoreManifestFileEntry {
  readonly path: string;
  readonly size: number;
  readonly sha256: string;
  readonly executable: boolean;
}

function normalizePackageRelPath(rawPath: string): string | null {
  const normalized = rawPath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!normalized || normalized === ".ntn-manifest.json") return null;
  const parts = normalized.split("/");
  if (parts.some((seg) => seg.length === 0 || seg === "." || seg === "..")) {
    return null;
  }
  return parts.join("/");
}

function computePackageTreeSha256(
  files: ReadonlyArray<{
    readonly path: string;
    readonly size?: number;
    readonly sha256: string;
    readonly executable?: boolean;
  }>,
): string {
  const canonical = [...files]
    .sort((a, b) => a.path.localeCompare(b.path))
    .map(
      (f) =>
        `${f.path}\t${f.executable ? "1" : "0"}\t${typeof f.size === "number" ? f.size : -1}\t${f.sha256}`,
    )
    .join("\n");
  return sha256Hex(canonical);
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code === "EPERM";
  }
}

export async function atomicWriteJson(
  filePath: string,
  data: unknown,
  options?: { readonly mode?: number },
): Promise<void> {
  assertTestModeSafeTargetPath(filePath, "write-json");
  const dir = nodePath.dirname(filePath);
  await fsp.mkdir(dir, { recursive: true });
  const tmpPath = nodePath.join(
    dir,
    `.${nodePath.basename(filePath)}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`,
  );
  const payload = `${JSON.stringify(data, null, 2)}\n`;
  await fsp.writeFile(
    tmpPath,
    payload,
    options?.mode !== undefined ? { encoding: "utf8", mode: options.mode } : "utf8",
  );
  if (options?.mode !== undefined && process.platform !== "win32") {
    await fsp.chmod(tmpPath, options.mode);
  }
  await fsp.rename(tmpPath, filePath);
}

export interface StoreService {
  readonly paths: StorePaths;
  readonly readConfig: () => Effect.Effect<ConfigFile, ConfigError>;
  readonly writeConfig: (config: ConfigFile) => Effect.Effect<void, StoreError | ConflictError>;
  readonly readCatalog: () => Effect.Effect<CatalogDocument, StoreError>;
  readonly writeCatalog: (catalog: CatalogDocument) => Effect.Effect<void, StoreError>;
  readonly withExclusiveLock: <A, E, R>(
    lockName: string,
    effect: Effect.Effect<A, E, R>,
    timeoutMs?: number,
  ) => Effect.Effect<A, E | StoreError, R>;
  readonly withLibrarySyncLock: <A, E, R>(
    libraryId: string,
    effect: Effect.Effect<A, E, R>,
    timeoutMs?: number,
  ) => Effect.Effect<A, E | StoreError, R>;
  readonly tryWithLibrarySyncLock: <A, E, R>(
    libraryId: string,
    effect: Effect.Effect<A, E, R>,
    waitMs?: number,
  ) => Effect.Effect<
    { readonly acquired: true; readonly value: A } | { readonly acquired: false },
    E | StoreError,
    R
  >;
  readonly getStoreSkillDir: (libraryId: string, skillId: string, effectiveRev: string) => string;
  readonly hasVerifiedStorePackage: (
    libraryId: string,
    skillId: string,
    effectiveRev: string,
    expectation?: StorePackageExpectation,
  ) => Effect.Effect<boolean, StoreError>;
  readonly publishImmutablePackage: (args: {
    readonly libraryId: string;
    readonly skillId: string;
    readonly effectiveRev: string;
    readonly files: ReadonlyArray<MaterializedFile>;
    readonly baseSubtreeDigest?: string | null;
  }) => Effect.Effect<string, StoreError>;
  readonly getCachedAsset: (sha256: string) => Effect.Effect<Uint8Array | null, StoreError>;
  readonly putCachedAsset: (sha256: string, bytes: Uint8Array) => Effect.Effect<string, StoreError>;
  readonly pruneStore: (args: {
    readonly protectedDirs: ReadonlySet<string>;
    readonly activeRepoCommits?: ReadonlyArray<{
      readonly repoUrl: string;
      readonly commitSha: string;
    }>;
    readonly nowMs?: number;
    readonly minKeepVersions?: number;
    readonly retentionDays?: number;
    readonly repoTreeGraceMs?: number;
    readonly repoSubtreeRetentionDays?: number;
    readonly repoGitRetentionDays?: number;
    readonly dryRun?: boolean;
  }) => Effect.Effect<ReadonlyArray<string>, StoreError>;
}

export class StorePort extends Context.Service<StorePort, StoreService>()(
  "@ntn-skills/core/StorePort",
) {}

export function makeStoreService(overrides?: {
  readonly homeDir?: string;
  readonly configPath?: string;
}): StoreService {
  const paths = resolveStorePaths(overrides);

  const emptyCatalog = (): CatalogDocument => ({
    version: 2,
    updatedAt: new Date(0).toISOString(),
    libraries: {},
    entries: [],
  });

  const getStoreSkillDir = (libraryId: string, skillId: string, effectiveRev: string): string =>
    nodePath.join(paths.storeRoot, libShortHash(libraryId), normalizeUuid(skillId), effectiveRev);

  const librarySyncLockName = (libraryId: string): string => formatLibrarySyncLockName(libraryId);

  interface AcquiredLockHandle {
    readonly lockDir: string;
    readonly nonce: string;
  }

  const tryAcquireDiskLock = (
    lockName: string,
    timeoutMs: number,
  ): Effect.Effect<AcquiredLockHandle | null, StoreError> =>
    Effect.gen(function* () {
      yield* Effect.tryPromise({
        try: async () => {
          assertTestModeSafeTargetPath(paths.locksRoot, "lock");
          await fsp.mkdir(paths.locksRoot, { recursive: true });
        },
        catch: (err) => new StoreError({ path: paths.locksRoot, message: String(err) }),
      });
      const lockDir = nodePath.join(paths.locksRoot, `${lockName}.lock`);
      const ownerFile = nodePath.join(lockDir, "owner.json");
      const startedMs = yield* Clock.currentTimeMillis;
      const deadline = startedMs + Math.max(0, timeoutMs);
      let delay = 25;

      while (true) {
        const nowMs = yield* Clock.currentTimeMillis;
        const nonce = randomUUID();
        const attempt = yield* Effect.tryPromise({
          try: async (): Promise<"acquired" | "contended" | "recovered_stale"> => {
            try {
              await fsp.mkdir(lockDir);
              try {
                const tmpOwner = nodePath.join(lockDir, `.owner.${nonce}.tmp`);
                await fsp.writeFile(
                  tmpOwner,
                  JSON.stringify({
                    pid: process.pid,
                    nonce,
                    lockName,
                    acquiredAt: new Date(nowMs).toISOString(),
                    acquiredAtMs: nowMs,
                  }),
                  "utf8",
                );
                await fsp.rename(tmpOwner, ownerFile);
              } catch (writeErr) {
                await removeInternalCachePath(lockDir).catch(() => undefined);
                throw writeErr;
              }
              return "acquired";
            } catch (err: any) {
              if (err?.code !== "EEXIST") throw err;
              let isStale = false;
              try {
                const raw = await fsp.readFile(ownerFile, "utf8");
                const owner = JSON.parse(raw) as {
                  pid?: number;
                  acquiredAt?: string;
                  acquiredAtMs?: number;
                };
                if (typeof owner.pid === "number" && !isProcessAlive(owner.pid)) {
                  isStale = true;
                } else {
                  const acquiredMs =
                    typeof owner.acquiredAtMs === "number"
                      ? owner.acquiredAtMs
                      : typeof owner.acquiredAt === "string"
                        ? Date.parse(owner.acquiredAt)
                        : Number.NaN;
                  if (Number.isFinite(acquiredMs) && nowMs - acquiredMs > STALE_LOCK_MAX_AGE_MS) {
                    isStale = true;
                  }
                }
              } catch {
                const dirSt = await fsp.stat(lockDir).catch(() => null);
                if (dirSt && Date.now() - dirSt.mtimeMs > ORPHAN_LOCK_INIT_GRACE_MS) {
                  isStale = true;
                }
              }
              if (isStale) {
                const staleTmp = `${lockDir}.stale.${process.pid}.${randomUUID().slice(0, 6)}`;
                const renamed = await fsp
                  .rename(lockDir, staleTmp)
                  .then(() => true)
                  .catch(() => false);
                if (renamed) {
                  await removeInternalCachePath(staleTmp).catch(() => undefined);
                }
                return "recovered_stale";
              }
              return "contended";
            }
          },
          catch: (err) => new StoreError({ path: paths.locksRoot, message: String(err) }),
        });

        if (attempt === "acquired") return { lockDir, nonce };
        if (attempt === "recovered_stale") continue;

        const afterCheckMs = yield* Clock.currentTimeMillis;
        if (afterCheckMs >= deadline) {
          return null;
        }
        const remainingMs = Math.max(1, deadline - afterCheckMs);
        yield* Effect.sleep(Duration.millis(Math.min(delay, remainingMs)));
        delay = Math.min(250, Math.floor(delay * 1.5));
      }
    });

  const releaseDiskLock = (handle: AcquiredLockHandle): Effect.Effect<void, never> =>
    Effect.promise(async () => {
      try {
        const ownerFile = nodePath.join(handle.lockDir, "owner.json");
        const raw = await fsp.readFile(ownerFile, "utf8").catch(() => null);
        if (raw !== null) {
          try {
            const parsed = JSON.parse(raw) as { nonce?: string };
            if (parsed.nonce && parsed.nonce !== handle.nonce) {
              return;
            }
          } catch {
            // proceed with cleanup if unreadable
          }
          await fsp.unlink(ownerFile).catch(() => undefined);
        }
        await fsp.rmdir(handle.lockDir).catch(() => undefined);
      } catch {
        // ignore cleanup error
      }
    });

  const withExclusiveLockImpl = <A, E, R>(
    lockName: string,
    effect: Effect.Effect<A, E, R>,
    timeoutMs = 30_000,
  ): Effect.Effect<A, E | StoreError, R> =>
    Effect.acquireUseRelease(
      Effect.gen(function* () {
        const handle = yield* tryAcquireDiskLock(lockName, timeoutMs);
        if (!handle) {
          const lockDir = nodePath.join(paths.locksRoot, `${lockName}.lock`);
          return yield* Effect.fail(
            new StoreError({
              path: paths.locksRoot,
              message: `Timed out waiting ${timeoutMs}ms for lock '${lockName}' at ${lockDir}`,
            }),
          );
        }
        return handle;
      }),
      () => effect,
      releaseDiskLock,
    );

  return {
    paths,

    readConfig: () =>
      Effect.tryPromise({
        try: async () => {
          const raw = await fsp.readFile(paths.configPath, "utf8");
          const parsed = JSON.parse(raw);
          return Schema.decodeUnknownSync(ConfigFileSchema)(parsed);
        },
        catch: (err: any) =>
          new ConfigError({
            path: paths.configPath,
            message:
              err?.code === "ENOENT"
                ? `Config not found at ${paths.configPath}. Run 'ntn-skills init --root <page-id>' first.`
                : `Invalid config at ${paths.configPath}: ${String(err)}`,
          }),
      }),

    writeConfig: (config) =>
      Effect.tryPromise({
        try: () => atomicWriteJson(paths.configPath, config, { mode: 0o600 }),
        catch: (err) =>
          err instanceof ConflictError
            ? err
            : new StoreError({
                path: paths.configPath,
                message: `Failed writing config: ${String(err)}`,
              }),
      }),

    readCatalog: () =>
      Effect.tryPromise({
        try: async () => {
          try {
            const raw = await fsp.readFile(paths.catalogPath, "utf8");
            return Schema.decodeUnknownSync(CatalogDocumentSchema)(JSON.parse(raw));
          } catch (err: any) {
            if (err?.code === "ENOENT" || String(err).includes("SchemaError")) {
              return emptyCatalog();
            }
            throw err;
          }
        },
        catch: (err) =>
          new StoreError({
            path: paths.catalogPath,
            message: `Failed reading catalog: ${String(err)}`,
          }),
      }),

    writeCatalog: (catalog) =>
      Effect.tryPromise({
        try: () => atomicWriteJson(paths.catalogPath, catalog),
        catch: (err) =>
          new StoreError({
            path: paths.catalogPath,
            message: `Failed writing catalog: ${String(err)}`,
          }),
      }),

    withExclusiveLock: (lockName, effect, timeoutMs = 30_000) =>
      withExclusiveLockImpl(lockName, effect, timeoutMs),

    withLibrarySyncLock: (libraryId, effect, timeoutMs = 30_000) =>
      Effect.gen(function* () {
        const lockName = librarySyncLockName(libraryId);
        const lockKey = nodePath.resolve(paths.locksRoot, `${lockName}.lock`);
        const held = yield* HeldLibrarySyncLocksRef;
        if (held.has(lockKey)) {
          return yield* effect;
        }
        const nextHeld = new Set(held);
        nextHeld.add(lockKey);
        return yield* withExclusiveLockImpl(
          lockName,
          effect.pipe(Effect.provideService(HeldLibrarySyncLocksRef, nextHeld)),
          timeoutMs,
        );
      }),

    tryWithLibrarySyncLock: <A, E, R>(
      libraryId: string,
      effect: Effect.Effect<A, E, R>,
      waitMs = 750,
    ) =>
      Effect.gen(function* () {
        type Outcome =
          | { readonly acquired: true; readonly value: A }
          | { readonly acquired: false };
        const lockName = librarySyncLockName(libraryId);
        const lockKey = nodePath.resolve(paths.locksRoot, `${lockName}.lock`);
        const held = yield* HeldLibrarySyncLocksRef;
        if (held.has(lockKey)) {
          const value = yield* effect;
          return { acquired: true, value } as Outcome;
        }
        const nextHeld = new Set(held);
        nextHeld.add(lockKey);
        return yield* Effect.acquireUseRelease(
          tryAcquireDiskLock(lockName, waitMs),
          (handle): Effect.Effect<Outcome, E, R> =>
            handle
              ? effect.pipe(
                  Effect.provideService(HeldLibrarySyncLocksRef, nextHeld),
                  Effect.map((value): Outcome => ({ acquired: true, value })),
                )
              : Effect.succeed({ acquired: false } as Outcome),
          (handle) => (handle ? releaseDiskLock(handle) : Effect.void),
        );
      }),

    getStoreSkillDir,

    hasVerifiedStorePackage: (libraryId, skillId, effectiveRev, expectation) =>
      Effect.tryPromise({
        try: () =>
          verifyStorePackageDir(
            getStoreSkillDir(libraryId, skillId, effectiveRev),
            effectiveRev,
            expectation,
          ),
        catch: (err) => new StoreError({ message: String(err) }),
      }),

    publishImmutablePackage: ({ libraryId, skillId, effectiveRev, files, baseSubtreeDigest }) =>
      Effect.gen(function* () {
        const publishedMs = yield* Clock.currentTimeMillis;
        return yield* Effect.tryPromise({
          try: async () => {
            const targetDir = getStoreSkillDir(libraryId, skillId, effectiveRev);
            assertTestModeSafeTargetPath(targetDir, "publish-store-package");

            const seenRelPaths = new Set<string>();
            const preparedFiles: Array<{
              readonly path: string;
              readonly bytes: Uint8Array;
              readonly size: number;
              readonly sha256: string;
              readonly executable: boolean;
            }> = [];
            for (const f of files) {
              const cleanRel = normalizePackageRelPath(f.path);
              if (!cleanRel) {
                throw new Error(`Unsafe relative path in skill package: ${f.path}`);
              }
              if (seenRelPaths.has(cleanRel)) {
                throw new Error(`Duplicate relative path in skill package: ${cleanRel}`);
              }
              seenRelPaths.add(cleanRel);
              preparedFiles.push({
                path: cleanRel,
                bytes: f.bytes,
                size: f.bytes.byteLength,
                sha256: sha256Hex(f.bytes),
                executable: Boolean(f.executable),
              });
            }
            if (preparedFiles.length === 0) {
              throw new Error(`Refusing to publish empty store package for ${effectiveRev}`);
            }
            preparedFiles.sort((a, b) => a.path.localeCompare(b.path));

            const exactExpectation: StorePackageExpectation = {
              ...(baseSubtreeDigest !== undefined
                ? { expectedSubtreeDigest: baseSubtreeDigest }
                : {}),
              exactFiles: preparedFiles.map((pf) => ({
                path: pf.path,
                sha256: pf.sha256,
                size: pf.size,
                executable: pf.executable,
              })),
            };

            if (await verifyStorePackageDir(targetDir, effectiveRev, exactExpectation)) {
              return await fsp.realpath(targetDir);
            }

            const parentDir = nodePath.dirname(targetDir);
            assertTestModeSafeTargetPath(parentDir, "stage-store-package");
            await fsp.mkdir(parentDir, { recursive: true });

            const stageNonce = randomUUID().slice(0, 8);
            const stagingDir = `${targetDir}.tmp-${process.pid}-${stageNonce}`;
            await fsp.mkdir(stagingDir, { recursive: true });

            try {
              const manifestFiles: StoreManifestFileEntry[] = [];
              for (const pf of preparedFiles) {
                const dest = nodePath.join(stagingDir, pf.path);
                await fsp.mkdir(nodePath.dirname(dest), { recursive: true });
                await fsp.writeFile(dest, pf.bytes);
                await fsp.chmod(dest, pf.executable ? 0o555 : 0o444);
                manifestFiles.push({
                  path: pf.path,
                  size: pf.size,
                  sha256: pf.sha256,
                  executable: pf.executable,
                });
              }

              const treeSha256 = computePackageTreeSha256(manifestFiles);
              const manifestPath = nodePath.join(stagingDir, ".ntn-manifest.json");
              await fsp.writeFile(
                manifestPath,
                `${JSON.stringify(
                  {
                    schemaVersion: 2,
                    effectiveRev,
                    publishedAt: new Date(publishedMs).toISOString(),
                    treeSha256,
                    ...(baseSubtreeDigest !== undefined ? { baseSubtreeDigest } : {}),
                    files: manifestFiles,
                  },
                  null,
                  2,
                )}\n`,
                "utf8",
              );
              await fsp.chmod(manifestPath, 0o444);
              await sealStagingChildrenReadOnly(stagingDir);

              const stagedValid = await verifyStorePackageDir(
                stagingDir,
                effectiveRev,
                exactExpectation,
                { allowUnsealedRoot: true },
              );
              if (!stagedValid) {
                throw new Error(
                  `Staged store package failed self-verification before publish (${stagingDir})`,
                );
              }

              try {
                await fsp.rename(stagingDir, targetDir);
              } catch (err: any) {
                const code = err?.code;
                if (
                  code === "EEXIST" ||
                  code === "ENOTEMPTY" ||
                  code === "EACCES" ||
                  code === "EPERM"
                ) {
                  if (await verifyStorePackageDir(targetDir, effectiveRev, exactExpectation)) {
                    await removeInternalCachePath(stagingDir);
                    return await fsp.realpath(targetDir);
                  }
                  // Partial/corrupted pre-existing internal store package: rotate aside and atomically replace
                  if (
                    await fsp
                      .lstat(targetDir)
                      .then(() => true)
                      .catch(() => false)
                  ) {
                    const brokenDir = `${targetDir}.broken-${process.pid}-${randomUUID().slice(0, 8)}`;
                    await fsp.chmod(targetDir, 0o755).catch(() => undefined);
                    await fsp.rename(targetDir, brokenDir);
                    try {
                      await fsp.rename(stagingDir, targetDir);
                    } finally {
                      await removeInternalCachePath(brokenDir).catch(() => undefined);
                    }
                  } else {
                    throw err;
                  }
                } else {
                  throw err;
                }
              }

              if (process.platform !== "win32") {
                await fsp.chmod(targetDir, 0o555);
              }
              return await fsp.realpath(targetDir);
            } catch (err) {
              await removeInternalCachePath(stagingDir).catch(() => undefined);
              throw err;
            }
          },
          catch: (err) =>
            new StoreError({ message: `Failed publishing store package: ${String(err)}` }),
        });
      }),

    getCachedAsset: (sha256) =>
      Effect.tryPromise({
        try: async () => {
          const p = nodePath.join(paths.assetsRoot, sha256.toLowerCase());
          try {
            const bytes = await fsp.readFile(p);
            if (sha256Hex(bytes) === sha256.toLowerCase()) return new Uint8Array(bytes);
            await removeInternalCachePath(p).catch(() => undefined);
            return null;
          } catch {
            return null;
          }
        },
        catch: (err) => new StoreError({ message: String(err) }),
      }),

    putCachedAsset: (sha256, bytes) =>
      Effect.tryPromise({
        try: async () => {
          assertTestModeSafeTargetPath(paths.assetsRoot, "put-cached-asset");
          const norm = sha256.toLowerCase();
          const actual = sha256Hex(bytes);
          if (actual !== norm) {
            throw new Error(`Asset SHA256 mismatch: expected ${norm}, got ${actual}`);
          }
          await fsp.mkdir(paths.assetsRoot, { recursive: true });
          const dest = nodePath.join(paths.assetsRoot, norm);
          try {
            const existing = await fsp.readFile(dest);
            if (sha256Hex(existing) === norm) {
              return dest;
            }
            await fsp.chmod(dest, 0o644).catch(() => undefined);
            await fsp.rm(dest, { force: true }).catch(() => undefined);
          } catch {
            // dest does not exist yet
          }
          const tmp = nodePath.join(
            paths.assetsRoot,
            `.${norm}.${process.pid}.${randomUUID().slice(0, 6)}.tmp`,
          );
          try {
            await fsp.writeFile(tmp, bytes);
            await fsp.chmod(tmp, 0o444);
            try {
              await fsp.rename(tmp, dest);
            } catch (err: any) {
              if (err?.code === "EPERM" || err?.code === "EACCES" || err?.code === "EEXIST") {
                const raced = await fsp.readFile(dest).catch(() => null);
                if (raced && sha256Hex(raced) === norm) {
                  await fsp.chmod(tmp, 0o644).catch(() => undefined);
                  await fsp.rm(tmp, { force: true }).catch(() => undefined);
                  return dest;
                }
                await fsp.chmod(dest, 0o644).catch(() => undefined);
                await fsp.rm(dest, { force: true }).catch(() => undefined);
                await fsp.rename(tmp, dest);
              } else {
                throw err;
              }
            }
            return dest;
          } catch (err) {
            await fsp.chmod(tmp, 0o644).catch(() => undefined);
            await fsp.rm(tmp, { force: true }).catch(() => undefined);
            throw err;
          }
        },
        catch: (err) => new StoreError({ message: String(err) }),
      }),

    pruneStore: ({
      protectedDirs,
      activeRepoCommits,
      nowMs: explicitNowMs,
      minKeepVersions = 0,
      retentionDays = 1,
      repoTreeGraceMs = 3_600_000,
      repoSubtreeRetentionDays = 1 / 24,
      repoGitRetentionDays = 1,
      dryRun = false,
    }) =>
      Effect.gen(function* () {
        const nowMs = explicitNowMs ?? (yield* Clock.currentTimeMillis);
        return yield* Effect.tryPromise({
          try: async () => {
            assertTestModeSafeTargetPath(paths.storeRoot, "prune-store");
            const pruned: string[] = [];
            const normalizedProtected = new Set<string>();
            for (const d of protectedDirs) {
              normalizedProtected.add(nodePath.resolve(d));
              const real = await fsp.realpath(d).catch(() => null);
              if (real) normalizedProtected.add(real);
            }

            // Protect in-flight snapshots leased by active `ntn-skills run` child processes,
            // and reap stale lease markers left behind by dead PIDs (e.g., after SIGKILL).
            const activeRunsRoot = nodePath.join(paths.locksRoot, "active-runs");
            for (const leaseName of await fsp.readdir(activeRunsRoot).catch(() => [] as string[])) {
              if (!leaseName.endsWith(".json")) continue;
              const leasePath = nodePath.join(activeRunsRoot, leaseName);
              try {
                const rawLease = JSON.parse(await fsp.readFile(leasePath, "utf8")) as {
                  readonly pid?: unknown;
                  readonly dirs?: unknown;
                };
                const holderPid = typeof rawLease.pid === "number" ? rawLease.pid : Number.NaN;
                if (Number.isInteger(holderPid) && holderPid > 0 && isProcessAlive(holderPid)) {
                  if (Array.isArray(rawLease.dirs)) {
                    for (const d of rawLease.dirs) {
                      if (typeof d === "string" && d.trim()) {
                        normalizedProtected.add(nodePath.resolve(d));
                        const real = await fsp.realpath(d).catch(() => null);
                        if (real) normalizedProtected.add(real);
                      }
                    }
                  }
                } else if (!dryRun) {
                  await removeContainedInternalCachePath(leasePath, activeRunsRoot).catch(
                    () => undefined,
                  );
                }
              } catch {
                if (!dryRun) {
                  await removeContainedInternalCachePath(leasePath, activeRunsRoot).catch(
                    () => undefined,
                  );
                }
              }
            }

            const retentionMs = retentionDays * 86_400_000;
            const livePidStageGraceMs = Math.max(repoTreeGraceMs, STALE_LOCK_MAX_AGE_MS);
            const legacyStagingRoot = nodePath.join(paths.storeRoot, ".staging");
            for (const stgName of await fsp
              .readdir(legacyStagingRoot)
              .catch(() => [] as string[])) {
              const fullStg = nodePath.join(legacyStagingRoot, stgName);
              const stStg = await fsp.lstat(fullStg).catch(() => null);
              if (!stStg) continue;
              const pidMatch = stgName.match(/^pkg-(\d+)-/);
              if (pidMatch) {
                if (
                  isProcessAlive(Number(pidMatch[1])) &&
                  nowMs - stStg.mtimeMs <= livePidStageGraceMs
                ) {
                  continue;
                }
              } else if (nowMs - stStg.mtimeMs <= repoTreeGraceMs) {
                continue;
              }
              const realStg = await fsp.realpath(fullStg).catch(() => nodePath.resolve(fullStg));
              if (!dryRun) await removeContainedInternalCachePath(fullStg, legacyStagingRoot);
              pruned.push(realStg);
            }

            const libs = await fsp.readdir(paths.storeRoot).catch(() => [] as string[]);

            for (const lib8 of libs) {
              if (lib8.startsWith(".")) continue;
              const libDir = nodePath.join(paths.storeRoot, lib8);
              const stLib = await fsp.lstat(libDir).catch(() => null);
              if (!stLib?.isDirectory() || stLib.isSymbolicLink()) continue;

              const skillIds = await fsp.readdir(libDir).catch(() => [] as string[]);
              for (const sid of skillIds) {
                if (sid.startsWith(".")) continue;
                const skillDir = nodePath.join(libDir, sid);
                const stSkill = await fsp.lstat(skillDir).catch(() => null);
                if (!stSkill?.isDirectory() || stSkill.isSymbolicLink()) continue;
                const revs = await fsp.readdir(skillDir).catch(() => [] as string[]);
                const versionInfos: Array<{ dir: string; realDir: string; publishedMs: number }> =
                  [];

                for (const rev of revs) {
                  if (rev.startsWith(".")) continue;
                  const revDir = nodePath.join(skillDir, rev);
                  const st = await fsp.lstat(revDir).catch(() => null);
                  if (!st?.isDirectory()) continue;
                  const stageMatch = rev.match(STORE_STAGE_DIR_RE);
                  if (stageMatch) {
                    const stagePid = Number(stageMatch[1]);
                    const holderDead = !isProcessAlive(stagePid);
                    if (holderDead || nowMs - st.mtimeMs > livePidStageGraceMs) {
                      const realStage = await fsp
                        .realpath(revDir)
                        .catch(() => nodePath.resolve(revDir));
                      if (!dryRun) await removeContainedInternalCachePath(revDir, paths.storeRoot);
                      pruned.push(realStage);
                    }
                    continue;
                  }
                  let publishedMs = st.mtimeMs;
                  try {
                    const m = JSON.parse(
                      await fsp.readFile(nodePath.join(revDir, ".ntn-manifest.json"), "utf8"),
                    );
                    if (m.publishedAt) {
                      const parsed = Date.parse(m.publishedAt);
                      if (!Number.isNaN(parsed)) publishedMs = parsed;
                    }
                  } catch {
                    // fallback to mtimeMs
                  }
                  const realDir = await fsp.realpath(revDir).catch(() => nodePath.resolve(revDir));
                  versionInfos.push({ dir: nodePath.resolve(revDir), realDir, publishedMs });
                }

                // Sort newest first; always keep top `minKeepVersions` AND anything within `retentionDays` AND any protected export/catalog dir
                versionInfos.sort((a, b) => b.publishedMs - a.publishedMs);
                for (let idx = 0; idx < versionInfos.length; idx++) {
                  const v = versionInfos[idx]!;
                  if (idx < minKeepVersions) continue;
                  if (nowMs - v.publishedMs <= retentionMs) continue;
                  if (normalizedProtected.has(v.dir) || normalizedProtected.has(v.realDir))
                    continue;

                  if (!dryRun) await removeContainedInternalCachePath(v.dir, paths.storeRoot);
                  pruned.push(v.realDir);
                }
                if (!dryRun) {
                  const remaining = await fsp.readdir(skillDir).catch(() => null);
                  if (remaining && remaining.length === 0) {
                    await removeContainedInternalCachePath(skillDir, paths.storeRoot).catch(
                      () => undefined,
                    );
                  }
                }
              }
            }

            // Bounded GC for upstream repo caches (trees / subtrees / git / stale .tmp) when activeRepoCommits is provided
            if (activeRepoCommits !== undefined) {
              const protectedTreeKeys = new Set<string>();
              const protectedSubtreePrefixes = new Set<string>();
              const protectedGitKeys = new Set<string>();
              for (const rc of activeRepoCommits) {
                const repoUrl = rc.repoUrl.trim();
                const commitSha = rc.commitSha.trim();
                if (!repoUrl) continue;
                protectedGitKeys.add(repoGitCacheKey(repoUrl));
                protectedGitKeys.add(sha256Hex(repoUrl).slice(0, 20));
                if (commitSha) {
                  protectedTreeKeys.add(sha256Hex(`${repoUrl}@${commitSha}`).slice(0, 24));
                  protectedSubtreePrefixes.add(
                    `${sha256Hex(repoUrl).slice(0, 12)}-${commitSha.slice(0, 16)}-`,
                  );
                }
              }

              const prunedTrees = await pruneExpiredRepoTrees({
                reposRoot: paths.reposRoot,
                activeRepoCommits,
                nowMs,
                repoTreeGraceMs,
                dryRun,
              });
              pruned.push(...prunedTrees);

              const subtreesRoot = nodePath.join(paths.reposRoot, "subtrees");
              const subRetMs = repoSubtreeRetentionDays * 86_400_000;
              for (const name of await fsp.readdir(subtreesRoot).catch(() => [] as string[])) {
                if (name.startsWith(".")) continue;
                let isProtected = false;
                for (const pref of protectedSubtreePrefixes) {
                  if (name.startsWith(pref)) {
                    isProtected = true;
                    break;
                  }
                }
                if (isProtected) continue;
                const full = nodePath.join(subtreesRoot, name);
                const st = await fsp.lstat(full).catch(() => null);
                if (!st?.isDirectory()) continue;
                if (nowMs - st.mtimeMs <= subRetMs) continue;
                const real = await fsp.realpath(full).catch(() => nodePath.resolve(full));
                if (!dryRun) await removeContainedInternalCachePath(full, subtreesRoot);
                pruned.push(real);
              }

              const gitRoot = nodePath.join(paths.reposRoot, "git");
              const gitRetMs = repoGitRetentionDays * 86_400_000;
              for (const name of await fsp.readdir(gitRoot).catch(() => [] as string[])) {
                if (name.startsWith(".") || protectedGitKeys.has(name)) continue;
                const full = nodePath.join(gitRoot, name);
                const st = await fsp.lstat(full).catch(() => null);
                if (!st?.isDirectory()) continue;
                if (nowMs - st.mtimeMs <= gitRetMs) continue;
                const real = await fsp.realpath(full).catch(() => nodePath.resolve(full));
                if (!dryRun) await removeContainedInternalCachePath(full, gitRoot);
                pruned.push(real);
              }

              const tmpRoot = nodePath.join(paths.reposRoot, ".tmp");
              for (const name of await fsp.readdir(tmpRoot).catch(() => [] as string[])) {
                const full = nodePath.join(tmpRoot, name);
                const st = await fsp.lstat(full).catch(() => null);
                if (!st) continue;
                const pidMatch = name.match(DEAD_PROC_TMP_RE);
                if (pidMatch) {
                  if (
                    isProcessAlive(Number(pidMatch[1])) &&
                    nowMs - st.mtimeMs <= livePidStageGraceMs
                  ) {
                    continue;
                  }
                } else if (nowMs - st.mtimeMs <= repoTreeGraceMs) {
                  continue;
                }
                const real = await fsp.realpath(full).catch(() => nodePath.resolve(full));
                if (!dryRun) await removeContainedInternalCachePath(full, tmpRoot);
                pruned.push(real);
              }
            }

            return pruned;
          },
          catch: (err) => new StoreError({ message: `Store prune failed: ${String(err)}` }),
        });
      }),
  };
}

async function verifyStorePackageDir(
  dir: string,
  effectiveRev: string,
  expectation?: StorePackageExpectation,
  options?: { readonly allowUnsealedRoot?: boolean },
): Promise<boolean> {
  try {
    const enforcePosixSeal = process.platform !== "win32";
    const rootSt = await fsp.lstat(dir).catch(() => null);
    if (!rootSt || !rootSt.isDirectory() || rootSt.isSymbolicLink()) return false;
    if (enforcePosixSeal && !options?.allowUnsealedRoot && (rootSt.mode & 0o222) !== 0) {
      return false;
    }

    const manifestPath = nodePath.join(dir, ".ntn-manifest.json");
    const manSt = await fsp.lstat(manifestPath).catch(() => null);
    if (!manSt || !manSt.isFile() || manSt.isSymbolicLink()) return false;
    if (enforcePosixSeal && (manSt.mode & 0o222) !== 0) return false;

    const raw = await fsp.readFile(manifestPath, "utf8");
    const manifest = JSON.parse(raw) as {
      schemaVersion?: number;
      effectiveRev: string;
      treeSha256?: string;
      baseSubtreeDigest?: string | null;
      files: Array<{
        path: string;
        size?: number;
        sha256: string;
        executable?: boolean;
      }>;
    };
    if (manifest.effectiveRev !== effectiveRev) return false;
    if (!Array.isArray(manifest.files) || manifest.files.length === 0) return false;

    const manifestByPath = new Map<
      string,
      { readonly sha256: string; readonly size?: number; readonly executable?: boolean }
    >();
    for (const f of manifest.files) {
      if (!f || typeof f.path !== "string" || typeof f.sha256 !== "string") return false;
      const cleanPath = normalizePackageRelPath(f.path);
      if (!cleanPath || cleanPath !== f.path || manifestByPath.has(cleanPath)) return false;
      manifestByPath.set(cleanPath, {
        sha256: f.sha256,
        ...(typeof f.size === "number" ? { size: f.size } : {}),
        ...(typeof f.executable === "boolean" ? { executable: f.executable } : {}),
      });
    }

    if (typeof manifest.treeSha256 === "string") {
      if (computePackageTreeSha256(manifest.files) !== manifest.treeSha256) return false;
    }

    if (expectation) {
      if (expectation.requireSkillMd && !manifestByPath.has("SKILL.md")) return false;
      if (expectation.expectedSubtreeDigest !== undefined) {
        const expectedSub = expectation.expectedSubtreeDigest;
        const actualSub = manifest.baseSubtreeDigest ?? null;
        if (expectedSub !== null && actualSub !== expectedSub) {
          return false;
        }
        if (
          expectedSub === null &&
          manifest.baseSubtreeDigest !== undefined &&
          manifest.baseSubtreeDigest !== null
        ) {
          return false;
        }
      }
      if (expectation.requiredOverlayPaths) {
        for (const reqPath of expectation.requiredOverlayPaths) {
          const normReq = normalizePackageRelPath(reqPath);
          if (!normReq || !manifestByPath.has(normReq)) return false;
        }
      }
      if (expectation.deletedOverlayPaths) {
        for (const delPath of expectation.deletedOverlayPaths) {
          const normDel = normalizePackageRelPath(delPath);
          if (normDel && manifestByPath.has(normDel)) return false;
        }
      }
      if (expectation.exactFiles) {
        if (manifestByPath.size !== expectation.exactFiles.length) return false;
        for (const ef of expectation.exactFiles) {
          const mf = manifestByPath.get(ef.path);
          if (!mf) return false;
          if (mf.sha256 !== ef.sha256) return false;
          if (mf.size !== undefined && mf.size !== ef.size) return false;
          if (mf.executable !== undefined && mf.executable !== ef.executable) return false;
        }
      }
    }

    const seenDiskPaths = new Set<string>();
    const walkAndVerify = async (currentDir: string, relPrefix: string): Promise<boolean> => {
      const entries = await fsp.readdir(currentDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!relPrefix && entry.name === ".ntn-manifest.json") continue;
        const fullPath = nodePath.join(currentDir, entry.name);
        const lst = await fsp.lstat(fullPath).catch(() => null);
        if (!lst || lst.isSymbolicLink()) return false;
        const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
        if (lst.isDirectory()) {
          if (enforcePosixSeal && (lst.mode & 0o222) !== 0) return false;
          if (!(await walkAndVerify(fullPath, relPath))) return false;
        } else if (lst.isFile()) {
          const expected = manifestByPath.get(relPath);
          if (!expected) return false;
          if (enforcePosixSeal) {
            if ((lst.mode & 0o222) !== 0) return false;
            if (
              expected.executable !== undefined &&
              ((lst.mode & 0o111) !== 0) !== expected.executable
            ) {
              return false;
            }
          }
          if (expected.size !== undefined && lst.size !== expected.size) return false;
          const bytes = await fsp.readFile(fullPath);
          if (sha256Hex(bytes) !== expected.sha256) return false;
          seenDiskPaths.add(relPath);
        } else {
          return false;
        }
      }
      return true;
    };

    if (!(await walkAndVerify(dir, ""))) return false;
    if (seenDiskPaths.size !== manifestByPath.size) return false;
    return true;
  } catch {
    return false;
  }
}

export const StoreLiveLayer = (overrides?: {
  readonly homeDir?: string;
  readonly configPath?: string;
}) => Layer.succeed(StorePort, makeStoreService(overrides));
