import * as nodePath from "node:path";
import { NodeServices } from "@effect/platform-node";
import {
  type CatalogDocument,
  ConfigError,
  type ConfigFile,
  ConflictError,
  type ExportMode,
  NotFoundError,
  type NotionPort,
  type PackArchiveFormat,
  type PullCleanSkillsReport,
  type ScheduleExportTarget,
  type ScheduledJobKind,
  type SelfUpdateReport,
  type SkillVisibility,
  StoreError,
  StorePort,
  type StructuredCliErrorPayload,
  type SyncReport,
  type UpstreamBatchReport,
  type UpstreamPort,
  abortWorkdirsBatchCommand,
  addSourceCommand,
  assertWritableConfigOrFail,
  attachSkillsBatchCommand,
  checkReleaseVersionSkew,
  cleanWorkdirsWithReportCommand,
  configShowCommand,
  createNewSkillCommand,
  createNewSkillsBatchCommand,
  detachSkillsBatchCommand,
  diffWorkdirCommand,
  discoverPullManifestPath,
  doctorCommand,
  editOrPullSkillCommand,
  exportCommand,
  exportScheduleTemplateCommand,
  filterEffectiveSkills,
  findRetiredSkillMatch,
  findSkillsCommand,
  formatCatalogEntryInventoryBadge,
  formatCatalogEntryQualifiedName,
  formatInvalidSkillTargetMessage,
  formatLoadedSkillBlock,
  formatStructuredCliError,
  gcCommand,
  infoSourceCommand,
  initLibraryCommand,
  installScheduleCommand,
  listSourcesCommand,
  listWorkdirsCommand,
  loadSkillCommand,
  loadSkillSupportingFilesEffect,
  makeCoreLiveLayer,
  migrateSkillsCommand,
  normalizeSkillSlug,
  normalizeUuid,
  packSkillCommand,
  pullCleanSkillsCommand,
  pushOverwriteDirectoryCommand,
  pushWorkdirCommand,
  pushWorkdirsBatchCommand,
  removeSkillsBatchCommand,
  resetOverlayCommand,
  resolveCatalogEntryWithLineageOrFail,
  resolveConfiguredExports,
  resolveEntrySourceInfo,
  resolveHomePath,
  resolveLibraryContext,
  resolveLogicalSkillDisplayDir,
  resolveSkillLocalPaths,
  resolveSkillPathCommand,
  resolveSkillSubpathWithinDir,
  resolveStrictScopeOrFail,
  runScheduledJobCommand,
  runSkillScriptCommand,
  selfUpdateCommand,
  setSkillMetaCommand,
  setSourceMetaCommand,
  splitScopedSkillTarget,
  statusCommand,
  statusScheduleCommand,
  summarizeTelemetry,
  syncCommand,
  syncSourceSkillsCommand,
  uninstallScheduleCommand,
  updateConfigIgnoreCommand,
  upstreamCheckOrApplyCommand,
  validateLocalPatchSyntax,
} from "@ntn-skills/core";
import { Cause, Console, Context, Effect, Layer, Option } from "effect";
import { Argument, CliError, CliOutput, Command, Flag } from "effect/cli";
import {
  BUNDLED_SKILL_NAME,
  BUNDLED_SKILL_VERSION,
  installBundledSkill,
  readBundledSkill,
  uninstallBundledSkill,
} from "./bundled-skill.js";
import { runStdioMcpServer } from "./mcp-server.js";

function splitMulti(values: ReadonlyArray<string>): string[] {
  return values
    .flatMap((v) => v.split(","))
    .map((s) => s.trim())
    .filter(Boolean);
}

function printOut(asJson: boolean, jsonPayload: unknown, humanText: string): Effect.Effect<void> {
  return Console.log(asJson ? JSON.stringify(jsonPayload, null, 2) : humanText);
}

function isQuietEnvActive(): boolean {
  const q = process.env.NTN_SKILLS_QUIET?.trim().toLowerCase();
  return Boolean(q && q !== "0" && q !== "false");
}

function emitPassiveVersionSkewHintEffect(): Effect.Effect<void, never, StorePort> {
  if (isQuietEnvActive()) {
    return Effect.void;
  }
  return checkReleaseVersionSkew({ passive: true }).pipe(
    Effect.catch(() => Effect.succeed(null)),
    Effect.flatMap((skew) => (skew?.hintLine ? Console.error(skew.hintLine) : Effect.void)),
  );
}

function catalogGovernsBundledSelf(
  catalog: CatalogDocument | null,
  libraryId?: string | null,
): boolean {
  if (!catalog) return false;
  const normLib = libraryId ? normalizeUuid(libraryId) : null;
  for (const [libKey, libState] of Object.entries(catalog.libraries)) {
    if (normLib && normalizeUuid(libKey) !== normLib) continue;
    const effective = filterEffectiveSkills(
      Object.values(libState.skills),
      new Map(Object.entries(libState.sources)),
    );
    if (
      effective.some(
        (sk) =>
          (normalizeSkillSlug(sk.name) || sk.name.trim().toLowerCase()) === BUNDLED_SKILL_NAME,
      )
    ) {
      return true;
    }
  }
  return catalog.entries.some((e) => {
    if (!e.enabled || e.skillId.startsWith("_router-")) return false;
    if (normLib && normalizeUuid(e.libraryId) !== normLib) return false;
    const slug = normalizeSkillSlug(e.name) || e.name.trim().toLowerCase();
    return slug === BUNDLED_SKILL_NAME;
  });
}

async function refreshBundledSkillsAfterSelfUpdate(
  storeRoot: string,
  releaseDir: string,
  cfg: ConfigFile | null,
  libraryGovernsSelf = false,
): Promise<boolean> {
  const selfFilePath = nodePath.join(releaseDir, "packages", "cli", "src", "bundled-skill.ts");
  const candidateDests =
    cfg && cfg.exports.length > 0
      ? cfg.exports
          .filter((e) => !(e.skills && e.skills.length > 0))
          .map((e) => ({ dir: e.dir, mode: e.mode, writable: e.writable }))
      : [{ dir: "~/.agents/skills", mode: "symlink" as const, writable: false }];
  if (libraryGovernsSelf) {
    for (const dest of candidateDests) {
      try {
        await uninstallBundledSkill({ destDir: dest.dir, storeRoot });
      } catch {
        // non-fatal if target has dirty bundled copy or foreign entry
      }
    }
    return false;
  }
  let refreshed = false;
  for (const dest of candidateDests) {
    try {
      const res = await installBundledSkill({
        destDir: dest.dir,
        storeRoot,
        mode: dest.mode,
        ...(dest.writable ? { writable: true } : {}),
        selfFilePath,
      });
      if (res.status === "installed" || res.status === "up_to_date") {
        refreshed = true;
      }
    } catch {
      // non-fatal if target has unmanaged foreign entry
    }
  }
  return refreshed;
}

function formatSelfUpdateHuman(rep: SelfUpdateReport): string {
  if (rep.checkOnly) {
    if (rep.updateAvailable) {
      return `[self-update --check] Update available: ${rep.previousTag ?? rep.previousVersion ?? "untagged"} -> ${rep.targetTag ?? rep.targetVersion ?? "unknown"} (${rep.releaseDir})`;
    }
    return `[self-update --check] Up to date at ${rep.previousTag ?? rep.previousVersion ?? "current"} (${rep.releaseDir})`;
  }
  if (!rep.updated) {
    return `ntn-skills is already up to date at ${rep.targetTag ?? rep.previousTag ?? "current"} (${rep.releaseDir}).`;
  }
  const extras = [
    rep.commitSha ? `commit=${rep.commitSha}` : null,
    `depsInstalled=${rep.dependenciesInstalled}`,
    `bundledSkillRefreshed=${rep.bundledSkillRefreshed}`,
  ]
    .filter(Boolean)
    .join(", ");
  return `Updated ntn-skills ${rep.previousTag ?? rep.previousVersion ?? "previous"} -> ${rep.targetTag} (${extras}).`;
}

function formatNewLandingReceiptLines(args: {
  readonly name: string;
  readonly visibility: SkillVisibility;
  readonly exportPaths: ReadonlyArray<string>;
  readonly inSkillCatalog: boolean;
  readonly byNameDir: string | null;
  readonly displayDir: string | null;
}): ReadonlyArray<string> {
  const exportLine =
    args.exportPaths.length > 0
      ? args.exportPaths.join(", ")
      : args.visibility === "discoverable"
        ? `not projected directly into ~/.agents/skills (visibility=discoverable; indexed in skill-catalog — pass --always or 'ntn-skills set "${args.name}" --always' for a top-level symlink)`
        : "not projected directly into ~/.agents/skills (visibility=manual; load on demand)";
  const catalogLine = args.inSkillCatalog
    ? "indexed (discoverable via skill-catalog / skill_find)"
    : args.visibility === "always"
      ? "skipped (visibility=always; directly exported)"
      : args.visibility === "manual"
        ? `skipped (visibility=manual; load via 'ntn-skills load "${args.name}"')`
        : "skipped (inactive on current machine profiles)";
  const byNameLine =
    args.byNameDir ??
    args.displayDir ??
    `lazy (materializes on first 'ntn-skills load "${args.name}"')`;
  return [
    "Landing Receipt:",
    `  - export roots:  ${exportLine}`,
    `  - skill-catalog: ${catalogLine}`,
    `  - by-name:       ${byNameLine}`,
  ];
}

const jsonFlag = Flag.Boolean("json").pipe(
  Flag.withDescription("Output machine-readable JSON"),
  Flag.withDefault(false),
);

const libraryFlag = Flag.String("library").pipe(
  Flag.withDescription("Override target Notion Library root page UUID"),
  Flag.optional,
);

const DEFAULT_SELF_SKILL_REPO = "https://github.com/yoyooyooo/ntn-skills.git";

class RunPassthroughArgsPort extends Context.Service<
  RunPassthroughArgsPort,
  ReadonlyArray<string>
>()("@ntn-skills/cli/RunPassthroughArgsPort") {}

export interface HiddenLegacyCliFlags {
  readonly loadPathOnly: boolean;
  readonly infoPath: boolean;
  readonly infoFile: string | undefined;
  readonly infoFileMissingValue: boolean;
}

const DEFAULT_HIDDEN_LEGACY_FLAGS: HiddenLegacyCliFlags = {
  loadPathOnly: false,
  infoPath: false,
  infoFile: undefined,
  infoFileMissingValue: false,
};

class HiddenLegacyFlagsPort extends Context.Service<HiddenLegacyFlagsPort, HiddenLegacyCliFlags>()(
  "@ntn-skills/cli/HiddenLegacyFlagsPort",
) {}

function fmtShortList(items: ReadonlyArray<string>, max = 6): string {
  return items.length <= max
    ? items.join(", ")
    : `${items.slice(0, max).join(", ")}, ... (+${items.length - max} more)`;
}

function formatSyncHuman(r: SyncReport): string {
  if (r.coalesced) {
    return `Sync coalesced (recent sync fresh for ${r.libraryId}, catalog=${r.catalogCount}).`;
  }
  const diffParts: string[] = [];
  if (r.pulled.added.length > 0) {
    diffParts.push(`+${r.pulled.added.length} added (${fmtShortList(r.pulled.added)})`);
  }
  if (r.pulled.updated.length > 0) {
    diffParts.push(`~${r.pulled.updated.length} updated (${fmtShortList(r.pulled.updated)})`);
  }
  if (r.pulled.removed.length > 0) {
    diffParts.push(`-${r.pulled.removed.length} removed (${fmtShortList(r.pulled.removed)})`);
  }
  const pulledLine = diffParts.length === 0 ? "up to date (0 skill changes)" : diffParts.join("; ");

  const vc = r.visibilityCounts;
  const catalogLine = r.dryRun
    ? `${r.catalogCount} enabled [always=${vc.always}, discoverable=${vc.discoverable}, manual=${vc.manual}] · plannedMaterializations=${r.plannedMaterializations?.length ?? 0}, plannedPrunes=${r.plannedPrunes?.length ?? 0}`
    : `${r.catalogCount} enabled [always=${vc.always}, discoverable=${vc.discoverable}, manual=${vc.manual}] · exported=${r.exportedCount}, materialized=${r.materializedCount}, pruned=${r.prunedCount}`;

  const lp = r.localPending;
  const pendingLines: string[] = [];
  if (lp.openWorkdirs.length > 0) {
    const wList = lp.openWorkdirs.map((w) => `${w.skillName} (${w.workdir})`).join(", ");
    pendingLines.push(
      `  - ${lp.openWorkdirs.length} unpushed edit workdir(s): ${wList} -> run 'ntn-skills push --pending' (or 'push <skill>' / 'abort --unchanged')`,
    );
  }
  const newDirs = lp.unmanagedNewSkills ?? lp.unmanagedLocalSkills;
  if (newDirs.length > 0) {
    const uList = newDirs.map((u) => `${u.name} (${u.path})`).join(", ");
    pendingLines.push(
      `  - ${newDirs.length} brand-new local skill dir(s) not in Notion: ${uList} -> run 'ntn-skills new --pending --discoverable' (or '--always', preview with '--dry-run')`,
    );
  }
  if (lp.collidingExportDirs && lp.collidingExportDirs.length > 0) {
    const sameOrigin = lp.collidingExportDirs.filter(
      (c) => c.collisionClass === "same_origin_unpacked",
    );
    if (sameOrigin.length > 0) {
      const cList = sameOrigin
        .map((c) => `${c.name}->${c.qualifiedName} [${c.kind}] (${c.path})`)
        .join(", ");
      const firstAction = sameOrigin[0]!.rescueCommand
        ? `run '${sameOrigin[0]!.rescueCommand}'`
        : sameOrigin[0]!.remediation;
      pendingLines.push(
        `  - ${sameOrigin.length} colliding unpacked export dir(s) matching known Notion skill(s): ${cList} -> ${firstAction}`,
      );
    }
    const foreignOcc = lp.collidingExportDirs.filter(
      (c) => c.collisionClass === "foreign_occupant",
    );
    if (foreignOcc.length > 0) {
      const fList = foreignOcc
        .map((c) => `${c.name}->${c.qualifiedName} [${c.kind}] (${c.path})`)
        .join(", ");
      pendingLines.push(
        `  - ${foreignOcc.length} foreign slot occupant(s) blocking export slot(s): ${fList} -> ${foreignOcc[0]!.remediation}`,
      );
    }
  }
  if (lp.dirtyManagedCopies && lp.dirtyManagedCopies.length > 0) {
    const dmList = lp.dirtyManagedCopies
      .map((d) => `${d.name}->${d.qualifiedName} [dirty_managed_copy] (${d.path})`)
      .join(", ");
    pendingLines.push(
      `  - ${lp.dirtyManagedCopies.length} locally modified :copy dir(s): ${dmList} -> run '${lp.dirtyManagedCopies[0]!.rescueCommand}'`,
    );
  }
  if (lp.shadowingExportDirs && lp.shadowingExportDirs.length > 0) {
    const shList = lp.shadowingExportDirs
      .map(
        (s) =>
          `${s.name}[name="${s.frontmatterName}"]->${s.shadowedCandidates.join("|")} (${s.path})`,
      )
      .join(", ");
    pendingLines.push(
      `  - ${lp.shadowingExportDirs.length} name-shadowing skill dir(s) [name_shadowing]: ${shList} -> ${lp.shadowingExportDirs[0]!.remediation}`,
    );
  }
  if (lp.danglingLinks && lp.danglingLinks.length > 0) {
    const dList = lp.danglingLinks
      .map((d) => `${d.name}${d.managedStoreLink ? " [managed-store]" : " [external]"} (${d.path})`)
      .join(", ");
    pendingLines.push(
      `  - ${lp.danglingLinks.length} broken/dangling symlink(s): ${dList} -> run 'ntn-skills sync --full' (or 'ntn-skills doctor')`,
    );
  }
  if (lp.uninitializedSources.length > 0) {
    pendingLines.push(
      `  - ${lp.uninitializedSources.length} uninitialized Notion source(s): ${fmtShortList(lp.uninitializedSources)} -> run 'ntn-skills upstream apply <source>'`,
    );
  }

  const header = r.dryRun
    ? `[dry-run] Sync preview for ${r.libraryId} (${r.full ? "full" : "incremental"}) — no local files were modified`
    : `Synced ${r.libraryId} (${r.full ? "full" : "incremental"})`;

  const lines = [header, `  Pulled:        ${pulledLine}`, `  Catalog:       ${catalogLine}`];
  if (r.tamedForeign && r.tamedForeign.length > 0) {
    lines.push(
      `  Foreign Tame:  ${r.tamedForeign.length} entry(s) (${r.tamedForeign
        .map((t) => `${t.name}[${t.mode}${t.vendorDir ? `->${t.vendorDir}` : ""}]`)
        .join(", ")})`,
    );
  }
  if (r.dryRun && r.plannedMaterializations && r.plannedMaterializations.length > 0) {
    lines.push(`  Materialize:   ${fmtShortList(r.plannedMaterializations, 10)}`);
  }
  if (r.dryRun && r.plannedExports && r.plannedExports.length > 0) {
    lines.push("  Planned Exports:");
    for (const pe of r.plannedExports) {
      const parts = [
        `total=${pe.totalSkills}`,
        `write=${pe.wouldWrite.length}${pe.wouldWrite.length > 0 ? ` (${fmtShortList(pe.wouldWrite)})` : ""}`,
        `remove=${pe.wouldRemove.length}${pe.wouldRemove.length > 0 ? ` (${fmtShortList(pe.wouldRemove)})` : ""}`,
        `conflicts=${pe.wouldSkipConflicts.length}`,
        `router=${pe.routerIncluded ? (pe.routerSkill ?? "skill-catalog") : "none"}`,
      ];
      lines.push(`    - ${pe.dest} [${pe.mode}]: ${parts.join(", ")}`);
    }
  }
  lines.push(
    pendingLines.length === 0
      ? "  Local Pending: clean (0 unpushed workdirs, 0 unmanaged local skills)"
      : `  Local Pending:\n${pendingLines.join("\n")}`,
  );
  if (r.warnings.length > 0) {
    lines.push(`  Warnings:\n${r.warnings.map((w) => `  - ${w}`).join("\n")}`);
  }
  return lines.join("\n");
}

// 1. init
const initCmd = Command.make(
  "init",
  {
    root: Flag.String("root").pipe(
      Flag.withDescription(
        "Notion Skills Library root page UUID or URL (optional if default_library is already set in XDG config or NTN_SKILLS_LIBRARY)",
      ),
      Flag.optional,
    ),
    exportDirs: Flag.String("export").pipe(
      Flag.withDescription(
        "Export directory (repeatable or comma-separated; append :symlink, :copy, or :copy:writable per target, e.g. '${HOME}/agent-data/workflows:copy')",
      ),
      Flag.atLeast(0),
    ),
    mode: Flag.Literals("mode", ["symlink", "copy"]).pipe(
      Flag.withDescription(
        "Default export mode for targets without explicit :copy/:symlink suffix (default: symlink; copy seals directories read-only unless :copy:writable)",
      ),
      Flag.optional,
    ),
    profiles: Flag.String("profile").pipe(
      Flag.withDescription(
        "Machine profile filter (repeatable or comma-separated, e.g. default,work)",
      ),
      Flag.atLeast(0),
    ),
    prefetch: Flag.Literals("prefetch", ["exports-only", "discoverable", "all-profiles"]).pipe(
      Flag.withDescription(
        "Local store prefetch policy (default: discoverable so skill-catalog entries have ready local paths)",
      ),
      Flag.optional,
    ),
    noDefaultExports: Flag.Boolean("no-default-exports").pipe(
      Flag.withDescription("Do not add default ~/.agents/skills export target"),
      Flag.withDefault(false),
    ),
    noCreate: Flag.Boolean("no-create").pipe(
      Flag.withDescription(
        "Only discover existing 3 tables; fail instead of creating missing tables",
      ),
      Flag.withDefault(false),
    ),
    noSeedSelf: Flag.Boolean("no-seed-self").pipe(
      Flag.withDescription(
        "Skip linking the built-in ntn-skills guide into configured export directories",
      ),
      Flag.withDefault(false),
    ),
    noSync: Flag.Boolean("no-sync").pipe(
      Flag.withDescription("Skip running initial full sync after writing config.json"),
      Flag.withDefault(false),
    ),
    json: jsonFlag,
  },
  (cfg) =>
    Effect.gen(function* () {
      const storeForInit = yield* StorePort;
      const existingCfg = yield* storeForInit
        .readConfig()
        .pipe(Effect.catchTag("ConfigError", () => Effect.succeed(null)));
      const rootArg =
        Option.getOrUndefined(cfg.root)?.trim() ||
        process.env.NTN_SKILLS_LIBRARY?.trim() ||
        existingCfg?.default_library?.trim() ||
        "";
      if (!rootArg) {
        return yield* Effect.fail(
          new ConfigError({
            message: `Missing Notion root page. Pass --root <notion-page-url> or set default_library in ${storeForInit.paths.configPath}.`,
          }),
        );
      }
      const exportList = splitMulti(cfg.exportDirs);
      const profileList = splitMulti(cfg.profiles);
      const modeOpt: ExportMode | undefined = Option.getOrUndefined(cfg.mode);
      const prefOpt: ConfigFile["prefetch"] | undefined = Option.getOrUndefined(cfg.prefetch);
      const res = yield* initLibraryCommand({
        rootPageId: rootArg,
        setDefault: true,
        addDefaultExports: !cfg.noDefaultExports,
        ...(exportList.length > 0 ? { exportDirs: exportList } : {}),
        ...(modeOpt ? { exportMode: modeOpt } : {}),
        ...(profileList.length > 0 ? { profiles: profileList } : {}),
        ...(prefOpt ? { prefetch: prefOpt } : {}),
        createMissingTables: !cfg.noCreate,
      });

      const warnings: string[] = [];
      let seededSelf = false;
      let syncedSummary: {
        readonly catalogCount: number;
        readonly materializedCount: number;
        readonly exportedCount: number;
      } | null = null;

      if (!cfg.noSync) {
        const firstSync = yield* syncCommand({
          libraryId: res.libraryId,
          full: true,
          dedupeWindowMs: 0,
        }).pipe(Effect.result);
        if (firstSync._tag === "Success") {
          syncedSummary = {
            catalogCount: firstSync.success.catalogCount,
            materializedCount: firstSync.success.materializedCount,
            exportedCount: firstSync.success.exportedCount,
          };
          warnings.push(...firstSync.success.warnings);
        } else {
          const err = firstSync.failure;
          const msg =
            err && typeof err === "object" && "message" in err ? String(err.message) : String(err);
          warnings.push(`Initial sync skipped/partial: ${msg}`);
        }
      }

      if (!cfg.noSeedSelf && res.exports.length > 0) {
        const store = yield* StorePort;
        const postSyncCat = yield* store
          .readCatalog()
          .pipe(Effect.catch(() => Effect.succeed(null)));
        const libraryGovernsSelf = catalogGovernsBundledSelf(postSyncCat, res.libraryId);
        if (!libraryGovernsSelf) {
          for (const exp of res.exports) {
            if (exp.skills && exp.skills.length > 0) continue;
            const linkRes = yield* Effect.tryPromise(() =>
              installBundledSkill({
                destDir: exp.dir,
                storeRoot: store.paths.storeRoot,
                mode: exp.mode,
                ...(exp.writable ? { writable: true } : {}),
              }),
            ).pipe(Effect.result);
            if (linkRes._tag === "Success" && linkRes.success.status !== "managed_by_library") {
              seededSelf = true;
            }
          }
        }
      }

      const payload = {
        ...res,
        seededSelf,
        synced: syncedSummary,
        warnings,
      };
      const lines = [
        `Initialized library ${res.libraryId}`,
        `  config:     ${res.configPath}`,
        `  sources_ds: ${res.binding.sources_ds}`,
        `  skills_ds:  ${res.binding.skills_ds}`,
        `  files_ds:   ${res.binding.files_ds}`,
        `  created:    ${res.createdTables.length > 0 ? res.createdTables.join(", ") : "(existing 3 tables bound)"}`,
        `  exports:    ${res.exports.length > 0 ? res.exports.map((e) => e.dir).join(", ") : "(none)"}`,
        ...(seededSelf
          ? ["  seeded:     ntn-skills management skill (Default Context = true)"]
          : []),
        ...(syncedSummary
          ? [
              `  synced:     catalog=${syncedSummary.catalogCount}, materialized=${syncedSummary.materializedCount}, exported=${syncedSummary.exportedCount}`,
            ]
          : []),
        ...warnings.map((w) => `  warning:    ${w}`),
      ];
      yield* printOut(cfg.json, payload, lines.join("\n"));
    }),
).pipe(
  Command.withDescription(
    "Bootstrap or bind 3 Notion tables under root page, write v2 config.json, and optionally seed/sync",
  ),
);

// 1b. doctor
const doctorCmd = Command.make(
  "doctor",
  {
    strict: Flag.Boolean("strict").pipe(
      Flag.withDescription(
        "Enforce strict routing hygiene (non-empty Profiles & Scenes on enabled always/discoverable skills) and fail (exit 1) on routing or catalog warnings",
      ),
      Flag.withDefault(false),
    ),
    library: libraryFlag,
    json: jsonFlag,
  },
  (cfg) =>
    Effect.gen(function* () {
      const libOpt = Option.getOrUndefined(cfg.library);
      const report = yield* doctorCommand({
        ...(libOpt ? { libraryId: libOpt } : {}),
        ...(cfg.strict ? { strict: true } : {}),
      });
      const sched = yield* statusScheduleCommand().pipe(Effect.catch(() => Effect.succeed(null)));
      const syncActive = Boolean(sched?.units.some((u) => u.job === "sync" && u.active));
      const checks = [
        ...report.checks,
        {
          name: "background_sync",
          status: syncActive ? ("pass" as const) : ("warn" as const),
          detail: syncActive
            ? `Background sync active (${sched?.platform ?? "unknown"}).`
            : "Background sync timer is not installed/active.",
          ...(syncActive ? {} : { hint: "Run: ntn-skills schedule install" }),
        },
      ];
      const ok = checks.every((c) => c.status !== "fail");
      const fullReport = { ...report, ok, checks };
      if (!fullReport.ok) {
        process.exitCode = 1;
      }
      const lines = [
        `ntn-skills doctor: ${fullReport.ok ? "OK" : "ISSUES FOUND"}`,
        ...checks.map((c) => {
          const icon = c.status === "pass" ? "✓" : c.status === "warn" ? "!" : "✗";
          return `  [${icon}] ${c.name}: ${c.detail}${c.hint ? `\n      hint: ${c.hint}` : ""}`;
        }),
      ];
      yield* printOut(cfg.json, fullReport, lines.join("\n"));
      yield* emitPassiveVersionSkewHintEffect();
    }),
).pipe(
  Command.withDescription(
    "Diagnose credentials, Notion 3-table connectivity, exports, and background sync",
  ),
);

