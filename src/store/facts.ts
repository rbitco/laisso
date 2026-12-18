import type { TicketRow } from "./tickets.ts";
import type { VisitRow } from "./visits.ts";
import type { SessionRow } from "./sessions.ts";

/**
 * Something that happened to a Ticket, as the store saw it land: the raw material of an Event (CONTEXT.md: Event).
 * The store reports each one once, after the write it belongs to, with the rows as they stand after it.
 */
export type Fact =
  | { kind: "intaken"; ticket: TicketRow }
  | { kind: "arrived"; ticket: TicketRow; visit: VisitRow; from: string | null }
  | { kind: "done"; ticket: TicketRow }
  | { kind: "abandoned"; ticket: TicketRow }
  /** Its Session's Outcome was recorded. The Sessions store reads no Tickets, so the Ticket is looked up when told. */
  | { kind: "session.ended"; session: SessionRow };

/** Where a store reports its Facts; the default hears nothing. */
export type Happened = (fact: Fact) => void;

export const nothingHappened: Happened = () => undefined;
