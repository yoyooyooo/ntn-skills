import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import * as fsp from "node:fs/promises";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as nodePath from "node:path";
import { pathToFileURL } from "node:url";
import { Effect, Layer } from "effect";
import {
  AuthError,
  ConfigError,
  ConflictError,
  NotionPort,
  StoreLiveLayer,
  StorePort,
  TEST_LIBRARY_ID,
  UpstreamError,
  UpstreamLiveLayer,
  UpstreamPort,
  addSourceCommand,
  attachSkillsBatchCommand,
  compareCanonicalSkillSourcePaths,
  createNewSkillCommand,
  deriveDefaultSourceNameFromUrl,
  deriveRepoSlugFromUrl,
  expandActiveRepoCommitVariants,
  expandRootPrefixForPaths,
  extractFileUrlPath,
  hasEmbeddedHttpCredentials,
  initLibraryCommand,
  isNotionMarkdownEquivalent,
  isRepoLevelUnreachableOrAuthFailure,
  isSshTransientHandshakeError,
  makeUpstreamLiveLayer,
  markdownToBlocks,
  migrateSkillsCommand,
  normalizeGitRemoteUrl,
  normalizeRepoIdentity,
  parseGitRemoteForPr,
  parseGitRemoteUrl,
  parseLsRemoteSymrefHead,
  pushOverwriteDirectoryCommand,
  redactUrlCredentials,
  removeInternalCachePath,
  removeSkillsBatchCommand,
  renderBlocksToMarkdown,
  repoGitCacheKey,
  selectCanonicalRepoSkills,
  setSkillMetaCommand,
  sha256Hex,
  shouldBypassProxyForUrl,
  syncCommand,
  upstreamCheckOrApplyCommand,
} from "../src/core.public.ts";
import { FakeUpstreamBackend } from "./fakes.ts";
import {
  cleanupMasterGitPairTemplate,
  cloneGitPairFixture,
  retainMasterGitPairTemplate,
  runTestGitAsync,
} from "./git-cow-fixture.ts";
import { cleanupSandboxTrashBucket, withProcessEnvLock } from "./preload.ts";
import { WireNotionTransportTwin } from "./wire-notion-twin.ts";

const enc = (s: string) => new TextEncoder().encode(s);

beforeAll(() => {
  retainMasterGitPairTemplate();
});

afterAll(async () => {
  await cleanupMasterGitPairTemplate();
});