// 2. sync
const syncCmd = Command.make(
  "sync",
  {
    upstream: Flag.Boolean("upstream").pipe(
      Flag.withDescription(
        "Reconcile upstream Git commits into Notion first (track sources by default; combine with --all for track + manual), then sync & materialize locally in one step",
      ),
      Flag.withDefault(false),
    ),
    all: Flag.Boolean("all").pipe(
      Flag.withAlias("include-manual"),
      Flag.withDescription(
        "With --upstream, scan all enabled non-pinned sources (track + manual), leaving policy=pinned frozen",
      ),
      Flag.withDefault(false),
    ),
    concurrency: Flag.Int("concurrency").pipe(
      Flag.withDescription(
        "With --upstream, concurrent read-only Git/GitHub preflight workers (1..32, default: 6)",
      ),
      Flag.optional,
    ),
    maxSources: Flag.Int("max-sources").pipe(
      Flag.withDescription("With --upstream, cap upstream sources updated in this batch"),
      Flag.optional,
    ),
    timeoutSec: Flag.Int("timeout-sec").pipe(
      Flag.withDescription("With --upstream, batch deadline budget in seconds"),
      Flag.optional,
    ),
    reportFile: Flag.String("report-file").pipe(
      Flag.withDescription("With --upstream, write structured upstream JSON report to file"),
      Flag.optional,
    ),
    strictDrift: Flag.Boolean("strict-drift").pipe(
      Flag.withDescription(
        "With --upstream, exit 3 when Custom Main=false web preview drift is detected",
      ),
      Flag.withDefault(false),
    ),
    full: Flag.Boolean("full").pipe(
      Flag.withDescription("Run full reconciliation instead of overlap-window delta"),
      Flag.withDefault(false),
    ),
    dryRun: Flag.Boolean("dry-run").pipe(
      Flag.withDescription(
        "Preview remote changes, planned materializations, export diffs, and store GC without modifying any local files",
      ),
      Flag.withDefault(false),
    ),
    coalesce: Flag.Boolean("coalesce").pipe(
      Flag.withDescription("Coalesce if synced within the last 5s (for background cron/hooks)"),
      Flag.withDefault(false),
    ),
    selfUpdate: Flag.Boolean("self-update").pipe(
      Flag.withDescription(
        "After sync finishes and releases the sync lock, atomically self-update release/.git to the latest vX.Y.Z tag if clean and no push lock is active",
      ),
      Flag.withDefault(false),
    ),
    library: libraryFlag,
    json: jsonFlag,
  },
  (cfg) =>
    Effect.gen(function* () {
      const libOpt = Option.getOrUndefined(cfg.library);
      const conc = Option.getOrUndefined(cfg.concurrency);
      const maxS = Option.getOrUndefined(cfg.maxSources);
      const tSec = Option.getOrUndefined(cfg.timeoutSec);
      const repFile = Option.getOrUndefined(cfg.reportFile);
      if (cfg.selfUpdate && cfg.dryRun) {
        return yield* Effect.fail(
          new ConfigError({
            message: "Cannot combine --self-update with --dry-run on 'ntn-skills sync'.",
          }),
        );
      }
      if (
        !cfg.upstream &&
        (cfg.all ||
          conc !== undefined ||
          maxS !== undefined ||
          tSec !== undefined ||
          repFile !== undefined ||
          cfg.strictDrift)
      ) {
        return yield* Effect.fail(
          new ConfigError({
            message:
              "Upstream options (--all/--include-manual, --concurrency, --max-sources, --timeout-sec, --report-file, --strict-drift) require --upstream on 'ntn-skills sync'.",
          }),
        );
      }

      if (cfg.upstream) {
        const storeForSync = yield* StorePort;
        const preflightCfg = yield* storeForSync
          .readConfig()
          .pipe(Effect.catch(() => Effect.succeed(null)));
        yield* assertWritableConfigOrFail(preflightCfg, "sync --upstream");
        const upstreamRep = yield* upstreamCheckOrApplyCommand({
          ...(libOpt ? { libraryId: libOpt } : {}),
          apply: true,
          dryRun: cfg.dryRun,
          includeManual: cfg.all,
          syncLocal: true,
          fullSync: cfg.full,
          ...(conc !== undefined ? { concurrency: conc } : {}),
          ...(maxS !== undefined ? { maxSources: maxS } : {}),
          ...(tSec !== undefined ? { timeoutSec: tSec } : {}),
          ...(repFile ? { reportFile: repFile } : {}),
          strictDrift: cfg.strictDrift,
        });
        if (upstreamRep.recommendedExitCode !== 0) {
          process.exitCode = upstreamRep.recommendedExitCode;
        }
        const syncRep =
          upstreamRep.localSync ??
          (yield* syncCommand({
            ...(libOpt ? { libraryId: libOpt } : {}),
            full: cfg.full,
            dryRun: cfg.dryRun,
            dedupeWindowMs: 0,
          }));
        const { localSync: _omitNestedSync, ...upstreamSummary } = upstreamRep;
        if (cfg.selfUpdate) {
          const currentCfg = yield* storeForSync
            .readConfig()
            .pipe(Effect.catch(() => Effect.succeed(null)));
          const currentCat = yield* storeForSync
            .readCatalog()
            .pipe(Effect.catch(() => Effect.succeed(null)));
          const libraryGovernsSelf = catalogGovernsBundledSelf(
            currentCat,
            libOpt ?? currentCfg?.default_library ?? null,
          );
          const selfUp = yield* selfUpdateCommand({
            onReleaseUpdated: (relDir) =>
              refreshBundledSkillsAfterSelfUpdate(
                storeForSync.paths.storeRoot,
                relDir,
                currentCfg,
                libraryGovernsSelf,
              ),
          });
          const humanText = `${formatUpstreamReportHuman(upstreamSummary, false)}\n\n${formatSyncHuman(syncRep)}\n${formatSelfUpdateHuman(selfUp)}`;
          yield* printOut(
            cfg.json,
            { ...syncRep, upstream: upstreamSummary, selfUpdate: selfUp },
            humanText,
          );
          return;
        }
        const humanText = `${formatUpstreamReportHuman(upstreamSummary, false)}\n\n${formatSyncHuman(syncRep)}`;
        yield* printOut(cfg.json, { ...syncRep, upstream: upstreamSummary }, humanText);
        yield* emitPassiveVersionSkewHintEffect();
        return;
      }

      const res = yield* syncCommand({
        ...(libOpt ? { libraryId: libOpt } : {}),
        full: cfg.full,
        dryRun: cfg.dryRun,
        dedupeWindowMs: cfg.dryRun || cfg.full || !cfg.coalesce ? 0 : 5_000,
      });
      if (cfg.selfUpdate) {
        const storeForSelfUp = yield* StorePort;
        const currentCfg = yield* storeForSelfUp
          .readConfig()
          .pipe(Effect.catch(() => Effect.succeed(null)));
        const currentCat = yield* storeForSelfUp
          .readCatalog()
          .pipe(Effect.catch(() => Effect.succeed(null)));
        const libraryGovernsSelf = catalogGovernsBundledSelf(
          currentCat,
          libOpt ?? currentCfg?.default_library ?? null,
        );
        const selfUp = yield* selfUpdateCommand({
          onReleaseUpdated: (relDir) =>
            refreshBundledSkillsAfterSelfUpdate(
              storeForSelfUp.paths.storeRoot,
              relDir,
              currentCfg,
              libraryGovernsSelf,
            ),
        });
        yield* printOut(
          cfg.json,
          { ...res, selfUpdate: selfUp },
          `${formatSyncHuman(res)}\n${formatSelfUpdateHuman(selfUp)}`,
        );
        return;
      }
      yield* printOut(cfg.json, res, formatSyncHuman(res));
      if (!cfg.dryRun) {
        yield* emitPassiveVersionSkewHintEffect();
      }
    }),
).pipe(
  Command.withDescription(
    "Sync Notion 3 tables (optionally reconciling --upstream [--all] first), materialize defaults, and update exports",
  ),
);

// 3. find
const findCmd = Command.make(
  "find",
  {
    query: Argument.String("query").pipe(Argument.optional),
    scene: Flag.String("scene").pipe(Flag.optional),
    source: Flag.String("source").pipe(
      Flag.withDescription("Filter by Origin Source name or slug (or 'native')"),
      Flag.optional,
    ),
    visibility: Flag.Literals("visibility", ["always", "discoverable", "manual"]).pipe(
      Flag.withDescription("Filter by Visibility tier (always | discoverable | manual)"),
      Flag.optional,
    ),
    profile: Flag.String("profile").pipe(
      Flag.withDescription(
        "Search enabled library skills matching a specific profile (e.g. company, pro) offline",
      ),
      Flag.optional,
    ),
    allProfiles: Flag.Boolean("all-profiles").pipe(
      Flag.withDescription(
        "Search all enabled library skills across every profile (ignoring machine config.profiles)",
      ),
      Flag.withDefault(false),
    ),
    library: libraryFlag,
    json: jsonFlag,
  },
  (cfg) =>
    Effect.gen(function* () {
      const q = Option.getOrUndefined(cfg.query);
      const sc = Option.getOrUndefined(cfg.scene);
      const src = Option.getOrUndefined(cfg.source);
      const vis = Option.getOrUndefined(cfg.visibility);
      const prof = Option.getOrUndefined(cfg.profile);
      const lib = Option.getOrUndefined(cfg.library);
      const items = yield* findSkillsCommand({
        ...(q ? { query: q } : {}),
        ...(sc ? { scene: sc } : {}),
        ...(src ? { source: src } : {}),
        ...(vis ? { visibility: vis } : {}),
        ...(prof ? { profile: prof } : {}),
        ...(cfg.allProfiles ? { allProfiles: true } : {}),
        ...(lib ? { libraryId: lib } : {}),
      });
      if (items.length === 0 && !prof && !cfg.allProfiles) {
        const crossProfileItems = yield* findSkillsCommand({
          ...(q ? { query: q } : {}),
          ...(sc ? { scene: sc } : {}),
          ...(src ? { source: src } : {}),
          ...(vis ? { visibility: vis } : {}),
          allProfiles: true,
          ...(lib ? { libraryId: lib } : {}),
        }).pipe(Effect.catch(() => Effect.succeed([] as typeof items)));
        if (crossProfileItems.length > 0) {
          const inactiveProfiles = [
            ...new Set(crossProfileItems.flatMap((m) => m.profiles)),
          ].sort();
          const sampleProf = inactiveProfiles[0];
          const sampleCmd = sampleProf
            ? `ntn-skills find${q ? ` "${q}"` : ""} --profile ${sampleProf}`
            : `ntn-skills find${q ? ` "${q}"` : ""} --all-profiles`;
          yield* Console.error(
            `[ntn-skills] Hint: 0 matches in active machine profile, but ${crossProfileItems.length} matching skill(s) exist in inactive profile(s) [${inactiveProfiles.join(", ")}] (${fmtShortList(
              crossProfileItems.map((m) => m.name),
              5,
            )}). Re-run with '${sampleCmd}' or '--all-profiles'.`,
          );
        }
      }
      const lines =
        items.length === 0
          ? "No matching skills in local catalog."
          : items
              .map((e) => {
                const srcSlug = resolveEntrySourceInfo(e).sourceSlug;
                const srcTag = srcSlug ? ` [src:${srcSlug}]` : "";
                const invBadge = formatCatalogEntryInventoryBadge(e);
                const invTag = invBadge ? ` ${invBadge}` : "";
                return `[${e.visibility}] ${e.name}${srcTag}${invTag} (${e.effectiveRev.slice(0, 8)}) — ${e.description.slice(0, 100)}`;
              })
              .join("\n");
      yield* printOut(cfg.json, items, lines);
    }),
).pipe(Command.withDescription("Search local catalog.json offline with zero remote requests"));

// 4. load
const loadCmd = Command.make(
  "load",
  {
    name: Argument.String("name"),
    files: Argument.String("file").pipe(
      Argument.atLeast(0),
      Argument.withDescription(
        "Optional relative supporting file path(s) inside the skill (e.g. references/guide.md)",
      ),
    ),
    refresh: Flag.Boolean("refresh").pipe(Flag.withDefault(false)),
    library: libraryFlag,
    json: jsonFlag,
  },
  (cfg) =>
    Effect.gen(function* () {
      const legacyOpt = yield* Effect.serviceOption(HiddenLegacyFlagsPort);
      const legacy = Option.getOrElse(legacyOpt, () => DEFAULT_HIDDEN_LEGACY_FLAGS);
      const lib = Option.getOrUndefined(cfg.library);
      const res = yield* loadSkillCommand({
        name: cfg.name,
        refresh: cfg.refresh,
        ...(lib ? { libraryId: lib } : {}),
      });
      if (res.resolvedFromAlias) {
        yield* Console.error(
          `[ntn-skills] Deprecated alias '${res.resolvedFromAlias}' -> '${res.entry.name}'; update callers to '${res.entry.name}'.`,
        );
      }
      const qualifiedName = formatCatalogEntryQualifiedName(res.entry);
      if (legacy.loadPathOnly) {
        if (cfg.files.length > 0) {
          const resolvedFiles: string[] = [];
          for (const rawFile of cfg.files) {
            const sub = yield* resolveSkillSubpathWithinDir({
              storeDir: res.storeDir,
              qualifiedName,
              subpath: rawFile,
            });
            resolvedFiles.push(
              sub.relativePath
                ? nodePath.join(res.displayDir, ...sub.relativePath.split("/"))
                : res.displayDir,
            );
          }
          yield* printOut(
            cfg.json,
            {
              ok: true,
              skillName: res.entry.name,
              qualifiedName,
              displayDir: res.displayDir,
              storeDir: res.storeDir,
              paths: resolvedFiles,
              ...(res.resolvedFromAlias ? { resolvedFromAlias: res.resolvedFromAlias } : {}),
            },
            resolvedFiles.join("\n"),
          );
          return;
        }
        yield* printOut(cfg.json, res, res.displayDir);
        return;
      }
      const supportingFiles =
        cfg.files.length > 0
          ? yield* loadSkillSupportingFilesEffect({
              storeDir: res.storeDir,
              qualifiedName,
              files: cfg.files,
            })
          : [];
      const loadedBlock = formatLoadedSkillBlock({
        name: res.entry.name,
        qualifiedName,
        dir: res.displayDir,
        markdown: res.skillMarkdown,
        requiresPaths: res.requiresPaths,
        ...(res.packetFiles ? { packetFiles: res.packetFiles } : {}),
        ...(res.entrypointResolution ? { entrypointResolution: res.entrypointResolution } : {}),
        ...(res.resolvedFromAlias ? { resolvedFromAlias: res.resolvedFromAlias } : {}),
        ...(supportingFiles.length > 0 ? { supportingFiles } : {}),
      });
      const jsonPayload = supportingFiles.length > 0 ? { ...res, supportingFiles } : res;
      yield* printOut(cfg.json, jsonPayload, loadedBlock);
    }),
).pipe(
  Command.withDescription(
    "Load a skill packet (logical path, file/entrypoint inventory, SKILL.md, and optional supporting files), materializing on demand",
  ),
);

// 4a. path
const pathCmd = Command.make(
  "path",
  {
    name: Argument.String("name"),
    subpath: Argument.String("subpath").pipe(
      Argument.optional,
      Argument.withDescription(
        "Optional relative file or directory path inside the skill snapshot (e.g. scripts/run.py)",
      ),
    ),
    refresh: Flag.Boolean("refresh").pipe(
      Flag.withDescription("Run an incremental sync before resolving the local snapshot path"),
      Flag.withDefault(false),
    ),
    library: libraryFlag,
    json: jsonFlag,
  },
  (cfg) =>
    Effect.gen(function* () {
      const lib = Option.getOrUndefined(cfg.library);
      const subOpt = Option.getOrUndefined(cfg.subpath);
      const res = yield* resolveSkillPathCommand({
        name: cfg.name,
        ...(subOpt !== undefined ? { subpath: subOpt } : {}),
        ...(cfg.refresh ? { refresh: true } : {}),
        ...(lib ? { libraryId: lib } : {}),
      });
      if (res.resolvedFromAlias) {
        yield* Console.error(
          `[ntn-skills] Deprecated alias '${res.resolvedFromAlias}' -> '${res.entry.name}'; update callers to '${res.entry.name}'.`,
        );
      }
      yield* printOut(
        cfg.json,
        {
          ok: true,
          skillName: res.entry.name,
          qualifiedName: res.qualifiedName,
          displayDir: res.displayDir,
          storeDir: res.storeDir,
          path: res.resolvedPath,
          relativePath: res.relativePath,
          kind: res.kind,
          executable: res.executable,
          effectiveRev: res.entry.effectiveRev,
          ...(res.resolvedFromAlias ? { resolvedFromAlias: res.resolvedFromAlias } : {}),
        },
        res.resolvedPath,
      );
    }),
).pipe(
  Command.withDescription(
    "Resolve the local logical path for a skill or a specific file inside it (auto-materializing on demand)",
  ),
);

// 4b. run
const runCmd = Command.make(
  "run",
  {
    name: Argument.String("name"),
    script: Argument.String("script").pipe(
      Argument.optional,
      Argument.withDescription(
        "Optional relative script path inside the skill (inferred automatically when unique or canonical)",
      ),
    ),
    args: Argument.String("arg").pipe(
      Argument.atLeast(0),
      Argument.withDescription("Arguments forwarded verbatim to the target script"),
    ),
    runner: Flag.String("runner").pipe(
      Flag.withDescription(
        "Explicit interpreter binary (overrides executable shebang and file-extension inference)",
      ),
      Flag.optional,
    ),
    stdin: Flag.Boolean("stdin").pipe(
      Flag.withDescription("Forward parent stdin into the child script process"),
      Flag.withDefault(false),
    ),
    refresh: Flag.Boolean("refresh").pipe(
      Flag.withDescription("Run an incremental sync before executing the script"),
      Flag.withDefault(false),
    ),
    library: libraryFlag,
    json: jsonFlag,
  },
  (cfg) =>
    Effect.gen(function* () {
      const lib = Option.getOrUndefined(cfg.library);
      const runner = Option.getOrUndefined(cfg.runner);
      const scriptOpt = Option.getOrUndefined(cfg.script);
      const injectedArgs = yield* Effect.serviceOption(RunPassthroughArgsPort);
      const forwardedArgs = Option.isSome(injectedArgs) ? injectedArgs.value : cfg.args;
      const res = yield* runSkillScriptCommand({
        name: cfg.name,
        ...(scriptOpt !== undefined ? { script: scriptOpt } : {}),
        args: forwardedArgs,
        ...(runner ? { runner } : {}),
        ...(cfg.stdin ? { passStdin: true } : {}),
        ...(cfg.refresh ? { refresh: true } : {}),
        ...(lib ? { libraryId: lib } : {}),
        captureOutput: cfg.json,
        onResolved: (resolved) => {
          if (resolved.resolvedFromAlias) {
            process.stderr.write(
              `[ntn-skills] Deprecated alias '${resolved.resolvedFromAlias}' -> '${resolved.entry.name}'; update callers to '${resolved.entry.name}'.\n`,
            );
          }
        },
      });
      if (res.exitCode !== 0) {
        process.exitCode = res.exitCode;
      }
      if (cfg.json) {
        yield* Console.log(
          JSON.stringify(
            {
              ok: res.exitCode === 0,
              ...res,
            },
            null,
            2,
          ),
        );
      }
    }),
).pipe(
  Command.withDescription(
    "Execute a bundled script inside a materialized skill snapshot while preserving caller cwd and forwarding arguments verbatim",
  ),
);

// 5. info
const infoCmd = Command.make(
  "info",
  {
    name: Argument.String("name"),
    noMaterialize: Flag.Boolean("no-materialize").pipe(
      Flag.withDescription(
        "Inspect catalog metadata only without auto-materializing unmaterialized skills",
      ),
      Flag.withDefault(false),
    ),
    profile: Flag.String("profile").pipe(
      Flag.withDescription("Inspect skill within a specific machine profile"),
      Flag.optional,
    ),
    allProfiles: Flag.Boolean("all-profiles").pipe(
      Flag.withDescription(
        "Resolve across all profiles simultaneously (instead of preferring active machine profile first)",
      ),
      Flag.withDefault(false),
    ),
    library: libraryFlag,
    json: jsonFlag,
  },
  (cfg) =>
    Effect.gen(function* () {
      const legacyOpt = yield* Effect.serviceOption(HiddenLegacyFlagsPort);
      const legacy = Option.getOrElse(legacyOpt, () => DEFAULT_HIDDEN_LEGACY_FLAGS);
      if (
        legacy.infoFileMissingValue ||
        (legacy.infoFile !== undefined && !legacy.infoFile.trim())
      ) {
        return yield* Effect.fail(
          new ConfigError({
            message: "Option '--file' requires a non-empty relative path.",
          }),
        );
      }
      const fileOpt = legacy.infoFile?.trim() || undefined;
      if ((legacy.infoPath || fileOpt) && cfg.noMaterialize) {
        return yield* Effect.fail(
          new ConfigError({
            message: "Cannot combine --path or --file with --no-materialize.",
          }),
        );
      }
      const prof = Option.getOrUndefined(cfg.profile)?.trim() || undefined;
      if (prof && cfg.allProfiles) {
        return yield* Effect.fail(
          new ConfigError({
            message: "Cannot combine --profile with --all-profiles.",
          }),
        );
      }
      const lib = Option.getOrUndefined(cfg.library);
      const store = yield* StorePort;
      const { scopedSource, skillName: skillPart, invalid } = splitScopedSkillTarget(cfg.name);
      if (invalid) {
        return yield* Effect.fail(
          new ConfigError({
            message: formatInvalidSkillTargetMessage(cfg.name),
          }),
        );
      }
      const scopedSrc = scopedSource || undefined;
      const catDoc = yield* store.readCatalog().pipe(Effect.catch(() => Effect.succeed(null)));
      const cfgDoc = yield* store.readConfig().pipe(Effect.catch(() => Effect.succeed(null)));
      const strictScope = yield* resolveStrictScopeOrFail(cfgDoc);
      const resolvedLibId =
        (cfgDoc ? resolveLibraryContext(cfgDoc, lib)?.libraryId : undefined) ??
        (lib ? normalizeUuid(lib) : undefined) ??
        Object.keys(catDoc?.libraries ?? {})[0];
      const libState = resolvedLibId ? catDoc?.libraries[resolvedLibId] : undefined;

      let foundExact = null;
      let resolvedFromAlias: string | undefined;

      if (prof || cfg.allProfiles) {
        const scopedItems = yield* findSkillsCommand({
          ...(prof ? { profile: prof } : { allProfiles: true }),
          ...(scopedSrc ? { source: scopedSrc } : {}),
          ...(lib ? { libraryId: lib } : {}),
        });
        const match = yield* resolveCatalogEntryWithLineageOrFail({
          entries: scopedItems,
          target: cfg.name,
          sourcesRecord: libState?.sources,
          skillsRecord: libState?.skills,
          mainHashCache: libState?.mainHashCache,
        });
        foundExact = match?.entry ?? null;
        resolvedFromAlias = match?.resolvedFromAlias;
      } else {
        // Canonical active match first (active profile, then allProfiles), then alias/tombstone fallback
        const activeItems = yield* findSkillsCommand({
          ...(scopedSrc ? { source: scopedSrc } : {}),
          ...(lib ? { libraryId: lib } : {}),
        });
        const allProfileItems = yield* findSkillsCommand({
          allProfiles: true,
          ...(scopedSrc ? { source: scopedSrc } : {}),
          ...(lib ? { libraryId: lib } : {}),
        }).pipe(
          Effect.catchTag("ConflictError", (err) =>
            err.kind === "scope_restricted" ? Effect.succeed(activeItems) : Effect.fail(err),
          ),
        );
        const activeDirect = yield* resolveCatalogEntryWithLineageOrFail({
          entries: activeItems,
          target: cfg.name,
          canonicalOnly: true,
          sourcesRecord: libState?.sources,
        });
        if (activeDirect) {
          foundExact = activeDirect.entry;
        } else {
          const crossDirect = yield* resolveCatalogEntryWithLineageOrFail({
            entries: allProfileItems,
            target: cfg.name,
            canonicalOnly: true,
            sourcesRecord: libState?.sources,
          });
          if (crossDirect) {
            foundExact = crossDirect.entry;
          } else {
            const activeLineage = yield* resolveCatalogEntryWithLineageOrFail({
              entries: activeItems,
              target: cfg.name,
              sourcesRecord: libState?.sources,
              skillsRecord: libState?.skills,
              mainHashCache: libState?.mainHashCache,
            });
            if (activeLineage) {
              foundExact = activeLineage.entry;
              resolvedFromAlias = activeLineage.resolvedFromAlias;
            } else {
              const crossLineage = yield* resolveCatalogEntryWithLineageOrFail({
                entries: allProfileItems,
                target: cfg.name,
                sourcesRecord: libState?.sources,
                skillsRecord: libState?.skills,
                mainHashCache: libState?.mainHashCache,
              });
              foundExact = crossLineage?.entry ?? null;
              resolvedFromAlias = crossLineage?.resolvedFromAlias;
            }
          }
        }
      }
      if (!foundExact && !prof && (legacy.infoPath || fileOpt)) {
        const coldLoaded = yield* loadSkillCommand({
          name: cfg.name,
          ...(lib ? { libraryId: lib } : {}),
        });
        foundExact = coldLoaded.entry;
        resolvedFromAlias = coldLoaded.resolvedFromAlias;
      }
      if (!foundExact) {
        if (strictScope) {
          return yield* Effect.fail(
            new ConflictError({
              kind: "scope_restricted",
              message: `Skill '${cfg.name}' is outside configured strict scope or does not exist in local catalog.`,
            }),
          );
        }
        const retiredHit = findRetiredSkillMatch({
          libState,
          target: cfg.name,
        });
        if (retiredHit) {
          const supClause = retiredHit.supersededBy
            ? ` (superseded target '${retiredHit.supersededBy}' is not active)`
            : "";
          return yield* Effect.fail(
            new NotFoundError({
              entity: "skill",
              target: cfg.name,
              message: `Skill '${cfg.name}' is retired${supClause} in local catalog.`,
              hints: [`ntn-skills find "${skillPart}" --all-profiles`, "ntn-skills sync"],
            }),
          );
        }
        return yield* Effect.fail(
          new NotFoundError({
            entity: "skill",
            target: cfg.name,
            message: `Skill '${cfg.name}' not found in local catalog.`,
            hints: [`ntn-skills find "${skillPart}" --all-profiles`, "ntn-skills sync"],
          }),
        );
      }
      let exact = foundExact;
      if (resolvedFromAlias) {
        yield* Console.error(
          `[ntn-skills] Deprecated alias '${resolvedFromAlias}' -> '${exact.name}'; update callers to '${exact.name}'.`,
        );
      }
      let materializeWarn: string | null = null;
      let localPaths = yield* Effect.promise(() => resolveSkillLocalPaths(store.paths, exact));
      if (!localPaths.storePath && (legacy.infoPath || fileOpt || !cfg.noMaterialize)) {
        const loadEff = loadSkillCommand({
          name: exact.name,
          skillId: exact.skillId,
          ...(lib ? { libraryId: lib } : {}),
        });
        if (legacy.infoPath || fileOpt) {
          const loaded = yield* loadEff;
          exact = loaded.entry;
        } else {
          const maybeLoaded = yield* Effect.result(loadEff);
          if (maybeLoaded._tag === "Success") {
            exact = maybeLoaded.success.entry;
          } else {
            const err = maybeLoaded.failure;
            materializeWarn = `Auto-materialize skipped (${err instanceof Error ? err.message : String(err)})`;
          }
        }
        localPaths = yield* Effect.promise(() => resolveSkillLocalPaths(store.paths, exact));
      }
      const displayDir = localPaths.storePath
        ? yield* Effect.gen(function* () {
            const exps = cfgDoc
              ? yield* resolveConfiguredExports(cfgDoc, store.paths.configPath).pipe(
                  Effect.catch(() => Effect.succeed({ targets: [], warnings: [] })),
                )
              : { targets: [], warnings: [] };
            return yield* Effect.promise(() =>
              resolveLogicalSkillDisplayDir({
                storePaths: store.paths,
                entry: exact,
                storeDir: localPaths.storePath!,
                configuredExports: exps.targets.map((r) => r.target),
              }),
            );
          })
        : null;
      const resolvedSubpath =
        fileOpt && localPaths.storePath
          ? yield* resolveSkillSubpathWithinDir({
              storeDir: localPaths.storePath,
              qualifiedName: formatCatalogEntryQualifiedName(exact),
              subpath: fileOpt,
            })
          : null;
      const logicalResolvedFilePath =
        resolvedSubpath && displayDir
          ? resolvedSubpath.relativePath
            ? nodePath.join(displayDir, ...resolvedSubpath.relativePath.split("/"))
            : displayDir
          : (resolvedSubpath?.resolvedPath ?? null);
      if (legacy.infoPath && !cfg.json) {
        yield* Console.log(logicalResolvedFilePath ?? displayDir ?? "");
        return;
      }
      const srcInfo = resolveEntrySourceInfo(exact);
      const text = [
        `Name:           ${exact.name}`,
        ...(resolvedFromAlias ? [`Resolved From:  ${resolvedFromAlias} (deprecated alias)`] : []),
        ...(exact.aliases && exact.aliases.length > 0
          ? [`Aliases:        ${exact.aliases.join(", ")}`]
          : []),
        `Skill ID:       ${exact.skillId}`,
        `Library ID:     ${exact.libraryId}`,
        `Status:         ${exact.status ?? "active"}`,
        `Effective Rev:  ${exact.effectiveRev}`,
        `Visibility:     ${exact.visibility}`,
        `Profiles:       ${exact.profiles.join(", ") || "(default)"}`,
        `Scenes:         ${exact.scenes.join(", ") || "-"}`,
        ...(srcInfo.sourceSlug
          ? [`Source:         ${srcInfo.sourceName ?? srcInfo.sourceSlug} (${srcInfo.sourceSlug})`]
          : []),
        `Origin:         ${exact.originRepoUrl ? `${exact.originRepoUrl} @ ${exact.originPinnedCommit ?? exact.originRef} (${exact.sourcePath || "."})` : "native"}`,
        `Custom Main:    ${exact.customMain}`,
        `Custom Desc:    ${Boolean(exact.customDescription)}`,
        `Local Patch:    ${exact.localPatch?.trim() ? `active (${exact.localPatch.trim().split("\n").length} line(s))` : "none"}`,
        `Overlays:       ${exact.overlays.length === 0 ? "none" : exact.overlays.map((o) => `${o.path}[${o.status}]`).join(", ")}`,
        ...(displayDir ? [`Display Path:   ${displayDir}`] : []),
        `Store Path:     ${localPaths.storePath ?? "(not materialized — --no-materialize specified)"}`,
        ...(logicalResolvedFilePath ? [`Resolved File:  ${logicalResolvedFilePath}`] : []),
        ...(localPaths.byNamePath ? [`By-Name Path:   ${localPaths.byNamePath}`] : []),
        ...(localPaths.bySourcePath ? [`By-Source Path: ${localPaths.bySourcePath}`] : []),
        ...(() => {
          const allWarns = [...exact.warnings];
          if (materializeWarn) allWarns.push(materializeWarn);
          for (const iss of validateLocalPatchSyntax(exact.localPatch)) {
            const msg = `Local Patch syntax issue on '${exact.name}': ${iss.message}`;
            if (!allWarns.includes(msg)) allWarns.push(msg);
          }
          return allWarns.length > 0 ? [`Warnings:       ${allWarns.join("; ")}`] : [];
        })(),
      ].join("\n");
      yield* printOut(
        cfg.json,
        {
          ...exact,
          ...(resolvedFromAlias ? { resolvedFromAlias } : {}),
          displayDir,
          storePath: localPaths.storePath,
          ...(logicalResolvedFilePath ? { resolvedFilePath: logicalResolvedFilePath } : {}),
          byNamePath: localPaths.byNamePath,
          bySourcePath: localPaths.bySourcePath,
        },
        text,
      );
    }),
).pipe(
  Command.withDescription(
    "Inspect skill provenance, effectiveRev, overlays, and local symlink/store paths",
  ),
);

