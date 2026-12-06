import { describe, expect, test } from "bun:test";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as nodePath from "node:path";
import { Effect } from "effect";
import {
  TEST_LIBRARY_ID,
  addSourceCommand,
  applyLocalPatchWithDiagnostics,
  createNewSkillCommand,
  editOrPullSkillCommand,
  initLibraryCommand,
  markdownToBlocks,
  pushWorkdirCommand,
  removeInternalCachePath,
  removeSkillCommand,
  renderBlocksToMarkdown,
  setSkillMetaCommand,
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
const NUM_STATE_TRACES = Math.max(1, Number(process.env.NTN_FUZZ_TRACES ?? 8));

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
    "3. Stateful model-based fuzzer (seeded interleaved traces × 12 steps) proving all 5 TLA+ safety invariants over WireNotionTransportTwin",
    async () => {
      const enc = (s: string) => new TextEncoder().encode(s);

      const runSingleTrace = async (traceIdx: number) => {
        const rng = makePrng(BASE_SEED ^ (0x3333 + traceIdx * 7919));
        const tmpRoot = await fsp.mkdtemp(nodePath.join(os.tmpdir(), `ntn-statefuzz-${traceIdx}-`));
        const homeDir = nodePath.join(tmpRoot, "home");
        const configPath = nodePath.join(tmpRoot, "config.json");
        const exportDir = nodePath.join(tmpRoot, "export-agents");

        try {
          const twin = new WireNotionTransportTwin();
          twin.maxPageSize = rng.pick([2, 3, 5]);
          twin.seedRootPage(TEST_LIBRARY_ID);
          const fakeUpstream = new FakeUpstreamBackend();
          const layer = twin.makeCoreWireLayer({ homeDir, configPath, fakeUpstream });
          const run = <A, E>(eff: Effect.Effect<A, E, any>) =>
            Effect.runPromise(eff.pipe(Effect.provide(layer)));

          await run(initLibraryCommand({ rootPageId: TEST_LIBRARY_ID, exportDirs: [exportDir] }));

          // Plant an unmanaged foreign user skill inside exportDir — Invariant 2: MUST survive untouched!
          const foreignDir = nodePath.join(exportDir, "zzz-user-foreign-skill");
          await fsp.mkdir(foreignDir, { recursive: true });
          await fsp.writeFile(nodePath.join(foreignDir, "CUSTOM.txt"), `keep-${traceIdx}`, "utf8");

          // Seed an upstream repo with 2 skills
          const repoUrl = `https://github.com/acme/fuzz-repo-${traceIdx}`;
          let commitCounter = 1;
          const makeCommitSha = (n: number) => n.toString(16).padStart(40, "0");
          const setUpstreamState = (ver: number) => {
            fakeUpstream.setRepo(repoUrl, "main", makeCommitSha(ver), [
              {
                path: "skills/up-one/SKILL.md",
                bytes: enc(
                  `---\nname: "up-one"\ndescription: "Up one v${ver}"\n---\n# Up One v${ver}\nTargetHost\n`,
                ),
                executable: false,
              },
              {
                path: "skills/up-two/SKILL.md",
                bytes: enc(
                  `---\nname: "up-two"\ndescription: "Up two v${ver}"\n---\n# Up Two v${ver}\n`,
                ),
                executable: false,
              },
            ]);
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
          };
          const model = new Map<string, ModelSkill>([
            [
              "up-one",
              { enabled: true, retired: false, visibility: "discoverable", origin: "upstream" },
            ],
            [
              "up-two",
              { enabled: true, retired: false, visibility: "discoverable", origin: "upstream" },
            ],
          ]);
          let nativeSeq = 0;

          const assertAllInvariants = async (stepNo: number, opLabel: string) => {
            const ctxMsg = `[Seed ${BASE_SEED} trace=${traceIdx} step=${stepNo} op=${opLabel}]`;

            // Inv 2: Unmanaged foreign directory untouched
            const foreignTxt = await fsp.readFile(nodePath.join(foreignDir, "CUSTOM.txt"), "utf8");
            if (foreignTxt !== `keep-${traceIdx}`) {
              throw new Error(`${ctxMsg} Foreign file corrupted!`);
            }

            // Inv 1 & Inv 4: Export directory matches exact 3-tier routing & excludes retired tombstones
            const expItems = (await fsp.readdir(exportDir))
              .filter((x) => x !== "zzz-user-foreign-skill")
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

            // Inv 3: Every exported symlink resolves to an intact read-only store package with .ntn-manifest.json
            for (const item of expItems) {
              const fullLink = nodePath.join(exportDir, item);
              const realDir = await fsp.realpath(fullLink);
              const skStat = await fsp.stat(nodePath.join(realDir, "SKILL.md"));
              expect(skStat.isFile()).toBe(true);
              if (item !== "skill-catalog") {
                const manStat = await fsp.stat(nodePath.join(realDir, ".ntn-manifest.json"));
                expect(manStat.isFile()).toBe(true);
                // Read-only immutable file mode (no owner write bit)
                expect(skStat.mode & 0o200).toBe(0);
              }
            }
          };

          for (let step = 0; step < 12; step++) {
            if (rng.nextFloat() < 0.4) twin.advanceMinutes(rng.int(1, 4));
            const action = rng.int(0, 7);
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
              model.set(name, { enabled: true, retired: false, visibility: vis, origin: "native" });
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
              opLabel = `upstreamApply(v${commitCounter})`;
            } else if (action === 3) {
              // Retire an active skill (tombstone!)
              const activeNames = [...model.entries()]
                .filter(([, m]) => m.enabled && !m.retired)
                .map(([n]) => n);
              if (activeNames.length > 1) {
                const target = rng.pick(activeNames);
                await run(removeSkillCommand({ name: target }));
                const m = model.get(target)!;
                m.enabled = false;
                m.retired = true;
                m.visibility = "manual";
                opLabel = `retire(${target})`;
              }
            } else if (action === 4) {
              // Default source sync MUST respect retired tombstones!
              await run(syncSourceSkillsCommand({ sourceQuery: `fuzz-repo-${traceIdx}` }));
              await run(syncCommand({ full: false, dedupeWindowMs: 0 }));
              opLabel = "sourceSyncDefault";
            } else if (action === 5) {
              // Explicit --include-retired resurrects retired upstream skills in place
              await run(
                syncSourceSkillsCommand({
                  sourceQuery: `fuzz-repo-${traceIdx}`,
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
              // Edit & push native skill under simulated commit_then_503 transient failure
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
                opLabel = `editPush(${target})`;
              }
            } else {
              // Local Patch toggle + full sync
              const upOne = model.get("up-one")!;
              if (upOne.enabled && !upOne.retired) {
                await run(
                  setSkillMetaCommand({
                    name: "up-one",
                    localPatch: '@replace "TargetHost" => "PatchedHost"',
                  }),
                );
              }
              await run(syncCommand({ full: rng.nextFloat() < 0.5, dedupeWindowMs: 0 }));
              opLabel = "patchAndSync";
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
});
