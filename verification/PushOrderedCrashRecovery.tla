---- MODULE PushOrderedCrashRecovery ----
EXTENDS Naturals

CONSTANTS
  KeepWorkdirUntilPropsConfirmed, \* TRUE => trash workdir only after props confirm; FALSE (Broken) => trash early
  SelfHealBodyBeforeProps,        \* TRUE => recognize target body hash after mid-apply crash; FALSE (Broken) => false drift
  LockCustomDescOnEditPush,       \* TRUE => edit->push description change locks customDescription; FALSE (Broken) => unlocked
  AllowIdempotentPushResume,      \* TRUE => inspectRemoteDrift recognizes own interrupted Step 1/2 write; FALSE (Broken) => self-locks
  SyncDescOnAutoResetMain         \* TRUE => autoResetCustomMain also syncs upstream Description; FALSE (Broken) => stale Description

VARIABLES
  workdirExists,            \* BOOLEAN: local edit workdir still on disk
  pendingEditKind,          \* "none" | "desc_only" | "body_and_files"
  pushStage,                \* "idle" | "files_ok" | "body_ok"
  crashedAfterRemoteWrite,  \* BOOLEAN: whether a previous push attempt wrote Step 1/2 before crashing
  retrySelfLocked,          \* BOOLEAN: whether retrying `push <workdir>` without --force was falsely blocked by own write
  remoteBodyVer,            \* 1 (upstream v1) | 2 (upstream v2) | 99 (custom user body)
  remotePreviewVer,         \* previewHash version recorded in Skills properties (1 | 2 | 99)
  remoteDesc,               \* "up_v1" | "up_v2" | "user_locked"
  customMain,               \* BOOLEAN
  customDesc,               \* BOOLEAN
  upstreamMergedCustomBody, \* BOOLEAN: whether upstream v2 merged the user's customMain body (99)
  falseDriftAlarm,          \* BOOLEAN: whether upstream apply raised a false web-edit drift alarm on its own crashed write
  pushedUserDescEver        \* BOOLEAN: whether user completed a description-only edit->push

vars == <<workdirExists, pendingEditKind, pushStage, crashedAfterRemoteWrite, retrySelfLocked, remoteBodyVer, remotePreviewVer, remoteDesc, customMain, customDesc, upstreamMergedCustomBody, falseDriftAlarm, pushedUserDescEver>>

Init ==
  /\ workdirExists = FALSE
  /\ pendingEditKind = "none"
  /\ pushStage = "idle"
  /\ crashedAfterRemoteWrite = FALSE
  /\ retrySelfLocked = FALSE
  /\ remoteBodyVer = 1
  /\ remotePreviewVer = 1
  /\ remoteDesc = "up_v1"
  /\ customMain = FALSE
  /\ customDesc = FALSE
  /\ upstreamMergedCustomBody = FALSE
  /\ falseDriftAlarm = FALSE
  /\ pushedUserDescEver = FALSE

\* 1. User opens `ntn-skills edit` for either a description-only tweak or a full body+file edit
OpenEditDescOnly ==
  /\ pushStage = "idle"
  /\ ~workdirExists
  /\ ~pushedUserDescEver
  /\ workdirExists' = TRUE
  /\ pendingEditKind' = "desc_only"
  /\ crashedAfterRemoteWrite' = FALSE
  /\ UNCHANGED <<pushStage, retrySelfLocked, remoteBodyVer, remotePreviewVer, remoteDesc, customMain, customDesc, upstreamMergedCustomBody, falseDriftAlarm, pushedUserDescEver>>

OpenEditBodyAndFiles ==
  /\ pushStage = "idle"
  /\ ~workdirExists
  /\ ~customMain
  /\ workdirExists' = TRUE
  /\ pendingEditKind' = "body_and_files"
  /\ crashedAfterRemoteWrite' = FALSE
  /\ UNCHANGED <<pushStage, retrySelfLocked, remoteBodyVer, remotePreviewVer, remoteDesc, customMain, customDesc, upstreamMergedCustomBody, falseDriftAlarm, pushedUserDescEver>>

