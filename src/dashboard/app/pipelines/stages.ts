import type { ActionListing, PipelineView, ReuseRow, StageFields } from "../../../api/views.ts";
import type { PipelinePatch } from "../../../pipeline/files.ts";
import type { Phase } from "../../../pipeline/phases.ts";

type RunnerFields = Extract<StageFields, { kind: "runner" }>;
type ActionFields = Extract<StageFields, { kind: "action" }>;

/** A Runner Stage as typed: each text field its raw string, each checkbox as ticked, and the profile its button chose. */
export interface RunnerDraft {
  kind: "runner";
  name: string;
  prompt: string;
  skills: string;
  profile: string | null;
  /** The Artifact picked: blank for none, a built-in's name, `file`, or `action <name>`. */
  artifact: string;
  /** A `file` Artifact's path. */
  artifactPath: string;
  /** A check Action's params as typed, kept when another Action is picked. */
  artifactWith: Record<string, string>;
  human: boolean;
  advance: boolean;
  repeat: boolean;
  rounds: string;
  attempts: string;
  wallTime: string;
}

/** An Action Stage as typed: the Action picked, and every param typed so far, kept when another Action is picked. */
export interface ActionDraft {
  kind: "action";
  action: string;
  with: Record<string, string>;
}

/** A wait Stage: shown, moved and removed by the form, but its fields are edited in the file's text. */
export interface WaitDraft {
  kind: "wait";
}

export type StageDraft = RunnerDraft | ActionDraft | WaitDraft;

/** Where a copied Stage came from, and the source's own fields, which its unchanged fields show (LASSO-222). */
export interface Reused {
  origin: NonNullable<ReuseRow["origin"]>;
  source: StageFields;
  /** Skipped by its include when the editor opened. */
  skipped: boolean;
}

/** One Stage card: the Stage it started as, what it holds now, and whether it is new, removed on Save, or open. */
export interface Card {
  id: number;
  stage: StageFields;
  draft: StageDraft;
  fresh: boolean;
  removed: boolean;
  open: boolean;
  /** Set for a Stage copied from another Pipeline. */
  reused?: Reused;
}

/**
 * A Phase in the editor: a boundary in the card list (LASSO-280). It runs from the card at `at` up to the next
 * Phase's; Save writes `from:` as the name of the first kept Stage there.
 */
export interface DraftPhase {
  /** Fixed for the draft's life, so a box keeps its fold through a rename, split or merge. */
  id: number;
  name: string;
  /** The index in `cards` of its first card; the first Phase's is always 0. */
  at: number;
}

/** The Pipeline editor as typed: its settings, its Stages in the order they will be saved, and its Phases. */
export interface PipelineDraft {
  /** The profile dropdown; blank leaves the Stages to default_profile. */
  profile: string;
  spend: string;
  cards: Card[];
  /** In card order; empty when the Pipeline has no Phases. */
  phases: DraftPhase[];
}

/** Each configured Action's params, by name. */
export type Params = Record<string, string[]>;

/** What a new Stage starts as: every field at its default. */
export const BLANK_STAGE: RunnerFields = { kind: "runner", name: "", label: "", prompt: null, skills: [], profile: null, human: false, advance: true, artifact: null, repeat: null, budget: {} };
export const BLANK_ACTION: ActionFields = { kind: "action", name: "", label: "", action: "", with: {} };

/** A field that does not hold what it must; nothing is sent until it does. `stage` is its card's place, null for the Pipeline's. */
export class FieldError extends Error {
  readonly stage: number | null;
  readonly field: string;

  constructor(stage: number | null, field: string, message: string) {
    super(message);
    this.stage = stage;
    this.field = field;
  }
}

/** Each configured Action's params, by name; a global one stands ahead of a repo's own of the same name. */
export function paramsOf(actions: ActionListing[]): Params {
  const params: Params = {};
  for (const a of actions) params[a.name] ??= a.params;
  return params;
}

/** The params a check Action Artifact shows: config's, or for the Action the Stage was saved with and config lacks, its own. */
export function artifactKeys(stage: RunnerFields, artifact: string, params: Params): string[] {
  const action = checkAction(artifact);
  if (action === null) return [];
  return params[action] ?? (artifact === stage.artifact ? Object.keys(stage.artifactWith ?? {}) : []);
}

/** The Action an `action <name>` Artifact names, or null. */
export function checkAction(artifact: string): string | null {
  return /^action\s+(\S+)$/.exec(artifact)?.[1] ?? null;
}

