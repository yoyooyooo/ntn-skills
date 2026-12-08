import { spawn } from "node:child_process";
import * as fsp from "node:fs/promises";
import * as nodePath from "node:path";
import { Schema } from "effect";
import {
  type CatalogEntry,
  type ConfigFile,
  type ExportMode,
  type ExportTarget,
  type LibrarySnapshotState,
  type ManagedCopyMarker,
  type SkillBundles,
  type SkillRecord,
  type SourceRecord,
  type WorkMeta,
  WorkMetaSchema,
  getConfiguredLocalUpstreams,
} from "../domain/models.ts";
import {
  EXTERNAL_SKILLS_MARKER_FILE_RE,
  applyAuthoritativeFrontmatter,
  extractExternalManagedSkillComment,
  filterCatalogSkills,
  filterEffectiveSkills,
  matchesAnySimpleGlob,
  normalizeSkillSlug,
  normalizeUuid,
  parseExportDirSpec,
  parseSkillFrontmatter,
  resolveCanonicalSkillName,
  resolveEntrySourceInfo,
  resolveExportSelection,
  sha256Hex,
  validateLocalPatchSyntax,
} from "../domain/policy.ts";
import { scanLocalSkillDirectory } from "../edit/skill-dir-scan.ts";
import { prepareSkillMarkdownForNotionBody } from "../notion/markdown-blocks.ts";
import { currentHomeDir, resolveHomePath } from "../store/store.ts";
import { parseGitHubRepo } from "../upstream/upstream.ts";

export const STANDARD_HOST_SKILL_DIRS: ReadonlyArray<string> = [
  "~/.codex/skills",
  "~/.pi/agent/skills",
  "~/.omp/agent/skills",
  "~/.agents/skills",
  "~/.claude/skills",
];

const OS_JUNK_ENTRY_NAMES: ReadonlySet<string> = new Set([".DS_Store", "Thumbs.db", "desktop.ini"]);

export interface ExternalManagedFingerprint {
  readonly detected: boolean;
  readonly kind: "managed_comment" | "marker_file" | "app_bundle_symlink" | null;
  readonly manager?: string;
  readonly detail?: string;
}

async function readFirstBytesUtf8(filePath: string, maxBytes = 2048): Promise<string | null> {
  let fh: fsp.FileHandle | null = null;
  try {
    fh = await fsp.open(filePath, "r");
    const st = await fh.stat();
    if (!st.isFile()) return null;
    const cap = Math.min(maxBytes, Math.max(0, st.size));
    if (cap === 0) return "";
    const buf = Buffer.alloc(cap);
    const { bytesRead } = await fh.read(buf, 0, cap, 0);
    return buf.subarray(0, bytesRead).toString("utf8");
  } catch {
    return null;
  } finally {
    await fh?.close().catch(() => undefined);
  }
}

function extractAppBundleManagerFromPath(
  targetPath: string,
  homeVariants: ReadonlyArray<string>,
): string | null {
  const normalized = targetPath.replace(/\\/g, "/");
  if (!normalized) return null;
  const prefixes = [
    "/Applications/",
    "/System/Applications/",
    ...homeVariants.map((h) => `${h.replace(/\\/g, "/").replace(/\/+$/, "")}/Applications/`),
  ];
  for (const pref of prefixes) {
    if (!normalized.startsWith(pref)) continue;
    const rest = normalized.slice(pref.length);
    const firstSeg = rest.split("/")[0] ?? "";
    if (/\.app$/i.test(firstSeg)) {
      const base = firstSeg.slice(0, -4);
      return normalizeSkillSlug(base) || base.toLowerCase() || "app-bundle";
    }
  }
  const bundleMatch = normalized.match(/(?:^|\/)([^/]+)\.app\/Contents(?:\/|$)/i);
  if (bundleMatch?.[1]) {
    return normalizeSkillSlug(bundleMatch[1]) || bundleMatch[1].toLowerCase() || "app-bundle";
  }
  return null;
}

/**
 * Read-only universal external skill manager detector:
 * 1) SKILL.md first 2KB containing `<!-- <tool>-managed-skill ... -->`
 * 2) Directory containing `.*-skills.marker` or `.sync-manifest.json`
 * 3) Symlink whose target / realpath resolves inside `/Applications/*.app/...` or `~/Applications/*.app/...`
 */
export async function detectExternalManagedFingerprint(
  entryPath: string,
  opts?: { readonly homeDir?: string },
): Promise<ExternalManagedFingerprint> {
  const lst = await fsp.lstat(entryPath).catch(() => null);
  if (!lst) return { detected: false, kind: null };

  if (lst.isSymbolicLink()) {
    const baseHome = nodePath.resolve(opts?.homeDir ?? currentHomeDir());
    const realHome = await fsp.realpath(baseHome).catch(() => baseHome);
    const homeVariants = Array.from(new Set([baseHome, realHome]));
    const rawLink = await fsp.readlink(entryPath).catch(() => "");
    const resolvedLink = rawLink ? nodePath.resolve(nodePath.dirname(entryPath), rawLink) : "";
    const realTarget = await fsp.realpath(entryPath).catch(() => "");
    const appManager =
      (realTarget ? extractAppBundleManagerFromPath(realTarget, homeVariants) : null) ??
      (resolvedLink ? extractAppBundleManagerFromPath(resolvedLink, homeVariants) : null);
    if (appManager) {
      return {
        detected: true,
        kind: "app_bundle_symlink",
        manager: appManager,
        detail: realTarget || resolvedLink || rawLink,
      };
    }
  }

  const targetStat = lst.isSymbolicLink() ? await fsp.stat(entryPath).catch(() => null) : lst;
  if (!targetStat?.isDirectory()) {
    return { detected: false, kind: null };
  }

  const head2k = await readFirstBytesUtf8(nodePath.join(entryPath, "SKILL.md"), 2048);
  if (head2k !== null) {
    const commentHit = extractExternalManagedSkillComment(head2k);
    if (commentHit) {
      return {
        detected: true,
        kind: "managed_comment",
        manager: commentHit.manager,
        detail: commentHit.matchedComment,
      };
    }
  }

  const dirNames = await fsp.readdir(entryPath).catch(() => null);
  if (dirNames) {
    if (dirNames.includes(".sync-manifest.json")) {
      return {
        detected: true,
        kind: "marker_file",
        manager: "sync-manifest",
        detail: ".sync-manifest.json",
      };
    }
    const markerName = [...dirNames].sort().find((n) => EXTERNAL_SKILLS_MARKER_FILE_RE.test(n));
    if (markerName) {
      const m = markerName.match(EXTERNAL_SKILLS_MARKER_FILE_RE);
      return {
        detected: true,
        kind: "marker_file",
        manager: m?.[1]?.trim().toLowerCase() || "external",
        detail: markerName,
      };
    }
  }

  return { detected: false, kind: null };
}

export interface ResolvedBypassHostAuditDir {
  readonly dir: string;
  readonly resolvedDir: string;
  readonly autoDiscovered: boolean;
  readonly exists: boolean;
}

export async function resolveBypassHostAuditDirs(args: {
  readonly configuredExportDirs: ReadonlyArray<string>;
  readonly extraAuditDirs?: ReadonlyArray<string>;
  readonly autoAuditHostDirs?: boolean;
}): Promise<ReadonlyArray<ResolvedBypassHostAuditDir>> {
  const seenCanon = new Set<string>();
  for (const rawExp of args.configuredExportDirs) {
    const parsed = parseExportDirSpec(rawExp);
    const abs = resolveHomePath(parsed.dir);
    const real = await fsp.realpath(abs).catch(() => abs);
    seenCanon.add(abs);
    seenCanon.add(real);
  }

  const out: ResolvedBypassHostAuditDir[] = [];
  for (const rawExtra of args.extraAuditDirs ?? []) {
    const trimmed = rawExtra.trim();
    if (!trimmed) continue;
    const parsed = parseExportDirSpec(trimmed);
    const abs = resolveHomePath(parsed.dir);
    const real = await fsp.realpath(abs).catch(() => abs);
    if (seenCanon.has(abs) || seenCanon.has(real)) continue;
    seenCanon.add(abs);
    seenCanon.add(real);
    const exists = await fsp
      .stat(abs)
      .then((s) => s.isDirectory())
      .catch(() => false);
    out.push({ dir: trimmed, resolvedDir: abs, autoDiscovered: false, exists });
  }

  if (args.autoAuditHostDirs !== false) {
    for (const stdDir of STANDARD_HOST_SKILL_DIRS) {
      const abs = resolveHomePath(stdDir);
      if (seenCanon.has(abs)) continue;
      const st = await fsp.stat(abs).catch(() => null);
      if (!st?.isDirectory()) continue;
      const real = await fsp.realpath(abs).catch(() => abs);
      if (seenCanon.has(real)) continue;
      seenCanon.add(abs);
      seenCanon.add(real);
      out.push({ dir: stdDir, resolvedDir: abs, autoDiscovered: true, exists: true });
    }
  }

  return out;
}

export interface ScheduledSyncLastReport {
  readonly job: "sync" | "sync-full";
  readonly libraryId: string | null;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly durationMs: number;
  readonly ok: boolean;
  readonly exitCode: 0 | 1 | 2 | 3 | 75;
  readonly coalesced?: boolean;
  readonly full?: boolean;
  readonly catalogCount?: number;
  readonly materializedCount?: number;
  readonly exportedCount?: number;
  readonly prunedCount?: number;
  readonly cleanedWorkdirs?: number;
  readonly skippedDirtyWorkdirs?: number;
  readonly warningsCount: number;
  readonly warnings: ReadonlyArray<string>;
  readonly summary: string;
  readonly error?: string;
}

