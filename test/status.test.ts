import { describe, it, expect } from "vitest";
import { renderDetail, renderLedger } from "../src/cli/status.ts";
import type { DisplayState, TicketDetail, TicketView } from "../src/api/views.ts";
import { DISPLAY_LABEL } from "../src/api/views.ts";

// laisso status's text (LASSO-281): the list's Stage column and the detail's stage: line and stages: list, with and
// without Phases. A Pipeline without Phases reads exactly as before.
const NAMES = ["grill", "plan", "implement", "test", "open-pr", "review"];
const PHASES = [
  { name: "Planning", from: "grill" },
  { name: "Build", from: "implement" },
  { name: "Ship", from: "open-pr" },
];
const PHASE_OF = ["Planning", "Planning", "Build", "Build", "Ship", "Ship"];

function ticket(index: number, phased: boolean, state: DisplayState = "running", over: Partial<TicketDetail> = {}): TicketDetail {
  const phase = (i: number) => (phased ? { phase: PHASE_OF[i]! } : {});
  return {
    id: "01ABC",
    reference: "APP-1",
    label: "APP-1",
    title: "Export invoices",
    repo: "acme/app",
    branch: "app-1",
    targetBranch: null,
    worktree: "/w/app-1",
    pipeline: "work",
    pipelineVersion: 2,
    stage: { name: NAMES[index]!, kind: "runner", label: NAMES[index]!, human: false, index, total: NAMES.length, repeat: false, override: null, ...phase(index) },
    ...(phased ? { phases: PHASES } : {}),
    stages: NAMES.map((name, i) => ({ name, kind: "runner" as const, label: name, human: name === "grill", skippedAt: null, ...phase(i) })),
    state: state === "done" ? "done" : "active",
    display: { state, label: DISPLAY_LABEL[state], why: "why" },
    flag: null,
    triggers: [],
    prs: [],
    prerequisites: [],
    budget: { rounds: { used: 0, limit: 3, source: "pipeline" }, attempts: { used: 1, limit: 2, source: "pipeline" }, wallTime: { used: 0, limitText: "1h", source: "pipeline" }, spend: { used: 0, limit: 5, source: "pipeline" } },
    url: "http://localhost/#01ABC",
    mirrorPending: false,
    session: null,
    sessions: [],
    visits: [],
    ...over,
  } as unknown as TicketDetail;
}

const linesOf = (text: string) => text.split("\n");

describe("laisso status, the list", () => {
  it("reads the Stage column as <Phase> › <Stage>, lined up", () => {
    const rows: TicketView[] = [ticket(5, true, "flagged"), ticket(2, true, "holding", { label: "APP-420", title: "Fix drift" })];
    expect(linesOf(renderLedger(rows))).toEqual(["Flagged  APP-1    acme/app  Ship › review      Export invoices  why", "Holding  APP-420  acme/app  Build › implement  Fix drift        why"]);
  });

  it("shows the Stage alone without Phases", () => {
    expect(renderLedger([ticket(2, false)])).toBe("Running  APP-1  acme/app  implement  Export invoices  why");
  });
});

describe("laisso status <ticket>", () => {
  it("names the Phase and both positions on the stage: line", () => {
    expect(linesOf(renderDetail(ticket(3, true)))).toContain("stage:     test (Build, 2 of 2 · 4 of 6)");
  });

  it("lists every Stage under a heading per Phase with its state and Stages done, > on the current one", () => {
    const text = renderDetail(ticket(3, true, "needs_you"));
    expect(text.slice(text.indexOf("stages:"))).toBe(
      ["stages:", "  Planning  done 2/2", "      grill (human)", "      plan", "  Build     needs you 1/2", "      implement", "    > test", "  Ship      not yet 0/2", "      open-pr", "      review"].join("\n"),
    );
  });

  it("says visited for a later Phase the Ticket was Routed back out of", () => {
    const text = renderDetail(ticket(2, true, "running", { visits: NAMES.map((stage) => ({ stage })) as TicketDetail["visits"] }));
    expect(linesOf(text)).toContain("  Ship      visited 0/2");
    expect(linesOf(text)).toContain("  Build     running 0/2");
  });

  it("marks every Phase done for a Done Ticket", () => {
    const text = renderDetail(ticket(5, true, "done"));
    expect(linesOf(text).filter((l) => /^ {2}\S/.test(l) && l.includes("/"))).toEqual(["  Planning  done 2/2", "  Build     done 2/2", "  Ship      done 2/2"]);
  });

  it("reads as before without Phases", () => {
    const text = renderDetail(ticket(3, false));
    expect(linesOf(text)).toContain("stage:     test (4 of 6)");
    expect(text.slice(text.indexOf("stages:"))).toBe(["stages:", "    grill (human)", "    plan", "    implement", "  > test", "    open-pr", "    review"].join("\n"));
  });
});
