---- MODULE PiPrefetchInFlight ----
EXTENDS Naturals, FiniteSets

CONSTANTS
  Revs,             \* {1, 2} representing effectiveRev v1 and upgraded v2
  Turns,            \* {1, 2} representing two concurrent user turns
  KeyIncludesRev,   \* TRUE => key=(skill, rev); FALSE (Broken) => key=(skill) only
  RefCountAbort     \* TRUE => abort network iff waiters={}; FALSE (Broken) => abort unconditionally on any Esc

VARIABLES
  catalogRev,       \* current effectiveRev in catalog.json (1 or 2)
  inFlightOriginRev,\* [Keys -> 0 | 1 | 2] (0 = not running; otherwise actual rev being fetched)
  waiters,          \* [Keys -> SUBSET Turns]
  abortedKeys,      \* SUBSET Keys whose underlying AbortController was aborted
  turnTargetRev,    \* [Turns -> 0 | 1 | 2]
  turnKey,          \* [Turns -> Keys \cup {0}]
  turnState,        \* [Turns -> "idle" | "waiting" | "cancelled" | "delivered"]
  turnDeliveredRev  \* [Turns -> 0 | 1 | 2]

Keys == IF KeyIncludesRev THEN {1, 2} ELSE {1}
KeyFor(rev) == IF KeyIncludesRev THEN rev ELSE 1

vars == <<catalogRev, inFlightOriginRev, waiters, abortedKeys, turnTargetRev, turnKey, turnState, turnDeliveredRev>>

Init ==
  /\ catalogRev = 1
  /\ inFlightOriginRev = [k \in Keys |-> 0]
  /\ waiters = [k \in Keys |-> {}]
  /\ abortedKeys = {}
  /\ turnTargetRev = [t \in Turns |-> 0]
  /\ turnKey = [t \in Turns |-> 0]
  /\ turnState = [t \in Turns |-> "idle"]
  /\ turnDeliveredRev = [t \in Turns |-> 0]

\* Autocomplete `$` selection kicks background prefetch for current catalogRev
AutocompletePrefetch ==
  /\ LET k == KeyFor(catalogRev) IN
     /\ inFlightOriginRev[k] = 0
     /\ inFlightOriginRev' = [inFlightOriginRev EXCEPT ![k] = catalogRev]
     /\ abortedKeys' = abortedKeys \ {k}
  /\ UNCHANGED <<catalogRev, waiters, turnTargetRev, turnKey, turnState, turnDeliveredRev>>

\* Upstream Pinned Commit upgrades -> catalogRev advances from 1 to 2 while prefetch may still be in-flight!
UpgradeCatalogRev ==
  /\ catalogRev = 1
  /\ catalogRev' = 2
  /\ UNCHANGED <<inFlightOriginRev, waiters, abortedKeys, turnTargetRev, turnKey, turnState, turnDeliveredRev>>

\* User turn submits `$skill` -> joins existing inFlight[k] or starts a new one with its unique turnToken `t`
TurnJoin(t) ==
  /\ turnState[t] = "idle"
  /\ LET rev == catalogRev
         k == KeyFor(rev)
     IN /\ turnTargetRev' = [turnTargetRev EXCEPT ![t] = rev]
        /\ turnKey' = [turnKey EXCEPT ![t] = k]
        /\ turnState' = [turnState EXCEPT ![t] = "waiting"]
        /\ waiters' = [waiters EXCEPT ![k] = @ \cup {t}]
        /\ IF inFlightOriginRev[k] = 0
           THEN /\ inFlightOriginRev' = [inFlightOriginRev EXCEPT ![k] = rev]
                /\ abortedKeys' = abortedKeys \ {k}
           ELSE UNCHANGED <<inFlightOriginRev, abortedKeys>>
  /\ UNCHANGED <<catalogRev, turnDeliveredRev>>

\* User presses Escape in turn `t`
TurnEscape(t) ==
  /\ turnState[t] = "waiting"
  /\ LET k == turnKey[t]
         rem == waiters[k] \ {t}
         shouldAbort == IF RefCountAbort THEN (rem = {}) ELSE TRUE
     IN /\ waiters' = [waiters EXCEPT ![k] = rem]
        /\ turnState' = [turnState EXCEPT ![t] = "cancelled"]
        /\ turnKey' = [turnKey EXCEPT ![t] = 0]
        /\ IF shouldAbort
           THEN /\ abortedKeys' = abortedKeys \cup {k}
                /\ inFlightOriginRev' = [inFlightOriginRev EXCEPT ![k] = 0]
           ELSE UNCHANGED <<abortedKeys, inFlightOriginRev>>
  /\ UNCHANGED <<catalogRev, turnTargetRev, turnDeliveredRev>>

\* Underlying network load settles and delivers result to all active waiters on `k`
NetworkSettle(k) ==
  /\ inFlightOriginRev[k] # 0
  /\ k \notin abortedKeys
  /\ LET fetchedRev == inFlightOriginRev[k]
         ws == waiters[k]
     IN /\ turnState' = [t \in Turns |-> IF t \in ws THEN "delivered" ELSE turnState[t]]
        /\ turnDeliveredRev' = [t \in Turns |-> IF t \in ws THEN fetchedRev ELSE turnDeliveredRev[t]]
        /\ turnKey' = [t \in Turns |-> IF t \in ws THEN 0 ELSE turnKey[t]]
        /\ waiters' = [waiters EXCEPT ![k] = {}]
        /\ inFlightOriginRev' = [inFlightOriginRev EXCEPT ![k] = 0]
  /\ UNCHANGED <<catalogRev, abortedKeys, turnTargetRev>>

Next ==
  \/ AutocompletePrefetch
  \/ UpgradeCatalogRev
  \/ \E t \in Turns : TurnJoin(t) \/ TurnEscape(t)
  \/ \E k \in Keys : NetworkSettle(k)

\* Invariant 1: Upgraded turn NEVER receives a stale prefetched effectiveRev!
InvNoStaleVersionDelivered ==
  \A t \in Turns :
    turnState[t] = "delivered" => (turnDeliveredRev[t] = turnTargetRev[t])

\* Invariant 2: Escape in one turn NEVER aborts the underlying fetch while a peer waiter is still waiting!
InvEscapeNeverKillsPeerWaiter ==
  \A k \in Keys :
    waiters[k] # {} => (k \notin abortedKeys /\ inFlightOriginRev[k] # 0)

====