/** The params an Action Stage shows for `action`: config's, or for the Action the Stage was saved with and config lacks, its own. */
export function actionKeys(stage: ActionFields, action: string, params: Params): string[] {
  return params[action] ?? (action === stage.action ? Object.keys(stage.with) : []);
}

export function stageDraft(s: StageFields): StageDraft {
  if (s.kind === "action") return { kind: "action", action: s.action, with: { ...s.with } };
  if (s.kind === "wait") return { kind: "wait" };
  const text = (v: number | string | undefined) => (v === undefined ? "" : String(v));
  return {
    kind: "runner",
    name: s.name,
    prompt: s.prompt ?? "",
    skills: s.skills.join(", "),
    profile: s.profile,
    ...artifactDraft(s),
    human: s.human,
    advance: s.advance,
    repeat: s.repeat === "feedback",
    rounds: text(s.budget.rounds),
    attempts: text(s.budget.attempts),
    wallTime: s.budget.wallTime ?? "",
  };
}

// A `file <path>` Artifact picks `file` and fills its path; any other is picked as written.
function artifactDraft(s: RunnerFields): Pick<RunnerDraft, "artifact" | "artifactPath" | "artifactWith"> {
  const file = /^file\s+(\S+)$/.exec(s.artifact ?? "");
  return { artifact: file ? "file" : (s.artifact ?? ""), artifactPath: file?.[1] ?? "", artifactWith: { ...s.artifactWith } };
}

/**
 * What a Runner Stage's Artifact saves as: null for none, `file <path>`, a name, `action <name>` for a check Action
 * with no params, or `{ action, with }` with them. A blank path or param is refused.
 */
function artifactValue(s: RunnerFields, d: RunnerDraft, params: Params, at: number): string | { action: string; with: Record<string, string> } | null {
  if (!d.artifact) return null;
  if (d.artifact === "file") {
    const file = d.artifactPath.trim();
    if (!file) throw new FieldError(at, "artifactPath", "a file Artifact needs a path");
    return "file " + file;
  }
  const keys = artifactKeys(s, d.artifact, params);
  if (!keys.length) return d.artifact;
  const values: Record<string, string> = {};
  for (const key of keys) {
    values[key] = (d.artifactWith[key] ?? "").trim();
    if (!values[key]) throw new FieldError(at, "artifact." + key, `${d.artifact} needs ${key}`);
  }
  return { action: checkAction(d.artifact)!, with: values };
}

/** A Runner Stage's Artifact as saved, in the shape artifactValue gives. */
function savedArtifact(s: RunnerFields): string | { action: string; with: Record<string, string> } | null {
  const action = s.artifact ? checkAction(s.artifact) : null;
  return action && s.artifactWith && Object.keys(s.artifactWith).length ? { action, with: s.artifactWith } : s.artifact;
}

let ids = 0;

/** A card for `stage`; a new one opens ready to fill in, a saved one starts closed to its one line. */
export function cardOf(stage: StageFields, fresh = false): Card {
  return { id: ++ids, stage, draft: stageDraft(stage), fresh, removed: false, open: fresh };
}

/** The editor's start: a reusing Pipeline lists its reuse rows, each skipped one as removed until kept; any other its Stages. */
export function draftOf(pipeline: PipelineView, reuse: ReuseRow[] | null = null): PipelineDraft {
  const cards = reuse
    ? reuse.map((r): Card => ({ ...cardOf(r.stage), removed: r.skipped, ...(r.origin && r.source ? { reused: { origin: r.origin, source: r.source, skipped: r.skipped } } : {}) }))
    : pipeline.stages.map((s) => cardOf(s));
  return { profile: pipeline.profile ?? "", spend: pipeline.budget.spend === undefined ? "" : String(pipeline.budget.spend), cards, phases: phasesAt(pipeline.phases ?? [], cards) };
}

/** Each Phase's boundary: the card its from: Stage is. One whose Stage is missing is left out. */
function phasesAt(phases: Phase[], cards: Card[]): DraftPhase[] {
  const at = phases.flatMap((p) => {
    const i = cards.findIndex((c) => !c.removed && c.stage.name === p.from);
    return i < 0 ? [] : [{ id: ++ids, name: p.name, at: i }];
  });
  return tidyPhases(at, cards);
}

