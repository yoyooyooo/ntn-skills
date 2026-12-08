import { describe, expect, test } from "bun:test";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as nodePath from "node:path";
import { fileURLToPath } from "node:url";
import {
  StorePort,
  createNewSkillCommand,
  doctorCommand,
  initLibraryCommand,
  removeInternalCachePath,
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
  installBundledSkill,
  readBundledSkill,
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
    } finally {
      await removeInternalCachePath(tmpHome).catch(() => undefined);
      await cleanupSandboxTrashBucket(tmpHome);
    }
  });
});
