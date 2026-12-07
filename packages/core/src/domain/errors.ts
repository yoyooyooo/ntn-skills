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
