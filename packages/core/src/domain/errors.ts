import { Data } from "effect";

export class ConfigError extends Data.TaggedError("ConfigError")<{
  readonly message: string;
  readonly path?: string;
}> {}

export class AuthError extends Data.TaggedError("AuthError")<{
  readonly message: string;
  readonly provider: "notion" | "github" | "external";
}> {}

export class NotionApiError extends Data.TaggedError("NotionApiError")<{
  readonly message: string;
  readonly status?: number;
  readonly code?: string;
  readonly retryable?: boolean;
}> {}

export class UpstreamError extends Data.TaggedError("UpstreamError")<{
  readonly message: string;
  readonly url?: string;
}> {}

export class ConflictError extends Data.TaggedError("ConflictError")<{
  readonly message: string;
  readonly kind:
    | "baseline_drift"
    | "dirty_worktree"
    | "duplicate_name"
    | "foreign_target"
    | "nested_skill_overlap"
    | "production_guard"
    | "sensitive_files";
  readonly details?: ReadonlyArray<string>;
}> {}

export class NotFoundError extends Data.TaggedError("NotFoundError")<{
  readonly message: string;
  readonly entity: "skill" | "source" | "workdir" | "library";
  readonly target: string;
}> {}

export class PreviewDriftError extends Data.TaggedError("PreviewDriftError")<{
  readonly message: string;
  readonly skillName: string;
  readonly skillId: string;
}> {}

export class StoreError extends Data.TaggedError("StoreError")<{
  readonly message: string;
  readonly path?: string;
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
