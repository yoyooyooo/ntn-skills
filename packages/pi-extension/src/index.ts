import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as nodePath from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  type CatalogEntry,
  type LibrarySnapshotState,
  type LoadedSkillResult,
  type SkillVisibility,
  findSkillsCommand,
  formatLoadedSkillBlock,
  formatLoadedSourceBlock,
  formatSkillCatalogOverview,
  formatSkillFindResults,
  hydrateCatalogEntrySource,
  loadSkillCommand,
  makeCoreLiveLayer,
  matchesSourceFilter,
  normalizeSkillSlug,
  normalizeUuid,
  resolveEntrySourceInfo,
  resolveStorePaths,
  sha256Hex,
  syncCommand,
} from "@ntn-skills/core";
import { Clock, Effect } from "effect";
import { Type } from "typebox";
import { renderLoadedSkillBox, renderPendingSkillBox, skillLoadToolRenderers } from "./tui-view.ts";

const STALE_CATALOG_MS = 10 * 60 * 1000;
const PENDING_WIDGET_KEY = "ntn-skills-pending";
export const SKILL_CONTEXT_CUSTOM_TYPE = "ntn-skills-context";

export class EscapeCancelledError extends Error {
  readonly _tag = "EscapeCancelledError";
  constructor(skillName: string) {
    super(`Cancelled loading skill '$${skillName}' via Escape.`);
  }
}

export interface CatalogView {
  readonly updatedAt: string | null;
  readonly catalogEntries: ReadonlyArray<CatalogEntry>;
  readonly localSkillDirs: ReadonlyMap<string, string>;
}

