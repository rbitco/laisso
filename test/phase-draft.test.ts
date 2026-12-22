import { describe, it, expect } from "vitest";
import type { PipelineView, StageFields } from "../src/api/views.ts";
import { checkPhases, draftOf, FieldError, groupPhases, mergePhase, phaseErrors, phaseSpans, pipelinePatch, removePhase, renamePhase, savedPhases, splitPhase, ungroupPhases, type PipelineDraft } from "../src/dashboard/app/pipelines/stages.ts";

// The Pipeline editor's Phase draft (LASSO-288, LASSO-289): boundaries in the card list, and the phases: Save writes.

const runner = (name: string): StageFields => ({ kind: "runner", name, label: name, prompt: name + ".", skills: [], profile: null, human: false, advance: true, artifact: null, repeat: null, budget: {} });
const STAGES = ["grill", "spec", "implement", "ci", "notify"].map(runner);
const PHASES = [
  { name: "Planning", from: "grill" },
  { name: "Build", from: "implement" },
  { name: "Ship", from: "ci" },
];
const PHASED: PipelineView = { profile: null, budget: {}, stages: STAGES, phases: PHASES };
const PLAIN: PipelineView = { ...PHASED, phases: undefined };

/** Each box as its name and the Stages in it, removed ones marked. */
const boxes = (d: PipelineDraft) => phaseSpans(d).map((s) => [s.name, d.cards.slice(s.first, s.last + 1).map((c) => (c.removed ? "-" : "") + c.stage.name).join(" ")]);

describe("creating and editing Phases (LASSO-288)", () => {
  it("groups every Stage into one Phase, and writes it", () => {
    const d = groupPhases(draftOf(PLAIN));
    expect(boxes(d)).toEqual([["Phase 1", "grill spec implement ci notify"]]);
    expect(savedPhases(d)).toEqual([{ name: "Phase 1", from: "grill" }]);
    expect(groupPhases(d)).toBe(d);
  });

  it("splits a box at a Stage into a Phase named by its place, refusing a box's top Stage", () => {
    const d = draftOf(PHASED);
    expect(splitPhase(d, 2)).toBe(d);
    expect(splitPhase(d, 0)).toBe(d);
    const once = splitPhase(d, 1);
    expect(boxes(once)).toEqual([["Planning", "grill"], ["Phase 2", "spec"], ["Build", "implement"], ["Ship", "ci notify"]]);
    expect(savedPhases(once)).toEqual([PHASES[0], { name: "Phase 2", from: "spec" }, PHASES[1], PHASES[2]]);
    // A name already taken counts on.
    const taken = splitPhase(renamePhase(d, 2, "Phase 4"), 4);
    expect(boxes(taken).map(([name]) => name)).toEqual(["Planning", "Build", "Phase 4", "Phase 5"]);
  });

  it("won't split off a run of only removed Stages", () => {
    const d = draftOf({ ...PHASED, stages: STAGES }, STAGES.map((s, i) => ({ stage: s, origin: null, source: null, skipped: i === 4 })));
    expect(boxes(d)).toEqual([["Planning", "grill spec"], ["Build", "implement"], ["Ship", "ci -notify"]]);
    expect(splitPhase(d, 4)).toBe(d);
  });

  it("merges a box with the next", () => {
    const d = mergePhase(draftOf(PHASED), 0);
    expect(boxes(d)).toEqual([["Planning", "grill spec implement"], ["Ship", "ci notify"]]);
    expect(savedPhases(d)).toEqual([PHASES[0], PHASES[2]]);
    expect(mergePhase(d, 1)).toBe(d);
  });

  it("removes a Phase into the one before, or the next for the first", () => {
    expect(boxes(removePhase(draftOf(PHASED), 2))).toEqual([["Planning", "grill spec"], ["Build", "implement ci notify"]]);
    const first = removePhase(draftOf(PHASED), 0);
    expect(boxes(first)).toEqual([["Build", "grill spec implement"], ["Ship", "ci notify"]]);
    expect(savedPhases(first)).toEqual([{ name: "Build", from: "grill" }, PHASES[2]]);
  });

  it("renames a Phase, writing its name trimmed", () => {
    const d = renamePhase(draftOf(PHASED), 1, "  Code ");
    expect(savedPhases(d)).toEqual([PHASES[0], { name: "Code", from: "implement" }, PHASES[2]]);
  });

  it("removes the last Phase, and Remove Phases writes no phases:", () => {
    const one = mergePhase(mergePhase(draftOf(PHASED), 0), 0);
    expect(boxes(one)).toEqual([["Planning", "grill spec implement ci notify"]]);
    expect(removePhase(one, 0).phases).toEqual([]);
    expect(pipelinePatch(PHASED, ungroupPhases(one), {})).toEqual({ phases: null });
  });

  it("sends phases: only when what it writes changes", () => {
    expect(pipelinePatch(PHASED, renamePhase(draftOf(PHASED), 1, "Build"), {})).toEqual({});
    expect(pipelinePatch(PHASED, splitPhase(draftOf(PHASED), 4), {})).toEqual({ phases: [...PHASES, { name: "Phase 4", from: "notify" }] });
  });

  it("words an empty or twice-used name as loading does, a missing one first", () => {
    const d = renamePhase(renamePhase(draftOf(PHASED), 0, "Ship"), 1, " ");
    expect(phaseErrors(d, "default")).toEqual(["Pipeline default has two Phases named Ship", "Pipeline default phase 2 needs a name", "Pipeline default has two Phases named Ship"]);
    expect(() => checkPhases(d, "default")).toThrow(new FieldError(null, "phase-name-1", "Pipeline default phase 2 needs a name"));
    expect(() => checkPhases(draftOf(PHASED), "default")).not.toThrow();
  });
});
