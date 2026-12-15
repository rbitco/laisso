import { ticketLabel, type TicketRow } from "../store/tickets.ts";
import type { PrLinkRow } from "../store/links.ts";
import type { PrerequisiteRow, Threshold } from "../store/prerequisites.ts";
import { STAGE_NAME } from "../pipeline/load.ts";

/** One `--after` as a human wrote it: the Ticket to find, as `laisso` finds any Ticket, its threshold, and the Stage a `stage` threshold names. */
export interface AfterSpec {
  key: string;
  threshold: Threshold;
  stage?: string;
}

/**
 * `LASSO-12`, `LASSO-12@merged`, `4F3K9QZ2@done`, `LASSO-12@stage:review`: the Ticket,
 * and the threshold it must reach, `merged` unless named. An unknown threshold, a bad
 * Stage name or a missing Ticket is a problem; a bare `@review` is asked about.
 */
export function parseAfter(text: string): AfterSpec | { problem: string } {
  const value = text.trim();
  const at = value.lastIndexOf("@");
  const key = (at < 0 ? value : value.slice(0, at)).trim();
  const threshold = at < 0 ? "merged" : value.slice(at + 1).trim();
  if (!key) return { problem: `--after ${value || '""'} names no Ticket` };
  if (threshold === "merged" || threshold === "done") return { key, threshold };
  if (threshold.startsWith("stage:")) {
    const stage = threshold.slice("stage:".length).trim();
    if (!stage) return { problem: `--after ${value}: @stage: needs a Stage name, as in @stage:review` };
    if (!STAGE_NAME.test(stage)) return { problem: `--after ${value}: ${stage} is not a Stage name; Stage names are lowercase letters, digits, and hyphens` };
    return { key, threshold: "stage", stage };
  }
  const hint = STAGE_NAME.test(threshold) ? `; did you mean @stage:${threshold}?` : "";
  return { problem: `--after ${value}: the threshold must be @merged, @done or @stage:<name>, not @${threshold}${hint}` };
}

/** How a threshold is shown everywhere: `merged`, `done`, or `stage review`. */
export function thresholdLabel(row: Pick<PrerequisiteRow, "threshold" | "stage">): string {
  return row.threshold === "stage" ? `stage ${row.stage}` : row.threshold;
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
