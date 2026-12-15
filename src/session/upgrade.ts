import type { LaissoHome } from "../server/home.ts";
import type { Logger } from "../server/log.ts";
import { shortId, ticketLabel, type Tickets, type TicketRow } from "../store/tickets.ts";
import type { Prerequisites } from "../store/prerequisites.ts";
import type { PipelineVersions } from "../store/versions.ts";
import type { Sessions } from "../store/sessions.ts";
import type { ChosenBy, Visits } from "../store/visits.ts";
import type { Mirror } from "../tracker/mirror.ts";
import { loadPipeline, pipelineFile, type Pipeline } from "../pipeline/load.ts";
import { gatingAt, isMet, reachedOf, type Reached } from "../intake/prerequisites.ts";
import { isPrerequisiteFlag, TriggerError, unflagPatch, type Progress } from "./progress.ts";

/** A pending or held Route pick an upgrade affects: it follows its Route's new `to:`, or is dropped when the Route or its target is gone. */
export interface PickAcross {
  route: string;
  /** Who picked it, and the note it would carry. */
  by: ChosenBy | null;
  note: string | null;
  /** Where the Route went in the Ticket's Version. */
  from: string | null;
  /** Where it goes in the new Version; null when it is dropped. */
  to: string | null;
  /** Why it is dropped, for the dialog's warning; null when it follows. */
  dropped: string | null;
  /** The Ticket holds before it (LASSO-196), rather than its pick waiting on a Flag or a run. */
  held: boolean;
}

/** What upgrading a Ticket to its Pipeline as the file stands would do, for the dialog before it is confirmed. */
export interface UpgradePlan {
  from: number | null;
  /** The Version it would run: the latest one when the file matches it, else the next, numbered on confirm. */
  to: number;
  fresh: boolean;
  /** The new Version's Stages, in order: where it may land. */
  stages: string[];
  /** The Ticket's Stage, and whether the new Version still has one by that name, so the same Visit continues there. */
  stage: string;
  keeps: boolean;
  /** The current Visit's pick, when it has one, and what the upgrade does to it if the Ticket stays on its Stage. */
  pick: PickAcross | null;
  /** Why the upgrade cannot go now (a Session is running, or an unmet Prerequisite gates a Stage the new Version lacks), else null. */
  unavailable: string | null;
}

/** What a human asks of an upgrade: where the Ticket lands (left out: its own Stage), and that a pick may be dropped. */
export interface UpgradeRequest {
  stage?: unknown;
  drop?: unknown;
}

export interface UpgradeDeps {
  home: LaissoHome;
  tickets: Tickets;
  versions: PipelineVersions;
  sessions: Sessions;
  visits: Visits;
  progress: Progress;
  /**
   * Tickets waiting on a Stage of this one, Flagged when the new Version lacks it (LASSO-265); and this one's own,
   * which must keep the Stages they gate (LASSO-266).
   */
  prerequisites: Prerequisites;
  log: Logger;
  mirror: Mirror;
}

/**
 * Upgrade a Ticket to its Pipeline as the file stands (ADR 0009, LASSO-201). Never refused over Routes; it waits
 * for a running Session to end. On its own Stage the same Visit continues, its attempts, Rounds, Route text and note
 * included, and a pending or held pick follows its Route's new `to:`; one whose Route or target is gone is dropped
 * once the human confirms, and recorded on the upgrade. On a landing the human picks, an upgrade Visit opens there.
 */
export class VersionUpgrade {
  private deps: UpgradeDeps;

  constructor(deps: UpgradeDeps) {
    this.deps = deps;
  }

  /** What the upgrade would do, or the TriggerError saying why the Ticket has nothing to upgrade to. */
  plan(ticket: TicketRow): UpgradePlan & { pipeline: Pipeline } {
    const { versions, home } = this.deps;
    if (ticket.state !== "active") throw new TriggerError(`Ticket ${ticket.reference ?? ticket.id} is ${ticket.state}`);
    if (ticket.pipeline_version === null) throw new TriggerError(`Ticket ${ticket.reference ?? ticket.id} runs Pipeline ${ticket.pipeline} from its file; there is no Version to upgrade`);
    if (!pipelineFile(home.pipelinesDir, ticket.pipeline)) throw new TriggerError(`Pipeline ${ticket.pipeline} has been deleted; there is nothing to upgrade to`);
    // A file that does not load, or breaks a Route rule, is refused here as Intake refuses to take a Version of it.
    const pipeline = loadPipeline(home.pipelinesDir, ticket.pipeline);
    const { version, fresh } = versions.peek(pipeline);
    if (version === ticket.pipeline_version) throw new TriggerError(`Ticket ${ticket.reference ?? ticket.id} already runs ${ticket.pipeline} v${version}, the Pipeline as it stands`);
    const old = versions.get(ticket.pipeline, ticket.pipeline_version);
    const stage = pipeline.stages.find((s) => s.name === ticket.stage) ?? null;
    const running = this.deps.sessions.running(ticket.id).find((s) => s.mode !== "terminal");
    return {
      pipeline,
      from: ticket.pipeline_version,
      to: version,
      fresh,
      stages: pipeline.stages.map((s) => s.name),
      stage: ticket.stage,
      keeps: stage !== null,
      pick: this.pickAcross(ticket, old, pipeline),
      unavailable: running ? `${running.stage} has a Session running; upgrade once it ends` : this.gateLost(ticket, pipeline, version),
    };
  }

