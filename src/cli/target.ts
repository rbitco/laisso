import { createClient } from "./client.ts";
import type { TicketDetail } from "../api/views.ts";

export interface TargetOptions {
  portFlag?: number;
  ticket?: string;
  branch?: string;
  json: boolean;
}

/**
 * `laisso target <ticket> <branch>`: change a Ticket's Target Branch before its first Stage starts. The Ticket's
 * branch is moved to start from it; naming the repo's default branch clears it. The Ticket is always named: inside
 * a Session the target is already fixed.
 */
export async function target(opts: TargetOptions): Promise<number> {
  if (!opts.ticket || !opts.branch?.trim()) {
    console.error("usage: laisso target <ticket> <branch>");
    return 1;
  }
  const client = createClient(opts.portFlag);
  try {
    const detail = await client.put<TicketDetail>(`/api/tickets/${encodeURIComponent(opts.ticket)}/target`, { target: opts.branch });
    if (opts.json) console.log(JSON.stringify(detail, null, 2));
    else console.log(detail.targetBranch ? `target: ${detail.targetBranch}` : "target: the repo's default branch");
    return 0;
  } catch (error) {
    if (error instanceof Error) {
      console.error(error.message);
      return 1;
    }
    throw error;
  }
}
