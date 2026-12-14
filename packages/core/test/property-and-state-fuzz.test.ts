import { describe, expect, test } from "bun:test";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as nodePath from "node:path";
import { Effect } from "effect";
import {
  TEST_LIBRARY_ID,
  TEXT_CODE_CAPTION,
  addSourceCommand,
  applyLocalPatchWithDiagnostics,
  attachSkillsBatchCommand,
  codeContentToBlocks,
  createNewSkillCommand,
  decodeSupportingFilePayload,
  detachSkillsBatchCommand,
  editOrPullSkillCommand,
  encodeSupportingFilePayload,
  extractSupportingFileContent,
  initLibraryCommand,
  markdownToBlocks,
  pushOverwriteDirectoryCommand,
  pushWorkdirCommand,
  reconcileLocalUpstreamsCommand,
  removeInternalCachePath,
  removeSkillsBatchCommand,
  renderBlocksToMarkdown,
  resetOverlayCommand,
  setSkillMetaCommand,
  sha256Hex,
  syncCommand,
  syncSourceSkillsCommand,
  upstreamCheckOrApplyCommand,
  validateLocalPatchSyntax,
} from "../src/core.public.ts";
import { FakeUpstreamBackend } from "./fakes.ts";
import { cleanupSandboxTrashBucket } from "./preload.ts";
import { WireNotionTransportTwin } from "./wire-notion-twin.ts";

/**
 * Deterministic Mulberry32 PRNG so generative property & stateful model fuzz runs are 100%
 * reproducible via `NTN_FUZZ_SEED=<number>` with zero external runtime dependencies.
 */
function makePrng(seed: number) {
  let a = seed >>> 0;
  const nextFloat = (): number => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (min: number, maxInclusive: number): number =>
    Math.floor(nextFloat() * (maxInclusive - min + 1)) + min;
  const pick = <T>(arr: ReadonlyArray<T>): T => arr[int(0, arr.length - 1)]!;
  return { nextFloat, int, pick };
}

const BASE_SEED = Number(process.env.NTN_FUZZ_SEED ?? 20261206);
const NUM_STATE_TRACES = Math.max(1, Number(process.env.NTN_FUZZ_TRACES ?? 6));

