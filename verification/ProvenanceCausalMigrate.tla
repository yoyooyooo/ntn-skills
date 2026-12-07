---- MODULE ProvenanceCausalMigrate ----
EXTENDS Naturals

CONSTANTS
  CausalCrossOrder,       \* TRUE => push RepoB & rebind Notion BEFORE deleting RepoA; FALSE (Broken) => delete RepoA first
  AtomicSameRepoMove,     \* TRUE => relocating path inside RepoA removes old path in same commit; FALSE (Broken) => leaves ghost copy
  ProtectZeroForkOnDelete \* TRUE => upstream delete auto-detaches zero-fork custom skill; FALSE (Broken) => silently retires it

VARIABLES
  origin,                 \* "notion" | "repoA" | "repoB"
  sourcePath,             \* "none" | "p1" | "p2"
  repoAPaths,             \* SUBSET {"p1", "p2"} currently committed in RepoA
  repoBPaths,             \* SUBSET {"p1"} currently committed in RepoB
  crossPhase,             \* "idle" | "pushed_target" | "deleted_old_early"
  retired,                \* BOOLEAN: whether Notion marked skill Status=retired
  zeroForkCustom          \* BOOLEAN: whether Custom Description or Local Patch is active

vars == <<origin, sourcePath, repoAPaths, repoBPaths, crossPhase, retired, zeroForkCustom>>

Init ==
  /\ origin = "notion"
  /\ sourcePath = "none"
  /\ repoAPaths = {}
  /\ repoBPaths = {}
  /\ crossPhase = "idle"
  /\ retired = FALSE
  /\ zeroForkCustom = FALSE

\* 1. Graduate Notion draft -> RepoA at p1
GraduateToRepoA ==
  /\ ~retired
  /\ crossPhase = "idle"
  /\ origin = "notion"
  /\ origin' = "repoA"
  /\ sourcePath' = "p1"
  /\ repoAPaths' = {"p1"}
  /\ zeroForkCustom' = FALSE
  /\ UNCHANGED <<repoBPaths, crossPhase, retired>>

\* 2. User enables zero-fork Custom Description or Local Patch on an attached skill
EnableZeroForkCustom ==
  /\ ~retired
  /\ crossPhase = "idle"
  /\ origin \in {"repoA", "repoB"}
  /\ ~zeroForkCustom
  /\ zeroForkCustom' = TRUE
  /\ UNCHANGED <<origin, sourcePath, repoAPaths, repoBPaths, crossPhase, retired>>

\* 3. Same-repo relocation inside RepoA: p1 -> p2 (`migrate --to-repo repoA --subdir ops --push`)
RelocateInsideRepoA ==
  /\ ~retired
  /\ crossPhase = "idle"
  /\ origin = "repoA"
  /\ sourcePath = "p1"
  /\ sourcePath' = "p2"
  /\ repoAPaths' = IF AtomicSameRepoMove THEN (repoAPaths \ {"p1"}) \cup {"p2"} ELSE repoAPaths \cup {"p2"}
  /\ zeroForkCustom' = FALSE
  /\ UNCHANGED <<origin, repoBPaths, crossPhase, retired>>

\* 4a. Cross-repo migration step 1 (`RepoA -> RepoB`)
BeginCrossMigrateToRepoB ==
  /\ ~retired
  /\ crossPhase = "idle"
  /\ origin = "repoA"
  /\ sourcePath \in repoAPaths
  /\ IF CausalCrossOrder
     THEN /\ repoBPaths' = {"p1"}
          /\ crossPhase' = "pushed_target"
          /\ UNCHANGED repoAPaths
     ELSE /\ repoAPaths' = {}
          /\ crossPhase' = "deleted_old_early"
          /\ UNCHANGED repoBPaths
  /\ UNCHANGED <<origin, sourcePath, retired, zeroForkCustom>>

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
  /\ UNCHANGED retired

\* 5. External upstream commit deletes skill folder in RepoA (outside migrate)
ExternalUpstreamDeleteInRepoA ==
  /\ ~retired
  /\ crossPhase = "idle"
  /\ origin = "repoA"
  /\ repoAPaths # {}
  /\ repoAPaths' = {}
  /\ UNCHANGED <<origin, sourcePath, repoBPaths, crossPhase, retired, zeroForkCustom>>

\* 6. Background `upstream apply` runs on RepoA at ANY moment (including mid-migration!)
BackgroundUpstreamApplyRepoA ==
  /\ ~retired
  /\ origin = "repoA"
  /\ IF sourcePath \in repoAPaths
     THEN UNCHANGED <<origin, sourcePath, retired, zeroForkCustom>>
     ELSE IF ProtectZeroForkOnDelete /\ zeroForkCustom
          THEN \* Auto-detach & bake zero-fork customization into Notion-native skill!
               /\ origin' = "notion"
               /\ sourcePath' = "none"
               /\ zeroForkCustom' = FALSE
               /\ UNCHANGED retired
          ELSE /\ retired' = TRUE
               /\ UNCHANGED <<origin, sourcePath, zeroForkCustom>>
  /\ UNCHANGED <<repoAPaths, repoBPaths, crossPhase>>

\* 7. Explicit detach from RepoB back to Notion-native
DetachFromRepoB ==
  /\ ~retired
  /\ crossPhase = "idle"
  /\ origin = "repoB"
  /\ origin' = "notion"
  /\ sourcePath' = "none"
  /\ repoBPaths' = {}
  /\ zeroForkCustom' = FALSE
  /\ UNCHANGED <<repoAPaths, crossPhase, retired>>

Done ==
  /\ retired
  /\ UNCHANGED vars

Next ==
  \/ GraduateToRepoA
  \/ EnableZeroForkCustom
  \/ RelocateInsideRepoA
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

====
