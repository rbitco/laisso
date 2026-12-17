import { describe, it, expect, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Store } from "../src/store/store.ts";
import { Tickets, type NewTicket } from "../src/store/tickets.ts";
import { Prerequisites } from "../src/store/prerequisites.ts";
import { afterList, gateable, gateRefusal, gatesAt, gatingAt, isMet, matchPrerequisite, parseAfter, reachedOf, thresholdLabel, waitsOn } from "../src/intake/prerequisites.ts";

// Prerequisites (LASSO-263): the store, and the pure rules Intake and the Gate share.
const dirs: string[] = [];
const stores: Store[] = [];
afterEach(async () => {
  while (stores.length) stores.pop()!.close();
  while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true });
});

async function open(): Promise<{ tickets: Tickets; prerequisites: Prerequisites; changed: string[] }> {
  const dir = await mkdtemp(path.join(tmpdir(), "laisso-prereq-"));
  dirs.push(dir);
  const store = new Store(path.join(dir, "laisso.db"));
  stores.push(store);
  const changed: string[] = [];
  return { tickets: new Tickets(store.db, (t) => changed.push(t)), prerequisites: new Prerequisites(store.db, (t) => changed.push(t)), changed };
}

const ticket = (id: string): NewTicket => ({ id, repo: "r", reference: null, origin: "prompt", prompt: id, title: id, body: null, pipeline: "work", pipeline_version: null, stage: "plan", branch: `b-${id}`, worktree: `/w/${id}` });

describe("parseAfter", () => {
  it("defaults the threshold to merged and takes @merged and @done", () => {
    expect(parseAfter("LASSO-12")).toEqual({ key: "LASSO-12", threshold: "merged" });
    expect(parseAfter("LASSO-12@merged")).toEqual({ key: "LASSO-12", threshold: "merged" });
    expect(parseAfter(" 4F3K9QZ2@done ")).toEqual({ key: "4F3K9QZ2", threshold: "done" });
    expect(parseAfter("owner/app#4@done")).toEqual({ key: "owner/app#4", threshold: "done" });
  });

  it("refuses an unknown threshold and an empty Ticket", () => {
    expect(parseAfter("LASSO-12@Shipped!")).toEqual({ problem: "--after LASSO-12@Shipped!: the threshold must be @merged, @done or @stage:<name>, not @Shipped!" });
    expect(parseAfter("@done")).toEqual({ problem: "--after @done names no Ticket" });
  });

  it("takes @stage:<name>, and refuses an empty or badly formed Stage name (LASSO-265)", () => {
    expect(parseAfter("LASSO-12@stage:review")).toEqual({ key: "LASSO-12", threshold: "stage", stage: "review" });
    expect(parseAfter("LASSO-12@stage:")).toEqual({ problem: "--after LASSO-12@stage:: @stage: needs a Stage name, as in @stage:review" });
    expect(parseAfter("LASSO-12@stage:Bad_Name")).toEqual({ problem: "--after LASSO-12@stage:Bad_Name: Bad_Name is not a Stage name; Stage names are lowercase letters, digits, and hyphens" });
  });

  it("asks whether a bare @<stage> meant @stage:<stage>", () => {
    expect(parseAfter("LASSO-12@review")).toEqual({ problem: "--after LASSO-12@review: the threshold must be @merged, @done or @stage:<name>, not @review; did you mean @stage:review?" });
  });

  it("takes a trailing @gates:<stage> alone and after each threshold (LASSO-266)", () => {
    expect(parseAfter("LASSO-12@gates:implement")).toEqual({ key: "LASSO-12", threshold: "merged", gates: "implement" });
    expect(parseAfter("LASSO-12@merged@gates:implement")).toEqual({ key: "LASSO-12", threshold: "merged", gates: "implement" });
    expect(parseAfter("4F3K9QZ2@done@gates:implement")).toEqual({ key: "4F3K9QZ2", threshold: "done", gates: "implement" });
    expect(parseAfter(" LASSO-12@stage:review@gates:implement ")).toEqual({ key: "LASSO-12", threshold: "stage", stage: "review", gates: "implement" });
    // Stages that only look like the suffix.
    expect(parseAfter("LASSO-12@stage:gates@gates:gates-open")).toEqual({ key: "LASSO-12", threshold: "stage", stage: "gates", gates: "gates-open" });
  });

  it("refuses an empty or badly formed gated Stage, one before the threshold, and one given twice", () => {
    const empty = (text: string) => ({ problem: `--after ${text}: @gates: needs a Stage name, as in @gates:implement` });
    expect(parseAfter("LASSO-12@gates:")).toEqual(empty("LASSO-12@gates:"));
    expect(parseAfter("LASSO-12@done@gates")).toEqual(empty("LASSO-12@done@gates"));
    expect(parseAfter("LASSO-12@gates:Bad_Name")).toEqual({ problem: "--after LASSO-12@gates:Bad_Name: Bad_Name is not a Stage name; Stage names are lowercase letters, digits, and hyphens" });
    const order = (text: string) => ({ problem: `--after ${text}: @gates:<stage> goes last, once, as in LASSO-12@done@gates:implement` });
    expect(parseAfter("LASSO-12@gates:implement@done")).toEqual(order("LASSO-12@gates:implement@done"));
    expect(parseAfter("LASSO-12@gates:plan@gates:implement")).toEqual(order("LASSO-12@gates:plan@gates:implement"));
    expect(parseAfter("@gates:implement")).toEqual({ problem: "--after @gates:implement names no Ticket" });
    // A bad threshold is named with the entry as written.
    expect(parseAfter("LASSO-12@review@gates:implement")).toEqual({ problem: "--after LASSO-12@review@gates:implement: the threshold must be @merged, @done or @stage:<name>, not @review; did you mean @stage:review?" });
  });

  it("splits the dashboard field on commas and spaces", () => {
    expect(afterList("LASSO-12, 4F3K9QZ2@done  X")).toEqual(["LASSO-12", "4F3K9QZ2@done", "X"]);
    expect(afterList(["A", "B@done"])).toEqual(["A", "B@done"]);
    expect(afterList(undefined)).toEqual([]);
  });
});