export interface ScheduledUpstreamSummaryReport {
  readonly finishedAt: string;
  readonly mode?: string;
  readonly checked: number;
  readonly upToDate?: number;
  readonly applied: number;
  readonly failed: number;
  readonly driftWarningsCount?: number;
  readonly recommendedExitCode: number;
  readonly error?: string;
}

export type OpenWorkdirStatus = "clean" | "dirty" | "drifted" | "dirty_and_drifted";

export interface OpenWorkdirAuditItem {
  readonly workdir: string;
  readonly skillId: string;
  readonly skillName: string;
  readonly qualifiedName: string;
  readonly createdAt: string;
  readonly ageDays: number;
  readonly status: OpenWorkdirStatus;
  readonly isClean: boolean;
  readonly isDirty: boolean;
  readonly isDrifted: boolean;
  readonly changedFilesCount: number;
  readonly changedPaths: ReadonlyArray<string>;
  readonly descriptionChanged: boolean;
  readonly driftReasons: ReadonlyArray<string>;
}

export interface OpenWorkdirsAuditSummary {
  readonly total: number;
  readonly clean: number;
  readonly dirty: number;
  readonly drifted: number;
  readonly items: ReadonlyArray<OpenWorkdirAuditItem>;
}

export interface ExportBrokenLinkItem {
  readonly exportDir: string;
  readonly isExtraAuditRoot?: boolean;
  readonly name: string;
  readonly path: string;
  readonly linkTarget: string;
  readonly managedStoreLink: boolean;
}

export type ExportCollisionClass = "same_origin_unpacked" | "foreign_occupant";

export interface ExportCollidingItem {
  readonly exportDir: string;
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
}

export interface ExportShadowingItem {
  readonly exportDir: string;
  readonly isExtraAuditRoot?: boolean;
  readonly name: string;
  readonly path: string;
  readonly frontmatterName: string;
  readonly effectiveSkillName: string;
  readonly shadowedCandidates: ReadonlyArray<string>;
  readonly qualifiedName: string;
  readonly kind: "plain_dir" | "external_symlink";
  readonly linkTarget?: string;
  readonly externalFingerprint?: ExternalManagedFingerprint;
  readonly remediation: string;
  readonly warningMessage: string;
}

export interface ExportExternalManagedItem {
  readonly exportDir: string;
  readonly isExtraAuditRoot?: boolean;
  readonly name: string;
  readonly path: string;
  readonly kind: "plain_dir" | "external_symlink";
  readonly fingerprint: ExternalManagedFingerprint;
}

export interface ExportIgnoredEntryItem {
  readonly exportDir: string;
  readonly isExtraAuditRoot?: boolean;
  readonly name: string;
  readonly path: string;
  readonly reason: "dot_hidden" | "configured_ignore";
}

export interface ExportUnmanagedNewDirItem {
  readonly exportDir: string;
  readonly name: string;
  readonly path: string;
  readonly hasSkillMd: boolean;
}

export interface ExportDirtyManagedCopyItem {
  readonly exportDir: string;
  readonly isExtraAuditRoot?: boolean;
  readonly name: string;
  readonly path: string;
  readonly qualifiedName: string;
  readonly dirtyDetails: ReadonlyArray<string>;
  readonly rescueCommand: string;
}

export interface ExportRootAuditTargetReport {
  readonly dir: string;
  readonly resolvedDir: string;
  readonly mode: ExportMode;
  readonly writable?: boolean;
  readonly isExtraAuditRoot?: boolean;
  readonly autoDiscovered?: boolean;
  readonly exists: boolean;
  readonly healthyManagedCount: number;
  readonly brokenManagedLinks: ReadonlyArray<ExportBrokenLinkItem>;
  readonly externalDanglingLinks: ReadonlyArray<ExportBrokenLinkItem>;
  readonly externalAliveLinks: ReadonlyArray<{
    readonly name: string;
    readonly path: string;
    readonly linkTarget: string;
  }>;
  readonly collidingDirs: ReadonlyArray<ExportCollidingItem>;
  readonly slotCollisions: ReadonlyArray<ExportCollidingItem>;
  readonly shadowingDirs: ReadonlyArray<ExportShadowingItem>;
  readonly externalManagedDirs: ReadonlyArray<ExportExternalManagedItem>;
  readonly ignoredEntries: ReadonlyArray<ExportIgnoredEntryItem>;
  readonly unmanagedNewDirs: ReadonlyArray<ExportUnmanagedNewDirItem>;
  readonly dirtyManagedCopies: ReadonlyArray<ExportDirtyManagedCopyItem>;
  readonly foreignFiles: ReadonlyArray<{ readonly name: string; readonly path: string }>;
}

export interface ExportRootsAuditCounts {
  readonly healthyManaged: number;
  readonly brokenManagedLinks: number;
  readonly externalDanglingLinks: number;
  readonly dirtyManagedCopies: number;
  readonly slotCollisions: number;
  readonly sameOriginUnpacked: number;
  readonly foreignOccupants: number;
  readonly shadowingDirs: number;
  readonly externalManagedDirs: number;
  readonly ignoredEntries: number;
  readonly unmanagedNewDirs: number;
  readonly totalCollisionsAndModified: number;
}

export interface ExportRootsAuditSummary {
  readonly targets: ReadonlyArray<ExportRootAuditTargetReport>;
  readonly extraTargets: ReadonlyArray<ExportRootAuditTargetReport>;
  readonly brokenManagedLinks: ReadonlyArray<ExportBrokenLinkItem>;
  readonly externalDanglingLinks: ReadonlyArray<ExportBrokenLinkItem>;
  readonly collidingDirs: ReadonlyArray<ExportCollidingItem>;
  readonly slotCollisions: ReadonlyArray<ExportCollidingItem>;
  readonly shadowingDirs: ReadonlyArray<ExportShadowingItem>;
  readonly externalManagedDirs: ReadonlyArray<ExportExternalManagedItem>;
  readonly ignoredEntries: ReadonlyArray<ExportIgnoredEntryItem>;
  readonly unmanagedNewDirs: ReadonlyArray<ExportUnmanagedNewDirItem>;
  readonly dirtyManagedCopies: ReadonlyArray<ExportDirtyManagedCopyItem>;
  readonly counts: ExportRootsAuditCounts;
  readonly radarCounts: ExportRootsAuditCounts;
}

export interface LocalUpstreamHealthItem {
  readonly dir: string;
  readonly resolvedDir: string;
  readonly kind: "git_repo" | "skill_dir";
  readonly readonly?: boolean;
  readonly configuredSource?: string;
  readonly configuredTo?: string;
  readonly matchedSourceId: string | null;
  readonly matchedSourceName: string | null;
  readonly exists: boolean;
  readonly healthy: boolean;
  readonly branch: string | null;
  readonly headSha: string | null;
  readonly pinnedCommit: string | null;
  readonly dirtyWorktree: boolean;
  readonly dirtyFilesCount: number;
  readonly dirtySample: ReadonlyArray<string>;
  readonly unpushedCommits: number | null;
  readonly headDriftedFromPinned: boolean;
  readonly issues: ReadonlyArray<string>;
}

export interface ManagedCopyQuickInspection {
  readonly isManaged: boolean;
  readonly marker: ManagedCopyMarker | null;
  readonly dirty: boolean;
  readonly dirtyDetails: ReadonlyArray<string>;
}

function formatSkillRecordQualified(
  sk: SkillRecord,
  sources: Readonly<Record<string, SourceRecord>>,
  hasDuplicateSlug: boolean,
): string {
  if (sk.originSourceId) {
    const src = sources[sk.originSourceId];
    const slug = resolveEntrySourceInfo(
      {
        originSourceId: sk.originSourceId,
        originSourceName: src?.name ?? null,
        originSourceSlug: null,
        originRepoUrl: src?.repoUrl ?? null,
      },
      sources,
    ).sourceSlug;
    if (slug) return `${slug}/${sk.name}`;
  }
  return hasDuplicateSlug ? `native/${sk.name}` : sk.name;
}

