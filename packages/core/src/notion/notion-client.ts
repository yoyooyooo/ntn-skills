import { AsyncLocalStorage } from "node:async_hooks";
import { spawn } from "node:child_process";
import * as nodeHttp from "node:http";
import * as nodeHttps from "node:https";
import { Clock, Context, Duration, Effect, Layer } from "effect";
import { AuthError, ConflictError, NotionApiError } from "../domain/errors.ts";
import {
  type FileOverlayStatus,
  type FileRecord,
  type LibraryBinding,
  PRODUCTION_LIBRARY_ID,
  type SkillLifecycleStatus,
  type SkillRecord,
  type SkillVisibility,
  type SourcePolicy,
  type SourceRecord,
  UPSTREAM_FILES_PAGE_TITLE,
} from "../domain/models.ts";
import {
  computeOverlapWindowIso,
  formatSha256WithBase,
  isValidSkillSlug,
  normalizeRootPrefixSpec,
  normalizeSkillSlug,
  normalizeUuid,
  parseSha256WithBase,
} from "../domain/policy.ts";
import { readStoredCredentials } from "../store/credentials.ts";
import { appendBoundedTelemetry } from "../store/telemetry.ts";
import {
  NTN_BINARY_TEXT_PREFIX,
  type NotionBlock,
  binaryBase64ToBlocks,
  codeContentToBlocks,
  extractSkillPageContent,
  extractSupportingFileContent,
  markdownToBlocks,
  prepareSkillMarkdownForNotionBody,
  richTextToPlain,
} from "./markdown-blocks.ts";

export interface QueryDeltaResult {
  readonly sources: ReadonlyArray<SourceRecord>;
  readonly skills: ReadonlyArray<SkillRecord>;
  readonly files: ReadonlyArray<FileRecord>;
  readonly serverNowMs?: number;
}

export interface UpsertFileInput {
  readonly libraryId: string;
  readonly filesDs: string;
  readonly existingPageId: string | null;
  readonly skillId: string;
  readonly path: string;
  readonly status: "override" | "delete";
  readonly externalUrl: string;
  readonly sha256: string;
  readonly baseSha256?: string;
  readonly executable: boolean;
  readonly textContent: string | null;
}

export interface UpdateSkillPropsInput {
  readonly libraryId: string;
  readonly skillId: string;
  readonly name?: string;
  readonly description?: string;
  readonly enabled?: boolean;
  readonly visibility?: SkillVisibility;
  readonly profiles?: ReadonlyArray<string>;
  readonly scenes?: ReadonlyArray<string>;
  readonly requiresIds?: ReadonlyArray<string>;
  readonly originSourceId?: string | null;
  readonly sourcePath?: string;
  readonly customMain?: boolean;
  readonly customDescription?: boolean;
  readonly localPatch?: string;
  readonly revision?: string;
  readonly previewHash?: string;
  readonly status?: "active" | "draft" | "retired";
}

export interface CreateSkillInput {
  readonly libraryId: string;
  readonly skillsDs: string;
  readonly name: string;
  readonly description: string;
  readonly enabled: boolean;
  readonly visibility: SkillVisibility;
  readonly profiles: ReadonlyArray<string>;
  readonly scenes: ReadonlyArray<string>;
  readonly requiresIds: ReadonlyArray<string>;
  readonly originSourceId: string | null;
  readonly sourcePath: string;
  readonly customMain: boolean;
  readonly customDescription?: boolean;
  readonly localPatch?: string;
  readonly revision: string;
  readonly previewHash: string;
  readonly status?: "active" | "draft";
  readonly markdownBody: string;
}

export interface CreateSourceInput {
  readonly libraryId: string;
  readonly sourcesDs: string;
  readonly name: string;
  readonly repoUrl: string;
  readonly ref: string;
  readonly rootPrefix?: string;
  readonly pinnedCommit: string;
  readonly policy: SourcePolicy;
  readonly enabled: boolean;
}

export interface BootstrapLibraryResult {
  readonly binding: LibraryBinding;
  readonly createdTables: ReadonlyArray<"sources" | "skills" | "files">;
}

export interface QueryDeltaScopeFilter {
  readonly profiles: ReadonlyArray<string>;
  readonly bareSkillNames: ReadonlyArray<string>;
}

export interface NotionService {
  readonly discoverLibrary: (
    rootPageId: string,
  ) => Effect.Effect<LibraryBinding, NotionApiError | AuthError>;
  readonly bootstrapLibrary: (
    rootPageId: string,
  ) => Effect.Effect<BootstrapLibraryResult, NotionApiError | AuthError | ConflictError>;
  readonly queryDelta: (args: {
    readonly libraryId: string;
    readonly binding: LibraryBinding;
    readonly watermarkIso: string | null;
    readonly scopeFilter?: QueryDeltaScopeFilter;
  }) => Effect.Effect<QueryDeltaResult, NotionApiError | AuthError>;
  readonly getSourceRecord: (
    sourcePageId: string,
  ) => Effect.Effect<SourceRecord | null, NotionApiError | AuthError>;
  readonly getSkillRecord: (
    skillPageId: string,
  ) => Effect.Effect<SkillRecord | null, NotionApiError | AuthError>;
  readonly getFileRecord: (
    filePageId: string,
  ) => Effect.Effect<FileRecord | null, NotionApiError | AuthError>;
  readonly getSkillFiles: (args: {
    readonly filesDs: string;
    readonly skillId: string;
  }) => Effect.Effect<ReadonlyArray<FileRecord>, NotionApiError | AuthError>;
  readonly readSkillBody: (
    skillPageId: string,
    opts?: { readonly skipPageMeta?: boolean },
  ) => Effect.Effect<
    {
      readonly rawMarkdown: string;
      readonly upstreamFilesPageId: string | null;
      readonly lastEditedTime: string;
    },
    NotionApiError | AuthError
  >;
  readonly readFileBody: (args: {
    readonly filePageId: string;
    readonly filePath: string;
  }) => Effect.Effect<string, NotionApiError | AuthError>;
  readonly upsertFilePage: (
    input: UpsertFileInput,
  ) => Effect.Effect<{ readonly pageId: string }, NotionApiError | AuthError | ConflictError>;
  readonly archivePage: (args: {
    readonly libraryId: string;
    readonly pageId: string;
  }) => Effect.Effect<void, NotionApiError | AuthError | ConflictError>;
  readonly writeSkillBody: (args: {
    readonly libraryId: string;
    readonly skillId: string;
    readonly markdownBody: string;
    readonly preserveUpstreamChild: boolean;
  }) => Effect.Effect<
    { readonly upstreamFilesPageId: string | null },
    NotionApiError | AuthError | ConflictError
  >;
  readonly updateSkillProps: (
    input: UpdateSkillPropsInput,
  ) => Effect.Effect<void, NotionApiError | AuthError | ConflictError>;
  readonly createSkillPage: (
    input: CreateSkillInput,
  ) => Effect.Effect<SkillRecord, NotionApiError | AuthError | ConflictError>;
  readonly createSourcePage: (
    input: CreateSourceInput,
  ) => Effect.Effect<SourceRecord, NotionApiError | AuthError | ConflictError>;
  readonly updateSourceProps: (args: {
    readonly libraryId: string;
    readonly sourcesDs?: string;
    readonly sourceId: string;
    readonly ref?: string;
    readonly rootPrefix?: string;
    readonly pinnedCommit?: string;
    readonly lastCheckedIso?: string;
    readonly policy?: SourcePolicy;
    readonly enabled?: boolean;
  }) => Effect.Effect<void, NotionApiError | AuthError | ConflictError>;
  readonly syncUpstreamFilesChildPage: (args: {
    readonly libraryId: string;
    readonly skillId: string;
    readonly markdown: string;
  }) => Effect.Effect<string, NotionApiError | AuthError | ConflictError>;
}

export class NotionPort extends Context.Service<NotionPort, NotionService>()(
  "@ntn-skills/core/NotionPort",
) {}

