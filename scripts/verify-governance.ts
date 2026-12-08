#!/usr/bin/env -S bun
import { spawn, spawnSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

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

const REQUIRED_SKILL_MD_MARKERS: ReadonlyArray<{
  readonly label: string;
  readonly pattern: RegExp;
}> = [
  { label: "5-second maintenance decision table", pattern: /5\s*秒维护路径决策表/ },
  { label: "two operational red lines heading", pattern: /两条操作红线/ },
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
  bundledAssetBytes: Uint8Array,
): string[] {
  const issues: string[] = [];
  if (Buffer.compare(Buffer.from(rootSkillBytes), Buffer.from(bundledAssetBytes)) !== 0) {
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

  // 2. 3-Way Parity: CLI Subcommands (packages/cli/src/main.ts) <-> skills/ntn-skills/SKILL.md <-> verify-ntn-skills/features/*.md
  const mainTs = fs.readFileSync(path.join(repoRoot, "packages/cli/src/main.ts"), "utf8");
  const cliCommands = new Set<string>(["migrate", "graduate"]);
  for (const m of mainTs.matchAll(/Command\.make\(\s*"([a-z][a-z0-9-]*)"/g)) {
    const cmd = m[1]!;
    if (cmd !== "ntn-skills") cliCommands.add(cmd);
  }

  const rootSkillBytes = fs.readFileSync(path.join(repoRoot, "skills/ntn-skills/SKILL.md"));
  const bundledAssetBytes = fs.readFileSync(
    path.join(repoRoot, "packages/cli/assets/ntn-skills/SKILL.md"),
  );
  errors.push(...verifySkillMdGovernance(rootSkillBytes, bundledAssetBytes));
  const rootSkillMd = Buffer.from(rootSkillBytes).toString("utf8");

  const featuresDir = path.join(repoRoot, ".pi/skills/verify-ntn-skills/features");
  const allFeaturesMd = fs
    .readdirSync(featuresDir)
    .filter((f) => f.endsWith(".md"))
    .map((f) => fs.readFileSync(path.join(featuresDir, f), "utf8"))
    .join("\n");

  // Subcommands nested under `work`, `source`, `upstream`, `schedule`
  const REQUIRED_COMMAND_PHRASES: Record<string, ReadonlyArray<string>> = {
    list: ["work list", "source list"],
    info: ["info", "source info"],
    clean: ["work clean"],
    add: ["source add"],
    set: ["set", "source set"],
    sync: ["sync", "source sync"],
    check: ["upstream check"],
    apply: ["upstream apply"],
    install: ["schedule install"],
    status: ["status", "schedule status"],
    run: ["schedule run"],
    uninstall: ["schedule uninstall"],
    export: ["export", "schedule export"],
  };

  for (const cmd of [...cliCommands].sort()) {
    const phrases = REQUIRED_COMMAND_PHRASES[cmd] ?? [cmd];
    for (const needle of phrases) {
      const escaped = needle.replace(/[-/\\^$*+?.()|[\]{}]/g, "\\$&").replace(/\s+/g, "[\\s|/]+");
      const re = new RegExp(`\\b${escaped}\\b`);
      if (!re.test(rootSkillMd)) {
        errors.push(`CLI command '${needle}' is missing from skills/ntn-skills/SKILL.md`);
      }
      if (!re.test(allFeaturesMd)) {
        errors.push(
          `CLI command '${needle}' is unmapped in .pi/skills/verify-ntn-skills/features/*.md — run /maintain-verification-skill`,
        );
      }
    }
  }

  // 3. Cross-Host Verification Skill Discovery (.pi/skills/* <-> .cursor/skills/*) & Frontmatter Registration
  const EXPECTED_VERIFY_SKILLS = [
    "verify-ntn-skills",
    "verify-ntn-skills-formal",
    "verify-ntn-skills-release-ops",
  ] as const;
  for (const skName of EXPECTED_VERIFY_SKILLS) {
    const piSkillFile = path.join(repoRoot, ".pi/skills", skName, "SKILL.md");
    const cursorLink = path.join(repoRoot, ".cursor/skills", skName);
    if (!fs.existsSync(piSkillFile)) {
      errors.push(`Missing project verification skill: .pi/skills/${skName}/SKILL.md`);
      continue;
    }
    const raw = fs.readFileSync(piSkillFile, "utf8");
    if (!/^---\r?\n[\s\S]*?^name:\s*\S+[\s\S]*?^description:\s*\S+[\s\S]*?^---/m.test(raw)) {
      errors.push(
        `.pi/skills/${skName}/SKILL.md is missing valid YAML frontmatter (name & description)`,
      );
    }
    const cursorLst = fs.lstatSync(cursorLink, { throwIfNoEntry: false });
    if (!cursorLst?.isSymbolicLink() || !fs.existsSync(path.join(cursorLink, "SKILL.md"))) {
      errors.push(
        `Missing .cursor/skills/${skName} cross-host discovery symlink to .pi/skills/${skName}`,
      );
    }
  }

  // 4. AGENTS.md `/correct` Rule Enforcement Ledger Check
  const agentsMd = fs.readFileSync(path.join(repoRoot, "AGENTS.md"), "utf8");
  if (!agentsMd.includes("## Rule Enforcement Ledger")) {
    errors.push("AGENTS.md is missing '## Rule Enforcement Ledger' (pstack /correct contract)");
  } else {
    const ledgerSection = agentsMd.split("## Rule Enforcement Ledger")[1] ?? "";
    const referencedPaths = [
      ...ledgerSection.matchAll(
        /`((?:packages|verification|scripts|\.pi|\.github|ops)\/[A-Za-z0-9_./-]+)`/g,
      ),
    ].map((m) => m[1]!);
    if (referencedPaths.length < 6) {
      errors.push("AGENTS.md Rule Enforcement Ledger must reference concrete enforcing files");
    }
    for (const rp of referencedPaths) {
      if (!fs.existsSync(path.join(repoRoot, rp))) {
        errors.push(`AGENTS.md Rule Enforcement Ledger references missing file '${rp}'`);
      }
    }
  }

  // 5. Concurrent `bash -n` across all repository & skill helper shell scripts
  const shellScripts = [
    ...collectShellScripts("scripts"),
    ...collectShellScripts("verification"),
    ...collectShellScripts(".pi/skills"),
  ];
  const shResults = await Promise.all(shellScripts.map(runBashSyntaxCheck));
  for (const r of shResults) {
    if (!r.ok) {
      errors.push(`Shell syntax error in ${r.relPath}: ${r.err}`);
    }
  }

  // 6. Public-Repository Sanitization Blacklist across tracked files & main..HEAD commit messages
  const lsRes = spawnSync("git", ["ls-files", "-z"], { cwd: repoRoot });
  if (lsRes.status === 0 && lsRes.stdout) {
    const relFiles = lsRes.stdout
      .toString("utf8")
      .split("\0")
      .filter((f) => f.length > 0);
    for (const rel of relFiles) {
      const abs = path.join(repoRoot, rel);
      if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) continue;
      const buf = fs.readFileSync(abs);
      if (buf.includes(0)) continue;
      errors.push(...scanTextForPublicRepoViolations(rel, buf.toString("utf8")));
    }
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
        `[verify-governance] OK (${elapsedMs}ms): 6 TLA+ code-sync manifests, ${cliCommands.size} CLI commands 3-way aligned, SKILL.md byte-parity & red-lines, public sanitization, 3 verify skills linked, ${shellScripts.length} shell scripts & AGENTS.md ledger verified.`,
      );
    }
  }
  return errors;
}

if (import.meta.main) {
  const errs = await runVerifyGovernance({ updateFormalSync });
  if (errs.length > 0) process.exit(1);
}
