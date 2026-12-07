---- MODULE PushOrderedCrashRecovery ----
EXTENDS Naturals

CONSTANTS
  KeepWorkdirUntilPropsConfirmed, \* TRUE => trash workdir only after props confirm; FALSE (Broken) => trash early
  SelfHealBodyBeforeProps,        \* TRUE => recognize target body hash after mid-apply crash; FALSE (Broken) => false drift
  LockCustomDescOnEditPush        \* TRUE => edit->push description change locks customDescription; FALSE (Broken) => unlocked

VARIABLES
  workdirExists,      \* BOOLEAN: local edit workdir still on disk
  pendingEditKind,    \* "none" | "desc_only" | "body_and_files"
  pushStage,          \* "idle" | "files_ok" | "body_ok" | "done"
  remoteBodyVer,      \* 1 (upstream v1) | 2 (upstream v2) | 99 (custom user body)
  remotePreviewVer,   \* previewHash version recorded in Skills properties (1 | 2 | 99)
  remoteDesc,         \* "up_v1" | "up_v2" | "user_locked"
  customMain,         \* BOOLEAN
  customDesc,         \* BOOLEAN
  falseDriftAlarm,    \* BOOLEAN: whether upstream apply raised a false web-edit drift alarm on its own crashed write
  pushedUserDescEver  \* BOOLEAN: whether user completed a description-only edit->push

vars == <<workdirExists, pendingEditKind, pushStage, remoteBodyVer, remotePreviewVer, remoteDesc, customMain, customDesc, falseDriftAlarm, pushedUserDescEver>>

Init ==
  /\ workdirExists = FALSE
  /\ pendingEditKind = "none"
  /\ pushStage = "idle"
  /\ remoteBodyVer = 1
  /\ remotePreviewVer = 1
  /\ remoteDesc = "up_v1"
  /\ customMain = FALSE
  /\ customDesc = FALSE
  /\ falseDriftAlarm = FALSE
  /\ pushedUserDescEver = FALSE

\* 1. User opens `ntn-skills edit` for either a description-only tweak or a full body+file edit
OpenEditDescOnly ==
  /\ pushStage = "idle"
  /\ ~workdirExists
  /\ ~pushedUserDescEver
  /\ workdirExists' = TRUE
  /\ pendingEditKind' = "desc_only"
  /\ UNCHANGED <<pushStage, remoteBodyVer, remotePreviewVer, remoteDesc, customMain, customDesc, falseDriftAlarm, pushedUserDescEver>>

OpenEditBodyAndFiles ==
  /\ pushStage = "idle"
  /\ ~workdirExists
  /\ ~customMain
  /\ workdirExists' = TRUE
  /\ pendingEditKind' = "body_and_files"
  /\ UNCHANGED <<pushStage, remoteBodyVer, remotePreviewVer, remoteDesc, customMain, customDesc, falseDriftAlarm, pushedUserDescEver>>

\* 2a. Ordered push step 1: write Files overlays (non-atomic)
PushStep1WriteFiles ==
  /\ workdirExists
  /\ pendingEditKind = "body_and_files"
  /\ pushStage = "idle"
  /\ pushStage' = "files_ok"
  /\ workdirExists' = IF KeepWorkdirUntilPropsConfirmed THEN TRUE ELSE FALSE
  /\ UNCHANGED <<pendingEditKind, remoteBodyVer, remotePreviewVer, remoteDesc, customMain, customDesc, falseDriftAlarm, pushedUserDescEver>>

\* 2b. Ordered push step 2: write SKILL.md body (or skip body write for desc_only!)
PushStep2WriteBody ==
  /\ workdirExists
  /\ \/ (pendingEditKind = "body_and_files" /\ pushStage = "files_ok")
     \/ (pendingEditKind = "desc_only" /\ pushStage = "idle")
  /\ pushStage' = "body_ok"
  /\ remoteBodyVer' = IF pendingEditKind = "body_and_files" THEN 99 ELSE remoteBodyVer
  /\ UNCHANGED <<workdirExists, pendingEditKind, remotePreviewVer, remoteDesc, customMain, customDesc, falseDriftAlarm, pushedUserDescEver>>

\* 2c. Process crash or unrecovered 503 between step 1/2 and step 3: push aborts!
CrashMidPush ==
  /\ pushStage \in {"files_ok", "body_ok"}
  /\ pushStage' = "idle"
  /\ UNCHANGED <<workdirExists, pendingEditKind, remoteBodyVer, remotePreviewVer, remoteDesc, customMain, customDesc, falseDriftAlarm, pushedUserDescEver>>

\* 2d. Ordered push step 3: update Skills properties, then trash workdir
PushStep3CommitProps ==
  /\ workdirExists
  /\ pushStage = "body_ok"
  /\ pushStage' = "idle"
  /\ workdirExists' = FALSE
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
  /\ UNCHANGED <<remoteBodyVer, falseDriftAlarm>>

\* 3a. Interrupted `upstream apply` writes upstream v2 body and crashes BEFORE updating previewHash!
UpstreamApplyPartialBodyWriteCrash ==
  /\ pushStage = "idle"
  /\ ~customMain
  /\ remoteBodyVer = 1
  /\ remotePreviewVer = 1
  /\ remoteBodyVer' = 2
  /\ UNCHANGED <<workdirExists, pendingEditKind, pushStage, remotePreviewVer, remoteDesc, customMain, customDesc, falseDriftAlarm, pushedUserDescEver>>

\* 3b. Next `upstream apply` to upstream v2 runs (tests autoResetCustomMain + previewHash self-heal + Custom Description lock)
UpstreamApplyConvergeV2 ==
  /\ pushStage = "idle"
  /\ LET autoResetMain == (customMain /\ remoteBodyVer = 1)
         effectiveCustomMain == (customMain /\ ~autoResetMain)
     IN /\ customMain' = effectiveCustomMain
        /\ IF ~effectiveCustomMain
           THEN /\ IF remoteBodyVer # remotePreviewVer
                   THEN IF remoteBodyVer = 2
                        THEN \* Previous `upstream apply` crashed after writing v2 body before updating previewHash
                             IF SelfHealBodyBeforeProps
                             THEN /\ remotePreviewVer' = 2
                                  /\ remoteBodyVer' = 2
                                  /\ falseDriftAlarm' = falseDriftAlarm
                             ELSE /\ remotePreviewVer' = remotePreviewVer
                                  /\ remoteBodyVer' = remoteBodyVer
                                  /\ falseDriftAlarm' = TRUE
                        ELSE \* Genuine unfinalized custom/web body (99): preserve body, never overwrite with v2!
                             /\ remotePreviewVer' = remotePreviewVer
                             /\ remoteBodyVer' = remoteBodyVer
                             /\ falseDriftAlarm' = falseDriftAlarm
                   ELSE /\ remotePreviewVer' = 2
                        /\ remoteBodyVer' = 2
                        /\ falseDriftAlarm' = falseDriftAlarm
                /\ remoteDesc' = IF customDesc THEN remoteDesc ELSE "up_v2"
           ELSE UNCHANGED <<remoteBodyVer, remotePreviewVer, remoteDesc, falseDriftAlarm>>
  /\ UNCHANGED <<workdirExists, pendingEditKind, pushStage, customDesc, pushedUserDescEver>>

Next ==
  \/ OpenEditDescOnly
  \/ OpenEditBodyAndFiles
  \/ PushStep1WriteFiles
  \/ PushStep2WriteBody
  \/ CrashMidPush
  \/ PushStep3CommitProps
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

====
