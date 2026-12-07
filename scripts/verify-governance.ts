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

const t0 = performance.now();
const errors: string[] = [];

// 1. Formal Verification Manifest, 1-to-1 Broken Counterexample Bijection & Source-Digest Sync Check
const manifestPath = path.join(repoRoot, "verification/manifest.json");
if (!fs.existsSync(manifestPath)) {
  errors.push("Missing verification/manifest.json");
} else {
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as FormalManifest;
  if (updateFormalSync) {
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
          errors.push(`[${m.name}] Missing counterexample config '${bCfg}' for invariant '${inv}'`);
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

const rootSkillMd = fs.readFileSync(path.join(repoRoot, "skills/ntn-skills/SKILL.md"), "utf8");
const bundledAssetMd = fs.readFileSync(
  path.join(repoRoot, "packages/cli/assets/ntn-skills/SKILL.md"),
  "utf8",
);
if (rootSkillMd !== bundledAssetMd) {
  errors.push("SSoT drift: skills/ntn-skills/SKILL.md !== packages/cli/assets/ntn-skills/SKILL.md");
}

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

const elapsedMs = Math.round(performance.now() - t0);
if (errors.length > 0) {
  console.error(
    `[verify-governance] FAILED (${elapsedMs}ms) with ${errors.length} violation(s):\n  - ${errors.join("\n  - ")}`,
  );
  process.exit(1);
}
console.log(
  `[verify-governance] OK (${elapsedMs}ms): 6 TLA+ code-sync manifests, ${cliCommands.size} CLI commands 3-way aligned, 3 verify skills linked, ${shellScripts.length} shell scripts & AGENTS.md ledger verified.`,
);
