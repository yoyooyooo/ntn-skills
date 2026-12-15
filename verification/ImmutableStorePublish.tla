---- MODULE ImmutableStorePublish ----
EXTENDS Naturals

CONSTANTS
  MaxRev,               \* e.g. 4
  KeepRecentCount,      \* e.g. 3
  AtomicPublish,        \* TRUE => write staging + manifest then rename; FALSE (Broken) => mutate store in place
  RespectExportGuard    \* TRUE => never prune active export target; FALSE (Broken) => ignore active export

VARIABLES
  nextRev,              \* next revision id to materialize (1..MaxRev)
  stagingState,         \* [1..MaxRev -> "none" | "partial_files" | "verified_manifest"]
  storeState,           \* [1..MaxRev -> "absent" | "partial" | "complete"]
  publishedOrder,       \* subset of 1..MaxRev currently in store
  oldRevs,              \* subset of publishedOrder past grace window (default 24h)
  exportTarget,         \* 0 (none) or r \in 1..MaxRev
  tmpSymlink            \* 0 (none) or r \in 1..MaxRev

vars == <<nextRev, stagingState, storeState, publishedOrder, oldRevs, exportTarget, tmpSymlink>>

Revs == 1..MaxRev

Init ==
  /\ nextRev = 1
  /\ stagingState = [r \in Revs |-> "none"]
  /\ storeState = [r \in Revs |-> "absent"]
  /\ publishedOrder = {}
  /\ oldRevs = {}
  /\ exportTarget = 0
  /\ tmpSymlink = 0

\* Non-atomic step 1: write partial files into staging (or directly into store if AtomicPublish = FALSE)
BeginMaterialize ==
  /\ nextRev <= MaxRev
  /\ LET r == nextRev IN
     /\ nextRev' = nextRev + 1
     /\ IF AtomicPublish
        THEN /\ stagingState' = [stagingState EXCEPT ![r] = "partial_files"]
             /\ UNCHANGED <<storeState, publishedOrder>>
        ELSE /\ storeState' = [storeState EXCEPT ![r] = "partial"]
             /\ publishedOrder' = publishedOrder \cup {r}
             /\ UNCHANGED stagingState
  /\ UNCHANGED <<oldRevs, exportTarget, tmpSymlink>>

\* Process crash mid-staging: leaves incomplete staging directory behind (must never corrupt store or export!)
AbortStaging(r) ==
  /\ stagingState[r] = "partial_files"
  /\ stagingState' = [stagingState EXCEPT ![r] = "none"]
  /\ UNCHANGED <<nextRev, storeState, publishedOrder, oldRevs, exportTarget, tmpSymlink>>

\* Non-atomic step 2: finish SHA256 manifest in staging
VerifyStagingManifest(r) ==
  /\ AtomicPublish
  /\ stagingState[r] = "partial_files"
  /\ stagingState' = [stagingState EXCEPT ![r] = "verified_manifest"]
  /\ UNCHANGED <<nextRev, storeState, publishedOrder, oldRevs, exportTarget, tmpSymlink>>

\* Non-atomic step 3: atomic rename staging -> immutable store/<lib>/<skill>/<rev>
CommitRenameToStore(r) ==
  /\ IF AtomicPublish
     THEN /\ stagingState[r] = "verified_manifest"
          /\ stagingState' = [stagingState EXCEPT ![r] = "none"]
          /\ storeState' = [storeState EXCEPT ![r] = "complete"]
          /\ publishedOrder' = publishedOrder \cup {r}
     ELSE /\ storeState[r] = "partial"
          /\ storeState' = [storeState EXCEPT ![r] = "complete"]
          /\ UNCHANGED <<stagingState, publishedOrder>>
  /\ UNCHANGED <<nextRev, oldRevs, exportTarget, tmpSymlink>>

\* Step 4a & 4b: atomic symlink replacement (`symlink(tmp) -> rename(tmp, exportTarget)`)
StageExportSymlink(r) ==
  /\ r \in publishedOrder
  /\ (AtomicPublish => storeState[r] = "complete")
  /\ tmpSymlink' = r
  /\ UNCHANGED <<nextRev, stagingState, storeState, publishedOrder, oldRevs, exportTarget>>

CommitExportRename ==
  /\ tmpSymlink # 0
  /\ exportTarget' = tmpSymlink
  /\ tmpSymlink' = 0
  /\ UNCHANGED <<nextRev, stagingState, storeState, publishedOrder, oldRevs>>

\* Time advances past grace window (default 24h) for some published revision r
AgeRevisionPast14Days(r) ==
  /\ r \in publishedOrder
  /\ r \notin oldRevs
  /\ oldRevs' = oldRevs \cup {r}
  /\ UNCHANGED <<nextRev, stagingState, storeState, publishedOrder, exportTarget, tmpSymlink>>

\* Reachability GC: prune r only if past grace window, outside optional KeepRecentCount floor (0 in v2), and NOT active/in-flight export!
CountPublishedFrom(r, S) ==
  LET count[i \in 1..(MaxRev + 1)] ==
        IF i > MaxRev THEN 0
        ELSE (IF i >= r /\ i \in S THEN 1 ELSE 0) + count[i + 1]
  IN count[1]

IsWithinNewestK(r, S) ==
  CountPublishedFrom(r, S) <= KeepRecentCount

PruneRevision(r) ==
  /\ r \in oldRevs
  /\ ~IsWithinNewestK(r, publishedOrder)
  /\ (RespectExportGuard => (r # exportTarget /\ r # tmpSymlink))
  /\ publishedOrder' = publishedOrder \ {r}
  /\ oldRevs' = oldRevs \ {r}
  /\ storeState' = [storeState EXCEPT ![r] = "absent"]
  /\ UNCHANGED <<nextRev, stagingState, exportTarget, tmpSymlink>>

StutterAtEnd ==
  /\ nextRev > MaxRev
  /\ UNCHANGED vars

Next ==
  \/ BeginMaterialize
  \/ \E r \in Revs :
       \/ AbortStaging(r)
       \/ VerifyStagingManifest(r)
       \/ CommitRenameToStore(r)
       \/ StageExportSymlink(r)
       \/ AgeRevisionPast14Days(r)
       \/ PruneRevision(r)
  \/ CommitExportRename
  \/ StutterAtEnd

\* Invariant 1: No published store entry is ever half-written ("partial")
InvNoTornPackage ==
  \A r \in publishedOrder : storeState[r] = "complete"

\* Invariant 2: Active export symlink NEVER dangles or points to a non-complete package due to concurrent GC
InvNoDanglingExport ==
  exportTarget # 0 => (exportTarget \in publishedOrder /\ storeState[exportTarget] = "complete")

====
