---- MODULE ProvenanceCausalMigrate ----
EXTENDS Naturals

CONSTANTS
  CausalCrossOrder,       \* TRUE => push RepoB & rebind Notion BEFORE deleting RepoA; FALSE (Broken) => delete RepoA first
  AtomicSameRepoMove,     \* TRUE => relocating path inside RepoA removes old path in same commit; FALSE (Broken) => leaves ghost copy
  ProtectZeroForkOnDelete,\* TRUE => upstream delete auto-detaches zero-fork custom skill; FALSE (Broken) => silently retires it
  HealActiveOnRebind,     \* TRUE => Step 3 Notion rebind explicitly restores status=active/enabled=true; FALSE (Broken) => cross-host race leaves retired
  DeferRebindUntilPrMerged\* TRUE => migrate --pr keeps Notion on RepoA until PR merges & attach --rm-from-repo runs; FALSE (Broken) => rebinds early

VARIABLES
  origin,                 \* "notion" | "repoA" | "repoB"
  sourcePath,             \* "none" | "p1" | "p2"
  repoAPaths,             \* SUBSET {"p1", "p2"} currently committed in RepoA
  repoBPaths,             \* SUBSET {"p1"} currently committed in RepoB
  crossPhase,             \* "idle" | "pushed_target" | "deleted_old_early"
  relocatePhase,          \* "idle" | "git_pushed" (two-step non-atomic same-repo relocation!)
  prPhase,                \* "idle" | "pr_open" | "pr_merged" (protected-branch PR workflow)
  externalDeleted,        \* BOOLEAN: whether an external upstream commit genuinely deleted the skill in RepoA
  retired,                \* BOOLEAN: whether Notion marked skill Status=retired
  zeroForkCustom          \* BOOLEAN: whether Custom Description or Local Patch is active

vars == <<origin, sourcePath, repoAPaths, repoBPaths, crossPhase, relocatePhase, prPhase, externalDeleted, retired, zeroForkCustom>>

Init ==
  /\ origin = "notion"
  /\ sourcePath = "none"
  /\ repoAPaths = {}
  /\ repoBPaths = {}
  /\ crossPhase = "idle"
  /\ relocatePhase = "idle"
  /\ prPhase = "idle"
  /\ externalDeleted = FALSE
  /\ retired = FALSE
  /\ zeroForkCustom = FALSE

\* 1. Graduate Notion draft -> RepoA at p1
GraduateToRepoA ==
  /\ ~retired
  /\ crossPhase = "idle"
  /\ relocatePhase = "idle"
  /\ prPhase = "idle"
  /\ origin = "notion"
  /\ origin' = "repoA"
  /\ sourcePath' = "p1"
  /\ repoAPaths' = {"p1"}
  /\ externalDeleted' = FALSE
  /\ zeroForkCustom' = FALSE
  /\ UNCHANGED <<repoBPaths, crossPhase, relocatePhase, prPhase, retired>>

\* 2. User enables zero-fork Custom Description or Local Patch on an attached skill
EnableZeroForkCustom ==
  /\ ~retired
  /\ crossPhase = "idle"
  /\ relocatePhase = "idle"
  /\ prPhase = "idle"
  /\ origin \in {"repoA", "repoB"}
  /\ ~zeroForkCustom
  /\ zeroForkCustom' = TRUE
  /\ UNCHANGED <<origin, sourcePath, repoAPaths, repoBPaths, crossPhase, relocatePhase, prPhase, externalDeleted, retired>>

\* 3a. Same-repo relocation Step 1: atomic Git commit moves p1 -> p2 in RepoA BEFORE Notion rebind finishes
BeginSameRepoRelocate ==
  /\ ~retired
  /\ crossPhase = "idle"
  /\ relocatePhase = "idle"
  /\ prPhase = "idle"
  /\ origin = "repoA"
  /\ sourcePath = "p1"
  /\ "p1" \in repoAPaths
  /\ repoAPaths' = IF AtomicSameRepoMove THEN (repoAPaths \ {"p1"}) \cup {"p2"} ELSE repoAPaths \cup {"p2"}
  /\ relocatePhase' = "git_pushed"
  /\ UNCHANGED <<origin, sourcePath, repoBPaths, crossPhase, prPhase, externalDeleted, retired, zeroForkCustom>>

\* 3b. Same-repo relocation Step 2: Notion updateSkillProps rebinds sourcePath -> p2 and restores active status
FinishSameRepoRelocate ==
  /\ relocatePhase = "git_pushed"
  /\ origin' = "repoA"
  /\ sourcePath' = "p2"
  /\ relocatePhase' = "idle"
  /\ zeroForkCustom' = FALSE
  /\ retired' = IF HealActiveOnRebind THEN FALSE ELSE retired
  /\ UNCHANGED <<repoAPaths, repoBPaths, crossPhase, prPhase, externalDeleted>>

\* 4a. Cross-repo migration step 1 (`RepoA -> RepoB`)
BeginCrossMigrateToRepoB ==
  /\ ~retired
  /\ crossPhase = "idle"
  /\ relocatePhase = "idle"
  /\ prPhase = "idle"
  /\ origin = "repoA"
  /\ sourcePath \in repoAPaths
  /\ IF CausalCrossOrder
     THEN /\ repoBPaths' = {"p1"}
          /\ crossPhase' = "pushed_target"
          /\ UNCHANGED repoAPaths
     ELSE /\ repoAPaths' = {}
          /\ crossPhase' = "deleted_old_early"
          /\ UNCHANGED repoBPaths
  /\ UNCHANGED <<origin, sourcePath, relocatePhase, prPhase, externalDeleted, retired, zeroForkCustom>>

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
  /\ UNCHANGED <<relocatePhase, prPhase, externalDeleted, retired>>

