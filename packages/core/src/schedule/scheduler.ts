import { spawn } from "node:child_process";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as nodePath from "node:path";
import { fileURLToPath } from "node:url";
import { Clock, Effect } from "effect";
import {
  AuthError,
  ConfigError,
  type ConflictError,
  type NotFoundError,
  type NotionApiError,
  type PreviewDriftError,
  StoreError,
  type UpstreamError,
  classifyErrorExitCode,
  isStoreLockTimeoutError,
} from "../domain/errors.ts";
import { assertWritableConfigOrFail, isReadonlyMode, sha256Hex } from "../domain/policy.ts";
import {
  type UpstreamBatchReport,
  cleanWorkdirsWithReportCommand,
  upstreamCheckOrApplyCommand,
} from "../edit/edit-engine.ts";
import type { NotionPort } from "../notion/notion-client.ts";
import {
  type CredentialsInspection,
  inspectCredentialsStatus,
  readStoredCredentials,
  writeStoredCredentials,
} from "../store/credentials.ts";
import {
  StorePort,
  assertTestModeSafeTargetPath,
  atomicReplaceDirectorySymlink,
  atomicWriteJson,
  currentHomeDir,
  currentXdgCacheHome,
  currentXdgConfigHome,
  currentXdgDataHome,
  currentXdgStateHome,
  moveToSystemTrash,
  removeContainedInternalCachePath,
  resolveHomePath,
} from "../store/store.ts";
import {
  type ScheduledSyncLastReport,
  gcCommand,
  loadResolvedLibrary,
  syncCommand,
} from "../sync/sync-engine.ts";
import type { UpstreamPort } from "../upstream/upstream.ts";

export type ScheduledJobKind = "sync" | "sync-full" | "upstream";
export type ScheduleExportTarget = "dagu" | "github-actions" | "crontab";

const DEFAULT_MAX_LOG_BYTES = 2 * 1024 * 1024; // 2 MiB active + 2 MiB .1 = 4 MiB hard cap

const LEGACY_DARWIN_LABELS = ["com.yoyo.ntn-skills-sync", "com.yoyo.ntn-skills-sync-full"] as const;

const MANAGED_UNITS: ReadonlyArray<{
  readonly job: ScheduledJobKind;
  readonly darwinLabel: string;
  readonly systemdUnit: string;
}> = [
  {
    job: "sync",
    darwinLabel: "io.ntn-skills.sync",
    systemdUnit: "ntn-skills-sync",
  },
  {
    job: "sync-full",
    darwinLabel: "io.ntn-skills.sync-full",
    systemdUnit: "ntn-skills-sync-full",
  },
  {
    job: "upstream",
    darwinLabel: "io.ntn-skills.upstream",
    systemdUnit: "ntn-skills-upstream",
  },
];

export interface ScheduledRunResult {
  readonly job: ScheduledJobKind;
  readonly ok: boolean;
  readonly exitCode: 0 | 1 | 2 | 3 | 75;
  readonly durationMs: number;
  readonly logFile: string;
  readonly summary: string;
  readonly syncReport?: ScheduledSyncLastReport;
  readonly upstreamReport?: UpstreamBatchReport;
}

export interface InstallScheduleOptions {
  readonly syncEvery?: string;
  readonly fullAt?: string;
  readonly upstreamEvery?: string;
  readonly libraryId?: string;
  readonly platformOverride?: "darwin" | "linux";
  readonly launchAgentsDir?: string;
  readonly systemdUserDir?: string;
  readonly binLinkPath?: string;
  readonly skipOsActivation?: boolean;
  readonly skipPreflight?: boolean;
}

export interface InstallScheduleResult {
  readonly platform: "darwin" | "linux";
  readonly libraryId: string;
  readonly runtimeRoot: string;
  readonly usedReleaseCopy: boolean;
  readonly wrapperPath: string;
  readonly binLinkPath: string;
  readonly credentialsPath: string;
  readonly installedUnits: ReadonlyArray<string>;
  readonly retiredUnits: ReadonlyArray<string>;
  readonly syncIntervalSec: number;
  readonly fullAt: string;
  readonly upstreamIntervalSec: number | null;
}

export interface ScheduleUnitStatus {
  readonly job: ScheduledJobKind;
  readonly label: string;
  readonly unitPath: string;
  readonly installed: boolean;
  readonly active: boolean;
}

export interface ScheduleStatusReport {
  readonly platform: string;
  readonly wrapperPath: string;
  readonly wrapperExists: boolean;
  readonly binLinkPath: string;
  readonly binLinkTarget: string | null;
  readonly credentials: CredentialsInspection;
  readonly units: ReadonlyArray<ScheduleUnitStatus>;
  readonly logs: {
    readonly syncLogPath: string;
    readonly syncLogBytes: number;
    readonly syncLastLine: string | null;
    readonly lastSyncReport: ScheduledSyncLastReport | null;
    readonly upstreamLogPath: string;
    readonly upstreamLogBytes: number;
    readonly upstreamLastLine: string | null;
    readonly lastUpstreamReport: {
      readonly finishedAt: string;
      readonly checked: number;
      readonly applied: number;
      readonly failed: number;
      readonly recommendedExitCode: number;
    } | null;
  };
}

export function parseDurationSeconds(spec: string): Effect.Effect<number, ConfigError> {
  const m = spec
    .trim()
    .toLowerCase()
    .match(/^(\d+)\s*(s|m|h|d)?$/);
  if (!m) {
    return Effect.fail(
      new ConfigError({
        message: `Invalid duration '${spec}'. Expected formats like '12m', '1h', '90s', or '1d'.`,
      }),
    );
  }
  const value = Number(m[1]);
  const unit = m[2] ?? "s";
  const mult = unit === "d" ? 86_400 : unit === "h" ? 3_600 : unit === "m" ? 60 : 1;
  const totalSec = value * mult;
  if (!Number.isSafeInteger(totalSec) || totalSec < 60) {
    return Effect.fail(
      new ConfigError({
        message: `Schedule interval '${spec}' (${totalSec}s) must be at least 60s.`,
      }),
    );
  }
  return Effect.succeed(totalSec);
}

export function parseDailyClock(
  spec: string,
): Effect.Effect<
  { readonly hour: number; readonly minute: number; readonly normalized: string },
  ConfigError
> {
  const m = spec.trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) {
    return Effect.fail(
      new ConfigError({
        message: `Invalid daily clock '${spec}'. Expected HH:MM (24-hour format, e.g. '04:12').`,
      }),
    );
  }
  const hour = Number(m[1]);
  const minute = Number(m[2]);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    return Effect.fail(
      new ConfigError({
        message: `Daily clock '${spec}' out of range (00:00..23:59).`,
      }),
    );
  }
  return Effect.succeed({
    hour,
    minute,
    normalized: `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`,
  });
}

export { classifyErrorExitCode, isStoreLockTimeoutError };

export async function appendBoundedJobLog(
  logFile: string,
  line: string,
  maxBytes = DEFAULT_MAX_LOG_BYTES,
): Promise<void> {
  assertTestModeSafeTargetPath(logFile, "append-job-log");
  await fsp.mkdir(nodePath.dirname(logFile), { recursive: true });
  const st = await fsp.stat(logFile).catch(() => null);
  if (st && st.size >= maxBytes) {
    await fsp.rename(logFile, `${logFile}.1`).catch(() => undefined);
  }
  const normalized = line.endsWith("\n") ? line : `${line}\n`;
  await fsp.appendFile(logFile, normalized, "utf8");
}

