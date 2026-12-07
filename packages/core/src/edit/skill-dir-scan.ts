import * as fsp from "node:fs/promises";
import * as nodePath from "node:path";
import { Effect } from "effect";
import { ConflictError } from "../domain/errors.ts";
import type { MaterializedFile } from "../domain/models.ts";

export const IGNORED_SKILL_DIR_NAMES = new Set([
  ".ntn-skill.json",
  ".ntn-managed-copy.json",
  ".ntn-manifest.json",
  ".DS_Store",
  ".git",
  "node_modules",
  ".cache",
  ".state",
  ".venv",
  "__pycache__",
]);

const ENV_TEMPLATE_ALLOWLIST = new Set([
  ".env.example",
  ".env.sample",
  ".env.template",
  ".env.dist",
  "example.env",
  "sample.env",
  "template.env",
  "dist.env",
]);

const ENV_TEMPLATE_SUFFIXES = [
  ".example.env",
  ".sample.env",
  ".template.env",
  ".dist.env",
] as const;

const PRIVATE_KEY_EXACT_NAMES = new Set(["id_rsa", "id_ed25519", "id_ecdsa"]);
const PRIVATE_KEY_EXTENSIONS = [".pem", ".key", ".p12", ".pfx"] as const;
const CREDENTIAL_EXACT_NAMES = new Set([
  "token.json",
  "secrets.yaml",
  "secrets.yml",
  ".netrc",
  ".git-credentials",
  ".pypirc",
]);

export interface BlockedSkillFile {
  readonly path: string;
  readonly reason: string;
}

export interface SkillDirectoryScanResult {
  readonly rootDir: string;
  readonly files: ReadonlyMap<string, MaterializedFile>;
  readonly blockedFiles: ReadonlyArray<BlockedSkillFile>;
  readonly fileCount: number;
  readonly totalBytes: number;
}

/**
 * Pure filename + minimal content classifier for high-risk secret/credential files.
 * Never returns or logs file contents.
 */
export function classifySensitiveFile(relPath: string, bytes?: Uint8Array): string | null {
  const normalized = relPath.replace(/\\/g, "/");
  const base = nodePath.posix.basename(normalized).toLowerCase();

  const isAllowedEnvTemplate =
    ENV_TEMPLATE_ALLOWLIST.has(base) || ENV_TEMPLATE_SUFFIXES.some((suf) => base.endsWith(suf));
  if (
    base === ".env" ||
    (base.startsWith(".env.") && !isAllowedEnvTemplate) ||
    (base.endsWith(".env") && !isAllowedEnvTemplate)
  ) {
    return "environment secrets file";
  }

  if (
    PRIVATE_KEY_EXACT_NAMES.has(base) ||
    PRIVATE_KEY_EXTENSIONS.some((ext) => base.endsWith(ext))
  ) {
    return "private key or certificate";
  }

  if (
    (base.endsWith(".json") && (base.includes("credentials") || base.includes("secret"))) ||
    CREDENTIAL_EXACT_NAMES.has(base)
  ) {
    return "credential or secret file";
  }

  if (base === ".npmrc") {
    if (!bytes) {
      return "npm credentials file";
    }
    const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    if (/_authtoken\s*=|\/\/.*:_authtoken/i.test(text)) {
      return "npm credentials file (_authToken)";
    }
  }

  return null;
}

export function formatBlockedFilesMessage(
  rootDir: string,
  blockedFiles: ReadonlyArray<BlockedSkillFile>,
): string {
  const details = blockedFiles.map((b) => `${b.path} (${b.reason})`).join(", ");
  return `Refusing to upload skill directory '${rootDir}': blocked sensitive or unsafe file(s) detected: ${details}. Remove or relocate these files before uploading.`;
}

export function assertNoBlockedSkillFiles(
  scan: SkillDirectoryScanResult,
): Effect.Effect<void, ConflictError> {
  if (scan.blockedFiles.length === 0) {
    return Effect.void;
  }
  return Effect.fail(
    new ConflictError({
      kind: "sensitive_files",
      message: formatBlockedFilesMessage(scan.rootDir, scan.blockedFiles),
      details: scan.blockedFiles.map((b) => `${b.path} (${b.reason})`),
    }),
  );
}