// 5a. pack
const packCmd = Command.make(
  "pack",
  {
    name: Argument.String("name"),
    out: Flag.String("out").pipe(
      Flag.withAlias("o"),
      Flag.withDescription(
        "Destination archive file or directory (defaults to ./<skill-slug>.zip or .tar.gz)",
      ),
      Flag.optional,
    ),
    format: Flag.Literals("format", ["zip", "tar.gz", "tgz"]).pipe(
      Flag.withDescription("Archive format: zip (default) or tar.gz (inferred from --out suffix)"),
      Flag.optional,
    ),
    withRequires: Flag.Boolean("with-requires").pipe(
      Flag.withDescription("Bundle required dependency skills as sibling folders inside archive"),
      Flag.withDefault(false),
    ),
    pathOnly: Flag.Boolean("path-only").pipe(
      Flag.withDescription("Print only the generated archive path"),
      Flag.withDefault(false),
    ),
    refresh: Flag.Boolean("refresh").pipe(
      Flag.withDescription("Force remote refresh before packing"),
      Flag.withDefault(false),
    ),
    library: libraryFlag,
    json: jsonFlag,
  },
  (cfg) =>
    Effect.gen(function* () {
      const lib = Option.getOrUndefined(cfg.library);
      const outOpt = Option.getOrUndefined(cfg.out);
      const rawFmt = Option.getOrUndefined(cfg.format);
      const format: PackArchiveFormat | undefined = rawFmt
        ? rawFmt === "tgz"
          ? "tar.gz"
          : rawFmt
        : undefined;
      const res = yield* packSkillCommand({
        name: cfg.name,
        ...(outOpt ? { outPath: outOpt } : {}),
        ...(format ? { format } : {}),
        ...(cfg.withRequires ? { includeRequires: true } : {}),
        ...(cfg.refresh ? { refresh: true } : {}),
        ...(lib ? { libraryId: lib } : {}),
      });
      if (!cfg.json && res.warnings && res.warnings.length > 0) {
        for (const w of res.warnings) {
          yield* Console.error(`Warning: ${w}`);
        }
      }
      if (cfg.pathOnly && !cfg.json) {
        yield* Console.log(res.archivePath);
        return;
      }
      const skillCountNote =
        res.bundledSkills.length > 1
          ? `${res.bundledSkills.length} skills [${res.bundledSkills.join(", ")}]`
          : "1 skill";
      yield* printOut(
        cfg.json,
        res,
        `Packed '${res.skillName}' (${skillCountNote}, ${res.fileCount} file(s), ${res.byteSize} bytes, format=${res.format}) -> ${res.archivePath}`,
      );
    }),
).pipe(
  Command.withDescription(
    "Package a skill (and optional Requires) into a clean shareable .zip or .tar.gz archive",
  ),
);

// 5b. status
const statusCmd = Command.make(
  "status",
  {
    days: Flag.Int("days").pipe(
      Flag.withDescription("Lookback window in days for local on-demand load frequency"),
      Flag.withDefault(30),
    ),
    profile: Flag.String("profile").pipe(
      Flag.withDescription("Inspect status for a specific profile offline (zero network)"),
      Flag.optional,
    ),
    allProfiles: Flag.Boolean("all-profiles").pipe(
      Flag.withDescription(
        "Inspect status across all enabled library skills regardless of machine config.profiles",
      ),
      Flag.withDefault(false),
    ),
    library: libraryFlag,
    json: jsonFlag,
  },
  (cfg) =>
    Effect.gen(function* () {
      const lib = Option.getOrUndefined(cfg.library);
      const prof = Option.getOrUndefined(cfg.profile);
      const rep = yield* statusCommand({
        days: cfg.days,
        ...(prof ? { profile: prof } : {}),
        ...(cfg.allProfiles ? { allProfiles: true } : {}),
        ...(lib ? { libraryId: lib } : {}),
      });
      const scopeText =
        rep.profileScope.mode === "all-profiles"
          ? "all-profiles"
          : `${rep.profileScope.mode} [${rep.profileScope.profiles.join(", ") || "default"}]`;
      const workSummary =
        rep.openWorkdirs.total === 0
          ? "0 open workspaces"
          : `${rep.openWorkdirs.total} open [clean=${rep.openWorkdirs.clean}, dirty=${rep.openWorkdirs.dirty}, drifted=${rep.openWorkdirs.drifted}]: ${rep.openWorkdirs.items
              .slice(0, 5)
              .map((w) => `${w.qualifiedName}[${w.status}]`)
              .join(
                ", ",
              )}${rep.openWorkdirs.total > 5 ? ` (+${rep.openWorkdirs.total - 5} more)` : ""}`;
      const ea = rep.exportAudit;
      const healthyExports = ea.targets.reduce((sum, t) => sum + t.healthyManagedCount, 0);
      const exportIssues: string[] = [];
      if (ea.counts.brokenManagedLinks > 0) {
        exportIssues.push(`brokenManaged=${ea.counts.brokenManagedLinks}`);
      }
      if (ea.counts.externalDanglingLinks > 0) {
        exportIssues.push(`danglingExternal=${ea.counts.externalDanglingLinks}`);
      }
      if (ea.counts.slotCollisions > 0) {
        exportIssues.push(`colliding=${ea.counts.slotCollisions}`);
      }
      if (ea.counts.shadowingDirs > 0) {
        exportIssues.push(`shadowing=${ea.counts.shadowingDirs}`);
      }
      if (ea.counts.dirtyManagedCopies > 0) {
        exportIssues.push(`dirtyCopy=${ea.counts.dirtyManagedCopies}`);
      }
      if (ea.counts.unmanagedNewDirs > 0) {
        exportIssues.push(`unmanagedNew=${ea.counts.unmanagedNewDirs}`);
      }
      const targetExtCount = ea.targets.reduce((sum, t) => sum + t.externalManagedDirs.length, 0);
      const targetIgnCount = ea.targets.reduce((sum, t) => sum + t.ignoredEntries.length, 0);
      const coexistSuffix =
        targetExtCount + targetIgnCount > 0
          ? ` · coexisting: external=${targetExtCount}, ignored=${targetIgnCount}`
          : "";
      const exportSummary =
        ea.targets.length === 0
          ? "(no export targets configured)"
          : exportIssues.length === 0
            ? `${ea.targets.length} target(s) clean (${healthyExports} managed skill(s))${coexistSuffix}`
            : `${ea.targets.length} target(s), ${healthyExports} healthy managed · issues: ${exportIssues.join(", ")}${coexistSuffix}`;
      const radarTargets = ea.extraTargets ?? [];
      const radarShadow = radarTargets.flatMap((t) => t.shadowingDirs);
      const radarBroken = radarTargets.flatMap((t) => t.brokenManagedLinks);
      const radarDirty = radarTargets.flatMap((t) => t.dirtyManagedCopies);
      const hostRadarLine =
        radarTargets.length > 0
          ? radarShadow.length === 0 && radarBroken.length === 0 && radarDirty.length === 0
            ? `Host Radar:   ${radarTargets.length} bypass host dir(s) clean`
            : `Host Radar:   ${radarTargets.length} bypass host dir(s) · ${[
                radarShadow.length > 0
                  ? `shadowing=${radarShadow.length} (${radarShadow
                      .slice(0, 4)
                      .map(
                        (s) =>
                          `${s.path}[name="${s.frontmatterName}"]->${s.shadowedCandidates.join("|")}`,
                      )
                      .join(", ")})`
                  : null,
                radarBroken.length > 0 ? `brokenManaged=${radarBroken.length}` : null,
                radarDirty.length > 0 ? `dirtyCopy=${radarDirty.length}` : null,
              ]
                .filter(Boolean)
                .join("; ")}`
          : null;

      const lines = [
        `Library:      ${rep.libraryId} (scope: ${scopeText})`,
        `Manifest:     ${rep.manifestPath}`,
        `Catalog:      ${rep.counts.totalEnabled} enabled skill(s) across ${rep.counts.sources} source(s) [always=${rep.counts.always}, discoverable=${rep.counts.discoverable}, manual=${rep.counts.manual} · native=${rep.counts.native}, upstream=${rep.counts.upstream}]`,
        `Drafts:       ${rep.drafts.total} incubating/dirty skill(s)${
          rep.drafts.items.length > 0
            ? ` (recent: ${rep.drafts.items
                .slice(0, 5)
                .map((d) => `${d.name}[${d.visibility}]`)
                .join(", ")})`
            : ""
        }`,
        `Overlays:     ${
          rep.activeOverlays.length === 0
            ? "0 active upstream overlays (100% clean following)"
            : `${rep.activeOverlays.length} patched upstream skill(s): ${rep.activeOverlays
                .map(
                  (o) =>
                    `${o.name}(customMain=${o.customMain}, overrides=${o.overrides}, deletes=${o.deletes})`,
                )
                .join(", ")}`
        }`,
        `Workspaces:   ${workSummary}`,
        `Exports:      ${exportSummary}`,
        ...(hostRadarLine ? [hostRadarLine] : []),
        `Storage:      store=${formatBytesCli(rep.storage.store.totalBytes)} (active=${rep.storage.store.activeRevisions}, grace=${rep.storage.store.protectedGraceRevisions}, reclaimable=${rep.storage.store.reclaimableRevisions}/${formatBytesCli(rep.storage.store.reclaimableBytes)}) · repos=${formatBytesCli(rep.storage.repos.totalBytes)} (trees=${rep.storage.repos.trees.total}[reclaimable=${rep.storage.repos.trees.reclaimable}], subtrees=${rep.storage.repos.subtrees.total}[reclaimable=${rep.storage.repos.subtrees.reclaimable}], git=${rep.storage.repos.git.total}[reclaimable=${rep.storage.repos.git.reclaimable}, compact=${rep.storage.repos.git.compactionsNeeded}])${
          rep.storage.release.exists
            ? ` · release=${formatBytesCli(rep.storage.release.totalBytes)}${rep.storage.release.hasDevDependencies ? "[dev-deps]" : ""}`
            : ""
        }`,
        ...(rep.localUpstreams.length > 0
          ? [
              `Local Repos:  ${
                rep.localUpstreams.every((u) => u.healthy)
                  ? `${rep.localUpstreams.length} local_upstreams clean & aligned`
                  : rep.localUpstreams
                      .map((u) =>
                        u.healthy
                          ? `${u.matchedSourceName ?? u.dir}[ok]`
                          : `${u.matchedSourceName ?? u.dir}[${u.issues.join("; ")}]`,
                      )
                      .join(", ")
              }`,
            ]
          : []),
        ...(rep.backgroundReports.lastSync || rep.backgroundReports.lastUpstream
          ? [
              `Background:   ${[
                rep.backgroundReports.lastSync
                  ? `${rep.backgroundReports.lastSync.job}@${rep.backgroundReports.lastSync.finishedAt}(ok=${rep.backgroundReports.lastSync.ok}, warnings=${rep.backgroundReports.lastSync.warningsCount})`
                  : null,
                rep.backgroundReports.lastUpstream
                  ? `upstream@${rep.backgroundReports.lastUpstream.finishedAt}(checked=${rep.backgroundReports.lastUpstream.checked}, applied=${rep.backgroundReports.lastUpstream.applied}, failed=${rep.backgroundReports.lastUpstream.failed})`
                  : null,
              ]
                .filter(Boolean)
                .join(" | ")}`,
            ]
          : []),
        ...(rep.catalogWarnings.length > 0
          ? [
              `Warnings:     ${rep.catalogWarnings.length} active warning(s)\n${rep.catalogWarnings
                .slice(0, 6)
                .map((w) => `  - ${w}`)
                .join(
                  "\n",
                )}${rep.catalogWarnings.length > 6 ? `\n  - ... (+${rep.catalogWarnings.length - 6} more)` : ""}`,
            ]
          : []),
        `Hot Loads (${cfg.days}d): ${
          rep.topOnDemandLoads.length === 0
            ? "none recorded yet"
            : rep.topOnDemandLoads
                .slice(0, 8)
                .map((u) => `${u.skillName}[${u.visibility}]=${u.loads}x`)
                .join(", ")
        }`,
      ];
      yield* printOut(cfg.json, rep, lines.join("\n"));
    }),
).pipe(
  Command.withDescription(
    "Show offline workbench status (Visibility distribution, open workspaces, export root health, local_upstreams Git status, warnings, and load frequency)",
  ),
);

// 6. export
const exportCmd = Command.make(
  "export",
  {
    to: Flag.String("to").pipe(
      Flag.withDescription("Target host directory for ad-hoc export"),
      Flag.optional,
    ),
    spec: Flag.String("spec").pipe(
      Flag.withDescription(
        "Declarative export spec JSON file (supports { bundles?, exports }, ExportTarget[], or single ExportTarget)",
      ),
      Flag.optional,
    ),
    skills: Flag.String("skills").pipe(
      Flag.withDescription(
        "Exact skill allowlist (comma-separated or repeatable; matches canonical name or slug)",
      ),
      Flag.atLeast(0),
    ),
    exclude: Flag.String("exclude").pipe(
      Flag.withDescription(
        "Skills to exclude from the final export set (comma-separated or repeatable)",
      ),
      Flag.atLeast(0),
    ),
    withRequires: Flag.Boolean("with-requires").pipe(
      Flag.withDescription("Recursively expand transitive Requires dependencies"),
      Flag.withDefault(false),
    ),
    noRequires: Flag.Boolean("no-requires").pipe(
      Flag.withDescription("Disable automatic Requires dependency closure in exact --skills mode"),
      Flag.withDefault(false),
    ),
    noRouter: Flag.Boolean("no-router").pipe(
      Flag.withDescription("Disable auto-generated skill-catalog router skill"),
      Flag.withDefault(false),
    ),
    profile: Flag.String("profile").pipe(Flag.optional),
    scene: Flag.String("scene").pipe(Flag.optional),
    mode: Flag.Literals("mode", ["symlink", "copy"]).pipe(Flag.optional),
    writable: Flag.Boolean("writable").pipe(
      Flag.withDescription(
        "Keep :copy exported files writable instead of default read-only 0444/0555 sealing",
      ),
      Flag.withDefault(false),
    ),
    force: Flag.Boolean("force").pipe(
      Flag.withDescription(
        "Move locally modified (:copy dirty_managed_copy) directories to system Trash and re-export clean snapshots",
      ),
      Flag.withDefault(false),
    ),
    includeNonDefault: Flag.Boolean("include-non-default").pipe(Flag.withDefault(false)),
    dryRun: Flag.Boolean("dry-run").pipe(
      Flag.withDescription(
        "Preview planned exports, removals, and conflicts without touching disk",
      ),
      Flag.withDefault(false),
    ),
    library: libraryFlag,
    json: jsonFlag,
  },
  (cfg) =>
    Effect.gen(function* () {
      if (cfg.withRequires && cfg.noRequires) {
        return yield* Effect.fail(
          new ConfigError({
            message: "Cannot combine --with-requires and --no-requires.",
          }),
        );
      }
      const toDir = Option.getOrUndefined(cfg.to);
      const specPath = Option.getOrUndefined(cfg.spec);
      const prof = Option.getOrUndefined(cfg.profile);
      const sc = Option.getOrUndefined(cfg.scene);
      const md = Option.getOrUndefined(cfg.mode);
      const lib = Option.getOrUndefined(cfg.library);
      const skillList = splitMulti(cfg.skills);
      const excludeList = splitMulti(cfg.exclude);
      const includeRequires = cfg.withRequires ? true : cfg.noRequires ? false : undefined;
      const res = yield* exportCommand({
        ...(toDir ? { toDir } : {}),
        ...(specPath ? { specPath } : {}),
        ...(skillList.length > 0 ? { skills: skillList } : {}),
        ...(excludeList.length > 0 ? { exclude: excludeList } : {}),
        ...(includeRequires !== undefined ? { includeRequires } : {}),
        ...(cfg.noRouter ? { noRouter: true } : {}),
        ...(prof ? { profile: prof } : {}),
        ...(sc ? { scene: sc } : {}),
        ...(md ? { mode: md } : {}),
        ...(cfg.writable ? { writable: true } : {}),
        ...(cfg.force ? { force: true } : {}),
        ...(cfg.includeNonDefault ? { includeNonDefault: true } : {}),
        ...(cfg.dryRun ? { dryRun: true } : {}),
        ...(lib ? { libraryId: lib } : {}),
      });
      const lines: string[] = res.dryRun
        ? [
            `[dry-run] Export preview across ${res.targets.length} target(s) — no local files were modified:`,
            ...res.targets.map((t) => {
              const ww = t.wouldWrite ?? [];
              const wr = t.wouldRemove ?? [];
              const wc = t.wouldSkipConflicts ?? [];
              return `  - ${t.dir} [${t.mode}]: total=${t.exportedCount ?? 0}, write=${ww.length}${ww.length > 0 ? ` (${ww.join(", ")})` : ""}, remove=${wr.length}${wr.length > 0 ? ` (${wr.join(", ")})` : ""}, conflicts=${wc.length}, router=${t.routerIncluded ? (t.routerSkill ?? "skill-catalog") : "none"}`;
            }),
          ]
        : [
            `Exported ${res.exportedDirs.length} skill(s):`,
            ...res.exportedDirs.map((d) => `  ${d}`),
          ];
      if (res.warnings.length > 0) {
        lines.push("Warnings:");
        for (const w of res.warnings) {
          lines.push(`  - ${w}`);
        }
      }
      yield* printOut(cfg.json, res, lines.join("\n"));
    }),
).pipe(
  Command.withDescription(
    "Idempotently publish store skills to host directories via symlink, copy, allowlist, or declarative spec",
  ),
);

// 7. edit & pull
const editCmd = Command.make(
  "edit",
  {
    name: Argument.String("name"),
    reuse: Flag.Boolean("reuse").pipe(
      Flag.withDescription(
        "Explicitly reuse an existing open workspace for this skill even if modified or baseline-drifted",
      ),
      Flag.withDefault(false),
    ),
    new: Flag.Boolean("new").pipe(
      Flag.withDescription(
        "Force creating a brand-new isolated work/<name>-<id>/ workspace even if one is already open",
      ),
      Flag.withDefault(false),
    ),
    library: libraryFlag,
    json: jsonFlag,
  },
  (cfg) =>
    Effect.gen(function* () {
      const lib = Option.getOrUndefined(cfg.library);
      const res = yield* editOrPullSkillCommand({
        name: cfg.name,
        ...(cfg.reuse ? { reuseExisting: true } : {}),
        ...(cfg.new ? { forceNewWorkdir: true } : {}),
        ...(lib ? { libraryId: lib } : {}),
      });
      const qName = res.qualifiedName ?? res.meta.skillName;
      const nextActions: string[] = [
        `ntn-skills diff "${res.workdir}" --remote`,
        `ntn-skills push "${res.workdir}"`,
        `ntn-skills abort "${res.workdir}"`,
      ];
      if (res.meta.originSourceId) {
        nextActions.push(`ntn-skills set "${qName}" --description "..."`);
      }
      if (!cfg.json) {
        const stderrLines: string[] = [];
        if (res.reused) {
          const stateLabel =
            res.reusedDirty && res.reusedDrifted
              ? "modified & drifted "
              : res.reusedDirty
                ? "modified "
                : res.reusedDrifted
                  ? "drifted "
                  : "clean ";
          stderrLines.push(
            `[ntn-skills] Reused existing ${stateLabel}workspace for '${qName}': ${res.workdir}`,
          );
        }
        stderrLines.push(
          `[ntn-skills] Next: inspect with 'ntn-skills diff "${res.workdir}" --remote', then apply with 'ntn-skills push "${res.workdir}"' (or discard with 'ntn-skills abort "${res.workdir}"').`,
        );
        if (res.meta.originSourceId) {
          stderrLines.push(
            `[ntn-skills] Hint: for lightweight description or text tweaks without forking Custom Main=true, prefer zero-fork 'ntn-skills set "${qName}" --description "..."' or '--patch "..."'.`,
          );
        }
        if (res.activeLocalPatch) {
          stderrLines.push(
            `[ntn-skills] Note: '${qName}' has an active Local Patch; SKILL.md in this workspace is the unbaked raw baseline (Local Patch is applied automatically on sync/materialize).`,
          );
        }
        yield* Console.error(stderrLines.join("\n"));
      }
      yield* printOut(cfg.json, { ok: true, ...res, nextActions }, res.workdir);
    }),
).pipe(
  Command.withDescription(
    "Pull latest remote skill tree into an isolated work/<name>-<id>/ workspace",
  ),
);

function formatPullCleanHuman(rep: PullCleanSkillsReport): string {
  const prefix = rep.check ? "[check] Audited" : rep.dryRun ? "[dry-run] Would pull" : "Pulled";
  const destSummary = rep.intoDir ? ` into ${rep.intoDir}` : "";
  const countsSummary = rep.check
    ? `${rep.upToDateCount} up_to_date, ${rep.outdatedCount} outdated, ${rep.missingCount} missing, ${rep.divergedCount} diverged`
    : `${rep.updatedCount} updated, ${rep.upToDateCount} up_to_date`;
  const lines: string[] = [
    `${prefix} ${rep.totalSkills} skill(s)${destSummary} (${countsSummary}):`,
  ];
  for (const it of rep.items) {
    const reqTag = it.viaRequires ? " (via Requires)" : "";
    const patchTag = it.bakedLocalPatch ? " [baked-patch]" : "";
    const detail =
      it.status === "up_to_date"
        ? `${it.unchangedCount} unchanged`
        : it.status === "diverged"
          ? `disk=${it.diskTree} != manifest=${it.recordedTree ?? "none"}`
          : `+${it.added.length} added, ~${it.updated.length} updated, -${it.removed.length} removed`;
    lines.push(
      `  [${it.status}] ${it.qualifiedName}${reqTag} -> ${it.targetDir} (${detail})${patchTag}`,
    );
  }
  for (const pr of rep.pruned) {
    lines.push(`  [${pr.status}] ${pr.skillName} -> ${pr.targetDir}`);
  }
  if (rep.manifestPath && rep.manifestUpdated) {
    lines.push(`  Updated manifest: ${rep.manifestPath}`);
  }
  if (rep.warnings.length > 0) {
    lines.push(`  Warnings:\n${rep.warnings.map((w) => `    - ${w}`).join("\n")}`);
  }
  return lines.join("\n");
}

