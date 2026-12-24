import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as nodePath from "node:path";
import { pathToFileURL } from "node:url";
import { Effect } from "effect";
import {
  type AuthError,
  ConfigError,
  ConflictError,
  NotFoundError,
  type NotionApiError,
  StoreError,
  UpstreamError,
} from "../domain/errors.ts";
import {
  type ConfigFile,
  type FileRecord,
  type LibrarySnapshotState,
  type MaterializedFile,
  type SkillRecord,
  type SourcePolicy,
  type SourceRecord,
  getConfiguredLocalUpstreams,
} from "../domain/models.ts";
import {
  type ParsedGitPrRemote,
  applyAuthoritativeFrontmatter,
  assertWritableConfigOrFail,
  collectSkillRecordDirectAliases,
  computeRequiresClosure,
  computeSubtreeDigest,
  expandRootPrefixForPaths,
  extractFileUrlPath,
  extractSubtreeDigestFromRevision,
  formatSupersededByDescription,
  isSkillAndSourceEnabled,
  isValidSkillSlug,
  libShortHash,
  normalizeGitRemoteUrl,
  normalizeOverlayFiles,
  normalizeRepoIdentity,
  normalizeRootPrefixSpec,
  normalizeSkillSlug,
  normalizeUuid,
  parseGitRemoteForPr,
  parseSkillFrontmatter,
  resolveStrictScopeOrFail,
  sha256Hex,
  updateLocalPatchAliases,
} from "../domain/policy.ts";
import { isNotionMarkdownEquivalent } from "../notion/markdown-blocks.ts";
import { NotionPort } from "../notion/notion-client.ts";
import {
  type StorePaths,
  StorePort,
  assertTestModeSafeTargetPath,
  isStrictDescendantPath,
  moveToSystemTrash,
  removeInternalCachePath,
  resolveHomePath,
} from "../store/store.ts";
import { resolveConfiguredExports, resolveOverlayBytes, syncCommand } from "../sync/sync-engine.ts";
import {
  type SkillReverseReferenceHit,
  auditSkillReverseReferencesOffline,
} from "../sync/workbench-audit.ts";
import {
  type DiscoveredRepoSkill,
  UpstreamPort,
  buildGitSubprocessEnv,
  hasGitUrlScopedProxy,
  isRepoSkillMarkdownPathAllowed,
  shouldBypassProxyForUrl,
} from "../upstream/upstream.ts";
import {
  advanceSourcePinWithSiblingReconcile,
  bakeLocalPatchPreservingFrontmatter,
  encodeSupportingFileEffect,
  findSkillOrFail,
  findSourceOrFail,
  formatQualifiedSkillCandidate,
  getSkillFilesHydrated,
  inspectAdoptTargetSafety,
  loadSyncedLibrary,
  loadTableMetadataLibrary,
  makeRevisionStamp,
  normalizeSourcePathKey,
  retainUnabsorbedLocalPatchAliases,
} from "./edit-engine.ts";
import { isLocalUpstreamSentinelSkill } from "./local-upstreams.ts";
import {
  type BlockedSkillFile,
  assertNoBlockedSkillFiles,
  classifySensitiveFile,
  scanLocalSkillDirectory,
} from "./skill-dir-scan.ts";

export { type ParsedGitPrRemote, normalizeRepoIdentity, parseGitRemoteForPr };

const MIGRATE_CONCURRENCY = 3;

function isInsideAppBundlePath(targetPath: string): boolean {
  const normalized = targetPath.replace(/\\/g, "/");
  if (/(?:^|\/)Applications\/[^/]+\.app(?:\/|$)/i.test(normalized)) return true;
  if (/(?:^|\/)[^/]+\.app\/Contents(?:\/|$)/i.test(normalized)) return true;
  return false;
}

function pathsOverlapOrEqual(pathA: string, pathB: string): boolean {
  return (
    pathA === pathB ||
    pathA.startsWith(`${pathB}${nodePath.sep}`) ||
    pathB.startsWith(`${pathA}${nodePath.sep}`)
  );
}

async function findReadonlyLocalUpstreamPathConflict(
  config: ConfigFile,
  rawCandidatePath: string,
  flagLabel: string,
  allowAncestorContainer = false,
): Promise<ConflictError | null> {
  const resolved = resolveHomePath(rawCandidatePath);
  const real = await fsp.realpath(resolved).catch(() => resolved);
  if (isInsideAppBundlePath(resolved) || isInsideAppBundlePath(real)) {
    return new ConflictError({
      kind: "readonly_upstream",
      message: `Refusing ${flagLabel} '${resolved}': application bundle (.app) paths are read-only and never accept reverse repository writes or deletions.`,
    });
  }
  for (const lu of getConfiguredLocalUpstreams(config)) {
    if (lu.enabled === false || !lu.readonly) continue;
    const luAbs = resolveHomePath(lu.dir);
    const luReal = await fsp.realpath(luAbs).catch(() => luAbs);
    const candVars = [resolved, real];
    const luVars = [luAbs, luReal];
    const hitsDirect = candVars.some((c) =>
      luVars.some((l) => c === l || c.startsWith(`${l}${nodePath.sep}`)),
    );
    const hitsAncestor =
      !allowAncestorContainer &&
      candVars.some((c) => luVars.some((l) => pathsOverlapOrEqual(c, l)));
    if (hitsDirect || hitsAncestor) {
      return new ConflictError({
        kind: "readonly_upstream",
        message: `Refusing ${flagLabel} '${resolved}': directory is protected by read-only local_upstreams entry '${lu.dir}' (readonly: true). Reverse repository writes and deletions are blocked.`,
      });
    }
  }
  return null;
}

function assertNotReadonlyUpstreamPathEffect(
  config: ConfigFile,
  rawCandidatePath: string,
  flagLabel: string,
  allowAncestorContainer = false,
): Effect.Effect<void, ConflictError> {
  return Effect.gen(function* () {
    const conflict = yield* Effect.promise(() =>
      findReadonlyLocalUpstreamPathConflict(
        config,
        rawCandidatePath,
        flagLabel,
        allowAncestorContainer,
      ),
    );
    if (conflict) {
      return yield* Effect.fail(conflict);
    }
  });
}

function runSubprocessCmd(
  bin: string,
  args: ReadonlyArray<string>,
  cwd: string,
  bypassProxy = false,
  extraEnv?: Readonly<Record<string, string>>,
): Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolve, reject) => {
    const env = buildGitSubprocessEnv(bypassProxy, extraEnv);
    const child = spawn(bin, [...args], {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    child.stdout.on("data", (d) => outChunks.push(Buffer.from(d)));
    child.stderr.on("data", (d) => errChunks.push(Buffer.from(d)));
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({
        code: code ?? 1,
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: Buffer.concat(errChunks).toString("utf8"),
      });
    });
  });
}

async function runGitCmd(
  args: ReadonlyArray<string>,
  cwd: string,
  bypassProxy = false,
  remoteUrl?: string,
): Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }> {
  const preserveUrlProxy =
    bypassProxy && remoteUrl ? await hasGitUrlScopedProxy(remoteUrl, cwd) : false;
  const gitPrefix =
    bypassProxy && !preserveUrlProxy
      ? ["-c", "http.proxy=", "-c", "https.proxy=", "-c", "gc.auto=0"]
      : ["-c", "gc.auto=0"];
  return runSubprocessCmd("git", [...gitPrefix, ...args], cwd, bypassProxy);
}

export function normalizePrUrlForOrigin(rawGhOutput: string, originUrl: string): string {
  const matches = [...rawGhOutput.matchAll(/https?:\/\/\S+/gi)].map((m) => m[0]!);
  const extracted = (matches.length > 0 ? matches[matches.length - 1]! : rawGhOutput).trim();
  if (!extracted) return "";
  const parsedRemote = parseGitRemoteForPr(originUrl);
  if (
    (parsedRemote?.scheme === "https" || parsedRemote?.scheme === "ssh") &&
    parsedRemote.originOrigin &&
    /^http:\/\//i.test(extracted)
  ) {
    try {
      const prUrl = new URL(extracted);
      const escapedRepo = parsedRemote.ownerRepo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const samePullPathRe = new RegExp(`^/${escapedRepo}/pulls?/\\d+(?:/.*)?$`, "i");
      if (samePullPathRe.test(prUrl.pathname)) {
        return `${parsedRemote.originOrigin}${prUrl.pathname}${prUrl.search}${prUrl.hash}`;
      }
    } catch {
      // keep extracted URL as-is
    }
  }
  return extracted;
}

function formatCompactUtcTimestamp(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
}

function assertSafeSubpath(repoRoot: string, relSubpath: string): string {
  const resolvedRoot = nodePath.resolve(repoRoot);
  const cleanRel = normalizeSourcePathKey(relSubpath);
  if (
    !cleanRel ||
    cleanRel === "." ||
    cleanRel.startsWith("..") ||
    cleanRel.split("/").some((seg) => seg === ".." || seg === ".git")
  ) {
    throw new ConfigError({
      path: relSubpath,
      message: `Unsafe or root-level repository subpath '${relSubpath}'; refusing directory-level operation.`,
    });
  }
  const resolvedFull = nodePath.resolve(resolvedRoot, cleanRel);
  if (resolvedFull === resolvedRoot || !resolvedFull.startsWith(`${resolvedRoot}${nodePath.sep}`)) {
    throw new ConfigError({
      path: resolvedFull,
      message: `Path '${resolvedFull}' escapes repository root '${resolvedRoot}'.`,
    });
  }
  return resolvedFull;
}

/**
 * Headless TCC-safe Git subdirectory removal (zero ~/.Trash / /usr/bin/trash calls).
 * Caller MUST verify Git working tree cleanliness beforehand via assertGitPathsCleanEffect.
 */
export async function removeGitTrackedSubdirSafely(
  repoRoot: string,
  relSubpath: string,
): Promise<string | null> {
  const candidateAbs = assertSafeSubpath(repoRoot, relSubpath);
  const lst = await fsp.lstat(candidateAbs).catch(() => null);
  if (!lst) return null;
  if (lst.isSymbolicLink() || !lst.isDirectory()) {
    throw new ConfigError({
      path: candidateAbs,
      message: `Refusing to remove symlink or non-directory repository subpath '${candidateAbs}'.`,
    });
  }
  const [realRepoRoot, realTarget] = await Promise.all([
    fsp.realpath(nodePath.resolve(repoRoot)),
    fsp.realpath(candidateAbs),
  ]);
  if (
    !realTarget ||
    realTarget === realRepoRoot ||
    !realTarget.startsWith(`${realRepoRoot}${nodePath.sep}`) ||
    realTarget
      .slice(realRepoRoot.length + 1)
      .split(nodePath.sep)
      .includes(".git")
  ) {
    throw new ConfigError({
      path: candidateAbs,
      message: `Resolved realpath '${realTarget}' escapes repository root '${realRepoRoot}'.`,
    });
  }
  await removeInternalCachePath(realTarget);
  return candidateAbs;
}

function synthesizeCleanSkillTree(args: {
  readonly skill: SkillRecord;
  readonly source: SourceRecord | null;
  readonly bakePatch: boolean;
  readonly filesDs: string;
  readonly knownFiles?: Readonly<Record<string, FileRecord>> | null;
}): Effect.Effect<
  Map<string, MaterializedFile>,
  NotionApiError | AuthError | UpstreamError | StoreError,
  NotionPort | UpstreamPort
> {
  return Effect.gen(function* () {
    const notion = yield* NotionPort;
    const upstream = yield* UpstreamPort;

    const tree = new Map<string, MaterializedFile>();
    let upstreamMainMd = "";

    if (args.source) {
      const pinned =
        args.source.pinnedCommit ||
        (yield* upstream.resolveHeadCommit(args.source.repoUrl, args.source.ref));
      const sub = yield* upstream.fetchSubtree({
        repoUrl: args.source.repoUrl,
        commitSha: pinned,
        sourcePath: args.skill.sourcePath || ".",
      });
      for (const f of sub) {
        if (f.path === "SKILL.md") {
          upstreamMainMd = new TextDecoder().decode(f.bytes);
        } else {
          tree.set(f.path, f);
        }
      }
    }

    const [liveFiles, liveBody] = yield* Effect.all([
      getSkillFilesHydrated({
        filesDs: args.filesDs,
        skillId: args.skill.id,
        ...(args.knownFiles !== undefined ? { knownFiles: args.knownFiles } : {}),
      }),
      !args.source || args.skill.customMain
        ? notion.readSkillBody(args.skill.id)
        : Effect.succeed({
            rawMarkdown: upstreamMainMd,
            upstreamFilesPageId: null,
            lastEditedTime: "",
          }),
    ]);

    for (const ov of normalizeOverlayFiles(liveFiles)) {
      if (ov.status === "delete") {
        tree.delete(ov.path);
        continue;
      }
      const bytes = yield* resolveOverlayBytes(ov);
      const executable = ov.executable || ov.path.toLowerCase().endsWith(".sh");
      tree.set(ov.path, { path: ov.path, bytes, executable });
    }

    const rawMain = !args.source || args.skill.customMain ? liveBody.rawMarkdown : upstreamMainMd;
    const preBakedMain =
      args.bakePatch && args.skill.localPatch?.trim()
        ? bakeLocalPatchPreservingFrontmatter(rawMain, args.skill.localPatch)
        : rawMain;
    const synthesizedMain = applyAuthoritativeFrontmatter(
      preBakedMain,
      args.skill.name,
      args.skill.description,
    );
    tree.set("SKILL.md", {
      path: "SKILL.md",
      bytes: new TextEncoder().encode(synthesizedMain),
      executable: false,
    });

    return tree;
  });
}

async function writeCleanSkillTreeToDir(
  destDir: string,
  tree: ReadonlyMap<string, MaterializedFile>,
  opts?: { readonly ephemeralWorktree?: boolean },
): Promise<number> {
  let removedStale = 0;
  void opts;
  const lst = await fsp.lstat(destDir).catch(() => null);
  if (lst?.isSymbolicLink()) {
    throw new ConfigError({
      path: destDir,
      message: `Refusing to write skill tree into symlinked destination '${destDir}'.`,
    });
  }
  if (lst?.isDirectory()) {
    const existingScan = await scanLocalSkillDirectory(destDir);
    for (const oldRel of existingScan.files.keys()) {
      if (!tree.has(oldRel)) {
        await removeInternalCachePath(nodePath.join(destDir, oldRel));
        removedStale++;
      }
    }
    const workMeta = nodePath.join(destDir, ".ntn-skill.json");
    if (
      await fsp
        .lstat(workMeta)
        .then(() => true)
        .catch(() => false)
    ) {
      await removeInternalCachePath(workMeta);
    }
  }
  await fsp.mkdir(destDir, { recursive: true });
  for (const f of tree.values()) {
    const targetFile = nodePath.join(destDir, f.path);
    await fsp.mkdir(nodePath.dirname(targetFile), { recursive: true });
    await fsp.writeFile(targetFile, f.bytes);
    await fsp.chmod(targetFile, f.executable ? 0o755 : 0o644);
  }
  return removedStale;
}

// ============================================================================
// 1. Enhanced Batch Attach (with --all-matching & --clear-patches)
// ============================================================================

export interface AttachSkillItemResult {
  readonly skillId: string;
  readonly skillName: string;
  readonly sourceId: string;
  readonly sourceName: string;
  readonly sourcePath: string;
  readonly commitSha: string;
  readonly archivedFiles: number;
  readonly remainingOverrides: number;
  readonly customMain: boolean;
  readonly clearedPatches: boolean;
  readonly oldSourceId?: string | null;
  readonly oldSourcePath?: string;
  readonly removedOldRepoDir?: string | null;
}

export interface AttachSkillsBatchReport {
  readonly dryRun?: boolean;
  readonly sourceId: string;
  readonly sourceName: string;
  readonly commitSha: string;
  readonly pushedOldRepoCommit?: string | null;
  readonly attached: ReadonlyArray<AttachSkillItemResult>;
}

export function attachSkillsBatchCommand(args: {
  readonly names?: ReadonlyArray<string>;
  readonly sourceQuery: string;
  readonly sourcePath?: string;
  readonly allMatching?: boolean;
  readonly clearPatches?: boolean;
  readonly rmFromRepoDir?: string;
  readonly push?: boolean;
  readonly commitMessage?: string;
  readonly dryRun?: boolean;
  readonly libraryId?: string;
}): Effect.Effect<
  AttachSkillsBatchReport,
  | ConfigError
  | NotFoundError
  | ConflictError
  | NotionApiError
  | AuthError
  | UpstreamError
  | StoreError,
  NotionPort | StorePort | UpstreamPort
> {
  return Effect.gen(function* () {
    const notion = yield* NotionPort;
    const store = yield* StorePort;
    const upstream = yield* UpstreamPort;
    const preflightCfg = yield* store.readConfig().pipe(Effect.catch(() => Effect.succeed(null)));
    yield* assertWritableConfigOrFail(preflightCfg, "attach");
    const requestedNames = (args.names ?? []).map((n) => n.trim()).filter(Boolean);
    const isDryRun = Boolean(args.dryRun);
    const resolvedOldRepo = args.rmFromRepoDir ? resolveHomePath(args.rmFromRepoDir) : null;

    if (args.push && !args.rmFromRepoDir) {
      return yield* Effect.fail(
        new ConfigError({
          message: "--push on attach requires --rm-from-repo <local-repo-dir>.",
        }),
      );
    }
    if (!args.allMatching && requestedNames.length === 0) {
      return yield* Effect.fail(
        new ConfigError({
          message: "Specify one or more <name...> or pass --all-matching with --source <source>.",
        }),
      );
    }
    if (args.sourcePath && (args.allMatching || requestedNames.length > 1)) {
      return yield* Effect.fail(
        new ConfigError({
          message: "--path can only be used when attaching a single explicit skill.",
        }),
      );
    }

    const { libraryId, binding, libState } = yield* loadSyncedLibrary(args.libraryId);
    const preflightConfig = yield* store.readConfig();
    if (resolvedOldRepo) {
      yield* assertNotReadonlyUpstreamPathEffect(
        preflightConfig,
        resolvedOldRepo,
        "--rm-from-repo",
        true,
      );
    }
    const src = yield* findSourceOrFail(libState, args.sourceQuery);
    if (!src.enabled) {
      return yield* Effect.fail(
        new NotFoundError({
          entity: "source",
          target: src.name,
          message: `Source '${src.name}' is disabled. Enable it with 'ntn-skills source set "${src.name}" --enable' first.`,
        }),
      );
    }

    let oldRepoGitMeta: { readonly gitRoot: string; readonly originUrl: string } | null = null;
    if (resolvedOldRepo) {
      const oldGitInfo = yield* Effect.promise(() => inspectGitRepoFast(resolvedOldRepo));
      if (!oldGitInfo) {
        return yield* Effect.fail(
          new ConfigError({
            path: resolvedOldRepo,
            message: `--rm-from-repo '${resolvedOldRepo}' is not inside a Git working tree.`,
          }),
        );
      }
      if (!oldGitInfo.originUrl) {
        return yield* Effect.fail(
          new ConfigError({
            path: resolvedOldRepo,
            message: `Git repository '${resolvedOldRepo}' has no 'origin' remote configured; cannot verify repository identity for --rm-from-repo.`,
          }),
        );
      }
      if (normalizeRepoIdentity(oldGitInfo.originUrl) === normalizeRepoIdentity(src.repoUrl)) {
        return yield* Effect.fail(
          new ConfigError({
            path: resolvedOldRepo,
            message: `--rm-from-repo '${resolvedOldRepo}' points to the same repository as target source '${src.name}'.`,
          }),
        );
      }
      oldRepoGitMeta = { gitRoot: oldGitInfo.gitRoot, originUrl: oldGitInfo.originUrl };
    }

    const commitSha = yield* upstream.resolveHeadCommit(src.repoUrl, src.ref);
    const effectiveRootPrefix = normalizeRootPrefixSpec(src.rootPrefix);
    if (
      effectiveRootPrefix &&
      args.sourcePath !== undefined &&
      normalizeSourcePathKey(args.sourcePath) === "."
    ) {
      return yield* Effect.fail(
        new ConfigError({
          message: `Cannot attach repository-root skill (--path '.') to source '${src.name}' while Root Prefix '${effectiveRootPrefix}' is non-empty. Clear the source Root Prefix first with 'ntn-skills source set "${src.name}" --root ""'.`,
        }),
      );
    }
    const discovered: ReadonlyArray<DiscoveredRepoSkill> = args.sourcePath
      ? []
      : yield* upstream.scanRepoSkills({
          repoUrl: src.repoUrl,
          commitSha,
          ...(effectiveRootPrefix ? { rootPrefix: effectiveRootPrefix } : {}),
        });

    const discoveredByNameOrSlug = new Map<string, DiscoveredRepoSkill>();
    for (const d of discovered) {
      discoveredByNameOrSlug.set(d.name.toLowerCase(), d);
      const slug = normalizeSkillSlug(d.name);
      if (slug) discoveredByNameOrSlug.set(slug, d);
    }

    const requestedSkills: SkillRecord[] = [];
    for (const nm of requestedNames) {
      const sk = yield* findSkillOrFail(libState, nm, { includeDisabled: true });
      if (!requestedSkills.some((existing) => existing.id === sk.id)) {
        requestedSkills.push(sk);
      }
    }

    let fallbackByNameOrSlug: Map<string, DiscoveredRepoSkill> | null = null;
    if (!args.sourcePath && effectiveRootPrefix && requestedSkills.length > 0) {
      const hasOutOfScopeMiss = requestedSkills.some(
        (sk) =>
          !discoveredByNameOrSlug.has(sk.name.toLowerCase()) &&
          !discoveredByNameOrSlug.has(normalizeSkillSlug(sk.name)),
      );
      if (hasOutOfScopeMiss) {
        const fallbackDiscovered = yield* upstream.scanRepoSkills({
          repoUrl: src.repoUrl,
          commitSha,
          rootPrefix: "",
        });
        fallbackByNameOrSlug = new Map<string, DiscoveredRepoSkill>();
        for (const d of fallbackDiscovered) {
          fallbackByNameOrSlug.set(d.name.toLowerCase(), d);
          const slug = normalizeSkillSlug(d.name);
          if (slug) fallbackByNameOrSlug.set(slug, d);
        }
      }
    }

    const targets: Array<{
      readonly skill: SkillRecord;
      readonly resolvedPath: string;
      readonly oldSourceId: string | null;
      readonly oldSourcePath: string;
      readonly candidateOldRemoveDir: string | null;
    }> = [];
    const buildTarget = (
      sk: SkillRecord,
      resolvedPath: string,
    ): Effect.Effect<(typeof targets)[number], ConfigError> =>
      Effect.try({
        try: () => {
          const oldSourceId = sk.originSourceId;
          const oldSourcePath = sk.sourcePath;
          if (oldRepoGitMeta && oldSourceId && oldSourceId !== src.id) {
            const oldSrc = libState.sources[oldSourceId];
            if (
              !oldSrc ||
              normalizeRepoIdentity(oldRepoGitMeta.originUrl) !==
                normalizeRepoIdentity(oldSrc.repoUrl)
            ) {
              throw new ConfigError({
                path: oldRepoGitMeta.gitRoot,
                message: `--rm-from-repo '${oldRepoGitMeta.gitRoot}' (origin '${oldRepoGitMeta.originUrl}') does not match skill '${sk.name}' current Origin '${oldSrc?.repoUrl ?? oldSourceId}'.`,
              });
            }
          }
          const candidateOldRemoveDir =
            oldRepoGitMeta && oldSourceId && oldSourceId !== src.id && oldSourcePath
              ? assertSafeSubpath(oldRepoGitMeta.gitRoot, oldSourcePath)
              : null;
          return {
            skill: sk,
            resolvedPath,
            oldSourceId,
            oldSourcePath,
            candidateOldRemoveDir,
          };
        },
        catch: (e) => (e instanceof ConfigError ? e : new ConfigError({ message: String(e) })),
      });

    if (args.allMatching) {
      const unattached = Object.values(libState.skills)
        .filter((s) => s.enabled && !s.originSourceId)
        .sort((a, b) => a.name.localeCompare(b.name));
      for (const sk of unattached) {
        const match =
          discoveredByNameOrSlug.get(sk.name.toLowerCase()) ??
          discoveredByNameOrSlug.get(normalizeSkillSlug(sk.name));
        if (match) {
          targets.push(yield* buildTarget(sk, normalizeSourcePathKey(match.sourcePath)));
        }
      }
    }
    for (const sk of requestedSkills) {
      if (targets.some((t) => t.skill.id === sk.id)) continue;
      if (args.sourcePath) {
        targets.push(yield* buildTarget(sk, normalizeSourcePathKey(args.sourcePath)));
      } else {
        const match =
          discoveredByNameOrSlug.get(sk.name.toLowerCase()) ??
          discoveredByNameOrSlug.get(normalizeSkillSlug(sk.name)) ??
          fallbackByNameOrSlug?.get(sk.name.toLowerCase()) ??
          fallbackByNameOrSlug?.get(normalizeSkillSlug(sk.name));
        if (!match) {
          return yield* Effect.fail(
            new NotFoundError({
              entity: "skill",
              target: sk.name,
              message: `Could not auto-discover '${sk.name}' in source '${src.name}'@${commitSha.slice(0, 12)}. Commit and push it to the Git repo first, or pass --path <subdir>.`,
            }),
          );
        }
        const normMatchedPath = normalizeSourcePathKey(match.sourcePath);
        if (effectiveRootPrefix && normMatchedPath === ".") {
          return yield* Effect.fail(
            new ConfigError({
              message: `Cannot attach repository-root skill '${sk.name}' (at '.') to source '${src.name}' while Root Prefix '${effectiveRootPrefix}' is non-empty. Clear the source Root Prefix first with 'ntn-skills source set "${src.name}" --root ""'.`,
            }),
          );
        }
        targets.push(yield* buildTarget(sk, normMatchedPath));
      }
    }

    if (targets.length === 0) {
      return {
        dryRun: isDryRun,
        sourceId: src.id,
        sourceName: src.name,
        commitSha,
        pushedOldRepoCommit: null,
        attached: [],
      };
    }

    if (resolvedOldRepo) {
      for (const t of targets) {
        const oldSrc = t.oldSourceId ? (libState.sources[t.oldSourceId] ?? null) : null;
        const oldQual = t.oldSourceId
          ? formatQualifiedSkillCandidate(t.skill, libState.sources)
          : t.skill.name;
        const roBoundDir = yield* Effect.promise(() =>
          findReadonlyLocalUpstreamBindingForSkillAsync(preflightConfig, t.skill, oldQual, oldSrc),
        );
        if (roBoundDir) {
          return yield* Effect.fail(
            new ConflictError({
              kind: "readonly_upstream",
              message: `Refusing --rm-from-repo for '${oldQual}': skill is bound to read-only local_upstreams entry '${roBoundDir}' (readonly: true).`,
            }),
          );
        }
        if (t.candidateOldRemoveDir) {
          yield* assertNotReadonlyUpstreamPathEffect(
            preflightConfig,
            t.candidateOldRemoveDir,
            "--rm-from-repo",
          );
        }
      }
    }

    const runAttach = Effect.gen(function* () {
      const targetsWithOldCleanup = targets.filter((t) => Boolean(t.candidateOldRemoveDir));
      if (targetsWithOldCleanup.length > 0) {
        yield* Effect.tryPromise({
          try: async () => {
            for (const t of targetsWithOldCleanup) {
              const nestedSibling = await findNestedSiblingSkillMarkdown(t.candidateOldRemoveDir!);
              if (nestedSibling) {
                throw new ConflictError({
                  kind: "nested_skill_overlap",
                  message: `Refusing to remove old skill directory '${t.candidateOldRemoveDir}' for '${t.skill.name}' because it contains nested sibling skill '${nestedSibling}'. Relocate nested skills first.`,
                });
              }
            }
          },
          catch: (e) => (e instanceof ConflictError ? e : new StoreError({ message: String(e) })),
        });
        if (resolvedOldRepo && (args.push || !isDryRun)) {
          const oldGitCheck = yield* Effect.promise(() => inspectGitRepoFast(resolvedOldRepo));
          if (!oldGitCheck) {
            return yield* Effect.fail(
              new ConfigError({
                path: resolvedOldRepo,
                message: `'--rm-from-repo ${resolvedOldRepo}' is not a valid Git repository checkout.`,
              }),
            );
          }
          const oldRepoRelPaths = targetsWithOldCleanup.map((t) =>
            normalizeSourcePathKey(t.oldSourcePath),
          );
          yield* assertGitPathsCleanEffect(oldGitCheck.gitRoot, oldRepoRelPaths, true);
          if (args.push && !isDryRun) {
            yield* preflightFastForwardPullIfClean(oldGitCheck.gitRoot);
          }
        }
      }

      const allArchivedFileIds: string[] = [];
      const rebindResults = yield* Effect.forEach(
        targets,
        ({ skill: sk, resolvedPath, oldSourceId, oldSourcePath, candidateOldRemoveDir }) =>
          Effect.gen(function* () {
            const subtreeFiles = yield* upstream.fetchSubtree({
              repoUrl: src.repoUrl,
              commitSha,
              sourcePath: resolvedPath,
            });
            const upstreamMain = subtreeFiles.find((f) => f.path === "SKILL.md");
            if (!upstreamMain) {
              return yield* Effect.fail(
                new StoreError({
                  path: resolvedPath,
                  message: `No SKILL.md found at '${resolvedPath}' in ${src.repoUrl}@${commitSha.slice(0, 12)}.`,
                }),
              );
            }

            const subDigest = computeSubtreeDigest(subtreeFiles);
            const upByPath = new Map(
              subtreeFiles.filter((f) => f.path !== "SKILL.md").map((f) => [f.path, f]),
            );
            const [liveFiles, liveBody] = yield* Effect.all([
              getSkillFilesHydrated({
                filesDs: binding.files_ds,
                skillId: sk.id,
                knownFiles: libState.files,
              }),
              notion.readSkillBody(sk.id),
            ]);

            const isCrossRepoRebind = Boolean(oldSourceId && oldSourceId !== src.id);
            let archivedCount = 0;
            let remainingOverrides = 0;
            const itemRemainingFileIds: string[] = [];
            for (const rf of liveFiles) {
              const upf = upByPath.get(rf.path);
              if (args.clearPatches) {
                if (!isDryRun) {
                  yield* notion.archivePage({ libraryId, pageId: rf.id });
                  allArchivedFileIds.push(rf.id);
                }
                archivedCount++;
                continue;
              }
              if (rf.status === "delete") {
                if (!upf || isCrossRepoRebind) {
                  if (!isDryRun) {
                    yield* notion.archivePage({ libraryId, pageId: rf.id });
                    allArchivedFileIds.push(rf.id);
                  }
                  archivedCount++;
                } else {
                  remainingOverrides++;
                  itemRemainingFileIds.push(rf.id);
                }
                continue;
              }
              if (
                upf &&
                rf.sha256 &&
                rf.sha256 === sha256Hex(upf.bytes) &&
                rf.executable === upf.executable
              ) {
                if (!isDryRun) {
                  yield* notion.archivePage({ libraryId, pageId: rf.id });
                  allArchivedFileIds.push(rf.id);
                }
                archivedCount++;
              } else {
                remainingOverrides++;
                itemRemainingFileIds.push(rf.id);
              }
            }

            const rawUpMain = new TextDecoder().decode(upstreamMain.bytes);
            const parsedUpMain = parseSkillFrontmatter(rawUpMain);
            const mainMatchesUpstream =
              Boolean(args.clearPatches) ||
              isNotionMarkdownEquivalent(liveBody.rawMarkdown, rawUpMain);
            const nextCustomMain = !mainMatchesUpstream;

            const descMatchesUp =
              parsedUpMain.description !== undefined &&
              parsedUpMain.description.trim() === sk.description.trim();
            const shouldClearCustomDesc =
              Boolean(args.clearPatches) || (Boolean(sk.customDescription) && descMatchesUp);
            const shouldClearLocalPatch = Boolean(args.clearPatches && sk.localPatch?.trim());

            if (isDryRun) {
              const oldExists = candidateOldRemoveDir
                ? yield* Effect.promise(() =>
                    fsp
                      .stat(candidateOldRemoveDir)
                      .then((s) => s.isDirectory())
                      .catch(() => false),
                  )
                : false;
              return {
                item: {
                  skillId: sk.id,
                  skillName: sk.name,
                  sourceId: src.id,
                  sourceName: src.name,
                  sourcePath: resolvedPath,
                  commitSha,
                  archivedFiles: archivedCount,
                  remainingOverrides,
                  customMain: nextCustomMain,
                  clearedPatches: shouldClearCustomDesc || shouldClearLocalPatch,
                  oldSourceId,
                  oldSourcePath,
                  removedOldRepoDir: oldExists ? candidateOldRemoveDir : null,
                } satisfies AttachSkillItemResult,
                candidateOldRemoveDir,
                oldSourceId,
                oldSourcePath,
                remainingFileIds: itemRemainingFileIds,
              };
            }

            yield* notion.syncUpstreamFilesChildPage({
              libraryId,
              skillId: sk.id,
              markdown: upstream.renderUpstreamFilesIndex({
                repoUrl: src.repoUrl,
                commitSha,
                sourcePath: resolvedPath,
                files: subtreeFiles,
              }),
            });

            let nextPreviewHash = sk.previewHash;
            if (!nextCustomMain) {
              yield* notion.writeSkillBody({
                libraryId,
                skillId: sk.id,
                markdownBody: rawUpMain,
                preserveUpstreamChild: true,
              });
              const afterBody = yield* notion.readSkillBody(sk.id);
              nextPreviewHash = sha256Hex(afterBody.rawMarkdown);
            }

            yield* notion.updateSkillProps({
              libraryId,
              skillId: sk.id,
              enabled: true,
              status: "active",
              originSourceId: src.id,
              sourcePath: resolvedPath,
              customMain: nextCustomMain,
              ...(shouldClearCustomDesc ? { customDescription: false } : {}),
              ...(shouldClearLocalPatch
                ? { localPatch: retainUnabsorbedLocalPatchAliases(sk.localPatch ?? "", rawUpMain) }
                : {}),
              previewHash: nextPreviewHash,
              revision: makeRevisionStamp(subDigest),
            });

            return {
              item: {
                skillId: sk.id,
                skillName: sk.name,
                sourceId: src.id,
                sourceName: src.name,
                sourcePath: resolvedPath,
                commitSha,
                archivedFiles: archivedCount,
                remainingOverrides,
                customMain: nextCustomMain,
                clearedPatches: shouldClearCustomDesc || shouldClearLocalPatch,
                oldSourceId,
                oldSourcePath,
                removedOldRepoDir: null,
              } satisfies AttachSkillItemResult,
              candidateOldRemoveDir,
              oldSourceId,
              oldSourcePath,
              remainingFileIds: itemRemainingFileIds,
            };
          }),
        { concurrency: MIGRATE_CONCURRENCY },
      );

      if (isDryRun) {
        return {
          dryRun: true,
          sourceId: src.id,
          sourceName: src.name,
          commitSha,
          pushedOldRepoCommit: null,
          attached: rebindResults.map((r) => r.item),
        };
      }

      let activeSource = src;
      let workingLibState = libState;
      const expandedRootPrefix = expandRootPrefixForPaths(
        src.rootPrefix,
        rebindResults.map((r) => r.item.sourcePath),
      );
      if (expandedRootPrefix !== null) {
        yield* notion.updateSourceProps({
          libraryId,
          sourcesDs: binding.sources_ds,
          sourceId: src.id,
          rootPrefix: expandedRootPrefix,
        });
        activeSource = { ...src, rootPrefix: expandedRootPrefix };
        workingLibState = {
          ...libState,
          sources: { ...libState.sources, [src.id]: activeSource },
        };
      }

      const siblingTouchedSkillIds: string[] = [];
      if (commitSha !== activeSource.pinnedCommit) {
        const sibRes = yield* advanceSourcePinWithSiblingReconcile({
          libraryId,
          sourcesDs: binding.sources_ds,
          source: activeSource,
          newCommitSha: commitSha,
          libState: workingLibState,
          excludedSkillIds: new Set(rebindResults.map((r) => r.item.skillId)),
        });
        siblingTouchedSkillIds.push(...sibRes.touchedSkillIds);
        allArchivedFileIds.push(...sibRes.archivedFileIds);
      }

      // Step (b): ONLY AFTER Notion Origin rebind succeeds, remove clean Git-tracked old repo subdirectories (TCC-safe, zero ~/.Trash)!
      const attachedResults: AttachSkillItemResult[] = [];
      const removedOldRelPaths: string[] = [];
      const removedSkillNames: string[] = [];
      const affectedOldSourceIds = new Set<string>();

      for (const r of rebindResults) {
        let actualRemovedOldDir: string | null = null;
        if (r.candidateOldRemoveDir && oldRepoGitMeta) {
          const removedPath = yield* Effect.tryPromise({
            try: () => removeGitTrackedSubdirSafely(oldRepoGitMeta.gitRoot, r.oldSourcePath),
            catch: (e) =>
              e instanceof ConfigError
                ? e
                : new StoreError({ path: r.candidateOldRemoveDir!, message: String(e) }),
          });
          if (removedPath) {
            actualRemovedOldDir = removedPath;
            removedOldRelPaths.push(normalizeSourcePathKey(r.oldSourcePath));
            removedSkillNames.push(r.item.skillName);
            if (r.oldSourceId) affectedOldSourceIds.add(r.oldSourceId);
          }
        }
        attachedResults.push({
          ...r.item,
          removedOldRepoDir: actualRemovedOldDir,
        });
      }

      // Step (c): Optionally commit & push removal in old repository and advance old Source pinnedCommit
      let pushedOldRepoCommit: string | null = null;
      const touchedSourceIds: string[] = [src.id];
      if (args.push && oldRepoGitMeta && removedOldRelPaths.length > 0) {
        pushedOldRepoCommit = yield* commitAndPushPathsInRepo({
          repoDir: oldRepoGitMeta.gitRoot,
          relPaths: removedOldRelPaths,
          message:
            args.commitMessage ??
            `chore(skills): migrate ${removedSkillNames.join(", ")} to ${src.name}`,
        });
        if (pushedOldRepoCommit) {
          for (const oldSrcId of affectedOldSourceIds) {
            const oldSrc = workingLibState.sources[oldSrcId];
            if (oldSrc?.enabled && oldSrcId !== src.id) {
              const oldSibRes = yield* advanceSourcePinWithSiblingReconcile({
                libraryId,
                sourcesDs: binding.sources_ds,
                source: oldSrc,
                newCommitSha: pushedOldRepoCommit,
                libState: workingLibState,
                excludedSkillIds: new Set(rebindResults.map((r) => r.item.skillId)),
              });
              siblingTouchedSkillIds.push(...oldSibRes.touchedSkillIds);
              allArchivedFileIds.push(...oldSibRes.archivedFileIds);
              touchedSourceIds.push(oldSrcId);
            }
          }
        }
      }

      // Step (d): Single coalesced local sync
      const allRemainingFileIds = rebindResults.flatMap((r) => r.remainingFileIds);
      yield* syncCommand({
        libraryId,
        dedupeWindowMs: 0,
        readYourWrites: {
          sourceIds: touchedSourceIds,
          skillIds: [...attachedResults.map((r) => r.skillId), ...siblingTouchedSkillIds],
          ...(allRemainingFileIds.length > 0 ? { fileIds: allRemainingFileIds } : {}),
          archivedFileIds: allArchivedFileIds,
        },
      });

      return {
        dryRun: false,
        sourceId: src.id,
        sourceName: src.name,
        commitSha,
        pushedOldRepoCommit,
        attached: attachedResults,
      };
    });

    return isDryRun
      ? yield* runAttach
      : yield* store.withExclusiveLock(
          `upstream-${libShortHash(libraryId)}`,
          store.withExclusiveLock(
            `push-${libraryId.slice(0, 8)}`,
            store.withLibrarySyncLock(libraryId, runAttach, 120_000),
            120_000,
          ),
          120_000,
        );
  });
}

