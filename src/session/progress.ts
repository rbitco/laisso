import type { LaissoHome } from "../server/home.ts";
import type { Logger } from "../server/log.ts";
import { ticketLabel, type Tickets, type TicketRow } from "../store/tickets.ts";
import type { PipelineVersions } from "../store/versions.ts";
import type { Sessions, EndedReason } from "../store/sessions.ts";
import { checkOf, type Visits } from "../store/visits.ts";
import { roundDue, type PrLinks } from "../store/links.ts";
import type { Notifier } from "../notify/notifier.ts";
import { type ActionStage, type Pipeline, type RunnerStage, type Stage } from "../pipeline/load.ts";
import type { Mirror } from "../tracker/mirror.ts";
import { checkArtifact, type ActionProbe, type PrProbe } from "../artifact/check.ts";
import type { Teardown } from "./teardown.ts";
import { decide, heldRoute, startLabel, type Exit, type RoutePick, type TakeRoute } from "../route/route.ts";
import { holdDropped, type Upgrades } from "../store/upgrades.ts";
import type { CheckRun } from "../artifact/action-check.ts";
import type { Budgets } from "../budget/budgets.ts";
import type { PrerequisiteRow, Prerequisites, PrerequisiteWithTicket } from "../store/prerequisites.ts";
import { gateable, gateRefusal, gatingAt, isMet, reachedOf, waitsOn } from "../intake/prerequisites.ts";
import type { FoundPrerequisite } from "../intake/intake.ts";
import { refreshBranch, type Refresh } from "../gate/refresh.ts";

/** What Send to Stage asks for: the target Stage, the human's instructions, and a declared Route to reuse, if any. */
export interface SendRequest {
  stage: string;
  note: string | null;
  route: string | null;
}

/** A Mark done menu entry other than "Done, walk forward": "Done via <route> -> <target>", with an optional note. */
export interface MarkDoneChoice {
  route: string;
  note: string | null;
}

/** A Trigger that cannot pull right now, with the reason for the human. */
export class TriggerError extends Error {}

/** Mark done met a missing artifact and the human has not overridden it. */
export class ArtifactWarning extends Error {
  artifact: string;
  detail: string;
  constructor(artifact: string, detail: string) {
    super(`${artifact}: ${detail}`);
    this.artifact = artifact;
    this.detail = detail;
  }
}

export interface Current {
  pipeline: Pipeline;
  stage: Stage;
  index: number;
}

export interface ProgressDeps {
  home: LaissoHome;
  tickets: Tickets;
  versions: PipelineVersions;
  sessions: Sessions;
  /** Each arrival at a Stage, where a Skip is kept. */
  visits: Visits;
  /** The Ticket's PR links, where a Round due to start is kept. */
  links: PrLinks;
  /** Each Route's count and limit, for the Route Budget. */
  budgets: Budgets;
  /** Each Version upgrade, where a dropped Route pick is kept. */
  upgrades: Upgrades;
  /** Each Ticket's Prerequisites: while an unmet one gates its Stage the Ticket is Gated and nothing starts. */
  prerequisites: Prerequisites;
  log: Logger;
  notifier: Notifier;
  mirror: Mirror;
  /** The Ticket's PR for the pr-* artifacts; wired once the Review loop exists. */
  prProbe: (ticket: TicketRow) => PrProbe;
  /** Runs a check Action artifact for the Ticket at a Stage (ADR 0014). */
  actionProbe: (ticket: TicketRow, stage: string) => ActionProbe;
  /** The check run under way with this id (its LAISSO_SESSION), or null: where a check's `laisso route` pick goes. */
  checkRun: (id: string) => CheckRun | null;
  teardown: Teardown;
  /** Moves an untouched branch to its base's tip as the gate opens, or a waiver opens it; git unless a test says otherwise. */
  refresh?: Refresh;
  /** Whether a wait Stage's check is running in the Ticket's worktree now: its Stage has started. */
  checkRunning?: (ticket: string) => boolean;
}

/**
 * How a Ticket moves along its Pipeline (ADR 0001): a Stage finishes and the
 * next becomes current, or a Route's target does, holds for a Start trigger
 * when the finished Stage (or the Route) said `advance: false`, or the Ticket
 * is done after the last. Flags freeze
 * it until an exit clears them. Every Attention event notifies once, here.
 */
export class Progress {
  private deps: ProgressDeps;
  /** The branch refreshes under way, by Ticket id. */
  private refreshes = new Map<string, Promise<void>>();

  constructor(deps: ProgressDeps) {
    this.deps = deps;
  }

  current(ticket: TicketRow): Current | { problem: string } {
    let pipeline: Pipeline;
    try {
      pipeline = this.deps.versions.forTicket(ticket, this.deps.home.pipelinesDir);
    } catch (error) {
      return { problem: error instanceof Error ? error.message : String(error) };
    }
    const index = pipeline.stages.findIndex((s) => s.name === ticket.stage);
    if (index < 0) return { problem: `Pipeline ${ticket.pipeline} no longer has a Stage named ${ticket.stage}` };
    return { pipeline, stage: pipeline.stages[index]!, index };
  }

  /**
   * The headless Stage the tick should start for this Ticket, null when there is nothing to start, or the problem.
   * A repeating Stage runs only as a Round: one due from the poller, or the latest one again after a retryable end.
   */
  runnable(ticket: TicketRow): { pipeline: Pipeline; stage: RunnerStage } | { problem: string } | null {
    if (!this.idle(ticket)) return null;
    const current = this.current(ticket);
    if ("problem" in current) return current;
    if (current.stage.kind !== "runner" || current.stage.human) return null;
    if (current.stage.repeat && !roundDue(this.deps.links.links(ticket.id)) && !this.roundToRerun(ticket, current.stage)) return null;
    return { pipeline: current.pipeline, stage: current.stage };
  }

  /** This Visit's latest Round ended interrupted (shutdown included) or exhausted on its own: the Round is run again (spec: Budget). */
  private roundToRerun(ticket: TicketRow, stage: RunnerStage): boolean {
    const last = this.deps.sessions.latestRound(ticket.id, stage.name, this.deps.visits.current(ticket.id)?.id ?? null);
    return last !== null && last.ended_by === "outcome" && (last.outcome === "interrupted" || last.outcome === "exhausted");
  }

  /** The action Stage the tick should perform for this Ticket now, or null. */
  dueAction(ticket: TicketRow): ActionStage | null {
    if (!this.idle(ticket)) return null;
    const current = this.current(ticket);
    if ("problem" in current || current.stage.kind !== "action") return null;
    return current.stage;
  }

  /** Nothing stops the tick from acting on this Ticket: active, not Flagged, not holding, not Gated, no Session running. */
  private idle(ticket: TicketRow): boolean {
    return ticket.state === "active" && !ticket.flagged_at && !ticket.holding_since && !this.gated(ticket) && this.deps.sessions.running(ticket.id).length === 0;
  }

  /**
   * Whether the Ticket is Gated: at a Stage an unmet Prerequisite gates, or past it (CONTEXT.md: Gated). Holding for
   * Start it is not, yet: Start releases it into its gate.
   */
  gated(ticket: TicketRow): boolean {
    return gateable(ticket) && this.gating(ticket).length > 0;
  }

