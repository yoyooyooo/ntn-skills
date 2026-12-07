import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as nodePath from "node:path";
import { Effect, Layer } from "effect";
import {
  AuthError,
  StoreLiveLayer,
  UpstreamError,
  UpstreamLiveLayer,
  UpstreamPort,
  removeInternalCachePath,
  sha256Hex,
} from "../src/core.public.ts";
import {
  cleanupMasterGitPairTemplate,
  cloneGitPairFixture,
  retainMasterGitPairTemplate,
  runTestGitAsync,
} from "./git-cow-fixture.ts";
import { cleanupSandboxTrashBucket, withProcessEnvLock } from "./preload.ts";

beforeAll(() => {
  retainMasterGitPairTemplate();
});

afterAll(async () => {
  await cleanupMasterGitPairTemplate();
});

async function withUpstreamSandbox<T>(
  fn: (ctx: {
    readonly tmpRoot: string;
    readonly homeDir: string;
    readonly configPath: string;
    readonly runUp: <A, E>(eff: Effect.Effect<A, E, any>) => Promise<A>;
  }) => Promise<T>,
): Promise<T> {
  const tmpRoot = await fsp.mkdtemp(nodePath.join(os.tmpdir(), "ntn-up-waterfall-"));
  const homeDir = nodePath.join(tmpRoot, "home");
  const configPath = nodePath.join(tmpRoot, "config", "config.json");
  const storeLayer = StoreLiveLayer({ homeDir, configPath });
  const upLayer = UpstreamLiveLayer.pipe(Layer.provide(storeLayer));
  const fullLayer = Layer.mergeAll(storeLayer, upLayer);
  const runUp = <A, E>(eff: Effect.Effect<A, E, any>) =>
    Effect.runPromise(eff.pipe(Effect.provide(fullLayer)));
  try {
    return await fn({ tmpRoot, homeDir, configPath, runUp });
  } finally {
    await removeInternalCachePath(tmpRoot).catch(() => undefined);
    await cleanupSandboxTrashBucket(tmpRoot);
  }
}

