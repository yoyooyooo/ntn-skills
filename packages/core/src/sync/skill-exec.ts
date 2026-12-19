import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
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
  if (lower.endsWith(".ts") || lower.endsWith(".mts") || lower.endsWith(".tsx")) {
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
    let command: string;
    let commandArgs: string[];

    if (explicitRunner) {
      command = explicitRunner;
      commandArgs = [pinnedScriptPath, ...passthrough];
    } else {
      const hasCustomShebangEnv = Boolean(
        parsedShebang &&
          (parsedShebang.clearEnv ||
            (parsedShebang.unsetEnv && parsedShebang.unsetEnv.length > 0) ||
            (parsedShebang.env && Object.keys(parsedShebang.env).length > 0)),
      );
      if (
        process.platform !== "win32" &&
        resolved.executable &&
        parsedShebang !== null &&
        !hasCustomShebangEnv
      ) {
        command = pinnedScriptPath;
        commandArgs = [...passthrough];
      } else if (parsedShebang !== null) {
        command = parsedShebang.command;
        commandArgs = [...parsedShebang.prefixArgs, pinnedScriptPath, ...passthrough];
      } else {
        const byExt = inferInterpreterByExtension(pinnedScriptPath);
        if (byExt) {
          command = byExt.command;
          commandArgs = [...byExt.prefixArgs, pinnedScriptPath, ...passthrough];
        } else if (process.platform !== "win32" && resolved.executable) {
          command = pinnedScriptPath;
          commandArgs = [...passthrough];
        } else {
          return yield* Effect.fail(
            new ConfigError({
              message: `Cannot infer interpreter for '${relativePath}' in skill '${resolved.qualifiedName}' (file has neither a shebang nor a standard script extension); pass '--runner <program>' or mark it executable via 'ntn-skills edit'.`,
            }),
          );
        }
      }
    }

    const baseEnv: NodeJS.ProcessEnv = parsedShebang?.clearEnv ? {} : { ...process.env };
    for (const k of parsedShebang?.unsetEnv ?? []) {
      Reflect.deleteProperty(baseEnv, k);
    }
    if (parsedShebang?.env) {
      Object.assign(baseEnv, parsedShebang.env);
    }
    Reflect.deleteProperty(baseEnv, "NTN_SKILL_REQUIRES_JSON");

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
      ...(execRes.stderr !== undefined ? { stderr: execRes.stderr } : {}),
      ...(resolved.resolvedFromAlias ? { resolvedFromAlias: resolved.resolvedFromAlias } : {}),
    };
  });
}
