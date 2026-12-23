import { useState, type CSSProperties } from "react";
import type { RouteArcView, TicketDetail } from "../../../api/views.ts";
import { phaseCrossing, ticketPhases, type PhaseLayout, type PhaseSpan } from "../../../pipeline/phases.ts";
import { arcLabel, STATE_COLOUR } from "../../metro.ts";

/**
 * Which Phase the Ticket page shows (LASSO-236, variant B): the Ticket's Phase layout, the Phase chosen, and the one the
 * Ticket is in. The one place the choice lives, so the follow rule and Stage links (LASSO-285) change only this hook.
 */
export interface PhaseChoice {
  layout: PhaseLayout;
  /** The index in `layout.phases` of the Phase shown. */
  chosen: number;
  /** The index of the Phase the Ticket is in; -1 when its Stage is not on the track. */
  current: number;
  choose: (phase: number) => void;
}

/** What the hook remembers: the Phase chosen by name (null to show the current one), and what it last saw. */
interface Picked {
  picked: string | null;
  /** The name of the Phase the Ticket was in at the last render. */
  at: string | null;
  /** The Stage the page was narrowed to at the last render. */
  focus: string | null;
}

/**
 * The Phase choice for a Ticket, or null when its Pipeline has no Phases. The page opens on the Phase of the Stage it is
 * narrowed to (a Stage link), else on the Ticket's current Phase (the first when it has none). When the Ticket moves
 * into another Phase, the choice follows it only if it showed the Phase the Ticket was in; any other choice stays put.
 * Narrowing to a Stage later opens that Stage's Phase.
 */
export function usePhaseChoice(t: TicketDetail, focus: string | null = null): PhaseChoice | null {
  const layout = ticketPhases(t);
  const phaseOf = (stage: string | null): string | null => {
    const i = stage === null || !layout ? -1 : t.stages.findIndex((s) => s.name === stage);
    return i < 0 ? null : layout!.phases[layout!.phaseOf[i]!]!.name;
  };
  const at = layout?.phases[layout.current]?.name ?? null;
  const [seen, setSeen] = useState<Picked>(() => ({ picked: phaseOf(focus), at, focus }));
  let next = seen;
  // The Ticket moved into another Phase: a choice of the Phase it left follows it.
  if (next.at !== at) next = { ...next, picked: (next.picked ?? next.at) === next.at ? null : next.picked, at };
  // A new Stage link opens its Stage's Phase.
  if (next.focus !== focus) next = { ...next, picked: phaseOf(focus) ?? next.picked, focus };
  if (next !== seen) setSeen(next);
  if (!layout) return null;
  const named = next.picked === null ? -1 : layout.phases.findIndex((p) => p.name === next.picked);
  const chosen = named >= 0 ? named : Math.max(layout.current, 0);
  return { layout, chosen, current: layout.current, choose: (i) => setSeen((s) => ({ ...s, picked: layout.phases[i]?.name ?? null })) };
}

/**
 * The Ticket as the Metro draws one Phase of it: only that Phase's Stages, with the current Stage's index moved to match,
 * the Route arcs with both ends inside, and the upgrades marked at a Stage inside (or one dropped from the Pipeline,
 * which sits under the current station, when that is inside).
 */
export function scopeToPhase(t: TicketDetail, span: PhaseSpan): TicketDetail {
  const stages = t.stages.slice(span.first, span.last + 1);
  const inside = new Set(stages.map((s) => s.name));
  const ci = t.stage.index;
  const here = ci >= span.first && ci <= span.last;
  return {
    ...t,
    stages,
    stage: { ...t.stage, index: ci < 0 ? ci : ci - span.first },
    arcs: t.arcs.filter((a) => inside.has(a.from) && inside.has(a.to)),
    upgrades: t.upgrades.filter((u) => inside.has(u.stage) || (here && !t.stages.some((s) => s.name === u.stage))),
  };
}

/** A Route or send that crosses into or out of the Phase shown, as a chip at the edge of its Metro. */
export interface EdgeChip {
  arc: RouteArcView;
  /** "↩ from Ship · ci (ci-failed 1/3)" or "↪ to Build · implement (sent by you)". */
  text: string;
}

/**
 * The arcs scopeToPhase leaves out because one end is in another Phase (LASSO-285): those arriving in the Phase shown
 * go on its left edge, those leaving it on its right, each labelled with the other end and the arc's own label.
 */
