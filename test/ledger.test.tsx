// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, cleanup, act, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { BudgetView } from "../src/budget/budget.ts";
import type { PrView, TicketView } from "../src/api/views.ts";
import { Ledger } from "../src/dashboard/app/ledger/Ledger.tsx";
import { DEFAULT_HIDDEN } from "../src/dashboard/app/ledger/filter.ts";
import { Notice, showNotice } from "../src/dashboard/app/notice.tsx";
import { events } from "../src/dashboard/app/events.ts";

// The Ledger as a person uses it (ADR 0012): one row per Ticket in the API's order, its quick action, and how it
// keeps up with Laisso.

class FakeEventSource extends EventTarget {
  close(): void {}
}
vi.stubGlobal("EventSource", FakeEventSource);

const BUDGET: BudgetView = {
  rounds: { used: 1, limit: 3, source: "global" },
  attempts: { used: 3, limit: 3, source: "global" },
  wallTime: { used: 90_000, limit: 1_800_000, source: "global", limitText: "30m" },
  spend: { used: 0.5, limit: 5, source: "pipeline" },
  routes: { value: 3, source: "global" },
  ticket: { rounds: null, attempts: null, wallTime: null, spend: null, routes: null },
};

const ago = (seconds: number) => new Date(Date.now() - seconds * 1000).toISOString();

function view(id: string, over: Partial<TicketView> = {}): TicketView {
  return {
    id, shortId: id.slice(-8), title: `Ticket ${id}`, reference: `APP-${id}`, name: null, label: `APP-${id}`, origin: "tracker", body: null, repo: "app", branch: `app-${id}`, targetBranch: null, worktree: `/wt/${id}`, check: null,
    pipeline: "default", pipelineVersion: 1,
    stage: { name: "implement", kind: "runner", label: "implement", human: false, index: 1, total: 2, repeat: false, override: null },
    state: "active", flag: null, prs: [], display: { state: "quiet", label: "Quiet", why: "waiting on the next tick" }, queue: null, triggers: [], budget: BUDGET,
    stages: [
      { name: "plan", kind: "runner", label: "plan", human: false, skippedAt: null },
      { name: "implement", kind: "runner", label: "implement", human: false, skippedAt: null },
    ],
    mirrorPending: false, visit: null, createdAt: ago(60), updatedAt: ago(5), url: `http://laisso/#${id}`, ...over,
  };
}

const flagged = () => view("A", { display: { state: "flagged", label: "Flagged", why: "attempts exhausted" }, triggers: [{ action: "retry", label: "Retry" }, { action: "abandon", label: "Abandon" }] });
const review = () => view("B", { prs: [{ url: "https://github.com/o/app/pull/2", number: 2, title: "Dark mode", role: "owned", source: "branch", state: "OPEN", head: "app-B", base: "main", author: "me", feedback: 0, checks: "green" }], stage: { name: "review", kind: "runner", label: "review", human: false, index: 1, total: 2, repeat: true, override: "codex" } });
const done = () => view("C", { state: "done", display: { state: "done", label: "Done", why: "merged" } });

type Sent = { method: string; route: string };

/** A stand-in for Laisso's /api: the Tickets it lists, in the order given, refusals by route, and every request. */
function fakeLaisso(tickets: TicketView[]) {
  const sent: Sent[] = [];
  const state = { tickets, refuse: {} as Record<string, string>, repos: { app: { path: "/code/app" } } as Record<string, unknown> };
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    sent.push({ method, route: url });
    if (state.refuse[url]) return json({ error: state.refuse[url] }, 409);
    if (url === "/api/tickets") return json(state.tickets.filter((t) => t.state === "active"));
    if (url.startsWith("/api/tickets?ended=")) {
      const ended = url.slice("/api/tickets?ended=".length).split(",");
      return json(state.tickets.filter((t) => t.state === "active" || ended.includes(t.state)));
    }
    if (url === "/api/config") return json({ config: { repos: state.repos } });
    if (url === "/api/setup") return json({ terminal: "terminal-app", profile: "claude-opus", launcher: "/h/setup.command" });
    return json({ changes: [] });
  });
  return { sent, state, reads: () => sent.filter((s) => s.method === "GET").length };
}

const rows = () => [...document.querySelectorAll<HTMLElement>("article.ticket")];
const row = (id: string) => document.querySelector<HTMLElement>(`article[data-id="${id}"]`)!;
const role = (el: HTMLElement, name: string) => el.querySelector<HTMLElement>(`[data-role="${name}"]`)!;
const notice = () => document.querySelector('[data-role="notice"]')!;

