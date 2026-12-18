import { describe, it, expect } from "vitest";
import { buildEvent, eventOf, EVENT_FORMAT } from "../src/events/event.ts";
import type { TicketRow } from "../src/store/tickets.ts";
import type { VisitRow } from "../src/store/visits.ts";
import type { SessionRow } from "../src/store/sessions.ts";

// The Event format (CONTEXT.md: Event; LASSO-269): what a listener reads, built from what the store reported.
const ctx = { baseUrl: "http://localhost:7433", now: new Date("2026-12-18T10:00:00.000Z"), id: "01EVENT" };

const ticket = (over: Partial<TicketRow> = {}): TicketRow =>
  ({
    id: "01TICKET",
    repo: "app",
    reference: "LASSO-12",
    name: "Dark mode",
    pipeline: "default",
    stage: "review",
    branch: "lasso-12-dark-mode",
    worktree: "/home/worktrees/lasso-12",
    ...over,
  }) as TicketRow;

const visit = (over: Partial<VisitRow> = {}): VisitRow =>
  ({ id: 9, ticket: "01TICKET", stage: "review", number: 1, arrived_by: "walk", route: null, chosen_by: null, ...over }) as VisitRow;

describe("an Event", () => {
  it("carries who, when, its version and the Ticket as it now stands", () => {
    expect(buildEvent(ticket(), { kind: "arrived", arrived: { from: "implement", by: "walk", route: null, chosenBy: null, visit: 1 } }, ctx)).toEqual({
      id: "01EVENT",
      time: "2026-12-18T10:00:00.000Z",
      version: EVENT_FORMAT,
      kind: "arrived",
      ticket: {
        id: "01TICKET",
        reference: "LASSO-12",
        name: "Dark mode",
        repo: "app",
        pipeline: "default",
        stage: "review",
        branch: "lasso-12-dark-mode",
        worktree: "/home/worktrees/lasso-12",
        url: "http://localhost:7433/#01TICKET",
      },
      arrived: { from: "implement", by: "walk", route: null, chosenBy: null, visit: 1 },
    });
  });

  it("names the kind before the Ticket, so a line reads well", () => {
    const keys = Object.keys(buildEvent(ticket(), { kind: "arrived", arrived: { from: null, by: "intake", route: null, chosenBy: null, visit: 1 } }, ctx));
    expect(keys.slice(0, 5)).toEqual(["id", "time", "version", "kind", "ticket"]);
  });

  it("gets a fresh sortable id and the time when none is given", () => {
    const e = buildEvent(ticket(), { kind: "arrived", arrived: { from: null, by: "intake", route: null, chosenBy: null, visit: 1 } }, { baseUrl: ctx.baseUrl });
    expect(e.id).toMatch(/^[0-9A-Z]{26}$/);
    expect(Date.parse(e.time)).not.toBeNaN();
  });
});

describe("a Ticket's Intake and end", () => {
  it("carry only what every Event carries", () => {
    for (const kind of ["intaken", "done", "abandoned"] as const) {
      const e = eventOf({ kind, ticket: ticket() }, ctx);
      expect(e).toEqual({ id: "01EVENT", time: ctx.now.toISOString(), version: EVENT_FORMAT, kind, ticket: expect.objectContaining({ id: "01TICKET", stage: "review" }) });
    }
  });
});

describe("a Session's end", () => {
  const session = (over: Partial<SessionRow> = {}): SessionRow =>
    ({ id: "01SESSION", ticket: "01TICKET", stage: "review", round: null, mode: "headless", outcome: "succeeded", ended_by: "outcome", ended_reason: null, final_message: "All done.", ...over }) as SessionRow;

  it("carries its Stage, mode, Outcome and final message", () => {
    const e = eventOf({ kind: "session.ended", session: session() }, ctx, () => ticket({ stage: "ship" }));
    expect(e).toMatchObject({
      kind: "session.ended",
      ticket: { id: "01TICKET", stage: "ship" },
      session: { id: "01SESSION", stage: "review", round: null, mode: "headless", outcome: "succeeded", endedBy: "outcome", endedReason: null, finalMessage: "All done." },
    });
  });

  it("names the Round a repeating Stage's Session worked, and a human's end has no Outcome", () => {
    expect(eventOf({ kind: "session.ended", session: session({ round: 3 }) }, ctx, () => ticket())).toMatchObject({ session: { round: 3 } });
    expect(eventOf({ kind: "session.ended", session: session({ mode: "terminal", outcome: null, ended_by: "human", ended_reason: "stop" }) }, ctx, () => ticket())).toMatchObject({ session: { outcome: null, endedBy: "human", endedReason: "stop" } });
  });

  it("is not told when its Ticket cannot be found", () => {
    expect(eventOf({ kind: "session.ended", session: session() }, ctx, () => null)).toBeNull();
  });
});

describe("an arrival", () => {
  it("at Intake has no Stage it came from", () => {
    const e = eventOf({ kind: "arrived", ticket: ticket({ stage: "grill" }), visit: visit({ stage: "grill", arrived_by: "intake" }), from: null }, ctx);
    expect(e).toMatchObject({ kind: "arrived", ticket: { stage: "grill" }, arrived: { from: null, by: "intake", route: null, chosenBy: null, visit: 1 } });
  });

  it("by a Route names it and who chose it, and counts the Visits to the Stage", () => {
    const e = eventOf({ kind: "arrived", ticket: ticket({ stage: "implement" }), visit: visit({ stage: "implement", arrived_by: "route", route: "fix", chosen_by: "agent", number: 2 }), from: "review" }, ctx);
    expect(e).toMatchObject({ kind: "arrived", ticket: { stage: "implement" }, arrived: { from: "review", by: "route", route: "fix", chosenBy: "agent", visit: 2 } });
  });
});
