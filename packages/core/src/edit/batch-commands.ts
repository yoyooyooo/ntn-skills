import * as fsp from "node:fs/promises";
import * as nodePath from "node:path";
import { Effect } from "effect";
import {
  type AuthError,
  ConfigError,
  ConflictError,
  NotFoundError,
  type NotionApiError,
  StoreError,
  type UpstreamError,
  classifyErrorExitCode,
} from "../domain/errors.ts";
import {
  type FileRecord,
  type MaterializedFile,
  type SkillRecord,
  type SkillVisibility,
  type WorkBaselineFile,
  getConfiguredLocalUpstreams,
} from "../domain/models.ts";
import {
  applyAuthoritativeFrontmatter,
  assertWritableConfigOrFail,
  extractSubtreeDigestFromRevision,
  filterCatalogSkills,
  filterEffectiveSkills,
  formatQualifiedSkillCandidate,
  isSkillAndSourceEnabled,
  isValidSkillSlug,
  matchesAnySimpleGlob,
  matchesSourceFilter,
  normalizeOverlayFiles,
  normalizeSkillSlug,
  normalizeUuid,
  parseSkillFrontmatter,
  resolveCanonicalSkillName,
  resolveEntrySourceInfo,
  resolveExportSelection,
  sha256Hex,
  splitScopedSkillTarget,
} from "../domain/policy.ts";
import {
  decodeSupportingFilePayload,
  isNotionMarkdownEquivalent,
  prepareSkillMarkdownForNotionBody,
} from "../notion/markdown-blocks.ts";
import { NotionPort } from "../notion/notion-client.ts";
import { StorePort, resolveHomePath, unsealDirectoryTreeWritable } from "../store/store.ts";
import {
  type ResolvedExportTarget,
  loadResolvedLibrary,
  loadSkillCommand,
  resolveConfiguredExports,
  resolveLogicalSkillDisplayDir,
  resolveOverlayBytes,
  syncCommand,
} from "../sync/sync-engine.ts";
import {
  detectExternalManagedFingerprint,
  discoverInstalledBundledSlugs,
} from "../sync/workbench-audit.ts";
import { UpstreamPort } from "../upstream/upstream.ts";
import {
  type AdoptTargetSafetyContext,
  type LocalWorkDiffItem,
  type PushReport,
  type PushSingleWorkdirInternalResult,
  assertSafeAdoptTargetEffect,
  encodeSupportingFileEffect,
  getSkillFilesHydrated,
  inspectAdoptTargetSafety,
  isDirectChildOfWorkRoot,
  loadTableMetadataLibrary,
  makeRevisionStamp,
  pushSingleWorkdirInternal,
  readWorkMeta,
  resolveWorkdirTarget,
  trashPathEffect,
  withRetryableReadback,
} from "./edit-engine.ts";
import {
  LOCAL_UPSTREAM_SOURCE_PATH,
  ZERO_BASE_SHA256,
  isLocalUpstreamSentinelSkill,
  resolveBoundLocalUpstreamDirectory,
} from "./local-upstreams.ts";
import { resolveOwnedRepoCheckoutForSource } from "./provenance-migrate.ts";
import {
  type BlockedSkillFile,
  assertNoBlockedSkillFiles,
  detectHardcodedStorePathsInFileMap,
  detectOwnedSkillAuthoringPortabilityInFileMap,
  formatBlockedFilesMessage,
  formatHardcodedStorePathWarning,
  formatOwnedSkillAuthoringPortabilityWarning,
  scanLocalSkillDirectory,
} from "./skill-dir-scan.ts";

const UPSTREAM_SKILL_CONCURRENCY = 3;

function buildExcludeSet(exclude?: ReadonlyArray<string>): Set<string> {
  const set = new Set<string>();
  for (const raw of exclude ?? []) {
    for (const part of raw.split(",")) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      set.add(trimmed.toLowerCase());
      const slug = normalizeSkillSlug(trimmed);
      if (slug) set.add(slug);
    }
  }
  return set;
}

function matchesExclude(
  excludeSet: ReadonlySet<string>,
  candidates: ReadonlyArray<string | undefined>,
): boolean {
  if (excludeSet.size === 0) return false;
  for (const raw of candidates) {
    if (!raw) continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (excludeSet.has(trimmed.toLowerCase())) return true;
    const slug = normalizeSkillSlug(trimmed);
    if (slug && excludeSet.has(slug)) return true;
  }
  return false;
}

async function readFrontmatterNameBestEffort(dirPath: string): Promise<string | undefined> {
  try {
    const raw = await fsp.readFile(nodePath.join(dirPath, "SKILL.md"), "utf8");
    const parsed = parseSkillFrontmatter(raw);
    return parsed.name?.trim() || undefined;
  } catch {
    return undefined;
  }
}

async function isManagedExportAtPath(absDir: string): Promise<boolean> {
  const lst = await fsp.lstat(absDir).catch(() => null);
  if (!lst) return false;
  if (lst.isSymbolicLink()) return true;
  if (lst.isDirectory()) {
    const marker = await fsp
      .stat(nodePath.join(absDir, ".ntn-managed-copy.json"))
      .catch(() => null);
    return Boolean(marker?.isFile());
  }
  return false;
}

export interface NewSkillBatchCreatedItem {
  readonly dir: string;
  readonly skillId: string | null;
  readonly name: string;
  readonly visibility: SkillVisibility;
  readonly fileCount: number;
  readonly uploadedFiles: number;
  readonly totalBytes: number;
  readonly blocked: false;
  readonly blockedFiles: ReadonlyArray<BlockedSkillFile>;
  readonly conflict: false;
  readonly adoptedSourceDir: boolean;
  readonly adoptedFromExportRoot: boolean;
  readonly exportedAtSourcePath: boolean;
  readonly willAdopt: boolean;
  readonly willExportAtSourcePath: boolean;
  readonly materializedPath?: string | null;
  readonly displayDir?: string | null;
  readonly byNameDir?: string | null;
  readonly exportPaths?: ReadonlyArray<string>;
  readonly inSkillCatalog?: boolean;
}

export interface NewSkillBatchSkippedItem {
  readonly dir: string;
  readonly name: string;
  readonly reason:
    | "external_symlink"
    | "external_managed"
    | "bundled_collision"
    | "ignored"
    | "missing_skill_md"
    | "excluded"
    | "not_a_directory";
  readonly manager?: string;
  readonly target?: string;
}

export interface NewSkillBatchFailedItem {
  readonly dir: string;
  readonly name: string | null;
  readonly visibility?: SkillVisibility;
  readonly fileCount?: number;
  readonly totalBytes?: number;
  readonly blocked: boolean;
  readonly blockedFiles: ReadonlyArray<BlockedSkillFile>;
  readonly conflict: boolean;
  readonly conflictSkillId?: string;
  readonly code: string;
  readonly error: string;
  readonly hints?: ReadonlyArray<string>;
  readonly exitCode?: 1 | 2 | 3 | 75;
  readonly retryable?: boolean;
}

export interface CreateNewSkillsBatchReport {
  readonly dryRun: boolean;
  readonly created: ReadonlyArray<NewSkillBatchCreatedItem>;
  readonly skipped: ReadonlyArray<NewSkillBatchSkippedItem>;
  readonly skippedExternal?: ReadonlyArray<NewSkillBatchSkippedItem>;
  readonly failed: ReadonlyArray<NewSkillBatchFailedItem>;
  readonly synced: boolean;
  readonly recommendedExitCode: 0 | 2 | 75;
  readonly warnings: ReadonlyArray<string>;
}

export interface CreateNewSkillsBatchOptions {
  readonly dirs?: ReadonlyArray<string>;
  readonly pending?: boolean;
  readonly exclude?: ReadonlyArray<string>;
  readonly includeSymlinks?: boolean;
  readonly name?: string;
  readonly profiles?: ReadonlyArray<string>;
  readonly scenes?: ReadonlyArray<string>;
  readonly visibility?: SkillVisibility;
  readonly draft?: boolean;
  readonly adopt?: boolean;
  readonly defaultContext?: boolean;
  readonly dryRun?: boolean;
  readonly libraryId?: string;
}

/**
 * Batch + `--pending` + `--dry-run` native skill creation command.
 * Supports fail-closed sensitive file scanning, single-entry failure isolation,
 * adopt-before-sync ordering, and coalesced single sync at the end.
 */
export function createNewSkillsBatchCommand(
  args: CreateNewSkillsBatchOptions,
): Effect.Effect<
  CreateNewSkillsBatchReport,
  | ConfigError
  | NotFoundError
  | ConflictError
  | NotionApiError
  | AuthError
  | UpstreamError
  | StoreError,
  NotionPort | StorePort | UpstreamPort