\* 2a. Ordered push step 1: inspectRemoteDrift preflight + write Files overlays (non-atomic)
PushStep1WriteFiles ==
  /\ workdirExists
  /\ pendingEditKind = "body_and_files"
  /\ pushStage = "idle"
  /\ IF crashedAfterRemoteWrite /\ ~AllowIdempotentPushResume
     THEN \* Broken inspectRemoteDrift mistakes its own interrupted Step 1/2 write for foreign drift!
          /\ retrySelfLocked' = TRUE
          /\ UNCHANGED <<pushStage, workdirExists>>
     ELSE /\ pushStage' = "files_ok"
          /\ workdirExists' = IF KeepWorkdirUntilPropsConfirmed THEN TRUE ELSE FALSE
          /\ UNCHANGED retrySelfLocked
  /\ UNCHANGED <<pendingEditKind, crashedAfterRemoteWrite, remoteBodyVer, remotePreviewVer, remoteDesc, customMain, customDesc, upstreamMergedCustomBody, falseDriftAlarm, pushedUserDescEver>>

\* 2b. Ordered push step 2: write SKILL.md body (or skip body write for desc_only!)
PushStep2WriteBody ==
  /\ workdirExists
  /\ \/ (pendingEditKind = "body_and_files" /\ pushStage = "files_ok")
     \/ (pendingEditKind = "desc_only" /\ pushStage = "idle")
  /\ pushStage' = "body_ok"
  /\ remoteBodyVer' = IF pendingEditKind = "body_and_files" THEN 99 ELSE remoteBodyVer
  /\ UNCHANGED <<workdirExists, pendingEditKind, crashedAfterRemoteWrite, retrySelfLocked, remotePreviewVer, remoteDesc, customMain, customDesc, upstreamMergedCustomBody, falseDriftAlarm, pushedUserDescEver>>

\* 2c. Process crash or unrecovered 503 between step 1/2 and step 3: push aborts!
CrashMidPush ==
  /\ pushStage \in {"files_ok", "body_ok"}
  /\ pushStage' = "idle"
  /\ crashedAfterRemoteWrite' =
       IF pendingEditKind = "body_and_files" THEN TRUE ELSE crashedAfterRemoteWrite
  /\ UNCHANGED <<workdirExists, pendingEditKind, retrySelfLocked, remoteBodyVer, remotePreviewVer, remoteDesc, customMain, customDesc, upstreamMergedCustomBody, falseDriftAlarm, pushedUserDescEver>>

\* 2d. Ordered push step 3: update Skills properties, then trash workdir
PushStep3CommitProps ==
  /\ workdirExists
  /\ pushStage = "body_ok"
  /\ pushStage' = "idle"
  /\ workdirExists' = FALSE
  /\ crashedAfterRemoteWrite' = FALSE
  /\ IF pendingEditKind = "desc_only"
     THEN /\ remoteDesc' = "user_locked"
          /\ customDesc' = IF LockCustomDescOnEditPush THEN TRUE ELSE FALSE
          /\ customMain' = IF LockCustomDescOnEditPush THEN customMain ELSE TRUE
          /\ pushedUserDescEver' = TRUE
          /\ UNCHANGED <<remotePreviewVer>>
     ELSE /\ customMain' = TRUE
          /\ remotePreviewVer' = 99
          /\ UNCHANGED <<remoteDesc, customDesc, pushedUserDescEver>>
  /\ pendingEditKind' = "none"
  /\ UNCHANGED <<retrySelfLocked, remoteBodyVer, upstreamMergedCustomBody, falseDriftAlarm>>

\* 3. Upstream repo merges user's forked Custom Main body (99) alongside updated upstream v2 description
UpstreamMergeCustomBody ==
  /\ pushStage = "idle"
  /\ ~workdirExists
  /\ customMain
  /\ remoteBodyVer = 99
  /\ ~upstreamMergedCustomBody
  /\ upstreamMergedCustomBody' = TRUE
  /\ UNCHANGED <<workdirExists, pendingEditKind, pushStage, crashedAfterRemoteWrite, retrySelfLocked, remoteBodyVer, remotePreviewVer, remoteDesc, customMain, customDesc, falseDriftAlarm, pushedUserDescEver>>