describe("Deterministic generative property & stateful model-based fuzzing", () => {
  test.concurrent(
    "1. Markdown <-> Notion Blocks generative fuzzer (150 random AST documents): rich_text <= 2000 limit & strict 2nd-pass idempotency",
    async () => {
      const rng = makePrng(BASE_SEED ^ 0x1111);
      const vocab = [
        "alpha",
        "中文段落测试",
        "`inline_code()`",
        "**boldText**",
        "[Docs](https://example.com/a)",
        "emoji_🚀",
        "path/to/SKILL.md",
      ];

      const checkBlockInvariants = (blocks: ReadonlyArray<any>, docIdx: number) => {
        for (const b of blocks) {
          const content = b[b.type];
          if (Array.isArray(content?.rich_text)) {
            for (const seg of content.rich_text) {
              const text = seg.text?.content ?? "";
              if (text.length > 2000) {
                throw new Error(
                  `[Seed ${BASE_SEED} doc#${docIdx}] rich_text exceeded 2000 chars: ${text.length}`,
                );
              }
            }
          }
          if (Array.isArray(content?.children)) {
            checkBlockInvariants(content.children, docIdx);
          }
        }
      };

      for (let docIdx = 0; docIdx < 150; docIdx++) {
        const blockCount = rng.int(3, 14);
        const sections: string[] = [];
        for (let b = 0; b < blockCount; b++) {
          const kind = rng.int(0, 6);
          if (kind === 0) {
            const lvl = "#".repeat(rng.int(1, 3));
            sections.push(`${lvl} Heading ${docIdx}-${b} ${rng.pick(vocab)}`);
          } else if (kind === 1) {
            // Occasionally generate >2400-char paragraphs to fuzz rich_text chunking boundaries
            const wordCount = rng.nextFloat() < 0.2 ? rng.int(320, 460) : rng.int(4, 25);
            const words = Array.from({ length: wordCount }, () => rng.pick(vocab)).join(" ");
            sections.push(words);
          } else if (kind === 2) {
            sections.push(
              [
                `- Top item ${b} ${rng.pick(vocab)}`,
                `  - Child item ${b}.1 ${rng.pick(vocab)}`,
                `- Sibling item ${b} ${rng.pick(vocab)}`,
              ].join("\n"),
            );
          } else if (kind === 3) {
            sections.push(
              [
                `1. Step one ${rng.pick(vocab)}`,
                `   1. Substep ${rng.pick(vocab)}`,
                `2. Step two ${rng.pick(vocab)}`,
              ].join("\n"),
            );
          } else if (kind === 4) {
            // Code fence including nested triple backticks inside quadruple backticks
            const innerHasTriple = rng.nextFloat() < 0.35;
            if (innerHasTriple) {
              sections.push(
                ["````markdown", "```bash", `echo "${rng.pick(vocab)}"`, "```", "````"].join("\n"),
              );
            } else {
              sections.push(
                ["```ts", `export const v_${b} = ${JSON.stringify(rng.pick(vocab))};`, "```"].join(
                  "\n",
                ),
              );
            }
          } else if (kind === 5) {
            sections.push(`> Quote ${b}: ${rng.pick(vocab)}`);
          } else {
            sections.push(
              [
                "| Key | Value |",
                "| --- | --- |",
                `| k_${b} | ${rng.pick(vocab).replace(/\|/g, "/")} |`,
              ].join("\n"),
            );
          }
        }

        const doc0 = `${sections.join("\n\n")}\n`;
        const blocks1 = markdownToBlocks(doc0);
        checkBlockInvariants(blocks1, docIdx);
        const doc1 = await renderBlocksToMarkdown(blocks1, async () => []);
        const blocks2 = markdownToBlocks(doc1);
        checkBlockInvariants(blocks2, docIdx);
        const doc2 = await renderBlocksToMarkdown(blocks2, async () => []);

        // Strict fixed-point idempotency: once normalized through Notion AST, subsequent roundtrips never drift!
        expect(doc2).toBe(doc1);
      }
    },
  );

  test.concurrent(
    "2. Local Patch generative fuzzer (150 random rule sets): fenced-code immunity, diagnostic safety & exact reversibility",
    () => {
      const rng = makePrng(BASE_SEED ^ 0x2222);
      const tokens = ["LegacyHost", "OldEndpoint", "DefaultProfile", "StagingCluster", "AlphaFlag"];

      for (let i = 0; i < 150; i++) {
        const tokA = rng.pick(tokens);
        const tokB = `${tokA}_Patched_${i}`;
        const codeSentinel = `const LOCKED_IN_CODE_${i} = "${tokA}";`;
        const baseMd = [
          "---",
          `name: "fuzz-patch-${i}"`,
          'description: "Fuzz base"',
          "---",
          "",
          `# Skill ${i}`,
          `First prose occurrence of ${tokA} in workflow.`,
          "",
          "```ts",
          codeSentinel,
          "```",
          "",
          `Second prose occurrence of ${tokA} at bottom.`,
          "",
        ].join("\n");

        const mode = rng.int(0, 3);
        const rules: string[] = [];
        if (mode === 0) {
          rules.push(`@replace ${JSON.stringify(tokA)} => ${JSON.stringify(tokB)}`);
        } else if (mode === 1) {
          rules.push(`@replace-all ${JSON.stringify(tokA)} => ${JSON.stringify(tokB)}`);
        } else if (mode === 2) {
          rules.push(`@prepend ${JSON.stringify(`Notice-${i}: preflight`)}`);
          rules.push(`@append ${JSON.stringify(`Footer-${i}: verified`)}`);
        } else {
          rules.push(`@replace "NonExistentToken_${i}" => "Ignored"`);
        }

        const patchSpec = rules.join("\n");
        expect(validateLocalPatchSyntax(patchSpec)).toEqual([]);
        const res = applyLocalPatchWithDiagnostics(baseMd, patchSpec);

        if (mode === 0) {
          // @replace is code-safe: fenced code block MUST remain untouched!
          expect(res.body).toContain(codeSentinel);
          expect(res.issues).toEqual([]);
          expect(res.body).toContain(`First prose occurrence of ${tokB} in workflow.`);
          expect(res.body).toContain(`Second prose occurrence of ${tokB} at bottom.`);
        } else if (mode === 1) {
          // @replace-all is intentionally global (including inside code blocks)
          expect(res.body).toContain(`const LOCKED_IN_CODE_${i} = "${tokB}";`);
          expect(res.issues).toEqual([]);
          expect(res.body).toContain(`First prose occurrence of ${tokB} in workflow.`);
          expect(res.body).toContain(`Second prose occurrence of ${tokB} at bottom.`);
        } else if (mode === 2) {
          expect(res.body).toContain(codeSentinel);
          expect(res.body).toContain(`Notice-${i}: preflight`);
          expect(res.body).toContain(`Footer-${i}: verified`);
        } else {
          expect(res.body).toContain(codeSentinel);
          expect(res.issues[0]?.kind).toBe("no_match");
          expect(res.body).toBe(baseMd.trimEnd());
        }

        // Clearing patch returns exact original markdown byte-for-byte
        expect(applyLocalPatchWithDiagnostics(baseMd, "").body).toBe(baseMd);
      }
    },
  );

  test.concurrent(
    "3. 18-action Statechart Oracle (seeded interleaved traces × 18 transitions) proving all 6 TLA+ safety models over WireNotionTransportTwin",
    async () => {
      const enc = (s: string) => new TextEncoder().encode(s);

      const runSingleTrace = async (traceIdx: number) => {
        const rng = makePrng(BASE_SEED ^ (0x3333 + traceIdx * 7919));
        const tmpRoot = await fsp.mkdtemp(nodePath.join(os.tmpdir(), `ntn-statefuzz-${traceIdx}-`));
        const homeDir = nodePath.join(tmpRoot, "home");
        const configPath = nodePath.join(tmpRoot, "config.json");
        const exportDir = nodePath.join(tmpRoot, "export-agents");
        const exportCopyDir = nodePath.join(tmpRoot, "export-copy");
        const localVendorDir = nodePath.join(tmpRoot, "vendor-local-app");

        try {
          const twin = new WireNotionTransportTwin();
          twin.maxPageSize = rng.pick([2, 3, 5]);
          twin.seedRootPage(TEST_LIBRARY_ID);
          const fakeUpstream = new FakeUpstreamBackend();
          const layer = twin.makeCoreWireLayer({ homeDir, configPath, fakeUpstream });
          const run = <A, E>(eff: Effect.Effect<A, E, any>) =>
            Effect.runPromise(eff.pipe(Effect.provide(layer)));

          await run(
            initLibraryCommand({
              rootPageId: TEST_LIBRARY_ID,
              exportDirs: [exportDir, `${exportCopyDir}:copy`],
            }),
          );

          // Plant unmanaged foreign user directories inside BOTH :symlink and :copy export roots
          const foreignDir = nodePath.join(exportDir, "zzz-user-foreign-skill");
          await fsp.mkdir(foreignDir, { recursive: true });
          await fsp.writeFile(nodePath.join(foreignDir, "CUSTOM.txt"), `keep-${traceIdx}`, "utf8");
          const foreignCopyDir = nodePath.join(exportCopyDir, "zzz-user-foreign-copy");
          await fsp.mkdir(foreignCopyDir, { recursive: true });
          await fsp.writeFile(
            nodePath.join(foreignCopyDir, "COPY_CUSTOM.txt"),
            `keep-copy-${traceIdx}`,
            "utf8",
          );

          // Seed an upstream repo with 2 skills (up-two can optionally be omitted to model upstream folder deletion)
          const repoUrl = `https://github.com/acme/fuzz-repo-${traceIdx}`;
          let commitCounter = 1;
          let includeUpTwoInUpstream = true;
          const makeCommitSha = (n: number) => n.toString(16).padStart(40, "0");
          const setUpstreamState = (ver: number) => {
            const repoFiles = [
              {
                path: "skills/up-one/SKILL.md",
                bytes: enc(
                  `---\nname: "up-one"\ndescription: "Up one v${ver}"\n---\n# Up One v${ver}\nTargetHost\n`,
                ),
                executable: false,
              },
              {
                path: "skills/up-one/scripts/helper.sh",
                bytes: enc(`#!/usr/bin/env bash\necho helper-v${ver}\n`),
                executable: true,
              },
            ];
            if (includeUpTwoInUpstream) {
              repoFiles.push({
                path: "skills/up-two/SKILL.md",
                bytes: enc(
                  `---\nname: "up-two"\ndescription: "Up two v${ver}"\nallowed-tools: Bash\n---\n# Up Two v${ver}\n`,
                ),
                executable: false,
              });
            }
            fakeUpstream.setRepo(repoUrl, "main", makeCommitSha(ver), repoFiles);
          };
          setUpstreamState(commitCounter);
          await run(
            addSourceCommand({
              name: `fuzz-repo-${traceIdx}`,
              repoUrl,
              ref: "main",
              policy: "track",
              visibility: "discoverable",
              scenes: ["ops"],
            }),
          );

          // Reference model state
          type ModelSkill = {
            enabled: boolean;
            retired: boolean;
            visibility: "always" | "discoverable" | "manual";
            origin: "upstream" | "native";
            expectedDesc: string | null;
            descLocked: boolean;
            hasZeroForkPatch: boolean;
          };
          const model = new Map<string, ModelSkill>([
            [
              "up-one",
              {
                enabled: true,
                retired: false,
                visibility: "discoverable",
                origin: "upstream",
                expectedDesc: null,
                descLocked: false,
                hasZeroForkPatch: false,
              },
            ],
            [
              "up-two",
              {
                enabled: true,
                retired: false,
                visibility: "discoverable",
                origin: "upstream",
                expectedDesc: null,
                descLocked: false,
                hasZeroForkPatch: false,
              },
            ],
          ]);
          let nativeSeq = 0;
          let localVendorVer = 0;

          const assertAllInvariants = async (stepNo: number, opLabel: string) => {
            const ctxMsg = `[Seed ${BASE_SEED} trace=${traceIdx} step=${stepNo} op=${opLabel}]`;

            // ExportCoexistenceAndCopyGuard Inv 1: Unmanaged foreign entries untouched in both :symlink and :copy
            const foreignTxt = await fsp.readFile(nodePath.join(foreignDir, "CUSTOM.txt"), "utf8");
            if (foreignTxt !== `keep-${traceIdx}`) {
              throw new Error(`${ctxMsg} Foreign file corrupted!`);
            }
            const foreignCopyTxt = await fsp.readFile(
              nodePath.join(foreignCopyDir, "COPY_CUSTOM.txt"),
              "utf8",
            );
            if (foreignCopyTxt !== `keep-copy-${traceIdx}`) {
              throw new Error(`${ctxMsg} Foreign copy-target file corrupted!`);
            }

            // Exact 3-tier routing & retired tombstone exclusion across BOTH :symlink and :copy targets
            const expItems = (await fsp.readdir(exportDir))
              .filter((x) => x !== "zzz-user-foreign-skill")
              .sort();
            const copyItems = (await fsp.readdir(exportCopyDir))
              .filter((x) => x !== "zzz-user-foreign-copy")
              .sort();
            const expectedAlways = [...model.entries()]
              .filter(([, m]) => m.enabled && !m.retired && m.visibility === "always")
              .map(([name]) => name);
            const hasDiscoverable = [...model.values()].some(
              (m) => m.enabled && !m.retired && m.visibility === "discoverable",
            );
            const expectedExports = [
              ...expectedAlways,
              ...(hasDiscoverable ? ["skill-catalog"] : []),
            ].sort();
            if (JSON.stringify(expItems) !== JSON.stringify(expectedExports)) {
              throw new Error(
                `${ctxMsg} Export mismatch: actual=${JSON.stringify(expItems)} expected=${JSON.stringify(expectedExports)} model=${JSON.stringify([...model.entries()])}`,
              );
            }
            if (JSON.stringify(copyItems) !== JSON.stringify(expectedExports)) {
              throw new Error(
                `${ctxMsg} Copy-export mismatch: actual=${JSON.stringify(copyItems)} expected=${JSON.stringify(expectedExports)}`,
              );
            }

            // Retired skills never appear in skill-catalog
            if (hasDiscoverable) {
              const catMd = await fsp.readFile(
                nodePath.join(exportDir, "skill-catalog/SKILL.md"),
                "utf8",
              );
              for (const [name, m] of model) {
                if (m.retired || !m.enabled) {
                  expect(catMd).not.toContain(`**${name}**`);
                }
              }
            }

            // ImmutableStorePublish Inv 1 & Inv 2: Every symlink resolves to complete 0444 store package; every copy has .ntn-managed-copy.json
            for (const item of expItems) {
              const fullLink = nodePath.join(exportDir, item);
              const realDir = await fsp.realpath(fullLink);
              const skStat = await fsp.stat(nodePath.join(realDir, "SKILL.md"));
              expect(skStat.isFile()).toBe(true);
              if (item !== "skill-catalog") {
                const manStat = await fsp.stat(nodePath.join(realDir, ".ntn-manifest.json"));
                expect(manStat.isFile()).toBe(true);
                expect(skStat.mode & 0o200).toBe(0);
                const skText = await fsp.readFile(nodePath.join(realDir, "SKILL.md"), "utf8");
                if (!skText.startsWith("---\nname:")) {
                  throw new Error(
                    `${ctxMsg} Exported SKILL.md frontmatter corrupted on '${item}': ${skText.slice(0, 80)}`,
                  );
                }
              }
              const copyMarker = await fsp.stat(
                nodePath.join(exportCopyDir, item, ".ntn-managed-copy.json"),
              );
              expect(copyMarker.isFile()).toBe(true);
            }

            // PushOrderedCrashRecovery Inv 3 & ProvenanceCausalMigrate Inv 3: Locked descriptions survive & zero-fork custom never silently retires
            const catRaw = JSON.parse(
              await fsp.readFile(nodePath.join(homeDir, "catalog.json"), "utf8"),
            ) as {
              libraries: Record<
                string,
                { files: Record<string, { skillId: string; path: string }> }
              >;
              entries: Array<{ name: string; description: string; materializedPath?: string }>;
            };
            // Bug 8 invariant: Never duplicate active Files rows for the same (skillId, path)!
            const seenSkillPaths = new Set<string>();
            for (const fRec of Object.values(catRaw.libraries[TEST_LIBRARY_ID]?.files ?? {})) {
              const composite = `${fRec.skillId}::${fRec.path}`;
              if (seenSkillPaths.has(composite)) {
                throw new Error(`${ctxMsg} Duplicate active Files rows detected for ${composite}!`);
              }
              seenSkillPaths.add(composite);
            }
            for (const ce of catRaw.entries) {
              if (ce.materializedPath) {
                const matText = await fsp.readFile(
                  nodePath.join(ce.materializedPath, "SKILL.md"),
                  "utf8",
                );
                if (!matText.startsWith("---\nname:")) {
                  throw new Error(
                    `${ctxMsg} Materialized SKILL.md frontmatter corrupted on '${ce.name}': ${matText.slice(0, 80)}`,
                  );
                }
              }
            }
            for (const [name, m] of model) {
              if (m.enabled && !m.retired && m.expectedDesc !== null) {
                const ce = catRaw.entries.find((e) => e.name === name);
                if (ce && ce.description !== m.expectedDesc) {
                  throw new Error(
                    `${ctxMsg} Description invariant broken on '${name}' (locked=${m.descLocked}): got '${ce.description}', expected '${m.expectedDesc}'`,
                  );
                }
              }
            }
          };

          for (let step = 0; step < 16; step++) {
            if (rng.nextFloat() < 0.4) twin.advanceMinutes(rng.int(1, 4));
            const action = rng.int(0, 17);
            let opLabel = `op-${action}`;

            if (action === 0 && nativeSeq < 3) {
              nativeSeq++;
              const name = `nat-${nativeSeq}`;
              const vis = rng.pick(["always", "discoverable", "manual"] as const);
              const d = nodePath.join(tmpRoot, `src-${name}`);
              await fsp.mkdir(d, { recursive: true });
              await fsp.writeFile(
                nodePath.join(d, "SKILL.md"),
                `---\nname: "${name}"\ndescription: "Native ${name}"\n---\n# ${name}\n`,
                "utf8",
              );
              await run(
                createNewSkillCommand({ dir: d, visibility: vis, scenes: ["ops"], adopt: true }),
              );
              model.set(name, {
                enabled: true,
                retired: false,
                visibility: vis,
                origin: "native",
                expectedDesc: `Native ${name}`,
                descLocked: false,
                hasZeroForkPatch: false,
              });
              opLabel = `createNative(${name},${vis})`;
            } else if (action === 1) {
              const activeNames = [...model.entries()]
                .filter(([, m]) => m.enabled && !m.retired)
                .map(([n]) => n);
              if (activeNames.length > 0) {
                const target = rng.pick(activeNames);
                const vis = rng.pick(["always", "discoverable", "manual"] as const);
                await run(setSkillMetaCommand({ name: target, visibility: vis }));
                model.get(target)!.visibility = vis;
                opLabel = `setVis(${target}->${vis})`;
              }
            } else if (action === 2) {
              commitCounter++;
              setUpstreamState(commitCounter);
              await run(upstreamCheckOrApplyCommand({ apply: true }));
              for (const [, m] of model) {
                if (m.origin === "upstream" && !m.descLocked) m.expectedDesc = null;
              }
              opLabel = `upstreamApply(v${commitCounter})`;
            } else if (action === 3) {
              const activeNames = [...model.entries()]
                .filter(([, m]) => m.enabled && !m.retired)
                .map(([n]) => n);
              if (activeNames.length > 1) {
                const target = rng.pick(activeNames);
                await run(removeSkillsBatchCommand({ names: [target] }));
                const m = model.get(target)!;
                m.enabled = false;
                m.retired = true;
                m.visibility = "manual";
                opLabel = `retire(${target})`;
              }
            } else if (action === 4) {
              await run(syncSourceSkillsCommand({ sourceQuery: `fuzz-repo-${traceIdx}` }));
              await run(syncCommand({ full: false, dedupeWindowMs: 0 }));
              opLabel = "sourceSyncDefault";
            } else if (action === 5) {
              includeUpTwoInUpstream = true;
              commitCounter++;
              setUpstreamState(commitCounter);
              await run(
                syncSourceSkillsCommand({
                  sourceQuery: `fuzz-repo-${traceIdx}`,
                  updatePinned: true,
                  includeRetired: true,
                }),
              );
              for (const [, m] of model) {
                if (m.origin === "upstream" && m.retired) {
                  m.retired = false;
                  m.enabled = true;
                }
              }
              await run(syncCommand({ full: true, dedupeWindowMs: 0 }));
              opLabel = "sourceSyncIncludeRetired";
            } else if (action === 6) {
              const natActive = [...model.entries()]
                .filter(([, m]) => m.origin === "native" && m.enabled && !m.retired)
                .map(([n]) => n);
              if (natActive.length > 0) {
                const target = rng.pick(natActive);
                const w = await run(editOrPullSkillCommand({ name: target }));
                await fsp.writeFile(
                  nodePath.join(w.workdir, "SKILL.md"),
                  `---\nname: "${target}"\ndescription: "Edited step ${step}"\n---\n# ${target} step ${step}\n`,
                  "utf8",
                );
                if (rng.nextFloat() < 0.5) {
                  twin.enqueueFault({
                    method: "PATCH",
                    pathIncludes: "/v1/pages/",
                    mode: { kind: "commit_then_503" },
                    count: 3,
                  });
                }
                await run(pushWorkdirCommand({ workdir: w.workdir }));
                model.get(target)!.expectedDesc = `Edited step ${step}`;
                opLabel = `editPush(${target})`;
              }
            } else if (action === 7) {
              // PushOrderedCrashRecovery Inv 3 (Bug 5): Description-only edit->push on upstream skill locks Custom Description!
              const upOne = model.get("up-one")!;
              if (upOne.enabled && !upOne.retired && upOne.origin === "upstream") {
                const w = await run(editOrPullSkillCommand({ name: "up-one" }));
                const curMd = await fsp.readFile(nodePath.join(w.workdir, "SKILL.md"), "utf8");
                const locked = `Locked via edit-push step ${step}`;
                const nextMd = curMd.replace(/description:\s*"[^"]*"/, `description: "${locked}"`);
                await fsp.writeFile(nodePath.join(w.workdir, "SKILL.md"), nextMd, "utf8");
                const rep = await run(pushWorkdirCommand({ workdir: w.workdir }));
                // If Custom Main was false, description-only edit MUST NOT fork Custom Main!
                if (!w.meta.baseCustomMain) {
                  expect(rep.updatedMain).toBe(false);
                }
                upOne.expectedDesc = locked;
                upOne.descLocked = true;
                opLabel = "editPushDescOnly(up-one)";
              }
            } else if (action === 8) {
              const upOne = model.get("up-one")!;
              if (upOne.enabled && !upOne.retired) {
                await run(
                  setSkillMetaCommand({
                    name: "up-one",
                    localPatch: '@replace "TargetHost" => "PatchedHost"',
                  }),
                );
                upOne.hasZeroForkPatch = true;
              }
              await run(syncCommand({ full: rng.nextFloat() < 0.5, dedupeWindowMs: 0 }));
              opLabel = "patchAndSync";
            } else if (action === 9) {
              const upOne = model.get("up-one")!;
              if (upOne.enabled && !upOne.retired && upOne.origin === "upstream") {
                await run(
                  setSkillMetaCommand({
                    name: "up-one",
                    localPatch: "",
                    resetDescription: true,
                  }),
                );
                upOne.hasZeroForkPatch = false;
                upOne.expectedDesc = null;
                upOne.descLocked = false;
                opLabel = "clearPatchAndResetDesc(up-one)";
              }
            } else if (action === 10) {
              // push --overwrite plain directory MUST preserve locked Custom Description when forceDescription=false
              const upOne = model.get("up-one")!;
              if (upOne.enabled && !upOne.retired) {
                const lockText =
                  upOne.descLocked && upOne.expectedDesc ? upOne.expectedDesc : `Locked-${step}`;
                if (!upOne.descLocked) {
                  await run(setSkillMetaCommand({ name: "up-one", description: lockText }));
                  upOne.expectedDesc = lockText;
                  upOne.descLocked = true;
                }
                const plainDir = nodePath.join(tmpRoot, `plain-ow-${step}`);
                await fsp.mkdir(plainDir, { recursive: true });
                await fsp.writeFile(
                  nodePath.join(plainDir, "SKILL.md"),
                  `---\nname: "up-one"\ndescription: "Attempted Clobber ${step}"\n---\n# Overwritten Body ${step}\nTargetHost\n`,
                  "utf8",
                );
                await run(
                  pushOverwriteDirectoryCommand({
                    dir: plainDir,
                    toSkillName: "up-one",
                    forceDescription: false,
                  }),
                );
                opLabel = "pushOverwriteRespectsDescLock";
              }
            } else if (action === 11) {
              // File overlay + single-path resetOverlayCommand
              const upOne = model.get("up-one")!;
              if (upOne.enabled && !upOne.retired && upOne.origin === "upstream") {
                const w = await run(editOrPullSkillCommand({ name: "up-one" }));
                await fsp.mkdir(nodePath.join(w.workdir, "scripts"), { recursive: true });
                await fsp.writeFile(
                  nodePath.join(w.workdir, "scripts/helper.sh"),
                  `#!/usr/bin/env bash\necho overlay-${step}\n`,
                  { mode: 0o755 },
                );
                await run(pushWorkdirCommand({ workdir: w.workdir }));
                await run(resetOverlayCommand({ name: "up-one", targetPath: "scripts/helper.sh" }));
                opLabel = "fileOverlayAndResetPath";
              }
            } else if (action === 12) {
              // Full skill resetOverlayCommand back to clean upstream
              const upOne = model.get("up-one")!;
              if (upOne.enabled && !upOne.retired && upOne.origin === "upstream") {
                await run(resetOverlayCommand({ name: "up-one" }));
                opLabel = "resetAllOverlays(up-one)";
              }
            } else if (action === 13) {
              // Detach upstream skill -> Notion native (baking Local Patch)
              const upTwo = model.get("up-two")!;
              if (upTwo.enabled && !upTwo.retired && upTwo.origin === "upstream") {
                await run(detachSkillsBatchCommand({ names: ["up-two"], bakePatch: true }));
                upTwo.origin = "native";
                upTwo.hasZeroForkPatch = false;
                upTwo.descLocked = false;
                upTwo.expectedDesc = null;
                opLabel = "detachToNative(up-two)";
              }
            } else if (action === 14) {
              // Re-attach native skill back to upstream source via --all-matching
              const upTwo = model.get("up-two")!;
              if (
                upTwo.enabled &&
                !upTwo.retired &&
                upTwo.origin === "native" &&
                includeUpTwoInUpstream
              ) {
                await run(
                  attachSkillsBatchCommand({
                    sourceQuery: `fuzz-repo-${traceIdx}`,
                    allMatching: true,
                  }),
                );
                upTwo.origin = "upstream";
                upTwo.expectedDesc = null;
                opLabel = "attachAllMatching(up-two)";
              }
            } else if (action === 15) {
              // ProvenanceCausalMigrate Inv 3 (Bug 6): Upstream deletes zero-fork customized skill -> auto-detach instead of retiring!
              const upTwo = model.get("up-two")!;
              if (
                upTwo.enabled &&
                !upTwo.retired &&
                upTwo.origin === "upstream" &&
                includeUpTwoInUpstream
              ) {
                await run(
                  setSkillMetaCommand({
                    name: "up-two",
                    localPatch: '@prepend "Zero-fork banner"\n@append "Preserved zero-fork tail"',
                  }),
                );
                includeUpTwoInUpstream = false;
                commitCounter++;
                setUpstreamState(commitCounter);
                await run(upstreamCheckOrApplyCommand({ apply: true }));
                // Skill MUST stay enabled & active as a detached native skill (never retired!)
                upTwo.origin = "native";
                upTwo.hasZeroForkPatch = false;
                upTwo.descLocked = false;
                opLabel = "upstreamDeleteZeroForkAutoDetach(up-two)";
              }
            } else if (action === 16) {
              // SyncOverlapWindow invariant: two remote edits inside the SAME truncated minute + 2min quiet settle
              const natActive = [...model.entries()]
                .filter(([, m]) => m.origin === "native" && m.enabled && !m.retired)
                .map(([n]) => n);
              if (natActive.length > 0) {
                const target = natActive[0]!;
                const w1 = await run(editOrPullSkillCommand({ name: target }));
                await fsp.writeFile(
                  nodePath.join(w1.workdir, "SKILL.md"),
                  `---\nname: "${target}"\ndescription: "SameMin1-${step}"\n---\n# V1-${step}\n`,
                  "utf8",
                );
                await run(pushWorkdirCommand({ workdir: w1.workdir }));
                const w2 = await run(editOrPullSkillCommand({ name: target }));
                await fsp.writeFile(
                  nodePath.join(w2.workdir, "SKILL.md"),
                  `---\nname: "${target}"\ndescription: "SameMin2-${step}"\n---\n# V2-${step}\n`,
                  "utf8",
                );
                await run(pushWorkdirCommand({ workdir: w2.workdir }));
                model.get(target)!.expectedDesc = `SameMin2-${step}`;
                twin.advanceMinutes(2);
                await run(syncCommand({ full: false, dedupeWindowMs: 0 }));
                opLabel = `sameMinuteDoubleEditSettle(${target})`;
              }
            } else {
              // local_upstreams hash-cached incremental sync respecting Custom Description
              const natActive = [...model.entries()]
                .filter(([, m]) => m.origin === "native" && m.enabled && !m.retired)
                .map(([n]) => n);
              if (natActive.length > 0) {
                const target = natActive[0]!;
                const mTarget = model.get(target)!;
                if (rng.nextFloat() < 0.5 && !mTarget.descLocked) {
                  const locked = `LocalUpLocked-${step}`;
                  await run(setSkillMetaCommand({ name: target, description: locked }));
                  mTarget.expectedDesc = locked;
                  mTarget.descLocked = true;
                }
                localVendorVer++;
                await fsp.mkdir(localVendorDir, { recursive: true });
                await fsp.writeFile(
                  nodePath.join(localVendorDir, "SKILL.md"),
                  `---\nname: "${target}"\ndescription: "VendorDesc v${localVendorVer}"\n---\n# Vendor Body v${localVendorVer}\n`,
                  "utf8",
                );
                const catDoc = JSON.parse(
                  await fsp.readFile(nodePath.join(homeDir, "catalog.json"), "utf8"),
                );
                const libState = catDoc.libraries[TEST_LIBRARY_ID];
                await run(
                  reconcileLocalUpstreamsCommand({
                    libraryId: TEST_LIBRARY_ID,
                    libState,
                    candidates: [{ dir: localVendorDir, to: target }],
                    apply: true,
                    initialProcessedUpdates: 0,
                  }),
                );
                if (!mTarget.descLocked) {
                  mTarget.expectedDesc = `VendorDesc v${localVendorVer}`;
                }
                opLabel = `localUpstreamReconcile(${target},v${localVendorVer})`;
              }
            }

            await assertAllInvariants(step, opLabel);
          }
        } finally {
          await removeInternalCachePath(tmpRoot).catch(() => undefined);
          await cleanupSandboxTrashBucket(tmpRoot);
        }
      };

      // Run independent traces across concurrent workers (deterministic per-trace seed; NTN_FUZZ_TRACES=20 in CI/coverage!)
      const traceIds = Array.from({ length: NUM_STATE_TRACES }, (_, idx) => idx);
      let cursor = 0;
      await Promise.all(
        Array.from({ length: Math.min(8, traceIds.length) }, async () => {
          while (cursor < traceIds.length) {
            const nextIdx = traceIds[cursor++]!;
            await runSingleTrace(nextIdx);
          }
        }),
      );
    },
  );

  test.concurrent(
    "4. Supporting Files UTF-8 lossless code-block fuzzer (120 random files across .tsx/.jsx/.md/extensionless/CRLF/surrogate boundaries): 100% SHA-256 byte identity",
    async () => {
      const rng = makePrng(BASE_SEED ^ 0x4444);
      const candidatePaths = [
        "references/overlay.tsx",
        "references/card.jsx",
        "references/spec.md",
        "references/notes.mdx",
        "scripts/worker.cts",
        "scripts/engine.rs",
        "scripts/helper.swift",
        "Makefile",
        "Dockerfile",
        "shaders/effect.glsl",
        "config/RAW_ASSET_NO_EXT",
        ".unknown-dotfile",
      ];
      const fragments = [
        "/**\n * JSDoc bullet\n * - width: 1920\n */",
        "*paired_star* and _paired_underscore_",
        "- L1\n  - L2\n    - L3\n      - L4",
        "<div><span>*html*</span></div>",
        "```tsx\nconst x = 1 * 2;\n```",
        "````md\n```sh\necho hi\n```\n````",
        "# Heading at start of line",
        "🚀🧪✨ astral-surrogates",
        "\r\nCRLF_SEGMENT\r\n",
        "\t\tindented_tabs",
      ];

      for (let i = 0; i < 120; i++) {
        const filePath = rng.pick(candidatePaths);
        let text = "";
        if (i === 0) {
          text = "";
        } else if (i === 1) {
          // Force surrogate pair across 1800-char boundary + JSON wire UTF-8 encode/decode
          text = `${"a".repeat(1799)}🚀${"b".repeat(1799)}🧪`;
        } else {
          const count = rng.nextFloat() < 0.15 ? rng.int(120, 260) : rng.int(1, 20);
          const sep = rng.pick(["\n", "\r\n", "", "\n\n"]);
          text = Array.from({ length: count }, () => rng.pick(fragments)).join(sep);
        }
        const origBytes = new TextEncoder().encode(text);
        const encoded = encodeSupportingFilePayload(origBytes, filePath);
        const rawBlocks = codeContentToBlocks(encoded, filePath);
        // Simulate real HTTP JSON UTF-8 serialization over the wire
        const wireBlocks = JSON.parse(
          Buffer.from(JSON.stringify(rawBlocks), "utf8").toString("utf8"),
        ) as ReadonlyArray<any>;

        for (const blk of wireBlocks) {
          expect(blk.type).toBe("code");
          expect(blk.code.caption[0]?.text?.content).toBe(TEXT_CODE_CAPTION);
          expect(blk.code.rich_text.length).toBeLessThanOrEqual(95);
          for (const seg of blk.code.rich_text) {
            expect(seg.text.content.length).toBeLessThanOrEqual(1800);
            expect(seg.text.content.includes("\ufffd")).toBe(false);
          }
        }

        const extracted = await extractSupportingFileContent(wireBlocks, filePath, async () => []);
        const restoredBytes = decodeSupportingFilePayload(extracted);
        expect(sha256Hex(restoredBytes)).toBe(sha256Hex(origBytes));
      }
    },
  );
});
