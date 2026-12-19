import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fsp from "node:fs/promises";
import * as nodeHttp from "node:http";
import * as os from "node:os";
import * as nodePath from "node:path";
import { PassThrough } from "node:stream";
import {
  type ConfigFile,
  NotionPort,
  StoreLiveLayer,
  TEST_LIBRARY_ID,
  UpstreamPort,
  addSourceCommand,
  createNewSkillCommand,
  directNodeFetch,
  hasGitUrlScopedProxy,
  initLibraryCommand,
  makeHttpOrNtnTransport,
  makeUpstreamLiveLayer,
  readStoredCredentials,
  reconcileLocalUpstreamsCommand,
  removeInternalCachePath,
  resolveCredentialsEnvPath,
  resolveStorePaths,
  setSkillMetaCommand,
  synthesizeSkillCatalogPackage,
} from "@ntn-skills/core";
import { Effect, Layer } from "effect";
import { FakeUpstreamBackend } from "../../core/test/fakes.ts";
import { cleanupSandboxTrashBucket, withProcessEnvLock } from "../../core/test/preload.ts";
import { WireNotionTransportTwin } from "../../core/test/wire-notion-twin.ts";
import { runCli } from "../src/main.ts";
import { type JsonRpcResponse, runStdioMcpServer } from "../src/mcp-server.ts";

let cliMutex: Promise<unknown> = Promise.resolve();

async function invokeCliJson(
  argv: ReadonlyArray<string>,
  coreLayer: any,
): Promise<{ readonly status: number; readonly json: any; readonly stderr: string }> {
  const prev = cliMutex;
  let release!: () => void;
  cliMutex = new Promise<void>((r) => {
    release = r;
  });
  await prev;
  const outChunks: string[] = [];
  const errChunks: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  const origWarn = console.warn;
  const origOutWrite = process.stdout.write.bind(process.stdout);
  const origErrWrite = process.stderr.write.bind(process.stderr);
  const prevExitCode = process.exitCode;
  process.exitCode = 0;

  console.log = (...args: unknown[]) => outChunks.push(args.map(String).join(" "));
  console.error = (...args: unknown[]) => errChunks.push(args.map(String).join(" "));
  console.warn = (...args: unknown[]) => errChunks.push(args.map(String).join(" "));
  (process.stdout as any).write = (chunk: any) => {
    outChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  };
  (process.stderr as any).write = (chunk: any) => {
    errChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  };

  try {
    await Effect.runPromise(runCli([...argv, "--json"], { coreLayer }));
    const status = typeof process.exitCode === "number" ? process.exitCode : 0;
    const raw = outChunks.join("\n").trim();
    return {
      status,
      json: raw ? JSON.parse(raw) : null,
      stderr: errChunks.join("\n"),
    };
  } finally {
    console.log = origLog;
    console.error = origErr;
    console.warn = origWarn;
    process.stdout.write = origOutWrite;
    process.stderr.write = origErrWrite;
    process.exitCode = prevExitCode;
    release();
  }
}

function mkFiles(map: Readonly<Record<string, string>>) {
  const enc = new TextEncoder();
  return Object.entries(map).map(([path, text]) => ({
    path,
    bytes: enc.encode(text),
    executable: path.endsWith(".sh"),
  }));
}

