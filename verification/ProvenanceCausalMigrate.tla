---- MODULE ProvenanceCausalMigrate ----
EXTENDS Naturals

CONSTANTS
  CausalCrossOrder,       \* TRUE => push RepoB & rebind Notion BEFORE deleting RepoA; FALSE (Broken) => delete RepoA first
  AtomicSameRepoMove,     \* TRUE => relocating path inside RepoA removes old path in same commit; FALSE (Broken) => leaves ghost copy
  ProtectZeroForkOnDelete,\* TRUE => upstream delete auto-detaches zero-fork custom skill; FALSE (Broken) => silently retires it
  HealActiveOnRebind      \* TRUE => Step 3 Notion rebind explicitly restores status=active/enabled=true; FALSE (Broken) => cross-host race leaves retired

VARIABLES
  origin,                 \* "notion" | "repoA" | "repoB"
  sourcePath,             \* "none" | "p1" | "p2"
  repoAPaths,             \* SUBSET {"p1", "p2"} currently committed in RepoA
  repoBPaths,             \* SUBSET {"p1"} currently committed in RepoB
  crossPhase,             \* "idle" | "pushed_target" | "deleted_old_early"
  relocatePhase,          \* "idle" | "git_pushed" (two-step non-atomic same-repo relocation!)
  externalDeleted,        \* BOOLEAN: whether an external upstream commit genuinely deleted the skill in RepoA
  retired,                \* BOOLEAN: whether Notion marked skill Status=retired
  zeroForkCustom          \* BOOLEAN: whether Custom Description or Local Patch is active

vars == <<origin, sourcePath, repoAPaths, repoBPaths, crossPhase, relocatePhase, externalDeleted, retired, zeroForkCustom>>

Init ==
  /\ origin = "notion"
  /\ sourcePath = "none"
  /\ repoAPaths = {}
  /\ repoBPaths = {}
  /\ crossPhase = "idle"
  /\ relocatePhase = "idle"
  /\ externalDeleted = FALSE
  /\ retired = FALSE
  /\ zeroForkCustom = FALSE

\* 1. Graduate Notion draft -> RepoA at p1
GraduateToRepoA ==
  /\ ~retired
  /\ crossPhase = "idle"
  /\ relocatePhase = "idle"
  /\ origin = "notion"
  /\ origin' = "repoA"
  /\ sourcePath' = "p1"
  /\ repoAPaths' = {"p1"}
  /\ externalDeleted' = FALSE
  /\ zeroForkCustom' = FALSE
  /\ UNCHANGED <<repoBPaths, crossPhase, relocatePhase, retired>>

\* 2. User enables zero-fork Custom Description or Local Patch on an attached skill
EnableZeroForkCustom ==
  /\ ~retired
  /\ crossPhase = "idle"
  /\ relocatePhase = "idle"
  /\ origin \in {"repoA", "repoB"}
  /\ ~zeroForkCustom
  /\ zeroForkCustom' = TRUE
  /\ UNCHANGED <<origin, sourcePath, repoAPaths, repoBPaths, crossPhase, relocatePhase, externalDeleted, retired>>

\* 3a. Same-repo relocation Step 1: atomic Git commit moves p1 -> p2 in RepoA BEFORE Notion rebind finishes
BeginSameRepoRelocate ==
  /\ ~retired
  /\ crossPhase = "idle"
  /\ relocatePhase = "idle"
  /\ origin = "repoA"
  /\ sourcePath = "p1"
  /\ "p1" \in repoAPaths
  /\ repoAPaths' = IF AtomicSameRepoMove THEN (repoAPaths \ {"p1"}) \cup {"p2"} ELSE repoAPaths \cup {"p2"}
  /\ relocatePhase' = "git_pushed"
  /\ UNCHANGED <<origin, sourcePath, repoBPaths, crossPhase, externalDeleted, retired, zeroForkCustom>>

\* 3b. Same-repo relocation Step 2: Notion updateSkillProps rebinds sourcePath -> p2 and restores active status
FinishSameRepoRelocate ==
  /\ relocatePhase = "git_pushed"
  /\ origin' = "repoA"
  /\ sourcePath' = "p2"
  /\ relocatePhase' = "idle"
  /\ zeroForkCustom' = FALSE
  /\ retired' = IF HealActiveOnRebind THEN FALSE ELSE retired
  /\ UNCHANGED <<repoAPaths, repoBPaths, crossPhase, externalDeleted>>