async function computeOfflineWorkdirDiffSummary(
  workdir: string,
  meta: WorkMeta,
): Promise<{
  readonly isDirty: boolean;
  readonly changedPaths: string[];
  readonly descriptionChanged: boolean;
}> {
  try {
    const scanned = await scanLocalSkillDirectory(workdir);
    const currentFiles = scanned.files;
    const changedPaths: string[] = [];
    let descriptionChanged = false;
    const mainFile = currentFiles.get("SKILL.md");
    if (!mainFile) {
      return { isDirty: true, changedPaths: ["SKILL.md"], descriptionChanged: false };
    }
    const mainText = new TextDecoder().decode(mainFile.bytes);
    const parsedFm = parseSkillFrontmatter(mainText);
    if (parsedFm.description !== undefined && parsedFm.description !== meta.baseDescription) {
      descriptionChanged = true;
    }
    const curMainSha = sha256Hex(mainFile.bytes);
    let mainContentChanged = curMainSha !== meta.baseMainSha256;
    if (
      mainContentChanged &&
      descriptionChanged &&
      meta.originSourceId !== null &&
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
      changedPaths.push("SKILL.md");
    }
    const allSubPaths = new Set<string>([...Object.keys(meta.baseFiles), ...currentFiles.keys()]);
    allSubPaths.delete("SKILL.md");
    for (const relPath of [...allSubPaths].sort()) {
      const base = meta.baseFiles[relPath];
      const cur = currentFiles.get(relPath);
      if (!base && cur) {
        changedPaths.push(relPath);
      } else if (base && !cur) {
        changedPaths.push(relPath);
      } else if (base && cur) {
        if (sha256Hex(cur.bytes) !== base.sha256 || cur.executable !== base.executable) {
          changedPaths.push(relPath);
        }
      }
    }
    for (const bf of scanned.blockedFiles) {
      const label = `${bf.path} (blocked: ${bf.reason})`;
      if (!changedPaths.includes(label)) {
        changedPaths.push(label);
      }
    }
    return {
      isDirty: changedPaths.length > 0 || descriptionChanged || scanned.blockedFiles.length > 0,
      changedPaths,
      descriptionChanged,
    };
  } catch {
    return { isDirty: true, changedPaths: ["(unreadable)"], descriptionChanged: false };
  }
}

export async function auditOpenWorkdirsOffline(args: {
  readonly workRoot: string;
  readonly libraryId: string;
  readonly libState: LibrarySnapshotState | null | undefined;
  readonly nowMs?: number;
}): Promise<OpenWorkdirsAuditSummary> {
  const nowMs = args.nowMs ?? Date.now();
  const sources = args.libState?.sources ?? {};
  const activeSkills = args.libState
    ? filterEffectiveSkills(Object.values(args.libState.skills), new Map(Object.entries(sources)))
    : [];
  const slugCounts = new Map<string, number>();
  for (const sk of activeSkills) {
    const slug = normalizeSkillSlug(sk.name) || sk.name.toLowerCase();
    slugCounts.set(slug, (slugCounts.get(slug) ?? 0) + 1);
  }

  const entries = (await fsp.readdir(args.workRoot).catch(() => [] as string[])).sort();
  const items: OpenWorkdirAuditItem[] = [];
  for (const d of entries) {
    if (d.startsWith(".")) continue;
    const full = nodePath.join(args.workRoot, d);
    let meta: WorkMeta;
    try {
      const raw = await fsp.readFile(nodePath.join(full, ".ntn-skill.json"), "utf8");
      meta = Schema.decodeUnknownSync(WorkMetaSchema)(JSON.parse(raw));
    } catch {
      continue;
    }
    if (meta.libraryId && normalizeUuid(meta.libraryId) !== args.libraryId) {
      continue;
    }

    const diff = await computeOfflineWorkdirDiffSummary(full, meta);
    const driftReasons: string[] = [];
    if (args.libState) {
      const catSkill = args.libState.skills[meta.skillId];
      if (!catSkill) {
        driftReasons.push("skill page missing from local catalog snapshot");
      } else {
        if (!catSkill.enabled) {
          driftReasons.push("skill is retired/disabled in catalog");
        }
        if (catSkill.revision !== meta.baseRevision) {
          driftReasons.push(
            `catalog revision changed (${meta.baseRevision} -> ${catSkill.revision})`,
          );
        }
        if (catSkill.description !== meta.baseDescription) {
          driftReasons.push("catalog description changed since edit baseline");
        }
        const cachedMain = args.libState.mainHashCache[meta.skillId];
        if (
          cachedMain?.rawBodySha256 &&
          cachedMain.rawBodySha256 !== meta.baseRemoteRawMainSha256
        ) {
          driftReasons.push("cached Notion SKILL.md body hash advanced");
        }
        if (catSkill.originSourceId) {
          const src = sources[catSkill.originSourceId];
          if (
            src?.pinnedCommit &&
            meta.originPinnedCommit &&
            src.pinnedCommit !== meta.originPinnedCommit
          ) {
            driftReasons.push(
              `upstream pinnedCommit advanced (${meta.originPinnedCommit.slice(0, 8)} -> ${src.pinnedCommit.slice(0, 8)})`,
            );
          }
        }
      }
    }

    const isDirty = diff.isDirty;
    const isDrifted = driftReasons.length > 0;
    const status: OpenWorkdirStatus =
      isDirty && isDrifted
        ? "dirty_and_drifted"
        : isDirty
          ? "dirty"
          : isDrifted
            ? "drifted"
            : "clean";
    const createdMs = Date.parse(meta.createdAt);
    const ageDays = Number.isNaN(createdMs)
      ? 0
      : Math.max(0, Math.floor(((nowMs - createdMs) / 86_400_000) * 10) / 10);

    const slugKey = normalizeSkillSlug(meta.skillName) || meta.skillName.toLowerCase();
    const srcSlug = resolveEntrySourceInfo(
      {
        originSourceId: meta.originSourceId,
        originRepoUrl: meta.originRepoUrl,
      },
      sources,
    ).sourceSlug;
    const qualifiedName = srcSlug
      ? `${srcSlug}/${meta.skillName}`
      : (slugCounts.get(slugKey) ?? 0) > 1
        ? `native/${meta.skillName}`
        : meta.skillName;

    const changedFilesCount =
      diff.changedPaths.length +
      (diff.descriptionChanged && !diff.changedPaths.includes("SKILL.md") ? 1 : 0);

    items.push({
      workdir: full,
      skillId: meta.skillId,
      skillName: meta.skillName,
      qualifiedName,
      createdAt: meta.createdAt,
      ageDays,
      status,
      isClean: !isDirty && !isDrifted,
      isDirty,
      isDrifted,
      changedFilesCount,
      changedPaths: diff.changedPaths,
      descriptionChanged: diff.descriptionChanged,
      driftReasons,
    });
  }

  return {
    total: items.length,
    clean: items.filter((i) => i.isClean).length,
    dirty: items.filter((i) => i.isDirty).length,
    drifted: items.filter((i) => i.isDrifted).length,
    items,
  };
}

export async function discoverInstalledBundledSlugs(
  storeRoot: string,
): Promise<ReadonlySet<string>> {
  const bundledRoot = nodePath.join(nodePath.resolve(storeRoot), "_bundled");
  const names = await fsp.readdir(bundledRoot).catch(() => [] as string[]);
  const installed = new Set<string>();
  for (const name of names) {
    if (name.startsWith(".")) continue;
    const skillRoot = nodePath.join(bundledRoot, name);
    const revs = await fsp.readdir(skillRoot).catch(() => [] as string[]);
    let hasValidRev = false;
    for (const rev of revs) {
      if (rev.startsWith(".")) continue;
      const mdSt = await fsp.stat(nodePath.join(skillRoot, rev, "SKILL.md")).catch(() => null);
      if (mdSt?.isFile()) {
        hasValidRev = true;
        break;
      }
    }
    if (hasValidRev) {
      const slug = normalizeSkillSlug(name) || name.toLowerCase();
      if (slug) installed.add(slug);
    }
  }
  return installed;
}

