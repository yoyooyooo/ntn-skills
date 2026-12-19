import { Schema } from "effect";

export const PRODUCTION_LIBRARY_ID = "00000000-0000-4000-8000-000000000001";
export const TEST_LIBRARY_ID = "00000000-0000-4000-8000-000000000002";
export const UPSTREAM_FILES_PAGE_TITLE = "Upstream Files";

export type SourcePolicy = "track" | "pinned" | "manual";
export type SkillVisibility = "always" | "discoverable" | "manual";
export type SkillLifecycleStatus = "active" | "draft" | "retired";
export type RoutingHygieneMode = "auto" | "strict" | "off";
export type FileOverlayStatus = "override" | "delete";
export type ExportMode = "symlink" | "copy";

export const SourceRecordSchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  repoUrl: Schema.String,
  ref: Schema.String,
  rootPrefix: Schema.optional(Schema.String),
  pinnedCommit: Schema.String,
  policy: Schema.Literals(["track", "pinned", "manual"]),
  enabled: Schema.Boolean,
  lastChecked: Schema.NullOr(Schema.String),
  lastEditedTime: Schema.String,
});
export type SourceRecord = typeof SourceRecordSchema.Type;

export const SkillRecordSchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  description: Schema.String,
  enabled: Schema.Boolean,
  status: Schema.optional(Schema.Literals(["active", "draft", "retired"])),
  aliases: Schema.optional(Schema.Array(Schema.String)),
  visibility: Schema.Literals(["always", "discoverable", "manual"]),
  profiles: Schema.Array(Schema.String),
  scenes: Schema.Array(Schema.String),
  requiresIds: Schema.Array(Schema.String),
  originSourceId: Schema.NullOr(Schema.String),
  sourcePath: Schema.String,
  customMain: Schema.Boolean,
  customDescription: Schema.optional(Schema.Boolean),
  localPatch: Schema.optional(Schema.String),
  revision: Schema.String,
  previewHash: Schema.String,
  lastEditedTime: Schema.String,
});
export type SkillRecord = typeof SkillRecordSchema.Type;

export const FileRecordSchema = Schema.Struct({
  id: Schema.String,
  skillId: Schema.String,
  path: Schema.String,
  status: Schema.Literals(["override", "delete"]),
  externalUrl: Schema.String,
  sha256: Schema.String,
  baseSha256: Schema.optional(Schema.String),
  executable: Schema.Boolean,
  attachmentUrls: Schema.Array(Schema.String),
  lastEditedTime: Schema.String,
});
export type FileRecord = typeof FileRecordSchema.Type;

export const LibraryBindingSchema = Schema.Struct({
  skills_ds: Schema.String,
  sources_ds: Schema.String,
  files_ds: Schema.String,
});
export type LibraryBinding = typeof LibraryBindingSchema.Type;

export const ExportRouterConfigSchema = Schema.Struct({
  enabled: Schema.Boolean,
  name: Schema.optional(Schema.String),
});
export type ExportRouterConfig = typeof ExportRouterConfigSchema.Type;

export const SkillBundlesSchema = Schema.Record(Schema.String, Schema.Array(Schema.String));
export type SkillBundles = typeof SkillBundlesSchema.Type;

export const ExportTargetSchema = Schema.Struct({
  dir: Schema.String,
  profiles: Schema.optional(Schema.Array(Schema.String)),
  scenes: Schema.optional(Schema.Array(Schema.String)),
  default_only: Schema.optional(Schema.Boolean),
  include_non_default: Schema.optional(Schema.Boolean),
  include_all: Schema.optional(Schema.Boolean),
  skills: Schema.optional(Schema.Array(Schema.String)),
  bundles: Schema.optional(Schema.Array(Schema.String)),
  exclude: Schema.optional(Schema.Array(Schema.String)),
  ignore: Schema.optional(Schema.Array(Schema.String)),
  include_requires: Schema.optional(Schema.Boolean),
  router: Schema.optional(ExportRouterConfigSchema),
  mode: Schema.Literals(["symlink", "copy"]),
  writable: Schema.optional(Schema.Boolean),
});
export type ExportTarget = typeof ExportTargetSchema.Type;

export const ExportSpecTargetSchema = Schema.Struct({
  dir: Schema.String,
  profiles: Schema.optional(Schema.Array(Schema.String)),
  scenes: Schema.optional(Schema.Array(Schema.String)),
  default_only: Schema.optional(Schema.Boolean),
  include_non_default: Schema.optional(Schema.Boolean),
  include_all: Schema.optional(Schema.Boolean),
  skills: Schema.optional(Schema.Array(Schema.String)),
  bundles: Schema.optional(Schema.Array(Schema.String)),
  exclude: Schema.optional(Schema.Array(Schema.String)),
  ignore: Schema.optional(Schema.Array(Schema.String)),
  include_requires: Schema.optional(Schema.Boolean),
  router: Schema.optional(ExportRouterConfigSchema),
  mode: Schema.optional(Schema.Literals(["symlink", "copy"])),
  writable: Schema.optional(Schema.Boolean),
});
export type ExportSpecTarget = typeof ExportSpecTargetSchema.Type;