  /** The Ticket's unmet Prerequisites that gate the Stage it is at; one that gates a later Stage is left out. */
  private gating(ticket: TicketRow): PrerequisiteWithTicket[] {
    const unmet = this.deps.prerequisites.withTickets(ticket.id).filter((row) => row.met_at === null);
    if (!unmet.length) return [];
    const current = this.current(ticket);
    return gatingAt(unmet, "problem" in current ? null : current.pipeline.stages.map((s) => s.name), ticket.stage);
  }

  /** The ids of the Tickets whose unmet Prerequisites gate the Stage a Ticket is at. */
  gatingIds(ticket: TicketRow): string[] {
    return this.gating(ticket).map((row) => row.prerequisite);
  }

  /** Whether a Prerequisite's threshold is reached now, from what Laisso last recorded; a Pipeline that cannot be read reaches no Stage. */
  prerequisiteMet(row: PrerequisiteRow): boolean {
    const of = this.deps.tickets.get(row.prerequisite);
    if (!of) return false;
    const pipeline = row.threshold === "stage" ? this.pipelineOf(of) : null;
    return isMet(of, row.threshold, this.deps.links.links(of.id), row.stage, pipeline ? reachedOf(of, pipeline, this.deps.visits.forTicket(of.id)) : undefined);
  }

  /** The Pipeline a Ticket runs, or null when it cannot be read. */
  private pipelineOf(ticket: TicketRow): Pipeline | null {
    try {
      return this.deps.versions.forTicket(ticket, this.deps.home.pipelinesDir);
    } catch {
      return null;
    }
  }

  /**
   * Stamp Prerequisites found met. When that leaves nothing gating a Gated Ticket, the gate opens: its untouched
   * branch is brought up to its base first, so no Session starts on the stale base while git runs, then the Stage is
   * entered. Returns the Stage opened (null when its Pipeline cannot be read), or null when no gate opened. The Tick
   * and an upgrade of the other Ticket may both call this at once: the first to stamp opens the gate, the other finds
   * it open and returns null. A Flagged Ticket's branch is refreshed too, but its Stage waits for the Flag to clear.
   */
  async meet(ticketId: string, met: PrerequisiteRow[], now: () => string = () => new Date().toISOString()): Promise<{ stage: Stage | null } | null> {
    const ids = new Set(met.map((row) => row.prerequisite));
    const ticket = this.deps.tickets.get(ticketId)!;
    if (this.gated(ticket) && this.gating(ticket).every((row) => ids.has(row.prerequisite))) await this.refreshed(ticket);
    // Re-read: the refresh awaited, and the Ticket may have been Abandoned, Flagged, upgraded or opened meanwhile.
    const fresh = this.deps.tickets.get(ticketId)!;
    const shut = this.gated(fresh);
    for (const row of met) {
      if (this.deps.prerequisites.meet(ticketId, row.prerequisite, now())) this.deps.log.info("gate.met", { ticket: ticketId, prerequisite: row.prerequisite, threshold: row.threshold });
    }
    if (!shut || fresh.flagged_at || this.gated(fresh)) return null;
    const current = this.current(fresh);
    if ("problem" in current) return { stage: null };
    this.deps.log.info("gate.opened", { ticket: ticketId, stage: current.stage.name });
    // A wait Stage's time limit counts from here, not from when the Ticket arrived at the shut gate.
    this.entered(this.deps.tickets.update(ticketId, { unflagged_at: now() }), current.stage);
    return { stage: current.stage };
  }

  /**
   * Meet the unmet `stage` Prerequisites on this Ticket that it has already reached, as the next Tick would, opening
   * the gates that leaves open. An upgrade calls this first, while the Ticket's Version still has the Stage order they
   * count by. Repeats until none is left, since the Ticket may reach another Stage during a refresh: on return, and
   * until the caller next awaits, every one still unmet is not reached.
   */
  async meetReached(prerequisite: string): Promise<void> {
    for (;;) {
      const reached = this.deps.prerequisites.waitingOnStage(prerequisite).filter((row) => this.prerequisiteMet(row));
      if (!reached.length) return;
      await Promise.all(reached.map((row) => this.meet(row.ticket, [row])));
    }
  }

  /** Bring the Ticket's untouched branch up to its base. Callers that overlap share one refresh, so none goes on while git still runs. */
  private refreshed(ticket: TicketRow): Promise<void> {
    const under = this.refreshes.get(ticket.id);
    if (under) return under;
    const refresh = refreshBranch(ticket, this.deps.log, this.deps.refresh).finally(() => this.refreshes.delete(ticket.id));
    this.refreshes.set(ticket.id, refresh);
    return refresh;
  }

  /** What a Gated Ticket waits on at its Stage: `LASSO-12 (merged), 4F3K9QZ2 (done)`, with any that was Abandoned named. */
  waitsOn(ticket: TicketRow): string {
    return waitsOn(this.gating(ticket));
  }

  /** Refuse every Trigger but Abandon while the Ticket is Gated. */
  private notGated(ticket: TicketRow): void {
    if (this.gated(ticket)) throw new TriggerError(`Ticket ${ticketLabel(ticket)} is Gated: waits on ${this.waitsOn(ticket)}`);
  }

  /** A Ticket just admitted: its first Stage is current, and the tracker learns of it in the background. */
  async admitted(ticket: TicketRow): Promise<void> {
    const current = this.current(ticket);
    if (!("problem" in current)) this.entered(ticket, current.stage);
    this.deps.mirror.pushSoon(ticket.id);
  }

  /** The current Stage of an active, unflagged, ungated Ticket, or the TriggerError that says why a Trigger cannot pull. */
  currentForTrigger(ticket: TicketRow): Current {
    if (ticket.state !== "active") throw new TriggerError(`Ticket ${ticket.reference ?? ticket.id} is ${ticket.state}`);
    if (ticket.flagged_at) throw new TriggerError(`Ticket ${ticket.reference ?? ticket.id} is Flagged; clear the Flag first`);
    this.notGated(ticket);
    const current = this.current(ticket);
    if ("problem" in current) throw new TriggerError(current.problem);
    return current;
  }

  /**
   * The Stage a human-only Trigger (Open terminal, Mark done) acts on: a human Stage, or a headless one a
   * human has taken over in a terminal, which is worked as a human Stage until it finishes.
   */
  humanStage(ticket: TicketRow): { pipeline: Pipeline; stage: RunnerStage } {
    const current = this.currentForTrigger(ticket);
    if (ticket.holding_since) throw new TriggerError(`Ticket ${ticket.reference ?? ticket.id} is holding; ${this.startLabel(ticket, current)} first`);
    if (current.stage.kind !== "runner" || !(current.stage.human || this.takenOver(ticket, current.stage.name))) throw new TriggerError(`${current.stage.name} is not a human Stage`);
    return { pipeline: current.pipeline, stage: current.stage };
  }

  /** A terminal Session holds the Stage: a human took a headless Stage over (Take over in terminal). */
  takenOver(ticket: TicketRow, stage: string): boolean {
    return this.deps.sessions.running(ticket.id).some((s) => s.mode === "terminal" && s.stage === stage);
  }

