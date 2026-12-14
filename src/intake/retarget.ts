import { Git } from "../git.ts";
import type { Logger } from "../server/log.ts";
import { ticketLabel, type Tickets, type TicketRow } from "../store/tickets.ts";
import type { Sessions, SessionRow } from "../store/sessions.ts";
import type { Visits, VisitRow } from "../store/visits.ts";
import { checkTarget } from "./intake.ts";

/** A change of Target Branch that Laisso refuses, with the reason a human reads. */
export class RetargetError extends Error {}

const FIXED = "the Target Branch can change only before the first Stage starts";

/**
 * Why a Ticket's Target Branch can no longer change, or null while it can. It
 * is fixed once the Ticket has had any Session (Runner, terminal or Action),
 * its first Stage's check has run, it has left its first Visit (walked on,
 * Skipped, Routed or sent), or it is done or Abandoned. Flagged and holding
 * Tickets can still change.
 */
export function targetLock(ticket: Pick<TicketRow, "id" | "name" | "reference" | "state">, sessions: Pick<SessionRow, "stage">[], visits: Pick<VisitRow, "stage" | "left_at" | "check_run" | "check_result">[]): string | null {
  if (ticket.state !== "active") return `Ticket ${ticketLabel(ticket)} is ${ticket.state}; its Target Branch is fixed`;
  if (visits.length > 1 || visits.some((v) => v.left_at !== null)) return `Ticket ${ticketLabel(ticket)} has left ${visits[0]!.stage}; ${FIXED}`;
  const started = sessions[0]?.stage ?? (visits[0]?.check_result !== null && visits[0]?.check_result !== undefined ? visits[0].stage : null);
  if (started) return `${started} has started; ${FIXED}`;
  return null;
}

export interface RetargetDeps {
  tickets: Tickets;
  sessions: Sessions;
  visits: Visits;
  log: Logger;
  /** Whether a wait Stage's check is running in the Ticket's worktree now; its branch isn't moved under it. */
  checkRunning?: (ticket: string) => boolean;
  /** The git a Ticket's worktree is read and moved with; tests pass their own. */
  gitFor?: (worktree: string) => Git;
}

/**
 * Changing a Ticket's Target Branch after Intake (LASSO-264). The Ticket's
 * branch is reset to start from the new Target Branch, so this is allowed
 * only while nothing has been built on it: before the first Stage starts,
 * with no commits of its own, nothing pushed, and no uncommitted changes.
 * While a change runs the Ticket is busy, and every place a Stage starts
 * skips it (or, for a human Trigger, refuses).
 */
export class Retarget {
  private deps: RetargetDeps;
  private retargeting = new Set<string>();

  constructor(deps: RetargetDeps) {
    this.deps = deps;
  }

  /** Whether the Ticket's Target Branch is being changed right now. */
  busy(id: string): boolean {
    return this.retargeting.has(id);
  }

  /**
   * Why the Target Branch can't change now, or null: from the store as it
   * stands, and while a first wait Stage's check is running (its result isn't
   * written yet, but it has started).
   */
  lock(ticket: TicketRow): string | null {
    const locked = targetLock(ticket, this.deps.sessions.forTicket(ticket.id), this.deps.visits.forTicket(ticket.id));
    if (locked) return locked;
    if (this.deps.checkRunning?.(ticket.id)) return `${ticket.stage}'s check is running; ${FIXED}`;
    return null;
  }

  /**
   * Change the Target Branch to `target`, or to the repo's default branch for
   * null (or the default's own name), which is stored as none. Naming the
   * current one changes nothing. Throws RetargetError when refused and
   * IntakeError for a name that is no usable branch, as Intake does.
   */
  async change(ticket: TicketRow, target: string | null): Promise<TicketRow> {
    const { tickets, log } = this.deps;
    const locked = this.lock(ticket);
    if (locked) throw new RetargetError(locked);
    if (this.busy(ticket.id)) throw new RetargetError(`Ticket ${ticketLabel(ticket)}'s Target Branch is already being changed; try again`);
    // Claimed before any git work, so no Stage starts while the branch moves under it.
    this.retargeting.add(ticket.id);
    try {
      const git = this.deps.gitFor?.(ticket.worktree) ?? new Git(ticket.worktree);
      // Fetched either way, so origin's refs (the new start, the Ticket's own branch) are current.
      let name: string | null = null;
      if (target?.trim()) name = await checkTarget(git, target, ticket.branch, ticket.repo);
      else await git.fetch();
      // Read again: the Ticket may have moved on (Skipped, Abandoned) during the fetch.
      const fresh = tickets.get(ticket.id)!;
      const still = this.lock(fresh);
      if (still) throw new RetargetError(still);
      if (name === fresh.target_branch) return fresh;

      if (await git.refExists(`refs/remotes/origin/${fresh.branch}`)) throw new RetargetError(`branch ${fresh.branch} is on origin; moving it would make the next push diverge, so its Target Branch is fixed`);
      if (await git.dirty()) throw new RetargetError(`branch ${fresh.branch} has uncommitted changes; commit or discard them before changing its Target Branch`);
      const defaultBranch = await git.defaultBranch();
      const oldName = fresh.target_branch ?? defaultBranch;
      const oldRef = await git.resolveBranch(oldName);
      if (!oldRef) throw new RetargetError(`Target Branch ${oldName} can't be found, so Laisso can't tell whether branch ${fresh.branch} has commits of its own`);
      const own = await git.countBetween(oldRef);
      if (own > 0) throw new RetargetError(`branch ${fresh.branch} has ${own} commit${own === 1 ? "" : "s"} of its own on top of ${oldName}; its Target Branch is fixed`);
      const newName = name ?? defaultBranch;
      const newRef = await git.resolveBranch(newName);
      if (!newRef) throw new RetargetError(`Target Branch ${newName} exists neither locally nor on origin`);

      await git.resetHard(newRef);
      // Stored straight after the reset, so the store never names a target the branch no longer starts from.
      const updated = tickets.update(fresh.id, { target_branch: name });
      log.info("ticket.retargeted", { ticket: fresh.id, from: fresh.target_branch, to: name, start: newRef });
      // Tracking as Intake would have left it: origin's default when started there, else nothing. Best-effort: a push names the branch anyway.
      const upstream = name === null && newRef.startsWith("origin/") ? newRef : null;
      await git.setUpstream(upstream).catch((error: unknown) => log.warn("ticket.retarget_upstream_failed", { ticket: fresh.id, upstream, error: String(error) }));
      return updated;
    } finally {
      this.retargeting.delete(ticket.id);
    }
  }
}