export async function auditExportRootsOffline(args: {
  readonly exports: ReadonlyArray<ExportTarget>;
  readonly storeRoot: string;
  readonly sources: Readonly<Record<string, SourceRecord>>;
  readonly skills: Readonly<Record<string, SkillRecord>>;
  readonly inspectManagedCopy: (dirPath: string) => Promise<ManagedCopyQuickInspection>;
  readonly hostProfiles?: ReadonlyArray<string>;
  readonly includeAllProfiles?: boolean;
  readonly bundles?: SkillBundles;
  readonly targetBundlesByDir?: ReadonlyMap<string, SkillBundles>;
  readonly exportIgnore?: ReadonlyArray<string>;
  readonly extraAuditDirs?: ReadonlyArray<string>;
  readonly autoAuditHostDirs?: boolean;
}): Promise<ExportRootsAuditSummary> {
  const realStoreRoot = await fsp
    .realpath(args.storeRoot)
    .catch(() => nodePath.resolve(args.storeRoot));
  const storePrefixes = Array.from(
    new Set([
      `${nodePath.resolve(args.storeRoot)}${nodePath.sep}`,
      `${realStoreRoot}${nodePath.sep}`,
    ]),
  );
  const installedBundledSlugs = await discoverInstalledBundledSlugs(args.storeRoot);

  const sourcesById = new Map(Object.entries(args.sources));
  const effectiveSkills = filterEffectiveSkills(Object.values(args.skills), sourcesById);
  const hostCatalogSkills = args.includeAllProfiles
    ? effectiveSkills
    : args.hostProfiles && args.hostProfiles.length > 0
      ? filterCatalogSkills(effectiveSkills, args.hostProfiles)
      : effectiveSkills;

  const activeCatalogByLower = new Map<string, SkillRecord[]>();
  const activeCatalogBySlug = new Map<string, SkillRecord[]>();
  for (const sk of hostCatalogSkills) {
    const low = sk.name.toLowerCase();
    activeCatalogByLower.set(low, [...(activeCatalogByLower.get(low) ?? []), sk]);
    const slug = normalizeSkillSlug(sk.name);
    if (slug) {
      activeCatalogBySlug.set(slug, [...(activeCatalogBySlug.get(slug) ?? []), sk]);
    }
  }

  const formatCandidatesForSkills = (
    hits: ReadonlyArray<SkillRecord>,
    alwaysScoped = false,
  ): {
    readonly matched: ReadonlyArray<SkillRecord>;
    readonly candidates: ReadonlyArray<string>;
    readonly ambiguous: boolean;
    readonly qualifiedName: string;
  } => {
    const anySlugDup = hits.some((h) => {
      const sl = normalizeSkillSlug(h.name);
      return sl ? (activeCatalogBySlug.get(sl)?.length ?? 0) > 1 : false;
    });
    const forceScoped = alwaysScoped || hits.length > 1 || anySlugDup;
    const sorted = [...hits].sort((a, b) =>
      formatSkillRecordQualified(a, args.sources, forceScoped).localeCompare(
        formatSkillRecordQualified(b, args.sources, forceScoped),
      ),
    );
    const candidates = sorted.map((s) => formatSkillRecordQualified(s, args.sources, forceScoped));
    return {
      matched: sorted,
      candidates,
      ambiguous: candidates.length > 1,
      qualifiedName: candidates.length === 1 ? candidates[0]! : candidates.join(" | "),
    };
  };

  const matchActiveCatalogSkill = (rawSkillName: string, alwaysScoped = false) => {
    const trimmed = rawSkillName.trim();
    if (!trimmed) return null;
    const exact = activeCatalogByLower.get(trimmed.toLowerCase());
    const slugKey = normalizeSkillSlug(trimmed);
    const slugHits = slugKey ? activeCatalogBySlug.get(slugKey) : null;
    const hits =
      exact && exact.length > 0 ? exact : slugHits && slugHits.length > 0 ? slugHits : null;
    if (!hits || hits.length === 0) {
      if (slugKey && installedBundledSlugs.has(slugKey)) {
        const bLabel = `bundled/${slugKey}`;
        return {
          matched: [] as ReadonlyArray<SkillRecord>,
          candidates: [bLabel],
          ambiguous: false,
          qualifiedName: bLabel,
        };
      }
      return null;
    }
    return formatCandidatesForSkills(hits, alwaysScoped);
  };

  const formatPushAdoptRescueCommand = (
    targetPath: string,
    entryName: string,
    known: {
      readonly candidates: ReadonlyArray<string>;
      readonly ambiguous: boolean;
      readonly qualifiedName: string;
    },
  ): string => {
    if (!known.ambiguous) {
      return `ntn-skills push "${targetPath}" --to "${known.qualifiedName}" --overwrite --adopt`;
    }
    const slug = normalizeSkillSlug(entryName) || entryName;
    return `ntn-skills push "${targetPath}" --to "<source>/${slug}" --overwrite --adopt  # disambiguate <source>/<slug>: ${known.candidates.join(", ")}`;
  };

  type DesiredSlotEntry =
    | {
        readonly kind: "skill";
        readonly slotSlug: string;
        readonly skills: ReadonlyArray<SkillRecord>;
      }
    | {
        readonly kind: "router";
        readonly slotSlug: string;
        readonly routerName: string;
      }
    | {
        readonly kind: "bundled";
        readonly slotSlug: string;
        readonly bundledName: string;
      };

  const formatDesiredSlotCandidates = (slot: DesiredSlotEntry) => {
    if (slot.kind === "skill") return formatCandidatesForSkills(slot.skills);
    if (slot.kind === "router") {
      return {
        matched: [] as ReadonlyArray<SkillRecord>,
        candidates: [slot.routerName],
        ambiguous: false,
        qualifiedName: slot.routerName,
      };
    }
    const bLabel = `bundled/${slot.bundledName}`;
    return {
      matched: [] as ReadonlyArray<SkillRecord>,
      candidates: [bLabel],
      ambiguous: false,
      qualifiedName: bLabel,
    };
  };

  const buildDesiredSlotsForExport = (
    exp: ExportTarget,
    resolvedDir: string,
  ): Map<string, DesiredSlotEntry> => {
    const desired = new Map<string, DesiredSlotEntry>();
    const targetBundles = args.targetBundlesByDir?.get(resolvedDir) ?? args.bundles;
    const selection = resolveExportSelection({
      allEffectiveSkills: effectiveSkills,
      catalogSkills: hostCatalogSkills,
      target: exp,
      ...(targetBundles ? { bundles: targetBundles } : {}),
      sourcesById,
    });
    const bySlot = new Map<string, SkillRecord[]>();
    for (const sk of selection.selected) {
      const slotSlug = normalizeSkillSlug(sk.name) || sk.name.trim().toLowerCase();
      if (!slotSlug) continue;
      bySlot.set(slotSlug, [...(bySlot.get(slotSlug) ?? []), sk]);
    }
    for (const [slotSlug, list] of bySlot) {
      const mergedById = new Map<string, SkillRecord>();
      for (const sk of [...list, ...(activeCatalogBySlug.get(slotSlug) ?? [])]) {
        mergedById.set(sk.id, sk);
      }
      desired.set(slotSlug, { kind: "skill", slotSlug, skills: [...mergedById.values()] });
    }
    const routerName = (exp.router?.name ?? "skill-catalog").trim() || "skill-catalog";
    const routerSlug = normalizeSkillSlug(routerName) || routerName.toLowerCase();
    const selectedIdSet = new Set(selection.selected.map((s) => s.id));
    const directNameSet = new Set(selection.selected.map((s) => s.name.toLowerCase()));
    const discoverableNotSelected = selection.discoverable.filter((s) => !selectedIdSet.has(s.id));
    if (
      selection.resolvedRouterEnabled &&
      discoverableNotSelected.length > 0 &&
      !directNameSet.has(routerName.toLowerCase()) &&
      !desired.has(routerSlug)
    ) {
      desired.set(routerSlug, { kind: "router", slotSlug: routerSlug, routerName });
    }
    const targetExcludeSet = new Set<string>();
    for (const rawEx of exp.exclude ?? []) {
      const trimmed = rawEx.trim();
      if (!trimmed) continue;
      targetExcludeSet.add(trimmed.toLowerCase());
      const exSlug = normalizeSkillSlug(trimmed);
      if (exSlug) targetExcludeSet.add(exSlug);
    }
    for (const bundledSlug of installedBundledSlugs) {
      if (!desired.has(bundledSlug) && !targetExcludeSet.has(bundledSlug)) {
        desired.set(bundledSlug, {
          kind: "bundled",
          slotSlug: bundledSlug,
          bundledName: bundledSlug,
        });
      }
    }
    return desired;
  };

  const buildShadowingItem = (params: {
    readonly resolvedDir: string;
    readonly isExtraAuditRoot: boolean;
    readonly entryName: string;
    readonly fullPath: string;
    readonly fmName: string | null;
    readonly effectiveSkillName: string;
    readonly shadowed: {
      readonly candidates: ReadonlyArray<string>;
      readonly qualifiedName: string;
    };
    readonly kind: "plain_dir" | "external_symlink";
    readonly linkTarget?: string;
    readonly extFp: ExternalManagedFingerprint;
  }): ExportShadowingItem => {
    const dirSlug = normalizeSkillSlug(params.entryName);
    const effSlug =
      normalizeSkillSlug(params.effectiveSkillName) || params.effectiveSkillName.toLowerCase();
    const dirSlugTaken = Boolean(
      dirSlug && (activeCatalogBySlug.has(dirSlug) || installedBundledSlugs.has(dirSlug)),
    );
    const suggestedSlug = dirSlug && !dirSlugTaken ? dirSlug : `custom-${effSlug || "skill"}`;
    const shownFm = params.fmName ?? params.effectiveSkillName;
    const candidateList = params.shadowed.candidates.join(", ");
    const remediation =
      params.kind === "external_symlink"
        ? `disable external app auto-injection, remove shadowing symlink '${params.fullPath}'${params.linkTarget ? ` (-> '${params.linkTarget}')` : ""}, or add "${params.entryName}" to config.json 'export_ignore'`
        : params.isExtraAuditRoot
          ? `disable external app auto-injection, remove '${params.fullPath}' in bypass host directory, or add "${params.entryName}" to config.json 'export_ignore'`
          : `disable external app skill injection, add "${params.entryName}" to config.json 'export_ignore', or import under a distinct slug via 'ntn-skills new "${params.fullPath}" --name "${suggestedSlug}"'`;
    const warningMessage = `[name_shadowing] '${params.fullPath}' declares frontmatter.name "${shownFm}" shadowing managed skill(s) ${candidateList}; ${remediation}.`;
    return {
      exportDir: params.resolvedDir,
      ...(params.isExtraAuditRoot ? { isExtraAuditRoot: true } : {}),
      name: params.entryName,
      path: params.fullPath,
      frontmatterName: shownFm,
      effectiveSkillName: params.effectiveSkillName,
      shadowedCandidates: params.shadowed.candidates,
      qualifiedName: params.shadowed.qualifiedName,
      kind: params.kind,
      ...(params.linkTarget !== undefined ? { linkTarget: params.linkTarget } : {}),
      ...(params.extFp.detected ? { externalFingerprint: params.extFp } : {}),
      remediation,
      warningMessage,
    };
  };

  const targetReports: ExportRootAuditTargetReport[] = [];
  const extraTargetReports: ExportRootAuditTargetReport[] = [];
  const allBrokenManagedLinks: ExportBrokenLinkItem[] = [];
  const allExternalDanglingLinks: ExportBrokenLinkItem[] = [];
  const allCollidingDirs: ExportCollidingItem[] = [];
  const allShadowingDirs: ExportShadowingItem[] = [];
  const allExternalManagedDirs: ExportExternalManagedItem[] = [];
  const allIgnoredEntries: ExportIgnoredEntryItem[] = [];
  const allUnmanagedNewDirs: ExportUnmanagedNewDirItem[] = [];
  const allDirtyManagedCopies: ExportDirtyManagedCopyItem[] = [];
  let totalHealthyManaged = 0;

  const seenGlobalPaths = new Set<string>();

  const auditOneDirectory = async (params: {
    readonly rawDir: string;
    readonly resolvedDir: string;
    readonly mode: ExportMode;
    readonly writable?: boolean;
    readonly desiredSlots: ReadonlyMap<string, DesiredSlotEntry>;
    readonly ignorePatterns: ReadonlyArray<string>;
    readonly isExtraAuditRoot: boolean;
    readonly autoDiscovered?: boolean;
    readonly preCheckedExists?: boolean;
  }): Promise<ExportRootAuditTargetReport> => {
    const { resolvedDir, isExtraAuditRoot } = params;
    const dirStat = await fsp.stat(resolvedDir).catch(() => null);
    if (params.preCheckedExists === false || !dirStat?.isDirectory()) {
      return {
        dir: params.rawDir,
        resolvedDir,
        mode: params.mode,
        ...(params.writable ? { writable: true } : {}),
        ...(isExtraAuditRoot ? { isExtraAuditRoot: true } : {}),
        ...(params.autoDiscovered !== undefined ? { autoDiscovered: params.autoDiscovered } : {}),
        exists: false,
        healthyManagedCount: 0,
        brokenManagedLinks: [],
        externalDanglingLinks: [],
        externalAliveLinks: [],
        collidingDirs: [],
        slotCollisions: [],
        shadowingDirs: [],
        externalManagedDirs: [],
        ignoredEntries: [],
        unmanagedNewDirs: [],
        dirtyManagedCopies: [],
        foreignFiles: [],
      };
    }

    const entries = (await fsp.readdir(resolvedDir).catch(() => [] as string[])).sort();
    let healthyManagedCount = 0;
    const brokenManagedLinks: ExportBrokenLinkItem[] = [];
    const externalDanglingLinks: ExportBrokenLinkItem[] = [];
    const externalAliveLinks: Array<{ name: string; path: string; linkTarget: string }> = [];
    const collidingDirs: ExportCollidingItem[] = [];
    const shadowingDirs: ExportShadowingItem[] = [];
    const externalManagedDirs: ExportExternalManagedItem[] = [];
    const ignoredEntries: ExportIgnoredEntryItem[] = [];
    const unmanagedNewDirs: ExportUnmanagedNewDirItem[] = [];
    const dirtyManagedCopies: ExportDirtyManagedCopyItem[] = [];
    const foreignFiles: Array<{ name: string; path: string }> = [];

    for (const name of entries) {
      if (OS_JUNK_ENTRY_NAMES.has(name) || name.startsWith(".ntn-")) continue;
      const full = nodePath.join(resolvedDir, name);
      const isFirstSeen = !seenGlobalPaths.has(full);
      seenGlobalPaths.add(full);

      if (name.startsWith(".")) {
        const ign: ExportIgnoredEntryItem = {
          exportDir: resolvedDir,
          ...(isExtraAuditRoot ? { isExtraAuditRoot: true } : {}),
          name,
          path: full,
          reason: "dot_hidden",
        };
        ignoredEntries.push(ign);
        if (isFirstSeen) allIgnoredEntries.push(ign);
        continue;
      }

      const lst = await fsp.lstat(full).catch(() => null);
      if (!lst) continue;

      const slotKey = normalizeSkillSlug(name) || name.trim().toLowerCase();
      const desiredSlot = !isExtraAuditRoot ? params.desiredSlots.get(slotKey) : undefined;

      // Tier 1: Managed symlinks & managed :copy directories
      if (lst.isSymbolicLink()) {
        const rawLink = await fsp.readlink(full).catch(() => "");
        const resolvedLink = nodePath.resolve(resolvedDir, rawLink);
        const realResolvedLink = await fsp.realpath(resolvedLink).catch(() => resolvedLink);
        const isManagedStore = storePrefixes.some(
          (pref) => resolvedLink.startsWith(pref) || realResolvedLink.startsWith(pref),
        );
        const targetStat = await fsp.stat(full).catch(() => null);
        if (!targetStat) {
          const item: ExportBrokenLinkItem = {
            exportDir: resolvedDir,
            ...(isExtraAuditRoot ? { isExtraAuditRoot: true } : {}),
            name,
            path: full,
            linkTarget: rawLink,
            managedStoreLink: isManagedStore,
          };
          if (isManagedStore) {
            brokenManagedLinks.push(item);
            if (isFirstSeen) allBrokenManagedLinks.push(item);
          } else if (!isExtraAuditRoot) {
            externalDanglingLinks.push(item);
            if (isFirstSeen) allExternalDanglingLinks.push(item);
          }
          continue;
        }
        if (isManagedStore) {
          healthyManagedCount++;
          if (isFirstSeen && !isExtraAuditRoot) totalHealthyManaged++;
          continue;
        }

        // Non-managed alive external symlink
        const extFp = await detectExternalManagedFingerprint(full);
        if (desiredSlot) {
          const slotKnown = formatDesiredSlotCandidates(desiredSlot);
          const remediation = extFp.detected
            ? `disable external auto-injection (${extFp.manager ?? extFp.kind}), relocate symlink '${full}' (-> '${rawLink}'), or add "${slotKey}" to export target 'exclude'`
            : `remove or relocate external symlink '${full}' (-> '${rawLink}'), or add "${slotKey}" to export target 'exclude'`;
          const col: ExportCollidingItem = {
            exportDir: resolvedDir,
            name,
            path: full,
            qualifiedName: slotKnown.qualifiedName,
            candidates: slotKnown.candidates,
            collisionClass: "foreign_occupant",
            kind: "external_symlink",
            ...(extFp.detected ? { externalFingerprint: extFp } : {}),
            linkTarget: rawLink,
            rescueCommand: null,
            remediation,
          };
          collidingDirs.push(col);
          if (isFirstSeen) allCollidingDirs.push(col);
          continue;
        }

        if (matchesAnySimpleGlob(name, params.ignorePatterns)) {
          const ign: ExportIgnoredEntryItem = {
            exportDir: resolvedDir,
            ...(isExtraAuditRoot ? { isExtraAuditRoot: true } : {}),
            name,
            path: full,
            reason: "configured_ignore",
          };
          ignoredEntries.push(ign);
          if (isFirstSeen) allIgnoredEntries.push(ign);
          continue;
        }

        if (targetStat.isDirectory()) {
          const skillMdRaw = await fsp
            .readFile(nodePath.join(full, "SKILL.md"), "utf8")
            .catch(() => null);
          if (skillMdRaw !== null) {
            const fmName = parseSkillFrontmatter(skillMdRaw).name?.trim() || null;
            const effectiveSkillName =
              fmName || resolveCanonicalSkillName(undefined, name) || name.trim();
            const shadowed = matchActiveCatalogSkill(effectiveSkillName, true);
            if (shadowed) {
              const shItem = buildShadowingItem({
                resolvedDir,
                isExtraAuditRoot,
                entryName: name,
                fullPath: full,
                fmName,
                effectiveSkillName,
                shadowed,
                kind: "external_symlink",
                linkTarget: rawLink,
                extFp,
              });
              shadowingDirs.push(shItem);
              if (isFirstSeen) allShadowingDirs.push(shItem);
              continue;
            }
          }
        }

        if (extFp.detected) {
          const extItem: ExportExternalManagedItem = {
            exportDir: resolvedDir,
            ...(isExtraAuditRoot ? { isExtraAuditRoot: true } : {}),
            name,
            path: full,
            kind: "external_symlink",
            fingerprint: extFp,
          };
          externalManagedDirs.push(extItem);
          if (isFirstSeen) allExternalManagedDirs.push(extItem);
        } else if (!isExtraAuditRoot) {
          externalAliveLinks.push({ name, path: full, linkTarget: rawLink });
        }
        continue;
      }

      if (lst.isDirectory()) {
        const copyInsp = await args.inspectManagedCopy(full);
        if (copyInsp.isManaged) {
          if (copyInsp.dirty) {
            const known = matchActiveCatalogSkill(name);
            const markerQName = copyInsp.marker?.qualifiedName?.trim() || null;
            let qName: string;
            let rescueCommand: string;
            if (copyInsp.marker?.bundled === true) {
              qName = markerQName ?? name;
              rescueCommand = `ntn-skills skill --install --dest "${resolvedDir}:copy" --force`;
            } else if (copyInsp.marker?.skillId?.startsWith("_router-")) {
              qName = markerQName ?? name;
              rescueCommand = `ntn-skills export --to "${resolvedDir}:copy" --force`;
            } else if (markerQName?.includes("/")) {
              qName = markerQName;
              rescueCommand = `ntn-skills push "${full}" --to "${qName}" --overwrite --adopt`;
            } else if (known?.ambiguous) {
              qName = known.qualifiedName;
              rescueCommand = formatPushAdoptRescueCommand(full, name, known);
            } else {
              qName = markerQName ?? known?.qualifiedName ?? name;
              rescueCommand = `ntn-skills push "${full}" --to "${qName}" --overwrite --adopt`;
            }
            const dirtyItem: ExportDirtyManagedCopyItem = {
              exportDir: resolvedDir,
              ...(isExtraAuditRoot ? { isExtraAuditRoot: true } : {}),
              name,
              path: full,
              qualifiedName: qName,
              dirtyDetails: copyInsp.dirtyDetails,
              rescueCommand,
            };
            dirtyManagedCopies.push(dirtyItem);
            if (isFirstSeen) allDirtyManagedCopies.push(dirtyItem);
          } else {
            healthyManagedCount++;
            if (isFirstSeen && !isExtraAuditRoot) totalHealthyManaged++;
          }
          continue;
        }

        const extFp = await detectExternalManagedFingerprint(full);
        const skillMdRaw = await fsp
          .readFile(nodePath.join(full, "SKILL.md"), "utf8")
          .catch(() => null);
        const hasSkillMd = skillMdRaw !== null;
        const fmName = skillMdRaw ? parseSkillFrontmatter(skillMdRaw).name?.trim() || null : null;

        // Tier 2: Physical Slot Collision (ONLY when entry basename slug hits desiredSlots!)
        if (desiredSlot) {
          if (desiredSlot.kind === "bundled") {
            const modeSuffix = params.mode === "copy" ? ":copy" : "";
            const bQual = `bundled/${desiredSlot.bundledName}`;
            const remediation = extFp.detected
              ? `disable external auto-injection (${extFp.manager ?? extFp.kind}), relocate '${full}', or reinstall bundled skill via 'ntn-skills skill --install --dest "${resolvedDir}${modeSuffix}" --force'`
              : `relocate non-managed directory '${full}' occupying bundled skill '${desiredSlot.bundledName}', or reinstall via 'ntn-skills skill --install --dest "${resolvedDir}${modeSuffix}" --force'`;
            const col: ExportCollidingItem = {
              exportDir: resolvedDir,
              name,
              path: full,
              qualifiedName: bQual,
              candidates: [bQual],
              collisionClass: "foreign_occupant",
              kind: "plain_dir",
              frontmatterName: fmName,
              ...(extFp.detected ? { externalFingerprint: extFp } : {}),
              rescueCommand: null,
              remediation,
            };
            collidingDirs.push(col);
            if (isFirstSeen) allCollidingDirs.push(col);
            continue;
          }
          if (desiredSlot.kind === "router") {
            const remediation = extFp.detected
              ? `disable external auto-injection (${extFp.manager ?? extFp.kind}), relocate '${full}', or set router.enabled=false / exclude "${desiredSlot.routerName}"`
              : `relocate non-managed directory '${full}' blocking generated router '${desiredSlot.routerName}', or set router.enabled=false`;
            const col: ExportCollidingItem = {
              exportDir: resolvedDir,
              name,
              path: full,
              qualifiedName: desiredSlot.routerName,
              candidates: [desiredSlot.routerName],
              collisionClass: "foreign_occupant",
              kind: "plain_dir",
              frontmatterName: fmName,
              ...(extFp.detected ? { externalFingerprint: extFp } : {}),
              rescueCommand: null,
              remediation,
            };
            collidingDirs.push(col);
            if (isFirstSeen) allCollidingDirs.push(col);
            continue;
          }

          const slotKnown = formatCandidatesForSkills(desiredSlot.skills);
          const fmMatchesSlot = !fmName || normalizeSkillSlug(fmName) === desiredSlot.slotSlug;
          const isSameOriginUnpacked = !extFp.detected && fmMatchesSlot;
          if (isSameOriginUnpacked) {
            const rescueCommand = formatPushAdoptRescueCommand(full, name, slotKnown);
            const col: ExportCollidingItem = {
              exportDir: resolvedDir,
              name,
              path: full,
              qualifiedName: slotKnown.qualifiedName,
              candidates: slotKnown.candidates,
              collisionClass: "same_origin_unpacked",
              kind: "plain_dir",
              frontmatterName: fmName,
              rescueCommand,
              remediation: `reconcile & adopt via '${rescueCommand}'`,
            };
            collidingDirs.push(col);
            if (isFirstSeen) allCollidingDirs.push(col);
          } else {
            const reasonClause = extFp.detected
              ? `external managed fingerprint (${extFp.manager ?? extFp.kind})`
              : `mismatched frontmatter.name "${fmName}" (!= slot "${desiredSlot.slotSlug}")`;
            const remediation = `foreign occupant (${reasonClause}): disable external app auto-injection, relocate '${full}', or add "${desiredSlot.slotSlug}" to export target 'exclude'`;
            const col: ExportCollidingItem = {
              exportDir: resolvedDir,
              name,
              path: full,
              qualifiedName: slotKnown.qualifiedName,
              candidates: slotKnown.candidates,
              collisionClass: "foreign_occupant",
              kind: "plain_dir",
              frontmatterName: fmName,
              ...(extFp.detected ? { externalFingerprint: extFp } : {}),
              rescueCommand: null,
              remediation,
            };
            collidingDirs.push(col);
            if (isFirstSeen) allCollidingDirs.push(col);
          }
          continue;
        }

        // Explicit ignore / export_ignore check before Name Shadowing & Unmanaged Drafts
        if (matchesAnySimpleGlob(name, params.ignorePatterns)) {
          const ign: ExportIgnoredEntryItem = {
            exportDir: resolvedDir,
            ...(isExtraAuditRoot ? { isExtraAuditRoot: true } : {}),
            name,
            path: full,
            reason: "configured_ignore",
          };
          ignoredEntries.push(ign);
          if (isFirstSeen) allIgnoredEntries.push(ign);
          continue;
        }

        // Tier 3: Name Shadowing (does NOT occupy desiredSlots, has SKILL.md whose effective name hits activeCatalogBySlug)
        if (hasSkillMd) {
          const effectiveSkillName =
            fmName || resolveCanonicalSkillName(undefined, name) || name.trim();
          const shadowed = matchActiveCatalogSkill(effectiveSkillName, true);
          if (shadowed) {
            const shItem = buildShadowingItem({
              resolvedDir,
              isExtraAuditRoot,
              entryName: name,
              fullPath: full,
              fmName,
              effectiveSkillName,
              shadowed,
              kind: "plain_dir",
              extFp,
            });
            shadowingDirs.push(shItem);
            if (isFirstSeen) allShadowingDirs.push(shItem);
            continue;
          }
        }

        // Tier 4: Coexisting external-managed neighbor (silent in doctor & sync)
        if (extFp.detected) {
          const extItem: ExportExternalManagedItem = {
            exportDir: resolvedDir,
            ...(isExtraAuditRoot ? { isExtraAuditRoot: true } : {}),
            name,
            path: full,
            kind: "plain_dir",
            fingerprint: extFp,
          };
          externalManagedDirs.push(extItem);
          if (isFirstSeen) allExternalManagedDirs.push(extItem);
          continue;
        }

        // Tier 5: Unmanaged brand-new user skill draft (only in configured exports, NEVER in bypass host radar roots)
        if (!isExtraAuditRoot) {
          const unm: ExportUnmanagedNewDirItem = {
            exportDir: resolvedDir,
            name,
            path: full,
            hasSkillMd,
          };
          unmanagedNewDirs.push(unm);
          if (isFirstSeen) allUnmanagedNewDirs.push(unm);
        }
        continue;
      }

      // Plain non-directory file inside export root
      if (desiredSlot) {
        const slotKnown = formatDesiredSlotCandidates(desiredSlot);
        const col: ExportCollidingItem = {
          exportDir: resolvedDir,
          name,
          path: full,
          qualifiedName: slotKnown.qualifiedName,
          candidates: slotKnown.candidates,
          collisionClass: "foreign_occupant",
          kind: "plain_file",
          rescueCommand: null,
          remediation: `remove or relocate blocking file '${full}', or add "${slotKey}" to export target 'exclude'`,
        };
        collidingDirs.push(col);
        if (isFirstSeen) allCollidingDirs.push(col);
      } else if (matchesAnySimpleGlob(name, params.ignorePatterns)) {
        const ign: ExportIgnoredEntryItem = {
          exportDir: resolvedDir,
          ...(isExtraAuditRoot ? { isExtraAuditRoot: true } : {}),
          name,
          path: full,
          reason: "configured_ignore",
        };
        ignoredEntries.push(ign);
        if (isFirstSeen) allIgnoredEntries.push(ign);
      } else if (!isExtraAuditRoot) {
        foreignFiles.push({ name, path: full });
      }
    }

    return {
      dir: params.rawDir,
      resolvedDir,
      mode: params.mode,
      ...(params.writable ? { writable: true } : {}),
      ...(isExtraAuditRoot ? { isExtraAuditRoot: true } : {}),
      ...(params.autoDiscovered !== undefined ? { autoDiscovered: params.autoDiscovered } : {}),
      exists: true,
      healthyManagedCount,
      brokenManagedLinks,
      externalDanglingLinks,
      externalAliveLinks,
      collidingDirs,
      slotCollisions: collidingDirs,
      shadowingDirs,
      externalManagedDirs,
      ignoredEntries,
      unmanagedNewDirs,
      dirtyManagedCopies,
      foreignFiles,
    };
  };

  const globalIgnore = args.exportIgnore ?? [];
  for (const exp of args.exports) {
    const parsedExp = parseExportDirSpec(exp.dir, exp.mode, exp.writable);
    const resolvedDir = resolveHomePath(parsedExp.dir);
    const desiredSlots = buildDesiredSlotsForExport(exp, resolvedDir);
    const ignorePatterns = [...globalIgnore, ...(exp.ignore ?? [])];
    targetReports.push(
      await auditOneDirectory({
        rawDir: exp.dir,
        resolvedDir,
        mode: parsedExp.mode,
        ...(parsedExp.writable ? { writable: true } : {}),
        desiredSlots,
        ignorePatterns,
        isExtraAuditRoot: false,
      }),
    );
  }

  const bypassDirs = await resolveBypassHostAuditDirs({
    configuredExportDirs: args.exports.map((e) => e.dir),
    ...(args.extraAuditDirs ? { extraAuditDirs: args.extraAuditDirs } : {}),
    ...(args.autoAuditHostDirs !== undefined ? { autoAuditHostDirs: args.autoAuditHostDirs } : {}),
  });
  const emptyDesiredSlots = new Map<string, DesiredSlotEntry>();
  for (const bypass of bypassDirs) {
    extraTargetReports.push(
      await auditOneDirectory({
        rawDir: bypass.dir,
        resolvedDir: bypass.resolvedDir,
        mode: "symlink",
        desiredSlots: emptyDesiredSlots,
        ignorePatterns: globalIgnore,
        isExtraAuditRoot: true,
        autoDiscovered: bypass.autoDiscovered,
        preCheckedExists: bypass.exists,
      }),
    );
  }

  const sameOriginUnpacked = allCollidingDirs.filter(
    (c) => c.collisionClass === "same_origin_unpacked",
  ).length;
  const foreignOccupants = allCollidingDirs.length - sameOriginUnpacked;
  const targetBrokenManaged = allBrokenManagedLinks.filter((b) => !b.isExtraAuditRoot);
  const targetExternalDangling = allExternalDanglingLinks.filter((b) => !b.isExtraAuditRoot);
  const targetDirtyCopies = allDirtyManagedCopies.filter((d) => !d.isExtraAuditRoot);
  const targetShadowing = allShadowingDirs.filter((s) => !s.isExtraAuditRoot);
  const targetExternalManaged = allExternalManagedDirs.filter((e) => !e.isExtraAuditRoot);
  const targetIgnored = allIgnoredEntries.filter((i) => !i.isExtraAuditRoot);

  const radarHealthyManaged = extraTargetReports.reduce((sum, r) => sum + r.healthyManagedCount, 0);
  const radarBrokenManaged = allBrokenManagedLinks.filter((b) => Boolean(b.isExtraAuditRoot));
  const radarExternalDangling = allExternalDanglingLinks.filter((b) => Boolean(b.isExtraAuditRoot));
  const radarDirtyCopies = allDirtyManagedCopies.filter((d) => Boolean(d.isExtraAuditRoot));
  const radarShadowing = allShadowingDirs.filter((s) => Boolean(s.isExtraAuditRoot));
  const radarExternalManaged = allExternalManagedDirs.filter((e) => Boolean(e.isExtraAuditRoot));
  const radarIgnored = allIgnoredEntries.filter((i) => Boolean(i.isExtraAuditRoot));

  return {
    targets: targetReports,
    extraTargets: extraTargetReports,
    brokenManagedLinks: allBrokenManagedLinks,
    externalDanglingLinks: allExternalDanglingLinks,
    collidingDirs: allCollidingDirs,
    slotCollisions: allCollidingDirs,
    shadowingDirs: allShadowingDirs,
    externalManagedDirs: allExternalManagedDirs,
    ignoredEntries: allIgnoredEntries,
    unmanagedNewDirs: allUnmanagedNewDirs,
    dirtyManagedCopies: allDirtyManagedCopies,
    counts: {
      healthyManaged: totalHealthyManaged,
      brokenManagedLinks: targetBrokenManaged.length,
      externalDanglingLinks: targetExternalDangling.length,
      dirtyManagedCopies: targetDirtyCopies.length,
      slotCollisions: allCollidingDirs.length,
      sameOriginUnpacked,
      foreignOccupants,
      shadowingDirs: targetShadowing.length,
      externalManagedDirs: targetExternalManaged.length,
      ignoredEntries: targetIgnored.length,
      unmanagedNewDirs: allUnmanagedNewDirs.length,
      totalCollisionsAndModified: allCollidingDirs.length + targetDirtyCopies.length,
    },
    radarCounts: {
      healthyManaged: radarHealthyManaged,
      brokenManagedLinks: radarBrokenManaged.length,
      externalDanglingLinks: radarExternalDangling.length,
      dirtyManagedCopies: radarDirtyCopies.length,
      slotCollisions: 0,
      sameOriginUnpacked: 0,
      foreignOccupants: 0,
      shadowingDirs: radarShadowing.length,
      externalManagedDirs: radarExternalManaged.length,
      ignoredEntries: radarIgnored.length,
      unmanagedNewDirs: 0,
      totalCollisionsAndModified: radarDirtyCopies.length,
    },
  };
}

