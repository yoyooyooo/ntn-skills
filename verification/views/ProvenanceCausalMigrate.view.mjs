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
    (v.prPhase !== "idle" && (v.retired || (v.prPhase === "pr_open" && v.origin === "repoB"))) ||
    (v.relocatePhase === "idle" &&
      v.crossPhase === "idle" &&
      v.prPhase === "idle" &&
      !v.externalDeleted &&
      v.retired) ||
    (v.zeroForkCustom && v.retired)
  ) {
    return "Broken";
  }
  if (v.crossPhase !== "idle" || v.relocatePhase !== "idle" || v.prPhase !== "idle") {
    return "Migrating";
  }
  if (v.retired) return "Retired";
  return v.origin === "notion" ? "NotionNative" : "GitAttached";
};

export const state = (v) => {
  if (v.repoAPaths.length > 1) return "Duplicate ghost skill dirs in Repo A";
  if (v.crossPhase !== "idle" && v.retired) return "Falsely retired mid-migration";
  if (v.prPhase === "pr_open" && v.origin === "repoB") {
    return "Prematurely rebound Notion to unmerged PR on Repo B";
  }
  if (v.zeroForkCustom && v.retired) return "Zero-fork custom skill silently retired";
  if (v.retired) return "Retired tombstone";
  if (v.crossPhase === "pushed_target") return "Repo B pushed, awaiting Notion rebind";
  if (v.crossPhase === "deleted_old_early") return "Repo A deleted before Notion rebind";
  if (v.prPhase === "pr_open") return "PR open on Repo B (Notion safely stays on Repo A)";
  if (v.prPhase === "pr_merged") return "PR merged on Repo B, awaiting attach --rm-from-repo";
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
    case "BeginSameRepoRelocate":
      return "push atomic subdir move inside Repo A";
    case "FinishSameRepoRelocate":
      return "rebind Notion Source Path and heal active";
    case "BeginCrossMigrateToRepoB":
      return "start cross-repo migrate to Repo B";
    case "FinishCrossMigrateToRepoB":
      return "rebind Notion Origin and clean Repo A";
    case "OpenCrossPrToRepoB":
      return "open isolated worktree PR to Repo B";
    case "MergeCrossPrInRepoB":
      return "merge PR into Repo B base branch";
    case "AttachAndCleanAfterPrMerge":
      return "attach --rm-from-repo after PR merge";
    case "ExternalUpstreamDeleteInRepoA":
      return "upstream deletes folder in Repo A";
    case "BackgroundUpstreamApplyRepoA":
      return "background upstream apply runs";
    case "BackgroundUpstreamApplyRepoB":
      return "background upstream apply runs on Repo B";
    case "DetachFromRepoB":
      return "detach from Repo B to Notion";
    case "Done":
      return "remain retired tombstone";
    default:
      return action;
  }
};