function assertNotProductionInTestMode(libraryId: string): Effect.Effect<void, ConflictError> {
  if (process.env.NTN_SKILLS_TEST_ONLY !== "1") {
    return Effect.void;
  }
  const target = normalizeUuid(libraryId);
  const protectedIds = new Set<string>([PRODUCTION_LIBRARY_ID]);
  const envProtected = process.env.NTN_SKILLS_PROTECTED_LIBRARY_IDS ?? "";
  for (const raw of envProtected.split(",")) {
    const trimmed = raw.trim();
    if (trimmed) protectedIds.add(normalizeUuid(trimmed));
  }
  if (protectedIds.has(target)) {
    return Effect.fail(
      new ConflictError({
        kind: "production_guard",
        message: `Blocked write to production library (${target}) while NTN_SKILLS_TEST_ONLY=1.`,
      }),
    );
  }
  const allowedTestLib = process.env.NTN_SKILLS_TEST_LIBRARY_ID?.trim();
  if (allowedTestLib && target !== normalizeUuid(allowedTestLib)) {
    return Effect.fail(
      new ConflictError({
        kind: "production_guard",
        message: `Blocked write to non-test library (${target}) while NTN_SKILLS_TEST_ONLY=1 and NTN_SKILLS_TEST_LIBRARY_ID=${normalizeUuid(allowedTestLib)}.`,
      }),
    );
  }
  return Effect.void;
}

export interface LowLevelNotionTransport {
  readonly requestJson: (
    method: "GET" | "POST" | "PATCH" | "DELETE",
    apiPath: string,
    body?: unknown,
  ) => Promise<any>;
  readonly getLastServerTimeMs?: () => number | undefined;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface FiberClockBridge {
  readonly nowMs: () => number;
  readonly sleepMs: (ms: number) => Promise<void>;
}

const activeFiberClockStorage = new AsyncLocalStorage<FiberClockBridge>();

function parseNtnCliFailureDetails(rawOutput: string): {
  readonly status?: number;
  readonly code?: string;
} {
  const codeMatch = rawOutput.match(
    /\b(object_not_found|validation_error|rate_limited|unauthorized|restricted_resource|conflict_error|internal_server_error|service_unavailable|gateway_timeout|invalid_json|invalid_request_url|invalid_request|database_connection_unavailable|missing_version)\b/i,
  );
  const parsedCode = codeMatch?.[1]?.toLowerCase();
  const statusMatch =
    rawOutput.match(
      /(?:\(\s*|"status"\s*:\s*|\bHTTP(?:\/[\d.]+)?\s+|\bstatus(?:\s+code)?[:=\s]+)(400|401|403|404|409|429|5\d\d)\b/i,
    ) ??
    rawOutput.match(
      /\b(400|401|403|404|409|429|500|502|503|504)\s+(?:Bad Request|Unauthorized|Forbidden|Not Found|Conflict|Too Many Requests|Internal Server Error|Bad Gateway|Service Unavailable|Gateway Timeout)\b/i,
    );
  const parsedStatus = statusMatch?.[1]
    ? Number.parseInt(statusMatch[1], 10)
    : parsedCode === "object_not_found"
      ? 404
      : parsedCode === "unauthorized"
        ? 401
        : parsedCode === "rate_limited"
          ? 429
          : undefined;
  return {
    ...(parsedStatus !== undefined ? { status: parsedStatus } : {}),
    ...(parsedCode !== undefined ? { code: parsedCode } : {}),
  };
}

function isNotFoundNotionError(err: NotionApiError): boolean {
  return err.status === 404 || err.code === "object_not_found";
}

function hasActiveHttpProxyEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  for (const key of [
    "HTTPS_PROXY",
    "https_proxy",
    "HTTP_PROXY",
    "http_proxy",
    "ALL_PROXY",
    "all_proxy",
  ]) {
    if (env[key]?.trim()) return true;
  }
  return false;
}

export function directNodeFetch(rawUrl: string, init: RequestInit): Promise<Response> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(rawUrl);
    const transportMod = parsed.protocol === "https:" ? nodeHttps : nodeHttp;
    const signal = init.signal;
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("Request aborted"));
      return;
    }
    const headers: Record<string, string> = {};
    if (init.headers) {
      new Headers(init.headers).forEach((v, k) => {
        headers[k] = v;
      });
    }
    const bodyBuf =
      typeof init.body === "string"
        ? Buffer.from(init.body, "utf8")
        : init.body instanceof Uint8Array
          ? Buffer.from(init.body)
          : null;
    if (bodyBuf && !headers["content-length"] && !headers["Content-Length"]) {
      headers["Content-Length"] = String(bodyBuf.byteLength);
    }
    const req = transportMod.request(
      parsed,
      {
        method: init.method ?? "GET",
        headers,
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on("end", () => {
          if (signal) signal.removeEventListener("abort", onAbort);
          const respHeaders = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            if (Array.isArray(v)) {
              for (const item of v) respHeaders.append(k, item);
            } else if (typeof v === "string") {
              respHeaders.set(k, v);
            }
          }
          resolve(
            new Response(Buffer.concat(chunks), {
              status: res.statusCode ?? 502,
              statusText: res.statusMessage ?? "",
              headers: respHeaders,
            }),
          );
        });
        res.on("error", (err) => {
          if (signal) signal.removeEventListener("abort", onAbort);
          reject(err);
        });
      },
    );
    const onAbort = () => {
      req.destroy(signal?.reason instanceof Error ? signal.reason : new Error("Request aborted"));
    };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    req.on("error", (err) => {
      if (signal) signal.removeEventListener("abort", onAbort);
      reject(err);
    });
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

