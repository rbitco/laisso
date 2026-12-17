import { ticketLabel, type TicketRow } from "../store/tickets.ts";
import type { PrLinkRow } from "../store/links.ts";
import type { PrerequisiteRow, Threshold } from "../store/prerequisites.ts";
import { STAGE_NAME } from "../pipeline/load.ts";

/** One `--after` as a human wrote it: the Ticket to find, as `laisso` finds any Ticket, its threshold, the Stage a `stage` threshold names, and the waiting Ticket's Stage it gates. */
export interface AfterSpec {
  key: string;
  threshold: Threshold;
  stage?: string;
  /** The Stage of the waiting Ticket that waits; left out, its first. */
  gates?: string;
}

/** `@gates:` anywhere in what is left once a trailing one is taken off: it was given twice, or before the threshold. */
const GATES = /@gates(?=[:@]|$)/;

/**
 * `LASSO-12`, `LASSO-12@merged`, `4F3K9QZ2@done`, `LASSO-12@stage:review`: the Ticket,
 * and the threshold it must reach, `merged` unless named. A trailing `@gates:implement`
 * names the Stage of the new Ticket that waits, its first unless named (LASSO-266). An
 * unknown threshold, a bad Stage name or a missing Ticket is a problem; a bare `@review`
 * is asked about.
 */
export function parseAfter(text: string, prefix = "--after "): AfterSpec | { problem: string } {
  const value = text.trim();
  const last = value.lastIndexOf("@");
  const suffix = last < 0 ? "" : value.slice(last);
  const named = GATES.test(suffix) ? suffix.slice("@gates:".length).trim() : null;
  const rest = named === null ? value : value.slice(0, last);
  if (GATES.test(rest)) return { problem: `${prefix}${value}: @gates:<stage> goes last, once, as in LASSO-12@done@gates:implement` };
  if (named === null) return parseThreshold(value, value, prefix);
  if (!named) return { problem: `${prefix}${value}: @gates: needs a Stage name, as in @gates:implement` };
  if (!STAGE_NAME.test(named)) return { problem: `${prefix}${value}: ${notStageName(named)}` };
  const spec = parseThreshold(rest, value, prefix);
  return "problem" in spec ? spec : { ...spec, gates: named };
}

const notStageName = (name: string) => `${name} is not a Stage name; Stage names are lowercase letters, digits, and hyphens`;

/** The Ticket and threshold of an `--after` with any `@gates:` taken off; `whole` is the entry as written, for the problem. */
function parseThreshold(value: string, whole: string, prefix: string): AfterSpec | { problem: string } {
  const at = value.lastIndexOf("@");
  const key = (at < 0 ? value : value.slice(0, at)).trim();
  const threshold = at < 0 ? "merged" : value.slice(at + 1).trim();
  if (!key) return { problem: `${prefix}${whole || '""'} names no Ticket` };
  if (threshold === "merged" || threshold === "done") return { key, threshold };
  if (threshold.startsWith("stage:")) {
    const stage = threshold.slice("stage:".length).trim();
    if (!stage) return { problem: `${prefix}${whole}: @stage: needs a Stage name, as in @stage:review` };
    if (!STAGE_NAME.test(stage)) return { problem: `${prefix}${whole}: ${notStageName(stage)}` };
    return { key, threshold: "stage", stage };
  }
  const hint = STAGE_NAME.test(threshold) ? `; did you mean @stage:${threshold}?` : "";
  return { problem: `${prefix}${whole}: the threshold must be @merged, @done or @stage:<name>, not @${threshold}${hint}` };
}

/** What a Prerequisite added after Intake would gate, against where its Ticket is (LASSO-268). */
export interface GateCheck {
  /** The waiting Ticket's Stages in order, from its pinned Version. */
  stages: string[];
  /** The Stage it is at. */
  at: string;
  /** Whether that Stage has started on this Visit: a Session, or a check run or running. */
  started: boolean;
  /** The Stage named by `@gates:`; null for the first. */
  gates: string | null;
  /** The entry as the human wrote it, to name in the refusal and build the hint from. */
  entry: string;
  /** The waiting Ticket, as people read it. */
  ticket: string;
}

/**
 * Why a Prerequisite can't gate the Stage it names, or null when it can. A gate shuts its Stage and every later one,
 * so one on a Stage the Ticket has passed, or on the current Stage once it has started, would freeze the Ticket where
 * it is. The hint names the Stage after the current one, keeping the threshold as written.
 */
export function gateRefusal(check: GateCheck): string | null {
  const gate = check.gates ?? check.stages[0];
  if (gate === undefined) return null;
  const gi = check.stages.indexOf(gate);
  const here = check.stages.indexOf(check.at);
  if (gi < 0 || here < 0 || gi > here || (gi === here && !check.started)) return null;
  const entry = check.entry.trim();
  const why = gi === here ? `${gate} has started on ${check.ticket}, so it can't wait now` : `${check.ticket} is already past ${gate}, so it can't wait there`;
  const next = check.stages[here + 1];
  const base = entry.replace(/@gates:[^@]*$/, "");
  const hint = next ? `name a later Stage, as in ${base}@gates:${next}` : `${check.ticket} has no later Stage to gate`;
  return `${entry}: ${why}; ${hint}`;
}

