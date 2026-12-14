import { describe, it, expect, afterEach } from "vitest";
import { existsSync, readdirSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { startLaissoWithRepos, runCli, type Laisso, type LaissoConfig, type RepoSpec, type TempRepo } from "./harness.ts";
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
