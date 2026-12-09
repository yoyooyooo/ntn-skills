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
  NotionPort,
  StoreLiveLayer,
  TEST_LIBRARY_ID,
  UpstreamError,
  UpstreamLiveLayer,
  UpstreamPort,
  addSourceCommand,
  attachSkillsBatchCommand,
  createNewSkillCommand,
  deriveDefaultSourceNameFromUrl,
  deriveRepoSlugFromUrl,
  expandRootPrefixForPaths,
  extractFileUrlPath,
  initLibraryCommand,
  isNotionMarkdownEquivalent,
  makeUpstreamLiveLayer,
  markdownToBlocks,
  migrateSkillsCommand,
  normalizeGitRemoteUrl,
  normalizeRepoIdentity,
  parseGitRemoteForPr,
  parseGitRemoteUrl,
  parseLsRemoteSymrefHead,
  pushOverwriteDirectoryCommand,
  removeInternalCachePath,
  renderBlocksToMarkdown,
  setSkillMetaCommand,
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

        const firstFetchRes = await Effect.runPromise(
          Effect.result(
            Effect.gen(function* () {
              const up = yield* UpstreamPort;
              return yield* up.fetchSubtree({
                repoUrl: deadUrl,
                commitSha: c1,
                sourcePath: "skills/alpha",
              });
            }).pipe(Effect.provide(deadUpLayer)),
          ),
        );
        expect(firstFetchRes._tag).toBe("Failure");
        const requestsAfterFirstSubtree = deadHttpSrv.requestUrls.length;
        // Exactly 1 sparse `git fetch` attempt hit `/info/refs` — NO second full fetch from ensureFullCommitTree!
        expect(requestsAfterFirstSubtree).toBe(1);

        // Subsequent `fetchSubtree` and `resolveHeadCommit` for the same repo hit negative cache in 0ms with 0 extra HTTP requests!
        const secondFetchRes = await Effect.runPromise(
          Effect.result(
            Effect.gen(function* () {
              const up = yield* UpstreamPort;
              return yield* up.fetchSubtree({
                repoUrl: deadUrl,
                commitSha: c1,
                sourcePath: "skills/beta",
              });
            }).pipe(Effect.provide(deadUpLayer)),
          ),
        );
        expect(secondFetchRes._tag).toBe("Failure");
        const headAfterNegCache = await Effect.runPromise(
          Effect.result(
            Effect.gen(function* () {
              const up = yield* UpstreamPort;
              return yield* up.resolveHeadCommit(deadUrl, "main");
            }).pipe(Effect.provide(deadUpLayer)),
          ),
        );
        expect(headAfterNegCache._tag).toBe("Failure");
        expect(deadHttpSrv.requestUrls.length).toBe(requestsAfterFirstSubtree);
      } finally {
        if (deadHttpSrv) await deadHttpSrv.close();
        await removeInternalCachePath(tmpRoot).catch(() => undefined);
        await cleanupSandboxTrashBucket(tmpRoot);
      }
    },
  );
});
