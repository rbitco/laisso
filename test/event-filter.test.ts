import { describe, it, expect } from "vitest";
import { buildEvent, type LaissoEvent } from "../src/events/event.ts";
import { matches, parseFilter, EVERY_EVENT, type EventFilter } from "../src/events/filter.ts";
import type { TicketRow } from "../src/store/tickets.ts";

// Which Events a listener hears (LASSO-271): each filter is any-of its values, and every filter given must pass.
const ctx = { baseUrl: "http://localhost:7433" };

function arrival(id: string, reference: string | null, stage: string): LaissoEvent {
  const ticket = { id, reference, name: null, repo: "app", pipeline: "default", stage, branch: "b", worktree: "/w" } as unknown as TicketRow;
  return buildEvent(ticket, { kind: "arrived", arrived: { from: null, by: "walk", route: null, chosenBy: null, visit: 1 } }, ctx);
}

const filter = (over: Partial<EventFilter>): EventFilter => ({ ...EVERY_EVENT, ...over });
const A = arrival("01JAAAAAAAAAAAAAAAAAAA1111", "LASSO-12", "review");
const B = arrival("01JBBBBBBBBBBBBBBBBBBB2222", null, "implement");

describe("an Event filter", () => {
  it("lets everything through when it names nothing", () => {
    expect([A, B].filter((e) => matches(EVERY_EVENT, e))).toEqual([A, B]);
  });

  it("finds a Ticket by id, short id or reference, in any case", () => {
    expect(matches(filter({ tickets: [A.ticket.id] }), A)).toBe(true);
    expect(matches(filter({ tickets: ["aaaa1111"] }), A)).toBe(true);
    expect(matches(filter({ tickets: ["lasso-12"] }), A)).toBe(true);
    expect(matches(filter({ tickets: ["LASSO-13"] }), A)).toBe(false);
  });

  it("widens with each value of one filter", () => {
    const f = filter({ tickets: ["LASSO-12", "BBBB2222"] });
    expect([A, B].filter((e) => matches(f, e))).toEqual([A, B]);
  });

  it("narrows with each filter given", () => {
    expect(matches(filter({ tickets: ["LASSO-12"], stages: ["implement"] }), A)).toBe(false);
    expect(matches(filter({ tickets: ["LASSO-12"], stages: ["review"], kinds: ["arrived"] }), A)).toBe(true);
  });

  it("matches a Stage by name in any case", () => {
    expect(matches(filter({ stages: ["Review"] }), A)).toBe(true);
    expect(matches(filter({ stages: ["Review"] }), B)).toBe(false);
  });
});

describe("a Session's end", () => {
  it("matches the Stage the Session worked, not where the Ticket has gone since", () => {
    const ticket = { id: "01JCCCCCCCCCCCCCCCCCCC3333", reference: null, name: null, repo: "app", pipeline: "default", stage: "ship", branch: "b", worktree: "/w" } as unknown as TicketRow;
    const ended = buildEvent(ticket, { kind: "session.ended", session: { id: "s", stage: "review", round: 1, mode: "headless", outcome: "succeeded", endedBy: "outcome", endedReason: null, finalMessage: null } }, ctx);
    expect(matches(filter({ stages: ["review"] }), ended)).toBe(true);
    expect(matches(filter({ stages: ["ship"] }), ended)).toBe(false);
  });
});

describe("an Attention Event", () => {
  it("matches the Stage the Attention was at", () => {
    const ticket = { id: "01JCCCCCCCCCCCCCCCCCCC3333", reference: null, name: null, repo: "app", pipeline: "default", stage: "review", branch: "b", worktree: "/w" } as unknown as TicketRow;
    const stopped = buildEvent(ticket, { kind: "attention.stopped", attention: { reason: "human", stage: "implement", why: "not started" } }, ctx);
    expect(matches(filter({ stages: ["implement"] }), stopped)).toBe(true);
    expect(matches(filter({ stages: ["review"] }), stopped)).toBe(false);
  });
});

describe("what a listener asks for", () => {
  it("drops blanks and keeps the rest", () => {
    expect(parseFilter({ tickets: [" LASSO-12 ", ""], kinds: ["arrived"] })).toEqual({ filter: { tickets: ["LASSO-12"], kinds: ["arrived"], stages: [] } });
    expect(parseFilter({})).toEqual({ filter: EVERY_EVENT });
  });

  it("refuses an unknown kind, naming the kinds there are", () => {
    const parsed = parseFilter({ kinds: ["arrived", "arived"] });
    expect(parsed).toEqual({ problem: expect.stringContaining("no Event kind arived") });
    expect((parsed as { problem: string }).problem).toContain("arrived");
  });
});
