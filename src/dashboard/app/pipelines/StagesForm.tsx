import { Fragment, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import type { Config } from "../../../server/config.ts";
import type { ActionListing, ConfigFile, PipelineFile, PipelineView } from "../../../api/views.ts";
import { ARTIFACTS } from "../../../pipeline/artifacts.ts";
import { stageProfileView } from "../../metro.ts";
import { api } from "../api.ts";
import { showNotice } from "../notice.tsx";
import { BreakConfirm, confirmQuery, wouldBreak, type Breaking } from "./BreakConfirm.tsx";
import { openProfileDrawer } from "../profiles/drawer.tsx";
import { ProfileButton } from "../profiles/ProfileButton.tsx";
import { firstLine, PhaseBox, RailStage, StagesHead, type StageKind } from "./Rail.tsx";
import { actionKeys, addDraftStage, artifactKeys, canSplit, changedFields, checkAction, checkPhases, FieldError, groupPhases, mergePhase, moveDraftStage, moveRefusal, paramsOf, phaseErrors, phaseSpans, pipelinePatch, removeDraftStage, renamePhase, splitPhase, ungroupPhases, resetField, sourceValue, stageTitle, type ActionDraft, type Card, type Params, type PipelineDraft, type RunnerDraft, draftOf } from "./stages.ts";

/** A Pipeline file that loads, as the Stage editor takes it. */
export type LoadedPipeline = PipelineFile & { pipeline: PipelineView };

/** What the editor reads from config: the profiles a Stage resolves against, and the budget defaults its blanks fall back to. */
type StageConfig = Pick<Config, "profiles" | "default_profile"> & { budget: Partial<Config["budget"]> };

// Without config the editor still works; it just has no profiles or defaults to show.
const NO_CONFIG: StageConfig = { profiles: {}, default_profile: null, budget: {} };

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * The structured editor for a Pipeline's settings and Stages, saved with its own Save changes; `onSaved` follows a
 * save. It reads config's Actions and profiles afresh for each file.
 */
export function StagesForm({ file, onSaved }: { file: LoadedPipeline; onSaved: () => void }) {
  const [loaded, setLoaded] = useState<{ params: Params; config: StageConfig } | null>(null);
  useEffect(() => {
    let live = true;
    void Promise.all([
      api<ActionListing[]>("/api/actions").catch((): ActionListing[] => []),
      api<ConfigFile>("/api/config").then((c): StageConfig => c.config, () => NO_CONFIG),
    ]).then(([actions, config]) => {
      if (live) setLoaded({ params: paramsOf(actions), config });
    });
    return () => void (live = false);
  }, [file]);
  if (!loaded) return null;
  return <Editor file={file} params={loaded.params} start={loaded.config} onSaved={onSaved} />;
}

// A note goes beside the label, not in it, so it stays out of the field's name.
const Field = ({ label, wide, note, children }: { label: string; wide?: boolean; note?: ReactNode; children: ReactNode }) => {
  const field = (
    <label className={wide && !note ? "wide" : ""}>
      {label}
      {children}
    </label>
  );
  return note ? (
    <div className={wide ? "noted wide" : "noted"}>
      {field}
      {note}
    </div>
  ) : (
    field
  );
};

const Check = ({ label, name, on, note, onChange }: { label: string; name: string; on: boolean; note?: ReactNode; onChange: (on: boolean) => void }) => {
  const check = (
    <label className="check wide">
      <input type="checkbox" name={name} checked={on} onChange={(ev) => onChange(ev.target.checked)} />
      {label}
    </label>
  );
  return note ? (
    <div className="noted wide">
      {check}
      {note}
    </div>
  ) : (
    check
  );
};

/**
 * Under each field of a copied Stage (LASSO-222): the source's value until it is changed, then "changed" with a
 * Reset that puts the source's value back, which the save writes as no override at all.
 */
function hintsFor(card: Card, changed: string[], onEdit: (change: Partial<RunnerDraft> | Partial<ActionDraft>) => void): Hint {
  const reused = card.reused;
  if (!reused) return () => null;
  const from = reused.origin.pipeline;
  return (field) =>
    changed.includes(field) ? (
      <span className="reuse-note changed" data-role="changed">
        changed
        <button type="button" className="sm quiet" data-role="reset" onClick={() => onEdit(resetField(card, field))}>
          {"Reset to " + from}
        </button>
      </span>
    ) : (
      <span className="reuse-note" data-role="inherited">{`from ${from}: ${sourceValue(card, field)}`}</span>
    );
}

type Hint = (field: string) => ReactNode;

const Group = ({ title, children }: { title: string; children: ReactNode }) => (
  <div className="fgroup">
    <h4>{title}</h4>
    <div className="fields">{children}</div>
  </div>
);

/** Where to put the cursor once drawn: a field of the card `id`, or of the Pipeline settings when null. */
type Focus = { id: number | null; selector: string };

/**
 * The editor proper. Additions, moves and removals wait for Save, and undo brings a Stage back as it was. Any edit
 * marks it unsaved; opening and closing cards does not.
 */
function Editor({ file, params, start, onSaved }: { file: LoadedPipeline; params: Params; start: StageConfig; onSaved: () => void }) {
  const pipeline = file.pipeline;
  // A profile drawer save brings the new config, so each button resolves against what config.yaml now says.
  const [config, setConfig] = useState(start);
  const [draft, setDraft] = useState(() => draftOf(pipeline, file.reuse));
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [breaking, setBreaking] = useState<Breaking | null>(null);
  const [focus, setFocus] = useState<Focus | null>(null);
  // The Phase boxes folded, by DraftPhase id; the view's own, never saved.
  const [folded, setFolded] = useState<number[]>([]);
  const form = useRef<HTMLFormElement>(null);

  useEffect(() => {
    if (!focus) return;
    const at = draft.cards.findIndex((c) => c.id === focus.id);
    const scope = focus.id === null ? form.current : form.current?.querySelectorAll(".rail > .stage")[at];
    scope?.querySelector<HTMLElement>(focus.selector)?.focus();
    setFocus(null);
  }, [focus, draft.cards]);

  const edit = (change: (d: PipelineDraft) => PipelineDraft) => {
    setDraft(change);
    setDirty(true);
  };
  const editCards = (change: (cards: Card[]) => Card[]) => edit((d) => ({ ...d, cards: change(d.cards) }));
  const editStage = (id: number, change: Partial<RunnerDraft> | Partial<ActionDraft>) =>
    editCards((cards) => cards.map((c) => (c.id === id ? ({ ...c, draft: { ...c.draft, ...change } } as Card) : c)));
  const setOpen = (open: (c: Card) => boolean) => setDraft((d) => ({ ...d, cards: d.cards.map((c) => ({ ...c, open: open(c) })) }));
  const allOpen = draft.cards.every((c) => c.open);

  const submit = async (ev: FormEvent) => {
    ev.preventDefault();
    showNotice("");
    let patch;
    try {
      checkPhases(draft, file.name);
      patch = pipelinePatch(pipeline, draft, params);
    } catch (error) {
      if (!(error instanceof FieldError)) throw error;
      showNotice(error.message);
      const card = error.stage === null ? null : draft.cards[error.stage]!.id;
      if (card !== null) setOpen((c) => c.open || c.id === card);
      const at = error.stage;
      // A folded box opens to show the field.
      if (at !== null) setFolded((f) => f.filter((id) => !spans.some((s) => s.id === id && s.first <= at && at <= s.last)));
      setFocus({ id: card, selector: `[name="${error.field}"]` });
      return;
    }
    if (!Object.keys(patch).length) {
      showNotice("nothing changed");
      return;
    }
    await send(patch, false);
  };

  // A save that would stop other Pipelines loading asks first, and goes again confirmed (LASSO-219).
  const send = async (patch: object, confirm: boolean) => {
    setBreaking(null);
    setBusy(true);
    try {
      await api<PipelineFile>("/api/pipelines/" + encodeURIComponent(file.name) + confirmQuery(confirm), { method: "PATCH", body: JSON.stringify(patch) });
      showNotice("saved " + file.name);
      onSaved();
    } catch (error) {
      const breaks = confirm ? null : wouldBreak(error);
      if (breaks) setBreaking({ message: breaks, go: () => void send(patch, true) });
      else showNotice(message(error));
      setBusy(false);
    }
  };

  const names = Object.keys(config.profiles).sort();
  // A profile config lacks stays pickable, so the dropdown shows what the file names.
  const choices = draft.profile && !names.includes(draft.profile) ? [draft.profile, ...names] : names;
  const spendDefault = config.budget.spend;
  const kept = draft.cards.filter((c) => !c.removed).length;
  const spans = phaseSpans(draft);
  const nameErrors = phaseErrors(draft, file.name);
  let station = 0;

  // One Stage card and the + after it; `i` is its place among all the cards.
  const stageCard = (card: Card, i: number) => {
    const label = card.stage.name || "the new Stage";
    // The Pipelines that copy this Stage (LASSO-220), so an edit here is known to reach them.
    const takers = card.fresh ? [] : (file.reusedBy ?? []).filter((r) => r.stages.includes(card.stage.name)).map((r) => r.pipeline);
    const reused = card.reused;
    const changed = changedFields(card, params);
    // ✕ skips a Stage in its include, removes a use entry, or removes an own Stage (LASSO-222).
    const goes = reused?.origin.how === "include" ? "skipped" : "removed";
    // At a box's edge ↑/↓ move the boundary round the Stage instead (LASSO-289), so it joins the Phase over it.
    const intoAbove = spans.findIndex((sp, k) => k > 0 && sp.first === i);
    const intoBelow = spans.findIndex((sp, k) => k > 0 && sp.first === i + 1);
    const upRefused = moveRefusal(draft, card.id, -1);
    const downRefused = moveRefusal(draft, card.id, 1);
    const phaseName = (k: number) => spans[k]!.name.trim() || "the unnamed Phase";
    const upTitle = upRefused ?? (intoAbove > 0 ? `move this Stage into ${phaseName(intoAbove - 1)}, keeping its place` : "run this Stage earlier");
    const downTitle = downRefused ?? (intoBelow > 0 ? `move this Stage into ${phaseName(intoBelow)}, keeping its place` : "run this Stage later");
    const removeTitle = card.removed ? (reused?.skipped ? "copy this Stage again" : "keep this Stage") : kept === 1 ? "a Pipeline keeps at least one Stage" : card.fresh ? "drop this new Stage" : reused?.origin.how === "include" ? `skip this Stage of ${reused.origin.pipeline} on Save` : reused ? "remove this use on Save" : "remove this Stage on Save";
    const tools = (
      <>
        {reused && (
          <span className="reuse-tag" data-role="reuse-tag" title={`${reused.origin.how} ${reused.origin.pipeline}.${reused.origin.stage}`}>
            {(reused.origin.how === "use" ? "use " : "from ") + reused.origin.pipeline}
          </span>
        )}
        {changed.length > 0 && !card.removed && (
          <span className="reuse-changed" data-role="changed-count">
            {changed.length + " changed"}
          </span>
        )}
        {takers.length > 0 && (
          <span className="reused-by" data-role="reused-by" title={`Reused by ${takers.join(", ")}`}>
            {"↗ " + takers.join(", ")}
          </span>
        )}
        <span className="removed-note">{reused?.skipped ? "skipped from " + reused.origin.pipeline : goes + " on Save"}</span>
        <span className="tools">
          <button type="button" className="sm" data-role="move-up" title={upTitle} disabled={!!upRefused} aria-label={`move ${label} up`} style={i === 0 ? { visibility: "hidden" } : undefined} onClick={() => edit((d) => moveDraftStage(d, card.id, -1))}>
            ↑
          </button>
          <button type="button" className="sm" data-role="move-down" title={downTitle} disabled={!!downRefused} aria-label={`move ${label} down`} style={i === draft.cards.length - 1 ? { visibility: "hidden" } : undefined} onClick={() => edit((d) => moveDraftStage(d, card.id, 1))}>
            ↓
          </button>
          <button
            type="button"
            className="sm"
            data-role="remove-stage"
            aria-label={card.removed ? undefined : `remove ${label}`}
            title={removeTitle}
            disabled={!card.removed && kept === 1}
            onClick={() => edit((d) => removeDraftStage(d, card.id))}
          >
            {card.removed ? (reused?.skipped ? "Keep" : "Undo") : "✕"}
          </button>
        </span>
      </>
    );
    const shared = {
      card,
      station: card.removed ? "" : String(++station),
      tools,
      hint: hintsFor(card, changed, (change) => editStage(card.id, change)),
      onToggle: () => setOpen((c) => (c.id === card.id ? !c.open : c.open)),
    };
    return (
      <Fragment key={card.id}>
        {card.draft.kind === "wait" ? (
          <WaitCard {...shared} />
        ) : card.draft.kind === "action" ? (
          <ActionCard {...shared} draft={card.draft} params={params} onEdit={(change) => editStage(card.id, change)} />
        ) : (
          <RunnerCard {...shared} draft={card.draft} params={params} pipeline={file.name} pipelineProfile={draft.profile || null} config={config} onConfig={setConfig} onEdit={(change) => editStage(card.id, change)} />
        )}
        <AddStage
          after={label}
          onAdd={(kind) => {
            const next = addDraftStage(draft, card.id, kind);
            edit(() => next);
            setFocus({ id: next.cards[i + 1]!.id, selector: ".stage-fields input, .stage-fields select" });
          }}
        />
        {canSplit(draft, i + 1) && (
          <div className="phase-split">
            <button type="button" className="sm quiet" data-role="phase-split" title="start a new Phase at the Stage below" aria-label={`split here: a new Phase from ${stageTitle(draft.cards[i + 1]!)}`} onClick={() => edit((d) => splitPhase(d, i + 1))}>
              ✂ Split here
            </button>
          </div>
        )}
      </Fragment>
    );
  };

  return (
    <form ref={form} className={dirty ? "pipe-form dirty" : "pipe-form"} data-role="pipeline-fields" onSubmit={submit}>
      <section className="sheet pipe-settings">
        <h3>Pipeline settings</h3>
        <p className="about">Defaults for every Stage below. A Stage can pick its own Agent Profile.</p>
        <div className="fields">
          <Field label="Agent Profile">
            <select name="profile" data-role="pipeline-profile" value={draft.profile} onChange={(ev) => edit((d) => ({ ...d, profile: ev.target.value }))}>
              <option value="">{`config default (${config.default_profile || "none"})`}</option>
              {choices.map((r) => (
                <option key={r} value={r}>
                  {names.includes(r) ? r : r + " (not in config.yaml)"}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Spend limit per Ticket (USD)">
            <input name="spend" value={draft.spend} placeholder={spendDefault === undefined ? "global default" : `global default (${spendDefault})`} onChange={(ev) => edit((d) => ({ ...d, spend: ev.target.value }))} />
          </Field>
        </div>
      </section>
      <StagesHead allOpen={allOpen} onExpand={() => setOpen(() => !allOpen)} />
      <div className={spans.length ? "phase-boxes" : "rail"} data-role="stage-list">
        {spans.length
          ? spans.map((span, k) => {
              const cards = draft.cards.slice(span.first, span.last + 1);
              const shown = cards.filter((c) => !c.removed);
              const shut = folded.includes(span.id);
              const next = spans[k + 1];
              return (
                <PhaseBox
                  key={span.id}
                  name={span.name}
                  count={shown.length}
                  through={shown.length ? stageTitle(shown[shown.length - 1]!) : ""}
                  dots={shown.map((c) => ({ kind: cardKind(c), name: stageTitle(c) }))}
                  folded={shut}
                  onFold={() => setFolded((f) => (shut ? f.filter((x) => x !== span.id) : [...f, span.id]))}
                  rename={{ field: `phase-name-${k}`, onRename: (name) => edit((d) => renamePhase(d, k, name)) }}
                  error={nameErrors[k]}
                  actions={
                    next ? (
                      <button type="button" className="sm quiet" data-role="phase-merge" title={`${next.name.trim() || "the next Phase"}'s Stages join ${span.name.trim() || "this Phase"}`} onClick={() => edit((d) => mergePhase(d, k))}>
                        {"Merge with " + (next.name.trim() || "next")}
                      </button>
                    ) : spans.length === 1 ? (
                      <button type="button" className="sm quiet" data-role="phase-remove" title="go back to no phases:" onClick={() => edit(ungroupPhases)}>
                        Remove Phases
                      </button>
                    ) : null
                  }
                >
                  {cards.map((card, j) => stageCard(card, span.first + j))}
                </PhaseBox>
              );
            })
          : draft.cards.map(stageCard)}
      </div>
      {!spans.length && (
        <button type="button" className="sm phase-group" data-role="phase-group" title="make one Phase over every Stage, to split and name" onClick={() => edit(groupPhases)}>
          + Group Stages into Phases
        </button>
      )}
      {breaking && <BreakConfirm breaking={breaking} action="Save anyway" onCancel={() => setBreaking(null)} />}
      <div className="savebar">
        <button className={busy ? "primary busy" : "primary"} type="submit" disabled={busy}>
          Save changes
        </button>
        <span className="state">{dirty ? "Unsaved changes" : "No unsaved changes"}</span>
        <span className="why">Blank fields fall back to their defaults. Added, moved and removed Stages and Phase changes apply on Save.</span>
      </div>
    </form>
  );
}

/** "+" after each Stage asks which kind first, then adds a blank one there. */
function AddStage({ after, onAdd }: { after: string; onAdd: (kind: "runner" | "action") => void }) {
  const [choosing, setChoosing] = useState(false);
  const add = (kind: "runner" | "action") => {
    setChoosing(false);
    onAdd(kind);
  };
  return (
    <div className="add-stage">
      {choosing ? (
        <>
          <button type="button" className="sm add-k" data-role="add-runner" onClick={() => add("runner")}>
            + Runner Stage
          </button>
          <button type="button" className="sm add-k" data-role="add-action" onClick={() => add("action")}>
            + Action Stage
          </button>
          <button type="button" className="sm quiet" data-role="add-cancel" title="add nothing" onClick={() => setChoosing(false)}>
            Cancel
          </button>
        </>
      ) : (
        <button type="button" data-role="add-stage" title="add a Stage here" aria-label={`add a Stage after ${after}`} onClick={() => setChoosing(true)}>
          +
        </button>
      )}
    </div>
  );
}

interface CardProps {
  card: Card;
  station: string;
  tools: ReactNode;
  /** What shows under a field: for a copied Stage, the source's value or that it changed. */
  hint: Hint;
  onToggle: () => void;
}

/** The kind a card is drawn as, for its station and its dot in a folded Phase box. */
const cardKind = (card: Card): StageKind => (card.draft.kind === "runner" ? (card.draft.human ? "human" : "runner") : card.draft.kind);

const stageClass = (card: Card) => [card.fresh && "fresh", card.removed && "removed", card.reused && "reused", card.removed && card.reused?.skipped && "skipped"].filter(Boolean).join(" ");

/** A wait Stage, shown as written: the form moves and removes it, and its fields are edited as text (LASSO-195). */
function WaitCard({ card, station, tools, onToggle }: CardProps) {
  const s = card.stage;
  if (s.kind !== "wait") throw new Error("a wait card needs a wait Stage");
  const params = Object.entries(s.waitWith);
  return (
    <RailStage kind="wait" station={station} name={s.name} summary={"Watches " + s.wait} peek="" open={card.open} onToggle={onToggle} className={stageClass(card)} role="wait-stage" tools={tools}>
      <div className="fields">
        <p className="why">{"Watches " + s.wait + (params.length ? " with " + params.map(([k, v]) => k + ": " + v).join(", ") : "") + (s.budget.wallTime ? ", for up to " + s.budget.wallTime : "") + (s.advance ? "" : ", then holds") + ". Edit it as text."}</p>
      </div>
    </RailStage>
  );
}

/** An Action Stage: the Action picked from config, and one field per param it takes. */
function ActionCard({ card, station, tools, hint, onToggle, draft, params, onEdit }: CardProps & { draft: ActionDraft; params: Params; onEdit: (change: Partial<ActionDraft>) => void }) {
  const s = card.stage;
  if (s.kind !== "action") throw new Error("an Action card needs an Action Stage");
  // A Stage naming an Action config lacks keeps it pickable, and its own params.
  const names = Object.keys(params).sort();
  if (s.action && !names.includes(s.action)) names.unshift(s.action);
  const keys = actionKeys(s, draft.action, params);
  const summary = [draft.action || "no Action picked", ...keys.map((key) => key + ": " + ((draft.with[key] ?? "").trim() || "(blank)"))].join(", ");
  return (
    <RailStage kind="action" station={station} name={stageTitle(card)} summary={summary} peek="" open={card.open} onToggle={onToggle} className={stageClass(card)} role="action-stage" tools={tools}>
      <div className="fields">
        <Field label="Action" note={hint("action")}>
          <select name="action" value={draft.action} onChange={(ev) => onEdit({ action: ev.target.value })}>
            {!s.action && <option value="">pick one</option>}
            {names.map((name) => (
              <option key={name} value={name}>
                {name === s.action && !params[name] ? name + " (not in config.yaml)" : name}
              </option>
            ))}
          </select>
        </Field>
        {keys.map((key) => (
          <Field key={key} label={key} note={hint("with." + key)}>
            <input name={key} value={draft.with[key] ?? ""} placeholder="required" onChange={(ev) => onEdit({ with: { ...draft.with, [key]: ev.target.value } })} />
          </Field>
        ))}
        {!names.length && <div className="why">config.yaml defines no Actions yet; add one under actions: to run it here</div>}
      </div>
    </RailStage>
  );
}

interface RunnerCardProps extends CardProps {
  draft: RunnerDraft;
  params: Params;
  pipeline: string;
  /** The Pipeline dropdown's choice, which a Stage naming no profile inherits. */
  pipelineProfile: string | null;
  config: StageConfig;
  onConfig: (config: Config) => void;
  onEdit: (change: Partial<RunnerDraft>) => void;
}

/** A Runner or Human Stage: its task, how it runs, when it is done, and its limits. */
function RunnerCard({ card, station, tools, hint, onToggle, draft, params, pipeline, pipelineProfile, config, onConfig, onEdit }: RunnerCardProps) {
  const byDefault = (v: number | string | undefined) => (v === undefined ? "default" : `default (${v})`);
  // The closed card's line: who runs it, what it leaves behind, and anything unusual about how it moves on.
  const v = stageProfileView(draft.profile, pipelineProfile, config);
  const bits = [v.name || "no profile", draft.artifact ? "leaves " + artifactSummary(draft) : "no artifact"];
  if (draft.repeat) bits.push("repeats on Feedback");
  if (!draft.advance) bits.push("waits for Start");
  const text = (name: "name" | "skills" | "rounds" | "attempts" | "wallTime", placeholder: string) => (
    <input name={name} value={draft[name]} placeholder={placeholder} onChange={(ev) => onEdit({ [name]: ev.target.value })} />
  );
  return (
    <RailStage kind={draft.human ? "human" : "runner"} station={station} name={stageTitle(card)} summary={bits.join(", ")} peek={firstLine(draft.prompt)} open={card.open} onToggle={onToggle} className={stageClass(card)} tools={tools}>
      <Group title="Task">
        <Field label="Name" note={hint("name")}>{text("name", "implement")}</Field>
        <Field label="Skills" note={hint("skills")}>{text("skills", "grilling, to-spec")}</Field>
        <Field label="Prompt" wide note={hint("prompt")}>
          <textarea name="prompt" placeholder="What the agent should do in this Stage" value={draft.prompt} onChange={(ev) => onEdit({ prompt: ev.target.value })} />
        </Field>
      </Group>
      <Group title="Runs as">
        <Field label="Agent Profile" wide note={hint("profile")}>
          <StageProfileButton card={card} draft={draft} pipeline={pipeline} pipelineProfile={pipelineProfile} config={config} onConfig={onConfig} onPick={(profile) => onEdit({ profile })} />
        </Field>
        <Check label="Human Stage: opens a terminal for you to work in" name="human" on={draft.human} note={hint("human")} onChange={(human) => onEdit({ human })} />
      </Group>
      <Group title="Done when">
        <ArtifactPicker card={card} draft={draft} params={params} note={hint("artifact")} onEdit={onEdit} />
        <Check label="Move to the next Stage on its own" name="advance" on={draft.advance} note={hint("advance")} onChange={(advance) => onEdit({ advance })} />
        <Check label="Repeat on Feedback until the artifact is met" name="repeat" on={draft.repeat} note={hint("repeat")} onChange={(repeat) => onEdit({ repeat })} />
      </Group>
      <Group title="Limits">
        <Field label="Feedback rounds" note={hint("rounds")}>{text("rounds", byDefault(config.budget.rounds))}</Field>
        <Field label="Attempts" note={hint("attempts")}>{text("attempts", byDefault(config.budget.attempts))}</Field>
        <Field label="Time per Session" note={hint("wallTime")}>{text("wallTime", byDefault(config.budget.wallTime))}</Field>
      </Group>
    </RailStage>
  );
}

function artifactSummary(draft: RunnerDraft): string {
  if (draft.artifact === "file") return "file " + (draft.artifactPath.trim() || "(no path)");
  return draft.artifact;
}

/**
 * A Runner Stage's Artifact: the built-ins, a file, or one of config's Actions as a check, with a field per param
 * it takes. An Artifact the Stage was saved with that the picker lacks stays pickable.
 */
function ArtifactPicker({ card, draft, params, note, onEdit }: { card: Card; draft: RunnerDraft; params: Params; note?: ReactNode; onEdit: (change: Partial<RunnerDraft>) => void }) {
  const s = card.stage;
  if (s.kind !== "runner") throw new Error("an Artifact picker needs a Runner Stage");
  const actions = Object.keys(params).sort().map((name) => "action " + name);
  const known = new Set<string>(["", "file", ...ARTIFACTS, ...actions]);
  const saved = draft.artifact === "file" ? null : s.artifact;
  const extra = saved && !known.has(saved) ? saved : null;
  const keys = artifactKeys(s, draft.artifact, params);
  return (
    <>
      <Field label="Artifact" wide note={note}>
        <select name="artifact" value={draft.artifact} onChange={(ev) => onEdit({ artifact: ev.target.value })}>
          <option value="">none</option>
          {extra && <option value={extra}>{checkAction(extra) ? extra + " (not in config.yaml)" : extra}</option>}
          <optgroup label="Built in">
            {ARTIFACTS.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
            <option value="file">file in the worktree</option>
          </optgroup>
          {actions.length > 0 && (
            <optgroup label="Check Actions">
              {actions.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </optgroup>
          )}
        </select>
      </Field>
      {draft.artifact === "file" && (
        <Field label="Path">
          <input name="artifactPath" value={draft.artifactPath} placeholder="NOTES.md" onChange={(ev) => onEdit({ artifactPath: ev.target.value })} />
        </Field>
      )}
      {keys.map((key) => (
        <Field key={key} label={key}>
          <input name={"artifact." + key} value={draft.artifactWith[key] ?? ""} placeholder="required" onChange={(ev) => onEdit({ artifactWith: { ...draft.artifactWith, [key]: ev.target.value } })} />
        </Field>
      ))}
    </>
  );
}

/**
 * A Runner Stage's profile: a button naming what it runs ("inherit → <profile>" when it names none) over each
 * mode's resolved line. It opens the profile drawer, which edits profiles at once; "Use <profile> for <stage>" and
 * "Inherit instead" only change this card, and the Pipeline's Save writes them, like every other field here.
 * The Pipeline editor has no repo, so what it shows resolves against the global profiles and default_profile.
 */
function StageProfileButton({ card, draft, pipeline, pipelineProfile, config, onConfig, onPick }: { card: Card; draft: RunnerDraft; pipeline: string; pipelineProfile: string | null; config: StageConfig; onConfig: (config: Config) => void; onPick: (profile: string | null) => void }) {
  const v = stageProfileView(draft.profile, pipelineProfile, config);
  const saved = card.stage.kind === "runner" ? card.stage.profile : null;
  const open = () => {
    const stage = draft.name.trim() || "the new Stage";
    // The drawer asks before dropping unsaved profile edits, and closes once a choice is made.
    openProfileDrawer(v.name, {
      context: `Stage ${stage} of Pipeline ${pipeline}`,
      extra: (name) => ({
        role: "stage-profile-choice",
        why: "sets this Stage in the editor; the Pipeline's Save writes it",
        choices: [
          { role: "profile-use", primary: true, label: `Use ${name} for ${stage}`, act: () => onPick(name) },
          { role: "profile-inherit", label: "Inherit instead", act: () => onPick(null) },
        ],
      }),
      onChange: onConfig,
    });
  };
  return (
    <ProfileButton
      label={v.label + "  ✎" + (draft.profile !== saved ? "  (unsaved)" : "")}
      headless={v.headless}
      human={v.human}
      role="stage-profile"
      title="resolved from config.yaml's global profiles; a repo's own default_profile or override may differ"
      onClick={open}
    />
  );
}