> {
  return Effect.gen(function* () {
    const notion = yield* NotionPort;
    const store = yield* StorePort;
    const preflightCfg = yield* store.readConfig().pipe(Effect.catch(() => Effect.succeed(null)));
    yield* assertWritableConfigOrFail(preflightCfg, "new");
    const explicitDirs = (args.dirs ?? []).map((d) => d.trim()).filter(Boolean);
    const isPending = Boolean(args.pending);
    const isDryRun = Boolean(args.dryRun);

    if (explicitDirs.length === 0 && !isPending) {
      return yield* Effect.fail(
        new ConfigError({
          message:
            "Specify at least one skill directory <dir...> or pass --pending to discover unmanaged local skills in configured export roots.",
        }),
      );
    }

    if ((explicitDirs.length > 1 || isPending) && args.name?.trim()) {
      return yield* Effect.fail(
        new ConfigError({
          message: "Cannot pass --name when creating multiple skills or using --pending.",
        }),
      );
    }

    const explicitVisibility: SkillVisibility | undefined =
      args.visibility ??
      (args.defaultContext !== undefined ? (args.defaultContext ? "always" : "manual") : undefined);

    if (isPending && !explicitVisibility) {
      return yield* Effect.fail(
        new ConfigError({
          message:
            "--pending requires an explicit visibility tier (--visibility always|discoverable|manual, or shorthand --always / --discoverable / --manual / --default). Example: ntn-skills new --pending --always  or  ntn-skills new --pending --discoverable",
        }),
      );
    }

    const excludeSet = buildExcludeSet(args.exclude);
    const { config, libraryId, binding, libState } = yield* loadTableMetadataLibrary(
      args.libraryId,
    );
    const resolvedExports = yield* resolveConfiguredExports(config, store.paths.configPath);
    const adoptSafetyCtx: AdoptTargetSafetyContext = {
      storePaths: store.paths,
      configuredExportDirs: [
        ...config.exports.map((e) => e.dir),
        ...resolvedExports.targets.map((r) => r.target.dir),
      ],
      readonlyDirs: getConfiguredLocalUpstreams(config)
        .filter((u) => u.enabled !== false)
        .map((u) => u.dir),
    };
    if (args.adopt === true && explicitDirs.length > 0) {
      for (const rawDir of explicitDirs) {
        yield* assertSafeAdoptTargetEffect(resolveHomePath(rawDir), adoptSafetyCtx);
      }
    }

    // Precompute real paths for store root and configured export roots
    const realStoreRoot = yield* Effect.promise(() =>
      fsp.realpath(store.paths.storeRoot).catch(() => nodePath.resolve(store.paths.storeRoot)),
    );
    const storePrefixes = Array.from(
      new Set([
        `${nodePath.resolve(store.paths.storeRoot)}${nodePath.sep}`,
        `${realStoreRoot}${nodePath.sep}`,
      ]),
    );
    const exportRootEntries = yield* Effect.promise(async () => {
      const list: Array<{
        readonly resolved: ResolvedExportTarget;
        readonly absRoot: string;
        readonly realRoot: string;
      }> = [];
      for (const resolved of resolvedExports.targets) {
        const absRoot = resolveHomePath(resolved.target.dir);
        const realRoot = await fsp.realpath(absRoot).catch(() => absRoot);
        list.push({ resolved, absRoot, realRoot });
      }
      return list;
    });

    const skipped: NewSkillBatchSkippedItem[] = [];
    const skippedExternal: NewSkillBatchSkippedItem[] = [];
    const candidateDirs: string[] = [];
    const seenCanonicalPaths = new Set<string>();

    const canonicalizePath = async (p: string): Promise<string> => {
      const abs = nodePath.resolve(p);
      const real = await fsp.realpath(abs).catch(() => abs);
      return real;
    };

    // 1. Collect explicit <dir...>
    for (const rawDir of explicitDirs) {
      const absDir = resolveHomePath(rawDir);
      const canon = yield* Effect.promise(() => canonicalizePath(absDir));
      if (seenCanonicalPaths.has(canon)) continue;
      seenCanonicalPaths.add(canon);

      const dirName = nodePath.basename(absDir);
      const fmName = yield* Effect.promise(() => readFrontmatterNameBestEffort(absDir));
      if (matchesExclude(excludeSet, [dirName, fmName])) {
        skipped.push({
          dir: absDir,
          name: fmName ?? dirName,
          reason: "excluded",
        });
        continue;
      }
      candidateDirs.push(absDir);
    }

    // 2. Discover unmanaged entries from configured export roots when --pending is set
    const installedBundledSlugs = yield* Effect.promise(() =>
      discoverInstalledBundledSlugs(store.paths.storeRoot),
    );
    if (isPending) {
      const seenEntryPaths = new Set<string>();
      for (const expEntry of exportRootEntries) {
        const effectiveIgnore = [
          ...(config.export_ignore ?? []),
          ...(expEntry.resolved.target.ignore ?? []),
        ];
        const entries = yield* Effect.promise(() =>
          fsp.readdir(expEntry.absRoot).catch(() => [] as string[]),
        );
        for (const entryName of entries.sort()) {
          if (entryName.startsWith(".")) continue;
          const full = nodePath.join(expEntry.absRoot, entryName);
          if (seenEntryPaths.has(full)) continue;
          seenEntryPaths.add(full);

          const lst = yield* Effect.promise(() => fsp.lstat(full).catch(() => null));
          if (!lst) continue;

          if (lst.isSymbolicLink()) {
            const rawLink = yield* Effect.promise(() => fsp.readlink(full).catch(() => ""));
            const resolvedLink = nodePath.resolve(expEntry.absRoot, rawLink);
            const realResolvedLink = yield* Effect.promise(() =>
              fsp.realpath(resolvedLink).catch(() => resolvedLink),
            );
            if (
              storePrefixes.some(
                (pref) => resolvedLink.startsWith(pref) || realResolvedLink.startsWith(pref),
              )
            ) {
              continue; // Managed store symlink
            }
            if (matchesAnySimpleGlob(entryName, effectiveIgnore)) {
              const item: NewSkillBatchSkippedItem = {
                dir: full,
                name: entryName,
                reason: "ignored",
              };
              skipped.push(item);
              skippedExternal.push(item);
              continue;
            }
            const symFp = yield* Effect.promise(() => detectExternalManagedFingerprint(full));
            if (symFp.detected) {
              const item: NewSkillBatchSkippedItem = {
                dir: full,
                name: entryName,
                reason: "external_managed",
                ...(symFp.manager ? { manager: symFp.manager } : {}),
                ...(symFp.detail ? { target: symFp.detail } : {}),
              };
              skipped.push(item);
              skippedExternal.push(item);
              continue;
            }
            if (!args.includeSymlinks) {
              skipped.push({
                dir: full,
                name: entryName,
                reason: "external_symlink",
                target: rawLink,
              });
              continue;
            }
            const targetStat = yield* Effect.promise(() => fsp.stat(full).catch(() => null));
            if (!targetStat?.isDirectory()) {
              skipped.push({
                dir: full,
                name: entryName,
                reason: "not_a_directory",
                target: rawLink,
              });
              continue;
            }
          } else if (lst.isDirectory()) {
            const managedMarker = yield* Effect.promise(() =>
              fsp.stat(nodePath.join(full, ".ntn-managed-copy.json")).catch(() => null),
            );
            if (managedMarker?.isFile()) {
              continue; // Managed copy directory
            }
            if (matchesAnySimpleGlob(entryName, effectiveIgnore)) {
              const item: NewSkillBatchSkippedItem = {
                dir: full,
                name: entryName,
                reason: "ignored",
              };
              skipped.push(item);
              skippedExternal.push(item);
              continue;
            }
            const dirFp = yield* Effect.promise(() => detectExternalManagedFingerprint(full));
            if (dirFp.detected) {
              const item: NewSkillBatchSkippedItem = {
                dir: full,
                name: entryName,
                reason: "external_managed",
                ...(dirFp.manager ? { manager: dirFp.manager } : {}),
                ...(dirFp.detail ? { target: dirFp.detail } : {}),
              };
              skipped.push(item);
              skippedExternal.push(item);
              continue;
            }
          } else {
            // Ignore plain non-directory miscellaneous files inside export root
            continue;
          }

          const canon = yield* Effect.promise(() => canonicalizePath(full));
          if (seenCanonicalPaths.has(canon)) continue;
          seenCanonicalPaths.add(canon);

          const skillMdStat = yield* Effect.promise(() =>
            fsp.stat(nodePath.join(full, "SKILL.md")).catch(() => null),
          );
          if (!skillMdStat?.isFile()) {
            skipped.push({
              dir: full,
              name: entryName,
              reason: "missing_skill_md",
            });
            continue;
          }

          const fmName = yield* Effect.promise(() => readFrontmatterNameBestEffort(full));
          const entrySlug = normalizeSkillSlug(entryName);
          const fmSlugForBundled = fmName ? normalizeSkillSlug(fmName) : "";
          if (
            (entrySlug && installedBundledSlugs.has(entrySlug)) ||
            (fmSlugForBundled && installedBundledSlugs.has(fmSlugForBundled))
          ) {
            skipped.push({
              dir: full,
              name: fmName ?? entryName,
              reason: "bundled_collision",
            });
            continue;
          }
          if (matchesExclude(excludeSet, [entryName, fmName])) {
            skipped.push({
              dir: full,
              name: fmName ?? entryName,
              reason: "excluded",
            });
            continue;
          }
          candidateDirs.push(full);
        }
      }
    }

    // Track active skills by lowercase name and normalized slug to catch remote + intra-batch duplicates
    const activeByKey = new Map<
      string,
      Array<{ readonly id: string; readonly name: string; readonly qualifiedName: string }>
    >();
    const registerActiveSkill = (id: string, name: string, qualifiedName = `native/${name}`) => {
      const entry = { id, name, qualifiedName };
      const low = name.toLowerCase();
      activeByKey.set(low, [...(activeByKey.get(low) ?? []), entry]);
      const slug = normalizeSkillSlug(name);
      if (slug) {
        const skKey = `slug:${slug}`;
        activeByKey.set(skKey, [...(activeByKey.get(skKey) ?? []), entry]);
      }
    };
    for (const sk of Object.values(libState.skills)) {
      if (isSkillAndSourceEnabled(sk, libState.sources)) {
        registerActiveSkill(sk.id, sk.name, formatQualifiedSkillCandidate(sk, libState.sources));
      }
    }

    const sourcesById = new Map(Object.entries(libState.sources));
    const existingEffectiveSkills = filterEffectiveSkills(
      Object.values(libState.skills),
      sourcesById,
    );
    const profiles = args.profiles?.length ? [...args.profiles] : ["default"];
    const scenes = args.scenes ? [...args.scenes] : [];

    const findMatchingExportRoots = async (absDir: string) => {
      const lst = await fsp.lstat(absDir).catch(() => null);
      if (!lst || lst.isSymbolicLink()) return [];
      const parentAbs = nodePath.dirname(absDir);
      const parentReal = await fsp.realpath(parentAbs).catch(() => parentAbs);
      return exportRootEntries.filter((e) => parentAbs === e.absRoot || parentReal === e.realRoot);
    };

    const predictExportAtSourcePath = (
      matchingRoots: ReadonlyArray<(typeof exportRootEntries)[number]>,
      skillName: string,
      description: string,
      visibility: SkillVisibility,
    ): boolean => {
      if (matchingRoots.length === 0) return false;
      const syntheticId = `__planned__:${skillName}`;
      const syntheticSkill: SkillRecord = {
        id: syntheticId,
        name: skillName,
        description,
        enabled: true,
        visibility,
        profiles,
        scenes,
        requiresIds: [],
        originSourceId: null,
        sourcePath: "",
        customMain: false,
        revision: "",
        previewHash: "",
        lastEditedTime: new Date().toISOString(),
      };
      const allEffective = [...existingEffectiveSkills, syntheticSkill];
      const catSkills = filterCatalogSkills(allEffective, config.profiles);
      for (const rootEntry of matchingRoots) {
        const sel = resolveExportSelection({
          allEffectiveSkills: allEffective,
          catalogSkills: catSkills,
          target: rootEntry.resolved.target,
          bundles: rootEntry.resolved.bundles,
        });
        if (sel.selected.some((s) => s.id === syntheticId)) {
          return true;
        }
      }
      return false;
    };

    const created: Array<
      NewSkillBatchCreatedItem & {
        adoptedSourceDir: boolean;
        adoptedFromExportRoot: boolean;
        exportedAtSourcePath: boolean;
        materializedPath?: string | null;
        displayDir?: string | null;
        byNameDir?: string | null;
        exportPaths?: ReadonlyArray<string>;
        inSkillCatalog?: boolean;
      }
    > = [];
    const failed: NewSkillBatchFailedItem[] = [];
    const createdSkillIds: string[] = [];
    const createdFileIds: string[] = [];
    const createdInExportRootDirs = new Set<string>();
    const batchPortabilityWarnings: string[] = [];

    for (const absDir of candidateDirs) {
      const fallbackName = nodePath.basename(absDir);
      if (args.adopt === true) {
        yield* assertSafeAdoptTargetEffect(absDir, adoptSafetyCtx);
      }

      // 1. Scan directory (including fail-closed sensitive file & symlink escape check)
      const scanRes = yield* Effect.tryPromise({
        try: () => scanLocalSkillDirectory(absDir),
        catch: (e) =>
          new StoreError({
            path: absDir,
            message: `Cannot read skill directory ${absDir}: ${String(e)}`,
          }),
      }).pipe(Effect.result);

      if (scanRes._tag === "Failure") {
        const codeExit = classifyErrorExitCode(scanRes.failure);
        failed.push({
          dir: absDir,
          name: fallbackName,
          blocked: false,
          blockedFiles: [],
          conflict: false,
          code: scanRes.failure._tag,
          error: scanRes.failure.message,
          exitCode: codeExit,
          retryable: codeExit === 75,
        });
        continue;
      }

      const scan = scanRes.success;
      const mainFile = scan.files.get("SKILL.md");
      const rawMain = mainFile ? new TextDecoder().decode(mainFile.bytes) : "";
      const parsed = mainFile ? parseSkillFrontmatter(rawMain) : null;
      const explicitName = explicitDirs.length === 1 && !isPending ? args.name?.trim() : undefined;
      const skillName = explicitName
        ? normalizeSkillSlug(explicitName)
        : resolveCanonicalSkillName(parsed?.name, fallbackName);

      const resolvedVisibility: SkillVisibility =
        explicitVisibility ?? (parsed?.disableModelInvocation ? "manual" : "discoverable");

      if (scan.blockedFiles.length > 0) {
        failed.push({
          dir: absDir,
          name: skillName || fallbackName,
          visibility: resolvedVisibility,
          fileCount: scan.fileCount,
          totalBytes: scan.totalBytes,
          blocked: true,
          blockedFiles: scan.blockedFiles,
          conflict: false,
          code: "sensitive_files",
          error: formatBlockedFilesMessage(absDir, scan.blockedFiles),
          exitCode: 2,
          retryable: false,
        });
        continue;
      }

      if (!mainFile || !parsed) {
        failed.push({
          dir: absDir,
          name: fallbackName,
          visibility: resolvedVisibility,
          fileCount: scan.fileCount,
          totalBytes: scan.totalBytes,
          blocked: false,
          blockedFiles: [],
          conflict: false,
          code: "missing_skill_md",
          error: `Missing SKILL.md in ${absDir}.`,
          exitCode: 2,
          retryable: false,
        });
        continue;
      }

      if (!skillName || !isValidSkillSlug(skillName)) {
        failed.push({
          dir: absDir,
          name: skillName || null,
          visibility: resolvedVisibility,
          fileCount: scan.fileCount,
          totalBytes: scan.totalBytes,
          blocked: false,
          blockedFiles: [],
          conflict: false,
          code: "invalid_skill_name",
          error: `Skill name for ${absDir} must form a lowercase hyphenated English slug (a-z, 0-9, -).`,
          exitCode: 2,
          retryable: false,
        });
        continue;
      }

      // 2. Duplicate check against remote active skills & earlier items in this batch
      const dupGroup =
        activeByKey.get(skillName.toLowerCase()) ??
        activeByKey.get(`slug:${normalizeSkillSlug(skillName)}`);
      const dup = dupGroup?.[0];
      if (dup) {
        const qualifiedCandidates = [
          ...new Set((dupGroup ?? [dup]).map((d) => d.qualifiedName)),
        ].sort();
        const dirBaseSlug = normalizeSkillSlug(fallbackName);
        const dupSlug = normalizeSkillSlug(dup.name);
        const isShadowRename = !explicitName && dirBaseSlug !== dupSlug;
        const extFp = yield* Effect.promise(() => detectExternalManagedFingerprint(absDir));
        let errorMsg: string;
        let hints: ReadonlyArray<string>;
        if (isShadowRename || extFp.detected) {
          const dirSlugTaken = Boolean(
            dirBaseSlug && (activeByKey.has(dirBaseSlug) || activeByKey.has(`slug:${dirBaseSlug}`)),
          );
          const distinctSlug =
            dirBaseSlug && isValidSkillSlug(dirBaseSlug) && dirBaseSlug !== dupSlug && !dirSlugTaken
              ? dirBaseSlug
              : `custom-${dupSlug || skillName}`;
          const reasonDetail = extFp.detected
            ? `and '${absDir}' carries an external managed fingerprint (${extFp.manager ?? extFp.kind})`
            : `while directory basename '${fallbackName}' differs from frontmatter name '${parsed.name ?? skillName}'`;
          hints = [
            `ntn-skills new "${absDir}" --name "${distinctSlug}"`,
            `ntn-skills info "${qualifiedCandidates[0]!}"`,
          ];
          errorMsg = `Skill '${skillName}' already exists as '${qualifiedCandidates.join(", ")}' (${dup.id}) ${reasonDetail}. Refusing overwrite suggestion; import under a distinct slug via '${hints[0]!}' or remove/ignore the external injection.`;
        } else {
          const primaryTarget = qualifiedCandidates[0]!;
          hints =
            qualifiedCandidates.length === 1
              ? [
                  `ntn-skills push "${absDir}" --to "${primaryTarget}" --overwrite --adopt`,
                  `ntn-skills edit "${primaryTarget}"`,
                ]
              : qualifiedCandidates.map(
                  (c) => `ntn-skills push "${absDir}" --to "${c}" --overwrite --adopt`,
                );
          errorMsg = `Skill '${skillName}' already exists as '${qualifiedCandidates.join(", ")}' (${dup.id}). Use '${hints[0]!}' (or 'ntn-skills edit "${primaryTarget}"') instead.`;
        }
        failed.push({
          dir: absDir,
          name: skillName,
          visibility: resolvedVisibility,
          fileCount: scan.fileCount,
          totalBytes: scan.totalBytes,
          blocked: false,
          blockedFiles: [],
          conflict: true,
          conflictSkillId: dup.id,
          code: "duplicate_name",
          error: errorMsg,
          hints,
          exitCode: 2,
          retryable: false,
        });
        continue;
      }

      // 3. Pre-encode all supporting files to validate size / encoding before Notion write
      const preparedSupporting: Array<{
        readonly relPath: string;
        readonly sha256: string;
        readonly executable: boolean;
        readonly textContent: string;
      }> = [];
      let encodeErr: string | null = null;
      for (const [relPath, f] of scan.files) {
        if (relPath === "SKILL.md") continue;
        const enc = yield* encodeSupportingFileEffect(f.bytes, relPath).pipe(Effect.result);
        if (enc._tag === "Failure") {
          encodeErr = enc.failure.message;
          break;
        }
        preparedSupporting.push({
          relPath,
          sha256: sha256Hex(f.bytes),
          executable: f.executable,
          textContent: enc.success,
        });
      }
      if (encodeErr) {
        failed.push({
          dir: absDir,
          name: skillName,
          visibility: resolvedVisibility,
          fileCount: scan.fileCount,
          totalBytes: scan.totalBytes,
          blocked: false,
          blockedFiles: [],
          conflict: false,
          code: "invalid_supporting_file",
          error: encodeErr,
          exitCode: 2,
          retryable: false,
        });
        continue;
      }

      const matchingExportRoots = yield* Effect.promise(() => findMatchingExportRoots(absDir));
      const isInExportRoot = matchingExportRoots.length > 0;
      const adoptSafety = yield* Effect.promise(() =>
        inspectAdoptTargetSafety(absDir, adoptSafetyCtx),
      );
      const willAdopt = args.adopt === undefined ? isInExportRoot && adoptSafety.safe : args.adopt;
      const willExportAtSourcePath =
        willAdopt &&
        isInExportRoot &&
        predictExportAtSourcePath(
          matchingExportRoots,
          skillName,
          (parsed.description ?? "").trim(),
          resolvedVisibility,
        );

      if (isDryRun) {
        registerActiveSkill(`planned:${absDir}`, skillName);
        created.push({
          dir: absDir,
          skillId: null,
          name: skillName,
          visibility: resolvedVisibility,
          fileCount: scan.fileCount,
          uploadedFiles: preparedSupporting.length,
          totalBytes: scan.totalBytes,
          blocked: false,
          blockedFiles: [],
          conflict: false,
          adoptedSourceDir: false,
          adoptedFromExportRoot: false,
          exportedAtSourcePath: false,
          willAdopt,
          willExportAtSourcePath,
        });
        continue;
      }

      // 4. Upload to Notion (isolated per item)
      const preboundLu = yield* Effect.promise(() =>
        resolveBoundLocalUpstreamDirectory({
          config,
          libState,
          skill: {
            id: "00000000-0000-0000-0000-000000000000",
            name: skillName,
            originSourceId: null,
          },
        }),
      );
      const uploadRes = yield* Effect.gen(function* () {
        const createdPage = yield* notion.createSkillPage({
          libraryId,
          skillsDs: binding.skills_ds,
          name: skillName,
          description: (parsed.description ?? "").trim(),
          enabled: true,
          status: args.draft ? "draft" : "active",
          visibility: resolvedVisibility,
          profiles,
          scenes,
          requiresIds: [],
          originSourceId: null,
          sourcePath: preboundLu ? LOCAL_UPSTREAM_SOURCE_PATH : "",
          customMain: false,
          revision: makeRevisionStamp(),
          previewHash: "",
          markdownBody: rawMain,
        });
        if (preboundLu) {
          const createdBody = yield* notion.readSkillBody(createdPage.id);
          yield* notion.updateSkillProps({
            libraryId,
            skillId: createdPage.id,
            previewHash: sha256Hex(createdBody.rawMarkdown),
          });
        }
        const uploadedIds = yield* Effect.forEach(
          preparedSupporting,
          (sf) =>
            notion
              .upsertFilePage({
                libraryId,
                filesDs: binding.files_ds,
                existingPageId: null,
                skillId: createdPage.id,
                path: sf.relPath,
                status: "override",
                externalUrl: "",
                sha256: sf.sha256,
                executable: sf.executable,
                textContent: sf.textContent,
              })
              .pipe(Effect.map((up) => up.pageId)),
          { concurrency: UPSTREAM_SKILL_CONCURRENCY },
        );
        return { skillId: createdPage.id, fileIds: uploadedIds };
      }).pipe(Effect.result);

      if (uploadRes._tag === "Failure") {
        const err = uploadRes.failure;
        const itemExit = classifyErrorExitCode(err);
        failed.push({
          dir: absDir,
          name: skillName,
          visibility: resolvedVisibility,
          fileCount: scan.fileCount,
          totalBytes: scan.totalBytes,
          blocked: false,
          blockedFiles: [],
          conflict: err._tag === "ConflictError" && err.kind === "duplicate_name",
          code: err._tag,
          error: err.message,
          exitCode: itemExit,
          retryable: itemExit === 75,
        });
        continue;
      }

      const { skillId, fileIds } = uploadRes.success;
      registerActiveSkill(skillId, skillName);
      createdSkillIds.push(skillId);
      createdFileIds.push(...fileIds);
      if (isInExportRoot) {
        createdInExportRootDirs.add(absDir);
      }

      if (willAdopt) {
        yield* assertSafeAdoptTargetEffect(absDir, adoptSafetyCtx);
      }

      const scannedEntries = Array.from(scan.files.entries(), ([p, f]) => [p, f.bytes] as const);
      const pWarn = formatHardcodedStorePathWarning(
        skillName,
        detectHardcodedStorePathsInFileMap({
          skillName,
          skillId,
          files: scannedEntries,
        }),
      );
      const aWarn = formatOwnedSkillAuthoringPortabilityWarning(
        skillName,
        detectOwnedSkillAuthoringPortabilityInFileMap({
          skillName,
          skillId,
          files: scannedEntries,
        }),
      );
      if (pWarn && !batchPortabilityWarnings.includes(pWarn)) batchPortabilityWarnings.push(pWarn);
      if (aWarn && !batchPortabilityWarnings.includes(aWarn)) batchPortabilityWarnings.push(aWarn);

      created.push({
        dir: absDir,
        skillId,
        name: skillName,
        visibility: resolvedVisibility,
        fileCount: scan.fileCount,
        uploadedFiles: fileIds.length,
        totalBytes: scan.totalBytes,
        blocked: false,
        blockedFiles: [],
        conflict: false,
        adoptedSourceDir: false,
        adoptedFromExportRoot: false,
        exportedAtSourcePath: false,
        willAdopt,
        willExportAtSourcePath,
      });
    }

    // 5. Materialize newly created skills first (deferring export collision checks on pending-adopt dirs),
    // verify store/ SKILL.md on disk BEFORE moving source dirs to Trash, then reconcile export symlinks/copies!
    let synced = false;
    const syncWarnings: string[] = [];
    if (!isDryRun && created.length > 0) {
      const pendingAdoptDirs = created.filter((c) => c.willAdopt).map((c) => c.dir);
      const syncRep = yield* syncCommand({
        libraryId,
        dedupeWindowMs: 0,
        readYourWrites: { skillIds: createdSkillIds, fileIds: createdFileIds },
        ...(pendingAdoptDirs.length > 0 ? { deferExportPaths: pendingAdoptDirs } : {}),
      });
      synced = true;

      let catDoc = yield* store.readCatalog();
      let trashedAnyInExportRoot = false;
      for (const item of created) {
        if (!item.willAdopt || !item.skillId) continue;
        let catEntry = catDoc.entries.find(
          (e) => e.libraryId === libraryId && e.skillId === item.skillId,
        );
        let storeDirToVerify = catEntry?.materializedPath ?? null;
        if (!storeDirToVerify) {
          const loadedRes = yield* loadSkillCommand({
            name: item.name,
            skillId: item.skillId,
            libraryId,
          }).pipe(Effect.result);
          if (loadedRes._tag === "Success") {
            storeDirToVerify = loadedRes.success.storeDir;
            catDoc = yield* store.readCatalog();
            catEntry =
              catDoc.entries.find((e) => e.libraryId === libraryId && e.skillId === item.skillId) ??
              loadedRes.success.entry;
          }
        }
        const verifiedOnDisk = storeDirToVerify
          ? yield* Effect.promise(() =>
              fsp
                .stat(nodePath.join(storeDirToVerify!, "SKILL.md"))
                .then((st) => st.isFile())
                .catch(() => false),
            )
          : false;
        if (!verifiedOnDisk) {
          syncWarnings.push(
            `Skipped adopting '${item.dir}' because materialized SKILL.md was not verified in local store.`,
          );
          continue;
        }
        const trashRes = yield* trashPathEffect(item.dir).pipe(Effect.result);
        if (trashRes._tag === "Success") {
          item.adoptedSourceDir = true;
          const inExp = createdInExportRootDirs.has(item.dir);
          item.adoptedFromExportRoot = inExp;
          if (inExp) trashedAnyInExportRoot = true;
        }
      }

      if (trashedAnyInExportRoot) {
        const secondSync = yield* syncCommand({
          libraryId,
          dedupeWindowMs: 0,
          readYourWrites: { skillIds: createdSkillIds, fileIds: createdFileIds },
        });
        syncWarnings.push(...secondSync.warnings);
        catDoc = yield* store.readCatalog();
      } else {
        syncWarnings.push(...syncRep.warnings);
      }

      const configuredExportTargets = resolvedExports.targets.map((r) => r.target);
      const hostProfiles = config.profiles ?? [];
      const profileMatchesHost =
        hostProfiles.length === 0 || profiles.some((p) => hostProfiles.includes(p));
      for (const item of created) {
        if (item.adoptedSourceDir && item.adoptedFromExportRoot) {
          item.exportedAtSourcePath = yield* Effect.promise(() => isManagedExportAtPath(item.dir));
        }
        const catEntry = item.skillId
          ? catDoc.entries.find((e) => e.libraryId === libraryId && e.skillId === item.skillId)
          : undefined;
        const matPath = catEntry?.materializedPath ?? null;
        item.materializedPath = matPath;
        item.displayDir =
          catEntry && matPath
            ? yield* Effect.promise(() =>
                resolveLogicalSkillDisplayDir({
                  storePaths: store.paths,
                  entry: catEntry,
                  storeDir: matPath,
                  configuredExports: configuredExportTargets,
                }),
              )
            : null;
        const slug = normalizeSkillSlug(item.name) || item.name;
        const candByName = nodePath.join(store.paths.byNameRoot, slug);
        item.byNameDir = matPath
          ? yield* Effect.promise(() =>
              fsp
                .lstat(candByName)
                .then((st) => (st.isSymbolicLink() ? candByName : null))
                .catch(() => null),
            )
          : null;
        item.exportPaths = yield* Effect.promise(async () => {
          if (!matPath) return [] as string[];
          const realStore = await fsp.realpath(matPath).catch(() => nodePath.resolve(matPath));
          const out: string[] = [];
          for (const exp of configuredExportTargets) {
            const expSlot = nodePath.join(resolveHomePath(exp.dir), slug);
            const lst = await fsp.lstat(expSlot).catch(() => null);
            if (!lst) continue;
            if (lst.isSymbolicLink()) {
              const realSlot = await fsp.realpath(expSlot).catch(() => "");
              if (realSlot === realStore) out.push(expSlot);
            } else if (lst.isDirectory()) {
              const rawMarker = await fsp
                .readFile(nodePath.join(expSlot, ".ntn-managed-copy.json"), "utf8")
                .catch(() => null);
              if (rawMarker) {
                try {
                  const parsedMarker = JSON.parse(rawMarker) as { readonly skillId?: string };
                  if (parsedMarker.skillId === item.skillId) out.push(expSlot);
                } catch {
                  // ignore
                }
              }
            }
          }
          return out;
        });
        item.inSkillCatalog = item.visibility === "discoverable" && profileMatchesHost;
      }
    }
    for (const w of batchPortabilityWarnings) {
      if (!syncWarnings.includes(w)) syncWarnings.push(w);
    }

    const recommendedExitCode: 0 | 2 | 75 =
      failed.length === 0
        ? 0
        : failed.every((f) => f.exitCode === 75 || f.retryable === true)
          ? 75
          : 2;

    return {
      dryRun: isDryRun,
      created,
      skipped,
      skippedExternal,
      failed,
      synced,
      recommendedExitCode,
      warnings: syncWarnings,
    };
  });
}

