import { describe, it, expect, afterEach } from "vitest";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { startLaissoWithRepos, runCli, waitFor, type Laisso, type LaissoConfig, type TempRepo } from "./harness.ts";
import type { IntakeResult, TicketDetail } from "../src/api/views.ts";
import type { TickChange } from "../src/server/tick.ts";

// Editing a Ticket's Prerequisites after Intake (LASSO-268), end to end through the API, the Tick and the CLI.
const running: Laisso[] = [];
afterEach(async () => {
  while (running.length) await running.pop()!.destroy();
});

// Prerequisites are human Tickets, so nothing runs for them; headless Stages hang until stopped.
const HUMAN = `stages:
  - name: work
    human: true
    prompt: Do the work.
`;
const HEADLESS = `stages:
  - name: implement
    prompt: Do the work.
    artifact: commits-on-branch
`;
const GRILL = `stages:
  - name: grill
    human: true
    prompt: Interview me.
`;
// A human Stage first, so a test leaves it by Mark done, then a headless one, then a human one.
const LATER = `stages:
  - name: plan
    human: true
    prompt: Plan.
  - name: implement
    prompt: Do the work.
    artifact: commits-on-branch
  - name: ship
    human: true
    prompt: Ship.
`;
// A headless Stage first, then a human one.
const FLOW = `stages:
  - name: implement
    prompt: Do the work.
  - name: ship
    human: true
    prompt: Ship.
`;
const STAGED = `stages:
  - name: plan
    human: true
    prompt: Plan.
  - name: review
    human: true
    prompt: Review.
`;

async function start(concurrency = 2, extra: LaissoConfig = {}, pipelines: Record<string, string> = {}) {
  const started = await startLaissoWithRepos({ app: { pipeline: "solo" } }, { concurrency, ...extra }, { solo: HUMAN, work: HEADLESS, grill: GRILL, later: LATER, flow: FLOW, staged: STAGED, ...pipelines });
  running.push(started.laisso);
  await started.laisso.runner.script({ hang: true });
  return { laisso: started.laisso, app: started.repos.app! };
}

const admit = (laisso: Laisso, input: string, pipeline: string, after: string[] = [], name?: string) =>
  laisso.api<IntakeResult>("/api/tickets", { method: "POST", body: JSON.stringify({ input, repo: "app", pipeline, after, ...(name ? { name } : {}) }) });
const detailOf = (laisso: Laisso, id: string) => laisso.api<TicketDetail>(`/api/tickets/${id}`);
const pull = (laisso: Laisso, id: string, trigger: string, body: object = {}) => laisso.api<TicketDetail>(`/api/tickets/${id}/${trigger}`, { method: "POST", body: JSON.stringify(body) });
const checkNow = async (laisso: Laisso) => (await laisso.api<{ changes: TickChange[] }>("/api/check-now", { method: "POST" })).changes.map((c) => c.summary);
const short = (id: string) => id.slice(-8);
const route = (id: string) => `/api/tickets/${id}/prerequisites`;
const add = (laisso: Laisso, id: string, after: string) => laisso.api<TicketDetail>(route(id), { method: "POST", body: JSON.stringify({ after }) });
const remove = (laisso: Laisso, id: string, prerequisite: string) => laisso.api<TicketDetail>(route(id), { method: "DELETE", body: JSON.stringify({ prerequisite }) });
/** An edit refused: its status and reason. */
async function refusedEdit(laisso: Laisso, id: string, method: "POST" | "DELETE", body: Record<string, unknown>): Promise<{ status: number; error: string }> {
  const r = await laisso.api<Response>(route(id), { method, raw: true, body: JSON.stringify(body) });
  return { status: r.status, error: ((await r.json()) as { error: string }).error };
}
const refusedAdd = async (laisso: Laisso, id: string, after: string) => {
  const r = await refusedEdit(laisso, id, "POST", { after });
  expect(r.status).toBe(400);
  return r.error;
};
const notices = async (laisso: Laisso, title: string) => (await laisso.notifications()).filter((n) => n.title === title).map((n) => n.body);
const noticed = (laisso: Laisso, title: string, body: string) => waitFor(async () => ((await notices(laisso, title)).includes(body) ? true : null), `the notice "${body}"`);
/** What a Ticket's Prerequisites are, as rows to compare. */
const rowsOf = async (laisso: Laisso, id: string) => (await detailOf(laisso, id)).prerequisites.map((p) => [p.id, p.threshold, p.stage, p.gates, p.metAt === null]);

