import { useState, type CSSProperties } from "react";
import type { TicketDetail } from "../../../api/views.ts";
import { ticketPhases, type PhaseLayout, type PhaseSpan } from "../../../pipeline/phases.ts";
import { STATE_COLOUR } from "../../metro.ts";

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

/**
 * The Phase choice for a Ticket, or null when its Pipeline has no Phases. The page opens on the Ticket's current Phase
 * (the first when it has none); a Phase chosen by name stays chosen while the Ticket moves, for now.
 */
export function usePhaseChoice(t: TicketDetail): PhaseChoice | null {
  const [picked, setPicked] = useState<string | null>(null);
  const layout = ticketPhases(t);
  if (!layout) return null;
  const named = picked === null ? -1 : layout.phases.findIndex((p) => p.name === picked);
  const chosen = named >= 0 ? named : Math.max(layout.current, 0);
  return { layout, chosen, current: layout.current, choose: (i) => setPicked(layout.phases[i]?.name ?? null) };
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
 * Phase's tab carries the Ticket's live state and a dot; while another is shown, a Back link returns to it.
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
              onClick={() => choose(i)}
            >
              <span className="phase-head">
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
