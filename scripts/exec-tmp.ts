import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

let cachedSystemTmpExecutable: boolean | undefined;

function isSameOrSubpathLocal(candidate: string, root: string): boolean {
  const absCand = path.resolve(candidate);
  const absRoot = path.resolve(root);
  if (process.platform === "win32") {
    const lc = absCand.toLowerCase();
    const lr = absRoot.toLowerCase();
    return lc === lr || lc.startsWith(`${lr}${path.sep}`);
  }
  return absCand === absRoot || absCand.startsWith(`${absRoot}${path.sep}`);
}

export function isDirExecutable(
  dir: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  let probePath: string | null = null;
  try {
    const probeDir = fs.mkdtempSync(path.join(dir, "ntn-exec-probe-"));
    let res: ReturnType<typeof spawnSync>;
    if (platform === "win32") {
      probePath = path.join(probeDir, "probe.cmd");
      fs.writeFileSync(probePath, "@echo off\r\nexit /b 0\r\n", { mode: 0o755 });
      res = spawnSync(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", probePath], {
        stdio: "ignore",
      });
    } else {
      probePath = path.join(probeDir, "probe.sh");
      fs.writeFileSync(probePath, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      res = spawnSync(probePath, [], { stdio: "ignore" });
    }
    fs.rmSync(probeDir, { recursive: true, force: true });
    return !res.error && res.status === 0;
  } catch {
    if (probePath) {
      try {
        fs.rmSync(path.dirname(probePath), { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
    return false;
  }
}

export function resolveExecutableTmpBase(repoRoot: string, sysTmpOverride?: string): string {
  const fallback = path.join(repoRoot, ".cache", "exec-tmp");
  const realHome = captureRealHostHomeDir();
  if (sysTmpOverride !== undefined) {
    if (
      (!isSameOrSubpathLocal(sysTmpOverride, realHome) ||
        isSameOrSubpathLocal(sysTmpOverride, fallback)) &&
      isDirExecutable(sysTmpOverride)
    ) {
      return sysTmpOverride;
    }
    fs.mkdirSync(fallback, { recursive: true });
    return fallback;
  }
  const sysTmp = os.tmpdir();
  if (isSameOrSubpathLocal(sysTmp, realHome) && !isSameOrSubpathLocal(sysTmp, fallback)) {
    fs.mkdirSync(fallback, { recursive: true });
    return fallback;
  }
  if (cachedSystemTmpExecutable === undefined) {
    cachedSystemTmpExecutable = isDirExecutable(sysTmp);
  }
  if (cachedSystemTmpExecutable) {
    return sysTmp;
  }
  fs.mkdirSync(fallback, { recursive: true });
  return fallback;
}

export function makeIsolatedExecTmpRoot(
  repoRoot: string,
  prefix: string,
  sysTmpOverride?: string,
): string {
  return fs.mkdtempSync(path.join(resolveExecutableTmpBase(repoRoot, sysTmpOverride), prefix));
}

export function captureRealHostHomeDir(): string {
  const existing = process.env.NTN_SKILLS_REAL_HOME?.trim();
  if (existing) return path.resolve(existing);
  try {
    const pwHome = os.userInfo().homedir?.trim();
    if (pwHome) return path.resolve(pwHome);
  } catch {
    // ignore container environments without passwd entry
  }
  return path.resolve(process.env.HOME?.trim() || process.env.USERPROFILE?.trim() || os.homedir());
}

export interface IsolatedTestEnvLayout {
  readonly sandboxRoot: string;
  readonly homeDir: string;
  readonly appDataDir: string;
  readonly localAppDataDir: string;
  readonly xdgConfigHome: string;
  readonly xdgDataHome: string;
  readonly xdgStateHome: string;
  readonly xdgCacheHome: string;
  readonly trashDir: string;
  readonly tmpDir: string;
  readonly env: NodeJS.ProcessEnv;
}

export function buildIsolatedTestProcessEnv(
  baseEnv: NodeJS.ProcessEnv,
  sandboxRoot: string,
  realHome: string,
): IsolatedTestEnvLayout {
  const homeDir = path.join(sandboxRoot, "_home");
  const appDataDir = path.join(homeDir, "AppData", "Roaming");
  const localAppDataDir = path.join(homeDir, "AppData", "Local");
  const xdgConfigHome = path.join(homeDir, ".config");
  const xdgDataHome = path.join(homeDir, ".local", "share");
  const xdgStateHome = path.join(homeDir, ".local", "state");
  const xdgCacheHome = path.join(homeDir, ".cache");
  const trashDir = path.join(sandboxRoot, "_trash");
  const tmpDir = path.join(sandboxRoot, "_tmp");

  for (const d of [
    homeDir,
    appDataDir,
    localAppDataDir,
    xdgConfigHome,
    xdgDataHome,
    xdgStateHome,
    xdgCacheHome,
    trashDir,
    tmpDir,
  ]) {
    fs.mkdirSync(d, { recursive: true });
  }

  const env: NodeJS.ProcessEnv = { ...baseEnv };
  Reflect.deleteProperty(env, "NTN_SKILLS_HOME");
  Reflect.deleteProperty(env, "NTN_SKILLS_CONFIG");
  Reflect.deleteProperty(env, "NTN_SKILLS_CREDENTIALS_ENV");

  env.NTN_SKILLS_TEST_ONLY = "1";
  env.NTN_SKILLS_REAL_HOME = realHome;
  env.NTN_SKILLS_RUNNER_ISOLATED = "1";
  env.HOME = homeDir;
  env.USERPROFILE = homeDir;
  env.APPDATA = appDataDir;
  env.LOCALAPPDATA = localAppDataDir;
  env.XDG_CONFIG_HOME = xdgConfigHome;
  env.XDG_DATA_HOME = xdgDataHome;
  env.XDG_STATE_HOME = xdgStateHome;
  env.XDG_CACHE_HOME = xdgCacheHome;
  env.NTN_SKILLS_TRASH_DIR = trashDir;
  env.TMPDIR = tmpDir;
  env.TEMP = tmpDir;
  env.TMP = tmpDir;

  return {
    sandboxRoot,
    homeDir,
    appDataDir,
    localAppDataDir,
    xdgConfigHome,
    xdgDataHome,
    xdgStateHome,
    xdgCacheHome,
    trashDir,
    tmpDir,
    env,
  };
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code === "EPERM";
  }
}

const ORPHAN_TEST_TMP_RE = /^ntn-skills-test-(?:trash|proc)-(\d+)(?:-|$)/;

export function sweepDeadProcessTestDirs(repoRoot: string, tmpBaseOverride?: string): number {
  const bases = new Set<string>([resolveExecutableTmpBase(repoRoot, tmpBaseOverride)]);
  for (const cand of [os.tmpdir(), "/tmp", "/private/tmp"]) {
    try {
      if (fs.existsSync(cand)) bases.add(fs.realpathSync(cand));
    } catch {
      // ignore
    }
  }
  let swept = 0;
  for (const base of bases) {
    let entries: string[] = [];
    try {
      entries = fs.readdirSync(base);
    } catch {
      continue;
    }
    for (const name of entries) {
      const m = name.match(ORPHAN_TEST_TMP_RE);
      if (!m?.[1]) continue;
      const pid = Number.parseInt(m[1], 10);
      if (pid === process.pid || isPidAlive(pid)) continue;
      removeIsolatedExecTmpRoot(repoRoot, path.join(base, name));
      swept++;
    }
  }
  return swept;
}

function makeTreeWritableSync(target: string): void {
  try {
    const st = fs.lstatSync(target);
    if (st.isSymbolicLink()) return;
    if (st.isFile()) {
      const exec = (st.mode & 0o111) !== 0;
      fs.chmodSync(target, exec ? 0o755 : 0o644);
      return;
    }
    if (st.isDirectory()) {
      fs.chmodSync(target, 0o755);
      for (const entry of fs.readdirSync(target)) {
        makeTreeWritableSync(path.join(target, entry));
      }
    }
  } catch {
    // ignore
  }
}

export function removeIsolatedExecTmpRoot(repoRoot: string, targetDir: string): void {
  try {
    fs.rmSync(targetDir, { recursive: true, force: true });
  } catch {
    makeTreeWritableSync(targetDir);
    try {
      fs.rmSync(targetDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
  const fallbackBase = path.join(repoRoot, ".cache", "exec-tmp");
  try {
    if (fs.existsSync(fallbackBase) && fs.readdirSync(fallbackBase).length === 0) {
      fs.rmdirSync(fallbackBase);
    }
    const cacheParent = path.join(repoRoot, ".cache");
    if (fs.existsSync(cacheParent) && fs.readdirSync(cacheParent).length === 0) {
      fs.rmdirSync(cacheParent);
    }
  } catch {
    // ignore
  }
}