export const ExportSpecObjectSchema = Schema.Struct({
  bundles: Schema.optional(SkillBundlesSchema),
  exports: Schema.Array(ExportSpecTargetSchema),
});
export type ExportSpecObject = typeof ExportSpecObjectSchema.Type;

export const ExportSpecFileSchema = Schema.Union([
  ExportSpecObjectSchema,
  Schema.Array(ExportSpecTargetSchema),
  ExportSpecTargetSchema,
]);
export type ExportSpecFile = typeof ExportSpecFileSchema.Type;

export const LocalUpstreamConfigSchema = Schema.Struct({
  dir: Schema.String,
  to: Schema.optional(Schema.String),
  source: Schema.optional(Schema.String),
  enabled: Schema.optional(Schema.Boolean),
  readonly: Schema.optional(Schema.Boolean),
});
export type LocalUpstreamConfig = typeof LocalUpstreamConfigSchema.Type;

export const ForeignTameRuleSchema = Schema.Struct({
  match: Schema.String,
  require_external_fingerprint: Schema.optional(Schema.Boolean),
  mode: Schema.Literals(["trash", "vendor"]),
  vendor_dir: Schema.optional(Schema.String),
});
export type ForeignTameRule = typeof ForeignTameRuleSchema.Type;

export const ScopeConfigSchema = Schema.Struct({
  profiles: Schema.optional(Schema.Array(Schema.String)),
  skills: Schema.optional(Schema.Array(Schema.String)),
  strict: Schema.optional(Schema.Boolean),
  readonly: Schema.optional(Schema.Boolean),
});
export type ScopeConfig = typeof ScopeConfigSchema.Type;

export const ConfigFileSchema = Schema.Struct({
  version: Schema.Literal(2),
  default_library: Schema.String,
  libraries: Schema.Record(Schema.String, LibraryBindingSchema),
  profiles: Schema.optional(Schema.Array(Schema.String)),
  readonly: Schema.optional(Schema.Boolean),
  scope: Schema.optional(ScopeConfigSchema),
  prefetch: Schema.optional(Schema.Literals(["exports-only", "discoverable", "all-profiles"])),
  routing_hygiene: Schema.optional(Schema.Literals(["auto", "strict", "off"])),
  bundles: Schema.optional(SkillBundlesSchema),
  include_exports: Schema.optional(Schema.Array(Schema.String)),
  export_ignore: Schema.optional(Schema.Array(Schema.String)),
  extra_audit_dirs: Schema.optional(Schema.Array(Schema.String)),
  auto_audit_host_dirs: Schema.optional(Schema.Boolean),
  local_upstreams: Schema.optional(Schema.Array(LocalUpstreamConfigSchema)),
  localUpstreams: Schema.optional(Schema.Array(LocalUpstreamConfigSchema)),
  foreign_tame: Schema.optional(Schema.Array(ForeignTameRuleSchema)),
  exports: Schema.Array(ExportTargetSchema),
});
export type ConfigFile = typeof ConfigFileSchema.Type;

export function getConfiguredLocalUpstreams(
  cfg: Pick<ConfigFile, "local_upstreams" | "localUpstreams">,
): ReadonlyArray<LocalUpstreamConfig> {
  return [...(cfg.local_upstreams ?? []), ...(cfg.localUpstreams ?? [])];
}

export const CatalogFileOverlaySchema = Schema.Struct({
  id: Schema.String,
  path: Schema.String,
  status: Schema.Literals(["override", "delete"]),
  externalUrl: Schema.String,
  sha256: Schema.String,
  executable: Schema.Boolean,
  lastEditedTime: Schema.String,
});
export type CatalogFileOverlay = typeof CatalogFileOverlaySchema.Type;

export const CatalogEntrySchema = Schema.Struct({
  libraryId: Schema.String,
  skillId: Schema.String,
  name: Schema.String,
  description: Schema.String,
  enabled: Schema.Boolean,
  status: Schema.optional(Schema.Literals(["active", "draft", "retired"])),
  aliases: Schema.optional(Schema.Array(Schema.String)),
  visibility: Schema.Literals(["always", "discoverable", "manual"]),
  profiles: Schema.Array(Schema.String),
  scenes: Schema.Array(Schema.String),
  requiresIds: Schema.Array(Schema.String),
  originSourceId: Schema.NullOr(Schema.String),
  originSourceName: Schema.optional(Schema.NullOr(Schema.String)),
  originSourceSlug: Schema.optional(Schema.NullOr(Schema.String)),
  originRepoUrl: Schema.NullOr(Schema.String),
  originRef: Schema.NullOr(Schema.String),
  originPinnedCommit: Schema.NullOr(Schema.String),
  sourcePath: Schema.String,
  customMain: Schema.Boolean,
  customDescription: Schema.optional(Schema.Boolean),
  localPatch: Schema.optional(Schema.String),
  revision: Schema.String,
  previewHash: Schema.String,
  effectiveRev: Schema.String,
  materializedPath: Schema.NullOr(Schema.String),
  fileCount: Schema.optional(Schema.Number),
  scriptCount: Schema.optional(Schema.Number),
  warnings: Schema.Array(Schema.String),
  overlays: Schema.Array(CatalogFileOverlaySchema),
  lastEditedTime: Schema.String,
});
export type CatalogEntry = typeof CatalogEntrySchema.Type;

