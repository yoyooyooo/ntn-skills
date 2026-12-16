import * as fsp from "node:fs/promises";
import * as nodePath from "node:path";
import { Clock, Duration, Effect, Exit, Option } from "effect";
import type { AuthError, ConfigError, NotionApiError, UpstreamError } from "../domain/errors.ts";
import { type ConflictError, NotFoundError, StoreError } from "../domain/errors.ts";
import {
  type ConfigFile,
  type FileRecord,
  type LibrarySnapshotState,
  type LocalUpstreamConfig,
  type MaterializedFile,
  type SkillRecord,
  getConfiguredLocalUpstreams,
} from "../domain/models.ts";
import {
  applyAuthoritativeFrontmatter,
  assertWritableConfigOrFail,
  extractSubtreeDigestFromRevision,
  findSkillOrFail,
  formatQualifiedSkillCandidate,
  normalizeOverlayFiles,
  normalizeSkillSlug,
  normalizeUuid,
  parseSkillFrontmatter,
  sha256Hex,
  stripLocalPatchAliasDirectives,
} from "../domain/policy.ts";
import {
  decodeSupportingFilePayload,
  markdownToBlocks,
  prepareSkillMarkdownForNotionBody,
  renderBlocksToMarkdown,
} from "../notion/markdown-blocks.ts";
import { NotionPort } from "../notion/notion-client.ts";
import { StorePort, atomicWriteJson, resolveHomePath } from "../store/store.ts";
import { loadResolvedLibrary, resolveOverlayBytes, syncCommand } from "../sync/sync-engine.ts";
import type { UpstreamPort } from "../upstream/upstream.ts";
import { pushOverwriteDirectoryCommand } from "./batch-commands.ts";
import {
  type UpstreamSourceCheckItem,
  bakeLocalPatchPreservingFrontmatter,
  encodeSupportingFileEffect,
  getSkillFilesHydrated,
  makeRevisionStamp,
  readWorkMeta,
  retainUnabsorbedLocalPatchAliases,
  withRetryableReadback,
} from "./edit-engine.ts";
import { formatBlockedFilesMessage, scanLocalSkillDirectory } from "./skill-dir-scan.ts";

export const LOCAL_UPSTREAM_SOURCE_PATH = "local-upstream";
export const ZERO_BASE_SHA256 = "0".repeat(64);

export function isLocalUpstreamSentinelSkill(
  skill: Pick<SkillRecord, "originSourceId" | "sourcePath">,
): boolean {
  return !skill.originSourceId && skill.sourcePath.trim() === LOCAL_UPSTREAM_SOURCE_PATH;
}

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

