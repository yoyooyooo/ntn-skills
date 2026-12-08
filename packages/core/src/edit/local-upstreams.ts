import * as fsp from "node:fs/promises";
import * as nodePath from "node:path";
import { Clock, Duration, Effect, Option } from "effect";
import type {
  AuthError,
  ConfigError,
  ConflictError,
  NotFoundError,
  NotionApiError,
  StoreError,
  UpstreamError,
} from "../domain/errors.ts";
import type { LibrarySnapshotState, LocalUpstreamConfig } from "../domain/models.ts";
import { normalizeSkillSlug, parseSkillFrontmatter, sha256Hex } from "../domain/policy.ts";
import type { NotionPort } from "../notion/notion-client.ts";
import { StorePort, atomicWriteJson, resolveHomePath } from "../store/store.ts";
import type { UpstreamPort } from "../upstream/upstream.ts";
import { pushOverwriteDirectoryCommand } from "./batch-commands.ts";
import {
  type UpstreamSourceCheckItem,
  findSkillOrFail,
  formatQualifiedSkillCandidate,
} from "./edit-engine.ts";
import { formatBlockedFilesMessage, scanLocalSkillDirectory } from "./skill-dir-scan.ts";

interface LocalUpstreamCacheEntry {
  readonly dirDigest: string;
  readonly skillId: string;
  readonly skillRevision: string;
  readonly updatedAt: string;
}

type LocalUpstreamCacheMap = Record<string, LocalUpstreamCacheEntry>;

const LOCAL_UPSTREAMS_CACHE_FILE = "local-upstreams-state.json";

async function readLocalUpstreamCache(homeDir: string): Promise<LocalUpstreamCacheMap> {
  const filePath = nodePath.join(homeDir, LOCAL_UPSTREAMS_CACHE_FILE);
  try {
    const raw = await fsp.readFile(filePath, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as LocalUpstreamCacheMap;
    }
    return {};
  } catch {
    return {};
  }
}

async function writeLocalUpstreamCache(
  homeDir: string,
  cache: LocalUpstreamCacheMap,
): Promise<void> {
  const filePath = nodePath.join(homeDir, LOCAL_UPSTREAMS_CACHE_FILE);
  await atomicWriteJson(filePath, cache);
}

function computeLocalDirDigest(
  files: ReadonlyMap<string, { readonly bytes: Uint8Array; readonly executable: boolean }>,
): string {
  const entries = [...files.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([relPath, f]) => ({
      path: relPath,
      sha256: sha256Hex(f.bytes),
      executable: f.executable,
    }));
  return sha256Hex(JSON.stringify(entries));
}

export async function isGitSourceBoundLocalUpstream(lu: LocalUpstreamConfig): Promise<boolean> {
  if (lu.source?.trim()) return true;
  if (lu.to?.trim()) return false;
  const abs = resolveHomePath(lu.dir);
  const [hasSkillMd, hasDotGit] = await Promise.all([
    fsp
      .stat(nodePath.join(abs, "SKILL.md"))
      .then((s) => s.isFile())
      .catch(() => false),
    fsp
      .stat(nodePath.join(abs, ".git"))
      .then(() => true)
      .catch(() => false),
  ]);
  return !hasSkillMd && hasDotGit;
}

export function matchesLocalUpstreamQuery(
  lu: LocalUpstreamConfig,
  rawQuery: string | undefined,
): boolean {
  if (!rawQuery?.trim()) return true;
  const q = rawQuery.trim().toLowerCase();
  const qStripped = q.startsWith("local:") ? q.slice(6).trim() : q;
  const qSlug = normalizeSkillSlug(qStripped);
  const absDir = resolveHomePath(lu.dir);
  const baseName = nodePath.basename(absDir).toLowerCase();
  const toVal = (lu.to ?? "").trim().toLowerCase();
  const toSlug = toVal ? normalizeSkillSlug(toVal) : "";
  return (
    toVal === qStripped ||
    (Boolean(qSlug) && (toSlug === qSlug || normalizeSkillSlug(baseName) === qSlug)) ||
    baseName === qStripped ||
    absDir.toLowerCase() === qStripped
  );
}

