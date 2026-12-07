export type Version = {
  readonly major: bigint;
  readonly minor: bigint;
  readonly patch: bigint;
  readonly prerelease: string[];
};

export type PackageFile = {
  readonly relPath: string;
  readonly path: string;
  readonly value: Record<string, unknown> & { version: string };
};

export type ReleasePolicyConfig = {
  readonly defaultBranch: string;
  readonly remote: string;
  readonly tagPrefix: string;
  readonly versionFiles: string[];
  readonly lockfiles: string[];
  readonly lockfileCommand: string[] | null;
  readonly checkCommand: string[] | null;
  readonly localCheckCommand?: string[] | null;
  readonly commitMessage: string;
  readonly publishMode: "none" | "npm";
  readonly publishPackage: string | null;
  readonly publishRegistry: string;
  readonly allowPrerelease: boolean;
  readonly stableDistTag: string;
  readonly prereleaseDistTag: string;
  readonly failedTagPolicy: "immutable" | "reuse-unpublished";
  readonly reuseFailedVersion?: boolean;
  readonly releaseBranchPrefix: string;
};

export type ReleaseCliOptions = {
  allowBranch: boolean;
  dryRun: boolean;
  noPush: boolean;
  precheck: boolean;
  replaceFailedTag: boolean;
  skipLocalCheck: boolean;
  versionArg: string;
};

export const SEMVER_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?$/;

export function releaseUsage(): string {
  return `Usage:
  release <patch|minor|major|x.y.z> [--dry-run] [--precheck] [--no-push] [--allow-branch]

Default model:
  Creates a temporary local release branch, writes version files, commits, tags that commit, pushes tag only.
  Pushed release tags are immutable by default. A failed publish requires a new version unless config explicitly opts into reuse-unpublished.`;
}

export function isBumpKind(value: string): value is "major" | "minor" | "patch" {
  return value === "major" || value === "minor" || value === "patch";
}

export function isVersion(value: string): boolean {
  return SEMVER_PATTERN.test(value);
}

export function parseVersion(value: string): Version {
  const match = value.match(SEMVER_PATTERN);
  if (match === null) {
    throw new Error(
      `Expected semver x.y.z or x.y.z-prerelease without build metadata. Got ${value}.`,
    );
  }
  return {
    major: BigInt(match[1]!),
    minor: BigInt(match[2]!),
    patch: BigInt(match[3]!),
    prerelease: match[4]?.split(".") ?? [],
  };
}

export function bumpVersion(version: Version, bump: "major" | "minor" | "patch"): Version {
  if (bump === "major") return { major: version.major + 1n, minor: 0n, patch: 0n, prerelease: [] };
  if (bump === "minor") {
    return { major: version.major, minor: version.minor + 1n, patch: 0n, prerelease: [] };
  }
  return { major: version.major, minor: version.minor, patch: version.patch + 1n, prerelease: [] };
}

export function compareVersions(left: string, right: string): number {
  const l = parseVersion(left);
  const r = parseVersion(right);
  for (const key of ["major", "minor", "patch"] as const) {
    if (l[key] !== r[key]) return l[key] < r[key] ? -1 : 1;
  }
  if (l.prerelease.length === 0) return r.prerelease.length === 0 ? 0 : 1;
  if (r.prerelease.length === 0) return -1;
  for (let index = 0; index < Math.max(l.prerelease.length, r.prerelease.length); index += 1) {
    const leftPart = l.prerelease[index];
    const rightPart = r.prerelease[index];
    if (leftPart === undefined) return -1;
    if (rightPart === undefined) return 1;
    if (leftPart === rightPart) continue;
    const leftNumeric = /^\d+$/.test(leftPart);
    const rightNumeric = /^\d+$/.test(rightPart);
    if (leftNumeric && rightNumeric) {
      if (leftPart.length !== rightPart.length) return leftPart.length - rightPart.length;
      return leftPart < rightPart ? -1 : 1;
    }
    if (leftNumeric) return -1;
    if (rightNumeric) return 1;
    return leftPart < rightPart ? -1 : 1;
  }
  return 0;
}

export function maxVersion(values: ReadonlyArray<string | null>): string | null {
  const versions = values.filter(
    (value): value is string => typeof value === "string" && isVersion(value),
  );
  return versions.sort(compareVersions).at(-1) ?? null;
}

export function formatVersion(version: Version): string {
  const core = `${version.major}.${version.minor}.${version.patch}`;
  return version.prerelease.length > 0 ? `${core}-${version.prerelease.join(".")}` : core;
}