/** The one of a Ticket's own Prerequisites `key` names, by id, short id or reference; the Ticket it waits on may since have been Abandoned and taken in again. */
export function matchPrerequisite<Row extends Pick<PrerequisiteRow, "prerequisite"> & { of: Pick<TicketRow, "reference" | "name"> | null }>(rows: Row[], key: string): Row | null {
  const k = key.trim();
  if (!k) return null;
  const exact = rows.find((r) => r.prerequisite === k || (r.of?.reference ?? null) === k || (r.of?.name ?? null) === k);
  if (exact) return exact;
  const short = rows.filter((r) => r.prerequisite.endsWith(k.toUpperCase()));
  return short.length === 1 ? short[0]! : null;
}

/** How a threshold is shown everywhere: `merged`, `done`, or `stage review`. */
export function thresholdLabel(row: Pick<PrerequisiteRow, "threshold" | "stage">): string {
  return row.threshold === "stage" ? `stage ${row.stage}` : row.threshold;
}

/**
 * Whether a Prerequisite gates a Ticket at Stage `at` of a Pipeline Version's `stages`, in order: the Stage it names
 * and every later one, so nothing that jumps over that Stage gets past it. One that names none gates the first Stage,
 * and so every Stage. A Stage the Version lacks gates everywhere: the gate stays shut rather than silently open.
 */
export function gatesAt(row: Pick<PrerequisiteRow, "gates">, stages: string[], at: string): boolean {
  if (row.gates === null) return true;
  const gate = stages.indexOf(row.gates);
  const here = stages.indexOf(at);
  return gate < 0 || here < 0 || here >= gate;
}

/** The unmet Prerequisites that gate the Stage a Ticket is at. `stages` is null when its Pipeline cannot be read: every unmet one then. */
export function gatingAt<Row extends Pick<PrerequisiteRow, "gates" | "met_at">>(rows: Row[], stages: string[] | null, at: string): Row[] {
  return rows.filter((row) => row.met_at === null && (stages === null || gatesAt(row, stages, at)));
}

/**
 * Whether a Ticket can be Gated at all, given a Prerequisite that gates its Stage: it is active, and not holding,
 * since Start comes first. A Flagged one counts even if holding, so no Flag exit starts a Stage past its gate.
 */
export function gateable(ticket: Pick<TicketRow, "state" | "holding_since" | "flagged_at">): boolean {
  return ticket.state === "active" && (ticket.holding_since === null || ticket.flagged_at !== null);
}

/** Where a Ticket has got to, for a `stage` threshold: its current Version's Stages in order, and every Stage it has Visited. */
export interface Reached {
  stages: string[];
  visited: string[];
}

/** The `after` a client sent, as separate entries: a list, or one string split on commas and spaces, as the dashboard field sends. */
export function afterList(value: unknown): string[] {
  const parts = Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : typeof value === "string" ? [value] : [];
  return parts.flatMap((p) => p.split(/[\s,]+/)).filter(Boolean);
}

/** A Ticket's Reached: the Stage order of its Pipeline Version, and every Stage it has Visited, the one it is at included. */
export function reachedOf(of: Pick<TicketRow, "stage">, pipeline: { stages: Array<{ name: string }> }, visits: Array<{ stage: string }>): Reached {
  return { stages: pipeline.stages.map((s) => s.name), visited: [...new Set([...visits.map((v) => v.stage), of.stage])] };
}

/**
 * Whether a Prerequisite Ticket has reached the threshold, from what Laisso last
 * recorded of it (no gh calls). Done meets every threshold. `merged` is also met
 * by a Ticket with at least one Owned PR, every one of them merged; no Owned PR is not met.
 * `stage` is met once any Stage the Ticket Visited is the named one or later in its
 * current Version; a Visited Stage that Version lacks is ignored, and so is a named
 * Stage it lacks.
 */
export function isMet(
  prerequisite: Pick<TicketRow, "state">,
  threshold: Threshold,
  links: Pick<PrLinkRow, "role" | "state">[],
  stage: string | null = null,
  reached?: Reached,
): boolean {
  if (prerequisite.state === "done") return true;
  if (prerequisite.state !== "active") return false;
  if (threshold === "stage") {
    if (stage === null || !reached) return false;
    const at = reached.stages.indexOf(stage);
    return at >= 0 && reached.visited.some((s) => reached.stages.indexOf(s) >= at);
  }
  if (threshold !== "merged") return false;
  const owned = links.filter((l) => l.role === "owned");
  return owned.length > 0 && owned.every((l) => l.state === "MERGED");
}

/** An unmet Prerequisite as the why line names it: its Ticket (when it still exists) and threshold. */
export interface Waiting {
  of: Pick<TicketRow, "id" | "name" | "reference" | "state"> | null;
  prerequisite: string;
  threshold: Threshold;
  stage: string | null;
}

/** `LASSO-12 (stage review), 4F3K9QZ2 (done)`, then `; LASSO-12 was Abandoned` for each Prerequisite that was. */
export function waitsOn(waiting: Waiting[]): string {
  const label = (w: Waiting) => (w.of ? ticketLabel(w.of) : w.prerequisite.slice(-8));
  const list = waiting.map((w) => `${label(w)} (${thresholdLabel(w)})`).join(", ");
  const abandoned = waiting.filter((w) => w.of?.state === "abandoned").map((w) => `${label(w)} was Abandoned`);
  return [list, ...abandoned].join("; ");
}