/**
 * Recursively scan a local skill directory for uploadable files while enforcing:
 * 1) Fail-closed detection of symlinks that escape the skill root (or are broken);
 * 2) Fail-closed detection of high-risk secret/key/credential files (never printing contents).
 */
export async function scanLocalSkillDirectory(rootDir: string): Promise<SkillDirectoryScanResult> {
  const absRoot = nodePath.resolve(rootDir);
  const realRoot = await fsp.realpath(absRoot);
  const realRootPrefix = `${realRoot}${nodePath.sep}`;
  const files = new Map<string, MaterializedFile>();
  const blockedFiles: BlockedSkillFile[] = [];
  const visitedDirs = new Set<string>([realRoot]);
  let totalBytes = 0;

  const isInsideRoot = (candidateReal: string): boolean =>
    candidateReal === realRoot || candidateReal.startsWith(realRootPrefix);

  const walk = async (curAbsDir: string, relPrefix: string): Promise<void> => {
    const entries = await fsp.readdir(curAbsDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (IGNORED_SKILL_DIR_NAMES.has(entry.name)) continue;
      const childRel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const fullPath = nodePath.join(curAbsDir, entry.name);

      if (entry.isSymbolicLink()) {
        const targetReal = await fsp.realpath(fullPath).catch(() => null);
        if (!targetReal || !isInsideRoot(targetReal)) {
          blockedFiles.push({
            path: childRel,
            reason: targetReal ? "symlink escapes skill root" : "broken symlink",
          });
          continue;
        }
        const targetStat = await fsp.stat(targetReal).catch(() => null);
        if (!targetStat) {
          blockedFiles.push({ path: childRel, reason: "broken symlink" });
          continue;
        }
        if (targetStat.isDirectory()) {
          if (visitedDirs.has(targetReal)) continue;
          visitedDirs.add(targetReal);
          await walk(fullPath, childRel);
          continue;
        }
        if (targetStat.isFile()) {
          const baseLower = entry.name.toLowerCase();
          const quickReason = baseLower === ".npmrc" ? null : classifySensitiveFile(childRel);
          if (quickReason) {
            blockedFiles.push({ path: childRel, reason: quickReason });
            continue;
          }
          const bytes = new Uint8Array(await fsp.readFile(targetReal));
          const contentReason =
            baseLower === ".npmrc" ? classifySensitiveFile(childRel, bytes) : null;
          if (contentReason) {
            blockedFiles.push({ path: childRel, reason: contentReason });
            continue;
          }
          const executable =
            (targetStat.mode & 0o111) !== 0 || childRel.toLowerCase().endsWith(".sh");
          files.set(childRel, { path: childRel, bytes, executable });
          totalBytes += bytes.byteLength;
        }
        continue;
      }

      if (entry.isDirectory()) {
        const realSub = await fsp.realpath(fullPath).catch(() => fullPath);
        if (!isInsideRoot(realSub)) {
          blockedFiles.push({ path: childRel, reason: "directory escapes skill root" });
          continue;
        }
        if (visitedDirs.has(realSub)) continue;
        visitedDirs.add(realSub);
        await walk(fullPath, childRel);
      } else if (entry.isFile()) {
        const baseLower = entry.name.toLowerCase();
        const quickReason = baseLower === ".npmrc" ? null : classifySensitiveFile(childRel);
        if (quickReason) {
          blockedFiles.push({ path: childRel, reason: quickReason });
          continue;
        }
        const [rawBytes, st] = await Promise.all([fsp.readFile(fullPath), fsp.stat(fullPath)]);
        const bytes = new Uint8Array(rawBytes);
        const contentReason =
          baseLower === ".npmrc" ? classifySensitiveFile(childRel, bytes) : null;
        if (contentReason) {
          blockedFiles.push({ path: childRel, reason: contentReason });
          continue;
        }
        const executable = (st.mode & 0o111) !== 0 || childRel.toLowerCase().endsWith(".sh");
        files.set(childRel, { path: childRel, bytes, executable });
        totalBytes += bytes.byteLength;
      }
    }
  };

  await walk(absRoot, "");
  blockedFiles.sort((a, b) => a.path.localeCompare(b.path));

  return {
    rootDir: absRoot,
    files,
    blockedFiles,
    fileCount: files.size,
    totalBytes,
  };
}