export function makeHttpOrNtnTransport(options?: {
  readonly notionToken?: string;
  readonly ntnBin?: string;
  readonly timeoutMs?: number;
  readonly minIntervalMs?: number;
  readonly configPath?: string;
  readonly homeDir?: string;
  readonly fetchImpl?: typeof fetch;
  readonly allowDirectProxyFallback?: boolean;
  readonly sleepImpl?: (ms: number) => Promise<void>;
  readonly nowImpl?: () => number;
}): LowLevelNotionTransport {
  const timeoutMs = options?.timeoutMs ?? 25_000;
  const minIntervalMs = options?.minIntervalMs ?? 280;
  const doFetch: typeof fetch =
    options?.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  const readNow = (): number =>
    options?.nowImpl
      ? options.nowImpl()
      : (activeFiberClockStorage.getStore()?.nowMs() ?? Date.now());
  const doSleep = (ms: number): Promise<void> => {
    if (options?.sleepImpl) return options.sleepImpl(ms);
    const bridge = activeFiberClockStorage.getStore();
    return bridge ? bridge.sleepMs(ms) : sleep(ms);
  };
  let nextAllowedAt = 0;
  let lastServerTimeMs: number | undefined;
  let verifiedDirectNotionFallback = false;

  const isLoopbackTestBase = (): boolean => {
    if (options?.minIntervalMs !== undefined || process.env.NTN_SKILLS_TEST_ONLY !== "1") {
      return false;
    }
    const raw = process.env.NTN_SKILLS_NOTION_API_BASE?.trim().replace(/\/+$/, "");
    return Boolean(raw && /^http:\/\/127\.0\.0\.1:\d+$/.test(raw));
  };

  const acquireSlot = async (): Promise<void> => {
    if (minIntervalMs <= 0 || isLoopbackTestBase()) return;
    const now = readNow();
    const scheduled = Math.max(now, nextAllowedAt);
    nextAllowedAt = scheduled + minIntervalMs;
    const waitMs = scheduled - now;
    if (waitMs > 0) {
      await doSleep(waitMs);
    }
  };

  return {
    async requestJson(method, apiPath, body) {
      await acquireSlot();
      const envToken =
        options?.notionToken ?? process.env.NOTION_TOKEN ?? process.env.NOTION_API_TOKEN;
      const token = envToken?.trim()
        ? envToken
        : (await readStoredCredentials(options?.configPath)).notionToken;
      const startedAt = readNow();
      const caller = process.env.NTN_SKILLS_CALLER || "cli";
      const normalizedPath = apiPath.startsWith("/") ? apiPath : `/${apiPath}`;

      if (token && token.trim().length > 0) {
        const rawLoopbackBase =
          process.env.NTN_SKILLS_TEST_ONLY === "1"
            ? process.env.NTN_SKILLS_NOTION_API_BASE?.trim().replace(/\/+$/, "")
            : undefined;
        const apiBase =
          rawLoopbackBase && /^http:\/\/127\.0\.0\.1:\d+$/.test(rawLoopbackBase)
            ? rawLoopbackBase
            : "https://api.notion.com";
        const url = `${apiBase}${normalizedPath}`;
        const isSafeIdempotent =
          method === "GET" ||
          (method === "DELETE" && normalizedPath.startsWith("/v1/blocks/")) ||
          (method === "PATCH" && normalizedPath.startsWith("/v1/pages/")) ||
          normalizedPath.endsWith("/query");
        const canFallbackDirect =
          options?.allowDirectProxyFallback === true ||
          (!options?.fetchImpl && apiBase === "https://api.notion.com" && hasActiveHttpProxyEnv());
        let attempt = 0;
        while (true) {
          attempt++;
          const ctrl = new AbortController();
          const timer = setTimeout(() => ctrl.abort(), timeoutMs);
          try {
            const init: RequestInit = {
              method,
              headers: {
                Authorization: `Bearer ${token.trim()}`,
                "Notion-Version": "2025-09-03",
                ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
              },
              redirect: "manual",
              signal: ctrl.signal,
              ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
            };
            let res: Response;
            if (canFallbackDirect && verifiedDirectNotionFallback) {
              res = await directNodeFetch(url, init);
            } else {
              try {
                res = await doFetch(url, init);
              } catch (fetchErr) {
                if (!canFallbackDirect) throw fetchErr;
                const directCtrl = new AbortController();
                const directTimer = setTimeout(() => directCtrl.abort(), timeoutMs);
                try {
                  res = await directNodeFetch(url, { ...init, signal: directCtrl.signal });
                  verifiedDirectNotionFallback = true;
                } finally {
                  clearTimeout(directTimer);
                }
              }
              if (
                canFallbackDirect &&
                !verifiedDirectNotionFallback &&
                (res.status === 407 ||
                  res.status === 502 ||
                  res.status === 503 ||
                  res.status === 504 ||
                  (res.status === 403 && !res.headers.get("x-notion-request-id")))
              ) {
                let isGenuineNotionError = false;
                if (res.status === 403) {
                  const probeTxt = await res
                    .clone()
                    .text()
                    .catch(() => "");
                  isGenuineNotionError = probeTxt.includes('"object":"error"');
                }
                if (!isGenuineNotionError) {
                  const directRes = await directNodeFetch(url, init).catch(() => null);
                  if (directRes) {
                    res = directRes;
                    if (directRes.status !== 407 && directRes.status < 502) {
                      verifiedDirectNotionFallback = true;
                    }
                  }
                }
              }
            }
            const exactServerHdr = res.headers.get("x-notion-server-time-ms");
            if (exactServerHdr && /^\d+$/.test(exactServerHdr)) {
              lastServerTimeMs = Number(exactServerHdr);
            } else {
              const dateHdr = res.headers.get("date");
              if (dateHdr) {
                const parsedDateMs = Date.parse(dateHdr);
                if (!Number.isNaN(parsedDateMs)) lastServerTimeMs = parsedDateMs;
              }
            }
            if (res.status >= 300 && res.status < 400) {
              throw new AuthError({
                provider: "notion",
                message: `Refusing unexpected HTTP ${res.status} redirect from Notion endpoint on ${method} ${normalizedPath}.`,
              });
            }
            if (res.status === 429 && attempt <= 4) {
              const retryAfterSec = Number(res.headers.get("retry-after") ?? "1");
              await doSleep(Math.min(10_000, Math.max(500, retryAfterSec * 1000)));
              continue;
            }
            if (res.status >= 500 && attempt <= 3 && isSafeIdempotent) {
              await doSleep(400 * attempt);
              continue;
            }
            const text = await res.text();
            void appendBoundedTelemetry(
              {
                ts: new Date(readNow()).toISOString(),
                caller,
                provider: "notion",
                method,
                target: normalizedPath,
                status: res.status,
                bytes: Buffer.byteLength(text),
                durationMs: Math.max(0, readNow() - startedAt),
                timedOut: false,
              },
              options?.homeDir,
            );
            const parsed = text ? JSON.parse(text) : {};
            if (!res.ok) {
              if (res.status === 401 || res.status === 403) {
                throw new AuthError({
                  provider: "notion",
                  message: parsed.message ?? `Notion HTTP ${res.status}`,
                });
              }
              throw new NotionApiError({
                message:
                  parsed.message ?? `Notion HTTP ${res.status} on ${method} ${normalizedPath}`,
                status: res.status,
                code: parsed.code,
                retryable: res.status === 429 || res.status >= 500,
              });
            }
            return parsed;
          } catch (err) {
            if (err instanceof AuthError || err instanceof NotionApiError) throw err;
            if (isSafeIdempotent && attempt <= 4 && !ctrl.signal.aborted) {
              await doSleep(400 * attempt);
              continue;
            }
            throw new NotionApiError({
              message: `Notion network/timeout error on ${method} ${normalizedPath}: ${String(err)}`,
              retryable: true,
            });
          } finally {
            clearTimeout(timer);
          }
        }
      }

      // Fallback to authenticated `ntn api` CLI with strict closed stdin (`ignore`) and process timeout
      const ntnBin = options?.ntnBin ?? "ntn";
      const args = ["api", normalizedPath, "-X", method];
      if (body !== undefined) {
        args.push("-d", JSON.stringify(body));
      }

      return new Promise((resolve, reject) => {
        const child = spawn(ntnBin, args, {
          stdio: ["ignore", "pipe", "pipe"],
          env: process.env,
        });
        let stdout = "";
        let stderr = "";
        let killedByTimeout = false;
        const timer = setTimeout(() => {
          killedByTimeout = true;
          child.kill("SIGTERM");
        }, timeoutMs);

        child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");
        child.stdout.on("data", (chunk) => {
          stdout += chunk;
        });
        child.stderr.on("data", (chunk) => {
          stderr += chunk;
        });
        child.on("error", (err) => {
          clearTimeout(timer);
          reject(
            new AuthError({
              provider: "notion",
              message: `NOTION_TOKEN is unset and ntn CLI failed to spawn: ${err.message}`,
            }),
          );
        });
        child.on("close", (code) => {
          clearTimeout(timer);
          if (killedByTimeout) {
            void appendBoundedTelemetry(
              {
                ts: new Date(readNow()).toISOString(),
                caller,
                provider: "notion",
                method,
                target: normalizedPath,
                status: 0,
                bytes: Buffer.byteLength(stdout),
                durationMs: Math.max(0, readNow() - startedAt),
                timedOut: true,
              },
              options?.homeDir,
            );
            reject(
              new NotionApiError({
                message: `ntn api timed out after ${timeoutMs}ms on ${method} ${normalizedPath}`,
                retryable: true,
              }),
            );
            return;
          }
          if (code !== 0) {
            const combinedOutput = `${stderr}\n${stdout}`;
            const parsedFailure = parseNtnCliFailureDetails(combinedOutput);
            if (
              parsedFailure.status === 401 ||
              parsedFailure.code === "unauthorized" ||
              /not logged in|unauthorized|authentication/i.test(combinedOutput)
            ) {
              reject(
                new AuthError({
                  provider: "notion",
                  message: `Notion authentication failed: ${(stderr || stdout).trim().slice(0, 240)}`,
                }),
              );
              return;
            }
            const isRetryable =
              parsedFailure.status === 429 ||
              (parsedFailure.status !== undefined && parsedFailure.status >= 500) ||
              parsedFailure.code === "rate_limited" ||
              parsedFailure.code === "service_unavailable" ||
              parsedFailure.code === "gateway_timeout" ||
              /502|503|504|429|timeout/i.test(combinedOutput);
            reject(
              new NotionApiError({
                message: `ntn api exited ${code} on ${method} ${normalizedPath}: ${(stderr || stdout).trim().slice(0, 300)}`,
                ...(parsedFailure.status !== undefined ? { status: parsedFailure.status } : {}),
                ...(parsedFailure.code !== undefined ? { code: parsedFailure.code } : {}),
                retryable: isRetryable,
              }),
            );
            return;
          }
          try {
            const jsonStart = stdout.indexOf("{");
            const cleanJson = jsonStart >= 0 ? stdout.slice(jsonStart) : stdout;
            const parsed = cleanJson.trim() ? JSON.parse(cleanJson) : {};
            if (parsed.object === "error") {
              reject(
                new NotionApiError({
                  message: parsed.message ?? `Notion API error on ${method} ${normalizedPath}`,
                  status: parsed.status,
                  code: parsed.code,
                  retryable: parsed.status === 429 || parsed.status >= 500,
                }),
              );
              return;
            }
            void appendBoundedTelemetry(
              {
                ts: new Date(readNow()).toISOString(),
                caller,
                provider: "notion",
                method,
                target: normalizedPath,
                status: 200,
                bytes: Buffer.byteLength(cleanJson),
                durationMs: Math.max(0, readNow() - startedAt),
                timedOut: false,
              },
              options?.homeDir,
            );
            resolve(parsed);
          } catch (e) {
            reject(
              new NotionApiError({
                message: `Invalid JSON from ntn api on ${method} ${normalizedPath}: ${String(e)}`,
              }),
            );
          }
        });
      });
    },
    getLastServerTimeMs: () => lastServerTimeMs,
  };
}