describe("isMet", () => {
  const merged = { role: "owned" as const, state: "MERGED" as const };
  const open = { role: "owned" as const, state: "OPEN" as const };
  it("is met by a done Ticket for either threshold", () => {
    expect(isMet({ state: "done" }, "merged", [])).toBe(true);
    expect(isMet({ state: "done" }, "done", [])).toBe(true);
  });

  it("is met for merged only when the Ticket has Owned PRs and every one merged", () => {
    expect(isMet({ state: "active" }, "merged", [merged, merged])).toBe(true);
    expect(isMet({ state: "active" }, "done", [merged])).toBe(false);
    expect(isMet({ state: "active" }, "merged", [])).toBe(false);
    expect(isMet({ state: "active" }, "merged", [merged, open])).toBe(false);
    // A Referenced PR is not the Ticket's own work.
    expect(isMet({ state: "active" }, "merged", [{ role: "referenced", state: "MERGED" }])).toBe(false);
  });

  it("is never met by an Abandoned Ticket", () => {
    expect(isMet({ state: "abandoned" }, "merged", [merged])).toBe(false);
    expect(isMet({ state: "abandoned" }, "stage", [], "review", { stages: ["review"], visited: ["review"] })).toBe(false);
  });

  describe("for a stage threshold (LASSO-265)", () => {
    const stages = ["plan", "implement", "review", "ship"];
    const at = (visited: string[], over: string[] = stages) => isMet({ state: "active" }, "stage", [], "review", { stages: over, visited });
    it("is not met while the Ticket has only been before the Stage", () => {
      expect(at(["plan", "implement"])).toBe(false);
    });
    it("is met at the Stage, and past it, even when a forward Route skipped it", () => {
      expect(at(["plan", "implement", "review"])).toBe(true);
      expect(at(["plan", "ship"])).toBe(true);
    });
    it("is met by a Visit to the Stage the Ticket was Routed back from", () => {
      expect(at(["plan", "implement", "review", "implement"])).toBe(true);
    });
    it("is met by a done Ticket, whatever it Visited", () => {
      expect(isMet({ state: "done" }, "stage", [], "review", { stages, visited: [] })).toBe(true);
    });
    it("is not met when the current Version lacks the Stage, and ignores Visits to Stages it lacks", () => {
      expect(at(["plan", "implement", "review"], ["plan", "implement", "ship"])).toBe(false);
      expect(at(["plan", "qa"], ["plan", "review", "qa-new"])).toBe(false);
    });
    it("is not met with nothing known of where the Ticket got to", () => {
      expect(isMet({ state: "active" }, "stage", [], "review")).toBe(false);
    });
    it("counts the Stage the Ticket is at as Visited", () => {
      expect(reachedOf({ stage: "review" }, { stages: stages.map((name) => ({ name })) }, [{ stage: "plan" }])).toEqual({ stages, visited: ["plan", "review"] });
    });
  });
});

