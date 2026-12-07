import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fsp from "node:fs/promises";
import * as nodePath from "node:path";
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
import type {
  FileRecord,
  LibrarySnapshotState,
  MaterializedFile,
  SkillRecord,
  SourceRecord,
} from "../domain/models.ts";
import {
  applyAuthoritativeFrontmatter,
  computeSubtreeDigest,
  libShortHash,
  normalizeOverlayFiles,
  normalizeSkillSlug,
  normalizeUuid,
  parseSkillFrontmatter,
  sha256Hex,
} from "../domain/policy.ts";
import { prepareSkillMarkdownForNotionBody } from "../notion/markdown-blocks.ts";
import { NotionPort } from "../notion/notion-client.ts";
import {
  StorePort,
  moveToSystemTrash,
  removeInternalCachePath,
  resolveHomePath,
} from "../store/store.ts";
import { resolveOverlayBytes, syncCommand } from "../sync/sync-engine.ts";
import {
  type DiscoveredRepoSkill,
  UpstreamPort,
  parseGitHubRepo,
  shouldBypassProxyForUrl,
} from "../upstream/upstream.ts";
import {
  encodeSupportingFileEffect,
  findSkillOrFail,
  findSourceOrFail,
  loadSyncedLibrary,
  makeRevisionStamp,
  normalizeSourcePathKey,
} from "./edit-engine.ts";
import {
  type BlockedSkillFile,
  assertNoBlockedSkillFiles,
  classifySensitiveFile,
  scanLocalSkillDirectory,
} from "./skill-dir-scan.ts";

const MIGRATE_CONCURRENCY = 3;