function execSubprocess(
  bin: string,
  args: ReadonlyArray<string>,
  opts?: {
    readonly cwd?: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly timeoutMs?: number;
  },
): Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }> {
  const timeoutMs = opts?.timeoutMs ?? 30_000;
  return new Promise((resolve, reject) => {
    const baseEnv = opts?.env ?? process.env;
    const child = spawn(bin, [...args], {
      cwd: opts?.cwd,
      env: opts?.cwd ? { ...baseEnv, PWD: opts.cwd } : baseEnv,
      stdio: ["ignore", "pipe", "pipe"],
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
    child.stdout.on("data", (d) => {
      stdout += d;
    });
    child.stderr.on("data", (d) => {
      stderr += d;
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

export function runScheduledJobCommand(args: {
  readonly job: ScheduledJobKind;
  readonly libraryId?: string;
  readonly includeManual?: boolean;
  readonly maxSources?: number;
  readonly timeoutSec?: number;
  readonly strictDrift?: boolean;
  readonly maxLogBytes?: number;
}): Effect.Effect<ScheduledRunResult, StoreError, NotionPort | StorePort | UpstreamPort> {
  return Effect.gen(function* () {
    const store = yield* StorePort;
    const logsDir = nodePath.join(store.paths.homeDir, "logs");
    const logFile =
      args.job === "upstream"
        ? nodePath.join(logsDir, "upstream.log")
        : nodePath.join(logsDir, "sync.log");
    const maxBytes = args.maxLogBytes ?? DEFAULT_MAX_LOG_BYTES;

    const startedMs = yield* Clock.currentTimeMillis;
    const startedIso = new Date(startedMs).toISOString();
    const syncLastReportFile = nodePath.join(logsDir, "sync-last-report.json");
    const prevCaller = process.env.NTN_SKILLS_CALLER;
    process.env.NTN_SKILLS_CALLER = `schedule-${args.job}`;

    yield* Effect.promise(() =>
      appendBoundedJobLog(logFile, `[${startedIso}] start job=${args.job}`, maxBytes).catch(
        () => undefined,
      ),
    );

    const outcome = yield* Effect.gen(function* () {
      if (args.job === "sync") {
        const res = yield* syncCommand({
          ...(args.libraryId ? { libraryId: args.libraryId } : {}),
          full: false,
          dedupeWindowMs: 5_000,
          coalesceOnLockContention: true,
        });
        const finishedMs = yield* Clock.currentTimeMillis;
        const finishedAt = new Date(finishedMs).toISOString();
        const durationMs = finishedMs - startedMs;
        const warnSuffix = res.warnings.length > 0 ? ` warnings=${res.warnings.length}` : "";
        const summary = res.coalesced
          ? `coalesced library=${res.libraryId} catalog=${res.catalogCount}`
          : `library=${res.libraryId} catalog=${res.catalogCount} materialized=${res.materializedCount} exported=${res.exportedCount}${warnSuffix}`;
        const syncReport: ScheduledSyncLastReport = {
          job: "sync",
          libraryId: res.libraryId,
          startedAt: startedIso,
          finishedAt,
          durationMs,
          ok: true,
          exitCode: 0,
          coalesced: res.coalesced,
          full: res.full,
          catalogCount: res.catalogCount,
          materializedCount: res.materializedCount,
          exportedCount: res.exportedCount,
          prunedCount: res.prunedCount,
          warningsCount: res.warnings.length,
          warnings: res.warnings,
          summary,
        };
        yield* Effect.promise(() =>
          atomicWriteJson(syncLastReportFile, syncReport).catch(() => undefined),
        );
        return {
          job: args.job,
          ok: true,
          exitCode: 0 as const,
          durationMs,
          logFile,
          summary,
          syncReport,
        };
      }

      if (args.job === "sync-full") {
        const res = yield* syncCommand({
          ...(args.libraryId ? { libraryId: args.libraryId } : {}),
          full: true,
          dedupeWindowMs: 0,
        });
        const curCfg = yield* store.readConfig().pipe(Effect.catch(() => Effect.succeed(null)));
        const cleanRep = isReadonlyMode(curCfg)
          ? { dryRun: false, cleaned: [], skippedDirty: [], warnings: [] }
          : yield* cleanWorkdirsWithReportCommand({
              olderThanDays: 7,
              libraryId: res.libraryId,
            });
        const gcRep = yield* gcCommand({
          ...(args.libraryId ? { libraryId: args.libraryId } : {}),
          graceHours: 24,
          gitGc: true,
        });
        const finishedMs = yield* Clock.currentTimeMillis;
        const finishedAt = new Date(finishedMs).toISOString();
        const durationMs = finishedMs - startedMs;
        const combinedWarnings = [...res.warnings, ...cleanRep.warnings, ...gcRep.warnings];
        const dirtySuffix =
          cleanRep.skippedDirty.length > 0
            ? ` skippedDirtyWorkdirs=${cleanRep.skippedDirty.length}`
            : "";
        const gcSuffix =
          gcRep.items.length > 0 || gcRep.freedBytes > 0
            ? ` gcReclaimed=${gcRep.items.length} gcFreedBytes=${gcRep.freedBytes}`
            : "";
        const warnSuffix =
          combinedWarnings.length > 0 ? ` warnings=${combinedWarnings.length}` : "";
        const summary = `library=${res.libraryId} catalog=${res.catalogCount} materialized=${res.materializedCount} exported=${res.exportedCount} pruned=${res.prunedCount} cleanedWorkdirs=${cleanRep.cleaned.length}${dirtySuffix}${gcSuffix}${warnSuffix}`;
        const syncReport: ScheduledSyncLastReport = {
          job: "sync-full",
          libraryId: res.libraryId,
          startedAt: startedIso,
          finishedAt,
          durationMs,
          ok: true,
          exitCode: 0,
          coalesced: res.coalesced,
          full: res.full,
          catalogCount: res.catalogCount,
          materializedCount: res.materializedCount,
          exportedCount: res.exportedCount,
          prunedCount: res.prunedCount,
          cleanedWorkdirs: cleanRep.cleaned.length,
          skippedDirtyWorkdirs: cleanRep.skippedDirty.length,
          gcReclaimed: gcRep.items.length,
          gcFreedBytes: gcRep.freedBytes,
          warningsCount: combinedWarnings.length,
          warnings: combinedWarnings,
          summary,
        };
        yield* Effect.promise(() =>
          atomicWriteJson(syncLastReportFile, syncReport).catch(() => undefined),
        );
        return {
          job: args.job,
          ok: true,
          exitCode: 0 as const,
          durationMs,
          logFile,
          summary,
          syncReport,
        };
      }

      const reportFile = nodePath.join(logsDir, "upstream-last-report.json");
      const effectiveMaxSources =
        args.maxSources !== undefined ? args.maxSources : args.includeManual ? undefined : 10;
      const rep = yield* upstreamCheckOrApplyCommand({
        apply: true,
        ...(args.includeManual ? { includeManual: true, syncLocal: true } : {}),
        ...(args.libraryId ? { libraryId: args.libraryId } : {}),
        ...(effectiveMaxSources !== undefined ? { maxSources: effectiveMaxSources } : {}),
        timeoutSec: args.timeoutSec ?? 600,
        strictDrift: args.strictDrift ?? false,
        reportFile,
      });
      const summary = `library=${rep.libraryId} checked=${rep.checked} upToDate=${rep.upToDate} applied=${rep.applied} skippedLimit=${rep.skippedLimit} failed=${rep.failed} drift=${rep.driftWarningsCount}`;
      return {
        job: args.job,
        ok: rep.recommendedExitCode === 0,
        exitCode: rep.recommendedExitCode,
        durationMs: (yield* Clock.currentTimeMillis) - startedMs,
        logFile,
        summary,
        upstreamReport: rep,
      };
    }).pipe(
      Effect.catch(
        (
          err:
            | ConfigError
            | NotFoundError
            | ConflictError
            | NotionApiError
            | AuthError
            | UpstreamError
            | StoreError
            | PreviewDriftError,
        ) =>
          Effect.gen(function* () {
            const code = classifyErrorExitCode(err);
            const failedAtMs = yield* Clock.currentTimeMillis;
            const failedAtIso = new Date(failedAtMs).toISOString();
            const durationMs = failedAtMs - startedMs;
            let syncReport: ScheduledSyncLastReport | undefined;
            if (args.job === "sync" || args.job === "sync-full") {
              syncReport = {
                job: args.job,
                libraryId: args.libraryId ?? null,
                startedAt: startedIso,
                finishedAt: failedAtIso,
                durationMs,
                ok: false,
                exitCode: code,
                warningsCount: 0,
                warnings: [],
                summary: err.message,
                error: err.message,
              };
              yield* Effect.promise(() =>
                atomicWriteJson(syncLastReportFile, syncReport!).catch(() => undefined),
              );
            }
            return {
              job: args.job,
              ok: false,
              exitCode: code,
              durationMs,
              logFile,
              summary: err.message,
              ...(syncReport ? { syncReport } : {}),
            } satisfies ScheduledRunResult;
          }),
      ),
    );

    if (prevCaller === undefined) {
      Reflect.deleteProperty(process.env, "NTN_SKILLS_CALLER");
    } else {
      process.env.NTN_SKILLS_CALLER = prevCaller;
    }

    const finishedIso = new Date(yield* Clock.currentTimeMillis).toISOString();
    yield* Effect.promise(() =>
      appendBoundedJobLog(
        logFile,
        `[${finishedIso}] ${outcome.ok ? "done" : "error"} job=${args.job} exit=${outcome.exitCode} durationMs=${outcome.durationMs} ${outcome.summary}`,
        maxBytes,
      ).catch(() => undefined),
    );

    return outcome;
  });
}

export function isMacOsTccProtectedPath(absPath: string, safeHomeDir: string): boolean {
  const norm = nodePath.resolve(absPath);
  const normSafe = nodePath.resolve(safeHomeDir);
  if (norm === normSafe || norm.startsWith(`${normSafe}${nodePath.sep}`)) {
    return false;
  }
  const home = process.env.HOME?.trim() || os.homedir();
  const protectedRoots = ["Documents", "Desktop", "Downloads"].map((d) => nodePath.join(home, d));
  return protectedRoots.some((r) => norm === r || norm.startsWith(`${r}${nodePath.sep}`));
}

async function writeFileIfChanged(
  destPath: string,
  bytes: Uint8Array | string,
  mode?: number,
): Promise<boolean> {
  const buf = typeof bytes === "string" ? Buffer.from(bytes, "utf8") : Buffer.from(bytes);
  const existing = await fsp.readFile(destPath).catch(() => null);
  if (existing && Buffer.compare(existing, buf) === 0) {
    if (mode !== undefined && process.platform !== "win32") {
      const st = await fsp.stat(destPath).catch(() => null);
      if (st && (st.mode & 0o777) !== mode) {
        await fsp.chmod(destPath, mode);
      }
    }
    return false;
  }
  await fsp.mkdir(nodePath.dirname(destPath), { recursive: true });
  await fsp.writeFile(destPath, buf);
  if (mode !== undefined && process.platform !== "win32") {
    await fsp.chmod(destPath, mode);
  }
  return true;
}

async function listRelativeFilesRecursive(rootDir: string, rel = ""): Promise<string[]> {
  const abs = rel ? nodePath.join(rootDir, rel) : rootDir;
  const entries = await fsp.readdir(abs, { withFileTypes: true }).catch(() => []);
  const out: string[] = [];
  for (const e of entries) {
    if (e.name === ".DS_Store" || e.name === "node_modules" || e.name === "dist") continue;
    const nextRel = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) {
      out.push(...(await listRelativeFilesRecursive(rootDir, nextRel)));
    } else if (e.isFile()) {
      out.push(nextRel);
    }
  }
  return out;
}

export async function syncReleaseSnapshotIdempotent(
  sourceRepoRoot: string,
  releaseRoot: string,
  bunBin: string,
): Promise<void> {
  await fsp.mkdir(releaseRoot, { recursive: true });

  const staticFiles = [
    "package.json",
    "bun.lock",
    "tsconfig.base.json",
    "packages/core/package.json",
    "packages/core/tsconfig.json",
    "packages/cli/package.json",
    "packages/cli/tsconfig.json",
    "packages/pi-extension/package.json",
    "packages/pi-extension/tsconfig.json",
  ];

  for (const rel of staticFiles) {
    const src = nodePath.join(sourceRepoRoot, rel);
    const bytes = await fsp.readFile(src).catch(() => null);
    if (bytes) {
      await writeFileIfChanged(nodePath.join(releaseRoot, rel), bytes, 0o644);
    }
  }

  for (const pkg of ["core", "cli", "pi-extension"]) {
    const srcDir = nodePath.join(sourceRepoRoot, "packages", pkg, "src");
    const dstDir = nodePath.join(releaseRoot, "packages", pkg, "src");
    const wantedRels = new Set(await listRelativeFilesRecursive(srcDir));
    for (const rel of wantedRels) {
      const srcFile = nodePath.join(srcDir, rel);
      const [bytes, st] = await Promise.all([fsp.readFile(srcFile), fsp.stat(srcFile)]);
      await writeFileIfChanged(
        nodePath.join(dstDir, rel),
        bytes,
        (st.mode & 0o111) !== 0 ? 0o755 : 0o644,
      );
    }
    const existingRels = await listRelativeFilesRecursive(dstDir);
    for (const rel of existingRels) {
      if (!wantedRels.has(rel)) {
        await moveToSystemTrash(nodePath.join(dstDir, rel)).catch(() => undefined);
      }
    }
    // Retire stale build artifacts or legacy scripts inside releaseRoot if present
    const staleDist = nodePath.join(releaseRoot, "packages", pkg, "dist");
    if (
      await fsp
        .stat(staleDist)
        .then(() => true)
        .catch(() => false)
    ) {
      await moveToSystemTrash(staleDist).catch(() => undefined);
    }
  }

  // Sync bundled self-management skills (`skills/**`) into releaseRoot
  const srcSkillsDir = nodePath.join(sourceRepoRoot, "skills");
  const dstSkillsDir = nodePath.join(releaseRoot, "skills");
  const wantedSkillRels = new Set(await listRelativeFilesRecursive(srcSkillsDir));
  for (const rel of wantedSkillRels) {
    const srcFile = nodePath.join(srcSkillsDir, rel);
    const [bytes, st] = await Promise.all([fsp.readFile(srcFile), fsp.stat(srcFile)]);
    await writeFileIfChanged(
      nodePath.join(dstSkillsDir, rel),
      bytes,
      (st.mode & 0o111) !== 0 ? 0o755 : 0o644,
    );
  }
  for (const rel of await listRelativeFilesRecursive(dstSkillsDir)) {
    if (!wantedSkillRels.has(rel)) {
      await moveToSystemTrash(nodePath.join(dstSkillsDir, rel)).catch(() => undefined);
    }
  }

  // Retire untracked CLI build-artifact assets (`packages/cli/assets`) if present in releaseRoot;
  // `releaseRoot/skills/ntn-skills/SKILL.md` is synced directly above and read as SSoT by `readBundledSkill()`.
  const staleCliAssets = nodePath.join(releaseRoot, "packages", "cli", "assets");
  if (
    await fsp
      .lstat(staleCliAssets)
      .then(() => true)
      .catch(() => false)
  ) {
    await moveToSystemTrash(staleCliAssets).catch(() => undefined);
  }

  // Only prune legacy non-git snapshot `scripts/` (never dirty a git-backed releaseRoot created by install.sh)
  const isGitBackedRelease = await fsp
    .stat(nodePath.join(releaseRoot, ".git"))
    .then(() => true)
    .catch(() => false);
  const staleScripts = nodePath.join(releaseRoot, "scripts");
  if (
    !isGitBackedRelease &&
    (await fsp
      .stat(staleScripts)
      .then(() => true)
      .catch(() => false))
  ) {
    await moveToSystemTrash(staleScripts).catch(() => undefined);
  }

  // Ensure dependencies exist in releaseRoot without redundant installs on unchanged bun.lock
  const lockBytes = await fsp.readFile(nodePath.join(sourceRepoRoot, "bun.lock")).catch(() => null);
  const lockSha = lockBytes ? sha256Hex(lockBytes) : "no-lock";
  const markerPath = nodePath.join(releaseRoot, ".bun-lock.sha256");
  const prevSha = (await fsp.readFile(markerPath, "utf8").catch(() => "")).trim();
  const hasNodeModules = await fsp
    .stat(nodePath.join(releaseRoot, "node_modules"))
    .then((s) => s.isDirectory())
    .catch(() => false);
  const [hasLegacyTs, hasLegacyBiome] = await Promise.all([
    fsp
      .lstat(nodePath.join(releaseRoot, "node_modules", "typescript"))
      .then(() => true)
      .catch(() => false),
    fsp
      .lstat(nodePath.join(releaseRoot, "node_modules", "@biomejs"))
      .then(() => true)
      .catch(() => false),
  ]);
  const hasLegacyDevDeps = hasLegacyTs || hasLegacyBiome;

  if (!hasNodeModules || prevSha !== lockSha || hasLegacyDevDeps) {
    if (hasNodeModules) {
      for (const relNm of [
        "node_modules",
        nodePath.join("packages", "cli", "node_modules"),
        nodePath.join("packages", "core", "node_modules"),
        nodePath.join("packages", "pi-extension", "node_modules"),
      ]) {
        await removeContainedInternalCachePath(
          nodePath.join(releaseRoot, relNm),
          releaseRoot,
        ).catch(() => undefined);
      }
    }
    const installRes = await execSubprocess(
      bunBin,
      ["install", "--frozen-lockfile", "--production"],
      {
        cwd: releaseRoot,
        timeoutMs: 120_000,
      },
    );
    if (installRes.code !== 0) {
      throw new Error(
        `bun install in ${releaseRoot} failed (exit ${installRes.code}): ${installRes.stderr.trim()}`,
      );
    }
  }
  // Ensure host-provided Pi peer packages (e.g. `typebox`) never linger as duplicate copies in releaseRoot
  for (const relPeer of [
    nodePath.join(releaseRoot, "packages", "pi-extension", "node_modules", "typebox"),
    nodePath.join(releaseRoot, "node_modules", "typebox"),
  ]) {
    if (
      await fsp
        .lstat(relPeer)
        .then(() => true)
        .catch(() => false)
    ) {
      await moveToSystemTrash(relPeer).catch(() => undefined);
    }
  }
  await slimReleaseRuntimeNodeModules(releaseRoot);
  await writeFileIfChanged(markerPath, `${lockSha}\n`, 0o644);
}

async function slimReleaseRuntimeNodeModules(releaseRoot: string): Promise<void> {
  const nodeModulesRoot = nodePath.join(releaseRoot, "node_modules");
  const hasNm = await fsp
    .lstat(nodeModulesRoot)
    .then((s) => s.isDirectory())
    .catch(() => false);
  if (!hasNm) return;

  const corePkgDir = nodePath.join(releaseRoot, "packages", "core");
  const coreLinkPath = nodePath.join(nodeModulesRoot, "@ntn-skills", "core");
  const [hasCorePkg, hasResolvedCoreTarget] = await Promise.all([
    fsp
      .lstat(corePkgDir)
      .then((s) => s.isDirectory())
      .catch(() => false),
    fsp
      .stat(coreLinkPath)
      .then((s) => s.isDirectory())
      .catch(() => false),
  ]);
  if (hasCorePkg && !hasResolvedCoreTarget) {
    await atomicReplaceDirectorySymlink(corePkgDir, coreLinkPath).catch(() => undefined);
  }

  const bunStoreRoot = nodePath.join(nodeModulesRoot, ".bun");
  const bunEntries = await fsp.readdir(bunStoreRoot, { withFileTypes: true }).catch(() => []);
  for (const entry of bunEntries) {
    if (!entry.isDirectory()) continue;
    const pkgStoreDir = nodePath.join(bunStoreRoot, entry.name);
    if (entry.name.startsWith("typebox@")) {
      await removeContainedInternalCachePath(pkgStoreDir, bunStoreRoot).catch(() => undefined);
      continue;
    }
    if (entry.name.startsWith("effect@") || entry.name.startsWith("@effect+")) {
      const innerNm = nodePath.join(pkgStoreDir, "node_modules");
      for (const relDrop of [
        "effect/src",
        "effect/ai-docs",
        "@effect/platform-node/src",
        "@effect/platform-node/ai-docs",
        "@effect/platform-node-shared/src",
        "@effect/platform-node-shared/ai-docs",
      ]) {
        const dropAbs = nodePath.join(innerNm, relDrop);
        await removeContainedInternalCachePath(dropAbs, pkgStoreDir).catch(() => undefined);
      }
    }
    await stripNonRuntimeTypeAndMapFiles(pkgStoreDir, bunStoreRoot);
  }
}

async function stripNonRuntimeTypeAndMapFiles(dirAbs: string, allowedRoot: string): Promise<void> {
  const entries = await fsp.readdir(dirAbs, { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    const full = nodePath.join(dirAbs, e.name);
    if (e.isDirectory()) {
      await stripNonRuntimeTypeAndMapFiles(full, allowedRoot);
    } else if (
      e.isFile() &&
      (e.name.endsWith(".d.ts") ||
        e.name.endsWith(".d.ts.map") ||
        e.name.endsWith(".js.map") ||
        e.name.endsWith(".ts.map"))
    ) {
      await removeContainedInternalCachePath(full, allowedRoot).catch(() => undefined);
    }
  }
}

function escapeXml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderLaunchdPlist(args: {
  readonly label: string;
  readonly programArgs: ReadonlyArray<string>;
  readonly startIntervalSec?: number;
  readonly calendarClock?: { readonly hour: number; readonly minute: number };
  readonly runAtLoad: boolean;
  readonly errLogPath: string;
}): string {
  const progItems = args.programArgs
    .map((a) => `      <string>${escapeXml(a)}</string>`)
    .join("\n");
  const triggerXml =
    args.startIntervalSec !== undefined
      ? `    <key>StartInterval</key>\n    <integer>${args.startIntervalSec}</integer>`
      : `    <key>StartCalendarInterval</key>\n    <dict>\n      <key>Hour</key>\n      <integer>${args.calendarClock!.hour}</integer>\n      <key>Minute</key>\n      <integer>${args.calendarClock!.minute}</integer>\n    </dict>`;

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "  <dict>",
    "    <key>Label</key>",
    `    <string>${escapeXml(args.label)}</string>`,
    "    <key>ProgramArguments</key>",
    "    <array>",
    progItems,
    "    </array>",
    triggerXml,
    "    <key>RunAtLoad</key>",
    args.runAtLoad ? "    <true/>" : "    <false/>",
    "    <key>ProcessType</key>",
    "    <string>Background</string>",
    "    <key>StandardOutPath</key>",
    `    <string>${escapeXml(args.errLogPath)}</string>`,
    "    <key>StandardErrorPath</key>",
    `    <string>${escapeXml(args.errLogPath)}</string>`,
    "  </dict>",
    "</plist>",
    "",
  ].join("\n");
}

function renderSystemdUnitPair(args: {
  readonly unitBase: string;
  readonly description: string;
  readonly execCommand: string;
  readonly onUnitActiveSec?: number;
  readonly calendarClock?: string;
}): { readonly service: string; readonly timer: string } {
  const service = [
    "[Unit]",
    `Description=${args.description}`,
    "",
    "[Service]",
    "Type=oneshot",
    `ExecStart=${args.execCommand}`,
    "",
  ].join("\n");

  const timerSpec =
    args.onUnitActiveSec !== undefined
      ? `OnStartupSec=30s\nOnUnitActiveSec=${args.onUnitActiveSec}s`
      : `OnCalendar=*-*-* ${args.calendarClock}:00\nPersistent=true`;

  const timer = [
    "[Unit]",
    `Description=Timer for ${args.description}`,
    "",
    "[Timer]",
    timerSpec,
    "",
    "[Install]",
    "WantedBy=timers.target",
    "",
  ].join("\n");

  return { service, timer };
}

function resolveRepoRootFromModule(): string {
  const here = nodePath.dirname(fileURLToPath(import.meta.url));
  return nodePath.resolve(here, "../../../../");
}

export function installScheduleCommand(
  args?: InstallScheduleOptions,
): Effect.Effect<
  InstallScheduleResult,
  ConfigError | NotFoundError | AuthError | ConflictError | StoreError,
  StorePort
> {
  return Effect.gen(function* () {
    const store = yield* StorePort;
    const preflightCfg = yield* store.readConfig().pipe(Effect.catch(() => Effect.succeed(null)));
    yield* assertWritableConfigOrFail(preflightCfg, "schedule install");
    const { libraryId } = yield* loadResolvedLibrary(args?.libraryId);

    const syncIntervalSec = yield* parseDurationSeconds(args?.syncEvery ?? "12m");
    const fullClock = yield* parseDailyClock(args?.fullAt ?? "04:12");
    const upstreamIntervalSec = args?.upstreamEvery
      ? yield* parseDurationSeconds(args.upstreamEvery)
      : null;

    const rawPlatform = args?.platformOverride ?? process.platform;
    if (rawPlatform !== "darwin" && rawPlatform !== "linux") {
      return yield* Effect.fail(
        new ConfigError({
          message: `Unsupported OS platform '${rawPlatform}' for native schedule install. Use 'ntn-skills schedule export crontab' or 'dagu' instead.`,
        }),
      );
    }
    const platform: "darwin" | "linux" = rawPlatform;

    // 1) Persist headless credentials safely (0600) if present in current environment
    const credPath = yield* Effect.tryPromise({
      try: async () => {
        const stored = await readStoredCredentials(store.paths.configPath);
        const envNotion = (process.env.NOTION_TOKEN ?? process.env.NOTION_API_TOKEN ?? "").trim();
        let envGithub = (process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN ?? "").trim();
        if (!envGithub && !stored.githubToken) {
          const ghRes = await execSubprocess("gh", ["auth", "token"], { timeoutMs: 5_000 }).catch(
            () => null,
          );
          if (ghRes && ghRes.code === 0 && ghRes.stdout.trim()) {
            envGithub = ghRes.stdout.trim();
          }
        }
        const finalNotion = envNotion || stored.notionToken;
        const finalGithub = envGithub || stored.githubToken;
        if (finalNotion || finalGithub) {
          return await writeStoredCredentials({
            ...(finalNotion ? { notionToken: finalNotion } : {}),
            ...(finalGithub ? { githubToken: finalGithub } : {}),
            configPath: store.paths.configPath,
          });
        }
        return (await inspectCredentialsStatus(store.paths.configPath)).path;
      },
      catch: (e) =>
        (e as { _tag?: string })?._tag === "ConflictError"
          ? (e as ConflictError)
          : new StoreError({ message: `Failed persisting headless credentials: ${String(e)}` }),
    });

    // 2) Prepare TCC-safe runtime root & wrapper script
    const sourceRepoRoot = resolveRepoRootFromModule();
    const runtimeBin = process.execPath;
    const needReleaseCopy =
      platform === "darwin" && isMacOsTccProtectedPath(sourceRepoRoot, store.paths.homeDir);
    const runtimeRoot = needReleaseCopy
      ? nodePath.join(store.paths.homeDir, "release")
      : sourceRepoRoot;

    if (needReleaseCopy) {
      yield* Effect.tryPromise({
        try: () => syncReleaseSnapshotIdempotent(sourceRepoRoot, runtimeRoot, runtimeBin),
        catch: (e) =>
          new StoreError({
            path: runtimeRoot,
            message: `Failed preparing TCC-safe release runtime at ${runtimeRoot}: ${String(e)}`,
          }),
      });
    }

    const entryBinTs = nodePath.join(runtimeRoot, "packages", "cli", "src", "bin.ts");
    const wrapperPath = nodePath.join(store.paths.homeDir, "bin", "ntn-skills");
    const binLinkPath = resolveHomePath(args?.binLinkPath ?? "~/.local/bin/ntn-skills");

    yield* Effect.tryPromise({
      try: async () => {
        assertTestModeSafeTargetPath(wrapperPath, "install-schedule-wrapper");
        assertTestModeSafeTargetPath(binLinkPath, "install-schedule-bin-link");
        const effectiveXdgData = currentXdgDataHome();
        const effectiveXdgConfig = currentXdgConfigHome();
        const xdgLines = [
          ...(process.env.XDG_DATA_HOME?.trim() || effectiveXdgData
            ? [`export XDG_DATA_HOME="\${XDG_DATA_HOME:-${effectiveXdgData}}"`]
            : []),
          ...(process.env.XDG_CONFIG_HOME?.trim() || effectiveXdgConfig
            ? [`export XDG_CONFIG_HOME="\${XDG_CONFIG_HOME:-${effectiveXdgConfig}}"`]
            : []),
        ];
        const wrapperContent = [
          "#!/usr/bin/env bash",
          "set -euo pipefail",
          'export PATH="/opt/zerobrew/prefix/bin:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:${PATH:-}"',
          ...xdgLines,
          `exec "${runtimeBin}" "${entryBinTs}" "$@"`,
          "",
        ].join("\n");
        await writeFileIfChanged(wrapperPath, wrapperContent, 0o755);

        await fsp.mkdir(nodePath.dirname(binLinkPath), { recursive: true });
        const stLink = await fsp.lstat(binLinkPath).catch(() => null);
        if (stLink) {
          const curTarget = stLink.isSymbolicLink()
            ? await fsp.readlink(binLinkPath).catch(() => "")
            : "";
          if (nodePath.resolve(nodePath.dirname(binLinkPath), curTarget) !== wrapperPath) {
            await moveToSystemTrash(binLinkPath);
            await fsp.symlink(wrapperPath, binLinkPath);
          }
        } else {
          await fsp.symlink(wrapperPath, binLinkPath);
        }
      },
      catch: (e) =>
        (e as { _tag?: string })?._tag === "ConflictError"
          ? (e as ConflictError)
          : new StoreError({
              path: wrapperPath,
              message: `Failed installing ntn-skills wrapper binary: ${String(e)}`,
            }),
    });

    // 3) Clean-room headless preflight (`env -i`) before activating background timers
    if (!args?.skipPreflight) {
      const preflight = yield* Effect.tryPromise({
        try: () => {
          const passthroughKeys = [
            "NTN_SKILLS_TEST_ONLY",
            "NTN_SKILLS_NOTION_API_BASE",
            "NTN_SKILLS_PROTECTED_LIBRARY_IDS",
            "NTN_SKILLS_TEST_LIBRARY_ID",
            "NTN_SKILLS_TRASH_DIR",
            "NTN_SKILLS_REAL_HOME",
          ] as const;
          const passthroughPairs = passthroughKeys.flatMap((k) => {
            const v = process.env[k]?.trim();
            return v ? [`${k}=${v}`] : [];
          });
          const cleanEnvArgs = [
            "-i",
            `HOME=${currentHomeDir()}`,
            `USER=${os.userInfo().username}`,
            "PATH=/usr/bin:/bin",
            `XDG_DATA_HOME=${currentXdgDataHome()}`,
            `XDG_CONFIG_HOME=${currentXdgConfigHome()}`,
            `XDG_STATE_HOME=${currentXdgStateHome()}`,
            `XDG_CACHE_HOME=${currentXdgCacheHome()}`,
            ...(process.env.NTN_SKILLS_HOME ? [`NTN_SKILLS_HOME=${store.paths.homeDir}`] : []),
            ...(process.env.NTN_SKILLS_CONFIG
              ? [`NTN_SKILLS_CONFIG=${store.paths.configPath}`]
              : []),
            ...passthroughPairs,
            wrapperPath,
            "schedule",
            "run",
            "sync",
            "--json",
            ...(args?.libraryId ? ["--library", libraryId] : []),
          ];
          return execSubprocess("/usr/bin/env", cleanEnvArgs, { timeoutMs: 45_000 });
        },
        catch: (e) =>
          new AuthError({
            provider: "notion",
            message: `Headless preflight failed to execute: ${String(e)}`,
          }),
      });

      if (preflight.code !== 0) {
        return yield* Effect.fail(
          new AuthError({
            provider: "notion",
            message: `Headless sandbox preflight (env -i) exited ${preflight.code}. Ensure NOTION_TOKEN is exported or stored in ${credPath} (0600). Output: ${(preflight.stderr || preflight.stdout).trim().slice(0, 320)}`,
          }),
        );
      }
    }

    // 4) Generate & activate OS units
    const installedUnits: string[] = [];
    const retiredUnits: string[] = [];
    const libArgs = args?.libraryId ? ["--library", libraryId] : [];
    const logsDir = nodePath.join(store.paths.homeDir, "logs");

    if (platform === "darwin") {
      const agentsDir = resolveHomePath(args?.launchAgentsDir ?? "~/Library/LaunchAgents");
      const errLogPath = nodePath.join(logsDir, "launchd.err.log");
      const uid = typeof process.getuid === "function" ? process.getuid() : 501;

      yield* Effect.tryPromise({
        try: async () => {
          assertTestModeSafeTargetPath(agentsDir, "install-launchd-units");
          assertTestModeSafeTargetPath(logsDir, "install-launchd-logs");
          await fsp.mkdir(agentsDir, { recursive: true });
          await fsp.mkdir(logsDir, { recursive: true });

          // Retire legacy transitional plists safely via Trash
          for (const legacyLabel of LEGACY_DARWIN_LABELS) {
            const legacyPlist = nodePath.join(agentsDir, `${legacyLabel}.plist`);
            const exists = await fsp
              .stat(legacyPlist)
              .then(() => true)
              .catch(() => false);
            if (exists) {
              if (!args?.skipOsActivation) {
                await execSubprocess("launchctl", ["bootout", `gui/${uid}`, legacyPlist]).catch(
                  () => undefined,
                );
              }
              await moveToSystemTrash(legacyPlist);
              retiredUnits.push(legacyPlist);
            }
          }

          const desiredDarwin: Array<{ label: string; xml: string }> = [
            {
              label: "io.ntn-skills.sync",
              xml: renderLaunchdPlist({
                label: "io.ntn-skills.sync",
                programArgs: [wrapperPath, "schedule", "run", "sync", ...libArgs],
                startIntervalSec: syncIntervalSec,
                runAtLoad: true,
                errLogPath,
              }),
            },
            {
              label: "io.ntn-skills.sync-full",
              xml: renderLaunchdPlist({
                label: "io.ntn-skills.sync-full",
                programArgs: [wrapperPath, "schedule", "run", "sync-full", ...libArgs],
                calendarClock: { hour: fullClock.hour, minute: fullClock.minute },
                runAtLoad: false,
                errLogPath,
              }),
            },
          ];

          if (upstreamIntervalSec !== null) {
            desiredDarwin.push({
              label: "io.ntn-skills.upstream",
              xml: renderLaunchdPlist({
                label: "io.ntn-skills.upstream",
                programArgs: [wrapperPath, "schedule", "run", "upstream", ...libArgs],
                startIntervalSec: upstreamIntervalSec,
                runAtLoad: false,
                errLogPath,
              }),
            });
          } else {
            const optionalUpstreamPlist = nodePath.join(agentsDir, "io.ntn-skills.upstream.plist");
            if (
              await fsp
                .stat(optionalUpstreamPlist)
                .then(() => true)
                .catch(() => false)
            ) {
              if (!args?.skipOsActivation) {
                await execSubprocess("launchctl", [
                  "bootout",
                  `gui/${uid}`,
                  optionalUpstreamPlist,
                ]).catch(() => undefined);
              }
              await moveToSystemTrash(optionalUpstreamPlist);
              retiredUnits.push(optionalUpstreamPlist);
            }
          }

          for (const u of desiredDarwin) {
            const plistPath = nodePath.join(agentsDir, `${u.label}.plist`);
            if (!args?.skipOsActivation) {
              await execSubprocess("launchctl", ["bootout", `gui/${uid}`, plistPath]).catch(
                () => undefined,
              );
            }
            await writeFileIfChanged(plistPath, u.xml, 0o644);
            if (!args?.skipOsActivation) {
              const boot = await execSubprocess("launchctl", [
                "bootstrap",
                `gui/${uid}`,
                plistPath,
              ]);
              if (boot.code !== 0) {
                throw new Error(
                  `launchctl bootstrap failed for ${plistPath} (exit ${boot.code}): ${boot.stderr.trim()}`,
                );
              }
            }
            installedUnits.push(plistPath);
          }
        },
        catch: (e) =>
          new StoreError({
            path: agentsDir,
            message: `Failed installing launchd timers: ${String(e)}`,
          }),
      });
    } else {
      const systemdDir = resolveHomePath(args?.systemdUserDir ?? "~/.config/systemd/user");
      const libSuffix = args?.libraryId ? ` --library ${libraryId}` : "";

      yield* Effect.tryPromise({
        try: async () => {
          assertTestModeSafeTargetPath(systemdDir, "install-systemd-units");
          await fsp.mkdir(systemdDir, { recursive: true });
          const unitsToWrite: Array<{
            base: string;
            pair: { service: string; timer: string };
          }> = [
            {
              base: "ntn-skills-sync",
              pair: renderSystemdUnitPair({
                unitBase: "ntn-skills-sync",
                description: "ntn-skills incremental sync",
                execCommand: `"${wrapperPath}" schedule run sync${libSuffix}`,
                onUnitActiveSec: syncIntervalSec,
              }),
            },
            {
              base: "ntn-skills-sync-full",
              pair: renderSystemdUnitPair({
                unitBase: "ntn-skills-sync-full",
                description: "ntn-skills daily full reconciliation & orphan cleanup",
                execCommand: `"${wrapperPath}" schedule run sync-full${libSuffix}`,
                calendarClock: fullClock.normalized,
              }),
            },
          ];

          if (upstreamIntervalSec !== null) {
            unitsToWrite.push({
              base: "ntn-skills-upstream",
              pair: renderSystemdUnitPair({
                unitBase: "ntn-skills-upstream",
                description: "ntn-skills upstream Git commit sync",
                execCommand: `"${wrapperPath}" schedule run upstream${libSuffix}`,
                onUnitActiveSec: upstreamIntervalSec,
              }),
            });
          } else {
            for (const ext of ["service", "timer"]) {
              const p = nodePath.join(systemdDir, `ntn-skills-upstream.${ext}`);
              if (
                await fsp
                  .stat(p)
                  .then(() => true)
                  .catch(() => false)
              ) {
                if (!args?.skipOsActivation) {
                  await execSubprocess("systemctl", [
                    "--user",
                    "disable",
                    "--now",
                    "ntn-skills-upstream.timer",
                  ]).catch(() => undefined);
                }
                await moveToSystemTrash(p);
                retiredUnits.push(p);
              }
            }
          }

          for (const u of unitsToWrite) {
            const svcPath = nodePath.join(systemdDir, `${u.base}.service`);
            const tmrPath = nodePath.join(systemdDir, `${u.base}.timer`);
            await writeFileIfChanged(svcPath, u.pair.service, 0o644);
            await writeFileIfChanged(tmrPath, u.pair.timer, 0o644);
            installedUnits.push(tmrPath);
          }

          if (!args?.skipOsActivation) {
            await execSubprocess("systemctl", ["--user", "daemon-reload"]);
            for (const u of unitsToWrite) {
              const en = await execSubprocess("systemctl", [
                "--user",
                "enable",
                "--now",
                `${u.base}.timer`,
              ]);
              if (en.code !== 0) {
                throw new Error(`systemctl enable failed for ${u.base}.timer: ${en.stderr.trim()}`);
              }
            }
          }
        },
        catch: (e) =>
          new StoreError({
            path: systemdDir,
            message: `Failed installing systemd user timers: ${String(e)}`,
          }),
      });
    }

    return {
      platform,
      libraryId,
      runtimeRoot,
      usedReleaseCopy: needReleaseCopy,
      wrapperPath,
      binLinkPath,
      credentialsPath: credPath,
      installedUnits,
      retiredUnits,
      syncIntervalSec,
      fullAt: fullClock.normalized,
      upstreamIntervalSec,
    };
  });
}

async function readTailLine(filePath: string): Promise<{ bytes: number; lastLine: string | null }> {
  try {
    const st = await fsp.stat(filePath);
    const raw = await fsp.readFile(filePath, "utf8");
    const lines = raw
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    return { bytes: st.size, lastLine: lines.length > 0 ? lines[lines.length - 1]! : null };
  } catch {
    return { bytes: 0, lastLine: null };
  }
}

export function statusScheduleCommand(args?: {
  readonly platformOverride?: "darwin" | "linux";
  readonly launchAgentsDir?: string;
  readonly systemdUserDir?: string;
  readonly binLinkPath?: string;
  readonly skipOsQuery?: boolean;
}): Effect.Effect<ScheduleStatusReport, StoreError, StorePort> {
  return Effect.gen(function* () {
    const store = yield* StorePort;
    const platform = args?.platformOverride ?? process.platform;
    const wrapperPath = nodePath.join(store.paths.homeDir, "bin", "ntn-skills");
    const binLinkPath = resolveHomePath(args?.binLinkPath ?? "~/.local/bin/ntn-skills");

    return yield* Effect.tryPromise({
      try: async () => {
        const wrapperExists = await fsp
          .stat(wrapperPath)
          .then((s) => s.isFile())
          .catch(() => false);
        const binLinkTarget = await fsp.readlink(binLinkPath).catch(() => null);
        const credentials = await inspectCredentialsStatus(store.paths.configPath);

        const units: ScheduleUnitStatus[] = [];
        if (platform === "darwin") {
          const agentsDir = resolveHomePath(args?.launchAgentsDir ?? "~/Library/LaunchAgents");
          const uid = typeof process.getuid === "function" ? process.getuid() : 501;
          for (const u of MANAGED_UNITS) {
            const plistPath = nodePath.join(agentsDir, `${u.darwinLabel}.plist`);
            const installed = await fsp
              .stat(plistPath)
              .then((s) => s.isFile())
              .catch(() => false);
            let active = false;
            if (installed && !args?.skipOsQuery) {
              const pr = await execSubprocess("launchctl", [
                "print",
                `gui/${uid}/${u.darwinLabel}`,
              ]).catch(() => ({ code: 1, stdout: "", stderr: "" }));
              active = pr.code === 0;
            }
            units.push({
              job: u.job,
              label: u.darwinLabel,
              unitPath: plistPath,
              installed,
              active,
            });
          }
        } else {
          const systemdDir = resolveHomePath(args?.systemdUserDir ?? "~/.config/systemd/user");
          for (const u of MANAGED_UNITS) {
            const timerName = `${u.systemdUnit}.timer`;
            const unitPath = nodePath.join(systemdDir, timerName);
            const installed = await fsp
              .stat(unitPath)
              .then((s) => s.isFile())
              .catch(() => false);
            let active = false;
            if (installed && !args?.skipOsQuery) {
              const pr = await execSubprocess("systemctl", [
                "--user",
                "is-active",
                timerName,
              ]).catch(() => ({ code: 1, stdout: "", stderr: "" }));
              active = pr.code === 0 && pr.stdout.trim() === "active";
            }
            units.push({
              job: u.job,
              label: timerName,
              unitPath,
              installed,
              active,
            });
          }
        }

        const logsDir = nodePath.join(store.paths.homeDir, "logs");
        const syncLogPath = nodePath.join(logsDir, "sync.log");
        const upstreamLogPath = nodePath.join(logsDir, "upstream.log");
        const [syncTail, upstreamTail] = await Promise.all([
          readTailLine(syncLogPath),
          readTailLine(upstreamLogPath),
        ]);

        let lastSyncReport: ScheduledSyncLastReport | null = null;
        try {
          const rawSyncRep = JSON.parse(
            await fsp.readFile(nodePath.join(logsDir, "sync-last-report.json"), "utf8"),
          ) as ScheduledSyncLastReport;
          if (rawSyncRep && typeof rawSyncRep.finishedAt === "string") {
            lastSyncReport = rawSyncRep;
          }
        } catch {
          // optional report file
        }

        let lastUpstreamReport: ScheduleStatusReport["logs"]["lastUpstreamReport"] = null;
        try {
          const rawRep = JSON.parse(
            await fsp.readFile(nodePath.join(logsDir, "upstream-last-report.json"), "utf8"),
          ) as UpstreamBatchReport;
          lastUpstreamReport = {
            finishedAt: rawRep.finishedAt,
            checked: rawRep.checked,
            applied: rawRep.applied,
            failed: rawRep.failed,
            recommendedExitCode: rawRep.recommendedExitCode,
          };
        } catch {
          // optional report file
        }

        return {
          platform,
          wrapperPath,
          wrapperExists,
          binLinkPath,
          binLinkTarget,
          credentials,
          units,
          logs: {
            syncLogPath,
            syncLogBytes: syncTail.bytes,
            syncLastLine: syncTail.lastLine,
            lastSyncReport,
            upstreamLogPath,
            upstreamLogBytes: upstreamTail.bytes,
            upstreamLastLine: upstreamTail.lastLine,
            lastUpstreamReport,
          },
        };
      },
      catch: (e) => new StoreError({ message: `Failed inspecting schedule status: ${String(e)}` }),
    });
  });
}

export function uninstallScheduleCommand(args?: {
  readonly platformOverride?: "darwin" | "linux";
  readonly launchAgentsDir?: string;
  readonly systemdUserDir?: string;
  readonly skipOsActivation?: boolean;
}): Effect.Effect<
  { readonly removedUnits: ReadonlyArray<string> },
  ConflictError | StoreError,
  StorePort
> {
  return Effect.gen(function* () {
    const store = yield* StorePort;
    const preflightCfg = yield* store.readConfig().pipe(Effect.catch(() => Effect.succeed(null)));
    yield* assertWritableConfigOrFail(preflightCfg, "schedule uninstall");
    const platform = args?.platformOverride ?? process.platform;
    const removedUnits: string[] = [];

    yield* Effect.tryPromise({
      try: async () => {
        if (platform === "darwin") {
          const agentsDir = resolveHomePath(args?.launchAgentsDir ?? "~/Library/LaunchAgents");
          const uid = typeof process.getuid === "function" ? process.getuid() : 501;
          const allLabels = [...MANAGED_UNITS.map((u) => u.darwinLabel), ...LEGACY_DARWIN_LABELS];
          for (const label of allLabels) {
            const plistPath = nodePath.join(agentsDir, `${label}.plist`);
            const exists = await fsp
              .stat(plistPath)
              .then(() => true)
              .catch(() => false);
            if (!exists) continue;
            if (!args?.skipOsActivation) {
              await execSubprocess("launchctl", ["bootout", `gui/${uid}`, plistPath]).catch(
                () => undefined,
              );
            }
            await moveToSystemTrash(plistPath);
            removedUnits.push(plistPath);
          }
        } else if (platform === "linux") {
          const systemdDir = resolveHomePath(args?.systemdUserDir ?? "~/.config/systemd/user");
          for (const u of MANAGED_UNITS) {
            for (const ext of ["timer", "service"]) {
              const p = nodePath.join(systemdDir, `${u.systemdUnit}.${ext}`);
              const exists = await fsp
                .stat(p)
                .then(() => true)
                .catch(() => false);
              if (!exists) continue;
              if (ext === "timer" && !args?.skipOsActivation) {
                await execSubprocess("systemctl", [
                  "--user",
                  "disable",
                  "--now",
                  `${u.systemdUnit}.timer`,
                ]).catch(() => undefined);
              }
              await moveToSystemTrash(p);
              removedUnits.push(p);
            }
          }
          if (!args?.skipOsActivation && removedUnits.length > 0) {
            await execSubprocess("systemctl", ["--user", "daemon-reload"]).catch(() => undefined);
          }
        }
      },
      catch: (e) => new StoreError({ message: `Failed uninstalling schedule units: ${String(e)}` }),
    });

    return { removedUnits };
  });
}

function durationSecToCronExpr(sec: number): string {
  const mins = Math.max(1, Math.round(sec / 60));
  if (mins < 60) return `*/${mins} * * * *`;
  const hours = Math.max(1, Math.round(mins / 60));
  if (hours < 24) return `0 */${hours} * * *`;
  return "0 3 * * *";
}

export function exportScheduleTemplateCommand(args: {
  readonly target: ScheduleExportTarget;
  readonly libraryId?: string;
  readonly includeManual?: boolean;
  readonly every?: string;
  readonly maxSources?: number;
  readonly timeoutSec?: number;
}): Effect.Effect<
  { readonly target: ScheduleExportTarget; readonly libraryId: string; readonly content: string },
  ConfigError | NotFoundError,
  StorePort
> {
  return Effect.gen(function* () {
    const { libraryId } = yield* loadResolvedLibrary(args.libraryId);
    const everySec = yield* parseDurationSeconds(args.every ?? "2h");
    const cronExpr = durationSecToCronExpr(everySec);
    const includeManual = args.includeManual ?? true;
    const maxSources = args.maxSources !== undefined ? args.maxSources : includeManual ? 0 : 10;
    const timeoutSec = args.timeoutSec ?? (includeManual ? 900 : 600);

    if (args.target === "dagu") {
      const content = [
        "type: graph",
        "description: Check or apply upstream Git commits in Notion Sources and refresh row-1 Upstream Files index.",
        `schedule: "${cronExpr}"`,
        `timeout_sec: ${Math.max(timeoutSec + 300, includeManual ? 1200 : 900)}`,
        "hist_retention_days: 14",
        "max_active_runs: 1",
        "params:",
        "  - MODE: apply",
        `  - LIBRARY: ${libraryId}`,
        `  - ALL_SOURCES: "${includeManual ? "true" : "false"}"`,
        `  - MAX_SOURCES: "${maxSources}"`,
        `  - TIMEOUT_SEC: "${timeoutSec}"`,
        '  - STRICT_DRIFT: "false"',
        '  - CONFIG_PATH: ""',
        '  - HOME_DIR: ""',
        '  - TEST_ONLY: ""',
        "steps:",
        "  - id: upstream_sync",
        "    with:",
        "      shell: /bin/bash",
        "    env:",
        "      - NTN_SKILLS_CALLER: dagu-upstream",
        "    run: |",
        "      set -euo pipefail",
        '      export PATH="/opt/zerobrew/prefix/bin:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"',
        '      [ -n "${CONFIG_PATH}" ] && export NTN_SKILLS_CONFIG="${CONFIG_PATH}"',
        '      [ -n "${HOME_DIR}" ] && export NTN_SKILLS_HOME="${HOME_DIR}"',
        '      [ -n "${TEST_ONLY}" ] && export NTN_SKILLS_TEST_ONLY="${TEST_ONLY}"',
        '      REPORT_FILE="${NTN_SKILLS_HOME:-${XDG_DATA_HOME:-$HOME/.local/share}/ntn-skills}/logs/upstream-last-report.json"',
        '      ALL_FLAG=""',
        '      [ "${ALL_SOURCES}" = "true" ] && ALL_FLAG="--all"',
        '      MAX_FLAG=""',
        '      [ -n "${MAX_SOURCES}" ] && [ "${MAX_SOURCES}" != "0" ] && MAX_FLAG="--max-sources ${MAX_SOURCES}"',
        '      STRICT_FLAG=""',
        '      [ "${STRICT_DRIFT}" = "true" ] && STRICT_FLAG="--strict-drift"',
        '      if [ "${MODE}" = "check" ]; then',
        '        "$HOME/.local/bin/ntn-skills" upstream check ${ALL_FLAG} --library "${LIBRARY}" --timeout-sec "${TIMEOUT_SEC}" --report-file "${REPORT_FILE}" ${STRICT_FLAG} </dev/null',
        "      else",
        '        "$HOME/.local/bin/ntn-skills" sync --upstream ${ALL_FLAG} --library "${LIBRARY}" ${MAX_FLAG} --timeout-sec "${TIMEOUT_SEC}" --report-file "${REPORT_FILE}" ${STRICT_FLAG} </dev/null',
        "      fi",
        "",
      ].join("\n");
      return { target: args.target, libraryId, content };
    }

    if (args.target === "github-actions") {
      const allFlag = includeManual ? " --all" : "";
      const maxFlag = maxSources > 0 ? ` --max-sources ${maxSources}` : "";
      const timeoutMinutes = Math.max(15, Math.ceil((timeoutSec + 300) / 60));
      const content = [
        "name: ntn-skills Upstream Sync",
        "on:",
        "  schedule:",
        `    - cron: "${cronExpr}"`,
        "  workflow_dispatch:",
        "concurrency:",
        "  group: ntn-skills-upstream-sync",
        "  cancel-in-progress: false",
        "jobs:",
        "  upstream-sync:",
        "    runs-on: ubuntu-latest",
        `    timeout-minutes: ${timeoutMinutes}`,
        "    steps:",
        "      - uses: actions/checkout@v7",
        "      - uses: oven-sh/setup-bun@v2",
        "      - run: bun install --frozen-lockfile",
        "      - name: Initialize & apply upstream updates",
        "        env:",
        "          NOTION_TOKEN: ${{ secrets.NOTION_TOKEN }}",
        "          GITHUB_TOKEN: ${{ secrets.GH_PAT || secrets.GITHUB_TOKEN }}",
        "          NTN_SKILLS_CALLER: github-actions-upstream",
        "        run: |",
        `          bun packages/cli/src/bin.ts init --root "${libraryId}" --no-default-exports </dev/null`,
        `          bun packages/cli/src/bin.ts upstream apply${allFlag} --library "${libraryId}"${maxFlag} --timeout-sec ${timeoutSec} --report-file ./upstream-report.json </dev/null`,
        "",
      ].join("\n");
      return { target: args.target, libraryId, content };
    }

    const cronAllFlag = includeManual ? " --all" : "";
    const content = [
      "# ntn-skills v2 managed crontab template",
      `*/12 * * * * "$HOME/.local/bin/ntn-skills" schedule run sync --library "${libraryId}" </dev/null >/dev/null 2>&1`,
      `12 4 * * * "$HOME/.local/bin/ntn-skills" schedule run sync-full --library "${libraryId}" </dev/null >/dev/null 2>&1`,
      `${cronExpr} "$HOME/.local/bin/ntn-skills" schedule run upstream${cronAllFlag} --library "${libraryId}" </dev/null >/dev/null 2>&1`,
      "",
    ].join("\n");
    return { target: args.target, libraryId, content };
  });
}
