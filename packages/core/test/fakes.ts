import { Effect, Layer } from "effect";
import {
  AuthError,
  ConflictError,
  type DiscoveredRepoSkill,
  type FileRecord,
  type LibraryBinding,
  type MaterializedFile,
  NotionApiError,
  NotionPort,
  type NotionService,
  PRODUCTION_LIBRARY_ID,
  type SkillRecord,
  type SourceRecord,
  StoreLiveLayer,
  StorePort,
  UpstreamError,
  UpstreamPort,
  computeOverlapWindowIso,
  computeSubtreeDigest,
  decodeSupportingFilePayload,
  isRepoSkillMarkdownPathAllowed,
  normalizeRootPrefixSpec,
  normalizeUuid,
  prepareSkillMarkdownForNotionBody,
  readStoredCredentials,
  selectCanonicalRepoSkills,
  sha256Hex,
} from "../src/core.public.ts";

function guardProd(libraryId: string): Effect.Effect<void, ConflictError> {
  if (
    process.env.NTN_SKILLS_TEST_ONLY === "1" &&
    normalizeUuid(libraryId) === PRODUCTION_LIBRARY_ID
  ) {
    return Effect.fail(
      new ConflictError({
        kind: "production_guard",
        message: `Blocked write to production library (${PRODUCTION_LIBRARY_ID}) while NTN_SKILLS_TEST_ONLY=1.`,
      }),
    );
  }
  return Effect.void;
}

export class FakeNotionBackend {
  public clockMs = Date.parse("2026-12-01T08:00:35.500Z");
  public requestCount = 0;
  public readonly readSkillBodyCalls: Array<{ skillPageId: string; skipPageMeta: boolean }> = [];
  public failAfterWriteOnce = false;
  public readonly bindings = new Map<string, LibraryBinding>();
  public readonly sources = new Map<string, SourceRecord>();
  public readonly skills = new Map<string, SkillRecord>();
  public readonly files = new Map<string, FileRecord>();
  public readonly skillBodies = new Map<
    string,
    {
      rawMarkdown: string;
      upstreamFilesMarkdown: string | null;
      upstreamPageId: string | null;
      lastEditedTime: string;
    }
  >();
  public readonly fileBodies = new Map<string, string>();
  private seq = 1;

  public minuteTruncatedIso(): string {
    const d = new Date(this.clockMs);
    d.setUTCSeconds(0, 0);
    return d.toISOString();
  }

  public nextId(prefix = "00000000-0000-4100-a000"): string {
    return `${prefix}-${(this.seq++).toString(16).padStart(12, "0")}`;
  }

  public seedLibrary(libraryId: string): LibraryBinding {
    const b: LibraryBinding = {
      skills_ds: this.nextId("00000000-0000-4101-b000"),
      sources_ds: this.nextId("00000000-0000-4102-b000"),
      files_ds: this.nextId("00000000-0000-4103-b000"),
    };
    this.bindings.set(normalizeUuid(libraryId), b);
    return b;
  }

