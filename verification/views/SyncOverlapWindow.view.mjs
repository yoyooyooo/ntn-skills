export const title = "Notion Minute-Truncated Sync Overlap and Settled Bit";

export const colors = {
  Unsynced: "tan",
  CatchingUp: "orange",
  Converged: "teal",
  Broken: "pink",
};

export const group = (v) => {
  if (v.syncedAfterQuiet && v.localVer !== v.remoteVer) return "Broken";
  if (v.localVer === 0) return "Unsynced";
  if (v.localVer === v.remoteVer && v.settled) return "Converged";
  return "CatchingUp";
};

export const state = (v) => {
  if (v.syncedAfterQuiet && v.localVer !== v.remoteVer)
    return "Stale local snapshot after quiet window";
  if (v.localVer === 0) return "Cold local cache";
  if (v.syncPhase === "queried")
    return v.inDelta ? "Delta hit, body check pending" : "Outside delta window";
  if (v.localVer < v.remoteVer) return "Behind same-minute web edit";
  return v.settled ? "Converged and minute-settled" : "Synced, awaiting minute settle";
};

export const step = (action) => {
  switch (action) {
    case "WebEdit":
      return "human edits Notion page";
    case "SyncQueryDelta":
      return "sync queries Notion delta";
    case "SyncReadAndCommit":
      return "sync commits body and watermark";
    case "TickMinute":
      return "wall clock advances 1 min";
    case "StutterAtEnd":
      return null;
    default:
      return action;
  }
};