export function phaseEdges(t: TicketDetail, layout: PhaseLayout, chosen: number): { arriving: EdgeChip[]; leaving: EdgeChip[] } {
  const at = (stage: string) => t.stages.findIndex((s) => s.name === stage);
  const text = (arrow: string, stage: string, a: RouteArcView) => {
    const { name, badge } = arcLabel(a);
    const phase = layout.phases[layout.phaseOf[at(stage)]!]!.name;
    return `${arrow} ${phase} · ${t.stages[at(stage)]!.label} (${name}${badge ? " " + badge : ""})`;
  };
  const arriving: EdgeChip[] = [];
  const leaving: EdgeChip[] = [];
  for (const a of t.arcs) {
    const crossing = phaseCrossing(layout, at(a.from), at(a.to));
    if (crossing?.to === chosen) arriving.push({ arc: a, text: text("↩ from", a.from, a) });
    else if (crossing?.from === chosen) leaving.push({ arc: a, text: text("↪ to", a.to, a) });
  }
  return { arriving, leaving };
}

/** One edge of the scoped Metro: its cross-Phase chips, each opening its Route's records as an arc click does. */
export function PhaseEdge({ side, chips, arc, onArc }: { side: "arriving" | "leaving"; chips: EdgeChip[]; arc: string | null; onArc: (arc: string | null) => void }) {
  if (!chips.length) return null;
  return (
    <div className={"phase-edge " + side} data-role={"phase-" + side}>
      {chips.map(({ arc: a, text }) => (
        <button
          key={a.key}
          type="button"
          className={"phase-chip " + a.kind + (a.spent ? " spent" : "") + (a.key === arc ? " sel" : "")}
          data-chip={a.key}
          aria-pressed={a.key === arc}
          title={`${a.kind === "send" ? "Sent by you" : "Route " + a.route} from ${a.from} to ${a.to}; click for its records`}
          onClick={() => onArc(a.key === arc ? null : a.key)}
        >
          {text}
        </button>
      ))}
    </div>
  );
}

const TEXT_COLOUR = { good: "var(--good)", crit: "var(--crit)", warn: "var(--amber)", run: "var(--run)", wait: "var(--wait)", accent: "var(--accent)", muted: "var(--muted)", done: "var(--good)" } as const;

/** A Phase's status as its tab words it: the current one in the Ticket's live terms. */
function statusText(t: TicketDetail, p: PhaseSpan): { text: string; colour: string } {
  if (p.status === "done") return { text: "done", colour: TEXT_COLOUR.good };
  if (p.status === "visited") return { text: "visited", colour: TEXT_COLOUR.muted };
  if (p.status === "ahead" || !p.state) return { text: "not yet", colour: TEXT_COLOUR.muted };
  const s = p.state;
  const text = s === "flagged" ? "Flagged" : s === "needs_you" || s === "holding" || s === "ready" ? "needs you" : t.display.label.toLowerCase();
  return { text, colour: TEXT_COLOUR[STATE_COLOUR[s]] };
}

/**
 * The row of Phase tabs over the Metro: each with its name, status, progress bar and "n of m Stages". The current
 * Phase's tab carries the Ticket's live state and a dot; while another is shown, a Back link returns to it. In a narrow
 * window the other tabs shrink rather than scroll (LASSO-286): style.css drops their count line, then leaves only the
 * name and a status dot, whose label and the tab's title keep the status readable.
 */
export function PhaseStepper({ ticket: t, choice }: { ticket: TicketDetail; choice: PhaseChoice }) {
  const { layout, chosen, current, choose } = choice;
  const here = layout.phases[current];
  return (
    <div className="phase-stepper" data-role="phases">
      <div className="phase-tabs" role="tablist" aria-label="Phases">
        {layout.phases.map((p, i) => {
          const status = statusText(t, p);
          return (
            <button
              key={p.name}
              type="button"
              role="tab"
              className={"phase-tab" + (i === chosen ? " on" : "") + (i === current ? " current" : "")}
              aria-selected={i === chosen}
              data-phase={p.name}
              data-status={p.status}
              title={`${p.name}: ${status.text}, ${p.done} of ${p.count} Stages`}
              onClick={() => choose(i)}
            >
              <span className="phase-head">
                <span className="phase-dot" data-role="phase-dot" role="img" aria-label={status.text} style={{ "--dot": status.colour } as CSSProperties} />
                <strong>{p.name}</strong>
                <span className="phase-status" data-role="phase-status" style={{ color: status.colour }}>
                  {(p.status === "current" ? "● " : "") + status.text}
                </span>
              </span>
              <span className="phase-bar">
                <span style={{ width: `${(100 * p.done) / p.count}%` } as CSSProperties} />
              </span>
              <span className="phase-count">{`${p.done} of ${p.count} Stages`}</span>
            </button>
          );
        })}
      </div>
      {here && chosen !== current && (
        <div className="phase-back">
          <span className="muted">{`You're looking at ${layout.phases[chosen]!.name}. The Ticket is in ${here.name}. `}</span>
          <button type="button" className="sm" data-role="phase-back" onClick={() => choose(current)}>
            {`Back to ${here.name}`}
          </button>
        </div>
      )}
    </div>
  );
}
