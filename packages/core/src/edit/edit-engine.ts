import { randomUUID } from "node:crypto";
import * as fsp from "node:fs/promises";
import * as nodePath from "node:path";
import { Clock, Duration, Effect, Option, Schema } from "effect";
import {
  type AuthError,
  ConfigError,
  ConflictError,
  NotFoundError,
  type NotionApiError,
  type PreviewDriftError,
  StoreError,
  type UpstreamError,
  classifyErrorExitCode,
} from "../domain/errors.ts";
import {
  type FileRecord,
  type LibrarySnapshotState,
  type MaterializedFile,
  type SkillLifecycleStatus,
  type SkillRecord,
  type SkillVisibility,
  type SourcePolicy,
  type SourceRecord,
  type WorkBaselineFile,
  type WorkMeta,
  WorkMetaSchema,
  getConfiguredLocalUpstreams,
} from "../domain/models.ts";
import {
  IGNORED_MANAGED_COPY_BASENAMES,
  applyAuthoritativeFrontmatter,
  applyLocalPatchWithDiagnostics,
  assertWritableConfigOrFail,
  buildDisambiguatedSourceSlugMap,
  collectSkillRecordDirectAliases,
  computeSubtreeDigest,
  deriveDefaultSourceNameFromUrl,
  describeInvalidRootPrefix,
  expandActiveRepoCommitVariants,
  extractFileUrlPath,
  extractSubtreeDigestFromRevision,
  findSkillOrFail,
  formatQualifiedSkillCandidate,
  hasEmbeddedHttpCredentials,
  hydrateCatalogEntrySource,
  isPathWithinRootPrefixes,
  isSkillAndSourceEnabled,
  isValidSkillSlug,
  libShortHash,
  matchesProfiles,
  matchesSourceFilter,
  matchesStrictScopeSeed,
  normalizeGitRemoteUrl,
  normalizeOverlayFiles,
  normalizeRootPrefixSpec,
  normalizeSkillSlug,
  normalizeSourceSlug,
  normalizeUuid,
  parseExportDirSpec,
  parseLocalPatch,
  parseSkillFrontmatter,
  redactUrlCredentials,
  resolveCanonicalSkillName,
  resolveEntrySourceInfo,
  resolveStrictScopeOrFail,
  sha256Hex,
  splitScopedSkillTarget,
  stripLocalPatchAliasDirectives,
  updateLocalPatchAliases,
  validateLocalPatchSyntax,
} from "../domain/policy.ts";
import {
  decodeSupportingFilePayload,
  encodeSupportingFilePayload,
  isNotionMarkdownEquivalent,
  prepareSkillMarkdownForNotionBody,
} from "../notion/markdown-blocks.ts";
import { NotionPort } from "../notion/notion-client.ts";
import {
  type StorePaths,
  StorePort,
  assertTestModeSafeTargetPath,
  atomicWriteJson,
  currentHomeDir,
  moveToSystemTrash,
  pruneExpiredRepoTrees,
  resolveHomePath,
  resolveRealHostHomeDir,
} from "../store/store.ts";
import { appendSkillUsageEvent } from "../store/telemetry.ts";
import {
  type SyncReport,
  loadResolvedLibrary,
  loadSkillCommand,
  resolveConfiguredExports,
  resolveLogicalSkillDisplayDir,
  resolveOverlayBytes,
  syncCommand,
} from "../sync/sync-engine.ts";
import {
  type SkillReverseReferenceHit,
  auditSkillReverseReferencesOffline,
  detectExternalManagedFingerprint,
} from "../sync/workbench-audit.ts";
import { type DiscoveredRepoSkill, UpstreamPort } from "../upstream/upstream.ts";
import {
  LOCAL_UPSTREAM_SOURCE_PATH,
  ZERO_BASE_SHA256,
  isGitSourceBoundLocalUpstream,
  isLocalUpstreamSentinelSkill,
  matchesLocalUpstreamQuery,
  reconcileLocalUpstreamsCommand,
  resolveBoundLocalUpstreamDirectory,
} from "./local-upstreams.ts";
import {
  applyPlannedCleanPullDirectoryEffect,
  planCleanPullDirectoryEffect,
  resolveOwnedRepoCheckoutForSource,
} from "./provenance-migrate.ts";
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

function stripAliasesFromExtraFrontmatterLines(
  extraLines: ReadonlyArray<string>,
): ReadonlyArray<string> {
  const out: string[] = [];
  let i = 0;
  while (i < extraLines.length) {
    const line = extraLines[i]!;
    const m = line.match(/^aliases:\s*(.*)$/);
    if (m) {
      const val = (m[1] ?? "").trim();
      i++;
      if (!val) {
        while (i < extraLines.length && /^\s*-\s+/.test(extraLines[i]!)) {
          i++;
        }
      }
      continue;
    }
    out.push(line);
    i++;
  }
  return out;
}

export function retainUnabsorbedLocalPatchAliases(
  localPatchText: string,
  upstreamMarkdown: string | null | undefined,
): string {
  const patchAliases = parseLocalPatch(localPatchText).aliases;
  if (patchAliases.length === 0) return "";
  const upstreamAliases = new Set(
    upstreamMarkdown ? (parseSkillFrontmatter(upstreamMarkdown).aliases ?? []) : [],
  );
  const unabsorbed = patchAliases.filter((a) => !upstreamAliases.has(a));
  return unabsorbed.length > 0 ? updateLocalPatchAliases("", { add: unabsorbed }) : "";
}

export function bakeLocalPatchPreservingFrontmatter(
  rawMarkdown: string,
  patchSpec: string,
): string {
  const parsed = parseSkillFrontmatter(rawMarkdown);
  const patchAliases = parseLocalPatch(patchSpec).aliases;
  const patchedBody = applyLocalPatchWithDiagnostics(parsed.body, patchSpec).body;
  const cleanBody = patchedBody.replace(/^\n+/, "").replace(/\s+$/, "");
  if (!parsed.hasFrontmatter) {
    if (patchAliases.length === 0) {
      return patchedBody;
    }
    const fm = `---\naliases: [${patchAliases.map((a) => JSON.stringify(a)).join(", ")}]\n---`;
    return cleanBody.length > 0 ? `${fm}\n\n${cleanBody}\n` : `${fm}\n`;
  }
  const mergedAliases = [...new Set([...(parsed.aliases ?? []), ...patchAliases])];
  const keptExtra =
    patchAliases.length > 0
      ? stripAliasesFromExtraFrontmatterLines(parsed.extraLines)
      : parsed.extraLines;
  const headerLines = [
    "---",
    ...(parsed.name !== undefined ? [`name: ${JSON.stringify(parsed.name)}`] : []),
    ...(parsed.description !== undefined
      ? [`description: ${JSON.stringify(parsed.description)}`]
      : []),
    ...keptExtra,
    ...(patchAliases.length > 0 && mergedAliases.length > 0
      ? [`aliases: [${mergedAliases.map((a) => JSON.stringify(a)).join(", ")}]`]
      : []),
    "---",
  ];
  return cleanBody.length > 0
    ? `${headerLines.join("\n")}\n\n${cleanBody}\n`
    : `${headerLines.join("\n")}\n`;
}

export function getSkillFilesHydrated(args: {
  readonly filesDs: string;
  readonly skillId: string;
  readonly knownFiles?: Readonly<Record<string, FileRecord>> | null;
  readonly knownFileIds?: Iterable<string>;
}): Effect.Effect<ReadonlyArray<FileRecord>, NotionApiError | AuthError, NotionPort> {
  return Effect.gen(function* () {
    const notion = yield* NotionPort;
    const normSkillId = normalizeUuid(args.skillId);
    const queried = yield* notion.getSkillFiles({
      filesDs: args.filesDs,
      skillId: normSkillId,
    });
    const byId = new Map<string, FileRecord>();
    for (const qf of queried) byId.set(qf.id, qf);
    const candidateIds = new Set<string>();
    if (args.knownFiles) {
      for (const kf of Object.values(args.knownFiles)) {
        if (kf.skillId === normSkillId && !byId.has(kf.id)) {
          candidateIds.add(kf.id);
        }
      }
    }
    if (args.knownFileIds) {
      for (const rawId of args.knownFileIds) {
        const normId = normalizeUuid(rawId);
        if (normId && !byId.has(normId)) {
          candidateIds.add(normId);
        }
      }
    }
    for (const cid of candidateIds) {
      const verified = yield* notion
        .getFileRecord(cid)
        .pipe(
          Effect.catchTag("NotionApiError", (err) =>
            err.status === 404 || err.code === "object_not_found"
              ? Effect.succeed(null)
              : Effect.fail(err),
          ),
        );
      if (verified && verified.skillId === normSkillId) {
        byId.set(verified.id, verified);
      }
    }
    return [...byId.values()];
  });
}

async function readFallbackMaterializedSkillFiles(
  storeDir: string | null | undefined,
): Promise<MaterializedFile[] | null> {
  if (!storeDir) return null;
  const st = await fsp.stat(storeDir).catch(() => null);
  if (!st?.isDirectory()) return null;
  const out: MaterializedFile[] = [];
  const walk = async (curDir: string, relPrefix: string): Promise<void> => {
    const entries = await fsp.readdir(curDir, { withFileTypes: true });
    for (const e of entries) {
      if (IGNORED_MANAGED_COPY_BASENAMES.has(e.name)) continue;
      const rel = relPrefix ? `${relPrefix}/${e.name}` : e.name;
      const full = nodePath.join(curDir, e.name);
      if (e.isDirectory()) {
        await walk(full, rel);
      } else if (e.isFile()) {
        const [buf, fst] = await Promise.all([fsp.readFile(full), fsp.stat(full)]);
        out.push({
          path: rel,
          bytes: new Uint8Array(buf),
          executable: (fst.mode & 0o111) !== 0 || rel.toLowerCase().endsWith(".sh"),
        });
      }
    }
  };
  await walk(storeDir, "");
  return out.length > 0 ? out : null;
}

const WORK_META_FILE = ".ntn-skill.json";

export interface LocalWorkDiffItem {
  readonly path: string;
  readonly change: "added" | "modified" | "deleted";
  readonly plannedAction:
    | "update_skill_main"
    | "upsert_file_override"
    | "upsert_file_delete_overlay"
    | "archive_native_file";
  readonly executable: boolean;
  readonly sha256?: string;
}

export interface DiffReport {
  readonly workdir: string;
  readonly skillName: string;
  readonly libraryId: string;
  readonly descriptionChanged: { readonly from: string; readonly to: string } | null;
  readonly items: ReadonlyArray<LocalWorkDiffItem>;
  readonly blockedFiles?: ReadonlyArray<BlockedSkillFile>;
  readonly remoteDrifted?: boolean;
  readonly remoteDriftDetails?: ReadonlyArray<string>;
}

export interface PushReport {
  readonly workdir: string;
  readonly skillName: string;
  readonly dryRun: boolean;
  readonly noChanges?: boolean;
  readonly updatedFiles: number;
  readonly updatedMain: boolean;
  readonly newRevision: string | null;
  readonly workdirCleaned: boolean;
  readonly customMainActive?: boolean;
  readonly originSourceId?: string | null;
  readonly originSourceName?: string | null;
  readonly qualifiedName?: string;
  readonly ownedRepoDir?: string | null;
  readonly warnings?: ReadonlyArray<string>;
}

export type UpstreamSourceStatus =
  | "up_to_date"
  | "update_available"
  | "applied"
  | "dry_run"
  | "skipped_limit"
  | "skipped_deadline"
  | "skipped_unreachable_local_source"
  | "skipped_unreachable_off_profile_source"
  | "failed";

export interface UpstreamSourceCheckItem {
  readonly sourceId: string;
  readonly sourceName: string;
  readonly policy?: SourcePolicy;
  readonly repoUrl: string;
  readonly ref: string;
  readonly status: UpstreamSourceStatus;
  readonly currentCommit: string;
  readonly latestCommit: string;
  readonly hasUpdate: boolean;
  readonly updatedSkills: ReadonlyArray<string>;
  readonly addedSkills?: ReadonlyArray<string>;
  readonly retiredSkills?: ReadonlyArray<string>;
  readonly relocatedSkills?: ReadonlyArray<string>;
  readonly protectedSkills?: ReadonlyArray<string>;
  readonly prunedSkills?: ReadonlyArray<string>;
  readonly skippedExisting?: ReadonlyArray<string>;
  readonly skippedRetired?: ReadonlyArray<string>;
  readonly unattachedDraftMatches?: ReadonlyArray<string>;
  readonly previewDriftWarnings: ReadonlyArray<string>;
  readonly note?: string;
  readonly error?: string;
  readonly retryable?: boolean;
}

export interface UpstreamBatchReport {
  readonly libraryId: string;
  readonly mode: "check" | "apply" | "dry-run";
  readonly includeManual?: boolean;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly durationMs: number;
  readonly totalCandidates: number;
  readonly skippedPinned: number;
  readonly skippedPinnedSources: ReadonlyArray<string>;
  readonly checked: number;
  readonly upToDate: number;
  readonly updateAvailable: number;
  readonly applied: number;
  readonly skippedLimit: number;
  readonly skippedDeadline: number;
  readonly skippedUnreachableLocal?: number;
  readonly skippedUnreachableOffProfile?: number;
  readonly addedSkillsCount: number;
  readonly updatedSkillsCount: number;
  readonly retiredSkillsCount: number;
  readonly relocatedSkillsCount: number;
  readonly protectedSkillsCount: number;
  readonly skippedExistingCount: number;
  readonly skippedRetiredCount: number;
  readonly driftWarningsCount: number;
  readonly failed: number;
  readonly retryableFailures: number;
  readonly recommendedExitCode: 0 | 1 | 2 | 3 | 75;
  readonly error?: string;
  readonly sources: ReadonlyArray<UpstreamSourceCheckItem>;
  readonly localSync?: SyncReport;
}

export interface UpstreamCommandOptions {
  readonly sourceQuery?: string;
  readonly apply: boolean;
  readonly dryRun?: boolean;
  readonly includeManual?: boolean;
  readonly syncLocal?: boolean;
  readonly fullSync?: boolean;
  readonly concurrency?: number;
  readonly maxSources?: number;
  readonly timeoutSec?: number;
  readonly reportFile?: string;
  readonly strictDrift?: boolean;
  readonly profiles?: ReadonlyArray<string>;
  readonly libraryId?: string;
}

async function scanWorkdirFiles(workdir: string): Promise<Map<string, MaterializedFile>> {
  const scanned = await scanLocalSkillDirectory(workdir);
  return new Map(scanned.files);
}

function isSameOrAncestorPath(ancestorCandidate: string, protectedPath: string): boolean {
  const anc = nodePath.resolve(ancestorCandidate);
  const prot = nodePath.resolve(protectedPath);
  if (process.platform === "win32") {
    const la = anc.toLowerCase();
    const lp = prot.toLowerCase();
    const prefix = la.endsWith(nodePath.sep) ? la : `${la}${nodePath.sep}`;
    return la === lp || lp.startsWith(prefix);
  }
  const prefix = anc.endsWith(nodePath.sep) ? anc : `${anc}${nodePath.sep}`;
  return anc === prot || prot.startsWith(prefix);
}

function isSameOrDescendantPath(descendantCandidate: string, rootPath: string): boolean {
  return isSameOrAncestorPath(rootPath, descendantCandidate);
}

export interface AdoptTargetSafetyContext {
  readonly storePaths: StorePaths;
  readonly configuredExportDirs: ReadonlyArray<string>;
  readonly readonlyDirs?: ReadonlyArray<string>;
  readonly homeDir?: string;
  readonly cwd?: string;
}

export interface AdoptTargetSafetyInspection {
  readonly safe: boolean;
  readonly isSymlink: boolean;
  readonly resolvedPath: string;
  readonly reason?: string;
}

export async function inspectAdoptTargetSafety(
  rawTargetDir: string,
  ctx: AdoptTargetSafetyContext,
): Promise<AdoptTargetSafetyInspection> {
  const candLex = nodePath.resolve(rawTargetDir);
  const lst = await fsp.lstat(candLex).catch(() => null);
  const isSymlink = Boolean(lst?.isSymbolicLink());
  const parentReal = await fsp
    .realpath(nodePath.dirname(candLex))
    .catch(() => nodePath.dirname(candLex));
  const candCanonical = isSymlink
    ? nodePath.join(parentReal, nodePath.basename(candLex))
    : await fsp
        .realpath(candLex)
        .catch(() => nodePath.join(parentReal, nodePath.basename(candLex)));
  const candidates = Array.from(new Set([candLex, candCanonical]));

  const resolveBoth = async (p: string): Promise<string[]> => {
    const lex = nodePath.resolve(p);
    const real = await fsp.realpath(lex).catch(() => lex);
    return lex === real ? [lex] : [lex, real];
  };

  for (const c of candidates) {
    if (nodePath.parse(c).root === c) {
      return {
        safe: false,
        isSymlink,
        resolvedPath: candLex,
        reason: `target '${candLex}' resolves to filesystem root '${c}'`,
      };
    }
  }

  const homeVariants = new Set<string>(await resolveBoth(ctx.homeDir ?? currentHomeDir()));
  const realHostHome = resolveRealHostHomeDir();
  if (realHostHome) {
    for (const v of await resolveBoth(realHostHome)) homeVariants.add(v);
  }
  for (const c of candidates) {
    for (const hv of homeVariants) {
      if (isSameOrAncestorPath(c, hv)) {
        return {
          safe: false,
          isSymlink,
          resolvedPath: candLex,
          reason: `target '${candLex}' is user HOME directory '${hv}' (or its ancestor)`,
        };
      }
    }
  }

  const cwdVariants = await resolveBoth(ctx.cwd ?? process.cwd());
  for (const c of candidates) {
    for (const cv of cwdVariants) {
      if (isSameOrAncestorPath(c, cv)) {
        return {
          safe: false,
          isSymlink,
          resolvedPath: candLex,
          reason: `target '${candLex}' is current working directory '${cv}' (or its ancestor)`,
        };
      }
    }
  }

  const storeRootVariants = await resolveBoth(ctx.storePaths.storeRoot);
  const storeHomeVariants = await resolveBoth(ctx.storePaths.homeDir);
  for (const c of candidates) {
    for (const sv of storeRootVariants) {
      if (isSameOrAncestorPath(c, sv) || isSameOrDescendantPath(c, sv)) {
        return {
          safe: false,
          isSymlink,
          resolvedPath: candLex,
          reason: `target '${candLex}' overlaps internal store directory '${sv}'`,
        };
      }
    }
    for (const hv of storeHomeVariants) {
      if (isSameOrAncestorPath(c, hv)) {
        return {
          safe: false,
          isSymlink,
          resolvedPath: candLex,
          reason: `target '${candLex}' is ntn-skills data root '${hv}' (or its ancestor)`,
        };
      }
    }
  }

  const internalSubroots = [
    ctx.storePaths.byNameRoot,
    ctx.storePaths.bySourceRoot,
    ctx.storePaths.reposRoot,
    ctx.storePaths.assetsRoot,
    ctx.storePaths.locksRoot,
    nodePath.join(ctx.storePaths.homeDir, "vendor"),
  ];
  for (const sub of internalSubroots) {
    for (const sv of await resolveBoth(sub)) {
      for (const c of candidates) {
        if (isSameOrAncestorPath(c, sv) || isSameOrDescendantPath(c, sv)) {
          return {
            safe: false,
            isSymlink,
            resolvedPath: candLex,
            reason: `target '${candLex}' overlaps internal managed directory '${sv}'`,
          };
        }
      }
    }
  }

  for (const wv of await resolveBoth(ctx.storePaths.workRoot)) {
    for (const c of candidates) {
      if (isSameOrAncestorPath(c, wv)) {
        return {
          safe: false,
          isSymlink,
          resolvedPath: candLex,
          reason: `target '${candLex}' is workspaces root '${wv}' (or its ancestor)`,
        };
      }
    }
  }

  const configRootVariants = await resolveBoth(nodePath.dirname(ctx.storePaths.configPath));
  for (const c of candidates) {
    for (const cfgRoot of configRootVariants) {
      if (isSameOrAncestorPath(c, cfgRoot)) {
        return {
          safe: false,
          isSymlink,
          resolvedPath: candLex,
          reason: `target '${candLex}' is config directory '${cfgRoot}' (or its ancestor)`,
        };
      }
    }
  }

  for (const rawExp of ctx.configuredExportDirs) {
    const parsed = parseExportDirSpec(rawExp);
    const expResolved = resolveHomePath(parsed.dir);
    for (const ev of await resolveBoth(expResolved)) {
      for (const c of candidates) {
        if (isSameOrAncestorPath(c, ev)) {
          return {
            safe: false,
            isSymlink,
            resolvedPath: candLex,
            reason: `target '${candLex}' is configured export root '${ev}' (or its ancestor)`,
          };
        }
      }
    }
  }

  for (const rawRo of ctx.readonlyDirs ?? []) {
    const roResolved = resolveHomePath(rawRo);
    for (const rv of await resolveBoth(roResolved)) {
      for (const c of candidates) {
        if (isSameOrAncestorPath(c, rv) || isSameOrDescendantPath(c, rv)) {
          return {
            safe: false,
            isSymlink,
            resolvedPath: candLex,
            reason: `target '${candLex}' overlaps configured local_upstreams directory '${rv}'`,
          };
        }
      }
    }
  }

  if (!isSymlink) {
    for (const c of candidates) {
      const norm = c.replace(/\\/g, "/");
      if (
        /(?:^|\/)Applications\/[^/]+\.app(?:\/|$)/i.test(norm) ||
        /(?:^|\/)[^/]+\.app\/Contents(?:\/|$)/i.test(norm)
      ) {
        return {
          safe: false,
          isSymlink,
          resolvedPath: candLex,
          reason: `target '${candLex}' is inside a read-only application bundle '${c}'`,
        };
      }
    }
    const dotGitLst = await fsp.lstat(nodePath.join(candCanonical, ".git")).catch(() => null);
    if (dotGitLst !== null) {
      return {
        safe: false,
        isSymlink,
        resolvedPath: candLex,
        reason: `target '${candLex}' is a Git repository root (contains .git)`,
      };
    }
  }

  return { safe: true, isSymlink, resolvedPath: candLex };
}

export async function assertSafeAdoptTarget(
  rawTargetDir: string,
  ctx: AdoptTargetSafetyContext,
): Promise<AdoptTargetSafetyInspection> {
  const inspection = await inspectAdoptTargetSafety(rawTargetDir, ctx);
  if (!inspection.safe) {
    throw new ConflictError({
      kind: "unsafe_adopt_target",
      message: `Refusing --adopt on protected directory '${inspection.resolvedPath}': ${inspection.reason}. Omit --adopt (or pass --no-adopt) so the directory is never moved to Trash.`,
      details: inspection.reason ? [inspection.reason] : [],
    });
  }
  return inspection;
}

export function assertSafeAdoptTargetEffect(
  rawTargetDir: string,
  ctx: AdoptTargetSafetyContext,
): Effect.Effect<AdoptTargetSafetyInspection, ConflictError> {
  return Effect.tryPromise({
    try: () => assertSafeAdoptTarget(rawTargetDir, ctx),
    catch: (e) =>
      e instanceof ConflictError
        ? e
        : new ConflictError({
            kind: "unsafe_adopt_target",
            message: String(e),
          }),
  });
}

export async function isDirectChildOfWorkRoot(
  candidateDir: string,
  workRoot: string,
): Promise<boolean> {
  const candLex = nodePath.resolve(candidateDir);
  const workLex = nodePath.resolve(workRoot);
  if (candLex === workLex) return false;
  const lst = await fsp.lstat(candLex).catch(() => null);
  if (lst?.isSymbolicLink()) return false;
  if (nodePath.dirname(candLex) === workLex) return true;
  const [parentReal, workReal] = await Promise.all([
    fsp.realpath(nodePath.dirname(candLex)).catch(() => nodePath.dirname(candLex)),
    fsp.realpath(workLex).catch(() => workLex),
  ]);
  return candLex !== workReal && parentReal === workReal;
}

const UPSTREAM_SKILL_CONCURRENCY = 3;
const DEFAULT_UPSTREAM_PREFLIGHT_CONCURRENCY = 6;

export function normalizeSourcePathKey(raw: string): string {
  const cleaned = raw.trim().replace(/^\.\/+|^\/+|\/+$/g, "");
  return cleaned === "" ? "." : cleaned;
}

function normalizeProfileList(profiles?: ReadonlyArray<string>): string[] {
  return [...new Set((profiles ?? []).map((p) => p.trim()).filter(Boolean))];
}

function intersectSkillProfileSets(
  skills: ReadonlyArray<Pick<SkillRecord, "profiles">>,
): string[] | null {
  if (skills.length === 0) return null;
  let intersection: string[] | null = null;
  for (const sk of skills) {
    const pList = normalizeProfileList(sk.profiles);
    if (pList.length === 0) return null;
    if (intersection === null) {
      intersection = [...pList];
    } else {
      const allowed = new Set(pList);
      intersection = intersection.filter((p) => allowed.has(p));
      if (intersection.length === 0) return null;
    }
  }
  return intersection && intersection.length > 0 ? intersection : null;
}

export function resolveInheritedSourceProfiles(
  explicitProfiles: ReadonlyArray<string> | undefined,
  childSkills: ReadonlyArray<Pick<SkillRecord, "profiles">>,
  retiredChildSkills?: ReadonlyArray<Pick<SkillRecord, "profiles">>,
): string[] {
  const explicit = normalizeProfileList(explicitProfiles);
  if (explicit.length > 0) return explicit;
  const activeIntersection = intersectSkillProfileSets(childSkills);
  if (activeIntersection) return activeIntersection;
  if (childSkills.length === 0 && retiredChildSkills && retiredChildSkills.length > 0) {
    const retiredIntersection = intersectSkillProfileSets(retiredChildSkills);
    if (retiredIntersection) return retiredIntersection;
  }
  return ["default"];
}

export function resolveInheritedSourceVisibility(
  explicitVisibility: SkillVisibility | undefined,
  childSkills: ReadonlyArray<Pick<SkillRecord, "visibility">>,
): SkillVisibility {
  if (explicitVisibility !== undefined) return explicitVisibility;
  if (childSkills.length === 0) return "manual";
  let alwaysCount = 0;
  let discoverableCount = 0;
  let manualCount = 0;
  for (const sk of childSkills) {
    if (sk.visibility === "always") alwaysCount++;
    else if (sk.visibility === "discoverable") discoverableCount++;
    else manualCount++;
  }
  if (alwaysCount === childSkills.length) return "always";
  if (alwaysCount + discoverableCount > manualCount) return "discoverable";
  return "manual";
}

export function validateRootPrefixOrFail(raw?: string | null): Effect.Effect<string, ConfigError> {
  if (raw === undefined || raw === null) {
    return Effect.succeed("");
  }
  const invalid = describeInvalidRootPrefix(raw);
  if (invalid) {
    return Effect.fail(
      new ConfigError({
        path: raw,
        message: invalid,
      }),
    );
  }
  return Effect.succeed(normalizeRootPrefixSpec(raw));
}

export type InvalidSkillReason =
  | "empty_source_path"
  | "outside_root_prefix"
  | "missing_or_filtered_in_head";

export interface PlannedSkillRelocation {
  readonly skill: SkillRecord;
  readonly fromPath: string;
  readonly toPath: string;
  readonly discovered: DiscoveredRepoSkill;
}

export interface PlannedInvalidSkill {
  readonly skill: SkillRecord;
  readonly sourcePath: string;
  readonly reason: InvalidSkillReason;
  readonly customizationFlags: ReadonlyArray<string>;
}

export interface SourceSkillHygienePlan {
  readonly valid: ReadonlyArray<SkillRecord>;
  readonly toRelocate: ReadonlyArray<PlannedSkillRelocation>;
  readonly toRetire: ReadonlyArray<PlannedInvalidSkill>;
  readonly protectedInvalid: ReadonlyArray<PlannedInvalidSkill>;
}

export function formatRelocationEntry(rel: {
  readonly skill: { readonly name: string };
  readonly fromPath: string;
  readonly toPath: string;
}): string {
  return rel.fromPath === ""
    ? `${rel.skill.name}:${rel.toPath}`
    : `${rel.skill.name}:${rel.fromPath}->${rel.toPath}`;
}

export function getSkillCustomizationFlags(
  sk: SkillRecord,
  filesBySkillId?: ReadonlyMap<string, ReadonlyArray<FileRecord>>,
): ReadonlyArray<string> {
  const flags: string[] = [];
  if (sk.customMain) flags.push("Custom Main");
  if (sk.customDescription) flags.push("Custom Description");
  if (sk.localPatch?.trim()) flags.push("Local Patch");
  const activeOverlays = normalizeOverlayFiles(filesBySkillId?.get(sk.id) ?? []);
  if (activeOverlays.some((ov) => ov.status === "override")) {
    flags.push("Files Override");
  }
  return flags;
}

export function planSourceSkillHygiene(args: {
  readonly childSkills: ReadonlyArray<SkillRecord>;
  readonly discovered: ReadonlyArray<DiscoveredRepoSkill>;
  readonly filesBySkillId?: ReadonlyMap<string, ReadonlyArray<FileRecord>>;
  readonly rootPrefix?: string | null;
}): SourceSkillHygienePlan {
  const discoveredByPath = new Map<string, DiscoveredRepoSkill>();
  const discoveredByName = new Map<string, DiscoveredRepoSkill>();
  for (const d of args.discovered) {
    discoveredByPath.set(normalizeSourcePathKey(d.sourcePath), d);
    discoveredByName.set(d.name.toLowerCase(), d);
    const slug = normalizeSkillSlug(d.name);
    if (slug && !discoveredByName.has(slug)) {
      discoveredByName.set(slug, d);
    }
  }

  const occupiedCanonicalPaths = new Set<string>();
  for (const sk of args.childSkills) {
    const trimmed = sk.sourcePath.trim();
    if (!trimmed) continue;
    const norm = normalizeSourcePathKey(trimmed);
    if (discoveredByPath.has(norm)) {
      occupiedCanonicalPaths.add(norm);
    }
  }

  const valid: SkillRecord[] = [];
  const toRelocate: PlannedSkillRelocation[] = [];
  const toRetire: PlannedInvalidSkill[] = [];
  const protectedInvalid: PlannedInvalidSkill[] = [];

  for (const sk of args.childSkills) {
    const rawTrimmed = sk.sourcePath.trim();
    const isEmptyPath = rawTrimmed === "";
    const normPath = isEmptyPath ? "" : normalizeSourcePathKey(rawTrimmed);

    if (!isEmptyPath && discoveredByPath.has(normPath)) {
      valid.push(sk);
      continue;
    }

    const skSlug = normalizeSkillSlug(sk.name);
    const canonMatch =
      discoveredByName.get(sk.name.toLowerCase()) ??
      (skSlug ? discoveredByName.get(skSlug) : undefined);
    if (canonMatch) {
      const canonNorm = normalizeSourcePathKey(canonMatch.sourcePath);
      if (!occupiedCanonicalPaths.has(canonNorm)) {
        occupiedCanonicalPaths.add(canonNorm);
        toRelocate.push({
          skill: sk,
          fromPath: rawTrimmed,
          toPath: canonMatch.sourcePath,
          discovered: canonMatch,
        });
        continue;
      }
    }

    const reason: InvalidSkillReason = isEmptyPath
      ? "empty_source_path"
      : !isPathWithinRootPrefixes(normPath, args.rootPrefix)
        ? "outside_root_prefix"
        : "missing_or_filtered_in_head";
    const customizationFlags = getSkillCustomizationFlags(sk, args.filesBySkillId);
    const item: PlannedInvalidSkill = {
      skill: sk,
      sourcePath: rawTrimmed,
      reason,
      customizationFlags,
    };
    if (customizationFlags.length > 0) {
      protectedInvalid.push(item);
    } else {
      toRetire.push(item);
    }
  }

  return { valid, toRelocate, toRetire, protectedInvalid };
}

export function makeRevisionStamp(subtreeDigest?: string | null): string {
  const base = `rev-${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`;
  return subtreeDigest ? `${base}-sub:${subtreeDigest}` : base;
}

export function encodeSupportingFileEffect(
  bytes: Uint8Array,
  filePath: string,
): Effect.Effect<string, StoreError> {
  return Effect.try({
    try: () => encodeSupportingFilePayload(bytes, filePath),
    catch: (e) =>
      e instanceof StoreError ? e : new StoreError({ path: filePath, message: String(e) }),
  });
}