/**
 * Phases in order, each holding a kept Stage, the first starting at the first card. A Phase left with none goes and
 * its cards join the Phase before, or the next for the first (LASSO-289).
 */
function tidyPhases(phases: DraftPhase[], cards: Card[]): DraftPhase[] {
  const sorted = [...phases].sort((a, b) => a.at - b.at);
  const end = (list: DraftPhase[], i: number) => (list[i + 1]?.at ?? cards.length) - 1;
  const runs = sorted.filter((p, i) => p.at < cards.length && end(sorted, i) >= p.at);
  const kept = runs.filter((p, i) => holdsKept(cards, p.at, end(runs, i)));
  return kept.map((p, i) => (i === 0 && p.at !== 0 ? { ...p, at: 0 } : p));
}

/** One box of the editor: a Phase's name and the cards it holds, by index in `cards`. */
export interface PhaseSpan {
  id: number;
  name: string;
  first: number;
  last: number;
}

/** The draft's Phases as runs of cards; empty when it has none. */
export function phaseSpans(draft: PipelineDraft): PhaseSpan[] {
  return draft.phases.map((p, i) => ({ id: p.id, name: p.name, first: p.at, last: (draft.phases[i + 1]?.at ?? draft.cards.length) - 1 }));
}

/** The name a card's Stage saves under, as from: names it. */
function savedName(card: Card): string {
  if (card.draft.kind === "runner") return card.draft.name.trim();
  return card.stage.name || (card.draft.kind === "action" ? card.draft.action : "");
}

/** The phases: list Save writes: each Phase from its first kept Stage. A Phase whose Stages are all removed goes. */
export function savedPhases(draft: PipelineDraft): Phase[] {
  return phaseSpans(draft).flatMap((span) => {
    const first = draft.cards.slice(span.first, span.last + 1).find((c) => !c.removed);
    return first ? [{ name: span.name.trim(), from: savedName(first) }] : [];
  });
}

/** Whether cards `first` to `last` hold a Stage that is kept, so a Phase over them has something to show. */
const holdsKept = (cards: Card[], first: number, last: number) => cards.slice(first, last + 1).some((c) => !c.removed);

/** "Phase n" for a new Phase at place `k` among them, counting on past names taken. */
function placeholder(phases: DraftPhase[], k: number): string {
  let n = k + 1;
  while (phases.some((p) => p.name.trim() === `Phase ${n}`)) n++;
  return `Phase ${n}`;
}

/** The draft grouped into one Phase over every Stage (LASSO-288). */
export function groupPhases(draft: PipelineDraft): PipelineDraft {
  return draft.phases.length ? draft : { ...draft, phases: [{ id: ++ids, name: "Phase 1", at: 0 }] };
}

/** The draft with no Phases: "Remove Phases". */
export function ungroupPhases(draft: PipelineDraft): PipelineDraft {
  return { ...draft, phases: [] };
}

/** Whether a new Phase can start at card `at`: inside a box, not at its top, with a kept Stage on each side. */
export function canSplit(draft: PipelineDraft, at: number): boolean {
  const span = phaseSpans(draft).find((s) => s.first < at && at <= s.last);
  return !!span && holdsKept(draft.cards, span.first, at - 1) && holdsKept(draft.cards, at, span.last);
}

/** The draft with a new Phase, named "Phase n", starting at card `at`; the box it was in keeps the cards above. */
export function splitPhase(draft: PipelineDraft, at: number): PipelineDraft {
  if (!canSplit(draft, at)) return draft;
  const k = draft.phases.filter((p) => p.at < at).length;
  const phases = [...draft.phases];
  phases.splice(k, 0, { id: ++ids, name: placeholder(draft.phases, k), at });
  return { ...draft, phases };
}

/** The draft with Phase `k` renamed; checked on Save, not here. */
export function renamePhase(draft: PipelineDraft, k: number, name: string): PipelineDraft {
  return { ...draft, phases: draft.phases.map((p, i) => (i === k ? { ...p, name } : p)) };
}

/** The draft without Phase `k`: its Stages join the Phase before, or the next for the first. */
export function removePhase(draft: PipelineDraft, k: number): PipelineDraft {
  return { ...draft, phases: tidyPhases(draft.phases.filter((_, i) => i !== k), draft.cards) };
}

/** The draft with Phase `k + 1` merged into Phase `k`: "Merge with <next>". */
export function mergePhase(draft: PipelineDraft, k: number): PipelineDraft {
  return k + 1 < draft.phases.length ? removePhase(draft, k + 1) : draft;
}

