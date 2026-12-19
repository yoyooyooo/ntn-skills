import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as nodePath from "node:path";
import { Effect } from "effect";
import {
  type AuthError,
  ConfigError,
  type ConflictError,
  NotFoundError,
  type NotionApiError,
  StoreError,
  type UpstreamError,
} from "../domain/errors.ts";
import type { CatalogEntry } from "../domain/models.ts";
import { formatCatalogEntryQualifiedName } from "../domain/policy.ts";
import { isBinaryPayload } from "../notion/markdown-blocks.ts";
import type { NotionPort } from "../notion/notion-client.ts";
import {
  StorePort,
  assertTestModeSafeTargetPath,
  isStrictDescendantPath,
  removeContainedInternalCachePath,
} from "../store/store.ts";
import { currentXdgCacheHome } from "../store/store.ts";
import type { UpstreamPort } from "../upstream/upstream.ts";
import { collectSkillPacketInventory, loadSkillCommand } from "./sync-engine.ts";

const INTERNAL_SNAPSHOT_METADATA_FILES = new Set([
  ".ntn-manifest.json",
  ".ntn-skill.json",
  ".ntn-managed-copy.json",
  ".ntn-vendor-tamed.json",
  ".DS_Store",
]);

function isInternalSnapshotMetadataName(segment: string): boolean {
  return INTERNAL_SNAPSHOT_METADATA_FILES.has(segment) || segment.startsWith(".ntn-");
}

let activeSkillChildProcesses = 0;

export function hasActiveSkillScriptProcess(): boolean {
  return activeSkillChildProcesses > 0;
}

export function normalizeRelativeSkillSubpath(
  rawSubpath: string,
): Effect.Effect<string, ConfigError> {
  const trimmed = rawSubpath.trim();
  if (!trimmed) {
    return Effect.succeed("");
  }
  if (trimmed.includes("\0")) {
    return Effect.fail(
      new ConfigError({
        message: "Invalid skill subpath: null byte is not allowed.",
      }),
    );
  }
  if (
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\") ||
    /^[A-Za-z]:/.test(trimmed) ||
    nodePath.isAbsolute(trimmed)
  ) {
    return Effect.fail(
      new ConfigError({
        message: `Invalid skill subpath '${rawSubpath}': expected a relative path inside the skill directory.`,
      }),
    );
  }
  const slashNormalized = trimmed
    .replace(/\\/g, "/")
    .replace(/\/+/g, "/")
    .replace(/^(?:\.\/)+/, "")
    .replace(/\/+$/, "");
  if (!slashNormalized || slashNormalized === ".") {
    return Effect.succeed("");
  }
  const segments = slashNormalized.split("/");
  let depth = 0;
  const cleanSegments: string[] = [];
  for (const seg of segments) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      depth--;
      if (depth < 0) {
        return Effect.fail(
          new ConfigError({
            message: `Invalid skill subpath '${rawSubpath}': path traversal outside the skill directory is not allowed.`,
          }),
        );
      }
      cleanSegments.pop();
      continue;
    }
    depth++;
    cleanSegments.push(seg);
  }
  const joined = cleanSegments.join("/");
  if (!joined) {
    return Effect.succeed("");
  }
  if (cleanSegments.some(isInternalSnapshotMetadataName)) {
    return Effect.fail(
      new ConfigError({
        message: `Skill subpath '${rawSubpath}' points to internal metadata and cannot be accessed as a skill asset.`,
      }),
    );
  }
  return Effect.succeed(joined);
}

export async function listAvailableSkillFiles(storeDir: string): Promise<ReadonlyArray<string>> {
  const out: string[] = [];
  const walk = async (absDir: string, relPrefix: string): Promise<void> => {
    const entries = await fsp.readdir(absDir, { withFileTypes: true }).catch(() => []);
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const d of entries) {
      if (INTERNAL_SNAPSHOT_METADATA_FILES.has(d.name) || d.name.startsWith(".ntn-")) {
        continue;
      }
      const absPath = nodePath.join(absDir, d.name);
      const relPath = relPrefix ? `${relPrefix}/${d.name}` : d.name;
      if (d.isSymbolicLink()) continue;
      if (d.isDirectory()) {
        await walk(absPath, relPath);
      } else if (d.isFile()) {
        out.push(relPath);
      }
    }
  };
  await walk(storeDir, "");
  return out;
}

export interface ResolvedSkillSubpath {
  readonly resolvedPath: string;
  readonly relativePath: string | null;
  readonly kind: "directory" | "file";
  readonly executable: boolean;
}