describe("UpstreamLiveLayer multi-stage Git & HTTP fallback waterfall", () => {
  test.concurrent(
    "1. file:// direct bare-repo checkout AND non-file:// shallow git fetch + sparse GIT_INDEX_FILE checkout + packed-refs HEAD resolution",
    async () => {
      await withUpstreamSandbox(async ({ tmpRoot, runUp }) => {
        const { bareA, workA } = await cloneGitPairFixture(tmpRoot);
        const skOne = nodePath.join(workA, "skills", "alpha-tool");
        const skTwo = nodePath.join(workA, "skills", "beta-tool");
        await fsp.mkdir(nodePath.join(skOne, "scripts"), { recursive: true });
        await fsp.mkdir(skTwo, { recursive: true });
        await fsp.writeFile(
          nodePath.join(skOne, "SKILL.md"),
          '---\nname: "alpha-tool"\ndescription: "Alpha skill"\n---\n# Alpha\n',
          "utf8",
        );
        await fsp.writeFile(
          nodePath.join(skOne, "scripts", "run.sh"),
          "#!/usr/bin/env bash\necho alpha\n",
          { mode: 0o755 },
        );
        await fsp.writeFile(
          nodePath.join(skTwo, "SKILL.md"),
          '---\nname: "beta-tool"\ndescription: "Beta skill"\n---\n# Beta\n',
          "utf8",
        );
        await runTestGitAsync(workA, ["add", "-A"]);
        await runTestGitAsync(workA, ["commit", "-q", "-m", "feat: add alpha and beta"]);
        await runTestGitAsync(workA, ["push", "-q", "origin", "main"]);
        // Pack refs in bareA so readLocalGitRefSha exercises packed-refs + symbolic HEAD lookup
        await runTestGitAsync(bareA, ["pack-refs", "--all"]);

        const fileUrl = `file://${bareA}`;
        const shaFromHead = await runUp(
          Effect.gen(function* () {
            const up = yield* UpstreamPort;
            return yield* up.resolveHeadCommit(fileUrl, "HEAD");
          }),
        );
        const shaFromMain = await runUp(
          Effect.gen(function* () {
            const up = yield* UpstreamPort;
            return yield* up.resolveHeadCommit(fileUrl, "main");
          }),
        );
        expect(shaFromHead).toBe(shaFromMain);

        // Path A: `file://` exercises direct bare-repo GIT_INDEX_FILE checkout (both full scan & sparse subtree)
        const scannedFile = await runUp(
          Effect.gen(function* () {
            const up = yield* UpstreamPort;
            return yield* up.scanRepoSkills({ repoUrl: fileUrl, commitSha: shaFromMain });
          }),
        );
        expect(scannedFile.map((s) => s.name)).toEqual(["alpha-tool", "beta-tool"]);

        const subFile = await runUp(
          Effect.gen(function* () {
            const up = yield* UpstreamPort;
            return yield* up.fetchSubtree({
              repoUrl: fileUrl,
              commitSha: shaFromMain,
              sourcePath: "skills/alpha-tool",
            });
          }),
        );
        expect(subFile.map((f) => f.path).sort()).toEqual(["SKILL.md", "scripts/run.sh"]);
        expect(subFile.find((f) => f.path === "scripts/run.sh")?.executable).toBe(true);

        // Path B: plain directory path (no `file://` scheme, non-GitHub) exercises real bare-cache init + shallow `git fetch` + sparse & full `GIT_INDEX_FILE` checkout!
        const plainRemote = bareA;
        const shaPlain = await runUp(
          Effect.gen(function* () {
            const up = yield* UpstreamPort;
            return yield* up.resolveHeadCommit(plainRemote, "main");
          }),
        );
        expect(shaPlain).toBe(shaFromMain);

        const sparseSub = await runUp(
          Effect.gen(function* () {
            const up = yield* UpstreamPort;
            return yield* up.fetchSubtree({
              repoUrl: plainRemote,
              commitSha: shaPlain,
              sourcePath: "skills/beta-tool",
            });
          }),
        );
        expect(sparseSub.map((f) => f.path)).toEqual(["SKILL.md"]);

        // Second fetch hits local subtree cache instantaneously; full scan hits ensureFullCommitTree shallow fetch
        const scannedPlain = await runUp(
          Effect.gen(function* () {
            const up = yield* UpstreamPort;
            return yield* up.scanRepoSkills({ repoUrl: plainRemote, commitSha: shaPlain });
          }),
        );
        expect(scannedPlain.map((s) => s.name)).toEqual(["alpha-tool", "beta-tool"]);

        // Non-existent subpath fails closed with UpstreamError (404 / not found)
        const missingSub = await Effect.runPromise(
          Effect.result(
            Effect.gen(function* () {
              const up = yield* UpstreamPort;
              return yield* up.fetchSubtree({
                repoUrl: plainRemote,
                commitSha: shaPlain,
                sourcePath: "skills/does-not-exist",
              });
            }).pipe(
              Effect.provide(
                Layer.mergeAll(
                  StoreLiveLayer({
                    homeDir: nodePath.join(tmpRoot, "home"),
                    configPath: nodePath.join(tmpRoot, "config/config.json"),
                  }),
                  UpstreamLiveLayer.pipe(
                    Layer.provide(
                      StoreLiveLayer({
                        homeDir: nodePath.join(tmpRoot, "home"),
                        configPath: nodePath.join(tmpRoot, "config/config.json"),
                      }),
                    ),
                  ),
                ),
              ),
            ),
          ),
        );
        expect(missingSub._tag).toBe("Failure");
      });
    },
  );

  test("2. GitHub subtree blob fallback (raw 404 -> git/blobs Base64 API), truncated tree fallback, and private GitHub API asset guards", async () => {
    await withUpstreamSandbox(async ({ runUp }) => {
      await withProcessEnvLock(async () => {
        const prevGh = process.env.GITHUB_TOKEN;
        process.env.GITHUB_TOKEN = "ghp_mock_unit_token";
        const origFetch = globalThis.fetch;
        const sha = "1234567890abcdef1234567890abcdef12345678";
        const shScriptB64 = Buffer.from(
          "#!/usr/bin/env bash\necho via-blob-api\n",
          "utf8",
        ).toString("base64");
        const mdContent = '---\nname: "gh-sub"\ndescription: "GH Subtree"\n---\n# GH Sub\n';

        globalThis.fetch = (async (input: any) => {
          const u = String(input);
          if (
            u ===
            `https://api.github.com/repos/acme/priv/git/trees/${sha}:skills/gh-sub?recursive=1`
          ) {
            return new Response(
              JSON.stringify({
                truncated: false,
                tree: [
                  { path: "SKILL.md", type: "blob", sha: "b_md", mode: "100644" },
                  { path: "bin/check", type: "blob", sha: "b_sh", mode: "100755" },
                ],
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          if (u === `https://raw.githubusercontent.com/acme/priv/${sha}/skills/gh-sub/SKILL.md`) {
            return new Response(mdContent, { status: 200 });
          }
          if (u === `https://raw.githubusercontent.com/acme/priv/${sha}/skills/gh-sub/bin/check`) {
            // Force fallback to /git/blobs/<sha> Base64 API!
            return new Response("Not Found", { status: 404 });
          }
          if (u === "https://api.github.com/repos/acme/priv/git/blobs/b_sh") {
            return new Response(
              JSON.stringify({ encoding: "base64", content: `${shScriptB64}\n` }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          if (u === "https://api.github.com/repos/acme/priv/releases/assets/999") {
            const payload = new TextEncoder().encode("release-asset-bytes");
            return new Response(payload, { status: 200 });
          }
          return new Response("Unmocked", { status: 500 });
        }) as typeof fetch;

        try {
          const sub = await runUp(
            Effect.gen(function* () {
              const up = yield* UpstreamPort;
              return yield* up.fetchSubtree({
                repoUrl: "https://github.com/acme/priv.git",
                commitSha: sha,
                sourcePath: "skills/gh-sub",
              });
            }),
          );
          expect(sub.map((f) => f.path).sort()).toEqual(["SKILL.md", "bin/check"]);
          expect(sub.find((f) => f.path === "bin/check")?.executable).toBe(true);
          expect(
            new TextDecoder().decode(sub.find((f) => f.path === "bin/check")!.bytes),
          ).toContain("via-blob-api");

          const expectedAssetSha = sha256Hex("release-asset-bytes");
          const dl = await runUp(
            Effect.gen(function* () {
              const up = yield* UpstreamPort;
              return yield* up.downloadExternalAsset({
                url: "https://api.github.com/repos/acme/priv/releases/assets/999",
                expectedSha256: expectedAssetSha,
              });
            }),
          );
          expect(new TextDecoder().decode(dl)).toBe("release-asset-bytes");

          // Missing GITHUB_TOKEN on api.github.com/repos/.../releases/assets/... fails closed with AuthError
          Reflect.deleteProperty(process.env, "GITHUB_TOKEN");
          const prevGhTok = process.env.GH_TOKEN;
          Reflect.deleteProperty(process.env, "GH_TOKEN");
          try {
            const noTokRes = await Effect.runPromise(
              Effect.result(
                Effect.gen(function* () {
                  const up = yield* UpstreamPort;
                  return yield* up.downloadExternalAsset({
                    url: "https://api.github.com/repos/acme/priv/releases/assets/1000",
                  });
                }).pipe(
                  Effect.provide(
                    Layer.mergeAll(
                      StoreLiveLayer({
                        homeDir: os.tmpdir(),
                        configPath: nodePath.join(os.tmpdir(), "nonexistent-cfg.json"),
                      }),
                      UpstreamLiveLayer.pipe(
                        Layer.provide(
                          StoreLiveLayer({
                            homeDir: os.tmpdir(),
                            configPath: nodePath.join(os.tmpdir(), "nonexistent-cfg.json"),
                          }),
                        ),
                      ),
                    ),
                  ),
                ),
              ),
            );
            // Either AuthError (if gh CLI not used/empty) or HTTP 500 UpstreamError from mock
            expect(noTokRes._tag).toBe("Failure");
            if (noTokRes._tag === "Failure") {
              expect(
                noTokRes.failure instanceof AuthError || noTokRes.failure instanceof UpstreamError,
              ).toBe(true);
            }
          } finally {
            if (prevGhTok !== undefined) process.env.GH_TOKEN = prevGhTok;
          }
        } finally {
          globalThis.fetch = origFetch;
          if (prevGh !== undefined) process.env.GITHUB_TOKEN = prevGh;
          else Reflect.deleteProperty(process.env, "GITHUB_TOKEN");
        }
      });
    });
  });
});
