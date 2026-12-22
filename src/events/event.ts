import type { Fact } from "../store/facts.ts";
import type { TicketRow } from "../store/tickets.ts";
import type { ArrivedBy, ChosenBy } from "../store/visits.ts";
import type { EndedReason, SessionMode } from "../store/sessions.ts";
import type { OutcomeStatus } from "../runner/adapter.ts";
import type { Attention } from "./attention.ts";
import type { PrLinkRow, PrRole, PrSource } from "../store/links.ts";
import type { PrState } from "../review/feedback.ts";
import type { ChecksState, NewComment, PrSummary, SummaryReview } from "../review/summary.ts";
import { parsePrUrl } from "../review/github.ts";
import { ulid } from "../ulid.ts";

/**
 * The Event format's version (CONTEXT.md: Event). The stream is experimental: the format may change between minor
 * releases, but within one version fields are only ever added, and any change that could break a listener bumps it.
 */
export const EVENT_FORMAT = 1;

/** Every kind of Event, in the order a Ticket usually meets them. */
export const EVENT_KINDS = [
  "intaken",
  "arrived",
  "attention.began",
  "attention.stopped",
  "session.ended",
  "pr.linked",
  "pr.pushed",
  "pr.checks",
  "pr.review",
  "pr.comment",
  "pr.state",
  "done",
  "abandoned",
] as const;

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

/** A Session ended, with its Outcome (CONTEXT.md: Session, Outcome). */
export interface SessionDetail {
  id: string;
  /** The Stage it worked, which may differ from the Ticket's Stage by the time the Event is read. */
  stage: string;
  /** The Round it worked, in a repeating Stage; null elsewhere. */
  round: number | null;
  /** headless or terminal for a Runner, action for an Action. */
  mode: SessionMode;
  /** Its Outcome; null when a human ended it rather than the Runner, as `endedBy` says. */
  outcome: OutcomeStatus | null;
  endedBy: "outcome" | "human" | null;
  /** Why it was cut short, when it was: shutdown, wall_time, abandon or stop. */
  endedReason: EndedReason | null;
  /** The Outcome's final message, or what the human's end left. */
  finalMessage: string | null;
}

/** The PR a PR Event is about, as Laisso last saw it (LASSO-279). What it has not read yet is null. */
export interface EventPr {
  url: string;
  number: number;
  /** owner/name on GitHub. */
  repo: string;
  title: string | null;
  state: PrState | null;
  /** The head branch, and its newest commit. */
  branch: string | null;
  head: string | null;
  /** owned: the Ticket's own work. referenced: context only. */
  role: PrRole;
}

/** A comment new on the PR: top-level, or a reply in a review thread. */
export type EventComment = Omit<NewComment, "updatedAt"> & { body: string };

/** What one kind of Event says beyond the fields every Event carries. */
export type EventBody =
  | { kind: "intaken" }
  | { kind: "arrived"; arrived: ArrivedDetail }
  /** A Ticket began or stopped needing a human; a stop carries the Attention that ended. */
  | { kind: "attention.began" | "attention.stopped"; attention: Attention }
  | { kind: "session.ended"; session: SessionDetail }
  | { kind: "done" }
  | { kind: "abandoned" }
  /** A PR was linked to the Ticket: found on its branch, or linked by a human or an agent. */
  | { kind: "pr.linked"; pr: EventPr; linked: { source: PrSource } }
  | { kind: "pr.pushed"; pr: EventPr; pushed: { from: string; to: string } }
  /** The checks taken together moved from one state to another; `failing` names those that failed. */
  | { kind: "pr.checks"; pr: EventPr; checks: { from: ChecksState; to: ChecksState; failing: Array<{ name: string; url: string | null }> } }
  /** New reviews, or a changed review decision. */
  | { kind: "pr.review"; pr: EventPr; review: { decision: { from: string | null; to: string | null }; reviews: SummaryReview[] } }
  | { kind: "pr.comment"; pr: EventPr; comments: EventComment[] }
  | { kind: "pr.state"; pr: EventPr; state: { from: PrState; to: PrState } };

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

/** The Event a Fact the store reported becomes; null when its Ticket cannot be found. `ticketOf` looks one up. */
export function eventOf(fact: Fact, ctx: EventContext, ticketOf: (id: string) => TicketRow | null = () => null): LaissoEvent | null {
  switch (fact.kind) {
    case "session.ended": {
      const ticket = ticketOf(fact.session.ticket);
      if (!ticket) return null;
      const s = fact.session;
      return buildEvent(ticket, { kind: "session.ended", session: { id: s.id, stage: s.stage, round: s.round, mode: s.mode, outcome: s.outcome, endedBy: s.ended_by, endedReason: s.ended_reason, finalMessage: s.final_message } }, ctx);
    }
    case "intaken":
    case "done":
    case "abandoned":
      return buildEvent(fact.ticket, { kind: fact.kind }, ctx);
    case "pr.linked":
      return buildEvent(fact.ticket, { kind: "pr.linked", pr: linkPr(fact.link), linked: { source: fact.link.source } }, ctx);
    case "pr.changed":
      return buildEvent(fact.ticket, prBody(fact.change, summaryPr(fact.pr, fact.role)), ctx);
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

/** A PR Event's body for one change the snapshot saw. */
function prBody(change: Extract<Fact, { kind: "pr.changed" }>["change"], pr: EventPr): EventBody {
  switch (change.kind) {
    case "pr.state":
      return { kind: "pr.state", pr, state: { from: change.from, to: change.to } };
    case "pr.pushed":
      return { kind: "pr.pushed", pr, pushed: { from: change.from, to: change.to } };
    case "pr.checks":
      return { kind: "pr.checks", pr, checks: { from: change.from, to: change.to, failing: change.failing } };
    case "pr.review":
      return { kind: "pr.review", pr, review: { decision: change.decision, reviews: change.reviews } };
    case "pr.comment":
      return { kind: "pr.comment", pr, comments: change.comments.map(({ updatedAt: _, ...c }) => c) };
  }
}

function summaryPr(pr: PrSummary, role: PrRole): EventPr {
  return { url: pr.url, number: pr.number, repo: `${pr.owner}/${pr.repo}`, title: pr.title || null, state: pr.state, branch: pr.headRef, head: pr.headSha || null, role };
}

function linkPr(link: PrLinkRow): EventPr {
  const ref = parsePrUrl(link.url);
  return { url: link.url, number: ref?.number ?? 0, repo: ref ? `${ref.owner}/${ref.repo}` : "", title: link.title, state: link.state, branch: link.head, head: null, role: link.role };
}
