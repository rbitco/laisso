import { createClient, type Client } from "./client.ts";
import { DISPLAY_LABEL, type Health, type TicketView, type TicketDetail, type SessionView, type VersionView } from "../api/views.ts";
import { ticketPhases, type PhaseSpan } from "../pipeline/phases.ts";

export interface StatusOptions {
  portFlag?: number;
  json: boolean;
  all: boolean;
  ticket?: string;
}

export async function status(opts: StatusOptions): Promise<number> {
  const client = createClient(opts.portFlag);
  try {
    // Text output leads with which Laisso answered, so an installed Laisso and a dev clone's are never confused, then any version notice.
    let which = "";
    if (!opts.json) {
      const notice = await versionNotice(client);
      which = renderWhich(await client.get<Health>("/api/health")) + "\n" + (notice ? notice + "\n" : "") + "\n";
    }
    if (opts.ticket) {
      const detail = await client.get<TicketDetail>(`/api/tickets/${encodeURIComponent(opts.ticket)}`);
      console.log(opts.json ? JSON.stringify(detail, null, 2) : which + renderDetail(detail));
      return 0;
    }
    const tickets = await client.get<TicketView[]>(`/api/tickets${opts.all ? "?all=1" : ""}`);
    if (opts.json) console.log(JSON.stringify({ tickets }, null, 2));
    else console.log(which + (tickets.length ? renderLedger(tickets) : "no active Tickets"));
    return 0;
  } catch (error) {
    if (error instanceof Error) {
      console.error(error.message);
      return 1;
    }
    throw error;
  }
}

/** The version notice line, if Laisso has one; a Laisso too old to have /api/version has nothing to say. */
async function versionNotice(client: Client): Promise<string | null> {
  try {
    return (await client.get<VersionView>("/api/version")).text;
  } catch {
    return null;
  }
}

function renderWhich(h: Health): string {
  return `laisso ${h.version}  home ${h.home}`;
}

/** `laisso status`: one row per Ticket, its Stage read "<Phase> › <Stage>" when its Version has Phases. */
export function renderLedger(tickets: TicketView[]): string {
  const rows = tickets.map((t) => [t.display.label, t.label, t.repo, t.stage.phase ? `${t.stage.phase} › ${t.stage.label}` : t.stage.label, t.title, t.display.why]);
  const widths = rows[0]!.map((_, i) => Math.max(...rows.map((r) => r[i]!.length)));
  return rows.map((r) => r.map((cell, i) => cell.padEnd(widths[i]!)).join("  ").trimEnd()).join("\n");
}

/** `laisso status <ticket>`: what the Ticket is, where it is, its Stages (under Phase headings when it has Phases), and its Sessions. */
export function renderDetail(t: TicketDetail): string {
  const layout = ticketPhases(t);
  const here = layout && layout.current >= 0 ? layout.phases[layout.current]! : null;
  const place = here ? `${here.name}, ${t.stage.index - here.first + 1} of ${here.count} · ${t.stage.index + 1} of ${t.stage.total}` : `${t.stage.index + 1} of ${t.stage.total}`;
  const stageLine = (s: TicketDetail["stages"][number], i: number, indent: string) => `${indent}${i === t.stage.index ? ">" : " "} ${s.label}${s.human ? " (human)" : ""}${s.skippedAt ? " (skipped)" : ""}`;
  const stages = layout
    ? phaseHeadings(layout.phases).flatMap(([heading, p]) => [`  ${heading}`, ...t.stages.slice(p.first, p.last + 1).map((s, k) => stageLine(s, p.first + k, "    "))])
    : t.stages.map((s, i) => stageLine(s, i, "  "));
  const lines = [
    `${t.reference ?? t.id}  ${t.title}`,
    `state:     ${t.display.label} (${t.display.why})`,
    ...(t.triggers.length ? [`levers:    ${t.triggers.map((x) => x.label).join(" · ")}`] : []),
    `repo:      ${t.repo}`,
    `branch:    ${t.branch}`,
    ...(t.targetBranch ? [`target:    ${t.targetBranch}`] : []),
    `worktree:  ${t.worktree}`,
    `pipeline:  ${t.pipeline}${t.pipelineVersion === null ? "" : " v" + t.pipelineVersion}`,
    `stage:     ${t.stage.label} (${place})`,
    ...prerequisiteBlock(t),
    ...prBlock(t),
    `budget:    ${budgetLine(t)}`,
    `url:       ${t.url}`,
    "",
    "stages:",
    ...stages,
  ];
  if (t.flag) lines.splice(2, 0, `flag:      ${t.flag.reason}${t.flag.detail ? `: ${t.flag.detail}` : ""}`);
  if (t.mirrorPending) lines.splice(2, 0, "tracker:   labels not written yet; retried each tick");
  if (t.session) {
    if (t.session.finalMessage) lines.push(`last:      ${t.session.finalMessage.split("\n")[0]}`);
    if (t.session.stdoutPath) lines.push(`stdout:    ${t.session.stdoutPath}`);
    if (t.session.transcriptPath) lines.push(`transcript: ${t.session.transcriptPath}`);
  }
  if (t.sessions.length) lines.push("", "sessions:", ...t.sessions.map((s) => `  ${sessionLine(s)}`));
  return lines.join("\n");
}

