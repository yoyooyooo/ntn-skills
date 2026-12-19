import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as nodePath from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  type CatalogEntry,
  ConflictError,
  type LibrarySnapshotState,
  type LoadedSkillResult,
  type LoadedSupportingFile,
  type SkillEntrypointResolution,
  type SkillPacketFileSummary,
  type SkillVisibility,
  type SyncLocalPendingSummary,
  collectSkillPacketInventory,
  disambiguateCatalogEntriesSourceSlugs,
  findSkillsCommand,
  formatCatalogEntryQualifiedName,
  formatLoadedSkillBlock,
  formatLoadedSourceBlock,
  formatSkillCatalogOverview,
  formatSkillFindResults,
  loadSkillCommand,
  loadSkillSupportingFilesEffect,
  makeCoreLiveLayer,
  matchesSourceFilter,
  normalizeSkillSlug,
  normalizeUuid,
  parseSkillFrontmatter,
  resolveCatalogEntryWithLineageOrFail,
  resolveEntrySourceInfo,
  resolveStorePaths,
  sha256Hex,
  splitScopedSkillTarget,
  statusCommand,
  syncCommand,
} from "@ntn-skills/core";
import { Clock, Effect } from "effect";
import { Type } from "typebox";
import {
  type UnmanagedLocalSkillEntry,
  discoverUnmanagedLocalSkills,
  formatLocalSkillFindLines,
  formatStandaloneSupportingFileBlock,
  hasActiveCatalogFileIdentity,
  hasActiveLocalFileIdentity,
  inspectManagedReadOnlyWriteGuard,
  isManagedExportDirOrLink,
  localSkillToLoadedResult,
  makeFileIdentityKey,
  makeLocalFileIdentityKey,
  parseDollarSkillReference,
} from "./local-and-guard.ts";
import { renderLoadedSkillBox, renderPendingSkillBox, skillLoadToolRenderers } from "./tui-view.ts";

const STALE_CATALOG_MS = 10 * 60 * 1000;
const PREFETCH_SETTLED_TTL_MS = 30_000;
const PREFETCH_SETTLED_MAX = 64;
const READ_LABEL_CACHE_MAX = 256;
const READ_LABEL_NEGATIVE_TTL_MS = 2_000;
const DISK_CATALOG_STAT_TTL_MS = 1_000;
const PENDING_WIDGET_KEY = "ntn-skills-pending";
export const SKILL_CONTEXT_CUSTOM_TYPE = "ntn-skills-context";
const STORE_LIB_SEG_RE = /^[0-9a-f]{8}$/i;
const STORE_SKILL_UUID_RE = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;
const STORE_REV_SEG_RE = /^(?:[0-9a-f]{16,64}|effrev-[A-Za-z0-9._-]+)$/i;
const CROSS_PLATFORM_STORE_SKILL_RE =
  /(?:^|[/\\])ntn-skills[/\\]store[/\\]([0-9a-f]{8})[/\\]([0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12})[/\\]([0-9a-f]{16,64}|effrev-[A-Za-z0-9._-]+)[/\\](.+)$/i;