\* 4a. Cross-repo migration step 1 (`RepoA -> RepoB`)
BeginCrossMigrateToRepoB ==
  /\ ~retired
  /\ crossPhase = "idle"
  /\ relocatePhase = "idle"
  /\ origin = "repoA"
  /\ sourcePath \in repoAPaths
  /\ IF CausalCrossOrder
     THEN /\ repoBPaths' = {"p1"}
          /\ crossPhase' = "pushed_target"
          /\ UNCHANGED repoAPaths
     ELSE /\ repoAPaths' = {}
          /\ crossPhase' = "deleted_old_early"
          /\ UNCHANGED repoBPaths
  /\ UNCHANGED <<origin, sourcePath, relocatePhase, externalDeleted, retired, zeroForkCustom>>

\* 4b. Cross-repo migration step 2: rebind Notion Origin -> RepoB, then clean RepoA
FinishCrossMigrateToRepoB ==
  /\ ~retired
  /\ crossPhase \in {"pushed_target", "deleted_old_early"}
  /\ origin' = "repoB"
  /\ sourcePath' = "p1"
  /\ repoBPaths' = {"p1"}
  /\ repoAPaths' = {}
  /\ crossPhase' = "idle"
  /\ zeroForkCustom' = FALSE
  /\ UNCHANGED <<relocatePhase, externalDeleted, retired>>

\* 5. External upstream commit deletes skill folder in RepoA (outside migrate)
ExternalUpstreamDeleteInRepoA ==
  /\ ~retired
  /\ crossPhase = "idle"
  /\ relocatePhase = "idle"
  /\ origin = "repoA"
  /\ repoAPaths # {}
  /\ repoAPaths' = {}
  /\ externalDeleted' = TRUE
  /\ UNCHANGED <<origin, sourcePath, repoBPaths, crossPhase, relocatePhase, retired, zeroForkCustom>>

\* 6. Remote/background `upstream apply` runs on RepoA at ANY moment (including between Step 3a and Step 3b!)
BackgroundUpstreamApplyRepoA ==
  /\ ~retired
  /\ origin = "repoA"
  /\ IF sourcePath \in repoAPaths
     THEN UNCHANGED <<origin, sourcePath, retired, zeroForkCustom>>
     ELSE IF ProtectZeroForkOnDelete /\ zeroForkCustom
          THEN /\ origin' = "notion"
               /\ sourcePath' = "none"
               /\ zeroForkCustom' = FALSE
               /\ UNCHANGED retired
          ELSE /\ retired' = TRUE
               /\ UNCHANGED <<origin, sourcePath, zeroForkCustom>>
  /\ UNCHANGED <<repoAPaths, repoBPaths, crossPhase, relocatePhase, externalDeleted>>

\* 7. Explicit detach from RepoB back to Notion-native
DetachFromRepoB ==
  /\ ~retired
  /\ crossPhase = "idle"
  /\ relocatePhase = "idle"
  /\ origin = "repoB"
  /\ origin' = "notion"
  /\ sourcePath' = "none"
  /\ repoBPaths' = {}
  /\ zeroForkCustom' = FALSE
  /\ UNCHANGED <<repoAPaths, crossPhase, relocatePhase, externalDeleted, retired>>

Done ==
  /\ retired
  /\ relocatePhase = "idle"
  /\ UNCHANGED vars

Next ==
  \/ GraduateToRepoA
  \/ EnableZeroForkCustom
  \/ BeginSameRepoRelocate
  \/ FinishSameRepoRelocate
  \/ BeginCrossMigrateToRepoB
  \/ FinishCrossMigrateToRepoB
  \/ ExternalUpstreamDeleteInRepoA
  \/ BackgroundUpstreamApplyRepoA
  \/ DetachFromRepoB
  \/ Done

\* Invariant 1: Background `upstream apply` during an active cross-repo migration NEVER falsely retires the skill
InvNoFalseRetireDuringCrossMigrate ==
  crossPhase # "idle" => ~retired

\* Invariant 2: Same-repo relocation NEVER leaves two duplicate skill directories in RepoA
InvNoDuplicateRepoSkillPaths ==
  ~("p1" \in repoAPaths /\ "p2" \in repoAPaths)

\* Invariant 3: A skill with active zero-fork customization (Custom Description / Local Patch) is NEVER silently retired
InvZeroForkCustomNeverSilentlyRetired ==
  zeroForkCustom => ~retired

\* Invariant 4: Even if a cross-host `upstream apply` races mid-relocation, completing relocation converges active (~retired)
InvSameRepoRelocateConvergesActive ==
  (relocatePhase = "idle" /\ crossPhase = "idle" /\ ~externalDeleted) => ~retired

====
