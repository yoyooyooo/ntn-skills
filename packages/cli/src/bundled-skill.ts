import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import { createRequire } from "node:module";
import * as nodePath from "node:path";
import { fileURLToPath } from "node:url";
import {
  ConflictError,
  type ExportMode,
  type ManagedCopyMarker,
  StoreError,
  assertTestModeSafeTargetPath,
  atomicReplaceDirectorySymlink,
  inspectManagedCopyDir,
  isVerifiedCleanManagedCopy,
  moveToSystemTrash,
  parseExportDirSpec,
  removeInternalCachePath,
  resolveHomePath,
  sealDirectoryTreeReadOnly,
  unsealDirectoryTreeWritable,
} from "@ntn-skills/core";

export const BUNDLED_SKILL_NAME = "ntn-skills";
export const MAINLINE_DEV_VERSION = "2.0.0-dev";
const cliRequire = createRequire(import.meta.url);
const cliPkg = cliRequire("../package.json") as { readonly version?: string };

function readTrimmedIfExists(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, "utf8").trim();
  } catch {
    return null;
  }
}

function hasNodeModulesSegment(p: string): boolean {
  return p.split(/[\\/]+/).includes("node_modules");
}

export function resolveGitShortShaSync(repoRoot: string): string | null {
  const dotGitPath = nodePath.join(repoRoot, ".git");
  let gitDir = dotGitPath;
  let commonDir = dotGitPath;
  try {
    const st = fs.statSync(dotGitPath);
    if (st.isFile()) {
      const ptr = readTrimmedIfExists(dotGitPath);
      if (!ptr?.startsWith("gitdir:")) return null;
      gitDir = nodePath.resolve(repoRoot, ptr.slice("gitdir:".length).trim());
      const commonRel = readTrimmedIfExists(nodePath.join(gitDir, "commondir"));
      commonDir = commonRel ? nodePath.resolve(gitDir, commonRel) : gitDir;
    } else if (!st.isDirectory()) {
      return null;
    }
  } catch {
    return null;
  }

  const head = readTrimmedIfExists(nodePath.join(gitDir, "HEAD"));
  if (!head) return null;
  if (/^[0-9a-f]{40}$/i.test(head)) {
    return head.slice(0, 7).toLowerCase();
  }
  if (!head.startsWith("ref:")) return null;
  const refName = head.slice("ref:".length).trim();
  if (!refName) return null;

  const looseSha =
    readTrimmedIfExists(nodePath.join(gitDir, refName)) ??
    readTrimmedIfExists(nodePath.join(commonDir, refName));
  if (looseSha && /^[0-9a-f]{40}$/i.test(looseSha)) {
    return looseSha.slice(0, 7).toLowerCase();
  }

  const packedRefs = readTrimmedIfExists(nodePath.join(commonDir, "packed-refs"));
  if (packedRefs) {
    for (const line of packedRefs.split(/\r?\n/)) {
      if (!line || line.startsWith("#") || line.startsWith("^")) continue;
      const spaceIdx = line.indexOf(" ");
      if (spaceIdx === 40 && line.slice(41).trim() === refName) {
        const sha = line.slice(0, 40);
        if (/^[0-9a-f]{40}$/i.test(sha)) return sha.slice(0, 7).toLowerCase();
      }
    }
  }
  return null;
}

export function resolveCliDisplayVersion(options?: {
  readonly pkgVersion?: string;
  readonly selfFilePath?: string;
}): string {
  const pkgVersion = options?.pkgVersion ?? cliPkg.version ?? "2.0.0";
  if (pkgVersion !== MAINLINE_DEV_VERSION) {
    return pkgVersion;
  }
  const selfPath = options?.selfFilePath ?? fileURLToPath(import.meta.url);
  if (hasNodeModulesSegment(selfPath)) {
    return pkgVersion;
  }
  const repoRoot = nodePath.resolve(nodePath.dirname(selfPath), "../../..");
  const sha = resolveGitShortShaSync(repoRoot);
  return sha ? `${pkgVersion}+${sha}` : pkgVersion;
}

export const BUNDLED_SKILL_VERSION = resolveCliDisplayVersion();

export interface BundledSkillPayload {
  readonly name: string;
  readonly version: string;
  readonly sha256: string;
  readonly bundledPath: string;
  readonly markdown: string;
}

export interface BundledSkillInstallResult {
  readonly name: string;
  readonly status: "installed" | "up_to_date" | "managed_by_library";
  readonly linkPath: string;
  readonly targetDir: string;
  readonly sha256: string;
}

export interface BundledSkillUninstallResult {
  readonly name: string;
  readonly status: "removed" | "not_installed" | "managed_by_library";
  readonly linkPath: string;
}