  /** The Stage a Flag exit acts on: where an active, Flagged Ticket stopped. */
  flaggedStage(ticket: TicketRow): Current {
    if (ticket.state !== "active") throw new TriggerError(`Ticket ${ticket.reference ?? ticket.id} is ${ticket.state}`);
    // Flagged while Gated, only Retry and Abandon act (LASSO-265), unless an Abandoned Prerequisite is there to
    // waive: then every Flag exit waives it first (LASSO-267).
    if (!ticket.flagged_at || !this.abandonedPrerequisites(ticket).length) this.notGated(ticket);
    if (!ticket.flagged_at) throw new TriggerError(`Ticket ${ticket.reference ?? ticket.id} is not Flagged`);
    const current = this.current(ticket);
    if ("problem" in current) throw new TriggerError(current.problem);
    return current;
  }

  /** Mark done acts on the human Stage under way, or on whatever Stage a Flagged Ticket stopped at. */
  private exitStage(ticket: TicketRow): { pipeline: Pipeline; stage: Stage } {
    return ticket.flagged_at ? this.flaggedStage(ticket) : this.humanStage(ticket);
  }

  /**
   * An exit clears the Flag; the Ticket may move again. Synchronous, so the
   * exit can start what comes next before anything else sees the Ticket
   * unflagged and idle; the tracker is told afterwards with `pushMirror`.
   */
  unflag(ticketId: string, exit: string): TicketRow {
    const ticket = this.deps.tickets.get(ticketId)!;
    if (!ticket.flagged_at) throw new TriggerError(`Ticket ${ticket.reference ?? ticket.id} is no longer Flagged`);
    const cleared = this.deps.tickets.update(ticketId, unflagPatch(ticket, new Date().toISOString()));
    this.deps.log.info("ticket.unflagged", { ticket: ticketId, exit, reason: ticket.flag_reason });
    return cleared;
  }

  /**
   * An exit whose waiver left another Prerequisite unmet only clears the Flag: the Ticket is Gated again, nothing
   * started. The Flag cleared may have hidden a Prerequisite whose Stage is gone; that one is Flagged now, or no one
   * would learn of it. Not after a `prerequisite.stage_missing` Flag: its human chose to keep waiting. Nor while the
   * Ticket holds: it is not Gated until Start, and is Flagged then.
   */
  stillGated(ticketId: string, exit: string): TicketRow {
    const reason = this.deps.tickets.get(ticketId)!.flag_reason;
    const cleared = this.unflag(ticketId, exit);
    if (cleared.holding_since) {
      this.deps.mirror.pushSoon(ticketId);
      return cleared;
    }
    const missing = reason === STAGE_MISSING_REASON ? [] : this.missingStages(cleared);
    if (missing.length) {
      this.raise(ticketId, STAGE_MISSING_REASON, missing.join("; "));
      return this.deps.tickets.get(ticketId)!;
    }
    this.deps.log.info("ticket.gated", { ticket: ticketId, exit, waits_on: this.waitsOn(cleared) });
    this.deps.mirror.pushSoon(ticketId);
    return cleared;
  }

  async pushMirror(ticketId: string): Promise<void> {
    this.deps.mirror.pushSoon(ticketId);
  }

  /**
   * A Stage just became current, however the Ticket got there (Intake, walk, Route, send, Start, upgrade, or its gate
   * opening): a human Stage is an Attention event. Arrived by a Route, the notification names the Route and the Stage
   * it came from (LASSO-198), so the human knows why. A Ticket Gated here needs no one yet: the Gate calls this again
   * when it opens. It may be Flagged here instead, so re-read the Ticket after.
   */
  entered(ticket: TicketRow, stage: Stage): void {
    if (this.gated(ticket)) return this.arrivedGated(ticket, stage);
    if (stage.kind !== "runner" || !stage.human) return;
    const visit = this.deps.visits.current(ticket.id);
    const from = visit?.arrived_by === "route" && visit.route && visit.from_visit !== null ? this.deps.visits.forTicket(ticket.id).find((v) => v.id === visit.from_visit) : undefined;
    this.deps.notifier.post("human", ticket, from ? `${stage.name} needs you: Route ${visit!.route} from ${from.stage}` : `${stage.name} needs you`);
  }

  /**
   * The Ticket reached a Stage an unmet Prerequisite gates. One that can no longer be met as written Flags the Ticket
   * now, not while earlier Stages still had work to do (LASSO-266): its Ticket was Abandoned, or was upgraded to a
   * Version without the Stage waited for. With both, the Abandoned one is Flagged first, and the missing Stage once
   * that is waived (`stillGated`).
   */
  private arrivedGated(ticket: TicketRow, stage: Stage): void {
    // Already Flagged: the Flag stands, and is not raised twice.
    if (ticket.flagged_at) return;
    this.flagUnmeetable(ticket, this.gatingIds(ticket));
    if (this.deps.tickets.get(ticket.id)!.flagged_at) return;
    this.deps.log.info("ticket.gated", { ticket: ticket.id, stage: stage.name, waits_on: this.waitsOn(ticket) });
  }

  /**
   * Flag a Gated Ticket for those of its Prerequisites on `prerequisites` that gate it now and can no longer be met as
   * written. The caller names only the ones that just became so, or just began to gate it, so a Flag a human cleared
   * is not raised again. A Ticket already Flagged is not notified again: a Flag for the same reason has its detail
   * grow to name every one, and any other Flag raises this one when it is cleared (`stillGated`).
   */
  flagUnmeetable(ticket: TicketRow, prerequisites: string[]): void {
    if (!gateable(ticket)) return;
    const abandoned = this.abandonedPrerequisites(ticket).filter((of) => prerequisites.includes(of.id));
    const missing = this.missingStages(ticket, prerequisites);
    if (!ticket.flagged_at) {
      for (const of of abandoned) this.deps.log.info("prerequisite.abandoned", { ticket: ticket.id, prerequisite: of.id });
      if (abandoned.length) this.raise(ticket.id, ABANDONED_REASON, abandonedDetail(abandoned));
      else if (missing.length) this.raise(ticket.id, STAGE_MISSING_REASON, missing.join("; "));
      return;
    }
    const detail =
      ticket.flag_reason === ABANDONED_REASON && abandoned.length
        ? abandonedDetail(this.abandonedPrerequisites(ticket))
        : ticket.flag_reason === STAGE_MISSING_REASON && missing.length
          ? this.missingStages(ticket).join("; ")
          : null;
    if (detail === null) return;
    this.deps.tickets.update(ticket.id, { flag_detail: detail });
    this.deps.mirror.pushSoon(ticket.id);
  }

  /**
   * A line for each Prerequisite gating the Ticket now (of those on `only`, when given) that waits for a Stage its
   * Ticket's Version lacks. One already met, though not stamped yet, is left to the next Tick.
   */
  private missingStages(ticket: TicketRow, only: string[] | null = null): string[] {
    return this.gating(ticket).flatMap((row) => {
      if (only && !only.includes(row.prerequisite)) return [];
      if (!row.of || row.stage === null || this.prerequisiteMet(row)) return [];
      const pipeline = this.pipelineOf(row.of);
      return pipeline && !pipeline.stages.some((s) => s.name === row.stage) ? [stageMissingDetail(row.of, row.stage)] : [];
    });
  }