describe("gatesAt (LASSO-266)", () => {
  const stages = ["grill", "plan", "implement", "review"];
  const at = (gates: string | null, stage: string) => gatesAt({ gates }, stages, stage);
  it("gates the named Stage and every later one, not those before it", () => {
    expect(stages.map((s) => at("implement", s))).toEqual([false, false, true, true]);
  });
  it("gates every Stage when it names none, or one the Version lacks", () => {
    expect(stages.map((s) => at(null, s))).toEqual([true, true, true, true]);
    expect(stages.map((s) => at("qa", s))).toEqual([true, true, true, true]);
  });
  it("is asked only of unmet rows, every one of them when the Pipeline cannot be read", () => {
    const rows = [{ gates: "plan", met_at: "2026-12-15" }, { gates: "plan", met_at: null }, { gates: "review", met_at: null }];
    expect(gatingAt(rows, stages, "plan")).toEqual([rows[1]]);
    expect(gatingAt(rows, null, "plan")).toEqual([rows[1], rows[2]]);
  });
  it("cannot gate a Ticket that is holding, unless it is Flagged, or one no longer active", () => {
    const ticket = { state: "active" as const, holding_since: null, flagged_at: null };
    expect(gateable(ticket)).toBe(true);
    expect(gateable({ ...ticket, holding_since: "2026-12-15" })).toBe(false);
    expect(gateable({ ...ticket, holding_since: "2026-12-15", flagged_at: "2026-12-15" })).toBe(true);
    expect(gateable({ ...ticket, state: "done" })).toBe(false);
  });
});

describe("thresholdLabel", () => {
  it("names a stage threshold by its Stage", () => {
    expect(thresholdLabel({ threshold: "stage", stage: "review" })).toBe("stage review");
    expect(thresholdLabel({ threshold: "done", stage: null })).toBe("done");
  });
});

describe("waitsOn", () => {
  it("lists each Prerequisite with its threshold and names the Abandoned ones", () => {
    const a = { id: "01AAAAAAAAAAAAAAAAAAAAAAAA", name: null, reference: "LASSO-12", state: "abandoned" as const };
    const b = { id: "01BBBBBBBBBBBBBBBB4F3K9QZ2", name: null, reference: null, state: "active" as const };
    expect(waitsOn([{ of: a, prerequisite: a.id, threshold: "merged", stage: null }, { of: b, prerequisite: b.id, threshold: "stage", stage: "review" }])).toBe("LASSO-12 (merged), 4F3K9QZ2 (stage review); LASSO-12 was Abandoned");
  });
});