// ============================================================================
// 2. Enhanced Batch Detach (Repo -> Notion with bakePatch & --rm-from-repo)
// ============================================================================

export interface DetachSkillItemResult {
  readonly skillId: string;
  readonly skillName: string;
  readonly persistedSupportingFiles: number;
  readonly bakedLocalPatch: boolean;
  readonly oldSourceId: string | null;
  readonly oldSourcePath: string;
  readonly removedRepoDir: string | null;
}

export interface DetachSkillsBatchReport {
  readonly dryRun: boolean;
  readonly detached: ReadonlyArray<DetachSkillItemResult>;
  readonly pushedOldRepoCommit: string | null;
}

export function detachSkillsBatchCommand(args: {
  readonly names: ReadonlyArray<string>;
  readonly bakePatch?: boolean;
  readonly rmFromRepoDir?: string;
  readonly push?: boolean;
  readonly commitMessage?: string;
  readonly dryRun?: boolean;
  readonly libraryId?: string;
}): Effect.Effect<
  DetachSkillsBatchReport,
  | ConfigError
  | NotFoundError
  | ConflictError
  | NotionApiError
  | AuthError
  | UpstreamError
  | StoreError,
  NotionPort | StorePort | UpstreamPort
> {
  return Effect.gen(function* () {
    const notion = yield* NotionPort;
    const store = yield* StorePort;
    const preflightCfg = yield* store.readConfig().pipe(Effect.catch(() => Effect.succeed(null)));
    yield* assertWritableConfigOrFail(preflightCfg, "detach");
    const requestedNames = args.names.map((n) => n.trim()).filter(Boolean);
    if (requestedNames.length === 0) {
      return yield* Effect.fail(
        new ConfigError({ message: "Specify at least one skill <name...> to detach." }),
      );
    }
    if (args.push && !args.rmFromRepoDir) {
      return yield* Effect.fail(
        new ConfigError({ message: "--push on detach requires --rm-from-repo <local-repo-dir>." }),
      );
    }

    const bakePatch = args.bakePatch !== false;
    const isDryRun = Boolean(args.dryRun);
    const resolvedOldRepo = args.rmFromRepoDir ? resolveHomePath(args.rmFromRepoDir) : null;
    const { libraryId, binding, libState } = yield* loadSyncedLibrary(args.libraryId);
    const preflightConfig = yield* store.readConfig();
    if (resolvedOldRepo) {
      yield* assertNotReadonlyUpstreamPathEffect(
        preflightConfig,
        resolvedOldRepo,
        "--rm-from-repo",
        true,
      );
    }

    const targetSkills: SkillRecord[] = [];
    for (const nm of requestedNames) {
      const sk = yield* findSkillOrFail(libState, nm, { includeDisabled: true });
      if (!targetSkills.some((t) => t.id === sk.id)) targetSkills.push(sk);
    }

    let detachBaseRoot: string | null = null;
    if (resolvedOldRepo) {
      for (const sk of targetSkills) {
        const oldSrc = sk.originSourceId ? (libState.sources[sk.originSourceId] ?? null) : null;
        const oldQual = sk.originSourceId
          ? formatQualifiedSkillCandidate(sk, libState.sources)
          : sk.name;
        const roBoundDir = yield* Effect.promise(() =>
          findReadonlyLocalUpstreamBindingForSkillAsync(preflightConfig, sk, oldQual, oldSrc),
        );
        if (roBoundDir) {
          return yield* Effect.fail(
            new ConflictError({
              kind: "readonly_upstream",
              message: `Refusing --rm-from-repo for '${oldQual}': skill is bound to read-only local_upstreams entry '${roBoundDir}' (readonly: true).`,
            }),
          );
        }
      }

      const detachRepoInspect = yield* Effect.promise(() => inspectGitRepoFast(resolvedOldRepo));
      if (!detachRepoInspect) {
        return yield* Effect.fail(
          new ConfigError({
            path: resolvedOldRepo,
            message: `'--rm-from-repo ${resolvedOldRepo}' is not a valid Git repository checkout.`,
          }),
        );
      }
      detachBaseRoot = detachRepoInspect.gitRoot;
      yield* assertNotReadonlyUpstreamPathEffect(
        preflightConfig,
        detachBaseRoot,
        "--rm-from-repo",
        true,
      );
      if (args.push && !detachRepoInspect.originUrl) {
        return yield* Effect.fail(
          new ConfigError({
            path: detachBaseRoot,
            message: `Git repository '${detachBaseRoot}' has no 'origin' remote configured; cannot --push.`,
          }),
        );
      }
      const repoIdentity = normalizeRepoIdentity(
        detachRepoInspect.originUrl || `file:${detachBaseRoot}`,
      );

      for (const sk of targetSkills) {
        if (sk.originSourceId && sk.sourcePath.trim() && !isLocalUpstreamSentinelSkill(sk)) {
          const oldSrc =
            libState.sources[sk.originSourceId] ??
            (yield* notion.getSourceRecord(sk.originSourceId));
          const expectedOriginIdentity = oldSrc ? normalizeRepoIdentity(oldSrc.repoUrl) : "";
          if (
            !oldSrc ||
            !repoIdentity ||
            !expectedOriginIdentity ||
            repoIdentity !== expectedOriginIdentity
          ) {
            return yield* Effect.fail(
              new ConfigError({
                path: detachBaseRoot,
                message: `--rm-from-repo '${detachBaseRoot}' (origin '${detachRepoInspect.originUrl || `file:${detachBaseRoot}`}') does not match skill '${sk.name}' current Origin '${oldSrc?.repoUrl ?? sk.originSourceId}'.`,
              }),
            );
          }
          const cleanRel = normalizeSourcePathKey(sk.sourcePath);
          if (cleanRel && cleanRel !== ".") {
            const candSub = yield* Effect.try({
              try: () => assertSafeSubpath(detachBaseRoot!, cleanRel),
              catch: (e) =>
                e instanceof ConfigError ? e : new ConfigError({ message: String(e) }),
            });
            yield* assertNotReadonlyUpstreamPathEffect(preflightConfig, candSub, "--rm-from-repo");
          }
        }
      }
    }

    const runDetach = Effect.gen(function* () {
      if (detachBaseRoot && (args.push || !isDryRun)) {
        const detachRelPaths: string[] = [];
        for (const sk of targetSkills) {
          if (!sk.originSourceId || !sk.sourcePath.trim() || isLocalUpstreamSentinelSkill(sk)) {
            continue;
          }
          const cleanRel = normalizeSourcePathKey(sk.sourcePath);
          if (!cleanRel || cleanRel === ".") continue;
          const cand = yield* Effect.try({
            try: () => assertSafeSubpath(detachBaseRoot, cleanRel),
            catch: (e) => (e instanceof ConfigError ? e : new ConfigError({ message: String(e) })),
          });
          const nested = yield* Effect.promise(() => findNestedSiblingSkillMarkdown(cand));
          if (nested) {
            return yield* Effect.fail(
              new ConflictError({
                kind: "nested_skill_overlap",
                message: `Refusing to remove directory '${cand}' for '${sk.name}' because it contains nested sibling skill '${nested}'. Relocate nested skills first.`,
              }),
            );
          }
          detachRelPaths.push(cleanRel);
        }
        if (detachRelPaths.length > 0) {
          yield* assertGitPathsCleanEffect(detachBaseRoot, detachRelPaths, true);
        }
        if (!isDryRun && args.push) {
          yield* preflightFastForwardPullIfClean(detachBaseRoot);
        }
      }

      const itemsOut: DetachSkillItemResult[] = [];
      const touchedFileIds: string[] = [];
      const archivedFileIds: string[] = [];
      const removedRelPaths: string[] = [];
      const affectedOldSourceIds = new Set<string>();

      for (const sk of targetSkills) {
        const src = sk.originSourceId ? (libState.sources[sk.originSourceId] ?? null) : null;
        const tree = yield* synthesizeCleanSkillTree({
          skill: sk,
          source: src,
          bakePatch,
          filesDs: binding.files_ds,
          knownFiles: libState.files,
        });
        const supporting = [...tree.entries()].filter(([relPath]) => relPath !== "SKILL.md");
        const hadPatch = Boolean(bakePatch && sk.localPatch?.trim());
        const candidateRemoveDir =
          detachBaseRoot &&
          sk.originSourceId &&
          sk.sourcePath.trim() &&
          !isLocalUpstreamSentinelSkill(sk)
            ? (() => {
                try {
                  const cleanRel = normalizeSourcePathKey(sk.sourcePath);
                  return cleanRel && cleanRel !== "."
                    ? assertSafeSubpath(detachBaseRoot, cleanRel)
                    : null;
                } catch {
                  return null;
                }
              })()
            : null;

        if (isDryRun) {
          itemsOut.push({
            skillId: sk.id,
            skillName: sk.name,
            persistedSupportingFiles: supporting.length,
            bakedLocalPatch: hadPatch,
            oldSourceId: sk.originSourceId,
            oldSourcePath: sk.sourcePath,
            removedRepoDir: candidateRemoveDir,
          });
          continue;
        }

        const existingRemoteFiles = yield* getSkillFilesHydrated({
          filesDs: binding.files_ds,
          skillId: sk.id,
          knownFiles: libState.files,
        });
        const existingByPath = new Map<string, FileRecord>();
        for (const rf of normalizeOverlayFiles(existingRemoteFiles)) {
          if (rf.status === "delete") {
            yield* notion.archivePage({ libraryId, pageId: rf.id });
            archivedFileIds.push(rf.id);
          } else {
            const prev = existingByPath.get(rf.path);
            if (prev) {
              yield* notion.archivePage({ libraryId, pageId: prev.id });
              archivedFileIds.push(prev.id);
            }
            existingByPath.set(rf.path, rf);
          }
        }

        const createdOrUpdatedIds = yield* Effect.forEach(
          supporting,
          ([relPath, f]) =>
            Effect.gen(function* () {
              const existing = existingByPath.get(relPath);
              const encoded = existing?.externalUrl
                ? null
                : yield* encodeSupportingFileEffect(f.bytes, relPath);
              const up = yield* notion.upsertFilePage({
                libraryId,
                filesDs: binding.files_ds,
                existingPageId: existing?.id ?? null,
                skillId: sk.id,
                path: relPath,
                status: "override",
                externalUrl: existing?.externalUrl ?? "",
                sha256: sha256Hex(f.bytes),
                executable: f.executable,
                textContent: encoded,
              });
              return up.pageId;
            }),
          { concurrency: MIGRATE_CONCURRENCY },
        );
        touchedFileIds.push(...createdOrUpdatedIds);

        const mainMd = new TextDecoder().decode(tree.get("SKILL.md")!.bytes);
        yield* notion.writeSkillBody({
          libraryId,
          skillId: sk.id,
          markdownBody: mainMd,
          preserveUpstreamChild: false,
        });

        yield* notion.updateSkillProps({
          libraryId,
          skillId: sk.id,
          originSourceId: null,
          sourcePath: "",
          customMain: false,
          customDescription: false,
          ...(bakePatch ? { localPatch: "" } : {}),
          previewHash: "",
          revision: makeRevisionStamp(),
        });

        // Only AFTER Notion holds 100% of the native skill do we remove the clean Git-tracked old repo folder (TCC-safe, zero ~/.Trash)!
        let actualRemovedRepoDir: string | null = null;
        if (
          candidateRemoveDir &&
          detachBaseRoot &&
          sk.originSourceId &&
          !isLocalUpstreamSentinelSkill(sk)
        ) {
          const removedPath = yield* Effect.tryPromise({
            try: () => removeGitTrackedSubdirSafely(detachBaseRoot, sk.sourcePath),
            catch: (e) =>
              e instanceof ConfigError
                ? e
                : new StoreError({ path: candidateRemoveDir, message: String(e) }),
          });
          if (removedPath) {
            actualRemovedRepoDir = removedPath;
            removedRelPaths.push(normalizeSourcePathKey(sk.sourcePath));
            if (sk.originSourceId) affectedOldSourceIds.add(sk.originSourceId);
          }
        }

        itemsOut.push({
          skillId: sk.id,
          skillName: sk.name,
          persistedSupportingFiles: supporting.length,
          bakedLocalPatch: hadPatch,
          oldSourceId: sk.originSourceId,
          oldSourcePath: sk.sourcePath,
          removedRepoDir: actualRemovedRepoDir,
        });
      }

      if (isDryRun) {
        return { dryRun: true, detached: itemsOut, pushedOldRepoCommit: null };
      }

      let pushedOldRepoCommit: string | null = null;
      const touchedSourceIds: string[] = [];
      const siblingTouchedSkillIds: string[] = [];
      if (args.push && detachBaseRoot && removedRelPaths.length > 0) {
        pushedOldRepoCommit = yield* commitAndPushPathsInRepo({
          repoDir: detachBaseRoot,
          relPaths: removedRelPaths,
          message:
            args.commitMessage ??
            `chore(skills): detach ${itemsOut.map((i) => i.skillName).join(", ")} back to Notion`,
        });
        if (pushedOldRepoCommit) {
          for (const oldSrcId of affectedOldSourceIds) {
            const oldSrc = libState.sources[oldSrcId];
            if (oldSrc?.enabled) {
              const oldSibRes = yield* advanceSourcePinWithSiblingReconcile({
                libraryId,
                sourcesDs: binding.sources_ds,
                source: oldSrc,
                newCommitSha: pushedOldRepoCommit,
                libState,
                excludedSkillIds: new Set(targetSkills.map((s) => s.id)),
              });
              siblingTouchedSkillIds.push(...oldSibRes.touchedSkillIds);
              archivedFileIds.push(...oldSibRes.archivedFileIds);
              touchedSourceIds.push(oldSrcId);
            }
          }
        }
      }

      yield* syncCommand({
        libraryId,
        dedupeWindowMs: 0,
        readYourWrites: {
          sourceIds: touchedSourceIds,
          skillIds: [...targetSkills.map((s) => s.id), ...siblingTouchedSkillIds],
          fileIds: touchedFileIds,
          archivedFileIds,
        },
      });

      return { dryRun: false, detached: itemsOut, pushedOldRepoCommit };
    });

    return isDryRun
      ? yield* runDetach
      : yield* store.withExclusiveLock(
          `push-${libraryId.slice(0, 8)}`,
          store.withLibrarySyncLock(libraryId, runDetach),
        );
  });
}

// ============================================================================
// 3. Unified Migrate / Graduate (Notion -> Repo A, Repo A + Patch -> Repo A, Repo A -> Repo B)
// ============================================================================

export type MigrateTransitionKind = "graduate" | "roundtrip" | "cross_repo";

export interface MigrateSkillItemResult {
  readonly skillId: string;
  readonly skillName: string;
  readonly transition: MigrateTransitionKind;
  readonly destRelPath: string;
  readonly destAbsDir: string;
  readonly fileCount: number;
  readonly bakedLocalPatch: boolean;
  readonly oldSourceId: string | null;
  readonly oldSourcePath: string;
  readonly removedOldRepoDir: string | null;
}

export interface MigrateSkillsReport {
  readonly dryRun: boolean;
  readonly toRepoDir: string;
  readonly repoOriginUrl?: string;
  readonly targetSourceId: string | null;
  readonly targetSourceName: string | null;
  readonly targetSourcePolicy?: SourcePolicy | null;
  readonly createdSource: boolean;
  readonly committedAndPushed: boolean;
  readonly commitSha: string | null;
  readonly reboundInNotion: boolean;
  readonly pushedOldRepoCommit: string | null;
  readonly prMode?: boolean;
  readonly prBranch?: string | null;
  readonly prBase?: string | null;
  readonly prUrl?: string | null;
  readonly alreadyUpToDate?: boolean;
  readonly items: ReadonlyArray<MigrateSkillItemResult>;
}

interface FastGitRepoInspection {
  readonly gitRoot: string;
  readonly gitDir: string;
  readonly originUrl: string;
  readonly branch: string;
  readonly hasUpstream: boolean;
}

function parseGitConfigIni(
  raw: string,
  branch: string,
): { originUrl: string; hasUpstream: boolean } {
  let section = "";
  let originUrl = "";
  let branchRemote = "";
  let branchMerge = "";
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    if (line.startsWith("[") && line.endsWith("]")) {
      section = line.slice(1, -1).trim();
      continue;
    }
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim().toLowerCase();
    const val = line.slice(eq + 1).trim();
    if (section === 'remote "origin"' && key === "url") {
      originUrl = val;
    } else if (branch && section === `branch "${branch}"`) {
      if (key === "remote") branchRemote = val;
      if (key === "merge") branchMerge = val;
    }
  }
  return { originUrl, hasUpstream: Boolean(branchRemote && branchMerge) };
}

async function inspectGitRepoFast(dir: string): Promise<FastGitRepoInspection | null> {
  const candidateRoot = nodePath.resolve(dir);
  const dotGitDir = nodePath.join(candidateRoot, ".git");
  const cfgStat = await fsp.stat(nodePath.join(dotGitDir, "config")).catch(() => null);
  if (cfgStat?.isFile()) {
    const [cfgRaw, headRaw] = await Promise.all([
      fsp.readFile(nodePath.join(dotGitDir, "config"), "utf8").catch(() => ""),
      fsp.readFile(nodePath.join(dotGitDir, "HEAD"), "utf8").catch(() => ""),
    ]);
    const refMatch = headRaw.trim().match(/^ref:\s*refs\/heads\/(.+)$/);
    const branch = refMatch?.[1]?.trim() || "HEAD";
    const parsed = parseGitConfigIni(cfgRaw, branch === "HEAD" ? "" : branch);
    return {
      gitRoot: candidateRoot,
      gitDir: dotGitDir,
      originUrl: parsed.originUrl,
      branch,
      hasUpstream: parsed.hasUpstream,
    };
  }

  const rev = await runGitCmd(
    ["rev-parse", "--show-toplevel", "--git-common-dir", "--abbrev-ref", "HEAD"],
    candidateRoot,
    true,
  );
  if (rev.code !== 0) return null;
  const lines = rev.stdout.trim().split(/\r?\n/);
  if (lines.length < 3 || !lines[0]) return null;
  const gitRoot = nodePath.resolve(lines[0]);
  const gitDir = nodePath.resolve(candidateRoot, lines[1]!);
  const branch = lines[2]!.trim() || "HEAD";
  const cfgRaw = await fsp.readFile(nodePath.join(gitDir, "config"), "utf8").catch(() => "");
  const parsed = parseGitConfigIni(cfgRaw, branch === "HEAD" ? "" : branch);
  return {
    gitRoot,
    gitDir,
    originUrl: parsed.originUrl,
    branch,
    hasUpstream: parsed.hasUpstream,
  };
}

async function readGitHeadShaFast(gitDir: string, cwd: string): Promise<string | null> {
  const headRaw = (
    await fsp.readFile(nodePath.join(gitDir, "HEAD"), "utf8").catch(() => "")
  ).trim();
  if (/^[0-9a-f]{40}$/i.test(headRaw)) return headRaw.toLowerCase();
  const refMatch = headRaw.match(/^ref:\s*(.+)$/);
  if (refMatch?.[1]) {
    const loose = (
      await fsp.readFile(nodePath.join(gitDir, refMatch[1].trim()), "utf8").catch(() => "")
    ).trim();
    if (/^[0-9a-f]{40}$/i.test(loose)) return loose.toLowerCase();
  }
  const headRes = await runGitCmd(["rev-parse", "HEAD"], cwd, true);
  return headRes.code === 0 && headRes.stdout.trim() ? headRes.stdout.trim() : null;
}

async function readLocalOriginHeadSha(originUrl: string, branch: string): Promise<string | null> {
  if (!branch || branch === "HEAD") return null;
  const remotePath = extractFileUrlPath(originUrl);
  if (!remotePath) return null;
  try {
    const loose = (
      await fsp.readFile(nodePath.join(remotePath, "refs", "heads", branch), "utf8").catch(() => "")
    ).trim();
    if (/^[0-9a-f]{40}$/i.test(loose)) return loose.toLowerCase();
  } catch {
    // ignore
  }
  return null;
}