async function startSmartGitHttpServer(args: {
  readonly projectRoot: string;
  readonly listenHost?: string;
  readonly onRequest?: (req: http.IncomingMessage) => http.ServerResponse["statusCode"] | null;
}): Promise<{
  readonly port: number;
  readonly requestUrls: string[];
  readonly close: () => Promise<void>;
}> {
  const requestUrls: string[] = [];
  const server = http.createServer((req, res) => {
    const rawUrl = req.url ?? "/";
    requestUrls.push(`${req.method ?? "GET"} ${rawUrl}`);
    const forcedStatus = args.onRequest?.(req) ?? null;
    if (forcedStatus !== null) {
      res.writeHead(forcedStatus, { "content-type": "text/plain" });
      res.end(`Forced HTTP ${forcedStatus}`);
      return;
    }
    const parsed = new URL(rawUrl, "http://127.0.0.1");
    const child = spawn("git", ["http-backend"], {
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        GIT_PROJECT_ROOT: args.projectRoot,
        GIT_HTTP_EXPORT_ALL: "1",
        PATH_INFO: decodeURIComponent(parsed.pathname),
        QUERY_STRING: parsed.search.replace(/^\?/, ""),
        REQUEST_METHOD: req.method ?? "GET",
        CONTENT_TYPE: String(req.headers["content-type"] ?? ""),
        CONTENT_LENGTH: String(req.headers["content-length"] ?? ""),
        REMOTE_USER: "git-test",
        REMOTE_ADDR: "127.0.0.1",
      },
    });
    req.pipe(child.stdin);
    const chunks: Buffer[] = [];
    child.stdout.on("data", (d) => chunks.push(Buffer.from(d)));
    child.on("close", () => {
      const buf = Buffer.concat(chunks);
      const sepCrLf = buf.indexOf("\r\n\r\n");
      const sepLf = buf.indexOf("\n\n");
      const useCrLf = sepCrLf >= 0 && (sepLf < 0 || sepCrLf < sepLf);
      const sepIdx = useCrLf ? sepCrLf : sepLf;
      const sepLen = useCrLf ? 4 : 2;
      if (sepIdx < 0) {
        res.writeHead(500);
        res.end(buf);
        return;
      }
      const headerText = buf.subarray(0, sepIdx).toString("utf8");
      const body = buf.subarray(sepIdx + sepLen);
      let statusCode = 200;
      const headers: Record<string, string> = {};
      for (const line of headerText.split(/\r?\n/)) {
        const colon = line.indexOf(":");
        if (colon <= 0) continue;
        const k = line.slice(0, colon).trim().toLowerCase();
        const v = line.slice(colon + 1).trim();
        if (k === "status") {
          const parsedCode = Number.parseInt(v.split(/\s+/)[0] ?? "200", 10);
          if (Number.isFinite(parsedCode)) statusCode = parsedCode;
        } else {
          headers[k] = v;
        }
      }
      res.writeHead(statusCode, headers);
      res.end(body);
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, args.listenHost ?? "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  return {
    port: addr.port,
    requestUrls,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

describe("AH-1503 intranet Git source convergence, dual-track Markdown equivalence & cross-profile soft-skip", () => {
  test.concurrent(
    "1. isNotionMarkdownEquivalent unifies dual-track Markdown comparison and prevents false Custom Main=true on bare attach & push --overwrite",
    async () => {
      const rawSkillMd = [
        "---",
        'name: "kb-query"',
        'description: "Query internal knowledge base"',
        "disable-model-invocation: true",
        "---",
        "",
        "# Knowledge Base Query",
        "",
        "",
        "```sh",
        "kb-cli search --json </dev/null",
        "```",
        "",
        "| Flag | Meaning |",
        "|---|---|",
        "| `--json` | Structured output |",
        "",
        "```ts",
        "const ok: boolean = true;",
        "```",
        "",
      ].join("\n");

      const blocks = markdownToBlocks(
        [
          "---",
          "disable-model-invocation: true",
          "---",
          "",
          "# Knowledge Base Query",
          "",
          "```sh",
          "kb-cli search --json </dev/null",
          "```",
          "",
          "| Flag | Meaning |",
          "|---|---|",
          "| `--json` | Structured output |",
          "",
          "```ts",
          "const ok: boolean = true;",
          "```",
        ].join("\n"),
      );
      const notionRoundtripped = await renderBlocksToMarkdown(blocks, async () => []);
      expect(notionRoundtripped).toContain("```shell");
      expect(notionRoundtripped).toContain("```typescript");
      expect(notionRoundtripped).toContain("| --- | --- |");
      expect(isNotionMarkdownEquivalent(notionRoundtripped, rawSkillMd)).toBe(true);
      expect(
        isNotionMarkdownEquivalent(
          notionRoundtripped,
          rawSkillMd.replace("Structured output", "Modified table cell"),
        ),
      ).toBe(false);

      // End-to-end against WireNotionTransportTwin (real block conversion + readback):
      // 1) createNewSkillCommand writes blocks into Notion (`sh` -> `shell`, compact table -> padded table)
      // 2) bare attachSkillsBatchCommand (without --clear-patches) against original raw Git SKILL.md MUST keep Custom Main = false!
      // 3) pushOverwriteDirectoryCommand with original raw SKILL.md is a 0-write no-op and survives commit_then_503 readback!
      const tmpRoot = await fsp.mkdtemp(nodePath.join(os.tmpdir(), "ntn-ah1503-md-"));
      try {
        const homeDir = nodePath.join(tmpRoot, "home");
        const configPath = nodePath.join(tmpRoot, "config", "config.json");
        const exportDir = nodePath.join(tmpRoot, "exports");
        const twin = new WireNotionTransportTwin();
        twin.seedRootPage(TEST_LIBRARY_ID, "AH-1503 Markdown Twin");
        const fakeUpstream = new FakeUpstreamBackend();
        const layer = twin.makeCoreWireLayer({
          homeDir,
          configPath,
          fakeUpstream,
          minIntervalMs: 5,
        });
        const runWire = <A, E>(eff: Effect.Effect<A, E, any>) =>
          Effect.runPromise(eff.pipe(Effect.provide(layer)));

        await runWire(initLibraryCommand({ rootPageId: TEST_LIBRARY_ID, exportDirs: [exportDir] }));

        const draftDir = nodePath.join(tmpRoot, "kb-query");
        await fsp.mkdir(draftDir, { recursive: true });
        await fsp.writeFile(nodePath.join(draftDir, "SKILL.md"), rawSkillMd, "utf8");

        const created = await runWire(
          createNewSkillCommand({ dir: draftDir, visibility: "always", adopt: false }),
        );

        const repoUrl = "https://git.corp.example.com/ux-demo/kb.git";
        const c1 = "1111111111111111111111111111111111111111";
        const c2 = "2222222222222222222222222222222222222222";
        fakeUpstream.setRepo(repoUrl, "master", c1, [
          {
            path: "skills/seed-helper/SKILL.md",
            bytes: enc('---\nname: "seed-helper"\ndescription: "Seed"\n---\n# Seed\n'),
            executable: false,
          },
        ]);
        const addedSrc = await runWire(addSourceCommand({ repoUrl, name: "ux-kb" }));
        expect(addedSrc.source.ref).toBe("master");

        fakeUpstream.setRepo(repoUrl, "master", c2, [
          {
            path: "skills/seed-helper/SKILL.md",
            bytes: enc('---\nname: "seed-helper"\ndescription: "Seed"\n---\n# Seed\n'),
            executable: false,
          },
          {
            path: "skills/kb-query/SKILL.md",
            bytes: enc(rawSkillMd),
            executable: false,
          },
        ]);

        const attachedRep = await runWire(
          attachSkillsBatchCommand({
            names: ["kb-query"],
            sourceQuery: "ux-kb",
          }),
        );
        expect(attachedRep.attached).toHaveLength(1);
        expect(attachedRep.attached[0]?.skillId).toBe(created.skillId);
        expect(attachedRep.attached[0]?.customMain).toBe(false);

        // Re-running pushOverwriteDirectoryCommand with unchanged raw `sh` + compact table against live Notion blocks is a 0-write no-op
        const noopOverwrite = await runWire(
          pushOverwriteDirectoryCommand({ dir: draftDir, toSkillName: "kb-query" }),
        );
        expect(noopOverwrite.noChanges).toBe(true);
        expect(noopOverwrite.updatedMain).toBe(false);
        expect(noopOverwrite.willSetCustomMain).toBe(false);

        // Genuine edit with `sh` code fence + simulated 503 after block append recovers cleanly via isNotionMarkdownEquivalent readback
        await fsp.writeFile(
          nodePath.join(draftDir, "SKILL.md"),
          `${rawSkillMd}\n\`\`\`sh\necho "patched"\n\`\`\`\n`,
          "utf8",
        );
        twin.faults.push({
          method: "PATCH",
          pathIncludes: "/children",
          mode: { kind: "commit_then_503" },
          count: 3,
        });
        const editedOverwrite = await runWire(
          pushOverwriteDirectoryCommand({ dir: draftDir, toSkillName: "kb-query" }),
        );
        expect(editedOverwrite.updatedMain).toBe(true);
        expect(editedOverwrite.customMainActive).toBe(true);
      } finally {
        await removeInternalCachePath(tmpRoot).catch(() => undefined);
        await cleanupSandboxTrashBucket(tmpRoot);
      }
    },
  );

  test.concurrent(
    "2. Unified Git Remote URL normalizer (SCP git@/deploy@ -> ssh://, ssh port stripping, fileURLToPath %20/UTF-8) & 1-RTT master symref detection",
    async () => {
      // Pure URL parser & normalizer matrix
      expect(normalizeGitRemoteUrl("git@git.corp.example.com:ux-demo/kb.git")).toBe(
        "ssh://git@git.corp.example.com/ux-demo/kb.git",
      );
      expect(normalizeGitRemoteUrl("deploy@git.corp.example.com:group/sub/repo.git")).toBe(
        "ssh://deploy@git.corp.example.com/group/sub/repo.git",
      );
      expect(normalizeGitRemoteUrl("https://git.corp.example.com/ux-demo/kb.git")).toBe(
        "https://git.corp.example.com/ux-demo/kb.git",
      );
      expect(normalizeGitRemoteUrl("ssh://git@git.corp.example.com:2222/ux-demo/kb.git")).toBe(
        "ssh://git@git.corp.example.com:2222/ux-demo/kb.git",
      );

      expect(deriveDefaultSourceNameFromUrl("git@git.corp.example.com:ux-demo/kb.git")).toBe(
        "ux-demo/kb",
      );
      expect(
        deriveDefaultSourceNameFromUrl("deploy@git.corp.example.com:group/sub/handbook.git"),
      ).toBe("group/sub/handbook");
      expect(
        deriveDefaultSourceNameFromUrl("ssh://git@git.corp.example.com:2222/ux-demo/kb.git"),
      ).toBe("ux-demo/kb");
      expect(deriveRepoSlugFromUrl("ssh://git@git.corp.example.com:2222/ux-demo/skills.git")).toBe(
        "ux-demo",
      );
      expect(deriveRepoSlugFromUrl("ssh://git@git.corp.example.com:2222/skills.git")).toBe(
        "skills",
      );

      const idA = normalizeRepoIdentity("git@git.corp.example.com:ux-demo/kb.git");
      const idB = normalizeRepoIdentity("ssh://deploy@git.corp.example.com:2222/ux-demo/kb.git");
      const idC = normalizeRepoIdentity("https://git.corp.example.com/ux-demo/kb/");
      expect(idA).toBe("git.corp.example.com/ux-demo/kb");
      expect(idB).toBe(idA);
      expect(idC).toBe(idA);

      expect(parseGitRemoteForPr("deploy@git.corp.example.com:group/sub/repo.git")).toEqual({
        scheme: "ssh",
        host: "git.corp.example.com",
        originOrigin: "https://git.corp.example.com",
        ownerRepo: "group/sub/repo",
      });
      // Synthetic `local:<slug>` and `ref:<branch>` tokens MUST NOT be misclassified as SCP remotes
      expect(parseGitRemoteUrl("local:app-bundled")).toBeNull();
      expect(parseGitRemoteUrl("ref:master")).toBeNull();

      expect(
        parseLsRemoteSymrefHead(
          "ref: refs/heads/master\tHEAD\n89abcdef0123456789abcdef0123456789abcdef\tHEAD\n",
        ),
      ).toEqual({
        ref: "master",
        commitSha: "89abcdef0123456789abcdef0123456789abcdef",
      });

      const tmpRoot = await fsp.mkdtemp(nodePath.join(os.tmpdir(), "ntn-ah1503-url-"));
      let httpSrv: Awaited<ReturnType<typeof startSmartGitHttpServer>> | null = null;
      try {
        const homeDir = nodePath.join(tmpRoot, "home");
        const configPath = nodePath.join(tmpRoot, "config", "config.json");
        const twin = new WireNotionTransportTwin();
        twin.seedRootPage(TEST_LIBRARY_ID, "AH-1503 URL & Master Symref");

        // A) `file://` URL with spaces (`%20`) + non-ASCII directory + `master` default branch
        const unicodeDir = nodePath.join(tmpRoot, "corp space 目录");
        await fsp.mkdir(unicodeDir, { recursive: true });
        const bareMaster = nodePath.join(unicodeDir, "ux-kb.git");
        const workMaster = nodePath.join(unicodeDir, "work-kb");
        await fsp.mkdir(bareMaster, { recursive: true });
        await runTestGitAsync(bareMaster, ["init", "--bare", "-q", "--initial-branch=master"]);
        await runTestGitAsync(bareMaster, [
          "config",
          "uploadpack.allowReachableSHA1InWant",
          "true",
        ]);
        await runTestGitAsync(bareMaster, ["config", "uploadpack.allowAnySHA1InWant", "true"]);
        await runTestGitAsync(unicodeDir, ["clone", "-q", bareMaster, workMaster]);
        await runTestGitAsync(workMaster, ["config", "user.email", "ci@corp.example.com"]);
        await runTestGitAsync(workMaster, ["config", "user.name", "Corp CI"]);
        await runTestGitAsync(workMaster, ["checkout", "-q", "-B", "master"]);
        await fsp.mkdir(nodePath.join(workMaster, "skills", "corp-guide"), { recursive: true });
        await fsp.writeFile(
          nodePath.join(workMaster, "skills", "corp-guide", "SKILL.md"),
          '---\nname: "corp-guide"\ndescription: "Master branch handbook"\n---\n# Corp Guide\n',
          "utf8",
        );
        await runTestGitAsync(workMaster, ["add", "-A"]);
        await runTestGitAsync(workMaster, ["commit", "-q", "-m", "feat: initial master commit"]);
        await runTestGitAsync(workMaster, ["push", "-q", "-u", "origin", "master"]);
        await runTestGitAsync(bareMaster, ["symbolic-ref", "HEAD", "refs/heads/master"]);
        const masterHead = await runTestGitAsync(bareMaster, ["rev-parse", "refs/heads/master"]);

        const fileMasterUrl = pathToFileURL(bareMaster).toString();
        expect(fileMasterUrl).toContain("%20");
        expect(extractFileUrlPath(fileMasterUrl)).toBe(nodePath.resolve(bareMaster));

        const storeLayer = StoreLiveLayer({ homeDir, configPath });
        const notionSvc = twin.toNotionService({ homeDir, configPath, minIntervalMs: 5 });
        const liveLayer = Layer.mergeAll(
          storeLayer,
          Layer.succeed(NotionPort, notionSvc),
          UpstreamLiveLayer.pipe(Layer.provide(storeLayer)),
        );
        const runLive = <A, E>(eff: Effect.Effect<A, E, any>) =>
          Effect.runPromise(eff.pipe(Effect.provide(liveLayer)));

        await runLive(
          initLibraryCommand({ rootPageId: TEST_LIBRARY_ID, addDefaultExports: false }),
        );
        const addedFileSrc = await runLive(addSourceCommand({ repoUrl: fileMasterUrl }));
        expect(addedFileSrc.source.name).toBe("ux-kb");
        expect(addedFileSrc.source.ref).toBe("master");
        expect(addedFileSrc.source.pinnedCommit).toBe(masterHead);
        expect(addedFileSrc.registeredSkills).toEqual(["corp-guide"]);

        // B) Real smart-HTTP Git remote (`git ls-remote --symref <url> HEAD`) resolves `master` + SHA in a single ls-remote RTT!
        const httpRoot = nodePath.join(tmpRoot, "http-git-root");
        await fsp.mkdir(httpRoot, { recursive: true });
        const httpBare = nodePath.join(httpRoot, "handbook.git");
        await runTestGitAsync(tmpRoot, ["clone", "--bare", "-q", bareMaster, httpBare]);
        await runTestGitAsync(httpBare, ["symbolic-ref", "HEAD", "refs/heads/master"]);
        await runTestGitAsync(httpBare, ["config", "http.receivepack", "false"]);
        await runTestGitAsync(httpBare, ["config", "uploadpack.allowReachableSHA1InWant", "true"]);
        await runTestGitAsync(httpBare, ["config", "uploadpack.allowAnySHA1InWant", "true"]);
        // Add a different skill name so addSourceCommand registers it cleanly alongside corp-guide
        const workHttp = nodePath.join(tmpRoot, "work-http");
        await runTestGitAsync(tmpRoot, ["clone", "-q", httpBare, workHttp]);
        await runTestGitAsync(workHttp, ["config", "user.email", "ci@corp.example.com"]);
        await runTestGitAsync(workHttp, ["config", "user.name", "Corp CI"]);
        await removeInternalCachePath(nodePath.join(workHttp, "skills", "corp-guide"));
        await fsp.mkdir(nodePath.join(workHttp, "skills", "http-master-skill"), {
          recursive: true,
        });
        await fsp.writeFile(
          nodePath.join(workHttp, "skills", "http-master-skill", "SKILL.md"),
          '---\nname: "http-master-skill"\ndescription: "Served via smart HTTP master"\n---\n# HTTP Master\n',
          "utf8",
        );
        await runTestGitAsync(workHttp, ["add", "-A"]);
        await runTestGitAsync(workHttp, ["commit", "-q", "-m", "feat: http master skill"]);
        await runTestGitAsync(workHttp, ["push", "-q", "origin", "master"]);
        const httpMasterSha = await runTestGitAsync(httpBare, ["rev-parse", "refs/heads/master"]);

        httpSrv = await startSmartGitHttpServer({ projectRoot: httpRoot });
        const httpUrl = `http://127.0.0.1:${httpSrv.port}/handbook.git`;
        const addedHttpSrc = await runLive(addSourceCommand({ repoUrl: httpUrl }));
        expect(addedHttpSrc.source.ref).toBe("master");
        expect(addedHttpSrc.source.pinnedCommit).toBe(httpMasterSha);
        expect(addedHttpSrc.registeredSkills).toEqual(["http-master-skill"]);
        // Verify `/info/refs?service=git-upload-pack` was hit once for ls-remote --symref and once for fetch (no double ls-remote!)
        const infoRefsHits = httpSrv.requestUrls.filter((u) =>
          u.includes("/handbook.git/info/refs?service=git-upload-pack"),
        );
        expect(infoRefsHits.length).toBeLessThanOrEqual(3);

        // C) SCP `git@git.corp.example.com:ux-demo/kb.git` normalizes to `ssh://...` and derives default name `ux-demo/kb`
        const fakeUp = new FakeUpstreamBackend();
        const normalizedScp = "ssh://git@git.corp.example.com/ux-demo/kb.git";
        fakeUp.setRepo(normalizedScp, "master", "3333333333333333333333333333333333333333", [
          {
            path: "skills/scp-skill/SKILL.md",
            bytes: enc('---\nname: "scp-skill"\ndescription: "SCP normalized"\n---\n# SCP\n'),
            executable: false,
          },
        ]);
        const scpLayer = Layer.mergeAll(
          storeLayer,
          Layer.succeed(NotionPort, notionSvc),
          fakeUp.toLayer().pipe(Layer.provide(storeLayer)),
        );
        const addedScp = await Effect.runPromise(
          addSourceCommand({ repoUrl: "git@git.corp.example.com:ux-demo/kb.git" }).pipe(
            Effect.provide(scpLayer),
          ),
        );
        expect(addedScp.source.repoUrl).toBe("ssh://git@git.corp.example.com/ux-demo/kb.git");
        expect(addedScp.source.name).toBe("ux-demo/kb");
        expect(addedScp.source.ref).toBe("master");
      } finally {
        if (httpSrv) await httpSrv.close();
        await removeInternalCachePath(tmpRoot).catch(() => undefined);
        await cleanupSandboxTrashBucket(tmpRoot);
      }
    },
  );

  test("3. NO_PROXY parsing + automatic direct-connect retry when HTTP_PROXY intercepts non-GitHub HTTP Git remote with 403", async () => {
    // 3a) NO_PROXY / no_proxy pure matrix (wildcard, domain suffix, exact host, port match)
    expect(shouldBypassProxyForUrl("https://git.corp.example.com/ux-demo/kb.git", "")).toBe(false);
    expect(shouldBypassProxyForUrl("https://git.corp.example.com/ux-demo/kb.git", "*")).toBe(true);
    expect(
      shouldBypassProxyForUrl(
        "https://git.corp.example.com/ux-demo/kb.git",
        ".corp.example.com, internal.example.org:8443",
      ),
    ).toBe(true);
    expect(
      shouldBypassProxyForUrl("https://corp.example.com/ux-demo/kb.git", "corp.example.com"),
    ).toBe(true);
    expect(
      shouldBypassProxyForUrl("https://evilcorp.example.com/ux-demo/kb.git", "corp.example.com"),
    ).toBe(false);
    expect(
      shouldBypassProxyForUrl(
        "https://git.internal.example.org:8443/ux-demo/kb.git",
        "internal.example.org:8443",
      ),
    ).toBe(true);
    expect(
      shouldBypassProxyForUrl(
        "https://git.internal.example.org/ux-demo/kb.git",
        "internal.example.org:8443",
      ),
    ).toBe(false);

    await withProcessEnvLock(async () => {
      const prevNoProxy = process.env.NO_PROXY;
      const prevLowerNoProxy = process.env.no_proxy;
      const prevHttpProxy = process.env.HTTP_PROXY;
      const prevLowerHttpProxy = process.env.http_proxy;
      const tmpRoot = await fsp.mkdtemp(nodePath.join(os.tmpdir(), "ntn-ah1503-proxy-"));
      let gitSrv: Awaited<ReturnType<typeof startSmartGitHttpServer>> | null = null;
      let blockingProxy: http.Server | null = null;
      try {
        Reflect.deleteProperty(process.env, "NO_PROXY");
        process.env.no_proxy = ".corp.example.com";
        expect(shouldBypassProxyForUrl("https://git.corp.example.com/ux-demo/kb.git")).toBe(true);
        Reflect.deleteProperty(process.env, "no_proxy");

        // 3b) Real end-to-end Git HTTP proxy 403 interception -> direct bypass retry!
        const httpRoot = nodePath.join(tmpRoot, "http-root");
        const bareRepo = nodePath.join(httpRoot, "proxy-retry.git");
        const workRepo = nodePath.join(tmpRoot, "work");
        await fsp.mkdir(bareRepo, { recursive: true });
        await runTestGitAsync(bareRepo, ["init", "--bare", "-q", "--initial-branch=master"]);
        await runTestGitAsync(bareRepo, ["config", "uploadpack.allowReachableSHA1InWant", "true"]);
        await runTestGitAsync(bareRepo, ["config", "uploadpack.allowAnySHA1InWant", "true"]);
        await runTestGitAsync(tmpRoot, ["clone", "-q", bareRepo, workRepo]);
        await runTestGitAsync(workRepo, ["config", "user.email", "ci@corp.example.com"]);
        await runTestGitAsync(workRepo, ["config", "user.name", "Corp CI"]);
        await runTestGitAsync(workRepo, ["checkout", "-q", "-B", "master"]);
        await fsp.mkdir(nodePath.join(workRepo, "skills", "proxy-survivor"), { recursive: true });
        await fsp.writeFile(
          nodePath.join(workRepo, "skills", "proxy-survivor", "SKILL.md"),
          '---\nname: "proxy-survivor"\ndescription: "Direct retry succeeded"\n---\n# Proxy Survivor\n',
          "utf8",
        );
        await runTestGitAsync(workRepo, ["add", "-A"]);
        await runTestGitAsync(workRepo, ["commit", "-q", "-m", "feat: proxy survivor"]);
        await runTestGitAsync(workRepo, ["push", "-q", "-u", "origin", "master"]);
        await runTestGitAsync(bareRepo, ["symbolic-ref", "HEAD", "refs/heads/master"]);
        const expectedSha = await runTestGitAsync(bareRepo, ["rev-parse", "refs/heads/master"]);

        // Dual-stack IPv6 listener on `::` lets `[::ffff:127.0.0.1]` act as a real routable address not in DEFAULT_INTERNAL_NO_PROXY
        gitSrv = await startSmartGitHttpServer({
          projectRoot: httpRoot,
          listenHost: "::",
        });

        let proxyInterceptCount = 0;
        blockingProxy = http.createServer((_req, res) => {
          proxyInterceptCount++;
          res.writeHead(403, { "content-type": "text/plain" });
          res.end("Proxy gateway blocked intranet host (403 Forbidden)");
        });
        await new Promise<void>((resolve, reject) => {
          blockingProxy!.once("error", reject);
          blockingProxy!.listen(0, "127.0.0.1", () => resolve());
        });
        const proxyPort = (blockingProxy.address() as AddressInfo).port;

        process.env.HTTP_PROXY = `http://127.0.0.1:${proxyPort}`;
        process.env.http_proxy = `http://127.0.0.1:${proxyPort}`;

        const mappedUrl = `http://[::ffff:127.0.0.1]:${gitSrv.port}/proxy-retry.git`;
        expect(shouldBypassProxyForUrl(mappedUrl)).toBe(false);

        const storeLayer = StoreLiveLayer({
          homeDir: nodePath.join(tmpRoot, "home"),
          configPath: nodePath.join(tmpRoot, "config", "config.json"),
        });
        const upLayer = makeUpstreamLiveLayer().pipe(Layer.provide(storeLayer));
        const fullLayer = Layer.mergeAll(storeLayer, upLayer);

        const resolved = await Effect.runPromise(
          Effect.gen(function* () {
            const up = yield* UpstreamPort;
            const probed = yield* up.resolveDefaultBranchAndCommit!(mappedUrl);
            const files = yield* up.fetchSubtree({
              repoUrl: mappedUrl,
              commitSha: probed.commitSha,
              sourcePath: "skills/proxy-survivor",
            });
            return { probed, files };
          }).pipe(Effect.provide(fullLayer)),
        );

        // First attempt hit the 403 proxy, automatically retried direct, and remembered the verified direct host for fetchSubtree!
        expect(proxyInterceptCount).toBe(1);
        expect(resolved.probed).toEqual({ ref: "master", commitSha: expectedSha });
        expect(resolved.files.map((f) => f.path)).toEqual(["SKILL.md"]);
      } finally {
        if (blockingProxy) {
          await new Promise<void>((r) => blockingProxy!.close(() => r()));
        }
        if (gitSrv) await gitSrv.close();
        if (prevNoProxy !== undefined) process.env.NO_PROXY = prevNoProxy;
        else Reflect.deleteProperty(process.env, "NO_PROXY");
        if (prevLowerNoProxy !== undefined) process.env.no_proxy = prevLowerNoProxy;
        else Reflect.deleteProperty(process.env, "no_proxy");
        if (prevHttpProxy !== undefined) process.env.HTTP_PROXY = prevHttpProxy;
        else Reflect.deleteProperty(process.env, "HTTP_PROXY");
        if (prevLowerHttpProxy !== undefined) process.env.http_proxy = prevLowerHttpProxy;
        else Reflect.deleteProperty(process.env, "http_proxy");
        await removeInternalCachePath(tmpRoot).catch(() => undefined);
        await cleanupSandboxTrashBucket(tmpRoot);
      }
    });
  });

  test.concurrent(
    "4. attach --path and migrate --push automatically expand non-empty Root Prefix so subsequent upstream apply never false-retires",
    async () => {
      expect(expandRootPrefixForPaths("", ["skills/second"])).toBeNull();
      expect(expandRootPrefixForPaths("skills/first", ["skills/first"])).toBeNull();
      expect(
        expandRootPrefixForPaths("skills/first", ["skills/second", "skills/second/nested"]),
      ).toBe("skills/first,skills/second");

      const tmpRoot = await fsp.mkdtemp(nodePath.join(os.tmpdir(), "ntn-ah1503-root-"));
      try {
        const { bareA, workA } = await cloneGitPairFixture(tmpRoot);
        const homeDir = nodePath.join(tmpRoot, "home");
        const configPath = nodePath.join(tmpRoot, "config", "config.json");
        const exportDir = nodePath.join(tmpRoot, "exports");
        const twin = new WireNotionTransportTwin();
        twin.seedRootPage(TEST_LIBRARY_ID, "AH-1503 Root Prefix Auto-Maintain");

        await fsp.mkdir(nodePath.join(workA, "skills", "first-alpha"), { recursive: true });
        await fsp.mkdir(nodePath.join(workA, "skills", "second-beta"), { recursive: true });
        await fsp.writeFile(
          nodePath.join(workA, "skills", "first-alpha", "SKILL.md"),
          '---\nname: "first-alpha"\ndescription: "First scoped skill"\n---\n# First Alpha\n',
          "utf8",
        );
        await fsp.writeFile(
          nodePath.join(workA, "skills", "second-beta", "SKILL.md"),
          '---\nname: "second-beta"\ndescription: "Second sibling skill"\n---\n# Second Beta\n',
          "utf8",
        );
        await runTestGitAsync(workA, ["add", "-A"]);
        await runTestGitAsync(workA, ["commit", "-q", "-m", "feat: first and second"]);
        await runTestGitAsync(workA, ["push", "-q", "origin", "main"]);

        const storeLayer = StoreLiveLayer({ homeDir, configPath });
        const layer = Layer.mergeAll(
          storeLayer,
          Layer.succeed(
            NotionPort,
            twin.toNotionService({ homeDir, configPath, minIntervalMs: 5 }),
          ),
          UpstreamLiveLayer.pipe(Layer.provide(storeLayer)),
        );
        const runLive = <A, E>(eff: Effect.Effect<A, E, any>) =>
          Effect.runPromise(eff.pipe(Effect.provide(layer)));

        await runLive(initLibraryCommand({ rootPageId: TEST_LIBRARY_ID, exportDirs: [exportDir] }));

        const repoUrl = pathToFileURL(bareA).toString();
        const added = await runLive(
          addSourceCommand({
            repoUrl,
            name: "scoped-corp-src",
            rootPrefix: "skills/first-alpha",
            visibility: "always",
          }),
        );
        expect(added.registeredSkills).toEqual(["first-alpha"]);

        // Create draft `second-beta` in Notion and attach via `--path skills/second-beta`
        const draftBetaDir = nodePath.join(tmpRoot, "draft-beta");
        await fsp.mkdir(draftBetaDir, { recursive: true });
        await fsp.writeFile(
          nodePath.join(draftBetaDir, "SKILL.md"),
          '---\nname: "second-beta"\ndescription: "Second sibling skill"\n---\n# Second Beta\n',
          "utf8",
        );
        await runLive(
          createNewSkillCommand({ dir: draftBetaDir, visibility: "always", adopt: false }),
        );
        await runLive(
          attachSkillsBatchCommand({
            names: ["second-beta"],
            sourceQuery: "scoped-corp-src",
            sourcePath: "skills/second-beta",
          }),
        );

        const srcAfterAttach = await runLive(
          Effect.gen(function* () {
            const notion = yield* NotionPort;
            return yield* notion.getSourceRecord(added.source.id);
          }),
        );
        expect(srcAfterAttach?.rootPrefix).toBe("skills/first-alpha,skills/second-beta");

        // Create draft `third-gamma` in Notion and graduate via `migrate --to-repo workA --subdir ops --push`
        const draftGammaDir = nodePath.join(tmpRoot, "draft-gamma");
        await fsp.mkdir(draftGammaDir, { recursive: true });
        await fsp.writeFile(
          nodePath.join(draftGammaDir, "SKILL.md"),
          '---\nname: "third-gamma"\ndescription: "Graduated into ops/"\n---\n# Third Gamma\n',
          "utf8",
        );
        await runLive(
          createNewSkillCommand({ dir: draftGammaDir, visibility: "always", adopt: false }),
        );
        const migRep = await runLive(
          migrateSkillsCommand({
            names: ["third-gamma"],
            toRepoDir: workA,
            subdir: "ops",
            push: true,
          }),
        );
        expect(migRep.reboundInNotion).toBe(true);

        const srcAfterMigrate = await runLive(
          Effect.gen(function* () {
            const notion = yield* NotionPort;
            return yield* notion.getSourceRecord(added.source.id);
          }),
        );
        expect(srcAfterMigrate?.rootPrefix).toBe(
          "skills/first-alpha,skills/second-beta,ops/third-gamma",
        );

        // Advance upstream commit and run `upstreamCheckOrApplyCommand({ apply: true })` -> ZERO false `outside_root_prefix` retirements!
        await fsp.writeFile(
          nodePath.join(workA, "skills", "first-alpha", "SKILL.md"),
          '---\nname: "first-alpha"\ndescription: "First scoped skill v2"\n---\n# First Alpha v2\n',
          "utf8",
        );
        await runTestGitAsync(workA, ["add", "-A"]);
        await runTestGitAsync(workA, ["commit", "-q", "-m", "chore: update first-alpha v2"]);
        await runTestGitAsync(workA, ["push", "-q", "origin", "main"]);

        const upRep = await runLive(upstreamCheckOrApplyCommand({ apply: true }));
        expect(upRep.recommendedExitCode).toBe(0);
        expect(upRep.retiredSkillsCount).toBe(0);
        expect(upRep.sources[0]?.retiredSkills ?? []).toEqual([]);
        expect(upRep.sources[0]?.updatedSkills).toEqual(["first-alpha"]);
        expect((await fsp.readdir(exportDir)).sort()).toEqual([
          "first-alpha",
          "second-beta",
          "third-gamma",
        ]);
      } finally {
        await removeInternalCachePath(tmpRoot).catch(() => undefined);
        await cleanupSandboxTrashBucket(tmpRoot);
      }
    },
  );

  test.concurrent(
    "5. Cross-host off-profile soft-skip (sync empty-pin guard + upstream --all exit 0 for off-profile vs exit 75 for on-profile / zero-child) & dead-source fetchSubtree negative cache",
    async () => {
      const tmpRoot = await fsp.mkdtemp(nodePath.join(os.tmpdir(), "ntn-ah1503-offprof-"));
      let deadHttpSrv: Awaited<ReturnType<typeof startSmartGitHttpServer>> | null = null;
      try {
        const homeDir = nodePath.join(tmpRoot, "home");
        const configPath = nodePath.join(tmpRoot, "config", "config.json");
        const exportDir = nodePath.join(tmpRoot, "exports");
        const twin = new WireNotionTransportTwin();
        twin.seedRootPage(TEST_LIBRARY_ID, "AH-1503 Cross-Host Profiles");

        let resolveHeadCalls = 0;
        const unreachableRepo = "ssh://git@git.corp.example.com/ux-demo/kb.git";
        const publicRepo = "https://github.com/acme/public-tools.git";
        const c1 = "1111111111111111111111111111111111111111";

        const baseFakeUp = new FakeUpstreamBackend();
        baseFakeUp.setRepo(unreachableRepo, "master", c1, [
          {
            path: "skills/corp-handbook/SKILL.md",
            bytes: enc(
              '---\nname: "corp-handbook"\ndescription: "Company-only handbook"\n---\n# Corp Handbook\n',
            ),
            executable: false,
          },
        ]);
        baseFakeUp.setRepo(publicRepo, "main", c1, [
          {
            path: "skills/public-lint/SKILL.md",
            bytes: enc(
              '---\nname: "public-lint"\ndescription: "Default profile lint"\n---\n# Public Lint\n',
            ),
            executable: false,
          },
        ]);

        let corpReachable = true;
        const storeLayer = StoreLiveLayer({ homeDir, configPath });
        const customUpLayer = Layer.effect(
          UpstreamPort,
          Effect.gen(function* () {
            const delegate = yield* Effect.provide(
              Effect.gen(function* () {
                return yield* UpstreamPort;
              }),
              baseFakeUp.toLayer(),
            );
            return UpstreamPort.of({
              ...delegate,
              resolveHeadCommit: (repoUrl, ref) =>
                Effect.suspend(() => {
                  if (repoUrl === unreachableRepo) {
                    resolveHeadCalls++;
                    if (!corpReachable) {
                      return Effect.fail(
                        new UpstreamError({
                          url: repoUrl,
                          message: `Cannot resolve ref '${ref}' on ${repoUrl}: ssh: Could not resolve hostname git.corp.example.com`,
                        }),
                      );
                    }
                  }
                  return delegate.resolveHeadCommit(repoUrl, ref);
                }),
            });
          }),
        ).pipe(Layer.provide(storeLayer));

        const layer = Layer.mergeAll(
          storeLayer,
          Layer.succeed(
            NotionPort,
            twin.toNotionService({ homeDir, configPath, minIntervalMs: 5 }),
          ),
          customUpLayer,
        );
        const runHost = <A, E>(eff: Effect.Effect<A, E, any>) =>
          Effect.runPromise(eff.pipe(Effect.provide(layer)));

        // Host machine has `profiles: ["default"]` (outside corporate VPN)
        const { binding: b } = await runHost(
          initLibraryCommand({
            rootPageId: TEST_LIBRARY_ID,
            profiles: ["default"],
            exportDirs: [exportDir],
          }),
        );
        await runHost(
          addSourceCommand({
            repoUrl: publicRepo,
            name: "public-tools",
            policy: "track",
            visibility: "always",
            profiles: ["default"],
          }),
        );
        const corpSrcAdded = await runHost(
          addSourceCommand({
            repoUrl: unreachableRepo,
            name: "corp-kb",
            policy: "manual",
            visibility: "always",
            profiles: ["company", "pro"],
          }),
        );

        // Now disconnect corporate network!
        corpReachable = false;
        resolveHeadCalls = 0;

        // 5a) Daily `sync` empty-pin guard: clear pinnedCommit on off-profile `corp-kb` -> `syncCommand({ full: true })` MUST make 0 `resolveHeadCommit` calls to `corp-kb`!
        await runHost(
          Effect.gen(function* () {
            const notion = yield* NotionPort;
            yield* notion.updateSourceProps({
              libraryId: TEST_LIBRARY_ID,
              sourcesDs: b.sources_ds,
              sourceId: corpSrcAdded.source.id,
              pinnedCommit: "",
            });
          }),
        );
        await runHost(syncCommand({ full: true, dedupeWindowMs: 0 }));
        expect(resolveHeadCalls).toBe(0);

        // Restore pinnedCommit and run `sync --upstream --all` (`includeManual: true`):
        // Off-profile unreachable `corp-kb` (1 active skill with profiles=["company","pro"], host=["default"]) MUST soft-skip with exit 0!
        await runHost(
          Effect.gen(function* () {
            const notion = yield* NotionPort;
            yield* notion.updateSourceProps({
              libraryId: TEST_LIBRARY_ID,
              sourcesDs: b.sources_ds,
              sourceId: corpSrcAdded.source.id,
              pinnedCommit: c1,
            });
          }),
        );

        const offProfileUp = await runHost(
          upstreamCheckOrApplyCommand({ apply: true, includeManual: true, syncLocal: true }),
        );
        expect(offProfileUp.recommendedExitCode).toBe(0);
        expect(offProfileUp.failed).toBe(0);
        expect(offProfileUp.retryableFailures).toBe(0);
        expect(offProfileUp.skippedUnreachableOffProfile).toBe(1);
        const corpCheckItem = offProfileUp.sources.find((s) => s.sourceName === "corp-kb")!;
        expect(corpCheckItem.status).toBe("skipped_unreachable_off_profile_source");
        expect(corpCheckItem.note).toContain("Off-profile source");

        // 5b) On-profile active child skill (`profiles: ["default", "company"]`) MUST NEVER mask failure -> exit 75!
        await runHost(
          setSkillMetaCommand({
            name: "corp-handbook",
            addProfiles: ["default"],
          }),
        );
        const onProfileUp = await runHost(
          upstreamCheckOrApplyCommand({ apply: true, includeManual: true }),
        );
        expect(onProfileUp.recommendedExitCode).toBe(75);
        expect(onProfileUp.failed).toBe(1);
        expect(onProfileUp.retryableFailures).toBe(1);
        expect(onProfileUp.sources.find((s) => s.sourceName === "corp-kb")?.status).toBe("failed");

        // 5c) Newly created source with 0 active child skills MUST also fail closed with exit 75!
        await runHost(
          setSkillMetaCommand({
            name: "corp-handbook",
            rmProfiles: ["default"],
          }),
        );
        await runHost(
          Effect.gen(function* () {
            const notion = yield* NotionPort;
            yield* notion.createSourcePage({
              libraryId: TEST_LIBRARY_ID,
              sourcesDs: b.sources_ds,
              name: "empty-corp-source",
              repoUrl: unreachableRepo,
              ref: "master",
              pinnedCommit: c1,
              policy: "track",
              enabled: true,
            });
          }),
        );
        const emptyChildUp = await runHost(
          upstreamCheckOrApplyCommand({ apply: true, includeManual: true }),
        );
        expect(emptyChildUp.recommendedExitCode).toBe(75);
        expect(emptyChildUp.sources.find((s) => s.sourceName === "empty-corp-source")?.status).toBe(
          "failed",
        );
        expect(emptyChildUp.sources.find((s) => s.sourceName === "corp-kb")?.status).toBe(
          "skipped_unreachable_off_profile_source",
        );

        // 5d) Dead-source `fetchSubtree` fast short-circuit (0 fallback to 120s ensureFullCommitTree!) & same-round negative cache
        deadHttpSrv = await startSmartGitHttpServer({
          projectRoot: tmpRoot,
          onRequest: () => 401,
        });
        const deadUrl = `http://127.0.0.1:${deadHttpSrv.port}/private-dead.git`;
        const deadUpLayer = Layer.mergeAll(
          storeLayer,
          makeUpstreamLiveLayer().pipe(Layer.provide(storeLayer)),
        );

        const sameRoundOutcome = await Effect.runPromise(
          Effect.gen(function* () {
            const up = yield* UpstreamPort;
            const firstFetchRes = yield* Effect.result(
              up.fetchSubtree({
                repoUrl: deadUrl,
                commitSha: c1,
                sourcePath: "skills/alpha",
              }),
            );
            const requestsAfterFirstSubtree = deadHttpSrv!.requestUrls.length;
            const secondFetchRes = yield* Effect.result(
              up.fetchSubtree({
                repoUrl: deadUrl,
                commitSha: c1,
                sourcePath: "skills/beta",
              }),
            );
            const headAfterNegCache = yield* Effect.result(up.resolveHeadCommit(deadUrl, "main"));
            return {
              firstFetchRes,
              requestsAfterFirstSubtree,
              secondFetchRes,
              headAfterNegCache,
            };
          }).pipe(Effect.provide(deadUpLayer)),
        );
        expect(sameRoundOutcome.firstFetchRes._tag).toBe("Failure");
        // Exactly 1 sparse `git fetch` attempt hit `/info/refs` — NO second full fetch from ensureFullCommitTree!
        expect(sameRoundOutcome.requestsAfterFirstSubtree).toBe(1);
        // Subsequent `fetchSubtree` and `resolveHeadCommit` in the same Layer scope hit negative cache in 0ms with 0 extra HTTP requests!
        expect(sameRoundOutcome.secondFetchRes._tag).toBe("Failure");
        expect(sameRoundOutcome.headAfterNegCache._tag).toBe("Failure");
        expect(deadHttpSrv.requestUrls.length).toBe(1);
      } finally {
        if (deadHttpSrv) await deadHttpSrv.close();
        await removeInternalCachePath(tmpRoot).catch(() => undefined);
        await cleanupSandboxTrashBucket(tmpRoot);
      }
    },
  );

  test("6. [P1-1] Upstream negative-cache Layer lifecycle isolation, SSH transient 1x retry without poisoning, and single-commit 'not our ref' exclusion", async () => {
    // Pure predicate checks
    expect(
      isSshTransientHandshakeError(
        "kex_exchange_identification: Connection closed by 10.20.30.40 port 22",
      ),
    ).toBe(true);
    expect(isSshTransientHandshakeError("read: Connection reset by peer")).toBe(true);
    expect(isSshTransientHandshakeError("Write failed: Broken pipe")).toBe(true);
    expect(isSshTransientHandshakeError("Permission denied (publickey).")).toBe(false);

    expect(
      isRepoLevelUnreachableOrAuthFailure(
        "Failed fetching repo@deadbeef: fatal: remote error: upload-pack: not our ref deadbeef",
      ),
    ).toBe(false);
    expect(
      isRepoLevelUnreachableOrAuthFailure(
        "error: Server does not allow request for unadvertised object 99999999",
      ),
    ).toBe(false);
    expect(isRepoLevelUnreachableOrAuthFailure("fatal: couldn't find remote ref deadbeef")).toBe(
      false,
    );
    expect(isRepoLevelUnreachableOrAuthFailure("fatal: bad object 99999999")).toBe(false);
    expect(isRepoLevelUnreachableOrAuthFailure("fatal: reference is not a tree: 99999999")).toBe(
      false,
    );
    expect(isRepoLevelUnreachableOrAuthFailure("fatal: unable to read tree (99999999)")).toBe(
      false,
    );
    expect(
      isRepoLevelUnreachableOrAuthFailure(
        "ssh: Could not resolve hostname git.corp.example.com: nodename nor servname provided",
      ),
    ).toBe(true);
    expect(
      isRepoLevelUnreachableOrAuthFailure(
        "fatal: Authentication failed for 'https://git.corp.example.com/team/kb.git/'",
      ),
    ).toBe(true);
    expect(
      isRepoLevelUnreachableOrAuthFailure(
        "kex_exchange_identification: Connection closed by 10.20.30.40 port 22",
      ),
    ).toBe(true);

    await withProcessEnvLock(async () => {
      const prevGitSshCommand = process.env.GIT_SSH_COMMAND;
      const tmpRoot = await fsp.mkdtemp(nodePath.join(os.tmpdir(), "ntn-ah1503-p11-"));
      let httpSrv: Awaited<ReturnType<typeof startSmartGitHttpServer>> | null = null;
      try {
        const httpRoot = nodePath.join(tmpRoot, "http-root");
        const bareRepo = nodePath.join(httpRoot, "intranet-kb.git");
        const workRepo = nodePath.join(tmpRoot, "work");
        await fsp.mkdir(bareRepo, { recursive: true });
        await runTestGitAsync(bareRepo, ["init", "--bare", "-q", "--initial-branch=master"]);
        await runTestGitAsync(bareRepo, ["config", "uploadpack.allowReachableSHA1InWant", "true"]);
        await runTestGitAsync(tmpRoot, ["clone", "-q", bareRepo, workRepo]);
        await runTestGitAsync(workRepo, ["config", "user.email", "ci@corp.example.com"]);
        await runTestGitAsync(workRepo, ["config", "user.name", "Corp CI"]);
        await runTestGitAsync(workRepo, ["checkout", "-q", "-B", "master"]);
        await fsp.mkdir(nodePath.join(workRepo, "skills", "ssh-survivor"), { recursive: true });
        await fsp.writeFile(
          nodePath.join(workRepo, "skills", "ssh-survivor", "SKILL.md"),
          '---\nname: "ssh-survivor"\ndescription: "Recovered after SSH transient close"\n---\n# SSH Survivor\n',
          "utf8",
        );
        await runTestGitAsync(workRepo, ["add", "-A"]);
        await runTestGitAsync(workRepo, ["commit", "-q", "-m", "feat: ssh survivor"]);
        await runTestGitAsync(workRepo, ["push", "-q", "-u", "origin", "master"]);
        await runTestGitAsync(bareRepo, ["symbolic-ref", "HEAD", "refs/heads/master"]);
        const headSha = await runTestGitAsync(bareRepo, ["rev-parse", "refs/heads/master"]);

        // (A) Lifecycle isolation across separate UpstreamLiveLayer invocations + single-commit 'not our ref' exclusion
        let force503 = true;
        httpSrv = await startSmartGitHttpServer({
          projectRoot: httpRoot,
          onRequest: () => (force503 ? 503 : null),
        });
        const httpUrl = `http://127.0.0.1:${httpSrv.port}/intranet-kb.git`;
        const storeLayer = StoreLiveLayer({
          homeDir: nodePath.join(tmpRoot, "home"),
          configPath: nodePath.join(tmpRoot, "config", "config.json"),
        });
        const sharedSingletonLayer = Layer.mergeAll(
          storeLayer,
          UpstreamLiveLayer.pipe(Layer.provide(storeLayer)),
        );

        // Invocation #1 (e.g., MCP call 1): 503 triggers same-invocation negative cache
        const call1Fail = await Effect.runPromise(
          Effect.result(
            Effect.gen(function* () {
              const up = yield* UpstreamPort;
              return yield* up.resolveHeadCommit(httpUrl, "master");
            }).pipe(Effect.provide(sharedSingletonLayer)),
          ),
        );
        expect(call1Fail._tag).toBe("Failure");

        // Server recovers immediately (within the 30s negative cache TTL); Invocation #2 MUST NOT see stale negative cache from Invocation #1!
        force503 = false;
        const missingRebasedSha = "9999999999999999999999999999999999999999";
        const call2RecoveredAndMissingCommit = await Effect.runPromise(
          Effect.gen(function* () {
            const up = yield* UpstreamPort;
            // Probe unadvertised/rebased historical commit FIRST in the same invocation (simulating oldSubtreeFiles / oldDisc)
            const missingFetch = yield* Effect.result(
              up.fetchSubtree({
                repoUrl: httpUrl,
                commitSha: missingRebasedSha,
                sourcePath: "skills/ssh-survivor",
              }),
            );
            // Because 'not our ref' / 'couldn't find remote ref' is single-commit, subsequent HEAD resolution & fetchSubtree in the SAME invocation MUST succeed!
            const liveHead = yield* up.resolveHeadCommit(httpUrl, "master");
            const liveFiles = yield* up.fetchSubtree({
              repoUrl: httpUrl,
              commitSha: liveHead,
              sourcePath: "skills/ssh-survivor",
            });
            return { missingFetch, liveHead, liveFiles };
          }).pipe(Effect.provide(sharedSingletonLayer)),
        );
        expect(call2RecoveredAndMissingCommit.missingFetch._tag).toBe("Failure");
        expect(call2RecoveredAndMissingCommit.liveHead).toBe(headSha);
        expect(call2RecoveredAndMissingCommit.liveFiles.map((f) => f.path)).toEqual(["SKILL.md"]);

        // (B) SSH port-22 first-handshake transient disconnect retries 1x after backoff and succeeds without poisoning negative cache!
        const sshCounterFile = nodePath.join(tmpRoot, "ssh-attempts.txt");
        const fakeSshScript = nodePath.join(tmpRoot, "fake-ssh.sh");
        await fsp.writeFile(
          fakeSshScript,
          [
            "#!/usr/bin/env bash",
            "set -eu",
            'if [ "${1:-}" = "-G" ]; then exit 0; fi',
            `COUNT_FILE=${JSON.stringify(sshCounterFile)}`,
            `BARE_REPO=${JSON.stringify(bareRepo)}`,
            'CUR=0; if [ -f "$COUNT_FILE" ]; then CUR=$(cat "$COUNT_FILE"); fi',
            "NEXT=$((CUR + 1))",
            'printf "%s" "$NEXT" > "$COUNT_FILE"',
            'if [ "$NEXT" -eq 1 ]; then',
            '  echo "kex_exchange_identification: Connection closed by 10.20.30.40 port 22" >&2',
            "  exit 255",
            "fi",
            'LAST_ARG="${@: -1}"',
            'if [[ "$LAST_ARG" == git-upload-pack* ]]; then',
            '  exec git-upload-pack "$BARE_REPO"',
            "fi",
            'exec git upload-pack "$BARE_REPO"',
            "",
          ].join("\n"),
          { encoding: "utf8", mode: 0o755 },
        );
        process.env.GIT_SSH_COMMAND = fakeSshScript;

        const sshFastRetryLayer = Layer.mergeAll(
          storeLayer,
          makeUpstreamLiveLayer({ sshRetryBackoffMs: 20 }).pipe(Layer.provide(storeLayer)),
        );
        const sshUrl = "git@git.corp.example.com:ux-demo/intranet-kb.git";
        const sshOutcome = await Effect.runPromise(
          Effect.gen(function* () {
            const up = yield* UpstreamPort;
            const probed = yield* up.resolveDefaultBranchAndCommit!(sshUrl);
            const lsRemoteAttempts = Number(
              yield* Effect.promise(() => fsp.readFile(sshCounterFile, "utf8")),
            );
            const files = yield* up.fetchSubtree({
              repoUrl: sshUrl,
              commitSha: probed.commitSha,
              sourcePath: "skills/ssh-survivor",
            });
            return { probed, lsRemoteAttempts, files };
          }).pipe(Effect.provide(sshFastRetryLayer)),
        );
        expect(sshOutcome.probed).toEqual({ ref: "master", commitSha: headSha });
        // 1 transient port-22 disconnect + 1 automatic retry = 2 SSH invocations for ls-remote
        expect(sshOutcome.lsRemoteAttempts).toBe(2);
        expect(sshOutcome.files.map((f) => f.path)).toEqual(["SKILL.md"]);

        // When SSH transient disconnect persists across both initial attempt and 1x retry, negative cache records after attempt #2!
        const alwaysFailCounter = nodePath.join(tmpRoot, "ssh-always-fail.txt");
        const alwaysFailSsh = nodePath.join(tmpRoot, "fake-ssh-fail.sh");
        await fsp.writeFile(
          alwaysFailSsh,
          [
            "#!/usr/bin/env bash",
            "set -eu",
            'if [ "${1:-}" = "-G" ]; then exit 0; fi',
            `COUNT_FILE=${JSON.stringify(alwaysFailCounter)}`,
            'CUR=0; if [ -f "$COUNT_FILE" ]; then CUR=$(cat "$COUNT_FILE"); fi',
            'printf "%s" "$((CUR + 1))" > "$COUNT_FILE"',
            'echo "kex_exchange_identification: Connection closed by 10.20.30.40 port 22" >&2',
            "exit 255",
            "",
          ].join("\n"),
          { encoding: "utf8", mode: 0o755 },
        );
        process.env.GIT_SSH_COMMAND = alwaysFailSsh;
        const deadSshUrl = "git@dead-ssh.corp.example.com:ux-demo/down.git";
        const persistentSshFail = await Effect.runPromise(
          Effect.gen(function* () {
            const up = yield* UpstreamPort;
            const r1 = yield* Effect.result(up.resolveHeadCommit(deadSshUrl, "master"));
            const afterR1 = Number(
              yield* Effect.promise(() => fsp.readFile(alwaysFailCounter, "utf8")),
            );
            const r2 = yield* Effect.result(up.resolveHeadCommit(deadSshUrl, "master"));
            const afterR2 = Number(
              yield* Effect.promise(() => fsp.readFile(alwaysFailCounter, "utf8")),
            );
            return { r1, afterR1, r2, afterR2 };
          }).pipe(Effect.provide(sshFastRetryLayer)),
        );
        expect(persistentSshFail.r1._tag).toBe("Failure");
        expect(persistentSshFail.afterR1).toBe(2);
        expect(persistentSshFail.r2._tag).toBe("Failure");
        expect(persistentSshFail.afterR2).toBe(2);
      } finally {
        if (httpSrv) await httpSrv.close();
        if (prevGitSshCommand !== undefined) process.env.GIT_SSH_COMMAND = prevGitSshCommand;
        else Reflect.deleteProperty(process.env, "GIT_SSH_COMMAND");
        await removeInternalCachePath(tmpRoot).catch(() => undefined);
        await cleanupSandboxTrashBucket(tmpRoot);
      }
    });
  });

  test.concurrent(
    "7. [P1-2 & P1-3] push --overwrite description-only change locks Custom Description=true on tracked skills, and isNotionMarkdownEquivalent is symmetric on left mixed-state Markdown",
    async () => {
      // [P1-3] Left-side mixed state (Notion-rendered `shell` body + appended raw `sh` Local Patch & compact table) vs right-side raw upstream SKILL.md
      const notionRenderedBase = [
        "# Ops Runbook",
        "",
        "```shell",
        "ops-cli check --json </dev/null",
        "```",
      ].join("\n");
      const rawLocalPatchPart = [
        "## Local Addition",
        "",
        "```sh",
        "ops-cli verify --strict </dev/null",
        "```",
        "",
        "| Key | Value |",
        "|---|---|",
        "| `mode` | strict |",
      ].join("\n");
      const mixedLeftMd = `${notionRenderedBase}\n\n${rawLocalPatchPart}`;
      const rawUpstreamFullMd = [
        "---",
        'name: "ops-runbook"',
        'description: "Upstream ops runbook"',
        "---",
        "",
        "# Ops Runbook",
        "",
        "```sh",
        "ops-cli check --json </dev/null",
        "```",
        "",
        rawLocalPatchPart,
        "",
      ].join("\n");

      expect(isNotionMarkdownEquivalent(mixedLeftMd, rawUpstreamFullMd)).toBe(true);
      expect(isNotionMarkdownEquivalent(rawUpstreamFullMd, mixedLeftMd)).toBe(true);
      expect(
        isNotionMarkdownEquivalent(mixedLeftMd, rawUpstreamFullMd.replace("strict", "relaxed")),
      ).toBe(false);

      // [P1-2] End-to-end: pushOverwriteDirectoryCommand with description-only edit on a tracked skill sets customDescription=true and survives upstream apply!
      const tmpRoot = await fsp.mkdtemp(nodePath.join(os.tmpdir(), "ntn-ah1503-p12-"));
      try {
        const homeDir = nodePath.join(tmpRoot, "home");
        const configPath = nodePath.join(tmpRoot, "config", "config.json");
        const exportDir = nodePath.join(tmpRoot, "exports");
        const twin = new WireNotionTransportTwin();
        twin.seedRootPage(TEST_LIBRARY_ID, "AH-1503 Custom Description Lock");
        const fakeUpstream = new FakeUpstreamBackend();
        const layer = twin.makeCoreWireLayer({
          homeDir,
          configPath,
          fakeUpstream,
          minIntervalMs: 5,
        });
        const runWire = <A, E>(eff: Effect.Effect<A, E, any>) =>
          Effect.runPromise(eff.pipe(Effect.provide(layer)));

        await runWire(initLibraryCommand({ rootPageId: TEST_LIBRARY_ID, exportDirs: [exportDir] }));

        const repoUrl = "https://git.corp.example.com/team/runbooks.git";
        const c1 = "1111111111111111111111111111111111111111";
        const c2 = "2222222222222222222222222222222222222222";
        fakeUpstream.setRepo(repoUrl, "main", c1, [
          {
            path: "skills/ops-runbook/SKILL.md",
            bytes: enc(
              '---\nname: "ops-runbook"\ndescription: "Upstream description v1"\n---\n# Ops Runbook v1\n',
            ),
            executable: false,
          },
        ]);
        await runWire(
          addSourceCommand({
            repoUrl,
            name: "corp-runbooks",
            visibility: "always",
          }),
        );

        // Overwrite ONLY description (body `# Ops Runbook v1` is unchanged!)
        const localEditDir = nodePath.join(tmpRoot, "local-ops-runbook");
        await fsp.mkdir(localEditDir, { recursive: true });
        await fsp.writeFile(
          nodePath.join(localEditDir, "SKILL.md"),
          '---\nname: "ops-runbook"\ndescription: "Pinned custom description"\n---\n# Ops Runbook v1\n',
          "utf8",
        );
        const pushRep = await runWire(
          pushOverwriteDirectoryCommand({
            dir: localEditDir,
            toSkillName: "ops-runbook",
          }),
        );
        expect(pushRep.updatedMain).toBe(false);
        expect(pushRep.descriptionChanged).toEqual({
          from: "Upstream description v1",
          to: "Pinned custom description",
        });

        const skillAfterOverwrite = await runWire(
          Effect.gen(function* () {
            const notion = yield* NotionPort;
            return yield* notion.getSkillRecord(pushRep.targetSkillId);
          }),
        );
        expect(skillAfterOverwrite?.description).toBe("Pinned custom description");
        expect(skillAfterOverwrite?.customDescription).toBe(true);
        expect(skillAfterOverwrite?.customMain).toBe(false);

        // Advance upstream to c2 with new upstream description & new body: customDescription=true MUST protect user's description!
        fakeUpstream.setRepo(repoUrl, "main", c2, [
          {
            path: "skills/ops-runbook/SKILL.md",
            bytes: enc(
              '---\nname: "ops-runbook"\ndescription: "Upstream description v2"\n---\n# Ops Runbook v2\n',
            ),
            executable: false,
          },
        ]);
        const upApply = await runWire(
          upstreamCheckOrApplyCommand({ apply: true, syncLocal: true }),
        );
        expect(upApply.applied).toBe(1);

        const skillAfterUpstream = await runWire(
          Effect.gen(function* () {
            const notion = yield* NotionPort;
            return yield* notion.getSkillRecord(pushRep.targetSkillId);
          }),
        );
        expect(skillAfterUpstream?.description).toBe("Pinned custom description");
        expect(skillAfterUpstream?.customDescription).toBe(true);
        const exportedMd = await fsp.readFile(
          nodePath.join(exportDir, "ops-runbook", "SKILL.md"),
          "utf8",
        );
        expect(exportedMd).toContain("Pinned custom description");
        expect(exportedMd).toContain("# Ops Runbook v2");

        // Native Notion skill (`originSourceId === null`) description-only overwrite keeps customDescription=false
        const nativeDir = nodePath.join(tmpRoot, "native-note");
        await fsp.mkdir(nativeDir, { recursive: true });
        await fsp.writeFile(
          nodePath.join(nativeDir, "SKILL.md"),
          '---\nname: "native-note"\ndescription: "Native v1"\n---\n# Native Note\n',
          "utf8",
        );
        const createdNative = await runWire(
          createNewSkillCommand({ dir: nativeDir, visibility: "always", adopt: false }),
        );
        await fsp.writeFile(
          nodePath.join(nativeDir, "SKILL.md"),
          '---\nname: "native-note"\ndescription: "Native v2"\n---\n# Native Note\n',
          "utf8",
        );
        await runWire(
          pushOverwriteDirectoryCommand({ dir: nativeDir, toSkillName: "native-note" }),
        );
        const nativeAfter = await runWire(
          Effect.gen(function* () {
            const notion = yield* NotionPort;
            return yield* notion.getSkillRecord(createdNative.skillId);
          }),
        );
        expect(nativeAfter?.description).toBe("Native v2");
        expect(nativeAfter?.customDescription).toBe(false);
      } finally {
        await removeInternalCachePath(tmpRoot).catch(() => undefined);
        await cleanupSandboxTrashBucket(tmpRoot);
      }
    },
  );

  test.concurrent(
    "8. [P1-4 & P2-1] RFC 8089 single-slash file:/abs/path, non-domain scheme:a/b SCP guard, pathToFileURL readonly match & HTTP(S) URL credential redaction",
    async () => {
      // [P1-4] Single-slash `file:/abs/path` & percent-encoded spaces
      expect(extractFileUrlPath("file:/tmp/corp%20space/repo.git")).toBe(
        nodePath.resolve("/tmp/corp space/repo.git"),
      );
      const parsedSingleSlash = parseGitRemoteUrl("file:/tmp/corp%20space/repo.git");
      expect(parsedSingleSlash?.scheme).toBe("file");
      expect(parsedSingleSlash?.filePath).toBe(nodePath.resolve("/tmp/corp space/repo.git"));
      expect(parsedSingleSlash?.normalizedUrl).toBe("file:///tmp/corp%20space/repo.git");
      expect(normalizeGitRemoteUrl("file:/tmp/demo/repo.git")).toBe("file:///tmp/demo/repo.git");

      // Non-domain `scheme:a/b` internal tokens MUST NOT mis-hit SCP!
      expect(parseGitRemoteUrl("local:source/skill")).toBeNull();
      expect(normalizeGitRemoteUrl("local:source/skill")).toBe("local:source/skill");
      expect(parseGitRemoteUrl("ref:feat/intranet-v2")).toBeNull();
      expect(parseGitRemoteUrl("local:archive.git")).toBeNull();
      expect(parseGitRemoteUrl("git.corp.example.com:8443")).toBeNull();
      // Legitimate SCP forms still parse cleanly
      expect(normalizeGitRemoteUrl("git@intranet-host:team/repo.git")).toBe(
        "ssh://git@intranet-host/team/repo.git",
      );
      expect(normalizeGitRemoteUrl("git.corp.example.com:team/repo.git")).toBe(
        "ssh://git.corp.example.com/team/repo.git",
      );
      expect(normalizeGitRemoteUrl("[fd00::1]:team/repo.git")).toBe(
        "ssh://[fd00::1]/team/repo.git",
      );

      // [P2-1] `redactUrlCredentials`, `hasEmbeddedHttpCredentials` & `normalizeGitRemoteUrl` password stripping
      const secretTok = "glpat-superSecretToken987";
      const rawCredUrl = `https://oauth2:${secretTok}@git.corp.example.com/team/kb.git`;
      expect(hasEmbeddedHttpCredentials(rawCredUrl)).toBe(true);
      expect(hasEmbeddedHttpCredentials("https://git.corp.example.com:8443/team/kb.git")).toBe(
        false,
      );
      expect(
        redactUrlCredentials(
          `fatal: Authentication failed for '${rawCredUrl}/' and http://:${secretTok}@10.0.0.8/r.git`,
        ),
      ).toBe(
        "fatal: Authentication failed for 'https://oauth2:***@git.corp.example.com/team/kb.git/' and http://:***@10.0.0.8/r.git",
      );
      expect(redactUrlCredentials("https://git.corp.example.com:8443/team/kb.git")).toBe(
        "https://git.corp.example.com:8443/team/kb.git",
      );
      expect(normalizeGitRemoteUrl(rawCredUrl)).toBe(
        "https://oauth2@git.corp.example.com/team/kb.git",
      );
      expect(normalizeGitRemoteUrl(`https://:${secretTok}@git.corp.example.com/team/kb.git`)).toBe(
        "https://git.corp.example.com/team/kb.git",
      );

      const tmpRoot = await fsp.mkdtemp(nodePath.join(os.tmpdir(), "ntn-ah1503-p14-"));
      try {
        const homeDir = nodePath.join(tmpRoot, "home");
        const configPath = nodePath.join(tmpRoot, "config", "config.json");
        const twin = new WireNotionTransportTwin();
        twin.seedRootPage(TEST_LIBRARY_ID, "AH-1503 Security & pathToFileURL");
        const storeLayer = StoreLiveLayer({ homeDir, configPath });
        const layer = Layer.mergeAll(
          storeLayer,
          Layer.succeed(
            NotionPort,
            twin.toNotionService({ homeDir, configPath, minIntervalMs: 5 }),
          ),
          makeUpstreamLiveLayer().pipe(Layer.provide(storeLayer)),
        );
        const runLive = <A, E>(eff: Effect.Effect<A, E, any>) =>
          Effect.runPromise(eff.pipe(Effect.provide(layer)));

        await runLive(
          initLibraryCommand({ rootPageId: TEST_LIBRARY_ID, addDefaultExports: false }),
        );

        // `addSourceCommand` rejects embedded HTTP(S) password/token and redacts it in ConfigError
        const addCredRes = await Effect.runPromise(
          Effect.result(addSourceCommand({ repoUrl: rawCredUrl }).pipe(Effect.provide(layer))),
        );
        expect(addCredRes._tag).toBe("Failure");
        if (addCredRes._tag === "Failure") {
          expect(addCredRes.failure).toBeInstanceOf(ConfigError);
          expect(addCredRes.failure.message).toContain(
            "https://oauth2:***@git.corp.example.com/team/kb.git",
          );
          expect(addCredRes.failure.message).not.toContain(secretTok);
        }

        // `UpstreamPort.resolveHeadCommit` redacts embedded HTTP(S) credentials in both `err.url` and `err.message`
        const deadCredUrl = `http://oauth2:${secretTok}@127.0.0.1:1/unreachable.git`;
        const upErrRes = await Effect.runPromise(
          Effect.result(
            Effect.gen(function* () {
              const up = yield* UpstreamPort;
              return yield* up.resolveHeadCommit(deadCredUrl, "main");
            }).pipe(Effect.provide(layer)),
          ),
        );
        expect(upErrRes._tag).toBe("Failure");
        if (upErrRes._tag === "Failure") {
          expect(upErrRes.failure).toBeInstanceOf(UpstreamError);
          const upErr = upErrRes.failure as UpstreamError;
          expect(upErr.url).toBe("http://oauth2:***@127.0.0.1:1/unreachable.git");
          expect(upErr.message).toContain("http://oauth2:***@127.0.0.1:1/unreachable.git");
          expect(upErr.message).not.toContain(secretTok);
        }

        // `provenance-migrate.ts` `pathToFileURL(gitInfo.gitRoot)` matches readonly `local_upstreams` repo with spaces & no `origin` remote!
        const spacedCheckout = nodePath.join(tmpRoot, "readonly space repo");
        await fsp.mkdir(nodePath.join(spacedCheckout, "skills", "ro-guarded"), {
          recursive: true,
        });
        await runTestGitAsync(spacedCheckout, ["init", "-q", "--initial-branch=main"]);
        await runTestGitAsync(spacedCheckout, ["config", "user.email", "ci@corp.example.com"]);
        await runTestGitAsync(spacedCheckout, ["config", "user.name", "Corp CI"]);
        await fsp.writeFile(
          nodePath.join(spacedCheckout, "skills", "ro-guarded", "SKILL.md"),
          '---\nname: "ro-guarded"\ndescription: "Readonly local repo with spaces"\n---\n# Readonly Guarded\n',
          "utf8",
        );
        await runTestGitAsync(spacedCheckout, ["add", "-A"]);
        await runTestGitAsync(spacedCheckout, ["commit", "-q", "-m", "feat: ro-guarded"]);

        await runLive(
          addSourceCommand({
            repoUrl: pathToFileURL(spacedCheckout).toString(),
            name: "spaced-local-src",
            visibility: "always",
          }),
        );
        // Mark spacedCheckout as readonly in config.local_upstreams (with no `source` / `to` name, relying strictly on `gitInfo.gitRoot` identity!)
        await runLive(
          Effect.gen(function* () {
            const store = yield* StorePort;
            const cfg = yield* store.readConfig();
            yield* store.writeConfig({
              ...cfg,
              local_upstreams: [{ dir: spacedCheckout, readonly: true }],
            });
          }),
        );
        const rmRoRes = await Effect.runPromise(
          Effect.result(
            removeSkillsBatchCommand({
              names: ["ro-guarded"],
              rmFromRepo: true,
              fromRepoDir: spacedCheckout,
            }).pipe(Effect.provide(layer)),
          ),
        );
        expect(rmRoRes._tag).toBe("Failure");
        if (rmRoRes._tag === "Failure") {
          expect(rmRoRes.failure).toBeInstanceOf(ConflictError);
          expect((rmRoRes.failure as ConflictError).kind).toBe("readonly_upstream");
        }
      } finally {
        await removeInternalCachePath(tmpRoot).catch(() => undefined);
        await cleanupSandboxTrashBucket(tmpRoot);
      }
    },
  );

  test.concurrent(
    "9. [P2-2 & P2-3] Legacy unnormalized SCP Source.repoUrl cache/GC consistency + attach without --path out-of-rootPrefix fallback & --path '.' validation",
    async () => {
      const rawScp = "git@git.corp.example.com:ux-demo/kb.git";
      const normSsh = "ssh://git@git.corp.example.com/ux-demo/kb.git";
      const c1 = "1111111111111111111111111111111111111111";
      expect(expandActiveRepoCommitVariants(rawScp, c1)).toEqual([
        { repoUrl: rawScp, commitSha: c1 },
        { repoUrl: normSsh, commitSha: c1 },
      ]);
      expect(expandActiveRepoCommitVariants(normSsh, c1)).toEqual([
        { repoUrl: normSsh, commitSha: c1 },
      ]);

      const tmpRoot = await fsp.mkdtemp(nodePath.join(os.tmpdir(), "ntn-ah1503-p22-"));
      try {
        const { bareA, workA } = await cloneGitPairFixture(tmpRoot);
        const homeDir = nodePath.join(tmpRoot, "home");
        const configPath = nodePath.join(tmpRoot, "config", "config.json");
        const exportDir = nodePath.join(tmpRoot, "exports");
        const twin = new WireNotionTransportTwin();
        twin.seedRootPage(TEST_LIBRARY_ID, "AH-1503 SCP Cache GC & Attach Fallback");

        // Populate repo with:
        // - `skills/in-scope/SKILL.md` (inside initial `rootPrefix: "skills/in-scope"`)
        // - `ops/out-of-scope/SKILL.md` (outside initial `rootPrefix`, to be attached WITHOUT `--path`)
        // - `misc/unrequested/SKILL.md` (outside initial `rootPrefix`, MUST NOT be attached by explicit `out-of-scope` or `--all-matching`)
        await fsp.mkdir(nodePath.join(workA, "skills", "in-scope"), { recursive: true });
        await fsp.mkdir(nodePath.join(workA, "ops", "out-of-scope"), { recursive: true });
        await fsp.mkdir(nodePath.join(workA, "misc", "unrequested"), { recursive: true });
        await fsp.writeFile(
          nodePath.join(workA, "skills", "in-scope", "SKILL.md"),
          '---\nname: "in-scope"\ndescription: "In initial rootPrefix"\n---\n# In Scope\n',
          "utf8",
        );
        await fsp.writeFile(
          nodePath.join(workA, "ops", "out-of-scope", "SKILL.md"),
          '---\nname: "out-of-scope"\ndescription: "Discovered by fallback without --path"\n---\n# Out Of Scope\n',
          "utf8",
        );
        await fsp.writeFile(
          nodePath.join(workA, "misc", "unrequested", "SKILL.md"),
          '---\nname: "unrequested"\ndescription: "Should remain unattached"\n---\n# Unrequested\n',
          "utf8",
        );
        await runTestGitAsync(workA, ["add", "-A"]);
        await runTestGitAsync(workA, ["commit", "-q", "-m", "feat: scoped + out-of-scope skills"]);
        await runTestGitAsync(workA, ["push", "-q", "origin", "main"]);

        const storeLayer = StoreLiveLayer({ homeDir, configPath });
        const notionSvc = twin.toNotionService({ homeDir, configPath, minIntervalMs: 5 });
        const liveLayer = Layer.mergeAll(
          storeLayer,
          Layer.succeed(NotionPort, notionSvc),
          UpstreamLiveLayer.pipe(Layer.provide(storeLayer)),
        );
        const runLive = <A, E>(eff: Effect.Effect<A, E, any>) =>
          Effect.runPromise(eff.pipe(Effect.provide(liveLayer)));

        const { binding } = await runLive(
          initLibraryCommand({ rootPageId: TEST_LIBRARY_ID, exportDirs: [exportDir] }),
        );
        const addedSrc = await runLive(
          addSourceCommand({
            repoUrl: pathToFileURL(bareA).toString(),
            name: "scoped-attach-src",
            rootPrefix: "skills/in-scope",
            visibility: "always",
          }),
        );
        expect(addedSrc.registeredSkills).toEqual(["in-scope"]);

        // Seed Notion draft skills for `out-of-scope` and `unrequested`
        const draftOutDir = nodePath.join(tmpRoot, "draft-out");
        const draftUnreqDir = nodePath.join(tmpRoot, "draft-unreq");
        await fsp.mkdir(draftOutDir, { recursive: true });
        await fsp.mkdir(draftUnreqDir, { recursive: true });
        await fsp.writeFile(
          nodePath.join(draftOutDir, "SKILL.md"),
          '---\nname: "out-of-scope"\ndescription: "Discovered by fallback without --path"\n---\n# Out Of Scope\n',
          "utf8",
        );
        await fsp.writeFile(
          nodePath.join(draftUnreqDir, "SKILL.md"),
          '---\nname: "unrequested"\ndescription: "Should remain unattached"\n---\n# Unrequested\n',
          "utf8",
        );
        const createdOut = await runLive(
          createNewSkillCommand({ dir: draftOutDir, visibility: "always", adopt: false }),
        );
        const createdUnreq = await runLive(
          createNewSkillCommand({ dir: draftUnreqDir, visibility: "always", adopt: false }),
        );

        // [P2-3 part 2] Passing `--path .` when target Source has non-empty `rootPrefix` fails with clear ConfigError!
        const dotPathErr = await Effect.runPromise(
          Effect.result(
            attachSkillsBatchCommand({
              names: ["out-of-scope"],
              sourceQuery: "scoped-attach-src",
              sourcePath: ".",
            }).pipe(Effect.provide(liveLayer)),
          ),
        );
        expect(dotPathErr._tag).toBe("Failure");
        if (dotPathErr._tag === "Failure") {
          expect(dotPathErr.failure).toBeInstanceOf(ConfigError);
          expect(dotPathErr.failure.message).toContain("--root");
        }

        // `--all-matching` respects `rootPrefix` and does NOT sweep out-of-scope `unrequested` or `out-of-scope`
        const allMatchingRep = await runLive(
          attachSkillsBatchCommand({
            allMatching: true,
            sourceQuery: "scoped-attach-src",
          }),
        );
        expect(allMatchingRep.attached).toEqual([]);

        // [P2-3 part 1] Explicit `attach out-of-scope --source scoped-attach-src` WITHOUT `--path` auto-discovers `ops/out-of-scope` and expands Root Prefix!
        const fallbackAttachRep = await runLive(
          attachSkillsBatchCommand({
            names: ["out-of-scope"],
            sourceQuery: "scoped-attach-src",
          }),
        );
        expect(fallbackAttachRep.attached).toHaveLength(1);
        expect(fallbackAttachRep.attached[0]?.skillId).toBe(createdOut.skillId);
        expect(fallbackAttachRep.attached[0]?.sourcePath).toBe("ops/out-of-scope");

        const [srcAfterFallback, unreqAfterFallback] = await runLive(
          Effect.gen(function* () {
            const notion = yield* NotionPort;
            return yield* Effect.all([
              notion.getSourceRecord(addedSrc.source.id),
              notion.getSkillRecord(createdUnreq.skillId),
            ]);
          }),
        );
        expect(srcAfterFallback?.rootPrefix).toBe("skills/in-scope,ops/out-of-scope");
        expect(unreqAfterFallback?.originSourceId).toBeNull();

        // [P2-2] Legacy unnormalized SCP `Source.repoUrl` in Notion:
        // 1) `UpstreamLiveLayer` shares the same normalized `trees/` & `subtrees/` cache key across raw SCP and normalized `ssh://` URLs
        // 2) `syncCommand` and `upstreamCheckOrApplyCommand` protect BOTH raw SCP and normalized `ssh://` cache dirs from GC while pruning stale unrelated dirs!
        const reposRoot = await runLive(
          Effect.gen(function* () {
            const store = yield* StorePort;
            return store.paths.reposRoot;
          }),
        );
        const normTreeKey = sha256Hex(`${normSsh}@${c1}`).slice(0, 24);
        const rawTreeKey = sha256Hex(`${rawScp}@${c1}`).slice(0, 24);
        const staleTreeKey = sha256Hex(`https://git.corp.example.com/old/dead.git@${c1}`).slice(
          0,
          24,
        );
        const normGitKey = repoGitCacheKey(normSsh);
        const rawGitKey = repoGitCacheKey(rawScp);
        const staleGitKey = repoGitCacheKey("https://git.corp.example.com/old/dead.git");
        const normSubKey = `${sha256Hex(normSsh).slice(0, 12)}-${c1.slice(0, 16)}-${sha256Hex("skills/legacy-scp").slice(0, 12)}`;

        const normTreeDir = nodePath.join(reposRoot, "trees", normTreeKey);
        const rawTreeDir = nodePath.join(reposRoot, "trees", rawTreeKey);
        const staleTreeDir = nodePath.join(reposRoot, "trees", staleTreeKey);
        const normGitDir = nodePath.join(reposRoot, "git", normGitKey);
        const rawGitDir = nodePath.join(reposRoot, "git", rawGitKey);
        const staleGitDir = nodePath.join(reposRoot, "git", staleGitKey);
        const normSubDir = nodePath.join(reposRoot, "subtrees", normSubKey);

        for (const dir of [
          nodePath.join(normTreeDir, "skills", "legacy-scp"),
          rawTreeDir,
          staleTreeDir,
          normGitDir,
          rawGitDir,
          staleGitDir,
          normSubDir,
        ]) {
          await fsp.mkdir(dir, { recursive: true });
        }
        const legacyMd = '---\nname: "legacy-scp"\ndescription: "Cached via ssh://"\n---\n# SCP\n';
        await fsp.writeFile(
          nodePath.join(normTreeDir, "skills", "legacy-scp", "SKILL.md"),
          legacyMd,
          "utf8",
        );
        await fsp.writeFile(nodePath.join(normTreeDir, ".ntn-tree-ready"), `${c1}\n`, "utf8");
        await fsp.writeFile(nodePath.join(normSubDir, "SKILL.md"), legacyMd, "utf8");
        await fsp.writeFile(nodePath.join(normSubDir, ".ntn-tree-ready"), `${c1}\n`, "utf8");

        // Calling `fetchSubtree` and `scanRepoSkills` with raw SCP `git@...` hits the `normSsh` cache offline with 0 network calls!
        const cachedViaRawScp = await runLive(
          Effect.gen(function* () {
            const up = yield* UpstreamPort;
            const scanned = yield* up.scanRepoSkills({ repoUrl: rawScp, commitSha: c1 });
            const files = yield* up.fetchSubtree({
              repoUrl: rawScp,
              commitSha: c1,
              sourcePath: "skills/legacy-scp",
            });
            return { scanned, files };
          }),
        );
        expect(cachedViaRawScp.scanned.map((s) => s.name)).toEqual(["legacy-scp"]);
        expect(cachedViaRawScp.files.map((f) => f.path)).toEqual(["SKILL.md"]);

        // Insert a legacy Notion Source row whose `repoUrl` is unnormalized `rawScp` (`policy: "manual"` so upstream check skips remote probe)
        await runLive(
          Effect.gen(function* () {
            const notion = yield* NotionPort;
            yield* notion.createSourcePage({
              libraryId: TEST_LIBRARY_ID,
              sourcesDs: binding.sources_ds,
              name: "legacy-unnormalized-scp",
              repoUrl: rawScp,
              ref: "main",
              pinnedCommit: c1,
              policy: "manual",
              enabled: true,
            });
          }),
        );

        // Run sync far in the future (`nowMs = Date.now() + 60 days`) so all unprotected repo caches expire
        const futureNowMs = Date.now() + 60 * 86_400_000;
        await runLive(syncCommand({ full: true, dedupeWindowMs: 0, nowMs: futureNowMs }));

        const exists = (p: string) =>
          fsp
            .stat(p)
            .then(() => true)
            .catch(() => false);
        expect(await exists(normTreeDir)).toBe(true);
        expect(await exists(rawTreeDir)).toBe(true);
        expect(await exists(normGitDir)).toBe(true);
        expect(await exists(rawGitDir)).toBe(true);
        expect(await exists(normSubDir)).toBe(true);
        expect(await exists(staleTreeDir)).toBe(false);
        expect(await exists(staleGitDir)).toBe(false);
      } finally {
        await removeInternalCachePath(tmpRoot).catch(() => undefined);
        await cleanupSandboxTrashBucket(tmpRoot);
      }
    },
  );

  test("10. NO_PROXY IPv6/port/wildcard rules, canonical layout tiers, GitHub API default-branch probe & external asset guards", async () => {
    expect(shouldBypassProxyForUrl("", "*")).toBe(false);
    expect(shouldBypassProxyForUrl("https://ext.example.io/org/repo.git", " , * ")).toBe(true);
    const complexNoProxy = "[2001:db8::1]:8443, *.corp.example, *:9443";
    expect(shouldBypassProxyForUrl("https://[2001:db8::1]:8443/org/repo.git", complexNoProxy)).toBe(
      true,
    );
    expect(shouldBypassProxyForUrl("https://[2001:db8::1]:443/org/repo.git", complexNoProxy)).toBe(
      false,
    );
    expect(shouldBypassProxyForUrl("https://git.corp.example/org/repo.git", complexNoProxy)).toBe(
      true,
    );
    expect(shouldBypassProxyForUrl("https://corp.example/asset.bin", complexNoProxy)).toBe(true);
    expect(shouldBypassProxyForUrl("https://ext.example.io:9443/a/b.git", complexNoProxy)).toBe(
      true,
    );
    expect(shouldBypassProxyForUrl("https://ext.example.io:443/a/b.git", complexNoProxy)).toBe(
      false,
    );

    // Canonical layout tier comparison (tier 0 `skills/x` < tier 1 `plugins/p/skills/x` < tier 2 `skills/a/b` < mirror `.cursor`)
    expect(
      compareCanonicalSkillSourcePaths("skills/alpha", "plugins/ui/skills/alpha", "alpha"),
    ).toBeLessThan(0);
    expect(
      compareCanonicalSkillSourcePaths("plugins/ui/skills/alpha", "skills/cat/alpha", "alpha"),
    ).toBeLessThan(0);
    expect(compareCanonicalSkillSourcePaths(".", "cursor", "alpha")).toBeLessThan(0);
    const selected = selectCanonicalRepoSkills({
      repoUrl: "custom-tail",
      allFilePaths: ["SKILL.md", "cursor/SKILL.md", "plugins/p/skills/demo/SKILL.md"],
      skillMarkdownByPath: new Map([
        ["SKILL.md", "---\ndescription: Root fallback\n---\n# Root\n"],
        ["cursor/SKILL.md", '---\nname: "demo"\ndescription: "Mirror"\n---\n# Mirror\n'],
        [
          "plugins/p/skills/demo/SKILL.md",
          '---\nname: "demo"\ndescription: "Canonical plugin skill"\n---\n# Canonical\n',
        ],
      ]),
    });
    expect(selected.map((s) => `${s.name}:${s.sourcePath}`)).toEqual([
      "custom-tail:.",
      "demo:plugins/p/skills/demo",
    ]);

    // UpstreamLiveLayer GitHub API default-branch probe, empty bare file:// error & external asset guards
    const tmpRoot = await fsp.mkdtemp(nodePath.join(os.tmpdir(), "ntn-ah1503-cov-"));
    try {
      const homeDir = nodePath.join(tmpRoot, "home");
      const configPath = nodePath.join(tmpRoot, "config", "config.json");
      const emptyBare = nodePath.join(tmpRoot, "empty.git");
      await fsp.mkdir(emptyBare, { recursive: true });
      await runTestGitAsync(emptyBare, ["init", "--bare", "-q"]);

      const expectedSha = "65fbe8a6ef242ab3269513848f20766065c9c62b";
      const payloadBytes = new TextEncoder().encode("binary-asset-ok");
      const payloadSha = sha256Hex(payloadBytes);

      const mockFetch = (async (input: RequestInfo | URL) => {
        const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (u === "https://api.github.com/repos/acme/widgets") {
          return new Response(JSON.stringify({ default_branch: "master" }), { status: 200 });
        }
        if (u === "https://api.github.com/repos/acme/widgets/commits/master") {
          return new Response(JSON.stringify({ sha: expectedSha }), { status: 200 });
        }
        if (u.includes("401-asset")) {
          return new Response("unauthorized", { status: 401 });
        }
        if (u.includes("500-asset")) {
          return new Response("server error", { status: 500 });
        }
        return new Response(payloadBytes, { status: 200 });
      }) as typeof fetch;

      const storeLayer = StoreLiveLayer({ homeDir, configPath });
      const upLayer = Layer.mergeAll(
        storeLayer,
        makeUpstreamLiveLayer({ fetchImpl: mockFetch }).pipe(Layer.provide(storeLayer)),
      );
      const runUp = <A, E>(eff: Effect.Effect<A, E, any>) =>
        Effect.runPromise(eff.pipe(Effect.provide(upLayer)));

      const ghProbed = await runUp(
        Effect.gen(function* () {
          const up = yield* UpstreamPort;
          return yield* up.resolveDefaultBranchAndCommit!("https://github.com/acme/widgets.git");
        }),
      );
      expect(ghProbed).toEqual({ ref: "master", commitSha: expectedSha });

      const emptyErr = await runUp(
        Effect.gen(function* () {
          const up = yield* UpstreamPort;
          return yield* Effect.flip(
            up.resolveDefaultBranchAndCommit!(pathToFileURL(emptyBare).toString()),
          );
        }),
      );
      expect(emptyErr).toBeInstanceOf(UpstreamError);

      const authErr = await runUp(
        Effect.gen(function* () {
          const up = yield* UpstreamPort;
          return yield* Effect.flip(
            up.downloadExternalAsset({
              url: "https://token:secret123@cdn.example.io/401-asset.bin",
            }),
          );
        }),
      );
      expect(authErr).toBeInstanceOf(AuthError);
      expect(authErr.message).not.toContain("secret123");

      const http500Err = await runUp(
        Effect.gen(function* () {
          const up = yield* UpstreamPort;
          return yield* Effect.flip(
            up.downloadExternalAsset({ url: "https://cdn.example.io/500-asset.bin" }),
          );
        }),
      );
      expect(http500Err).toBeInstanceOf(UpstreamError);

      const badShaErr = await runUp(
        Effect.gen(function* () {
          const up = yield* UpstreamPort;
          return yield* Effect.flip(
            up.downloadExternalAsset({
              url: "https://cdn.example.io/ok.bin",
              expectedSha256: "0".repeat(64),
            }),
          );
        }),
      );
      expect(badShaErr).toBeInstanceOf(UpstreamError);

      const okBytes = await runUp(
        Effect.gen(function* () {
          const up = yield* UpstreamPort;
          return yield* up.downloadExternalAsset({
            url: "https://cdn.example.io/ok.bin",
            expectedSha256: payloadSha,
          });
        }),
      );
      expect(new TextDecoder().decode(okBytes)).toBe("binary-asset-ok");
    } finally {
      await removeInternalCachePath(tmpRoot).catch(() => undefined);
      await cleanupSandboxTrashBucket(tmpRoot);
    }
  });
});
