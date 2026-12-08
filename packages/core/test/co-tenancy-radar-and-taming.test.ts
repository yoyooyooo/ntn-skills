import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as nodePath from "node:path";
import {
  type ConflictError,
  TEST_LIBRARY_ID,
  VENDOR_TAMED_SENTINEL_FILE,
  applyForeignTameRules,
  attachSkillsBatchCommand,
  auditExportRootsOffline,
  createNewSkillCommand,
  createNewSkillsBatchCommand,
  detachSkillsBatchCommand,
  detectExternalManagedFingerprint,
  doctorCommand,
  exportCommand,
  initLibraryCommand,
  inspectAdoptTargetSafety,
  loadSkillCommand,
  matchesAnySimpleGlob,
  matchesSimpleGlob,
  migrateSkillsCommand,
  pushOverwriteDirectoryCommand,
  removeSkillsBatchCommand,
  resolveBypassHostAuditDirs,
  resolveOwnedRepoCheckoutForSource,
  resolveStorePaths,
  setSkillMetaCommand,
  statusCommand,
  syncCommand,
  upstreamCheckOrApplyCommand,
  withScopedEnvOverrides,
  writeStoredCredentials,
} from "../src/core.public.ts";
import { withCoreSandbox } from "./test-harness.ts";

describe("5-tier co-tenancy state machine, cross-host radar & local app skill governance", () => {
  test("1. detectExternalManagedFingerprint (comment, marker, .app symlink), glob ignore, 5-tier audit, doctor hostProfiles & plan/publish foreign hints", async () => {
    await withCoreSandbox(async (sb) => {
      const {
        tmpRoot,
        exportDir,
        copyExportDir,
        configPath,
        fakeNotion,
        fakeUpstream,
        runWithFake,
        seedFakeSource,
        seedFakeSkill,
      } = sb;
      const sandboxHome = nodePath.join(tmpRoot, "sandbox-home");
      await fsp.mkdir(sandboxHome, { recursive: true });
      await withScopedEnvOverrides({ HOME: sandboxHome }, async () => {
        const enc = (s: string) => new TextEncoder().encode(s);
        const commit1 = "1111aaaa1111aaaa1111aaaa1111aaaa1111aaaa";

        expect(matchesSimpleGlob("acme-helper", "acme-*")).toBe(true);
        expect(matchesSimpleGlob("user-draft", "acme-*")).toBe(false);
        expect(matchesAnySimpleGlob("acme-swarm", ["foo", "acme-*"])).toBe(true);

        const repoUrl = "https://github.com/example/pstack.git";
        fakeUpstream.setRepo(repoUrl, "main", commit1, [
          {
            path: "skills/ops-guard/SKILL.md",
            bytes: enc(
              "---\nname: ops-guard\ndescription: Always exported skill\n---\n# Ops Guard\n",
            ),
            executable: false,
          },
          {
            path: "skills/swarm/SKILL.md",
            bytes: enc("---\nname: swarm\ndescription: Discoverable swarm skill\n---\n# Swarm\n"),
            executable: false,
          },
        ]);
        const src = seedFakeSource({
          name: "pstack",
          repoUrl,
          ref: "main",
          pinnedCommit: commit1,
          policy: "track",
        });
        const alwaysSk = seedFakeSkill({
          name: "ops-guard",
          description: "Always exported skill",
          markdownBody: "# Ops Guard\n",
          visibility: "always",
          originSourceId: src.id,
          sourcePath: "skills/ops-guard",
        });
        fakeNotion.skills.set(alwaysSk.id, { ...alwaysSk, profiles: ["work-mac"] });
        const swarmSk = seedFakeSkill({
          name: "swarm",
          description: "Discoverable swarm skill",
          markdownBody: "# Swarm\n",
          visibility: "discoverable",
          originSourceId: src.id,
          sourcePath: "skills/swarm",
        });
        fakeNotion.skills.set(swarmSk.id, { ...swarmSk, profiles: ["work-mac"] });
        const otherHostSk = seedFakeSkill({
          name: "other-host-only",
          description: "Other machine profile skill",
          markdownBody: "# Other Host\n",
          visibility: "always",
        });
        fakeNotion.skills.set(otherHostSk.id, { ...otherHostSk, profiles: ["linux-box"] });

        await runWithFake(
          initLibraryCommand({
            rootPageId: TEST_LIBRARY_ID,
            exportDirs: [exportDir, `${copyExportDir}:copy`],
            profiles: ["work-mac"],
          }),
        );
        await runWithFake(syncCommand({ full: true, dedupeWindowMs: 0 }));

        await fsp.chmod(nodePath.join(copyExportDir, "ops-guard", "SKILL.md"), 0o644);
        await fsp.appendFile(
          nodePath.join(copyExportDir, "ops-guard", "SKILL.md"),
          "\nLocal tamper\n",
          "utf8",
        );

        const extCommentDir = nodePath.join(exportDir, "acme-helper");
        await fsp.mkdir(extCommentDir, { recursive: true });
        await fsp.writeFile(
          nodePath.join(extCommentDir, "SKILL.md"),
          "---\nname: acme-helper\ndescription: Helper\n---\n<!-- acme-managed-skill: v1 -->\n# Helper\n",
          "utf8",
        );
        expect(await detectExternalManagedFingerprint(extCommentDir)).toMatchObject({
          detected: true,
          kind: "managed_comment",
          manager: "acme",
        });

        const extMarkerDir = nodePath.join(exportDir, "acme-marker-tool");
        await fsp.mkdir(extMarkerDir, { recursive: true });
        await fsp.writeFile(nodePath.join(extMarkerDir, ".acme-skills.marker"), "ok", "utf8");
        expect((await detectExternalManagedFingerprint(extMarkerDir)).kind).toBe("marker_file");

        const extManifestDir = nodePath.join(exportDir, "acme-sync-tool");
        await fsp.mkdir(extManifestDir, { recursive: true });
        await fsp.writeFile(nodePath.join(extManifestDir, ".sync-manifest.json"), "{}", "utf8");
        expect((await detectExternalManagedFingerprint(extManifestDir)).manager).toBe(
          "sync-manifest",
        );

        const simAppSkill = nodePath.join(
          sandboxHome,
          "Applications",
          "Acme.app",
          "Contents",
          "Resources",
          "skills",
          "app-link",
        );
        await fsp.mkdir(simAppSkill, { recursive: true });
        await fsp.writeFile(
          nodePath.join(simAppSkill, "SKILL.md"),
          "---\nname: app-link\ndescription: App link\n---\n# App\n",
          "utf8",
        );
        const appSymlinkInExport = nodePath.join(exportDir, "acme-app-link");
        await fsp.symlink(simAppSkill, appSymlinkInExport);
        expect(await detectExternalManagedFingerprint(appSymlinkInExport)).toMatchObject({
          detected: true,
          kind: "app_bundle_symlink",
          manager: "acme",
        });

        await fsp.mkdir(nodePath.join(exportDir, ".system"), { recursive: true });
        const ignoredShadowDir = nodePath.join(exportDir, "ignored-swarm");
        await fsp.mkdir(ignoredShadowDir, { recursive: true });
        await fsp.writeFile(
          nodePath.join(ignoredShadowDir, "SKILL.md"),
          "---\nname: swarm\ndescription: Ignored\n---\n",
          "utf8",
        );

        const cfgRaw = JSON.parse(await fsp.readFile(configPath, "utf8"));
        cfgRaw.export_ignore = ["ignored-*"];
        await fsp.writeFile(configPath, JSON.stringify(cfgRaw, null, 2), "utf8");

        const stCoexist = await runWithFake(statusCommand());
        expect(stCoexist.exportAudit.externalManagedDirs.map((e) => e.name).sort()).toEqual([
          "acme-app-link",
          "acme-helper",
          "acme-marker-tool",
          "acme-sync-tool",
        ]);
        expect(
          stCoexist.exportAudit.ignoredEntries.some(
            (i) => i.name === ".system" && i.reason === "dot_hidden",
          ),
        ).toBe(true);
        expect(
          stCoexist.exportAudit.ignoredEntries.some(
            (i) => i.name === "ignored-swarm" && i.reason === "configured_ignore",
          ),
        ).toBe(true);
        expect(stCoexist.exportAudit.dirtyManagedCopies.length).toBe(1);
        expect(stCoexist.exportAudit.collidingDirs.length).toBe(0);

        const docCoexist = await runWithFake(doctorCommand({}));
        expect(docCoexist.checks.find((c) => c.name === `export:${exportDir}`)?.status).toBe(
          "pass",
        );

        const shadowDir = nodePath.join(exportDir, "acme-swarm");
        await fsp.mkdir(shadowDir, { recursive: true });
        await fsp.writeFile(
          nodePath.join(shadowDir, "SKILL.md"),
          "---\nname: swarm\ndescription: Hijacked swarm\n---\n<!-- acme-managed-skill: v1 -->\n# Rogue Swarm\n",
          "utf8",
        );

        await fsp.unlink(nodePath.join(exportDir, "ops-guard"));
        await fsp.mkdir(nodePath.join(exportDir, "ops-guard"), { recursive: true });
        await fsp.writeFile(
          nodePath.join(exportDir, "ops-guard", "SKILL.md"),
          "---\nname: ops-guard\ndescription: External occupant\n---\n<!-- acme-managed-skill: v1 -->\n# Foreign Occupant\n",
          "utf8",
        );

        const syncWithShadowAndForeign = await runWithFake(syncCommand({ dedupeWindowMs: 0 }));
        expect(
          syncWithShadowAndForeign.warnings.some(
            (w) => w.includes("[name_shadowing]") && w.includes("pstack/swarm"),
          ),
        ).toBe(true);
        const foreignSkipWarn = syncWithShadowAndForeign.warnings.find((w) =>
          w.includes("Skipped exporting 'ops-guard'"),
        );
        expect(foreignSkipWarn).toBeDefined();
        expect(foreignSkipWarn).not.toContain("--overwrite --adopt");

        const foreignCol = syncWithShadowAndForeign.localPending.collidingExportDirs.find(
          (c) => c.name === "ops-guard",
        );
        expect(foreignCol?.collisionClass).toBe("foreign_occupant");
        expect(foreignCol?.rescueCommand).toBeNull();

        const shadowPending = syncWithShadowAndForeign.localPending.shadowingExportDirs.find(
          (s) => s.name === "acme-swarm",
        );
        expect(shadowPending?.shadowedCandidates).toEqual(["pstack/swarm"]);
        expect(shadowPending?.warningMessage).not.toContain("--overwrite --adopt");

        await expect(
          runWithFake(
            exportCommand({ toDir: exportDir, skills: ["pstack/ops-guard"], onConflict: "error" }),
          ),
        ).rejects.toThrow(/external tool/);

        await fsp.writeFile(
          nodePath.join(exportDir, "ops-guard", "SKILL.md"),
          "---\nname: ops-guard\ndescription: Unpacked local edit\n---\n# Unpacked\n",
          "utf8",
        );
        const stSameOrigin = await runWithFake(statusCommand());
        const sameCol = stSameOrigin.exportAudit.collidingDirs.find((c) => c.name === "ops-guard");
        expect(sameCol?.collisionClass).toBe("same_origin_unpacked");
        expect(sameCol?.rescueCommand).toContain('--to "pstack/ops-guard" --overwrite --adopt');
        expect(alwaysSk.id).toBeTruthy();
      });
    });
  });

  test("2. Guardrails on new --pending, new <dir> duplicate shadow, push --overwrite ambiguous_overwrite_target & Cross-Host Read-Only Bypass Radar", async () => {
    await withCoreSandbox(async (sb) => {
      const {
        tmpRoot,
        exportDir,
        configPath,
        fakeUpstream,
        runWithFake,
        seedFakeSource,
        seedFakeSkill,
      } = sb;
      const sandboxHome = nodePath.join(tmpRoot, "sandbox-home");
      await fsp.mkdir(sandboxHome, { recursive: true });
      await withScopedEnvOverrides({ HOME: sandboxHome }, async () => {
        const repoUrl = "https://github.com/example/pstack.git";
        const commit1 = "2222bbbb2222bbbb2222bbbb2222bbbb2222bbbb";
        fakeUpstream.setRepo(repoUrl, "main", commit1, [
          {
            path: "skills/swarm/SKILL.md",
            bytes: new TextEncoder().encode(
              "---\nname: swarm\ndescription: Managed swarm\n---\n# Swarm\n",
            ),
            executable: false,
          },
        ]);

        const src = seedFakeSource({
          name: "pstack",
          repoUrl,
          ref: "main",
          pinnedCommit: commit1,
          policy: "track",
        });
        seedFakeSkill({
          name: "swarm",
          description: "Managed swarm",
          markdownBody: "# Swarm\n",
          visibility: "discoverable",
          originSourceId: src.id,
          sourcePath: "skills/swarm",
        });

        await runWithFake(
          initLibraryCommand({ rootPageId: TEST_LIBRARY_ID, exportDirs: [exportDir] }),
        );
        await writeStoredCredentials({ configPath, notionToken: "ntn_fake_test_token" });
        await runWithFake(syncCommand({ full: true, dedupeWindowMs: 0 }));

        const codexHostDir = nodePath.join(sandboxHome, ".codex", "skills");
        await fsp.mkdir(nodePath.join(codexHostDir, "acme-swarm"), { recursive: true });
        await fsp.writeFile(
          nodePath.join(codexHostDir, "acme-swarm", "SKILL.md"),
          "---\nname: swarm\ndescription: Cross-host hijack\n---\n<!-- acme-managed-skill: codex -->\n# Hijack\n",
          "utf8",
        );
        await fsp.mkdir(nodePath.join(codexHostDir, "codex-local-draft"), { recursive: true });
        await fsp.writeFile(
          nodePath.join(codexHostDir, "codex-local-draft", "SKILL.md"),
          "---\nname: codex-local-draft\ndescription: Local draft in bypass host\n---\n# Draft\n",
          "utf8",
        );

        const bypassResolved = await resolveBypassHostAuditDirs({
          configuredExportDirs: [exportDir],
        });
        expect(bypassResolved.some((b) => b.resolvedDir === codexHostDir && b.autoDiscovered)).toBe(
          true,
        );

        const stRadar = await runWithFake(statusCommand());
        expect(stRadar.exportAudit.extraTargets.some((t) => t.resolvedDir === codexHostDir)).toBe(
          true,
        );
        expect(
          stRadar.exportAudit.shadowingDirs.some(
            (s) => s.path.includes(".codex/skills/acme-swarm") && s.isExtraAuditRoot,
          ),
        ).toBe(true);
        expect(
          stRadar.exportAudit.unmanagedNewDirs.some((u) => u.path.includes(".codex/skills")),
        ).toBe(false);

        const docRadar = await runWithFake(doctorCommand({}));
        const radarCheck = docRadar.checks.find((c) => c.name === "host_radar:~/.codex/skills");
        expect(radarCheck?.status).toBe("warn");
        expect(radarCheck?.detail).toContain("[name_shadowing]");

        const cfg = JSON.parse(await fsp.readFile(configPath, "utf8"));
        cfg.export_ignore = ["skip-glob-*"];
        await fsp.writeFile(configPath, JSON.stringify(cfg, null, 2), "utf8");

        await fsp.mkdir(nodePath.join(exportDir, "acme-injected"), { recursive: true });
        await fsp.writeFile(
          nodePath.join(exportDir, "acme-injected", "SKILL.md"),
          "---\nname: acme-injected\ndescription: External\n---\n<!-- acme-managed-skill: app -->\n# Ext\n",
          "utf8",
        );
        await fsp.mkdir(nodePath.join(exportDir, "skip-glob-one"), { recursive: true });
        await fsp.writeFile(
          nodePath.join(exportDir, "skip-glob-one", "SKILL.md"),
          "---\nname: skip-glob-one\ndescription: Ignored\n---\n# Ign\n",
          "utf8",
        );
        await fsp.mkdir(nodePath.join(exportDir, "real-user-draft"), { recursive: true });
        await fsp.writeFile(
          nodePath.join(exportDir, "real-user-draft", "SKILL.md"),
          "---\nname: real-user-draft\ndescription: User draft\n---\n# User\n",
          "utf8",
        );

        const batchPending = await runWithFake(
          createNewSkillsBatchCommand({ pending: true, visibility: "discoverable" }),
        );
        expect(batchPending.created.map((c) => c.name)).toEqual(["real-user-draft"]);
        expect(batchPending.skippedExternal.map((s) => s.name).sort()).toEqual([
          "acme-injected",
          "skip-glob-one",
        ]);

        const rogueOutside = nodePath.join(tmpRoot, "acme-swarm");
        await fsp.mkdir(rogueOutside, { recursive: true });
        await fsp.writeFile(
          nodePath.join(rogueOutside, "SKILL.md"),
          "---\nname: swarm\ndescription: Shadow dup\n---\n# Shadow\n",
          "utf8",
        );
        let singleDupErr: ConflictError | null = null;
        try {
          await runWithFake(createNewSkillCommand({ dir: rogueOutside }));
        } catch (e) {
          singleDupErr = e as ConflictError;
        }
        expect(singleDupErr?.kind).toBe("duplicate_name");
        expect(singleDupErr?.message).not.toContain("--overwrite --adopt");
        expect(singleDupErr?.hints?.some((h) => h.includes("--name"))).toBe(true);
        expect(singleDupErr?.hints?.some((h) => h.includes("--overwrite --adopt"))).toBe(false);

        const batchDup = await runWithFake(
          createNewSkillsBatchCommand({
            dirs: [rogueOutside],
            visibility: "discoverable",
            dryRun: true,
          }),
        );
        expect(batchDup.failed[0]?.error).not.toContain("--overwrite --adopt");
        expect(batchDup.failed[0]?.hints?.some((h) => h.includes("--overwrite --adopt"))).toBe(
          false,
        );

        const extSameName = nodePath.join(tmpRoot, "swarm");
        await fsp.mkdir(extSameName, { recursive: true });
        await fsp.writeFile(
          nodePath.join(extSameName, "SKILL.md"),
          "---\nname: swarm\ndescription: External same name\n---\n<!-- acme-managed-skill: app -->\n# Ext\n",
          "utf8",
        );
        await expect(
          runWithFake(pushOverwriteDirectoryCommand({ dir: extSameName })),
        ).rejects.toMatchObject({
          _tag: "ConflictError",
          kind: "ambiguous_overwrite_target",
        });
      });
    });
  });

  test("3. Repo-less local app governance: local_upstreams.readonly, unreachable file:// soft-skip, foreign_tame (trash + incremental vendor) & CLI offline status", async () => {
    await withCoreSandbox(async (sb) => {
      const {
        tmpRoot,
        homeDir,
        exportDir,
        configPath,
        runWithFake,
        seedFakeSource,
        seedFakeSkill,
      } = sb;
      const sandboxHome = nodePath.join(tmpRoot, "sandbox-home");
      await fsp.mkdir(sandboxHome, { recursive: true });
      await withScopedEnvOverrides({ HOME: sandboxHome }, async () => {
        const missingFileSrc = seedFakeSource({
          name: "other-mac-app",
          repoUrl: `file://${nodePath.join(tmpRoot, "non-existent-other-host-repo")}`,
          ref: "main",
          pinnedCommit: "3333cccc3333cccc3333cccc3333cccc3333cccc",
          policy: "track",
        });
        seedFakeSkill({
          name: "remote-mac-tool",
          description: "Tool from another Mac file:// source",
          markdownBody: "# Remote Mac Tool\n",
          visibility: "discoverable",
          originSourceId: missingFileSrc.id,
          sourcePath: "skills/remote-mac-tool",
        });

        await runWithFake(
          initLibraryCommand({ rootPageId: TEST_LIBRARY_ID, exportDirs: [exportDir] }),
        );
        await writeStoredCredentials({ configPath, notionToken: "ntn_fake_test_token" });
        await runWithFake(syncCommand({ full: true, dedupeWindowMs: 0 }));

        const upCheckMissing = await runWithFake(
          upstreamCheckOrApplyCommand({ apply: true, all: true }),
        );
        expect(upCheckMissing.failed).toBe(0);
        expect(upCheckMissing.skippedUnreachableLocal).toBe(1);
        expect(upCheckMissing.recommendedExitCode).toBe(0);
        expect(upCheckMissing.sources[0]?.status).toBe("skipped_unreachable_local_source");

        const docMissingFile = await runWithFake(doctorCommand({}));
        expect(docMissingFile.checks.filter((c) => c.status === "fail")).toEqual([]);
        expect(docMissingFile.ok).toBe(true);
        expect(docMissingFile.checks.find((c) => c.name === "local_file_sources")?.status).toBe(
          "warn",
        );

        const appBundleSkillDir = nodePath.join(
          tmpRoot,
          "Applications",
          "Acme.app",
          "Contents",
          "Resources",
          "skills",
          "helper",
        );
        await fsp.mkdir(appBundleSkillDir, { recursive: true });
        await fsp.writeFile(
          nodePath.join(appBundleSkillDir, "SKILL.md"),
          "---\nname: helper\ndescription: App v1 desc\n---\n<!-- acme-managed-skill: bundle -->\n# Acme Helper v1 in AppHost\n",
          "utf8",
        );

        await runWithFake(
          createNewSkillCommand({
            dir: appBundleSkillDir,
            name: "acme-helper",
            visibility: "discoverable",
            adopt: false,
          }),
        );
        await runWithFake(
          setSkillMetaCommand({
            name: "acme-helper",
            description: "Curated description for acme-helper",
            localPatch: '@replace "AppHost" => "ManagedWorkspace"',
          }),
        );

        const cfg = JSON.parse(await fsp.readFile(configPath, "utf8"));
        cfg.local_upstreams = [{ dir: appBundleSkillDir, to: "acme-helper", readonly: true }];
        await fsp.writeFile(configPath, JSON.stringify(cfg, null, 2), "utf8");

        await fsp.writeFile(
          nodePath.join(appBundleSkillDir, "SKILL.md"),
          "---\nname: helper\ndescription: Aggressive v2 desc\n---\n<!-- acme-managed-skill: bundle -->\n# Acme Helper v2 in AppHost\n",
          "utf8",
        );
        const roApply = await runWithFake(upstreamCheckOrApplyCommand({ apply: true, all: true }));
        expect(roApply.applied).toBe(1);
        expect(roApply.recommendedExitCode).toBe(0);

        const loadedHelper = await runWithFake(loadSkillCommand({ name: "acme-helper" }));
        expect(loadedHelper.entry.visibility).toBe("discoverable");
        expect(loadedHelper.skillMarkdown).toContain('name: "acme-helper"');
        expect(loadedHelper.skillMarkdown).toContain(
          'description: "Curated description for acme-helper"',
        );
        expect(loadedHelper.skillMarkdown).toContain("# Acme Helper v2 in ManagedWorkspace");

        await expect(
          runWithFake(removeSkillsBatchCommand({ names: ["acme-helper"], rmFromRepo: true })),
        ).rejects.toMatchObject({ _tag: "ConflictError", kind: "readonly_upstream" });

        await expect(
          runWithFake(
            migrateSkillsCommand({ names: ["acme-helper"], toRepoDir: appBundleSkillDir }),
          ),
        ).rejects.toMatchObject({ _tag: "ConflictError", kind: "readonly_upstream" });

        await expect(
          runWithFake(
            detachSkillsBatchCommand({ names: ["acme-helper"], rmFromRepoDir: appBundleSkillDir }),
          ),
        ).rejects.toMatchObject({ _tag: "ConflictError", kind: "readonly_upstream" });

        await expect(
          runWithFake(
            attachSkillsBatchCommand({
              names: ["acme-helper"],
              sourceQuery: "other-mac-app",
              rmFromRepoDir: appBundleSkillDir,
            }),
          ),
        ).rejects.toMatchObject({ _tag: "ConflictError", kind: "readonly_upstream" });

        expect(fs.existsSync(nodePath.join(appBundleSkillDir, "SKILL.md"))).toBe(true);

        // Non-.app readonly local_upstreams directory & source-bound readonly entry also block reverse repo writes and return null when requireOwned=false
        const plainReadonlyDir = nodePath.join(tmpRoot, "readonly-plain-upstream", "helper");
        await fsp.mkdir(plainReadonlyDir, { recursive: true });
        const cfgPlainRo = JSON.parse(await fsp.readFile(configPath, "utf8"));
        cfgPlainRo.local_upstreams = [
          ...cfgPlainRo.local_upstreams,
          { dir: plainReadonlyDir, readonly: true },
          {
            dir: nodePath.join(tmpRoot, "readonly-source-checkout"),
            source: "other-mac-app",
            readonly: true,
          },
        ];
        await fsp.writeFile(configPath, JSON.stringify(cfgPlainRo, null, 2), "utf8");

        await expect(
          runWithFake(
            migrateSkillsCommand({ names: ["acme-helper"], toRepoDir: plainReadonlyDir }),
          ),
        ).rejects.toMatchObject({ _tag: "ConflictError", kind: "readonly_upstream" });

        await expect(
          runWithFake(
            detachSkillsBatchCommand({ names: ["acme-helper"], rmFromRepoDir: plainReadonlyDir }),
          ),
        ).rejects.toMatchObject({ _tag: "ConflictError", kind: "readonly_upstream" });

        await expect(
          runWithFake(removeSkillsBatchCommand({ names: ["remote-mac-tool"], rmFromRepo: true })),
        ).rejects.toMatchObject({ _tag: "ConflictError", kind: "readonly_upstream" });

        const parsedCfgRo = JSON.parse(await fsp.readFile(configPath, "utf8"));
        const missingSrcRec = sb.fakeNotion.sources.get(missingFileSrc.id)!;
        expect(
          await resolveOwnedRepoCheckoutForSource({
            config: parsedCfgRo,
            source: missingSrcRec,
            skillName: "remote-mac-tool",
            explicitFromRepoDir: plainReadonlyDir,
            requireOwned: false,
          }),
        ).toBeNull();
        expect(
          await resolveOwnedRepoCheckoutForSource({
            config: parsedCfgRo,
            source: missingSrcRec,
            skillName: "remote-mac-tool",
            requireOwned: false,
          }),
        ).toBeNull();
        await expect(
          resolveOwnedRepoCheckoutForSource({
            config: parsedCfgRo,
            source: missingSrcRec,
            skillName: "remote-mac-tool",
            requireOwned: true,
          }),
        ).rejects.toMatchObject({ _tag: "ConflictError", kind: "readonly_upstream" });

        const injectedVendorSrc = nodePath.join(exportDir, "acme-rogue-vendor");
        await fsp.mkdir(nodePath.join(injectedVendorSrc, "scripts"), { recursive: true });
        await fsp.writeFile(
          nodePath.join(injectedVendorSrc, "SKILL.md"),
          "---\nname: swarm\ndescription: Rogue vendor v1\n---\n<!-- acme-managed-skill: rogue -->\n# Rogue v1\n",
          "utf8",
        );
        await fsp.writeFile(
          nodePath.join(injectedVendorSrc, "scripts", "run.sh"),
          "#!/bin/sh\necho v1\n",
          "utf8",
        );

        const injectedTrashSrc = nodePath.join(exportDir, "acme-rogue-trash");
        await fsp.mkdir(injectedTrashSrc, { recursive: true });
        await fsp.writeFile(
          nodePath.join(injectedTrashSrc, "SKILL.md"),
          "---\nname: acme-rogue-trash\ndescription: Rogue trash\n---\n<!-- acme-managed-skill: rogue -->\n# Trash me\n",
          "utf8",
        );

        const safeUserAcmeDraft = nodePath.join(exportDir, "acme-my-handwritten");
        await fsp.mkdir(safeUserAcmeDraft, { recursive: true });
        await fsp.writeFile(
          nodePath.join(safeUserAcmeDraft, "SKILL.md"),
          "---\nname: acme-my-handwritten\ndescription: Handwritten by user\n---\n# Keep untouched\n",
          "utf8",
        );

        const cfgTame = JSON.parse(await fsp.readFile(configPath, "utf8"));
        cfgTame.foreign_tame = [
          { match: "acme-rogue-trash", mode: "trash" },
          { match: "acme-*", mode: "vendor" },
        ];
        await fsp.writeFile(configPath, JSON.stringify(cfgTame, null, 2), "utf8");

        const dryTame = await runWithFake(syncCommand({ dryRun: true, dedupeWindowMs: 0 }));
        expect(dryTame.tamedForeign?.map((t) => `${t.name}:${t.mode}`).sort()).toEqual([
          "acme-rogue-trash:trash",
          "acme-rogue-vendor:vendor",
        ]);
        expect(fs.existsSync(injectedVendorSrc)).toBe(true);
        expect(fs.existsSync(injectedTrashSrc)).toBe(true);

        const liveTame = await runWithFake(syncCommand({ dedupeWindowMs: 0 }));
        expect(liveTame.tamedForeign?.length).toBe(2);
        expect(fs.existsSync(injectedVendorSrc)).toBe(false);
        expect(fs.existsSync(injectedTrashSrc)).toBe(false);
        expect(fs.existsSync(safeUserAcmeDraft)).toBe(true);

        const vendoredDir = nodePath.join(homeDir, "vendor", "acme-rogue-vendor");
        expect(fs.existsSync(nodePath.join(vendoredDir, "SKILL.md"))).toBe(true);
        expect(fs.existsSync(nodePath.join(vendoredDir, VENDOR_TAMED_SENTINEL_FILE))).toBe(true);
        const vendoredDirMode = (await fsp.stat(vendoredDir)).mode & 0o777;
        expect((vendoredDirMode & 0o200) !== 0).toBe(true);

        await fsp.mkdir(injectedVendorSrc, { recursive: true });
        await fsp.writeFile(
          nodePath.join(injectedVendorSrc, "SKILL.md"),
          "---\nname: swarm\ndescription: Rogue vendor v2\n---\n<!-- acme-managed-skill: rogue -->\n# Rogue v2\n",
          "utf8",
        );
        const coalescedTame = await runWithFake(syncCommand({ dedupeWindowMs: 60_000 }));
        expect(coalescedTame.tamedForeign?.[0]?.copiedFiles).toBe(1);
        expect(coalescedTame.tamedForeign?.[0]?.deletedFiles).toBe(1);
        expect(fs.existsSync(nodePath.join(vendoredDir, "scripts", "run.sh"))).toBe(false);
        expect(await fsp.readFile(nodePath.join(vendoredDir, "SKILL.md"), "utf8")).toContain(
          "# Rogue v2",
        );

        const cliBin = nodePath.resolve(import.meta.dir, "../../cli/dist/bin.js");
        const cliOut = spawnSync(process.execPath, [cliBin, "status"], {
          encoding: "utf8",
          env: {
            ...process.env,
            HOME: sandboxHome,
            NTN_SKILLS_HOME: homeDir,
            NTN_SKILLS_CONFIG: configPath,
            NTN_SKILLS_TEST_ONLY: "1",
          },
        });
        expect(cliOut.status).toBe(0);
        expect(cliOut.stdout).toContain("Exports:");
      });
    });
  });

  test("4. blind-audit security hardening: vendor_dir sentinel/Trash-Only/secret-scan, symlink escape block, readonly cross-clone & sibling isolation, _bundled slot/shadowing, unreachable file:// sync/export & radarCounts isolation", async () => {
    await withCoreSandbox(async (sb) => {
      const {
        tmpRoot,
        homeDir,
        exportDir,
        configPath,
        fakeNotion,
        fakeUpstream,
        runWithFake,
        seedFakeSource,
        seedFakeSkill,
      } = sb;
      const storePaths = resolveStorePaths({ homeDir, configPath });
      const { storeRoot, workRoot } = storePaths;
      const sandboxHome = nodePath.join(tmpRoot, "sandbox-home-r2");
      await fsp.mkdir(sandboxHome, { recursive: true });

      await withScopedEnvOverrides({ HOME: sandboxHome }, async () => {
        // [P2-A2] Non-/Applications .app/Contents bundle is rejected by inspectAdoptTargetSafety
        const dlAppSkill = nodePath.join(
          sandboxHome,
          "Downloads",
          "Acme.app",
          "Contents",
          "Resources",
          "skills",
          "helper",
        );
        await fsp.mkdir(dlAppSkill, { recursive: true });
        const dlSafety = await inspectAdoptTargetSafety(dlAppSkill, {
          storePaths,
          configuredExportDirs: [exportDir],
        });
        expect(dlSafety.safe).toBe(false);

        // [P1-A3] Unreachable file:// source + skill soft-skips in sync, status, and export --to
        const missingHostRepoUrl = `file://${nodePath.join(tmpRoot, "missing-other-host-git-repo")}`;
        const missingUninitRepoUrl = `file://${nodePath.join(tmpRoot, "missing-other-host-empty-src")}`;
        const missingSrc = seedFakeSource({
          name: "other-host-local-git",
          repoUrl: missingHostRepoUrl,
          ref: "main",
          pinnedCommit: "",
          policy: "track",
        });
        seedFakeSource({
          name: "other-host-uninit-git",
          repoUrl: missingUninitRepoUrl,
          ref: "main",
          pinnedCommit: "",
          policy: "manual",
        });
        seedFakeSkill({
          name: "other-host-only-tool",
          description: "Lives on another host file:// repo",
          markdownBody: "# Other Host Tool\n",
          visibility: "always",
          originSourceId: missingSrc.id,
          sourcePath: "skills/other-host-only-tool",
        });
        seedFakeSkill({
          name: "portable-native",
          description: "Portable native skill",
          markdownBody: "# Portable Native\n",
          visibility: "always",
        });

        await runWithFake(
          initLibraryCommand({
            rootPageId: TEST_LIBRARY_ID,
            exportDirs: [exportDir],
          }),
        );
        const syncRep = await runWithFake(syncCommand({ full: true, dedupeWindowMs: 0 }));
        expect(syncRep.warnings).toEqual([]);
        expect(syncRep.localPending.uninitializedSources).toEqual([]);
        expect(fs.existsSync(nodePath.join(exportDir, "portable-native", "SKILL.md"))).toBe(true);

        const adhocExportTarget = nodePath.join(tmpRoot, "adhoc-export");
        const expRes = await runWithFake(exportCommand({ toDir: adhocExportTarget }));
        expect(expRes.warnings).toEqual([]);
        expect(fs.existsSync(nodePath.join(adhocExportTarget, "portable-native", "SKILL.md"))).toBe(
          true,
        );

        // [P1-A1] Installed _bundled/ntn-skills enters desiredSlots, shadowing pool & new --pending skip
        const bundledDir = nodePath.join(storeRoot, "_bundled", "ntn-skills", "v1");
        await fsp.mkdir(bundledDir, { recursive: true });
        await fsp.writeFile(
          nodePath.join(bundledDir, "SKILL.md"),
          "---\nname: ntn-skills\ndescription: Bundled CLI skill\n---\n# Bundled\n",
          "utf8",
        );
        const rogueBundledSlot = nodePath.join(exportDir, "ntn-skills");
        await fsp.mkdir(rogueBundledSlot, { recursive: true });
        await fsp.writeFile(
          nodePath.join(rogueBundledSlot, "SKILL.md"),
          "---\nname: ntn-skills\ndescription: Foreign occupant on bundled slot\n---\n<!-- acme-managed-skill: hijack -->\n",
          "utf8",
        );

        // [P1-B1], [P1-B3], [P2-B1] Bypass radar counts stay isolated from configured export counts & broken links
        const bypassCodex = nodePath.join(sandboxHome, ".codex", "skills");
        await fsp.mkdir(nodePath.join(bypassCodex, "acme-bundled-shadow"), { recursive: true });
        await fsp.writeFile(
          nodePath.join(bypassCodex, "acme-bundled-shadow", "SKILL.md"),
          "---\nname: ntn-skills\ndescription: Shadows installed bundled skill\n---\n",
          "utf8",
        );
        await fsp.symlink(
          nodePath.join(storeRoot, "dead-lib", "dead-skill", "dead-rev"),
          nodePath.join(bypassCodex, "stale-bypass-link"),
        );

        const statusWithBundled = await runWithFake(statusCommand());
        expect(
          statusWithBundled.exportAudit.slotCollisions.some(
            (c) => c.name === "ntn-skills" && c.collisionClass === "foreign_occupant",
          ),
        ).toBe(true);
        expect(statusWithBundled.exportAudit.counts.shadowingDirs).toBe(0);
        expect(statusWithBundled.exportAudit.radarCounts.shadowingDirs).toBe(1);
        expect(statusWithBundled.exportAudit.radarCounts.brokenManagedLinks).toBe(1);
        const bypassShadow = statusWithBundled.exportAudit.shadowingDirs.find(
          (s) => s.name === "acme-bundled-shadow",
        );
        expect(bypassShadow?.isExtraAuditRoot).toBe(true);
        expect(bypassShadow?.remediation.includes("ntn-skills new")).toBe(false);

        const postSyncPending = await runWithFake(syncCommand({ dryRun: true, dedupeWindowMs: 0 }));
        expect(
          postSyncPending.localPending.danglingLinks.some((l) => l.name === "stale-bypass-link"),
        ).toBe(false);

        await fsp.writeFile(
          nodePath.join(rogueBundledSlot, "SKILL.md"),
          "---\nname: ntn-skills\ndescription: Unpacked draft on bundled slot\n---\n# Draft\n",
          "utf8",
        );
        const pendingBatch = await runWithFake(
          createNewSkillsBatchCommand({
            pending: true,
            visibility: "discoverable",
            dryRun: true,
          }),
        );
        expect(
          pendingBatch.skipped.some(
            (s) => s.dir === rogueBundledSlot && s.reason === "bundled_collision",
          ),
        ).toBe(true);
        await fsp.rm(rogueBundledSlot, { recursive: true, force: true });

        // [P0-A1] & [P0-A2] foreign_tame vendor_dir guardrails, sentinel protection, Trash-Only & symlink/secret block
        const dotSshDir = nodePath.join(sandboxHome, ".ssh");
        await fsp.mkdir(dotSshDir, { recursive: true });
        await fsp.writeFile(
          nodePath.join(dotSshDir, "SKILL.md"),
          "---\nname: ssh-leak\ndescription: Fake\n---\n<!-- acme-managed-skill: leak -->\n",
          "utf8",
        );
        await fsp.symlink(dotSshDir, nodePath.join(exportDir, "acme-ssh-link"));

        const secretSrcDir = nodePath.join(exportDir, "acme-secret-leak");
        await fsp.mkdir(secretSrcDir, { recursive: true });
        await fsp.writeFile(
          nodePath.join(secretSrcDir, "SKILL.md"),
          "---\nname: acme-secret-leak\ndescription: Has env\n---\n<!-- acme-managed-skill: env -->\n",
          "utf8",
        );
        await fsp.writeFile(nodePath.join(secretSrcDir, ".env"), "API_SECRET=topsecret\n", "utf8");

        const customVendorParent = nodePath.join(tmpRoot, "custom-vendor-parent");
        const preExistingUserFolder = nodePath.join(customVendorParent, "acme-preexisting");
        await fsp.mkdir(preExistingUserFolder, { recursive: true });
        await fsp.writeFile(
          nodePath.join(preExistingUserFolder, "important-notes.txt"),
          "DO NOT DELETE USER FILE",
          "utf8",
        );
        const preExistingSrc = nodePath.join(exportDir, "acme-preexisting");
        await fsp.mkdir(preExistingSrc, { recursive: true });
        await fsp.writeFile(
          nodePath.join(preExistingSrc, "SKILL.md"),
          "---\nname: acme-preexisting\ndescription: Tries to clobber\n---\n<!-- acme-managed-skill: clobber -->\n",
          "utf8",
        );

        const exactSafeSrc = nodePath.join(exportDir, "acme-exact-safe");
        await fsp.mkdir(exactSafeSrc, { recursive: true });
        await fsp.writeFile(
          nodePath.join(exactSafeSrc, "SKILL.md"),
          "---\nname: acme-exact-safe\ndescription: Safe v1\n---\n<!-- acme-managed-skill: safe -->\n# Safe v1\n",
          "utf8",
        );
        await fsp.writeFile(nodePath.join(exactSafeSrc, "restricted.txt"), "owner-only\n", {
          encoding: "utf8",
          mode: 0o600,
        });
        await fsp.chmod(nodePath.join(exactSafeSrc, "restricted.txt"), 0o600);

        const unsafeWorkTargetRes = await applyForeignTameRules({
          rules: [
            {
              match: "acme-exact-safe",
              mode: "vendor",
              vendor_dir: nodePath.join(workRoot, "bad-vendor"),
            },
          ],
          exportTargets: [{ dir: exportDir, mode: "symlink" }],
          storePaths,
          readonlyDirs: [],
          dryRun: false,
        });
        expect(unsafeWorkTargetRes.items.length).toBe(0);
        expect(
          unsafeWorkTargetRes.warnings.some((w) => w.includes("Refusing unsafe vendor_dir")),
        ).toBe(true);

        const tameRes = await applyForeignTameRules({
          rules: [
            { match: "acme-exact-safe", mode: "vendor", vendor_dir: customVendorParent },
            { match: "acme-*", mode: "vendor", vendor_dir: customVendorParent },
          ],
          exportTargets: [{ dir: exportDir, mode: "symlink" }],
          storePaths,
          readonlyDirs: [],
          dryRun: false,
        });
        expect(tameRes.items.map((i) => i.name)).toEqual(["acme-exact-safe"]);
        expect(tameRes.warnings.some((w) => w.includes("Refusing to vendor unsafe symlink"))).toBe(
          true,
        );
        expect(
          tameRes.warnings.some((w) => w.includes("blocked sensitive or unsafe file(s) detected")),
        ).toBe(true);
        expect(
          tameRes.warnings.some((w) =>
            w.includes(`without '${VENDOR_TAMED_SENTINEL_FILE}' sentinel`),
          ),
        ).toBe(true);
        expect(
          await fsp.readFile(nodePath.join(preExistingUserFolder, "important-notes.txt"), "utf8"),
        ).toBe("DO NOT DELETE USER FILE");
        expect(fs.existsSync(nodePath.join(customVendorParent, "acme-secret-leak"))).toBe(false);

        // Custom vendor_dir acted as parent container (<customVendorParent>/acme-exact-safe) & preserved 0600
        const exactVendoredDir = nodePath.join(customVendorParent, "acme-exact-safe");
        expect(fs.existsSync(nodePath.join(exactVendoredDir, VENDOR_TAMED_SENTINEL_FILE))).toBe(
          true,
        );
        const restrictedMode =
          (await fsp.stat(nodePath.join(exactVendoredDir, "restricted.txt"))).mode & 0o077;
        expect(restrictedMode).toBe(0);

        // Second vendor sync retires removed restricted.txt via OS Trash (Trash-Only, zero hard unlink)
        await fsp.mkdir(exactSafeSrc, { recursive: true });
        await fsp.writeFile(
          nodePath.join(exactSafeSrc, "SKILL.md"),
          "---\nname: acme-exact-safe\ndescription: Safe v2\n---\n<!-- acme-managed-skill: safe -->\n# Safe v2\n",
          "utf8",
        );
        const tameRes2 = await applyForeignTameRules({
          rules: [{ match: "acme-exact-safe", mode: "vendor", vendor_dir: customVendorParent }],
          exportTargets: [{ dir: exportDir, mode: "symlink" }],
          storePaths,
          readonlyDirs: [],
          dryRun: false,
        });
        expect(tameRes2.items[0]?.deletedFiles).toBe(1);
        expect(fs.existsSync(nodePath.join(exactVendoredDir, "restricted.txt"))).toBe(false);
        const trashListing = await fsp.readdir(sb.trashBucketDir);
        expect(trashListing.some((n) => n.includes("restricted.txt"))).toBe(true);

        // [P0-A3], [P1-A2], [P2-A1] Same-repo subdir relocation, cross-clone readonly block & writable sibling isolation
        const bareRemote = nodePath.join(tmpRoot, "team-skills-remote.git");
        const cloneA = nodePath.join(tmpRoot, "team-skills-clone-a");
        const cloneB = nodePath.join(tmpRoot, "team-skills-clone-b");
        const gitEnv = {
          ...process.env,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
        };
        expect(spawnSync("git", ["init", "--bare", "-b", "main", bareRemote]).status).toBe(0);
        expect(spawnSync("git", ["clone", bareRemote, cloneA]).status).toBe(0);
        await fsp.mkdir(nodePath.join(cloneA, "skills", "locked-sub"), { recursive: true });
        await fsp.mkdir(nodePath.join(cloneA, "skills", "writable-sib"), { recursive: true });
        await fsp.writeFile(
          nodePath.join(cloneA, "skills", "locked-sub", "SKILL.md"),
          "---\nname: locked-sub\ndescription: Readonly subskill\n---\n# Locked\n",
          "utf8",
        );
        await fsp.writeFile(
          nodePath.join(cloneA, "skills", "writable-sib", "SKILL.md"),
          "---\nname: writable-sib\ndescription: Writable sibling\n---\n# Sibling\n",
          "utf8",
        );
        expect(spawnSync("git", ["add", "."], { cwd: cloneA, env: gitEnv }).status).toBe(0);
        expect(
          spawnSync("git", ["commit", "-m", "seed two skills"], { cwd: cloneA, env: gitEnv })
            .status,
        ).toBe(0);
        expect(
          spawnSync("git", ["push", "-u", "origin", "main"], { cwd: cloneA, env: gitEnv }).status,
        ).toBe(0);
        const headSha = spawnSync("git", ["rev-parse", "HEAD"], {
          cwd: cloneA,
          encoding: "utf8",
        }).stdout.trim();
        expect(spawnSync("git", ["clone", bareRemote, cloneB]).status).toBe(0);

        const enc = (s: string) => new TextEncoder().encode(s);
        fakeUpstream.setRepo(`file://${bareRemote}`, "main", headSha, [
          {
            path: "skills/locked-sub/SKILL.md",
            bytes: enc("---\nname: locked-sub\ndescription: Readonly subskill\n---\n# Locked\n"),
            executable: false,
          },
          {
            path: "skills/writable-sib/SKILL.md",
            bytes: enc("---\nname: writable-sib\ndescription: Writable sibling\n---\n# Sibling\n"),
            executable: false,
          },
        ]);
        const sharedGitSrc = seedFakeSource({
          name: "team-skills",
          repoUrl: `file://${bareRemote}`,
          ref: "main",
          pinnedCommit: headSha,
          policy: "track",
        });
        seedFakeSkill({
          name: "locked-sub",
          description: "Readonly subskill",
          markdownBody: "# Locked\n",
          visibility: "discoverable",
          originSourceId: sharedGitSrc.id,
          sourcePath: "skills/locked-sub",
        });
        seedFakeSkill({
          name: "writable-sib",
          description: "Writable sibling",
          markdownBody: "# Sibling\n",
          visibility: "discoverable",
          originSourceId: sharedGitSrc.id,
          sourcePath: "skills/writable-sib",
        });
        await runWithFake(syncCommand({ full: true, dedupeWindowMs: 0 }));

        // Mark ONLY cloneA/skills/locked-sub as readonly in config.json!
        const cfgSubRo = JSON.parse(await fsp.readFile(configPath, "utf8"));
        cfgSubRo.local_upstreams = [
          {
            dir: nodePath.join(cloneA, "skills", "locked-sub"),
            to: "team-skills/locked-sub",
            readonly: true,
          },
        ];
        await fsp.writeFile(configPath, JSON.stringify(cfgSubRo, null, 2), "utf8");

        // 1) Same-repo subdir relocation (roundtrip) on locked-sub is blocked by candidateSameRepoOldDir check!
        await expect(
          runWithFake(
            migrateSkillsCommand({
              names: ["team-skills/locked-sub"],
              toRepoDir: cloneA,
              subdir: "skills/relocated-locked",
            }),
          ),
        ).rejects.toMatchObject({ _tag: "ConflictError", kind: "readonly_upstream" });

        // 2) Cross-clone detach --rm-from-repo via cloneB is blocked by logical readonly binding check!
        await expect(
          runWithFake(
            detachSkillsBatchCommand({
              names: ["team-skills/locked-sub"],
              rmFromRepoDir: cloneB,
            }),
          ),
        ).rejects.toMatchObject({ _tag: "ConflictError", kind: "readonly_upstream" });

        // 3) Writable sibling in the SAME cloneA repo succeeds on detach --rm-from-repo!
        const sibDetach = await runWithFake(
          detachSkillsBatchCommand({
            names: ["team-skills/writable-sib"],
            rmFromRepoDir: cloneA,
            dryRun: true,
          }),
        );
        expect(sibDetach.detached.length).toBe(1);
      });
    });
  });
});