export interface PushBatchSkippedItem {
  readonly workdir: string;
  readonly skillName: string | null;
  readonly reason: "excluded";
}

export interface PushBatchFailedItem {
  readonly workdir: string;
  readonly skillName: string | null;
  readonly code: string;
  readonly error: string;
  readonly details?: ReadonlyArray<string>;
  readonly exitCode?: 1 | 2 | 3 | 75;
  readonly retryable?: boolean;
}

export interface PushWorkdirsBatchReport {
  readonly dryRun: boolean;
  readonly pushed: ReadonlyArray<PushReport>;
  readonly skipped: ReadonlyArray<PushBatchSkippedItem>;
  readonly failed: ReadonlyArray<PushBatchFailedItem>;
  readonly synced: boolean;
  readonly recommendedExitCode: 0 | 2 | 75;
  readonly warnings: ReadonlyArray<string>;
}

export interface PushWorkdirsBatchOptions {
  readonly dirs?: ReadonlyArray<string>;
  readonly pending?: boolean;
  readonly exclude?: ReadonlyArray<string>;
  readonly dryRun?: boolean;
  readonly force?: boolean;
  readonly libraryId?: string;
}

/**
 * Batch workdir push + `--pending` scanner (coalesces local sync once at the end,
 * isolates drift/validation failures per workdir without aborting healthy ones).
 */
