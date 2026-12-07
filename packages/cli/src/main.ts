import { NodeServices } from "@effect/platform-node";
import {
  ConfigError,
  type ConfigFile,
  ConflictError,
  type ExportMode,
  type NotionPort,
  type PackArchiveFormat,
  type ScheduleExportTarget,
  type ScheduledJobKind,
  type SkillVisibility,
  StoreError,
  StorePort,
  type SyncReport,
  type UpstreamBatchReport,
  type UpstreamPort,
  abortWorkdirCommand,
  addSourceCommand,
  attachSkillsBatchCommand,
  classifyErrorExitCode,
  cleanWorkdirsCommand,
  createNewSkillCommand,
  createNewSkillsBatchCommand,
  detachSkillsBatchCommand,
  diffWorkdirCommand,
  doctorCommand,
  editOrPullSkillCommand,
  exportCommand,
  exportScheduleTemplateCommand,
  findSkillsCommand,
  infoSourceCommand,
  initLibraryCommand,
  installScheduleCommand,
  listSourcesCommand,
  listWorkdirsCommand,
  loadSkillCommand,
  makeCoreLiveLayer,
  matchesSourceFilter,
  migrateSkillsCommand,
  normalizeSkillSlug,
  packSkillCommand,
  pushOverwriteDirectoryCommand,
  pushWorkdirCommand,
  pushWorkdirsBatchCommand,
  removeSkillsBatchCommand,
  resetOverlayCommand,
  resolveEntrySourceInfo,
  resolveSkillLocalPaths,
  runScheduledJobCommand,
  setSkillMetaCommand,
  setSourceMetaCommand,
  splitScopedSkillTarget,
  statusCommand,
  statusScheduleCommand,
  summarizeTelemetry,
  syncCommand,
  syncSourceSkillsCommand,
  uninstallScheduleCommand,
  upstreamCheckOrApplyCommand,
  validateLocalPatchSyntax,
} from "@ntn-skills/core";
import { Console, Effect, Layer, Option } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import {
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

const jsonFlag = Flag.Boolean("json").pipe(
  Flag.withDescription("Output machine-readable JSON"),
  Flag.withDefault(false),
);

const libraryFlag = Flag.String("library").pipe(
  Flag.withDescription("Override target Notion Library root page UUID"),
  Flag.optional,
);

const DEFAULT_SELF_SKILL_REPO = "https://github.com/yoyooyooo/ntn-skills.git";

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
      `  - ${lp.openWorkdirs.length} unpushed edit workdir(s): ${wList} -> run 'ntn-skills push --pending' (or 'push <workdir>' / 'abort')`,
    );
  }
  if (lp.unmanagedLocalSkills.length > 0) {
    const uList = lp.unmanagedLocalSkills.map((u) => `${u.name} (${u.path})`).join(", ");
    pendingLines.push(
      `  - ${lp.unmanagedLocalSkills.length} local skill(s) not in Notion: ${uList} -> run 'ntn-skills new --pending --always' (or '--discoverable', preview with '--dry-run')`,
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
        "Export directory (repeatable or comma-separated; append :copy or :symlink per target, e.g. '${HOME}/agent-data/workflows:copy')",
      ),
      Flag.atLeast(0),
    ),
    mode: Flag.Literals("mode", ["symlink", "copy"]).pipe(
      Flag.withDescription(
        "Default export mode for targets without explicit :copy/:symlink suffix (default: symlink; use copy for Grok Box workflows)",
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
        for (const exp of res.exports) {
          const linkRes = yield* Effect.tryPromise(() =>
            installBundledSkill({
              destDir: exp.dir,
              storeRoot: store.paths.storeRoot,
              mode: exp.mode,
            }),
          ).pipe(Effect.result);
          if (linkRes._tag === "Success") {
            seededSelf = true;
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
    library: libraryFlag,
    json: jsonFlag,
  },
  (cfg) =>
    Effect.gen(function* () {
      const libOpt = Option.getOrUndefined(cfg.library);
      const report = yield* doctorCommand({ ...(libOpt ? { libraryId: libOpt } : {}) });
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
        const humanText = `${formatUpstreamReportHuman(upstreamSummary, false)}\n\n${formatSyncHuman(syncRep)}`;
        yield* printOut(cfg.json, { ...syncRep, upstream: upstreamSummary }, humanText);
        return;
      }

      const res = yield* syncCommand({
        ...(libOpt ? { libraryId: libOpt } : {}),
        full: cfg.full,
        dryRun: cfg.dryRun,
        dedupeWindowMs: cfg.dryRun || cfg.full || !cfg.coalesce ? 0 : 5_000,
      });
      yield* printOut(cfg.json, res, formatSyncHuman(res));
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
      const lines =
        items.length === 0
          ? "No matching skills in local catalog."
          : items
              .map((e) => {
                const srcSlug = resolveEntrySourceInfo(e).sourceSlug;
                const srcTag = srcSlug ? ` [src:${srcSlug}]` : "";
                return `[${e.visibility}] ${e.name}${srcTag} (${e.effectiveRev.slice(0, 8)}) — ${e.description.slice(0, 100)}`;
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
    refresh: Flag.Boolean("refresh").pipe(Flag.withDefault(false)),
    pathOnly: Flag.Boolean("path-only").pipe(Flag.withDefault(false)),
    library: libraryFlag,
    json: jsonFlag,
  },
  (cfg) =>
    Effect.gen(function* () {
      const lib = Option.getOrUndefined(cfg.library);
      const res = yield* loadSkillCommand({
        name: cfg.name,
        refresh: cfg.refresh,
        ...(lib ? { libraryId: lib } : {}),
      });
      if (cfg.pathOnly && !cfg.json) {
        yield* Console.log(res.storeDir);
        return;
      }
      const reqStr =
        Object.keys(res.requiresPaths).length > 0
          ? `\nRequires: ${Object.entries(res.requiresPaths)
              .map(([k, v]) => `${k}=${v}`)
              .join(", ")}`
          : "";
      yield* printOut(
        cfg.json,
        res,
        `Path: ${res.storeDir}\nSKILL.md: ${res.skillMarkdownPath}${reqStr}\n\n${res.skillMarkdown}`,
      );
    }),
).pipe(
  Command.withDescription(
    "Materialize a skill into immutable read-only store and print its real path & SKILL.md",
  ),
);

// 5. info
const infoCmd = Command.make(
  "info",
  {
    name: Argument.String("name"),
    path: Flag.Boolean("path").pipe(
      Flag.withDescription(
        "Print only the real local directory path (auto-materializes manual skills on demand)",
      ),
      Flag.withDefault(false),
    ),
    noMaterialize: Flag.Boolean("no-materialize").pipe(
      Flag.withDescription(
        "Inspect catalog metadata only without auto-materializing unmaterialized skills",
      ),
      Flag.withDefault(false),
    ),
    library: libraryFlag,
    json: jsonFlag,
  },
  (cfg) =>
    Effect.gen(function* () {
      if (cfg.path && cfg.noMaterialize) {
        return yield* Effect.fail(
          new ConfigError({
            message: "Cannot combine --path with --no-materialize.",
          }),
        );
      }
      const lib = Option.getOrUndefined(cfg.library);
      const store = yield* StorePort;
      const { scopedSource, skillName: skillPart, invalid } = splitScopedSkillTarget(cfg.name);
      if (invalid) {
        return yield* Effect.fail(
          new ConfigError({
            message: `Invalid skill target '${cfg.name}'. Expected '<skill>' or '<source>/<skill>' (if using '$source/skill' in a shell, quote with single quotes so '$source' is not expanded to empty).`,
          }),
        );
      }
      const scopedSrc = scopedSource || undefined;
      const findExactInPool = (pool: ReadonlyArray<(typeof items)[number]>) =>
        pool.find(
          (i) =>
            i.name.toLowerCase() === skillPart.toLowerCase() &&
            (!scopedSrc || matchesSourceFilter(i, scopedSrc)),
        ) ??
        pool.find(
          (i) =>
            normalizeSkillSlug(i.name) === normalizeSkillSlug(skillPart) &&
            (!scopedSrc || matchesSourceFilter(i, scopedSrc)),
        );
      const items = yield* findSkillsCommand({
        query: skillPart,
        ...(scopedSrc ? { source: scopedSrc } : {}),
        ...(lib ? { libraryId: lib } : {}),
      });
      let foundExact = findExactInPool(items);
      if (!foundExact) {
        const allProfileItems = yield* findSkillsCommand({
          query: skillPart,
          allProfiles: true,
          ...(scopedSrc ? { source: scopedSrc } : {}),
          ...(lib ? { libraryId: lib } : {}),
        });
        foundExact = findExactInPool(allProfileItems);
      }
      if (!foundExact && cfg.path) {
        const coldLoaded = yield* loadSkillCommand({
          name: cfg.name,
          ...(lib ? { libraryId: lib } : {}),
        });
        foundExact = coldLoaded.entry;
      }
      if (!foundExact) {
        yield* Console.error(`Skill '${cfg.name}' not found in local catalog.`);
        process.exitCode = 1;
        return;
      }
      let exact = foundExact;
      let materializeWarn: string | null = null;
      let localPaths = yield* Effect.promise(() => resolveSkillLocalPaths(store.paths, exact));
      if (!localPaths.storePath && (cfg.path || !cfg.noMaterialize)) {
        const loadEff = loadSkillCommand({
          name: cfg.name,
          skillId: exact.skillId,
          ...(lib ? { libraryId: lib } : {}),
        });
        if (cfg.path) {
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
      if (cfg.path && !cfg.json) {
        yield* Console.log(localPaths.storePath ?? "");
        return;
      }
      const srcInfo = resolveEntrySourceInfo(exact);
      const text = [
        `Name:           ${exact.name}`,
        `Skill ID:       ${exact.skillId}`,
        `Library ID:     ${exact.libraryId}`,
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
        `Store Path:     ${localPaths.storePath ?? "(not materialized — --no-materialize specified)"}`,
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
          storePath: localPaths.storePath,
          byNamePath: localPaths.byNamePath,
          bySourcePath: localPaths.bySourcePath,
        },
        text,
      );
    }),
).pipe(
  Command.withDescription(
    "Inspect skill provenance, effectiveRev, overlays, and local store/symlink paths (supports --path)",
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
    library: libraryFlag,
    json: jsonFlag,
  },
  (cfg) =>
    Effect.gen(function* () {
      const lib = Option.getOrUndefined(cfg.library);
      const rep = yield* statusCommand({
        days: cfg.days,
        ...(lib ? { libraryId: lib } : {}),
      });
      const lines = [
        `Library:      ${rep.libraryId}`,
        `Manifest:     ${rep.manifestPath}`,
        `Catalog:      ${rep.counts.totalEnabled} enabled skill(s) across ${rep.counts.sources} source(s) [always=${rep.counts.always}, discoverable=${rep.counts.discoverable}, manual=${rep.counts.manual}]`,
        `Draft Buffer: ${rep.drafts.total} Notion-native skill(s)${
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
    "Show Visibility distribution, draft buffer, active upstream overlays, and on-demand load frequency",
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
    library: libraryFlag,
    json: jsonFlag,
  },
  (cfg) =>
    Effect.gen(function* () {
      const lib = Option.getOrUndefined(cfg.library);
      const res = yield* editOrPullSkillCommand({
        name: cfg.name,
        ...(lib ? { libraryId: lib } : {}),
      });
      yield* printOut(cfg.json, res, res.workdir);
    }),
).pipe(
  Command.withDescription(
    "Pull latest remote skill tree into an isolated work/<name>-<id>/ workspace",
  ),
);

const pullCmd = Command.make(
  "pull",
  {
    name: Argument.String("name"),
    dir: Argument.String("dir").pipe(Argument.optional),
    clean: Flag.Boolean("clean").pipe(
      Flag.withDescription(
        "Export clean synthesized file tree (no .ntn-skill.json, removes stale files) for committing into a Git repo",
      ),
      Flag.withDefault(false),
    ),
    bakePatch: Flag.Boolean("bake-patch").pipe(
      Flag.withDescription(
        "Bake active Local Patch rules directly into exported SKILL.md (with --clean)",
      ),
      Flag.withDefault(false),
    ),
    library: libraryFlag,
    json: jsonFlag,
  },
  (cfg) =>
    Effect.gen(function* () {
      const targetDir = Option.getOrUndefined(cfg.dir);
      const lib = Option.getOrUndefined(cfg.library);
      const res = yield* editOrPullSkillCommand({
        name: cfg.name,
        ...(targetDir ? { targetDir } : {}),
        ...(cfg.clean ? { clean: true } : {}),
        ...(cfg.bakePatch ? { bakePatch: true } : {}),
        ...(lib ? { libraryId: lib } : {}),
      });
      yield* printOut(cfg.json, res, res.workdir);
    }),
).pipe(
  Command.withDescription(
    "Pull latest remote skill tree into an explicit directory (--clean for Git repo checkout) or isolated workdir",
  ),
);

// 8. diff
const diffCmd = Command.make(
  "diff",
  {
    workdir: Argument.String("workdir"),
    remote: Flag.Boolean("remote").pipe(Flag.withDefault(false)),
    json: jsonFlag,
  },
  (cfg) =>
    Effect.gen(function* () {
      const res = yield* diffWorkdirCommand({ workdir: cfg.workdir, remote: cfg.remote });
      const lines: string[] = [`Workdir: ${res.workdir} (skill: ${res.skillName})`];
      if (res.descriptionChanged) {
        lines.push(
          `  description: '${res.descriptionChanged.from}' -> '${res.descriptionChanged.to}'`,
        );
      }
      if (res.items.length === 0 && !res.descriptionChanged) {
        lines.push("  (clean — no local changes)");
      } else {
        for (const it of res.items) {
          lines.push(
            `  [${it.change}] ${it.path} -> ${it.plannedAction}${it.executable ? " (+x)" : ""}`,
          );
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
        "Overwrite an existing Notion skill directly from a plain local directory without .ntn-skill.json (preserves source dir)",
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
      const toOpt = Option.getOrUndefined(cfg.to)?.trim() || undefined;
      const libOpt = Option.getOrUndefined(cfg.library);
      const excludeList = splitMulti(cfg.exclude);
      const isOverwriteMode = Boolean(cfg.overwrite || toOpt);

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
          lines.push(
            `[dry-run] Overwrite preview for '${res.targetSkillName}' (${res.targetSkillId}) from ${res.dir}: updatedMain=${res.updatedMain}, updatedFiles=${res.updatedFiles}, willSetCustomMain=${res.willSetCustomMain} (source directory preserved)${lockSuffix}`,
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
        } else {
          lines.push(
            `Overwrote '${res.targetSkillName}' (${res.targetSkillId}) from ${res.dir} (files=${res.updatedFiles}, main=${res.updatedMain}, rev=${res.newRevision ?? "none"}, sourceDirPreserved=true)${lockSuffix}`,
          );
        }
        yield* printOut(cfg.json, res, lines.join("\n"));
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
        });
        yield* printOut(
          cfg.json,
          res,
          res.dryRun
            ? `[dry-run] Skill '${res.skillName}': updatedFiles=${res.updatedFiles}, updatedMain=${res.updatedMain} (workdir retained)`
            : `Pushed '${res.skillName}' (files=${res.updatedFiles}, main=${res.updatedMain}, rev=${res.newRevision ?? "none"}, workdirCleaned=${res.workdirCleaned})`,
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
        lines.push(
          `  [ok] ${item.skillName}: files=${item.updatedFiles}, main=${item.updatedMain}, rev=${item.newRevision ?? "none"}, cleaned=${item.workdirCleaned}`,
        );
      }
      for (const sk of res.skipped) {
        lines.push(`  [skip] ${sk.skillName ?? sk.workdir}: ${sk.reason}`);
      }
      for (const fl of res.failed) {
        lines.push(`  [fail] ${fl.skillName ?? fl.workdir} (${fl.code}): ${fl.error}`);
      }
      yield* printOut(cfg.json, res, lines.join("\n"));
      if (res.failed.length > 0) {
        process.exitCode = 2;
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
    workdir: Argument.String("workdir"),
    json: jsonFlag,
  },
  (cfg) =>
    Effect.gen(function* () {
      const trashed = yield* abortWorkdirCommand(cfg.workdir);
      yield* printOut(cfg.json, { trashed }, `Moved workdir to system trash: ${trashed}`);
    }),
).pipe(Command.withDescription("Discard an edit workdir by moving it to the system trash"));

const workListCmd = Command.make("list", { json: jsonFlag }, (cfg) =>
  Effect.gen(function* () {
    const items = yield* listWorkdirsCommand();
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
    json: jsonFlag,
  },
  (cfg) =>
    Effect.gen(function* () {
      const cleaned = yield* cleanWorkdirsCommand(cfg.days);
      yield* printOut(
        cfg.json,
        { cleaned },
        `Cleaned ${cleaned.length} orphan workdir(s) older than ${cfg.days} day(s).`,
      );
    }),
);

const workCmd = Command.make("work").pipe(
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
        yield* printOut(
          cfg.json,
          res,
          `Created native skill '${res.name}' (${res.skillId}, visibility=${res.visibility}), uploaded ${res.uploadedFiles} supporting file(s)${adoptNote}.`,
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
        ...(adoptOpt !== undefined ? { adopt: adoptOpt } : {}),
        dryRun: cfg.dryRun,
        ...(lib ? { libraryId: lib } : {}),
      });

      const lines: string[] = [
        res.dryRun
          ? `[dry-run] New skill preview: ready=${res.created.length}, skipped=${res.skipped.length}, blocked/failed=${res.failed.length} (no Notion or local changes)`
          : `Batch new complete: created=${res.created.length}, skipped=${res.skipped.length}, failed=${res.failed.length}, synced=${res.synced}`,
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
      }
      for (const sk of res.skipped) {
        const tgt = sk.target ? ` -> ${sk.target}` : "";
        lines.push(`  [skip] ${sk.name} (${sk.reason}${tgt}) <- ${sk.dir}`);
      }
      for (const fl of res.failed) {
        const tag = fl.blocked ? "blocked" : fl.conflict ? "conflict" : "fail";
        lines.push(`  [${tag}] ${fl.name ?? fl.dir}: ${fl.error}`);
      }
      yield* printOut(cfg.json, res, lines.join("\n"));
      if (res.failed.length > 0) {
        process.exitCode = 2;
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
    addProfile: Flag.String("add-profile").pipe(Flag.atLeast(0)),
    rmProfile: Flag.String("rm-profile").pipe(Flag.atLeast(0)),
    addScene: Flag.String("add-scene").pipe(Flag.atLeast(0)),
    rmScene: Flag.String("rm-scene").pipe(Flag.atLeast(0)),
    require: Flag.String("require").pipe(Flag.atLeast(0)),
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
        "Set Local Patch materialization rules (@replace, @replace-all, @prepend, @append)",
      ),
      Flag.optional,
    ),
    clearPatch: Flag.Boolean("clear-patch").pipe(
      Flag.withDescription("Clear Local Patch rules"),
      Flag.withDefault(false),
    ),
    library: libraryFlag,
    json: jsonFlag,
  },
  (cfg) =>
    Effect.gen(function* () {
      const lib = Option.getOrUndefined(cfg.library);
      const visOpt = Option.getOrUndefined(cfg.visibility);
      const enable = cfg.enable ? true : cfg.disable ? false : undefined;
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
        ...(visibility !== undefined ? { visibility } : {}),
        addProfiles: splitMulti(cfg.addProfile),
        rmProfiles: splitMulti(cfg.rmProfile),
        addScenes: splitMulti(cfg.addScene),
        rmScenes: splitMulti(cfg.rmScene),
        ...(reqs.length > 0 ? { requireNames: reqs } : {}),
        ...(descOpt !== undefined ? { description: descOpt } : {}),
        ...(cfg.resetDescription ? { resetDescription: true } : {}),
        ...(patchOpt !== undefined ? { localPatch: patchOpt } : {}),
        ...(cfg.clearPatch ? { clearPatch: true } : {}),
        ...(lib ? { libraryId: lib } : {}),
      });
      const warnSuffix =
        res.warnings && res.warnings.length > 0
          ? `\nWarnings:\n${res.warnings.map((w) => `  - ${w}`).join("\n")}`
          : "";
      yield* printOut(
        cfg.json,
        res,
        `Updated metadata for ${res.updatedSkills.length} skill(s): ${res.updatedSkills.join(", ")}${warnSuffix}`,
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
        Flag.withDescription(
          "Target local Git repository checkout path (e.g. ~/Documents/code/personal/my-skills)",
        ),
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
        if (!res.dryRun && res.prMode && !res.alreadyUpToDate) {
          const srcLabel = res.targetSourceName ?? "<source>";
          const roundtripItems = res.items.filter((i) => i.transition === "roundtrip");
          const attachItems = res.items.filter((i) => i.transition !== "roundtrip");
          const hasCrossRepo = attachItems.some((i) => i.transition === "cross_repo");
          if (roundtripItems.length > 0) {
            lines.push(
              `  Next (after PR merges into ${res.prBase}): ntn-skills upstream apply "${srcLabel}" </dev/null`,
            );
          }
          if (attachItems.length > 0) {
            lines.push(
              `  Next (after PR merges into ${res.prBase}): ntn-skills attach ${attachItems.map((i) => i.skillName).join(" ")} --source "${srcLabel}" --clear-patches${hasCrossRepo ? " --rm-from-repo <old-repo> --push" : ""} </dev/null`,
            );
          }
        }
        yield* printOut(cfg.json, res, lines.join("\n"));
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
      const fromRepo = Option.getOrUndefined(cfg.fromRepo);
      const msg = Option.getOrUndefined(cfg.message);
      const nameList = splitMulti(cfg.names);
      const isSimpleSingle =
        nameList.length === 1 &&
        !cfg.rmFromRepo &&
        !fromRepo &&
        !cfg.push &&
        !cfg.archive &&
        !cfg.dryRun;

      const batchRes = yield* removeSkillsBatchCommand({
        names: nameList,
        rmFromRepo: cfg.rmFromRepo,
        ...(fromRepo ? { fromRepoDir: fromRepo } : {}),
        push: cfg.push,
        ...(msg ? { commitMessage: msg } : {}),
        archive: cfg.archive,
        dryRun: cfg.dryRun,
        ...(lib ? { libraryId: lib } : {}),
      });

      if (isSimpleSingle) {
        const one = batchRes.items[0]!;
        const hint = batchRes.ownedRepoHints[0];
        const hintText = hint
          ? `\nHint: '${one.skillName}' belongs to your owned local upstream repository '${hint.sourceName}' (${hint.localRepoDir}). Run 'ntn-skills rm "${one.skillName}" --rm-from-repo --push' to delete it from Git and Notion Trash in one step.`
          : "";
        yield* printOut(
          cfg.json,
          {
            removed: one.skillName,
            ...(hint ? { ownedRepoHint: hint } : {}),
          },
          `Retired skill '${one.skillName}' and withdrew local exports.${hintText}`,
        );
        return;
      }

      const commitsSummary = Object.values(batchRes.pushedRepoCommits)
        .map((sha) => sha.slice(0, 12))
        .join(", ");
      const header = batchRes.dryRun
        ? `[dry-run] Remove preview for ${batchRes.items.length} skill(s):`
        : `Processed removal for ${batchRes.items.length} skill(s)${commitsSummary ? ` (pushedCommit=${commitsSummary})` : ""}:`;
      const rows = batchRes.items.map(
        (it) =>
          `  [${batchRes.dryRun ? "plan" : "ok"}] ${it.skillName}: notion=${it.action}${it.archivedSupportingFiles > 0 ? ` (files->Trash=${it.archivedSupportingFiles})` : ""}${it.removedRepoDir ? `, removedRepoDir=${it.removedRepoDir}` : ""}`,
      );
      const hintRows = batchRes.ownedRepoHints.map(
        (h) =>
          `  Hint: '${h.skillName}' belongs to owned repo '${h.sourceName}' (${h.localRepoDir}); add '--rm-from-repo --push' for bilateral Git + Notion Trash removal.`,
      );
      yield* printOut(cfg.json, batchRes, [header, ...rows, ...hintRows].join("\n"));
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
    ref: Flag.String("ref").pipe(Flag.withDefault("main")),
    policy: Flag.Literals("policy", ["track", "pinned", "manual"]).pipe(Flag.withDefault("track")),
    root: Flag.String("root").pipe(Flag.optional),
    visibility: Flag.Literals("visibility", ["always", "discoverable", "manual"]).pipe(
      Flag.withDescription("Initial Visibility for discovered skills (default: manual)"),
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
      const rt = Option.getOrUndefined(cfg.root);
      const lib = Option.getOrUndefined(cfg.library);
      const visOpt = Option.getOrUndefined(cfg.visibility);
      const vis: SkillVisibility | undefined =
        visOpt ?? (cfg.always ? "always" : cfg.discoverable ? "discoverable" : undefined);
      const profList = splitMulti(cfg.profiles);
      const scList = splitMulti(cfg.scenes);
      const res = yield* addSourceCommand({
        repoUrl: cfg.repoUrl,
        ...(nm ? { name: nm } : {}),
        ref: cfg.ref,
        policy: cfg.policy,
        ...(rt ? { rootPrefix: rt } : {}),
        ...(vis ? { visibility: vis } : {}),
        ...(profList.length > 0 ? { profiles: profList } : {}),
        ...(scList.length > 0 ? { scenes: scList } : {}),
        ...(lib ? { libraryId: lib } : {}),
      });
      yield* printOut(
        cfg.json,
        res,
        `Added source '${res.source.name}' @ ${res.source.pinnedCommit.slice(0, 12)}, registered ${res.registeredSkills.length} skill(s): ${res.registeredSkills.join(", ")}`,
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
        'Set or clear persisted Root Prefix subpath(s) on Notion Source (comma-separated; pass "" to clear)',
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
    root: Flag.String("root").pipe(Flag.optional),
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
      const profList = splitMulti(cfg.profiles);
      const res = yield* syncSourceSkillsCommand({
        sourceQuery: cfg.source,
        ...(rt !== undefined ? { rootPrefix: rt } : {}),
        prune: cfg.prune,
        dryRun: cfg.dryRun,
        updatePinned: cfg.updatePinned,
        includeRetired: cfg.includeRetired,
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

const sourceCmd = Command.make("source").pipe(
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
  const skillCounters: string[] = [];
  if (rep.addedSkillsCount > 0) skillCounters.push(`+${rep.addedSkillsCount} added`);
  if (rep.updatedSkillsCount > 0) skillCounters.push(`~${rep.updatedSkillsCount} updated`);
  if (rep.retiredSkillsCount > 0) skillCounters.push(`-${rep.retiredSkillsCount} retired`);
  if (rep.relocatedSkillsCount > 0) skillCounters.push(`${rep.relocatedSkillsCount} relocated`);
  if (rep.skippedExistingCount > 0)
    skillCounters.push(`${rep.skippedExistingCount} skippedExisting`);
  if (rep.skippedRetiredCount > 0) skillCounters.push(`${rep.skippedRetiredCount} skippedRetired`);
  const skillsTag = skillCounters.length > 0 ? ` [${skillCounters.join(", ")}]` : "";
  const header = `Upstream ${rep.mode} (${rep.libraryId}): candidates=${rep.totalCandidates}${pinnedTag}, checked=${rep.checked}, upToDate=${rep.upToDate}, applied=${rep.applied}, skippedLimit=${rep.skippedLimit}, failed=${rep.failed}, exit=${rep.recommendedExitCode} (${rep.durationMs}ms)${skillsTag}`;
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
    const base = `  [${r.status}] ${r.sourceName}: ${r.currentCommit.slice(0, 12) || "none"} -> ${r.latestCommit.slice(0, 12) || "none"}${summaryPart}${r.error ? ` — ERROR: ${r.error}` : ""}`;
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

const upstreamCmd = Command.make("upstream").pipe(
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

const scheduleCmd = Command.make("schedule").pipe(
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

const rootCommand = Command.make("ntn-skills").pipe(
  Command.withDescription(
    "Notion 3-table skill control-plane synchronizer & local-native CLI (v2)",
  ),
  Command.withSubcommands([
    initCmd,
    doctorCmd,
    skillCmd,
    mcpCmd,
    syncCmd,
    findCmd,
    loadCmd,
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

export function runCli(argv: ReadonlyArray<string>, options?: RunCliOptions) {
  const appLayer = Layer.mergeAll(NodeServices.layer, options?.coreLayer ?? makeCoreLiveLayer());
  return Command.runWith(rootCommand, { version: BUNDLED_SKILL_VERSION })(argv).pipe(
    Effect.provide(appLayer),
    Effect.catch((err) => {
      const tag = (err as { readonly _tag?: string } | null)?._tag;
      if (!tag || !DOMAIN_ERROR_TAGS.has(tag)) {
        return Effect.fail(err);
      }
      const code = classifyErrorExitCode(err);
      const msg =
        err && typeof err === "object" && "message" in err
          ? String((err as { readonly message: unknown }).message)
          : String(err);
      process.exitCode = code;
      return Console.error(`[${tag}] ${msg}`);
    }),
  );
}