export function loadSyncedLibrary(explicitLibraryId?: string) {
  return Effect.gen(function* () {
    const store = yield* StorePort;
    const { config, libraryId, binding } = yield* loadResolvedLibrary(explicitLibraryId);
    yield* syncCommand({ libraryId, dedupeWindowMs: 0 });
    const catalog = yield* store.readCatalog();
    return { config, libraryId, binding, catalog, libState: catalog.libraries[libraryId]! };
  });
}

export function loadTableMetadataLibrary(explicitLibraryId?: string) {
  return Effect.gen(function* () {
    const store = yield* StorePort;
    const notion = yield* NotionPort;
    const { config, libraryId, binding } = yield* loadResolvedLibrary(explicitLibraryId);
    const strictScope = yield* resolveStrictScopeOrFail(config);
    const catalog = yield* store.readCatalog();
    const prevLib: LibrarySnapshotState = catalog.libraries[libraryId] ?? {
      watermark: null,
      lastSyncedAt: null,
      sources: {},
      skills: {},
      files: {},
      mainHashCache: {},
      fileBodyCache: {},
    };
    const isFull = !prevLib.watermark;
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
    const sources: Record<string, SourceRecord> = isFull ? {} : { ...prevLib.sources };
    for (const s of delta.sources) sources[s.id] = s;
    const skills: Record<string, SkillRecord> = isFull || strictScope ? {} : { ...prevLib.skills };
    for (const sk of delta.skills) skills[sk.id] = sk;
    const files: Record<string, FileRecord> = isFull || strictScope ? {} : { ...prevLib.files };
    for (const f of delta.files) files[f.id] = f;

    if (strictScope) {
      const candidateSourcesMap = new Map<string, SourceRecord>(Object.entries(sources));
      const seedCandidates = Object.values(skills).filter(
        (sk) =>
          sk.enabled &&
          sk.status !== "retired" &&
          matchesStrictScopeSeed(sk, strictScope, candidateSourcesMap),
      );
      const scopedSkillsMap = new Map<string, SkillRecord>(seedCandidates.map((s) => [s.id, s]));
      const deltaSkillIdSet = new Set<string>(delta.skills.map((s) => s.id));
      const newlyFetchedClosureIds: string[] = [];
      const reqQueue: string[] = seedCandidates.flatMap((s) => s.requiresIds.map(normalizeUuid));
      const visitedReqIds = new Set<string>(scopedSkillsMap.keys());
      while (reqQueue.length > 0) {
        const reqId = reqQueue.shift()!;
        if (!reqId || visitedReqIds.has(reqId)) continue;
        visitedReqIds.add(reqId);
        const freshReqSk = deltaSkillIdSet.has(reqId)
          ? skills[reqId]
          : yield* notion.getSkillRecord(reqId);
        if (!freshReqSk || !freshReqSk.enabled || freshReqSk.status === "retired") continue;
        scopedSkillsMap.set(freshReqSk.id, freshReqSk);
        if (!deltaSkillIdSet.has(freshReqSk.id)) newlyFetchedClosureIds.push(freshReqSk.id);
        for (const childReq of freshReqSk.requiresIds) {
          const normChild = normalizeUuid(childReq);
          if (normChild && !visitedReqIds.has(normChild)) reqQueue.push(normChild);
        }
      }
      for (const sk of [...scopedSkillsMap.values()]) {
        if (!sk.originSourceId) continue;
        let src = candidateSourcesMap.get(sk.originSourceId) ?? null;
        if (!src) {
          src = yield* notion.getSourceRecord(sk.originSourceId);
          if (src) candidateSourcesMap.set(src.id, src);
        }
        if (!src || !src.enabled) scopedSkillsMap.delete(sk.id);
      }
      const validSeedIds = new Set<string>();
      for (const sk of scopedSkillsMap.values()) {
        if (matchesStrictScopeSeed(sk, strictScope, candidateSourcesMap)) validSeedIds.add(sk.id);
      }
      const reachableIds = new Set<string>();
      const reachQueue = [...validSeedIds];
      while (reachQueue.length > 0) {
        const curId = reachQueue.shift()!;
        if (!scopedSkillsMap.has(curId) || reachableIds.has(curId)) continue;
        reachableIds.add(curId);
        for (const rid of scopedSkillsMap.get(curId)!.requiresIds) {
          const normRid = normalizeUuid(rid);
          if (scopedSkillsMap.has(normRid) && !reachableIds.has(normRid)) reachQueue.push(normRid);
        }
      }
      for (const cid of newlyFetchedClosureIds) {
        if (!reachableIds.has(cid)) continue;
        const closureFiles = yield* notion.getSkillFiles({
          filesDs: binding.files_ds,
          skillId: cid,
        });
        for (const cf of closureFiles) files[cf.id] = cf;
      }
      for (const sid of Object.keys(skills)) delete skills[sid];
      const referencedSourceIds = new Set<string>();
      for (const rid of reachableIds) {
        const sk = scopedSkillsMap.get(rid)!;
        skills[rid] = sk;
        if (sk.originSourceId) referencedSourceIds.add(sk.originSourceId);
      }
      for (const srcId of Object.keys(sources)) delete sources[srcId];
      for (const srcId of referencedSourceIds) {
        const src = candidateSourcesMap.get(srcId);
        if (src) sources[srcId] = src;
      }
      for (const [fid, fRec] of Object.entries(files)) {
        if (!reachableIds.has(fRec.skillId)) delete files[fid];
      }
    }

    const libState: LibrarySnapshotState = {
      ...prevLib,
      sources,
      skills,
      files,
    };
    return { config, libraryId, binding, catalog, libState };
  });
}

export { findSkillOrFail, formatQualifiedSkillCandidate, isSkillAndSourceEnabled };

export function withRetryableReadback<A, R>(
  writeOp: Effect.Effect<A, NotionApiError | AuthError | ConflictError, R>,
  verifyReadback: () => Effect.Effect<A | null, NotionApiError | AuthError | ConflictError, R>,
): Effect.Effect<A, NotionApiError | AuthError | ConflictError, R> {
  return writeOp.pipe(
    Effect.catchTag("NotionApiError", (err) =>
      Effect.gen(function* () {
        if (!err.retryable) return yield* Effect.fail(err);
        const landed = yield* verifyReadback();
        return landed !== null ? landed : yield* writeOp;
      }),
    ),
  );
}

export function trashPathEffect(absPath: string): Effect.Effect<void, StoreError> {
  return Effect.tryPromise({
    try: () => moveToSystemTrash(absPath),
    catch: (e) => new StoreError({ path: absPath, message: String(e) }),
  });
}

export function editOrPullSkillCommand(args: {
  readonly name: string;
  readonly targetDir?: string;
  readonly clean?: boolean;
  readonly bakePatch?: boolean;
  readonly force?: boolean;
  readonly dryRun?: boolean;
  readonly reuseExisting?: boolean;
  readonly forceNewWorkdir?: boolean;
  readonly libraryId?: string;
}): Effect.Effect<
  {
    readonly workdir: string;
    readonly meta: WorkMeta;
    readonly removedStaleFiles?: number;
    readonly alreadyUpToDate?: boolean;
    readonly bakedLocalPatch?: boolean;
    readonly addedFiles?: ReadonlyArray<string>;
    readonly updatedFiles?: ReadonlyArray<string>;
    readonly removedFiles?: ReadonlyArray<string>;
    readonly reused?: boolean;
    readonly reusedDirty?: boolean;
    readonly reusedDrifted?: boolean;
    readonly driftDetails?: ReadonlyArray<string>;
    readonly activeLocalPatch?: boolean;
    readonly qualifiedName?: string;
  },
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
    if (args.reuseExisting && args.forceNewWorkdir) {
      return yield* Effect.fail(
        new ConfigError({
          message: "Cannot combine --reuse with --new.",
        }),
      );
    }
    const notion = yield* NotionPort;
    const store = yield* StorePort;
    const upstream = yield* UpstreamPort;
    const preflightCfg = yield* store.readConfig().pipe(Effect.catch(() => Effect.succeed(null)));
    if (!args.clean) {
      yield* assertWritableConfigOrFail(preflightCfg, "edit");
    }
    const strictScope = yield* resolveStrictScopeOrFail(preflightCfg);
    const { config, libraryId, binding, libState } = yield* loadSyncedLibrary(args.libraryId);

    const resolvedSkillId = yield* findSkillOrFail(libState, args.name).pipe(
      Effect.map((sk) => sk.id),
      Effect.catchTag(
        "NotFoundError",
        (): Effect.Effect<never, ConflictError | NotFoundError> =>
          strictScope
            ? Effect.fail(
                new ConflictError({
                  kind: "scope_restricted",
                  message: `Skill '${args.name}' is outside configured strict scope or does not exist in library ${libraryId}.`,
                }),
              )
            : Effect.fail(
                new NotFoundError({
                  entity: "skill",
                  target: args.name,
                  message: `Skill '${args.name}' not found in library ${libraryId}.`,
                }),
              ),
      ),
    );

    const liveSkill = yield* notion.getSkillRecord(resolvedSkillId);
    const liveSrc = liveSkill?.originSourceId
      ? (libState.sources[liveSkill.originSourceId] ?? null)
      : null;
    if (!liveSkill || !liveSkill.enabled || (liveSkill.originSourceId && !liveSrc?.enabled)) {
      return yield* Effect.fail(
        new NotFoundError({
          entity: "skill",
          target: args.name,
          message: `Skill '${args.name}' is disabled or deleted in Notion.`,
        }),
      );
    }

    const [liveFiles, liveBody] = yield* Effect.all([
      getSkillFilesHydrated({
        filesDs: binding.files_ds,
        skillId: liveSkill.id,
        knownFiles: libState.files,
      }),
      notion.readSkillBody(liveSkill.id),
    ]);

    const src = liveSkill.originSourceId
      ? (libState.sources[liveSkill.originSourceId] ?? null)
      : null;
    const boundLocalUpstream = !src
      ? yield* Effect.promise(() =>
          resolveBoundLocalUpstreamDirectory({ config, libState, skill: liveSkill }),
        )
      : null;
    const isLocalUpstreamBacked = Boolean(
      !src && (boundLocalUpstream || isLocalUpstreamSentinelSkill(liveSkill)),
    );
    let pinnedCommit: string | null = null;
    const baseFiles: Record<string, WorkBaselineFile> = {};
    const treeToWrite = new Map<string, MaterializedFile>();
    let upstreamMainMd = "";

    const upstreamShaByPath = new Map<string, string>();

    if (src) {
      pinnedCommit = src.pinnedCommit || (yield* upstream.resolveHeadCommit(src.repoUrl, src.ref));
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
          treeToWrite.set(f.path, f);
          baseFiles[f.path] = {
            pageId: null,
            sha256: upSha,
            upstreamSha256: upSha,
            executable: f.executable,
            origin: "upstream",
            externalUrl: "",
          };
        }
      }
    } else if (boundLocalUpstream) {
      const luScan = yield* Effect.promise(() =>
        scanLocalSkillDirectory(boundLocalUpstream.absDir).catch(() => null),
      );
      if (luScan && luScan.blockedFiles.length === 0) {
        for (const [relPath, f] of luScan.files) {
          if (relPath !== "SKILL.md") {
            upstreamShaByPath.set(relPath, sha256Hex(f.bytes));
          }
        }
      }
    }

    const deletedUpstreamShaByPath: Record<string, string> = {};
    const winningLiveOverlays = [
      ...new Map(normalizeOverlayFiles(liveFiles).map((item) => [item.path, item])).values(),
    ];
    for (const ov of winningLiveOverlays) {
      if (ov.status === "delete") {
        const tombSha = ov.baseSha256 ?? upstreamShaByPath.get(ov.path);
        if (tombSha) deletedUpstreamShaByPath[ov.path] = tombSha;
        treeToWrite.delete(ov.path);
        delete baseFiles[ov.path];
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
      treeToWrite.set(ov.path, { path: ov.path, bytes, executable: exec });
      baseFiles[ov.path] = {
        pageId: ov.id,
        sha256: curSha,
        ...(upSha ? { upstreamSha256: upSha } : {}),
        executable: exec,
        origin: src || isLocalUpstreamBacked ? "override" : "native",
        externalUrl: ov.externalUrl,
      };
    }

    const rawMainToUse = !src || liveSkill.customMain ? liveBody.rawMarkdown : upstreamMainMd;
    const shouldBakePatch = Boolean(args.clean && args.bakePatch !== false);
    const preBakedMainToUse =
      shouldBakePatch && liveSkill.localPatch?.trim()
        ? bakeLocalPatchPreservingFrontmatter(rawMainToUse, liveSkill.localPatch)
        : rawMainToUse;
    const mainBytes = new TextEncoder().encode(
      applyAuthoritativeFrontmatter(preBakedMainToUse, liveSkill.name, liveSkill.description),
    );
    treeToWrite.set("SKILL.md", { path: "SKILL.md", bytes: mainBytes, executable: false });

    if (args.clean && !args.targetDir) {
      return yield* Effect.fail(
        new ConfigError({
          message: "'ntn-skills pull --clean' requires an explicit target directory.",
        }),
      );
    }

    const activeLocalPatch = Boolean(liveSkill.localPatch?.trim());
    const qualifiedName = src
      ? formatQualifiedSkillCandidate(liveSkill, libState.sources)
      : liveSkill.name;
    const liveRawMainSha = sha256Hex(liveBody.rawMarkdown);

    // Duplicate `edit <name>` protection: inspect existing open workdirs for this skill
    if (!args.targetDir && !args.clean && !args.forceNewWorkdir) {
      const openWorkdirs = yield* listWorkdirsCommand({ libraryId });
      const existingForSkill = openWorkdirs
        .filter((w) => normalizeUuid(w.meta.skillId) === normalizeUuid(liveSkill.id))
        .sort((a, b) => b.meta.createdAt.localeCompare(a.meta.createdAt));

      if (existingForSkill.length > 0) {
        const inspected = yield* Effect.promise(async () => {
          const list: Array<{
            readonly workdir: string;
            readonly meta: WorkMeta;
            readonly isDirty: boolean;
            readonly changedPaths: ReadonlyArray<string>;
            readonly isDrifted: boolean;
            readonly drifts: ReadonlyArray<string>;
          }> = [];
          for (const w of existingForSkill) {
            let isDirty = false;
            let changedPaths: string[] = [];
            try {
              const diff = await computeLocalDiff(w.workdir, w.meta, {
                hasLocalUpstream: isLocalUpstreamBacked || isLocalUpstreamSentinelSkill(w.meta),
              });
              changedPaths = diff.items.map((it) => it.path);
              if (diff.descriptionChanged && !changedPaths.includes("SKILL.md")) {
                changedPaths.push("SKILL.md (description)");
              }
              for (const bf of diff.blockedFiles) {
                changedPaths.push(`${bf.path} (blocked: ${bf.reason})`);
              }
              isDirty =
                diff.items.length > 0 ||
                diff.descriptionChanged !== null ||
                diff.blockedFiles.length > 0;
            } catch {
              isDirty = true;
              changedPaths = ["SKILL.md (missing or unreadable)"];
            }

            const drifts: string[] = [];
            if (liveSkill.description !== w.meta.baseDescription) {
              drifts.push(
                `Notion Description changed ('${w.meta.baseDescription}' -> '${liveSkill.description}').`,
              );
            }
            if (liveSkill.revision !== w.meta.baseRevision) {
              drifts.push(
                `Notion Revision changed ('${w.meta.baseRevision}' -> '${liveSkill.revision}').`,
              );
            }
            if (liveRawMainSha !== w.meta.baseRemoteRawMainSha256) {
              drifts.push(
                `Notion SKILL.md body changed since edit baseline (${w.meta.baseRemoteRawMainSha256.slice(0, 8)} -> ${liveRawMainSha.slice(0, 8)}).`,
              );
            }
            const allFileKeys = new Set([
              ...Object.keys(w.meta.baseFiles),
              ...Object.keys(baseFiles),
            ]);
            for (const p of [...allFileKeys].sort()) {
              const oldBf = w.meta.baseFiles[p];
              const newBf = baseFiles[p];
              if (oldBf && !newBf) {
                drifts.push(`Remote file '${p}' was removed since edit baseline.`);
              } else if (!oldBf && newBf) {
                drifts.push(`Remote file '${p}' was added since edit baseline.`);
              } else if (oldBf && newBf && oldBf.sha256 !== newBf.sha256) {
                drifts.push(
                  `Remote file '${p}' SHA256 changed (${oldBf.sha256.slice(0, 8)} -> ${newBf.sha256.slice(0, 8)}).`,
                );
              }
            }

            list.push({
              workdir: w.workdir,
              meta: w.meta,
              isDirty,
              changedPaths,
              isDrifted: drifts.length > 0,
              drifts,
            });
          }
          return list;
        });

        if (args.reuseExisting) {
          if (inspected.length > 1) {
            return yield* Effect.fail(
              new ConflictError({
                kind: "duplicate_name",
                message: `Skill '${liveSkill.name}' has ${inspected.length} open workspaces; abort duplicates first or address a specific workdir path.`,
                details: inspected.map(
                  (x) => `${x.workdir} [dirty=${x.isDirty}, drifted=${x.isDrifted}]`,
                ),
                hints: inspected.map((x) => `ntn-skills diff "${x.workdir}" --remote`),
              }),
            );
          }
          const chosen = inspected[0]!;
          return {
            workdir: chosen.workdir,
            meta: chosen.meta,
            reused: true,
            reusedDirty: chosen.isDirty,
            reusedDrifted: chosen.isDrifted,
            driftDetails: chosen.drifts,
            activeLocalPatch,
            qualifiedName,
          };
        }

        const problem = inspected.find((x) => x.isDirty || x.isDrifted);
        if (problem) {
          const stateDesc =
            problem.isDirty && problem.isDrifted
              ? "unpushed local modifications and remote baseline drift"
              : problem.isDirty
                ? "unpushed local modifications"
                : "remote baseline drift";
          return yield* Effect.fail(
            new ConflictError({
              kind: problem.isDirty ? "dirty_worktree" : "baseline_drift",
              message: `Skill '${liveSkill.name}' already has an open workspace with ${stateDesc} at '${problem.workdir}'. Inspect, push, or abort it before opening another workspace (or pass --reuse to continue in it, or --new to force a separate workspace).`,
              details: [
                ...inspected.map(
                  (x) => `workdir: ${x.workdir} [dirty=${x.isDirty}, drifted=${x.isDrifted}]`,
                ),
                ...problem.changedPaths.map((p) => `modified: ${p}`),
                ...problem.drifts,
              ],
              hints: [
                `ntn-skills diff "${problem.workdir}" --remote`,
                `ntn-skills push "${problem.workdir}"`,
                `ntn-skills abort "${problem.workdir}"`,
                `ntn-skills edit "${qualifiedName}" --reuse`,
              ],
            }),
          );
        }

        if (inspected.length > 1) {
          return yield* Effect.fail(
            new ConflictError({
              kind: "duplicate_name",
              message: `Skill '${liveSkill.name}' has ${inspected.length} open clean workspaces; run 'ntn-skills abort "${qualifiedName}" --unchanged' or pass an explicit path.`,
              details: inspected.map((x) => x.workdir),
              hints: ["ntn-skills abort --unchanged"],
            }),
          );
        }

        const cleanExisting = inspected[0]!;
        return {
          workdir: cleanExisting.workdir,
          meta: cleanExisting.meta,
          reused: true,
          reusedDirty: false,
          reusedDrifted: false,
          driftDetails: [],
          activeLocalPatch,
          qualifiedName,
        };
      }
    }

    const safeSlug =
      liveSkill.name.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "skill";
    const workdir = args.targetDir
      ? nodePath.resolve(args.targetDir)
      : nodePath.join(store.paths.workRoot, `${safeSlug}-${randomUUID().slice(0, 8)}`);

    const meta: WorkMeta = {
      version: 2,
      libraryId,
      skillId: liveSkill.id,
      skillName: liveSkill.name,
      originSourceId: src?.id ?? null,
      originRepoUrl: src?.repoUrl ?? null,
      originPinnedCommit: pinnedCommit,
      sourcePath: isLocalUpstreamBacked ? LOCAL_UPSTREAM_SOURCE_PATH : liveSkill.sourcePath,
      baseCustomMain: liveSkill.customMain,
      baseDescription: liveSkill.description,
      baseRevision: liveSkill.revision,
      baseMainSha256: sha256Hex(mainBytes),
      baseRemoteRawMainSha256: liveRawMainSha,
      upstreamFilesPageId: liveBody.upstreamFilesPageId,
      baseFiles,
      ...(Object.keys(deletedUpstreamShaByPath).length > 0 ? { deletedUpstreamShaByPath } : {}),
      createdAt: new Date(yield* Clock.currentTimeMillis).toISOString(),
    };

    if (args.clean) {
      const resolvedExports = yield* resolveConfiguredExports(config, store.paths.configPath);
      const configuredExportDirs = resolvedExports.targets.map((t) =>
        resolveHomePath(t.target.dir),
      );
      const bakedLocalPatch = Boolean(shouldBakePatch && activeLocalPatch);
      const plan = yield* planCleanPullDirectoryEffect({
        skill: liveSkill,
        qualifiedName,
        targetDir: workdir,
        tree: treeToWrite,
        activeLocalPatch,
        bakedLocalPatch,
        viaRequires: false,
        config,
        storePaths: store.paths,
        configuredExportDirs,
        force: Boolean(args.force),
      });
      const item = args.dryRun ? plan.item : yield* applyPlannedCleanPullDirectoryEffect(plan);
      return {
        workdir: item.targetDir,
        meta,
        removedStaleFiles: item.removedStaleFiles,
        alreadyUpToDate: item.alreadyUpToDate,
        bakedLocalPatch: item.bakedLocalPatch,
        addedFiles: item.added,
        updatedFiles: item.updated,
        removedFiles: item.removed,
        reused: false,
        activeLocalPatch,
        qualifiedName,
      };
    }

    const removedStaleFiles = yield* Effect.tryPromise({
      try: async () => {
        assertTestModeSafeTargetPath(workdir, "create-workdir");

        await fsp.mkdir(workdir, { recursive: true });
        for (const f of treeToWrite.values()) {
          const dest = nodePath.join(workdir, f.path);
          await fsp.mkdir(nodePath.dirname(dest), { recursive: true });
          await fsp.writeFile(dest, f.bytes);
          await fsp.chmod(dest, f.executable ? 0o755 : 0o644);
        }
        await atomicWriteJson(nodePath.join(workdir, WORK_META_FILE), meta);
        return 0;
      },
      catch: (e) =>
        e instanceof ConflictError
          ? e
          : new StoreError({ path: workdir, message: `Failed creating workdir: ${String(e)}` }),
    });

    return {
      workdir,
      meta,
      ...(removedStaleFiles > 0 ? { removedStaleFiles } : {}),
      reused: false,
      activeLocalPatch,
      qualifiedName,
    };
  });
}

export function readWorkMeta(workdir: string): Effect.Effect<WorkMeta, NotFoundError | StoreError> {
  const abs = nodePath.resolve(workdir);
  const metaPath = nodePath.join(abs, WORK_META_FILE);
  return Effect.tryPromise({
    try: async () =>
      Schema.decodeUnknownSync(WorkMetaSchema)(JSON.parse(await fsp.readFile(metaPath, "utf8"))),
    catch: (err: any) =>
      err?.code === "ENOENT"
        ? new NotFoundError({
            entity: "workdir",
            target: abs,
            message: `No ${WORK_META_FILE} found in ${abs}.`,
          })
        : new StoreError({ path: metaPath, message: String(err) }),
  });
}

export async function computeLocalDiff(
  workdir: string,
  meta: WorkMeta,
  options?: { readonly hasLocalUpstream?: boolean },
) {
  const scanned = await scanLocalSkillDirectory(workdir);
  const currentFiles = new Map(scanned.files);
  const blockedFiles = scanned.blockedFiles;
  const items: LocalWorkDiffItem[] = [];
  let descriptionChanged: { readonly from: string; readonly to: string } | null = null;
  const hasLocalUpstream = Boolean(options?.hasLocalUpstream) || isLocalUpstreamSentinelSkill(meta);
  const isUpstreamBacked = meta.originSourceId !== null || hasLocalUpstream;

  const mainFile = currentFiles.get("SKILL.md");
  if (!mainFile) throw new Error(`SKILL.md is required in ${workdir}`);
  const mainText = new TextDecoder().decode(mainFile.bytes);
  const parsedFm = parseSkillFrontmatter(mainText);
  if (parsedFm.description !== undefined && parsedFm.description !== meta.baseDescription) {
    descriptionChanged = { from: meta.baseDescription, to: parsedFm.description };
  }
  const curMainSha = sha256Hex(mainFile.bytes);
  let mainContentChanged = curMainSha !== meta.baseMainSha256;
  if (
    mainContentChanged &&
    descriptionChanged !== null &&
    isUpstreamBacked &&
    !meta.baseCustomMain
  ) {
    const cleanCur = prepareSkillMarkdownForNotionBody(mainText).cleanNotionMarkdown;
    const reappliedBaseDesc = new TextEncoder().encode(
      applyAuthoritativeFrontmatter(cleanCur, meta.skillName, meta.baseDescription),
    );
    if (sha256Hex(reappliedBaseDesc) === meta.baseMainSha256) {
      mainContentChanged = false;
    }
  }
  if (mainContentChanged) {
    items.push({
      path: "SKILL.md",
      change: "modified",
      plannedAction: "update_skill_main",
      executable: false,
      sha256: curMainSha,
    });
  }

  const allSubPaths = new Set<string>([...Object.keys(meta.baseFiles), ...currentFiles.keys()]);
  allSubPaths.delete("SKILL.md");

  for (const relPath of [...allSubPaths].sort()) {
    const base = meta.baseFiles[relPath];
    const cur = currentFiles.get(relPath);
    if (!base && cur) {
      items.push({
        path: relPath,
        change: "added",
        plannedAction: "upsert_file_override",
        executable: cur.executable,
        sha256: sha256Hex(cur.bytes),
      });
    } else if (base && !cur) {
      const needsDeleteTombstone =
        meta.originSourceId !== null ||
        (hasLocalUpstream && base.upstreamSha256 !== ZERO_BASE_SHA256);
      items.push({
        path: relPath,
        change: "deleted",
        plannedAction: needsDeleteTombstone ? "upsert_file_delete_overlay" : "archive_native_file",
        executable: false,
      });
    } else if (base && cur) {
      const curSha = sha256Hex(cur.bytes);
      if (curSha !== base.sha256 || cur.executable !== base.executable) {
        items.push({
          path: relPath,
          change: "modified",
          plannedAction: "upsert_file_override",
          executable: cur.executable,
          sha256: curSha,
        });
      }
    }
  }
  return { items, currentFiles, descriptionChanged, blockedFiles };
}

export function inspectRemoteDrift(args: {
  readonly meta: WorkMeta;
  readonly filesDs: string;
  readonly knownFiles?: Readonly<Record<string, FileRecord>> | null;
  readonly localDiff?: {
    readonly items: ReadonlyArray<LocalWorkDiffItem>;
    readonly currentFiles: ReadonlyMap<string, MaterializedFile>;
  };
}): Effect.Effect<ReadonlyArray<string>, NotionApiError | AuthError, NotionPort> {
  return Effect.gen(function* () {
    const notion = yield* NotionPort;
    const drifts: string[] = [];
    const liveSkill = yield* notion.getSkillRecord(args.meta.skillId);
    if (!liveSkill) return ["Skill page was deleted/archived in Notion."];
    if (liveSkill.description !== args.meta.baseDescription) {
      drifts.push(
        `Notion Description changed ('${args.meta.baseDescription}' -> '${liveSkill.description}').`,
      );
    }
    if (liveSkill.revision !== args.meta.baseRevision) {
      drifts.push(
        `Notion Revision changed ('${args.meta.baseRevision}' -> '${liveSkill.revision}').`,
      );
    }
    const canRecognizeSelfReplay =
      Boolean(args.localDiff) &&
      liveSkill.revision === args.meta.baseRevision &&
      liveSkill.description === args.meta.baseDescription;
    const localItemByPath = new Map(
      (args.localDiff?.items ?? []).map((it) => [it.path, it] as const),
    );
    const metaKnownFileIds = Object.values(args.meta.baseFiles)
      .map((bf) => bf.pageId)
      .filter((id): id is string => Boolean(id));

    const [liveBody, liveFiles] = yield* Effect.all([
      notion.readSkillBody(args.meta.skillId),
      getSkillFilesHydrated({
        filesDs: args.filesDs,
        skillId: args.meta.skillId,
        ...(args.knownFiles !== undefined ? { knownFiles: args.knownFiles } : {}),
        knownFileIds: metaKnownFileIds,
      }),
    ]);
    const liveRawSha = sha256Hex(liveBody.rawMarkdown);
    if (liveRawSha !== args.meta.baseRemoteRawMainSha256) {
      let isSelfMainReplay = false;
      const localMainFile = args.localDiff?.currentFiles.get("SKILL.md");
      if (canRecognizeSelfReplay && localItemByPath.has("SKILL.md") && localMainFile) {
        const localMainText = new TextDecoder().decode(localMainFile.bytes);
        isSelfMainReplay = isNotionMarkdownEquivalent(liveBody.rawMarkdown, localMainText);
      }
      if (!isSelfMainReplay) {
        drifts.push(
          `Notion SKILL.md body changed since edit baseline (${args.meta.baseRemoteRawMainSha256.slice(0, 8)} -> ${liveRawSha.slice(0, 8)}).`,
        );
      }
    }
    const liveByPath = new Map(normalizeOverlayFiles(liveFiles).map((f) => [f.path, f]));

    const isSelfFileWriteReplay = (p: string, lf: FileRecord, actualSha: string): boolean => {
      if (!canRecognizeSelfReplay) return false;
      const item = localItemByPath.get(p);
      const cur = args.localDiff?.currentFiles.get(p);
      if (!item || !cur || lf.status !== "override") return false;
      return actualSha === sha256Hex(cur.bytes) && lf.executable === cur.executable;
    };

    for (const [p, bf] of Object.entries(args.meta.baseFiles)) {
      if (bf.origin === "upstream") {
        const lf = liveByPath.get(p);
        if (lf) {
          const localItem = localItemByPath.get(p);
          const isSelfDelete =
            canRecognizeSelfReplay &&
            localItem?.plannedAction === "upsert_file_delete_overlay" &&
            lf.status === "delete";
          const isSelfOverride =
            lf.status === "override" && isSelfFileWriteReplay(p, lf, lf.sha256);
          if (!isSelfDelete && !isSelfOverride) {
            drifts.push(`Remote overlay appeared for upstream path '${p}'.`);
          }
        }
      } else {
        const lf = liveByPath.get(p);
        if (!lf) {
          const isSelfArchive =
            canRecognizeSelfReplay &&
            localItemByPath.get(p)?.plannedAction === "archive_native_file";
          if (!isSelfArchive) {
            drifts.push(`Remote file '${p}' was removed in Notion.`);
          }
        } else if (lf.sha256 && lf.sha256 !== bf.sha256) {
          let actualLiveSha = lf.sha256;
          if (!lf.externalUrl && lf.attachmentUrls.length === 0) {
            const liveTxt = yield* notion
              .readFileBody({ filePageId: lf.id, filePath: lf.path })
              .pipe(Effect.catch(() => Effect.succeed(null)));
            if (liveTxt !== null) {
              try {
                actualLiveSha = sha256Hex(decodeSupportingFilePayload(liveTxt));
              } catch {
                // Keep property sha256 fallback if payload cannot be decoded
              }
            }
          }
          if (actualLiveSha !== bf.sha256 && !isSelfFileWriteReplay(p, lf, actualLiveSha)) {
            drifts.push(
              `Remote file '${p}' SHA256 changed (${bf.sha256.slice(0, 8)} -> ${actualLiveSha.slice(0, 8)}).`,
            );
          }
        }
      }
    }
    for (const [p, lf] of liveByPath) {
      if (lf.status === "delete") {
        const isSelfDelete =
          canRecognizeSelfReplay &&
          localItemByPath.get(p)?.plannedAction === "upsert_file_delete_overlay";
        if (args.meta.baseFiles[p] && !isSelfDelete) {
          drifts.push(`Remote file '${p}' was marked deleted in Notion.`);
        }
      } else if (!args.meta.baseFiles[p]) {
        if (!isSelfFileWriteReplay(p, lf, lf.sha256)) {
          drifts.push(`New remote file '${p}' was added in Notion.`);
        }
      }
    }
    return drifts;
  });
}

