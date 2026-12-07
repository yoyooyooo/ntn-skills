import { spawnSync } from "node:child_process";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as nodePath from "node:path";
import { Effect, Layer } from "effect";
import {
  type ConfigError,
  type ConflictError,
  NotionPort,
  PRODUCTION_LIBRARY_ID,
  type SkillRecord,
  StoreLiveLayer,
  TEST_LIBRARY_ID,
  UPSTREAM_FILES_PAGE_TITLE,
  UpstreamLiveLayer,
  addSourceCommand,
  applyAuthoritativeFrontmatter,
  applyLocalPatch,
  attachSkillCommand,
  attachSkillsBatchCommand,
  binaryBase64ToBlocks,
  classifySensitiveFile,
  computeOverlapWindowIso,
  createNewSkillCommand,
  createNewSkillsBatchCommand,
  decodeSupportingFilePayload,
  detachSkillCommand,
  detachSkillsBatchCommand,
  diffWorkdirCommand,
  doctorCommand,
  editOrPullSkillCommand,
  expandBundlesAndSkills,
  exportCommand,
  extractSkillPageContent,
  extractSupportingFileContent,
  findSkillsCommand,
  formatLoadedSkillBlock,
  initLibraryCommand,
  listSourcesCommand,
  loadExportSpecFile,
  loadSkillCommand,
  makeNotionServiceFromTransport,
  makeStoreService,
  markdownToBlocks,
  migrateSkillsCommand,
  moveToSystemTrash,
  parseSkillFrontmatter,
  publishExportTarget,
  pushOverwriteDirectoryCommand,
  pushWorkdirCommand,
  pushWorkdirsBatchCommand,
  removeInternalCachePath,
  removeSkillCommand,
  renderBlocksToMarkdown,
  repoGitCacheKey,
  resetOverlayCommand,
  resolveCanonicalSkillName,
  resolveConfiguredExports,
  resolveExportSelection,
  resolveStorePaths,
  scanLocalSkillDirectory,
  setSkillMetaCommand,
  setSourceMetaCommand,
  sha256Hex,
  shouldBypassProxyForUrl,
  statusCommand,
  syncCommand,
  syncSourceSkillsCommand,
  upstreamCheckOrApplyCommand,
} from "../src/core.public.ts";
import { FakeNotionBackend, FakeUpstreamBackend, makeCoreFakeLayer } from "./fakes.ts";
import { cleanupSandboxTrashBucket, getSandboxTrashBucketDir } from "./preload.ts";

export interface CoreTestSandbox {
  readonly tmpRoot: string;
  readonly homeDir: string;
  readonly configPath: string;
  readonly exportDir: string;
  readonly copyExportDir: string;
  readonly trashBucketDir: string;
  readonly fakeNotion: FakeNotionBackend;
  readonly fakeUpstream: FakeUpstreamBackend;
  readonly runWithFake: <A, E>(eff: Effect.Effect<A, E, any>) => Promise<A>;
  readonly seedFakeSkill: (args: {
    readonly name: string;
    readonly description: string;
    readonly visibility?: "always" | "discoverable" | "manual";
    readonly markdownBody: string;
    readonly enabled?: boolean;
    readonly scenes?: ReadonlyArray<string>;
    readonly originSourceId?: string | null;
    readonly sourcePath?: string;
    readonly customMain?: boolean;
  }) => SkillRecord;
  readonly mutateFakeSkill: (
    skillId: string,
    patch: {
      readonly markdownBody?: string;
      readonly revision?: string;
      readonly enabled?: boolean;
      readonly description?: string;
      readonly lastEditedTime?: string;
    },
  ) => void;
  readonly seedFakeFile: (args: {
    readonly skillId: string;
    readonly path: string;
    readonly status: "override" | "delete";
    readonly content: string;
    readonly executable?: boolean;
  }) => { readonly id: string };
  readonly seedFakeSource: (args: {
    readonly name: string;
    readonly repoUrl: string;
    readonly ref: string;
    readonly pinnedCommit: string;
    readonly policy: "track" | "pinned" | "manual";
  }) => { readonly id: string };
}