const pullCmd = Command.make(
  "pull",
  {
    targets: Argument.String("args").pipe(Argument.atLeast(0)),
    into: Flag.String("into").pipe(
      Flag.optional,
      Flag.withDescription(
        "Parent directory for clean downstream projection (<into>/<slug>/; implies --clean)",
      ),
    ),
    manifest: Flag.String("manifest").pipe(
      Flag.optional,
      Flag.withDescription(
        "Path to declarative downstream projection manifest (.ntn-pull.json; auto-discovered in cwd or Git root when omitted)",
      ),
    ),
    save: Flag.Boolean("save").pipe(
      Flag.withDescription(
        "Persist declared skills and clean tree digests into .ntn-pull.json without touching SKILL.md",
      ),
      Flag.withDefault(false),
    ),
    prune: Flag.Boolean("prune").pipe(
      Flag.withDescription(
        "Retire previously projected directories recorded in .ntn-pull.json state that are no longer declared (leaves unmanaged dirs untouched)",
      ),
      Flag.withDefault(false),
    ),
    check: Flag.Boolean("check").pipe(
      Flag.withDescription(
        "Read-only downstream drift audit (exit 0 when aligned, exit 3 when outdated, missing, diverged, or stale)",
      ),
      Flag.withDefault(false),
    ),
    clean: Flag.Boolean("clean").pipe(
      Flag.withDescription(
        "Export clean synthesized file tree (no .ntn-skill.json, bakes Local Patch by default, removes stale files)",
      ),
      Flag.withDefault(false),
    ),
    bakePatch: Flag.Boolean("bake-patch").pipe(
      Flag.withDescription(
        "Bake active Local Patch rules directly into exported SKILL.md (enabled by default in --clean/--into mode)",
      ),
      Flag.withDefault(false),
    ),
    noBakePatch: Flag.Boolean("no-bake-patch").pipe(
      Flag.withDescription(
        "Preserve raw unpatched SKILL.md body without baking Local Patch rules in --clean/--into mode",
      ),
      Flag.withDefault(false),
    ),
    withRequires: Flag.Boolean("with-requires").pipe(
      Flag.withDescription(
        "Recursively pull active transitive Requires dependencies alongside requested skills (requires --into)",
      ),
      Flag.withDefault(false),
    ),
    force: Flag.Boolean("force").pipe(
      Flag.withDescription(
        "Overwrite uncommitted Git edits or replace mismatched foreign SKILL.md in target directory",
      ),
      Flag.withDefault(false),
    ),
    dryRun: Flag.Boolean("dry-run").pipe(
      Flag.withDescription(
        "Preview clean downstream pull diffs (added/updated/removed) with zero disk writes",
      ),
      Flag.withDefault(false),
    ),
    library: libraryFlag,
    json: jsonFlag,
  },
  (cfg) =>
    Effect.gen(function* () {
      if (cfg.bakePatch && cfg.noBakePatch) {
        return yield* Effect.fail(
          new ConfigError({
            message: "Cannot combine --bake-patch with --no-bake-patch.",
          }),
        );
      }
      const rawIntoOpt = Option.getOrUndefined(cfg.into);
      if (rawIntoOpt !== undefined && rawIntoOpt.trim().length === 0) {
        return yield* Effect.fail(
          new ConfigError({
            message: "'--into' requires a non-empty parent directory path.",
          }),
        );
      }
      const rawManifestOpt = Option.getOrUndefined(cfg.manifest);
      if (rawManifestOpt !== undefined && rawManifestOpt.trim().length === 0) {
        return yield* Effect.fail(
          new ConfigError({
            message: "'--manifest' requires a non-empty file or directory path.",
          }),
        );
      }
      const intoDir = rawIntoOpt?.trim();
      const manifestOpt = rawManifestOpt?.trim();
      const lib = Option.getOrUndefined(cfg.library);
      if (cfg.clean && !intoDir && (manifestOpt || cfg.save || cfg.prune)) {
        return yield* Effect.fail(
          new ConfigError({
            message:
              "'--manifest', '--save', and '--prune' cannot be combined with single-leaf '<dir> --clean'.",
          }),
        );
      }
      const discoveredManifest =
        !intoDir && !cfg.clean && !manifestOpt
          ? yield* Effect.tryPromise({
              try: () => discoverPullManifestPath(process.cwd()),
              catch: () => null,
            }).pipe(Effect.catch(() => Effect.succeed(null)))
          : null;
      const isManifestOrContainerMode =
        Boolean(intoDir) ||
        Boolean(manifestOpt) ||
        cfg.save ||
        cfg.prune ||
        (!cfg.clean && cfg.check) ||
        (!cfg.clean && cfg.targets.length === 0) ||
        Boolean(discoveredManifest);
      const isCleanMode = isManifestOrContainerMode || cfg.clean;

      if (!isCleanMode) {
        if (cfg.bakePatch || cfg.noBakePatch || cfg.withRequires || cfg.force || cfg.dryRun) {
          return yield* Effect.fail(
            new ConfigError({
              message:
                "'--bake-patch', '--no-bake-patch', '--with-requires', '--force', and '--dry-run' require '--clean' or '--into <parent-dir>'.",
            }),
          );
        }
        if (cfg.targets.length > 2) {
          return yield* Effect.fail(
            new ConfigError({
              message:
                "Pulling multiple skills requires '--into <parent-dir>' (e.g. 'ntn-skills pull skill-a skill-b --into <parent-dir>').",
            }),
          );
        }
        const skillName = cfg.targets[0]!.trim();
        const targetDir = cfg.targets[1]?.trim();
        if (splitMulti([skillName]).length > 1) {
          return yield* Effect.fail(
            new ConfigError({
              message:
                "Pulling multiple skills requires '--into <parent-dir>' (e.g. 'ntn-skills pull skill-a skill-b --into <parent-dir>').",
            }),
          );
        }
        const res = yield* editOrPullSkillCommand({
          name: skillName,
          ...(targetDir ? { targetDir } : {}),
          ...(lib ? { libraryId: lib } : {}),
        });
        yield* printOut(cfg.json, res, res.workdir);
        return;
      }

      if (isManifestOrContainerMode) {
        const names = splitMulti(cfg.targets);
        const explicitBakePatch = cfg.bakePatch || cfg.noBakePatch;
        const rep = yield* pullCleanSkillsCommand({
          names,
          ...(intoDir ? { intoDir } : {}),
          ...(manifestOpt ? { manifestPath: manifestOpt } : {}),
          ...(discoveredManifest && !manifestOpt && !intoDir
            ? { useDiscoveredManifest: true }
            : {}),
          save: cfg.save,
          prune: cfg.prune,
          check: cfg.check,
          includeRequires: cfg.withRequires,
          bakePatch: !cfg.noBakePatch,
          explicitBakePatch,
          force: cfg.force,
          dryRun: cfg.dryRun,
          ...(lib ? { libraryId: lib } : {}),
        });
        if (rep.recommendedExitCode !== 0) {
          process.exitCode = rep.recommendedExitCode;
        }
        yield* printOut(
          cfg.json,
          { ok: rep.recommendedExitCode === 0, ...rep },
          formatPullCleanHuman(rep),
        );
        return;
      }

      if (cfg.targets.length === 0) {
        return yield* Effect.fail(
          new ConfigError({
            message: "Specify a skill <name> [and <dir>] for 'ntn-skills pull --clean'.",
          }),
        );
      }
      if (cfg.targets.length > 2) {
        return yield* Effect.fail(
          new ConfigError({
            message:
              "Pulling multiple skills requires '--into <parent-dir>' (e.g. 'ntn-skills pull skill-a skill-b --into <parent-dir>').",
          }),
        );
      }
      const skillName = cfg.targets[0]!.trim();
      const targetDir = cfg.targets[1]?.trim();
      if (splitMulti([skillName]).length > 1) {
        return yield* Effect.fail(
          new ConfigError({
            message:
              "Pulling multiple skills requires '--into <parent-dir>' (e.g. 'ntn-skills pull skill-a skill-b --into <parent-dir>').",
          }),
        );
      }
      const rep = yield* pullCleanSkillsCommand({
        names: [skillName],
        ...(targetDir ? { targetDir } : {}),
        check: cfg.check,
        includeRequires: cfg.withRequires,
        bakePatch: !cfg.noBakePatch,
        explicitBakePatch: cfg.bakePatch || cfg.noBakePatch,
        force: cfg.force,
        dryRun: cfg.dryRun,
        ...(lib ? { libraryId: lib } : {}),
      });
      if (rep.recommendedExitCode !== 0) {
        process.exitCode = rep.recommendedExitCode;
      }
      const singleItem = rep.items[0]!;
      const res = {
        ok: rep.recommendedExitCode === 0,
        workdir: singleItem.targetDir,
        removedStaleFiles: singleItem.removedStaleFiles,
        ...rep,
      };
      yield* printOut(
        cfg.json,
        res,
        rep.dryRun || rep.check ? formatPullCleanHuman(rep) : singleItem.targetDir,
      );
    }),
).pipe(
  Command.withDescription(
    "Project clean downstream skill tree(s) (--into <parent-dir>, .ntn-pull.json manifest, or <dir> --clean) or pull an isolated workdir",
  ),
);

// 8. diff
const diffCmd = Command.make(
  "diff",
  {
    workdir: Argument.String("workdir"),
    remote: Flag.Boolean("remote").pipe(Flag.withDefault(false)),
    library: libraryFlag,
    json: jsonFlag,
  },
  (cfg) =>
    Effect.gen(function* () {
      const lib = Option.getOrUndefined(cfg.library);
      const res = yield* diffWorkdirCommand({
        workdir: cfg.workdir,
        remote: cfg.remote,
        ...(lib ? { libraryId: lib } : {}),
      });
      const lines: string[] = [`Workdir: ${res.workdir} (skill: ${res.skillName})`];
      if (res.descriptionChanged) {
        lines.push(
          `  description: '${res.descriptionChanged.from}' -> '${res.descriptionChanged.to}'`,
        );
      }
      const blockedList = res.blockedFiles ?? [];
      if (res.items.length === 0 && !res.descriptionChanged && blockedList.length === 0) {
        lines.push("  (clean — no local changes)");
      } else {
        for (const it of res.items) {
          lines.push(
            `  [${it.change}] ${it.path} -> ${it.plannedAction}${it.executable ? " (+x)" : ""}`,
          );
        }
        for (const bf of blockedList) {
          lines.push(`  [blocked] ${bf.path} (${bf.reason})`);
        }
      }
      if (res.remoteDrifted !== undefined) {
        lines.push(
          res.remoteDrifted
            ? `  Remote drift detected:\n${(res.remoteDriftDetails ?? []).map((d) => `    - ${d}`).join("\n")}`
            : "  Remote baseline: unchanged",
        );
      }
      yield* printOut(cfg.json, res, lines.join("\n"));
    }),
).pipe(
  Command.withDescription(
    "Show local modifications, planned Notion overlay actions, and optional remote drift",
  ),
);

// 9. push
function buildCustomMainOverlayHint(info: {
  readonly customMainActive?: boolean;
  readonly dryRun?: boolean;
  readonly skillName: string;
  readonly qualifiedName?: string;
  readonly originSourceId?: string | null;
  readonly originSourceName?: string | null;
  readonly ownedRepoDir?: string | null;
}): { readonly hintLine: string | null; readonly nextActions: string[] } {
  if (!info.customMainActive || info.dryRun || !info.originSourceId) {
    return { hintLine: null, nextActions: [] };
  }
  const qName = info.qualifiedName ?? info.skillName;
  if (info.ownedRepoDir) {
    const gradPush = `ntn-skills graduate "${qName}" --to-repo "${info.ownedRepoDir}" --push`;
    const gradPr = `ntn-skills graduate "${qName}" --to-repo "${info.ownedRepoDir}" --pr`;
    const resetCmd = `ntn-skills reset-overlay "${qName}"`;
    return {
      hintLine: `[ntn-skills] Hint: '${qName}' now has Custom Main=true over owned repo '${info.originSourceName ?? "source"}' (${info.ownedRepoDir}). Solidify changes back to Git via '${gradPush}' (or '--pr'), or revert to upstream via '${resetCmd}'.`,
      nextActions: [gradPush, gradPr, resetCmd],
    };
  }
  const migCmd = `ntn-skills migrate "${qName}" --to-repo <repo-dir> --pr`;
  const resetCmd = `ntn-skills reset-overlay "${qName}"`;
  return {
    hintLine: `[ntn-skills] Hint: '${qName}' now has Custom Main=true overlay over upstream '${info.originSourceName ?? info.originSourceId}'. Solidify into a Git repo via 'ntn-skills migrate "${qName}" --to-repo <repo-dir> [--push|--pr]', or revert to upstream via '${resetCmd}'.`,
    nextActions: [migCmd, resetCmd],
  };
}

const pushCmd = Command.make(
  "push",
  {
    dirs: Argument.String("dir").pipe(Argument.atLeast(0)),
    pending: Flag.Boolean("pending").pipe(
      Flag.withDescription("Push all open edit workdirs belonging to the target library"),
      Flag.withDefault(false),
    ),
    exclude: Flag.String("exclude").pipe(
      Flag.withDescription("Workdirs or skill names to exclude (comma-separated or repeatable)"),
      Flag.atLeast(0),
    ),
    to: Flag.String("to").pipe(
      Flag.withDescription(
        "Target existing Notion skill name when directly overwriting from a plain local directory",
      ),
      Flag.optional,
    ),
    overwrite: Flag.Boolean("overwrite").pipe(
      Flag.withDescription(
        "Overwrite an existing Notion skill directly from a plain local directory without .ntn-skill.json (auto-adopts when <dir> is inside a configured export root unless --no-adopt)",
      ),
      Flag.withDefault(false),
    ),
    adopt: Flag.Boolean("adopt").pipe(
      Flag.withDescription(
        "With --overwrite / --to, move <dir> to system Trash after Notion push succeeds so sync rebuilds a managed symlink or sealed :copy (default when <dir> is inside a configured export root)",
      ),
      Flag.withDefault(false),
    ),
    noAdopt: Flag.Boolean("no-adopt").pipe(
      Flag.withDescription(
        "With --overwrite / --to, preserve <dir> untouched even when it lives inside a configured export root",
      ),
      Flag.withDefault(false),
    ),
    forceDescription: Flag.Boolean("force-description").pipe(
      Flag.withDescription(
        "Overwrite Skills.Description even when Custom Description is locked (with --overwrite / --to)",
      ),
      Flag.withDefault(false),
    ),
    dryRun: Flag.Boolean("dry-run").pipe(Flag.withDefault(false)),
    force: Flag.Boolean("force").pipe(Flag.withDefault(false)),
    library: libraryFlag,
    json: jsonFlag,
  },
  (cfg) =>
    Effect.gen(function* () {
      if (cfg.adopt && cfg.noAdopt) {
        return yield* Effect.fail(
          new ConfigError({ message: "Cannot pass both --adopt and --no-adopt." }),
        );
      }
      const toOpt = Option.getOrUndefined(cfg.to)?.trim() || undefined;
      const libOpt = Option.getOrUndefined(cfg.library);
      const excludeList = splitMulti(cfg.exclude);
      const isOverwriteMode = Boolean(cfg.overwrite || toOpt);
      if (!isOverwriteMode && (cfg.adopt || cfg.noAdopt)) {
        return yield* Effect.fail(
          new ConfigError({
            message: "--adopt and --no-adopt require --overwrite or --to <skill-name>.",
          }),
        );
      }
      const adoptOpt: boolean | undefined = cfg.adopt ? true : cfg.noAdopt ? false : undefined;

      if (isOverwriteMode) {
        if (cfg.pending || cfg.dirs.length !== 1) {
          return yield* Effect.fail(
            new ConfigError({
              message:
                "--overwrite / --to accepts exactly one explicit local directory <dir> and cannot be combined with --pending or multiple directories.",
            }),
          );
        }
        if (excludeList.length > 0) {
          return yield* Effect.fail(
            new ConfigError({
              message: "Cannot combine --exclude with --overwrite / --to.",
            }),
          );
        }
        const res = yield* pushOverwriteDirectoryCommand({
          dir: cfg.dirs[0]!,
          ...(toOpt ? { toSkillName: toOpt } : {}),
          ...(adoptOpt !== undefined ? { adopt: adoptOpt } : {}),
          dryRun: cfg.dryRun,
          ...(cfg.forceDescription ? { forceDescription: true } : {}),
          ...(libOpt ? { libraryId: libOpt } : {}),
        });
        const lines: string[] = [];
        const lockSuffix = res.descriptionSkippedLocked
          ? " [Custom Description locked — preserved Notion description]"
          : "";
        if (res.blocked) {
          lines.push(
            `[dry-run] BLOCKED overwrite push for '${res.targetSkillName}' (${res.dir}): sensitive or unsafe file(s) detected:`,
          );
          for (const bf of res.blockedFiles) {
            lines.push(`  - ${bf.path} (${bf.reason})`);
          }
        } else if (res.dryRun) {
          const adoptPreview = res.willAdopt
            ? "willAdopt=true (move colliding dir -> Trash & rebuild managed export)"
            : "source directory preserved";
          lines.push(
            `[dry-run] Overwrite preview for '${res.targetSkillName}' (${res.targetSkillId}) from ${res.dir}: updatedMain=${res.updatedMain}, updatedFiles=${res.updatedFiles}, willSetCustomMain=${res.willSetCustomMain} (${adoptPreview})${lockSuffix}`,
          );
          if (res.descriptionChanged) {
            lines.push(
              `  Description: '${res.descriptionChanged.from}' -> '${res.descriptionChanged.to}'`,
            );
          }
          for (const it of res.items) {
            lines.push(`  [${it.change}] ${it.path} -> ${it.plannedAction}`);
          }
          if (res.items.length === 0 && !res.descriptionChanged) {
            lines.push("  (no differences against remote skill)");
          }
        } else if (res.noChanges) {
          const adoptSuffix = res.adoptedSourceDir
            ? res.exportedAtSourcePath
              ? " [adopted colliding directory -> Trash; restored managed export]"
              : " [adopted directory -> Trash]"
            : " (sourceDirPreserved=true)";
          lines.push(
            `No content differences against '${res.targetSkillName}' (${res.targetSkillId}) from ${res.dir} — nothing written to Notion${adoptSuffix}${lockSuffix}`,
          );
        } else {
          const adoptSuffix = res.adoptedSourceDir
            ? res.exportedAtSourcePath
              ? ", adoptedSourceDir=true, exportedAtSourcePath=true"
              : ", adoptedSourceDir=true"
            : ", sourceDirPreserved=true";
          lines.push(
            `Overwrote '${res.targetSkillName}' (${res.targetSkillId}) from ${res.dir} (files=${res.updatedFiles}, main=${res.updatedMain}, rev=${res.newRevision ?? "none"}${adoptSuffix})${lockSuffix}`,
          );
        }
        if (res.warnings.length > 0) {
          lines.push("Warnings:");
          for (const w of res.warnings) lines.push(`  - ${w}`);
        }
        const overlayHint = buildCustomMainOverlayHint({
          customMainActive: res.customMainActive,
          dryRun: res.dryRun,
          skillName: res.targetSkillName,
          qualifiedName: res.qualifiedName,
          originSourceId: res.originSourceId,
          originSourceName: res.originSourceName,
          ownedRepoDir: res.ownedRepoDir,
        });
        if (!cfg.json && overlayHint.hintLine) {
          yield* Console.error(overlayHint.hintLine);
        }
        yield* printOut(
          cfg.json,
          {
            ok: !res.blocked,
            ...res,
            nextActions: overlayHint.nextActions,
          },
          lines.join("\n"),
        );
        if (res.blocked) {
          process.exitCode = 2;
        }
        return;
      }

      // Single-workdir fast path: preserve 100% backward-compatible single JSON object
      if (!cfg.pending && cfg.dirs.length === 1 && excludeList.length === 0) {
        const res = yield* pushWorkdirCommand({
          workdir: cfg.dirs[0]!,
          dryRun: cfg.dryRun,
          force: cfg.force,
          ...(libOpt ? { libraryId: libOpt } : {}),
        });
        const overlayHint = buildCustomMainOverlayHint({
          customMainActive: res.customMainActive,
          dryRun: res.dryRun,
          skillName: res.skillName,
          qualifiedName: res.qualifiedName,
          originSourceId: res.originSourceId,
          originSourceName: res.originSourceName,
          ownedRepoDir: res.ownedRepoDir,
        });
        if (!cfg.json && overlayHint.hintLine) {
          yield* Console.error(overlayHint.hintLine);
        }
        const humanLines: string[] = [
          res.dryRun
            ? `[dry-run] Skill '${res.skillName}': updatedFiles=${res.updatedFiles}, updatedMain=${res.updatedMain}${res.noChanges ? " (no local changes)" : ""} (workdir retained)`
            : res.noChanges
              ? `No local changes in '${res.skillName}' — nothing pushed to Notion (workdirCleaned=${res.workdirCleaned})`
              : `Pushed '${res.skillName}' (files=${res.updatedFiles}, main=${res.updatedMain}, rev=${res.newRevision ?? "none"}, workdirCleaned=${res.workdirCleaned})`,
        ];
        if (res.warnings && res.warnings.length > 0) {
          humanLines.push("Warnings:");
          for (const w of res.warnings) humanLines.push(`  - ${w}`);
        }
        yield* printOut(
          cfg.json,
          {
            ok: true,
            ...res,
            pushed: [res],
            skipped: [],
            failed: [],
            synced: Boolean(!res.dryRun && !res.noChanges),
            warnings: res.warnings ?? [],
            nextActions: overlayHint.nextActions,
          },
          humanLines.join("\n"),
        );
        return;
      }

      const res = yield* pushWorkdirsBatchCommand({
        dirs: cfg.dirs,
        pending: cfg.pending,
        exclude: excludeList,
        dryRun: cfg.dryRun,
        force: cfg.force,
        ...(libOpt ? { libraryId: libOpt } : {}),
      });
      const lines: string[] = [
        res.dryRun
          ? `[dry-run] Batch push preview: pushed=${res.pushed.length}, skipped=${res.skipped.length}, failed=${res.failed.length}`
          : `Batch push complete: pushed=${res.pushed.length}, skipped=${res.skipped.length}, failed=${res.failed.length}, synced=${res.synced}`,
      ];
      for (const item of res.pushed) {
        const noChgTag = item.noChanges ? " [noChanges]" : "";
        lines.push(
          `  [ok] ${item.skillName}${noChgTag}: files=${item.updatedFiles}, main=${item.updatedMain}, rev=${item.newRevision ?? "none"}, cleaned=${item.workdirCleaned}`,
        );
      }
      for (const sk of res.skipped) {
        lines.push(`  [skip] ${sk.skillName ?? sk.workdir}: ${sk.reason}`);
      }
      for (const fl of res.failed) {
        lines.push(`  [fail] ${fl.skillName ?? fl.workdir} (${fl.code}): ${fl.error}`);
      }
      if (res.warnings.length > 0) {
        lines.push("Warnings:");
        for (const w of res.warnings) lines.push(`  - ${w}`);
      }
      const batchHints: string[] = [];
      const batchNextActions: string[] = [];
      for (const item of res.pushed) {
        const h = buildCustomMainOverlayHint({
          customMainActive: item.customMainActive,
          dryRun: res.dryRun,
          skillName: item.skillName,
          qualifiedName: item.qualifiedName,
          originSourceId: item.originSourceId,
          originSourceName: item.originSourceName,
          ownedRepoDir: item.ownedRepoDir,
        });
        if (h.hintLine) batchHints.push(h.hintLine);
        for (const act of h.nextActions) {
          if (!batchNextActions.includes(act)) batchNextActions.push(act);
        }
      }
      if (!cfg.json && batchHints.length > 0) {
        yield* Console.error(batchHints.join("\n"));
      }
      yield* printOut(
        cfg.json,
        { ok: res.failed.length === 0, ...res, nextActions: batchNextActions },
        lines.join("\n"),
      );
      if (res.failed.length > 0) {
        process.exitCode = res.recommendedExitCode;
      }
    }),
).pipe(
  Command.withDescription(
    "Push one or more edit workdirs (--pending supported), or directly overwrite an existing Notion skill from a plain directory (--overwrite / --to)",
  ),
);

// 10. abort & work list|clean
const abortCmd = Command.make(
  "abort",
  {
    targets: Argument.String("workdir").pipe(Argument.atLeast(0)),
    unchanged: Flag.Boolean("unchanged").pipe(
      Flag.withDescription(
        "Only discard clean workspaces without local edits (when no <target...> is passed, scans all open workspaces)",
      ),
      Flag.withDefault(false),
    ),
    dryRun: Flag.Boolean("dry-run").pipe(
      Flag.withDescription("Preview workspaces that would be moved to system Trash"),
      Flag.withDefault(false),
    ),
    library: libraryFlag,
    json: jsonFlag,
  },
  (cfg) =>
    Effect.gen(function* () {
      const lib = Option.getOrUndefined(cfg.library);
      const targetList = splitMulti(cfg.targets);
      const rep = yield* abortWorkdirsBatchCommand({
        targets: targetList,
        unchanged: cfg.unchanged,
        dryRun: cfg.dryRun,
        ...(lib ? { libraryId: lib } : {}),
      });
      if (
        !cfg.unchanged &&
        !cfg.dryRun &&
        targetList.length === 1 &&
        rep.trashedWorkdirs.length === 1
      ) {
        const trashed = rep.trashedWorkdirs[0]!;
        yield* printOut(
          cfg.json,
          {
            ok: true,
            trashed,
            ...rep,
          },
          `Moved workdir to system trash: ${trashed}`,
        );
        return;
      }
      const lines: string[] = [
        rep.dryRun
          ? `[dry-run] Abort preview: wouldTrash=${rep.trashedWorkdirs.length}, skippedDirty=${rep.skippedDirty.length}`
          : `Aborted ${rep.trashedWorkdirs.length} workspace(s) -> Trash${rep.skippedDirty.length > 0 ? ` (retained ${rep.skippedDirty.length} dirty workspace(s))` : ""}:`,
        ...rep.items.map((it) =>
          it.action === "skipped_dirty"
            ? `  [keep-dirty] ${it.workdir} (${it.skillName}, ${it.changedFilesCount} unpushed change(s))`
            : `  [${rep.dryRun ? "plan" : "trashed"}] ${it.workdir} (${it.skillName})`,
        ),
      ];
      yield* printOut(
        cfg.json,
        {
          ok: true,
          ...(rep.trashedWorkdirs.length === 1 ? { trashed: rep.trashedWorkdirs[0] } : {}),
          ...rep,
        },
        lines.join("\n"),
      );
    }),
).pipe(
  Command.withDescription(
    "Discard one or more edit workspaces (by path or [<source>/]<skill>, or --unchanged) by moving them to system Trash",
  ),
);

const workListCmd = Command.make(
  "list",
  {
    library: libraryFlag,
    json: jsonFlag,
  },
  (cfg) =>
    Effect.gen(function* () {
      const lib = Option.getOrUndefined(cfg.library);
      const items = yield* listWorkdirsCommand(lib ? { libraryId: lib } : undefined);
      yield* printOut(
        cfg.json,
        items,
        items.length === 0
          ? "No active edit workdirs."
          : items
              .map((i) => `${i.workdir} (${i.meta.skillName}, created ${i.meta.createdAt})`)
              .join("\n"),
      );
    }),
);