export function reconcileLocalUpstreamsCommand(args: {
  readonly libraryId: string;
  readonly libState: LibrarySnapshotState;
  readonly candidates: ReadonlyArray<LocalUpstreamConfig>;
  readonly apply: boolean;
  readonly dryRun?: boolean;
  readonly maxSources?: number;
  readonly initialProcessedUpdates: number;
  readonly deadlineMs?: number;
  readonly timeoutSec?: number;
}): Effect.Effect<
  ReadonlyArray<UpstreamSourceCheckItem>,
  AuthError | ConflictError,
  NotionPort | StorePort | UpstreamPort
> {
  return Effect.gen(function* () {
    if (args.candidates.length === 0) return [];
    const store = yield* StorePort;
    const cache = yield* Effect.tryPromise(() => readLocalUpstreamCache(store.paths.homeDir)).pipe(
      Effect.catch(() => Effect.succeed({} as LocalUpstreamCacheMap)),
    );
    let cacheDirty = false;
    let processedUpdates = args.initialProcessedUpdates;
    const out: UpstreamSourceCheckItem[] = [];

    for (const lu of args.candidates) {
      if (lu.enabled === false) continue;
      if (yield* Effect.promise(() => isGitSourceBoundLocalUpstream(lu))) continue;
      const absDir = resolveHomePath(lu.dir);
      const fallbackLabel = `local:${lu.to?.trim() || nodePath.basename(absDir)}`;
      const iterNowMs = yield* Clock.currentTimeMillis;

      if (args.deadlineMs !== undefined && iterNowMs >= args.deadlineMs) {
        out.push({
          sourceId: fallbackLabel,
          sourceName: fallbackLabel,
          repoUrl: absDir,
          ref: "local",
          status: "skipped_deadline",
          currentCommit: "",
          latestCommit: "",
          hasUpdate: false,
          updatedSkills: [],
          previewDriftWarnings: [],
          error: `Skipped because batch timeout (${args.timeoutSec}s) was reached.`,
          retryable: true,
        });
        continue;
      }

      const singleEffect: Effect.Effect<
        UpstreamSourceCheckItem,
        | AuthError
        | ConfigError
        | ConflictError
        | NotFoundError
        | NotionApiError
        | UpstreamError
        | StoreError,
        NotionPort | StorePort | UpstreamPort
      > = Effect.gen(function* () {
        const scanRes = yield* Effect.tryPromise(() => scanLocalSkillDirectory(absDir)).pipe(
          Effect.result,
        );
        if (scanRes._tag === "Failure") {
          return {
            sourceId: fallbackLabel,
            sourceName: fallbackLabel,
            repoUrl: absDir,
            ref: "local",
            status: "failed" as const,
            currentCommit: "",
            latestCommit: "",
            hasUpdate: false,
            updatedSkills: [],
            previewDriftWarnings: [],
            error: `Local upstream directory unreadable (${absDir}): ${String(scanRes.failure)}`,
            retryable: false,
          };
        }

        const scan = scanRes.success;
        if (scan.blockedFiles.length > 0) {
          return {
            sourceId: fallbackLabel,
            sourceName: fallbackLabel,
            repoUrl: absDir,
            ref: "local",
            status: "failed" as const,
            currentCommit: "",
            latestCommit: "",
            hasUpdate: false,
            updatedSkills: [],
            previewDriftWarnings: [],
            error: formatBlockedFilesMessage(absDir, scan.blockedFiles),
            retryable: false,
          };
        }

        const mainFile = scan.files.get("SKILL.md");
        if (!mainFile) {
          return {
            sourceId: fallbackLabel,
            sourceName: fallbackLabel,
            repoUrl: absDir,
            ref: "local",
            status: "failed" as const,
            currentCommit: "",
            latestCommit: "",
            hasUpdate: false,
            updatedSkills: [],
            previewDriftWarnings: [],
            error: `Missing SKILL.md in local upstream directory ${absDir}.`,
            retryable: false,
          };
        }

        const parsedMain = parseSkillFrontmatter(new TextDecoder().decode(mainFile.bytes));
        const targetQuery = (lu.to?.trim() || parsedMain.name?.trim() || "").trim();
        if (!targetQuery) {
          return {
            sourceId: fallbackLabel,
            sourceName: fallbackLabel,
            repoUrl: absDir,
            ref: "local",
            status: "failed" as const,
            currentCommit: "",
            latestCommit: "",
            hasUpdate: false,
            updatedSkills: [],
            previewDriftWarnings: [],
            error: `Cannot determine target Notion skill for ${absDir} (missing frontmatter name and 'to' field).`,
            retryable: false,
          };
        }

        const targetSkillRes = yield* findSkillOrFail(args.libState, targetQuery).pipe(
          Effect.result,
        );
        if (targetSkillRes._tag === "Failure") {
          if (targetSkillRes.failure._tag === "NotFoundError") {
            const explicitToSlug = lu.to?.trim()
              ? normalizeSkillSlug(lu.to.trim()) || lu.to.trim()
              : "";
            const nameFlag = explicitToSlug ? ` --name "${explicitToSlug}"` : "";
            return {
              sourceId: `local:${targetQuery}`,
              sourceName: `local:${targetQuery}`,
              repoUrl: absDir,
              ref: "local",
              status: "failed" as const,
              currentCommit: "",
              latestCommit: "",
              hasUpdate: false,
              updatedSkills: [],
              previewDriftWarnings: [],
              error: `Target active skill '${targetQuery}' not found in Notion. Run 'ntn-skills new "${absDir}"${nameFlag} --no-adopt' first.`,
              retryable: false,
            };
          }
          return {
            sourceId: `local:${targetQuery}`,
            sourceName: `local:${targetQuery}`,
            repoUrl: absDir,
            ref: "local",
            status: "failed" as const,
            currentCommit: "",
            latestCommit: "",
            hasUpdate: false,
            updatedSkills: [],
            previewDriftWarnings: [],
            error: targetSkillRes.failure.message,
            retryable: false,
          };
        }
        const targetSkill = targetSkillRes.success;
        const scopedTargetName = formatQualifiedSkillCandidate(targetSkill, args.libState.sources);

        const sourceLabel = `local:${targetSkill.name}`;
        const dirDigest = computeLocalDirDigest(scan.files);
        const cacheKey = `${args.libraryId}::${absDir}::${targetSkill.id}`;
        const cached = cache[cacheKey];

        if (
          cached &&
          cached.dirDigest === dirDigest &&
          cached.skillRevision === targetSkill.revision
        ) {
          return {
            sourceId: sourceLabel,
            sourceName: sourceLabel,
            repoUrl: absDir,
            ref: "local",
            status: "up_to_date" as const,
            currentCommit: cached.dirDigest,
            latestCommit: dirDigest,
            hasUpdate: false,
            updatedSkills: [],
            previewDriftWarnings: [],
          };
        }

        // Cache miss or changed local files: run read-only diff via pushOverwriteDirectoryCommand(dryRun=true)
        const dryRes = yield* pushOverwriteDirectoryCommand({
          dir: absDir,
          toSkillName: scopedTargetName,
          adopt: false,
          dryRun: true,
          libraryId: args.libraryId,
        }).pipe(
          Effect.catchTag("ConfigError", (err) =>
            Effect.fail(Object.assign(err, { _localPermanentMessage: err.message }) as never),
          ),
          Effect.catchTag("NotFoundError", (err) =>
            Effect.fail(Object.assign(err, { _localPermanentMessage: err.message }) as never),
          ),
        );

        const hasDiff = dryRes.items.length > 0 || dryRes.descriptionChanged !== null;
        if (!hasDiff) {
          cache[cacheKey] = {
            dirDigest,
            skillId: targetSkill.id,
            skillRevision: targetSkill.revision,
            updatedAt: new Date().toISOString(),
          };
          cacheDirty = true;
          return {
            sourceId: sourceLabel,
            sourceName: sourceLabel,
            repoUrl: absDir,
            ref: "local",
            status: "up_to_date" as const,
            currentCommit: dirDigest,
            latestCommit: dirDigest,
            hasUpdate: false,
            updatedSkills: [],
            previewDriftWarnings: [],
          };
        }

        const prevDigest = cached?.dirDigest ?? "";
        if (!args.apply) {
          return {
            sourceId: sourceLabel,
            sourceName: sourceLabel,
            repoUrl: absDir,
            ref: "local",
            status: "update_available" as const,
            currentCommit: prevDigest,
            latestCommit: dirDigest,
            hasUpdate: true,
            updatedSkills: [targetSkill.name],
            previewDriftWarnings: [],
          };
        }

        if (args.maxSources !== undefined && processedUpdates >= args.maxSources) {
          return {
            sourceId: sourceLabel,
            sourceName: sourceLabel,
            repoUrl: absDir,
            ref: "local",
            status: "skipped_limit" as const,
            currentCommit: prevDigest,
            latestCommit: dirDigest,
            hasUpdate: true,
            updatedSkills: [],
            previewDriftWarnings: [],
          };
        }

        if (args.dryRun) {
          processedUpdates++;
          return {
            sourceId: sourceLabel,
            sourceName: sourceLabel,
            repoUrl: absDir,
            ref: "local",
            status: "dry_run" as const,
            currentCommit: prevDigest,
            latestCommit: dirDigest,
            hasUpdate: true,
            updatedSkills: [targetSkill.name],
            previewDriftWarnings: [],
          };
        }

        const appliedRes = yield* pushOverwriteDirectoryCommand({
          dir: absDir,
          toSkillName: scopedTargetName,
          adopt: false,
          dryRun: false,
          libraryId: args.libraryId,
        }).pipe(
          Effect.catchTag("ConfigError", (err) =>
            Effect.fail(Object.assign(err, { _localPermanentMessage: err.message }) as never),
          ),
          Effect.catchTag("NotFoundError", (err) =>
            Effect.fail(Object.assign(err, { _localPermanentMessage: err.message }) as never),
          ),
        );

        processedUpdates++;
        cache[cacheKey] = {
          dirDigest,
          skillId: targetSkill.id,
          skillRevision: appliedRes.newRevision ?? targetSkill.revision,
          updatedAt: new Date().toISOString(),
        };
        cacheDirty = true;
        return {
          sourceId: sourceLabel,
          sourceName: sourceLabel,
          repoUrl: absDir,
          ref: "local",
          status: "applied" as const,
          currentCommit: prevDigest,
          latestCommit: dirDigest,
          hasUpdate: true,
          updatedSkills: [targetSkill.name],
          previewDriftWarnings: [],
        };
      });

      const isolatedEffect = (
        args.deadlineMs !== undefined
          ? singleEffect.pipe(
              Effect.timeoutOption(Duration.millis(Math.max(500, args.deadlineMs - iterNowMs))),
              Effect.map(
                (opt): UpstreamSourceCheckItem =>
                  Option.isSome(opt)
                    ? opt.value
                    : {
                        sourceId: fallbackLabel,
                        sourceName: fallbackLabel,
                        repoUrl: absDir,
                        ref: "local",
                        status: "failed",
                        currentCommit: "",
                        latestCommit: "",
                        hasUpdate: false,
                        updatedSkills: [],
                        previewDriftWarnings: [],
                        error: `Local upstream timed out before batch deadline (${args.timeoutSec}s).`,
                        retryable: true,
                      },
              ),
            )
          : singleEffect
      ).pipe(
        Effect.catch(
          (err: unknown): Effect.Effect<UpstreamSourceCheckItem, AuthError | ConflictError> => {
            const tagged = err as {
              _tag?: string;
              provider?: string;
              kind?: string;
              retryable?: boolean;
              message?: string;
            };
            if (tagged._tag === "AuthError" && tagged.provider === "notion") {
              return Effect.fail(err as AuthError);
            }
            if (tagged._tag === "ConflictError" && tagged.kind === "production_guard") {
              return Effect.fail(err as ConflictError);
            }
            const isRetryable =
              tagged._tag === "NotionApiError" ? Boolean(tagged.retryable) : false;
            return Effect.succeed({
              sourceId: fallbackLabel,
              sourceName: fallbackLabel,
              repoUrl: absDir,
              ref: "local",
              status: "failed",
              currentCommit: "",
              latestCommit: "",
              hasUpdate: false,
              updatedSkills: [],
              previewDriftWarnings: [],
              error: tagged.message ?? String(err),
              retryable: isRetryable,
            });
          },
        ),
      );

      const item = yield* isolatedEffect;
      out.push(item);
    }

    if (cacheDirty && !args.dryRun) {
      yield* Effect.tryPromise(() => writeLocalUpstreamCache(store.paths.homeDir, cache)).pipe(
        Effect.catch(() => Effect.void),
      );
    }

    return out;
  });
}