export function resolveSkillSubpathWithinDir(args: {
  readonly storeDir: string;
  readonly qualifiedName: string;
  readonly subpath?: string;
  readonly allowScriptShorthand?: boolean;
}): Effect.Effect<ResolvedSkillSubpath, ConfigError | NotFoundError | StoreError> {
  return Effect.gen(function* () {
    const normalizedRel = yield* normalizeRelativeSkillSubpath(args.subpath ?? "");
    const absStoreDir = nodePath.resolve(args.storeDir);
    if (!normalizedRel) {
      return {
        resolvedPath: absStoreDir,
        relativePath: null,
        kind: "directory" as const,
        executable: true,
      };
    }

    const inspectCandidate = async (rel: string) => {
      const candidateAbs = nodePath.resolve(absStoreDir, rel);
      if (!isStrictDescendantPath(candidateAbs, absStoreDir)) {
        throw new ConfigError({
          message: `Invalid skill subpath '${rel}': path escapes skill directory.`,
        });
      }
      const lst = await fsp.lstat(candidateAbs).catch(() => null);
      if (!lst) return null;
      const [realRoot, realTarget] = await Promise.all([
        fsp.realpath(absStoreDir),
        fsp.realpath(candidateAbs).catch(() => null),
      ]);
      if (!realTarget || !isStrictDescendantPath(realTarget, realRoot)) {
        throw new ConfigError({
          message: `Invalid skill subpath '${rel}': symlink target escapes skill directory.`,
        });
      }
      const realRelSegments = nodePath.relative(realRoot, realTarget).split(nodePath.sep);
      if (realRelSegments.some(isInternalSnapshotMetadataName)) {
        throw new ConfigError({
          message: `Skill subpath '${rel}' points to internal metadata and cannot be accessed as a skill asset.`,
        });
      }
      const st = await fsp.stat(realTarget);
      if (!st.isFile() && !st.isDirectory()) {
        throw new ConfigError({
          message: `Invalid skill subpath '${rel}': target is neither a regular file nor a directory.`,
        });
      }
      return {
        resolvedPath: candidateAbs,
        relativePath: rel,
        kind: st.isDirectory() ? ("directory" as const) : ("file" as const),
        executable: (st.mode & 0o111) !== 0,
      };
    };

    const found = yield* Effect.tryPromise({
      try: async () => {
        const direct = await inspectCandidate(normalizedRel);
        if (direct) return direct;
        if (args.allowScriptShorthand && !normalizedRel.includes("/")) {
          const underScripts = await inspectCandidate(`scripts/${normalizedRel}`);
          if (underScripts) return underScripts;
        }
        return null;
      },
      catch: (err) =>
        err instanceof ConfigError
          ? err
          : new StoreError({
              path: absStoreDir,
              message: `Failed inspecting subpath '${normalizedRel}' in '${args.qualifiedName}': ${String(err)}`,
            }),
    });

    if (!found) {
      const available = yield* Effect.promise(() => listAvailableSkillFiles(absStoreDir));
      const preferScripts = Boolean(
        args.allowScriptShorthand || normalizedRel.startsWith("scripts/"),
      );
      const prioritized = preferScripts
        ? [
            ...available.filter((p) => p.startsWith("scripts/")),
            ...available.filter((p) => !p.startsWith("scripts/")),
          ]
        : available;
      const sample = prioritized.slice(0, 8).join(", ");
      const more = prioritized.length > 8 ? ` (+${prioritized.length - 8} more)` : "";
      return yield* Effect.fail(
        new NotFoundError({
          entity: "file",
          target: `${args.qualifiedName}:${normalizedRel}`,
          message: `File '${normalizedRel}' not found in skill '${args.qualifiedName}'.${sample ? ` Available files: ${sample}${more}.` : ""}`,
          hints: [`ntn-skills path "${args.qualifiedName}"`],
        }),
      );
    }

    return found;
  });
}

export interface ResolveSkillPathOptions {
  readonly name: string;
  readonly subpath?: string;
  readonly allowScriptShorthand?: boolean;
  readonly refresh?: boolean;
  readonly libraryId?: string;
}

export interface ResolveSkillPathResult {
  readonly entry: CatalogEntry;
  readonly qualifiedName: string;
  readonly storeDir: string;
  readonly displayDir: string;
  readonly resolvedPath: string;
  readonly relativePath: string | null;
  readonly kind: "directory" | "file";
  readonly executable: boolean;
  readonly requiresPaths: Readonly<Record<string, string>>;
  readonly resolvedFromAlias?: string;
}

export function resolveSkillPathCommand(
  options: ResolveSkillPathOptions,
): Effect.Effect<
  ResolveSkillPathResult,
  | AuthError
  | ConfigError
  | ConflictError
  | NotFoundError
  | NotionApiError
  | UpstreamError
  | StoreError,
  NotionPort | StorePort | UpstreamPort
> {
  return Effect.gen(function* () {
    const trimmedName = options.name.trim();
    if (!trimmedName) {
      return yield* Effect.fail(
        new ConfigError({ message: "Skill name is required for 'ntn-skills path <name>'." }),
      );
    }
    const loaded = yield* loadSkillCommand({
      name: trimmedName,
      ...(options.refresh ? { refresh: true } : {}),
      ...(options.libraryId ? { libraryId: options.libraryId } : {}),
    });
    const qualifiedName = formatCatalogEntryQualifiedName(loaded.entry);
    const sub = yield* resolveSkillSubpathWithinDir({
      storeDir: loaded.storeDir,
      qualifiedName,
      ...(options.subpath !== undefined ? { subpath: options.subpath } : {}),
      ...(options.allowScriptShorthand ? { allowScriptShorthand: true } : {}),
    });
    const logicalResolvedPath = sub.relativePath
      ? nodePath.join(loaded.displayDir, ...sub.relativePath.split("/"))
      : loaded.displayDir;
    return {
      entry: loaded.entry,
      qualifiedName,
      storeDir: loaded.storeDir,
      displayDir: loaded.displayDir,
      resolvedPath: logicalResolvedPath,
      relativePath: sub.relativePath,
      kind: sub.kind,
      executable: sub.executable,
      requiresPaths: loaded.requiresPaths,
      ...(loaded.resolvedFromAlias ? { resolvedFromAlias: loaded.resolvedFromAlias } : {}),
    };
  });
}

export interface LoadedSupportingFile {
  readonly path: string;
  readonly absPath: string;
  readonly content: string;
}

export interface LoadSkillSupportingFilesOptions {
  readonly storeDir: string;
  readonly qualifiedName: string;
  readonly files: ReadonlyArray<string>;
}

export function loadSkillSupportingFilesEffect(
  options: LoadSkillSupportingFilesOptions,
): Effect.Effect<ReadonlyArray<LoadedSupportingFile>, ConfigError | NotFoundError | StoreError> {
  return Effect.gen(function* () {
    const seen = new Set<string>();
    const out: LoadedSupportingFile[] = [];
    const decoder = new TextDecoder("utf-8", { fatal: false });

    for (const rawFile of options.files) {
      const normalized = yield* normalizeRelativeSkillSubpath(rawFile);
      if (!normalized) {
        return yield* Effect.fail(
          new ConfigError({
            message: `Invalid empty supporting file path '${rawFile}'.`,
          }),
        );
      }
      if (normalized === "SKILL.md" || seen.has(normalized)) {
        continue;
      }
      seen.add(normalized);

      const resolved = yield* resolveSkillSubpathWithinDir({
        storeDir: options.storeDir,
        qualifiedName: options.qualifiedName,
        subpath: normalized,
      });
      if (resolved.kind === "directory") {
        const available = yield* Effect.promise(() => listAvailableSkillFiles(options.storeDir));
        const underDir = available.filter((p) => p.startsWith(`${normalized}/`));
        const sample = underDir.slice(0, 6).join(", ");
        return yield* Effect.fail(
          new ConfigError({
            message: `Skill subpath '${normalized}' in '${options.qualifiedName}' is a directory, not a text file.${sample ? ` Available files: ${sample}.` : ""}`,
          }),
        );
      }
      const bytes = yield* Effect.tryPromise({
        try: () => fsp.readFile(resolved.resolvedPath),
        catch: (err) =>
          new StoreError({
            path: resolved.resolvedPath,
            message: `Failed reading supporting file '${normalized}': ${String(err)}`,
          }),
      });
      if (isBinaryPayload(bytes)) {
        return yield* Effect.fail(
          new ConfigError({
            message: `Supporting file '${normalized}' in '${options.qualifiedName}' is binary; use 'ntn-skills path "${options.qualifiedName}" "${normalized}"' to obtain its local path instead.`,
          }),
        );
      }
      out.push({
        path: normalized,
        absPath: resolved.resolvedPath,
        content: decoder.decode(bytes),
      });
    }

    return out;
  });
}

