import { describe, expect, test } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as nodePath from "node:path";
import { fileURLToPath } from "node:url";
import { Effect } from "effect";
import {
  type RepoSourceFile,
  auditCliCommandExecutableParity,
  auditPublicRepoHygiene,
  auditSourceArchitectureInvariants,
} from "../../../scripts/governance-rules.ts";
import {
  StorePort,
  TEST_LIBRARY_ID,
  addSourceCommand,
  exportCommand,
  findSkillOrFail,
  formatCatalogEntryQualifiedName,
  formatQualifiedSkillCandidate,
  initLibraryCommand,
  isSkillAndSourceEnabled,
  loadSkillCommand,
  resolveUniqueCatalogEntryOrFail,
  setSkillMetaCommand,
  syncCommand,
} from "../src/core.public.ts";
import { withCoreSandbox } from "./test-harness.ts";

const repoRoot = nodePath.resolve(nodePath.dirname(fileURLToPath(import.meta.url)), "../../..");

function collectTsSources(relDir: string): RepoSourceFile[] {
  const abs = nodePath.join(repoRoot, relDir);
  const out: RepoSourceFile[] = [];
  for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
    if (e.name === "node_modules" || e.name === "dist") continue;
    const nextRel = `${relDir}/${e.name}`;
    if (e.isDirectory()) out.push(...collectTsSources(nextRel));
    else if (e.isFile() && e.name.endsWith(".ts")) {
      out.push({
        relPath: nextRel,
        content: fs.readFileSync(nodePath.join(repoRoot, nextRel), "utf8"),
      });
    }
  }
  return out;
}

