import type { Logger } from "../server/log.ts";
import type { TicketRow } from "../store/tickets.ts";
import type { PrLinkRow } from "../store/links.ts";
import type { Happened } from "../store/facts.ts";
import type { GitHubRepo } from "../prs/query.ts";
import type { PrFacts } from "./feedback.ts";
import { parsePrUrl, type PrRef } from "./github.ts";
import { branchKey, fingerprint, prChanges, type BranchAsk, type PrSummary, type SummaryAnswer } from "./summary.ts";
import { TICK_PATIENCE_MS } from "../server/ticket-work.ts";

/** How long a full read is reused while its fingerprint holds: past this the poll reads the PR again anyway, in case the summary missed something. */
export const FULL_READ_MAX_AGE_MS = 10 * 60_000;
/** GraphQL points left below which each read says so in the log. */
const LOW_RATE_LIMIT = 500;

export interface SnapshotDeps {
  /** The active Tickets. */
  tickets: () => TicketRow[];
  /** A Ticket's live PR links. */
  links: (ticket: string) => PrLinkRow[];
  /** The GitHub owner/name of a Ticket's repo, when Laisso knows it; a branch in a repo it does not know is found the slow way. */
  githubOf: (repo: string) => GitHubRepo | null;
  /** The batched read (PullRequests.summaries). */
  summaries: (prs: PrRef[], branches: BranchAsk[]) => Promise<SummaryAnswer>;
  log: Logger;
  /** Hears each change a PR went through, once for each active Ticket linking it (LASSO-279). */
  happened?: Happened;
  /** How long a tick waits on the read before going on without it; TICK_PATIENCE_MS unless a test says otherwise. */
  patienceMs?: number;
  now?: () => number;
}

/** Whether the Review loop still looks for a PR on the Ticket's branch: no open Owned PR is on it yet. */
export function branchLookedFor(ticket: TicketRow, linked: PrLinkRow[]): boolean {
  return !linked.some((l) => l.role === "owned" && (l.source === "branch" || l.head === ticket.branch) && l.state !== "MERGED" && l.state !== "CLOSED");
}

interface Seen {
  summary: PrSummary;
  fingerprint: string;
  round: number;
}

/**
 * The PR snapshot (LASSO-278): once a tick, every PR linked to an active Ticket, and the branch of each Ticket still
 * without an open Owned PR, read from GitHub in one batched query. The Review loop's poll asks it first: a PR whose
 * fingerprint held since its last full read is not read again, and a branch already looked up is not looked up
 * again. What it does not know this round (the read failed, ran past the tick's patience, or GitHub left a PR out)
 * the poll reads the slow way, as before. Each change between two rounds is told as a PR Fact (LASSO-279); a PR's
 * first round is its baseline, so starting Laisso tells nothing.
 */
export class PrSnapshot {
  private deps: SnapshotDeps;
  /** Rises at the start of each read; only what the latest read found counts as current. */
  private round = 0;
  private reading: Promise<void> | null = null;
  private prs = new Map<string, Seen>();
  private branches = new Map<string, { ref: PrRef | null; round: number }>();
  private full = new Map<string, { fingerprint: string; facts: PrFacts; at: number }>();
  /** PRs seen merged: done with, so no longer read. A restart reads each once more. */
  private merged = new Set<string>();
  /** The PRs the last read's answer left out, as logged. */
  private leftOut = "";

