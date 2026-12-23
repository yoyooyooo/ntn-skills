---- MODULE ExportCoexistenceAndCopyGuard ----
EXTENDS Naturals

CONSTANTS
  ProtectForeignWithoutForce,  \* TRUE => sync never overwrites foreign dir/symlink; FALSE (Broken) => overwrites
  TrackPriorRemovalOnCopyForce,\* TRUE => installBundled(copy,force) tracks prior trash; FALSE (Broken) => ENOENT double-trash
  SymmetricCopyUninstall,      \* TRUE => uninstallBundled handles copy-mode bundled & managed; FALSE (Broken) => false conflict
  SealManagedCopyByDefault,    \* TRUE => default :copy seals 0444/0555 read-only; FALSE (Broken) => leaves default :copy writable
  ProtectDirtyCopyWithoutForce,\* TRUE => .ntn-managed-copy.json v2 SHA-256 check blocks overwrite/trash of dirty copy; FALSE (Broken) => loses edits
  BundledYieldsToNonAlwaysLibrarySelf \* TRUE => sync retires clean bundled slot when library governs ntn-skills as discoverable/manual; FALSE (Broken) => shadows

VARIABLES
  slotState,          \* "empty" | "foreign_dir" | "foreign_symlink" | "bundled_symlink" | "bundled_copy" | "managed_symlink" | "managed_copy"
  libraryManagesSelf, \* BOOLEAN: whether Notion library currently exports `ntn-skills`
  libraryGovernsNonAlways, \* BOOLEAN: whether Notion library governs `ntn-skills` as discoverable/manual
  copyWritableOptIn,  \* BOOLEAN: whether current :copy slot was explicitly exported with `:copy:writable`
  copySealed,         \* BOOLEAN: whether current :copy slot is sealed read-only (`0444`/`0555`)
  userUnsealed,       \* BOOLEAN: whether user explicitly ran `chmod u+w` on the :copy directory
  copyDirty,          \* BOOLEAN: whether disk files inside :copy diverge from `.ntn-managed-copy.json` v2 SHA-256 manifest
  foreignClobbered,   \* BOOLEAN: whether a non-managed foreign entry was overwritten without `--force`
  doubleTrashCrash,   \* BOOLEAN: whether double moveToSystemTrash crashed with ENOENT
  falseUninstallErr,  \* BOOLEAN: whether uninstallBundled threw false ConflictError on its own clean bundled copy
  silentAgentWriteOk, \* BOOLEAN: whether an unprivileged silent agent write mutated a default non-opt-in :copy dir without chmod
  dirtyCopyLost,      \* BOOLEAN: whether sync/export/retire/uninstall silently overwrote or trashed a dirty :copy dir
  bundledShadowingDiscoverable \* BOOLEAN: whether clean _bundled slot persisted on sync despite discoverable/manual library governance

vars == <<
  slotState,
  libraryManagesSelf,
  libraryGovernsNonAlways,
  copyWritableOptIn,
  copySealed,
  userUnsealed,
  copyDirty,
  foreignClobbered,
  doubleTrashCrash,
  falseUninstallErr,
  silentAgentWriteOk,
  dirtyCopyLost,
  bundledShadowingDiscoverable
>>

Init ==
  /\ slotState \in {"empty", "foreign_dir", "foreign_symlink"}
  /\ libraryManagesSelf = FALSE
  /\ libraryGovernsNonAlways = FALSE
  /\ copyWritableOptIn = FALSE
  /\ copySealed = FALSE
  /\ userUnsealed = FALSE
  /\ copyDirty = FALSE
  /\ foreignClobbered = FALSE
  /\ doubleTrashCrash = FALSE
  /\ falseUninstallErr = FALSE
  /\ silentAgentWriteOk = FALSE
  /\ dirtyCopyLost = FALSE
  /\ bundledShadowingDiscoverable = FALSE

