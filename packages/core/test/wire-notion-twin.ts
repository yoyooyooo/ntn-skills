import { Layer } from "effect";
import {
  NotionPort,
  StoreLiveLayer,
  type StorePort,
  type UpstreamPort,
  VALID_NOTION_LANGS,
  makeHttpOrNtnTransport,
  makeNotionServiceFromTransport,
  normalizeUuid,
} from "../src/core.public.ts";
import type { FakeUpstreamBackend } from "./fakes.ts";
import { AutoAdvanceClock } from "./test-clock.ts";

export interface WireFaultRule {
  readonly method?: string;
  readonly pathIncludes?: string;
  readonly mode:
    | {
        readonly kind: "http";
        readonly status: number;
        readonly retryAfterSec?: number;
        readonly code?: string;
        readonly message?: string;
      }
    | { readonly kind: "commit_then_503" }
    | { readonly kind: "network_error"; readonly message?: string };
  remaining: number;
}

interface StoredBlock {
  id: string;
  object: "block";
  type: string;
  in_trash: boolean;
  archived: boolean;
  has_children: boolean;
  [key: string]: any;
}

interface StoredPage {
  id: string;
  object: "page";
  parent: any;
  properties: Record<string, any>;
  in_trash: boolean;
  archived: boolean;
  last_edited_time: string;
}

function plainFromRichText(arr: any): string {
  if (!Array.isArray(arr)) return "";
  return arr.map((x) => x?.plain_text ?? x?.text?.content ?? "").join("");
}

/**
 * Deterministic, zero-latency in-memory Notion REST API (2025-09-03) protocol twin.
 * Plugs into `makeHttpOrNtnTransport({ fetchImpl, sleepImpl })` so tests exercise the REAL
 * 1,440-line `notion-client.ts` wire encoder/decoder, cursor pagination, >95-block batching,
 * Views API provisioning, rate-limiting, 429/503 retries, and readback recovery in <0.1ms.
 */
export class WireNotionTransportTwin {
  private seq = 1;
  public readonly clock = new AutoAdvanceClock(Date.now());
  public maxPageSize = 2; // Forces multi-page cursor pagination across queries & block lists!
  public strictDataSourceProperties = false;
  public requestLog: Array<{ method: string; path: string; status: number }> = [];
  public faults: WireFaultRule[] = [];

  public get clockMs(): number {
    return this.clock.currentMs;
  }

  public set clockMs(val: number) {
    this.clock.currentMs = val;
  }

  public get sleepCallsMs(): number[] {
    return this.clock.sleepCallsMs;
  }

  public readonly pages = new Map<string, StoredPage>();
  public readonly blocksById = new Map<string, StoredBlock>();
  public readonly childrenByParent = new Map<string, string[]>();
  public readonly databases = new Map<
    string,
    { id: string; title: string; parentPageId: string; dsId: string }
  >();
  public readonly dataSources = new Map<
    string,
    { id: string; databaseId: string; title: string; properties: Record<string, any> }
  >();
  public readonly views = new Map<string, any>();

  public nextUuid(prefix = "00000000-0000-4700-8000"): string {
    const tail = (this.seq++).toString(16).padStart(12, "0");
    return `${prefix}-${tail}`;
  }

  public nowMinuteIso(): string {
    const d = new Date(this.clockMs);
    d.setUTCSeconds(0, 0);
    return d.toISOString();
  }

  public advanceMinutes(mins: number): void {
    this.clock.advanceMinutes(mins);
  }

  public seedRootPage(pageId: string): void {
    const id = normalizeUuid(pageId);
    if (!this.pages.has(id)) {
      this.pages.set(id, {
        id,
        object: "page",
        parent: { type: "workspace", workspace: true },
        properties: {
          title: { title: [{ type: "text", text: { content: "Root" }, plain_text: "Root" }] },
        },
        in_trash: false,
        archived: false,
        last_edited_time: this.nowMinuteIso(),
      });
    }
    if (!this.childrenByParent.has(id)) {
      this.childrenByParent.set(id, []);
    }
  }

  public enqueueFault(rule: Omit<WireFaultRule, "remaining"> & { count?: number }): void {
    this.faults.push({ ...rule, remaining: rule.count ?? 1 });
  }