describe("Strict scope ceiling, server-side pushdown, readonly lock & tmpfs credentials (AH-1663)", () => {
  test("1. strict scope pushes down Notion filters, closes over cross-profile Requires, prunes out-of-scope sources/files (<100KiB), and enforces scope_restricted + readonly_mode", async () => {
    const tmpRoot = await fsp.mkdtemp(nodePath.join(os.tmpdir(), "ntn-scope-test-"));
    const homeDir = nodePath.join(tmpRoot, "admin-home");
    const adminCfgPath = nodePath.join(tmpRoot, "admin-cfg", "config.json");
    const vmHomeDir = nodePath.join(tmpRoot, "vm-home");
    const vmCfgPath = nodePath.join(tmpRoot, "vm-cfg", "config.json");
    const vmExportDir = nodePath.join(tmpRoot, "vm-agents-skills");

    const twin = new WireNotionTransportTwin();
    twin.seedRootPage(TEST_LIBRARY_ID);
    const fakeUpstream = new FakeUpstreamBackend();

    const publicRepo = "https://github.com/example/my-skills.git";
    const sharedRepo = "https://github.com/example/shared-tools.git";
    const corpRepo = "https://git.corp.example/org/secret-skills.git";
    const sha1 = "1111111111111111111111111111111111111111";
    const sha2 = "2222222222222222222222222222222222222222";
    const sha3 = "3333333333333333333333333333333333333333";

    fakeUpstream.setRepo(
      publicRepo,
      "main",
      sha1,
      mkFiles({
        "skills/caveman/SKILL.md":
          "---\nname: caveman\ndescription: Ultra-terse caveman mode\n---\n# Caveman\nSpeak concisely.\n",
        "skills/heavy-default/SKILL.md":
          "---\nname: heavy-default\ndescription: Unrelated default skill\n---\n# Heavy\n",
      }),
    );
    fakeUpstream.setRepo(
      sharedRepo,
      "main",
      sha2,
      mkFiles({
        "skills/shared-base/SKILL.md":
          "---\nname: shared-base\ndescription: Required base helper\n---\n# Shared Base\n",
      }),
    );
    fakeUpstream.setRepo(
      corpRepo,
      "main",
      sha3,
      mkFiles({
        "skills/corp-secret/SKILL.md":
          "---\nname: corp-secret\ndescription: Classified internal runbook\n---\n# Secret\n",
      }),
    );

    const adminLayer = twin.makeCoreWireLayer({
      homeDir,
      configPath: adminCfgPath,
      fakeUpstream,
      minIntervalMs: 1,
    });
    const runAdmin = <A, E>(eff: Effect.Effect<A, E, any>): Promise<A> =>
      Effect.runPromise(eff.pipe(Effect.provide(adminLayer)));

    try {
      const initRes = await runAdmin(
        initLibraryCommand({
          rootPageId: TEST_LIBRARY_ID,
          addDefaultExports: false,
        }),
      );
      await runAdmin(
        addSourceCommand({
          repoUrl: publicRepo,
          name: "my-skills",
          visibility: "discoverable",
          profiles: ["default"],
          scenes: ["coding"],
        }),
      );
      await runAdmin(
        addSourceCommand({
          repoUrl: sharedRepo,
          name: "shared-tools",
          visibility: "manual",
          profiles: ["default"],
          scenes: ["coding"],
        }),
      );
      await runAdmin(
        addSourceCommand({
          repoUrl: corpRepo,
          name: "corp-private",
          visibility: "discoverable",
          profiles: ["company"],
          scenes: ["internal"],
        }),
      );

      // Add an out-of-scope native skill with a supporting File row to ensure out-of-scope Files are never leaked
      const secretDraftDir = nodePath.join(tmpRoot, "secret-draft");
      await fsp.mkdir(nodePath.join(secretDraftDir, "scripts"), { recursive: true });
      await fsp.writeFile(
        nodePath.join(secretDraftDir, "SKILL.md"),
        "---\nname: secret-native\ndescription: Secret native draft\n---\n# Secret Native\n",
      );
      await fsp.writeFile(
        nodePath.join(secretDraftDir, "scripts", "token.sh"),
        "#!/usr/bin/env bash\necho TOP_SECRET_PAYLOAD\n",
      );
      await runAdmin(
        createNewSkillCommand({
          dir: secretDraftDir,
          visibility: "discoverable",
          profiles: ["company"],
          scenes: ["internal"],
        }),
      );

      // Tag ONLY caveman with profile "cursor" and add cross-profile Requires -> shared-base ("default")
      await runAdmin(
        setSkillMetaCommand({
          names: ["caveman"],
          setProfiles: ["default", "cursor"],
          requireNames: ["shared-base"],
        }),
      );

      // Provision restricted Cloud VM config: scope.strict + readonly
      const vmConfig: ConfigFile = {
        version: 2,
        default_library: initRes.libraryId,
        libraries: { [initRes.libraryId]: initRes.binding },
        profiles: ["cursor"],
        readonly: true,
        scope: {
          profiles: ["cursor"],
          strict: true,
          readonly: true,
        },
        prefetch: "exports-only",
        auto_audit_host_dirs: false,
        exports: [
          {
            dir: vmExportDir,
            profiles: ["cursor"],
            default_only: true,
            mode: "symlink",
          },
        ],
      };
      await fsp.mkdir(nodePath.dirname(vmCfgPath), { recursive: true });
      await fsp.writeFile(vmCfgPath, JSON.stringify(vmConfig, null, 2), { mode: 0o600 });

      const vmLayer = twin.makeCoreWireLayer({
        homeDir: vmHomeDir,
        configPath: vmCfgPath,
        fakeUpstream,
        minIntervalMs: 1,
      });

      const syncOut = await invokeCliJson(["sync"], vmLayer);
      expect(syncOut.status).toBe(0);
      expect(syncOut.json.catalogCount).toBe(1);

      // Inspect catalog.json on VM disk: <100 KiB and ZERO out-of-scope skills, sources, or files!
      const vmStorePaths = resolveStorePaths({ homeDir: vmHomeDir, configPath: vmCfgPath });
      const rawCatalog = await fsp.readFile(vmStorePaths.catalogPath, "utf8");
      expect(Buffer.byteLength(rawCatalog, "utf8")).toBeLessThan(100 * 1024);
      expect(rawCatalog).not.toContain("corp-secret");
      expect(rawCatalog).not.toContain("corp-private");
      expect(rawCatalog).not.toContain("git.corp.example");
      expect(rawCatalog).not.toContain("secret-native");
      expect(rawCatalog).not.toContain("TOP_SECRET_PAYLOAD");
      expect(rawCatalog).not.toContain("heavy-default");

      const parsedCatalog = JSON.parse(rawCatalog);
      const vmLib = parsedCatalog.libraries[initRes.libraryId];
      const skillNamesInLib = Object.values(vmLib.skills)
        .map((s: any) => s.name)
        .sort();
      expect(skillNamesInLib).toEqual(["caveman", "shared-base"]);
      const sourceNamesInLib = Object.values(vmLib.sources)
        .map((s: any) => s.name)
        .sort();
      expect(sourceNamesInLib).toEqual(["my-skills", "shared-tools"]);
      expect(Object.keys(vmLib.files)).toHaveLength(0);

      // Verify skill-catalog router instructions accurately reflect unmaterialized exports-only state
      const routerMd = await fsp.readFile(
        nodePath.join(vmExportDir, "skill-catalog", "SKILL.md"),
        "utf8",
      );
      expect(routerMd).toContain("unmaterialized skill(s)");
      expect(routerMd).toContain('load "<name>"');
      expect(routerMd).not.toContain("--path-only");
      expect(routerMd).not.toContain("</dev/null");

      // In-scope find / info / load work cleanly (including internal cross-profile probe catching scope_restricted)
      const findInScope = await invokeCliJson(["find", "caveman"], vmLayer);
      expect(findInScope.status).toBe(0);
      expect(findInScope.json.map((e: any) => e.name)).toEqual(["caveman"]);

      const findSecret = await invokeCliJson(["find", "corp"], vmLayer);
      expect(findSecret.status).toBe(0);
      expect(findSecret.json).toEqual([]);
      expect(findSecret.stderr).not.toContain("company");

      const infoCaveman = await invokeCliJson(["info", "caveman", "--no-materialize"], vmLayer);
      expect(infoCaveman.status).toBe(0);
      expect(infoCaveman.json.name).toBe("caveman");

      const loadCaveman = await invokeCliJson(["load", "caveman"], vmLayer);
      expect(loadCaveman.status).toBe(0);
      expect(loadCaveman.json.entry.name).toBe("caveman");
      expect(Object.keys(loadCaveman.json.requiresPaths)).toEqual(["shared-base"]);

      // P0-1 regression: source list, source info, and upstream check enforce strictScope (0 out-of-scope source/skill leaks!)
      const srcListRes = await invokeCliJson(["source", "list"], vmLayer);
      expect(srcListRes.status).toBe(0);
      expect(srcListRes.json.map((s: any) => s.name).sort()).toEqual(["my-skills", "shared-tools"]);

      const srcInfoInScope = await invokeCliJson(["source", "info", "my-skills"], vmLayer);
      expect(srcInfoInScope.status).toBe(0);
      expect(srcInfoInScope.json.activeSkills).toEqual(["caveman"]);

      const upCheckRes = await invokeCliJson(["upstream", "check"], vmLayer);
      expect(upCheckRes.status).toBe(0);
      expect(upCheckRes.json.sources.map((s: any) => s.sourceName).sort()).toEqual([
        "my-skills",
        "shared-tools",
      ]);

      // Out-of-scope / --all-profiles queries fail closed with exitCode: 2, code: "scope_restricted"
      for (const badArgs of [
        ["find", "--all-profiles"],
        ["find", "--profile", "default"],
        ["find", "--profile", "company"],
        ["info", "--all-profiles", "caveman"],
        ["info", "corp-secret"],
        ["load", "corp-secret"],
        ["pack", "corp-secret", "--out", nodePath.join(tmpRoot, "out.zip")],
        ["export", "--to", nodePath.join(tmpRoot, "bad-exp"), "--profile", "default"],
        ["export", "--to", nodePath.join(tmpRoot, "bad-exp2"), "--skills", "corp-secret"],
        ["status", "--all-profiles"],
        ["source", "info", "corp-private"],
        ["upstream", "check", "corp-private"],
      ]) {
        const res = await invokeCliJson(badArgs, vmLayer);
        expect(res.status).toBe(2);
        expect(res.json?.ok).toBe(false);
        expect(res.json?.error?.code).toBe("scope_restricted");
      }

      // MCP server also fails closed on all_profiles: true and out-of-scope skill_load
      const mcpIn = new PassThrough();
      const mcpOut = new PassThrough();
      let rawMcp = "";
      mcpOut.setEncoding("utf8");
      mcpOut.on("data", (c: string) => {
        rawMcp += c;
      });
      const mcpRunCore = <A, E>(eff: Effect.Effect<A, E, any>): Promise<A> =>
        Effect.runPromise(eff.pipe(Effect.provide(vmLayer)));
      const mcpPromise = runStdioMcpServer({
        version: "2.12.0",
        runCore: mcpRunCore,
        input: mcpIn,
        output: mcpOut,
      });
      mcpIn.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "skill_find", arguments: { all_profiles: true } } })}\n` +
          `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "skill_load", arguments: { name: "corp-secret" } } })}\n`,
      );
      mcpIn.end();
      await mcpPromise;
      const mcpResponses = rawMcp
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as JsonRpcResponse);
      expect((mcpResponses[0] as any).result.isError).toBe(true);
      expect((mcpResponses[1] as any).result.isError).toBe(true);

      // Mutating verbs fail closed locally with exitCode: 2, code: "readonly_mode" and ZERO Notion writes
      const reqsBeforeMut = twin.requestLog.length;
      for (const mutArgs of [
        ["init", "--root", TEST_LIBRARY_ID],
        ["edit", "caveman"],
        ["push", "--pending"],
        ["abort", "caveman"],
        ["abort", "--unchanged"],
        ["work", "clean"],
        ["new", secretDraftDir],
        ["rm", "caveman", "--force"],
        ["set", "caveman", "--description", "blocked"],
        ["reset-overlay", "caveman"],
        ["source", "add", publicRepo],
        ["source", "set", "my-skills", "--policy", "manual"],
        ["source", "sync", "my-skills"],
        ["upstream", "apply"],
        ["sync", "--upstream"],
        ["migrate", "caveman", "--to-repo", tmpRoot],
        ["attach", "caveman", "--source", "my-skills"],
        ["detach", "caveman"],
        ["config", "ignore", "--add", "foo"],
        ["schedule", "install"],
        ["schedule", "uninstall"],
      ]) {
        const res = await invokeCliJson(mutArgs, vmLayer);
        expect(res.status).toBe(2);
        expect(res.json?.ok).toBe(false);
        expect(res.json?.error?.code).toBe("readonly_mode");
      }
      await expect(
        mcpRunCore(
          reconcileLocalUpstreamsCommand({
            libraryId: initRes.libraryId,
            libState: vmLib,
            candidates: [],
            apply: true,
            initialProcessedUpdates: 0,
          }),
        ),
      ).rejects.toMatchObject({ kind: "readonly_mode" });
      expect(twin.requestLog.length).toBe(reqsBeforeMut);

      // NTN_SKILLS_READONLY=0 temporarily overrides readonly_mode
      await withProcessEnvLock(async () => {
        const prevRo = process.env.NTN_SKILLS_READONLY;
        process.env.NTN_SKILLS_READONLY = "0";
        try {
          const overrideRes = await invokeCliJson(
            ["config", "ignore", "--add", "temp-ignored", "--no-sync"],
            vmLayer,
          );
          expect(overrideRes.status).toBe(0);
        } finally {
          if (prevRo === undefined) Reflect.deleteProperty(process.env, "NTN_SKILLS_READONLY");
          else process.env.NTN_SKILLS_READONLY = prevRo;
        }
      });

      // Removing "cursor" profile from caveman in Notion immediately evicts it on incremental sync
      await runAdmin(
        setSkillMetaCommand({
          names: ["caveman"],
          setProfiles: ["default"],
        }),
      );
      const postEvictSync = await invokeCliJson(["sync", "--no-coalesce"], vmLayer);
      expect(postEvictSync.status).toBe(0);
      expect(postEvictSync.json.catalogCount).toBe(0);
      const evictedCat = JSON.parse(await fsp.readFile(vmStorePaths.catalogPath, "utf8"));
      expect(Object.keys(evictedCat.libraries[initRes.libraryId].skills)).toHaveLength(0);

      // P1 regression: tagging a skill with pre-existing Files rows into "cursor" on incremental sync pulls its Files immediately!
      await runAdmin(
        setSkillMetaCommand({
          names: ["secret-native"],
          setProfiles: ["cursor"],
        }),
      );
      const postAddFileSkillSync = await invokeCliJson(["sync", "--no-coalesce"], vmLayer);
      expect(postAddFileSkillSync.status).toBe(0);
      expect(postAddFileSkillSync.json.catalogCount).toBe(1);
      const loadedWithFile = await invokeCliJson(["load", "secret-native"], vmLayer);
      expect(loadedWithFile.status).toBe(0);
      const matScript = await fsp.readFile(
        nodePath.join(loadedWithFile.json.storeDir, "scripts", "token.sh"),
        "utf8",
      );
      expect(matScript).toContain("TOP_SECRET_PAYLOAD");
    } finally {
      await removeInternalCachePath(tmpRoot).catch(() => undefined);
      await cleanupSandboxTrashBucket(tmpRoot);
    }
  });

  test("2. tmpfs 0700/0600 credentials.env discovery, URL-scoped Git proxy preservation, and unmaterialized skill-catalog synthesis", async () => {
    const tmpRoot = await fsp.mkdtemp(nodePath.join(os.tmpdir(), "ntn-cred-proxy-"));
    try {
      const shmDir = nodePath.join(tmpRoot, "ntn-skills-shm");
      await fsp.mkdir(shmDir, { recursive: true, mode: 0o700 });
      await fsp.chmod(shmDir, 0o700);
      const credFile = nodePath.join(shmDir, "credentials.env");
      await fsp.writeFile(
        credFile,
        "NOTION_TOKEN=ntn_tmpfs_token\nGITHUB_TOKEN=ghp_tmpfs_token\n",
        { mode: 0o600 },
      );
      await fsp.chmod(credFile, 0o600);
      const fallbackCfg = nodePath.join(tmpRoot, "cfg", "config.json");

      await withProcessEnvLock(async () => {
        const prevCred = process.env.NTN_SKILLS_CREDENTIALS_ENV;
        const prevTmpfs = process.env.NTN_SKILLS_TMPFS_CREDENTIALS_DIR;
        Reflect.deleteProperty(process.env, "NTN_SKILLS_CREDENTIALS_ENV");
        process.env.NTN_SKILLS_TMPFS_CREDENTIALS_DIR = shmDir;
        try {
          expect(resolveCredentialsEnvPath(fallbackCfg)).toBe(credFile);
          // P0-2 regression: passing default resolveStorePaths().configPath also resolves tmpfs credentials!
          expect(resolveCredentialsEnvPath(resolveStorePaths().configPath)).toBe(credFile);
          const creds = await readStoredCredentials(fallbackCfg);
          expect(creds.notionToken).toBe("ntn_tmpfs_token");
          expect(creds.githubToken).toBe("ghp_tmpfs_token");

          // Loosen file permissions to 0644 -> rejected immediately!
          await fsp.chmod(credFile, 0o644);
          expect(resolveCredentialsEnvPath(fallbackCfg)).not.toBe(credFile);
          await fsp.chmod(credFile, 0o600);

          // Loosen directory permissions to 0755 -> rejected immediately!
          await fsp.chmod(shmDir, 0o755);
          expect(resolveCredentialsEnvPath(fallbackCfg)).not.toBe(credFile);
        } finally {
          if (prevCred === undefined)
            Reflect.deleteProperty(process.env, "NTN_SKILLS_CREDENTIALS_ENV");
          else process.env.NTN_SKILLS_CREDENTIALS_ENV = prevCred;
          if (prevTmpfs === undefined)
            Reflect.deleteProperty(process.env, "NTN_SKILLS_TMPFS_CREDENTIALS_DIR");
          else process.env.NTN_SKILLS_TMPFS_CREDENTIALS_DIR = prevTmpfs;
        }
      });

      // Verify URL-scoped Git proxy detection (`http.<origin>.proxy`)
      const gitDir = nodePath.join(tmpRoot, "repo");
      await fsp.mkdir(gitDir, { recursive: true });
      execFileSync("git", ["init", "-q", gitDir]);
      execFileSync("git", ["-C", gitDir, "config", "http.proxy", "http://127.0.0.1:8080"]);
      execFileSync("git", [
        "-C",
        gitDir,
        "config",
        "http.https://git.corp.example.proxy",
        "http://proxy.internal:3128",
      ]);
      expect(await hasGitUrlScopedProxy("https://github.com/example/repo.git", gitDir)).toBe(false);
      expect(await hasGitUrlScopedProxy("https://git.corp.example/team/repo.git", gitDir)).toBe(
        true,
      );

      // Verify synthesizeSkillCatalogPackage distinguishes materialized vs unmaterialized skills
      const sampleEntry = {
        libraryId: TEST_LIBRARY_ID,
        skillId: "11111111-1111-1111-1111-111111111111",
        name: "on-demand-skill",
        description: "Lazy loaded skill",
        enabled: true,
        visibility: "discoverable" as const,
        profiles: ["cursor"],
        scenes: ["coding"],
        requiresIds: [],
        originSourceId: null,
        originSourceName: null,
        originSourceSlug: null,
        originRepoUrl: null,
        originRef: null,
        originPinnedCommit: null,
        sourcePath: "",
        customMain: false,
        revision: "rev1",
        previewHash: "",
        effectiveRev: "abcdef1234567890",
        materializedPath: null,
        warnings: [],
        overlays: [],
        lastEditedTime: "2026-12-16T00:00:00.000Z",
      };
      const synth = synthesizeSkillCatalogPackage({
        routerName: "skill-catalog",
        discoverableEntries: [sampleEntry],
        allEntriesById: new Map([[sampleEntry.skillId, sampleEntry]]),
        byNameRoot: "/tmp/by-name",
        cliCommand: "ntn-skills",
      });
      const mainMd = new TextDecoder().decode(
        synth.files.find((f) => f.path === "SKILL.md")!.bytes,
      );
      expect(mainMd).toContain("0 materialized skill(s)");
      expect(mainMd).toContain("1 unmaterialized skill(s)");
    } finally {
      await removeInternalCachePath(tmpRoot).catch(() => undefined);
    }
  });

  test("3. GitHub fetchSubtree uses git blob:none sparse subpath checkout before full-repo codeload tarball when REST API is rate-limited", async () => {
    const tmpRoot = await fsp.mkdtemp(nodePath.join(os.tmpdir(), "ntn-gh-sparse-"));
    try {
      const bareRepo = nodePath.join(tmpRoot, "origin.git");
      const workRepo = nodePath.join(tmpRoot, "work");
      execFileSync("git", ["init", "--bare", "-q", bareRepo]);
      execFileSync("git", ["-C", bareRepo, "config", "uploadpack.allowFilter", "true"]);
      execFileSync("git", ["-C", bareRepo, "config", "uploadpack.allowAnySHA1InWant", "true"]);
      execFileSync("git", ["clone", "-q", bareRepo, workRepo]);
      execFileSync("git", ["-C", workRepo, "config", "user.email", "test@example.com"]);
      execFileSync("git", ["-C", workRepo, "config", "user.name", "Test"]);
      await fsp.mkdir(nodePath.join(workRepo, "skills", "caveman"), { recursive: true });
      await fsp.mkdir(nodePath.join(workRepo, "skills", "huge-sibling"), { recursive: true });
      await fsp.writeFile(
        nodePath.join(workRepo, "skills", "caveman", "SKILL.md"),
        "---\nname: caveman\ndescription: Sparse pulled\n---\n# Caveman\n",
      );
      await fsp.mkdir(nodePath.join(workRepo, "skills", "caveman", "scripts"), { recursive: true });
      for (let idx = 0; idx < 30; idx++) {
        await fsp.writeFile(
          nodePath.join(workRepo, "skills", "caveman", "scripts", `mod-${idx}.ts`),
          `export const v${idx} = ${idx};\n`,
        );
      }
      await fsp.writeFile(
        nodePath.join(workRepo, "skills", "huge-sibling", "big.txt"),
        "X".repeat(8192),
      );
      execFileSync("git", ["-C", workRepo, "add", "-A"]);
      execFileSync("git", ["-C", workRepo, "commit", "-q", "-m", "seed"]);
      execFileSync("git", ["-C", workRepo, "push", "-q", "origin", "HEAD"]);
      const headSha = execFileSync("git", ["-C", workRepo, "rev-parse", "HEAD"], {
        encoding: "utf8",
      }).trim();

      const gitGlobalCfg = nodePath.join(tmpRoot, "gitconfig");
      await fsp.writeFile(
        gitGlobalCfg,
        `[url "file://${bareRepo}"]\n\tinsteadOf = https://github.com/example/sparse-skills.git\n\tinsteadOf = https://github.com/example/sparse-skills\n`,
      );

      let codeloadHits = 0;
      const layer = makeUpstreamLiveLayer({
        fetchImpl: async (input) => {
          const u = String(input);
          if (u.includes("codeload.github.com") || u.includes("/tarball/")) {
            codeloadHits++;
          }
          return new Response(JSON.stringify({ message: "API rate limit exceeded" }), {
            status: 403,
            headers: { "x-github-request-id": "test-rate-limit" },
          });
        },
      }).pipe(
        Layer.provide(
          StoreLiveLayer({
            homeDir: nodePath.join(tmpRoot, "home"),
            configPath: nodePath.join(tmpRoot, "cfg", "config.json"),
          }),
        ),
      );

      await withProcessEnvLock(async () => {
        const prevGitCfg = process.env.GIT_CONFIG_GLOBAL;
        process.env.GIT_CONFIG_GLOBAL = gitGlobalCfg;
        try {
          const files = await Effect.runPromise(
            Effect.gen(function* () {
              const upstream = yield* UpstreamPort;
              return yield* upstream.fetchSubtree({
                repoUrl: "https://github.com/example/sparse-skills.git",
                commitSha: headSha,
                sourcePath: "skills/caveman",
              });
            }).pipe(Effect.provide(layer)),
          );
          expect(files).toHaveLength(31);
          expect(files.some((f) => f.path === "SKILL.md")).toBe(true);
          expect(files.some((f) => f.path === "scripts/mod-29.ts")).toBe(true);
          expect(codeloadHits).toBe(0);
        } finally {
          if (prevGitCfg === undefined) Reflect.deleteProperty(process.env, "GIT_CONFIG_GLOBAL");
          else process.env.GIT_CONFIG_GLOBAL = prevGitCfg;
        }
      });
    } finally {
      await removeInternalCachePath(tmpRoot).catch(() => undefined);
    }
  });

  test("4. directNodeFetch and proxy-interception fallback (HTTP 407 / proxy connection failure) recover cleanly over direct socket", async () => {
    const server = nodeHttp.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const bodyText = Buffer.concat(chunks).toString("utf8");
      res.writeHead(200, {
        "Content-Type": "application/json",
        "X-Echo-Method": req.method ?? "",
      });
      res.end(JSON.stringify({ ok: true, path: req.url, bodyText }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${String(addr.port)}`;

    try {
      const directRes = await directNodeFetch(`${baseUrl}/ping`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Test": ["a", "b"].join(",") },
        body: JSON.stringify({ hello: "world" }),
        signal: AbortSignal.timeout(5_000),
      });
      expect(directRes.status).toBe(200);
      const directJson = (await directRes.json()) as any;
      expect(directJson.path).toBe("/ping");
      expect(JSON.parse(directJson.bodyText)).toEqual({ hello: "world" });

      // Pre-aborted signal rejects cleanly
      const abortedCtrl = new AbortController();
      abortedCtrl.abort(new Error("pre-aborted"));
      await expect(
        directNodeFetch(`${baseUrl}/aborted`, { signal: abortedCtrl.signal }),
      ).rejects.toThrow("pre-aborted");

      // Notion transport proxy 407 + proxy throw fallback -> directNodeFetch recovers and caches direct fallback
      await withProcessEnvLock(async () => {
        const prevBase = process.env.NTN_SKILLS_NOTION_API_BASE;
        const prevProxy = process.env.HTTPS_PROXY;
        process.env.NTN_SKILLS_NOTION_API_BASE = baseUrl;
        process.env.HTTPS_PROXY = "http://127.0.0.1:9";
        try {
          let proxyHits = 0;
          const transport407 = makeHttpOrNtnTransport({
            notionToken: "ntn_test_tok",
            minIntervalMs: 0,
            allowDirectProxyFallback: true,
            fetchImpl: async () => {
              proxyHits++;
              return new Response("Proxy Auth Required", { status: 407 });
            },
          });
          const r1 = await transport407.requestJson("POST", "/v1/data_sources/abc/query", {
            page_size: 10,
          });
          expect(r1.ok).toBe(true);
          expect(proxyHits).toBe(1);
          // Second request uses cached verifiedDirectNotionFallback (0 proxy hits!)
          const r2 = await transport407.requestJson("GET", "/v1/pages/abc");
          expect(r2.ok).toBe(true);
          expect(proxyHits).toBe(1);

          // Proxy connection refusal throw also recovers via directNodeFetch
          const transportThrow = makeHttpOrNtnTransport({
            notionToken: "ntn_test_tok",
            minIntervalMs: 0,
            allowDirectProxyFallback: true,
            fetchImpl: async () => {
              throw new Error("connect ECONNREFUSED 127.0.0.1:9");
            },
          });
          const r3 = await transportThrow.requestJson("GET", "/v1/pages/def");
          expect(r3.ok).toBe(true);
        } finally {
          if (prevBase === undefined)
            Reflect.deleteProperty(process.env, "NTN_SKILLS_NOTION_API_BASE");
          else process.env.NTN_SKILLS_NOTION_API_BASE = prevBase;
          if (prevProxy === undefined) Reflect.deleteProperty(process.env, "HTTPS_PROXY");
          else process.env.HTTPS_PROXY = prevProxy;
        }
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