IsForeign(s) == s \in {"foreign_dir", "foreign_symlink"}
IsBundled(s) == s \in {"bundled_symlink", "bundled_copy"}
IsManaged(s) == s \in {"managed_symlink", "managed_copy"}
IsCopy(s) == s \in {"bundled_copy", "managed_copy"}

PublishCleanSlot(nextSlot, writableOptIn) ==
  /\ slotState' = nextSlot
  /\ copyWritableOptIn' = IF IsCopy(nextSlot) THEN writableOptIn ELSE FALSE
  /\ copySealed' = IF IsCopy(nextSlot) THEN (~writableOptIn /\ SealManagedCopyByDefault) ELSE FALSE
  /\ userUnsealed' = FALSE
  /\ copyDirty' = FALSE

\* 1. Toggle whether Notion library itself manages an active `ntn-skills` skill
ToggleLibraryManagesSelf ==
  /\ libraryManagesSelf' = ~libraryManagesSelf
  /\ libraryGovernsNonAlways' = FALSE
  /\ UNCHANGED <<
       slotState,
       copyWritableOptIn,
       copySealed,
       userUnsealed,
       copyDirty,
       foreignClobbered,
       doubleTrashCrash,
       falseUninstallErr,
       silentAgentWriteOk,
       dirtyCopyLost,
       bundledShadowingDiscoverable
     >>

\* 1b. Toggle whether Notion library governs `ntn-skills` as `discoverable` / `manual` (non-always)
ToggleLibraryDiscoverableSelf ==
  /\ libraryGovernsNonAlways' = ~libraryGovernsNonAlways
  /\ libraryManagesSelf' = FALSE
  /\ UNCHANGED <<
       slotState,
       copyWritableOptIn,
       copySealed,
       userUnsealed,
       copyDirty,
       foreignClobbered,
       doubleTrashCrash,
       falseUninstallErr,
       silentAgentWriteOk,
       dirtyCopyLost,
       bundledShadowingDiscoverable
     >>

