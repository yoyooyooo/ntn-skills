import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as nodePath from "node:path";
import {
  StorePort,
  TEST_LIBRARY_ID,
  addSourceCommand,
  createNewSkillCommand,
  editOrPullSkillCommand,
  initLibraryCommand,
  inspectRepoGitBareCacheReadOnly,
  isStrictDescendantPath,
  libShortHash,
  normalizeGitRemoteUrl,
  pushWorkdirCommand,
  removeContainedInternalCachePath,
  removeInternalCachePath,
  repoGitCacheKey,
  sha256Hex,
  syncReleaseSnapshotIdempotent,
} from "@ntn-skills/core";
import { Effect } from "effect";
import { FakeUpstreamBackend } from "../../core/test/fakes.ts";
import { cleanupSandboxTrashBucket, withProcessEnvLock } from "../../core/test/preload.ts";
import { WireNotionTransportTwin } from "../../core/test/wire-notion-twin.ts";
import { normalizeCliArgvForJson, runCli } from "../src/main.ts";

let cliMutex: Promise<unknown> = Promise.resolve();

async function invokeCli(
  argv: ReadonlyArray<string>,
  coreLayer: ReturnType<WireNotionTransportTwin["makeCoreWireLayer"]>,
): Promise<{ readonly status: number; readonly stdout: string; readonly stderr: string }> {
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

  console.log = (...args: unknown[]) => {
    outChunks.push(args.map(String).join(" "));
  };
  console.error = (...args: unknown[]) => {
    errChunks.push(args.map(String).join(" "));
  };
  console.warn = (...args: unknown[]) => {
    errChunks.push(args.map(String).join(" "));
  };
  (process.stdout as any).write = (chunk: any) => {
    outChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  };
  (process.stderr as any).write = (chunk: any) => {
    errChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  };

  try {
    await Effect.runPromise(runCli(argv, { coreLayer }));
    const status = typeof process.exitCode === "number" ? process.exitCode : 0;
    return { status, stdout: outChunks.join("\n"), stderr: errChunks.join("\n") };
  } catch (err) {
    errChunks.push(String(err));
    const status =
      typeof process.exitCode === "number" && process.exitCode !== 0 ? process.exitCode : 1;
    return { status, stdout: outChunks.join("\n"), stderr: errChunks.join("\n") };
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

async function snapshotTreeState(rootDir: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (cur: string, rel: string): Promise<void> => {
    const lst = await fsp.lstat(cur).catch(() => null);
    if (!lst) return;
    const kind = lst.isSymbolicLink() ? "L" : lst.isDirectory() ? "D" : "F";
    const link = lst.isSymbolicLink() ? `->${await fsp.readlink(cur)}` : "";
    const sizePart = kind === "D" ? "" : `:${lst.size}`;
    out.push(
      `${rel || "."}|${kind}|${lst.mode & 0o777}${sizePart}|${Math.trunc(lst.mtimeMs)}${link}`,
    );
    if (lst.isDirectory()) {
      const names = (await fsp.readdir(cur)).sort((a, b) => a.localeCompare(b));
      for (const n of names) {
        await walk(nodePath.join(cur, n), rel ? `${rel}/${n}` : n);
      }
    }
  };
  await walk(rootDir, "");
  return out;
}

function gitExecOrThrow(args: ReadonlyArray<string>, cwd: string): string {
  const res = spawnSync("git", [...args], {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "GC Verify",
      GIT_AUTHOR_EMAIL: "gc@ntn-skills.local",
      GIT_COMMITTER_NAME: "GC Verify",
      GIT_COMMITTER_EMAIL: "gc@ntn-skills.local",
      GIT_CONFIG_NOSYSTEM: "1",
    },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr || res.stdout}`);
  }
  return res.stdout.trim();
}

describe("Storage GC, repos cache pruning, status/doctor observability & release slimming (AH-1650)", () => {
  test("1. gc --dry-run zero-disk-write proof, reachability roots (symlinks + :copy + <24h grace), git bare cache compaction, doctor --strict & idempotent re-run", async () => {
    const tmpRoot = await fsp.mkdtemp(nodePath.join(os.tmpdir(), "ntn-cli-gc-"));
    try {
      const homeDir = nodePath.join(tmpRoot, "home");
      const configDir = nodePath.join(tmpRoot, "config");
      const configPath = nodePath.join(configDir, "ntn-skills", "config.json");
      const exportSymlinkDir = nodePath.join(tmpRoot, "export-symlink");
      const exportCopyDir = nodePath.join(tmpRoot, "export-copy");
      const sessionSymlinkHostDir = nodePath.join(tmpRoot, "bypass-claude-skills");
      const sessionCopyHostDir = nodePath.join(tmpRoot, "bypass-codex-skills");
      await fsp.mkdir(sessionSymlinkHostDir, { recursive: true });
      await fsp.mkdir(sessionCopyHostDir, { recursive: true });

      const twin = new WireNotionTransportTwin();
      twin.seedRootPage(TEST_LIBRARY_ID);
      const fakeUpstream = new FakeUpstreamBackend();
      const activeRepoUrl = "https://github.com/example-org/active-skills.git";
      const retiredRepoUrl = "https://github.com/example-org/retired-skills.git";

      // Create a real bare Git cache for activeRepoUrl with 2 packs + tmp_pack_* garbage + active pinned commit
      const workGit = nodePath.join(tmpRoot, "work-git");
      await fsp.mkdir(workGit, { recursive: true });
      gitExecOrThrow(["init", "-q", "-b", "main"], workGit);
      await fsp.mkdir(nodePath.join(workGit, "skills/up-alpha"), { recursive: true });
      await fsp.writeFile(
        nodePath.join(workGit, "skills/up-alpha/SKILL.md"),
        "---\nname: up-alpha\ndescription: Upstream alpha v1.\n---\n# Up Alpha v1\n",
        "utf8",
      );
      gitExecOrThrow(["add", "-A"], workGit);
      gitExecOrThrow(["commit", "-q", "-m", "v1"], workGit);
      const oldCommitSha = gitExecOrThrow(["rev-parse", "HEAD"], workGit);

      await fsp.writeFile(
        nodePath.join(workGit, "skills/up-alpha/SKILL.md"),
        "---\nname: up-alpha\ndescription: Upstream alpha v2.\n---\n# Up Alpha v2\n",
        "utf8",
      );
      gitExecOrThrow(["add", "-A"], workGit);
      gitExecOrThrow(["commit", "-q", "-m", "v2"], workGit);
      const activeCommitSha = gitExecOrThrow(["rev-parse", "HEAD"], workGit);

      fakeUpstream.setRepo(activeRepoUrl, "main", activeCommitSha, [
        {
          path: "skills/up-alpha/SKILL.md",
          bytes: new TextEncoder().encode(
            "---\nname: up-alpha\ndescription: Upstream alpha v2.\n---\n# Up Alpha v2\n",
          ),
          executable: false,
        },
      ]);

      const layer = twin.makeCoreWireLayer({ homeDir, configPath, fakeUpstream });
      const run = <A, E>(eff: Effect.Effect<A, E, any>) =>
        Effect.runPromise(eff.pipe(Effect.provide(layer)));

      await withProcessEnvLock(async () => {
        const prevRealHome = process.env.HOME;
        const prevXdgCfg = process.env.XDG_CONFIG_HOME;
        const prevHome = process.env.NTN_SKILLS_HOME;
        const prevCfg = process.env.NTN_SKILLS_CONFIG;
        process.env.HOME = tmpRoot;
        process.env.XDG_CONFIG_HOME = configDir;
        process.env.NTN_SKILLS_HOME = homeDir;
        process.env.NTN_SKILLS_CONFIG = configPath;
        try {
          await fsp.mkdir(nodePath.dirname(configPath), { recursive: true });
          await fsp.writeFile(
            nodePath.join(nodePath.dirname(configPath), "credentials.env"),
            "NOTION_TOKEN=ntn_test_gc_token_value_123456\n",
            { encoding: "utf8", mode: 0o600 },
          );
          await run(
            initLibraryCommand({
              rootPageId: TEST_LIBRARY_ID,
              exportDirs: [exportSymlinkDir, `${exportCopyDir}:copy`],
            }),
          );

          // Register extra_audit_dirs for sessionHoldDir + explicit scene/profile for strict doctor
          const cfgRaw = JSON.parse(await fsp.readFile(configPath, "utf8"));
          cfgRaw.extra_audit_dirs = [sessionSymlinkHostDir, sessionCopyHostDir];
          cfgRaw.auto_audit_host_dirs = false;
          await fsp.writeFile(configPath, `${JSON.stringify(cfgRaw, null, 2)}\n`, {
            encoding: "utf8",
            mode: 0o600,
          });

          await run(
            addSourceCommand({
              repoUrl: activeRepoUrl,
              name: "active-src",
              visibility: "always",
              profiles: ["default"],
              scenes: ["ops"],
            }),
          );

          // Create native skill alpha and evolve through 4 revisions so we have:
          // rev1 (>24h, held by live session symlink in sessionHoldDir)
          // rev2 (>24h, held by frozen :copy dir)
          // rev3 (>24h, truly unreachable orphan -> MUST BE RECLAIMED)
          // rev4 (<24h, fresh unreferenced superseded rev -> MUST BE PROTECTED BY 24h GRACE)
          // rev5 (current active catalog revision -> MUST BE PROTECTED BY ROOT 1 & EXPORTS)
          const seedDir = nodePath.join(tmpRoot, "seed-native-gc");
          await fsp.mkdir(seedDir, { recursive: true });
          await fsp.writeFile(
            nodePath.join(seedDir, "SKILL.md"),
            "---\nname: gc-probe\ndescription: GC probe rev1.\n---\n# Rev 1\n",
            "utf8",
          );
          const created = await run(
            createNewSkillCommand({
              dir: seedDir,
              visibility: "always",
              profiles: ["default"],
              scenes: ["ops"],
            }),
          );
          const skillStoreBase = nodePath.join(
            homeDir,
            "store",
            libShortHash(TEST_LIBRARY_ID),
            created.skillId,
          );
          const listRevs = async () =>
            (await fsp.readdir(skillStoreBase)).filter((r) => !r.startsWith(".")).sort();
          const [rev1] = await listRevs();
          expect(rev1).toBeTruthy();
          const rev1Dir = nodePath.join(skillStoreBase, rev1!);

          // Create an active consumer session symlink pointing directly to rev1Dir
          await fsp.symlink(rev1Dir, nodePath.join(sessionSymlinkHostDir, "gc-probe"));

          const advanceSkillRevision = async (n: number): Promise<string> => {
            const before = new Set(await listRevs());
            const { workdir: wd } = await run(editOrPullSkillCommand({ name: "gc-probe" }));
            await fsp.writeFile(
              nodePath.join(wd, "SKILL.md"),
              `---\nname: gc-probe\ndescription: GC probe rev${n}.\n---\n# Rev ${n}\n`,
              "utf8",
            );
            await run(pushWorkdirCommand({ workdir: wd }));
            const after = await listRevs();
            const added = after.find((r) => !before.has(r));
            if (!added) throw new Error(`Expected new revision ${n}`);
            return added;
          };

          const rev2 = await advanceSkillRevision(2);
          const rev2Dir = nodePath.join(skillStoreBase, rev2);
          // Snapshot a standalone :copy directory in sessionCopyHostDir referencing rev2
          const pinnedCopyHolder = nodePath.join(sessionCopyHostDir, "gc-probe");
          await fsp.cp(nodePath.join(exportCopyDir, "gc-probe"), pinnedCopyHolder, {
            recursive: true,
          });

          const rev3 = await advanceSkillRevision(3);
          const rev3Dir = nodePath.join(skillStoreBase, rev3);
          const rev4 = await advanceSkillRevision(4);
          const rev4Dir = nodePath.join(skillStoreBase, rev4);
          const rev5 = await advanceSkillRevision(5);
          const rev5Dir = nodePath.join(skillStoreBase, rev5);

          // Backdate rev1, rev2, rev3 to 48 hours ago; keep rev4 at 2 hours ago (< 24h grace!)
          const nowMs = Date.now();
          const oldDate = new Date(nowMs - 48 * 3_600_000);
          const recentDate = new Date(nowMs - 2 * 3_600_000);
          for (const d of [rev1Dir, rev2Dir, rev3Dir]) {
            await fsp.chmod(d, 0o755);
            await fsp.utimes(d, oldDate, oldDate);
            await fsp.chmod(d, 0o555);
          }
          await fsp.chmod(rev4Dir, 0o755);
          await fsp.utimes(rev4Dir, recentDate, recentDate);
          await fsp.chmod(rev4Dir, 0o555);

          // Add dead-PID staging directory inside skillStoreBase
          const deadStageDir = `${rev3Dir}.tmp-99999999-deadcafe`;
          await fsp.mkdir(deadStageDir, { recursive: true });
          await fsp.writeFile(nodePath.join(deadStageDir, "half.md"), "partial", "utf8");
          await fsp.utimes(deadStageDir, oldDate, oldDate);

          // Populate repos/{trees,subtrees,git,.tmp} with active + stale entries
          const normActiveUrl = normalizeGitRemoteUrl(activeRepoUrl);
          const activeTreeKey = sha256Hex(`${normActiveUrl}@${activeCommitSha}`).slice(0, 24);
          const staleTreeKey = sha256Hex(`${normActiveUrl}@${oldCommitSha}`).slice(0, 24);
          const activeSubKey = `${sha256Hex(normActiveUrl).slice(0, 12)}-${activeCommitSha.slice(0, 16)}-${sha256Hex("skills/up-alpha").slice(0, 12)}`;
          const staleSubKey = `${sha256Hex(normActiveUrl).slice(0, 12)}-${oldCommitSha.slice(0, 16)}-${sha256Hex("skills/up-alpha").slice(0, 12)}`;
          const activeGitKey = repoGitCacheKey(normActiveUrl);
          const retiredGitKey = repoGitCacheKey(normalizeGitRemoteUrl(retiredRepoUrl));

          const treesRoot = nodePath.join(homeDir, "repos", "trees");
          const subtreesRoot = nodePath.join(homeDir, "repos", "subtrees");
          const gitRoot = nodePath.join(homeDir, "repos", "git");
          const tmpRepoRoot = nodePath.join(homeDir, "repos", ".tmp");

          for (const [root, key, content] of [
            [treesRoot, activeTreeKey, "active-tree-payload"],
            [treesRoot, staleTreeKey, "stale-tree-payload-to-reclaim"],
            [subtreesRoot, activeSubKey, "active-subtree-payload"],
            [subtreesRoot, staleSubKey, "stale-subtree-payload-to-reclaim"],
            [gitRoot, retiredGitKey, "retired-bare-git-payload"],
            [tmpRepoRoot, "extract-99999999-dead", "dead-tmp-payload"],
          ] as const) {
            const dir = nodePath.join(root, key);
            await fsp.mkdir(dir, { recursive: true });
            await fsp.writeFile(nodePath.join(dir, "payload.txt"), content, "utf8");
            await fsp.utimes(dir, oldDate, oldDate);
          }

          // Build real bare Git cache at repos/git/<activeGitKey> with 2 separate packfiles + tmp_pack_* garbage
          const activeBareDir = nodePath.join(gitRoot, activeGitKey);
          await fsp.mkdir(activeBareDir, { recursive: true });
          gitExecOrThrow(["init", "--bare", "-q"], activeBareDir);
          gitExecOrThrow(["remote", "add", "origin", `file://${workGit}`], activeBareDir);
          gitExecOrThrow(["fetch", "-q", "--depth", "1", "origin", oldCommitSha], activeBareDir);
          gitExecOrThrow(["repack", "-d", "-q"], activeBareDir);
          gitExecOrThrow(["fetch", "-q", "--depth", "1", "origin", activeCommitSha], activeBareDir);
          gitExecOrThrow(["repack", "-q"], activeBareDir);
          const garbagePack = nodePath.join(
            activeBareDir,
            "objects",
            "pack",
            "tmp_pack_abandoned1",
          );
          await fsp.writeFile(garbagePack, "x".repeat(16_384), "utf8");
          await fsp.utimes(garbagePack, oldDate, oldDate);
          // Remove locks dir if earlier push created and released it so we also prove dry-run creates 0 lock dirs
          await removeInternalCachePath(nodePath.join(homeDir, ".locks")).catch(() => undefined);

          // Verify `status --json` exposes storage telemetry offline
          const statusBeforeRes = await invokeCli(["status", "--json"], layer);
          expect(statusBeforeRes.status).toBe(0);
          const statusBefore = JSON.parse(statusBeforeRes.stdout);
          expect(statusBefore.storage.store.reclaimableRevisions).toBe(1);
          expect(statusBefore.storage.store.protectedGraceRevisions).toBe(1);
          expect(statusBefore.storage.repos.trees.reclaimable).toBe(1);
          expect(statusBefore.storage.repos.subtrees.reclaimable).toBe(1);
          expect(statusBefore.storage.repos.git.reclaimable).toBe(1);
          expect(statusBefore.storage.repos.git.compactionsNeeded).toBe(1);

          // Verify `doctor --strict --json` is 100% green BEFORE GC
          const docBefore = await invokeCli(["doctor", "--strict", "--json"], layer);
          const docBeforeJson = JSON.parse(docBefore.stdout);
          expect(
            docBeforeJson.checks.filter((c: { status: string }) => c.status === "fail"),
          ).toEqual([]);
          expect(docBefore.status).toBe(0);
          expect(docBeforeJson.ok).toBe(true);

          // Snapshot ENTIRE homeDir tree before `gc --dry-run --json` and prove STRICT ZERO DISK WRITES
          const snapBeforeDryRun = await snapshotTreeState(homeDir);
          const dryRes = await invokeCli(["gc", "--dry-run", "--json"], layer);
          expect(dryRes.status).toBe(0);
          const snapAfterDryRun = await snapshotTreeState(homeDir);
          expect(snapAfterDryRun).toEqual(snapBeforeDryRun);

          const dryJson = JSON.parse(dryRes.stdout);
          expect(dryJson.ok).toBe(true);
          expect(dryJson.dryRun).toBe(true);
          expect(dryJson.freedBytes).toBe(0);
          expect(dryJson.estimatedFreedBytes).toBeGreaterThan(16_384);
          expect(dryJson.store.orphanRevisions).toBe(1);
          expect(dryJson.store.orphanStagingDirs).toBe(1);
          expect(dryJson.store.protectedGraceRevisions).toBe(1);
          expect(dryJson.repos.trees.orphan).toBe(1);
          expect(dryJson.repos.subtrees.orphan).toBe(1);
          expect(dryJson.repos.git.orphan).toBe(1);
          expect(dryJson.repos.git.compactionsNeeded).toBe(1);
          expect(dryJson.repos.tmp.orphan).toBe(1);

          // Execute real `ntn-skills gc --json`
          const gcRes = await invokeCli(["gc", "--json"], layer);
          expect(gcRes.status).toBe(0);
          const gcJson = JSON.parse(gcRes.stdout);
          expect(gcJson.ok).toBe(true);
          expect(gcJson.dryRun).toBe(false);
          expect(gcJson.freedBytes).toBeGreaterThan(12_000);
          expect(gcJson.store.orphanRevisions).toBe(1);
          expect(gcJson.repos.git.compacted).toBe(1);

          // Verify protected roots survived 100% intact while unreachable >24h artifacts were reclaimed
          const pathExists = (p: string) =>
            fsp
              .lstat(p)
              .then(() => true)
              .catch(() => false);
          expect(await pathExists(rev1Dir)).toBe(true); // protected by session symlink
          expect(await pathExists(rev2Dir)).toBe(true); // protected by :copy .ntn-managed-copy.json
          expect(await pathExists(rev3Dir)).toBe(false); // reclaimed!
          expect(await pathExists(deadStageDir)).toBe(false); // reclaimed!
          expect(await pathExists(rev4Dir)).toBe(true); // protected by <24h grace!
          expect(await pathExists(rev5Dir)).toBe(true); // protected by active catalog & exports!

          expect(await pathExists(nodePath.join(treesRoot, activeTreeKey))).toBe(true);
          expect(await pathExists(nodePath.join(treesRoot, staleTreeKey))).toBe(false);
          expect(await pathExists(nodePath.join(subtreesRoot, activeSubKey))).toBe(true);
          expect(await pathExists(nodePath.join(subtreesRoot, staleSubKey))).toBe(false);
          expect(await pathExists(activeBareDir)).toBe(true);
          expect(await pathExists(garbagePack)).toBe(false);
          expect(await pathExists(nodePath.join(gitRoot, retiredGitKey))).toBe(false);
          expect(await pathExists(nodePath.join(tmpRepoRoot, "extract-99999999-dead"))).toBe(false);

          // Active commit inside compacted bare Git repo MUST remain reachable and intact!
          expect(
            gitExecOrThrow(
              ["--git-dir", activeBareDir, "cat-file", "-t", activeCommitSha],
              activeBareDir,
            ),
          ).toBe("commit");

          // Verify `doctor --strict --json` is 100% green AFTER GC with storage_hygiene=pass
          const docAfter = await invokeCli(["doctor", "--strict", "--json"], layer);
          expect(docAfter.status).toBe(0);
          const docAfterJson = JSON.parse(docAfter.stdout);
          expect(docAfterJson.ok).toBe(true);
          const storageCheck = docAfterJson.checks.find(
            (c: { name: string }) => c.name === "storage_hygiene",
          );
          expect(storageCheck?.status).toBe("pass");

          // Immediate second `gc --json` MUST be 100% idempotent (0 reclaimed items, 0 git compactions, 0 freedBytes)
          const gcIdempotent = await invokeCli(["gc", "--json"], layer);
          expect(gcIdempotent.status).toBe(0);
          const gcIdemJson = JSON.parse(gcIdempotent.stdout);
          expect(gcIdemJson.items.length).toBe(0);
          expect(gcIdemJson.freedBytes).toBe(0);
          expect(gcIdemJson.repos.git.compactionsNeeded).toBe(0);
          expect(gcIdemJson.repos.git.compacted).toBe(0);

          // `schedule run sync-full` chains automatic GC (backdate rev4 past 24h and verify sync-full reclaims it!)
          await fsp.chmod(rev4Dir, 0o755);
          await fsp.utimes(rev4Dir, oldDate, oldDate);
          await fsp.chmod(rev4Dir, 0o555);
          const syncFullRes = await invokeCli(["schedule", "run", "sync-full", "--json"], layer);
          expect(syncFullRes.status).toBe(0);
          const syncFullJson = JSON.parse(syncFullRes.stdout);
          expect(syncFullJson.ok).toBe(true);
          expect(syncFullJson.syncReport.gcReclaimed).toBe(1);
          expect(syncFullJson.syncReport.gcFreedBytes).toBeGreaterThan(0);
          expect(await pathExists(rev4Dir)).toBe(false);
          expect(await pathExists(rev5Dir)).toBe(true);

          // Invalid `--grace-hours` fails closed with structured ConfigError (exitCode 2)
          expect(normalizeCliArgvForJson(["gc", "--json", "--grace-hours", "12"])).toEqual({
            asJson: true,
            normalizedArgv: ["gc", "--grace-hours", "12", "--json"],
          });
          const badGrace = await invokeCli(["gc", "--grace-hours", "-5", "--json"], layer);
          expect(badGrace.status).toBe(2);
          const badGraceJson = JSON.parse(badGrace.stdout);
          expect(badGraceJson.ok).toBe(false);
          expect(badGraceJson.error.tag).toBe("ConfigError");
        } finally {
          if (prevRealHome === undefined) Reflect.deleteProperty(process.env, "HOME");
          else process.env.HOME = prevRealHome;
          if (prevXdgCfg === undefined) Reflect.deleteProperty(process.env, "XDG_CONFIG_HOME");
          else process.env.XDG_CONFIG_HOME = prevXdgCfg;
          if (prevHome === undefined) Reflect.deleteProperty(process.env, "NTN_SKILLS_HOME");
          else process.env.NTN_SKILLS_HOME = prevHome;
          if (prevCfg === undefined) Reflect.deleteProperty(process.env, "NTN_SKILLS_CONFIG");
          else process.env.NTN_SKILLS_CONFIG = prevCfg;
        }
      });
    } finally {
      await removeInternalCachePath(tmpRoot).catch(() => undefined);
      await cleanupSandboxTrashBucket(tmpRoot);
    }
  });

  test("2. Boundary containment guard & syncReleaseSnapshotIdempotent runtime node_modules slimming", async () => {
    const tmpRoot = await fsp.mkdtemp(nodePath.join(os.tmpdir(), "ntn-gc-bounds-"));
    try {
      const storeLibDir = nodePath.join(tmpRoot, "store", "12345678");
      const outsideDir = nodePath.join(tmpRoot, "outside-secret");
      await fsp.mkdir(storeLibDir, { recursive: true });
      await fsp.mkdir(outsideDir, { recursive: true });
      await fsp.writeFile(nodePath.join(outsideDir, "keep.txt"), "keep", "utf8");

      expect(isStrictDescendantPath(storeLibDir, storeLibDir)).toBe(false);
      expect(isStrictDescendantPath(outsideDir, storeLibDir)).toBe(false);
      await expect(removeContainedInternalCachePath(outsideDir, storeLibDir)).rejects.toThrow(
        /Refusing to remove cache path outside/,
      );
      await expect(removeContainedInternalCachePath(storeLibDir, storeLibDir)).rejects.toThrow(
        /Refusing to remove cache path outside/,
      );

      // Release runtime slimming links @ntn-skills/core and strips non-runtime typebox/effect src/.d.ts/.map
      const srcRepo = nodePath.join(tmpRoot, "src-repo");
      const relRoot = nodePath.join(tmpRoot, "release");
      const lockText = "lock-slim-v1\n";
      const lockSha = sha256Hex(new TextEncoder().encode(lockText));
      for (const d of [
        "packages/core/src",
        "packages/cli/src",
        "packages/pi-extension/src",
        "skills/ntn-skills",
      ]) {
        await fsp.mkdir(nodePath.join(srcRepo, d), { recursive: true });
      }
      await fsp.writeFile(nodePath.join(srcRepo, "package.json"), '{"name":"root"}\n', "utf8");
      await fsp.writeFile(nodePath.join(srcRepo, "bun.lock"), lockText, "utf8");
      await fsp.writeFile(
        nodePath.join(srcRepo, "skills/ntn-skills/SKILL.md"),
        "# Guide\n",
        "utf8",
      );
      for (const pkg of ["core", "cli", "pi-extension"]) {
        await fsp.writeFile(
          nodePath.join(srcRepo, "packages", pkg, "package.json"),
          `{"name":"${pkg}"}\n`,
          "utf8",
        );
        await fsp.writeFile(
          nodePath.join(srcRepo, "packages", pkg, "src", "index.ts"),
          "export const ok = 1;\n",
          "utf8",
        );
      }

      const effectStorePkg = nodePath.join(
        relRoot,
        "node_modules/.bun/effect@4.1.7/node_modules/effect",
      );
      await fsp.mkdir(nodePath.join(effectStorePkg, "src"), { recursive: true });
      await fsp.mkdir(nodePath.join(effectStorePkg, "ai-docs"), { recursive: true });
      await fsp.mkdir(nodePath.join(effectStorePkg, "dist"), { recursive: true });
      await fsp.mkdir(nodePath.join(relRoot, "node_modules/.bun/typebox@1.3.27"), {
        recursive: true,
      });
      await fsp.writeFile(nodePath.join(effectStorePkg, "src/index.ts"), "export {};\n", "utf8");
      await fsp.writeFile(nodePath.join(effectStorePkg, "ai-docs/doc.md"), "# doc\n", "utf8");
      await fsp.writeFile(
        nodePath.join(effectStorePkg, "dist/index.js"),
        "export const x = 1;\n",
        "utf8",
      );
      await fsp.writeFile(
        nodePath.join(effectStorePkg, "dist/index.d.ts"),
        "export declare const x: number;\n",
        "utf8",
      );
      await fsp.writeFile(nodePath.join(effectStorePkg, "dist/index.js.map"), "{}\n", "utf8");
      await fsp.writeFile(nodePath.join(relRoot, ".bun-lock.sha256"), `${lockSha}\n`, "utf8");

      await syncReleaseSnapshotIdempotent(srcRepo, relRoot, "/usr/bin/false");

      const exists = (p: string) =>
        fsp
          .lstat(p)
          .then(() => true)
          .catch(() => false);
      expect(await exists(nodePath.join(relRoot, "node_modules/@ntn-skills/core"))).toBe(true);
      expect(await exists(nodePath.join(effectStorePkg, "dist/index.js"))).toBe(true);
      expect(await exists(nodePath.join(effectStorePkg, "src"))).toBe(false);
      expect(await exists(nodePath.join(effectStorePkg, "ai-docs"))).toBe(false);
      expect(await exists(nodePath.join(effectStorePkg, "dist/index.d.ts"))).toBe(false);
      expect(await exists(nodePath.join(effectStorePkg, "dist/index.js.map"))).toBe(false);
      expect(await exists(nodePath.join(relRoot, "node_modules/.bun/typebox@1.3.27"))).toBe(false);

      // [P2-1] Ancestor-symlink escape is rejected even when leaf target is a symlink
      const escapedParentLink = nodePath.join(storeLibDir, "escaped-parent");
      const leafSymlinkInsideOutside = nodePath.join(outsideDir, "leaf-link");
      await fsp.symlink("keep.txt", leafSymlinkInsideOutside);
      await fsp.symlink(outsideDir, escapedParentLink);
      await expect(
        removeContainedInternalCachePath(
          nodePath.join(escapedParentLink, "leaf-link"),
          storeLibDir,
        ),
      ).rejects.toThrow(/escaping boundary/);
      expect(await exists(leafSymlinkInsideOutside)).toBe(true);

      // [P2-3] Dangling @ntn-skills/core symlink is repaired automatically, and legacy typescript triggers reinstall
      const coreLink = nodePath.join(relRoot, "node_modules/@ntn-skills/core");
      await removeContainedInternalCachePath(coreLink, relRoot);
      await fsp.symlink(nodePath.join(tmpRoot, "missing-core-target"), coreLink);
      await syncReleaseSnapshotIdempotent(srcRepo, relRoot, "/usr/bin/false");
      expect(
        await fsp
          .stat(coreLink)
          .then((s) => s.isDirectory())
          .catch(() => false),
      ).toBe(true);

      await fsp.mkdir(nodePath.join(relRoot, "node_modules/typescript"), { recursive: true });
      await expect(
        syncReleaseSnapshotIdempotent(srcRepo, relRoot, "/usr/bin/false"),
      ).rejects.toThrow(/bun install in/);
    } finally {
      await removeInternalCachePath(tmpRoot).catch(() => undefined);
      await cleanupSandboxTrashBucket(tmpRoot);
    }
  });

  test("3. Concurrency & fail-closed guards: --grace-hours 0 live-PID staging protection, active upstream lock / multi-lib repos deferral, include_exports fail-closed & packed-refs inspection", async () => {
    const tmpRoot = await fsp.mkdtemp(nodePath.join(os.tmpdir(), "ntn-gc-guards-"));
    try {
      // [P2-2] inspectRepoGitBareCacheReadOnly detects stale refs/ntn/active/* inside packed-refs with zero writes
      const bareDir = nodePath.join(tmpRoot, "packed-bare.git");
      await fsp.mkdir(nodePath.join(bareDir, "objects/pack"), { recursive: true });
      await fsp.writeFile(nodePath.join(bareDir, "HEAD"), "ref: refs/heads/main\n", "utf8");
      const oldSha = "1111111111111111111111111111111111111111";
      const newSha = "2222222222222222222222222222222222222222";
      await fsp.writeFile(
        nodePath.join(bareDir, "packed-refs"),
        `# pack-refs with: peeled fully-peeled sorted\n${oldSha} refs/ntn/active/${oldSha.slice(0, 16)}\n`,
        "utf8",
      );
      const inspStale = await inspectRepoGitBareCacheReadOnly({
        gitDir: bareDir,
        activeCommitShas: new Set([newSha]),
        nowMs: Date.now(),
      });
      expect(inspStale.staleActiveRefNames).toEqual([oldSha.slice(0, 16)]);
      expect(inspStale.needsCompaction).toBe(true);

      const inspFresh = await inspectRepoGitBareCacheReadOnly({
        gitDir: bareDir,
        activeCommitShas: new Set([oldSha]),
        nowMs: Date.now(),
      });
      expect(inspFresh.staleActiveRefNames).toEqual([]);
      expect(inspFresh.needsCompaction).toBe(false);

      // Set up wire twin library for live-PID & fail-closed tests
      const homeDir = nodePath.join(tmpRoot, "home");
      const configDir = nodePath.join(tmpRoot, "config");
      const configPath = nodePath.join(configDir, "ntn-skills", "config.json");
      const exportDir = nodePath.join(tmpRoot, "export-main");
      const twin = new WireNotionTransportTwin();
      twin.seedRootPage(TEST_LIBRARY_ID);
      const fakeUpstream = new FakeUpstreamBackend();
      const layer = twin.makeCoreWireLayer({ homeDir, configPath, fakeUpstream });
      const run = <A, E>(eff: Effect.Effect<A, E, any>) =>
        Effect.runPromise(eff.pipe(Effect.provide(layer)));

      await withProcessEnvLock(async () => {
        const prevRealHome = process.env.HOME;
        const prevXdgCfg = process.env.XDG_CONFIG_HOME;
        const prevHome = process.env.NTN_SKILLS_HOME;
        const prevCfg = process.env.NTN_SKILLS_CONFIG;
        process.env.HOME = tmpRoot;
        process.env.XDG_CONFIG_HOME = configDir;
        process.env.NTN_SKILLS_HOME = homeDir;
        process.env.NTN_SKILLS_CONFIG = configPath;
        try {
          await fsp.mkdir(nodePath.dirname(configPath), { recursive: true });
          await fsp.writeFile(
            nodePath.join(nodePath.dirname(configPath), "credentials.env"),
            "NOTION_TOKEN=ntn_test_gc_guards_token_123456\n",
            { encoding: "utf8", mode: 0o600 },
          );
          await run(
            initLibraryCommand({
              rootPageId: TEST_LIBRARY_ID,
              exportDirs: [exportDir],
            }),
          );
          const cfg0 = JSON.parse(await fsp.readFile(configPath, "utf8"));
          cfg0.auto_audit_host_dirs = false;
          await fsp.writeFile(configPath, `${JSON.stringify(cfg0, null, 2)}\n`, {
            encoding: "utf8",
            mode: 0o600,
          });

          const seedDir = nodePath.join(tmpRoot, "seed-guard");
          await fsp.mkdir(seedDir, { recursive: true });
          await fsp.writeFile(
            nodePath.join(seedDir, "SKILL.md"),
            "---\nname: guard-skill\ndescription: Guard skill v1.\n---\n# V1\n",
            "utf8",
          );
          const created = await run(
            createNewSkillCommand({
              dir: seedDir,
              visibility: "always",
              profiles: ["default"],
              scenes: ["ops"],
            }),
          );
          const lib8 = libShortHash(TEST_LIBRARY_ID);
          const skillStoreDir = nodePath.join(homeDir, "store", lib8, created.skillId);
          const orphanRevDir = nodePath.join(
            skillStoreDir,
            "ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
          );
          await fsp.mkdir(orphanRevDir, { recursive: true });
          await fsp.writeFile(nodePath.join(orphanRevDir, "SKILL.md"), "# Orphan\n", "utf8");
          const oldDate = new Date(Date.now() - 72 * 3_600_000);
          await fsp.utimes(orphanRevDir, oldDate, oldDate);

          // [P1-1a] Live-PID staging dirs survive `--grace-hours 0`
          const livePid = process.pid;
          const liveRepoTmp = nodePath.join(homeDir, "repos/.tmp", `extract-${livePid}-active`);
          const deadRepoTmp = nodePath.join(homeDir, "repos/.tmp", "extract-999999-dead");
          const liveStoreStage = nodePath.join(
            skillStoreDir,
            `aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.tmp-${livePid}-1`,
          );
          for (const d of [liveRepoTmp, deadRepoTmp, liveStoreStage]) {
            await fsp.mkdir(d, { recursive: true });
            await fsp.writeFile(nodePath.join(d, "work.txt"), "staging", "utf8");
          }

          // [P1-2] Broken include_exports fails closed on store/ revision eviction
          const cfgBroken = JSON.parse(await fsp.readFile(configPath, "utf8"));
          cfgBroken.include_exports = [nodePath.join(tmpRoot, "missing-include-exports.json")];
          await fsp.writeFile(configPath, `${JSON.stringify(cfgBroken, null, 2)}\n`, {
            encoding: "utf8",
            mode: 0o600,
          });

          const failClosedRes = await invokeCli(["gc", "--grace-hours", "0", "--json"], layer);
          expect(failClosedRes.status).toBe(0);
          const failClosedJson = JSON.parse(failClosedRes.stdout);
          expect(failClosedJson.store.orphanRevisions).toBe(0);
          expect(
            failClosedJson.warnings.some((w: string) =>
              w.includes("Incomplete reachability root scan"),
            ),
          ).toBe(true);
          expect(
            await fsp
              .lstat(orphanRevDir)
              .then(() => true)
              .catch(() => false),
          ).toBe(true);
          expect(
            await fsp
              .lstat(liveRepoTmp)
              .then(() => true)
              .catch(() => false),
          ).toBe(true);
          expect(
            await fsp
              .lstat(liveStoreStage)
              .then(() => true)
              .catch(() => false),
          ).toBe(true);
          expect(
            await fsp
              .lstat(deadRepoTmp)
              .then(() => true)
              .catch(() => false),
          ).toBe(false);

          // [P1-1b] Active upstream-* lock defers shared repos/ eviction while allowing healthy store/ GC
          const cfgClean = JSON.parse(await fsp.readFile(configPath, "utf8"));
          Reflect.deleteProperty(cfgClean, "include_exports");
          await fsp.writeFile(configPath, `${JSON.stringify(cfgClean, null, 2)}\n`, {
            encoding: "utf8",
            mode: 0o600,
          });
          const orphanRepoTree = nodePath.join(homeDir, "repos/trees", "deadbeef0123456789abcdef");
          await fsp.mkdir(orphanRepoTree, { recursive: true });
          await fsp.writeFile(nodePath.join(orphanRepoTree, "README.md"), "tree", "utf8");
          await fsp.utimes(orphanRepoTree, oldDate, oldDate);

          const upstreamLockDir = nodePath.join(homeDir, ".locks", `upstream-${lib8}.lock`);
          await fsp.mkdir(upstreamLockDir, { recursive: true });
          await fsp.writeFile(
            nodePath.join(upstreamLockDir, "owner.json"),
            JSON.stringify({
              pid: livePid,
              lockName: `upstream-${lib8}`,
              acquiredAtMs: Date.now(),
            }),
            "utf8",
          );

          const lockDeferRes = await invokeCli(["gc", "--grace-hours", "0", "--json"], layer);
          expect(lockDeferRes.status).toBe(0);
          const lockDeferJson = JSON.parse(lockDeferRes.stdout);
          expect(lockDeferJson.store.orphanRevisions).toBe(1);
          expect(lockDeferJson.repos.trees.orphan).toBe(0);
          expect(
            lockDeferJson.warnings.some((w: string) =>
              w.includes("deferred shared repos/ cache eviction"),
            ),
          ).toBe(true);
          expect(
            await fsp
              .lstat(orphanRevDir)
              .then(() => true)
              .catch(() => false),
          ).toBe(false);
          expect(
            await fsp
              .lstat(orphanRepoTree)
              .then(() => true)
              .catch(() => false),
          ).toBe(true);

          await removeInternalCachePath(upstreamLockDir);
          const finalGcRes = await invokeCli(["gc", "--grace-hours", "0", "--json"], layer);
          expect(finalGcRes.status).toBe(0);
          const finalGcJson = JSON.parse(finalGcRes.stdout);
          expect(finalGcJson.repos.trees.orphan).toBe(1);
          expect(
            await fsp
              .lstat(orphanRepoTree)
              .then(() => true)
              .catch(() => false),
          ).toBe(false);
        } finally {
          if (prevRealHome === undefined) Reflect.deleteProperty(process.env, "HOME");
          else process.env.HOME = prevRealHome;
          if (prevXdgCfg === undefined) Reflect.deleteProperty(process.env, "XDG_CONFIG_HOME");
          else process.env.XDG_CONFIG_HOME = prevXdgCfg;
          if (prevHome === undefined) Reflect.deleteProperty(process.env, "NTN_SKILLS_HOME");
          else process.env.NTN_SKILLS_HOME = prevHome;
          if (prevCfg === undefined) Reflect.deleteProperty(process.env, "NTN_SKILLS_CONFIG");
          else process.env.NTN_SKILLS_CONFIG = prevCfg;
        }
      });
    } finally {
      await removeInternalCachePath(tmpRoot).catch(() => undefined);
      await cleanupSandboxTrashBucket(tmpRoot);
    }
  });
});