const workCleanCmd = Command.make(
  "clean",
  {
    days: Flag.Int("days").pipe(Flag.withDefault(7)),
    forceDirty: Flag.Boolean("force-dirty").pipe(
      Flag.withDescription(
        "Also move expired workspaces with unpushed local modifications to system Trash (skipped by default)",
      ),
      Flag.withDefault(false),
    ),
    dryRun: Flag.Boolean("dry-run").pipe(
      Flag.withDescription("Preview expired workspaces that would be cleaned or retained"),
      Flag.withDefault(false),
    ),
    library: libraryFlag,
    json: jsonFlag,
  },
  (cfg) =>
    Effect.gen(function* () {
      const lib = Option.getOrUndefined(cfg.library);
      const rep = yield* cleanWorkdirsWithReportCommand({
        olderThanDays: cfg.days,
        forceDirty: cfg.forceDirty,
        dryRun: cfg.dryRun,
        ...(lib ? { libraryId: lib } : {}),
      });
      if (!cfg.json && rep.warnings.length > 0) {
        yield* Console.error(rep.warnings.map((w) => `[ntn-skills] Warning: ${w}`).join("\n"));
      }
      const prefix = rep.dryRun ? "[dry-run] Would clean" : "Cleaned";
      const dirtySuffix =
        rep.skippedDirty.length > 0
          ? ` (retained ${rep.skippedDirty.length} dirty workspace(s) with unpushed edits; pass --force-dirty to clean)`
          : "";
      yield* printOut(
        cfg.json,
        { ok: true, ...rep },
        `${prefix} ${rep.cleaned.length} orphan workdir(s) older than ${cfg.days} day(s)${dirtySuffix}.`,
      );
    }),
);

const workCmd = Command.make("work", { json: jsonFlag }).pipe(
  Command.withDescription("Inspect or clean isolated edit workspaces"),
  Command.withSubcommands([workListCmd, workCleanCmd]),
);

// 11. new
const newCmd = Command.make(
  "new",
  {
    dirs: Argument.String("dir").pipe(Argument.atLeast(0)),
    pending: Flag.Boolean("pending").pipe(
      Flag.withDescription(
        "Discover unmanaged local skill directories inside configured export roots (requires explicit visibility flag)",
      ),
      Flag.withDefault(false),
    ),
    exclude: Flag.String("exclude").pipe(
      Flag.withDescription("Skill or directory names to exclude (comma-separated or repeatable)"),
      Flag.atLeast(0),
    ),
    includeSymlinks: Flag.Boolean("include-symlinks").pipe(
      Flag.withDescription("Include external non-managed symlinks when scanning with --pending"),
      Flag.withDefault(false),
    ),
    name: Flag.String("name").pipe(Flag.optional),
    profiles: Flag.String("profiles").pipe(Flag.atLeast(0)),
    scenes: Flag.String("scenes").pipe(Flag.atLeast(0)),
    visibility: Flag.Literals("visibility", ["always", "discoverable", "manual"]).pipe(
      Flag.withDescription(
        "Visibility tier (default: discoverable, or manual when SKILL.md sets disable-model-invocation: true)",
      ),
      Flag.optional,
    ),
    always: Flag.Boolean("always").pipe(
      Flag.withDescription("Shorthand for --visibility always"),
      Flag.withDefault(false),
    ),
    discoverable: Flag.Boolean("discoverable").pipe(
      Flag.withDescription("Shorthand for --visibility discoverable"),
      Flag.withDefault(false),
    ),
    manual: Flag.Boolean("manual").pipe(
      Flag.withDescription("Shorthand for --visibility manual"),
      Flag.withDefault(false),
    ),
    default: Flag.Boolean("default").pipe(
      Flag.withDescription("Alias for --always"),
      Flag.withDefault(false),
    ),
    draft: Flag.Boolean("draft").pipe(
      Flag.withDescription("Create skill with incubating lifecycle Status='draft'"),
      Flag.withDefault(false),
    ),
    adopt: Flag.Boolean("adopt").pipe(
      Flag.withDefault(false),
      Flag.withDescription(
        "Move local source directory to OS Trash after Notion upload succeeds (automatic when <dir> is inside a configured export root like ~/.agents/skills/<name>)",
      ),
    ),
    noAdopt: Flag.Boolean("no-adopt").pipe(
      Flag.withDefault(false),
      Flag.withDescription(
        "Keep local source directory untouched even when <dir> is inside a configured export root",
      ),
    ),
    dryRun: Flag.Boolean("dry-run").pipe(
      Flag.withDescription(
        "Validate candidate directories, check sensitive files & remote conflicts, and preview adopt/export without writing",
      ),
      Flag.withDefault(false),
    ),
    library: libraryFlag,
    json: jsonFlag,
  },
  (cfg) =>
    Effect.gen(function* () {
      if (cfg.adopt && cfg.noAdopt) {
        return yield* Effect.fail(
          new ConfigError({ message: "Cannot pass both --adopt and --no-adopt." }),
        );
      }
      const nm = Option.getOrUndefined(cfg.name);
      const visOpt = Option.getOrUndefined(cfg.visibility);
      const lib = Option.getOrUndefined(cfg.library);
      const excludeList = splitMulti(cfg.exclude);
      const chosenVis = new Set<SkillVisibility>();
      if (visOpt) chosenVis.add(visOpt);
      if (cfg.always || cfg.default) chosenVis.add("always");
      if (cfg.discoverable) chosenVis.add("discoverable");
      if (cfg.manual) chosenVis.add("manual");
      if (chosenVis.size > 1) {
        return yield* Effect.fail(
          new ConfigError({
            message: `Conflicting visibility flags specified (${Array.from(chosenVis).join(", ")}). Pick one.`,
          }),
        );
      }
      const visibility: SkillVisibility | undefined = Array.from(chosenVis)[0];
      const adoptOpt: boolean | undefined = cfg.adopt ? true : cfg.noAdopt ? false : undefined;

      // Single-dir non-pending live path: preserve 100% backward-compatible single JSON object
      if (!cfg.pending && cfg.dirs.length === 1 && !cfg.dryRun && excludeList.length === 0) {
        const res = yield* createNewSkillCommand({
          dir: cfg.dirs[0]!,
          ...(nm ? { name: nm } : {}),
          profiles: splitMulti(cfg.profiles),
          scenes: splitMulti(cfg.scenes),
          ...(visibility ? { visibility } : {}),
          ...(cfg.draft ? { draft: true } : {}),
          ...(adoptOpt !== undefined ? { adopt: adoptOpt } : {}),
          ...(lib ? { libraryId: lib } : {}),
        });
        const adoptNote = res.adoptedSourceDir
          ? res.adoptedFromExportRoot
            ? res.exportedAtSourcePath
              ? " [adopted local directory -> Trash; replaced with managed export]"
              : ` [adopted local directory -> Trash; visibility=${res.visibility} is not exported directly into this export root — run 'ntn-skills set "${res.name}" --always' to keep it exported directly]`
            : " [adopted local directory -> Trash]"
          : "";
        const singleLines: string[] = [
          `Created native skill '${res.name}' (${res.skillId}, visibility=${res.visibility}), uploaded ${res.uploadedFiles} supporting file(s)${adoptNote}.`,
          ...formatNewLandingReceiptLines({
            name: res.name,
            visibility: res.visibility,
            exportPaths: res.exportPaths,
            inSkillCatalog: res.inSkillCatalog,
            byNameDir: res.byNameDir,
            displayDir: res.displayDir,
          }),
        ];
        if (res.warnings && res.warnings.length > 0) {
          singleLines.push("Warnings:");
          for (const w of res.warnings) singleLines.push(`  - ${w}`);
        }
        yield* printOut(
          cfg.json,
          {
            ok: true,
            ...res,
            dryRun: false,
            created: [
              {
                dir: resolveHomePath(cfg.dirs[0]!),
                skillId: res.skillId,
                name: res.name,
                visibility: res.visibility,
                uploadedFiles: res.uploadedFiles,
                adoptedSourceDir: res.adoptedSourceDir,
                adoptedFromExportRoot: res.adoptedFromExportRoot,
                exportedAtSourcePath: res.exportedAtSourcePath,
                materializedPath: res.materializedPath,
                displayDir: res.displayDir,
                byNameDir: res.byNameDir,
                exportPaths: res.exportPaths,
                inSkillCatalog: res.inSkillCatalog,
              },
            ],
            skipped: [],
            skippedExternal: [],
            failed: [],
            synced: true,
            warnings: res.warnings ?? [],
          },
          singleLines.join("\n"),
        );
        return;
      }

      const res = yield* createNewSkillsBatchCommand({
        dirs: cfg.dirs,
        pending: cfg.pending,
        exclude: excludeList,
        includeSymlinks: cfg.includeSymlinks,
        ...(nm ? { name: nm } : {}),
        profiles: splitMulti(cfg.profiles),
        scenes: splitMulti(cfg.scenes),
        ...(visibility ? { visibility } : {}),
        ...(cfg.draft ? { draft: true } : {}),
        ...(adoptOpt !== undefined ? { adopt: adoptOpt } : {}),
        dryRun: cfg.dryRun,
        ...(lib ? { libraryId: lib } : {}),
      });

      const skippedExtCount = res.skippedExternal?.length ?? 0;
      const lines: string[] = [
        res.dryRun
          ? `[dry-run] New skill preview: ready=${res.created.length}, skipped=${res.skipped.length}${skippedExtCount > 0 ? ` (external/ignored=${skippedExtCount})` : ""}, blocked/failed=${res.failed.length} (no Notion or local changes)`
          : `Batch new complete: created=${res.created.length}, skipped=${res.skipped.length}${skippedExtCount > 0 ? ` (external/ignored=${skippedExtCount})` : ""}, failed=${res.failed.length}, synced=${res.synced}`,
      ];
      for (const item of res.created) {
        const adoptSummary = res.dryRun
          ? item.willAdopt
            ? `, willAdopt=true, willExportAtSourcePath=${item.willExportAtSourcePath}`
            : ", willAdopt=false"
          : item.adoptedSourceDir
            ? `, adopted=true, exportedAtSourcePath=${item.exportedAtSourcePath}`
            : "";
        lines.push(
          `  [${res.dryRun ? "plan" : "ok"}] ${item.name} (${item.visibility}, files=${item.fileCount}, bytes=${item.totalBytes}${adoptSummary}) <- ${item.dir}`,
        );
        if (!res.dryRun) {
          const expSummary =
            item.exportPaths && item.exportPaths.length > 0 ? item.exportPaths.join(",") : "none";
          const catSummary = item.inSkillCatalog ? "indexed" : "no";
          const byNameSummary = item.byNameDir ?? item.displayDir ?? "lazy";
          lines.push(
            `       landing: export=${expSummary}, skill-catalog=${catSummary}, by-name=${byNameSummary}`,
          );
        }
      }
      for (const sk of res.skipped) {
        const tgt = sk.target ? ` -> ${sk.target}` : "";
        lines.push(`  [skip] ${sk.name} (${sk.reason}${tgt}) <- ${sk.dir}`);
      }
      for (const fl of res.failed) {
        const tag = fl.blocked ? "blocked" : fl.conflict ? "conflict" : "fail";
        lines.push(`  [${tag}] ${fl.name ?? fl.dir}: ${fl.error}`);
      }
      if (res.warnings.length > 0) {
        lines.push("Warnings:");
        for (const w of res.warnings) lines.push(`  - ${w}`);
      }
      yield* printOut(cfg.json, { ok: res.failed.length === 0, ...res }, lines.join("\n"));
      if (res.failed.length > 0) {
        process.exitCode = res.recommendedExitCode;
      }
    }),
).pipe(
  Command.withDescription(
    "Create one or more brand-new native skills in Notion from local directories (supports --pending and --dry-run)",
  ),
);

// 12. set
const setCmd = Command.make(
  "set",
  {
    names: Argument.String("name").pipe(Argument.atLeast(0)),
    source: Flag.String("source").pipe(
      Flag.optional,
      Flag.withDescription("Batch-select all skills belonging to this upstream Git Source"),
    ),
    visibility: Flag.Literals("visibility", ["always", "discoverable", "manual"]).pipe(
      Flag.withDescription("Set Visibility tier (always | discoverable | manual)"),
      Flag.optional,
    ),
    always: Flag.Boolean("always").pipe(
      Flag.withDescription("Shorthand for --visibility always"),
      Flag.withDefault(false),
    ),
    discoverable: Flag.Boolean("discoverable").pipe(
      Flag.withDescription("Shorthand for --visibility discoverable"),
      Flag.withDefault(false),
    ),
    manual: Flag.Boolean("manual").pipe(
      Flag.withDescription("Shorthand for --visibility manual"),
      Flag.withDefault(false),
    ),
    default: Flag.Boolean("default").pipe(
      Flag.withDescription("Alias for --visibility always"),
      Flag.withDefault(false),
    ),
    noDefault: Flag.Boolean("no-default").pipe(
      Flag.withDescription("Alias for --visibility discoverable"),
      Flag.withDefault(false),
    ),
    enable: Flag.Boolean("enable").pipe(Flag.withDefault(false)),
    disable: Flag.Boolean("disable").pipe(Flag.withDefault(false)),
    draft: Flag.Boolean("draft").pipe(
      Flag.withDescription("Set lifecycle Status='draft'"),
      Flag.withDefault(false),
    ),
    active: Flag.Boolean("active").pipe(
      Flag.withDescription("Set lifecycle Status='active'"),
      Flag.withDefault(false),
    ),
    setProfiles: Flag.String("set-profiles").pipe(
      Flag.withDescription(
        "Replace Profiles list (comma-separated or repeatable; pass '' to clear)",
      ),
      Flag.atLeast(0),
    ),
    addProfile: Flag.String("add-profile").pipe(Flag.atLeast(0)),
    rmProfile: Flag.String("rm-profile").pipe(Flag.atLeast(0)),
    setScenes: Flag.String("set-scenes").pipe(
      Flag.withDescription("Replace Scenes list (comma-separated or repeatable; pass '' to clear)"),
      Flag.atLeast(0),
    ),
    clearScenes: Flag.Boolean("clear-scenes").pipe(
      Flag.withDescription("Clear all Scenes on target skill(s)"),
      Flag.withDefault(false),
    ),
    addScene: Flag.String("add-scene").pipe(Flag.atLeast(0)),
    rmScene: Flag.String("rm-scene").pipe(Flag.atLeast(0)),
    require: Flag.String("require").pipe(Flag.atLeast(0)),
    addRequire: Flag.String("add-require").pipe(
      Flag.withDescription("Append Requires dependency skill(s) without replacing existing ones"),
      Flag.atLeast(0),
    ),
    rmRequire: Flag.String("rm-require").pipe(
      Flag.withDescription("Remove Requires dependency skill(s)"),
      Flag.atLeast(0),
    ),
    addAlias: Flag.String("add-alias").pipe(
      Flag.withDescription("Register deprecated lineage @alias slug(s) in Local Patch"),
      Flag.atLeast(0),
    ),
    rmAlias: Flag.String("rm-alias").pipe(
      Flag.withDescription("Remove @alias slug(s) from Local Patch"),
      Flag.atLeast(0),
    ),
    description: Flag.String("description").pipe(
      Flag.withDescription("Set authoritative Description and lock Custom Description=true"),
      Flag.optional,
    ),
    resetDescription: Flag.Boolean("reset-description").pipe(
      Flag.withDescription("Unlock Custom Description=false and restore upstream description"),
      Flag.withDefault(false),
    ),
    patch: Flag.String("patch").pipe(
      Flag.withDescription(
        "Set Local Patch materialization rules (@alias, @replace, @replace-all, @prepend, @append)",
      ),
      Flag.optional,
    ),
    clearPatch: Flag.Boolean("clear-patch").pipe(
      Flag.withDescription("Clear Local Patch rules"),
      Flag.withDefault(false),
    ),
    dryRun: Flag.Boolean("dry-run").pipe(
      Flag.withDescription("Preview planned updates and no-op pruning without mutating Notion"),
      Flag.withDefault(false),
    ),
    force: Flag.Boolean("force").pipe(
      Flag.withDescription("Override active reverse-reference check on --disable"),
      Flag.withDefault(false),
    ),
    allowEmptyRouting: Flag.Boolean("allow-empty-routing").pipe(
      Flag.withDescription("Allow empty Profiles/Scenes under routing_hygiene='strict'"),
      Flag.withDefault(false),
    ),
    library: libraryFlag,
    json: jsonFlag,
  },
  (cfg) =>
    Effect.gen(function* () {
      if (cfg.enable && cfg.disable) {
        return yield* Effect.fail(
          new ConfigError({ message: "Cannot pass both --enable and --disable." }),
        );
      }
      if (cfg.draft && cfg.active) {
        return yield* Effect.fail(
          new ConfigError({ message: "Cannot pass both --draft and --active." }),
        );
      }
      const lib = Option.getOrUndefined(cfg.library);
      const visOpt = Option.getOrUndefined(cfg.visibility);
      const enable = cfg.enable ? true : cfg.disable ? false : undefined;
      const status: "active" | "draft" | undefined = cfg.draft
        ? "draft"
        : cfg.active
          ? "active"
          : undefined;
      const visibility: SkillVisibility | undefined =
        visOpt ??
        (cfg.always || cfg.default
          ? "always"
          : cfg.discoverable || cfg.noDefault
            ? "discoverable"
            : cfg.manual
              ? "manual"
              : undefined);
      const srcOpt = Option.getOrUndefined(cfg.source);
      const descOpt = Option.getOrUndefined(cfg.description);
      const patchOpt = Option.getOrUndefined(cfg.patch);
      const nameList = splitMulti(cfg.names);
      const reqs = splitMulti(cfg.require);
      const res = yield* setSkillMetaCommand({
        names: nameList,
        ...(srcOpt ? { sourceQuery: srcOpt } : {}),
        ...(enable !== undefined ? { enable } : {}),
        ...(status !== undefined ? { status } : {}),
        ...(visibility !== undefined ? { visibility } : {}),
        ...(cfg.setProfiles.length > 0 ? { setProfiles: splitMulti(cfg.setProfiles) } : {}),
        addProfiles: splitMulti(cfg.addProfile),
        rmProfiles: splitMulti(cfg.rmProfile),
        ...(cfg.setScenes.length > 0 ? { setScenes: splitMulti(cfg.setScenes) } : {}),
        ...(cfg.clearScenes ? { clearScenes: true } : {}),
        addScenes: splitMulti(cfg.addScene),
        rmScenes: splitMulti(cfg.rmScene),
        ...(cfg.require.length > 0 ? { requireNames: reqs } : {}),
        ...(cfg.addRequire.length > 0 ? { addRequireNames: splitMulti(cfg.addRequire) } : {}),
        ...(cfg.rmRequire.length > 0 ? { rmRequireNames: splitMulti(cfg.rmRequire) } : {}),
        ...(cfg.addAlias.length > 0 ? { addAliases: splitMulti(cfg.addAlias) } : {}),
        ...(cfg.rmAlias.length > 0 ? { rmAliases: splitMulti(cfg.rmAlias) } : {}),
        ...(descOpt !== undefined ? { description: descOpt } : {}),
        ...(cfg.resetDescription ? { resetDescription: true } : {}),
        ...(patchOpt !== undefined ? { localPatch: patchOpt } : {}),
        ...(cfg.clearPatch ? { clearPatch: true } : {}),
        ...(cfg.dryRun ? { dryRun: true } : {}),
        ...(cfg.force ? { force: true } : {}),
        ...(cfg.allowEmptyRouting ? { allowEmptyRouting: true } : {}),
        ...(lib ? { libraryId: lib } : {}),
      });
      const warnSuffix =
        res.warnings && res.warnings.length > 0
          ? `\nWarnings:\n${res.warnings.map((w) => `  - ${w}`).join("\n")}`
          : "";
      const unchangedNote = (res.unchanged ?? 0) > 0 ? ` (unchanged=${res.unchanged})` : "";
      const prefix = res.dryRun ? "[dry-run] Would update" : "Updated";
      yield* printOut(
        cfg.json,
        res,
        `${prefix} metadata for ${res.updatedSkills.length} skill(s)${unchangedNote}: ${res.updatedSkills.join(", ") || "(none)"}${warnSuffix}`,
      );
    }),
).pipe(
  Command.withDescription(
    "Declaratively update Visibility, Enabled, Profiles, Scenes, Requires, Custom Description, or Local Patch",
  ),
);

// 13. attach, detach & migrate (graduate)
const attachCmd = Command.make(
  "attach",
  {
    names: Argument.String("name").pipe(Argument.atLeast(0)),
    source: Flag.String("source").pipe(
      Flag.withDescription("Target upstream Git Source name or Notion page UUID"),
    ),
    path: Flag.String("path").pipe(
      Flag.optional,
      Flag.withDescription(
        "Skill directory path relative to Git repo root (single skill only); omit to auto-discover by name",
      ),
    ),
    allMatching: Flag.Boolean("all-matching").pipe(
      Flag.withDescription(
        "Claim and attach all unattached Notion-native drafts whose names match skills in --source",
      ),
      Flag.withDefault(false),
    ),
    clearPatches: Flag.Boolean("clear-patches").pipe(
      Flag.withDescription(
        "Clear Notion Files overlays, Local Patch, and Custom Description after attaching",
      ),
      Flag.withDefault(false),
    ),
    rmFromRepo: Flag.String("rm-from-repo").pipe(
      Flag.optional,
      Flag.withDescription(
        "Remove the skill's clean Git-tracked old subdirectory from this local checkout AFTER Notion Origin rebinds to --source",
      ),
    ),
    push: Flag.Boolean("push").pipe(
      Flag.withDescription(
        "Commit & push directory removal in --rm-from-repo and update old Source commit",
      ),
      Flag.withDefault(false),
    ),
    message: Flag.String("message").pipe(
      Flag.optional,
      Flag.withDescription("Custom Git commit message when --push is used with --rm-from-repo"),
    ),
    dryRun: Flag.Boolean("dry-run").pipe(Flag.withDefault(false)),
    library: libraryFlag,
    json: jsonFlag,
  },
  (cfg) =>
    Effect.gen(function* () {
      const sp = Option.getOrUndefined(cfg.path);
      const rmRepo = Option.getOrUndefined(cfg.rmFromRepo);
      const msg = Option.getOrUndefined(cfg.message);
      const lib = Option.getOrUndefined(cfg.library);
      const nameList = splitMulti(cfg.names);
      const batchRes = yield* attachSkillsBatchCommand({
        names: nameList,
        sourceQuery: cfg.source,
        ...(sp ? { sourcePath: sp } : {}),
        allMatching: cfg.allMatching,
        clearPatches: cfg.clearPatches,
        ...(rmRepo ? { rmFromRepoDir: rmRepo } : {}),
        push: cfg.push,
        ...(msg ? { commitMessage: msg } : {}),
        dryRun: cfg.dryRun,
        ...(lib ? { libraryId: lib } : {}),
      });
      if (
        !cfg.allMatching &&
        !cfg.clearPatches &&
        !rmRepo &&
        !cfg.push &&
        !cfg.dryRun &&
        nameList.length === 1 &&
        batchRes.attached.length === 1
      ) {
        const single = batchRes.attached[0]!;
        yield* printOut(
          cfg.json,
          single,
          `Attached '${single.skillName}' (${single.skillId}) -> ${single.sourceName}:${single.sourcePath} @ ${single.commitSha.slice(0, 12)} (archivedFiles=${single.archivedFiles}, remainingOverrides=${single.remainingOverrides}, customMain=${single.customMain}).`,
        );
        return;
      }
      const isDry = Boolean(batchRes.dryRun);
      const lines =
        batchRes.attached.length === 0
          ? [`No matching skills to attach for source '${batchRes.sourceName}'.`]
          : [
              isDry
                ? `[dry-run] Attach preview (${batchRes.attached.length} skill(s)) -> ${batchRes.sourceName} @ ${batchRes.commitSha.slice(0, 12)}:`
                : `Attached ${batchRes.attached.length} skill(s) -> ${batchRes.sourceName} @ ${batchRes.commitSha.slice(0, 12)}${batchRes.pushedOldRepoCommit ? ` (cleaned old repo @ ${batchRes.pushedOldRepoCommit.slice(0, 12)})` : ""}:`,
              ...batchRes.attached.map(
                (r) =>
                  `  [${isDry ? "plan" : "ok"}] ${r.skillName} -> ${r.sourcePath} (archivedFiles=${r.archivedFiles}, remainingOverrides=${r.remainingOverrides}, customMain=${r.customMain}${r.removedOldRepoDir ? `, oldDir->Trash=${r.removedOldRepoDir}` : ""})`,
              ),
            ];
      yield* printOut(cfg.json, batchRes, lines.join("\n"));
    }),
).pipe(
  Command.withDescription(
    "Promote/bind one or more Notion skills (--all-matching supported) onto an upstream Git Source without breaking Skill IDs",
  ),
);

const detachCmd = Command.make(
  "detach",
  {
    names: Argument.String("name").pipe(Argument.atLeast(1)),
    noBakePatch: Flag.Boolean("no-bake-patch").pipe(
      Flag.withDescription("Do not bake Local Patch into detached Notion SKILL.md body"),
      Flag.withDefault(false),
    ),
    rmFromRepo: Flag.String("rm-from-repo").pipe(
      Flag.optional,
      Flag.withDescription(
        "Remove the skill's clean Git-tracked old subdirectory from this local checkout after Notion detach succeeds",
      ),
    ),
    push: Flag.Boolean("push").pipe(
      Flag.withDescription(
        "Commit & push directory removal in --rm-from-repo and update Source commit",
      ),
      Flag.withDefault(false),
    ),
    message: Flag.String("message").pipe(
      Flag.optional,
      Flag.withDescription("Custom Git commit message when --push is used"),
    ),
    dryRun: Flag.Boolean("dry-run").pipe(Flag.withDefault(false)),
    library: libraryFlag,
    json: jsonFlag,
  },
  (cfg) =>
    Effect.gen(function* () {
      const lib = Option.getOrUndefined(cfg.library);
      const rmRepo = Option.getOrUndefined(cfg.rmFromRepo);
      const msg = Option.getOrUndefined(cfg.message);
      const nameList = splitMulti(cfg.names);
      if (nameList.length === 1 && !cfg.noBakePatch && !rmRepo && !cfg.push && !cfg.dryRun) {
        const res = yield* detachSkillsBatchCommand({
          names: nameList,
          bakePatch: true,
          ...(lib ? { libraryId: lib } : {}),
        });
        const one = res.detached[0]!;
        const compat = {
          skillName: one.skillName,
          persistedSupportingFiles: one.persistedSupportingFiles,
        };
        yield* printOut(
          cfg.json,
          compat,
          `Detached '${one.skillName}' from upstream into a pure native skill (${one.persistedSupportingFiles} supporting files persisted).`,
        );
        return;
      }
      const batchRes = yield* detachSkillsBatchCommand({
        names: nameList,
        bakePatch: !cfg.noBakePatch,
        ...(rmRepo ? { rmFromRepoDir: rmRepo } : {}),
        push: cfg.push,
        ...(msg ? { commitMessage: msg } : {}),
        dryRun: cfg.dryRun,
        ...(lib ? { libraryId: lib } : {}),
      });
      const header = batchRes.dryRun
        ? `[dry-run] Detach preview for ${batchRes.detached.length} skill(s):`
        : `Detached ${batchRes.detached.length} skill(s) into pure Notion-native skills${batchRes.pushedOldRepoCommit ? ` (oldRepoCommit=${batchRes.pushedOldRepoCommit.slice(0, 12)})` : ""}:`;
      const rows = batchRes.detached.map(
        (d) =>
          `  [${batchRes.dryRun ? "plan" : "ok"}] ${d.skillName}: files=${d.persistedSupportingFiles}, bakedPatch=${d.bakedLocalPatch}${d.removedRepoDir ? `, repoDir->Trash=${d.removedRepoDir}` : ""}`,
      );
      yield* printOut(cfg.json, batchRes, [header, ...rows].join("\n"));
    }),
).pipe(
  Command.withDescription(
    "Detach one or more upstream Git skills back into pure Notion-native skills (optionally cleaning --rm-from-repo)",
  ),
);