\* 2. Run `sync` / `export` in `:symlink`, default `:copy`, or `:copy:writable` mode
SyncExport(mode, writableOptIn) ==
  /\ IF libraryManagesSelf
     THEN IF IsForeign(slotState)
          THEN IF ProtectForeignWithoutForce
               THEN UNCHANGED <<slotState, copyWritableOptIn, copySealed, userUnsealed, copyDirty, foreignClobbered, dirtyCopyLost, bundledShadowingDiscoverable>>
               ELSE /\ PublishCleanSlot(IF mode = "symlink" THEN "managed_symlink" ELSE "managed_copy", writableOptIn)
                    /\ foreignClobbered' = TRUE
                    /\ UNCHANGED <<dirtyCopyLost, bundledShadowingDiscoverable>>
          ELSE IF IsCopy(slotState) /\ copyDirty
               THEN IF ProtectDirtyCopyWithoutForce
                    THEN \* Preserve dirty managed copy untouched and emit `dirty_managed_copy` rescue warning!
                         UNCHANGED <<slotState, copyWritableOptIn, copySealed, userUnsealed, copyDirty, foreignClobbered, dirtyCopyLost, bundledShadowingDiscoverable>>
                    ELSE /\ PublishCleanSlot(IF mode = "symlink" THEN "managed_symlink" ELSE "managed_copy", writableOptIn)
                         /\ dirtyCopyLost' = TRUE
                         /\ UNCHANGED <<foreignClobbered, bundledShadowingDiscoverable>>
               ELSE /\ PublishCleanSlot(IF mode = "symlink" THEN "managed_symlink" ELSE "managed_copy", writableOptIn)
                    /\ UNCHANGED <<foreignClobbered, dirtyCopyLost, bundledShadowingDiscoverable>>
     ELSE \* Library does NOT export `ntn-skills` as always: reap stale clean managed export, and retire clean bundled slot when libraryGovernsNonAlways!
          IF slotState = "managed_symlink"
          THEN /\ PublishCleanSlot("empty", FALSE)
               /\ UNCHANGED <<foreignClobbered, dirtyCopyLost, bundledShadowingDiscoverable>>
          ELSE IF slotState = "managed_copy"
               THEN IF copyDirty
                    THEN IF ProtectDirtyCopyWithoutForce
                         THEN UNCHANGED <<slotState, copyWritableOptIn, copySealed, userUnsealed, copyDirty, foreignClobbered, dirtyCopyLost, bundledShadowingDiscoverable>>
                         ELSE /\ PublishCleanSlot("empty", FALSE)
                              /\ dirtyCopyLost' = TRUE
                              /\ UNCHANGED <<foreignClobbered, bundledShadowingDiscoverable>>
                    ELSE /\ PublishCleanSlot("empty", FALSE)
                         /\ UNCHANGED <<foreignClobbered, dirtyCopyLost, bundledShadowingDiscoverable>>
               ELSE IF slotState = "bundled_symlink" /\ libraryGovernsNonAlways
                    THEN IF BundledYieldsToNonAlwaysLibrarySelf
                         THEN /\ PublishCleanSlot("empty", FALSE)
                              /\ UNCHANGED <<foreignClobbered, dirtyCopyLost, bundledShadowingDiscoverable>>
                         ELSE /\ bundledShadowingDiscoverable' = TRUE
                              /\ UNCHANGED <<slotState, copyWritableOptIn, copySealed, userUnsealed, copyDirty, foreignClobbered, dirtyCopyLost>>
                    ELSE IF slotState = "bundled_copy" /\ libraryGovernsNonAlways
                         THEN IF copyDirty
                              THEN IF ProtectDirtyCopyWithoutForce
                                   THEN UNCHANGED <<slotState, copyWritableOptIn, copySealed, userUnsealed, copyDirty, foreignClobbered, dirtyCopyLost, bundledShadowingDiscoverable>>
                                   ELSE /\ PublishCleanSlot("empty", FALSE)
                                        /\ dirtyCopyLost' = TRUE
                                        /\ UNCHANGED <<foreignClobbered, bundledShadowingDiscoverable>>
                              ELSE IF BundledYieldsToNonAlwaysLibrarySelf
                                   THEN /\ PublishCleanSlot("empty", FALSE)
                                        /\ UNCHANGED <<foreignClobbered, dirtyCopyLost, bundledShadowingDiscoverable>>
                                   ELSE /\ bundledShadowingDiscoverable' = TRUE
                                        /\ UNCHANGED <<slotState, copyWritableOptIn, copySealed, userUnsealed, copyDirty, foreignClobbered, dirtyCopyLost>>
                         ELSE UNCHANGED <<slotState, copyWritableOptIn, copySealed, userUnsealed, copyDirty, foreignClobbered, dirtyCopyLost, bundledShadowingDiscoverable>>
  /\ UNCHANGED <<libraryManagesSelf, libraryGovernsNonAlways, doubleTrashCrash, falseUninstallErr, silentAgentWriteOk>>

\* 3. Agent attempts an unprivileged in-place write without explicit `chmod`
SilentAgentInPlaceWrite ==
  /\ IsCopy(slotState)
  /\ IF copySealed
     THEN \* Read-only 0444/0555 permissions reject silent write with EACCES
          UNCHANGED <<copyDirty, silentAgentWriteOk>>
     ELSE /\ copyDirty' = TRUE
          /\ silentAgentWriteOk' = IF (copyWritableOptIn \/ userUnsealed) THEN silentAgentWriteOk ELSE TRUE
  /\ UNCHANGED <<
       slotState,
       libraryManagesSelf,
       libraryGovernsNonAlways,
       copyWritableOptIn,
       copySealed,
       userUnsealed,
       foreignClobbered,
       doubleTrashCrash,
       falseUninstallErr,
       dirtyCopyLost,
       bundledShadowingDiscoverable
     >>

