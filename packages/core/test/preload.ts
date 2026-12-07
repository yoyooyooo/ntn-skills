import * as fs from "node:fs";
import * as os from "node:os";
import * as nodePath from "node:path";
import { fileURLToPath } from "node:url";
import { removeIsolatedExecTmpRoot, resolveExecutableTmpBase } from "../../../scripts/exec-tmp.ts";
import { removeInternalCachePath } from "../src/core.public.ts";

// Enforce production write-guard and per-process zero-IPC sandbox trash across all test workers.
process.env.NTN_SKILLS_TEST_ONLY = "1";

const repoRoot = nodePath.resolve(nodePath.dirname(fileURLToPath(import.meta.url)), "../../..");
const execTmpBase = resolveExecutableTmpBase(repoRoot);
if (execTmpBase !== os.tmpdir()) {
  process.env.TMPDIR = execTmpBase;
}

if (!process.env.NTN_SKILLS_TRASH_DIR?.trim()) {
  const procTrashDir = nodePath.join(execTmpBase, `ntn-skills-test-trash-${process.pid}`);
  fs.mkdirSync(procTrashDir, { recursive: true });
  process.env.NTN_SKILLS_TRASH_DIR = procTrashDir;
  process.on("exit", () => {
    removeIsolatedExecTmpRoot(repoRoot, procTrashDir);
  });
}

export function getSandboxTrashBucketDir(tmpRoot: string): string {
  const trashBase = process.env.NTN_SKILLS_TRASH_DIR!;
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