  /**
   * The current Stage finished: move on, hold for Start, or finish the Ticket. The mirror push is
   * not awaited: tracker CLI calls take a second or more, and a Trigger should answer as soon as
   * the row has moved. A failed push shows as mirror-pending and the tick retries it. `release` walks on without
   * the finished Stage's hold: a human already decided at it, as by Skip from a hold before a Route.
   */
  async finished(ticket: TicketRow, release = false): Promise<void> {
    const current = this.current(ticket);
    if ("problem" in current) return this.flag(ticket.id, "pipeline.missing", current.problem);
    const next = current.pipeline.stages[current.index + 1];
    const now = new Date().toISOString();
    if (!next) {
      // The row goes done before the worktree goes, so no tick can start a Session in a directory
      // being removed; a crash in between leaves a done Ticket the retention sweep tidies (ADR 0007).
      const done = this.deps.tickets.update(ticket.id, { state: "done", ended_at: now, holding_since: null, runnable_since: null, ...unflagPatch(ticket, now) });
      this.deps.log.info("ticket.done", { ticket: ticket.id });
      await this.deps.teardown.done(done);
      this.deps.mirror.pushSoon(done.id);
      return;
    }
    const holds = !release && current.stage.kind !== "action" && !current.stage.advance;
    const updated = this.deps.tickets.arrive(ticket.id, { stage: next.name, arrived_by: "walk" }, { holding_since: holds ? now : null, ...unflagPatch(ticket, now) }, now);
    this.deps.log.info("ticket.advanced", { ticket: ticket.id, stage: next.name, holding: holds });
    if (holds) this.deps.notifier.post("gate", updated, `${current.stage.name} finished; Start ${next.name} when ready`);
    else this.entered(updated, next);
    this.deps.mirror.pushSoon(updated.id);
  }

  /**
   * The current Stage finished along the exit the Route decision chose: walk forward as `finished` does, or take
   * the Route. Taking one leaves the Visit for a new one at the target, carrying the Route's text and note; Stages a
   * forward Route passes over get no Visit and keep their last one's state. The Ticket walks on from the target.
   * A spent Route Flags `budget.routes` instead, keeping the pick pending on the Visit for Extend. A Route that
   * holds (`advance: false` on the source Stage or the Route) keeps the Ticket at the source, the pick waiting on
   * its Visit, until Start takes it; no Visit opens at the target until then, so the Route counts only on Start.
   */
  async leave(ticket: TicketRow, exit: Exclude<Exit, { kind: "failed" }>): Promise<void> {
    if (exit.kind === "walk") return this.finished(ticket);
    if (exit.kind === "conflict") return this.flag(ticket.id, "route.conflict", `${pickLine(exit.pick)}; ${pickLine(exit.check)}`);
    const current = this.current(ticket);
    if ("problem" in current) return this.flag(ticket.id, "pipeline.missing", current.problem);
    if (exit.kind === "flag") {
      // The spent Route stays the Visit's pick, with the note it would carry, for Extend to take.
      const { pending } = exit;
      this.deps.visits.pick(ticket.id, pending.route, pending.note, pending.chosenBy);
      return this.flag(ticket.id, exit.reason, exit.detail);
    }
    const target = current.pipeline.stages.find((s) => s.name === exit.to);
    if (!target) return this.flag(ticket.id, "pipeline.missing", `Pipeline ${ticket.pipeline} has no Stage named ${exit.to} for Route ${exit.route}`);
    if (exit.holds) {
      const now = new Date().toISOString();
      this.deps.visits.pick(ticket.id, exit.route, exit.note, exit.chosenBy);
      const held = this.deps.tickets.update(ticket.id, { holding_since: now, runnable_since: null, ...unflagPatch(ticket, now) }, now);
      this.deps.log.info("ticket.holding", { ticket: ticket.id, stage: current.stage.name, route: exit.route, to: target.name, chosen_by: exit.chosenBy });
      this.deps.notifier.post("gate", held, `${current.stage.name} finished; Start ${target.name} via ${exit.route} when ready`);
      this.deps.mirror.pushSoon(held.id);
      return;
    }
    this.take(ticket, current.stage, target, exit);
  }

  /** Take a Route: the Visit at the source is left for a new one at the target, carrying the Route's text and note. */
  private take(ticket: TicketRow, source: Stage, target: Stage, exit: TakeRoute): TicketRow {
    const now = new Date().toISOString();
    const arrival = { stage: target.name, arrived_by: "route" as const, route: exit.route, chosen_by: exit.chosenBy, text: exit.text, note: exit.note, replaces: exit.replaces };
    const updated = this.deps.tickets.arrive(ticket.id, arrival, { holding_since: null, ...unflagPatch(ticket, now) }, now);
    this.deps.log.info("ticket.routed", { ticket: ticket.id, from: source.name, route: exit.route, stage: target.name, chosen_by: exit.chosenBy });
    this.entered(updated, target);
    this.deps.mirror.pushSoon(updated.id);
    return this.deps.tickets.get(updated.id)!;
  }

  /**
   * A Stage finished as one that advances (a headless Session met its Artifact, or a repeating Stage's check was
   * met): leave by the Route decision over the Visit's picks, the agent's and the latest check's when it was met.
   */
  async advance(ticket: TicketRow): Promise<void> {
    const current = this.current(ticket);
    if ("problem" in current) return this.flag(ticket.id, "pipeline.missing", current.problem);
    const visit = this.deps.visits.current(ticket.id);
    const by = current.stage.kind === "action" ? "action" : "agent";
    // A check's pick lives on its check result; one kept as the Visit's pick is a spent Route left pending, not the run's.
    const own = visit?.picked_route && visit.picked_by !== "check" ? visit : null;
    const pick: RoutePick | null = own ? { route: own.picked_route!, note: own.picked_note, by } : null;
    const result = checkOf(visit);
    const check: RoutePick | null = result?.result === "met" && result.route ? { route: result.route, note: result.note?.trim() || result.line, by: "check", run: visit!.check_run } : null;
    const exit = decide({ stage: current.stage, pick, check, end: { succeeded: true, lastLine: null }, counts: this.deps.budgets.routes(ticket, current.stage) });
    if (exit.kind === "failed") return this.finished(ticket);
    return this.leave(ticket, exit);
  }