async function moveBase(app: TempRepo): Promise<string> {
  await writeFile(path.join(app.path, "base.txt"), `moved ${Date.now()}\n`);
  app.git(["add", "."]);
  app.git(["commit", "-q", "-m", "base moves"]);
  app.git(["push", "-q", "origin", "main"]);
  return app.git(["rev-parse", "HEAD"]);
}

describe("adding a Prerequisite after Intake", () => {
  it("gates an unstarted first Stage at once, refuses its Triggers, and opens on the Tick after it is met", async () => {
    const { laisso } = await start();
    const a = await admit(laisso, "Prereq", "solo");
    const b = await admit(laisso, "Later", "later");
    const gated = await add(laisso, b.id, `${short(a.id)}@done`);
    expect(gated.display).toEqual({ state: "gated", label: "Gated", why: `waits on ${short(a.id)} (done)` });
    expect(gated.triggers.map((t) => t.action)).toEqual(["abandon"]);
    expect(gated.prerequisites).toMatchObject([{ id: a.id, threshold: "done", gates: "plan", metAt: null }]);
    expect(laisso.stdout()).toContain("prerequisite.added");

    await pull(laisso, a.id, "done");
    await checkNow(laisso);
    const open = await detailOf(laisso, b.id);
    expect(open.display.state).toBe("needs_you");
    expect(open.prerequisites[0]!.metAt).toBeTruthy();
  });

  it("stores one already met as met, and does not gate", async () => {
    const { laisso } = await start();
    const a = await admit(laisso, "Prereq", "solo");
    await pull(laisso, a.id, "done");
    const b = await admit(laisso, "Later", "later");
    const after = await add(laisso, b.id, short(a.id));
    expect(after.display.state).toBe("needs_you");
    expect(after.prerequisites[0]!.metAt).toBeTruthy();
  });

  it("leaves an earlier Stage to carry on when it gates a later one, and is Gated on arrival there", async () => {
    const { laisso } = await start();
    const a = await admit(laisso, "Prereq", "solo");
    const b = await admit(laisso, "Later", "later");
    const after = await add(laisso, b.id, `${short(a.id)}@done@gates:implement`);
    expect(after.display.state).toBe("needs_you");
    await pull(laisso, b.id, "done");
    await checkNow(laisso);
    const there = await detailOf(laisso, b.id);
    expect(there.stage.name).toBe("implement");
    expect(there.display.state).toBe("gated");
    expect(there.sessions).toEqual([]);
  });

  it("takes a queued Ticket out of the queue", async () => {
    const { laisso } = await start(1);
    const a = await admit(laisso, "Prereq", "solo");
    await admit(laisso, "Busy", "work");
    expect(await checkNow(laisso)).toEqual(["started implement"]);
    const b = await admit(laisso, "Queued", "work");
    await checkNow(laisso);
    expect((await detailOf(laisso, b.id)).display.state).toBe("queued");
    const gated = await add(laisso, b.id, short(a.id));
    expect(gated.display.state).toBe("gated");
    expect(gated.queue).toBeNull();
  });
});