export function looksLikeExplicitFilesystemPath(rawTarget: string): boolean {
  if (
    rawTarget === "." ||
    rawTarget === ".." ||
    rawTarget === "~" ||
    rawTarget.startsWith("./") ||
    rawTarget.startsWith("../") ||
    rawTarget.startsWith("~/") ||
    rawTarget.startsWith("~\\") ||
    rawTarget.startsWith("$HOME/") ||
    rawTarget.startsWith("$HOME\\") ||
    rawTarget.startsWith("${HOME}/") ||
    rawTarget.startsWith("${HOME}\\") ||
    rawTarget.startsWith("$XDG_") ||
    rawTarget.startsWith("${XDG_") ||
    /^[A-Za-z]:[\\/]/.test(rawTarget) ||
    nodePath.isAbsolute(rawTarget) ||
    rawTarget.includes("\\")
  ) {
    return true;
  }
  if (rawTarget.endsWith("/")) return true;
  const slashSegments = rawTarget.split("/").filter(Boolean);
  return slashSegments.length > 2;
}

export function resolveWorkdirTarget(args: {
  readonly target: string;
  readonly mode: "diff" | "push" | "abort";
  readonly libraryId?: string;
}): Effect.Effect<
  { readonly workdir: string; readonly meta: WorkMeta },
  ConfigError | NotFoundError | ConflictError | StoreError,
  StorePort
> {
  return Effect.gen(function* () {
    const rawTarget = args.target.trim();
    if (!rawTarget) {
      return yield* Effect.fail(
        new ConfigError({
          message: `Empty target passed to 'ntn-skills ${args.mode}'. Expected an open workdir path or '[<source>/]<skill>'.`,
        }),
      );
    }

    const store = yield* StorePort;
    const isExplicitPath = looksLikeExplicitFilesystemPath(rawTarget);
    if (isExplicitPath) {
      const absCandidate = resolveHomePath(rawTarget);
      const st = yield* Effect.promise(() => fsp.stat(absCandidate).catch(() => null));
      if (st) {
        if (!st.isDirectory()) {
          return yield* Effect.fail(
            new ConfigError({
              path: absCandidate,
              message: `Target path '${absCandidate}' is not a directory.`,
            }),
          );
        }
        const metaRes = yield* readWorkMeta(absCandidate).pipe(Effect.result);
        if (metaRes._tag === "Success") {
          return { workdir: absCandidate, meta: metaRes.success };
        }
        if (metaRes.failure._tag === "StoreError") {
          return yield* Effect.fail(metaRes.failure);
        }
        if (args.mode === "push") {
          return yield* Effect.fail(
            new ConfigError({
              path: absCandidate,
              message: `Directory '${absCandidate}' is not an 'ntn-skills edit' workspace (missing ${WORK_META_FILE}). To overwrite an existing Notion skill directly from a plain local directory, pass --overwrite or --to <skill-name> (preview changes first with --dry-run).`,
              hints: [`ntn-skills push "${absCandidate}" --overwrite --dry-run`],
            }),
          );
        }
        return yield* Effect.fail(
          new NotFoundError({
            entity: "workdir",
            target: absCandidate,
            message: `Directory '${absCandidate}' is not an 'ntn-skills edit' workspace (missing ${WORK_META_FILE}).`,
            hints: ["ntn-skills work list"],
          }),
        );
      }
      return yield* Effect.fail(
        new NotFoundError({
          entity: "workdir",
          target: absCandidate,
          message: `Edit workspace directory not found: '${absCandidate}'. Run 'ntn-skills work list' to inspect open workspaces or 'ntn-skills edit <skill>' to start one.`,
          hints: ["ntn-skills work list"],
        }),
      );
    }

    // Non-path bare target (`<skill>`, `<source>/<skill>`, or managed workdir folder name inside workRoot):
    // strictly look up inside `store.paths.workRoot` and NEVER resolve against same-named plain directories in `cwd`!
    if (!rawTarget.includes("/") && nodePath.basename(rawTarget) === rawTarget) {
      const directManagedCandidate = nodePath.join(store.paths.workRoot, rawTarget);
      const directStat = yield* Effect.promise(() =>
        fsp.stat(directManagedCandidate).catch(() => null),
      );
      if (directStat?.isDirectory()) {
        const directMeta = yield* readWorkMeta(directManagedCandidate).pipe(Effect.result);
        if (directMeta._tag === "Success") {
          return { workdir: directManagedCandidate, meta: directMeta.success };
        }
      }
    }

    const parsed = splitScopedSkillTarget(rawTarget);
    if (parsed.invalid || !parsed.skillName) {
      return yield* Effect.fail(
        new ConfigError({
          message: `Invalid skill or workspace target '${rawTarget}'. Expected an open workdir path, '<skill>', or '<source>/<skill>'.`,
        }),
      );
    }

    const cfg = yield* store.readConfig().pipe(Effect.catch(() => Effect.succeed(null)));
    const resolvedLibId = args.libraryId
      ? normalizeUuid(args.libraryId)
      : cfg
        ? normalizeUuid(process.env.NTN_SKILLS_LIBRARY ?? cfg.default_library)
        : undefined;
    const cat = yield* store.readCatalog().pipe(Effect.catch(() => Effect.succeed(null)));
    const sourcesRecord = resolvedLibId ? cat?.libraries[resolvedLibId]?.sources : undefined;

    const openWorkdirs = yield* listWorkdirsCommand(
      resolvedLibId ? { libraryId: resolvedLibId } : undefined,
    );
    const scopedPool = openWorkdirs.filter(
      (w) =>
        !parsed.scopedSource ||
        matchesSourceFilter(
          {
            originSourceId: w.meta.originSourceId,
            originRepoUrl: w.meta.originRepoUrl,
          },
          parsed.scopedSource,
          sourcesRecord,
        ),
    );

    const needleLower = parsed.skillName.toLowerCase();
    const exact = scopedPool.filter((w) => w.meta.skillName.toLowerCase() === needleLower);
    const needleSlug = normalizeSkillSlug(parsed.skillName);
    const matches =
      exact.length > 0
        ? exact
        : needleSlug
          ? scopedPool.filter((w) => normalizeSkillSlug(w.meta.skillName) === needleSlug)
          : [];

    if (matches.length === 1) {
      return matches[0]!;
    }
    if (matches.length > 1) {
      const sorted = [...matches].sort((a, b) => a.workdir.localeCompare(b.workdir));
      const details = sorted.map((m) => {
        const srcSlug = resolveEntrySourceInfo(
          { originSourceId: m.meta.originSourceId, originRepoUrl: m.meta.originRepoUrl },
          sourcesRecord,
        ).sourceSlug;
        const label = srcSlug ? `${srcSlug}/${m.meta.skillName}` : m.meta.skillName;
        return `${m.workdir} (${label}, created ${m.meta.createdAt})`;
      });
      return yield* Effect.fail(
        new ConflictError({
          kind: "duplicate_name",
          message: `Multiple open edit workspaces match '${rawTarget}'; pass an explicit workdir path${!parsed.scopedSource ? " or '<source>/<skill>'" : ""}:`,
          details,
          hints: sorted.map((m) => `ntn-skills ${args.mode} "${m.workdir}"`),
        }),
      );
    }

    return yield* Effect.fail(
      new NotFoundError({
        entity: "workdir",
        target: rawTarget,
        message: `No open edit workspace found for '${rawTarget}'. Run 'ntn-skills edit "${rawTarget}"' to open a workspace first.`,
        hints: [`ntn-skills edit "${rawTarget}"`, "ntn-skills work list"],
      }),
    );
  });
}

export function diffWorkdirCommand(args: {
  readonly workdir: string;
  readonly remote?: boolean;
  readonly libraryId?: string;
}): Effect.Effect<
  DiffReport,
  ConfigError | NotFoundError | ConflictError | NotionApiError | AuthError | StoreError,
  NotionPort | StorePort
> {
  return Effect.gen(function* () {
    const store = yield* StorePort;
    const resolved = yield* resolveWorkdirTarget({
      target: args.workdir,
      mode: "diff",
      ...(args.libraryId ? { libraryId: args.libraryId } : {}),
    });
    const absWork = resolved.workdir;
    const meta = resolved.meta;
    const [cfg, cat] = yield* Effect.all([
      store.readConfig().pipe(Effect.catch(() => Effect.succeed(null))),
      store.readCatalog().pipe(Effect.catch(() => Effect.succeed(null))),
    ]);
    const catLibState = cat?.libraries[normalizeUuid(meta.libraryId)] ?? null;
    const catSkill = catLibState?.skills[meta.skillId];
    const boundLu =
      !meta.originSourceId && cfg
        ? yield* Effect.promise(() =>
            resolveBoundLocalUpstreamDirectory({
              config: cfg,
              libState: catLibState,
              skill: catSkill ?? {
                id: meta.skillId,
                name: meta.skillName,
                originSourceId: meta.originSourceId,
                sourcePath: meta.sourcePath,
              },
            }),
          )
        : null;
    const hasLocalUpstream = Boolean(
      !meta.originSourceId &&
        (boundLu ||
          isLocalUpstreamSentinelSkill(meta) ||
          (catSkill && isLocalUpstreamSentinelSkill(catSkill))),
    );
    const local = yield* Effect.tryPromise({
      try: () => computeLocalDiff(absWork, meta, { hasLocalUpstream }),
      catch: (e) => new StoreError({ path: absWork, message: String(e) }),
    });
    const baseReport = {
      workdir: absWork,
      skillName: meta.skillName,
      libraryId: meta.libraryId,
      descriptionChanged: local.descriptionChanged,
      items: local.items,
      ...(local.blockedFiles.length > 0 ? { blockedFiles: local.blockedFiles } : {}),
    };
    if (!args.remote) return baseReport;

    const { binding } = yield* loadResolvedLibrary(meta.libraryId);
    const drifts = yield* inspectRemoteDrift({
      meta,
      filesDs: binding.files_ds,
      knownFiles: catLibState?.files ?? null,
      localDiff: local,
    });
    return { ...baseReport, remoteDrifted: drifts.length > 0, remoteDriftDetails: drifts };
  });
}

export interface PushSingleWorkdirInternalResult {
  readonly report: PushReport;
  readonly libraryId: string;
  readonly skillId: string;
  readonly touchedFileIds: ReadonlyArray<string>;
  readonly archivedFileIds: ReadonlyArray<string>;
  readonly wroteRemote: boolean;
  readonly shouldTrash: boolean;
}

export function pushSingleWorkdirInternal(args: {
  readonly workdir: string;
  readonly dryRun?: boolean;
  readonly force?: boolean;
  readonly deferSyncAndTrash?: boolean;
  readonly libraryId?: string;
}): Effect.Effect<
  PushSingleWorkdirInternalResult,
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
    yield* assertWritableConfigOrFail(preflightCfg, "push");
    const resolvedTarget = yield* resolveWorkdirTarget({
      target: args.workdir,
      mode: "push",
      ...(args.libraryId ? { libraryId: args.libraryId } : {}),
    });
    const absWork = resolvedTarget.workdir;
    const meta = resolvedTarget.meta;
    const { config, libraryId, binding } = yield* loadResolvedLibrary(meta.libraryId);
    const catBeforePush = yield* store.readCatalog().pipe(Effect.catch(() => Effect.succeed(null)));
    const catLibState = catBeforePush?.libraries[libraryId] ?? null;
    const catSkill = catLibState?.skills[meta.skillId];
    const boundLocalUpstream = !meta.originSourceId
      ? yield* Effect.promise(() =>
          resolveBoundLocalUpstreamDirectory({
            config,
            libState: catLibState,
            skill: catSkill ?? {
              id: meta.skillId,
              name: meta.skillName,
              originSourceId: meta.originSourceId,
              sourcePath: meta.sourcePath,
            },
          }),
        )
      : null;
    const isLocalUpstreamBackedOffline = Boolean(
      !meta.originSourceId &&
        (boundLocalUpstream ||
          isLocalUpstreamSentinelSkill(meta) ||
          (catSkill && isLocalUpstreamSentinelSkill(catSkill))),
    );
    const inManagedWorkRoot = yield* Effect.promise(() =>
      isDirectChildOfWorkRoot(absWork, store.paths.workRoot),
    );

    const runPush = Effect.gen(function* () {
      const scan = yield* Effect.tryPromise({
        try: () => scanLocalSkillDirectory(absWork),
        catch: (e) => new StoreError({ path: absWork, message: String(e) }),
      });
      yield* assertNoBlockedSkillFiles(scan);

      let isLocalUpstreamBacked = isLocalUpstreamBackedOffline;
      if (!args.dryRun && !meta.originSourceId && !isLocalUpstreamBacked) {
        const liveSkForLineage = yield* notion.getSkillRecord(meta.skillId);
        if (liveSkForLineage && isLocalUpstreamSentinelSkill(liveSkForLineage)) {
          isLocalUpstreamBacked = true;
        }
      }
      const isUpstreamBacked = Boolean(meta.originSourceId || isLocalUpstreamBacked);

      const local = yield* Effect.tryPromise({
        try: () => computeLocalDiff(absWork, meta, { hasLocalUpstream: isLocalUpstreamBacked }),
        catch: (e) => new StoreError({ path: absWork, message: String(e) }),
      });

      if (args.dryRun) {
        return {
          report: {
            workdir: absWork,
            skillName: meta.skillName,
            dryRun: true,
            noChanges: local.items.length === 0 && !local.descriptionChanged,
            updatedFiles: local.items.filter((i) => i.path !== "SKILL.md").length,
            updatedMain: local.items.some((i) => i.path === "SKILL.md"),
            newRevision: null,
            workdirCleaned: false,
            customMainActive: Boolean(
              isUpstreamBacked &&
                (meta.baseCustomMain || local.items.some((i) => i.path === "SKILL.md")),
            ),
            originSourceId: meta.originSourceId,
          },
          libraryId,
          skillId: meta.skillId,
          touchedFileIds: [],
          archivedFileIds: [],
          wroteRemote: false,
          shouldTrash: false,
        };
      }

      if (local.items.length === 0 && !local.descriptionChanged) {
        if (!args.deferSyncAndTrash && inManagedWorkRoot) {
          yield* trashPathEffect(absWork);
        }
        return {
          report: {
            workdir: absWork,
            skillName: meta.skillName,
            dryRun: false,
            noChanges: true,
            updatedFiles: 0,
            updatedMain: false,
            newRevision: null,
            workdirCleaned: Boolean(!args.deferSyncAndTrash && inManagedWorkRoot),
            customMainActive: Boolean(isUpstreamBacked && meta.baseCustomMain),
            originSourceId: meta.originSourceId,
          },
          libraryId,
          skillId: meta.skillId,
          touchedFileIds: [],
          archivedFileIds: [],
          wroteRemote: false,
          shouldTrash: inManagedWorkRoot,
        };
      }

      if (!args.force) {
        const drifts = yield* inspectRemoteDrift({
          meta,
          filesDs: binding.files_ds,
          knownFiles: catLibState?.files ?? null,
          localDiff: local,
        });
        if (drifts.length > 0) {
          return yield* Effect.fail(
            new ConflictError({
              kind: "baseline_drift",
              message: `Remote skill '${meta.skillName}' drifted since edit baseline; refusing push (workdir preserved at ${absWork}). Pass --force to overwrite.`,
              details: drifts,
            }),
          );
        }
      }

      let updatedFilesCount = 0;
      const touchedFileIds: string[] = [];
      const archivedFileIds: string[] = [];
      const nonMainItems = local.items.filter((i) => i.path !== "SKILL.md");
      const remoteFilesByPath = new Map<string, FileRecord[]>();
      if (nonMainItems.length > 0) {
        const metaKnownFileIds = Object.values(meta.baseFiles)
          .map((bf) => bf.pageId)
          .filter((id): id is string => Boolean(id));
        const existingRemote = yield* getSkillFilesHydrated({
          filesDs: binding.files_ds,
          skillId: meta.skillId,
          knownFiles: catLibState?.files ?? null,
          knownFileIds: metaKnownFileIds,
        });
        for (const rf of normalizeOverlayFiles(existingRemote)) {
          const bucket = remoteFilesByPath.get(rf.path) ?? [];
          bucket.push(rf);
          remoteFilesByPath.set(rf.path, bucket);
        }
      }

      for (const item of local.items) {
        if (item.path === "SKILL.md") continue;
        const baseEntry = meta.baseFiles[item.path];
        const existingForPath = remoteFilesByPath.get(item.path) ?? [];
        const newestExistingId =
          existingForPath.length > 0 ? existingForPath[existingForPath.length - 1]!.id : null;
        const normBasePageId = baseEntry?.pageId ? normalizeUuid(baseEntry.pageId) : null;
        const verifiedBaseId =
          normBasePageId && existingForPath.some((rf) => rf.id === normBasePageId)
            ? normBasePageId
            : null;
        const primaryExistingId = verifiedBaseId ?? newestExistingId;
        const extraDuplicateIds = existingForPath
          .map((rf) => rf.id)
          .filter((id) => id !== primaryExistingId);

        if (item.plannedAction === "archive_native_file") {
          const toArchive = [
            ...(primaryExistingId ? [primaryExistingId] : []),
            ...extraDuplicateIds,
          ];
          for (const pid of toArchive) {
            yield* notion.archivePage({ libraryId, pageId: pid });
            archivedFileIds.push(pid);
          }
          if (toArchive.length > 0) {
            updatedFilesCount++;
          }
          continue;
        }

        if (item.plannedAction === "upsert_file_delete_overlay") {
          const delRes = yield* withRetryableReadback(
            notion.upsertFilePage({
              libraryId,
              filesDs: binding.files_ds,
              existingPageId: primaryExistingId,
              skillId: meta.skillId,
              path: item.path,
              status: "delete",
              externalUrl: "",
              sha256: "",
              executable: false,
              textContent: "",
            }),
            () =>
              notion.getSkillFiles({ filesDs: binding.files_ds, skillId: meta.skillId }).pipe(
                Effect.map((rf) => {
                  const landed = rf.find((f) => f.path === item.path && f.status === "delete");
                  return landed ? { pageId: landed.id } : null;
                }),
              ),
          );
          touchedFileIds.push(delRes.pageId);
          for (const dupId of extraDuplicateIds) {
            if (dupId !== delRes.pageId) {
              yield* notion.archivePage({ libraryId, pageId: dupId });
              archivedFileIds.push(dupId);
            }
          }
          updatedFilesCount++;
          continue;
        }

        const curFile = local.currentFiles.get(item.path)!;
        const textContent = yield* encodeSupportingFileEffect(curFile.bytes, item.path);
        const expectedSha = sha256Hex(curFile.bytes);
        const baseSha256 =
          baseEntry?.upstreamSha256 ??
          (baseEntry?.origin === "upstream" ? baseEntry.sha256 : undefined) ??
          meta.deletedUpstreamShaByPath?.[item.path] ??
          (isLocalUpstreamBacked ? (baseEntry?.sha256 ?? ZERO_BASE_SHA256) : undefined);

        const ovRes = yield* withRetryableReadback(
          notion.upsertFilePage({
            libraryId,
            filesDs: binding.files_ds,
            existingPageId: primaryExistingId,
            skillId: meta.skillId,
            path: item.path,
            status: "override",
            externalUrl: "",
            sha256: expectedSha,
            ...(baseSha256 ? { baseSha256 } : {}),
            executable: curFile.executable,
            textContent,
          }),
          () =>
            Effect.gen(function* () {
              const remoteFiles = yield* notion.getSkillFiles({
                filesDs: binding.files_ds,
                skillId: meta.skillId,
              });
              const candidate = remoteFiles.find(
                (f) => f.path === item.path && f.status === "override",
              );
              if (candidate && candidate.sha256 === expectedSha) {
                const remoteBody = yield* notion.readFileBody({
                  filePageId: candidate.id,
                  filePath: item.path,
                });
                if (sha256Hex(decodeSupportingFilePayload(remoteBody)) === expectedSha) {
                  return { pageId: candidate.id };
                }
              }
              return null;
            }),
        );
        touchedFileIds.push(ovRes.pageId);
        for (const dupId of extraDuplicateIds) {
          if (dupId !== ovRes.pageId) {
            yield* notion.archivePage({ libraryId, pageId: dupId });
            archivedFileIds.push(dupId);
          }
        }
        updatedFilesCount++;
      }

      const updatedMain = local.items.some((i) => i.path === "SKILL.md");
      if (updatedMain) {
        const mainText = new TextDecoder().decode(local.currentFiles.get("SKILL.md")!.bytes);
        yield* withRetryableReadback(
          notion.writeSkillBody({
            libraryId,
            skillId: meta.skillId,
            markdownBody: mainText,
            preserveUpstreamChild: Boolean(meta.originSourceId),
          }),
          () =>
            notion
              .readSkillBody(meta.skillId)
              .pipe(
                Effect.map((rb) =>
                  isNotionMarkdownEquivalent(rb.rawMarkdown, mainText)
                    ? { upstreamFilesPageId: rb.upstreamFilesPageId }
                    : null,
                ),
              ),
        );
      }

      const preservedSubDigest = meta.originSourceId
        ? extractSubtreeDigestFromRevision(meta.baseRevision)
        : null;
      const newRevision = makeRevisionStamp(preservedSubDigest);
      yield* notion.updateSkillProps({
        libraryId,
        skillId: meta.skillId,
        ...(isLocalUpstreamBacked ? { sourcePath: LOCAL_UPSTREAM_SOURCE_PATH } : {}),
        ...(local.descriptionChanged
          ? {
              description: local.descriptionChanged.to,
              ...(isUpstreamBacked ? { customDescription: true } : {}),
            }
          : {}),
        ...(isUpstreamBacked && updatedMain ? { customMain: true } : {}),
        revision: newRevision,
      });

      let syncWarnings: ReadonlyArray<string> = [];
      if (!args.deferSyncAndTrash) {
        const syncRep = yield* syncCommand({
          libraryId,
          dedupeWindowMs: 0,
          readYourWrites: { skillIds: [meta.skillId], fileIds: touchedFileIds, archivedFileIds },
        });
        syncWarnings = syncRep.warnings;
        if (inManagedWorkRoot) {
          yield* trashPathEffect(absWork);
        }
      }

      const customMainActive = Boolean(isUpstreamBacked && (updatedMain || meta.baseCustomMain));
      let originSourceName: string | null = null;
      let qualifiedName = meta.skillName;
      let ownedRepoDir: string | null = null;
      if (meta.originSourceId) {
        const cat = yield* store.readCatalog().pipe(Effect.catch(() => Effect.succeed(null)));
        const sourcesRecord = cat?.libraries[libraryId]?.sources ?? {};
        const srcRec = sourcesRecord[meta.originSourceId];
        originSourceName = srcRec?.name ?? null;
        const srcSlug = resolveEntrySourceInfo(
          {
            originSourceId: meta.originSourceId,
            originSourceName,
            originRepoUrl: meta.originRepoUrl,
          },
          sourcesRecord,
        ).sourceSlug;
        if (srcSlug) qualifiedName = `${srcSlug}/${meta.skillName}`;
        if (srcRec) {
          const ownedMatch = yield* Effect.promise(() =>
            resolveOwnedRepoCheckoutForSource({
              config,
              source: srcRec,
              skillName: meta.skillName,
              qualifiedName,
              requireOwned: false,
            }).catch(() => null),
          );
          ownedRepoDir = ownedMatch?.repoRoot ?? null;
        }
      }

      return {
        report: {
          workdir: absWork,
          skillName: meta.skillName,
          dryRun: false,
          noChanges: false,
          updatedFiles: updatedFilesCount,
          updatedMain,
          newRevision,
          workdirCleaned: Boolean(!args.deferSyncAndTrash && inManagedWorkRoot),
          customMainActive,
          originSourceId: meta.originSourceId,
          originSourceName,
          qualifiedName,
          ownedRepoDir,
          ...(() => {
            const fileEntries = Array.from(
              local.currentFiles.entries(),
              ([p, f]) => [p, f.bytes] as const,
            );
            const portWarn = formatHardcodedStorePathWarning(
              qualifiedName,
              detectHardcodedStorePathsInFileMap({
                skillName: meta.skillName,
                skillId: meta.skillId,
                files: fileEntries,
              }),
            );
            const isOwnedSkill = !meta.originSourceId || ownedRepoDir !== null;
            const authoringWarn = isOwnedSkill
              ? formatOwnedSkillAuthoringPortabilityWarning(
                  qualifiedName,
                  detectOwnedSkillAuthoringPortabilityInFileMap({
                    skillName: meta.skillName,
                    skillId: meta.skillId,
                    files: fileEntries,
                  }),
                )
              : null;
            const merged = [...syncWarnings];
            if (portWarn && !merged.includes(portWarn)) merged.push(portWarn);
            if (authoringWarn && !merged.includes(authoringWarn)) merged.push(authoringWarn);
            return merged.length > 0 ? { warnings: merged } : {};
          })(),
        },
        libraryId,
        skillId: meta.skillId,
        touchedFileIds,
        archivedFileIds,
        wroteRemote: true,
        shouldTrash: inManagedWorkRoot,
      };
    });

    return args.dryRun
      ? yield* runPush
      : yield* store.withExclusiveLock(
          `push-${libraryId.slice(0, 8)}`,
          store.withLibrarySyncLock(libraryId, runPush),
        );
  });
}

export function pushWorkdirCommand(args: {
  readonly workdir: string;
  readonly dryRun?: boolean;
  readonly force?: boolean;
  readonly libraryId?: string;
}): Effect.Effect<
  PushReport,
  | ConfigError
  | NotFoundError
  | ConflictError
  | NotionApiError
  | AuthError
  | UpstreamError
  | StoreError,
  NotionPort | StorePort | UpstreamPort
> {
  return pushSingleWorkdirInternal(args).pipe(Effect.map((r) => r.report));
}

export function abortWorkdirCommand(
  workdir: string,
  options?: { readonly libraryId?: string },
): Effect.Effect<string, ConfigError | NotFoundError | ConflictError | StoreError, StorePort> {
  return Effect.gen(function* () {
    const store = yield* StorePort;
    const resolved = yield* resolveWorkdirTarget({
      target: workdir,
      mode: "abort",
      ...(options?.libraryId ? { libraryId: options.libraryId } : {}),
    });
    const abs = resolved.workdir;
    const inWorkRoot = yield* Effect.promise(() =>
      isDirectChildOfWorkRoot(abs, store.paths.workRoot),
    );
    if (!inWorkRoot) {
      return yield* Effect.fail(
        new ConflictError({
          kind: "foreign_target",
          message: `Refusing to abort directory '${abs}' because it is outside managed workspaces root '${store.paths.workRoot}'. Remove external directories manually if no longer needed.`,
        }),
      );
    }
    yield* trashPathEffect(abs);
    return abs;
  });
}

export interface AbortWorkdirsBatchItem {
  readonly workdir: string;
  readonly skillName: string;
  readonly action: "trashed" | "would_trash" | "skipped_dirty";
  readonly changedFilesCount: number;
}

export interface AbortWorkdirsBatchReport {
  readonly dryRun: boolean;
  readonly unchangedOnly: boolean;
  readonly trashedWorkdirs: ReadonlyArray<string>;
  readonly items: ReadonlyArray<AbortWorkdirsBatchItem>;
  readonly skippedDirty: ReadonlyArray<{
    readonly workdir: string;
    readonly skillName: string;
    readonly changedFilesCount: number;
  }>;
}

export function abortWorkdirsBatchCommand(args: {
  readonly targets?: ReadonlyArray<string>;
  readonly unchanged?: boolean;
  readonly dryRun?: boolean;
  readonly libraryId?: string;
}): Effect.Effect<
  AbortWorkdirsBatchReport,
  ConfigError | NotFoundError | ConflictError | StoreError,
  StorePort
> {
  return Effect.gen(function* () {
    const store = yield* StorePort;
    const cfg = yield* store.readConfig().pipe(Effect.catch(() => Effect.succeed(null)));
    yield* assertWritableConfigOrFail(cfg, "abort");
    const explicitTargets = (args.targets ?? []).map((t) => t.trim()).filter(Boolean);
    const unchangedOnly = Boolean(args.unchanged);
    const isDryRun = Boolean(args.dryRun);

    if (explicitTargets.length === 0 && !unchangedOnly) {
      return yield* Effect.fail(
        new ConfigError({
          message:
            "Specify at least one workspace/skill <target...> or pass --unchanged to discard all clean open workspaces.",
        }),
      );
    }

    const resolvedLibId = args.libraryId
      ? normalizeUuid(args.libraryId)
      : cfg
        ? normalizeUuid(process.env.NTN_SKILLS_LIBRARY ?? cfg.default_library)
        : undefined;

    const candidates: Array<{ readonly workdir: string; readonly meta: WorkMeta }> = [];
    const seenWorkdirs = new Set<string>();
    if (explicitTargets.length > 0) {
      for (const rawTarget of explicitTargets) {
        const resolved = yield* resolveWorkdirTarget({
          target: rawTarget,
          mode: "abort",
          ...(resolvedLibId ? { libraryId: resolvedLibId } : {}),
        });
        const inWorkRoot = yield* Effect.promise(() =>
          isDirectChildOfWorkRoot(resolved.workdir, store.paths.workRoot),
        );
        if (!inWorkRoot) {
          return yield* Effect.fail(
            new ConflictError({
              kind: "foreign_target",
              message: `Refusing to abort directory '${resolved.workdir}' because it is outside managed workspaces root '${store.paths.workRoot}'. Remove external directories manually if no longer needed.`,
            }),
          );
        }
        if (!seenWorkdirs.has(resolved.workdir)) {
          seenWorkdirs.add(resolved.workdir);
          candidates.push(resolved);
        }
      }
    } else {
      const open = yield* listWorkdirsCommand(
        resolvedLibId ? { libraryId: resolvedLibId } : undefined,
      );
      for (const w of open) {
        if (!seenWorkdirs.has(w.workdir)) {
          seenWorkdirs.add(w.workdir);
          candidates.push(w);
        }
      }
    }

    const trashedWorkdirs: string[] = [];
    const items: AbortWorkdirsBatchItem[] = [];
    const skippedDirty: Array<{ workdir: string; skillName: string; changedFilesCount: number }> =
      [];

    for (const cand of candidates) {
      const inWorkRoot = yield* Effect.promise(() =>
        isDirectChildOfWorkRoot(cand.workdir, store.paths.workRoot),
      );
      if (!inWorkRoot) {
        return yield* Effect.fail(
          new ConflictError({
            kind: "foreign_target",
            message: `Refusing to abort directory '${cand.workdir}' because it is outside managed workspaces root '${store.paths.workRoot}'.`,
          }),
        );
      }
      let changedFilesCount = 0;
      let isDirty = false;
      if (unchangedOnly || isDryRun) {
        const diff = yield* Effect.promise(async () => {
          try {
            const res = await computeLocalDiff(cand.workdir, cand.meta);
            const count =
              res.items.length +
              res.blockedFiles.length +
              (res.descriptionChanged && !res.items.some((i) => i.path === "SKILL.md") ? 1 : 0);
            return { isDirty: count > 0, count };
          } catch {
            return { isDirty: true, count: 1 };
          }
        });
        isDirty = diff.isDirty;
        changedFilesCount = diff.count;
      }

      if (unchangedOnly && isDirty) {
        skippedDirty.push({
          workdir: cand.workdir,
          skillName: cand.meta.skillName,
          changedFilesCount,
        });
        items.push({
          workdir: cand.workdir,
          skillName: cand.meta.skillName,
          action: "skipped_dirty",
          changedFilesCount,
        });
        continue;
      }

      if (!isDryRun) {
        yield* trashPathEffect(cand.workdir);
      }
      trashedWorkdirs.push(cand.workdir);
      items.push({
        workdir: cand.workdir,
        skillName: cand.meta.skillName,
        action: isDryRun ? "would_trash" : "trashed",
        changedFilesCount,
      });
    }

    return {
      dryRun: isDryRun,
      unchangedOnly,
      trashedWorkdirs,
      items,
      skippedDirty,
    };
  });
}

export function listWorkdirsCommand(args?: {
  readonly libraryId?: string;
}): Effect.Effect<
  ReadonlyArray<{ readonly workdir: string; readonly meta: WorkMeta }>,
  StoreError,
  StorePort