describe("the Prerequisites store", () => {
  it("records Prerequisites with the Ticket, and lists a Ticket as waiting only while one is unmet", async () => {
    const { tickets, prerequisites } = await open();
    tickets.insert(ticket("A"));
    tickets.insert(ticket("B"));
    tickets.insert(ticket("C"), "2026-12-14T10:00:00Z", [
      { prerequisite: "A", threshold: "merged", stage: null, gates: null, met_at: null },
      { prerequisite: "B", threshold: "done", stage: null, gates: null, met_at: "2026-12-14T10:00:00Z" },
    ]);
    expect(prerequisites.forTicket("C").map((r) => [r.prerequisite, r.threshold, r.met_at])).toEqual([
      ["A", "merged", null],
      ["B", "done", "2026-12-14T10:00:00Z"],
    ]);
    expect(prerequisites.unmet("C").map((r) => r.prerequisite)).toEqual(["A"]);
    expect(prerequisites.waitingTickets()).toEqual(["C"]);

    expect(prerequisites.meet("C", "A", "2026-12-14T11:00:00Z")).toBe(true);
    expect(prerequisites.waitingTickets()).toEqual([]);
    // Met stays met: a second meet keeps the first time.
    expect(prerequisites.meet("C", "A", "2026-12-14T12:00:00Z")).toBe(false);
    expect(prerequisites.forTicket("C")[0]!.met_at).toBe("2026-12-14T11:00:00Z");
  });

  it("does not list a Ticket as waiting once it is no longer active", async () => {
    const { tickets, prerequisites } = await open();
    tickets.insert(ticket("A"));
    tickets.insert(ticket("C"), undefined, [{ prerequisite: "A", threshold: "merged", stage: null, gates: null, met_at: null }]);
    tickets.update("C", { state: "abandoned" });
    expect(prerequisites.waitingTickets()).toEqual([]);
  });

  it("finds the active Tickets still waiting on a Prerequisite, and removes one row", async () => {
    const { tickets, prerequisites, changed } = await open();
    for (const id of ["A", "D"]) tickets.insert(ticket(id));
    tickets.insert(ticket("B"), "2026-12-14T10:00:00Z", [
      { prerequisite: "A", threshold: "merged", stage: null, gates: null, met_at: null },
      { prerequisite: "D", threshold: "done", stage: null, gates: null, met_at: null },
    ]);
    tickets.insert(ticket("C"), "2026-12-14T10:01:00Z", [{ prerequisite: "A", threshold: "done", stage: null, gates: null, met_at: "2026-12-14T10:01:00Z" }]);
    tickets.insert(ticket("E"), "2026-12-14T10:02:00Z", [{ prerequisite: "A", threshold: "merged", stage: null, gates: null, met_at: null }]);
    tickets.insert(ticket("F"), "2026-12-14T10:03:00Z", [{ prerequisite: "A", threshold: "merged", stage: null, gates: null, met_at: null }]);
    tickets.update("F", { state: "done" });
    // C's is met, F is no longer active.
    expect(prerequisites.waitingOn("A").map((r) => r.ticket)).toEqual(["B", "E"]);

    changed.length = 0;
    expect(prerequisites.remove("B", "A")).toBe(true);
    expect(changed).toEqual(["B"]);
    expect(prerequisites.forTicket("B").map((r) => r.prerequisite)).toEqual(["D"]);
    expect(prerequisites.remove("B", "A")).toBe(false);
    expect(prerequisites.waitingOn("A").map((r) => r.ticket)).toEqual(["E"]);
  });

  it("lands the Ticket and its Prerequisites together, or neither", async () => {
    const { tickets, prerequisites } = await open();
    // A Prerequisite that names no Ticket breaks the foreign key: the Ticket is not made either.
    expect(() => tickets.insert(ticket("C"), undefined, [{ prerequisite: "NOPE", threshold: "merged", stage: null, gates: null, met_at: null }])).toThrow();
    expect(tickets.get("C")).toBeNull();
    expect(prerequisites.forTicket("C")).toEqual([]);
  });

  it("finds a direct and a transitive cycle, and not a diamond", async () => {
    const { tickets, prerequisites } = await open();
    for (const id of ["A", "B", "C", "D"]) tickets.insert(ticket(id));
    const edge = (from: string, to: string) => prerequisites.add(from, [{ prerequisite: to, threshold: "merged", stage: null, gates: null, met_at: null }]);
    edge("A", "B");
    expect(prerequisites.wouldCycle("B", "A")).toBe(true);
    expect(prerequisites.wouldCycle("A", "A")).toBe(true);
    edge("B", "C");
    expect(prerequisites.wouldCycle("C", "A")).toBe(true);
    // A diamond: A needs B and D, both need C. C → nothing is not a loop, and D → C is not either.
    edge("A", "D");
    expect(prerequisites.wouldCycle("D", "C")).toBe(false);
    edge("D", "C");
    expect(prerequisites.wouldCycle("A", "C")).toBe(false);
    // A met Prerequisite is still an edge.
    prerequisites.meet("B", "C");
    expect(prerequisites.wouldCycle("C", "B")).toBe(true);
  });

  it("keeps a stage threshold's Stage, and lists the unmet ones waiting on a Ticket (LASSO-265)", async () => {
    const { tickets, prerequisites } = await open();
    for (const id of ["A", "B"]) tickets.insert(ticket(id));
    tickets.insert(ticket("C"), undefined, [
      { prerequisite: "A", threshold: "stage", stage: "review", gates: null, met_at: null },
      { prerequisite: "B", threshold: "done", stage: null, gates: null, met_at: null },
    ]);
    tickets.insert(ticket("D"), undefined, [{ prerequisite: "A", threshold: "stage", stage: "plan", gates: null, met_at: "2026-12-14T10:00:00Z" }]);
    tickets.insert(ticket("E"), undefined, [{ prerequisite: "A", threshold: "merged", stage: null, gates: null, met_at: null }]);
    expect(prerequisites.forTicket("C").map((r) => [r.prerequisite, r.threshold, r.stage])).toEqual([
      ["A", "stage", "review"],
      ["B", "done", null],
    ]);
    expect(prerequisites.waitingOnStage("A").map((r) => [r.ticket, r.stage])).toEqual([["C", "review"]]);
  });

  it("keeps the Stage a Prerequisite gates, and null for the first (LASSO-266)", async () => {
    const { tickets, prerequisites } = await open();
    for (const id of ["A", "B"]) tickets.insert(ticket(id));
    tickets.insert(ticket("C"), undefined, [
      { prerequisite: "A", threshold: "stage", stage: "review", gates: "implement", met_at: null },
      { prerequisite: "B", threshold: "done", stage: null, gates: null, met_at: null },
    ]);
    expect(prerequisites.forTicket("C").map((r) => r.gates)).toEqual(["implement", null]);
  });

  it("refuses a stage threshold without a Stage, and a Stage on any other threshold", async () => {
    const { tickets, prerequisites } = await open();
    for (const id of ["A", "C"]) tickets.insert(ticket(id));
    expect(() => prerequisites.add("C", [{ prerequisite: "A", threshold: "stage", stage: null, gates: null, met_at: null }])).toThrow(/CHECK/);
    expect(() => prerequisites.add("C", [{ prerequisite: "A", threshold: "merged", stage: "review", gates: null, met_at: null }])).toThrow(/CHECK/);
  });

  it("puts a Prerequisite after Intake: inserts, replaces an unmet row, leaves a met one alone (LASSO-268)", async () => {
    const { tickets, prerequisites, changed } = await open();
    for (const id of ["A", "B", "C"]) tickets.insert(ticket(id));
    changed.length = 0;
    expect(prerequisites.put("C", { prerequisite: "A", threshold: "merged", stage: null, gates: null, met_at: null })).toBe("added");
    expect(changed).toEqual(["C"]);
    expect(prerequisites.put("C", { prerequisite: "A", threshold: "stage", stage: "review", gates: "implement", met_at: null })).toBe("replaced");
    expect(prerequisites.forTicket("C").map((r) => [r.prerequisite, r.threshold, r.stage, r.gates, r.met_at])).toEqual([["A", "stage", "review", "implement", null]]);
    prerequisites.add("C", [{ prerequisite: "B", threshold: "done", stage: null, gates: null, met_at: "2026-12-14T10:00:00Z" }]);
    changed.length = 0;
    expect(prerequisites.put("C", { prerequisite: "B", threshold: "merged", stage: null, gates: null, met_at: null })).toBeNull();
    expect(changed).toEqual([]);
    expect(prerequisites.forTicket("C").find((r) => r.prerequisite === "B")).toMatchObject({ threshold: "done", met_at: "2026-12-14T10:00:00Z" });
  });
});

