import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  type ReleasePolicyConfig,
  assertAlignedVersion,
  bumpVersion,
  chooseVersion,
  compareVersions,
  formatVersion,
  isVersion,
  maxVersion,
  parseReleaseArgs,
  parseVersion,
  releaseUsage,
} from "../src/release-policy.ts";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

const baseConfig: ReleasePolicyConfig = {
  defaultBranch: "main",
  remote: "origin",
  tagPrefix: "v",
  versionFiles: ["package.json"],
  lockfiles: ["bun.lock"],
  lockfileCommand: null,
  checkCommand: null,
  localCheckCommand: null,
  commitMessage: "chore: release {tag}",
  publishMode: "npm",
  publishPackage: "ntn-skills",
  publishRegistry: "https://registry.npmjs.org",
  allowPrerelease: true,
  stableDistTag: "latest",
  prereleaseDistTag: "next",
  failedTagPolicy: "immutable",
  releaseBranchPrefix: "release/",
};

describe("scripts/release.ts semver & immutable-tag state machine", () => {
  test("1. semver ordering, prerelease precedence, bumpVersion & aligned monorepo versions", () => {
    expect(releaseUsage()).toContain("release <patch|minor|major|x.y.z>");
    expect(isVersion("2.7.0")).toBe(true);
    expect(isVersion("v2.7.0")).toBe(false);
    expect(() => parseVersion("bad-ver")).toThrow(/Expected semver/);
    expect(() => parseReleaseArgs(["--bad-flag"])).toThrow(/Unknown option/);
    expect(() => parseReleaseArgs([])).toThrow(/Expected exactly one/);
    expect(compareVersions("2.7.0-alpha.1", "2.7.0-alpha.2")).toBe(-1);
    expect(compareVersions("2.7.0-alpha.10", "2.7.0-alpha.2")).toBe(1);
    expect(compareVersions("2.7.0-1", "2.7.0-alpha")).toBe(-1);
    expect(compareVersions("2.7.0-rc.1", "2.7.0")).toBe(-1);
    expect(compareVersions("2.7.0", "2.7.0")).toBe(0);
    expect(maxVersion(["0.3.0", "2.6.2", "2.7.0-rc.1", "2.7.0"])).toBe("2.7.0");

    expect(formatVersion(bumpVersion(parseVersion("2.7.0"), "patch"))).toBe("2.7.1");
    expect(formatVersion(bumpVersion(parseVersion("2.7.3"), "minor"))).toBe("2.8.0");
    expect(formatVersion(bumpVersion(parseVersion("2.7.3"), "major"))).toBe("3.0.0");

    expect(
      assertAlignedVersion([
        { relPath: "package.json", path: "/a", value: { version: "0.3.0" } },
        { relPath: "packages/cli/package.json", path: "/b", value: { version: "0.3.0" } },
      ]),
    ).toBe("0.3.0");
    expect(() =>
      assertAlignedVersion([
        { relPath: "package.json", path: "/a", value: { version: "0.3.0" } },
        { relPath: "packages/cli/package.json", path: "/b", value: { version: "0.3.1" } },
      ]),
    ).toThrow(/Version mismatch/);
  });

  test("2. chooseVersion enforces immutable tag monotonic floor, npm duplicate prevention & reuse-unpublished policy", () => {
    // Monotonic bump above highest git tag v2.7.0 even when workspace package.json sits at 0.3.0
    const nextPatch = chooseVersion(
      "0.3.0",
      ["2.6.2", "2.7.0"],
      ["2.6.2", "2.7.0"],
      parseReleaseArgs([
        "patch",
        "--dry-run",
        "--precheck",
        "--no-push",
        "--allow-branch",
        "--skip-local-check",
      ]),
      baseConfig,
    );
    expect(nextPatch).toEqual({
      next: "2.7.1",
      base: "2.7.0",
      reason: "new release from base 2.7.0",
      reusingFailedTag: false,
    });

    // Monotonic bump above highest git tag v2.9.1 when mainline workspace sits at 2.0.0-dev
    expect(
      chooseVersion(
        "2.0.0-dev",
        ["2.9.0", "2.9.1"],
        ["2.9.0", "2.9.1"],
        parseReleaseArgs(["patch"]),
        baseConfig,
      ),
    ).toEqual({
      next: "2.9.2",
      base: "2.9.1",
      reason: "new release from base 2.9.1",
      reusingFailedTag: false,
    });

    // Refuses backward or already-published version
    expect(() =>
      chooseVersion("0.3.0", ["2.7.0"], ["2.7.0"], parseReleaseArgs(["2.6.9"]), baseConfig),
    ).toThrow(/must be greater than/);
    expect(() =>
      chooseVersion("0.3.0", ["2.7.0"], ["2.7.0"], parseReleaseArgs(["2.7.0"]), baseConfig),
    ).toThrow(/already exists on npm/);

    // Unpublished failed tag v2.7.1: immutable policy advances to 2.7.2 on `patch` and rejects explicit `2.7.1`
    const afterFailedImmutable = chooseVersion(
      "0.3.0",
      ["2.7.0"],
      ["2.7.0", "2.7.1"],
      parseReleaseArgs(["patch"]),
      baseConfig,
    );
    expect(afterFailedImmutable.next).toBe("2.7.2");
    expect(() =>
      chooseVersion(
        "0.3.0",
        ["2.7.0"],
        ["2.7.0", "2.7.1"],
        parseReleaseArgs(["2.7.1"]),
        baseConfig,
      ),
    ).toThrow(/Pushed tags are immutable/);

    // Under reuse-unpublished policy, failed tag v2.7.1 is reused cleanly
    const reused = chooseVersion(
      "0.3.0",
      ["2.7.0"],
      ["2.7.0", "2.7.1"],
      parseReleaseArgs(["patch"]),
      { ...baseConfig, failedTagPolicy: "reuse-unpublished" },
    );
    expect(reused.next).toBe("2.7.1");
    expect(reused.reusingFailedTag).toBe(true);

    // Explicit version replace on reuse-unpublished + prerelease bump error
    const explicitReplace = chooseVersion(
      "0.3.0",
      ["2.7.0"],
      ["2.7.0", "2.7.1"],
      parseReleaseArgs(["2.7.1"]),
      { ...baseConfig, failedTagPolicy: "reuse-unpublished" },
    );
    expect(explicitReplace.reusingFailedTag).toBe(true);
    expect(() =>
      chooseVersion("2.8.0-rc.1", [], [], parseReleaseArgs(["patch"]), baseConfig),
    ).toThrow(/Cannot infer a patch bump from prerelease/);

    // Prerelease restriction when allowPrerelease=false
    expect(() =>
      chooseVersion(
        "0.3.0",
        ["2.7.0"],
        ["2.7.0"],
        parseReleaseArgs(["2.8.0-beta.1", "--no-replace-failed-tag"]),
        { ...baseConfig, allowPrerelease: false },
      ),
    ).toThrow(/Prerelease versions are disabled/);
  });

  test("3. Release & test-runner pipeline invariants: NTN_SKILLS_RELEASE_COMMIT propagation and mutableShards execution", () => {
    const releaseScript = fs.readFileSync(path.join(repoRoot, "scripts/release.ts"), "utf8");
    const publishWorkflow = fs.readFileSync(
      path.join(repoRoot, ".github/workflows/publish.yml"),
      "utf8",
    );
    const verifyGovScript = fs.readFileSync(
      path.join(repoRoot, "scripts/verify-governance.ts"),
      "utf8",
    );
    const parallelRunnerScript = fs.readFileSync(
      path.join(repoRoot, "scripts/run-tests-parallel.ts"),
      "utf8",
    );

    expect(releaseScript).toContain('NTN_SKILLS_RELEASE_COMMIT: "1"');
    expect(publishWorkflow).toMatch(
      /- name:\s*Check\s*\n\s*env:\s*\n\s*NTN_SKILLS_RELEASE_COMMIT:\s*"1"\s*\n\s*run:\s*bun run check/,
    );
    expect(verifyGovScript).toContain('process.env.NTN_SKILLS_RELEASE_COMMIT !== "1"');
    expect(parallelRunnerScript).toContain("Promise.all(\n    mutableShards.map(");
    expect(parallelRunnerScript).not.toContain("Promise.all(\n    SHARDS.map(");
  });
});
