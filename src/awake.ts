import { performance } from "node:perf_hooks";

/** How often the shared AwakeClock beats. */
export const BEAT_MS = 1000;
/** The most one gap between beats counts as awake; a longer gap means the machine slept. */
export const MAX_AWAKE_GAP_MS = 10_000;

/** Anything that says how many milliseconds the machine has been awake. */
export interface AwakeTime {
  now(): number;
}

const awakePart = (gap: number) => Math.min(Math.max(gap, 0), MAX_AWAKE_GAP_MS);

/**
 * Counts the time the machine is awake (LASSO-260). On macOS, Node's timers
 * and monotonic clock run on while the machine sleeps, so a timeout can expire
 * during a sleep and fire on the next wake. This clock beats every BEAT_MS and
 * counts at most MAX_AWAKE_GAP_MS of each gap between beats; the first beat
 * after a wake comes about a sleep late, and the sleep does not count. An event
 * loop stalled past MAX_AWAKE_GAP_MS counts as asleep too, which only makes a
 * timeout run long.
 */
export class AwakeClock implements AwakeTime {
  private awake = 0;
  private last: number;
  private timer: NodeJS.Timeout | null = null;
  private readonly wallNow: () => number;

  /** `wallNow` reads the clock that runs through sleep; `beat: false` leaves the beats to the caller (tests). */
  constructor(
    wallNow: () => number = () => performance.now(),
    options: { beat?: boolean } = {},
  ) {
    this.wallNow = wallNow;
    this.last = wallNow();
    if (options.beat !== false) {
      this.timer = setInterval(() => this.beat(), BEAT_MS);
      this.timer.unref();
    }
  }

  beat(): void {
    const t = this.wallNow();
    this.awake += awakePart(t - this.last);
    this.last = t;
  }

  /** Awake milliseconds so far, counting the time since the last beat the same way, since a timer can fire on wake before the late beat does. */
  now(): number {
    return this.awake + awakePart(this.wallNow() - this.last);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

let shared: AwakeClock | null = null;

/** The process's AwakeClock, started on first use. */
export function awakeClock(): AwakeClock {
  return (shared ??= new AwakeClock());
}

/** Call `fn` once `ms` of awake time has passed. Time the machine spends asleep does not count. */
export function awakeTimeout(fn: () => void, ms: number, clock: AwakeTime = awakeClock()): { clear(): void } {
  const start = clock.now();
  let timer: NodeJS.Timeout;
  const check = () => {
    const left = ms - (clock.now() - start);
    if (left > 0) timer = setTimeout(check, left);
    else fn();
  };
  timer = setTimeout(check, ms);
  return { clear: () => clearTimeout(timer) };
}
