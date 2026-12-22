// A clock a test moves, for an engine that waits on it instead of on Node's timers.
import type { EngineWait } from "../../src/engine/engine.js";

/** 2026-11-11 12:00:30 UTC: half a minute past the hour, so a cron pass is never due at start. */
export const AT = Date.UTC(2026, 10, 11, 12, 0, 30);

/**
 * A clock the engine waits on: `wait` parks until the test moves the time past it, or its signal
 * aborts. Moving the time fires every wait due by then, in order.
 */
export class FakeClock {
  now = AT;
  /** Every wait asked for, by how long, in order. */
  readonly asked: number[] = [];
  private readonly waits = new Set<{ readonly at: number; readonly resolve: () => void }>();

  readonly wait: EngineWait = (ms, signal) =>
    new Promise<void>((resolve) => {
      this.asked.push(ms);
      if (signal.aborted) {
        resolve();
        return;
      }
      const entry = { at: this.now + ms, resolve };
      this.waits.add(entry);
      signal.addEventListener(
        "abort",
        () => {
          this.waits.delete(entry);
          resolve();
        },
        { once: true },
      );
    });

  /** How many waits are parked. */
  get parked(): number {
    return this.waits.size;
  }

  /**
   * Whether a wait is parked until `at`: the engine loop's, when `at` is when it should wake next,
   * which says its pass is over and it is idle.
   */
  parkedUntil(at: number): boolean {
    return [...this.waits].some((entry) => entry.at === at);
  }

  /** Moves the time on by `ms`, firing each wait due by then. */
  advance(ms: number): void {
    this.now += ms;
    for (const entry of [...this.waits].sort((a, b) => a.at - b.at)) {
      if (entry.at > this.now) continue;
      this.waits.delete(entry);
      entry.resolve();
    }
  }
}