  /**
   * `laisso route`: a running Session or check run picks the Route its Stage is to leave by, over any it picked
   * before, or with null drops its pick. The Route decision takes it when the run ends. An action Stage's Action, a
   * check Action, and the agent of a Runner Stage that says `agentRoutes: true` (LASSO-193), headless or in a
   * terminal, may pick, and only a Route its Stage declares; a spent Route is accepted here and Flags when taken. A
   * check run's pick is held with the run and kept on the Visit's check result only when the run is met (LASSO-192).
   */
  pick(sessionId: string, route: string | null, note: string | null): { ticket: string; stage: Stage; route: string | null; note: string | null } {
    const run = this.deps.checkRun(sessionId);
    if (run) return this.checkPick(run, route, note);
    const session = this.deps.sessions.get(sessionId);
    if (!session) throw new TriggerError(`no running Session or check run ${sessionId}; a Route is picked while it runs`);
    if (session.ended_at) throw new TriggerError(`Session ${sessionId} has ended; a Route is picked while it runs`);
    const ticket = this.deps.tickets.get(session.ticket)!;
    const current = this.currentForTrigger(ticket);
    const visit = this.deps.visits.current(ticket.id);
    if (!visit || session.visit !== visit.id) throw new TriggerError(`Session ${sessionId} is not working ${ticket.stage} on this Visit`);
    const { stage } = current;
    if (stage.kind === "runner" && !stage.agentRoutes) throw new TriggerError(`Stage ${stage.name} does not let its agent choose a Route`);
    declares(stage, route);
    const picked = this.deps.visits.pick(ticket.id, route, note?.trim() || null, stage.kind === "action" ? "action" : "agent")!;
    this.deps.log.info(route === null ? "route.cleared" : "route.picked", { ticket: ticket.id, stage: stage.name, session: sessionId, route });
    return { ticket: ticket.id, stage, route: picked.picked_route, note: picked.picked_note };
  }

  /** A check run's `laisso route`: the run must be checking the Ticket's current Stage on its current Visit. */
  private checkPick(run: CheckRun, route: string | null, note: string | null): { ticket: string; stage: Stage; route: string | null; note: string | null } {
    const ticket = this.deps.tickets.get(run.ticket)!;
    const current = this.current(ticket);
    if ("problem" in current) throw new TriggerError(current.problem);
    if (current.stage.name !== run.stage || this.deps.visits.current(ticket.id)?.id !== run.visit) throw new TriggerError(`check run ${run.id} is not checking ${ticket.stage} on this Visit`);
    declares(current.stage, route);
    run.pick = route === null ? null : { route, note: note?.trim() || null };
    this.deps.log.info(route === null ? "route.cleared" : "route.picked", { ticket: ticket.id, stage: run.stage, check_run: run.id, route });
    return { ticket: ticket.id, stage: current.stage, route, note: run.pick?.note ?? null };
  }

  /**
   * Send to Stage (LASSO-197): a human moves the Ticket to any Stage of its Pipeline, the current one included, on
   * a new Visit that arrived by send and was chosen by a human. The instructions are that Visit's note; a declared
   * Route of the current Stage that goes to the target may be reused for its append or replace text. A human's
   * choice never counts against a Route Budget and is never refused for one. It works from a Flag, a hold, a human
   * or taken-over Stage (whose terminal Sessions end, as Mark done ends them), and any Stage not running a Session;
   * a pick left on the Visit being left stays there, overridden by this send.
   */
  async send(ticket: TicketRow, request: SendRequest): Promise<TicketRow> {
    if (ticket.state !== "active") throw new TriggerError(`Ticket ${ticket.reference ?? ticket.id} is ${ticket.state}`);
    // Flagged while Gated, only Retry and Abandon act (LASSO-265), unless an Abandoned Prerequisite is there to
    // waive: then every Flag exit waives it first (LASSO-267).
    if (!ticket.flagged_at || !this.abandonedPrerequisites(ticket).length) this.notGated(ticket);
    const current = this.current(ticket);
    if ("problem" in current) throw new TriggerError(current.problem);
    const running = this.deps.sessions.running(ticket.id).find((s) => s.mode !== "terminal");
    if (running) throw new TriggerError(`${running.stage} has a Session running; stop it or let it end before sending the Ticket elsewhere`);
    const target = current.pipeline.stages.find((s) => s.name === request.stage);
    if (!target) throw new TriggerError(`Pipeline ${ticket.pipeline} has no Stage named ${request.stage}`);
    const route = request.route === null ? null : current.stage.routes?.[request.route];
    if (request.route !== null && !route) throw new TriggerError(`Stage ${current.stage.name} declares no Route named ${request.route}`);
    if (route && route.to !== target.name) throw new TriggerError(`Route ${request.route} goes to ${route.to}, not ${target.name}`);
    const overridden = this.deps.visits.current(ticket.id)?.picked_route ?? null;
    // Sent from a Flag, Abandoned Prerequisites are waived too; any other still unmet keeps the Ticket Gated at the target.
    if (ticket.flagged_at) ticket = (await this.waiveAbandoned(ticket)).ticket;
    this.endHumanSessions(ticket);
    const now = new Date().toISOString();
    const arrival = { stage: target.name, arrived_by: "send" as const, route: request.route, chosen_by: "human" as const, text: route ? (route.replace ?? route.append ?? null) : null, note: request.note, replaces: route?.replace !== undefined };
    const updated = this.deps.tickets.arrive(ticket.id, arrival, { holding_since: null, runnable_since: null, ...unflagPatch(ticket, now) }, now);
    this.deps.log.info("ticket.sent", { ticket: ticket.id, from: current.stage.name, stage: target.name, route: request.route, overridden, flagged: ticket.flagged_at !== null, holding: ticket.holding_since !== null });
    this.entered(updated, target);
    this.deps.mirror.pushSoon(updated.id);
    return this.deps.tickets.get(updated.id)!;
  }

  /** The Route the current Visit picked for leaving and has not taken yet, as when a spent Route Flagged it, or null. */
  pendingPick(ticket: TicketRow): RoutePick | null {
    const visit = this.deps.visits.current(ticket.id);
    return visit?.picked_route ? { route: visit.picked_route, note: visit.picked_note, by: visit.picked_by ?? "action" } : null;
  }

  /**
   * The Route a holding Ticket waits at its source Stage to take (LASSO-196), or null when it holds after walking
   * forward, or does not hold.
   */
  heldRoute(ticket: TicketRow, stage: Stage): { route: string; to: string } | null {
    return ticket.holding_since ? heldRoute(stage, this.deps.visits.current(ticket.id)?.picked_route ?? null) : null;
  }

  /** A holding Ticket whose held Route pick a Version upgrade dropped: Start walks forward from its finished Stage (LASSO-201). */
  holdDropped(ticket: TicketRow): boolean {
    return holdDropped(ticket, this.deps.visits.current(ticket.id), this.deps.upgrades.forTicket(ticket.id));
  }

  /** What Start does for a holding Ticket: "Start <target> via <route>" before a Route, "Start <next Stage>" after a dropped one, else "Start <Stage>". */
  startLabel(ticket: TicketRow, current: Current): string {
    const walkOn = this.holdDropped(ticket) ? { next: current.pipeline.stages[current.index + 1]?.name ?? null } : null;
    return startLabel(current.stage.name, this.heldRoute(ticket, current.stage), walkOn);
  }

