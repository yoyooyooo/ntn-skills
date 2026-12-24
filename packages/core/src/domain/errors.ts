import { Data } from "effect";

export class ConfigError extends Data.TaggedError("ConfigError")<{
  readonly message: string;
  readonly path?: string;
  readonly details?: ReadonlyArray<string>;
  readonly hints?: ReadonlyArray<string>;
}> {}

export class AuthError extends Data.TaggedError("AuthError")<{
  readonly message: string;
  readonly provider: "notion" | "github" | "external";
  readonly details?: ReadonlyArray<string>;
  readonly hints?: ReadonlyArray<string>;
}> {}

export class NotionApiError extends Data.TaggedError("NotionApiError")<{
  readonly message: string;
  readonly status?: number;
  readonly code?: string;
  readonly retryable?: boolean;
  readonly details?: ReadonlyArray<string>;
  readonly hints?: ReadonlyArray<string>;
}> {}

export class UpstreamError extends Data.TaggedError("UpstreamError")<{
  readonly message: string;
  readonly url?: string;
  readonly details?: ReadonlyArray<string>;
  readonly hints?: ReadonlyArray<string>;
}> {}

export class ConflictError extends Data.TaggedError("ConflictError")<{
  readonly message: string;
  readonly kind:
    | "ambiguous_overwrite_target"
    | "baseline_drift"
    | "dirty_managed_copy"
    | "dirty_worktree"
    | "duplicate_name"
    | "foreign_target"
    | "lock_busy"
    | "nested_skill_overlap"
    | "production_guard"
    | "readonly_mode"
    | "readonly_upstream"
    | "reverse_reference"
    | "routing_hygiene"
    | "scope_restricted"
    | "sensitive_files"
    | "target_diverged"
    | "unsafe_adopt_target";
  readonly details?: ReadonlyArray<string>;
  readonly hints?: ReadonlyArray<string>;
}> {}

export class NotFoundError extends Data.TaggedError("NotFoundError")<{
  readonly message: string;
  readonly entity: "skill" | "source" | "workdir" | "library" | "export" | "file";
  readonly target: string;
  readonly details?: ReadonlyArray<string>;
  readonly hints?: ReadonlyArray<string>;
}> {}

export class PreviewDriftError extends Data.TaggedError("PreviewDriftError")<{
  readonly message: string;
  readonly skillName: string;
  readonly skillId: string;
  readonly details?: ReadonlyArray<string>;
  readonly hints?: ReadonlyArray<string>;
}> {}

export class StoreError extends Data.TaggedError("StoreError")<{
  readonly message: string;
  readonly path?: string;
  readonly details?: ReadonlyArray<string>;
  readonly hints?: ReadonlyArray<string>;
}> {}

export type NtnSkillsError =
  | ConfigError
  | AuthError
  | NotionApiError
  | UpstreamError
  | ConflictError
  | NotFoundError
  | PreviewDriftError
  | StoreError;

export function isStoreLockTimeoutError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const tagged = err as { readonly _tag?: string; readonly message?: string };
  return (
    tagged._tag === "StoreError" &&
    /timed out waiting .* for lock/i.test(String(tagged.message ?? ""))
  );
}

export function classifyErrorExitCode(err: unknown): 1 | 2 | 3 | 75 {
  const tagged = err as {
    readonly _tag?: string;
    readonly retryable?: boolean;
    readonly message?: string;
  } | null;
  if (!tagged || typeof tagged !== "object") return 1;
  if (isStoreLockTimeoutError(tagged)) return 75;
  switch (tagged._tag) {
    case "ConfigError":
    case "AuthError":
    case "NotFoundError":
    case "ConflictError":
      return 2;
    case "PreviewDriftError":
      return 3;
    case "NotionApiError":
      return tagged.retryable ? 75 : 2;
    case "UpstreamError":
      return /not found in|unexpected commit sha|http 404/i.test(String(tagged.message ?? ""))
        ? 2
        : 75;
    default:
      return 1;
  }
}

export interface StructuredCliErrorPayload {
  readonly code: string;
  readonly tag: string;
  readonly kind: string;
  readonly exitCode: 1 | 2 | 3 | 75;
  readonly message: string;
  readonly details: ReadonlyArray<string>;
  readonly hints: ReadonlyArray<string>;
}

export function extractCliCommandHintsFromMessage(message: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const m of message.matchAll(/'(ntn-skills [^'\n]+)'/g)) {
    const cmd = m[1]?.trim();
    if (cmd && !seen.has(cmd)) {
      seen.add(cmd);
      out.push(cmd);
    }
  }
  return out;
}

export function formatStructuredCliError(err: unknown): StructuredCliErrorPayload {
  const exitCode = classifyErrorExitCode(err);
  const obj = (err && typeof err === "object" ? err : {}) as {
    readonly _tag?: string;
    readonly kind?: string;
    readonly code?: string;
    readonly entity?: string;
    readonly provider?: string;
    readonly retryable?: boolean;
    readonly message?: unknown;
    readonly details?: ReadonlyArray<string>;
    readonly hints?: ReadonlyArray<string>;
  };
  const tag = typeof obj._tag === "string" && obj._tag.length > 0 ? obj._tag : "UnexpectedError";
  const message =
    obj.message !== undefined && obj.message !== null ? String(obj.message) : String(err);

  let code = "internal_error";
  let kind = "internal_error";
  switch (tag) {
    case "ConflictError":
      kind = typeof obj.kind === "string" ? obj.kind : "conflict";
      code = kind;
      break;
    case "NotFoundError":
      kind = typeof obj.entity === "string" ? `${obj.entity}_not_found` : "not_found";
      code = "not_found";
      break;
    case "AuthError":
      kind = typeof obj.provider === "string" ? `${obj.provider}_auth` : "auth_error";
      code = "auth_error";
      break;
    case "ConfigError":
      kind = "invalid_config";
      code = "invalid_config";
      break;
    case "NotionApiError":
      kind = obj.retryable ? "notion_transient" : "notion_api";
      code = typeof obj.code === "string" && obj.code.length > 0 ? obj.code : kind;
      break;
    case "UpstreamError":
      kind = exitCode === 75 ? "upstream_transient" : "upstream_not_found";
      code = kind;
      break;
    case "PreviewDriftError":
      kind = "preview_drift";
      code = "preview_drift";
      break;
    case "StoreError":
      kind = isStoreLockTimeoutError(err) ? "store_lock_timeout" : "store_io";
      code = kind;
      break;
    default:
      kind = "internal_error";
      code = "internal_error";
      break;
  }

  const details = Array.isArray(obj.details) ? obj.details.map(String) : [];
  const explicitHints = Array.isArray(obj.hints)
    ? obj.hints.map((h) => String(h).trim()).filter(Boolean)
    : [];
  const extractedHints = extractCliCommandHintsFromMessage(message);
  const hints = [...new Set([...explicitHints, ...extractedHints])];

  return {
    code,
    tag,
    kind,
    exitCode,
    message,
    details,
    hints,
  };
}
