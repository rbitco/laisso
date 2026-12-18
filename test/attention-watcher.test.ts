import { describe, it, expect } from "vitest";
import { AttentionWatcher, attentionOf, type Attention, type AttentionChange } from "../src/events/attention.ts";

// When a Ticket begins and stops needing a human (CONTEXT.md: Attention; LASSO-274): told once each, never repeated.
function watcher() {
  const told: Array<[string, AttentionChange, Attention]> = [];
  return { told, watch: new AttentionWatcher((ticket, change, attention) => told.push([ticket, change, attention])) };
}

const human = (stage = "review", why = "not started"): Attention => ({ reason: "human", stage, why });
const flagged = (why = "budget spent", stage = "implement"): Attention => ({ reason: "flagged", stage, why });
const holding = (stage = "review"): Attention => ({ reason: "holding", stage, why: `Start ${stage} when ready` });

describe("a Ticket's Attention", () => {
  it("comes from the states that wait on a human: Flagged, needs you and holding", () => {
    expect(attentionOf("implement", { state: "flagged", why: "budget spent" })).toEqual(flagged());
    expect(attentionOf("review", { state: "needs_you", why: "not started" })).toEqual(human());
    expect(attentionOf("review", { state: "holding", why: "Start review when ready" })).toEqual(holding());
    for (const state of ["ready", "running", "queued", "gated", "watching", "quiet", "done", "abandoned"] as const) expect(attentionOf("review", { state, why: "x" })).toBeNull();
  });
});

describe("the Attention watcher", () => {
  it("tells a beginning once, and its end once", () => {
    const { told, watch } = watcher();
    watch.observe("A", null);
    watch.observe("A", flagged());
    watch.observe("A", flagged());
    watch.observe("A", null);
    watch.observe("A", null);
    expect(told).toEqual([
      ["A", "attention.began", flagged()],
      ["A", "attention.stopped", flagged()],
    ]);
  });

  it("says nothing when only a human Stage's why line moves on", () => {
    const { told, watch } = watcher();
    watch.observe("A", human());
    watch.observe("A", human("review", "terminal opened 10:32"));
    watch.observe("A", null);
    expect(told.map(([, change, a]) => [change, a.why])).toEqual([
      ["attention.began", "not started"],
      ["attention.stopped", "terminal opened 10:32"],
    ]);
  });

  it("tells a new reason as the old stopping and the new beginning", () => {
    const { told, watch } = watcher();
    watch.observe("A", holding());
    watch.observe("A", flagged("could not start"));
    watch.observe("A", flagged("budget spent"));
    expect(told.map(([, change, a]) => [change, a.reason, a.why])).toEqual([
      ["attention.began", "holding", "Start review when ready"],
      ["attention.stopped", "holding", "Start review when ready"],
      ["attention.began", "flagged", "could not start"],
      ["attention.stopped", "flagged", "could not start"],
      ["attention.began", "flagged", "budget spent"],
    ]);
  });

  it("tells a move to another human Stage as a new Attention", () => {
    const { told, watch } = watcher();
    watch.observe("A", human("implement"));
    watch.observe("A", human("review"));
    expect(told.map(([, change, a]) => [change, a.stage])).toEqual([
      ["attention.began", "implement"],
      ["attention.stopped", "implement"],
      ["attention.began", "review"],
    ]);
  });

  it("keeps each Ticket apart", () => {
    const { told, watch } = watcher();
    watch.observe("A", human());
    watch.observe("B", human());
    watch.observe("A", null);
    expect(told.map(([ticket, change]) => [ticket, change])).toEqual([
      ["A", "attention.began"],
      ["B", "attention.began"],
      ["A", "attention.stopped"],
    ]);
  });

  it("tells nothing of what it was seeded with, as at a restart", () => {
    const { told, watch } = watcher();
    watch.seed("A", flagged());
    watch.seed("B", null);
    watch.observe("A", flagged());
    watch.observe("B", null);
    expect(told).toEqual([]);
    watch.observe("A", null);
    expect(told).toEqual([["A", "attention.stopped", flagged()]]);
  });
});