  public readonly fetchImpl: typeof fetch = async (input, init) => {
    const urlStr =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const u = new URL(urlStr);
    const method = (init?.method ?? "GET").toUpperCase();
    const fullPath = `${u.pathname}${u.search}`;
    const auth = new Headers(init?.headers).get("authorization") ?? "";
    if (!auth.startsWith("Bearer ") || auth.slice(7).trim() === "invalid_token") {
      this.requestLog.push({ method, path: fullPath, status: 401 });
      return new Response(
        JSON.stringify({ code: "unauthorized", message: "API token is invalid." }),
        {
          status: 401,
          headers: { "content-type": "application/json" },
        },
      );
    }

    const body = init?.body ? JSON.parse(String(init.body)) : undefined;

    const matchedFault = this.faults.find(
      (f) =>
        f.remaining > 0 &&
        (!f.method || f.method.toUpperCase() === method) &&
        (!f.pathIncludes || fullPath.includes(f.pathIncludes)),
    );

    if (matchedFault && matchedFault.mode.kind !== "commit_then_503") {
      matchedFault.remaining--;
      if (matchedFault.mode.kind === "network_error") {
        throw new TypeError(matchedFault.mode.message ?? "fetch failed: socket hang up");
      }
      const st = matchedFault.mode.status;
      this.requestLog.push({ method, path: fullPath, status: st });
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (matchedFault.mode.retryAfterSec !== undefined) {
        headers["retry-after"] = String(matchedFault.mode.retryAfterSec);
      }
      return new Response(
        JSON.stringify({
          code: matchedFault.mode.code ?? (st === 429 ? "rate_limited" : "service_unavailable"),
          message: matchedFault.mode.message ?? `Simulated HTTP ${st}`,
        }),
        { status: st, headers },
      );
    }

    try {
      const payload = this.handleRoute(method, u, body);
      if (matchedFault && matchedFault.mode.kind === "commit_then_503") {
        matchedFault.remaining--;
        this.requestLog.push({ method, path: fullPath, status: 503 });
        return new Response(
          JSON.stringify({
            code: "service_unavailable",
            message: "Upstream gateway timed out after commit",
          }),
          { status: 503, headers: { "content-type": "application/json" } },
        );
      }
      this.requestLog.push({ method, path: fullPath, status: 200 });
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: {
          "content-type": "application/json",
          date: new Date(this.clockMs).toUTCString(),
          "x-notion-server-time-ms": String(this.clockMs),
        },
      });
    } catch (err: any) {
      const status = typeof err?.status === "number" ? err.status : 400;
      this.requestLog.push({ method, path: fullPath, status });
      return new Response(
        JSON.stringify({
          code: err?.code ?? "validation_error",
          message: err?.message ?? String(err),
        }),
        { status, headers: { "content-type": "application/json" } },
      );
    }
  };

  private normalizeInputRichText(propVal: any): any {
    if (!propVal || typeof propVal !== "object") return propVal;
    const clone = structuredClone(propVal);
    if (!clone.type) {
      for (const k of [
        "title",
        "rich_text",
        "select",
        "multi_select",
        "checkbox",
        "relation",
        "url",
        "date",
        "files",
      ] as const) {
        if (k in clone) {
          clone.type = k;
          break;
        }
      }
    }
    for (const k of ["title", "rich_text"] as const) {
      if (Array.isArray(clone[k])) {
        clone[k] = clone[k].map((seg: any) => ({
          ...seg,
          plain_text: seg.plain_text ?? seg.text?.content ?? "",
        }));
      }
    }
    return clone;
  }

  private storeBlockTree(parentId: string, rawChildren: ReadonlyArray<any>): StoredBlock[] {
    if (rawChildren.length > 100) {
      throw Object.assign(
        new Error(`body.children.length should be <= 100, got ${rawChildren.length}`),
        {
          status: 400,
          code: "validation_error",
        },
      );
    }
    const parentKey = normalizeUuid(parentId);
    const list = this.childrenByParent.get(parentKey) ?? [];
    const created: StoredBlock[] = [];
    for (const raw of rawChildren) {
      const bid = this.nextUuid("00000000-0000-4701-8000");
      const type = raw.type;
      const typeContent = structuredClone(raw[type] ?? {});
      if (
        type === "code" &&
        (typeof typeContent.language !== "string" || !VALID_NOTION_LANGS.has(typeContent.language))
      ) {
        throw Object.assign(
          new Error(`Invalid Notion code.language: ${String(typeContent.language)}`),
          {
            status: 400,
            code: "validation_error",
          },
        );
      }
      for (const field of ["rich_text", "caption"] as const) {
        if (Array.isArray(typeContent[field])) {
          if (typeContent[field].length > 100) {
            throw Object.assign(
              new Error(`${field}.length should be <= 100, got ${typeContent[field].length}`),
              {
                status: 400,
                code: "validation_error",
              },
            );
          }
          for (const seg of typeContent[field]) {
            const content = seg.text?.content ?? seg.plain_text ?? "";
            if (content.length > 2000) {
              throw Object.assign(
                new Error(`${field} segment exceeds 2000 chars (${content.length})`),
                {
                  status: 400,
                  code: "validation_error",
                },
              );
            }
            seg.plain_text = content;
          }
        }
      }
      const nestedChildren: any[] | undefined = Array.isArray(typeContent.children)
        ? typeContent.children
        : undefined;
      Reflect.deleteProperty(typeContent, "children");
      const hasChildren = Boolean(nestedChildren && nestedChildren.length > 0);
      const blk: StoredBlock = {
        id: bid,
        object: "block",
        type,
        in_trash: false,
        archived: false,
        has_children: hasChildren,
        [type]: typeContent,
      };
      this.blocksById.set(bid, blk);
      list.push(bid);
      created.push(blk);
      if (hasChildren && nestedChildren) {
        this.storeBlockTree(bid, nestedChildren);
      }
    }
    this.childrenByParent.set(parentKey, list);
    return created;
  }

  private paginate<T>(
    items: ReadonlyArray<T>,
    cursorParam: string | null,
    pageSizeParam?: number,
  ): any {
    const limit = Math.min(pageSizeParam ?? 100, this.maxPageSize);
    const startIdx = cursorParam ? Number(cursorParam) : 0;
    const slice = items.slice(startIdx, startIdx + limit);
    const nextIdx = startIdx + slice.length;
    const hasMore = nextIdx < items.length;
    return {
      object: "list",
      results: slice,
      has_more: hasMore,
      next_cursor: hasMore ? String(nextIdx) : null,
    };
  }

  private matchesFilter(page: StoredPage, filter: any): boolean {
    if (!filter) return true;
    if (Array.isArray(filter.and)) {
      return filter.and.every((sub: any) => this.matchesFilter(page, sub));
    }
    if (Array.isArray(filter.or)) {
      return filter.or.some((sub: any) => this.matchesFilter(page, sub));
    }
    if (filter.timestamp === "last_edited_time" && filter.last_edited_time?.on_or_after) {
      return Date.parse(page.last_edited_time) >= Date.parse(filter.last_edited_time.on_or_after);
    }
    const propName = filter.property;
    const propVal = page.properties?.[propName];
    if (filter.relation?.contains) {
      const target = normalizeUuid(filter.relation.contains);
      const rels: any[] = propVal?.relation ?? [];
      return rels.some((r) => normalizeUuid(r.id) === target);
    }
    if (filter.rich_text?.equals !== undefined) {
      const txt = plainFromRichText(propVal?.rich_text ?? propVal?.title);
      return txt === filter.rich_text.equals;
    }
    if (filter.title?.equals !== undefined) {
      const txt = plainFromRichText(propVal?.title ?? propVal?.rich_text);
      return txt === filter.title.equals;
    }
    if (filter.multi_select?.contains !== undefined) {
      const items: any[] = propVal?.multi_select ?? [];
      return items.some((it) => it?.name === filter.multi_select.contains);
    }
    if (filter.select?.equals !== undefined) {
      return (propVal?.select?.name ?? null) === filter.select.equals;
    }
    if (filter.select?.does_not_equal !== undefined) {
      return (propVal?.select?.name ?? null) !== filter.select.does_not_equal;
    }
    return true;
  }

  private handleRoute(method: string, u: URL, body: any): any {
    const path = u.pathname;

    // 1. Blocks children GET / PATCH
    const blkChildrenMatch = path.match(/^\/v1\/blocks\/([^/]+)\/children$/);
    if (blkChildrenMatch) {
      const pid = normalizeUuid(blkChildrenMatch[1]!);
      if (method === "GET") {
        const ids = this.childrenByParent.get(pid) ?? [];
        const blocks = ids.map((id) => this.blocksById.get(id)!).filter(Boolean);
        return this.paginate(
          blocks,
          u.searchParams.get("start_cursor"),
          Number(u.searchParams.get("page_size") ?? "100"),
        );
      }
      if (method === "PATCH") {
        const created = this.storeBlockTree(pid, body?.children ?? []);
        const parentPage = this.pages.get(pid);
        if (parentPage) parentPage.last_edited_time = this.nowMinuteIso();
        return { object: "list", results: created };
      }
    }

    // 2. Block DELETE
    const blkMatch = path.match(/^\/v1\/blocks\/([^/]+)$/);
    if (blkMatch && method === "DELETE") {
      const bid = normalizeUuid(blkMatch[1]!);
      const blk = this.blocksById.get(bid);
      if (!blk)
        throw Object.assign(new Error(`Block ${bid} not found`), {
          status: 404,
          code: "object_not_found",
        });
      blk.in_trash = true;
      blk.archived = true;
      return blk;
    }

    // 3. Databases POST / GET
    if (path === "/v1/databases" && method === "POST") {
      const parentPageId = normalizeUuid(body.parent.page_id);
      this.seedRootPage(parentPageId);
      const dbId = this.nextUuid("00000000-0000-4702-8000");
      const dsId = this.nextUuid("00000000-0000-4703-8000");
      const title = plainFromRichText(body.title);
      const rawProps = body.initial_data_source?.properties ?? {};
      const storedProps: Record<string, any> = {};
      for (const [k, v] of Object.entries(rawProps) as Array<[string, any]>) {
        storedProps[k] = {
          id: `prop-${k.toLowerCase().replace(/\s+/g, "-")}`,
          name: k,
          ...v,
          ...(v.relation?.data_source_id && v.relation?.dual_property !== undefined
            ? {
                type: "relation",
                relation: {
                  ...v.relation,
                  dual_property: {
                    synced_property_id: `sync-prop-${k.toLowerCase()}`,
                    synced_property_name: `Synced ${k}`,
                  },
                },
              }
            : {}),
        };
        if (v.relation?.data_source_id && v.relation?.dual_property !== undefined) {
          const targetDs = this.dataSources.get(normalizeUuid(v.relation.data_source_id));
          if (targetDs) {
            const syncId = `sync-prop-${k.toLowerCase()}`;
            targetDs.properties[`Synced ${k}`] = {
              id: syncId,
              name: `Synced ${k}`,
              type: "relation",
            };
          }
        }
      }
      this.databases.set(dbId, { id: dbId, title, parentPageId, dsId });
      this.dataSources.set(dsId, { id: dsId, databaseId: dbId, title, properties: storedProps });

      // Attach child_database block onto parent page
      const dbBlk: StoredBlock = {
        id: dbId,
        object: "block",
        type: "child_database",
        in_trash: false,
        archived: false,
        has_children: false,
        child_database: { title },
      };
      this.blocksById.set(dbId, dbBlk);
      const pList = this.childrenByParent.get(parentPageId) ?? [];
      pList.push(dbId);
      this.childrenByParent.set(parentPageId, pList);

      // Default view created automatically by Notion
      const defViewId = this.nextUuid("00000000-0000-4704-8000");
      this.views.set(defViewId, {
        object: "view",
        id: defViewId,
        database_id: dbId,
        data_source_id: dsId,
        name: "Default view",
        type: "table",
        filter: null,
      });

      return {
        object: "database",
        id: dbId,
        title: body.title,
        data_sources: [{ id: dsId, name: title }],
      };
    }

    const dbGetMatch = path.match(/^\/v1\/databases\/([^/]+)$/);
    if (dbGetMatch && method === "GET") {
      const dbId = normalizeUuid(dbGetMatch[1]!);
      const db = this.databases.get(dbId);
      if (!db)
        throw Object.assign(new Error(`Database ${dbId} not found`), {
          status: 404,
          code: "object_not_found",
        });
      return { object: "database", id: db.id, data_sources: [{ id: db.dsId, name: db.title }] };
    }

    // 4. Data sources GET / PATCH / query
    const dsQueryMatch = path.match(/^\/v1\/data_sources\/([^/]+)\/query$/);
    if (dsQueryMatch && method === "POST") {
      const dsId = normalizeUuid(dsQueryMatch[1]!);
      if (!this.dataSources.has(dsId)) {
        throw Object.assign(new Error(`Data source ${dsId} not found`), {
          status: 404,
          code: "object_not_found",
        });
      }
      const matching = [...this.pages.values()].filter(
        (p) =>
          p.parent?.type === "data_source_id" &&
          normalizeUuid(p.parent.data_source_id) === dsId &&
          !p.in_trash &&
          !p.archived &&
          this.matchesFilter(p, body?.filter),
      );
      return this.paginate(matching, body?.start_cursor ?? null, body?.page_size);
    }

    const dsMatch = path.match(/^\/v1\/data_sources\/([^/]+)$/);
    if (dsMatch) {
      const dsId = normalizeUuid(dsMatch[1]!);
      const ds = this.dataSources.get(dsId);
      if (!ds)
        throw Object.assign(new Error(`Data source ${dsId} not found`), {
          status: 404,
          code: "object_not_found",
        });
      if (method === "GET") {
        return {
          object: "data_source",
          id: ds.id,
          parent: { database_id: ds.databaseId },
          properties: ds.properties,
        };
      }
      if (method === "PATCH") {
        for (const [k, v] of Object.entries(body?.properties ?? {}) as Array<[string, any]>) {
          const byIdEntry = Object.entries(ds.properties).find(([, pv]) => pv?.id === k);
          if (v === null) {
            if (byIdEntry) Reflect.deleteProperty(ds.properties, byIdEntry[0]);
            else Reflect.deleteProperty(ds.properties, k);
          } else if (byIdEntry && v.name) {
            const oldVal = byIdEntry[1];
            Reflect.deleteProperty(ds.properties, byIdEntry[0]);
            ds.properties[v.name] = { ...oldVal, name: v.name };
          } else {
            ds.properties[k] = { id: `prop-${k.toLowerCase()}`, name: k, ...v };
          }
        }
        return { object: "data_source", id: ds.id, properties: ds.properties };
      }
    }

    // 5. Pages POST / GET / PATCH
    if (path === "/v1/pages" && method === "POST") {
      if (this.strictDataSourceProperties && body?.parent?.type === "data_source_id") {
        const parentDs = this.dataSources.get(normalizeUuid(body.parent.data_source_id));
        if (parentDs) {
          for (const k of Object.keys(body?.properties ?? {})) {
            if (!(k in parentDs.properties)) {
              throw Object.assign(
                new Error(`${k} is not a property that exists on data source ${parentDs.title}.`),
                { status: 400, code: "validation_error" },
              );
            }
          }
        }
      }
      const pid = this.nextUuid("00000000-0000-4705-8000");
      const normProps: Record<string, any> = {};
      for (const [k, v] of Object.entries(body?.properties ?? {})) {
        normProps[k] = this.normalizeInputRichText(v);
      }
      const iso = this.nowMinuteIso();
      const page: StoredPage = {
        id: pid,
        object: "page",
        parent: body.parent,
        properties: normProps,
        in_trash: false,
        archived: false,
        last_edited_time: iso,
      };
      this.pages.set(pid, page);
      this.childrenByParent.set(pid, []);
      if (Array.isArray(body?.children) && body.children.length > 0) {
        this.storeBlockTree(pid, body.children);
      }
      if (body?.parent?.type === "page_id") {
        const parentId = normalizeUuid(body.parent.page_id);
        const title = plainFromRichText(normProps.title?.title ?? normProps.Name?.title);
        const childBlk: StoredBlock = {
          id: pid,
          object: "block",
          type: "child_page",
          in_trash: false,
          archived: false,
          has_children: true,
          child_page: { title },
        };
        this.blocksById.set(pid, childBlk);
        const pList = this.childrenByParent.get(parentId) ?? [];
        // Insert Upstream Files child_page at row 1 (matching Notion page structure expectation)
        pList.unshift(pid);
        this.childrenByParent.set(parentId, pList);
      }
      return page;
    }

    const pageMatch = path.match(/^\/v1\/pages\/([^/]+)$/);
    if (pageMatch) {
      const pid = normalizeUuid(pageMatch[1]!);
      const page = this.pages.get(pid);
      if (!page)
        throw Object.assign(new Error(`Page ${pid} not found`), {
          status: 404,
          code: "object_not_found",
        });
      if (method === "GET") return page;
      if (method === "PATCH") {
        if (body?.properties) {
          if (this.strictDataSourceProperties && page.parent?.type === "data_source_id") {
            const parentDs = this.dataSources.get(normalizeUuid(page.parent.data_source_id));
            if (parentDs) {
              for (const k of Object.keys(body.properties)) {
                if (!(k in parentDs.properties)) {
                  throw Object.assign(
                    new Error(
                      `${k} is not a property that exists on data source ${parentDs.title}.`,
                    ),
                    { status: 400, code: "validation_error" },
                  );
                }
              }
            }
          }
          for (const [k, v] of Object.entries(body.properties)) {
            page.properties[k] = this.normalizeInputRichText(v);
          }
        }
        if (typeof body?.in_trash === "boolean") {
          page.in_trash = body.in_trash;
          const maybeBlk = this.blocksById.get(pid);
          if (maybeBlk) maybeBlk.in_trash = body.in_trash;
        }
        if (typeof body?.archived === "boolean") {
          page.archived = body.archived;
          const maybeBlk = this.blocksById.get(pid);
          if (maybeBlk) maybeBlk.archived = body.archived;
        }
        page.last_edited_time = this.nowMinuteIso();
        return page;
      }
    }

    // 6. Views GET / POST / PATCH / DELETE
    if (path === "/v1/views") {
      if (method === "GET") {
        const dbId = normalizeUuid(u.searchParams.get("database_id") ?? "");
        const list = [...this.views.values()]
          .filter((v) => normalizeUuid(v.database_id) === dbId)
          .map((v) => ({ object: "view", id: v.id }));
        return { object: "list", results: list, has_more: false, next_cursor: null };
      }
      if (method === "POST") {
        const vid = this.nextUuid("00000000-0000-4706-8000");
        const v = { object: "view", id: vid, ...body };
        this.views.set(vid, v);
        return v;
      }
    }
    const viewMatch = path.match(/^\/v1\/views\/([^/]+)$/);
    if (viewMatch) {
      const vid = normalizeUuid(viewMatch[1]!);
      const v = this.views.get(vid);
      if (!v)
        throw Object.assign(new Error(`View ${vid} not found`), {
          status: 404,
          code: "object_not_found",
        });
      if (method === "GET") return v;
      if (method === "PATCH") {
        const next = { ...v, ...body };
        this.views.set(vid, next);
        return next;
      }
      if (method === "DELETE") {
        this.views.delete(vid);
        return { object: "view", id: vid, deleted: true };
      }
    }

    throw Object.assign(new Error(`Unhandled wire twin route: ${method} ${path}`), {
      status: 404,
      code: "route_not_found",
    });
  }

  public toNotionService(options?: {
    readonly notionToken?: string;
    readonly minIntervalMs?: number;
    readonly homeDir?: string;
    readonly configPath?: string;
  }) {
    const transport = makeHttpOrNtnTransport({
      notionToken: options?.notionToken ?? "ntn_wire_twin_token",
      minIntervalMs: options?.minIntervalMs ?? 0,
      fetchImpl: this.fetchImpl,
      ...(options?.homeDir ? { homeDir: options.homeDir } : {}),
      ...(options?.configPath ? { configPath: options.configPath } : {}),
    });
    return makeNotionServiceFromTransport(transport);
  }

  public makeCoreWireLayer(args: {
    readonly homeDir: string;
    readonly configPath: string;
    readonly fakeUpstream: FakeUpstreamBackend;
    readonly notionToken?: string;
    readonly minIntervalMs?: number;
    readonly useExternalClock?: boolean;
  }): Layer.Layer<NotionPort | StorePort | UpstreamPort> {
    const storeLayer = StoreLiveLayer({ homeDir: args.homeDir, configPath: args.configPath });
    const upstreamLayer = args.fakeUpstream.toLayer().pipe(Layer.provide(storeLayer));
    const base = Layer.mergeAll(
      storeLayer,
      Layer.succeed(
        NotionPort,
        this.toNotionService({
          homeDir: args.homeDir,
          configPath: args.configPath,
          ...(args.notionToken !== undefined ? { notionToken: args.notionToken } : {}),
          ...(args.minIntervalMs !== undefined ? { minIntervalMs: args.minIntervalMs } : {}),
        }),
      ),
      upstreamLayer,
    );
    return args.useExternalClock ? base : base.pipe(Layer.provideMerge(this.clock.toLayer()));
  }
}