function expandHome(inputPath: string): string {
  return resolveHomePath(inputPath);
}

export async function readBundledSkill(options?: {
  readonly selfFilePath?: string;
}): Promise<BundledSkillPayload> {
  const selfPath = options?.selfFilePath ?? fileURLToPath(import.meta.url);
  const selfDir = nodePath.dirname(selfPath);
  const repoRootSkillPath = nodePath.resolve(selfDir, "../../../skills/ntn-skills/SKILL.md");
  const packagedAssetPath = nodePath.resolve(selfDir, "../assets/ntn-skills/SKILL.md");
  const candidates =
    !hasNodeModulesSegment(selfPath) && !hasNodeModulesSegment(repoRootSkillPath)
      ? [repoRootSkillPath, packagedAssetPath]
      : [packagedAssetPath];
  for (const p of candidates) {
    try {
      const markdown = await fsp.readFile(p, "utf8");
      const sha256 = createHash("sha256").update(markdown, "utf8").digest("hex");
      return {
        name: BUNDLED_SKILL_NAME,
        version: BUNDLED_SKILL_VERSION,
        sha256,
        bundledPath: p,
        markdown,
      };
    } catch {
      // try next candidate
    }
  }
  throw new StoreError({
    path: packagedAssetPath,
    message: "Bundled SKILL.md asset not found in CLI package.",
  });
}

async function ensureBundledStoreDir(
  storeRoot: string,
  payload: BundledSkillPayload,
): Promise<string> {
  assertTestModeSafeTargetPath(storeRoot, "ensure-bundled-store");
  const revDir = nodePath.join(storeRoot, "_bundled", BUNDLED_SKILL_NAME, payload.sha256);
  const mdFile = nodePath.join(revDir, "SKILL.md");
  const existing = await fsp.stat(mdFile).catch(() => null);
  if (existing?.isFile()) {
    return revDir;
  }

  const parentDir = nodePath.dirname(revDir);
  await fsp.mkdir(parentDir, { recursive: true });
  const stageDir = nodePath.join(
    parentDir,
    `.tmp-bundled-${process.pid}-${randomUUID().slice(0, 8)}`,
  );
  await fsp.mkdir(stageDir, { recursive: true });
  await fsp.writeFile(nodePath.join(stageDir, "SKILL.md"), payload.markdown, {
    encoding: "utf8",
    mode: 0o444,
  });
  await fsp.writeFile(
    nodePath.join(stageDir, ".ntn-manifest.json"),
    `${JSON.stringify(
      {
        skillId: BUNDLED_SKILL_NAME,
        effectiveRev: payload.sha256,
        publishedAt: new Date().toISOString(),
        bundled: true,
      },
      null,
      2,
    )}\n`,
    { encoding: "utf8", mode: 0o444 },
  );
  try {
    await fsp.rename(stageDir, revDir);
    await fsp.chmod(revDir, 0o555);
  } catch (err) {
    await fsp.chmod(stageDir, 0o755).catch(() => undefined);
    await moveToSystemTrash(stageDir).catch(() => undefined);
    const landedOk = await fsp
      .stat(nodePath.join(revDir, "SKILL.md"))
      .then((s) => s.isFile())
      .catch(() => false);
    if (!landedOk) {
      throw err;
    }
  }
  return revDir;
}

