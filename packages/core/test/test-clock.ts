import { Clock, Duration, Effect, Layer } from "effect";

const NANOS_PER_MS = 1_000_000n;

/**
 * High-throughput virtual `Effect.Clock` for functional, wire-twin, CLI, and generative fuzz suites.
 *
 * Unlike `TestClock.layer()` (which suspends fibers on `Effect.sleep` until an external fiber calls
 * `TestClock.adjust`, used in `test-clock-semantics.test.ts` for timeout/contention proofs),
 * `AutoAdvanceClock` records every requested sleep duration and advances virtual time immediately
 * in 0ms without blocking the calling fiber.
 */
export class AutoAdvanceClock implements Clock.Clock {
  public currentMs: number;
  private monotonicNanos = 0n;
  public readonly sleepCallsMs: number[] = [];

  constructor(initialMs = Date.now()) {
    this.currentMs = initialMs;
  }

  public readonly currentTimeMillisUnsafe = (): number => this.currentMs;

  public readonly currentTimeNanosUnsafe = (): bigint =>
    BigInt(Math.trunc(this.currentMs)) * NANOS_PER_MS;

  public readonly monotonicTimeNanosUnsafe = (): bigint => this.monotonicNanos;

  public readonly currentTimeMillis: Effect.Effect<number> = Effect.sync(
    this.currentTimeMillisUnsafe,
  );

  public readonly currentTimeNanos: Effect.Effect<bigint> = Effect.sync(
    this.currentTimeNanosUnsafe,
  );

  public readonly monotonicTimeNanos: Effect.Effect<bigint> = Effect.sync(
    this.monotonicTimeNanosUnsafe,
  );

  public readonly sleep = (duration: Duration.Input): Effect.Effect<void> =>
    Effect.sync(() => {
      const ms = Math.max(0, Math.round(Duration.toMillis(Duration.fromInputUnsafe(duration))));
      this.sleepCallsMs.push(ms);
      this.advanceMs(ms);
    });

  public advanceMs(deltaMs: number): void {
    if (deltaMs > 0) {
      this.monotonicNanos += BigInt(Math.trunc(deltaMs)) * NANOS_PER_MS;
    }
    this.currentMs += deltaMs;
  }

  public advanceMinutes(mins: number): void {
    this.advanceMs(mins * 60_000);
  }

  public toLayer(): Layer.Layer<never> {
    return Layer.succeed(Clock.Clock, this);
  }
}
