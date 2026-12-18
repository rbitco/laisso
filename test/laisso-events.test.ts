import { describe, it, expect, afterEach } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { startLaissoWithRepos, runCli, makeHome, freePort, serverEnv, waitFor, type Laisso } from "./harness.ts";
import type { IntakeResult, TicketDetail } from "../src/api/views.ts";
import type { LaissoEvent } from "../src/events/event.ts";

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
    expect(second.arrived).toMatchObject({ from: "implement", by: "walk", visit: 1 });
    expect(listener.lines().every((line) => !line.includes("\n"))).toBe(true);
    expect(new Set(listener.events().map((e) => e.id)).size).toBe(listener.events().length);
  });

  it("announces nothing for a Tick that moves no Ticket", async () => {
    const laisso = await laissoWith();
    await admit(laisso);
    const listener = await listen(laisso);
    await laisso.api("/api/check-now", { method: "POST" });
    await new Promise((r) => setTimeout(r, 300));
    expect(listener.events().filter((e) => e.kind === "arrived")).toEqual([]);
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
});
