import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as nodePath from "node:path";
import { removeInternalCachePath } from "../src/core.public.ts";

// Enforce production write-guard and isolated zero-IPC sandbox trash across all test workers.
process.env.NTN_SKILLS_TEST_ONLY = "1";

if (!process.env.NTN_SKILLS_TRASH_DIR?.trim()) {
  const sharedTrashDir = nodePath.join(os.tmpdir(), "ntn-skills-test-trash");
  fs.mkdirSync(sharedTrashDir, { recursive: true });
  process.env.NTN_SKILLS_TRASH_DIR = sharedTrashDir;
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
  const trashBase = process.env.NTN_SKILLS_TRASH_DIR?.trim();
  if (trashBase) {
    await fsp.rmdir(trashBase).catch(() => undefined);
  }
}
