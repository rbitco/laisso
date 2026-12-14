import { ticketLabel, type TicketRow } from "../store/tickets.ts";
import type { PrLinkRow } from "../store/links.ts";
import { THRESHOLDS, type Threshold } from "../store/prerequisites.ts";

/** One `--after` as a human wrote it: the Ticket to find, as `laisso` finds any Ticket, and its threshold. */
export interface AfterSpec {
  key: string;
  threshold: Threshold;
}

/**
 * `LASSO-12`, `LASSO-12@merged`, `4F3K9QZ2@done`: the Ticket, and the threshold it
 * must reach, `merged` unless named. An unknown threshold or a missing Ticket is a problem.
 */
export function parseAfter(text: string): AfterSpec | { problem: string } {
  const value = text.trim();
  const at = value.lastIndexOf("@");
  const key = (at < 0 ? value : value.slice(0, at)).trim();
  const threshold = at < 0 ? "merged" : value.slice(at + 1).trim();
  if (!key) return { problem: `--after ${value || '""'} names no Ticket` };
  if (!THRESHOLDS.includes(threshold as Threshold)) return { problem: `--after ${value}: the threshold must be @merged or @done, not @${threshold}` };
  return { key, threshold: threshold as Threshold };
}

/** The `after` a client sent, as separate entries: a list, or one string split on commas and spaces, as the dashboard field sends. */
export function afterList(value: unknown): string[] {
  const parts = Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : typeof value === "string" ? [value] : [];
  return parts.flatMap((p) => p.split(/[\s,]+/)).filter(Boolean);
}

/**
 * Whether a Prerequisite Ticket has reached the threshold, from what Laisso last
 * recorded of it (no gh calls). Done meets either threshold. `merged` is also met
 * by a Ticket with at least one Owned PR, every one of them merged; no Owned PR is not met.
 */
export function isMet(prerequisite: Pick<TicketRow, "state">, threshold: Threshold, links: Pick<PrLinkRow, "role" | "state">[]): boolean {
  if (prerequisite.state === "done") return true;
  if (threshold !== "merged" || prerequisite.state !== "active") return false;
  const owned = links.filter((l) => l.role === "owned");
  return owned.length > 0 && owned.every((l) => l.state === "MERGED");
}

/** An unmet Prerequisite as the why line names it: its Ticket (when it still exists) and threshold. */
export interface Waiting {
  of: Pick<TicketRow, "id" | "name" | "reference" | "state"> | null;
  prerequisite: string;
  threshold: Threshold;
}

/** `LASSO-12 (merged), 4F3K9QZ2 (done)`, then `; LASSO-12 was Abandoned` for each Prerequisite that was. */
export function waitsOn(waiting: Waiting[]): string {
  const label = (w: Waiting) => (w.of ? ticketLabel(w.of) : w.prerequisite.slice(-8));
  const list = waiting.map((w) => `${label(w)} (${w.threshold})`).join(", ");
  const abandoned = waiting.filter((w) => w.of?.state === "abandoned").map((w) => `${label(w)} was Abandoned`);
  return [list, ...abandoned].join("; ");
}