beforeEach(() => {
  showNotice("");
  render(<Notice />);
  location.hash = "";
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.stubGlobal("EventSource", FakeEventSource);
});

describe("the Ledger", () => {
  it("shows each Ticket in the API's order: pill, reference over repo, title over why, the track and Stage, rings, last activity, and the quick action", async () => {
    fakeLaisso([flagged(), review()]);
    render(<Ledger hidden={DEFAULT_HIDDEN} visit={1} />);
    await screen.findByText("Ticket A");
    expect(rows().map((r) => r.dataset.id)).toEqual(["A", "B"]);
    const a = row("A");
    expect(role(a, "pill").textContent).toBe("Flagged");
    expect(role(a, "pill").className).toBe("pill flagged");
    expect(role(a, "ref").textContent).toBe("APP-A");
    expect(role(a, "ref").getAttribute("title")).toBe("APP-A");
    expect(role(a, "ref").nextElementSibling!.textContent).toBe("app");
    expect(role(a, "why").textContent).toBe("attempts exhausted");
    expect(within(a).getByLabelText("implement, Stage 2 of 2").tagName.toLowerCase()).toBe("svg");
    expect(role(a, "stage-text").textContent).toBe("implement · 2/2");
    // The profile is starred only where a human overrode the current Stage's.
    expect(role(row("B"), "stage-text").textContent).toBe("review · 2/2 · codex*");
    const rings = role(a, "rings");
    expect(rings.getAttribute("title")).toBe("Rounds 1/3 · attempts 3/3 · wall time 1m30s/30m · spend $0.50/$5");
    expect([...rings.querySelectorAll("svg")].map((s) => s.getAttribute("class"))).toEqual(["", "over", "", ""]);
    expect(role(a, "last").textContent).toBe("5s ago");
    // The attention trigger is the quick action, else Check PR now at a repeating Stage with a PR.
    expect(within(role(a, "quick")).getByRole("button").className).toBe("sm primary");
    expect(within(role(a, "quick")).getByRole("button").textContent).toBe("Retry");
    expect(within(role(row("B"), "quick")).getByRole("button", { name: "Check PR now" }).className).toBe("sm");
  });

  it("counts the Visits to the current Stage past the first, and marks one a Route began with ↩ (LASSO-199)", async () => {
    fakeLaisso([
      view("A", { visit: { number: 3, arrivedBy: "route", route: "back", chosenBy: "check" } }),
      view("B", { visit: { number: 2, arrivedBy: "send", route: "back", chosenBy: "human" } }),
      view("C", { visit: { number: 1, arrivedBy: "route", route: "ahead", chosenBy: "agent" } }),
      view("D", { visit: { number: 1, arrivedBy: "walk", route: null, chosenBy: null } }),
    ]);
    render(<Ledger hidden={DEFAULT_HIDDEN} visit={1} />);
    await screen.findByText("Ticket A");
    expect(role(row("A"), "stage-text").textContent).toBe("implement ×3 ↩ · 2/2");
    // A human's send is not a Route: the count, without ↩.
    expect(role(row("B"), "stage-text").textContent).toBe("implement ×2 · 2/2");
    expect(role(row("C"), "stage-text").textContent).toBe("implement ↩ · 2/2");
    expect(role(row("D"), "stage-text").textContent).toBe("implement · 2/2");
  });

  it("shows a named Ticket by its name, with the name and reference on hover", async () => {
    fakeLaisso([view("A", { name: "Dark mode", label: "Dark mode" })]);
    render(<Ledger hidden={DEFAULT_HIDDEN} visit={1} />);
    await screen.findByText("Ticket A");
    const ref = role(row("A"), "ref");
    expect(ref.textContent).toBe("Dark mode");
    expect(ref.getAttribute("title")).toBe("Dark mode (APP-A)");
    expect(role(row("A"), "ref").nextElementSibling!.textContent).toBe("app");
  });

  it("lists done and Abandoned Tickets, greyed, only while the filter shows them, and says so when there are none", async () => {
    const laisso = fakeLaisso([flagged(), done()]);
    const view = render(<Ledger hidden={DEFAULT_HIDDEN} visit={1} />);
    await screen.findByText("Ticket A");
    expect(rows().map((r) => r.dataset.id)).toEqual(["A"]);
    expect(laisso.sent.at(-1)!.route).toBe("/api/tickets");
    view.rerender(<Ledger hidden={new Set()} visit={1} />);
    await screen.findByText("Ticket C");
    expect(laisso.sent.at(-1)!.route).toBe("/api/tickets?ended=done,abandoned");
    expect(rows().map((r) => [r.dataset.id, r.className])).toEqual([
      ["A", "ticket"],
      ["C", "ticket ended"],
    ]);
    laisso.state.tickets = [];
    view.rerender(<Ledger hidden={new Set()} visit={2} />);
    await screen.findByText("No Tickets yet. Paste a reference or a prompt above to start one.");
    view.rerender(<Ledger hidden={DEFAULT_HIDDEN} visit={2} />);
    await screen.findByText("No active Tickets. Paste a reference or a prompt above to start one.");
  });

  it("hides the Tickets in each hidden state without reading again, and tells what it read", async () => {
    const laisso = fakeLaisso([flagged(), review(), view("D", { display: { state: "running", label: "Running", why: "" } })]);
    const read: string[][] = [];
    const ledger = render(<Ledger hidden={DEFAULT_HIDDEN} visit={1} onRead={(t) => read.push(t.map((x) => x.id))} />);
    await screen.findByText("Ticket A");
    expect(rows().map((r) => r.dataset.id)).toEqual(["A", "B", "D"]);
    const reads = laisso.reads();
    ledger.rerender(<Ledger hidden={new Set(["quiet", "done", "abandoned"])} visit={1} />);
    expect(rows().map((r) => r.dataset.id)).toEqual(["A", "D"]);
    expect(laisso.reads()).toBe(reads);
    expect(read).toEqual([["A", "B", "D"]]);
  });

  it("says every Ticket is hidden when the filter leaves none, in place of the empty line", async () => {
    fakeLaisso([review()]);
    render(<Ledger hidden={new Set(["quiet", "done", "abandoned"])} visit={1} />);
    await screen.findByText("Every Ticket is hidden by the filter.");
    expect(rows()).toEqual([]);
    expect(screen.queryByText(/No active Tickets/)).toBeNull();
  });

  it("offers Set up Laisso in place of the empty line while there are no repos, and says where it opened", async () => {
    const laisso = fakeLaisso([]);
    laisso.state.repos = {};
    render(<Ledger hidden={DEFAULT_HIDDEN} visit={1} />);
    await userEvent.click(await screen.findByRole("button", { name: "Set up Laisso" }));
    expect(laisso.sent).toContainEqual({ method: "POST", route: "/api/setup" });
    await screen.findByText(/Opened in Terminal with profile claude-opus/);
    expect(screen.queryByText(/No active Tickets/)).toBeNull();
  });

  it("leads the why line with a chip per Owned PR, its dot toned by the PR's state, and leaves Referenced PRs off", async () => {
    const pr = (number: number, over: Partial<PrView> = {}): PrView => ({ url: `https://github.com/o/app/pull/${number}`, number, title: `PR ${number}`, role: "owned", source: "branch", state: "OPEN", head: `h${number}`, base: "main", author: "me", feedback: 0, checks: "green", ...over });
    fakeLaisso([
      view("A", { prs: [pr(1), pr(2, { state: "MERGED" }), pr(3, { role: "referenced", source: "human" })] }),
      view("B", { prs: [pr(4, { state: "CLOSED" }), pr(5, { feedback: 2 }), pr(6, { checks: "failing" }), pr(7, { checks: "running" }), pr(8, { checks: "none" })] }),
      view("C"),
    ]);
    render(<Ledger hidden={DEFAULT_HIDDEN} visit={1} />);
    await screen.findByText("Ticket A");
    const chips = (id: string) => [...row(id).querySelectorAll<HTMLAnchorElement>('[data-role="pr-chip"]')];
    expect(chips("A").map((c) => [c.textContent, c.getAttribute("href"), c.getAttribute("title")])).toEqual([
      ["#1", "https://github.com/o/app/pull/1", "PR 1 · checks green"],
      ["#2", "https://github.com/o/app/pull/2", "PR 2 · merged"],
    ]);
    expect(role(row("A"), "why").textContent).toBe("#1#2waiting on the next tick");
    const dots = (id: string) => chips(id).map((c) => c.querySelector(".dot")!.className);
    expect(dots("A")).toEqual(["dot muted", "dot good"]);
    expect(dots("B")).toEqual(["dot crit", "dot crit", "dot crit", "dot run", "dot muted"]);
    // No Owned PR: the why text alone.
    expect(chips("C")).toEqual([]);
    expect(role(row("C"), "why").textContent).toBe("waiting on the next tick");
    // A chip opens the PR, not the Ticket.
    await userEvent.setup().click(chips("A")[0]!);
    expect(location.hash).toBe("");
  });

  it("opens a Ticket on a click of its row", async () => {
    fakeLaisso([flagged()]);
    render(<Ledger hidden={DEFAULT_HIDDEN} visit={1} />);
    await userEvent.setup().click(await screen.findByText("Ticket A"));
    expect(location.hash).toBe("#A");
  });

  it("reads again once after a burst of ticket events, and moves last activity each second", async () => {
    const laisso = fakeLaisso([flagged()]);
    render(<Ledger hidden={DEFAULT_HIDDEN} visit={1} />);
    await screen.findByText("Ticket A");
    expect(laisso.reads()).toBe(1);
    laisso.state.tickets = [view("A", { title: "Renamed" })];
    act(() => {
      for (let i = 0; i < 3; i++) events().dispatchEvent(new MessageEvent("ticket", { data: JSON.stringify({ ticket: "A" }) }));
    });
    await screen.findByText("Renamed");
    await new Promise((r) => setTimeout(r, 150));
    expect(laisso.reads()).toBe(2);
    expect(role(row("A"), "last").textContent).toBe("5s ago");
    await waitFor(() => expect(role(row("A"), "last").textContent).toBe("6s ago"), { timeout: 2000 });
  });
});

