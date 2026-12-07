---- MODULE ExportCoexistenceAndCopyGuard ----
EXTENDS Naturals

CONSTANTS
  ProtectForeignWithoutForce,  \* TRUE => sync never overwrites foreign dir/symlink; FALSE (Broken) => overwrites
  TrackPriorRemovalOnCopyForce,\* TRUE => installBundled(copy,force) tracks prior trash; FALSE (Broken) => ENOENT double-trash
  SymmetricCopyUninstall       \* TRUE => uninstallBundled handles copy-mode bundled & managed; FALSE (Broken) => false conflict

VARIABLES
  slotState,          \* "empty" | "foreign_dir" | "foreign_symlink" | "bundled_symlink" | "bundled_copy" | "managed_symlink" | "managed_copy"
  libraryManagesSelf, \* BOOLEAN: whether Notion library currently exports `ntn-skills`
  foreignClobbered,   \* BOOLEAN: whether a non-managed foreign entry was overwritten without `--force`
  doubleTrashCrash,   \* BOOLEAN: whether double moveToSystemTrash crashed with ENOENT
  falseUninstallErr   \* BOOLEAN: whether uninstallBundled threw ConflictError on its own bundled copy

vars == <<slotState, libraryManagesSelf, foreignClobbered, doubleTrashCrash, falseUninstallErr>>

Init ==
  /\ slotState \in {"empty", "foreign_dir", "foreign_symlink"}
  /\ libraryManagesSelf = FALSE
  /\ foreignClobbered = FALSE
  /\ doubleTrashCrash = FALSE
  /\ falseUninstallErr = FALSE

IsForeign(s) == s \in {"foreign_dir", "foreign_symlink"}
IsBundled(s) == s \in {"bundled_symlink", "bundled_copy"}
IsManaged(s) == s \in {"managed_symlink", "managed_copy"}

\* 1. Toggle whether Notion library itself manages an active `ntn-skills` skill
ToggleLibraryManagesSelf ==
  /\ libraryManagesSelf' = ~libraryManagesSelf
  /\ UNCHANGED <<slotState, foreignClobbered, doubleTrashCrash, falseUninstallErr>>

\* 2. Run `sync` / `export` in either `:symlink` or `:copy` mode
SyncExport(mode) ==
  /\ IF libraryManagesSelf
     THEN IF IsForeign(slotState)
          THEN IF ProtectForeignWithoutForce
               THEN UNCHANGED <<slotState, foreignClobbered>>
               ELSE /\ slotState' = IF mode = "symlink" THEN "managed_symlink" ELSE "managed_copy"
                    /\ foreignClobbered' = TRUE
          ELSE /\ slotState' = IF mode = "symlink" THEN "managed_symlink" ELSE "managed_copy"
               /\ UNCHANGED foreignClobbered
     ELSE \* Library does NOT manage `ntn-skills`: reap stale managed export, preserve foreign & bundled!
          IF IsManaged(slotState)
          THEN /\ slotState' = "empty"
               /\ UNCHANGED foreignClobbered
          ELSE UNCHANGED <<slotState, foreignClobbered>>
  /\ UNCHANGED <<libraryManagesSelf, doubleTrashCrash, falseUninstallErr>>

\* 3. Run `ntn-skills skill --install` (without --force) in symlink or copy mode
InstallBundledSafe(mode) ==
  /\ IF IsForeign(slotState) \/ IsManaged(slotState)
     THEN UNCHANGED slotState
     ELSE slotState' = IF mode = "symlink" THEN "bundled_symlink" ELSE "bundled_copy"
  /\ UNCHANGED <<libraryManagesSelf, foreignClobbered, doubleTrashCrash, falseUninstallErr>>

\* 4. Run `ntn-skills skill --install --force` in `:copy` mode (user explicitly authorized replacing foreign symlink!)
InstallBundledCopyForce ==
  /\ IF slotState = "foreign_symlink" /\ ~TrackPriorRemovalOnCopyForce
     THEN /\ doubleTrashCrash' = TRUE
          /\ UNCHANGED slotState
     ELSE /\ slotState' = "bundled_copy"
          /\ UNCHANGED doubleTrashCrash
  /\ UNCHANGED <<libraryManagesSelf, foreignClobbered, falseUninstallErr>>

\* 5. Run `ntn-skills skill --uninstall`
UninstallBundled ==
  /\ IF slotState = "bundled_symlink"
     THEN /\ slotState' = "empty"
          /\ UNCHANGED falseUninstallErr
     ELSE IF slotState = "bundled_copy"
          THEN IF SymmetricCopyUninstall
               THEN /\ slotState' = "empty"
                    /\ UNCHANGED falseUninstallErr
               ELSE /\ falseUninstallErr' = TRUE
                    /\ UNCHANGED slotState
          ELSE IF slotState = "managed_copy" /\ ~SymmetricCopyUninstall
               THEN /\ falseUninstallErr' = TRUE
                    /\ UNCHANGED slotState
               ELSE UNCHANGED <<slotState, falseUninstallErr>>
  /\ UNCHANGED <<libraryManagesSelf, foreignClobbered, doubleTrashCrash>>

Next ==
  \/ ToggleLibraryManagesSelf
  \/ SyncExport("symlink")
  \/ SyncExport("copy")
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

====