describe("an edit refused", () => {
  it("leaves nothing changed for an unknown, Abandoned or own Ticket, a cycle, or a missing Stage", async () => {
    const { laisso } = await start();
    const a = await admit(laisso, "Prereq", "staged");
    const gone = await admit(laisso, "Gone", "solo");
    await pull(laisso, gone.id, "abandon");
    const b = await admit(laisso, "Waits", "later", [short(a.id)]);
    const c = await admit(laisso, "Chain", "solo", [short(b.id)]);
    const before = await rowsOf(laisso, b.id);

    expect(await refusedAdd(laisso, b.id, "NOPE1234")).toBe("NOPE1234: no Ticket matches NOPE1234");
    expect(await refusedAdd(laisso, b.id, short(gone.id))).toBe(`${short(gone.id)}: ${short(gone.id)} is Abandoned`);
    expect(await refusedAdd(laisso, b.id, short(b.id))).toBe(`${short(b.id)}: a Ticket can't wait on itself`);
    expect(await refusedAdd(laisso, a.id, short(b.id))).toBe(`${short(b.id)}: ${short(b.id)} already waits on this Ticket`);
    expect(await refusedAdd(laisso, a.id, short(c.id))).toBe(`${short(c.id)}: ${short(c.id)} already waits on this Ticket`);
    expect(await refusedAdd(laisso, b.id, `${short(a.id)}@stage:ship`)).toBe(`${short(a.id)}@stage:ship: ${short(a.id)}'s Pipeline (staged v1) has no Stage ship; it has plan, review`);
    expect(await refusedAdd(laisso, b.id, `${short(a.id)}@gates:deploy`)).toBe(`${short(a.id)}@gates:deploy: Pipeline later has no Stage deploy to gate; it has plan, implement, ship`);
    expect(await refusedAdd(laisso, b.id, `${short(a.id)}@shipped`)).toMatch(/^[0-9A-Z]{8}@shipped: the threshold must be/);
    expect(await rowsOf(laisso, b.id)).toEqual(before);
    expect(await rowsOf(laisso, a.id)).toEqual([]);
  });

  it("refuses a Stage the Ticket has started or passed, with a hint", async () => {
    const { laisso } = await start();
    const a = await admit(laisso, "Prereq", "solo");
    const f = await admit(laisso, "Flow", "flow");
    expect(await checkNow(laisso)).toContain("started implement");
    expect(await refusedAdd(laisso, f.id, `${short(a.id)}@done`)).toBe(`${short(a.id)}@done: implement has started on ${short(f.id)}, so it can't wait now; name a later Stage, as in ${short(a.id)}@done@gates:ship`);
    expect(await refusedAdd(laisso, f.id, `${short(a.id)}@gates:implement`)).toMatch(/implement has started/);
    expect(await rowsOf(laisso, f.id)).toEqual([]);
    // A later Stage is fine.
    expect((await add(laisso, f.id, `${short(a.id)}@done@gates:ship`)).display.state).toBe("running");

    const l = await admit(laisso, "Later", "later");
    await pull(laisso, l.id, "done");
    expect(await refusedAdd(laisso, l.id, `${short(a.id)}@gates:plan`)).toBe(`${short(a.id)}@gates:plan: ${short(l.id)} is already past plan, so it can't wait there; name a later Stage, as in ${short(a.id)}@gates:ship`);
  });

  it("refuses a done or Abandoned Ticket, and replacing a met Prerequisite", async () => {
    const { laisso } = await start();
    const a = await admit(laisso, "Prereq", "solo");
    const d = await admit(laisso, "Done", "solo");
    await pull(laisso, d.id, "done");
    const x = await admit(laisso, "Gone", "solo");
    await pull(laisso, x.id, "abandon");
    expect(await refusedAdd(laisso, d.id, short(a.id))).toBe(`Ticket ${short(d.id)} is done; its Prerequisites can't change`);
    expect(await refusedAdd(laisso, x.id, short(a.id))).toBe(`Ticket ${short(x.id)} is abandoned; its Prerequisites can't change`);

    const b = await admit(laisso, "Later", "later", [`${short(d.id)}@done@gates:ship`]);
    expect(await refusedAdd(laisso, b.id, `${short(d.id)}@merged@gates:implement`)).toBe(`${short(d.id)}@merged@gates:implement: ${short(d.id)} is already met; remove it first`);
  });

  it("is refused while the Target Branch is being changed", async () => {
    const { laisso, app } = await start();
    app.git(["checkout", "-q", "-b", "release", "main"]);
    app.git(["push", "-q", "origin", "release"]);
    app.git(["checkout", "-q", "main"]);
    const a = await admit(laisso, "Prereq", "solo");
    const b = await admit(laisso, "Later", "later");
    app.git(["config", "remote.origin.uploadpack", "sleep 2; git-upload-pack"]);
    const change = laisso.api<Response>(`/api/tickets/${b.id}/target`, { method: "PUT", raw: true, body: JSON.stringify({ target: "release" }) });
    await new Promise((resolve) => setTimeout(resolve, 700));
    const r = await refusedEdit(laisso, b.id, "POST", { after: short(a.id) });
    expect((await change).status).toBe(200);
    expect(r).toEqual({ status: 409, error: `Ticket ${short(b.id)}'s Target Branch is being changed; try again` });
    expect(await rowsOf(laisso, b.id)).toEqual([]);
  });
});