describe("gateRefusal (LASSO-268)", () => {
  const stages = ["plan", "implement", "ship"];
  const check = (at: string, started: boolean, gates: string | null, entry = "LASSO-12@done") => gateRefusal({ stages, at, started, gates, entry, ticket: "LASSO-13" });

  it("allows a later Stage, and the current one before it starts", () => {
    expect(check("plan", true, "implement")).toBeNull();
    expect(check("plan", false, null)).toBeNull();
    expect(check("implement", false, "implement")).toBeNull();
  });

  it("refuses the current Stage once started, naming the next Stage with the threshold kept", () => {
    expect(check("plan", true, null)).toBe("LASSO-12@done: plan has started on LASSO-13, so it can't wait now; name a later Stage, as in LASSO-12@done@gates:implement");
    expect(check("implement", true, "implement", "LASSO-12@gates:implement")).toBe("LASSO-12@gates:implement: implement has started on LASSO-13, so it can't wait now; name a later Stage, as in LASSO-12@gates:ship");
  });

  it("refuses a Stage before the current one, started or not", () => {
    expect(check("implement", false, "plan")).toBe("LASSO-12@done: LASSO-13 is already past plan, so it can't wait there; name a later Stage, as in LASSO-12@done@gates:ship");
    expect(check("implement", false, null)).toMatch(/already past plan/);
  });

  it("says when there is no later Stage", () => {
    expect(check("ship", true, "ship")).toBe("LASSO-12@done: ship has started on LASSO-13, so it can't wait now; LASSO-13 has no later Stage to gate");
  });

  it("leaves a Stage the Version lacks to the other checks", () => {
    expect(check("plan", true, "gone")).toBeNull();
  });
});

describe("matchPrerequisite (LASSO-268)", () => {
  const rows = [
    { prerequisite: "01AAAAAAAAAAAAAAAAAAAAAAAA", of: { reference: "LASSO-12", name: null } },
    { prerequisite: "01BBBBBBBBBBBBBBBBBBBBBBBB", of: { reference: null, name: "Docs" } },
    { prerequisite: "01CCCCCCCCCCCCCCCCCCCCCCCC", of: null },
  ];
  it("matches by id, reference, name or short id, and nothing else", () => {
    expect(matchPrerequisite(rows, "01AAAAAAAAAAAAAAAAAAAAAAAA")).toBe(rows[0]);
    expect(matchPrerequisite(rows, "LASSO-12")).toBe(rows[0]);
    expect(matchPrerequisite(rows, "Docs")).toBe(rows[1]);
    expect(matchPrerequisite(rows, "cccccccc")).toBe(rows[2]);
    expect(matchPrerequisite(rows, "LASSO-99")).toBeNull();
    expect(matchPrerequisite(rows, "")).toBeNull();
  });
});
