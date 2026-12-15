import type { Logger } from "../server/log.ts";
import type { TicketRow } from "../store/tickets.ts";
import { Git } from "../git.ts";

/** Moves an untouched branch to its base's fresh tip; "kept" when the branch has work of its own. */
export type Refresh = (ticket: TicketRow) => Promise<"refreshed" | "kept">;

const gitRefresh: Refresh = (t) => new Git(t.worktree).refreshUntouched(t.target_branch);

/**
 * Bring a Ticket's untouched branch up to its base's tip before the gated Stage starts, as a gate opens. A
 * branch with work, or a git that fails, is left as it is; either way the outcome is logged.
 */
export async function refreshBranch(ticket: TicketRow, log: Logger, refresh: Refresh = gitRefresh): Promise<void> {
  try {
    const outcome = await refresh(ticket);
    log.info(outcome === "refreshed" ? "gate.branch_refreshed" : "gate.branch_kept", { ticket: ticket.id, branch: ticket.branch });
  } catch (error) {
    log.warn("gate.branch_kept", { ticket: ticket.id, branch: ticket.branch, error: error instanceof Error ? error.message : String(error) });
  }
}
