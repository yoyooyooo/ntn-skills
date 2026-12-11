import { describe, expect, test } from "bun:test";
import * as fsp from "node:fs/promises";
import * as nodePath from "node:path";
import { Effect } from "effect";
import {
  ConfigError,
  ConflictError,
  TEST_LIBRARY_ID,
  UpstreamPort,
  addSourceCommand,
  describeInvalidRootPrefix,
  diffWorkdirCommand,
  editOrPullSkillCommand,
  expandRootPrefixForPaths,
  infoSourceCommand,
  initLibraryCommand,
  isPathWithinRootPrefixes,
  isRepoSkillMarkdownPathAllowed,
  normalizeRootPrefixSpec,
  pushWorkdirCommand,
  selectCanonicalRepoSkills,
  setSourceMetaCommand,
  validateRootPrefixOrFail,
} from "../src/core.public.ts";
import { withCoreSandbox } from "./test-harness.ts";

const enc = (text: string) => new TextEncoder().encode(text);

function skillMd(name: string, description: string): string {
  return `---\nname: "${name}"\ndescription: "${description}"\n---\n# ${name}\n`;
}

function discover(rootPrefix: string | undefined, files: Record<string, string>) {
  const paths = Object.keys(files);
  const skillMarkdownByPath = new Map(
    paths
      .filter((p) => p === "SKILL.md" || p.endsWith("/SKILL.md"))
      .map((p) => [p, files[p]!] as const),
  );
  return selectCanonicalRepoSkills({
    repoUrl: "https://github.com/acme/skill-layouts",
    allFilePaths: paths,
    skillMarkdownByPath,
    ...(rootPrefix !== undefined ? { rootPrefix } : {}),
  });
}

