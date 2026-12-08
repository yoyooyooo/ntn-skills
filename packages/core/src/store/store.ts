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

export function repoGitCacheKey(repoUrl: string): string {
  return sha256Hex(repoUrl.trim()).slice(0, 16);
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
    if (!dryRun) await removeInternalCachePath(targetToDelete);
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
  readonly getStoreSkillDir: (libraryId: string, skillId: string, effectiveRev: string) => string;
  readonly hasVerifiedStorePackage: (
    libraryId: string,
    skillId: string,
    effectiveRev: string,
  ) => Effect.Effect<boolean, StoreError>;
  readonly publishImmutablePackage: (args: {
    readonly libraryId: string;
    readonly skillId: string;
    readonly effectiveRev: string;
    readonly files: ReadonlyArray<MaterializedFile>;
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
      Effect.acquireUseRelease(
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
          const deadline = startedMs + timeoutMs;
          let delay = 25;

          while (true) {
            const nowMs = yield* Clock.currentTimeMillis;
            const attempt = yield* Effect.tryPromise({
              try: async (): Promise<"acquired" | "contended" | "recovered_stale"> => {
                try {
                  await fsp.mkdir(lockDir);
                  await fsp.writeFile(
                    ownerFile,
                    JSON.stringify({
                      pid: process.pid,
                      acquiredAt: new Date(nowMs).toISOString(),
                    }),
                    "utf8",
                  );
                  return "acquired";
                } catch (err: any) {
                  if (err?.code !== "EEXIST") throw err;
                  try {
                    const raw = await fsp.readFile(ownerFile, "utf8");
                    const owner = JSON.parse(raw) as { pid?: number };
                    if (owner.pid && !isProcessAlive(owner.pid)) {
                      const staleTmp = `${lockDir}.stale.${process.pid}.${randomUUID().slice(0, 6)}`;
                      await fsp.rename(lockDir, staleTmp).catch(() => undefined);
                      await removeInternalCachePath(staleTmp).catch(() => undefined);
                      return "recovered_stale";
                    }
                  } catch {
                    // Owner file may still be mid-write; wait via Clock.sleep
                  }
                  return "contended";
                }
              },
              catch: (err) => new StoreError({ path: paths.locksRoot, message: String(err) }),
            });

            if (attempt === "acquired") return lockDir;
            if (attempt === "recovered_stale") continue;

            const afterCheckMs = yield* Clock.currentTimeMillis;
            if (afterCheckMs >= deadline) {
              return yield* Effect.fail(
                new StoreError({
                  path: paths.locksRoot,
                  message: `Timed out waiting ${timeoutMs}ms for lock '${lockName}' at ${lockDir}`,
                }),
              );
            }
            yield* Effect.sleep(Duration.millis(delay));
            delay = Math.min(250, Math.floor(delay * 1.5));
          }
        }),
        () => effect,
        (lockDir) =>
          Effect.promise(async () => {
            try {
              await fsp.unlink(nodePath.join(lockDir, "owner.json")).catch(() => undefined);
              await fsp.rmdir(lockDir).catch(() => undefined);
            } catch {
              // ignore cleanup error
            }
          }),
      ),

    getStoreSkillDir,

    hasVerifiedStorePackage: (libraryId, skillId, effectiveRev) =>
      Effect.tryPromise({
        try: () =>
          verifyStorePackageDir(getStoreSkillDir(libraryId, skillId, effectiveRev), effectiveRev),
        catch: (err) => new StoreError({ message: String(err) }),
      }),

    publishImmutablePackage: ({ libraryId, skillId, effectiveRev, files }) =>
      Effect.gen(function* () {
        const publishedMs = yield* Clock.currentTimeMillis;
        return yield* Effect.tryPromise({
          try: async () => {
            const targetDir = getStoreSkillDir(libraryId, skillId, effectiveRev);
            assertTestModeSafeTargetPath(targetDir, "publish-store-package");
            if (await verifyStorePackageDir(targetDir, effectiveRev)) {
              return await fsp.realpath(targetDir);
            }

            const parentDir = nodePath.dirname(targetDir);
            const stagingRoot = nodePath.join(paths.storeRoot, ".staging");
            assertTestModeSafeTargetPath(stagingRoot, "stage-store-package");
            await fsp.mkdir(parentDir, { recursive: true });
            await fsp.mkdir(stagingRoot, { recursive: true });

            const stagingDir = nodePath.join(stagingRoot, `pkg-${process.pid}-${randomUUID()}`);
            await fsp.mkdir(stagingDir, { recursive: true });

            try {
              const manifestFiles: Array<{ path: string; sha256: string; executable: boolean }> =
                [];
              for (const f of files) {
                const cleanRel = f.path.replace(/^\/+/, "");
                if (cleanRel.includes("..") || cleanRel.length === 0) {
                  throw new Error(`Unsafe relative path in skill package: ${f.path}`);
                }
                const dest = nodePath.join(stagingDir, cleanRel);
                await fsp.mkdir(nodePath.dirname(dest), { recursive: true });
                await fsp.writeFile(dest, f.bytes);
                const digest = sha256Hex(f.bytes);
                await fsp.chmod(dest, f.executable ? 0o555 : 0o444);
                manifestFiles.push({ path: cleanRel, sha256: digest, executable: f.executable });
              }

              const manifestPath = nodePath.join(stagingDir, ".ntn-manifest.json");
              await fsp.writeFile(
                manifestPath,
                `${JSON.stringify({ effectiveRev, publishedAt: new Date(publishedMs).toISOString(), files: manifestFiles }, null, 2)}\n`,
                "utf8",
              );
              await fsp.chmod(manifestPath, 0o444);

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
                  if (await verifyStorePackageDir(targetDir, effectiveRev)) {
                    await removeInternalCachePath(stagingDir);
                    return await fsp.realpath(targetDir);
                  }
                  // Partial/corrupted pre-existing internal store package: remove directly and retry atomic rename
                  if (
                    await fsp
                      .stat(targetDir)
                      .then(() => true)
                      .catch(() => false)
                  ) {
                    await removeInternalCachePath(targetDir);
                    await fsp.rename(stagingDir, targetDir);
                  } else {
                    throw err;
                  }
                } else {
                  throw err;
                }
              }

              // Seal directory permissions to read-only (0555)
              await sealDirectoryTreeReadOnly(targetDir);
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
      minKeepVersions = 3,
      retentionDays = 14,
      repoTreeGraceMs = 3_600_000,
      repoSubtreeRetentionDays = 7,
      repoGitRetentionDays = 14,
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

            const retentionMs = retentionDays * 86_400_000;
            const libs = await fsp.readdir(paths.storeRoot).catch(() => [] as string[]);

            for (const lib8 of libs) {
              if (lib8.startsWith(".")) continue;
              const libDir = nodePath.join(paths.storeRoot, lib8);
              const stLib = await fsp.stat(libDir).catch(() => null);
              if (!stLib?.isDirectory()) continue;

              const skillIds = await fsp.readdir(libDir).catch(() => [] as string[]);
              for (const sid of skillIds) {
                if (sid.startsWith(".")) continue;
                const skillDir = nodePath.join(libDir, sid);
                const revs = await fsp.readdir(skillDir).catch(() => [] as string[]);
                const versionInfos: Array<{ dir: string; realDir: string; publishedMs: number }> =
                  [];

                for (const rev of revs) {
                  if (rev.startsWith(".")) continue;
                  const revDir = nodePath.join(skillDir, rev);
                  const st = await fsp.stat(revDir).catch(() => null);
                  if (!st?.isDirectory()) continue;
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

                  if (!dryRun) await removeInternalCachePath(v.realDir);
                  pruned.push(v.realDir);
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
                const st = await fsp.stat(full).catch(() => null);
                if (!st?.isDirectory()) continue;
                if (nowMs - st.mtimeMs <= subRetMs) continue;
                const real = await fsp.realpath(full).catch(() => nodePath.resolve(full));
                if (!dryRun) await removeInternalCachePath(real);
                pruned.push(real);
              }

              const gitRoot = nodePath.join(paths.reposRoot, "git");
              const gitRetMs = repoGitRetentionDays * 86_400_000;
              for (const name of await fsp.readdir(gitRoot).catch(() => [] as string[])) {
                if (name.startsWith(".") || protectedGitKeys.has(name)) continue;
                const full = nodePath.join(gitRoot, name);
                const st = await fsp.stat(full).catch(() => null);
                if (!st?.isDirectory()) continue;
                if (nowMs - st.mtimeMs <= gitRetMs) continue;
                const real = await fsp.realpath(full).catch(() => nodePath.resolve(full));
                if (!dryRun) await removeInternalCachePath(real);
                pruned.push(real);
              }

              const tmpRoot = nodePath.join(paths.reposRoot, ".tmp");
              for (const name of await fsp.readdir(tmpRoot).catch(() => [] as string[])) {
                const full = nodePath.join(tmpRoot, name);
                const st = await fsp.stat(full).catch(() => null);
                const pidMatch = name.match(DEAD_PROC_TMP_RE);
                const holderDead = pidMatch ? !isProcessAlive(Number(pidMatch[1])) : false;
                if (!st || (!holderDead && nowMs - st.mtimeMs <= repoTreeGraceMs)) continue;
                const real = await fsp.realpath(full).catch(() => nodePath.resolve(full));
                if (!dryRun) await removeInternalCachePath(real);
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

async function verifyStorePackageDir(dir: string, effectiveRev: string): Promise<boolean> {
  try {
    const raw = await fsp.readFile(nodePath.join(dir, ".ntn-manifest.json"), "utf8");
    const manifest = JSON.parse(raw) as {
      effectiveRev: string;
      files: Array<{ path: string; sha256: string }>;
    };
    if (manifest.effectiveRev !== effectiveRev) return false;
    for (const f of manifest.files) {
      const bytes = await fsp.readFile(nodePath.join(dir, f.path));
      if (sha256Hex(bytes) !== f.sha256) return false;
    }
    return true;
  } catch {
    return false;
  }
}

export const StoreLiveLayer = (overrides?: {
  readonly homeDir?: string;
  readonly configPath?: string;
}) => Layer.succeed(StorePort, makeStoreService(overrides));
