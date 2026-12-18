import { EVENT_KINDS, type EventKind, type LaissoEvent } from "./event.ts";
import { shortId } from "../store/tickets.ts";

/**
 * What one listener wants to hear. Each list is "any of these", and an empty one is "any at all"; an Event must pass
 * every list. So `--ticket A --ticket B --kind arrived` is: arrivals of A or B.
 */
export interface EventFilter {
  /** Tickets, by id, short id or tracker reference. */
  tickets: string[];
  kinds: EventKind[];
  /** Stages by name, any case. */
  stages: string[];
}

export const EVERY_EVENT: EventFilter = { tickets: [], kinds: [], stages: [] };

/** A filter from what a listener asked for, or what is wrong with it: an unknown kind names the ones there are. */
export function parseFilter(asked: { tickets?: string[]; kinds?: string[]; stages?: string[] }): { filter: EventFilter } | { problem: string } {
  const clean = (values: string[] | undefined) => (values ?? []).map((v) => v.trim()).filter(Boolean);
  const kinds = clean(asked.kinds);
  const unknown = kinds.filter((k) => !(EVENT_KINDS as readonly string[]).includes(k));
  if (unknown.length) return { problem: `no Event kind ${unknown.join(", ")}; the kinds are ${EVENT_KINDS.join(", ")}` };
  return { filter: { tickets: clean(asked.tickets), kinds: kinds as EventKind[], stages: clean(asked.stages) } };
}

/** The Stage an Event is about. */
export function stageOf(event: LaissoEvent): string {
  if (event.kind === "session.ended") return event.session.stage;
  if (event.kind === "attention.began" || event.kind === "attention.stopped") return event.attention.stage;
  return event.ticket.stage;
}

/** Whether `filter` lets `event` through. */
export function matches(filter: EventFilter, event: LaissoEvent): boolean {
  if (filter.kinds.length && !filter.kinds.includes(event.kind)) return false;
  if (filter.stages.length && !filter.stages.some((s) => s.toLowerCase() === stageOf(event).toLowerCase())) return false;
  if (filter.tickets.length && !filter.tickets.some((t) => isTicket(t, event))) return false;
  return true;
}

function isTicket(key: string, event: LaissoEvent): boolean {
  const { id, reference } = event.ticket;
  return key === id || key.toUpperCase() === shortId(id) || (reference !== null && key.toLowerCase() === reference.toLowerCase());
}