/** Each Phase's heading, "<Phase>  <state> d/n", the names padded to line up; the current Phase's state is the Ticket's live one. */
function phaseHeadings(phases: PhaseSpan[]): Array<[string, PhaseSpan]> {
  const width = Math.max(...phases.map((p) => p.name.length));
  const word = (p: PhaseSpan) => (p.state ? DISPLAY_LABEL[p.state].toLowerCase() : p.status === "ahead" ? "not yet" : p.status);
  return phases.map((p) => [`${p.name.padEnd(width)}  ${word(p)} ${p.done}/${p.count}`, p]);
}

/** The Ticket's Prerequisites, one line each with its threshold, whether it is met, and the Stage it gates; nothing when it has none. */
export function prerequisiteBlock(t: TicketDetail): string[] {
  if (!t.prerequisites?.length) return [];
  const met = (p: TicketDetail["prerequisites"][number]) => (p.metAt ? `met ${p.metAt}` : p.state === "abandoned" ? "waiting; Abandoned" : "waiting");
  return ["after:", ...t.prerequisites.map((p) => `  ${p.label}  ${p.thresholdLabel.padEnd(6)}  ${met(p)}${p.gates ? `  gates ${p.gates}` : ""}`)];
}

/** The Ticket's PRs, one line each with its role and URL, Owned first; one line saying none when it has none. */
function prBlock(t: TicketView): string[] {
  if (!t.prs.length) return ["prs:       none"];
  const ordered = [...t.prs.filter((p) => p.role === "owned"), ...t.prs.filter((p) => p.role === "referenced")];
  return ["prs:", ...ordered.map((p) => `  ${p.role.padEnd(10)}  ${p.url}`)];
}

/** The four gauges in words; a starred one is set on the Ticket itself. */
function budgetLine(t: TicketView): string {
  const b = t.budget;
  const star = (source: string) => (source === "ticket" ? "*" : "");
  return [
    `rounds ${b.rounds.used}/${b.rounds.limit}${star(b.rounds.source)}`,
    `attempts ${b.attempts.used}/${b.attempts.limit}${star(b.attempts.source)}`,
    `wall ${duration(b.wallTime.used)}/${b.wallTime.limitText}${star(b.wallTime.source)}`,
    `spend $${b.spend.used.toFixed(2)}/$${b.spend.limit}${star(b.spend.source)}`,
  ].join(" · ");
}

/** One line per Session: Stage and attempt, how it ended, how long, what it cost. */
function sessionLine(s: SessionView): string {
  const ended = s.running ? "running" : `${s.outcome ?? "?"}${s.endedReason ? ` (${s.endedReason})` : ""}`;
  const cost = s.costUsd === null ? "" : `  $${s.costUsd.toFixed(2)}`;
  return `${s.stage} #${s.ordinal}  ${s.mode}  ${ended}  ${duration(s.durationMs)}${cost}  ${s.startedAt}`;
}

function duration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m${s % 60}s` : `${Math.floor(m / 60)}h${m % 60}m`;
}