function makeMigrateSubcommand(cmdName: "migrate" | "graduate", desc: string) {
  return Command.make(
    cmdName,
    {
      names: Argument.String("name").pipe(Argument.atLeast(1)),
      toRepo: Flag.String("to-repo").pipe(
        Flag.withDescription("Target local Git repository checkout path (e.g. ~/code/my-skills)"),
      ),
      source: Flag.String("source").pipe(
        Flag.optional,
        Flag.withDescription(
          "Target Notion Source name or ID (auto-matched from --to-repo origin URL or auto-created on --push)",
        ),
      ),
      subdir: Flag.String("subdir").pipe(
        Flag.optional,
        Flag.withDescription(
          "Subdirectory inside --to-repo for new/moved skills (default: 'skills'; roundtrip reuses existing sourcePath unless set)",
        ),
      ),
      fromRepo: Flag.String("from-repo").pipe(
        Flag.optional,
        Flag.withDescription(
          "Old local Git repository checkout to remove old skill directory from AFTER Notion Origin rebinds (for Repo A -> Repo B)",
        ),
      ),
      push: Flag.Boolean("push").pipe(
        Flag.withDescription(
          "Commit & push --to-repo, atomically rebind Notion Origin (clearing baked overlays/patches), and clean --from-repo",
        ),
        Flag.withDefault(false),
      ),
      pr: Flag.Boolean("pr").pipe(
        Flag.withDescription(
          "Push synthesized skill tree from a temporary isolated git worktree to a working branch and open a Pull Request via gh pr create (for protected branches & self-hosted Forgejo/Gitea/GHE repos)",
        ),
        Flag.withDefault(false),
      ),
      branch: Flag.String("branch").pipe(
        Flag.optional,
        Flag.withDescription(
          "Working branch name for --pr (default: feat/ntn-skills-sync-<timestamp>)",
        ),
      ),
      base: Flag.String("base").pipe(
        Flag.optional,
        Flag.withDescription(
          "Target base branch for --pr (defaults to matched Notion Source ref or remote default branch)",
        ),
      ),
      title: Flag.String("title").pipe(
        Flag.optional,
        Flag.withDescription("Pull Request title when --pr is used"),
      ),
      body: Flag.String("body").pipe(
        Flag.optional,
        Flag.withDescription("Pull Request body when --pr is used"),
      ),
      message: Flag.String("message").pipe(
        Flag.optional,
        Flag.withDescription("Custom Git commit message when --push or --pr is used"),
      ),
      noBakePatch: Flag.Boolean("no-bake-patch").pipe(
        Flag.withDescription("Do not bake Local Patch into exported SKILL.md"),
        Flag.withDefault(false),
      ),
      dryRun: Flag.Boolean("dry-run").pipe(Flag.withDefault(false)),
      library: libraryFlag,
      json: jsonFlag,
    },
    (cfg) =>
      Effect.gen(function* () {
        const src = Option.getOrUndefined(cfg.source);
        const sub = Option.getOrUndefined(cfg.subdir);
        const fromRepo = Option.getOrUndefined(cfg.fromRepo);
        const prBranch = Option.getOrUndefined(cfg.branch);
        const prBase = Option.getOrUndefined(cfg.base);
        const prTitle = Option.getOrUndefined(cfg.title);
        const prBody = Option.getOrUndefined(cfg.body);
        const msg = Option.getOrUndefined(cfg.message);
        const lib = Option.getOrUndefined(cfg.library);
        const nameList = splitMulti(cfg.names);
        const res = yield* migrateSkillsCommand({
          names: nameList,
          toRepoDir: cfg.toRepo,
          ...(src ? { sourceQuery: src } : {}),
          ...(sub !== undefined ? { subdir: sub } : {}),
          ...(fromRepo ? { fromRepoDir: fromRepo } : {}),
          push: cfg.push,
          pr: cfg.pr,
          ...(prBranch !== undefined ? { prBranch } : {}),
          ...(prBase !== undefined ? { prBase } : {}),
          ...(prTitle !== undefined ? { prTitle } : {}),
          ...(prBody !== undefined ? { prBody } : {}),
          ...(msg ? { commitMessage: msg } : {}),
          bakePatch: !cfg.noBakePatch,
          dryRun: cfg.dryRun,
          ...(lib ? { libraryId: lib } : {}),
        });
        const lines: string[] = [];
        if (res.dryRun && res.prMode) {
          lines.push(
            `[dry-run] Migrate PR preview -> ${res.toRepoDir} (base=${res.prBase}, branch=${res.prBranch}, source=${res.targetSourceName ?? "auto"}, reboundInNotion=false):`,
          );
        } else if (res.dryRun) {
          lines.push(
            `[dry-run] Migrate preview -> ${res.toRepoDir} (source=${res.targetSourceName ?? "auto"}${res.createdSource ? " [will create]" : ""}, push=${cfg.push}):`,
          );
        } else if (res.prMode) {
          if (res.alreadyUpToDate) {
            lines.push(
              `Already up to date with origin/${res.prBase} in ${res.toRepoDir} — skipped empty branch push and PR creation:`,
            );
          } else {
            lines.push(
              `Opened PR for ${res.items.length} skill(s) -> ${res.prUrl ?? `${res.prBranch} -> ${res.prBase}`} (branch=${res.prBranch} -> base=${res.prBase}, commit=${res.commitSha?.slice(0, 12) ?? "none"}, reboundInNotion=false):`,
            );
          }
        } else if (res.reboundInNotion) {
          lines.push(
            `Migrated ${res.items.length} skill(s) -> ${res.targetSourceName} @ ${res.commitSha?.slice(0, 12) ?? "none"}${res.pushedOldRepoCommit ? ` (cleaned old repo @ ${res.pushedOldRepoCommit.slice(0, 12)})` : ""}:`,
          );
        } else {
          lines.push(
            `Exported ${res.items.length} clean skill tree(s) into ${res.toRepoDir} (commit & push, then run 'ntn-skills attach ${res.items.map((i) => i.skillName).join(" ")} --source "${res.targetSourceName ?? "<source>"}" --clear-patches' or re-run with --push):`,
          );
        }
        for (const it of res.items) {
          lines.push(
            `  [${res.dryRun ? "plan" : "ok"}] ${it.skillName} (${it.transition}) -> ${it.destRelPath} (files=${it.fileCount}, bakedPatch=${it.bakedLocalPatch}${it.removedOldRepoDir ? `, oldDir->Trash=${it.removedOldRepoDir}` : ""})`,
          );
        }
        const prWarnings: string[] = [];
        const nextActions: string[] = [];
        if (!res.dryRun && res.prMode && !res.alreadyUpToDate) {
          const preMergeWarn = `Do NOT run 'ntn-skills reset-overlay' or 'ntn-skills rm' before this PR merges into '${res.prBase}', or active Notion content/overlays will be lost prematurely.`;
          prWarnings.push(preMergeWarn);
          lines.push(`  ! Warning: ${preMergeWarn}`);
          if (!cfg.json) {
            yield* Console.error(`[ntn-skills] Warning: ${preMergeWarn}`);
          }
          const srcLabel = res.targetSourceName ?? "<source>";
          if (res.targetSourceId === null) {
            const repoUrl = res.repoOriginUrl || res.toRepoDir;
            const addSrcCmd = `ntn-skills source add "${repoUrl}"${res.targetSourceName ? ` --name "${res.targetSourceName}"` : ""}${res.prBase ? ` --ref "${res.prBase}"` : ""}`;
            lines.push(
              `  Next (after PR merges into ${res.prBase}, step 1 — register Source): ${addSrcCmd}`,
            );
            nextActions.push(addSrcCmd);
          }
          const roundtripItems = res.items.filter((i) => i.transition === "roundtrip");
          const attachItems = res.items.filter((i) => i.transition !== "roundtrip");
          const hasCrossRepo = attachItems.some((i) => i.transition === "cross_repo");
          const isManualSource = res.targetSourcePolicy === "manual";
          const syncUpCmd =
            isManualSource && res.targetSourceName
              ? `ntn-skills upstream apply "${res.targetSourceName}" --sync`
              : "ntn-skills sync --upstream";
          if (roundtripItems.length > 0) {
            lines.push(
              `  Next (after PR merges into ${res.prBase}): ${syncUpCmd}${isManualSource ? " (or 'ntn-skills sync --upstream --all'; once remote Git matches Notion, Custom Main / baked Local Patch automatically resets)" : " (once remote Git matches Notion, Custom Main / baked Local Patch automatically resets)"}`,
            );
            nextActions.push(syncUpCmd);
          }
          if (attachItems.length > 0) {
            const attachCmdStr = `ntn-skills attach ${attachItems.map((i) => i.skillName).join(" ")} --source "${srcLabel}" --clear-patches${hasCrossRepo ? " --rm-from-repo <old-repo> --push" : ""}`;
            lines.push(
              `  Next (after PR merges into ${res.prBase}): ${attachCmdStr} && ${syncUpCmd}`,
            );
            nextActions.push(attachCmdStr, syncUpCmd);
          }
        }
        yield* printOut(
          cfg.json,
          {
            ok: true,
            ...res,
            ...(prWarnings.length > 0 ? { warnings: prWarnings } : {}),
            ...(nextActions.length > 0 ? { nextActions } : {}),
          },
          lines.join("\n"),
        );
      }),
  ).pipe(Command.withDescription(desc));
}

const migrateCmd = makeMigrateSubcommand(
  "migrate",
  "Graduate Notion drafts into a Git repo, solidify overlays back into their repo, or migrate skills from Repo A to Repo B without breaking IDs",
);
const graduateCmd = makeMigrateSubcommand(
  "graduate",
  "Alias for 'migrate': graduate Notion drafts or hot-patched skills cleanly into a Git repository",
);

// 14. reset-overlay
const resetOverlayCmd = Command.make(
  "reset-overlay",
  {
    name: Argument.String("name"),
    path: Argument.String("path").pipe(Argument.optional),
    library: libraryFlag,
    json: jsonFlag,
  },
  (cfg) =>
    Effect.gen(function* () {
      const p = Option.getOrUndefined(cfg.path);
      const lib = Option.getOrUndefined(cfg.library);
      const res = yield* resetOverlayCommand({
        name: cfg.name,
        ...(p ? { path: p } : {}),
        ...(lib ? { libraryId: lib } : {}),
      });
      yield* printOut(
        cfg.json,
        res,
        `Reset overlay on '${res.skillName}' (resetMain=${res.resetMain}, archivedOverlays=${res.archivedOverlays}).`,
      );
    }),
).pipe(
  Command.withDescription("Revert Custom Main or supporting file overlays back to clean upstream"),
);

// 15. rm
const rmCmd = Command.make(
  "rm",
  {
    names: Argument.String("name").pipe(Argument.atLeast(1)),
    into: Flag.String("into").pipe(
      Flag.withAlias("superseded-by"),
      Flag.optional,
      Flag.withDescription(
        "Merge lineage into active <target> skill (registers @alias on <target>, rewires active Requires, and stamps [Superseded by: <target>])",
      ),
    ),
    rewireRequires: Flag.Boolean("rewire-requires").pipe(
      Flag.withDescription(
        "Rewire active dependents' Requires relations to --into <target> (enabled by default when --into is passed)",
      ),
      Flag.withDefault(false),
    ),
    force: Flag.Boolean("force").pipe(
      Flag.withDescription("Override active 4-plane reverse-reference gate without --into"),
      Flag.withDefault(false),
    ),
    rmFromRepo: Flag.Boolean("rm-from-repo").pipe(
      Flag.withDescription(
        "Also remove skill directory from owned local Git checkout (resolved via config.json local_upstreams or --from-repo)",
      ),
      Flag.withDefault(false),
    ),
    fromRepo: Flag.String("from-repo").pipe(
      Flag.optional,
      Flag.withDescription(
        "Explicit local Git repository checkout matching the skill's Source.repoUrl (implies --rm-from-repo)",
      ),
    ),
    push: Flag.Boolean("push").pipe(
      Flag.withDescription(
        "Commit & push directory removal in owned repo, advance Source Pinned Commit, and move Notion page to Trash",
      ),
      Flag.withDefault(false),
    ),
    message: Flag.String("message").pipe(
      Flag.optional,
      Flag.withDescription("Custom Git commit message when --push is used"),
    ),
    archive: Flag.Boolean("archive").pipe(
      Flag.withDescription(
        "Move the skill page (and supporting Files rows) to Notion Trash instead of keeping an unarchived retired tombstone",
      ),
      Flag.withDefault(false),
    ),
    dryRun: Flag.Boolean("dry-run").pipe(Flag.withDefault(false)),
    library: libraryFlag,
    json: jsonFlag,
  },
  (cfg) =>
    Effect.gen(function* () {
      const lib = Option.getOrUndefined(cfg.library);
      const intoTarget = Option.getOrUndefined(cfg.into);
      const fromRepo = Option.getOrUndefined(cfg.fromRepo);
      const msg = Option.getOrUndefined(cfg.message);
      const nameList = splitMulti(cfg.names);
      const isSimpleSingle =
        nameList.length === 1 &&
        !intoTarget &&
        !cfg.rewireRequires &&
        !cfg.rmFromRepo &&
        !fromRepo &&
        !cfg.push &&
        !cfg.archive &&
        !cfg.dryRun;

      const batchRes = yield* removeSkillsBatchCommand({
        names: nameList,
        ...(intoTarget ? { intoTarget } : {}),
        ...(cfg.rewireRequires ? { rewireRequires: true } : {}),
        ...(cfg.force ? { force: true } : {}),
        rmFromRepo: cfg.rmFromRepo,
        ...(fromRepo ? { fromRepoDir: fromRepo } : {}),
        push: cfg.push,
        ...(msg ? { commitMessage: msg } : {}),
        archive: cfg.archive,
        dryRun: cfg.dryRun,
        ...(lib ? { libraryId: lib } : {}),
      });

      const ownedHintIds = new Set(batchRes.ownedRepoHints.map((h) => h.skillId));
      const thirdPartyRetired = batchRes.items.filter(
        (it) =>
          it.action === "retired" && it.originSourceId !== null && !ownedHintIds.has(it.skillId),
      );
      const nextActions = batchRes.ownedRepoHints.map(
        (h) => `ntn-skills rm "${h.qualifiedName}" --rm-from-repo --push`,
      );

      if (isSimpleSingle) {
        const one = batchRes.items[0]!;
        const hint = batchRes.ownedRepoHints[0];
        const isThirdPartyTombstone = Boolean(one.originSourceId && !hint);
        if (!cfg.json) {
          if (hint) {
            yield* Console.error(
              `[ntn-skills] Hint: '${hint.qualifiedName}' belongs to your owned local upstream repository '${hint.sourceName}' (${hint.localRepoDir}). Run 'ntn-skills rm "${hint.qualifiedName}" --rm-from-repo --push' to delete it from Git and Notion Trash in one step.`,
            );
          } else if (isThirdPartyTombstone) {
            yield* Console.error(
              `[ntn-skills] Note: wrote soft-retired anti-reimport tombstone for third-party upstream skill '${one.qualifiedName}' (source '${one.originSourceName ?? one.originSourceId}'); future upstream syncs will not resurrect it.`,
            );
          }
        }
        const hintText = hint
          ? `\nHint: '${hint.qualifiedName}' belongs to your owned local upstream repository '${hint.sourceName}' (${hint.localRepoDir}). Run 'ntn-skills rm "${hint.qualifiedName}" --rm-from-repo --push' to delete it from Git and Notion Trash in one step.`
          : "";
        const baseLine = isThirdPartyTombstone
          ? `Soft-retired upstream skill '${one.qualifiedName}' (source '${one.originSourceName ?? one.originSourceId}'): wrote anti-reimport tombstone and withdrew local exports (future upstream syncs will not resurrect it).`
          : `Retired skill '${one.qualifiedName}' and withdrew local exports.`;
        yield* printOut(
          cfg.json,
          {
            ok: true,
            removed: one.skillName,
            removedQualified: one.qualifiedName,
            tombstoneProtected: isThirdPartyTombstone,
            ...batchRes,
            ...(hint ? { ownedRepoHint: hint } : {}),
            ...(nextActions.length > 0 ? { nextActions } : {}),
          },
          `${baseLine}${hintText}`,
        );
        return;
      }

      const commitsSummary = Object.values(batchRes.pushedRepoCommits)
        .map((sha) => sha.slice(0, 12))
        .join(", ");
      const header = batchRes.dryRun
        ? `[dry-run] Remove preview for ${batchRes.items.length} skill(s):`
        : `Processed removal for ${batchRes.items.length} skill(s)${commitsSummary ? ` (pushedCommit=${commitsSummary})` : ""}:`;
      const rows = [
        ...batchRes.items.map(
          (it) =>
            `  [${batchRes.dryRun ? "plan" : "ok"}] ${it.qualifiedName}: notion=${it.action}${it.archivedSupportingFiles > 0 ? ` (files->Trash=${it.archivedSupportingFiles})` : ""}${it.removedRepoDir ? `, removedRepoDir=${it.removedRepoDir}` : ""}`,
        ),
        ...(batchRes.supersededInto
          ? [
              `  [lineage] supersededInto=${batchRes.supersededInto}, aliases=[${(batchRes.registeredAliases ?? []).join(", ")}], rewiredRequires=[${(batchRes.rewiredDependents ?? []).join(", ") || "none"}]`,
            ]
          : []),
      ];
      const tombstoneRows =
        !batchRes.dryRun && thirdPartyRetired.length > 0
          ? [
              `  Note: Soft-retired upstream skill(s) (${thirdPartyRetired.map((i) => i.qualifiedName).join(", ")}) keep anti-reimport tombstones in Notion so future upstream syncs will not resurrect them.`,
            ]
          : [];
      const hintRows = batchRes.ownedRepoHints.map(
        (h) =>
          `  Hint: '${h.qualifiedName}' belongs to owned repo '${h.sourceName}' (${h.localRepoDir}); run 'ntn-skills rm "${h.qualifiedName}" --rm-from-repo --push' for bilateral Git + Notion Trash removal.`,
      );
      if (!cfg.json && !batchRes.dryRun) {
        const stderrNotes = [
          ...tombstoneRows.map((r) => `[ntn-skills] ${r.trim()}`),
          ...hintRows.map((r) => `[ntn-skills] ${r.trim()}`),
        ];
        if (stderrNotes.length > 0) {
          yield* Console.error(stderrNotes.join("\n"));
        }
      }
      yield* printOut(
        cfg.json,
        {
          ok: true,
          ...batchRes,
          ...(batchRes.items.length === 1
            ? {
                removed: batchRes.items[0]!.skillName,
                removedQualified: batchRes.items[0]!.qualifiedName,
              }
            : {}),
          ...(nextActions.length > 0 ? { nextActions } : {}),
        },
        [header, ...rows, ...tombstoneRows, ...hintRows].join("\n"),
      );
    }),
).pipe(
  Command.withDescription(
    "Soft-retire skill(s) in Notion, or bilaterally remove from owned Git repo (--rm-from-repo --push) and Notion Trash (--archive)",
  ),
);

// 16. source list | add
const sourceListCmd = Command.make(
  "list",
  {
    library: libraryFlag,
    json: jsonFlag,
  },
  (cfg) =>
    Effect.gen(function* () {
      const lib = Option.getOrUndefined(cfg.library);
      const sources = yield* listSourcesCommand(lib ? { libraryId: lib } : undefined);
      yield* printOut(
        cfg.json,
        sources,
        sources.length === 0
          ? "No upstream sources registered."
          : sources
              .map(
                (s) =>
                  `${s.enabled ? "[on]" : "[off]"} ${s.name} (${s.policy}) — ${s.repoUrl}@${s.ref} [${s.pinnedCommit.slice(0, 12) || "unpinned"}]${s.rootPrefix ? ` root=${s.rootPrefix}` : ""}`,
              )
              .join("\n"),
      );
    }),
);

const sourceInfoCmd = Command.make(
  "info",
  {
    source: Argument.String("source"),
    library: libraryFlag,
    json: jsonFlag,
  },
  (cfg) =>
    Effect.gen(function* () {
      const lib = Option.getOrUndefined(cfg.library);
      const res = yield* infoSourceCommand({
        sourceQuery: cfg.source,
        ...(lib ? { libraryId: lib } : {}),
      });
      const text = [
        `Name:           ${res.source.name}${res.sourceSlug ? ` (${res.sourceSlug})` : ""}`,
        `Source ID:      ${res.source.id}`,
        `Enabled:        ${res.source.enabled}`,
        `Policy:         ${res.source.policy}`,
        `Repo URL:       ${res.source.repoUrl}`,
        `Ref:            ${res.source.ref}`,
        `Root Prefix:    ${res.rootPrefix || "(none)"}`,
        `Pinned Commit:  ${res.source.pinnedCommit || "(unpinned)"}`,
        `Last Checked:   ${res.source.lastChecked ?? "-"}`,
        `Active Skills:  ${res.activeSkillsCount}${res.activeSkills.length > 0 ? ` (${res.activeSkills.slice(0, 12).join(", ")}${res.activeSkills.length > 12 ? `, ... +${res.activeSkills.length - 12}` : ""})` : ""}`,
        `Retired Skills: ${res.retiredSkillsCount}`,
      ].join("\n");
      yield* printOut(cfg.json, res, text);
    }),
).pipe(
  Command.withDescription(
    "Inspect Source configuration, persisted Root Prefix, pinned commit, and attached skills",
  ),
);

const sourceAddCmd = Command.make(
  "add",
  {
    repoUrl: Argument.String("repo-url"),
    name: Flag.String("name").pipe(Flag.optional),
    ref: Flag.String("ref").pipe(
      Flag.withDescription(
        "Branch, tag, or commit ref to track (auto-detected from remote HEAD symref when omitted)",
      ),
      Flag.optional,
    ),
    policy: Flag.Literals("policy", ["track", "pinned", "manual"]).pipe(Flag.withDefault("track")),
    root: Flag.String("root").pipe(
      Flag.withDescription(
        "Comma-separated skill roots. Literal prefixes (skills, packages/foo/skills) or nested */skill and tasks/*/skill. The nested skill name is the parent directory, and only files inside skill/ are packaged. '*' is rejected anywhere else.",
      ),
      Flag.optional,
    ),
    visibility: Flag.Literals("visibility", ["always", "discoverable", "manual"]).pipe(
      Flag.withDescription(
        "Initial Visibility for discovered skills (default: manual; skills setting disable-model-invocation: true always stay manual)",
      ),
      Flag.optional,
    ),
    discoverable: Flag.Boolean("discoverable").pipe(
      Flag.withDescription("Shorthand for --visibility discoverable"),
      Flag.withDefault(false),
    ),
    always: Flag.Boolean("always").pipe(
      Flag.withDescription("Shorthand for --visibility always"),
      Flag.withDefault(false),
    ),
    manual: Flag.Boolean("manual").pipe(
      Flag.withDescription("Shorthand for --visibility manual"),
      Flag.withDefault(false),
    ),
    profiles: Flag.String("profiles").pipe(
      Flag.withDescription(
        "Initial Profiles tags for discovered skills (comma-separated or repeatable; default: default)",
      ),
      Flag.atLeast(0),
    ),
    scenes: Flag.String("scenes").pipe(
      Flag.withDescription(
        "Initial Scenes tags for discovered skills (comma-separated or repeatable)",
      ),
      Flag.atLeast(0),
    ),
    library: libraryFlag,
    json: jsonFlag,
  },
  (cfg) =>
    Effect.gen(function* () {
      const nm = Option.getOrUndefined(cfg.name);
      const refVal = Option.getOrUndefined(cfg.ref);
      const rt = Option.getOrUndefined(cfg.root);
      const lib = Option.getOrUndefined(cfg.library);
      const visOpt = Option.getOrUndefined(cfg.visibility);
      const chosenVis = new Set<SkillVisibility>();
      if (visOpt) chosenVis.add(visOpt);
      if (cfg.always) chosenVis.add("always");
      if (cfg.discoverable) chosenVis.add("discoverable");
      if (cfg.manual) chosenVis.add("manual");
      if (chosenVis.size > 1) {
        return yield* Effect.fail(
          new ConfigError({
            message: `Conflicting visibility flags specified (${Array.from(chosenVis).join(", ")}). Pick one.`,
          }),
        );
      }
      const vis: SkillVisibility | undefined = Array.from(chosenVis)[0];
      const profList = splitMulti(cfg.profiles);
      const scList = splitMulti(cfg.scenes);
      const res = yield* addSourceCommand({
        repoUrl: cfg.repoUrl,
        ...(nm ? { name: nm } : {}),
        ...(refVal ? { ref: refVal } : {}),
        policy: cfg.policy,
        ...(rt ? { rootPrefix: rt } : {}),
        ...(vis ? { visibility: vis } : {}),
        ...(profList.length > 0 ? { profiles: profList } : {}),
        ...(scList.length > 0 ? { scenes: scList } : {}),
        ...(lib ? { libraryId: lib } : {}),
      });
      const manualHint =
        vis === undefined
          ? "\n  Tip: Skills default to visibility=manual. Pass --always / --discoverable (or run 'ntn-skills set <skill> --visibility always') to export, and run 'ntn-skills sync --upstream' to update."
          : "";
      yield* printOut(
        cfg.json,
        res,
        `Added source '${res.source.name}' (ref=${res.source.ref}) @ ${res.source.pinnedCommit.slice(0, 12)}, registered ${res.registeredSkills.length} skill(s): ${res.registeredSkills.join(", ")}${manualHint}`,
      );
    }),
);