\* 4a. Interrupted `upstream apply` writes upstream v2 body and crashes BEFORE updating previewHash!
UpstreamApplyPartialBodyWriteCrash ==
  /\ pushStage = "idle"
  /\ ~customMain
  /\ remoteBodyVer = 1
  /\ remotePreviewVer = 1
  /\ remoteBodyVer' = 2
  /\ UNCHANGED <<workdirExists, pendingEditKind, pushStage, crashedAfterRemoteWrite, retrySelfLocked, remotePreviewVer, remoteDesc, customMain, customDesc, upstreamMergedCustomBody, falseDriftAlarm, pushedUserDescEver>>

\* 4b. Next `upstream apply` to upstream v2 runs (tests autoResetCustomMain + previewHash self-heal + Custom Description lock)
UpstreamApplyConvergeV2 ==
  /\ pushStage = "idle"
  /\ LET targetUpBody == IF upstreamMergedCustomBody THEN 99 ELSE 2
         autoResetMain == (customMain /\ remoteBodyVer = targetUpBody)
         effectiveCustomMain == (customMain /\ ~autoResetMain)
     IN /\ customMain' = effectiveCustomMain
        /\ IF ~effectiveCustomMain
           THEN /\ IF remoteBodyVer # remotePreviewVer
                   THEN IF remoteBodyVer = targetUpBody
                        THEN \* Previous `upstream apply` crashed after writing target body before updating previewHash
                             IF SelfHealBodyBeforeProps
                             THEN /\ remotePreviewVer' = targetUpBody
                                  /\ remoteBodyVer' = targetUpBody
                                  /\ falseDriftAlarm' = falseDriftAlarm
                             ELSE /\ remotePreviewVer' = remotePreviewVer
                                  /\ remoteBodyVer' = remoteBodyVer
                                  /\ falseDriftAlarm' = TRUE
                        ELSE \* Genuine unfinalized custom/web body (99): preserve body, never overwrite with v2!
                             /\ remotePreviewVer' = remotePreviewVer
                             /\ remoteBodyVer' = remoteBodyVer
                             /\ falseDriftAlarm' = falseDriftAlarm
                   ELSE /\ remotePreviewVer' = targetUpBody
                        /\ remoteBodyVer' = targetUpBody
                        /\ falseDriftAlarm' = falseDriftAlarm
                /\ remoteDesc' =
                     IF customDesc
                     THEN remoteDesc
                     ELSE IF autoResetMain /\ ~SyncDescOnAutoResetMain
                          THEN remoteDesc
                          ELSE "up_v2"
           ELSE UNCHANGED <<remoteBodyVer, remotePreviewVer, remoteDesc, falseDriftAlarm>>
  /\ UNCHANGED <<workdirExists, pendingEditKind, pushStage, crashedAfterRemoteWrite, retrySelfLocked, customDesc, upstreamMergedCustomBody, pushedUserDescEver>>

Next ==
  \/ OpenEditDescOnly
  \/ OpenEditBodyAndFiles
  \/ PushStep1WriteFiles
  \/ PushStep2WriteBody
  \/ CrashMidPush
  \/ PushStep3CommitProps
  \/ UpstreamMergeCustomBody
  \/ UpstreamApplyPartialBodyWriteCrash
  \/ UpstreamApplyConvergeV2

\* Invariant 1: Unconfirmed or crashed push NEVER loses the user's local workdir
InvNoLostLocalEditOnCrash ==
  pendingEditKind # "none" => workdirExists

\* Invariant 2: Partial `upstream apply` crash (body written before previewHash) self-heals without false web-drift alarm
InvPartialPushSelfHealsWithoutFalseDrift ==
  ~falseDriftAlarm

\* Invariant 3: A description pushed via `edit -> push` is NEVER wiped out by subsequent `upstream apply`
InvPushedDescriptionSurvivesUpstreamApply ==
  pushedUserDescEver => (remoteDesc = "user_locked")

\* Invariant 4: Retrying `push <workdir>` after a mid-push crash NEVER self-deadlocks on its own Step 1/2 write
InvNoSelfDriftLockOnRetry ==
  ~retrySelfLocked

\* Invariant 5: When upstream merges a Custom Main body and auto-resets Custom Main -> false, unlocked Description also syncs
InvAutoResetMainSyncsUpstreamDesc ==
  (upstreamMergedCustomBody /\ ~customMain /\ ~customDesc) => (remoteDesc = "up_v2")

====