export async function resolveBoundLocalUpstreamDirectory(args: {
  readonly config: Pick<ConfigFile, "local_upstreams" | "localUpstreams">;
  readonly libState?: LibrarySnapshotState | null;
  readonly skill: Pick<SkillRecord, "id" | "name" | "originSourceId"> & Partial<SkillRecord>;
}): Promise<{ readonly entry: LocalUpstreamConfig; readonly absDir: string } | null> {
  if (args.skill.originSourceId) return null;
  const synthesizedSkill: SkillRecord = {
    id: args.skill.id,
    name: args.skill.name,
    description: args.skill.description ?? "",
    enabled: args.skill.enabled ?? true,
    visibility: args.skill.visibility ?? "discoverable",
    profiles: args.skill.profiles ?? ["default"],
    scenes: args.skill.scenes ?? [],
    requiresIds: args.skill.requiresIds ?? [],
    originSourceId: args.skill.originSourceId,
    sourcePath: args.skill.sourcePath ?? "",
    customMain: args.skill.customMain ?? false,
    revision: args.skill.revision ?? "",
    previewHash: args.skill.previewHash ?? "",
    lastEditedTime: args.skill.lastEditedTime ?? "",
  };
  const effectiveLibState: LibrarySnapshotState = args.libState
    ? args.libState.skills[args.skill.id]
      ? args.libState
      : {
          ...args.libState,
          skills: { ...args.libState.skills, [args.skill.id]: synthesizedSkill },
        }
    : {
        watermark: null,
        lastSyncedAt: null,
        sources: {},
        skills: { [args.skill.id]: synthesizedSkill },
        files: {},
        mainHashCache: {},
        fileBodyCache: {},
      };

  for (const lu of getConfiguredLocalUpstreams(args.config)) {
    if (lu.enabled === false) continue;
    if (await isGitSourceBoundLocalUpstream(lu)) continue;
    const absDir = resolveHomePath(lu.dir);
    let targetQuery = (lu.to ?? "").trim();
    if (!targetQuery) {
      const rawMain = await fsp.readFile(nodePath.join(absDir, "SKILL.md"), "utf8").catch(() => "");
      if (rawMain) {
        targetQuery = parseSkillFrontmatter(rawMain).name?.trim() ?? "";
      }
    }
    if (!targetQuery) continue;

    const resolvedExit = Effect.runSyncExit(findSkillOrFail(effectiveLibState, targetQuery));
    if (
      Exit.isSuccess(resolvedExit) &&
      normalizeUuid(resolvedExit.value.id) === normalizeUuid(args.skill.id)
    ) {
      return { entry: lu, absDir };
    }
  }
  return null;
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
  readonly deferSync?: boolean;
  readonly rywCollector?: {
    readonly skillIds: string[];
    readonly fileIds: string[];
    readonly archivedFileIds: string[];
  };
}): Effect.Effect<
  ReadonlyArray<UpstreamSourceCheckItem>,
  | AuthError
  | ConfigError
  | ConflictError
  | NotFoundError
  | NotionApiError
  | StoreError
  | UpstreamError,
  NotionPort | StorePort | UpstreamPort
