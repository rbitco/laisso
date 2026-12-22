import { EVENT_KINDS, type EventKind, type LaissoEvent } from "./event.ts";
import { shortId } from "../store/tickets.ts";
import { parsePrUrl } from "../review/github.ts";

/**
 * What one listener wants to hear. Each list is "any of these", and an empty one is "any at all"; an Event must pass
 * every list. So `--ticket A --ticket B --kind arrived` is: arrivals of A or B.
 */
export interface EventFilter {
  /** Tickets, by id, short id or tracker reference. */
  tickets: string[];
  /** Kinds, each a kind's name or a family of them: `pr.*` is every kind that starts `pr.`. */
  kinds: string[];
  /** Stages by name, any case. */
  stages: string[];
  /** PRs, by URL, owner/repo#N, #N or N; only PR Events match one. */
  prs: string[];
}

export const EVERY_EVENT: EventFilter = { tickets: [], kinds: [], stages: [], prs: [] };

/** A filter from what a listener asked for, or what is wrong with it: an unknown kind names the ones there are. */
export function parseFilter(asked: { tickets?: string[]; kinds?: string[]; stages?: string[]; prs?: string[] }): { filter: EventFilter } | { problem: string } {
  const clean = (values: string[] | undefined) => (values ?? []).map((v) => v.trim()).filter(Boolean);
  const kinds = clean(asked.kinds);
  const unknown = kinds.filter((k) => !EVENT_KINDS.some((kind) => kindMatches(k, kind)));
  if (unknown.length) return { problem: `no Event kind ${unknown.join(", ")}; the kinds are ${EVENT_KINDS.join(", ")}, and a family such as pr.*` };
  const prs = clean(asked.prs);
  const bad = prs.filter((p) => prKey(p) === null);
  if (bad.length) return { problem: `${bad.join(", ")} is not a PR: give its URL, owner/repo#N, #N or N` };
  return { filter: { tickets: clean(asked.tickets), kinds, stages: clean(asked.stages), prs } };
}

/** Whether a kind a listener asked for names this kind: the kind itself, or its family (`pr.*`). */
function kindMatches(asked: string, kind: EventKind): boolean {
  return asked.endsWith(".*") ? kind.startsWith(asked.slice(0, -1)) : asked === kind;
}

/** A PR as a listener gives it, for matching: its repo when given, and its number. */
function prKey(text: string): { repo: string | null; number: number } | null {
  const url = parsePrUrl(text.replace(/^http:/i, "https:"));
  if (url) return { repo: `${url.owner}/${url.repo}`.toLowerCase(), number: url.number };
  const m = /^(?:([\w.-]+\/[\w.-]+))?#?(\d+)$/.exec(text);
  return m ? { repo: m[1]?.toLowerCase() ?? null, number: Number(m[2]) } : null;
}

/** The Stage an Event is about. */
export function stageOf(event: LaissoEvent): string {
  if (event.kind === "session.ended") return event.session.stage;
  if (event.kind === "attention.began" || event.kind === "attention.stopped") return event.attention.stage;
  return event.ticket.stage;
}

/** Whether `filter` lets `event` through. */
export function matches(filter: EventFilter, event: LaissoEvent): boolean {
  if (filter.kinds.length && !filter.kinds.some((k) => kindMatches(k, event.kind))) return false;
  if (filter.stages.length && !filter.stages.some((s) => s.toLowerCase() === stageOf(event).toLowerCase())) return false;
  if (filter.tickets.length && !filter.tickets.some((t) => isTicket(t, event))) return false;
  if (filter.prs.length && !filter.prs.some((p) => isPr(p, event))) return false;
  return true;
}

function isPr(key: string, event: LaissoEvent): boolean {
  if (!("pr" in event)) return false;
  const want = prKey(key);
  return want !== null && want.number === event.pr.number && (want.repo === null || want.repo === event.pr.repo.toLowerCase());
}

function isTicket(key: string, event: LaissoEvent): boolean {
  const { id, reference } = event.ticket;
  return key === id || key.toUpperCase() === shortId(id) || (reference !== null && key.toLowerCase() === reference.toLowerCase());
}