  public toService(): NotionService {
    const self = this;
    return {
      discoverLibrary: (rootPageId) =>
        Effect.suspend(() => {
          self.requestCount++;
          const b = self.bindings.get(normalizeUuid(rootPageId));
          return b
            ? Effect.succeed(b)
            : Effect.fail(new NotionApiError({ message: `Unknown root ${rootPageId}` }));
        }),

      bootstrapLibrary: (rootPageId) =>
        Effect.gen(function* () {
          yield* guardProd(rootPageId);
          self.requestCount++;
          const id = normalizeUuid(rootPageId);
          const existing = self.bindings.get(id);
          if (existing) {
            return { binding: existing, createdTables: [] };
          }
          const created = self.seedLibrary(id);
          return { binding: created, createdTables: ["sources", "skills", "files"] };
        }),

      queryDelta: ({ watermarkIso }) =>
        Effect.sync(() => {
          self.requestCount += 3;
          const cutoffMs = watermarkIso ? Date.parse(computeOverlapWindowIso(watermarkIso)) : 0;
          const inWin = (iso: string) => Date.parse(iso) >= cutoffMs;
          return {
            sources: [...self.sources.values()].filter((s) => inWin(s.lastEditedTime)),
            skills: [...self.skills.values()].filter((s) => inWin(s.lastEditedTime)),
            files: [...self.files.values()].filter((f) => inWin(f.lastEditedTime)),
            serverNowMs: self.nowMs,
          };
        }),

      getSourceRecord: (sourcePageId) =>
        Effect.sync(() => {
          self.requestCount++;
          return self.sources.get(normalizeUuid(sourcePageId)) ?? null;
        }),

      getSkillRecord: (skillPageId) =>
        Effect.sync(() => {
          self.requestCount++;
          return self.skills.get(normalizeUuid(skillPageId)) ?? null;
        }),

      getFileRecord: (filePageId) =>
        Effect.sync(() => {
          self.requestCount++;
          return self.files.get(normalizeUuid(filePageId)) ?? null;
        }),

      getSkillFiles: ({ skillId }) =>
        Effect.sync(() => {
          self.requestCount++;
          const sid = normalizeUuid(skillId);
          return [...self.files.values()].filter((f) => f.skillId === sid);
        }),

      readSkillBody: (skillPageId, opts) =>
        Effect.sync(() => {
          self.requestCount++;
          self.readSkillBodyCalls.push({
            skillPageId: normalizeUuid(skillPageId),
            skipPageMeta: Boolean(opts?.skipPageMeta),
          });
          const b = self.skillBodies.get(normalizeUuid(skillPageId));
          return {
            rawMarkdown: b?.rawMarkdown ?? "",
            upstreamFilesPageId: b?.upstreamPageId ?? null,
            lastEditedTime: b?.lastEditedTime ?? self.minuteTruncatedIso(),
          };
        }),

      readFileBody: ({ filePageId }) =>
        Effect.sync(() => {
          self.requestCount++;
          return self.fileBodies.get(normalizeUuid(filePageId)) ?? "";
        }),

      upsertFilePage: (input) =>
        Effect.gen(function* () {
          yield* guardProd(input.libraryId);
          self.requestCount++;
          const sid = normalizeUuid(input.skillId);
          const id =
            (input.existingPageId ? normalizeUuid(input.existingPageId) : null) ??
            [...self.files.values()].find((f) => f.skillId === sid && f.path === input.path)?.id ??
            self.nextId();
          const prevRow = self.files.get(id);
          const ts = self.minuteTruncatedIso();
          self.files.set(id, {
            id,
            skillId: sid,
            path: input.path,
            status: input.status,
            externalUrl: input.externalUrl,
            sha256:
              input.sha256 ||
              (input.textContent !== null
                ? sha256Hex(decodeSupportingFilePayload(input.textContent))
                : ""),
            ...(input.baseSha256 ? { baseSha256: input.baseSha256 } : {}),
            executable: input.executable,
            attachmentUrls:
              (input.textContent !== null || input.status === "delete") && !input.externalUrl
                ? []
                : (prevRow?.attachmentUrls ?? []),
            lastEditedTime: ts,
          });
          if (input.textContent !== null) self.fileBodies.set(id, input.textContent);
          if (self.failAfterWriteOnce) {
            self.failAfterWriteOnce = false;
            return yield* Effect.fail(
              new NotionApiError({ message: "Simulated 503", status: 503, retryable: true }),
            );
          }
          return { pageId: id };
        }),

      archivePage: ({ libraryId, pageId }) =>
        Effect.gen(function* () {
          yield* guardProd(libraryId);
          self.requestCount++;
          const id = normalizeUuid(pageId);
          self.files.delete(id);
          self.fileBodies.delete(id);
          if (self.skills.has(id)) {
            self.skills.delete(id);
            self.skillBodies.delete(id);
          }
        }),

      writeSkillBody: ({ libraryId, skillId, markdownBody, preserveUpstreamChild }) =>
        Effect.gen(function* () {
          yield* guardProd(libraryId);
          self.requestCount++;
          const sid = normalizeUuid(skillId);
          const prev = self.skillBodies.get(sid);
          const prepared = prepareSkillMarkdownForNotionBody(markdownBody);
          const ts = self.minuteTruncatedIso();
          const upstreamPageId = preserveUpstreamChild ? (prev?.upstreamPageId ?? null) : null;
          self.skillBodies.set(sid, {
            rawMarkdown: prepared.cleanNotionMarkdown,
            upstreamFilesMarkdown: preserveUpstreamChild
              ? (prev?.upstreamFilesMarkdown ?? null)
              : null,
            upstreamPageId,
            lastEditedTime: ts,
          });
          const sk = self.skills.get(sid);
          if (sk) self.skills.set(sid, { ...sk, lastEditedTime: ts });
          if (self.failAfterWriteOnce) {
            self.failAfterWriteOnce = false;
            return yield* Effect.fail(
              new NotionApiError({ message: "Simulated 503", status: 503, retryable: true }),
            );
          }
          return { upstreamFilesPageId: upstreamPageId };
        }),

      updateSkillProps: (input) =>
        Effect.gen(function* () {
          yield* guardProd(input.libraryId);
          self.requestCount++;
          const sid = normalizeUuid(input.skillId);
          const prev = self.skills.get(sid);
          if (!prev)
            return yield* Effect.fail(
              new NotionApiError({ message: `Missing ${sid}`, status: 404 }),
            );
          self.skills.set(sid, {
            ...prev,
            ...(input.name !== undefined ? { name: input.name } : {}),
            ...(input.description !== undefined ? { description: input.description } : {}),
            ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
            ...(input.visibility !== undefined ? { visibility: input.visibility } : {}),
            ...(input.profiles !== undefined ? { profiles: [...input.profiles] } : {}),
            ...(input.scenes !== undefined ? { scenes: [...input.scenes] } : {}),
            ...(input.requiresIds !== undefined
              ? { requiresIds: input.requiresIds.map(normalizeUuid) }
              : {}),
            ...(input.originSourceId !== undefined
              ? {
                  originSourceId: input.originSourceId ? normalizeUuid(input.originSourceId) : null,
                }
              : {}),
            ...(input.sourcePath !== undefined ? { sourcePath: input.sourcePath } : {}),
            ...(input.customMain !== undefined ? { customMain: input.customMain } : {}),
            ...(input.customDescription !== undefined
              ? { customDescription: input.customDescription }
              : {}),
            ...(input.localPatch !== undefined ? { localPatch: input.localPatch } : {}),
            ...(input.revision !== undefined ? { revision: input.revision } : {}),
            ...(input.previewHash !== undefined ? { previewHash: input.previewHash } : {}),
            ...(input.status !== undefined ? { status: input.status } : {}),
            ...(input.status === "retired" ? { enabled: false } : {}),
            lastEditedTime: self.minuteTruncatedIso(),
          });
        }),

      createSkillPage: (input) =>
        Effect.gen(function* () {
          yield* guardProd(input.libraryId);
          self.requestCount++;
          const id = self.nextId();
          const ts = self.minuteTruncatedIso();
          const rec: SkillRecord = {
            id,
            name: input.name,
            description: input.description,
            enabled: input.enabled,
            status: input.status ?? "active",
            visibility: input.visibility,
            profiles: [...input.profiles],
            scenes: [...input.scenes],
            requiresIds: input.requiresIds.map(normalizeUuid),
            originSourceId: input.originSourceId ? normalizeUuid(input.originSourceId) : null,
            sourcePath: input.sourcePath,
            customMain: input.customMain,
            customDescription: input.customDescription ?? false,
            localPatch: input.localPatch ?? "",
            revision: input.revision,
            previewHash: input.previewHash,
            lastEditedTime: ts,
          };
          self.skills.set(id, rec);
          self.skillBodies.set(id, {
            rawMarkdown: prepareSkillMarkdownForNotionBody(input.markdownBody).cleanNotionMarkdown,
            upstreamFilesMarkdown: null,
            upstreamPageId: null,
            lastEditedTime: ts,
          });
          return rec;
        }),

      createSourcePage: (input) =>
        Effect.gen(function* () {
          yield* guardProd(input.libraryId);
          self.requestCount++;
          const id = self.nextId();
          const rec: SourceRecord = {
            id,
            name: input.name,
            repoUrl: input.repoUrl,
            ref: input.ref,
            rootPrefix: normalizeRootPrefixSpec(input.rootPrefix),
            pinnedCommit: input.pinnedCommit,
            policy: input.policy,
            enabled: input.enabled,
            lastChecked: null,
            lastEditedTime: self.minuteTruncatedIso(),
          };
          self.sources.set(id, rec);
          return rec;
        }),

      updateSourceProps: (input) =>
        Effect.gen(function* () {
          yield* guardProd(input.libraryId);
          self.requestCount++;
          const id = normalizeUuid(input.sourceId);
          const prev = self.sources.get(id);
          if (!prev)
            return yield* Effect.fail(
              new NotionApiError({ message: `Missing ${id}`, status: 404 }),
            );
          self.sources.set(id, {
            ...prev,
            ...(input.ref !== undefined ? { ref: input.ref } : {}),
            ...(input.rootPrefix !== undefined
              ? { rootPrefix: normalizeRootPrefixSpec(input.rootPrefix) }
              : {}),
            ...(input.pinnedCommit !== undefined ? { pinnedCommit: input.pinnedCommit } : {}),
            ...(input.lastCheckedIso !== undefined ? { lastChecked: input.lastCheckedIso } : {}),
            ...(input.policy !== undefined ? { policy: input.policy } : {}),
            ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
            lastEditedTime: self.minuteTruncatedIso(),
          });
        }),

      syncUpstreamFilesChildPage: ({ libraryId, skillId, markdown }) =>
        Effect.gen(function* () {
          yield* guardProd(libraryId);
          self.requestCount++;
          const sid = normalizeUuid(skillId);
          const prev = self.skillBodies.get(sid);
          const childId = prev?.upstreamPageId ?? self.nextId();
          self.skillBodies.set(sid, {
            rawMarkdown: prev?.rawMarkdown ?? "",
            upstreamFilesMarkdown: markdown,
            upstreamPageId: childId,
            lastEditedTime: prev?.lastEditedTime ?? self.minuteTruncatedIso(),
          });
          return childId;
        }),
    };
  }
}