\* 4c. Protected-branch PR workflow Step 1 (`migrate --pr` pushes working branch to RepoB, PR not merged yet)
OpenCrossPrToRepoB ==
  /\ ~retired
  /\ crossPhase = "idle"
  /\ relocatePhase = "idle"
  /\ prPhase = "idle"
  /\ origin = "repoA"
  /\ sourcePath \in repoAPaths
  /\ repoBPaths = {}
  /\ prPhase' = "pr_open"
  /\ IF DeferRebindUntilPrMerged
     THEN UNCHANGED <<origin, sourcePath, repoAPaths, repoBPaths, zeroForkCustom>>
     ELSE /\ origin' = "repoB"
          /\ sourcePath' = "p1"
          /\ zeroForkCustom' = FALSE
          /\ UNCHANGED <<repoAPaths, repoBPaths>>
  /\ UNCHANGED <<crossPhase, relocatePhase, externalDeleted, retired>>

\* 4d. Protected-branch PR workflow Step 2 (PR merges `--rebase` into RepoB base branch)
MergeCrossPrInRepoB ==
  /\ prPhase = "pr_open"
  /\ repoBPaths' = {"p1"}
  /\ prPhase' = "pr_merged"
  /\ UNCHANGED <<origin, sourcePath, repoAPaths, crossPhase, relocatePhase, externalDeleted, retired, zeroForkCustom>>

\* 4e. Protected-branch PR workflow Step 3 (`attach --source repoB --clear-patches --rm-from-repo repoA --push`)
AttachAndCleanAfterPrMerge ==
  /\ ~retired
  /\ prPhase = "pr_merged"
  /\ "p1" \in repoBPaths
  /\ origin' = "repoB"
  /\ sourcePath' = "p1"
  /\ repoAPaths' = {}
  /\ prPhase' = "idle"
  /\ zeroForkCustom' = FALSE
  /\ retired' = IF HealActiveOnRebind THEN FALSE ELSE retired
  /\ UNCHANGED <<repoBPaths, crossPhase, relocatePhase, externalDeleted>>

\* 5. External upstream commit deletes skill folder in RepoA (outside migrate)
ExternalUpstreamDeleteInRepoA ==
  /\ ~retired
  /\ crossPhase = "idle"
  /\ relocatePhase = "idle"
  /\ prPhase = "idle"
  /\ origin = "repoA"
  /\ repoAPaths # {}
  /\ repoAPaths' = {}
  /\ externalDeleted' = TRUE
  /\ UNCHANGED <<origin, sourcePath, repoBPaths, crossPhase, relocatePhase, prPhase, retired, zeroForkCustom>>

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
  /\ UNCHANGED <<repoAPaths, repoBPaths, crossPhase, relocatePhase, prPhase, externalDeleted>>

\* 6b. Remote/background `upstream apply` runs on RepoB base branch while PR is still open
BackgroundUpstreamApplyRepoB ==
  /\ ~retired
  /\ origin = "repoB"
  /\ IF sourcePath \in repoBPaths
     THEN UNCHANGED <<origin, sourcePath, retired, zeroForkCustom>>
     ELSE IF ProtectZeroForkOnDelete /\ zeroForkCustom
          THEN /\ origin' = "notion"
               /\ sourcePath' = "none"
               /\ zeroForkCustom' = FALSE
               /\ UNCHANGED retired
          ELSE /\ retired' = TRUE
               /\ UNCHANGED <<origin, sourcePath, zeroForkCustom>>
  /\ UNCHANGED <<repoAPaths, repoBPaths, crossPhase, relocatePhase, prPhase, externalDeleted>>

\* 7. Explicit detach from RepoB back to Notion-native
DetachFromRepoB ==
  /\ ~retired
  /\ crossPhase = "idle"
  /\ relocatePhase = "idle"
  /\ prPhase = "idle"
  /\ origin = "repoB"
  /\ origin' = "notion"
  /\ sourcePath' = "none"
  /\ repoBPaths' = {}
  /\ zeroForkCustom' = FALSE
  /\ UNCHANGED <<repoAPaths, crossPhase, relocatePhase, prPhase, externalDeleted, retired>>

Done ==
  /\ retired
  /\ relocatePhase = "idle"
  /\ prPhase = "idle"
  /\ UNCHANGED vars

Next ==
  \/ GraduateToRepoA
  \/ EnableZeroForkCustom
  \/ BeginSameRepoRelocate
  \/ FinishSameRepoRelocate
  \/ BeginCrossMigrateToRepoB
  \/ FinishCrossMigrateToRepoB
  \/ OpenCrossPrToRepoB
  \/ MergeCrossPrInRepoB
  \/ AttachAndCleanAfterPrMerge
  \/ ExternalUpstreamDeleteInRepoA
  \/ BackgroundUpstreamApplyRepoA
  \/ BackgroundUpstreamApplyRepoB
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
  (relocatePhase = "idle" /\ crossPhase = "idle" /\ prPhase = "idle" /\ ~externalDeleted) => ~retired

\* Invariant 5: An unmerged PR (`migrate --pr`) NEVER prematurely rebinds Notion Origin to RepoB or triggers retirement
InvUnmergedPrNeverPrematurelyRebindsOrRetires ==
  (prPhase # "idle") => (~retired /\ (prPhase = "pr_open" => origin # "repoB"))

====