\* 4. User or tool explicitly runs `chmod u+w` (or edits `:copy:writable`), making a managed or bundled `:copy` dirty
ExplicitChmodAndTamperCopy ==
  /\ IsCopy(slotState)
  /\ copySealed' = FALSE
  /\ userUnsealed' = TRUE
  /\ copyDirty' = TRUE
  /\ UNCHANGED <<
       slotState,
       libraryManagesSelf,
       libraryGovernsNonAlways,
       copyWritableOptIn,
       foreignClobbered,
       doubleTrashCrash,
       falseUninstallErr,
       silentAgentWriteOk,
       dirtyCopyLost,
       bundledShadowingDiscoverable
     >>

\* 5. Rescue dirty managed copy (or foreign colliding dir) via `ntn-skills push "<dir>" --to "<qualifiedName>" --overwrite --adopt`:
\*    - Configured export root (`targetOutcome \in {"symlink", "copy", "copy_writable"}`): moves source dir to Trash then `sync` re-exports clean snapshot.
\*    - Ad-hoc / temporary export dir (`targetOutcome = "adhoc_empty"`): pushes to Notion & moves source dir to Trash, converging ad-hoc slot to `"empty"`.
RescueDirtyCopyViaPushAdopt(targetOutcome) ==
  /\ (slotState = "managed_copy" /\ copyDirty = TRUE) \/ slotState = "foreign_dir"
  /\ libraryManagesSelf' = TRUE
  /\ libraryGovernsNonAlways' = FALSE
  /\ IF targetOutcome = "adhoc_empty"
     THEN PublishCleanSlot("empty", FALSE)
     ELSE IF targetOutcome = "symlink"
          THEN PublishCleanSlot("managed_symlink", FALSE)
          ELSE IF targetOutcome = "copy_writable"
               THEN PublishCleanSlot("managed_copy", TRUE)
               ELSE PublishCleanSlot("managed_copy", FALSE)
  /\ UNCHANGED <<foreignClobbered, doubleTrashCrash, falseUninstallErr, silentAgentWriteOk, dirtyCopyLost, bundledShadowingDiscoverable>>

\* 6. Run `ntn-skills skill --install` (without --force) in symlink or copy mode
InstallBundledSafe(mode) ==
  /\ IF IsForeign(slotState) \/ IsManaged(slotState) \/ (slotState = "bundled_copy" /\ copyDirty)
     THEN UNCHANGED <<slotState, copyWritableOptIn, copySealed, userUnsealed, copyDirty>>
     ELSE PublishCleanSlot(IF mode = "symlink" THEN "bundled_symlink" ELSE "bundled_copy", FALSE)
  /\ UNCHANGED <<libraryManagesSelf, libraryGovernsNonAlways, foreignClobbered, doubleTrashCrash, falseUninstallErr, silentAgentWriteOk, dirtyCopyLost, bundledShadowingDiscoverable>>

\* 7. Run `ntn-skills skill --install --force` in `:copy` mode (explicit user --force authorizes replacing foreign/dirty entry -> Trash)
InstallBundledCopyForce ==
  /\ IF slotState = "foreign_symlink" /\ ~TrackPriorRemovalOnCopyForce
     THEN /\ doubleTrashCrash' = TRUE
          /\ UNCHANGED <<slotState, copyWritableOptIn, copySealed, userUnsealed, copyDirty>>
     ELSE /\ PublishCleanSlot("bundled_copy", FALSE)
          /\ UNCHANGED doubleTrashCrash
  /\ UNCHANGED <<libraryManagesSelf, libraryGovernsNonAlways, foreignClobbered, falseUninstallErr, silentAgentWriteOk, dirtyCopyLost, bundledShadowingDiscoverable>>

