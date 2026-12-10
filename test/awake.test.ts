import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { AwakeClock, awakeTimeout, BEAT_MS, MAX_AWAKE_GAP_MS } from "../src/awake.ts";
import { runCommand } from "../src/session/command.ts";

// Action timeouts count awake time only, so a laptop sleep does not use them up (LASSO-260).
const MINUTE = 60_000;

/** A clock whose wall time the test sets, and whose beats the test takes. */
function steppedClock() {
  let wall = 1_000_000;
  const clock = new AwakeClock(() => wall, { beat: false });
  const pass = (ms: number) => (wall += ms);
  return { clock, pass };
}

describe("AwakeClock", () => {
  it("follows wall time while beats come steadily", () => {
    const { clock, pass } = steppedClock();
    for (let i = 0; i < 5; i++) {
      pass(BEAT_MS);
      clock.beat();
    }
    pass(400);
    expect(clock.now()).toBe(5400);
  });

  it("counts at most MAX_AWAKE_GAP_MS for one beat after a long gap", () => {
    const { clock, pass } = steppedClock();
    pass(BEAT_MS);
    clock.beat();
    pass(20 * MINUTE);
    clock.beat();
    expect(clock.now()).toBe(BEAT_MS + MAX_AWAKE_GAP_MS);
  });

  it("leaves out a sleep when read before the late beat arrives", () => {
    const { clock, pass } = steppedClock();
    pass(BEAT_MS);
    clock.beat();
    pass(20 * MINUTE);
    expect(clock.now()).toBe(BEAT_MS + MAX_AWAKE_GAP_MS);
    clock.beat();
    expect(clock.now()).toBe(BEAT_MS + MAX_AWAKE_GAP_MS);
  });

  it("counts nothing when wall time steps backwards", () => {
    const { clock, pass } = steppedClock();
    pass(-5000);
    clock.beat();
    expect(clock.now()).toBe(0);
  });
});

describe("awakeTimeout", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  /**
   * A stepped AwakeClock with fake timers. Awake, it beats each BEAT_MS;
   * asleep, timers run on (as macOS's do) and the overdue beat comes on the wake.
   */
  function machine() {
    vi.useFakeTimers();
    const { clock, pass } = steppedClock();
    const awakeFor = (ms: number) => {
      for (let left = ms; left > 0; left -= BEAT_MS) {
        const step = Math.min(BEAT_MS, left);
        pass(step);
        vi.advanceTimersByTime(step);
        if (step === BEAT_MS) clock.beat();
      }
    };
    const sleepFor = (ms: number) => {
      pass(ms);
      vi.advanceTimersByTime(ms);
      clock.beat();
    };
    return { clock, awakeFor, sleepFor };
  }

  it("fires after ms when the machine stays awake", () => {
    const { clock, awakeFor } = machine();
    const fn = vi.fn();
    awakeTimeout(fn, 5000, clock);
    awakeFor(4999);
    expect(fn).not.toHaveBeenCalled();
    awakeFor(1);
    expect(fn).toHaveBeenCalledOnce();
  });

  it("re-arms past its wall deadline when a sleep took the time", () => {
    const { clock, awakeFor, sleepFor } = machine();
    const fn = vi.fn();
    awakeTimeout(fn, 5000, clock);
    awakeFor(BEAT_MS);
    sleepFor(20 * MINUTE);
    expect(fn).not.toHaveBeenCalled();
    // The sleep counted at most MAX_AWAKE_GAP_MS; the rest still has to pass awake.
    awakeFor(5000 - BEAT_MS - MAX_AWAKE_GAP_MS - 1);
    expect(fn).not.toHaveBeenCalled();
    awakeFor(1);
    expect(fn).toHaveBeenCalledOnce();
  });

  it("survives many short wakes between long sleeps, as with DarkWake", () => {
    const { clock, awakeFor, sleepFor } = machine();
    const fn = vi.fn();
    awakeTimeout(fn, 60_000, clock);
    // Each cycle: one beat awake, then a 20-minute sleep; about 3 s of awake time counted per cycle.
    for (let i = 0; i < 15; i++) {
      awakeFor(BEAT_MS);
      sleepFor(20 * MINUTE);
    }
    expect(fn).not.toHaveBeenCalled();
    awakeFor(60_000);
    expect(fn).toHaveBeenCalledOnce();
  });

  it("does nothing once cleared", () => {
    const { clock, awakeFor } = machine();
    const fn = vi.fn();
    awakeTimeout(fn, 2000, clock).clear();
    awakeFor(10_000);
    expect(fn).not.toHaveBeenCalled();
  });
});

describe("runCommand", () => {
  let cwd: string | undefined;
  afterEach(async () => {
    if (cwd) await rm(cwd, { recursive: true, force: true });
    cwd = undefined;
  });

  it("does not kill a command whose timeout passed while asleep, and kills it once awake time runs out", async () => {
    cwd = await mkdtemp(path.join(tmpdir(), "laisso-awake-"));
    let awake = 0;
    const clock = { now: () => awake };
    const command = runCommand({ run: "sleep 30", params: [], timeout: "1s" }, cwd, {}, { clock });
    let ended = false;
    void command.done.then(() => (ended = true));

    // Wall time passes the timeout, but the clock says the machine slept through it.
    await new Promise((r) => setTimeout(r, 1300));
    expect(ended).toBe(false);

    awake = 1000;
    const end = await command.done;
    expect(end.killed).toBe("timeout");
  }, 10_000);
});