describe("Mechanical architecture, safety & desensitization invariants (able-to-fail proofs)", () => {
  test("1. Live monorepo source files satisfy all static architecture & barrel invariants", () => {
    const files = [
      ...collectTsSources("packages/core/src"),
      ...collectTsSources("packages/cli/src"),
      ...collectTsSources("packages/pi-extension/src"),
    ];
    const corePkgRaw = fs.readFileSync(
      nodePath.join(repoRoot, "packages/core/package.json"),
      "utf8",
    );
    expect(auditSourceArchitectureInvariants(files, corePkgRaw)).toEqual([]);
  });

  test("2. Negative fault-injection: rejects raw fs.rm/unlink, ctx.hasUI, bunfs argv[1], barrel bypass & wall-clock setTimeout with S2 remediation hints", () => {
    const violations = auditSourceArchitectureInvariants(
      [
        {
          relPath: "packages/core/src/edit/edit-engine.ts",
          content: [
            'import { rm } from "node:fs/promises";',
            "await rm(workdir, { recursive: true });",
            "await fs.promises.rm(workdir, { recursive: true });",
            "execSync(`rm -rf ${workdir}`);",
            "globalThis.setTimeout(() => {}, 50);",
          ].join("\n"),
        },
        {
          relPath: "packages/pi-extension/src/index.ts",
          content: [
            "const { hasUI } = ctx;",
            'if (ctx["hasUI"] || hasUI) ctx.ui.notify("bad", "info");',
            "const [, scriptEntry] = process.argv;",
            "const bunEntry = Bun.argv[1];",
            "const rawArgs = process.argv;",
            "const entry = fs.realpathSync(rawArgs[0]!);",
          ].join("\n"),
        },
        {
          relPath: "packages/cli/src/main.ts",
          content: [
            'import { syncCommand } from "../../core/src/sync/sync-engine.ts";',
            'const deepUrl = new URL("../../core/src/core.public.ts", import.meta.url);',
          ].join("\n"),
        },
        {
          relPath: "packages/core/src/index.ts",
          content: 'export * from "./core.public.ts";\n',
        },
        {
          relPath: "packages/core/src/sync/sync-engine.ts",
          content: [
            "function formatQualifiedCatalogCandidate(name: string) { return name; }",
            "const qualifiedEntryLabel = (name: string) => name;",
          ].join("\n"),
        },
      ],
      JSON.stringify({ exports: { ".": "./src/index.ts" } }),
    );

    expect(violations.filter((v) => v.includes("[no-raw-unlink-or-rm]")).length).toBe(4);
    expect(violations.some((v) => v.includes("moveToSystemTrash"))).toBe(true);
    expect(violations.some((v) => v.includes("[no-wall-clock-timeout]"))).toBe(true);
    expect(violations.filter((v) => v.includes("[no-ctx-has-ui]")).length).toBe(2);
    expect(violations.some((v) => v.includes('ctx.mode === "tui"'))).toBe(true);
    expect(violations.filter((v) => v.includes("[no-bunfs-argv1]")).length).toBe(3);
    expect(violations.filter((v) => v.includes("[sole-core-public-barrel]")).length).toBe(2);
    expect(
      violations.filter((v) => v.includes("[single-domain-qualified-candidate-formatter]")).length,
    ).toBe(2);
    expect(violations.some((v) => v.includes("packages/core/src/index.ts"))).toBe(true);
    expect(violations.some((v) => v.includes("sole package barrel"))).toBe(true);

    const cleanAstControl = auditSourceArchitectureInvariants([
      {
        relPath: "packages/cli/src/bin.ts",
        content: [
          "// https://example.com//not-a-comment",
          'const msg = "Never call setTimeout() or fs.rm() or rm -rf or ctx.hasUI";',
          "const args = process.argv.slice(2);",
        ].join("\n"),
      },
    ]);
    expect(cleanAstControl).toEqual([]);
  });

  test("3. Negative fault-injection: rejects unsound Effect overloads omitting error union members & unexported public *Command *Options types", () => {
    const overloadAndBarrelViolations = auditSourceArchitectureInvariants([
      {
        relPath: "packages/core/src/edit/edit-engine.ts",
        content: [
          "const INLINE_CODE_RE = /(`+)[^`]+\\1/g;",
          "export interface CleanWorkdirsOptions {",
          "  readonly olderThanDays?: number;",
          "  readonly skill?: string;",
          "  readonly dryRun?: boolean;",
          "}",
          "export interface UpstreamCommandOptions {",
          "  readonly apply?: boolean;",
          "}",
          "export function cleanWorkdirsCommand(",
          "  olderThanDays?: number,",
          "): Effect.Effect<ReadonlyArray<string>, StoreError, StorePort>;",
          "export function cleanWorkdirsCommand(",
          "  options: CleanWorkdirsOptions,",
          "): Effect.Effect<ReadonlyArray<string>, (StoreError | ValidationError), StorePort>;",
          "export function cleanWorkdirsCommand(",
          "  input: number | CleanWorkdirsOptions = 7,",
          "): Effect.Effect<ReadonlyArray<string>, (StoreError | ValidationError), StorePort> {",
          "  return undefined as never;",
          "}",
          "export function upstreamCheckOrApplyCommand(",
          "  options: UpstreamCommandOptions,",
          "): Effect.Effect<void, StoreError, StorePort> {",
          "  return undefined as never;",
          "}",
        ].join("\n"),
      },
      {
        relPath: "packages/core/src/sync/pack.ts",
        content: [
          "export interface PackSkillOptions {",
          "  readonly format?: string;",
          "}",
          "export function packSkillCommand(",
          "  opts: PackSkillOptions,",
          "): Effect.Effect<void, StoreError, StorePort> {",
          "  return undefined as never;",
          "}",
        ].join("\n"),
      },
      {
        relPath: "packages/core/src/sync/sync-engine.ts",
        content: [
          "export interface ExportCommandOptions {",
          "  readonly dryRun?: boolean;",
          "}",
          "export function exportCommand(",
          "  opts: ExportCommandOptions,",
          "): Effect.Effect<void, StoreError, StorePort> {",
          "  return undefined as never;",
          "}",
        ].join("\n"),
      },
      {
        relPath: "packages/core/src/core.public.ts",
        content: [
          'export { cleanWorkdirsCommand, upstreamCheckOrApplyCommand } from "./edit/edit-engine.js";',
          'export { packSkillCommand } from "./sync/pack";',
          'export { exportCommand } from "./sync/sync-engine.ts";',
        ].join("\n"),
      },
    ]);

    expect(
      overloadAndBarrelViolations.some(
        (v) =>
          v.includes("[no-unsound-effect-overload]") &&
          v.includes("cleanWorkdirsCommand") &&
          v.includes("ValidationError"),
      ),
    ).toBe(true);
    expect(
      overloadAndBarrelViolations.some(
        (v) =>
          v.includes("[public-command-options-exported]") &&
          v.includes("CleanWorkdirsOptions") &&
          v.includes("cleanWorkdirsCommand"),
      ),
    ).toBe(true);
    expect(
      overloadAndBarrelViolations.some(
        (v) =>
          v.includes("[public-command-options-exported]") &&
          v.includes("UpstreamCommandOptions") &&
          v.includes("upstreamCheckOrApplyCommand"),
      ),
    ).toBe(true);
    expect(
      overloadAndBarrelViolations.some(
        (v) =>
          v.includes("[public-command-options-exported]") &&
          v.includes("PackSkillOptions") &&
          v.includes("packSkillCommand"),
      ),
    ).toBe(true);
    expect(
      overloadAndBarrelViolations.some(
        (v) =>
          v.includes("[public-command-options-exported]") &&
          v.includes("ExportCommandOptions") &&
          v.includes("exportCommand"),
      ),
    ).toBe(true);

    const cleanPass = auditSourceArchitectureInvariants([
      {
        relPath: "packages/core/src/edit/edit-engine.ts",
        content: [
          "export interface CleanWorkdirsOptions { readonly olderThanDays?: number; }",
          "export function cleanWorkdirsCommand(olderThanDays?: number): Effect.Effect<ReadonlyArray<string>, StoreError | ValidationError, StorePort>;",
          "export function cleanWorkdirsCommand(options: CleanWorkdirsOptions): Effect.Effect<ReadonlyArray<string>, StoreError | ValidationError, StorePort>;",
          "export function cleanWorkdirsCommand(input: number | CleanWorkdirsOptions = 7): Effect.Effect<ReadonlyArray<string>, StoreError | ValidationError, StorePort> {",
          "  return undefined as never;",
          "}",
        ].join("\n"),
      },
      {
        relPath: "packages/core/src/core.public.ts",
        content:
          'export { type CleanWorkdirsOptions, cleanWorkdirsCommand } from "./edit/edit-engine.ts";\n',
      },
    ]);
    expect(cleanPass).toEqual([]);
  });

  test("4. Negative fault-injection: public-repo hygiene blocks private Tailnet domains, host labels & unmapped CLI subcommands", () => {
    const tailnetSample = ["https://git-box", "tail0000a1", "ts", "net/org/repo.git"].join(".");
    const hostSample = "synth-workstation-alpha";
    const shortOrgSample = "SYNTHORG";
    const shortHostSample = "box0";
    const syntheticUuid = "12345678-9abc-4def-8123-456789abcdef";
    const syntheticDashless = syntheticUuid.replaceAll("-", "");
    const sha = (s: string) => crypto.createHash("sha256").update(s.toLowerCase()).digest("hex");
    const leakErrors = auditPublicRepoHygiene(
      [
        {
          relPath: "packages/core/test/sample.test.ts",
          content: [
            `const url = "${tailnetSample}";`,
            `const host = "${hostSample}";`,
            `const org = "${shortOrgSample}";`,
            `const node = "${shortHostSample}";`,
            `const rawId = "${syntheticDashless}";`,
            `const notionUrl = "https://www.notion.so/Team-Library-${syntheticDashless}";`,
          ].join("\n"),
        },
      ],
      [sha(hostSample), sha(shortOrgSample), sha(shortHostSample), sha(syntheticUuid)],
    );
    expect(leakErrors.length).toBe(6);

    const parityFail = auditCliCommandExecutableParity({
      mainTs: 'Command.make("ntn-skills"); Command.make("orphan-subcmd");',
      rootSkillMd: "# Manual without the new subcommand\n",
      cliTestsCorpus: '// invokeCli(["orphan-subcmd"]);\ninvokeCli(["status"]);',
    });
    expect(
      parityFail.errors.some((e) =>
        e.includes("CLI command 'orphan-subcmd' is missing from skills/ntn-skills/SKILL.md"),
      ),
    ).toBe(true);
    expect(
      parityFail.errors.some((e) =>
        e.includes("CLI command 'orphan-subcmd' has no executable CLI test invocation"),
      ),
    ).toBe(true);
  });

  test("5. Shared domain disambiguation, fail-closed multi-source load, details/hints & cross-profile by-source retention", async () => {
    await withCoreSandbox(async (sb) => {
      const { homeDir, exportDir, fakeUpstream, runWithFake } = sb;
      const enc = (s: string) => new TextEncoder().encode(s);

      await runWithFake(
        initLibraryCommand({
          rootPageId: TEST_LIBRARY_ID,
          exportDirs: [exportDir],
          profiles: ["default"],
        }),
      );

      const repoAlpha = "https://github.com/acme/alpha-src.git";
      const repoBeta = "https://github.com/acme/beta-src.git";
      const repoTeam = "https://github.com/acme/team-src.git";
      const sha = "1111111111111111111111111111111111111111";

      fakeUpstream.setRepo(repoAlpha, "main", sha, [
        {
          path: "skills/deploy-kit/SKILL.md",
          bytes: enc('---\nname: "deploy-kit"\ndescription: "Alpha deploy"\n---\n# Alpha Deploy\n'),
          executable: false,
        },
      ]);
      fakeUpstream.setRepo(repoBeta, "main", sha, [
        {
          path: "skills/deploy-kit/SKILL.md",
          bytes: enc('---\nname: "deploy-kit"\ndescription: "Beta deploy"\n---\n# Beta Deploy\n'),
          executable: false,
        },
      ]);
      fakeUpstream.setRepo(repoTeam, "main", sha, [
        {
          path: "skills/deploy-kit/SKILL.md",
          bytes: enc('---\nname: "deploy-kit"\ndescription: "Team deploy"\n---\n# Team Deploy\n'),
          executable: false,
        },
        {
          path: "skills/ops-runbook/SKILL.md",
          bytes: enc('---\nname: "ops-runbook"\ndescription: "Team ops"\n---\n# Team Ops\n'),
          executable: false,
        },
      ]);

      await runWithFake(
        addSourceCommand({
          repoUrl: repoAlpha,
          name: "alpha-src",
          ref: "main",
          visibility: "always",
          profiles: ["default"],
        }),
      );
      await runWithFake(setSkillMetaCommand({ name: "alpha-src/deploy-kit", enable: false }));
      await runWithFake(
        addSourceCommand({
          repoUrl: repoBeta,
          name: "beta-src",
          ref: "main",
          visibility: "manual",
          profiles: ["default"],
        }),
      );
      await runWithFake(setSkillMetaCommand({ name: "beta-src/deploy-kit", enable: false }));
      await runWithFake(
        addSourceCommand({
          repoUrl: repoTeam,
          name: "team-src",
          ref: "main",
          visibility: "always",
          profiles: ["team"],
        }),
      );
      await runWithFake(
        setSkillMetaCommand({
          names: ["alpha-src/deploy-kit", "beta-src/deploy-kit"],
          enable: true,
        }),
      );
      await runWithFake(syncCommand({ full: true, dedupeWindowMs: 0 }));

      const catalog = await runWithFake(
        Effect.gen(function* () {
          const st = yield* StorePort;
          return yield* st.readCatalog();
        }),
      );
      const libState = catalog.libraries[TEST_LIBRARY_ID]!;

      const activeRecords = Object.values(libState.skills).filter((s) =>
        isSkillAndSourceEnabled(s, libState.sources),
      );
      expect(
        activeRecords
          .filter((s) => s.name === "deploy-kit")
          .map((s) => formatQualifiedSkillCandidate(s, libState.sources))
          .sort(),
      ).toEqual(["alpha-src/deploy-kit", "beta-src/deploy-kit", "team-src/deploy-kit"]);
      expect(
        catalog.entries
          .filter((e) => e.name === "deploy-kit")
          .map((e) => formatCatalogEntryQualifiedName(e, true, libState.sources))
          .sort(),
      ).toEqual(["alpha-src/deploy-kit", "beta-src/deploy-kit"]);

      for (const bad of [
        "/deploy-kit",
        "deploy-kit/",
        "$$deploy-kit",
        "alpha-src/deploy-kit/extra",
        "alpha-src/$deploy-kit",
      ]) {
        const editBad = Effect.runSync(Effect.result(findSkillOrFail(libState, bad)));
        expect(editBad._tag).toBe("Failure");
        if (editBad._tag === "Failure") expect(editBad.failure._tag).toBe("ConfigError");

        const loadBad = await runWithFake(
          Effect.result(loadSkillCommand({ name: bad, refresh: true })),
        );
        expect(loadBad._tag).toBe("Failure");
        if (loadBad._tag === "Failure") expect(loadBad.failure._tag).toBe("ConfigError");
      }

      const editAmb = Effect.runSync(Effect.result(findSkillOrFail(libState, "deploy-kit")));
      const catAmb = Effect.runSync(
        Effect.result(
          resolveUniqueCatalogEntryOrFail({
            entries: catalog.entries,
            target: "deploy-kit",
            libraryId: TEST_LIBRARY_ID,
            sourcesRecord: libState.sources,
          }),
        ),
      );
      const loadAmb = await runWithFake(Effect.result(loadSkillCommand({ name: "deploy-kit" })));

      for (const res of [editAmb, catAmb, loadAmb]) {
        expect(res._tag).toBe("Failure");
        if (res._tag === "Failure") {
          expect(res.failure._tag).toBe("ConflictError");
          if (res.failure._tag === "ConflictError") {
            expect(res.failure.kind).toBe("duplicate_name");
            expect(
              res.failure.hints?.some((h) => h.includes('ntn-skills info "alpha-src/deploy-kit"')),
            ).toBe(true);
          }
          expect(res.failure.message).toContain("alpha-src/deploy-kit");
          expect(res.failure.message).toContain("beta-src/deploy-kit");
        }
      }

      expect(fs.existsSync(nodePath.join(homeDir, "by-name", "deploy-kit"))).toBe(false);

      await runWithFake(setSkillMetaCommand({ name: "beta-src/deploy-kit", enable: false }));
      await runWithFake(syncCommand({ full: true, dedupeWindowMs: 0 }));

      const exportSnapshotBefore = (await fsp.readdir(exportDir)).sort();
      const alphaByNameRealBefore = await fsp.realpath(
        nodePath.join(homeDir, "by-name", "deploy-kit"),
      );
      expect(
        await fsp.readFile(nodePath.join(homeDir, "by-name", "deploy-kit", "SKILL.md"), "utf8"),
      ).toContain("# Alpha Deploy");

      const activeLoad = await runWithFake(loadSkillCommand({ name: "deploy-kit" }));
      expect(activeLoad.skillMarkdown).toContain("# Alpha Deploy");
      const globalMutAmb = Effect.runSync(
        Effect.result(
          findSkillOrFail(
            (
              await runWithFake(
                Effect.gen(function* () {
                  const st = yield* StorePort;
                  return yield* st.readCatalog();
                }),
              )
            ).libraries[TEST_LIBRARY_ID]!,
            "deploy-kit",
          ),
        ),
      );
      expect(globalMutAmb._tag).toBe("Failure");
      if (globalMutAmb._tag === "Failure") {
        expect(globalMutAmb.failure.message).toContain("alpha-src/deploy-kit, team-src/deploy-kit");
      }

      const teamCold = await runWithFake(loadSkillCommand({ name: "team-src/deploy-kit" }));
      expect(teamCold.skillMarkdown).toContain("# Team Deploy");
      const teamHot = await runWithFake(loadSkillCommand({ name: "team-src/deploy-kit" }));
      expect(teamHot.storeDir).toBe(teamCold.storeDir);
      const opsLoaded = await runWithFake(loadSkillCommand({ name: "ops-runbook" }));
      expect(opsLoaded.skillMarkdown).toContain("# Team Ops");

      expect(
        await fsp.readFile(
          nodePath.join(homeDir, "by-source", "team-src", "deploy-kit", "SKILL.md"),
          "utf8",
        ),
      ).toContain("# Team Deploy");
      expect(
        await fsp.readFile(
          nodePath.join(homeDir, "by-source", "team-src", "ops-runbook", "SKILL.md"),
          "utf8",
        ),
      ).toContain("# Team Ops");
      expect(await fsp.realpath(nodePath.join(homeDir, "by-name", "deploy-kit"))).toBe(
        alphaByNameRealBefore,
      );
      expect(
        await fsp
          .lstat(nodePath.join(homeDir, "by-name", "ops-runbook"))
          .then(() => true)
          .catch(() => false),
      ).toBe(false);
      expect((await fsp.readdir(exportDir)).sort()).toEqual(exportSnapshotBefore);
      expect(await fsp.readFile(nodePath.join(exportDir, "deploy-kit/SKILL.md"), "utf8")).toContain(
        "# Alpha Deploy",
      );

      await runWithFake(syncCommand({ dedupeWindowMs: 0 }));
      expect(
        await fsp.readFile(
          nodePath.join(homeDir, "by-source", "team-src", "deploy-kit", "SKILL.md"),
          "utf8",
        ),
      ).toContain("# Team Deploy");
      const adhocTeamOut = nodePath.join(homeDir, "adhoc-team-export");
      await runWithFake(exportCommand({ toDir: adhocTeamOut, profile: "team" }));
      expect(await fsp.realpath(nodePath.join(homeDir, "by-name", "deploy-kit"))).toBe(
        alphaByNameRealBefore,
      );
      expect(
        await fsp
          .lstat(nodePath.join(homeDir, "by-name", "ops-runbook"))
          .then(() => true)
          .catch(() => false),
      ).toBe(false);

      await runWithFake(setSkillMetaCommand({ name: "team-src/ops-runbook", enable: false }));
      await runWithFake(syncCommand({ dedupeWindowMs: 0 }));
      expect(
        await fsp
          .lstat(nodePath.join(homeDir, "by-source", "team-src", "ops-runbook"))
          .then(() => true)
          .catch(() => false),
      ).toBe(false);
    });
  });
});
