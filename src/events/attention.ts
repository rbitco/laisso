import type { DisplayState } from "../api/views.ts";

/** Why a Ticket needs a human (CONTEXT.md: Attention): it is Flagged, at a human-in-the-loop Stage, or holding. */
export type AttentionReason = "flagged" | "human" | "holding";

/** A Ticket's Attention as it stands: why, at which Stage, and the dashboard's line about it. */
export interface Attention {
  reason: AttentionReason;
  stage: string;
  /** The Flag's reason when Flagged; otherwise the dashboard's why line, such as "Start review when ready". */
  why: string;
}

/** The Attention a Ticket's displayed state shows, or null when it needs no human. */
export function attentionOf(stage: string, display: { state: DisplayState; why: string }): Attention | null {
  const reason: AttentionReason | null = display.state === "flagged" ? "flagged" : display.state === "needs_you" ? "human" : display.state === "holding" ? "holding" : null;
  return reason ? { reason, stage, why: display.why } : null;
}

/**
 * Whether two Attentions are one: the same reason at the same Stage, and for a Flag the same Flag. A human Stage's
 * why line moves on as its terminal opens, which is the same Attention still.
 */
export function sameAttention(a: Attention, b: Attention): boolean {
  return a.reason === b.reason && a.stage === b.stage && (a.reason !== "flagged" || a.why === b.why);
}

export type AttentionChange = "attention.began" | "attention.stopped";

/**
 * Attention is worked out from other state and never stored, so nothing records when it ends. The watcher keeps each
 * Ticket's last-known Attention and, told the Ticket's Attention now, says what began and what stopped: a change of
 * reason is the old one stopping and the new one beginning. What it is told first, by `seed`, it says nothing about.
 */
export class AttentionWatcher {
  private known = new Map<string, Attention>();
  private tell: (ticket: string, change: AttentionChange, attention: Attention) => void;

  constructor(tell: (ticket: string, change: AttentionChange, attention: Attention) => void) {
    this.tell = tell;
  }

  /** What a Ticket's Attention already is, as at startup: remembered, never told. */
  seed(ticket: string, attention: Attention | null): void {
    if (attention) this.known.set(ticket, attention);
    else this.known.delete(ticket);
  }

  /** A Ticket's Attention now; tells what stopped, then what began, if anything did. */
  observe(ticket: string, attention: Attention | null): void {
    const was = this.known.get(ticket) ?? null;
    if (was && attention && sameAttention(was, attention)) {
      this.known.set(ticket, attention);
      return;
    }
    this.seed(ticket, attention);
    if (was) this.tell(ticket, "attention.stopped", was);
    if (attention) this.tell(ticket, "attention.began", attention);
  }
}
