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
  type SkillRecord,
  type SourceRecord,
  type WorkMeta,
  WorkMetaSchema,
  getConfiguredLocalUpstreams,
} from "../domain/models.ts";
import {
  applyAuthoritativeFrontmatter,
  filterCatalogSkills,
  filterEffectiveSkills,
  normalizeSkillSlug,
  normalizeUuid,
  parseExportDirSpec,
  parseSkillFrontmatter,
  resolveEntrySourceInfo,
  sha256Hex,
  validateLocalPatchSyntax,
} from "../domain/policy.ts";
import { scanLocalSkillDirectory } from "../edit/skill-dir-scan.ts";
import { prepareSkillMarkdownForNotionBody } from "../notion/markdown-blocks.ts";
import { resolveHomePath } from "../store/store.ts";
import { parseGitHubRepo } from "../upstream/upstream.ts";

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
  readonly name: string;
  readonly path: string;
  readonly linkTarget: string;
  readonly managedStoreLink: boolean;
}

export interface ExportCollidingItem {
  readonly exportDir: string;
  readonly name: string;
  readonly path: string;
  readonly qualifiedName: string;
  readonly kind: "plain_dir" | "dirty_managed_copy" | "external_symlink" | "plain_file";
  readonly dirtyDetails?: ReadonlyArray<string>;
  readonly linkTarget?: string;
  readonly rescueCommand: string;
}

export interface ExportUnmanagedNewDirItem {
  readonly exportDir: string;
  readonly name: string;
  readonly path: string;
  readonly hasSkillMd: boolean;
}

export interface ExportDirtyManagedCopyItem {
  readonly exportDir: string;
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
  readonly unmanagedNewDirs: ReadonlyArray<ExportUnmanagedNewDirItem>;
  readonly dirtyManagedCopies: ReadonlyArray<ExportDirtyManagedCopyItem>;
  readonly foreignFiles: ReadonlyArray<{ readonly name: string; readonly path: string }>;
}

export interface ExportRootsAuditSummary {
  readonly targets: ReadonlyArray<ExportRootAuditTargetReport>;
  readonly brokenManagedLinks: ReadonlyArray<ExportBrokenLinkItem>;
  readonly externalDanglingLinks: ReadonlyArray<ExportBrokenLinkItem>;
  readonly collidingDirs: ReadonlyArray<ExportCollidingItem>;
  readonly unmanagedNewDirs: ReadonlyArray<ExportUnmanagedNewDirItem>;
  readonly dirtyManagedCopies: ReadonlyArray<ExportDirtyManagedCopyItem>;
}

