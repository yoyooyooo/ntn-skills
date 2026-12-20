import * as fsp from "node:fs/promises";
import * as nodePath from "node:path";
import { Effect } from "effect";
import { ConflictError } from "../domain/errors.ts";
import type { MaterializedFile } from "../domain/models.ts";
import { normalizeSkillSlug } from "../domain/policy.ts";
import { isBinaryPayload } from "../notion/markdown-blocks.ts";

export const IGNORED_SKILL_DIR_NAMES = new Set([
  ".ntn-skill.json",
  ".ntn-managed-copy.json",
  ".ntn-manifest.json",
  ".ntn-vendor-tamed.json",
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
  ".env.example",
  ".env.sample",
  ".env.template",
  ".env.dist",
  ".example.env",
  ".sample.env",
  ".template.env",
  ".dist.env",
] as const;

const TRAILING_TEMPLATE_EXTS = [".example", ".sample", ".template", ".dist"] as const;

const PRIVATE_KEY_EXACT_NAMES = new Set(["id_rsa", "id_ed25519", "id_ecdsa", "id_dsa"]);
const PRIVATE_KEY_EXTENSIONS = [".pem", ".key", ".p12", ".pfx"] as const;
const CREDENTIAL_EXACT_NAMES = new Set([
  "token.json",
  "credentials.yaml",
  "credentials.yml",
  "credentials.toml",
  "credentials.ini",
  "secrets.json",
  "secrets.yaml",
  "secrets.yml",
  "secrets.toml",
  "secrets.ini",
  ".netrc",
  ".git-credentials",
  ".pypirc",
]);

const SAFE_JSON_DESCRIPTOR_SUFFIXES = [
  ".schema.json",
  "-schema.json",
  "-policy.json",
  ".policy.json",
  ".example.json",
  ".sample.json",
  ".template.json",
] as const;

const SSH_PRIVATE_KEY_NAME_RE = /^id_(?:rsa|dsa|ecdsa|ed25519)(?:_[a-z0-9._-]+)?$/;
const PEM_PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
const EMBEDDED_LIVE_TOKEN_RE =
  /\b(?:ntn_[A-Za-z0-9]{24,}|secret_[A-Za-z0-9]{28,}|gh[pousr]_[A-Za-z0-9]{28,}|github_pat_[A-Za-z0-9_]{28,}|sk-(?:proj|ant|live)-[A-Za-z0-9_-]{24,}|AKIA[0-9A-Z]{16})\b/;
const PLACEHOLDER_TOKEN_RE = /(?:xxxx|000000|example|placeholder|dummy|mock|fake|sample)/i;

function detectEmbeddedSecretInBytes(bytes: Uint8Array): string | null {
  const slice = bytes.byteLength > 262_144 ? bytes.subarray(0, 262_144) : bytes;
  const text = new TextDecoder("utf-8", { fatal: false }).decode(slice);
  if (PEM_PRIVATE_KEY_RE.test(text)) {
    return "embedded private key";
  }
  const tokenMatch = text.match(EMBEDDED_LIVE_TOKEN_RE);
  if (tokenMatch && !PLACEHOLDER_TOKEN_RE.test(tokenMatch[0])) {
    return "embedded live credential or API token";
  }
  return null;
}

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
  const normalized = relPath.split("\\").join("/").replace(/^\/+/, "");
  const lowerPath = normalized.toLowerCase();
  const base = nodePath.posix.basename(lowerPath);

  if (bytes) {
    const embeddedReason = detectEmbeddedSecretInBytes(bytes);
    if (embeddedReason) {
      return embeddedReason;
    }
  }

  if (lowerPath === ".aws/credentials" || lowerPath.endsWith("/.aws/credentials")) {
    return "credential or secret file";
  }

  const isAllowedEnvTemplate =
    ENV_TEMPLATE_ALLOWLIST.has(base) ||
    ENV_TEMPLATE_SUFFIXES.some((suf) => base.endsWith(suf)) ||
    (base.includes(".env.") && TRAILING_TEMPLATE_EXTS.some((ext) => base.endsWith(ext)));
  if (
    base === ".env" ||
    base === ".envrc" ||
    (base.startsWith(".env.") && !isAllowedEnvTemplate) ||
    (base.endsWith(".env") && !isAllowedEnvTemplate) ||
    (base.includes(".env.") && !isAllowedEnvTemplate)
  ) {
    return "environment secrets file";
  }

  if (
    !base.endsWith(".pub") &&
    (PRIVATE_KEY_EXACT_NAMES.has(base) || SSH_PRIVATE_KEY_NAME_RE.test(base))
  ) {
    return "private key or certificate";
  }

  if (PRIVATE_KEY_EXTENSIONS.some((ext) => base.endsWith(ext))) {
    if (base.endsWith(".key") && bytes) {
      const hasBinaryNullOrDer =
        (bytes.byteLength >= 2 && bytes[0] === 0x30 && (bytes[1]! & 0x80) !== 0) ||
        bytes.subarray(0, Math.min(bytes.byteLength, 4096)).includes(0);
      const isBenignKeyDescriptor =
        /(?:^|\/)(?:i18n|l10n|locale|locales|lang|strings|hotkey|hotkeys|shortcut|shortcuts|keymap)[^/]*\.key$/i.test(
          lowerPath,
        );
      if (!hasBinaryNullOrDer && isBenignKeyDescriptor) {
        return null;
      }
    }
    return "private key or certificate";
  }

  const isSafeJsonDescriptor =
    base.endsWith(".json") && SAFE_JSON_DESCRIPTOR_SUFFIXES.some((suf) => base.endsWith(suf));
  if (
    (!isSafeJsonDescriptor &&
      base.endsWith(".json") &&
      (base.includes("credentials") || base.includes("secret"))) ||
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
 * 2) Fail-closed detection of high-risk secret/key/credential files and embedded secrets (never printing contents).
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
          const deferToContent = baseLower === ".npmrc" || baseLower.endsWith(".key");
          const quickReason = deferToContent ? null : classifySensitiveFile(childRel);
          if (quickReason) {
            blockedFiles.push({ path: childRel, reason: quickReason });
            continue;
          }
          const bytes = new Uint8Array(await fsp.readFile(targetReal));
          const contentReason = classifySensitiveFile(childRel, bytes);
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
        const deferToContent = baseLower === ".npmrc" || baseLower.endsWith(".key");
        const quickReason = deferToContent ? null : classifySensitiveFile(childRel);
        if (quickReason) {
          blockedFiles.push({ path: childRel, reason: quickReason });
          continue;
        }
        const [rawBytes, st] = await Promise.all([fsp.readFile(fullPath), fsp.stat(fullPath)]);
        const bytes = new Uint8Array(rawBytes);
        const contentReason = classifySensitiveFile(childRel, bytes);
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

const HARDCODED_XDG_STORE_RE =
  /(?:~|\$HOME|\$\{HOME\}|\$XDG_DATA_HOME|\$\{XDG_DATA_HOME\}|\/(?:Users|home)\/[^\s"'`/<>]+)\/(?:\.local\/share\/)?ntn-skills\/(?:by-name|by-source|store)\/(?:<[^>\s"'`)]+>|[^\s"'`<>)/])[^\s"'`<>)]*/g;

const HARDCODED_ENV_STORE_RE =
  /(?:\$NTN_SKILLS_HOME|\$\{NTN_SKILLS_HOME\})\/(?:by-name|by-source|store)\/(?:<[^>\s"'`)]+>|[^\s"'`<>)/])[^\s"'`<>)]*/g;

const INJECTED_LEADING_REQUIRES_RE =
  /^(---\n[\s\S]*?\n---\n)(\n?Requires: [^\n]*=(?:\/|[A-Za-z]:\\)[^\n]*\n)([\s\S]*)$/;

export interface HardcodedStorePathHit {
  readonly file: string;
  readonly line: number;
  readonly match: string;
}

export function isExemptFromPortabilityPathScan(skillName: string, skillId?: string): boolean {
  if (skillId?.startsWith("_router-")) return true;
  const slug = normalizeSkillSlug(skillName) || skillName.trim().toLowerCase();
  return slug === "ntn-skills" || slug === "skill-catalog";
}

function stripInjectedRequiresHeader(rawText: string): string {
  const normalized = rawText.replace(/\r\n/g, "\n");
  const match = normalized.match(INJECTED_LEADING_REQUIRES_RE);
  if (!match) return normalized;
  const preservedNewlines = "\n".repeat((match[2]!.match(/\n/g) ?? []).length);
  return `${match[1]!}${preservedNewlines}${match[3]!}`;
}

export function detectHardcodedStorePathsInText(
  relPath: string,
  rawText: string,
): ReadonlyArray<HardcodedStorePathHit> {
  const normalizedText =
    relPath === "SKILL.md" ? stripInjectedRequiresHeader(rawText) : rawText.replace(/\r\n/g, "\n");
  const lines = normalizedText.split("\n");
  const hits: HardcodedStorePathHit[] = [];

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx]!;
    for (const re of [HARDCODED_XDG_STORE_RE, HARDCODED_ENV_STORE_RE]) {
      re.lastIndex = 0;
      for (const m of line.matchAll(re)) {
        const token = m[0]?.trim();
        if (token) {
          hits.push({
            file: relPath,
            line: idx + 1,
            match: token,
          });
        }
      }
    }
  }

  return hits;
}

export function detectHardcodedStorePathsInFileMap(args: {
  readonly skillName: string;
  readonly skillId?: string;
  readonly files: Iterable<readonly [string, Uint8Array]>;
}): ReadonlyArray<HardcodedStorePathHit> {
  if (isExemptFromPortabilityPathScan(args.skillName, args.skillId)) {
    return [];
  }
  const decoder = new TextDecoder("utf-8", { fatal: false });
  const hits: HardcodedStorePathHit[] = [];
  for (const [relPath, bytes] of args.files) {
    const base = nodePath.posix.basename(relPath);
    if (IGNORED_SKILL_DIR_NAMES.has(base) || base.startsWith(".ntn-")) {
      continue;
    }
    if (bytes.byteLength === 0 || isBinaryPayload(bytes)) {
      continue;
    }
    const slice = bytes.byteLength > 262_144 ? bytes.subarray(0, 262_144) : bytes;
    const text = decoder.decode(slice);
    hits.push(...detectHardcodedStorePathsInText(relPath, text));
  }
  return hits;
}

export async function scanDirectoryHardcodedStorePaths(args: {
  readonly dir: string;
  readonly skillName: string;
  readonly skillId?: string;
}): Promise<ReadonlyArray<HardcodedStorePathHit>> {
  if (isExemptFromPortabilityPathScan(args.skillName, args.skillId)) {
    return [];
  }
  const filePairs: Array<readonly [string, Uint8Array]> = [];
  const walk = async (absDir: string, relPrefix: string): Promise<void> => {
    const entries = await fsp.readdir(absDir, { withFileTypes: true }).catch(() => []);
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const d of entries) {
      if (IGNORED_SKILL_DIR_NAMES.has(d.name) || d.name.startsWith(".ntn-")) {
        continue;
      }
      const absPath = nodePath.join(absDir, d.name);
      const relPath = relPrefix ? `${relPrefix}/${d.name}` : d.name;
      if (d.isSymbolicLink()) continue;
      if (d.isDirectory()) {
        await walk(absPath, relPath);
        continue;
      }
      if (!d.isFile()) continue;
      const st = await fsp.stat(absPath).catch(() => null);
      if (!st || st.size === 0 || st.size > 524_288) continue;
      const bytes = await fsp.readFile(absPath).catch(() => null);
      if (bytes) {
        filePairs.push([relPath, bytes]);
      }
    }
  };
  await walk(args.dir, "");
  return detectHardcodedStorePathsInFileMap({
    skillName: args.skillName,
    ...(args.skillId ? { skillId: args.skillId } : {}),
    files: filePairs,
  });
}

export function formatHardcodedStorePathWarning(
  qualifiedName: string,
  hits: ReadonlyArray<HardcodedStorePathHit>,
): string | null {
  if (hits.length === 0) return null;
  const sample = hits
    .slice(0, 3)
    .map((h) => `${h.file}:${h.line}`)
    .join(", ");
  const more = hits.length > 3 ? ` (+${hits.length - 3} more)` : "";
  return `[hardcoded_store_path] Skill '${qualifiedName}' hardcodes internal ntn-skills store/by-name path(s) at ${sample}${more}; prefer 'ntn-skills run "${qualifiedName}" <script> -- ...', 'ntn-skills path "${qualifiedName}" <subpath>', or 'ntn-skills load "${qualifiedName}" <reference>'.`;
}

export type OwnedSkillPortabilityIssueKind =
  | "unbound_skill_dir_placeholder"
  | "bare_relative_script_invocation"
  | "encoded_binary_payload";

export interface OwnedSkillPortabilityHit {
  readonly file: string;
  readonly line: number;
  readonly kind: OwnedSkillPortabilityIssueKind;
  readonly match: string;
  readonly suggestion: string;
}

const UNBOUND_SKILL_DIR_PLACEHOLDER_RE =
  /(?<![A-Za-z0-9_$])(?:<\s*(?:skill_dir|skill-dir|SKILL_DIR)\s*>|\{\{\s*(?:skill_dir|skill-dir|SKILL_DIR)\s*\}\}|(?<!\$)\{\s*(?:skill_dir|skill-dir|SKILL_DIR)\s*\})/g;

const CODE_FENCE_TOGGLE_RE = /^\s*(?:```|~~~)/;

const RUNNER_COMMAND_PREFIX_RE =
  /(?:^|[;&|]\s*|\$\(\s*)(?:python3?|uv\s+run(?:\s+--script)?|bun(?:\s+run)?|node|npx|tsx|bash|sh|zsh|chmod\s+\+x)\s+(?:-[A-Za-z0-9-]+\s+)*(?:["'])?(?:\.\/)?([A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+)/g;

const BARE_DOT_SLASH_SCRIPT_RE =
  /(?:^|[;&|]\s*|\$\(\s*)(?:["'])?\.\/([A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*)/g;

const ENCODED_BINARY_EXT_RE = /\.(?:b85|b64|base64|base85|ascii85)$/i;
const MIN_EMBEDDED_ENCODED_PAYLOAD_CHARS = 32 * 1024;
const MAX_ENCODED_PAYLOAD_SCAN_BYTES = 1024 * 1024;
const MIN_ENCODED_DISTINCT_CHARS = 16;
const LARGE_BASE64_BLOB_RE = /[A-Za-z0-9+/=_-]{32768,}/g;
const BASE85_DENSE_LINE_RE = /^[0-9A-Za-z!#$%&()*+\-;<=>?@^_`{|}~]{60,}$/;

function countLinesUpTo(text: string, endIndex: number): number {
  let lines = 1;
  const limit = Math.min(text.length, endIndex);
  for (let i = 0; i < limit; i++) {
    if (text.charCodeAt(i) === 10) lines++;
  }
  return lines;
}

function hasEncodedSymbolDiversity(sample: string): boolean {
  const seen = new Set<number>();
  const step = Math.max(1, Math.floor(sample.length / 4096));
  for (let i = 0; i < sample.length; i += step) {
    seen.add(sample.charCodeAt(i));
    if (seen.size >= MIN_ENCODED_DISTINCT_CHARS) return true;
  }
  return false;
}

export function detectEncodedBinaryPayloadInFile(args: {
  readonly relPath: string;
  readonly rawText: string;
  readonly skillName: string;
}): ReadonlyArray<OwnedSkillPortabilityHit> {
  const normPath = args.relPath.split("\\").join("/").replace(/^\/+/, "");
  if (ENCODED_BINARY_EXT_RE.test(normPath)) {
    return [
      {
        file: normPath,
        line: 1,
        kind: "encoded_binary_payload",
        match: nodePath.posix.basename(normPath),
        suggestion: `Store binary/large assets in an owned Git Source (e.g. 'ntn-skills graduate ${args.skillName} --to-repo <repo> --push') or under '<owned-skills-repo>/assets/${args.skillName}/' via Files 'External URL + SHA256' instead of Base64/Base85 text encoding`,
      },
    ];
  }
  if (args.rawText.length < MIN_EMBEDDED_ENCODED_PAYLOAD_CHARS) {
    return [];
  }
  LARGE_BASE64_BLOB_RE.lastIndex = 0;
  for (const b64Match of args.rawText.matchAll(LARGE_BASE64_BLOB_RE)) {
    if (b64Match.index !== undefined && hasEncodedSymbolDiversity(b64Match[0])) {
      const line = countLinesUpTo(args.rawText, b64Match.index);
      const preview = `${b64Match[0].slice(0, 24)}... (${b64Match[0].length} chars)`;
      return [
        {
          file: normPath,
          line,
          kind: "encoded_binary_payload",
          match: preview,
          suggestion: `Host large compiled bundles or binary assets in an owned Git Source or '<owned-skills-repo>/assets/${args.skillName}/' with Files 'External URL + SHA256' instead of inlining >=32 KB Base64/Base85 payloads in Notion blocks`,
        },
      ];
    }
  }

  const lines = args.rawText.replace(/\r\n/g, "\n").split("\n");
  let consecutiveB85Chars = 0;
  let runSample = "";
  let runStartLine = 1;
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i]!;
    if (BASE85_DENSE_LINE_RE.test(ln)) {
      if (consecutiveB85Chars === 0) {
        runStartLine = i + 1;
        runSample = "";
      }
      consecutiveB85Chars += ln.length;
      if (runSample.length < 4096) {
        runSample += ln;
      }
      if (
        consecutiveB85Chars >= MIN_EMBEDDED_ENCODED_PAYLOAD_CHARS &&
        hasEncodedSymbolDiversity(runSample)
      ) {
        return [
          {
            file: normPath,
            line: runStartLine,
            kind: "encoded_binary_payload",
            match: `base85-block (${consecutiveB85Chars}+ chars)`,
            suggestion: `Host binary assets in an owned Git Source or '<owned-skills-repo>/assets/${args.skillName}/' with Files 'External URL + SHA256' instead of multi-line Base85 text blocks`,
          },
        ];
      }
    } else {
      consecutiveB85Chars = 0;
      runSample = "";
    }
  }
  return [];
}

function escapeRegexLiteral(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function detectOwnedSkillAuthoringPortabilityInText(args: {
  readonly relPath: string;
  readonly rawText: string;
  readonly skillName: string;
  readonly bundledScriptPaths: ReadonlySet<string>;
}): ReadonlyArray<OwnedSkillPortabilityHit> {
  const lowerRel = args.relPath.toLowerCase();
  if (!lowerRel.endsWith(".md") && !lowerRel.endsWith(".mdx")) {
    return [];
  }
  const normalizedText =
    args.relPath === "SKILL.md"
      ? stripInjectedRequiresHeader(args.rawText)
      : args.rawText.replace(/\r\n/g, "\n");
  const lines = normalizedText.split("\n");
  const hits: OwnedSkillPortabilityHit[] = [];
  let inCodeFence = false;

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx]!;
    if (CODE_FENCE_TOGGLE_RE.test(line)) {
      inCodeFence = !inCodeFence;
      continue;
    }

    UNBOUND_SKILL_DIR_PLACEHOLDER_RE.lastIndex = 0;
    for (const m of line.matchAll(UNBOUND_SKILL_DIR_PLACEHOLDER_RE)) {
      const tok = m[0]?.trim();
      if (tok) {
        hits.push({
          file: args.relPath,
          line: idx + 1,
          kind: "unbound_skill_dir_placeholder",
          match: tok,
          suggestion: `Replace '${tok}' with 'ntn-skills run ${args.skillName} <script> -- ...' or '$SKILL_DIR/<subpath>'`,
        });
      }
    }

    if (!inCodeFence || args.bundledScriptPaths.size === 0) {
      continue;
    }
    if (
      line.includes("ntn-skills run") ||
      line.includes("$SKILL_DIR") ||
      line.includes("${SKILL_DIR}") ||
      line.includes("$NTN_SKILL_DIR") ||
      line.includes("${NTN_SKILL_DIR}")
    ) {
      continue;
    }

    const seenOnLine = new Set<string>();
    RUNNER_COMMAND_PREFIX_RE.lastIndex = 0;
    for (const m of line.matchAll(RUNNER_COMMAND_PREFIX_RE)) {
      const candidate = m[1]?.replace(/^\/+/, "");
      if (candidate && args.bundledScriptPaths.has(candidate) && !seenOnLine.has(candidate)) {
        seenOnLine.add(candidate);
        hits.push({
          file: args.relPath,
          line: idx + 1,
          kind: "bare_relative_script_invocation",
          match: m[0].trim(),
          suggestion: `Prefer 'ntn-skills run ${args.skillName} ${candidate} -- ...' so callers do not need to cd into the skill directory`,
        });
      }
    }

    BARE_DOT_SLASH_SCRIPT_RE.lastIndex = 0;
    for (const m of line.matchAll(BARE_DOT_SLASH_SCRIPT_RE)) {
      const candidate = m[1]?.replace(/^\/+/, "");
      if (candidate && args.bundledScriptPaths.has(candidate) && !seenOnLine.has(candidate)) {
        seenOnLine.add(candidate);
        const exactRe = new RegExp(`\\.\\/${escapeRegexLiteral(candidate)}\\b`);
        if (exactRe.test(line)) {
          hits.push({
            file: args.relPath,
            line: idx + 1,
            kind: "bare_relative_script_invocation",
            match: m[0].trim(),
            suggestion: `Prefer 'ntn-skills run ${args.skillName} ${candidate} -- ...' so callers do not need to cd into the skill directory`,
          });
        }
      }
    }
  }

  return hits;
}

const SCRIPT_LIKE_EXT_RE = /\.(?:py|sh|bash|zsh|ts|mts|cts|js|mjs|cjs|rb|pl)$/i;

export function detectOwnedSkillAuthoringPortabilityInFileMap(args: {
  readonly skillName: string;
  readonly skillId?: string;
  readonly files: Iterable<readonly [string, Uint8Array]>;
  readonly skipEncodedBinaryPayloadScan?: boolean;
}): ReadonlyArray<OwnedSkillPortabilityHit> {
  if (isExemptFromPortabilityPathScan(args.skillName, args.skillId)) {
    return [];
  }
  const entries = Array.from(args.files);
  const bundledScriptPaths = new Set<string>();
  for (const [relPath] of entries) {
    const norm = relPath.split("\\").join("/").replace(/^\/+/, "");
    if (norm === "SKILL.md") continue;
    if (
      norm.startsWith("scripts/") ||
      norm.startsWith("bin/") ||
      norm.startsWith("src/") ||
      SCRIPT_LIKE_EXT_RE.test(norm)
    ) {
      bundledScriptPaths.add(norm);
    }
  }

  const decoder = new TextDecoder("utf-8", { fatal: false });
  const hits: OwnedSkillPortabilityHit[] = [];
  for (const [relPath, bytes] of entries) {
    const norm = relPath.split("\\").join("/").replace(/^\/+/, "");
    const base = nodePath.posix.basename(norm);
    if (IGNORED_SKILL_DIR_NAMES.has(base) || base.startsWith(".ntn-")) {
      continue;
    }
    const isMarkdown = norm.toLowerCase().endsWith(".md") || norm.toLowerCase().endsWith(".mdx");
    const checkEncoded = !args.skipEncodedBinaryPayloadScan;
    if (checkEncoded && ENCODED_BINARY_EXT_RE.test(norm)) {
      hits.push(
        ...detectEncodedBinaryPayloadInFile({
          relPath: norm,
          rawText: "",
          skillName: args.skillName,
        }),
      );
      continue;
    }
    if (!isMarkdown && (!checkEncoded || bytes.byteLength < MIN_EMBEDDED_ENCODED_PAYLOAD_CHARS)) {
      continue;
    }
    const boundedBytes =
      bytes.byteLength > MAX_ENCODED_PAYLOAD_SCAN_BYTES
        ? bytes.subarray(0, MAX_ENCODED_PAYLOAD_SCAN_BYTES)
        : bytes;
    if (boundedBytes.byteLength === 0 || isBinaryPayload(boundedBytes)) {
      continue;
    }
    const text = decoder.decode(boundedBytes);
    if (checkEncoded) {
      hits.push(
        ...detectEncodedBinaryPayloadInFile({
          relPath: norm,
          rawText: text,
          skillName: args.skillName,
        }),
      );
    }
    if (isMarkdown) {
      const mdText = text.length > 262_144 ? text.slice(0, 262_144) : text;
      hits.push(
        ...detectOwnedSkillAuthoringPortabilityInText({
          relPath: norm,
          rawText: mdText,
          skillName: args.skillName,
          bundledScriptPaths,
        }),
      );
    }
  }
  return hits;
}

export async function scanDirectoryOwnedAuthoringPortability(args: {
  readonly dir: string;
  readonly skillName: string;
  readonly skillId?: string;
  readonly skipEncodedBinaryPayloadScan?: boolean;
}): Promise<ReadonlyArray<OwnedSkillPortabilityHit>> {
  if (isExemptFromPortabilityPathScan(args.skillName, args.skillId)) {
    return [];
  }
  const filePairs: Array<readonly [string, Uint8Array]> = [];
  const walk = async (absDir: string, relPrefix: string): Promise<void> => {
    const entries = await fsp.readdir(absDir, { withFileTypes: true }).catch(() => []);
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const d of entries) {
      if (IGNORED_SKILL_DIR_NAMES.has(d.name) || d.name.startsWith(".ntn-")) {
        continue;
      }
      const absPath = nodePath.join(absDir, d.name);
      const relPath = relPrefix ? `${relPrefix}/${d.name}` : d.name;
      if (d.isSymbolicLink()) continue;
      if (d.isDirectory()) {
        await walk(absPath, relPath);
        continue;
      }
      if (!d.isFile()) continue;
      const lower = relPath.toLowerCase();
      const st = await fsp.stat(absPath).catch(() => null);
      if (!st) continue;
      const isMarkdown = lower.endsWith(".md") || lower.endsWith(".mdx");
      const checkEncoded = !args.skipEncodedBinaryPayloadScan;
      const needsContentScan =
        isMarkdown ||
        (checkEncoded &&
          (ENCODED_BINARY_EXT_RE.test(lower) || st.size >= MIN_EMBEDDED_ENCODED_PAYLOAD_CHARS));
      if (!needsContentScan) {
        filePairs.push([relPath, new Uint8Array(0)]);
        continue;
      }
      if (ENCODED_BINARY_EXT_RE.test(lower)) {
        filePairs.push([relPath, new Uint8Array(0)]);
        continue;
      }
      if (st.size === 0) {
        continue;
      }
      if (st.size > MAX_ENCODED_PAYLOAD_SCAN_BYTES) {
        const fh = await fsp.open(absPath, "r").catch(() => null);
        if (fh) {
          try {
            const buf = new Uint8Array(MAX_ENCODED_PAYLOAD_SCAN_BYTES);
            const { bytesRead } = await fh.read(buf, 0, MAX_ENCODED_PAYLOAD_SCAN_BYTES, 0);
            if (bytesRead > 0) {
              filePairs.push([relPath, buf.subarray(0, bytesRead)]);
            }
          } finally {
            await fh.close().catch(() => undefined);
          }
        }
        continue;
      }
      const bytes = await fsp.readFile(absPath).catch(() => null);
      if (bytes) {
        filePairs.push([relPath, bytes]);
      }
    }
  };
  await walk(args.dir, "");
  return detectOwnedSkillAuthoringPortabilityInFileMap({
    skillName: args.skillName,
    ...(args.skillId ? { skillId: args.skillId } : {}),
    ...(args.skipEncodedBinaryPayloadScan ? { skipEncodedBinaryPayloadScan: true } : {}),
    files: filePairs,
  });
}

export function formatOwnedSkillAuthoringPortabilityWarning(
  qualifiedName: string,
  hits: ReadonlyArray<OwnedSkillPortabilityHit>,
): string | null {
  if (hits.length === 0) return null;
  const sample = hits
    .slice(0, 3)
    .map((h) => `${h.file}:${h.line} (${h.kind}: '${h.match}')`)
    .join(", ");
  const more = hits.length > 3 ? ` (+${hits.length - 3} more)` : "";
  const hasEncoded = hits.some((h) => h.kind === "encoded_binary_payload");
  const guidance = hasEncoded
    ? `prefer 'ntn-skills run "${qualifiedName}" <script> -- ...' / '$SKILL_DIR/<subpath>', and host binary or >=32 KB encoded assets in a Git Source or '<owned-skills-repo>/assets/${qualifiedName}/' via Files 'External URL + SHA256'.`
    : `prefer 'ntn-skills run "${qualifiedName}" <script> -- ...' or '$SKILL_DIR/<subpath>'.`;
  return `[authoring_portability] Owned skill '${qualifiedName}' has authoring portability/storage issue(s) at ${sample}${more}; ${guidance}`;
}

export interface RetainedResourceStubHit {
  readonly file: string;
  readonly line: number;
  readonly sha256?: string;
}

const RETAINED_RESOURCE_STUB_HEADER_RE =
  /^This page manages an exact(?: retained|-byte) resource\./m;
const RETAINED_RESOURCE_STUB_SHA_RE = /^SHA-256:\s*([0-9a-fA-F]{64})\b/m;
const MAX_RETAINED_RESOURCE_STUB_SCAN_BYTES = 4096;

export function detectRetainedResourceStubInText(args: {
  readonly relPath: string;
  readonly rawText: string;
}): ReadonlyArray<RetainedResourceStubHit> {
  const normPath = args.relPath.split("\\").join("/").replace(/^\/+/, "");
  const lower = normPath.toLowerCase();
  if (!normPath || lower.endsWith(".md") || lower.endsWith(".mdx")) {
    return [];
  }
  const match = RETAINED_RESOURCE_STUB_HEADER_RE.exec(args.rawText);
  if (!match || match.index === undefined) {
    return [];
  }
  const line = countLinesUpTo(args.rawText, match.index);
  const shaMatch = RETAINED_RESOURCE_STUB_SHA_RE.exec(args.rawText);
  const sha256 = shaMatch?.[1]?.toLowerCase();
  return [
    {
      file: normPath,
      line,
      ...(sha256 ? { sha256 } : {}),
    },
  ];
}

export async function scanDirectoryRetainedResourceStubs(args: {
  readonly dir: string;
}): Promise<ReadonlyArray<RetainedResourceStubHit>> {
  const hits: RetainedResourceStubHit[] = [];
  const decoder = new TextDecoder("utf-8", { fatal: false });
  const walk = async (absDir: string, relPrefix: string): Promise<void> => {
    const entries = await fsp.readdir(absDir, { withFileTypes: true }).catch(() => []);
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const d of entries) {
      if (IGNORED_SKILL_DIR_NAMES.has(d.name) || d.name.startsWith(".ntn-")) {
        continue;
      }
      const absPath = nodePath.join(absDir, d.name);
      const relPath = relPrefix ? `${relPrefix}/${d.name}` : d.name;
      if (d.isSymbolicLink()) continue;
      if (d.isDirectory()) {
        await walk(absPath, relPath);
        continue;
      }
      if (!d.isFile()) continue;
      const lower = relPath.toLowerCase();
      if (lower.endsWith(".md") || lower.endsWith(".mdx")) continue;
      const st = await fsp.stat(absPath).catch(() => null);
      if (!st || st.size === 0 || st.size > MAX_RETAINED_RESOURCE_STUB_SCAN_BYTES) continue;
      const bytes = await fsp.readFile(absPath).catch(() => null);
      if (!bytes || bytes.byteLength === 0 || isBinaryPayload(bytes)) continue;
      const text = decoder.decode(bytes);
      hits.push(...detectRetainedResourceStubInText({ relPath, rawText: text }));
    }
  };
  await walk(args.dir, "");
  return hits;
}
