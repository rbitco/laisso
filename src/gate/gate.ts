import type { Logger } from "../server/log.ts";
import type { TickChange } from "../server/tick.ts";
import { TicketWork } from "../server/ticket-work.ts";
import type { Tickets, TicketRow } from "../store/tickets.ts";
import type { PrLinks } from "../store/links.ts";
import type { PrerequisiteRow, Prerequisites } from "../store/prerequisites.ts";
import type { Visits } from "../store/visits.ts";
import type { PipelineVersions } from "../store/versions.ts";
import type { Progress } from "../session/progress.ts";
import { isMet, reachedOf, type Reached } from "../intake/prerequisites.ts";
import { Git } from "../git.ts";

export interface GateDeps {
  tickets: Tickets;
  prerequisites: Prerequisites;
  links: PrLinks;
  /** A `stage` threshold reads the other Ticket's Visits and its pinned Pipeline Version (LASSO-265). */
  visits: Visits;
  versions: PipelineVersions;
  pipelinesDir: string;
  progress: Progress;
  log: Logger;
  /** Moves an untouched branch to its base's fresh tip as the gate opens; git in the worktree unless a test says otherwise. */
  refresh?: (ticket: TicketRow) => Promise<"refreshed" | "kept">;
  /** Told when a gate that outlasted its tick opens. */
  late?: () => void;
}

/**
 * The Gate on the Tick (CONTEXT.md: Gated; LASSO-263). First in each tick,
 * every Gated Ticket has its unmet Prerequisites checked against what Laisso
 * last recorded of them; each one met is stamped, and never unstamped. When
 * the last is met, the Ticket's branch is brought up to its base if it has no
 * work of its own, and the gate opens: the first Stage starts as it would have
 * at Intake, joining the queue when the cap is full. A Flagged Ticket is passed
 * over, stamping nothing, until its Flag is cleared.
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

  /** The tick's pass over Gated Tickets: one line per Ticket whose gate opened. */
  open(now: () => string = () => new Date().toISOString()): Promise<TickChange[]> {
    const unflagged = this.deps.prerequisites.gatedTickets().filter((id) => !this.deps.tickets.get(id)?.flagged_at);
    return this.work.run(unflagged, async (id) => {
      try {
        return await this.check(id, now);
      } catch (error) {
        this.deps.log.error("gate.check_failed", { ticket: id, error: error instanceof Error ? error.message : String(error) });
        return [];
      }
    });
  }

  private async check(id: string, now: () => string): Promise<TickChange[]> {
    const { tickets, prerequisites, links, progress, log } = this.deps;
    const unmet = prerequisites.unmet(id);
    const met = unmet.filter((row) => {
      const of = tickets.get(row.prerequisite);
      return of !== null && isMet(of, row.threshold, links.links(of.id), row.stage, this.reached(row, of));
    });
    if (!met.length) return [];
    // Some are met, not all: stamp those now; the gate stays shut.
    if (met.length < unmet.length) {
      for (const row of met) this.meet(id, row.prerequisite, row.threshold, now());
      return [];
    }
    // The last ones: refresh the branch first, so no Session starts on the stale base while git runs.
    const ticket = tickets.get(id)!;
    await this.refresh(ticket);
    for (const row of met) this.meet(id, row.prerequisite, row.threshold, now());
    const fresh = tickets.get(id)!;
    if (fresh.state !== "active") return [];
    const current = progress.current(fresh);
    if ("problem" in current) return [{ ticket: id, summary: "Prerequisites met" }];
    log.info("gate.opened", { ticket: id, stage: current.stage.name });
    progress.entered(fresh, current.stage);
    return [{ ticket: id, summary: `Prerequisites met; ${current.stage.name} may start` }];
  }

  /** Where the other Ticket has got to, for a `stage` threshold; a Pipeline that cannot be read reaches nothing. */
  private reached(row: PrerequisiteRow, of: TicketRow): Reached | undefined {
    if (row.threshold !== "stage") return undefined;
    try {
      return reachedOf(of, this.deps.versions.forTicket(of, this.deps.pipelinesDir), this.deps.visits.forTicket(of.id));
    } catch {
      return undefined;
    }
  }

  private meet(ticket: string, prerequisite: string, threshold: string, at: string): void {
    if (this.deps.prerequisites.meet(ticket, prerequisite, at)) this.deps.log.info("gate.met", { ticket, prerequisite, threshold });
  }

  /** Bring an untouched branch up to its base's tip; a branch with work, or a git that fails, is left as it is. */
  private async refresh(ticket: TicketRow): Promise<void> {
    const refresh = this.deps.refresh ?? ((t: TicketRow) => new Git(t.worktree).refreshUntouched(t.target_branch));
    try {
      const outcome = await refresh(ticket);
      this.deps.log.info(outcome === "refreshed" ? "gate.branch_refreshed" : "gate.branch_kept", { ticket: ticket.id, branch: ticket.branch });
    } catch (error) {
      this.deps.log.warn("gate.branch_kept", { ticket: ticket.id, branch: ticket.branch, error: error instanceof Error ? error.message : String(error) });
    }
  }
}