function runGitCmd(
  args: ReadonlyArray<string>,
  cwd: string,
  bypassProxy = false,
): Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolve, reject) => {
    const proxyKeys = new Set([
      "HTTP_PROXY",
      "HTTPS_PROXY",
      "ALL_PROXY",
      "http_proxy",
      "https_proxy",
      "all_proxy",
    ]);
    const env: NodeJS.ProcessEnv = bypassProxy
      ? {
          ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !proxyKeys.has(k))),
          GIT_TERMINAL_PROMPT: "0",
        }
      : { ...process.env, GIT_TERMINAL_PROMPT: "0" };
    const child = spawn("git", ["-c", "gc.auto=0", ...args], {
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

function normalizeRepoIdentity(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  const gh = parseGitHubRepo(trimmed);
  if (gh) return `github.com/${gh.owner.toLowerCase()}/${gh.repo.toLowerCase()}`;
  if (/^file:\/\//i.test(trimmed)) {
    try {
      return `file:${nodePath.resolve(new URL(trimmed).pathname)}`;
    } catch {
      return trimmed.toLowerCase();
    }
  }
  if (trimmed.startsWith("/")) {
    return `file:${nodePath.resolve(trimmed)}`;
  }
  return trimmed
    .replace(/\.git$/i, "")
    .replace(/\/+$/, "")
    .toLowerCase();
}

function assertSafeSubpath(repoRoot: string, relSubpath: string): string {
  const resolvedRoot = nodePath.resolve(repoRoot);
  const cleanRel = normalizeSourcePathKey(relSubpath);
  if (!cleanRel || cleanRel === "." || cleanRel.startsWith("..")) {
    throw new ConfigError({
      path: relSubpath,
      message: `Unsafe or root-level repository subpath '${relSubpath}'; refusing directory-level operation.`,
    });
  }
  const resolvedFull = nodePath.resolve(resolvedRoot, cleanRel);
  if (!resolvedFull.startsWith(`${resolvedRoot}${nodePath.sep}`)) {
    throw new ConfigError({
      path: resolvedFull,
      message: `Path '${resolvedFull}' escapes repository root '${resolvedRoot}'.`,
    });
  }
  return resolvedFull;
}

function synthesizeCleanSkillTree(args: {
  readonly skill: SkillRecord;
  readonly source: SourceRecord | null;
  readonly bakePatch: boolean;
  readonly filesDs: string;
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
      notion.getSkillFiles({ filesDs: args.filesDs, skillId: args.skill.id }),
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
    const synthesizedMain = applyAuthoritativeFrontmatter(
      rawMain,
      args.skill.name,
      args.skill.description,
      undefined,
      args.bakePatch ? args.skill.localPatch : undefined,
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
): Promise<number> {
  let removedStale = 0;
  const st = await fsp.stat(destDir).catch(() => null);
  if (st?.isDirectory()) {
    const existingScan = await scanLocalSkillDirectory(destDir);
    for (const oldRel of existingScan.files.keys()) {
      if (!tree.has(oldRel)) {
        await moveToSystemTrash(nodePath.join(destDir, oldRel));
        removedStale++;
      }
    }
    const workMeta = nodePath.join(destDir, ".ntn-skill.json");
    if (
      await fsp
        .stat(workMeta)
        .then(() => true)
        .catch(() => false)
    ) {
      await moveToSystemTrash(workMeta);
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
}

export interface AttachSkillsBatchReport {
  readonly sourceId: string;
  readonly sourceName: string;
  readonly commitSha: string;
  readonly attached: ReadonlyArray<AttachSkillItemResult>;
}

export function attachSkillsBatchCommand(args: {
  readonly names?: ReadonlyArray<string>;
  readonly sourceQuery: string;
  readonly sourcePath?: string;
  readonly allMatching?: boolean;
  readonly clearPatches?: boolean;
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
    const upstream = yield* UpstreamPort;
    const requestedNames = (args.names ?? []).map((n) => n.trim()).filter(Boolean);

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

    const commitSha = yield* upstream.resolveHeadCommit(src.repoUrl, src.ref);
    const discovered: ReadonlyArray<DiscoveredRepoSkill> = args.sourcePath
      ? []
      : yield* upstream.scanRepoSkills({ repoUrl: src.repoUrl, commitSha });

    const discoveredByNameOrSlug = new Map<string, DiscoveredRepoSkill>();
    for (const d of discovered) {
      discoveredByNameOrSlug.set(d.name.toLowerCase(), d);
      const slug = normalizeSkillSlug(d.name);
      if (slug) discoveredByNameOrSlug.set(slug, d);
    }

    const targets: Array<{ readonly skill: SkillRecord; readonly resolvedPath: string }> = [];
    if (args.allMatching) {
      const unattached = Object.values(libState.skills)
        .filter((s) => s.enabled && !s.originSourceId)
        .sort((a, b) => a.name.localeCompare(b.name));
      for (const sk of unattached) {
        const match =
          discoveredByNameOrSlug.get(sk.name.toLowerCase()) ??
          discoveredByNameOrSlug.get(normalizeSkillSlug(sk.name));
        if (match) {
          targets.push({ skill: sk, resolvedPath: normalizeSourcePathKey(match.sourcePath) });
        }
      }
    }
    for (const nm of requestedNames) {
      const sk = yield* findSkillOrFail(libState, nm);
      if (targets.some((t) => t.skill.id === sk.id)) continue;
      if (args.sourcePath) {
        targets.push({ skill: sk, resolvedPath: normalizeSourcePathKey(args.sourcePath) });
      } else {
        const match =
          discoveredByNameOrSlug.get(sk.name.toLowerCase()) ??
          discoveredByNameOrSlug.get(normalizeSkillSlug(sk.name));
        if (!match) {
          return yield* Effect.fail(
            new NotFoundError({
              entity: "skill",
              target: sk.name,
              message: `Could not auto-discover '${sk.name}' in source '${src.name}'@${commitSha.slice(0, 12)}. Commit and push it to the Git repo first, or pass --path <subdir>.`,
            }),
          );
        }
        targets.push({ skill: sk, resolvedPath: normalizeSourcePathKey(match.sourcePath) });
      }
    }

    if (targets.length === 0) {
      return { sourceId: src.id, sourceName: src.name, commitSha, attached: [] };
    }

    const allArchivedFileIds: string[] = [];
    const attachedResults = yield* Effect.forEach(
      targets,
      ({ skill: sk, resolvedPath }) =>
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
            notion.getSkillFiles({ filesDs: binding.files_ds, skillId: sk.id }),
            notion.readSkillBody(sk.id),
          ]);

          const isCrossRepoRebind = Boolean(sk.originSourceId && sk.originSourceId !== src.id);
          let archivedCount = 0;
          let remainingOverrides = 0;
          for (const rf of liveFiles) {
            const upf = upByPath.get(rf.path);
            if (args.clearPatches) {
              yield* notion.archivePage({ libraryId, pageId: rf.id });
              allArchivedFileIds.push(rf.id);
              archivedCount++;
              continue;
            }
            if (rf.status === "delete") {
              if (!upf || isCrossRepoRebind) {
                yield* notion.archivePage({ libraryId, pageId: rf.id });
                allArchivedFileIds.push(rf.id);
                archivedCount++;
              } else {
                remainingOverrides++;
              }
              continue;
            }
            if (
              upf &&
              rf.sha256 &&
              rf.sha256 === sha256Hex(upf.bytes) &&
              rf.executable === upf.executable
            ) {
              yield* notion.archivePage({ libraryId, pageId: rf.id });
              allArchivedFileIds.push(rf.id);
              archivedCount++;
            } else {
              remainingOverrides++;
            }
          }

          const rawUpMain = new TextDecoder().decode(upstreamMain.bytes);
          const parsedUpMain = parseSkillFrontmatter(rawUpMain);
          const preparedUpMain =
            prepareSkillMarkdownForNotionBody(rawUpMain).cleanNotionMarkdown.trim();
          const mainMatchesUpstream =
            Boolean(args.clearPatches) || liveBody.rawMarkdown.trim() === preparedUpMain;
          const nextCustomMain = !mainMatchesUpstream;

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

          const descMatchesUp =
            parsedUpMain.description !== undefined &&
            parsedUpMain.description.trim() === sk.description.trim();
          const shouldClearCustomDesc =
            Boolean(args.clearPatches) || (Boolean(sk.customDescription) && descMatchesUp);
          const shouldClearLocalPatch = Boolean(args.clearPatches && sk.localPatch?.trim());

          yield* notion.updateSkillProps({
            libraryId,
            skillId: sk.id,
            originSourceId: src.id,
            sourcePath: resolvedPath,
            customMain: nextCustomMain,
            ...(shouldClearCustomDesc ? { customDescription: false } : {}),
            ...(shouldClearLocalPatch ? { localPatch: "" } : {}),
            previewHash: nextPreviewHash,
            revision: makeRevisionStamp(subDigest),
          });

          return {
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
          } satisfies AttachSkillItemResult;
        }),
      { concurrency: MIGRATE_CONCURRENCY },
    );

    if (commitSha !== src.pinnedCommit) {
      yield* notion.updateSourceProps({
        libraryId,
        sourceId: src.id,
        pinnedCommit: commitSha,
        lastCheckedIso: new Date().toISOString(),
      });
    }

    yield* syncCommand({
      libraryId,
      dedupeWindowMs: 0,
      readYourWrites: {
        sourceIds: [src.id],
        skillIds: attachedResults.map((r) => r.skillId),
        archivedFileIds: allArchivedFileIds,
      },
    });

    return {
      sourceId: src.id,
      sourceName: src.name,
      commitSha,
      attached: attachedResults,
    };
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

    const targetSkills: SkillRecord[] = [];
    for (const nm of requestedNames) {
      const sk = yield* findSkillOrFail(libState, nm);
      if (!targetSkills.some((t) => t.id === sk.id)) targetSkills.push(sk);
    }

    const runDetach = Effect.gen(function* () {
      if (!isDryRun && args.push && resolvedOldRepo) {
        yield* preflightFastForwardPullIfClean(resolvedOldRepo);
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
        });
        const supporting = [...tree.entries()].filter(([relPath]) => relPath !== "SKILL.md");
        const hadPatch = Boolean(bakePatch && sk.localPatch?.trim());
        const candidateRemoveDir =
          resolvedOldRepo && sk.sourcePath
            ? (() => {
                try {
                  return assertSafeSubpath(resolvedOldRepo, sk.sourcePath);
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

        const existingRemoteFiles = yield* notion.getSkillFiles({
          filesDs: binding.files_ds,
          skillId: sk.id,
        });
        const existingByPath = new Map<string, FileRecord>();
        for (const rf of existingRemoteFiles) {
          if (rf.status === "delete") {
            yield* notion.archivePage({ libraryId, pageId: rf.id });
            archivedFileIds.push(rf.id);
          } else {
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

        // Only AFTER Notion holds 100% of the native skill do we trash the old repo folder!
        let actualRemovedRepoDir: string | null = null;
        if (candidateRemoveDir && resolvedOldRepo) {
          const exists = yield* Effect.promise(() =>
            fsp
              .stat(candidateRemoveDir)
              .then((s) => s.isDirectory())
              .catch(() => false),
          );
          if (exists) {
            yield* Effect.tryPromise(() => moveToSystemTrash(candidateRemoveDir)).pipe(
              Effect.mapError(
                (e) => new StoreError({ path: candidateRemoveDir, message: String(e) }),
              ),
            );
            actualRemovedRepoDir = candidateRemoveDir;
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
      if (args.push && resolvedOldRepo && removedRelPaths.length > 0) {
        pushedOldRepoCommit = yield* commitAndPushPathsInRepo({
          repoDir: resolvedOldRepo,
          relPaths: removedRelPaths,
          message:
            args.commitMessage ??
            `chore(skills): detach ${itemsOut.map((i) => i.skillName).join(", ")} back to Notion`,
        });
        if (pushedOldRepoCommit) {
          for (const oldSrcId of affectedOldSourceIds) {
            const oldSrc = libState.sources[oldSrcId];
            if (oldSrc?.enabled) {
              yield* notion.updateSourceProps({
                libraryId,
                sourceId: oldSrcId,
                pinnedCommit: pushedOldRepoCommit,
                lastCheckedIso: new Date().toISOString(),
              });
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
          skillIds: targetSkills.map((s) => s.id),
          fileIds: touchedFileIds,
          archivedFileIds,
        },
      });

      return { dryRun: false, detached: itemsOut, pushedOldRepoCommit };
    });

    return isDryRun
      ? yield* runDetach
      : yield* store.withExclusiveLock(`push-${libraryId.slice(0, 8)}`, runDetach);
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
  readonly targetSourceId: string | null;
  readonly targetSourceName: string | null;
  readonly createdSource: boolean;
  readonly committedAndPushed: boolean;
  readonly commitSha: string | null;
  readonly reboundInNotion: boolean;
  readonly pushedOldRepoCommit: string | null;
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
  const trimmed = originUrl.trim();
  if (!/^file:\/\//i.test(trimmed) || !branch || branch === "HEAD") return null;
  try {
    const remotePath = nodePath.resolve(new URL(trimmed).pathname);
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
      if (/^file:\/\//i.test(originUrl) && info.branch && info.branch !== "HEAD") {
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

      const pullRes = await runGitCmd(pullArgs, repoDir, bypass);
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

      const pushRes = await runGitCmd(["push", "-q", "origin", "HEAD"], args.repoDir, bypass);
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

export function migrateSkillsCommand(args: {
  readonly names: ReadonlyArray<string>;
  readonly toRepoDir: string;
  readonly sourceQuery?: string;
  readonly subdir?: string;
  readonly fromRepoDir?: string;
  readonly push?: boolean;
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

    const requestedNames = args.names.map((n) => n.trim()).filter(Boolean);
    if (requestedNames.length === 0) {
      return yield* Effect.fail(
        new ConfigError({ message: "Specify at least one skill <name...> to migrate." }),
      );
    }

    const toRepoAbs = resolveHomePath(args.toRepoDir);
    const fromRepoAbs = args.fromRepoDir ? resolveHomePath(args.fromRepoDir) : null;
    const isDryRun = Boolean(args.dryRun);
    const bakePatch = args.bakePatch !== false;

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
          originUrl: info.originUrl,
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
      if (!matchedSource && !args.push && !isDryRun) {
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
        const isSameSource = Boolean(
          matchedSource && sk.originSourceId && sk.originSourceId === matchedSource.id,
        );
        const transition: MigrateTransitionKind = !sk.originSourceId
          ? "graduate"
          : isSameSource
            ? "roundtrip"
            : "cross_repo";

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

        const tree = yield* synthesizeCleanSkillTree({
          skill: sk,
          source: currentSrc,
          bakePatch,
          filesDs: binding.files_ds,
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

        const candidateOldRemoveDir =
          transition === "cross_repo" && fromRepoAbs && sk.sourcePath
            ? (() => {
                try {
                  return assertSafeSubpath(fromRepoAbs, sk.sourcePath);
                } catch {
                  return null;
                }
              })()
            : null;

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
          targetSourceId: matchedSource?.id ?? null,
          targetSourceName:
            matchedSource?.name ??
            args.sourceQuery?.trim() ??
            nodePath.basename(repoGitMeta.gitRoot),
          createdSource: !matchedSource && Boolean(args.push),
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
            removedOldRepoDir: args.push
              ? (p.candidateOldRemoveDir ?? p.candidateSameRepoOldDir)
              : null,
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
          yield* assertGitPathsCleanEffect(fromRepoAbs, oldRepoRelPaths);
          yield* preflightFastForwardPullIfClean(fromRepoAbs);
        }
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
          targetSourceId: matchedSource?.id ?? null,
          targetSourceName: matchedSource?.name ?? null,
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
            await moveToSystemTrash(b.backupDir).catch(() => undefined);
          }
          await removeInternalCachePath(relocStageRoot).catch(() => undefined);
        });
      }

      // Ensure target Source row exists in Notion (auto-register without creating duplicate skill rows!)
      let createdSource = false;
      let activeTargetSource = matchedSource;
      if (!activeTargetSource) {
        const newSourceName = args.sourceQuery?.trim() || nodePath.basename(repoGitMeta.gitRoot);
        activeTargetSource = yield* notion.createSourcePage({
          libraryId,
          sourcesDs: binding.sources_ds,
          name: newSourceName,
          repoUrl: repoGitMeta.originUrl,
          ref: repoGitMeta.branch,
          pinnedCommit: commitSha,
          policy: "track",
          enabled: true,
        });
        createdSource = true;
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

            const liveFiles = yield* notion.getSkillFiles({
              filesDs: binding.files_ds,
              skillId: p.skill.id,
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

      if (!createdSource && commitSha !== activeTargetSource.pinnedCommit) {
        yield* notion.updateSourceProps({
          libraryId,
          sourceId: activeTargetSource.id,
          pinnedCommit: commitSha,
          lastCheckedIso: new Date().toISOString(),
        });
      }

      // Step 4: ONLY AFTER Notion Origin points to target Source, remove old directories from --from-repo!
      const removedOldRelPaths: string[] = [];
      const affectedOldSourceIds = new Set<string>();

      if (fromRepoAbs) {
        for (const p of prepared) {
          if (!p.candidateOldRemoveDir) continue;
          const exists = yield* Effect.promise(() =>
            fsp
              .stat(p.candidateOldRemoveDir!)
              .then((s) => s.isDirectory())
              .catch(() => false),
          );
          if (exists) {
            yield* Effect.tryPromise(() => moveToSystemTrash(p.candidateOldRemoveDir!)).pipe(
              Effect.mapError(
                (e) => new StoreError({ path: p.candidateOldRemoveDir!, message: String(e) }),
              ),
            );
            removedOldDirBySkillId.set(p.skill.id, p.candidateOldRemoveDir);
            removedOldRelPaths.push(normalizeSourcePathKey(p.skill.sourcePath));
            if (p.skill.originSourceId) affectedOldSourceIds.add(p.skill.originSourceId);
          }
        }
      }

      let pushedOldRepoCommit: string | null = null;
      const touchedSourceIds: string[] = [activeTargetSource.id];
      if (fromRepoAbs && removedOldRelPaths.length > 0) {
        pushedOldRepoCommit = yield* commitAndPushPathsInRepo({
          repoDir: fromRepoAbs,
          relPaths: removedOldRelPaths,
          message: `chore(skills): migrate ${prepared.map((p) => p.skill.name).join(", ")} to ${activeTargetSource.name}`,
        });
        if (pushedOldRepoCommit) {
          for (const oldSrcId of affectedOldSourceIds) {
            const oldSrc = libState.sources[oldSrcId];
            if (oldSrc?.enabled && oldSrcId !== activeTargetSource.id) {
              yield* notion.updateSourceProps({
                libraryId,
                sourceId: oldSrcId,
                pinnedCommit: pushedOldRepoCommit,
                lastCheckedIso: new Date().toISOString(),
              });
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
          skillIds: prepared.map((p) => p.skill.id),
          archivedFileIds: allArchivedFileIds,
        },
      });

      return {
        dryRun: false,
        toRepoDir: repoGitMeta.gitRoot,
        targetSourceId: activeTargetSource.id,
        targetSourceName: activeTargetSource.name,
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
          store.withExclusiveLock(`push-${libraryId.slice(0, 8)}`, runMigrate, 120_000),
          120_000,
        );
  });
}