export type SkillLoader = (
  name: string,
  lib: string | undefined,
  sig: AbortSignal,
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
  const groups = new Map<string, SourceGroup>();
  for (const e of entries) {
    if (!e.enabled) continue;
    const info = resolveEntrySourceInfo(e);
    if (!info.sourceSlug) continue;
    const existing = groups.get(info.sourceSlug);
    if (existing) {
      existing.members.push(e);
    } else {
      groups.set(info.sourceSlug, {
        libraryId: e.libraryId,
        slug: info.sourceSlug,
        name: info.sourceName ?? info.sourceSlug,
        repoUrl: e.originRepoUrl,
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
  const ensureStarted = (e: CatalogEntry): InFlight => {
    const key = makeInFlightKey(e.libraryId, e.skillId, e.effectiveRev);
    const existing = inFlight.get(key);
    if (existing && !existing.settled) return existing;
    const ac = new AbortController();
    let promise: Promise<LoadedSkillResult>;
    try {
      promise = runner.load(e.name, e.libraryId, ac.signal);
    } catch (err) {
      promise = Promise.reject(err);
    }
    const rec: InFlight = { key, waiters: new Set(), ac, settled: false, promise };
    const settle = () => {
      rec.settled = true;
      inFlight.delete(key);
    };
    rec.promise.then(settle, settle);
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
  const stripped = text.replace(/```[\s\S]*?```/g, " ").replace(/`[^`\n]*`/g, " ");
  const re =
    /(?:^|(?<=\s))\$([a-z][a-z0-9]*(?:-[a-z0-9]+)*(?:\/(?:\*|[a-z][a-z0-9]*(?:-[a-z0-9]+)*)?)?)(?=\s|$|[.,;:!?])/g;
  const found = new Set<string>();
  for (const m of stripped.matchAll(re)) if (m[1]) found.add(m[1]);
  return [...found];
}

async function scanLocalSkillDirs(cwd: string): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  const roots = [
    nodePath.join(process.env.HOME?.trim() || os.homedir(), ".agents/skills"),
    nodePath.join(process.env.HOME?.trim() || os.homedir(), ".pi/agent/skills"),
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

function makeDefaultRunner(): PrefetchRunner {
  return {
    load: (name, libraryId) =>
      defaultRunCore(loadSkillCommand({ name, ...(libraryId ? { libraryId } : {}) })),
    syncIncremental: async (immediate = false) => {
      await defaultRunCore(syncCommand({ dedupeWindowMs: immediate ? 0 : 5_000 }));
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
      const hydratedEntries = (doc?.entries ?? []).map((e) =>
        hydrateCatalogEntrySource(e, doc?.libraries?.[e.libraryId]?.sources),
      );
      return {
        updatedAt: doc?.updatedAt ?? null,
        catalogEntries: hydratedEntries,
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
): string {
  return formatLoadedSkillBlock({
    name,
    dir,
    markdown: md,
    ...(reqs ? { requiresPaths: reqs } : {}),
  });
}

function getActiveLoadedIdentities(ctx: ExtensionContext): Set<string> {
  const out = new Set<string>();
  for (const m of ctx.sessionManager?.buildSessionContext?.()?.messages ?? []) {
    const det = m?.details as { identities?: unknown; identity?: unknown } | undefined;
    if (!det || typeof det !== "object") continue;
    const isCustom = m.role === "custom" && m.customType === SKILL_CONTEXT_CUSTOM_TYPE;
    if (isCustom && Array.isArray(det.identities)) {
      for (const id of det.identities) if (typeof id === "string") out.add(id);
    } else if (m.role === "toolResult" && typeof det.identity === "string") {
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
): Promise<ResolvedItem | null> {
  const md = await fsp.readFile(nodePath.join(dir, "SKILL.md"), "utf8").catch(() => null);
  if (md === null) return null;
  const real = await fsp.realpath(dir).catch(() => dir);
  const filePath = nodePath.join(real, "SKILL.md");
  const identity = `local:${real}:${sha256Hex(md).slice(0, 16)}`;
  if (active.has(identity)) return { identity, name, filePath, alreadyLoaded: true };
  return {
    identity,
    name,
    filePath,
    block: formatSkillBlock(name, real, md, reqs),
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
  const runner = customRunner ?? makeDefaultRunner();
  const coordinator = createPrefetchCoordinator(runner);
  let tuiAutocompleteInstalled = false;
  let pending: { prompt: string; items: ResolvedItem[] } | null = null;

  pi.registerMessageRenderer?.(SKILL_CONTEXT_CUSTOM_TYPE, renderLoadedSkillBox);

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
    let sourceGroups = buildSourceGroups(snap.catalogEntries);
    const items: ResolvedItem[] = [];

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

    const findSourceGroup = (rawSource: string): SourceGroup | undefined => {
      const qLower = rawSource.trim().toLowerCase();
      const qSlug = normalizeSkillSlug(rawSource);
      return (
        sourceGroups.get(qLower) ??
        (qSlug ? sourceGroups.get(qSlug) : undefined) ??
        [...sourceGroups.values()].find(
          (g) => g.name.toLowerCase() === qLower || normalizeSkillSlug(g.name) === qSlug,
        )
      );
    };

    const loadCatalogEntry = async (
      ce: CatalogEntry,
      rawTokenLabel: string,
    ): Promise<ResolvedItem | null> => {
      const identity = makeInFlightKey(ce.libraryId, ce.skillId, ce.effectiveRev);
      if (activeIds.has(identity)) {
        const fp = ce.materializedPath ? nodePath.join(ce.materializedPath, "SKILL.md") : "";
        return { identity, name: ce.name, filePath: fp, kind: "skill", alreadyLoaded: true };
      }
      const handle = coordinator.awaitSkill(ce, turnToken);
      let unsubEsc: (() => void) | undefined;
      if (isTui) {
        showPending(ce.name, "fetching…", "skill");
        unsubEsc = ctx.ui.onTerminalInput((d) => {
          if (d !== "\x1b") return undefined;
          handle.cancelWaiter();
          return { consume: true };
        });
      }
      try {
        const r = await handle.promise;
        const id = makeInFlightKey(r.entry.libraryId, r.entry.skillId, r.entry.effectiveRev);
        const reqs = r.requiresPaths as Record<string, string>;
        const block = formatSkillBlock(r.entry.name, r.storeDir, r.skillMarkdown, reqs);
        return {
          identity: id,
          name: r.entry.name,
          filePath: r.skillMarkdownPath,
          kind: "skill",
          block,
          alreadyLoaded: activeIds.has(id),
        };
      } catch (err) {
        clearPending();
        if (isTui) {
          const isEsc = err instanceof EscapeCancelledError;
          ctx.ui.notify(
            isEsc ? err.message : `Failed loading '$${rawTokenLabel}': ${String(err)}`,
            isEsc ? "warning" : "error",
          );
        }
        return null;
      } finally {
        unsubEsc?.();
      }
    };

    try {
      for (const name of names) {
        // 1) Explicit Source reference: `$source/` or `$source/*`
        if (name.endsWith("/") || name.endsWith("/*")) {
          const srcKey = name.replace(/\/\*?$/, "");
          let group = findSourceGroup(srcKey);
          if (!group) {
            showPending(srcKey, "syncing catalog…", "source");
            await runner.syncIncremental(true).catch(() => undefined);
            snap = await runner.readCatalogEntries(ctx.cwd);
            sourceGroups = buildSourceGroups(snap.catalogEntries);
            group = findSourceGroup(srcKey);
          }
          if (!group) {
            clearPending();
            if (isTui) {
              ctx.ui.notify(`Source '$${name}' not found in local skills catalog.`, "error");
            }
            return { ok: false as const };
          }
          items.push(resolveSourceGroupItem(group));
          continue;
        }

        // 2) Scoped member Skill reference: `$source/skill`
        if (name.includes("/")) {
          const slashIdx = name.indexOf("/");
          const srcPart = name.slice(0, slashIdx);
          const skillPart = name.slice(slashIdx + 1);
          const findScoped = () =>
            snap.catalogEntries.find(
              (e) =>
                matchesSourceFilter(e, srcPart) &&
                (e.name.toLowerCase() === skillPart.toLowerCase() ||
                  normalizeSkillSlug(e.name) === normalizeSkillSlug(skillPart)),
            );
          let ce = findScoped();
          if (!ce) {
            showPending(name, "syncing catalog…", "skill");
            await runner.syncIncremental(true).catch(() => undefined);
            snap = await runner.readCatalogEntries(ctx.cwd);
            sourceGroups = buildSourceGroups(snap.catalogEntries);
            ce = findScoped();
          }
          if (!ce) {
            clearPending();
            if (isTui) {
              ctx.ui.notify(`Skill '$${skillPart}' not found under source '${srcPart}'.`, "error");
            }
            return { ok: false as const };
          }
          const loadedItem = await loadCatalogEntry(ce, name);
          if (!loadedItem) return { ok: false as const };
          items.push(loadedItem);
          continue;
        }

        // 3) Bare `$name`: exact local/catalog Skill wins; falls back to Source index card if no same-name Skill exists
        const hiDirs = [
          nodePath.join(ctx.cwd, ".pi/skills", name),
          nodePath.join(process.env.HOME?.trim() || os.homedir(), ".pi/agent/skills", name),
        ];
        const hi =
          (await resolveLocalDir(name, hiDirs[0]!, activeIds)) ??
          (await resolveLocalDir(name, hiDirs[1]!, activeIds));
        if (hi) {
          items.push(hi);
          continue;
        }
        let ce = snap.catalogEntries.find(
          (e) =>
            e.name.toLowerCase() === name.toLowerCase() ||
            normalizeSkillSlug(e.name) === normalizeSkillSlug(name),
        );
        let lDir = !ce ? snap.localSkillDirs.get(name) : undefined;
        let lItem = lDir ? await resolveLocalDir(name, lDir, activeIds) : null;
        if (lItem) {
          items.push(lItem);
          continue;
        }
        let fallbackGroup = !ce ? findSourceGroup(name) : undefined;
        if (!ce && !fallbackGroup) {
          showPending(name, "syncing catalog…");
          await runner.syncIncremental(true).catch(() => undefined);
          snap = await runner.readCatalogEntries(ctx.cwd);
          sourceGroups = buildSourceGroups(snap.catalogEntries);
          ce = snap.catalogEntries.find(
            (e) =>
              e.name.toLowerCase() === name.toLowerCase() ||
              normalizeSkillSlug(e.name) === normalizeSkillSlug(name),
          );
          if (!ce) {
            lDir = snap.localSkillDirs.get(name);
            lItem = lDir ? await resolveLocalDir(name, lDir, activeIds) : null;
            if (lItem) {
              items.push(lItem);
              continue;
            }
            fallbackGroup = findSourceGroup(name);
          }
        }
        if (!ce && fallbackGroup) {
          items.push(resolveSourceGroupItem(fallbackGroup));
          continue;
        }
        if (!ce) {
          clearPending();
          if (isTui)
            ctx.ui.notify(`Skill '$${name}' not found in local directories or catalog.`, "error");
          return { ok: false as const };
        }
        const loadedItem = await loadCatalogEntry(ce, name);
        if (!loadedItem) return { ok: false as const };
        items.push(loadedItem);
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
      limit: Type.Optional(
        Type.Number({ description: "Max results to return (default 20, max 50)" }),
      ),
    }),
    annotations: { readOnlyHint: true },
    async execute(_id, p) {
      const hasQuery = Boolean(p.query?.trim());
      const hasScene = Boolean(p.scene?.trim());
      const hasSource = Boolean(p.source?.trim());
      const hasVis = Boolean(p.visibility);

      if (!hasQuery && !hasScene && !hasSource && !hasVis) {
        let all = await runCore(findSkillsCommand({})).catch(async () => {
          await runner.syncIncremental(true);
          return runCore(findSkillsCommand({}));
        });
        if (all.length === 0) {
          await runner.syncIncremental().catch(() => undefined);
          all = await runCore(findSkillsCommand({}));
        }
        const overview = formatSkillCatalogOverview(all);
        return {
          content: [{ type: "text", text: overview.text }],
          details: { count: overview.discoverableCount, shown: 0 },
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
      };
      const items = await runCore(findSkillsCommand(q)).catch(async () => {
        await runner.syncIncremental(true);
        return runCore(findSkillsCommand(q));
      });

      let omittedManualCount = 0;
      if (hasScene && !hasSource && !hasQuery && !hasVis) {
        const manualInScene = await runCore(
          findSkillsCommand({ scene: p.scene!.trim(), visibility: "manual" }),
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
      return {
        content: [{ type: "text", text: formatted.text }],
        details: { count: formatted.totalCount, shown: formatted.shownCount },
      };
    },
  });

  pi.registerTool({
    name: "skill_load",
    label: "Load Skill",
    description:
      "Load one skill by exact name, hyphenated slug, or '<source>/<skill>' and return its SKILL.md content and directory path.",
    promptSnippet: "Load a skill by name and read its SKILL.md and directory path",
    parameters: Type.Object({
      name: Type.String({
        description: "Exact skill name, hyphenated slug, or '<source>/<skill>' to materialize",
      }),
      refresh: Type.Optional(Type.Boolean({ description: "Force sync before loading" })),
    }),
    annotations: { readOnlyHint: true },
    ...skillLoadToolRenderers,
    async execute(_id, p) {
      const r = p.refresh
        ? await runCore(loadSkillCommand({ name: p.name, refresh: true }))
        : await runner.load(p.name, undefined, new AbortController().signal);
      const reqs = r.requiresPaths as Record<string, string>;
      const text = formatSkillBlock(r.entry.name, r.storeDir, r.skillMarkdown, reqs);
      const identity = makeInFlightKey(r.entry.libraryId, r.entry.skillId, r.entry.effectiveRev);
      const details = { identity, storeDir: r.storeDir, effectiveRev: r.entry.effectiveRev };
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
        const next = defs((await runner.readCatalogEntries(ctx.cwd)).catalogEntries);
        const changed = prev.size !== next.size || [...next].some((k) => !prev.has(k));
        const hint = changed ? " Run `/reload` to refresh active session default skills." : "";
        const msg = `Synced ${rep.catalogCount} skills (exported=${rep.exportedCount}).${hint}`;
        if (ctx.mode === "tui") ctx.ui.notify(msg, "info");
        return;
      }
      const st = await runner.readCatalogEntries(ctx.cwd);
      const nAlways = st.catalogEntries.filter((e) => e.visibility === "always").length;
      const nDisc = st.catalogEntries.filter((e) => e.visibility === "discoverable").length;
      const msg = `Skills catalog: ${st.catalogEntries.length} total (always=${nAlways}, discoverable=${nDisc}), updated ${st.updatedAt ?? "never"}.`;
      if (ctx.mode === "tui") ctx.ui.notify(msg, "info");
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
          if (/(?:^|\s)\$([a-z0-9._/*-]*)$/i.test(prefixLine)) return true;
          return current.shouldTriggerFileCompletion
            ? current.shouldTriggerFileCompletion(lines, cursorLine, cursorCol)
            : true;
        },
        async getSuggestions(lines, cursorLine, cursorCol, options) {
          const prefixLine = (lines[cursorLine] ?? "").slice(0, cursorCol);
          const m = prefixLine.match(/(?:^|\s)\$([a-z0-9._/*-]*)$/i);
          if (!m) return current.getSuggestions(lines, cursorLine, cursorCol, options);
          const rawToken = m[1] ?? "";
          const snap = await runner.readCatalogEntries(ctx.cwd);
          const sourceGroups = buildSourceGroups(snap.catalogEntries);

          // Stage 2: `$source/<memberQuery>` -> scoped member list (up to 100 items, no 30-item truncation)
          if (rawToken.includes("/")) {
            const slashIdx = rawToken.indexOf("/");
            const srcRaw = rawToken.slice(0, slashIdx);
            const memberQuery = rawToken.slice(slashIdx + 1).toLowerCase();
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

          const catalogNamesLower = new Set<string>();
          for (const ce of snap.catalogEntries) {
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
              candidates.push({
                value: ce.name,
                label: `$${ce.name}`,
                description: desc,
                tier,
                sortKey: `1:${nameSlug}`,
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
            const slashIdx = item.value.indexOf("/");
            const srcSlug =
              normalizeSkillSlug(item.value.slice(0, slashIdx)) || item.value.slice(0, slashIdx);
            const rawMember = item.value.slice(slashIdx + 1);
            const memberSlug = normalizeSkillSlug(rawMember) || rawMember;
            void runner.readCatalogEntries(ctx.cwd).then((snap) => {
              const ce = snap.catalogEntries.find(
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
    const updatedMs = Date.parse((await runner.readCatalogEntries(ctx.cwd)).updatedAt ?? "") || 0;
    const nowMs = customCoreLayer ? await runCore(Clock.currentTimeMillis) : Date.now();
    if (!updatedMs || nowMs - updatedMs > STALE_CATALOG_MS)
      void runner.syncIncremental().catch(() => undefined);
  });

  pi.on("input", async (event, ctx) => {
    const res = await prepareDollarSkills(event.text, ctx, true);
    if (!res.ok) return { action: "handled" };
    if (res.items.length > 0) pending = { prompt: event.text, items: res.items };
    return { action: "continue" };
  });

  pi.on("before_agent_start", async (event, ctx) => {
    const rawSystemPrompt = event.systemPrompt;
    const stripped = stripCatalogSkillFromSystemPrompt(rawSystemPrompt);
    const systemPromptChanged = stripped !== undefined && stripped !== rawSystemPrompt;

    const sysOpts = (event as { systemPromptOptions?: { skills?: Array<{ name?: string }> } })
      .systemPromptOptions;
    if (Array.isArray(sysOpts?.skills)) {
      sysOpts.skills = sysOpts.skills.filter((s) => s?.name !== "skill-catalog");
    }

    let items: ResolvedItem[] = [];
    if (pending && pending.prompt === event.prompt) {
      items = pending.items;
      pending = null;
    } else {
      pending = null;
      const fb = await prepareDollarSkills(event.prompt, ctx, false);
      if (fb.ok) {
        items = fb.items;
      }
    }

    let message:
      | {
          customType: string;
          content: string;
          display: boolean;
          details: {
            identities: string[];
            skills: string[];
            entries: Array<{ name: string; filePath: string; kind?: "skill" | "source" }>;
          };
        }
      | undefined;

    if (items.length > 0) {
      const active = getActiveLoadedIdentities(ctx);
      const toInject = items.filter((i) => !i.alreadyLoaded && !active.has(i.identity) && i.block);
      const loaded = items.filter((i) => i.alreadyLoaded || active.has(i.identity));
      if (ctx.mode === "tui" && loaded.length > 0) {
        const names = loaded.map((i) => i.name).join(", ");
        ctx.ui.notify(`ntn-skills: already in context — ${names}`, "info");
      }
      if (toInject.length > 0) {
        const entries = toInject.map((i) => ({
          name: i.name,
          filePath: i.filePath,
          ...(i.kind ? { kind: i.kind } : {}),
        }));
        const identities = toInject.map((i) => i.identity);
        const skills = toInject.map((i) => i.name);
        const content = toInject.map((i) => i.block!).join("\n\n");
        message = {
          customType: SKILL_CONTEXT_CUSTOM_TYPE,
          content,
          display: ctx.mode === "tui",
          details: { identities, skills, entries },
        };
      }
    }

    if (!systemPromptChanged && !message) return undefined;
    return {
      ...(systemPromptChanged ? { systemPrompt: stripped } : {}),
      ...(message ? { message } : {}),
    };
  });
}

export default function ntnSkillsPiExtension(pi: ExtensionAPI): void {
  registerNtnSkillsExtension(pi);
}