describe("replacing a Prerequisite", () => {
  it("changes its threshold in one write, still Gated, nothing started", async () => {
    const { laisso } = await start();
    const a = await admit(laisso, "Prereq", "solo");
    const b = await admit(laisso, "Gated", "work", [short(a.id)]);
    const replaced = await add(laisso, b.id, `${short(a.id)}@done`);
    expect(replaced.display).toMatchObject({ state: "gated", why: `waits on ${short(a.id)} (done)` });
    expect(replaced.prerequisites).toMatchObject([{ id: a.id, threshold: "done", metAt: null }]);
    expect(await checkNow(laisso)).toEqual([]);
    expect((await detailOf(laisso, b.id)).sessions).toEqual([]);
    expect(laisso.stdout()).toContain("prerequisite.replaced");
  });

  it("opens the gate when it moves to a later Stage: the branch is refreshed and the Stage starts on the next Tick", async () => {
    const { laisso, app } = await start();
    const a = await admit(laisso, "Prereq", "solo");
    const b = await admit(laisso, "Flow", "flow", [short(a.id)]);
    const tip = await moveBase(app);
    const moved = await add(laisso, b.id, `${short(a.id)}@gates:ship`);
    expect(moved.display.state).not.toBe("gated");
    expect(app.git(["rev-parse", "HEAD"], b.worktree)).toBe(tip);
    expect(laisso.stdout()).toContain("gate.opened");
    await waitFor(async () => ((await detailOf(laisso, b.id)).sessions.length === 1 ? true : null), "the implement Session");
  });
});

describe("removing a Prerequisite", () => {
  it("lets a Gated headless Stage start on the next Tick, on a refreshed branch", async () => {
    const { laisso, app } = await start();
    const a = await admit(laisso, "Prereq", "solo");
    const b = await admit(laisso, "Gated", "work", [short(a.id)]);
    const tip = await moveBase(app);
    const removed = await remove(laisso, b.id, short(a.id));
    expect(removed.prerequisites).toEqual([]);
    expect(removed.display.state).not.toBe("gated");
    expect(app.git(["rev-parse", "HEAD"], b.worktree)).toBe(tip);
    expect(laisso.stdout()).toContain("prerequisite.removed");
    await waitFor(async () => ((await detailOf(laisso, b.id)).sessions.length === 1 ? true : null), "the implement Session");
  });

  it("sends a human first Stage's notice once the gate opens", async () => {
    const { laisso } = await start();
    const a = await admit(laisso, "Prereq", "solo");
    const b = await admit(laisso, "Grill me", "grill", [short(a.id)]);
    expect(await notices(laisso, "Grill me")).toEqual([]);
    await remove(laisso, b.id, short(a.id));
    await noticed(laisso, "Grill me", "grill needs you");
  });

  it("keeps the Ticket Gated on another, naming it", async () => {
    const { laisso } = await start();
    const a = await admit(laisso, "Prereq", "solo");
    const d = await admit(laisso, "Other", "solo");
    const b = await admit(laisso, "Gated", "work", [short(a.id), `${short(d.id)}@done`]);
    const left = await remove(laisso, b.id, short(a.id));
    expect(left.display).toMatchObject({ state: "gated", why: `waits on ${short(d.id)} (done)` });
    expect(await checkNow(laisso)).toEqual([]);
  });

  it("removes a met one and changes nothing else", async () => {
    const { laisso } = await start();
    const a = await admit(laisso, "Prereq", "solo");
    await pull(laisso, a.id, "done");
    const b = await admit(laisso, "Later", "later", [short(a.id)]);
    const removed = await remove(laisso, b.id, short(a.id));
    expect(removed.prerequisites).toEqual([]);
    expect(removed.display.state).toBe("needs_you");
  });

  it("answers 404 for one not on the Ticket, and refuses a threshold", async () => {
    const { laisso } = await start();
    const a = await admit(laisso, "Prereq", "solo");
    const b = await admit(laisso, "Later", "later");
    expect(await refusedEdit(laisso, b.id, "DELETE", { prerequisite: short(a.id) })).toEqual({ status: 404, error: `${short(a.id)} is not a Prerequisite of ${short(b.id)}` });
    expect(await refusedEdit(laisso, b.id, "DELETE", { prerequisite: `${short(a.id)}@done` })).toEqual({ status: 400, error: "remove takes only the Ticket, not @done" });
  });

  it("matches the Ticket waited on, not a newer one by the same name", async () => {
    const { laisso } = await start();
    const a = await admit(laisso, "Prereq", "solo", [], "dep");
    const b = await admit(laisso, "Gated", "later", [short(a.id)]);
    await pull(laisso, a.id, "abandon");
    await admit(laisso, "Prereq again", "solo", [], "dep");
    const removed = await remove(laisso, b.id, "dep");
    expect(removed.prerequisites).toEqual([]);
  });
});

