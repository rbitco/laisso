import { describe, it, expect, afterEach } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { startLaissoWithRepos, runCli, makeHome, freePort, serverEnv, waitFor, claudeFixture, startLaisso, type Laisso } from "./harness.ts";
import type { IntakeResult, TicketDetail } from "../src/api/views.ts";
import type { LaissoEvent } from "../src/events/event.ts";
import { stageOf } from "../src/events/filter.ts";
import { setScene, PR_URL, type Scene } from "./scenes.ts";

// `laisso events` (LASSO-269): each Event as one JSON line, live, until Laisso stops.
const BIN = path.resolve(import.meta.dirname, "..", "bin", "laisso.js");

const running: Laisso[] = [];
const listeners: ChildProcess[] = [];
afterEach(async () => {
  while (listeners.length) listeners.pop()!.kill();
  while (running.length) await running.pop()!.destroy();
});

// Two human Stages: nothing launches, and Mark done walks the Ticket from one to the next.
const PIPELINE = `stages:
  - name: implement
    human: true
    prompt: Do the work.
  - name: review
    human: true
    prompt: Review it.
`;

async function laissoWith() {
  const started = await startLaissoWithRepos({ app: { pipeline: "two" } }, {}, { two: PIPELINE });
  running.push(started.laisso);
  return started.laisso;
}

const admit = (laisso: Laisso, input = "Add dark mode") => laisso.api<IntakeResult>("/api/tickets", { method: "POST", body: JSON.stringify({ input, repo: "app", pipeline: "two" }) });
const pull = (laisso: Laisso, id: string, trigger: string, body: object = {}) => laisso.api<TicketDetail>(`/api/tickets/${id}/${trigger}`, { method: "POST", body: JSON.stringify(body) });

/** `laisso events` running against `laisso`, with what it printed so far and how it ended. */
async function listen(laisso: Laisso, args: string[] = []) {
  const child = spawn(process.execPath, [BIN, "--port", String(laisso.port), "events", ...args], { env: serverEnv(laisso.home, laisso.pathDir) });
  listeners.push(child);
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
  child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
  const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
  const lines = () => stdout.split("\n").filter(Boolean);
  const events = () => lines().map((line) => JSON.parse(line) as LaissoEvent);
  await waitFor(async () => stderr.includes("listening for Events"), "laisso events to connect");
  return { lines, events, stderr: () => stderr, exited, seen: (what: string, match: (e: LaissoEvent) => boolean) => waitFor(async () => events().find(match) ?? null, what) };
}