  /**
   * The Start trigger: release a holding Ticket into its current Stage, or, holding before a Route, take the Route
   * the Visit picked. It counts then, as its picker's, but is never refused: its Budget was checked at the pick. When
   * a Version upgrade dropped the held pick, the Stage has finished, so Start walks forward from it (LASSO-201).
   */
  async start(ticket: TicketRow): Promise<TicketRow> {
    const current = this.currentForTrigger(ticket);
    if (!ticket.holding_since) throw new TriggerError(`Ticket ${ticket.reference ?? ticket.id} is not holding; ${current.stage.name} is already under way`);
    const held = this.heldRoute(ticket, current.stage);
    if (held) {
      const visit = this.deps.visits.current(ticket.id)!;
      const pick: RoutePick = { route: held.route, note: visit.picked_note, by: visit.picked_by ?? "action" };
      const exit = decide({ stage: current.stage, pick, end: { succeeded: true, lastLine: null }, counts: {} });
      const target = current.pipeline.stages.find((s) => s.name === held.to);
      if (exit.kind !== "route" || !target) throw new TriggerError(`Pipeline ${ticket.pipeline} has no Stage named ${held.to} for Route ${held.route}`);
      this.deps.log.info("ticket.started", { ticket: ticket.id, stage: current.stage.name, route: held.route });
      return this.take(ticket, current.stage, target, exit);
    }
    if (this.holdDropped(ticket)) {
      this.deps.log.info("ticket.started", { ticket: ticket.id, stage: current.stage.name, walked: true });
      await this.finished(ticket, true);
      return this.deps.tickets.get(ticket.id)!;
    }
    const released = this.deps.tickets.update(ticket.id, { holding_since: null });
    this.deps.log.info("ticket.started", { ticket: ticket.id, stage: current.stage.name });
    this.entered(released, current.stage);
    return this.deps.tickets.get(released.id)!;
  }

  /**
   * Mark <Stage> done (a human Stage, a taken-over one, or a Flagged one: accept and advance), by the Mark done menu
   * (LASSO-198). With no Route it is "Done, walk forward": the artifact is checked with warn-and-override, then the
   * Stage finishes. With one of the Stage's declared Routes it is "Done via <route>": the artifact is not checked, and
   * the Ticket takes the Route as a human's choice, which never counts against the Route's Budget and is never
   * refused, though the source Stage's or the Route's `advance: false` still holds before it. A terminal agent's pick
   * only suggests the menu entry; the human's choice is what is taken, the pick kept on the Visit left.
   */
  async markDone(ticket: TicketRow, override: boolean, choice: MarkDoneChoice | null = null): Promise<TicketRow> {
    const at = ticket.flagged_at ? this.flaggedStage(ticket).stage : this.currentForTrigger(ticket).stage;
    if (at.kind === "wait") throw new TriggerError(`${at.name} is a wait Stage; it has no Mark done. Skip advances it as if its check were met`);
    const { stage } = this.exitStage(ticket);
    if (choice) declares(stage, choice.route);
    if (!choice && !override && stage.kind === "runner" && stage.artifact) {
      const verdict = await checkArtifact(stage.artifact, ticket.worktree, this.deps.prProbe(ticket), this.deps.actionProbe(ticket, stage.name), stage.artifactWith, ticket.target_branch);
      if (!verdict.present) throw new ArtifactWarning(stage.artifact, verdict.detail ?? "missing");
    }
    // The check awaited; the Ticket is re-read so a Trigger that landed meanwhile is not applied twice. One that ended
    // it or raised or cleared its Flag refuses this one, and so does an upgrade that Gated it (LASSO-276).
    if (this.deps.tickets.get(ticket.id)!.stage !== stage.name) throw new TriggerError(`${stage.name} already finished`);
    let fresh = this.unchanged(ticket, "while its artifact was checked");
    this.exitStage(fresh);
    if (fresh.flagged_at) {
      const waiver = await this.waiveAbandoned(fresh);
      if (waiver.still) return this.stillGated(fresh.id, "done");
      fresh = waiver.ticket;
    }
    this.endHumanSessions(fresh);
    const visit = this.deps.visits.current(fresh.id);
    const suggested = visit?.picked_by === "agent" ? visit.picked_route : null;
    this.deps.log.info("ticket.marked_done", { ticket: ticket.id, stage: stage.name, override, flagged: fresh.flagged_at !== null, route: choice?.route ?? null, suggested });
    if (!choice) await this.finished(fresh);
    else {
      const exit = decide({ stage, pick: { route: choice.route, note: choice.note?.trim() || null, by: "human" }, end: { succeeded: true, lastLine: null }, counts: {} });
      if (exit.kind === "failed") throw new TriggerError(`Route ${choice.route} cannot be taken from ${stage.name}`);
      await this.leave(fresh, exit);
    }
    return this.deps.tickets.get(ticket.id)!;
  }

  /**
   * The Stage Skip acts on: where a Flagged Ticket stopped, the human Stage under way, or one that has not started
   * (LASSO-159): the Stage a holding Ticket waits at, or one with no Session yet this Visit and none running.
   */
  private skipStage(ticket: TicketRow): Stage {
    if (ticket.flagged_at) return this.flaggedStage(ticket).stage;
    const { stage } = this.currentForTrigger(ticket);
    if (ticket.holding_since) return stage;
    if (stage.kind === "runner" && (stage.human || this.takenOver(ticket, stage.name))) return stage;
    const visit = this.deps.visits.current(ticket.id);
    const started = this.deps.sessions.running(ticket.id).length > 0 || this.deps.sessions.forTicket(ticket.id).some((s) => s.visit === visit?.id);
    if (started) throw new TriggerError(`${stage.name} has started; Skip only a Stage that has not, or one that is Flagged`);
    return stage;
  }

  /**
   * Skip: the Stage finishes without its artifact, and its Visit records when (a human Stage, a Flagged one, or one
   * not yet started). Holding before a Route, Skip declines the Route: the Visit keeps the pick, overridden, and the
   * Ticket walks on without holding again, the human having decided at the gate (LASSO-196).
   */
  async skip(ticket: TicketRow): Promise<TicketRow> {
    const stage = this.skipStage(ticket);
    if (ticket.flagged_at) {
      const waiver = await this.waiveAbandoned(ticket);
      if (waiver.still) return this.stillGated(ticket.id, "skip");
      ticket = waiver.ticket;
    }
    const declined = ticket.flagged_at ? null : this.heldRoute(ticket, stage);
    this.endHumanSessions(ticket);
    const now = new Date().toISOString();
    this.deps.visits.setSkipped(ticket.id, now);
    const skipped = this.deps.tickets.update(ticket.id, {}, now);
    this.deps.log.info("ticket.skipped", { ticket: ticket.id, stage: stage.name, flagged: ticket.flagged_at !== null, holding: ticket.holding_since !== null, declined: declined?.route ?? null });
    await this.finished(skipped, declined !== null);
    return this.deps.tickets.get(ticket.id)!;
  }

  /**
   * Abandon: the Ticket leaves Laisso's attention for good (CONTEXT.md: Abandoned). Exits kills its Sessions and tears
   * the worktree down after this. Each Ticket Gated on it now is Flagged `prerequisite.abandoned`, and one that has not
   * reached the Stage it gates is Flagged when it does, unless this Ticket already meets the threshold (its Owned PRs
   * merged, or the Stage reached, not yet stamped by the Gate): that row is met instead.
   */
  async abandon(ticket: TicketRow): Promise<TicketRow> {
    if (ticket.state !== "active") throw new TriggerError(`Ticket ${ticket.reference ?? ticket.id} is already ${ticket.state}`);
    // Judged while the Ticket is still active, so a merged Prerequisite counts as met.
    const waiting = this.deps.prerequisites.waitingOn(ticket.id);
    const met = waiting.filter((row) => this.prerequisiteMet(row));
    for (const row of met) await this.meet(row.ticket, [row]);
    // Each meet may await a refresh; a second Abandon that landed meanwhile is not run twice.
    const after = met.length ? this.deps.tickets.get(ticket.id)! : ticket;
    if (after.state !== "active") throw new TriggerError(`Ticket ${ticket.reference ?? ticket.id} is already ${after.state}`);
    const now = new Date().toISOString();
    const abandoned = this.deps.tickets.update(ticket.id, { state: "abandoned", ended_at: now, holding_since: null, runnable_since: null, ...unflagPatch(after, now) });
    this.endHumanSessions(abandoned, "abandon");
    this.deps.log.info("ticket.abandoned", { ticket: ticket.id, stage: after.stage, flagged: after.flagged_at !== null });
    this.deps.mirror.pushSoon(abandoned.id);
    for (const row of waiting) if (!met.includes(row)) this.flagWaiter(row.ticket, abandoned.id);
    return abandoned;
  }