export function assertAlignedVersion(packages: ReadonlyArray<PackageFile>): string {
  const [first, ...rest] = packages;
  if (!first) throw new Error("No version files configured.");
  for (const pkg of rest) {
    if (pkg.value.version !== first.value.version) {
      throw new Error(
        `Version mismatch: ${first.relPath} has ${first.value.version}, ${pkg.relPath} has ${pkg.value.version}`,
      );
    }
  }
  return first.value.version;
}

export function parseReleaseArgs(args: ReadonlyArray<string>): ReleaseCliOptions {
  const options: ReleaseCliOptions = {
    allowBranch: false,
    dryRun: false,
    noPush: false,
    precheck: false,
    replaceFailedTag: true,
    skipLocalCheck: false,
    versionArg: "",
  };
  const positional: string[] = [];
  for (const arg of args) {
    if (arg === "--allow-branch") options.allowBranch = true;
    else if (arg === "--dry-run") options.dryRun = true;
    else if (arg === "--no-push") options.noPush = true;
    else if (arg === "--precheck") options.precheck = true;
    else if (arg === "--no-replace-failed-tag") options.replaceFailedTag = false;
    else if (arg === "--skip-local-check") options.skipLocalCheck = true;
    else if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}\n\n${releaseUsage()}`);
    } else {
      positional.push(arg);
    }
  }
  if (positional.length !== 1) {
    throw new Error(`Expected exactly one version argument.\n\n${releaseUsage()}`);
  }
  options.versionArg = positional[0]!;
  return options;
}

export function chooseVersion(
  fileVersion: string,
  publishedVersions: ReadonlyArray<string>,
  tagVersions: ReadonlyArray<string>,
  options: ReleaseCliOptions,
  config: ReleasePolicyConfig,
): { next: string; base: string; reason: string; reusingFailedTag: boolean } {
  const latestPublished = maxVersion(publishedVersions);
  const latestTag = maxVersion(tagVersions);
  const latestKnown = maxVersion(
    [fileVersion, latestPublished, latestTag].filter((value): value is string => value !== null),
  );
  const reuseUnpublished =
    config.failedTagPolicy === "reuse-unpublished" || config.reuseFailedVersion === true;
  const tagIsUnpublished = latestTag !== null && !publishedVersions.includes(latestTag);

  if (
    tagIsUnpublished &&
    reuseUnpublished &&
    options.replaceFailedTag &&
    isBumpKind(options.versionArg)
  ) {
    return {
      next: latestTag,
      base: latestPublished ?? fileVersion,
      reason: `reuse failed release tag ${config.tagPrefix}${latestTag} because npm does not contain ${latestTag}`,
      reusingFailedTag: true,
    };
  }

  let requested: string;
  if (isBumpKind(options.versionArg)) {
    const base = latestKnown ?? fileVersion;
    const parsedBase = parseVersion(base);
    if (parsedBase.prerelease.length > 0) {
      throw new Error(
        `Cannot infer a ${options.versionArg} bump from prerelease ${base}. Provide an exact version.`,
      );
    }
    requested = formatVersion(bumpVersion(parsedBase, options.versionArg));
  } else {
    requested = formatVersion(parseVersion(options.versionArg));
  }

  const parsedRequested = parseVersion(requested);
  if (parsedRequested.prerelease.length > 0 && !config.allowPrerelease) {
    throw new Error(`Prerelease versions are disabled by release config. Got ${requested}.`);
  }
  if (publishedVersions.includes(requested)) {
    throw new Error(
      `${config.publishPackage ?? "package"}@${requested} already exists on npm. Choose a higher version.`,
    );
  }
  const releaseFloor = maxVersion([latestPublished, latestTag]);
  if (releaseFloor !== null && compareVersions(requested, releaseFloor) < 0) {
    throw new Error(
      `Requested version ${requested} must be greater than published/tagged release ${releaseFloor}.`,
    );
  }
  if (tagVersions.includes(requested)) {
    if (!reuseUnpublished || !options.replaceFailedTag) {
      throw new Error(
        `Tag already exists: ${config.tagPrefix}${requested}. Pushed tags are immutable; choose a higher version.`,
      );
    }
    return {
      next: requested,
      base: latestPublished ?? fileVersion,
      reason: `replace unpublished tag ${config.tagPrefix}${requested}`,
      reusingFailedTag: true,
    };
  }
  return {
    next: requested,
    base: latestPublished ?? fileVersion,
    reason: `new release from base ${latestPublished ?? fileVersion}`,
    reusingFailedTag: false,
  };
}