async function findNestedSiblingSkillMarkdown(rootDir: string): Promise<string | null> {
  const st = await fsp.stat(rootDir).catch(() => null);
  if (!st?.isDirectory()) return null;
  const walk = async (curDir: string, depth: number): Promise<string | null> => {
    const entries = await fsp.readdir(curDir, { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      if (e.name === ".git" || e.name === "node_modules") continue;
      const full = nodePath.join(curDir, e.name);
      if (depth > 0 && e.isFile() && e.name === "SKILL.md") {
        return nodePath.relative(rootDir, full);
      }
      if (e.isDirectory()) {
        const hit = await walk(full, depth + 1);
        if (hit) return hit;
      }
    }
    return null;
  };
  return walk(rootDir, 0);
}

function assertPathsNotNested(pathA: string, pathB: string, contextMsg: string): void {
  const a = pathA.replace(/^\/+|\/+$/g, "");
  const b = pathB.replace(/^\/+|\/+$/g, "");
  if (!a || !b) return;
  const al = a.toLowerCase();
  const bl = b.toLowerCase();
  if (al !== bl && (al.startsWith(`${bl}/`) || bl.startsWith(`${al}/`))) {
    throw new ConflictError({
      kind: "nested_skill_overlap",
      message: `${contextMsg}: '${a}' and '${b}' overlap as parent/child directories.`,
    });
  }
}

function assertGitPathsCleanEffect(
  repoDir: string,
  relPaths: ReadonlyArray<string>,
  requireTrackedWhenPresent = false,
): Effect.Effect<void, ConflictError | UpstreamError> {
  const unique = [...new Set(relPaths.map((p) => p.trim()).filter(Boolean))];
  if (unique.length === 0) return Effect.void;
  return Effect.tryPromise({
    try: async () => {
      const res = await runGitCmd(["status", "--porcelain", "--", ...unique], repoDir, true);
      if (res.code !== 0) {
        throw new UpstreamError({
          message: `git status failed in '${repoDir}': ${res.stderr.trim() || res.stdout.trim()}`,
        });
      }
      if (res.stdout.trim().length > 0) {
        throw new ConflictError({
          kind: "dirty_worktree",
          message: `Refusing to overwrite or remove uncommitted Git changes in '${repoDir}' under [${unique.join(", ")}]. Commit, stash, or discard local edits first.`,
          details: res.stdout
            .trim()
            .split("\n")
            .map((l) => l.trim()),
        });
      }
      if (requireTrackedWhenPresent) {
        for (const rel of unique) {
          const full = nodePath.resolve(repoDir, rel);
          const exists = await fsp
            .lstat(full)
            .then(() => true)
            .catch(() => false);
          if (!exists) continue;
          const lsRes = await runGitCmd(["ls-files", "--", rel], repoDir, true);
          if (lsRes.code !== 0 || lsRes.stdout.trim().length === 0) {
            throw new ConflictError({
              kind: "dirty_worktree",
              message: `Refusing to remove '${rel}' in '${repoDir}': directory has no tracked files in Git history (only ignored/untracked content).`,
            });
          }
        }
      }
    },
    catch: (e) =>
      e instanceof ConflictError || e instanceof UpstreamError
        ? e
        : new UpstreamError({ message: String(e) }),
  });
}

function preflightFastForwardPullIfClean(
  repoDir: string,
): Effect.Effect<void, ConfigError | UpstreamError> {
  return Effect.tryPromise({
    try: async () => {
      const info = await inspectGitRepoFast(repoDir);
      const originUrl = info?.originUrl ?? "";
      if (!info || !originUrl) {
        throw new ConfigError({
          path: repoDir,
          message: `Git repository '${repoDir}' has no 'origin' remote configured; cannot --push.`,
        });
      }

      // Fast-path for local file:// bare remotes when local HEAD SHA already equals remote branch SHA
      if (/^file:(?:\/\/|\/)/i.test(originUrl) && info.branch && info.branch !== "HEAD") {
        const [localSha, remoteSha] = await Promise.all([
          readGitHeadShaFast(info.gitDir, repoDir),
          readLocalOriginHeadSha(originUrl, info.branch),
        ]);
        if (localSha && remoteSha && localSha === remoteSha) {
          return;
        }
      }

      // Only auto-pull when the working tree is completely clean
      const dirtyRes = await runGitCmd(["status", "--porcelain"], repoDir, true);
      if (dirtyRes.code !== 0 || dirtyRes.stdout.trim().length > 0) {
        return;
      }

      const bypass = shouldBypassProxyForUrl(originUrl);
      let pullArgs: string[] | null = null;
      if (info.hasUpstream) {
        pullArgs = ["pull", "--ff-only"];
      } else if (info.branch && info.branch !== "HEAD") {
        const looseRemoteRef = await fsp
          .stat(nodePath.join(info.gitDir, "refs", "remotes", "origin", info.branch))
          .then(() => true)
          .catch(() => false);
        if (looseRemoteRef) {
          pullArgs = ["pull", "--ff-only", "origin", info.branch];
        } else {
          const packed = await fsp
            .readFile(nodePath.join(info.gitDir, "packed-refs"), "utf8")
            .catch(() => "");
          if (packed.includes(`refs/remotes/origin/${info.branch}`)) {
            pullArgs = ["pull", "--ff-only", "origin", info.branch];
          }
        }
      }
      if (!pullArgs) return;

      const pullRes = await runGitCmd(pullArgs, repoDir, bypass, originUrl);
      if (pullRes.code !== 0) {
        throw new UpstreamError({
          url: originUrl,
          message: `git ${pullArgs.join(" ")} failed in '${repoDir}' before writing files (local branch may have diverged from remote). Run 'git -C "${repoDir}" pull --rebase' and retry. Details: ${pullRes.stderr.trim() || pullRes.stdout.trim()}`,
        });
      }
    },
    catch: (e) =>
      e instanceof ConfigError || e instanceof UpstreamError
        ? e
        : new UpstreamError({ message: String(e) }),
  });
}

function commitAndPushPathsInRepo(args: {
  readonly repoDir: string;
  readonly relPaths: ReadonlyArray<string>;
  readonly message: string;
}): Effect.Effect<string | null, ConfigError | UpstreamError> {
  return Effect.tryPromise({
    try: async () => {
      const info = await inspectGitRepoFast(args.repoDir);
      const originUrl = info?.originUrl ?? "";
      if (!info || !originUrl) {
        throw new ConfigError({
          path: args.repoDir,
          message: `Git repository '${args.repoDir}' has no 'origin' remote configured; cannot --push.`,
        });
      }
      const bypass = shouldBypassProxyForUrl(originUrl);

      const addRes = await runGitCmd(["add", "-A", "--", ...args.relPaths], args.repoDir, true);
      if (addRes.code !== 0) {
        throw new UpstreamError({
          url: originUrl,
          message: `git add failed in ${args.repoDir}: ${addRes.stderr.trim() || addRes.stdout.trim()}`,
        });
      }

      const stagedCheck = await runGitCmd(
        ["diff", "--cached", "--quiet", "--", ...args.relPaths],
        args.repoDir,
        true,
      );
      if (stagedCheck.code === 1) {
        const commitRes = await runGitCmd(
          ["commit", "-q", "-m", args.message, "--", ...args.relPaths],
          args.repoDir,
          true,
        );
        if (commitRes.code !== 0) {
          throw new UpstreamError({
            url: originUrl,
            message: `git commit failed in ${args.repoDir}: ${commitRes.stderr.trim() || commitRes.stdout.trim()}`,
          });
        }
      }

      const pushRes = await runGitCmd(
        ["push", "-q", "origin", "HEAD"],
        args.repoDir,
        bypass,
        originUrl,
      );
      if (pushRes.code !== 0) {
        throw new UpstreamError({
          url: originUrl,
          message: `git push failed in ${args.repoDir}: ${pushRes.stderr.trim() || pushRes.stdout.trim()}`,
        });
      }

      const headSha = await readGitHeadShaFast(info.gitDir, args.repoDir);
      if (!headSha) {
        throw new UpstreamError({
          url: originUrl,
          message: `Failed reading HEAD commit in ${args.repoDir}.`,
        });
      }
      return headSha;
    },
    catch: (e) =>
      e instanceof ConfigError || e instanceof UpstreamError
        ? e
        : new UpstreamError({ message: String(e) }),
  });
}

async function resolveRemoteDefaultBranch(gitDir: string, gitRoot: string): Promise<string | null> {
  const looseHead = (
    await fsp
      .readFile(nodePath.join(gitDir, "refs", "remotes", "origin", "HEAD"), "utf8")
      .catch(() => "")
  ).trim();
  const refMatch = looseHead.match(/^ref:\s*refs\/remotes\/origin\/(.+)$/);
  if (refMatch?.[1]?.trim()) return refMatch[1].trim();
  const symRes = await runGitCmd(
    ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"],
    gitRoot,
    true,
  );
  if (symRes.code === 0 && symRes.stdout.trim().startsWith("origin/")) {
    const branch = symRes.stdout.trim().slice("origin/".length).trim();
    if (branch) return branch;
  }
  return null;
}

async function assertValidGitBranchRef(
  branchName: string,
  cwd: string,
  flagLabel: string,
): Promise<void> {
  const trimmed = branchName.trim();
  if (!trimmed || trimmed.startsWith("-") || trimmed === "HEAD") {
    throw new ConfigError({
      message: `Invalid Git branch name '${branchName}' for ${flagLabel}.`,
    });
  }
  const chk = await runGitCmd(["check-ref-format", "--branch", trimmed], cwd, true);
  if (chk.code !== 0) {
    throw new ConfigError({
      message: `Invalid Git branch name '${branchName}' for ${flagLabel}: ${chk.stderr.trim() || "failed git check-ref-format"}.`,
    });
  }
}

export function migrateSkillsCommand(args: {
  readonly names: ReadonlyArray<string>;
  readonly toRepoDir: string;
  readonly sourceQuery?: string;
  readonly subdir?: string;
  readonly fromRepoDir?: string;
  readonly push?: boolean;
  readonly pr?: boolean;
  readonly prBranch?: string;
  readonly prBase?: string;
  readonly prTitle?: string;
  readonly prBody?: string;
  readonly commitMessage?: string;
  readonly bakePatch?: boolean;
  readonly dryRun?: boolean;
  readonly libraryId?: string;
}): Effect.Effect<
  MigrateSkillsReport,
  | ConfigError
  | NotFoundError
  | ConflictError
  | NotionApiError
  | AuthError
  | UpstreamError
  | StoreError,
  NotionPort | StorePort | UpstreamPort
> {
  return Effect.gen(function* () {
    const notion = yield* NotionPort;
    const store = yield* StorePort;
    const upstream = yield* UpstreamPort;
    const preflightCfg = yield* store.readConfig().pipe(Effect.catch(() => Effect.succeed(null)));
    yield* assertWritableConfigOrFail(preflightCfg, "migrate");

    const requestedNames = args.names.map((n) => n.trim()).filter(Boolean);
    if (requestedNames.length === 0) {
      return yield* Effect.fail(
        new ConfigError({ message: "Specify at least one skill <name...> to migrate." }),
      );
    }
    if (args.pr && args.push) {
      return yield* Effect.fail(
        new ConfigError({
          message:
            "Cannot combine --pr with --push; use --pr to open a Pull Request on a working branch or --push for direct branch pushes.",
        }),
      );
    }
    if (
      !args.pr &&
      (args.prBranch !== undefined ||
        args.prBase !== undefined ||
        args.prTitle !== undefined ||
        args.prBody !== undefined)
    ) {
      return yield* Effect.fail(
        new ConfigError({
          message: "--branch, --base, --title, and --body require --pr.",
        }),
      );
    }
    if (args.pr && args.fromRepoDir) {
      return yield* Effect.fail(
        new ConfigError({
          message:
            "Cannot combine --pr with --from-repo because the Pull Request has not merged into the base branch yet. After the PR merges, run 'ntn-skills attach <names> --source <source> --clear-patches --rm-from-repo <old-repo> --push' to rebind Notion and clean the old repository.",
        }),
      );
    }

    const toRepoAbs = resolveHomePath(args.toRepoDir);
    const fromRepoAbs = args.fromRepoDir ? resolveHomePath(args.fromRepoDir) : null;
    const isDryRun = Boolean(args.dryRun);
    const isPrMode = Boolean(args.pr);
    const bakePatch = args.bakePatch !== false;
    const preflightConfig = yield* store.readConfig();
    yield* assertNotReadonlyUpstreamPathEffect(preflightConfig, toRepoAbs, "--to-repo", true);
    if (fromRepoAbs) {
      yield* assertNotReadonlyUpstreamPathEffect(preflightConfig, fromRepoAbs, "--from-repo", true);
    }

    // Verify toRepoDir is a valid Git working tree and inspect its remote/branch
    const repoGitMeta = yield* Effect.tryPromise({
      try: async () => {
        const info = await inspectGitRepoFast(toRepoAbs);
        if (!info) {
          throw new ConfigError({
            path: toRepoAbs,
            message: `Target directory '${toRepoAbs}' is not inside a Git working tree.`,
          });
        }
        return {
          gitRoot: info.gitRoot,
          gitDir: info.gitDir,
          originUrl: info.originUrl,
          rawBranch: info.branch,
          branch: info.branch !== "HEAD" ? info.branch : "main",
        };
      },
      catch: (e) =>
        e instanceof ConfigError ? e : new ConfigError({ path: toRepoAbs, message: String(e) }),
    });

    if (args.push && !repoGitMeta.originUrl) {
      return yield* Effect.fail(
        new ConfigError({
          path: repoGitMeta.gitRoot,
          message: `Git repository '${repoGitMeta.gitRoot}' has no 'origin' remote configured; cannot --push.`,
        }),
      );
    }
    if (isPrMode && !repoGitMeta.originUrl) {
      return yield* Effect.fail(
        new ConfigError({
          path: repoGitMeta.gitRoot,
          message: `Git repository '${repoGitMeta.gitRoot}' has no 'origin' remote configured; cannot --pr.`,
        }),
      );
    }

    const parsedPrRemote = isPrMode ? parseGitRemoteForPr(repoGitMeta.originUrl) : null;
    if (isPrMode && !parsedPrRemote) {
      return yield* Effect.fail(
        new ConfigError({
          path: repoGitMeta.gitRoot,
          message: `Could not extract <owner>/<repo> from origin remote URL '${repoGitMeta.originUrl}' for --pr.`,
        }),
      );
    }

    let fromRepoGitMeta: { readonly gitRoot: string; readonly originUrl: string } | null = null;
    if (fromRepoAbs) {
      const oldInfo = yield* Effect.promise(() => inspectGitRepoFast(fromRepoAbs));
      if (!oldInfo) {
        return yield* Effect.fail(
          new ConfigError({
            path: fromRepoAbs,
            message: `--from-repo '${fromRepoAbs}' is not inside a Git working tree.`,
          }),
        );
      }
      if (!oldInfo.originUrl) {
        return yield* Effect.fail(
          new ConfigError({
            path: fromRepoAbs,
            message: `Git repository '${fromRepoAbs}' has no 'origin' remote configured; cannot verify repository identity for --from-repo.`,
          }),
        );
      }
      if (
        oldInfo.gitRoot === repoGitMeta.gitRoot ||
        (repoGitMeta.originUrl &&
          normalizeRepoIdentity(oldInfo.originUrl) === normalizeRepoIdentity(repoGitMeta.originUrl))
      ) {
        return yield* Effect.fail(
          new ConfigError({
            path: fromRepoAbs,
            message: `--from-repo '${fromRepoAbs}' points to the same repository as --to-repo '${repoGitMeta.gitRoot}'. Omit --from-repo for same-repository migrations.`,
          }),
        );
      }
      fromRepoGitMeta = { gitRoot: oldInfo.gitRoot, originUrl: oldInfo.originUrl };
    }

    const { libraryId, binding, libState } = yield* loadSyncedLibrary(args.libraryId);
    const targetSkills: SkillRecord[] = [];
    for (const nm of requestedNames) {
      const sk = yield* findSkillOrFail(libState, nm);
      if (!targetSkills.some((t) => t.id === sk.id)) targetSkills.push(sk);
    }

    // Match existing Source in Notion (by explicit --source or by normalized origin URL)
    let matchedSource: SourceRecord | null = null;
    if (args.sourceQuery?.trim()) {
      const q = args.sourceQuery.trim().toLowerCase();
      matchedSource =
        Object.values(libState.sources).find(
          (s) => s.name.toLowerCase() === q || s.id === normalizeUuid(q),
        ) ?? null;
      if (!matchedSource && !args.push && !isPrMode && !isDryRun) {
        return yield* Effect.fail(
          new NotFoundError({
            entity: "source",
            target: args.sourceQuery,
            message: `Source '${args.sourceQuery}' not found in Notion. Pass --push to auto-register it from '${repoGitMeta.gitRoot}', or run 'ntn-skills source add' first.`,
          }),
        );
      }
    } else if (repoGitMeta.originUrl) {
      const normOrigin = normalizeRepoIdentity(repoGitMeta.originUrl);
      matchedSource =
        Object.values(libState.sources).find(
          (s) => s.enabled && normalizeRepoIdentity(s.repoUrl) === normOrigin,
        ) ?? null;
    }
    if (matchedSource) {
      const roSourceDir = yield* Effect.promise(() =>
        findReadonlyLocalUpstreamForRepoOrSource(
          preflightConfig,
          matchedSource,
          repoGitMeta.originUrl,
        ),
      );
      if (roSourceDir) {
        return yield* Effect.fail(
          new ConflictError({
            kind: "readonly_upstream",
            message: `Refusing --to-repo for Source '${matchedSource.name}': bound to read-only local_upstreams entry '${roSourceDir}' (readonly: true).`,
          }),
        );
      }
    } else if (repoGitMeta.originUrl) {
      const roRepoDir = yield* Effect.promise(() =>
        findReadonlyLocalUpstreamForRepoOrSource(preflightConfig, null, repoGitMeta.originUrl),
      );
      if (roRepoDir) {
        return yield* Effect.fail(
          new ConflictError({
            kind: "readonly_upstream",
            message: `Refusing --to-repo '${repoGitMeta.gitRoot}': remote matches read-only local_upstreams entry '${roRepoDir}' (readonly: true).`,
          }),
        );
      }
    }

    const prMeta = isPrMode
      ? yield* Effect.tryPromise({
          try: async () => {
            const resolvedBranch =
              args.prBranch?.trim() ||
              `feat/ntn-skills-sync-${formatCompactUtcTimestamp(new Date())}-${randomUUID().slice(0, 6)}`;
            await assertValidGitBranchRef(resolvedBranch, repoGitMeta.gitRoot, "--branch");
            const explicitBase = args.prBase?.trim();
            const remoteDefault = explicitBase
              ? null
              : await resolveRemoteDefaultBranch(repoGitMeta.gitDir, repoGitMeta.gitRoot);
            const resolvedBase =
              explicitBase ||
              matchedSource?.ref?.trim() ||
              remoteDefault ||
              (repoGitMeta.rawBranch !== "HEAD" ? repoGitMeta.rawBranch : "main");
            await assertValidGitBranchRef(resolvedBase, repoGitMeta.gitRoot, "--base");
            if (resolvedBranch === resolvedBase) {
              throw new ConfigError({
                message: `--branch '${resolvedBranch}' must differ from --base '${resolvedBase}' in --pr mode.`,
              });
            }
            return { prBranch: resolvedBranch, prBase: resolvedBase };
          },
          catch: (e) => (e instanceof ConfigError ? e : new ConfigError({ message: String(e) })),
        })
      : null;

    const explicitSubdir = args.subdir !== undefined ? args.subdir.trim() : undefined;
    const defaultSubdir = "skills";

    const runMigrate = Effect.gen(function* () {
      const prepared: Array<{
        readonly skill: SkillRecord;
        readonly transition: MigrateTransitionKind;
        readonly destRelPath: string;
        readonly destAbsDir: string;
        readonly tree: Map<string, MaterializedFile>;
        readonly bakedLocalPatch: boolean;
        readonly candidateOldRemoveDir: string | null;
        readonly candidateSameRepoOldDir: string | null;
        readonly sameRepoOldRelPath: string | null;
      }> = [];

      for (const sk of targetSkills) {
        const currentSrc = sk.originSourceId ? (libState.sources[sk.originSourceId] ?? null) : null;
        const currentQual = sk.originSourceId
          ? formatQualifiedSkillCandidate(sk, libState.sources)
          : sk.name;
        const isSameSource = Boolean(
          matchedSource && sk.originSourceId && sk.originSourceId === matchedSource.id,
        );
        const transition: MigrateTransitionKind = !sk.originSourceId
          ? "graduate"
          : isSameSource
            ? "roundtrip"
            : "cross_repo";
        if (transition === "roundtrip" || fromRepoGitMeta) {
          const roBoundDir = yield* Effect.promise(() =>
            findReadonlyLocalUpstreamBindingForSkillAsync(
              preflightConfig,
              sk,
              currentQual,
              currentSrc,
            ),
          );
          if (roBoundDir) {
            return yield* Effect.fail(
              new ConflictError({
                kind: "readonly_upstream",
                message: `Refusing migrate for '${currentQual}': skill is bound to read-only local_upstreams entry '${roBoundDir}' (readonly: true).`,
              }),
            );
          }
        }

        let destRelPath: string;
        if (transition === "roundtrip" && sk.sourcePath && explicitSubdir === undefined) {
          destRelPath = normalizeSourcePathKey(sk.sourcePath);
        } else {
          const chosenSub = explicitSubdir !== undefined ? explicitSubdir : defaultSubdir;
          const cleanSub = chosenSub.replace(/^\/+|\/+$/g, "");
          destRelPath = !cleanSub || cleanSub === "." ? sk.name : `${cleanSub}/${sk.name}`;
        }
        const destAbsDir = yield* Effect.try({
          try: () => assertSafeSubpath(repoGitMeta.gitRoot, destRelPath),
          catch: (e) => (e instanceof ConfigError ? e : new ConfigError({ message: String(e) })),
        });
        yield* assertNotReadonlyUpstreamPathEffect(preflightConfig, destAbsDir, "--to-repo");

        const tree = yield* synthesizeCleanSkillTree({
          skill: sk,
          source: currentSrc,
          bakePatch,
          filesDs: binding.files_ds,
          knownFiles: libState.files,
        });
        const blockedFiles: BlockedSkillFile[] = [];
        let totalBytes = 0;
        for (const [relPath, f] of tree) {
          totalBytes += f.bytes.byteLength;
          const reason = classifySensitiveFile(relPath, f.bytes);
          if (reason) blockedFiles.push({ path: relPath, reason });
        }
        yield* assertNoBlockedSkillFiles({
          rootDir: destAbsDir,
          files: tree,
          blockedFiles,
          fileCount: tree.size,
          totalBytes,
        });

        if (transition === "cross_repo" && fromRepoGitMeta && sk.originSourceId) {
          const oldSrc = libState.sources[sk.originSourceId];
          if (
            !oldSrc ||
            normalizeRepoIdentity(fromRepoGitMeta.originUrl) !==
              normalizeRepoIdentity(oldSrc.repoUrl)
          ) {
            return yield* Effect.fail(
              new ConfigError({
                path: fromRepoGitMeta.gitRoot,
                message: `--from-repo '${fromRepoGitMeta.gitRoot}' (origin '${fromRepoGitMeta.originUrl}') does not match skill '${sk.name}' current Origin '${oldSrc?.repoUrl ?? sk.originSourceId}'.`,
              }),
            );
          }
        }

        const candidateOldRemoveDir =
          transition === "cross_repo" && fromRepoGitMeta && sk.sourcePath
            ? (() => {
                try {
                  return assertSafeSubpath(fromRepoGitMeta.gitRoot, sk.sourcePath);
                } catch {
                  return null;
                }
              })()
            : null;
        if (candidateOldRemoveDir) {
          yield* assertNotReadonlyUpstreamPathEffect(
            preflightConfig,
            candidateOldRemoveDir,
            "--from-repo",
          );
        }

        const oldNormRel = sk.sourcePath ? normalizeSourcePathKey(sk.sourcePath) : "";
        const isSameRepoRelocation =
          transition === "roundtrip" &&
          oldNormRel.length > 0 &&
          oldNormRel !== normalizeSourcePathKey(destRelPath);
        const candidateSameRepoOldDir = isSameRepoRelocation
          ? (() => {
              try {
                return assertSafeSubpath(repoGitMeta.gitRoot, oldNormRel);
              } catch {
                return null;
              }
            })()
          : null;
        if (candidateSameRepoOldDir) {
          yield* assertNotReadonlyUpstreamPathEffect(
            preflightConfig,
            candidateSameRepoOldDir,
            "--to-repo",
          );
        }

        prepared.push({
          skill: sk,
          transition,
          destRelPath,
          destAbsDir,
          tree,
          bakedLocalPatch: Boolean(bakePatch && sk.localPatch?.trim()),
          candidateOldRemoveDir,
          candidateSameRepoOldDir,
          sameRepoOldRelPath: candidateSameRepoOldDir ? oldNormRel : null,
        });
      }

      // Upfront path safety: forbid duplicate destination paths, parent/child path overlaps, or nested sibling skills inside old dirs
      yield* Effect.tryPromise({
        try: async () => {
          for (let i = 0; i < prepared.length; i++) {
            const pi = prepared[i]!;
            if (pi.sameRepoOldRelPath) {
              assertPathsNotNested(
                pi.sameRepoOldRelPath,
                pi.destRelPath,
                `Unsafe same-repo relocation for '${pi.skill.name}'`,
              );
            }
            for (let j = i + 1; j < prepared.length; j++) {
              const pj = prepared[j]!;
              if (pi.destRelPath.toLowerCase() === pj.destRelPath.toLowerCase()) {
                throw new ConflictError({
                  kind: "duplicate_name",
                  message: `Multiple skills ('${pi.skill.name}' and '${pj.skill.name}') map to the same destination directory '${pi.destRelPath}'.`,
                });
              }
              assertPathsNotNested(
                pi.destRelPath,
                pj.destRelPath,
                `Conflicting destination directories for '${pi.skill.name}' and '${pj.skill.name}'`,
              );
              if (pi.sameRepoOldRelPath) {
                assertPathsNotNested(
                  pi.sameRepoOldRelPath,
                  pj.destRelPath,
                  `Relocation of '${pi.skill.name}' overlaps '${pj.skill.name}'`,
                );
              }
              if (pj.sameRepoOldRelPath) {
                assertPathsNotNested(
                  pj.sameRepoOldRelPath,
                  pi.destRelPath,
                  `Relocation of '${pj.skill.name}' overlaps '${pi.skill.name}'`,
                );
              }
            }
            if (args.push) {
              for (const dirToRemove of [pi.candidateSameRepoOldDir, pi.candidateOldRemoveDir]) {
                if (!dirToRemove) continue;
                const nestedSibling = await findNestedSiblingSkillMarkdown(dirToRemove);
                if (nestedSibling) {
                  throw new ConflictError({
                    kind: "nested_skill_overlap",
                    message: `Refusing to remove old skill directory '${dirToRemove}' for '${pi.skill.name}' because it contains nested sibling skill '${nestedSibling}'. Relocate nested skills first.`,
                  });
                }
              }
            }
          }
        },
        catch: (e) => (e instanceof ConflictError ? e : new StoreError({ message: String(e) })),
      });

      if (isDryRun) {
        return {
          dryRun: true,
          toRepoDir: repoGitMeta.gitRoot,
          repoOriginUrl: repoGitMeta.originUrl,
          targetSourceId: matchedSource?.id ?? null,
          targetSourceName:
            matchedSource?.name ??
            args.sourceQuery?.trim() ??
            nodePath.basename(repoGitMeta.gitRoot),
          targetSourcePolicy: matchedSource?.policy ?? null,
          createdSource: !matchedSource && Boolean(args.push) && !isPrMode,
          committedAndPushed: false,
          commitSha: null,
          reboundInNotion: false,
          pushedOldRepoCommit: null,
          ...(isPrMode && prMeta
            ? {
                prMode: true,
                prBranch: prMeta.prBranch,
                prBase: prMeta.prBase,
                prUrl: null,
                alreadyUpToDate: false,
              }
            : {}),
          items: prepared.map((p) => ({
            skillId: p.skill.id,
            skillName: p.skill.name,
            transition: p.transition,
            destRelPath: p.destRelPath,
            destAbsDir: p.destAbsDir,
            fileCount: p.tree.size,
            bakedLocalPatch: p.bakedLocalPatch,
            oldSourceId: p.skill.originSourceId,
            oldSourcePath: p.skill.sourcePath,
            removedOldRepoDir: args.push
              ? (p.candidateOldRemoveDir ?? p.candidateSameRepoOldDir)
              : null,
          })),
        } satisfies MigrateSkillsReport;
      }

      // Zero-pollution isolated Git worktree PR flow (--pr): never mutates --to-repo working tree or prematurely rebinds Notion!
      if (isPrMode && prMeta && parsedPrRemote) {
        const { prBranch, prBase } = prMeta;
        const bypassProxy = shouldBypassProxyForUrl(repoGitMeta.originUrl);
        const prOutcome = yield* Effect.tryPromise({
          try: async () => {
            // Prune any orphaned temporary PR worktrees left behind by dead PIDs (e.g. SIGKILL)
            const gitDirEntries = await fsp.readdir(repoGitMeta.gitDir).catch(() => [] as string[]);
            let prunedDeadWt = false;
            for (const entryName of gitDirEntries) {
              const m = entryName.match(/^ntn-pr-worktree-(\d+)-[0-9a-f-]+$/i);
              if (!m?.[1]) continue;
              const pidNum = Number.parseInt(m[1], 10);
              let alive = false;
              if (Number.isFinite(pidNum) && pidNum > 0) {
                try {
                  process.kill(pidNum, 0);
                  alive = true;
                } catch (err: unknown) {
                  alive = (err as NodeJS.ErrnoException)?.code === "EPERM";
                }
              }
              if (!alive) {
                await removeInternalCachePath(nodePath.join(repoGitMeta.gitDir, entryName)).catch(
                  () => undefined,
                );
                prunedDeadWt = true;
              }
            }
            if (prunedDeadWt) {
              await runGitCmd(["worktree", "prune"], repoGitMeta.gitRoot, true).catch(
                () => undefined,
              );
            }

            const branchExistsRes = await runGitCmd(
              ["show-ref", "--verify", "--quiet", `refs/heads/${prBranch}`],
              repoGitMeta.gitRoot,
              true,
            );
            if (branchExistsRes.code === 0) {
              throw new ConflictError({
                kind: "duplicate_name",
                message: `Local branch '${prBranch}' already exists in '${repoGitMeta.gitRoot}'. Pass a fresh --branch <name> or delete the stale local branch first.`,
              });
            }

            const fetchRes = await runGitCmd(
              ["fetch", "-q", "origin", prBase],
              repoGitMeta.gitRoot,
              bypassProxy,
              repoGitMeta.originUrl,
            );
            if (fetchRes.code !== 0) {
              throw new UpstreamError({
                url: repoGitMeta.originUrl,
                message: `git fetch origin ${prBase} failed in '${repoGitMeta.gitRoot}': ${fetchRes.stderr.trim() || fetchRes.stdout.trim()}`,
              });
            }

            const wtDir = nodePath.join(
              repoGitMeta.gitDir,
              `ntn-pr-worktree-${process.pid}-${randomUUID().slice(0, 8)}`,
            );
            let createdLocalBranch = false;
            try {
              const addWt = await runGitCmd(
                ["worktree", "add", "-q", "-b", prBranch, wtDir, "FETCH_HEAD"],
                repoGitMeta.gitRoot,
                true,
              );
              if (addWt.code !== 0) {
                throw new UpstreamError({
                  url: repoGitMeta.originUrl,
                  message: `git worktree add -b ${prBranch} failed in '${repoGitMeta.gitRoot}': ${addWt.stderr.trim() || addWt.stdout.trim()}`,
                });
              }
              createdLocalBranch = true;

              const wtRelPathsSet = new Set<string>();
              for (const p of prepared) {
                if (p.sameRepoOldRelPath) {
                  const oldInWt = assertSafeSubpath(wtDir, p.sameRepoOldRelPath);
                  const nestedInWt = await findNestedSiblingSkillMarkdown(oldInWt);
                  if (nestedInWt) {
                    throw new ConflictError({
                      kind: "nested_skill_overlap",
                      message: `Refusing to relocate '${p.sameRepoOldRelPath}' for '${p.skill.name}' because it contains nested sibling skill '${nestedInWt}'.`,
                    });
                  }
                  await removeInternalCachePath(oldInWt).catch(() => undefined);
                  if (p.sameRepoOldRelPath.toLowerCase() === p.destRelPath.toLowerCase()) {
                    await runGitCmd(
                      ["rm", "-r", "--cached", "--ignore-unmatch", "--", p.sameRepoOldRelPath],
                      wtDir,
                      true,
                    );
                  }
                  wtRelPathsSet.add(p.sameRepoOldRelPath);
                }
                const destInWt = assertSafeSubpath(wtDir, p.destRelPath);
                await writeCleanSkillTreeToDir(destInWt, p.tree, { ephemeralWorktree: true });
                wtRelPathsSet.add(p.destRelPath);
              }

              const wtRelPaths = [...wtRelPathsSet];
              const addRes = await runGitCmd(["add", "-A", "--", ...wtRelPaths], wtDir, true);
              if (addRes.code !== 0) {
                throw new UpstreamError({
                  url: repoGitMeta.originUrl,
                  message: `git add failed in temporary PR worktree: ${addRes.stderr.trim() || addRes.stdout.trim()}`,
                });
              }

              const diffRes = await runGitCmd(
                ["diff", "--cached", "--quiet", "--", ...wtRelPaths],
                wtDir,
                true,
              );
              if (diffRes.code === 0) {
                return {
                  alreadyUpToDate: true as const,
                  commitSha: null,
                  prUrl: null,
                };
              }
              if (diffRes.code !== 1) {
                throw new UpstreamError({
                  url: repoGitMeta.originUrl,
                  message: `git diff --cached failed in temporary PR worktree: ${diffRes.stderr.trim() || diffRes.stdout.trim()}`,
                });
              }

              const commitMsg =
                args.commitMessage ??
                `feat(skills): sync ${prepared.map((p) => p.skill.name).join(", ")}`;
              const commitRes = await runGitCmd(
                ["commit", "-q", "-m", commitMsg, "--", ...wtRelPaths],
                wtDir,
                true,
              );
              if (commitRes.code !== 0) {
                throw new UpstreamError({
                  url: repoGitMeta.originUrl,
                  message: `git commit failed in temporary PR worktree: ${commitRes.stderr.trim() || commitRes.stdout.trim()}`,
                });
              }

              const headRes = await runGitCmd(["rev-parse", "HEAD"], wtDir, true);
              const prCommitSha =
                headRes.code === 0 && headRes.stdout.trim() ? headRes.stdout.trim() : null;
              if (!prCommitSha) {
                throw new UpstreamError({
                  url: repoGitMeta.originUrl,
                  message: "Failed resolving HEAD SHA in temporary PR worktree.",
                });
              }

              const pushArgs = ["push", "-q"];
              if (args.prBranch?.trim()) {
                const lsRemoteBranch = await runGitCmd(
                  ["ls-remote", "--heads", "origin", `refs/heads/${prBranch}`],
                  wtDir,
                  bypassProxy,
                  repoGitMeta.originUrl,
                );
                const existingRemoteSha = lsRemoteBranch.stdout.trim().split(/\s+/)[0] ?? "";
                if (/^[0-9a-f]{40}$/i.test(existingRemoteSha)) {
                  pushArgs.push(`--force-with-lease=refs/heads/${prBranch}:${existingRemoteSha}`);
                }
              }
              pushArgs.push("origin", `HEAD:refs/heads/${prBranch}`);
              const pushRes = await runGitCmd(pushArgs, wtDir, bypassProxy, repoGitMeta.originUrl);
              if (pushRes.code !== 0) {
                throw new UpstreamError({
                  url: repoGitMeta.originUrl,
                  message: `git push origin HEAD:refs/heads/${prBranch} failed: ${pushRes.stderr.trim() || pushRes.stdout.trim()}`,
                });
              }

              const ghBin = process.env.NTN_SKILLS_GH_BIN?.trim() || "gh";
              const prTitle = args.prTitle?.trim() || commitMsg;
              const defaultBodyLines = [
                `Synchronized ${prepared.length} skill(s) from Notion via \`ntn-skills migrate --pr\`:`,
                "",
                ...prepared.map(
                  (p) =>
                    `- \`${p.skill.name}\` (\`${p.transition}\` -> \`${p.destRelPath}\`, ${p.tree.size} file(s))`,
                ),
              ];
              const prBody = args.prBody !== undefined ? args.prBody : defaultBodyLines.join("\n");
              const ghExtraEnv: Record<string, string> = {};
              if (parsedPrRemote.host && parsedPrRemote.host !== "github.com") {
                ghExtraEnv.GH_HOST = parsedPrRemote.host;
              }
              const ghRes = await runSubprocessCmd(
                ghBin,
                [
                  "pr",
                  "create",
                  "--base",
                  prBase,
                  "--head",
                  prBranch,
                  "--title",
                  prTitle,
                  "--body",
                  prBody,
                  "-R",
                  parsedPrRemote.ownerRepo,
                ],
                wtDir,
                bypassProxy,
                ghExtraEnv,
              );
              if (ghRes.code !== 0) {
                throw new UpstreamError({
                  url: repoGitMeta.originUrl,
                  message: `gh pr create failed (branch '${prBranch}' was pushed to origin): ${ghRes.stderr.trim() || ghRes.stdout.trim()}`,
                });
              }
              const normalizedPrUrl = normalizePrUrlForOrigin(
                ghRes.stdout || ghRes.stderr,
                repoGitMeta.originUrl,
              );
              return {
                alreadyUpToDate: false as const,
                commitSha: prCommitSha,
                prUrl: normalizedPrUrl || null,
              };
            } finally {
              await runGitCmd(
                ["worktree", "remove", "--force", wtDir],
                repoGitMeta.gitRoot,
                true,
              ).catch(() => undefined);
              await removeInternalCachePath(wtDir).catch(() => undefined);
              await runGitCmd(["worktree", "prune"], repoGitMeta.gitRoot, true).catch(
                () => undefined,
              );
              if (createdLocalBranch) {
                await runGitCmd(["branch", "-D", prBranch], repoGitMeta.gitRoot, true).catch(
                  () => undefined,
                );
              }
            }
          },
          catch: (e) =>
            e instanceof ConfigError ||
            e instanceof ConflictError ||
            e instanceof UpstreamError ||
            e instanceof StoreError
              ? e
              : new UpstreamError({ url: repoGitMeta.originUrl, message: String(e) }),
        });

        return {
          dryRun: false,
          toRepoDir: repoGitMeta.gitRoot,
          repoOriginUrl: repoGitMeta.originUrl,
          targetSourceId: matchedSource?.id ?? null,
          targetSourceName:
            matchedSource?.name ??
            (args.sourceQuery?.trim() || nodePath.basename(repoGitMeta.gitRoot)),
          targetSourcePolicy: matchedSource?.policy ?? null,
          createdSource: false,
          committedAndPushed: !prOutcome.alreadyUpToDate,
          commitSha: prOutcome.commitSha,
          reboundInNotion: false,
          pushedOldRepoCommit: null,
          prMode: true,
          prBranch,
          prBase,
          prUrl: prOutcome.prUrl,
          alreadyUpToDate: prOutcome.alreadyUpToDate,
          items: prepared.map((p) => ({
            skillId: p.skill.id,
            skillName: p.skill.name,
            transition: p.transition,
            destRelPath: p.destRelPath,
            destAbsDir: p.destAbsDir,
            fileCount: p.tree.size,
            bakedLocalPatch: p.bakedLocalPatch,
            oldSourceId: p.skill.originSourceId,
            oldSourcePath: p.skill.sourcePath,
            removedOldRepoDir: null,
          })),
        } satisfies MigrateSkillsReport;
      }

      // Step 1: Materialize clean baked skill trees into target Git repo working directory
      if (args.push) {
        const targetTouchedRelPaths = [
          ...prepared.map((p) => p.destRelPath),
          ...prepared.map((p) => p.sameRepoOldRelPath).filter((x): x is string => Boolean(x)),
        ];
        yield* assertGitPathsCleanEffect(repoGitMeta.gitRoot, targetTouchedRelPaths);
        yield* preflightFastForwardPullIfClean(repoGitMeta.gitRoot);
        const needOldRepoCleanup =
          fromRepoAbs &&
          fromRepoAbs !== repoGitMeta.gitRoot &&
          prepared.some((p) => Boolean(p.candidateOldRemoveDir));
        if (needOldRepoCleanup) {
          const oldRepoRelPaths = prepared
            .filter((p) => Boolean(p.candidateOldRemoveDir))
            .map((p) => normalizeSourcePathKey(p.skill.sourcePath));
          yield* assertGitPathsCleanEffect(fromRepoAbs, oldRepoRelPaths, true);
          yield* preflightFastForwardPullIfClean(fromRepoAbs);
        }
      } else {
        yield* assertGitPathsCleanEffect(
          repoGitMeta.gitRoot,
          prepared.map((p) => p.destRelPath),
        );
      }

      const removedOldDirBySkillId = new Map<string, string>();
      const sameRepoRelocatedOldRelPaths: string[] = [];
      const relocBackups: Array<{
        readonly skillId: string;
        readonly oldAbsDir: string;
        readonly oldRelPath: string;
        readonly backupDir: string;
      }> = [];
      const newlyCreatedDestDirs: string[] = [];
      const relocStageRoot = nodePath.join(
        repoGitMeta.gitRoot,
        ".git",
        `ntn-reloc-stage-${process.pid}-${randomUUID().slice(0, 8)}`,
      );

      for (let idx = 0; idx < prepared.length; idx++) {
        const p = prepared[idx]!;
        if (args.push && p.candidateSameRepoOldDir && p.sameRepoOldRelPath) {
          const oldExists = yield* Effect.promise(() =>
            fsp
              .stat(p.candidateSameRepoOldDir!)
              .then((s) => s.isDirectory())
              .catch(() => false),
          );
          if (oldExists) {
            const backupDir = nodePath.join(relocStageRoot, String(idx));
            yield* Effect.tryPromise(async () => {
              await fsp.mkdir(relocStageRoot, { recursive: true });
              await fsp.rename(p.candidateSameRepoOldDir!, backupDir);
              if (p.sameRepoOldRelPath!.toLowerCase() === p.destRelPath.toLowerCase()) {
                // Force Git index on case-insensitive FS (macOS APFS core.ignorecase=true) to drop old-case tree entry
                await runGitCmd(
                  ["rm", "-r", "--cached", "--ignore-unmatch", "--", p.sameRepoOldRelPath!],
                  repoGitMeta.gitRoot,
                  true,
                );
              }
            }).pipe(
              Effect.mapError(
                (e) => new StoreError({ path: p.candidateSameRepoOldDir!, message: String(e) }),
              ),
            );
            relocBackups.push({
              skillId: p.skill.id,
              oldAbsDir: p.candidateSameRepoOldDir,
              oldRelPath: p.sameRepoOldRelPath,
              backupDir,
            });
            removedOldDirBySkillId.set(p.skill.id, p.candidateSameRepoOldDir);
            sameRepoRelocatedOldRelPaths.push(p.sameRepoOldRelPath);
          }
        }
        const destPreExisted = yield* Effect.promise(() =>
          fsp
            .stat(p.destAbsDir)
            .then(() => true)
            .catch(() => false),
        );
        if (!destPreExisted) {
          newlyCreatedDestDirs.push(p.destAbsDir);
        }
        yield* Effect.tryPromise(() => writeCleanSkillTreeToDir(p.destAbsDir, p.tree)).pipe(
          Effect.mapError((e) => new StoreError({ path: p.destAbsDir, message: String(e) })),
        );
      }

      if (!args.push) {
        return {
          dryRun: false,
          toRepoDir: repoGitMeta.gitRoot,
          repoOriginUrl: repoGitMeta.originUrl,
          targetSourceId: matchedSource?.id ?? null,
          targetSourceName: matchedSource?.name ?? null,
          targetSourcePolicy: matchedSource?.policy ?? null,
          createdSource: false,
          committedAndPushed: false,
          commitSha: null,
          reboundInNotion: false,
          pushedOldRepoCommit: null,
          items: prepared.map((p) => ({
            skillId: p.skill.id,
            skillName: p.skill.name,
            transition: p.transition,
            destRelPath: p.destRelPath,
            destAbsDir: p.destAbsDir,
            fileCount: p.tree.size,
            bakedLocalPatch: p.bakedLocalPatch,
            oldSourceId: p.skill.originSourceId,
            oldSourcePath: p.skill.sourcePath,
            removedOldRepoDir: removedOldDirBySkillId.get(p.skill.id) ?? null,
          })),
        } satisfies MigrateSkillsReport;
      }

      // Step 2: Commit & push target repository FIRST (with transactional rollback of staged same-repo relocations on failure!)
      const targetCommitRelPaths = [
        ...new Set([...prepared.map((p) => p.destRelPath), ...sameRepoRelocatedOldRelPaths]),
      ];
      const preCommitHeadSha = yield* Effect.promise(async () => {
        const info = await inspectGitRepoFast(repoGitMeta.gitRoot);
        return info ? readGitHeadShaFast(info.gitDir, repoGitMeta.gitRoot) : null;
      });
      const commitSha = (yield* commitAndPushPathsInRepo({
        repoDir: repoGitMeta.gitRoot,
        relPaths: targetCommitRelPaths,
        message:
          args.commitMessage ??
          `feat(skills): sync ${prepared.map((p) => p.skill.name).join(", ")}`,
      }).pipe(
        Effect.tapError(() =>
          Effect.promise(async () => {
            if (relocBackups.length > 0) {
              if (preCommitHeadSha) {
                await runGitCmd(
                  ["reset", "--soft", preCommitHeadSha],
                  repoGitMeta.gitRoot,
                  true,
                ).catch(() => undefined);
              }
              await runGitCmd(
                ["reset", "-q", "HEAD", "--", ...targetCommitRelPaths],
                repoGitMeta.gitRoot,
                true,
              ).catch(() => undefined);
              for (const createdDir of newlyCreatedDestDirs) {
                await removeInternalCachePath(createdDir).catch(() => undefined);
              }
              for (const b of relocBackups) {
                await fsp
                  .mkdir(nodePath.dirname(b.oldAbsDir), { recursive: true })
                  .catch(() => undefined);
                await fsp.rename(b.backupDir, b.oldAbsDir).catch(() => undefined);
              }
              await runGitCmd(
                ["checkout", "-q", "HEAD", "--", ...relocBackups.map((b) => b.oldRelPath)],
                repoGitMeta.gitRoot,
                true,
              ).catch(() => undefined);
              await removeInternalCachePath(relocStageRoot).catch(() => undefined);
            }
          }),
        ),
      ))!;

      if (relocBackups.length > 0) {
        yield* Effect.promise(async () => {
          for (const b of relocBackups) {
            await removeInternalCachePath(b.backupDir).catch(() => undefined);
          }
          await removeInternalCachePath(relocStageRoot).catch(() => undefined);
        });
      }

      // Ensure target Source row exists in Notion (auto-register without creating duplicate skill rows!)
      let createdSource = false;
      let activeTargetSource = matchedSource;
      let workingLibState = libState;
      if (!activeTargetSource) {
        const newSourceName = args.sourceQuery?.trim() || nodePath.basename(repoGitMeta.gitRoot);
        activeTargetSource = yield* notion.createSourcePage({
          libraryId,
          sourcesDs: binding.sources_ds,
          name: newSourceName,
          repoUrl: normalizeGitRemoteUrl(repoGitMeta.originUrl),
          ref: repoGitMeta.branch,
          pinnedCommit: commitSha,
          policy: "track",
          enabled: true,
        });
        createdSource = true;
      } else {
        const expandedRootPrefix = expandRootPrefixForPaths(
          activeTargetSource.rootPrefix,
          prepared.map((p) => p.destRelPath),
        );
        if (expandedRootPrefix !== null) {
          yield* notion.updateSourceProps({
            libraryId,
            sourcesDs: binding.sources_ds,
            sourceId: activeTargetSource.id,
            rootPrefix: expandedRootPrefix,
          });
          activeTargetSource = { ...activeTargetSource, rootPrefix: expandedRootPrefix };
          workingLibState = {
            ...libState,
            sources: { ...libState.sources, [activeTargetSource.id]: activeTargetSource },
          };
        }
      }

      // Step 3: Atomically rebind Notion Skills -> activeTargetSource BEFORE touching old repo!
      const allArchivedFileIds: string[] = [];
      yield* Effect.forEach(
        prepared,
        (p) =>
          Effect.gen(function* () {
            const subtreeFiles = yield* upstream.fetchSubtree({
              repoUrl: activeTargetSource!.repoUrl,
              commitSha,
              sourcePath: p.destRelPath,
            });
            const subDigest = computeSubtreeDigest(subtreeFiles);

            const liveFiles = yield* getSkillFilesHydrated({
              filesDs: binding.files_ds,
              skillId: p.skill.id,
              knownFiles: libState.files,
            });
            for (const rf of liveFiles) {
              yield* notion.archivePage({ libraryId, pageId: rf.id });
              allArchivedFileIds.push(rf.id);
            }

            yield* notion.syncUpstreamFilesChildPage({
              libraryId,
              skillId: p.skill.id,
              markdown: upstream.renderUpstreamFilesIndex({
                repoUrl: activeTargetSource!.repoUrl,
                commitSha,
                sourcePath: p.destRelPath,
                files: subtreeFiles,
              }),
            });

            const cleanMainMd = new TextDecoder().decode(p.tree.get("SKILL.md")!.bytes);
            yield* notion.writeSkillBody({
              libraryId,
              skillId: p.skill.id,
              markdownBody: cleanMainMd,
              preserveUpstreamChild: true,
            });
            const rb = yield* notion.readSkillBody(p.skill.id);

            yield* notion.updateSkillProps({
              libraryId,
              skillId: p.skill.id,
              enabled: true,
              status: "active",
              originSourceId: activeTargetSource!.id,
              sourcePath: p.destRelPath,
              customMain: false,
              customDescription: false,
              ...(bakePatch ? { localPatch: "" } : {}),
              previewHash: sha256Hex(rb.rawMarkdown),
              revision: makeRevisionStamp(subDigest),
            });
          }),
        { concurrency: MIGRATE_CONCURRENCY },
      );

      const siblingTouchedSkillIds: string[] = [];
      if (!createdSource && commitSha !== activeTargetSource.pinnedCommit) {
        const targetSibRes = yield* advanceSourcePinWithSiblingReconcile({
          libraryId,
          sourcesDs: binding.sources_ds,
          source: activeTargetSource,
          newCommitSha: commitSha,
          libState: workingLibState,
          excludedSkillIds: new Set(prepared.map((p) => p.skill.id)),
        });
        siblingTouchedSkillIds.push(...targetSibRes.touchedSkillIds);
        allArchivedFileIds.push(...targetSibRes.archivedFileIds);
      }

      // Step 4: ONLY AFTER Notion Origin points to target Source, remove old directories from --from-repo!
      const removedOldRelPaths: string[] = [];
      const affectedOldSourceIds = new Set<string>();

      if (fromRepoGitMeta && fromRepoGitMeta.gitRoot !== repoGitMeta.gitRoot) {
        for (const p of prepared) {
          if (!p.candidateOldRemoveDir) continue;
          const removedPath = yield* Effect.tryPromise({
            try: () => removeGitTrackedSubdirSafely(fromRepoGitMeta.gitRoot, p.skill.sourcePath),
            catch: (e) =>
              e instanceof ConfigError
                ? e
                : new StoreError({ path: p.candidateOldRemoveDir!, message: String(e) }),
          });
          if (removedPath) {
            removedOldDirBySkillId.set(p.skill.id, removedPath);
            removedOldRelPaths.push(normalizeSourcePathKey(p.skill.sourcePath));
            if (p.skill.originSourceId) affectedOldSourceIds.add(p.skill.originSourceId);
          }
        }
      }

      let pushedOldRepoCommit: string | null = null;
      const touchedSourceIds: string[] = [activeTargetSource.id];
      if (
        fromRepoGitMeta &&
        fromRepoGitMeta.gitRoot !== repoGitMeta.gitRoot &&
        removedOldRelPaths.length > 0
      ) {
        pushedOldRepoCommit = yield* commitAndPushPathsInRepo({
          repoDir: fromRepoGitMeta.gitRoot,
          relPaths: removedOldRelPaths,
          message: `chore(skills): migrate ${prepared.map((p) => p.skill.name).join(", ")} to ${activeTargetSource.name}`,
        });
        if (pushedOldRepoCommit) {
          for (const oldSrcId of affectedOldSourceIds) {
            const oldSrc = workingLibState.sources[oldSrcId];
            if (oldSrc?.enabled && oldSrcId !== activeTargetSource.id) {
              const oldSibRes = yield* advanceSourcePinWithSiblingReconcile({
                libraryId,
                sourcesDs: binding.sources_ds,
                source: oldSrc,
                newCommitSha: pushedOldRepoCommit,
                libState: workingLibState,
                excludedSkillIds: new Set(prepared.map((p) => p.skill.id)),
              });
              siblingTouchedSkillIds.push(...oldSibRes.touchedSkillIds);
              allArchivedFileIds.push(...oldSibRes.archivedFileIds);
              touchedSourceIds.push(oldSrcId);
            }
          }
        }
      }

      // Step 5: Coalesced local sync
      yield* syncCommand({
        libraryId,
        dedupeWindowMs: 0,
        readYourWrites: {
          sourceIds: touchedSourceIds,
          skillIds: [...prepared.map((p) => p.skill.id), ...siblingTouchedSkillIds],
          archivedFileIds: allArchivedFileIds,
        },
      });

      return {
        dryRun: false,
        toRepoDir: repoGitMeta.gitRoot,
        repoOriginUrl: repoGitMeta.originUrl,
        targetSourceId: activeTargetSource.id,
        targetSourceName: activeTargetSource.name,
        targetSourcePolicy: activeTargetSource.policy,
        createdSource,
        committedAndPushed: true,
        commitSha,
        reboundInNotion: true,
        pushedOldRepoCommit,
        items: prepared.map((p) => ({
          skillId: p.skill.id,
          skillName: p.skill.name,
          transition: p.transition,
          destRelPath: p.destRelPath,
          destAbsDir: p.destAbsDir,
          fileCount: p.tree.size,
          bakedLocalPatch: p.bakedLocalPatch,
          oldSourceId: p.skill.originSourceId,
          oldSourcePath: p.skill.sourcePath,
          removedOldRepoDir: removedOldDirBySkillId.get(p.skill.id) ?? null,
        })),
      } satisfies MigrateSkillsReport;
    });

    return isDryRun
      ? yield* runMigrate
      : yield* store.withExclusiveLock(
          `upstream-${libShortHash(libraryId)}`,
          store.withExclusiveLock(
            `push-${libraryId.slice(0, 8)}`,
            store.withLibrarySyncLock(libraryId, runMigrate, 120_000),
            120_000,
          ),
          120_000,
        );
  });
}

// ============================================================================
// 4. Owned-Repo Bilateral Removal & Notion Trash Archival (ntn-skills rm)
// ============================================================================

export interface OwnedRepoCheckoutMatch {
  readonly repoRoot: string;
  readonly gitDir: string;
  readonly originUrl: string;
  readonly branch: string;
  readonly viaLocalUpstreams: boolean;
}

export interface OwnedRepoRemovalHint {
  readonly skillId: string;
  readonly skillName: string;
  readonly qualifiedName: string;
  readonly sourceId: string;
  readonly sourceName: string;
  readonly localRepoDir: string;
}

export interface RemoveSkillItemResult {
  readonly skillId: string;
  readonly skillName: string;
  readonly qualifiedName: string;
  readonly originSourceId: string | null;
  readonly originSourceName: string | null;
  readonly sourcePath: string;
  readonly action: "retired" | "archived";
  readonly removedRepoDir: string | null;
  readonly archivedSupportingFiles: number;
}

export interface RemoveSkillsBatchOptions {
  readonly names: ReadonlyArray<string>;
  readonly intoTarget?: string;
  readonly rewireRequires?: boolean;
  readonly force?: boolean;
  readonly rmFromRepo?: boolean;
  readonly fromRepoDir?: string;
  readonly push?: boolean;
  readonly commitMessage?: string;
  readonly archive?: boolean;
  readonly dryRun?: boolean;
  readonly libraryId?: string;
}

export interface RemoveSkillsBatchReport {
  readonly dryRun: boolean;
  readonly items: ReadonlyArray<RemoveSkillItemResult>;
  readonly pushedRepoCommits: Readonly<Record<string, string>>;
  readonly ownedRepoHints: ReadonlyArray<OwnedRepoRemovalHint>;
  readonly supersededInto?: string;
  readonly registeredAliases?: ReadonlyArray<string>;
  readonly rewiredDependents?: ReadonlyArray<string>;
}

async function findReadonlyLocalUpstreamForRepoOrSource(
  config: ConfigFile,
  source: SourceRecord | null,
  originUrl?: string,
): Promise<string | null> {
  const targetIdentity = normalizeRepoIdentity(originUrl || source?.repoUrl || "");
  for (const lu of getConfiguredLocalUpstreams(config)) {
    if (lu.enabled === false || !lu.readonly) continue;
    if (source && lu.source?.trim() && sourceMatchesConfiguredName(source, lu.source)) {
      return lu.dir;
    }
    if (lu.to?.trim()) continue;
    const absDir = resolveHomePath(lu.dir);
    const realDir = await fsp.realpath(absDir).catch(() => absDir);
    const gitInfo = await inspectGitRepoFast(absDir);
    if (gitInfo && (gitInfo.gitRoot === absDir || gitInfo.gitRoot === realDir)) {
      const luIdentity = normalizeRepoIdentity(
        gitInfo.originUrl || pathToFileURL(gitInfo.gitRoot).toString(),
      );
      if (targetIdentity && luIdentity && luIdentity === targetIdentity) {
        return lu.dir;
      }
    }
  }
  return null;
}

async function findReadonlyLocalUpstreamBindingForSkillAsync(
  config: ConfigFile,
  skill: SkillRecord,
  qualifiedName: string,
  source: SourceRecord | null,
): Promise<string | null> {
  const skillLower = skill.name.toLowerCase();
  const skillSlug = normalizeSkillSlug(skill.name);
  const qualLower = qualifiedName.toLowerCase();
  const srcIdentity = source ? normalizeRepoIdentity(source.repoUrl) : "";
  const cleanSkillSourcePath = skill.sourcePath ? normalizeSourcePathKey(skill.sourcePath) : "";
  for (const lu of getConfiguredLocalUpstreams(config)) {
    if (lu.enabled === false || !lu.readonly) continue;
    if (source && lu.source?.trim() && sourceMatchesConfiguredName(source, lu.source)) {
      return lu.dir;
    }
    const rawTo = lu.to?.trim() ?? "";
    if (rawTo) {
      const toLower = rawTo.toLowerCase();
      const toStripped = toLower.includes("/") ? toLower.split("/").slice(1).join("/") : toLower;
      const toSlug = normalizeSkillSlug(toStripped);
      const scopedMatch = toLower.includes("/") ? toLower === qualLower : true;
      if (
        toLower === qualLower ||
        (scopedMatch &&
          (toStripped === skillLower || (Boolean(skillSlug) && toSlug === skillSlug))) ||
        (!skill.originSourceId && toLower === `native/${skillLower}`)
      ) {
        return lu.dir;
      }
    } else if (!lu.source?.trim()) {
      const absDir = resolveHomePath(lu.dir);
      const realDir = await fsp.realpath(absDir).catch(() => absDir);
      const gitInfo = await inspectGitRepoFast(absDir);
      if (gitInfo && source) {
        const luIdentity = normalizeRepoIdentity(
          gitInfo.originUrl || pathToFileURL(gitInfo.gitRoot).toString(),
        );
        if (srcIdentity && luIdentity === srcIdentity) {
          if (gitInfo.gitRoot === absDir || gitInfo.gitRoot === realDir) {
            return lu.dir;
          }
          const relInGit = normalizeSourcePathKey(nodePath.relative(gitInfo.gitRoot, realDir));
          if (cleanSkillSourcePath && relInGit === cleanSkillSourcePath) {
            return lu.dir;
          }
        }
        continue;
      }
      const baseSlug = normalizeSkillSlug(nodePath.basename(absDir));
      if (!source && baseSlug && baseSlug === skillSlug) {
        return lu.dir;
      }
    }
  }
  return null;
}

function sourceMatchesConfiguredName(src: SourceRecord, rawQuery: string): boolean {
  const q = rawQuery.trim();
  if (!q) return false;
  const lower = q.toLowerCase();
  if (src.name.toLowerCase() === lower) return true;
  const slug = normalizeSkillSlug(q);
  if (slug && normalizeSkillSlug(src.name) === slug) return true;
  if (/^[0-9a-f-]{32,36}$/i.test(q) && normalizeUuid(q) === src.id) return true;
  return false;
}

function normalizeTrackedBranchRef(rawRef: string): string | null {
  const trimmed = rawRef.trim().replace(/^refs\/heads\//, "");
  if (!trimmed || trimmed === "HEAD" || /^[0-9a-f]{40}$/i.test(trimmed)) {
    return null;
  }
  return trimmed;
}

export async function resolveOwnedRepoCheckoutForSource(args: {
  readonly config: ConfigFile;
  readonly source: SourceRecord;
  readonly skillName: string;
  readonly qualifiedName?: string;
  readonly explicitFromRepoDir?: string;
  readonly requireOwned: boolean;
}): Promise<OwnedRepoCheckoutMatch | null> {
  const srcIdentity = normalizeRepoIdentity(args.source.repoUrl);
  const targetLabel = args.qualifiedName ?? args.skillName;
  if (args.explicitFromRepoDir?.trim()) {
    const resolvedDir = resolveHomePath(args.explicitFromRepoDir.trim());
    const roConflict = await findReadonlyLocalUpstreamPathConflict(
      args.config,
      resolvedDir,
      "--from-repo",
      true,
    );
    if (roConflict) {
      if (args.requireOwned) throw roConflict;
      return null;
    }
    const roSourceDir = await findReadonlyLocalUpstreamForRepoOrSource(args.config, args.source);
    if (roSourceDir) {
      if (args.requireOwned) {
        throw new ConflictError({
          kind: "readonly_upstream",
          message: `Refusing --rm-from-repo for '${targetLabel}': Source '${args.source.name}' is bound to read-only local_upstreams entry '${roSourceDir}' (readonly: true). Run 'ntn-skills rm "${targetLabel}"' without --rm-from-repo to soft-retire in Notion.`,
        });
      }
      return null;
    }
    const gitInfo = await inspectGitRepoFast(resolvedDir);
    if (!gitInfo) {
      throw new ConfigError({
        path: resolvedDir,
        message: `'--from-repo ${resolvedDir}' is not a valid Git repository checkout.`,
      });
    }
    const repoIdentity = gitInfo.originUrl ? normalizeRepoIdentity(gitInfo.originUrl) : "";
    if (!repoIdentity || !srcIdentity || repoIdentity !== srcIdentity) {
      throw new ConfigError({
        path: resolvedDir,
        message: `Refusing --rm-from-repo for '${targetLabel}': '--from-repo ${resolvedDir}' remote (${gitInfo.originUrl || "none"}) does not match Source '${args.source.name}' (${args.source.repoUrl}). Only owned repositories with a matching local checkout support bilateral deletion; for third-party open-source skills, run 'ntn-skills rm "${targetLabel}"' without --rm-from-repo to soft-retire in Notion.`,
      });
    }
    return {
      repoRoot: gitInfo.gitRoot,
      gitDir: gitInfo.gitDir,
      originUrl: gitInfo.originUrl,
      branch: gitInfo.branch,
      viaLocalUpstreams: false,
    };
  }

  for (const lu of getConfiguredLocalUpstreams(args.config)) {
    if (lu.enabled === false) continue;
    const absDir = resolveHomePath(lu.dir);
    const explicitSourceMatch = Boolean(
      lu.source?.trim() && sourceMatchesConfiguredName(args.source, lu.source),
    );
    if (lu.readonly && (explicitSourceMatch || isInsideAppBundlePath(absDir))) {
      if (explicitSourceMatch) {
        if (args.requireOwned) {
          throw new ConflictError({
            kind: "readonly_upstream",
            message: `Refusing --rm-from-repo for '${targetLabel}': Source '${args.source.name}' is bound to read-only local_upstreams entry '${lu.dir}' (readonly: true). Run 'ntn-skills rm "${targetLabel}"' without --rm-from-repo to soft-retire in Notion.`,
          });
        }
        return null;
      }
      continue;
    }
    const gitInfo = await inspectGitRepoFast(absDir);
    if (!gitInfo) continue;
    const repoIdentity = gitInfo.originUrl ? normalizeRepoIdentity(gitInfo.originUrl) : "";
    if (explicitSourceMatch) {
      if (!repoIdentity || !srcIdentity || repoIdentity !== srcIdentity) {
        if (args.requireOwned) {
          throw new ConfigError({
            path: absDir,
            message: `Configured local_upstreams entry '${lu.dir}' for source '${lu.source}' has origin remote '${gitInfo.originUrl || "none"}' which does not match Notion Source '${args.source.name}' (${args.source.repoUrl}).`,
          });
        }
        continue;
      }
      return {
        repoRoot: gitInfo.gitRoot,
        gitDir: gitInfo.gitDir,
        originUrl: gitInfo.originUrl,
        branch: gitInfo.branch,
        viaLocalUpstreams: true,
      };
    }
    if (repoIdentity && srcIdentity && repoIdentity === srcIdentity) {
      if (lu.readonly) {
        if (gitInfo.gitRoot !== absDir) {
          const realLuDir = await fsp.realpath(absDir).catch(() => absDir);
          if (gitInfo.gitRoot !== realLuDir) {
            continue;
          }
        }
        if (args.requireOwned) {
          throw new ConflictError({
            kind: "readonly_upstream",
            message: `Refusing --rm-from-repo for '${targetLabel}': local_upstreams entry '${lu.dir}' matching Source '${args.source.name}' is marked readonly: true. Run 'ntn-skills rm "${targetLabel}"' without --rm-from-repo to soft-retire in Notion.`,
          });
        }
        return null;
      }
      return {
        repoRoot: gitInfo.gitRoot,
        gitDir: gitInfo.gitDir,
        originUrl: gitInfo.originUrl,
        branch: gitInfo.branch,
        viaLocalUpstreams: true,
      };
    }
  }

  if (args.requireOwned) {
    throw new ConfigError({
      message: `Refusing --rm-from-repo for '${targetLabel}': Source '${args.source.name}' (${args.source.repoUrl}) is an external third-party repository (not registered in config.json 'local_upstreams' and no matching --from-repo <dir> was supplied). Third-party open-source skills only support 'ntn-skills rm "${targetLabel}"' to soft-retire in Notion while keeping an anti-reimport tombstone.`,
    });
  }
  return null;
}

export function removeSkillsBatchCommand(
  args: RemoveSkillsBatchOptions,
): Effect.Effect<
  RemoveSkillsBatchReport,
  | ConfigError
  | NotFoundError
  | ConflictError
  | NotionApiError
  | AuthError
  | UpstreamError
  | StoreError,
  NotionPort | StorePort | UpstreamPort
> {
  return Effect.gen(function* () {
    const notion = yield* NotionPort;
    const store = yield* StorePort;
    const upstream = yield* UpstreamPort;
    const preflightCfg = yield* store.readConfig().pipe(Effect.catch(() => Effect.succeed(null)));
    yield* assertWritableConfigOrFail(preflightCfg, "rm");
    const requestedNames = args.names.map((n) => n.trim()).filter(Boolean);
    if (requestedNames.length === 0) {
      return yield* Effect.fail(
        new ConfigError({ message: "Specify at least one skill <name...> to remove." }),
      );
    }
    const effectiveRmFromRepo = Boolean(args.rmFromRepo || args.fromRepoDir?.trim());
    if (args.push && !effectiveRmFromRepo) {
      return yield* Effect.fail(
        new ConfigError({
          message: "--push on rm requires --rm-from-repo (or --from-repo <local-repo-dir>).",
        }),
      );
    }
    if (effectiveRmFromRepo && args.archive && !args.push) {
      return yield* Effect.fail(
        new ConfigError({
          message:
            "--archive with --rm-from-repo requires --push so the directory deletion is pushed to the remote Git repository before removing the Notion tombstone (preventing re-import on next sync).",
        }),
      );
    }
    if (args.rewireRequires && !args.intoTarget?.trim()) {
      return yield* Effect.fail(
        new ConfigError({
          message: "--rewire-requires requires --into <target> (or --superseded-by <target>).",
        }),
      );
    }

    const isDryRun = Boolean(args.dryRun);
    const shouldArchive = Boolean(args.archive || (effectiveRmFromRepo && args.push));
    const { config, libraryId, binding, libState } = yield* loadSyncedLibrary(args.libraryId);
    if (args.fromRepoDir?.trim()) {
      yield* assertNotReadonlyUpstreamPathEffect(config, args.fromRepoDir, "--from-repo", true);
    }

    const targetSkills: SkillRecord[] = [];
    for (const nm of requestedNames) {
      const sk = yield* findSkillOrFail(libState, nm, { includeDisabled: true });
      if (!targetSkills.some((t) => t.id === sk.id)) targetSkills.push(sk);
    }
    const excludedTargetIds = new Set(targetSkills.map((t) => t.id));
    const excludedTargetNormIds = new Set(targetSkills.map((t) => normalizeUuid(t.id)));

    const sourcesByIdMap = new Map(Object.entries(libState.sources));
    let intoSkill: SkillRecord | null = null;
    let intoDisplayTarget: string | null = null;
    if (args.intoTarget?.trim()) {
      const resolvedInto = yield* findSkillOrFail(libState, args.intoTarget.trim());
      if (!isSkillAndSourceEnabled(resolvedInto, sourcesByIdMap)) {
        return yield* Effect.fail(
          new ConfigError({
            message: `--into target '${args.intoTarget.trim()}' must be an active enabled skill.`,
          }),
        );
      }
      if (
        excludedTargetIds.has(resolvedInto.id) ||
        excludedTargetNormIds.has(normalizeUuid(resolvedInto.id))
      ) {
        return yield* Effect.fail(
          new ConfigError({
            message: `--into target '${resolvedInto.name}' cannot be one of the skills being removed.`,
          }),
        );
      }
      intoSkill = resolvedInto;
      const intoSlug = normalizeSkillSlug(resolvedInto.name) || resolvedInto.name.toLowerCase();
      const activeSameSlugCount = Object.values(libState.skills).filter(
        (s) =>
          !excludedTargetIds.has(s.id) &&
          isSkillAndSourceEnabled(s, sourcesByIdMap) &&
          (normalizeSkillSlug(s.name) || s.name.toLowerCase()) === intoSlug,
      ).length;
      intoDisplayTarget =
        activeSameSlugCount > 1 && resolvedInto.originSourceId
          ? formatQualifiedSkillCandidate(resolvedInto, libState.sources)
          : resolvedInto.name;
    }

    interface PlannedRemovalTarget {
      readonly skill: SkillRecord;
      readonly qualifiedName: string;
      readonly source: SourceRecord | null;
      readonly ownedRepo: OwnedRepoCheckoutMatch | null;
      readonly normRelPath: string;
      readonly candidateRemoveDir: string | null;
    }

    const planned: PlannedRemovalTarget[] = [];
    for (const sk of targetSkills) {
      const src = sk.originSourceId ? (libState.sources[sk.originSourceId] ?? null) : null;
      const qualifiedName = sk.originSourceId
        ? formatQualifiedSkillCandidate(sk, libState.sources)
        : sk.name;
      if (effectiveRmFromRepo) {
        const roBoundDir = yield* Effect.promise(() =>
          findReadonlyLocalUpstreamBindingForSkillAsync(config, sk, qualifiedName, src),
        );
        if (roBoundDir) {
          return yield* Effect.fail(
            new ConflictError({
              kind: "readonly_upstream",
              message: `Refusing --rm-from-repo for '${qualifiedName}': skill is bound to read-only local_upstreams entry '${roBoundDir}' (readonly: true). Run 'ntn-skills rm "${qualifiedName}"' without --rm-from-repo to soft-retire in Notion.`,
            }),
          );
        }
        if (!sk.originSourceId || !src) {
          return yield* Effect.fail(
            new ConfigError({
              message: `Skill '${sk.name}' is a pure Notion-native skill (no Git Source Origin); omit --rm-from-repo (pass --archive to move its Notion page to Trash).`,
            }),
          );
        }
        const normRelPath = normalizeSourcePathKey(sk.sourcePath);
        if (!normRelPath || normRelPath === ".") {
          return yield* Effect.fail(
            new ConfigError({
              message: `Refusing --rm-from-repo for '${qualifiedName}': Source Path '${sk.sourcePath || "."}' resolves to the repository root.`,
            }),
          );
        }
        const ownedRepo = (yield* Effect.tryPromise({
          try: () =>
            resolveOwnedRepoCheckoutForSource({
              config,
              source: src,
              skillName: sk.name,
              qualifiedName,
              ...(args.fromRepoDir?.trim() ? { explicitFromRepoDir: args.fromRepoDir } : {}),
              requireOwned: true,
            }),
          catch: (e) =>
            e instanceof ConflictError || e instanceof ConfigError
              ? e
              : new ConfigError({ message: String(e) }),
        }))!;
        if (args.push) {
          if (!ownedRepo.originUrl) {
            return yield* Effect.fail(
              new ConfigError({
                path: ownedRepo.repoRoot,
                message: `Git repository '${ownedRepo.repoRoot}' has no 'origin' remote configured; cannot --push.`,
              }),
            );
          }
          if (!ownedRepo.branch || ownedRepo.branch === "HEAD") {
            return yield* Effect.fail(
              new ConfigError({
                path: ownedRepo.repoRoot,
                message: `Git repository '${ownedRepo.repoRoot}' is on detached HEAD; checkout branch '${src.ref || "main"}' before running 'rm --rm-from-repo --push'.`,
              }),
            );
          }
          const expectedBranch = normalizeTrackedBranchRef(src.ref);
          if (expectedBranch && ownedRepo.branch !== expectedBranch) {
            return yield* Effect.fail(
              new ConfigError({
                path: ownedRepo.repoRoot,
                message: `Refusing --rm-from-repo --push for '${qualifiedName}': local checkout '${ownedRepo.repoRoot}' is on branch '${ownedRepo.branch}', which does not match Source '${src.name}' tracked branch '${expectedBranch}'. Switch to '${expectedBranch}' so the deletion lands on the tracked upstream branch before archiving Notion.`,
              }),
            );
          }
        }
        const candidateRemoveDir = yield* Effect.try({
          try: () => assertSafeSubpath(ownedRepo.repoRoot, normRelPath),
          catch: (e) => (e instanceof ConfigError ? e : new ConfigError({ message: String(e) })),
        });
        yield* assertNotReadonlyUpstreamPathEffect(config, candidateRemoveDir, "--rm-from-repo");
        planned.push({
          skill: sk,
          qualifiedName,
          source: src,
          ownedRepo,
          normRelPath,
          candidateRemoveDir,
        });
      } else {
        const probeOwned = src
          ? yield* Effect.promise(() =>
              resolveOwnedRepoCheckoutForSource({
                config,
                source: src,
                skillName: sk.name,
                qualifiedName,
                requireOwned: false,
              }).catch(() => null),
            )
          : null;
        planned.push({
          skill: sk,
          qualifiedName,
          source: src,
          ownedRepo: probeOwned,
          normRelPath: sk.sourcePath ? normalizeSourcePathKey(sk.sourcePath) : "",
          candidateRemoveDir: null,
        });
      }
    }

    // Anti-resurrection guard on standalone `--archive` (without `--rm-from-repo --push`):
    // Refuse moving a skill page to Notion Trash if its canonical skill still exists at upstream HEAD
    // within Source.rootPrefix (and no remaining active sibling owns that slug).
    if (args.archive && !effectiveRmFromRepo) {
      const activeNonTargetKeys = new Set<string>(
        Object.values(libState.skills)
          .filter((s) => s.enabled && !excludedTargetIds.has(s.id))
          .flatMap((s) => [s.name.toLowerCase(), normalizeSkillSlug(s.name)].filter(Boolean)),
      );
      const discoveredCache = new Map<string, ReadonlyArray<DiscoveredRepoSkill>>();
      for (const p of planned) {
        if (!p.skill.originSourceId || !p.source || !p.source.enabled) continue;
        let discovered = discoveredCache.get(p.source.id);
        if (!discovered) {
          const commitSha =
            p.source.policy === "pinned" && p.source.pinnedCommit
              ? p.source.pinnedCommit
              : yield* upstream.resolveHeadCommit(p.source.repoUrl, p.source.ref);
          const rootPref = normalizeRootPrefixSpec(p.source.rootPrefix);
          discovered = yield* upstream.scanRepoSkills({
            repoUrl: p.source.repoUrl,
            commitSha,
            ...(rootPref ? { rootPrefix: rootPref } : {}),
          });
          discoveredCache.set(p.source.id, discovered);
        }
        const skLower = p.skill.name.toLowerCase();
        const skSlug = normalizeSkillSlug(p.skill.name);
        const rel = p.normRelPath;
        const mdPath = !rel || rel === "." ? "SKILL.md" : `${rel}/SKILL.md`;
        const pathAllowed =
          Boolean(rel) && isRepoSkillMarkdownPathAllowed(mdPath, p.source.rootPrefix);
        const matchingAtHead = discovered.find((d) => {
          const dLower = d.name.toLowerCase();
          const dSlug = normalizeSkillSlug(d.name);
          const dOwnedByActive =
            activeNonTargetKeys.has(dLower) || (dSlug.length > 0 && activeNonTargetKeys.has(dSlug));
          if (dOwnedByActive) return false;
          if (pathAllowed && normalizeSourcePathKey(d.sourcePath) === rel) return true;
          return dLower === skLower || (skSlug.length > 0 && dSlug === skSlug);
        });
        if (matchingAtHead) {
          const hint = p.ownedRepo
            ? `Run 'ntn-skills rm "${p.qualifiedName}" --rm-from-repo --push' to delete it from owned Git repo '${p.ownedRepo.repoRoot}' first.`
            : `Run 'ntn-skills rm "${p.qualifiedName}"' without --archive so its retired tombstone blocks re-import from '${p.source.name}'.`;
          return yield* Effect.fail(
            new ConflictError({
              kind: "baseline_drift",
              message: `Refusing --archive for '${p.qualifiedName}': skill still exists at upstream HEAD in Source '${p.source.name}' ('${matchingAtHead.sourcePath}'), so moving its Notion page to Trash would erase its anti-reimport tombstone and resurrect it on next sync. ${hint}`,
            }),
          );
        }
      }
    }

    if (effectiveRmFromRepo) {
      // Pairwise overlap check within same repoRoot & nested sibling SKILL.md check
      for (let i = 0; i < planned.length; i++) {
        for (let j = i + 1; j < planned.length; j++) {
          const a = planned[i]!;
          const b = planned[j]!;
          if (a.ownedRepo?.repoRoot === b.ownedRepo?.repoRoot) {
            yield* Effect.try({
              try: () =>
                assertPathsNotNested(
                  a.normRelPath,
                  b.normRelPath,
                  `Batch rm paths in '${a.ownedRepo!.repoRoot}'`,
                ),
              catch: (e) =>
                e instanceof ConflictError
                  ? e
                  : new ConflictError({ kind: "nested_skill_overlap", message: String(e) }),
            });
          }
        }
      }

      yield* Effect.tryPromise({
        try: async () => {
          for (const p of planned) {
            if (!p.candidateRemoveDir) continue;
            const nestedSibling = await findNestedSiblingSkillMarkdown(p.candidateRemoveDir);
            if (nestedSibling) {
              throw new ConflictError({
                kind: "nested_skill_overlap",
                message: `Refusing to remove directory '${p.candidateRemoveDir}' for '${p.skill.name}' because it contains nested sibling skill '${nestedSibling}'. Relocate nested skills first.`,
              });
            }
          }
        },
        catch: (e) => (e instanceof ConflictError ? e : new StoreError({ message: String(e) })),
      });
    }

    // Pre-flight 4-plane reverse-reference gate before ANY Git or Notion mutation
    if (!intoSkill && !args.force) {
      const resolvedExports = yield* resolveConfiguredExports(config, store.paths.configPath);
      const exportTargets = resolvedExports.targets.map((r) => r.target);
      const hitKey = (h: SkillReverseReferenceHit): string =>
        `${h.plane}|${h.kind}|${h.referent}|${h.targetSkillId ?? ""}|${h.targetScopedSource ?? ""}|${h.targetSlug}`;
      const beforeAudit = auditSkillReverseReferencesOffline({
        libState,
        config,
        exportTargets,
      });
      const beforeBroken = new Set(beforeAudit.hits.filter((h) => h.broken).map(hitKey));
      const afterAudit = auditSkillReverseReferencesOffline({
        libState,
        config,
        exportTargets,
        excludedReferentSkillIds: excludedTargetNormIds,
        excludedTargetSkillIds: excludedTargetNormIds,
      });
      const newlyBroken = afterAudit.hits.filter((h) => h.broken && !beforeBroken.has(hitKey(h)));
      if (newlyBroken.length > 0) {
        const details = newlyBroken.map((h) => `[${h.plane}] ${h.detail}`);
        const namesLabel = targetSkills.map((s) => s.name).join(", ");
        return yield* Effect.fail(
          new ConflictError({
            kind: "reverse_reference",
            message: `Refusing to remove '${namesLabel}': ${newlyBroken.length} active reverse reference(s) would break (${details.slice(0, 4).join(" | ")}${details.length > 4 ? ` +${details.length - 4} more` : ""}). Pass '--into <target>' to merge lineage & rewire dependents, or '--force' to override.`,
            details,
            hints: [
              `ntn-skills rm ${targetSkills.map((s) => `"${s.name}"`).join(" ")} --into <target>`,
              `ntn-skills rm ${targetSkills.map((s) => `"${s.name}"`).join(" ")} --force`,
            ],
          }),
        );
      }
    }

    const runRemove = Effect.gen(function* () {
      const byRepoRoot = new Map<
        string,
        {
          readonly repoRoot: string;
          readonly gitDir: string;
          readonly targets: PlannedRemovalTarget[];
        }
      >();
      if (effectiveRmFromRepo) {
        for (const p of planned) {
          const root = p.ownedRepo!.repoRoot;
          const group = byRepoRoot.get(root) ?? {
            repoRoot: root,
            gitDir: p.ownedRepo!.gitDir,
            targets: [],
          };
          group.targets.push(p);
          byRepoRoot.set(root, group);
        }
        // Always enforce clean & Git-tracked check before any fsp.rm (even without --push or during --dry-run!)
        for (const group of byRepoRoot.values()) {
          const relPaths = group.targets.map((t) => t.normRelPath);
          yield* assertGitPathsCleanEffect(group.repoRoot, relPaths, true);
          if (args.push && !isDryRun) {
            yield* preflightFastForwardPullIfClean(group.repoRoot);
          }
        }
      }

      const ownedRepoHints: OwnedRepoRemovalHint[] = [];
      if (!effectiveRmFromRepo && !shouldArchive) {
        for (const p of planned) {
          if (p.ownedRepo && p.source) {
            ownedRepoHints.push({
              skillId: p.skill.id,
              skillName: p.skill.name,
              qualifiedName: p.qualifiedName,
              sourceId: p.source.id,
              sourceName: p.source.name,
              localRepoDir: p.ownedRepo.repoRoot,
            });
          }
        }
      }

      const intoCanonicalSlug = intoSkill
        ? normalizeSkillSlug(intoSkill.name) || intoSkill.name.toLowerCase()
        : "";
      const aliasesToRegister = intoSkill
        ? [
            ...new Set(
              planned.flatMap((p) => [
                normalizeSkillSlug(p.skill.name) || p.skill.name.toLowerCase(),
                ...collectSkillRecordDirectAliases(
                  p.skill,
                  libState.mainHashCache[p.skill.id]?.rawBody,
                ),
              ]),
            ),
          ].filter((al) => al.length > 0 && al !== intoCanonicalSlug && isValidSkillSlug(al))
        : [];

      const shouldRewireRequires = Boolean(intoSkill && args.rewireRequires !== false);
      const intoNeedsSelfRequiresPrune = Boolean(
        intoSkill &&
          shouldRewireRequires &&
          intoSkill.requiresIds.some((rid) => excludedTargetNormIds.has(normalizeUuid(rid))),
      );
      const prunedIntoRequiresIds: ReadonlyArray<string> | undefined = intoNeedsSelfRequiresPrune
        ? (() => {
            const intoNorm = normalizeUuid(intoSkill!.id);
            const seenNorm = new Set<string>();
            const kept: string[] = [];
            for (const rawReq of intoSkill!.requiresIds) {
              const normReq = normalizeUuid(rawReq);
              if (excludedTargetNormIds.has(normReq) || normReq === intoNorm) continue;
              if (!seenNorm.has(normReq)) {
                seenNorm.add(normReq);
                kept.push(rawReq);
              }
            }
            return kept;
          })()
        : undefined;
      const dependentsToRewire =
        intoSkill && shouldRewireRequires
          ? Object.values(libState.skills)
              .filter(
                (cand) =>
                  !excludedTargetIds.has(cand.id) &&
                  cand.id !== intoSkill.id &&
                  isSkillAndSourceEnabled(cand, sourcesByIdMap) &&
                  cand.requiresIds.some((rid) => excludedTargetNormIds.has(normalizeUuid(rid))),
              )
              .sort((a, b) => a.name.localeCompare(b.name))
          : [];

      if (isDryRun) {
        const dryItems: RemoveSkillItemResult[] = [];
        for (const p of planned) {
          const existingSupportingCount = shouldArchive
            ? Object.values(libState.files).filter((f) => f.skillId === p.skill.id).length
            : 0;
          let wouldRemoveDir: string | null = null;
          if (p.candidateRemoveDir) {
            const dirExists = yield* Effect.promise(() =>
              fsp
                .lstat(p.candidateRemoveDir!)
                .then((s) => !s.isSymbolicLink() && s.isDirectory())
                .catch(() => false),
            );
            if (dirExists) wouldRemoveDir = p.candidateRemoveDir;
          }
          dryItems.push({
            skillId: p.skill.id,
            skillName: p.skill.name,
            qualifiedName: p.qualifiedName,
            originSourceId: p.skill.originSourceId,
            originSourceName: p.source?.name ?? null,
            sourcePath: p.skill.sourcePath,
            action: shouldArchive ? "archived" : "retired",
            removedRepoDir: wouldRemoveDir,
            archivedSupportingFiles: existingSupportingCount,
          });
        }
        return {
          dryRun: true,
          items: dryItems,
          pushedRepoCommits: {},
          ownedRepoHints,
          ...(intoDisplayTarget ? { supersededInto: intoDisplayTarget } : {}),
          ...(intoSkill ? { registeredAliases: aliasesToRegister } : {}),
          ...(intoSkill
            ? {
                rewiredDependents: [
                  ...(intoNeedsSelfRequiresPrune ? [intoSkill.name] : []),
                  ...dependentsToRewire.map((d) => d.name),
                ].sort((a, b) => a.localeCompare(b)),
              }
            : {}),
        } satisfies RemoveSkillsBatchReport;
      }

      // Causal Step 1 & 2: Remove clean Git-tracked skill directories via lstat+realpath+fsp.rm (zero ~/.Trash TCC deadlock!)
      // and commit & push to remote BEFORE advancing Source Pinned Commit or archiving Notion pages!
      // If commit/push fails (e.g. offline), transactionally roll back HEAD & restore working tree directories from Git history!
      const removedDirBySkillId = new Map<string, string>();
      const removedRelPathsByRepo = new Map<string, string[]>();
      const affectedSourcesByRepo = new Map<string, Set<string>>();
      const preCommitHeadByRepo = new Map<string, string | null>();
      const pushedRepoCommits: Record<string, string> = {};

      if (effectiveRmFromRepo) {
        for (const group of byRepoRoot.values()) {
          const preSha = yield* Effect.promise(() =>
            readGitHeadShaFast(group.gitDir, group.repoRoot),
          );
          preCommitHeadByRepo.set(group.repoRoot, preSha);
        }

        const removeAndPushEffect = Effect.gen(function* () {
          for (const p of planned) {
            if (!p.candidateRemoveDir || !p.ownedRepo) continue;
            const removedPath = yield* Effect.tryPromise({
              try: () => removeGitTrackedSubdirSafely(p.ownedRepo!.repoRoot, p.normRelPath),
              catch: (e) =>
                e instanceof ConfigError
                  ? e
                  : new StoreError({ path: p.candidateRemoveDir!, message: String(e) }),
            });
            if (removedPath) {
              removedDirBySkillId.set(p.skill.id, removedPath);
            }
            const arr = removedRelPathsByRepo.get(p.ownedRepo.repoRoot) ?? [];
            arr.push(p.normRelPath);
            removedRelPathsByRepo.set(p.ownedRepo.repoRoot, arr);
            if (p.source) {
              const sset = affectedSourcesByRepo.get(p.ownedRepo.repoRoot) ?? new Set<string>();
              sset.add(p.source.id);
              affectedSourcesByRepo.set(p.ownedRepo.repoRoot, sset);
            }
          }

          if (args.push) {
            for (const [repoRoot, relPaths] of removedRelPathsByRepo.entries()) {
              if (relPaths.length === 0) continue;
              const repoSkills = planned
                .filter((p) => p.ownedRepo?.repoRoot === repoRoot)
                .map((p) => p.skill.name);
              const pushedSha = yield* commitAndPushPathsInRepo({
                repoDir: repoRoot,
                relPaths,
                message:
                  args.commitMessage ?? `chore(skills): retire and remove ${repoSkills.join(", ")}`,
              });
              if (pushedSha) {
                pushedRepoCommits[repoRoot] = pushedSha;
              }
            }
          }
        }).pipe(
          Effect.tapError(() =>
            Effect.promise(async () => {
              for (const [repoRoot, relPaths] of removedRelPathsByRepo.entries()) {
                if (pushedRepoCommits[repoRoot]) continue;
                const preSha = preCommitHeadByRepo.get(repoRoot);
                if (preSha) {
                  await runGitCmd(["reset", "--soft", preSha], repoRoot, true).catch(
                    () => undefined,
                  );
                }
                if (relPaths.length > 0) {
                  await runGitCmd(["reset", "-q", "HEAD", "--", ...relPaths], repoRoot, true).catch(
                    () => undefined,
                  );
                  await runGitCmd(
                    ["checkout", "-q", "HEAD", "--", ...relPaths],
                    repoRoot,
                    true,
                  ).catch(() => undefined);
                }
              }
            }),
          ),
        );

        yield* removeAndPushEffect;
      }

      // Causal Step 2b: ONLY AFTER all Git pushes succeed, advance Source Pinned Commit in Notion!
      const touchedSourceIds: string[] = [];
      const siblingTouchedSkillIds: string[] = [];
      const allArchivedFileIds: string[] = [];

      if (effectiveRmFromRepo && args.push) {
        for (const [repoRoot, pushedSha] of Object.entries(pushedRepoCommits)) {
          for (const srcId of affectedSourcesByRepo.get(repoRoot) ?? []) {
            const src = libState.sources[srcId];
            if (src?.enabled) {
              const sibRes = yield* advanceSourcePinWithSiblingReconcile({
                libraryId,
                sourcesDs: binding.sources_ds,
                source: src,
                newCommitSha: pushedSha,
                libState,
                excludedSkillIds: excludedTargetIds,
              });
              siblingTouchedSkillIds.push(...sibRes.touchedSkillIds);
              allArchivedFileIds.push(...sibRes.archivedFileIds);
              touchedSourceIds.push(srcId);
            }
          }
        }
      }

      // Causal Step 2c: When --into <target> is active, register @alias on <target>'s Local Patch FIRST
      // (survives even rm --archive / --rm-from-repo --push!) and rewire active dependents' Requires relations
      const touchedSkillIds: string[] = [];
      const archivedSkillIds: string[] = [];
      const rewiredDependentNames: string[] = [];

      if (intoSkill) {
        const curTargetPatch = intoSkill.localPatch ?? "";
        const nextTargetPatch =
          aliasesToRegister.length > 0
            ? updateLocalPatchAliases(curTargetPatch, {
                add: aliasesToRegister,
              })
            : curTargetPatch;
        const targetPatchChanged = nextTargetPatch !== curTargetPatch;
        if (targetPatchChanged || prunedIntoRequiresIds !== undefined) {
          yield* notion.updateSkillProps({
            libraryId,
            skillId: intoSkill.id,
            ...(targetPatchChanged ? { localPatch: nextTargetPatch } : {}),
            ...(prunedIntoRequiresIds !== undefined ? { requiresIds: prunedIntoRequiresIds } : {}),
            revision: makeRevisionStamp(extractSubtreeDigestFromRevision(intoSkill.revision)),
          });
          touchedSkillIds.push(intoSkill.id);
          if (prunedIntoRequiresIds !== undefined) {
            rewiredDependentNames.push(intoSkill.name);
          }
        }

        if (dependentsToRewire.length > 0) {
          const intoNormId = normalizeUuid(intoSkill.id);
          yield* Effect.forEach(
            dependentsToRewire,
            (dep) =>
              Effect.gen(function* () {
                const nextReqIds: string[] = [];
                const seenNorm = new Set<string>();
                for (const rawReq of dep.requiresIds) {
                  const mappedId = excludedTargetNormIds.has(normalizeUuid(rawReq))
                    ? intoSkill!.id
                    : rawReq;
                  const normMapped = normalizeUuid(mappedId);
                  if (normMapped === normalizeUuid(dep.id)) continue;
                  if (!seenNorm.has(normMapped)) {
                    seenNorm.add(normMapped);
                    nextReqIds.push(mappedId);
                  }
                }
                yield* notion.updateSkillProps({
                  libraryId,
                  skillId: dep.id,
                  requiresIds: nextReqIds,
                  revision: makeRevisionStamp(extractSubtreeDigestFromRevision(dep.revision)),
                });
              }),
            { concurrency: MIGRATE_CONCURRENCY },
          );
          for (const dep of dependentsToRewire) {
            touchedSkillIds.push(dep.id);
            rewiredDependentNames.push(dep.name);
          }
        }
        rewiredDependentNames.sort((a, b) => a.localeCompare(b));
      }

      // Causal Step 3: Update Notion skill props (retired safety stamp + optional [Superseded by:] prefix)
      // and optionally move to Notion Trash with bounded concurrency (3)
      const step3Results = yield* Effect.forEach(
        planned,
        (p) =>
          Effect.gen(function* () {
            const supersededDescPatch =
              !shouldArchive && intoDisplayTarget
                ? {
                    description: formatSupersededByDescription(
                      p.skill.description,
                      intoDisplayTarget,
                    ),
                  }
                : {};
            yield* notion.updateSkillProps({
              libraryId,
              skillId: p.skill.id,
              enabled: false,
              visibility: "manual",
              status: "retired",
              ...supersededDescPatch,
              revision: makeRevisionStamp(),
            });

            const archivedFileIdsForSkill: string[] = [];
            if (shouldArchive) {
              const liveFiles = yield* getSkillFilesHydrated({
                filesDs: binding.files_ds,
                skillId: p.skill.id,
                knownFiles: libState.files,
              });
              for (const rf of liveFiles) {
                yield* notion.archivePage({ libraryId, pageId: rf.id });
                archivedFileIdsForSkill.push(rf.id);
              }
              yield* notion.archivePage({ libraryId, pageId: p.skill.id });
            }

            const item: RemoveSkillItemResult = {
              skillId: p.skill.id,
              skillName: p.skill.name,
              qualifiedName: p.qualifiedName,
              originSourceId: p.skill.originSourceId,
              originSourceName: p.source?.name ?? null,
              sourcePath: p.skill.sourcePath,
              action: shouldArchive ? "archived" : "retired",
              removedRepoDir: removedDirBySkillId.get(p.skill.id) ?? null,
              archivedSupportingFiles: archivedFileIdsForSkill.length,
            };
            return {
              item,
              skillId: p.skill.id,
              archived: shouldArchive,
              archivedFileIds: archivedFileIdsForSkill,
            };
          }),
        { concurrency: MIGRATE_CONCURRENCY },
      );

      const itemsOut: RemoveSkillItemResult[] = [];
      for (const r of step3Results) {
        itemsOut.push(r.item);
        allArchivedFileIds.push(...r.archivedFileIds);
        if (r.archived) {
          archivedSkillIds.push(r.skillId);
        } else {
          touchedSkillIds.push(r.skillId);
        }
      }

      // Causal Step 4: Coalesced local sync & export withdrawal
      yield* syncCommand({
        libraryId,
        dedupeWindowMs: 0,
        readYourWrites: {
          sourceIds: touchedSourceIds,
          skillIds: [...touchedSkillIds, ...siblingTouchedSkillIds],
          archivedSkillIds,
          archivedFileIds: allArchivedFileIds,
        },
      });

      return {
        dryRun: false,
        items: itemsOut,
        pushedRepoCommits,
        ownedRepoHints,
        ...(intoDisplayTarget ? { supersededInto: intoDisplayTarget } : {}),
        ...(intoSkill ? { registeredAliases: aliasesToRegister } : {}),
        ...(intoSkill ? { rewiredDependents: rewiredDependentNames } : {}),
      } satisfies RemoveSkillsBatchReport;
    });

    if (isDryRun) {
      return yield* runRemove;
    }
    const pushLocked = store.withExclusiveLock(
      `push-${libraryId.slice(0, 8)}`,
      store.withLibrarySyncLock(libraryId, runRemove, 120_000),
      120_000,
    );
    return effectiveRmFromRepo && args.push
      ? yield* store.withExclusiveLock(`upstream-${libShortHash(libraryId)}`, pushLocked, 120_000)
      : yield* pushLocked;
  });
}

// ============================================================================
// 5. Clean Downstream Projection (ntn-skills pull --clean / --into)
// ============================================================================

export const PULL_MANIFEST_FILENAME = ".ntn-pull.json";

export interface PullManifestDefaults {
  readonly withRequires?: boolean;
  readonly bakePatch?: boolean;
}

export interface PullManifestSkillOverride {
  readonly name: string;
  readonly as?: string;
  readonly into?: string;
  readonly withRequires?: boolean;
  readonly bakePatch?: boolean;
}

export type PullManifestSkillEntry = string | PullManifestSkillOverride;

export interface PullManifestManagedStateEntry {
  readonly skill: string;
  readonly rev: string;
  readonly tree: string;
  readonly bakedPatch?: boolean;
  readonly viaRequires?: boolean;
}

export interface PullManifestFile {
  readonly schemaVersion: 1;
  readonly into: string;
  readonly defaults?: PullManifestDefaults;
  readonly skills: ReadonlyArray<PullManifestSkillEntry>;
  readonly state?: Readonly<Record<string, PullManifestManagedStateEntry>>;
}

export type PullCleanItemStatus = "up_to_date" | "updated" | "outdated" | "missing" | "diverged";

export interface PrunedManagedPullDirectory {
  readonly relPath: string;
  readonly targetDir: string;
  readonly skillName: string;
  readonly status: "pruned" | "would_prune" | "already_absent" | "stale_unpruned" | "diverged";
}

export interface PullCleanSkillsOptions {
  readonly names: ReadonlyArray<string>;
  readonly intoDir?: string;
  readonly targetDir?: string;
  readonly manifestPath?: string;
  readonly useDiscoveredManifest?: boolean;
  readonly save?: boolean;
  readonly prune?: boolean;
  readonly check?: boolean;
  readonly includeRequires?: boolean;
  readonly bakePatch?: boolean;
  readonly explicitBakePatch?: boolean;
  readonly force?: boolean;
  readonly dryRun?: boolean;
  readonly cwd?: string;
  readonly libraryId?: string;
}

export interface PullCleanSkillItemResult {
  readonly skillId: string;
  readonly skillName: string;
  readonly qualifiedName: string;
  readonly targetDir: string;
  readonly status: PullCleanItemStatus;
  readonly alreadyUpToDate: boolean;
  readonly bakedLocalPatch: boolean;
  readonly activeLocalPatch: boolean;
  readonly rev: string;
  readonly tree: string;
  readonly diskTree: string | null;
  readonly recordedTree: string | null;
  readonly added: ReadonlyArray<string>;
  readonly updated: ReadonlyArray<string>;
  readonly removed: ReadonlyArray<string>;
  readonly unchangedCount: number;
  readonly removedStaleFiles: number;
  readonly viaRequires: boolean;
}

export interface PullCleanSkillsReport {
  readonly dryRun: boolean;
  readonly check: boolean;
  readonly recommendedExitCode: 0 | 3;
  readonly intoDir: string | null;
  readonly manifestPath: string | null;
  readonly manifestUpdated: boolean;
  readonly includeRequires: boolean;
  readonly bakePatch: boolean;
  readonly totalSkills: number;
  readonly updatedCount: number;
  readonly upToDateCount: number;
  readonly outdatedCount: number;
  readonly missingCount: number;
  readonly divergedCount: number;
  readonly prunedCount: number;
  readonly staleManagedCount: number;
  readonly items: ReadonlyArray<PullCleanSkillItemResult>;
  readonly pruned: ReadonlyArray<PrunedManagedPullDirectory>;
  readonly warnings: ReadonlyArray<string>;
}

export interface PlannedCleanPullDirectory {
  readonly item: PullCleanSkillItemResult;
  readonly tree: ReadonlyMap<string, MaterializedFile>;
  readonly hasLegacyWorkMeta: boolean;
}

export function computeCleanTreeDigest16(
  files: ReadonlyMap<string, { readonly bytes: Uint8Array; readonly executable: boolean }>,
): string {
  const sortedPaths = [...files.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const lines: string[] = [];
  for (const relPath of sortedPaths) {
    const f = files.get(relPath)!;
    const mode = f.executable ? "100755" : "100644";
    lines.push(`${relPath}\0${mode}\0${sha256Hex(f.bytes)}\n`);
  }
  return sha256Hex(lines.join("")).slice(0, 16);
}

function computeSkillProjectionRev16(
  skill: SkillRecord,
  source: SourceRecord | null,
  tree16: string,
): string {
  const subDigest = extractSubtreeDigestFromRevision(skill.revision ?? "");
  const upstreamIdentity = subDigest
    ? `sub:${subDigest}`
    : (skill.revision ?? source?.pinnedCommit ?? "");
  return sha256Hex(`${skill.id}\0${upstreamIdentity}\0${tree16}`).slice(0, 16);
}

function toPosixRelPath(p: string): string {
  return p.split(nodePath.sep).join("/").replace(/\/+/g, "/").replace(/\/$/, "") || ".";
}

function failManifestConfig(path: string, message: string): never {
  throw new ConfigError({ path, message });
}

export async function discoverPullManifestPath(cwd = process.cwd()): Promise<string | null> {
  const baseCwd = resolveHomePath(cwd);
  const localCand = nodePath.join(baseCwd, PULL_MANIFEST_FILENAME);
  const localLst = await fsp.lstat(localCand).catch(() => null);
  if (localLst?.isFile()) {
    return localCand;
  }
  const probe = await findNearestExistingDirectory(baseCwd);
  const gitInfo = probe ? await inspectGitRepoFast(probe) : null;
  if (gitInfo) {
    const gitCand = nodePath.join(gitInfo.gitRoot, PULL_MANIFEST_FILENAME);
    const gitLst = await fsp.lstat(gitCand).catch(() => null);
    if (gitLst?.isFile()) {
      return gitCand;
    }
  }
  return null;
}

async function resolvePullManifestBoundaryRoot(manifestDir: string): Promise<string> {
  const probe = await findNearestExistingDirectory(manifestDir);
  const gitInfo = probe ? await inspectGitRepoFast(probe) : null;
  if (gitInfo) {
    return await fsp.realpath(gitInfo.gitRoot).catch(() => gitInfo.gitRoot);
  }
  return await fsp.realpath(manifestDir).catch(() => manifestDir);
}

async function canonicalizeTargetDirPath(targetAbs: string): Promise<string> {
  const nearest = await findNearestExistingDirectory(targetAbs);
  if (!nearest) return targetAbs;
  const nearestReal = await fsp.realpath(nearest).catch(() => nearest);
  const tail = nodePath.relative(nearest, targetAbs);
  return tail ? nodePath.join(nearestReal, tail) : nearestReal;
}

function resolveSafeManifestRelativeDir(
  manifestDirAbs: string,
  boundaryRootAbs: string,
  relInput: string,
  fieldLabel: string,
): string {
  const trimmed = relInput.trim();
  if (!trimmed || nodePath.isAbsolute(trimmed) || trimmed.startsWith("~")) {
    failManifestConfig(
      manifestDirAbs,
      `Invalid '${fieldLabel}' ('${trimmed}') in ${PULL_MANIFEST_FILENAME}: expected a non-empty relative path without '~' or leading '/'.`,
    );
  }
  const resolved = nodePath.resolve(manifestDirAbs, trimmed);
  const relToBoundary = nodePath.relative(boundaryRootAbs, resolved);
  if (
    relToBoundary === ".." ||
    relToBoundary.startsWith(`..${nodePath.sep}`) ||
    nodePath.isAbsolute(relToBoundary)
  ) {
    failManifestConfig(
      manifestDirAbs,
      `Invalid '${fieldLabel}' ('${trimmed}') in ${PULL_MANIFEST_FILENAME}: escapes boundary root '${boundaryRootAbs}'.`,
    );
  }
  const segments = relToBoundary.split(nodePath.sep).filter(Boolean);
  if (segments.includes(".git")) {
    failManifestConfig(
      manifestDirAbs,
      `Invalid '${fieldLabel}' ('${trimmed}') in ${PULL_MANIFEST_FILENAME}: cannot target '.git'.`,
    );
  }
  return resolved;
}

async function assertRealPathWithinBoundary(
  resolvedAbs: string,
  boundaryRootAbs: string,
  manifestPathAbs: string,
  fieldLabel: string,
): Promise<void> {
  const rel = nodePath.relative(boundaryRootAbs, resolvedAbs);
  const parts = rel.split(nodePath.sep).filter(Boolean);
  let cur = boundaryRootAbs;
  for (const seg of parts) {
    cur = nodePath.join(cur, seg);
    const lst = await fsp.lstat(cur).catch(() => null);
    if (!lst) break;
    if (lst.isSymbolicLink()) {
      throw new ConflictError({
        kind: "foreign_target",
        message: `Refusing '${fieldLabel}' in '${manifestPathAbs}': path segment '${cur}' is a symbolic link.`,
      });
    }
  }
  const nearest = await findNearestExistingDirectory(resolvedAbs);
  if (nearest) {
    const nearestReal = await fsp.realpath(nearest).catch(() => nearest);
    const relReal = nodePath.relative(boundaryRootAbs, nearestReal);
    if (
      relReal === ".." ||
      relReal.startsWith(`..${nodePath.sep}`) ||
      nodePath.isAbsolute(relReal)
    ) {
      failManifestConfig(
        manifestPathAbs,
        `Invalid '${fieldLabel}' in '${manifestPathAbs}': realpath '${nearestReal}' escapes boundary root '${boundaryRootAbs}'.`,
      );
    }
  }
}

async function readAndValidatePullManifest(manifestPathInput: string): Promise<{
  readonly manifestPath: string;
  readonly manifestDir: string;
  readonly boundaryRoot: string;
  readonly rawBytes: Uint8Array;
  readonly manifest: PullManifestFile;
}> {
  let resolvedPath = resolveHomePath(manifestPathInput);
  const initLst = await fsp.lstat(resolvedPath).catch(() => null);
  if (initLst?.isDirectory()) {
    resolvedPath = nodePath.join(resolvedPath, PULL_MANIFEST_FILENAME);
  }
  const lst = await fsp.lstat(resolvedPath).catch(() => null);
  if (!lst) failManifestConfig(resolvedPath, `Pull manifest '${resolvedPath}' does not exist.`);
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new ConflictError({
      kind: "foreign_target",
      message: `Refusing to load pull manifest '${resolvedPath}': expected a regular file (not a symlink or directory).`,
    });
  }
  const rawBytes = await fsp.readFile(resolvedPath);
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(rawBytes).toString("utf8"));
  } catch (e) {
    failManifestConfig(resolvedPath, `Invalid JSON in '${resolvedPath}': ${String(e)}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    failManifestConfig(
      resolvedPath,
      `Invalid '${resolvedPath}': expected a top-level JSON object.`,
    );
  }
  const obj = parsed as Record<string, unknown>;
  for (const k of Object.keys(obj)) {
    if (!["schemaVersion", "into", "defaults", "skills", "state"].includes(k)) {
      failManifestConfig(resolvedPath, `Unknown top-level field '${k}' in '${resolvedPath}'.`);
    }
  }
  if (obj.schemaVersion !== 1) {
    failManifestConfig(
      resolvedPath,
      `Unsupported schemaVersion '${String(obj.schemaVersion)}' in '${resolvedPath}' (expected 1).`,
    );
  }
  if (typeof obj.into !== "string" || !obj.into.trim()) {
    failManifestConfig(
      resolvedPath,
      `Missing or invalid 'into' directory string in '${resolvedPath}'.`,
    );
  }

  const manifestDirRaw = nodePath.dirname(resolvedPath);
  const manifestDir = await fsp.realpath(manifestDirRaw).catch(() => manifestDirRaw);
  const canonicalManifestPath = nodePath.join(manifestDir, nodePath.basename(resolvedPath));
  const boundaryRoot = await resolvePullManifestBoundaryRoot(manifestDir);
  const mainIntoAbs = resolveSafeManifestRelativeDir(manifestDir, boundaryRoot, obj.into, "into");
  await assertRealPathWithinBoundary(mainIntoAbs, boundaryRoot, canonicalManifestPath, "into");

  let defaults: PullManifestDefaults | undefined;
  if (obj.defaults !== undefined) {
    if (!obj.defaults || typeof obj.defaults !== "object" || Array.isArray(obj.defaults)) {
      failManifestConfig(
        resolvedPath,
        `Invalid 'defaults' in '${resolvedPath}': expected an object.`,
      );
    }
    const dObj = obj.defaults as Record<string, unknown>;
    for (const k of Object.keys(dObj)) {
      if (
        (k !== "withRequires" && k !== "bakePatch") ||
        (dObj[k] !== undefined && typeof dObj[k] !== "boolean")
      ) {
        failManifestConfig(resolvedPath, `Invalid 'defaults.${k}' in '${resolvedPath}'.`);
      }
    }
    defaults = {
      ...(typeof dObj.withRequires === "boolean" ? { withRequires: dObj.withRequires } : {}),
      ...(typeof dObj.bakePatch === "boolean" ? { bakePatch: dObj.bakePatch } : {}),
    };
  }

  if (!Array.isArray(obj.skills)) {
    failManifestConfig(resolvedPath, `Missing or invalid 'skills' array in '${resolvedPath}'.`);
  }
  const skills: PullManifestSkillEntry[] = [];
  for (let idx = 0; idx < obj.skills.length; idx++) {
    const rawEntry = obj.skills[idx];
    if (typeof rawEntry === "string") {
      const nm = rawEntry.trim();
      if (!nm)
        failManifestConfig(
          resolvedPath,
          `Empty skill name at skills[${idx}] in '${resolvedPath}'.`,
        );
      skills.push(nm);
      continue;
    }
    if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) {
      failManifestConfig(
        resolvedPath,
        `Invalid skills[${idx}] in '${resolvedPath}': expected string or object.`,
      );
    }
    const eObj = rawEntry as Record<string, unknown>;
    for (const k of Object.keys(eObj)) {
      if (!["name", "as", "into", "withRequires", "bakePatch"].includes(k)) {
        failManifestConfig(
          resolvedPath,
          `Unknown field '${k}' at skills[${idx}] in '${resolvedPath}'.`,
        );
      }
    }
    if (typeof eObj.name !== "string" || !eObj.name.trim()) {
      failManifestConfig(
        resolvedPath,
        `Missing or empty 'name' at skills[${idx}] in '${resolvedPath}'.`,
      );
    }
    let asSlug: string | undefined;
    if (eObj.as !== undefined) {
      if (typeof eObj.as !== "string" || !isValidSkillSlug(eObj.as.trim())) {
        failManifestConfig(
          resolvedPath,
          `Invalid 'as' ('${String(eObj.as)}') at skills[${idx}] in '${resolvedPath}': expected a valid single-segment skill slug.`,
        );
      }
      asSlug = eObj.as.trim();
    }
    let intoRel: string | undefined;
    if (eObj.into !== undefined) {
      if (typeof eObj.into !== "string" || !eObj.into.trim()) {
        failManifestConfig(resolvedPath, `Invalid 'into' at skills[${idx}] in '${resolvedPath}'.`);
      }
      const entryIntoAbs = resolveSafeManifestRelativeDir(
        manifestDir,
        boundaryRoot,
        eObj.into,
        `skills[${idx}].into`,
      );
      await assertRealPathWithinBoundary(
        entryIntoAbs,
        boundaryRoot,
        canonicalManifestPath,
        `skills[${idx}].into`,
      );
      intoRel = eObj.into.trim();
    }
    if (
      (eObj.withRequires !== undefined && typeof eObj.withRequires !== "boolean") ||
      (eObj.bakePatch !== undefined && typeof eObj.bakePatch !== "boolean")
    ) {
      failManifestConfig(
        resolvedPath,
        `Invalid boolean flag at skills[${idx}] in '${resolvedPath}'.`,
      );
    }
    skills.push({
      name: eObj.name.trim(),
      ...(asSlug ? { as: asSlug } : {}),
      ...(intoRel ? { into: intoRel } : {}),
      ...(typeof eObj.withRequires === "boolean" ? { withRequires: eObj.withRequires } : {}),
      ...(typeof eObj.bakePatch === "boolean" ? { bakePatch: eObj.bakePatch } : {}),
    });
  }

  const state: Record<string, PullManifestManagedStateEntry> = {};
  if (obj.state !== undefined) {
    if (!obj.state || typeof obj.state !== "object" || Array.isArray(obj.state)) {
      failManifestConfig(
        resolvedPath,
        `Invalid 'state' in '${resolvedPath}': expected an object map.`,
      );
    }
    for (const [relKey, rawSt] of Object.entries(obj.state as Record<string, unknown>)) {
      const stAbs = resolveSafeManifestRelativeDir(
        manifestDir,
        boundaryRoot,
        relKey,
        `state['${relKey}']`,
      );
      await assertRealPathWithinBoundary(
        stAbs,
        boundaryRoot,
        canonicalManifestPath,
        `state['${relKey}']`,
      );
      const sObj =
        rawSt && typeof rawSt === "object" && !Array.isArray(rawSt)
          ? (rawSt as Record<string, unknown>)
          : null;
      if (sObj) {
        for (const skKey of Object.keys(sObj)) {
          if (!["skill", "rev", "tree", "bakedPatch", "viaRequires"].includes(skKey)) {
            failManifestConfig(
              resolvedPath,
              `Unknown field '${skKey}' in state['${relKey}'] of '${resolvedPath}'.`,
            );
          }
        }
      }
      if (
        !sObj ||
        typeof sObj.skill !== "string" ||
        !sObj.skill.trim() ||
        typeof sObj.rev !== "string" ||
        !/^[0-9a-f]{16,64}$/.test(sObj.rev) ||
        typeof sObj.tree !== "string" ||
        !/^[0-9a-f]{16,64}$/.test(sObj.tree) ||
        (sObj.bakedPatch !== undefined && typeof sObj.bakedPatch !== "boolean") ||
        (sObj.viaRequires !== undefined && typeof sObj.viaRequires !== "boolean")
      ) {
        failManifestConfig(
          resolvedPath,
          `Invalid state['${relKey}'] in '${resolvedPath}': expected { skill, rev (hex), tree (hex) }.`,
        );
      }
      const normKey = toPosixRelPath(nodePath.relative(manifestDir, stAbs));
      if (normKey === ".") {
        failManifestConfig(
          resolvedPath,
          `Invalid state['${relKey}'] in '${resolvedPath}': state key cannot target manifest root '.'.`,
        );
      }
      if (Object.hasOwn(state, normKey)) {
        failManifestConfig(
          resolvedPath,
          `Duplicate normalized state key '${normKey}' in '${resolvedPath}'.`,
        );
      }
      state[normKey] = {
        skill: sObj.skill.trim(),
        rev: sObj.rev.slice(0, 16),
        tree: sObj.tree.slice(0, 16),
        ...(sObj.bakedPatch === true ? { bakedPatch: true } : {}),
        ...(sObj.viaRequires === true ? { viaRequires: true } : {}),
      };
    }
  }

  return {
    manifestPath: canonicalManifestPath,
    manifestDir,
    boundaryRoot,
    rawBytes,
    manifest: {
      schemaVersion: 1,
      into: obj.into.trim(),
      ...(defaults ? { defaults } : {}),
      skills,
      state,
    },
  };
}

function normalizePullManifestSkillEntry(
  entry: PullManifestSkillEntry,
  defaults: Required<PullManifestDefaults>,
  manifestIntoPosix: string,
): PullManifestSkillEntry {
  if (typeof entry === "string") return entry.trim();
  const cleanInto = entry.into ? toPosixRelPath(entry.into) : undefined;
  const effectiveInto = cleanInto && cleanInto !== manifestIntoPosix ? cleanInto : undefined;
  const effectiveReq =
    entry.withRequires !== undefined && entry.withRequires !== defaults.withRequires
      ? entry.withRequires
      : undefined;
  const effectiveBake =
    entry.bakePatch !== undefined && entry.bakePatch !== defaults.bakePatch
      ? entry.bakePatch
      : undefined;
  if (!entry.as && !effectiveInto && effectiveReq === undefined && effectiveBake === undefined) {
    return entry.name.trim();
  }
  return {
    name: entry.name.trim(),
    ...(entry.as ? { as: entry.as } : {}),
    ...(effectiveInto ? { into: effectiveInto } : {}),
    ...(effectiveReq !== undefined ? { withRequires: effectiveReq } : {}),
    ...(effectiveBake !== undefined ? { bakePatch: effectiveBake } : {}),
  };
}

function serializePullManifest(manifest: PullManifestFile): string {
  const normInto = toPosixRelPath(manifest.into);
  const defaults: Required<PullManifestDefaults> = {
    withRequires: manifest.defaults?.withRequires ?? false,
    bakePatch: manifest.defaults?.bakePatch ?? true,
  };
  const normalizedSkills = manifest.skills
    .map((e) => normalizePullManifestSkillEntry(e, defaults, normInto))
    .sort((a, b) => {
      const ka = typeof a === "string" ? a : `${a.name}\0${a.as ?? ""}`;
      const kb = typeof b === "string" ? b : `${b.name}\0${b.as ?? ""}`;
      return ka < kb ? -1 : ka > kb ? 1 : 0;
    });

  const sortedStateKeys = Object.keys(manifest.state ?? {}).sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  const sortedState: Record<string, PullManifestManagedStateEntry> = {};
  for (const k of sortedStateKeys) {
    const st = manifest.state![k]!;
    sortedState[k] = {
      skill: st.skill,
      rev: st.rev.slice(0, 16),
      tree: st.tree.slice(0, 16),
      ...(st.bakedPatch ? { bakedPatch: true } : {}),
      ...(st.viaRequires ? { viaRequires: true } : {}),
    };
  }

  const payload: PullManifestFile = {
    schemaVersion: 1,
    into: normInto,
    defaults,
    skills: normalizedSkills,
    state: sortedState,
  };
  return `${JSON.stringify(payload, null, 2)}\n`;
}

async function writePullManifestIfChanged(
  manifestPath: string,
  manifest: PullManifestFile,
  previousRawBytes: Uint8Array | null,
): Promise<boolean> {
  assertTestModeSafeTargetPath(manifestPath, "pull-manifest-write");
  const existingLst = await fsp.lstat(manifestPath).catch(() => null);
  if (existingLst?.isSymbolicLink()) {
    throw new ConflictError({
      kind: "foreign_target",
      message: `Refusing to write pull manifest through symlink '${manifestPath}'.`,
    });
  }
  const serializedBytes = Buffer.from(serializePullManifest(manifest), "utf8");
  if (
    previousRawBytes &&
    previousRawBytes.byteLength === serializedBytes.byteLength &&
    Buffer.compare(Buffer.from(previousRawBytes), serializedBytes) === 0
  ) {
    return false;
  }
  const dir = nodePath.dirname(manifestPath);
  await fsp.mkdir(dir, { recursive: true });
  const tmpPath = nodePath.join(dir, `.ntn-pull.tmp.${randomUUID()}.json`);
  try {
    await fsp.writeFile(tmpPath, serializedBytes);
    await fsp.chmod(tmpPath, 0o644);
    await fsp.rename(tmpPath, manifestPath);
  } catch (e) {
    await moveToSystemTrash(tmpPath).catch(() => undefined);
    throw e;
  }
  return true;
}

async function resolveDefaultSaveManifestTarget(
  intoAbs: string,
  cwd: string,
): Promise<{
  readonly manifestPath: string;
  readonly manifestDir: string;
  readonly boundaryRoot: string;
  readonly intoRelPosix: string;
}> {
  const probe = await findNearestExistingDirectory(intoAbs);
  const gitInfo = probe ? await inspectGitRepoFast(probe) : null;
  if (gitInfo) {
    const realGitRoot = await fsp.realpath(gitInfo.gitRoot).catch(() => gitInfo.gitRoot);
    const intoParentReal = await fsp
      .realpath(nodePath.dirname(intoAbs))
      .catch(() => nodePath.dirname(intoAbs));
    const intoCanonical =
      intoAbs === gitInfo.gitRoot || intoAbs === realGitRoot
        ? realGitRoot
        : nodePath.join(intoParentReal, nodePath.basename(intoAbs));
    const rel = nodePath.relative(realGitRoot, intoCanonical);
    if (!rel.startsWith("..") && !nodePath.isAbsolute(rel)) {
      return {
        manifestPath: nodePath.join(realGitRoot, PULL_MANIFEST_FILENAME),
        manifestDir: realGitRoot,
        boundaryRoot: realGitRoot,
        intoRelPosix: toPosixRelPath(rel || "."),
      };
    }
  }
  const discovered = await discoverPullManifestPath(cwd);
  if (discovered) {
    const mDir = await fsp
      .realpath(nodePath.dirname(discovered))
      .catch(() => nodePath.dirname(discovered));
    const bRoot = await resolvePullManifestBoundaryRoot(mDir);
    const intoParentReal = await fsp
      .realpath(nodePath.dirname(intoAbs))
      .catch(() => nodePath.dirname(intoAbs));
    const intoCanonical = nodePath.join(intoParentReal, nodePath.basename(intoAbs));
    const rel = nodePath.relative(mDir, intoCanonical);
    if (!rel.startsWith("..") && !nodePath.isAbsolute(rel)) {
      return {
        manifestPath: nodePath.join(mDir, nodePath.basename(discovered)),
        manifestDir: mDir,
        boundaryRoot: bRoot,
        intoRelPosix: toPosixRelPath(rel || "."),
      };
    }
  }
  const parentDir = nodePath.dirname(intoAbs);
  const homeReal = await fsp.realpath(os.homedir()).catch(() => os.homedir());
  const parentReal = await fsp.realpath(parentDir).catch(() => parentDir);
  const fsRoot = nodePath.parse(parentReal).root;
  if (parentReal === homeReal || parentReal === fsRoot || parentDir === os.homedir()) {
    return {
      manifestPath: nodePath.join(intoAbs, PULL_MANIFEST_FILENAME),
      manifestDir: intoAbs,
      boundaryRoot: intoAbs,
      intoRelPosix: ".",
    };
  }
  return {
    manifestPath: nodePath.join(parentReal, PULL_MANIFEST_FILENAME),
    manifestDir: parentReal,
    boundaryRoot: parentReal,
    intoRelPosix: toPosixRelPath(nodePath.basename(intoAbs)),
  };
}

async function findNearestExistingDirectory(targetPath: string): Promise<string | null> {
  let cur = nodePath.resolve(targetPath);
  while (true) {
    const st = await fsp.stat(cur).catch(() => null);
    if (st?.isDirectory()) return cur;
    const parent = nodePath.dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

export function planCleanPullDirectoryEffect(args: {
  readonly skill: SkillRecord;
  readonly qualifiedName: string;
  readonly targetDir: string;
  readonly tree: ReadonlyMap<string, MaterializedFile>;
  readonly source?: SourceRecord | null;
  readonly activeLocalPatch: boolean;
  readonly bakedLocalPatch: boolean;
  readonly viaRequires: boolean;
  readonly config: ConfigFile;
  readonly storePaths: StorePaths;
  readonly configuredExportDirs: ReadonlyArray<string>;
  readonly force: boolean;
  readonly check?: boolean;
  readonly recordedState?: PullManifestManagedStateEntry | null;
}): Effect.Effect<
  PlannedCleanPullDirectory,
  ConfigError | ConflictError | UpstreamError | StoreError
> {
  return Effect.gen(function* () {
    const destAbs = resolveHomePath(args.targetDir);
    const isCheck = Boolean(args.check);
    const upstreamTree16 = computeCleanTreeDigest16(args.tree);
    const upstreamRev16 = computeSkillProjectionRev16(
      args.skill,
      args.source ?? null,
      upstreamTree16,
    );
    yield* assertNotReadonlyUpstreamPathEffect(args.config, destAbs, "pull");

    const blockedFiles: BlockedSkillFile[] = [];
    let totalBytes = 0;
    for (const [relPath, f] of args.tree) {
      totalBytes += f.bytes.byteLength;
      const reason = classifySensitiveFile(relPath, f.bytes);
      if (reason) blockedFiles.push({ path: relPath, reason });
    }
    yield* assertNoBlockedSkillFiles({
      rootDir: destAbs,
      files: args.tree,
      blockedFiles,
      fileCount: args.tree.size,
      totalBytes,
    });

    const diffPlan = yield* Effect.tryPromise({
      try: async () => {
        assertTestModeSafeTargetPath(destAbs, "pull-clean");

        const safety = await inspectAdoptTargetSafety(destAbs, {
          storePaths: args.storePaths,
          configuredExportDirs: args.configuredExportDirs,
        });
        if (safety.isSymlink) {
          throw new ConflictError({
            kind: "foreign_target",
            message: `Refusing 'ntn-skills pull' into symlink '${destAbs}'.`,
          });
        }
        if (!safety.safe) {
          throw new ConflictError({
            kind: "unsafe_adopt_target",
            message: `Refusing 'ntn-skills pull' into protected path '${destAbs}': ${safety.reason ?? "unsafe target"}.`,
          });
        }
        const destParentReal = await fsp
          .realpath(nodePath.dirname(destAbs))
          .catch(() => nodePath.dirname(destAbs));
        const destCanonical = nodePath.join(destParentReal, nodePath.basename(destAbs));
        for (const expRoot of args.configuredExportDirs) {
          const expReal = await fsp.realpath(expRoot).catch(() => expRoot);
          if (
            isStrictDescendantPath(destAbs, expRoot) ||
            isStrictDescendantPath(destCanonical, expReal)
          ) {
            throw new ConflictError({
              kind: "foreign_target",
              message: `Refusing 'ntn-skills pull' inside configured export directory '${expRoot}'; managed exports update via 'ntn-skills sync' or 'ntn-skills export'.`,
            });
          }
        }

        const lst = await fsp.lstat(destAbs).catch(() => null);
        if (lst?.isSymbolicLink()) {
          throw new ConflictError({
            kind: "foreign_target",
            message: `Refusing 'ntn-skills pull' into symlink '${destAbs}'.`,
          });
        }
        if (lst && !lst.isDirectory()) {
          throw new ConfigError({
            path: destAbs,
            message: `Target path '${destAbs}' exists and is not a directory.`,
          });
        }

        if (lst?.isDirectory()) {
          const managedCopyExists = await fsp
            .lstat(nodePath.join(destAbs, ".ntn-managed-copy.json"))
            .then(() => true)
            .catch(() => false);
          if (managedCopyExists) {
            throw new ConflictError({
              kind: "foreign_target",
              message: `Refusing 'ntn-skills pull' into managed export copy '${destAbs}'; managed exports update via 'ntn-skills sync' or 'ntn-skills export'.`,
            });
          }

          const dotGitExists = await fsp
            .lstat(nodePath.join(destAbs, ".git"))
            .then(() => true)
            .catch(() => false);
          if (dotGitExists) {
            throw new ConflictError({
              kind: "unsafe_adopt_target",
              message: `Refusing to pull single skill '${args.skill.name}' directly into Git repository root '${destAbs}'. Pass '--into "${destAbs}/<subdir>"' or specify a leaf skill directory.`,
            });
          }

          const nestedSibling = await findNestedSiblingSkillMarkdown(destAbs);
          if (nestedSibling) {
            throw new ConflictError({
              kind: "nested_skill_overlap",
              message: `Refusing to pull '${args.skill.name}' into '${destAbs}' because it contains nested skill '${nestedSibling}'. Did you mean 'ntn-skills pull ${args.skill.name} --into "${destAbs}"'?`,
            });
          }

          if (!args.force && !isCheck) {
            const existingSkillMdPath = nodePath.join(destAbs, "SKILL.md");
            const existingSkillMdRaw = await fsp
              .readFile(existingSkillMdPath, "utf8")
              .catch(() => null);
            if (existingSkillMdRaw !== null) {
              const fm = parseSkillFrontmatter(existingSkillMdRaw);
              const existingName = fm.name?.trim();
              if (existingName) {
                const existingSlug = normalizeSkillSlug(existingName) || existingName.toLowerCase();
                const allowedSlugs = new Set<string>([
                  normalizeSkillSlug(args.skill.name) || args.skill.name.toLowerCase(),
                  ...collectSkillRecordDirectAliases(args.skill).map(
                    (a) => normalizeSkillSlug(a) || a.toLowerCase(),
                  ),
                ]);
                if (!allowedSlugs.has(existingSlug)) {
                  throw new ConflictError({
                    kind: "foreign_target",
                    message: `Refusing to overwrite existing skill '${existingName}' in '${destAbs}' with '${args.skill.name}'. Pass --force to replace it.`,
                  });
                }
              }
            }
          }
        }

        const probeDir = await findNearestExistingDirectory(destAbs);
        const gitInfo = probeDir ? await inspectGitRepoFast(probeDir) : null;
        let realGitRoot: string | null = null;
        let candReal: string = destAbs;
        if (gitInfo) {
          realGitRoot = await fsp.realpath(gitInfo.gitRoot).catch(() => gitInfo.gitRoot);
          candReal = lst ? await fsp.realpath(destAbs).catch(() => destAbs) : destAbs;
          if (destAbs === gitInfo.gitRoot || candReal === realGitRoot) {
            throw new ConflictError({
              kind: "unsafe_adopt_target",
              message: `Refusing to pull single skill '${args.skill.name}' directly into Git repository root '${gitInfo.gitRoot}'. Pass '--into "${gitInfo.gitRoot}/<subdir>"' or specify a leaf skill directory.`,
            });
          }
        }

        const added: string[] = [];
        const updated: string[] = [];
        const removed: string[] = [];
        const unchanged: string[] = [];
        let hasLegacyWorkMeta = false;
        let diskTree16: string | null = null;

        if (lst?.isDirectory()) {
          const existingScan = await scanLocalSkillDirectory(destAbs);
          const diskFilesForHash = new Map<
            string,
            { readonly bytes: Uint8Array; readonly executable: boolean }
          >();
          hasLegacyWorkMeta = await fsp
            .lstat(nodePath.join(destAbs, ".ntn-skill.json"))
            .then(() => true)
            .catch(() => false);

          for (const [oldRel, oldFile] of existingScan.files) {
            const st = await fsp.stat(nodePath.join(destAbs, oldRel)).catch(() => null);
            const diskExec = st ? (st.mode & 0o111) !== 0 : oldFile.executable;
            diskFilesForHash.set(oldRel, { bytes: oldFile.bytes, executable: diskExec });
          }
          diskTree16 = computeCleanTreeDigest16(diskFilesForHash);

          for (const [relPath, newFile] of args.tree) {
            const oldFile = existingScan.files.get(relPath);
            if (!oldFile) {
              added.push(relPath);
              continue;
            }
            const bytesEqual =
              oldFile.bytes.byteLength === newFile.bytes.byteLength &&
              Buffer.compare(Buffer.from(oldFile.bytes), Buffer.from(newFile.bytes)) === 0;
            const st = await fsp.stat(nodePath.join(destAbs, relPath)).catch(() => null);
            const diskExec = st ? (st.mode & 0o111) !== 0 : oldFile.executable;
            const ownerWritable = st ? (st.mode & 0o200) !== 0 : true;
            if (bytesEqual && diskExec === newFile.executable && ownerWritable) {
              unchanged.push(relPath);
            } else {
              updated.push(relPath);
            }
          }
          for (const oldRel of existingScan.files.keys()) {
            if (!args.tree.has(oldRel)) {
              removed.push(oldRel);
            }
          }
        } else {
          for (const relPath of args.tree.keys()) {
            added.push(relPath);
          }
        }

        added.sort();
        updated.sort();
        removed.sort();
        unchanged.sort();

        const recordedTree = args.recordedState?.tree ?? null;
        const hasRecordedDivergence =
          recordedTree !== null &&
          diskTree16 !== null &&
          diskTree16 !== recordedTree &&
          diskTree16 !== upstreamTree16;

        if (!isCheck && !args.force && hasRecordedDivergence) {
          throw new ConflictError({
            kind: "target_diverged",
            message: `Refusing to overwrite diverged projected skill directory '${destAbs}' (disk tree ${diskTree16} != recorded manifest tree ${recordedTree}). Upstream local edits first or pass --force.`,
          });
        }

        const hasAnyMutation =
          added.length > 0 || updated.length > 0 || removed.length > 0 || hasLegacyWorkMeta;
        const matchesRecordedPullOutput = recordedTree !== null && diskTree16 === recordedTree;

        if (
          realGitRoot &&
          !args.force &&
          !isCheck &&
          lst?.isDirectory() &&
          hasAnyMutation &&
          !matchesRecordedPullOutput
        ) {
          const relInRepo = nodePath.relative(realGitRoot, candReal);
          if (relInRepo && !relInRepo.startsWith("..") && !nodePath.isAbsolute(relInRepo)) {
            const statusRes = await runGitCmd(
              ["status", "--porcelain", "--", relInRepo],
              realGitRoot,
              true,
            );
            if (statusRes.code !== 0) {
              throw new UpstreamError({
                message: `git status failed in '${realGitRoot}': ${statusRes.stderr.trim() || statusRes.stdout.trim()}`,
              });
            }
            if (statusRes.stdout.trim().length > 0) {
              throw new ConflictError({
                kind: "dirty_worktree",
                message: `Refusing to overwrite uncommitted Git changes in '${destAbs}'. Commit, stash, or discard local edits first, or pass --force.`,
                details: statusRes.stdout
                  .trim()
                  .split(/\r?\n/)
                  .map((l) => l.trim()),
              });
            }
          }
        }

        let status: PullCleanItemStatus;
        if (isCheck) {
          if (!lst) {
            status = "missing";
          } else if (hasRecordedDivergence) {
            status = "diverged";
          } else if (
            hasAnyMutation ||
            (args.recordedState !== undefined &&
              (args.recordedState === null ||
                args.recordedState.tree !== upstreamTree16 ||
                args.recordedState.rev !== upstreamRev16))
          ) {
            status = "outdated";
          } else {
            status = "up_to_date";
          }
        } else {
          status = hasAnyMutation ? "updated" : "up_to_date";
        }

        return {
          destAbs,
          hasLegacyWorkMeta,
          item: {
            skillId: args.skill.id,
            skillName: args.skill.name,
            qualifiedName: args.qualifiedName,
            targetDir: destAbs,
            status,
            alreadyUpToDate: status === "up_to_date",
            bakedLocalPatch: args.bakedLocalPatch,
            activeLocalPatch: args.activeLocalPatch,
            rev: upstreamRev16,
            tree: upstreamTree16,
            diskTree: diskTree16,
            recordedTree,
            added,
            updated,
            removed,
            unchangedCount: unchanged.length,
            removedStaleFiles: removed.length,
            viaRequires: args.viaRequires,
          } satisfies PullCleanSkillItemResult,
        };
      },
      catch: (e) =>
        e instanceof ConfigError ||
        e instanceof ConflictError ||
        e instanceof UpstreamError ||
        e instanceof StoreError
          ? e
          : new StoreError({
              path: destAbs,
              message: `Failed inspecting pull target: ${String(e)}`,
            }),
    });

    return {
      item: diffPlan.item,
      tree: args.tree,
      hasLegacyWorkMeta: diffPlan.hasLegacyWorkMeta,
    };
  });
}

export function applyPlannedCleanPullDirectoryEffect(
  planned: PlannedCleanPullDirectory,
): Effect.Effect<PullCleanSkillItemResult, StoreError> {
  const { item, tree, hasLegacyWorkMeta } = planned;
  if (item.alreadyUpToDate && !hasLegacyWorkMeta) {
    return Effect.succeed(item);
  }
  return Effect.tryPromise({
    try: async () => {
      const destAbs = item.targetDir;
      assertTestModeSafeTargetPath(destAbs, "pull-clean-write");

      const candidateEmptyDirs = new Set<string>();
      for (const oldRel of item.removed) {
        const oldAbs = nodePath.join(destAbs, oldRel);
        candidateEmptyDirs.add(nodePath.dirname(oldAbs));
        await moveToSystemTrash(oldAbs);
      }

      const sortedCandidateDirs = [...candidateEmptyDirs].sort((a, b) => b.length - a.length);
      for (const startDir of sortedCandidateDirs) {
        let cur = startDir;
        while (cur !== destAbs && isStrictDescendantPath(cur, destAbs)) {
          const removedDir = await fsp
            .rmdir(cur)
            .then(() => true)
            .catch(() => false);
          if (!removedDir) break;
          cur = nodePath.dirname(cur);
        }
      }

      if (hasLegacyWorkMeta) {
        await moveToSystemTrash(nodePath.join(destAbs, ".ntn-skill.json"));
      }

      await fsp.mkdir(destAbs, { recursive: true });
      for (const relPath of [...item.added, ...item.updated]) {
        const f = tree.get(relPath);
        if (!f) continue;
        const targetFile = assertSafeSubpath(destAbs, f.path);
        await fsp.mkdir(nodePath.dirname(targetFile), { recursive: true });
        const existingFileLst = await fsp.lstat(targetFile).catch(() => null);
        if (existingFileLst?.isSymbolicLink()) {
          await moveToSystemTrash(targetFile);
        } else if (item.updated.includes(relPath)) {
          await fsp.chmod(targetFile, 0o644).catch(() => undefined);
        }
        await fsp.writeFile(targetFile, f.bytes);
        await fsp.chmod(targetFile, f.executable ? 0o755 : 0o644);
      }
      return item;
    },
    catch: (e) =>
      new StoreError({
        path: item.targetDir,
        message: `Failed writing clean skill tree to '${item.targetDir}': ${String(e)}`,
      }),
  });
}

export function pullCleanSkillsCommand(
  options: PullCleanSkillsOptions,
): Effect.Effect<
  PullCleanSkillsReport,
  | ConfigError
  | NotFoundError
  | ConflictError
  | NotionApiError
  | AuthError
  | UpstreamError
  | StoreError,
  NotionPort | StorePort | UpstreamPort
> {
  return Effect.gen(function* () {
    const cwd = resolveHomePath(options.cwd ?? process.cwd());
    const requestedNames = options.names.map((n) => n.trim()).filter(Boolean);
    const rawInto = options.intoDir?.trim();
    const rawTarget = options.targetDir?.trim();
    const rawManifest = options.manifestPath?.trim();
    const hasInto = Boolean(rawInto);
    const hasTarget = Boolean(rawTarget);
    const isSave = Boolean(options.save);
    const isPrune = Boolean(options.prune);
    const isCheck = Boolean(options.check);
    const isDryRun = Boolean(options.dryRun) || isCheck;
    const isForce = Boolean(options.force);

    if (hasInto && hasTarget) {
      return yield* Effect.fail(
        new ConfigError({
          message: "Cannot combine positional <dir> with '--into <parent-dir>'.",
        }),
      );
    }
    if (hasTarget && (rawManifest || options.useDiscoveredManifest || isSave || isPrune)) {
      return yield* Effect.fail(
        new ConfigError({
          message:
            "'--manifest', '--save', and '--prune' cannot be combined with single-leaf '<dir> --clean'.",
        }),
      );
    }
    if (isCheck && isSave) {
      return yield* Effect.fail(
        new ConfigError({
          message: "Cannot combine read-only '--check' with mutating '--save'.",
        }),
      );
    }

    const notion = yield* NotionPort;
    const store = yield* StorePort;
    const lockAnchor = rawManifest
      ? resolveHomePath(rawManifest)
      : hasInto
        ? resolveHomePath(rawInto!)
        : hasTarget
          ? resolveHomePath(rawTarget!)
          : cwd;

    const runCore = Effect.gen(function* () {
      let loadedManifestCtx: Awaited<ReturnType<typeof readAndValidatePullManifest>> | null = null;
      let saveManifestTarget: Awaited<ReturnType<typeof resolveDefaultSaveManifestTarget>> | null =
        null;
      let passiveManifestCtx: Awaited<ReturnType<typeof readAndValidatePullManifest>> | null = null;

      if (rawManifest) {
        const candidatePath = resolveHomePath(rawManifest);
        const candExists = yield* Effect.tryPromise({
          try: () =>
            fsp
              .lstat(candidatePath)
              .then(() => true)
              .catch(() => false),
          catch: (e) => new StoreError({ path: candidatePath, message: String(e) }),
        });
        if (candExists || !isSave) {
          loadedManifestCtx = yield* Effect.tryPromise({
            try: () => readAndValidatePullManifest(candidatePath),
            catch: (e) =>
              e instanceof ConfigError || e instanceof ConflictError
                ? e
                : new StoreError({ path: candidatePath, message: String(e) }),
          });
        } else {
          if (!hasInto) {
            return yield* Effect.fail(
              new ConfigError({
                path: candidatePath,
                message: `Creating new manifest '${candidatePath}' with '--save' requires '--into <parent-dir>'.`,
              }),
            );
          }
          const mDirRaw = nodePath.dirname(candidatePath);
          const mDir = yield* Effect.tryPromise({
            try: () => fsp.realpath(mDirRaw).catch(() => mDirRaw),
            catch: (e) => new StoreError({ path: mDirRaw, message: String(e) }),
          });
          const bRoot = yield* Effect.tryPromise({
            try: () => resolvePullManifestBoundaryRoot(mDir),
            catch: (e) => new StoreError({ path: mDir, message: String(e) }),
          });
          const intoAbsRaw = resolveHomePath(rawInto!);
          const intoAbsTmp = yield* Effect.tryPromise({
            try: () => canonicalizeTargetDirPath(intoAbsRaw),
            catch: (e) => new StoreError({ path: intoAbsRaw, message: String(e) }),
          });
          const relInto = nodePath.relative(mDir, intoAbsTmp);
          const checkedIntoAbs = resolveSafeManifestRelativeDir(
            mDir,
            bRoot,
            relInto || ".",
            "into",
          );
          yield* Effect.tryPromise({
            try: () => assertRealPathWithinBoundary(checkedIntoAbs, bRoot, candidatePath, "into"),
            catch: (e) =>
              e instanceof ConfigError || e instanceof ConflictError
                ? e
                : new StoreError({ path: candidatePath, message: String(e) }),
          });
          saveManifestTarget = {
            manifestPath: nodePath.join(mDir, nodePath.basename(candidatePath)),
            manifestDir: mDir,
            boundaryRoot: bRoot,
            intoRelPosix: toPosixRelPath(relInto || "."),
          };
        }
      } else if (isSave && hasInto) {
        const intoAbsTmp = resolveHomePath(rawInto!);
        saveManifestTarget = yield* Effect.tryPromise({
          try: () => resolveDefaultSaveManifestTarget(intoAbsTmp, cwd),
          catch: (e) => new StoreError({ path: intoAbsTmp, message: String(e) }),
        });
        const existingAtSave = yield* Effect.tryPromise({
          try: () =>
            fsp
              .lstat(saveManifestTarget!.manifestPath)
              .then(() => true)
              .catch(() => false),
          catch: (e) =>
            new StoreError({ path: saveManifestTarget!.manifestPath, message: String(e) }),
        });
        if (existingAtSave) {
          loadedManifestCtx = yield* Effect.tryPromise({
            try: () => readAndValidatePullManifest(saveManifestTarget!.manifestPath),
            catch: (e) =>
              e instanceof ConfigError || e instanceof ConflictError
                ? e
                : new StoreError({ path: saveManifestTarget!.manifestPath, message: String(e) }),
          });
        }
      } else if (options.useDiscoveredManifest || (!hasInto && !hasTarget && (isPrune || isSave))) {
        const discovered = yield* Effect.tryPromise({
          try: () => discoverPullManifestPath(cwd),
          catch: (e) => new StoreError({ path: cwd, message: String(e) }),
        });
        if (!discovered) {
          return yield* Effect.fail(
            new ConfigError({
              message: `No '${PULL_MANIFEST_FILENAME}' found in '${cwd}' or its Git root. Pass '<skill...> --into <parent-dir> [--save]' or '--manifest <path>'.`,
            }),
          );
        }
        loadedManifestCtx = yield* Effect.tryPromise({
          try: () => readAndValidatePullManifest(discovered),
          catch: (e) =>
            e instanceof ConfigError || e instanceof ConflictError
              ? e
              : new StoreError({ path: discovered, message: String(e) }),
        });
      } else if (isPrune) {
        return yield* Effect.fail(
          new ConfigError({
            message: `'--prune' requires an existing '${PULL_MANIFEST_FILENAME}' manifest (or '--manifest <path>').`,
          }),
        );
      } else if (hasInto && !hasTarget) {
        const intoAbsTmp = resolveHomePath(rawInto!);
        const candTarget = yield* Effect.tryPromise({
          try: () => resolveDefaultSaveManifestTarget(intoAbsTmp, cwd),
          catch: () => Promise.resolve(null),
        }).pipe(Effect.catch(() => Effect.succeed(null)));
        if (candTarget) {
          const hasExisting = yield* Effect.tryPromise({
            try: () =>
              fsp
                .lstat(candTarget.manifestPath)
                .then((st) => st.isFile())
                .catch(() => false),
            catch: () => Promise.resolve(false),
          }).pipe(Effect.catch(() => Effect.succeed(false)));
          if (hasExisting) {
            passiveManifestCtx = yield* Effect.tryPromise({
              try: () => readAndValidatePullManifest(candTarget.manifestPath),
              catch: (e) =>
                e instanceof ConfigError || e instanceof ConflictError
                  ? e
                  : new StoreError({ path: candTarget.manifestPath, message: String(e) }),
            });
          }
        }
      }

      const isManifestMode = Boolean(loadedManifestCtx || saveManifestTarget);
      const manifestPath =
        loadedManifestCtx?.manifestPath ?? saveManifestTarget?.manifestPath ?? null;
      const manifestDir = loadedManifestCtx?.manifestDir ?? saveManifestTarget?.manifestDir ?? null;
      const boundaryRoot =
        loadedManifestCtx?.boundaryRoot ?? saveManifestTarget?.boundaryRoot ?? null;

      if (!isManifestMode) {
        if (requestedNames.length === 0) {
          return yield* Effect.fail(
            new ConfigError({ message: "Specify at least one skill <name...> to pull." }),
          );
        }
        if (!hasInto && !hasTarget) {
          return yield* Effect.fail(
            new ConfigError({
              message:
                "'ntn-skills pull --clean' requires an explicit target directory or '--into <parent-dir>'.",
            }),
          );
        }
        if (!hasInto && requestedNames.length > 1) {
          return yield* Effect.fail(
            new ConfigError({
              message:
                "Pulling multiple skills requires '--into <parent-dir>' (e.g. 'ntn-skills pull skill-a skill-b --into <parent-dir>').",
            }),
          );
        }
        if (!hasInto && options.includeRequires) {
          return yield* Effect.fail(
            new ConfigError({
              message:
                "'--with-requires' requires '--into <parent-dir>' because dependencies materialize as sibling skill directories.",
            }),
          );
        }
      }

      const defaultBakePatch = options.explicitBakePatch
        ? options.bakePatch !== false
        : (loadedManifestCtx?.manifest.defaults?.bakePatch ?? options.bakePatch !== false);
      const defaultIncludeRequires = options.includeRequires
        ? true
        : (loadedManifestCtx?.manifest.defaults?.withRequires ?? false);

      interface SeedPullSpec {
        readonly queryName: string;
        readonly asSlug?: string;
        readonly intoAbs: string | null;
        readonly includeRequires: boolean;
        readonly bakePatch: boolean;
      }

      const baseIntoAbs = hasInto
        ? resolveHomePath(rawInto!)
        : loadedManifestCtx
          ? resolveSafeManifestRelativeDir(
              loadedManifestCtx.manifestDir,
              loadedManifestCtx.boundaryRoot,
              loadedManifestCtx.manifest.into,
              "into",
            )
          : null;

      if (hasInto && baseIntoAbs && loadedManifestCtx) {
        const canonOverride = yield* Effect.tryPromise({
          try: () => canonicalizeTargetDirPath(baseIntoAbs),
          catch: (e) => new StoreError({ path: baseIntoAbs, message: String(e) }),
        });
        const relOverride = nodePath.relative(loadedManifestCtx.manifestDir, canonOverride);
        const checkedOverride = yield* Effect.try({
          try: () =>
            resolveSafeManifestRelativeDir(
              loadedManifestCtx.manifestDir,
              loadedManifestCtx.boundaryRoot,
              relOverride || ".",
              "into",
            ),
          catch: (e) =>
            e instanceof ConfigError
              ? e
              : new ConfigError({ path: baseIntoAbs, message: String(e) }),
        });
        yield* Effect.tryPromise({
          try: () =>
            assertRealPathWithinBoundary(
              checkedOverride,
              loadedManifestCtx.boundaryRoot,
              loadedManifestCtx.manifestPath,
              "into",
            ),
          catch: (e) =>
            e instanceof ConfigError || e instanceof ConflictError
              ? e
              : new StoreError({ path: baseIntoAbs, message: String(e) }),
        });
      }

      const seedSpecs: SeedPullSpec[] = [];
      const nextManifestSkills: PullManifestSkillEntry[] = loadedManifestCtx
        ? [...loadedManifestCtx.manifest.skills]
        : [];
      let isSubsetFilterPull = false;

      if (isManifestMode) {
        const entryNameOf = (e: PullManifestSkillEntry): string =>
          typeof e === "string" ? e : e.name;
        const matchesSelector = (e: PullManifestSkillEntry, sel: string): boolean => {
          const q = sel.trim().toLowerCase();
          const qBare = q.includes("/") ? q.split("/").pop()! : q;
          const en = entryNameOf(e).trim();
          const enLower = en.toLowerCase();
          const bare = enLower.includes("/") ? enLower.split("/").pop()! : enLower;
          const asLower = typeof e === "object" && e.as ? e.as.toLowerCase() : "";
          if (q === enLower) return true;
          if (!q.includes("/") && q === bare) return true;
          if (!enLower.includes("/") && qBare === enLower) return true;
          if (asLower && !q.includes("/") && q === asLower) return true;
          return false;
        };

        if (isSave && requestedNames.length > 0) {
          for (const reqNm of requestedNames) {
            if (!nextManifestSkills.some((e) => matchesSelector(e, reqNm))) {
              nextManifestSkills.push(reqNm);
            }
          }
        }

        let selectedEntries: PullManifestSkillEntry[];
        if (requestedNames.length > 0 && !isSave) {
          if (isPrune) {
            return yield* Effect.fail(
              new ConfigError({
                message:
                  "Cannot combine '--prune' with positional skill subset filters; run 'ntn-skills pull --prune' across the full manifest.",
              }),
            );
          }
          selectedEntries = [];
          for (const reqNm of requestedNames) {
            const matched = nextManifestSkills.filter((e) => matchesSelector(e, reqNm));
            if (matched.length === 0) {
              return yield* Effect.fail(
                new ConfigError({
                  path: manifestPath ?? undefined,
                  message: `Skill '${reqNm}' is not declared in '${manifestPath}'. Pass '--save' to add it to the manifest, or pass '--into <parent-dir>' for an ad-hoc pull.`,
                }),
              );
            }
            for (const m of matched) {
              if (!selectedEntries.includes(m)) selectedEntries.push(m);
            }
          }
          isSubsetFilterPull = selectedEntries.length < nextManifestSkills.length;
        } else if (requestedNames.length > 0 && isSave && loadedManifestCtx && !isPrune) {
          selectedEntries = nextManifestSkills.filter((e) =>
            requestedNames.some((reqNm) => matchesSelector(e, reqNm)),
          );
          isSubsetFilterPull = selectedEntries.length < nextManifestSkills.length;
        } else if (requestedNames.length > 0 && isSave && loadedManifestCtx && isPrune) {
          const matchedForSave = nextManifestSkills.filter((e) =>
            requestedNames.some((reqNm) => matchesSelector(e, reqNm)),
          );
          if (matchedForSave.length < nextManifestSkills.length) {
            return yield* Effect.fail(
              new ConfigError({
                message:
                  "Cannot combine '--prune' with positional skill subset filters; run 'ntn-skills pull --prune' across the full manifest.",
              }),
            );
          }
          selectedEntries = nextManifestSkills;
        } else {
          selectedEntries = nextManifestSkills;
        }

        const hasExistingManagedState =
          Boolean(loadedManifestCtx) &&
          Object.keys(loadedManifestCtx?.manifest.state ?? {}).length > 0 &&
          requestedNames.length === 0;
        if (selectedEntries.length === 0 && !hasExistingManagedState) {
          return yield* Effect.fail(
            new ConfigError({
              path: manifestPath ?? undefined,
              message: `No skills declared in '${manifestPath ?? PULL_MANIFEST_FILENAME}'. Pass '<skill...> --into <parent-dir> --save' to register skills.`,
            }),
          );
        }

        for (const entry of selectedEntries) {
          const entryObj: PullManifestSkillOverride =
            typeof entry === "string" ? { name: entry } : entry;
          const entryIntoAbs = hasInto
            ? baseIntoAbs
            : entryObj.into && manifestDir && boundaryRoot
              ? resolveSafeManifestRelativeDir(manifestDir, boundaryRoot, entryObj.into, "into")
              : baseIntoAbs;
          const entryReq = options.includeRequires
            ? true
            : (entryObj.withRequires ?? defaultIncludeRequires);
          const entryBake = options.explicitBakePatch
            ? options.bakePatch !== false
            : (entryObj.bakePatch ?? defaultBakePatch);
          seedSpecs.push({
            queryName: entryObj.name,
            ...(entryObj.as ? { asSlug: entryObj.as } : {}),
            intoAbs: entryIntoAbs,
            includeRequires: entryReq,
            bakePatch: entryBake,
          });
        }
      } else {
        for (const reqNm of requestedNames) {
          seedSpecs.push({
            queryName: reqNm,
            intoAbs: baseIntoAbs,
            includeRequires: defaultIncludeRequires,
            bakePatch: defaultBakePatch,
          });
        }
      }

      const preflightCfg = yield* store.readConfig().pipe(Effect.catch(() => Effect.succeed(null)));
      const strictScope = yield* resolveStrictScopeOrFail(preflightCfg);
      const { config, libraryId, binding, libState } = isCheck
        ? yield* loadTableMetadataLibrary(options.libraryId)
        : yield* loadSyncedLibrary(options.libraryId);

      const resolvedExports = yield* resolveConfiguredExports(config, store.paths.configPath);
      const configuredExportDirs = resolvedExports.targets.map((t) =>
        resolveHomePath(t.target.dir),
      );

      const distinctIntoDirs = new Set<string>();
      if (baseIntoAbs) distinctIntoDirs.add(baseIntoAbs);
      for (const sp of seedSpecs) {
        if (sp.intoAbs) distinctIntoDirs.add(sp.intoAbs);
      }
      for (const checkIntoAbs of distinctIntoDirs) {
        yield* assertNotReadonlyUpstreamPathEffect(config, checkIntoAbs, "--into", true);
        yield* Effect.tryPromise({
          try: async () => {
            const lst = await fsp.lstat(checkIntoAbs).catch(() => null);
            if (lst?.isSymbolicLink()) {
              throw new ConflictError({
                kind: "foreign_target",
                message: `Refusing 'ntn-skills pull --into' targeting symlink '${checkIntoAbs}'.`,
              });
            }
            if (lst && !lst.isDirectory()) {
              throw new ConfigError({
                path: checkIntoAbs,
                message: `'--into' target '${checkIntoAbs}' exists and is not a directory.`,
              });
            }
            const intoReal = lst
              ? await fsp.realpath(checkIntoAbs).catch(() => checkIntoAbs)
              : checkIntoAbs;
            for (const expRoot of configuredExportDirs) {
              const expReal = await fsp.realpath(expRoot).catch(() => expRoot);
              if (checkIntoAbs === expRoot || intoReal === expReal) {
                throw new ConflictError({
                  kind: "foreign_target",
                  message: `Refusing 'ntn-skills pull --into' targeting managed export root '${checkIntoAbs}'; managed exports update via 'ntn-skills sync' or 'ntn-skills export'.`,
                });
              }
            }
          },
          catch: (e) =>
            e instanceof ConfigError || e instanceof ConflictError
              ? e
              : new StoreError({ path: checkIntoAbs, message: String(e) }),
        });
      }

      interface ResolvedPullUnit {
        readonly skillId: string;
        readonly intoAbs: string | null;
        readonly asSlug?: string;
        readonly bakePatch: boolean;
        readonly viaRequires: boolean;
      }

      const seedSkillIds: string[] = [];
      const seedIdSet = new Set<string>();
      const resolvedSeeds: Array<{ readonly skillId: string; readonly spec: SeedPullSpec }> = [];
      for (const sp of seedSpecs) {
        const nm = sp.queryName;
        const sk = yield* findSkillOrFail(libState, nm).pipe(
          Effect.catchTag(
            "NotFoundError",
            (): Effect.Effect<never, ConflictError | NotFoundError> =>
              strictScope
                ? Effect.fail(
                    new ConflictError({
                      kind: "scope_restricted",
                      message: `Skill '${nm}' is outside configured strict scope or does not exist in library ${libraryId}.`,
                    }),
                  )
                : Effect.fail(
                    new NotFoundError({
                      entity: "skill",
                      target: nm,
                      message: `Skill '${nm}' not found in library ${libraryId}.`,
                    }),
                  ),
          ),
        );
        if (!seedIdSet.has(sk.id)) {
          seedIdSet.add(sk.id);
          seedSkillIds.push(sk.id);
        }
        resolvedSeeds.push({ skillId: sk.id, spec: sp });
      }

      const liveSkillsById = new Map<string, SkillRecord>();
      for (const seedId of seedSkillIds) {
        const liveSkill = yield* notion.getSkillRecord(seedId);
        const liveSrc = liveSkill?.originSourceId
          ? (libState.sources[liveSkill.originSourceId] ?? null)
          : null;
        if (!liveSkill || !liveSkill.enabled || (liveSkill.originSourceId && !liveSrc?.enabled)) {
          const fallbackName = libState.skills[seedId]?.name ?? seedId;
          return yield* Effect.fail(
            new NotFoundError({
              entity: "skill",
              target: fallbackName,
              message: `Skill '${fallbackName}' is disabled or deleted in Notion.`,
            }),
          );
        }
        liveSkillsById.set(seedId, liveSkill);
      }

      const warnings: string[] = [];
      const pullUnits: ResolvedPullUnit[] = resolvedSeeds.map(({ skillId, spec }) => ({
        skillId,
        intoAbs: spec.intoAbs,
        ...(spec.asSlug ? { asSlug: spec.asSlug } : {}),
        bakePatch: spec.bakePatch,
        viaRequires: false,
      }));
      const unitDestSet = new Set<string>(pullUnits.map((u) => `${u.skillId}\0${u.intoAbs ?? ""}`));

      const requiresSeeds = resolvedSeeds.filter((rs) => rs.spec.includeRequires === true);
      if (requiresSeeds.length > 0) {
        const effectiveById = new Map<string, SkillRecord>();
        for (const sk of Object.values(libState.skills)) {
          if (isSkillAndSourceEnabled(sk, libState.sources)) {
            effectiveById.set(sk.id, liveSkillsById.get(sk.id) ?? sk);
          }
        }
        for (const [id, liveSk] of liveSkillsById) {
          effectiveById.set(id, liveSk);
        }
        const seenMissingWarn = new Set<string>();
        for (const { skillId: reqSeedId, spec: reqSpec } of requiresSeeds) {
          const depIntoAbs = reqSpec.intoAbs ?? baseIntoAbs;
          const closure = computeRequiresClosure([reqSeedId], effectiveById);
          for (const [parentId, missingIds] of closure.missingOrDisabled) {
            const parentName =
              liveSkillsById.get(parentId)?.name ?? libState.skills[parentId]?.name ?? parentId;
            for (const missId of missingIds) {
              const warnKey = `${parentId}\0${missId}`;
              if (seenMissingWarn.has(warnKey)) continue;
              seenMissingWarn.add(warnKey);
              const missName = libState.skills[missId]?.name ?? missId;
              warnings.push(
                `Skipped missing or disabled Requires dependency '${missName}' required by '${parentName}'.`,
              );
            }
          }
          for (const cid of closure.closureIds) {
            const unitKey = `${cid}\0${depIntoAbs ?? ""}`;
            if (unitDestSet.has(unitKey)) continue;
            const liveDep = liveSkillsById.get(cid) ?? (yield* notion.getSkillRecord(cid));
            const depSrc = liveDep?.originSourceId
              ? (libState.sources[liveDep.originSourceId] ?? null)
              : null;
            if (!liveDep || !liveDep.enabled || (liveDep.originSourceId && !depSrc?.enabled)) {
              const depName = libState.skills[cid]?.name ?? cid;
              warnings.push(`Skipped disabled or deleted Requires dependency '${depName}'.`);
              continue;
            }
            liveSkillsById.set(cid, liveDep);
            unitDestSet.add(unitKey);
            pullUnits.push({
              skillId: cid,
              intoAbs: depIntoAbs,
              bakePatch: reqSpec.bakePatch,
              viaRequires: true,
            });
          }
        }
      }

      const seenDestLower = new Map<string, string>();
      const plans: Array<{
        readonly plan: PlannedCleanPullDirectory;
        readonly stateRelKey: string | null;
      }> = [];
      const activeStateKeys = new Set<string>();

      for (const unit of pullUnits) {
        const liveSkill = liveSkillsById.get(unit.skillId)!;
        const liveSrc = liveSkill.originSourceId
          ? (libState.sources[liveSkill.originSourceId] ?? null)
          : null;
        const qualifiedName = liveSrc
          ? formatQualifiedSkillCandidate(liveSkill, libState.sources)
          : liveSkill.name;

        const leafSlug = unit.asSlug ?? (normalizeSkillSlug(liveSkill.name) || liveSkill.name);
        const destDir = unit.intoAbs
          ? yield* Effect.try({
              try: () => assertSafeSubpath(unit.intoAbs!, leafSlug),
              catch: (e) =>
                e instanceof ConfigError ? e : new ConfigError({ message: String(e) }),
            })
          : resolveHomePath(rawTarget!);

        const destKey = destDir.toLowerCase();
        const collidingSkill = seenDestLower.get(destKey);
        if (collidingSkill) {
          return yield* Effect.fail(
            new ConflictError({
              kind: "duplicate_name",
              message: `Multiple pulled skills ('${collidingSkill}' and '${qualifiedName}') map to the same target directory '${destDir}'.`,
            }),
          );
        }
        seenDestLower.set(destKey, qualifiedName);

        const tree = yield* synthesizeCleanSkillTree({
          skill: liveSkill,
          source: liveSrc,
          bakePatch: unit.bakePatch,
          filesDs: binding.files_ds,
          knownFiles: libState.files,
        });
        const activeLocalPatch = Boolean(liveSkill.localPatch?.trim());
        const bakedLocalPatch = Boolean(unit.bakePatch && activeLocalPatch);

        let stateRelKey: string | null = null;
        let recordedState: PullManifestManagedStateEntry | null | undefined = undefined;
        const effectiveTrackManifestDir = manifestDir ?? passiveManifestCtx?.manifestDir ?? null;
        if (effectiveTrackManifestDir) {
          const destParentReal = yield* Effect.tryPromise({
            try: () =>
              fsp.realpath(nodePath.dirname(destDir)).catch(() => nodePath.dirname(destDir)),
            catch: (e) => new StoreError({ path: destDir, message: String(e) }),
          });
          const destCanonical = nodePath.join(destParentReal, nodePath.basename(destDir));
          const candRelKey = toPosixRelPath(
            nodePath.relative(effectiveTrackManifestDir, destCanonical),
          );
          if (isManifestMode) {
            stateRelKey = candRelKey;
            activeStateKeys.add(stateRelKey);
            recordedState = loadedManifestCtx?.manifest.state?.[stateRelKey] ?? null;
          } else if (passiveManifestCtx?.manifest.state?.[candRelKey]) {
            stateRelKey = candRelKey;
            recordedState = passiveManifestCtx.manifest.state[candRelKey]!;
          }
        }

        const plan = yield* planCleanPullDirectoryEffect({
          skill: liveSkill,
          qualifiedName,
          targetDir: destDir,
          tree,
          source: liveSrc,
          activeLocalPatch,
          bakedLocalPatch,
          viaRequires: unit.viaRequires,
          config,
          storePaths: store.paths,
          configuredExportDirs,
          force: isForce,
          check: isCheck,
          ...(recordedState !== undefined ? { recordedState } : {}),
        });
        plans.push({ plan, stateRelKey });
      }

      interface PlannedPruneEntry {
        readonly outcome: PrunedManagedPullDirectory;
        readonly action: "none" | "delete_state_only" | "trash_and_delete_state";
      }
      const plannedPrunes: PlannedPruneEntry[] = [];
      if (isManifestMode && manifestDir && boundaryRoot && !isSubsetFilterPull) {
        const activeDestCanonicals: string[] = [];
        for (const p of plans) {
          const activeTarget = p.plan.item.targetDir;
          const can = yield* Effect.tryPromise({
            try: () => canonicalizeTargetDirPath(activeTarget),
            catch: () => Promise.resolve(activeTarget),
          }).pipe(Effect.catch(() => Effect.succeed(activeTarget)));
          activeDestCanonicals.push(can);
        }
        const prevStateEntries = Object.entries(loadedManifestCtx?.manifest.state ?? {});
        for (const [relKey, prevEntry] of prevStateEntries) {
          if (activeStateKeys.has(relKey)) continue;
          const staleAbs = resolveSafeManifestRelativeDir(
            manifestDir,
            boundaryRoot,
            relKey,
            `state['${relKey}']`,
          );
          if (isPrune) {
            yield* assertNotReadonlyUpstreamPathEffect(config, staleAbs, "--prune");
          }
          const stalePlan = yield* Effect.tryPromise({
            try: async (): Promise<PlannedPruneEntry> => {
              assertTestModeSafeTargetPath(staleAbs, "pull-prune");
              const staleCan = await canonicalizeTargetDirPath(staleAbs);
              for (const actCan of activeDestCanonicals) {
                if (
                  staleCan === actCan ||
                  isStrictDescendantPath(staleCan, actCan) ||
                  isStrictDescendantPath(actCan, staleCan)
                ) {
                  throw new ConflictError({
                    kind: "nested_skill_overlap",
                    message: `Refusing to prune '${staleAbs}' because it overlaps active projected skill path '${actCan}'.`,
                  });
                }
              }
              const lst = await fsp.lstat(staleAbs).catch(() => null);
              if (!lst) {
                if (isPrune) {
                  return {
                    outcome: {
                      relPath: relKey,
                      targetDir: staleAbs,
                      skillName: prevEntry.skill,
                      status: "already_absent",
                    },
                    action: isDryRun ? "none" : "delete_state_only",
                  };
                }
                return {
                  outcome: {
                    relPath: relKey,
                    targetDir: staleAbs,
                    skillName: prevEntry.skill,
                    status: "stale_unpruned",
                  },
                  action: "none",
                };
              }
              if (lst.isSymbolicLink() || !lst.isDirectory()) {
                throw new ConflictError({
                  kind: "foreign_target",
                  message: `Refusing to prune non-directory or symlink '${staleAbs}'.`,
                });
              }
              if (!isPrune) {
                warnings.push(
                  `Managed directory '${relKey}' is no longer listed in '${manifestPath}'; pass '--prune' to retire it.`,
                );
                return {
                  outcome: {
                    relPath: relKey,
                    targetDir: staleAbs,
                    skillName: prevEntry.skill,
                    status: "stale_unpruned",
                  },
                  action: "none",
                };
              }

              const managedCopyMarker = await fsp
                .lstat(nodePath.join(staleAbs, ".ntn-managed-copy.json"))
                .then(() => true)
                .catch(() => false);
              if (managedCopyMarker) {
                throw new ConflictError({
                  kind: "foreign_target",
                  message: `Refusing to prune managed export copy '${staleAbs}'.`,
                });
              }

              const safety = await inspectAdoptTargetSafety(staleAbs, {
                storePaths: store.paths,
                configuredExportDirs,
              });
              if (!safety.safe || safety.isSymlink) {
                throw new ConflictError({
                  kind: "unsafe_adopt_target",
                  message: `Refusing to prune protected path '${staleAbs}': ${safety.reason ?? "unsafe target"}.`,
                });
              }

              if (!isForce && !isCheck) {
                const gitInfo = await inspectGitRepoFast(manifestDir);
                if (gitInfo) {
                  const realGitRoot = await fsp
                    .realpath(gitInfo.gitRoot)
                    .catch(() => gitInfo.gitRoot);
                  const staleReal = await fsp.realpath(staleAbs).catch(() => staleAbs);
                  const relInRepo = nodePath.relative(realGitRoot, staleReal);
                  if (relInRepo && !relInRepo.startsWith("..") && !nodePath.isAbsolute(relInRepo)) {
                    const statusRes = await runGitCmd(
                      ["status", "--porcelain", "--", relInRepo],
                      realGitRoot,
                      true,
                    );
                    if (statusRes.code !== 0) {
                      throw new UpstreamError({
                        message: `git status failed in '${realGitRoot}': ${statusRes.stderr.trim() || statusRes.stdout.trim()}`,
                      });
                    }
                    if (statusRes.stdout.trim().length > 0) {
                      throw new ConflictError({
                        kind: "dirty_worktree",
                        message: `Refusing to prune '${staleAbs}' with uncommitted Git changes. Commit, stash, or pass --force.`,
                        details: statusRes.stdout
                          .trim()
                          .split(/\r?\n/)
                          .map((l) => l.trim()),
                      });
                    }
                  }
                }
              }

              const existingScan = await scanLocalSkillDirectory(staleAbs);
              const diskFilesForHash = new Map<
                string,
                { readonly bytes: Uint8Array; readonly executable: boolean }
              >();
              for (const [oldRel, oldFile] of existingScan.files) {
                const st = await fsp.stat(nodePath.join(staleAbs, oldRel)).catch(() => null);
                const diskExec = st ? (st.mode & 0o111) !== 0 : oldFile.executable;
                diskFilesForHash.set(oldRel, { bytes: oldFile.bytes, executable: diskExec });
              }
              const diskTree16 = computeCleanTreeDigest16(diskFilesForHash);
              const hasBlockedOrDiverged =
                diskTree16 !== prevEntry.tree || existingScan.blockedFiles.length > 0;
              if (hasBlockedOrDiverged && !isForce) {
                if (isCheck) {
                  return {
                    outcome: {
                      relPath: relKey,
                      targetDir: staleAbs,
                      skillName: prevEntry.skill,
                      status: "diverged",
                    },
                    action: "none",
                  };
                }
                if (existingScan.blockedFiles.length > 0) {
                  throw new ConflictError({
                    kind: "sensitive_files",
                    message: `Refusing to prune '${staleAbs}' containing untracked sensitive local files (${existingScan.blockedFiles.map((b) => b.path).join(", ")}). Remove them or pass --force.`,
                  });
                }
                throw new ConflictError({
                  kind: "target_diverged",
                  message: `Refusing to prune diverged projected skill directory '${staleAbs}' (disk tree ${diskTree16} != recorded manifest tree ${prevEntry.tree}). Pass --force to move it to Trash.`,
                });
              }

              if (isDryRun) {
                return {
                  outcome: {
                    relPath: relKey,
                    targetDir: staleAbs,
                    skillName: prevEntry.skill,
                    status: "would_prune",
                  },
                  action: "none",
                };
              }
              return {
                outcome: {
                  relPath: relKey,
                  targetDir: staleAbs,
                  skillName: prevEntry.skill,
                  status: "pruned",
                },
                action: "trash_and_delete_state",
              };
            },
            catch: (e) =>
              e instanceof ConfigError ||
              e instanceof ConflictError ||
              e instanceof UpstreamError ||
              e instanceof StoreError
                ? e
                : new StoreError({ path: staleAbs, message: String(e) }),
          });
          plannedPrunes.push(stalePlan);
        }
      }

      const nextState: Record<string, PullManifestManagedStateEntry> = {
        ...(loadedManifestCtx?.manifest.state ?? passiveManifestCtx?.manifest.state ?? {}),
      };
      const canonicalBaseInto =
        hasInto && baseIntoAbs
          ? yield* Effect.tryPromise({
              try: () => canonicalizeTargetDirPath(baseIntoAbs),
              catch: () => Promise.resolve(baseIntoAbs),
            }).pipe(Effect.catch(() => Effect.succeed(baseIntoAbs)))
          : null;

      const buildManifestSnapshot = (): {
        readonly path: string;
        readonly obj: PullManifestFile;
        readonly prevBytes: Uint8Array | null;
      } | null => {
        if (isManifestMode && manifestPath) {
          const manifestIntoPosix = loadedManifestCtx
            ? toPosixRelPath(
                isSave && !isSubsetFilterPull && hasInto && manifestDir && canonicalBaseInto
                  ? nodePath.relative(manifestDir, canonicalBaseInto) || "."
                  : loadedManifestCtx.manifest.into,
              )
            : saveManifestTarget!.intoRelPosix;
          const nextDefaults: PullManifestDefaults = loadedManifestCtx?.manifest.defaults
            ? {
                withRequires:
                  isSave && options.includeRequires
                    ? true
                    : (loadedManifestCtx.manifest.defaults.withRequires ?? false),
                bakePatch:
                  isSave && options.explicitBakePatch
                    ? options.bakePatch !== false
                    : (loadedManifestCtx.manifest.defaults.bakePatch ?? true),
              }
            : {
                withRequires: defaultIncludeRequires,
                bakePatch: defaultBakePatch,
              };
          return {
            path: manifestPath,
            obj: {
              schemaVersion: 1,
              into: manifestIntoPosix,
              defaults: nextDefaults,
              skills: nextManifestSkills,
              state: nextState,
            },
            prevBytes: loadedManifestCtx?.rawBytes ?? null,
          };
        }
        if (passiveManifestCtx) {
          return {
            path: passiveManifestCtx.manifestPath,
            obj: {
              ...passiveManifestCtx.manifest,
              state: nextState,
            },
            prevBytes: passiveManifestCtx.rawBytes,
          };
        }
        return null;
      };

      const items: PullCleanSkillItemResult[] = [];
      let appliedAnyMutation = false;
      if (isDryRun) {
        for (let idx = 0; idx < plans.length; idx++) {
          const p = plans[idx]!;
          items.push(p.plan.item);
          if (p.stateRelKey) {
            nextState[p.stateRelKey] = {
              skill: p.plan.item.skillName,
              rev: p.plan.item.rev,
              tree: p.plan.item.tree,
              ...(p.plan.item.bakedLocalPatch ? { bakedPatch: true } : {}),
              ...(p.plan.item.viaRequires ? { viaRequires: true } : {}),
            };
          }
        }
      } else {
        const flushPartialStateOnFailure = Effect.sync(() => buildManifestSnapshot()).pipe(
          Effect.flatMap((snap) =>
            snap && appliedAnyMutation
              ? Effect.tryPromise({
                  try: () => writePullManifestIfChanged(snap.path, snap.obj, snap.prevBytes),
                  catch: () => undefined,
                }).pipe(Effect.catch(() => Effect.void))
              : Effect.void,
          ),
        );
        yield* Effect.gen(function* () {
          for (const p of plans) {
            const it = yield* applyPlannedCleanPullDirectoryEffect(p.plan);
            items.push(it);
            if (it.status === "updated") appliedAnyMutation = true;
            if (p.stateRelKey) {
              nextState[p.stateRelKey] = {
                skill: it.skillName,
                rev: it.rev,
                tree: it.tree,
                ...(it.bakedLocalPatch ? { bakedPatch: true } : {}),
                ...(it.viaRequires ? { viaRequires: true } : {}),
              };
            }
          }
          for (const pp of plannedPrunes) {
            if (pp.action === "trash_and_delete_state") {
              yield* Effect.tryPromise({
                try: () => moveToSystemTrash(pp.outcome.targetDir),
                catch: (e) => new StoreError({ path: pp.outcome.targetDir, message: String(e) }),
              });
              appliedAnyMutation = true;
              Reflect.deleteProperty(nextState, pp.outcome.relPath);
            } else if (pp.action === "delete_state_only") {
              appliedAnyMutation = true;
              Reflect.deleteProperty(nextState, pp.outcome.relPath);
            }
          }
        }).pipe(Effect.onError(() => flushPartialStateOnFailure));
      }
      const pruned: PrunedManagedPullDirectory[] = plannedPrunes.map((p) => p.outcome);

      let manifestUpdated = false;
      const finalSnap = buildManifestSnapshot();
      if (finalSnap && !isDryRun) {
        manifestUpdated = yield* Effect.tryPromise({
          try: () => writePullManifestIfChanged(finalSnap.path, finalSnap.obj, finalSnap.prevBytes),
          catch: (e) =>
            e instanceof ConflictError
              ? e
              : new StoreError({ path: finalSnap.path, message: String(e) }),
        });
      }

      const updatedCount = items.filter((i) => i.status === "updated").length;
      const upToDateCount = items.filter((i) => i.status === "up_to_date").length;
      const outdatedCount = items.filter((i) => i.status === "outdated").length;
      const missingCount = items.filter((i) => i.status === "missing").length;
      const divergedCount =
        items.filter((i) => i.status === "diverged").length +
        pruned.filter((p) => p.status === "diverged").length;
      const prunedCount = pruned.filter(
        (p) => p.status === "pruned" || p.status === "would_prune" || p.status === "already_absent",
      ).length;
      const staleManagedCount = pruned.filter(
        (p) =>
          p.status === "stale_unpruned" ||
          p.status === "would_prune" ||
          p.status === "diverged" ||
          (isCheck && p.status === "already_absent"),
      ).length;
      const hasCheckDrift =
        isCheck &&
        (outdatedCount > 0 || missingCount > 0 || divergedCount > 0 || staleManagedCount > 0);

      return {
        dryRun: isDryRun,
        check: isCheck,
        recommendedExitCode: hasCheckDrift ? 3 : 0,
        intoDir: baseIntoAbs,
        manifestPath:
          manifestPath ?? (manifestUpdated ? (passiveManifestCtx?.manifestPath ?? null) : null),
        manifestUpdated,
        includeRequires: defaultIncludeRequires,
        bakePatch: defaultBakePatch,
        totalSkills: items.length,
        updatedCount,
        upToDateCount,
        outdatedCount,
        missingCount,
        divergedCount,
        prunedCount,
        staleManagedCount,
        items,
        pruned,
        warnings,
      } satisfies PullCleanSkillsReport;
    });

    return isDryRun
      ? yield* runCore
      : yield* store.withExclusiveLock(
          `pull-${sha256Hex(lockAnchor).slice(0, 12)}`,
          runCore,
          60_000,
        );
  });
}
