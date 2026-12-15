export const title = "Immutable Store Atomic Staging, Symlink Swap and Retention GC";

export const colors = {
  Empty: "tan",
  Staging: "blue",
  Exported: "teal",
};

export const group = (v) => {
  if (v.exportTarget !== 0) return "Exported";
  if (v.publishedOrder.length > 0) return "Staging";
  return "Empty";
};

export const state = (v) => {
  const hasPartialPublished = v.publishedOrder.some((r) => v.storeState[r] !== "complete");
  if (hasPartialPublished) return "Torn package visible in store";
  if (v.exportTarget !== 0 && !v.publishedOrder.includes(v.exportTarget))
    return "Dangling active export symlink";
  if (v.exportTarget !== 0)
    return v.tmpSymlink !== 0 ? "Swapping active export symlink" : "Active export pinned in store";
  if (v.publishedOrder.length > 0) return "Published immutable snapshot";
  return "Store empty";
};

export const step = (action) => {
  if (action.startsWith("BeginMaterialize")) return "stage skill files";
  if (action.startsWith("AbortStaging")) return "crash mid-staging";
  if (action.startsWith("VerifyStagingManifest")) return "seal .ntn-manifest.json";
  if (action.startsWith("CommitRenameToStore")) return "atomic rename to store";
  if (action.startsWith("StageExportSymlink")) return "create temp export symlink";
  if (action.startsWith("CommitExportRename")) return "atomic swap export symlink";
  if (action.startsWith("AgeRevisionPast14Days")) return "revision ages past grace window";
  if (action.startsWith("PruneRevision")) return "GC prunes eligible revision";
  if (action === "StutterAtEnd") return null;
  return action;
};