\* 8. Run `ntn-skills skill --uninstall` (without --force)
UninstallBundled ==
  /\ IF slotState = "bundled_symlink"
     THEN /\ PublishCleanSlot("empty", FALSE)
          /\ UNCHANGED <<falseUninstallErr, dirtyCopyLost>>
     ELSE IF slotState = "bundled_copy"
          THEN IF ~SymmetricCopyUninstall
               THEN /\ falseUninstallErr' = TRUE
                    /\ UNCHANGED <<slotState, copyWritableOptIn, copySealed, userUnsealed, copyDirty, dirtyCopyLost>>
               ELSE IF copyDirty
                    THEN IF ProtectDirtyCopyWithoutForce
                         THEN UNCHANGED <<slotState, copyWritableOptIn, copySealed, userUnsealed, copyDirty, falseUninstallErr, dirtyCopyLost>>
                         ELSE /\ PublishCleanSlot("empty", FALSE)
                              /\ dirtyCopyLost' = TRUE
                              /\ UNCHANGED falseUninstallErr
                    ELSE /\ PublishCleanSlot("empty", FALSE)
                         /\ UNCHANGED <<falseUninstallErr, dirtyCopyLost>>
          ELSE IF slotState = "managed_copy" /\ ~SymmetricCopyUninstall
               THEN /\ falseUninstallErr' = TRUE
                    /\ UNCHANGED <<slotState, copyWritableOptIn, copySealed, userUnsealed, copyDirty, dirtyCopyLost>>
               ELSE UNCHANGED <<slotState, copyWritableOptIn, copySealed, userUnsealed, copyDirty, falseUninstallErr, dirtyCopyLost>>
  /\ UNCHANGED <<libraryManagesSelf, libraryGovernsNonAlways, foreignClobbered, doubleTrashCrash, silentAgentWriteOk, bundledShadowingDiscoverable>>

Next ==
  \/ ToggleLibraryManagesSelf
  \/ ToggleLibraryDiscoverableSelf
  \/ SyncExport("symlink", FALSE)
  \/ SyncExport("copy", FALSE)
  \/ SyncExport("copy", TRUE)
  \/ SilentAgentInPlaceWrite
  \/ ExplicitChmodAndTamperCopy
  \/ RescueDirtyCopyViaPushAdopt("symlink")
  \/ RescueDirtyCopyViaPushAdopt("copy")
  \/ RescueDirtyCopyViaPushAdopt("copy_writable")
  \/ RescueDirtyCopyViaPushAdopt("adhoc_empty")
  \/ InstallBundledSafe("symlink")
  \/ InstallBundledSafe("copy")
  \/ InstallBundledCopyForce
  \/ UninstallBundled

\* Invariant 1: Normal `sync` / `export` NEVER clobbers a user's non-managed foreign directory or symlink
InvForeignEntryUntouchedBySync ==
  ~foreignClobbered

\* Invariant 2: Replacing an existing symlink with `:copy` bundled install `--force` NEVER double-trashes (ENOENT)
InvNoBundledTransitionCrash ==
  ~doubleTrashCrash

\* Invariant 3: `skill --uninstall` handles `:copy` mode bundled & library-managed directories symmetrically
InvBundledCopyCleanUninstall ==
  ~falseUninstallErr

\* Invariant 4: Default `:copy` (without `:copy:writable`) seals files/dirs read-only so silent unprivileged agent writes cannot mutate in place
InvDefaultCopySealedAgainstSilentWrite ==
  ~silentAgentWriteOk

\* Invariant 5: Tampered/dirty `.ntn-managed-copy.json` v2 directory is NEVER silently overwritten or trashed on sync, mode switch, or retirement
InvDirtyManagedCopyNeverSilentlyLost ==
  ~dirtyCopyLost

\* Invariant 6: When Notion library governs `ntn-skills` as `discoverable` / `manual`, `sync` retires clean top-level `_bundled` slots instead of permanently shadowing top-level context
InvBundledYieldsToDiscoverableSelf ==
  ~bundledShadowingDiscoverable

====