function normalizeRepoKeySimple(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";
  const gh = parseGitHubRepo(trimmed);
  if (gh) return `github.com/${gh.owner.toLowerCase()}/${gh.repo.toLowerCase()}`;
  if (/^file:\/\//i.test(trimmed)) {
    try {
      return `file:${nodePath.resolve(new URL(trimmed).pathname).replace(/\.git$/i, "")}`;
    } catch {
      return trimmed.toLowerCase();
    }
  }
  if (trimmed.startsWith("/")) {
    return `file:${nodePath.resolve(trimmed).replace(/\.git$/i, "")}`;
  }
  return trimmed
    .replace(/^ssh:\/\/(?:[^@\s]+@)?/i, "")
    .replace(/^(?:[^@\s]+@)([^:/\s]+):/, "$1/")
    .replace(/^https?:\/\//i, "")
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "")
    .toLowerCase();
}

function runOfflineGitCmd(
  args: ReadonlyArray<string>,
  cwd: string,
): Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn("git", ["-c", "gc.auto=0", ...args], {
      cwd,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
    }, 5_000);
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
      resolve({ code: 1, stdout: "", stderr: String(err) });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

export async function auditLocalUpstreamsOffline(args: {
  readonly config: ConfigFile;
  readonly libState: LibrarySnapshotState | null | undefined;
}): Promise<ReadonlyArray<LocalUpstreamHealthItem>> {
  const enabled = getConfiguredLocalUpstreams(args.config).filter((u) => u.enabled !== false);
  if (enabled.length === 0) return [];
  const sources = args.libState ? Object.values(args.libState.sources) : [];
  const out: LocalUpstreamHealthItem[] = [];

  for (const lu of enabled) {
    const resolvedDir = resolveHomePath(lu.dir);
    const isReadonly = lu.readonly === true;
    const exists = await fsp
      .stat(resolvedDir)
      .then((s) => s.isDirectory())
      .catch(() => false);
    const hasDotGit =
      exists &&
      (await fsp
        .stat(nodePath.join(resolvedDir, ".git"))
        .then(() => true)
        .catch(() => false));
    const hasRootSkillMd =
      exists &&
      (await fsp
        .stat(nodePath.join(resolvedDir, "SKILL.md"))
        .then((s) => s.isFile())
        .catch(() => false));
    const isGitSourceEntry =
      Boolean(lu.source?.trim()) || (!lu.to?.trim() && !hasRootSkillMd && hasDotGit);

    if (!exists) {
      out.push({
        dir: lu.dir,
        resolvedDir,
        kind: isGitSourceEntry ? "git_repo" : "skill_dir",
        ...(isReadonly ? { readonly: true } : {}),
        ...(lu.source?.trim() ? { configuredSource: lu.source.trim() } : {}),
        ...(lu.to?.trim() ? { configuredTo: lu.to.trim() } : {}),
        matchedSourceId: null,
        matchedSourceName: null,
        exists: false,
        healthy: false,
        branch: null,
        headSha: null,
        pinnedCommit: null,
        dirtyWorktree: false,
        dirtyFilesCount: 0,
        dirtySample: [],
        unpushedCommits: null,
        headDriftedFromPinned: false,
        issues: [`directory '${lu.dir}' (${resolvedDir}) does not exist`],
      });
      continue;
    }

    if (isGitSourceEntry) {
      if (!hasDotGit) {
        out.push({
          dir: lu.dir,
          resolvedDir,
          kind: "git_repo",
          ...(isReadonly ? { readonly: true } : {}),
          ...(lu.source?.trim() ? { configuredSource: lu.source.trim() } : {}),
          matchedSourceId: null,
          matchedSourceName: null,
          exists: true,
          healthy: false,
          branch: null,
          headSha: null,
          pinnedCommit: null,
          dirtyWorktree: false,
          dirtyFilesCount: 0,
          dirtySample: [],
          unpushedCommits: null,
          headDriftedFromPinned: false,
          issues: [
            `'${lu.dir}'${lu.source?.trim() ? ` (source '${lu.source.trim()}')` : ""} missing .git checkout`,
          ],
        });
        continue;
      }

      const [headRes, branchRes, originRes, statusRes] = await Promise.all([
        runOfflineGitCmd(["rev-parse", "HEAD"], resolvedDir),
        runOfflineGitCmd(["rev-parse", "--abbrev-ref", "HEAD"], resolvedDir),
        runOfflineGitCmd(["config", "--get", "remote.origin.url"], resolvedDir),
        runOfflineGitCmd(["status", "--porcelain"], resolvedDir),
      ]);

      const headSha = headRes.code === 0 && headRes.stdout.trim() ? headRes.stdout.trim() : null;
      const branch =
        branchRes.code === 0 && branchRes.stdout.trim() ? branchRes.stdout.trim() : null;
      const originUrl =
        originRes.code === 0 && originRes.stdout.trim() ? originRes.stdout.trim() : "";
      const statusLines =
        statusRes.code === 0 && statusRes.stdout.trim()
          ? statusRes.stdout
              .trim()
              .split(/\r?\n/)
              .map((l) => l.trim())
              .filter(Boolean)
          : [];
      const dirtyWorktree = statusLines.length > 0;

      let unpushedCommits: number | null = null;
      const upCountRes = await runOfflineGitCmd(
        ["rev-list", "--count", "@{upstream}..HEAD"],
        resolvedDir,
      );
      if (upCountRes.code === 0 && /^\d+$/.test(upCountRes.stdout.trim())) {
        unpushedCommits = Number.parseInt(upCountRes.stdout.trim(), 10);
      } else if (branch && branch !== "HEAD") {
        const originRefRes = await runOfflineGitCmd(
          ["rev-list", "--count", `refs/remotes/origin/${branch}..HEAD`],
          resolvedDir,
        );
        if (originRefRes.code === 0 && /^\d+$/.test(originRefRes.stdout.trim())) {
          unpushedCommits = Number.parseInt(originRefRes.stdout.trim(), 10);
        }
      }

      const repoKey = normalizeRepoKeySimple(originUrl);
      const configuredQuery = lu.source?.trim().toLowerCase() ?? "";
      const configuredSlug = configuredQuery ? normalizeSkillSlug(configuredQuery) : "";
      const matchedSource =
        sources.find((s) => {
          if (configuredQuery) {
            if (
              s.name.toLowerCase() === configuredQuery ||
              s.id === normalizeUuid(configuredQuery) ||
              (configuredSlug && normalizeSkillSlug(s.name) === configuredSlug)
            ) {
              return true;
            }
          }
          return Boolean(repoKey && normalizeRepoKeySimple(s.repoUrl) === repoKey);
        }) ?? null;

      const pinnedCommit = matchedSource?.pinnedCommit || null;
      const headDriftedFromPinned = Boolean(
        headSha && pinnedCommit && headSha.toLowerCase() !== pinnedCommit.toLowerCase(),
      );

      const issues: string[] = [];
      if (dirtyWorktree) {
        issues.push(`${statusLines.length} uncommitted file(s) in working tree`);
      }
      if (unpushedCommits !== null && unpushedCommits > 0) {
        issues.push(`${unpushedCommits} unpushed local commit(s) ahead of remote tracking branch`);
      }
      if (headDriftedFromPinned) {
        issues.push(
          `local HEAD (${headSha!.slice(0, 8)}) != Notion Source '${matchedSource!.name}' pinnedCommit (${pinnedCommit!.slice(0, 8)})`,
        );
      }

      out.push({
        dir: lu.dir,
        resolvedDir,
        kind: "git_repo",
        ...(isReadonly ? { readonly: true } : {}),
        ...(lu.source?.trim() ? { configuredSource: lu.source.trim() } : {}),
        matchedSourceId: matchedSource?.id ?? null,
        matchedSourceName: matchedSource?.name ?? null,
        exists: true,
        healthy: issues.length === 0,
        branch,
        headSha,
        pinnedCommit,
        dirtyWorktree,
        dirtyFilesCount: statusLines.length,
        dirtySample: statusLines.slice(0, 5),
        unpushedCommits,
        headDriftedFromPinned,
        issues,
      });
      continue;
    }

    // Plain single-skill local_upstreams directory
    const issues: string[] = [];
    if (!hasRootSkillMd) {
      issues.push(`'${lu.dir}' missing SKILL.md`);
    } else {
      const raw = await fsp
        .readFile(nodePath.join(resolvedDir, "SKILL.md"), "utf8")
        .catch(() => "");
      const parsed = parseSkillFrontmatter(raw);
      const target = (lu.to?.trim() || parsed.name?.trim() || "").trim();
      if (!target) {
        issues.push(`'${lu.dir}' missing frontmatter name and 'to' field`);
      }
    }
    out.push({
      dir: lu.dir,
      resolvedDir,
      kind: "skill_dir",
      ...(isReadonly ? { readonly: true } : {}),
      ...(lu.to?.trim() ? { configuredTo: lu.to.trim() } : {}),
      matchedSourceId: null,
      matchedSourceName: null,
      exists: true,
      healthy: issues.length === 0,
      branch: null,
      headSha: null,
      pinnedCommit: null,
      dirtyWorktree: false,
      dirtyFilesCount: 0,
      dirtySample: [],
      unpushedCommits: null,
      headDriftedFromPinned: false,
      issues,
    });
  }

  return out;
}

