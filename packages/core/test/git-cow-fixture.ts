import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as nodePath from "node:path";
import { removeInternalCachePath } from "../src/core.public.ts";

let masterTemplateRoot: string | null = null;

const TEST_GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
  GIT_CONFIG_NOSYSTEM: "1",
};

export function runTestGit(cwd: string, args: ReadonlyArray<string>): string {
  const r = spawnSync("git", [...args], {
    cwd,
    env: TEST_GIT_ENV,
    encoding: "utf8",
  });
  if (r.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${r.stderr}`);
  }
  return r.stdout.trim();
}

function ensureMasterGitPairTemplate(): string {
  if (masterTemplateRoot && fs.existsSync(masterTemplateRoot)) {
    return masterTemplateRoot;
  }
  const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), "ntn-git-master-"));
  process.on("exit", () => {
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  for (const key of ["a", "b"] as const) {
    const bare = nodePath.join(root, `repo-${key}.git`);
    const work = nodePath.join(root, `work-repo-${key}`);
    fs.mkdirSync(bare, { recursive: true });
    runTestGit(bare, ["init", "--bare", "-b", "main"]);
    // Lock local hooksPath so host global core.hooksPath can never hijack bare test remotes
    runTestGit(bare, ["config", "core.hooksPath", "hooks"]);
    runTestGit(bare, ["config", "uploadpack.allowReachableSHA1InWant", "true"]);
    runTestGit(bare, ["config", "uploadpack.allowAnySHA1InWant", "true"]);

    fs.mkdirSync(work, { recursive: true });
    runTestGit(work, ["init", "-b", "main"]);
    runTestGit(work, ["config", "core.hooksPath", ".git/hooks"]);
    runTestGit(work, ["config", "user.name", "Test"]);
    runTestGit(work, ["config", "user.email", "test@example.com"]);
    runTestGit(work, ["remote", "add", "origin", `file://${bare}`]);
    fs.writeFileSync(nodePath.join(work, "README.md"), "# Test Repo\n", "utf8");
    runTestGit(work, ["add", "README.md"]);
    runTestGit(work, ["commit", "-q", "-m", "init"]);
    runTestGit(work, ["push", "-q", "-u", "origin", "main"]);
  }

  masterTemplateRoot = root;
  return root;
}

/**
 * Copy-on-Write clones two initialized bare Git remotes + working trees in ~2ms
 * (0 git subprocesses needed for setup), rewriting `.git/config` origin URLs to the new sandbox paths.
 */
export async function cloneGitPairFixture(destRoot: string): Promise<{
  readonly bareA: string;
  readonly bareB: string;
  readonly workA: string;
  readonly workB: string;
}> {
  const tpl = ensureMasterGitPairTemplate();
  const bareA = nodePath.join(destRoot, "repo-a.git");
  const bareB = nodePath.join(destRoot, "repo-b.git");
  const workA = nodePath.join(destRoot, "work-repo-a");
  const workB = nodePath.join(destRoot, "work-repo-b");

  await Promise.all([
    fsp.cp(nodePath.join(tpl, "repo-a.git"), bareA, { recursive: true }),
    fsp.cp(nodePath.join(tpl, "repo-b.git"), bareB, { recursive: true }),
    fsp.cp(nodePath.join(tpl, "work-repo-a"), workA, { recursive: true }),
    fsp.cp(nodePath.join(tpl, "work-repo-b"), workB, { recursive: true }),
  ]);

  const fixRemote = async (workDir: string, oldBare: string, newBare: string) => {
    const cfgFile = nodePath.join(workDir, ".git", "config");
    const raw = await fsp.readFile(cfgFile, "utf8");
    await fsp.writeFile(cfgFile, raw.replaceAll(`file://${oldBare}`, `file://${newBare}`), "utf8");
  };

  await Promise.all([
    fixRemote(workA, nodePath.join(tpl, "repo-a.git"), bareA),
    fixRemote(workB, nodePath.join(tpl, "repo-b.git"), bareB),
  ]);

  return { bareA, bareB, workA, workB };
}

export async function cleanupMasterGitPairTemplate(): Promise<void> {
  if (!masterTemplateRoot) return;
  const target = masterTemplateRoot;
  masterTemplateRoot = null;
  await removeInternalCachePath(target).catch(() => undefined);
}
