import type { CSSProperties, ReactNode } from "react";

export type StageKind = "runner" | "human" | "action" | "wait";

const KIND_LABEL: Record<StageKind, string> = { runner: "Runner", human: "Human", action: "Action", wait: "Wait" };

/** A prompt's first line with text in it, for a closed Stage's peek. */
export const firstLine = (text: string | null): string => (text ?? "").split("\n").find((l) => l.trim()) ?? "";

export interface RailStageProps {
  kind: StageKind;
  /** What the station shows: the Stage's number. */
  station: string;
  name: string;
  /** The closed Stage's one line, after its kind. */
  summary: string;
  /** The prompt's first line, if any. */
  peek: string;
  open: boolean;
  onToggle: () => void;
  /** More classes on the Stage, such as the editor's "fresh" and "removed". */
  className?: string;
  role?: string;
  /** What the head carries after the toggle, such as the editor's move and remove buttons. */
  tools?: ReactNode;
  children: ReactNode;
}

/** One Stage drawn on the line: a station, then a head naming the Stage and its kind that opens its fields. */
export function RailStage({ kind, station, name, summary, peek, open, onToggle, className, role, tools, children }: RailStageProps) {
  return (
    <div className={`stage k-${kind}${open ? " open" : ""}${className ? " " + className : ""}`} data-role={role}>
      <span className="station" aria-hidden="true">
        {station}
      </span>
      <div className="stage-box">
        <h3>
          <button type="button" className="stage-toggle" aria-expanded={open} onClick={onToggle}>
            <span className="nm">{name}</span>
            <span className="kind">{KIND_LABEL[kind]}</span>
            <span className="sum">{summary}</span>
            <span className="peek" hidden={!peek}>
              {peek}
            </span>
          </button>
          {tools}
        </h3>
        <div className="stage-fields" hidden={!open}>
          {children}
        </div>
      </div>
    </div>
  );
}

const Key = ({ text, colour, bar }: { text: string; colour: string; bar?: boolean }) => (
  <span>
    <i className={bar ? "bar" : ""} style={{ "--k": colour } as CSSProperties} />
    {text}
  </span>
);

/** The Stages heading, with the colour key and Expand all, which says Collapse all once every Stage is open. */
export function StagesHead({ allOpen, onExpand }: { allOpen: boolean; onExpand: () => void }) {
  return (
    <div className="stages-head">
      <h3>Stages</h3>
      <div className="legend">
        <Key text="Runner" colour="var(--run)" />
        <Key text="Human" colour="var(--amber)" />
        <Key text="Action" colour="var(--muted)" bar />
        <button type="button" className="sm quiet" onClick={onExpand}>
          {allOpen ? "Collapse all" : "Expand all"}
        </button>
      </div>
    </div>
  );
}

/** A Stage as a folded Phase box shows it: a dot in its kind's colour. */
export interface PhaseDot {
  kind: StageKind;
  name: string;
}

export interface PhaseBoxProps {
  name: string;
  /** Its Stages, as counted in the header. */
  count: number;
  /** The Stage it runs through, for the header's tooltip. */
  through: string;
  dots: PhaseDot[];
  folded: boolean;
  onFold: () => void;
  /** In the editor (LASSO-288): the name as an input, named `field`, that calls this on each keystroke. */
  rename?: { field: string; onRename: (name: string) => void };
  /** What loading would refuse in its name, shown under the header. */
  error?: string | null;
  /** Buttons at the header's end: Merge with <next>, Remove Phases. */
  actions?: ReactNode;
  /** Its Stages, drawn on a line of their own; kept in the page while folded, only hidden. */
  children: ReactNode;
}

/**
 * One Phase of the Stage rail (LASSO-287): a header naming it, its Stage count and a fold toggle, over its Stages.
 * Folded, it shows a dot per Stage instead. Folding is the view's own and never saved.
 */
export function PhaseBox({ name, count, through, dots, folded, onFold, rename, error, actions, children }: PhaseBoxProps) {
  const label = name.trim() || "unnamed Phase";
  return (
    <section className={folded ? "phase-box folded" : "phase-box"} data-role="phase-box" aria-label={label}>
      <header className="phase-head" title={through ? "through " + through : undefined}>
        <button type="button" className="sm quiet phase-fold" data-role="phase-fold" aria-expanded={!folded} aria-label={(folded ? "unfold " : "fold ") + label} onClick={onFold}>
          {folded ? "▸" : "▾"}
        </button>
        {rename ? (
          <input className="phase-name" name={rename.field} value={name} aria-label="Phase name" aria-invalid={error ? true : undefined} onChange={(ev) => rename.onRename(ev.target.value)} />
        ) : (
          <span className="phase-name">{name}</span>
        )}
        <span className="phase-count">{`${count} Stage${count === 1 ? "" : "s"}`}</span>
        {folded && (
          <span className="phase-dots" data-role="phase-dots">
            {dots.map((d, i) => (
              <i key={i} className={"k-" + d.kind} title={d.name} />
            ))}
          </span>
        )}
        {actions && <span className="phase-actions">{actions}</span>}
      </header>
      {error && (
        <p className="phase-error" data-role="phase-error">
          {error}
        </p>
      )}
      <div className="rail" hidden={folded}>
        {children}
      </div>
    </section>
  );
}