> {
  return Effect.gen(function* () {
    const store = yield* StorePort;
    if (args.apply) {
      const preflightCfg = yield* store.readConfig().pipe(Effect.catch(() => Effect.succeed(null)));
      yield* assertWritableConfigOrFail(preflightCfg, "reconcile-local");
    }
    if (args.candidates.length === 0) return [];
    const normLibraryId = normalizeUuid(args.libraryId);
    const notion = yield* NotionPort;
    const cache = yield* Effect.tryPromise(() => readLocalUpstreamCache(store.paths.homeDir)).pipe(
      Effect.catch(() => Effect.succeed({} as LocalUpstreamCacheMap)),
    );
    let cacheDirty = false;
    let processedUpdates = args.initialProcessedUpdates;
    const out: UpstreamSourceCheckItem[] = [];
    const allTouchedSkillIds: string[] = [];
    const allTouchedFileIds: string[] = [];
    const allArchivedFileIds: string[] = [];

    const recordCacheSynced = (
      cacheKey: string,
      legacyCacheKey: string,
      entry: LocalUpstreamCacheEntry,
      hasActiveWarnings: boolean,
    ) => {
      if (legacyCacheKey !== cacheKey && legacyCacheKey in cache) {
        delete cache[legacyCacheKey];
        cacheDirty = true;
      }
      if (hasActiveWarnings) {
        if (cacheKey in cache) {
          delete cache[cacheKey];
          cacheDirty = true;
        }
        return;
      }
      cache[cacheKey] = entry;
      cacheDirty = true;
    };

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
        const workMetaRes = yield* readWorkMeta(absDir).pipe(Effect.result);
        if (workMetaRes._tag === "Success") {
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
            error: `Refusing local_upstreams directory '${absDir}': directory is an active 'ntn-skills edit' workspace for '${workMetaRes.success.skillName}' (contains .ntn-skill.json).`,
            retryable: false,
          };
        }
        if (workMetaRes.failure._tag === "StoreError") {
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
            error: `Refusing local_upstreams directory '${absDir}': invalid edit workspace metadata (${workMetaRes.failure.message}).`,
            retryable: false,
          };
        }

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

        const localRawMain = new TextDecoder().decode(mainFile.bytes);
        const parsedMain = parseSkillFrontmatter(localRawMain);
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
        const normTargetSkillId = normalizeUuid(targetSkill.id);

        const sourceLabel = `local:${targetSkill.name}`;
        const dirDigest = computeLocalDirDigest(scan.files);
        const cacheKey = `${normLibraryId}::${absDir}::${normTargetSkillId}`;
        const legacyCacheKey = `${args.libraryId}::${absDir}::${targetSkill.id}`;
        const cached = cache[cacheKey] ?? cache[legacyCacheKey];
        const targetHasCloudSentinel =
          targetSkill.originSourceId !== null ||
          (targetSkill.sourcePath.trim() === LOCAL_UPSTREAM_SOURCE_PATH &&
            (targetSkill.customMain || Boolean(targetSkill.previewHash)));

        if (
          cached &&
          cached.dirDigest === dirDigest &&
          cached.skillRevision === targetSkill.revision &&
          targetHasCloudSentinel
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

        const { binding } = yield* loadResolvedLibrary(normLibraryId);
        const willHitLimit =
          args.apply && args.maxSources !== undefined && processedUpdates >= args.maxSources;
        const willWriteLive = args.apply && !args.dryRun && !willHitLimit;
        const preflightSkill = yield* notion.getSkillRecord(targetSkill.id);
        if (!preflightSkill || !preflightSkill.enabled) {
          return yield* Effect.fail(
            new NotFoundError({
              entity: "skill",
              target: targetSkill.name,
              message: `Skill '${targetSkill.name}' is disabled or archived in Notion.`,
            }),
          );
        }

        // [P0-1] Git Source-backed skills: skip readonly sub-skill locks cleanly, or delegate non-readonly
        // reconciliation against the Git subtree baseline via pushOverwriteDirectoryCommand (0 phantom Files, 0 sourcePath pollution)!
        if (preflightSkill.originSourceId !== null) {
          if (lu.readonly === true) {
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
          const freshOriginSrc = yield* notion.getSourceRecord(preflightSkill.originSourceId);
          const effectiveSources = freshOriginSrc
            ? { ...args.libState.sources, [preflightSkill.originSourceId]: freshOriginSrc }
            : args.libState.sources;
          const qualTarget = formatQualifiedSkillCandidate(preflightSkill, effectiveSources);
          const owRep = yield* pushOverwriteDirectoryCommand({
            dir: absDir,
            toSkillName: qualTarget,
            targetSkillId: preflightSkill.id,
            adopt: false,
            deferSync: true,
            libraryId: normLibraryId,
            dryRun: !willWriteLive,
          });
          const prevGitDigest = cached?.dirDigest ?? "";
          if (owRep.noChanges) {
            if (willWriteLive) {
              recordCacheSynced(
                cacheKey,
                legacyCacheKey,
                {
                  dirDigest,
                  skillId: preflightSkill.id,
                  skillRevision: preflightSkill.revision,
                  updatedAt: new Date().toISOString(),
                },
                false,
              );
            }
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
          if (!args.apply || willHitLimit || args.dryRun) {
            if (args.dryRun && !willHitLimit) processedUpdates++;
            return {
              sourceId: sourceLabel,
              sourceName: sourceLabel,
              repoUrl: absDir,
              ref: "local",
              status: !args.apply
                ? ("update_available" as const)
                : willHitLimit
                  ? ("skipped_limit" as const)
                  : ("dry_run" as const),
              currentCommit: prevGitDigest,
              latestCommit: dirDigest,
              hasUpdate: true,
              updatedSkills: willHitLimit ? [] : [preflightSkill.name],
              previewDriftWarnings: [],
            };
          }
          allTouchedSkillIds.push(preflightSkill.id);
          allTouchedFileIds.push(...(owRep.touchedFileIds ?? []));
          allArchivedFileIds.push(...(owRep.archivedFileIds ?? []));
          if (args.rywCollector) {
            args.rywCollector.skillIds.push(preflightSkill.id);
            args.rywCollector.fileIds.push(...(owRep.touchedFileIds ?? []));
            args.rywCollector.archivedFileIds.push(...(owRep.archivedFileIds ?? []));
          }
          processedUpdates++;
          recordCacheSynced(
            cacheKey,
            legacyCacheKey,
            {
              dirDigest,
              skillId: preflightSkill.id,
              skillRevision: owRep.newRevision ?? preflightSkill.revision,
              updatedAt: new Date().toISOString(),
            },
            false,
          );
          return {
            sourceId: sourceLabel,
            sourceName: sourceLabel,
            repoUrl: absDir,
            ref: "local",
            status: "applied" as const,
            currentCommit: prevGitDigest,
            latestCommit: dirDigest,
            hasUpdate: true,
            updatedSkills: [preflightSkill.name],
            previewDriftWarnings: [],
          };
        }

        const reconcileSinglePass = Effect.gen(function* () {
          const liveSkill = willWriteLive
            ? yield* notion.getSkillRecord(targetSkill.id)
            : preflightSkill;
          if (!liveSkill || !liveSkill.enabled) {
            return yield* Effect.fail(
              new NotFoundError({
                entity: "skill",
                target: targetSkill.name,
                message: `Skill '${targetSkill.name}' is disabled or archived in Notion.`,
              }),
            );
          }
          if (liveSkill.originSourceId !== null) {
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

          const [liveFiles, liveBody] = yield* Effect.all([
            getSkillFilesHydrated({
              filesDs: binding.files_ds,
              skillId: liveSkill.id,
              knownFiles: args.libState.files,
            }),
            notion.readSkillBody(liveSkill.id),
          ]);
          const liveRawMainSha = sha256Hex(liveBody.rawMarkdown);
          const overlayWarnings: string[] = [];

          const descriptionLocked = Boolean(liveSkill.customDescription);
          const nextDescription = descriptionLocked
            ? liveSkill.description
            : parsedMain.description !== undefined
              ? parsedMain.description
              : liveSkill.description;
          const descriptionChanged =
            !descriptionLocked &&
            parsedMain.description !== undefined &&
            parsedMain.description !== liveSkill.description
              ? { from: liveSkill.description, to: parsedMain.description }
              : null;

          const preparedLocal = prepareSkillMarkdownForNotionBody(localRawMain).cleanNotionMarkdown;
          const renderedLocal = yield* Effect.tryPromise(() =>
            renderBlocksToMarkdown(markdownToBlocks(preparedLocal), async () => []),
          ).pipe(Effect.catch(() => Effect.succeed("")));
          const remoteCanon = applyAuthoritativeFrontmatter(
            liveBody.rawMarkdown,
            liveSkill.name,
            nextDescription,
          );
          const localPreparedCanon = applyAuthoritativeFrontmatter(
            preparedLocal,
            liveSkill.name,
            nextDescription,
          );
          const localRenderedCanon =
            renderedLocal.length > 0
              ? applyAuthoritativeFrontmatter(renderedLocal, liveSkill.name, nextDescription)
              : "";
          const matchesLocalCanon = (candidateCanon: string): boolean =>
            candidateCanon === localPreparedCanon ||
            (localRenderedCanon.length > 0 && candidateCanon === localRenderedCanon);

          const bodyMatchesUpstream = matchesLocalCanon(remoteCanon);
          const activeLocalPatchText = liveSkill.localPatch?.trim() ?? "";
          const contentOnlyLocalPatchText = stripLocalPatchAliasDirectives(activeLocalPatchText);
          let autoResetCustomMain = false;
          let autoClearLocalPatch = false;
          let shouldWriteMain = false;
          let remoteMainDrifted = false;

          if (liveSkill.customMain) {
            let bakedMatches = false;
            if (contentOnlyLocalPatchText.length > 0) {
              const bakedClean = prepareSkillMarkdownForNotionBody(
                bakeLocalPatchPreservingFrontmatter(
                  liveBody.rawMarkdown,
                  contentOnlyLocalPatchText,
                ),
              ).cleanNotionMarkdown;
              bakedMatches = matchesLocalCanon(
                applyAuthoritativeFrontmatter(bakedClean, liveSkill.name, nextDescription),
              );
            }
            if (bodyMatchesUpstream || bakedMatches) {
              autoResetCustomMain = true;
              if (bakedMatches) {
                autoClearLocalPatch = true;
              }
              shouldWriteMain = !bodyMatchesUpstream;
            }
          } else {
            if (contentOnlyLocalPatchText.length > 0) {
              const bakedClean = prepareSkillMarkdownForNotionBody(
                bakeLocalPatchPreservingFrontmatter(
                  liveBody.rawMarkdown,
                  contentOnlyLocalPatchText,
                ),
              ).cleanNotionMarkdown;
              const bakedCanon = applyAuthoritativeFrontmatter(
                bakedClean,
                liveSkill.name,
                nextDescription,
              );
              if (bakedCanon !== remoteCanon && matchesLocalCanon(bakedCanon)) {
                autoClearLocalPatch = true;
              }
            }
            if (!bodyMatchesUpstream) {
              const hasPreviewHashDrift = Boolean(
                liveSkill.previewHash && liveRawMainSha !== liveSkill.previewHash,
              );
              const hasUnstampedRevisionDrift = Boolean(
                !liveSkill.previewHash &&
                  cached &&
                  normalizeUuid(cached.skillId) === liveSkill.id &&
                  cached.skillRevision !== liveSkill.revision,
              );
              if ((hasPreviewHashDrift || hasUnstampedRevisionDrift) && !autoClearLocalPatch) {
                remoteMainDrifted = true;
                shouldWriteMain = false;
                overlayWarnings.push(
                  `Skill '${liveSkill.name}': 远端 SKILL.md 正文相对上次上游基线已发生漂移（Custom Main=false），已拒绝静默覆盖远端正文；如需保留定制请执行 edit -> push，如需回退至本地上游请执行 reset-overlay。`,
                );
              } else {
                shouldWriteMain = true;
              }
            }
          }

          const cachedMainInCatalog = args.libState.mainHashCache[liveSkill.id];
          const needsCatalogMainHeal =
            !liveSkill.originSourceId &&
            !liveSkill.customMain &&
            bodyMatchesUpstream &&
            Boolean(cachedMainInCatalog && cachedMainInCatalog.rawBodySha256 !== liveRawMainSha);

          type FileReconcilePlan =
            | {
                readonly kind: "upsert_file";
                readonly path: string;
                readonly existingPageId: string | null;
                readonly localFile: MaterializedFile;
              }
            | {
                readonly kind: "migrate_file_base";
                readonly path: string;
                readonly remoteRow: FileRecord;
                readonly nextSha256: string;
                readonly nextBaseSha256: string;
              }
            | {
                readonly kind: "archive_file";
                readonly pageId: string;
              };

          const primaryByPath = new Map<string, FileRecord>();
          const filePlans: FileReconcilePlan[] = [];
          for (const ov of normalizeOverlayFiles(liveFiles)) {
            const prev = primaryByPath.get(ov.path);
            if (prev) {
              filePlans.push({ kind: "archive_file", pageId: prev.id });
            }
            primaryByPath.set(ov.path, ov);
          }

          const allSubPaths = new Set<string>([...primaryByPath.keys(), ...scan.files.keys()]);
          allSubPaths.delete("SKILL.md");

          for (const relPath of [...allSubPaths].sort()) {
            const remoteRow = primaryByPath.get(relPath);
            const localFile = scan.files.get(relPath);

            if (!remoteRow && localFile) {
              filePlans.push({
                kind: "upsert_file",
                path: relPath,
                existingPageId: null,
                localFile,
              });
              continue;
            }

            if (!remoteRow) continue;

            if (remoteRow.status === "delete") {
              if (!localFile) {
                filePlans.push({ kind: "archive_file", pageId: remoteRow.id });
              }
              continue;
            }

            if (remoteRow.baseSha256) {
              const remoteSha =
                remoteRow.sha256 || sha256Hex(yield* resolveOverlayBytes(remoteRow));
              const remoteExec = remoteRow.executable || relPath.toLowerCase().endsWith(".sh");
              if (localFile) {
                const newUpSha = sha256Hex(localFile.bytes);
                const localExec = localFile.executable || relPath.toLowerCase().endsWith(".sh");
                if (remoteSha === newUpSha && remoteExec === localExec) {
                  filePlans.push({
                    kind: "upsert_file",
                    path: relPath,
                    existingPageId: remoteRow.id,
                    localFile,
                  });
                } else if (remoteRow.baseSha256 === ZERO_BASE_SHA256) {
                  overlayWarnings.push(
                    `Skill '${liveSkill.name}': 用户新增文件 '${relPath}' 与上游新引入的同名文件发生冲突（上游=${newUpSha.slice(0, 8)}），当前保留本地 override 并绑定上游基线，请复核或执行 reset-overlay。`,
                  );
                  filePlans.push({
                    kind: "migrate_file_base",
                    path: relPath,
                    remoteRow,
                    nextSha256: remoteSha,
                    nextBaseSha256: newUpSha,
                  });
                } else if (remoteRow.baseSha256 !== newUpSha) {
                  overlayWarnings.push(
                    `Skill '${liveSkill.name}': Overlay 文件 '${relPath}' 的上游基线已变更（${remoteRow.baseSha256.slice(0, 8)} -> ${newUpSha.slice(0, 8)}），当前保留本地 override，请复核或执行 reset-overlay。`,
                  );
                }
              } else if (remoteRow.baseSha256 !== ZERO_BASE_SHA256) {
                overlayWarnings.push(
                  `Skill '${liveSkill.name}': Overlay 文件 '${relPath}' 已在上游被删除（原基线=${remoteRow.baseSha256.slice(0, 8)}），当前保留本地 override 并转为本地独占新增文件，请复核或执行 reset-overlay。`,
                );
                filePlans.push({
                  kind: "migrate_file_base",
                  path: relPath,
                  remoteRow,
                  nextSha256: remoteSha,
                  nextBaseSha256: ZERO_BASE_SHA256,
                });
              }
              continue;
            }

            if (localFile) {
              const newUpSha = sha256Hex(localFile.bytes);
              const remoteSha =
                remoteRow.sha256 || sha256Hex(yield* resolveOverlayBytes(remoteRow));
              const localExec = localFile.executable || relPath.toLowerCase().endsWith(".sh");
              const remoteExec = remoteRow.executable || relPath.toLowerCase().endsWith(".sh");
              if (newUpSha !== remoteSha || localExec !== remoteExec) {
                filePlans.push({
                  kind: "upsert_file",
                  path: relPath,
                  existingPageId: remoteRow.id,
                  localFile,
                });
              }
            } else {
              filePlans.push({ kind: "archive_file", pageId: remoteRow.id });
            }
          }

          const hasDiff =
            filePlans.length > 0 ||
            shouldWriteMain ||
            descriptionChanged !== null ||
            autoResetCustomMain ||
            autoClearLocalPatch ||
            needsCatalogMainHeal;

          if (!hasDiff) {
            let effectiveRevision = liveSkill.revision;
            if (willWriteLive && !liveSkill.originSourceId) {
              const wantSentinelPath = liveSkill.sourcePath.trim() !== LOCAL_UPSTREAM_SOURCE_PATH;
              const wantPreviewHash =
                !liveSkill.customMain &&
                !remoteMainDrifted &&
                liveSkill.previewHash !== liveRawMainSha;
              if (wantSentinelPath || wantPreviewHash) {
                const backfillRev = makeRevisionStamp();
                yield* notion.updateSkillProps({
                  libraryId: normLibraryId,
                  skillId: liveSkill.id,
                  ...(wantSentinelPath ? { sourcePath: LOCAL_UPSTREAM_SOURCE_PATH } : {}),
                  ...(wantPreviewHash ? { previewHash: liveRawMainSha } : {}),
                  revision: backfillRev,
                });
                effectiveRevision = backfillRev;
                allTouchedSkillIds.push(liveSkill.id);
                if (args.rywCollector) {
                  args.rywCollector.skillIds.push(liveSkill.id);
                }
              }
            }
            if (willWriteLive) {
              recordCacheSynced(
                cacheKey,
                legacyCacheKey,
                {
                  dirDigest,
                  skillId: liveSkill.id,
                  skillRevision: effectiveRevision,
                  updatedAt: new Date().toISOString(),
                },
                overlayWarnings.length > 0,
              );
            }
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
              previewDriftWarnings: overlayWarnings,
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
              updatedSkills: [liveSkill.name],
              previewDriftWarnings: overlayWarnings,
            };
          }

          if (willHitLimit) {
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
              previewDriftWarnings: overlayWarnings,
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
              updatedSkills: [liveSkill.name],
              previewDriftWarnings: overlayWarnings,
            };
          }

          // Pre-encode supporting files before mutating Notion
          const encodedSupporting = new Map<
            string,
            { readonly textContent: string; readonly sha256: string }
          >();
          for (const plan of filePlans) {
            if (plan.kind !== "upsert_file") continue;
            const textContent = yield* encodeSupportingFileEffect(plan.localFile.bytes, plan.path);
            encodedSupporting.set(plan.path, {
              textContent,
              sha256: sha256Hex(plan.localFile.bytes),
            });
          }

          const itemTouchedFileIds: string[] = [];
          const itemArchivedFileIds: string[] = [];

          // 1. Ordered write: Files first
          for (const plan of filePlans) {
            if (plan.kind === "archive_file") {
              yield* notion.archivePage({ libraryId: normLibraryId, pageId: plan.pageId });
              itemArchivedFileIds.push(plan.pageId);
              continue;
            }

            if (plan.kind === "migrate_file_base") {
              const up = yield* withRetryableReadback(
                notion.upsertFilePage({
                  libraryId: normLibraryId,
                  filesDs: binding.files_ds,
                  existingPageId: plan.remoteRow.id,
                  skillId: liveSkill.id,
                  path: plan.path,
                  status: "override",
                  externalUrl: plan.remoteRow.externalUrl,
                  sha256: plan.nextSha256,
                  baseSha256: plan.nextBaseSha256,
                  executable: plan.remoteRow.executable,
                  textContent: null,
                }),
                () =>
                  notion
                    .getFileRecord(plan.remoteRow.id)
                    .pipe(
                      Effect.map((rf) =>
                        rf &&
                        rf.status === "override" &&
                        rf.baseSha256 === plan.nextBaseSha256 &&
                        rf.sha256 === plan.nextSha256
                          ? { pageId: rf.id }
                          : null,
                      ),
                    ),
              );
              itemTouchedFileIds.push(up.pageId);
              continue;
            }

            const prepared = encodedSupporting.get(plan.path)!;
            const ovRes = yield* withRetryableReadback(
              notion.upsertFilePage({
                libraryId: normLibraryId,
                filesDs: binding.files_ds,
                existingPageId: plan.existingPageId,
                skillId: liveSkill.id,
                path: plan.path,
                status: "override",
                externalUrl: "",
                sha256: prepared.sha256,
                executable: plan.localFile.executable,
                textContent: prepared.textContent,
              }),
              () =>
                Effect.gen(function* () {
                  const remoteFiles = yield* notion.getSkillFiles({
                    filesDs: binding.files_ds,
                    skillId: liveSkill.id,
                  });
                  const candidate = remoteFiles.find(
                    (f) => f.path === plan.path && f.status === "override",
                  );
                  if (candidate && candidate.sha256 === prepared.sha256) {
                    const remoteBody = yield* notion.readFileBody({
                      filePageId: candidate.id,
                      filePath: plan.path,
                    });
                    if (sha256Hex(decodeSupportingFilePayload(remoteBody)) === prepared.sha256) {
                      return { pageId: candidate.id };
                    }
                  }
                  return null;
                }),
            );
            itemTouchedFileIds.push(ovRes.pageId);
          }

          // 2. Ordered write: SKILL.md body second
          let nextPreviewHash: string | undefined;
          if (shouldWriteMain) {
            yield* withRetryableReadback(
              notion.writeSkillBody({
                libraryId: normLibraryId,
                skillId: liveSkill.id,
                markdownBody: localRawMain,
                preserveUpstreamChild: Boolean(liveSkill.originSourceId),
              }),
              () =>
                notion.readSkillBody(liveSkill.id).pipe(
                  Effect.map((rb) => {
                    const landedCanon = applyAuthoritativeFrontmatter(
                      rb.rawMarkdown,
                      liveSkill.name,
                      nextDescription,
                    );
                    return matchesLocalCanon(landedCanon)
                      ? { upstreamFilesPageId: rb.upstreamFilesPageId }
                      : null;
                  }),
                ),
            );
            const afterBody = yield* notion.readSkillBody(liveSkill.id);
            nextPreviewHash = sha256Hex(afterBody.rawMarkdown);
          } else if (
            (!liveSkill.customMain || autoResetCustomMain) &&
            !remoteMainDrifted &&
            liveSkill.previewHash !== liveRawMainSha
          ) {
            nextPreviewHash = liveRawMainSha;
          }

          // 3. Ordered write: Skills properties last
          const preservedSubDigest = liveSkill.originSourceId
            ? extractSubtreeDigestFromRevision(liveSkill.revision)
            : null;
          const newRevision = makeRevisionStamp(preservedSubDigest);
          yield* notion.updateSkillProps({
            libraryId: normLibraryId,
            skillId: liveSkill.id,
            ...(!liveSkill.originSourceId ? { sourcePath: LOCAL_UPSTREAM_SOURCE_PATH } : {}),
            ...(descriptionChanged ? { description: descriptionChanged.to } : {}),
            ...(autoResetCustomMain ? { customMain: false } : {}),
            ...(autoClearLocalPatch
              ? {
                  localPatch: retainUnabsorbedLocalPatchAliases(activeLocalPatchText, localRawMain),
                }
              : {}),
            ...(nextPreviewHash !== undefined ? { previewHash: nextPreviewHash } : {}),
            revision: newRevision,
          });

          allTouchedSkillIds.push(liveSkill.id);
          allTouchedFileIds.push(...itemTouchedFileIds);
          allArchivedFileIds.push(...itemArchivedFileIds);
          if (args.rywCollector) {
            args.rywCollector.skillIds.push(liveSkill.id);
            args.rywCollector.fileIds.push(...itemTouchedFileIds);
            args.rywCollector.archivedFileIds.push(...itemArchivedFileIds);
          }

          processedUpdates++;
          recordCacheSynced(
            cacheKey,
            legacyCacheKey,
            {
              dirDigest,
              skillId: liveSkill.id,
              skillRevision: newRevision,
              updatedAt: new Date().toISOString(),
            },
            overlayWarnings.length > 0,
          );
          return {
            sourceId: sourceLabel,
            sourceName: sourceLabel,
            repoUrl: absDir,
            ref: "local",
            status: "applied" as const,
            currentCommit: prevDigest,
            latestCommit: dirDigest,
            hasUpdate: true,
            updatedSkills: [liveSkill.name],
            previewDriftWarnings: overlayWarnings,
          };
        });

        return willWriteLive
          ? yield* store.withExclusiveLock(
              `push-${normLibraryId.slice(0, 8)}`,
              store.withLibrarySyncLock(normLibraryId, reconcileSinglePass),
            )
          : yield* reconcileSinglePass;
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

    if (
      args.apply &&
      !args.dryRun &&
      !args.deferSync &&
      (allTouchedSkillIds.length > 0 ||
        allTouchedFileIds.length > 0 ||
        allArchivedFileIds.length > 0)
    ) {
      yield* syncCommand({
        libraryId: normLibraryId,
        dedupeWindowMs: 0,
        readYourWrites: {
          skillIds: allTouchedSkillIds,
          fileIds: allTouchedFileIds,
          archivedFileIds: allArchivedFileIds,
        },
      });
    }

    if (cacheDirty && args.apply && !args.dryRun) {
      const cacheFile = nodePath.join(store.paths.homeDir, LOCAL_UPSTREAMS_CACHE_FILE);
      yield* Effect.tryPromise({
        try: () => writeLocalUpstreamCache(store.paths.homeDir, cache),
        catch: (e) =>
          new StoreError({
            path: cacheFile,
            message: `Failed writing ${LOCAL_UPSTREAMS_CACHE_FILE}: ${String(e)}`,
          }),
      });
    }

    return out;
  });
}
