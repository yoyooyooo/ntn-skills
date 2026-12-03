import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as nodePath from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  type CatalogEntry,
  type LoadedSkillResult,
  type SkillKind,
  type SkillVisibility,
  findSkillsCommand,
  loadSkillCommand,
  makeCoreLiveLayer,
  normalizeSkillSlug,
  normalizeUuid,
  resolveStorePaths,
  sha256Hex,
  syncCommand,
} from "@ntn-skills/core";
import { Effect } from "effect";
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
  block?: string;
  alreadyLoaded: boolean;
};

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
  const re = /(?:^|(?<=\s))\$([a-z][a-z0-9]*(?:-[a-z0-9]+)*)(?=\s|$|[.,;:!?])/g;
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

const runCore = <A, E>(eff: Effect.Effect<A, E, any>): Promise<A> =>
  Effect.runPromise(eff.pipe(Effect.provide(makeCoreLiveLayer())) as Effect.Effect<A, E, never>);

function makeDefaultRunner(): PrefetchRunner {
  return {
    load: (name, libraryId) =>
      runCore(loadSkillCommand({ name, ...(libraryId ? { libraryId } : {}) })),
    syncIncremental: async (immediate = false) => {
      await runCore(syncCommand({ dedupeWindowMs: immediate ? 0 : 5_000 }));
    },
    readCatalogEntries: async (cwd) => {
      const localSkillDirs = await scanLocalSkillDirs(cwd);
      const raw = await fsp.readFile(resolveStorePaths().catalogPath, "utf8").catch(() => "");
      const doc = raw
        ? (JSON.parse(raw) as { updatedAt?: string; entries?: CatalogEntry[] })
        : null;
      return {
        updatedAt: doc?.updatedAt ?? null,
        catalogEntries: doc?.entries ?? [],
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
  const pairs = Object.entries(reqs ?? {}).map(([k, v]) => `${k}=${v}`);
  const reqLine = pairs.length > 0 ? `\nRequires: ${pairs.join(", ")}` : "";
  return `<skill name="${name}" location="${dir}" path="${dir}">\nReferences are relative to ${dir}.${reqLine}\n\n${md.trim()}\n</skill>`;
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
    block: formatSkillBlock(name, real, md),
    alreadyLoaded: false,
  };
}

export function registerNtnSkillsExtension(pi: ExtensionAPI, customRunner?: PrefetchRunner): void {
  const runner = customRunner ?? makeDefaultRunner();
  const coordinator = createPrefetchCoordinator(runner);
  let tuiAutocompleteInstalled = false;
  let pending: { prompt: string; items: ResolvedItem[] } | null = null;

  pi.registerMessageRenderer?.(SKILL_CONTEXT_CUSTOM_TYPE, renderLoadedSkillBox);

  const prepareDollarSkills = async (text: string, ctx: ExtensionContext, interactive: boolean) => {
    const names = extractDollarSkillTokens(text);
    if (names.length === 0) return { ok: true as const, items: [] as ResolvedItem[] };
    const isTui = interactive && ctx.mode === "tui";
    const showPending = (n: string, stage: string) =>
      isTui &&
      ctx.ui.setWidget?.(PENDING_WIDGET_KEY, (_t, th) => renderPendingSkillBox(n, stage, th));
    const clearPending = () => {
      if (!isTui) return;
      ctx.ui.setWidget?.(PENDING_WIDGET_KEY, undefined);
      ctx.ui.setStatus("ntn-skills", undefined);
    };

    const turnToken = Symbol("ntn-skill-turn");
    const activeIds = getActiveLoadedIdentities(ctx);
    let snap = await runner.readCatalogEntries(ctx.cwd);
    const items: ResolvedItem[] = [];

    try {
      for (const name of names) {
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
        if (!ce) {
          showPending(name, "syncing catalog…");
          await runner.syncIncremental(true).catch(() => undefined);
          snap = await runner.readCatalogEntries(ctx.cwd);
          ce = snap.catalogEntries.find(
            (e) =>
              e.name.toLowerCase() === name.toLowerCase() ||
              normalizeSkillSlug(e.name) === normalizeSkillSlug(name),
          );
        }
        if (!ce) {
          const lDir = snap.localSkillDirs.get(name);
          const lItem = lDir ? await resolveLocalDir(name, lDir, activeIds) : null;
          if (lItem) {
            items.push(lItem);
            continue;
          }
          clearPending();
          if (isTui)
            ctx.ui.notify(`Skill '$${name}' not found in local directories or catalog.`, "error");
          return { ok: false as const };
        }
        const identity = makeInFlightKey(ce.libraryId, ce.skillId, ce.effectiveRev);
        if (activeIds.has(identity)) {
          const fp = ce.materializedPath ? nodePath.join(ce.materializedPath, "SKILL.md") : "";
          items.push({ identity, name: ce.name, filePath: fp, alreadyLoaded: true });
          continue;
        }
        const handle = coordinator.awaitSkill(ce, turnToken);
        let unsubEsc: (() => void) | undefined;
        if (isTui) {
          showPending(ce.name, "fetching…");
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
          items.push({
            identity: id,
            name: r.entry.name,
            filePath: r.skillMarkdownPath,
            block,
            alreadyLoaded: activeIds.has(id),
          });
        } catch (err) {
          clearPending();
          if (isTui) {
            const isEsc = err instanceof EscapeCancelledError;
            ctx.ui.notify(
              isEsc ? err.message : `Failed loading '$${name}': ${String(err)}`,
              isEsc ? "warning" : "error",
            );
          }
          return { ok: false as const };
        } finally {
          unsubEsc?.();
        }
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
      "Search the local skills catalog by keyword query and/or scene (returns top ranked matches; omit all filters to view scene summary). Call skill_load(name) to read a matched skill.",
    promptSnippet: "Search the local skills catalog by keyword query or scene",
    parameters: Type.Object({
      query: Type.Optional(
        Type.String({ description: "Keywords matching skill name, description, or scene" }),
      ),
      scene: Type.Optional(Type.String({ description: "Exact scene filter (e.g. ops, coding)" })),
      visibility: Type.Optional(
        Type.Union([Type.Literal("always"), Type.Literal("discoverable"), Type.Literal("manual")], {
          description:
            "Optional visibility filter (defaults to discoverable when only scene is set)",
        }),
      ),
      kind: Type.Optional(
        Type.Union([Type.Literal("skill"), Type.Literal("router"), Type.Literal("prompt")], {
          description: "Exact kind filter (skill | router | prompt)",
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
      const hasVis = Boolean(p.visibility);
      const hasKind = Boolean(p.kind);

      if (!hasQuery && !hasScene && !hasVis && !hasKind) {
        let all = await runCore(findSkillsCommand({})).catch(async () => {
          await runner.syncIncremental(true);
          return runCore(findSkillsCommand({}));
        });
        if (all.length === 0) {
          await runner.syncIncremental().catch(() => undefined);
          all = await runCore(findSkillsCommand({}));
        }
        if (all.length === 0) {
          return {
            content: [{ type: "text", text: "Catalog is empty." }],
            details: { count: 0, shown: 0 },
          };
        }
        const disc = all.filter((e) => e.visibility === "discoverable");
        const sceneCounts = new Map<string, number>();
        for (const e of disc) {
          const scs = e.scenes.length > 0 ? e.scenes : ["general"];
          for (const s of scs) sceneCounts.set(s, (sceneCounts.get(s) ?? 0) + 1);
        }
        const summary = [...sceneCounts.entries()]
          .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
          .map(([s, c]) => `${s} (${c})`)
          .join(", ");
        const text = `Catalog overview: ${disc.length} discoverable skills (${all.length} total) across scenes: ${summary}.\nPass \`query\` (keywords) and/or \`scene\` to search specific skills.`;
        return {
          content: [{ type: "text", text }],
          details: { count: disc.length, shown: 0 },
        };
      }

      const defaultSceneVis: SkillVisibility | undefined =
        hasScene && !hasQuery && !hasVis
          ? "discoverable"
          : (p.visibility as SkillVisibility | undefined);
      const q = {
        ...(hasQuery ? { query: p.query!.trim() } : {}),
        ...(hasScene ? { scene: p.scene!.trim() } : {}),
        ...(defaultSceneVis ? { visibility: defaultSceneVis } : {}),
        ...(hasKind ? { kind: p.kind as SkillKind } : {}),
      };
      const items = await runCore(findSkillsCommand(q)).catch(async () => {
        await runner.syncIncremental(true);
        return runCore(findSkillsCommand(q));
      });

      const maxLimit = Math.min(50, Math.max(1, Math.floor(p.limit ?? 20)));
      const shown = items.slice(0, maxLimit);
      const fmt = (i: CatalogEntry) => {
        const visTag = i.visibility !== "discoverable" ? ` [${i.visibility}]` : "";
        const routerTag = i.kind === "router" ? " [router]" : "";
        const sceneTag = !hasScene && i.scenes.length > 0 ? ` (${i.scenes.join(",")})` : "";
        const flatDesc = i.description.replace(/\s+/g, " ").trim();
        const shortDesc = flatDesc.length > 200 ? `${flatDesc.slice(0, 197)}...` : flatDesc;
        return `- ${i.name}${visTag}${routerTag}${sceneTag}: ${shortDesc}`;
      };

      const lines = shown.length === 0 ? ["No matching skills found in catalog."] : shown.map(fmt);
      if (items.length > maxLimit) {
        lines.push(
          `... showing top ${maxLimit} of ${items.length} matches (narrow \`query\` or pass \`scene\`/\`visibility\`).`,
        );
      }
      if (hasScene && !hasQuery && !hasVis) {
        const manualInScene = await runCore(
          findSkillsCommand({ scene: p.scene!.trim(), visibility: "manual" }),
        ).catch(() => [] as ReadonlyArray<CatalogEntry>);
        if (manualInScene.length > 0) {
          lines.push(
            `(${manualInScene.length} manual skill(s) in scene '${p.scene!.trim()}' omitted; pass \`query\` or \`visibility: "manual"\` to search them.)`,
          );
        }
      }
      return {
        content: [{ type: "text", text: lines.join("\n") }],
        details: { count: items.length, shown: shown.length },
      };
    },
  });

  pi.registerTool({
    name: "skill_load",
    label: "Load Skill",
    description:
      "Load one skill by exact name (or hyphenated slug) and return its SKILL.md content and directory path.",
    promptSnippet: "Load a skill by name and read its SKILL.md and directory path",
    parameters: Type.Object({
      name: Type.String({ description: "Exact skill name to materialize" }),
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
        async getSuggestions(lines, cursorLine, cursorCol, options) {
          const prefixLine = (lines[cursorLine] ?? "").slice(0, cursorCol);
          const m = prefixLine.match(/(?:^|\s)\$([a-z0-9._-]*)$/i);
          if (!m) return current.getSuggestions(lines, cursorLine, cursorCol, options);
          const q = (m[1] ?? "").toLowerCase();
          const snap = await runner.readCatalogEntries(ctx.cwd);
          const byName = new Map<string, { label: string; description: string }>();
          for (const [n, dir] of snap.localSkillDirs)
            byName.set(n, { label: `$${n}`, description: `[local] ${dir}` });
          for (const ce of snap.catalogEntries) {
            const tag = ce.scenes.length > 0 ? `[${ce.scenes.join(",")}] ` : "";
            const desc = `${tag}${ce.description}`.slice(0, 90);
            byName.set(ce.name, { label: `$${ce.name}`, description: desc });
          }
          const matchQ = (n: string, d: string) =>
            !q || n.toLowerCase().includes(q) || d.toLowerCase().includes(q);
          const items = [...byName.entries()]
            .filter(([n, i]) => matchQ(n, i.description))
            .sort(([a], [b]) => a.localeCompare(b))
            .slice(0, 30)
            .map(([value, i]) => ({ value, label: i.label, description: i.description }));
          return items.length > 0 ? { items, prefix: `$${m[1] ?? ""}` } : null;
        },
        applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
          if (!prefix.startsWith("$"))
            return current.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
          void runner.readCatalogEntries(ctx.cwd).then((snap) => {
            const ce = snap.catalogEntries.find((e) => e.name === item.value);
            if (ce) coordinator.prefetch(ce);
          });
          const line = lines[cursorLine] ?? "";
          const col = Math.max(0, cursorCol - prefix.length);
          const rep = `$${item.value} `;
          const next = [...lines];
          next[cursorLine] = line.slice(0, col) + rep + line.slice(cursorCol);
          return { lines: next, cursorLine, cursorCol: col + rep.length };
        },
      }));
    }
    const updatedMs = Date.parse((await runner.readCatalogEntries(ctx.cwd)).updatedAt ?? "") || 0;
    if (!updatedMs || Date.now() - updatedMs > STALE_CATALOG_MS)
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
            entries: Array<{ name: string; filePath: string }>;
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
        const entries = toInject.map((i) => ({ name: i.name, filePath: i.filePath }));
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