// A six-Stage Pipeline in three Phases (LASSO-238): Planning is grill and plan, Build is implement, the ci tick and
// review, Ship is open-pr.
const PHASED: TicketView["stages"] = [
  { name: "grill", kind: "runner", label: "grill", human: false, phase: "Planning", skippedAt: null },
  { name: "plan", kind: "runner", label: "plan", human: false, phase: "Planning", skippedAt: null },
  { name: "implement", kind: "runner", label: "implement", human: false, phase: "Build", skippedAt: null },
  { name: "ci", kind: "action", label: "ci", human: false, phase: "Build", skippedAt: null },
  { name: "review", kind: "runner", label: "review", human: false, phase: "Build", skippedAt: null },
  { name: "open-pr", kind: "runner", label: "open-pr", human: false, phase: "Ship", skippedAt: null },
];
const PHASES = [
  { name: "Planning", from: "grill" },
  { name: "Build", from: "implement" },
  { name: "Ship", from: "open-pr" },
];

function phased(id: string, at: string, over: Partial<TicketView> = {}): TicketView {
  const index = PHASED.findIndex((s) => s.name === at);
  return view(id, { stages: PHASED, phases: PHASES, stage: { name: at, kind: "runner", label: at, human: false, index, total: PHASED.length, repeat: false, override: null, phase: PHASED[index]!.phase! }, ...over });
}