  /**
   * A Ticket Gated on one just Abandoned is Flagged, naming it; one not at the gate yet is left to run. One already
   * Flagged is not notified again; if its Flag is for an Abandoned Prerequisite, its detail grows to name this one too.
   */
  private flagWaiter(waiterId: string, abandoned: string): void {
    const waiter = this.deps.tickets.get(waiterId);
    if (waiter) this.flagUnmeetable(waiter, [abandoned]);
  }

  /** The Abandoned Tickets whose Prerequisites gate the Stage a Ticket is at; one that gates a later Stage is left out. */
  abandonedPrerequisites(ticket: TicketRow): TicketRow[] {
    return this.gating(ticket).flatMap((row) => (row.of?.state === "abandoned" ? [row.of] : []));
  }

  /**
   * Clearing a Flag waives the Abandoned Prerequisites that gate the Ticket's Stage: their rows go, as if the human had
   * removed them. Whatever the Flag's reason, so no exit can leave a Ticket Gated on a Ticket that will never get
   * there; one that gates a later Stage stays, and Flags on arrival there. When nothing is left gating, the untouched
   * branch is brought up to its base first, as the Gate does when it opens. Call it after the exit's own
   * checks pass, while the Ticket is still Flagged. `still` is true when the Ticket is still Gated; `ticket` is the
   * Ticket as it is now. If another Trigger moved it on or cleared its Flag during the refresh, this throws before
   * anything is waived, so the exit is refused whole.
   */
  async waiveAbandoned(ticket: TicketRow): Promise<{ still: boolean; ticket: TicketRow }> {
    const waived = this.abandonedPrerequisites(ticket);
    if (!waived.length) return { still: this.gated(ticket), ticket };
    const gone = new Set(waived.map((t) => t.id));
    const still = this.gating(ticket).some((row) => !gone.has(row.prerequisite));
    let fresh = ticket;
    if (!still) {
      await this.refreshed(ticket);
      fresh = this.unchanged(ticket, "while its branch was refreshed");
    }
    for (const abandoned of this.abandonedPrerequisites(fresh)) {
      this.deps.prerequisites.remove(fresh.id, abandoned.id);
      this.deps.log.info("prerequisite.waived", { ticket: fresh.id, prerequisite: abandoned.id });
    }
    // Judged again after the refresh: an upgrade meanwhile may have put the Stage behind another gate (LASSO-276).
    return { still: this.gated(fresh), ticket: fresh };
  }

  /**
   * Whether the Stage the Ticket is at has started on this Visit: a Session of any mode, a check that has run, or one
   * running now. A Stage that has started can't take a new gate (LASSO-268).
   */
  private stageStarted(ticket: TicketRow): boolean {
    const visit = this.deps.visits.current(ticket.id);
    if (this.deps.sessions.running(ticket.id).length > 0) return true;
    if (visit && this.deps.sessions.forTicket(ticket.id).some((s) => s.visit === visit.id)) return true;
    if (visit && (visit.check_run !== null || visit.check_result !== null)) return true;
    return this.deps.checkRunning?.(ticket.id) ?? false;
  }

  /**
   * Add a Prerequisite to a Ticket after Intake (LASSO-268), or replace the unmet one on the same Ticket. `found` has
   * passed Intake's checks. Refused on a Ticket that is not active, on one that is already met, for a `@gates:` Stage
   * the Ticket's Version lacks, and for a Stage it has passed or started: a gate there would freeze it where it is.
   */
  async addPrerequisite(stale: TicketRow, found: FoundPrerequisite): Promise<TicketRow> {
    const ticket = this.editable(stale);
    const label = ticketLabel(found.of);
    const existing = this.deps.prerequisites.forTicket(ticket.id).find((row) => row.prerequisite === found.of.id);
    if (existing?.met_at) throw new TriggerError(`${found.text}: ${label} is already met; remove it first`);
    const current = this.current(ticket);
    if ("problem" in current) throw new TriggerError(current.problem);
    const names = current.pipeline.stages.map((s) => s.name);
    if (found.gates !== null && !names.includes(found.gates)) throw new TriggerError(`${found.text}: Pipeline ${current.pipeline.name} has no Stage ${found.gates} to gate; it has ${names.join(", ")}`);
    const refusal = gateRefusal({ stages: names, at: ticket.stage, started: this.stageStarted(ticket), gates: found.gates, entry: found.text, ticket: ticketLabel(ticket) });
    if (refusal) throw new TriggerError(refusal);
    const row = { prerequisite: found.of.id, threshold: found.threshold, stage: found.stage, gates: found.gates, met_at: null as string | null };
    const rest = this.deps.prerequisites.forTicket(ticket.id).filter((r) => r.prerequisite !== found.of.id);
    return this.editPrerequisites(ticket, [...rest, ...(found.met ? [] : [row])], (fresh, now) => {
      const did = this.deps.prerequisites.put(fresh.id, { ...row, met_at: found.met ? now : null }, now);
      this.deps.log.info(did === "replaced" ? "prerequisite.replaced" : "prerequisite.added", { ticket: fresh.id, prerequisite: found.of.id, threshold: found.threshold, stage: found.stage, gates: found.gates, met: found.met });
    });
  }

  /** Remove one of a Ticket's own Prerequisites (LASSO-268); the last unmet one that gates it opens its gate. */
  async removePrerequisite(stale: TicketRow, prerequisite: string): Promise<TicketRow> {
    const ticket = this.editable(stale);
    const rest = this.deps.prerequisites.forTicket(ticket.id).filter((r) => r.prerequisite !== prerequisite);
    return this.editPrerequisites(ticket, rest, (fresh) => {
      if (this.deps.prerequisites.remove(fresh.id, prerequisite)) this.deps.log.info("prerequisite.removed", { ticket: fresh.id, prerequisite });
    });
  }

  /**
   * The Ticket as it is now, its caller's row having been read before an await (a Tick may have moved or ended it);
   * only an active Ticket's Prerequisites change.
   */
  private editable(stale: TicketRow): TicketRow {
    const ticket = this.deps.tickets.get(stale.id)!;
    if (ticket.state !== "active") throw new TriggerError(`Ticket ${ticketLabel(ticket)} is ${ticket.state}; its Prerequisites can't change`);
    return ticket;
  }