const AUTOCOMPLETE_DOLLAR_RE =
  /(?:^|[\s([{"'‘“（【《「『〈\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}])\$([a-z0-9._/*-]*)$/iu;

const EXTRACT_DOLLAR_TOKEN_RE =
  /(?:^|(?<=[\s([{"'‘“（【《「『〈\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]))\$(?![0-9]+(?:[kmbt]|yr|mo|wk|hr|ms|s)(?=$|[^a-z0-9/-]))((?=[a-z0-9-]*[a-z])[a-z0-9]+(?:-[a-z0-9]+)*(?:\/(?:\*|(?:[A-Za-z0-9_]+(?:[._-][A-Za-z0-9_]+)*)(?:\/[A-Za-z0-9_]+(?:[._-][A-Za-z0-9_]+)*)*)?)?)(?=$|[\s.,;:!?)\]}>"'’”，。、；：！？）】》」』〉\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}])/gu;

export class EscapeCancelledError extends Error {
  readonly _tag = "EscapeCancelledError";
  constructor(skillName: string) {
    super(`Cancelled loading skill '$${skillName}' via Escape.`);
  }
}

export interface CatalogView {
  readonly updatedAt: string | null;
  readonly catalogEntries: ReadonlyArray<CatalogEntry>;
  readonly allProfileEntries?: ReadonlyArray<CatalogEntry>;
  readonly localSkillDirs: ReadonlyMap<string, string>;
}

export type SkillLoader = (
  name: string,
  lib: string | undefined,
  sig: AbortSignal,
  skillId?: string,
) => Promise<LoadedSkillResult>;

export interface PrefetchRunner {
  readonly load: SkillLoader;
  readonly syncIncremental: (immediate?: boolean) => Promise<void>;
  readonly readCatalogEntries: (cwd: string) => Promise<CatalogView>;
}

type InFlight = {
  key: string;
  promise: Promise<LoadedSkillResult>;
  waiters: Set<symbol>;
  ac: AbortController;
  settled: boolean;
};

type ResolvedItem = {
  identity: string;
  name: string;
  filePath: string;
  kind?: "skill" | "source";
  block?: string;
  alreadyLoaded: boolean;
};

interface SourceGroup {
  readonly libraryId: string;
  readonly slug: string;
  readonly name: string;
  readonly repoUrl: string | null;
  readonly members: CatalogEntry[];
}

function buildSourceGroups(entries: ReadonlyArray<CatalogEntry>): Map<string, SourceGroup> {
  const disambiguated = disambiguateCatalogEntriesSourceSlugs(entries);
  const groups = new Map<string, SourceGroup>();
  for (const e of disambiguated) {
    if (!e.enabled || e.skillId.startsWith("_router-")) continue;
    const info = resolveEntrySourceInfo(e);
    const slug = info.sourceSlug ?? "native";
    const groupName = info.sourceSlug ? (info.sourceName ?? info.sourceSlug) : "Notion Native";
    const repoUrl = info.sourceSlug ? e.originRepoUrl : null;
    const existing = groups.get(slug);
    if (existing) {
      existing.members.push(e);
    } else {
      groups.set(slug, {
        libraryId: e.libraryId,
        slug,
        name: groupName,
        repoUrl,
        members: [e],
      });
    }
  }
  for (const g of groups.values()) {
    g.members.sort((a, b) => a.name.localeCompare(b.name));
  }
  return groups;
}

function formatSkillSuggestionBadge(entry: CatalogEntry): string {
  const srcSlug = resolveEntrySourceInfo(entry).sourceSlug;
  const originLabel = srcSlug ? `skill · ${srcSlug}` : "skill · native";
  const extraScenes = entry.scenes.filter((s) => normalizeSkillSlug(s) !== srcSlug);
  return extraScenes.length > 0
    ? `[${originLabel} · ${extraScenes.join(",")}] `
    : `[${originLabel}] `;
}

export function makeInFlightKey(libraryId: string, skillId: string, effectiveRev: string): string {
  return `${normalizeUuid(libraryId)}:${normalizeUuid(skillId)}:${effectiveRev}`;
}

export function createPrefetchCoordinator(runner: PrefetchRunner) {
  const inFlight = new Map<string, InFlight>();
  const settledCache = new Map<string, { result: LoadedSkillResult; expiresAt: number }>();
  const ensureStarted = (e: CatalogEntry): InFlight => {
    const key = makeInFlightKey(e.libraryId, e.skillId, e.effectiveRev);
    const existing = inFlight.get(key);
    if (existing && !existing.settled) return existing;
    const now = Date.now();
    const cached = settledCache.get(key);
    if (cached) {
      if (cached.expiresAt > now) {
        return {
          key,
          promise: Promise.resolve(cached.result),
          waiters: new Set(),
          ac: new AbortController(),
          settled: true,
        };
      }
      settledCache.delete(key);
    }
    const ac = new AbortController();
    let promise: Promise<LoadedSkillResult>;
    try {
      promise = runner.load(e.name, e.libraryId, ac.signal, e.skillId);
    } catch (err) {
      promise = Promise.reject(err);
    }
    const rec: InFlight = { key, waiters: new Set(), ac, settled: false, promise };
    rec.promise.then(
      (res) => {
        rec.settled = true;
        if (inFlight.get(key) === rec) {
          inFlight.delete(key);
        }
        if (rec.ac.signal.aborted) return;
        const cacheKey =
          normalizeUuid(res.entry.libraryId) === normalizeUuid(e.libraryId) &&
          normalizeUuid(res.entry.skillId) === normalizeUuid(e.skillId)
            ? makeInFlightKey(res.entry.libraryId, res.entry.skillId, res.entry.effectiveRev)
            : key;
        if (settledCache.size >= PREFETCH_SETTLED_MAX) {
          const oldest = settledCache.keys().next().value;
          if (oldest !== undefined) settledCache.delete(oldest);
        }
        settledCache.set(cacheKey, {
          result: res,
          expiresAt: Date.now() + PREFETCH_SETTLED_TTL_MS,
        });
      },
      () => {
        rec.settled = true;
        if (inFlight.get(key) === rec) {
          inFlight.delete(key);
        }
      },
    );
    inFlight.set(key, rec);
    return rec;
  };
  return {
    prefetch(entry: CatalogEntry): void {
      ensureStarted(entry);
    },
    awaitSkill(entry: CatalogEntry, turnToken: symbol) {
      const rec = ensureStarted(entry);
      rec.waiters.add(turnToken);
      let rejectEsc!: (err: Error) => void;
      const escP = new Promise<never>((_r, rej) => {
        rejectEsc = rej;
      });
      const cancelWaiter = () => {
        if (!rec.waiters.delete(turnToken)) return;
        if (rec.waiters.size === 0 && !rec.settled) {
          rec.settled = true;
          inFlight.delete(rec.key);
          rec.ac.abort();
        }
        rejectEsc(new EscapeCancelledError(entry.name));
      };
      const promise = Promise.race([rec.promise, escP]).finally(() =>
        rec.waiters.delete(turnToken),
      );
      return { promise, cancelWaiter };
    },
  };
}

function escapeXmlText(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function stripCatalogFromSinglePrompt(text: string, targetName: string): string {
  const xmlName = escapeXmlText(targetName);
  if (!text || (!text.includes(targetName) && !text.includes(xmlName))) {
    return text;
  }
  const reXmlName = escapeRegExp(xmlName);
  const reRawName = escapeRegExp(targetName);
  const namePattern = reXmlName === reRawName ? reRawName : `(?:${reXmlName}|${reRawName})`;

  if (text.includes("<available_skills>")) {
    const skillEntryRe = new RegExp(
      `(?:^[ \t]*<skill>\\s*<name>${namePattern}<\\/name>[\\s\\S]*?^[ \t]*<\\/skill>[ \t]*(?:\\r?\\n|$)|[ \t]*<skill>\\s*<name>${namePattern}<\\/name>[\\s\\S]*?<\\/skill>[ \t]*\\r?\\n?)`,
      "gm",
    );
    let emptiedAvailableSkills = false;
    let changed = false;
    let next = text.replace(
      /<available_skills>([\s\S]*?)<\/available_skills>/g,
      (fullMatch, inner: string) => {
        const nextInner = inner.replace(skillEntryRe, "");
        if (nextInner === inner) return fullMatch;
        changed = true;
        if (!/<skill\b/.test(nextInner) && nextInner.trim() === "") {
          emptiedAvailableSkills = true;
          return "<available_skills></available_skills>";
        }
        return `<available_skills>${nextInner}</available_skills>`;
      },
    );
    if (!changed) return text;
    if (emptiedAvailableSkills) {
      next = next
        .replace(
          /(?:\r?\n){1,2}<skills>\s*(?:The following skills provide specialized instructions[\s\S]*?)?<available_skills><\/available_skills>\s*<\/skills>/g,
          "",
        )
        .replace(
          /^<skills>\s*(?:The following skills provide specialized instructions[\s\S]*?)?<available_skills><\/available_skills>\s*<\/skills>(?:\r?\n){0,2}/,
          "",
        )
        .replace(
          /(?:\r?\n){1,2}The following skills provide specialized instructions[\s\S]*?<available_skills><\/available_skills>/g,
          "",
        )
        .replace(/<available_skills><\/available_skills>\r?\n?/g, "");
    }
    return next;
  }

  if (text.includes("<skills>")) {
    const bulletRe = new RegExp(
      `^[ \t]*[-*][ \t]+(?:\\*\\*|\`)?${reRawName}(?:\\*\\*|\`)?(?=[ \t]*[:—(]|$).*?(?:\\r?\\n|$)`,
      "gm",
    );
    let emptiedSkills = false;
    let changed = false;
    let next = text.replace(/<skills>([\s\S]*?)<\/skills>/g, (fullMatch, inner: string) => {
      const nextInner = inner.replace(bulletRe, "");
      if (nextInner === inner) return fullMatch;
      changed = true;
      if (!/^[ \t]*[-*][ \t]+/m.test(nextInner) && nextInner.trim() === "") {
        emptiedSkills = true;
        return "<skills></skills>";
      }
      return `<skills>${nextInner}</skills>`;
    });
    if (!changed) return text;
    if (emptiedSkills) {
      next = next
        .replace(/(?:\r?\n){1,2}<skills><\/skills>/g, "")
        .replace(/^<skills><\/skills>(?:\r?\n){0,2}/, "");
    }
    return next;
  }

  return text;
}

export function stripCatalogSkillFromSystemPrompt(
  systemPrompt: string | undefined,
  routerName?: string,
): string | undefined;
export function stripCatalogSkillFromSystemPrompt(
  systemPrompt: string[],
  routerName?: string,
): string[];
export function stripCatalogSkillFromSystemPrompt(
  systemPrompt: string | string[] | undefined,
  routerName?: string,
): string | string[] | undefined;
export function stripCatalogSkillFromSystemPrompt(
  systemPrompt: string | string[] | undefined,
  routerName = "skill-catalog",
): string | string[] | undefined {
  const target = routerName.trim();
  if (!target || systemPrompt === undefined) return systemPrompt;
  if (typeof systemPrompt === "string") {
    return stripCatalogFromSinglePrompt(systemPrompt, target);
  }
  if (Array.isArray(systemPrompt)) {
    let changed = false;
    const next: string[] = [];
    for (const part of systemPrompt) {
      const stripped = stripCatalogFromSinglePrompt(part, target);
      if (stripped !== part) changed = true;
      if (stripped !== part && stripped.trim() === "") continue;
      next.push(stripped);
    }
    return changed ? next : systemPrompt;
  }
  return systemPrompt;
}

export function extractDollarSkillTokens(text: string): ReadonlyArray<string> {
  if (!text) return [];
  const stripped = text
    .replace(/(?<!`)(`{1,2})(?!`)([^\n]*?)(?<!`)\1(?!`)/g, " ")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/~~~[\s\S]*?~~~/g, " ")
    .replace(/(?:^|\n)[ \t]{0,3}(?:```|~~~)[\s\S]*$/g, "\n");
  const found = new Set<string>();
  for (const m of stripped.matchAll(EXTRACT_DOLLAR_TOKEN_RE)) if (m[1]) found.add(m[1]);
  return [...found];
}

async function isDistinctCwdAgentsRoot(cwd: string, homeDir: string): Promise<boolean> {
  const resolvedHome = nodePath.resolve(homeDir);
  const resolvedCwd = nodePath.resolve(cwd);
  if (resolvedCwd === resolvedHome) return false;
  const homeAgents = nodePath.join(resolvedHome, ".agents/skills");
  const cwdAgents = nodePath.join(resolvedCwd, ".agents/skills");
  if (cwdAgents === homeAgents) return false;
  const [realHome, realCwd, realHomeAgents, realCwdAgents] = await Promise.all([
    fsp.realpath(resolvedHome).catch(() => null),
    fsp.realpath(resolvedCwd).catch(() => null),
    fsp.realpath(homeAgents).catch(() => null),
    fsp.realpath(cwdAgents).catch(() => null),
  ]);
  if (realHome && realCwd && realHome === realCwd) return false;
  if (realHomeAgents && realCwdAgents && realHomeAgents === realCwdAgents) return false;
  return true;
}

async function isManagedExportSkillDir(dir: string): Promise<boolean> {
  const copyMarker = await fsp
    .stat(nodePath.join(dir, ".ntn-managed-copy.json"))
    .then((st) => st.isFile())
    .catch(() => false);
  if (copyMarker) return true;
  const lst = await fsp.lstat(dir).catch(() => null);
  if (!lst?.isSymbolicLink()) return false;
  const storeRoot = resolveStorePaths().storeRoot;
  const [realDir, realStoreRoot] = await Promise.all([
    fsp.realpath(dir).catch(() => null),
    fsp.realpath(storeRoot).catch(() => nodePath.resolve(storeRoot)),
  ]);
  if (!realDir) return false;
  return realDir === realStoreRoot || realDir.startsWith(`${realStoreRoot}${nodePath.sep}`);
}

async function scanLocalSkillDirs(cwd: string): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  const homeDir = process.env.HOME?.trim() || os.homedir();
  const includeCwdAgents = await isDistinctCwdAgentsRoot(cwd, homeDir);
  const roots = [
    nodePath.join(homeDir, ".agents/skills"),
    nodePath.join(homeDir, ".pi/agent/skills"),
    ...(includeCwdAgents ? [nodePath.join(cwd, ".agents/skills")] : []),
    nodePath.join(cwd, ".pi/skills"),
  ];
  for (const root of roots) {
    for (const e of await fsp.readdir(root, { withFileTypes: true }).catch(() => [])) {
      if (e.name.startsWith(".")) continue;
      const full = nodePath.join(root, e.name);
      const st = await fsp.stat(nodePath.join(full, "SKILL.md")).catch(() => null);
      if (st?.isFile()) map.set(e.name, full);
    }
  }
  return map;
}

const defaultRunCore = <A, E>(eff: Effect.Effect<A, E, any>): Promise<A> =>
  Effect.runPromise(eff.pipe(Effect.provide(makeCoreLiveLayer())) as Effect.Effect<A, E, never>);

function makeDefaultRunner(
  runCoreFn: <A, E>(eff: Effect.Effect<A, E, any>) => Promise<A> = defaultRunCore,
): PrefetchRunner {
  return {
    load: (name, libraryId, _sig, skillId) =>
      runCoreFn(
        loadSkillCommand({
          name,
          ...(skillId ? { skillId } : {}),
          ...(libraryId ? { libraryId } : {}),
        }),
      ),
    syncIncremental: async (immediate = false) => {
      await runCoreFn(syncCommand({ dedupeWindowMs: immediate ? 0 : 5_000 }));
    },
    readCatalogEntries: async (cwd) => {
      const localSkillDirs = await scanLocalSkillDirs(cwd);
      const raw = await fsp.readFile(resolveStorePaths().catalogPath, "utf8").catch(() => "");
      const doc = raw
        ? (JSON.parse(raw) as {
            updatedAt?: string;
            libraries?: Record<string, LibrarySnapshotState>;
            entries?: CatalogEntry[];
          })
        : null;
      const rawEntries = doc?.entries ?? [];
      const byLib = new Map<string, CatalogEntry[]>();
      for (const e of rawEntries) {
        const bucket = byLib.get(e.libraryId) ?? [];
        bucket.push(e);
        byLib.set(e.libraryId, bucket);
      }
      const hydratedEntries: CatalogEntry[] = [];
      for (const [libId, list] of byLib) {
        hydratedEntries.push(
          ...disambiguateCatalogEntriesSourceSlugs(list, doc?.libraries?.[libId]?.sources),
        );
      }
      const allProfRaw = await runCoreFn(findSkillsCommand({ allProfiles: true })).catch(
        () => hydratedEntries,
      );
      const allProfileEntries = disambiguateCatalogEntriesSourceSlugs(allProfRaw);
      return {
        updatedAt: doc?.updatedAt ?? null,
        catalogEntries: hydratedEntries,
        allProfileEntries,
        localSkillDirs,
      };
    },
  };
}

function formatSkillBlock(
  name: string,
  dir: string,
  md: string,
  reqs?: Record<string, string>,
  qualifiedName?: string,
  resolvedFromAlias?: string,
  supportingFiles?: ReadonlyArray<LoadedSupportingFile>,
  packetFiles?: ReadonlyArray<SkillPacketFileSummary>,
  entrypointResolution?: SkillEntrypointResolution,
): string {
  return formatLoadedSkillBlock({
    name,
    dir,
    markdown: md,
    ...(reqs ? { requiresPaths: reqs } : {}),
    ...(qualifiedName ? { qualifiedName } : {}),
    ...(resolvedFromAlias ? { resolvedFromAlias } : {}),
    ...(packetFiles ? { packetFiles } : {}),
    ...(entrypointResolution ? { entrypointResolution } : {}),
    ...(supportingFiles && supportingFiles.length > 0 ? { supportingFiles } : {}),
  });
}

function formatDuplicateSkillConflictMessage(err: ConflictError, prefixDollar = false): string {
  const candidates = (err.details ?? []).filter((d) => d.trim().length > 0);
  if (candidates.length === 0) return err.message;
  const sig = prefixDollar ? "$<source>/<skill>" : "<source>/<skill>";
  const rendered = candidates.map((c) => (prefixDollar ? `$${c}` : c)).join(", ");
  const sample = prefixDollar ? `$${candidates[0]}` : `skill_load({ name: "${candidates[0]}" })`;
  return `Multiple active skills match (${rendered}); specify '${sig}' explicitly (e.g. ${sample}).`;
}

function collectDuplicateSlugWarnings(entries: ReadonlyArray<CatalogEntry>): string[] {
  const disambiguated = disambiguateCatalogEntriesSourceSlugs(entries);
  const bySlug = new Map<string, string[]>();
  for (const e of disambiguated) {
    if (!e.enabled) continue;
    const slug = normalizeSkillSlug(e.name) || e.name.toLowerCase();
    const qName = formatCatalogEntryQualifiedName(e, true);
    const list = bySlug.get(slug) ?? [];
    if (!list.includes(qName)) list.push(qName);
    bySlug.set(slug, list);
  }
  const warnings: string[] = [];
  for (const [slug, candidates] of [...bySlug.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (candidates.length > 1) {
      warnings.push(
        `Duplicate active skill '${slug}': ${candidates.sort().join(", ")} (disambiguate via $<source>/${slug})`,
      );
    }
  }
  return warnings;
}

function formatLocalPendingStatusLines(pending: {
  readonly unmanagedNewSkills: ReadonlyArray<{ readonly name: string }>;
  readonly collidingExportDirs: ReadonlyArray<{
    readonly name: string;
    readonly qualifiedName?: string;
    readonly collisionClass?: "same_origin_unpacked" | "foreign_occupant";
    readonly rescueCommand?: string | null;
    readonly remediation?: string;
  }>;
  readonly dirtyManagedCopies?: ReadonlyArray<{
    readonly name: string;
    readonly qualifiedName?: string;
    readonly rescueCommand: string;
  }>;
  readonly shadowingExportDirs?: ReadonlyArray<{
    readonly name: string;
    readonly frontmatterName: string;
    readonly shadowedCandidates: ReadonlyArray<string>;
    readonly remediation: string;
  }>;
  readonly danglingLinks: ReadonlyArray<{ readonly name: string }>;
}): string[] {
  const lines: string[] = [];
  if (pending.unmanagedNewSkills.length > 0) {
    const names = pending.unmanagedNewSkills
      .slice(0, 5)
      .map((u) => u.name)
      .join(", ");
    lines.push(
      `localPending.unmanagedNewSkills (${pending.unmanagedNewSkills.length}): ${names} -> import via 'ntn-skills new --pending --discoverable'`,
    );
  }
  if (pending.collidingExportDirs.length > 0) {
    const sameOrigin = pending.collidingExportDirs.filter(
      (c) => c.collisionClass !== "foreign_occupant",
    );
    if (sameOrigin.length > 0) {
      const names = sameOrigin
        .slice(0, 5)
        .map((c) => (c.qualifiedName ? `${c.name}->${c.qualifiedName}` : c.name))
        .join(", ");
      const sampleAction = sameOrigin[0]?.rescueCommand
        ? `rescue via '${sameOrigin[0].rescueCommand}'`
        : (sameOrigin[0]?.remediation ?? "inspect via 'ntn-skills doctor'");
      lines.push(
        `localPending.collidingExportDirs (${sameOrigin.length}): ${names} -> ${sampleAction}`,
      );
    }
    const foreignOcc = pending.collidingExportDirs.filter(
      (c) => c.collisionClass === "foreign_occupant",
    );
    if (foreignOcc.length > 0) {
      const names = foreignOcc
        .slice(0, 5)
        .map((c) => (c.qualifiedName ? `${c.name}->${c.qualifiedName}` : c.name))
        .join(", ");
      const remediation =
        foreignOcc[0]?.remediation ?? "relocate foreign occupant or configure exclude";
      lines.push(
        `localPending.collidingExportDirs (foreign_occupant, ${foreignOcc.length}): ${names} -> ${remediation}`,
      );
    }
  }
  if (pending.dirtyManagedCopies && pending.dirtyManagedCopies.length > 0) {
    const names = pending.dirtyManagedCopies
      .slice(0, 5)
      .map((d) => (d.qualifiedName ? `${d.name}->${d.qualifiedName}` : d.name))
      .join(", ");
    lines.push(
      `localPending.dirtyManagedCopies (${pending.dirtyManagedCopies.length}): ${names} -> rescue via '${pending.dirtyManagedCopies[0]!.rescueCommand}'`,
    );
  }
  if (pending.shadowingExportDirs && pending.shadowingExportDirs.length > 0) {
    const names = pending.shadowingExportDirs
      .slice(0, 5)
      .map((s) => `${s.name}[name="${s.frontmatterName}"]->${s.shadowedCandidates.join("|")}`)
      .join(", ");
    lines.push(
      `localPending.shadowingExportDirs (${pending.shadowingExportDirs.length}) [name_shadowing]: ${names} -> ${pending.shadowingExportDirs[0]!.remediation}`,
    );
  }
  if (pending.danglingLinks.length > 0) {
    const names = pending.danglingLinks
      .slice(0, 5)
      .map((d) => d.name)
      .join(", ");
    lines.push(
      `localPending.danglingLinks (${pending.danglingLinks.length}): ${names} -> inspect via 'ntn-skills doctor'`,
    );
  }
  return lines;
}

function sanitizeReadSkillLabel(raw: string): string {
  return raw
    .replace(/\p{Control}+/gu, " ")
    .replace(/[\\/]+/g, "-")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeReadTargetPath(rawPath: string, cwd?: string): string | null {
  let cleaned = rawPath.replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, " ").trim();
  if (cleaned.startsWith("@")) cleaned = cleaned.slice(1).trim();
  if (!cleaned) return null;
  const home = process.env.HOME?.trim() || os.homedir();
  if (cleaned === "~") {
    cleaned = home;
  } else if (cleaned.startsWith("~/") || cleaned.startsWith("~\\")) {
    cleaned = nodePath.join(home, cleaned.slice(2));
  }
  return nodePath.isAbsolute(cleaned)
    ? nodePath.resolve(cleaned)
    : nodePath.resolve(cwd || process.cwd(), cleaned);
}

function readSkillFrontmatterNameSync(absSkillMdPath: string): string | null {
  let fd: number | null = null;
  try {
    fd = fs.openSync(absSkillMdPath, "r");
    const buf = Buffer.allocUnsafe(32768);
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
    if (bytesRead <= 0) return null;
    const head = buf.subarray(0, bytesRead).toString("utf8");
    const parsed = parseSkillFrontmatter(head);
    if (parsed.hasFrontmatter && parsed.name) {
      const clean = sanitizeReadSkillLabel(parsed.name);
      if (clean.length > 0 && clean !== "." && clean !== "..") return clean;
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close errors
      }
    }
  }
}

function getActiveLoadedIdentities(ctx: ExtensionContext): Set<string> {
  const out = new Set<string>();
  for (const m of ctx.sessionManager?.buildSessionContext?.()?.messages ?? []) {
    const det = m?.details as { identities?: unknown; identity?: unknown } | undefined;
    if (!det || typeof det !== "object") continue;
    const isCustom = m.role === "custom" && m.customType === SKILL_CONTEXT_CUSTOM_TYPE;
    if ((isCustom || m.role === "toolResult") && Array.isArray(det.identities)) {
      for (const id of det.identities) if (typeof id === "string") out.add(id);
    }
    if (m.role === "toolResult" && typeof det.identity === "string") {
      out.add(det.identity);
    }
  }
  return out;
}

async function resolveLocalDir(
  name: string,
  dir: string,
  active: Set<string>,
  reqs?: Record<string, string>,
  subpath?: string,
): Promise<ResolvedItem | null> {
  if (await isManagedExportDirOrLink(dir)) return null;
  const md = await fsp.readFile(nodePath.join(dir, "SKILL.md"), "utf8").catch(() => null);
  if (md === null) return null;
  const real = await fsp.realpath(dir).catch(() => nodePath.resolve(dir));
  const inv = await collectSkillPacketInventory(real, name).catch(() => ({
    packetFiles: [] as ReadonlyArray<SkillPacketFileSummary>,
    entrypointResolution: { kind: "none" as const, candidates: [] as ReadonlyArray<string> },
  }));
  const revHash = sha256Hex(
    `${md}\u0000${inv.packetFiles.map((f) => `${f.path}:${f.sizeBytes}:${f.executable}`).join("|")}`,
  ).slice(0, 16);

  if (subpath) {
    const loadedFiles = await Effect.runPromise(
      loadSkillSupportingFilesEffect({
        storeDir: real,
        qualifiedName: name,
        files: [subpath],
      }),
    );
    const sf = loadedFiles[0];
    if (!sf) return null;
    const identity = makeLocalFileIdentityKey(real, revHash, sf.path);
    const already = hasActiveLocalFileIdentity(active, real, revHash, sf.path);
    const fp = nodePath.join(dir, ...sf.path.split("/"));
    return {
      identity,
      name: `${name}/${sf.path}`,
      filePath: fp,
      kind: "skill",
      ...(already
        ? {}
        : {
            block: formatStandaloneSupportingFileBlock({
              skillName: name,
              dir,
              path: sf.path,
              content: sf.content,
            }),
          }),
      alreadyLoaded: already,
    };
  }

  const filePath = nodePath.join(dir, "SKILL.md");
  const identity = makeLocalFileIdentityKey(real, revHash, "SKILL.md");
  if (hasActiveLocalFileIdentity(active, real, revHash, "SKILL.md")) {
    return { identity, name, filePath, kind: "skill", alreadyLoaded: true };
  }
  return {
    identity,
    name,
    filePath,
    kind: "skill",
    block: formatSkillBlock(
      name,
      dir,
      md,
      reqs,
      undefined,
      undefined,
      undefined,
      inv.packetFiles,
      inv.entrypointResolution,
    ),
    alreadyLoaded: false,
  };
}

export function registerNtnSkillsExtension(
  pi: ExtensionAPI,
  customRunner?: PrefetchRunner,
  customCoreLayer?: any,
): void {
  const runCore = <A, E>(eff: Effect.Effect<A, E, any>): Promise<A> =>
    Effect.runPromise(
      eff.pipe(Effect.provide(customCoreLayer ?? makeCoreLiveLayer())) as Effect.Effect<
        A,
        E,
        never
      >,
    );
  const runner = customRunner ?? makeDefaultRunner(runCore);
  const coordinator = createPrefetchCoordinator(runner);
  let tuiAutocompleteInstalled = false;
  let pending: { tokensKey: string; items: ResolvedItem[] } | null = null;
  let activeStreamInjections: Array<{
    tokensKey: string;
    message: NonNullable<ReturnType<typeof buildCustomInjectionMessage>>;
  }> = [];
  const knownSkillNamesById = new Map<string, string>();
  const readLabelCache = new Map<string, { label: string | null; expiresAtMs: number }>();
  let cachedStoreRootPair: { configured: string; real: string | null } | null = null;
  let diskCatalogNameCache: {
    catalogPath: string;
    mtimeMs: number;
    checkedAtMs: number;
    bySkillId: Map<string, string>;
  } | null = null;

  const indexCatalogSkillNames = (entries: ReadonlyArray<CatalogEntry>) => {
    for (const e of entries) {
      const clean = sanitizeReadSkillLabel(normalizeSkillSlug(e.name) || e.name);
      if (clean) knownSkillNamesById.set(normalizeUuid(e.skillId), clean);
    }
  };

  const readCatalogSkillNamesFromDiskSync = (): Map<string, string> => {
    const catalogPath = resolveStorePaths().catalogPath;
    const nowMs = Date.now();
    if (
      diskCatalogNameCache &&
      diskCatalogNameCache.catalogPath === catalogPath &&
      nowMs - diskCatalogNameCache.checkedAtMs < DISK_CATALOG_STAT_TTL_MS
    ) {
      return diskCatalogNameCache.bySkillId;
    }
    try {
      const st = fs.statSync(catalogPath);
      if (
        diskCatalogNameCache &&
        diskCatalogNameCache.catalogPath === catalogPath &&
        diskCatalogNameCache.mtimeMs === st.mtimeMs
      ) {
        diskCatalogNameCache.checkedAtMs = nowMs;
        return diskCatalogNameCache.bySkillId;
      }
      const raw = fs.readFileSync(catalogPath, "utf8");
      const doc = JSON.parse(raw) as {
        entries?: Array<{ skillId?: string; name?: string }>;
        libraries?: Record<string, { skills?: Record<string, { id?: string; name?: string }> }>;
      };
      const bySkillId = new Map<string, string>();
      for (const lib of Object.values(doc.libraries ?? {})) {
        for (const [sid, sk] of Object.entries(lib?.skills ?? {})) {
          if (typeof sk?.name === "string") {
            const clean = sanitizeReadSkillLabel(normalizeSkillSlug(sk.name) || sk.name);
            if (clean) bySkillId.set(normalizeUuid(sk.id || sid), clean);
          }
        }
      }
      for (const e of doc.entries ?? []) {
        if (typeof e?.skillId === "string" && typeof e?.name === "string") {
          const clean = sanitizeReadSkillLabel(normalizeSkillSlug(e.name) || e.name);
          if (clean) bySkillId.set(normalizeUuid(e.skillId), clean);
        }
      }
      diskCatalogNameCache = { catalogPath, mtimeMs: st.mtimeMs, checkedAtMs: nowMs, bySkillId };
      return bySkillId;
    } catch {
      diskCatalogNameCache = {
        catalogPath,
        mtimeMs: -1,
        checkedAtMs: nowMs,
        bySkillId: new Map(),
      };
      return new Map();
    }
  };

  const resolveRealStoreRootCached = (configuredStoreRoot: string): string | null => {
    if (cachedStoreRootPair && cachedStoreRootPair.configured === configuredStoreRoot) {
      return cachedStoreRootPair.real;
    }
    let real: string | null = null;
    try {
      real = fs.realpathSync(configuredStoreRoot);
    } catch {
      real = null;
    }
    cachedStoreRootPair = { configured: configuredStoreRoot, real };
    return real;
  };

  const rewriteStoreSkillReadArgs = (
    rawArgs: unknown,
    cwd?: string,
  ): Record<string, unknown> | null => {
    if (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs)) return null;
    const argsObj = rawArgs as Record<string, unknown>;
    const hasFilePath = typeof argsObj.file_path === "string";
    const rawPath = hasFilePath
      ? (argsObj.file_path as string)
      : typeof argsObj.path === "string"
        ? (argsObj.path as string)
        : null;
    if (!rawPath) return null;
    const absPath = normalizeReadTargetPath(rawPath, cwd);

    let cacheKey = absPath ?? rawPath.trim();
    let skillIdSeg = "";
    let revSeg = "";
    let syntheticParentDir = "";
    let diskProbePath: string | null = null;
    const storePaths = resolveStorePaths();
    const configuredStoreRoot = nodePath.resolve(storePaths.storeRoot);
    const configuredByNameRoot = nodePath.resolve(storePaths.byNameRoot);
    const configuredBySourceRoot = nodePath.resolve(storePaths.bySourceRoot);
    let relInsideRev = "SKILL.md";

    if (absPath) {
      if (absPath.startsWith(`${configuredByNameRoot}${nodePath.sep}`)) {
        const rel = nodePath.relative(configuredByNameRoot, absPath);
        if (rel && !rel.startsWith("..")) {
          const syntheticByName = nodePath.join(storePaths.homeDir, "skills", rel);
          return hasFilePath
            ? { ...argsObj, file_path: syntheticByName }
            : { ...argsObj, path: syntheticByName };
        }
      }
      if (absPath.startsWith(`${configuredBySourceRoot}${nodePath.sep}`)) {
        const rel = nodePath.relative(configuredBySourceRoot, absPath);
        if (rel && !rel.startsWith("..")) {
          const syntheticBySource = nodePath.join(storePaths.homeDir, "skills", rel);
          return hasFilePath
            ? { ...argsObj, file_path: syntheticBySource }
            : { ...argsObj, path: syntheticBySource };
        }
      }

      const parts = absPath.split(nodePath.sep);
      for (let i = 3; i < parts.length - 1; i++) {
        const libSeg = parts[i - 2] ?? "";
        const candSkillId = parts[i - 1] ?? "";
        const candRev = parts[i] ?? "";
        if (
          STORE_LIB_SEG_RE.test(libSeg) &&
          STORE_SKILL_UUID_RE.test(candSkillId) &&
          STORE_REV_SEG_RE.test(candRev)
        ) {
          const maybeStoreDir = parts.slice(0, i - 2).join(nodePath.sep) || nodePath.sep;
          const storeSeg = nodePath.basename(maybeStoreDir);
          const storeParentSeg = nodePath.basename(nodePath.dirname(maybeStoreDir));
          const matchesConfiguredStore =
            maybeStoreDir === configuredStoreRoot ||
            (() => {
              const realStoreRoot = resolveRealStoreRootCached(configuredStoreRoot);
              return realStoreRoot !== null && maybeStoreDir === realStoreRoot;
            })();
          const matchesNtnStoreAncestry = storeSeg === "store" && storeParentSeg === "ntn-skills";
          if (matchesConfiguredStore || matchesNtnStoreAncestry) {
            skillIdSeg = candSkillId;
            revSeg = candRev;
            relInsideRev = parts.slice(i + 1).join(nodePath.sep) || "SKILL.md";
            syntheticParentDir = parts.slice(0, i).join(nodePath.sep);
            const revRootDir = parts.slice(0, i + 1).join(nodePath.sep);
            diskProbePath = nodePath.join(revRootDir, "SKILL.md");
            cacheKey = `store:${maybeStoreDir}:${libSeg}:${candSkillId}:${candRev}`;
            break;
          }
        }
      }
    }

    if (!skillIdSeg) {
      const crossMatch = rawPath.trim().match(CROSS_PLATFORM_STORE_SKILL_RE);
      if (!crossMatch) return null;
      skillIdSeg = crossMatch[2]!;
      revSeg = crossMatch[3]!;
      relInsideRev = crossMatch[4]!.replace(/[/\\]+/g, nodePath.sep);
      syntheticParentDir = nodePath.join(configuredStoreRoot, crossMatch[1]!, skillIdSeg);
      cacheKey = `xplat:${crossMatch[1]}:${skillIdSeg}:${revSeg}`;
    }

    const nowMs = Date.now();
    const cachedEntry = readLabelCache.get(cacheKey);
    let resolvedLabel: string | null;
    if (cachedEntry && nowMs < cachedEntry.expiresAtMs) {
      readLabelCache.delete(cacheKey);
      readLabelCache.set(cacheKey, cachedEntry);
      resolvedLabel = cachedEntry.label;
    } else {
      const normSkillId = normalizeUuid(skillIdSeg);
      resolvedLabel =
        (diskProbePath ? readSkillFrontmatterNameSync(diskProbePath) : null) ??
        knownSkillNamesById.get(normSkillId) ??
        readCatalogSkillNamesFromDiskSync().get(normSkillId) ??
        null;
      if (readLabelCache.size >= READ_LABEL_CACHE_MAX) {
        const oldest = readLabelCache.keys().next().value;
        if (oldest !== undefined) readLabelCache.delete(oldest);
      }
      readLabelCache.set(cacheKey, {
        label: resolvedLabel,
        expiresAtMs: resolvedLabel ? Number.POSITIVE_INFINITY : nowMs + READ_LABEL_NEGATIVE_TTL_MS,
      });
    }
    if (!resolvedLabel || resolvedLabel === revSeg) return null;

    const syntheticPath = nodePath.join(syntheticParentDir, resolvedLabel, relInsideRev);
    return hasFilePath
      ? { ...argsObj, file_path: syntheticPath }
      : { ...argsObj, path: syntheticPath };
  };

  pi.registerMessageRenderer?.(SKILL_CONTEXT_CUSTOM_TYPE, renderLoadedSkillBox);
  pi.registerToolRenderer?.((toolName, next) => {
    if (toolName !== "read") return next();
    const base = next();
    if (!base?.renderCall) return base;
    return {
      ...base,
      renderCall(rawArgs, theme, context) {
        if (!context?.expanded) {
          const rewritten = rewriteStoreSkillReadArgs(rawArgs, context?.cwd);
          if (rewritten) {
            return base.renderCall!(rewritten, theme, context);
          }
        }
        return base.renderCall!(rawArgs, theme, context);
      },
    };
  });

  pi.on("tool_call", (event, ctx) =>
    inspectManagedReadOnlyWriteGuard({
      toolName: event.toolName,
      input: event.input,
      cwd: ctx.cwd,
      lookupSkillNameById: (normId) =>
        knownSkillNamesById.get(normId) ?? readCatalogSkillNamesFromDiskSync().get(normId),
    }),
  );

  const buildCustomInjectionMessage = (
    items: ReadonlyArray<ResolvedItem>,
    ctx: ExtensionContext,
  ) => {
    if (items.length === 0) return undefined;
    const active = getActiveLoadedIdentities(ctx);
    const seenToInject = new Set<string>();
    const seenLoaded = new Set<string>();
    const toInject: ResolvedItem[] = [];
    const loaded: ResolvedItem[] = [];
    for (const item of items) {
      if (!item.alreadyLoaded && !active.has(item.identity) && item.block) {
        if (!seenToInject.has(item.identity)) {
          seenToInject.add(item.identity);
          toInject.push(item);
        }
      } else if (!seenLoaded.has(item.identity)) {
        seenLoaded.add(item.identity);
        loaded.push(item);
      }
    }
    if (ctx.mode === "tui" && loaded.length > 0) {
      const names = loaded.map((i) => i.name).join(", ");
      ctx.ui.notify(`ntn-skills: already in context — ${names}`, "info");
    }
    if (toInject.length === 0) return undefined;
    const entries = toInject.map((i) => ({
      name: i.name,
      filePath: i.filePath,
      ...(i.kind ? { kind: i.kind } : {}),
    }));
    const identities = toInject.map((i) => i.identity);
    const skills = toInject.map((i) => i.name);
    const content = toInject.map((i) => i.block!).join("\n\n");
    return {
      customType: SKILL_CONTEXT_CUSTOM_TYPE,
      content,
      display: ctx.mode === "tui",
      details: { identities, skills, entries },
    };
  };

  const resolveAllProfileEntriesForSnap = async (
    snap: CatalogView,
  ): Promise<ReadonlyArray<CatalogEntry>> => {
    if (snap.allProfileEntries && snap.allProfileEntries.length > 0) {
      return disambiguateCatalogEntriesSourceSlugs(snap.allProfileEntries);
    }
    if (customCoreLayer || !customRunner) {
      const fetched = await runCore(findSkillsCommand({ allProfiles: true })).catch(() => null);
      if (fetched && fetched.length > 0) {
        return disambiguateCatalogEntriesSourceSlugs(fetched);
      }
    }
    return disambiguateCatalogEntriesSourceSlugs(snap.catalogEntries);
  };

  const tryReadOfflineSnapshotResult = async (
    ce: CatalogEntry,
    resolvedFromAlias?: string,
  ): Promise<LoadedSkillResult | null> => {
    if (!ce.materializedPath) return null;
    const realDir = await fsp.realpath(ce.materializedPath).catch(() => ce.materializedPath!);
    const mdPath = nodePath.join(realDir, "SKILL.md");
    const md = await fsp.readFile(mdPath, "utf8").catch(() => null);
    if (md === null) return null;
    return {
      entry: ce,
      storeDir: realDir,
      displayDir: realDir,
      skillMarkdownPath: mdPath,
      skillMarkdown: md,
      requiresPaths: {},
      ...(resolvedFromAlias ? { resolvedFromAlias } : {}),
    };
  };

  const prepareDollarSkills = async (text: string, ctx: ExtensionContext, interactive: boolean) => {
    const names = extractDollarSkillTokens(text);
    if (names.length === 0) return { ok: true as const, items: [] as ResolvedItem[] };
    const isTui = interactive && ctx.mode === "tui";
    const showPending = (n: string, stage: string, kind: "skill" | "source" = "skill") =>
      isTui &&
      ctx.ui.setWidget?.(PENDING_WIDGET_KEY, (_t, th) => renderPendingSkillBox(n, stage, th, kind));
    const clearPending = () => {
      if (!isTui) return;
      ctx.ui.setWidget?.(PENDING_WIDGET_KEY, undefined);
      ctx.ui.setStatus("ntn-skills", undefined);
    };

    const turnToken = Symbol("ntn-skill-turn");
    const activeIds = getActiveLoadedIdentities(ctx);
    let snap = await runner.readCatalogEntries(ctx.cwd);
    indexCatalogSkillNames(snap.catalogEntries);
    if (snap.allProfileEntries) indexCatalogSkillNames(snap.allProfileEntries);
    let entriesView = disambiguateCatalogEntriesSourceSlugs(snap.catalogEntries);
    let allProfileView = await resolveAllProfileEntriesForSnap(snap);
    let sourceGroups = buildSourceGroups(entriesView);
    let allProfileSourceGroups = buildSourceGroups(allProfileView);
    const seenTurnIds = new Set<string>();
    const items: ResolvedItem[] = [];
    const pushUniqueItem = (item: ResolvedItem) => {
      if (seenTurnIds.has(item.identity)) return;
      seenTurnIds.add(item.identity);
      items.push(item);
    };
    const emitNonTuiDiagnostic = (rawToken: string, detail: string) => {
      if (process.env.NTN_SKILLS_QUIET !== "1") {
        console.error(`[ntn-skills] Diagnostic ($${rawToken}): ${detail}`);
      }
      const identity = `diag:${rawToken}:${sha256Hex(detail).slice(0, 12)}`;
      pushUniqueItem({
        identity,
        name: `$${rawToken} (diagnostic)`,
        filePath: "",
        block: `<skill-resolution-diagnostic token="$${rawToken}">\n${detail}\n</skill-resolution-diagnostic>`,
        alreadyLoaded: activeIds.has(identity),
      });
    };
    const refreshViewsAfterSync = async () => {
      snap = await runner.readCatalogEntries(ctx.cwd);
      indexCatalogSkillNames(snap.catalogEntries);
      if (snap.allProfileEntries) indexCatalogSkillNames(snap.allProfileEntries);
      entriesView = disambiguateCatalogEntriesSourceSlugs(snap.catalogEntries);
      allProfileView = await resolveAllProfileEntriesForSnap(snap);
      sourceGroups = buildSourceGroups(entriesView);
      allProfileSourceGroups = buildSourceGroups(allProfileView);
    };

    const resolveSourceGroupItem = (group: SourceGroup): ResolvedItem => {
      const revSignature = sha256Hex(
        group.members.map((m) => `${m.skillId}:${m.effectiveRev}`).join("|"),
      ).slice(0, 16);
      const identity = `source:${normalizeUuid(group.libraryId)}:${group.slug}:${revSignature}`;
      const bySourceDir = nodePath.join(resolveStorePaths().bySourceRoot, group.slug);
      const displayName = `${group.slug} (${group.members.length} skill${group.members.length === 1 ? "" : "s"})`;
      if (activeIds.has(identity)) {
        return {
          identity,
          name: displayName,
          filePath: bySourceDir,
          kind: "source",
          alreadyLoaded: true,
        };
      }
      const block = formatLoadedSourceBlock({
        sourceSlug: group.slug,
        sourceName: group.name,
        repoUrl: group.repoUrl,
        bySourceDir,
        members: group.members,
      });
      return {
        identity,
        name: displayName,
        filePath: bySourceDir,
        kind: "source",
        block,
        alreadyLoaded: false,
      };
    };

    const findSourceGroup = (
      rawSource: string,
      pool: Map<string, SourceGroup> = sourceGroups,
    ): SourceGroup | undefined => {
      const qLower = rawSource.trim().toLowerCase();
      const qSlug = normalizeSkillSlug(rawSource);
      return (
        pool.get(qLower) ??
        (qSlug ? pool.get(qSlug) : undefined) ??
        [...pool.values()].find(
          (g) => g.name.toLowerCase() === qLower || normalizeSkillSlug(g.name) === qSlug,
        )
      );
    };

    const resolveEntryWithConflict = async (
      pool: ReadonlyArray<CatalogEntry>,
      target: string,
      canonicalOnly = false,
    ): Promise<
      | {
          readonly kind: "ok";
          readonly entry: CatalogEntry | null;
          readonly resolvedFromAlias?: string;
        }
      | { readonly kind: "conflict"; readonly message: string }
    > => {
      try {
        const found = await Effect.runPromise(
          resolveCatalogEntryWithLineageOrFail({
            entries: pool,
            target,
            ...(canonicalOnly ? { canonicalOnly: true } : {}),
          }),
        );
        return {
          kind: "ok",
          entry: found?.entry ?? null,
          ...(found?.resolvedFromAlias ? { resolvedFromAlias: found.resolvedFromAlias } : {}),
        };
      } catch (err) {
        if (err instanceof ConflictError && err.kind === "duplicate_name") {
          return {
            kind: "conflict",
            message: formatDuplicateSkillConflictMessage(err, true),
          };
        }
        throw err;
      }
    };

    let unmanagedLocals = await discoverUnmanagedLocalSkills(ctx.cwd);
    const origRefreshViews = refreshViewsAfterSync;
    const refreshAllViews = async () => {
      await origRefreshViews();
      unmanagedLocals = await discoverUnmanagedLocalSkills(ctx.cwd);
    };

    const loadCatalogEntry = async (
      ce: CatalogEntry,
      rawTokenLabel: string,
      resolvedFromAlias?: string,
      subpath?: string,
    ): Promise<ResolvedItem | null> => {
      const targetRel = subpath
        ? subpath.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "")
        : "SKILL.md";
      const preIdentity = makeFileIdentityKey(ce.libraryId, ce.skillId, ce.effectiveRev, targetRel);
      if (
        !subpath &&
        hasActiveCatalogFileIdentity(
          activeIds,
          ce.libraryId,
          ce.skillId,
          ce.effectiveRev,
          "SKILL.md",
        )
      ) {
        const fp = ce.materializedPath ? nodePath.join(ce.materializedPath, "SKILL.md") : "";
        return {
          identity: preIdentity,
          name: ce.name,
          filePath: fp,
          kind: "skill",
          alreadyLoaded: true,
        };
      }
      const handle = coordinator.awaitSkill(ce, turnToken);
      let unsubEsc: (() => void) | undefined;
      if (isTui) {
        showPending(subpath ? `${ce.name}/${subpath}` : ce.name, "fetching…", "skill");
        unsubEsc = ctx.ui.onTerminalInput((d) => {
          if (d !== "\x1b") return undefined;
          handle.cancelWaiter();
          return { consume: true };
        });
      }
      try {
        const r = await handle.promise.catch(async (loadErr) => {
          if (loadErr instanceof EscapeCancelledError) throw loadErr;
          const offlineSnap = await tryReadOfflineSnapshotResult(ce, resolvedFromAlias);
          if (offlineSnap) return offlineSnap;
          throw loadErr;
        });
        const dispDir = r.displayDir || r.storeDir;
        const qName = formatCatalogEntryQualifiedName(r.entry);

        if (subpath) {
          const loadedFiles = await Effect.runPromise(
            loadSkillSupportingFilesEffect({
              storeDir: r.storeDir,
              qualifiedName: qName,
              files: [subpath],
            }),
          );
          const sf = loadedFiles[0];
          if (!sf) return null;
          const subId = makeFileIdentityKey(
            r.entry.libraryId,
            r.entry.skillId,
            r.entry.effectiveRev,
            sf.path,
          );
          const already = hasActiveCatalogFileIdentity(
            activeIds,
            r.entry.libraryId,
            r.entry.skillId,
            r.entry.effectiveRev,
            sf.path,
          );
          return {
            identity: subId,
            name: `${r.entry.name}/${sf.path}`,
            filePath: nodePath.join(dispDir, ...sf.path.split("/")),
            kind: "skill",
            ...(already
              ? {}
              : {
                  block: formatStandaloneSupportingFileBlock({
                    skillName: qName,
                    dir: dispDir,
                    path: sf.path,
                    content: sf.content,
                  }),
                }),
            alreadyLoaded: already,
          };
        }

        const id = makeFileIdentityKey(
          r.entry.libraryId,
          r.entry.skillId,
          r.entry.effectiveRev,
          "SKILL.md",
        );
        const already = hasActiveCatalogFileIdentity(
          activeIds,
          r.entry.libraryId,
          r.entry.skillId,
          r.entry.effectiveRev,
          "SKILL.md",
        );
        const reqs = r.requiresPaths as Record<string, string>;
        const effectiveAlias = resolvedFromAlias ?? r.resolvedFromAlias;
        const block = formatSkillBlock(
          r.entry.name,
          dispDir,
          r.skillMarkdown,
          reqs,
          qName,
          effectiveAlias,
          undefined,
          r.packetFiles,
          r.entrypointResolution,
        );
        return {
          identity: id,
          name: r.entry.name,
          filePath: r.skillMarkdownPath,
          kind: "skill",
          ...(already ? {} : { block }),
          alreadyLoaded: already,
        };
      } catch (err) {
        clearPending();
        if (isTui) {
          const isEsc = err instanceof EscapeCancelledError;
          ctx.ui.notify(
            isEsc ? err.message : `Failed loading '$${rawTokenLabel}': ${String(err)}`,
            isEsc ? "warning" : "error",
          );
        } else {
          emitNonTuiDiagnostic(
            rawTokenLabel,
            `Failed loading '$${rawTokenLabel}': ${err instanceof Error ? err.message : String(err)}. Run 'ntn-skills sync' or call skill_load({ name: "${rawTokenLabel}" }).`,
          );
        }
        return null;
      } finally {
        unsubEsc?.();
      }
    };

    try {
      for (const name of names) {
        const parsedRef = parseDollarSkillReference({
          rawToken: name,
          isKnownSource: (seg) =>
            Boolean(
              findSourceGroup(seg, sourceGroups) ?? findSourceGroup(seg, allProfileSourceGroups),
            ),
          isKnownLocalOrBareSkill: (seg) => {
            const sl = normalizeSkillSlug(seg) || seg;
            return (
              unmanagedLocals.has(seg) ||
              unmanagedLocals.has(sl) ||
              snap.localSkillDirs.has(seg) ||
              snap.localSkillDirs.has(sl)
            );
          },
        });

        if (parsedRef.kind === "source_index") {
          const srcKey = parsedRef.sourceKey;
          const isNativeScope = srcKey.trim().toLowerCase() === "native";
          let group =
            findSourceGroup(srcKey, sourceGroups) ??
            findSourceGroup(srcKey, allProfileSourceGroups);
          if (!group && isTui) {
            showPending(srcKey, "syncing catalog…", "source");
            await runner.syncIncremental(true).catch(() => undefined);
            await refreshAllViews();
            group =
              findSourceGroup(srcKey, sourceGroups) ??
              findSourceGroup(srcKey, allProfileSourceGroups);
          }
          if (!group) {
            clearPending();
            if (isTui) {
              ctx.ui.notify(
                isNativeScope
                  ? "No active Notion-native skills found in local skills catalog."
                  : `Source '$${name}' not found in local skills catalog.`,
                "error",
              );
              return { ok: false as const };
            }
            if (isNativeScope) {
              emitNonTuiDiagnostic(
                name,
                'No active Notion-native skills found in local skills catalog. Call skill_find({ source: "native", all_profiles: true }).',
              );
            }
            continue;
          }
          pushUniqueItem(resolveSourceGroupItem(group));
          continue;
        }

        if (parsedRef.kind === "scoped_skill") {
          const srcPart = parsedRef.sourceKey;
          const skillPart = parsedRef.skillName;
          const scopedTarget = `${srcPart}/${skillPart}`;
          const isNativeScope = srcPart.trim().toLowerCase() === "native";
          if (srcPart.trim().toLowerCase() === "local") {
            const loc =
              unmanagedLocals.get(skillPart) ??
              unmanagedLocals.get(normalizeSkillSlug(skillPart) || skillPart);
            if (loc) {
              try {
                const locItem = await resolveLocalDir(
                  loc.name,
                  loc.dir,
                  activeIds,
                  undefined,
                  parsedRef.subpath,
                );
                if (locItem) {
                  pushUniqueItem(locItem);
                  continue;
                }
              } catch (err) {
                clearPending();
                if (isTui) {
                  ctx.ui.notify(`Failed loading '$${name}': ${String(err)}`, "error");
                  return { ok: false as const };
                }
                emitNonTuiDiagnostic(name, String(err));
                continue;
              }
            }
          }

          const resolveScopedFourPass = async (target: string) => {
            const p1 = await resolveEntryWithConflict(entriesView, target, true);
            if (p1.kind === "conflict" || p1.entry) return p1;
            const p2 = await resolveEntryWithConflict(allProfileView, target, true);
            if (p2.kind === "conflict" || p2.entry) return p2;
            const p3 = await resolveEntryWithConflict(entriesView, target, false);
            if (p3.kind === "conflict" || p3.entry) return p3;
            return resolveEntryWithConflict(allProfileView, target, false);
          };

          let scopedRes = await resolveScopedFourPass(scopedTarget);
          const hasExplicitScopedSource =
            isNativeScope ||
            Boolean(
              findSourceGroup(srcPart, sourceGroups) ??
                findSourceGroup(srcPart, allProfileSourceGroups),
            );
          if (scopedRes.kind === "ok" && !scopedRes.entry && (isTui || hasExplicitScopedSource)) {
            showPending(scopedTarget, "syncing catalog…");
            await runner.syncIncremental(true).catch(() => undefined);
            await refreshAllViews();
            scopedRes = await resolveScopedFourPass(scopedTarget);
          }
          if (scopedRes.kind === "conflict") {
            clearPending();
            if (isTui) {
              ctx.ui.notify(scopedRes.message, "error");
              return { ok: false as const };
            }
            emitNonTuiDiagnostic(name, scopedRes.message);
            continue;
          }
          const ce = scopedRes.entry;
          if (!ce) {
            const knownSrc =
              findSourceGroup(srcPart, sourceGroups) ??
              findSourceGroup(srcPart, allProfileSourceGroups);
            if (!knownSrc && !isNativeScope) {
              continue;
            }
            const srcSlugLabel = knownSrc?.slug ?? "native";
            clearPending();
            if (!isTui) {
              emitNonTuiDiagnostic(
                name,
                `Skill '$${skillPart}' not found under source '${srcSlugLabel}'. Call skill_find({ source: "${srcSlugLabel}", all_profiles: true }) or run 'ntn-skills find --source ${srcSlugLabel} --all-profiles'.`,
              );
              continue;
            }
            ctx.ui.notify(
              `Skill '$${skillPart}' not found under source '${srcSlugLabel}'.`,
              "error",
            );
            return { ok: false as const };
          }
          const loadedItem = await loadCatalogEntry(
            ce,
            name,
            scopedRes.resolvedFromAlias,
            parsedRef.subpath,
          );
          if (!loadedItem) {
            if (isTui) return { ok: false as const };
            continue;
          }
          pushUniqueItem(loadedItem);
          continue;
        }

        const targetSkillName = parsedRef.skillName;
        const targetSubpath = parsedRef.subpath;
        const targetSlug = normalizeSkillSlug(targetSkillName) || targetSkillName;

        const homeDir = process.env.HOME?.trim() || os.homedir();
        const includeCwdAgents = await isDistinctCwdAgentsRoot(ctx.cwd, homeDir);
        const cwdAgentsCandidate = nodePath.join(ctx.cwd, ".agents/skills", targetSkillName);
        const allowCwdAgentsOverride =
          includeCwdAgents && !(await isManagedExportDirOrLink(cwdAgentsCandidate));
        const matchedUnmanaged =
          unmanagedLocals.get(targetSkillName) ?? unmanagedLocals.get(targetSlug);
        const hiDirs = [
          ...(matchedUnmanaged ? [matchedUnmanaged.dir] : []),
          nodePath.join(ctx.cwd, ".pi/skills", targetSkillName),
          ...(allowCwdAgentsOverride ? [cwdAgentsCandidate] : []),
          nodePath.join(ctx.cwd, ".claude/skills", targetSkillName),
          nodePath.join(homeDir, ".pi/agent/skills", targetSkillName),
          nodePath.join(homeDir, ".claude/skills", targetSkillName),
        ];
        let hi: ResolvedItem | null = null;
        let localSubpathErr: unknown = null;
        for (const hd of [...new Set(hiDirs)]) {
          try {
            hi = await resolveLocalDir(targetSkillName, hd, activeIds, undefined, targetSubpath);
          } catch (err) {
            localSubpathErr = err;
          }
          if (hi) break;
        }
        if (localSubpathErr && !hi) {
          clearPending();
          if (isTui) {
            ctx.ui.notify(`Failed loading '$${name}': ${String(localSubpathErr)}`, "error");
            return { ok: false as const };
          }
          emitNonTuiDiagnostic(name, String(localSubpathErr));
          continue;
        }
        if (hi) {
          pushUniqueItem(hi);
          continue;
        }

        const resolveBareAcrossPools = async (
          targetName: string,
        ): Promise<
          | { readonly kind: "conflict"; readonly message: string }
          | { readonly kind: "local"; readonly item: ResolvedItem }
          | { readonly kind: "group"; readonly group: SourceGroup }
          | {
              readonly kind: "entry";
              readonly entry: CatalogEntry | null;
              readonly resolvedFromAlias?: string;
            }
        > => {
          const activeCanon = await resolveEntryWithConflict(entriesView, targetName, true);
          if (activeCanon.kind === "conflict") return activeCanon;
          if (activeCanon.entry) {
            return { kind: "entry", entry: activeCanon.entry };
          }
          const localDir = snap.localSkillDirs.get(targetName);
          const localItem = localDir
            ? await resolveLocalDir(targetName, localDir, activeIds, undefined, targetSubpath)
            : null;
          if (localItem) {
            return { kind: "local", item: localItem };
          }
          if (!targetSubpath) {
            const groupMatch =
              findSourceGroup(targetName, sourceGroups) ??
              findSourceGroup(targetName, allProfileSourceGroups);
            if (groupMatch) {
              return { kind: "group", group: groupMatch };
            }
          }
          const crossCanon = await resolveEntryWithConflict(allProfileView, targetName, true);
          if (crossCanon.kind === "conflict") return crossCanon;
          if (crossCanon.entry) {
            return { kind: "entry", entry: crossCanon.entry };
          }
          const activeLin = await resolveEntryWithConflict(entriesView, targetName, false);
          if (activeLin.kind === "conflict") return activeLin;
          if (activeLin.entry) {
            return {
              kind: "entry",
              entry: activeLin.entry,
              ...(activeLin.resolvedFromAlias
                ? { resolvedFromAlias: activeLin.resolvedFromAlias }
                : {}),
            };
          }
          const crossLin = await resolveEntryWithConflict(allProfileView, targetName, false);
          if (crossLin.kind === "conflict") return crossLin;
          return {
            kind: "entry",
            entry: crossLin.entry,
            ...(crossLin.resolvedFromAlias
              ? { resolvedFromAlias: crossLin.resolvedFromAlias }
              : {}),
          };
        };

        let bareOutcome = await resolveBareAcrossPools(targetSkillName);
        if (bareOutcome.kind === "entry" && !bareOutcome.entry && isTui) {
          showPending(targetSkillName, "syncing catalog…");
          await runner.syncIncremental(true).catch(() => undefined);
          await refreshAllViews();
          bareOutcome = await resolveBareAcrossPools(targetSkillName);
        }
        if (bareOutcome.kind === "conflict") {
          clearPending();
          if (isTui) {
            ctx.ui.notify(bareOutcome.message, "error");
            return { ok: false as const };
          }
          emitNonTuiDiagnostic(name, bareOutcome.message);
          continue;
        }
        if (bareOutcome.kind === "local") {
          pushUniqueItem(bareOutcome.item);
          continue;
        }
        const fallbackGroup = bareOutcome.kind === "group" ? bareOutcome.group : undefined;
        const ce = bareOutcome.kind === "entry" ? bareOutcome.entry : null;
        const bareResolvedAlias =
          bareOutcome.kind === "entry" ? bareOutcome.resolvedFromAlias : undefined;
        if (!ce && fallbackGroup) {
          pushUniqueItem(resolveSourceGroupItem(fallbackGroup));
          continue;
        }
        if (!ce) {
          clearPending();
          if (isTui) {
            ctx.ui.notify(`Skill '$${name}' not found in local directories or catalog.`, "error");
            return { ok: false as const };
          }
          continue;
        }
        const loadedItem = await loadCatalogEntry(ce, name, bareResolvedAlias, targetSubpath);
        if (!loadedItem) {
          if (isTui) return { ok: false as const };
          continue;
        }
        pushUniqueItem(loadedItem);
      }
      return { ok: true as const, items };
    } finally {
      clearPending();
    }
  };

  pi.registerTool({
    name: "skill_find",
    label: "Find Skills",
    description:
      "Search the local skills catalog by keyword query, scene, and/or upstream source (returns top ranked matches; omit all filters to view scene & source summary). Call skill_load(name) to read a matched skill.",
    promptSnippet: "Search the local skills catalog by keyword query, scene, or source",
    parameters: Type.Object({
      query: Type.Optional(
        Type.String({
          description: "Keywords matching skill name, description, upstream source, or scene",
        }),
      ),
      scene: Type.Optional(Type.String({ description: "Exact scene filter (e.g. ops, coding)" })),
      source: Type.Optional(
        Type.String({
          description:
            "Upstream Origin Source name or slug filter (e.g. pstack, lark, firecrawl, or 'native')",
        }),
      ),
      visibility: Type.Optional(
        Type.Union([Type.Literal("always"), Type.Literal("discoverable"), Type.Literal("manual")], {
          description:
            "Optional visibility filter (defaults to discoverable when only scene is set)",
        }),
      ),
      profile: Type.Optional(
        Type.String({
          description:
            "Optional profile filter (e.g. company, pro) to search an inactive or specific profile offline",
        }),
      ),
      all_profiles: Type.Optional(
        Type.Boolean({
          description:
            "Search across all profiles in the local catalog snapshot, including inactive profiles",
        }),
      ),
      limit: Type.Optional(
        Type.Number({ description: "Max results to return (default 20, max 50)" }),
      ),
    }),
    annotations: { readOnlyHint: true },
    async execute(_id, p, _sig, _onUpdate, ctx) {
      const effectiveCwd = ctx?.cwd || process.cwd();
      const hasQuery = Boolean(p.query?.trim());
      const hasScene = Boolean(p.scene?.trim());
      const hasSource = Boolean(p.source?.trim());
      const isLocalOnlySource = p.source?.trim().toLowerCase() === "local";
      const hasVis = Boolean(p.visibility);
      const hasProfile = Boolean(p.profile?.trim());
      const allProfiles = p.all_profiles === true;
      if (hasProfile && allProfiles) {
        throw new Error("Cannot combine 'profile' with 'all_profiles'.");
      }
      const profileArgs = {
        ...(hasProfile ? { profile: p.profile!.trim() } : {}),
        ...(allProfiles ? { allProfiles: true } : {}),
      };

      const unmanagedLocals = await discoverUnmanagedLocalSkills(effectiveCwd);
      if (isLocalOnlySource) {
        const catForShadow = await runCore(findSkillsCommand({ allProfiles: true })).catch(
          () => [] as ReadonlyArray<CatalogEntry>,
        );
        const locLines = formatLocalSkillFindLines({
          localSkills: unmanagedLocals,
          ...(hasQuery ? { query: p.query!.trim() } : {}),
          catalogEntries: catForShadow,
        });
        const shown = p.limit !== undefined ? locLines.slice(0, Math.max(1, p.limit)) : locLines;
        const text =
          shown.length > 0 ? shown.join("\n") : "No matching unmanaged local skills found.";
        return {
          content: [{ type: "text", text }],
          details: { count: locLines.length, shown: shown.length },
        };
      }

      if (!hasQuery && !hasScene && !hasSource && !hasVis) {
        let all = await runCore(findSkillsCommand(profileArgs)).catch(async (err) => {
          if (err instanceof ConflictError) throw err;
          await runner.syncIncremental(true);
          return runCore(findSkillsCommand(profileArgs));
        });
        if (all.length === 0 && !hasProfile && !allProfiles) {
          await runner.syncIncremental().catch(() => undefined);
          all = await runCore(findSkillsCommand(profileArgs));
        }
        const overview = formatSkillCatalogOverview(all);
        const locLines = !hasProfile
          ? formatLocalSkillFindLines({ localSkills: unmanagedLocals, catalogEntries: all })
          : [];
        const overviewText =
          locLines.length > 0
            ? `${overview.text}\n\nLocal unmanaged skills (${locLines.length}):\n${locLines.join("\n")}`
            : overview.text;
        return {
          content: [{ type: "text", text: overviewText }],
          details: { count: overview.discoverableCount + locLines.length, shown: locLines.length },
        };
      }

      const defaultSceneVis: SkillVisibility | undefined =
        hasScene && !hasSource && !hasQuery && !hasVis
          ? "discoverable"
          : (p.visibility as SkillVisibility | undefined);
      const q = {
        ...(hasQuery ? { query: p.query!.trim() } : {}),
        ...(hasScene ? { scene: p.scene!.trim() } : {}),
        ...(hasSource ? { source: p.source!.trim() } : {}),
        ...(defaultSceneVis ? { visibility: defaultSceneVis } : {}),
        ...profileArgs,
      };
      const items = await runCore(findSkillsCommand(q)).catch(async (err) => {
        if (err instanceof ConflictError) throw err;
        await runner.syncIncremental(true);
        return runCore(findSkillsCommand(q));
      });

      const includeLocals = !hasSource && !hasScene && !hasVis && !hasProfile;
      const locLines = includeLocals
        ? formatLocalSkillFindLines({
            localSkills: unmanagedLocals,
            ...(hasQuery ? { query: p.query!.trim() } : {}),
            catalogEntries: items,
          })
        : [];

      let omittedManualCount = 0;
      if (hasScene && !hasSource && !hasQuery && !hasVis) {
        const manualInScene = await runCore(
          findSkillsCommand({ scene: p.scene!.trim(), visibility: "manual", ...profileArgs }),
        ).catch(() => [] as ReadonlyArray<CatalogEntry>);
        omittedManualCount = manualInScene.length;
      }
      const formatted = formatSkillFindResults({
        items,
        ...(p.limit !== undefined ? { limit: p.limit } : {}),
        hasSceneFilter: hasScene,
        hasSourceFilter: hasSource,
        ...(omittedManualCount > 0 && hasScene
          ? { omittedManualCount, sceneName: p.scene!.trim() }
          : {}),
      });
      let resultText =
        locLines.length > 0
          ? items.length > 0
            ? `${locLines.join("\n")}\n${formatted.text}`
            : locLines.join("\n")
          : formatted.text;
      if (items.length === 0 && locLines.length === 0 && !hasProfile && !allProfiles) {
        const crossItems = await runCore(
          findSkillsCommand({
            ...(hasQuery ? { query: p.query!.trim() } : {}),
            ...(hasScene ? { scene: p.scene!.trim() } : {}),
            ...(hasSource ? { source: p.source!.trim() } : {}),
            ...(defaultSceneVis ? { visibility: defaultSceneVis } : {}),
            allProfiles: true,
          }),
        ).catch(() => [] as ReadonlyArray<CatalogEntry>);
        if (crossItems.length > 0) {
          const inactiveProfiles = [...new Set(crossItems.flatMap((m) => m.profiles))].sort();
          const sampleProf = inactiveProfiles[0];
          const sampleNames = crossItems.slice(0, 5).map((m) => formatCatalogEntryQualifiedName(m));
          const moreSuffix = crossItems.length > 5 ? `, +${crossItems.length - 5} more` : "";
          const profSuggestion = sampleProf
            ? `profile: "${sampleProf}" or all_profiles: true`
            : "all_profiles: true";
          resultText = `${resultText}\nHint: 0 matches in active machine profile, but ${crossItems.length} matching skill(s) exist in inactive profile(s) [${inactiveProfiles.join(", ")}] (${sampleNames.join(", ")}${moreSuffix}). Re-run skill_find with ${profSuggestion}, or call skill_load directly.`;
        }
      }
      return {
        content: [{ type: "text", text: resultText }],
        details: {
          count: formatted.totalCount + locLines.length,
          shown: formatted.shownCount + locLines.length,
        },
      };
    },
  });

  pi.registerTool({
    name: "skill_load",
    label: "Load Skill",
    description:
      "Load one skill by exact name, hyphenated slug, or '<source>/<skill>' and return its SKILL.md content, optional supporting text files, and snapshot directory path (bundled scripts can also be run via 'ntn-skills run <name> <script> [<args...>]').",
    promptSnippet:
      "Load a skill by name (with optional supporting files) and read its SKILL.md and directory path",
    parameters: Type.Object({
      name: Type.String({
        description: "Exact skill name, hyphenated slug, or '<source>/<skill>' to materialize",
      }),
      files: Type.Optional(
        Type.Array(Type.String(), {
          maxItems: 20,
          description:
            "Optional relative supporting text file paths inside the skill (e.g. ['references/guide.md']) to append inside the loaded skill block",
        }),
      ),
      refresh: Type.Optional(Type.Boolean({ description: "Force sync before loading" })),
    }),
    annotations: { readOnlyHint: true },
    ...skillLoadToolRenderers,
    async execute(_id, p, _sig, _onUpdate, ctx) {
      const effectiveCwd = ctx?.cwd || process.cwd();
      const activeIds = ctx ? getActiveLoadedIdentities(ctx) : new Set<string>();
      let requestedFiles: string[] = [];
      if (p.files !== undefined) {
        if (
          !Array.isArray(p.files) ||
          p.files.length > 20 ||
          !p.files.every((f) => typeof f === "string" && f.trim().length > 0)
        ) {
          throw new Error(
            "Invalid argument 'files': expected an array of up to 20 non-empty relative file path strings.",
          );
        }
        requestedFiles = p.files.map((f) => f.trim());
      }

      const rawTarget = p.name.trim();
      const {
        scopedSource,
        skillName: parsedSkillPart,
        invalid,
      } = splitScopedSkillTarget(rawTarget);
      const unmanagedLocals = await discoverUnmanagedLocalSkills(effectiveCwd);
      let matchedLocal: UnmanagedLocalSkillEntry | undefined;
      if (!invalid && (!scopedSource || scopedSource.toLowerCase() === "local")) {
        const lookupKey = scopedSource ? parsedSkillPart : rawTarget;
        const lookupSlug = normalizeSkillSlug(lookupKey) || lookupKey;
        matchedLocal = unmanagedLocals.get(lookupKey) ?? unmanagedLocals.get(lookupSlug);
      }

      if (matchedLocal) {
        const rLocal = localSkillToLoadedResult(matchedLocal);
        const supportingFiles =
          requestedFiles.length > 0
            ? await Effect.runPromise(
                loadSkillSupportingFilesEffect({
                  storeDir: matchedLocal.realDir,
                  qualifiedName: matchedLocal.slug,
                  files: requestedFiles,
                }),
              )
            : [];
        const baseAlready = hasActiveLocalFileIdentity(
          activeIds,
          matchedLocal.realDir,
          matchedLocal.revHash,
          "SKILL.md",
        );
        const freshSupporting = supportingFiles.filter(
          (sf) =>
            !hasActiveLocalFileIdentity(
              activeIds,
              matchedLocal.realDir,
              matchedLocal.revHash,
              sf.path,
            ),
        );
        const baseId = makeLocalFileIdentityKey(
          matchedLocal.realDir,
          matchedLocal.revHash,
          "SKILL.md",
        );
        const identities = [
          baseId,
          ...supportingFiles.map((sf) =>
            makeLocalFileIdentityKey(matchedLocal.realDir, matchedLocal.revHash, sf.path),
          ),
        ];
        const text =
          baseAlready && requestedFiles.length > 0 && freshSupporting.length > 0
            ? freshSupporting
                .map((sf) =>
                  formatStandaloneSupportingFileBlock({
                    skillName: matchedLocal!.slug,
                    dir: matchedLocal!.dir,
                    path: sf.path,
                    content: sf.content,
                  }),
                )
                .join("\n\n")
            : formatSkillBlock(
                rLocal.entry.name,
                rLocal.displayDir,
                rLocal.skillMarkdown,
                {},
                matchedLocal.slug,
                undefined,
                supportingFiles,
                rLocal.packetFiles,
                rLocal.entrypointResolution,
              );
        return {
          content: [{ type: "text", text }],
          details: {
            identity: baseId,
            identities,
            source: "local",
            storeDir: matchedLocal.dir,
            displayDir: matchedLocal.dir,
            effectiveRev: matchedLocal.revHash,
            ...(supportingFiles.length > 0 ? { files: supportingFiles.map((f) => f.path) } : {}),
          },
        };
      }

      let r: LoadedSkillResult;
      let resolvedFromAlias: string | undefined;
      if (p.refresh) {
        r = await runCore(loadSkillCommand({ name: p.name, refresh: true }));
      } else {
        const snap = await runner.readCatalogEntries(effectiveCwd);
        indexCatalogSkillNames(snap.catalogEntries);
        if (snap.allProfileEntries) indexCatalogSkillNames(snap.allProfileEntries);
        const activePool = disambiguateCatalogEntriesSourceSlugs(snap.catalogEntries);
        let resolved: CatalogEntry | null = null;
        try {
          const allProfPool = await resolveAllProfileEntriesForSnap(snap);
          let match = await Effect.runPromise(
            resolveCatalogEntryWithLineageOrFail({
              entries: activePool,
              target: p.name,
              canonicalOnly: true,
            }),
          );
          if (!match) {
            match = await Effect.runPromise(
              resolveCatalogEntryWithLineageOrFail({
                entries: allProfPool,
                target: p.name,
                canonicalOnly: true,
              }),
            );
          }
          if (!match) {
            match = await Effect.runPromise(
              resolveCatalogEntryWithLineageOrFail({
                entries: activePool,
                target: p.name,
              }),
            );
          }
          if (!match) {
            match = await Effect.runPromise(
              resolveCatalogEntryWithLineageOrFail({
                entries: allProfPool,
                target: p.name,
              }),
            );
          }
          resolved = match?.entry ?? null;
          resolvedFromAlias = match?.resolvedFromAlias;
        } catch (err) {
          if (err instanceof ConflictError && err.kind === "duplicate_name") {
            throw new Error(formatDuplicateSkillConflictMessage(err, false));
          }
          throw err;
        }
        if (resolved) {
          r = await runner
            .load(p.name, resolved.libraryId, new AbortController().signal, resolved.skillId)
            .catch(async (loadErr) => {
              const offlineSnap = await tryReadOfflineSnapshotResult(resolved!, resolvedFromAlias);
              if (offlineSnap) return offlineSnap;
              throw loadErr;
            });
        } else {
          r = await runner.load(p.name, undefined, new AbortController().signal);
        }
      }
      const reqs = r.requiresPaths as Record<string, string>;
      const qualifiedName = formatCatalogEntryQualifiedName(r.entry);
      const dispDir = r.displayDir || r.storeDir;
      const supportingFiles =
        requestedFiles.length > 0
          ? await Effect.runPromise(
              loadSkillSupportingFilesEffect({
                storeDir: r.storeDir,
                qualifiedName,
                files: requestedFiles,
              }),
            )
          : [];
      const baseAlready = hasActiveCatalogFileIdentity(
        activeIds,
        r.entry.libraryId,
        r.entry.skillId,
        r.entry.effectiveRev,
        "SKILL.md",
      );
      const freshSupporting = supportingFiles.filter(
        (sf) =>
          !hasActiveCatalogFileIdentity(
            activeIds,
            r.entry.libraryId,
            r.entry.skillId,
            r.entry.effectiveRev,
            sf.path,
          ),
      );
      const baseId = makeFileIdentityKey(
        r.entry.libraryId,
        r.entry.skillId,
        r.entry.effectiveRev,
        "SKILL.md",
      );
      const identities = [
        baseId,
        ...supportingFiles.map((sf) =>
          makeFileIdentityKey(r.entry.libraryId, r.entry.skillId, r.entry.effectiveRev, sf.path),
        ),
      ];
      const text =
        baseAlready && requestedFiles.length > 0 && freshSupporting.length > 0
          ? freshSupporting
              .map((sf) =>
                formatStandaloneSupportingFileBlock({
                  skillName: qualifiedName,
                  dir: dispDir,
                  path: sf.path,
                  content: sf.content,
                }),
              )
              .join("\n\n")
          : formatSkillBlock(
              r.entry.name,
              dispDir,
              r.skillMarkdown,
              reqs,
              qualifiedName,
              resolvedFromAlias ?? r.resolvedFromAlias,
              supportingFiles,
              r.packetFiles,
              r.entrypointResolution,
            );
      const details = {
        identity: baseId,
        identities,
        storeDir: r.storeDir,
        displayDir: dispDir,
        effectiveRev: r.entry.effectiveRev,
        ...(supportingFiles.length > 0 ? { files: supportingFiles.map((f) => f.path) } : {}),
      };
      return { content: [{ type: "text", text }], details };
    },
  });

  pi.registerCommand("skills", {
    description: "Inspect local Notion skills catalog or run `/skills sync [--full]`",
    async handler(args, ctx) {
      const trimmed = args.trim();
      const defs = (es: ReadonlyArray<CatalogEntry>) =>
        new Set(
          es.filter((e) => e.visibility === "always").map((e) => `${e.name}@${e.effectiveRev}`),
        );
      if (trimmed === "sync" || trimmed.startsWith("sync ")) {
        const prev = defs((await runner.readCatalogEntries(ctx.cwd)).catalogEntries);
        const full = trimmed.includes("--full");
        const rep = await runCore(syncCommand({ full, dedupeWindowMs: 0 }));
        const afterSnap = await runner.readCatalogEntries(ctx.cwd);
        const next = defs(afterSnap.catalogEntries);
        const changed = prev.size !== next.size || [...next].some((k) => !prev.has(k));
        const hint = changed ? " Run `/reload` to refresh active session default skills." : "";
        const pendingLines = formatLocalPendingStatusLines(
          rep.localPending as SyncLocalPendingSummary,
        );
        const dupWarns = [
          ...new Set([
            ...collectDuplicateSlugWarnings(afterSnap.catalogEntries),
            ...rep.warnings.filter((w) => /duplicate|collision/i.test(w)),
          ]),
        ];
        const extraLines = [...dupWarns, ...pendingLines];
        const msg = [
          `Synced ${rep.catalogCount} skills (exported=${rep.exportedCount}).${hint}`,
          ...extraLines,
        ].join("\n");
        if (ctx.mode === "tui") {
          ctx.ui.notify(msg, extraLines.length > 0 ? "warning" : "info");
        }
        return;
      }
      const st = await runner.readCatalogEntries(ctx.cwd);
      const nAlways = st.catalogEntries.filter((e) => e.visibility === "always").length;
      const nDisc = st.catalogEntries.filter((e) => e.visibility === "discoverable").length;
      const statusRep = await runCore(statusCommand({})).catch(() => null);
      const pendingLines = statusRep
        ? formatLocalPendingStatusLines({
            unmanagedNewSkills: statusRep.exportAudit.unmanagedNewDirs,
            collidingExportDirs: statusRep.exportAudit.collidingDirs,
            dirtyManagedCopies: statusRep.exportAudit.dirtyManagedCopies,
            shadowingExportDirs: statusRep.exportAudit.shadowingDirs,
            danglingLinks: [
              ...statusRep.exportAudit.brokenManagedLinks,
              ...statusRep.exportAudit.externalDanglingLinks,
            ],
          })
        : [];
      const dupWarns = [
        ...new Set([
          ...collectDuplicateSlugWarnings(st.catalogEntries),
          ...(statusRep?.catalogWarnings.filter((w) => /duplicate|collision/i.test(w)) ?? []),
        ]),
      ];
      const extraLines = [...dupWarns, ...pendingLines];
      const msg = [
        `Skills catalog: ${st.catalogEntries.length} total (always=${nAlways}, discoverable=${nDisc}), updated ${st.updatedAt ?? "never"}.`,
        ...extraLines,
      ].join("\n");
      if (ctx.mode === "tui") {
        ctx.ui.notify(msg, extraLines.length > 0 ? "warning" : "info");
      }
    },
  });

  pi.on("session_start", async (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    if (!tuiAutocompleteInstalled) {
      tuiAutocompleteInstalled = true;
      ctx.ui.addAutocompleteProvider((current) => ({
        triggerCharacters: [...new Set([...(current.triggerCharacters ?? []), "$"])],
        shouldTriggerFileCompletion(lines, cursorLine, cursorCol) {
          const prefixLine = (lines[cursorLine] ?? "").slice(0, cursorCol);
          if (AUTOCOMPLETE_DOLLAR_RE.test(prefixLine)) return true;
          return current.shouldTriggerFileCompletion
            ? current.shouldTriggerFileCompletion(lines, cursorLine, cursorCol)
            : true;
        },
        async getSuggestions(lines, cursorLine, cursorCol, options) {
          const prefixLine = (lines[cursorLine] ?? "").slice(0, cursorCol);
          const m = prefixLine.match(AUTOCOMPLETE_DOLLAR_RE);
          if (!m) return current.getSuggestions(lines, cursorLine, cursorCol, options);
          const rawToken = m[1] ?? "";
          const snap = await runner.readCatalogEntries(ctx.cwd);
          const entriesView = disambiguateCatalogEntriesSourceSlugs(snap.catalogEntries);
          const sourceGroups = buildSourceGroups(entriesView);

          // Stage 2: `$source/<memberQuery>` -> scoped member list (up to 100 items, no 30-item truncation)
          if (rawToken.includes("/")) {
            const slashIdx = rawToken.indexOf("/");
            const srcRaw = rawToken.slice(0, slashIdx);
            const memberQuery = rawToken.slice(slashIdx + 1).toLowerCase();
            if (!srcRaw || memberQuery.includes("/")) return null;
            const memberSlugQuery = normalizeSkillSlug(memberQuery);
            const srcSlugQuery = normalizeSkillSlug(srcRaw);
            const group =
              sourceGroups.get(srcRaw.toLowerCase()) ??
              (srcSlugQuery ? sourceGroups.get(srcSlugQuery) : undefined) ??
              [...sourceGroups.values()].find(
                (g) =>
                  g.name.toLowerCase() === srcRaw.toLowerCase() ||
                  normalizeSkillSlug(g.name) === srcSlugQuery,
              );
            if (!group) return null;

            const scopedItems: Array<{
              value: string;
              label: string;
              description: string;
              tier: number;
            }> = [];
            if (!memberQuery || "*".startsWith(memberQuery)) {
              scopedItems.push({
                value: `${group.slug}/*`,
                label: `$${group.slug}/*`,
                description: `[source index · ${group.members.length} skill${group.members.length === 1 ? "" : "s"}] ${group.name} — inject lightweight repo router card`,
                tier: -1,
              });
            }
            for (const ce of group.members) {
              const memberSlug = normalizeSkillSlug(ce.name) || ce.name;
              const nameLower = ce.name.toLowerCase();
              const descLower = ce.description.toLowerCase();
              const sceneHit = ce.scenes.some((s) => s.toLowerCase().includes(memberQuery));
              let tier = 4;
              if (!memberQuery) {
                tier = 1;
              } else if (
                nameLower === memberQuery ||
                (memberSlugQuery && memberSlug === memberSlugQuery)
              ) {
                tier = 0;
              } else if (
                nameLower.startsWith(memberQuery) ||
                (memberSlugQuery && memberSlug.startsWith(memberSlugQuery))
              ) {
                tier = 1;
              } else if (
                nameLower.includes(memberQuery) ||
                (memberSlugQuery && memberSlug.includes(memberSlugQuery))
              ) {
                tier = 2;
              } else if (sceneHit || descLower.includes(memberQuery)) {
                tier = 3;
              } else {
                continue;
              }
              const desc = `${formatSkillSuggestionBadge(ce)}${ce.description}`.slice(0, 96);
              scopedItems.push({
                value: `${group.slug}/${memberSlug}`,
                label: `$${group.slug}/${memberSlug}`,
                description: desc,
                tier,
              });
            }
            scopedItems.sort((a, b) => a.tier - b.tier || a.label.localeCompare(b.label));
            const finalScoped = scopedItems
              .slice(0, 100)
              .map(({ value, label, description }) => ({ value, label, description }));
            return finalScoped.length > 0 ? { items: finalScoped, prefix: `$${rawToken}` } : null;
          }

          // Stage 1: `$q` -> distinguish `$source/` containers from `$skill` leaves cleanly before completion
          const q = rawToken.toLowerCase();
          const qSlug = normalizeSkillSlug(q);
          const candidates: Array<{
            value: string;
            label: string;
            description: string;
            tier: number;
            sortKey: string;
          }> = [];

          for (const group of sourceGroups.values()) {
            // Skip redundant `$source/` container in Stage 1 when a 1-skill repo has the exact same slug as its sole skill
            if (
              group.members.length === 1 &&
              (normalizeSkillSlug(group.members[0]!.name) || group.members[0]!.name) === group.slug
            ) {
              continue;
            }
            const gNameLower = group.name.toLowerCase();
            let tier = -1;
            if (!q) {
              tier = 5;
            } else if (group.slug === q || (qSlug && group.slug === qSlug) || gNameLower === q) {
              tier = 0;
            } else if (
              group.slug.startsWith(q) ||
              (qSlug && group.slug.startsWith(qSlug)) ||
              gNameLower.startsWith(q)
            ) {
              tier = 2;
            } else if (
              group.slug.includes(q) ||
              (qSlug && group.slug.includes(qSlug)) ||
              gNameLower.includes(q)
            ) {
              tier = 4;
            }
            if (tier >= 0) {
              candidates.push({
                value: `${group.slug}/`,
                label: `$${group.slug}/`,
                description:
                  `[source · ${group.members.length} skill${group.members.length === 1 ? "" : "s"}] ${group.name} — Tab/type to pick member, Space to cite repo`.slice(
                    0,
                    96,
                  ),
                tier,
                sortKey: `0:${group.slug}`,
              });
            }
          }

          const slugCounts = new Map<string, number>();
          for (const ce of entriesView) {
            if (!ce.enabled) continue;
            const sl = normalizeSkillSlug(ce.name) || ce.name.toLowerCase();
            slugCounts.set(sl, (slugCounts.get(sl) ?? 0) + 1);
          }

          const catalogNamesLower = new Set<string>();
          for (const ce of entriesView) {
            if (!ce.enabled) continue;
            const nameLower = ce.name.toLowerCase();
            const nameSlug = normalizeSkillSlug(ce.name) || ce.name;
            catalogNamesLower.add(nameLower);
            catalogNamesLower.add(nameSlug);
            const srcInfo = resolveEntrySourceInfo(ce);
            const srcSlug = srcInfo.sourceSlug ?? "";
            const srcNameLower = (srcInfo.sourceName ?? "").toLowerCase();
            const descLower = ce.description.toLowerCase();
            const sceneMatch = ce.scenes.some((s) => s.toLowerCase().includes(q));
            let tier = -1;
            if (!q) {
              tier = ce.visibility === "always" ? 4 : ce.visibility === "discoverable" ? 5 : 6;
            } else if (nameLower === q || (qSlug && nameSlug === qSlug)) {
              tier = 1;
            } else if (nameLower.startsWith(q) || (qSlug && nameSlug.startsWith(qSlug))) {
              tier = 3;
            } else if (nameLower.includes(q) || (qSlug && nameSlug.includes(qSlug))) {
              tier = 5;
            } else if (
              (srcSlug && (srcSlug.includes(q) || (qSlug && srcSlug.includes(qSlug)))) ||
              srcNameLower?.includes(q) ||
              sceneMatch
            ) {
              tier = 6;
            } else if (descLower.includes(q)) {
              tier = 7;
            }
            if (tier >= 0) {
              const desc = `${formatSkillSuggestionBadge(ce)}${ce.description}`.slice(0, 96);
              const effectiveSrcSlug = srcSlug || "native";
              const isAmbiguousLeaf = (slugCounts.get(nameSlug) ?? 0) > 1;
              const itemVal = isAmbiguousLeaf ? `${effectiveSrcSlug}/${nameSlug}` : ce.name;
              const itemLabel = isAmbiguousLeaf
                ? `$${effectiveSrcSlug}/${nameSlug}`
                : `$${ce.name}`;
              candidates.push({
                value: itemVal,
                label: itemLabel,
                description: desc,
                tier,
                sortKey: `1:${nameSlug}:${effectiveSrcSlug}`,
              });
            }
          }

          for (const [n, dir] of snap.localSkillDirs) {
            const nLower = n.toLowerCase();
            const nSlug = normalizeSkillSlug(n) || n;
            if (catalogNamesLower.has(nLower) || catalogNamesLower.has(nSlug)) continue;
            let tier = -1;
            if (!q) tier = 4;
            else if (nLower === q || (qSlug && nSlug === qSlug)) tier = 1;
            else if (nLower.startsWith(q) || (qSlug && nSlug.startsWith(qSlug))) tier = 3;
            else if (nLower.includes(q) || dir.toLowerCase().includes(q)) tier = 5;
            if (tier >= 0) {
              candidates.push({
                value: n,
                label: `$${n}`,
                description: `[local] ${dir}`.slice(0, 96),
                tier,
                sortKey: `1:${nSlug}`,
              });
            }
          }

          candidates.sort((a, b) => a.tier - b.tier || a.sortKey.localeCompare(b.sortKey));
          const items = candidates
            .slice(0, 40)
            .map(({ value, label, description }) => ({ value, label, description }));
          return items.length > 0 ? { items, prefix: `$${rawToken}` } : null;
        },
        applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
          if (!prefix.startsWith("$"))
            return current.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
          const line = lines[cursorLine] ?? "";
          const col = Math.max(0, cursorCol - prefix.length);

          // 1) Source container `$source/` -> NO trailing space so user can keep drilling down (or press Space to cite repo)
          if (item.value.endsWith("/")) {
            const srcSlug = normalizeSkillSlug(item.value.slice(0, -1)) || item.value.slice(0, -1);
            const rep = `$${srcSlug}/`;
            const next = [...lines];
            next[cursorLine] = line.slice(0, col) + rep + line.slice(cursorCol);
            return { lines: next, cursorLine, cursorCol: col + rep.length };
          }

          // 2) Whole-repo index `$source/*` -> trailing space, no single-skill prefetch needed
          if (item.value.endsWith("/*")) {
            const srcSlug = normalizeSkillSlug(item.value.slice(0, -2)) || item.value.slice(0, -2);
            const rep = `$${srcSlug}/* `;
            const next = [...lines];
            next[cursorLine] = line.slice(0, col) + rep + line.slice(cursorCol);
            return { lines: next, cursorLine, cursorCol: col + rep.length };
          }

          // 3) Scoped member skill `$source/member` -> trailing space + background prefetch
          if (item.value.includes("/")) {
            const { scopedSource, skillName: rawMember } = splitScopedSkillTarget(item.value);
            const srcSlug = normalizeSkillSlug(scopedSource) || scopedSource;
            const memberSlug = normalizeSkillSlug(rawMember) || rawMember;
            void runner.readCatalogEntries(ctx.cwd).then((snap) => {
              const disambiguated = disambiguateCatalogEntriesSourceSlugs(snap.catalogEntries);
              const ce = disambiguated.find(
                (e) =>
                  matchesSourceFilter(e, srcSlug) &&
                  (e.name === rawMember || (normalizeSkillSlug(e.name) || e.name) === memberSlug),
              );
              if (ce) coordinator.prefetch(ce);
            });
            const rep = `$${srcSlug}/${memberSlug} `;
            const next = [...lines];
            next[cursorLine] = line.slice(0, col) + rep + line.slice(cursorCol);
            return { lines: next, cursorLine, cursorCol: col + rep.length };
          }

          // 4) Leaf skill `$skill` -> trailing space + background prefetch
          void runner.readCatalogEntries(ctx.cwd).then((snap) => {
            const ce = snap.catalogEntries.find((e) => e.name === item.value);
            if (ce) coordinator.prefetch(ce);
          });
          const canonicalToken = normalizeSkillSlug(item.value) || item.value;
          const rep = `$${canonicalToken} `;
          const next = [...lines];
          next[cursorLine] = line.slice(0, col) + rep + line.slice(cursorCol);
          return { lines: next, cursorLine, cursorCol: col + rep.length };
        },
      }));
    }
    const initialSnap = await runner.readCatalogEntries(ctx.cwd);
    indexCatalogSkillNames(initialSnap.catalogEntries);
    if (initialSnap.allProfileEntries) indexCatalogSkillNames(initialSnap.allProfileEntries);
    const updatedMs = Date.parse(initialSnap.updatedAt ?? "") || 0;
    const nowMs = customCoreLayer ? await runCore(Clock.currentTimeMillis) : Date.now();
    if (!updatedMs || nowMs - updatedMs > STALE_CATALOG_MS)
      void runner.syncIncremental().catch(() => undefined);
  });

  pi.on("input", async (event, ctx) => {
    const res = await prepareDollarSkills(event.text, ctx, true);
    if (!res.ok) {
      if (ctx.mode === "tui") ctx.ui.setEditorText?.(event.text);
      return { action: "handled" };
    }
    if (res.items.length > 0) {
      const stillStreaming =
        Boolean(event.streamingBehavior) &&
        (typeof ctx.isIdle === "function" ? !ctx.isIdle() : true);
      if (stillStreaming) {
        const msg = buildCustomInjectionMessage(res.items, ctx);
        if (msg) {
          activeStreamInjections.push({
            tokensKey: extractDollarSkillTokens(event.text).join("\u0000"),
            message: msg,
          });
          pi.sendMessage?.(msg, { triggerTurn: false });
        }
        return { action: "continue" };
      }
      pending = {
        tokensKey: extractDollarSkillTokens(event.text).join("\u0000"),
        items: res.items,
      };
    }
    return { action: "continue" };
  });

  pi.on("context", (event) => {
    if (activeStreamInjections.length === 0) return undefined;
    const presentIds = new Set<string>();
    for (const m of event.messages) {
      if (m.role === "custom" && m.customType === SKILL_CONTEXT_CUSTOM_TYPE) {
        const det = m.details as { identities?: unknown } | undefined;
        if (Array.isArray(det?.identities)) {
          for (const id of det.identities) if (typeof id === "string") presentIds.add(id);
        }
      }
    }
    const extractMsgText = (c: unknown): string => {
      if (typeof c === "string") return c;
      if (Array.isArray(c)) {
        return c
          .map((b) => (b && typeof b === "object" && "text" in b ? String((b as any).text) : ""))
          .join("\n");
      }
      return "";
    };

    let mutated: typeof event.messages | null = null;
    const remaining: typeof activeStreamInjections = [];
    for (const inj of activeStreamInjections) {
      const allPresent = inj.message.details.identities.every((id) => presentIds.has(id));
      if (allPresent) continue;
      const targetList = mutated ?? event.messages;
      let matchedUserIdx = -1;
      for (let i = targetList.length - 1; i >= 0; i--) {
        const msg = targetList[i]!;
        if (msg.role !== "user") continue;
        const tk = extractDollarSkillTokens(extractMsgText(msg.content)).join("\u0000");
        if (tk && tk === inj.tokensKey) {
          matchedUserIdx = i;
          break;
        }
      }
      if (matchedUserIdx >= 0) {
        if (!mutated) mutated = [...event.messages];
        mutated.splice(matchedUserIdx, 0, {
          role: "custom",
          customType: SKILL_CONTEXT_CUSTOM_TYPE,
          content: inj.message.content,
          display: inj.message.display,
          details: inj.message.details,
        });
        for (const id of inj.message.details.identities) presentIds.add(id);
      }
      remaining.push(inj);
    }
    activeStreamInjections = remaining;
    return mutated ? { messages: mutated } : undefined;
  });

  pi.on("agent_end", () => {
    activeStreamInjections = [];
  });

  pi.on("before_agent_start", async (event, ctx) => {
    activeStreamInjections = [];
    const sysOpts = event.systemPromptOptions;
    let legacyStripped: string | string[] | undefined;
    let systemPromptChanged = false;

    if (sysOpts && Array.isArray(sysOpts.skills)) {
      sysOpts.skills = sysOpts.skills.filter((s) => s?.name !== "skill-catalog");
      if (typeof sysOpts.forceSystemPrompt === "string") {
        sysOpts.forceSystemPrompt = stripCatalogSkillFromSystemPrompt(sysOpts.forceSystemPrompt);
      }
    } else {
      const rawSystemPrompt = event.systemPrompt;
      legacyStripped = stripCatalogSkillFromSystemPrompt(rawSystemPrompt);
      systemPromptChanged = legacyStripped !== undefined && legacyStripped !== rawSystemPrompt;
    }

    const promptText = typeof event.prompt === "string" ? event.prompt : "";
    const promptTokensKey = extractDollarSkillTokens(promptText).join("\u0000");
    let items: ResolvedItem[] = [];
    if (pending && promptTokensKey && pending.tokensKey === promptTokensKey) {
      items = pending.items;
      pending = null;
    } else {
      pending = null;
      if (promptText) {
        const fb = await prepareDollarSkills(promptText, ctx, false);
        if (fb.ok) {
          items = fb.items;
        }
      }
    }

    const message = buildCustomInjectionMessage(items, ctx);

    if (!systemPromptChanged && !message) return undefined;
    return {
      ...(systemPromptChanged ? { systemPrompt: legacyStripped } : {}),
      ...(message ? { message } : {}),
    };
  });
}

export default function ntnSkillsPiExtension(pi: ExtensionAPI): void {
  registerNtnSkillsExtension(pi);
}
