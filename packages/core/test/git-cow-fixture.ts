import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as nodePath from "node:path";
import { removeInternalCachePath } from "../src/core.public.ts";

let masterTemplateRoot: string | null = null;
let masterTemplateInFlight: Promise<string> | null = null;
let activeSuiteRefs = 0;

const TEST_GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
  GIT_CONFIG_NOSYSTEM: "1",
};

export function runTestGit(cwd: string, args: ReadonlyArray<string>): string {
  const r = spawnSync("git", ["-c", "gc.auto=0", ...args], {
    cwd,
    env: TEST_GIT_ENV,
    encoding: "utf8",
  });
  if (r.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${r.stderr}`);
  }
  return r.stdout.trim();
}

export function runTestGitAsync(cwd: string, args: ReadonlyArray<string>): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", ["-c", "gc.auto=0", ...args], {
      cwd,
      env: TEST_GIT_ENV,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => {
      out += d;
    });
    child.stderr.on("data", (d) => {
      err += d;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`git ${args.join(" ")} failed in ${cwd}: ${err}`));
      } else {
        resolve(out.trim());
      }
    });
  });
}

async function ensureMasterGitPairTemplateAsync(): Promise<string> {
  if (masterTemplateRoot && fs.existsSync(masterTemplateRoot)) {
    return masterTemplateRoot;
  }
  if (masterTemplateInFlight) return masterTemplateInFlight;

  masterTemplateInFlight = (async () => {
    const root = await fsp.mkdtemp(nodePath.join(os.tmpdir(), "ntn-git-master-"));
    const bareA = nodePath.join(root, "repo-a.git");
    const workA = nodePath.join(root, "work-repo-a");
    await fsp.mkdir(bareA, { recursive: true });
    await runTestGitAsync(bareA, ["init", "--bare", "-q", "-b", "main"]);
    await fsp.writeFile(
      nodePath.join(bareA, "config"),
      [
        "[core]",
        "\trepositoryformatversion = 0",
        "\tfilemode = true",
        "\tbare = true",
        "\thooksPath = hooks",
        "[gc]",
        "\tauto = 0",
        "[uploadpack]",
        "\tallowReachableSHA1InWant = true",
        "\tallowAnySHA1InWant = true",
        "",
      ].join("\n"),
      "utf8",
    );

    await fsp.mkdir(workA, { recursive: true });
    await runTestGitAsync(workA, ["init", "-q", "-b", "main"]);
    await fsp.writeFile(
      nodePath.join(workA, ".git", "config"),
      [
        "[core]",
        "\trepositoryformatversion = 0",
        "\tfilemode = true",
        "\tbare = false",
        "\tlogallrefupdates = true",
        "\thooksPath = .git/hooks",
        "[gc]",
        "\tauto = 0",
        "[user]",
        "\tname = Test",
        "\temail = test@example.com",
        '[remote "origin"]',
        `\turl = file://${bareA}`,
        "\tfetch = +refs/heads/*:refs/remotes/origin/*",
        '[branch "main"]',
        "\tremote = origin",
        "\tmerge = refs/heads/main",
        "",
      ].join("\n"),
      "utf8",
    );
    await fsp.writeFile(nodePath.join(workA, "README.md"), "# Test Repo\n", "utf8");
    await runTestGitAsync(workA, ["add", "README.md"]);
    await runTestGitAsync(workA, ["commit", "-q", "-m", "init"]);
    await runTestGitAsync(workA, ["push", "-q", "-u", "origin", "main"]);

    const bareB = nodePath.join(root, "repo-b.git");
    const workB = nodePath.join(root, "work-repo-b");
    await Promise.all([
      fsp.cp(bareA, bareB, { recursive: true }),
      fsp.cp(workA, workB, { recursive: true }),
    ]);
    const cfgB = nodePath.join(workB, ".git", "config");
    const rawB = await fsp.readFile(cfgB, "utf8");
    await fsp.writeFile(cfgB, rawB.replaceAll(`file://${bareA}`, `file://${bareB}`), "utf8");

    masterTemplateRoot = root;
    masterTemplateInFlight = null;
    return root;
  })();
  return masterTemplateInFlight;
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
  const tpl = await ensureMasterGitPairTemplateAsync();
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

export function retainMasterGitPairTemplate(): void {
  activeSuiteRefs += 1;
}

export async function cleanupMasterGitPairTemplate(): Promise<void> {
  if (activeSuiteRefs > 0) {
    activeSuiteRefs -= 1;
  }
  if (activeSuiteRefs > 0) return;
  if (!masterTemplateRoot) return;
  const target = masterTemplateRoot;
  masterTemplateRoot = null;
  await removeInternalCachePath(target).catch(() => undefined);
}
