export const title =
  "Pi Extension Skill Prefetch Version Keying, Ref-Counted Escape & 4-Tuple File Dedup";

export const colors = {
  Idle: "tan",
  Prefetching: "blue",
  Waiting: "orange",
  Delivered: "teal",
};

export const group = (v) => {
  const states = Object.values(v.turnState);
  if (states.includes("waiting")) return "Waiting";
  if (states.includes("delivered")) return "Delivered";
  if (Object.values(v.inFlightOriginRev).some((r) => r !== 0)) return "Prefetching";
  return "Idle";
};

export const state = (v) => {
  for (const t of [1, 2]) {
    if (
      v.turnState[t] === "already_in_context" &&
      Array.isArray(v.activeContext) &&
      !v.activeContext.some(
        (pair) =>
          Array.isArray(pair) && pair[0] === v.turnTargetRev[t] && pair[1] === v.turnTargetFile[t],
      )
    ) {
      return "Supporting subpath dropped by coarse dedup";
    }
  }
  for (const t of [1, 2]) {
    if (v.turnState[t] === "delivered" && v.turnDeliveredRev[t] !== v.turnTargetRev[t]) {
      return "Delivered stale skill revision";
    }
  }
  for (const [k, ws] of Object.entries(v.waiters)) {
    if (
      Array.isArray(ws) &&
      ws.length > 0 &&
      (v.abortedKeys.includes(Number(k)) || v.inFlightOriginRev[k] === 0)
    ) {
      return "Peer waiter killed by Escape";
    }
  }
  const waitingCount = Object.values(v.turnState).filter((s) => s === "waiting").length;
  if (waitingCount === 2) return "Two turns sharing in-flight load";
  if (waitingCount === 1) return `One turn waiting (catalog v${v.catalogRev})`;
  if (Object.values(v.inFlightOriginRev).some((r) => r !== 0))
    return `Autocomplete prefetching (v${v.catalogRev})`;
  return `Idle (catalog v${v.catalogRev})`;
};

export const step = (action) => {
  if (action === "AutocompletePrefetch") return "autocomplete starts prefetch";
  if (action === "UpgradeCatalogRev") return "catalog upgrades to v2";
  if (action.startsWith("TurnJoin")) return "turn submits $skill";
  if (action.startsWith("TurnEscape")) return "user presses Escape";
  if (action.startsWith("NetworkSettle")) return "skill load settles";
  if (action.startsWith("SettledCacheExpire")) return "settled cache TTL expires";
  return action;
};