  /** Why the new Version cannot hold the Ticket's gates: an unmet Prerequisite gates a Stage it lacks, so the Ticket would wait nowhere, or everywhere. */
  private gateLost(ticket: TicketRow, next: Pipeline, version: number): string | null {
    const lost = this.deps.prerequisites.withTickets(ticket.id).find((p) => p.met_at === null && p.gates !== null && !next.stages.some((s) => s.name === p.gates));
    if (!lost) return null;
    return `${lost.of ? ticketLabel(lost.of) : shortId(lost.prerequisite)} is an unmet Prerequisite that gates ${lost.gates}, which ${ticket.pipeline} v${version} does not have; upgrade once it is met`;
  }

  /** The current Visit's pick, followed into the new Version by Route name on the same-named Stage. */
  private pickAcross(ticket: TicketRow, old: Pipeline | null, next: Pipeline): PickAcross | null {
    const visit = this.deps.visits.current(ticket.id);
    if (!visit?.picked_route) return null;
    const route = visit.picked_route;
    const from = old?.stages.find((s) => s.name === ticket.stage)?.routes?.[route]?.to ?? null;
    const stage = next.stages.find((s) => s.name === ticket.stage);
    const declared = stage?.routes?.[route];
    const reached = declared && next.stages.some((s) => s.name === declared.to);
    const dropped = !stage
      ? null
      : !declared
        ? `Route ${route} is gone from ${ticket.stage} in the new Version`
        : !reached
          ? `Route ${route} goes to ${declared.to}, which the new Version does not have`
          : null;
    return { route, by: visit.picked_by, note: visit.picked_note, from, to: dropped || !declared ? null : declared.to, dropped, held: ticket.holding_since !== null };
  }

