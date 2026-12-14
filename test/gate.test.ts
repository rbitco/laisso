import { describe, it, expect, afterEach } from "vitest";
import { readdirSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { startLaissoWithRepos, runCli, waitFor, type Laisso, type TrackerReply } from "./harness.ts";
import type { IntakeResult, TicketDetail, TicketView } from "../src/api/views.ts";
import type { TickChange } from "../src/server/tick.ts";

// A Ticket's first Stage gated on its Prerequisites (LASSO-263), end to end through the API, the Tick and the CLI.
const running: Laisso[] = [];
afterEach(async () => {
  while (running.length) await running.pop()!.destroy();
});

// Prerequisites are human Tickets, so nothing runs for them; the gated ones run headless, hanging until stopped.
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

async function laissoWith(concurrency = 2) {
  const started = await startLaissoWithRepos({ app: { pipeline: "solo" } }, { concurrency }, { solo: HUMAN, work: HEADLESS, grill: GRILL });
  running.push(started.laisso);
  await started.laisso.runner.script({ hang: true });
  return { laisso: started.laisso, app: started.repos.app! };
}

const admit = (laisso: Laisso, input: string, pipeline: string, after: string[] = []) =>
  laisso.api<IntakeResult>("/api/tickets", { method: "POST", body: JSON.stringify({ input, repo: "app", pipeline, after }) });
const refused = async (laisso: Laisso, url: string, body: Record<string, unknown>) => {
  const r = await laisso.api<Response>(url, { method: "POST", raw: true, body: JSON.stringify(body) });
  expect(r.status).toBe(400);
  return ((await r.json()) as { error: string }).error;
};
const detailOf = (laisso: Laisso, id: string) => laisso.api<TicketDetail>(`/api/tickets/${id}`);
const pull = (laisso: Laisso, id: string, trigger: string, body: object = {}) => laisso.api<TicketDetail>(`/api/tickets/${id}/${trigger}`, { method: "POST", body: JSON.stringify(body) });
const checkNow = async (laisso: Laisso) => (await laisso.api<{ changes: TickChange[] }>("/api/check-now", { method: "POST" })).changes.map((c) => c.summary);
const short = (id: string) => id.slice(-8);

/** gh's answer to the lookup of the PR, in the given state. */
const PR = "https://github.com/owner/app/pull/7";
const lookup = (state: string): TrackerReply => ({
  tool: "gh",
  match: ["pr view", PR, "--json"],
  once: true,
  stdout: JSON.stringify({ number: 7, url: PR, title: "Prereq", state, headRefName: "feat", baseRefName: "main", author: { login: "alice" } }),
});
/** Link the PR as an Owned PR of `id`, recording `state`; linking again refreshes the recorded state. */
async function linkPr(laisso: Laisso, id: string, state: string) {
  await laisso.tracker.reply(lookup(state), true);
  await laisso.api(`/api/tickets/${id}/prs`, { method: "POST", body: JSON.stringify({ pr: PR }) });
}

describe("a Ticket with Prerequisites", () => {
  it("is Gated until the Prerequisite's Owned PRs are merged, never takes a slot, then starts on the next Tick", async () => {
    const { laisso, app } = await laissoWith();
    const a = await admit(laisso, "Prereq", "solo");
    app.git(["remote", "set-url", "origin", "https://github.com/owner/app.git"]);
    await linkPr(laisso, a.id, "OPEN");
    app.git(["remote", "set-url", "origin", app.origin]);
    const b = await admit(laisso, "Gated", "work", [short(a.id)]);
    const why = `waits on ${short(a.id)} (merged)`;
    expect(b.display).toEqual({ state: "gated", label: "Gated", why });
    expect(b.queue).toBeNull();

    expect(await checkNow(laisso)).toEqual([]);
    const gated = await detailOf(laisso, b.id);
    expect(gated.sessions).toEqual([]);
    expect(gated.display.state).toBe("gated");
    expect(gated.triggers.map((t) => t.action)).toEqual(["abandon"]);
    expect(gated.prerequisites).toMatchObject([{ id: a.id, threshold: "merged", metAt: null, state: "active" }]);
    expect((await laisso.api<TicketView[]>("/api/tickets")).find((t) => t.id === b.id)!.display.why).toBe(why);

    // The terminal board and `laisso status` say what it waits on.
    const status = await runCli(["status", b.id], laisso);
    expect(status.stdout).toContain("Gated");
    expect(status.stdout).toMatch(new RegExp(`${short(a.id)}\\s+merged\\s+waiting`));

    app.git(["remote", "set-url", "origin", "https://github.com/owner/app.git"]);
    await linkPr(laisso, a.id, "MERGED");
    expect(await checkNow(laisso)).toContain("started implement");
    const open = await detailOf(laisso, b.id);
    expect(open.display.state).toBe("running");
    expect(open.prerequisites[0]!.metAt).toBeTruthy();
  });

  it("is not met at @done by a merged PR, only by the Ticket being done, and stays met after", async () => {
    const { laisso } = await laissoWith(1);
    const a = await admit(laisso, "Prereq", "solo");
    const b = await admit(laisso, "Gated", "work", [`${short(a.id)}@done`]);
    expect(b.display.why).toBe(`waits on ${short(a.id)} (done)`);
    await pull(laisso, a.id, "done");
    expect((await detailOf(laisso, a.id)).state).toBe("done");
    expect(await checkNow(laisso)).toContain("started implement");
    const met = (await detailOf(laisso, b.id)).prerequisites[0]!.metAt;
    expect(met).toBeTruthy();
    // Nothing either Ticket does after re-gates it.
    expect((await detailOf(laisso, b.id)).display.state).toBe("running");
    expect((await detailOf(laisso, b.id)).prerequisites[0]!.metAt).toBe(met);
  });

  it("queues when the gate opens with every slot taken", async () => {
    const { laisso } = await laissoWith(1);
    const a = await admit(laisso, "Prereq", "solo");
    const b = await admit(laisso, "Gated", "work", [`${short(a.id)}@done`]);
    const c = await admit(laisso, "Busy", "work");
    expect(await checkNow(laisso)).toEqual(["started implement"]);
    expect((await detailOf(laisso, c.id)).display.state).toBe("running");
    await pull(laisso, a.id, "done");
    await checkNow(laisso);
    const queued = await detailOf(laisso, b.id);
    expect(queued.display.state).toBe("queued");
    expect(queued.queue).toBe(1);
  });

  it("stamps a Prerequisite met at Intake and is not Gated by it", async () => {
    const { laisso } = await laissoWith();
    const a = await admit(laisso, "Prereq", "solo");
    await pull(laisso, a.id, "done");
    const b = await admit(laisso, "After", "work", [short(a.id)]);
    expect(b.display.state).toBe("ready");
    expect((await detailOf(laisso, b.id)).prerequisites[0]!.metAt).toBeTruthy();
  });

  it("refuses every Trigger but Abandon while Gated", async () => {
    const { laisso } = await laissoWith();
    const a = await admit(laisso, "Prereq", "solo");
    const b = await admit(laisso, "Gated", "grill", [short(a.id)]);
    const error = `Ticket ${short(b.id)} is Gated: waits on ${short(a.id)} (merged)`;
    for (const [trigger, body] of [["skip", {}], ["done", {}], ["start", {}], ["terminal", {}], ["send", { stage: "grill" }]] as const) {
      expect(await refused(laisso, `/api/tickets/${b.id}/${trigger}`, body)).toBe(error);
    }
    expect((await pull(laisso, b.id, "abandon")).state).toBe("abandoned");
  });

  it("sends a human first Stage's notice when the gate opens, not at Intake", async () => {
    const { laisso } = await laissoWith();
    const a = await admit(laisso, "Prereq", "solo");
    await waitFor(async () => ((await laisso.notifications()).length >= 1 ? true : null), "the Prerequisite's notice");
    await admit(laisso, "Grill me", "grill", [`${short(a.id)}@done`]);
    await checkNow(laisso);
    expect((await laisso.notifications()).map((n) => n.body)).toEqual(["work needs you"]);
    await pull(laisso, a.id, "done");
    await checkNow(laisso);
    const all = await waitFor(async () => {
      const n = await laisso.notifications();
      return n.some((x) => x.title === "Grill me") ? n : null;
    }, "the gated Ticket's notice");
    expect(all.filter((n) => n.title === "Grill me").map((n) => n.body)).toEqual(["grill needs you"]);
  });

  it("refreshes an untouched branch to the base tip when the gate opens, and keeps one with commits", async () => {
    const { laisso, app } = await laissoWith();
    const a = await admit(laisso, "Prereq", "solo");
    const fresh = await admit(laisso, "Fresh", "work", [`${short(a.id)}@done`]);
    const touched = await admit(laisso, "Touched", "work", [`${short(a.id)}@done`]);
    await writeFile(path.join(touched.worktree, "mine.txt"), "mine\n");
    app.git(["add", "."], touched.worktree);
    app.git(["commit", "-q", "-m", "mine"], touched.worktree);
    const own = app.git(["rev-parse", "HEAD"], touched.worktree);

    // The base moves on while they wait.
    await writeFile(path.join(app.path, "base.txt"), "moved\n");
    app.git(["add", "."]);
    app.git(["commit", "-q", "-m", "base moves"]);
    app.git(["push", "-q", "origin", "main"]);
    const tip = app.git(["rev-parse", "HEAD"]);

    await pull(laisso, a.id, "done");
    await checkNow(laisso);
    expect(app.git(["rev-parse", "HEAD"], fresh.worktree)).toBe(tip);
    expect(app.git(["rev-parse", "HEAD"], touched.worktree)).toBe(own);
    expect(laisso.stdout()).toContain("gate.branch_refreshed");
    expect(laisso.stdout()).toContain("gate.branch_kept");
  });
});

describe("Prerequisites at Intake", () => {
  it("refuses an unknown Ticket, an Abandoned one, a bad threshold and a cycle, leaving nothing behind", async () => {
    const { laisso } = await laissoWith();
    const a = await admit(laisso, "Prereq", "solo");
    const gone = await admit(laisso, "Gone", "solo");
    await pull(laisso, gone.id, "abandon");
    const intake = (after: string[]) => refused(laisso, "/api/tickets", { input: "New", repo: "app", pipeline: "work", after });
    expect(await intake(["NOPE1234"])).toBe("--after NOPE1234: no Ticket matches NOPE1234");
    expect(await intake([short(gone.id)])).toBe(`--after ${short(gone.id)}: ${short(gone.id)} is Abandoned`);
    expect(await intake([`${short(a.id)}@shipped`])).toMatch(/the threshold must be @merged or @done, not @shipped/);
    expect(await intake([short(a.id), `${short(a.id)}@done`])).toBe(`--after ${short(a.id)}@done: ${short(a.id)} is already a Prerequisite`);
    // No new Ticket (the Abandoned one is off the Ledger), and no worktree left behind for one.
    expect((await laisso.api<TicketView[]>("/api/tickets")).map((t) => t.title)).toEqual(["Prereq"]);
    expect(readdirSync(path.join(laisso.home, "tickets")).sort()).toEqual([a.id, gone.id].sort());
  });

  it("takes --after from the CLI, repeatable, and prints Gated", async () => {
    const { laisso } = await laissoWith();
    const a = await admit(laisso, "Prereq", "solo");
    const b = await admit(laisso, "Other", "solo");
    const out = await runCli(["add", "Gated by two", "--repo", "app", "--pipeline", "work", "--after", short(a.id), "--after", `${short(b.id)}@done`, "--yes"], laisso);
    expect(out.stderr).toBe("");
    expect(out.stdout).toContain(`Gated: waits on ${short(a.id)} (merged), ${short(b.id)} (done)`);
  });
});

describe("a Prerequisite that is Abandoned", () => {
  /** The notifications so far for the Ticket titled `title`, once there are at least `count`. */
  const noticesFor = (laisso: Laisso, title: string, count = 1) =>
    waitFor(async () => {
      const n = (await laisso.notifications()).filter((x) => x.title === title);
      return n.length >= count ? n.map((x) => x.body) : null;
    }, `${count} notice(s) for ${title}`);
  /** Every notification for `title` right now. */
  const noticesNow = async (laisso: Laisso, title: string) => (await laisso.notifications()).filter((x) => x.title === title).map((x) => x.body);
  /** Let the notifier and mirror settle so a stray notice would have landed. */
  const settle = async (laisso: Laisso) => {
    await checkNow(laisso);
    await new Promise((r) => setTimeout(r, 200));
  };

  it("Flags the Ticket waiting on it, naming it, with one notification", async () => {
    const { laisso } = await laissoWith();
    const a = await admit(laisso, "Prereq", "solo");
    const b = await admit(laisso, "Gated", "work", [short(a.id)]);
    await pull(laisso, a.id, "abandon");
    const flagged = await detailOf(laisso, b.id);
    expect(flagged.display.state).toBe("flagged");
    expect(flagged.flag).toMatchObject({ reason: "prerequisite.abandoned", detail: `${short(a.id)} was Abandoned` });
    expect(await noticesFor(laisso, "Gated")).toEqual([`prerequisite.abandoned: ${short(a.id)} was Abandoned`]);
    await settle(laisso);
    expect(await noticesNow(laisso, "Gated")).toHaveLength(1);
    expect((await detailOf(laisso, b.id)).sessions).toEqual([]);
  });

  it("leaves a Ticket alone whose Prerequisite on it was already met", async () => {
    const { laisso, app } = await laissoWith();
    const a = await admit(laisso, "Prereq", "solo");
    app.git(["remote", "set-url", "origin", "https://github.com/owner/app.git"]);
    await linkPr(laisso, a.id, "MERGED");
    app.git(["remote", "set-url", "origin", app.origin]);
    const b = await admit(laisso, "After", "work", [short(a.id)]);
    expect((await detailOf(laisso, b.id)).prerequisites[0]!.metAt).toBeTruthy();
    await pull(laisso, a.id, "abandon");
    await settle(laisso);
    const after = await detailOf(laisso, b.id);
    expect(after.flag).toBeNull();
    expect(after.display.state).toBe("running");
    expect(await noticesNow(laisso, "After")).toEqual([]);
  });

  it("meets, not Flags, a Prerequisite whose Owned PR merged before any Tick stamped it", async () => {
    const { laisso, app } = await laissoWith();
    const a = await admit(laisso, "Prereq", "solo");
    const b = await admit(laisso, "Gated", "work", [short(a.id)]);
    app.git(["remote", "set-url", "origin", "https://github.com/owner/app.git"]);
    await linkPr(laisso, a.id, "MERGED");
    app.git(["remote", "set-url", "origin", app.origin]);
    expect((await detailOf(laisso, b.id)).prerequisites[0]!.metAt).toBeNull();
    await pull(laisso, a.id, "abandon");
    const met = await detailOf(laisso, b.id);
    expect(met.flag).toBeNull();
    expect(met.prerequisites[0]!.metAt).toBeTruthy();
    expect(await checkNow(laisso)).toContain("started implement");
    expect(await noticesNow(laisso, "Gated")).toEqual([]);
  });

  it("Flags every Ticket waiting on it, one notification each", async () => {
    const { laisso } = await laissoWith();
    const a = await admit(laisso, "Prereq", "solo");
    const b = await admit(laisso, "First", "work", [short(a.id)]);
    const c = await admit(laisso, "Second", "work", [`${short(a.id)}@done`]);
    await pull(laisso, a.id, "abandon");
    for (const id of [b.id, c.id]) expect((await detailOf(laisso, id)).flag?.reason).toBe("prerequisite.abandoned");
    expect(await noticesFor(laisso, "First")).toHaveLength(1);
    expect(await noticesFor(laisso, "Second")).toHaveLength(1);
    await settle(laisso);
    expect(await noticesNow(laisso, "First")).toHaveLength(1);
    expect(await noticesNow(laisso, "Second")).toHaveLength(1);
  });

  it("does not notify an already Flagged Ticket again, and names both Abandoned Prerequisites", async () => {
    const { laisso } = await laissoWith();
    const a = await admit(laisso, "Prereq", "solo");
    const d = await admit(laisso, "Other", "solo");
    const b = await admit(laisso, "Gated", "work", [short(a.id), short(d.id)]);
    await pull(laisso, a.id, "abandon");
    await pull(laisso, d.id, "abandon");
    expect((await detailOf(laisso, b.id)).flag).toMatchObject({ reason: "prerequisite.abandoned", detail: `${short(a.id)} was Abandoned; ${short(d.id)} was Abandoned` });
    await noticesFor(laisso, "Gated");
    await settle(laisso);
    expect(await noticesNow(laisso, "Gated")).toHaveLength(1);
  });

  it("is waived by Retry: the row goes and the first Stage starts on a refreshed branch", async () => {
    const { laisso } = await laissoWith();
    const a = await admit(laisso, "Prereq", "solo");
    const b = await admit(laisso, "Gated", "work", [short(a.id)]);
    await pull(laisso, a.id, "abandon");
    const retried = await pull(laisso, b.id, "retry");
    expect(retried.flag).toBeNull();
    expect(retried.prerequisites).toEqual([]);
    expect(retried.display.state).not.toBe("gated");
    await waitFor(async () => ((await detailOf(laisso, b.id)).sessions.length === 1 ? true : null), "the implement Session");
    expect(laisso.stdout()).toContain("prerequisite.waived");
    expect(laisso.stdout()).toMatch(/gate\.branch_(refreshed|kept)/);
  });

  it("clears the Flag on Retry but stays Gated on another unmet Prerequisite, starting nothing", async () => {
    const { laisso } = await laissoWith();
    const a = await admit(laisso, "Prereq", "solo");
    const d = await admit(laisso, "Other", "solo");
    const b = await admit(laisso, "Gated", "work", [short(a.id), `${short(d.id)}@done`]);
    await pull(laisso, a.id, "abandon");
    const retried = await pull(laisso, b.id, "retry");
    expect(retried.flag).toBeNull();
    expect(retried.display).toMatchObject({ state: "gated", why: `waits on ${short(d.id)} (done)` });
    expect(retried.prerequisites.map((p) => p.id)).toEqual([d.id]);
    expect(await checkNow(laisso)).toEqual([]);
    expect((await detailOf(laisso, b.id)).sessions).toEqual([]);
    // The gate still opens when the other one is met.
    await pull(laisso, d.id, "done");
    expect(await checkNow(laisso)).toContain("started implement");
  });

  it("is waived by Skip, which moves the Ticket past its first Stage", async () => {
    const { laisso } = await laissoWith();
    const a = await admit(laisso, "Prereq", "solo");
    const b = await admit(laisso, "Gated", "work", [short(a.id)]);
    await pull(laisso, a.id, "abandon");
    const skipped = await pull(laisso, b.id, "skip");
    expect(skipped.state).toBe("done");
    expect(skipped.prerequisites).toEqual([]);
  });

  it("is waived by Mark done, which finishes the first Stage on a refreshed branch", async () => {
    const { laisso } = await laissoWith();
    const a = await admit(laisso, "Prereq", "solo");
    const b = await admit(laisso, "Gated", "work", [short(a.id)]);
    await pull(laisso, a.id, "abandon");
    const done = await pull(laisso, b.id, "done", { override: true });
    expect(done.flag).toBeNull();
    expect(done.state).toBe("done");
    expect(done.prerequisites).toEqual([]);
    expect(laisso.stdout()).toContain("prerequisite.waived");
    expect(laisso.stdout()).toMatch(/gate\.branch_(refreshed|kept)/);
  });

  it("clears the Flag on Skip but stays Gated at the same Stage on another unmet Prerequisite", async () => {
    const { laisso } = await laissoWith();
    const a = await admit(laisso, "Prereq", "solo");
    const d = await admit(laisso, "Other", "solo");
    const b = await admit(laisso, "Gated", "work", [short(a.id), `${short(d.id)}@done`]);
    await pull(laisso, a.id, "abandon");
    const skipped = await pull(laisso, b.id, "skip");
    expect(skipped.flag).toBeNull();
    expect(skipped.state).toBe("active");
    expect(skipped.stage.name).toBe("implement");
    expect(skipped.display).toMatchObject({ state: "gated", why: `waits on ${short(d.id)} (done)` });
    expect(skipped.prerequisites.map((p) => p.id)).toEqual([d.id]);
    expect(await checkNow(laisso)).toEqual([]);
  });

  it("clears the Flag on Mark done but stays Gated on another unmet Prerequisite", async () => {
    const { laisso } = await laissoWith();
    const a = await admit(laisso, "Prereq", "solo");
    const d = await admit(laisso, "Other", "solo");
    const b = await admit(laisso, "Gated", "work", [short(a.id), `${short(d.id)}@done`]);
    await pull(laisso, a.id, "abandon");
    const done = await pull(laisso, b.id, "done", { override: true });
    expect(done.flag).toBeNull();
    expect(done.state).toBe("active");
    expect(done.stage.name).toBe("implement");
    expect(done.display.state).toBe("gated");
    expect(done.prerequisites.map((p) => p.id)).toEqual([d.id]);
  });

  it("is waived by Send, which starts the target Stage on a refreshed branch", async () => {
    const { laisso } = await laissoWith();
    const a = await admit(laisso, "Prereq", "solo");
    const b = await admit(laisso, "Gated", "work", [short(a.id)]);
    await pull(laisso, a.id, "abandon");
    const sent = await pull(laisso, b.id, "send", { stage: "implement" });
    expect(sent.flag).toBeNull();
    expect(sent.prerequisites).toEqual([]);
    expect(sent.display.state).not.toBe("gated");
    await waitFor(async () => ((await detailOf(laisso, b.id)).sessions.length === 1 ? true : null), "the implement Session");
    expect(laisso.stdout()).toContain("prerequisite.waived");
    expect(laisso.stdout()).toMatch(/gate\.branch_(refreshed|kept)/);
  });

  it("is waived by Send, which leaves the Ticket Gated at the target on another unmet Prerequisite", async () => {
    const { laisso } = await laissoWith();
    const a = await admit(laisso, "Prereq", "solo");
    const d = await admit(laisso, "Other", "solo");
    const b = await admit(laisso, "Gated", "work", [short(a.id), `${short(d.id)}@done`]);
    await pull(laisso, a.id, "abandon");
    const sent = await pull(laisso, b.id, "send", { stage: "implement" });
    expect(sent.flag).toBeNull();
    expect(sent.display).toMatchObject({ state: "gated", why: `waits on ${short(d.id)} (done)` });
    expect(sent.prerequisites.map((p) => p.id)).toEqual([d.id]);
    expect(await checkNow(laisso)).toEqual([]);
    expect((await detailOf(laisso, b.id)).sessions).toEqual([]);
  });

  it("is kept when the exit is refused", async () => {
    const { laisso } = await laissoWith();
    const a = await admit(laisso, "Prereq", "solo");
    const b = await admit(laisso, "Gated", "work", [short(a.id)]);
    await pull(laisso, a.id, "abandon");
    expect(await refused(laisso, `/api/tickets/${b.id}/resume`, {})).toBe("no Session of implement to resume; Retry starts a fresh one");
    const still = await detailOf(laisso, b.id);
    expect(still.flag?.reason).toBe("prerequisite.abandoned");
    expect(still.prerequisites).toMatchObject([{ id: a.id, metAt: null, state: "abandoned" }]);
  });
});
