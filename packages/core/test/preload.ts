import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as nodePath from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildIsolatedTestProcessEnv,
  captureRealHostHomeDir,
  removeIsolatedExecTmpRoot,
  resolveExecutableTmpBase,
  sweepDeadProcessTestDirs,
} from "../../../scripts/exec-tmp.ts";
import { removeInternalCachePath } from "../src/core.public.ts";

// Capture real host HOME before overriding any environment variables, and enforce test-only write guard.
const realHostHome = captureRealHostHomeDir();
process.env.NTN_SKILLS_REAL_HOME = realHostHome;
process.env.NTN_SKILLS_TEST_ONLY = "1";

const repoRoot = nodePath.resolve(nodePath.dirname(fileURLToPath(import.meta.url)), "../../..");
const execTmpBase = resolveExecutableTmpBase(repoRoot);
sweepDeadProcessTestDirs(repoRoot, execTmpBase);

function isInsideRealHome(candidate: string | undefined): boolean {
  const trimmed = candidate?.trim();
  if (!trimmed) return true;
  const abs = nodePath.resolve(trimmed);
  const normReal = nodePath.resolve(realHostHome);
  if (process.platform === "win32") {
    const la = abs.toLowerCase();
    const lr = normReal.toLowerCase();
    return la === lr || la.startsWith(`${lr}${nodePath.sep}`);
  }
  return abs === normReal || abs.startsWith(`${normReal}${nodePath.sep}`);
}

if (execTmpBase !== os.tmpdir()) {
  process.env.TMPDIR = execTmpBase;
  process.env.TEMP = execTmpBase;
  process.env.TMP = execTmpBase;
}

if (
  process.env.NTN_SKILLS_RUNNER_ISOLATED !== "1" ||
  isInsideRealHome(process.env.HOME) ||
  (process.platform === "win32" && isInsideRealHome(process.env.USERPROFILE)) ||
  isInsideRealHome(os.tmpdir()) ||
  !process.env.NTN_SKILLS_TRASH_DIR?.trim()
) {
  const procSandboxDir = fs.mkdtempSync(
    nodePath.join(execTmpBase, `ntn-skills-test-proc-${process.pid}-`),
  );
  const isolated = buildIsolatedTestProcessEnv(process.env, procSandboxDir, realHostHome);
  for (const key of ["NTN_SKILLS_HOME", "NTN_SKILLS_CONFIG", "NTN_SKILLS_CREDENTIALS_ENV"]) {
    Reflect.deleteProperty(process.env, key);
  }
  for (const [k, v] of Object.entries(isolated.env)) {
    if (v !== undefined) process.env[k] = v;
  }
  const cleanupProcSandbox = () => {
    removeIsolatedExecTmpRoot(repoRoot, procSandboxDir);
  };
  process.on("exit", cleanupProcSandbox);
  // `bun test` exits via Zig posix.exit() without firing Node's `process.on("exit")`,
  // so attach a detached parent-PID watcher for direct `bun test` invocations.
  if (process.platform !== "win32") {
    try {
      const reaper = spawn(
        "/bin/sh",
        [
          "-c",
          'ppid="$1"; target="$2"; while kill -0 "$ppid" 2>/dev/null; do sleep 0.1; done; chmod -R u+w "$target" 2>/dev/null || true; rm -rf "$target" 2>/dev/null || true',
          "sh",
          String(process.pid),
          procSandboxDir,
        ],
        { detached: true, stdio: "ignore" },
      );
      reaper.unref();
    } catch {
      // sweepDeadProcessTestDirs cleans up on next run if spawn fails
    }
  }
}

const initialSandboxTrashBase = process.env.NTN_SKILLS_TRASH_DIR!;

export function getSandboxTrashBucketDir(tmpRoot: string): string {
  const trashBase = process.env.NTN_SKILLS_TRASH_DIR?.trim() || initialSandboxTrashBase;
  const tmpBase = nodePath.resolve(os.tmpdir());
  const relFromTmp = nodePath.relative(tmpBase, nodePath.resolve(tmpRoot));
  const bucket =
    !relFromTmp.startsWith("..") && !nodePath.isAbsolute(relFromTmp)
      ? (relFromTmp.split(nodePath.sep)[0] ?? "_root")
      : "_ext";
  return nodePath.join(trashBase, bucket);
}

export async function cleanupSandboxTrashBucket(tmpRoot: string): Promise<void> {
  const bucketDir = getSandboxTrashBucketDir(tmpRoot);
  await removeInternalCachePath(bucketDir).catch(() => undefined);
}

let envMutexChain: Promise<unknown> = Promise.resolve();

/**
 * Serializes the handful of boundary tests that intentionally mutate process-global
 * `process.env` (`HOME`, `XDG_*`, `NTN_SKILLS_*`, `NOTION_TOKEN`) so all test files
 * can run concurrently inside a single Bun VM without environment cross-talk.
 */
export async function withProcessEnvLock<T>(fn: () => Promise<T>): Promise<T> {
  const prev = envMutexChain;
  let release!: () => void;
  envMutexChain = new Promise<void>((r) => {
    release = r;
  });
  await prev;
  try {
    return await fn();
  } finally {
    release();
  }
}
