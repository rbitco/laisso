import { describe, it, expect, afterEach } from "vitest";
import { existsSync, readdirSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { startLaissoWithRepos, runCli, claudeFixture, type Laisso, type LaissoConfig, type RepoSpec, type TempRepo } from "./harness.ts";
import type { Detection } from "../src/intake/detect.ts";
import type { IntakeResult, TicketDetail } from "../src/api/views.ts";

// A Ticket's Target Branch, named at Intake (LASSO-262): its branch starts there and its PRs go into it.
const running: Laisso[] = [];
afterEach(async () => {
  while (running.length) await running.pop()!.destroy();
});

async function laissoWith(repos: Record<string, RepoSpec> = { app: {} }, extra: LaissoConfig = {}) {
  const started = await startLaissoWithRepos(repos, extra);
  running.push(started.laisso);
  return { laisso: started.laisso, app: started.repos.app! };
}

/** A commit on `branch` in the checkout, made from main; returns its sha. Pushed to origin unless `local`. */
async function branchWith(repo: TempRepo, branch: string, file: string, opts: { local?: boolean } = {}): Promise<string> {
  repo.git(["checkout", "-q", "-b", branch, "main"]);
  await writeFile(path.join(repo.path, file), `${branch}\n`);
  repo.git(["add", "."]);
  repo.git(["commit", "-q", "-m", file]);
  const sha = repo.git(["rev-parse", "HEAD"]);
  if (!opts.local) repo.git(["push", "-q", "origin", branch]);
  repo.git(["checkout", "-q", "main"]);
  return sha;
}

const admit = (laisso: Laisso, body: Record<string, unknown>) => laisso.api<IntakeResult>("/api/tickets", { method: "POST", body: JSON.stringify({ input: "Add dark mode", repo: "app", ...body }) });
const refused = async (laisso: Laisso, url: string, body: Record<string, unknown>) => {
  const r = await laisso.api<Response>(url, { method: "POST", raw: true, body: JSON.stringify({ input: "Add dark mode", repo: "app", ...body }) });
  expect(r.status).toBe(400);
  return ((await r.json()) as { error: string }).error;
};
const head = (repo: TempRepo, worktree: string) => repo.git(["rev-parse", "HEAD"], worktree);

describe("a Target Branch at Intake", () => {
  it("is left unset with none named: the branch starts at origin's default, as before", async () => {
    const { laisso, app } = await laissoWith();
    const t = await admit(laisso, {});
    expect(t.targetBranch).toBeNull();
    expect(head(app, t.worktree)).toBe(app.git(["rev-parse", "origin/main"]));
  });

  it("starts the branch at a branch only origin has, tracking nothing, and records it", async () => {
    const { laisso, app } = await laissoWith();
    const sha = await branchWith(app, "release", "release.txt");
    app.git(["branch", "-D", "release"]);
    const t = await admit(laisso, { target: "release" });
    expect(t.targetBranch).toBe("release");
    expect(head(app, t.worktree)).toBe(sha);
    expect(() => app.git(["rev-parse", "--abbrev-ref", "@{upstream}"], t.worktree)).toThrow();
    expect((await laisso.api<TicketDetail>(`/api/tickets/${t.id}`)).targetBranch).toBe("release");
  });

  it("starts at a local-only branch too", async () => {
    const { laisso, app } = await laissoWith();
    const sha = await branchWith(app, "other-ticket", "other.txt", { local: true });
    const t = await admit(laisso, { target: "other-ticket" });
    expect(t.targetBranch).toBe("other-ticket");
    expect(head(app, t.worktree)).toBe(sha);
  });

  it("prefers origin's copy when the branch is on both", async () => {
    const { laisso, app } = await laissoWith();
    const pushed = await branchWith(app, "release", "release.txt");
    app.git(["checkout", "-q", "release"]);
    await writeFile(path.join(app.path, "local.txt"), "unpushed\n");
    app.git(["add", "."]);
    app.git(["commit", "-q", "-m", "unpushed"]);
    app.git(["checkout", "-q", "main"]);
    const t = await admit(laisso, { target: "release" });
    expect(head(app, t.worktree)).toBe(pushed);
  });

  it("records naming the default branch as no Target Branch", async () => {
    const { laisso } = await laissoWith();
    const d = await laisso.api<Detection>("/api/intake/detect", { method: "POST", body: JSON.stringify({ input: "Add dark mode", repo: "app", target: "main" }) });
    expect(d.target).toEqual({ name: "main", isDefault: true });
    const t = await admit(laisso, { target: "main" });
    expect(t.targetBranch).toBeNull();
  });

  it("refuses a branch that is nowhere, or no branch name at all, at detect and admit, and leaves nothing behind", async () => {
    const { laisso } = await laissoWith();
    const nowhere = "Target Branch nope exists neither locally nor on origin in repo app";
    expect(await refused(laisso, "/api/intake/detect", { target: "nope" })).toBe(nowhere);
    expect(await refused(laisso, "/api/tickets", { target: "nope" })).toBe(nowhere);
    expect(await refused(laisso, "/api/tickets", { target: "bad..name" })).toBe("Target Branch bad..name is not a valid branch name");
    expect(await laisso.api<unknown[]>("/api/tickets")).toEqual([]);
    const tickets = path.join(laisso.home, "tickets");
    expect(existsSync(tickets) ? readdirSync(tickets) : []).toEqual([]);
  });

  it("notes where the branch starts at detect", async () => {
    const { laisso, app } = await laissoWith();
    await branchWith(app, "release", "release.txt");
    const d = await laisso.api<Detection>("/api/intake/detect", { method: "POST", body: JSON.stringify({ input: "Add dark mode", repo: "app", target: "release" }) });
    expect(d.target).toEqual({ name: "release", isDefault: false });
    expect(d.notes).toContain("branch will start from release");
  });
});

describe("a Target Branch for a tracker reference", () => {
  const jira = (key: string, summary: string) => JSON.stringify({ key, fields: { summary, description: null } });

  it("lets an existing Ticket branch win over the Target Branch, which is still recorded", async () => {
    const { laisso, app } = await laissoWith({ app: { tracker: "jira", project: "APP" } });
    await branchWith(app, "release", "release.txt");
    const own = await branchWith(app, "APP-12-add-dark-mode", "own.txt");
    await laisso.tracker.reply({ tool: "acli", match: ["workitem view APP-12"], stdout: jira("APP-12", "Add dark mode") });
    const d = await laisso.api<Detection>("/api/intake/detect", { method: "POST", body: JSON.stringify({ input: "APP-12", target: "release" }) });
    expect(d.notes).toEqual(["existing branch APP-12-add-dark-mode will be checked out"]);
    const t = await laisso.api<IntakeResult>("/api/tickets", { method: "POST", body: JSON.stringify({ input: "APP-12", target: "release" }) });
    expect(t.branchExisted).toBe(true);
    expect(t.targetBranch).toBe("release");
    expect(head(app, t.worktree)).toBe(own);
  });

  it("refuses the Ticket's own branch as its Target Branch", async () => {
    const { laisso, app } = await laissoWith({ app: { tracker: "jira", project: "APP" } });
    await branchWith(app, "APP-12-add-dark-mode", "own.txt");
    await laisso.tracker.reply({ tool: "acli", match: ["workitem view APP-12"], stdout: jira("APP-12", "Add dark mode") });
    const r = await laisso.api<Response>("/api/tickets", { method: "POST", raw: true, body: JSON.stringify({ input: "APP-12", target: "APP-12-add-dark-mode" }) });
    expect(r.status).toBe(400);
    expect(((await r.json()) as { error: string }).error).toBe("Target Branch APP-12-add-dark-mode is the Ticket's own branch; name the branch its work should go into");
  });
});

describe("laisso add --target", () => {
  it("sends the Target Branch, prints it, and laisso status shows it only when one is set", async () => {
    const { laisso, app } = await laissoWith();
    await branchWith(app, "release", "release.txt");
    const r = await runCli(["add", "Add dark mode", "--target", "release", "--yes", "--json"], laisso);
    expect(r.code).toBe(0);
    expect(r.stderr).toContain("target: release");
    expect(r.stderr).toContain("branch will start from release");
    const t = JSON.parse(r.stdout) as IntakeResult;
    expect(t.targetBranch).toBe("release");
    expect((await runCli(["status", t.id], laisso)).stdout).toMatch(/^target:\s+release$/m);

    const plain = JSON.parse((await runCli(["add", "Fix the footer", "--yes", "--json"], laisso)).stdout) as IntakeResult;
    expect((await runCli(["status", plain.id], laisso)).stdout).not.toContain("target:");
  });

  it("fails before the y/N prompt when the Target Branch is nowhere", async () => {
    const { laisso } = await laissoWith();
    const r = await runCli(["add", "Add dark mode", "--target", "nope"], { ...laisso, stdin: "y\n" });
    expect(r).toMatchObject({ code: 1, stderr: "Target Branch nope exists neither locally nor on origin in repo app\n" });
    expect(await laisso.api<unknown[]>("/api/tickets")).toEqual([]);
  });
});

describe("changing the Target Branch after Intake (LASSO-264)", () => {
  const put = (laisso: Laisso, id: string, target: string | null) => laisso.api<Response>(`/api/tickets/${id}/target`, { method: "PUT", raw: true, body: JSON.stringify({ target }) });
  const errorOf = async (r: Response) => ((await r.json()) as { error: string }).error;
  const RUNNER_FIRST = `stages:
  - name: implement
    prompt: Do the work.
`;

  it("moves the branch and answers with the Ticket, changeable until its first Stage starts", async () => {
    const { laisso, app } = await laissoWith();
    const sha = await branchWith(app, "release", "release.txt");
    const t = await admit(laisso, {});
    expect((await laisso.api<TicketDetail>(`/api/tickets/${t.id}`)).targetLocked).toBeNull();
    const r = await put(laisso, t.id, "release");
    expect(r.status).toBe(200);
    const detail = (await r.json()) as TicketDetail;
    expect(detail).toMatchObject({ targetBranch: "release", targetLocked: null });
    expect(head(app, t.worktree)).toBe(sha);
    expect(((await (await put(laisso, t.id, null)).json()) as TicketDetail).targetBranch).toBeNull();
  });

  it("refuses with 409 once refused, 400 for an unknown branch, and 404 for an unknown Ticket", async () => {
    const { laisso, app } = await laissoWith();
    const t = await admit(laisso, {});
    const unknown = await put(laisso, t.id, "nope");
    expect(unknown.status).toBe(400);
    expect(await errorOf(unknown)).toBe("Target Branch nope exists neither locally nor on origin in repo app");
    app.git(["commit", "-q", "--allow-empty", "-m", "work"], t.worktree);
    await branchWith(app, "release", "release.txt");
    const own = await put(laisso, t.id, "release");
    expect(own.status).toBe(409);
    expect(await errorOf(own)).toBe(`branch ${t.branch} has 1 commit of its own on top of main; its Target Branch is fixed`);
    expect((await put(laisso, "NOSUCHTICKET", "release")).status).toBe(404);
  });

  it("is fixed once the first Stage has started, and the Ticket says why", async () => {
    const started = await startLaissoWithRepos({ app: { pipeline: "work" } }, {}, { work: RUNNER_FIRST });
    running.push(started.laisso);
    const { laisso } = started;
    await branchWith(started.repos.app!, "release", "release.txt");
    await laisso.runner.script({ stdout: claudeFixture("success.json") });
    const t = await admit(laisso, { pipeline: "work" });
    await laisso.api("/api/check-now", { method: "POST" });
    const fixed = "implement has started; the Target Branch can change only before the first Stage starts";
    expect((await laisso.api<TicketDetail>(`/api/tickets/${t.id}`)).targetLocked).toBe(fixed);
    const r = await put(laisso, t.id, "release");
    expect(r.status).toBe(409);
    expect(await errorOf(r)).toBe(fixed);
  });

  describe("while a change runs, nothing starts on the Ticket", () => {
    /** Every fetch from origin takes two seconds from now on, so a change is caught mid-flight. */
    const slowOrigin = (app: TempRepo) => app.git(["config", "remote.origin.uploadpack", "sleep 2; git-upload-pack"]);
    /** Start a change, give it time to claim the Ticket, run `during`, then let it finish. */
    async function midChange<T>(laisso: Laisso, id: string, during: () => Promise<T>): Promise<T> {
      const change = put(laisso, id, "release");
      await new Promise((resolve) => setTimeout(resolve, 700));
      const result = await during();
      expect((await change).status).toBe(200);
      return result;
    }
    const checkNow = (laisso: Laisso) => laisso.api<{ changes: Array<{ ticket: string; summary: string }> }>("/api/check-now", { method: "POST" });

    it("a headless Stage waits for the next tick", async () => {
      const started = await startLaissoWithRepos({ app: { pipeline: "work" } }, {}, { work: RUNNER_FIRST });
      running.push(started.laisso);
      const { laisso, repos } = started;
      await branchWith(repos.app!, "release", "release.txt");
      await laisso.runner.script({ stdout: claudeFixture("success.json") });
      const t = await admit(laisso, { pipeline: "work" });
      slowOrigin(repos.app!);
      await midChange(laisso, t.id, () => checkNow(laisso));
      expect((await laisso.api<TicketDetail>(`/api/tickets/${t.id}`)).sessions).toEqual([]);
      await checkNow(laisso);
      expect((await laisso.api<TicketDetail>(`/api/tickets/${t.id}`)).sessions).toHaveLength(1);
    });

    it("an action Stage waits for the next tick", async () => {
      const ACTION_FIRST = `stages:
  - action: note
    name: note
  - name: implement
    human: true
    prompt: Do the work.
`;
      const started = await startLaissoWithRepos({ app: { pipeline: "work" } }, { actions: { note: { run: "echo noted" } } }, { work: ACTION_FIRST });
      running.push(started.laisso);
      const { laisso, repos } = started;
      await branchWith(repos.app!, "release", "release.txt");
      const t = await admit(laisso, { pipeline: "work" });
      slowOrigin(repos.app!);
      await midChange(laisso, t.id, () => checkNow(laisso));
      expect((await laisso.api<TicketDetail>(`/api/tickets/${t.id}`)).sessions).toEqual([]);
      await checkNow(laisso);
      expect((await laisso.api<TicketDetail>(`/api/tickets/${t.id}`)).sessions).toHaveLength(1);
    });

    it("a wait Stage's check waits for the next tick", async () => {
      const WAIT_FIRST = `stages:
  - name: ci
    wait: action check
  - name: implement
    human: true
    prompt: Do the work.
`;
      const started = await startLaissoWithRepos({ app: { pipeline: "work" } }, { actions: { check: { run: "echo red; exit 1" } } }, { work: WAIT_FIRST });
      running.push(started.laisso);
      const { laisso, repos } = started;
      await branchWith(repos.app!, "release", "release.txt");
      const t = await admit(laisso, { pipeline: "work" });
      slowOrigin(repos.app!);
      await midChange(laisso, t.id, () => checkNow(laisso));
      expect((await laisso.api<TicketDetail>(`/api/tickets/${t.id}`)).targetLocked).toBeNull();
      await checkNow(laisso);
      expect((await laisso.api<TicketDetail>(`/api/tickets/${t.id}`)).targetLocked).toBe("ci has started; the Target Branch can change only before the first Stage starts");
    });

    it("a Trigger, such as Open terminal, is refused with a reason", async () => {
      const { laisso, app } = await laissoWith();
      await branchWith(app, "release", "release.txt");
      const t = await admit(laisso, {});
      slowOrigin(app);
      const r = await midChange(laisso, t.id, () => laisso.api<Response>(`/api/tickets/${t.id}/terminal`, { method: "POST", raw: true }));
      expect(r.status).toBe(409);
      expect(await errorOf(r)).toBe(`Ticket ${t.label}'s Target Branch is being changed; try again`);
      expect((await laisso.api<TicketDetail>(`/api/tickets/${t.id}`)).sessions).toEqual([]);
    });
  });
});

describe("laisso target", () => {
  it("changes the Target Branch, back to the default too, and prints it", async () => {
    const { laisso, app } = await laissoWith();
    await branchWith(app, "release", "release.txt");
    const t = await admit(laisso, {});
    expect(await runCli(["target", t.id, "release"], laisso)).toMatchObject({ code: 0, stdout: "target: release\n" });
    expect(await runCli(["target", t.id, "main"], laisso)).toMatchObject({ code: 0, stdout: "target: the repo's default branch\n" });
    const json = await runCli(["target", t.id, "release", "--json"], laisso);
    expect((JSON.parse(json.stdout) as TicketDetail).targetBranch).toBe("release");
  });

  it("exits 1 with the reason when refused, and with usage when a part is missing", async () => {
    const { laisso, app } = await laissoWith();
    await branchWith(app, "release", "release.txt");
    const t = await admit(laisso, {});
    app.git(["push", "-q", "origin", t.branch], t.worktree);
    expect(await runCli(["target", t.id, "release"], laisso)).toMatchObject({ code: 1, stderr: `branch ${t.branch} is on origin; moving it would make the next push diverge, so its Target Branch is fixed\n` });
    expect(await runCli(["target", t.id], laisso)).toMatchObject({ code: 1, stderr: "usage: laisso target <ticket> <branch>\n" });
  });
});

describe("the tick after a Target Branch change", () => {
  it("starts nothing when the target changed while it read the base, so the Stage never runs on the old base", async () => {
    const { Runs } = await import("../src/session/runs.ts");
    const queued = { id: "01TICKET0000000000000000AA", state: "active", stage: "implement", holding_since: null, flagged_at: null, target_branch: "release", worktree: "/nowhere" };
    // The change back to the default finished during the base lookup: the store's row has moved on.
    const fresh: { target_branch: string | null } = { ...queued, target_branch: null };
    const deps = {
      queue: { runnable: () => ({ ready: [{ ticket: queued, pipeline: {}, stage: { name: "implement" } }], problems: [] }), freeSlots: () => 1 },
      tickets: { get: (): { target_branch: string | null } => fresh },
      progress: { gated: () => false },
      busy: () => false,
    };
    const runs = new Runs(deps as unknown as ConstructorParameters<typeof Runs>[0]);
    const launched: unknown[] = [];
    runs.launch = async (...args: unknown[]) => (launched.push(args), "started implement");
    expect(await runs.startRunnable()).toEqual([]);
    expect(launched).toEqual([]);
    // Nor when an upgrade meanwhile put its Stage behind a gate (LASSO-266).
    deps.tickets.get = () => queued;
    deps.progress.gated = () => true;
    expect(await runs.startRunnable()).toEqual([]);
    expect(launched).toEqual([]);
    // With the target as read and no gate, it starts.
    deps.progress.gated = () => false;
    expect(await runs.startRunnable()).toEqual([{ ticket: queued.id, summary: "started implement" }]);
    expect(launched).toHaveLength(1);
  });
});
