/**
 * Tracks work the daemon has started but not awaited (socket message
 * handlers, post-turn upkeep), so shutdown can wait for it before the
 * database closes.
 *
 * Without this, shutdown closed the socket, waited for the scheduler and
 * destroyed the database while a chat turn or a consolidation was still
 * running. Its writes then failed against a closed pool, after a tool may
 * already have acted.
 */

import { log } from "./log.js";

export class WorkTracker {
  private readonly running = new Set<Promise<unknown>>();

  constructor(private readonly name: string) {}

  /** Number of pieces of work still running. */
  get size(): number {
    return this.running.size;
  }

  /**
   * Track `work` until it settles, and return it unchanged. Callers still
   * handle its rejection; the tracker only watches.
   */
  track<T>(work: Promise<T>): Promise<T> {
    this.running.add(work);
    const forget = (): void => {
      this.running.delete(work);
    };
    work.then(forget, forget);
    return work;
  }

  /**
   * Wait for everything tracked to settle, or for `timeoutMs` to pass.
   * Returns how many pieces of work were still running at the end.
   */
  async drain(timeoutMs: number): Promise<number> {
    if (this.running.size === 0) return 0;

    log.info("waiting for running work before shutdown", {
      work: this.name,
      running: this.running.size,
      timeoutMs,
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
    });
    await Promise.race([Promise.allSettled([...this.running]), deadline]);
    clearTimeout(timer);

    const remaining = this.running.size;
    if (remaining > 0) {
      log.warn("shutdown grace expired with work still running; abandoning it", {
        work: this.name,
        remaining,
      });
    }
    return remaining;
  }
}
