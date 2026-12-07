import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

let cachedSystemTmpExecutable: boolean | undefined;

function isDirExecutable(dir: string): boolean {
  let probePath: string | null = null;
  try {
    const probeDir = fs.mkdtempSync(path.join(dir, "ntn-exec-probe-"));
    probePath = path.join(probeDir, "probe.sh");
    fs.writeFileSync(probePath, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const res = spawnSync(probePath, [], { stdio: "ignore" });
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
  if (sysTmpOverride !== undefined) {
    if (isDirExecutable(sysTmpOverride)) {
      return sysTmpOverride;
    }
    const fallback = path.join(repoRoot, ".cache", "exec-tmp");
    fs.mkdirSync(fallback, { recursive: true });
    return fallback;
  }
  const sysTmp = os.tmpdir();
  if (cachedSystemTmpExecutable === undefined) {
    cachedSystemTmpExecutable = isDirExecutable(sysTmp);
  }
  if (cachedSystemTmpExecutable) {
    return sysTmp;
  }
  const fallback = path.join(repoRoot, ".cache", "exec-tmp");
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

function makeTreeWritableSync(target: string): void {
  try {
    const st = fs.lstatSync(target);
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
