import { randomUUID } from "node:crypto";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as nodePath from "node:path";
import { Clock, Duration, Effect, Schema } from "effect";
import {
  type AuthError,
  ConfigError,
  ConflictError,
  NotFoundError,
  NotionApiError,
  StoreError,
  UpstreamError,
} from "../domain/errors.ts";
import {
  type CatalogDocument,
  type CatalogEntry,
  type ConfigFile,
  type ExportMode,
  ExportSpecFileSchema,
  type ExportSpecTarget,
  type ExportTarget,
  type FileRecord,
  type ForeignTameRule,
  type LibraryBinding,
  type LibrarySnapshotState,
  type ManagedCopyMarker,
  type MaterializedFile,
  type RoutingHygieneMode,
  type SkillBundles,
  type SkillManifestDocument,
  type SkillRecord,
  type SkillVisibility,
  type SourceRecord,
  getConfiguredLocalUpstreams,
} from "../domain/models.ts";
import {
  IGNORED_MANAGED_COPY_BASENAMES,
  type LocalPatchIssue,
  type ResolvedStrictScope,
  type SkillEntrypointResolution,
  type SkillPacketFileSummary,
  VENDOR_TAMED_SENTINEL_FILE,
  applyAuthoritativeFrontmatter,
  applyAuthoritativeFrontmatterWithDiagnostics,
  assertWritableConfigOrFail,
  collectSkillRecordDirectAliases,
  computeEffectiveRev,
  computeRequiresClosure,
  computeSubtreeDigest,
  expandActiveRepoCommitVariants,
  extractSubtreeDigestFromRevision,
  filterCatalogSkills,
  filterEffectiveSkills,
  findRetiredSkillMatch,
  formatCatalogEntryInventoryBadge,
  formatCatalogEntryQualifiedName,
  formatInvalidSkillTargetMessage,
  hydrateCatalogEntrySource,
  inferSkillEntrypointFromFiles,
  isProfileAllowedInStrictScope,
  isSkillAndSourceEnabled,
  isValidSkillSlug,
  libShortHash,
  matchesProfiles,
  matchesSimpleGlob,
  matchesSourceFilter,
  matchesStrictScopeSeed,
  mergeExportExcludeLists,
  normalizeOverlayFiles,
  normalizeSkillSlug,
  normalizeSourceSlug,
  normalizeUuid,
  parseExportDirSpec,
  parseSkillFrontmatter,
  parseSupersededByTarget,
  resolveCatalogEntryWithLineageOrFail,
  resolveEntrySourceInfo,
  resolveExportSelection,
  resolveStrictScopeOrFail,
  resolveUniqueCatalogEntryOrFail,
  sha256Hex,
  splitScopedSkillTarget,
  stripLocalPatchAliasDirectives,
  synthesizeSkillCatalogPackage,
  validateLocalPatchSyntax,
} from "../domain/policy.ts";
import {
  type AdoptTargetSafetyContext,
  assertSafeAdoptTarget,
  inspectAdoptTargetSafety,
  inspectLocalFileSourceUrl,
} from "../edit/edit-engine.ts";
import { resolveOwnedRepoCheckoutForSource } from "../edit/provenance-migrate.ts";
import {
  type RetainedResourceStubHit,
  detectRetainedResourceStubInText,
  scanDirectoryHardcodedStorePaths,
  scanDirectoryOwnedAuthoringPortability,
  scanDirectoryRetainedResourceStubs,
  scanLocalSkillDirectory,
} from "../edit/skill-dir-scan.ts";
import { decodeSupportingFilePayload } from "../notion/markdown-blocks.ts";
import { NotionPort } from "../notion/notion-client.ts";
import { inspectCredentialsStatus } from "../store/credentials.ts";
import {
  DEAD_PROC_TMP_RE,
  LIVE_PID_STAGE_MAX_AGE_MS,
  STORE_STAGE_DIR_RE,
  type StorePackageExpectation,
  type StorePaths,
  StorePort,
  type StoreService,
  assertTestModeSafeTargetPath,
  assertTestModeSafeTargetPathEffect,
  atomicReplaceDirectorySymlink,
  atomicWriteJson,
  compactRepoGitBareCache,
  currentHomeDir,
  formatLibrarySyncLockName,
  inspectActiveDiskLocksReadOnly,
  inspectRepoGitBareCacheReadOnly,
  isProcessAlive,
  isStrictDescendantPath,
  measurePathBytes,
  moveToSystemTrash,
  removeContainedInternalCachePath,
  removeInternalCachePath,
  repoGitCacheKey,
  resolveHomePath,
  resolveRealHostHomeDir,
  sealDirectoryTreeReadOnly,
  unsealDirectoryTreeWritable,
} from "../store/store.ts";
import {
  type SkillUsageBucket,
  appendSkillUsageEvent,
  summarizeSkillUsage,
} from "../store/telemetry.ts";
import { UpstreamPort } from "../upstream/upstream.ts";
import {
  type ExportBrokenLinkItem,
  type ExportCollidingItem,
  type ExportCollisionClass,
  type ExportDirtyManagedCopyItem,
  type ExportExternalManagedItem,
  type ExportIgnoredEntryItem,
  type ExportRootsAuditCounts,
  type ExportRootsAuditSummary,
  type ExportShadowingItem,
  type ExportUnmanagedNewDirItem,
  type ExternalManagedFingerprint,
  type LocalUpstreamHealthItem,
  type OpenWorkdirsAuditSummary,
  type ScheduledSyncLastReport,
  type ScheduledUpstreamSummaryReport,
  auditExportRootsOffline,
  auditLocalUpstreamsOffline,
  auditOpenWorkdirsOffline,
  collectLibraryCatalogWarnings,
  detectExternalManagedFingerprint,
  evaluateRoutingHygieneOffline,
  readBackgroundJobReportsOffline,
  resolveBypassHostAuditDirs,
} from "./workbench-audit.ts";

export interface ReadYourWritesHint {
  readonly sourceIds?: ReadonlyArray<string>;
  readonly skillIds?: ReadonlyArray<string>;
  readonly archivedSkillIds?: ReadonlyArray<string>;
  readonly fileIds?: ReadonlyArray<string>;
  readonly archivedFileIds?: ReadonlyArray<string>;
}

export interface SyncOptions {
  readonly libraryId?: string;
  readonly full?: boolean;
  readonly dryRun?: boolean;
  readonly dedupeWindowMs?: number;
  readonly readYourWrites?: ReadYourWritesHint;
  readonly nowMs?: number;
  readonly lockTimeoutMs?: number;
  readonly coalesceOnLockContention?: boolean;
  readonly coalesceLockWaitMs?: number;
  readonly deferExportPaths?: ReadonlyArray<string>;
  readonly forceExports?: boolean;
}

export interface SyncPulledSummary {
  readonly added: ReadonlyArray<string>;
  readonly updated: ReadonlyArray<string>;
  readonly removed: ReadonlyArray<string>;
}

export interface SyncLocalPendingSummary {
  readonly openWorkdirs: ReadonlyArray<{ readonly skillName: string; readonly workdir: string }>;
  readonly unmanagedLocalSkills: ReadonlyArray<{ readonly name: string; readonly path: string }>;
  readonly unmanagedNewSkills: ReadonlyArray<{
    readonly name: string;
    readonly path: string;
    readonly hasSkillMd?: boolean;
  }>;
  readonly collidingExportDirs: ReadonlyArray<{
    readonly name: string;
    readonly path: string;
    readonly qualifiedName: string;
    readonly candidates?: ReadonlyArray<string>;
    readonly collisionClass: ExportCollisionClass;
    readonly kind: "plain_dir" | "external_symlink" | "plain_file";
    readonly frontmatterName?: string | null;
    readonly externalFingerprint?: ExternalManagedFingerprint;
    readonly linkTarget?: string;
    readonly rescueCommand: string | null;
    readonly remediation: string;
  }>;
  readonly dirtyManagedCopies: ReadonlyArray<ExportDirtyManagedCopyItem>;
  readonly shadowingExportDirs: ReadonlyArray<ExportShadowingItem>;
  readonly danglingLinks: ReadonlyArray<{
    readonly name: string;
    readonly path: string;
    readonly linkTarget: string;
    readonly managedStoreLink: boolean;
  }>;
  readonly uninitializedSources: ReadonlyArray<string>;
}

export interface ForeignTamedItem {
  readonly name: string;
  readonly sourcePath: string;
  readonly scanRoot: string;
  readonly mode: "trash" | "vendor";
  readonly ruleMatch: string;
  readonly manager?: string;
  readonly vendorDir?: string;
  readonly copiedFiles?: number;
  readonly deletedFiles?: number;
  readonly dryRun: boolean;
}

export interface PlannedExportTargetReport {
  readonly dest: string;
  readonly mode: ExportMode;
  readonly writable?: boolean;
  readonly wouldWrite: ReadonlyArray<string>;
  readonly wouldRemove: ReadonlyArray<string>;
  readonly wouldSkipConflicts: ReadonlyArray<ExportSkippedConflict>;
  readonly routerIncluded: boolean;
  readonly routerSkill: string | null;
  readonly totalSkills: number;
  readonly warnings: ReadonlyArray<string>;
}

export interface SyncReport {
  readonly libraryId: string;
  readonly dryRun?: boolean;
  readonly coalesced: boolean;
  readonly full: boolean;
  readonly catalogCount: number;
  readonly visibilityCounts: {
    readonly always: number;
    readonly discoverable: number;
    readonly manual: number;
  };
  readonly materializedCount: number;
  readonly exportedCount: number;
  readonly prunedCount: number;
  readonly plannedMaterializations?: ReadonlyArray<string>;
  readonly plannedPrunes?: ReadonlyArray<string>;
  readonly plannedExports?: ReadonlyArray<PlannedExportTargetReport>;
  readonly tamedForeign?: ReadonlyArray<ForeignTamedItem>;
  readonly pulled: SyncPulledSummary;
  readonly localPending: SyncLocalPendingSummary;
  readonly warnings: ReadonlyArray<string>;
}

export { parseExportDirSpec };

export interface ManagedCopyInspection {
  readonly isManaged: boolean;
  readonly marker: ManagedCopyMarker | null;
  readonly version: 1 | 2 | null;
  readonly dirty: boolean;
  readonly modifiedFiles: ReadonlyArray<string>;
  readonly addedFiles: ReadonlyArray<string>;
  readonly deletedFiles: ReadonlyArray<string>;
  readonly dirtyDetails: ReadonlyArray<string>;
}

async function collectCopyDirectoryFileDigests(dirPath: string): Promise<{
  readonly files: Map<string, string>;
  readonly irregularPaths: string[];
}> {
  const files = new Map<string, string>();
  const irregularPaths: string[] = [];

  const walk = async (curAbs: string, relPrefix: string): Promise<void> => {
    const entries = await fsp.readdir(curAbs);
    entries.sort((a, b) => a.localeCompare(b));
    for (const name of entries) {
      if (IGNORED_MANAGED_COPY_BASENAMES.has(name)) continue;
      const full = nodePath.join(curAbs, name);
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      const lst = await fsp.lstat(full);
      if (lst.isSymbolicLink()) {
        irregularPaths.push(rel);
      } else if (lst.isDirectory()) {
        await walk(full, rel);
      } else if (lst.isFile()) {
        const bytes = await fsp.readFile(full);
        files.set(rel, sha256Hex(bytes));
      } else {
        irregularPaths.push(rel);
      }
    }
  };

  await walk(dirPath, "");
  return { files, irregularPaths };
}

export async function inspectManagedCopyDir(dirPath: string): Promise<ManagedCopyInspection> {
  const markerPath = nodePath.join(dirPath, ".ntn-managed-copy.json");
  const markerLst = await fsp.lstat(markerPath).catch(() => null);
  if (!markerLst || !markerLst.isFile()) {
    return {
      isManaged: false,
      marker: null,
      version: null,
      dirty: false,
      modifiedFiles: [],
      addedFiles: [],
      deletedFiles: [],
      dirtyDetails: [],
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(await fsp.readFile(markerPath, "utf8"));
  } catch {
    return {
      isManaged: true,
      marker: null,
      version: null,
      dirty: true,
      modifiedFiles: [".ntn-managed-copy.json"],
      addedFiles: [],
      deletedFiles: [],
      dirtyDetails: ["corrupted: .ntn-managed-copy.json"],
    };
  }

  if (
    !parsed ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    typeof (parsed as { skillId?: unknown }).skillId !== "string" ||
    typeof (parsed as { effectiveRev?: unknown }).effectiveRev !== "string"
  ) {
    return {
      isManaged: true,
      marker: null,
      version: null,
      dirty: true,
      modifiedFiles: [".ntn-managed-copy.json"],
      addedFiles: [],
      deletedFiles: [],
      dirtyDetails: ["corrupted: .ntn-managed-copy.json"],
    };
  }

  const rawObj = parsed as Record<string, unknown>;
  const marker: ManagedCopyMarker = {
    ...(rawObj.version === 2 || rawObj.version === 1 ? { version: rawObj.version } : {}),
    skillId: String(rawObj.skillId),
    ...(typeof rawObj.qualifiedName === "string" && rawObj.qualifiedName.trim()
      ? { qualifiedName: rawObj.qualifiedName.trim() }
      : {}),
    effectiveRev: String(rawObj.effectiveRev),
    ...(typeof rawObj.bundled === "boolean" ? { bundled: rawObj.bundled } : {}),
    ...(typeof rawObj.writable === "boolean" ? { writable: rawObj.writable } : {}),
    ...(rawObj.files && typeof rawObj.files === "object" && !Array.isArray(rawObj.files)
      ? { files: rawObj.files as Record<string, string> }
      : {}),
  };

  if (rawObj.version === 2 || "files" in rawObj) {
    if (!marker.files) {
      return {
        isManaged: true,
        marker,
        version: 2,
        dirty: true,
        modifiedFiles: [".ntn-managed-copy.json"],
        addedFiles: [],
        deletedFiles: [],
        dirtyDetails: ["corrupted: .ntn-managed-copy.json (missing files manifest)"],
      };
    }
    const { files: diskFiles, irregularPaths } = await collectCopyDirectoryFileDigests(dirPath);
    const modifiedFiles: string[] = [];
    const addedFiles: string[] = [];
    const deletedFiles: string[] = [];

    const irregularSet = new Set(irregularPaths);
    for (const [rel, expectedRaw] of Object.entries(marker.files)) {
      const expected = String(expectedRaw).trim().toLowerCase();
      if (irregularSet.has(rel)) {
        modifiedFiles.push(rel);
      } else if (!diskFiles.has(rel)) {
        deletedFiles.push(rel);
      } else if (diskFiles.get(rel) !== expected) {
        modifiedFiles.push(rel);
      }
    }
    for (const [rel] of diskFiles) {
      if (!Object.prototype.hasOwnProperty.call(marker.files, rel)) {
        addedFiles.push(rel);
      }
    }
    for (const rel of irregularPaths) {
      if (!Object.prototype.hasOwnProperty.call(marker.files, rel)) {
        addedFiles.push(rel);
      }
    }
    modifiedFiles.sort((a, b) => a.localeCompare(b));
    addedFiles.sort((a, b) => a.localeCompare(b));
    deletedFiles.sort((a, b) => a.localeCompare(b));
    const dirtyDetails = [
      ...modifiedFiles.map((p) => `modified: ${p}`),
      ...addedFiles.map((p) => `added: ${p}`),
      ...deletedFiles.map((p) => `deleted: ${p}`),
    ];
    return {
      isManaged: true,
      marker,
      version: 2,
      dirty: dirtyDetails.length > 0,
      modifiedFiles,
      addedFiles,
      deletedFiles,
      dirtyDetails,
    };
  }

  // Backward-compatible v1 marker ({ skillId, effectiveRev })
  return {
    isManaged: true,
    marker,
    version: 1,
    dirty: false,
    modifiedFiles: [],
    addedFiles: [],
    deletedFiles: [],
    dirtyDetails: [],
  };
}

export function isVerifiedCleanManagedCopy(
  inspection: ManagedCopyInspection | null | undefined,
): boolean {
  return Boolean(inspection?.isManaged && inspection.version === 2 && !inspection.dirty);
}

function formatDirtyManagedCopyRescueHint(
  copyDir: string,
  qualifiedName: string,
  options?: { readonly skillId?: string | null; readonly bundled?: boolean },
): string {
  const exportRootDir = nodePath.dirname(nodePath.resolve(copyDir));
  if (options?.bundled === true) {
    return `ntn-skills skill --install --dest "${exportRootDir}:copy" --force`;
  }
  if (options?.skillId?.startsWith("_router-")) {
    return `ntn-skills export --to "${exportRootDir}:copy" --force`;
  }
  return `ntn-skills push "${copyDir}" --to "${qualifiedName}" --overwrite --adopt`;
}

function makeEmptyExportRootsAuditSummary(): ExportRootsAuditSummary {
  const zeroCounts: ExportRootsAuditCounts = {
    healthyManaged: 0,
    brokenManagedLinks: 0,
    externalDanglingLinks: 0,
    dirtyManagedCopies: 0,
    slotCollisions: 0,
    sameOriginUnpacked: 0,
    foreignOccupants: 0,
    shadowingDirs: 0,
    externalManagedDirs: 0,
    ignoredEntries: 0,
    unmanagedNewDirs: 0,
    totalCollisionsAndModified: 0,
  };
  return {
    targets: [],
    extraTargets: [],
    brokenManagedLinks: [],
    externalDanglingLinks: [],
    collidingDirs: [],
    slotCollisions: [],
    shadowingDirs: [],
    externalManagedDirs: [],
    ignoredEntries: [],
    unmanagedNewDirs: [],
    dirtyManagedCopies: [],
    counts: { ...zeroCounts },
    radarCounts: { ...zeroCounts },
  };
}

async function classifyForeignDirectorySlotCollision(args: {
  readonly entryPath: string;
  readonly slotSkillName: string;
  readonly qualifiedName: string;
  readonly skillId: string;
}): Promise<{
  readonly collisionClass: ExportCollisionClass;
  readonly rescueCommand: string | null;
  readonly remediation: string;
}> {
  if (args.skillId.startsWith("_router-")) {
    return {
      collisionClass: "foreign_occupant",
      rescueCommand: null,
      remediation: `relocate '${args.entryPath}', disable external injection, or configure a different router.name / router.enabled=false`,
    };
  }
  const fp = await detectExternalManagedFingerprint(args.entryPath);
  const mdRaw = await fsp
    .readFile(nodePath.join(args.entryPath, "SKILL.md"), "utf8")
    .catch(() => null);
  const fmName = mdRaw !== null ? (parseSkillFrontmatter(mdRaw).name?.trim() ?? "") : "";
  const fmNorm = fmName ? normalizeSkillSlug(fmName) || fmName.toLowerCase() : "";
  const slotNorm =
    normalizeSkillSlug(args.slotSkillName) || args.slotSkillName.trim().toLowerCase();
  if (fp.detected) {
    const mgr = fp.manager ? `external tool '${fp.manager}'` : "an external tool";
    return {
      collisionClass: "foreign_occupant",
      rescueCommand: null,
      remediation: `managed by ${mgr}; disable external auto-injection, configure 'foreign_tame', relocate '${args.entryPath}', or add '${args.slotSkillName}' to export 'exclude'`,
    };
  }
  if (fmNorm && fmNorm !== slotNorm) {
    return {
      collisionClass: "foreign_occupant",
      rescueCommand: null,
      remediation: `declares mismatched frontmatter name '${fmName}' (expected '${args.slotSkillName}'); relocate '${args.entryPath}', import under a distinct slug via 'ntn-skills new "${args.entryPath}" --name "<distinct-slug>"', or add '${args.slotSkillName}' to export 'exclude'`,
    };
  }
  const rescueCommand = formatDirtyManagedCopyRescueHint(args.entryPath, args.qualifiedName, {
    skillId: args.skillId,
  });
  return {
    collisionClass: "same_origin_unpacked",
    rescueCommand,
    remediation: `reconcile & adopt via '${rescueCommand}'`,
  };
}

function formatDirtyManagedCopyWarning(args: {
  readonly skillName: string;
  readonly copyDir: string;
  readonly qualifiedName: string;
  readonly dirtyDetails: ReadonlyArray<string>;
  readonly action: "update" | "switch_to_symlink" | "retire";
  readonly skillId?: string | null;
  readonly bundled?: boolean;
}): string {
  const verb =
    args.action === "retire"
      ? "retiring"
      : args.action === "switch_to_symlink"
        ? "switching :copy -> :symlink at"
        : "overwriting";
  const summary =
    args.dirtyDetails.length <= 4
      ? args.dirtyDetails.join(", ")
      : `${args.dirtyDetails.slice(0, 4).join(", ")}, ... (+${args.dirtyDetails.length - 4} more)`;
  const rescue = formatDirtyManagedCopyRescueHint(args.copyDir, args.qualifiedName, {
    ...(args.skillId !== undefined ? { skillId: args.skillId } : {}),
    ...(args.bundled !== undefined ? { bundled: args.bundled } : {}),
  });
  if (args.bundled === true || args.skillId?.startsWith("_router-")) {
    return `[dirty_managed_copy] Skipped ${verb} '${args.skillName}' at '${args.copyDir}': local modifications detected (${summary}). Directory preserved untouched; refresh clean copy (moving tampered copy to Trash) via '${rescue}'.`;
  }
  return `[dirty_managed_copy] Skipped ${verb} '${args.skillName}' at '${args.copyDir}': local modifications detected (${summary}). Directory preserved untouched; rescue edits to Notion via '${rescue}' (or pass --force to 'ntn-skills export' to move tampered copy to Trash).`;
}

function isHomeOrEnvPrefixed(raw: string): boolean {
  return (
    raw === "~" ||
    raw.startsWith("~/") ||
    raw.startsWith("~\\") ||
    raw === "$HOME" ||
    raw.startsWith("$HOME/") ||
    raw.startsWith("$HOME\\") ||
    raw === "${HOME}" ||
    raw.startsWith("${HOME}/") ||
    raw.startsWith("${HOME}\\") ||
    raw === "$XDG_CONFIG_HOME" ||
    raw.startsWith("$XDG_CONFIG_HOME/") ||
    raw.startsWith("$XDG_CONFIG_HOME\\") ||
    raw === "${XDG_CONFIG_HOME}" ||
    raw.startsWith("${XDG_CONFIG_HOME}/") ||
    raw.startsWith("${XDG_CONFIG_HOME}\\") ||
    raw === "$XDG_DATA_HOME" ||
    raw.startsWith("$XDG_DATA_HOME/") ||
    raw.startsWith("$XDG_DATA_HOME\\") ||
    raw === "${XDG_DATA_HOME}" ||
    raw.startsWith("${XDG_DATA_HOME}/") ||
    raw.startsWith("${XDG_DATA_HOME}\\")
  );
}

export function resolveSpecRelativePath(rawPath: string, specFilePath: string): string {
  const trimmed = rawPath.trim();
  const baseDir = nodePath.dirname(nodePath.resolve(specFilePath));
  if (!trimmed) return baseDir;
  if (isHomeOrEnvPrefixed(trimmed)) {
    return resolveHomePath(trimmed);
  }
  if (nodePath.isAbsolute(trimmed)) {
    return nodePath.resolve(trimmed);
  }
  return nodePath.resolve(baseDir, trimmed);
}

function normalizeSpecTarget(
  raw: ExportSpecTarget,
  specFilePath: string,
  defaultMode?: ExportMode,
): ExportTarget {
  const parsedSpec = parseExportDirSpec(
    raw.dir,
    raw.mode ?? defaultMode ?? "symlink",
    raw.writable,
  );
  return {
    dir: resolveSpecRelativePath(parsedSpec.dir, specFilePath),
    ...(raw.profiles !== undefined ? { profiles: [...raw.profiles] } : {}),
    ...(raw.scenes !== undefined ? { scenes: [...raw.scenes] } : {}),
    ...(raw.default_only !== undefined ? { default_only: raw.default_only } : {}),
    ...(raw.include_non_default !== undefined
      ? { include_non_default: raw.include_non_default }
      : {}),
    ...(raw.include_all !== undefined ? { include_all: raw.include_all } : {}),
    ...(raw.skills !== undefined ? { skills: [...raw.skills] } : {}),
    ...(raw.bundles !== undefined ? { bundles: [...raw.bundles] } : {}),
    ...(raw.exclude !== undefined ? { exclude: [...raw.exclude] } : {}),
    ...(raw.ignore !== undefined ? { ignore: [...raw.ignore] } : {}),
    ...(raw.include_requires !== undefined ? { include_requires: raw.include_requires } : {}),
    ...(raw.router !== undefined ? { router: raw.router } : {}),
    mode: parsedSpec.mode,
    ...(parsedSpec.writable !== undefined ? { writable: parsedSpec.writable } : {}),
  };
}

export interface LoadedExportSpecFile {
  readonly specPath: string;
  readonly bundles: SkillBundles;
  readonly targets: ReadonlyArray<ExportTarget>;
}

export function loadExportSpecFile(args: {
  readonly specPath: string;
  readonly baseBundles?: SkillBundles;
  readonly defaultMode?: ExportMode;
}): Effect.Effect<LoadedExportSpecFile, ConfigError> {
  const absSpecPath = resolveHomePath(args.specPath);
  return Effect.tryPromise({
    try: async () => {
      const rawText = await fsp.readFile(absSpecPath, "utf8");
      const parsed: unknown = JSON.parse(rawText);
      const decoded = Schema.decodeUnknownSync(ExportSpecFileSchema)(parsed);

      let localBundles: SkillBundles = {};
      let rawTargets: ReadonlyArray<ExportSpecTarget>;
      if (Array.isArray(decoded)) {
        rawTargets = decoded;
      } else if ("exports" in decoded) {
        localBundles = decoded.bundles ?? {};
        rawTargets = decoded.exports;
      } else if ("dir" in decoded) {
        rawTargets = [decoded];
      } else {
        throw new Error("Unsupported export spec shape.");
      }

      const mergedBundles: Record<string, ReadonlyArray<string>> = {
        ...(args.baseBundles ?? {}),
        ...localBundles,
      };
      const targets = rawTargets.map((t) => normalizeSpecTarget(t, absSpecPath, args.defaultMode));

      return {
        specPath: absSpecPath,
        bundles: mergedBundles,
        targets,
      };
    },
    catch: (err) =>
      new ConfigError({
        path: absSpecPath,
        message: `Invalid export spec file at ${absSpecPath}: ${String(err)}`,
      }),
  });
}

export interface ResolvedExportTarget {
  readonly target: ExportTarget;
  readonly bundles: SkillBundles;
  readonly sourceFile: string | null;
}

export interface ResolvedConfiguredExports {
  readonly targets: ReadonlyArray<ResolvedExportTarget>;
  readonly warnings: ReadonlyArray<string>;
  readonly hasIncludeErrors?: boolean;
}

export function resolveConfiguredExports(
  config: ConfigFile,
  configPath: string,
): Effect.Effect<ResolvedConfiguredExports, never> {
  return Effect.gen(function* () {
    const baseBundles: SkillBundles = config.bundles ?? {};
    const globalExportIgnore = config.export_ignore;
    const targets: ResolvedExportTarget[] = [];
    const warnings: string[] = [];
    let hasIncludeErrors = false;
    const seenDirs = new Map<string, string>();

    const registerTarget = (
      rawTarget: ExportTarget,
      bundles: SkillBundles,
      sourceFile: string | null,
    ): void => {
      const parsedSpec = parseExportDirSpec(rawTarget.dir, rawTarget.mode, rawTarget.writable);
      const mergedExclude = mergeExportExcludeLists(globalExportIgnore, rawTarget.exclude);
      const mergedIgnore =
        rawTarget.ignore !== undefined
          ? mergeExportExcludeLists(globalExportIgnore, rawTarget.ignore)
          : undefined;
      const target: ExportTarget = {
        ...rawTarget,
        dir: parsedSpec.dir,
        mode: parsedSpec.mode,
        ...(parsedSpec.writable !== undefined ? { writable: parsedSpec.writable } : {}),
        ...(mergedExclude !== undefined ? { exclude: mergedExclude } : {}),
        ...(mergedIgnore !== undefined ? { ignore: mergedIgnore } : {}),
      };
      const resolvedDir = resolveHomePath(target.dir);
      const prevOwner = seenDirs.get(resolvedDir);
      if (prevOwner !== undefined) {
        warnings.push(
          `Duplicate export target directory '${resolvedDir}' (${sourceFile ?? "config.exports"} conflicts with ${prevOwner}); skipped duplicate target to avoid clobbering.`,
        );
        return;
      }
      seenDirs.set(resolvedDir, sourceFile ?? "config.exports");
      targets.push({ target, bundles, sourceFile });
    };

    for (const target of config.exports) {
      registerTarget(target, baseBundles, null);
    }

    for (const rawIncludePath of config.include_exports ?? []) {
      const trimmed = rawIncludePath.trim();
      if (!trimmed) continue;
      const absIncludePath = resolveSpecRelativePath(trimmed, configPath);
      const loadedRes = yield* loadExportSpecFile({
        specPath: absIncludePath,
        baseBundles,
      }).pipe(Effect.result);

      if (loadedRes._tag === "Failure") {
        hasIncludeErrors = true;
        warnings.push(
          `Failed to load include_exports '${trimmed}' (${absIncludePath}): ${loadedRes.failure.message}; skipped.`,
        );
        continue;
      }

      for (const target of loadedRes.success.targets) {
        registerTarget(target, loadedRes.success.bundles, loadedRes.success.specPath);
      }
    }

    return { targets, warnings, hasIncludeErrors };
  });
}

function makeEmptyLocalPendingSummary(): SyncLocalPendingSummary {
  return {
    openWorkdirs: [],
    unmanagedLocalSkills: [],
    unmanagedNewSkills: [],
    collidingExportDirs: [],
    dirtyManagedCopies: [],
    shadowingExportDirs: [],
    danglingLinks: [],
    uninitializedSources: [],
  };
}

async function inspectLocalPendingState(args: {
  readonly libraryId: string;
  readonly workRoot: string;
  readonly storeRoot: string;
  readonly exports: ReadonlyArray<ExportTarget>;
  readonly sources: Readonly<Record<string, SourceRecord>>;
  readonly skills: Readonly<Record<string, SkillRecord>>;
  readonly hostProfiles?: ReadonlyArray<string>;
  readonly bundles?: SkillBundles;
  readonly targetBundlesByDir?: ReadonlyMap<string, SkillBundles>;
  readonly exportIgnore?: ReadonlyArray<string>;
  readonly extraAuditDirs?: ReadonlyArray<string>;
  readonly autoAuditHostDirs?: boolean;
  readonly deferExportPaths?: ReadonlyArray<string>;
}): Promise<SyncLocalPendingSummary> {
  const deferredPathSet = new Set<string>();
  for (const rawDef of args.deferExportPaths ?? []) {
    const absDef = nodePath.resolve(resolveHomePath(rawDef));
    deferredPathSet.add(absDef);
    const realDef = await fsp.realpath(absDef).catch(() => absDef);
    deferredPathSet.add(realDef);
  }
  const isDeferredPath = async (candidate: string): Promise<boolean> => {
    if (deferredPathSet.size === 0) return false;
    const absCand = nodePath.resolve(candidate);
    if (deferredPathSet.has(absCand)) return true;
    const realCand = await fsp.realpath(absCand).catch(() => absCand);
    return deferredPathSet.has(realCand);
  };

  // 1. Open unpushed edit workdirs belonging to this library
  const openWorkdirs: Array<{ skillName: string; workdir: string }> = [];
  const workEntries = await fsp.readdir(args.workRoot).catch(() => [] as string[]);
  for (const d of workEntries.sort()) {
    if (d.startsWith(".")) continue;
    const full = nodePath.join(args.workRoot, d);
    try {
      const raw = JSON.parse(await fsp.readFile(nodePath.join(full, ".ntn-skill.json"), "utf8"));
      if (raw && (!raw.libraryId || normalizeUuid(String(raw.libraryId)) === args.libraryId)) {
        openWorkdirs.push({
          skillName: String(raw.skillName ?? d),
          workdir: full,
        });
      }
    } catch {
      // ignore non-workdir
    }
  }

  // 2. Three-way export root audit: brand-new unmanaged skills vs colliding/dirty dirs vs broken symlinks
  const exportAudit = await auditExportRootsOffline({
    exports: args.exports,
    storeRoot: args.storeRoot,
    sources: args.sources,
    skills: args.skills,
    inspectManagedCopy: inspectManagedCopyDir,
    ...(args.hostProfiles ? { hostProfiles: args.hostProfiles } : {}),
    ...(args.bundles ? { bundles: args.bundles } : {}),
    ...(args.targetBundlesByDir ? { targetBundlesByDir: args.targetBundlesByDir } : {}),
    ...(args.exportIgnore ? { exportIgnore: args.exportIgnore } : {}),
    ...(args.extraAuditDirs ? { extraAuditDirs: args.extraAuditDirs } : {}),
    ...(args.autoAuditHostDirs !== undefined ? { autoAuditHostDirs: args.autoAuditHostDirs } : {}),
  });
  const unmanagedNewSkills = (
    await Promise.all(
      exportAudit.unmanagedNewDirs.map(async (u) =>
        (await isDeferredPath(u.path))
          ? null
          : {
              name: u.name,
              path: u.path,
              hasSkillMd: u.hasSkillMd,
            },
      ),
    )
  ).filter((u): u is NonNullable<typeof u> => u !== null);
  const unmanagedLocalSkills = unmanagedNewSkills.map((u) => ({
    name: u.name,
    path: u.path,
  }));
  const collidingExportDirs = (
    await Promise.all(
      exportAudit.collidingDirs.map(async (c) =>
        (await isDeferredPath(c.path))
          ? null
          : {
              name: c.name,
              path: c.path,
              qualifiedName: c.qualifiedName,
              ...(c.candidates ? { candidates: c.candidates } : {}),
              collisionClass: c.collisionClass,
              kind: c.kind,
              ...(c.frontmatterName !== undefined ? { frontmatterName: c.frontmatterName } : {}),
              ...(c.externalFingerprint ? { externalFingerprint: c.externalFingerprint } : {}),
              ...(c.linkTarget ? { linkTarget: c.linkTarget } : {}),
              rescueCommand: c.rescueCommand,
              remediation: c.remediation,
            },
      ),
    )
  ).filter((c): c is NonNullable<typeof c> => c !== null);
  const danglingLinks = [
    ...exportAudit.brokenManagedLinks.filter((l) => !l.isExtraAuditRoot),
    ...exportAudit.externalDanglingLinks,
  ].map((l) => ({
    name: l.name,
    path: l.path,
    linkTarget: l.linkTarget,
    managedStoreLink: l.managedStoreLink,
  }));

  // 3. Hand-created Notion Sources that have not yet been scanned into Skills
  const sourceIdsWithSkills = new Set<string>();
  for (const sk of Object.values(args.skills)) {
    if (sk.originSourceId && sk.enabled) {
      sourceIdsWithSkills.add(sk.originSourceId);
    }
  }
  const candidateUninitSources = Object.values(args.sources).filter(
    (src) =>
      src.enabled &&
      Boolean(src.repoUrl.trim()) &&
      !src.pinnedCommit &&
      !sourceIdsWithSkills.has(src.id),
  );
  const uninitializedSources: string[] = [];
  for (const src of candidateUninitSources) {
    const fileProbe = await inspectLocalFileSourceUrl(src.repoUrl);
    if (fileProbe.isFileUrl && !fileProbe.exists) continue;
    uninitializedSources.push(src.name);
  }
  uninitializedSources.sort();

  return {
    openWorkdirs,
    unmanagedLocalSkills,
    unmanagedNewSkills,
    collidingExportDirs,
    dirtyManagedCopies: exportAudit.dirtyManagedCopies,
    shadowingExportDirs: exportAudit.shadowingDirs,
    danglingLinks,
    uninitializedSources,
  };
}

export interface LoadedSkillResult {
  readonly entry: CatalogEntry;
  readonly storeDir: string;
  readonly displayDir: string;
  readonly skillMarkdownPath: string;
  readonly skillMarkdown: string;
  readonly requiresPaths: Readonly<Record<string, string>>;
  readonly packetFiles?: ReadonlyArray<SkillPacketFileSummary>;
  readonly entrypointResolution?: SkillEntrypointResolution;
  readonly resolvedFromAlias?: string;
}

export interface ResolveLogicalDisplayDirOptions {
  readonly storePaths: StorePaths;
  readonly entry: CatalogEntry;
  readonly storeDir: string;
  readonly configuredExports?: ReadonlyArray<ExportTarget>;
}

async function isSymlinkMatchingRealStore(
  candidatePath: string,
  expectedRealStore: string,
): Promise<boolean> {
  try {
    const lst = await fsp.lstat(candidatePath);
    if (!lst.isSymbolicLink()) return false;
    const targetReal = await fsp.realpath(candidatePath);
    return targetReal === expectedRealStore;
  } catch {
    return false;
  }
}

export async function resolveLogicalSkillDisplayDir(
  options: ResolveLogicalDisplayDirOptions,
): Promise<string> {
  const realStore = await fsp
    .realpath(options.storeDir)
    .catch(() => nodePath.resolve(options.storeDir));
  const slug = normalizeSkillSlug(options.entry.name) || options.entry.name.trim();

  for (const exp of options.configuredExports ?? []) {
    if (exp.mode !== "symlink") continue;
    const expRoot = resolveHomePath(exp.dir);
    const expCandidate = nodePath.join(expRoot, slug);
    if (await isSymlinkMatchingRealStore(expCandidate, realStore)) {
      return expCandidate;
    }
  }

  const candidateByName = nodePath.join(options.storePaths.byNameRoot, slug);
  if (await isSymlinkMatchingRealStore(candidateByName, realStore)) {
    return candidateByName;
  }

  if (!options.entry.skillId.startsWith("_router-")) {
    const srcInfo = resolveEntrySourceInfo(options.entry);
    const bucketSlug = srcInfo.sourceSlug ?? "native";
    const candidateBySource = nodePath.join(options.storePaths.bySourceRoot, bucketSlug, slug);
    if (await isSymlinkMatchingRealStore(candidateBySource, realStore)) {
      return candidateBySource;
    }
  }

  return options.storeDir;
}

export interface SkillPacketInventory {
  readonly packetFiles: ReadonlyArray<SkillPacketFileSummary>;
  readonly entrypointResolution: SkillEntrypointResolution;
}

const PACKET_INVENTORY_SKIP_NAMES = new Set([
  ".ntn-manifest.json",
  ".ntn-skill.json",
  ".ntn-managed-copy.json",
  ".ntn-vendor-tamed.json",
  ".DS_Store",
  ".git",
  "node_modules",
  "__pycache__",
  ".venv",
  ".cache",
  ".state",
]);

async function sniffLeadingShebang(absPath: string, sizeBytes: number): Promise<boolean> {
  if (sizeBytes < 2 || sizeBytes > 1024 * 1024) return false;
  let fh: fsp.FileHandle | null = null;
  try {
    fh = await fsp.open(absPath, "r");
    const buf = Buffer.alloc(2);
    const { bytesRead } = await fh.read(buf, 0, 2, 0);
    return bytesRead === 2 && buf[0] === 0x23 && buf[1] === 0x21;
  } catch {
    return false;
  } finally {
    if (fh) {
      await fh.close().catch(() => undefined);
    }
  }
}

export async function collectSkillPacketInventory(
  skillDir: string,
  skillName?: string,
): Promise<SkillPacketInventory> {
  const files: SkillPacketFileSummary[] = [];
  let packageJsonBin: unknown = undefined;
  const walk = async (absDir: string, relPrefix: string): Promise<void> => {
    const entries = await fsp.readdir(absDir, { withFileTypes: true }).catch(() => []);
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const d of entries) {
      if (PACKET_INVENTORY_SKIP_NAMES.has(d.name) || d.name.startsWith(".ntn-")) continue;
      if (d.isSymbolicLink()) continue;
      const absPath = nodePath.join(absDir, d.name);
      const relPath = relPrefix ? `${relPrefix}/${d.name}` : d.name;
      if (d.isDirectory()) {
        await walk(absPath, relPath);
      } else if (d.isFile()) {
        if (relPath === "SKILL.md") continue;
        const st = await fsp.stat(absPath).catch(() => null);
        if (!st) continue;
        const executable = (st.mode & 0o111) !== 0;
        const topSeg = relPrefix ? relPrefix.split("/")[0]!.toLowerCase() : "";
        const shouldSniffShebang =
          !executable &&
          !nodePath.extname(d.name) &&
          (topSeg === "" || topSeg === "scripts" || topSeg === "bin" || topSeg === "src");
        const hasShebang = shouldSniffShebang ? await sniffLeadingShebang(absPath, st.size) : false;
        files.push({
          path: relPath,
          sizeBytes: st.size,
          executable,
          ...(hasShebang ? { hasShebang: true } : {}),
        });
        if (relPath === "package.json" && st.size <= 256 * 1024) {
          try {
            const rawPkg = JSON.parse(await fsp.readFile(absPath, "utf8")) as { bin?: unknown };
            packageJsonBin = rawPkg.bin;
          } catch {
            // ignore malformed package.json
          }
        }
      }
    }
  };
  await walk(skillDir, "");
  const entrypointResolution = inferSkillEntrypointFromFiles({
    files,
    ...(skillName ? { skillName } : {}),
    ...(packageJsonBin !== undefined ? { packageJsonBin } : {}),
  });
  return { packetFiles: files, entrypointResolution };
}

export function resolveLibraryContext(
  config: ConfigFile,
  explicitLibraryId?: string,
): { readonly libraryId: string; readonly binding: LibraryBinding } | null {
  const rawId = explicitLibraryId ?? process.env.NTN_SKILLS_LIBRARY ?? config.default_library;
  const libraryId = normalizeUuid(rawId);
  const binding = config.libraries[libraryId] ?? config.libraries[rawId];
  if (!binding) return null;
  return { libraryId, binding };
}

export function loadResolvedLibrary(
  explicitLibraryId?: string,
): Effect.Effect<
  { readonly config: ConfigFile; readonly libraryId: string; readonly binding: LibraryBinding },
  ConfigError | NotFoundError,
  StorePort
> {
  return Effect.gen(function* () {
    const store = yield* StorePort;
    const config = yield* store.readConfig();
    const resolved = resolveLibraryContext(config, explicitLibraryId);
    if (!resolved) {
      return yield* Effect.fail(
        new NotFoundError({
          entity: "library",
          target: explicitLibraryId ?? config.default_library,
          message: `Library not registered in ${store.paths.configPath}. Run 'ntn-skills init --root <page-id>'.`,
        }),
      );
    }
    return { config, ...resolved };
  });
}

const EMPTY_PAYLOAD_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

function readInlineFileBytesGuarded(
  ov: Pick<FileRecord, "id" | "path" | "sha256">,
): Effect.Effect<Uint8Array, NotionApiError | AuthError | StoreError, NotionPort> {
  return Effect.gen(function* () {
    const notion = yield* NotionPort;
    const expectedSha = ov.sha256.trim().toLowerCase();
    const expectsNonEmpty = expectedSha.length > 0 && expectedSha !== EMPTY_PAYLOAD_SHA256;
    const firstTxt = yield* notion.readFileBody({ filePageId: ov.id, filePath: ov.path });
    const firstBytes = decodeSupportingFilePayload(firstTxt);
    if (!expectsNonEmpty || firstBytes.byteLength > 0) {
      return firstBytes;
    }
    yield* Effect.sleep(Duration.millis(150));
    const retryTxt = yield* notion.readFileBody({ filePageId: ov.id, filePath: ov.path });
    const retryBytes = decodeSupportingFilePayload(retryTxt);
    if (retryBytes.byteLength > 0) {
      return retryBytes;
    }
    return yield* Effect.fail(
      new NotionApiError({
        message: `Notion Files page '${ov.path}' (${ov.id}) returned empty blocks while SHA256=${expectedSha.slice(0, 12)} expects non-empty content.`,
        retryable: true,
      }),
    );
  });
}

export function resolveOverlayBytes(
  ov: FileRecord,
): Effect.Effect<
  Uint8Array,
  NotionApiError | AuthError | UpstreamError | StoreError,
  NotionPort | UpstreamPort
> {
  return Effect.gen(function* () {
    const upstream = yield* UpstreamPort;
    if (ov.externalUrl) {
      return yield* upstream.downloadExternalAsset({
        url: ov.externalUrl,
        ...(ov.sha256 ? { expectedSha256: ov.sha256 } : {}),
      });
    }
    if (ov.attachmentUrls.length > 0) {
      return yield* upstream.downloadExternalAsset({
        url: ov.attachmentUrls[0]!,
        ...(ov.sha256 ? { expectedSha256: ov.sha256 } : {}),
      });
    }
    return yield* readInlineFileBytesGuarded(ov);
  });
}

export interface InitLibraryOptions {
  readonly rootPageId: string;
  readonly setDefault?: boolean;
  readonly addDefaultExports?: boolean;
  readonly exportDirs?: ReadonlyArray<string>;
  readonly exportMode?: ExportMode;
  readonly profiles?: ReadonlyArray<string>;
  readonly prefetch?: ConfigFile["prefetch"];
  readonly createMissingTables?: boolean;
}

export interface InitLibraryResult {
  readonly libraryId: string;
  readonly binding: LibraryBinding;
  readonly configPath: string;
  readonly createdTables: ReadonlyArray<"sources" | "skills" | "files">;
  readonly exports: ReadonlyArray<ExportTarget>;
}

export function initLibraryCommand(
  args: InitLibraryOptions,
): Effect.Effect<
  InitLibraryResult,
  NotionApiError | AuthError | ConflictError | StoreError,
  NotionPort | StorePort
> {
  return Effect.gen(function* () {
    const notion = yield* NotionPort;
    const store = yield* StorePort;
    const existing = yield* store
      .readConfig()
      .pipe(Effect.catchTag("ConfigError", () => Effect.succeed(null)));
    yield* assertWritableConfigOrFail(existing, "init");
    const libraryId = normalizeUuid(args.rootPageId);

    let binding: LibraryBinding;
    let createdTables: ReadonlyArray<"sources" | "skills" | "files"> = [];
    if (args.createMissingTables === false) {
      binding = yield* notion.discoverLibrary(libraryId);
    } else {
      const boot = yield* notion.bootstrapLibrary(libraryId);
      binding = boot.binding;
      createdTables = boot.createdTables;
    }

    const nextLibraries: Record<string, LibraryBinding> = {
      ...(existing?.libraries ?? {}),
      [libraryId]: binding,
    };

    const resolvedProfiles =
      args.profiles && args.profiles.length > 0 ? [...args.profiles] : existing?.profiles;
    const targetProfiles =
      resolvedProfiles && resolvedProfiles.length > 0 ? [...resolvedProfiles] : ["default"];

    const defaultMode: ExportMode = args.exportMode ?? "symlink";

    const resolvedExports: ExportTarget[] =
      args.exportDirs && args.exportDirs.length > 0
        ? args.exportDirs.map((rawSpec) => {
            const parsed = parseExportDirSpec(rawSpec, defaultMode);
            return {
              dir: parsed.dir,
              profiles: targetProfiles,
              default_only: true,
              mode: parsed.mode,
              ...(parsed.writable !== undefined ? { writable: parsed.writable } : {}),
            };
          })
        : existing &&
            (existing.exports.length > 0 ||
              (existing.include_exports !== undefined && existing.include_exports.length > 0))
          ? existing.exports.map((exp) => {
              const parsed = parseExportDirSpec(exp.dir, exp.mode, exp.writable);
              return {
                ...exp,
                dir: parsed.dir,
                mode: parsed.mode,
                ...(parsed.writable !== undefined ? { writable: parsed.writable } : {}),
              };
            })
          : args.addDefaultExports !== false
            ? [
                {
                  dir: "~/.agents/skills",
                  profiles: targetProfiles,
                  default_only: true,
                  mode: defaultMode,
                },
              ]
            : [];

    for (const exp of resolvedExports) {
      const absExp = resolveHomePath(exp.dir);
      yield* assertTestModeSafeTargetPathEffect(absExp, "init-export-dir");
      yield* Effect.tryPromise(() => fsp.mkdir(absExp, { recursive: true })).pipe(
        Effect.catch(() => Effect.void),
      );
    }

    const nextConfig: ConfigFile = {
      version: 2,
      default_library:
        args.setDefault || !existing?.default_library
          ? libraryId
          : normalizeUuid(existing.default_library),
      libraries: nextLibraries,
      prefetch: args.prefetch ?? existing?.prefetch ?? "discoverable",
      ...(existing?.routing_hygiene ? { routing_hygiene: existing.routing_hygiene } : {}),
      ...(resolvedProfiles && resolvedProfiles.length > 0 ? { profiles: resolvedProfiles } : {}),
      ...(existing?.readonly !== undefined ? { readonly: existing.readonly } : {}),
      ...(existing?.scope ? { scope: existing.scope } : {}),
      ...(existing?.bundles ? { bundles: existing.bundles } : {}),
      ...(existing?.include_exports ? { include_exports: existing.include_exports } : {}),
      ...(existing?.export_ignore ? { export_ignore: existing.export_ignore } : {}),
      ...(existing?.extra_audit_dirs ? { extra_audit_dirs: existing.extra_audit_dirs } : {}),
      ...(existing?.auto_audit_host_dirs !== undefined
        ? { auto_audit_host_dirs: existing.auto_audit_host_dirs }
        : {}),
      ...(existing?.local_upstreams ? { local_upstreams: existing.local_upstreams } : {}),
      ...(existing?.localUpstreams ? { localUpstreams: existing.localUpstreams } : {}),
      ...(existing?.foreign_tame ? { foreign_tame: existing.foreign_tame } : {}),
      exports: resolvedExports,
    };

    yield* store.writeConfig(nextConfig);
    return {
      libraryId,
      binding,
      configPath: store.paths.configPath,
      createdTables,
      exports: resolvedExports,
    };
  });
}

async function resolveLocalCliCommandHint(homeDir: string): Promise<string> {
  const isExec = async (p: string): Promise<boolean> =>
    fsp
      .access(p, fsp.constants.X_OK)
      .then(() => true)
      .catch(() => false);
  for (const seg of (process.env.PATH ?? "").split(nodePath.delimiter)) {
    const dir = seg.trim();
    if (!dir) continue;
    if (await isExec(nodePath.join(dir, "ntn-skills"))) {
      return "ntn-skills";
    }
  }
  const candidates = [
    nodePath.join(process.env.HOME?.trim() || os.homedir(), ".local", "bin", "ntn-skills"),
    nodePath.join(homeDir, "bin", "ntn-skills"),
  ];
  for (const c of candidates) {
    if (await isExec(c)) return c;
  }
  return "ntn-skills";
}

export interface DoctorCheckItem {
  readonly name: string;
  readonly status: "pass" | "warn" | "fail";
  readonly detail: string;
  readonly hint?: string;
}

export interface DoctorReport {
  readonly ok: boolean;
  readonly libraryId: string | null;
  readonly configPath: string;
  readonly checks: ReadonlyArray<DoctorCheckItem>;
}

export interface DoctorCommandOptions {
  readonly libraryId?: string;
  readonly strict?: boolean;
}

export function doctorCommand(
  args: DoctorCommandOptions,
): Effect.Effect<DoctorReport, never, NotionPort | StorePort> {
  return Effect.gen(function* () {
    const notion = yield* NotionPort;
    const store = yield* StorePort;
    const checks: DoctorCheckItem[] = [];

    // 1. Credentials check
    const credInfo = yield* Effect.tryPromise(() =>
      inspectCredentialsStatus(store.paths.configPath),
    ).pipe(Effect.catch(() => Effect.succeed(null)));
    const envNotionToken = Boolean(
      process.env.NOTION_TOKEN?.trim() || process.env.NOTION_API_KEY?.trim(),
    );
    const hasNotionToken = Boolean(credInfo?.hasNotionToken || envNotionToken);
    const hasGithubToken = Boolean(
      credInfo?.hasGithubToken || process.env.GITHUB_TOKEN?.trim() || process.env.GH_TOKEN?.trim(),
    );
    if (!hasNotionToken) {
      checks.push({
        name: "credentials",
        status: "fail",
        detail: "NOTION_TOKEN not found in credentials.env or environment.",
        hint: `Write NOTION_TOKEN=ntn_... to ${credInfo?.path ?? "~/.config/ntn-skills/credentials.env"} with chmod 600.`,
      });
    } else if (credInfo?.exists && credInfo.modeOctal && credInfo.modeOctal !== "0600") {
      checks.push({
        name: "credentials",
        status: "warn",
        detail: `credentials.env has mode ${credInfo.modeOctal} (expected 0600); githubToken=${hasGithubToken}.`,
        hint: `Run: chmod 600 ${credInfo.path}`,
      });
    } else {
      checks.push({
        name: "credentials",
        status: "pass",
        detail: `NOTION_TOKEN configured (file=${credInfo?.exists ? credInfo.modeOctal : "env"}, githubToken=${hasGithubToken}).`,
      });
    }

    // 2. Config check
    const cfg = yield* store.readConfig().pipe(Effect.catch(() => Effect.succeed(null)));
    let libraryId: string | null = null;
    if (!cfg) {
      checks.push({
        name: "config",
        status: "fail",
        detail: `Missing or invalid config at ${store.paths.configPath}.`,
        hint: "Run: ntn-skills init --root <notion-page-url>",
      });
      return {
        ok: false,
        libraryId: null,
        configPath: store.paths.configPath,
        checks,
      };
    }

    const resolvedExports = yield* resolveConfiguredExports(cfg, store.paths.configPath);
    libraryId = normalizeUuid(args.libraryId ?? cfg.default_library);
    const binding = cfg.libraries[libraryId];
    if (!binding) {
      checks.push({
        name: "config",
        status: "fail",
        detail: `Library ${libraryId} is not bound in ${store.paths.configPath}.`,
        hint: `Run: ntn-skills init --root ${libraryId}`,
      });
    } else {
      const includeSuffix =
        cfg.include_exports && cfg.include_exports.length > 0
          ? ` (including ${cfg.include_exports.length} include_exports file(s))`
          : "";
      checks.push({
        name: "config",
        status: "pass",
        detail: `Library ${libraryId} configured with ${resolvedExports.targets.length} export target(s)${includeSuffix}.`,
      });
    }
    if (resolvedExports.warnings.length > 0) {
      checks.push({
        name: "include_exports",
        status: "warn",
        detail: resolvedExports.warnings.join(" | "),
        hint: "Check or fix invalid file paths declared in config.json include_exports.",
      });
    }

    // 3. Notion connectivity & 3-table binding check
    let notionConnected = false;
    if (hasNotionToken && libraryId) {
      const liveBinding = yield* notion.discoverLibrary(libraryId).pipe(Effect.result);
      if (liveBinding._tag === "Failure") {
        const err = liveBinding.failure;
        const errMsg =
          err && typeof err === "object" && "message" in err ? String(err.message) : String(err);
        checks.push({
          name: "notion_connection",
          status: "fail",
          detail: `Cannot access Notion library ${libraryId}: ${errMsg}`,
          hint: "Ensure the Notion Integration is connected to the root page (Share -> Connections) and run 'ntn-skills init --root <url>'.",
        });
      } else {
        notionConnected = true;
        const matched =
          binding &&
          liveBinding.success.skills_ds === binding.skills_ds &&
          liveBinding.success.sources_ds === binding.sources_ds &&
          liveBinding.success.files_ds === binding.files_ds;
        checks.push({
          name: "notion_connection",
          status: matched ? "pass" : "warn",
          detail: matched
            ? "Connected to Notion; Sources / Skills / Files data sources verified."
            : "Connected to Notion, but local config data_source_ids differ from live root page.",
          ...(matched ? {} : { hint: `Run: ntn-skills init --root ${libraryId}` }),
        });
      }
    }

    // 4. Local catalog cache check
    const catalog = yield* store.readCatalog().pipe(Effect.catch(() => Effect.succeed(null)));
    const libState = catalog && libraryId ? catalog.libraries[libraryId] : null;
    if (!libState) {
      checks.push({
        name: "catalog_cache",
        status: "warn",
        detail: "Local catalog cache is empty (not synced yet).",
        hint: "Run: ntn-skills sync --full",
      });
    } else {
      const activeSkills = Object.values(libState.skills).filter((s) => s.enabled).length;
      const activeSources = Object.values(libState.sources).filter((s) => s.enabled).length;
      const activeFiles = Object.keys(libState.files).length;
      checks.push({
        name: "catalog_cache",
        status: "pass",
        detail: `Synced catalog: ${activeSources} source(s), ${activeSkills} active skill(s), ${activeFiles} file row(s) (lastSync=${libState.lastSyncedAt ?? libState.watermark ?? "unknown"}).`,
      });

      const nonSlugSkills = Object.values(libState.skills)
        .filter((s) => s.enabled && !isValidSkillSlug(s.name))
        .map((s) => s.name)
        .sort();
      if (nonSlugSkills.length > 0) {
        const sample = nonSlugSkills.slice(0, 6).join(", ");
        const more = nonSlugSkills.length > 6 ? `, +${nonSlugSkills.length - 6} more` : "";
        checks.push({
          name: "skill_names",
          status: "warn",
          detail: `${nonSlugSkills.length} active skill(s) use non-slug names (${sample}${more}); local exports fall back to normalized lowercase slugs.`,
          hint: "Rename Skills.Name in Notion to lowercase hyphenated slugs (a-z, 0-9, -) for clean cross-agent compatibility.",
        });
      } else {
        checks.push({
          name: "skill_names",
          status: "pass",
          detail: `All ${activeSkills} active skill name(s) conform to lowercase hyphenated slug format.`,
        });
      }

      const activeSkillList = Object.values(libState.skills).filter((s) => s.enabled);
      const patchedSkills = activeSkillList.filter((s) => Boolean(s.localPatch?.trim()));
      const patchProblems: string[] = [];
      const catalogEntryById = new Map(
        (catalog?.entries ?? [])
          .filter((e) => e.libraryId === libraryId)
          .map((e) => [e.skillId, e]),
      );
      for (const s of patchedSkills) {
        for (const issue of validateLocalPatchSyntax(s.localPatch)) {
          patchProblems.push(`${s.name}: ${issue.message}`);
        }
        const ce = catalogEntryById.get(s.id);
        for (const w of ce?.warnings ?? []) {
          if (w.startsWith("Local Patch no-match")) {
            patchProblems.push(w);
          }
        }
      }
      if (patchProblems.length > 0) {
        const sample = patchProblems.slice(0, 4).join(" | ");
        const more = patchProblems.length > 4 ? ` (+${patchProblems.length - 4} more)` : "";
        checks.push({
          name: "local_patches",
          status: "warn",
          detail: `${patchProblems.length} Local Patch issue(s): ${sample}${more}`,
          hint: "Inspect with 'ntn-skills info <name>' and fix with 'ntn-skills set <name> --patch ...' or '--clear-patch'.",
        });
      } else {
        checks.push({
          name: "local_patches",
          status: "pass",
          detail:
            patchedSkills.length > 0
              ? `All ${patchedSkills.length} active Local Patch definition(s) valid.`
              : "0 active skills use Local Patch.",
        });
      }

      // 4b. Routing hygiene & full catalog.json warnings check (Requires/4-plane reverse refs, alias collisions, duplicate slugs)
      const libEntries = (catalog?.entries ?? []).filter((e) => e.libraryId === libraryId);
      const doctorExportTargets = resolvedExports.targets.map((r) => r.target);
      const effectiveHygieneMode: RoutingHygieneMode = args.strict
        ? "strict"
        : (cfg.routing_hygiene ?? "auto");
      const routingHygiene = evaluateRoutingHygieneOffline({
        mode: effectiveHygieneMode,
        libState,
        config: cfg,
        entries: libEntries,
        exportTargets: doctorExportTargets,
        ...(cfg.profiles ? { activeProfiles: cfg.profiles } : {}),
      });
      if (routingHygiene.mode === "off") {
        checks.push({
          name: "routing_hygiene",
          status: "pass",
          detail: "Routing hygiene disabled (routing_hygiene=off).",
        });
      } else if (routingHygiene.warnings.length > 0) {
        checks.push({
          name: "routing_hygiene",
          status: routingHygiene.mode === "strict" ? "fail" : "warn",
          detail: routingHygiene.warnings.join(" | "),
          hint: "Assign explicit Profiles/Scenes via 'ntn-skills set <skill> --add-profile ... --add-scene ...'.",
        });
      } else {
        checks.push({
          name: "routing_hygiene",
          status: "pass",
          detail: `Routing hygiene (${routingHygiene.mode}) clean (multiProfile=${routingHygiene.hasNonDefaultProfile}, sceneTaxonomy=${routingHygiene.hasActiveSceneTaxonomy}).`,
        });
      }

      const catalogWarnings = collectLibraryCatalogWarnings({
        entries: libEntries,
        libState,
        config: cfg,
        exportTargets: doctorExportTargets,
        routingHygieneMode: effectiveHygieneMode,
        ...(cfg.profiles ? { activeProfiles: cfg.profiles } : {}),
      });
      if (catalogWarnings.length > 0) {
        const sample = catalogWarnings.slice(0, 3).join(" | ");
        const more = catalogWarnings.length > 3 ? ` (+${catalogWarnings.length - 3} more)` : "";
        checks.push({
          name: "catalog_warnings",
          status: args.strict ? "fail" : "warn",
          detail: `${catalogWarnings.length} catalog warning(s): ${sample}${more}`,
          hint: "Run 'ntn-skills status' to review full warnings or 'ntn-skills sync --full' after resolving.",
        });
      } else {
        checks.push({
          name: "catalog_warnings",
          status: "pass",
          detail: "0 active catalog, reverse-reference, or duplicate-slug warnings.",
        });
      }

      const portabilityOffenders = yield* Effect.promise(async () => {
        const found: string[] = [];
        for (const entry of libEntries) {
          if (!entry.materializedPath) continue;
          const hits = await scanDirectoryHardcodedStorePaths({
            dir: entry.materializedPath,
            skillName: entry.name,
            skillId: entry.skillId,
          });
          if (hits.length > 0) {
            const qName = formatCatalogEntryQualifiedName(entry);
            const locs = hits
              .slice(0, 2)
              .map((h) => `${h.file}:${h.line}`)
              .join(", ");
            found.push(`${qName} [${locs}${hits.length > 2 ? `, +${hits.length - 2}` : ""}]`);
          }
        }
        return found.sort((a, b) => a.localeCompare(b));
      });
      if (portabilityOffenders.length > 0) {
        const sample = portabilityOffenders.slice(0, 4).join("; ");
        const more =
          portabilityOffenders.length > 4 ? ` (+${portabilityOffenders.length - 4} more)` : "";
        checks.push({
          name: "path_portability",
          status: "warn",
          detail: `${portabilityOffenders.length} active skill(s) hardcode internal ntn-skills store/by-name path(s): ${sample}${more}.`,
          hint: "Prefer 'ntn-skills run <skill> <script> -- ...', 'ntn-skills path <skill> <subpath>', or 'ntn-skills load <skill> <reference>' instead of '~/.local/share/ntn-skills/by-name/...'.",
        });
      } else {
        checks.push({
          name: "path_portability",
          status: "pass",
          detail: "0 active materialized skills hardcode internal ntn-skills store/by-name paths.",
        });
      }

      const authoringOffenders = yield* Effect.promise(async () => {
        const found: string[] = [];
        for (const entry of libEntries) {
          if (!entry.materializedPath) continue;
          let isOwned = !entry.originSourceId;
          if (!isOwned && entry.originSourceId && libState) {
            const src = libState.sources[entry.originSourceId];
            if (src) {
              const ownedMatch = await resolveOwnedRepoCheckoutForSource({
                config: cfg,
                source: src,
                skillName: entry.name,
                requireOwned: false,
              }).catch(() => null);
              isOwned = ownedMatch !== null;
            }
          }
          if (!isOwned) continue;
          const hasNotionFileOverlays = Boolean(entry.overlays && entry.overlays.length > 0);
          const skipEncodedBinaryPayloadScan = Boolean(
            entry.originSourceId && !hasNotionFileOverlays,
          );
          const hits = await scanDirectoryOwnedAuthoringPortability({
            dir: entry.materializedPath,
            skillName: entry.name,
            skillId: entry.skillId,
            skipEncodedBinaryPayloadScan,
          });
          if (hits.length > 0) {
            const qName = formatCatalogEntryQualifiedName(entry);
            const locs = hits
              .slice(0, 2)
              .map((h) => `${h.file}:${h.line}`)
              .join(", ");
            found.push(`${qName} [${locs}${hits.length > 2 ? `, +${hits.length - 2}` : ""}]`);
          }
        }
        return found.sort((a, b) => a.localeCompare(b));
      });
      if (authoringOffenders.length > 0) {
        const sample = authoringOffenders.slice(0, 4).join("; ");
        const more =
          authoringOffenders.length > 4 ? ` (+${authoringOffenders.length - 4} more)` : "";
        checks.push({
          name: "authoring_portability",
          status: "warn",
          detail: `${authoringOffenders.length} owned skill(s) have authoring portability or inline encoded-payload warnings: ${sample}${more}.`,
          hint: "Prefer 'ntn-skills run <skill> <script> -- ...' / '$SKILL_DIR/<subpath>', and host binary or >=32 KB encoded assets in a Git Source or '<owned-skills-repo>/assets/<skill>/' via Files 'External URL + SHA256'.",
        });
      } else {
        checks.push({
          name: "authoring_portability",
          status: "pass",
          detail:
            "0 owned materialized skills use unbound <skill_dir> placeholders, colliding bare relative script calls, or inline encoded binary payloads.",
        });
      }

      const retainedStubOffenders = yield* Effect.promise(async () => {
        const found: string[] = [];
        const filesBySkillId = new Map<string, Array<{ id: string; path: string }>>();
        if (libState) {
          for (const fRec of Object.values(libState.files)) {
            if (fRec.status !== "override") continue;
            const list = filesBySkillId.get(fRec.skillId) ?? [];
            list.push({ id: fRec.id, path: fRec.path });
            filesBySkillId.set(fRec.skillId, list);
          }
        }
        for (const entry of libEntries) {
          const byFile = new Map<string, RetainedResourceStubHit>();
          if (entry.materializedPath) {
            const diskHits = await scanDirectoryRetainedResourceStubs({
              dir: entry.materializedPath,
            });
            for (const h of diskHits) {
              byFile.set(h.file, h);
            }
          }
          if (libState) {
            const skillFiles = filesBySkillId.get(entry.skillId) ?? [];
            for (const sf of skillFiles) {
              const norm = sf.path.split("\\").join("/").replace(/^\/+/, "");
              if (byFile.has(norm)) continue;
              const cached = libState.fileBodyCache[sf.id];
              if (!cached?.contentBase64 || cached.contentBase64.length > 8192) continue;
              const rawBytes = Buffer.from(cached.contentBase64, "base64");
              if (rawBytes.byteLength === 0 || rawBytes.byteLength > 4096) continue;
              const rawText = rawBytes.toString("utf8");
              for (const h of detectRetainedResourceStubInText({ relPath: norm, rawText })) {
                byFile.set(h.file, h);
              }
            }
          }
          if (byFile.size > 0) {
            const qName = formatCatalogEntryQualifiedName(entry);
            const sortedHits = [...byFile.values()].sort((a, b) => a.file.localeCompare(b.file));
            const locs = sortedHits
              .slice(0, 2)
              .map((h) => `${h.file}:${h.line}`)
              .join(", ");
            found.push(
              `${qName} [${locs}${sortedHits.length > 2 ? `, +${sortedHits.length - 2}` : ""}]`,
            );
          }
        }
        return found.sort((a, b) => a.localeCompare(b));
      });
      if (retainedStubOffenders.length > 0) {
        const sample = retainedStubOffenders.slice(0, 4).join("; ");
        const more =
          retainedStubOffenders.length > 4 ? ` (+${retainedStubOffenders.length - 4} more)` : "";
        checks.push({
          name: "retained_resource_stub",
          status: "warn",
          detail: `${retainedStubOffenders.length} active skill(s) contain unhydrated retained-resource placeholder stub(s): ${sample}${more}.`,
          hint: "Restore real file bytes matching the stub's SHA-256 via 'ntn-skills edit <skill>' -> 'ntn-skills push <skill>' or remove obsolete stub files.",
        });
      } else {
        checks.push({
          name: "retained_resource_stub",
          status: "pass",
          detail: "0 active skills contain unhydrated retained-resource placeholder stubs.",
        });
      }
    }

    // 4c. local_upstreams local Git repo & directory offline health
    if (libState) {
      const enabledFileSources = Object.values(libState.sources).filter(
        (s) => s.enabled && /^file:(?:\/\/|\/)/i.test(s.repoUrl.trim()),
      );
      if (enabledFileSources.length > 0) {
        const unreachableFileSources: Array<{ name: string; localPath: string }> = [];
        for (const fsSrc of enabledFileSources) {
          const inspected = yield* Effect.tryPromise(() =>
            inspectLocalFileSourceUrl(fsSrc.repoUrl),
          ).pipe(
            Effect.catch(() =>
              Effect.succeed({ isFileUrl: true, localPath: fsSrc.repoUrl, exists: false }),
            ),
          );
          if (inspected.isFileUrl && !inspected.exists) {
            unreachableFileSources.push({
              name: fsSrc.name,
              localPath: inspected.localPath || fsSrc.repoUrl,
            });
          }
        }
        if (unreachableFileSources.length > 0) {
          checks.push({
            name: "local_file_sources",
            status: "warn",
            detail: `${unreachableFileSources.length}/${enabledFileSources.length} file:// Source(s) not present on this host (soft-skipped during upstream sync): ${unreachableFileSources
              .map((u) => `${u.name} (${u.localPath})`)
              .join(", ")}.`,
            hint: "Host-specific file:// Sources are safely skipped with exit code 0 on other machines.",
          });
        } else {
          checks.push({
            name: "local_file_sources",
            status: "pass",
            detail: `${enabledFileSources.length} file:// Source(s) reachable on this host.`,
          });
        }
      }
    }

    const enabledLocalUpstreams = getConfiguredLocalUpstreams(cfg).filter(
      (u) => u.enabled !== false,
    );
    if (enabledLocalUpstreams.length > 0) {
      const luAudit = yield* Effect.tryPromise(() =>
        auditLocalUpstreamsOffline({ config: cfg, libState }),
      ).pipe(Effect.catch(() => Effect.succeed([] as ReadonlyArray<LocalUpstreamHealthItem>)));
      const unhealthy = luAudit.filter((item) => !item.healthy);
      if (unhealthy.length > 0) {
        const details = unhealthy
          .map(
            (u) =>
              `${u.dir}${u.matchedSourceName ? ` (${u.matchedSourceName})` : ""}: ${u.issues.join(", ")}`,
          )
          .join("; ");
        const hasHeadDrift = unhealthy.some((u) => u.headDriftedFromPinned);
        const hasUnpushedOrDirty = unhealthy.some(
          (u) => u.dirtyWorktree || (u.unpushedCommits !== null && u.unpushedCommits > 0),
        );
        checks.push({
          name: "local_upstreams",
          status: "warn",
          detail: `${unhealthy.length}/${luAudit.length} local_upstreams entry(s) need attention: ${details}.`,
          hint: hasUnpushedOrDirty
            ? "Commit/push local Git changes in local_upstreams repos, then run 'ntn-skills sync --upstream --all'."
            : hasHeadDrift
              ? "Run 'ntn-skills sync --upstream --all' to reconcile Notion Source pinnedCommit with local Git HEAD."
              : "Verify local directory paths, .git checkouts, and SKILL.md files in config.json local_upstreams.",
        });
      } else {
        checks.push({
          name: "local_upstreams",
          status: "pass",
          detail: `${luAudit.length} local_upstreams source(s) clean and aligned.`,
        });
      }
    }

    // 4d. Open edit workspaces inventory (clean / dirty / drifted)
    if (libraryId) {
      const nowMs = yield* Clock.currentTimeMillis;
      const workAudit = yield* Effect.tryPromise(() =>
        auditOpenWorkdirsOffline({
          workRoot: store.paths.workRoot,
          libraryId: libraryId!,
          libState,
          nowMs,
        }),
      ).pipe(
        Effect.catch(() =>
          Effect.succeed({
            total: 0,
            clean: 0,
            dirty: 0,
            drifted: 0,
            items: [],
          } as OpenWorkdirsAuditSummary),
        ),
      );

      let liveExtraDrifted = 0;
      const liveDriftNotes: string[] = [];
      if (notionConnected && workAudit.items.length > 0) {
        for (const w of workAudit.items) {
          if (w.isDrifted) continue;
          const liveSk = yield* notion
            .getSkillRecord(w.skillId)
            .pipe(Effect.catch(() => Effect.succeed(null)));
          const catSk = libState?.skills[w.skillId];
          if (liveSk && catSk && liveSk.revision !== catSk.revision) {
            liveExtraDrifted++;
            liveDriftNotes.push(`${w.qualifiedName} (remote revision -> ${liveSk.revision})`);
          }
        }
      }

      const totalDrifted = workAudit.drifted + liveExtraDrifted;
      if (workAudit.total > 0) {
        const sample = workAudit.items
          .slice(0, 4)
          .map((w) => `${w.qualifiedName}[${w.status}] (${w.workdir})`)
          .join(", ");
        const liveNote =
          liveDriftNotes.length > 0 ? `; live remote drift: ${liveDriftNotes.join(", ")}` : "";
        const hasDirtyOrDrift = workAudit.dirty > 0 || totalDrifted > 0;
        checks.push({
          name: "open_workdirs",
          status: hasDirtyOrDrift ? "warn" : "pass",
          detail: `${workAudit.total} open edit workspace(s) [clean=${Math.max(0, workAudit.clean - liveExtraDrifted)}, dirty=${workAudit.dirty}, drifted=${totalDrifted}]: ${sample}${workAudit.total > 4 ? ` (+${workAudit.total - 4} more)` : ""}${liveNote}.`,
          hint: hasDirtyOrDrift
            ? "Inspect with 'ntn-skills diff <skill> --remote', push with 'ntn-skills push --pending', or discard clean ones with 'ntn-skills abort --unchanged'."
            : "Discard unused clean workspaces with 'ntn-skills abort --unchanged'.",
        });
      } else {
        checks.push({
          name: "open_workdirs",
          status: "pass",
          detail: "0 open edit workspaces in work/.",
        });
      }
    }

    // 5. Four-category export target inspection (broken managed links via stat, external dangling links, colliding dirs, unmanaged new dirs, dirty :copy)
    const doctorTargetBundlesByDir = new Map(
      resolvedExports.targets.map((r) => [resolveHomePath(r.target.dir), r.bundles]),
    );
    const exportAudit = yield* Effect.tryPromise(() =>
      auditExportRootsOffline({
        exports: resolvedExports.targets.map((r) => r.target),
        storeRoot: store.paths.storeRoot,
        sources: libState?.sources ?? {},
        skills: libState?.skills ?? {},
        inspectManagedCopy: inspectManagedCopyDir,
        ...(cfg.profiles ? { hostProfiles: cfg.profiles } : {}),
        ...(cfg.bundles ? { bundles: cfg.bundles } : {}),
        targetBundlesByDir: doctorTargetBundlesByDir,
        ...(cfg.export_ignore ? { exportIgnore: cfg.export_ignore } : {}),
        ...(cfg.extra_audit_dirs ? { extraAuditDirs: cfg.extra_audit_dirs } : {}),
        ...(cfg.auto_audit_host_dirs !== undefined
          ? { autoAuditHostDirs: cfg.auto_audit_host_dirs }
          : {}),
      }),
    ).pipe(Effect.catch(() => Effect.succeed(makeEmptyExportRootsAuditSummary())));

    for (const targetRep of exportAudit.targets) {
      if (!targetRep.exists) {
        checks.push({
          name: `export:${targetRep.dir}`,
          status: "warn",
          detail: `Export directory ${targetRep.resolvedDir} does not exist yet.`,
          hint: "Run: ntn-skills sync --full",
        });
        continue;
      }

      const problemParts: string[] = [];
      const hints: string[] = [];
      if (targetRep.brokenManagedLinks.length > 0) {
        problemParts.push(
          `${targetRep.brokenManagedLinks.length} broken managed store symlink(s) (${targetRep.brokenManagedLinks
            .slice(0, 4)
            .map((b) => b.name)
            .join(", ")})`,
        );
        hints.push("repair broken managed links via 'ntn-skills sync --full'");
      }
      if (targetRep.externalDanglingLinks.length > 0) {
        problemParts.push(
          `${targetRep.externalDanglingLinks.length} external dangling symlink(s) (${targetRep.externalDanglingLinks
            .slice(0, 4)
            .map((b) => b.name)
            .join(", ")})`,
        );
        hints.push("remove or repoint broken external symlinks");
      }
      const sameOriginCollisions = targetRep.collidingDirs.filter(
        (c) => c.collisionClass === "same_origin_unpacked",
      );
      if (sameOriginCollisions.length > 0) {
        problemParts.push(
          `${sameOriginCollisions.length} same-origin unpacked slot collision(s) (${sameOriginCollisions
            .slice(0, 4)
            .map((c) => `${c.name}->${c.qualifiedName}`)
            .join(", ")})`,
        );
        const firstSame = sameOriginCollisions[0]!;
        hints.push(
          firstSame.rescueCommand
            ? `reconcile & adopt via '${firstSame.rescueCommand}'`
            : firstSame.remediation,
        );
      }
      const foreignSlotOccupants = targetRep.collidingDirs.filter(
        (c) => c.collisionClass === "foreign_occupant",
      );
      if (foreignSlotOccupants.length > 0) {
        problemParts.push(
          `${foreignSlotOccupants.length} foreign slot occupant(s) (${foreignSlotOccupants
            .slice(0, 4)
            .map((c) => `${c.name}->${c.qualifiedName}`)
            .join(", ")})`,
        );
        hints.push(foreignSlotOccupants[0]!.remediation);
      }
      if (targetRep.shadowingDirs.length > 0) {
        problemParts.push(
          `${targetRep.shadowingDirs.length} name-shadowing skill(s) [name_shadowing] (${targetRep.shadowingDirs
            .slice(0, 4)
            .map((s) => `${s.name}[name="${s.frontmatterName}"]->${s.shadowedCandidates.join("|")}`)
            .join(", ")})`,
        );
        hints.push(targetRep.shadowingDirs[0]!.remediation);
      }
      if (targetRep.dirtyManagedCopies.length > 0) {
        problemParts.push(
          `${targetRep.dirtyManagedCopies.length} locally modified :copy dir(s) (${targetRep.dirtyManagedCopies
            .slice(0, 4)
            .map((d) => d.name)
            .join(", ")})`,
        );
        hints.push(`rescue modified copy via '${targetRep.dirtyManagedCopies[0]!.rescueCommand}'`);
      }
      if (targetRep.unmanagedNewDirs.length > 0) {
        problemParts.push(
          `${targetRep.unmanagedNewDirs.length} unmanaged new local dir(s) (${targetRep.unmanagedNewDirs
            .slice(0, 4)
            .map((u) => u.name)
            .join(", ")})`,
        );
        hints.push(
          "import new skills via 'ntn-skills new --pending --discoverable' (preview with '--dry-run')",
        );
      }

      if (problemParts.length > 0) {
        checks.push({
          name: `export:${targetRep.dir}`,
          status: targetRep.brokenManagedLinks.length > 0 ? "fail" : "warn",
          detail: `${targetRep.resolvedDir} has ${targetRep.healthyManagedCount} healthy managed skill(s) and ${problemParts.join("; ")}.`,
          ...(hints.length > 0 ? { hint: hints.join("; ") } : {}),
        });
      } else {
        checks.push({
          name: `export:${targetRep.dir}`,
          status: "pass",
          detail: `${targetRep.resolvedDir} clean with ${targetRep.healthyManagedCount} managed skill(s)${
            targetRep.externalManagedDirs.length + targetRep.ignoredEntries.length > 0
              ? ` (coexisting external=${targetRep.externalManagedDirs.length}, ignored=${targetRep.ignoredEntries.length})`
              : ""
          }.`,
        });
      }
    }

    for (const extraRep of exportAudit.extraTargets) {
      if (!extraRep.exists) {
        checks.push({
          name: `host_radar:${extraRep.dir}`,
          status: "warn",
          detail: `Bypass host skill directory ${extraRep.resolvedDir} does not exist.`,
          hint: "Verify extra_audit_dirs in config.json.",
        });
        continue;
      }
      const radarProblems: string[] = [];
      const radarHints: string[] = [];
      if (extraRep.brokenManagedLinks.length > 0) {
        radarProblems.push(
          `${extraRep.brokenManagedLinks.length} broken managed store symlink(s) (${extraRep.brokenManagedLinks
            .slice(0, 4)
            .map((b) => b.name)
            .join(", ")})`,
        );
        radarHints.push("remove stale broken managed symlinks in bypass host directory");
      }
      if (extraRep.dirtyManagedCopies.length > 0) {
        radarProblems.push(
          `${extraRep.dirtyManagedCopies.length} dirty managed :copy remnant(s) (${extraRep.dirtyManagedCopies
            .slice(0, 4)
            .map((d) => d.name)
            .join(", ")})`,
        );
        radarHints.push(
          `rescue modified copy via '${extraRep.dirtyManagedCopies[0]!.rescueCommand}'`,
        );
      }
      if (extraRep.shadowingDirs.length > 0) {
        radarProblems.push(
          `${extraRep.shadowingDirs.length} name-shadowing skill(s) [name_shadowing] (${extraRep.shadowingDirs
            .slice(0, 4)
            .map((s) => `${s.name}[name="${s.frontmatterName}"]->${s.shadowedCandidates.join("|")}`)
            .join(", ")})`,
        );
        radarHints.push(extraRep.shadowingDirs[0]!.remediation);
      }
      if (radarProblems.length > 0) {
        checks.push({
          name: `host_radar:${extraRep.dir}`,
          status: extraRep.brokenManagedLinks.length > 0 ? "fail" : "warn",
          detail: `${extraRep.resolvedDir} bypass radar detected ${radarProblems.join("; ")}.`,
          ...(radarHints.length > 0 ? { hint: radarHints.join("; ") } : {}),
        });
      } else {
        checks.push({
          name: `host_radar:${extraRep.dir}`,
          status: "pass",
          detail: `${extraRep.resolvedDir} read-only bypass radar clean (0 shadowing or broken managed remnants).`,
        });
      }
    }

    // 6. Background scheduled sync & upstream last reports check
    const bgReports = yield* Effect.tryPromise(() =>
      readBackgroundJobReportsOffline(store.paths.homeDir),
    ).pipe(Effect.catch(() => Effect.succeed({ lastSync: null, lastUpstream: null })));
    if (bgReports.lastSync) {
      const ls = bgReports.lastSync;
      if (!ls.ok || ls.warningsCount > 0 || (ls.skippedDirtyWorkdirs ?? 0) > 0) {
        checks.push({
          name: "last_sync_report",
          status: "warn",
          detail: `Last scheduled ${ls.job} at ${ls.finishedAt}: ok=${ls.ok}, exit=${ls.exitCode}, warnings=${ls.warningsCount}${ls.skippedDirtyWorkdirs ? `, skippedDirtyWorkdirs=${ls.skippedDirtyWorkdirs}` : ""}${ls.error ? ` (${ls.error})` : ""}.`,
          hint: "Inspect details with 'ntn-skills status' or run 'ntn-skills sync --full'.",
        });
      } else {
        checks.push({
          name: "last_sync_report",
          status: "pass",
          detail: `Last scheduled ${ls.job} succeeded at ${ls.finishedAt} (${ls.summary}).`,
        });
      }
    }
    if (bgReports.lastUpstream) {
      const lu = bgReports.lastUpstream;
      if (lu.failed > 0 || lu.recommendedExitCode !== 0) {
        checks.push({
          name: "last_upstream_report",
          status: "warn",
          detail: `Last scheduled upstream run at ${lu.finishedAt}: checked=${lu.checked}, applied=${lu.applied}, failed=${lu.failed}, exit=${lu.recommendedExitCode}${lu.error ? ` (${lu.error})` : ""}.`,
          hint: "Re-run 'ntn-skills sync --upstream --all' to inspect or retry failed sources.",
        });
      }
    }

    // 7. Local storage & release hygiene check (advisory warn on large uncollected cache or un-slimmed release node_modules)
    const docNowMs = yield* Clock.currentTimeMillis;
    const docCatalog = yield* store.readCatalog().pipe(
      Effect.catch(() =>
        Effect.succeed({
          version: 2 as const,
          updatedAt: new Date(0).toISOString(),
          libraries: {},
          entries: [],
        } satisfies CatalogDocument),
      ),
    );
    const storageSummary = yield* summarizeStorageOffline({
      store,
      config: cfg,
      catalog: docCatalog,
      resolvedExports: resolvedExports.targets.map((r) => r.target),
      hasIncludeExportErrors: Boolean(resolvedExports.hasIncludeErrors),
      nowMs: docNowMs,
      ...(libraryId ? { libraryId } : {}),
    }).pipe(Effect.catch(() => Effect.succeed(null)));
    if (storageSummary) {
      const needsGcWarn =
        storageSummary.store.reclaimableRevisions >= 50 ||
        storageSummary.totalReclaimableBytes >= 64 * 1024 * 1024 ||
        storageSummary.release.hasDevDependencies;
      const detailParts = [
        `store active=${storageSummary.store.activeRevisions}, grace=${storageSummary.store.protectedGraceRevisions}, reclaimable=${storageSummary.store.reclaimableRevisions} (${formatHumanBytes(storageSummary.store.totalBytes)})`,
        `repos=${formatHumanBytes(storageSummary.repos.totalBytes)} (reclaimable=${formatHumanBytes(storageSummary.repos.reclaimableBytes)}, gitCompactions=${storageSummary.repos.git.compactionsNeeded})`,
        ...(storageSummary.release.exists
          ? [
              `release=${formatHumanBytes(storageSummary.release.totalBytes)}${storageSummary.release.hasDevDependencies ? " [devDependencies present]" : ""}`,
            ]
          : []),
      ];
      const hints: string[] = [];
      if (
        storageSummary.store.reclaimableRevisions > 0 ||
        storageSummary.totalReclaimableBytes > 0 ||
        storageSummary.repos.git.compactionsNeeded > 0
      ) {
        hints.push("reclaim stale local caches via 'ntn-skills gc'");
      }
      if (storageSummary.release.hasDevDependencies) {
        hints.push("re-run install.sh to slim release/node_modules to production runtime");
      }
      checks.push({
        name: "storage_hygiene",
        status: needsGcWarn ? "warn" : "pass",
        detail: `${detailParts.join("; ")}.`,
        ...(needsGcWarn && hints.length > 0 ? { hint: hints.join("; ") } : {}),
      });
    }

    const ok = checks.every((c) => c.status !== "fail");
    return {
      ok,
      libraryId,
      configPath: store.paths.configPath,
      checks,
    };
  });
}

function buildSkillStoreExpectation(
  skill: Pick<SkillRecord, "originSourceId" | "revision">,
  overlayFiles?: ReadonlyArray<{
    readonly id?: string;
    readonly path: string;
    readonly status: FileRecord["status"];
    readonly lastEditedTime?: string;
  }>,
  hasActiveSource = Boolean(skill.originSourceId),
): StorePackageExpectation {
  const sorted = (overlayFiles ?? [])
    .filter((ov) => Boolean(ov.path) && ov.path !== "SKILL.md")
    .slice()
    .sort(
      (a, b) =>
        a.path.localeCompare(b.path) ||
        (a.lastEditedTime ?? "").localeCompare(b.lastEditedTime ?? "") ||
        (a.id ?? "").localeCompare(b.id ?? ""),
    );
  const winningByPath = new Map<string, (typeof sorted)[number]>();
  for (const ov of sorted) {
    winningByPath.set(ov.path, ov);
  }
  const requiredOverlayPaths: string[] = [];
  const deletedOverlayPaths: string[] = [];
  for (const ov of winningByPath.values()) {
    if (ov.status === "delete") {
      deletedOverlayPaths.push(ov.path);
    } else {
      requiredOverlayPaths.push(ov.path);
    }
  }
  const subDigest = hasActiveSource ? extractSubtreeDigestFromRevision(skill.revision) : null;
  return {
    requireSkillMd: true,
    ...(!hasActiveSource
      ? { expectedSubtreeDigest: null }
      : subDigest
        ? { expectedSubtreeDigest: subDigest }
        : {}),
    ...(requiredOverlayPaths.length > 0 ? { requiredOverlayPaths } : {}),
    ...(deletedOverlayPaths.length > 0 ? { deletedOverlayPaths } : {}),
  };
}

function buildCatalogEntryStoreExpectation(entry: CatalogEntry): StorePackageExpectation {
  return buildSkillStoreExpectation(
    { originSourceId: entry.originSourceId, revision: entry.revision },
    entry.overlays,
    Boolean(entry.originSourceId),
  );
}

/**
 * Materialize a single skill (Base upstream subtree + Notion Overlays + 3-tier waterfall + authoritative SKILL.md)
 * into immutable `store/<lib8>/<skill-id>/<effectiveRev>/`.
 */
export function materializeOneSkill(args: {
  readonly libraryId: string;
  readonly libState: LibrarySnapshotState;
  readonly skill: SkillRecord;
  readonly source: SourceRecord | null;
  readonly overlayFiles: ReadonlyArray<FileRecord>;
  readonly effectiveRev: string;
  readonly forceRefreshBodies?: boolean;
  readonly requiresPaths?: Readonly<Record<string, string>>;
}): Effect.Effect<
  {
    readonly storeDir: string;
    readonly updatedLibState: LibrarySnapshotState;
    readonly hotHit: boolean;
    readonly patchIssues: ReadonlyArray<LocalPatchIssue>;
    readonly frontmatterAliases: ReadonlyArray<string>;
  },
  NotionApiError | AuthError | UpstreamError | StoreError,
  NotionPort | StorePort | UpstreamPort
> {
  return Effect.gen(function* () {
    const notion = yield* NotionPort;
    const store = yield* StorePort;
    const upstream = yield* UpstreamPort;
    const normalizedOverlays = normalizeOverlayFiles(args.overlayFiles);
    const storeExpectation = buildSkillStoreExpectation(
      args.skill,
      normalizedOverlays,
      Boolean(args.source),
    );

    if (!args.forceRefreshBodies) {
      const alreadyReady = yield* store.hasVerifiedStorePackage(
        args.libraryId,
        args.skill.id,
        args.effectiveRev,
        storeExpectation,
      );
      if (alreadyReady) {
        const real = yield* Effect.tryPromise({
          try: () =>
            fsp.realpath(store.getStoreSkillDir(args.libraryId, args.skill.id, args.effectiveRev)),
          catch: (e) => new StoreError({ message: String(e) }),
        });
        const hotMd = yield* Effect.tryPromise(() =>
          fsp.readFile(nodePath.join(real, "SKILL.md"), "utf8"),
        ).pipe(
          Effect.catch(() =>
            Effect.succeed(args.libState.mainHashCache[args.skill.id]?.rawBody ?? ""),
          ),
        );
        return {
          storeDir: real,
          updatedLibState: args.libState,
          hotHit: true,
          patchIssues: [] as ReadonlyArray<LocalPatchIssue>,
          frontmatterAliases: parseSkillFrontmatter(hotMd).aliases ?? [],
        };
      }
    }

    const fileMap = new Map<string, MaterializedFile>();
    let upstreamMainMarkdown = "";
    let actualBaseSubtreeDigest: string | null = null;

    // 1. Base tree from upstream Git if Origin is set
    if (args.source) {
      let commitSha =
        args.source.pinnedCommit ||
        (yield* upstream.resolveHeadCommit(args.source.repoUrl, args.source.ref));
      let baseTree = yield* upstream.fetchSubtree({
        repoUrl: args.source.repoUrl,
        commitSha,
        sourcePath: args.skill.sourcePath || ".",
      });
      actualBaseSubtreeDigest = computeSubtreeDigest(baseTree);
      const expectedSubDigest = extractSubtreeDigestFromRevision(args.skill.revision);
      if (expectedSubDigest && actualBaseSubtreeDigest !== expectedSubDigest) {
        const probedHead = yield* upstream
          .resolveHeadCommit(args.source.repoUrl, args.source.ref)
          .pipe(Effect.catch(() => Effect.succeed("")));
        if (probedHead && probedHead !== commitSha) {
          const retriedTree = yield* upstream.fetchSubtree({
            repoUrl: args.source.repoUrl,
            commitSha: probedHead,
            sourcePath: args.skill.sourcePath || ".",
          });
          const retriedDigest = computeSubtreeDigest(retriedTree);
          if (retriedDigest === expectedSubDigest) {
            commitSha = probedHead;
            baseTree = retriedTree;
            actualBaseSubtreeDigest = retriedDigest;
          }
        }
        if (actualBaseSubtreeDigest !== expectedSubDigest) {
          return yield* Effect.fail(
            new UpstreamError({
              url: args.source.repoUrl,
              message: `Transient upstream/catalog revision skew for '${args.skill.name}' at '${args.skill.sourcePath || "."}': expected subtree sub:${expectedSubDigest} from skill revision '${args.skill.revision}', but commit ${commitSha.slice(0, 12)} yielded sub:${actualBaseSubtreeDigest}. Refusing to materialize torn store snapshot.`,
            }),
          );
        }
      }
      for (const bf of baseTree) {
        if (bf.path === "SKILL.md") {
          upstreamMainMarkdown = new TextDecoder().decode(bf.bytes);
        } else {
          fileMap.set(bf.path, bf);
        }
      }
    }

    // 2. Resolve SKILL.md (Pure native OR Custom Main=true reads Notion Skills page; otherwise upstream base)
    const nextMainCache = { ...args.libState.mainHashCache };
    const nextFileBodyCache = { ...args.libState.fileBodyCache };

    let rawMainMarkdown = upstreamMainMarkdown;
    if (!args.source || args.skill.customMain) {
      const cached = nextMainCache[args.skill.id];
      if (
        cached &&
        !args.forceRefreshBodies &&
        cached.lastEditedTime === args.skill.lastEditedTime
      ) {
        rawMainMarkdown = cached.rawBody;
      } else {
        const fetched = yield* notion.readSkillBody(args.skill.id, { skipPageMeta: true });
        rawMainMarkdown = fetched.rawMarkdown;
        nextMainCache[args.skill.id] = {
          lastEditedTime: args.skill.lastEditedTime,
          rawBody: fetched.rawMarkdown,
          rawBodySha256: sha256Hex(fetched.rawMarkdown),
          upstreamFilesPageId: fetched.upstreamFilesPageId,
        };
      }
    }

    const synthesized = applyAuthoritativeFrontmatterWithDiagnostics(
      rawMainMarkdown,
      args.skill.name,
      args.skill.description,
      args.requiresPaths,
      args.skill.localPatch,
    );
    fileMap.set("SKILL.md", {
      path: "SKILL.md",
      bytes: new TextEncoder().encode(synthesized.markdown),
      executable: false,
    });

    // 3. Apply Files table Overlays using the 3-tier deterministic waterfall
    const winningOverlays = [
      ...new Map(normalizedOverlays.map((item) => [item.path, item])).values(),
    ];
    for (const ov of winningOverlays) {
      if (ov.status === "delete") {
        fileMap.delete(ov.path);
        continue;
      }

      let bytes: Uint8Array;
      if (ov.externalUrl || ov.attachmentUrls.length > 0) {
        bytes = yield* resolveOverlayBytes(ov);
      } else {
        // Tier 3: Notion File page body (single code block for code/scripts, Markdown for .md)
        const cachedBody = nextFileBodyCache[ov.id];
        if (
          cachedBody &&
          !args.forceRefreshBodies &&
          cachedBody.lastEditedTime === ov.lastEditedTime &&
          (!ov.sha256 || cachedBody.sha256 === ov.sha256)
        ) {
          bytes = new Uint8Array(Buffer.from(cachedBody.contentBase64, "base64"));
        } else {
          bytes = yield* readInlineFileBytesGuarded(ov);
          nextFileBodyCache[ov.id] = {
            lastEditedTime: ov.lastEditedTime,
            contentBase64: Buffer.from(bytes).toString("base64"),
            sha256: sha256Hex(bytes),
          };
        }
      }

      fileMap.set(ov.path, {
        path: ov.path,
        bytes,
        executable: ov.executable || ov.path.toLowerCase().endsWith(".sh"),
      });
    }

    const storeDir = yield* store.publishImmutablePackage({
      libraryId: args.libraryId,
      skillId: args.skill.id,
      effectiveRev: args.effectiveRev,
      files: [...fileMap.values()],
      baseSubtreeDigest: actualBaseSubtreeDigest,
    });

    return {
      storeDir,
      updatedLibState: {
        ...args.libState,
        mainHashCache: nextMainCache,
        fileBodyCache: nextFileBodyCache,
      },
      hotHit: false,
      patchIssues: synthesized.patchIssues,
      frontmatterAliases: parseSkillFrontmatter(synthesized.markdown).aliases ?? [],
    };
  });
}

export type ExportConflictPolicy = "error" | "skip";

export interface ExportSkippedConflict {
  readonly name: string;
  readonly path: string;
  readonly kind:
    | "foreign_symlink"
    | "foreign_directory"
    | "foreign_file"
    | "duplicate_name"
    | "dirty_managed_copy";
  readonly linkTarget?: string;
  readonly qualifiedName?: string;
  readonly collisionClass?: ExportCollisionClass;
  readonly rescueCommand?: string | null;
  readonly dirtyFiles?: ReadonlyArray<string>;
  readonly reason: string;
}

/**
 * Read-only planner mirroring `publishExportTarget` with strictly zero filesystem writes.
 * Never creates directories, symlinks, copies, or trash entries.
 */
export function planExportTarget(args: {
  readonly target: ExportTarget;
  readonly selectedEntries: ReadonlyArray<CatalogEntry>;
  readonly storeRoot: string;
  readonly onConflict?: ExportConflictPolicy;
  readonly routerSkill?: string | null;
  readonly force?: boolean;
  readonly supersededBundledSlugs?: ReadonlySet<string>;
}): Effect.Effect<PlannedExportTargetReport, ConflictError | StoreError> {
  return Effect.gen(function* () {
    const onConflict: ExportConflictPolicy = args.onConflict ?? "error";
    const parsedTargetSpec = parseExportDirSpec(
      args.target.dir,
      args.target.mode,
      args.target.writable,
    );
    const targetMode = parsedTargetSpec.mode;
    const targetWritable = Boolean(parsedTargetSpec.writable);
    const destRoot = resolveHomePath(parsedTargetSpec.dir);
    const wouldSkipConflicts: ExportSkippedConflict[] = [];
    const warnings: string[] = [];

    const seenNames = new Map<string, CatalogEntry>();
    const duplicateEntries = new Map<string, Map<string, CatalogEntry>>();
    for (const entry of args.selectedEntries) {
      const exportName = normalizeSkillSlug(entry.name) || entry.name.trim();
      const prev = seenNames.get(exportName);
      if (prev && prev.skillId !== entry.skillId) {
        const candidates = [
          formatCatalogEntryQualifiedName(prev, true),
          formatCatalogEntryQualifiedName(entry, true),
        ].sort();
        if (onConflict === "error") {
          return yield* Effect.fail(
            new ConflictError({
              kind: "duplicate_name",
              message: `Duplicate active skill name '${exportName}' across sources (${candidates.join(", ")}); refusing bare-name export. Retire or disable unneeded duplicates via 'ntn-skills rm "${candidates[0]}"' or 'ntn-skills set "${candidates[0]}" --disable'.`,
              details: candidates,
              hints: [
                `ntn-skills rm "${candidates[0]}"`,
                `ntn-skills set "${candidates[0]}" --disable`,
              ],
            }),
          );
        }
        const bucket =
          duplicateEntries.get(exportName) ?? new Map<string, CatalogEntry>([[prev.skillId, prev]]);
        bucket.set(entry.skillId, entry);
        duplicateEntries.set(exportName, bucket);
        continue;
      }
      seenNames.set(exportName, entry);
    }

    for (const [dupName, bucket] of duplicateEntries) {
      seenNames.delete(dupName);
      const candidates = [...bucket.values()]
        .map((e) => formatCatalogEntryQualifiedName(e, true))
        .sort();
      const candidateList = candidates.join(", ");
      const sampleTarget = candidates[0] ?? `<source>/${dupName}`;
      const entryPath = nodePath.join(destRoot, dupName);
      const reason = `Duplicate active skill name '${dupName}' across sources (${candidateList}); refusing bare-name export.`;
      wouldSkipConflicts.push({
        name: dupName,
        path: entryPath,
        kind: "duplicate_name",
        reason,
      });
      warnings.push(
        `Skipped exporting '${dupName}' to '${entryPath}': duplicate active skill name across sources (${candidateList}); retire or disable unneeded duplicates via 'ntn-skills rm "${sampleTarget}"' or 'ntn-skills set "${sampleTarget}" --disable' (available via by-source/<source>/${dupName}).`,
      );
    }

    const storeRootResolved = nodePath.resolve(args.storeRoot);
    const storeRootReal = yield* Effect.promise(() =>
      fsp.realpath(storeRootResolved).catch(() => storeRootResolved),
    );

    return yield* Effect.tryPromise({
      try: async () => {
        const destExists = await fsp
          .stat(destRoot)
          .then((s) => s.isDirectory())
          .catch(() => false);
        const desiredNames = new Set<string>([...seenNames.keys(), ...duplicateEntries.keys()]);
        const wouldWrite: string[] = [];
        const wouldRemove: string[] = [];
        let publishableCount = 0;

        const isManagedStoreLink = (linkTargetAbs: string, linkTargetReal?: string): boolean => {
          const prefixes = [
            `${storeRootResolved}${nodePath.sep}`,
            `${storeRootReal}${nodePath.sep}`,
          ];
          return prefixes.some(
            (pref) => linkTargetAbs.startsWith(pref) || Boolean(linkTargetReal?.startsWith(pref)),
          );
        };

        const isManagedCopyDir = async (dirPath: string): Promise<boolean> =>
          fsp
            .stat(nodePath.join(dirPath, ".ntn-managed-copy.json"))
            .then((s) => s.isFile())
            .catch(() => false);
        const isSupersededBundled = (entryName: string): boolean => {
          const sl = normalizeSkillSlug(entryName) || entryName.trim().toLowerCase();
          return Boolean(sl && args.supersededBundledSlugs?.has(sl));
        };

        for (const [skillName, entry] of seenNames) {
          const qualifiedName = formatCatalogEntryQualifiedName(
            entry,
            duplicateEntries.has(skillName),
          );
          const storePath = entry.materializedPath;
          if (!storePath) {
            throw new Error(
              `Skill '${skillName}' has no planned or materialized store path ready for export.`,
            );
          }
          const storePathResolved = nodePath.resolve(storePath);
          const storePathReal = await fsp
            .realpath(storePathResolved)
            .catch(() => storePathResolved);

          if (!destExists) {
            publishableCount++;
            wouldWrite.push(skillName);
            continue;
          }

          const entryPath = nodePath.join(destRoot, skillName);
          const lst = await fsp.lstat(entryPath).catch(() => null);
          if (!lst) {
            publishableCount++;
            wouldWrite.push(skillName);
            continue;
          }

          if (lst.isSymbolicLink()) {
            const rawLink = await fsp.readlink(entryPath);
            const resolvedLink = nodePath.resolve(nodePath.dirname(entryPath), rawLink);
            const realResolvedLink = await fsp.realpath(resolvedLink).catch(() => resolvedLink);
            if (!isManagedStoreLink(resolvedLink, realResolvedLink)) {
              const reason = `Refusing to overwrite non-managed symlink '${entryPath}' -> '${rawLink}'.`;
              if (onConflict === "error") {
                throw new ConflictError({ kind: "foreign_target", message: reason });
              }
              wouldSkipConflicts.push({
                name: skillName,
                path: entryPath,
                kind: "foreign_symlink",
                linkTarget: rawLink,
                reason,
              });
              warnings.push(
                `Skipped exporting '${skillName}' to '${entryPath}': non-managed symlink -> '${rawLink}' exists (left untouched; remove/relocate it or run 'ntn-skills doctor' to inspect).`,
              );
              continue;
            }
            publishableCount++;
            if (targetMode === "symlink") {
              if (resolvedLink !== storePathResolved && realResolvedLink !== storePathReal) {
                wouldWrite.push(skillName);
              }
            } else {
              wouldWrite.push(skillName);
            }
          } else if (lst.isDirectory()) {
            if (!(await isManagedCopyDir(entryPath))) {
              const classified = await classifyForeignDirectorySlotCollision({
                entryPath,
                slotSkillName: skillName,
                qualifiedName,
                skillId: entry.skillId,
              });
              const reason = `Refusing to overwrite non-managed foreign directory '${entryPath}'.`;
              if (onConflict === "error") {
                throw new ConflictError({
                  kind: "foreign_target",
                  message: classified.rescueCommand
                    ? `${reason} Reconcile & adopt via '${classified.rescueCommand}'.`
                    : `${reason} Entry is ${classified.remediation}.`,
                  ...(classified.rescueCommand ? { hints: [classified.rescueCommand] } : {}),
                });
              }
              wouldSkipConflicts.push({
                name: skillName,
                path: entryPath,
                kind: "foreign_directory",
                qualifiedName,
                collisionClass: classified.collisionClass,
                rescueCommand: classified.rescueCommand,
                reason,
              });
              warnings.push(
                `Skipped exporting '${skillName}' to '${entryPath}': non-managed directory collides with active Notion skill '${qualifiedName}' (left untouched; ${classified.remediation}, or run 'ntn-skills doctor' to inspect).`,
              );
              continue;
            }
            const copyInspection = await inspectManagedCopyDir(entryPath);
            if (copyInspection.dirty && !args.force) {
              const effectiveQName = copyInspection.marker?.qualifiedName ?? qualifiedName;
              const effectiveSkillId = copyInspection.marker?.skillId ?? entry.skillId;
              const isBundledMarker = copyInspection.marker?.bundled === true;
              const rescue = formatDirtyManagedCopyRescueHint(entryPath, effectiveQName, {
                skillId: effectiveSkillId,
                bundled: isBundledMarker,
              });
              const reason = `Refusing to overwrite modified managed copy '${entryPath}' (${copyInspection.dirtyDetails.join(", ")}). Rescue via '${rescue}' or pass --force.`;
              if (onConflict === "error") {
                throw new ConflictError({
                  kind: "dirty_managed_copy",
                  message: reason,
                  details: copyInspection.dirtyDetails,
                });
              }
              wouldSkipConflicts.push({
                name: skillName,
                path: entryPath,
                kind: "dirty_managed_copy",
                qualifiedName: effectiveQName,
                dirtyFiles: copyInspection.dirtyDetails,
                reason,
              });
              warnings.push(
                formatDirtyManagedCopyWarning({
                  skillName,
                  copyDir: entryPath,
                  qualifiedName: effectiveQName,
                  dirtyDetails: copyInspection.dirtyDetails,
                  action: targetMode === "symlink" ? "switch_to_symlink" : "update",
                  skillId: effectiveSkillId,
                  bundled: isBundledMarker,
                }),
              );
              continue;
            }
            publishableCount++;
            if (targetMode === "symlink") {
              wouldWrite.push(skillName);
            } else {
              const existingMarker = copyInspection.marker;
              if (
                args.force ||
                existingMarker?.effectiveRev !== entry.effectiveRev ||
                copyInspection.version !== 2 ||
                Boolean(existingMarker?.writable) !== targetWritable
              ) {
                wouldWrite.push(skillName);
              }
            }
          } else {
            const reason = `Refusing to overwrite non-managed file '${entryPath}'.`;
            if (onConflict === "error") {
              throw new ConflictError({ kind: "foreign_target", message: reason });
            }
            wouldSkipConflicts.push({
              name: skillName,
              path: entryPath,
              kind: "foreign_file",
              reason,
            });
            warnings.push(
              `Skipped exporting '${skillName}' to '${entryPath}': non-managed file exists (left untouched; remove/relocate it or run 'ntn-skills doctor' to inspect).`,
            );
          }
        }

        if (destExists) {
          const existingEntries = await fsp.readdir(destRoot);
          for (const name of existingEntries) {
            if (name.startsWith(".") || desiredNames.has(name)) continue;
            const full = nodePath.join(destRoot, name);
            const lst = await fsp.lstat(full).catch(() => null);
            if (!lst) continue;
            if (lst.isSymbolicLink()) {
              const rawLink = await fsp.readlink(full);
              const resolvedLink = nodePath.resolve(nodePath.dirname(full), rawLink);
              const realResolvedLink = await fsp.realpath(resolvedLink).catch(() => resolvedLink);
              if (isManagedStoreLink(resolvedLink, realResolvedLink)) {
                if (
                  resolvedLink.includes(`${nodePath.sep}_bundled${nodePath.sep}`) &&
                  !isSupersededBundled(name)
                ) {
                  continue;
                }
                wouldRemove.push(name);
              }
            } else if (lst.isDirectory() && (await isManagedCopyDir(full))) {
              const copyInspection = await inspectManagedCopyDir(full);
              if (copyInspection.marker?.bundled === true && !isSupersededBundled(name)) continue;
              if (copyInspection.dirty && !args.force) {
                const effectiveQName = copyInspection.marker?.qualifiedName ?? name;
                const rescue = formatDirtyManagedCopyRescueHint(full, effectiveQName, {
                  ...(copyInspection.marker?.skillId !== undefined
                    ? { skillId: copyInspection.marker.skillId }
                    : {}),
                  ...(copyInspection.marker?.bundled !== undefined
                    ? { bundled: copyInspection.marker.bundled }
                    : {}),
                });
                const reason = `Refusing to retire modified managed copy '${full}' (${copyInspection.dirtyDetails.join(", ")}). Rescue via '${rescue}' or pass --force.`;
                if (onConflict === "error") {
                  throw new ConflictError({
                    kind: "dirty_managed_copy",
                    message: reason,
                    details: copyInspection.dirtyDetails,
                  });
                }
                wouldSkipConflicts.push({
                  name,
                  path: full,
                  kind: "dirty_managed_copy",
                  qualifiedName: effectiveQName,
                  dirtyFiles: copyInspection.dirtyDetails,
                  reason,
                });
                warnings.push(
                  formatDirtyManagedCopyWarning({
                    skillName: name,
                    copyDir: full,
                    qualifiedName: effectiveQName,
                    dirtyDetails: copyInspection.dirtyDetails,
                    action: "retire",
                    ...(copyInspection.marker?.skillId !== undefined
                      ? { skillId: copyInspection.marker.skillId }
                      : {}),
                    ...(copyInspection.marker?.bundled !== undefined
                      ? { bundled: copyInspection.marker.bundled }
                      : {}),
                  }),
                );
                continue;
              }
              wouldRemove.push(name);
            }
          }
        }

        const routerName = args.routerSkill ?? null;
        const routerSkipped = Boolean(
          routerName && wouldSkipConflicts.some((c) => c.name === routerName),
        );
        return {
          dest: destRoot,
          mode: targetMode,
          ...(targetWritable ? { writable: true } : {}),
          wouldWrite: wouldWrite.sort(),
          wouldRemove: wouldRemove.sort(),
          wouldSkipConflicts,
          routerIncluded: Boolean(routerName && !routerSkipped),
          routerSkill: routerName && !routerSkipped ? routerName : null,
          totalSkills: publishableCount,
          warnings,
        };
      },
      catch: (err) =>
        err instanceof ConflictError
          ? err
          : new StoreError({ path: destRoot, message: String(err) }),
    });
  });
}

/**
 * Idempotently publish a set of materialized skills into a host target directory (`symlink` or `copy`).
 * Never overwrites non-managed foreign entries: throws ConflictError when `onConflict` is `"error"` (default),
 * or isolates & skips conflicting entries with structured warnings when `onConflict` is `"skip"`.
 */
export function publishExportTarget(args: {
  readonly target: ExportTarget;
  readonly selectedEntries: ReadonlyArray<CatalogEntry>;
  readonly storeRoot: string;
  readonly onConflict?: ExportConflictPolicy;
  readonly force?: boolean;
  readonly deferExportPaths?: ReadonlyArray<string>;
  readonly supersededBundledSlugs?: ReadonlySet<string>;
}): Effect.Effect<
  {
    readonly exportedDirs: ReadonlyArray<string>;
    readonly activeStoreTargets: ReadonlySet<string>;
    readonly skippedConflicts: ReadonlyArray<ExportSkippedConflict>;
    readonly warnings: ReadonlyArray<string>;
  },
  ConflictError | StoreError
> {
  return Effect.gen(function* () {
    const onConflict: ExportConflictPolicy = args.onConflict ?? "error";
    const parsedTargetSpec = parseExportDirSpec(
      args.target.dir,
      args.target.mode,
      args.target.writable,
    );
    const targetMode = parsedTargetSpec.mode;
    const targetWritable = Boolean(parsedTargetSpec.writable);
    const destRoot = resolveHomePath(parsedTargetSpec.dir);
    yield* assertTestModeSafeTargetPathEffect(destRoot, "publish-export-target");
    const skippedConflicts: ExportSkippedConflict[] = [];
    const warnings: string[] = [];

    // 1. Check duplicate skill names before touching filesystem
    const seenNames = new Map<string, CatalogEntry>();
    const duplicateEntries = new Map<string, Map<string, CatalogEntry>>();
    for (const entry of args.selectedEntries) {
      const exportName = normalizeSkillSlug(entry.name) || entry.name.trim();
      const prev = seenNames.get(exportName);
      if (prev && prev.skillId !== entry.skillId) {
        const candidates = [
          formatCatalogEntryQualifiedName(prev, true),
          formatCatalogEntryQualifiedName(entry, true),
        ].sort();
        if (onConflict === "error") {
          return yield* Effect.fail(
            new ConflictError({
              kind: "duplicate_name",
              message: `Duplicate active skill name '${exportName}' across sources (${candidates.join(", ")}); refusing bare-name export. Retire or disable unneeded duplicates via 'ntn-skills rm "${candidates[0]}"' or 'ntn-skills set "${candidates[0]}" --disable'.`,
              details: candidates,
              hints: [
                `ntn-skills rm "${candidates[0]}"`,
                `ntn-skills set "${candidates[0]}" --disable`,
              ],
            }),
          );
        }
        const bucket =
          duplicateEntries.get(exportName) ?? new Map<string, CatalogEntry>([[prev.skillId, prev]]);
        bucket.set(entry.skillId, entry);
        duplicateEntries.set(exportName, bucket);
        continue;
      }
      seenNames.set(exportName, entry);
    }

    for (const [dupName, bucket] of duplicateEntries) {
      seenNames.delete(dupName);
      const candidates = [...bucket.values()]
        .map((e) => formatCatalogEntryQualifiedName(e, true))
        .sort();
      const candidateList = candidates.join(", ");
      const sampleTarget = candidates[0] ?? `<source>/${dupName}`;
      const entryPath = nodePath.join(destRoot, dupName);
      const reason = `Duplicate active skill name '${dupName}' across sources (${candidateList}); refusing bare-name export.`;
      skippedConflicts.push({
        name: dupName,
        path: entryPath,
        kind: "duplicate_name",
        reason,
      });
      warnings.push(
        `Skipped exporting '${dupName}' to '${entryPath}': duplicate active skill name across sources (${candidateList}); retire or disable unneeded duplicates via 'ntn-skills rm "${sampleTarget}"' or 'ntn-skills set "${sampleTarget}" --disable' (available via by-source/<source>/${dupName}).`,
      );
    }

    const storeRootResolved = nodePath.resolve(args.storeRoot);
    const storeRootReal = yield* Effect.promise(() =>
      fsp.realpath(storeRootResolved).catch(() => storeRootResolved),
    );

    return yield* Effect.tryPromise({
      try: async () => {
        await fsp.mkdir(destRoot, { recursive: true });
        const exportedDirs: string[] = [];
        const activeStoreTargets = new Set<string>();
        const desiredNames = new Set<string>([...seenNames.keys(), ...duplicateEntries.keys()]);
        const deferredSet = new Set<string>();
        for (const rawDef of args.deferExportPaths ?? []) {
          const absDef = nodePath.resolve(resolveHomePath(rawDef));
          deferredSet.add(absDef);
          const realDef = await fsp.realpath(absDef).catch(() => absDef);
          deferredSet.add(realDef);
        }

        const isManagedStoreLink = (linkTargetAbs: string, linkTargetReal?: string): boolean => {
          const prefixes = [
            `${storeRootResolved}${nodePath.sep}`,
            `${storeRootReal}${nodePath.sep}`,
          ];
          return prefixes.some(
            (pref) => linkTargetAbs.startsWith(pref) || Boolean(linkTargetReal?.startsWith(pref)),
          );
        };

        const isManagedCopyDir = async (dirPath: string): Promise<boolean> =>
          fsp
            .stat(nodePath.join(dirPath, ".ntn-managed-copy.json"))
            .then((s) => s.isFile())
            .catch(() => false);

        // 2. Verify foreign directory/symlink/file conflicts before writing (never overwrite foreign entries!)
        const publishableEntries = new Map<string, CatalogEntry>();
        const verifiedManagedCopies = new Map<string, ManagedCopyInspection>();
        for (const [skillName, entry] of seenNames) {
          if (!entry.materializedPath) {
            throw new Error(
              `Skill '${skillName}' has no materialized store path ready for export.`,
            );
          }
          activeStoreTargets.add(entry.materializedPath);
          const qualifiedName = formatCatalogEntryQualifiedName(
            entry,
            duplicateEntries.has(skillName),
          );
          const entryPath = nodePath.join(destRoot, skillName);
          if (deferredSet.size > 0) {
            const absEntryPath = nodePath.resolve(entryPath);
            const realEntryPath = await fsp.realpath(absEntryPath).catch(() => absEntryPath);
            if (deferredSet.has(absEntryPath) || deferredSet.has(realEntryPath)) {
              continue;
            }
          }
          const lst = await fsp.lstat(entryPath).catch(() => null);
          if (lst) {
            if (lst.isSymbolicLink()) {
              const rawLink = await fsp.readlink(entryPath);
              const resolvedLink = nodePath.resolve(nodePath.dirname(entryPath), rawLink);
              const realResolvedLink = await fsp.realpath(resolvedLink).catch(() => resolvedLink);
              if (!isManagedStoreLink(resolvedLink, realResolvedLink)) {
                const reason = `Refusing to overwrite non-managed symlink '${entryPath}' -> '${rawLink}'.`;
                if (onConflict === "error") {
                  throw new ConflictError({
                    kind: "foreign_target",
                    message: reason,
                  });
                }
                skippedConflicts.push({
                  name: skillName,
                  path: entryPath,
                  kind: "foreign_symlink",
                  linkTarget: rawLink,
                  reason,
                });
                warnings.push(
                  `Skipped exporting '${skillName}' to '${entryPath}': non-managed symlink -> '${rawLink}' exists (left untouched; remove/relocate it or run 'ntn-skills doctor' to inspect).`,
                );
                continue;
              }
            } else if (lst.isDirectory()) {
              if (!(await isManagedCopyDir(entryPath))) {
                const classified = await classifyForeignDirectorySlotCollision({
                  entryPath,
                  slotSkillName: skillName,
                  qualifiedName,
                  skillId: entry.skillId,
                });
                const reason = `Refusing to overwrite non-managed foreign directory '${entryPath}'.`;
                if (onConflict === "error") {
                  throw new ConflictError({
                    kind: "foreign_target",
                    message: classified.rescueCommand
                      ? `${reason} Reconcile & adopt via '${classified.rescueCommand}'.`
                      : `${reason} Entry is ${classified.remediation}.`,
                    ...(classified.rescueCommand ? { hints: [classified.rescueCommand] } : {}),
                  });
                }
                skippedConflicts.push({
                  name: skillName,
                  path: entryPath,
                  kind: "foreign_directory",
                  qualifiedName,
                  collisionClass: classified.collisionClass,
                  rescueCommand: classified.rescueCommand,
                  reason,
                });
                warnings.push(
                  `Skipped exporting '${skillName}' to '${entryPath}': non-managed directory collides with active Notion skill '${qualifiedName}' (left untouched; ${classified.remediation}, or run 'ntn-skills doctor' to inspect).`,
                );
                continue;
              }
              const copyInspection = await inspectManagedCopyDir(entryPath);
              if (copyInspection.dirty && !args.force) {
                const effectiveQName = copyInspection.marker?.qualifiedName ?? qualifiedName;
                const effectiveSkillId = copyInspection.marker?.skillId ?? entry.skillId;
                const isBundledMarker = copyInspection.marker?.bundled === true;
                const rescue = formatDirtyManagedCopyRescueHint(entryPath, effectiveQName, {
                  skillId: effectiveSkillId,
                  bundled: isBundledMarker,
                });
                const reason = `Refusing to overwrite modified managed copy '${entryPath}' (${copyInspection.dirtyDetails.join(", ")}). Rescue via '${rescue}' or pass --force.`;
                if (onConflict === "error") {
                  throw new ConflictError({
                    kind: "dirty_managed_copy",
                    message: reason,
                    details: copyInspection.dirtyDetails,
                  });
                }
                skippedConflicts.push({
                  name: skillName,
                  path: entryPath,
                  kind: "dirty_managed_copy",
                  qualifiedName: effectiveQName,
                  dirtyFiles: copyInspection.dirtyDetails,
                  reason,
                });
                warnings.push(
                  formatDirtyManagedCopyWarning({
                    skillName,
                    copyDir: entryPath,
                    qualifiedName: effectiveQName,
                    dirtyDetails: copyInspection.dirtyDetails,
                    action: targetMode === "symlink" ? "switch_to_symlink" : "update",
                    skillId: effectiveSkillId,
                    bundled: isBundledMarker,
                  }),
                );
                continue;
              }
              verifiedManagedCopies.set(skillName, copyInspection);
            } else {
              const reason = `Refusing to overwrite non-managed file '${entryPath}'.`;
              if (onConflict === "error") {
                throw new ConflictError({
                  kind: "foreign_target",
                  message: reason,
                });
              }
              skippedConflicts.push({
                name: skillName,
                path: entryPath,
                kind: "foreign_file",
                reason,
              });
              warnings.push(
                `Skipped exporting '${skillName}' to '${entryPath}': non-managed file exists (left untouched; remove/relocate it or run 'ntn-skills doctor' to inspect).`,
              );
              continue;
            }
          }
          publishableEntries.set(skillName, entry);
        }

        // 3. Apply atomic symlink replacement or atomic staging copy for non-conflicting entries only
        const existingCaseMap = new Map<string, string>();
        for (const ex of await fsp.readdir(destRoot).catch(() => [] as string[])) {
          existingCaseMap.set(ex.toLowerCase(), ex);
        }
        for (const [skillName, entry] of publishableEntries) {
          const storePath = entry.materializedPath!;
          const destPath = nodePath.join(destRoot, skillName);
          const qualifiedName = formatCatalogEntryQualifiedName(
            entry,
            duplicateEntries.has(skillName),
          );
          const prevCased = existingCaseMap.get(skillName.toLowerCase());
          if (prevCased && prevCased !== skillName) {
            const prevFull = nodePath.join(destRoot, prevCased);
            const prevLst = await fsp.lstat(prevFull).catch(() => null);
            if (prevLst?.isSymbolicLink()) {
              await fsp.unlink(prevFull).catch(() => undefined);
            }
          }

          if (targetMode === "symlink") {
            const lst = await fsp.lstat(destPath).catch(() => null);
            if (lst?.isSymbolicLink()) {
              const curTarget = nodePath.resolve(
                nodePath.dirname(destPath),
                await fsp.readlink(destPath),
              );
              if (curTarget === storePath) {
                exportedDirs.push(destPath);
                continue;
              }
            } else if (lst?.isDirectory()) {
              const existingInspection = verifiedManagedCopies.get(skillName);
              await unsealDirectoryTreeWritable(destPath);
              const retiring = `${destPath}.retiring-${process.pid}-${randomUUID().slice(0, 6)}`;
              await fsp.rename(destPath, retiring);
              await atomicReplaceDirectorySymlink(storePath, destPath);
              if (isVerifiedCleanManagedCopy(existingInspection)) {
                await removeInternalCachePath(retiring);
              } else {
                await moveToSystemTrash(retiring);
              }
              exportedDirs.push(destPath);
              continue;
            }
            await atomicReplaceDirectorySymlink(storePath, destPath);
            exportedDirs.push(destPath);
          } else {
            // `copy` mode (for standalone host workflow directories & static team mirrors)
            const existingInspection = verifiedManagedCopies.get(skillName);
            const existingMarker = existingInspection?.marker ?? null;
            if (
              !args.force &&
              existingInspection &&
              !existingInspection.dirty &&
              existingInspection.version === 2 &&
              existingMarker?.effectiveRev === entry.effectiveRev &&
              Boolean(existingMarker.writable) === targetWritable
            ) {
              exportedDirs.push(destPath);
              continue;
            }

            const stageCopy = nodePath.join(
              destRoot,
              `.ntn-copy-${skillName}-${process.pid}-${randomUUID().slice(0, 8)}`,
            );
            try {
              const copiedFiles = await copyDirectoryContentsAndHash(storePath, stageCopy);
              const markerPayload: ManagedCopyMarker = {
                version: 2,
                skillId: entry.skillId,
                qualifiedName,
                effectiveRev: entry.effectiveRev,
                ...(targetWritable ? { writable: true } : {}),
                files: copiedFiles,
              };
              const markerPath = nodePath.join(stageCopy, ".ntn-managed-copy.json");
              await fsp.writeFile(markerPath, `${JSON.stringify(markerPayload, null, 2)}\n`, {
                encoding: "utf8",
                mode: targetWritable ? 0o644 : 0o444,
              });
              const lst = await fsp.lstat(destPath).catch(() => null);
              if (lst) {
                const existingIsDirectory = lst.isDirectory();
                const canPhysicalRelease = existingIsDirectory
                  ? isVerifiedCleanManagedCopy(existingInspection)
                  : lst.isSymbolicLink();
                if (existingIsDirectory) {
                  await unsealDirectoryTreeWritable(destPath);
                }
                const retiring = `${destPath}.retiring-${process.pid}-${randomUUID().slice(0, 6)}`;
                await fsp.rename(destPath, retiring);
                await fsp.rename(stageCopy, destPath);
                if (!targetWritable) {
                  await sealDirectoryTreeReadOnly(destPath);
                }
                if (canPhysicalRelease) {
                  await removeInternalCachePath(retiring);
                } else {
                  await moveToSystemTrash(retiring);
                }
              } else {
                await fsp.rename(stageCopy, destPath);
                if (!targetWritable) {
                  await sealDirectoryTreeReadOnly(destPath);
                }
              }
            } catch (copyErr) {
              await removeInternalCachePath(stageCopy).catch(() => undefined);
              throw copyErr;
            }
            exportedDirs.push(destPath);
          }
        }

        // 4. Reap stale managed symlinks / managed copies no longer in desiredNames (never touch foreign entries!)
        const isSupersededBundled = (entryName: string): boolean => {
          const sl = normalizeSkillSlug(entryName) || entryName.trim().toLowerCase();
          return Boolean(sl && args.supersededBundledSlugs?.has(sl));
        };
        const existingEntries = await fsp.readdir(destRoot);
        for (const name of existingEntries) {
          if (name.startsWith(".") || desiredNames.has(name)) continue;
          const full = nodePath.join(destRoot, name);
          const lst = await fsp.lstat(full).catch(() => null);
          if (!lst) continue;
          if (lst.isSymbolicLink()) {
            const rawLink = await fsp.readlink(full);
            const resolvedLink = nodePath.resolve(nodePath.dirname(full), rawLink);
            const realResolvedLink = await fsp.realpath(resolvedLink).catch(() => resolvedLink);
            if (isManagedStoreLink(resolvedLink, realResolvedLink)) {
              if (
                resolvedLink.includes(`${nodePath.sep}_bundled${nodePath.sep}`) &&
                !isSupersededBundled(name)
              ) {
                activeStoreTargets.add(resolvedLink);
                continue;
              }
              await moveToSystemTrash(full);
            }
          } else if (lst.isDirectory() && (await isManagedCopyDir(full))) {
            const copyInspection = await inspectManagedCopyDir(full);
            if (copyInspection.marker?.bundled === true && !isSupersededBundled(name)) {
              continue;
            }
            if (copyInspection.dirty && !args.force) {
              const effectiveQName = copyInspection.marker?.qualifiedName ?? name;
              const rescue = formatDirtyManagedCopyRescueHint(full, effectiveQName, {
                ...(copyInspection.marker?.skillId !== undefined
                  ? { skillId: copyInspection.marker.skillId }
                  : {}),
                ...(copyInspection.marker?.bundled !== undefined
                  ? { bundled: copyInspection.marker.bundled }
                  : {}),
              });
              const reason = `Refusing to retire modified managed copy '${full}' (${copyInspection.dirtyDetails.join(", ")}). Rescue via '${rescue}' or pass --force.`;
              if (onConflict === "error") {
                throw new ConflictError({
                  kind: "dirty_managed_copy",
                  message: reason,
                  details: copyInspection.dirtyDetails,
                });
              }
              skippedConflicts.push({
                name,
                path: full,
                kind: "dirty_managed_copy",
                qualifiedName: effectiveQName,
                dirtyFiles: copyInspection.dirtyDetails,
                reason,
              });
              warnings.push(
                formatDirtyManagedCopyWarning({
                  skillName: name,
                  copyDir: full,
                  qualifiedName: effectiveQName,
                  dirtyDetails: copyInspection.dirtyDetails,
                  action: "retire",
                  ...(copyInspection.marker?.skillId !== undefined
                    ? { skillId: copyInspection.marker.skillId }
                    : {}),
                  ...(copyInspection.marker?.bundled !== undefined
                    ? { bundled: copyInspection.marker.bundled }
                    : {}),
                }),
              );
              continue;
            }
            if (isVerifiedCleanManagedCopy(copyInspection)) {
              await removeInternalCachePath(full);
            } else {
              await unsealDirectoryTreeWritable(full);
              await moveToSystemTrash(full);
            }
          }
        }

        return { exportedDirs, activeStoreTargets, skippedConflicts, warnings };
      },
      catch: (err) =>
        err instanceof ConflictError
          ? err
          : new StoreError({ path: destRoot, message: String(err) }),
    });
  });
}

async function copyDirectoryContentsAndHash(
  srcDir: string,
  dstDir: string,
  relPrefix = "",
  acc: Record<string, string> = {},
): Promise<Record<string, string>> {
  await fsp.mkdir(dstDir, { recursive: true });
  const entries = await fsp.readdir(srcDir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const e of entries) {
    if (IGNORED_MANAGED_COPY_BASENAMES.has(e.name)) continue;
    const s = nodePath.join(srcDir, e.name);
    const d = nodePath.join(dstDir, e.name);
    const rel = relPrefix ? `${relPrefix}/${e.name}` : e.name;
    if (e.isDirectory()) {
      await copyDirectoryContentsAndHash(s, d, rel, acc);
    } else if (e.isFile()) {
      const [bytes, st] = await Promise.all([fsp.readFile(s), fsp.stat(s)]);
      await fsp.writeFile(d, bytes);
      const exec = (st.mode & 0o111) !== 0;
      await fsp.chmod(d, exec ? 0o755 : 0o644);
      acc[rel] = sha256Hex(bytes);
    }
  }
  return acc;
}

async function upsertByNameSymlink(
  byNameRoot: string,
  skillName: string,
  targetDir: string,
): Promise<void> {
  assertTestModeSafeTargetPath(byNameRoot, "upsert-by-name-symlink");
  const trimmed = normalizeSkillSlug(skillName) || skillName.trim();
  if (
    !trimmed ||
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.startsWith(".") ||
    nodePath.basename(trimmed) !== trimmed
  ) {
    return;
  }
  const targetStat = await fsp.stat(targetDir).catch(() => null);
  if (!targetStat?.isDirectory()) return;

  await fsp.mkdir(byNameRoot, { recursive: true });
  const resolvedTarget = nodePath.resolve(targetDir);
  const linkPath = nodePath.join(byNameRoot, trimmed);
  const lst = await fsp.lstat(linkPath).catch(() => null);
  if (lst?.isSymbolicLink()) {
    const rawLink = await fsp.readlink(linkPath).catch(() => "");
    const curTarget = rawLink ? nodePath.resolve(nodePath.dirname(linkPath), rawLink) : "";
    if (curTarget === resolvedTarget) {
      return;
    }
  } else if (lst) {
    await removeInternalCachePath(linkPath);
  }
  await atomicReplaceDirectorySymlink(resolvedTarget, linkPath);
}

function computeConflictingActiveSlugs(args: {
  readonly entries?: ReadonlyArray<CatalogEntry>;
  readonly libraries?: Readonly<Record<string, LibrarySnapshotState>>;
  readonly activeProfiles?: ReadonlyArray<string>;
}): Set<string> {
  const conflicting = new Set<string>();

  if (args.entries && args.entries.length > 0) {
    const byLibAndSlug = new Map<string, Set<string>>();
    for (const e of args.entries) {
      if (!e.enabled || e.skillId.startsWith("_router-")) continue;
      const slug = normalizeSkillSlug(e.name) || e.name.trim();
      if (!slug) continue;
      const key = `${e.libraryId}::${slug}`;
      const ids = byLibAndSlug.get(key) ?? new Set<string>();
      ids.add(e.skillId);
      byLibAndSlug.set(key, ids);
      if (ids.size > 1) conflicting.add(slug);
    }
    return conflicting;
  }

  if (args.libraries && !args.entries) {
    for (const libState of Object.values(args.libraries)) {
      const allEffective = filterEffectiveSkills(
        Object.values(libState.skills),
        new Map(Object.entries(libState.sources)),
      );
      const effective =
        args.activeProfiles && args.activeProfiles.length > 0
          ? filterCatalogSkills(allEffective, args.activeProfiles)
          : allEffective;
      const bySlug = new Map<string, Set<string>>();
      for (const sk of effective) {
        const slug = normalizeSkillSlug(sk.name) || sk.name.trim();
        if (!slug) continue;
        const ids = bySlug.get(slug) ?? new Set<string>();
        ids.add(sk.id);
        bySlug.set(slug, ids);
      }
      for (const [slug, ids] of bySlug) {
        if (ids.size > 1) conflicting.add(slug);
      }
    }
  }

  return conflicting;
}

async function unlinkByNameIfPresent(byNameRoot: string, skillName: string): Promise<void> {
  assertTestModeSafeTargetPath(byNameRoot, "unlink-by-name-symlink");
  const trimmed = normalizeSkillSlug(skillName) || skillName.trim();
  if (
    !trimmed ||
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.startsWith(".") ||
    nodePath.basename(trimmed) !== trimmed
  ) {
    return;
  }
  const linkPath = nodePath.join(byNameRoot, trimmed);
  const lst = await fsp.lstat(linkPath).catch(() => null);
  if (lst?.isSymbolicLink()) {
    await fsp.unlink(linkPath).catch(() => undefined);
  }
}

async function reconcileByNameDirectory(args: {
  readonly byNameRoot: string;
  readonly entries: ReadonlyArray<CatalogEntry>;
  readonly libraries?: Readonly<Record<string, LibrarySnapshotState>>;
  readonly defaultLibraryId: string;
}): Promise<void> {
  assertTestModeSafeTargetPath(args.byNameRoot, "reconcile-by-name");
  await fsp.mkdir(args.byNameRoot, { recursive: true });
  const conflictingSlugs = computeConflictingActiveSlugs({
    entries: args.entries,
    ...(args.libraries ? { libraries: args.libraries } : {}),
  });
  const ordered = [...args.entries].sort((a, b) => {
    const aDef = a.libraryId === args.defaultLibraryId ? 0 : 1;
    const bDef = b.libraryId === args.defaultLibraryId ? 0 : 1;
    if (aDef !== bDef) return aDef - bDef;
    const libCmp = a.libraryId.localeCompare(b.libraryId);
    if (libCmp !== 0) return libCmp;
    return a.name.localeCompare(b.name);
  });

  const desired = new Map<string, string>();
  for (const e of ordered) {
    if (!e.enabled || !e.materializedPath) continue;
    const trimmed = normalizeSkillSlug(e.name) || e.name.trim();
    if (
      !trimmed ||
      trimmed === "." ||
      trimmed === ".." ||
      trimmed.startsWith(".") ||
      nodePath.basename(trimmed) !== trimmed ||
      conflictingSlugs.has(trimmed) ||
      desired.has(trimmed)
    ) {
      continue;
    }
    const st = await fsp.stat(e.materializedPath).catch(() => null);
    if (!st?.isDirectory()) continue;
    desired.set(trimmed, nodePath.resolve(e.materializedPath));
  }

  for (const [name, targetDir] of desired) {
    await upsertByNameSymlink(args.byNameRoot, name, targetDir);
  }

  const existing = await fsp.readdir(args.byNameRoot).catch(() => [] as string[]);
  for (const name of existing) {
    const full = nodePath.join(args.byNameRoot, name);
    const lst = await fsp.lstat(full).catch(() => null);
    if (!lst) continue;
    if (name.startsWith(".ntn-byname-")) {
      if (lst.isSymbolicLink()) await fsp.unlink(full).catch(() => undefined);
      else await removeInternalCachePath(full);
      continue;
    }
    const wantTarget = desired.get(name);
    if (wantTarget && lst.isSymbolicLink()) {
      const raw = await fsp.readlink(full).catch(() => "");
      const resolved = raw ? nodePath.resolve(nodePath.dirname(full), raw) : "";
      const targetOk =
        resolved === wantTarget && Boolean((await fsp.stat(full).catch(() => null))?.isDirectory());
      if (targetOk) continue;
    }
    if (lst.isSymbolicLink()) {
      await fsp.unlink(full);
    } else {
      await removeInternalCachePath(full);
    }
  }
}

async function upsertBySourceSymlink(
  bySourceRoot: string,
  sourceSlug: string | null | undefined,
  skillName: string,
  targetDir: string,
): Promise<void> {
  const cleanSource = sourceSlug ? normalizeSkillSlug(sourceSlug) : "";
  if (
    !cleanSource ||
    cleanSource === "." ||
    cleanSource === ".." ||
    cleanSource.startsWith(".") ||
    nodePath.basename(cleanSource) !== cleanSource
  ) {
    return;
  }
  await upsertByNameSymlink(nodePath.join(bySourceRoot, cleanSource), skillName, targetDir);
}

async function reconcileBySourceDirectory(args: {
  readonly bySourceRoot: string;
  readonly storeRoot: string;
  readonly entries: ReadonlyArray<CatalogEntry>;
  readonly libraries: Readonly<Record<string, LibrarySnapshotState>>;
  readonly defaultLibraryId: string;
}): Promise<ReadonlySet<string>> {
  assertTestModeSafeTargetPath(args.bySourceRoot, "reconcile-by-source");
  await fsp.mkdir(args.bySourceRoot, { recursive: true });
  const ordered = [...args.entries].sort((a, b) => {
    const aDef = a.libraryId === args.defaultLibraryId ? 0 : 1;
    const bDef = b.libraryId === args.defaultLibraryId ? 0 : 1;
    if (aDef !== bDef) return aDef - bDef;
    const libCmp = a.libraryId.localeCompare(b.libraryId);
    if (libCmp !== 0) return libCmp;
    return a.name.localeCompare(b.name);
  });

  const desiredBySource = new Map<string, Map<string, string>>();
  for (const e of ordered) {
    if (!e.enabled || !e.materializedPath || e.skillId.startsWith("_router-")) continue;
    const libSources = args.libraries[e.libraryId]?.sources;
    const srcSlug = resolveEntrySourceInfo(e, libSources).sourceSlug ?? "native";
    const cleanSource = srcSlug ? normalizeSkillSlug(srcSlug) : "";
    const cleanSkill = normalizeSkillSlug(e.name) || e.name.trim();
    if (
      !cleanSource ||
      cleanSource.startsWith(".") ||
      nodePath.basename(cleanSource) !== cleanSource ||
      !cleanSkill ||
      cleanSkill.startsWith(".") ||
      nodePath.basename(cleanSkill) !== cleanSkill
    ) {
      continue;
    }
    let bucket = desiredBySource.get(cleanSource);
    if (!bucket) {
      bucket = new Map<string, string>();
      desiredBySource.set(cleanSource, bucket);
    }
    if (bucket.has(cleanSkill)) continue;
    const st = await fsp.stat(e.materializedPath).catch(() => null);
    if (!st?.isDirectory()) continue;
    bucket.set(cleanSkill, nodePath.resolve(e.materializedPath));
  }

  // Preserve existing on-demand materialized cross-profile symlinks while still reaping disabled/retired skills
  const retainedCrossProfileDirs = new Set<string>();
  const orderedLibs = Object.entries(args.libraries).sort(([a], [b]) => {
    const aDef = normalizeUuid(a) === args.defaultLibraryId ? 0 : 1;
    const bDef = normalizeUuid(b) === args.defaultLibraryId ? 0 : 1;
    if (aDef !== bDef) return aDef - bDef;
    return a.localeCompare(b);
  });
  const resolvedStoreRoot = nodePath.resolve(args.storeRoot);
  const realStoreRoot = await fsp.realpath(resolvedStoreRoot).catch(() => resolvedStoreRoot);
  const storePrefixes = Array.from(
    new Set([`${resolvedStoreRoot}${nodePath.sep}`, `${realStoreRoot}${nodePath.sep}`]),
  );
  for (const [libId, libSnap] of orderedLibs) {
    const lib8 = libShortHash(libId);
    const sortedSkills = Object.values(libSnap.skills).sort((a, b) => a.name.localeCompare(b.name));
    for (const sk of sortedSkills) {
      if (!isSkillAndSourceEnabled(sk, libSnap.sources)) continue;
      const srcSlug =
        resolveEntrySourceInfo(
          {
            originSourceId: sk.originSourceId,
            originSourceName: null,
            originSourceSlug: null,
            originRepoUrl: null,
          },
          libSnap.sources,
        ).sourceSlug ?? "native";
      const cleanSource = srcSlug ? normalizeSkillSlug(srcSlug) : "";
      const cleanSkill = normalizeSkillSlug(sk.name) || sk.name.trim();
      if (
        !cleanSource ||
        cleanSource.startsWith(".") ||
        nodePath.basename(cleanSource) !== cleanSource ||
        !cleanSkill ||
        cleanSkill.startsWith(".") ||
        nodePath.basename(cleanSkill) !== cleanSkill
      ) {
        continue;
      }
      if (desiredBySource.get(cleanSource)?.has(cleanSkill)) continue;
      const existingLink = nodePath.join(args.bySourceRoot, cleanSource, cleanSkill);
      const lst = await fsp.lstat(existingLink).catch(() => null);
      if (!lst?.isSymbolicLink()) continue;
      const realTarget = await fsp.realpath(existingLink).catch(() => null);
      if (!realTarget || !storePrefixes.some((pref) => realTarget.startsWith(pref))) continue;
      const ownerSkillId = normalizeUuid(nodePath.basename(nodePath.dirname(realTarget)));
      const ownerLib8 = nodePath.basename(nodePath.dirname(nodePath.dirname(realTarget)));
      if (ownerLib8 !== lib8 || ownerSkillId !== normalizeUuid(sk.id)) continue;
      const hasManifest = await fsp
        .stat(nodePath.join(realTarget, ".ntn-manifest.json"))
        .then((s) => s.isFile())
        .catch(() => false);
      if (!hasManifest) continue;
      let bucket = desiredBySource.get(cleanSource);
      if (!bucket) {
        bucket = new Map<string, string>();
        desiredBySource.set(cleanSource, bucket);
      }
      bucket.set(cleanSkill, nodePath.resolve(realTarget));
      retainedCrossProfileDirs.add(realTarget);
    }
  }

  for (const [sourceSlug, bucket] of desiredBySource) {
    const sourceDir = nodePath.join(args.bySourceRoot, sourceSlug);
    await fsp.mkdir(sourceDir, { recursive: true });
    for (const [skillSlug, targetDir] of bucket) {
      await upsertByNameSymlink(sourceDir, skillSlug, targetDir);
    }
    const existingSkills = await fsp.readdir(sourceDir).catch(() => [] as string[]);
    for (const childName of existingSkills) {
      const fullChild = nodePath.join(sourceDir, childName);
      const lst = await fsp.lstat(fullChild).catch(() => null);
      if (!lst) continue;
      if (childName.startsWith(".ntn-byname-")) {
        if (lst.isSymbolicLink()) await fsp.unlink(fullChild).catch(() => undefined);
        else await removeInternalCachePath(fullChild);
        continue;
      }
      const wantTarget = bucket.get(childName);
      if (wantTarget && lst.isSymbolicLink()) {
        const raw = await fsp.readlink(fullChild).catch(() => "");
        const resolved = raw ? nodePath.resolve(nodePath.dirname(fullChild), raw) : "";
        const targetOk =
          resolved === wantTarget &&
          Boolean((await fsp.stat(fullChild).catch(() => null))?.isDirectory());
        if (targetOk) continue;
      }
      if (lst.isSymbolicLink()) await fsp.unlink(fullChild);
      else await removeInternalCachePath(fullChild);
    }
  }

  const existingSources = await fsp.readdir(args.bySourceRoot).catch(() => [] as string[]);
  for (const dirName of existingSources) {
    const fullSourceDir = nodePath.join(args.bySourceRoot, dirName);
    const lst = await fsp.lstat(fullSourceDir).catch(() => null);
    if (!lst) continue;
    const bucket = desiredBySource.get(dirName);
    if (!bucket || bucket.size === 0 || lst.isSymbolicLink() || !lst.isDirectory()) {
      if (lst.isSymbolicLink()) await fsp.unlink(fullSourceDir);
      else await removeInternalCachePath(fullSourceDir);
    }
  }
  return retainedCrossProfileDirs;
}

const VENDOR_SKIP_ENTRY_NAMES: ReadonlySet<string> = new Set([
  ".DS_Store",
  "Thumbs.db",
  "desktop.ini",
  ".git",
  VENDOR_TAMED_SENTINEL_FILE,
]);

const SENSITIVE_HOME_REL_PREFIXES: ReadonlyArray<string> = [
  ".ssh",
  ".gnupg",
  ".aws",
  ".kube",
  ".docker",
  ".gcloud",
  ".azure",
  ".1password",
  ".password-store",
  ".pki",
  ".config/gh",
  ".config/gcloud",
  ".config/1password",
  ".config/op",
  "library/keychains",
  "library/cookies",
  "library/mail",
  "library/messages",
];

async function resolveCanonicalWithMissingTail(rawPath: string): Promise<ReadonlyArray<string>> {
  const lex = nodePath.resolve(rawPath);
  const tailSegments: string[] = [];
  let cur = lex;
  while (true) {
    const real = await fsp.realpath(cur).catch(() => null);
    if (real) {
      const joined =
        tailSegments.length > 0 ? nodePath.join(real, ...tailSegments.reverse()) : real;
      return joined === lex ? [lex] : [lex, joined];
    }
    const parent = nodePath.dirname(cur);
    if (parent === cur) {
      return [lex];
    }
    tailSegments.push(nodePath.basename(cur));
    cur = parent;
  }
}

function pathsOverlapEitherWay(a: string, b: string): boolean {
  if (a === b) return true;
  const aPref = a === nodePath.sep ? nodePath.sep : `${a}${nodePath.sep}`;
  const bPref = b === nodePath.sep ? nodePath.sep : `${b}${nodePath.sep}`;
  return a.startsWith(bPref) || b.startsWith(aPref);
}

function isAppBundlePathString(p: string): boolean {
  const norm = p.replace(/\\/g, "/");
  return (
    /(?:^|\/)Applications\/[^/]+\.app(?:\/|$)/i.test(norm) ||
    /(?:^|\/)[^/]+\.app\/Contents(?:\/|$)/i.test(norm)
  );
}

async function hasGitRepositoryAtOrAbove(dirPath: string): Promise<string | null> {
  let cur = nodePath.resolve(dirPath);
  while (true) {
    const gitLst = await fsp.lstat(nodePath.join(cur, ".git")).catch(() => null);
    if (gitLst !== null) return cur;
    const parent = nodePath.dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

async function inspectVendorSymlinkSourceSafety(args: {
  readonly realSourceDir: string;
  readonly storePaths: StoreService["paths"];
  readonly scanRoots: ReadonlyArray<string>;
}): Promise<{ readonly safe: boolean; readonly reason?: string }> {
  const srcVariants = await resolveCanonicalWithMissingTail(args.realSourceDir);
  const homeRoots = new Set<string>();
  for (const h of [currentHomeDir(), resolveRealHostHomeDir(), os.homedir()]) {
    if (!h) continue;
    for (const v of await resolveCanonicalWithMissingTail(h)) homeRoots.add(v);
  }
  const exactForbiddenRoots = new Set<string>([nodePath.parse(args.realSourceDir).root]);
  for (const v of await resolveCanonicalWithMissingTail(process.cwd())) exactForbiddenRoots.add(v);
  for (const h of homeRoots) exactForbiddenRoots.add(h);

  const systemProtectedPrefixes: string[] = [];
  for (const sysRoot of ["/etc", "/private/etc", "/var/root", "/root"]) {
    for (const v of await resolveCanonicalWithMissingTail(sysRoot)) {
      systemProtectedPrefixes.push(v);
    }
  }

  const internalProtected: string[] = [];
  for (const ip of [
    args.storePaths.homeDir,
    args.storePaths.storeRoot,
    args.storePaths.workRoot,
    args.storePaths.reposRoot,
    args.storePaths.assetsRoot,
    args.storePaths.locksRoot,
    nodePath.dirname(args.storePaths.configPath),
  ]) {
    for (const v of await resolveCanonicalWithMissingTail(ip)) internalProtected.push(v);
  }

  const scanRootVariants: string[] = [];
  for (const sr of args.scanRoots) {
    for (const v of await resolveCanonicalWithMissingTail(sr)) scanRootVariants.push(v);
  }

  for (const sv of srcVariants) {
    if (exactForbiddenRoots.has(sv)) {
      return { safe: false, reason: `symlink target resolves to protected root '${sv}'` };
    }
    for (const sysPref of systemProtectedPrefixes) {
      if (sv === sysPref || sv.startsWith(`${sysPref}${nodePath.sep}`)) {
        return { safe: false, reason: `symlink target resolves inside system area '${sysPref}'` };
      }
    }
    for (const ip of internalProtected) {
      if (pathsOverlapEitherWay(sv, ip)) {
        return {
          safe: false,
          reason: `symlink target overlaps ntn-skills internal directory '${ip}'`,
        };
      }
    }
    for (const sr of scanRootVariants) {
      const svPref = sv === nodePath.sep ? nodePath.sep : `${sv}${nodePath.sep}`;
      if (sv === sr || sr.startsWith(svPref)) {
        return { safe: false, reason: `symlink target overlaps export/scan root '${sr}'` };
      }
    }
    for (const h of homeRoots) {
      const rel = nodePath.relative(h, sv);
      if (rel && !rel.startsWith("..") && !nodePath.isAbsolute(rel)) {
        const relPosixLower = rel.split(nodePath.sep).join("/").toLowerCase();
        for (const sens of SENSITIVE_HOME_REL_PREFIXES) {
          if (relPosixLower === sens || relPosixLower.startsWith(`${sens}/`)) {
            return {
              safe: false,
              reason: `symlink target resolves inside sensitive home directory '~/${sens}'`,
            };
          }
        }
      }
    }
  }

  if (!srcVariants.some(isAppBundlePathString)) {
    const gitRoot = await hasGitRepositoryAtOrAbove(args.realSourceDir);
    if (gitRoot) {
      return {
        safe: false,
        reason: `symlink target resolves inside Git repository '${gitRoot}'`,
      };
    }
  }

  return { safe: true };
}

async function incrementalSyncDirectoryToVendor(
  scannedFiles: ReadonlyMap<string, MaterializedFile>,
  srcDir: string,
  vendorDir: string,
  slug: string,
): Promise<{ readonly copiedFiles: number; readonly deletedFiles: number }> {
  const srcFiles = new Map<string, { readonly bytes: Buffer; readonly mode: number }>();
  for (const [rel, mf] of scannedFiles) {
    const srcFull = nodePath.join(srcDir, ...rel.split("/"));
    const srcSt = await fsp.stat(srcFull).catch(() => null);
    const rawPerms = srcSt ? srcSt.mode & 0o777 : 0;
    const isOwnerOnlyRestricted = srcSt !== null && (rawPerms & 0o077) === 0;
    const targetMode = isOwnerOnlyRestricted
      ? rawPerms || (mf.executable ? 0o700 : 0o600)
      : mf.executable
        ? 0o755
        : 0o644;
    srcFiles.set(rel, { bytes: Buffer.from(mf.bytes), mode: targetMode });
  }

  await fsp.mkdir(vendorDir, { recursive: true, mode: 0o755 });
  const existingDestFiles = new Map<string, { readonly sha256: string; readonly mode: number }>();
  let trashedSymlinks = 0;
  const walkDst = async (curAbs: string, relPrefix: string): Promise<void> => {
    const entries = await fsp.readdir(curAbs, { withFileTypes: true }).catch(() => []);
    for (const ent of entries) {
      if (VENDOR_SKIP_ENTRY_NAMES.has(ent.name)) continue;
      const full = nodePath.join(curAbs, ent.name);
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      const lst = await fsp.lstat(full).catch(() => null);
      if (!lst) continue;
      if (lst.isSymbolicLink()) {
        await moveToSystemTrash(full);
        trashedSymlinks++;
      } else if (lst.isDirectory()) {
        await walkDst(full, rel);
      } else if (lst.isFile()) {
        const bytes = await fsp.readFile(full);
        existingDestFiles.set(rel, {
          sha256: sha256Hex(bytes),
          mode: lst.mode & 0o777,
        });
      }
    }
  };
  await walkDst(vendorDir, "");

  let copiedFiles = 0;
  for (const [rel, srcFile] of srcFiles) {
    const dstFull = nodePath.join(vendorDir, ...rel.split("/"));
    const prev = existingDestFiles.get(rel);
    const nextSha = sha256Hex(srcFile.bytes);
    if (prev && prev.sha256 === nextSha && prev.mode === srcFile.mode) {
      continue;
    }
    await fsp.mkdir(nodePath.dirname(dstFull), { recursive: true, mode: 0o755 });
    const prevLst = await fsp.lstat(dstFull).catch(() => null);
    if (prevLst) {
      await fsp.chmod(dstFull, 0o600).catch(() => undefined);
    }
    await fsp.writeFile(dstFull, srcFile.bytes);
    await fsp.chmod(dstFull, srcFile.mode);
    copiedFiles++;
  }

  let deletedFiles = trashedSymlinks;
  for (const [rel] of existingDestFiles) {
    if (srcFiles.has(rel)) continue;
    const dstFull = nodePath.join(vendorDir, ...rel.split("/"));
    await fsp.chmod(dstFull, 0o600).catch(() => undefined);
    await moveToSystemTrash(dstFull);
    deletedFiles++;
  }

  await atomicWriteJson(nodePath.join(vendorDir, VENDOR_TAMED_SENTINEL_FILE), {
    version: 1,
    managedBy: "ntn-skills",
    slug,
    updatedAt: new Date().toISOString(),
  });

  return { copiedFiles, deletedFiles };
}

export async function applyForeignTameRules(args: {
  readonly rules: ReadonlyArray<ForeignTameRule>;
  readonly exportTargets: ReadonlyArray<ExportTarget>;
  readonly extraAuditDirs?: ReadonlyArray<string>;
  readonly autoAuditHostDirs?: boolean;
  readonly storePaths: StoreService["paths"];
  readonly readonlyDirs: ReadonlyArray<string>;
  readonly dryRun: boolean;
}): Promise<{
  readonly items: ReadonlyArray<ForeignTamedItem>;
  readonly warnings: ReadonlyArray<string>;
}> {
  if (args.rules.length === 0) return { items: [], warnings: [] };
  const items: ForeignTamedItem[] = [];
  const warnings: string[] = [];

  const storeRootResolved = nodePath.resolve(args.storePaths.storeRoot);
  const storeRootReal = await fsp.realpath(storeRootResolved).catch(() => storeRootResolved);
  const storePrefixes = Array.from(
    new Set([`${storeRootResolved}${nodePath.sep}`, `${storeRootReal}${nodePath.sep}`]),
  );

  const bypassDirs = await resolveBypassHostAuditDirs({
    configuredExportDirs: args.exportTargets.map((t) => t.dir),
    ...(args.extraAuditDirs ? { extraAuditDirs: args.extraAuditDirs } : {}),
    ...(args.autoAuditHostDirs !== undefined ? { autoAuditHostDirs: args.autoAuditHostDirs } : {}),
  });

  const scanRoots: string[] = [];
  const seenScanCanon = new Set<string>();
  for (const rawDir of [
    ...args.exportTargets.map((t) => parseExportDirSpec(t.dir).dir),
    ...bypassDirs.filter((b) => b.exists).map((b) => b.resolvedDir),
  ]) {
    const abs = resolveHomePath(rawDir);
    const real = await fsp.realpath(abs).catch(() => abs);
    if (seenScanCanon.has(abs) || seenScanCanon.has(real)) continue;
    seenScanCanon.add(abs);
    seenScanCanon.add(real);
    scanRoots.push(abs);
  }

  const adoptCtx: AdoptTargetSafetyContext = {
    storePaths: args.storePaths,
    configuredExportDirs: scanRoots,
    readonlyDirs: args.readonlyDirs,
  };

  for (const scanRoot of scanRoots) {
    const entries = await fsp.readdir(scanRoot).catch(() => [] as string[]);
    for (const entryName of entries.sort()) {
      if (entryName.startsWith(".")) continue;
      const entryPath = nodePath.join(scanRoot, entryName);
      const lst = await fsp.lstat(entryPath).catch(() => null);
      if (!lst || (!lst.isDirectory() && !lst.isSymbolicLink())) continue;

      if (lst.isSymbolicLink()) {
        const rawLink = await fsp.readlink(entryPath).catch(() => "");
        const resolvedLink = rawLink ? nodePath.resolve(scanRoot, rawLink) : "";
        const realLink = resolvedLink
          ? await fsp.realpath(resolvedLink).catch(() => resolvedLink)
          : "";
        if (
          storePrefixes.some((pref) => resolvedLink.startsWith(pref) || realLink.startsWith(pref))
        ) {
          continue;
        }
      } else {
        const managedCopyStat = await fsp
          .stat(nodePath.join(entryPath, ".ntn-managed-copy.json"))
          .catch(() => null);
        if (managedCopyStat?.isFile()) continue;
      }

      const matchedRule = args.rules.find((r) => matchesSimpleGlob(entryName, r.match));
      if (!matchedRule) continue;

      const fp = await detectExternalManagedFingerprint(entryPath);
      const requireFp = matchedRule.require_external_fingerprint !== false;
      if (requireFp && !fp.detected) {
        continue;
      }

      assertTestModeSafeTargetPath(entryPath, "foreign-tame-source");
      let safety: Awaited<ReturnType<typeof assertSafeAdoptTarget>>;
      try {
        safety = await assertSafeAdoptTarget(entryPath, adoptCtx);
      } catch (err) {
        if (err instanceof ConflictError && err.kind === "production_guard") {
          throw err;
        }
        warnings.push(
          `[foreign_tame] Skipped unsafe target '${entryPath}': ${err instanceof Error ? err.message : String(err)}`,
        );
        continue;
      }

      if (matchedRule.mode === "trash") {
        if (!args.dryRun) {
          if (!safety.isSymlink) {
            await unsealDirectoryTreeWritable(safety.resolvedPath).catch(() => undefined);
          }
          await moveToSystemTrash(entryPath);
        }
        items.push({
          name: entryName,
          sourcePath: entryPath,
          scanRoot,
          mode: "trash",
          ruleMatch: matchedRule.match,
          ...(fp.manager ? { manager: fp.manager } : {}),
          dryRun: args.dryRun,
        });
        continue;
      }

      // mode === "vendor"
      const resolvedSourceStat = await fsp.stat(entryPath).catch(() => null);
      if (!resolvedSourceStat?.isDirectory()) {
        warnings.push(
          `[foreign_tame] Skipped vendoring '${entryPath}': source is not a readable directory.`,
        );
        continue;
      }
      const realSourceDir = await fsp.realpath(entryPath).catch(() => null);
      if (!realSourceDir) {
        warnings.push(
          `[foreign_tame] Skipped vendoring '${entryPath}': unable to resolve canonical source path.`,
        );
        continue;
      }

      if (lst.isSymbolicLink()) {
        const symCheck = await inspectVendorSymlinkSourceSafety({
          realSourceDir,
          storePaths: args.storePaths,
          scanRoots,
        });
        if (!symCheck.safe) {
          warnings.push(
            `[foreign_tame] Refusing to vendor unsafe symlink '${entryPath}' -> '${realSourceDir}': ${symCheck.reason}.`,
          );
          continue;
        }
      }

      const slug = normalizeSkillSlug(entryName) || entryName;
      if (
        !slug ||
        slug === "." ||
        slug === ".." ||
        slug.startsWith(".") ||
        nodePath.basename(slug) !== slug
      ) {
        warnings.push(
          `[foreign_tame] Skipped vendoring '${entryPath}': invalid normalized skill slug '${slug}'.`,
        );
        continue;
      }

      const defaultVendorBase = nodePath.resolve(nodePath.join(args.storePaths.homeDir, "vendor"));
      const resolvedVendorBase = matchedRule.vendor_dir?.trim()
        ? nodePath.resolve(resolveHomePath(matchedRule.vendor_dir.trim()))
        : defaultVendorBase;
      const vendorDir = nodePath.join(resolvedVendorBase, slug);

      const baseLst = await fsp.lstat(resolvedVendorBase).catch(() => null);
      const targetLst = await fsp.lstat(vendorDir).catch(() => null);
      if (
        baseLst?.isSymbolicLink() ||
        targetLst?.isSymbolicLink() ||
        (baseLst !== null && !baseLst.isDirectory()) ||
        (targetLst !== null && !targetLst.isDirectory())
      ) {
        warnings.push(
          `[foreign_tame] Refusing unsafe vendor_dir '${vendorDir}' for '${entryPath}': target or parent container is a symlink or non-directory.`,
        );
        continue;
      }

      const defaultBaseVariants = new Set(await resolveCanonicalWithMissingTail(defaultVendorBase));
      const baseVariants = await resolveCanonicalWithMissingTail(resolvedVendorBase);
      const targetVariants = await resolveCanonicalWithMissingTail(vendorDir);
      const isDefaultVendorContainer = baseVariants.every((bv) => defaultBaseVariants.has(bv));

      let unsafeVendorReason: string | null = null;
      if (!isDefaultVendorContainer) {
        const baseAdoptCheck = await inspectAdoptTargetSafety(resolvedVendorBase, adoptCtx);
        if (!baseAdoptCheck.safe) {
          unsafeVendorReason = baseAdoptCheck.reason ?? "unsafe parent vendor_dir";
        } else {
          const targetAdoptCheck = await inspectAdoptTargetSafety(vendorDir, adoptCtx);
          if (!targetAdoptCheck.safe) {
            unsafeVendorReason = targetAdoptCheck.reason ?? "unsafe target vendor_dir";
          }
        }
        if (!unsafeVendorReason) {
          for (const hv of await resolveCanonicalWithMissingTail(args.storePaths.homeDir)) {
            if (
              baseVariants.some((bv) => pathsOverlapEitherWay(bv, hv)) ||
              targetVariants.some((tv) => pathsOverlapEitherWay(tv, hv))
            ) {
              unsafeVendorReason = `overlaps ntn-skills home directory '${hv}'`;
              break;
            }
          }
        }
      }

      if (!unsafeVendorReason) {
        const bidirectionalForbidden: string[] = [
          ...scanRoots,
          ...args.readonlyDirs,
          args.storePaths.storeRoot,
          args.storePaths.workRoot,
          args.storePaths.reposRoot,
          args.storePaths.assetsRoot,
          args.storePaths.locksRoot,
          nodePath.dirname(args.storePaths.configPath),
          entryPath,
          realSourceDir,
        ];
        for (const fb of bidirectionalForbidden) {
          for (const fv of await resolveCanonicalWithMissingTail(fb)) {
            if (
              baseVariants.some((bv) => pathsOverlapEitherWay(bv, fv)) ||
              targetVariants.some((tv) => pathsOverlapEitherWay(tv, fv))
            ) {
              unsafeVendorReason = `overlaps protected path '${fv}'`;
              break;
            }
          }
          if (unsafeVendorReason) break;
        }
      }

      if (!unsafeVendorReason) {
        if ([...baseVariants, ...targetVariants].some(isAppBundlePathString)) {
          unsafeVendorReason = "lies inside an application (.app) bundle";
        } else {
          for (const gitCheckDir of [...baseVariants, ...targetVariants]) {
            const dotGit = await fsp.lstat(nodePath.join(gitCheckDir, ".git")).catch(() => null);
            if (dotGit !== null) {
              unsafeVendorReason = `points to Git repository root '${gitCheckDir}'`;
              break;
            }
          }
        }
      }

      if (unsafeVendorReason) {
        warnings.push(
          `[foreign_tame] Refusing unsafe vendor_dir '${vendorDir}' for '${entryPath}': ${unsafeVendorReason}.`,
        );
        continue;
      }

      if (targetLst?.isDirectory()) {
        const existingEntries = await fsp.readdir(vendorDir).catch(() => [] as string[]);
        const sentinelLst = await fsp
          .lstat(nodePath.join(vendorDir, VENDOR_TAMED_SENTINEL_FILE))
          .catch(() => null);
        const hasValidSentinel = Boolean(sentinelLst?.isFile() && !sentinelLst.isSymbolicLink());
        if (existingEntries.length > 0 && !hasValidSentinel) {
          warnings.push(
            `[foreign_tame] Refusing to overwrite or clean non-empty pre-existing directory '${vendorDir}' without '${VENDOR_TAMED_SENTINEL_FILE}' sentinel.`,
          );
          continue;
        }
      }

      const scanned = await scanLocalSkillDirectory(realSourceDir).catch(() => null);
      if (!scanned || !scanned.files.has("SKILL.md")) {
        warnings.push(`[foreign_tame] Skipped vendoring '${entryPath}': missing valid SKILL.md.`);
        continue;
      }
      if (scanned.blockedFiles.length > 0) {
        warnings.push(
          `[foreign_tame] Skipped vendoring '${entryPath}': blocked sensitive or unsafe file(s) detected (${scanned.blockedFiles
            .map((b) => `${b.path}: ${b.reason}`)
            .join(", ")}).`,
        );
        continue;
      }

      assertTestModeSafeTargetPath(resolvedVendorBase, "foreign-tame-vendor-base");
      assertTestModeSafeTargetPath(vendorDir, "foreign-tame-vendor");

      let copiedFiles = 0;
      let deletedFiles = 0;
      if (!args.dryRun) {
        const syncStats = await incrementalSyncDirectoryToVendor(
          scanned.files,
          realSourceDir,
          vendorDir,
          slug,
        );
        copiedFiles = syncStats.copiedFiles;
        deletedFiles = syncStats.deletedFiles;
        if (!safety.isSymlink) {
          await unsealDirectoryTreeWritable(safety.resolvedPath).catch(() => undefined);
        }
        await moveToSystemTrash(entryPath);
      }
      items.push({
        name: entryName,
        sourcePath: entryPath,
        scanRoot,
        mode: "vendor",
        ruleMatch: matchedRule.match,
        ...(fp.manager ? { manager: fp.manager } : {}),
        vendorDir,
        ...(args.dryRun ? {} : { copiedFiles, deletedFiles }),
        dryRun: args.dryRun,
      });
    }
  }

  return { items, warnings };
}

export function syncCommand(
  options: SyncOptions = {},
): Effect.Effect<
  SyncReport,
  | ConfigError
  | NotionApiError
  | AuthError
  | UpstreamError
  | ConflictError
  | StoreError
  | NotFoundError,
  NotionPort | StorePort | UpstreamPort
> {
  return Effect.gen(function* () {
    const notion = yield* NotionPort;
    const store = yield* StorePort;
    const upstream = yield* UpstreamPort;
    const { config, libraryId, binding } = yield* loadResolvedLibrary(options.libraryId);
    const strictScope = yield* resolveStrictScopeOrFail(config);
    const dedupeWindowMs = options.dedupeWindowMs ?? 5_000;
    const isDryRun = Boolean(options.dryRun);

    const runSync = Effect.gen(function* () {
      // Re-read catalog AFTER acquiring flock so queued sync processes coalesce with 0 HTTP requests
      const currentCatalog = yield* store.readCatalog();
      const prevLib: LibrarySnapshotState = currentCatalog.libraries[libraryId] ?? {
        watermark: null,
        lastSyncedAt: null,
        sources: {},
        skills: {},
        files: {},
        mainHashCache: {},
        fileBodyCache: {},
      };

      const resolvedExports = yield* resolveConfiguredExports(config, store.paths.configPath);
      const allExportTargets = resolvedExports.targets.map((r) => r.target);
      const syncTargetBundlesByDir = new Map(
        resolvedExports.targets.map((r) => [resolveHomePath(r.target.dir), r.bundles]),
      );
      const readonlyUpstreamDirs = getConfiguredLocalUpstreams(config)
        .filter((lu) => lu.enabled !== false && Boolean(lu.readonly))
        .map((lu) => lu.dir);
      const entryNowMs = options.nowMs ?? (yield* Clock.currentTimeMillis);

      if (!isDryRun && !options.full && prevLib.lastSyncedAt && dedupeWindowMs > 0) {
        const age = entryNowMs - Date.parse(prevLib.lastSyncedAt);
        if (age >= 0 && age < dedupeWindowMs) {
          let coalescedTamed: ReadonlyArray<ForeignTamedItem> = [];
          const coalescedWarnings: string[] = [...resolvedExports.warnings];
          if (config.foreign_tame && config.foreign_tame.length > 0) {
            const tameRes = yield* Effect.tryPromise({
              try: () =>
                applyForeignTameRules({
                  rules: config.foreign_tame!,
                  exportTargets: allExportTargets,
                  ...(config.extra_audit_dirs ? { extraAuditDirs: config.extra_audit_dirs } : {}),
                  ...(config.auto_audit_host_dirs !== undefined
                    ? { autoAuditHostDirs: config.auto_audit_host_dirs }
                    : {}),
                  storePaths: store.paths,
                  readonlyDirs: readonlyUpstreamDirs,
                  dryRun: false,
                }),
              catch: (err) =>
                err instanceof ConflictError
                  ? err
                  : new StoreError({ message: `foreign_tame failed: ${String(err)}` }),
            });
            coalescedTamed = tameRes.items;
            coalescedWarnings.push(...tameRes.warnings);
          }
          const libEntries = currentCatalog.entries.filter((e) => e.libraryId === libraryId);
          const pending = yield* Effect.tryPromise(() =>
            inspectLocalPendingState({
              libraryId,
              workRoot: store.paths.workRoot,
              storeRoot: store.paths.storeRoot,
              exports: allExportTargets,
              sources: prevLib.sources,
              skills: prevLib.skills,
              ...(config.profiles ? { hostProfiles: config.profiles } : {}),
              ...(config.bundles ? { bundles: config.bundles } : {}),
              targetBundlesByDir: syncTargetBundlesByDir,
              ...(config.export_ignore ? { exportIgnore: config.export_ignore } : {}),
              ...(config.extra_audit_dirs ? { extraAuditDirs: config.extra_audit_dirs } : {}),
              ...(config.auto_audit_host_dirs !== undefined
                ? { autoAuditHostDirs: config.auto_audit_host_dirs }
                : {}),
            }),
          ).pipe(Effect.catch(() => Effect.succeed(makeEmptyLocalPendingSummary())));
          for (const sh of pending.shadowingExportDirs) {
            if (!coalescedWarnings.includes(sh.warningMessage)) {
              coalescedWarnings.push(sh.warningMessage);
            }
          }
          return {
            libraryId,
            coalesced: true,
            full: false,
            catalogCount: libEntries.length,
            visibilityCounts: {
              always: libEntries.filter((e) => e.visibility === "always").length,
              discoverable: libEntries.filter((e) => e.visibility === "discoverable").length,
              manual: libEntries.filter((e) => e.visibility === "manual").length,
            },
            materializedCount: 0,
            exportedCount: 0,
            prunedCount: 0,
            ...(coalescedTamed.length > 0 ? { tamedForeign: coalescedTamed } : {}),
            pulled: { added: [], updated: [], removed: [] },
            localPending: pending,
            warnings: coalescedWarnings,
          };
        }
      }

      const isFull = Boolean(options.full || !prevLib.watermark);
      const syncStartIso = new Date(entryNowMs).toISOString();
      const delta = yield* notion.queryDelta({
        libraryId,
        binding,
        watermarkIso: isFull ? null : prevLib.watermark,
        ...(strictScope
          ? {
              scopeFilter: {
                profiles: strictScope.profiles,
                bareSkillNames: strictScope.bareSkillNames,
              },
            }
          : {}),
      });

      const mergedSources: Record<string, SourceRecord> = isFull ? {} : { ...prevLib.sources };
      for (const s of delta.sources) mergedSources[s.id] = s;

      const mergedSkills: Record<string, SkillRecord> =
        isFull || strictScope ? {} : { ...prevLib.skills };
      for (const sk of delta.skills) mergedSkills[sk.id] = sk;

      const mergedFiles: Record<string, FileRecord> =
        isFull || strictScope ? {} : { ...prevLib.files };
      for (const f of delta.files) mergedFiles[f.id] = f;

      // When a skill's `Revision` advances during an incremental sync (e.g. CLI archived an overlay/supporting file),
      // reconcile its exact active Files set so trashed File rows are evicted immediately across machines!
      const explicitRywFileSet = new Set(
        (options.readYourWrites?.fileIds ?? []).map(normalizeUuid),
      );
      const explicitArchivedFileSet = new Set(
        (options.readYourWrites?.archivedFileIds ?? []).map(normalizeUuid),
      );
      const verifiedUpdatedFileSet = new Set<string>();
      if (!isFull) {
        for (const sk of delta.skills) {
          const prevSk = prevLib.skills[sk.id];
          if (prevSk && prevSk.revision !== sk.revision) {
            const liveSkillFiles = yield* notion.getSkillFiles({
              filesDs: binding.files_ds,
              skillId: sk.id,
            });
            const liveFileIdSet = new Set(liveSkillFiles.map((lf) => normalizeUuid(lf.id)));
            const preservedPrevFiles: FileRecord[] = [];
            for (const [fid, fRec] of Object.entries(mergedFiles)) {
              if (fRec.skillId !== sk.id) continue;
              delete mergedFiles[fid];
              const normFid = normalizeUuid(fid);
              if (
                !liveFileIdSet.has(normFid) &&
                !explicitArchivedFileSet.has(normFid) &&
                !explicitRywFileSet.has(normFid)
              ) {
                const verifiedLive = yield* notion
                  .getFileRecord(normFid)
                  .pipe(
                    Effect.catchTag("NotionApiError", (err) =>
                      err.status === 404 || err.code === "object_not_found"
                        ? Effect.succeed(null)
                        : Effect.fail(err),
                    ),
                  );
                if (verifiedLive && verifiedLive.skillId === sk.id) {
                  preservedPrevFiles.push(verifiedLive);
                  if (
                    verifiedLive.lastEditedTime !== fRec.lastEditedTime ||
                    verifiedLive.sha256 !== fRec.sha256
                  ) {
                    verifiedUpdatedFileSet.add(verifiedLive.id);
                  }
                }
              }
            }
            for (const pf of preservedPrevFiles) mergedFiles[pf.id] = pf;
            for (const lf of liveSkillFiles) mergedFiles[lf.id] = lf;
          }
        }
      }

      // Primary-key strong readback (`GET /v1/pages/{id}`) for Read-Your-Own-Writes immunity against Notion query index lag!
      // Runs AFTER data_sources/query reconciliation so primary-key strong reads always override lagging query indexes.
      const ryw = options.readYourWrites;
      const rywSkillSet = new Set<string>();
      const rywFileSet = new Set<string>();
      for (const fId of verifiedUpdatedFileSet) rywFileSet.add(fId);
      if (ryw) {
        for (const srcId of ryw.sourceIds ?? []) {
          const liveSrc = yield* notion
            .getSourceRecord(srcId)
            .pipe(
              Effect.catchTag("NotionApiError", (err) =>
                err.status === 404 || err.code === "object_not_found"
                  ? Effect.succeed(null)
                  : Effect.fail(err),
              ),
            );
          if (liveSrc) {
            mergedSources[liveSrc.id] = liveSrc;
          } else {
            delete mergedSources[normalizeUuid(srcId)];
          }
        }
        for (const skId of ryw.skillIds ?? []) {
          const liveSk = yield* notion
            .getSkillRecord(skId)
            .pipe(
              Effect.catchTag("NotionApiError", (err) =>
                err.status === 404 || err.code === "object_not_found"
                  ? Effect.succeed(null)
                  : Effect.fail(err),
              ),
            );
          if (liveSk) {
            mergedSkills[liveSk.id] = liveSk;
            rywSkillSet.add(liveSk.id);
          } else {
            const normSkId = normalizeUuid(skId);
            delete mergedSkills[normSkId];
            for (const [fid, fRec] of Object.entries(mergedFiles)) {
              if (fRec.skillId === normSkId) delete mergedFiles[fid];
            }
          }
        }
        for (const asId of ryw.archivedSkillIds ?? []) {
          const normSkId = normalizeUuid(asId);
          delete mergedSkills[normSkId];
          for (const [fid, fRec] of Object.entries(mergedFiles)) {
            if (fRec.skillId === normSkId) delete mergedFiles[fid];
          }
        }
        for (const fId of ryw.fileIds ?? []) {
          const liveFile = yield* notion
            .getFileRecord(fId)
            .pipe(
              Effect.catchTag("NotionApiError", (err) =>
                err.status === 404 || err.code === "object_not_found"
                  ? Effect.succeed(null)
                  : Effect.fail(err),
              ),
            );
          if (liveFile) {
            mergedFiles[liveFile.id] = liveFile;
            rywFileSet.add(liveFile.id);
          } else {
            delete mergedFiles[normalizeUuid(fId)];
          }
        }
        for (const afId of ryw.archivedFileIds ?? []) {
          delete mergedFiles[normalizeUuid(afId)];
        }
      }

      if (strictScope) {
        const candidateSourcesMap = new Map<string, SourceRecord>(Object.entries(mergedSources));
        const seedCandidates = Object.values(mergedSkills).filter(
          (sk) =>
            sk.enabled &&
            sk.status !== "retired" &&
            matchesStrictScopeSeed(sk, strictScope, candidateSourcesMap),
        );
        const scopedSkillsMap = new Map<string, SkillRecord>(seedCandidates.map((s) => [s.id, s]));
        const deltaSkillIdSet = new Set<string>(delta.skills.map((s) => s.id));
        const newlyFetchedClosureSkillIds: string[] = [];
        const reqQueue: string[] = seedCandidates.flatMap((s) =>
          s.requiresIds.map((rid) => normalizeUuid(rid)),
        );
        const visitedReqIds = new Set<string>(scopedSkillsMap.keys());
        while (reqQueue.length > 0) {
          const reqId = reqQueue.shift()!;
          if (!reqId || visitedReqIds.has(reqId)) continue;
          visitedReqIds.add(reqId);
          const reqSk =
            mergedSkills[reqId] ?? prevLib.skills[reqId] ?? (yield* notion.getSkillRecord(reqId));
          if (!reqSk || !reqSk.enabled || reqSk.status === "retired") continue;
          // If reused from prevLib.skills on incremental sync, refresh live record so Requires mutations are never stale
          const freshReqSk =
            deltaSkillIdSet.has(reqSk.id) || rywSkillSet.has(reqSk.id)
              ? reqSk
              : ((yield* notion.getSkillRecord(reqSk.id)) ?? null);
          if (!freshReqSk || !freshReqSk.enabled || freshReqSk.status === "retired") continue;
          scopedSkillsMap.set(freshReqSk.id, freshReqSk);
          if (!deltaSkillIdSet.has(freshReqSk.id)) {
            newlyFetchedClosureSkillIds.push(freshReqSk.id);
          }
          for (const childReq of freshReqSk.requiresIds) {
            const normChild = normalizeUuid(childReq);
            if (normChild && !visitedReqIds.has(normChild)) {
              reqQueue.push(normChild);
            }
          }
        }

        // Verify every referenced Origin Source is present and enabled
        for (const sk of [...scopedSkillsMap.values()]) {
          if (!sk.originSourceId) continue;
          let src = candidateSourcesMap.get(sk.originSourceId) ?? null;
          if (!src) {
            src = yield* notion.getSourceRecord(sk.originSourceId);
            if (src) candidateSourcesMap.set(src.id, src);
          }
          if (!src || !src.enabled) {
            scopedSkillsMap.delete(sk.id);
          }
        }

        // Re-compute reachable subgraph from valid seeds so orphaned Requires of disabled-source seeds are dropped
        const validSeedIds = new Set<string>();
        for (const sk of scopedSkillsMap.values()) {
          if (matchesStrictScopeSeed(sk, strictScope, candidateSourcesMap)) {
            validSeedIds.add(sk.id);
          }
        }
        const reachableIds = new Set<string>();
        const reachQueue = [...validSeedIds];
        while (reachQueue.length > 0) {
          const curId = reachQueue.shift()!;
          if (!scopedSkillsMap.has(curId) || reachableIds.has(curId)) continue;
          reachableIds.add(curId);
          const curSk = scopedSkillsMap.get(curId)!;
          for (const rid of curSk.requiresIds) {
            const normRid = normalizeUuid(rid);
            if (scopedSkillsMap.has(normRid) && !reachableIds.has(normRid)) {
              reachQueue.push(normRid);
            }
          }
        }

        // Fetch supporting/overlay Files for any newly added Requires skills not covered by queryDelta
        for (const cid of newlyFetchedClosureSkillIds) {
          if (!reachableIds.has(cid)) continue;
          const closureFiles = yield* notion.getSkillFiles({
            filesDs: binding.files_ds,
            skillId: cid,
          });
          for (const cf of closureFiles) mergedFiles[cf.id] = cf;
        }

        // Strictly prune mergedSkills, mergedSources, and mergedFiles to reachable scope closure
        for (const sid of Object.keys(mergedSkills)) {
          delete mergedSkills[sid];
        }
        const referencedSourceIds = new Set<string>();
        for (const rid of reachableIds) {
          const sk = scopedSkillsMap.get(rid)!;
          mergedSkills[rid] = sk;
          if (sk.originSourceId) referencedSourceIds.add(sk.originSourceId);
        }
        for (const srcId of Object.keys(mergedSources)) {
          delete mergedSources[srcId];
        }
        for (const srcId of referencedSourceIds) {
          const src = candidateSourcesMap.get(srcId);
          if (src) mergedSources[srcId] = src;
        }
        for (const [fid, fRec] of Object.entries(mergedFiles)) {
          if (!reachableIds.has(fRec.skillId)) {
            delete mergedFiles[fid];
          }
        }
      }

      // Derive watermark strictly from Notion server-side `lastEditedTime` coordinates (eliminates client clock skew!)
      let maxServerMs = prevLib.watermark ? Date.parse(prevLib.watermark) : 0;
      if (isFull) maxServerMs = 0;
      for (const item of [
        ...Object.values(mergedSources),
        ...Object.values(mergedSkills),
        ...Object.values(mergedFiles),
      ]) {
        const t = Date.parse(item.lastEditedTime);
        if (!Number.isNaN(t) && t > maxServerMs) maxServerMs = t;
      }
      const nextWatermark = maxServerMs > 0 ? new Date(maxServerMs).toISOString() : null;

      const nextFileBodyCache = { ...prevLib.fileBodyCache };
      for (const fId of rywFileSet) delete nextFileBodyCache[fId];
      for (const afId of explicitArchivedFileSet) delete nextFileBodyCache[afId];
      for (const fId of Object.keys(nextFileBodyCache)) {
        if (!(fId in mergedFiles)) delete nextFileBodyCache[fId];
      }
      for (const [fId, fRec] of Object.entries(mergedFiles)) {
        const cachedFile = nextFileBodyCache[fId];
        if (
          cachedFile &&
          (cachedFile.lastEditedTime !== fRec.lastEditedTime ||
            (Boolean(fRec.sha256) && cachedFile.sha256 !== fRec.sha256))
        ) {
          delete nextFileBodyCache[fId];
        }
      }
      const nextMainHashCache = { ...prevLib.mainHashCache };
      for (const skId of rywSkillSet) delete nextMainHashCache[skId];
      for (const skId of Object.keys(nextMainHashCache)) {
        if (!(skId in mergedSkills)) delete nextMainHashCache[skId];
      }
      for (const [skId, skRec] of Object.entries(mergedSkills)) {
        const prevSk = prevLib.skills[skId];
        if (
          prevSk &&
          prevSk.revision !== skRec.revision &&
          (!skRec.originSourceId || skRec.customMain)
        ) {
          delete nextMainHashCache[skId];
        }
      }

      let workingLibState: LibrarySnapshotState = {
        watermark: nextWatermark,
        lastSyncedAt: syncStartIso,
        sources: mergedSources,
        skills: mergedSkills,
        files: mergedFiles,
        mainHashCache: nextMainHashCache,
        fileBodyCache: nextFileBodyCache,
      };

      const sourcesById = new Map(Object.entries(mergedSources));
      const effectiveSkills = filterEffectiveSkills(Object.values(mergedSkills), sourcesById);
      const effectiveById = new Map(effectiveSkills.map((s) => [s.id, s]));
      const baseProfileCatalogSkills = filterCatalogSkills(effectiveSkills, config.profiles);
      const baseProfileIdSet = new Set(baseProfileCatalogSkills.map((s) => s.id));
      const catalogSkills = strictScope
        ? effectiveSkills.filter(
            (sk) =>
              baseProfileIdSet.has(sk.id) || matchesStrictScopeSeed(sk, strictScope, sourcesById),
          )
        : baseProfileCatalogSkills;

      const filesBySkillId = new Map<string, FileRecord[]>();
      for (const f of Object.values(mergedFiles)) {
        const arr = filesBySkillId.get(f.skillId) ?? [];
        arr.push(f);
        filesBySkillId.set(f.skillId, arr);
      }

      // Refresh Notion main body cache for native / CustomMain=true skills whose lastEditedTime changed
      // OR whose minute-bucket was not yet settled (`settled !== true` while still in overlap delta),
      // closing the same-minute double-web-edit window without steady-state polling overhead!
      const warnings: string[] = [...resolvedExports.warnings];
      const exportSelections = resolvedExports.targets.map((resolved) => ({
        resolved,
        selection: resolveExportSelection({
          allEffectiveSkills: effectiveSkills,
          catalogSkills,
          target: resolved.target,
          bundles: resolved.bundles,
          sourcesById,
        }),
      }));

      const exportSeedIds = new Set<string>();
      for (const { resolved, selection } of exportSelections) {
        if (selection.missingBundles.length > 0) {
          warnings.push(
            `Export target '${resolved.target.dir}' references unknown bundle(s): ${selection.missingBundles.join(", ")}.`,
          );
        }
        if (selection.missingSkills.length > 0) {
          warnings.push(
            `Export target '${resolved.target.dir}' references unknown or disabled skill(s): ${selection.missingSkills.join(", ")}.`,
          );
        }
        // Always materialize every explicitly or declaratively selected export skill (including manual / cross-profile skills)
        for (const sk of selection.selected) exportSeedIds.add(sk.id);
      }

      if (config.prefetch === "all-profiles") {
        for (const sk of catalogSkills) exportSeedIds.add(sk.id);
      } else if (config.prefetch === "discoverable") {
        for (const { selection } of exportSelections) {
          for (const sk of selection.discoverable) exportSeedIds.add(sk.id);
        }
        for (const sk of catalogSkills) {
          if (sk.visibility === "always" || sk.visibility === "discoverable") {
            exportSeedIds.add(sk.id);
          }
        }
      }
      const { closureIds, missingOrDisabled } = computeRequiresClosure(
        exportSeedIds,
        effectiveById,
      );
      const previouslyMaterializedIds = new Set(
        currentCatalog.entries
          .filter((e) => e.libraryId === libraryId && e.materializedPath)
          .map((e) => e.skillId),
      );

      const deltaSkillIds = new Set([...delta.skills.map((s) => s.id), ...rywSkillSet]);
      const skillWarnings = new Map<string, string[]>();
      for (const [sid, badReqs] of missingOrDisabled) {
        const skName = effectiveById.get(sid)?.name ?? sid;
        const w = `Skill '${skName}' has disabled or missing Requires (${badReqs.join(", ")}); skipped without resurrecting.`;
        warnings.push(w);
        skillWarnings.set(sid, [...(skillWarnings.get(sid) ?? []), w]);
      }

      const emitSyncProgress = (msg: string): void => {
        if (process.env.NTN_SKILLS_TEST_ONLY === "1" || process.env.NTN_SKILLS_QUIET === "1") {
          return;
        }
        process.stderr.write(`[ntn-skills] ${msg}\n`);
      };

      // Persist intermediate caches while keeping the previous watermark intact so an interrupted cold sync
      // resumes instantly with 0 duplicate Notion body fetches on the next run.
      const hasExistingLibEntries = currentCatalog.entries.some((e) => e.libraryId === libraryId);
      const buildProvisionalColdEntries = (): CatalogEntry[] => {
        const otherEntries = currentCatalog.entries.filter((e) => e.libraryId !== libraryId);
        const provisional: CatalogEntry[] = catalogSkills.map((sk) => {
          const src = sk.originSourceId ? (sourcesById.get(sk.originSourceId) ?? null) : null;
          return {
            libraryId,
            skillId: sk.id,
            name: sk.name,
            description: sk.description,
            enabled: sk.enabled,
            status: sk.status ?? "active",
            visibility: sk.visibility,
            profiles: [...sk.profiles],
            scenes: [...sk.scenes],
            requiresIds: [...sk.requiresIds],
            originSourceId: src?.id ?? null,
            originSourceName: src?.name ?? null,
            originSourceSlug: src ? normalizeSourceSlug(src.name, src.repoUrl) : null,
            originRepoUrl: src?.repoUrl ?? null,
            originRef: src?.ref ?? null,
            originPinnedCommit: src ? src.pinnedCommit || null : null,
            sourcePath: sk.sourcePath,
            customMain: sk.customMain,
            customDescription: Boolean(sk.customDescription),
            localPatch: sk.localPatch ?? "",
            revision: sk.revision,
            previewHash: sk.previewHash,
            effectiveRev: sha256Hex(`${sk.id}:${sk.revision}:${sk.lastEditedTime}`),
            materializedPath: null,
            warnings: [],
            overlays: [],
            lastEditedTime: sk.lastEditedTime,
          };
        });
        provisional.sort((a, b) => a.name.localeCompare(b.name));
        return [...otherEntries, ...provisional];
      };
      const saveIntermediateCheckpoint = (
        mainCacheSnapshot: LibrarySnapshotState["mainHashCache"],
        fileCacheSnapshot: LibrarySnapshotState["fileBodyCache"],
      ) =>
        isDryRun
          ? Effect.void
          : store
              .writeCatalog({
                version: 2,
                updatedAt: currentCatalog.updatedAt || syncStartIso,
                libraries: {
                  ...currentCatalog.libraries,
                  [libraryId]: {
                    ...workingLibState,
                    watermark: prevLib.watermark,
                    lastSyncedAt: prevLib.lastSyncedAt,
                    mainHashCache: { ...mainCacheSnapshot },
                    fileBodyCache: { ...fileCacheSnapshot },
                  },
                },
                entries: hasExistingLibEntries
                  ? currentCatalog.entries
                  : buildProvisionalColdEntries(),
              })
              .pipe(Effect.catch(() => Effect.void));

      // Use authoritative server coordinates (`options.nowMs` override -> Notion HTTP Date header -> `maxServerMs`)
      // for minute-settlement so a fast/skewed local OS clock never prematurely settles active server minutes!
      const authoritativeServerNowMs = options.nowMs ?? delta.serverNowMs ?? maxServerMs;
      const hasPriorWatermark = Boolean(prevLib.watermark);
      const bodyCheckTasks: Array<{ readonly sk: SkillRecord; readonly settled: boolean }> = [];
      const staleMainCacheIds = new Set<string>();

      for (const cachedSkillId of Object.keys(workingLibState.mainHashCache)) {
        if (!effectiveById.has(cachedSkillId) && !mergedSkills[cachedSkillId]) {
          staleMainCacheIds.add(cachedSkillId);
        }
      }

      for (const sk of effectiveSkills) {
        const cached = workingLibState.mainHashCache[sk.id];
        const inCurrentDelta = deltaSkillIds.has(sk.id);
        const isMinuteSettled =
          maxServerMs - Date.parse(sk.lastEditedTime) >= 120_000 ||
          (authoritativeServerNowMs > 0 &&
            authoritativeServerNowMs - Date.parse(sk.lastEditedTime) >= 120_000);
        const needsSettleRecheck = Boolean(cached && cached.settled !== true && isMinuteSettled);
        const staleOrUnsettled =
          !cached ||
          cached.lastEditedTime !== sk.lastEditedTime ||
          ((inCurrentDelta || isMinuteSettled) && cached.settled !== true);
        const isHotOrDefault =
          closureIds.has(sk.id) ||
          sk.visibility === "always" ||
          previouslyMaterializedIds.has(sk.id);

        const prevSk = prevLib.skills[sk.id];
        const metaUnchanged = Boolean(
          prevSk &&
            prevSk.name === sk.name &&
            prevSk.description === sk.description &&
            prevSk.enabled === sk.enabled &&
            prevSk.visibility === sk.visibility &&
            prevSk.customMain === sk.customMain &&
            prevSk.revision === sk.revision &&
            prevSk.previewHash === sk.previewHash &&
            prevSk.profiles.join("\u0000") === sk.profiles.join("\u0000") &&
            prevSk.scenes.join("\u0000") === sk.scenes.join("\u0000") &&
            prevSk.requiresIds.join("\u0000") === sk.requiresIds.join("\u0000"),
        );
        const suspectedWebEdit = Boolean(
          metaUnchanged &&
            prevSk &&
            (prevSk.lastEditedTime !== sk.lastEditedTime || !isMinuteSettled),
        );

        if (!sk.originSourceId || sk.customMain) {
          const needsBodyCheck =
            staleOrUnsettled &&
            (isHotOrDefault ||
              needsSettleRecheck ||
              rywSkillSet.has(sk.id) ||
              (!isFull && hasPriorWatermark && inCurrentDelta));
          if (needsBodyCheck) {
            bodyCheckTasks.push({ sk, settled: isMinuteSettled });
          }
          continue;
        }

        // Upstream-backed preview skill (originSourceId != null && customMain === false):
        // mainHashCache only exists to detect and track unconsumed web preview edits.
        const previewContractChanged = Boolean(
          prevSk && (prevSk.previewHash !== sk.previewHash || prevSk.customMain !== sk.customMain),
        );
        const cachedTimestampStale = Boolean(cached && cached.lastEditedTime !== sk.lastEditedTime);
        const cachedHadDrift = Boolean(
          cached && sk.previewHash && cached.rawBodySha256 !== sk.previewHash,
        );

        if (!sk.previewHash) {
          if (cached) staleMainCacheIds.add(sk.id);
          continue;
        }

        if (previewContractChanged) {
          // Programmatic update (upstream apply / reset-overlay / reattach) updated Preview Hash or Custom Main:
          // evict stale cached body hash immediately instead of comparing an obsolete body against the new Preview Hash.
          if (cached) staleMainCacheIds.add(sk.id);
          continue;
        }

        const shouldRecheckExistingDrift = Boolean(
          cachedHadDrift && (cachedTimestampStale || isFull),
        );
        const shouldDetectWebEdit = Boolean(
          !isFull && hasPriorWatermark && inCurrentDelta && staleOrUnsettled && suspectedWebEdit,
        );

        if (shouldRecheckExistingDrift || needsSettleRecheck || shouldDetectWebEdit) {
          bodyCheckTasks.push({ sk, settled: isMinuteSettled });
        } else if (cachedTimestampStale) {
          staleMainCacheIds.add(sk.id);
        }
      }

      const mutableMainCache: Record<string, LibrarySnapshotState["mainHashCache"][string]> = {
        ...workingLibState.mainHashCache,
      };
      const mutableFileBodyCache: Record<string, LibrarySnapshotState["fileBodyCache"][string]> = {
        ...workingLibState.fileBodyCache,
      };

      let mainCacheEvicted = false;
      for (const staleId of staleMainCacheIds) {
        if (staleId in mutableMainCache) {
          delete mutableMainCache[staleId];
          mainCacheEvicted = true;
        }
      }
      if (mainCacheEvicted) {
        workingLibState = {
          ...workingLibState,
          mainHashCache: { ...mutableMainCache },
        };
      }

      if (bodyCheckTasks.length > 0) {
        if (bodyCheckTasks.length >= 20) {
          emitSyncProgress(`Fetching ${bodyCheckTasks.length} Notion skill page(s)...`);
        }
        let fetchedBodies = 0;
        yield* Effect.forEach(
          bodyCheckTasks,
          ({ sk, settled }) =>
            Effect.gen(function* () {
              const body = yield* notion.readSkillBody(sk.id, { skipPageMeta: true });
              const rawHash = sha256Hex(body.rawMarkdown);
              mutableMainCache[sk.id] = {
                lastEditedTime: sk.lastEditedTime,
                settled,
                rawBody: body.rawMarkdown,
                rawBodySha256: rawHash,
                upstreamFilesPageId: body.upstreamFilesPageId,
              };
              fetchedBodies++;
              if (fetchedBodies % 30 === 0) {
                if (bodyCheckTasks.length >= 20) {
                  emitSyncProgress(
                    `Fetched ${fetchedBodies}/${bodyCheckTasks.length} Notion skill page(s)...`,
                  );
                }
                yield* saveIntermediateCheckpoint(mutableMainCache, mutableFileBodyCache);
              }
            }),
          { concurrency: 4 },
        );
        workingLibState = {
          ...workingLibState,
          mainHashCache: { ...mutableMainCache },
        };
        yield* saveIntermediateCheckpoint(mutableMainCache, mutableFileBodyCache);
      }

      for (const sk of effectiveSkills) {
        if (sk.localPatch?.trim()) {
          for (const issue of validateLocalPatchSyntax(sk.localPatch)) {
            const msg = `Local Patch syntax issue on '${sk.name}': ${issue.message}`;
            warnings.push(msg);
            skillWarnings.set(sk.id, [...(skillWarnings.get(sk.id) ?? []), msg]);
          }
        }
        if (sk.originSourceId && !sk.customMain && sk.previewHash) {
          const cachedBody = workingLibState.mainHashCache[sk.id];
          if (
            cachedBody &&
            cachedBody.lastEditedTime === sk.lastEditedTime &&
            cachedBody.rawBodySha256 &&
            cachedBody.rawBodySha256 !== sk.previewHash
          ) {
            const msg = `Skill '${sk.name}': 网页预览存在未进入消费的修改（Custom Main=false）；若要丢弃网页误改请执行 'ntn-skills reset-overlay "${sk.name}" SKILL.md'，若要正式接管请执行 'ntn-skills edit "${sk.name}"' 并 'push'（自动勾选 Custom Main=true）。`;
            warnings.push(msg);
            skillWarnings.set(sk.id, [...(skillWarnings.get(sk.id) ?? []), msg]);
          }
        }
      }

      // Resolve upstream head commits for sources missing pinnedCommit (reuse cached 40-hex commit on incremental sync unless full or source changed)
      const deltaSourceIds = new Set([
        ...delta.sources.map((s) => s.id),
        ...(ryw?.sourceIds ?? []).map(normalizeUuid),
      ]);
      const cachedSourceCommits = new Map<string, string>();
      if (!isFull) {
        for (const ce of currentCatalog.entries) {
          if (
            ce.libraryId === libraryId &&
            ce.originSourceId &&
            ce.originPinnedCommit &&
            /^[0-9a-f]{40}$/i.test(ce.originPinnedCommit) &&
            !deltaSourceIds.has(ce.originSourceId)
          ) {
            cachedSourceCommits.set(ce.originSourceId, ce.originPinnedCommit);
          }
        }
      }

      const resolvedCommits = new Map<string, string>();
      const failedSourceHeadErrors = new Map<string, string>();
      const unreachableFileSourceIds = new Set<string>();
      const catalogSkillIds = new Set(catalogSkills.map((s) => s.id));
      for (const src of sourcesById.values()) {
        const probe = yield* Effect.promise(() => inspectLocalFileSourceUrl(src.repoUrl));
        if (probe.isFileUrl && !probe.exists) {
          unreachableFileSourceIds.add(src.id);
        }
      }
      for (const sk of effectiveSkills) {
        if (!sk.originSourceId) continue;
        const src = sourcesById.get(sk.originSourceId);
        if (!src) continue;
        if (unreachableFileSourceIds.has(src.id)) {
          resolvedCommits.set(
            src.id,
            src.pinnedCommit || cachedSourceCommits.get(src.id) || `ref:${src.ref}`,
          );
          continue;
        }
        if (src.pinnedCommit) {
          resolvedCommits.set(src.id, src.pinnedCommit);
        } else if (cachedSourceCommits.has(src.id)) {
          resolvedCommits.set(src.id, cachedSourceCommits.get(src.id)!);
        } else if (!resolvedCommits.has(src.id) && !failedSourceHeadErrors.has(src.id)) {
          const isRelevantToHost = catalogSkillIds.has(sk.id) || closureIds.has(sk.id);
          if (
            isRelevantToHost &&
            (closureIds.has(sk.id) ||
              sk.visibility === "always" ||
              (config.prefetch === "discoverable" && sk.visibility === "discoverable") ||
              config.prefetch === "all-profiles")
          ) {
            const shaOrErr = yield* upstream
              .resolveHeadCommit(src.repoUrl, src.ref)
              .pipe(Effect.result);
            if (shaOrErr._tag === "Success") {
              resolvedCommits.set(src.id, shaOrErr.success);
            } else {
              failedSourceHeadErrors.set(src.id, shaOrErr.failure.message);
              resolvedCommits.set(src.id, `ref:${src.ref}`);
            }
          }
        }
      }

      // Compute deterministic effectiveRev (memoized with cycle guard over Requires)
      const revMemo = new Map<string, string>();
      const visiting = new Set<string>();
      const getEffectiveRevFor = (skillId: string): string => {
        if (revMemo.has(skillId)) return revMemo.get(skillId)!;
        const sk = effectiveById.get(skillId);
        if (!sk || visiting.has(skillId)) return sha256Hex(`missing-or-cycle:${skillId}`);
        visiting.add(skillId);

        const src = sk.originSourceId ? (sourcesById.get(sk.originSourceId) ?? null) : null;
        const commitId = src
          ? (resolvedCommits.get(src.id) ?? (src.pinnedCommit || `ref:${src.ref}`))
          : null;
        const subDigest = src ? extractSubtreeDigestFromRevision(sk.revision) : null;
        const baseIdentity = src ? (subDigest ? `sub:${subDigest}` : commitId) : null;
        const mainIdentity =
          !src || sk.customMain
            ? (workingLibState.mainHashCache[sk.id]?.rawBodySha256 ?? sk.lastEditedTime)
            : `upstream:${baseIdentity}:${sk.sourcePath}`;

        const overlays = normalizeOverlayFiles(filesBySkillId.get(sk.id) ?? []).map((ov) => ({
          path: ov.path,
          status: ov.status === "delete" ? ("delete" as const) : ("override" as const),
          contentIdentity: ov.sha256 || ov.externalUrl || ov.lastEditedTime,
          executable: ov.executable,
        }));

        const reqRevs = sk.requiresIds
          .filter((rid) => effectiveById.has(rid))
          .map((rid) => ({ skillId: rid, effectiveRev: getEffectiveRevFor(rid) }));

        visiting.delete(skillId);
        const rev = computeEffectiveRev({
          originPinnedCommit: baseIdentity,
          sourcePath: sk.sourcePath,
          customMain: sk.customMain,
          name: sk.name,
          description: sk.description,
          ...(sk.localPatch ? { localPatch: sk.localPatch } : {}),
          mainContentIdentity: mainIdentity,
          overlays,
          requiresRevs: reqRevs,
        });
        revMemo.set(skillId, rev);
        return rev;
      };

      const prevEntryById = new Map(
        currentCatalog.entries.filter((e) => e.libraryId === libraryId).map((e) => [e.skillId, e]),
      );

      // Self-heal any previously materialized active skill whose store/<effectiveRev> snapshot on disk is incomplete/broken
      const brokenPrevMaterializedSeedIds = new Set<string>();
      for (const sid of previouslyMaterializedIds) {
        if (closureIds.has(sid)) continue;
        const sk = effectiveById.get(sid);
        const prev = prevEntryById.get(sid);
        if (!sk || !prev?.materializedPath) continue;
        const rev = getEffectiveRevFor(sid);
        if (prev.effectiveRev !== rev) continue;
        const src = sk.originSourceId ? (sourcesById.get(sk.originSourceId) ?? null) : null;
        if (src && (unreachableFileSourceIds.has(src.id) || failedSourceHeadErrors.has(src.id))) {
          continue;
        }
        const verified = yield* store.hasVerifiedStorePackage(
          libraryId,
          sid,
          rev,
          buildSkillStoreExpectation(
            sk,
            normalizeOverlayFiles(filesBySkillId.get(sid) ?? []),
            Boolean(src),
          ),
        );
        if (!verified) {
          brokenPrevMaterializedSeedIds.add(sid);
        }
      }
      if (brokenPrevMaterializedSeedIds.size > 0) {
        const healedClosure = computeRequiresClosure(brokenPrevMaterializedSeedIds, effectiveById);
        for (const hid of healedClosure.closureIds) {
          closureIds.add(hid);
        }
      }

      const materializedPaths = new Map<string, string>();
      const materializedFrontmatterAliases = new Map<string, ReadonlyArray<string>>();
      let materializedCount = 0;
      const plannedMaterializations: string[] = [];
      const closureList = [...closureIds];
      const coldCandidates: string[] = [];
      for (const sid of closureList) {
        const prev = prevEntryById.get(sid);
        const rev = getEffectiveRevFor(sid);
        if (!prev?.materializedPath || prev.effectiveRev !== rev) {
          coldCandidates.push(sid);
          continue;
        }
        const sk = effectiveById.get(sid);
        const src = sk?.originSourceId ? (sourcesById.get(sk.originSourceId) ?? null) : null;
        const ok = sk
          ? yield* store.hasVerifiedStorePackage(
              libraryId,
              sid,
              rev,
              buildSkillStoreExpectation(
                sk,
                normalizeOverlayFiles(filesBySkillId.get(sid) ?? []),
                Boolean(src),
              ),
            )
          : false;
        if (!ok) coldCandidates.push(sid);
      }
      if (!isDryRun && coldCandidates.length >= 5) {
        emitSyncProgress(`Materializing ${coldCandidates.length} updated skill snapshot(s)...`);
      }
      let finishedColdMat = 0;

      yield* Effect.forEach(
        closureList,
        (sid) =>
          Effect.gen(function* () {
            const sk = effectiveById.get(sid)!;
            const src = sk.originSourceId ? (sourcesById.get(sk.originSourceId) ?? null) : null;

            if (src && unreachableFileSourceIds.has(src.id)) {
              const revCandidate = getEffectiveRevFor(sid);
              const alreadyInStore = yield* store.hasVerifiedStorePackage(
                libraryId,
                sid,
                revCandidate,
                { requireSkillMd: true },
              );
              if (alreadyInStore) {
                const expectedDir = store.getStoreSkillDir(libraryId, sid, revCandidate);
                const real = yield* Effect.tryPromise(() =>
                  fsp.realpath(expectedDir).catch(() => expectedDir),
                ).pipe(Effect.catch(() => Effect.succeed(expectedDir)));
                materializedPaths.set(sid, real);
                return;
              }
              const fallbackPath = prevEntryById.get(sid)?.materializedPath;
              if (fallbackPath) {
                const exists = yield* Effect.tryPromise(() =>
                  fsp
                    .stat(fallbackPath)
                    .then((s) => s.isDirectory())
                    .catch(() => false),
                ).pipe(Effect.catch(() => Effect.succeed(false)));
                if (exists) materializedPaths.set(sid, fallbackPath);
              }
              return;
            }

            if (src && failedSourceHeadErrors.has(src.id)) {
              const errText = failedSourceHeadErrors.get(src.id)!;
              const warnMsg = `Skill '${sk.name}' skipped materialization due to unreachable upstream '${src.name}': ${errText}`;
              warnings.push(warnMsg);
              skillWarnings.set(sid, [...(skillWarnings.get(sid) ?? []), warnMsg]);
              const fallbackPath = prevEntryById.get(sid)?.materializedPath;
              if (fallbackPath) {
                const exists = yield* Effect.tryPromise(() =>
                  fsp
                    .stat(fallbackPath)
                    .then((s) => s.isDirectory())
                    .catch(() => false),
                ).pipe(Effect.catch(() => Effect.succeed(false)));
                if (exists) materializedPaths.set(sid, fallbackPath);
              }
              return;
            }

            if (
              src &&
              !src.pinnedCommit &&
              (resolvedCommits.get(src.id) ?? "").startsWith("ref:")
            ) {
              const headRes = yield* upstream
                .resolveHeadCommit(src.repoUrl, src.ref)
                .pipe(Effect.result);
              if (headRes._tag === "Failure") {
                const warnMsg = `Skill '${sk.name}' skipped materialization due to unreachable upstream '${src.name}': ${headRes.failure.message}`;
                warnings.push(warnMsg);
                skillWarnings.set(sid, [...(skillWarnings.get(sid) ?? []), warnMsg]);
                return;
              }
              resolvedCommits.set(src.id, headRes.success);
              revMemo.delete(sid);
            }

            const rev = getEffectiveRevFor(sid);
            const reqPathsForMat: Record<string, string> = {};
            for (const reqId of sk.requiresIds) {
              const reqSkill = effectiveById.get(reqId);
              if (!reqSkill) continue;
              const reqSlug = normalizeSkillSlug(reqSkill.name) || reqSkill.name.trim();
              reqPathsForMat[reqSlug] = store.getStoreSkillDir(
                libraryId,
                reqId,
                getEffectiveRevFor(reqId),
              );
            }
            if (isDryRun) {
              const alreadyReady = yield* store.hasVerifiedStorePackage(
                libraryId,
                sid,
                rev,
                buildSkillStoreExpectation(
                  sk,
                  normalizeOverlayFiles(filesBySkillId.get(sid) ?? []),
                  Boolean(src),
                ),
              );
              const expectedDir = store.getStoreSkillDir(libraryId, sid, rev);
              if (alreadyReady) {
                const real = yield* Effect.tryPromise(() =>
                  fsp.realpath(expectedDir).catch(() => expectedDir),
                ).pipe(Effect.catch(() => Effect.succeed(expectedDir)));
                materializedPaths.set(sid, real);
              } else {
                plannedMaterializations.push(sk.name);
                materializedPaths.set(sid, expectedDir);
              }
              return;
            }

            const matRes = yield* materializeOneSkill({
              libraryId,
              libState: workingLibState,
              skill: sk,
              source: src
                ? {
                    ...src,
                    pinnedCommit: src.pinnedCommit || (resolvedCommits.get(src.id) ?? ""),
                  }
                : null,
              overlayFiles: filesBySkillId.get(sid) ?? [],
              effectiveRev: rev,
              requiresPaths: reqPathsForMat,
            }).pipe(
              Effect.map((ok) => ({ ok: true as const, value: ok })),
              Effect.catchTag("UpstreamError", (err) =>
                Effect.succeed({ ok: false as const, err }),
              ),
            );

            if (!matRes.ok) {
              const warnMsg = `Skill '${sk.name}' skipped materialization due to upstream fetch error: ${matRes.err.message}`;
              warnings.push(warnMsg);
              skillWarnings.set(sid, [...(skillWarnings.get(sid) ?? []), warnMsg]);
              const fallbackPath = prevEntryById.get(sid)?.materializedPath;
              if (fallbackPath) {
                const exists = yield* Effect.tryPromise(() =>
                  fsp
                    .stat(fallbackPath)
                    .then((s) => s.isDirectory())
                    .catch(() => false),
                ).pipe(Effect.catch(() => Effect.succeed(false)));
                if (exists) materializedPaths.set(sid, fallbackPath);
              }
              return;
            }

            const mat = matRes.value;
            if (mat.hotHit) {
              const prevWarns = (prevEntryById.get(sid)?.warnings ?? []).filter((w) =>
                w.startsWith("Local Patch no-match"),
              );
              if (prevWarns.length > 0) {
                warnings.push(...prevWarns);
                skillWarnings.set(sid, [...(skillWarnings.get(sid) ?? []), ...prevWarns]);
              }
            } else {
              for (const issue of mat.patchIssues) {
                if (issue.kind === "no_match") {
                  const msg = `Local Patch no-match on '${sk.name}': ${issue.message}`;
                  warnings.push(msg);
                  skillWarnings.set(sid, [...(skillWarnings.get(sid) ?? []), msg]);
                }
              }
            }
            const mEntry = mat.updatedLibState.mainHashCache[sid];
            if (mEntry) mutableMainCache[sid] = mEntry;
            for (const ov of filesBySkillId.get(sid) ?? []) {
              const fEntry = mat.updatedLibState.fileBodyCache[ov.id];
              if (fEntry) mutableFileBodyCache[ov.id] = fEntry;
            }
            materializedPaths.set(sid, mat.storeDir);
            if (mat.frontmatterAliases.length > 0) {
              materializedFrontmatterAliases.set(sid, mat.frontmatterAliases);
            }
            materializedCount++;
            if (!mat.hotHit) {
              finishedColdMat++;
              if (finishedColdMat % 25 === 0) {
                if (coldCandidates.length >= 5) {
                  emitSyncProgress(
                    `Materialized ${finishedColdMat}/${coldCandidates.length} updated skill snapshot(s)...`,
                  );
                }
                yield* saveIntermediateCheckpoint(mutableMainCache, mutableFileBodyCache);
              }
            }
          }),
        { concurrency: 4 },
      );

      workingLibState = {
        ...workingLibState,
        mainHashCache: { ...mutableMainCache },
        fileBodyCache: { ...mutableFileBodyCache },
      };
      const disambiguatedSourceSlugs = new Map<string, string>();
      for (const [sid, slug] of Object.entries(workingLibState.sources)) {
        const resolved = resolveEntrySourceInfo(
          {
            originSourceId: sid,
            originSourceName: slug.name,
            originSourceSlug: null,
            originRepoUrl: slug.repoUrl,
          },
          sourcesById,
        ).sourceSlug;
        if (resolved) disambiguatedSourceSlugs.set(sid, resolved);
      }

      const activeCanonicalSlugs = new Set(
        effectiveSkills.map((s) => normalizeSkillSlug(s.name) || s.name.toLowerCase()),
      );
      const tombstoneAliasesByTargetId = new Map<string, string[]>();
      for (const cand of Object.values(workingLibState.skills)) {
        if (isSkillAndSourceEnabled(cand, sourcesById)) continue;
        const sup = parseSupersededByTarget(cand.description);
        if (!sup) continue;
        const parsedSup = splitScopedSkillTarget(sup);
        if (parsedSup.invalid || !parsedSup.skillName) continue;
        const supSlug =
          normalizeSkillSlug(parsedSup.skillName) || parsedSup.skillName.toLowerCase();
        const matches = effectiveSkills.filter((act) => {
          if (
            act.name.toLowerCase() !== parsedSup.skillName.toLowerCase() &&
            normalizeSkillSlug(act.name) !== supSlug
          ) {
            return false;
          }
          if (!parsedSup.scopedSource) return true;
          const actSrc = act.originSourceId ? sourcesById.get(act.originSourceId) : undefined;
          return matchesSourceFilter(
            {
              originSourceId: act.originSourceId,
              originSourceName: actSrc?.name ?? null,
              originSourceSlug: actSrc ? (disambiguatedSourceSlugs.get(actSrc.id) ?? null) : null,
              originRepoUrl: actSrc?.repoUrl ?? null,
            },
            parsedSup.scopedSource,
            sourcesById,
          );
        });
        if (matches.length === 1) {
          const oldSlug = normalizeSkillSlug(cand.name) || cand.name.toLowerCase();
          if (oldSlug && isValidSkillSlug(oldSlug) && !activeCanonicalSlugs.has(oldSlug)) {
            const arr = tombstoneAliasesByTargetId.get(matches[0]!.id) ?? [];
            if (!arr.includes(oldSlug)) arr.push(oldSlug);
            tombstoneAliasesByTargetId.set(matches[0]!.id, arr);
          }
        }
      }

      const buildCatalogEntryForSkill = (sk: SkillRecord) =>
        Effect.gen(function* () {
          const src = sk.originSourceId ? (sourcesById.get(sk.originSourceId) ?? null) : null;
          const rev = getEffectiveRevFor(sk.id);
          const prevEntry = prevEntryById.get(sk.id);
          let matPath = materializedPaths.get(sk.id) ?? null;
          if (!matPath) {
            if (prevEntry?.effectiveRev === rev && prevEntry.materializedPath) {
              const ok = yield* store.hasVerifiedStorePackage(
                libraryId,
                sk.id,
                rev,
                buildSkillStoreExpectation(
                  sk,
                  normalizeOverlayFiles(filesBySkillId.get(sk.id) ?? []),
                  Boolean(src),
                ),
              );
              if (ok) matPath = prevEntry.materializedPath;
            }
          }
          const canonicalSlug = normalizeSkillSlug(sk.name) || sk.name.toLowerCase();
          const directAliases = collectSkillRecordDirectAliases(
            sk,
            workingLibState.mainHashCache[sk.id]?.rawBody,
          );
          const fmAliases =
            materializedFrontmatterAliases.get(sk.id) ??
            (matPath
              ? yield* Effect.tryPromise(() =>
                  fsp.readFile(nodePath.join(matPath!, "SKILL.md"), "utf8"),
                ).pipe(
                  Effect.map((md) => parseSkillFrontmatter(md).aliases ?? []),
                  Effect.catch(() => Effect.succeed([] as ReadonlyArray<string>)),
                )
              : prevEntry?.effectiveRev === rev
                ? (prevEntry.aliases ?? [])
                : src &&
                    !sk.customMain &&
                    (rywSkillSet.has(sk.id) || (prevEntry?.aliases?.length ?? 0) > 0) &&
                    !unreachableFileSourceIds.has(src.id) &&
                    !failedSourceHeadErrors.has(src.id)
                  ? yield* Effect.gen(function* () {
                      const sha =
                        src.pinnedCommit ||
                        (!(resolvedCommits.get(src.id) ?? "").startsWith("ref:")
                          ? (resolvedCommits.get(src.id) ?? "")
                          : "") ||
                        (yield* upstream.resolveHeadCommit(src.repoUrl, src.ref));
                      const subFiles = yield* upstream.fetchSubtree({
                        repoUrl: src.repoUrl,
                        commitSha: sha,
                        sourcePath: sk.sourcePath || ".",
                      });
                      const mainFile = subFiles.find((f) => f.path === "SKILL.md");
                      return mainFile
                        ? (parseSkillFrontmatter(new TextDecoder().decode(mainFile.bytes))
                            .aliases ?? [])
                        : ([] as ReadonlyArray<string>);
                    }).pipe(Effect.catch(() => Effect.succeed([] as ReadonlyArray<string>)))
                  : []);
          const mergedAliases = [
            ...new Set([
              ...directAliases,
              ...fmAliases,
              ...(tombstoneAliasesByTargetId.get(sk.id) ?? []),
            ]),
          ].filter((a) => a && a !== canonicalSlug && isValidSkillSlug(a));

          return {
            libraryId,
            skillId: sk.id,
            name: sk.name,
            description: sk.description,
            enabled: sk.enabled,
            status: sk.status ?? "active",
            ...(mergedAliases.length > 0 ? { aliases: mergedAliases } : {}),
            visibility: sk.visibility,
            profiles: [...sk.profiles],
            scenes: [...sk.scenes],
            requiresIds: [...sk.requiresIds],
            originSourceId: src?.id ?? null,
            originSourceName: src?.name ?? null,
            originSourceSlug: src
              ? (disambiguatedSourceSlugs.get(src.id) ?? normalizeSourceSlug(src.name, src.repoUrl))
              : null,
            originRepoUrl: src?.repoUrl ?? null,
            originRef: src?.ref ?? null,
            originPinnedCommit: src
              ? src.pinnedCommit || (resolvedCommits.get(src.id) ?? null)
              : null,
            sourcePath: sk.sourcePath,
            customMain: sk.customMain,
            customDescription: Boolean(sk.customDescription),
            localPatch: sk.localPatch ?? "",
            revision: sk.revision,
            previewHash: sk.previewHash,
            effectiveRev: rev,
            materializedPath: matPath,
            ...(matPath
              ? yield* Effect.promise(() =>
                  collectSkillPacketInventory(matPath, sk.name)
                    .then((inv) => ({
                      fileCount: inv.packetFiles.length,
                      scriptCount: inv.entrypointResolution.candidates.length,
                    }))
                    .catch(() => ({})),
                )
              : {}),
            warnings: skillWarnings.get(sk.id) ?? [],
            overlays: normalizeOverlayFiles(filesBySkillId.get(sk.id) ?? []).map((ov) => ({
              id: ov.id,
              path: ov.path,
              status: ov.status === "delete" ? ("delete" as const) : ("override" as const),
              externalUrl: ov.externalUrl,
              sha256: ov.sha256,
              executable: ov.executable,
              lastEditedTime: ov.lastEditedTime,
            })),
            lastEditedTime: sk.lastEditedTime,
          } satisfies CatalogEntry;
        });

      const nextLibEntries: CatalogEntry[] = [];
      for (const sk of catalogSkills) {
        nextLibEntries.push(yield* buildCatalogEntryForSkill(sk));
      }
      nextLibEntries.sort((a, b) => a.name.localeCompare(b.name));

      // Publish configured exports (attribute-filtered targets and explicit whitelist/spec targets)
      const entryMapById = new Map(nextLibEntries.map((e) => [e.skillId, e]));
      const exportEntryMapById = new Map(entryMapById);
      for (const { selection } of exportSelections) {
        for (const sk of selection.selected) {
          if (!exportEntryMapById.has(sk.id)) {
            exportEntryMapById.set(sk.id, yield* buildCatalogEntryForSkill(sk));
          }
        }
      }

      const protectedDirs = new Set<string>();
      for (const e of exportEntryMapById.values()) {
        if (e.materializedPath) protectedDirs.add(e.materializedPath);
      }

      const manifestExports: Array<{
        dir: string;
        mode: ExportMode;
        writable?: boolean;
        routerSkill: string | null;
      }> = [];
      const preparedExports: Array<{
        readonly target: ExportTarget;
        readonly finalExportEntries: ReadonlyArray<CatalogEntry>;
        readonly routerSkill: string | null;
      }> = [];

      const cliCommand = yield* Effect.promise(() =>
        resolveLocalCliCommandHint(store.paths.homeDir),
      );
      const otherLibEntries = currentCatalog.entries.filter((e) => e.libraryId !== libraryId);
      const plannedCatalogEntries = [...otherLibEntries, ...nextLibEntries];
      const hostConflictingSlugs = computeConflictingActiveSlugs({
        entries: plannedCatalogEntries,
      });
      const byNameEligibleIds = new Set(
        plannedCatalogEntries
          .filter((e) => e.enabled && !e.skillId.startsWith("_router-"))
          .map((e) => e.skillId),
      );
      for (const { resolved, selection } of exportSelections) {
        const exp = resolved.target;
        const selectedEntries = selection.selected
          .map((s) => exportEntryMapById.get(s.id))
          .filter((e): e is CatalogEntry => Boolean(e?.materializedPath));

        const directNameSet = new Set(selectedEntries.map((e) => e.name.toLowerCase()));
        const directSkillIdSet = new Set(selectedEntries.map((e) => e.skillId));
        const discoverableEntries = selection.discoverable
          .map((s) => exportEntryMapById.get(s.id))
          .filter((e): e is CatalogEntry => Boolean(e) && !directSkillIdSet.has(e!.skillId));

        let routerEntry: CatalogEntry | null = null;
        const routerName = (exp.router?.name ?? "skill-catalog").trim() || "skill-catalog";
        if (
          selection.resolvedRouterEnabled &&
          discoverableEntries.length > 0 &&
          !directNameSet.has(routerName.toLowerCase())
        ) {
          const synth = synthesizeSkillCatalogPackage({
            routerName,
            discoverableEntries,
            allEntriesById: exportEntryMapById,
            conflictingSlugs: hostConflictingSlugs,
            byNameEligibleIds,
            byNameRoot: store.paths.byNameRoot,
            bySourceRoot: store.paths.bySourceRoot,
            cliCommand,
          });
          const routerSkillId = `_router-${routerName}`;
          const routerStoreDir = isDryRun
            ? store.getStoreSkillDir(libraryId, routerSkillId, synth.effectiveRev)
            : yield* store.publishImmutablePackage({
                libraryId,
                skillId: routerSkillId,
                effectiveRev: synth.effectiveRev,
                files: synth.files,
              });
          protectedDirs.add(routerStoreDir);
          routerEntry = {
            libraryId,
            skillId: routerSkillId,
            name: routerName,
            description: `Auto-generated local catalog of ${discoverableEntries.length} discoverable skills`,
            enabled: true,
            visibility: "always",
            profiles: exp.profiles ? [...exp.profiles] : ["default"],
            scenes: [],
            requiresIds: [],
            originSourceId: null,
            originSourceName: null,
            originSourceSlug: null,
            originRepoUrl: null,
            originRef: null,
            originPinnedCommit: null,
            sourcePath: "",
            customMain: false,
            revision: synth.effectiveRev.slice(0, 12),
            previewHash: "",
            effectiveRev: synth.effectiveRev,
            materializedPath: routerStoreDir,
            warnings: [],
            overlays: [],
            lastEditedTime: syncStartIso,
          };
        }

        const finalExportEntries = routerEntry
          ? [...selectedEntries, routerEntry]
          : selectedEntries;
        preparedExports.push({
          target: exp,
          finalExportEntries,
          routerSkill: routerEntry ? routerName : null,
        });
        manifestExports.push({
          dir: exp.dir,
          mode: exp.mode,
          ...(exp.writable ? { writable: true } : {}),
          routerSkill: routerEntry ? routerName : null,
        });
      }

      // Commit core local state (manifest.json, catalog.json, by-name/) BEFORE publishing export targets
      // so MCP skill_find/skill_load and Pi $skill stay fresh even if an export directory has conflicts or I/O errors!
      const manifestDoc: SkillManifestDocument = {
        schemaVersion: 2,
        generatedAt: syncStartIso,
        libraryId,
        counts: {
          total: nextLibEntries.length,
          always: nextLibEntries.filter((e) => e.visibility === "always").length,
          discoverable: nextLibEntries.filter((e) => e.visibility === "discoverable").length,
          manual: nextLibEntries.filter((e) => e.visibility === "manual").length,
        },
        exports: manifestExports,
        skills: nextLibEntries.map((e) => ({
          id: e.skillId,
          name: e.name,
          description: e.description,
          visibility: e.visibility,
          scenes: e.scenes,
          profiles: e.profiles,
          requires: e.requiresIds
            .map((rid) => entryMapById.get(rid)?.name)
            .filter((n): n is string => Boolean(n)),
          effectiveRev: e.effectiveRev,
          materializedPath: e.materializedPath,
          originSourceName: e.originSourceName ?? null,
          originSourceSlug: e.originSourceSlug ?? null,
          originRepoUrl: e.originRepoUrl,
          originCommit: e.originPinnedCommit,
          sourcePath: e.sourcePath,
        })),
      };

      for (const e of otherLibEntries) {
        if (e.materializedPath) protectedDirs.add(e.materializedPath);
      }
      const nextCatalog: CatalogDocument = {
        version: 2,
        updatedAt: syncStartIso,
        libraries: {
          ...currentCatalog.libraries,
          [libraryId]: workingLibState,
        },
        entries: plannedCatalogEntries,
      };

      if (!isDryRun) {
        yield* Effect.tryPromise({
          try: () => atomicWriteJson(store.paths.manifestPath, manifestDoc),
          catch: (err) =>
            new StoreError({
              path: store.paths.manifestPath,
              message: `Failed writing manifest.json: ${String(err)}`,
            }),
        });
        yield* Effect.tryPromise({
          try: () =>
            reconcileByNameDirectory({
              byNameRoot: store.paths.byNameRoot,
              entries: nextCatalog.entries,
              libraries: nextCatalog.libraries,
              defaultLibraryId: normalizeUuid(config.default_library),
            }),
          catch: (err) =>
            new StoreError({
              path: store.paths.byNameRoot,
              message: `Failed reconciling by-name links: ${String(err)}`,
            }),
        });
        const retainedBySourceDirs = yield* Effect.tryPromise({
          try: () =>
            reconcileBySourceDirectory({
              bySourceRoot: store.paths.bySourceRoot,
              storeRoot: store.paths.storeRoot,
              entries: nextCatalog.entries,
              libraries: nextCatalog.libraries,
              defaultLibraryId: normalizeUuid(config.default_library),
            }),
          catch: (err) =>
            new StoreError({
              path: store.paths.bySourceRoot,
              message: `Failed reconciling by-source links: ${String(err)}`,
            }),
        });
        for (const p of retainedBySourceDirs) protectedDirs.add(p);
        yield* store.writeCatalog(nextCatalog);
      }

      // Publish (or plan in dryRun) each configured export target with per-entry conflict isolation and target-level fault isolation
      let tamedForeignItems: ReadonlyArray<ForeignTamedItem> = [];
      if (config.foreign_tame && config.foreign_tame.length > 0) {
        const tameRes = yield* Effect.tryPromise({
          try: () =>
            applyForeignTameRules({
              rules: config.foreign_tame!,
              exportTargets: allExportTargets,
              ...(config.extra_audit_dirs ? { extraAuditDirs: config.extra_audit_dirs } : {}),
              ...(config.auto_audit_host_dirs !== undefined
                ? { autoAuditHostDirs: config.auto_audit_host_dirs }
                : {}),
              storePaths: store.paths,
              readonlyDirs: readonlyUpstreamDirs,
              dryRun: isDryRun,
            }),
          catch: (err) =>
            err instanceof ConflictError
              ? err
              : new StoreError({ message: `foreign_tame failed: ${String(err)}` }),
        });
        tamedForeignItems = tameRes.items;
        warnings.push(...tameRes.warnings);
      }

      let exportedCount = 0;
      let allExportsScanned = !resolvedExports.hasIncludeErrors;
      const plannedExports: PlannedExportTargetReport[] = [];
      const libraryGovernedSlugs = new Set<string>();
      for (const sk of effectiveSkills) {
        const sl = normalizeSkillSlug(sk.name) || sk.name.trim().toLowerCase();
        if (sl) libraryGovernedSlugs.add(sl);
      }
      for (const { target: exp, finalExportEntries, routerSkill } of preparedExports) {
        const targetSupersededBundled =
          exp.skills && exp.skills.length > 0 ? undefined : libraryGovernedSlugs;
        if (isDryRun) {
          const planRes = yield* planExportTarget({
            target: exp,
            selectedEntries: finalExportEntries,
            storeRoot: store.paths.storeRoot,
            onConflict: "skip",
            routerSkill,
            ...(options.forceExports ? { force: true } : {}),
            ...(targetSupersededBundled ? { supersededBundledSlugs: targetSupersededBundled } : {}),
          }).pipe(Effect.result);

          if (planRes._tag === "Failure") {
            allExportsScanned = false;
            const err = planRes.failure;
            const errMsg =
              err && typeof err === "object" && "message" in err
                ? String(err.message)
                : String(err);
            warnings.push(`Export target '${exp.dir}' failed and was isolated: ${errMsg}`);
            continue;
          }
          const plan = planRes.success;
          plannedExports.push(plan);
          if (plan.warnings.length > 0) warnings.push(...plan.warnings);
          continue;
        }

        const pubResult = yield* publishExportTarget({
          target: exp,
          selectedEntries: finalExportEntries,
          storeRoot: store.paths.storeRoot,
          onConflict: "skip",
          ...(options.forceExports ? { force: true } : {}),
          ...(options.deferExportPaths ? { deferExportPaths: options.deferExportPaths } : {}),
          ...(targetSupersededBundled ? { supersededBundledSlugs: targetSupersededBundled } : {}),
        }).pipe(Effect.result);

        if (pubResult._tag === "Failure") {
          if (
            pubResult.failure._tag === "ConflictError" &&
            pubResult.failure.kind === "production_guard"
          ) {
            return yield* Effect.fail(pubResult.failure);
          }
          allExportsScanned = false;
          const err = pubResult.failure;
          const errMsg =
            err && typeof err === "object" && "message" in err ? String(err.message) : String(err);
          warnings.push(`Export target '${exp.dir}' failed and was isolated: ${errMsg}`);
          continue;
        }

        const pub = pubResult.success;
        exportedCount += pub.exportedDirs.length;
        for (const p of pub.activeStoreTargets) protectedDirs.add(p);
        if (pub.warnings.length > 0) warnings.push(...pub.warnings);
      }

      const activeRepoCommits: Array<{ repoUrl: string; commitSha: string }> = [];
      for (const libSnapshot of Object.values(nextCatalog.libraries)) {
        for (const src of Object.values(libSnapshot.sources)) {
          if (src.enabled && src.repoUrl) {
            activeRepoCommits.push(
              ...expandActiveRepoCommitVariants(src.repoUrl, src.pinnedCommit || ""),
            );
          }
        }
      }
      for (const ce of nextCatalog.entries) {
        if (ce.originRepoUrl && ce.originPinnedCommit) {
          activeRepoCommits.push(
            ...expandActiveRepoCommitVariants(ce.originRepoUrl, ce.originPinnedCommit),
          );
        }
      }

      if (allExportsScanned) {
        const extraRoots = yield* Effect.tryPromise(() =>
          collectStoreReachabilityRoots({
            store,
            config,
            catalog: nextCatalog,
            exportTargets: allExportTargets,
            hasIncludeExportErrors: Boolean(resolvedExports.hasIncludeErrors),
          }),
        ).pipe(Effect.catch(() => Effect.succeed(null)));
        if (!extraRoots || extraRoots.incompleteRootScanReasons.length > 0) {
          allExportsScanned = false;
        } else {
          for (const p of extraRoots.protectedStoreDirs) {
            protectedDirs.add(p);
          }
        }
      }

      const pruned = allExportsScanned
        ? yield* store.pruneStore({
            protectedDirs,
            activeRepoCommits,
            ...(options.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
            dryRun: isDryRun,
          })
        : [];
      if (!allExportsScanned) {
        warnings.push(
          "Skipped store GC pruning during this sync because one or more export targets failed to scan.",
        );
      }

      // Compute pulled diff against previous local catalog snapshot for this library
      const nextEntryById = new Map(nextLibEntries.map((e) => [e.skillId, e]));
      const addedNames: string[] = [];
      const updatedNames: string[] = [];
      const removedNames: string[] = [];

      for (const nextE of nextLibEntries) {
        const prevE = prevEntryById.get(nextE.skillId);
        if (!prevE) {
          addedNames.push(nextE.name);
        } else if (
          prevE.effectiveRev !== nextE.effectiveRev ||
          (prevE.status ?? "active") !== (nextE.status ?? "active") ||
          (prevE.aliases ?? []).join("\u0000") !== (nextE.aliases ?? []).join("\u0000") ||
          prevE.visibility !== nextE.visibility ||
          prevE.name !== nextE.name ||
          prevE.description !== nextE.description ||
          prevE.scenes.join("\u0000") !== nextE.scenes.join("\u0000") ||
          prevE.profiles.join("\u0000") !== nextE.profiles.join("\u0000")
        ) {
          updatedNames.push(nextE.name);
        }
      }
      for (const [oldId, prevE] of prevEntryById) {
        if (!nextEntryById.has(oldId)) {
          removedNames.push(prevE.name);
        }
      }

      const localPending = yield* Effect.tryPromise(() =>
        inspectLocalPendingState({
          libraryId,
          workRoot: store.paths.workRoot,
          storeRoot: store.paths.storeRoot,
          exports: allExportTargets,
          sources: workingLibState.sources,
          skills: workingLibState.skills,
          ...(config.profiles ? { hostProfiles: config.profiles } : {}),
          ...(config.bundles ? { bundles: config.bundles } : {}),
          targetBundlesByDir: syncTargetBundlesByDir,
          ...(config.export_ignore ? { exportIgnore: config.export_ignore } : {}),
          ...(config.extra_audit_dirs ? { extraAuditDirs: config.extra_audit_dirs } : {}),
          ...(config.auto_audit_host_dirs !== undefined
            ? { autoAuditHostDirs: config.auto_audit_host_dirs }
            : {}),
          ...(options.deferExportPaths ? { deferExportPaths: options.deferExportPaths } : {}),
        }),
      ).pipe(Effect.catch(() => Effect.succeed(makeEmptyLocalPendingSummary())));
      for (const sh of localPending.shadowingExportDirs) {
        if (!warnings.includes(sh.warningMessage)) {
          warnings.push(sh.warningMessage);
        }
      }

      return {
        libraryId,
        ...(isDryRun ? { dryRun: true } : {}),
        coalesced: false,
        full: isFull,
        catalogCount: nextLibEntries.length,
        visibilityCounts: {
          always: manifestDoc.counts.always,
          discoverable: manifestDoc.counts.discoverable,
          manual: manifestDoc.counts.manual,
        },
        materializedCount: isDryRun ? 0 : materializedCount,
        exportedCount: isDryRun ? 0 : exportedCount,
        prunedCount: isDryRun ? 0 : pruned.length,
        ...(isDryRun
          ? {
              plannedMaterializations: [...new Set(plannedMaterializations)].sort(),
              plannedPrunes: pruned,
              plannedExports,
            }
          : {}),
        ...(tamedForeignItems.length > 0 ? { tamedForeign: tamedForeignItems } : {}),
        pulled: {
          added: addedNames.sort(),
          updated: updatedNames.sort(),
          removed: removedNames.sort(),
        },
        localPending,
        warnings,
      };
    });

    if (isDryRun) {
      return yield* runSync;
    }
    if (options.coalesceOnLockContention && !options.full) {
      const tryLockRes = yield* store.tryWithLibrarySyncLock(
        libraryId,
        runSync,
        options.coalesceLockWaitMs ?? 750,
      );
      if (tryLockRes.acquired) {
        return tryLockRes.value;
      }
      const snapshotCatalog = yield* store.readCatalog();
      const snapLib: LibrarySnapshotState = snapshotCatalog.libraries[libraryId] ?? {
        watermark: null,
        lastSyncedAt: null,
        sources: {},
        skills: {},
        files: {},
        mainHashCache: {},
        fileBodyCache: {},
      };
      const resolvedExports = yield* resolveConfiguredExports(config, store.paths.configPath);
      const allExportTargets = resolvedExports.targets.map((r) => r.target);
      const syncTargetBundlesByDir = new Map(
        resolvedExports.targets.map((r) => [resolveHomePath(r.target.dir), r.bundles]),
      );
      const coalescedWarnings: string[] = [...resolvedExports.warnings];
      const libEntries = snapshotCatalog.entries.filter((e) => e.libraryId === libraryId);
      const pending = yield* Effect.tryPromise(() =>
        inspectLocalPendingState({
          libraryId,
          workRoot: store.paths.workRoot,
          storeRoot: store.paths.storeRoot,
          exports: allExportTargets,
          sources: snapLib.sources,
          skills: snapLib.skills,
          ...(config.profiles ? { hostProfiles: config.profiles } : {}),
          ...(config.bundles ? { bundles: config.bundles } : {}),
          targetBundlesByDir: syncTargetBundlesByDir,
          ...(config.export_ignore ? { exportIgnore: config.export_ignore } : {}),
          ...(config.extra_audit_dirs ? { extraAuditDirs: config.extra_audit_dirs } : {}),
          ...(config.auto_audit_host_dirs !== undefined
            ? { autoAuditHostDirs: config.auto_audit_host_dirs }
            : {}),
        }),
      ).pipe(Effect.catch(() => Effect.succeed(makeEmptyLocalPendingSummary())));
      for (const sh of pending.shadowingExportDirs) {
        if (!coalescedWarnings.includes(sh.warningMessage)) {
          coalescedWarnings.push(sh.warningMessage);
        }
      }
      return {
        libraryId,
        coalesced: true,
        full: false,
        catalogCount: libEntries.length,
        visibilityCounts: {
          always: libEntries.filter((e) => e.visibility === "always").length,
          discoverable: libEntries.filter((e) => e.visibility === "discoverable").length,
          manual: libEntries.filter((e) => e.visibility === "manual").length,
        },
        materializedCount: 0,
        exportedCount: 0,
        prunedCount: 0,
        pulled: { added: [], updated: [], removed: [] },
        localPending: pending,
        warnings: coalescedWarnings,
      };
    }
    return yield* store.withLibrarySyncLock(libraryId, runSync, options.lockTimeoutMs);
  });
}

const SEARCH_STOP_WORDS = new Set([
  "a",
  "an",
  "the",
  "to",
  "for",
  "of",
  "in",
  "on",
  "at",
  "by",
  "with",
  "from",
  "and",
  "or",
  "is",
  "are",
  "be",
  "as",
  "use",
  "when",
  "how",
  "our",
  "my",
  "new",
  "skill",
  "skills",
]);

function tokenizeMultiWordQuery(q: string): string[] {
  if (!/\s/.test(q)) return [];
  const parts = q
    .toLowerCase()
    .split(/[^a-z0-9\u4e00-\u9fff-]+/i)
    .map((t) => t.replace(/^-+|-+$/g, "").trim())
    .filter((t) => t.length >= 2 && !SEARCH_STOP_WORDS.has(t));
  return [...new Set(parts)];
}

function scoreCatalogEntryForQuery(
  e: CatalogEntry,
  q: string,
  qSlug: string,
  tokens: string[],
): number {
  const nameLower = e.name.toLowerCase();
  const nameSlug = normalizeSkillSlug(e.name);
  const descLower = e.description.toLowerCase();
  const scenesLower = e.scenes.map((s) => s.toLowerCase());
  const srcInfo = resolveEntrySourceInfo(e);
  const srcNameLower = (srcInfo.sourceName ?? "").toLowerCase();
  const srcSlug = srcInfo.sourceSlug ?? "";

  let score = 0;
  let fullHit = false;
  const entryAliases = e.aliases ?? [];
  if (nameLower === q || (qSlug.length > 0 && nameSlug === qSlug)) {
    score += 1000;
    fullHit = true;
  } else if (
    entryAliases.some(
      (a) => a.toLowerCase() === q || (qSlug.length > 0 && normalizeSkillSlug(a) === qSlug),
    )
  ) {
    score += 900;
    fullHit = true;
  } else if (nameLower.includes(q) || (qSlug.length >= 3 && nameSlug.includes(qSlug))) {
    score += 350;
    fullHit = true;
  } else if (
    entryAliases.some(
      (a) => a.toLowerCase().includes(q) || (qSlug.length >= 3 && a.includes(qSlug)),
    )
  ) {
    score += 300;
    fullHit = true;
  }
  if (
    (srcSlug && (srcSlug === q || (qSlug.length > 0 && srcSlug === qSlug))) ||
    (srcNameLower && srcNameLower === q)
  ) {
    score += 240;
    fullHit = true;
  } else if (
    (srcSlug && (srcSlug.includes(q) || (qSlug.length >= 3 && srcSlug.includes(qSlug)))) ||
    srcNameLower?.includes(q)
  ) {
    score += 180;
    fullHit = true;
  }
  if (scenesLower.some((s) => s === q || s.includes(q))) {
    score += 200;
    fullHit = true;
  }
  if (descLower.includes(q)) {
    score += 150;
    fullHit = true;
  }

  // Single-token queries (no whitespace) require exact substring/slug match — zero false positives!
  if (tokens.length <= 1) {
    return fullHit ? score : 0;
  }

  let matchedCount = 0;
  let nameHitCount = 0;
  for (const tok of tokens) {
    const tokSlug = normalizeSkillSlug(tok);
    let hit = false;
    if (nameLower.includes(tok) || (tokSlug.length >= 2 && nameSlug.includes(tokSlug))) {
      score += 55;
      nameHitCount++;
      hit = true;
    }
    if (
      (srcSlug && (srcSlug.includes(tok) || (tokSlug.length >= 2 && srcSlug.includes(tokSlug)))) ||
      srcNameLower?.includes(tok)
    ) {
      score += 30;
      hit = true;
    }
    if (scenesLower.some((s) => s.includes(tok))) {
      score += 25;
      hit = true;
    }
    if (descLower.includes(tok)) {
      score += 12;
      hit = true;
    }
    if (hit) matchedCount++;
  }

  if (fullHit) return score;
  const minRequired =
    tokens.length <= 3 ? 2 : nameHitCount >= 1 ? 2 : Math.min(3, Math.ceil(tokens.length * 0.34));
  return matchedCount >= minRequired ? score : 0;
}

function buildOfflineLibraryEffectiveEntries(args: {
  readonly libraryId: string;
  readonly libState: LibrarySnapshotState | undefined;
  readonly existingEntries: ReadonlyArray<CatalogEntry>;
  readonly store: StoreService;
}): Effect.Effect<ReadonlyArray<CatalogEntry>, StoreError> {
  return Effect.gen(function* () {
    const libState = args.libState;
    if (!libState) return [];

    const sourcesById = new Map(Object.entries(libState.sources));
    const effectiveSkills = filterEffectiveSkills(Object.values(libState.skills), sourcesById);
    if (effectiveSkills.length === 0) return [];
    const effectiveById = new Map(effectiveSkills.map((s) => [s.id, s]));

    const filesBySkillId = new Map<string, FileRecord[]>();
    for (const f of Object.values(libState.files)) {
      const arr = filesBySkillId.get(f.skillId) ?? [];
      arr.push(f);
      filesBySkillId.set(f.skillId, arr);
    }

    const existingById = new Map(
      args.existingEntries
        .filter((e) => e.libraryId === args.libraryId)
        .map((e) => [e.skillId, hydrateCatalogEntrySource(e, libState.sources)]),
    );

    const revMemo = new Map<string, string>();
    const visiting = new Set<string>();
    const getRevFor = (skillId: string): string => {
      const memo = revMemo.get(skillId);
      if (memo) return memo;
      if (visiting.has(skillId)) return `cycle:${skillId}`;
      visiting.add(skillId);

      const sk = effectiveById.get(skillId)!;
      const src = sk.originSourceId ? (sourcesById.get(sk.originSourceId) ?? null) : null;
      const pinOrRef = src ? src.pinnedCommit || `ref:${src.ref}` : null;
      const subDigest = src ? extractSubtreeDigestFromRevision(sk.revision) : null;
      const baseIdentity = src ? (subDigest ? `sub:${subDigest}` : pinOrRef) : null;
      const mainIdentity =
        !src || sk.customMain
          ? (libState.mainHashCache[sk.id]?.rawBodySha256 ?? sk.lastEditedTime)
          : `upstream:${baseIdentity}:${sk.sourcePath}`;
      const overlays = normalizeOverlayFiles(filesBySkillId.get(sk.id) ?? []).map((ov) => ({
        path: ov.path,
        status: ov.status === "delete" ? ("delete" as const) : ("override" as const),
        contentIdentity: ov.sha256 || ov.externalUrl || ov.lastEditedTime,
        executable: ov.executable,
      }));
      const reqRevs = sk.requiresIds
        .filter((rid) => effectiveById.has(rid))
        .map((rid) => ({ skillId: rid, effectiveRev: getRevFor(rid) }));

      visiting.delete(skillId);
      const rev = computeEffectiveRev({
        originPinnedCommit: baseIdentity,
        sourcePath: sk.sourcePath,
        customMain: sk.customMain,
        name: sk.name,
        description: sk.description,
        ...(sk.localPatch ? { localPatch: sk.localPatch } : {}),
        mainContentIdentity: mainIdentity,
        overlays,
        requiresRevs: reqRevs,
      });
      revMemo.set(skillId, rev);
      return rev;
    };

    const out: CatalogEntry[] = [];
    for (const sk of effectiveSkills) {
      const existing = existingById.get(sk.id);
      if (existing) {
        let matPath = existing.materializedPath;
        if (!matPath && !existing.originPinnedCommit?.startsWith("ref:")) {
          const ok = yield* args.store.hasVerifiedStorePackage(
            args.libraryId,
            sk.id,
            existing.effectiveRev,
            buildCatalogEntryStoreExpectation(existing),
          );
          if (ok) {
            matPath = args.store.getStoreSkillDir(args.libraryId, sk.id, existing.effectiveRev);
          }
        }
        out.push(
          matPath !== existing.materializedPath
            ? { ...existing, materializedPath: matPath }
            : existing,
        );
        continue;
      }

      const src = sk.originSourceId ? (sourcesById.get(sk.originSourceId) ?? null) : null;
      const pinOrRef = src ? src.pinnedCommit || `ref:${src.ref}` : null;
      const rev = getRevFor(sk.id);
      const skOverlays = normalizeOverlayFiles(filesBySkillId.get(sk.id) ?? []);
      const hasPkg =
        !pinOrRef?.startsWith("ref:") &&
        (yield* args.store.hasVerifiedStorePackage(
          args.libraryId,
          sk.id,
          rev,
          buildSkillStoreExpectation(sk, skOverlays, Boolean(src)),
        ));
      const matPath = hasPkg ? args.store.getStoreSkillDir(args.libraryId, sk.id, rev) : null;
      const srcInfo = src
        ? resolveEntrySourceInfo(
            {
              originSourceId: src.id,
              originSourceName: src.name,
              originSourceSlug: null,
              originRepoUrl: src.repoUrl,
            },
            libState.sources,
          )
        : { sourceName: null, sourceSlug: null };

      const offlineAliases = collectSkillRecordDirectAliases(
        sk,
        libState.mainHashCache[sk.id]?.rawBody,
      );
      out.push({
        libraryId: args.libraryId,
        skillId: sk.id,
        name: sk.name,
        description: sk.description,
        enabled: sk.enabled,
        status: sk.status ?? "active",
        ...(offlineAliases.length > 0 ? { aliases: offlineAliases } : {}),
        visibility: sk.visibility,
        profiles: [...sk.profiles],
        scenes: [...sk.scenes],
        requiresIds: [...sk.requiresIds],
        originSourceId: src?.id ?? null,
        originSourceName: srcInfo.sourceName,
        originSourceSlug: srcInfo.sourceSlug,
        originRepoUrl: src?.repoUrl ?? null,
        originRef: src?.ref ?? null,
        originPinnedCommit: pinOrRef,
        sourcePath: sk.sourcePath,
        customMain: sk.customMain,
        customDescription: Boolean(sk.customDescription),
        localPatch: sk.localPatch ?? "",
        revision: sk.revision,
        previewHash: sk.previewHash,
        effectiveRev: rev,
        materializedPath: matPath,
        warnings: [],
        overlays: normalizeOverlayFiles(filesBySkillId.get(sk.id) ?? []).map((ov) => ({
          id: ov.id,
          path: ov.path,
          status: ov.status === "delete" ? ("delete" as const) : ("override" as const),
          externalUrl: ov.externalUrl,
          sha256: ov.sha256,
          executable: ov.executable,
          lastEditedTime: ov.lastEditedTime,
        })),
        lastEditedTime: sk.lastEditedTime,
      });
    }
    return out;
  });
}

function sortClosurePostOrder(
  closureIds: ReadonlySet<string>,
  effectiveById: ReadonlyMap<string, SkillRecord>,
): string[] {
  const visited = new Set<string>();
  const ordered: string[] = [];
  const visit = (id: string) => {
    if (visited.has(id) || !closureIds.has(id)) return;
    visited.add(id);
    const sk = effectiveById.get(id);
    if (sk) {
      for (const reqId of sk.requiresIds) {
        visit(reqId);
      }
    }
    ordered.push(id);
  };
  for (const cid of closureIds) {
    visit(cid);
  }
  return ordered;
}

function computeAllowedStrictScopeSkillIds(args: {
  readonly libState?: LibrarySnapshotState | undefined;
  readonly entries: ReadonlyArray<CatalogEntry>;
  readonly libraryId: string;
  readonly scope: ResolvedStrictScope;
}): ReadonlySet<string> {
  const sourcesById = new Map<string, SourceRecord>(Object.entries(args.libState?.sources ?? {}));
  const requiresById = new Map<string, ReadonlyArray<string>>();
  const seedIds = new Set<string>();

  if (args.libState) {
    for (const sk of Object.values(args.libState.skills)) {
      if (!sk.enabled || sk.status === "retired") continue;
      if (sk.originSourceId) {
        const src = sourcesById.get(sk.originSourceId);
        if (src && !src.enabled) continue;
      }
      requiresById.set(sk.id, sk.requiresIds.map(normalizeUuid));
      if (matchesStrictScopeSeed(sk, args.scope, sourcesById)) {
        seedIds.add(sk.id);
      }
    }
  }

  for (const e of args.entries) {
    if (e.libraryId !== args.libraryId || !e.enabled || e.status === "retired") continue;
    if (!requiresById.has(e.skillId)) {
      requiresById.set(e.skillId, e.requiresIds.map(normalizeUuid));
    }
    if (e.originSourceId && !sourcesById.has(e.originSourceId) && e.originSourceName) {
      sourcesById.set(e.originSourceId, {
        id: e.originSourceId,
        name: e.originSourceName,
        repoUrl: e.originRepoUrl ?? "",
        ref: e.originRef ?? "main",
        pinnedCommit: e.originPinnedCommit ?? "",
        policy: "track",
        enabled: true,
        lastChecked: null,
        lastEditedTime: e.lastEditedTime,
      });
    }
    if (matchesStrictScopeSeed(e, args.scope, sourcesById)) {
      seedIds.add(e.skillId);
    }
  }

  const allowed = new Set<string>();
  const queue = [...seedIds];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (!cur || allowed.has(cur)) continue;
    allowed.add(cur);
    for (const rid of requiresById.get(cur) ?? []) {
      if (rid && !allowed.has(rid)) queue.push(rid);
    }
  }
  return allowed;
}

export function findSkillsCommand(args: {
  readonly query?: string;
  readonly scene?: string;
  readonly source?: string;
  readonly visibility?: SkillVisibility;
  readonly profile?: string;
  readonly allProfiles?: boolean;
  readonly libraryId?: string;
}): Effect.Effect<
  ReadonlyArray<CatalogEntry>,
  ConfigError | ConflictError | StoreError,
  StorePort
> {
  return Effect.gen(function* () {
    const explicitProfile = args.profile?.trim();
    if (explicitProfile && args.allProfiles) {
      return yield* Effect.fail(
        new ConfigError({
          message: "Cannot combine --profile with --all-profiles.",
        }),
      );
    }

    const store = yield* StorePort;
    const config = yield* store.readConfig();
    const strictScope = yield* resolveStrictScopeOrFail(config);
    if (strictScope) {
      if (args.allProfiles) {
        return yield* Effect.fail(
          new ConflictError({
            kind: "scope_restricted",
            message:
              "Blocked --all-profiles query: strict scope restricts visibility to configured scope.",
          }),
        );
      }
      if (explicitProfile && !isProfileAllowedInStrictScope(explicitProfile, strictScope)) {
        return yield* Effect.fail(
          new ConflictError({
            kind: "scope_restricted",
            message: `Blocked profile '${explicitProfile}': outside configured strict scope [${strictScope.profiles.join(", ")}].`,
          }),
        );
      }
    }
    const targetLib = normalizeUuid(
      args.libraryId ?? process.env.NTN_SKILLS_LIBRARY ?? config.default_library,
    );
    const catalog = yield* store.readCatalog();
    const libSources = catalog.libraries[targetLib]?.sources;
    const allowedScopeIds = strictScope
      ? computeAllowedStrictScopeSkillIds({
          libState: catalog.libraries[targetLib],
          entries: catalog.entries,
          libraryId: targetLib,
          scope: strictScope,
        })
      : null;
    const q = (args.query ?? "").trim().toLowerCase();
    const scene = args.scene?.trim();
    const source = args.source?.trim();

    const rawPool: ReadonlyArray<CatalogEntry> =
      explicitProfile || args.allProfiles
        ? yield* buildOfflineLibraryEffectiveEntries({
            libraryId: targetLib,
            libState: catalog.libraries[targetLib],
            existingEntries: catalog.entries,
            store,
          })
        : catalog.entries
            .filter((e) => e.libraryId === targetLib)
            .map((e) => hydrateCatalogEntrySource(e, libSources));
    const basePool = allowedScopeIds
      ? rawPool.filter((e) => allowedScopeIds.has(e.skillId))
      : rawPool;

    const candidates = basePool.filter((e) => {
      if (explicitProfile && !matchesProfiles(e.profiles, [explicitProfile])) return false;
      if (scene && !e.scenes.includes(scene)) return false;
      if (source && !matchesSourceFilter(e, source, libSources)) return false;
      if (args.visibility && e.visibility !== args.visibility) return false;
      return true;
    });

    const enrichInventoryCounts = (items: ReadonlyArray<CatalogEntry>) =>
      Effect.promise(() =>
        Promise.all(
          items.map(async (item) => {
            if (item.fileCount !== undefined && item.scriptCount !== undefined) return item;
            if (item.materializedPath) {
              const inv = await collectSkillPacketInventory(item.materializedPath, item.name).catch(
                () => null,
              );
              if (inv) {
                return {
                  ...item,
                  fileCount: inv.packetFiles.length,
                  scriptCount: inv.entrypointResolution.candidates.length,
                };
              }
            }
            const activeOverlays = item.overlays.filter((o) => o.status !== "delete");
            if (activeOverlays.length > 0) {
              const ep = inferSkillEntrypointFromFiles({
                files: activeOverlays.map((o) => ({
                  path: o.path,
                  sizeBytes: 0,
                  executable: o.executable,
                })),
                skillName: item.name,
              });
              return {
                ...item,
                fileCount: activeOverlays.length,
                scriptCount: ep.candidates.length,
              };
            }
            return item;
          }),
        ),
      );

    if (!q) {
      return yield* enrichInventoryCounts(candidates.sort((a, b) => a.name.localeCompare(b.name)));
    }

    const qSlug = normalizeSkillSlug(q);
    const tokens = tokenizeMultiWordQuery(q);
    const scored: Array<{ entry: CatalogEntry; score: number }> = [];
    for (const e of candidates) {
      const score = scoreCatalogEntryForQuery(e, q, qSlug, tokens);
      if (score > 0) scored.push({ entry: e, score });
    }

    const visRank = (v: SkillVisibility): number =>
      v === "always" ? 0 : v === "discoverable" ? 1 : 2;

    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      const vr = visRank(a.entry.visibility) - visRank(b.entry.visibility);
      if (vr !== 0) return vr;
      return a.entry.name.localeCompare(b.entry.name);
    });

    return yield* enrichInventoryCounts(scored.map((s) => s.entry));
  });
}

export {
  formatCatalogEntryQualifiedName,
  resolveCatalogEntryWithLineageOrFail,
  resolveUniqueCatalogEntryOrFail,
};

export function loadSkillCommand(args: {
  readonly name: string;
  readonly skillId?: string;
  readonly libraryId?: string;
  readonly refresh?: boolean;
}): Effect.Effect<
  LoadedSkillResult,
  | ConfigError
  | NotFoundError
  | NotionApiError
  | AuthError
  | UpstreamError
  | ConflictError
  | StoreError,
  NotionPort | StorePort | UpstreamPort
> {
  return Effect.gen(function* () {
    const store = yield* StorePort;
    const upstream = yield* UpstreamPort;
    const { config, libraryId } = yield* loadResolvedLibrary(args.libraryId);
    const strictScope = yield* resolveStrictScopeOrFail(config);

    if (args.refresh) {
      yield* syncCommand({ libraryId, dedupeWindowMs: 0 });
    }

    if (!args.skillId?.trim()) {
      const parsedTarget = splitScopedSkillTarget(args.name);
      if (parsedTarget.invalid) {
        return yield* Effect.fail(
          new ConfigError({
            message: formatInvalidSkillTargetMessage(args.name),
          }),
        );
      }
    }

    const resolveWithCanonicalPrecedence = (
      cat: CatalogDocument,
    ): Effect.Effect<
      {
        readonly entry: CatalogEntry | null;
        readonly resolvedFromAlias?: string;
        readonly libEffectivePool: ReadonlyArray<CatalogEntry> | null;
      },
      ConfigError | ConflictError | StoreError
    > =>
      Effect.gen(function* () {
        const curLib = cat.libraries[libraryId];
        const allowedScopeIds = strictScope
          ? computeAllowedStrictScopeSkillIds({
              libState: curLib,
              entries: cat.entries,
              libraryId,
              scope: strictScope,
            })
          : null;
        const scopedActiveEntries = allowedScopeIds
          ? cat.entries.filter((e) => allowedScopeIds.has(e.skillId))
          : cat.entries;
        let pool: ReadonlyArray<CatalogEntry> | null = null;
        const getPool = () =>
          Effect.gen(function* () {
            if (!pool && curLib) {
              const built = yield* buildOfflineLibraryEffectiveEntries({
                libraryId,
                libState: curLib,
                existingEntries: scopedActiveEntries,
                store,
              });
              pool = allowedScopeIds ? built.filter((e) => allowedScopeIds.has(e.skillId)) : built;
            }
            return pool;
          });

        // 1. Canonical active match in host profile catalog FIRST, then cross-profile canonical match SECOND
        // (guarantees a canonical active skill in any profile beats single or duplicate host-profile aliases!)
        const activeCanonical = yield* resolveCatalogEntryWithLineageOrFail({
          entries: scopedActiveEntries,
          target: args.name,
          ...(args.skillId ? { skillId: args.skillId } : {}),
          libraryId,
          canonicalOnly: true,
          sourcesRecord: curLib?.sources,
        });
        if (activeCanonical) {
          return { entry: activeCanonical.entry, libEffectivePool: pool };
        }

        const allPool = yield* getPool();
        if (allPool && !args.skillId?.trim()) {
          const crossCanonicalOnly = yield* resolveCatalogEntryWithLineageOrFail({
            entries: allPool,
            target: args.name,
            libraryId,
            canonicalOnly: true,
            sourcesRecord: curLib?.sources,
          });
          if (crossCanonicalOnly) {
            return { entry: crossCanonicalOnly.entry, libEffectivePool: pool };
          }
        }

        // 2. Alias / tombstone fallback: active host profile first, then all enabled skills
        const activeLineage = yield* resolveCatalogEntryWithLineageOrFail({
          entries: scopedActiveEntries,
          target: args.name,
          ...(args.skillId ? { skillId: args.skillId } : {}),
          libraryId,
          sourcesRecord: curLib?.sources,
          skillsRecord: curLib?.skills,
          mainHashCache: curLib?.mainHashCache,
        });
        if (activeLineage) {
          return {
            entry: activeLineage.entry,
            ...(activeLineage.resolvedFromAlias
              ? { resolvedFromAlias: activeLineage.resolvedFromAlias }
              : {}),
            libEffectivePool: pool,
          };
        }

        if (allPool) {
          const crossLineage = yield* resolveCatalogEntryWithLineageOrFail({
            entries: allPool,
            target: args.name,
            ...(args.skillId ? { skillId: args.skillId } : {}),
            libraryId,
            sourcesRecord: curLib?.sources,
            skillsRecord: curLib?.skills,
            mainHashCache: curLib?.mainHashCache,
          });
          if (crossLineage) {
            return {
              entry: crossLineage.entry,
              ...(crossLineage.resolvedFromAlias
                ? { resolvedFromAlias: crossLineage.resolvedFromAlias }
                : {}),
              libEffectivePool: pool,
            };
          }
        }

        return { entry: null, libEffectivePool: pool };
      });

    let catalog = yield* store.readCatalog();
    let resolvedMatch = yield* resolveWithCanonicalPrecedence(catalog);

    // Newly created skill fallback: run incremental sync once if missing from local catalog
    if (!resolvedMatch.entry && !args.refresh) {
      yield* syncCommand({ libraryId, dedupeWindowMs: 0 });
      catalog = yield* store.readCatalog();
      resolvedMatch = yield* resolveWithCanonicalPrecedence(catalog);
    }

    const entry = resolvedMatch.entry;
    const resolvedFromAlias = resolvedMatch.resolvedFromAlias;
    const libEffectivePool = resolvedMatch.libEffectivePool;

    if (!entry) {
      if (strictScope) {
        return yield* Effect.fail(
          new ConflictError({
            kind: "scope_restricted",
            message: `Skill '${args.name}' is outside configured strict scope or does not exist in scoped catalog for library ${libraryId}.`,
          }),
        );
      }
      const retiredHit = findRetiredSkillMatch({
        libState: catalog.libraries[libraryId],
        target: args.name,
      });
      if (retiredHit) {
        const supClause = retiredHit.supersededBy
          ? ` (superseded target '${retiredHit.supersededBy}' is not active)`
          : "";
        return yield* Effect.fail(
          new NotFoundError({
            entity: "skill",
            target: args.name,
            message: `Skill '${args.name}' is retired${supClause} in library ${libraryId}.`,
          }),
        );
      }
      return yield* Effect.fail(
        new NotFoundError({
          entity: "skill",
          target: args.name,
          message: `Skill '${args.name}' not found in enabled catalog for library ${libraryId}.`,
        }),
      );
    }

    // Fast path: 0 remote HTTP requests when immutable store package & its Requires are already verified on disk!
    const libState = catalog.libraries[libraryId]!;
    const sourcesById = new Map(Object.entries(libState.sources));
    const effectiveSkills = filterEffectiveSkills(Object.values(libState.skills), sourcesById);
    const effectiveById = new Map(effectiveSkills.map((s) => [s.id, s]));
    const { closureIds } = computeRequiresClosure([entry.skillId], effectiveById);
    const orderedClosureIds = sortClosurePostOrder(closureIds, effectiveById);

    const entryById = new Map(
      catalog.entries.filter((e) => e.libraryId === libraryId).map((e) => [e.skillId, e]),
    );
    if ([...closureIds].some((cid) => !entryById.has(cid))) {
      const pool =
        libEffectivePool ??
        (yield* buildOfflineLibraryEffectiveEntries({
          libraryId,
          libState,
          existingEntries: catalog.entries,
          store,
        }));
      for (const ce of pool) {
        if (!entryById.has(ce.skillId)) {
          entryById.set(ce.skillId, ce);
        }
      }
    }

    let allHot = !args.refresh && !entry.originPinnedCommit?.startsWith("ref:");
    const hotDirs = new Map<string, string>();
    const inHostProfileSkillIds = new Set(
      catalog.entries.filter((e) => e.libraryId === libraryId).map((e) => e.skillId),
    );
    const seenClosureSlugs = new Map<string, string>();
    for (const cid of closureIds) {
      const ce = entryById.get(cid);
      if (!ce) continue;
      const slugKey = normalizeSkillSlug(ce.name) || ce.name.toLowerCase();
      const prevCid = seenClosureSlugs.get(slugKey);
      if (prevCid && prevCid !== cid) {
        const prevCe = entryById.get(prevCid)!;
        return yield* Effect.fail(
          new ConflictError({
            kind: "duplicate_name",
            message: `Dependency slug collision on '${slugKey}' while loading '${entry.name}': '${prevCe.originSourceSlug ?? "native"}/${prevCe.name}' and '${ce.originSourceSlug ?? "native"}/${ce.name}' share the same normalized name.`,
          }),
        );
      }
      seenClosureSlugs.set(slugKey, cid);
    }

    if (allHot) {
      for (const cid of closureIds) {
        const ce = entryById.get(cid);
        if (!ce || ce.originPinnedCommit?.startsWith("ref:")) {
          allHot = false;
          break;
        }
        const ok = yield* store.hasVerifiedStorePackage(
          libraryId,
          cid,
          ce.effectiveRev,
          buildCatalogEntryStoreExpectation(ce),
        );
        if (!ok) {
          allHot = false;
          break;
        }
        hotDirs.set(cid, store.getStoreSkillDir(libraryId, cid, ce.effectiveRev));
      }
    }

    if (allHot) {
      const storeDir = yield* Effect.tryPromise({
        try: () => fsp.realpath(hotDirs.get(entry!.skillId)!),
        catch: (e) => new StoreError({ message: String(e) }),
      });
      const mdPath = nodePath.join(storeDir, "SKILL.md");
      const md = yield* Effect.tryPromise({
        try: () => fsp.readFile(mdPath, "utf8"),
        catch: (e) => new StoreError({ path: mdPath, message: String(e) }),
      });
      const reqPaths: Record<string, string> = {};
      const realDirByCid = new Map<string, string>([[entry.skillId, storeDir]]);
      for (const cid of closureIds) {
        if (cid === entry.skillId) continue;
        const ce = entryById.get(cid)!;
        const realReqDir = yield* Effect.tryPromise({
          try: () => fsp.realpath(hotDirs.get(cid)!),
          catch: (e) => new StoreError({ message: String(e) }),
        });
        realDirByCid.set(cid, realReqDir);
        reqPaths[ce.name] = realReqDir;
      }
      const hotConflictingSlugs = computeConflictingActiveSlugs({
        entries: catalog.entries,
      });
      yield* Effect.tryPromise(async () => {
        if (entry!.enabled && inHostProfileSkillIds.has(entry!.skillId)) {
          const slug = normalizeSkillSlug(entry!.name) || entry!.name.trim();
          if (hotConflictingSlugs.has(slug)) {
            await unlinkByNameIfPresent(store.paths.byNameRoot, entry!.name);
          } else {
            await upsertByNameSymlink(store.paths.byNameRoot, entry!.name, storeDir);
          }
          await upsertBySourceSymlink(
            store.paths.bySourceRoot,
            resolveEntrySourceInfo(entry!, sourcesById).sourceSlug ?? "native",
            entry!.name,
            storeDir,
          );
        } else if (entry!.enabled) {
          await upsertBySourceSymlink(
            store.paths.bySourceRoot,
            resolveEntrySourceInfo(entry!, sourcesById).sourceSlug ?? "native",
            entry!.name,
            storeDir,
          );
        }
        for (const cid of closureIds) {
          if (cid === entry!.skillId) continue;
          const reqCe = entryById.get(cid);
          const reqDir = realDirByCid.get(cid);
          if (reqCe && reqDir) {
            if (inHostProfileSkillIds.has(cid)) {
              const reqSlug = normalizeSkillSlug(reqCe.name) || reqCe.name.trim();
              if (hotConflictingSlugs.has(reqSlug)) {
                await unlinkByNameIfPresent(store.paths.byNameRoot, reqCe.name);
              } else {
                await upsertByNameSymlink(store.paths.byNameRoot, reqCe.name, reqDir);
              }
            }
            await upsertBySourceSymlink(
              store.paths.bySourceRoot,
              resolveEntrySourceInfo(reqCe, sourcesById).sourceSlug ?? "native",
              reqCe.name,
              reqDir,
            );
          }
        }
      }).pipe(
        Effect.mapError(
          (err) =>
            new StoreError({
              path: store.paths.byNameRoot,
              message: `Failed updating by-name link on load: ${String(err)}`,
            }),
        ),
      );
      yield* Effect.tryPromise(() =>
        appendSkillUsageEvent(
          { action: "load", skillName: entry!.name, libraryId },
          store.paths.homeDir,
        ),
      ).pipe(Effect.catch(() => Effect.void));
      const resolvedExps = yield* resolveConfiguredExports(config, store.paths.configPath).pipe(
        Effect.catch(() =>
          Effect.succeed({ targets: [] as ReadonlyArray<ResolvedExportTarget>, warnings: [] }),
        ),
      );
      const exportTargets = resolvedExps.targets.map((r) => r.target);
      const [displayDir, inventory, logicalReqEntries] = yield* Effect.promise(async () => {
        const disp = await resolveLogicalSkillDisplayDir({
          storePaths: store.paths,
          entry: { ...entry!, materializedPath: storeDir },
          storeDir,
          configuredExports: exportTargets,
        });
        const inv = await collectSkillPacketInventory(storeDir, entry!.name);
        const reqEntries = await Promise.all(
          [...closureIds]
            .filter((cid) => cid !== entry!.skillId)
            .map(async (cid) => {
              const reqCe = entryById.get(cid)!;
              const reqStore = realDirByCid.get(cid)!;
              const reqDisp = await resolveLogicalSkillDisplayDir({
                storePaths: store.paths,
                entry: { ...reqCe, materializedPath: reqStore },
                storeDir: reqStore,
                configuredExports: exportTargets,
              });
              return [reqCe.name, reqDisp] as const;
            }),
        );
        return [disp, inv, reqEntries] as const;
      });
      const logicalReqPaths: Record<string, string> = Object.fromEntries(logicalReqEntries);
      return {
        entry: {
          ...entry,
          materializedPath: storeDir,
          fileCount: inventory.packetFiles.length,
          scriptCount: inventory.entrypointResolution.candidates.length,
        },
        storeDir,
        displayDir,
        skillMarkdownPath: mdPath,
        skillMarkdown: md,
        requiresPaths: logicalReqPaths,
        packetFiles: inventory.packetFiles,
        entrypointResolution: inventory.entrypointResolution,
        ...(resolvedFromAlias ? { resolvedFromAlias } : {}),
      };
    }

    // Cold materialize closure into read-only store/ (NEVER into default export dirs!)
    return yield* store.withLibrarySyncLock(
      libraryId,
      Effect.gen(function* () {
        const notion = yield* NotionPort;
        const freshCat = yield* store.readCatalog();
        let workingLib = freshCat.libraries[libraryId]!;
        const filesBySkill = new Map<string, FileRecord[]>();
        for (const f of Object.values(workingLib.files)) {
          const arr = filesBySkill.get(f.skillId) ?? [];
          arr.push(f);
          filesBySkill.set(f.skillId, arr);
        }

        const matDirs = new Map<string, string>();
        const matRevs = new Map<string, string>();
        const matCommits = new Map<string, string | null>();
        const updatedEntries = [...freshCat.entries];

        for (const cid of orderedClosureIds) {
          const sk = workingLib.skills[cid] ?? effectiveById.get(cid)!;
          let src = sk.originSourceId ? (workingLib.sources[sk.originSourceId] ?? null) : null;
          let commitSha = src?.pinnedCommit ?? null;
          if (src && !commitSha) {
            commitSha = yield* upstream.resolveHeadCommit(src.repoUrl, src.ref);
            src = { ...src, pinnedCommit: commitSha };
          }
          matCommits.set(cid, commitSha);

          if (!src || sk.customMain) {
            const cachedMain = workingLib.mainHashCache[sk.id];
            if (!cachedMain || cachedMain.lastEditedTime !== sk.lastEditedTime || args.refresh) {
              const fetched = yield* notion.readSkillBody(sk.id, { skipPageMeta: true });
              workingLib = {
                ...workingLib,
                mainHashCache: {
                  ...workingLib.mainHashCache,
                  [sk.id]: {
                    lastEditedTime: sk.lastEditedTime,
                    rawBody: fetched.rawMarkdown,
                    rawBodySha256: sha256Hex(fetched.rawMarkdown),
                    upstreamFilesPageId: fetched.upstreamFilesPageId,
                  },
                },
              };
            }
          }

          // Recompute exact effectiveRev when commitSha was previously an unresolved `ref:...`
          const ceIdx = updatedEntries.findIndex(
            (e) => e.libraryId === libraryId && e.skillId === cid,
          );
          let targetRev =
            ceIdx >= 0
              ? updatedEntries[ceIdx]!.effectiveRev
              : (entryById.get(cid)?.effectiveRev ?? sha256Hex(cid));
          const needsRevRecompute =
            ceIdx < 0 ||
            sk.revision !== (effectiveById.get(cid)?.revision ?? sk.revision) ||
            Boolean(src && updatedEntries[ceIdx]!.originPinnedCommit?.startsWith("ref:"));
          if (needsRevRecompute) {
            const overlays = normalizeOverlayFiles(filesBySkill.get(cid) ?? []).map((ov) => ({
              path: ov.path,
              status: ov.status === "delete" ? ("delete" as const) : ("override" as const),
              contentIdentity: ov.sha256 || ov.externalUrl || ov.lastEditedTime,
              executable: ov.executable,
            }));
            const subDigest = src ? extractSubtreeDigestFromRevision(sk.revision) : null;
            const baseIdentity = src ? (subDigest ? `sub:${subDigest}` : commitSha) : null;
            const mainId =
              !src || sk.customMain
                ? (workingLib.mainHashCache[sk.id]?.rawBodySha256 ?? sk.lastEditedTime)
                : `upstream:${baseIdentity}:${sk.sourcePath}`;
            const reqRevs = sk.requiresIds
              .filter((rid) => effectiveById.has(rid))
              .map((rid) => ({
                skillId: rid,
                effectiveRev:
                  matRevs.get(rid) ?? entryById.get(rid)?.effectiveRev ?? sha256Hex(rid),
              }));
            targetRev = computeEffectiveRev({
              originPinnedCommit: baseIdentity,
              sourcePath: sk.sourcePath,
              customMain: sk.customMain,
              name: sk.name,
              description: sk.description,
              ...(sk.localPatch ? { localPatch: sk.localPatch } : {}),
              mainContentIdentity: mainId,
              overlays,
              requiresRevs: reqRevs,
            });
          }
          matRevs.set(cid, targetRev);

          const reqPathsForLoad: Record<string, string> = {};
          for (const reqId of sk.requiresIds) {
            const reqSkill = effectiveById.get(reqId);
            if (!reqSkill) continue;
            const reqSlug = normalizeSkillSlug(reqSkill.name) || reqSkill.name.trim();
            const knownDir = matDirs.get(reqId);
            if (knownDir) {
              reqPathsForLoad[reqSlug] = knownDir;
            }
          }
          const mat = yield* materializeOneSkill({
            libraryId,
            libState: workingLib,
            skill: sk,
            source: src,
            overlayFiles: filesBySkill.get(cid) ?? [],
            effectiveRev: targetRev,
            forceRefreshBodies: Boolean(args.refresh),
            requiresPaths: reqPathsForLoad,
          });
          workingLib = mat.updatedLibState;
          matDirs.set(cid, mat.storeDir);

          if (ceIdx >= 0) {
            updatedEntries[ceIdx] = hydrateCatalogEntrySource(
              {
                ...updatedEntries[ceIdx]!,
                originPinnedCommit: commitSha,
                effectiveRev: targetRev,
                materializedPath: mat.storeDir,
              },
              workingLib.sources,
            );
          }
        }

        yield* store.writeCatalog({
          ...freshCat,
          updatedAt: new Date().toISOString(),
          libraries: { ...freshCat.libraries, [libraryId]: workingLib },
          entries: updatedEntries,
        });

        const freshInHostProfileIds = new Set(
          updatedEntries.filter((e) => e.libraryId === libraryId).map((e) => e.skillId),
        );
        const coldConflictingSlugs = computeConflictingActiveSlugs({
          entries: updatedEntries,
        });
        yield* Effect.tryPromise(async () => {
          for (const cid of closureIds) {
            const sk = effectiveById.get(cid);
            const matDir = matDirs.get(cid);
            if (sk?.enabled && matDir) {
              if (freshInHostProfileIds.has(cid)) {
                const slug = normalizeSkillSlug(sk.name) || sk.name.trim();
                if (coldConflictingSlugs.has(slug)) {
                  await unlinkByNameIfPresent(store.paths.byNameRoot, sk.name);
                } else {
                  await upsertByNameSymlink(store.paths.byNameRoot, sk.name, matDir);
                }
              }
              const src = sk.originSourceId
                ? (workingLib.sources[sk.originSourceId] ?? null)
                : null;
              const srcSlug = src
                ? resolveEntrySourceInfo(
                    {
                      originSourceId: src.id,
                      originSourceName: src.name,
                      originSourceSlug: null,
                      originRepoUrl: src.repoUrl,
                    },
                    workingLib.sources,
                  ).sourceSlug
                : null;
              await upsertBySourceSymlink(
                store.paths.bySourceRoot,
                srcSlug ?? "native",
                sk.name,
                matDir,
              );
            }
          }
        }).pipe(
          Effect.mapError(
            (err) =>
              new StoreError({
                path: store.paths.byNameRoot,
                message: `Failed updating by-name link on load: ${String(err)}`,
              }),
          ),
        );

        const finalStoreDir = matDirs.get(entry!.skillId)!;
        const mdPath = nodePath.join(finalStoreDir, "SKILL.md");
        const md = yield* Effect.tryPromise({
          try: () => fsp.readFile(mdPath, "utf8"),
          catch: (e) => new StoreError({ path: mdPath, message: String(e) }),
        });
        const reqPaths: Record<string, string> = {};
        for (const cid of closureIds) {
          if (cid === entry!.skillId) continue;
          const sk = effectiveById.get(cid)!;
          reqPaths[sk.name] = matDirs.get(cid)!;
        }
        const rawFinalEntry = updatedEntries.find(
          (e) => e.libraryId === libraryId && e.skillId === entry!.skillId,
        ) ?? {
          ...entry!,
          originPinnedCommit: matCommits.get(entry!.skillId) ?? entry!.originPinnedCommit,
          effectiveRev: matRevs.get(entry!.skillId) ?? entry!.effectiveRev,
          materializedPath: finalStoreDir,
        };
        const finalEntry = hydrateCatalogEntrySource(rawFinalEntry, workingLib.sources);

        yield* Effect.tryPromise(() =>
          appendSkillUsageEvent(
            { action: "load", skillName: finalEntry.name, libraryId },
            store.paths.homeDir,
          ),
        ).pipe(Effect.catch(() => Effect.void));

        const resolvedExps = yield* resolveConfiguredExports(config, store.paths.configPath).pipe(
          Effect.catch(() =>
            Effect.succeed({ targets: [] as ReadonlyArray<ResolvedExportTarget>, warnings: [] }),
          ),
        );
        const exportTargets = resolvedExps.targets.map((r) => r.target);
        const [displayDir, inventory, logicalReqEntries] = yield* Effect.promise(async () => {
          const disp = await resolveLogicalSkillDisplayDir({
            storePaths: store.paths,
            entry: finalEntry,
            storeDir: finalStoreDir,
            configuredExports: exportTargets,
          });
          const inv = await collectSkillPacketInventory(finalStoreDir, finalEntry.name);
          const reqEntries = await Promise.all(
            [...closureIds]
              .filter((cid) => cid !== entry!.skillId)
              .map(async (cid) => {
                const sk = effectiveById.get(cid)!;
                const reqStore = matDirs.get(cid)!;
                const reqCe =
                  updatedEntries.find((e) => e.libraryId === libraryId && e.skillId === cid) ??
                  entryById.get(cid);
                const reqDisp = reqCe
                  ? await resolveLogicalSkillDisplayDir({
                      storePaths: store.paths,
                      entry: { ...reqCe, materializedPath: reqStore },
                      storeDir: reqStore,
                      configuredExports: exportTargets,
                    })
                  : reqStore;
                return [sk.name, reqDisp] as const;
              }),
          );
          return [disp, inv, reqEntries] as const;
        });
        const logicalReqPaths: Record<string, string> = Object.fromEntries(logicalReqEntries);
        return {
          entry: {
            ...finalEntry,
            fileCount: inventory.packetFiles.length,
            scriptCount: inventory.entrypointResolution.candidates.length,
          },
          storeDir: finalStoreDir,
          displayDir,
          skillMarkdownPath: mdPath,
          skillMarkdown: md,
          requiresPaths: logicalReqPaths,
          packetFiles: inventory.packetFiles,
          entrypointResolution: inventory.entrypointResolution,
          ...(resolvedFromAlias ? { resolvedFromAlias } : {}),
        };
      }),
    );
  });
}

export interface ExportCommandOptions {
  readonly toDir?: string;
  readonly specPath?: string;
  readonly profile?: string;
  readonly scene?: string;
  readonly skills?: ReadonlyArray<string>;
  readonly bundles?: ReadonlyArray<string>;
  readonly exclude?: ReadonlyArray<string>;
  readonly includeRequires?: boolean;
  readonly noRouter?: boolean;
  readonly mode?: ExportMode;
  readonly writable?: boolean;
  readonly force?: boolean;
  readonly includeNonDefault?: boolean;
  readonly onConflict?: ExportConflictPolicy;
  readonly dryRun?: boolean;
  readonly libraryId?: string;
}

export interface ExportCommandTargetResult {
  readonly dir: string;
  readonly mode: ExportMode;
  readonly writable?: boolean;
  readonly exportedDirs: ReadonlyArray<string>;
  readonly exportedCount?: number;
  readonly routerSkill: string | null;
  readonly routerIncluded?: boolean;
  readonly wouldWrite?: ReadonlyArray<string>;
  readonly wouldRemove?: ReadonlyArray<string>;
  readonly wouldSkipConflicts?: ReadonlyArray<ExportSkippedConflict>;
  readonly warnings: ReadonlyArray<string>;
}

export interface ExportCommandResult {
  readonly dryRun?: boolean;
  readonly exportedDirs: ReadonlyArray<string>;
  readonly targets: ReadonlyArray<ExportCommandTargetResult>;
  readonly warnings: ReadonlyArray<string>;
}

function materializeSkillOutsideCatalog(args: {
  readonly libraryId: string;
  readonly skill: SkillRecord;
  readonly sourcesById: ReadonlyMap<string, SourceRecord>;
}): Effect.Effect<
  CatalogEntry,
  NotionApiError | AuthError | UpstreamError | StoreError,
  NotionPort | StorePort | UpstreamPort
> {
  return Effect.gen(function* () {
    const notion = yield* NotionPort;
    const store = yield* StorePort;
    const upstream = yield* UpstreamPort;

    return yield* store.withLibrarySyncLock(
      args.libraryId,
      Effect.gen(function* () {
        const freshCat = yield* store.readCatalog();
        let workingLib = freshCat.libraries[args.libraryId]!;
        const filesBySkill = new Map<string, FileRecord[]>();
        for (const f of Object.values(workingLib.files)) {
          const arr = filesBySkill.get(f.skillId) ?? [];
          arr.push(f);
          filesBySkill.set(f.skillId, arr);
        }

        const sk = workingLib.skills[args.skill.id] ?? args.skill;
        let src = sk.originSourceId
          ? (workingLib.sources[sk.originSourceId] ??
            args.sourcesById.get(sk.originSourceId) ??
            null)
          : null;
        let commitSha = src?.pinnedCommit ?? null;
        if (src && !commitSha) {
          commitSha = yield* upstream.resolveHeadCommit(src.repoUrl, src.ref);
          src = { ...src, pinnedCommit: commitSha };
        }

        if (!src || sk.customMain) {
          const cachedMain = workingLib.mainHashCache[sk.id];
          if (!cachedMain || cachedMain.lastEditedTime !== sk.lastEditedTime) {
            const fetched = yield* notion.readSkillBody(sk.id, { skipPageMeta: true });
            workingLib = {
              ...workingLib,
              mainHashCache: {
                ...workingLib.mainHashCache,
                [sk.id]: {
                  lastEditedTime: sk.lastEditedTime,
                  rawBody: fetched.rawMarkdown,
                  rawBodySha256: sha256Hex(fetched.rawMarkdown),
                  upstreamFilesPageId: fetched.upstreamFilesPageId,
                },
              },
            };
          }
        }

        const overlayFiles = normalizeOverlayFiles(filesBySkill.get(sk.id) ?? []);
        const subDigest = src ? extractSubtreeDigestFromRevision(sk.revision) : null;
        const baseIdentity = src ? (subDigest ? `sub:${subDigest}` : commitSha) : null;
        const mainIdentity =
          !src || sk.customMain
            ? (workingLib.mainHashCache[sk.id]?.rawBodySha256 ?? sk.lastEditedTime)
            : `upstream:${baseIdentity}:${sk.sourcePath}`;
        const effectiveRev = computeEffectiveRev({
          originPinnedCommit: baseIdentity,
          sourcePath: sk.sourcePath,
          customMain: sk.customMain,
          name: sk.name,
          description: sk.description,
          ...(sk.localPatch ? { localPatch: sk.localPatch } : {}),
          mainContentIdentity: mainIdentity,
          overlays: overlayFiles.map((ov) => ({
            path: ov.path,
            status: ov.status === "delete" ? ("delete" as const) : ("override" as const),
            contentIdentity: ov.sha256 || ov.externalUrl || ov.lastEditedTime,
            executable: ov.executable,
          })),
          requiresRevs: [],
        });

        const mat = yield* materializeOneSkill({
          libraryId: args.libraryId,
          libState: workingLib,
          skill: sk,
          source: src,
          overlayFiles,
          effectiveRev,
        });
        workingLib = mat.updatedLibState;

        yield* store.writeCatalog({
          ...freshCat,
          updatedAt: new Date().toISOString(),
          libraries: { ...freshCat.libraries, [args.libraryId]: workingLib },
        });

        const outsideSrcSlug = src
          ? resolveEntrySourceInfo(
              {
                originSourceId: src.id,
                originSourceName: src.name,
                originSourceSlug: null,
                originRepoUrl: src.repoUrl,
              },
              args.sourcesById,
            ).sourceSlug
          : null;

        if (sk.enabled) {
          const inHostCatalog = freshCat.entries.some(
            (e) => e.libraryId === args.libraryId && e.skillId === sk.id,
          );
          const outsideConflicting = computeConflictingActiveSlugs({
            entries: freshCat.entries,
          });
          yield* Effect.tryPromise(async () => {
            if (inHostCatalog) {
              const slug = normalizeSkillSlug(sk.name) || sk.name.trim();
              if (outsideConflicting.has(slug)) {
                await unlinkByNameIfPresent(store.paths.byNameRoot, sk.name);
              } else {
                await upsertByNameSymlink(store.paths.byNameRoot, sk.name, mat.storeDir);
              }
            }
            await upsertBySourceSymlink(
              store.paths.bySourceRoot,
              outsideSrcSlug ?? "native",
              sk.name,
              mat.storeDir,
            );
          }).pipe(Effect.catch(() => Effect.void));
        }

        const outsideAliases = [
          ...new Set([
            ...collectSkillRecordDirectAliases(sk, workingLib.mainHashCache[sk.id]?.rawBody),
            ...mat.frontmatterAliases,
          ]),
        ].filter((a) => a && a !== (normalizeSkillSlug(sk.name) || sk.name.toLowerCase()));
        return {
          libraryId: args.libraryId,
          skillId: sk.id,
          name: sk.name,
          description: sk.description,
          enabled: sk.enabled,
          status: sk.status ?? "active",
          ...(outsideAliases.length > 0 ? { aliases: outsideAliases } : {}),
          visibility: sk.visibility,
          profiles: [...sk.profiles],
          scenes: [...sk.scenes],
          requiresIds: [...sk.requiresIds],
          originSourceId: src?.id ?? null,
          originSourceName: src?.name ?? null,
          originSourceSlug: outsideSrcSlug,
          originRepoUrl: src?.repoUrl ?? null,
          originRef: src?.ref ?? null,
          originPinnedCommit: commitSha,
          sourcePath: sk.sourcePath,
          customMain: sk.customMain,
          revision: sk.revision,
          previewHash: sk.previewHash,
          effectiveRev,
          materializedPath: mat.storeDir,
          warnings: [],
          overlays: overlayFiles.map((ov) => ({
            id: ov.id,
            path: ov.path,
            status: ov.status === "delete" ? ("delete" as const) : ("override" as const),
            externalUrl: ov.externalUrl,
            sha256: ov.sha256,
            executable: ov.executable,
            lastEditedTime: ov.lastEditedTime,
          })),
          lastEditedTime: sk.lastEditedTime,
        } satisfies CatalogEntry;
      }),
    );
  });
}

export function exportCommand(
  args: ExportCommandOptions,
): Effect.Effect<
  ExportCommandResult,
  | ConfigError
  | NotFoundError
  | NotionApiError
  | AuthError
  | UpstreamError
  | ConflictError
  | StoreError,
  NotionPort | StorePort | UpstreamPort
> {
  return Effect.gen(function* () {
    const store = yield* StorePort;
    const { config, libraryId } = yield* loadResolvedLibrary(args.libraryId);
    const strictScope = yield* resolveStrictScopeOrFail(config);

    if (args.specPath && args.toDir) {
      return yield* Effect.fail(
        new ConfigError({
          message:
            "Cannot combine --spec with --to; choose either a spec file or a single target directory.",
        }),
      );
    }

    const hasFilterFlags = Boolean(
      (args.skills && args.skills.length > 0) ||
        (args.bundles && args.bundles.length > 0) ||
        (args.exclude && args.exclude.length > 0) ||
        args.includeRequires !== undefined ||
        args.noRouter ||
        args.profile ||
        args.scene ||
        args.includeNonDefault,
    );

    const isDryRun = Boolean(args.dryRun);

    if (!args.toDir && !args.specPath) {
      if (hasFilterFlags) {
        return yield* Effect.fail(
          new ConfigError({
            message:
              "Export filter flags (--skills, --exclude, --with-requires, --no-requires, --no-router, --profile, --scene) require --to <dir> or --spec <file>.",
          }),
        );
      }
      if (isDryRun) {
        const syncRep = yield* syncCommand({
          libraryId,
          dedupeWindowMs: 0,
          dryRun: true,
          ...(args.force ? { forceExports: true } : {}),
        });
        const targetResults: ExportCommandTargetResult[] = (syncRep.plannedExports ?? []).map(
          (pe) => ({
            dir: pe.dest,
            mode: pe.mode,
            exportedDirs: [],
            exportedCount: pe.totalSkills,
            routerSkill: pe.routerSkill,
            routerIncluded: pe.routerIncluded,
            wouldWrite: pe.wouldWrite,
            wouldRemove: pe.wouldRemove,
            wouldSkipConflicts: pe.wouldSkipConflicts,
            warnings: pe.warnings,
          }),
        );
        return {
          dryRun: true,
          exportedDirs: [],
          targets: targetResults,
          warnings: syncRep.warnings,
        };
      }
      const syncRep = yield* syncCommand({
        libraryId,
        dedupeWindowMs: 0,
        ...(args.force ? { forceExports: true } : {}),
      });
      const resolvedExports = yield* resolveConfiguredExports(config, store.paths.configPath);
      const allExported: string[] = [];
      const targetResults: ExportCommandTargetResult[] = [];
      for (const { target: exp } of resolvedExports.targets) {
        const root = resolveHomePath(exp.dir);
        const names = yield* Effect.tryPromise(() => fsp.readdir(root)).pipe(
          Effect.catch(() => Effect.succeed([] as string[])),
        );
        const dirs = names
          .filter((n) => !n.startsWith("."))
          .sort()
          .map((n) => nodePath.join(root, n));
        allExported.push(...dirs);
        targetResults.push({
          dir: root,
          mode: exp.mode,
          exportedDirs: dirs,
          routerSkill: null,
          warnings: [],
        });
      }
      return { exportedDirs: allExported, targets: targetResults, warnings: syncRep.warnings };
    }

    let planItems: ReadonlyArray<ResolvedExportTarget>;
    if (args.specPath) {
      if (
        (args.skills && args.skills.length > 0) ||
        (args.bundles && args.bundles.length > 0) ||
        args.profile ||
        args.scene ||
        args.includeNonDefault
      ) {
        return yield* Effect.fail(
          new ConfigError({
            message:
              "Cannot combine --spec with --skills, --profile, --scene, or --include-non-default; declare target selectors inside the spec file (only --exclude, --with-requires/--no-requires, --no-router, and default --mode may override a spec).",
          }),
        );
      }
      const loadedSpec = yield* loadExportSpecFile({
        specPath: args.specPath,
        ...(config.bundles ? { baseBundles: config.bundles } : {}),
        ...(args.mode ? { defaultMode: args.mode } : {}),
      });
      const seenSpecDirs = new Set<string>();
      for (const rawTarget of loadedSpec.targets) {
        const resolvedDir = resolveHomePath(rawTarget.dir);
        if (seenSpecDirs.has(resolvedDir)) {
          return yield* Effect.fail(
            new ConfigError({
              path: loadedSpec.specPath,
              message: `Spec file declares duplicate export target directory '${resolvedDir}'; each target directory must be unique.`,
            }),
          );
        }
        seenSpecDirs.add(resolvedDir);
      }
      const cliExcludes = args.exclude ?? [];
      planItems = loadedSpec.targets.map((rawTarget) => {
        const mergedExclude = mergeExportExcludeLists(
          config.export_ignore,
          rawTarget.exclude,
          cliExcludes,
        );
        const target: ExportTarget = {
          ...rawTarget,
          ...(mergedExclude !== undefined ? { exclude: mergedExclude } : {}),
          ...(args.includeRequires !== undefined ? { include_requires: args.includeRequires } : {}),
          ...(args.noRouter ? { router: { enabled: false } } : {}),
          ...(args.writable !== undefined ? { writable: args.writable } : {}),
        };
        return {
          target,
          bundles: loadedSpec.bundles,
          sourceFile: loadedSpec.specPath,
        };
      });
    } else {
      const parsedToSpec = parseExportDirSpec(args.toDir!, args.mode ?? "symlink", args.writable);
      const adhocTarget: ExportTarget = {
        dir: parsedToSpec.dir,
        ...(args.profile ? { profiles: [args.profile] } : {}),
        ...(args.scene ? { scenes: [args.scene] } : {}),
        ...(args.skills && args.skills.length > 0 ? { skills: [...args.skills] } : {}),
        ...(args.bundles && args.bundles.length > 0 ? { bundles: [...args.bundles] } : {}),
        ...(args.exclude && args.exclude.length > 0 ? { exclude: [...args.exclude] } : {}),
        ...(args.includeRequires !== undefined ? { include_requires: args.includeRequires } : {}),
        ...(args.noRouter ? { router: { enabled: false } } : {}),
        default_only: !args.includeNonDefault && !args.scene,
        ...(args.includeNonDefault ? { include_non_default: true } : {}),
        mode: parsedToSpec.mode,
        ...(parsedToSpec.writable !== undefined ? { writable: parsedToSpec.writable } : {}),
      };
      planItems = [
        {
          target: adhocTarget,
          bundles: config.bundles ?? {},
          sourceFile: null,
        },
      ];
    }

    const notion = yield* NotionPort;
    const { binding } = yield* loadResolvedLibrary(args.libraryId);
    if (strictScope) {
      if (args.includeNonDefault) {
        return yield* Effect.fail(
          new ConflictError({
            kind: "scope_restricted",
            message:
              "Blocked --include-non-default export: strict scope forbids cross-profile export expansion.",
          }),
        );
      }
      for (const item of planItems) {
        if (item.target.include_all || item.target.include_non_default) {
          return yield* Effect.fail(
            new ConflictError({
              kind: "scope_restricted",
              message: `Blocked export target '${item.target.dir}': include_all / include_non_default is forbidden under strict scope.`,
            }),
          );
        }
        for (const prof of item.target.profiles ?? []) {
          if (!isProfileAllowedInStrictScope(prof, strictScope)) {
            return yield* Effect.fail(
              new ConflictError({
                kind: "scope_restricted",
                message: `Blocked export target '${item.target.dir}': profile '${prof}' is outside configured strict scope [${strictScope.profiles.join(", ")}].`,
              }),
            );
          }
        }
      }
    }
    const catalog = yield* store.readCatalog();
    let freshCat = catalog;
    let freshLib: LibrarySnapshotState;
    if (!catalog.libraries[libraryId]) {
      if (isDryRun) {
        const delta = yield* notion.queryDelta({
          libraryId,
          binding,
          watermarkIso: null,
          ...(strictScope
            ? {
                scopeFilter: {
                  profiles: strictScope.profiles,
                  bareSkillNames: strictScope.bareSkillNames,
                },
              }
            : {}),
        });
        const sources: Record<string, SourceRecord> = {};
        for (const s of delta.sources) sources[s.id] = s;
        const skills: Record<string, SkillRecord> = {};
        for (const sk of delta.skills) skills[sk.id] = sk;
        const files: Record<string, FileRecord> = {};
        for (const f of delta.files) files[f.id] = f;
        freshLib = {
          watermark: null,
          lastSyncedAt: null,
          sources,
          skills,
          files,
          mainHashCache: {},
          fileBodyCache: {},
        };
      } else {
        yield* syncCommand({ libraryId, dedupeWindowMs: 0 });
        freshCat = yield* store.readCatalog();
        freshLib = freshCat.libraries[libraryId]!;
      }
    } else {
      freshLib = freshCat.libraries[libraryId]!;
    }
    const sourcesById = new Map(Object.entries(freshLib.sources));
    const rawEffective = filterEffectiveSkills(Object.values(freshLib.skills), sourcesById);
    const allowedExportIds = strictScope
      ? computeAllowedStrictScopeSkillIds({
          libState: freshLib,
          entries: freshCat.entries,
          libraryId,
          scope: strictScope,
        })
      : null;
    const effective = allowedExportIds
      ? rawEffective.filter((sk) => allowedExportIds.has(sk.id))
      : rawEffective;
    const effectiveById = new Map(effective.map((s) => [s.id, s]));
    const baseExportProfileSkills = filterCatalogSkills(effective, config.profiles);
    const baseExportProfileSet = new Set(baseExportProfileSkills.map((s) => s.id));
    const catalogSkills = strictScope
      ? effective.filter(
          (sk) =>
            baseExportProfileSet.has(sk.id) || matchesStrictScopeSeed(sk, strictScope, sourcesById),
        )
      : baseExportProfileSkills;
    const filesBySkillId = new Map<string, FileRecord[]>();
    for (const f of Object.values(freshLib.files)) {
      const arr = filesBySkillId.get(f.skillId) ?? [];
      arr.push(f);
      filesBySkillId.set(f.skillId, arr);
    }

    const entryCacheById = new Map<string, CatalogEntry>(
      freshCat.entries.filter((e) => e.libraryId === libraryId).map((e) => [e.skillId, e]),
    );
    const inHostProfileIdsForExport = new Set(
      freshCat.entries.filter((e) => e.libraryId === libraryId).map((e) => e.skillId),
    );

    const buildDryRunPlannedEntry = (sk: SkillRecord): CatalogEntry => {
      const cached = entryCacheById.get(sk.id);
      if (cached) {
        return {
          ...cached,
          materializedPath:
            cached.materializedPath ??
            store.getStoreSkillDir(libraryId, sk.id, cached.effectiveRev),
        };
      }
      const src = sk.originSourceId ? (sourcesById.get(sk.originSourceId) ?? null) : null;
      const overlayFiles = normalizeOverlayFiles(filesBySkillId.get(sk.id) ?? []);
      const subDigest = src ? extractSubtreeDigestFromRevision(sk.revision) : null;
      const commitId = src ? src.pinnedCommit || `ref:${src.ref}` : null;
      const baseIdentity = src ? (subDigest ? `sub:${subDigest}` : commitId) : null;
      const mainIdentity =
        !src || sk.customMain
          ? (freshLib.mainHashCache[sk.id]?.rawBodySha256 ?? sk.lastEditedTime)
          : `upstream:${baseIdentity}:${sk.sourcePath}`;
      const effectiveRev = computeEffectiveRev({
        originPinnedCommit: baseIdentity,
        sourcePath: sk.sourcePath,
        customMain: sk.customMain,
        name: sk.name,
        description: sk.description,
        mainContentIdentity: mainIdentity,
        overlays: overlayFiles.map((ov) => ({
          path: ov.path,
          status: ov.status === "delete" ? ("delete" as const) : ("override" as const),
          contentIdentity: ov.sha256 || ov.externalUrl || ov.lastEditedTime,
          executable: ov.executable,
        })),
        requiresRevs: [],
      });
      return {
        libraryId,
        skillId: sk.id,
        name: sk.name,
        description: sk.description,
        enabled: sk.enabled,
        visibility: sk.visibility,
        profiles: [...sk.profiles],
        scenes: [...sk.scenes],
        requiresIds: [...sk.requiresIds],
        originSourceId: src?.id ?? null,
        originSourceName: src?.name ?? null,
        originSourceSlug: src
          ? resolveEntrySourceInfo(
              {
                originSourceId: src.id,
                originSourceName: src.name,
                originSourceSlug: null,
                originRepoUrl: src.repoUrl,
              },
              sourcesById,
            ).sourceSlug
          : null,
        originRepoUrl: src?.repoUrl ?? null,
        originRef: src?.ref ?? null,
        originPinnedCommit: commitId,
        sourcePath: sk.sourcePath,
        customMain: sk.customMain,
        revision: sk.revision,
        previewHash: sk.previewHash,
        effectiveRev,
        materializedPath: store.getStoreSkillDir(libraryId, sk.id, effectiveRev),
        warnings: [],
        overlays: overlayFiles.map((ov) => ({
          id: ov.id,
          path: ov.path,
          status: ov.status === "delete" ? ("delete" as const) : ("override" as const),
          externalUrl: ov.externalUrl,
          sha256: ov.sha256,
          executable: ov.executable,
          lastEditedTime: ov.lastEditedTime,
        })),
        lastEditedTime: sk.lastEditedTime,
      };
    };

    const ensureMaterializedEntry = (sk: SkillRecord) =>
      Effect.gen(function* () {
        if (isDryRun) {
          const planned = buildDryRunPlannedEntry(sk);
          entryCacheById.set(sk.id, planned);
          return planned;
        }
        const cached = entryCacheById.get(sk.id);
        if (cached?.materializedPath && !cached.originPinnedCommit?.startsWith("ref:")) {
          const verified = yield* store.hasVerifiedStorePackage(
            libraryId,
            sk.id,
            cached.effectiveRev,
            buildCatalogEntryStoreExpectation(cached),
          );
          if (verified) {
            const exportConflicting = computeConflictingActiveSlugs({
              entries: freshCat.entries,
            });
            yield* Effect.tryPromise(async () => {
              if (inHostProfileIdsForExport.has(cached.skillId)) {
                const slug = normalizeSkillSlug(cached.name) || cached.name.trim();
                if (exportConflicting.has(slug)) {
                  await unlinkByNameIfPresent(store.paths.byNameRoot, cached.name);
                } else {
                  await upsertByNameSymlink(
                    store.paths.byNameRoot,
                    cached.name,
                    cached.materializedPath!,
                  );
                }
              }
              await upsertBySourceSymlink(
                store.paths.bySourceRoot,
                resolveEntrySourceInfo(cached, sourcesById).sourceSlug ?? "native",
                cached.name,
                cached.materializedPath!,
              );
            }).pipe(Effect.catch(() => Effect.void));
            return cached;
          }
        }

        if (cached) {
          const loaded = yield* loadSkillCommand({ name: sk.name, skillId: sk.id, libraryId });
          freshCat = yield* store.readCatalog();
          for (const e of freshCat.entries) {
            if (e.libraryId === libraryId) entryCacheById.set(e.skillId, e);
          }
          entryCacheById.set(sk.id, loaded.entry);
          return loaded.entry;
        }

        const outsideEntry = yield* materializeSkillOutsideCatalog({
          libraryId,
          skill: sk,
          sourcesById,
        });
        entryCacheById.set(sk.id, outsideEntry);
        return outsideEntry;
      });

    const allExportedDirs: string[] = [];
    const targetResults: ExportCommandTargetResult[] = [];
    const allWarnings: string[] = [];
    const nowIso = new Date().toISOString();
    const libraryGovernedSlugs = new Set<string>();
    for (const sk of rawEffective) {
      const sl = normalizeSkillSlug(sk.name) || sk.name.trim().toLowerCase();
      if (sl) libraryGovernedSlugs.add(sl);
    }
    const unreachableExportFileSourceIds = new Set<string>();
    for (const src of sourcesById.values()) {
      const probe = yield* Effect.promise(() => inspectLocalFileSourceUrl(src.repoUrl));
      if (probe.isFileUrl && !probe.exists) {
        unreachableExportFileSourceIds.add(src.id);
      }
    }

    for (const planItem of planItems) {
      const target = planItem.target;
      const selection = resolveExportSelection({
        allEffectiveSkills: effective,
        catalogSkills,
        target,
        bundles: planItem.bundles,
        sourcesById,
      });
      if (strictScope && selection.missingSkills.length > 0) {
        return yield* Effect.fail(
          new ConflictError({
            kind: "scope_restricted",
            message: `Blocked export target '${target.dir}': requested skill(s) [${selection.missingSkills.join(", ")}] are outside configured strict scope.`,
          }),
        );
      }

      const targetWarnings: string[] = [];
      if (selection.missingBundles.length > 0) {
        targetWarnings.push(
          `Export target '${target.dir}' references unknown bundle(s): ${selection.missingBundles.join(", ")}.`,
        );
      }
      if (selection.missingSkills.length > 0) {
        targetWarnings.push(
          `Export target '${target.dir}' references unknown or disabled skill(s): ${selection.missingSkills.join(", ")}.`,
        );
      }
      for (const [sid, badReqs] of selection.missingOrDisabledRequires) {
        const skName = effectiveById.get(sid)?.name ?? sid;
        targetWarnings.push(
          `Skill '${skName}' has disabled or missing Requires (${badReqs.join(", ")}); skipped without resurrecting.`,
        );
      }

      const selectedEntries: CatalogEntry[] = [];
      for (const sk of selection.selected) {
        if (sk.originSourceId && unreachableExportFileSourceIds.has(sk.originSourceId)) {
          if (!isDryRun) {
            const cached = entryCacheById.get(sk.id);
            if (cached?.materializedPath) {
              const verified = yield* store.hasVerifiedStorePackage(
                libraryId,
                sk.id,
                cached.effectiveRev,
                { requireSkillMd: true },
              );
              if (verified) {
                selectedEntries.push(cached);
              }
            }
          }
          continue;
        }
        selectedEntries.push(yield* ensureMaterializedEntry(sk));
      }

      const directNameSet = new Set(selectedEntries.map((e) => e.name.toLowerCase()));
      const directSkillIdSet = new Set(selectedEntries.map((e) => e.skillId));
      const hydratedAllEntriesById = new Map<string, CatalogEntry>();
      for (const [id, ce] of entryCacheById) {
        hydratedAllEntriesById.set(id, hydrateCatalogEntrySource(ce, sourcesById));
      }
      const discoverableEntries = selection.discoverable
        .map(
          (s) =>
            hydratedAllEntriesById.get(s.id) ??
            (isDryRun
              ? hydrateCatalogEntrySource(buildDryRunPlannedEntry(s), sourcesById)
              : undefined),
        )
        .filter((e): e is CatalogEntry => Boolean(e) && !directSkillIdSet.has(e!.skillId));

      let routerEntry: CatalogEntry | null = null;
      const routerName = (target.router?.name ?? "skill-catalog").trim() || "skill-catalog";
      if (
        selection.resolvedRouterEnabled &&
        discoverableEntries.length > 0 &&
        !directNameSet.has(routerName.toLowerCase())
      ) {
        const cliCommand = yield* Effect.promise(() =>
          resolveLocalCliCommandHint(store.paths.homeDir),
        );
        const exportRouterConflictingSlugs = computeConflictingActiveSlugs({
          entries: freshCat.entries,
        });
        const synth = synthesizeSkillCatalogPackage({
          routerName,
          discoverableEntries,
          allEntriesById: hydratedAllEntriesById,
          conflictingSlugs: exportRouterConflictingSlugs,
          byNameEligibleIds: inHostProfileIdsForExport,
          byNameRoot: store.paths.byNameRoot,
          bySourceRoot: store.paths.bySourceRoot,
          cliCommand,
        });
        const routerSkillId = `_router-${routerName}`;
        const routerStoreDir = isDryRun
          ? store.getStoreSkillDir(libraryId, routerSkillId, synth.effectiveRev)
          : yield* store.publishImmutablePackage({
              libraryId,
              skillId: routerSkillId,
              effectiveRev: synth.effectiveRev,
              files: synth.files,
            });
        routerEntry = {
          libraryId,
          skillId: routerSkillId,
          name: routerName,
          description: `Auto-generated local catalog of ${discoverableEntries.length} discoverable skills`,
          enabled: true,
          visibility: "always",
          profiles: target.profiles ? [...target.profiles] : ["default"],
          scenes: [],
          requiresIds: [],
          originSourceId: null,
          originRepoUrl: null,
          originRef: null,
          originPinnedCommit: null,
          sourcePath: "",
          customMain: false,
          revision: synth.effectiveRev.slice(0, 12),
          previewHash: "",
          effectiveRev: synth.effectiveRev,
          materializedPath: routerStoreDir,
          warnings: [],
          overlays: [],
          lastEditedTime: nowIso,
        };
      }

      const finalExportEntries = routerEntry ? [...selectedEntries, routerEntry] : selectedEntries;
      const targetSupersededBundled =
        target.skills && target.skills.length > 0 ? undefined : libraryGovernedSlugs;
      if (isDryRun) {
        const plan = yield* planExportTarget({
          target,
          selectedEntries: finalExportEntries,
          storeRoot: store.paths.storeRoot,
          ...(args.onConflict ? { onConflict: args.onConflict } : {}),
          ...(args.force ? { force: true } : {}),
          routerSkill: routerEntry ? routerName : null,
          ...(targetSupersededBundled ? { supersededBundledSlugs: targetSupersededBundled } : {}),
        });
        if (plan.warnings.length > 0) {
          targetWarnings.push(...plan.warnings);
        }
        allWarnings.push(...targetWarnings);
        targetResults.push({
          dir: plan.dest,
          mode: plan.mode,
          ...(plan.writable ? { writable: true } : {}),
          exportedDirs: [],
          exportedCount: plan.totalSkills,
          routerSkill: plan.routerSkill,
          routerIncluded: plan.routerIncluded,
          wouldWrite: plan.wouldWrite,
          wouldRemove: plan.wouldRemove,
          wouldSkipConflicts: plan.wouldSkipConflicts,
          warnings: targetWarnings,
        });
        continue;
      }

      const pub = yield* publishExportTarget({
        target,
        selectedEntries: finalExportEntries,
        storeRoot: store.paths.storeRoot,
        ...(args.onConflict ? { onConflict: args.onConflict } : {}),
        ...(args.force ? { force: true } : {}),
        ...(targetSupersededBundled ? { supersededBundledSlugs: targetSupersededBundled } : {}),
      });

      if (pub.warnings.length > 0) {
        targetWarnings.push(...pub.warnings);
      }
      allExportedDirs.push(...pub.exportedDirs);
      allWarnings.push(...targetWarnings);
      targetResults.push({
        dir: resolveHomePath(target.dir),
        mode: target.mode,
        ...(target.writable ? { writable: true } : {}),
        exportedDirs: pub.exportedDirs,
        exportedCount: pub.exportedDirs.length,
        routerSkill: routerEntry ? routerName : null,
        routerIncluded: Boolean(routerEntry),
        warnings: targetWarnings,
      });
    }

    return {
      ...(isDryRun ? { dryRun: true } : {}),
      exportedDirs: allExportedDirs,
      targets: targetResults,
      warnings: allWarnings,
    };
  });
}

export interface StatusReport {
  readonly libraryId: string;
  readonly manifestPath: string;
  readonly profileScope: {
    readonly mode: "active" | "profile" | "all-profiles";
    readonly profiles: ReadonlyArray<string>;
  };
  readonly counts: {
    readonly sources: number;
    readonly totalEnabled: number;
    readonly always: number;
    readonly discoverable: number;
    readonly manual: number;
    readonly native: number;
    readonly upstream: number;
  };
  readonly drafts: {
    readonly total: number;
    readonly items: ReadonlyArray<{
      readonly name: string;
      readonly visibility: SkillVisibility;
      readonly filesCount: number;
      readonly lastEditedTime: string;
    }>;
  };
  readonly activeOverlays: ReadonlyArray<{
    readonly name: string;
    readonly customMain: boolean;
    readonly customDescription: boolean;
    readonly hasLocalPatch: boolean;
    readonly overrides: number;
    readonly deletes: number;
    readonly warnings: ReadonlyArray<string>;
  }>;
  readonly openWorkdirs: OpenWorkdirsAuditSummary;
  readonly exportAudit: ExportRootsAuditSummary;
  readonly localUpstreams: ReadonlyArray<LocalUpstreamHealthItem>;
  readonly catalogWarnings: ReadonlyArray<string>;
  readonly backgroundReports: {
    readonly lastSync: ScheduledSyncLastReport | null;
    readonly lastUpstream: ScheduledUpstreamSummaryReport | null;
  };
  readonly topOnDemandLoads: ReadonlyArray<
    SkillUsageBucket & { readonly visibility: SkillVisibility | "unknown" }
  >;
  readonly storage: StatusStorageSummary;
}

export function statusCommand(args?: {
  readonly libraryId?: string;
  readonly days?: number;
  readonly profile?: string;
  readonly allProfiles?: boolean;
}): Effect.Effect<StatusReport, ConfigError | ConflictError | StoreError, StorePort> {
  return Effect.gen(function* () {
    const explicitProfile = args?.profile?.trim();
    if (explicitProfile && args?.allProfiles) {
      return yield* Effect.fail(
        new ConfigError({
          message: "Cannot combine --profile with --all-profiles.",
        }),
      );
    }

    const store = yield* StorePort;
    const config = yield* store.readConfig();
    const strictScope = yield* resolveStrictScopeOrFail(config);
    if (strictScope) {
      if (args?.allProfiles) {
        return yield* Effect.fail(
          new ConflictError({
            kind: "scope_restricted",
            message:
              "Blocked status --all-profiles: strict scope restricts visibility to configured scope.",
          }),
        );
      }
      if (explicitProfile && !isProfileAllowedInStrictScope(explicitProfile, strictScope)) {
        return yield* Effect.fail(
          new ConflictError({
            kind: "scope_restricted",
            message: `Blocked status --profile '${explicitProfile}': outside configured strict scope [${strictScope.profiles.join(", ")}].`,
          }),
        );
      }
    }
    const libraryId = normalizeUuid(
      args?.libraryId ?? process.env.NTN_SKILLS_LIBRARY ?? config.default_library,
    );
    const catalog = yield* store.readCatalog();
    const libState = catalog.libraries[libraryId];
    const allowedScopeIds = strictScope
      ? computeAllowedStrictScopeSkillIds({
          libState,
          entries: catalog.entries,
          libraryId,
          scope: strictScope,
        })
      : null;
    const rawBaseEntries: ReadonlyArray<CatalogEntry> =
      explicitProfile || args?.allProfiles
        ? yield* buildOfflineLibraryEffectiveEntries({
            libraryId,
            libState,
            existingEntries: catalog.entries,
            store,
          })
        : catalog.entries
            .filter((e) => e.libraryId === libraryId)
            .map((e) => hydrateCatalogEntrySource(e, libState?.sources));
    const baseEntries = allowedScopeIds
      ? rawBaseEntries.filter((e) => allowedScopeIds.has(e.skillId))
      : rawBaseEntries;
    const entries = explicitProfile
      ? baseEntries.filter((e) => matchesProfiles(e.profiles, [explicitProfile]))
      : baseEntries;
    const entryByName = new Map(entries.map((e) => [e.name.toLowerCase(), e]));

    const activeSources = libState
      ? Object.values(libState.sources).filter((s) => s.enabled).length
      : 0;

    const activeOverlays = entries
      .filter(
        (e) =>
          Boolean(e.originSourceId) &&
          (e.customMain ||
            Boolean(e.customDescription) ||
            stripLocalPatchAliasDirectives(e.localPatch).length > 0 ||
            e.overlays.length > 0),
      )
      .map((e) => ({
        name: e.name,
        customMain: e.customMain,
        customDescription: Boolean(e.customDescription),
        hasLocalPatch: stripLocalPatchAliasDirectives(e.localPatch).length > 0,
        overrides: e.overlays.filter((o) => o.status === "override").length,
        deletes: e.overlays.filter((o) => o.status === "delete").length,
        warnings: e.warnings,
      }));

    const resolvedExports = yield* resolveConfiguredExports(config, store.paths.configPath);
    const statusTargetBundlesByDir = new Map(
      resolvedExports.targets.map((r) => [resolveHomePath(r.target.dir), r.bundles]),
    );
    const nowMs = yield* Clock.currentTimeMillis;
    const [openWorkdirs, exportAudit, localUpstreams, backgroundReports, usage, storage] =
      yield* Effect.all([
        Effect.tryPromise(() =>
          auditOpenWorkdirsOffline({
            workRoot: store.paths.workRoot,
            libraryId,
            libState,
            nowMs,
          }),
        ).pipe(
          Effect.catch(() =>
            Effect.succeed({
              total: 0,
              clean: 0,
              dirty: 0,
              drifted: 0,
              items: [],
            } as OpenWorkdirsAuditSummary),
          ),
        ),
        Effect.tryPromise(() =>
          auditExportRootsOffline({
            exports: resolvedExports.targets.map((r) => r.target),
            storeRoot: store.paths.storeRoot,
            sources: libState?.sources ?? {},
            skills: libState?.skills ?? {},
            inspectManagedCopy: inspectManagedCopyDir,
            ...(args?.allProfiles
              ? { includeAllProfiles: true }
              : explicitProfile
                ? { hostProfiles: [explicitProfile] }
                : config.profiles
                  ? { hostProfiles: config.profiles }
                  : {}),
            ...(config.bundles ? { bundles: config.bundles } : {}),
            targetBundlesByDir: statusTargetBundlesByDir,
            ...(config.export_ignore ? { exportIgnore: config.export_ignore } : {}),
            ...(config.extra_audit_dirs ? { extraAuditDirs: config.extra_audit_dirs } : {}),
            ...(config.auto_audit_host_dirs !== undefined
              ? { autoAuditHostDirs: config.auto_audit_host_dirs }
              : {}),
          }),
        ).pipe(Effect.catch(() => Effect.succeed(makeEmptyExportRootsAuditSummary()))),
        Effect.tryPromise(() => auditLocalUpstreamsOffline({ config, libState })).pipe(
          Effect.catch(() => Effect.succeed([] as ReadonlyArray<LocalUpstreamHealthItem>)),
        ),
        Effect.tryPromise(() => readBackgroundJobReportsOffline(store.paths.homeDir)).pipe(
          Effect.catch(() => Effect.succeed({ lastSync: null, lastUpstream: null })),
        ),
        Effect.tryPromise(() => summarizeSkillUsage(args?.days ?? 30, store.paths.homeDir)).pipe(
          Effect.catch(() => Effect.succeed([] as ReadonlyArray<SkillUsageBucket>)),
        ),
        summarizeStorageOffline({
          store,
          config,
          catalog,
          resolvedExports: resolvedExports.targets.map((r) => r.target),
          hasIncludeExportErrors: Boolean(resolvedExports.hasIncludeErrors),
          nowMs,
          libraryId,
        }).pipe(Effect.catch(() => Effect.succeed(makeEmptyStatusStorageSummary()))),
      ]);

    const dirtyOrDriftedOpenWorkdirSkillIds = new Set(
      openWorkdirs.items
        .filter((w) => w.isDirty || w.isDrifted)
        .map((w) => normalizeUuid(w.skillId)),
    );
    const draftEntries = entries
      .filter((e) => {
        const effectiveStatus = e.status ?? libState?.skills[e.skillId]?.status ?? "active";
        return (
          effectiveStatus === "draft" ||
          dirtyOrDriftedOpenWorkdirSkillIds.has(normalizeUuid(e.skillId))
        );
      })
      .sort((a, b) => b.lastEditedTime.localeCompare(a.lastEditedTime));

    const catalogWarnings = [
      ...resolvedExports.warnings,
      ...collectLibraryCatalogWarnings({
        entries,
        libState,
        config,
        exportTargets: resolvedExports.targets.map((r) => r.target),
        ...(args?.allProfiles
          ? { includeAllProfiles: true }
          : explicitProfile
            ? { activeProfiles: [explicitProfile] }
            : config.profiles
              ? { activeProfiles: config.profiles }
              : {}),
      }),
      ...exportAudit.shadowingDirs.map((s) => s.warningMessage),
    ];

    const topOnDemandLoads = usage
      .filter((u) => u.loads > 0)
      .slice(0, 15)
      .map((u) => ({
        ...u,
        visibility: entryByName.get(u.skillName.toLowerCase())?.visibility ?? ("unknown" as const),
      }));

    return {
      libraryId,
      manifestPath: store.paths.manifestPath,
      profileScope: explicitProfile
        ? { mode: "profile", profiles: [explicitProfile] }
        : args?.allProfiles
          ? { mode: "all-profiles", profiles: [] }
          : {
              mode: "active",
              profiles:
                config.profiles && config.profiles.length > 0 ? [...config.profiles] : ["default"],
            },
      counts: {
        sources: activeSources,
        totalEnabled: entries.length,
        always: entries.filter((e) => e.visibility === "always").length,
        discoverable: entries.filter((e) => e.visibility === "discoverable").length,
        manual: entries.filter((e) => e.visibility === "manual").length,
        native: entries.filter((e) => !e.originSourceId).length,
        upstream: entries.filter((e) => Boolean(e.originSourceId)).length,
      },
      drafts: {
        total: draftEntries.length,
        items: draftEntries.slice(0, 20).map((d) => ({
          name: d.name,
          visibility: d.visibility,
          filesCount: d.overlays.length,
          lastEditedTime: d.lastEditedTime,
        })),
      },
      activeOverlays,
      openWorkdirs,
      exportAudit,
      localUpstreams,
      catalogWarnings,
      backgroundReports,
      topOnDemandLoads,
      storage,
    };
  });
}

export interface StatusStorageSummary {
  readonly graceHours: number;
  readonly store: {
    readonly activeRevisions: number;
    readonly protectedGraceRevisions: number;
    readonly reclaimableRevisions: number;
    readonly totalRevisions: number;
    readonly totalBytes: number;
    readonly reclaimableBytes: number;
  };
  readonly repos: {
    readonly totalBytes: number;
    readonly reclaimableBytes: number;
    readonly trees: {
      readonly total: number;
      readonly active: number;
      readonly reclaimable: number;
      readonly totalBytes: number;
      readonly reclaimableBytes: number;
    };
    readonly subtrees: {
      readonly total: number;
      readonly active: number;
      readonly reclaimable: number;
      readonly totalBytes: number;
      readonly reclaimableBytes: number;
    };
    readonly git: {
      readonly total: number;
      readonly active: number;
      readonly reclaimable: number;
      readonly compactionsNeeded: number;
      readonly totalBytes: number;
      readonly reclaimableBytes: number;
    };
  };
  readonly release: {
    readonly exists: boolean;
    readonly totalBytes: number;
    readonly hasDevDependencies: boolean;
  };
  readonly totalReclaimableBytes: number;
}

export interface GcCommandOptions {
  readonly libraryId?: string;
  readonly graceHours?: number;
  readonly dryRun?: boolean;
  readonly gitGc?: boolean;
  readonly nowMs?: number;
}

export interface GcReclaimedItem {
  readonly category:
    | "store_rev"
    | "store_staging"
    | "repo_tree"
    | "repo_subtree"
    | "repo_git"
    | "repo_tmp";
  readonly path: string;
  readonly bytes: number;
  readonly skillId?: string;
  readonly effectiveRev?: string;
}

export interface GcGitCompactionItem {
  readonly key: string;
  readonly path: string;
  readonly bytesBefore: number;
  readonly bytesAfter: number;
  readonly freedBytes: number;
  readonly compacted: boolean;
}

export interface GcReport {
  readonly dryRun: boolean;
  readonly libraryId: string | null;
  readonly graceHours: number;
  readonly activeLocksDetected: ReadonlyArray<string>;
  readonly roots: {
    readonly catalogRevisions: number;
    readonly symlinkTargets: number;
    readonly managedCopyTargets: number;
    readonly totalProtectedStoreDirs: number;
    readonly activeRepoSources: number;
    readonly activeRepoCommits: number;
  };
  readonly store: {
    readonly totalRevisions: number;
    readonly activeRevisions: number;
    readonly protectedGraceRevisions: number;
    readonly orphanRevisions: number;
    readonly orphanStagingDirs: number;
    readonly totalBytes: number;
    readonly orphanBytes: number;
    readonly reclaimedPaths: ReadonlyArray<string>;
  };
  readonly repos: {
    readonly trees: {
      readonly total: number;
      readonly active: number;
      readonly protectedGrace: number;
      readonly orphan: number;
      readonly totalBytes: number;
      readonly orphanBytes: number;
      readonly reclaimedPaths: ReadonlyArray<string>;
    };
    readonly subtrees: {
      readonly total: number;
      readonly active: number;
      readonly protectedGrace: number;
      readonly orphan: number;
      readonly totalBytes: number;
      readonly orphanBytes: number;
      readonly reclaimedPaths: ReadonlyArray<string>;
    };
    readonly git: {
      readonly total: number;
      readonly active: number;
      readonly protectedGrace: number;
      readonly orphan: number;
      readonly totalBytes: number;
      readonly orphanBytes: number;
      readonly compactionsNeeded: number;
      readonly compacted: number;
      readonly compactedFreedBytes: number;
      readonly reclaimedPaths: ReadonlyArray<string>;
      readonly compactions: ReadonlyArray<GcGitCompactionItem>;
    };
    readonly tmp: {
      readonly orphan: number;
      readonly orphanBytes: number;
      readonly reclaimedPaths: ReadonlyArray<string>;
    };
    readonly totalBytes: number;
  };
  readonly items: ReadonlyArray<GcReclaimedItem>;
  readonly estimatedFreedBytes: number;
  readonly freedBytes: number;
  readonly warnings: ReadonlyArray<string>;
}

function formatHumanBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
}

function makeEmptyStatusStorageSummary(graceHours = 24): StatusStorageSummary {
  return {
    graceHours,
    store: {
      activeRevisions: 0,
      protectedGraceRevisions: 0,
      reclaimableRevisions: 0,
      totalRevisions: 0,
      totalBytes: 0,
      reclaimableBytes: 0,
    },
    repos: {
      totalBytes: 0,
      reclaimableBytes: 0,
      trees: { total: 0, active: 0, reclaimable: 0, totalBytes: 0, reclaimableBytes: 0 },
      subtrees: { total: 0, active: 0, reclaimable: 0, totalBytes: 0, reclaimableBytes: 0 },
      git: {
        total: 0,
        active: 0,
        reclaimable: 0,
        compactionsNeeded: 0,
        totalBytes: 0,
        reclaimableBytes: 0,
      },
    },
    release: {
      exists: false,
      totalBytes: 0,
      hasDevDependencies: false,
    },
    totalReclaimableBytes: 0,
  };
}

function extractStoreRevisionRootFromPath(
  candidatePath: string,
  storeRootVariants: ReadonlyArray<string>,
): string | null {
  const resolved = nodePath.resolve(candidatePath);
  for (const sr of storeRootVariants) {
    if (!isStrictDescendantPath(resolved, sr)) continue;
    const rel = nodePath.relative(sr, resolved);
    const parts = rel.split(nodePath.sep);
    if (parts.length < 3) continue;
    const [lib8, skillId, rev] = parts;
    if (
      !lib8 ||
      !skillId ||
      !rev ||
      lib8.startsWith(".") ||
      skillId.startsWith(".") ||
      rev.startsWith(".") ||
      STORE_STAGE_DIR_RE.test(rev)
    ) {
      continue;
    }
    return nodePath.join(sr, lib8, skillId, rev);
  }
  return null;
}

interface CollectedStoreReachabilityRoots {
  readonly protectedStoreDirs: Set<string>;
  readonly catalogRevisionsCount: number;
  readonly symlinkTargetsCount: number;
  readonly managedCopyTargetsCount: number;
  readonly activeRepoSourcesCount: number;
  readonly activeRepoCommits: ReadonlyArray<{
    readonly repoUrl: string;
    readonly commitSha: string;
  }>;
  readonly catalogHasLibraries: boolean;
  readonly incompleteRootScanReasons: ReadonlyArray<string>;
}

function isIgnorableMissingFsError(err: unknown): boolean {
  const code =
    err && typeof err === "object" && "code" in err ? String((err as { code?: unknown }).code) : "";
  return code === "ENOENT" || code === "ENOTDIR";
}

async function collectStoreReachabilityRoots(args: {
  readonly store: StoreService;
  readonly config: ConfigFile;
  readonly catalog: CatalogDocument;
  readonly exportTargets: ReadonlyArray<ExportTarget>;
  readonly hasIncludeExportErrors?: boolean;
}): Promise<CollectedStoreReachabilityRoots> {
  const { store, config, catalog, exportTargets } = args;
  const incompleteRootScanReasons: string[] = [];
  if (args.hasIncludeExportErrors) {
    incompleteRootScanReasons.push("include_exports failed to load");
  }
  const resolvedStoreRoot = nodePath.resolve(store.paths.storeRoot);
  const realStoreRoot = await fsp.realpath(resolvedStoreRoot).catch(() => resolvedStoreRoot);
  const storeRootVariants = Array.from(new Set([resolvedStoreRoot, realStoreRoot]));
  const existingLib8Dirs = (
    await fsp.readdir(resolvedStoreRoot, { withFileTypes: true }).catch((err) => {
      if (!isIgnorableMissingFsError(err)) {
        incompleteRootScanReasons.push(
          `storeRoot(${String((err as { code?: string })?.code ?? err)})`,
        );
      }
      return [];
    })
  )
    .filter((e) => e.isDirectory() && !e.name.startsWith("."))
    .map((e) => e.name);

  const protectedStoreDirs = new Set<string>();
  const addProtectedDir = async (dirPath: string): Promise<boolean> => {
    const resolved = nodePath.resolve(dirPath);
    protectedStoreDirs.add(resolved);
    const real = await fsp.realpath(resolved).catch(() => null);
    if (real) protectedStoreDirs.add(real);
    const extractedResolved = extractStoreRevisionRootFromPath(resolved, storeRootVariants);
    if (extractedResolved) {
      protectedStoreDirs.add(extractedResolved);
      const realExtracted = await fsp.realpath(extractedResolved).catch(() => null);
      if (realExtracted) protectedStoreDirs.add(realExtracted);
    }
    if (real) {
      const extractedReal = extractStoreRevisionRootFromPath(real, storeRootVariants);
      if (extractedReal) protectedStoreDirs.add(extractedReal);
    }
    return Boolean(
      extractedResolved || (real && extractStoreRevisionRootFromPath(real, storeRootVariants)),
    );
  };

  const catalogRevSet = new Set<string>();
  for (const e of catalog.entries) {
    if (e.libraryId && e.skillId && e.effectiveRev) {
      const dir = store.getStoreSkillDir(e.libraryId, e.skillId, e.effectiveRev);
      catalogRevSet.add(nodePath.resolve(dir));
      await addProtectedDir(dir);
    }
    if (e.materializedPath) {
      catalogRevSet.add(nodePath.resolve(e.materializedPath));
      await addProtectedDir(e.materializedPath);
    }
  }
  try {
    const rawManifest = JSON.parse(
      await fsp.readFile(store.paths.manifestPath, "utf8"),
    ) as Partial<SkillManifestDocument>;
    const manLibId =
      typeof rawManifest.libraryId === "string" && rawManifest.libraryId.trim()
        ? normalizeUuid(rawManifest.libraryId)
        : null;
    for (const sk of rawManifest.skills ?? []) {
      if (!sk || typeof sk !== "object") continue;
      if (manLibId && typeof sk.id === "string" && typeof sk.effectiveRev === "string") {
        const dir = store.getStoreSkillDir(manLibId, sk.id, sk.effectiveRev);
        catalogRevSet.add(nodePath.resolve(dir));
        await addProtectedDir(dir);
      }
      if (typeof sk.materializedPath === "string" && sk.materializedPath.trim()) {
        catalogRevSet.add(nodePath.resolve(sk.materializedPath));
        await addProtectedDir(sk.materializedPath);
      }
    }
  } catch (err) {
    if (!isIgnorableMissingFsError(err)) {
      incompleteRootScanReasons.push(
        `manifest.json(${String((err as { code?: string })?.code ?? "parse_error")})`,
      );
    }
  }

  const symlinkRevDirs = new Set<string>();
  const managedCopyRevDirs = new Set<string>();

  const inspectConsumerEntry = async (entryPath: string): Promise<void> => {
    const lst = await fsp.lstat(entryPath).catch((err) => {
      if (!isIgnorableMissingFsError(err)) {
        incompleteRootScanReasons.push(
          `lstat:${entryPath}(${String((err as { code?: string })?.code ?? err)})`,
        );
      }
      return null;
    });
    if (!lst) return;
    if (lst.isSymbolicLink()) {
      const rawLink = await fsp.readlink(entryPath).catch((err) => {
        const code = String((err as { code?: string })?.code ?? "");
        if (!isIgnorableMissingFsError(err) && code !== "EINVAL") {
          incompleteRootScanReasons.push(`readlink:${entryPath}(${code || String(err)})`);
        }
        return "";
      });
      if (rawLink) {
        const resolvedLink = nodePath.resolve(nodePath.dirname(entryPath), rawLink);
        const revRoot = extractStoreRevisionRootFromPath(resolvedLink, storeRootVariants);
        if (revRoot) {
          symlinkRevDirs.add(revRoot);
          await addProtectedDir(revRoot);
        }
      }
      const realTarget = await fsp.realpath(entryPath).catch(() => "");
      if (realTarget) {
        const revRoot = extractStoreRevisionRootFromPath(realTarget, storeRootVariants);
        if (revRoot) {
          symlinkRevDirs.add(revRoot);
          await addProtectedDir(revRoot);
        }
      }
      return;
    }
    if (!lst.isDirectory()) return;
    const markerPath = nodePath.join(entryPath, ".ntn-managed-copy.json");
    const rawMarker = await fsp.readFile(markerPath, "utf8").catch((err) => {
      if (!isIgnorableMissingFsError(err)) {
        incompleteRootScanReasons.push(
          `managed_copy_marker:${markerPath}(${String((err as { code?: string })?.code ?? err)})`,
        );
      }
      return null;
    });
    if (!rawMarker) return;
    try {
      const parsed = JSON.parse(rawMarker) as Partial<ManagedCopyMarker>;
      if (
        typeof parsed.skillId === "string" &&
        parsed.skillId.trim() &&
        typeof parsed.effectiveRev === "string" &&
        parsed.effectiveRev.trim() &&
        !parsed.bundled
      ) {
        const normSid = normalizeUuid(parsed.skillId.trim());
        const rev = parsed.effectiveRev.trim();
        for (const lib8 of existingLib8Dirs) {
          const candidate = nodePath.join(resolvedStoreRoot, lib8, normSid, rev);
          managedCopyRevDirs.add(candidate);
          await addProtectedDir(candidate);
        }
      }
    } catch {
      incompleteRootScanReasons.push(`managed_copy_marker:${markerPath}(invalid_json)`);
    }
  };

  const scanFlatSkillDir = async (dirPath: string): Promise<void> => {
    const names = await fsp.readdir(dirPath).catch((err) => {
      if (!isIgnorableMissingFsError(err)) {
        incompleteRootScanReasons.push(
          `readdir:${dirPath}(${String((err as { code?: string })?.code ?? err)})`,
        );
      }
      return [] as string[];
    });
    await Promise.all(names.map((name) => inspectConsumerEntry(nodePath.join(dirPath, name))));
  };

  await scanFlatSkillDir(store.paths.byNameRoot);
  const bySourceSubdirs = await fsp
    .readdir(store.paths.bySourceRoot, { withFileTypes: true })
    .catch((err) => {
      if (!isIgnorableMissingFsError(err)) {
        incompleteRootScanReasons.push(
          `readdir:${store.paths.bySourceRoot}(${String((err as { code?: string })?.code ?? err)})`,
        );
      }
      return [];
    });
  await Promise.all(
    bySourceSubdirs
      .filter((e) => e.isDirectory() && !e.name.startsWith("."))
      .map((e) => scanFlatSkillDir(nodePath.join(store.paths.bySourceRoot, e.name))),
  );

  const bypassDirs = await resolveBypassHostAuditDirs({
    configuredExportDirs: exportTargets.map((t) => t.dir),
    ...(config.extra_audit_dirs ? { extraAuditDirs: config.extra_audit_dirs } : {}),
    ...(config.auto_audit_host_dirs !== undefined
      ? { autoAuditHostDirs: config.auto_audit_host_dirs }
      : {}),
  });
  const allConsumerDirs = new Set<string>([
    ...exportTargets.map((t) => resolveHomePath(t.dir)),
    ...bypassDirs.filter((b) => b.exists).map((b) => b.resolvedDir),
  ]);
  await Promise.all([...allConsumerDirs].map((dir) => scanFlatSkillDir(dir)));

  let activeRepoSourcesCount = 0;
  const activeRepoCommits: Array<{ readonly repoUrl: string; readonly commitSha: string }> = [];
  const catalogLibStates = Object.values(catalog.libraries);
  for (const libSnapshot of catalogLibStates) {
    for (const src of Object.values(libSnapshot.sources)) {
      if (src.enabled && src.repoUrl.trim()) {
        activeRepoSourcesCount++;
        activeRepoCommits.push(
          ...expandActiveRepoCommitVariants(src.repoUrl, src.pinnedCommit || ""),
        );
      }
    }
  }
  for (const ce of catalog.entries) {
    if (ce.originRepoUrl && ce.originPinnedCommit) {
      activeRepoCommits.push(
        ...expandActiveRepoCommitVariants(ce.originRepoUrl, ce.originPinnedCommit),
      );
    }
  }

  return {
    protectedStoreDirs,
    catalogRevisionsCount: catalogRevSet.size,
    symlinkTargetsCount: symlinkRevDirs.size,
    managedCopyTargetsCount: managedCopyRevDirs.size,
    activeRepoSourcesCount,
    activeRepoCommits,
    catalogHasLibraries: catalogLibStates.length > 0,
    incompleteRootScanReasons,
  };
}

function runStorageGcPass(args: {
  readonly store: StoreService;
  readonly config: ConfigFile;
  readonly catalog: CatalogDocument;
  readonly exportTargets: ReadonlyArray<ExportTarget>;
  readonly scopedLibraryId: string | null;
  readonly graceHours: number;
  readonly dryRun: boolean;
  readonly gitGc: boolean;
  readonly nowMs: number;
  readonly hasIncludeExportErrors?: boolean;
  readonly heldSyncLockNames?: ReadonlySet<string>;
  readonly skipSharedReposForLibraryScope?: boolean;
}): Effect.Effect<GcReport, StoreError> {
  return Effect.gen(function* () {
    const {
      store,
      config,
      catalog,
      exportTargets,
      scopedLibraryId,
      graceHours,
      dryRun,
      gitGc,
      nowMs,
    } = args;
    if (!dryRun) {
      yield* Effect.try({
        try: () => assertTestModeSafeTargetPath(store.paths.homeDir, "gc"),
        catch: (err) => new StoreError({ path: store.paths.homeDir, message: String(err) }),
      });
    }

    const storeGraceMs = graceHours * 3_600_000;
    const repoCacheGraceMs = Math.min(storeGraceMs, 3_600_000);
    const warnings: string[] = [];

    const [activeLocksDetected, roots] = yield* Effect.tryPromise({
      try: () =>
        Promise.all([
          inspectActiveDiskLocksReadOnly(store.paths.locksRoot, nowMs),
          collectStoreReachabilityRoots({
            store,
            config,
            catalog,
            exportTargets,
            ...(args.hasIncludeExportErrors ? { hasIncludeExportErrors: true } : {}),
          }),
        ]),
      catch: (err) => new StoreError({ message: `Failed collecting GC roots: ${String(err)}` }),
    });
    const activeLockSet = new Set(activeLocksDetected);
    const hasIncompleteRootScan = roots.incompleteRootScanReasons.length > 0;
    if (hasIncompleteRootScan) {
      warnings.push(
        `Incomplete reachability root scan (${roots.incompleteRootScanReasons.join("; ")}); skipped store/ revision eviction to prevent false reclamation.`,
      );
    }
    const heldSyncLockNames = args.heldSyncLockNames ?? new Set<string>();
    const blockingRepoLocks = activeLocksDetected.filter(
      (lk) =>
        lk.startsWith("upstream-") ||
        (!dryRun && lk.startsWith("sync-") && !heldSyncLockNames.has(lk)),
    );
    const skipSharedReposEviction =
      blockingRepoLocks.length > 0 || (!dryRun && Boolean(args.skipSharedReposForLibraryScope));
    if (blockingRepoLocks.length > 0) {
      warnings.push(
        `Active concurrent lock(s) [${blockingRepoLocks.join(", ")}] detected; deferred shared repos/ cache eviction.`,
      );
    } else if (!dryRun && args.skipSharedReposForLibraryScope) {
      warnings.push(
        "Library-scoped GC on a multi-library configuration only locks the target library; deferred shared repos/ cache eviction.",
      );
    }

    const items: GcReclaimedItem[] = [];
    let storeTotalRevisions = 0;
    let storeActiveRevisions = 0;
    let storeProtectedGraceRevisions = 0;
    let storeOrphanRevisions = 0;
    let storeOrphanStagingDirs = 0;
    let storeTotalBytes = 0;
    let storeOrphanBytes = 0;
    const storeReclaimedPaths: string[] = [];

    let treesTotal = 0;
    let treesActive = 0;
    let treesProtectedGrace = 0;
    let treesOrphan = 0;
    let treesTotalBytes = 0;
    let treesOrphanBytes = 0;
    const treesReclaimedPaths: string[] = [];

    let subTotal = 0;
    let subActive = 0;
    let subProtectedGrace = 0;
    let subOrphan = 0;
    let subTotalBytes = 0;
    let subOrphanBytes = 0;
    const subReclaimedPaths: string[] = [];

    let gitTotal = 0;
    let gitActive = 0;
    let gitProtectedGrace = 0;
    let gitOrphan = 0;
    let gitTotalBytes = 0;
    let gitOrphanBytes = 0;
    let gitCompactionsNeeded = 0;
    let gitCompactedCount = 0;
    let gitCompactedFreedBytes = 0;
    let estimatedGitCompactionBytes = 0;
    const gitReclaimedPaths: string[] = [];
    const gitCompactions: GcGitCompactionItem[] = [];

    let tmpOrphan = 0;
    let tmpOrphanBytes = 0;
    const tmpReclaimedPaths: string[] = [];

    const pendingGitCompactions: Array<{
      readonly key: string;
      readonly dir: string;
      readonly realDir: string;
      readonly activeShas: ReadonlySet<string>;
    }> = [];

    yield* Effect.tryPromise({
      try: async () => {
        const scopedLib8 = scopedLibraryId ? libShortHash(scopedLibraryId) : null;

        const legacyStagingRoot = nodePath.join(store.paths.storeRoot, ".staging");
        for (const stgName of await fsp.readdir(legacyStagingRoot).catch(() => [] as string[])) {
          const fullStg = nodePath.join(legacyStagingRoot, stgName);
          const stStg = await fsp.lstat(fullStg).catch(() => null);
          if (!stStg) continue;
          const pidMatch = stgName.match(/^pkg-(\d+)-/);
          if (pidMatch) {
            if (
              isProcessAlive(Number(pidMatch[1])) &&
              nowMs - stStg.mtimeMs < LIVE_PID_STAGE_MAX_AGE_MS
            ) {
              continue;
            }
          } else if (repoCacheGraceMs > 0 && nowMs - stStg.mtimeMs < repoCacheGraceMs) {
            continue;
          }
          const bytes = await measurePathBytes(fullStg);
          const realStg = await fsp.realpath(fullStg).catch(() => nodePath.resolve(fullStg));
          if (!dryRun) {
            await removeContainedInternalCachePath(fullStg, legacyStagingRoot);
          }
          storeOrphanStagingDirs++;
          storeOrphanBytes += bytes;
          storeReclaimedPaths.push(realStg);
          items.push({ category: "store_staging", path: realStg, bytes });
        }

        const libs = await fsp.readdir(store.paths.storeRoot).catch(() => [] as string[]);
        for (const lib8 of libs) {
          if (lib8.startsWith(".")) continue;
          if (scopedLib8 && lib8 !== scopedLib8) continue;
          const libDir = nodePath.join(store.paths.storeRoot, lib8);
          const stLib = await fsp.lstat(libDir).catch(() => null);
          if (!stLib?.isDirectory() || stLib.isSymbolicLink()) continue;

          const skillIds = await fsp.readdir(libDir).catch(() => [] as string[]);
          for (const sid of skillIds) {
            if (sid.startsWith(".")) continue;
            const skillDir = nodePath.join(libDir, sid);
            const stSkill = await fsp.lstat(skillDir).catch(() => null);
            if (!stSkill?.isDirectory() || stSkill.isSymbolicLink()) continue;

            const revs = await fsp.readdir(skillDir).catch(() => [] as string[]);
            for (const rev of revs) {
              if (rev.startsWith(".")) continue;
              const revDir = nodePath.join(skillDir, rev);
              const st = await fsp.lstat(revDir).catch(() => null);
              if (!st?.isDirectory()) continue;

              const stageMatch = rev.match(STORE_STAGE_DIR_RE);
              if (stageMatch) {
                const stagePid = Number(stageMatch[1]);
                const holderDead = !isProcessAlive(stagePid);
                if (holderDead || nowMs - st.mtimeMs >= LIVE_PID_STAGE_MAX_AGE_MS) {
                  const bytes = await measurePathBytes(revDir);
                  const realStage = await fsp
                    .realpath(revDir)
                    .catch(() => nodePath.resolve(revDir));
                  if (!dryRun) {
                    await removeContainedInternalCachePath(revDir, store.paths.storeRoot);
                  }
                  storeOrphanStagingDirs++;
                  storeOrphanBytes += bytes;
                  storeReclaimedPaths.push(realStage);
                  items.push({
                    category: "store_staging",
                    path: realStage,
                    bytes,
                    skillId: sid,
                  });
                }
                continue;
              }

              const bytes = await measurePathBytes(revDir);
              storeTotalRevisions++;
              storeTotalBytes += bytes;

              const resolvedRev = nodePath.resolve(revDir);
              const realRev = await fsp.realpath(revDir).catch(() => resolvedRev);
              const isProtectedRoot =
                roots.protectedStoreDirs.has(resolvedRev) || roots.protectedStoreDirs.has(realRev);
              if (isProtectedRoot) {
                storeActiveRevisions++;
                continue;
              }
              if (!roots.catalogHasLibraries || hasIncompleteRootScan) {
                storeProtectedGraceRevisions++;
                continue;
              }
              let effectiveMtimeMs = st.mtimeMs;
              if (st.mtimeMs > nowMs + 60_000) {
                try {
                  const rawMan = JSON.parse(
                    await fsp.readFile(nodePath.join(revDir, ".ntn-manifest.json"), "utf8"),
                  ) as { publishedAt?: string };
                  if (rawMan.publishedAt) {
                    const parsedPub = Date.parse(rawMan.publishedAt);
                    if (!Number.isNaN(parsedPub)) effectiveMtimeMs = parsedPub;
                  }
                } catch {
                  // keep st.mtimeMs fallback
                }
              }
              if (storeGraceMs > 0 && nowMs - effectiveMtimeMs < storeGraceMs) {
                storeProtectedGraceRevisions++;
                continue;
              }

              if (!dryRun) {
                await removeContainedInternalCachePath(revDir, store.paths.storeRoot);
              }
              storeOrphanRevisions++;
              storeOrphanBytes += bytes;
              storeReclaimedPaths.push(realRev);
              items.push({
                category: "store_rev",
                path: realRev,
                bytes,
                skillId: sid,
                effectiveRev: rev,
              });
            }

            if (!dryRun) {
              const remaining = await fsp.readdir(skillDir).catch(() => null);
              if (remaining && remaining.length === 0) {
                await removeContainedInternalCachePath(skillDir, store.paths.storeRoot).catch(
                  () => undefined,
                );
              }
            }
          }
        }

        const treesRoot = nodePath.join(store.paths.reposRoot, "trees");
        const subtreesRoot = nodePath.join(store.paths.reposRoot, "subtrees");
        const gitRoot = nodePath.join(store.paths.reposRoot, "git");
        const tmpRoot = nodePath.join(store.paths.reposRoot, ".tmp");

        if (!roots.catalogHasLibraries || skipSharedReposEviction) {
          const [tNames, sNames, gNames] = await Promise.all([
            fsp.readdir(treesRoot).catch(() => [] as string[]),
            fsp.readdir(subtreesRoot).catch(() => [] as string[]),
            fsp.readdir(gitRoot).catch(() => [] as string[]),
          ]);
          const hasAnyCache =
            storeTotalRevisions > storeActiveRevisions ||
            tNames.some((n) => !n.startsWith(".")) ||
            sNames.some((n) => !n.startsWith(".")) ||
            gNames.some((n) => !n.startsWith("."));
          if (!roots.catalogHasLibraries && hasAnyCache) {
            warnings.push(
              "Catalog snapshot has no synced libraries; skipped unreferenced store/ and repos/ eviction until 'ntn-skills sync' populates catalog.json.",
            );
          }
          for (const n of tNames.filter((x) => !x.startsWith("."))) {
            const b = await measurePathBytes(nodePath.join(treesRoot, n));
            treesTotal++;
            treesActive++;
            treesTotalBytes += b;
          }
          for (const n of sNames.filter((x) => !x.startsWith("."))) {
            const b = await measurePathBytes(nodePath.join(subtreesRoot, n));
            subTotal++;
            subActive++;
            subTotalBytes += b;
          }
          for (const n of gNames.filter((x) => !x.startsWith("."))) {
            const b = await measurePathBytes(nodePath.join(gitRoot, n));
            gitTotal++;
            gitActive++;
            gitTotalBytes += b;
          }
          return;
        }

        const protectedTreeKeys = new Set<string>();
        const protectedSubtreePrefixes = new Set<string>();
        const protectedGitKeys = new Set<string>();
        const activeCommitsByGitKey = new Map<string, Set<string>>();

        for (const rc of roots.activeRepoCommits) {
          const repoUrl = rc.repoUrl.trim();
          const commitSha = rc.commitSha.trim();
          if (!repoUrl) continue;
          const gKey16 = repoGitCacheKey(repoUrl);
          const gKey20 = sha256Hex(repoUrl).slice(0, 20);
          protectedGitKeys.add(gKey16);
          protectedGitKeys.add(gKey20);
          if (commitSha) {
            protectedTreeKeys.add(sha256Hex(`${repoUrl}@${commitSha}`).slice(0, 24));
            protectedSubtreePrefixes.add(
              `${sha256Hex(repoUrl).slice(0, 12)}-${commitSha.slice(0, 16)}-`,
            );
            for (const gk of [gKey16, gKey20]) {
              let bucket = activeCommitsByGitKey.get(gk);
              if (!bucket) {
                bucket = new Set<string>();
                activeCommitsByGitKey.set(gk, bucket);
              }
              bucket.add(commitSha.toLowerCase());
            }
          }
        }

        for (const name of await fsp.readdir(treesRoot).catch(() => [] as string[])) {
          if (name.startsWith(".")) continue;
          const full = nodePath.join(treesRoot, name);
          const st = await fsp.lstat(full).catch(() => null);
          if (!st || (!st.isDirectory() && !st.isSymbolicLink())) continue;
          const bytes = await measurePathBytes(full);
          treesTotal++;
          treesTotalBytes += bytes;
          if (protectedTreeKeys.has(name)) {
            treesActive++;
            continue;
          }
          if (repoCacheGraceMs > 0 && nowMs - st.mtimeMs < repoCacheGraceMs) {
            treesProtectedGrace++;
            continue;
          }
          const real = st.isSymbolicLink()
            ? nodePath.resolve(full)
            : await fsp.realpath(full).catch(() => nodePath.resolve(full));
          if (!dryRun) {
            await removeContainedInternalCachePath(full, treesRoot);
          }
          treesOrphan++;
          treesOrphanBytes += bytes;
          treesReclaimedPaths.push(real);
          items.push({ category: "repo_tree", path: real, bytes });
        }

        for (const name of await fsp.readdir(subtreesRoot).catch(() => [] as string[])) {
          if (name.startsWith(".")) continue;
          const full = nodePath.join(subtreesRoot, name);
          const st = await fsp.lstat(full).catch(() => null);
          if (!st || (!st.isDirectory() && !st.isSymbolicLink())) continue;
          const bytes = await measurePathBytes(full);
          subTotal++;
          subTotalBytes += bytes;
          let isProtected = false;
          for (const pref of protectedSubtreePrefixes) {
            if (name.startsWith(pref)) {
              isProtected = true;
              break;
            }
          }
          if (isProtected) {
            subActive++;
            continue;
          }
          if (repoCacheGraceMs > 0 && nowMs - st.mtimeMs < repoCacheGraceMs) {
            subProtectedGrace++;
            continue;
          }
          const real = st.isSymbolicLink()
            ? nodePath.resolve(full)
            : await fsp.realpath(full).catch(() => nodePath.resolve(full));
          if (!dryRun) {
            await removeContainedInternalCachePath(full, subtreesRoot);
          }
          subOrphan++;
          subOrphanBytes += bytes;
          subReclaimedPaths.push(real);
          items.push({ category: "repo_subtree", path: real, bytes });
        }

        for (const name of await fsp.readdir(gitRoot).catch(() => [] as string[])) {
          if (name.startsWith(".")) continue;
          const full = nodePath.join(gitRoot, name);
          const st = await fsp.lstat(full).catch(() => null);
          if (!st?.isDirectory()) continue;
          const bytes = await measurePathBytes(full);
          gitTotal++;
          gitTotalBytes += bytes;
          const real = await fsp.realpath(full).catch(() => nodePath.resolve(full));
          const repoLocked = activeLockSet.has(`repo-git-${name}`);

          if (protectedGitKeys.has(name)) {
            gitActive++;
            const activeShas = activeCommitsByGitKey.get(name) ?? new Set<string>();
            const gitInsp = await inspectRepoGitBareCacheReadOnly({
              gitDir: full,
              activeCommitShas: activeShas,
              nowMs,
              garbageGraceMs: repoCacheGraceMs,
            });
            if (gitInsp.needsCompaction) {
              gitCompactionsNeeded++;
              if (dryRun || !gitGc || repoLocked) {
                estimatedGitCompactionBytes += gitInsp.packGarbageBytes;
                gitCompactions.push({
                  key: name,
                  path: real,
                  bytesBefore: bytes,
                  bytesAfter: Math.max(0, bytes - gitInsp.packGarbageBytes),
                  freedBytes: gitInsp.packGarbageBytes,
                  compacted: false,
                });
              } else {
                pendingGitCompactions.push({
                  key: name,
                  dir: full,
                  realDir: real,
                  activeShas,
                });
              }
            }
            continue;
          }

          if (repoLocked || (repoCacheGraceMs > 0 && nowMs - st.mtimeMs < repoCacheGraceMs)) {
            gitProtectedGrace++;
            continue;
          }
          if (!dryRun) {
            await removeContainedInternalCachePath(full, gitRoot);
          }
          gitOrphan++;
          gitOrphanBytes += bytes;
          gitReclaimedPaths.push(real);
          items.push({ category: "repo_git", path: real, bytes });
        }

        for (const name of await fsp.readdir(tmpRoot).catch(() => [] as string[])) {
          const full = nodePath.join(tmpRoot, name);
          const st = await fsp.lstat(full).catch(() => null);
          if (!st) continue;
          const pidMatch = name.match(DEAD_PROC_TMP_RE);
          if (pidMatch) {
            if (
              isProcessAlive(Number(pidMatch[1])) &&
              nowMs - st.mtimeMs < LIVE_PID_STAGE_MAX_AGE_MS
            ) {
              continue;
            }
          } else if (repoCacheGraceMs > 0 && nowMs - st.mtimeMs < repoCacheGraceMs) {
            continue;
          }
          const bytes = await measurePathBytes(full);
          const real = await fsp.realpath(full).catch(() => nodePath.resolve(full));
          if (!dryRun) {
            await removeContainedInternalCachePath(full, tmpRoot);
          }
          tmpOrphan++;
          tmpOrphanBytes += bytes;
          tmpReclaimedPaths.push(real);
          items.push({ category: "repo_tmp", path: real, bytes });
        }
      },
      catch: (err) => new StoreError({ message: `Storage GC sweep failed: ${String(err)}` }),
    });

    if (!dryRun && gitGc && pendingGitCompactions.length > 0) {
      const gitRoot = nodePath.join(store.paths.reposRoot, "git");
      for (const item of pendingGitCompactions) {
        const compRes = yield* store
          .withExclusiveLock(
            `repo-git-${item.key}`,
            Effect.tryPromise({
              try: () =>
                compactRepoGitBareCache({
                  gitDir: item.dir,
                  reposGitRoot: gitRoot,
                  activeCommitShas: item.activeShas,
                  nowMs,
                  garbageGraceMs: repoCacheGraceMs,
                }),
              catch: (err) =>
                new StoreError({
                  path: item.dir,
                  message: `Failed compacting bare git cache ${item.key}: ${String(err)}`,
                }),
            }),
            120_000,
          )
          .pipe(
            Effect.catch((err) => {
              warnings.push(err.message);
              return Effect.succeed(null);
            }),
          );
        if (compRes) {
          if (compRes.compacted) gitCompactedCount++;
          gitCompactedFreedBytes += compRes.freedBytes;
          gitTotalBytes = Math.max(0, gitTotalBytes - compRes.freedBytes);
          gitCompactions.push({
            key: item.key,
            path: item.realDir,
            bytesBefore: compRes.bytesBefore,
            bytesAfter: compRes.bytesAfter,
            freedBytes: compRes.freedBytes,
            compacted: compRes.compacted,
          });
        }
      }
    }

    const directOrphanBytes =
      storeOrphanBytes + treesOrphanBytes + subOrphanBytes + gitOrphanBytes + tmpOrphanBytes;
    const freedBytes = dryRun ? 0 : directOrphanBytes + gitCompactedFreedBytes;
    const estimatedFreedBytes = dryRun
      ? directOrphanBytes + estimatedGitCompactionBytes
      : freedBytes;

    return {
      dryRun,
      libraryId: scopedLibraryId,
      graceHours,
      activeLocksDetected,
      roots: {
        catalogRevisions: roots.catalogRevisionsCount,
        symlinkTargets: roots.symlinkTargetsCount,
        managedCopyTargets: roots.managedCopyTargetsCount,
        totalProtectedStoreDirs: roots.protectedStoreDirs.size,
        activeRepoSources: roots.activeRepoSourcesCount,
        activeRepoCommits: roots.activeRepoCommits.length,
      },
      store: {
        totalRevisions: storeTotalRevisions,
        activeRevisions: storeActiveRevisions,
        protectedGraceRevisions: storeProtectedGraceRevisions,
        orphanRevisions: storeOrphanRevisions,
        orphanStagingDirs: storeOrphanStagingDirs,
        totalBytes: storeTotalBytes,
        orphanBytes: storeOrphanBytes,
        reclaimedPaths: storeReclaimedPaths,
      },
      repos: {
        trees: {
          total: treesTotal,
          active: treesActive,
          protectedGrace: treesProtectedGrace,
          orphan: treesOrphan,
          totalBytes: treesTotalBytes,
          orphanBytes: treesOrphanBytes,
          reclaimedPaths: treesReclaimedPaths,
        },
        subtrees: {
          total: subTotal,
          active: subActive,
          protectedGrace: subProtectedGrace,
          orphan: subOrphan,
          totalBytes: subTotalBytes,
          orphanBytes: subOrphanBytes,
          reclaimedPaths: subReclaimedPaths,
        },
        git: {
          total: gitTotal,
          active: gitActive,
          protectedGrace: gitProtectedGrace,
          orphan: gitOrphan,
          totalBytes: gitTotalBytes,
          orphanBytes: gitOrphanBytes,
          compactionsNeeded: gitCompactionsNeeded,
          compacted: gitCompactedCount,
          compactedFreedBytes: gitCompactedFreedBytes,
          reclaimedPaths: gitReclaimedPaths,
          compactions: gitCompactions,
        },
        tmp: {
          orphan: tmpOrphan,
          orphanBytes: tmpOrphanBytes,
          reclaimedPaths: tmpReclaimedPaths,
        },
        totalBytes: treesTotalBytes + subTotalBytes + gitTotalBytes,
      },
      items,
      estimatedFreedBytes,
      freedBytes,
      warnings,
    };
  });
}

function summarizeStorageOffline(args: {
  readonly store: StoreService;
  readonly config: ConfigFile;
  readonly catalog: CatalogDocument;
  readonly resolvedExports: ReadonlyArray<ExportTarget>;
  readonly nowMs: number;
  readonly libraryId?: string;
  readonly graceHours?: number;
  readonly hasIncludeExportErrors?: boolean;
}): Effect.Effect<StatusStorageSummary, StoreError> {
  return Effect.gen(function* () {
    const graceHours = args.graceHours ?? 24;
    const gcPreview = yield* runStorageGcPass({
      store: args.store,
      config: args.config,
      catalog: args.catalog,
      exportTargets: args.resolvedExports,
      scopedLibraryId: args.libraryId ? normalizeUuid(args.libraryId) : null,
      graceHours,
      dryRun: true,
      gitGc: true,
      nowMs: args.nowMs,
      ...(args.hasIncludeExportErrors ? { hasIncludeExportErrors: true } : {}),
    });
    const releaseDir = nodePath.join(args.store.paths.homeDir, "release");
    const releaseInfo = yield* Effect.tryPromise({
      try: async () => {
        const st = await fsp.lstat(releaseDir).catch(() => null);
        if (!st?.isDirectory()) {
          return { exists: false, totalBytes: 0, hasDevDependencies: false };
        }
        const [totalBytes, hasTs, hasBiome] = await Promise.all([
          measurePathBytes(releaseDir),
          fsp
            .lstat(nodePath.join(releaseDir, "node_modules", "typescript"))
            .then(() => true)
            .catch(() => false),
          fsp
            .lstat(nodePath.join(releaseDir, "node_modules", "@biomejs"))
            .then(() => true)
            .catch(() => false),
        ]);
        return {
          exists: true,
          totalBytes,
          hasDevDependencies: hasTs || hasBiome,
        };
      },
      catch: () => new StoreError({ path: releaseDir, message: "Failed reading release dir" }),
    }).pipe(
      Effect.catch(() =>
        Effect.succeed({ exists: false, totalBytes: 0, hasDevDependencies: false }),
      ),
    );

    const gitGarbageBytes = gcPreview.repos.git.compactions.reduce(
      (sum, c) => sum + c.freedBytes,
      0,
    );
    const reposReclaimableBytes =
      gcPreview.repos.trees.orphanBytes +
      gcPreview.repos.subtrees.orphanBytes +
      gcPreview.repos.git.orphanBytes +
      gcPreview.repos.tmp.orphanBytes +
      gitGarbageBytes;

    return {
      graceHours,
      store: {
        activeRevisions: gcPreview.store.activeRevisions,
        protectedGraceRevisions: gcPreview.store.protectedGraceRevisions,
        reclaimableRevisions: gcPreview.store.orphanRevisions,
        totalRevisions: gcPreview.store.totalRevisions,
        totalBytes: gcPreview.store.totalBytes,
        reclaimableBytes: gcPreview.store.orphanBytes,
      },
      repos: {
        totalBytes: gcPreview.repos.totalBytes,
        reclaimableBytes: reposReclaimableBytes,
        trees: {
          total: gcPreview.repos.trees.total,
          active: gcPreview.repos.trees.active + gcPreview.repos.trees.protectedGrace,
          reclaimable: gcPreview.repos.trees.orphan,
          totalBytes: gcPreview.repos.trees.totalBytes,
          reclaimableBytes: gcPreview.repos.trees.orphanBytes,
        },
        subtrees: {
          total: gcPreview.repos.subtrees.total,
          active: gcPreview.repos.subtrees.active + gcPreview.repos.subtrees.protectedGrace,
          reclaimable: gcPreview.repos.subtrees.orphan,
          totalBytes: gcPreview.repos.subtrees.totalBytes,
          reclaimableBytes: gcPreview.repos.subtrees.orphanBytes,
        },
        git: {
          total: gcPreview.repos.git.total,
          active: gcPreview.repos.git.active + gcPreview.repos.git.protectedGrace,
          reclaimable: gcPreview.repos.git.orphan,
          compactionsNeeded: gcPreview.repos.git.compactionsNeeded,
          totalBytes: gcPreview.repos.git.totalBytes,
          reclaimableBytes: gcPreview.repos.git.orphanBytes + gitGarbageBytes,
        },
      },
      release: releaseInfo,
      totalReclaimableBytes: gcPreview.estimatedFreedBytes,
    };
  });
}

export function gcCommand(
  options?: GcCommandOptions,
): Effect.Effect<GcReport, ConfigError | StoreError, StorePort> {
  return Effect.gen(function* () {
    const graceHours = options?.graceHours ?? 24;
    if (!Number.isFinite(graceHours) || graceHours < 0) {
      return yield* Effect.fail(
        new ConfigError({
          message: `Invalid --grace-hours '${String(options?.graceHours)}': expected a finite non-negative number.`,
        }),
      );
    }
    const dryRun = Boolean(options?.dryRun);
    const gitGc = options?.gitGc ?? true;
    const store = yield* StorePort;
    const config = yield* store.readConfig();
    const resolvedExports = yield* resolveConfiguredExports(config, store.paths.configPath);
    const exportTargets = resolvedExports.targets.map((r) => r.target);
    const scopedLibraryId = options?.libraryId ? normalizeUuid(options.libraryId) : null;

    if (dryRun) {
      const catalog = yield* store.readCatalog();
      const nowMs = options?.nowMs ?? (yield* Clock.currentTimeMillis);
      const rep = yield* runStorageGcPass({
        store,
        config,
        catalog,
        exportTargets,
        scopedLibraryId,
        graceHours,
        dryRun: true,
        gitGc,
        nowMs,
        ...(resolvedExports.hasIncludeErrors ? { hasIncludeExportErrors: true } : {}),
      });
      return {
        ...rep,
        warnings: [...resolvedExports.warnings, ...rep.warnings],
      };
    }

    const initialCatalog = yield* store.readCatalog();
    const allKnownLibraryIds = Array.from(
      new Set(
        [
          config.default_library,
          ...Object.keys(config.libraries ?? {}),
          ...Object.keys(initialCatalog.libraries),
        ]
          .map((id) => id?.trim())
          .filter((id): id is string => Boolean(id))
          .map(normalizeUuid),
      ),
    ).sort((a, b) => a.localeCompare(b));
    const lockLibraryIds = Array.from(
      new Set(
        (scopedLibraryId ? [scopedLibraryId] : allKnownLibraryIds)
          .map((id) => id?.trim())
          .filter((id): id is string => Boolean(id))
          .map(normalizeUuid),
      ),
    ).sort((a, b) => a.localeCompare(b));
    const heldSyncLockNames = new Set(lockLibraryIds.map((id) => formatLibrarySyncLockName(id)));

    const executeLocked = Effect.gen(function* () {
      const freshCatalog = yield* store.readCatalog();
      const freshConfig = yield* store.readConfig();
      const freshExports = yield* resolveConfiguredExports(freshConfig, store.paths.configPath);
      const freshKnownLibraryIds = new Set(
        [
          freshConfig.default_library,
          ...Object.keys(freshConfig.libraries ?? {}),
          ...Object.keys(freshCatalog.libraries),
        ]
          .map((id) => id?.trim())
          .filter((id): id is string => Boolean(id))
          .map(normalizeUuid),
      );
      const skipSharedReposForLibraryScope = Boolean(
        scopedLibraryId && Array.from(freshKnownLibraryIds).some((id) => id !== scopedLibraryId),
      );
      const nowMs = options?.nowMs ?? (yield* Clock.currentTimeMillis);
      const rep = yield* runStorageGcPass({
        store,
        config: freshConfig,
        catalog: freshCatalog,
        exportTargets: freshExports.targets.map((r) => r.target),
        scopedLibraryId,
        graceHours,
        dryRun: false,
        gitGc,
        nowMs,
        ...(freshExports.hasIncludeErrors ? { hasIncludeExportErrors: true } : {}),
        heldSyncLockNames,
        skipSharedReposForLibraryScope,
      });
      return {
        ...rep,
        warnings: [...freshExports.warnings, ...rep.warnings],
      };
    });

    return yield* lockLibraryIds.reduceRight(
      (acc, libId) => store.withLibrarySyncLock(libId, acc, 60_000),
      executeLocked,
    );
  });
}

export interface ConfigShowCommandOptions {
  readonly libraryId?: string;
}

export interface ConfigShowReport {
  readonly configPath: string;
  readonly activeLibraryId: string;
  readonly routingHygiene: RoutingHygieneMode;
  readonly effectiveProfiles: ReadonlyArray<string>;
  readonly prefetch: NonNullable<ConfigFile["prefetch"]>;
  readonly exportIgnore: ReadonlyArray<string>;
  readonly config: ConfigFile;
  readonly resolvedExports: ReadonlyArray<ResolvedExportTarget>;
  readonly warnings: ReadonlyArray<string>;
}

export function configShowCommand(
  args?: ConfigShowCommandOptions,
): Effect.Effect<ConfigShowReport, ConfigError, StorePort> {
  return Effect.gen(function* () {
    const store = yield* StorePort;
    const config = yield* store.readConfig();
    const resolvedCtx = resolveLibraryContext(config, args?.libraryId);
    const activeLibraryId =
      resolvedCtx?.libraryId ??
      normalizeUuid(args?.libraryId ?? process.env.NTN_SKILLS_LIBRARY ?? config.default_library);
    const resolvedExports = yield* resolveConfiguredExports(config, store.paths.configPath);
    return {
      configPath: store.paths.configPath,
      activeLibraryId,
      routingHygiene: config.routing_hygiene ?? "auto",
      effectiveProfiles:
        config.profiles && config.profiles.length > 0 ? [...config.profiles] : ["default"],
      prefetch: config.prefetch ?? "discoverable",
      exportIgnore: [...(config.export_ignore ?? [])],
      config,
      resolvedExports: resolvedExports.targets,
      warnings: resolvedExports.warnings,
    };
  });
}

export interface UpdateConfigIgnoreOptions {
  readonly add?: ReadonlyArray<string>;
  readonly rm?: ReadonlyArray<string>;
  readonly target?: string;
  readonly noSync?: boolean;
  readonly dryRun?: boolean;
  readonly libraryId?: string;
}

export interface UpdateConfigIgnoreReport {
  readonly configPath: string;
  readonly scope: "global" | "target";
  readonly targetDir: string | null;
  readonly dryRun: boolean;
  readonly changed: boolean;
  readonly added: ReadonlyArray<string>;
  readonly removed: ReadonlyArray<string>;
  readonly patterns: ReadonlyArray<string>;
  readonly synced: boolean;
}

function validateIgnorePatternOrFail(rawPattern: string): Effect.Effect<string, ConfigError> {
  const trimmed = rawPattern.trim();
  if (!trimmed || trimmed === "." || trimmed === "..") {
    return Effect.fail(
      new ConfigError({
        message: `Invalid ignore pattern '${rawPattern}': pattern must be a non-empty skill basename or simple glob.`,
      }),
    );
  }
  if (trimmed.includes("/") || trimmed.includes("\\") || /\p{Control}/u.test(trimmed)) {
    return Effect.fail(
      new ConfigError({
        message: `Invalid ignore pattern '${rawPattern}': path separators ('/' or '\\') are not allowed; pass a basename or simple glob (e.g. 'ext-*' or 'ext-companion').`,
      }),
    );
  }
  return Effect.succeed(trimmed);
}

export function updateConfigIgnoreCommand(
  args: UpdateConfigIgnoreOptions,
): Effect.Effect<
  UpdateConfigIgnoreReport,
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
    const config = yield* store.readConfig();
    yield* assertWritableConfigOrFail(config, "config ignore");
    const isDryRun = Boolean(args.dryRun);

    const validatedAdd: string[] = [];
    for (const raw of args.add ?? []) {
      validatedAdd.push(yield* validateIgnorePatternOrFail(raw));
    }
    const validatedRm: string[] = [];
    for (const raw of args.rm ?? []) {
      validatedRm.push(yield* validateIgnorePatternOrFail(raw));
    }
    const rmLowerSet = new Set(validatedRm.map((p) => p.toLowerCase()));

    const targetRaw = args.target?.trim();
    if (targetRaw) {
      const parsedTarget = parseExportDirSpec(targetRaw);
      const targetResolvedAbs = resolveHomePath(parsedTarget.dir);
      const matchIdx = config.exports.findIndex((exp) => {
        const expParsed = parseExportDirSpec(exp.dir, exp.mode, exp.writable);
        return (
          expParsed.dir === parsedTarget.dir || resolveHomePath(expParsed.dir) === targetResolvedAbs
        );
      });
      if (matchIdx < 0) {
        const configuredDirs = config.exports.map((e) => e.dir);
        return yield* Effect.fail(
          new NotFoundError({
            entity: "export",
            target: targetRaw,
            message: `Export target '${targetRaw}' not found in ${store.paths.configPath} exports (${configuredDirs.join(", ") || "none"}).`,
          }),
        );
      }

      const targetExp = config.exports[matchIdx]!;
      const currentList = [...(targetExp.exclude ?? [])];
      const nextList: string[] = [];
      const seenLower = new Set<string>();
      const removed: string[] = [];
      const added: string[] = [];

      for (const existing of currentList) {
        const clean = existing.trim();
        if (!clean) continue;
        const low = clean.toLowerCase();
        if (rmLowerSet.has(low)) {
          if (!removed.some((r) => r.toLowerCase() === low)) removed.push(clean);
          continue;
        }
        if (!seenLower.has(low)) {
          seenLower.add(low);
          nextList.push(clean);
        }
      }
      for (const cand of validatedAdd) {
        const low = cand.toLowerCase();
        if (rmLowerSet.has(low)) continue;
        if (!seenLower.has(low)) {
          seenLower.add(low);
          nextList.push(cand);
          added.push(cand);
        }
      }

      const changed =
        nextList.length !== currentList.length || nextList.some((v, idx) => v !== currentList[idx]);
      let synced = false;
      if (changed && !isDryRun) {
        const nextExports = config.exports.map((exp, idx) => {
          if (idx !== matchIdx) return exp;
          const { exclude: _prevExclude, ...rest } = exp;
          return nextList.length > 0 ? { ...rest, exclude: nextList } : rest;
        });
        yield* store.writeConfig({
          ...config,
          exports: nextExports,
        });
        if (!args.noSync) {
          yield* syncCommand({
            ...(args.libraryId ? { libraryId: args.libraryId } : {}),
            dedupeWindowMs: 0,
          });
          synced = true;
        }
      }

      return {
        configPath: store.paths.configPath,
        scope: "target",
        targetDir: targetExp.dir,
        dryRun: isDryRun,
        changed,
        added,
        removed,
        patterns: nextList,
        synced,
      };
    }

    const currentGlobal = [...(config.export_ignore ?? [])];
    const nextGlobal: string[] = [];
    const seenLower = new Set<string>();
    const removed: string[] = [];
    const added: string[] = [];

    for (const existing of currentGlobal) {
      const clean = existing.trim();
      if (!clean) continue;
      const low = clean.toLowerCase();
      if (rmLowerSet.has(low)) {
        if (!removed.some((r) => r.toLowerCase() === low)) removed.push(clean);
        continue;
      }
      if (!seenLower.has(low)) {
        seenLower.add(low);
        nextGlobal.push(clean);
      }
    }
    for (const cand of validatedAdd) {
      const low = cand.toLowerCase();
      if (rmLowerSet.has(low)) continue;
      if (!seenLower.has(low)) {
        seenLower.add(low);
        nextGlobal.push(cand);
        added.push(cand);
      }
    }

    const changed =
      nextGlobal.length !== currentGlobal.length ||
      nextGlobal.some((v, idx) => v !== currentGlobal[idx]);
    let synced = false;
    if (changed && !isDryRun) {
      const { export_ignore: _prevIgnore, ...restConfig } = config;
      const nextConfig: ConfigFile =
        nextGlobal.length > 0 ? { ...restConfig, export_ignore: nextGlobal } : restConfig;
      yield* store.writeConfig(nextConfig);
      if (!args.noSync) {
        yield* syncCommand({
          ...(args.libraryId ? { libraryId: args.libraryId } : {}),
          dedupeWindowMs: 0,
        });
        synced = true;
      }
    }

    return {
      configPath: store.paths.configPath,
      scope: "global",
      targetDir: null,
      dryRun: isDryRun,
      changed,
      added,
      removed,
      patterns: nextGlobal,
      synced,
    };
  });
}

export type {
  ExportBrokenLinkItem,
  ExportCollidingItem,
  ExportCollisionClass,
  ExportDirtyManagedCopyItem,
  ExportExternalManagedItem,
  ExportIgnoredEntryItem,
  ExportRootsAuditSummary,
  ExportRootsAuditCounts,
  ExportShadowingItem,
  ExportUnmanagedNewDirItem,
  ExternalManagedFingerprint,
  LocalUpstreamHealthItem,
  OpenWorkdirsAuditSummary,
  ScheduledSyncLastReport,
  ScheduledUpstreamSummaryReport,
};