export function collectLibraryCatalogWarnings(args: {
  readonly entries: ReadonlyArray<CatalogEntry>;
  readonly libState: LibrarySnapshotState | null | undefined;
  readonly activeProfiles?: ReadonlyArray<string>;
  readonly includeAllProfiles?: boolean;
}): ReadonlyArray<string> {
  const seen = new Set<string>();
  const warnings: string[] = [];
  const pushWarn = (w: string) => {
    const trimmed = w.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      warnings.push(trimmed);
    }
  };

  for (const e of args.entries) {
    for (const w of e.warnings) pushWarn(w);
    if (e.localPatch?.trim()) {
      for (const iss of validateLocalPatchSyntax(e.localPatch)) {
        pushWarn(`Local Patch syntax issue on '${e.name}': ${iss.message}`);
      }
    }
  }

  if (args.libState) {
    const sources = args.libState.sources;
    const allEffective = filterEffectiveSkills(
      Object.values(args.libState.skills),
      new Map(Object.entries(sources)),
    );
    const effective = args.includeAllProfiles
      ? allEffective
      : args.activeProfiles && args.activeProfiles.length > 0
        ? filterCatalogSkills(allEffective, args.activeProfiles)
        : allEffective;
    const bySlug = new Map<string, SkillRecord[]>();
    for (const sk of effective) {
      const slug = normalizeSkillSlug(sk.name) || sk.name.toLowerCase();
      bySlug.set(slug, [...(bySlug.get(slug) ?? []), sk]);
      if (sk.localPatch?.trim()) {
        for (const iss of validateLocalPatchSyntax(sk.localPatch)) {
          pushWarn(`Local Patch syntax issue on '${sk.name}': ${iss.message}`);
        }
      }
    }
    for (const [slug, group] of bySlug) {
      if (group.length > 1) {
        const labels = group.map((sk) => formatSkillRecordQualified(sk, sources, true)).sort();
        pushWarn(
          `Duplicate active skill slug '${slug}' across sources (${labels.join(", ")}); bare by-name/${slug} and bare export skipped (use <source>/${slug}, or run 'ntn-skills rm <source>/${slug}' / 'ntn-skills set <source>/${slug} --disable').`,
        );
      }
    }
  }

  return warnings;
}

