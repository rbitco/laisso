// Phases (CONTEXT.md: Phase): how a Pipeline's Stages fold into named runs, for display only. Pure and free of Node
// imports on purpose: the dashboard bundle and the CLI both lay Phases out with this one module (LASSO-280).

import type { DisplayState, TicketView } from "../api/views.ts";

/** A Phase as a Pipeline file writes it: it runs from its from: Stage to the Stage before the next Phase's. */
export interface Phase {
  name: string;
  from: string;
}

/** Where a Phase stands for a Ticket: all its Stages done, the Ticket in it, entered before but left behind, or not reached. */
export type PhaseStatus = "done" | "current" | "visited" | "ahead";

/** One Phase laid over a Ticket's Stages. */
export interface PhaseSpan {
  name: string;
  /** Its first and last Stage, as indexes into the Ticket's Stages. */
  first: number;
  last: number;
  count: number;
  /** Its Stages done: those behind the Ticket's, or all of them once the Ticket is Done. */
  done: number;
  status: PhaseStatus;
  /** The Ticket's live display state on the current Phase (running, needs you, Flagged...); null on every other. */
  state: DisplayState | null;
}

export interface PhaseLayout {
  phases: PhaseSpan[];
  /** The index in `phases` of each Stage's Phase, by Stage index. */
  phaseOf: number[];
  /** The index in `phases` of the Phase the Ticket is in; -1 when its Stage is not on the track. */
  current: number;
}

/** What the layout reads; `ticketPhases` builds it from a Ticket view. */
export interface PhaseInput {
  stages: ReadonlyArray<{ name: string }>;
  phases?: readonly Phase[] | null;
  /** The current Stage's index; -1 when it is not on the track. */
  index: number;
  state: TicketView["state"];
  display: DisplayState;
  /** Stages the Ticket has had a Visit at, so a later Phase it was Routed back out of reads visited; optional. */
  visited?: Iterable<string>;
}

/**
 * Each Phase's range, progress and status for one Ticket, and the Phase of each Stage. Null when the Pipeline has no
 * Phases, or when they don't fit its Stages, so callers draw today's view.
 */
export function phaseLayout(input: PhaseInput): PhaseLayout | null {
  const { stages, phases, index } = input;
  if (!phases?.length || !stages.length) return null;
  const starts = phases.map((p) => stages.findIndex((s) => s.name === p.from));
  if (starts[0] !== 0 || starts.some((at, i) => at < 0 || (i > 0 && at <= starts[i - 1]!))) return null;
  const visited = new Set(input.visited ?? []);
  const phaseOf: number[] = [];
  const spans = phases.map((p, i): PhaseSpan => {
    const first = starts[i]!;
    const last = (starts[i + 1] ?? stages.length) - 1;
    for (let s = first; s <= last; s++) phaseOf[s] = i;
    const count = last - first + 1;
    const done = input.state === "done" ? count : Math.max(0, Math.min(index, last + 1) - first);
    const here = input.state !== "done" && index >= first && index <= last;
    const status: PhaseStatus =
      input.state === "done" || (index > last && index >= 0) ? "done" : here ? "current" : stages.slice(first, last + 1).some((s) => visited.has(s.name)) ? "visited" : "ahead";
    return { name: p.name, first, last, count, done, status, state: here ? input.display : null };
  });
  return { phases: spans, phaseOf, current: index >= 0 && index < stages.length ? phaseOf[index]! : -1 };
}

/** The layout for a Ticket view, with its Visits when the view has them (the detail's). */
export function ticketPhases(t: Pick<TicketView, "stages" | "phases" | "stage" | "state" | "display"> & { visits?: ReadonlyArray<{ stage: string }> }): PhaseLayout | null {
  return phaseLayout({ stages: t.stages, phases: t.phases, index: t.stage.index, state: t.state, display: t.display.state, visited: t.visits?.map((v) => v.stage) });
}

/**
 * Whether a Route or send between two Stages (by index) crosses Phases, and which way: the Phase it leaves and the
 * one it lands in. Null inside one Phase, or for a Stage not on the track.
 */
export function phaseCrossing(layout: PhaseLayout, from: number, to: number): { from: number; to: number; direction: "forward" | "back" } | null {
  const a = layout.phaseOf[from];
  const b = layout.phaseOf[to];
  if (a === undefined || b === undefined || a === b) return null;
  return { from: a, to: b, direction: b > a ? "forward" : "back" };
}
