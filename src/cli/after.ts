import { createClient } from "./client.ts";
import type { TicketDetail } from "../api/views.ts";
import { prerequisiteBlock } from "./status.ts";

export interface AfterOptions {
  portFlag?: number;
  ticket?: string;
  action?: string;
  prerequisite?: string;
  json: boolean;
}

const USAGE = "usage: laisso after <ticket> add <prereq>[@merged|@done|@stage:<name>][@gates:<stage>]\n       laisso after <ticket> remove <prereq>";

/**
 * `laisso after <ticket> add|remove <prereq>` (LASSO-268): edit a Ticket's Prerequisites after Intake, with the same
 * checks as `laisso add --after`. Adding one the Ticket already waits on replaces it; removing the last unmet one
 * that gates it lets its Stage start on the next Tick. Prints the Ticket's `after:` block and its state.
 */
export async function after(opts: AfterOptions): Promise<number> {
  if (!opts.ticket || (opts.action !== "add" && opts.action !== "remove") || !opts.prerequisite?.trim()) {
    console.error(USAGE);
    return 1;
  }
  const client = createClient(opts.portFlag);
  const route = `/api/tickets/${encodeURIComponent(opts.ticket)}/prerequisites`;
  try {
    const detail =
      opts.action === "add" ? await client.post<TicketDetail>(route, { after: opts.prerequisite }) : await client.delete<TicketDetail>(route, { prerequisite: opts.prerequisite });
    if (opts.json) console.log(JSON.stringify(detail, null, 2));
    else console.log([...(prerequisiteBlock(detail).length ? prerequisiteBlock(detail) : ["after:     none"]), `state:     ${detail.display.label} (${detail.display.why})`].join("\n"));
    return 0;
  } catch (error) {
    if (error instanceof Error) {
      console.error(error.message);
      return 1;
    }
    throw error;
  }
}
