export const title = "Host Export Slot Coexistence (symlink, copy, bundled and foreign)";

export const colors = {
  Foreign: "tan",
  Bundled: "blue",
  Managed: "teal",
  Broken: "pink",
};

export const group = (v) => {
  if (v.foreignClobbered || v.doubleTrashCrash || v.falseUninstallErr) return "Broken";
  if (v.slotState.startsWith("foreign")) return "Foreign";
  if (v.slotState.startsWith("bundled")) return "Bundled";
  return "Managed";
};

export const state = (v) => {
  if (v.foreignClobbered) return "Foreign user entry clobbered without --force";
  if (v.doubleTrashCrash) return "ENOENT double-trash crash on copy --force";
  if (v.falseUninstallErr) return "False ConflictError on copy-mode uninstall";
  if (v.slotState.startsWith("foreign")) return "Foreign user entry protected";
  if (v.slotState.startsWith("bundled"))
    return `Bundled guide (${v.slotState.replace("bundled_", "")})`;
  if (v.slotState.startsWith("managed"))
    return `Library skill (${v.slotState.replace("managed_", "")})`;
  return v.libraryManagesSelf ? "Empty slot (library skill pending)" : "Empty slot";
};

export const step = (action) => {
  if (action === "ToggleLibraryManagesSelf") return "toggle library manages ntn-skills";
  if (action.startsWith("SyncExport")) return "sync or export target";
  if (action.startsWith("InstallBundledSafe")) return "skill --install (safe)";
  if (action === "InstallBundledCopyForce") return "skill --install --force (copy)";
  if (action === "UninstallBundled") return "skill --uninstall";
  return action;
};