export function pushWorkdirsBatchCommand(
  args: PushWorkdirsBatchOptions,
): Effect.Effect<
  PushWorkdirsBatchReport,
  | ConfigError
  | NotFoundError
  | ConflictError
  | NotionApiError
  | AuthError
  | UpstreamError
  | StoreError,
  NotionPort | StorePort | UpstreamPort
> {
  return Effect.gen(function* () {
    const store = yield* StorePort;
    const preflightCfg = yield* store.readConfig().pipe(Effect.catch(() => Effect.succeed(null)));
    yield* assertWritableConfigOrFail(preflightCfg, "push");
    const explicitDirs = (args.dirs ?? []).map((d) => d.trim()).filter(Boolean);
    const isPending = Boolean(args.pending);
    const isDryRun = Boolean(args.dryRun);

    if (explicitDirs.length === 0 && !isPending) {
      return yield* Effect.fail(
        new ConfigError({
          message:
            "Specify at least one edit workdir <dir...> or pass --pending to push all open workdirs.",
        }),
      );
    }

    const excludeSet = buildExcludeSet(args.exclude);
    const { libraryId: resolvedLibId } = yield* loadResolvedLibrary(args.libraryId);

    const skipped: PushBatchSkippedItem[] = [];
    const candidates: Array<{ readonly dir: string; readonly hintSkillName: string | null }> = [];
    const failed: PushBatchFailedItem[] = [];
    const seenAbsDirs = new Set<string>();

    for (const rawDir of explicitDirs) {
      const resolvedRes = yield* resolveWorkdirTarget({
        target: rawDir,
        mode: "push",
        libraryId: resolvedLibId,
      }).pipe(Effect.result);
      if (resolvedRes._tag === "Failure") {
        const err = resolvedRes.failure;
        const itemExit = classifyErrorExitCode(err);
        const details = err._tag === "ConflictError" && err.details ? err.details : undefined;
        failed.push({
          workdir: rawDir,
          skillName: null,
          code: err._tag === "ConflictError" ? err.kind : err._tag,
          error: err.message,
          ...(details ? { details } : {}),
          exitCode: itemExit,
          retryable: itemExit === 75,
        });
        continue;
      }
      const absDir = resolvedRes.success.workdir;
      const hintSkillName = resolvedRes.success.meta.skillName;
      if (seenAbsDirs.has(absDir)) continue;
      seenAbsDirs.add(absDir);
      if (matchesExclude(excludeSet, [nodePath.basename(absDir), hintSkillName ?? undefined])) {
        skipped.push({ workdir: absDir, skillName: hintSkillName, reason: "excluded" });
        continue;
      }
      candidates.push({ dir: absDir, hintSkillName });
    }

    if (isPending) {
      const workEntries = yield* Effect.promise(() =>
        fsp.readdir(store.paths.workRoot).catch(() => [] as string[]),
      );
      for (const name of workEntries.sort()) {
        if (name.startsWith(".")) continue;
        const full = nodePath.join(store.paths.workRoot, name);
        const rawMeta = yield* Effect.promise(async () => {
          try {
            return JSON.parse(await fsp.readFile(nodePath.join(full, ".ntn-skill.json"), "utf8"));
          } catch {
            return null;
          }
        });
        if (!rawMeta) continue;
        if (rawMeta.libraryId && normalizeUuid(String(rawMeta.libraryId)) !== resolvedLibId) {
          continue;
        }
        if (seenAbsDirs.has(full)) continue;
        seenAbsDirs.add(full);
        const skillName = rawMeta.skillName ? String(rawMeta.skillName) : name;
        if (matchesExclude(excludeSet, [name, skillName])) {
          skipped.push({ workdir: full, skillName, reason: "excluded" });
          continue;
        }
        candidates.push({ dir: full, hintSkillName: skillName });
      }
    }

    const pushedResults: Array<{
      readonly internal: PushSingleWorkdirInternalResult;
      report: PushReport;
    }> = [];

    for (const cand of candidates) {
      const res = yield* pushSingleWorkdirInternal({
        workdir: cand.dir,
        ...(isDryRun ? { dryRun: true } : {}),
        ...(args.force ? { force: true } : {}),
        deferSyncAndTrash: true,
        libraryId: resolvedLibId,
      }).pipe(Effect.result);

      if (res._tag === "Failure") {
        const err = res.failure;
        const itemExit = classifyErrorExitCode(err);
        const details = err._tag === "ConflictError" && err.details ? err.details : undefined;
        failed.push({
          workdir: cand.dir,
          skillName: cand.hintSkillName,
          code: err._tag === "ConflictError" ? err.kind : err._tag,
          error: err.message,
          ...(details ? { details } : {}),
          exitCode: itemExit,
          retryable: itemExit === 75,
        });
        continue;
      }

      pushedResults.push({
        internal: res.success,
        report: res.success.report,
      });
    }

    let synced = false;
    const syncWarnings: string[] = [];
    if (!isDryRun && pushedResults.length > 0) {
      // Group remote writes by libraryId and coalesce into 1 syncCommand per library
      const rywByLib = new Map<
        string,
        { skillIds: Set<string>; fileIds: Set<string>; archivedFileIds: Set<string> }
      >();
      for (const item of pushedResults) {
        if (!item.internal.wroteRemote) continue;
        const bucket = rywByLib.get(item.internal.libraryId) ?? {
          skillIds: new Set<string>(),
          fileIds: new Set<string>(),
          archivedFileIds: new Set<string>(),
        };
        bucket.skillIds.add(item.internal.skillId);
        for (const fid of item.internal.touchedFileIds) bucket.fileIds.add(fid);
        for (const aid of item.internal.archivedFileIds) bucket.archivedFileIds.add(aid);
        rywByLib.set(item.internal.libraryId, bucket);
      }

      for (const [libId, bucket] of rywByLib) {
        const syncRep = yield* syncCommand({
          libraryId: libId,
          dedupeWindowMs: 0,
          readYourWrites: {
            skillIds: [...bucket.skillIds],
            fileIds: [...bucket.fileIds],
            archivedFileIds: [...bucket.archivedFileIds],
          },
        });
        synced = true;
        syncWarnings.push(...syncRep.warnings);
      }

      // Trash successfully pushed / clean workdirs AFTER coalesced sync succeeds
      for (const item of pushedResults) {
        if (item.internal.shouldTrash) {
          const inWorkRoot = yield* Effect.promise(() =>
            isDirectChildOfWorkRoot(item.report.workdir, store.paths.workRoot),
          );
          if (inWorkRoot) {
            yield* trashPathEffect(item.report.workdir);
            item.report = { ...item.report, workdirCleaned: true };
          } else {
            item.report = { ...item.report, workdirCleaned: false };
          }
        }
      }
    }

    const recommendedExitCode: 0 | 2 | 75 =
      failed.length === 0
        ? 0
        : failed.every((f) => f.exitCode === 75 || f.retryable === true)
          ? 75
          : 2;

    return {
      dryRun: isDryRun,
      pushed: pushedResults.map((p) => p.report),
      skipped,
      failed,
      synced,
      recommendedExitCode,
      warnings: syncWarnings,
    };
  });
}

