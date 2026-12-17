import type { DatabaseSync } from "node:sqlite";
import type { TicketRow } from "./tickets.ts";

/**
 * How far a Prerequisite must get: `merged`, every Owned PR merged (or the Ticket done);
 * `done`, the Ticket done; `stage`, the Ticket at the row's Stage or past it (or done).
 */
export type Threshold = "merged" | "done" | "stage";

/** One Prerequisite of a Ticket (CONTEXT.md: Prerequisite). Once `met_at` is set it is never cleared. */
export interface PrerequisiteRow {
  ticket: string;
  /** The id of the Ticket that must reach the threshold. */
  prerequisite: string;
  threshold: Threshold;
  /** The Stage a `stage` threshold names; null for every other threshold. */
  stage: string | null;
  /** The waiting Ticket's Stage this gates, and every later one (LASSO-266); null is its first Stage. */
  gates: string | null;
  met_at: string | null;
  created_at: string;
}

/** A Prerequisite as it is shown: the row with the Prerequisite Ticket beside it. */
export interface PrerequisiteWithTicket extends PrerequisiteRow {
  of: TicketRow | null;
}

/** What Intake records for each Prerequisite: already met ones carry when that was seen. */
export type NewPrerequisite = Pick<PrerequisiteRow, "prerequisite" | "threshold" | "stage" | "gates" | "met_at">;

/**
 * A Ticket's Prerequisites (LASSO-263). Whether an unmet one gates the Ticket now depends on its Pipeline, which
 * `Progress.gated` reads. `meet` stamps a row once; nothing clears it, so a met Prerequisite never re-gates. `remove`
 * deletes one outright.
 */
export class Prerequisites {
  private db: DatabaseSync;
  private changed: (ticket: string) => void;

  constructor(db: DatabaseSync, changed: (ticket: string) => void = () => undefined) {
    this.db = db;
    this.changed = changed;
  }

  /** Record a Ticket's Prerequisites; `Tickets.insert` calls this inside the write that makes the Ticket. */
  add(ticket: string, rows: NewPrerequisite[], now: string = new Date().toISOString()): void {
    const insert = this.db.prepare(`INSERT INTO prerequisites (ticket, prerequisite, threshold, stage, gates, met_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`);
    for (const row of rows) insert.run(ticket, row.prerequisite, row.threshold, row.stage, row.gates, row.met_at, now);
  }

  /**
   * Add one Prerequisite after Intake (LASSO-268), or replace the one on the same Ticket while it is unmet: its
   * threshold, Stage and gated Stage change in one write, so its gate never opens in between. A met one is left as it
   * is, since a met Prerequisite never re-gates. Says which it did; null when the row was met and nothing changed.
   */
  put(ticket: string, row: NewPrerequisite, now: string = new Date().toISOString()): "added" | "replaced" | null {
    const existing = this.db.prepare(`SELECT met_at FROM prerequisites WHERE ticket = ? AND prerequisite = ?`).get(ticket, row.prerequisite) as { met_at: string | null } | undefined;
    if (existing && existing.met_at !== null) return null;
    if (existing) {
      this.db
        .prepare(`UPDATE prerequisites SET threshold = ?, stage = ?, gates = ?, met_at = ? WHERE ticket = ? AND prerequisite = ? AND met_at IS NULL`)
        .run(row.threshold, row.stage, row.gates, row.met_at, ticket, row.prerequisite);
    } else this.add(ticket, [row], now);
    this.changed(ticket);
    return existing ? "replaced" : "added";
  }

  /** The Ticket's Prerequisites, in the order they were given. */
  forTicket(ticket: string): PrerequisiteRow[] {
    return this.db.prepare(`SELECT * FROM prerequisites WHERE ticket = ? ORDER BY created_at, rowid`).all(ticket) as unknown as PrerequisiteRow[];
  }

  /** The Ticket's Prerequisites, each with its Ticket, for display. */
  withTickets(ticket: string): PrerequisiteWithTicket[] {
    const get = this.db.prepare(`SELECT * FROM tickets WHERE id = ?`);
    return this.forTicket(ticket).map((row) => ({ ...row, of: (get.get(row.prerequisite) as TicketRow | undefined) ?? null }));
  }

  /** The Ticket's Prerequisites not yet met. */
  unmet(ticket: string): PrerequisiteRow[] {
    return this.forTicket(ticket).filter((row) => row.met_at === null);
  }

  /** The unmet `stage` Prerequisites that name `prerequisite`: the ones an upgrade of that Ticket may strand. */
  waitingOnStage(prerequisite: string): PrerequisiteRow[] {
    return this.db
      .prepare(`SELECT * FROM prerequisites WHERE prerequisite = ? AND threshold = 'stage' AND met_at IS NULL ORDER BY created_at, rowid`)
      .all(prerequisite) as unknown as PrerequisiteRow[];
  }

  /** The ids of every active Ticket with a Prerequisite not yet met, Gated by it now or only later, oldest first. */
  waitingTickets(): string[] {
    const rows = this.db
      .prepare(`SELECT DISTINCT t.id, t.created_at FROM prerequisites p JOIN tickets t ON t.id = p.ticket WHERE p.met_at IS NULL AND t.state = 'active' ORDER BY t.created_at`)
      .all() as Array<{ id: string }>;
    return rows.map((r) => r.id);
  }

  /** Mark one Prerequisite met; a row already met keeps the time it was first met. True when this call met it. */
  meet(ticket: string, prerequisite: string, now: string = new Date().toISOString()): boolean {
    const done = this.db.prepare(`UPDATE prerequisites SET met_at = ? WHERE ticket = ? AND prerequisite = ? AND met_at IS NULL`).run(now, ticket, prerequisite);
    if (done.changes) this.changed(ticket);
    return done.changes > 0;
  }

  /** The unmet rows that name `prerequisite`, of Tickets still active: who is waiting on it. */
  waitingOn(prerequisite: string): PrerequisiteRow[] {
    return this.db
      .prepare(`SELECT p.* FROM prerequisites p JOIN tickets t ON t.id = p.ticket WHERE p.prerequisite = ? AND p.met_at IS NULL AND t.state = 'active' ORDER BY t.created_at, p.rowid`)
      .all(prerequisite) as unknown as PrerequisiteRow[];
  }

  /** Remove one Prerequisite from a Ticket, as a human waiving it does. True when there was one. */
  remove(ticket: string, prerequisite: string): boolean {
    const done = this.db.prepare(`DELETE FROM prerequisites WHERE ticket = ? AND prerequisite = ?`).run(ticket, prerequisite);
    if (done.changes) this.changed(ticket);
    return done.changes > 0;
  }

  /**
   * Whether making `prerequisite` a Prerequisite of `ticket` would close a
   * loop: `ticket` is the Prerequisite itself, or is reachable from it by
   * following Prerequisites. Met rows count too: the edge is still there.
   */
  wouldCycle(ticket: string, prerequisite: string): boolean {
    const next = this.db.prepare(`SELECT prerequisite FROM prerequisites WHERE ticket = ?`);
    const seen = new Set<string>();
    const stack = [prerequisite];
    while (stack.length) {
      const at = stack.pop()!;
      if (at === ticket) return true;
      if (seen.has(at)) continue;
      seen.add(at);
      for (const row of next.all(at) as Array<{ prerequisite: string }>) stack.push(row.prerequisite);
    }
    return false;
  }
}
