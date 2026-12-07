---- MODULE SyncOverlapWindow ----
EXTENDS Naturals

CONSTANTS
  MaxMinute,      \* e.g. 4
  MaxVer,         \* e.g. 3
  UseOverlap,     \* TRUE => >= watermark - 2; FALSE (Broken) => strictly > watermark
  UseSettledBit   \* TRUE => re-read body until minute bucket settles; FALSE (Broken) => trust timestamp alone

VARIABLES
  clock,            \* authoritative server minute in 1..MaxMinute
  remoteVer,        \* latest content version on Notion page (1..MaxVer)
  remoteEditMin,    \* Notion last_edited_time truncated to integer minute!
  watermark,        \* client saved server watermark minute (0 = none)
  localVer,         \* client materialized content version (0 = none)
  cachedMin,        \* client cached lastEditedTime for mainHashCache
  settled,          \* BOOLEAN: whether mainHashCache entry is minute-settled
  syncPhase,        \* "idle" | "queried"
  inDelta,          \* BOOLEAN: whether page matched queryDelta in current sync
  queriedMin,       \* snapshot of remoteEditMin returned by queryDelta
  queriedClock,     \* authoritative server clock returned in HTTP Date header at queryDelta
  syncStartedQuiet, \* BOOLEAN: whether sync started >= 2 mins after last edit with no mid-sync edit
  syncedAfterQuiet  \* BOOLEAN: whether a full sync cycle ran uninterrupted >= 2 mins after last remote edit

vars == <<clock, remoteVer, remoteEditMin, watermark, localVer, cachedMin, settled, syncPhase, inDelta, queriedMin, queriedClock, syncStartedQuiet, syncedAfterQuiet>>

Init ==
  /\ clock = 1
  /\ remoteVer = 1
  /\ remoteEditMin = 1
  /\ watermark = 0
  /\ localVer = 0
  /\ cachedMin = 0
  /\ settled = FALSE
  /\ syncPhase = "idle"
  /\ inDelta = FALSE
  /\ queriedMin = 0
  /\ queriedClock = 0
  /\ syncStartedQuiet = FALSE
  /\ syncedAfterQuiet = FALSE

\* Human edits Notion page on the web at ANY moment (including mid-sync while syncPhase = "queried"!)
WebEdit ==
  /\ remoteVer < MaxVer
  /\ remoteVer' = remoteVer + 1
  /\ remoteEditMin' = clock       \* Truncated to integer minute `clock` (:00.000Z)!
  /\ syncStartedQuiet' = FALSE
  /\ syncedAfterQuiet' = FALSE
  /\ UNCHANGED <<clock, watermark, localVer, cachedMin, settled, syncPhase, inDelta, queriedMin, queriedClock>>

\* Step 1 of non-atomic incremental sync: queryDelta snapshots delta rows and authoritative server HTTP Date
SyncQueryDelta ==
  /\ syncPhase = "idle"
  /\ LET threshold == IF watermark = 0 THEN 0
                      ELSE IF UseOverlap THEN (IF watermark >= 2 THEN watermark - 2 ELSE 0)
                      ELSE watermark
         hit == IF UseOverlap
                THEN (watermark = 0 \/ remoteEditMin >= threshold)
                ELSE (watermark = 0 \/ remoteEditMin > threshold)
     IN /\ inDelta' = hit
        /\ queriedMin' = IF hit THEN remoteEditMin ELSE 0
        /\ queriedClock' = clock
        /\ syncStartedQuiet' = (clock - remoteEditMin >= 2)
  /\ syncPhase' = "queried"
  /\ UNCHANGED <<clock, remoteVer, remoteEditMin, watermark, localVer, cachedMin, settled, syncedAfterQuiet>>

\* Step 2 of non-atomic incremental sync: check body cache & settle bit using snapshot coordinates, read live body if needed
SyncReadAndCommit ==
  /\ syncPhase = "queried"
  /\ LET nextWm == IF inDelta /\ queriedMin > watermark THEN queriedMin ELSE watermark
         minuteSettled == (queriedClock - queriedMin >= 2)
         needsBodyRead ==
           /\ inDelta
           /\ \/ localVer = 0
              \/ cachedMin # queriedMin
              \/ (UseSettledBit /\ ~settled)
     IN /\ watermark' = nextWm
        /\ IF needsBodyRead
           THEN /\ localVer' = remoteVer
                /\ cachedMin' = queriedMin
                /\ settled' = minuteSettled
           ELSE UNCHANGED <<localVer, cachedMin, settled>>
        /\ syncedAfterQuiet' = syncStartedQuiet
        /\ syncStartedQuiet' = FALSE
        /\ syncPhase' = "idle"
        /\ inDelta' = FALSE
        /\ queriedMin' = 0
        /\ queriedClock' = 0
  /\ UNCHANGED <<clock, remoteVer, remoteEditMin>>

\* Server minute advances at ANY moment (including mid-sync while syncPhase = "queried"!)
TickMinute ==
  /\ clock < MaxMinute
  /\ clock' = clock + 1
  /\ UNCHANGED <<remoteVer, remoteEditMin, watermark, localVer, cachedMin, settled, syncPhase, inDelta, queriedMin, queriedClock, syncStartedQuiet, syncedAfterQuiet>>

StutterAtEnd ==
  /\ clock = MaxMinute
  /\ syncPhase = "idle"
  /\ UNCHANGED vars

Next ==
  \/ WebEdit
  \/ SyncQueryDelta
  \/ SyncReadAndCommit
  \/ TickMinute
  \/ StutterAtEnd

\* Safety/Convergence Invariant:
\* Once >= 2 server minutes have elapsed since the last Notion web edit and one incremental sync runs to completion,
\* localVer MUST equal remoteVer (even across same-minute double edits and mid-sync concurrent web edits!).
InvSettledMatchesRemote ==
  syncedAfterQuiet => (localVer = remoteVer)

====
