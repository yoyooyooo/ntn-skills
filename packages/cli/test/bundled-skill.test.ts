import { describe, expect, test } from "bun:test";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as nodePath from "node:path";
import { fileURLToPath } from "node:url";
import {
  StorePort,
  createNewSkillCommand,
  doctorCommand,
  exportCommand,
  initLibraryCommand,
  removeInternalCachePath,
  setSkillMetaCommand,
  syncCommand,
} from "@ntn-skills/core";
import { Effect } from "effect";
import {
  FakeNotionBackend,
  FakeUpstreamBackend,
  makeCoreFakeLayer,
} from "../../core/test/fakes.js";
import { cleanupSandboxTrashBucket } from "../../core/test/preload.ts";
import {
  MAINLINE_DEV_VERSION,
  installBundledSkill,
  readBundledSkill,
  resolveCliDisplayVersion,
  resolveGitShortShaSync,
  uninstallBundledSkill,
} from "../src/bundled-skill.js";

describe("bundled ntn-skills guide & CLI skill subcommand contracts", () => {
  test("1. CLI package asset stays byte-identical to root skills/ntn-skills/SKILL.md", async () => {
    const payload = await readBundledSkill();
    const rootSkillPath = fileURLToPath(
      new URL("../../../skills/ntn-skills/SKILL.md", import.meta.url),
    );
    const rootMarkdown = await fsp.readFile(rootSkillPath, "utf8");
    expect(payload.name).toBe("ntn-skills");
    expect(payload.markdown).toBe(rootMarkdown);
    expect(payload.markdown).toContain("ntn-skills skill");
  });

  test("1b. readBundledSkill prioritizes repo root SSoT outside node_modules and isolates packaged asset inside node_modules", async () => {
    const tmpDir = await fsp.mkdtemp(nodePath.join(os.tmpdir(), "ntn-bundled-priority-"));
    try {
      const repoSim = nodePath.join(tmpDir, "repo-checkout");
      await fsp.mkdir(nodePath.join(repoSim, "skills/ntn-skills"), { recursive: true });
      await fsp.mkdir(nodePath.join(repoSim, "packages/cli/assets/ntn-skills"), {
        recursive: true,
      });
      await fsp.mkdir(nodePath.join(repoSim, "packages/cli/src"), { recursive: true });
      await fsp.writeFile(
        nodePath.join(repoSim, "skills/ntn-skills/SKILL.md"),
        "# Fresh Root SSoT\n",
        "utf8",
      );
      await fsp.writeFile(
        nodePath.join(repoSim, "packages/cli/assets/ntn-skills/SKILL.md"),
        "# Stale Asset Copy\n",
        "utf8",
      );
      const fromRepo = await readBundledSkill({
        selfFilePath: nodePath.join(repoSim, "packages/cli/src/bundled-skill.ts"),
      });
      expect(fromRepo.markdown).toBe("# Fresh Root SSoT\n");

      const hostApp = nodePath.join(tmpDir, "host-app");
      await fsp.mkdir(nodePath.join(hostApp, "skills/ntn-skills"), { recursive: true });
      await fsp.mkdir(nodePath.join(hostApp, "node_modules/ntn-skills/assets/ntn-skills"), {
        recursive: true,
      });
      await fsp.mkdir(nodePath.join(hostApp, "node_modules/ntn-skills/dist"), { recursive: true });
      await fsp.writeFile(
        nodePath.join(hostApp, "skills/ntn-skills/SKILL.md"),
        "# Unrelated Host Skill\n",
        "utf8",
      );
      await fsp.writeFile(
        nodePath.join(hostApp, "node_modules/ntn-skills/assets/ntn-skills/SKILL.md"),
        "# Packaged Tarball Skill\n",
        "utf8",
      );
      const fromNodeModules = await readBundledSkill({
        selfFilePath: nodePath.join(hostApp, "node_modules/ntn-skills/dist/bin.js"),
      });
      expect(fromNodeModules.markdown).toBe("# Packaged Tarball Skill\n");
    } finally {
      await removeInternalCachePath(tmpDir).catch(() => undefined);
    }
  });

  test("2. --install links immutable _bundled skill, survives blank-library sync, passes doctor, and yields cleanly when library manages ntn-skills", async () => {
    const tmpHome = await fsp.mkdtemp(nodePath.join(os.tmpdir(), "ntn-bundled-skill-"));
    try {
      const exportsDir = nodePath.join(tmpHome, ".agents/skills");
      const configPath = nodePath.join(tmpHome, ".config/ntn-skills/config.json");
      await fsp.mkdir(nodePath.dirname(configPath), { recursive: true });
      await fsp.writeFile(
        nodePath.join(nodePath.dirname(configPath), "credentials.env"),
        "NOTION_TOKEN=ntn_test_token\n",
        { mode: 0o600 },
      );

      const fakeNotion = new FakeNotionBackend();
      const fakeUpstream = new FakeUpstreamBackend();
      const blankPageId = "00000000-0000-4000-8000-000000000099";
      const layer = makeCoreFakeLayer({
        homeDir: tmpHome,
        configPath,
        fakeNotion,
        fakeUpstream,
      });
      const storeRoot = await Effect.runPromise(
        Effect.gen(function* () {
          const st = yield* StorePort;
          return st.paths.storeRoot;
        }).pipe(Effect.provide(layer)),
      );

      const inst1 = await installBundledSkill({ destDir: exportsDir, storeRoot });
      expect(inst1.status).toBe("installed");
      expect(inst1.targetDir).toContain(`${nodePath.sep}_bundled${nodePath.sep}`);

      const inst2 = await installBundledSkill({ destDir: exportsDir, storeRoot });
      expect(inst2.status).toBe("up_to_date");

      await Effect.runPromise(
        Effect.gen(function* () {
          yield* initLibraryCommand({
            rootPageId: blankPageId,
            exportDirs: [exportsDir],
          });
          yield* syncCommand({ full: true });
          const doc = yield* doctorCommand({});
          expect(doc.ok).toBe(true);
          const expCheck = doc.checks.find((c) => c.name.startsWith("export:"));
          expect(expCheck?.status).toBe("pass");
        }).pipe(Effect.provide(layer)),
      );

      const linkAfterBlankSync = await fsp.readlink(nodePath.join(exportsDir, "ntn-skills"));
      expect(linkAfterBlankSync).toContain(`${nodePath.sep}_bundled${nodePath.sep}`);

      // When Notion library itself defines an always-visible skill named ntn-skills, sync adopts it seamlessly
      const seedDir = nodePath.join(tmpHome, "seed-ntn-skills");
      await fsp.mkdir(seedDir, { recursive: true });
      await fsp.writeFile(
        nodePath.join(seedDir, "SKILL.md"),
        "---\nname: ntn-skills\ndescription: Library-hosted ntn-skills override\n---\n\n# Custom Library Override\n",
      );
      await Effect.runPromise(
        Effect.gen(function* () {
          yield* createNewSkillCommand({
            dir: seedDir,
            name: "ntn-skills",
            description: "Library-hosted ntn-skills override",
            visibility: "always",
          });
          yield* syncCommand({ full: true, dedupeWindowMs: 0 });
        }).pipe(Effect.provide(layer)),
      );

      const linkAfterAdopt = await fsp.readlink(nodePath.join(exportsDir, "ntn-skills"));
      expect(linkAfterAdopt).not.toContain(`${nodePath.sep}_bundled${nodePath.sep}`);

      const skipped = await installBundledSkill({ destDir: exportsDir, storeRoot });
      expect(skipped.status).toBe("managed_by_library");

      const forced = await installBundledSkill({ destDir: exportsDir, storeRoot, force: true });
      expect(forced.status).toBe("installed");
      const uninst = await uninstallBundledSkill({ destDir: exportsDir, storeRoot });
      expect(uninst.status).toBe("removed");

      // When library governs ntn-skills as discoverable or manual, sync & export retire top-level _bundled slots (protecting dirty bundled :copy)
      const copyExportsDir = nodePath.join(tmpHome, ".custom-agent/workflows");
      await Effect.runPromise(
        Effect.gen(function* () {
          yield* initLibraryCommand({
            rootPageId: blankPageId,
            exportDirs: [exportsDir, `${copyExportsDir}:copy`],
          });
          yield* setSkillMetaCommand({
            names: ["ntn-skills"],
            visibility: "discoverable",
          });
        }).pipe(Effect.provide(layer)),
      );
      await installBundledSkill({ destDir: exportsDir, storeRoot, force: true });
      await installBundledSkill({ destDir: `${copyExportsDir}:copy`, storeRoot, force: true });
      await Effect.runPromise(
        Effect.gen(function* () {
          const dryPlan = yield* syncCommand({ full: true, dryRun: true, dedupeWindowMs: 0 });
          expect(dryPlan.plannedExports?.every((p) => p.wouldRemove.includes("ntn-skills"))).toBe(
            true,
          );
          yield* syncCommand({ full: true, dedupeWindowMs: 0 });
          const docAfterYield = yield* doctorCommand({});
          expect(docAfterYield.ok).toBe(true);
        }).pipe(Effect.provide(layer)),
      );
      await expect(fsp.lstat(nodePath.join(exportsDir, "ntn-skills"))).rejects.toThrow();
      await expect(fsp.lstat(nodePath.join(copyExportsDir, "ntn-skills"))).rejects.toThrow();
      expect(
        await fsp.readFile(
          nodePath.join(exportsDir, "skill-catalog", "references", "general.md"),
          "utf8",
        ),
      ).toContain("Library-hosted ntn-skills override");

      // Tampered/dirty bundled :copy is still protected on sync/export until --force
      await installBundledSkill({ destDir: `${copyExportsDir}:copy`, storeRoot, force: true });
      await fsp.chmod(nodePath.join(copyExportsDir, "ntn-skills"), 0o755);
      await fsp.chmod(nodePath.join(copyExportsDir, "ntn-skills", "SKILL.md"), 0o644);
      await fsp.appendFile(
        nodePath.join(copyExportsDir, "ntn-skills", "SKILL.md"),
        "\nLocal edit\n",
      );
      const protectedSync = await Effect.runPromise(
        syncCommand({ full: true, dedupeWindowMs: 0 }).pipe(Effect.provide(layer)),
      );
      expect(protectedSync.warnings.some((w) => w.includes("modified"))).toBe(true);
      expect(
        (await fsp.stat(nodePath.join(copyExportsDir, "ntn-skills", "SKILL.md"))).isFile(),
      ).toBe(true);
      await Effect.runPromise(exportCommand({ force: true }).pipe(Effect.provide(layer)));
      await expect(fsp.lstat(nodePath.join(copyExportsDir, "ntn-skills"))).rejects.toThrow();

      // Even when library-governed ntn-skills is scoped to a different machine profile, _bundled yields cleanly
      await installBundledSkill({ destDir: exportsDir, storeRoot, force: true });
      await Effect.runPromise(
        Effect.gen(function* () {
          yield* setSkillMetaCommand({
            names: ["ntn-skills"],
            visibility: "always",
            setProfiles: ["ops-only"],
          });
          yield* syncCommand({ full: true, dedupeWindowMs: 0 });
          const docOutProfile = yield* doctorCommand({});
          expect(docOutProfile.ok).toBe(true);
        }).pipe(Effect.provide(layer)),
      );
      await expect(fsp.lstat(nodePath.join(exportsDir, "ntn-skills"))).rejects.toThrow();
    } finally {
      await removeInternalCachePath(tmpHome).catch(() => undefined);
      await cleanupSandboxTrashBucket(tmpHome);
    }
  });

  test("3. resolveCliDisplayVersion returns release semver verbatim and decorates mainline 2.0.0-dev with git short SHA", async () => {
    const tmpDir = await fsp.mkdtemp(nodePath.join(os.tmpdir(), "ntn-cli-ver-"));
    try {
      const shaA = "a26ee1e1234567890abcdef1234567890abcdef1";
      const shaB = "eb52979c4928ff0517aeb34cb6a3d7f492a6f245";
      const shaC = "8566da1111111111111111111111111111111111";

      // 1) Release tag / published semver bypasses git lookup completely
      expect(resolveCliDisplayVersion({ pkgVersion: "2.9.2" })).toBe("2.9.2");

      // 2) Plain directory without .git falls back to bare 2.0.0-dev
      const plainSelf = nodePath.join(tmpDir, "plain/packages/cli/src/bundled-skill.ts");
      expect(
        resolveCliDisplayVersion({ pkgVersion: MAINLINE_DEV_VERSION, selfFilePath: plainSelf }),
      ).toBe(MAINLINE_DEV_VERSION);

      // 3) Detached HEAD in git-backed release/ directory
      const detachedRepo = nodePath.join(tmpDir, "detached");
      await fsp.mkdir(nodePath.join(detachedRepo, ".git"), { recursive: true });
      await fsp.writeFile(nodePath.join(detachedRepo, ".git/HEAD"), `${shaA}\n`, "utf8");
      expect(
        resolveCliDisplayVersion({
          pkgVersion: MAINLINE_DEV_VERSION,
          selfFilePath: nodePath.join(detachedRepo, "packages/cli/src/bundled-skill.ts"),
        }),
      ).toBe("2.0.0-dev+a26ee1e");

      // 4) Loose branch ref + node_modules isolation
      const branchRepo = nodePath.join(tmpDir, "branch");
      await fsp.mkdir(nodePath.join(branchRepo, ".git/refs/heads"), { recursive: true });
      await fsp.writeFile(nodePath.join(branchRepo, ".git/HEAD"), "ref: refs/heads/main\n", "utf8");
      await fsp.writeFile(nodePath.join(branchRepo, ".git/refs/heads/main"), `${shaB}\n`, "utf8");
      expect(resolveGitShortShaSync(branchRepo)).toBe("eb52979");
      expect(
        resolveCliDisplayVersion({
          pkgVersion: MAINLINE_DEV_VERSION,
          selfFilePath: nodePath.join(branchRepo, "node_modules/ntn-skills/dist/bin.js"),
        }),
      ).toBe(MAINLINE_DEV_VERSION);

      // 5) Git worktree (.git pointer file + commondir + packed-refs)
      const commonGit = nodePath.join(tmpDir, "common-git");
      const wtGit = nodePath.join(commonGit, "worktrees/wt1");
      const wtRoot = nodePath.join(tmpDir, "wt1");
      await fsp.mkdir(wtGit, { recursive: true });
      await fsp.mkdir(wtRoot, { recursive: true });
      await fsp.writeFile(nodePath.join(wtRoot, ".git"), `gitdir: ${wtGit}\n`, "utf8");
      await fsp.writeFile(nodePath.join(wtGit, "commondir"), "../..\n", "utf8");
      await fsp.writeFile(nodePath.join(wtGit, "HEAD"), "ref: refs/heads/fix/ver\n", "utf8");
      await fsp.writeFile(
        nodePath.join(commonGit, "packed-refs"),
        `# pack-refs with: peeled fully-peeled sorted\n${shaC} refs/heads/fix/ver\n`,
        "utf8",
      );
      expect(resolveGitShortShaSync(wtRoot)).toBe("8566da1");
    } finally {
      await removeInternalCachePath(tmpDir).catch(() => undefined);
    }
  });
});
