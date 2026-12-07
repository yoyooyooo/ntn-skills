export const title = "Ordered 3-Step Remote Push, Crash Self-Heal and Description Lock";

export const colors = {
  Clean: "teal",
  Editing: "blue",
  Pushing: "orange",
  Broken: "pink",
};

export const group = (v) => {
  if (
    (v.pendingEditKind !== "none" && !v.workdirExists) ||
    v.falseDriftAlarm ||
    v.retrySelfLocked ||
    (v.upstreamMergedCustomBody && !v.customMain && !v.customDesc && v.remoteDesc !== "up_v2") ||
    (v.pushedUserDescEver && v.remoteDesc !== "user_locked")
  ) {
    return "Broken";
  }
  if (v.pushStage !== "idle") return "Pushing";
  if (v.workdirExists) return "Editing";
  return "Clean";
};

export const state = (v) => {
  if (v.pendingEditKind !== "none" && !v.workdirExists) return "Workdir lost before push confirmed";
  if (v.falseDriftAlarm) return "False web-drift alarm after crashed apply";
  if (v.pushedUserDescEver && v.remoteDesc !== "user_locked")
    return "User description wiped by upstream apply";
  if (v.pushStage === "files_ok") return "Push step 1: Files overlays written";
  if (v.pushStage === "body_ok") return "Push step 2: SKILL.md body written";
  if (v.workdirExists) return `Editing in workdir (${v.pendingEditKind})`;
  if (v.remoteBodyVer !== v.remotePreviewVer && !v.customMain)
    return "Half-applied upstream body (awaiting heal)";
  return v.customDesc
    ? "Clean (Custom Description locked)"
    : `Clean (upstream v${v.remotePreviewVer})`;
};

export const step = (action) => {
  switch (action) {
    case "OpenEditDescOnly":
      return "open edit (description tweak)";
    case "OpenEditBodyAndFiles":
      return "open edit (body and files)";
    case "PushStep1WriteFiles":
      return "push writes Files table";
    case "PushStep2WriteBody":
      return "push writes SKILL.md body";
    case "CrashMidPush":
      return "crash or 503 before props commit";
    case "PushStep3CommitProps":
      return "push commits props and trashes workdir";
    case "UpstreamMergeCustomBody":
      return "upstream merges custom body into v2";
    case "UpstreamApplyPartialBodyWriteCrash":
      return "upstream apply crashes after body write";
    case "UpstreamApplyConvergeV2":
      return "upstream apply converges to v2";
    default:
      return action;
  }
};