export interface ParsedShebangInvocation {
  readonly command: string;
  readonly prefixArgs: ReadonlyArray<string>;
  readonly env?: Readonly<Record<string, string>>;
  readonly unsetEnv?: ReadonlyArray<string>;
  readonly clearEnv?: boolean;
}

export function parseShebangInvocation(headerText: string): ParsedShebangInvocation | null {
  if (!headerText.startsWith("#!")) return null;
  const firstLine = headerText.split(/\r?\n/, 1)[0] ?? "";
  const body = firstLine.slice(2).trim();
  if (!body) return null;

  const tokens = body.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return null;
  const first = tokens[0]!;
  if (first === "/usr/bin/env" || first === "/bin/env") {
    let idx = 1;
    let clearEnv = false;
    let sawDoubleDash = false;
    const unsetEnv: string[] = [];
    const envVars: Record<string, string> = {};
    while (idx < tokens.length) {
      const tok = tokens[idx]!;
      if (tok === "-S" || tok === "--split-string") {
        idx++;
        continue;
      }
      if (tok === "-i" || tok === "-" || tok === "--ignore-environment") {
        clearEnv = true;
        idx++;
        continue;
      }
      if ((tok === "-u" || tok === "--unset") && idx + 1 < tokens.length) {
        unsetEnv.push(tokens[idx + 1]!);
        idx += 2;
        continue;
      }
      if (tok.startsWith("--unset=") && tok.length > "--unset=".length) {
        unsetEnv.push(tok.slice("--unset=".length));
        idx++;
        continue;
      }
      if (tok === "--") {
        sawDoubleDash = true;
        idx++;
        break;
      }
      if (tok.startsWith("-")) {
        idx++;
        continue;
      }
      break;
    }
    while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx]!)) {
      const assign = tokens[idx]!;
      const eqIdx = assign.indexOf("=");
      envVars[assign.slice(0, eqIdx)] = assign.slice(eqIdx + 1);
      idx++;
    }
    if (!sawDoubleDash && tokens[idx] === "--") {
      idx++;
    }
    const prog = tokens[idx];
    if (!prog) return null;
    return {
      command: prog,
      prefixArgs: tokens.slice(idx + 1),
      ...(Object.keys(envVars).length > 0 ? { env: envVars } : {}),
      ...(unsetEnv.length > 0 ? { unsetEnv } : {}),
      ...(clearEnv ? { clearEnv: true } : {}),
    };
  }
  const spaceIdx = body.search(/\s/);
  if (spaceIdx === -1) {
    return { command: first, prefixArgs: [] };
  }
  const singleArg = body.slice(spaceIdx).trim();
  return {
    command: first,
    prefixArgs: singleArg ? [singleArg] : [],
  };
}

export function inferInterpreterByExtension(scriptPath: string): ParsedShebangInvocation | null {
  const lower = scriptPath.toLowerCase();
  if (lower.endsWith(".py")) {
    return { command: "python3", prefixArgs: [] };
  }
  if (lower.endsWith(".sh")) {
    return { command: "sh", prefixArgs: [] };
  }
  if (lower.endsWith(".bash")) {
    return { command: "bash", prefixArgs: [] };
  }
  if (lower.endsWith(".zsh")) {
    return { command: "zsh", prefixArgs: [] };
  }
  if (
    lower.endsWith(".ts") ||
    lower.endsWith(".mts") ||
    lower.endsWith(".cts") ||
    lower.endsWith(".tsx")
  ) {
    return { command: "bun", prefixArgs: [] };
  }
  if (lower.endsWith(".js") || lower.endsWith(".mjs") || lower.endsWith(".cjs")) {
    return { command: "node", prefixArgs: [] };
  }
  if (lower.endsWith(".ps1")) {
    return { command: "pwsh", prefixArgs: ["-NoProfile", "-File"] };
  }
  return null;
}

export interface NodeTypeScriptSupportInfo {
  readonly supported: boolean;
  readonly extraArgs: ReadonlyArray<string>;
  readonly version: string;
}

export function parseNodeVersionTypeScriptSupport(
  versionOutput: string,
): NodeTypeScriptSupportInfo {
  const trimmed = versionOutput.trim();
  const m = trimmed.match(/^v?(\d+)\.(\d+)\.(\d+)/);
  if (!m) {
    return { supported: false, extraArgs: [], version: trimmed || "unknown" };
  }
  const major = Number.parseInt(m[1]!, 10);
  const minor = Number.parseInt(m[2]!, 10);
  const verLabel = trimmed.startsWith("v")
    ? trimmed.split(/\s+/)[0]!
    : `v${trimmed.split(/\s+/)[0]!}`;
  if ((major === 22 && minor >= 18) || (major === 23 && minor >= 6) || major >= 24) {
    return { supported: true, extraArgs: [], version: verLabel };
  }
  if ((major === 22 && minor >= 6) || (major === 23 && minor < 6)) {
    return {
      supported: true,
      extraArgs: ["--experimental-strip-types"],
      version: verLabel,
    };
  }
  return { supported: false, extraArgs: [], version: verLabel };
}

