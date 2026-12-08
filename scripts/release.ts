#!/usr/bin/env -S bun
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type ReleasePolicyConfig as Config,
  type ReleaseCliOptions as Options,
  type PackageFile,
  assertAlignedVersion,
  chooseVersion,
  isVersion,
  parseReleaseArgs,
  parseVersion,
  releaseUsage,
} from "../packages/cli/src/release-policy.ts";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, "..");
const configPath = resolve(repoRoot, ".github/release.config.json");

if (import.meta.main) {
  main();
}

function main(): void {
  let originalBranch = "";
  let tempBranch = "";
  try {
    const rawArgs = process.argv.slice(2);
    if (rawArgs.includes("--help") || rawArgs.includes("-h")) {
      console.log(releaseUsage());
      return;
    }
    const config = readConfig();
    const options = parseReleaseArgs(rawArgs);
    ensureGitBase(config, options);
    if (options.noPush) {
      execCommand("git", ["fetch", config.remote, "--tags", "--prune-tags"], false);
    } else {
      run("git", ["fetch", config.remote, "--tags", "--prune-tags"], { quiet: true });
    }

    const packages = readVersionFiles(config.versionFiles);
    const fileVersion = assertAlignedVersion(packages);
    const publishedVersions = readPublishedVersions(config);
    const tagVersions = readTagVersions(config.tagPrefix);
    const decision = chooseVersion(fileVersion, publishedVersions, tagVersions, options, config);
    const tag = `${config.tagPrefix}${decision.next}`;

    if (options.dryRun || options.precheck) {
      if (
        options.precheck &&
        !options.skipLocalCheck &&
        Array.isArray(config.localCheckCommand) &&
        config.localCheckCommand.length > 0
      ) {
        run(config.localCheckCommand[0]!, config.localCheckCommand.slice(1));
      }
      printPlan(fileVersion, decision, tag, config, options, tagVersions);
      return;
    }

    originalBranch = currentBranch();
    tempBranch = `${config.releaseBranchPrefix}${tag}-${shortSha()}-${Date.now()}`;
    run("git", ["switch", "-c", tempBranch]);

    for (const pkg of packages) {
      pkg.value.version = decision.next;
      writeJson(pkg.path, pkg.value);
    }
    run("./node_modules/.bin/biome", ["format", "--write", ...config.versionFiles]);
    if (Array.isArray(config.lockfileCommand) && config.lockfileCommand.length > 0) {
      run(config.lockfileCommand[0]!, config.lockfileCommand.slice(1));
    }
    if (
      !options.skipLocalCheck &&
      Array.isArray(config.localCheckCommand) &&
      config.localCheckCommand.length > 0
    ) {
      run(config.localCheckCommand[0]!, config.localCheckCommand.slice(1), {
        env: { NTN_SKILLS_RELEASE_COMMIT: "1" },
      });
    }

    const addPaths = unique([...config.versionFiles, ...config.lockfiles]);
    run("git", ["add", ...addPaths]);
    run("git", ["commit", "-m", formatCommitMessage(config.commitMessage, tag)]);

    replaceLocalTagIfNeeded(tag, decision.reusingFailedTag);
    run("git", ["tag", "-a", tag, "-m", tag]);

    if (!options.noPush) {
      if (decision.reusingFailedTag) {
        deleteRemoteTag(config.remote, tag);
      }
      run("git", ["push", config.remote, `refs/tags/${tag}`]);
    }

    run("git", ["switch", originalBranch], { quiet: true });
    run("git", ["branch", "-D", tempBranch], { quiet: true });
    console.log(
      options.noPush
        ? `${tag} created locally. No tag was pushed.`
        : `${tag} pushed. CI publish workflow should start.`,
    );
  } catch (error) {
    if (originalBranch.length > 0) {
      execCommand("git", ["switch", originalBranch], false);
    }
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

function readConfig(): Config {
  const parsed = JSON.parse(readFileSync(configPath, "utf8")) as Partial<Config>;
  if (!Array.isArray(parsed.versionFiles) || parsed.versionFiles.length === 0) {
    fail("release config versionFiles must be a non-empty array");
  }
  if (
    parsed.failedTagPolicy !== undefined &&
    !["immutable", "reuse-unpublished"].includes(parsed.failedTagPolicy)
  ) {
    fail("release config failedTagPolicy must be immutable or reuse-unpublished");
  }
  return {
    defaultBranch: "main",
    remote: "origin",
    tagPrefix: "v",
    lockfiles: [],
    lockfileCommand: null,
    checkCommand: null,
    localCheckCommand: null,
    commitMessage: "chore: release {tag}",
    publishMode: "npm",
    publishPackage: null,
    publishRegistry: "https://registry.npmjs.org",
    allowPrerelease: false,
    stableDistTag: "latest",
    prereleaseDistTag: "next",
    failedTagPolicy: "immutable",
    releaseBranchPrefix: "release/",
    ...parsed,
    versionFiles: parsed.versionFiles,
  };
}

function ensureGitBase(config: Config, options: Options): void {
  run("git", ["rev-parse", "--is-inside-work-tree"], { quiet: true });
  const status = run("git", ["status", "--porcelain"], { quiet: true });
  if (status.length > 0) fail("Working tree is not clean. Commit or stash changes before release.");
  const branch = currentBranch();
  if (branch.length === 0) fail("Detached HEAD. Check out a branch before release.");
  if (branch !== config.defaultBranch && !options.allowBranch) {
    fail(
      `Release must run on ${config.defaultBranch}. Current branch: ${branch}. Use --allow-branch to override.`,
    );
  }
  if (!options.noPush) {
    const remote = execCommand("git", ["remote", "get-url", config.remote], false);
    if (remote.exitCode !== 0)
      fail(`Missing git remote: ${config.remote}. Add it or run with --no-push.`);
    run("git", ["fetch", config.remote, config.defaultBranch, "--no-tags"]);
    const head = run("git", ["rev-parse", "HEAD"], { quiet: true });
    const remoteHead = run("git", ["rev-parse", `${config.remote}/${config.defaultBranch}`], {
      quiet: true,
    });
    if (head !== remoteHead) {
      fail(
        `HEAD must equal ${config.remote}/${config.defaultBranch} before creating a release commit. head=${head} remote=${remoteHead}`,
      );
    }
  }
}

function readVersionFiles(paths: string[]): PackageFile[] {
  return paths.map((relPath) => {
    const path = resolve(repoRoot, relPath);
    const value = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown> & {
      version?: unknown;
    };
    if (typeof value.version !== "string") fail(`${relPath} must contain a string version`);
    parseVersion(value.version);
    return { relPath, path, value: value as Record<string, unknown> & { version: string } };
  });
}

function readPublishedVersions(config: Config): string[] {
  if (
    config.publishMode === "npm" &&
    (config.publishPackage === null || config.publishPackage.length === 0)
  ) {
    fail("release config publishPackage is required for npm publish mode.");
  }
  if (config.publishPackage === null || config.publishPackage.length === 0) return [];
  const result = execCommand(
    "npm",
    ["view", config.publishPackage, "versions", "--json", "--registry", config.publishRegistry],
    false,
  );
  if (result.exitCode !== 0) {
    if (result.stderr.includes("E404") || result.stdout.includes("E404")) return [];
    fail(
      `Unable to read npm versions for ${config.publishPackage}.\n${result.stderr || result.stdout}`,
    );
  }
  const parsed = JSON.parse(result.stdout || "[]") as unknown;
  if (Array.isArray(parsed))
    return parsed.filter((value): value is string => typeof value === "string" && isVersion(value));
  return typeof parsed === "string" && isVersion(parsed) ? [parsed] : [];
}

function readTagVersions(prefix: string): string[] {
  const output = run("git", ["tag", "--list", `${prefix}[0-9]*.[0-9]*.[0-9]*`], { quiet: true });
  return output
    .split(/\r?\n/)
    .map((tag) => tag.trim())
    .filter(Boolean)
    .map((tag) => (tag.startsWith(prefix) ? tag.slice(prefix.length) : tag))
    .filter(isVersion);
}

function replaceLocalTagIfNeeded(tag: string, replace: boolean): void {
  const exists =
    execCommand("git", ["rev-parse", "-q", "--verify", `refs/tags/${tag}`], false).exitCode === 0;
  if (exists && replace) run("git", ["tag", "-d", tag]);
  if (exists && !replace) fail(`Local tag already exists: ${tag}`);
}

function deleteRemoteTag(remote: string, tag: string): void {
  execCommand("git", ["push", remote, `:refs/tags/${tag}`], true);
}

function printPlan(
  fileVersion: string,
  decision: { next: string; base: string; reason: string; reusingFailedTag: boolean },
  tag: string,
  config: Config,
  options: Options,
  tagVersions: string[],
): void {
  const distTag =
    parseVersion(decision.next).prerelease.length > 0
      ? config.prereleaseDistTag
      : config.stableDistTag;
  console.log(`Release ${options.precheck ? "precheck" : "dry-run"}:
  package: ${config.publishPackage ?? "unknown"}
  file version: ${fileVersion}
  next: ${decision.next}
  tag: ${tag}
  npm dist-tag: ${distTag}
  reason: ${decision.reason}
  replace failed tag: ${decision.reusingFailedTag ? "yes" : "no"}
  local branch: temporary ${config.releaseBranchPrefix}${tag}-<sha>
  pushes: ${options.noPush ? "none" : "tag only"}
  main commit: no
  known tags: ${tagVersions.length}
`);
}

function currentBranch(): string {
  return run("git", ["branch", "--show-current"], { quiet: true });
}

function shortSha(): string {
  return run("git", ["rev-parse", "--short", "HEAD"], { quiet: true });
}

function writeJson(path: string, value: Record<string, unknown>): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function run(
  command: string,
  args: string[],
  options: { quiet?: boolean; env?: Readonly<Record<string, string>> } = {},
): string {
  const result = execCommand(command, args, options.quiet !== true, options.env);
  if (result.exitCode !== 0) {
    const output = [result.stderr, result.stdout].filter(Boolean).join("\n");
    fail(
      `Command failed: ${formatCommand([command, ...args])}${output.length > 0 ? `\n${output}` : ""}`,
    );
  }
  return result.stdout.trim();
}

function execCommand(
  command: string,
  args: string[],
  logCommand: boolean,
  extraEnv?: Readonly<Record<string, string>>,
): { exitCode: number; stdout: string; stderr: string } {
  if (logCommand) console.log(`$ ${formatCommand([command, ...args])}`);
  const result = spawnSync(command, args, {
    cwd: repoRoot,
    encoding: "utf8",
    env: extraEnv ? { ...process.env, ...extraEnv } : process.env,
  });
  return { exitCode: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function formatCommitMessage(template: string, tag: string): string {
  return template.replaceAll("{tag}", tag);
}

function formatCommand(parts: string[]): string {
  return parts.map(shellQuote).join(" ");
}

function shellQuote(value: string): string {
  return /^[A-Za-z0-9_/:=.,@+-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

function unique(values: string[]): string[] {
  return [...new Set(values.filter(Boolean))];
}

function fail(message: string): never {
  throw new Error(message);
}
