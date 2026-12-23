export const title = "Host Export Slot Coexistence (symlink, copy, bundled and foreign)";

export const colors = {
  Foreign: "tan",
  Bundled: "blue",
  Managed: "teal",
  DirtyCopy: "amber",
  Broken: "pink",
};

export const group = (v) => {
  if (
    v.foreignClobbered ||
    v.doubleTrashCrash ||
    v.falseUninstallErr ||
    v.silentAgentWriteOk ||
    v.dirtyCopyLost ||
    v.bundledShadowingDiscoverable
  ) {
    return "Broken";
  }
  if (v.copyDirty) return "DirtyCopy";
  if (v.slotState.startsWith("foreign")) return "Foreign";
  if (v.slotState.startsWith("bundled")) return "Bundled";
  return "Managed";
};

export const state = (v) => {
  if (v.foreignClobbered) return "Foreign user entry clobbered without --force";
  if (v.doubleTrashCrash) return "ENOENT double-trash crash on copy --force";
  if (v.falseUninstallErr) return "False ConflictError on copy-mode uninstall";
  if (v.silentAgentWriteOk) return "Unsealed default :copy mutated by silent agent write";
  if (v.dirtyCopyLost) return "Dirty managed :copy overwritten or trashed silently";
  if (v.bundledShadowingDiscoverable)
    return "Bundled top-level slot failed to yield to discoverable library skill";
  if (v.copyDirty)
    return v.slotState === "bundled_copy"
      ? "Dirty bundled_copy preserved (awaiting skill --install --force)"
      : "Dirty managed_copy preserved (awaiting push --overwrite --adopt)";
  if (v.slotState.startsWith("foreign")) return "Foreign user entry protected";
  if (v.slotState.startsWith("bundled"))
    return `Bundled guide (${v.slotState.replace("bundled_", "")}${v.copySealed ? ", sealed" : ""})`;
  if (v.slotState.startsWith("managed"))
    return `Library skill (${v.slotState.replace("managed_", "")}${v.copySealed ? ", sealed" : v.copyWritableOptIn ? ", writable" : ""})`;
  return v.libraryManagesSelf ? "Empty slot (library skill pending)" : "Empty slot";
};

export const step = (action) => {
  if (action === "ToggleLibraryManagesSelf") return "toggle library manages ntn-skills";
  if (action === "ToggleLibraryDiscoverableSelf")
    return "toggle library governs ntn-skills as discoverable";
  if (action.startsWith("SyncExport")) return "sync or export target";
  if (action === "SilentAgentInPlaceWrite") return "silent agent in-place write";
  if (action === "ExplicitChmodAndTamperCopy") return "chmod u+w and tamper copy";
  if (action.startsWith("RescueDirtyCopyViaPushAdopt")) return "push --overwrite --adopt rescue";
  if (action.startsWith("InstallBundledSafe")) return "skill --install (safe)";
  if (action === "InstallBundledCopyForce") return "skill --install --force (copy)";
  if (action === "UninstallBundled") return "skill --uninstall";
  return action;
};