export function detectBunSpecificRuntimeUsage(sourceText: string): boolean {
  return (
    /\bBun\.[A-Za-z_$]/.test(sourceText) ||
    /(?:from|import)\s+["']bun(?::|["'])/.test(sourceText) ||
    /(?:import|require)\s*\(\s*["']bun(?::|["'])/.test(sourceText) ||
    /\bimport\.meta\.dir\b/.test(sourceText)
  );
}

function isExecutableRegularFile(candidatePath: string, platform: NodeJS.Platform): boolean {
  try {
    const st = fs.statSync(candidatePath);
    if (!st.isFile()) return false;
    if (platform !== "win32") {
      fs.accessSync(candidatePath, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function lookupEnvCaseInsensitive(
  env: Readonly<Record<string, string | undefined>> | undefined,
  targetKeyUpper: string,
): string | undefined {
  if (!env) return undefined;
  const direct = env[targetKeyUpper];
  if (direct !== undefined) return direct;
  for (const [k, v] of Object.entries(env)) {
    if (k.toUpperCase() === targetKeyUpper && v !== undefined) return v;
  }
  return undefined;
}

function isAbsoluteForPlatform(p: string, platform: NodeJS.Platform): boolean {
  if (platform === "win32") {
    return nodePath.win32.isAbsolute(p) || p.startsWith("/");
  }
  return nodePath.posix.isAbsolute(p);
}

export function resolveExecutableInPath(
  command: string,
  envPath?: string,
  platform: NodeJS.Platform = process.platform,
  pathext?: string,
): string | null {
  const trimmed = command.trim();
  if (!trimmed) return null;

  const winExts =
    platform === "win32"
      ? (pathext ?? process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD")
          .split(";")
          .map((e) => e.trim())
          .filter(Boolean)
      : [];

  const buildWinCandidates = (base: string): ReadonlyArray<string> => {
    const lower = base.toLowerCase();
    if (winExts.some((ext) => lower.endsWith(ext.toLowerCase()))) {
      return [base];
    }
    const out = [base];
    for (const ext of winExts) {
      const lowerExt = ext.toLowerCase();
      out.push(`${base}${lowerExt}`);
      if (lowerExt !== ext) out.push(`${base}${ext}`);
    }
    return out;
  };

  if (trimmed.includes("/") || (platform === "win32" && trimmed.includes("\\"))) {
    if (!isAbsoluteForPlatform(trimmed, platform)) {
      return null;
    }
    if (platform === "win32") {
      for (const cand of buildWinCandidates(trimmed)) {
        if (isExecutableRegularFile(cand, platform)) return cand;
      }
      return null;
    }
    return isExecutableRegularFile(trimmed, platform) ? trimmed : null;
  }

  const rawPath = envPath ?? "";
  if (!rawPath) return null;
  const delimiter = platform === "win32" ? ";" : ":";
  const dirs = rawPath.split(delimiter).filter(Boolean);
  for (const dir of dirs) {
    if (!isAbsoluteForPlatform(dir, platform)) continue;
    if (platform === "win32") {
      for (const candName of buildWinCandidates(trimmed)) {
        const full = nodePath.join(dir, candName);
        if (isExecutableRegularFile(full, platform)) return full;
      }
    } else {
      const full = nodePath.join(dir, trimmed);
      if (isExecutableRegularFile(full, platform)) return full;
    }
  }
  return null;
}

const MAX_PROBE_CACHE_ENTRIES = 64;
const nodeTsProbeCache = new Map<string, NodeTypeScriptSupportInfo>();
const python3ProbeCache = new Map<string, boolean>();

function binaryCacheKey(binPath: string, env: NodeJS.ProcessEnv, suffix = ""): string {
  const shimSalt = [
    lookupEnvCaseInsensitive(env, "PATH") ?? "",
    env.PYENV_VERSION ?? "",
    env.ASDF_NODEJS_VERSION ?? "",
    env.ASDF_PYTHON_VERSION ?? "",
    env.MISE_NODE_VERSION ?? "",
    env.MISE_PYTHON_VERSION ?? "",
    env.VOLTA_HOME ?? "",
  ].join("|");
  try {
    const st = fs.statSync(binPath);
    return `${binPath}:${st.mtimeMs}:${st.size}:${suffix}:${shimSalt}`;
  } catch {
    return `${binPath}:0:0:${suffix}:${shimSalt}`;
  }
}

function probeNodeTypeScriptSupport(
  nodeBin: string,
  env: NodeJS.ProcessEnv,
): NodeTypeScriptSupportInfo {
  const key = binaryCacheKey(nodeBin, env);
  const cached = nodeTsProbeCache.get(key);
  if (cached) return cached;
  const res = spawnSync(nodeBin, ["--version"], {
    env,
    stdio: ["ignore", "pipe", "ignore"],
    encoding: "utf8",
    timeout: 3_000,
  });
  if (res.status !== 0) {
    return { supported: false, extraArgs: [], version: "unknown" };
  }
  const parsed = parseNodeVersionTypeScriptSupport(res.stdout ?? "");
  if (nodeTsProbeCache.size >= MAX_PROBE_CACHE_ENTRIES) {
    nodeTsProbeCache.clear();
  }
  nodeTsProbeCache.set(key, parsed);
  return parsed;
}

function probeIsPython3Binary(
  pythonBin: string,
  prefixArgs: ReadonlyArray<string>,
  env: NodeJS.ProcessEnv,
): boolean {
  const key = binaryCacheKey(pythonBin, env, prefixArgs.join(" "));
  const cached = python3ProbeCache.get(key);
  if (cached !== undefined) return cached;
  const res = spawnSync(pythonBin, [...prefixArgs, "--version"], {
    env,
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
    timeout: 3_000,
  });
  if (res.status !== 0) return false;
  const combined = `${res.stdout ?? ""}\n${res.stderr ?? ""}`;
  const ok = /Python\s+3\./i.test(combined);
  if (python3ProbeCache.size >= MAX_PROBE_CACHE_ENTRIES) {
    python3ProbeCache.clear();
  }
  python3ProbeCache.set(key, ok);
  return ok;
}

type ScriptRuntimeFamily =
  | "ts"
  | "tsx"
  | "js"
  | "python"
  | "sh"
  | "bash"
  | "zsh"
  | "powershell"
  | "unknown";

function normalizeInterpreterBaseName(command: string | undefined): string {
  if (!command) return "";
  return nodePath
    .basename(command)
    .toLowerCase()
    .replace(/\.(?:exe|cmd|bat)$/i, "");
}

function classifyScriptRuntimeFamily(
  shebangCommand: string | undefined,
  scriptPath: string,
): ScriptRuntimeFamily {
  const ext = nodePath.extname(scriptPath).toLowerCase();
  if (ext === ".tsx") return "tsx";
  if (ext === ".ts" || ext === ".mts" || ext === ".cts") return "ts";
  if (ext === ".js" || ext === ".mjs" || ext === ".cjs") return "js";
  if (ext === ".py") return "python";
  if (ext === ".sh") return "sh";
  if (ext === ".bash") return "bash";
  if (ext === ".zsh") return "zsh";
  if (ext === ".ps1") return "powershell";

  if (shebangCommand) {
    const progBase = normalizeInterpreterBaseName(shebangCommand);
    if (progBase === "bun") return "js";
    if (progBase === "node" || progBase === "nodejs") return "js";
    if (progBase === "python" || progBase.startsWith("python3")) return "python";
    if (progBase === "sh") return "sh";
    if (progBase === "bash") return "bash";
    if (progBase === "zsh") return "zsh";
    if (progBase === "pwsh" || progBase === "powershell") return "powershell";
  }
  return "unknown";
}

function resolveAdaptiveScriptInvocation(args: {
  readonly pinnedScriptPath: string;
  readonly relativePath: string;
  readonly qualifiedName: string;
  readonly executable: boolean;
  readonly explicitRunner?: string;
  readonly parsedShebang: ParsedShebangInvocation | null;
  readonly passthrough: ReadonlyArray<string>;
  readonly baseEnv: NodeJS.ProcessEnv;
  readonly sourceEnv: NodeJS.ProcessEnv;
}): Effect.Effect<
  {
    readonly command: string;
    readonly commandArgs: ReadonlyArray<string>;
    readonly usedBunToNodeFallback: boolean;
  },
  ConfigError
> {
  return Effect.gen(function* () {
    const {
      pinnedScriptPath,
      relativePath,
      qualifiedName,
      executable,
      explicitRunner,
      parsedShebang,
      passthrough,
      baseEnv,
      sourceEnv,
    } = args;

    if (explicitRunner) {
      return {
        command: explicitRunner,
        commandArgs: [pinnedScriptPath, ...passthrough],
        usedBunToNodeFallback: false,
      };
    }

    // POSIX `/usr/bin/env -i <prog>` and `/usr/bin/env -u PATH <prog>` search the
    // caller's inherited PATH unless an inline `PATH=...` assignment is supplied on
    // the shebang line itself, while still spawning the child with cleared `baseEnv`.
    const inlineShebangPath = lookupEnvCaseInsensitive(parsedShebang?.env, "PATH");
    const effectivePath =
      inlineShebangPath ??
      lookupEnvCaseInsensitive(baseEnv, "PATH") ??
      lookupEnvCaseInsensitive(sourceEnv, "PATH") ??
      "";
    const pathext =
      lookupEnvCaseInsensitive(baseEnv, "PATHEXT") ??
      lookupEnvCaseInsensitive(sourceEnv, "PATHEXT");
    const probeEnv: NodeJS.ProcessEnv =
      lookupEnvCaseInsensitive(baseEnv, "PATH") !== undefined
        ? baseEnv
        : { ...baseEnv, PATH: effectivePath };
    const hasCustomShebangEnv = Boolean(
      parsedShebang &&
        (parsedShebang.clearEnv ||
          (parsedShebang.unsetEnv && parsedShebang.unsetEnv.length > 0) ||
          (parsedShebang.env && Object.keys(parsedShebang.env).length > 0)),
    );

    if (parsedShebang !== null) {
      const resolvedShebangBin = resolveExecutableInPath(
        parsedShebang.command,
        effectivePath,
        process.platform,
        pathext,
      );
      if (resolvedShebangBin !== null) {
        if (process.platform !== "win32" && executable && !hasCustomShebangEnv) {
          return {
            command: pinnedScriptPath,
            commandArgs: [...passthrough],
            usedBunToNodeFallback: false,
          };
        }
        return {
          command: resolvedShebangBin,
          commandArgs: [...parsedShebang.prefixArgs, pinnedScriptPath, ...passthrough],
          usedBunToNodeFallback: false,
        };
      }
    }

    const family = classifyScriptRuntimeFamily(parsedShebang?.command, pinnedScriptPath);
    const shebangProgBase = normalizeInterpreterBaseName(parsedShebang?.command);
    const shebangAskedBun = shebangProgBase === "bun";
    const shebangAskedNode = shebangProgBase === "node" || shebangProgBase === "nodejs";

    if (family === "ts") {
      const bunBin = resolveExecutableInPath("bun", effectivePath, process.platform, pathext);
      if (bunBin) {
        const bunFlags = shebangAskedBun && parsedShebang ? parsedShebang.prefixArgs : [];
        return {
          command: bunBin,
          commandArgs: [...bunFlags, pinnedScriptPath, ...passthrough],
          usedBunToNodeFallback: false,
        };
      }
      const nodeBin = resolveExecutableInPath("node", effectivePath, process.platform, pathext);
      if (nodeBin) {
        const nodeCap = probeNodeTypeScriptSupport(nodeBin, probeEnv);
        if (nodeCap.supported) {
          return {
            command: nodeBin,
            commandArgs: [...nodeCap.extraArgs, pinnedScriptPath, ...passthrough],
            usedBunToNodeFallback: true,
          };
        }
        return yield* Effect.fail(
          new ConfigError({
            message: `Cannot run TypeScript entrypoint '${relativePath}' in skill '${qualifiedName}': 'bun' was not found in PATH and available 'node' (${nodeCap.version}) is older than Node v22.6 (TypeScript execution requires 'bun' or Node >= 22.6).`,
          }),
        );
      }
      return yield* Effect.fail(
        new ConfigError({
          message: `Cannot run TypeScript entrypoint '${relativePath}' in skill '${qualifiedName}': neither 'bun' nor 'node' (>= 22.6) was found in PATH.`,
        }),
      );
    }

    if (family === "tsx") {
      const bunBin = resolveExecutableInPath("bun", effectivePath, process.platform, pathext);
      if (bunBin) {
        const bunFlags = shebangAskedBun && parsedShebang ? parsedShebang.prefixArgs : [];
        return {
          command: bunBin,
          commandArgs: [...bunFlags, pinnedScriptPath, ...passthrough],
          usedBunToNodeFallback: false,
        };
      }
      return yield* Effect.fail(
        new ConfigError({
          message: `Cannot run TSX entrypoint '${relativePath}' in skill '${qualifiedName}': 'bun' was not found in PATH (Node built-in type stripping does not support JSX/.tsx; install 'bun' or pass '--runner <program>').`,
        }),
      );
    }

    if (family === "js") {
      const nodeBin = resolveExecutableInPath("node", effectivePath, process.platform, pathext);
      if (nodeBin) {
        const nodeFlags = shebangAskedNode && parsedShebang ? parsedShebang.prefixArgs : [];
        return {
          command: nodeBin,
          commandArgs: [...nodeFlags, pinnedScriptPath, ...passthrough],
          usedBunToNodeFallback: shebangAskedBun,
        };
      }
      const bunBin = resolveExecutableInPath("bun", effectivePath, process.platform, pathext);
      if (bunBin) {
        const bunFlags = shebangAskedBun && parsedShebang ? parsedShebang.prefixArgs : [];
        return {
          command: bunBin,
          commandArgs: [...bunFlags, pinnedScriptPath, ...passthrough],
          usedBunToNodeFallback: false,
        };
      }
      return yield* Effect.fail(
        new ConfigError({
          message: `Cannot run JavaScript entrypoint '${relativePath}' in skill '${qualifiedName}': neither 'node' nor 'bun' was found in PATH.`,
        }),
      );
    }

    if (family === "python") {
      const pyShebangFlags =
        parsedShebang && isPythonBinaryName(parsedShebang.command) ? parsedShebang.prefixArgs : [];
      const py3Bin = resolveExecutableInPath("python3", effectivePath, process.platform, pathext);
      if (py3Bin) {
        return {
          command: py3Bin,
          commandArgs: [...pyShebangFlags, pinnedScriptPath, ...passthrough],
          usedBunToNodeFallback: false,
        };
      }
      const pyBin = resolveExecutableInPath("python", effectivePath, process.platform, pathext);
      if (pyBin && probeIsPython3Binary(pyBin, [], probeEnv)) {
        return {
          command: pyBin,
          commandArgs: [...pyShebangFlags, pinnedScriptPath, ...passthrough],
          usedBunToNodeFallback: false,
        };
      }
      if (process.platform === "win32") {
        const pyLauncher = resolveExecutableInPath("py", effectivePath, process.platform, pathext);
        if (pyLauncher && probeIsPython3Binary(pyLauncher, ["-3"], probeEnv)) {
          return {
            command: pyLauncher,
            commandArgs: ["-3", ...pyShebangFlags, pinnedScriptPath, ...passthrough],
            usedBunToNodeFallback: false,
          };
        }
      }
      return yield* Effect.fail(
        new ConfigError({
          message: `Cannot run Python entrypoint '${relativePath}' in skill '${qualifiedName}': no Python 3 interpreter ('python3' or 'python' 3.x) was found in PATH.`,
        }),
      );
    }

    if (family === "sh") {
      const shFlags =
        parsedShebang && (shebangProgBase === "sh" || shebangProgBase === "bash")
          ? parsedShebang.prefixArgs
          : [];
      const shBin =
        resolveExecutableInPath("sh", effectivePath, process.platform, pathext) ??
        resolveExecutableInPath("bash", effectivePath, process.platform, pathext);
      if (shBin) {
        return {
          command: shBin,
          commandArgs: [...shFlags, pinnedScriptPath, ...passthrough],
          usedBunToNodeFallback: false,
        };
      }
      return yield* Effect.fail(
        new ConfigError({
          message: `Cannot run shell entrypoint '${relativePath}' in skill '${qualifiedName}': neither 'sh' nor 'bash' was found in PATH.`,
        }),
      );
    }

    if (family === "bash" || family === "zsh") {
      const shellFlags =
        parsedShebang && shebangProgBase === family ? parsedShebang.prefixArgs : [];
      const shellBin = resolveExecutableInPath(family, effectivePath, process.platform, pathext);
      if (shellBin) {
        return {
          command: shellBin,
          commandArgs: [...shellFlags, pinnedScriptPath, ...passthrough],
          usedBunToNodeFallback: false,
        };
      }
      return yield* Effect.fail(
        new ConfigError({
          message: `Cannot run '${family}' entrypoint '${relativePath}' in skill '${qualifiedName}': '${family}' was not found in PATH.`,
        }),
      );
    }

    if (family === "powershell") {
      const pwshBin =
        resolveExecutableInPath("pwsh", effectivePath, process.platform, pathext) ??
        resolveExecutableInPath("powershell", effectivePath, process.platform, pathext);
      if (pwshBin) {
        return {
          command: pwshBin,
          commandArgs: ["-NoProfile", "-File", pinnedScriptPath, ...passthrough],
          usedBunToNodeFallback: false,
        };
      }
      return yield* Effect.fail(
        new ConfigError({
          message: `Cannot run PowerShell entrypoint '${relativePath}' in skill '${qualifiedName}': neither 'pwsh' nor 'powershell' was found in PATH.`,
        }),
      );
    }

    if (parsedShebang !== null) {
      return yield* Effect.fail(
        new ConfigError({
          message: `Cannot run '${relativePath}' in skill '${qualifiedName}': interpreter '${parsedShebang.command}' specified by shebang was not found in PATH.`,
        }),
      );
    }

    if (process.platform !== "win32" && executable) {
      return {
        command: pinnedScriptPath,
        commandArgs: [...passthrough],
        usedBunToNodeFallback: false,
      };
    }

    return yield* Effect.fail(
      new ConfigError({
        message: `Cannot infer interpreter for '${relativePath}' in skill '${qualifiedName}' (file has neither a shebang nor a standard script extension); pass '--runner <program>' or mark it executable via 'ntn-skills edit'.`,
      }),
    );
  });
}

function signalToExitCode(signal: NodeJS.Signals | null): number {
  if (!signal) return 1;
  const table: Readonly<Record<string, number>> = {
    SIGHUP: 129,
    SIGINT: 130,
    SIGQUIT: 131,
    SIGABRT: 134,
    SIGKILL: 137,
    SIGPIPE: 141,
    SIGTERM: 143,
  };
  return table[signal] ?? 1;
}

function isPythonBinaryName(bin: string | undefined): boolean {
  if (!bin) return false;
  const base = nodePath.basename(bin).toLowerCase();
  return base === "python" || base.startsWith("python3");
}

function isPythonCommandOrScript(
  command: string,
  scriptPath: string,
  shebangCommand?: string,
): boolean {
  if (scriptPath.toLowerCase().endsWith(".py")) return true;
  return isPythonBinaryName(command) || isPythonBinaryName(shebangCommand);
}

async function acquireActiveRunSnapshotLease(
  locksRoot: string,
  dirs: ReadonlyArray<string>,
): Promise<{ readonly activeRunsDir: string; readonly leasePath: string } | null> {
  try {
    assertTestModeSafeTargetPath(locksRoot, "acquire-run-lease");
    const activeRunsDir = nodePath.join(locksRoot, "active-runs");
    await fsp.mkdir(activeRunsDir, { recursive: true });
    const leasePath = nodePath.join(
      activeRunsDir,
      `run-${process.pid}-${randomUUID().slice(0, 12)}.json`,
    );
    const uniqueDirs = Array.from(new Set(dirs.map((d) => nodePath.resolve(d))));
    await fsp.writeFile(
      leasePath,
      `${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), dirs: uniqueDirs })}\n`,
      "utf8",
    );
    return { activeRunsDir, leasePath };
  } catch {
    return null;
  }
}

export interface RunSkillScriptOptions {
  readonly name: string;
  readonly script?: string;
  readonly args?: ReadonlyArray<string>;
  readonly runner?: string;
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly passStdin?: boolean;
  readonly captureOutput?: boolean;
  readonly onResolved?: (resolved: ResolveSkillPathResult) => void;
  readonly refresh?: boolean;
  readonly libraryId?: string;
}

export interface RunSkillScriptResult {
  readonly skillName: string;
  readonly qualifiedName: string;
  readonly storeDir: string;
  readonly scriptPath: string;
  readonly relativePath: string;
  readonly command: string;
  readonly commandArgs: ReadonlyArray<string>;
  readonly exitCode: number;
  readonly signal: string | null;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly resolvedFromAlias?: string;
}

export function runSkillScriptCommand(
  options: RunSkillScriptOptions,
): Effect.Effect<
  RunSkillScriptResult,
  | AuthError
  | ConfigError
  | ConflictError
  | NotFoundError
  | NotionApiError
  | UpstreamError
  | StoreError,
  NotionPort | StorePort | UpstreamPort
> {
  return Effect.gen(function* () {
    const store = yield* StorePort;
    let trimmedScript = (options.script ?? "").trim();
    if (!trimmedScript) {
      const baseLoaded = yield* loadSkillCommand({
        name: options.name.trim(),
        ...(options.refresh ? { refresh: true } : {}),
        ...(options.libraryId ? { libraryId: options.libraryId } : {}),
      });
      const qn = formatCatalogEntryQualifiedName(baseLoaded.entry);
      const inv =
        baseLoaded.entrypointResolution !== undefined
          ? { entrypointResolution: baseLoaded.entrypointResolution }
          : yield* Effect.promise(() =>
              collectSkillPacketInventory(baseLoaded.storeDir, baseLoaded.entry.name),
            );
      const ep = inv.entrypointResolution;
      if (ep.kind === "single" && ep.defaultScript) {
        trimmedScript = ep.defaultScript;
      } else if (ep.kind === "none") {
        return yield* Effect.fail(
          new ConfigError({
            message: `Skill '${qn}' has no runnable script entrypoints.`,
            hints: [`ntn-skills load "${qn}"`],
          }),
        );
      } else {
        const menu = ep.candidates.map((c) => `ntn-skills run "${qn}" "${c}"`);
        return yield* Effect.fail(
          new ConfigError({
            message: `Skill '${qn}' has ${ep.candidates.length} script entrypoints (${ep.candidates.join(", ")}); specify <script> explicitly.`,
            details: ep.candidates,
            hints: menu.slice(0, 6),
          }),
        );
      }
    }

    const resolved = yield* resolveSkillPathCommand({
      name: options.name,
      subpath: trimmedScript,
      allowScriptShorthand: true,
      ...(options.refresh ? { refresh: true } : {}),
      ...(options.libraryId ? { libraryId: options.libraryId } : {}),
    });

    if (resolved.kind === "directory" || !resolved.relativePath) {
      const available = yield* Effect.promise(() => listAvailableSkillFiles(resolved.storeDir));
      const underDir = resolved.relativePath
        ? available.filter((p) => p.startsWith(`${resolved.relativePath}/`))
        : available.filter((p) => p.startsWith("scripts/"));
      const sample = underDir.slice(0, 8).join(", ");
      return yield* Effect.fail(
        new ConfigError({
          message: `Target '${trimmedScript}' in skill '${resolved.qualifiedName}' is a directory, not an executable script.${sample ? ` Available scripts: ${sample}.` : ""}`,
        }),
      );
    }
    const relativePath = resolved.relativePath;
    const pinnedStoreDir = yield* Effect.tryPromise({
      try: () => fsp.realpath(resolved.storeDir),
      catch: () => resolved.storeDir,
    }).pipe(Effect.catch(() => Effect.succeed(resolved.storeDir)));
    const pinnedScriptPath = nodePath.join(pinnedStoreDir, ...relativePath.split("/"));
    options.onResolved?.(resolved);

    const headerText = yield* Effect.tryPromise({
      try: async () => {
        const fh = await fsp.open(pinnedScriptPath, "r");
        try {
          const buf = Buffer.alloc(256);
          const { bytesRead } = await fh.read(buf, 0, 256, 0);
          return buf.subarray(0, bytesRead).toString("utf8");
        } finally {
          await fh.close();
        }
      },
      catch: (err) =>
        new StoreError({
          path: resolved.resolvedPath,
          message: `Failed reading header of '${relativePath}': ${String(err)}`,
        }),
    });

    const passthrough = options.args ?? [];
    const explicitRunner = options.runner?.trim();
    const parsedShebang = explicitRunner ? null : parseShebangInvocation(headerText);

    const sourceEnv = options.env ?? process.env;
    const baseEnv: NodeJS.ProcessEnv = parsedShebang?.clearEnv ? {} : { ...sourceEnv };
    for (const k of parsedShebang?.unsetEnv ?? []) {
      Reflect.deleteProperty(baseEnv, k);
    }
    if (parsedShebang?.env) {
      Object.assign(baseEnv, parsedShebang.env);
    }
    Reflect.deleteProperty(baseEnv, "NTN_SKILL_REQUIRES_JSON");

    const invocation = yield* resolveAdaptiveScriptInvocation({
      pinnedScriptPath,
      relativePath,
      qualifiedName: resolved.qualifiedName,
      executable: resolved.executable,
      ...(explicitRunner ? { explicitRunner } : {}),
      parsedShebang,
      passthrough,
      baseEnv,
      sourceEnv,
    });
    const command = invocation.command;
    const commandArgs = [...invocation.commandArgs];

    const pycacheDir = yield* Effect.promise(async () => {
      if (baseEnv.PYTHONPYCACHEPREFIX?.trim()) return baseEnv.PYTHONPYCACHEPREFIX.trim();
      const candidate = nodePath.join(currentXdgCacheHome(), "ntn-skills", "pycache");
      try {
        assertTestModeSafeTargetPath(candidate, "pycache");
        await fsp.mkdir(candidate, { recursive: true });
        return candidate;
      } catch {
        return null;
      }
    });
    const pinnedRequiresEntries = yield* Effect.promise(() =>
      Promise.all(
        Object.entries(resolved.requiresPaths).map(async ([k, v]) => {
          const rp = await fsp.realpath(v).catch(() => v);
          return [k, rp] as const;
        }),
      ),
    );
    const pinnedRequiresPaths = Object.fromEntries(pinnedRequiresEntries);

    const childEnv: NodeJS.ProcessEnv = {
      ...baseEnv,
      SKILL_DIR: pinnedStoreDir,
      NTN_SKILL_DIR: pinnedStoreDir,
      NTN_SKILL_NAME: resolved.entry.name,
      NTN_SKILL_QUALIFIED_NAME: resolved.qualifiedName,
      NTN_SKILL_ID: resolved.entry.skillId,
      NTN_SKILL_REV: resolved.entry.effectiveRev,
      NTN_SKILL_SCRIPT: pinnedScriptPath,
      PYTHONDONTWRITEBYTECODE: baseEnv.PYTHONDONTWRITEBYTECODE ?? "1",
      ...(pycacheDir ? { PYTHONPYCACHEPREFIX: pycacheDir } : {}),
      ...(Object.keys(pinnedRequiresPaths).length > 0
        ? { NTN_SKILL_REQUIRES_JSON: JSON.stringify(pinnedRequiresPaths) }
        : {}),
    };

    const lease = yield* Effect.promise(() =>
      acquireActiveRunSnapshotLease(store.paths.locksRoot, [
        pinnedStoreDir,
        ...Object.values(pinnedRequiresPaths),
      ]),
    );
    const capture = Boolean(options.captureOutput);
    const execRes = yield* Effect.tryPromise({
      try: (abortSignal) =>
        new Promise<{
          readonly exitCode: number;
          readonly signal: string | null;
          readonly stdout?: string;
          readonly stderr?: string;
        }>((resolve, reject) => {
          const child = spawn(command, commandArgs, {
            cwd: options.cwd ?? process.cwd(),
            env: childEnv,
            stdio: capture
              ? [options.passStdin ? "inherit" : "ignore", "pipe", "pipe"]
              : [options.passStdin ? "inherit" : "ignore", "inherit", "inherit"],
          });
          activeSkillChildProcesses++;
          let cleanedUp = false;
          const outChunks: Buffer[] = [];
          const errChunks: Buffer[] = [];
          if (capture) {
            child.stdout?.on("data", (d) => outChunks.push(Buffer.from(d)));
            child.stderr?.on("data", (d) => errChunks.push(Buffer.from(d)));
          }
          const forwardSigint = () => {
            if (child.exitCode === null && child.signalCode === null) {
              child.kill("SIGINT");
            }
          };
          const forwardSigterm = () => {
            if (child.exitCode === null && child.signalCode === null) {
              child.kill("SIGTERM");
            }
          };
          process.on("SIGINT", forwardSigint);
          process.on("SIGTERM", forwardSigterm);
          const onAbort = () => {
            cleanupAll();
            if (child.exitCode === null && child.signalCode === null) {
              child.kill("SIGTERM");
            }
          };
          const cleanupAll = () => {
            if (cleanedUp) return;
            cleanedUp = true;
            activeSkillChildProcesses = Math.max(0, activeSkillChildProcesses - 1);
            process.off("SIGINT", forwardSigint);
            process.off("SIGTERM", forwardSigterm);
            abortSignal.removeEventListener("abort", onAbort);
          };
          if (abortSignal.aborted) {
            onAbort();
          } else {
            abortSignal.addEventListener("abort", onAbort, { once: true });
          }
          child.once("error", (err) => {
            cleanupAll();
            reject(err);
          });
          child.once("close", (code, sig) => {
            cleanupAll();
            resolve({
              exitCode: code ?? signalToExitCode(sig),
              signal: sig ?? null,
              ...(capture
                ? {
                    stdout: Buffer.concat(outChunks).toString("utf8"),
                    stderr: Buffer.concat(errChunks).toString("utf8"),
                  }
                : {}),
            });
          });
        }),
      catch: (err) =>
        new ConfigError({
          message: `Failed launching '${command}' for '${relativePath}' in skill '${resolved.qualifiedName}': ${err instanceof Error ? err.message : String(err)}`,
        }),
    }).pipe(
      Effect.ensuring(
        Effect.promise(async () => {
          if (lease) {
            await removeContainedInternalCachePath(lease.leasePath, lease.activeRunsDir).catch(
              () => undefined,
            );
          }
        }),
      ),
    );

    let finalStderr = execRes.stderr;
    if (invocation.usedBunToNodeFallback && execRes.exitCode !== 0) {
      const usesBunApis = yield* Effect.promise(async () => {
        let fh: fsp.FileHandle | null = null;
        try {
          fh = await fsp.open(pinnedScriptPath, "r");
          const buf = Buffer.alloc(256 * 1024);
          const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
          return detectBunSpecificRuntimeUsage(buf.subarray(0, bytesRead).toString("utf8"));
        } catch {
          return false;
        } finally {
          if (fh) {
            await fh.close().catch(() => undefined);
          }
        }
      });
      if (usesBunApis) {
        const hintLine = `[ntn-skills] Hint: '${relativePath}' ran under Node fallback because 'bun' was not found in PATH, and this script references Bun-specific runtime APIs (e.g. Bun.*, bun:*, or import.meta.dir).\n`;
        if (capture) {
          const prev = finalStderr ?? "";
          finalStderr =
            prev.endsWith("\n") || !prev ? `${prev}${hintLine}` : `${prev}\n${hintLine}`;
        } else {
          process.stderr.write(hintLine);
        }
      }
    }

    return {
      skillName: resolved.entry.name,
      qualifiedName: resolved.qualifiedName,
      storeDir: pinnedStoreDir,
      scriptPath: pinnedScriptPath,
      relativePath,
      command,
      commandArgs,
      exitCode: execRes.exitCode,
      signal: execRes.signal,
      ...(execRes.stdout !== undefined ? { stdout: execRes.stdout } : {}),
      ...(finalStderr !== undefined ? { stderr: finalStderr } : {}),
      ...(resolved.resolvedFromAlias ? { resolvedFromAlias: resolved.resolvedFromAlias } : {}),
    };
  });
}