  constructor(deps: SnapshotDeps) {
    this.deps = deps;
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /**
   * The tick's read. Waits up to the tick's patience, then lets the read finish on its own; until it does, the poll
   * reads the slow way. A read still running from an earlier tick is not started again.
   */
  async refresh(): Promise<void> {
    if (this.reading) {
      this.deps.log.warn("snapshot.busy", {});
      return;
    }
    const read = this.read().finally(() => {
      this.reading = null;
    });
    this.reading = read;
    let timer: NodeJS.Timeout | undefined;
    const patience = new Promise<void>((resolve) => (timer = setTimeout(resolve, this.deps.patienceMs ?? TICK_PATIENCE_MS)));
    await Promise.race([read, patience]);
    clearTimeout(timer);
  }

  /** Resolves once a read under way is through; shutdown waits on it. */
  async settle(): Promise<void> {
    while (this.reading) await this.reading;
  }

  private async read(): Promise<void> {
    const round = ++this.round;
    const tickets = this.deps.tickets().filter((t) => t.state === "active");
    const watchers = new Map<string, Array<{ ticket: TicketRow; link: PrLinkRow }>>();
    const branches: Array<{ ticket: TicketRow; ask: BranchAsk }> = [];
    for (const ticket of tickets) {
      const linked = this.deps.links(ticket.id);
      for (const link of linked) {
        if (link.state === "MERGED" || this.merged.has(link.url) || !parsePrUrl(link.url)) continue;
        watchers.set(link.url, [...(watchers.get(link.url) ?? []), { ticket, link }]);
      }
      const repo = this.deps.githubOf(ticket.repo);
      if (repo && branchLookedFor(ticket, linked)) branches.push({ ticket, ask: { repo, branch: ticket.branch } });
    }
    if (!watchers.size && !branches.length) {
      this.forget(watchers, round);
      return;
    }
    const refs = [...watchers.keys()].map((url) => parsePrUrl(url)!);
    let answer: SummaryAnswer;
    try {
      answer = await this.deps.summaries(refs, branches.map((b) => b.ask));
    } catch (error) {
      this.deps.log.warn("snapshot.failed", { prs: refs.length, branches: branches.length, error: error instanceof Error ? error.message : String(error) });
      return;
    }
    // Every tick already logs a line; the read adds one only for what is worth a look.
    // A PR gh cannot see stays left out every tick, so it is logged when the set left out changes, not each time.
    const leftOut = refs.filter((r) => !answer.prs.has(r.url)).map((r) => r.url).join(" ");
    if (leftOut && leftOut !== this.leftOut) this.deps.log.warn("snapshot.left_out", { prs: leftOut });
    this.leftOut = leftOut;
    if (answer.remaining !== null && answer.remaining < LOW_RATE_LIMIT) this.deps.log.warn("snapshot.rate_limit_low", { remaining: answer.remaining, cost: answer.cost });
    for (const [url, summary] of answer.prs) {
      const was = this.prs.get(url);
      this.prs.set(url, { summary, fingerprint: fingerprint(summary), round });
      if (summary.state === "MERGED") this.merged.add(url);
      if (was) this.tell(was.summary, summary, watchers.get(url) ?? []);
    }
    for (const { ask } of branches) {
      const key = branchKey(ask);
      if (answer.branches.has(key)) this.branches.set(key, { ref: answer.branches.get(key)!, round });
    }
    this.forget(watchers, round);
  }

  /** What no Ticket links any more is forgotten, so a link made again starts from a fresh baseline. */
  private forget(watched: Map<string, unknown>, round: number): void {
    for (const url of this.prs.keys()) if (!watched.has(url)) this.prs.delete(url);
    for (const url of this.full.keys()) if (!watched.has(url)) this.full.delete(url);
    for (const [key, seen] of this.branches) if (seen.round !== round) this.branches.delete(key);
  }

  /** Tell each active Ticket linking the PR what changed on it. A Fact that cannot be told never stops the read. */
  private tell(before: PrSummary, after: PrSummary, watchers: Array<{ ticket: TicketRow; link: PrLinkRow }>): void {
    const happened = this.deps.happened;
    if (!happened) return;
    const changes = prChanges(before, after);
    for (const change of changes) {
      for (const { ticket, link } of watchers) {
        try {
          happened({ kind: "pr.changed", ticket, role: link.role, pr: after, change });
        } catch (error) {
          this.deps.log.warn("snapshot.tell_failed", { ticket: ticket.id, pr: after.url, error: error instanceof Error ? error.message : String(error) });
        }
      }
    }
  }

  /** The PR's summary when the latest read found it; null when that read failed, is still running, or left it out. */
  current(url: string): PrSummary | null {
    const seen = this.prs.get(url);
    return seen && seen.round === this.round && !this.reading ? seen.summary : null;
  }

  /**
   * The poll's full read of a PR: the last one again while the PR's fingerprint held since it and it is younger than
   * FULL_READ_MAX_AGE_MS, else `read`. Without a current summary, `read` every time, as before the snapshot.
   */
  async facts(url: string, read: () => Promise<PrFacts>): Promise<PrFacts> {
    const seen = this.current(url) ? this.prs.get(url)! : null;
    if (!seen) return read();
    const kept = this.full.get(url);
    if (kept && kept.fingerprint === seen.fingerprint && this.now() - kept.at < FULL_READ_MAX_AGE_MS) return structuredClone(kept.facts);
    const facts = await read();
    this.full.set(url, { fingerprint: seen.fingerprint, facts: structuredClone(facts), at: this.now() });
    return facts;
  }

  /** The PR on the Ticket's branch as the latest read found it (null: none), or undefined when that read did not look. */
  branch(ticket: TicketRow): PrRef | null | undefined {
    const repo = this.deps.githubOf(ticket.repo);
    if (!repo || this.reading) return undefined;
    const seen = this.branches.get(branchKey({ repo, branch: ticket.branch }));
    return seen && seen.round === this.round ? seen.ref : undefined;
  }
}