export interface PushOverwriteReport {
  readonly dir: string;
  readonly targetSkillId: string;
  readonly targetSkillName: string;
  readonly overwrite: true;
  readonly dryRun: boolean;
  readonly noChanges?: boolean;
  readonly descriptionChanged: { readonly from: string; readonly to: string } | null;
  readonly descriptionSkippedLocked?: boolean;
  readonly willSetCustomMain: boolean;
  readonly updatedMain: boolean;
  readonly updatedFiles: number;
  readonly items: ReadonlyArray<LocalWorkDiffItem>;
  readonly newRevision: string | null;
  readonly workdirCleaned: false;
  readonly sourceDirPreserved: boolean;
  readonly adoptedSourceDir: boolean;
  readonly adoptedFromExportRoot: boolean;
  readonly exportedAtSourcePath: boolean;
  readonly willAdopt: boolean;
  readonly customMainActive?: boolean;
  readonly originSourceId?: string | null;
  readonly originSourceName?: string | null;
  readonly qualifiedName?: string;
  readonly ownedRepoDir?: string | null;
  readonly touchedFileIds?: ReadonlyArray<string>;
  readonly archivedFileIds?: ReadonlyArray<string>;
  readonly warnings: ReadonlyArray<string>;
  readonly blocked: boolean;
  readonly blockedFiles: ReadonlyArray<BlockedSkillFile>;
}

export interface PushOverwriteDirectoryOptions {
  readonly dir: string;
  readonly toSkillName?: string;
  readonly targetSkillId?: string;
  readonly adopt?: boolean;
  readonly dryRun?: boolean;
  readonly deferSync?: boolean;
  readonly forceDescription?: boolean;
  readonly libraryId?: string;
}

/**
 * Direct push-overwrite from an arbitrary plain local directory (without `.ntn-skill.json`)
 * onto an existing active Notion skill (native or upstream-backed).
 * Enforces fail-closed sensitive file scan, computes exact remote-vs-local per-file diff,
 * updates Notion in strict order (Files -> SKILL.md -> Props -> sync), and NEVER deletes source dir.
 */
export function pushOverwriteDirectoryCommand(
  args: PushOverwriteDirectoryOptions,
): Effect.Effect<
  PushOverwriteReport,
  | ConfigError
  | NotFoundError
  | ConflictError
  | NotionApiError
  | AuthError
  | UpstreamError
  | StoreError,
  NotionPort | StorePort | UpstreamPort
