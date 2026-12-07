export const title = "Full-Direction Provenance Migrate, Same-Repo Move and Zero-Fork Guard";

export const colors = {
  NotionNative: "tan",
  GitAttached: "teal",
  Migrating: "blue",
  Retired: "orange",
  Broken: "pink",
};

export const group = (v) => {
  if (
    v.repoAPaths.length > 1 ||
    (v.crossPhase !== "idle" && v.retired) ||
    (v.zeroForkCustom && v.retired)
  ) {
    return "Broken";
  }
  if (v.retired) return "Retired";
  if (v.crossPhase !== "idle") return "Migrating";
  return v.origin === "notion" ? "NotionNative" : "GitAttached";
};

export const state = (v) => {
  if (v.repoAPaths.length > 1) return "Duplicate ghost skill dirs in Repo A";
  if (v.crossPhase !== "idle" && v.retired) return "Falsely retired mid-migration";
  if (v.zeroForkCustom && v.retired) return "Zero-fork custom skill silently retired";
  if (v.retired) return "Retired tombstone";
  if (v.crossPhase === "pushed_target") return "Repo B pushed, awaiting Notion rebind";
  if (v.crossPhase === "deleted_old_early") return "Repo A deleted before Notion rebind";
  if (v.origin === "notion") return "Notion-native draft or detached skill";
  const tag = v.zeroForkCustom ? " + zero-fork patch" : "";
  return `Attached to ${v.origin} (${v.sourcePath})${tag}`;
};

export const step = (action) => {
  switch (action) {
    case "GraduateToRepoA":
      return "graduate draft to Repo A";
    case "EnableZeroForkCustom":
      return "set Custom Description or Local Patch";
    case "RelocateInsideRepoA":
      return "relocate subdir inside Repo A";
    case "BeginCrossMigrateToRepoB":
      return "start cross-repo migrate to Repo B";
    case "FinishCrossMigrateToRepoB":
      return "rebind Notion Origin and clean Repo A";
    case "ExternalUpstreamDeleteInRepoA":
      return "upstream deletes folder in Repo A";
    case "BackgroundUpstreamApplyRepoA":
      return "background upstream apply runs";
    case "DetachFromRepoB":
      return "detach from Repo B to Notion";
    case "Done":
      return "remain retired tombstone";
    default:
      return action;
  }
};