describe("multi-root and nested skill directories", () => {
  test("single roots stay backward compatible", async () => {
    expect(normalizeRootPrefixSpec("")).toBe("");
    expect(normalizeRootPrefixSpec(".")).toBe("");
    expect(normalizeRootPrefixSpec(" ./skills/ ")).toBe("skills");
    expect(normalizeRootPrefixSpec("packages/foo/skills")).toBe("packages/foo/skills");
    expect(describeInvalidRootPrefix("")).toBeNull();
    expect(describeInvalidRootPrefix(".")).toBeNull();
    expect(describeInvalidRootPrefix("skills")).toBeNull();
    expect(describeInvalidRootPrefix("packages/foo/skills")).toBeNull();
    expect(await Effect.runPromise(validateRootPrefixOrFail(""))).toBe("");
    expect(await Effect.runPromise(validateRootPrefixOrFail("."))).toBe("");
    expect(await Effect.runPromise(validateRootPrefixOrFail("packages/foo/skills"))).toBe(
      "packages/foo/skills",
    );

    const files = {
      "SKILL.md": skillMd("repo-root", "root"),
      "skills/alpha/SKILL.md": skillMd("alpha", "a"),
      "skills/alpha/refs/guide.md": "guide",
      "packages/foo/skills/beta/SKILL.md": skillMd("beta", "b"),
      "tasks/gamma/skill/SKILL.md": skillMd("gamma", "g"),
      "random/delta/SKILL.md": skillMd("delta", "d"),
    };
    const label = (root: string | undefined) =>
      discover(root, files)
        .map((s) => `${s.name}@${s.sourcePath}`)
        .sort();
    const unscoped = label(undefined);
    expect(label("")).toEqual(unscoped);
    expect(label(".")).toEqual(unscoped);
    expect(unscoped).toContain("alpha@skills/alpha");
    expect(unscoped).toContain("beta@packages/foo/skills/beta");
    expect(unscoped).toContain("gamma@tasks/gamma/skill");
    expect(discover("skills", files).map((s) => s.name)).toEqual(["alpha"]);
    expect(discover("packages/foo/skills", files).map((s) => `${s.name}@${s.sourcePath}`)).toEqual([
      "beta@packages/foo/skills/beta",
    ]);
    expect(isRepoSkillMarkdownPathAllowed("skills/alpha/SKILL.md", "skills")).toBe(true);
    expect(isRepoSkillMarkdownPathAllowed("random/delta/SKILL.md", "skills")).toBe(false);

    const unnamed = {
      "tasks/render-report/skill/SKILL.md": '---\ndescription: "Report"\n---\n# Report\n',
    };
    expect(discover(undefined, unnamed).map((s) => `${s.name}@${s.sourcePath}`)).toEqual([
      "skill@tasks/render-report/skill",
    ]);
    expect(discover("tasks", unnamed).map((s) => `${s.name}@${s.sourcePath}`)).toEqual([
      "skill@tasks/render-report/skill",
    ]);
  });

  test("tasks/*/skill uses the parent name and ignores outer siblings", () => {
    const files = {
      "tasks/render-report/skill/SKILL.md": '---\ndescription: "Report"\n---\n# Report\n',
      "tasks/render-report/skill/references/notes.md": "notes",
      "tasks/render-report/TASK.md": "task",
      "tasks/render-report/src/main.ts": "export const n = 1;\n",
      "tasks/render-report/tests/report.test.ts": "test",
      "tasks/no-skill/TASK.md": "skip",
      "tasks/empty-skill/skill/README.md": "no skill markdown",
      "tasks/nested/deeper/skill/SKILL.md": skillMd("deeper", "too deep"),
      "tasks/dist/skill/SKILL.md": skillMd("dist", "filtered"),
      "other/team-notify/skill/SKILL.md": skillMd("team-notify", "elsewhere"),
    };
    const found = discover("tasks/*/skill", files);
    expect(found.map((s) => `${s.name}@${s.sourcePath}`)).toEqual([
      "render-report@tasks/render-report/skill",
    ]);
    expect([...(found[0]?.relativeFiles ?? [])].sort()).toEqual(
      ["SKILL.md", "references/notes.md"].sort(),
    );
    expect(isRepoSkillMarkdownPathAllowed("tasks/dist/skill/SKILL.md", "tasks/*/skill")).toBe(
      false,
    );
    expect(
      isRepoSkillMarkdownPathAllowed("tasks/nested/deeper/skill/SKILL.md", "tasks/*/skill"),
    ).toBe(false);
    expect(isRepoSkillMarkdownPathAllowed("tasks/no-skill/SKILL.md", "tasks/*/skill")).toBe(false);

    const starOnly = discover("*/skill", {
      "team-notify/skill/SKILL.md": '---\ndescription: "Notify"\n---\n# N\n',
      "team-notify/skill/hooks/post.sh": "echo ok",
      "team-notify/TASK.md": "nope",
      "tasks/render-report/skill/SKILL.md": skillMd("render-report", "nested under tasks"),
    });
    expect(starOnly.map((s) => `${s.name}@${s.sourcePath}`)).toEqual([
      "team-notify@team-notify/skill",
    ]);
    expect([...(starOnly[0]?.relativeFiles ?? [])].sort()).toEqual(
      ["SKILL.md", "hooks/post.sh"].sort(),
    );

    const frontmatterWins = discover("tasks/*/skill", {
      "tasks/render-report/skill/SKILL.md": skillMd("custom-report", "override"),
    });
    expect(frontmatterWins.map((s) => s.name)).toEqual(["custom-report"]);
    const literalSame = discover("skills", {
      "skills/render-report/SKILL.md": skillMd("custom-report", "override"),
    });
    expect(literalSame.map((s) => s.name)).toEqual(["custom-report"]);

    const unnamed = {
      "tasks/render-report/skill/SKILL.md": '---\ndescription: "Report"\n---\n# Report\n',
    };
    expect(discover("tasks, tasks/*/skill", unnamed).map((s) => s.name)).toEqual(["render-report"]);
  });

  test("comma-separated roots combine literal and nested discovery", () => {
    expect(normalizeRootPrefixSpec(" skills , tasks/*/skill ")).toBe("skills,tasks/*/skill");
    const files = {
      "skills/team-notify/SKILL.md": skillMd("team-notify", "literal"),
      "skills/team-notify/refs/guide.md": "guide",
      "tasks/render-report/skill/SKILL.md": skillMd("render-report", "nested"),
      "tasks/render-report/skill/references/notes.md": "notes",
      "tasks/render-report/TASK.md": "outer",
      "packages/foo/skills/beta/SKILL.md": skillMd("beta", "out of roots"),
      "tasks/skip-me/README.md": "no skill",
    };
    const found = discover("skills, tasks/*/skill", files);
    expect(found.map((s) => `${s.name}@${s.sourcePath}`).sort()).toEqual([
      "render-report@tasks/render-report/skill",
      "team-notify@skills/team-notify",
    ]);
    const nested = found.find((s) => s.name === "render-report");
    expect([...(nested?.relativeFiles ?? [])].sort()).toEqual(
      ["SKILL.md", "references/notes.md"].sort(),
    );
    expect(
      discover("missing/*/skill, skills", {
        "skills/team-notify/SKILL.md": skillMd("team-notify", "only literal"),
      }).map((s) => s.name),
    ).toEqual(["team-notify"]);
  });

  test("duplicate skill names across roots fail and unsafe roots are rejected", async () => {
    const files = {
      "skills/render-report/SKILL.md": skillMd("render-report", "literal"),
      "tasks/render-report/skill/SKILL.md": skillMd("render-report", "nested"),
      "tasks/render-report/TASK.md": "outer",
    };
    let thrown: unknown;
    try {
      discover("skills, tasks/*/skill", files);
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(ConflictError);
    const conflict = thrown as ConflictError;
    expect(conflict.kind).toBe("duplicate_name");
    expect(conflict.message).toContain("render-report");
    expect(conflict.message).toContain("skills/render-report");
    expect(conflict.message).toContain("tasks/render-report/skill");

    for (const bad of ["../foo", "skills/../../etc", "tasks/*/../skill", "foo/../../../etc"]) {
      expect(describeInvalidRootPrefix(bad)).toContain("parent traversal");
      const rejected = await Effect.runPromise(Effect.result(validateRootPrefixOrFail(bad)));
      expect(rejected._tag).toBe("Failure");
      if (rejected._tag === "Failure") {
        expect(rejected.failure).toBeInstanceOf(ConfigError);
      }
    }
    for (const bad of [
      "skills/*",
      "*",
      "*/skills",
      "tasks/*/*/skill",
      "tasks/*/other",
      "foo*/skill",
    ]) {
      expect(describeInvalidRootPrefix(bad)).toContain("only allowed");
    }
    expect(describeInvalidRootPrefix("*/skill")).toBeNull();
    expect(describeInvalidRootPrefix("tasks/*/skill")).toBeNull();
    expect(describeInvalidRootPrefix("packages/foo/*/skill")).toBeNull();
    expect(await Effect.runPromise(validateRootPrefixOrFail(" tasks/*/skill/ "))).toBe(
      "tasks/*/skill",
    );

    expect(isPathWithinRootPrefixes("tasks/render-report/skill", "tasks/*/skill")).toBe(true);
    expect(isPathWithinRootPrefixes("tasks/render-report/skill/references", "tasks/*/skill")).toBe(
      true,
    );
    expect(isPathWithinRootPrefixes("tasks/render-report", "tasks/*/skill")).toBe(false);
    expect(isPathWithinRootPrefixes("tasks/*/skill/render-report", "tasks/*/skill")).toBe(false);
    expect(expandRootPrefixForPaths("tasks/*/skill", ["tasks/render-report/skill"])).toBeNull();
    expect(expandRootPrefixForPaths("tasks/*/skill", ["skills/team-notify"])).toBe(
      "tasks/*/skill,skills/team-notify",
    );
  });

  test("source add, edit, diff, and push keep nested skill files inside skill/", async () => {
    await withCoreSandbox(async (sb) => {
      await sb.runWithFake(
        initLibraryCommand({ rootPageId: TEST_LIBRARY_ID, addDefaultExports: false }),
      );
      const repo = "https://github.com/acme/task-and-skill-layouts";
      const sha = "abcdefabcdefabcdefabcdefabcdefabcdefabcd";
      sb.fakeUpstream.setRepo(repo, "main", sha, [
        {
          path: "skills/render-report/SKILL.md",
          bytes: enc(skillMd("render-report", "Literal")),
          executable: false,
        },
        {
          path: "tasks/render-report/skill/SKILL.md",
          bytes: enc(skillMd("render-report", "Nested")),
          executable: false,
        },
        {
          path: "tasks/render-report/TASK.md",
          bytes: enc("do not package"),
          executable: false,
        },
      ]);
      const dup = await sb.runWithFake(
        Effect.result(
          addSourceCommand({
            repoUrl: repo,
            name: "Layouts",
            policy: "manual",
            rootPrefix: "skills, tasks/*/skill",
          }),
        ),
      );
      expect(dup._tag).toBe("Failure");
      if (dup._tag === "Failure") {
        expect(dup.failure).toBeInstanceOf(ConflictError);
        expect(dup.failure.message).toContain("render-report");
      }
      expect([...sb.fakeNotion.sources.values()]).toHaveLength(0);

      sb.fakeUpstream.setRepo(repo, "main", sha, [
        {
          path: "skills/team-notify/SKILL.md",
          bytes: enc(skillMd("team-notify", "Notify")),
          executable: false,
        },
        {
          path: "tasks/render-report/skill/SKILL.md",
          bytes: enc(skillMd("render-report", "Report")),
          executable: false,
        },
        {
          path: "tasks/render-report/skill/references/notes.md",
          bytes: enc("notes"),
          executable: false,
        },
        {
          path: "tasks/render-report/TASK.md",
          bytes: enc("do not package"),
          executable: false,
        },
        {
          path: "tasks/render-report/src/main.ts",
          bytes: enc("export const n = 1;\n"),
          executable: false,
        },
        {
          path: "tasks/skip-me/TASK.md",
          bytes: enc("no skill"),
          executable: false,
        },
      ]);
      const added = await sb.runWithFake(
        addSourceCommand({
          repoUrl: repo,
          name: "Layouts",
          policy: "manual",
          rootPrefix: " skills , tasks/*/skill/ ",
        }),
      );
      expect(added.source.rootPrefix).toBe("skills,tasks/*/skill");
      expect([...added.registeredSkills].sort()).toEqual(["render-report", "team-notify"]);
      const nested = [...sb.fakeNotion.skills.values()].find((s) => s.name === "render-report");
      expect(nested?.sourcePath).toBe("tasks/render-report/skill");

      const packaged = await sb.runWithFake(
        Effect.gen(function* () {
          const up = yield* UpstreamPort;
          return yield* up.fetchSubtree({
            repoUrl: repo,
            commitSha: sha,
            sourcePath: "tasks/render-report/skill",
          });
        }),
      );
      expect(packaged.map((f) => f.path).sort()).toEqual(["SKILL.md", "references/notes.md"]);

      const info = await sb.runWithFake(infoSourceCommand({ sourceQuery: "Layouts" }));
      expect(info.rootPrefix).toBe("skills,tasks/*/skill");
      expect(info.activeSkills).toEqual(["render-report", "team-notify"]);

      const badRoot = await sb.runWithFake(
        Effect.result(setSourceMetaCommand({ sourceQuery: "Layouts", rootPrefix: "../secrets" })),
      );
      expect(badRoot._tag).toBe("Failure");
      if (badRoot._tag === "Failure") {
        expect(badRoot.failure).toBeInstanceOf(ConfigError);
        expect(badRoot.failure.message).toContain("parent traversal");
      }

      const pulled = await sb.runWithFake(editOrPullSkillCommand({ name: "render-report" }));
      const names: string[] = [];
      const walk = async (dir: string, rel = ""): Promise<void> => {
        const entries = await fsp.readdir(dir, { withFileTypes: true });
        for (const entry of entries) {
          if (entry.name === ".ntn-skill.json") continue;
          const child = rel ? `${rel}/${entry.name}` : entry.name;
          if (entry.isDirectory()) {
            await walk(nodePath.join(dir, entry.name), child);
          } else {
            names.push(child);
          }
        }
      };
      await walk(pulled.workdir);
      expect(names.sort()).toEqual(["SKILL.md", "references/notes.md"]);
      const diff = await sb.runWithFake(diffWorkdirCommand({ workdir: pulled.workdir }));
      expect(diff.items).toEqual([]);
      const pushed = await sb.runWithFake(pushWorkdirCommand({ workdir: pulled.workdir }));
      expect(pushed.noChanges).toBe(true);
    });
  });
});