> {
  return Effect.gen(function* () {
    const notion = yield* NotionPort;
    const store = yield* StorePort;
    const upstream = yield* UpstreamPort;
    const preflightCfg = yield* store.readConfig().pipe(Effect.catch(() => Effect.succeed(null)));
    yield* assertWritableConfigOrFail(preflightCfg, "push --overwrite");
    const absDir = resolveHomePath(args.dir);
    const isDryRun = Boolean(args.dryRun);

    const dirStat = yield* Effect.tryPromise({
      try: () => fsp.stat(absDir),
      catch: () =>
        new NotFoundError({
          entity: "workdir",
          target: absDir,
          message: `Local skill directory not found: ${absDir}`,
        }),
    });
    if (!dirStat.isDirectory()) {
      return yield* Effect.fail(
        new ConfigError({
          path: absDir,
          message: `Target path is not a directory: ${absDir}`,
        }),
      );
    }

    // Safety guard: if the directory actually has .ntn-skill.json AND caller passed --to pointing elsewhere, refuse!
    const existingMeta = yield* readWorkMeta(absDir).pipe(
      Effect.catchTag("NotFoundError", () => Effect.succeed(null)),
    );
    if (existingMeta && args.toSkillName?.trim()) {
      const requested = args.toSkillName.trim();
      const metaName = existingMeta.skillName;
      const sameName =
        metaName.toLowerCase() === requested.toLowerCase() ||
        normalizeSkillSlug(metaName) === normalizeSkillSlug(requested);
      if (!sameName) {
        return yield* Effect.fail(
          new ConfigError({
            path: absDir,
            message: `Directory '${absDir}' is an edit workdir for '${metaName}', which does not match --to '${requested}'. Refusing to push to a different skill.`,
          }),
        );
      }
    }

    const scan = yield* Effect.tryPromise({
      try: () => scanLocalSkillDirectory(absDir),
      catch: (e) =>
        new StoreError({
          path: absDir,
          message: `Cannot read skill directory ${absDir}: ${String(e)}`,
        }),
    });

    const mainFile = scan.files.get("SKILL.md");
    if (!mainFile) {
      if (scan.blockedFiles.length > 0 && !isDryRun) {
        yield* assertNoBlockedSkillFiles(scan);
      }
      return yield* Effect.fail(
        new ConfigError({
          path: absDir,
          message: `Missing SKILL.md in ${absDir}.`,
        }),
      );
    }

    const localRawMain = new TextDecoder().decode(mainFile.bytes);
    const parsedLocal = parseSkillFrontmatter(localRawMain);
    const targetQuery = (args.toSkillName?.trim() || parsedLocal.name?.trim() || "").trim();
    if (!targetQuery) {
      return yield* Effect.fail(
        new ConfigError({
          path: absDir,
          message: `Cannot determine target skill name: SKILL.md frontmatter is missing 'name' and --to was not specified.`,
        }),
      );
    }

    // Resolve target active skill in Notion (read-only metadata query, zero disk writes)
    const { config, libraryId, binding, libState } = yield* loadTableMetadataLibrary(
      args.libraryId,
    );
    const catBeforeOw = yield* store.readCatalog().pipe(Effect.catch(() => Effect.succeed(null)));
    const resolvedExports = yield* resolveConfiguredExports(config, store.paths.configPath);
    const adoptSafetyCtx: AdoptTargetSafetyContext = {
      storePaths: store.paths,
      configuredExportDirs: [
        ...config.exports.map((e) => e.dir),
        ...resolvedExports.targets.map((r) => r.target.dir),
      ],
      readonlyDirs: getConfiguredLocalUpstreams(config)
        .filter((u) => u.enabled !== false)
        .map((u) => u.dir),
    };

    if (!args.toSkillName?.trim()) {
      const extFp = yield* Effect.promise(() => detectExternalManagedFingerprint(absDir));
      const dirSlug = normalizeSkillSlug(nodePath.basename(absDir));
      const fmNameRaw = parsedLocal.name?.trim() ?? "";
      const fmSlug = fmNameRaw ? normalizeSkillSlug(fmNameRaw) : "";
      if (extFp.detected || dirSlug !== fmSlug) {
        const candidateLabels = Object.values(libState.skills)
          .filter(
            (s) =>
              isSkillAndSourceEnabled(s, libState.sources) &&
              (s.name.toLowerCase() === fmNameRaw.toLowerCase() ||
                (Boolean(fmSlug) && normalizeSkillSlug(s.name) === fmSlug)),
          )
          .map((s) => formatQualifiedSkillCandidate(s, libState.sources))
          .sort();
        const sampleTargets =
          candidateLabels.length > 0
            ? candidateLabels
            : [`<source>/${fmSlug || dirSlug || "skill"}`];
        const distinctSlug =
          dirSlug && dirSlug !== fmSlug ? dirSlug : `custom-${fmSlug || dirSlug || "skill"}`;
        const safeDisambigHints = extFp.detected
          ? [
              `Disable external skill injection (${extFp.manager ?? extFp.kind}) or add "${nodePath.basename(absDir)}" to config.json 'export_ignore'`,
              `ntn-skills new "${absDir}" --name "${distinctSlug}" --no-adopt`,
            ]
          : [
              `ntn-skills new "${absDir}" --name "${distinctSlug}"`,
              `Add "${nodePath.basename(absDir)}" to config.json 'export_ignore' if managed externally`,
            ];
        const overwriteConfirmHints = sampleTargets.map(
          (cand) => `ntn-skills push "${absDir}" --to "${cand}" --overwrite`,
        );
        const hints = [...safeDisambigHints, ...overwriteConfirmHints];
        const reasonText = extFp.detected
          ? `directory '${absDir}' carries an external managed fingerprint (${extFp.manager ?? extFp.kind})`
          : `directory basename '${nodePath.basename(absDir)}' (slug '${dirSlug}') does not match SKILL.md frontmatter.name '${fmNameRaw}' (slug '${fmSlug}')`;
        return yield* Effect.fail(
          new ConflictError({
            kind: "ambiguous_overwrite_target",
            message: `Refusing implicit 'push --overwrite' without --to: ${reasonText}. Prefer safe disambiguation (${safeDisambigHints[0]!}), or pass explicit --to "<source>/<skill>" (e.g. '${overwriteConfirmHints[0]!}') if you intentionally want to overwrite.`,
            details: candidateLabels,
            hints,
          }),
        );
      }
    }

    if (args.adopt === true) {
      yield* assertSafeAdoptTargetEffect(absDir, adoptSafetyCtx);
    }
    const adoptSafety = yield* Effect.promise(() =>
      inspectAdoptTargetSafety(absDir, adoptSafetyCtx),
    );
    const isInExportRoot = yield* Effect.tryPromise(async () => {
      const lst = await fsp.lstat(absDir).catch(() => null);
      if (!lst || lst.isSymbolicLink()) return false;
      const parentAbs = nodePath.dirname(absDir);
      const realParent = await fsp.realpath(parentAbs).catch(() => parentAbs);
      for (const { target: exp } of resolvedExports.targets) {
        const expRoot = resolveHomePath(exp.dir);
        const realExpRoot = await fsp.realpath(expRoot).catch(() => expRoot);
        if (parentAbs === expRoot || realParent === realExpRoot) {
          return true;
        }
      }
      return false;
    }).pipe(Effect.catch(() => Effect.succeed(false)));
    const shouldAdopt = args.adopt === undefined ? isInExportRoot && adoptSafety.safe : args.adopt;

    const {
      scopedSource,
      skillName: parsedTargetName,
      invalid,
    } = splitScopedSkillTarget(targetQuery);
    if (invalid || !parsedTargetName) {
      return yield* Effect.fail(
        new ConfigError({
          path: absDir,
          message: `Invalid target skill specifier '${targetQuery}'. Expected '<skill>' or '<source>/<skill>'.`,
        }),
      );
    }
    const activeSkills = Object.values(libState.skills).filter(
      (s) =>
        isSkillAndSourceEnabled(s, libState.sources) &&
        (!scopedSource ||
          matchesSourceFilter(
            {
              originSourceId: s.originSourceId,
              originRepoUrl: s.originSourceId
                ? (libState.sources[s.originSourceId]?.repoUrl ?? null)
                : null,
            },
            scopedSource,
            libState.sources,
          )),
    );
    const queryLower = parsedTargetName.toLowerCase();
    const querySlug = normalizeSkillSlug(parsedTargetName);

    const exactMatches = activeSkills.filter((s) => s.name.toLowerCase() === queryLower);
    if (exactMatches.length > 1 && !scopedSource) {
      const labels = exactMatches
        .map((s) => formatQualifiedSkillCandidate(s, libState.sources))
        .sort();
      return yield* Effect.fail(
        new ConflictError({
          kind: "duplicate_name",
          message: `Multiple active skills match '${targetQuery}' (${labels.join(", ")}); specify --to '<source>/<skill>'.`,
          details: labels,
          hints: labels.map((c) => `ntn-skills push "${absDir}" --to "${c}" --overwrite`),
        }),
      );
    }
    let targetSkill: SkillRecord | undefined;
    if (args.targetSkillId?.trim()) {
      const normTargetId = normalizeUuid(args.targetSkillId.trim());
      targetSkill =
        libState.skills[normTargetId] ?? (yield* notion.getSkillRecord(normTargetId)) ?? undefined;
      if (targetSkill && !targetSkill.enabled) {
        targetSkill = undefined;
      }
    } else {
      targetSkill = exactMatches[0];
      if (!targetSkill && querySlug) {
        const slugMatches = activeSkills.filter((s) => normalizeSkillSlug(s.name) === querySlug);
        if (slugMatches.length > 1) {
          const labels = slugMatches
            .map((s) => formatQualifiedSkillCandidate(s, libState.sources))
            .sort();
          return yield* Effect.fail(
            new ConflictError({
              kind: "duplicate_name",
              message: `Multiple active skills match slug '${querySlug}' (${labels.join(", ")}); specify --to '<source>/<skill>'.`,
              details: labels,
              hints: labels.map((c) => `ntn-skills push "${absDir}" --to "${c}" --overwrite`),
            }),
          );
        }
        targetSkill = slugMatches[0];
      }
    }

    if (!targetSkill) {
      return yield* Effect.fail(
        new NotFoundError({
          entity: "skill",
          target: targetQuery,
          message: `Active skill '${targetQuery}' not found in Notion library ${libraryId}. Use 'ntn-skills new "${absDir}"' to create a new skill.`,
        }),
      );
    }

    // Fail-closed sensitive file check (on dry-run, return structured blocked report; on live push, hard fail)
    if (scan.blockedFiles.length > 0) {
      if (!isDryRun) {
        yield* assertNoBlockedSkillFiles(scan);
      }
      return {
        dir: absDir,
        targetSkillId: targetSkill.id,
        targetSkillName: targetSkill.name,
        overwrite: true,
        dryRun: true,
        descriptionChanged: null,
        willSetCustomMain: false,
        updatedMain: false,
        updatedFiles: 0,
        items: [],
        newRevision: null,
        workdirCleaned: false,
        sourceDirPreserved: true,
        adoptedSourceDir: false,
        adoptedFromExportRoot: false,
        exportedAtSourcePath: false,
        willAdopt: shouldAdopt,
        warnings: [],
        blocked: true,
        blockedFiles: scan.blockedFiles,
      };
    }

    const runOverwrite = Effect.gen(function* () {
      const liveSkill = yield* notion.getSkillRecord(targetSkill.id);
      if (!liveSkill || !liveSkill.enabled) {
        return yield* Effect.fail(
          new NotFoundError({
            entity: "skill",
            target: targetSkill.name,
            message: `Skill '${targetSkill.name}' is disabled or archived in Notion.`,
          }),
        );
      }

      const [liveFiles, liveBody] = yield* Effect.all([
        getSkillFilesHydrated({
          filesDs: binding.files_ds,
          skillId: liveSkill.id,
          knownFiles: {
            ...(catBeforeOw?.libraries[libraryId]?.files ?? {}),
            ...libState.files,
          },
        }),
        notion.readSkillBody(liveSkill.id),
      ]);

      const src = liveSkill.originSourceId
        ? ((yield* notion.getSourceRecord(liveSkill.originSourceId)) ??
          libState.sources[liveSkill.originSourceId] ??
          null)
        : null;
      const effectiveSources =
        liveSkill.originSourceId && src
          ? { ...libState.sources, [liveSkill.originSourceId]: src }
          : libState.sources;
      const boundLocalUpstream = !src
        ? yield* Effect.promise(() =>
            resolveBoundLocalUpstreamDirectory({ config, libState, skill: liveSkill }),
          )
        : null;
      const isLocalUpstreamBacked = Boolean(
        !src && (boundLocalUpstream || isLocalUpstreamSentinelSkill(liveSkill)),
      );
      const isUpstreamBacked = Boolean(src || isLocalUpstreamBacked);
      const qualifiedName = src
        ? formatQualifiedSkillCandidate(liveSkill, effectiveSources)
        : liveSkill.name;
      let ownedRepoDir: string | null = null;
      if (src) {
        const ownedMatch = yield* Effect.promise(() =>
          resolveOwnedRepoCheckoutForSource({
            config,
            source: src,
            skillName: liveSkill.name,
            qualifiedName,
            requireOwned: false,
          }).catch(() => null),
        );
        ownedRepoDir = ownedMatch?.repoRoot ?? null;
      }

      // Synthesize live effective remote file tree (upstream + Files overlays + Custom Main)
      const remoteEffectiveFiles = new Map<string, WorkBaselineFile>();
      const upstreamShaByPath = new Map<string, string>();
      const luFilesByPath = new Map<string, MaterializedFile>();
      const existingOverlayByPath = new Map<string, FileRecord>();
      let upstreamMainMd = "";
      let hasAuthoritativeLuBaseline = false;

      if (src) {
        const pinnedCommit =
          src.pinnedCommit || (yield* upstream.resolveHeadCommit(src.repoUrl, src.ref));
        const sub = yield* upstream.fetchSubtree({
          repoUrl: src.repoUrl,
          commitSha: pinnedCommit,
          sourcePath: liveSkill.sourcePath || ".",
        });
        for (const f of sub) {
          if (f.path === "SKILL.md") {
            upstreamMainMd = new TextDecoder().decode(f.bytes);
          } else {
            const upSha = sha256Hex(f.bytes);
            upstreamShaByPath.set(f.path, upSha);
            remoteEffectiveFiles.set(f.path, {
              pageId: null,
              sha256: upSha,
              upstreamSha256: upSha,
              executable: f.executable,
              origin: "upstream",
              externalUrl: "",
            });
          }
        }
      } else if (boundLocalUpstream) {
        const luScan = yield* Effect.promise(() =>
          scanLocalSkillDirectory(boundLocalUpstream.absDir).catch(() => null),
        );
        if (luScan && luScan.blockedFiles.length === 0 && luScan.files.has("SKILL.md")) {
          hasAuthoritativeLuBaseline = true;
          for (const [relPath, f] of luScan.files) {
            if (relPath === "SKILL.md") {
              upstreamMainMd = new TextDecoder().decode(f.bytes);
            } else {
              upstreamShaByPath.set(relPath, sha256Hex(f.bytes));
              luFilesByPath.set(relPath, f);
            }
          }
        }
      }

      for (const ov of normalizeOverlayFiles(liveFiles)) {
        existingOverlayByPath.set(ov.path, ov);
        if (ov.status === "delete") {
          remoteEffectiveFiles.delete(ov.path);
          continue;
        }
        const bytes = yield* resolveOverlayBytes(ov);
        const curSha = sha256Hex(bytes);
        const exec = ov.executable || ov.path.toLowerCase().endsWith(".sh");
        const upSha =
          ov.baseSha256 ??
          (isLocalUpstreamBacked
            ? (upstreamShaByPath.get(ov.path) ?? curSha)
            : upstreamShaByPath.get(ov.path));
        remoteEffectiveFiles.set(ov.path, {
          pageId: ov.id,
          sha256: curSha,
          ...(upSha ? { upstreamSha256: upSha } : {}),
          executable: exec,
          origin: isUpstreamBacked ? "override" : "native",
          externalUrl: ov.externalUrl,
        });
      }

      const remoteComparableMain =
        !src || liveSkill.customMain
          ? liveBody.rawMarkdown
          : prepareSkillMarkdownForNotionBody(upstreamMainMd).cleanNotionMarkdown;

      const descriptionLocked = Boolean(liveSkill.customDescription) && !args.forceDescription;
      const descriptionSkippedLocked =
        descriptionLocked &&
        parsedLocal.description !== undefined &&
        parsedLocal.description !== liveSkill.description;
      const nextDescription = descriptionLocked
        ? liveSkill.description
        : parsedLocal.description !== undefined
          ? parsedLocal.description
          : liveSkill.description;
      const descriptionChanged =
        !descriptionLocked &&
        parsedLocal.description !== undefined &&
        parsedLocal.description !== liveSkill.description
          ? { from: liveSkill.description, to: parsedLocal.description }
          : null;

      const localAuthoritativeMain = applyAuthoritativeFrontmatter(
        localRawMain,
        liveSkill.name,
        nextDescription,
      );
      const localMainSha = sha256Hex(localAuthoritativeMain);
      const updatedMain = !isNotionMarkdownEquivalent(remoteComparableMain, localRawMain);
      let localMatchesLuMain = false;
      if (isLocalUpstreamBacked && hasAuthoritativeLuBaseline) {
        localMatchesLuMain = isNotionMarkdownEquivalent(localRawMain, upstreamMainMd);
      }
      const nextLuCustomMain: boolean | undefined = isLocalUpstreamBacked
        ? updatedMain
          ? !localMatchesLuMain
          : hasAuthoritativeLuBaseline && localMatchesLuMain && liveSkill.customMain
            ? false
            : undefined
        : undefined;
      const nextLuCustomDesc: boolean | undefined =
        isLocalUpstreamBacked && descriptionChanged
          ? !(
              hasAuthoritativeLuBaseline &&
              parseSkillFrontmatter(upstreamMainMd).description !== undefined &&
              descriptionChanged.to === parseSkillFrontmatter(upstreamMainMd).description
            )
          : undefined;
      const willSetCustomMain = Boolean(
        (liveSkill.originSourceId && updatedMain && !liveSkill.customMain) ||
          (isLocalUpstreamBacked && nextLuCustomMain === true && !liveSkill.customMain),
      );

      const items: LocalWorkDiffItem[] = [];
      if (updatedMain) {
        items.push({
          path: "SKILL.md",
          change: "modified",
          plannedAction: "update_skill_main",
          executable: false,
          sha256: localMainSha,
        });
      }

      const allSubPaths = new Set<string>([...remoteEffectiveFiles.keys(), ...scan.files.keys()]);
      allSubPaths.delete("SKILL.md");

      for (const relPath of [...allSubPaths].sort()) {
        const remote = remoteEffectiveFiles.get(relPath);
        const local = scan.files.get(relPath);
        if (!remote && local) {
          items.push({
            path: relPath,
            change: "added",
            plannedAction: "upsert_file_override",
            executable: local.executable,
            sha256: sha256Hex(local.bytes),
          });
        } else if (remote && !local) {
          const isKnownLuUpstreamFile =
            upstreamShaByPath.has(relPath) ||
            (remote.upstreamSha256 !== undefined && remote.upstreamSha256 !== ZERO_BASE_SHA256);
          const needsDeleteTombstone = Boolean(
            liveSkill.originSourceId
              ? upstreamShaByPath.has(relPath) || remote.origin === "upstream"
              : isLocalUpstreamBacked && isKnownLuUpstreamFile,
          );
          items.push({
            path: relPath,
            change: "deleted",
            plannedAction: needsDeleteTombstone
              ? "upsert_file_delete_overlay"
              : "archive_native_file",
            executable: false,
          });
        } else if (remote && local) {
          const curSha = sha256Hex(local.bytes);
          if (curSha !== remote.sha256 || local.executable !== remote.executable) {
            items.push({
              path: relPath,
              change: "modified",
              plannedAction: "upsert_file_override",
              executable: local.executable,
              sha256: curSha,
            });
          }
        }
      }

      const fileItemCount = items.filter((i) => i.path !== "SKILL.md").length;
      const customMainResetOnly = Boolean(nextLuCustomMain === false && liveSkill.customMain);
      const hasAnyMutation = items.length > 0 || descriptionChanged !== null || customMainResetOnly;

      if (isDryRun) {
        return {
          dir: absDir,
          targetSkillId: liveSkill.id,
          targetSkillName: liveSkill.name,
          overwrite: true as const,
          dryRun: true,
          noChanges: !hasAnyMutation,
          descriptionChanged,
          ...(descriptionSkippedLocked ? { descriptionSkippedLocked: true } : {}),
          willSetCustomMain,
          updatedMain,
          updatedFiles: fileItemCount,
          items,
          newRevision: null,
          workdirCleaned: false as const,
          sourceDirPreserved: true,
          adoptedSourceDir: false,
          adoptedFromExportRoot: false,
          exportedAtSourcePath: false,
          willAdopt: shouldAdopt,
          customMainActive: Boolean(
            liveSkill.originSourceId
              ? updatedMain || liveSkill.customMain
              : isLocalUpstreamBacked
                ? (nextLuCustomMain ?? liveSkill.customMain)
                : false,
          ),
          originSourceId: liveSkill.originSourceId,
          originSourceName: src?.name ?? null,
          qualifiedName,
          ownedRepoDir,
          warnings: [],
          blocked: false,
          blockedFiles: [],
        };
      }

      if (!hasAnyMutation) {
        let adoptedSourceDir = false;
        let exportedAtSourcePath = false;
        let syncWarnings: ReadonlyArray<string> = [];
        if (shouldAdopt) {
          const verifiedSafety = yield* assertSafeAdoptTargetEffect(absDir, adoptSafetyCtx);
          if (!verifiedSafety.isSymlink) {
            yield* Effect.promise(() =>
              unsealDirectoryTreeWritable(verifiedSafety.resolvedPath).catch(() => undefined),
            );
          }
          yield* trashPathEffect(absDir);
          adoptedSourceDir = true;
          if (!args.deferSync) {
            const syncRep = yield* syncCommand({
              libraryId,
              dedupeWindowMs: 0,
              readYourWrites: { skillIds: [liveSkill.id] },
            });
            syncWarnings = syncRep.warnings;
          }
          if (!args.deferSync && isInExportRoot) {
            exportedAtSourcePath = yield* Effect.promise(() => isManagedExportAtPath(absDir));
          }
        }
        return {
          dir: absDir,
          targetSkillId: liveSkill.id,
          targetSkillName: liveSkill.name,
          overwrite: true as const,
          dryRun: false,
          noChanges: true,
          descriptionChanged: null,
          ...(descriptionSkippedLocked ? { descriptionSkippedLocked: true } : {}),
          willSetCustomMain: false,
          updatedMain: false,
          updatedFiles: 0,
          items: [],
          newRevision: null,
          workdirCleaned: false as const,
          sourceDirPreserved: !adoptedSourceDir,
          adoptedSourceDir,
          adoptedFromExportRoot: adoptedSourceDir && isInExportRoot,
          exportedAtSourcePath,
          willAdopt: shouldAdopt,
          customMainActive: Boolean(isUpstreamBacked && liveSkill.customMain),
          originSourceId: liveSkill.originSourceId,
          originSourceName: src?.name ?? null,
          qualifiedName,
          ownedRepoDir,
          touchedFileIds: [],
          archivedFileIds: [],
          warnings: syncWarnings,
          blocked: false,
          blockedFiles: [],
        };
      }

      // Pre-encode all supporting files before mutating Notion
      const encodedSupporting = new Map<
        string,
        { readonly textContent: string; readonly sha256: string; readonly file: MaterializedFile }
      >();
      for (const item of items) {
        if (item.path === "SKILL.md" || item.plannedAction !== "upsert_file_override") continue;
        const localFile = scan.files.get(item.path)!;
        const textContent = yield* encodeSupportingFileEffect(localFile.bytes, item.path);
        encodedSupporting.set(item.path, {
          textContent,
          sha256: sha256Hex(localFile.bytes),
          file: localFile,
        });
      }

      // 1. Ordered write: Files first
      let updatedFilesCount = 0;
      const touchedFileIds: string[] = [];
      const archivedFileIds: string[] = [];

      for (const item of items) {
        if (item.path === "SKILL.md") continue;
        const existingOverlay = existingOverlayByPath.get(item.path);
        const remoteEntry = remoteEffectiveFiles.get(item.path);

        if (item.plannedAction === "archive_native_file") {
          const pageIdToArchive = remoteEntry?.pageId ?? existingOverlay?.id ?? null;
          if (pageIdToArchive) {
            yield* notion.archivePage({ libraryId, pageId: pageIdToArchive });
            archivedFileIds.push(pageIdToArchive);
            updatedFilesCount++;
          }
          continue;
        }

        if (item.plannedAction === "upsert_file_delete_overlay") {
          const delRes = yield* withRetryableReadback(
            notion.upsertFilePage({
              libraryId,
              filesDs: binding.files_ds,
              existingPageId: existingOverlay?.id ?? remoteEntry?.pageId ?? null,
              skillId: liveSkill.id,
              path: item.path,
              status: "delete",
              externalUrl: "",
              sha256: "",
              executable: false,
              textContent: "",
            }),
            () =>
              notion.getSkillFiles({ filesDs: binding.files_ds, skillId: liveSkill.id }).pipe(
                Effect.map((rf) => {
                  const landed = rf.find((f) => f.path === item.path && f.status === "delete");
                  return landed ? { pageId: landed.id } : null;
                }),
              ),
          );
          touchedFileIds.push(delRes.pageId);
          updatedFilesCount++;
          continue;
        }

        const prepared = encodedSupporting.get(item.path)!;
        const luUpFile = luFilesByPath.get(item.path);
        const matchesLuUpFile = Boolean(
          luUpFile &&
            sha256Hex(luUpFile.bytes) === prepared.sha256 &&
            (luUpFile.executable || item.path.toLowerCase().endsWith(".sh")) ===
              (prepared.file.executable || item.path.toLowerCase().endsWith(".sh")),
        );
        const baseSha256 = liveSkill.originSourceId
          ? (upstreamShaByPath.get(item.path) ?? remoteEntry?.upstreamSha256)
          : isLocalUpstreamBacked
            ? matchesLuUpFile
              ? undefined
              : (upstreamShaByPath.get(item.path) ??
                remoteEntry?.upstreamSha256 ??
                (hasAuthoritativeLuBaseline
                  ? ZERO_BASE_SHA256
                  : (remoteEntry?.sha256 ?? ZERO_BASE_SHA256)))
            : undefined;
        const ovRes = yield* withRetryableReadback(
          notion.upsertFilePage({
            libraryId,
            filesDs: binding.files_ds,
            existingPageId: existingOverlay?.id ?? remoteEntry?.pageId ?? null,
            skillId: liveSkill.id,
            path: item.path,
            status: "override",
            externalUrl: "",
            sha256: prepared.sha256,
            ...(baseSha256 ? { baseSha256 } : {}),
            executable: prepared.file.executable,
            textContent: prepared.textContent,
          }),
          () =>
            Effect.gen(function* () {
              const remoteFiles = yield* notion.getSkillFiles({
                filesDs: binding.files_ds,
                skillId: liveSkill.id,
              });
              const candidate = remoteFiles.find(
                (f) => f.path === item.path && f.status === "override",
              );
              if (candidate && candidate.sha256 === prepared.sha256) {
                const remoteBody = yield* notion.readFileBody({
                  filePageId: candidate.id,
                  filePath: item.path,
                });
                if (sha256Hex(decodeSupportingFilePayload(remoteBody)) === prepared.sha256) {
                  return { pageId: candidate.id };
                }
              }
              return null;
            }),
        );
        touchedFileIds.push(ovRes.pageId);
        updatedFilesCount++;
      }

      // 2. Write SKILL.md if changed
      let nextPreviewHash: string | undefined;
      if (updatedMain) {
        yield* withRetryableReadback(
          notion.writeSkillBody({
            libraryId,
            skillId: liveSkill.id,
            markdownBody: localRawMain,
            preserveUpstreamChild: Boolean(liveSkill.originSourceId),
          }),
          () =>
            notion
              .readSkillBody(liveSkill.id)
              .pipe(
                Effect.map((rb) =>
                  isNotionMarkdownEquivalent(rb.rawMarkdown, localRawMain)
                    ? { upstreamFilesPageId: rb.upstreamFilesPageId }
                    : null,
                ),
              ),
        );
        if (
          liveSkill.originSourceId ||
          (isLocalUpstreamBacked &&
            (nextLuCustomMain === false || (!liveSkill.customMain && localMatchesLuMain)))
        ) {
          const afterBody = yield* notion.readSkillBody(liveSkill.id);
          nextPreviewHash = sha256Hex(afterBody.rawMarkdown);
        }
      } else if (
        isLocalUpstreamBacked &&
        (nextLuCustomMain === false || (!liveSkill.customMain && localMatchesLuMain))
      ) {
        const liveRawMainSha = sha256Hex(liveBody.rawMarkdown);
        if (liveSkill.previewHash !== liveRawMainSha) {
          nextPreviewHash = liveRawMainSha;
        }
      }

      // 3. Update Skills properties (Description, Custom Main, Preview Hash, Revision)
      const preservedSubDigest = liveSkill.originSourceId
        ? extractSubtreeDigestFromRevision(liveSkill.revision)
        : null;
      const newRevision = makeRevisionStamp(preservedSubDigest);
      yield* notion.updateSkillProps({
        libraryId,
        skillId: liveSkill.id,
        ...(isLocalUpstreamBacked ? { sourcePath: LOCAL_UPSTREAM_SOURCE_PATH } : {}),
        ...(descriptionChanged
          ? {
              description: descriptionChanged.to,
              ...(liveSkill.originSourceId
                ? { customDescription: true }
                : nextLuCustomDesc !== undefined
                  ? { customDescription: nextLuCustomDesc }
                  : {}),
            }
          : {}),
        ...(liveSkill.originSourceId && updatedMain
          ? { customMain: true }
          : nextLuCustomMain !== undefined
            ? { customMain: nextLuCustomMain }
            : {}),
        ...(nextPreviewHash !== undefined ? { previewHash: nextPreviewHash } : {}),
        revision: newRevision,
      });

      // 4. Optional adopt (after Notion writes succeed!) + refresh local catalog / store / exports
      let adoptedSourceDir = false;
      if (shouldAdopt) {
        const verifiedSafety = yield* assertSafeAdoptTargetEffect(absDir, adoptSafetyCtx);
        if (!verifiedSafety.isSymlink) {
          yield* Effect.promise(() =>
            unsealDirectoryTreeWritable(verifiedSafety.resolvedPath).catch(() => undefined),
          );
        }
        yield* trashPathEffect(absDir);
        adoptedSourceDir = true;
      }
      let syncWarnings: ReadonlyArray<string> = [];
      if (!args.deferSync) {
        const syncRep = yield* syncCommand({
          libraryId,
          dedupeWindowMs: 0,
          readYourWrites: { skillIds: [liveSkill.id], fileIds: touchedFileIds, archivedFileIds },
        });
        syncWarnings = syncRep.warnings;
      }
      const exportedAtSourcePath =
        !args.deferSync && adoptedSourceDir && isInExportRoot
          ? yield* Effect.promise(() => isManagedExportAtPath(absDir))
          : false;
      const scannedEntries = Array.from(scan.files.entries(), ([p, f]) => [p, f.bytes] as const);
      const portWarn = formatHardcodedStorePathWarning(
        qualifiedName,
        detectHardcodedStorePathsInFileMap({
          skillName: liveSkill.name,
          skillId: liveSkill.id,
          files: scannedEntries,
        }),
      );
      const isOwnedSkill = !liveSkill.originSourceId || ownedRepoDir !== null;
      const authoringWarn = isOwnedSkill
        ? formatOwnedSkillAuthoringPortabilityWarning(
            qualifiedName,
            detectOwnedSkillAuthoringPortabilityInFileMap({
              skillName: liveSkill.name,
              skillId: liveSkill.id,
              files: scannedEntries,
            }),
          )
        : null;
      const combinedWarnings = [...syncWarnings];
      if (portWarn && !combinedWarnings.includes(portWarn)) combinedWarnings.push(portWarn);
      if (authoringWarn && !combinedWarnings.includes(authoringWarn)) {
        combinedWarnings.push(authoringWarn);
      }

      return {
        dir: absDir,
        targetSkillId: liveSkill.id,
        targetSkillName: liveSkill.name,
        overwrite: true as const,
        dryRun: false,
        noChanges: false,
        descriptionChanged,
        ...(descriptionSkippedLocked ? { descriptionSkippedLocked: true } : {}),
        willSetCustomMain,
        updatedMain,
        updatedFiles: updatedFilesCount,
        items,
        newRevision,
        workdirCleaned: false as const,
        sourceDirPreserved: !adoptedSourceDir,
        adoptedSourceDir,
        adoptedFromExportRoot: adoptedSourceDir && isInExportRoot,
        exportedAtSourcePath,
        willAdopt: shouldAdopt,
        customMainActive: Boolean(
          liveSkill.originSourceId
            ? updatedMain || liveSkill.customMain
            : isLocalUpstreamBacked
              ? (nextLuCustomMain ?? liveSkill.customMain)
              : false,
        ),
        originSourceId: liveSkill.originSourceId,
        originSourceName: src?.name ?? null,
        qualifiedName,
        ownedRepoDir,
        touchedFileIds,
        archivedFileIds,
        warnings: combinedWarnings,
        blocked: false,
        blockedFiles: [],
      };
    });

    return isDryRun
      ? yield* runOverwrite
      : yield* store.withExclusiveLock(
          `push-${libraryId.slice(0, 8)}`,
          store.withLibrarySyncLock(libraryId, runOverwrite),
        );
  });
}