> {
  return Effect.gen(function* () {
    const store = yield* StorePort;
    const targetLib = args?.libraryId ? normalizeUuid(args.libraryId) : undefined;
    return yield* Effect.tryPromise({
      try: async () => {
        const dirs = await fsp.readdir(store.paths.workRoot).catch(() => [] as string[]);
        const out: Array<{ workdir: string; meta: WorkMeta }> = [];
        for (const d of dirs.sort()) {
          if (d.startsWith(".")) continue;
          const full = nodePath.join(store.paths.workRoot, d);
          try {
            const raw = await fsp.readFile(nodePath.join(full, WORK_META_FILE), "utf8");
            const meta = Schema.decodeUnknownSync(WorkMetaSchema)(JSON.parse(raw));
            if (targetLib && meta.libraryId && normalizeUuid(meta.libraryId) !== targetLib) {
              continue;
            }
            out.push({ workdir: full, meta });
          } catch {
            // ignore non-workdir
          }
        }
        return out;
      },
      catch: (e) => new StoreError({ path: store.paths.workRoot, message: String(e) }),
    });
  });
}

export interface CleanWorkdirsReport {
  readonly olderThanDays: number;
  readonly forceDirty: boolean;
  readonly dryRun: boolean;
  readonly cleaned: ReadonlyArray<string>;
  readonly skippedDirty: ReadonlyArray<{
    readonly workdir: string;
    readonly skillName: string;
    readonly changedFilesCount: number;
  }>;
  readonly warnings: ReadonlyArray<string>;
}

export function cleanWorkdirsWithReportCommand(args?: {
  readonly olderThanDays?: number;
  readonly forceDirty?: boolean;
  readonly dryRun?: boolean;
  readonly libraryId?: string;
}): Effect.Effect<CleanWorkdirsReport, ConflictError | StoreError, StorePort> {
  return Effect.gen(function* () {
    const store = yield* StorePort;
    const cfg = yield* store.readConfig().pipe(Effect.catch(() => Effect.succeed(null)));
    yield* assertWritableConfigOrFail(cfg, "work clean");
    const olderThanDays = args?.olderThanDays ?? 7;
    const forceDirty = Boolean(args?.forceDirty);
    const dryRun = Boolean(args?.dryRun);
    const all = yield* listWorkdirsCommand(
      args?.libraryId ? { libraryId: args.libraryId } : undefined,
    );
    const cutoff = (yield* Clock.currentTimeMillis) - olderThanDays * 86_400_000;
    const cleaned: string[] = [];
    const skippedDirty: Array<{ workdir: string; skillName: string; changedFilesCount: number }> =
      [];
    const warnings: string[] = [];

    for (const item of all) {
      const created = Date.parse(item.meta.createdAt);
      if (Number.isNaN(created) || created > cutoff) {
        continue;
      }
      const diffInfo = yield* Effect.promise(async () => {
        try {
          const diff = await computeLocalDiff(item.workdir, item.meta);
          const count =
            diff.items.length +
            diff.blockedFiles.length +
            (diff.descriptionChanged && !diff.items.some((i) => i.path === "SKILL.md") ? 1 : 0);
          return { isDirty: count > 0, count };
        } catch {
          return { isDirty: true, count: 1 };
        }
      });

      if (diffInfo.isDirty && !forceDirty) {
        skippedDirty.push({
          workdir: item.workdir,
          skillName: item.meta.skillName,
          changedFilesCount: diffInfo.count,
        });
        warnings.push(
          `Retained expired dirty workspace '${item.workdir}' (skill '${item.meta.skillName}', ${diffInfo.count} unpushed change(s)); inspect with 'ntn-skills diff "${item.workdir}"', push, or pass --force-dirty to clean.`,
        );
        continue;
      }

      if (!dryRun) {
        yield* trashPathEffect(item.workdir);
      }
      cleaned.push(item.workdir);
    }

    return {
      olderThanDays,
      forceDirty,
      dryRun,
      cleaned,
      skippedDirty,
      warnings,
    };
  });
}

export function cleanWorkdirsCommand(
  olderThanDays = 7,
  options?: { readonly forceDirty?: boolean; readonly libraryId?: string },
): Effect.Effect<ReadonlyArray<string>, ConflictError | StoreError, StorePort> {
  return cleanWorkdirsWithReportCommand({
    olderThanDays,
    ...(options?.forceDirty ? { forceDirty: true } : {}),
    ...(options?.libraryId ? { libraryId: options.libraryId } : {}),
  }).pipe(Effect.map((rep) => rep.cleaned));
}

function resolveImportedSkillVisibility(
  disableModelInvocation: boolean,
  requestedVisibility?: SkillVisibility,
): SkillVisibility {
  return disableModelInvocation ? "manual" : (requestedVisibility ?? "manual");
}

export interface CreateNewSkillOptions {
  readonly dir: string;
  readonly name?: string;
  readonly profiles?: ReadonlyArray<string>;
  readonly scenes?: ReadonlyArray<string>;
  readonly visibility?: SkillVisibility;
  readonly draft?: boolean;
  readonly adopt?: boolean;
  readonly defaultContext?: boolean;
  readonly libraryId?: string;
}

export function createNewSkillCommand(args: CreateNewSkillOptions): Effect.Effect<
  {
    readonly skillId: string;
    readonly name: string;
    readonly status: "active" | "draft";
    readonly visibility: SkillVisibility;
    readonly uploadedFiles: number;
    readonly adoptedSourceDir: boolean;
    readonly adoptedFromExportRoot: boolean;
    readonly exportedAtSourcePath: boolean;
    readonly materializedPath: string | null;
    readonly displayDir: string | null;
    readonly byNameDir: string | null;
    readonly exportPaths: ReadonlyArray<string>;
    readonly inSkillCatalog: boolean;
    readonly warnings?: ReadonlyArray<string>;
  },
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
    const config = yield* store.readConfig();
    yield* assertWritableConfigOrFail(config, "new");
    const { libraryId, binding, catalog, libState } = yield* loadSyncedLibrary(args.libraryId);
    const absDir = resolveHomePath(args.dir);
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
    if (args.adopt === true) {
      yield* assertSafeAdoptTargetEffect(absDir, adoptSafetyCtx);
    }

    const scan = yield* Effect.tryPromise({
      try: () => scanLocalSkillDirectory(absDir),
      catch: (e) =>
        new StoreError({
          path: absDir,
          message: `Cannot read skill directory ${absDir}: ${String(e)}`,
        }),
    });
    yield* assertNoBlockedSkillFiles(scan);
    const files = scan.files;
    const mainFile = files.get("SKILL.md");
    if (!mainFile)
      return yield* Effect.fail(
        new StoreError({ path: absDir, message: `Missing SKILL.md in ${absDir}.` }),
      );

    const rawMain = new TextDecoder().decode(mainFile.bytes);
    const parsed = parseSkillFrontmatter(rawMain);
    const skillName = args.name?.trim()
      ? normalizeSkillSlug(args.name)
      : resolveCanonicalSkillName(parsed.name, nodePath.basename(absDir));
    if (!skillName || !isValidSkillSlug(skillName)) {
      return yield* Effect.fail(
        new ConfigError({
          message: `Invalid skill name for ${absDir}: must form a lowercase hyphenated English slug (a-z, 0-9, -). Pass --name <slug>.`,
        }),
      );
    }
    const duplicateEntry = catalog.entries.find(
      (e) =>
        e.libraryId === libraryId &&
        (e.name.toLowerCase() === skillName.toLowerCase() ||
          normalizeSkillSlug(e.name) === normalizeSkillSlug(skillName)),
    );
    const duplicateLibSkill =
      !duplicateEntry && libState
        ? Object.values(libState.skills).find(
            (s) =>
              s.enabled &&
              (s.name.toLowerCase() === skillName.toLowerCase() ||
                normalizeSkillSlug(s.name) === normalizeSkillSlug(skillName)),
          )
        : undefined;
    const duplicateId = duplicateEntry?.skillId ?? duplicateLibSkill?.id;
    if (duplicateId) {
      const matchingLibSkills = Object.values(libState.skills).filter(
        (s) =>
          isSkillAndSourceEnabled(s, libState.sources) &&
          (s.name.toLowerCase() === skillName.toLowerCase() ||
            normalizeSkillSlug(s.name) === normalizeSkillSlug(skillName)),
      );
      const qualifiedCandidates =
        matchingLibSkills.length > 0
          ? [
              ...new Set(
                matchingLibSkills.map((s) => formatQualifiedSkillCandidate(s, libState.sources)),
              ),
            ].sort()
          : [
              duplicateEntry?.originSourceSlug
                ? `${duplicateEntry.originSourceSlug}/${duplicateEntry.name}`
                : `native/${duplicateEntry?.name ?? duplicateLibSkill?.name ?? skillName}`,
            ];
      const dupSkillName =
        matchingLibSkills[0]?.name ?? duplicateEntry?.name ?? duplicateLibSkill?.name ?? skillName;
      const dirBaseSlug = normalizeSkillSlug(nodePath.basename(absDir));
      const dupSlug = normalizeSkillSlug(dupSkillName);
      const isShadowRename = !args.name?.trim() && dirBaseSlug !== dupSlug;
      const extFp = yield* Effect.promise(() => detectExternalManagedFingerprint(absDir));
      if (isShadowRename || extFp.detected) {
        const dirSlugCollision = Boolean(
          dirBaseSlug &&
            Object.values(libState.skills).some(
              (s) => s.enabled && normalizeSkillSlug(s.name) === dirBaseSlug,
            ),
        );
        const distinctSlug =
          dirBaseSlug &&
          isValidSkillSlug(dirBaseSlug) &&
          dirBaseSlug !== dupSlug &&
          !dirSlugCollision
            ? dirBaseSlug
            : `custom-${dupSlug || skillName}`;
        const reasonDetail = extFp.detected
          ? `and '${absDir}' carries an external managed fingerprint (${extFp.manager ?? extFp.kind})`
          : `while directory basename '${nodePath.basename(absDir)}' differs from frontmatter name '${parsed.name ?? skillName}'`;
        return yield* Effect.fail(
          new ConflictError({
            kind: "duplicate_name",
            message: `Skill '${skillName}' already exists as '${qualifiedCandidates.join(", ")}' (${duplicateId}) ${reasonDetail}. Refusing overwrite suggestion; import under a distinct slug via 'ntn-skills new "${absDir}" --name "${distinctSlug}"' or remove/ignore the external injection.`,
            details: qualifiedCandidates,
            hints: [
              `ntn-skills new "${absDir}" --name "${distinctSlug}"`,
              `ntn-skills info "${qualifiedCandidates[0]!}"`,
            ],
          }),
        );
      }
      const primaryTarget = qualifiedCandidates[0]!;
      const adoptHints =
        qualifiedCandidates.length === 1
          ? [
              `ntn-skills push "${absDir}" --to "${primaryTarget}" --overwrite --adopt`,
              `ntn-skills edit "${primaryTarget}"`,
            ]
          : qualifiedCandidates.map(
              (c) => `ntn-skills push "${absDir}" --to "${c}" --overwrite --adopt`,
            );
      return yield* Effect.fail(
        new ConflictError({
          kind: "duplicate_name",
          message: `Skill '${skillName}' already exists as '${qualifiedCandidates.join(", ")}' (${duplicateId}). Use '${adoptHints[0]!}' (or 'ntn-skills edit "${primaryTarget}"') instead.`,
          details: qualifiedCandidates,
          hints: adoptHints,
        }),
      );
    }

    // Pre-encode all supporting files BEFORE creating the Notion Skills page so oversized/invalid payloads fail atomically without leaving an orphan row
    const preparedSupporting: Array<{
      readonly relPath: string;
      readonly sha256: string;
      readonly executable: boolean;
      readonly textContent: string;
    }> = [];
    for (const [relPath, f] of files) {
      if (relPath === "SKILL.md") continue;
      const textContent = yield* encodeSupportingFileEffect(f.bytes, relPath);
      preparedSupporting.push({
        relPath,
        sha256: sha256Hex(f.bytes),
        executable: f.executable,
        textContent,
      });
    }

    const resolvedVisibility: SkillVisibility =
      args.visibility ??
      (args.defaultContext !== undefined
        ? args.defaultContext
          ? "always"
          : "manual"
        : parsed.disableModelInvocation
          ? "manual"
          : "discoverable");

    const resolvedStatus: "active" | "draft" = args.draft ? "draft" : "active";
    const created = yield* notion.createSkillPage({
      libraryId,
      skillsDs: binding.skills_ds,
      name: skillName,
      description: (parsed.description ?? "").trim(),
      enabled: true,
      status: resolvedStatus,
      visibility: resolvedVisibility,
      profiles: args.profiles?.length ? args.profiles : ["default"],
      scenes: args.scenes ?? [],
      requiresIds: [],
      originSourceId: null,
      sourcePath: (yield* Effect.promise(() =>
        resolveBoundLocalUpstreamDirectory({
          config,
          libState,
          skill: {
            id: "00000000-0000-0000-0000-000000000000",
            name: skillName,
            originSourceId: null,
          },
        }),
      ))
        ? LOCAL_UPSTREAM_SOURCE_PATH
        : "",
      customMain: false,
      revision: makeRevisionStamp(),
      previewHash: "",
      markdownBody: rawMain,
    });
    if (created.sourcePath === LOCAL_UPSTREAM_SOURCE_PATH) {
      const createdBody = yield* notion.readSkillBody(created.id);
      yield* notion.updateSkillProps({
        libraryId,
        skillId: created.id,
        previewHash: sha256Hex(createdBody.rawMarkdown),
      });
    }

    const createdFileIds = yield* Effect.forEach(
      preparedSupporting,
      (sf) =>
        notion
          .upsertFilePage({
            libraryId,
            filesDs: binding.files_ds,
            existingPageId: null,
            skillId: created.id,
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

    // If the incubated directory lives directly inside a configured export root (e.g. ~/.agents/skills/<name>)
    // or caller explicitly passed --adopt, move the local unmanaged directory to OS Trash AFTER Notion upload succeeds
    // and BEFORE syncCommand reconciles symlinks / skill-catalog!
    const adoptSafety = yield* Effect.promise(() =>
      inspectAdoptTargetSafety(absDir, adoptSafetyCtx),
    );
    const isInExportRoot = yield* Effect.tryPromise(async () => {
      const lst = await fsp.lstat(absDir).catch(() => null);
      if (!lst || lst.isSymbolicLink()) return false;
      const realAbsParent = await fsp
        .realpath(nodePath.dirname(absDir))
        .catch(() => nodePath.dirname(absDir));
      for (const { target: exp } of resolvedExports.targets) {
        const expRoot = resolveHomePath(exp.dir);
        const realExpRoot = await fsp.realpath(expRoot).catch(() => expRoot);
        if (nodePath.dirname(absDir) === expRoot || realAbsParent === realExpRoot) {
          return true;
        }
      }
      return false;
    }).pipe(Effect.catch(() => Effect.succeed(false)));

    const shouldAdopt = args.adopt === undefined ? isInExportRoot && adoptSafety.safe : args.adopt;
    if (shouldAdopt) {
      yield* assertSafeAdoptTargetEffect(absDir, adoptSafetyCtx);
    }

    const firstSync = yield* syncCommand({
      libraryId,
      dedupeWindowMs: 0,
      readYourWrites: { skillIds: [created.id], fileIds: createdFileIds },
      ...(shouldAdopt ? { deferExportPaths: [absDir] } : {}),
    });

    let postSyncCatalog = yield* store.readCatalog();
    let catEntry = postSyncCatalog.entries.find(
      (e) => e.libraryId === libraryId && e.skillId === created.id,
    );
    if (shouldAdopt) {
      let storeDirToVerify = catEntry?.materializedPath ?? null;
      if (!storeDirToVerify) {
        const loaded = yield* loadSkillCommand({
          name: skillName,
          skillId: created.id,
          libraryId,
        });
        storeDirToVerify = loaded.storeDir;
        postSyncCatalog = yield* store.readCatalog();
        catEntry =
          postSyncCatalog.entries.find(
            (e) => e.libraryId === libraryId && e.skillId === created.id,
          ) ?? loaded.entry;
      }
      const hasMaterializedMain = yield* Effect.promise(() =>
        fsp
          .stat(nodePath.join(storeDirToVerify!, "SKILL.md"))
          .then((st) => st.isFile())
          .catch(() => false),
      );
      if (!hasMaterializedMain) {
        return yield* Effect.fail(
          new StoreError({
            path: storeDirToVerify ?? absDir,
            message: `Refusing to trash '${absDir}' because materialized SKILL.md was not verified in local store.`,
          }),
        );
      }
    }

    let adoptedSourceDir = false;
    let syncWarnings: ReadonlyArray<string> = firstSync.warnings;
    if (shouldAdopt) {
      yield* trashPathEffect(absDir);
      adoptedSourceDir = true;
      if (isInExportRoot) {
        const secondSync = yield* syncCommand({
          libraryId,
          dedupeWindowMs: 0,
          readYourWrites: { skillIds: [created.id], fileIds: createdFileIds },
        });
        syncWarnings = secondSync.warnings;
        postSyncCatalog = yield* store.readCatalog();
        catEntry =
          postSyncCatalog.entries.find(
            (e) => e.libraryId === libraryId && e.skillId === created.id,
          ) ?? catEntry;
      }
    }

    const exportedAtSourcePath =
      adoptedSourceDir && isInExportRoot
        ? yield* Effect.tryPromise(async () => {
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
          }).pipe(Effect.catch(() => Effect.succeed(false)))
        : false;

    const materializedPath = catEntry?.materializedPath ?? null;
    const configuredExportTargets = resolvedExports.targets.map((r) => r.target);
    const displayDir =
      catEntry && materializedPath
        ? yield* Effect.promise(() =>
            resolveLogicalSkillDisplayDir({
              storePaths: store.paths,
              entry: catEntry!,
              storeDir: materializedPath,
              configuredExports: configuredExportTargets,
            }),
          )
        : null;
    const slug = normalizeSkillSlug(skillName) || skillName;
    const candidateByName = nodePath.join(store.paths.byNameRoot, slug);
    const byNameDir = materializedPath
      ? yield* Effect.promise(() =>
          fsp
            .lstat(candidateByName)
            .then((st) => (st.isSymbolicLink() ? candidateByName : null))
            .catch(() => null),
        )
      : null;
    const exportPaths = yield* Effect.promise(async () => {
      if (!materializedPath) return [] as string[];
      const realStore = await fsp
        .realpath(materializedPath)
        .catch(() => nodePath.resolve(materializedPath));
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
              if (parsedMarker.skillId === created.id) out.push(expSlot);
            } catch {
              // ignore malformed marker
            }
          }
        }
      }
      return out;
    });
    const effectiveProfiles = args.profiles?.length ? args.profiles : ["default"];
    const hostProfiles = config.profiles ?? [];
    const profileMatchesHost =
      hostProfiles.length === 0 || effectiveProfiles.some((p) => hostProfiles.includes(p));
    const inSkillCatalog = resolvedVisibility === "discoverable" && profileMatchesHost;

    const fileEntries = Array.from(files.entries(), ([p, f]) => [p, f.bytes] as const);
    const portWarn = formatHardcodedStorePathWarning(
      skillName,
      detectHardcodedStorePathsInFileMap({
        skillName,
        skillId: created.id,
        files: fileEntries,
      }),
    );
    const authoringWarn = formatOwnedSkillAuthoringPortabilityWarning(
      skillName,
      detectOwnedSkillAuthoringPortabilityInFileMap({
        skillName,
        skillId: created.id,
        files: fileEntries,
      }),
    );
    const warnings = [...syncWarnings];
    if (portWarn && !warnings.includes(portWarn)) warnings.push(portWarn);
    if (authoringWarn && !warnings.includes(authoringWarn)) warnings.push(authoringWarn);

    return {
      skillId: created.id,
      name: skillName,
      status: resolvedStatus,
      visibility: resolvedVisibility,
      uploadedFiles: createdFileIds.length,
      adoptedSourceDir,
      adoptedFromExportRoot: adoptedSourceDir && isInExportRoot,
      exportedAtSourcePath,
      materializedPath,
      displayDir,
      byNameDir,
      exportPaths,
      inSkillCatalog,
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  });
}

export interface SetSkillMetaOptions {
  readonly name?: string;
  readonly names?: ReadonlyArray<string>;
  readonly sourceQuery?: string;
  readonly enable?: boolean;
  readonly status?: "active" | "draft";
  readonly visibility?: SkillVisibility;
  readonly defaultContext?: boolean;
  readonly setProfiles?: ReadonlyArray<string>;
  readonly addProfiles?: ReadonlyArray<string>;
  readonly rmProfiles?: ReadonlyArray<string>;
  readonly setScenes?: ReadonlyArray<string>;
  readonly clearScenes?: boolean;
  readonly addScenes?: ReadonlyArray<string>;
  readonly rmScenes?: ReadonlyArray<string>;
  readonly requireNames?: ReadonlyArray<string>;
  readonly addRequireNames?: ReadonlyArray<string>;
  readonly rmRequireNames?: ReadonlyArray<string>;
  readonly addAliases?: ReadonlyArray<string>;
  readonly rmAliases?: ReadonlyArray<string>;
  readonly description?: string;
  readonly resetDescription?: boolean;
  readonly localPatch?: string;
  readonly clearPatch?: boolean;
  readonly dryRun?: boolean;
  readonly force?: boolean;
  readonly allowEmptyRouting?: boolean;
  readonly libraryId?: string;
}

export interface SetSkillMetaReport {
  readonly dryRun?: boolean;
  readonly updatedSkills: ReadonlyArray<string>;
  readonly unchangedSkills?: ReadonlyArray<string>;
  readonly unchanged?: number;
  readonly warnings?: ReadonlyArray<string>;
}