export const LibrarySnapshotStateSchema = Schema.Struct({
  watermark: Schema.NullOr(Schema.String),
  lastSyncedAt: Schema.NullOr(Schema.String),
  sources: Schema.Record(Schema.String, SourceRecordSchema),
  skills: Schema.Record(Schema.String, SkillRecordSchema),
  files: Schema.Record(Schema.String, FileRecordSchema),
  mainHashCache: Schema.Record(
    Schema.String,
    Schema.Struct({
      lastEditedTime: Schema.String,
      settled: Schema.optional(Schema.Boolean),
      rawBody: Schema.String,
      rawBodySha256: Schema.String,
      upstreamFilesPageId: Schema.NullOr(Schema.String),
    }),
  ),
  fileBodyCache: Schema.Record(
    Schema.String,
    Schema.Struct({
      lastEditedTime: Schema.String,
      contentBase64: Schema.String,
      sha256: Schema.String,
    }),
  ),
});
export type LibrarySnapshotState = typeof LibrarySnapshotStateSchema.Type;

export const CatalogDocumentSchema = Schema.Struct({
  version: Schema.Literal(2),
  updatedAt: Schema.String,
  libraries: Schema.Record(Schema.String, LibrarySnapshotStateSchema),
  entries: Schema.Array(CatalogEntrySchema),
});
export type CatalogDocument = typeof CatalogDocumentSchema.Type;

export const WorkBaselineFileSchema = Schema.Struct({
  pageId: Schema.NullOr(Schema.String),
  sha256: Schema.String,
  upstreamSha256: Schema.optional(Schema.String),
  executable: Schema.Boolean,
  origin: Schema.Literals(["native", "upstream", "override"]),
  externalUrl: Schema.String,
});
export type WorkBaselineFile = typeof WorkBaselineFileSchema.Type;

export const WorkMetaSchema = Schema.Struct({
  version: Schema.Literal(2),
  libraryId: Schema.String,
  skillId: Schema.String,
  skillName: Schema.String,
  originSourceId: Schema.NullOr(Schema.String),
  originRepoUrl: Schema.NullOr(Schema.String),
  originPinnedCommit: Schema.NullOr(Schema.String),
  sourcePath: Schema.String,
  baseCustomMain: Schema.Boolean,
  baseDescription: Schema.String,
  baseRevision: Schema.String,
  baseMainSha256: Schema.String,
  baseRemoteRawMainSha256: Schema.String,
  upstreamFilesPageId: Schema.NullOr(Schema.String),
  baseFiles: Schema.Record(Schema.String, WorkBaselineFileSchema),
  deletedUpstreamShaByPath: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  createdAt: Schema.String,
});
export type WorkMeta = typeof WorkMetaSchema.Type;

export interface MaterializedFile {
  readonly path: string;
  readonly bytes: Uint8Array;
  readonly executable: boolean;
}

export interface ManagedCopyMarker {
  readonly version?: 1 | 2;
  readonly skillId: string;
  readonly qualifiedName?: string;
  readonly effectiveRev: string;
  readonly bundled?: boolean;
  readonly writable?: boolean;
  readonly files?: Readonly<Record<string, string>>;
}

export interface SkillManifestItem {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly visibility: SkillVisibility;
  readonly scenes: ReadonlyArray<string>;
  readonly profiles: ReadonlyArray<string>;
  readonly requires: ReadonlyArray<string>;
  readonly effectiveRev: string;
  readonly materializedPath: string | null;
  readonly originSourceName?: string | null;
  readonly originSourceSlug?: string | null;
  readonly originRepoUrl: string | null;
  readonly originCommit: string | null;
  readonly sourcePath: string;
}

export interface SkillManifestDocument {
  readonly schemaVersion: 2;
  readonly generatedAt: string;
  readonly libraryId: string;
  readonly counts: {
    readonly total: number;
    readonly always: number;
    readonly discoverable: number;
    readonly manual: number;
  };
  readonly exports: ReadonlyArray<{
    readonly dir: string;
    readonly mode: ExportMode;
    readonly writable?: boolean;
    readonly routerSkill: string | null;
  }>;
  readonly skills: ReadonlyArray<SkillManifestItem>;
}