export async function installBundledSkill(args: {
  readonly destDir?: string;
  readonly storeRoot: string;
  readonly mode?: ExportMode;
  readonly writable?: boolean;
  readonly force?: boolean;
  readonly selfFilePath?: string;
}): Promise<BundledSkillInstallResult> {
  const payload = await readBundledSkill(
    args.selfFilePath ? { selfFilePath: args.selfFilePath } : undefined,
  );
  const parsedDest = parseExportDirSpec(
    args.destDir ?? "~/.agents/skills",
    args.mode ?? "symlink",
    args.writable,
  );
  const effectiveMode = parsedDest.mode;
  const effectiveWritable = Boolean(parsedDest.writable);
  const destRoot = expandHome(parsedDest.dir);
  assertTestModeSafeTargetPath(destRoot, "install-bundled-skill");
  await fsp.mkdir(destRoot, { recursive: true });

  const realStoreRoot = await fsp
    .realpath(args.storeRoot)
    .catch(() => nodePath.resolve(args.storeRoot));
  const storePrefixes = Array.from(
    new Set([
      `${nodePath.resolve(args.storeRoot)}${nodePath.sep}`,
      `${realStoreRoot}${nodePath.sep}`,
    ]),
  );
  const isManagedStore = (p: string) => storePrefixes.some((pref) => p.startsWith(pref));

  const linkPath = nodePath.join(destRoot, BUNDLED_SKILL_NAME);
  const lst = await fsp.lstat(linkPath).catch(() => null);
  const bundledDir = await ensureBundledStoreDir(args.storeRoot, payload);
  let existingRemoved = false;

  if (lst) {
    if (lst.isSymbolicLink()) {
      const raw = await fsp.readlink(linkPath);
      const resolved = nodePath.resolve(destRoot, raw);
      const realResolved = await fsp.realpath(resolved).catch(() => resolved);
      if (!isManagedStore(resolved) && !isManagedStore(realResolved)) {
        if (!args.force) {
          throw new ConflictError({
            kind: "foreign_target",
            message: `Refusing to overwrite non-managed symlink '${linkPath}' -> '${raw}'. Pass --force to replace.`,
          });
        }
        await moveToSystemTrash(linkPath);
        existingRemoved = true;
      } else {
        const isBundled =
          resolved.includes(`${nodePath.sep}_bundled${nodePath.sep}`) ||
          realResolved.includes(`${nodePath.sep}_bundled${nodePath.sep}`);
        if (!isBundled && !args.force) {
          return {
            name: BUNDLED_SKILL_NAME,
            status: "managed_by_library",
            linkPath,
            targetDir: resolved,
            sha256: payload.sha256,
          };
        }
        if (effectiveMode === "symlink" && resolved === bundledDir) {
          return {
            name: BUNDLED_SKILL_NAME,
            status: "up_to_date",
            linkPath,
            targetDir: bundledDir,
            sha256: payload.sha256,
          };
        }
      }
    } else if (lst.isDirectory()) {
      const copyInspection = await inspectManagedCopyDir(linkPath);
      const marker = copyInspection.marker;
      if (marker && marker.skillId === BUNDLED_SKILL_NAME && marker.bundled === true) {
        if (copyInspection.dirty && !args.force) {
          throw new ConflictError({
            kind: "dirty_managed_copy",
            message: `Refusing to overwrite modified bundled copy '${linkPath}' (${copyInspection.dirtyDetails.join(", ")}). Run 'ntn-skills skill --install --dest "${destRoot}:copy" --force' to move it to Trash and reinstall.`,
            details: copyInspection.dirtyDetails,
            hints: [`ntn-skills skill --install --dest "${destRoot}:copy" --force`],
          });
        }
        if (
          !args.force &&
          !copyInspection.dirty &&
          copyInspection.version === 2 &&
          effectiveMode === "copy" &&
          marker.effectiveRev === payload.sha256 &&
          Boolean(marker.writable) === effectiveWritable
        ) {
          return {
            name: BUNDLED_SKILL_NAME,
            status: "up_to_date",
            linkPath,
            targetDir: bundledDir,
            sha256: payload.sha256,
          };
        }
        if (isVerifiedCleanManagedCopy(copyInspection)) {
          await removeInternalCachePath(linkPath);
        } else {
          await unsealDirectoryTreeWritable(linkPath);
          await moveToSystemTrash(linkPath);
        }
        existingRemoved = true;
      } else if (copyInspection.isManaged && !args.force) {
        return {
          name: BUNDLED_SKILL_NAME,
          status: "managed_by_library",
          linkPath,
          targetDir: linkPath,
          sha256: payload.sha256,
        };
      } else if (!args.force) {
        throw new ConflictError({
          kind: "foreign_target",
          message: `Refusing to overwrite non-managed entry '${linkPath}'. Pass --force to move it to Trash and install bundled skill.`,
        });
      } else {
        await unsealDirectoryTreeWritable(linkPath);
        await moveToSystemTrash(linkPath);
        existingRemoved = true;
      }
    } else if (!args.force) {
      throw new ConflictError({
        kind: "foreign_target",
        message: `Refusing to overwrite non-managed entry '${linkPath}'. Pass --force to move it to Trash and install bundled skill.`,
      });
    } else {
      await moveToSystemTrash(linkPath);
      existingRemoved = true;
    }
  }

  if (effectiveMode === "copy") {
    const stageCopy = nodePath.join(
      destRoot,
      `.ntn-copy-${BUNDLED_SKILL_NAME}-${process.pid}-${randomUUID().slice(0, 8)}`,
    );
    try {
      await fsp.mkdir(stageCopy, { recursive: true });
      await fsp.writeFile(nodePath.join(stageCopy, "SKILL.md"), payload.markdown, {
        encoding: "utf8",
        mode: effectiveWritable ? 0o644 : 0o444,
      });
      const markerPayload: ManagedCopyMarker = {
        version: 2,
        skillId: BUNDLED_SKILL_NAME,
        qualifiedName: BUNDLED_SKILL_NAME,
        effectiveRev: payload.sha256,
        bundled: true,
        ...(effectiveWritable ? { writable: true } : {}),
        files: { "SKILL.md": payload.sha256 },
      };
      await fsp.writeFile(
        nodePath.join(stageCopy, ".ntn-managed-copy.json"),
        `${JSON.stringify(markerPayload, null, 2)}\n`,
        { encoding: "utf8", mode: effectiveWritable ? 0o644 : 0o444 },
      );
      if (!existingRemoved && lst?.isSymbolicLink()) {
        await removeInternalCachePath(linkPath);
      }
      await fsp.rename(stageCopy, linkPath);
      if (!effectiveWritable) {
        await sealDirectoryTreeReadOnly(linkPath);
      }
    } catch (err) {
      await removeInternalCachePath(stageCopy).catch(() => undefined);
      throw err;
    }
    return {
      name: BUNDLED_SKILL_NAME,
      status: "installed",
      linkPath,
      targetDir: bundledDir,
      sha256: payload.sha256,
    };
  }

  await atomicReplaceDirectorySymlink(bundledDir, linkPath);

  return {
    name: BUNDLED_SKILL_NAME,
    status: "installed",
    linkPath,
    targetDir: bundledDir,
    sha256: payload.sha256,
  };
}

