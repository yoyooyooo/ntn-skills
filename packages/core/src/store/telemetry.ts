import * as fsp from "node:fs/promises";
import * as nodePath from "node:path";
import { assertTestModeSafeTargetPath, resolveStorePaths } from "./store.ts";

const MAX_TELEMETRY_BYTES = 5 * 1024 * 1024; // 5 MiB active + 5 MiB .1 = 10 MiB hard cap

export interface TelemetryEvent {
  readonly ts: string;
  readonly caller: string;
  readonly provider: "notion" | "github" | "external";
  readonly method: string;
  readonly target: string;
  readonly status: number;
  readonly bytes: number;
  readonly durationMs: number;
  readonly timedOut: boolean;
}

export interface TelemetrySummaryBucket {
  requests: number;
  bytes: number;
  maxDurationMs: number;
  timeoutsOver60s: number;
  errors: number;
}

export async function appendBoundedTelemetry(
  ev: TelemetryEvent,
  homeDirOverride?: string,
): Promise<void> {
  try {
    const baseHome = homeDirOverride ?? resolveStorePaths().homeDir;
    const dir = nodePath.join(baseHome, "telemetry");
    const file = nodePath.join(dir, "requests.jsonl");
    assertTestModeSafeTargetPath(file, "write-telemetry");
    await fsp.mkdir(dir, { recursive: true });
    const st = await fsp.stat(file).catch(() => null);
    if (st && st.size >= MAX_TELEMETRY_BYTES) {
      await fsp.rename(file, `${file}.1`).catch(() => undefined);
    }
    await fsp.appendFile(file, `${JSON.stringify(ev)}\n`, "utf8");
  } catch {
    // Telemetry must never fail business operations
  }
}

export async function summarizeTelemetry(
  hours = 24,
  options?: string | { readonly homeDir?: string; readonly nowMs?: number },
): Promise<{
  readonly windowHours: number;
  readonly totalRequests: number;
  readonly totalBytes: number;
  readonly timeoutsOver60s: number;
  readonly byCaller: Record<string, TelemetrySummaryBucket>;
}> {
  const normalized = typeof options === "string" ? { homeDir: options } : options;
  const baseHome = normalized?.homeDir ?? resolveStorePaths().homeDir;
  const dir = nodePath.join(baseHome, "telemetry");
  const files = [nodePath.join(dir, "requests.jsonl.1"), nodePath.join(dir, "requests.jsonl")];
  const cutoff = (normalized?.nowMs ?? Date.now()) - hours * 3_600_000;
  const byCaller: Record<string, TelemetrySummaryBucket> = {};
  let totalRequests = 0;
  let totalBytes = 0;
  let timeoutsOver60s = 0;

  for (const f of files) {
    const raw = await fsp.readFile(f, "utf8").catch(() => "");
    if (!raw) continue;
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        const ev = JSON.parse(line) as TelemetryEvent;
        if (Date.parse(ev.ts) < cutoff) continue;
        const c = ev.caller || "cli";
        const b = byCaller[c] ?? {
          requests: 0,
          bytes: 0,
          maxDurationMs: 0,
          timeoutsOver60s: 0,
          errors: 0,
        };
        b.requests += 1;
        b.bytes += ev.bytes;
        if (ev.durationMs > b.maxDurationMs) b.maxDurationMs = ev.durationMs;
        const over60 = ev.timedOut || ev.durationMs >= 60_000;
        if (over60) {
          b.timeoutsOver60s += 1;
          timeoutsOver60s += 1;
        }
        if (ev.status >= 400 || ev.status === 0) b.errors += 1;
        byCaller[c] = b;
        totalRequests += 1;
        totalBytes += ev.bytes;
      } catch {
        // ignore malformed line
      }
    }
  }
  return { windowHours: hours, totalRequests, totalBytes, timeoutsOver60s, byCaller };
}

export interface SkillUsageEvent {
  readonly ts: string;
  readonly action: "load" | "edit" | "push";
  readonly skillName: string;
  readonly libraryId: string;
}

export interface SkillUsageBucket {
  readonly skillName: string;
  readonly loads: number;
  readonly edits: number;
  readonly pushes: number;
  readonly lastUsedAt: string;
}

export async function appendSkillUsageEvent(
  event: Omit<SkillUsageEvent, "ts"> & { readonly ts?: string },
  homeDirOverride?: string,
): Promise<void> {
  try {
    const baseHome = homeDirOverride ?? resolveStorePaths().homeDir;
    const dir = nodePath.join(baseHome, "telemetry");
    const file = nodePath.join(dir, "usage.jsonl");
    assertTestModeSafeTargetPath(file, "write-usage-telemetry");
    await fsp.mkdir(dir, { recursive: true });
    const st = await fsp.stat(file).catch(() => null);
    if (st && st.size >= MAX_TELEMETRY_BYTES) {
      await fsp.rename(file, `${file}.1`).catch(() => undefined);
    }
    const payload: SkillUsageEvent = {
      ts: event.ts ?? new Date().toISOString(),
      action: event.action,
      skillName: event.skillName,
      libraryId: event.libraryId,
    };
    await fsp.appendFile(file, `${JSON.stringify(payload)}\n`, "utf8");
  } catch {
    // Telemetry must never break primary commands
  }
}

export async function summarizeSkillUsage(
  days = 30,
  homeDirOverride?: string,
  nowMsOverride?: number,
): Promise<ReadonlyArray<SkillUsageBucket>> {
  const baseHome = homeDirOverride ?? resolveStorePaths().homeDir;
  const dir = nodePath.join(baseHome, "telemetry");
  const files = [nodePath.join(dir, "usage.jsonl.1"), nodePath.join(dir, "usage.jsonl")];
  const cutoff = (nowMsOverride ?? Date.now()) - days * 86_400_000;
  const map = new Map<
    string,
    { skillName: string; loads: number; edits: number; pushes: number; lastUsedAt: string }
  >();

  for (const f of files) {
    const raw = await fsp.readFile(f, "utf8").catch(() => "");
    if (!raw) continue;
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        const ev = JSON.parse(line) as SkillUsageEvent;
        if (!ev.skillName || Date.parse(ev.ts) < cutoff) continue;
        const key = ev.skillName.toLowerCase();
        const cur = map.get(key) ?? {
          skillName: ev.skillName,
          loads: 0,
          edits: 0,
          pushes: 0,
          lastUsedAt: ev.ts,
        };
        if (ev.action === "load") cur.loads += 1;
        else if (ev.action === "edit") cur.edits += 1;
        else if (ev.action === "push") cur.pushes += 1;
        if (ev.ts > cur.lastUsedAt) cur.lastUsedAt = ev.ts;
        map.set(key, cur);
      } catch {
        // ignore malformed lines
      }
    }
  }

  return [...map.values()].sort(
    (a, b) => b.loads - a.loads || b.lastUsedAt.localeCompare(a.lastUsedAt),
  );
}
