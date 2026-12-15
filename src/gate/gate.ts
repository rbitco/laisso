import type { Logger } from "../server/log.ts";
import type { TickChange } from "../server/tick.ts";
import { TicketWork } from "../server/ticket-work.ts";
import type { Tickets } from "../store/tickets.ts";
import type { Prerequisites } from "../store/prerequisites.ts";
import type { Progress } from "../session/progress.ts";

export interface GateDeps {
  tickets: Tickets;
  prerequisites: Prerequisites;
  progress: Progress;
  log: Logger;
  /** Told when a gate that outlasted its tick opens. */
  late?: () => void;
}

/**
 * The Gate on the Tick (CONTEXT.md: Gated; LASSO-263). First in each tick,
 * every Ticket with an unmet Prerequisite has it checked against what Laisso
 * last recorded of the other Ticket; each one met is stamped, and never
 * unstamped, whether or not this Ticket has got to the Stage it gates
 * (LASSO-266). When the last one gating a Gated Ticket's Stage is met, its
 * branch is brought up to its base if it has no work of its own, and the gate
 * opens: the Stage starts as it would have on arrival, joining the queue when
 * the cap is full. A Ticket Flagged while Gated is passed over, stamping
 * nothing, until its Flag is cleared.
 */
export class Gate {
  private deps: GateDeps;
  private work: TicketWork;

  constructor(deps: GateDeps) {
    this.deps = deps;
    this.work = new TicketWork({ step: "gate", limit: Infinity, log: deps.log, late: deps.late });
  }

  /** Resolves once every gate this pass began opening is through. */
  settle(): Promise<void> {
    return this.work.settle();
  }

  /** The tick's pass over Tickets still waiting on a Prerequisite: one line per Ticket whose gate opened. */
  open(now: () => string = () => new Date().toISOString()): Promise<TickChange[]> {
    const { tickets, prerequisites, progress } = this.deps;
    const waiting = prerequisites.waitingTickets().filter((id) => {
      const ticket = tickets.get(id);
      return ticket !== null && !(ticket.flagged_at && progress.gated(ticket));
    });
    return this.work.run(waiting, async (id) => {
      try {
        return await this.check(id, now);
      } catch (error) {
        this.deps.log.error("gate.check_failed", { ticket: id, error: error instanceof Error ? error.message : String(error) });
        return [];
      }
    });
  }

  private async check(id: string, now: () => string): Promise<TickChange[]> {
    const { prerequisites, progress } = this.deps;
    const met = prerequisites.unmet(id).filter((row) => progress.prerequisiteMet(row));
    if (!met.length) return [];
    const opened = await progress.meet(id, met, now);
    if (!opened) return [];
    return [{ ticket: id, summary: opened.stage ? `Prerequisites met; ${opened.stage.name} may start` : "Prerequisites met" }];
  }
}