function propPlain(prop: any): string {
  if (!prop) return "";
  switch (prop.type) {
    case "title":
      return richTextToPlain(prop.title);
    case "rich_text":
      return richTextToPlain(prop.rich_text);
    case "select":
      return prop.select?.name ?? "";
    case "url":
      return prop.url ?? "";
    default:
      return "";
  }
}

function propCheckbox(prop: any): boolean {
  return Boolean(prop?.checkbox);
}

function propMultiSelect(prop: any): string[] {
  if (!prop?.multi_select || !Array.isArray(prop.multi_select)) return [];
  return prop.multi_select.map((o: any) => String(o.name)).filter(Boolean);
}

function propRelations(prop: any): string[] {
  if (!prop?.relation || !Array.isArray(prop.relation)) return [];
  return prop.relation.map((r: any) => normalizeUuid(String(r.id))).filter(Boolean);
}

function propFilesUrls(prop: any): string[] {
  if (!prop?.files || !Array.isArray(prop.files)) return [];
  const urls: string[] = [];
  for (const f of prop.files) {
    const u = f?.file?.url ?? f?.external?.url;
    if (typeof u === "string" && u.length > 0) urls.push(u);
  }
  return urls;
}

export function decodeSourcePage(page: any): SourceRecord {
  const p = page.properties ?? {};
  const repoUrl = propPlain(p["Repo URL"]).trim();
  const ref = propPlain(p.Ref).trim() || "HEAD";
  const rootPrefix = normalizeRootPrefixSpec(propPlain(p["Root Prefix"]));
  const explicitPinned = propPlain(p["Pinned Commit"]).trim();
  const pinnedCommit = explicitPinned || (/^[0-9a-f]{40}$/i.test(ref) ? ref : "");
  const rawPolicy = propPlain(p.Policy);
  const policy: SourcePolicy =
    rawPolicy === "track" || rawPolicy === "pinned" || rawPolicy === "manual"
      ? rawPolicy
      : "manual";

  return {
    id: normalizeUuid(page.id),
    name: propPlain(p.Name).trim(),
    repoUrl,
    ref,
    rootPrefix,
    pinnedCommit,
    policy,
    enabled: propCheckbox(p.Enabled) && !page.in_trash && !page.archived,
    lastChecked: p["Last Checked"]?.date?.start ?? null,
    lastEditedTime: page.last_edited_time ?? new Date(0).toISOString(),
  };
}

export function decodeSkillPage(page: any): SkillRecord {
  const p = page.properties ?? {};
  const origins = propRelations(p.Origin);
  const sourcePath = propPlain(p["Source Path"]).trim();
  const scenes = propMultiSelect(p.Scenes);
  const rawVis = propPlain(p.Visibility).trim();
  const visibility: SkillVisibility =
    rawVis === "always" || rawVis === "discoverable" || rawVis === "manual"
      ? rawVis
      : propCheckbox(p["Default Context"])
        ? "always"
        : "manual";
  const statusSelect = propPlain(p.Status).trim();
  const status: SkillLifecycleStatus =
    statusSelect === "draft" || statusSelect === "retired" ? statusSelect : "active";
  const enabled =
    propCheckbox(p.Enabled) && status !== "retired" && !page.in_trash && !page.archived;
  const rawAliases =
    p.Aliases?.type === "multi_select"
      ? propMultiSelect(p.Aliases)
      : p.Aliases
        ? propPlain(p.Aliases).split(/[\s,;]+/)
        : [];
  const aliases = [
    ...new Set(
      rawAliases
        .map((a) => a.trim().toLowerCase())
        .filter((a) => a.length > 0 && isValidSkillSlug(a)),
    ),
  ];

  return {
    id: normalizeUuid(page.id),
    name: propPlain(p.Name).trim(),
    description: propPlain(p.Description).trim(),
    enabled,
    status,
    ...(aliases.length > 0 ? { aliases } : {}),
    visibility,
    profiles: propMultiSelect(p.Profiles),
    scenes,
    requiresIds: propRelations(p.Requires),
    originSourceId: origins[0] ?? null,
    sourcePath,
    customMain: propCheckbox(p["Custom Main"]),
    customDescription: propCheckbox(p["Custom Description"]),
    localPatch: propPlain(p["Local Patch"]).trim(),
    revision: propPlain(p.Revision).trim(),
    previewHash: propPlain(p["Preview Hash"]).trim(),
    lastEditedTime: page.last_edited_time ?? new Date(0).toISOString(),
  };
}

export function decodeFilePage(page: any): FileRecord | null {
  if (page.in_trash || page.archived) return null;
  const p = page.properties ?? {};
  const skillIds = propRelations(p.Skill);
  if (skillIds.length === 0) return null;
  const path = (propPlain(p.Path) || propPlain(p.Name)).trim();
  if (!path) return null;

  const rawStatus = propPlain(p.Status);
  const status: FileOverlayStatus = rawStatus === "delete" ? "delete" : "override";
  const executable = propCheckbox(p.Executable) || path.toLowerCase().endsWith(".sh");
  const attachmentUrls = propFilesUrls(p.Attachment);
  const parsedSha = parseSha256WithBase(propPlain(p.SHA256).trim());

  return {
    id: normalizeUuid(page.id),
    skillId: skillIds[0]!,
    path,
    status,
    externalUrl: propPlain(p["External URL"]).trim(),
    sha256: parsedSha.sha256,
    ...(parsedSha.baseSha256 ? { baseSha256: parsedSha.baseSha256 } : {}),
    executable,
    attachmentUrls,
    lastEditedTime: page.last_edited_time ?? new Date(0).toISOString(),
  };
}

