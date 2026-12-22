import { parseArgs } from "node:util";
import { serve } from "../server/serve.ts";
import { status } from "./status.ts";
import { add } from "./add.ts";
import { check } from "./check.ts";
import { pr as prCommand } from "./pr.ts";
import { route } from "./route.ts";
import { events } from "./events.ts";
import { target } from "./target.ts";
import { after } from "./after.ts";
import { doctor } from "./doctor.ts";
import { skill } from "./skill.ts";
import { setup } from "./setup.ts";

export const DEFAULT_PORT = 7433;

const USAGE = `usage:
  laisso                     start the Laisso process (dashboard, tick, Sessions)
  laisso setup               set up repos and Pipelines with a coding agent, here in this terminal
  laisso add <ref | prompt>  intake a tracker reference or a prompt as a Ticket
  laisso add <prompt> --pr <pr> --pipeline pr-review
                            review a teammate's PR; the findings land in the worktree
  laisso add <ref | prompt> --target <branch>
                            start the Ticket from that branch and open its PRs against it
  laisso add <ref | prompt> --after <ticket>[@merged|@done|@stage:<name>][@gates:<stage>]
                            gate its first Stage, or the one @gates: names, until that Ticket's PRs
                            merge, it reaches the Stage, or it is done
  laisso target <ticket> <branch>
                            change a Ticket's Target Branch before its first Stage starts
  laisso after <ticket> add <prereq>[@merged|@done|@stage:<name>][@gates:<stage>]
                            add a Prerequisite after Intake, or replace the unmet one on that Ticket;
                            refused for a Stage the Ticket has passed or started
  laisso after <ticket> remove <prereq>
                            remove a Prerequisite; removing the last unmet one lets the Stage start
  laisso status [ticket]     print the Ledger, or one Ticket's detail
  laisso check [ticket]      run a tick now and print what changed
  laisso pr link <pr> [ticket]    link a PR to a Ticket (URL, owner/repo#N, #N or N)
  laisso pr unlink <pr> [ticket]  unlink a PR; the Tick won't link it again
  laisso pr list [ticket]         list a Ticket's PRs; the Ticket defaults to $LAISSO_TICKET
  laisso route <name> [--note "..."]  in an Action: leave the Stage by that Route if it exits 0
  laisso route --clear            in an Action: drop the Route picked, so the Ticket walks forward
  laisso events [--ticket <t>] [--kind <k>] [--stage <s>] [--pr <pr>]
                            print each Event (a Ticket arrived at a Stage, a PR's checks failed, ...)
                            as one JSON line, live, until laisso stops; experimental
  laisso doctor              list the tools Laisso needs, whether each is found and logged in
  laisso skill install       copy the Laisso skills to where Claude Code and Codex look for skills
options:
  --port <n>       port for the server, or the server to talk to
  --plain          laisso: plain log lines instead of the board, as when piped
  --json           machine-readable output for client commands
  --all            include done and abandoned Tickets in status
  --yes            add: accept the suggestions without asking
  --repo <name>    add: the repo to intake into
  --pipeline <n>   add: the Pipeline to run
  --pr <pr>        add: link a PR as Referenced (repeatable); without --repo, its repo is the Ticket's
                   events: only this PR's Events (repeatable): URL, owner/repo#N, #N or N
  --target <b>     add: the Target Branch; the repo's default branch otherwise
  --after <t>      add: a Prerequisite (repeatable): <ticket>@merged (the default), <ticket>@done,
                   or <ticket>@stage:<name> (at that Stage or past it); it gates the first
                   Stage, or the one a trailing @gates:<stage> names and every later one
  --referenced     pr link: link for context only, not as the Ticket's own work
  --note <text>    route: why, for the Stage the Route goes to; else the run's last line of output
  --clear          route: drop the Route picked
  --ticket <t>     events: only this Ticket's (repeatable): id, short id or reference
  --kind <k>       events: only this kind (repeatable), such as arrived, or a family, such as pr.*
  --stage <s>      events: only at this Stage (repeatable)
  --dry-run        skill install: print what would be written, write nothing
  --profile <n>    setup: the Agent Profile to run it under; default_profile otherwise`;

export async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    strict: false,
    options: {
      port: { type: "string" },
      plain: { type: "boolean", default: false },
      json: { type: "boolean", default: false },
      all: { type: "boolean", default: false },
      yes: { type: "boolean", short: "y", default: false },
      repo: { type: "string" },
      pipeline: { type: "string" },
      pr: { type: "string", multiple: true },
      target: { type: "string" },
      after: { type: "string", multiple: true },
      referenced: { type: "boolean", default: false },
      note: { type: "string" },
      clear: { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
      profile: { type: "string" },
      ticket: { type: "string", multiple: true },
      kind: { type: "string", multiple: true },
      stage: { type: "string", multiple: true },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  const portFlag = values.port !== undefined ? Number(values.port) : undefined;
  if (portFlag !== undefined && !Number.isInteger(portFlag)) {
    console.error(`--port must be an integer, got ${String(values.port)}`);
    return 1;
  }
  const [command, ...rest] = positionals;
  switch (command) {
    case undefined:
      return serve({ portFlag, plain: Boolean(values.plain) });
    case "add":
      return add({
        portFlag,
        input: rest.join(" "),
        yes: Boolean(values.yes),
        json: Boolean(values.json),
        repo: typeof values.repo === "string" ? values.repo : undefined,
        pipeline: typeof values.pipeline === "string" ? values.pipeline : undefined,
        prs: Array.isArray(values.pr) ? values.pr.filter((p): p is string => typeof p === "string") : [],
        target: typeof values.target === "string" ? values.target : undefined,
        after: Array.isArray(values.after) ? values.after.filter((a): a is string => typeof a === "string") : [],
      });
    case "target":
      return target({ portFlag, ticket: rest[0], branch: rest[1], json: Boolean(values.json) });
    case "after":
      return after({ portFlag, ticket: rest[0], action: rest[1], prerequisite: rest[2], json: Boolean(values.json) });
    case "status":
      return status({ portFlag, json: Boolean(values.json), all: Boolean(values.all), ticket: rest[0] });
    case "check":
      return check({ portFlag, json: Boolean(values.json), ticket: rest[0] });
    case "pr": {
      // list takes only the Ticket; link and unlink take the PR first.
      const [action, ...args] = rest;
      const [pr, ticket] = action === "list" ? [undefined, args[0]] : args;
      return prCommand({ portFlag, action, pr, ticket, referenced: Boolean(values.referenced), json: Boolean(values.json) });
    }
    case "route":
      return route({ portFlag, name: rest[0], note: typeof values.note === "string" ? values.note : undefined, clear: Boolean(values.clear), json: Boolean(values.json) });
    case "events":
      return events({ portFlag, tickets: strings(values.ticket), kinds: strings(values.kind), stages: strings(values.stage), prs: strings(values.pr) });
    case "doctor":
      return doctor({ json: Boolean(values.json) });
    case "setup":
      return setup({ profile: typeof values.profile === "string" ? values.profile : undefined });
    case "skill":
      return skill({ action: rest[0], dryRun: Boolean(values["dry-run"]), json: Boolean(values.json) });
    default:
      console.error(`unknown command: ${command}\n${USAGE}`);
      return 1;
  }
}

/** A repeatable flag's values; parseArgs is not strict, so a bare flag may come through as true. */
function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}