export interface LocalUpstreamHealthItem {
  readonly dir: string;
  readonly resolvedDir: string;
  readonly kind: "git_repo" | "skill_dir";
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

export async function auditExportRootsOffline(args: {
  readonly exports: ReadonlyArray<ExportTarget>;
  readonly storeRoot: string;
  readonly sources: Readonly<Record<string, SourceRecord>>;
  readonly skills: Readonly<Record<string, SkillRecord>>;
  readonly inspectManagedCopy: (dirPath: string) => Promise<ManagedCopyQuickInspection>;
  readonly hostProfiles?: ReadonlyArray<string>;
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

  const sourcesById = new Map(Object.entries(args.sources));
  const effectiveSkills = filterEffectiveSkills(Object.values(args.skills), sourcesById);

  const buildSkillLookupForPool = (pool: ReadonlyArray<SkillRecord>) => {
    const byLowerName = new Map<string, SkillRecord[]>();
    const bySlug = new Map<string, SkillRecord[]>();
    for (const sk of pool) {
      const low = sk.name.toLowerCase();
      byLowerName.set(low, [...(byLowerName.get(low) ?? []), sk]);
      const slug = normalizeSkillSlug(sk.name);
      if (slug) {
        bySlug.set(slug, [...(bySlug.get(slug) ?? []), sk]);
      }
    }
    return (
      entryName: string,
      frontmatterName?: string | null,
    ): {
      readonly matched: ReadonlyArray<SkillRecord>;
      readonly candidates: ReadonlyArray<string>;
      readonly ambiguous: boolean;
      readonly qualifiedName: string;
    } | null => {
      for (const cand of [frontmatterName, entryName]) {
        if (!cand?.trim()) continue;
        const trimmed = cand.trim();
        const exact = byLowerName.get(trimmed.toLowerCase());
        const slugKey = normalizeSkillSlug(trimmed);
        const slugHits = slugKey ? bySlug.get(slugKey) : null;
        const hits =
          exact && exact.length > 0 ? exact : slugHits && slugHits.length > 0 ? slugHits : null;
        if (hits && hits.length > 0) {
          const hasDup = hits.length > 1;
          const sorted = [...hits].sort((a, b) =>
            formatSkillRecordQualified(a, args.sources, hasDup).localeCompare(
              formatSkillRecordQualified(b, args.sources, hasDup),
            ),
          );
          const candidates = sorted.map((s) => formatSkillRecordQualified(s, args.sources, hasDup));
          return {
            matched: sorted,
            candidates,
            ambiguous: candidates.length > 1,
            qualifiedName: candidates.length === 1 ? candidates[0]! : candidates.join(" | "),
          };
        }
      }
      return null;
    };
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

  const targetReports: ExportRootAuditTargetReport[] = [];
  const allBrokenManagedLinks: ExportBrokenLinkItem[] = [];
  const allExternalDanglingLinks: ExportBrokenLinkItem[] = [];
  const allCollidingDirs: ExportCollidingItem[] = [];
  const allUnmanagedNewDirs: ExportUnmanagedNewDirItem[] = [];
  const allDirtyManagedCopies: ExportDirtyManagedCopyItem[] = [];

  const seenGlobalPaths = new Set<string>();

  for (const exp of args.exports) {
    const parsedExp = parseExportDirSpec(exp.dir, exp.mode, exp.writable);
    const resolvedDir = resolveHomePath(parsedExp.dir);
    const targetProfiles =
      exp.include_all || exp.include_non_default
        ? undefined
        : exp.profiles && exp.profiles.length > 0
          ? exp.profiles
          : args.hostProfiles;
    const targetSkillPool =
      targetProfiles && targetProfiles.length > 0
        ? filterCatalogSkills(effectiveSkills, targetProfiles)
        : effectiveSkills;
    const matchKnownActiveSkill = buildSkillLookupForPool(targetSkillPool);

    const dirStat = await fsp.stat(resolvedDir).catch(() => null);
    if (!dirStat?.isDirectory()) {
      targetReports.push({
        dir: exp.dir,
        resolvedDir,
        mode: parsedExp.mode,
        ...(parsedExp.writable ? { writable: true } : {}),
        exists: false,
        healthyManagedCount: 0,
        brokenManagedLinks: [],
        externalDanglingLinks: [],
        externalAliveLinks: [],
        collidingDirs: [],
        unmanagedNewDirs: [],
        dirtyManagedCopies: [],
        foreignFiles: [],
      });
      continue;
    }

    const entries = (await fsp.readdir(resolvedDir).catch(() => [] as string[])).sort();
    let healthyManagedCount = 0;
    const brokenManagedLinks: ExportBrokenLinkItem[] = [];
    const externalDanglingLinks: ExportBrokenLinkItem[] = [];
    const externalAliveLinks: Array<{ name: string; path: string; linkTarget: string }> = [];
    const collidingDirs: ExportCollidingItem[] = [];
    const unmanagedNewDirs: ExportUnmanagedNewDirItem[] = [];
    const dirtyManagedCopies: ExportDirtyManagedCopyItem[] = [];
    const foreignFiles: Array<{ name: string; path: string }> = [];

    for (const name of entries) {
      if (name.startsWith(".")) continue;
      const full = nodePath.join(resolvedDir, name);
      const isFirstSeen = !seenGlobalPaths.has(full);
      seenGlobalPaths.add(full);

      const lst = await fsp.lstat(full).catch(() => null);
      if (!lst) continue;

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
            name,
            path: full,
            linkTarget: rawLink,
            managedStoreLink: isManagedStore,
          };
          if (isManagedStore) {
            brokenManagedLinks.push(item);
            if (isFirstSeen) allBrokenManagedLinks.push(item);
          } else {
            externalDanglingLinks.push(item);
            if (isFirstSeen) allExternalDanglingLinks.push(item);
          }
          continue;
        }
        if (isManagedStore) {
          healthyManagedCount++;
          continue;
        }
        const known = matchKnownActiveSkill(name);
        if (known) {
          const col: ExportCollidingItem = {
            exportDir: resolvedDir,
            name,
            path: full,
            qualifiedName: known.qualifiedName,
            kind: "external_symlink",
            linkTarget: rawLink,
            rescueCommand: formatPushAdoptRescueCommand(full, name, known),
          };
          collidingDirs.push(col);
          if (isFirstSeen) allCollidingDirs.push(col);
        } else {
          externalAliveLinks.push({ name, path: full, linkTarget: rawLink });
        }
        continue;
      }

      if (lst.isDirectory()) {
        const copyInsp = await args.inspectManagedCopy(full);
        if (copyInsp.isManaged) {
          if (copyInsp.dirty) {
            const known = matchKnownActiveSkill(name);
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
              name,
              path: full,
              qualifiedName: qName,
              dirtyDetails: copyInsp.dirtyDetails,
              rescueCommand,
            };
            dirtyManagedCopies.push(dirtyItem);
            if (isFirstSeen) allDirtyManagedCopies.push(dirtyItem);

            const col: ExportCollidingItem = {
              exportDir: resolvedDir,
              name,
              path: full,
              qualifiedName: qName,
              kind: "dirty_managed_copy",
              dirtyDetails: copyInsp.dirtyDetails,
              rescueCommand,
            };
            collidingDirs.push(col);
            if (isFirstSeen) allCollidingDirs.push(col);
          } else {
            healthyManagedCount++;
          }
          continue;
        }

        const skillMdRaw = await fsp
          .readFile(nodePath.join(full, "SKILL.md"), "utf8")
          .catch(() => null);
        const hasSkillMd = skillMdRaw !== null;
        const fmName = skillMdRaw ? (parseSkillFrontmatter(skillMdRaw).name?.trim() ?? null) : null;
        const known = matchKnownActiveSkill(name, fmName);
        if (known) {
          const col: ExportCollidingItem = {
            exportDir: resolvedDir,
            name,
            path: full,
            qualifiedName: known.qualifiedName,
            kind: "plain_dir",
            rescueCommand: formatPushAdoptRescueCommand(full, name, known),
          };
          collidingDirs.push(col);
          if (isFirstSeen) allCollidingDirs.push(col);
        } else {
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
      const known = matchKnownActiveSkill(name);
      if (known) {
        const col: ExportCollidingItem = {
          exportDir: resolvedDir,
          name,
          path: full,
          qualifiedName: known.qualifiedName,
          kind: "plain_file",
          rescueCommand: known.ambiguous
            ? `ntn-skills doctor  # disambiguate <source>/<slug>: ${known.candidates.join(", ")}`
            : "ntn-skills doctor",
        };
        collidingDirs.push(col);
        if (isFirstSeen) allCollidingDirs.push(col);
      } else {
        foreignFiles.push({ name, path: full });
      }
    }

    targetReports.push({
      dir: exp.dir,
      resolvedDir,
      mode: parsedExp.mode,
      ...(parsedExp.writable ? { writable: true } : {}),
      exists: true,
      healthyManagedCount,
      brokenManagedLinks,
      externalDanglingLinks,
      externalAliveLinks,
      collidingDirs,
      unmanagedNewDirs,
      dirtyManagedCopies,
      foreignFiles,
    });
  }

  return {
    targets: targetReports,
    brokenManagedLinks: allBrokenManagedLinks,
    externalDanglingLinks: allExternalDanglingLinks,
    collidingDirs: allCollidingDirs,
    unmanagedNewDirs: allUnmanagedNewDirs,
    dirtyManagedCopies: allDirtyManagedCopies,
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