export async function readBackgroundJobReportsOffline(homeDir: string): Promise<{
  readonly lastSync: ScheduledSyncLastReport | null;
  readonly lastUpstream: ScheduledUpstreamSummaryReport | null;
}> {
  const logsDir = nodePath.join(homeDir, "logs");
  const [rawSync, rawUpstream] = await Promise.all([
    fsp.readFile(nodePath.join(logsDir, "sync-last-report.json"), "utf8").catch(() => null),
    fsp.readFile(nodePath.join(logsDir, "upstream-last-report.json"), "utf8").catch(() => null),
  ]);

  let lastSync: ScheduledSyncLastReport | null = null;
  if (rawSync) {
    try {
      const parsed = JSON.parse(rawSync) as ScheduledSyncLastReport;
      if (parsed && typeof parsed === "object" && typeof parsed.finishedAt === "string") {
        lastSync = parsed;
      }
    } catch {
      // ignore malformed report
    }
  }

  let lastUpstream: ScheduledUpstreamSummaryReport | null = null;
  if (rawUpstream) {
    try {
      const parsed = JSON.parse(rawUpstream) as Record<string, unknown>;
      if (parsed && typeof parsed === "object" && typeof parsed.finishedAt === "string") {
        lastUpstream = {
          finishedAt: String(parsed.finishedAt),
          ...(typeof parsed.mode === "string" ? { mode: parsed.mode } : {}),
          checked: Number(parsed.checked ?? 0),
          ...(typeof parsed.upToDate === "number" ? { upToDate: parsed.upToDate } : {}),
          applied: Number(parsed.applied ?? 0),
          failed: Number(parsed.failed ?? 0),
          ...(typeof parsed.driftWarningsCount === "number"
            ? { driftWarningsCount: parsed.driftWarningsCount }
            : {}),
          recommendedExitCode: Number(parsed.recommendedExitCode ?? 0),
          ...(typeof parsed.error === "string" ? { error: parsed.error } : {}),
        };
      }
    } catch {
      // ignore malformed report
    }
  }

  return { lastSync, lastUpstream };
}