function splitAndDedupeCsvTokens(rawItems: ReadonlyArray<string>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawItems) {
    for (const part of raw.split(",")) {
      const trimmed = part.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

function sameOrderedOrSetStrings(a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean {
  if (a.length !== b.length) return false;
  const setB = new Set(b);
  if (setB.size !== a.length) {
    return a.every((v, idx) => v === b[idx]);
  }
  return a.every((v) => setB.has(v));
}

function reverseRefHitKey(h: SkillReverseReferenceHit): string {
  return `${h.plane}|${h.kind}|${h.referent}|${h.targetSkillId ?? ""}|${h.targetScopedSource ?? ""}|${h.targetSlug}`;
}

export function setSkillMetaCommand(
  args: SetSkillMetaOptions,
): Effect.Effect<
  SetSkillMetaReport,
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
    yield* assertWritableConfigOrFail(preflightCfg, "set");

    if (args.description !== undefined && args.resetDescription) {
      return yield* Effect.fail(
        new ConfigError({
          message: "Cannot combine --description with --reset-description.",
        }),
      );
    }
    if (args.localPatch !== undefined && args.clearPatch) {
      return yield* Effect.fail(
        new ConfigError({
          message: "Cannot combine --patch with --clear-patch.",
        }),
      );
    }
    if (args.setProfiles !== undefined && (args.addProfiles?.length || args.rmProfiles?.length)) {
      return yield* Effect.fail(
        new ConfigError({
          message: "Cannot combine --set-profiles with --add-profile or --rm-profile.",
        }),
      );
    }
    if (
      args.clearScenes &&
      (args.setScenes !== undefined || args.addScenes?.length || args.rmScenes?.length)
    ) {
      return yield* Effect.fail(
        new ConfigError({
          message: "Cannot combine --clear-scenes with --set-scenes, --add-scene, or --rm-scene.",
        }),
      );
    }
    if (args.setScenes !== undefined && (args.addScenes?.length || args.rmScenes?.length)) {
      return yield* Effect.fail(
        new ConfigError({
          message: "Cannot combine --set-scenes with --add-scene or --rm-scene.",
        }),
      );
    }
    if (
      args.requireNames !== undefined &&
      (args.addRequireNames?.length || args.rmRequireNames?.length)
    ) {
      return yield* Effect.fail(
        new ConfigError({
          message: "Cannot combine --require with --add-require or --rm-require.",
        }),
      );
    }
    if (args.localPatch !== undefined && args.localPatch.trim().length > 0) {
      const syntaxIssues = validateLocalPatchSyntax(args.localPatch);
      if (syntaxIssues.length > 0) {
        return yield* Effect.fail(
          new ConfigError({
            message: `Invalid Local Patch syntax:\n${syntaxIssues.map((i) => `  - ${i.message}`).join("\n")}`,
          }),
        );
      }
    }

    const parsedAddAliases: string[] = [];
    for (const tok of splitAndDedupeCsvTokens(args.addAliases ?? [])) {
      const candidate = tok.toLowerCase();
      if (!isValidSkillSlug(candidate)) {
        return yield* Effect.fail(
          new ConfigError({
            message: `Invalid alias slug '${tok}': must match /^[a-z0-9]+(?:-[a-z0-9]+)*$/.`,
          }),
        );
      }
      parsedAddAliases.push(candidate);
    }
    const parsedRmAliases: string[] = [];
    for (const tok of splitAndDedupeCsvTokens(args.rmAliases ?? [])) {
      const candidate = tok.toLowerCase();
      if (!isValidSkillSlug(candidate)) {
        return yield* Effect.fail(
          new ConfigError({
            message: `Invalid alias slug '${tok}': must match /^[a-z0-9]+(?:-[a-z0-9]+)*$/.`,
          }),
        );
      }
      parsedRmAliases.push(candidate);
    }

    const requestedNames = [...(args.name ? [args.name] : []), ...(args.names ?? [])]
      .map((n) => n.trim())
      .filter(Boolean);

    if (requestedNames.length === 0 && !args.sourceQuery?.trim()) {
      return yield* Effect.fail(
        new ConfigError({
          message: "Specify at least one skill <name> or pass --source <source-name-or-id>.",
        }),
      );
    }

    const isDryRun = Boolean(args.dryRun);
    const { libraryId: resolvedLibraryId } = yield* loadResolvedLibrary(args.libraryId);

    const executeSetBody = Effect.gen(function* () {
      const { config, libraryId, libState } = yield* loadSyncedLibrary(args.libraryId);
      const resolvedExports = yield* resolveConfiguredExports(config, store.paths.configPath);

      const targetsMap = new Map<string, SkillRecord>();
      if (args.sourceQuery?.trim()) {
        const src = yield* findSourceOrFail(libState, args.sourceQuery.trim());
        for (const sk of Object.values(libState.skills)) {
          if (sk.originSourceId === src.id) {
            targetsMap.set(sk.id, sk);
          }
        }
      }
      for (const nm of requestedNames) {
        const sk = yield* findSkillOrFail(libState, nm, {
          includeDisabled: args.enable !== undefined || args.status !== undefined,
        });
        targetsMap.set(sk.id, sk);
      }

      const targetList = [...targetsMap.values()].sort((a, b) => a.name.localeCompare(b.name));
      if (targetList.length === 0) {
        return {
          ...(isDryRun ? { dryRun: true } : {}),
          updatedSkills: [],
          unchangedSkills: [],
          unchanged: 0,
        } satisfies SetSkillMetaReport;
      }

      // Pre-flight 4-plane reverse-reference gate on --disable
      if (args.enable === false && !args.force) {
        const disablingNormIds = new Set(
          targetList.filter((s) => s.enabled).map((s) => normalizeUuid(s.id)),
        );
        if (disablingNormIds.size > 0) {
          const exportTargets = resolvedExports.targets.map((r) => r.target);
          const beforeAudit = auditSkillReverseReferencesOffline({
            libState,
            config,
            exportTargets,
          });
          const beforeBroken = new Set(
            beforeAudit.hits.filter((h) => h.broken).map(reverseRefHitKey),
          );
          const afterAudit = auditSkillReverseReferencesOffline({
            libState,
            config,
            exportTargets,
            excludedReferentSkillIds: disablingNormIds,
            excludedTargetSkillIds: disablingNormIds,
          });
          const newlyBroken = afterAudit.hits.filter(
            (h) => h.broken && !beforeBroken.has(reverseRefHitKey(h)),
          );
          if (newlyBroken.length > 0) {
            const details = newlyBroken.map((h) => `[${h.plane}] ${h.detail}`);
            const namesLabel = targetList.map((s) => s.name).join(", ");
            return yield* Effect.fail(
              new ConflictError({
                kind: "reverse_reference",
                message: `Refusing to disable '${namesLabel}': ${newlyBroken.length} active reverse reference(s) would break (${details.slice(0, 4).join(" | ")}${details.length > 4 ? ` +${details.length - 4} more` : ""}). Rewire dependents first, use 'ntn-skills rm <old> --into <target>', or pass --force to override.`,
                details,
                hints: [
                  `ntn-skills set ${targetList.map((s) => `"${s.name}"`).join(" ")} --disable --force`,
                ],
              }),
            );
          }
        }
      }

      let resolvedReplaceRequires: string[] | undefined;
      if (args.requireNames !== undefined) {
        resolvedReplaceRequires = [];
        const seen = new Set<string>();
        for (const reqName of splitAndDedupeCsvTokens(args.requireNames)) {
          const found = yield* findSkillOrFail(libState, reqName);
          if (!found.enabled) {
            return yield* Effect.fail(
              new NotFoundError({
                entity: "skill",
                target: reqName,
                message: `Required skill '${reqName}' is disabled.`,
              }),
            );
          }
          if (!seen.has(found.id)) {
            seen.add(found.id);
            resolvedReplaceRequires.push(found.id);
          }
        }
      }

      const resolvedAddRequires: string[] = [];
      for (const reqName of splitAndDedupeCsvTokens(args.addRequireNames ?? [])) {
        const found = yield* findSkillOrFail(libState, reqName);
        if (!found.enabled) {
          return yield* Effect.fail(
            new NotFoundError({
              entity: "skill",
              target: reqName,
              message: `Required skill '${reqName}' is disabled.`,
            }),
          );
        }
        if (!resolvedAddRequires.includes(found.id)) resolvedAddRequires.push(found.id);
      }

      const resolvedRmRequiresNormIds = new Set<string>();
      for (const reqName of splitAndDedupeCsvTokens(args.rmRequireNames ?? [])) {
        const found = yield* findSkillOrFail(libState, reqName, { includeDisabled: true });
        resolvedRmRequiresNormIds.add(normalizeUuid(found.id));
      }

      const parsedSetProfiles =
        args.setProfiles !== undefined ? splitAndDedupeCsvTokens(args.setProfiles) : undefined;
      const parsedAddProfiles = splitAndDedupeCsvTokens(args.addProfiles ?? []);
      const parsedRmProfiles = new Set(splitAndDedupeCsvTokens(args.rmProfiles ?? []));

      const parsedSetScenes =
        args.setScenes !== undefined ? splitAndDedupeCsvTokens(args.setScenes) : undefined;
      const parsedAddScenes = splitAndDedupeCsvTokens(args.addScenes ?? []);
      const parsedRmScenes = new Set(splitAndDedupeCsvTokens(args.rmScenes ?? []));

      interface PlannedSkillMutation {
        readonly skill: SkillRecord;
        readonly propsPatch: {
          readonly enabled?: boolean;
          readonly status?: SkillLifecycleStatus;
          readonly visibility?: SkillVisibility;
          readonly profiles?: ReadonlyArray<string>;
          readonly scenes?: ReadonlyArray<string>;
          readonly requiresIds?: ReadonlyArray<string>;
          readonly description?: string;
          readonly customDescription?: boolean;
          readonly localPatch?: string;
        };
      }

      const plannedMutations: PlannedSkillMutation[] = [];
      const unchangedSkills: string[] = [];

      for (const targetSkill of targetList) {
        const canonicalSlug =
          normalizeSkillSlug(targetSkill.name) || targetSkill.name.toLowerCase();
        if (parsedAddAliases.includes(canonicalSlug)) {
          return yield* Effect.fail(
            new ConfigError({
              message: `Skill '${targetSkill.name}' cannot register its own canonical slug '${canonicalSlug}' as an alias.`,
            }),
          );
        }

        const curStatus: SkillLifecycleStatus = targetSkill.status ?? "active";
        const nextEnabled = args.enable !== undefined ? args.enable : targetSkill.enabled;
        // Fix --disable bug: --disable sets enabled=false WITHOUT clobbering status to "draft"!
        // --enable restores "active" only if current status was "retired" (unless explicit --draft/--active was passed).
        const nextStatus: SkillLifecycleStatus =
          args.status !== undefined
            ? args.status
            : args.enable === true && curStatus === "retired"
              ? "active"
              : curStatus;

        const nextVisibility: SkillVisibility =
          args.visibility !== undefined
            ? args.visibility
            : args.defaultContext !== undefined
              ? args.defaultContext
                ? "always"
                : "manual"
              : targetSkill.visibility;

        const baseProfiles =
          parsedSetProfiles !== undefined ? [...parsedSetProfiles] : [...targetSkill.profiles];
        const nextProfilesSet = new Set(baseProfiles);
        for (const p of parsedAddProfiles) nextProfilesSet.add(p);
        for (const p of parsedRmProfiles) nextProfilesSet.delete(p);
        const nextProfiles = [...nextProfilesSet];

        const baseScenes = args.clearScenes
          ? []
          : parsedSetScenes !== undefined
            ? [...parsedSetScenes]
            : [...targetSkill.scenes];
        const nextScenesSet = new Set(baseScenes);
        for (const s of parsedAddScenes) nextScenesSet.add(s);
        for (const s of parsedRmScenes) nextScenesSet.delete(s);
        const nextScenes = [...nextScenesSet];

        // Slice 4: Strict routing hygiene gate on set --always/--discoverable or clearing routing
        if (
          config.routing_hygiene === "strict" &&
          !args.allowEmptyRouting &&
          nextEnabled &&
          (nextVisibility === "always" || nextVisibility === "discoverable")
        ) {
          const promotingOrEnabling =
            args.enable === true ||
            args.visibility === "always" ||
            args.visibility === "discoverable" ||
            args.defaultContext === true;
          const profileViolation =
            nextProfiles.length === 0 &&
            (promotingOrEnabling || parsedSetProfiles !== undefined || parsedRmProfiles.size > 0);
          const sceneViolation =
            nextScenes.length === 0 &&
            (promotingOrEnabling ||
              Boolean(args.clearScenes) ||
              parsedSetScenes !== undefined ||
              parsedRmScenes.size > 0);
          if (profileViolation || sceneViolation) {
            const missingFields = [
              ...(profileViolation ? ["Profiles"] : []),
              ...(sceneViolation ? ["Scenes"] : []),
            ].join(" and ");
            return yield* Effect.fail(
              new ConflictError({
                kind: "routing_hygiene",
                message: `Routing hygiene strict mode forbids empty ${missingFields} on enabled ${nextVisibility} skill '${targetSkill.name}'. Supply --add-profile / --add-scene (or pass --allow-empty-routing to override).`,
                hints: [
                  `ntn-skills set "${targetSkill.name}" --add-profile default --add-scene general`,
                ],
              }),
            );
          }
        }

        let nextRequires = [...targetSkill.requiresIds];
        if (resolvedReplaceRequires !== undefined) {
          nextRequires = [...resolvedReplaceRequires];
        } else if (resolvedAddRequires.length > 0 || resolvedRmRequiresNormIds.size > 0) {
          const kept = targetSkill.requiresIds.filter(
            (id) => !resolvedRmRequiresNormIds.has(normalizeUuid(id)),
          );
          const seenNorm = new Set(kept.map((id) => normalizeUuid(id)));
          for (const addId of resolvedAddRequires) {
            const normAdd = normalizeUuid(addId);
            if (!seenNorm.has(normAdd)) {
              seenNorm.add(normAdd);
              kept.push(addId);
            }
          }
          nextRequires = kept;
        }
        if (nextRequires.some((id) => normalizeUuid(id) === normalizeUuid(targetSkill.id))) {
          return yield* Effect.fail(
            new ConfigError({
              message: `Skill '${targetSkill.name}' cannot require itself.`,
            }),
          );
        }

        let nextDescription = targetSkill.description;
        let nextCustomDescription = targetSkill.customDescription;
        if (args.description !== undefined) {
          nextDescription = args.description;
          nextCustomDescription = true;
        } else if (args.resetDescription) {
          let restoredDesc: string | undefined;
          const src = targetSkill.originSourceId
            ? libState.sources[targetSkill.originSourceId]
            : undefined;
          if (src && !targetSkill.customMain) {
            const commitSha =
              src.pinnedCommit || (yield* upstream.resolveHeadCommit(src.repoUrl, src.ref));
            const subtree = yield* upstream
              .fetchSubtree({
                repoUrl: src.repoUrl,
                commitSha,
                sourcePath: targetSkill.sourcePath || ".",
              })
              .pipe(Effect.catch(() => Effect.succeed(null)));
            const upMain = subtree?.find((f) => f.path === "SKILL.md");
            if (upMain) {
              const parsedUp = parseSkillFrontmatter(new TextDecoder().decode(upMain.bytes));
              if (parsedUp.description !== undefined) {
                restoredDesc = parsedUp.description;
              }
            }
          } else if (!src && !targetSkill.customMain) {
            const boundLu = yield* Effect.promise(() =>
              resolveBoundLocalUpstreamDirectory({ config, libState, skill: targetSkill }),
            );
            if (boundLu) {
              const rawUp = yield* Effect.promise(() =>
                fsp.readFile(nodePath.join(boundLu.absDir, "SKILL.md"), "utf8").catch(() => null),
              );
              if (rawUp !== null) {
                const parsedUp = parseSkillFrontmatter(rawUp);
                if (parsedUp.description !== undefined) {
                  restoredDesc = parsedUp.description;
                }
              }
            }
          }
          nextCustomDescription = false;
          if (restoredDesc !== undefined) {
            nextDescription = restoredDesc;
          }
        }

        const curLocalPatch = targetSkill.localPatch ?? "";
        const patchTouched =
          args.localPatch !== undefined ||
          Boolean(args.clearPatch) ||
          parsedAddAliases.length > 0 ||
          parsedRmAliases.length > 0;
        let nextLocalPatch = curLocalPatch;
        if (patchTouched) {
          const basePatch =
            args.localPatch !== undefined ? args.localPatch : args.clearPatch ? "" : curLocalPatch;
          nextLocalPatch =
            parsedAddAliases.length > 0 || parsedRmAliases.length > 0
              ? updateLocalPatchAliases(basePatch, {
                  add: parsedAddAliases,
                  remove: parsedRmAliases,
                })
              : basePatch;
        }

        const enabledChanged = nextEnabled !== targetSkill.enabled;
        const statusChanged = nextStatus !== curStatus;
        const visibilityChanged = nextVisibility !== targetSkill.visibility;
        const profilesChanged = !sameOrderedOrSetStrings(nextProfiles, targetSkill.profiles);
        const scenesChanged = !sameOrderedOrSetStrings(nextScenes, targetSkill.scenes);
        const requiresChanged = !sameOrderedOrSetStrings(
          nextRequires.map(normalizeUuid),
          targetSkill.requiresIds.map(normalizeUuid),
        );
        const descChanged = nextDescription !== targetSkill.description;
        const customDescChanged = nextCustomDescription !== targetSkill.customDescription;
        const localPatchChanged = patchTouched && nextLocalPatch !== curLocalPatch;

        if (
          !enabledChanged &&
          !statusChanged &&
          !visibilityChanged &&
          !profilesChanged &&
          !scenesChanged &&
          !requiresChanged &&
          !descChanged &&
          !customDescChanged &&
          !localPatchChanged
        ) {
          unchangedSkills.push(targetSkill.name);
          continue;
        }

        plannedMutations.push({
          skill: targetSkill,
          propsPatch: {
            ...(enabledChanged ? { enabled: nextEnabled } : {}),
            ...(statusChanged ? { status: nextStatus } : {}),
            ...(visibilityChanged ? { visibility: nextVisibility } : {}),
            ...(profilesChanged ? { profiles: nextProfiles } : {}),
            ...(scenesChanged ? { scenes: nextScenes } : {}),
            ...(requiresChanged ? { requiresIds: nextRequires } : {}),
            ...(descChanged ? { description: nextDescription } : {}),
            ...(customDescChanged ? { customDescription: nextCustomDescription } : {}),
            ...(localPatchChanged ? { localPatch: nextLocalPatch } : {}),
          },
        });
      }

      if (isDryRun) {
        return {
          dryRun: true,
          updatedSkills: plannedMutations.map((m) => m.skill.name),
          unchangedSkills,
          unchanged: unchangedSkills.length,
        } satisfies SetSkillMetaReport;
      }

      if (plannedMutations.length === 0) {
        return {
          updatedSkills: [],
          unchangedSkills,
          unchanged: unchangedSkills.length,
        } satisfies SetSkillMetaReport;
      }

      yield* Effect.forEach(
        plannedMutations,
        ({ skill: targetSkill, propsPatch }) =>
          notion.updateSkillProps({
            libraryId,
            skillId: targetSkill.id,
            ...propsPatch,
            revision: makeRevisionStamp(extractSubtreeDigestFromRevision(targetSkill.revision)),
          }),
        { concurrency: UPSTREAM_SKILL_CONCURRENCY },
      );

      const syncRep = yield* syncCommand({
        libraryId,
        dedupeWindowMs: 0,
        readYourWrites: { skillIds: plannedMutations.map((m) => m.skill.id) },
      });

      const patchWarnings: string[] = [];
      if (args.localPatch !== undefined && args.localPatch.trim().length > 0) {
        const parsedPatch = parseLocalPatch(args.localPatch);
        const targetIds = new Set(plannedMutations.map((m) => m.skill.id));
        const freshCat = yield* store.readCatalog().pipe(Effect.catch(() => Effect.succeed(null)));
        const seenSkillIds = new Set<string>();
        for (const ce of freshCat?.entries ?? []) {
          if (ce.libraryId === libraryId && targetIds.has(ce.skillId) && ce.materializedPath) {
            seenSkillIds.add(ce.skillId);
            for (const w of ce.warnings) {
              if (w.startsWith("Local Patch")) patchWarnings.push(w);
            }
          }
        }
        if (parsedPatch.replaces.length > 0) {
          for (const { skill: sk } of plannedMutations) {
            if (seenSkillIds.has(sk.id)) continue;
            const src = sk.originSourceId ? libState.sources[sk.originSourceId] : undefined;
            let rawMd: string | null = null;
            if (src && !sk.customMain) {
              const sha =
                src.pinnedCommit ||
                (yield* upstream
                  .resolveHeadCommit(src.repoUrl, src.ref)
                  .pipe(Effect.catch(() => Effect.succeed(""))));
              if (sha) {
                const sub = yield* upstream
                  .fetchSubtree({
                    repoUrl: src.repoUrl,
                    commitSha: sha,
                    sourcePath: sk.sourcePath || ".",
                  })
                  .pipe(Effect.catch(() => Effect.succeed(null)));
                const upMain = sub?.find((f) => f.path === "SKILL.md");
                if (upMain) rawMd = new TextDecoder().decode(upMain.bytes);
              }
            } else {
              const rb = yield* notion
                .readSkillBody(sk.id, { skipPageMeta: true })
                .pipe(Effect.catch(() => Effect.succeed(null)));
              if (rb) rawMd = rb.rawMarkdown;
            }
            if (rawMd !== null) {
              const bodyOnly = parseSkillFrontmatter(rawMd).body;
              const diag = applyLocalPatchWithDiagnostics(bodyOnly, args.localPatch);
              for (const iss of diag.issues) {
                if (iss.kind === "no_match") {
                  patchWarnings.push(`Local Patch no-match on '${sk.name}': ${iss.message}`);
                }
              }
            }
          }
        }
        for (const w of syncRep.warnings) {
          if (w.startsWith("Local Patch") && !patchWarnings.includes(w)) {
            patchWarnings.push(w);
          }
        }
      }

      return {
        updatedSkills: plannedMutations.map((m) => m.skill.name),
        unchangedSkills,
        unchanged: unchangedSkills.length,
        ...(patchWarnings.length > 0 ? { warnings: patchWarnings } : {}),
      } satisfies SetSkillMetaReport;
    });

    if (isDryRun) {
      return yield* executeSetBody;
    }
    return yield* store.withExclusiveLock(
      `push-${resolvedLibraryId.slice(0, 8)}`,
      store.withLibrarySyncLock(resolvedLibraryId, executeSetBody, 120_000),
      120_000,
    );
  });
}

export function resetOverlayCommand(args: {
  readonly name: string;
  readonly path?: string;
  readonly libraryId?: string;
}): Effect.Effect<
  { readonly skillName: string; readonly resetMain: boolean; readonly archivedOverlays: number },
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
    yield* assertWritableConfigOrFail(preflightCfg, "reset-overlay");
    const { config, libraryId, binding, libState } = yield* loadSyncedLibrary(args.libraryId);
    const sk = yield* findSkillOrFail(libState, args.name);
    if (!sk.originSourceId) {
      const boundLu = yield* Effect.promise(() =>
        resolveBoundLocalUpstreamDirectory({ config, libState, skill: sk }),
      );
      if (!boundLu) {
        if (isLocalUpstreamSentinelSkill(sk)) {
          return yield* Effect.fail(
            new ConfigError({
              message: `Skill '${sk.name}' is backed by a local_upstreams directory that is not configured or accessible on this host. Run 'ntn-skills reset-overlay "${sk.name}"' on the source host where its local_upstreams directory is mounted.`,
            }),
          );
        }
        return yield* Effect.fail(
          new NotFoundError({
            entity: "skill",
            target: args.name,
            message: `Skill '${args.name}' is not an upstream Git skill.`,
          }),
        );
      }

      const luScan = yield* Effect.tryPromise({
        try: () => scanLocalSkillDirectory(boundLu.absDir),
        catch: (e) =>
          new StoreError({
            path: boundLu.absDir,
            message: `Cannot read local upstream directory ${boundLu.absDir}: ${String(e)}`,
          }),
      });
      yield* assertNoBlockedSkillFiles(luScan);
      const upstreamMain = luScan.files.get("SKILL.md");
      if (!upstreamMain) {
        return yield* Effect.fail(
          new StoreError({
            path: boundLu.absDir,
            message: `Refusing reset-overlay for '${sk.name}': local upstream directory '${boundLu.absDir}' is missing SKILL.md (unmounted or incomplete directory).`,
          }),
        );
      }

      const resetMain = !args.path || args.path === "SKILL.md";
      const touchedFileIds: string[] = [];
      const archivedOverlayIds: string[] = [];
      let resetCount = 0;

      if (!args.path || args.path !== "SKILL.md") {
        const remoteFiles = yield* getSkillFilesHydrated({
          filesDs: binding.files_ds,
          skillId: sk.id,
          knownFiles: libState.files,
        });
        const rowsByPath = new Map<string, FileRecord[]>();
        for (const rf of normalizeOverlayFiles(remoteFiles)) {
          const bucket = rowsByPath.get(rf.path) ?? [];
          bucket.push(rf);
          rowsByPath.set(rf.path, bucket);
        }
        const candidatePaths = args.path
          ? [args.path]
          : [...new Set([...rowsByPath.keys(), ...luScan.files.keys()])].filter(
              (p) => p !== "SKILL.md",
            );

        type LocalResetPlan =
          | { readonly kind: "archive"; readonly pageId: string; readonly countAsReset: boolean }
          | {
              readonly kind: "restore";
              readonly relPath: string;
              readonly existingPageId: string | null;
              readonly upFile: MaterializedFile;
              readonly upSha: string;
              readonly textContent: string;
              readonly countAsReset: boolean;
            };
        const resetPlans: LocalResetPlan[] = [];

        for (const relPath of candidatePaths.sort()) {
          const bucket = rowsByPath.get(relPath) ?? [];
          const primary = bucket.length > 0 ? bucket[bucket.length - 1] : undefined;
          const extras = bucket.length > 1 ? bucket.slice(0, -1) : [];
          const upFile = luScan.files.get(relPath);

          if (!upFile) {
            for (const rf of bucket) {
              resetPlans.push({ kind: "archive", pageId: rf.id, countAsReset: true });
            }
            continue;
          }

          const upSha = sha256Hex(upFile.bytes);
          const needsRestore =
            !primary ||
            primary.status === "delete" ||
            Boolean(primary.baseSha256) ||
            primary.sha256 !== upSha ||
            primary.executable !== upFile.executable;
          if (needsRestore) {
            const textContent = yield* encodeSupportingFileEffect(upFile.bytes, relPath);
            resetPlans.push({
              kind: "restore",
              relPath,
              existingPageId: primary?.id ?? null,
              upFile,
              upSha,
              textContent,
              countAsReset: Boolean(
                primary && (primary.status === "delete" || Boolean(primary.baseSha256)),
              ),
            });
          }
          for (const dup of extras) {
            resetPlans.push({ kind: "archive", pageId: dup.id, countAsReset: false });
          }
        }

        for (const plan of resetPlans) {
          if (plan.kind === "archive") {
            yield* notion.archivePage({ libraryId, pageId: plan.pageId });
            archivedOverlayIds.push(plan.pageId);
            if (plan.countAsReset) resetCount++;
          } else {
            const up = yield* notion.upsertFilePage({
              libraryId,
              filesDs: binding.files_ds,
              existingPageId: plan.existingPageId,
              skillId: sk.id,
              path: plan.relPath,
              status: "override",
              externalUrl: "",
              sha256: plan.upSha,
              executable: plan.upFile.executable,
              textContent: plan.textContent,
            });
            touchedFileIds.push(up.pageId);
            if (plan.countAsReset) resetCount++;
          }
        }
      }

      let nextDesc: string | undefined;
      let nextPreviewHash: string | undefined;
      if (resetMain) {
        const rawUpText = new TextDecoder().decode(upstreamMain.bytes);
        if (!sk.customDescription && rawUpText) {
          const parsedUp = parseSkillFrontmatter(rawUpText);
          if (parsedUp.description !== undefined && parsedUp.description !== sk.description) {
            nextDesc = parsedUp.description;
          }
        }
        yield* notion.writeSkillBody({
          libraryId,
          skillId: sk.id,
          markdownBody: rawUpText,
          preserveUpstreamChild: false,
        });
        const afterBody = yield* notion.readSkillBody(sk.id);
        nextPreviewHash = sha256Hex(afterBody.rawMarkdown);
      }

      yield* notion.updateSkillProps({
        libraryId,
        skillId: sk.id,
        sourcePath: LOCAL_UPSTREAM_SOURCE_PATH,
        ...(resetMain
          ? {
              customMain: false,
              ...(nextPreviewHash !== undefined ? { previewHash: nextPreviewHash } : {}),
              ...(nextDesc !== undefined ? { description: nextDesc } : {}),
            }
          : {}),
        revision: makeRevisionStamp(),
      });
      yield* syncCommand({
        libraryId,
        dedupeWindowMs: 0,
        readYourWrites: {
          skillIds: [sk.id],
          fileIds: touchedFileIds,
          archivedFileIds: archivedOverlayIds,
        },
      });
      return { skillName: sk.name, resetMain, archivedOverlays: resetCount };
    }

    const src = libState.sources[sk.originSourceId]!;
    const commitSha = src.pinnedCommit || (yield* upstream.resolveHeadCommit(src.repoUrl, src.ref));
    const sub = yield* upstream.fetchSubtree({
      repoUrl: src.repoUrl,
      commitSha,
      sourcePath: sk.sourcePath || ".",
    });

    const resetMain = !args.path || args.path === "SKILL.md";
    const archivedOverlayIds: string[] = [];
    if (!args.path || args.path !== "SKILL.md") {
      const remoteFiles = yield* getSkillFilesHydrated({
        filesDs: binding.files_ds,
        skillId: sk.id,
        knownFiles: libState.files,
      });
      for (const rf of remoteFiles) {
        if (!args.path || rf.path === args.path) {
          yield* notion.archivePage({ libraryId, pageId: rf.id });
          archivedOverlayIds.push(rf.id);
        }
      }
    }

    let nextPreviewHash: string | undefined;
    if (resetMain) {
      const upstreamMain = sub.find((f) => f.path === "SKILL.md");
      yield* notion.writeSkillBody({
        libraryId,
        skillId: sk.id,
        markdownBody: upstreamMain ? new TextDecoder().decode(upstreamMain.bytes) : "",
        preserveUpstreamChild: true,
      });
      const rb = yield* notion.readSkillBody(sk.id);
      nextPreviewHash = sha256Hex(rb.rawMarkdown);
    }

    yield* notion.updateSkillProps({
      libraryId,
      skillId: sk.id,
      ...(resetMain ? { customMain: false } : {}),
      ...(nextPreviewHash !== undefined ? { previewHash: nextPreviewHash } : {}),
      revision: makeRevisionStamp(computeSubtreeDigest(sub)),
    });
    yield* syncCommand({
      libraryId,
      dedupeWindowMs: 0,
      readYourWrites: { skillIds: [sk.id], archivedFileIds: archivedOverlayIds },
    });
    return { skillName: sk.name, resetMain, archivedOverlays: archivedOverlayIds.length };
  });
}

export function listSourcesCommand(args?: {
  readonly libraryId?: string;
}): Effect.Effect<
  ReadonlyArray<SourceRecord>,
  | ConfigError
  | NotFoundError
  | NotionApiError
  | AuthError
  | UpstreamError
  | ConflictError
  | StoreError,
  NotionPort | StorePort | UpstreamPort
> {
  return loadTableMetadataLibrary(args?.libraryId).pipe(
    Effect.map(({ libState }) =>
      Object.values(libState.sources).sort((a, b) => a.name.localeCompare(b.name)),
    ),
  );
}

export function addSourceCommand(args: {
  readonly repoUrl: string;
  readonly name?: string;
  readonly ref?: string;
  readonly policy?: SourcePolicy;
  readonly rootPrefix?: string;
  readonly visibility?: SkillVisibility;
  readonly profiles?: ReadonlyArray<string>;
  readonly scenes?: ReadonlyArray<string>;
  readonly libraryId?: string;
}): Effect.Effect<
  { readonly source: SourceRecord; readonly registeredSkills: ReadonlyArray<string> },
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
    yield* assertWritableConfigOrFail(preflightCfg, "source add");
    if (hasEmbeddedHttpCredentials(args.repoUrl)) {
      return yield* Effect.fail(
        new ConfigError({
          message: `Refusing HTTP(S) repository URL with embedded plaintext credentials (${redactUrlCredentials(args.repoUrl.trim())}). Configure a local Git credential helper / ~/.netrc or use SSH instead so secrets are never stored in Notion Sources.`,
        }),
      );
    }
    const normRootPrefix = yield* validateRootPrefixOrFail(args.rootPrefix);
    const { libraryId: resolvedLibraryId } = yield* loadResolvedLibrary(args.libraryId);
    const runAddSource = Effect.gen(function* () {
      const { libraryId, binding, libState } = yield* loadSyncedLibrary(args.libraryId);
      const policy: SourcePolicy = args.policy ?? "track";
      const cleanUrl = normalizeGitRemoteUrl(args.repoUrl);
      const explicitProfiles = normalizeProfileList(args.profiles);
      const initialProfiles = explicitProfiles.length > 0 ? explicitProfiles : ["default"];
      const explicitRef = args.ref?.trim();
      let ref: string;
      let commitSha: string;
      if (explicitRef) {
        ref = explicitRef;
        commitSha = yield* upstream.resolveHeadCommit(cleanUrl, ref);
      } else if (upstream.resolveDefaultBranchAndCommit) {
        const probed = yield* upstream.resolveDefaultBranchAndCommit(cleanUrl);
        ref = probed.ref;
        commitSha = probed.commitSha;
      } else {
        ref = "main";
        commitSha = yield* upstream.resolveHeadCommit(cleanUrl, ref);
      }
      const discovered = yield* upstream.scanRepoSkills({
        repoUrl: cleanUrl,
        commitSha,
        ...(normRootPrefix ? { rootPrefix: normRootPrefix } : {}),
      });

      // Commit-after-success: create Source with empty pinnedCommit first, finalize ONLY after all child skills land!
      const createdSource = yield* notion.createSourcePage({
        libraryId,
        sourcesDs: binding.sources_ds,
        name: args.name ?? deriveDefaultSourceNameFromUrl(cleanUrl),
        repoUrl: cleanUrl,
        ref,
        ...(normRootPrefix ? { rootPrefix: normRootPrefix } : {}),
        pinnedCommit: "",
        policy,
        enabled: true,
      });

      const existingNames = new Set(
        Object.values(libState.skills)
          .filter((s) => s.enabled)
          .map((s) => s.name.toLowerCase()),
      );
      const toRegister = discovered.filter((d) => {
        const lower = d.name.toLowerCase();
        if (existingNames.has(lower)) return false;
        existingNames.add(lower);
        return true;
      });

      const createdResults = yield* Effect.forEach(
        toRegister,
        (d) =>
          Effect.gen(function* () {
            const subtreeFiles = yield* upstream.fetchSubtree({
              repoUrl: cleanUrl,
              commitSha,
              sourcePath: d.sourcePath,
            });
            const subDigest = computeSubtreeDigest(subtreeFiles);
            const createdSkill = yield* notion.createSkillPage({
              libraryId,
              skillsDs: binding.skills_ds,
              name: d.name,
              description: d.description,
              enabled: true,
              visibility: resolveImportedSkillVisibility(d.disableModelInvocation, args.visibility),
              profiles: initialProfiles,
              scenes: args.scenes ? [...args.scenes] : [],
              requiresIds: [],
              originSourceId: createdSource.id,
              sourcePath: d.sourcePath,
              customMain: false,
              revision: makeRevisionStamp(subDigest),
              previewHash: "",
              markdownBody: "",
            });

            const indexMd = upstream.renderUpstreamFilesIndex({
              repoUrl: cleanUrl,
              commitSha,
              sourcePath: d.sourcePath,
              files: subtreeFiles,
            });
            yield* notion.syncUpstreamFilesChildPage({
              libraryId,
              skillId: createdSkill.id,
              markdown: indexMd,
            });
            yield* notion.writeSkillBody({
              libraryId,
              skillId: createdSkill.id,
              markdownBody: d.rawSkillMarkdown,
              preserveUpstreamChild: true,
            });
            const rb = yield* notion.readSkillBody(createdSkill.id);
            yield* notion.updateSkillProps({
              libraryId,
              skillId: createdSkill.id,
              previewHash: sha256Hex(rb.rawMarkdown),
            });

            return { name: d.name, id: createdSkill.id };
          }),
        { concurrency: UPSTREAM_SKILL_CONCURRENCY },
      );

      yield* notion.updateSourceProps({
        libraryId,
        sourcesDs: binding.sources_ds,
        sourceId: createdSource.id,
        pinnedCommit: commitSha,
        lastCheckedIso: new Date().toISOString(),
      });

      const registeredSkills = createdResults.map((r) => r.name);
      const registeredSkillIds = createdResults.map((r) => r.id);

      yield* syncCommand({
        libraryId,
        dedupeWindowMs: 0,
        readYourWrites: { sourceIds: [createdSource.id], skillIds: registeredSkillIds },
      });
      return {
        source: { ...createdSource, pinnedCommit: commitSha, rootPrefix: normRootPrefix },
        registeredSkills,
      };
    });
    return yield* store.withExclusiveLock(
      `upstream-${libShortHash(resolvedLibraryId)}`,
      store.withLibrarySyncLock(resolvedLibraryId, runAddSource, 120_000),
      120_000,
    );
  });
}

function matchesSourceQuery(
  s: SourceRecord,
  sourceQuery: string,
  slugMap: ReadonlyMap<string, string>,
): boolean {
  const q = sourceQuery.trim().toLowerCase();
  if (!q) return false;
  if (s.name.toLowerCase() === q || s.id === normalizeUuid(q)) return true;
  const qSlug = normalizeSkillSlug(q);
  if (!qSlug) return false;
  const disambig = slugMap.get(s.id);
  if (disambig === qSlug) return true;
  return normalizeSourceSlug(s.name, s.repoUrl) === qSlug;
}

export function findSourceOrFail(
  libState: LibrarySnapshotState,
  sourceQuery: string,
): Effect.Effect<SourceRecord, NotFoundError> {
  const q = sourceQuery.trim().toLowerCase();
  const slugMap = buildDisambiguatedSourceSlugMap(libState.sources);
  const candidates = Object.values(libState.sources)
    .filter((s) => matchesSourceQuery(s, sourceQuery, slugMap))
    .sort((a, b) => {
      const aExact = Number(a.name.toLowerCase() === q || a.id === normalizeUuid(q));
      const bExact = Number(b.name.toLowerCase() === q || b.id === normalizeUuid(q));
      return (
        bExact - aExact ||
        Number(b.enabled) - Number(a.enabled) ||
        b.lastEditedTime.localeCompare(a.lastEditedTime)
      );
    });
  const found = candidates[0];
  return found
    ? Effect.succeed(found)
    : Effect.fail(
        new NotFoundError({
          entity: "source",
          target: sourceQuery,
          message: `Source '${sourceQuery}' not found.`,
        }),
      );
}

export interface SourceInfoReport {
  readonly source: SourceRecord;
  readonly sourceSlug: string | null;
  readonly rootPrefix: string;
  readonly activeSkillsCount: number;
  readonly retiredSkillsCount: number;
  readonly activeSkills: ReadonlyArray<string>;
}

export function infoSourceCommand(args: {
  readonly sourceQuery: string;
  readonly libraryId?: string;
}): Effect.Effect<
  SourceInfoReport,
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
    const { config, libState } = yield* loadTableMetadataLibrary(args.libraryId);
    const strictScope = yield* resolveStrictScopeOrFail(config);
    const src = yield* findSourceOrFail(libState, args.sourceQuery).pipe(
      Effect.catchTag(
        "NotFoundError",
        (nfErr): Effect.Effect<never, ConflictError | NotFoundError> =>
          strictScope
            ? Effect.fail(
                new ConflictError({
                  kind: "scope_restricted",
                  message: `Source '${args.sourceQuery}' is outside configured strict scope or does not exist.`,
                }),
              )
            : Effect.fail(nfErr),
      ),
    );
    const slugMap = buildDisambiguatedSourceSlugMap(libState.sources);
    const sourceSlug = slugMap.get(src.id) ?? normalizeSourceSlug(src.name, src.repoUrl);
    const allSourceSkills = Object.values(libState.skills).filter(
      (sk) => sk.originSourceId === src.id,
    );
    const activeSkills = allSourceSkills
      .filter((sk) => sk.enabled)
      .map((sk) => sk.name)
      .sort((a, b) => a.localeCompare(b));
    const retiredSkillsCount = allSourceSkills.filter((sk) => !sk.enabled).length;
    const rootPrefix = normalizeRootPrefixSpec(src.rootPrefix);
    return {
      source: { ...src, rootPrefix },
      sourceSlug,
      rootPrefix,
      activeSkillsCount: activeSkills.length,
      retiredSkillsCount,
      activeSkills,
    };
  });
}

export function setSourceMetaCommand(args: {
  readonly sourceQuery: string;
  readonly policy?: SourcePolicy;
  readonly ref?: string;
  readonly rootPrefix?: string;
  readonly enable?: boolean;
  readonly libraryId?: string;
}): Effect.Effect<
  { readonly sourceId: string; readonly sourceName: string; readonly rootPrefix: string },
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
    yield* assertWritableConfigOrFail(preflightCfg, "source set");
    const normRoot =
      args.rootPrefix !== undefined ? yield* validateRootPrefixOrFail(args.rootPrefix) : undefined;
    const { libraryId: resolvedLibraryId } = yield* loadResolvedLibrary(args.libraryId);
    const runSetSourceMeta = Effect.gen(function* () {
      const { libraryId, binding, libState } = yield* loadTableMetadataLibrary(args.libraryId);
      const src = yield* findSourceOrFail(libState, args.sourceQuery);
      yield* notion.updateSourceProps({
        libraryId,
        sourcesDs: binding.sources_ds,
        sourceId: src.id,
        ...(args.policy !== undefined ? { policy: args.policy } : {}),
        ...(args.ref !== undefined ? { ref: args.ref } : {}),
        ...(normRoot !== undefined ? { rootPrefix: normRoot } : {}),
        ...(args.enable !== undefined ? { enabled: args.enable } : {}),
      });
      yield* syncCommand({
        libraryId,
        dedupeWindowMs: 0,
        readYourWrites: { sourceIds: [src.id] },
      });
      return {
        sourceId: src.id,
        sourceName: src.name,
        rootPrefix: normRoot ?? normalizeRootPrefixSpec(src.rootPrefix),
      };
    });
    return yield* store.withExclusiveLock(
      `upstream-${libShortHash(resolvedLibraryId)}`,
      store.withLibrarySyncLock(resolvedLibraryId, runSetSourceMeta, 120_000),
      120_000,
    );
  });
}