export async function withCoreSandbox<T>(fn: (sb: CoreTestSandbox) => Promise<T>): Promise<T> {
  const tmpRoot = await fsp.mkdtemp(nodePath.join(os.tmpdir(), "ntn-v2-test-"));
  const homeDir = nodePath.join(tmpRoot, "home");
  const configPath = nodePath.join(tmpRoot, "config", "config.json");
  const exportDir = nodePath.join(tmpRoot, "agents-skills");
  const copyExportDir = nodePath.join(tmpRoot, "box-workflows");
  const trashBucketDir = getSandboxTrashBucketDir(tmpRoot);
  const fakeNotion = new FakeNotionBackend();
  const fakeUpstream = new FakeUpstreamBackend();
  fakeNotion.seedLibrary(TEST_LIBRARY_ID);

  const runWithFake = <A, E>(eff: Effect.Effect<A, E, any>): Promise<A> => {
    const layer = makeCoreFakeLayer({
      homeDir,
      configPath,
      fakeNotion,
      fakeUpstream,
    });
    return Effect.runPromise(eff.pipe(Effect.provide(layer)));
  };

  const seedFakeSkill: CoreTestSandbox["seedFakeSkill"] = (args) => {
    const id = fakeNotion.nextId();
    const iso = fakeNotion.minuteTruncatedIso();
    const rec: SkillRecord = {
      id,
      name: args.name,
      description: args.description,
      enabled: args.enabled ?? true,
      visibility: args.visibility ?? "always",
      profiles: ["default"],
      scenes: [...(args.scenes ?? [])],
      requiresIds: [],
      originSourceId: args.originSourceId ?? null,
      sourcePath: args.sourcePath ?? "",
      customMain: args.customMain ?? false,
      revision: "rev-seed",
      previewHash: "",
      lastEditedTime: iso,
    };
    fakeNotion.skills.set(id, rec);
    fakeNotion.skillBodies.set(id, {
      rawMarkdown: args.markdownBody,
      upstreamFilesMarkdown: null,
      upstreamPageId: null,
      lastEditedTime: iso,
    });
    return rec;
  };

  const mutateFakeSkill: CoreTestSandbox["mutateFakeSkill"] = (skillId, patch) => {
    const cur = fakeNotion.skills.get(skillId)!;
    const iso = patch.lastEditedTime ?? new Date(Date.now() + 180_000).toISOString();
    fakeNotion.skills.set(skillId, {
      ...cur,
      ...(patch.revision !== undefined ? { revision: patch.revision } : {}),
      ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
      ...(patch.description !== undefined ? { description: patch.description } : {}),
      lastEditedTime: iso,
    });
    if (patch.markdownBody !== undefined) {
      const prevBody = fakeNotion.skillBodies.get(skillId);
      fakeNotion.skillBodies.set(skillId, {
        rawMarkdown: patch.markdownBody,
        upstreamFilesMarkdown: prevBody?.upstreamFilesMarkdown ?? null,
        upstreamPageId: prevBody?.upstreamPageId ?? null,
        lastEditedTime: iso,
      });
    }
  };

  const seedFakeFile: CoreTestSandbox["seedFakeFile"] = (args) => {
    const id = fakeNotion.nextId();
    const iso = fakeNotion.minuteTruncatedIso();
    const sha = sha256Hex(args.content);
    fakeNotion.files.set(id, {
      id,
      skillId: args.skillId,
      path: args.path,
      status: args.status,
      externalUrl: "",
      attachmentUrls: [],
      sha256: sha,
      executable: Boolean(args.executable),
      lastEditedTime: iso,
    });
    fakeNotion.fileBodies.set(id, args.content);
    return { id };
  };

  const seedFakeSource: CoreTestSandbox["seedFakeSource"] = (args) => {
    const id = fakeNotion.nextId();
    const iso = fakeNotion.minuteTruncatedIso();
    fakeNotion.sources.set(id, {
      id,
      name: args.name,
      repoUrl: args.repoUrl,
      ref: args.ref,
      pinnedCommit: args.pinnedCommit,
      policy: args.policy,
      enabled: true,
      lastChecked: null,
      lastEditedTime: iso,
    });
    return { id };
  };

  try {
    return await fn({
      tmpRoot,
      homeDir,
      configPath,
      exportDir,
      copyExportDir,
      trashBucketDir,
      fakeNotion,
      fakeUpstream,
      runWithFake,
      seedFakeSkill,
      mutateFakeSkill,
      seedFakeFile,
      seedFakeSource,
    });
  } finally {
    await removeInternalCachePath(tmpRoot).catch(() => undefined);
    await cleanupSandboxTrashBucket(tmpRoot);
  }
}
