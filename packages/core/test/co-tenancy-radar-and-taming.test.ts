import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as nodePath from "node:path";
import {
  type ConflictError,
  TEST_LIBRARY_ID,
  attachSkillsBatchCommand,
  createNewSkillCommand,
  createNewSkillsBatchCommand,
  detachSkillsBatchCommand,
  detectExternalManagedFingerprint,
  doctorCommand,
  exportCommand,
  initLibraryCommand,
  loadSkillCommand,
  matchesAnySimpleGlob,
  matchesSimpleGlob,
  migrateSkillsCommand,
  pushOverwriteDirectoryCommand,
  removeSkillsBatchCommand,
  resolveBypassHostAuditDirs,
  resolveOwnedRepoCheckoutForSource,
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
});