/**
 * What loading would refuse in each Phase's name, worded as the loader words it (src/pipeline/load.ts), or null;
 * `pipeline` is the Pipeline's name. A name used twice is marked on each Phase that has it.
 */
export function phaseErrors(draft: PipelineDraft, pipeline: string): Array<string | null> {
  const names = draft.phases.map((p) => p.name.trim());
  return names.map((name, k) => {
    if (!name) return `Pipeline ${pipeline} phase ${k + 1} needs a name`;
    if (names.filter((n) => n === name).length > 1) return `Pipeline ${pipeline} has two Phases named ${name}`;
    return null;
  });
}

/**
 * Throws a FieldError for the name loading would refuse first, a missing one before a twice-used one as the loader
 * checks them; its field is `phase-name-<k>`.
 */
export function checkPhases(draft: PipelineDraft, pipeline: string): void {
  const errors = phaseErrors(draft, pipeline);
  const blank = draft.phases.findIndex((p) => !p.name.trim());
  const k = blank >= 0 ? blank : errors.findIndex((e) => e !== null);
  if (k >= 0) throw new FieldError(null, `phase-name-${k}`, errors[k]!);
}

/** The draft with a new blank Stage of `kind` after card `after`, in that card's Phase. */
export function addDraftStage(draft: PipelineDraft, after: number, kind: "runner" | "action"): PipelineDraft {
  const at = draft.cards.findIndex((c) => c.id === after);
  const cards = addStage(draft.cards, after, kind);
  return { ...draft, cards, phases: draft.phases.map((p) => (p.at > at ? { ...p, at: p.at + 1 } : p)) };
}

/** The Phase boundary a move of card `i` by `by` would cross: the Phase it starts, or the next one; -1 for none. */
function crossing(draft: PipelineDraft, i: number, by: -1 | 1): number {
  return draft.phases.findIndex((p) => p.at !== 0 && p.at === (by === -1 ? i : i + 1));
}

/**
 * Why card `id` can't move `by` places, or null when it can: a move across a Phase boundary that would leave the
 * Phase it leaves with no kept Stage (LASSO-289).
 */
export function moveRefusal(draft: PipelineDraft, id: number, by: -1 | 1): string | null {
  const i = draft.cards.findIndex((c) => c.id === id);
  const k = crossing(draft, i, by);
  if (k < 0) return null;
  const span = phaseSpans(draft)[by === -1 ? k : k - 1]!;
  const left = by === -1 ? holdsKept(draft.cards, i + 1, span.last) : holdsKept(draft.cards, span.first, i - 1);
  const name = span.name.trim() || "its Phase";
  return left ? null : `${name} would have no Stages left; merge it instead`;
}

/**
 * The draft with card `id` moved `by` places. Inside a Phase it swaps with its neighbour; at a Phase's edge the
 * Stage keeps its place and the boundary moves round it, so it joins the Phase before or after (LASSO-289).
 * Refused, unchanged, when that would empty a Phase.
 */
export function moveDraftStage(draft: PipelineDraft, id: number, by: -1 | 1): PipelineDraft {
  const i = draft.cards.findIndex((c) => c.id === id);
  if (i + by < 0 || i + by >= draft.cards.length) return draft;
  const k = crossing(draft, i, by);
  if (k < 0) return { ...draft, cards: moveStage(draft.cards, id, by) };
  if (moveRefusal(draft, id, by)) return draft;
  return { ...draft, phases: draft.phases.map((p, j) => (j === k ? { ...p, at: p.at - by } : p)) };
}

/**
 * The draft with card `id` removed or brought back. A new Stage goes at once and the boundaries after it close up; a
 * saved one stays as a removed card, and Save writes its Phase from the next kept Stage. A Phase left with no kept
 * Stage merges into the one before (LASSO-289).
 */
export function removeDraftStage(draft: PipelineDraft, id: number): PipelineDraft {
  const at = draft.cards.findIndex((c) => c.id === id);
  const cards = removeStage(draft.cards, id);
  const phases = cards.length === draft.cards.length ? draft.phases : draft.phases.map((p) => (p.at > at ? { ...p, at: p.at - 1 } : p));
  return { ...draft, cards, phases: tidyPhases(phases, cards) };
}