export class FakeUpstreamBackend {
  public readonly commits = new Map<string, string>();
  public readonly trees = new Map<string, ReadonlyArray<MaterializedFile>>();
  public readonly assets = new Map<string, { bytes: Uint8Array; requireGithubAuth?: boolean }>();
  public fetchCount = 0;

  public setRepo(
    repoUrl: string,
    ref: string,
    commitSha: string,
    files: ReadonlyArray<MaterializedFile>,
  ): void {
    this.commits.set(`${repoUrl}@${ref}`, commitSha);
    this.trees.set(`${repoUrl}@${commitSha}`, files);
  }

  public toLayer(): Layer.Layer<UpstreamPort, never, StorePort> {
    const self = this;
    return Layer.effect(
      UpstreamPort,
      Effect.gen(function* () {
        const store = yield* StorePort;
        return UpstreamPort.of({
          resolveDefaultBranchAndCommit: (repoUrl) =>
            Effect.suspend(() => {
              const mainSha = self.commits.get(`${repoUrl}@main`);
              if (mainSha) return Effect.succeed({ ref: "main", commitSha: mainSha });
              const masterSha = self.commits.get(`${repoUrl}@master`);
              if (masterSha) return Effect.succeed({ ref: "master", commitSha: masterSha });
              const prefix = `${repoUrl}@`;
              for (const [k, sha] of self.commits.entries()) {
                if (!k.startsWith(prefix)) continue;
                const branch = k.slice(prefix.length);
                if (branch && !/^[0-9a-f]{40}$/i.test(branch)) {
                  return Effect.succeed({ ref: branch, commitSha: sha });
                }
              }
              return Effect.fail(
                new UpstreamError({
                  url: repoUrl,
                  message: `Cannot resolve default branch on ${repoUrl}: Could not read from remote repository`,
                }),
              );
            }),

          resolveHeadCommit: (repoUrl, ref) =>
            Effect.suspend(() => {
              const cleanRef = ref.trim() || "HEAD";
              if (/^[0-9a-f]{40}$/i.test(cleanRef)) return Effect.succeed(cleanRef.toLowerCase());
              const sha =
                self.commits.get(`${repoUrl}@${cleanRef}`) ??
                (cleanRef === "HEAD"
                  ? (self.commits.get(`${repoUrl}@main`) ?? self.commits.get(`${repoUrl}@master`))
                  : undefined);
              return sha
                ? Effect.succeed(sha)
                : Effect.fail(
                    new UpstreamError({
                      url: repoUrl,
                      message: `Unknown ref ${repoUrl}@${cleanRef}`,
                    }),
                  );
            }),

          fetchSubtree: ({ repoUrl, commitSha, sourcePath }) =>
            Effect.suspend(() => {
              self.fetchCount++;
              const all = self.trees.get(`${repoUrl}@${commitSha}`);
              if (!all) {
                return Effect.fail(
                  new UpstreamError({
                    url: repoUrl,
                    message: `Unknown tree ${repoUrl}@${commitSha}`,
                  }),
                );
              }
              const clean = sourcePath.replace(/^\.\/+|^\/+|\/+$/g, "");
              if (!clean || clean === ".") return Effect.succeed(all);
              const prefix = `${clean}/`;
              return Effect.succeed(
                all
                  .filter((f: MaterializedFile) => f.path.startsWith(prefix))
                  .map((f: MaterializedFile) => ({ ...f, path: f.path.slice(prefix.length) })),
              );
            }),

          scanRepoSkills: ({ repoUrl, commitSha, rootPrefix }) =>
            Effect.try({
              try: () => {
                const all = self.trees.get(`${repoUrl}@${commitSha}`) ?? [];
                const mdByPath = new Map<string, string>();
                for (const smd of all) {
                  if (isRepoSkillMarkdownPathAllowed(smd.path, rootPrefix)) {
                    mdByPath.set(smd.path, new TextDecoder().decode(smd.bytes));
                  }
                }
                return selectCanonicalRepoSkills({
                  repoUrl,
                  allFilePaths: all.map((f) => f.path),
                  skillMarkdownByPath: mdByPath,
                  ...(rootPrefix !== undefined ? { rootPrefix } : {}),
                });
              },
              catch: (err) => {
                if (err instanceof ConflictError) return err;
                const message = err instanceof Error ? err.message : String(err);
                return new UpstreamError({ url: repoUrl, message });
              },
            }),

          renderUpstreamFilesIndex: ({ commitSha, sourcePath, files }) =>
            `> Commit \`${commitSha.slice(0, 12)}\` · Subtree \`${computeSubtreeDigest(files)}\` · Path \`${sourcePath || "."}\`\n\n${files.map((f) => `- \`${f.path}\``).join("\n")}`,

          downloadExternalAsset: ({ url, expectedSha256 }) =>
            Effect.gen(function* () {
              const norm = expectedSha256?.trim().toLowerCase() ?? "";
              if (norm) {
                const cached = yield* store.getCachedAsset(norm);
                if (cached) return cached;
              }
              self.fetchCount++;
              const entry = self.assets.get(url);
              if (!entry)
                return yield* Effect.fail(new UpstreamError({ url, message: `Fake 404: ${url}` }));
              const storedCreds = yield* Effect.promise(() =>
                readStoredCredentials(store.paths.configPath),
              );
              if (
                entry.requireGithubAuth &&
                !storedCreds.githubToken &&
                !process.env.GITHUB_TOKEN
              ) {
                return yield* Effect.fail(
                  new AuthError({ provider: "github", message: `Missing GITHUB_TOKEN: ${url}` }),
                );
              }
              if (norm && sha256Hex(entry.bytes) !== norm) {
                return yield* Effect.fail(
                  new UpstreamError({ url, message: `SHA256 mismatch: ${url}` }),
                );
              }
              if (norm) yield* store.putCachedAsset(norm, entry.bytes);
              return entry.bytes;
            }),
        });
      }),
    );
  }
}

export function makeCoreFakeLayer(args: {
  readonly homeDir: string;
  readonly configPath: string;
  readonly fakeNotion: FakeNotionBackend;
  readonly fakeUpstream: FakeUpstreamBackend;
}): Layer.Layer<NotionPort | StorePort | UpstreamPort> {
  const storeLayer = StoreLiveLayer({ homeDir: args.homeDir, configPath: args.configPath });
  const notionLayer = Layer.succeed(NotionPort, args.fakeNotion.toService());
  const upstreamLayer = args.fakeUpstream.toLayer().pipe(Layer.provide(storeLayer));
  return Layer.mergeAll(storeLayer, notionLayer, upstreamLayer);
}
