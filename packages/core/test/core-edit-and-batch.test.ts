import { describe, expect, test } from "bun:test";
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
  attachSkillsBatchCommand,
  binaryBase64ToBlocks,
  classifySensitiveFile,
  computeOverlapWindowIso,
  createNewSkillCommand,
  createNewSkillsBatchCommand,
  decodeSupportingFilePayload,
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
  removeSkillsBatchCommand,
  renderBlocksToMarkdown,
  repoGitCacheKey,
  resetOverlayCommand,
  resolveCanonicalSkillName,
  resolveConfiguredExports,
  resolveExportSelection,
  resolveInheritedSourceVisibility,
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
  writeStoredCredentials,
} from "../src/core.public.ts";
import { withCoreSandbox } from "./test-harness.ts";

describe("ntn-skills core: edit/diff/push, overlays, sensitive scanner & batch commands", () => {
  test.concurrent(
    "3. upstream source, External URL SHA256 waterfall, edit/diff/push conflict & 503 readback recovery, preview drift warning, reset-overlay, detach",
    async () => {
      await withCoreSandbox(async (__sb) => {
        const {
          tmpRoot,
          homeDir,
          configPath,
          exportDir,
          copyExportDir,
          fakeNotion,
          fakeUpstream,
          runWithFake,
          seedFakeSkill,
          mutateFakeSkill,
          seedFakeFile,
          seedFakeSource,
        } = __sb;
        {
          await runWithFake(
            initLibraryCommand({ rootPageId: TEST_LIBRARY_ID, addDefaultExports: false }),
          );
          const repoUrl = "https://github.com/acme/demo-skills";
          const commit1 = "1111111111111111111111111111111111111111";
          const commit2 = "2222222222222222222222222222222222222222";

          fakeUpstream.setRepo(repoUrl, "main", commit1, [
            {
              path: "skills/web-tool/SKILL.md",
              bytes: new TextEncoder().encode(
                '---\nname: "web-tool"\ndescription: "Upstream web tool"\n---\n\n# Upstream v1\n',
              ),
              executable: false,
            },
            {
              path: "skills/web-tool/references/guide.md",
              bytes: new TextEncoder().encode("# Upstream Guide v1\n"),
              executable: false,
            },
            {
              path: "skills/web-tool/references/obsolete.md",
              bytes: new TextEncoder().encode("Obsolete file\n"),
              executable: false,
            },
          ]);

          const added = await runWithFake(
            addSourceCommand({ repoUrl, ref: "main", policy: "track" }),
          );
          expect(added.registeredSkills).toEqual(["web-tool"]);

          // Pull isolated workspace A and workspace B concurrently
          const workA = await runWithFake(editOrPullSkillCommand({ name: "web-tool" }));
          const workB = await runWithFake(
            editOrPullSkillCommand({ name: "web-tool", forceNewWorkdir: true }),
          );
          expect(workA.workdir).not.toBe(workB.workdir);

          // Modify guide.md and delete obsolete.md in workA; inject simulated 503 AFTER server persisted write to prove readback recovery!
          await fsp.writeFile(
            nodePath.join(workA.workdir, "references/guide.md"),
            "# Custom Guide Overlay\n",
            "utf8",
          );
          await fsp.unlink(nodePath.join(workA.workdir, "references/obsolete.md"));
          const diffA = await runWithFake(
            diffWorkdirCommand({ workdir: workA.workdir, remote: true }),
          );
          expect(diffA.remoteDrifted).toBe(false);
          expect(diffA.items.map((i) => `${i.path}:${i.plannedAction}`)).toEqual([
            "references/guide.md:upsert_file_override",
            "references/obsolete.md:upsert_file_delete_overlay",
          ]);

          fakeNotion.failAfterWriteOnce = true; // Simulate Notion returning 503 after saving the file page!
          const pushA = await runWithFake(pushWorkdirCommand({ workdir: workA.workdir }));
          expect(pushA.updatedFiles).toBe(2);
          expect(pushA.workdirCleaned).toBe(true);
          // Verify no duplicate file pages were created during 503 recovery!
          const skillFilesAfterPush = [...fakeNotion.files.values()].filter(
            (f) => f.skillId === workA.meta.skillId,
          );
          expect(skillFilesAfterPush.length).toBe(2);

          // Now try pushing stale workB without --force -> MUST fail with baseline_drift ConflictError and preserve workB!
          await fsp.writeFile(
            nodePath.join(workB.workdir, "SKILL.md"),
            "# Conflicting Edit\n",
            "utf8",
          );
          let caughtConflict: ConflictError | null = null;
          try {
            await runWithFake(pushWorkdirCommand({ workdir: workB.workdir }));
          } catch (err: any) {
            caughtConflict = err;
          }
          expect(caughtConflict).toBeTruthy();
          expect(
            await fsp
              .stat(workB.workdir)
              .then(() => true)
              .catch(() => false),
          ).toBe(true);

          // Simulate accidental human edit on Notion preview while Custom Main=false -> must emit explicit warning and block silent overwrite on upstream apply!
          const prevBody = fakeNotion.skillBodies.get(workA.meta.skillId)!;
          fakeNotion.clockMs += 120_000;
          fakeNotion.skillBodies.set(workA.meta.skillId, {
            ...prevBody,
            rawMarkdown: "# Accidental Unchecked Preview Edit",
            lastEditedTime: fakeNotion.minuteTruncatedIso(),
          });
          const skBefore = fakeNotion.skills.get(workA.meta.skillId)!;
          fakeNotion.skills.set(workA.meta.skillId, {
            ...skBefore,
            lastEditedTime: fakeNotion.minuteTruncatedIso(),
          });

          const syncWarnRes = await runWithFake(syncCommand({ dedupeWindowMs: 0 }));
          const driftWarning = syncWarnRes.warnings.find((w) => w.includes("未进入消费"));
          expect(driftWarning).toBeDefined();
          expect(driftWarning).toContain("reset-overlay");
          expect(driftWarning).toContain("ntn-skills edit");
          expect(driftWarning).toContain("Custom Main=true");
          expect(driftWarning).not.toContain("ntn-skills detach");

          // Advance upstream to commit2 and run `upstream apply` -> refuses overwriting drifted preview, updates pinnedCommit & Upstream Files child!
          fakeUpstream.setRepo(repoUrl, "main", commit2, [
            {
              path: "skills/web-tool/SKILL.md",
              bytes: new TextEncoder().encode(
                '---\nname: "web-tool"\ndescription: "Upstream web tool"\n---\n\n# Upstream v2\n',
              ),
              executable: false,
            },
            {
              path: "skills/web-tool/references/guide.md",
              bytes: new TextEncoder().encode("# Upstream Guide v2\n"),
              executable: false,
            },
          ]);
          const applyRes = await runWithFake(upstreamCheckOrApplyCommand({ apply: true }));
          expect(applyRes.sources[0]!.previewDriftWarnings.length).toBe(2);
          expect(
            applyRes.sources[0]!.previewDriftWarnings.some((w) => w.includes("Custom Main")),
          ).toBe(true);
          expect(
            applyRes.sources[0]!.previewDriftWarnings.some((w) =>
              w.includes("references/guide.md"),
            ),
          ).toBe(true);
          // And consumer STILL gets authoritative Upstream v2 (because Custom Main=false), with our guide.md overlay!
          const loadedV2 = await runWithFake(loadSkillCommand({ name: "web-tool" }));
          expect(loadedV2.skillMarkdown).toContain("# Upstream v2");
          expect(
            await fsp.readFile(nodePath.join(loadedV2.storeDir, "references/guide.md"), "utf8"),
          ).toContain("# Custom Guide Overlay");

          // External URL + SHA256 verification & GitHub private asset AuthError
          const assetBytes = new TextEncoder().encode("BINARY-PAYLOAD-123");
          const assetSha = sha256Hex(assetBytes);
          const assetUrl = "https://api.github.com/repos/acme/private/releases/assets/99";
          fakeUpstream.assets.set(assetUrl, { bytes: assetBytes, requireGithubAuth: true });

          const fileId = fakeNotion.nextId();
          fakeNotion.clockMs += 120_000;
          fakeNotion.files.set(fileId, {
            id: fileId,
            skillId: workA.meta.skillId,
            path: "assets/tool.bin",
            status: "override",
            externalUrl: assetUrl,
            sha256: assetSha,
            executable: true,
            attachmentUrls: [],
            lastEditedTime: fakeNotion.minuteTruncatedIso(),
          });
          await expect(
            runWithFake(loadSkillCommand({ name: "web-tool", refresh: true })),
          ).rejects.toThrow();

          await writeStoredCredentials({ configPath, githubToken: "ghs_test_token" });
          const loadedWithAsset = await runWithFake(
            loadSkillCommand({ name: "web-tool", refresh: true }),
          );
          expect(
            await fsp.readFile(nodePath.join(loadedWithAsset.storeDir, "assets/tool.bin"), "utf8"),
          ).toBe("BINARY-PAYLOAD-123");

          // Reset overlay -> reverts back to clean upstream guide.md
          await runWithFake(resetOverlayCommand({ name: "web-tool", path: "references/guide.md" }));
          const afterReset = await runWithFake(loadSkillCommand({ name: "web-tool" }));
          expect(
            await fsp.readFile(nodePath.join(afterReset.storeDir, "references/guide.md"), "utf8"),
          ).toContain("# Upstream Guide v2");

          // Detach -> converts upstream skill into pure native skill and archives Upstream Files child page!
          const detachedBatch = await runWithFake(
            detachSkillsBatchCommand({ names: ["web-tool"] }),
          );
          expect(detachedBatch.detached[0]?.skillName).toBe("web-tool");
          const postDetachSkill = fakeNotion.skills.get(workA.meta.skillId)!;
          expect(postDetachSkill.originSourceId).toBeNull();
          expect(fakeNotion.skillBodies.get(workA.meta.skillId)!.upstreamPageId).toBeNull();
        }
      });
    },
  );

  test.concurrent("5. rm retires skill and withdraws local export cleanly", async () => {
    await withCoreSandbox(async (__sb) => {
      const {
        tmpRoot,
        homeDir,
        configPath,
        exportDir,
        copyExportDir,
        fakeNotion,
        fakeUpstream,
        runWithFake,
        seedFakeSkill,
        mutateFakeSkill,
        seedFakeFile,
        seedFakeSource,
      } = __sb;
      {
        await runWithFake(
          initLibraryCommand({ rootPageId: TEST_LIBRARY_ID, addDefaultExports: false }),
        );
        const store = makeStoreService({ homeDir, configPath });
        const cfg = await Effect.runPromise(store.readConfig());
        await Effect.runPromise(
          store.writeConfig({
            ...cfg,
            exports: [
              { dir: exportDir, profiles: ["default"], default_only: true, mode: "symlink" },
            ],
          }),
        );

        const tmpSkill = nodePath.join(tmpRoot, "temp-rm-skill");
        await fsp.mkdir(tmpSkill, { recursive: true });
        await fsp.writeFile(
          nodePath.join(tmpSkill, "SKILL.md"),
          '---\nname: "ephemeral-skill"\ndescription: "Will be retired"\n---\n\n# Ephemeral\n',
          "utf8",
        );
        await runWithFake(createNewSkillCommand({ dir: tmpSkill, defaultContext: true }));
        expect(await fsp.readdir(exportDir)).toContain("ephemeral-skill");

        // Regression guard: `load --refresh` and duplicate `publishImmutablePackage` against an already-sealed `0555` store package MUST NOT throw EACCES on macOS APFS!
        const refreshed = await runWithFake(
          loadSkillCommand({ name: "ephemeral-skill", refresh: true }),
        );
        const dupDir = await Effect.runPromise(
          store.publishImmutablePackage({
            libraryId: TEST_LIBRARY_ID,
            skillId: refreshed.entry.skillId,
            effectiveRev: refreshed.entry.effectiveRev,
            files: [
              {
                path: "SKILL.md",
                bytes: new TextEncoder().encode(refreshed.skillMarkdown),
                executable: false,
              },
            ],
          }),
        );
        expect(dupDir).toBe(refreshed.storeDir);

        await runWithFake(removeSkillsBatchCommand({ names: ["ephemeral-skill"] }));
        expect(await fsp.readdir(exportDir)).not.toContain("ephemeral-skill");

        // Regression guard: recreating a same-name skill after `rm` (retired row still in libState.skills)
        // and running `setSkillMetaCommand` MUST update the newly created active skill, NOT the historical retired row!
        const recreated = await runWithFake(
          createNewSkillCommand({ dir: tmpSkill, defaultContext: false }),
        );
        expect(recreated.skillId).not.toBe(refreshed.entry.skillId);
        await runWithFake(
          setSkillMetaCommand({
            name: "ephemeral-skill",
            defaultContext: true,
            addScenes: ["ops", "ci"],
          }),
        );
        const activeAfterSet = await runWithFake(findSkillsCommand({ query: "ephemeral-skill" }));
        expect(activeAfterSet).toHaveLength(1);
        expect(activeAfterSet[0]?.skillId).toBe(recreated.skillId);
        expect(activeAfterSet[0]?.visibility).toBe("always");
        expect(activeAfterSet[0]?.scenes.sort()).toEqual(["ci", "ops"]);
        expect(await fsp.readdir(exportDir)).toContain("ephemeral-skill");
      }
    });
  });

  test.concurrent(
    "7. source add --root filters dist/snapshots, source set/sync discovers missing skills & repairs sourcePath, and workdir ignores runtime secrets",
    async () => {
      await withCoreSandbox(async (__sb) => {
        const {
          tmpRoot,
          homeDir,
          configPath,
          exportDir,
          copyExportDir,
          fakeNotion,
          fakeUpstream,
          runWithFake,
          seedFakeSkill,
          mutateFakeSkill,
          seedFakeFile,
          seedFakeSource,
        } = __sb;
        {
          await runWithFake(
            initLibraryCommand({ rootPageId: TEST_LIBRARY_ID, addDefaultExports: false }),
          );
          const repoUrl = "https://git.example.com/team/workos.git";
          const c1 = "aaaa111111111111111111111111111111111111";
          const c2 = "bbbb222222222222222222222222222222222222";
          const enc = (s: string) => new TextEncoder().encode(s);

          fakeUpstream.setRepo(repoUrl, "main", c1, [
            {
              path: "dist/workos-0.1.0/workos/SKILL.md",
              bytes: enc('---\nname: "workos"\ndescription: "OLD DIST"\n---\n# Old\n'),
              executable: false,
            },
            {
              path: "skill-snapshots/use-memory/SKILL.md",
              bytes: enc('---\nname: "use-memory"\ndescription: "SNAPSHOT"\n---\n# Snap\n'),
              executable: false,
            },
            {
              path: "skills/workos/SKILL.md",
              bytes: enc('---\nname: "workos"\ndescription: "Canonical WorkOS"\n---\n# WorkOS\n'),
              executable: false,
            },
          ]);

          const added = await runWithFake(
            addSourceCommand({
              repoUrl,
              name: "workos",
              ref: "main",
              policy: "manual",
              rootPrefix: "skills",
            }),
          );
          expect(added.registeredSkills).toEqual(["workos"]);

          // Update policy and ref via source set
          await runWithFake(
            setSourceMetaCommand({ sourceQuery: "workos", policy: "track", ref: "main" }),
          );

          // Add a new skill on upstream commit c2 and clear sourcePath on existing workos row to test repair + discover
          fakeUpstream.setRepo(repoUrl, "main", c2, [
            {
              path: "skills/workos/SKILL.md",
              bytes: enc(
                '---\nname: "workos"\ndescription: "Canonical WorkOS"\n---\n# WorkOS v2\n',
              ),
              executable: false,
            },
            {
              path: "skills/mainline-guard/SKILL.md",
              bytes: enc(
                '---\nname: "mainline-guard"\ndescription: "Guard mainline"\n---\n# Guard\n',
              ),
              executable: false,
            },
          ]);
          const prevWorkos = (await runWithFake(findSkillsCommand({ query: "workos" })))[0]!;
          await runWithFake(
            fakeNotion.toService().updateSkillProps({
              libraryId: TEST_LIBRARY_ID,
              skillId: prevWorkos.skillId,
              sourcePath: "",
            }),
          );

          const synced = await runWithFake(
            syncSourceSkillsCommand({
              sourceQuery: "workos",
              rootPrefix: "skills",
              updatePinned: true,
            }),
          );
          expect(synced.commitSha).toBe(c2);
          expect(synced.registeredSkills).toEqual(["mainline-guard"]);
          expect(synced.repairedSourcePaths).toEqual(["workos:skills/workos"]);

          // Ensure createNewSkillCommand ignores .cache / .state runtime dirs while fail-closing on .env secrets
          const secretSkillDir = nodePath.join(tmpRoot, "secret-guarded");
          await fsp.mkdir(nodePath.join(secretSkillDir, ".cache"), { recursive: true });
          await fsp.mkdir(nodePath.join(secretSkillDir, ".state"), { recursive: true });
          await fsp.writeFile(
            nodePath.join(secretSkillDir, "SKILL.md"),
            '---\nname: "secret-guarded"\ndescription: "No secrets"\n---\n# Clean\n',
            "utf8",
          );
          await fsp.writeFile(
            nodePath.join(secretSkillDir, ".cache/token.json"),
            '{"tok":"x"}',
            "utf8",
          );
          await fsp.writeFile(
            nodePath.join(secretSkillDir, ".state/sess.json"),
            '{"s":"y"}',
            "utf8",
          );
          await fsp.writeFile(
            nodePath.join(secretSkillDir, ".env"),
            "SECRET=TOP_SECRET_VALUE\n",
            "utf8",
          );
          let blockedErr: unknown = null;
          try {
            await runWithFake(createNewSkillCommand({ dir: secretSkillDir }));
          } catch (e) {
            blockedErr = e;
          }
          expect(blockedErr).not.toBeNull();
          expect(String(blockedErr)).toContain(".env");
          expect(String(blockedErr)).not.toContain("TOP_SECRET_VALUE");

          await fsp.unlink(nodePath.join(secretSkillDir, ".env"));
          const created = await runWithFake(createNewSkillCommand({ dir: secretSkillDir }));
          expect(created.uploadedFiles).toBe(0);
        }
      });
    },
  );

  test.concurrent(
    "9. full draft -> tune -> pull --clean -> attach graduation & upstream apply auto-reset of Custom Main + delete tombstones",
    async () => {
      await withCoreSandbox(async (__sb) => {
        const {
          tmpRoot,
          homeDir,
          configPath,
          exportDir,
          copyExportDir,
          fakeNotion,
          fakeUpstream,
          runWithFake,
          seedFakeSkill,
          mutateFakeSkill,
          seedFakeFile,
          seedFakeSource,
        } = __sb;
        {
          await runWithFake(
            initLibraryCommand({ rootPageId: TEST_LIBRARY_ID, addDefaultExports: false }),
          );
          const enc = (s: string) => new TextEncoder().encode(s);
          const myRepo = "https://github.com/acme/my-personal-skills";
          const c1 = "aaaa000000000000000000000000000000000001";
          const c2 = "bbbb000000000000000000000000000000000002";
          const c3 = "cccc000000000000000000000000000000000003";

          // Seed personal repo with one existing skill so source exists
          fakeUpstream.setRepo(myRepo, "main", c1, [
            {
              path: "skills/seed-sk/SKILL.md",
              bytes: enc('---\nname: "seed-sk"\ndescription: "Seed"\n---\n# Seed\n'),
              executable: false,
            },
          ]);
          await runWithFake(addSourceCommand({ repoUrl: myRepo, name: "my-skills" }));

          // 1) Create a pure Notion draft skill with old.sh
          const draftDir = nodePath.join(tmpRoot, "draft-flow");
          await fsp.mkdir(nodePath.join(draftDir, "scripts"), { recursive: true });
          await fsp.writeFile(
            nodePath.join(draftDir, "SKILL.md"),
            '---\nname: "flow-guard"\ndescription: "Draft flow"\n---\n\n# Flow v1\n',
            "utf8",
          );
          await fsp.writeFile(
            nodePath.join(draftDir, "scripts/old.sh"),
            "#!/bin/sh\necho old\n",
            "utf8",
          );
          const draftCreated = await runWithFake(
            createNewSkillCommand({ dir: draftDir, defaultContext: true, scenes: ["workflow"] }),
          );

          // 2) Tune in Notion: rename old.sh -> new.sh & refine SKILL.md
          const w1 = await runWithFake(editOrPullSkillCommand({ name: "flow-guard" }));
          await moveToSystemTrash(nodePath.join(w1.workdir, "scripts/old.sh"));
          await fsp.writeFile(
            nodePath.join(w1.workdir, "scripts/new.sh"),
            "#!/bin/sh\necho tuned\n",
            "utf8",
          );
          await fsp.chmod(nodePath.join(w1.workdir, "scripts/new.sh"), 0o755);
          await fsp.writeFile(
            nodePath.join(w1.workdir, "SKILL.md"),
            '---\nname: "flow-guard"\ndescription: "Draft flow"\n---\n\n# Flow Tuned\n',
            "utf8",
          );
          await runWithFake(pushWorkdirCommand({ workdir: w1.workdir }));

          // 3) Export clean tree into a simulated Git repo directory (pre-populated with a stale file to verify cleanup & no .ntn-skill.json)
          const gitSubdir = nodePath.join(tmpRoot, "git-checkout", "skills", "flow-guard");
          await fsp.mkdir(nodePath.join(gitSubdir, "scripts"), { recursive: true });
          await fsp.writeFile(nodePath.join(gitSubdir, "scripts/stale.sh"), "stale", "utf8");
          const cleanRes = await runWithFake(
            editOrPullSkillCommand({ name: "flow-guard", targetDir: gitSubdir, clean: true }),
          );
          expect(cleanRes.removedStaleFiles).toBe(1);
          expect(
            await fsp
              .stat(nodePath.join(gitSubdir, ".ntn-skill.json"))
              .then(() => true)
              .catch(() => false),
          ).toBe(false);
          expect(
            await fsp
              .stat(nodePath.join(gitSubdir, "scripts/stale.sh"))
              .then(() => true)
              .catch(() => false),
          ).toBe(false);

          // Commit clean tree into myRepo @ c2 and run `attach`!
          const committedMain = await fsp.readFile(nodePath.join(gitSubdir, "SKILL.md"));
          const committedScript = await fsp.readFile(nodePath.join(gitSubdir, "scripts/new.sh"));
          fakeUpstream.setRepo(myRepo, "main", c2, [
            {
              path: "skills/seed-sk/SKILL.md",
              bytes: enc('---\nname: "seed-sk"\ndescription: "Seed"\n---\n# Seed\n'),
              executable: false,
            },
            {
              path: "skills/flow-guard/SKILL.md",
              bytes: new Uint8Array(committedMain),
              executable: false,
            },
            {
              path: "skills/flow-guard/scripts/new.sh",
              bytes: new Uint8Array(committedScript),
              executable: true,
            },
          ]);

          const attachedBatch = await runWithFake(
            attachSkillsBatchCommand({ names: ["flow-guard"], sourceQuery: "my-skills" }),
          );
          const attached = attachedBatch.attached[0]!;
          expect(attached.skillId).toBe(draftCreated.skillId); // Preserved exact Skill ID!
          expect(attached.sourcePath).toBe("skills/flow-guard");
          expect(attached.archivedFiles).toBe(1);
          expect(attached.remainingOverrides).toBe(0);
          expect(attached.customMain).toBe(false);

          const afterAttach = (await runWithFake(findSkillsCommand({ query: "flow-guard" })))[0]!;
          expect(afterAttach.visibility).toBe("always");
          expect(afterAttach.scenes).toEqual(["workflow"]);
          expect(afterAttach.overlays).toHaveLength(0);

          // 4) Patch an upstream-backed skill via Overlay (Custom Main + delete scripts/new.sh + add scripts/v2.sh), then merge into Git c3 -> upstream apply auto-clears ALL!
          const w2 = await runWithFake(editOrPullSkillCommand({ name: "flow-guard" }));
          await moveToSystemTrash(nodePath.join(w2.workdir, "scripts/new.sh"));
          await fsp.writeFile(
            nodePath.join(w2.workdir, "scripts/v2.sh"),
            "#!/bin/sh\necho v2\n",
            "utf8",
          );
          await fsp.writeFile(
            nodePath.join(w2.workdir, "SKILL.md"),
            '---\nname: "flow-guard"\ndescription: "Draft flow"\n---\n\n# Flow V2 Overlay\n',
            "utf8",
          );
          await runWithFake(pushWorkdirCommand({ workdir: w2.workdir }));

          const patchedEntry = (await runWithFake(findSkillsCommand({ query: "flow-guard" })))[0]!;
          expect(patchedEntry.customMain).toBe(true);
          expect(patchedEntry.overlays).toHaveLength(2); // 1 delete + 1 override

          // Export patched tree cleanly and commit to Git c3
          await runWithFake(
            editOrPullSkillCommand({ name: "flow-guard", targetDir: gitSubdir, clean: true }),
          );
          fakeUpstream.setRepo(myRepo, "main", c3, [
            {
              path: "skills/seed-sk/SKILL.md",
              bytes: enc('---\nname: "seed-sk"\ndescription: "Seed"\n---\n# Seed\n'),
              executable: false,
            },
            {
              path: "skills/flow-guard/SKILL.md",
              bytes: new Uint8Array(await fsp.readFile(nodePath.join(gitSubdir, "SKILL.md"))),
              executable: false,
            },
            {
              path: "skills/flow-guard/scripts/v2.sh",
              bytes: new Uint8Array(await fsp.readFile(nodePath.join(gitSubdir, "scripts/v2.sh"))),
              executable: true,
            },
          ]);

          const applyC3 = await runWithFake(upstreamCheckOrApplyCommand({ apply: true }));
          expect(applyC3.applied).toBe(1);

          const convergedEntry = (
            await runWithFake(findSkillsCommand({ query: "flow-guard" }))
          )[0]!;
          expect(convergedEntry.customMain).toBe(false); // Auto-reset back to false!
          expect(convergedEntry.overlays).toHaveLength(0); // Both override & delete tombstone auto-archived!
        }
      });
    },
  );

  test.concurrent(
    "12. init defaults to prefetch=discoverable, source add supports --visibility/--scenes, and set supports multi-skill & --source batch updates",
    async () => {
      await withCoreSandbox(async (__sb) => {
        const {
          tmpRoot,
          homeDir,
          configPath,
          exportDir,
          copyExportDir,
          fakeNotion,
          fakeUpstream,
          runWithFake,
          seedFakeSkill,
          mutateFakeSkill,
          seedFakeFile,
          seedFakeSource,
        } = __sb;
        {
          const expDir = nodePath.join(tmpRoot, "batch-export");
          const initRes = await runWithFake(
            initLibraryCommand({
              rootPageId: TEST_LIBRARY_ID,
              exportDirs: [expDir],
            }),
          );
          expect(initRes.exports).toHaveLength(1);

          const repoUrl = "https://github.com/acme/my-skills-demo.git";
          const sha = "abababababababababababababababababababab";
          fakeUpstream.setRepo(repoUrl, "main", sha, [
            {
              path: "skills/s1/SKILL.md",
              bytes: new TextEncoder().encode(
                '---\nname: "s1"\ndescription: "Skill 1"\n---\n\n# S1\n',
              ),
              executable: false,
            },
            {
              path: "skills/s2/SKILL.md",
              bytes: new TextEncoder().encode(
                '---\nname: "s2"\ndescription: "Skill 2"\n---\n\n# S2\n',
              ),
              executable: false,
            },
            {
              path: "skills/r1/SKILL.md",
              bytes: new TextEncoder().encode(
                '---\nname: "r1"\ndescription: "Router 1"\n---\n\n# R1\n',
              ),
              executable: false,
            },
          ]);

          const added = await runWithFake(
            addSourceCommand({
              repoUrl,
              name: "my-skills-demo",
              visibility: "discoverable",
              scenes: ["ops"],
            }),
          );
          expect(added.registeredSkills.sort()).toEqual(["r1", "s1", "s2"]);

          // Because init defaulted to prefetch="discoverable", skill-catalog is immediately synthesized AND all 3 have ready store paths!
          const expEntries1 = await fsp.readdir(expDir);
          expect(expEntries1).toEqual(["skill-catalog"]);
          const opsRef = await fsp.readFile(
            nodePath.join(expDir, "skill-catalog/references/ops.md"),
            "utf8",
          );
          expect(opsRef).toContain(
            `Load a skill by reading \`${nodePath.join(homeDir, "by-name")}/<name>/SKILL.md\`.`,
          );
          expect(opsRef).not.toContain("Entry:");
          expect(opsRef).not.toContain("ntn-skills load");
          expect((await fsp.readdir(nodePath.join(homeDir, "by-name"))).sort()).toEqual([
            "r1",
            "s1",
            "s2",
          ]);

          // Batch promote s1 & r1 to always, mark r1 as router, and batch add scene 'automation' to entire source
          const batch1 = await runWithFake(
            setSkillMetaCommand({
              names: ["s1", "r1"],
              visibility: "always",
            }),
          );
          expect(batch1.updatedSkills).toEqual(["r1", "s1"]);

          const batchSrc = await runWithFake(
            setSkillMetaCommand({
              sourceQuery: "my-skills-demo",
              addScenes: ["automation"],
            }),
          );
          expect(batchSrc.updatedSkills).toEqual(["r1", "s1", "s2"]);

          const expEntries2 = (await fsp.readdir(expDir)).sort();
          expect(expEntries2).toEqual(["r1", "s1", "skill-catalog"]);
        }
      });
    },
  );

  test.concurrent(
    "13. in-place local incubation inside export dir (~/.agents/skills/<temp>) seamlessly adopts into Notion as always symlink or discoverable catalog entry",
    async () => {
      await withCoreSandbox(async (__sb) => {
        const {
          tmpRoot,
          homeDir,
          configPath,
          exportDir,
          copyExportDir,
          fakeNotion,
          fakeUpstream,
          runWithFake,
          seedFakeSkill,
          mutateFakeSkill,
          seedFakeFile,
          seedFakeSource,
        } = __sb;
        {
          const expDir = nodePath.join(tmpRoot, "incubate-export");
          await runWithFake(
            initLibraryCommand({
              rootPageId: TEST_LIBRARY_ID,
              exportDirs: [expDir],
            }),
          );

          const incAlwaysDir = nodePath.join(expDir, "local-proto-always");
          await fsp.mkdir(nodePath.join(incAlwaysDir, "scripts"), { recursive: true });
          await fsp.writeFile(
            nodePath.join(incAlwaysDir, "SKILL.md"),
            '---\nname: "local-proto-always"\ndescription: "Incubated locally then promoted to always"\n---\n\n# Local Proto Always\n',
          );
          await fsp.writeFile(
            nodePath.join(incAlwaysDir, "scripts/check.sh"),
            "#!/usr/bin/env bash\necho ok\n",
            { mode: 0o755 },
          );

          // Background sync during local incubation leaves the plain directory untouched AND surfaces it in localPending!
          const syncDuringInc = await runWithFake(syncCommand({ full: true, dedupeWindowMs: 0 }));
          expect((await fsp.lstat(incAlwaysDir)).isSymbolicLink()).toBe(false);
          expect(syncDuringInc.pulled).toEqual({ added: [], updated: [], removed: [] });
          expect(syncDuringInc.localPending.unmanagedLocalSkills.map((u) => u.name)).toEqual([
            "local-proto-always",
          ]);

          // Promote to Notion as `always` -> adopts in-place without ConflictError and turns into a managed symlink!
          const adoptedA = await runWithFake(
            createNewSkillCommand({
              dir: incAlwaysDir,
              visibility: "always",
              scenes: ["ops"],
            }),
          );
          expect(adoptedA.adoptedSourceDir).toBe(true);
          expect(adoptedA.uploadedFiles).toBe(1);
          expect((await fsp.lstat(incAlwaysDir)).isSymbolicLink()).toBe(true);
          expect(
            await fsp.readFile(nodePath.join(incAlwaysDir, "scripts/check.sh"), "utf8"),
          ).toContain("echo ok");

          // Case B: Incubate plain unmanaged skill folder inside expDir, then adopt as `discoverable` -> moves plain dir to Trash & enters skill-catalog!
          const incDiscDir = nodePath.join(expDir, "local-proto-disc");
          await fsp.mkdir(incDiscDir, { recursive: true });
          await fsp.writeFile(
            nodePath.join(incDiscDir, "SKILL.md"),
            '---\nname: "local-proto-disc"\ndescription: "Incubated locally then adopted as discoverable"\n---\n\n# Local Proto Discoverable\n',
          );
          const adoptedB = await runWithFake(
            createNewSkillCommand({
              dir: incDiscDir,
              visibility: "discoverable",
              scenes: ["coding"],
            }),
          );
          expect(adoptedB.adoptedSourceDir).toBe(true);
          expect(await fsp.lstat(incDiscDir).catch(() => null)).toBeNull();
          const codingCatalog = await fsp.readFile(
            nodePath.join(expDir, "skill-catalog/references/coding.md"),
            "utf8",
          );
          expect(codingCatalog).toContain("local-proto-disc");

          await fsp.mkdir(nodePath.dirname(configPath), { recursive: true });
          await fsp.writeFile(
            nodePath.join(nodePath.dirname(configPath), "credentials.env"),
            "NOTION_TOKEN=ntn_test_token\n",
            { mode: 0o600 },
          );
          // Open an edit workdir without pushing -> sync surfaces it in localPending.openWorkdirs; steady sync reports pulled=empty
          const openWork = await runWithFake(
            editOrPullSkillCommand({ name: "local-proto-always" }),
          );
          const syncWithOpenWork = await runWithFake(syncCommand({ dedupeWindowMs: 0 }));
          expect(syncWithOpenWork.pulled).toEqual({ added: [], updated: [], removed: [] });
          expect(syncWithOpenWork.localPending.unmanagedLocalSkills).toEqual([]);
          expect(syncWithOpenWork.localPending.openWorkdirs.map((w) => w.skillName)).toEqual([
            "local-proto-always",
          ]);
          await moveToSystemTrash(openWork.workdir);

          const doc = await runWithFake(doctorCommand({}));
          const expCheck = doc.checks.find((c) => c.name.startsWith("export:"));
          expect(expCheck?.status).toBe("pass");
        }
      });
    },
  );

  test.concurrent(
    "16. Legacy stale Files.SHA256 property does not trigger false remote drift when decoded remote bytes match baseline, while real remote edits still block push",
    async () => {
      await withCoreSandbox(async (__sb) => {
        const {
          tmpRoot,
          homeDir,
          configPath,
          exportDir,
          copyExportDir,
          fakeNotion,
          fakeUpstream,
          runWithFake,
          seedFakeSkill,
          mutateFakeSkill,
          seedFakeFile,
          seedFakeSource,
        } = __sb;
        {
          await runWithFake(
            initLibraryCommand({
              rootPageId: TEST_LIBRARY_ID,
              exportDirs: [exportDir],
            }),
          );

          const srcDir = nodePath.join(tmpRoot, "legacy-skill-src");
          await fsp.mkdir(nodePath.join(srcDir, "references"), { recursive: true });
          await fsp.writeFile(
            nodePath.join(srcDir, "SKILL.md"),
            [
              "---",
              "name: legacy-hash-skill",
              "description: Skill with legacy file sha256 property",
              "---",
              "",
              "# Legacy Skill",
              "",
            ].join("\n"),
          );
          await fsp.writeFile(
            nodePath.join(srcDir, "references", "checklist.md"),
            "# Checklist v1\n- item a\n",
          );

          await runWithFake(
            createNewSkillCommand({
              dir: srcDir,
              visibility: "always",
              adopt: false,
            }),
          );

          // Simulate a V1-migrated Files row where the Notion SHA256 text property holds a stale hash,
          // while the actual Notion page body blocks still decode to "# Checklist v1\n- item a\n".
          const fileRec = [...fakeNotion.files.values()].find(
            (f) => f.path === "references/checklist.md",
          );
          expect(fileRec).toBeDefined();
          if (!fileRec) throw new Error("Expected supporting file record");
          fakeNotion.files.set(fileRec.id, {
            ...fileRec,
            sha256: "832626ea00000000000000000000000000000000000000000000000000000000",
          });

          await runWithFake(syncCommand({ full: true }));
          const editRes = await runWithFake(editOrPullSkillCommand({ name: "legacy-hash-skill" }));
          await fsp.writeFile(
            nodePath.join(editRes.workdir, "references", "checklist.md"),
            "# Checklist v2\n- item a\n- item b\n",
          );

          // Remote diff verifies decoded remote bytes against baseline -> 0 false drift!
          const diffClean = await runWithFake(
            diffWorkdirCommand({ workdir: editRes.workdir, remote: true }),
          );
          expect(diffClean.remoteDrifted).toBe(false);

          // Push succeeds without --force and self-heals the Notion Files.SHA256 property!
          const pushRes = await runWithFake(pushWorkdirCommand({ workdir: editRes.workdir }));
          expect(pushRes.updatedFiles).toBe(1);
          expect(pushRes.workdirCleaned).toBe(true);
          const healedRec = fakeNotion.files.get(fileRec.id);
          expect(healedRec?.sha256).toBe(sha256Hex("# Checklist v2\n- item a\n- item b\n"));

          // Conversely, if someone genuinely edits the remote file body after baseline, push is blocked!
          const editRes2 = await runWithFake(editOrPullSkillCommand({ name: "legacy-hash-skill" }));
          await fsp.writeFile(
            nodePath.join(editRes2.workdir, "references", "checklist.md"),
            "# Checklist v3 (local)\n",
          );
          fakeNotion.fileBodies.set(fileRec.id, "```markdown\n# Concurrent remote change\n```");
          fakeNotion.files.set(fileRec.id, {
            ...(fakeNotion.files.get(fileRec.id) ?? fileRec),
            sha256: sha256Hex("# Concurrent remote change\n"),
          });

          const diffDrifted = await runWithFake(
            diffWorkdirCommand({ workdir: editRes2.workdir, remote: true }),
          );
          expect(diffDrifted.remoteDrifted).toBe(true);
          await expect(
            runWithFake(pushWorkdirCommand({ workdir: editRes2.workdir })),
          ).rejects.toThrow(/drifted since edit baseline/);
        }
      });
    },
  );

  test.concurrent(
    "18. disable-model-invocation frontmatter maps to manual visibility by default and overrides repo-wide --discoverable import",
    async () => {
      await withCoreSandbox(async (__sb) => {
        const {
          tmpRoot,
          homeDir,
          configPath,
          exportDir,
          copyExportDir,
          fakeNotion,
          fakeUpstream,
          runWithFake,
          seedFakeSkill,
          mutateFakeSkill,
          seedFakeFile,
          seedFakeSource,
        } = __sb;
        {
          expect(
            parseSkillFrontmatter(
              "---\nname: s-a\ndescription: desc\ndisable-model-invocation: true\n---\n# Body\n",
            ).disableModelInvocation,
          ).toBe(true);
          expect(
            parseSkillFrontmatter(
              "---\nname: s-b\ndescription: desc\ndisable-model-invocation: 'yes'\n---\n# Body\n",
            ).disableModelInvocation,
          ).toBe(true);
          expect(
            parseSkillFrontmatter(
              "---\nname: s-c\ndescription: desc\ndisable-model-invocation: false\nmetadata:\n  disable-model-invocation: true\n---\n# Body\n",
            ).disableModelInvocation,
          ).toBe(false);

          const prevUmask = process.umask(0o002);
          try {
            await runWithFake(
              initLibraryCommand({
                rootPageId: TEST_LIBRARY_ID,
                exportDirs: [exportDir],
              }),
            );
          } finally {
            process.umask(prevUmask);
          }
          if (process.platform !== "win32") {
            const cfgStat = await fsp.stat(configPath);
            expect(cfgStat.mode & 0o777).toBe(0o600);
          }

          // (a) createNewSkillCommand defaults to manual when disable-model-invocation: true, unless visibility is explicitly provided
          const manualNativeDir = nodePath.join(tmpRoot, "manual-native-skill");
          await fsp.mkdir(manualNativeDir, { recursive: true });
          await fsp.writeFile(
            nodePath.join(manualNativeDir, "SKILL.md"),
            [
              "---",
              'name: "manual-only-draft"',
              'description: "Explicitly invoked rehearsal skill"',
              "disable-model-invocation: true",
              "---",
              "",
              "# Manual Only Draft",
            ].join("\n"),
          );

          const createdManual = await runWithFake(
            createNewSkillCommand({
              dir: manualNativeDir,
              adopt: false,
            }),
          );
          expect(createdManual.visibility).toBe("manual");

          const manualLoaded = await runWithFake(loadSkillCommand({ name: "manual-only-draft" }));
          expect(manualLoaded.entry.visibility).toBe("manual");
          const roundtrippedMd = await fsp.readFile(
            nodePath.join(manualLoaded.storeDir, "SKILL.md"),
            "utf8",
          );
          expect(roundtrippedMd).toContain("disable-model-invocation: true");

          const explicitOverrideDir = nodePath.join(tmpRoot, "explicit-discoverable-skill");
          await fsp.mkdir(explicitOverrideDir, { recursive: true });
          await fsp.writeFile(
            nodePath.join(explicitOverrideDir, "SKILL.md"),
            [
              "---",
              'name: "explicit-override-draft"',
              'description: "Caller explicitly requested discoverable"',
              'disable-model-invocation: "true"',
              "---",
              "",
              "# Explicit Override",
            ].join("\n"),
          );

          const createdOverride = await runWithFake(
            createNewSkillCommand({
              dir: explicitOverrideDir,
              visibility: "discoverable",
              scenes: ["ops"],
              adopt: false,
            }),
          );
          expect(createdOverride.visibility).toBe("discoverable");

          // (b) addSourceCommand with visibility: "discoverable" keeps normal skills discoverable while forcing disable-model-invocation: true child skills to manual
          const mixedRepoUrl = "https://github.com/acme/mixed-invocation-skills.git";
          const mixedCommit = "1234567890abcdef1234567890abcdef12345678";
          fakeUpstream.setRepo(mixedRepoUrl, "main", mixedCommit, [
            {
              path: "skills/normal-ops/SKILL.md",
              bytes: new TextEncoder().encode(
                '---\nname: "normal-ops"\ndescription: "Auto-routed ops skill"\n---\n\n# Normal Ops\n',
              ),
              executable: false,
            },
            {
              path: "skills/blind-rehearsal/SKILL.md",
              bytes: new TextEncoder().encode(
                '---\nname: "blind-rehearsal"\ndescription: "Operator-triggered rehearsal"\ndisable-model-invocation: true\n---\n\n# Blind Rehearsal\n',
              ),
              executable: false,
            },
          ]);

          const addedMixed = await runWithFake(
            addSourceCommand({
              repoUrl: mixedRepoUrl,
              name: "mixed-invocation",
              visibility: "discoverable",
              scenes: ["ops"],
            }),
          );
          expect(addedMixed.registeredSkills.sort()).toEqual(["blind-rehearsal", "normal-ops"]);

          const foundDiscoverable = await runWithFake(
            findSkillsCommand({ visibility: "discoverable" }),
          );
          expect(foundDiscoverable.map((e) => e.name).sort()).toEqual([
            "explicit-override-draft",
            "normal-ops",
          ]);

          const foundManual = await runWithFake(findSkillsCommand({ visibility: "manual" }));
          expect(foundManual.map((e) => e.name).sort()).toEqual([
            "blind-rehearsal",
            "manual-only-draft",
          ]);

          const opsCatalogRef = await fsp.readFile(
            nodePath.join(exportDir, "skill-catalog/references/ops.md"),
            "utf8",
          );
          expect(opsCatalogRef).toContain("normal-ops");
          expect(opsCatalogRef).toContain("explicit-override-draft");
          expect(opsCatalogRef).not.toContain("blind-rehearsal");
          expect(opsCatalogRef).not.toContain("manual-only-draft");

          const loadedRehearsal = await runWithFake(loadSkillCommand({ name: "blind-rehearsal" }));
          expect(
            await fsp.readFile(nodePath.join(loadedRehearsal.storeDir, "SKILL.md"), "utf8"),
          ).toContain("disable-model-invocation: true");

          // (c) resolveInheritedSourceVisibility unit matrix
          expect(resolveInheritedSourceVisibility(undefined, [])).toBe("manual");
          expect(resolveInheritedSourceVisibility("discoverable", [{ visibility: "manual" }])).toBe(
            "discoverable",
          );
          expect(
            resolveInheritedSourceVisibility(undefined, [
              { visibility: "always" },
              { visibility: "always" },
            ]),
          ).toBe("always");
          expect(
            resolveInheritedSourceVisibility(undefined, [
              { visibility: "always" },
              { visibility: "discoverable" },
              { visibility: "manual" },
            ]),
          ).toBe("discoverable");
          expect(
            resolveInheritedSourceVisibility(undefined, [
              { visibility: "discoverable" },
              { visibility: "manual" },
            ]),
          ).toBe("manual");

          // (d) Add a second discoverable sibling via source sync (inheriting discoverable once non-manual > manual, or explicit visibility on source sync)
          const mixedCommitV2 = "2234567890abcdef1234567890abcdef12345678";
          fakeUpstream.setRepo(mixedRepoUrl, "main", mixedCommitV2, [
            {
              path: "skills/normal-ops/SKILL.md",
              bytes: new TextEncoder().encode(
                '---\nname: "normal-ops"\ndescription: "Auto-routed ops skill"\n---\n\n# Normal Ops\n',
              ),
              executable: false,
            },
            {
              path: "skills/normal-ops-two/SKILL.md",
              bytes: new TextEncoder().encode(
                '---\nname: "normal-ops-two"\ndescription: "Second auto-routed ops skill"\n---\n\n# Normal Ops Two\n',
              ),
              executable: false,
            },
            {
              path: "skills/blind-rehearsal/SKILL.md",
              bytes: new TextEncoder().encode(
                '---\nname: "blind-rehearsal"\ndescription: "Operator-triggered rehearsal"\ndisable-model-invocation: true\n---\n\n# Blind Rehearsal\n',
              ),
              executable: false,
            },
            {
              path: "skills/umbrella-entry/SKILL.md",
              bytes: new TextEncoder().encode(
                '---\nname: "umbrella-entry"\ndescription: "Slash entry promoted by user"\ndisable-model-invocation: true\n---\n\n# Umbrella Entry\n',
              ),
              executable: false,
            },
          ]);
          const syncedV2 = await runWithFake(
            syncSourceSkillsCommand({
              sourceQuery: "mixed-invocation",
              updatePinned: true,
              visibility: "discoverable",
            }),
          );
          expect(syncedV2.registeredSkills.sort()).toEqual(["normal-ops-two", "umbrella-entry"]);
          // `normal-ops-two` took explicit `discoverable`, while `umbrella-entry` stayed `manual` due to `disable-model-invocation: true`
          expect(
            (await runWithFake(findSkillsCommand({ query: "normal-ops-two" })))[0]?.visibility,
          ).toBe("discoverable");
          expect(
            (await runWithFake(findSkillsCommand({ query: "umbrella-entry" })))[0]?.visibility,
          ).toBe("manual");

          // User intentionally promotes `umbrella-entry` to `discoverable` in Notion (even though upstream keeps `disable-model-invocation: true`)
          await runWithFake(
            setSkillMetaCommand({
              name: "umbrella-entry",
              visibility: "discoverable",
              setScenes: ["ops"],
            }),
          );

          // (e) Upstream advances to v3 (`discoverable` majority: 3 discoverable vs 1 manual):
          //   - `normal-ops` newly adds `disable-model-invocation: true` -> transitions `discoverable -> manual`
          //   - `blind-rehearsal` removes `disable-model-invocation: true` -> transitions `manual -> discoverable`
          //   - `umbrella-entry` edits body while keeping `disable-model-invocation: true` -> preserves user's `discoverable` override!
          //   - `brand-new-auto` added without `disable-model-invocation` -> inherits `discoverable`!
          //   - `brand-new-manual` added with `disable-model-invocation: true` -> stays `manual`!
          const mixedCommitV3 = "3234567890abcdef1234567890abcdef12345678";
          fakeUpstream.setRepo(mixedRepoUrl, "main", mixedCommitV3, [
            {
              path: "skills/normal-ops/SKILL.md",
              bytes: new TextEncoder().encode(
                '---\nname: "normal-ops"\ndescription: "Now restricted to slash command"\ndisable-model-invocation: true\n---\n\n# Normal Ops Restricted\n',
              ),
              executable: false,
            },
            {
              path: "skills/normal-ops-two/SKILL.md",
              bytes: new TextEncoder().encode(
                '---\nname: "normal-ops-two"\ndescription: "Second auto-routed ops skill"\n---\n\n# Normal Ops Two\n',
              ),
              executable: false,
            },
            {
              path: "skills/blind-rehearsal/SKILL.md",
              bytes: new TextEncoder().encode(
                '---\nname: "blind-rehearsal"\ndescription: "Now opened for auto-invocation"\n---\n\n# Blind Rehearsal Opened\n',
              ),
              executable: false,
            },
            {
              path: "skills/umbrella-entry/SKILL.md",
              bytes: new TextEncoder().encode(
                '---\nname: "umbrella-entry"\ndescription: "Slash entry promoted by user"\ndisable-model-invocation: true\n---\n\n# Umbrella Entry v3 Updated Body\n',
              ),
              executable: false,
            },
            {
              path: "skills/brand-new-auto/SKILL.md",
              bytes: new TextEncoder().encode(
                '---\nname: "brand-new-auto"\ndescription: "Newly added auto skill"\n---\n\n# Brand New Auto\n',
              ),
              executable: false,
            },
            {
              path: "skills/brand-new-manual/SKILL.md",
              bytes: new TextEncoder().encode(
                '---\nname: "brand-new-manual"\ndescription: "Newly added slash-only skill"\ndisable-model-invocation: true\n---\n\n# Brand New Manual\n',
              ),
              executable: false,
            },
          ]);

          await runWithFake(
            upstreamCheckOrApplyCommand({
              sourceQuery: "mixed-invocation",
              apply: true,
            }),
          );

          const afterV3 = new Map(
            (await runWithFake(findSkillsCommand({ source: "mixed-invocation" }))).map((e) => [
              e.name,
              e.visibility,
            ]),
          );
          expect(afterV3.get("normal-ops")).toBe("manual");
          expect(afterV3.get("normal-ops-two")).toBe("discoverable");
          expect(afterV3.get("blind-rehearsal")).toBe("discoverable");
          expect(afterV3.get("umbrella-entry")).toBe("discoverable");
          expect(afterV3.get("brand-new-auto")).toBe("discoverable");
          expect(afterV3.get("brand-new-manual")).toBe("manual");
        }
      });
    },
  );

  test.concurrent(
    "26. upstream apply self-heals interrupted writeSkillBody-before-updateSkillProps partial state while still blocking genuine web preview drift",
    async () => {
      await withCoreSandbox(async (__sb) => {
        const {
          tmpRoot,
          homeDir,
          configPath,
          exportDir,
          copyExportDir,
          fakeNotion,
          fakeUpstream,
          runWithFake,
          seedFakeSkill,
          mutateFakeSkill,
          seedFakeFile,
          seedFakeSource,
        } = __sb;
        {
          await runWithFake(
            initLibraryCommand({
              rootPageId: TEST_LIBRARY_ID,
              exportDirs: [exportDir],
            }),
          );

          const repoUrl = "https://github.com/acme/partial-apply-skills";
          const commit1 = "b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1";
          const commit2 = "b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2";
          const skillA_v1 = "---\nname: heal-me\ndescription: Heal v1\n---\n\n# Heal v1\n";
          const skillA_v2 =
            "---\nname: heal-me\ndescription: Heal v2\n---\n\n# Heal v2\n\n- parent\n  - nested child\n";
          const skillB_v1 = "---\nname: drifted-me\ndescription: Drift v1\n---\n\n# Drift v1\n";
          const skillB_v2 = "---\nname: drifted-me\ndescription: Drift v2\n---\n\n# Drift v2\n";

          const enc = (t: string) => new TextEncoder().encode(t);
          fakeUpstream.setRepo(repoUrl, "main", commit1, [
            { path: "skills/heal-me/SKILL.md", bytes: enc(skillA_v1), executable: false },
            { path: "skills/drifted-me/SKILL.md", bytes: enc(skillB_v1), executable: false },
          ]);

          await runWithFake(addSourceCommand({ repoUrl, name: "PartialApplyRepo" }));
          await runWithFake(syncCommand({ dedupeWindowMs: 0, nowMs: fakeNotion.clockMs }));

          const healId = [...fakeNotion.skills.values()].find((s) => s.name === "heal-me")!.id;
          const driftId = [...fakeNotion.skills.values()].find((s) => s.name === "drifted-me")!.id;

          // Advance upstream to commit2
          fakeUpstream.setRepo(repoUrl, "main", commit2, [
            { path: "skills/heal-me/SKILL.md", bytes: enc(skillA_v2), executable: false },
            { path: "skills/drifted-me/SKILL.md", bytes: enc(skillB_v2), executable: false },
          ]);

          // Simulate interrupted first upstream apply on `heal-me`:
          // body blocks were already written as commit2's rendered Notion markdown,
          // while `Preview Hash` & `Revision` properties were NOT yet updated!
          fakeNotion.clockMs += 120_000;
          const renderedTargetA = await renderBlocksToMarkdown(
            markdownToBlocks("# Heal v2\n\n- parent\n  - nested child"),
            async () => [],
          );
          fakeNotion.skillBodies.set(healId, {
            ...fakeNotion.skillBodies.get(healId)!,
            rawMarkdown: renderedTargetA,
            lastEditedTime: fakeNotion.minuteTruncatedIso(),
          });
          // Meanwhile `drifted-me` has a genuine human web edit that does NOT match commit2!
          fakeNotion.skillBodies.set(driftId, {
            ...fakeNotion.skillBodies.get(driftId)!,
            rawMarkdown: "# Genuine Human Web Edit",
            lastEditedTime: fakeNotion.minuteTruncatedIso(),
          });

          const applyRes = await runWithFake(
            upstreamCheckOrApplyCommand({ apply: true, sourceQuery: "PartialApplyRepo" }),
          );
          const repoRes = applyRes.sources.find((r) => r.sourceName === "PartialApplyRepo")!;
          // `heal-me` self-healed cleanly with matching previewHash & updated description, 0 drift warning!
          expect(repoRes.previewDriftWarnings.some((w) => w.includes("heal-me"))).toBe(false);
          expect(fakeNotion.skills.get(healId)!.previewHash).toBe(sha256Hex(renderedTargetA));
          expect(fakeNotion.skills.get(healId)!.description).toBe("Heal v2");

          // `drifted-me` still blocked silent overwrite and emitted a previewDriftWarning!
          expect(repoRes.previewDriftWarnings.some((w) => w.includes("drifted-me"))).toBe(true);
          expect(fakeNotion.skillBodies.get(driftId)!.rawMarkdown).toBe("# Genuine Human Web Edit");
        }
      });
    },
  );

  test.concurrent(
    "27. createNewSkillCommand preserves nested YAML metadata & HTML comments roundtrip, honors explicit adopt=false (--no-adopt), and reports export-root placement",
    async () => {
      await withCoreSandbox(async (__sb) => {
        const {
          tmpRoot,
          homeDir,
          configPath,
          exportDir,
          copyExportDir,
          fakeNotion,
          fakeUpstream,
          runWithFake,
          seedFakeSkill,
          mutateFakeSkill,
          seedFakeFile,
          seedFakeSource,
        } = __sb;
        {
          await runWithFake(
            initLibraryCommand({
              rootPageId: TEST_LIBRARY_ID,
              exportDirs: [exportDir],
            }),
          );

          const rexSkillMd = [
            "---",
            "name: rex-test",
            "description: Use the rex CLI to manage Rex sessions, open tabs, arrange panes, run commands, inspect terminal output, and control connected Rex apps.",
            "metadata:",
            '  rex-stub: "2"',
            "---",
            '<!-- Installed by "rex skill setup". Remove it with "rex skill remove". -->',
            "",
            "Run `rex __internal skill --feature-session-naming=false` and follow the guide it prints. The guide comes from",
            "the installed Rex CLI, so it describes the commands available in that version.",
            "",
            "If the command fails, the installed Rex version predates the guide. Start with",
            "`rex whoami --json`, then use `rex --help` and `rex COMMAND --help`.",
            "",
          ].join("\n");

          // 1) Pure Notion block roundtrip preserves nested YAML metadata and HTML comment verbatim
          const parsedRex = parseSkillFrontmatter(rexSkillMd);
          expect(parsedRex.extraLines).toEqual(["metadata:", '  rex-stub: "2"']);
          const blocks = markdownToBlocks(
            `---\n${parsedRex.extraLines.join("\n")}\n---\n\n${parsedRex.body.trim()}`,
          );
          const renderedFromNotion = await renderBlocksToMarkdown(blocks, async () => []);
          const materializedRex = applyAuthoritativeFrontmatter(
            renderedFromNotion,
            parsedRex.name!,
            parsedRex.description!,
          );
          expect(materializedRex).toContain('metadata:\n  rex-stub: "2"');
          expect(materializedRex).toContain(
            '<!-- Installed by "rex skill setup". Remove it with "rex skill remove". -->',
          );
          expect(materializedRex).toContain(
            "`rex __internal skill --feature-session-naming=false`",
          );
          expect(materializedRex).toContain("`rex whoami --json`");

          // 2) Export-root adopt with visibility=always replaces with managed symlink and sets exportedAtSourcePath=true
          const rexDir = nodePath.join(exportDir, "rex-test");
          await fsp.mkdir(rexDir, { recursive: true });
          await fsp.writeFile(nodePath.join(rexDir, "SKILL.md"), rexSkillMd, "utf8");
          const createdAlways = await runWithFake(
            createNewSkillCommand({
              dir: rexDir,
              visibility: "always",
              scenes: ["ops", "coding"],
            }),
          );
          expect(createdAlways.adoptedSourceDir).toBe(true);
          expect(createdAlways.adoptedFromExportRoot).toBe(true);
          expect(createdAlways.exportedAtSourcePath).toBe(true);
          expect((await fsp.lstat(rexDir)).isSymbolicLink()).toBe(true);
          const exportedContent = await fsp.readFile(nodePath.join(rexDir, "SKILL.md"), "utf8");
          expect(exportedContent).toContain('metadata:\n  rex-stub: "2"');
          expect(exportedContent).toContain(
            '<!-- Installed by "rex skill setup". Remove it with "rex skill remove". -->',
          );

          // 3) Export-root adopt with default visibility (discoverable) reports exportedAtSourcePath=false
          const discDir = nodePath.join(exportDir, "local-disc-default");
          await fsp.mkdir(discDir, { recursive: true });
          await fsp.writeFile(
            nodePath.join(discDir, "SKILL.md"),
            "---\nname: local-disc-default\ndescription: Default discoverable inside export root\n---\n\n# Body\n",
            "utf8",
          );
          const createdDisc = await runWithFake(createNewSkillCommand({ dir: discDir }));
          expect(createdDisc.visibility).toBe("discoverable");
          expect(createdDisc.adoptedSourceDir).toBe(true);
          expect(createdDisc.adoptedFromExportRoot).toBe(true);
          expect(createdDisc.exportedAtSourcePath).toBe(false);
          expect(await fsp.lstat(discDir).catch(() => null)).toBeNull();

          // 4) Explicit adopt=false (--no-adopt) inside export root keeps the local source directory untouched
          const keepDir = nodePath.join(exportDir, "local-no-adopt");
          await fsp.mkdir(keepDir, { recursive: true });
          await fsp.writeFile(
            nodePath.join(keepDir, "SKILL.md"),
            "---\nname: local-no-adopt\ndescription: Kept local with --no-adopt\n---\n\n# Keep\n",
            "utf8",
          );
          const createdNoAdopt = await runWithFake(
            createNewSkillCommand({
              dir: keepDir,
              visibility: "discoverable",
              adopt: false,
            }),
          );
          expect(createdNoAdopt.adoptedSourceDir).toBe(false);
          expect(createdNoAdopt.adoptedFromExportRoot).toBe(false);
          expect(createdNoAdopt.exportedAtSourcePath).toBe(false);
          expect((await fsp.lstat(keepDir)).isDirectory()).toBe(true);
          expect((await fsp.lstat(keepDir)).isSymbolicLink()).toBe(false);
        }
      });
    },
  );

  test.concurrent(
    "30. sensitive file scanner + batch new (<dir1> <dir2>, --pending, --exclude, --include-symlinks, --dry-run, adopt-before-sync order, per-item fault isolation)",
    async () => {
      await withCoreSandbox(async (__sb) => {
        const {
          tmpRoot,
          homeDir,
          configPath,
          exportDir,
          copyExportDir,
          fakeNotion,
          fakeUpstream,
          runWithFake,
          seedFakeSkill,
          mutateFakeSkill,
          seedFakeFile,
          seedFakeSource,
        } = __sb;
        {
          await runWithFake(
            initLibraryCommand({
              rootPageId: TEST_LIBRARY_ID,
              exportDirs: [exportDir],
            }),
          );
          fakeNotion.clockMs = Date.now();
          seedFakeSkill({
            name: "already-in-notion",
            description: "Existing remote skill",
            visibility: "discoverable",
            markdownBody: "# Remote\n",
          });
          await runWithFake(syncCommand({ full: true, dedupeWindowMs: 0 }));

          // A) Unit-verify sensitive file classification & symlink escape detection
          expect(classifySensitiveFile(".env")).not.toBeNull();
          expect(classifySensitiveFile("sub/.env.local")).not.toBeNull();
          expect(classifySensitiveFile(".env.production")).not.toBeNull();
          expect(classifySensitiveFile(".env.example")).toBeNull();
          expect(classifySensitiveFile(".env.sample")).toBeNull();
          expect(classifySensitiveFile(".env.template")).toBeNull();
          expect(classifySensitiveFile(".env.dist")).toBeNull();
          expect(classifySensitiveFile("certs/private.key")).not.toBeNull();
          expect(classifySensitiveFile("tls.pem")).not.toBeNull();
          expect(classifySensitiveFile("keys/id_rsa")).not.toBeNull();
          expect(classifySensitiveFile("keys/id_ed25519")).not.toBeNull();
          expect(classifySensitiveFile("keys/id_rsa.pub")).toBeNull();
          expect(classifySensitiveFile("google_credentials.json")).not.toBeNull();
          expect(classifySensitiveFile("app_secret.json")).not.toBeNull();
          expect(classifySensitiveFile("token.json")).not.toBeNull();
          expect(classifySensitiveFile("secrets.yaml")).not.toBeNull();
          expect(classifySensitiveFile(".netrc")).not.toBeNull();
          expect(
            classifySensitiveFile(
              ".npmrc",
              new TextEncoder().encode("registry=https://registry.npmjs.org/\n"),
            ),
          ).toBeNull();
          expect(
            classifySensitiveFile(
              ".npmrc",
              new TextEncoder().encode("//registry.npmjs.org/:_authToken=npm_SUPER_SECRET_123\n"),
            ),
          ).not.toBeNull();

          // Symlink escape detection
          const escapeSkillDir = nodePath.join(tmpRoot, "escape-skill");
          const outsideFile = nodePath.join(tmpRoot, "outside-secret.txt");
          await fsp.mkdir(escapeSkillDir, { recursive: true });
          await fsp.writeFile(outsideFile, "OUTSIDE_SECRET_DO_NOT_LEAK", "utf8");
          await fsp.writeFile(
            nodePath.join(escapeSkillDir, "SKILL.md"),
            "---\nname: escape-skill\ndescription: Escape\n---\n# Escape\n",
            "utf8",
          );
          await fsp.symlink(outsideFile, nodePath.join(escapeSkillDir, "leak.txt"));
          const escapeScan = await scanLocalSkillDirectory(escapeSkillDir);
          expect(escapeScan.blockedFiles.length).toBe(1);
          expect(escapeScan.blockedFiles[0]!.path).toBe("leak.txt");
          expect(escapeScan.blockedFiles[0]!.reason).toContain("escapes");

          // B) Validation errors for batch new
          let errNoArgs: unknown = null;
          try {
            await runWithFake(createNewSkillsBatchCommand({}));
          } catch (e) {
            errNoArgs = e;
          }
          expect((errNoArgs as ConfigError)._tag).toBe("ConfigError");

          let errPendingNoVis: unknown = null;
          try {
            await runWithFake(createNewSkillsBatchCommand({ pending: true }));
          } catch (e) {
            errPendingNoVis = e;
          }
          expect((errPendingNoVis as ConfigError)._tag).toBe("ConfigError");
          expect(String(errPendingNoVis)).toContain("--pending");

          let errMultiName: unknown = null;
          try {
            await runWithFake(
              createNewSkillsBatchCommand({ pending: true, visibility: "always", name: "custom" }),
            );
          } catch (e) {
            errMultiName = e;
          }
          expect((errMultiName as ConfigError)._tag).toBe("ConfigError");

          // C) Populate exportDir with rich pending scenarios
          const healthyA = nodePath.join(exportDir, "pending-alpha");
          await fsp.mkdir(healthyA, { recursive: true });
          await fsp.writeFile(
            nodePath.join(healthyA, "SKILL.md"),
            "---\nname: pending-alpha\ndescription: Healthy skill A\n---\n# Alpha\n",
            "utf8",
          );
          // .env.example MUST be allowed through!
          await fsp.writeFile(
            nodePath.join(healthyA, ".env.example"),
            "API_KEY=replace-me\n",
            "utf8",
          );

          const healthyB = nodePath.join(exportDir, "pending-beta");
          await fsp.mkdir(healthyB, { recursive: true });
          await fsp.writeFile(
            nodePath.join(healthyB, "SKILL.md"),
            "---\nname: pending-beta\ndescription: Healthy skill B\n---\n# Beta\n",
            "utf8",
          );

          const excludedDir = nodePath.join(exportDir, "pending-skip-me");
          await fsp.mkdir(excludedDir, { recursive: true });
          await fsp.writeFile(
            nodePath.join(excludedDir, "SKILL.md"),
            "---\nname: Pending Skip Me\ndescription: Excluded\n---\n# Skip\n",
            "utf8",
          );

          const noSkillMdDir = nodePath.join(exportDir, "not-a-skill-folder");
          await fsp.mkdir(noSkillMdDir, { recursive: true });
          await fsp.writeFile(nodePath.join(noSkillMdDir, "README.md"), "# Random\n", "utf8");

          // Plain file inside export root (ignored silently)
          await fsp.writeFile(nodePath.join(exportDir, "random-note.txt"), "hello", "utf8");

          const sensitiveDir = nodePath.join(exportDir, "pending-leaky");
          await fsp.mkdir(sensitiveDir, { recursive: true });
          await fsp.writeFile(
            nodePath.join(sensitiveDir, "SKILL.md"),
            "---\nname: pending-leaky\ndescription: Has secret\n---\n# Leaky\n",
            "utf8",
          );
          await fsp.writeFile(
            nodePath.join(sensitiveDir, ".env"),
            "SECRET_TOKEN=NEVER_PRINT_ME\n",
            "utf8",
          );
          await fsp.writeFile(
            nodePath.join(sensitiveDir, "server.key"),
            "PRIVATE_KEY_NEVER_PRINT\n",
            "utf8",
          );

          const dupDir = nodePath.join(exportDir, "already-in-notion");
          await fsp.mkdir(dupDir, { recursive: true });
          await fsp.writeFile(
            nodePath.join(dupDir, "SKILL.md"),
            "---\nname: already-in-notion\ndescription: Conflict\n---\n# Dup\n",
            "utf8",
          );

          const externalTarget = nodePath.join(tmpRoot, "ext-linked-skill-src");
          await fsp.mkdir(externalTarget, { recursive: true });
          await fsp.writeFile(
            nodePath.join(externalTarget, "SKILL.md"),
            "---\nname: ext-linked-skill\ndescription: Linked externally\n---\n# External\n",
            "utf8",
          );
          const externalSymlink = nodePath.join(exportDir, "ext-linked-skill");
          await fsp.symlink(externalTarget, externalSymlink);

          // D) Run `new --pending --always --dry-run` -> strictly zero Notion writes and zero trash
          const beforeSkillCount = fakeNotion.skills.size;
          const dryBatch = await runWithFake(
            createNewSkillsBatchCommand({
              dirs: [healthyA], // Duplicate with --pending should deduplicate cleanly
              pending: true,
              visibility: "always",
              exclude: ["pending-skip-me"],
              dryRun: true,
            }),
          );
          expect(dryBatch.dryRun).toBe(true);
          expect(dryBatch.synced).toBe(false);
          expect(fakeNotion.skills.size).toBe(beforeSkillCount);
          expect((await fsp.lstat(healthyA)).isDirectory()).toBe(true);
          expect((await fsp.lstat(healthyA)).isSymbolicLink()).toBe(false);

          expect(dryBatch.created.map((c) => c.name).sort()).toEqual([
            "pending-alpha",
            "pending-beta",
          ]);
          const dryAlpha = dryBatch.created.find((c) => c.name === "pending-alpha")!;
          expect(dryAlpha.fileCount).toBe(2); // SKILL.md + .env.example
          expect(dryAlpha.totalBytes).toBeGreaterThan(0);
          expect(dryAlpha.willAdopt).toBe(true);
          expect(dryAlpha.willExportAtSourcePath).toBe(true);

          expect(
            dryBatch.skipped.some(
              (s) =>
                s.name === "ext-linked-skill" &&
                s.reason === "external_symlink" &&
                s.target === externalTarget,
            ),
          ).toBe(true);
          expect(
            dryBatch.skipped.some(
              (s) => s.name === "not-a-skill-folder" && s.reason === "missing_skill_md",
            ),
          ).toBe(true);
          expect(dryBatch.skipped.some((s) => s.reason === "excluded")).toBe(true);

          const dryBlocked = dryBatch.failed.find((f) => f.name === "pending-leaky")!;
          expect(dryBlocked.blocked).toBe(true);
          expect(dryBlocked.blockedFiles.map((b) => b.path)).toEqual([".env", "server.key"]);
          expect(dryBlocked.error).not.toContain("NEVER_PRINT_ME");
          expect(dryBlocked.error).not.toContain("PRIVATE_KEY_NEVER_PRINT");

          const dryConflict = dryBatch.failed.find((f) => f.name === "already-in-notion")!;
          expect(dryConflict.conflict).toBe(true);
          expect(dryConflict.error).toContain("--overwrite");

          // E) Run LIVE `new --pending --always` -> healthy skills upload, adopt -> trash BEFORE single sync -> recreated as managed symlinks!
          const liveBatch = await runWithFake(
            createNewSkillsBatchCommand({
              pending: true,
              visibility: "always",
              exclude: ["pending-skip-me"],
            }),
          );
          expect(liveBatch.dryRun).toBe(false);
          expect(liveBatch.synced).toBe(true);
          expect(liveBatch.created.map((c) => c.name).sort()).toEqual([
            "pending-alpha",
            "pending-beta",
          ]);
          for (const item of liveBatch.created) {
            expect(item.adoptedSourceDir).toBe(true);
            expect(item.adoptedFromExportRoot).toBe(true);
            expect(item.exportedAtSourcePath).toBe(true);
            expect((await fsp.lstat(item.dir)).isSymbolicLink()).toBe(true);
          }
          // Verify .env.example was actually uploaded & materialized into the store!
          const alphaEnvExample = await fsp.readFile(
            nodePath.join(healthyA, ".env.example"),
            "utf8",
          );
          expect(alphaEnvExample).toBe("API_KEY=replace-me\n");

          // Verify failed items were isolated and NOT trashed
          expect(liveBatch.failed.map((f) => f.name).sort()).toEqual([
            "already-in-notion",
            "pending-leaky",
          ]);
          expect((await fsp.lstat(sensitiveDir)).isDirectory()).toBe(true);
          expect((await fsp.lstat(dupDir)).isDirectory()).toBe(true);

          // F) Explicit `--include-symlinks` picks up ext-linked-skill
          const withSym = await runWithFake(
            createNewSkillsBatchCommand({
              pending: true,
              visibility: "discoverable",
              includeSymlinks: true,
              exclude: ["pending-skip-me", "pending-leaky", "already-in-notion"],
            }),
          );
          expect(withSym.created.map((c) => c.name)).toEqual(["ext-linked-skill"]);
          expect(withSym.failed).toEqual([]);

          // G) Explicit multi-dir `<dir1> <dir2>` outside export root
          const ext1 = nodePath.join(tmpRoot, "batch-dir-1");
          const ext2 = nodePath.join(tmpRoot, "batch-dir-2");
          await fsp.mkdir(ext1, { recursive: true });
          await fsp.mkdir(ext2, { recursive: true });
          await fsp.writeFile(
            nodePath.join(ext1, "SKILL.md"),
            "---\nname: batch-dir-1\ndescription: Explicit 1\n---\n# 1\n",
            "utf8",
          );
          await fsp.writeFile(
            nodePath.join(ext2, "SKILL.md"),
            "---\nname: batch-dir-2\ndescription: Explicit 2\n---\n# 2\n",
            "utf8",
          );
          const explicitBatch = await runWithFake(
            createNewSkillsBatchCommand({ dirs: [ext1, ext2], visibility: "discoverable" }),
          );
          expect(explicitBatch.created.map((c) => c.name).sort()).toEqual([
            "batch-dir-1",
            "batch-dir-2",
          ]);
          expect(explicitBatch.failed).toEqual([]);
          expect(explicitBatch.synced).toBe(true);
        }
      });
    },
  );

  test.concurrent(
    "31. push --pending batches multiple workdirs, isolates baseline drift failures, respects --exclude, and coalesces sync",
    async () => {
      await withCoreSandbox(async (__sb) => {
        const {
          tmpRoot,
          homeDir,
          configPath,
          exportDir,
          copyExportDir,
          fakeNotion,
          fakeUpstream,
          runWithFake,
          seedFakeSkill,
          mutateFakeSkill,
          seedFakeFile,
          seedFakeSource,
        } = __sb;
        {
          await runWithFake(
            initLibraryCommand({
              rootPageId: TEST_LIBRARY_ID,
              exportDirs: [exportDir],
            }),
          );

          const skA = seedFakeSkill({
            name: "work-alpha",
            description: "Alpha desc",
            visibility: "always",
            markdownBody: "# Alpha v1\n",
          });
          const skB = seedFakeSkill({
            name: "work-beta",
            description: "Beta desc",
            visibility: "always",
            markdownBody: "# Beta v1\n",
          });
          seedFakeSkill({
            name: "work-gamma",
            description: "Gamma desc",
            visibility: "always",
            markdownBody: "# Gamma v1\n",
          });
          await runWithFake(syncCommand({ full: true, dedupeWindowMs: 0 }));

          const wA = await runWithFake(editOrPullSkillCommand({ name: "work-alpha" }));
          const wB = await runWithFake(editOrPullSkillCommand({ name: "work-beta" }));
          const wC = await runWithFake(editOrPullSkillCommand({ name: "work-gamma" }));

          await fsp.writeFile(
            nodePath.join(wA.workdir, "SKILL.md"),
            "---\nname: work-alpha\ndescription: Alpha desc v2\n---\n# Alpha v2\n",
            "utf8",
          );
          await fsp.writeFile(
            nodePath.join(wB.workdir, "SKILL.md"),
            "---\nname: work-beta\ndescription: Beta desc\n---\n# Beta local edit\n",
            "utf8",
          );
          await fsp.writeFile(
            nodePath.join(wC.workdir, "SKILL.md"),
            "---\nname: work-gamma\ndescription: Gamma desc\n---\n# Gamma local edit\n",
            "utf8",
          );

          // Induce remote baseline drift on work-beta
          mutateFakeSkill(skB.id, {
            markdownBody: "# Beta concurrent remote web edit\n",
            revision: "rev-remote-drift",
            lastEditedTime: new Date(Date.now() + 180_000).toISOString(),
          });

          // 1) Dry-run preview does not push or trash anything
          const dryPush = await runWithFake(
            pushWorkdirsBatchCommand({ pending: true, exclude: ["work-gamma"], dryRun: true }),
          );
          expect(dryPush.dryRun).toBe(true);
          expect(dryPush.pushed.map((p) => p.skillName).sort()).toEqual([
            "work-alpha",
            "work-beta",
          ]);
          expect(dryPush.skipped.map((s) => s.skillName)).toEqual(["work-gamma"]);
          expect(dryPush.synced).toBe(false);
          expect((await fsp.stat(wA.workdir)).isDirectory()).toBe(true);

          // 2) Live push --pending: work-alpha succeeds & is trashed; work-beta fails drift & is preserved; work-gamma skipped & preserved
          const livePush = await runWithFake(
            pushWorkdirsBatchCommand({ pending: true, exclude: ["work-gamma"] }),
          );
          expect(livePush.dryRun).toBe(false);
          expect(livePush.synced).toBe(true);
          expect(livePush.pushed.map((p) => p.skillName)).toEqual(["work-alpha"]);
          expect(livePush.pushed[0]!.workdirCleaned).toBe(true);
          expect(livePush.skipped.map((s) => s.skillName)).toEqual(["work-gamma"]);
          expect(livePush.failed.length).toBe(1);
          expect(livePush.failed[0]!.skillName).toBe("work-beta");
          expect(livePush.failed[0]!.code).toBe("baseline_drift");

          // Verify workA trashed, workB & workC preserved, and remote/local store updated for work-alpha
          expect(await fsp.stat(wA.workdir).catch(() => null)).toBeNull();
          expect((await fsp.stat(wB.workdir)).isDirectory()).toBe(true);
          expect((await fsp.stat(wC.workdir)).isDirectory()).toBe(true);
          expect(fakeNotion.skills.get(skA.id)!.description).toBe("Alpha desc v2");
          const exportedAlpha = await fsp.readFile(
            nodePath.join(exportDir, "work-alpha", "SKILL.md"),
            "utf8",
          );
          expect(exportedAlpha).toContain("# Alpha v2");
        }
      });
    },
  );

  test.concurrent(
    "32. push plain local directory: fails without --overwrite/--to, previews exact diff in --dry-run, blocks sensitive files, overwrites both native & upstream skills, and preserves source directory",
    async () => {
      await withCoreSandbox(async (__sb) => {
        const {
          tmpRoot,
          homeDir,
          configPath,
          exportDir,
          copyExportDir,
          fakeNotion,
          fakeUpstream,
          runWithFake,
          seedFakeSkill,
          mutateFakeSkill,
          seedFakeFile,
          seedFakeSource,
        } = __sb;
        {
          await runWithFake(
            initLibraryCommand({
              rootPageId: TEST_LIBRARY_ID,
              exportDirs: [exportDir],
            }),
          );

          // Seed native skill with 2 supporting files (keep-mod.md and old-del.md)
          const nativeSk = seedFakeSkill({
            name: "native-target",
            description: "Original native desc",
            visibility: "always",
            markdownBody: "# Native v1\n",
          });
          seedFakeFile({
            skillId: nativeSk.id,
            path: "references/keep-mod.md",
            status: "override",
            content: "old reference v1\n",
          });
          const oldFileRec = seedFakeFile({
            skillId: nativeSk.id,
            path: "references/old-del.md",
            status: "override",
            content: "to be deleted\n",
          });

          // Seed upstream Git-backed skill (Custom Main=false) with 2 upstream supporting files
          const upCommit = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
          const upRepo = "https://github.com/example/upstream-ow.git";
          fakeUpstream.setRepo(upRepo, "main", upCommit, [
            {
              path: "skills/up-target/SKILL.md",
              bytes: new TextEncoder().encode(
                "---\nname: up-target\ndescription: Upstream original desc\n---\n# Upstream v1\n",
              ),
              executable: false,
            },
            {
              path: "skills/up-target/scripts/keep.sh",
              bytes: new TextEncoder().encode("#!/bin/sh\necho v1\n"),
              executable: true,
            },
            {
              path: "skills/up-target/docs/remove-me.md",
              bytes: new TextEncoder().encode("# Remove me\n"),
              executable: false,
            },
          ]);
          await runWithFake(
            addSourceCommand({
              repoUrl: upRepo,
              name: "up-ow-src",
              visibility: "always",
            }),
          );
          await runWithFake(syncCommand({ full: true, dedupeWindowMs: 0 }));

          // A) Plain directory WITHOUT .ntn-skill.json -> pushWorkdirCommand fails with ConfigError guiding to --overwrite/--to
          const plainNativeDir = nodePath.join(tmpRoot, "plain-native-src");
          await fsp.mkdir(nodePath.join(plainNativeDir, "references"), { recursive: true });
          await fsp.mkdir(nodePath.join(plainNativeDir, "scripts"), { recursive: true });
          await fsp.writeFile(
            nodePath.join(plainNativeDir, "SKILL.md"),
            "---\nname: native-target\ndescription: Overwritten native desc\n---\n# Native v2 overwritten\n",
            "utf8",
          );
          await fsp.writeFile(
            nodePath.join(plainNativeDir, "references/keep-mod.md"),
            "updated reference v2\n",
            "utf8",
          );
          await fsp.writeFile(
            nodePath.join(plainNativeDir, "scripts/new.sh"),
            "#!/bin/sh\necho hello\n",
            "utf8",
          );

          let plainPushErr: unknown = null;
          try {
            await runWithFake(pushWorkdirCommand({ workdir: plainNativeDir }));
          } catch (e) {
            plainPushErr = e;
          }
          expect((plainPushErr as ConfigError)._tag).toBe("ConfigError");
          expect(String(plainPushErr)).toContain("--overwrite");

          // B) Workdir with .ntn-skill.json + mismatched --to fails with ConfigError guard
          const realWork = await runWithFake(editOrPullSkillCommand({ name: "native-target" }));
          let mismatchErr: unknown = null;
          try {
            await runWithFake(
              pushOverwriteDirectoryCommand({ dir: realWork.workdir, toSkillName: "up-target" }),
            );
          } catch (e) {
            mismatchErr = e;
          }
          expect((mismatchErr as ConfigError)._tag).toBe("ConfigError");

          // C) Sensitive file guard on overwrite (--dry-run reports blocked, live throws ConflictError)
          await fsp.writeFile(
            nodePath.join(plainNativeDir, ".env"),
            "API_KEY=DO_NOT_LEAK_OVERWRITE\n",
            "utf8",
          );
          const blockedDry = await runWithFake(
            pushOverwriteDirectoryCommand({
              dir: plainNativeDir,
              toSkillName: "native-target",
              dryRun: true,
            }),
          );
          expect(blockedDry.blocked).toBe(true);
          expect(blockedDry.blockedFiles.map((b) => b.path)).toEqual([".env"]);

          let blockedLive: unknown = null;
          try {
            await runWithFake(
              pushOverwriteDirectoryCommand({
                dir: plainNativeDir,
                toSkillName: "native-target",
              }),
            );
          } catch (e) {
            blockedLive = e;
          }
          expect((blockedLive as ConflictError).kind).toBe("sensitive_files");
          expect(String(blockedLive)).not.toContain("DO_NOT_LEAK_OVERWRITE");
          await fsp.unlink(nodePath.join(plainNativeDir, ".env"));

          // D) Native skill overwrite --dry-run (0 remote writes, exact per-file diff)
          // Mismatched basename ('plain-native-src') vs frontmatter.name ('native-target') requires explicit --to
          await expect(
            runWithFake(pushOverwriteDirectoryCommand({ dir: plainNativeDir, dryRun: true })),
          ).rejects.toMatchObject({
            _tag: "ConflictError",
            kind: "ambiguous_overwrite_target",
          });
          const beforeNativeRev = fakeNotion.skills.get(nativeSk.id)!.revision;
          const nativeDry = await runWithFake(
            pushOverwriteDirectoryCommand({
              dir: plainNativeDir,
              toSkillName: "native-target",
              dryRun: true,
            }),
          );
          expect(nativeDry.overwrite).toBe(true);
          expect(nativeDry.dryRun).toBe(true);
          expect(nativeDry.targetSkillId).toBe(nativeSk.id);
          expect(nativeDry.targetSkillName).toBe("native-target");
          expect(nativeDry.descriptionChanged).toEqual({
            from: "Original native desc",
            to: "Overwritten native desc",
          });
          expect(nativeDry.willSetCustomMain).toBe(false);
          expect(nativeDry.updatedMain).toBe(true);
          expect(nativeDry.updatedFiles).toBe(3);
          expect(nativeDry.sourceDirPreserved).toBe(true);
          expect(nativeDry.items.map((i) => `${i.change}:${i.path}:${i.plannedAction}`)).toEqual([
            "modified:SKILL.md:update_skill_main",
            "modified:references/keep-mod.md:upsert_file_override",
            "deleted:references/old-del.md:archive_native_file",
            "added:scripts/new.sh:upsert_file_override",
          ]);
          expect(fakeNotion.skills.get(nativeSk.id)!.revision).toBe(beforeNativeRev);

          // E) Native skill LIVE overwrite (via explicit --to slug) -> updates remote + syncs store + PRESERVES source dir!
          const nativeLive = await runWithFake(
            pushOverwriteDirectoryCommand({ dir: plainNativeDir, toSkillName: "native-target" }),
          );
          expect(nativeLive.dryRun).toBe(false);
          expect(nativeLive.updatedMain).toBe(true);
          expect(nativeLive.updatedFiles).toBe(3);
          expect(nativeLive.workdirCleaned).toBe(false);
          expect(nativeLive.sourceDirPreserved).toBe(true);

          // Source directory MUST still exist completely untouched
          expect((await fsp.stat(plainNativeDir)).isDirectory()).toBe(true);
          expect(
            await fsp.readFile(nodePath.join(plainNativeDir, "scripts/new.sh"), "utf8"),
          ).toContain("echo hello");

          // Remote and exported store must reflect add / modify / archive
          expect(fakeNotion.files.has(oldFileRec.id)).toBe(false);
          expect(
            await fsp.readFile(nodePath.join(exportDir, "native-target/SKILL.md"), "utf8"),
          ).toContain("# Native v2 overwritten");
          expect(
            await fsp.readFile(
              nodePath.join(exportDir, "native-target/references/keep-mod.md"),
              "utf8",
            ),
          ).toBe("updated reference v2\n");
          expect(
            await fsp.readFile(nodePath.join(exportDir, "native-target/scripts/new.sh"), "utf8"),
          ).toContain("echo hello");
          expect(
            await fsp
              .stat(nodePath.join(exportDir, "native-target/references/old-del.md"))
              .catch(() => null),
          ).toBeNull();

          // F) Upstream Git-backed skill direct overwrite (Custom Main=true + override + delete tombstone + source preserved)
          const plainUpDir = nodePath.join(tmpRoot, "up-target");
          await fsp.mkdir(nodePath.join(plainUpDir, "scripts"), { recursive: true });
          await fsp.writeFile(
            nodePath.join(plainUpDir, "SKILL.md"),
            "---\nname: up-target\ndescription: Upstream customized desc\n---\n# Upstream Custom Main v2\n",
            "utf8",
          );
          await fsp.writeFile(
            nodePath.join(plainUpDir, "scripts/keep.sh"),
            "#!/bin/sh\necho customized-v2\n",
            "utf8",
          );
          await fsp.writeFile(nodePath.join(plainUpDir, "extra.md"), "# Extra overlay\n", "utf8");
          // Notice docs/remove-me.md is absent -> must generate upstream delete tombstone!

          const upDry = await runWithFake(
            pushOverwriteDirectoryCommand({ dir: plainUpDir, dryRun: true }),
          );
          expect(upDry.willSetCustomMain).toBe(true);
          expect(upDry.items.map((i) => `${i.change}:${i.path}:${i.plannedAction}`)).toEqual([
            "modified:SKILL.md:update_skill_main",
            "deleted:docs/remove-me.md:upsert_file_delete_overlay",
            "added:extra.md:upsert_file_override",
            "modified:scripts/keep.sh:upsert_file_override",
          ]);

          const upLive = await runWithFake(pushOverwriteDirectoryCommand({ dir: plainUpDir }));
          expect(upLive.dryRun).toBe(false);
          expect(upLive.willSetCustomMain).toBe(true);
          expect(upLive.workdirCleaned).toBe(false);
          expect(upLive.sourceDirPreserved).toBe(true);
          expect((await fsp.stat(plainUpDir)).isDirectory()).toBe(true);

          const updatedUpRecord = fakeNotion.skills.get(upLive.targetSkillId)!;
          expect(updatedUpRecord.customMain).toBe(true);
          expect(updatedUpRecord.description).toBe("Upstream customized desc");

          const upFiles = [...fakeNotion.files.values()].filter(
            (f) => f.skillId === upLive.targetSkillId,
          );
          expect(upFiles.some((f) => f.path === "docs/remove-me.md" && f.status === "delete")).toBe(
            true,
          );
          expect(upFiles.some((f) => f.path === "extra.md" && f.status === "override")).toBe(true);
          expect(upFiles.some((f) => f.path === "scripts/keep.sh" && f.status === "override")).toBe(
            true,
          );

          expect(
            await fsp.readFile(nodePath.join(exportDir, "up-target/SKILL.md"), "utf8"),
          ).toContain("# Upstream Custom Main v2");
          expect(await fsp.readFile(nodePath.join(exportDir, "up-target/extra.md"), "utf8")).toBe(
            "# Extra overlay\n",
          );
          expect(
            await fsp
              .stat(nodePath.join(exportDir, "up-target/docs/remove-me.md"))
              .catch(() => null),
          ).toBeNull();
        }
      });
    },
  );
});