const sourceSetCmd = Command.make(
  "set",
  {
    source: Argument.String("source"),
    policy: Flag.Literals("policy", ["track", "pinned", "manual"]).pipe(Flag.optional),
    ref: Flag.String("ref").pipe(Flag.optional),
    root: Flag.String("root").pipe(
      Flag.withDescription(
        "Set or clear persisted Root Prefix subpath(s). Comma-separated literals, */skill, or tasks/*/skill. Pass an empty string to clear. A wildcard is only allowed in that nested form.",
      ),
      Flag.optional,
    ),
    enable: Flag.Boolean("enable").pipe(Flag.withDefault(false)),
    disable: Flag.Boolean("disable").pipe(Flag.withDefault(false)),
    library: libraryFlag,
    json: jsonFlag,
  },
  (cfg) =>
    Effect.gen(function* () {
      const pol = Option.getOrUndefined(cfg.policy);
      const refVal = Option.getOrUndefined(cfg.ref);
      const rootVal = Option.getOrUndefined(cfg.root);
      const enable = cfg.enable ? true : cfg.disable ? false : undefined;
      const lib = Option.getOrUndefined(cfg.library);
      const res = yield* setSourceMetaCommand({
        sourceQuery: cfg.source,
        ...(pol !== undefined ? { policy: pol } : {}),
        ...(refVal !== undefined ? { ref: refVal } : {}),
        ...(rootVal !== undefined ? { rootPrefix: rootVal } : {}),
        ...(enable !== undefined ? { enable } : {}),
        ...(lib ? { libraryId: lib } : {}),
      });
      yield* printOut(
        cfg.json,
        res,
        `Updated source '${res.sourceName}' (${res.sourceId})${rootVal !== undefined ? ` [root=${res.rootPrefix || "(none)"}]` : ""}.`,
      );
    }),
).pipe(
  Command.withDescription("Update Policy, Ref, Root Prefix, or Enabled flag on an existing Source"),
);

const sourceSyncCmd = Command.make(
  "sync",
  {
    source: Argument.String("source"),
    root: Flag.String("root").pipe(
      Flag.withDescription(
        "Override Root Prefix for this scan (comma-separated literals, */skill, or tasks/*/skill).",
      ),
      Flag.optional,
    ),
    prune: Flag.Boolean("prune").pipe(
      Flag.withDescription(
        "Soft-retire active child skills whose paths are empty, outside Root Prefix, or absent in scanned tree (protects customized skills)",
      ),
      Flag.withDefault(false),
    ),
    dryRun: Flag.Boolean("dry-run").pipe(
      Flag.withDescription("Preview discovery, path repairs, and pruning without modifying Notion"),
      Flag.withDefault(false),
    ),
    updatePinned: Flag.Boolean("update-pinned").pipe(Flag.withDefault(false)),
    includeRetired: Flag.Boolean("include-retired").pipe(
      Flag.withDescription(
        "Re-enable previously retired/disabled skills belonging to this Source instead of skipping their tombstones",
      ),
      Flag.withDefault(false),
    ),
    visibility: Flag.Literals("visibility", ["always", "discoverable", "manual"]).pipe(
      Flag.withDescription(
        "Visibility for newly discovered/restored skills (inherits existing source majority when omitted; disable-model-invocation: true stays manual)",
      ),
      Flag.optional,
    ),
    discoverable: Flag.Boolean("discoverable").pipe(
      Flag.withDescription("Shorthand for --visibility discoverable"),
      Flag.withDefault(false),
    ),
    always: Flag.Boolean("always").pipe(
      Flag.withDescription("Shorthand for --visibility always"),
      Flag.withDefault(false),
    ),
    manual: Flag.Boolean("manual").pipe(
      Flag.withDescription("Shorthand for --visibility manual"),
      Flag.withDefault(false),
    ),
    profiles: Flag.String("profiles").pipe(
      Flag.withDescription(
        "Explicit Profiles tags for newly discovered skills (comma-separated or repeatable; inherits uniform existing child profiles when omitted)",
      ),
      Flag.atLeast(0),
    ),
    library: libraryFlag,
    json: jsonFlag,
  },
  (cfg) =>
    Effect.gen(function* () {
      const rt = Option.getOrUndefined(cfg.root);
      const lib = Option.getOrUndefined(cfg.library);
      const visOpt = Option.getOrUndefined(cfg.visibility);
      const chosenVis = new Set<SkillVisibility>();
      if (visOpt) chosenVis.add(visOpt);
      if (cfg.always) chosenVis.add("always");
      if (cfg.discoverable) chosenVis.add("discoverable");
      if (cfg.manual) chosenVis.add("manual");
      if (chosenVis.size > 1) {
        return yield* Effect.fail(
          new ConfigError({
            message: `Conflicting visibility flags specified (${Array.from(chosenVis).join(", ")}). Pick one.`,
          }),
        );
      }
      const vis: SkillVisibility | undefined = Array.from(chosenVis)[0];
      const profList = splitMulti(cfg.profiles);
      const res = yield* syncSourceSkillsCommand({
        sourceQuery: cfg.source,
        ...(rt !== undefined ? { rootPrefix: rt } : {}),
        prune: cfg.prune,
        dryRun: cfg.dryRun,
        updatePinned: cfg.updatePinned,
        includeRetired: cfg.includeRetired,
        ...(vis ? { visibility: vis } : {}),
        ...(profList.length > 0 ? { profiles: profList } : {}),
        ...(lib ? { libraryId: lib } : {}),
      });
      const prefixTag = res.dryRun ? "[dry-run] " : "";
      const pruneSummary =
        res.retiredSkills.length > 0
          ? `, retired=${res.retiredSkills.length}`
          : res.toRetire.length > 0
            ? `, staleToRetire=${res.toRetire.length}`
            : "";
      const protSummary =
        res.protectedSkills.length > 0 ? `, protected=${res.protectedSkills.length}` : "";
      const updSummary =
        res.updatedSkills.length > 0 ? `, updated=${res.updatedSkills.length}` : "";
      const warnLines =
        res.warnings.length > 0 ? `\n${res.warnings.map((w) => `  ! ${w}`).join("\n")}` : "";
      yield* printOut(
        cfg.json,
        res,
        `${prefixTag}Synced source '${res.sourceName}' @ ${res.commitSha.slice(0, 12)}${res.rootPrefix ? ` [root=${res.rootPrefix}]` : ""}: discovered=${res.discoveredCount}, registered=${res.registeredSkills.length}${updSummary}, restoredRetired=${res.restoredRetired.length}, repairedPaths=${res.repairedSourcePaths.length}${pruneSummary}${protSummary}, skippedExisting=${res.skippedExisting.length}, skippedRetired=${res.skippedRetired.length}${warnLines}`,
      );
    }),
).pipe(
  Command.withDescription(
    "Discover and register missing SKILL.md entries from an existing Source, repair/relocate Source Paths, and optionally --prune stale entries",
  ),
);

const sourceCmd = Command.make("source", { json: jsonFlag }).pipe(
  Command.withDescription("Manage upstream Git repositories in Notion Sources table"),
  Command.withSubcommands([
    sourceListCmd,
    sourceInfoCmd,
    sourceAddCmd,
    sourceSetCmd,
    sourceSyncCmd,
  ]),
);

function formatUpstreamReportHuman(rep: UpstreamBatchReport, includeLocalSync = true): string {
  const pinnedTag = rep.skippedPinned > 0 ? `, skippedPinned=${rep.skippedPinned}` : "";
  const unreachableLocalTag =
    (rep.skippedUnreachableLocal ?? 0) > 0
      ? `, skippedUnreachableLocal=${rep.skippedUnreachableLocal}`
      : "";
  const unreachableOffProfileTag =
    (rep.skippedUnreachableOffProfile ?? 0) > 0
      ? `, skippedOffProfile=${rep.skippedUnreachableOffProfile}`
      : "";
  const skillCounters: string[] = [];
  if (rep.addedSkillsCount > 0) skillCounters.push(`+${rep.addedSkillsCount} added`);
  if (rep.updatedSkillsCount > 0) skillCounters.push(`~${rep.updatedSkillsCount} updated`);
  if (rep.retiredSkillsCount > 0) skillCounters.push(`-${rep.retiredSkillsCount} retired`);
  if (rep.relocatedSkillsCount > 0) skillCounters.push(`${rep.relocatedSkillsCount} relocated`);
  if (rep.skippedExistingCount > 0)
    skillCounters.push(`${rep.skippedExistingCount} skippedExisting`);
  if (rep.skippedRetiredCount > 0) skillCounters.push(`${rep.skippedRetiredCount} skippedRetired`);
  const skillsTag = skillCounters.length > 0 ? ` [${skillCounters.join(", ")}]` : "";
  const header = `Upstream ${rep.mode} (${rep.libraryId}): candidates=${rep.totalCandidates}${pinnedTag}${unreachableLocalTag}${unreachableOffProfileTag}, checked=${rep.checked}, upToDate=${rep.upToDate}, applied=${rep.applied}, skippedLimit=${rep.skippedLimit}, failed=${rep.failed}, exit=${rep.recommendedExitCode} (${rep.durationMs}ms)${skillsTag}`;
  if (rep.sources.length === 0) {
    const emptyBlock = `${header}\n  (no matching tracked sources)`;
    return includeLocalSync && rep.localSync
      ? `${emptyBlock}\n\n${formatSyncHuman(rep.localSync)}`
      : emptyBlock;
  }
  const rows = rep.sources.map((r) => {
    const details: string[] = [];
    if (r.updatedSkills.length > 0) details.push(`updated: ${fmtShortList(r.updatedSkills, 8)}`);
    if (r.relocatedSkills && r.relocatedSkills.length > 0)
      details.push(`relocated: ${fmtShortList(r.relocatedSkills, 8)}`);
    if (r.addedSkills && r.addedSkills.length > 0)
      details.push(`added: ${fmtShortList(r.addedSkills, 8)}`);
    if (r.retiredSkills && r.retiredSkills.length > 0)
      details.push(`retired: ${fmtShortList(r.retiredSkills, 8)}`);
    if (r.protectedSkills && r.protectedSkills.length > 0)
      details.push(`protected: ${fmtShortList(r.protectedSkills, 8)}`);
    if (r.prunedSkills && r.prunedSkills.length > 0)
      details.push(`unchanged: ${r.prunedSkills.length}`);
    if (r.skippedExisting && r.skippedExisting.length > 0)
      details.push(`skippedExisting: ${r.skippedExisting.length}`);
    if (r.skippedRetired && r.skippedRetired.length > 0)
      details.push(`skippedRetired: ${r.skippedRetired.length}`);
    const summaryPart = details.length > 0 ? ` (${details.join("; ")})` : "";
    const noteOrErr = r.error ? ` — ERROR: ${r.error}` : r.note ? ` — ${r.note}` : "";
    const base = `  [${r.status}] ${r.sourceName}: ${r.currentCommit.slice(0, 12) || "none"} -> ${r.latestCommit.slice(0, 12) || "none"}${summaryPart}${noteOrErr}`;
    const warns =
      r.previewDriftWarnings.length > 0
        ? `\n${r.previewDriftWarnings.map((w) => `    ! ${w}`).join("\n")}`
        : "";
    const draftNote =
      r.unattachedDraftMatches && r.unattachedDraftMatches.length > 0
        ? `\n    * Unattached Notion draft(s) match '${r.sourceName}': ${r.unattachedDraftMatches.join(", ")} -> run 'ntn-skills attach --source "${r.sourceName}" --all-matching' to link`
        : "";
    return `${base}${warns}${draftNote}`;
  });
  const mainText = [header, ...rows].join("\n");
  return includeLocalSync && rep.localSync
    ? `${mainText}\n\n${formatSyncHuman(rep.localSync)}`
    : mainText;
}

// 17. upstream check | apply
const upstreamCheckCmd = Command.make(
  "check",
  {
    source: Argument.String("source").pipe(Argument.optional),
    all: Flag.Boolean("all").pipe(
      Flag.withAlias("include-manual"),
      Flag.withDescription(
        "Scan all enabled non-pinned sources (track + manual), leaving policy=pinned frozen",
      ),
      Flag.withDefault(false),
    ),
    concurrency: Flag.Int("concurrency").pipe(
      Flag.withDescription("Concurrent read-only Git/GitHub preflight workers (1..32, default: 6)"),
      Flag.optional,
    ),
    timeoutSec: Flag.Int("timeout-sec").pipe(Flag.optional),
    reportFile: Flag.String("report-file").pipe(Flag.optional),
    strictDrift: Flag.Boolean("strict-drift").pipe(Flag.withDefault(false)),
    library: libraryFlag,
    json: jsonFlag,
  },
  (cfg) =>
    Effect.gen(function* () {
      const sq = Option.getOrUndefined(cfg.source);
      if (sq && cfg.all) {
        return yield* Effect.fail(
          new ConfigError({
            message: "Cannot combine explicit <source> argument with --all / --include-manual.",
          }),
        );
      }
      const conc = Option.getOrUndefined(cfg.concurrency);
      const tSec = Option.getOrUndefined(cfg.timeoutSec);
      const repFile = Option.getOrUndefined(cfg.reportFile);
      const lib = Option.getOrUndefined(cfg.library);
      const res = yield* upstreamCheckOrApplyCommand({
        ...(sq ? { sourceQuery: sq } : {}),
        apply: false,
        includeManual: cfg.all,
        ...(conc !== undefined ? { concurrency: conc } : {}),
        ...(tSec !== undefined ? { timeoutSec: tSec } : {}),
        ...(repFile ? { reportFile: repFile } : {}),
        strictDrift: cfg.strictDrift,
        ...(lib ? { libraryId: lib } : {}),
      });
      if (res.recommendedExitCode !== 0) {
        process.exitCode = res.recommendedExitCode;
      }
      yield* printOut(cfg.json, res, formatUpstreamReportHuman(res));
    }),
);

const upstreamApplyCmd = Command.make(
  "apply",
  {
    source: Argument.String("source").pipe(Argument.optional),
    all: Flag.Boolean("all").pipe(
      Flag.withAlias("include-manual"),
      Flag.withDescription(
        "Scan all enabled non-pinned sources (track + manual), leaving policy=pinned frozen",
      ),
      Flag.withDefault(false),
    ),
    sync: Flag.Boolean("sync").pipe(
      Flag.withDescription(
        "Always run local Notion -> store/exports sync after upstream reconciliation (even when 0 upstream commits changed)",
      ),
      Flag.withDefault(false),
    ),
    full: Flag.Boolean("full").pipe(
      Flag.withDescription(
        "Audit and self-heal subtree digests and upstream SKILL.md bodies across all valid tracked skills even when Pinned Commit already equals HEAD",
      ),
      Flag.withDefault(false),
    ),
    concurrency: Flag.Int("concurrency").pipe(
      Flag.withDescription("Concurrent read-only Git/GitHub preflight workers (1..32, default: 6)"),
      Flag.optional,
    ),
    dryRun: Flag.Boolean("dry-run").pipe(Flag.withDefault(false)),
    maxSources: Flag.Int("max-sources").pipe(Flag.optional),
    timeoutSec: Flag.Int("timeout-sec").pipe(Flag.optional),
    reportFile: Flag.String("report-file").pipe(Flag.optional),
    strictDrift: Flag.Boolean("strict-drift").pipe(Flag.withDefault(false)),
    library: libraryFlag,
    json: jsonFlag,
  },
  (cfg) =>
    Effect.gen(function* () {
      const sq = Option.getOrUndefined(cfg.source);
      if (sq && cfg.all) {
        return yield* Effect.fail(
          new ConfigError({
            message: "Cannot combine explicit <source> argument with --all / --include-manual.",
          }),
        );
      }
      const conc = Option.getOrUndefined(cfg.concurrency);
      const maxS = Option.getOrUndefined(cfg.maxSources);
      const tSec = Option.getOrUndefined(cfg.timeoutSec);
      const repFile = Option.getOrUndefined(cfg.reportFile);
      const lib = Option.getOrUndefined(cfg.library);
      const res = yield* upstreamCheckOrApplyCommand({
        ...(sq ? { sourceQuery: sq } : {}),
        apply: true,
        dryRun: cfg.dryRun,
        includeManual: cfg.all,
        syncLocal: cfg.sync,
        fullSync: cfg.full,
        ...(conc !== undefined ? { concurrency: conc } : {}),
        ...(maxS !== undefined ? { maxSources: maxS } : {}),
        ...(tSec !== undefined ? { timeoutSec: tSec } : {}),
        ...(repFile ? { reportFile: repFile } : {}),
        strictDrift: cfg.strictDrift,
        ...(lib ? { libraryId: lib } : {}),
      });
      if (res.recommendedExitCode !== 0) {
        process.exitCode = res.recommendedExitCode;
      }
      yield* printOut(cfg.json, res, formatUpstreamReportHuman(res, cfg.sync));
    }),
);

const upstreamCmd = Command.make("upstream", { json: jsonFlag }).pipe(
  Command.withDescription(
    "Unattended-ready check or apply for upstream Git commits and row-1 Upstream Files index",
  ),
  Command.withSubcommands([upstreamCheckCmd, upstreamApplyCmd]),
);

// 18. schedule install | status | uninstall | run | export
const scheduleInstallCmd = Command.make(
  "install",
  {
    syncEvery: Flag.String("sync-every").pipe(Flag.withDefault("12m")),
    fullAt: Flag.String("full-at").pipe(Flag.withDefault("04:12")),
    upstreamEvery: Flag.String("upstream-every").pipe(Flag.optional),
    library: libraryFlag,
    json: jsonFlag,
  },
  (cfg) =>
    Effect.gen(function* () {
      const upEvery = Option.getOrUndefined(cfg.upstreamEvery);
      const lib = Option.getOrUndefined(cfg.library);
      const res = yield* installScheduleCommand({
        syncEvery: cfg.syncEvery,
        fullAt: cfg.fullAt,
        ...(upEvery ? { upstreamEvery: upEvery } : {}),
        ...(lib ? { libraryId: lib } : {}),
      });
      const text = [
        `Installed ntn-skills schedule (${res.platform}) for library ${res.libraryId}:`,
        `  wrapper:     ${res.wrapperPath} (linked at ${res.binLinkPath})`,
        `  runtimeRoot: ${res.runtimeRoot}${res.usedReleaseCopy ? " (macOS TCC-safe release copy)" : ""}`,
        `  credentials: ${res.credentialsPath} (0600)`,
        `  syncEvery:   ${res.syncIntervalSec}s | fullAt: ${res.fullAt}${res.upstreamIntervalSec ? ` | upstreamEvery: ${res.upstreamIntervalSec}s` : ""}`,
        `  units:       ${res.installedUnits.join(", ")}`,
        ...(res.retiredUnits.length > 0 ? [`  retired:     ${res.retiredUnits.join(", ")}`] : []),
      ].join("\n");
      yield* printOut(cfg.json, res, text);
    }),
).pipe(
  Command.withDescription(
    "Install OS-native background sync timers (launchd / systemd --user) with clean-room preflight",
  ),
);

const scheduleStatusCmd = Command.make("status", { json: jsonFlag }, (cfg) =>
  Effect.gen(function* () {
    const res = yield* statusScheduleCommand();
    const lines = [
      `Platform:    ${res.platform}`,
      `Wrapper:     ${res.wrapperPath} (${res.wrapperExists ? "present" : "missing"})`,
      `Bin Link:    ${res.binLinkPath} -> ${res.binLinkTarget ?? "(none)"}`,
      `Credentials: ${res.credentials.path} (${res.credentials.exists ? `${res.credentials.modeOctal}, notion=${res.credentials.hasNotionToken}, github=${res.credentials.hasGithubToken}` : "not created"})`,
      "Units:",
      ...res.units.map(
        (u) =>
          `  [${u.active ? "active" : u.installed ? "inactive" : "not-installed"}] ${u.label} (${u.unitPath})`,
      ),
      `Sync Log:    ${res.logs.syncLogPath} (${res.logs.syncLogBytes} B)${res.logs.syncLastLine ? `\n  last: ${res.logs.syncLastLine}` : ""}`,
      ...(res.logs.lastUpstreamReport
        ? [
            `Last Upstream: ${res.logs.lastUpstreamReport.finishedAt} (checked=${res.logs.lastUpstreamReport.checked}, applied=${res.logs.lastUpstreamReport.applied}, failed=${res.logs.lastUpstreamReport.failed}, exit=${res.logs.lastUpstreamReport.recommendedExitCode})`,
          ]
        : []),
    ];
    yield* printOut(cfg.json, res, lines.join("\n"));
  }),
).pipe(Command.withDescription("Inspect background timer health, credentials status, and logs"));

const scheduleUninstallCmd = Command.make("uninstall", { json: jsonFlag }, (cfg) =>
  Effect.gen(function* () {
    const res = yield* uninstallScheduleCommand();
    yield* printOut(
      cfg.json,
      res,
      res.removedUnits.length === 0
        ? "No installed ntn-skills schedule units found."
        : `Uninstalled and moved ${res.removedUnits.length} unit(s) to system trash:\n${res.removedUnits.map((u) => `  ${u}`).join("\n")}`,
    );
  }),
).pipe(
  Command.withDescription("Stop background timers and move managed launchd/systemd units to trash"),
);

const scheduleRunCmd = Command.make(
  "run",
  {
    job: Argument.String("job"),
    all: Flag.Boolean("all").pipe(
      Flag.withAlias("include-manual"),
      Flag.withDescription("With job=upstream, include all enabled non-pinned sources"),
      Flag.withDefault(false),
    ),
    maxSources: Flag.Int("max-sources").pipe(Flag.optional),
    timeoutSec: Flag.Int("timeout-sec").pipe(Flag.optional),
    strictDrift: Flag.Boolean("strict-drift").pipe(Flag.withDefault(false)),
    library: libraryFlag,
    json: jsonFlag,
  },
  (cfg) =>
    Effect.gen(function* () {
      if (cfg.job !== "sync" && cfg.job !== "sync-full" && cfg.job !== "upstream") {
        return yield* Effect.fail(
          new ConfigError({
            message: `Unknown scheduled job '${cfg.job}'. Expected 'sync', 'sync-full', or 'upstream'.`,
          }),
        );
      }
      const job: ScheduledJobKind = cfg.job;
      const maxS = Option.getOrUndefined(cfg.maxSources);
      const tSec = Option.getOrUndefined(cfg.timeoutSec);
      const lib = Option.getOrUndefined(cfg.library);
      const res = yield* runScheduledJobCommand({
        job,
        ...(cfg.all ? { includeManual: true } : {}),
        ...(maxS !== undefined ? { maxSources: maxS } : {}),
        ...(tSec !== undefined ? { timeoutSec: tSec } : {}),
        strictDrift: cfg.strictDrift,
        ...(lib ? { libraryId: lib } : {}),
      });
      if (res.exitCode !== 0) {
        process.exitCode = res.exitCode;
      }
      yield* printOut(
        cfg.json,
        res,
        `[${res.ok ? "OK" : "FAIL"}] job=${res.job} exit=${res.exitCode} (${res.durationMs}ms): ${res.summary}`,
      );
    }),
).pipe(
  Command.withDescription(
    "Execute one bounded scheduled job (sync | sync-full | upstream) with 2MiBx2 log rotation",
  ),
);

const scheduleExportCmd = Command.make(
  "export",
  {
    target: Argument.String("target"),
    trackOnly: Flag.Boolean("track-only").pipe(
      Flag.withDescription("Export template tracking policy=track only instead of --all"),
      Flag.withDefault(false),
    ),
    every: Flag.String("every").pipe(Flag.withDefault("2h")),
    maxSources: Flag.Int("max-sources").pipe(Flag.optional),
    timeoutSec: Flag.Int("timeout-sec").pipe(Flag.optional),
    library: libraryFlag,
    json: jsonFlag,
  },
  (cfg) =>
    Effect.gen(function* () {
      if (cfg.target !== "dagu" && cfg.target !== "github-actions" && cfg.target !== "crontab") {
        return yield* Effect.fail(
          new ConfigError({
            message: `Unknown export target '${cfg.target}'. Expected 'dagu', 'github-actions', or 'crontab'.`,
          }),
        );
      }
      const target: ScheduleExportTarget = cfg.target;
      const maxS = Option.getOrUndefined(cfg.maxSources);
      const tSec = Option.getOrUndefined(cfg.timeoutSec);
      const lib = Option.getOrUndefined(cfg.library);
      const res = yield* exportScheduleTemplateCommand({
        target,
        includeManual: !cfg.trackOnly,
        every: cfg.every,
        ...(maxS !== undefined ? { maxSources: maxS } : {}),
        ...(tSec !== undefined ? { timeoutSec: tSec } : {}),
        ...(lib ? { libraryId: lib } : {}),
      });
      yield* printOut(cfg.json, res, res.content.trimEnd());
    }),
).pipe(
  Command.withDescription(
    "Export ready-to-use scheduler config for dagu, github-actions, or crontab",
  ),
);

const scheduleCmd = Command.make("schedule", { json: jsonFlag }).pipe(
  Command.withDescription(
    "Manage native OS background sync timers or export external scheduler templates",
  ),
  Command.withSubcommands([
    scheduleInstallCmd,
    scheduleStatusCmd,
    scheduleUninstallCmd,
    scheduleRunCmd,
    scheduleExportCmd,
  ]),
);

const telemetryCmd = Command.make(
  "telemetry",
  {
    hours: Flag.Int("hours").pipe(Flag.withDefault(24)),
    json: jsonFlag,
  },
  (cfg) =>
    Effect.gen(function* () {
      const rep = yield* Effect.promise(() => summarizeTelemetry(cfg.hours));
      const lines = [
        `Window: last ${rep.windowHours}h | Total requests: ${rep.totalRequests} | Total bytes: ${rep.totalBytes} | Timeouts (>=60s): ${rep.timeoutsOver60s}`,
        ...Object.entries(rep.byCaller).map(
          ([k, b]) =>
            `  [${k}] req=${b.requests}, bytes=${b.bytes}, maxMs=${b.maxDurationMs}, timeouts60s=${b.timeoutsOver60s}, errors=${b.errors}`,
        ),
      ];
      yield* printOut(cfg.json, rep, lines.join("\n"));
    }),
).pipe(
  Command.withDescription(
    "Inspect bounded request/byte/timeout telemetry across sync, load, and upstream callers",
  ),
);