const svgOf = (id: string) => role(row(id), "track").querySelector("svg")!;
/** Each Phase bar on a row's track: its name on hover and its colour. */
const bars = (id: string) => [...svgOf(id).querySelectorAll("rect.phase")].map((r) => [r.querySelector("title")!.textContent, r.getAttribute("fill")]);
const stations = (id: string) => [...svgOf(id).querySelectorAll("circle[class]")].map((c) => c.getAttribute("class"));

describe("a Ledger row on a Pipeline with Phases", () => {
  it("folds the other Phases into bars named on hover and opens the current one into its stations, ticks and colours as today", async () => {
    const stages = PHASED.map((s) => (s.name === "implement" ? { ...s, skippedAt: ago(30) } : s));
    fakeLaisso([phased("A", "review", { stages, display: { state: "flagged", label: "Flagged", why: "review ran out of Rounds" } })]);
    render(<Ledger hidden={DEFAULT_HIDDEN} visit={1} />);
    await screen.findByText("Ticket A");
    expect(bars("A")).toEqual([
      ["Planning", "var(--good)"],
      ["Ship", "var(--surface2)"],
    ]);
    // Build's stations: implement skipped, the ci tick passed, review current in the Flagged colour.
    expect(stations("A")).toEqual(["skipped", "current"]);
    expect(svgOf("A").querySelector("rect:not(.phase)")!.getAttribute("fill")).toBe("var(--good)");
    expect(svgOf("A").querySelector("circle.current")!.getAttribute("stroke")).toBe("var(--crit)");
    expect(svgOf("A").getAttribute("aria-label")).toBe("Build › review, Stage 5 of 6");
    expect(role(row("A"), "stage-text").textContent).toBe("Build › review");
  });

  it("leads the Stage text with the Phase, keeps ×n, ↩ and the override, and drops n/total", async () => {
    fakeLaisso([
      phased("A", "implement", { visit: { number: 2, arrivedBy: "route", route: "back", chosenBy: "check" } }),
      phased("B", "grill", { stage: { name: "grill", kind: "runner", label: "grill", human: false, index: 0, total: 6, repeat: false, override: "codex", phase: "Planning" } }),
    ]);
    render(<Ledger hidden={DEFAULT_HIDDEN} visit={1} />);
    await screen.findByText("Ticket A");
    expect(role(row("A"), "stage-text").textContent).toBe("Build › implement ×2 ↩");
    expect(role(row("B"), "stage-text").textContent).toBe("Planning › grill · codex*");
  });

  it("opens the earlier Phase a Ticket was Routed back into and greys the later ones", async () => {
    fakeLaisso([phased("A", "plan", { display: { state: "holding", label: "Holding", why: "ci failed" }, visit: { number: 2, arrivedBy: "route", route: "back", chosenBy: "check" } })]);
    render(<Ledger hidden={DEFAULT_HIDDEN} visit={1} />);
    await screen.findByText("Ticket A");
    expect(bars("A")).toEqual([
      ["Build", "var(--surface2)"],
      ["Ship", "var(--surface2)"],
    ]);
    expect(stations("A")).toEqual(["done", "current"]);
    expect(svgOf("A").querySelector("circle.current")!.getAttribute("stroke")).toBe("var(--amber)");
    expect(role(row("A"), "stage-text").textContent).toBe("Planning › plan ×2 ↩");
  });

  it("shows a Done Ticket's bars all green and an Abandoned one greyed as today", async () => {
    fakeLaisso([
      phased("C", "open-pr", { state: "done", display: { state: "done", label: "Done", why: "merged" } }),
      phased("D", "implement", { state: "abandoned", display: { state: "abandoned", label: "Abandoned", why: "abandoned" } }),
    ]);
    render(<Ledger hidden={new Set()} visit={1} />);
    await screen.findByText("Ticket C");
    expect(bars("C")).toEqual([
      ["Planning", "var(--good)"],
      ["Build", "var(--good)"],
      ["Ship", "var(--good)"],
    ]);
    expect(stations("C")).toEqual([]);
    // Abandoned: the Phase it stopped in stays open with no current station, and what it passed is grey, not green.
    expect(bars("D")).toEqual([
      ["Planning", "var(--line)"],
      ["Ship", "var(--surface2)"],
    ]);
    expect(stations("D")).toEqual(["ahead", "ahead"]);
  });

  it("draws today's mini Metro and text for a Ticket whose Pipeline has no Phases, beside one that has them", async () => {
    fakeLaisso([phased("A", "review"), view("B")]);
    render(<Ledger hidden={DEFAULT_HIDDEN} visit={1} />);
    await screen.findByText("Ticket B");
    expect(svgOf("B").querySelectorAll("rect.phase")).toHaveLength(0);
    expect(stations("B")).toEqual(["done", "current"]);
    expect(svgOf("B").getAttribute("aria-label")).toBe("implement, Stage 2 of 2");
    expect(svgOf("B").getAttribute("viewBox")).toBe("0 0 46 18");
    expect(role(row("B"), "stage-text").textContent).toBe("implement · 2/2");
  });
});

describe("a Ledger row's quick action", () => {
  it("pulls the trigger without opening the Ticket, then reads the Ledger again", async () => {
    const laisso = fakeLaisso([flagged(), review()]);
    render(<Ledger hidden={DEFAULT_HIDDEN} visit={1} />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Retry" }));
    await user.click(screen.getByRole("button", { name: "Check PR now" }));
    await waitFor(() => expect(laisso.reads()).toBe(3));
    expect(laisso.sent.filter((s) => s.method === "POST").map((s) => s.route)).toEqual(["/api/tickets/A/retry", "/api/check-now"]);
    expect(location.hash).toBe("");
  });

  it("shows a refusal and can be pulled again", async () => {
    const laisso = fakeLaisso([flagged()]);
    laisso.state.refuse["/api/tickets/A/retry"] = "attempts exhausted: extend first";
    render(<Ledger hidden={DEFAULT_HIDDEN} visit={1} />);
    const user = userEvent.setup();
    const retry = await screen.findByRole("button", { name: "Retry" });
    await user.click(retry);
    await waitFor(() => expect(notice().textContent).toBe("attempts exhausted: extend first"));
    expect((retry as HTMLButtonElement).disabled).toBe(false);
    expect(retry.className).toBe("sm primary");
  });
});
