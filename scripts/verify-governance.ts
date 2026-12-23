#!/usr/bin/env -S bun
import { spawn, spawnSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  type RepoSourceFile,
  auditCliCommandExecutableParity,
  auditPublicRepoHygiene,
  auditSourceArchitectureInvariants,
} from "./governance-rules.ts";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const updateFormalSync = process.argv.includes("--update-formal-sync");

interface FormalModelManifestEntry {
  readonly name: string;
  readonly specFile: string;
  readonly configFile: string;
  readonly viewFile: string;
  readonly invariants: ReadonlyArray<string>;
  readonly brokenConfigs: Readonly<Record<string, ReadonlyArray<string>>>;
  readonly coveredFiles: ReadonlyArray<string>;
  coveredFileDigests: Record<string, string>;
}

interface FormalManifest {
  readonly schemaVersion: 1;
  baseCommit: string;
  readonly models: ReadonlyArray<FormalModelManifestEntry>;
}

function sha256File(relPath: string): string {
  const bytes = fs.readFileSync(path.join(repoRoot, relPath));
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function runBashSyntaxCheck(
  relPath: string,
): Promise<{ relPath: string; ok: boolean; err: string }> {
  return new Promise((resolve) => {
    const child = spawn("bash", ["-n", path.join(repoRoot, relPath)], {
      cwd: repoRoot,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let err = "";
    child.stderr.on("data", (d) => {
      err += String(d);
    });
    child.on("close", (code) => {
      resolve({ relPath, ok: code === 0, err: err.trim() });
    });
  });
}

function collectShellScripts(relDir: string): string[] {
  const abs = path.join(repoRoot, relDir);
  if (!fs.existsSync(abs)) return [];
  const out: string[] = [];
  for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
    const nextRel = `${relDir}/${e.name}`;
    if (e.isDirectory()) out.push(...collectShellScripts(nextRel));
    else if (e.isFile() && e.name.endsWith(".sh")) out.push(nextRel);
  }
  return out;
}

function collectFilesByExtension(relDir: string, ext: string): RepoSourceFile[] {
  const abs = path.join(repoRoot, relDir);
  if (!fs.existsSync(abs)) return [];
  const out: RepoSourceFile[] = [];
  for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
    if (e.name === "node_modules" || e.name === "dist" || e.name === ".git") continue;
    const nextRel = `${relDir}/${e.name}`;
    if (e.isDirectory()) {
      out.push(...collectFilesByExtension(nextRel, ext));
    } else if (e.isFile() && e.name.endsWith(ext)) {
      out.push({
        relPath: nextRel,
        content: fs.readFileSync(path.join(repoRoot, nextRel), "utf8"),
      });
    }
  }
  return out;
}

const REQUIRED_SKILL_MD_MARKERS: ReadonlyArray<{
  readonly label: string;
  readonly pattern: RegExp;
}> = [
  {
    label: "zero-order H1 heading without legacy (v2) generation tag",
    pattern: /^#\s+ntn-skills\s+—\s+Control-Plane\b/m,
  },
  {
    label: "5-second maintenance decision table",
    pattern: /5-Second Maintenance Decision Table/i,
  },
  { label: "two operational red lines heading", pattern: /Two Operational Red Lines/i },
  { label: "red-line 1 (:copy & store/ read-only guard)", pattern: /:copy[\s\S]{0,120}store\// },
  {
    label: "red-line 2 (ban generic Notion MCP/page tools)",
    pattern: /notion-update-page/,
  },
  { label: "rescue push --overwrite --adopt path", pattern: /--overwrite\s+--adopt/ },
  {
    label: "cross-repo --from-repo A != B constraint",
    pattern: /--from-repo[\s\S]{0,80}!=\s*Repo\s*B/,
  },
  { label: "post-PR sync --upstream Custom Main convergence", pattern: /sync\s+--upstream/ },
  { label: "scoped <name-or-source/name> signature", pattern: /<name-or-source\/name/ },
  { label: ":copy:writable opt-in documentation", pattern: /:copy:writable/ },
  { label: "status --all-profiles flag", pattern: /status[^\n]*--all-profiles/ },
  { label: "work clean --force-dirty flag", pattern: /work\s+clean[^\n]*--force-dirty/ },
];

const PUBLIC_REPO_FORBIDDEN_RULES: ReadonlyArray<{
  readonly id: string;
  readonly re: RegExp;
}> = [
  { id: "org-abbrev", re: new RegExp(`\\b${["a", "g", "s"].join("")}\\b`, "i") },
  { id: "host-codename-g", re: new RegExp(["gr", "ok"].join(""), "i") },
  { id: "host-codename-o", re: new RegExp(["open", "bot"].join(""), "i") },
  { id: "host-codename-r", re: new RegExp(`\\b${["ra", "ft"].join("")}\\b`, "i") },
  { id: "host-machine-i", re: new RegExp(["im", "ile"].join(""), "i") },
  { id: "host-machine-d", re: new RegExp(["dev", "space"].join(""), "i") },
  { id: "host-machine-p0", re: new RegExp(`\\b${["pr", "o0"].join("")}\\b`, "i") },
  { id: "internal-net-codename", re: new RegExp(`\\b${["fli", "nt"].join("")}\\b`, "i") },
  { id: "internal-gateway-name", re: new RegExp(["mag", "pie"].join(""), "i") },
  { id: "internal-proxy-name", re: new RegExp(`\\b${["res", "in"].join("")}\\b`, "i") },
  { id: "internal-app-name-a", re: new RegExp(`\\b${["al", "ma"].join("")}\\b`, "i") },
  { id: "private-notion-id-a", re: new RegExp(["40c5", "636c"].join(""), "i") },
  { id: "private-notion-id-b", re: new RegExp(["4295", "636c"].join(""), "i") },
  { id: "tailnet-domain", re: new RegExp(["ts", "\\.", "net"].join(""), "i") },
  { id: "personal-home-path", re: new RegExp(["/Users/", "yoyo"].join(""), "i") },
  {
    id: "personal-code-dir",
    re: new RegExp(["Documents", "code", "personal"].join("/"), "i"),
  },
];

export function verifySkillMdGovernance(
  rootSkillBytes: Uint8Array,
  bundledAssetBytes?: Uint8Array,
): string[] {
  const issues: string[] = [];
  if (
    bundledAssetBytes !== undefined &&
    Buffer.compare(Buffer.from(rootSkillBytes), Buffer.from(bundledAssetBytes)) !== 0
  ) {
    issues.push(
      "SSoT byte drift: skills/ntn-skills/SKILL.md !== packages/cli/assets/ntn-skills/SKILL.md",
    );
  }
  const text = Buffer.from(rootSkillBytes).toString("utf8");
  for (const marker of REQUIRED_SKILL_MD_MARKERS) {
    if (!marker.pattern.test(text)) {
      issues.push(
        `skills/ntn-skills/SKILL.md is missing required governance guardrail: ${marker.label}`,
      );
    }
  }
  return issues;
}

const RETIRED_PUBLIC_DOC_PATTERNS: ReadonlyArray<{
  readonly label: string;
  readonly pattern: RegExp;
}> = [
  { label: "legacy '</dev/null' stdin ceremony", pattern: /<\/dev\/null/ },
  {
    label: "deprecated 'load --path-only' flag",
    pattern: /\bntn-skills\s+load\b[^\n]*--path-only/,
  },
  {
    label: "deprecated 'info --path/--file' flag",
    pattern: /\bntn-skills\s+info\b[^\n]*(?:--path\b|--file\b)/,
  },
];

const REQUIRED_README_PARITY_MARKERS: ReadonlyArray<{
  readonly label: string;
  readonly pattern: RegExp;
}> = [
  { label: "self-update command", pattern: /\bntn-skills\s+self-update\b/ },
  { label: "config ignore command", pattern: /\bntn-skills\s+config\s+ignore\b/ },
  { label: "doctor --strict flag", pattern: /\bntn-skills\s+doctor\b[^\n]*--strict\b/ },
  { label: "path subcommand", pattern: /\bntn-skills\s+path\b/ },
  { label: "rm --into lineage flag", pattern: /\bntn-skills\s+rm\b[^\n]*--into\b/ },
  { label: "restricted cloud scope fence", pattern: /"scope"/ },
];

export function verifyPublicDocsHygiene(
  docs: ReadonlyArray<{ readonly relPath: string; readonly content: string }>,
): string[] {
  const issues: string[] = [];
  for (const doc of docs) {
    const lines = doc.content.split(/\r?\n/);
    if ((doc.relPath === "README.md" || doc.relPath === "README.zh-CN.md") && lines.length > 350) {
      issues.push(
        `${doc.relPath} (${lines.length} lines) exceeds the 350-line 0-order reader budget — delegate exhaustive flag permutations to skills/ntn-skills/SKILL.md`,
      );
    }
    for (const rule of RETIRED_PUBLIC_DOC_PATTERNS) {
      if (rule.pattern.test(doc.content)) {
        issues.push(`${doc.relPath} contains retired CLI pattern: ${rule.label}`);
      }
    }
    if (doc.relPath === "README.md" || doc.relPath === "README.zh-CN.md") {
      for (const req of REQUIRED_README_PARITY_MARKERS) {
        if (!req.pattern.test(doc.content)) {
          issues.push(`${doc.relPath} is missing required public CLI contract: ${req.label}`);
        }
      }
    }
  }
  return issues;
}

export function scanTextForPublicRepoViolations(sourceLabel: string, text: string): string[] {
  const violations: string[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    for (const rule of PUBLIC_REPO_FORBIDDEN_RULES) {
      const m = line.match(rule.re);
      if (m) {
        violations.push(
          `Public-repo sanitization violation [${rule.id}] at ${sourceLabel}:${i + 1} (matched '${m[0]}')`,
        );
      }
    }
  }
  return violations;
}

export async function runVerifyGovernance(opts?: {
  readonly updateFormalSync?: boolean;
  readonly quiet?: boolean;
}): Promise<string[]> {
  const doUpdateFormalSync = opts?.updateFormalSync ?? updateFormalSync;
  const quiet = Boolean(opts?.quiet);
  const t0 = performance.now();
  const errors: string[] = [];

  // 1. Formal Verification Manifest, 1-to-1 Broken Counterexample Bijection & Source-Digest Sync Check
  const manifestPath = path.join(repoRoot, "verification/manifest.json");
  if (!fs.existsSync(manifestPath)) {
    errors.push("Missing verification/manifest.json");
  } else {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as FormalManifest;
    if (doUpdateFormalSync) {
      const headRes = spawnSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" });
      if (headRes.status === 0 && headRes.stdout.trim()) {
        manifest.baseCommit = headRes.stdout.trim();
      }
      for (const m of manifest.models) {
        const nextDigests: Record<string, string> = {};
        for (const cf of m.coveredFiles) {
          nextDigests[cf] = sha256File(cf);
        }
        m.coveredFileDigests = nextDigests;
      }
      fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
      spawnSync("bunx", ["biome", "format", "--write", manifestPath], {
        cwd: repoRoot,
        stdio: "ignore",
      });
      console.log(
        `[verify-governance] Updated verification/manifest.json digests for ${manifest.models.length} TLA+ models.`,
      );
    }

    const registeredSpecs = new Set(manifest.models.map((m) => path.basename(m.specFile)));
    const registeredBrokenConfigs = new Set(
      manifest.models.flatMap((m) =>
        Object.values(m.brokenConfigs)
          .flat()
          .map((c) => path.basename(c)),
      ),
    );
    for (const f of fs.readdirSync(path.join(repoRoot, "verification"))) {
      if (f.endsWith(".tla") && !f.includes("_TTrace_") && !registeredSpecs.has(f)) {
        errors.push(
          `Unregistered TLA+ spec 'verification/${f}' — add it to verification/manifest.json`,
        );
      }
      if (f.endsWith(".cfg") && f.includes("_Broken") && !registeredBrokenConfigs.has(f)) {
        errors.push(
          `Unregistered Broken counterexample config 'verification/${f}' — bind it to an invariant in verification/manifest.json`,
        );
      }
    }

    for (const m of manifest.models) {
      for (const reqFile of [m.specFile, m.configFile, m.viewFile]) {
        if (!fs.existsSync(path.join(repoRoot, reqFile))) {
          errors.push(`[${m.name}] Missing required formal artifact: ${reqFile}`);
        }
      }
      const cfgText = fs.existsSync(path.join(repoRoot, m.configFile))
        ? fs.readFileSync(path.join(repoRoot, m.configFile), "utf8")
        : "";
      const cfgInvs = [...cfgText.matchAll(/^\s*INVARIANT\s+([A-Za-z0-9_]+)/gm)].map((x) => x[1]!);
      if (JSON.stringify(cfgInvs) !== JSON.stringify(m.invariants)) {
        errors.push(
          `[${m.name}] Invariant list mismatch between ${m.configFile} (${cfgInvs.join(",")}) and manifest.json (${m.invariants.join(",")})`,
        );
      }
      for (const inv of m.invariants) {
        const brokenList = m.brokenConfigs[inv] ?? [];
        if (brokenList.length === 0) {
          errors.push(
            `[${m.name}] Invariant '${inv}' has NO counterexample *_Broken_*.cfg in manifest.json (violates pstack 'Able to fail')`,
          );
        }
        for (const bCfg of brokenList) {
          if (!fs.existsSync(path.join(repoRoot, bCfg))) {
            errors.push(
              `[${m.name}] Missing counterexample config '${bCfg}' for invariant '${inv}'`,
            );
          }
        }
      }
      for (const cf of m.coveredFiles) {
        if (!fs.existsSync(path.join(repoRoot, cf))) {
          errors.push(`[${m.name}] Covered source file '${cf}' does not exist`);
          continue;
        }
        const actualSha = sha256File(cf);
        const recordedSha = m.coveredFileDigests?.[cf];
        if (recordedSha !== actualSha) {
          errors.push(
            `[${m.name}] Formal model code-sync drift on '${cf}': file changed since verification/manifest.json was signed off. Audit '${m.specFile}' via /maintain-formal-verification-skill, run 'bash verification/run-tlc.sh', then run 'bun scripts/verify-governance.ts --update-formal-sync'.`,
          );
        }
      }
    }
  }

  // 2. 2-Way Executable CLI Parity (main.ts <-> skills/ntn-skills/SKILL.md & packages/cli/test/*.test.ts) & SKILL.md Red-Line Guardrails
  const mainTs = fs.readFileSync(path.join(repoRoot, "packages/cli/src/main.ts"), "utf8");
  const rootSkillBytes = fs.readFileSync(path.join(repoRoot, "skills/ntn-skills/SKILL.md"));
  errors.push(...verifySkillMdGovernance(rootSkillBytes));
  const rootSkillMd = Buffer.from(rootSkillBytes).toString("utf8");
  const cliTestFiles = collectFilesByExtension("packages/cli/test", ".test.ts");
  const parity = auditCliCommandExecutableParity({ mainTs, rootSkillMd, cliTestFiles });
  errors.push(...parity.errors);
  errors.push(
    ...verifyPublicDocsHygiene(
      ["README.md", "README.zh-CN.md", "INSTALL.md"].map((relPath) => ({
        relPath,
        content: fs.readFileSync(path.join(repoRoot, relPath), "utf8"),
      })),
    ),
  );

  // 3. Native TypeScript AST Architecture, Safety, Test-Isolation & Mainline Version Invariants
  const allSrcFiles = [
    ...collectFilesByExtension("packages/core/src", ".ts"),
    ...collectFilesByExtension("packages/cli/src", ".ts"),
    ...collectFilesByExtension("packages/pi-extension/src", ".ts"),
  ];
  const corePkgRaw = fs.readFileSync(path.join(repoRoot, "packages/core/package.json"), "utf8");
  errors.push(...auditSourceArchitectureInvariants(allSrcFiles, corePkgRaw));

  const bunfigRaw = fs.readFileSync(path.join(repoRoot, "bunfig.toml"), "utf8");
  if (!bunfigRaw.includes("./packages/core/test/preload.ts")) {
    errors.push("bunfig.toml must preload './packages/core/test/preload.ts' for test isolation");
  }
  for (const runnerRel of [
    "packages/core/test/preload.ts",
    "scripts/exec-tmp.ts",
    "scripts/run-check.ts",
  ]) {
    const runnerText = fs.readFileSync(path.join(repoRoot, runnerRel), "utf8");
    if (!runnerText.includes("NTN_SKILLS_TEST_ONLY")) {
      errors.push(`${runnerRel} must enforce NTN_SKILLS_TEST_ONLY=1`);
    }
  }
  for (const harnessRel of ["scripts/run-tests-parallel.ts", "scripts/verify-coverage.ts"]) {
    const harnessText = fs.readFileSync(path.join(repoRoot, harnessRel), "utf8");
    if (
      !harnessText.includes("NTN_SKILLS_TEST_ONLY") &&
      !harnessText.includes("buildIsolatedTestProcessEnv")
    ) {
      errors.push(
        `${harnessRel} must enforce NTN_SKILLS_TEST_ONLY=1 or buildIsolatedTestProcessEnv`,
      );
    }
  }

  if (process.env.NTN_SKILLS_RELEASE_COMMIT !== "1") {
    const relCfg = JSON.parse(
      fs.readFileSync(path.join(repoRoot, ".github/release.config.json"), "utf8"),
    ) as { readonly versionFiles: ReadonlyArray<string> };
    for (const vf of relCfg.versionFiles) {
      const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, vf), "utf8")) as {
        readonly version?: string;
      };
      if (pkg.version !== "2.0.0-dev") {
        errors.push(
          `Mainline workspace version in '${vf}' must remain '2.0.0-dev' (found '${pkg.version}'; release tags bump isolated commits via scripts/release.ts)`,
        );
      }
    }
  }

  // 4. Compact Root AGENTS.md Contract & Retired Local Verification Skill Residual Guard
  const agentsMd = fs.readFileSync(path.join(repoRoot, "AGENTS.md"), "utf8");
  const agentsBytes = Buffer.byteLength(agentsMd, "utf8");
  if (agentsBytes < 800 || agentsBytes > 2048) {
    errors.push(
      `AGENTS.md (${agentsBytes} bytes) must stay within the 800–2048 B context budget — mechanize rules in scripts/governance-rules.ts instead of expanding prose`,
    );
  }
  if (!agentsMd.includes("bun run check") || !agentsMd.includes("verification/manifest.json")) {
    errors.push(
      "AGENTS.md must reference root 'bun run check' quality gate and 'verification/manifest.json' formal sync rule",
    );
  }
  for (const retiredRel of [".pi/skills", ".cursor/skills"]) {
    const retiredAbs = path.join(repoRoot, retiredRel);
    if (fs.existsSync(retiredAbs)) {
      const entries = fs.readdirSync(retiredAbs).filter((name) => name !== ".DS_Store");
      if (entries.length > 0) {
        errors.push(
          `Unexpected legacy host skill directory '${retiredRel}' (${entries.join(", ")}) — keep published guide SSoT under skills/ntn-skills/SKILL.md and companion verification playbooks solely under .agents/skills/`,
        );
      }
    }
  }
  for (const companionSkill of [
    "verify-ntn-skills",
    "verify-ntn-skills-formal",
    "verify-ntn-skills-release-ops",
  ]) {
    const companionMd = `.agents/skills/${companionSkill}/SKILL.md`;
    if (!fs.existsSync(path.join(repoRoot, companionMd))) {
      errors.push(`Missing companion verification playbook '${companionMd}'`);
    }
  }
  if (fs.existsSync(path.join(repoRoot, ".agents/skills/verify-ntn-skills/scripts"))) {
    errors.push(
      "Duplicate sandbox scripts under '.agents/skills/verify-ntn-skills/scripts' — keep single SSoT in 'scripts/sandbox/'",
    );
  }

  // 5. Concurrent `bash -n` across all repository & skill helper shell scripts
  const shellScripts = [
    ...collectShellScripts("scripts"),
    ...collectShellScripts("verification"),
    ...collectShellScripts("skills"),
    ...collectShellScripts(".agents"),
  ];
  const shResults = await Promise.all(shellScripts.map(runBashSyntaxCheck));
  for (const r of shResults) {
    if (!r.ok) {
      errors.push(`Shell syntax error in ${r.relPath}: ${r.err}`);
    }
  }

  // 6. Public-Repository Sanitization & Untracked Build-Artifact Guard across tracked + untracked non-ignored files & main..HEAD commit history
  const lsRes = spawnSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], {
    cwd: repoRoot,
  });
  if (lsRes.status === 0 && lsRes.stdout) {
    const relFiles = lsRes.stdout
      .toString("utf8")
      .split("\0")
      .filter((f) => f.length > 0);
    const trackedTextFiles: RepoSourceFile[] = [];
    for (const rel of relFiles) {
      if (rel.startsWith("packages/cli/assets/") || /^packages\/[^/]+\/dist\//.test(rel)) {
        errors.push(
          `Generated build artifact '${rel}' must remain gitignored and untracked (remove from git index)`,
        );
        continue;
      }
      const abs = path.join(repoRoot, rel);
      const lst = fs.lstatSync(abs, { throwIfNoEntry: false });
      if (!lst?.isFile()) continue;
      const buf = fs.readFileSync(abs);
      if (buf.includes(0)) continue;
      const text = buf.toString("utf8");
      errors.push(...scanTextForPublicRepoViolations(rel, text));
      trackedTextFiles.push({ relPath: rel, content: text });
    }
    errors.push(...auditPublicRepoHygiene(trackedTextFiles));
  }
  const githubBaseRef = process.env.GITHUB_BASE_REF?.trim();
  const baseRefCandidates = githubBaseRef
    ? [`origin/${githubBaseRef}`, githubBaseRef]
    : ["main", "origin/main"];
  let resolvedBaseRef: string | null = null;
  for (const candidate of baseRefCandidates) {
    const verifyRes = spawnSync(
      "git",
      ["rev-parse", "--verify", "--quiet", `${candidate}^{commit}`],
      {
        cwd: repoRoot,
        encoding: "utf8",
      },
    );
    if (verifyRes.status === 0 && verifyRes.stdout.trim()) {
      resolvedBaseRef = candidate;
      break;
    }
  }
  if (!resolvedBaseRef) {
    if (process.env.CI === "true") {
      errors.push(
        `Unable to resolve Git base ref (${baseRefCandidates.join(", ")}) for commit/diff sanitization scan in CI (ensure checkout uses fetch-depth: 0)`,
      );
    }
  } else {
    const historyRange = `${resolvedBaseRef}..HEAD`;
    const mergeBaseRes = spawnSync("git", ["merge-base", resolvedBaseRef, "HEAD"], {
      cwd: repoRoot,
      encoding: "utf8",
    });
    const logRes = spawnSync("git", ["log", historyRange, "--format=%H %B"], {
      cwd: repoRoot,
      encoding: "utf8",
    });
    const diffLogRes = spawnSync("git", ["log", "-p", "--unified=0", historyRange], {
      cwd: repoRoot,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    });
    if (mergeBaseRes.status !== 0 || logRes.status !== 0 || diffLogRes.status !== 0) {
      if (process.env.CI === "true") {
        const errDetail =
          (mergeBaseRes.stderr || logRes.stderr || diffLogRes.stderr || "").trim() ||
          "git history range resolution failed";
        errors.push(
          `Git history sanitization scan failed for '${historyRange}' in CI (ensure checkout uses fetch-depth: 0): ${errDetail}`,
        );
      }
    } else {
      if (logRes.stdout.trim()) {
        errors.push(...scanTextForPublicRepoViolations(`git-log(${historyRange})`, logRes.stdout));
      }
      if (diffLogRes.stdout.trim()) {
        let curCommit = "unknown";
        let curFile = "unknown";
        for (const rawLine of diffLogRes.stdout.split(/\r?\n/)) {
          if (rawLine.startsWith("commit ")) {
            curCommit = rawLine.slice(7, 19).trim();
          } else if (rawLine.startsWith("+++ b/")) {
            curFile = rawLine.slice(6).trim();
          } else if (rawLine.startsWith("+") && !rawLine.startsWith("+++")) {
            errors.push(
              ...scanTextForPublicRepoViolations(
                `git-diff-added(${curCommit}:${curFile})`,
                rawLine.slice(1),
              ),
            );
          }
        }
      }
    }
  }

  const elapsedMs = Math.round(performance.now() - t0);
  if (!quiet) {
    if (errors.length > 0) {
      console.error(
        `[verify-governance] FAILED (${elapsedMs}ms) with ${errors.length} violation(s):\n  - ${errors.join("\n  - ")}`,
      );
    } else {
      console.log(
        `[verify-governance] OK (${elapsedMs}ms): 6 TLA+ code-sync manifests, ${parity.commands.length} CLI commands verified against executable CLI tests & SKILL.md, AST architecture/desensitization gates, AGENTS.md budget & ${shellScripts.length} shell scripts verified.`,
      );
    }
  }
  return errors;
}

if (import.meta.main) {
  const errs = await runVerifyGovernance({ updateFormalSync });
  if (errs.length > 0) process.exit(1);
}