export function makeNotionServiceFromTransport(transport: LowLevelNotionTransport): NotionService {
  const wrap = <A>(thunk: () => Promise<A>): Effect.Effect<A, NotionApiError | AuthError> =>
    Effect.withFiber((fiber) => {
      const clock = fiber.getRef(Clock.Clock);
      const bridge: FiberClockBridge = {
        nowMs: () => clock.currentTimeMillisUnsafe(),
        sleepMs: (ms: number) =>
          Effect.runPromise(Effect.provide(clock.sleep(Duration.millis(ms)), fiber.context)),
      };
      return Effect.tryPromise({
        try: () => activeFiberClockStorage.run(bridge, thunk),
        catch: (err) => {
          if (err instanceof AuthError || err instanceof NotionApiError) return err;
          return new NotionApiError({ message: String(err) });
        },
      });
    });

  const listAllBlockChildren = async (blockId: string): Promise<NotionBlock[]> => {
    const id = normalizeUuid(blockId);
    const out: NotionBlock[] = [];
    let cursor: string | undefined;
    while (true) {
      const qs = cursor
        ? `?page_size=100&start_cursor=${encodeURIComponent(cursor)}`
        : "?page_size=100";
      const d = await transport.requestJson("GET", `/v1/blocks/${id}/children${qs}`);
      for (const b of d.results ?? []) {
        if (!b.in_trash && !b.archived) out.push(b);
      }
      if (!d.has_more || !d.next_cursor) break;
      cursor = d.next_cursor;
    }
    return out;
  };

  const queryDataSourcePages = async (
    dsId: string,
    bodyFilter?: Record<string, any>,
  ): Promise<any[]> => {
    const id = normalizeUuid(dsId);
    const rows: any[] = [];
    let cursor: string | undefined;
    while (true) {
      const payload: Record<string, any> = { page_size: 100, ...(bodyFilter ?? {}) };
      if (cursor) payload.start_cursor = cursor;
      const d = await transport.requestJson("POST", `/v1/data_sources/${id}/query`, payload);
      rows.push(...(d.results ?? []));
      if (!d.has_more || !d.next_cursor) break;
      cursor = d.next_cursor;
    }
    return rows;
  };

  const appendBlockBatches = async (
    parentId: string,
    blocks: ReadonlyArray<NotionBlock>,
  ): Promise<void> => {
    const pid = normalizeUuid(parentId);
    for (let i = 0; i < blocks.length; i += 95) {
      const batch = blocks.slice(i, i + 95);
      await transport.requestJson("PATCH", `/v1/blocks/${pid}/children`, { children: batch });
    }
  };

  const ensuredSourcesRootPrefixDs = new Set<string>();

  const inspectOrEnsureSourcesRootPrefixColumn = async (
    sourcesDsId: string,
    autoCreateIfMissing: boolean,
  ): Promise<boolean> => {
    const dsId = normalizeUuid(sourcesDsId);
    if (ensuredSourcesRootPrefixDs.has(dsId)) return true;
    const ds = await transport.requestJson("GET", `/v1/data_sources/${dsId}`);
    if (ds?.properties?.["Root Prefix"]) {
      ensuredSourcesRootPrefixDs.add(dsId);
      return true;
    }
    if (!autoCreateIfMissing) {
      return false;
    }
    await transport.requestJson("PATCH", `/v1/data_sources/${dsId}`, {
      properties: {
        "Root Prefix": { rich_text: {} },
      },
    });
    ensuredSourcesRootPrefixDs.add(dsId);
    return true;
  };

  return {
    discoverLibrary: (rootPageId) =>
      wrap(async () => {
        const blocks = await listAllBlockChildren(rootPageId);
        const found: Partial<Record<"skills" | "sources" | "files", string>> = {};

        for (const b of blocks) {
          if (b.type !== "child_database") continue;
          const title = String(b.child_database?.title ?? "")
            .trim()
            .toLowerCase();
          if (title !== "skills" && title !== "sources" && title !== "files") continue;
          const db = await transport.requestJson("GET", `/v1/databases/${normalizeUuid(b.id)}`);
          const dsId = db.data_sources?.[0]?.id ?? b.id;
          found[title] = normalizeUuid(dsId);
        }

        if (!found.skills || !found.sources || !found.files) {
          throw new NotionApiError({
            message: `Root page ${rootPageId} is missing required child databases (found: ${Object.keys(found).join(", ") || "none"}; expected: Skills, Sources, Files).`,
          });
        }

        return {
          skills_ds: found.skills,
          sources_ds: found.sources,
          files_ds: found.files,
        };
      }),

    bootstrapLibrary: (rootPageId) =>
      Effect.gen(function* () {
        const rootId = normalizeUuid(rootPageId);
        yield* assertNotProductionInTestMode(rootId);
        return yield* wrap(async () => {
          const blocks = await listAllBlockChildren(rootId);
          const found: Partial<Record<"skills" | "sources" | "files", string>> = {};
          let skillsDbId: string | null = null;
          let hasCallout = false;

          for (const b of blocks) {
            if (b.type === "callout") hasCallout = true;
            if (b.type !== "child_database") continue;
            const title = String(b.child_database?.title ?? "")
              .trim()
              .toLowerCase();
            if (title !== "skills" && title !== "sources" && title !== "files") continue;
            const dbId = normalizeUuid(b.id);
            if (title === "skills") skillsDbId = dbId;
            const db = await transport.requestJson("GET", `/v1/databases/${dbId}`);
            const dsId = db.data_sources?.[0]?.id ?? b.id;
            found[title] = normalizeUuid(dsId);
          }

          const createdTables: Array<"sources" | "skills" | "files"> = [];

          const createChildDb = async (title: string, properties: Record<string, any>) => {
            const db = await transport.requestJson("POST", "/v1/databases", {
              parent: { type: "page_id", page_id: rootId },
              title: [{ type: "text", text: { content: title } }],
              is_inline: true,
              initial_data_source: { properties },
            });
            const dsId = normalizeUuid(db.data_sources?.[0]?.id ?? db.id);
            const ds = await transport.requestJson("GET", `/v1/data_sources/${dsId}`);
            return { dbId: normalizeUuid(db.id), dsId, ds };
          };

          if (!found.sources) {
            const created = await createChildDb("Sources", {
              Name: { title: {} },
              "Repo URL": { url: {} },
              Ref: { rich_text: {} },
              "Root Prefix": { rich_text: {} },
              "Pinned Commit": { rich_text: {} },
              Policy: {
                select: {
                  options: [
                    { name: "track", color: "green" },
                    { name: "pinned", color: "yellow" },
                    { name: "manual", color: "gray" },
                  ],
                },
              },
              Enabled: { checkbox: {} },
              "Last Checked": { date: {} },
            });
            found.sources = created.dsId;
            createdTables.push("sources");
          }

          if (!found.skills) {
            const created = await createChildDb("Skills", {
              Name: { title: {} },
              Description: { rich_text: {} },
              Enabled: { checkbox: {} },
              Visibility: {
                select: {
                  options: [
                    { name: "always", color: "green" },
                    { name: "discoverable", color: "blue" },
                    { name: "manual", color: "gray" },
                  ],
                },
              },
              Profiles: {
                multi_select: {
                  options: [{ name: "default", color: "blue" }],
                },
              },
              Scenes: { multi_select: {} },
              Origin: {
                relation: {
                  data_source_id: found.sources,
                  dual_property: {},
                },
              },
              "Source Path": { rich_text: {} },
              "Custom Main": { checkbox: {} },
              "Custom Description": { checkbox: {} },
              "Local Patch": { rich_text: {} },
              Revision: { rich_text: {} },
              "Preview Hash": { rich_text: {} },
              Status: {
                select: {
                  options: [
                    { name: "active", color: "green" },
                    { name: "draft", color: "yellow" },
                    { name: "retired", color: "gray" },
                  ],
                },
              },
            });
            skillsDbId = created.dbId;
            found.skills = created.dsId;
            createdTables.push("skills");

            // Rename reverse relation on Sources to "Skills"
            const syncedSkillsPropId =
              created.ds?.properties?.Origin?.relation?.dual_property?.synced_property_id;
            if (syncedSkillsPropId) {
              await transport.requestJson("PATCH", `/v1/data_sources/${found.sources}`, {
                properties: {
                  [syncedSkillsPropId]: { name: "Skills" },
                },
              });
            }

            // Add self-relation Requires on Skills
            await transport.requestJson("PATCH", `/v1/data_sources/${found.skills}`, {
              properties: {
                Requires: {
                  relation: {
                    data_source_id: found.skills,
                    single_property: {},
                  },
                },
              },
            });
          } else {
            // Idempotently ensure v2.4+ customization columns exist on pre-existing Skills data source
            const existingSkillsDs: any = await transport
              .requestJson("GET", `/v1/data_sources/${found.skills}`)
              .catch(() => null);
            if (existingSkillsDs?.properties) {
              const missingProps: Record<string, any> = {};
              if (!existingSkillsDs.properties["Custom Description"]) {
                missingProps["Custom Description"] = { checkbox: {} };
              }
              if (!existingSkillsDs.properties["Local Patch"]) {
                missingProps["Local Patch"] = { rich_text: {} };
              }
              if (Object.keys(missingProps).length > 0) {
                await transport.requestJson("PATCH", `/v1/data_sources/${found.skills}`, {
                  properties: missingProps,
                });
              }
            }
          }

          if (skillsDbId && found.skills) {
            const skillsWasCreated = createdTables.includes("skills");
            const notRetiredRule = {
              property: "Status",
              select: { does_not_equal: "retired" },
            };
            const isRetiredRule = {
              property: "Status",
              select: { equals: "retired" },
            };
            const statusPropId = await transport
              .requestJson("GET", `/v1/data_sources/${found.skills}`)
              .then((ds: any) => String(ds?.properties?.Status?.id ?? ""))
              .catch(() => "");
            const matchesStatusProp = (prop: unknown): boolean =>
              prop === "Status" || (statusPropId.length > 0 && prop === statusPropId);
            const filterHasNotRetired = (f: any): boolean => {
              if (!f || typeof f !== "object") return false;
              if (matchesStatusProp(f.property) && f.select?.does_not_equal === "retired") {
                return true;
              }
              if (Array.isArray(f.and)) return f.and.some(filterHasNotRetired);
              return false;
            };
            const viewIsRetired = (v: any): boolean => {
              const nm = String(v?.name ?? "")
                .trim()
                .toLowerCase();
              if (nm === "retired" || nm === "已退役") return true;
              const f = v?.filter;
              return Boolean(f && matchesStatusProp(f.property) && f.select?.equals === "retired");
            };

            // Best-effort view provisioning via Notion Views API (graceful no-op on restricted/legacy tokens)
            await (async () => {
              const listed: any = await transport.requestJson(
                "GET",
                `/v1/views?database_id=${skillsDbId}&page_size=100`,
              );
              const refs: ReadonlyArray<any> = Array.isArray(listed?.results) ? listed.results : [];
              const views: any[] = [];
              for (const r of refs) {
                if (!r?.id) continue;
                const det = await transport.requestJson("GET", `/v1/views/${normalizeUuid(r.id)}`);
                if (det) views.push(det);
              }

              const hasRetiredView = views.some(viewIsRetired);
              for (const v of views) {
                if (viewIsRetired(v) || filterHasNotRetired(v.filter)) continue;
                const isUnfilteredDefault =
                  v.filter == null &&
                  (skillsWasCreated ||
                    views.length === 1 ||
                    String(v.name ?? "")
                      .trim()
                      .toLowerCase() === "default view");
                if (!skillsWasCreated && !isUnfilteredDefault) continue;
                const nextFilter = v.filter
                  ? Array.isArray(v.filter.and)
                    ? { and: [...v.filter.and, notRetiredRule] }
                    : { and: [v.filter, notRetiredRule] }
                  : notRetiredRule;
                await transport.requestJson("PATCH", `/v1/views/${normalizeUuid(v.id)}`, {
                  filter: nextFilter,
                });
              }

              if (!hasRetiredView) {
                await transport.requestJson("POST", "/v1/views", {
                  database_id: skillsDbId,
                  data_source_id: found.skills,
                  name: "Retired",
                  type: "table",
                  filter: isRetiredRule,
                });
              }
            })().catch(() => undefined);
          }

          if (!found.files) {
            const created = await createChildDb("Files", {
              Name: { title: {} },
              Skill: {
                relation: {
                  data_source_id: found.skills,
                  dual_property: {},
                },
              },
              Path: { rich_text: {} },
              Status: {
                select: {
                  options: [
                    { name: "override", color: "blue" },
                    { name: "delete", color: "red" },
                  ],
                },
              },
              Executable: { checkbox: {} },
              SHA256: { rich_text: {} },
              "External URL": { url: {} },
              Attachment: { files: {} },
            });
            found.files = created.dsId;
            createdTables.push("files");

            // Rename reverse relation on Skills to "Supporting Files"
            const syncedFilesPropId =
              created.ds?.properties?.Skill?.relation?.dual_property?.synced_property_id;
            if (syncedFilesPropId) {
              await transport.requestJson("PATCH", `/v1/data_sources/${found.skills}`, {
                properties: {
                  [syncedFilesPropId]: { name: "Supporting Files" },
                },
              });
            }
          }

          if (createdTables.length === 3 && !hasCallout) {
            await transport.requestJson("PATCH", `/v1/blocks/${rootId}/children`, {
              children: [
                {
                  object: "block",
                  type: "callout",
                  callout: {
                    icon: { type: "emoji", emoji: "📦" },
                    rich_text: [
                      {
                        type: "text",
                        text: {
                          content:
                            "ntn-skills (v2) control plane: Sources (upstream & private Git repos), Skills (catalog & draft bodies), Files (draft supporting files & diff overlays).",
                        },
                      },
                    ],
                  },
                },
              ],
            });
          }

          return {
            binding: {
              skills_ds: found.skills,
              sources_ds: found.sources,
              files_ds: found.files,
            },
            createdTables,
          };
        });
      }),

    queryDelta: ({ binding, watermarkIso, scopeFilter }) =>
      wrap(async () => {
        const watermarkClause = watermarkIso
          ? {
              timestamp: "last_edited_time",
              last_edited_time: {
                on_or_after: computeOverlapWindowIso(watermarkIso),
              },
            }
          : undefined;
        const filterObj = watermarkClause ? { filter: watermarkClause } : undefined;

        if (scopeFilter) {
          const skillOrClauses: Record<string, any>[] = [];
          for (const prof of scopeFilter.profiles) {
            const cleanProf = prof.trim();
            if (cleanProf) {
              skillOrClauses.push({
                property: "Profiles",
                multi_select: { contains: cleanProf },
              });
            }
          }
          const seenSkillNames = new Set<string>();
          for (const rawName of scopeFilter.bareSkillNames) {
            const trimmed = rawName.trim();
            if (!trimmed) continue;
            for (const cand of [trimmed, normalizeSkillSlug(trimmed)]) {
              if (cand && !seenSkillNames.has(cand)) {
                seenSkillNames.add(cand);
                skillOrClauses.push({
                  property: "Name",
                  title: { equals: cand },
                });
              }
            }
          }

          const queryScopedSkillPages = async (): Promise<any[]> => {
            if (skillOrClauses.length === 0) return [];
            const dedup = new Map<string, any>();
            for (let i = 0; i < skillOrClauses.length; i += 50) {
              const chunk = skillOrClauses.slice(i, i + 50);
              const filter = chunk.length === 1 ? chunk[0]! : { or: chunk };
              const pages = await queryDataSourcePages(binding.skills_ds, { filter });
              for (const p of pages) {
                if (p?.id) dedup.set(normalizeUuid(p.id), p);
              }
            }
            return [...dedup.values()];
          };

          const [rawSources, rawSkills] = await Promise.all([
            queryDataSourcePages(binding.sources_ds, filterObj),
            queryScopedSkillPages(),
          ]);
          const decodedSkills = rawSkills.map(decodeSkillPage);
          const scopedSkillIds = [...new Set(decodedSkills.map((s) => normalizeUuid(s.id)))];

          const rawFilesDedup = new Map<string, any>();
          for (let i = 0; i < scopedSkillIds.length; i += 50) {
            const idChunk = scopedSkillIds.slice(i, i + 50);
            const relClauses = idChunk.map((id) => ({
              property: "Skill",
              relation: { contains: id },
            }));
            const relFilter = relClauses.length === 1 ? relClauses[0]! : { or: relClauses };
            const pages = await queryDataSourcePages(binding.files_ds, { filter: relFilter });
            for (const p of pages) {
              if (p?.id) rawFilesDedup.set(normalizeUuid(p.id), p);
            }
          }

          return {
            sources: rawSources.filter((p) => !p.in_trash && !p.archived).map(decodeSourcePage),
            skills: decodedSkills,
            files: [...rawFilesDedup.values()]
              .map(decodeFilePage)
              .filter((f): f is FileRecord => f !== null),
            ...(transport.getLastServerTimeMs?.() !== undefined
              ? { serverNowMs: transport.getLastServerTimeMs() }
              : {}),
          };
        }

        const [rawSources, rawSkills, rawFiles] = await Promise.all([
          queryDataSourcePages(binding.sources_ds, filterObj),
          queryDataSourcePages(binding.skills_ds, filterObj),
          queryDataSourcePages(binding.files_ds, filterObj),
        ]);

        return {
          sources: rawSources.filter((p) => !p.in_trash && !p.archived).map(decodeSourcePage),
          skills: rawSkills.map(decodeSkillPage),
          files: rawFiles.map(decodeFilePage).filter((f): f is FileRecord => f !== null),
          ...(transport.getLastServerTimeMs?.() !== undefined
            ? { serverNowMs: transport.getLastServerTimeMs() }
            : {}),
        };
      }),

    getSourceRecord: (sourcePageId) =>
      wrap(async () => {
        const page = await transport.requestJson("GET", `/v1/pages/${normalizeUuid(sourcePageId)}`);
        if (page.in_trash || page.archived) return null;
        return decodeSourcePage(page);
      }).pipe(
        Effect.catchTag("NotionApiError", (err) =>
          isNotFoundNotionError(err) ? Effect.succeed(null) : Effect.fail(err),
        ),
      ),

    getSkillRecord: (skillPageId) =>
      wrap(async () => {
        const page = await transport.requestJson("GET", `/v1/pages/${normalizeUuid(skillPageId)}`);
        if (page.in_trash || page.archived) return null;
        return decodeSkillPage(page);
      }).pipe(
        Effect.catchTag("NotionApiError", (err) =>
          isNotFoundNotionError(err) ? Effect.succeed(null) : Effect.fail(err),
        ),
      ),

    getFileRecord: (filePageId) =>
      wrap(async () => {
        const page = await transport.requestJson("GET", `/v1/pages/${normalizeUuid(filePageId)}`);
        return decodeFilePage(page);
      }).pipe(
        Effect.catchTag("NotionApiError", (err) =>
          isNotFoundNotionError(err) ? Effect.succeed(null) : Effect.fail(err),
        ),
      ),

    getSkillFiles: ({ filesDs, skillId }) =>
      wrap(async () => {
        const pages = await queryDataSourcePages(filesDs, {
          filter: {
            property: "Skill",
            relation: { contains: normalizeUuid(skillId) },
          },
        });
        return pages.map(decodeFilePage).filter((f): f is FileRecord => f !== null);
      }),

    readSkillBody: (skillPageId, opts) =>
      wrap(async () => {
        const pid = normalizeUuid(skillPageId);
        let lastEditedTime = new Date(0).toISOString();
        let topBlocks: ReadonlyArray<NotionBlock>;
        if (opts?.skipPageMeta) {
          topBlocks = await listAllBlockChildren(pid);
        } else {
          const [page, blocks] = await Promise.all([
            transport.requestJson("GET", `/v1/pages/${pid}`),
            listAllBlockChildren(pid),
          ]);
          topBlocks = blocks;
          lastEditedTime = page.last_edited_time ?? lastEditedTime;
        }
        const extracted = await extractSkillPageContent(topBlocks, listAllBlockChildren);
        return {
          rawMarkdown: extracted.rawMarkdown,
          upstreamFilesPageId: extracted.upstreamFilesPageId,
          lastEditedTime,
        };
      }),

    readFileBody: ({ filePageId, filePath }) =>
      wrap(async () => {
        const topBlocks = await listAllBlockChildren(filePageId);
        return extractSupportingFileContent(topBlocks, filePath, listAllBlockChildren);
      }),

    upsertFilePage: (input) =>
      Effect.gen(function* () {
        yield* assertNotProductionInTestMode(input.libraryId);
        return yield* wrap(async () => {
          let targetPageId = input.existingPageId ? normalizeUuid(input.existingPageId) : null;

          // Dedup lookup by (skillId, path) before create — supports idempotent timeout recovery
          if (!targetPageId) {
            const existing = await queryDataSourcePages(input.filesDs, {
              filter: {
                and: [
                  { property: "Skill", relation: { contains: normalizeUuid(input.skillId) } },
                  { property: "Path", rich_text: { equals: input.path } },
                ],
              },
            });
            const active = existing.find((p) => !p.in_trash && !p.archived);
            if (active) targetPageId = normalizeUuid(active.id);
          }

          const formattedSha = formatSha256WithBase(input.sha256, input.baseSha256);
          const properties: Record<string, any> = {
            Name: { title: [{ type: "text", text: { content: input.path } }] },
            Path: { rich_text: [{ type: "text", text: { content: input.path } }] },
            Status: { select: { name: input.status } },
            "External URL": { url: input.externalUrl || null },
            SHA256: {
              rich_text: formattedSha ? [{ type: "text", text: { content: formattedSha } }] : [],
            },
            Executable: { checkbox: input.executable },
            Skill: { relation: [{ id: normalizeUuid(input.skillId) }] },
            ...((input.textContent !== null || input.status === "delete") && !input.externalUrl
              ? { Attachment: { files: [] } }
              : {}),
          };

          const bodyBlocks =
            input.textContent !== null && input.status !== "delete"
              ? input.textContent.startsWith(NTN_BINARY_TEXT_PREFIX)
                ? binaryBase64ToBlocks(input.textContent.slice(NTN_BINARY_TEXT_PREFIX.length))
                : codeContentToBlocks(input.textContent, input.path)
              : [];

          if (!targetPageId) {
            const created = await transport.requestJson("POST", "/v1/pages", {
              parent: { type: "data_source_id", data_source_id: normalizeUuid(input.filesDs) },
              properties,
              children: bodyBlocks.slice(0, 95),
            });
            const newId = normalizeUuid(created.id);
            if (bodyBlocks.length > 95) {
              await appendBlockBatches(newId, bodyBlocks.slice(95));
            }
            return { pageId: newId };
          }

          if (input.textContent !== null && input.status !== "delete") {
            // Commit replacement blocks BEFORE updating Files.SHA256 metadata so concurrent syncs
            // and crashed-push retries never observe a new SHA256 pointing at old or half-deleted blocks.
            const oldBlocks = await listAllBlockChildren(targetPageId);
            for (const b of oldBlocks) {
              await transport.requestJson("DELETE", `/v1/blocks/${normalizeUuid(b.id)}`);
            }
            if (bodyBlocks.length > 0) {
              await appendBlockBatches(targetPageId, bodyBlocks);
            }
            await transport.requestJson("PATCH", `/v1/pages/${targetPageId}`, { properties });
          } else {
            await transport.requestJson("PATCH", `/v1/pages/${targetPageId}`, { properties });
            if (input.status === "delete") {
              const oldBlocks = await listAllBlockChildren(targetPageId);
              for (const b of oldBlocks) {
                await transport.requestJson("DELETE", `/v1/blocks/${normalizeUuid(b.id)}`);
              }
            }
          }
          return { pageId: targetPageId };
        });
      }),

    archivePage: ({ libraryId, pageId }) =>
      Effect.gen(function* () {
        yield* assertNotProductionInTestMode(libraryId);
        yield* wrap(async () => {
          await transport.requestJson("PATCH", `/v1/pages/${normalizeUuid(pageId)}`, {
            in_trash: true,
          });
        });
      }),

    writeSkillBody: ({ libraryId, skillId, markdownBody, preserveUpstreamChild }) =>
      Effect.gen(function* () {
        yield* assertNotProductionInTestMode(libraryId);
        return yield* wrap(async () => {
          const pid = normalizeUuid(skillId);
          const topBlocks = await listAllBlockChildren(pid);
          let upstreamChildId: string | null = null;

          for (let i = 0; i < topBlocks.length; i++) {
            const b = topBlocks[i]!;
            if (
              i === 0 &&
              b.type === "child_page" &&
              b.child_page?.title === UPSTREAM_FILES_PAGE_TITLE
            ) {
              if (preserveUpstreamChild) {
                upstreamChildId = normalizeUuid(b.id);
                continue;
              }
              await transport.requestJson("PATCH", `/v1/pages/${normalizeUuid(b.id)}`, {
                in_trash: true,
              });
              continue;
            }
            if (b.type === "child_page" || b.type === "child_database") continue;
            await transport.requestJson("DELETE", `/v1/blocks/${normalizeUuid(b.id)}`);
          }

          const prepared = prepareSkillMarkdownForNotionBody(markdownBody);
          const newBlocks = markdownToBlocks(prepared.cleanNotionMarkdown);
          if (newBlocks.length > 0) {
            await appendBlockBatches(pid, newBlocks);
          }
          return { upstreamFilesPageId: upstreamChildId };
        });
      }),

    updateSkillProps: (input) =>
      Effect.gen(function* () {
        yield* assertNotProductionInTestMode(input.libraryId);
        yield* wrap(async () => {
          const props: Record<string, any> = {};
          if (input.name !== undefined) {
            props.Name = { title: [{ type: "text", text: { content: input.name } }] };
          }
          if (input.description !== undefined) {
            props.Description = {
              rich_text: input.description
                ? [{ type: "text", text: { content: input.description.slice(0, 1900) } }]
                : [],
            };
          }
          if (input.enabled !== undefined) props.Enabled = { checkbox: input.enabled };
          if (input.visibility !== undefined) {
            props.Visibility = { select: { name: input.visibility } };
          }
          if (input.profiles !== undefined) {
            props.Profiles = { multi_select: input.profiles.map((name) => ({ name })) };
          }
          if (input.scenes !== undefined) {
            props.Scenes = { multi_select: input.scenes.map((name) => ({ name })) };
          }
          if (input.requiresIds !== undefined) {
            props.Requires = {
              relation: input.requiresIds.map((id) => ({ id: normalizeUuid(id) })),
            };
          }
          if (input.originSourceId !== undefined) {
            props.Origin = {
              relation: input.originSourceId ? [{ id: normalizeUuid(input.originSourceId) }] : [],
            };
          }
          if (input.sourcePath !== undefined) {
            const rt = input.sourcePath
              ? [{ type: "text", text: { content: input.sourcePath } }]
              : [];
            props["Source Path"] = { rich_text: rt };
          }
          if (input.customMain !== undefined) props["Custom Main"] = { checkbox: input.customMain };
          if (input.customDescription !== undefined) {
            props["Custom Description"] = { checkbox: input.customDescription };
          }
          if (input.localPatch !== undefined) {
            props["Local Patch"] = {
              rich_text: input.localPatch
                ? [{ type: "text", text: { content: input.localPatch.slice(0, 1950) } }]
                : [],
            };
          }
          if (input.revision !== undefined) {
            props.Revision = {
              rich_text: input.revision
                ? [{ type: "text", text: { content: input.revision } }]
                : [],
            };
          }
          if (input.previewHash !== undefined) {
            props["Preview Hash"] = {
              rich_text: input.previewHash
                ? [{ type: "text", text: { content: input.previewHash } }]
                : [],
            };
          }
          if (input.status !== undefined) {
            props.Status = { select: { name: input.status } };
          }

          await transport.requestJson("PATCH", `/v1/pages/${normalizeUuid(input.skillId)}`, {
            properties: props,
          });
        });
      }),

    createSkillPage: (input) =>
      Effect.gen(function* () {
        yield* assertNotProductionInTestMode(input.libraryId);
        return yield* wrap(async () => {
          const prepared = prepareSkillMarkdownForNotionBody(input.markdownBody);
          const blocks = markdownToBlocks(prepared.cleanNotionMarkdown);
          const rtPath = input.sourcePath
            ? [{ type: "text", text: { content: input.sourcePath } }]
            : [];

          const properties: Record<string, any> = {
            Name: { title: [{ type: "text", text: { content: input.name } }] },
            Description: {
              rich_text: input.description
                ? [{ type: "text", text: { content: input.description.slice(0, 1900) } }]
                : [],
            },
            Enabled: { checkbox: input.enabled },
            Visibility: { select: { name: input.visibility } },
            Profiles: { multi_select: input.profiles.map((name) => ({ name })) },
            Scenes: { multi_select: input.scenes.map((name) => ({ name })) },
            Requires: { relation: input.requiresIds.map((id) => ({ id: normalizeUuid(id) })) },
            Origin: {
              relation: input.originSourceId ? [{ id: normalizeUuid(input.originSourceId) }] : [],
            },
            "Source Path": { rich_text: rtPath },
            "Custom Main": { checkbox: input.customMain },
            ...(input.customDescription !== undefined
              ? { "Custom Description": { checkbox: input.customDescription } }
              : {}),
            ...(input.localPatch
              ? {
                  "Local Patch": {
                    rich_text: [
                      { type: "text", text: { content: input.localPatch.slice(0, 1950) } },
                    ],
                  },
                }
              : {}),
            Revision: {
              rich_text: input.revision
                ? [{ type: "text", text: { content: input.revision } }]
                : [],
            },
            "Preview Hash": {
              rich_text: input.previewHash
                ? [{ type: "text", text: { content: input.previewHash } }]
                : [],
            },
            Status: { select: { name: input.status ?? "active" } },
          };

          const created = await transport.requestJson("POST", "/v1/pages", {
            parent: { type: "data_source_id", data_source_id: normalizeUuid(input.skillsDs) },
            properties,
            children: blocks.slice(0, 95),
          });
          const newId = normalizeUuid(created.id);
          if (blocks.length > 95) {
            await appendBlockBatches(newId, blocks.slice(95));
          }
          return decodeSkillPage(created);
        });
      }),

    createSourcePage: (input) =>
      Effect.gen(function* () {
        yield* assertNotProductionInTestMode(input.libraryId);
        return yield* wrap(async () => {
          const normRootPrefix = normalizeRootPrefixSpec(input.rootPrefix);
          if (normRootPrefix.length > 0) {
            await inspectOrEnsureSourcesRootPrefixColumn(input.sourcesDs, true);
          }
          const properties: Record<string, any> = {
            Name: { title: [{ type: "text", text: { content: input.name } }] },
            "Repo URL": { url: input.repoUrl },
            Ref: { rich_text: [{ type: "text", text: { content: input.ref } }] },
            ...(normRootPrefix.length > 0
              ? {
                  "Root Prefix": {
                    rich_text: [{ type: "text", text: { content: normRootPrefix } }],
                  },
                }
              : {}),
            "Pinned Commit": {
              rich_text: input.pinnedCommit
                ? [{ type: "text", text: { content: input.pinnedCommit } }]
                : [],
            },
            Policy: { select: { name: input.policy } },
            Enabled: { checkbox: input.enabled },
          };
          const created = await transport.requestJson("POST", "/v1/pages", {
            parent: { type: "data_source_id", data_source_id: normalizeUuid(input.sourcesDs) },
            properties,
          });
          return decodeSourcePage(created);
        });
      }),

    updateSourceProps: (input) =>
      Effect.gen(function* () {
        yield* assertNotProductionInTestMode(input.libraryId);
        yield* wrap(async () => {
          const props: Record<string, any> = {};
          if (input.ref !== undefined) {
            props.Ref = {
              rich_text: input.ref ? [{ type: "text", text: { content: input.ref } }] : [],
            };
          }
          if (input.rootPrefix !== undefined) {
            const normRoot = normalizeRootPrefixSpec(input.rootPrefix);
            let dsId = input.sourcesDs ? normalizeUuid(input.sourcesDs) : "";
            if (!dsId) {
              const page = await transport.requestJson(
                "GET",
                `/v1/pages/${normalizeUuid(input.sourceId)}`,
              );
              if (page?.parent?.data_source_id) {
                dsId = normalizeUuid(String(page.parent.data_source_id));
              }
            }
            if (normRoot.length > 0) {
              if (dsId) {
                await inspectOrEnsureSourcesRootPrefixColumn(dsId, true);
              }
              props["Root Prefix"] = {
                rich_text: [{ type: "text", text: { content: normRoot } }],
              };
            } else {
              const hasCol = dsId
                ? await inspectOrEnsureSourcesRootPrefixColumn(dsId, false)
                : true;
              if (hasCol) {
                props["Root Prefix"] = { rich_text: [] };
              }
            }
          }
          if (input.pinnedCommit !== undefined) {
            props["Pinned Commit"] = {
              rich_text: input.pinnedCommit
                ? [{ type: "text", text: { content: input.pinnedCommit } }]
                : [],
            };
          }
          if (input.lastCheckedIso !== undefined) {
            props["Last Checked"] = { date: { start: input.lastCheckedIso } };
          }
          if (input.policy !== undefined) {
            props.Policy = { select: { name: input.policy } };
          }
          if (input.enabled !== undefined) {
            props.Enabled = { checkbox: input.enabled };
          }
          if (Object.keys(props).length === 0) {
            return;
          }
          await transport.requestJson("PATCH", `/v1/pages/${normalizeUuid(input.sourceId)}`, {
            properties: props,
          });
        });
      }),

    syncUpstreamFilesChildPage: ({ libraryId, skillId, markdown }) =>
      Effect.gen(function* () {
        yield* assertNotProductionInTestMode(libraryId);
        return yield* wrap(async () => {
          const pid = normalizeUuid(skillId);
          const topBlocks = await listAllBlockChildren(pid);
          let childId: string | null = null;

          const existingChild = topBlocks.find(
            (b) => b.type === "child_page" && b.child_page?.title === UPSTREAM_FILES_PAGE_TITLE,
          );
          if (existingChild) {
            childId = normalizeUuid(existingChild.id);
            const oldChildBlocks = await listAllBlockChildren(childId);
            for (const b of oldChildBlocks) {
              await transport.requestJson("DELETE", `/v1/blocks/${normalizeUuid(b.id)}`);
            }
          } else {
            // Insert at the very top of the skill page: if there are existing blocks, create child page at start using position or page parent
            // Notion REST POST /v1/pages with parent page_id appends by default unless `position` is supported or body is written after.
            // To guarantee first-row placement even on existing pages: if topBlocks exist, create child page, and if needed re-append or use position!
            const created = await transport.requestJson("POST", "/v1/pages", {
              parent: { type: "page_id", page_id: pid },
              properties: {
                title: { title: [{ type: "text", text: { content: UPSTREAM_FILES_PAGE_TITLE } }] },
              },
            });
            childId = normalizeUuid(created.id);
            // If there were already body blocks above it, move body blocks below childId so `Upstream Files` stays row 1
            if (topBlocks.length > 0) {
              const extracted = await extractSkillPageContent(topBlocks, listAllBlockChildren);
              for (const b of topBlocks) {
                if (b.type === "child_page" || b.type === "child_database") continue;
                await transport.requestJson("DELETE", `/v1/blocks/${normalizeUuid(b.id)}`);
              }
              const bodyBlocks = markdownToBlocks(extracted.rawMarkdown);
              if (bodyBlocks.length > 0) {
                await appendBlockBatches(pid, bodyBlocks);
              }
            }
          }

          const newBlocks = markdownToBlocks(markdown);
          if (newBlocks.length > 0) {
            await appendBlockBatches(childId, newBlocks);
          }
          return childId;
        });
      }),
  };
}

export const NotionLiveLayer = (options?: {
  readonly notionToken?: string;
  readonly ntnBin?: string;
  readonly configPath?: string;
  readonly homeDir?: string;
}) => Layer.succeed(NotionPort, makeNotionServiceFromTransport(makeHttpOrNtnTransport(options)));