  /**
   * One edit of a Ticket's Prerequisites, `after` being its rows as they would be. An edit that opens the gate first
   * brings the untouched branch up to its base, as the Gate does, and is refused whole if the Ticket moved meanwhile.
   * Then `write` runs, and the Ticket follows: an opened gate enters the Stage (a human Stage's notice goes now, the
   * Tick starts the rest), one that just became Gated leaves the queue, and a `prerequisite.*` Flag is cleared or
   * rewritten to match what still can't be met.
   */
  private async editPrerequisites(ticket: TicketRow, after: Array<Pick<PrerequisiteRow, "gates" | "met_at">>, write: (fresh: TicketRow, now: string) => void): Promise<TicketRow> {
    const wasGated = this.gated(ticket);
    const current = this.current(ticket);
    const stages = "problem" in current ? null : current.pipeline.stages.map((s) => s.name);
    const gatedAfter = gateable(ticket) && gatingAt(after, stages, ticket.stage).length > 0;
    let fresh = ticket;
    if (wasGated && !gatedAfter) {
      await this.refreshed(ticket);
      fresh = this.unchanged(ticket, "while its branch was refreshed");
    }
    const now = new Date().toISOString();
    write(fresh, now);
    let edited = this.deps.tickets.get(fresh.id)!;
    if (isPrerequisiteFlag(edited.flag_reason)) edited = this.reflag(edited, now);
    const gatedNow = this.gated(edited);
    // A Flagged Ticket holding for Start counts as Gated; with its Flag cleared it holds again, and Start enters it.
    if (!edited.flagged_at && !edited.holding_since && wasGated && !gatedNow && !("problem" in current)) {
      this.deps.log.info("gate.opened", { ticket: edited.id, stage: current.stage.name });
      if (!fresh.flagged_at) edited = this.deps.tickets.update(edited.id, { unflagged_at: now });
      this.entered(edited, current.stage);
    } else if (!edited.flagged_at && !wasGated && gatedNow && !("problem" in current)) {
      edited = this.deps.tickets.update(edited.id, { runnable_since: null });
      this.arrivedGated(edited, current.stage);
    }
    this.deps.mirror.pushSoon(edited.id);
    return this.deps.tickets.get(edited.id)!;
  }

  /**
   * A `prerequisite.*` Flag after an edit of the Prerequisites: kept while one gating the Ticket still can't be met,
   * its detail (and reason, Abandoned first) rewritten to name what is left; cleared once none is.
   */
  private reflag(ticket: TicketRow, now: string): TicketRow {
    const abandoned = this.abandonedPrerequisites(ticket);
    const missing = abandoned.length ? [] : this.missingStages(ticket);
    if (!abandoned.length && !missing.length) {
      const cleared = this.deps.tickets.update(ticket.id, unflagPatch(ticket, now));
      this.deps.log.info("ticket.unflagged", { ticket: ticket.id, exit: "prerequisites", reason: ticket.flag_reason });
      if (this.gated(cleared)) this.deps.log.info("ticket.gated", { ticket: ticket.id, exit: "prerequisites", waits_on: this.waitsOn(cleared) });
      return cleared;
    }
    const reason = abandoned.length ? ABANDONED_REASON : STAGE_MISSING_REASON;
    const detail = abandoned.length ? abandonedDetail(abandoned) : missing.join("; ");
    if (reason === ticket.flag_reason && detail === ticket.flag_detail) return ticket;
    return this.deps.tickets.update(ticket.id, { flag_reason: reason, flag_detail: detail });
  }

  /**
   * The Ticket re-read after an await. Another Trigger that landed meanwhile and moved it on, ended it, or changed
   * its Flag is not followed by this one; `during` says what was awaited, as "while its branch was refreshed".
   */
  private unchanged(ticket: TicketRow, during: string): TicketRow {
    const fresh = this.deps.tickets.get(ticket.id)!;
    if (fresh.state !== "active" || fresh.stage !== ticket.stage || fresh.flagged_at !== ticket.flagged_at) {
      throw new TriggerError(`Ticket ${ticket.reference ?? ticket.id} changed ${during}; nothing was done`);
    }
    return fresh;
  }

  async flag(ticketId: string, reason: string, detail: string | null): Promise<void> {
    this.raise(ticketId, reason, detail);
  }

  private raise(ticketId: string, reason: string, detail: string | null): void {
    const flagged = this.deps.tickets.update(ticketId, { flagged_at: new Date().toISOString(), flag_reason: reason, flag_detail: detail, runnable_since: null });
    this.deps.log.info("ticket.flagged", { ticket: ticketId, reason, detail });
    this.deps.notifier.post("flagged", flagged, detail ? `${reason}: ${detail}` : reason);
    this.deps.mirror.pushSoon(flagged.id);
  }

  /** Terminal Session rows end only by a human's act (spec: human Stages): no Outcome, and a reason only for Abandon. */
  endHumanSessions(ticket: TicketRow, reason: EndedReason | null = null): void {
    for (const row of this.deps.sessions.running(ticket.id)) {
      if (row.mode !== "terminal") continue;
      this.deps.sessions.end(row.id, { ended_by: "human", ended_reason: reason, outcome: null, final_message: null, usage: null, cost_usd: null, transcript_path: row.transcript_path });
    }
  }
}

/** The Flag reason for a Ticket whose Prerequisite was Abandoned. */
const ABANDONED_REASON = "prerequisite.abandoned";

/** The Flag reason for a Ticket whose Prerequisite waits for a Stage its Ticket no longer has. */
const STAGE_MISSING_REASON = "prerequisite.stage_missing";

/** Whether a Flag is for a Prerequisite, and so means nothing once none gates the Ticket. */
export const isPrerequisiteFlag = (reason: string | null) => reason === ABANDONED_REASON || reason === STAGE_MISSING_REASON;

const abandonedDetail = (tickets: TicketRow[]) => tickets.map((t) => `${ticketLabel(t)} was Abandoned`).join("; ");

/** The detail of a `prerequisite.stage_missing` Flag: the Ticket waited on, as upgraded, and the Stage it lost. */
function stageMissingDetail(of: TicketRow, stage: string): string {
  return of.pipeline_version === null
    ? `${ticketLabel(of)} runs ${of.pipeline}, which has no Stage ${stage} now`
    : `${ticketLabel(of)} was upgraded to ${of.pipeline} v${of.pipeline_version}, which has no Stage ${stage}`;
}

/** Refuse a Route the Stage does not declare; null (dropping the pick) always passes. */
function declares(stage: Stage, route: string | null): void {
  if (route === null || stage.routes?.[route]) return;
  const names = Object.keys(stage.routes ?? {});
  throw new TriggerError(`no Route named ${route} on Stage ${stage.name}; ${names.length ? `it has ${names.join(", ")}` : "it declares none"}`);
}

/** One side of a route.conflict Flag: who picked which Route, with its note. */
function pickLine(pick: RoutePick): string {
  return `the ${pick.by} picked Route ${pick.route}${pick.note?.trim() ? ` (${pick.note.trim()})` : ""}`;
}

/** The fields that clear a Flag, when there is one to clear; the reason goes with it. */
export function unflagPatch(ticket: TicketRow, now: string): Partial<TicketRow> {
  return ticket.flagged_at ? { flagged_at: null, flag_reason: null, flag_detail: null, unflagged_at: now } : {};
}