describe("laisso events", () => {
  it("prints one JSON line for each arrival at a Stage, Intake's first Visit included", async () => {
    const laisso = await laissoWith();
    const listener = await listen(laisso);
    const ticket = await admit(laisso);
    const first = await listener.seen("the arrival at implement", (e) => e.kind === "arrived" && e.ticket.stage === "implement");
    expect(first).toMatchObject({ version: 1, kind: "arrived", ticket: { id: ticket.id, repo: "app", pipeline: "two", stage: "implement", branch: ticket.branch }, arrived: { from: null, by: "intake", route: null, visit: 1 } });
    expect(first.ticket.url).toBe(`${laisso.url}/#${ticket.id}`);
    expect(first.ticket.worktree).toBeTruthy();

    await pull(laisso, ticket.id, "done");
    const second = await listener.seen("the arrival at review", (e) => e.kind === "arrived" && e.ticket.stage === "review");
    expect(second).toMatchObject({ kind: "arrived" });
    expect((second as Extract<LaissoEvent, { kind: "arrived" }>).arrived).toMatchObject({ from: "implement", by: "walk", visit: 1 });
    expect(listener.lines().every((line) => !line.includes("\n"))).toBe(true);
    expect(new Set(listener.events().map((e) => e.id)).size).toBe(listener.events().length);
  });

  it("tells a Ticket's Intake before its first arrival, and its end once", async () => {
    const laisso = await laissoWith();
    const listener = await listen(laisso);
    const finished = await admit(laisso, "Add dark mode");
    const dropped = await admit(laisso, "Add light mode");
    await pull(laisso, finished.id, "done");
    await pull(laisso, finished.id, "done");
    await pull(laisso, dropped.id, "abandon");
    await listener.seen("the done Ticket", (e) => e.kind === "done");
    await listener.seen("the Abandoned Ticket", (e) => e.kind === "abandoned");
    await new Promise((r) => setTimeout(r, 200));
    const of = (id: string) => listener.events().filter((e) => e.ticket.id === id && !e.kind.startsWith("attention.")).map((e) => [e.kind, e.ticket.stage]);
    expect(of(finished.id)).toEqual([["intaken", "implement"], ["arrived", "implement"], ["arrived", "review"], ["done", "review"]]);
    expect(of(dropped.id)).toEqual([["intaken", "implement"], ["arrived", "implement"], ["abandoned", "implement"]]);
  });

  it("tells each Session's end with its Outcome, before the arrival it leads to", async () => {
    const { laisso } = await startLaissoWithRepos({ app: { pipeline: "auto" } }, {}, { auto: `stages:
  - name: implement
    prompt: Do the work.
  - name: review
    human: true
    prompt: Review it.
` });
    running.push(laisso);
    const listener = await listen(laisso);
    await laisso.runner.script({ stdout: claudeFixture("success.json") });
    const ticket = await laisso.api<IntakeResult>("/api/tickets", { method: "POST", body: JSON.stringify({ input: "Add dark mode", repo: "app", pipeline: "auto" }) });
    await laisso.api("/api/check-now", { method: "POST" });
    const ended = await listener.seen("the Session's end", (e) => e.kind === "session.ended");
    expect(ended).toMatchObject({ ticket: { id: ticket.id }, session: { stage: "implement", mode: "headless", outcome: "succeeded", endedBy: "outcome", round: null } });
    await listener.seen("the arrival at review", (e) => e.kind === "arrived" && e.ticket.stage === "review");
    expect(listener.events().map((e) => e.kind).filter((k) => !k.startsWith("attention."))).toEqual(["intaken", "arrived", "session.ended", "arrived"]);
  });

  it("tells when a Ticket begins and stops needing a human, and says nothing at a restart", async () => {
    const laisso = await laissoWith();
    const listener = await listen(laisso);
    const ticket = await admit(laisso);
    await listener.seen("Attention at implement", (e) => e.kind === "attention.began");
    await pull(laisso, ticket.id, "done");
    await listener.seen("Attention at review", (e) => e.kind === "attention.began" && e.attention.stage === "review");
    await pull(laisso, ticket.id, "done");
    await listener.seen("Attention's end", (e) => e.kind === "attention.stopped" && e.attention.stage === "review");
    await new Promise((r) => setTimeout(r, 300));
    const attention = listener.events().flatMap((e) => (e.kind === "attention.began" || e.kind === "attention.stopped" ? [[e.kind, e.attention.reason, e.attention.stage]] : []));
    expect(attention).toEqual([
      ["attention.began", "human", "implement"],
      ["attention.stopped", "human", "implement"],
      ["attention.began", "human", "review"],
      ["attention.stopped", "human", "review"],
    ]);
  });

  it("says nothing of Attention that was there before a restart", async () => {
    const before = await laissoWith();
    const ticket = await admit(before);
    expect((await before.api<TicketDetail>(`/api/tickets/${ticket.id}`)).display.state).toBe("needs_you");
    await before.stop();
    const laisso = await startLaisso({ home: before.home, pathDir: before.pathDir });
    running.push(laisso);
    const listener = await listen(laisso);
    await laisso.api("/api/check-now", { method: "POST" });
    await new Promise((r) => setTimeout(r, 400));
    expect(listener.events().filter((e) => e.kind.startsWith("attention."))).toEqual([]);
  });

  it("announces nothing for a Tick that moves no Ticket", async () => {
    const laisso = await laissoWith();
    await admit(laisso);
    const listener = await listen(laisso);
    await laisso.api("/api/check-now", { method: "POST" });
    await new Promise((r) => setTimeout(r, 300));
    expect(listener.events().filter((e) => e.kind === "arrived")).toEqual([]);
  });

  it("hears only the Tickets, kinds and Stages it names", async () => {
    const laisso = await laissoWith();
    const one = await admit(laisso, "Add dark mode");
    const two = await admit(laisso, "Add light mode");
    const both = await listen(laisso, ["--ticket", one.id.slice(-8), "--ticket", two.id, "--kind", "arrived"]);
    const reviews = await listen(laisso, ["--stage", "Review"]);
    const justOne = await listen(laisso, ["--ticket", one.id, "--stage", "review", "--kind", "arrived"]);
    await pull(laisso, one.id, "done");
    await pull(laisso, two.id, "done");
    await both.seen("two's arrival at review", (e) => e.ticket.id === two.id && e.ticket.stage === "review");
    await reviews.seen("two's arrival at review", (e) => e.ticket.id === two.id);
    await justOne.seen("one's arrival at review", (e) => e.ticket.id === one.id);
    await new Promise((r) => setTimeout(r, 200));
    expect(both.events().map((e) => e.ticket.id).sort()).toEqual([one.id, two.id].sort());
    expect(reviews.events().map((e) => [e.kind, stageOf(e)]).sort()).toEqual([["arrived", "review"], ["arrived", "review"], ["attention.began", "review"], ["attention.began", "review"]]);
    expect(justOne.events().map((e) => [e.ticket.id, e.ticket.stage])).toEqual([[one.id, "review"]]);
  });

  it("refuses an unknown --kind, naming the kinds there are", async () => {
    const laisso = await laissoWith();
    const result = await runCli(["events", "--kind", "arived"], { home: laisso.home, pathDir: laisso.pathDir, port: laisso.port });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("no Event kind arived");
    expect(result.stderr).toContain("arrived");
    const res = await fetch(`${laisso.url}/api/event-stream?kind=arived`);
    expect(res.status).toBe(400);
  });

  it("exits 1 when Laisso stops, and does not reconnect", async () => {
    const laisso = await laissoWith();
    const listener = await listen(laisso);
    await laisso.stop();
    expect(await listener.exited).toBe(1);
    expect(listener.stderr()).toContain("laisso stopped");
  });

  it("says laisso is not running and exits 1 when nothing listens on the port", async () => {
    const { home, pathDir } = await makeHome();
    const result = await runCli(["events"], { home, pathDir, port: await freePort() });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("laisso is not running");
  });
  it("tells a linked PR's changes, narrowed with --kind pr.* and --pr (LASSO-279)", async () => {
    const laisso = await laissoWith();
    const ticket = await admit(laisso);
    const green: Scene = { tag: "green", headRef: ticket.branch, checks: [{ id: 1, name: "test", status: "completed", conclusion: "success", at: "2026-12-22T10:00:00Z" }] };
    await setScene(laisso, ticket.branch, green);
    const listener = await listen(laisso, ["--kind", "pr.*", "--pr", "owner/app#7"]);
    await laisso.api(`/api/tickets/${ticket.id}/prs`, { method: "POST", body: JSON.stringify({ pr: "owner/app#7", role: "referenced" }) });
    const linked = await listener.seen("the link", (e) => e.kind === "pr.linked");
    expect(linked).toMatchObject({ ticket: { id: ticket.id, stage: "implement" }, pr: { url: PR_URL, number: 7, repo: "owner/app", role: "referenced" }, linked: { source: "human" } });

    // The first read is the baseline: nothing is told of a PR's state as Laisso first finds it.
    await laisso.api("/api/check-now", { method: "POST" });
    await setScene(laisso, ticket.branch, { ...green, tag: "red", head: "bbbbbbb2", checks: [{ id: 2, name: "test", status: "completed", conclusion: "failure", at: "2026-12-22T10:05:00Z" }], comments: [{ id: 201, author: "bob", body: "Flaky?", at: "2026-12-22T10:06:00Z" }] });
    await laisso.api("/api/check-now", { method: "POST" });
    const failing = await listener.seen("the checks failing", (e) => e.kind === "pr.checks");
    expect(failing).toMatchObject({ pr: { head: "bbbbbbb2", branch: ticket.branch, role: "referenced" }, checks: { from: "green", to: "failing", failing: [{ name: "test" }] } });
    await listener.seen("the new comment", (e) => e.kind === "pr.comment");
    expect(listener.events().map((e) => e.kind)).toEqual(["pr.linked", "pr.pushed", "pr.checks", "pr.comment"]);
    expect(listener.events().find((e) => e.kind === "pr.comment")).toMatchObject({ comments: [{ in: "comment", id: "201", author: "bob", body: "Flaky?", own: false }] });
  });
});