/** A copied Stage's fields that now differ from its source's, by the editor's field keys: `rounds`, `with.status`, and so on. */
export function changedFields(card: Card, params: Params): string[] {
  if (!card.reused) return [];
  let patch: Record<string, unknown>;
  try {
    patch = stagePatch({ ...card, stage: card.reused.source, fresh: false }, params, 0);
  } catch (error) {
    if (error instanceof FieldError) return [error.field.split(".")[0]!];
    throw error;
  }
  return Object.entries(patch).flatMap(([key, value]) => (key === "budget" ? Object.keys(value as object) : key === "with" ? Object.keys(value as object).map((k) => "with." + k) : [key]));
}

/** What a copied Stage's field holds in its source, as its hint says it. */
export function sourceValue(card: Card, field: string): string {
  const d = stageDraft(card.reused!.source);
  if (d.kind === "action") return field === "action" ? d.action : d.with[field.slice(5)] || "not set";
  if (d.kind !== "runner") return "";
  const on = (b: boolean) => (b ? "on" : "off");
  switch (field) {
    case "prompt":
      return firstLine(d.prompt) || "none";
    case "profile":
      return d.profile ?? "inherited";
    case "artifact":
      return d.artifact === "file" ? "file " + d.artifactPath : d.artifact || "none";
    case "human":
    case "advance":
    case "repeat":
      return on(d[field]);
    default:
      return String(d[field as keyof RunnerDraft] ?? "") || (field === "name" || field === "skills" ? "none" : "default");
  }
}

/** The draft change that puts `field` back to its source's value. */
export function resetField(card: Card, field: string): Partial<RunnerDraft> | Partial<ActionDraft> {
  const d = stageDraft(card.reused!.source);
  if (d.kind === "action") {
    if (field === "action") return { action: d.action, with: { ...d.with } };
    const key = field.slice(5);
    return { with: { ...(card.draft as ActionDraft).with, [key]: d.with[key] ?? "" } };
  }
  if (d.kind !== "runner") return {};
  if (field === "artifact") return { artifact: d.artifact, artifactPath: d.artifactPath, artifactWith: { ...d.artifactWith } };
  return { [field]: d[field as keyof RunnerDraft] } as Partial<RunnerDraft>;
}

const firstLine = (text: string) => text.split("\n").find((l) => l.trim()) ?? "";

/** `cards` with a new blank Stage of `kind` after the card `after`. */
export function addStage(cards: Card[], after: number, kind: "runner" | "action"): Card[] {
  const at = cards.findIndex((c) => c.id === after) + 1;
  return [...cards.slice(0, at), cardOf(kind === "runner" ? BLANK_STAGE : BLANK_ACTION, true), ...cards.slice(at)];
}

/** `cards` with card `id` moved `by` places, removed cards counting. */
export function moveStage(cards: Card[], id: number, by: -1 | 1): Card[] {
  const from = cards.findIndex((c) => c.id === id);
  const next = cards.filter((c) => c.id !== id);
  next.splice(from + by, 0, cards[from]!);
  return next;
}

/** A new Stage goes at once; a saved one is marked removed on Save, or brought back as it was. The last kept Stage stays. */
export function removeStage(cards: Card[], id: number): Card[] {
  const card = cards.find((c) => c.id === id)!;
  if (card.fresh) return cards.filter((c) => c.id !== id);
  if (!card.removed && cards.filter((c) => !c.removed).length === 1) return cards;
  return cards.map((c) => (c.id === id ? { ...c, removed: !c.removed } : c));
}

/** The name a closed card shows. */
export function stageTitle(card: Card): string {
  if (card.draft.kind === "action") return card.fresh ? "New Stage" : card.stage.name;
  if (card.draft.kind === "wait") return card.stage.name;
  return card.draft.name.trim() || "New Stage";
}

// A blank clears the key; a number field must hold a number.
function numberOrNull(raw: string, stage: number | null, field: string): number | null {
  const value = raw.trim();
  if (value === "") return null;
  if (!/^\d+(\.\d+)?$/.test(value)) throw new FieldError(stage, field, field + " must be a number");
  return Number(value);
}

// Empty mappings inside the patch go, so an untouched budget sends nothing.
function prune<T extends Record<string, unknown>>(patch: T): T {
  for (const [k, v] of Object.entries(patch)) {
    if (v && typeof v === "object" && !Array.isArray(v)) {
      prune(v as Record<string, unknown>);
      if (!Object.keys(v).length) delete patch[k];
    }
  }
  return patch;
}

