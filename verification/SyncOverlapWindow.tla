---- MODULE SyncOverlapWindow ----
EXTENDS Naturals

CONSTANTS
  MaxMinute,      \* e.g. 4
  MaxVer,         \* e.g. 3
  UseOverlap,     \* TRUE => >= watermark - 2; FALSE (Broken) => strictly > watermark
  UseSettledBit   \* TRUE => re-read body until minute bucket settles; FALSE (Broken) => trust timestamp alone

VARIABLES
  clock,          \* current wall-clock minute in 1..MaxMinute
  remoteVer,      \* latest content version on Notion page (1..MaxVer)
  remoteEditMin,  \* Notion last_edited_time truncated to integer minute!
  watermark,      \* client saved server watermark minute (0 = none)
  localVer,       \* client materialized content version (0 = none)
  cachedMin,      \* client cached lastEditedTime for mainHashCache
  settled,        \* BOOLEAN: whether mainHashCache entry is minute-settled
  syncPhase,      \* "idle" | "queried"
  inDelta,        \* BOOLEAN: whether page matched queryDelta in current sync
  syncedAfterQuiet \* BOOLEAN: whether a full sync cycle ran >= 2 mins after last remote edit

vars == <<clock, remoteVer, remoteEditMin, watermark, localVer, cachedMin, settled, syncPhase, inDelta, syncedAfterQuiet>>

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
  /\ syncedAfterQuiet = FALSE

\* Human edits Notion page on the web (potentially TWICE within the SAME integer minute `clock`!)
WebEdit ==
  /\ syncPhase = "idle"
  /\ remoteVer < MaxVer
  /\ remoteVer' = remoteVer + 1
  /\ remoteEditMin' = clock       \* Truncated to integer minute `clock` (:00.000Z)!
  /\ syncedAfterQuiet' = FALSE
  /\ UNCHANGED <<clock, watermark, localVer, cachedMin, settled, syncPhase, inDelta>>

\* Step 1 of non-atomic incremental sync: queryDelta with overlap window vs naive strict >
SyncQueryDelta ==
  /\ syncPhase = "idle"
  /\ LET threshold == IF watermark = 0 THEN 0
                      ELSE IF UseOverlap THEN (IF watermark >= 2 THEN watermark - 2 ELSE 0)
                      ELSE watermark
     IN inDelta' = IF UseOverlap
                   THEN (watermark = 0 \/ remoteEditMin >= threshold)
                   ELSE (watermark = 0 \/ remoteEditMin > threshold)
  /\ syncPhase' = "queried"
  /\ UNCHANGED <<clock, remoteVer, remoteEditMin, watermark, localVer, cachedMin, settled, syncedAfterQuiet>>

\* Step 2 of non-atomic incremental sync: check body cache & settle bit, read live body if needed
SyncReadAndCommit ==
  /\ syncPhase = "queried"
  /\ LET nextWm == IF inDelta /\ remoteEditMin > watermark THEN remoteEditMin ELSE watermark
         minuteSettled == (clock - remoteEditMin >= 2)
         needsBodyRead ==
           /\ inDelta
           /\ \/ localVer = 0
              \/ cachedMin # remoteEditMin
              \/ (UseSettledBit /\ ~settled)
     IN /\ watermark' = nextWm
        /\ IF needsBodyRead
           THEN /\ localVer' = remoteVer
                /\ cachedMin' = remoteEditMin
                /\ settled' = minuteSettled
           ELSE UNCHANGED <<localVer, cachedMin, settled>>
        /\ syncedAfterQuiet' = (clock - remoteEditMin >= 2)
        /\ syncPhase' = "idle"
        /\ inDelta' = FALSE
  /\ UNCHANGED <<clock, remoteVer, remoteEditMin>>

TickMinute ==
  /\ syncPhase = "idle"
  /\ clock < MaxMinute
  /\ clock' = clock + 1
  /\ UNCHANGED <<remoteVer, remoteEditMin, watermark, localVer, cachedMin, settled, syncPhase, inDelta, syncedAfterQuiet>>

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
\* Once >= 2 minutes have elapsed since the last Notion web edit and one incremental sync completes,
\* localVer MUST equal remoteVer (even if multiple web edits happened within the same `:00.000Z` minute!).
InvSettledMatchesRemote ==
  syncedAfterQuiet => (localVer = remoteVer)

====
