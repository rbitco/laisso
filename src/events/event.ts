import type { Fact } from "../store/facts.ts";
import type { TicketRow } from "../store/tickets.ts";
import type { ArrivedBy, ChosenBy } from "../store/visits.ts";
import { ulid } from "../ulid.ts";

/**
 * The Event format's version (CONTEXT.md: Event). The stream is experimental: the format may change between minor
 * releases, but within one version fields are only ever added, and any change that could break a listener bumps it.
 */
export const EVENT_FORMAT = 1;

/** Every kind of Event, in the order a Ticket usually meets them. */
export const EVENT_KINDS = ["intaken", "arrived", "done", "abandoned"] as const;

export type EventKind = (typeof EVENT_KINDS)[number];

/** The Ticket an Event is about, as it stands once the Event has happened: enough to act on without asking Laisso. */
export interface EventTicket {
  id: string;
  /** The tracker reference, or null for a Ticket that began as a prompt. */
  reference: string | null;
  name: string | null;
  repo: string;
  pipeline: string;
  /** The Stage the Ticket is at now. */
  stage: string;
  branch: string;
  worktree: string;
  /** The Ticket on the dashboard. */
  url: string;
}

/** A Ticket arrived at a Stage: a new Visit began (CONTEXT.md: Visit). */
export interface ArrivedDetail {
  /** The Stage it left; null for its first Visit, at Intake. */
  from: string | null;
  /** How it came: walking forward, by a Route, sent by a human, admitted by Intake, or landed by a Version upgrade. */
  by: ArrivedBy;
  /** The Route taken, and who chose it; null unless it came by a Route. */
  route: string | null;
  chosenBy: ChosenBy | null;
  /** This Visit's number among the Ticket's Visits to the Stage, from 1. */
  visit: number;
}

/** What one kind of Event says beyond the fields every Event carries. */
export type EventBody = { kind: "intaken" } | { kind: "arrived"; arrived: ArrivedDetail } | { kind: "done" } | { kind: "abandoned" };

/** One Event: who, when and what, in the format a listener reads. */
export type LaissoEvent = { id: string; time: string; version: typeof EVENT_FORMAT; ticket: EventTicket } & EventBody;

/** Where Event links point: the dashboard's root, as `http://localhost:<port>`. */
export interface EventContext {
  baseUrl: string;
  /** For tests: the clock and the id. */
  now?: Date;
  id?: string;
}

export function eventTicket(ticket: TicketRow, baseUrl: string): EventTicket {
  return {
    id: ticket.id,
    reference: ticket.reference,
    name: ticket.name,
    repo: ticket.repo,
    pipeline: ticket.pipeline,
    stage: ticket.stage,
    branch: ticket.branch,
    worktree: ticket.worktree,
    url: `${baseUrl}/#${ticket.id}`,
  };
}

/** An Event about `ticket`, saying `body`. */
export function buildEvent(ticket: TicketRow, body: EventBody, ctx: EventContext): LaissoEvent {
  const now = ctx.now ?? new Date();
  const { kind, ...detail } = body;
  return { id: ctx.id ?? ulid(now.getTime()), time: now.toISOString(), version: EVENT_FORMAT, kind, ticket: eventTicket(ticket, ctx.baseUrl), ...detail } as LaissoEvent;
}

/** The Event a Fact the store reported becomes. */
export function eventOf(fact: Fact, ctx: EventContext): LaissoEvent {
  switch (fact.kind) {
    case "intaken":
    case "done":
    case "abandoned":
      return buildEvent(fact.ticket, { kind: fact.kind }, ctx);
    case "arrived":
      return buildEvent(
        fact.ticket,
        {
          kind: "arrived",
          arrived: { from: fact.from, by: fact.visit.arrived_by, route: fact.visit.route, chosenBy: fact.visit.chosen_by, visit: fact.visit.number },
        },
        ctx,
      );
  }
}
