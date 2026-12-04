import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as nodePath from "node:path";
import { fileURLToPath } from "node:url";

const binPath = fileURLToPath(new URL("../dist/bin.js", import.meta.url));

function runBin(args: ReadonlyArray<string>, envOverrides?: Record<string, string>) {
  return spawnSync(process.execPath, [binPath, ...args], {
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
    env: {
      ...process.env,
      NTN_SKILLS_TEST_ONLY: "1",
      ...envOverrides,
    },
  });
}

describe("CLI flag validation & help surface for batch new / push overwrite / dry-run", () => {
  test("1. --help advertises all v2.2.0 flags on sync, export, new, and push", () => {
    const syncHelp = runBin(["sync", "--help"]);
    expect(syncHelp.status).toBe(0);
    expect(syncHelp.stdout).toContain("--dry-run");

    const exportHelp = runBin(["export", "--help"]);
    expect(exportHelp.status).toBe(0);
    expect(exportHelp.stdout).toContain("--dry-run");

    const newHelp = runBin(["new", "--help"]);
    expect(newHelp.status).toBe(0);
    expect(newHelp.stdout).toContain("--pending");
    expect(newHelp.stdout).toContain("--exclude");
    expect(newHelp.stdout).toContain("--include-symlinks");
    expect(newHelp.stdout).toContain("--dry-run");

    const pushHelp = runBin(["push", "--help"]);
    expect(pushHelp.status).toBe(0);
    expect(pushHelp.stdout).toContain("--pending");
    expect(pushHelp.stdout).toContain("--exclude");
    expect(pushHelp.stdout).toContain("--overwrite");
    expect(pushHelp.stdout).toContain("--to");
    expect(pushHelp.stdout).toContain("--dry-run");
  });

  test("2. CLI enforces argument boundary checks with exit code 2", async () => {
    const tmp = await fsp.mkdtemp(nodePath.join(os.tmpdir(), "ntn-cli-arg-check-"));
    try {
      const env = {
        NTN_SKILLS_HOME: nodePath.join(tmp, "home"),
        NTN_SKILLS_CONFIG: nodePath.join(tmp, "config.json"),
      };

      // new without <dir> or --pending
      const r1 = runBin(["new"], env);
      expect(r1.status).toBe(2);
      expect(r1.stderr).toContain("[ConfigError]");

      // new --pending without explicit visibility
      const r2 = runBin(["new", "--pending"], env);
      expect(r2.status).toBe(2);
      expect(r2.stderr).toContain("[ConfigError]");
      expect(r2.stderr).toContain("--pending");

      // new --pending --always --name foo
      const r3 = runBin(["new", "--pending", "--always", "--name", "foo"], env);
      expect(r3.status).toBe(2);
      expect(r3.stderr).toContain("[ConfigError]");

      // push without <dir> or --pending
      const r4 = runBin(["push"], env);
      expect(r4.status).toBe(2);
      expect(r4.stderr).toContain("[ConfigError]");

      // push --overwrite combined with --pending
      const r5 = runBin(["push", "--overwrite", "--pending", tmp], env);
      expect(r5.status).toBe(2);
      expect(r5.stderr).toContain("[ConfigError]");

      // push --overwrite with multiple directories
      const r6 = runBin(["push", "--overwrite", tmp, tmp], env);
      expect(r6.status).toBe(2);
      expect(r6.stderr).toContain("[ConfigError]");

      // push plain dir without --overwrite / --to
      const r7 = runBin(["push", tmp], env);
      expect(r7.status).toBe(2);
      expect(r7.stderr).toContain("[ConfigError]");
      expect(r7.stderr).toContain("--overwrite");
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true }).catch(() => undefined);
    }
  });
});
