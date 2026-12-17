import { describe, it, expect, afterEach } from "vitest";
import { existsSync, readdirSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { startLaissoWithRepos, runCli, waitFor, type Laisso, type LaissoConfig, type TrackerReply } from "./harness.ts";
import type { IntakeResult, TicketDetail, TicketView } from "../src/api/views.ts";
import type { TickChange } from "../src/server/tick.ts";
import { replies, repliesFile, setScene, type Scene } from "./scenes.ts";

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

// A Prerequisite that walks through named Stages, all human so a test moves it by Mark done; plan may jump to ship, review may Route back.
const STAGED = `stages:
  - name: plan
    human: true
    prompt: Plan.
    routes:
      jump: { to: ship }
  - name: review
    human: true
    prompt: Review.
    routes:
      back: { to: plan }
  - name: ship
    human: true
    prompt: Ship.
`;

// A human Stage to put ahead of STAGED's plan, so an upgrade gives the Pipeline a new first Stage.
const DESIGN = `stages:
  - name: design
    human: true
    prompt: Design.
`;

async function laissoWith(concurrency = 2) {
  const started = await startLaissoWithRepos({ app: { pipeline: "solo" } }, { concurrency }, { solo: HUMAN, work: HEADLESS, grill: GRILL, staged: STAGED });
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
    expect(await intake([`${short(a.id)}@shipped`])).toMatch(/the threshold must be @merged, @done or @stage:<name>, not @shipped; did you mean @stage:shipped\?/);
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

// A Prerequisite's threshold naming a Stage (LASSO-265): met at that Stage or past it in the other Ticket's pinned Version, or done.
describe("a stage threshold", () => {
  const stageOf = async (laisso: Laisso, id: string) => (await detailOf(laisso, id)).stage.name;
  const edit = (laisso: Laisso, yaml: string) => writeFile(path.join(laisso.home, "pipelines", "staged.yaml"), yaml);
  const upgrade = (laisso: Laisso, id: string) => laisso.api<TicketDetail>(`/api/tickets/${id}/upgrade`, { method: "POST", body: "{}" });

  it("stays Gated before the Stage, opens on the Tick after the other Ticket arrives at it, and stays met after it Routes back", async () => {
    const { laisso } = await laissoWith();
    const a = await admit(laisso, "Prereq", "staged");
    const b = await admit(laisso, "Gated", "work", [`${short(a.id)}@stage:review`]);
    expect(b.display).toEqual({ state: "gated", label: "Gated", why: `waits on ${short(a.id)} (stage review)` });
    expect(await checkNow(laisso)).toEqual([]);
    const gated = await detailOf(laisso, b.id);
    expect(gated.prerequisites).toMatchObject([{ id: a.id, threshold: "stage", stage: "review", thresholdLabel: "stage review", metAt: null }]);
    expect((await runCli(["status", b.id], laisso)).stdout).toMatch(new RegExp(`${short(a.id)}\\s+stage review\\s+waiting`));

    await pull(laisso, a.id, "done");
    expect(await stageOf(laisso, a.id)).toBe("review");
    expect(await checkNow(laisso)).toContain("started implement");
    const met = (await detailOf(laisso, b.id)).prerequisites[0]!.metAt;
    expect(met).toBeTruthy();

    await pull(laisso, a.id, "done", { route: "back" });
    expect(await stageOf(laisso, a.id)).toBe("plan");
    await checkNow(laisso);
    const after = await detailOf(laisso, b.id);
    expect(after.display.state).toBe("running");
    expect(after.prerequisites[0]!.metAt).toBe(met);
  });

  it("opens when the other Ticket jumps past the Stage", async () => {
    const { laisso } = await laissoWith();
    const a = await admit(laisso, "Prereq", "staged");
    const b = await admit(laisso, "Gated", "work", [`${short(a.id)}@stage:review`]);
    await pull(laisso, a.id, "done", { route: "jump" });
    expect(await stageOf(laisso, a.id)).toBe("ship");
    // Done via a Route runs a Tick at once, so the gate may already be open.
    await checkNow(laisso);
    expect((await detailOf(laisso, b.id)).display.state).toBe("running");
    expect((await detailOf(laisso, b.id)).prerequisites[0]!.metAt).toBeTruthy();
  });

  it("opens when the other Ticket reached the Stage and was Routed back before the Tick", async () => {
    const { laisso } = await laissoWith();
    const a = await admit(laisso, "Prereq", "staged");
    const b = await admit(laisso, "Gated", "work", [`${short(a.id)}@stage:review`]);
    await pull(laisso, a.id, "done");
    // Done via a Route runs a Tick at once: the first to see the Ticket after it left review.
    await pull(laisso, a.id, "done", { route: "back" });
    expect(await stageOf(laisso, a.id)).toBe("plan");
    await checkNow(laisso);
    expect((await detailOf(laisso, b.id)).display.state).toBe("running");
  });

  it("is refused at Intake for a Stage the other Ticket's Version lacks, and stored met when already reached", async () => {
    const { laisso } = await laissoWith();
    const a = await admit(laisso, "Prereq", "staged");
    const version = (await detailOf(laisso, a.id)).pipelineVersion;
    expect(await refused(laisso, "/api/tickets", { input: "New", repo: "app", pipeline: "work", after: [`${short(a.id)}@stage:qa`] })).toBe(
      `--after ${short(a.id)}@stage:qa: ${short(a.id)}'s Pipeline (staged v${version}) has no Stage qa; it has plan, review, ship`,
    );
    expect(await refused(laisso, "/api/tickets", { input: "New", repo: "app", pipeline: "work", after: [`${short(a.id)}@review`] })).toMatch(/did you mean @stage:review\?/);
    const b = await admit(laisso, "After", "work", [`${short(a.id)}@stage:plan`]);
    expect(b.display.state).toBe("ready");
    expect((await detailOf(laisso, b.id)).prerequisites[0]).toMatchObject({ thresholdLabel: "stage plan", metAt: expect.any(String) });
  });

  it("Flags the waiting Ticket once when the other is upgraded to a Version without the Stage, and the gate opens only after the Flag is cleared", async () => {
    const { laisso } = await laissoWith();
    const a = await admit(laisso, "Prereq", "staged");
    const b = await admit(laisso, "Gated", "work", [`${short(a.id)}@stage:review`]);
    const c = await admit(laisso, "Met", "work", [`${short(a.id)}@stage:plan`]);
    await edit(laisso, STAGED.replace("  - name: review\n    human: true\n    prompt: Review.\n    routes:\n      back: { to: plan }\n", ""));
    const upgraded = await upgrade(laisso, a.id);
    const flagged = await detailOf(laisso, b.id);
    expect(flagged.flag).toMatchObject({ reason: "prerequisite.stage_missing", detail: `${short(a.id)} was upgraded to staged v${upgraded.pipelineVersion}, which has no Stage review` });
    expect(flagged.triggers.map((t) => [t.action, t.label])).toEqual([["retry", "Clear Flag"], ["abandon", "Abandon"]]);
    // A Prerequisite already met is left alone.
    expect((await detailOf(laisso, c.id)).flag).toBeNull();
    // Nothing but clearing the Flag or Abandon acts on it.
    const gatedError = `Ticket ${short(b.id)} is Gated: waits on ${short(a.id)} (stage review)`;
    expect(await refused(laisso, `/api/tickets/${b.id}/skip`, {})).toBe(gatedError);
    expect(await refused(laisso, `/api/tickets/${b.id}/send`, { stage: "work" })).toBe(gatedError);
    for (const trigger of ["done", "start", "terminal"]) {
      expect(await refused(laisso, `/api/tickets/${b.id}/${trigger}`, {})).toMatch(/is (Gated|Flagged)/);
    }
    expect((await detailOf(laisso, b.id)).flag).not.toBeNull();

    // The other Ticket goes done: the Gate passes over the Flagged Ticket.
    await pull(laisso, a.id, "done");
    expect((await detailOf(laisso, b.id)).flag).not.toBeNull();
    await pull(laisso, a.id, "done");
    expect((await detailOf(laisso, b.id)).flag).not.toBeNull();
    expect((await detailOf(laisso, a.id)).state).toBe("done");
    await checkNow(laisso);
    const passed = await detailOf(laisso, b.id);
    expect(passed.prerequisites[0]!.metAt).toBeNull();
    expect(passed.sessions).toEqual([]);

    // Clearing the Flag leaves it Gated; the next Tick opens it.
    const cleared = await pull(laisso, b.id, "retry");
    expect(cleared.flag).toBeNull();
    expect(cleared.display.state).toBe("gated");
    expect(cleared.sessions).toEqual([]);
    await checkNow(laisso);
    expect((await detailOf(laisso, b.id)).display.state).toBe("running");
  });

  it("keeps a Flagged Gated Ticket on its first Stage, Flagged and without Send to Stage, across its own upgrade", async () => {
    const { laisso } = await laissoWith();
    const a = await admit(laisso, "Prereq", "staged");
    const b = await admit(laisso, "Gated", "staged", [`${short(a.id)}@stage:review`]);
    await edit(laisso, STAGED.replace("  - name: review\n    human: true\n    prompt: Review.\n    routes:\n      back: { to: plan }\n", ""));
    await upgrade(laisso, a.id);
    const flagged = await detailOf(laisso, b.id);
    expect(flagged.flag?.reason).toBe("prerequisite.stage_missing");
    expect(flagged.send).toBeNull();

    expect(await refused(laisso, `/api/tickets/${b.id}/upgrade`, { stage: "ship" })).toMatch(/is Gated: it must land on plan,/);
    const upgraded = await upgrade(laisso, b.id);
    expect(upgraded.stage.name).toBe("plan");
    expect(upgraded.flag?.reason).toBe("prerequisite.stage_missing");
    expect(upgraded.send).toBeNull();
    expect(upgraded.sessions).toEqual([]);
  });

  it("refuses to leave a Gated Ticket on a Stage its upgrade makes no longer first, and lands it on the new first Stage quietly", async () => {
    const { laisso } = await laissoWith();
    const a = await admit(laisso, "Prereq", "staged");
    const b = await admit(laisso, "Gated", "staged", [`${short(a.id)}@stage:review`]);
    await edit(laisso, DESIGN + STAGED.slice("stages:\n".length));
    // Staying on plan would start the Ticket past design once the gate opens.
    expect(await refused(laisso, `/api/tickets/${b.id}/upgrade`, {})).toMatch(/is Gated: it must land on design,/);
    expect(await refused(laisso, `/api/tickets/${b.id}/upgrade`, { stage: "plan" })).toMatch(/is Gated: it must land on design,/);
    const landed = await pull(laisso, b.id, "upgrade", { stage: "design" });
    expect(landed.stage.name).toBe("design");
    expect(landed.flag).toBeNull();
    expect(landed.display.state).toBe("gated");
    expect(landed.sessions).toEqual([]);
    // A later notice, once posted, shows none was posted for the landing before it.
    await pull(laisso, a.id, "done");
    const bodies = await waitFor(async () => {
      const all = (await laisso.notifications()).map((n) => n.body);
      return all.includes("review needs you") ? all : null;
    }, "the Prerequisite's review notice");
    expect(bodies).not.toContain("design needs you");
  });

  it("keeps a Flagged Gated Ticket's Flag when it lands on a new first Stage, and sends no notice", async () => {
    const { laisso } = await laissoWith();
    const a = await admit(laisso, "Prereq", "staged");
    const b = await admit(laisso, "Gated", "staged", [`${short(a.id)}@stage:review`]);
    const without = STAGED.replace("  - name: review\n    human: true\n    prompt: Review.\n    routes:\n      back: { to: plan }\n", "");
    await edit(laisso, without);
    await upgrade(laisso, a.id);
    expect((await detailOf(laisso, b.id)).flag?.reason).toBe("prerequisite.stage_missing");
    await edit(laisso, DESIGN + without.slice("stages:\n".length));
    const landed = await pull(laisso, b.id, "upgrade", { stage: "design" });
    expect(landed.stage.name).toBe("design");
    expect(landed.flag?.reason).toBe("prerequisite.stage_missing");
    expect(landed.sessions).toEqual([]);
    await pull(laisso, a.id, "done");
    const bodies = await waitFor(async () => {
      const all = (await laisso.notifications()).map((n) => n.body);
      return all.includes("ship needs you") ? all : null;
    }, "the Prerequisite's ship notice");
    expect(bodies).not.toContain("design needs you");
  });

  it("stamps the Prerequisite met when the other Ticket reached the Stage, unseen by the Gate, before an upgrade that removes it", async () => {
    const { laisso } = await laissoWith();
    const a = await admit(laisso, "Prereq", "staged");
    const b = await admit(laisso, "Gated", "work", [`${short(a.id)}@stage:review`]);
    const without = STAGED.replace("  - name: review\n    human: true\n    prompt: Review.\n    routes:\n      back: { to: plan }\n", "");
    // Flag the waiting Ticket, so the Gate passes over it, then bring review back.
    await edit(laisso, without);
    await upgrade(laisso, a.id);
    await edit(laisso, STAGED);
    await upgrade(laisso, a.id);
    // The other Ticket reaches review; no Tick stamps the Flagged Ticket's Prerequisite.
    await pull(laisso, a.id, "done");
    expect(await stageOf(laisso, a.id)).toBe("review");
    await checkNow(laisso);
    expect((await detailOf(laisso, b.id)).prerequisites[0]!.metAt).toBeNull();
    await pull(laisso, a.id, "done");
    expect(await stageOf(laisso, a.id)).toBe("ship");
    // The upgrade that removes review counts the Visit by the old Version: met, not stranded.
    await edit(laisso, without);
    await upgrade(laisso, a.id);
    expect((await detailOf(laisso, b.id)).prerequisites[0]!.metAt).toBeTruthy();
  });

  it("does not Flag again on a later upgrade to another Version that also lacks the Stage", async () => {
    const { laisso } = await laissoWith();
    const a = await admit(laisso, "Prereq", "staged");
    const b = await admit(laisso, "Gated", "work", [`${short(a.id)}@stage:review`]);
    const without = STAGED.replace("  - name: review\n    human: true\n    prompt: Review.\n    routes:\n      back: { to: plan }\n", "");
    await edit(laisso, without);
    await upgrade(laisso, a.id);
    expect((await detailOf(laisso, b.id)).flag).toMatchObject({ reason: "prerequisite.stage_missing" });
    expect((await pull(laisso, b.id, "retry")).flag).toBeNull();
    await edit(laisso, without.replace("prompt: Plan.", "prompt: Plan carefully."));
    await upgrade(laisso, a.id);
    const still = await detailOf(laisso, b.id);
    expect(still.flag).toBeNull();
    expect(still.display.state).toBe("gated");
  });

  it("Flags nothing on an upgrade that keeps the Stage", async () => {
    const { laisso } = await laissoWith();
    const a = await admit(laisso, "Prereq", "staged");
    const b = await admit(laisso, "Gated", "work", [`${short(a.id)}@stage:review`]);
    await edit(laisso, STAGED.replace("prompt: Plan.", "prompt: Plan carefully."));
    await upgrade(laisso, a.id);
    const still = await detailOf(laisso, b.id);
    expect(still.flag).toBeNull();
    expect(still.display.state).toBe("gated");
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
    // The Tick the link kicked may be opening the same gate, and then starts the Stage itself.
    await checkNow(laisso);
    expect((await detailOf(laisso, b.id)).sessions.map((s) => s.stage)).toEqual(["implement"]);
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

// A Prerequisite that gates a Stage past the first (LASSO-266): earlier Stages run, and the Ticket is Gated on arrival.
describe("a Prerequisite that gates a later Stage", () => {
  // plan is human so a test leaves it by Mark done; it may Route to implement, or past it to ship.
  const LATER = `stages:
  - name: plan
    human: true
    prompt: Plan.
    routes:
      build: { to: implement }
      jump: { to: ship }
  - name: implement
    prompt: Do the work.
    artifact: commits-on-branch
    routes:
      back: { to: plan }
  - name: ship
    human: true
    prompt: Ship.
`;
  const without = (stage: string, yaml: string) => yaml.replace(new RegExp(`  - name: ${stage}\\n(?:    .*\\n)*`), "");
  const start = async (pipelines: Record<string, string> = {}, config: LaissoConfig = {}) => {
    const started = await startLaissoWithRepos({ app: { pipeline: "solo" } }, { concurrency: 2, ...config }, { solo: HUMAN, staged: STAGED, later: LATER, ...pipelines });
    running.push(started.laisso);
    await started.laisso.runner.script({ hang: true });
    return { laisso: started.laisso, app: started.repos.app! };
  };
  const edit = (laisso: Laisso, name: string, yaml: string) => writeFile(path.join(laisso.home, "pipelines", `${name}.yaml`), yaml);
  const notices = async (laisso: Laisso, title: string) => (await laisso.notifications()).filter((n) => n.title === title).map((n) => n.body);
  const noticed = (laisso: Laisso, title: string, body: string) => waitFor(async () => ((await notices(laisso, title)).includes(body) ? true : null), `the notice "${body}"`);
  /** Nothing has run or been asked of a human at a Ticket Gated on arrival. */
  const expectGated = async (laisso: Laisso, id: string, stage: string, why: string) => {
    await checkNow(laisso);
    const t = await detailOf(laisso, id);
    expect(t.stage.name).toBe(stage);
    expect(t.display).toEqual({ state: "gated", label: "Gated", why: `waits on ${why}` });
    expect(t.flag).toBeNull();
    expect(t.send).toBeNull();
    expect(t.triggers.map((x) => x.action)).toEqual(["abandon"]);
    expect(t.sessions.filter((s) => s.stage === stage)).toEqual([]);
    return t;
  };

  it("runs the Stages before it, is Gated on arrival, then starts on the Tick after it is met, on a refreshed branch", async () => {
    const { laisso, app } = await start();
    const a = await admit(laisso, "Prereq", "solo");
    const b = await admit(laisso, "Later", "later", [`${short(a.id)}@done@gates:implement`]);
    expect(b.display.state).toBe("needs_you");
    await noticed(laisso, "Later", "plan needs you");
    const planning = await detailOf(laisso, b.id);
    expect(planning.prerequisites).toMatchObject([{ id: a.id, threshold: "done", thresholdLabel: "done", gates: "implement", metAt: null }]);
    expect(planning.send).not.toBeNull();
    expect((await runCli(["status", b.id], laisso)).stdout).toMatch(new RegExp(`${short(a.id)}\\s+done\\s+waiting\\s+gates implement`));

    await pull(laisso, b.id, "done");
    await expectGated(laisso, b.id, "implement", `${short(a.id)} (done)`);
    expect(await refused(laisso, `/api/tickets/${b.id}/skip`, {})).toBe(`Ticket ${short(b.id)} is Gated: waits on ${short(a.id)} (done)`);

    await writeFile(path.join(app.path, "base.txt"), "moved\n");
    app.git(["add", "."]);
    app.git(["commit", "-q", "-m", "base moves"]);
    app.git(["push", "-q", "origin", "main"]);
    await pull(laisso, a.id, "done");
    await checkNow(laisso);
    const open = await detailOf(laisso, b.id);
    expect(open.display.state).toBe("running");
    expect(open.prerequisites[0]!.metAt).toBeTruthy();
    expect(app.git(["rev-parse", "HEAD"], b.worktree)).toBe(app.git(["rev-parse", "HEAD"]));
  });

  it("gates the first Stage when it names none, and says so", async () => {
    const { laisso } = await start();
    const a = await admit(laisso, "Prereq", "solo");
    const b = await admit(laisso, "Later", "later", [short(a.id)]);
    expect(b.display.state).toBe("gated");
    expect((await detailOf(laisso, b.id)).prerequisites[0]!.gates).toBe("plan");
  });

  it("gates a human Stage, with one notice, sent when the gate opens", async () => {
    const { laisso } = await start({ later: "stages:\n  - name: plan\n    human: true\n    prompt: Plan.\n  - name: build\n    human: true\n    prompt: Build.\n" });
    const a = await admit(laisso, "Prereq", "solo");
    const b = await admit(laisso, "Later", "later", [`${short(a.id)}@done@gates:build`]);
    await pull(laisso, b.id, "done");
    await expectGated(laisso, b.id, "build", `${short(a.id)} (done)`);
    expect(await notices(laisso, "Later")).not.toContain("build needs you");
    await pull(laisso, a.id, "done");
    await checkNow(laisso);
    await noticed(laisso, "Later", "build needs you");
    await checkNow(laisso);
    expect((await notices(laisso, "Later")).filter((n) => n === "build needs you")).toHaveLength(1);
    expect((await detailOf(laisso, b.id)).display.state).toBe("needs_you");
  });

  for (const [kind, stage] of [["an action", "  - action: mark\n    name: gated\n"], ["a wait", "  - name: gated\n    wait: action mark\n"]] as const) {
    it(`gates ${kind} Stage: its Action does not run until the gate opens`, async () => {
      const ran = path.join(await mkdtemp(path.join(tmpdir(), "laisso-gate-")), "ran");
      const { laisso } = await start(
        { later: `stages:\n  - name: plan\n    human: true\n    prompt: Plan.\n${stage}  - name: ship\n    human: true\n    prompt: Ship.\n` },
        { actions: { mark: { run: `touch '${ran}'` } } },
      );
      const a = await admit(laisso, "Prereq", "solo");
      const b = await admit(laisso, "Later", "later", [`${short(a.id)}@done@gates:gated`]);
      await pull(laisso, b.id, "done");
      await expectGated(laisso, b.id, "gated", `${short(a.id)} (done)`);
      expect(existsSync(ran)).toBe(false);
      await pull(laisso, a.id, "done");
      await waitFor(async () => {
        await checkNow(laisso);
        return (await detailOf(laisso, b.id)).stage.name === "ship" ? true : null;
      }, "the gated Stage to finish");
      expect(existsSync(ran)).toBe(true);
      await rm(path.dirname(ran), { recursive: true, force: true });
    });
  }

  it("is Gated on arrival by a Route, and by a Route that jumps past the Stage", async () => {
    const { laisso } = await start();
    const a = await admit(laisso, "Prereq", "solo");
    const b = await admit(laisso, "Routed", "later", [`${short(a.id)}@done@gates:implement`]);
    const c = await admit(laisso, "Jumped", "later", [`${short(a.id)}@done@gates:implement`]);
    await pull(laisso, b.id, "done", { route: "build" });
    await pull(laisso, c.id, "done", { route: "jump" });
    await expectGated(laisso, b.id, "implement", `${short(a.id)} (done)`);
    await expectGated(laisso, c.id, "ship", `${short(a.id)} (done)`);
    await pull(laisso, a.id, "done");
    await checkNow(laisso);
    expect((await detailOf(laisso, b.id)).display.state).toBe("running");
    expect((await detailOf(laisso, c.id)).display.state).toBe("needs_you");
    await noticed(laisso, "Jumped", "ship needs you: Route jump from plan");
  });

  it("stamps one met before the Ticket gets there, and is never Gated, whatever the other Ticket does after", async () => {
    const { laisso } = await start();
    const a = await admit(laisso, "Prereq", "staged");
    const b = await admit(laisso, "Later", "later", [`${short(a.id)}@stage:review@gates:implement`]);
    await pull(laisso, a.id, "done");
    await checkNow(laisso);
    const planning = await detailOf(laisso, b.id);
    expect(planning.prerequisites[0]!.metAt).toBeTruthy();
    expect(planning.stage.name).toBe("plan");
    expect(laisso.stdout()).not.toContain("gate.opened");
    await pull(laisso, a.id, "done", { route: "back" });
    await pull(laisso, b.id, "done");
    await checkNow(laisso);
    expect((await detailOf(laisso, b.id)).display.state).toBe("running");
  });

  it("stays met when the other Ticket opens another PR after its first merged", async () => {
    const { laisso, app } = await start();
    const a = await admit(laisso, "Prereq", "solo");
    const b = await admit(laisso, "Later", "later", [`${short(a.id)}@gates:implement`]);
    app.git(["remote", "set-url", "origin", "https://github.com/owner/app.git"]);
    await linkPr(laisso, a.id, "MERGED");
    await checkNow(laisso);
    const met = (await detailOf(laisso, b.id)).prerequisites[0]!.metAt;
    expect(met).toBeTruthy();
    await linkPr(laisso, a.id, "OPEN");
    app.git(["remote", "set-url", "origin", app.origin]);
    await pull(laisso, b.id, "done");
    await checkNow(laisso);
    const after = await detailOf(laisso, b.id);
    expect(after.display.state).toBe("running");
    expect(after.prerequisites[0]!.metAt).toBe(met);
  });

  it("opens the gates of two Prerequisites on different Stages one at a time", async () => {
    const { laisso } = await start({ later: "stages:\n  - name: plan\n    human: true\n    prompt: Plan.\n  - name: build\n    human: true\n    prompt: Build.\n  - name: ship\n    human: true\n    prompt: Ship.\n" });
    const a = await admit(laisso, "First", "solo");
    const c = await admit(laisso, "Second", "solo");
    const b = await admit(laisso, "Later", "later", [`${short(a.id)}@done@gates:build`, `${short(c.id)}@done@gates:ship`]);
    await pull(laisso, b.id, "done");
    await expectGated(laisso, b.id, "build", `${short(a.id)} (done)`);
    await pull(laisso, a.id, "done");
    await checkNow(laisso);
    expect((await detailOf(laisso, b.id)).display.state).toBe("needs_you");
    await pull(laisso, b.id, "done");
    await expectGated(laisso, b.id, "ship", `${short(c.id)} (done)`);
    await pull(laisso, c.id, "done");
    await checkNow(laisso);
    expect((await detailOf(laisso, b.id)).display.state).toBe("needs_you");
  });

  it("shows Holding, not Gated, until Start, which makes it Gated; the Stage then begins by itself once met", async () => {
    const { laisso } = await start({ later: LATER.replace("    prompt: Plan.\n", "    prompt: Plan.\n    advance: false\n") });
    const a = await admit(laisso, "Prereq", "solo");
    const b = await admit(laisso, "Later", "later", [`${short(a.id)}@done@gates:implement`]);
    await pull(laisso, b.id, "done");
    const holding = await detailOf(laisso, b.id);
    expect(holding.display.state).toBe("holding");
    expect(holding.triggers.map((t) => t.action)).toContain("start");
    expect((await pull(laisso, b.id, "start")).display.state).toBe("gated");
    await expectGated(laisso, b.id, "implement", `${short(a.id)} (done)`);
    await pull(laisso, a.id, "done");
    await checkNow(laisso);
    expect((await detailOf(laisso, b.id)).display.state).toBe("running");
  });

  it("is Gated again on return after a send back from a Flag, the earlier Stage free to run", async () => {
    const { laisso } = await start();
    const a = await admit(laisso, "Gone", "solo");
    const c = await admit(laisso, "Prereq", "solo");
    // implement waits on one that gets Abandoned; ship on one that stays unmet.
    const b = await admit(laisso, "Later", "later", [`${short(a.id)}@done@gates:implement`, `${short(c.id)}@done@gates:ship`]);
    await pull(laisso, b.id, "done", { route: "jump" });
    await expectGated(laisso, b.id, "ship", `${short(a.id)} (done), ${short(c.id)} (done)`);
    await pull(laisso, a.id, "abandon");
    expect((await detailOf(laisso, b.id)).flag?.reason).toBe("prerequisite.abandoned");
    const sent = await pull(laisso, b.id, "send", { stage: "plan" });
    expect(sent.display.state).toBe("needs_you");
    expect(sent.prerequisites.map((p) => p.id)).toEqual([c.id]);
    await pull(laisso, b.id, "done", { route: "jump" });
    await expectGated(laisso, b.id, "ship", `${short(c.id)} (done)`);
  });

  it("runs the earlier Stage when a Route takes it back before the gate, and is Gated on return", async () => {
    const { laisso } = await start({ later: "stages:\n  - name: plan\n    human: true\n    prompt: Plan.\n  - name: check\n    human: true\n    prompt: Check.\n    routes:\n      back: { to: plan }\n  - name: build\n    human: true\n    prompt: Build.\n" });
    const a = await admit(laisso, "Prereq", "solo");
    const b = await admit(laisso, "Later", "later", [`${short(a.id)}@done@gates:build`]);
    await pull(laisso, b.id, "done");
    expect((await pull(laisso, b.id, "done", { route: "back" })).display.state).toBe("needs_you");
    await pull(laisso, b.id, "done");
    await pull(laisso, b.id, "done");
    await expectGated(laisso, b.id, "build", `${short(a.id)} (done)`);
  });

  it("Flags an Abandoned Prerequisite on arrival, once, not before; Retry waives it and starts the Stage", async () => {
    const { laisso } = await start();
    const a = await admit(laisso, "Prereq", "solo");
    const b = await admit(laisso, "Later", "later", [`${short(a.id)}@gates:implement`]);
    await pull(laisso, a.id, "abandon");
    await checkNow(laisso);
    const planning = await detailOf(laisso, b.id);
    expect(planning.flag).toBeNull();
    expect(planning.display.state).toBe("needs_you");
    const arrived = await pull(laisso, b.id, "done");
    expect(arrived.flag).toMatchObject({ reason: "prerequisite.abandoned", detail: `${short(a.id)} was Abandoned` });
    const body = `prerequisite.abandoned: ${short(a.id)} was Abandoned`;
    await noticed(laisso, "Later", body);
    await checkNow(laisso);
    expect((await notices(laisso, "Later")).filter((n) => n === body)).toHaveLength(1);
    const retried = await pull(laisso, b.id, "retry");
    expect(retried.flag).toBeNull();
    expect(retried.prerequisites).toEqual([]);
    expect(retried.sessions.map((s) => s.stage)).toContain("implement");
  });

  it("keeps an Abandoned Prerequisite of a later Stage when an unrelated Flag is cleared before it", async () => {
    // A check that breaks Flags the wait Stage: nothing to do with the Prerequisite.
    const { laisso } = await start(
      { later: "stages:\n  - name: ci\n    wait: action broken\n  - name: implement\n    prompt: Do the work.\n" },
      { actions: { broken: { run: "exit 3" } } },
    );
    const a = await admit(laisso, "Prereq", "solo");
    const b = await admit(laisso, "Later", "later", [`${short(a.id)}@gates:implement`]);
    await pull(laisso, a.id, "abandon");
    await waitFor(async () => {
      await checkNow(laisso);
      return (await detailOf(laisso, b.id)).flag;
    }, "the unrelated Flag");
    expect((await detailOf(laisso, b.id)).flag!.reason).not.toBe("prerequisite.abandoned");
    const skipped = await pull(laisso, b.id, "skip");
    expect(skipped.stage.name).toBe("implement");
    expect(skipped.prerequisites.map((p) => p.id)).toEqual([a.id]);
    expect(skipped.flag?.reason).toBe("prerequisite.abandoned");
  });

  it("stamps, not Flags, a Stage the other Ticket reached before it was Abandoned", async () => {
    const { laisso } = await start();
    const a = await admit(laisso, "Prereq", "staged");
    const b = await admit(laisso, "Later", "later", [`${short(a.id)}@stage:review@gates:implement`]);
    await pull(laisso, a.id, "done");
    await pull(laisso, a.id, "abandon");
    expect((await detailOf(laisso, b.id)).prerequisites[0]!.metAt).toBeTruthy();
    expect((await pull(laisso, b.id, "done")).flag).toBeNull();
  });

  it("Flags on arrival when the other Ticket was upgraded without the Stage waited for, not before", async () => {
    const { laisso } = await start();
    const a = await admit(laisso, "Prereq", "staged");
    const b = await admit(laisso, "Later", "later", [`${short(a.id)}@stage:review@gates:implement`]);
    await edit(laisso, "staged", without("review", STAGED));
    const upgraded = await pull(laisso, a.id, "upgrade");
    expect((await detailOf(laisso, b.id)).flag).toBeNull();
    const arrived = await pull(laisso, b.id, "done");
    expect(arrived.flag).toMatchObject({ reason: "prerequisite.stage_missing", detail: `${short(a.id)} was upgraded to staged v${upgraded.pipelineVersion}, which has no Stage review` });
    const cleared = await pull(laisso, b.id, "retry");
    expect(cleared.display.state).toBe("gated");
    expect(cleared.sessions.filter((s) => s.stage === "implement")).toEqual([]);
  });

  it("Flags a missing Stage once the Abandoned Prerequisite Flagged before it is waived, then clears to Gated", async () => {
    const { laisso } = await start();
    const a = await admit(laisso, "Gone", "solo");
    const c = await admit(laisso, "Prereq", "staged");
    const after = [`${short(a.id)}@gates:implement`, `${short(c.id)}@stage:review@gates:implement`];
    const retried = await admit(laisso, "Retried", "later", after);
    const skipped = await admit(laisso, "Skipped", "later", after);
    await edit(laisso, "staged", without("review", STAGED));
    await pull(laisso, c.id, "upgrade");
    await pull(laisso, a.id, "abandon");
    const missing = { reason: "prerequisite.stage_missing", detail: `${short(c.id)} was upgraded to staged v2, which has no Stage review` };
    for (const [b, exit] of [[retried, "retry"], [skipped, "skip"]] as const) {
      expect((await pull(laisso, b.id, "done")).flag?.reason).toBe("prerequisite.abandoned");
      const waived = await pull(laisso, b.id, exit);
      expect(waived.flag).toMatchObject(missing);
      expect(waived.stage.name).toBe("implement");
      expect(waived.prerequisites.map((p) => p.id)).toEqual([c.id]);
      expect((await pull(laisso, b.id, "retry")).flag).toBeNull();
      await expectGated(laisso, b.id, "implement", `${short(c.id)} (stage review)`);
    }
  });

  it("Flags a Stage removed while the Ticket was Flagged for an Abandoned Prerequisite, once that is waived", async () => {
    const { laisso } = await start();
    const a = await admit(laisso, "Gone", "solo");
    const c = await admit(laisso, "Prereq", "staged");
    const b = await admit(laisso, "Later", "later", [`${short(a.id)}@gates:implement`, `${short(c.id)}@stage:review@gates:implement`]);
    await pull(laisso, b.id, "done");
    await pull(laisso, a.id, "abandon");
    await edit(laisso, "staged", without("review", STAGED));
    await pull(laisso, c.id, "upgrade");
    expect((await detailOf(laisso, b.id)).flag?.reason).toBe("prerequisite.abandoned");
    expect((await pull(laisso, b.id, "retry")).flag?.reason).toBe("prerequisite.stage_missing");
  });

  it("is Gated on arrival by a Send that jumps past the Stage, and by a Skip", async () => {
    const { laisso } = await start();
    const a = await admit(laisso, "Prereq", "solo");
    const b = await admit(laisso, "Sent", "later", [`${short(a.id)}@done@gates:implement`]);
    const c = await admit(laisso, "Skipped", "later", [`${short(a.id)}@done@gates:implement`]);
    await pull(laisso, b.id, "send", { stage: "ship" });
    await pull(laisso, c.id, "skip");
    await expectGated(laisso, b.id, "ship", `${short(a.id)} (done)`);
    await expectGated(laisso, c.id, "implement", `${short(a.id)} (done)`);
    expect(await notices(laisso, "Sent")).not.toContain("ship needs you");
  });

  it("does not Flag on arrival a Prerequisite already met but not yet stamped, its Stage gone", async () => {
    const { laisso } = await start();
    const a = await admit(laisso, "Prereq", "staged");
    const b = await admit(laisso, "Later", "later", [`${short(a.id)}@stage:review@gates:implement`]);
    await edit(laisso, "staged", without("review", STAGED));
    await pull(laisso, a.id, "upgrade");
    await pull(laisso, a.id, "done", { route: "jump" });
    expect((await pull(laisso, a.id, "done")).state).toBe("done");
    expect((await detailOf(laisso, b.id)).prerequisites[0]!.metAt).toBeNull();
    expect((await pull(laisso, b.id, "done")).flag).toBeNull();
    await checkNow(laisso);
    expect(laisso.stdout()).not.toContain("prerequisite.stage_missing");
    expect((await detailOf(laisso, b.id)).display.state).toBe("running");
  });

  it("refuses its own upgrade to a Version without the gated Stage while unmet, and allows it once met", async () => {
    const { laisso } = await start();
    const a = await admit(laisso, "Prereq", "solo");
    const b = await admit(laisso, "Later", "later", [`${short(a.id)}@done@gates:implement`]);
    await edit(laisso, "later", without("implement", LATER).replace("      build: { to: implement }\n", ""));
    const why = `${short(a.id)} is an unmet Prerequisite that gates implement, which later v2 does not have; upgrade once it is met`;
    expect((await laisso.api<{ unavailable: string | null }>(`/api/tickets/${b.id}/upgrade`)).unavailable).toBe(why);
    expect(await refused(laisso, `/api/tickets/${b.id}/upgrade`, {})).toBe(why);
    await pull(laisso, a.id, "done");
    await checkNow(laisso);
    expect((await pull(laisso, b.id, "upgrade")).pipelineVersion).toBe(2);
  });

  it("may land anywhere on its own upgrade: free before the gated Stage, Gated at it or past it", async () => {
    const { laisso } = await start();
    const a = await admit(laisso, "Prereq", "solo");
    const b = await admit(laisso, "Later", "later", [`${short(a.id)}@done@gates:implement`]);
    await edit(laisso, "later", LATER.replace("prompt: Plan.", "prompt: Plan well."));
    expect((await pull(laisso, b.id, "upgrade", { stage: "ship" })).display.state).toBe("gated");
    await edit(laisso, "later", LATER.replace("prompt: Plan.", "prompt: Plan better."));
    expect((await pull(laisso, b.id, "upgrade", { stage: "plan" })).display.state).toBe("needs_you");
    expect(await notices(laisso, "Later")).not.toContain("ship needs you");
  });

  it("opens when its own upgrade moves the Stage it stays on before the gated one", async () => {
    const { laisso } = await start();
    const a = await admit(laisso, "Prereq", "solo");
    const b = await admit(laisso, "Later", "later", [`${short(a.id)}@done@gates:implement`]);
    await pull(laisso, b.id, "done", { route: "jump" });
    await expectGated(laisso, b.id, "ship", `${short(a.id)} (done)`);
    const ship = "  - name: ship\n    human: true\n    prompt: Ship.\n";
    await edit(laisso, "later", LATER.replace(ship, "").replace("  - name: implement\n", `${ship}  - name: implement\n`));
    const upgraded = await pull(laisso, b.id, "upgrade");
    expect(upgraded.stage.name).toBe("ship");
    expect(upgraded.display.state).toBe("needs_you");
    await noticed(laisso, "Later", "ship needs you: Route jump from plan");
  });

  it("drops a Prerequisite's Flag when its own upgrade moves the Stage it stays on before the gated one", async () => {
    const { laisso } = await start();
    const a = await admit(laisso, "Prereq", "solo");
    const b = await admit(laisso, "Later", "later", [`${short(a.id)}@done@gates:implement`]);
    await pull(laisso, b.id, "done", { route: "jump" });
    await pull(laisso, a.id, "abandon");
    expect((await detailOf(laisso, b.id)).flag?.reason).toBe("prerequisite.abandoned");
    // An upgrade that keeps it past the gate keeps the Flag.
    await edit(laisso, "later", LATER.replace("prompt: Plan.", "prompt: Plan well."));
    expect((await pull(laisso, b.id, "upgrade")).flag?.reason).toBe("prerequisite.abandoned");
    const ship = "  - name: ship\n    human: true\n    prompt: Ship.\n";
    await edit(laisso, "later", LATER.replace(ship, "").replace("  - name: implement\n", `${ship}  - name: implement\n`));
    const upgraded = await pull(laisso, b.id, "upgrade");
    expect(upgraded.flag).toBeNull();
    expect(upgraded.stage.name).toBe("ship");
    expect(upgraded.display.state).toBe("needs_you");
    expect(upgraded.prerequisites.map((p) => p.id)).toEqual([a.id]);
    await noticed(laisso, "Later", "ship needs you: Route jump from plan");
    expect((await pull(laisso, b.id, "done")).flag?.reason).toBe("prerequisite.abandoned");
  });

  it("keeps a Flag that is not a Prerequisite's across that same upgrade", async () => {
    const CI = "  - name: ci\n    wait: action broken\n";
    const PLAN = "  - name: plan\n    human: true\n    prompt: Plan.\n";
    const BUILD = "  - name: build\n    human: true\n    prompt: Build.\n";
    const { laisso } = await start({ later: `stages:\n${PLAN}${CI}${BUILD}` }, { actions: { broken: { run: "exit 3" } } });
    const a = await admit(laisso, "Prereq", "solo");
    const b = await admit(laisso, "Later", "later", [`${short(a.id)}@done@gates:build`]);
    await pull(laisso, b.id, "done");
    const flag = await waitFor(async () => {
      await checkNow(laisso);
      return (await detailOf(laisso, b.id)).flag;
    }, "the unrelated Flag");
    // Past the gate and back before it, staying on ci both times.
    await edit(laisso, "later", `stages:\n${PLAN}${BUILD}${CI}`);
    expect((await pull(laisso, b.id, "upgrade")).flag?.reason).toBe(flag.reason);
    await edit(laisso, "later", `stages:\n${CI}${PLAN}${BUILD}`);
    expect((await pull(laisso, b.id, "upgrade")).flag?.reason).toBe(flag.reason);
  });

  describe("a wait Stage's wallTime", () => {
    const PLAN = "  - name: plan\n    human: true\n    prompt: Plan.\n";
    const CI = "  - name: ci\n    wait: action check\n    budget: { wallTime: 2s }\n";
    const BUILD = "  - name: build\n    human: true\n    prompt: Build.\n";
    const pastLimit = () => new Promise((resolve) => setTimeout(resolve, 2200));

    it("does not run while the Ticket is Gated: the check runs once the gate opens", async () => {
      const { laisso } = await start({ later: `stages:\n${PLAN}${CI}${BUILD}` }, { actions: { check: { run: "true" } } });
      const a = await admit(laisso, "Prereq", "solo");
      const b = await admit(laisso, "Later", "later", [`${short(a.id)}@done@gates:ci`]);
      await pull(laisso, b.id, "done");
      await pastLimit();
      await expectGated(laisso, b.id, "ci", `${short(a.id)} (done)`);
      await pull(laisso, a.id, "done");
      const after = await waitFor(async () => {
        await checkNow(laisso);
        const t = await detailOf(laisso, b.id);
        return t.flag || t.stage.name === "build" ? t : null;
      }, "the wait Stage to finish");
      expect(after.flag).toBeNull();
      expect(after.stage.name).toBe("build");
    });

    it("still runs out once the gate is open and the check is not met", async () => {
      const { laisso } = await start({ later: `stages:\n${PLAN}${CI}${BUILD}` }, { actions: { check: { run: "exit 1" } } });
      const a = await admit(laisso, "Prereq", "solo");
      const b = await admit(laisso, "Later", "later", [`${short(a.id)}@done@gates:ci`]);
      await pull(laisso, b.id, "done");
      await pull(laisso, a.id, "done");
      await checkNow(laisso);
      await pastLimit();
      await checkNow(laisso);
      expect((await detailOf(laisso, b.id)).flag?.reason).toBe("budget.wall_time");
    });

    it("starts afresh when the Ticket's own upgrade opens the gate", async () => {
      const { laisso } = await start({ later: `stages:\n${PLAN}${BUILD}${CI}` }, { actions: { check: { run: "true" } } });
      const a = await admit(laisso, "Prereq", "solo");
      const b = await admit(laisso, "Later", "later", [`${short(a.id)}@done@gates:build`]);
      await pull(laisso, b.id, "send", { stage: "ci" });
      await pastLimit();
      await expectGated(laisso, b.id, "ci", `${short(a.id)} (done)`);
      await edit(laisso, "later", `stages:\n${PLAN}${CI}${BUILD}`);
      await pull(laisso, b.id, "upgrade");
      const after = await waitFor(async () => {
        await checkNow(laisso);
        const t = await detailOf(laisso, b.id);
        return t.flag || t.stage.name === "build" ? t : null;
      }, "the wait Stage to finish");
      expect(after.flag).toBeNull();
    });
  });

  describe("the other Ticket's upgrade, before a Tick sees it reached the Stage", () => {
    const BUILD = "stages:\n  - name: plan\n    human: true\n    prompt: Plan.\n  - name: build\n    human: true\n    prompt: Build.\n";
    const CI = "stages:\n  - name: plan\n    human: true\n    prompt: Plan.\n  - name: ci\n    wait: action check\n    budget: { wallTime: 2s }\n  - name: build\n    human: true\n    prompt: Build.\n";
    const REWORDED = STAGED.replace("prompt: Plan.", "prompt: Plan carefully.");
    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    /** The base moves on, so an untouched branch is stale; returns its new tip. */
    const moveBase = async (app: Awaited<ReturnType<typeof start>>["app"]) => {
      await writeFile(path.join(app.path, "base.txt"), "moved\n");
      app.git(["add", "."]);
      app.git(["commit", "-q", "-m", "base moves"]);
      app.git(["push", "-q", "origin", "main"]);
      return app.git(["rev-parse", "HEAD"]);
    };
    const builds = async (laisso: Laisso) => (await notices(laisso, "Later")).filter((n) => n === "build needs you");

    for (const [kind, yaml] of [["keeps", REWORDED], ["removes", without("review", STAGED)]] as const) {
      it(`opens a human Stage's gate with one notice and a refreshed branch, when it ${kind} the Stage`, async () => {
        const { laisso, app } = await start({ later: BUILD });
        const a = await admit(laisso, "Prereq", "staged");
        const b = await admit(laisso, "Later", "later", [`${short(a.id)}@stage:review@gates:build`]);
        await pull(laisso, b.id, "done");
        await expectGated(laisso, b.id, "build", `${short(a.id)} (stage review)`);
        const tip = await moveBase(app);
        await pull(laisso, a.id, "done");
        // Removing review would strand the Ticket on it, so it walks on to ship first.
        if (kind === "removes") await pull(laisso, a.id, "done");
        await edit(laisso, "staged", yaml);
        await pull(laisso, a.id, "upgrade");
        await noticed(laisso, "Later", "build needs you");
        const open = await detailOf(laisso, b.id);
        expect(open.display.state).toBe("needs_you");
        expect(open.flag).toBeNull();
        expect(open.prerequisites[0]!.metAt).toBeTruthy();
        expect(app.git(["rev-parse", "HEAD"], b.worktree)).toBe(tip);
        await checkNow(laisso);
        await sleep(300);
        expect(await builds(laisso)).toHaveLength(1);
      });
    }

    it("restarts a wait Stage's wallTime", async () => {
      const { laisso } = await start({ later: CI }, { actions: { check: { run: "true" } } });
      const a = await admit(laisso, "Prereq", "staged");
      const b = await admit(laisso, "Later", "later", [`${short(a.id)}@stage:review@gates:ci`]);
      await pull(laisso, b.id, "done");
      await sleep(2200);
      await expectGated(laisso, b.id, "ci", `${short(a.id)} (stage review)`);
      await pull(laisso, a.id, "done");
      await edit(laisso, "staged", REWORDED);
      await pull(laisso, a.id, "upgrade");
      const after = await waitFor(async () => {
        await checkNow(laisso);
        const t = await detailOf(laisso, b.id);
        return t.flag || t.stage.name === "build" ? t : null;
      }, "the wait Stage to finish");
      expect(after.flag).toBeNull();
    });

    it("opens the gate once when it lands while the Tick is refreshing the branch", async () => {
      const { laisso, app } = await start({ later: BUILD });
      const a = await admit(laisso, "Prereq", "staged");
      const b = await admit(laisso, "Later", "later", [`${short(a.id)}@stage:review@gates:build`]);
      await pull(laisso, b.id, "done");
      const tip = await moveBase(app);
      // Every fetch now takes a while, and leaves a line as it starts.
      const dir = await mkdtemp(path.join(tmpdir(), "laisso-fetch-"));
      const fetches = path.join(dir, "fetches");
      app.git(["config", "remote.origin.uploadpack", `echo fetch >> '${fetches}'; sleep 1.5; git-upload-pack`]);
      await pull(laisso, a.id, "done");
      await edit(laisso, "staged", REWORDED);
      const tick = checkNow(laisso);
      await waitFor(async () => (existsSync(fetches) ? true : null), "the Tick's refresh to start");
      expect((await detailOf(laisso, b.id)).display.state).toBe("gated");
      await pull(laisso, a.id, "upgrade");
      await tick;
      await noticed(laisso, "Later", "build needs you");
      await checkNow(laisso);
      await sleep(300);
      expect(await builds(laisso)).toHaveLength(1);
      expect(laisso.stdout().split("gate.opened").length - 1).toBe(1);
      expect(laisso.stdout().split("gate.branch_refreshed").length - 1).toBe(1);
      expect(app.git(["rev-parse", "HEAD"], b.worktree)).toBe(tip);
      await rm(dir, { recursive: true, force: true });
    });

    it("refreshes a Flagged Ticket's branch but starts nothing until its Flag is cleared", async () => {
      const { laisso, app } = await start();
      const a = await admit(laisso, "Prereq", "staged");
      const b = await admit(laisso, "Later", "later", [`${short(a.id)}@stage:review@gates:implement`]);
      await pull(laisso, b.id, "done");
      // Flagged while Gated: review goes, then comes back and is reached.
      await edit(laisso, "staged", without("review", STAGED));
      await pull(laisso, a.id, "upgrade");
      expect((await detailOf(laisso, b.id)).flag?.reason).toBe("prerequisite.stage_missing");
      await edit(laisso, "staged", STAGED);
      await pull(laisso, a.id, "upgrade");
      await pull(laisso, a.id, "done");
      const tip = await moveBase(app);
      await edit(laisso, "staged", REWORDED);
      await pull(laisso, a.id, "upgrade");
      await checkNow(laisso);
      const flagged = await detailOf(laisso, b.id);
      expect(flagged.flag).not.toBeNull();
      expect(flagged.sessions.filter((s) => s.stage === "implement")).toEqual([]);
      expect(app.git(["rev-parse", "HEAD"], b.worktree)).toBe(tip);
      await pull(laisso, b.id, "retry");
      await checkNow(laisso);
      expect((await detailOf(laisso, b.id)).display.state).toBe("running");
    });
  });

  it("does not leave a wait Stage its own upgrade gates while the check was running", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "laisso-check-"));
    const began = path.join(dir, "began");
    const stages = { plan: "  - name: plan\n    human: true\n    prompt: Plan.\n", ci: "  - name: ci\n    wait: action check\n", ship: "  - name: ship\n    human: true\n    prompt: Ship.\n" };
    const { laisso } = await start({ later: `stages:\n${stages.plan}${stages.ci}${stages.ship}` }, { actions: { check: { run: `touch '${began}'; sleep 1.5` } } });
    const a = await admit(laisso, "Prereq", "solo");
    const b = await admit(laisso, "Later", "later", [`${short(a.id)}@done@gates:ship`]);
    await pull(laisso, b.id, "done");
    const tick = checkNow(laisso);
    await waitFor(async () => (existsSync(began) ? true : null), "the check to start");
    await edit(laisso, "later", `stages:\n${stages.plan}${stages.ship}${stages.ci}`);
    await pull(laisso, b.id, "upgrade");
    await tick;
    await expectGated(laisso, b.id, "ci", `${short(a.id)} (done)`);
    expect((await detailOf(laisso, b.id)).state).toBe("active");
    await rm(dir, { recursive: true, force: true });
  });

  // LASSO-276: whatever finishes a Stage after a slow step checks the gate again once the step ends. Each test upgrades
  // the Ticket mid-step to a Version that puts its Stage last, past the gate, so a missed check would make it Done.
  describe("an upgrade that gates the Ticket while a slow step finishes its Stage", () => {
    const PLAN = "  - name: plan\n    human: true\n    prompt: Plan.\n";
    const SHIP = "  - name: ship\n    human: true\n    prompt: Ship.\n";
    const REVIEW = (artifact: string) => `  - name: review\n    prompt: Address the Feedback.\n    repeat: feedback\n    artifact: ${artifact}\n`;
    const WORK = "  - name: work\n    human: true\n    prompt: Work.\n    artifact: action check\n";
    const green: Scene = { tag: "green", checks: [{ id: 1, name: "test", status: "completed", conclusion: "success", at: "2026-09-27T10:00:00Z" }] };
    let dir = "";
    afterEach(async () => {
      if (dir) await rm(dir, { recursive: true, force: true });
      dir = "";
    });
    /** A check Action that is met, slow only on its first run, which leaves a file as it starts. */
    const slowCheck = async () => {
      dir = await mkdtemp(path.join(tmpdir(), "laisso-check-"));
      const began = path.join(dir, "began");
      const run = `if [ ! -e '${began}' ]; then touch '${began}'; sleep 1.5; fi`;
      return { began: () => waitFor(async () => (existsSync(began) ? true : null), "the check to start"), actions: { check: { run } } };
    };
    /** Refused with 400; the error. */
    const refusal = async (pending: Promise<Response>) => {
      const r = await pending;
      expect(r.status).toBe(400);
      return ((await r.json()) as { error: string }).error;
    };
    const rawPull = (laisso: Laisso, id: string, trigger: string, body: object = {}) =>
      laisso.api<Response>(`/api/tickets/${id}/${trigger}`, { method: "POST", raw: true, body: JSON.stringify(body) });
    /** Still active at `stage`, Gated, with its worktree. */
    const stillGated = async (laisso: Laisso, id: string, stage: string, why: string) => {
      const t = await expectGated(laisso, id, stage, why);
      expect(t.state).toBe("active");
      expect(existsSync(t.worktree)).toBe(true);
      return t;
    };

    it("keeps a repeating Stage whose check was met from finishing, until the gate opens", async () => {
      const check = await slowCheck();
      const { laisso } = await start({ loop: `stages:\n${PLAN}${REVIEW("action check")}${SHIP}` }, { actions: check.actions });
      const a = await admit(laisso, "Prereq", "solo");
      const b = await admit(laisso, "Later", "loop", [`${short(a.id)}@done@gates:ship`]);
      await pull(laisso, b.id, "done");
      await setScene(laisso, b.branch, green);
      const tick = checkNow(laisso);
      await check.began();
      await edit(laisso, "loop", `stages:\n${PLAN}${SHIP}${REVIEW("action check")}`);
      await pull(laisso, b.id, "upgrade");
      await tick;
      await stillGated(laisso, b.id, "review", `${short(a.id)} (done)`);
      // Only delayed: once the gate opens, the next poll runs the check again and the Stage finishes.
      await pull(laisso, a.id, "done");
      await checkNow(laisso);
      await checkNow(laisso);
      expect((await detailOf(laisso, b.id)).state).toBe("done");
    });

    it("keeps a repeating Stage whose PR merged from finishing", async () => {
      const { laisso } = await start({ loop: `stages:\n${PLAN}${REVIEW("pr-merged")}${SHIP}` });
      const a = await admit(laisso, "Prereq", "solo");
      const b = await admit(laisso, "Later", "loop", [`${short(a.id)}@done@gates:ship`]);
      await pull(laisso, b.id, "done");
      const merged = replies(b.branch, { ...green, state: "MERGED" });
      // GitHub is slow to say which PR is on the branch.
      const held = merged.map((r) => (r.match.includes(b.branch) ? { ...r, sleepMs: 1500 } : r));
      await writeFile(repliesFile(laisso), JSON.stringify(held));
      const tick = checkNow(laisso);
      await waitFor(async () => ((await laisso.tracker.calls()).some((c) => c.args.includes(b.branch)) ? true : null), "the PR lookup to start");
      await edit(laisso, "loop", `stages:\n${PLAN}${SHIP}${REVIEW("pr-merged")}`);
      await pull(laisso, b.id, "upgrade");
      await tick;
      await stillGated(laisso, b.id, "review", `${short(a.id)} (done)`);
    });

    it("refuses Mark done on a human Stage gated while its artifact was checked", async () => {
      const check = await slowCheck();
      const { laisso } = await start({ human: `stages:\n${PLAN}${WORK}${SHIP}` }, { actions: check.actions });
      const a = await admit(laisso, "Prereq", "solo");
      const b = await admit(laisso, "Later", "human", [`${short(a.id)}@done@gates:ship`]);
      await pull(laisso, b.id, "done");
      const done = rawPull(laisso, b.id, "done");
      await check.began();
      await edit(laisso, "human", `stages:\n${PLAN}${SHIP}${WORK}`);
      await pull(laisso, b.id, "upgrade");
      expect(await refusal(done)).toBe(`Ticket ${short(b.id)} is Gated: waits on ${short(a.id)} (done)`);
      await stillGated(laisso, b.id, "work", `${short(a.id)} (done)`);
    });

    it("refuses Mark done when the new gate's Prerequisite was Abandoned, keeping the Flag and the Prerequisite", async () => {
      const check = await slowCheck();
      const { laisso } = await start({ human: `stages:\n${PLAN}${WORK}${SHIP}` }, { actions: check.actions });
      const x = await admit(laisso, "Gone", "solo");
      const b = await admit(laisso, "Later", "human", [`${short(x.id)}@done@gates:ship`]);
      await pull(laisso, b.id, "done");
      await pull(laisso, x.id, "abandon");
      const done = rawPull(laisso, b.id, "done");
      await check.began();
      await edit(laisso, "human", `stages:\n${PLAN}${SHIP}${WORK}`);
      await pull(laisso, b.id, "upgrade");
      expect(await refusal(done)).toBe(`Ticket ${b.id} changed while its artifact was checked; nothing was done`);
      const t = await detailOf(laisso, b.id);
      expect(t.state).toBe("active");
      expect(t.stage.name).toBe("work");
      expect(t.flag).toMatchObject({ reason: "prerequisite.abandoned" });
      expect(t.prerequisites.map((p) => p.id)).toEqual([x.id]);
      expect(existsSync(t.worktree)).toBe(true);
    });

    it("refuses Mark done when the Ticket was Abandoned while its artifact was checked", async () => {
      const check = await slowCheck();
      const { laisso } = await start({ human: `stages:\n${PLAN}${WORK}${SHIP}` }, { actions: check.actions });
      const b = await admit(laisso, "Later", "human");
      await pull(laisso, b.id, "done");
      const done = rawPull(laisso, b.id, "done");
      await check.began();
      await pull(laisso, b.id, "abandon");
      expect(await refusal(done)).toBe(`Ticket ${b.id} changed while its artifact was checked; nothing was done`);
      expect((await detailOf(laisso, b.id)).state).toBe("abandoned");
    });

    it("keeps a Ticket Gated on another Prerequisite when Skip waives an Abandoned one and an upgrade lands during the refresh", async () => {
      const { laisso, app } = await start();
      const x = await admit(laisso, "Gone", "solo");
      const c = await admit(laisso, "Open", "solo");
      const b = await admit(laisso, "Later", "later", [`${short(x.id)}@done@gates:implement`, `${short(c.id)}@done@gates:ship`]);
      await pull(laisso, b.id, "done");
      await pull(laisso, x.id, "abandon");
      expect((await detailOf(laisso, b.id)).flag?.reason).toBe("prerequisite.abandoned");
      // Every fetch now takes a while, and leaves a line as it starts.
      dir = await mkdtemp(path.join(tmpdir(), "laisso-fetch-"));
      const fetches = path.join(dir, "fetches");
      app.git(["config", "remote.origin.uploadpack", `echo fetch >> '${fetches}'; sleep 1.5; git-upload-pack`]);
      const skipped = rawPull(laisso, b.id, "skip");
      await waitFor(async () => (existsSync(fetches) ? true : null), "the refresh to start");
      await edit(laisso, "later", LATER.replace(SHIP, "").replace("  - name: implement\n", `${SHIP}  - name: implement\n`));
      await pull(laisso, b.id, "upgrade");
      expect((await skipped).status).toBe(200);
      const t = await stillGated(laisso, b.id, "implement", `${short(c.id)} (done)`);
      expect(t.prerequisites.map((p) => p.id)).toEqual([c.id]);
    });
  });

  it("adds a second Prerequisite that loses its Stage to the Flag, with one notice, and raises neither again once cleared", async () => {
    const { laisso } = await start();
    const c = await admit(laisso, "First", "staged");
    const d = await admit(laisso, "Second", "staged");
    const b = await admit(laisso, "Later", "later", [c, d].map((t) => `${short(t.id)}@stage:review@gates:implement`));
    await pull(laisso, b.id, "done");
    await edit(laisso, "staged", without("review", STAGED));
    const lost = (id: string) => `${short(id)} was upgraded to staged v2, which has no Stage review`;
    await pull(laisso, c.id, "upgrade");
    expect((await detailOf(laisso, b.id)).flag).toMatchObject({ reason: "prerequisite.stage_missing", detail: lost(c.id) });
    await pull(laisso, d.id, "upgrade");
    expect((await detailOf(laisso, b.id)).flag).toMatchObject({ reason: "prerequisite.stage_missing", detail: `${lost(c.id)}; ${lost(d.id)}` });
    await noticed(laisso, "Later", `prerequisite.stage_missing: ${lost(c.id)}`);
    expect((await pull(laisso, b.id, "retry")).flag).toBeNull();
    await expectGated(laisso, b.id, "implement", `${short(c.id)} (stage review), ${short(d.id)} (stage review)`);
    expect((await notices(laisso, "Later")).filter((n) => n.startsWith("prerequisite."))).toHaveLength(1);
  });

  describe("an upgrade in place that brings a Gated Ticket under another gate", () => {
    const SHIP = "  - name: ship\n    human: true\n    prompt: Ship.\n";
    const REORDERED = LATER.replace(SHIP, "").replace("  - name: implement\n", `${SHIP}  - name: implement\n`);

    it("Flags it when the new gate's Prerequisite was Abandoned", async () => {
      const { laisso } = await start();
      const c = await admit(laisso, "Open", "solo");
      const x = await admit(laisso, "Gone", "solo");
      const b = await admit(laisso, "Later", "later", [`${short(c.id)}@done@gates:implement`, `${short(x.id)}@done@gates:ship`]);
      await pull(laisso, b.id, "done");
      await pull(laisso, x.id, "abandon");
      await expectGated(laisso, b.id, "implement", `${short(c.id)} (done)`);
      await edit(laisso, "later", REORDERED);
      const upgraded = await pull(laisso, b.id, "upgrade");
      expect(upgraded.stage.name).toBe("implement");
      expect(upgraded.flag).toMatchObject({ reason: "prerequisite.abandoned", detail: `${short(x.id)} was Abandoned` });
    });

    it("Flags only the new gate, not one whose Flag a human cleared", async () => {
      const { laisso } = await start();
      const c = await admit(laisso, "Cleared", "staged");
      const x = await admit(laisso, "New", "staged");
      const b = await admit(laisso, "Later", "later", [`${short(c.id)}@stage:review@gates:implement`, `${short(x.id)}@stage:review@gates:ship`]);
      await pull(laisso, b.id, "done");
      await edit(laisso, "staged", without("review", STAGED));
      await pull(laisso, c.id, "upgrade");
      await pull(laisso, x.id, "upgrade");
      expect((await pull(laisso, b.id, "retry")).flag).toBeNull();
      // An upgrade that brings no new gate raises nothing.
      await edit(laisso, "later", LATER.replace("prompt: Plan.", "prompt: Plan well."));
      expect((await pull(laisso, b.id, "upgrade")).flag).toBeNull();
      await edit(laisso, "later", REORDERED);
      expect((await pull(laisso, b.id, "upgrade")).flag).toMatchObject({
        reason: "prerequisite.stage_missing",
        detail: `${short(x.id)} was upgraded to staged v2, which has no Stage review`,
      });
    });

    it("adds the new gate to a Flag for the same reason", async () => {
      const { laisso } = await start();
      const c = await admit(laisso, "First", "staged");
      const x = await admit(laisso, "New", "staged");
      const b = await admit(laisso, "Later", "later", [`${short(c.id)}@stage:review@gates:implement`, `${short(x.id)}@stage:review@gates:ship`]);
      await pull(laisso, b.id, "done");
      await edit(laisso, "staged", without("review", STAGED));
      await pull(laisso, c.id, "upgrade");
      await pull(laisso, x.id, "upgrade");
      expect((await detailOf(laisso, b.id)).flag?.detail).not.toContain(short(x.id));
      await edit(laisso, "later", REORDERED);
      const flag = (await pull(laisso, b.id, "upgrade")).flag;
      expect(flag?.reason).toBe("prerequisite.stage_missing");
      expect(flag?.detail).toContain(short(c.id));
      expect(flag?.detail).toContain(short(x.id));
    });
  });

  it("is refused at Intake for a Stage this Ticket's Pipeline lacks, leaving nothing behind", async () => {
    const { laisso } = await start();
    const a = await admit(laisso, "Prereq", "solo");
    const after = [`${short(a.id)}@done@gates:qa`];
    expect(await refused(laisso, "/api/tickets", { input: "New", repo: "app", pipeline: "later", after })).toBe(
      `--after ${after[0]}: Pipeline later has no Stage qa to gate; it has plan, implement, ship`,
    );
    expect((await laisso.api<TicketView[]>("/api/tickets")).map((t) => t.title)).toEqual(["Prereq"]);
    expect(readdirSync(path.join(laisso.home, "tickets"))).toEqual([a.id]);
    const detected = await laisso.api<{ notes: string[] }>("/api/intake/detect", { method: "POST", body: JSON.stringify({ input: "New", repo: "app", after: [`${short(a.id)}@gates:implement`] }) });
    expect(detected.notes).toContain(`after ${short(a.id)} (merged): not met yet; implement waits for it`);
  });
});
