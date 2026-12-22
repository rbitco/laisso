import { describe, it, expect } from "vitest";
import { phaseCrossing, phaseLayout, ticketPhases, type PhaseInput } from "../src/pipeline/phases.ts";
import type { DisplayState, TicketView } from "../src/api/views.ts";

// The Phase layout (LASSO-281): one pure function every surface folds a Ticket's Stages into Phases with.
const STAGES = ["grill", "plan", "implement", "test", "open-pr", "review"].map((name) => ({ name }));
const PHASES = [
  { name: "Planning", from: "grill" },
  { name: "Build", from: "implement" },
  { name: "Ship", from: "open-pr" },
];
const at = (index: number, over: Partial<PhaseInput> = {}) => phaseLayout({ stages: STAGES, phases: PHASES, index, state: "active", display: "running", ...over })!;
const statuses = (index: number, over: Partial<PhaseInput> = {}) => at(index, over).phases.map((p) => [p.status, p.done, p.state]);

describe("phaseLayout", () => {
  it("gives each Phase its range and Stage count, and each Stage its Phase", () => {
    const layout = at(0);
    expect(layout.phases.map(({ name, first, last, count }) => ({ name, first, last, count }))).toEqual([
      { name: "Planning", first: 0, last: 1, count: 2 },
      { name: "Build", first: 2, last: 3, count: 2 },
      { name: "Ship", first: 4, last: 5, count: 2 },
    ]);
    expect(layout.phaseOf).toEqual([0, 0, 1, 1, 2, 2]);
  });

  it("marks Phases behind the Ticket done, its own current with the Stages done so far, and the rest ahead", () => {
    expect(statuses(3)).toEqual([
      ["done", 2, null],
      ["current", 1, "running"],
      ["ahead", 0, null],
    ]);
    expect(at(3).current).toBe(1);
  });

  it.each<DisplayState>(["running", "needs_you", "flagged", "holding", "watching", "gated", "queued", "ready", "quiet"])("carries the live state %s on the current Phase only", (display) => {
    expect(at(4, { display }).phases.map((p) => p.state)).toEqual([null, null, display]);
  });

  it("marks every Phase done, with all its Stages, once the Ticket is Done", () => {
    expect(statuses(5, { state: "done", display: "done" })).toEqual([
      ["done", 2, null],
      ["done", 2, null],
      ["done", 2, null],
    ]);
  });

  it("keeps an Abandoned Ticket's Phase current, carrying abandoned", () => {
    expect(at(2, { state: "abandoned", display: "abandoned" }).phases[1]).toMatchObject({ status: "current", state: "abandoned" });
  });

  it("marks a later Phase visited when the Ticket was Routed back out of it into an earlier one", () => {
    const back = at(2, { visited: ["grill", "plan", "implement", "test", "open-pr", "review"] });
    expect(back.phases.map((p) => p.status)).toEqual(["done", "current", "visited"]);
    expect(back.phases[2]!.done).toBe(0);
    expect(at(2).phases[2]!.status).toBe("ahead");
  });

  it("is null for a Pipeline without Phases, or Phases that don't fit its Stages", () => {
    expect(phaseLayout({ stages: STAGES, index: 0, state: "active", display: "running" })).toBeNull();
    expect(phaseLayout({ stages: STAGES, phases: [], index: 0, state: "active", display: "running" })).toBeNull();
    expect(phaseLayout({ stages: [], phases: PHASES, index: -1, state: "active", display: "running" })).toBeNull();
    expect(at(0, { phases: [{ name: "Build", from: "implement" }] })).toBeNull();
  });

  it("puts a Ticket whose Stage is off the track in no Phase", () => {
    const layout = at(-1);
    expect(layout.current).toBe(-1);
    expect(layout.phases.map((p) => p.status)).toEqual(["ahead", "ahead", "ahead"]);
  });
});

describe("phaseCrossing", () => {
  const layout = at(3);
  it("is null for a Route inside one Phase", () => {
    expect(phaseCrossing(layout, 2, 3)).toBeNull();
    expect(phaseCrossing(layout, 3, 2)).toBeNull();
  });

  it("says which Phases a forward Route leaves and lands in", () => {
    expect(phaseCrossing(layout, 1, 4)).toEqual({ from: 0, to: 2, direction: "forward" });
  });

  it("says a Route back into an earlier Phase goes back", () => {
    expect(phaseCrossing(layout, 5, 2)).toEqual({ from: 2, to: 1, direction: "back" });
  });

  it("is null for a Stage not on the track", () => {
    expect(phaseCrossing(layout, -1, 2)).toBeNull();
    expect(phaseCrossing(layout, 2, 9)).toBeNull();
  });
});

describe("ticketPhases", () => {
  it("lays out a Ticket view, its Visits marking visited Phases", () => {
    const t = {
      stages: STAGES,
      phases: PHASES,
      stage: { index: 2 },
      state: "active",
      display: { state: "needs_you" },
      visits: [{ stage: "grill" }, { stage: "review" }, { stage: "implement" }],
    } as unknown as TicketView & { visits: Array<{ stage: string }> };
    expect(ticketPhases(t)!.phases.map((p) => [p.status, p.state])).toEqual([
      ["done", null],
      ["current", "needs_you"],
      ["visited", null],
    ]);
    expect(ticketPhases({ ...t, phases: undefined })).toBeNull();
  });
});