describe("removing a Prerequisite a Flag is about", () => {
  it("clears prerequisite.abandoned and lets the Stage start", async () => {
    const { laisso } = await start();
    const a = await admit(laisso, "Prereq", "solo");
    const b = await admit(laisso, "Gated", "work", [short(a.id)]);
    await pull(laisso, a.id, "abandon");
    expect((await detailOf(laisso, b.id)).flag?.reason).toBe("prerequisite.abandoned");
    const cleared = await remove(laisso, b.id, short(a.id));
    expect(cleared.flag).toBeNull();
    await waitFor(async () => ((await detailOf(laisso, b.id)).sessions.length === 1 ? true : null), "the implement Session");
  });

  it("keeps the Flag while another Abandoned one gates, naming only that one", async () => {
    const { laisso } = await start();
    const a = await admit(laisso, "Prereq", "solo");
    const d = await admit(laisso, "Other", "solo");
    const b = await admit(laisso, "Gated", "work", [short(a.id), short(d.id)]);
    await pull(laisso, a.id, "abandon");
    await pull(laisso, d.id, "abandon");
    const kept = await remove(laisso, b.id, short(a.id));
    expect(kept.flag).toMatchObject({ reason: "prerequisite.abandoned", detail: `${short(d.id)} was Abandoned` });
  });

  it("clears the Flag and leaves the Ticket Gated on another unmet one", async () => {
    const { laisso } = await start();
    const a = await admit(laisso, "Prereq", "solo");
    const d = await admit(laisso, "Other", "solo");
    const b = await admit(laisso, "Gated", "work", [short(a.id), `${short(d.id)}@done`]);
    await pull(laisso, a.id, "abandon");
    const gated = await remove(laisso, b.id, short(a.id));
    expect(gated.flag).toBeNull();
    expect(gated.display).toMatchObject({ state: "gated", why: `waits on ${short(d.id)} (done)` });
    expect(await checkNow(laisso)).toEqual([]);
  });

  it("keeps a Flag of another reason", async () => {
    const { laisso } = await start(2, { actions: { broken: { run: "exit 3" } } }, { later: "stages:\n  - name: ci\n    wait: action broken\n  - name: implement\n    prompt: Do the work.\n" });
    const a = await admit(laisso, "Prereq", "solo");
    const b = await admit(laisso, "Later", "later", [`${short(a.id)}@gates:implement`]);
    const flag = await waitFor(async () => {
      await checkNow(laisso);
      return (await detailOf(laisso, b.id)).flag;
    }, "the unrelated Flag");
    const removed = await remove(laisso, b.id, short(a.id));
    expect(removed.prerequisites).toEqual([]);
    expect(removed.flag).toEqual(flag);
  });
});

describe("laisso after", () => {
  it("adds and removes, printing the after block and the state", async () => {
    const { laisso } = await start();
    const a = await admit(laisso, "Prereq", "solo");
    const b = await admit(laisso, "Later", "later");
    const added = await runCli(["after", b.id, "add", `${short(a.id)}@done@gates:implement`], laisso);
    expect(added.code).toBe(0);
    expect(added.stdout).toMatch(new RegExp(`after:\\n  ${short(a.id)}\\s+done\\s+waiting\\s+gates implement\\n`));
    expect(added.stdout).toContain("state:     Needs you");
    const replaced = await runCli(["after", b.id, "add", `${short(a.id)}@done`], laisso);
    expect(replaced.stdout).toContain(`state:     Gated (waits on ${short(a.id)} (done))`);
    const json = await runCli(["after", b.id, "remove", short(a.id), "--json"], laisso);
    expect((JSON.parse(json.stdout) as TicketDetail).prerequisites).toEqual([]);
    const removed = await runCli(["after", b.id, "remove", short(a.id)], laisso);
    expect(removed).toMatchObject({ code: 1, stderr: `${short(a.id)} is not a Prerequisite of ${short(b.id)}\n` });
  });

  it("exits 1 with the reason when refused, and with usage when a part is missing", async () => {
    const { laisso } = await start();
    const b = await admit(laisso, "Later", "later");
    expect(await runCli(["after", b.id, "add", "NOPE1234"], laisso)).toMatchObject({ code: 1, stderr: "NOPE1234: no Ticket matches NOPE1234\n" });
    for (const args of [["after"], ["after", b.id], ["after", b.id, "add"], ["after", b.id, "drop", "X"]]) {
      const out = await runCli(args, laisso);
      expect(out.code).toBe(1);
      expect(out.stderr).toMatch(/^usage: laisso after <ticket> add/);
    }
  });
});