  /**
   * Upgrade the Ticket. `stage` picks the landing; left out, or naming its own Stage, the Visit continues there, which
   * needs the new Version to have that Stage. A pick the upgrade drops needs `drop: true`, the human having seen the
   * warning. A new landing clears a Flag and a hold, as a send does, and ends terminal Sessions on the Stage left. A
   * Ticket Gated at its first Stage may only land on the new Version's first Stage; one Gated at a Stage its
   * Prerequisite names may land anywhere, and is Gated still at that Stage or past it. Still Gated, it keeps its Flag;
   * no longer Gated, it loses a `prerequisite.*` one even if it stays on its Stage, since its gate is gone.
   */
  upgrade(ticket: TicketRow, request: UpgradeRequest): TicketRow {
    const { tickets, log, progress } = this.deps;
    if (request.stage !== undefined && request.stage !== null && (typeof request.stage !== "string" || !request.stage)) throw new TriggerError("stage must name a Stage of the new Version, or be left out to stay on this one");
    const plan = this.plan(ticket);
    if (plan.unavailable) throw new TriggerError(plan.unavailable);
    const landing = typeof request.stage === "string" ? request.stage : null;
    if (landing !== null && !plan.stages.includes(landing)) throw new TriggerError(`${ticket.pipeline} v${plan.to} has no Stage named ${landing}; it has ${plan.stages.join(", ")}`);
    const stays = landing === null || landing === ticket.stage;
    if (stays && !plan.keeps) throw new TriggerError(`${ticket.pipeline} v${plan.to} has no Stage named ${ticket.stage}; pick the Stage the Ticket lands on`);
    // A Ticket Gated by a Prerequisite that names no Stage has not started its first: it must end up on the new
    // Version's first Stage, never past it.
    const gated = progress.gated(ticket);
    const first = plan.stages[0]!;
    const unmet = this.deps.prerequisites.unmet(ticket.id);
    if (gated && unmet.some((p) => p.gates === null) && (landing ?? ticket.stage) !== first) throw new TriggerError(`Ticket ${ticketLabel(ticket)} is Gated: it must land on ${first}, the first Stage of ${ticket.pipeline} v${plan.to}`);
    const drop = stays && plan.pick?.dropped ? plan.pick : null;
    if (drop && request.drop !== true) throw new TriggerError(`${drop.dropped}; upgrading drops the ${drop.by ?? "earlier"} pick of it. Confirm with drop: true`);
    // Where the Ticket got to in its old Version, read before the upgrade changes the Stage order a `stage` threshold counts by.
    const old = this.deps.versions.get(ticket.pipeline, plan.from!);
    const before = old ? reachedOf(ticket, old, this.deps.visits.forTicket(ticket.id)) : null;
    const version = this.deps.versions.pin(plan.pipeline);
    const now = new Date().toISOString();
    if (!stays) progress.endHumanSessions(ticket);
    // Gated before and after, it keeps its Flag and stays quiet until the Gate opens.
    const stillGated = gated && gatingAt(unmet, plan.stages, landing ?? ticket.stage).length > 0;
    const gatedBefore = progress.gatingIds(ticket);
    const unflags = ticket.flagged_at !== null && !stillGated && (!stays || isPrerequisiteFlag(ticket.flag_reason));
    const clear: Partial<TicketRow> = {
      ...(stays ? {} : { holding_since: null, runnable_since: null }),
      ...(unflags ? unflagPatch(ticket, now) : {}),
      // The upgrade opens the gate: a wait Stage's time limit counts from here, as when the Gate opens it.
      ...(gated && !stillGated ? { unflagged_at: now } : {}),
    };
    const { ticket: upgraded } = tickets.upgrade(ticket.id, { version, stages: plan.stages }, { landing: stays ? null : landing, drop: drop && { route: drop.route, to: drop.from } }, clear, now);
    log.info("ticket.upgraded", {
      ticket: ticket.id,
      from: plan.from,
      to: version,
      stage: upgraded.stage,
      landed: !stays,
      route: stays && plan.pick && !drop ? plan.pick.route : null,
      route_to: stays && plan.pick && !drop ? plan.pick.to : null,
      dropped: drop?.route ?? null,
    });
    // A landing is an arrival; so is staying when the new Version's order moves the Stage across its gate, either way.
    const crossed = !upgraded.flagged_at && progress.gated(upgraded) !== gated;
    if (!upgraded.flagged_at && (!stays || crossed)) progress.entered(upgraded, plan.pipeline.stages.find((s) => s.name === upgraded.stage)!);
    // Gated throughout, it may have come under another gate, which is Flagged now if it can never open. Only a new one:
    // a human may have cleared the Flag for one that gated it before.
    else progress.flagUnmeetable(upgraded, progress.gatingIds(upgraded).filter((id) => !gatedBefore.includes(id)));
    this.flagStrandedPrerequisites(upgraded, before, plan.stages, now);
    this.deps.mirror.pushSoon(upgraded.id);
    return tickets.get(upgraded.id)!;
  }

  /**
   * Settle the unmet `stage` Prerequisites on this Ticket across the upgrade. One whose threshold the Ticket had
   * already reached in its old Version is stamped met, as the next Tick would have. One whose Stage this upgrade
   * removes Flags its waiting Ticket if that is Gated on it now: it cannot be met by reaching that Stage. One not at
   * its gate yet is Flagged when it gets there (LASSO-266). Only the upgrade that removes the Stage Flags, so a later
   * upgrade to another Version without it does not Flag again. A Ticket already Flagged for a missing Stage has this
   * one added to its detail; clearing any other Flag raises this one (`Progress.stillGated`).
   */
  private flagStrandedPrerequisites(upgraded: TicketRow, before: Reached | null, stages: string[], now: string): void {
    const { tickets, prerequisites, progress, log } = this.deps;
    for (const row of prerequisites.waitingOnStage(upgraded.id)) {
      if (before && isMet(upgraded, "stage", [], row.stage, before)) {
        if (prerequisites.meet(row.ticket, row.prerequisite, now)) log.info("gate.met", { ticket: row.ticket, prerequisite: row.prerequisite, threshold: row.threshold });
        continue;
      }
      if (row.stage === null || stages.includes(row.stage) || !before?.stages.includes(row.stage)) continue;
      const waiting = tickets.get(row.ticket);
      if (!waiting) continue;
      try {
        progress.flagUnmeetable(waiting, [upgraded.id]);
      } catch (error) {
        log.error("upgrade.flag_failed", { ticket: waiting.id, error: error instanceof Error ? error.message : String(error) });
      }
    }
  }
}
