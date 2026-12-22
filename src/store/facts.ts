import type { TicketRow } from "./tickets.ts";
import type { VisitRow } from "./visits.ts";
import type { SessionRow } from "./sessions.ts";
import type { PrLinkRow, PrRole } from "./links.ts";
import type { PrChange, PrSummary } from "../review/summary.ts";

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
  | { kind: "session.ended"; session: SessionRow }
  /** A PR was linked to the Ticket, or its link revived or switched role. */
  | { kind: "pr.linked"; ticket: TicketRow; link: PrLinkRow }
  /** The PR snapshot saw a linked PR change between two reads (LASSO-279); one Fact per change and Ticket linking it. */
  | { kind: "pr.changed"; ticket: TicketRow; role: PrRole; pr: PrSummary; change: PrChange };

/** Where a store reports its Facts; the default hears nothing. */
export type Happened = (fact: Fact) => void;

export const nothingHappened: Happened = () => undefined;