export function syncSourceSkillsCommand(args: {
  readonly sourceQuery: string;
  readonly rootPrefix?: string;
  readonly prune?: boolean;
  readonly dryRun?: boolean;
  readonly updatePinned?: boolean;
  readonly includeRetired?: boolean;
  readonly visibility?: SkillVisibility;
  readonly profiles?: ReadonlyArray<string>;
  readonly libraryId?: string;
}): Effect.Effect<
  {
    readonly sourceName: string;
    readonly commitSha: string;
    readonly rootPrefix: string;
    readonly dryRun: boolean;
    readonly discoveredCount: number;
    readonly registeredSkills: ReadonlyArray<string>;
    readonly updatedSkills: ReadonlyArray<string>;
    readonly restoredRetired: ReadonlyArray<string>;
    readonly repairedSourcePaths: ReadonlyArray<string>;
    readonly toRetire: ReadonlyArray<string>;
    readonly retiredSkills: ReadonlyArray<string>;
    readonly protectedSkills: ReadonlyArray<string>;
    readonly warnings: ReadonlyArray<string>;
    readonly skippedExisting: ReadonlyArray<string>;
    readonly skippedRetired: ReadonlyArray<string>;
  },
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
    yield* assertWritableConfigOrFail(preflightCfg, "source sync");
    const isDryRun = Boolean(args.dryRun);
    const runSourceSync = Effect.gen(function* () {
      const { libraryId, binding, libState } = yield* loadTableMetadataLibrary(args.libraryId);
      const src = yield* findSourceOrFail(libState, args.sourceQuery);
      if (!src.enabled) {
        return yield* Effect.fail(
          new NotFoundError({
            entity: "source",
            target: src.name,
            message: `Source '${src.name}' is disabled. Enable it with 'ntn-skills source set "${src.name}" --enable' first.`,
          }),
        );
      }

      const effectiveRootPrefix =
        args.rootPrefix !== undefined
          ? yield* validateRootPrefixOrFail(args.rootPrefix)
          : normalizeRootPrefixSpec(src.rootPrefix);
      const shouldResolve = Boolean(args.updatePinned || !src.pinnedCommit);
      const commitSha = shouldResolve
        ? yield* upstream.resolveHeadCommit(src.repoUrl, src.ref)
        : src.pinnedCommit;
      const discovered = yield* upstream.scanRepoSkills({
        repoUrl: src.repoUrl,
        commitSha,
        ...(effectiveRootPrefix ? { rootPrefix: effectiveRootPrefix } : {}),
      });

      const allLibSkills = Object.values(libState.skills);
      const existingSkills = allLibSkills.filter((s) => s.enabled);
      const sourceEnabledChildSkills = existingSkills.filter((s) => s.originSourceId === src.id);
      const sourceRetiredChildSkills = allLibSkills.filter(
        (s) => !s.enabled && s.originSourceId === src.id,
      );
      const explicitProfiles = normalizeProfileList(args.profiles);
      const targetProfiles = resolveInheritedSourceProfiles(
        args.profiles,
        sourceEnabledChildSkills,
        sourceRetiredChildSkills,
      );
      const targetVisibility = resolveInheritedSourceVisibility(
        args.visibility,
        sourceEnabledChildSkills,
      );
      const filesBySkillId = new Map<string, FileRecord[]>();
      for (const f of Object.values(libState.files)) {
        const arr = filesBySkillId.get(f.skillId) ?? [];
        arr.push(f);
        filesBySkillId.set(f.skillId, arr);
      }
      const childSkills = existingSkills
        .filter((sk) => sk.originSourceId === src.id)
        .sort((a, b) => a.name.localeCompare(b.name));
      const hygiene = planSourceSkillHygiene({
        childSkills,
        discovered,
        filesBySkillId,
        rootPrefix: effectiveRootPrefix,
      });

      const existingByName = new Map(existingSkills.map((s) => [s.name.toLowerCase(), s]));
      for (const s of existingSkills) {
        const slug = normalizeSkillSlug(s.name);
        if (slug && !existingByName.has(slug)) existingByName.set(slug, s);
      }
      const sameSourceRetired = allLibSkills.filter(
        (s) => !s.enabled && s.originSourceId === src.id,
      );
      const findSameSourceTombstone = (d: (typeof discovered)[number]): SkillRecord | undefined => {
        const lower = d.name.toLowerCase();
        const slug = normalizeSkillSlug(d.name);
        const normPath = normalizeSourcePathKey(d.sourcePath);
        return sameSourceRetired.find(
          (s) =>
            s.name.toLowerCase() === lower ||
            (slug.length > 0 && normalizeSkillSlug(s.name) === slug) ||
            (s.sourcePath.trim() !== "" &&
              normPath.length > 0 &&
              normalizeSourcePathKey(s.sourcePath) === normPath),
        );
      };

      const syncArchivedFileIds: string[] = [];
      const repairResults = isDryRun
        ? hygiene.toRelocate.map((rel) => ({
            id: rel.skill.id,
            entry: formatRelocationEntry(rel),
            warnings: [] as ReadonlyArray<string>,
          }))
        : yield* Effect.forEach(
            hygiene.toRelocate,
            (rel) =>
              Effect.gen(function* () {
                const recRes = yield* reconcileTrackedUpstreamSkill({
                  libraryId,
                  source: src,
                  latestCommit: commitSha,
                  skill: rel.skill,
                  targetSourcePath: rel.discovered.sourcePath,
                  sourcePathChanged: true,
                  skillFiles: filesBySkillId.get(rel.skill.id) ?? [],
                  inheritedVisibility: targetVisibility,
                  dryRun: false,
                });
                syncArchivedFileIds.push(...recRes.archivedFileIds);
                return {
                  id: rel.skill.id,
                  entry: formatRelocationEntry(rel),
                  warnings: recRes.warnings,
                };
              }),
            { concurrency: UPSTREAM_SKILL_CONCURRENCY },
          );

      const toRetireNames = hygiene.toRetire.map((x) => x.skill.name).sort();
      const protectedSkills = hygiene.protectedInvalid.map((x) => x.skill.name).sort();
      const warnings = [
        ...hygiene.protectedInvalid.map(
          (inv) =>
            `Skill '${inv.skill.name}': 路径 '${inv.sourcePath || "(empty)"}' 已失效或越出扫描范围（${inv.reason}），因存在本地定制（${inv.customizationFlags.join(", ")}）已保留安全保护，未静默退役。`,
        ),
        ...repairResults.flatMap((r) => r.warnings),
      ];

      const prunedResults =
        args.prune && !isDryRun
          ? yield* Effect.forEach(
              hygiene.toRetire,
              ({ skill: sk }) =>
                Effect.gen(function* () {
                  yield* notion.updateSkillProps({
                    libraryId,
                    skillId: sk.id,
                    enabled: false,
                    visibility: "manual",
                    status: "retired",
                    revision: makeRevisionStamp(),
                  });
                  return { id: sk.id, name: sk.name };
                }),
              { concurrency: UPSTREAM_SKILL_CONCURRENCY },
            )
          : [];

      const skippedExisting: string[] = [];
      const skippedRetired: string[] = [];
      const toRestore: Array<{
        readonly sk: SkillRecord;
        readonly d: (typeof discovered)[number];
      }> = [];
      const claimedTombstoneIds = new Set<string>();
      const seenNames = new Set(existingByName.keys());
      const toRegister = discovered.filter((d) => {
        const lower = d.name.toLowerCase();
        const slug = normalizeSkillSlug(d.name);
        if (seenNames.has(lower) || (slug.length > 0 && seenNames.has(slug))) {
          skippedExisting.push(d.name);
          return false;
        }
        const tombstone = findSameSourceTombstone(d);
        if (tombstone) {
          seenNames.add(lower);
          if (slug.length > 0) seenNames.add(slug);
          if (!claimedTombstoneIds.has(tombstone.id)) {
            claimedTombstoneIds.add(tombstone.id);
            if (args.includeRetired) {
              toRestore.push({ sk: tombstone, d });
            } else {
              skippedRetired.push(tombstone.name || d.name);
            }
          } else if (!args.includeRetired) {
            skippedRetired.push(d.name);
          }
          return false;
        }
        seenNames.add(lower);
        if (slug.length > 0) seenNames.add(slug);
        return true;
      });

      const restoreResults = isDryRun
        ? toRestore.map(({ sk }) => ({ id: sk.id, name: sk.name }))
        : yield* Effect.forEach(
            toRestore,
            ({ sk, d }) =>
              Effect.gen(function* () {
                const subtreeFiles = yield* upstream.fetchSubtree({
                  repoUrl: src.repoUrl,
                  commitSha,
                  sourcePath: d.sourcePath,
                });
                const subDigest = computeSubtreeDigest(subtreeFiles);
                yield* notion.syncUpstreamFilesChildPage({
                  libraryId,
                  skillId: sk.id,
                  markdown: upstream.renderUpstreamFilesIndex({
                    repoUrl: src.repoUrl,
                    commitSha,
                    sourcePath: d.sourcePath,
                    files: subtreeFiles,
                  }),
                });
                let nextPreviewHash: string | undefined;
                let nextDesc: string | undefined;
                if (!sk.customMain) {
                  if (!sk.customDescription && d.description !== sk.description) {
                    nextDesc = d.description;
                  }
                  yield* notion.writeSkillBody({
                    libraryId,
                    skillId: sk.id,
                    markdownBody: d.rawSkillMarkdown,
                    preserveUpstreamChild: true,
                  });
                  const rb = yield* notion.readSkillBody(sk.id);
                  nextPreviewHash = sha256Hex(rb.rawMarkdown);
                }
                yield* notion.updateSkillProps({
                  libraryId,
                  skillId: sk.id,
                  enabled: true,
                  status: "active",
                  visibility: resolveImportedSkillVisibility(
                    d.disableModelInvocation,
                    targetVisibility,
                  ),
                  sourcePath: d.sourcePath,
                  ...(explicitProfiles.length > 0 ? { profiles: explicitProfiles } : {}),
                  ...(nextDesc !== undefined ? { description: nextDesc } : {}),
                  ...(nextPreviewHash !== undefined ? { previewHash: nextPreviewHash } : {}),
                  revision: makeRevisionStamp(subDigest),
                });
                return { id: sk.id, name: sk.name };
              }),
            { concurrency: UPSTREAM_SKILL_CONCURRENCY },
          );

      const createResults = isDryRun
        ? toRegister.map((d) => ({ id: "dry-run", name: d.name }))
        : yield* Effect.forEach(
            toRegister,
            (d) =>
              Effect.gen(function* () {
                const subtreeFiles = yield* upstream.fetchSubtree({
                  repoUrl: src.repoUrl,
                  commitSha,
                  sourcePath: d.sourcePath,
                });
                const subDigest = computeSubtreeDigest(subtreeFiles);
                const createdSkill = yield* notion.createSkillPage({
                  libraryId,
                  skillsDs: binding.skills_ds,
                  name: d.name,
                  description: d.description,
                  enabled: true,
                  visibility: resolveImportedSkillVisibility(
                    d.disableModelInvocation,
                    targetVisibility,
                  ),
                  profiles: targetProfiles,
                  scenes: [],
                  requiresIds: [],
                  originSourceId: src.id,
                  sourcePath: d.sourcePath,
                  customMain: false,
                  revision: makeRevisionStamp(subDigest),
                  previewHash: "",
                  markdownBody: "",
                });
                yield* notion.syncUpstreamFilesChildPage({
                  libraryId,
                  skillId: createdSkill.id,
                  markdown: upstream.renderUpstreamFilesIndex({
                    repoUrl: src.repoUrl,
                    commitSha,
                    sourcePath: d.sourcePath,
                    files: subtreeFiles,
                  }),
                });
                yield* notion.writeSkillBody({
                  libraryId,
                  skillId: createdSkill.id,
                  markdownBody: d.rawSkillMarkdown,
                  preserveUpstreamChild: true,
                });
                const rb = yield* notion.readSkillBody(createdSkill.id);
                yield* notion.updateSkillProps({
                  libraryId,
                  skillId: createdSkill.id,
                  previewHash: sha256Hex(rb.rawMarkdown),
                });
                return { id: createdSkill.id, name: d.name };
              }),
            { concurrency: UPSTREAM_SKILL_CONCURRENCY },
          );

      const commitAdvanced = Boolean(shouldResolve && commitSha !== src.pinnedCommit);
      const shouldReconcileValidInSourceSync = commitAdvanced || Boolean(args.updatePinned);
      const refreshResults = shouldReconcileValidInSourceSync
        ? yield* Effect.forEach(
            hygiene.valid,
            (sk) =>
              Effect.gen(function* () {
                const recRes = yield* reconcileTrackedUpstreamSkill({
                  libraryId,
                  source: src,
                  latestCommit: commitSha,
                  skill: sk,
                  targetSourcePath: normalizeSourcePathKey(sk.sourcePath),
                  sourcePathChanged: false,
                  skillFiles: filesBySkillId.get(sk.id) ?? [],
                  inheritedVisibility: targetVisibility,
                  dryRun: isDryRun,
                });
                syncArchivedFileIds.push(...recRes.archivedFileIds);
                if (!recRes.changed) {
                  return {
                    id: sk.id,
                    name: sk.name,
                    changed: false,
                    warnings: recRes.warnings,
                  };
                }
                return {
                  id: sk.id,
                  name: sk.name,
                  changed: true,
                  warnings: recRes.warnings,
                };
              }),
            { concurrency: UPSTREAM_SKILL_CONCURRENCY },
          )
        : [];
      for (const rr of refreshResults) {
        warnings.push(...rr.warnings);
      }
      const appliedRefreshes = refreshResults.filter((r) => r.changed);

      const repairedSourcePaths = repairResults.map((r) => r.entry);
      const registeredSkills = createResults.map((r) => r.name);
      const updatedSkills = appliedRefreshes.map((r) => r.name).sort();
      const restoredRetired = restoreResults.map((r) => r.name);
      const retiredSkills = args.prune
        ? isDryRun
          ? toRetireNames
          : prunedResults.map((r) => r.name).sort()
        : [];
      const touchedSkillIds = [
        ...repairResults.map((r) => r.id),
        ...appliedRefreshes.map((r) => r.id),
        ...prunedResults.map((r) => r.id),
        ...restoreResults.map((r) => r.id),
        ...createResults.map((r) => r.id),
      ];

      if (!isDryRun) {
        if (commitAdvanced) {
          yield* notion.updateSourceProps({
            libraryId,
            sourcesDs: binding.sources_ds,
            sourceId: src.id,
            pinnedCommit: commitSha,
            lastCheckedIso: new Date().toISOString(),
          });
        }

        yield* syncCommand({
          libraryId,
          dedupeWindowMs: 0,
          readYourWrites: {
            sourceIds: [src.id],
            skillIds: touchedSkillIds,
            ...(syncArchivedFileIds.length > 0 ? { archivedFileIds: syncArchivedFileIds } : {}),
          },
        });
      }

      return {
        sourceName: src.name,
        commitSha,
        rootPrefix: effectiveRootPrefix,
        dryRun: isDryRun,
        discoveredCount: discovered.length,
        registeredSkills,
        updatedSkills,
        restoredRetired,
        repairedSourcePaths,
        toRetire: toRetireNames,
        retiredSkills,
        protectedSkills,
        warnings,
        skippedExisting,
        skippedRetired,
      };
    });
    if (isDryRun) {
      return yield* runSourceSync;
    }
    const { libraryId: resolvedLibraryId } = yield* loadResolvedLibrary(args.libraryId);
    return yield* store.withExclusiveLock(
      `upstream-${libShortHash(resolvedLibraryId)}`,
      store.withLibrarySyncLock(resolvedLibraryId, runSourceSync, 120_000),
      120_000,
    );
  });
}

export interface ReconcileTrackedUpstreamSkillArgs {
  readonly libraryId: string;
  readonly source: Pick<SourceRecord, "id" | "repoUrl" | "pinnedCommit">;
  readonly latestCommit: string;
  readonly skill: SkillRecord;
  readonly targetSourcePath: string;
  readonly sourcePathChanged: boolean;
  readonly skillFiles: ReadonlyArray<FileRecord>;
  readonly inheritedVisibility?: SkillVisibility;
  readonly dryRun: boolean;
}

export interface ReconcileTrackedUpstreamSkillResult {
  readonly changed: boolean;
  readonly archivedFileIds: ReadonlyArray<string>;
  readonly warnings: ReadonlyArray<string>;
}

export function reconcileTrackedUpstreamSkill(
  args: ReconcileTrackedUpstreamSkillArgs,
): Effect.Effect<
  ReconcileTrackedUpstreamSkillResult,
  AuthError | ConflictError | NotionApiError | StoreError | UpstreamError,
  NotionPort | UpstreamPort
> {
  return Effect.gen(function* () {
    const notion = yield* NotionPort;
    const upstream = yield* UpstreamPort;
    const {
      libraryId,
      source: src,
      latestCommit,
      skill: sk,
      targetSourcePath,
      sourcePathChanged,
    } = args;
    const sourcePath = normalizeSourcePathKey(targetSourcePath);
    const subtreeFiles = yield* upstream.fetchSubtree({
      repoUrl: src.repoUrl,
      commitSha: latestCommit,
      sourcePath,
    });
    const activeOverlays = normalizeOverlayFiles(args.skillFiles);
    const overrideRows = activeOverlays.filter((ov) => ov.status === "override");
    const deleteRows = activeOverlays.filter((ov) => ov.status === "delete");
    const newDigest = computeSubtreeDigest(subtreeFiles);
    const upstreamMainForCheck = subtreeFiles.find((f) => f.path === "SKILL.md");
    const rawNewMainText = upstreamMainForCheck
      ? new TextDecoder().decode(upstreamMainForCheck.bytes)
      : null;
    const newParsedMain = rawNewMainText !== null ? parseSkillFrontmatter(rawNewMainText) : null;
    const defaultOpenVis: SkillVisibility = args.inheritedVisibility ?? "manual";
    const possibleDisableTransition =
      newParsedMain !== null &&
      Boolean(src.pinnedCommit) &&
      src.pinnedCommit !== latestCommit &&
      ((newParsedMain.disableModelInvocation && sk.visibility !== "manual") ||
        (!newParsedMain.disableModelInvocation &&
          sk.visibility === "manual" &&
          defaultOpenVis !== "manual"));

    const prevRevDigest = extractSubtreeDigestFromRevision(sk.revision);
    const oldFetchPath = sk.sourcePath.trim() ? normalizeSourcePathKey(sk.sourcePath) : sourcePath;
    const needsOldSubtree =
      (!sourcePathChanged &&
        Boolean(src.pinnedCommit) &&
        src.pinnedCommit !== latestCommit &&
        (!prevRevDigest ||
          Boolean(sk.localPatch?.trim()) ||
          overrideRows.some((ov) => !ov.baseSha256))) ||
      possibleDisableTransition;
    const oldSubtreeFiles =
      needsOldSubtree && src.pinnedCommit
        ? yield* upstream
            .fetchSubtree({
              repoUrl: src.repoUrl,
              commitSha: src.pinnedCommit,
              sourcePath: oldFetchPath,
            })
            .pipe(Effect.catch(() => Effect.succeed(null)))
        : null;
    const oldDigest = oldSubtreeFiles ? computeSubtreeDigest(oldSubtreeFiles) : null;
    const oldShaByPath = new Map<string, string>();
    for (const ofile of oldSubtreeFiles ?? []) {
      oldShaByPath.set(ofile.path, sha256Hex(ofile.bytes));
    }

    const archivedFileIds: string[] = [];
    const warnings: string[] = [];
    let archivedOverlayCount = 0;

    for (const delOv of deleteRows) {
      const stillInUpstream = subtreeFiles.some((f) => f.path === delOv.path);
      if (!stillInUpstream) {
        if (!args.dryRun) {
          yield* notion.archivePage({ libraryId, pageId: delOv.id });
          archivedFileIds.push(delOv.id);
        }
        archivedOverlayCount++;
      }
    }
    for (const ov of overrideRows) {
      const newUpFile = subtreeFiles.find((f) => f.path === ov.path);
      if (!newUpFile) continue;
      const newUpSha = sha256Hex(newUpFile.bytes);
      if (ov.sha256 && ov.sha256 === newUpSha && ov.executable === newUpFile.executable) {
        if (!args.dryRun) {
          yield* notion.archivePage({ libraryId, pageId: ov.id });
          archivedFileIds.push(ov.id);
        }
        archivedOverlayCount++;
      } else if (!args.dryRun) {
        const baseSha = ov.baseSha256 || oldShaByPath.get(ov.path);
        if (baseSha && baseSha !== newUpSha) {
          warnings.push(
            `Skill '${sk.name}': Overlay 文件 '${ov.path}' 的上游基线已变更（${baseSha.slice(0, 8)} -> ${newUpSha.slice(0, 8)}），当前保留本地 override，请复核或执行 reset-overlay。`,
          );
        }
      }
    }

    let autoResetCustomMain = false;
    let autoClearLocalPatch = false;
    let autoResetPreviewHash: string | undefined;
    let autoResetSyncedDesc: string | undefined;
    let autoResetUnlockedDesc = false;
    const activeLocalPatchText = sk.localPatch?.trim() ?? "";
    const contentOnlyLocalPatchText = stripLocalPatchAliasDirectives(activeLocalPatchText);
    if (rawNewMainText !== null && (sk.customMain || activeLocalPatchText.length > 0)) {
      const rawUpText = rawNewMainText;

      if (sk.customMain) {
        const currentBody = yield* notion.readSkillBody(sk.id);
        const rawMatches = isNotionMarkdownEquivalent(currentBody.rawMarkdown, rawUpText);
        let bakedMatches = false;
        if (contentOnlyLocalPatchText.length > 0) {
          const bakedFromCurrent = prepareSkillMarkdownForNotionBody(
            bakeLocalPatchPreservingFrontmatter(currentBody.rawMarkdown, contentOnlyLocalPatchText),
          ).cleanNotionMarkdown;
          bakedMatches = isNotionMarkdownEquivalent(bakedFromCurrent, rawUpText);
        }
        if (rawMatches || bakedMatches) {
          autoResetCustomMain = true;
          if (bakedMatches) {
            autoClearLocalPatch = true;
          }
          if (rawMatches) {
            autoResetPreviewHash = sha256Hex(currentBody.rawMarkdown);
          } else if (!args.dryRun) {
            yield* notion.writeSkillBody({
              libraryId,
              skillId: sk.id,
              markdownBody: rawUpText,
              preserveUpstreamChild: true,
            });
            const syncedBody = yield* notion.readSkillBody(sk.id);
            autoResetPreviewHash = sha256Hex(syncedBody.rawMarkdown);
          }
          const parsedUp = parseSkillFrontmatter(rawUpText);
          if (
            sk.customDescription &&
            parsedUp.description !== undefined &&
            parsedUp.description.trim() === sk.description.trim()
          ) {
            autoResetUnlockedDesc = true;
          } else if (
            !sk.customDescription &&
            parsedUp.description !== undefined &&
            parsedUp.description !== sk.description
          ) {
            autoResetSyncedDesc = parsedUp.description;
          }
        }
      } else if (contentOnlyLocalPatchText.length > 0) {
        const oldUpMain = oldSubtreeFiles?.find((f) => f.path === "SKILL.md");
        const candidateBases: string[] = [];
        if (oldUpMain) {
          candidateBases.push(new TextDecoder().decode(oldUpMain.bytes));
        }
        const currentPreview = yield* notion
          .readSkillBody(sk.id)
          .pipe(Effect.catch(() => Effect.succeed(null)));
        if (currentPreview) {
          candidateBases.push(currentPreview.rawMarkdown);
        }
        for (const baseMd of candidateBases) {
          const unbakedClean = prepareSkillMarkdownForNotionBody(baseMd).cleanNotionMarkdown;
          const bakedClean = prepareSkillMarkdownForNotionBody(
            bakeLocalPatchPreservingFrontmatter(baseMd, contentOnlyLocalPatchText),
          ).cleanNotionMarkdown;
          if (
            bakedClean.trim() !== unbakedClean.trim() &&
            isNotionMarkdownEquivalent(bakedClean, rawUpText)
          ) {
            autoClearLocalPatch = true;
            break;
          }
        }
      }
    }

    let nextVisibility: SkillVisibility | undefined;
    if (
      possibleDisableTransition &&
      (!sk.customMain || autoResetCustomMain) &&
      oldSubtreeFiles &&
      newParsedMain
    ) {
      const oldMainFile = oldSubtreeFiles.find((f) => f.path === "SKILL.md");
      if (oldMainFile) {
        const oldParsedMain = parseSkillFrontmatter(new TextDecoder().decode(oldMainFile.bytes));
        if (!oldParsedMain.disableModelInvocation && newParsedMain.disableModelInvocation) {
          nextVisibility = "manual";
        } else if (oldParsedMain.disableModelInvocation && !newParsedMain.disableModelInvocation) {
          nextVisibility = defaultOpenVis;
        }
      }
    }

    const effectivePrevDigest = prevRevDigest ?? oldDigest;
    if (
      !sourcePathChanged &&
      effectivePrevDigest === newDigest &&
      archivedOverlayCount === 0 &&
      !autoResetCustomMain &&
      !autoClearLocalPatch &&
      nextVisibility === undefined
    ) {
      return { changed: false, archivedFileIds: [], warnings };
    }

    if (args.dryRun) {
      return { changed: true, archivedFileIds: [], warnings };
    }

    if (sourcePathChanged || effectivePrevDigest !== newDigest) {
      yield* notion.syncUpstreamFilesChildPage({
        libraryId,
        skillId: sk.id,
        markdown: upstream.renderUpstreamFilesIndex({
          repoUrl: src.repoUrl,
          commitSha: latestCommit,
          sourcePath: targetSourcePath,
          files: subtreeFiles,
        }),
      });

      let nextPreviewHash: string | undefined = autoResetPreviewHash;
      let nextDesc: string | undefined = autoResetSyncedDesc;
      let autoResetCustomDesc = autoResetUnlockedDesc;
      if (!sk.customMain || autoResetCustomMain) {
        const currentBody = yield* notion.readSkillBody(sk.id);
        const upstreamMain = subtreeFiles.find((f) => f.path === "SKILL.md");
        const rawMainText = upstreamMain ? new TextDecoder().decode(upstreamMain.bytes) : null;
        if (sk.previewHash && sha256Hex(currentBody.rawMarkdown) !== sk.previewHash) {
          let matchesTargetUpstream = false;
          if (rawMainText !== null) {
            matchesTargetUpstream = isNotionMarkdownEquivalent(
              currentBody.rawMarkdown,
              rawMainText,
            );
          }
          if (matchesTargetUpstream && rawMainText !== null) {
            const parsedMain = parseSkillFrontmatter(rawMainText);
            if (
              sk.customDescription &&
              parsedMain.description !== undefined &&
              parsedMain.description.trim() === sk.description.trim()
            ) {
              autoResetCustomDesc = true;
            } else if (
              !sk.customDescription &&
              parsedMain.description !== undefined &&
              parsedMain.description !== sk.description
            ) {
              nextDesc = parsedMain.description;
            }
            nextPreviewHash = sha256Hex(currentBody.rawMarkdown);
          } else {
            warnings.push(
              `Skill '${sk.name}': 网页预览已被修改但未勾选 Custom Main（修改尚未进入消费），已拒绝静默覆盖预览正文。`,
            );
          }
        } else if (rawMainText !== null) {
          const parsedMain = parseSkillFrontmatter(rawMainText);
          if (
            sk.customDescription &&
            parsedMain.description !== undefined &&
            parsedMain.description.trim() === sk.description.trim()
          ) {
            autoResetCustomDesc = true;
          } else if (
            !sk.customDescription &&
            parsedMain.description !== undefined &&
            parsedMain.description !== sk.description
          ) {
            nextDesc = parsedMain.description;
          }
          yield* notion.writeSkillBody({
            libraryId,
            skillId: sk.id,
            markdownBody: rawMainText,
            preserveUpstreamChild: true,
          });
          const afterBody = yield* notion.readSkillBody(sk.id);
          nextPreviewHash = sha256Hex(afterBody.rawMarkdown);
        }
      }

      const upMainForAlias = subtreeFiles.find((f) => f.path === "SKILL.md");
      const clearedLocalPatch = autoClearLocalPatch
        ? retainUnabsorbedLocalPatchAliases(
            activeLocalPatchText,
            upMainForAlias ? new TextDecoder().decode(upMainForAlias.bytes) : null,
          )
        : "";
      yield* notion.updateSkillProps({
        libraryId,
        skillId: sk.id,
        ...(sourcePathChanged ? { sourcePath: targetSourcePath } : {}),
        ...(nextVisibility !== undefined ? { visibility: nextVisibility } : {}),
        ...(autoResetCustomMain ? { customMain: false } : {}),
        ...(autoClearLocalPatch ? { localPatch: clearedLocalPatch } : {}),
        ...(autoResetCustomDesc ? { customDescription: false } : {}),
        ...(nextDesc !== undefined ? { description: nextDesc } : {}),
        ...(nextPreviewHash !== undefined ? { previewHash: nextPreviewHash } : {}),
        revision: makeRevisionStamp(newDigest),
      });
    } else if (
      archivedOverlayCount > 0 ||
      autoResetCustomMain ||
      autoClearLocalPatch ||
      nextVisibility !== undefined
    ) {
      const upMainForAlias = subtreeFiles.find((f) => f.path === "SKILL.md");
      const clearedLocalPatch = autoClearLocalPatch
        ? retainUnabsorbedLocalPatchAliases(
            activeLocalPatchText,
            upMainForAlias ? new TextDecoder().decode(upMainForAlias.bytes) : null,
          )
        : "";
      yield* notion.updateSkillProps({
        libraryId,
        skillId: sk.id,
        ...(nextVisibility !== undefined ? { visibility: nextVisibility } : {}),
        ...(autoResetCustomMain ? { customMain: false } : {}),
        ...(autoClearLocalPatch ? { localPatch: clearedLocalPatch } : {}),
        ...(autoResetUnlockedDesc ? { customDescription: false } : {}),
        ...(autoResetSyncedDesc !== undefined ? { description: autoResetSyncedDesc } : {}),
        ...(autoResetPreviewHash !== undefined ? { previewHash: autoResetPreviewHash } : {}),
        revision: makeRevisionStamp(newDigest),
      });
    }

    return { changed: true, archivedFileIds, warnings };
  });
}

export function advanceSourcePinWithSiblingReconcile(args: {
  readonly libraryId: string;
  readonly sourcesDs?: string;
  readonly source: SourceRecord;
  readonly newCommitSha: string;
  readonly libState: LibrarySnapshotState;
  readonly excludedSkillIds: ReadonlySet<string>;
}): Effect.Effect<
  {
    readonly touchedSkillIds: ReadonlyArray<string>;
    readonly archivedFileIds: ReadonlyArray<string>;
  },
  AuthError | ConflictError | NotionApiError | StoreError | UpstreamError,
  NotionPort | UpstreamPort
> {
  return Effect.gen(function* () {
    const notion = yield* NotionPort;
    if (args.newCommitSha === args.source.pinnedCommit) {
      return { touchedSkillIds: [], archivedFileIds: [] };
    }
    const siblings = Object.values(args.libState.skills)
      .filter(
        (s) =>
          s.enabled &&
          s.originSourceId === args.source.id &&
          !args.excludedSkillIds.has(s.id) &&
          s.sourcePath.trim() !== "",
      )
      .sort((a, b) => a.name.localeCompare(b.name));

    const touchedSkillIds: string[] = [];
    const archivedFileIds: string[] = [];

    if (siblings.length > 0) {
      const inheritedSibVis = resolveInheritedSourceVisibility(undefined, siblings);
      const filesBySkillId = new Map<string, FileRecord[]>();
      for (const f of Object.values(args.libState.files)) {
        const arr = filesBySkillId.get(f.skillId) ?? [];
        arr.push(f);
        filesBySkillId.set(f.skillId, arr);
      }
      const sibOutcomes = yield* Effect.forEach(
        siblings,
        (sib) =>
          reconcileTrackedUpstreamSkill({
            libraryId: args.libraryId,
            source: args.source,
            latestCommit: args.newCommitSha,
            skill: sib,
            targetSourcePath: normalizeSourcePathKey(sib.sourcePath),
            sourcePathChanged: false,
            skillFiles: filesBySkillId.get(sib.id) ?? [],
            inheritedVisibility: inheritedSibVis,
            dryRun: false,
          }).pipe(
            Effect.map((r) => ({ id: sib.id, ...r })),
            Effect.catchTag("UpstreamError", (err) =>
              /not found in|http 404/i.test(err.message)
                ? Effect.succeed({
                    id: sib.id,
                    changed: false,
                    archivedFileIds: [] as ReadonlyArray<string>,
                    warnings: [] as ReadonlyArray<string>,
                  })
                : Effect.fail(err),
            ),
          ),
        { concurrency: UPSTREAM_SKILL_CONCURRENCY },
      );
      for (const o of sibOutcomes) {
        if (o.changed) touchedSkillIds.push(o.id);
        archivedFileIds.push(...o.archivedFileIds);
      }
    }

    yield* notion.updateSourceProps({
      libraryId: args.libraryId,
      ...(args.sourcesDs ? { sourcesDs: args.sourcesDs } : {}),
      sourceId: args.source.id,
      pinnedCommit: args.newCommitSha,
      lastCheckedIso: new Date().toISOString(),
    });

    return { touchedSkillIds, archivedFileIds };
  });
}