export // 20. skill (print or install the built-in self-contained ntn-skills guide shipped with this CLI)
const skillCmd = Command.make(
  "skill",
  {
    pathOnly: Flag.Boolean("path").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Print filesystem path to bundled SKILL.md"),
    ),
    install: Flag.Boolean("install").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Install bundled ntn-skills symlink into host skills directory"),
    ),
    uninstall: Flag.Boolean("uninstall").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Remove bundled ntn-skills symlink from host skills directory"),
    ),
    dest: Flag.String("dest").pipe(
      Flag.optional,
      Flag.withDescription(
        "Target skills directory for --install/--uninstall (default: ~/.agents/skills)",
      ),
    ),
    force: Flag.Boolean("force").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Replace existing library-managed or foreign entry on --install"),
    ),
    json: jsonFlag,
  },
  (cfg) =>
    Effect.gen(function* () {
      const store = yield* StorePort;
      const destDir = Option.getOrUndefined(cfg.dest);

      if (cfg.install && cfg.uninstall) {
        return yield* Effect.fail(
          new ConfigError({ message: "Cannot pass both --install and --uninstall." }),
        );
      }

      if (cfg.install) {
        const res = yield* Effect.tryPromise({
          try: () =>
            installBundledSkill({
              ...(destDir ? { destDir } : {}),
              storeRoot: store.paths.storeRoot,
              force: cfg.force,
            }),
          catch: (e) =>
            e instanceof ConflictError || e instanceof StoreError
              ? e
              : new StoreError({ path: store.paths.storeRoot, message: String(e) }),
        });
        yield* printOut(
          cfg.json,
          res,
          res.status === "managed_by_library"
            ? `Skipped: ${res.linkPath} is already managed by Notion sync (${res.targetDir}). Pass --force to override.`
            : `Bundled skill (${res.status}): ${res.linkPath} -> ${res.targetDir}`,
        );
        return;
      }

      if (cfg.uninstall) {
        const res = yield* Effect.tryPromise({
          try: () =>
            uninstallBundledSkill({
              ...(destDir ? { destDir } : {}),
              storeRoot: store.paths.storeRoot,
              force: cfg.force,
            }),
          catch: (e) =>
            e instanceof ConflictError || e instanceof StoreError
              ? e
              : new StoreError({ path: store.paths.storeRoot, message: String(e) }),
        });
        yield* printOut(
          cfg.json,
          res,
          res.status === "managed_by_library"
            ? `Skipped: ${res.linkPath} is managed by Notion sync, not bundled install.`
            : `Bundled skill (${res.status}): ${res.linkPath}`,
        );
        return;
      }

      const payload = yield* Effect.tryPromise({
        try: () => readBundledSkill(),
        catch: (e) =>
          e instanceof StoreError
            ? e
            : new StoreError({ path: "assets/ntn-skills/SKILL.md", message: String(e) }),
      });

      if (cfg.pathOnly) {
        yield* printOut(
          cfg.json,
          {
            name: payload.name,
            version: payload.version,
            sha256: payload.sha256,
            bundledPath: payload.bundledPath,
          },
          payload.bundledPath,
        );
        return;
      }

      yield* printOut(cfg.json, payload, payload.markdown.trimEnd());
    }),
).pipe(
  Command.withDescription(
    "Print or install the built-in ntn-skills agent guide shipped with this CLI binary",
  ),
);

// 22. mcp
const mcpCmd = Command.make(
  "mcp",
  {
    library: libraryFlag,
    scenes: Flag.String("scenes").pipe(
      Flag.withDescription(
        "Restrict skill_find and skill_load to specific scene(s) (comma-separated or repeatable)",
      ),
      Flag.atLeast(0),
    ),
    instructions: Flag.String("instructions").pipe(
      Flag.withDescription("Override MCP initialize instructions text"),
      Flag.optional,
    ),
  },
  (cfg) =>
    Effect.gen(function* () {
      const lib = Option.getOrUndefined(cfg.library);
      const customInstructions = Option.getOrUndefined(cfg.instructions);
      const allowedScenes = splitMulti(cfg.scenes);
      const services = yield* Effect.context<NotionPort | StorePort | UpstreamPort>();
      yield* Effect.promise(() =>
        runStdioMcpServer({
          version: BUNDLED_SKILL_VERSION,
          ...(lib ? { libraryId: lib } : {}),
          ...(allowedScenes.length > 0 ? { allowedScenes } : {}),
          ...(customInstructions !== undefined ? { instructions: customInstructions } : {}),
          runCore: (eff) => Effect.runPromise(eff.pipe(Effect.provide(services))),
        }),
      );
    }),
).pipe(
  Command.withDescription(
    "Run a read-only stdio JSON-RPC 2.0 MCP server exposing skill_find and skill_load",
  ),
);

const configShowCmd = Command.make(
  "show",
  {
    library: libraryFlag,
    json: jsonFlag,
  },
  (cfg) =>
    Effect.gen(function* () {
      const lib = Option.getOrUndefined(cfg.library);
      const rep = yield* configShowCommand(lib ? { libraryId: lib } : undefined);
      const lines = [
        `Config Path:      ${rep.configPath}`,
        `Active Library:   ${rep.activeLibraryId}`,
        `Profiles:         ${rep.effectiveProfiles.join(", ")}`,
        `Prefetch:         ${rep.prefetch}`,
        `Routing Hygiene:  ${rep.routingHygiene}`,
        `Export Ignore:    ${rep.exportIgnore.length > 0 ? rep.exportIgnore.join(", ") : "(none)"}`,
        `Exports (${rep.resolvedExports.length}):`,
        ...rep.resolvedExports.map(
          (r) =>
            `  - ${r.target.dir} [${r.target.mode}${r.target.writable ? ":writable" : ""}]${r.target.exclude?.length ? ` exclude=[${r.target.exclude.join(", ")}]` : ""}`,
        ),
        ...(rep.warnings.length > 0 ? [`Warnings:         ${rep.warnings.join("; ")}`] : []),
      ];
      yield* printOut(cfg.json, { ok: true, ...rep }, lines.join("\n"));
    }),
).pipe(
  Command.withDescription(
    "Show resolved host config.json, routing_hygiene, export_ignore, and export targets",
  ),
);

const configIgnoreCmd = Command.make(
  "ignore",
  {
    add: Flag.String("add").pipe(
      Flag.withDescription(
        "Add skill basename or simple glob pattern(s) (comma-separated or repeatable)",
      ),
      Flag.atLeast(0),
    ),
    rm: Flag.String("rm").pipe(
      Flag.withDescription(
        "Remove skill basename or simple glob pattern(s) (comma-separated or repeatable)",
      ),
      Flag.atLeast(0),
    ),
    target: Flag.String("target").pipe(
      Flag.optional,
      Flag.withDescription(
        "Scope changes to exports[i].exclude for a specific configured export dir",
      ),
    ),
    noSync: Flag.Boolean("no-sync").pipe(
      Flag.withDescription("Write config.json without running immediate local sync"),
      Flag.withDefault(false),
    ),
    dryRun: Flag.Boolean("dry-run").pipe(
      Flag.withDescription(
        "Preview updated ignore/exclude patterns without writing config.json or syncing",
      ),
      Flag.withDefault(false),
    ),
    library: libraryFlag,
    json: jsonFlag,
  },
  (cfg) =>
    Effect.gen(function* () {
      const targetOpt = Option.getOrUndefined(cfg.target);
      const lib = Option.getOrUndefined(cfg.library);
      const rep = yield* updateConfigIgnoreCommand({
        add: splitMulti(cfg.add),
        rm: splitMulti(cfg.rm),
        ...(targetOpt ? { target: targetOpt } : {}),
        ...(cfg.noSync ? { noSync: true } : {}),
        ...(cfg.dryRun ? { dryRun: true } : {}),
        ...(lib ? { libraryId: lib } : {}),
      });
      const scopeLabel =
        rep.scope === "target" ? `exports[${rep.targetDir}].exclude` : "export_ignore";
      const prefix = rep.dryRun ? "[dry-run] " : "";
      const summary = `${prefix}${scopeLabel} (${rep.changed ? "updated" : "unchanged"}, synced=${rep.synced}): ${rep.patterns.length > 0 ? rep.patterns.join(", ") : "(empty)"}`;
      yield* printOut(cfg.json, { ok: true, ...rep }, summary);
    }),
).pipe(
  Command.withDescription(
    "Declaratively update host config.json export_ignore (or per-target exports[i].exclude with --target) at 0600",
  ),
);

const configCmd = Command.make("config", { json: jsonFlag }).pipe(
  Command.withDescription("Inspect or declaratively update host config.json settings"),
  Command.withSubcommands([configShowCmd, configIgnoreCmd]),
);

function formatBytesCli(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
}

const gcCmd = Command.make(
  "gc",
  {
    dryRun: Flag.Boolean("dry-run").pipe(
      Flag.withDescription(
        "Preview unreachable store revisions and stale repo caches without any disk writes",
      ),
      Flag.withDefault(false),
    ),
    graceHours: Flag.String("grace-hours").pipe(
      Flag.withDescription(
        "Grace window in hours protecting newly materialized store revisions (default: 24)",
      ),
      Flag.withDefault("24"),
    ),
    noGitGc: Flag.Boolean("no-git-gc").pipe(
      Flag.withDescription("Skip offline git gc --prune=14.days.ago on active bare repo caches"),
      Flag.withDefault(false),
    ),
    library: libraryFlag,
    json: jsonFlag,
  },
  (cfg) =>
    Effect.gen(function* () {
      const rawGrace = cfg.graceHours.trim();
      const parsedGrace = rawGrace === "" ? Number.NaN : Number(rawGrace);
      if (!Number.isFinite(parsedGrace) || parsedGrace < 0) {
        return yield* Effect.fail(
          new ConfigError({
            message: `Invalid --grace-hours '${cfg.graceHours}': expected a finite non-negative number.`,
          }),
        );
      }
      const lib = Option.getOrUndefined(cfg.library);
      const rep = yield* gcCommand({
        dryRun: cfg.dryRun,
        graceHours: parsedGrace,
        gitGc: !cfg.noGitGc,
        ...(lib ? { libraryId: lib } : {}),
      });
      const prefix = rep.dryRun ? "[dry-run] " : "";
      const freedLabel = rep.dryRun
        ? `estimatedFreed=${formatBytesCli(rep.estimatedFreedBytes)}`
        : `freed=${formatBytesCli(rep.freedBytes)}`;
      const lines = [
        `${prefix}ntn-skills gc (graceHours=${rep.graceHours}): ${freedLabel}`,
        `  store: active=${rep.store.activeRevisions}, grace=${rep.store.protectedGraceRevisions}, orphanRevs=${rep.store.orphanRevisions}, orphanStaging=${rep.store.orphanStagingDirs} (${formatBytesCli(rep.store.orphanBytes)})`,
        `  repos: trees=${rep.repos.trees.orphan}/${rep.repos.trees.total} (${formatBytesCli(rep.repos.trees.orphanBytes)}), subtrees=${rep.repos.subtrees.orphan}/${rep.repos.subtrees.total} (${formatBytesCli(rep.repos.subtrees.orphanBytes)}), git=${rep.repos.git.orphan}/${rep.repos.git.total} (${formatBytesCli(rep.repos.git.orphanBytes)}), gitCompacted=${rep.repos.git.compacted}/${rep.repos.git.compactionsNeeded} (${formatBytesCli(rep.repos.git.compactedFreedBytes)}), tmp=${rep.repos.tmp.orphan} (${formatBytesCli(rep.repos.tmp.orphanBytes)})`,
        ...rep.warnings.map((w) => `  warning: ${w}`),
      ];
      yield* printOut(cfg.json, { ok: true, ...rep }, lines.join("\n"));
    }),
).pipe(
  Command.withDescription(
    "Reclaim unreachable store revisions, stale upstream repo caches, and bare Git pack garbage",
  ),
);

const selfUpdateCmd = Command.make(
  "self-update",
  {
    check: Flag.Boolean("check").pipe(
      Flag.withDescription(
        "Check whether a newer release tag is available without modifying files",
      ),
      Flag.withDefault(false),
    ),
    target: Flag.String("target").pipe(
      Flag.withDescription("Explicit stable semver tag to switch to (e.g. v2.14.0)"),
      Flag.optional,
    ),
    json: jsonFlag,
  },
  (cfg) =>
    Effect.gen(function* () {
      const store = yield* StorePort;
      const currentCfg = yield* store.readConfig().pipe(Effect.catch(() => Effect.succeed(null)));
      const currentCat = yield* store.readCatalog().pipe(Effect.catch(() => Effect.succeed(null)));
      const libraryGovernsSelf = catalogGovernsBundledSelf(
        currentCat,
        currentCfg?.default_library ?? null,
      );
      const targetOpt = Option.getOrUndefined(cfg.target);
      const rep = yield* selfUpdateCommand({
        checkOnly: cfg.check,
        ...(targetOpt ? { targetTag: targetOpt } : {}),
        onReleaseUpdated: (relDir) =>
          refreshBundledSkillsAfterSelfUpdate(
            store.paths.storeRoot,
            relDir,
            currentCfg,
            libraryGovernsSelf,
          ),
      });
      yield* printOut(cfg.json, { ok: true, ...rep }, formatSelfUpdateHuman(rep));
    }),
).pipe(
  Command.withDescription(
    "Check for or atomically install the latest vX.Y.Z release tag in release/.git and refresh the bundled guide",
  ),
);

const rootCommand = Command.make("ntn-skills", { json: jsonFlag }).pipe(
  Command.withDescription(
    "Notion 3-table skill control-plane synchronizer & local-native CLI (v2)",
  ),
  Command.withSubcommands([
    initCmd,
    configCmd,
    doctorCmd,
    gcCmd,
    skillCmd,
    selfUpdateCmd,
    mcpCmd,
    syncCmd,
    findCmd,
    loadCmd,
    pathCmd,
    runCmd,
    packCmd,
    exportCmd,
    infoCmd,
    statusCmd,
    editCmd,
    pullCmd,
    diffCmd,
    pushCmd,
    abortCmd,
    workCmd,
    newCmd,
    setCmd,
    attachCmd,
    detachCmd,
    migrateCmd,
    graduateCmd,
    resetOverlayCmd,
    rmCmd,
    sourceCmd,
    upstreamCmd,
    scheduleCmd,
    telemetryCmd,
  ]),
);

const DOMAIN_ERROR_TAGS = new Set([
  "ConfigError",
  "AuthError",
  "NotionApiError",
  "UpstreamError",
  "ConflictError",
  "NotFoundError",
  "PreviewDriftError",
  "StoreError",
]);

export interface RunCliOptions {
  readonly coreLayer?: Layer.Layer<NotionPort | StorePort | UpstreamPort>;
}

const VALUE_TAKING_CLI_FLAGS = new Set([
  "--root",
  "--export",
  "--mode",
  "--profile",
  "--profiles",
  "--prefetch",
  "--dest",
  "--library",
  "--scenes",
  "--scene",
  "--instructions",
  "--source",
  "--visibility",
  "--out",
  "-o",
  "--format",
  "--days",
  "--exclude",
  "--to",
  "--name",
  "--require",
  "--description",
  "--patch",
  "--add-profile",
  "--rm-profile",
  "--add-scene",
  "--rm-scene",
  "--path",
  "--rm-from-repo",
  "--message",
  "--to-repo",
  "--subdir",
  "--from-repo",
  "--branch",
  "--base",
  "--title",
  "--body",
  "--spec",
  "--skills",
  "--ref",
  "--policy",
  "--concurrency",
  "--max-sources",
  "--timeout-sec",
  "--report-file",
  "--sync-every",
  "--full-at",
  "--upstream-every",
  "--every",
  "--hours",
  "--grace-hours",
  "--into",
  "--superseded-by",
  "--set-profiles",
  "--set-scenes",
  "--add-require",
  "--rm-require",
  "--add-alias",
  "--rm-alias",
  "--target",
  "--add",
  "--rm",
  "--file",
  "--runner",
  "--log-level",
  "--completions",
]);

const JSON_TOGGLE_FLAGS = new Set(["--json", "--json=true", "--no-json", "--json=false"]);

const ROOT_VALUE_TAKING_FLAGS = new Set(["--log-level", "--completions"]);
const RUN_PRE_SCRIPT_VALUE_FLAGS = new Set(["--runner", "--library", "--log-level"]);
const RUN_PRE_SCRIPT_BOOL_FLAGS = new Set(["--refresh", "--stdin", "--json", "--wizard"]);

export function extractRunPassthroughArgv(argv: ReadonlyArray<string>): {
  readonly cliArgv: ReadonlyArray<string>;
  readonly passthroughArgs: ReadonlyArray<string> | null;
} {
  let subcmdIdx = -1;
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i]!;
    if (tok === "--") return { cliArgv: argv, passthroughArgs: null };
    if (tok.startsWith("-") && tok !== "-") {
      if (ROOT_VALUE_TAKING_FLAGS.has(tok) && i + 1 < argv.length && argv[i + 1] !== "--") {
        i++;
      } else if (
        RUN_PRE_SCRIPT_BOOL_FLAGS.has(tok) &&
        (argv[i + 1] === "true" || argv[i + 1] === "false")
      ) {
        i++;
      }
      continue;
    }
    subcmdIdx = i;
    break;
  }
  if (subcmdIdx === -1 || argv[subcmdIdx] !== "run") {
    return { cliArgv: argv, passthroughArgs: null };
  }

  const cliHead: string[] = argv.slice(0, subcmdIdx + 1);
  let positionalsSeen = 0;
  let afterDoubleDash = false;

  for (let i = subcmdIdx + 1; i < argv.length; i++) {
    const tok = argv[i]!;
    if (!afterDoubleDash && tok === "--") {
      if (positionalsSeen >= 1) {
        return { cliArgv: cliHead, passthroughArgs: argv.slice(i + 1) };
      }
      afterDoubleDash = true;
      cliHead.push("--");
      continue;
    }
    if (!afterDoubleDash && tok.startsWith("-") && tok !== "-") {
      cliHead.push(tok);
      if (RUN_PRE_SCRIPT_VALUE_FLAGS.has(tok) && i + 1 < argv.length && argv[i + 1] !== "--") {
        cliHead.push(argv[i + 1]!);
        i++;
      } else if (
        RUN_PRE_SCRIPT_BOOL_FLAGS.has(tok) &&
        (argv[i + 1] === "true" || argv[i + 1] === "false")
      ) {
        cliHead.push(argv[i + 1]!);
        i++;
      }
      continue;
    }
    cliHead.push(tok);
    positionalsSeen++;
    if (positionalsSeen === 2) {
      const tail = argv.slice(i + 1);
      const passthroughArgs = !afterDoubleDash && tail[0] === "--" ? tail.slice(1) : tail;
      return { cliArgv: cliHead, passthroughArgs };
    }
  }

  return { cliArgv: argv, passthroughArgs: null };
}

export function normalizeCliArgvForJson(argv: ReadonlyArray<string>): {
  readonly asJson: boolean;
  readonly normalizedArgv: ReadonlyArray<string>;
} {
  let asJson = false;
  let sawJsonToggle = false;
  const head: string[] = [];
  let tailFromDoubleDash: ReadonlyArray<string> = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--") {
      tailFromDoubleDash = argv.slice(i);
      break;
    }
    if (arg === "--json" || arg === "--json=true") {
      if (arg === "--json" && (argv[i + 1] === "true" || argv[i + 1] === "false")) {
        asJson = argv[i + 1] === "true";
        i++;
      } else {
        asJson = true;
      }
      sawJsonToggle = true;
      continue;
    }
    if (arg === "--no-json" || arg === "--json=false") {
      asJson = false;
      sawJsonToggle = true;
      continue;
    }
    head.push(arg);
    const nextArg = argv[i + 1];
    if (
      VALUE_TAKING_CLI_FLAGS.has(arg) &&
      nextArg !== undefined &&
      nextArg !== "--" &&
      !JSON_TOGGLE_FLAGS.has(nextArg)
    ) {
      // `--path` is boolean on `skill` and `info` (value-taking on `attach`);
      // `--rm-from-repo` is boolean on `rm` (value-taking on `attach` and `detach`)
      const isBooleanFlagForCmd =
        (arg === "--path" && (head[0] === "skill" || head[0] === "info")) ||
        (arg === "--rm-from-repo" && head[0] === "rm");
      if (!isBooleanFlagForCmd) {
        head.push(nextArg);
        i++;
      }
    }
  }

  if (!sawJsonToggle) {
    return { asJson: false, normalizedArgv: argv };
  }
  const normalizedArgv = asJson
    ? [...head, "--json", ...tailFromDoubleDash]
    : [...head, ...tailFromDoubleDash];
  return { asJson, normalizedArgv };
}

function formatCliErrorItem(errItem: unknown): string {
  if (!errItem || typeof errItem !== "object") return String(errItem);
  const e = errItem as Record<string, unknown>;
  if (typeof e.message === "string" && e.message.trim().length > 0) {
    return e.message.trim();
  }
  switch (e._tag) {
    case "UnrecognizedOption":
      return `Unrecognized option '${String(e.option ?? "")}'.`;
    case "MissingOption":
      return `Missing required option '--${String(e.option ?? "")}'.`;
    case "MissingArgument":
      return `Missing required argument '<${String(e.argument ?? "")}>'.`;
    case "UnknownSubcommand":
      return `Unknown subcommand '${String(e.subcommand ?? "")}'.`;
    case "InvalidValue":
      return `Invalid value '${String(e.value ?? "")}' for '${String(e.option ?? e.argument ?? "argument")}'.`;
    default:
      return String(e._tag ?? errItem);
  }
}

function extractHiddenLegacyFlags(argv: ReadonlyArray<string>): {
  readonly strippedArgv: ReadonlyArray<string>;
  readonly hiddenFlags: HiddenLegacyCliFlags;
} {
  let subcmd = "";
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i]!;
    if (t === "--") break;
    if (t.startsWith("-") && t !== "-") {
      if (ROOT_VALUE_TAKING_FLAGS.has(t) && i + 1 < argv.length && argv[i + 1] !== "--") {
        i++;
      }
      continue;
    }
    subcmd = t;
    break;
  }
  if (subcmd !== "load" && subcmd !== "info") {
    return { strippedArgv: argv, hiddenFlags: DEFAULT_HIDDEN_LEGACY_FLAGS };
  }
  const stripped: string[] = [];
  let loadPathOnly = false;
  let infoPath = false;
  let infoFile: string | undefined;
  let infoFileMissingValue = false;
  let afterDD = false;
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i]!;
    if (tok === "--") {
      afterDD = true;
      stripped.push(tok);
      continue;
    }
    if (!afterDD && subcmd === "load") {
      if (tok === "--path-only" || tok === "--path-only=true") {
        loadPathOnly = true;
        if (argv[i + 1] === "true" || argv[i + 1] === "false") {
          loadPathOnly = argv[i + 1] === "true";
          i++;
        }
        continue;
      }
      if (tok === "--path-only=false" || tok === "--no-path-only") {
        loadPathOnly = false;
        continue;
      }
    }
    if (!afterDD && subcmd === "info") {
      if (tok === "--path" || tok === "--path=true") {
        infoPath = true;
        if (argv[i + 1] === "true" || argv[i + 1] === "false") {
          infoPath = argv[i + 1] === "true";
          i++;
        }
        continue;
      }
      if (tok === "--path=false" || tok === "--no-path") {
        infoPath = false;
        continue;
      }
      if (tok === "--file") {
        const next = argv[i + 1];
        if (next === undefined || next === "--" || next.startsWith("-")) {
          infoFileMissingValue = true;
        } else {
          infoFile = next;
          i++;
        }
        continue;
      }
      if (tok.startsWith("--file=")) {
        infoFile = tok.slice("--file=".length);
        continue;
      }
    }
    stripped.push(tok);
  }
  return {
    strippedArgv: stripped,
    hiddenFlags: { loadPathOnly, infoPath, infoFile, infoFileMissingValue },
  };
}

export function runCli(argv: ReadonlyArray<string>, options?: RunCliOptions) {
  const { cliArgv, passthroughArgs } = extractRunPassthroughArgv(argv);
  const { strippedArgv, hiddenFlags } = extractHiddenLegacyFlags(cliArgv);
  const { asJson, normalizedArgv } = normalizeCliArgvForJson(strippedArgv);
  const capturedUsage = {
    commandPath: ["ntn-skills"] as ReadonlyArray<string>,
    errors: [] as string[],
    implicitHelp: false,
  };

  const jsonPresenterLayer = asJson
    ? CliOutput.layerPresenter({
        present: (out) => {
          if (out._tag === "InvalidInvocation") {
            capturedUsage.commandPath = out.commandPath;
            capturedUsage.errors = out.errors.map(formatCliErrorItem);
            return Effect.void;
          }
          if (out._tag === "Help") {
            capturedUsage.commandPath = out.commandPath;
            if (out.reason !== "Requested") {
              capturedUsage.implicitHelp = true;
              capturedUsage.errors = [
                `Missing required subcommand for '${out.commandPath.join(" ")}'.`,
              ];
              return Effect.void;
            }
            const helpText = CliOutput.defaultFormatter({ colors: false }).formatHelpDoc(
              out.helpDoc,
            );
            return Console.log(
              JSON.stringify(
                {
                  ok: true,
                  command: out.commandPath.join(" "),
                  help: helpText.trimEnd(),
                },
                null,
                2,
              ),
            );
          }
          if (out._tag === "Version") {
            return Console.log(
              JSON.stringify(
                {
                  ok: true,
                  name: out.name,
                  version: out.version,
                },
                null,
                2,
              ),
            );
          }
          return Effect.void;
        },
      })
    : Layer.empty;

  const appLayer = Layer.mergeAll(
    NodeServices.layer,
    options?.coreLayer ?? makeCoreLiveLayer(),
    jsonPresenterLayer,
    passthroughArgs !== null ? Layer.succeed(RunPassthroughArgsPort, passthroughArgs) : Layer.empty,
    Layer.succeed(HiddenLegacyFlagsPort, hiddenFlags),
  );

  return Command.runWith(rootCommand, { version: BUNDLED_SKILL_VERSION })(normalizedArgv).pipe(
    Effect.provide(appLayer),
    Effect.catchCause((cause) => {
      const err = Cause.squash(cause);
      const tag = (err as { readonly _tag?: string } | null)?._tag;
      if (tag && DOMAIN_ERROR_TAGS.has(tag)) {
        const structured = formatStructuredCliError(err);
        process.exitCode = structured.exitCode;
        if (asJson) {
          return Console.log(JSON.stringify({ ok: false, error: structured }, null, 2));
        }
        const errLines = [
          `[${structured.tag}] ${structured.message}`,
          ...structured.details.map((d) => `  - ${d}`),
          ...structured.hints.map((h) => `Hint: ${h}`),
        ];
        return Console.error(errLines.join("\n"));
      }

      if (CliError.isCliError(err)) {
        process.exitCode = 2;
        if (!asJson) {
          return Effect.failCause(cause);
        }
        const errObj = err as unknown as {
          readonly errors?: ReadonlyArray<unknown>;
          readonly commandPath?: ReadonlyArray<string>;
        };
        const details =
          capturedUsage.errors.length > 0
            ? capturedUsage.errors
            : Array.isArray(errObj.errors) && errObj.errors.length > 0
              ? errObj.errors.map(formatCliErrorItem)
              : [formatCliErrorItem(err)];
        const cmdPath =
          capturedUsage.commandPath.length > 0
            ? capturedUsage.commandPath
            : Array.isArray(errObj.commandPath) && errObj.commandPath.length > 0
              ? errObj.commandPath
              : ["ntn-skills"];
        const usagePayload: StructuredCliErrorPayload = {
          code: "usage_error",
          tag: "UsageError",
          kind: "permanent",
          exitCode: 2,
          message: details[0] ?? "Invalid CLI invocation.",
          details,
          hints: [`${cmdPath.join(" ")} --help`],
        };
        return Console.log(JSON.stringify({ ok: false, error: usagePayload }, null, 2));
      }

      if (asJson) {
        process.exitCode = 1;
        const rawMsg =
          err instanceof Error
            ? err.message
            : err && typeof err === "object" && "message" in err
              ? String((err as { message: unknown }).message)
              : String(err);
        const internalPayload: StructuredCliErrorPayload = {
          code: "internal_error",
          tag: "UnexpectedError",
          kind: "internal_error",
          exitCode: 1,
          message: rawMsg || "Unexpected internal error.",
          details: [],
          hints: [],
        };
        return Console.log(JSON.stringify({ ok: false, error: internalPayload }, null, 2));
      }

      return Effect.failCause(cause);
    }),
  );
}
