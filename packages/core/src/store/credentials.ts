import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as nodePath from "node:path";
import { assertTestModeSafeTargetPath, resolveHomePath, resolveStorePaths } from "./store.ts";

export interface StoredCredentials {
  readonly notionToken?: string;
  readonly githubToken?: string;
}

export interface CredentialsInspection {
  readonly path: string;
  readonly exists: boolean;
  readonly modeOctal: string | null;
  readonly hasNotionToken: boolean;
  readonly hasGithubToken: boolean;
}

const ALLOWED_KEYS = new Set(["NOTION_TOKEN", "NOTION_API_TOKEN", "GITHUB_TOKEN", "GH_TOKEN"]);

function resolveVerifiedTmpfsCredentialsPath(configPath?: string): string | null {
  const explicitTmpfsDir = process.env.NTN_SKILLS_TMPFS_CREDENTIALS_DIR?.trim();
  if (!explicitTmpfsDir) {
    const defaultConfigPath = resolveStorePaths().configPath;
    const hasCustomConfigPath =
      Boolean(configPath?.trim()) &&
      nodePath.resolve(resolveHomePath(configPath!)) !== nodePath.resolve(defaultConfigPath);
    if (
      process.env.NTN_SKILLS_TEST_ONLY === "1" ||
      hasCustomConfigPath ||
      Boolean(process.env.NTN_SKILLS_CONFIG?.trim()) ||
      process.platform === "win32" ||
      typeof process.getuid !== "function"
    ) {
      return null;
    }
  }
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  const dir = explicitTmpfsDir
    ? resolveHomePath(explicitTmpfsDir)
    : `/dev/shm/ntn-skills-${String(uid)}`;
  const candidate = nodePath.join(dir, "credentials.env");
  try {
    const dirSt = fs.lstatSync(dir);
    if (!dirSt.isDirectory() || dirSt.isSymbolicLink()) return null;
    if (process.platform !== "win32") {
      if (uid !== null && dirSt.uid !== uid) return null;
      if ((dirSt.mode & 0o077) !== 0) return null;
    }
    const fileSt = fs.lstatSync(candidate);
    if (!fileSt.isFile() || fileSt.isSymbolicLink()) return null;
    if (process.platform !== "win32") {
      if (uid !== null && fileSt.uid !== uid) return null;
      if ((fileSt.mode & 0o077) !== 0) return null;
    }
    return candidate;
  } catch {
    return null;
  }
}

export function resolveCredentialsEnvPath(configPath?: string): string {
  const explicit = process.env.NTN_SKILLS_CREDENTIALS_ENV?.trim();
  if (explicit) return resolveHomePath(explicit);
  const tmpfsCred = resolveVerifiedTmpfsCredentialsPath(configPath);
  if (tmpfsCred) return tmpfsCred;
  const resolvedCfg = resolveStorePaths(configPath ? { configPath } : undefined).configPath;
  return nodePath.join(nodePath.dirname(resolvedCfg), "credentials.env");
}

function unquoteEnvValue(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      return JSON.parse(trimmed) as string;
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function formatEnvValue(val: string): string {
  if (/^[A-Za-z0-9_./:@+-]+$/.test(val)) return val;
  return JSON.stringify(val);
}

export function parseCredentialsEnvText(raw: string): StoredCredentials {
  const map: Record<string, string> = {};
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const body = line.startsWith("export ") ? line.slice(7).trim() : line;
    const eqIdx = body.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = body.slice(0, eqIdx).trim();
    if (!ALLOWED_KEYS.has(key)) continue;
    const val = unquoteEnvValue(body.slice(eqIdx + 1));
    if (val) map[key] = val;
  }
  const notionToken = map.NOTION_TOKEN || map.NOTION_API_TOKEN;
  const githubToken = map.GITHUB_TOKEN || map.GH_TOKEN;
  return {
    ...(notionToken ? { notionToken } : {}),
    ...(githubToken ? { githubToken } : {}),
  };
}

export async function readStoredCredentials(configPath?: string): Promise<StoredCredentials> {
  const credPath = resolveCredentialsEnvPath(configPath);
  try {
    const st = await fsp.stat(credPath);
    if (process.platform !== "win32" && (st.mode & 0o077) !== 0) {
      try {
        assertTestModeSafeTargetPath(credPath, "chmod-credentials");
        await fsp.chmod(credPath, 0o600);
      } catch {
        // ignore chmod failure on read path
      }
    }
    const text = await fsp.readFile(credPath, "utf8");
    return parseCredentialsEnvText(text);
  } catch {
    return {};
  }
}

export async function inspectCredentialsStatus(
  configPath?: string,
): Promise<CredentialsInspection> {
  const credPath = resolveCredentialsEnvPath(configPath);
  try {
    const st = await fsp.stat(credPath);
    const modeOctal = `0${(st.mode & 0o777).toString(8).padStart(3, "0")}`;
    const parsed = await readStoredCredentials(configPath);
    return {
      path: credPath,
      exists: true,
      modeOctal,
      hasNotionToken: Boolean(parsed.notionToken),
      hasGithubToken: Boolean(parsed.githubToken),
    };
  } catch {
    return {
      path: credPath,
      exists: false,
      modeOctal: null,
      hasNotionToken: false,
      hasGithubToken: false,
    };
  }
}

export async function writeStoredCredentials(args: {
  readonly notionToken?: string;
  readonly githubToken?: string;
  readonly configPath?: string;
  readonly mergeExisting?: boolean;
}): Promise<string> {
  const credPath = resolveCredentialsEnvPath(args.configPath);
  assertTestModeSafeTargetPath(credPath, "write-credentials");
  const existing = args.mergeExisting === false ? {} : await readStoredCredentials(args.configPath);
  const notionToken = args.notionToken?.trim() || existing.notionToken;
  const githubToken = args.githubToken?.trim() || existing.githubToken;

  const dir = nodePath.dirname(credPath);
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });

  const lines = [
    "# Managed by ntn-skills (permissions enforced to 0600).",
    "# Allowed keys: NOTION_TOKEN, NOTION_API_TOKEN, GITHUB_TOKEN, GH_TOKEN.",
  ];
  if (notionToken) lines.push(`NOTION_TOKEN=${formatEnvValue(notionToken)}`);
  if (githubToken) lines.push(`GITHUB_TOKEN=${formatEnvValue(githubToken)}`);
  lines.push("");

  const tmpPath = nodePath.join(
    dir,
    `.credentials.env.${process.pid}.${randomUUID().slice(0, 8)}.tmp`,
  );
  await fsp.writeFile(tmpPath, lines.join("\n"), { encoding: "utf8", mode: 0o600 });
  if (process.platform !== "win32") {
    await fsp.chmod(tmpPath, 0o600);
  }
  await fsp.rename(tmpPath, credPath);
  return credPath;
}