export async function inspectLocalFileSourceUrl(repoUrl: string): Promise<{
  readonly isFileUrl: boolean;
  readonly localPath: string | null;
  readonly exists: boolean;
}> {
  const trimmed = repoUrl.trim();
  if (!/^file:(?:\/\/|\/)/i.test(trimmed)) {
    return { isFileUrl: false, localPath: null, exists: true };
  }
  const localPath = extractFileUrlPath(trimmed);
  if (!localPath) {
    return { isFileUrl: true, localPath: null, exists: false };
  }
  const st = await fsp.stat(localPath).catch(() => null);
  return {
    isFileUrl: true,
    localPath,
    exists: Boolean(st),
  };
}

export function upstreamCheckOrApplyCommand(
  args: UpstreamCommandOptions,
): Effect.Effect<
  UpstreamBatchReport,
  | ConfigError
  | NotFoundError
  | ConflictError
  | NotionApiError
  | AuthError
  | UpstreamError
  | StoreError
  | PreviewDriftError,
  NotionPort | StorePort | UpstreamPort
> {
  return Effect.gen(function* () {
    if (
      args.maxSources !== undefined &&
      (!Number.isInteger(args.maxSources) || args.maxSources < 1)
    ) {
      return yield* Effect.fail(
        new ConfigError({ message: "--max-sources must be an integer >= 1." }),
      );
    }
    if (
      args.timeoutSec !== undefined &&
      (!Number.isFinite(args.timeoutSec) || args.timeoutSec <= 0)
    ) {
      return yield* Effect.fail(
        new ConfigError({ message: "--timeout-sec must be greater than 0." }),
      );
    }
    if (
      args.concurrency !== undefined &&
      (!Number.isInteger(args.concurrency) || args.concurrency < 1 || args.concurrency > 32)
    ) {
      return yield* Effect.fail(
        new ConfigError({ message: "--concurrency must be an integer between 1 and 32." }),
      );
    }
    const preflightConcurrency = args.concurrency ?? DEFAULT_UPSTREAM_PREFLIGHT_CONCURRENCY;

    const notion = yield* NotionPort;
    const upstream = yield* UpstreamPort;
    const store = yield* StorePort;
    if (args.apply) {
      const preflightCfg = yield* store.readConfig().pipe(Effect.catch(() => Effect.succeed(null)));
      yield* assertWritableConfigOrFail(preflightCfg, "upstream apply");
    }
    const startedMs = yield* Clock.currentTimeMillis;
    const startedAt = new Date(startedMs).toISOString();
    const deadlineMs =
      args.timeoutSec !== undefined ? startedMs + Math.round(args.timeoutSec * 1000) : undefined;
    let wroteReportFile = false;
    const progressState = {
      libraryId: args.libraryId ?? "",
      totalCandidates: 0,
      skippedPinnedSources: [] as ReadonlyArray<string>,
      checked: 0,
      upToDate: 0,
      updateAvailable: 0,
      applied: 0,
      skippedLimit: 0,
      skippedDeadline: 0,
      skippedUnreachableLocal: 0,
      skippedUnreachableOffProfile: 0,
      driftWarningsCount: 0,
      failed: 0,
      retryableFailures: 0,
      sourcesOut: [] as UpstreamSourceCheckItem[],
    };

    const runCore = Effect.gen(function* () {
      const { config, libraryId, binding, libState } = yield* loadTableMetadataLibrary(
        args.libraryId,
      );
      const strictScope = yield* resolveStrictScopeOrFail(config);
      progressState.libraryId = libraryId;
      const filesBySkillId = new Map<string, FileRecord[]>();
      for (const f of Object.values(libState.files)) {
        const arr = filesBySkillId.get(f.skillId) ?? [];
        arr.push(f);
        filesBySkillId.set(f.skillId, arr);
      }
      const allLibSkills = Object.values(libState.skills);
      const rywSourceIds: string[] = [];
      const rywSkillIds: string[] = [];
      const rywFileIds: string[] = [];
      const rywArchivedFileIds: string[] = [];
      const sourceSlugMap = buildDisambiguatedSourceSlugMap(libState.sources);
      const includeManual = Boolean(args.includeManual);
      const skippedPinnedSources = args.sourceQuery
        ? []
        : Object.values(libState.sources)
            .filter((s) => s.enabled && s.policy === "pinned")
            .map((s) => s.name)
            .sort((a, b) => a.localeCompare(b));

      const candidateSources = Object.values(libState.sources)
        .filter((s) => {
          if (!s.enabled) return false;
          if (args.sourceQuery) {
            return matchesSourceQuery(s, args.sourceQuery, sourceSlugMap);
          }
          if (includeManual) {
            return s.policy !== "pinned";
          }
          return s.policy === "track";
        })
        .sort((a, b) => a.name.localeCompare(b.name));

      const scopedSkillNameLower = strictScope
        ? new Set(Object.values(libState.skills).map((s) => s.name.trim().toLowerCase()))
        : null;
      const rawLocalUpstreams = getConfiguredLocalUpstreams(config).filter(
        (lu) =>
          lu.enabled !== false &&
          matchesLocalUpstreamQuery(lu, args.sourceQuery) &&
          (!scopedSkillNameLower ||
            (Boolean(lu.to?.trim()) && scopedSkillNameLower.has(lu.to!.trim().toLowerCase()))),
      );
      const candidateLocalUpstreams =
        rawLocalUpstreams.length === 0
          ? []
          : yield* Effect.promise(async () => {
              const out: typeof rawLocalUpstreams = [];
              for (const lu of rawLocalUpstreams) {
                if (!(await isGitSourceBoundLocalUpstream(lu))) {
                  out.push(lu);
                }
              }
              return out;
            });

      if (
        args.sourceQuery &&
        candidateSources.length === 0 &&
        candidateLocalUpstreams.length === 0
      ) {
        if (strictScope) {
          return yield* Effect.fail(
            new ConflictError({
              kind: "scope_restricted",
              message: `Source '${args.sourceQuery}' is outside configured strict scope or does not exist in library ${libraryId}.`,
            }),
          );
        }
        return yield* Effect.fail(
          new NotFoundError({
            entity: "source",
            target: args.sourceQuery,
            message: `Enabled source '${args.sourceQuery}' not found in library ${libraryId}.`,
          }),
        );
      }

      progressState.totalCandidates = candidateSources.length + candidateLocalUpstreams.length;
      progressState.skippedPinnedSources = skippedPinnedSources;
      const sourcesOut = progressState.sourcesOut;
      let checked = 0;
      let upToDate = 0;
      let updateAvailable = 0;
      let applied = 0;
      let skippedLimit = 0;
      let skippedDeadline = 0;
      let skippedUnreachableLocal = 0;
      let skippedUnreachableOffProfile = 0;
      let driftWarningsCount = 0;
      let failed = 0;
      let retryableFailures = 0;
      let processedUpdates = 0;
      const syncProgressCounters = (): void => {
        progressState.checked = checked;
        progressState.upToDate = upToDate;
        progressState.updateAvailable = updateAvailable;
        progressState.applied = applied;
        progressState.skippedLimit = skippedLimit;
        progressState.skippedDeadline = skippedDeadline;
        progressState.skippedUnreachableLocal = skippedUnreachableLocal;
        progressState.skippedUnreachableOffProfile = skippedUnreachableOffProfile;
        progressState.driftWarningsCount = driftWarningsCount;
        progressState.failed = failed;
        progressState.retryableFailures = retryableFailures;
      };

      const getOffProfileActiveSkillCount = (sourceId: string): number | null => {
        const activeChildren = allLibSkills.filter(
          (sk) => sk.originSourceId === sourceId && sk.enabled,
        );
        if (activeChildren.length === 0) return null;
        return activeChildren.every((sk) => !matchesProfiles(sk.profiles, config.profiles))
          ? activeChildren.length
          : null;
      };

      const isUnreachableOrAuthSourceError = (err: {
        readonly _tag: string;
        readonly message: string;
        readonly provider?: string;
      }): boolean => {
        if (err._tag === "AuthError") {
          return err.provider !== "notion";
        }
        if (err._tag !== "UpstreamError") return false;
        if (
          /unsafe |refusing symlink|escapes tree root|sha256 mismatch|^subpath '.*' not found in|^ref '.*' not found in /i.test(
            err.message,
          )
        ) {
          return false;
        }
        return /^unknown (?:ref|tree) |cannot resolve (?:ref|default branch)|failed fetching|failed checking out|timed out|timeout|could not resolve|couldn't connect|connection refused|connection reset|network is unreachable|no route to host|econnrefused|econnreset|etimedout|enotfound|ehostunreach|enetunreach|permission denied|publickey|authentication failed|unauthorized|forbidden|http (?:401|403|404|502|503|504)|returned error: (?:401|403|404|502|503|504)|proxy connect|empty reply|unexpected eof|ssl_error|tls|could not read from remote repository|repository .* not found|does not appear to be a git repository/i.test(
          err.message,
        );
      };

      const formatOffProfileSkipNote = (offProfileCount: number, detail: string): string =>
        `Off-profile source (${offProfileCount} active skill(s), none matching host profiles [${(config.profiles ?? []).join(", ") || "all"}]) is unreachable; soft-skipped (${detail}).`;

      const makeSourceCheckFailureOrOffProfileSkip = (
        src: SourceRecord,
        detail: string,
        retryable: boolean,
        eligibleForOffProfileSkip: boolean,
      ): UpstreamSourceCheckItem => {
        const offCount = eligibleForOffProfileSkip ? getOffProfileActiveSkillCount(src.id) : null;
        if (offCount !== null) {
          return {
            sourceId: src.id,
            sourceName: src.name,
            policy: src.policy,
            repoUrl: src.repoUrl,
            ref: src.ref,
            status: "skipped_unreachable_off_profile_source",
            currentCommit: src.pinnedCommit,
            latestCommit: src.pinnedCommit,
            hasUpdate: false,
            updatedSkills: [],
            previewDriftWarnings: [],
            note: formatOffProfileSkipNote(offCount, detail),
          };
        }
        return {
          sourceId: src.id,
          sourceName: src.name,
          policy: src.policy,
          repoUrl: src.repoUrl,
          ref: src.ref,
          status: "failed",
          currentCommit: src.pinnedCommit,
          latestCommit: src.pinnedCommit,
          hasUpdate: false,
          updatedSkills: [],
          previewDriftWarnings: [],
          error: detail,
          retryable,
        };
      };

      const batchActiveByKey = new Map<string, SkillRecord>();
      for (const s of allLibSkills) {
        if (!s.enabled) continue;
        batchActiveByKey.set(s.name.toLowerCase(), s);
        const slug = normalizeSkillSlug(s.name);
        if (slug && !batchActiveByKey.has(slug)) {
          batchActiveByKey.set(slug, s);
        }
      }
      const evictFromBatchActive = (sk: Pick<SkillRecord, "id" | "name">): void => {
        const lower = sk.name.toLowerCase();
        if (batchActiveByKey.get(lower)?.id === sk.id) {
          batchActiveByKey.delete(lower);
        }
        const slug = normalizeSkillSlug(sk.name);
        if (slug && batchActiveByKey.get(slug)?.id === sk.id) {
          batchActiveByKey.delete(slug);
        }
      };
      const registerInBatchActive = (sk: SkillRecord): void => {
        batchActiveByKey.set(sk.name.toLowerCase(), sk);
        const slug = normalizeSkillSlug(sk.name);
        if (slug) {
          batchActiveByKey.set(slug, sk);
        }
      };

      // Stage 1: Bounded concurrent read-only Git/GitHub preflight (0 Notion API calls, deterministic Stage-2 ordering)
      type PreflightOutcome =
        | { readonly kind: "skipped_deadline" }
        | { readonly kind: "skipped_unreachable_local_source"; readonly localPath: string }
        | {
            readonly kind: "skipped_unreachable_off_profile_source";
            readonly note: string;
          }
        | { readonly kind: "timed_out" }
        | {
            readonly kind: "failed";
            readonly message: string;
            readonly retryable: boolean;
          }
        | {
            readonly kind: "ready";
            readonly latestCommit: string;
            readonly preScannedDiscovered: ReadonlyArray<DiscoveredRepoSkill> | null;
            readonly preOldSkillPaths: Set<string> | null | undefined;
          };

      const runBoundedPreflight = <
        E extends { readonly _tag: string; readonly message: string; readonly provider?: string },
      >(
        sourceId: string,
        nowMs: number,
        inner: Effect.Effect<PreflightOutcome, E, UpstreamPort>,
      ): Effect.Effect<PreflightOutcome, AuthError, UpstreamPort> => {
        const timed =
          deadlineMs !== undefined
            ? inner.pipe(
                Effect.timeoutOption(Duration.millis(Math.max(500, deadlineMs - nowMs))),
                Effect.map((opt): PreflightOutcome => {
                  if (Option.isSome(opt)) return opt.value;
                  const offCount = getOffProfileActiveSkillCount(sourceId);
                  return offCount !== null
                    ? {
                        kind: "skipped_unreachable_off_profile_source",
                        note: formatOffProfileSkipNote(
                          offCount,
                          `timed out before batch deadline (${args.timeoutSec}s)`,
                        ),
                      }
                    : { kind: "timed_out" };
                }),
              )
            : inner;
        return timed.pipe(
          Effect.catch((err): Effect.Effect<PreflightOutcome, AuthError> => {
            if (err._tag === "AuthError" && err.provider === "notion") {
              return Effect.fail(err as unknown as AuthError);
            }
            if (isUnreachableOrAuthSourceError(err)) {
              const offCount = getOffProfileActiveSkillCount(sourceId);
              if (offCount !== null) {
                return Effect.succeed({
                  kind: "skipped_unreachable_off_profile_source",
                  note: formatOffProfileSkipNote(offCount, err.message),
                });
              }
            }
            return Effect.succeed({
              kind: "failed",
              message: err.message,
              retryable:
                err._tag === "UpstreamError" &&
                !/not found in|unexpected commit sha|http 404/i.test(err.message),
            });
          }),
        );
      };

      const preflightOutcomes: PreflightOutcome[] = [
        ...(yield* Effect.forEach(
          candidateSources,
          (src) =>
            Effect.gen(function* () {
              const pNowMs = yield* Clock.currentTimeMillis;
              if (deadlineMs !== undefined && pNowMs >= deadlineMs) {
                return { kind: "skipped_deadline" } satisfies PreflightOutcome;
              }
              const fileProbe = yield* Effect.promise(() => inspectLocalFileSourceUrl(src.repoUrl));
              if (fileProbe.isFileUrl && !fileProbe.exists) {
                return {
                  kind: "skipped_unreachable_local_source",
                  localPath: fileProbe.localPath ?? src.repoUrl,
                } satisfies PreflightOutcome;
              }
              const preflightInner = Effect.gen(function* () {
                const latestCommit = yield* upstream.resolveHeadCommit(src.repoUrl, src.ref);
                const commitChanged = latestCommit !== src.pinnedCommit;
                const effectiveRootPrefix = normalizeRootPrefixSpec(src.rootPrefix);
                const hasActiveChildren = allLibSkills.some(
                  (sk) => sk.enabled && sk.originSourceId === src.id,
                );
                const shouldEagerScan =
                  (!commitChanged && hasActiveChildren) ||
                  (commitChanged && args.apply && args.maxSources === undefined);
                const preScannedDiscovered = shouldEagerScan
                  ? yield* upstream.scanRepoSkills({
                      repoUrl: src.repoUrl,
                      commitSha: latestCommit,
                      ...(effectiveRootPrefix ? { rootPrefix: effectiveRootPrefix } : {}),
                    })
                  : null;
                let preOldSkillPaths: Set<string> | null | undefined = undefined;
                if (
                  shouldEagerScan &&
                  commitChanged &&
                  args.apply &&
                  Boolean(src.pinnedCommit) &&
                  hasActiveChildren
                ) {
                  const oldDisc = yield* upstream
                    .scanRepoSkills({
                      repoUrl: src.repoUrl,
                      commitSha: src.pinnedCommit,
                      ...(effectiveRootPrefix ? { rootPrefix: effectiveRootPrefix } : {}),
                    })
                    .pipe(Effect.catch(() => Effect.succeed(null)));
                  preOldSkillPaths = oldDisc
                    ? new Set(oldDisc.map((d) => normalizeSourcePathKey(d.sourcePath)))
                    : null;
                }
                return {
                  kind: "ready" as const,
                  latestCommit,
                  preScannedDiscovered,
                  preOldSkillPaths,
                } satisfies PreflightOutcome;
              });
              return yield* runBoundedPreflight(src.id, pNowMs, preflightInner);
            }),
          { concurrency: preflightConcurrency },
        )),
      ];

      // Stage 1b: When args.maxSources > 0, concurrently eager-scan ONLY the bounded subset of updated sources
      // that Stage 2 will actually process (preserving Stage 1 concurrency while avoiding scans on skipped_limit sources).
      if (args.apply && args.maxSources !== undefined) {
        const boundedEagerIndices: number[] = [];
        let plannedUpdateSlots = 0;
        for (let idx = 0; idx < candidateSources.length; idx++) {
          if (plannedUpdateSlots >= args.maxSources) break;
          const src = candidateSources[idx]!;
          const out = preflightOutcomes[idx]!;
          if (out.kind !== "ready") continue;
          const commitChanged = out.latestCommit !== src.pinnedCommit;
          if (!commitChanged) {
            if (out.preScannedDiscovered) {
              const childSkills = allLibSkills
                .filter((sk) => sk.enabled && sk.originSourceId === src.id)
                .sort((a, b) => a.name.localeCompare(b.name));
              const hyg = planSourceSkillHygiene({
                childSkills,
                discovered: out.preScannedDiscovered,
                filesBySkillId,
                rootPrefix: normalizeRootPrefixSpec(src.rootPrefix),
              });
              if (hyg.toRetire.length > 0 || hyg.toRelocate.length > 0) {
                plannedUpdateSlots++;
              }
            }
            continue;
          }
          boundedEagerIndices.push(idx);
          plannedUpdateSlots++;
        }

        if (boundedEagerIndices.length > 0) {
          yield* Effect.forEach(
            boundedEagerIndices,
            (idx) =>
              Effect.gen(function* () {
                const src = candidateSources[idx]!;
                const prevOut = preflightOutcomes[idx]!;
                if (prevOut.kind !== "ready") return;
                const pNowMs = yield* Clock.currentTimeMillis;
                if (deadlineMs !== undefined && pNowMs >= deadlineMs) return;
                const effectiveRootPrefix = normalizeRootPrefixSpec(src.rootPrefix);
                const hasActiveChildren = allLibSkills.some(
                  (sk) => sk.enabled && sk.originSourceId === src.id,
                );
                const scanInner = Effect.gen(function* () {
                  const preScannedDiscovered = yield* upstream.scanRepoSkills({
                    repoUrl: src.repoUrl,
                    commitSha: prevOut.latestCommit,
                    ...(effectiveRootPrefix ? { rootPrefix: effectiveRootPrefix } : {}),
                  });
                  let preOldSkillPaths: Set<string> | null | undefined = undefined;
                  if (Boolean(src.pinnedCommit) && hasActiveChildren) {
                    const oldDisc = yield* upstream
                      .scanRepoSkills({
                        repoUrl: src.repoUrl,
                        commitSha: src.pinnedCommit,
                        ...(effectiveRootPrefix ? { rootPrefix: effectiveRootPrefix } : {}),
                      })
                      .pipe(Effect.catch(() => Effect.succeed(null)));
                    preOldSkillPaths = oldDisc
                      ? new Set(oldDisc.map((d) => normalizeSourcePathKey(d.sourcePath)))
                      : null;
                  }
                  return {
                    kind: "ready" as const,
                    latestCommit: prevOut.latestCommit,
                    preScannedDiscovered,
                    preOldSkillPaths,
                  } satisfies PreflightOutcome;
                });
                preflightOutcomes[idx] = yield* runBoundedPreflight(src.id, pNowMs, scanInner);
              }),
            { concurrency: preflightConcurrency },
          );
        }
      }

      let localSync: SyncReport | undefined;
      const anyGitSourceLikelyMutates =
        Boolean(args.apply && !args.dryRun && candidateLocalUpstreams.length === 0) &&
        preflightOutcomes.some((p, idx) => {
          if (p.kind !== "ready") return false;
          const src = candidateSources[idx]!;
          if (p.latestCommit !== src.pinnedCommit || Boolean(args.fullSync)) return true;
          if (!p.preScannedDiscovered) return false;
          const childSkills = allLibSkills.filter(
            (sk) => sk.enabled && sk.originSourceId === src.id,
          );
          const plan = planSourceSkillHygiene({
            childSkills,
            discovered: p.preScannedDiscovered,
            filesBySkillId,
            rootPrefix: normalizeRootPrefixSpec(src.rootPrefix),
          });
          return plan.toRetire.length > 0 || plan.toRelocate.length > 0;
        });

      const runStage2AndLocalSync = Effect.gen(function* () {
        for (let srcIdx = 0; srcIdx < candidateSources.length; srcIdx++) {
          const src = candidateSources[srcIdx]!;
          const preflight = preflightOutcomes[srcIdx]!;
          if (preflight.kind === "skipped_unreachable_local_source") {
            skippedUnreachableLocal++;
            sourcesOut.push({
              sourceId: src.id,
              sourceName: src.name,
              policy: src.policy,
              repoUrl: src.repoUrl,
              ref: src.ref,
              status: "skipped_unreachable_local_source",
              currentCommit: src.pinnedCommit,
              latestCommit: src.pinnedCommit,
              hasUpdate: false,
              updatedSkills: [],
              previewDriftWarnings: [],
              note: `Local file:// source path '${preflight.localPath}' is not present on this host; soft-skipped.`,
            });
            syncProgressCounters();
            continue;
          }
          if (preflight.kind === "skipped_unreachable_off_profile_source") {
            skippedUnreachableOffProfile++;
            sourcesOut.push({
              sourceId: src.id,
              sourceName: src.name,
              policy: src.policy,
              repoUrl: src.repoUrl,
              ref: src.ref,
              status: "skipped_unreachable_off_profile_source",
              currentCommit: src.pinnedCommit,
              latestCommit: src.pinnedCommit,
              hasUpdate: false,
              updatedSkills: [],
              previewDriftWarnings: [],
              note: preflight.note,
            });
            syncProgressCounters();
            continue;
          }
          if (preflight.kind === "skipped_deadline") {
            skippedDeadline++;
            retryableFailures++;
            sourcesOut.push({
              sourceId: src.id,
              sourceName: src.name,
              policy: src.policy,
              repoUrl: src.repoUrl,
              ref: src.ref,
              status: "skipped_deadline",
              currentCommit: src.pinnedCommit,
              latestCommit: src.pinnedCommit,
              hasUpdate: false,
              updatedSkills: [],
              previewDriftWarnings: [],
              error: `Skipped because batch timeout (${args.timeoutSec}s) was reached.`,
              retryable: true,
            });
            continue;
          }
          if (preflight.kind === "timed_out") {
            failed++;
            retryableFailures++;
            sourcesOut.push({
              sourceId: src.id,
              sourceName: src.name,
              policy: src.policy,
              repoUrl: src.repoUrl,
              ref: src.ref,
              status: "failed",
              currentCommit: src.pinnedCommit,
              latestCommit: src.pinnedCommit,
              hasUpdate: false,
              updatedSkills: [],
              previewDriftWarnings: [],
              error: `Source timed out before batch deadline (${args.timeoutSec}s).`,
              retryable: true,
            });
            continue;
          }
          if (preflight.kind === "failed") {
            failed++;
            if (preflight.retryable) retryableFailures++;
            sourcesOut.push({
              sourceId: src.id,
              sourceName: src.name,
              policy: src.policy,
              repoUrl: src.repoUrl,
              ref: src.ref,
              status: "failed",
              currentCommit: src.pinnedCommit,
              latestCommit: src.pinnedCommit,
              hasUpdate: false,
              updatedSkills: [],
              previewDriftWarnings: [],
              error: preflight.message,
              retryable: preflight.retryable,
            });
            continue;
          }

          const checkNowMs = yield* Clock.currentTimeMillis;
          if (deadlineMs !== undefined && checkNowMs >= deadlineMs) {
            skippedDeadline++;
            retryableFailures++;
            sourcesOut.push({
              sourceId: src.id,
              sourceName: src.name,
              policy: src.policy,
              repoUrl: src.repoUrl,
              ref: src.ref,
              status: "skipped_deadline",
              currentCommit: src.pinnedCommit,
              latestCommit: src.pinnedCommit,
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
            AuthError | NotionApiError | UpstreamError | ConflictError | StoreError,
            NotionPort | UpstreamPort
          > = Effect.gen(function* () {
            const latestCommit = preflight.latestCommit;
            const commitChanged = latestCommit !== src.pinnedCommit;
            const effectiveRootPrefix = normalizeRootPrefixSpec(src.rootPrefix);
            const childSkills = allLibSkills
              .filter((sk) => sk.enabled && sk.originSourceId === src.id)
              .sort((a, b) => a.name.localeCompare(b.name));

            if (!commitChanged && childSkills.length === 0) {
              return {
                sourceId: src.id,
                sourceName: src.name,
                policy: src.policy,
                repoUrl: src.repoUrl,
                ref: src.ref,
                status: "up_to_date" as const,
                currentCommit: src.pinnedCommit,
                latestCommit,
                hasUpdate: false,
                updatedSkills: [],
                previewDriftWarnings: [],
              };
            }

            const willHitMaxSourcesLimit =
              args.apply && args.maxSources !== undefined && processedUpdates >= args.maxSources;
            const needsScanNow = !commitChanged || (args.apply && !willHitMaxSourcesLimit);
            const preScannedDiscovered: ReadonlyArray<DiscoveredRepoSkill> | null = needsScanNow
              ? (preflight.preScannedDiscovered ??
                (yield* upstream.scanRepoSkills({
                  repoUrl: src.repoUrl,
                  commitSha: latestCommit,
                  ...(effectiveRootPrefix ? { rootPrefix: effectiveRootPrefix } : {}),
                })))
              : null;
            const preHygiene: SourceSkillHygienePlan | null = preScannedDiscovered
              ? planSourceSkillHygiene({
                  childSkills,
                  discovered: preScannedDiscovered,
                  filesBySkillId,
                  rootPrefix: effectiveRootPrefix,
                })
              : null;
            const hasHygieneWork = Boolean(
              preHygiene && (preHygiene.toRetire.length > 0 || preHygiene.toRelocate.length > 0),
            );
            const inheritedSourceVisibility = resolveInheritedSourceVisibility(
              undefined,
              childSkills,
            );
            let hasFullValidDrift = false;
            if (
              !commitChanged &&
              Boolean(args.fullSync) &&
              args.apply &&
              !hasHygieneWork &&
              preHygiene &&
              preHygiene.valid.length > 0
            ) {
              const fullProbe = yield* Effect.forEach(
                preHygiene.valid,
                (vsk) =>
                  reconcileTrackedUpstreamSkill({
                    libraryId,
                    source: src,
                    latestCommit,
                    skill: vsk,
                    targetSourcePath: normalizeSourcePathKey(vsk.sourcePath),
                    sourcePathChanged: false,
                    skillFiles: filesBySkillId.get(vsk.id) ?? [],
                    inheritedVisibility: inheritedSourceVisibility,
                    dryRun: true,
                  }),
                { concurrency: UPSTREAM_SKILL_CONCURRENCY },
              );
              hasFullValidDrift = fullProbe.some((p) => p.changed);
            }
            const hasUpdate = commitChanged || hasHygieneWork || hasFullValidDrift;
            const formatProtectedWarnings = (plan: SourceSkillHygienePlan): string[] =>
              plan.protectedInvalid.map(
                (inv) =>
                  `Skill '${inv.skill.name}': 路径 '${inv.sourcePath || "(empty)"}' 已失效或越出扫描范围（${inv.reason}），因存在本地定制（${inv.customizationFlags.join(", ")}）已启用安全保护未静默退役，请复核后执行 detach、调整 --root 或 rm。`,
              );

            if (!hasUpdate) {
              const protNames = preHygiene
                ? preHygiene.protectedInvalid.map((p) => p.skill.name).sort()
                : [];
              const protWarns = preHygiene ? formatProtectedWarnings(preHygiene) : [];
              return {
                sourceId: src.id,
                sourceName: src.name,
                policy: src.policy,
                repoUrl: src.repoUrl,
                ref: src.ref,
                status: "up_to_date" as const,
                currentCommit: src.pinnedCommit,
                latestCommit,
                hasUpdate: false,
                updatedSkills: [],
                ...(protNames.length > 0 ? { protectedSkills: protNames } : {}),
                previewDriftWarnings: protWarns,
              };
            }

            if (!args.apply) {
              const checkRetired = preHygiene
                ? preHygiene.toRetire.map((r) => r.skill.name).sort()
                : [];
              const checkRelocated = preHygiene
                ? preHygiene.toRelocate.map((r) => formatRelocationEntry(r)).sort()
                : [];
              const checkProtected = preHygiene
                ? preHygiene.protectedInvalid.map((p) => p.skill.name).sort()
                : [];
              const checkWarns = preHygiene ? formatProtectedWarnings(preHygiene) : [];
              return {
                sourceId: src.id,
                sourceName: src.name,
                policy: src.policy,
                repoUrl: src.repoUrl,
                ref: src.ref,
                status: "update_available" as const,
                currentCommit: src.pinnedCommit,
                latestCommit,
                hasUpdate: true,
                updatedSkills: [],
                ...(checkRetired.length > 0 ? { retiredSkills: checkRetired } : {}),
                ...(checkRelocated.length > 0 ? { relocatedSkills: checkRelocated } : {}),
                ...(checkProtected.length > 0 ? { protectedSkills: checkProtected } : {}),
                previewDriftWarnings: checkWarns,
              };
            }

            if (args.maxSources !== undefined && processedUpdates >= args.maxSources) {
              return {
                sourceId: src.id,
                sourceName: src.name,
                policy: src.policy,
                repoUrl: src.repoUrl,
                ref: src.ref,
                status: "skipped_limit" as const,
                currentCommit: src.pinnedCommit,
                latestCommit,
                hasUpdate: true,
                updatedSkills: [],
                previewDriftWarnings: [],
              };
            }

            const discoveredNew =
              preScannedDiscovered ??
              (yield* upstream.scanRepoSkills({
                repoUrl: src.repoUrl,
                commitSha: latestCommit,
                ...(effectiveRootPrefix ? { rootPrefix: effectiveRootPrefix } : {}),
              }));
            const hygiene =
              preHygiene ??
              planSourceSkillHygiene({
                childSkills,
                discovered: discoveredNew,
                filesBySkillId,
                rootPrefix: effectiveRootPrefix,
              });

            let oldSkillPaths: Set<string> | null = null;
            if (preflight.preOldSkillPaths !== undefined) {
              oldSkillPaths = preflight.preOldSkillPaths;
            } else if (commitChanged && src.pinnedCommit) {
              const oldDiscovered = yield* upstream
                .scanRepoSkills({
                  repoUrl: src.repoUrl,
                  commitSha: src.pinnedCommit,
                  ...(effectiveRootPrefix ? { rootPrefix: effectiveRootPrefix } : {}),
                })
                .pipe(Effect.catch(() => Effect.succeed(null)));
              if (oldDiscovered !== null) {
                oldSkillPaths = new Set(
                  oldDiscovered.map((d) => normalizeSourcePathKey(d.sourcePath)),
                );
              }
            } else if (!commitChanged) {
              oldSkillPaths = new Set(
                discoveredNew.map((d) => normalizeSourcePathKey(d.sourcePath)),
              );
            }

            const sameSourceRetired = allLibSkills.filter(
              (s) => !s.enabled && s.originSourceId === src.id,
            );
            const ownedActivePaths = new Set<string>([
              ...hygiene.valid.map((s) => normalizeSourcePathKey(s.sourcePath)),
              ...hygiene.toRelocate.map((r) => normalizeSourcePathKey(r.toPath)),
            ]);
            const ownedActiveKeys = new Set<string>(
              [
                ...hygiene.valid,
                ...hygiene.toRelocate.map((r) => r.skill),
                ...hygiene.protectedInvalid.map((p) => p.skill),
              ].flatMap((s) => [s.name.toLowerCase(), normalizeSkillSlug(s.name)].filter(Boolean)),
            );

            const computeToAddSkills = () => {
              const unattachedDraftMatches: string[] = [];
              const skippedExisting: string[] = [];
              const skippedRetired: string[] = [];
              const claimedTombstoneIds = new Set<string>();
              const toAddSkills = discoveredNew.filter((d) => {
                const normPath = normalizeSourcePathKey(d.sourcePath);
                const lowerName = d.name.toLowerCase();
                const slug = normalizeSkillSlug(d.name);
                if (
                  ownedActivePaths.has(normPath) ||
                  ownedActiveKeys.has(lowerName) ||
                  (slug.length > 0 && ownedActiveKeys.has(slug))
                ) {
                  return false;
                }
                const tombstone = sameSourceRetired.find(
                  (s) =>
                    s.name.toLowerCase() === lowerName ||
                    (slug.length > 0 && normalizeSkillSlug(s.name) === slug) ||
                    (s.sourcePath.trim() !== "" &&
                      normalizeSourcePathKey(s.sourcePath) === normPath),
                );
                if (tombstone) {
                  if (!claimedTombstoneIds.has(tombstone.id)) {
                    claimedTombstoneIds.add(tombstone.id);
                    skippedRetired.push(tombstone.name || d.name);
                  }
                  return false;
                }
                const existingActive =
                  batchActiveByKey.get(lowerName) ??
                  (slug.length > 0 ? batchActiveByKey.get(slug) : undefined);
                if (existingActive) {
                  skippedExisting.push(d.name);
                  if (
                    commitChanged &&
                    !existingActive.originSourceId &&
                    !unattachedDraftMatches.includes(existingActive.name)
                  ) {
                    unattachedDraftMatches.push(existingActive.name);
                  }
                  return false;
                }
                if (!commitChanged) {
                  return false;
                }
                if (
                  oldSkillPaths !== null &&
                  childSkills.length > 0 &&
                  oldSkillPaths.has(normPath)
                ) {
                  return false;
                }
                registerInBatchActive({
                  id: `pending:${src.id}:${normPath}`,
                  name: d.name,
                  description: d.description,
                  enabled: true,
                  visibility: resolveImportedSkillVisibility(
                    d.disableModelInvocation,
                    inheritedSourceVisibility,
                  ),
                  profiles: [],
                  scenes: [],
                  requiresIds: [],
                  originSourceId: src.id,
                  sourcePath: normPath,
                  customMain: false,
                  revision: "",
                  previewHash: "",
                  lastEditedTime: "",
                });
                return true;
              });
              return {
                toAddSkills,
                unattachedDraftMatches,
                skippedExisting: skippedExisting.sort(),
                skippedRetired: skippedRetired.sort(),
              };
            };

            if (args.dryRun) {
              for (const { skill: rSk } of hygiene.toRetire) {
                evictFromBatchActive(rSk);
              }
              const { toAddSkills, unattachedDraftMatches, skippedExisting, skippedRetired } =
                computeToAddSkills();
              const dryRelocated = hygiene.toRelocate.map((r) => formatRelocationEntry(r)).sort();
              const dryProtected = hygiene.protectedInvalid.map((p) => p.skill.name).sort();
              const dryValidUpdated: string[] = [];
              const dryValidPruned: string[] = [];
              if (!commitChanged && !args.fullSync) {
                for (const vsk of hygiene.valid) dryValidPruned.push(vsk.name);
              } else {
                const dryClassification = yield* Effect.forEach(
                  hygiene.valid,
                  (vsk) =>
                    reconcileTrackedUpstreamSkill({
                      libraryId,
                      source: src,
                      latestCommit,
                      skill: vsk,
                      targetSourcePath: normalizeSourcePathKey(vsk.sourcePath),
                      sourcePathChanged: false,
                      skillFiles: filesBySkillId.get(vsk.id) ?? [],
                      inheritedVisibility: inheritedSourceVisibility,
                      dryRun: true,
                    }).pipe(Effect.map((r) => ({ name: vsk.name, unchanged: !r.changed }))),
                  { concurrency: UPSTREAM_SKILL_CONCURRENCY },
                );
                for (const c of dryClassification) {
                  if (c.unchanged) dryValidPruned.push(c.name);
                  else dryValidUpdated.push(c.name);
                }
              }
              const dryUpdated = [
                ...dryValidUpdated,
                ...hygiene.toRelocate.map((r) => r.skill.name),
              ].sort();
              const dryPruned = dryValidPruned.sort();
              return {
                sourceId: src.id,
                sourceName: src.name,
                policy: src.policy,
                repoUrl: src.repoUrl,
                ref: src.ref,
                status: "dry_run" as const,
                currentCommit: src.pinnedCommit,
                latestCommit,
                hasUpdate: true,
                updatedSkills: dryUpdated,
                addedSkills: toAddSkills.map((d) => d.name).sort(),
                retiredSkills: hygiene.toRetire.map((r) => r.skill.name).sort(),
                ...(dryRelocated.length > 0 ? { relocatedSkills: dryRelocated } : {}),
                ...(dryProtected.length > 0 ? { protectedSkills: dryProtected } : {}),
                prunedSkills: dryPruned,
                ...(skippedExisting.length > 0 ? { skippedExisting } : {}),
                ...(skippedRetired.length > 0 ? { skippedRetired } : {}),
                ...(unattachedDraftMatches.length > 0
                  ? { unattachedDraftMatches: unattachedDraftMatches.sort() }
                  : {}),
                previewDriftWarnings: formatProtectedWarnings(hygiene),
              };
            }

            const preMutateMs = yield* Clock.currentTimeMillis;
            const sourceSyncLockTimeoutMs =
              deadlineMs !== undefined
                ? Math.max(0, deadlineMs - preMutateMs)
                : Math.max(120_000, Math.round((args.timeoutSec ?? 600) * 1000));

            return yield* store.withLibrarySyncLock(
              libraryId,
              Effect.gen(function* () {
                const updatedSkills: string[] = [];
                const addedSkills: string[] = [];
                const retiredSkills: string[] = [];
                const relocatedSkills: string[] = [];
                const protectedSkills: string[] = [];
                const prunedSkills: string[] = [];
                const previewDriftWarnings: string[] = [];
                const localTouchedSkillIds: string[] = [];
                const localTouchedFileIds: string[] = [];
                const localArchivedFileIds: string[] = [];

                // 1a) Retire unprotected invalid active skills (empty sourcePath, outside rootPrefix, or missing/filtered in HEAD)
                yield* Effect.forEach(
                  hygiene.toRetire,
                  ({ skill: sk }) =>
                    Effect.gen(function* () {
                      yield* notion.updateSkillProps({
                        libraryId,
                        skillId: sk.id,
                        enabled: false,
                        visibility: "manual",
                        status: "retired",
                        revision: makeRevisionStamp(),
                      });
                      retiredSkills.push(sk.name);
                      localTouchedSkillIds.push(sk.id);
                      evictFromBatchActive(sk);
                    }),
                  { concurrency: UPSTREAM_SKILL_CONCURRENCY },
                );

                // 1b) Protect customized invalid active skills (auto-detach only on genuine upstream commit deletion; otherwise keep protected & warn)
                yield* Effect.forEach(
                  hygiene.protectedInvalid,
                  (inv) =>
                    Effect.gen(function* () {
                      const sk = inv.skill;
                      protectedSkills.push(sk.name);
                      const rawPath = inv.sourcePath.trim();
                      const normOldPath = rawPath ? normalizeSourcePathKey(rawPath) : "";
                      const activeOverlays = normalizeOverlayFiles(filesBySkillId.get(sk.id) ?? []);
                      const hasLocalPatch = Boolean(sk.localPatch?.trim());

                      let genuinelyDeletedOnCommitAdvance = false;
                      if (
                        commitChanged &&
                        inv.reason === "missing_or_filtered_in_head" &&
                        normOldPath !== ""
                      ) {
                        const probe = yield* upstream
                          .fetchSubtree({
                            repoUrl: src.repoUrl,
                            commitSha: latestCommit,
                            sourcePath: normOldPath,
                          })
                          .pipe(
                            Effect.map((files) => files.some((f) => f.path === "SKILL.md")),
                            Effect.catchTag("UpstreamError", (err) =>
                              /not found in|http 404/i.test(err.message)
                                ? Effect.succeed(false)
                                : Effect.fail(err),
                            ),
                          );
                        genuinelyDeletedOnCommitAdvance = !probe;
                      }

                      if (!genuinelyDeletedOnCommitAdvance) {
                        previewDriftWarnings.push(
                          `Skill '${sk.name}': 路径 '${rawPath || "(empty)"}' 已失效或越出扫描范围（${inv.reason}），因存在本地定制（${inv.customizationFlags.join(", ")}）已启用安全保护未静默退役，请复核后执行 detach、调整 --root 或 rm。`,
                        );
                        return;
                      }

                      let detachedFromOld = false;
                      let oldFiles: ReadonlyArray<MaterializedFile> | null = src.pinnedCommit
                        ? yield* upstream
                            .fetchSubtree({
                              repoUrl: src.repoUrl,
                              commitSha: src.pinnedCommit,
                              sourcePath: normOldPath,
                            })
                            .pipe(Effect.catch(() => Effect.succeed(null)))
                        : null;
                      if (oldFiles === null) {
                        const catSnapshot = yield* store
                          .readCatalog()
                          .pipe(Effect.catch(() => Effect.succeed(null)));
                        const catEntry = catSnapshot?.entries.find(
                          (e) => e.libraryId === libraryId && e.skillId === sk.id,
                        );
                        oldFiles = yield* Effect.tryPromise(() =>
                          readFallbackMaterializedSkillFiles(catEntry?.materializedPath),
                        ).pipe(Effect.catch(() => Effect.succeed(null)));
                      }
                      if (oldFiles !== null) {
                        const overlayPathSet = new Set(activeOverlays.map((o) => o.path));
                        const remainingBase = oldFiles.filter(
                          (f) => f.path !== "SKILL.md" && !overlayPathSet.has(f.path),
                        );
                        yield* Effect.forEach(
                          remainingBase,
                          (bf) =>
                            Effect.gen(function* () {
                              const encoded = yield* encodeSupportingFileEffect(bf.bytes, bf.path);
                              const up = yield* notion.upsertFilePage({
                                libraryId,
                                filesDs: binding.files_ds,
                                existingPageId: null,
                                skillId: sk.id,
                                path: bf.path,
                                status: "override",
                                externalUrl: "",
                                sha256: sha256Hex(bf.bytes),
                                executable: bf.executable,
                                textContent: encoded,
                              });
                              localTouchedFileIds.push(up.pageId);
                            }),
                          { concurrency: UPSTREAM_SKILL_CONCURRENCY },
                        );
                        if (!sk.customMain) {
                          const oldMain = oldFiles.find((f) => f.path === "SKILL.md");
                          if (oldMain) {
                            const rawOldMain = new TextDecoder().decode(oldMain.bytes);
                            const bakedOldMain = hasLocalPatch
                              ? bakeLocalPatchPreservingFrontmatter(rawOldMain, sk.localPatch!)
                              : rawOldMain;
                            yield* notion.writeSkillBody({
                              libraryId,
                              skillId: sk.id,
                              markdownBody: bakedOldMain,
                              preserveUpstreamChild: false,
                            });
                          }
                        } else if (hasLocalPatch) {
                          const liveCustomBody = yield* notion.readSkillBody(sk.id);
                          const bakedCustomBody = bakeLocalPatchPreservingFrontmatter(
                            liveCustomBody.rawMarkdown,
                            sk.localPatch!,
                          );
                          yield* notion.writeSkillBody({
                            libraryId,
                            skillId: sk.id,
                            markdownBody: bakedCustomBody,
                            preserveUpstreamChild: false,
                          });
                        }
                        yield* notion.updateSkillProps({
                          libraryId,
                          skillId: sk.id,
                          originSourceId: null,
                          sourcePath: "",
                          customMain: false,
                          customDescription: false,
                          ...(hasLocalPatch ? { localPatch: "" } : {}),
                          previewHash: "",
                          revision: makeRevisionStamp(),
                        });
                        detachedFromOld = true;
                        localTouchedSkillIds.push(sk.id);
                      }
                      previewDriftWarnings.push(
                        detachedFromOld
                          ? `Skill '${sk.name}': 上游已删除路径 '${normOldPath}'，因存在本地定制（Custom Main / Custom Description / Local Patch / Overlay）已自动保留并转为独立技能，请复核。`
                          : `Skill '${sk.name}': 上游已删除路径 '${normOldPath}'，因存在本地定制已跳过删除，请执行 detach 或 rm 复核。`,
                      );
                    }),
                  { concurrency: UPSTREAM_SKILL_CONCURRENCY },
                );

                const shouldReconcileValid = commitChanged || Boolean(args.fullSync);
                if (!shouldReconcileValid) {
                  for (const vsk of hygiene.valid) {
                    prunedSkills.push(vsk.name);
                  }
                }

                const reconcileTargets: Array<{
                  readonly sk: SkillRecord;
                  readonly targetSourcePath: string;
                  readonly relocationEntry: string | null;
                }> = [
                  ...hygiene.toRelocate.map((rel) => ({
                    sk: rel.skill,
                    targetSourcePath: rel.toPath,
                    relocationEntry: formatRelocationEntry(rel),
                  })),
                  ...(shouldReconcileValid
                    ? hygiene.valid.map((vsk) => ({
                        sk: vsk,
                        targetSourcePath: normalizeSourcePathKey(vsk.sourcePath),
                        relocationEntry: null,
                      }))
                    : []),
                ];

                // 1c) Reconcile relocated skills and (when commit advanced or --full self-healing) valid tracked skills
                yield* Effect.forEach(
                  reconcileTargets,
                  ({ sk, targetSourcePath, relocationEntry }) =>
                    Effect.gen(function* () {
                      const recRes = yield* reconcileTrackedUpstreamSkill({
                        libraryId,
                        source: src,
                        latestCommit,
                        skill: sk,
                        targetSourcePath,
                        sourcePathChanged: relocationEntry !== null,
                        skillFiles: filesBySkillId.get(sk.id) ?? [],
                        inheritedVisibility: inheritedSourceVisibility,
                        dryRun: false,
                      });
                      localArchivedFileIds.push(...recRes.archivedFileIds);
                      previewDriftWarnings.push(...recRes.warnings);
                      if (!recRes.changed) {
                        prunedSkills.push(sk.name);
                        return;
                      }
                      updatedSkills.push(sk.name);
                      if (relocationEntry !== null) {
                        relocatedSkills.push(relocationEntry);
                      }
                      localTouchedSkillIds.push(sk.id);
                    }),
                  { concurrency: UPSTREAM_SKILL_CONCURRENCY },
                );

                // 2) Auto-discover genuinely newly added SKILL.md entries on upstream
                const { toAddSkills, unattachedDraftMatches, skippedExisting, skippedRetired } =
                  computeToAddSkills();

                const retiredSiblings = allLibSkills.filter(
                  (s) => !s.enabled && s.originSourceId === src.id,
                );
                const inheritedAddedProfiles = resolveInheritedSourceProfiles(
                  args.profiles,
                  childSkills,
                  retiredSiblings,
                );
                yield* Effect.forEach(
                  toAddSkills,
                  (d) =>
                    Effect.gen(function* () {
                      const subtreeFiles = yield* upstream.fetchSubtree({
                        repoUrl: src.repoUrl,
                        commitSha: latestCommit,
                        sourcePath: d.sourcePath,
                      });
                      const subDigest = computeSubtreeDigest(subtreeFiles);
                      const createdSkill = yield* notion.createSkillPage({
                        libraryId,
                        skillsDs: binding.skills_ds,
                        name: d.name,
                        description: d.description,
                        enabled: true,
                        visibility: resolveImportedSkillVisibility(
                          d.disableModelInvocation,
                          inheritedSourceVisibility,
                        ),
                        profiles: inheritedAddedProfiles,
                        scenes: [],
                        requiresIds: [],
                        originSourceId: src.id,
                        sourcePath: d.sourcePath,
                        customMain: false,
                        revision: makeRevisionStamp(subDigest),
                        previewHash: "",
                        markdownBody: "",
                      });
                      yield* notion.syncUpstreamFilesChildPage({
                        libraryId,
                        skillId: createdSkill.id,
                        markdown: upstream.renderUpstreamFilesIndex({
                          repoUrl: src.repoUrl,
                          commitSha: latestCommit,
                          sourcePath: d.sourcePath,
                          files: subtreeFiles,
                        }),
                      });
                      yield* notion.writeSkillBody({
                        libraryId,
                        skillId: createdSkill.id,
                        markdownBody: d.rawSkillMarkdown,
                        preserveUpstreamChild: true,
                      });
                      const rb = yield* notion.readSkillBody(createdSkill.id);
                      yield* notion.updateSkillProps({
                        libraryId,
                        skillId: createdSkill.id,
                        previewHash: sha256Hex(rb.rawMarkdown),
                      });
                      addedSkills.push(d.name);
                      localTouchedSkillIds.push(createdSkill.id);
                    }),
                  { concurrency: UPSTREAM_SKILL_CONCURRENCY },
                );

                // 3) Commit-after-success: advance Pinned Commit ONLY after all child skills succeeded
                yield* notion.updateSourceProps({
                  libraryId,
                  sourcesDs: binding.sources_ds,
                  sourceId: src.id,
                  pinnedCommit: latestCommit,
                  lastCheckedIso: new Date().toISOString(),
                });

                rywSourceIds.push(src.id);
                rywSkillIds.push(...localTouchedSkillIds);
                rywFileIds.push(...localTouchedFileIds);
                rywArchivedFileIds.push(...localArchivedFileIds);

                return {
                  sourceId: src.id,
                  sourceName: src.name,
                  policy: src.policy,
                  repoUrl: src.repoUrl,
                  ref: src.ref,
                  status: "applied" as const,
                  currentCommit: src.pinnedCommit,
                  latestCommit,
                  hasUpdate: true,
                  updatedSkills: updatedSkills.sort(),
                  addedSkills: addedSkills.sort(),
                  retiredSkills: retiredSkills.sort(),
                  ...(relocatedSkills.length > 0
                    ? { relocatedSkills: relocatedSkills.sort() }
                    : {}),
                  ...(protectedSkills.length > 0
                    ? { protectedSkills: protectedSkills.sort() }
                    : {}),
                  prunedSkills: prunedSkills.sort(),
                  ...(skippedExisting.length > 0 ? { skippedExisting } : {}),
                  ...(skippedRetired.length > 0 ? { skippedRetired } : {}),
                  ...(unattachedDraftMatches.length > 0
                    ? { unattachedDraftMatches: unattachedDraftMatches.sort() }
                    : {}),
                  previewDriftWarnings,
                };
              }),
              sourceSyncLockTimeoutMs,
            );
          });

          const isolatedEffect = (
            deadlineMs !== undefined
              ? singleEffect.pipe(
                  Effect.timeoutOption(Duration.millis(Math.max(500, deadlineMs - checkNowMs))),
                  Effect.map(
                    (opt): UpstreamSourceCheckItem =>
                      Option.isSome(opt)
                        ? opt.value
                        : makeSourceCheckFailureOrOffProfileSkip(
                            src,
                            `Source timed out before batch deadline (${args.timeoutSec}s).`,
                            true,
                            true,
                          ),
                  ),
                )
              : singleEffect
          ).pipe(
            Effect.catch(
              (err): Effect.Effect<UpstreamSourceCheckItem, AuthError | ConflictError> => {
                if (err._tag === "AuthError" && err.provider === "notion") {
                  return Effect.fail(err);
                }
                if (err._tag === "ConflictError" && err.kind === "production_guard") {
                  return Effect.fail(err);
                }
                const isRetryable =
                  err._tag === "NotionApiError"
                    ? Boolean(err.retryable)
                    : err._tag === "UpstreamError"
                      ? !/not found in|unexpected commit sha|http 404/i.test(err.message)
                      : false;
                return Effect.succeed(
                  makeSourceCheckFailureOrOffProfileSkip(
                    src,
                    err.message,
                    isRetryable,
                    isUnreachableOrAuthSourceError(err),
                  ),
                );
              },
            ),
          );

          const item = yield* isolatedEffect;
          sourcesOut.push(item);
          driftWarningsCount += item.previewDriftWarnings.length;

          switch (item.status) {
            case "up_to_date":
              checked++;
              upToDate++;
              break;
            case "update_available":
              checked++;
              updateAvailable++;
              break;
            case "applied":
              checked++;
              updateAvailable++;
              applied++;
              processedUpdates++;
              break;
            case "dry_run":
              checked++;
              updateAvailable++;
              processedUpdates++;
              break;
            case "skipped_limit":
              checked++;
              updateAvailable++;
              skippedLimit++;
              break;
            case "skipped_unreachable_off_profile_source":
              skippedUnreachableOffProfile++;
              break;
            case "failed":
              failed++;
              if (item.retryable) retryableFailures++;
              break;
          }
          syncProgressCounters();
        }
        syncProgressCounters();

        if (candidateLocalUpstreams.length > 0) {
          const localItems = yield* reconcileLocalUpstreamsCommand({
            libraryId,
            libState,
            candidates: candidateLocalUpstreams,
            apply: args.apply,
            ...(args.dryRun !== undefined ? { dryRun: args.dryRun } : {}),
            ...(args.maxSources !== undefined ? { maxSources: args.maxSources } : {}),
            initialProcessedUpdates: processedUpdates,
            ...(deadlineMs !== undefined ? { deadlineMs } : {}),
            ...(args.timeoutSec !== undefined ? { timeoutSec: args.timeoutSec } : {}),
            deferSync: true,
            rywCollector: {
              skillIds: rywSkillIds,
              fileIds: rywFileIds,
              archivedFileIds: rywArchivedFileIds,
            },
          });
          for (const item of localItems) {
            sourcesOut.push(item);
            driftWarningsCount += item.previewDriftWarnings.length;
            switch (item.status) {
              case "up_to_date":
                checked++;
                upToDate++;
                break;
              case "update_available":
                checked++;
                updateAvailable++;
                break;
              case "applied":
                checked++;
                updateAvailable++;
                applied++;
                processedUpdates++;
                break;
              case "dry_run":
                checked++;
                updateAvailable++;
                processedUpdates++;
                break;
              case "skipped_limit":
                checked++;
                updateAvailable++;
                skippedLimit++;
                break;
              case "skipped_deadline":
                skippedDeadline++;
                retryableFailures++;
                break;
              case "failed":
                failed++;
                if (item.retryable) retryableFailures++;
                break;
            }
          }
        }

        syncProgressCounters();
        const hasRywMutations =
          rywSourceIds.length > 0 ||
          rywSkillIds.length > 0 ||
          rywFileIds.length > 0 ||
          rywArchivedFileIds.length > 0;
        if (!args.dryRun && (applied > 0 || hasRywMutations || args.syncLocal)) {
          const preSyncMs = yield* Clock.currentTimeMillis;
          const remainingSyncLockMs =
            deadlineMs !== undefined ? Math.max(0, deadlineMs - preSyncMs) : undefined;
          localSync = yield* syncCommand({
            libraryId,
            full: Boolean(args.fullSync),
            dedupeWindowMs: 0,
            ...(remainingSyncLockMs !== undefined ? { lockTimeoutMs: remainingSyncLockMs } : {}),
            ...(rywSourceIds.length > 0 ||
            rywSkillIds.length > 0 ||
            rywFileIds.length > 0 ||
            rywArchivedFileIds.length > 0
              ? {
                  readYourWrites: {
                    sourceIds: rywSourceIds,
                    skillIds: rywSkillIds,
                    fileIds: rywFileIds,
                    archivedFileIds: rywArchivedFileIds,
                  },
                }
              : {}),
          });
        } else if (args.dryRun && args.syncLocal) {
          localSync = yield* syncCommand({
            libraryId,
            full: Boolean(args.fullSync),
            dryRun: true,
            dedupeWindowMs: 0,
          });
        } else if (!args.dryRun) {
          const sweepMs = yield* Clock.currentTimeMillis;
          const activeRepoCommits = Object.values(libState.sources)
            .filter((s) => s.enabled && Boolean(s.repoUrl.trim()) && Boolean(s.pinnedCommit.trim()))
            .flatMap((s) => expandActiveRepoCommitVariants(s.repoUrl, s.pinnedCommit));
          yield* Effect.promise(() =>
            pruneExpiredRepoTrees({
              reposRoot: store.paths.reposRoot,
              activeRepoCommits,
              nowMs: sweepMs,
              repoTreeGraceMs: 3_600_000,
            }).catch(() => []),
          );
        }
      });

      if (anyGitSourceLikelyMutates) {
        const preStage2Ms = yield* Clock.currentTimeMillis;
        const batchSyncLockTimeoutMs =
          deadlineMs !== undefined
            ? Math.max(0, deadlineMs - preStage2Ms)
            : Math.max(120_000, Math.round((args.timeoutSec ?? 600) * 1000));
        yield* store.withLibrarySyncLock(libraryId, runStage2AndLocalSync, batchSyncLockTimeoutMs);
      } else {
        yield* runStage2AndLocalSync;
      }

      let addedSkillsCount = 0;
      let updatedSkillsCount = 0;
      let retiredSkillsCount = 0;
      let relocatedSkillsCount = 0;
      let protectedSkillsCount = 0;
      let skippedExistingCount = 0;
      let skippedRetiredCount = 0;
      for (const sItem of sourcesOut) {
        addedSkillsCount += sItem.addedSkills?.length ?? 0;
        updatedSkillsCount += sItem.updatedSkills.length;
        retiredSkillsCount += sItem.retiredSkills?.length ?? 0;
        relocatedSkillsCount += sItem.relocatedSkills?.length ?? 0;
        protectedSkillsCount += sItem.protectedSkills?.length ?? 0;
        skippedExistingCount += sItem.skippedExisting?.length ?? 0;
        skippedRetiredCount += sItem.skippedRetired?.length ?? 0;
      }

      const finishedMs = yield* Clock.currentTimeMillis;
      const permanentFailures = failed - retryableFailures;
      const recommendedExitCode: 0 | 2 | 3 | 75 =
        permanentFailures > 0
          ? 2
          : retryableFailures > 0 || skippedDeadline > 0
            ? 75
            : args.strictDrift && driftWarningsCount > 0
              ? 3
              : 0;

      const report: UpstreamBatchReport = {
        libraryId,
        mode: !args.apply ? "check" : args.dryRun ? "dry-run" : "apply",
        ...(includeManual ? { includeManual: true } : {}),
        startedAt,
        finishedAt: new Date(finishedMs).toISOString(),
        durationMs: Math.max(0, finishedMs - startedMs),
        totalCandidates: candidateSources.length + candidateLocalUpstreams.length,
        skippedPinned: skippedPinnedSources.length,
        skippedPinnedSources,
        checked,
        upToDate,
        updateAvailable,
        applied,
        skippedLimit,
        skippedDeadline,
        skippedUnreachableLocal,
        skippedUnreachableOffProfile,
        addedSkillsCount,
        updatedSkillsCount,
        retiredSkillsCount,
        relocatedSkillsCount,
        protectedSkillsCount,
        skippedExistingCount,
        skippedRetiredCount,
        driftWarningsCount,
        failed,
        retryableFailures,
        recommendedExitCode,
        sources: sourcesOut,
        ...(localSync ? { localSync } : {}),
      };

      if (args.reportFile) {
        const outPath = resolveHomePath(args.reportFile);
        yield* Effect.tryPromise({
          try: () => atomicWriteJson(outPath, report),
          catch: (e) =>
            new StoreError({
              path: outPath,
              message: `Failed writing upstream report to ${outPath}: ${String(e)}`,
            }),
        });
        wroteReportFile = true;
      }

      return report;
    });

    const executeWithOptionalLock =
      args.apply && !args.dryRun
        ? Effect.gen(function* () {
            const { libraryId } = yield* loadResolvedLibrary(args.libraryId);
            progressState.libraryId = libraryId;
            const preLockMs = yield* Clock.currentTimeMillis;
            const lockTimeoutMs =
              deadlineMs !== undefined
                ? Math.max(0, deadlineMs - preLockMs)
                : Math.max(120_000, Math.round((args.timeoutSec ?? 600) * 1000));
            return yield* store.withExclusiveLock(
              `upstream-${libShortHash(libraryId)}`,
              runCore,
              lockTimeoutMs,
            );
          })
        : runCore;

    return yield* executeWithOptionalLock.pipe(
      Effect.tapError((err) =>
        args.reportFile && !wroteReportFile
          ? Effect.gen(function* () {
              const errMs = yield* Clock.currentTimeMillis;
              const exitCode = classifyErrorExitCode(err);
              const errMsg =
                err && typeof err === "object" && "message" in err
                  ? String((err as { readonly message: unknown }).message)
                  : String(err);
              let addedSkillsCount = 0;
              let updatedSkillsCount = 0;
              let retiredSkillsCount = 0;
              let relocatedSkillsCount = 0;
              let protectedSkillsCount = 0;
              let skippedExistingCount = 0;
              let skippedRetiredCount = 0;
              for (const sItem of progressState.sourcesOut) {
                addedSkillsCount += sItem.addedSkills?.length ?? 0;
                updatedSkillsCount += sItem.updatedSkills.length;
                retiredSkillsCount += sItem.retiredSkills?.length ?? 0;
                relocatedSkillsCount += sItem.relocatedSkills?.length ?? 0;
                protectedSkillsCount += sItem.protectedSkills?.length ?? 0;
                skippedExistingCount += sItem.skippedExisting?.length ?? 0;
                skippedRetiredCount += sItem.skippedRetired?.length ?? 0;
              }
              const fallbackReport: UpstreamBatchReport = {
                libraryId: progressState.libraryId || args.libraryId || "unknown",
                mode: !args.apply ? "check" : args.dryRun ? "dry-run" : "apply",
                ...(args.includeManual ? { includeManual: true } : {}),
                startedAt,
                finishedAt: new Date(errMs).toISOString(),
                durationMs: Math.max(0, errMs - startedMs),
                totalCandidates: progressState.totalCandidates,
                skippedPinned: progressState.skippedPinnedSources.length,
                skippedPinnedSources: progressState.skippedPinnedSources,
                checked: progressState.checked,
                upToDate: progressState.upToDate,
                updateAvailable: progressState.updateAvailable,
                applied: progressState.applied,
                skippedLimit: progressState.skippedLimit,
                skippedDeadline: progressState.skippedDeadline,
                skippedUnreachableLocal: progressState.skippedUnreachableLocal,
                skippedUnreachableOffProfile: progressState.skippedUnreachableOffProfile,
                addedSkillsCount,
                updatedSkillsCount,
                retiredSkillsCount,
                relocatedSkillsCount,
                protectedSkillsCount,
                skippedExistingCount,
                skippedRetiredCount,
                driftWarningsCount: progressState.driftWarningsCount,
                failed: Math.max(progressState.failed, 1),
                retryableFailures:
                  exitCode === 75
                    ? Math.max(progressState.retryableFailures, 1)
                    : progressState.retryableFailures,
                recommendedExitCode: exitCode,
                error: errMsg,
                sources: progressState.sourcesOut,
              };
              const outPath = resolveHomePath(args.reportFile!);
              yield* Effect.promise(() =>
                atomicWriteJson(outPath, fallbackReport).catch(() => undefined),
              );
              wroteReportFile = true;
            })
          : Effect.void,
      ),
    );
  });
}