export async function uninstallBundledSkill(args: {
  readonly destDir?: string;
  readonly storeRoot: string;
  readonly force?: boolean;
}): Promise<BundledSkillUninstallResult> {
  const parsedDest = parseExportDirSpec(args.destDir ?? "~/.agents/skills", "symlink");
  const destRoot = expandHome(parsedDest.dir);
  assertTestModeSafeTargetPath(destRoot, "uninstall-bundled-skill");
  const linkPath = nodePath.join(destRoot, BUNDLED_SKILL_NAME);
  const lst = await fsp.lstat(linkPath).catch(() => null);
  if (!lst) {
    return { name: BUNDLED_SKILL_NAME, status: "not_installed", linkPath };
  }
  if (lst.isSymbolicLink()) {
    const raw = await fsp.readlink(linkPath);
    const resolved = nodePath.resolve(destRoot, raw);
    const realResolved = await fsp.realpath(resolved).catch(() => resolved);
    const realStoreRoot = await fsp
      .realpath(args.storeRoot)
      .catch(() => nodePath.resolve(args.storeRoot));
    const storePrefixes = [
      `${nodePath.resolve(args.storeRoot)}${nodePath.sep}`,
      `${realStoreRoot}${nodePath.sep}`,
    ];
    const inManagedStore = storePrefixes.some(
      (p) => resolved.startsWith(p) || realResolved.startsWith(p),
    );
    if (inManagedStore) {
      if (
        resolved.includes(`${nodePath.sep}_bundled${nodePath.sep}`) ||
        realResolved.includes(`${nodePath.sep}_bundled${nodePath.sep}`)
      ) {
        await moveToSystemTrash(linkPath);
        return { name: BUNDLED_SKILL_NAME, status: "removed", linkPath };
      }
      return { name: BUNDLED_SKILL_NAME, status: "managed_by_library", linkPath };
    }
  } else if (lst.isDirectory()) {
    const copyInspection = await inspectManagedCopyDir(linkPath);
    const marker = copyInspection.marker;
    if (copyInspection.isManaged) {
      if (marker && marker.skillId === BUNDLED_SKILL_NAME && marker.bundled === true) {
        if (copyInspection.dirty && !args.force) {
          throw new ConflictError({
            kind: "dirty_managed_copy",
            message: `Refusing to remove modified bundled copy '${linkPath}' (${copyInspection.dirtyDetails.join(", ")}). Pass --force to move it to Trash.`,
            details: copyInspection.dirtyDetails,
            hints: [`ntn-skills skill --uninstall --dest "${destRoot}" --force`],
          });
        }
        if (isVerifiedCleanManagedCopy(copyInspection)) {
          await removeInternalCachePath(linkPath);
        } else {
          await unsealDirectoryTreeWritable(linkPath);
          await moveToSystemTrash(linkPath);
        }
        return { name: BUNDLED_SKILL_NAME, status: "removed", linkPath };
      }
      if (!marker && copyInspection.dirty) {
        throw new ConflictError({
          kind: "dirty_managed_copy",
          message: `Refusing to remove directory '${linkPath}' with corrupted .ntn-managed-copy.json.`,
          details: copyInspection.dirtyDetails,
        });
      }
      return { name: BUNDLED_SKILL_NAME, status: "managed_by_library", linkPath };
    }
  }
  throw new ConflictError({
    kind: "foreign_target",
    message: `Refusing to remove non-bundled entry '${linkPath}'.`,
  });
}
