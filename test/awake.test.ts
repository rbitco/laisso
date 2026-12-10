import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { AwakeClock, awakeTimeout, MAX_AWAKE_GAP_MS } from "../src/awake.ts";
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
      pass(1000);
      clock.beat();
    }
    pass(400);
    expect(clock.now()).toBe(5400);
  });

  it("counts at most MAX_AWAKE_GAP_MS for one beat after a long gap", () => {
    const { clock, pass } = steppedClock();
    pass(1000);
    clock.beat();
    pass(20 * MINUTE);
    clock.beat();
    expect(clock.now()).toBe(1000 + MAX_AWAKE_GAP_MS);
  });

  it("leaves out a sleep when read before the late beat arrives", () => {
    const { clock, pass } = steppedClock();
    pass(1000);
    clock.beat();
    pass(20 * MINUTE);
    expect(clock.now()).toBe(1000 + MAX_AWAKE_GAP_MS);
    clock.beat();
    expect(clock.now()).toBe(1000 + MAX_AWAKE_GAP_MS);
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

  /** A clock that runs with fake time unless `asleep` holds it still. */
  function fakeClock() {
    let awake = 0;
    let asleep = false;
    let last = Date.now();
    const now = () => {
      const t = Date.now();
      if (!asleep) awake += t - last;
      last = t;
      return awake;
    };
    return {
      clock: { now },
      sleep: (on: boolean) => {
        now();
        asleep = on;
      },
    };
  }

  it("fires after ms when the machine stays awake", () => {
    vi.useFakeTimers();
    const { clock } = fakeClock();
    const fn = vi.fn();
    awakeTimeout(fn, 2000, clock);
    vi.advanceTimersByTime(1999);
    expect(fn).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(fn).toHaveBeenCalledOnce();
  });

  it("re-arms past its wall deadline when a sleep took the time", () => {
    vi.useFakeTimers();
    const { clock, sleep } = fakeClock();
    const fn = vi.fn();
    awakeTimeout(fn, 2000, clock);
    vi.advanceTimersByTime(500);
    sleep(true);
    vi.advanceTimersByTime(20 * MINUTE);
    sleep(false);
    expect(fn).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1499);
    expect(fn).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(fn).toHaveBeenCalledOnce();
  });

  it("does nothing once cleared", () => {
    vi.useFakeTimers();
    const { clock } = fakeClock();
    const fn = vi.fn();
    awakeTimeout(fn, 2000, clock).clear();
    vi.advanceTimersByTime(10_000);
    expect(fn).not.toHaveBeenCalled();
  });
});

describe("runCommand", () => {
  it("does not kill a command whose timeout passed while asleep, and kills it once awake time runs out", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "laisso-awake-"));
    let awake = 0;
    const clock = { now: () => awake };
    const command = runCommand({ run: "sleep 30", params: [], timeout: "1s" }, cwd, {}, undefined, clock);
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