/**
 * What one card sends: for a saved Stage only the fields that changed, a blank clearing its key; for a new one,
 * what it sets against a blank Stage, which goes in `order`. `at` is the card's place, for a FieldError.
 */
export function stagePatch(card: Card, params: Params, at: number): Record<string, unknown> {
  const { stage: s, draft: d } = card;
  if (s.kind === "wait" && d.kind === "wait") return {};
  if (s.kind === "action" && d.kind === "action") {
    const next = Object.fromEntries(actionKeys(s, d.action, params).map((key) => [key, (d.with[key] ?? "").trim()]));
    // A param left blank is left out, so the save names it as missing.
    if (card.fresh) return { action: d.action, with: Object.fromEntries(Object.entries(next).filter(([, value]) => value)) };
    const patch: Record<string, unknown> = {};
    if (d.action !== s.action) patch.action = d.action;
    const w: Record<string, string | null> = {};
    for (const [key, value] of Object.entries(next)) if (value !== s.with[key]) w[key] = value || null;
    for (const key of Object.keys(s.with)) if (!(key in next)) w[key] = null;
    if (Object.keys(w).length) patch.with = w;
    return patch;
  }
  if (s.kind !== "runner" || d.kind !== "runner") throw new Error("a Stage cannot change kind");
  // Budget goes first, as the old editor built it, so a new Stage's keys land in the file in the same order.
  const budget: Record<string, unknown> = {};
  const patch: Record<string, unknown> = { budget };
  const changed = (into: Record<string, unknown>, key: string, before: unknown, after: unknown) => {
    if (before !== after) into[key] = after;
  };
  changed(patch, "name", s.name, d.name.trim());
  changed(patch, "prompt", s.prompt, d.prompt === "" ? null : d.prompt);
  const skills = d.skills.split(",").map((x) => x.trim()).filter(Boolean);
  if (skills.join(",") !== s.skills.join(",")) patch.skills = skills.length ? skills : null;
  if (d.profile !== s.profile) patch.profile = d.profile;
  const artifact = artifactValue(s, d, params, at);
  if (JSON.stringify(artifact) !== JSON.stringify(savedArtifact(s))) patch.artifact = artifact;
  if (d.human !== s.human) patch.human = d.human ? true : null;
  if (d.advance !== s.advance) patch.advance = d.advance ? null : false;
  if (d.repeat !== (s.repeat === "feedback")) patch.repeat = d.repeat ? "feedback" : null;
  changed(budget, "rounds", s.budget.rounds ?? null, numberOrNull(d.rounds, at, "rounds"));
  changed(budget, "attempts", s.budget.attempts ?? null, numberOrNull(d.attempts, at, "attempts"));
  changed(budget, "wallTime", s.budget.wallTime ?? null, d.wallTime.trim() || null);
  return prune(patch);
}

/**
 * The PATCH that saves `draft` over `pipeline`: only changed fields, keyed by each Stage's saved name, a blank
 * clearing its key; and the new order, with each new Stage's fields in its place, when Stages were added, moved or
 * removed. Empty when nothing changed. Throws FieldError for a number field that holds something else.
 */
export function pipelinePatch(pipeline: PipelineView, draft: PipelineDraft, params: Params): PipelinePatch {
  const stages: Record<string, Record<string, unknown>> = {};
  const patch: PipelinePatch = { budget: {}, stages };
  if (draft.profile !== (pipeline.profile ?? "")) patch.profile = draft.profile || null;
  const spend = numberOrNull(draft.spend, null, "spend");
  if ((pipeline.budget.spend ?? null) !== spend) patch.budget!.spend = spend;
  const kept = draft.cards.filter((c) => !c.removed);
  for (const card of kept) {
    if (card.fresh) continue;
    const sp = stagePatch(card, params, draft.cards.indexOf(card));
    if (Object.keys(sp).length) stages[card.stage.name] = sp;
  }
  prune(patch as Record<string, unknown>);
  const order = kept.map((c) => (c.fresh ? stagePatch(c, params, draft.cards.indexOf(c)) : c.stage.name));
  if (kept.some((c) => c.fresh) || order.join("\n") !== pipeline.stages.map((s) => s.name).join("\n")) patch.order = order;
  // phases: is written only when a from: would change, so an untouched block keeps its comments.
  const phases = savedPhases(draft);
  if (JSON.stringify(phases) !== JSON.stringify(pipeline.phases ?? [])) patch.phases = phases.length ? phases : null;
  return patch;
}
