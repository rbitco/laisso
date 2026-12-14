import { describe, it, expect, afterEach } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { makeRepo, type TempRepo } from "./harness.ts";
import { Git } from "../src/git.ts";
import { Store } from "../src/store/store.ts";
import { Tickets, type TicketRow } from "../src/store/tickets.ts";
import { Sessions } from "../src/store/sessions.ts";
import { Visits } from "../src/store/visits.ts";
import { Retarget, RetargetError, targetLock } from "../src/intake/retarget.ts";
import { IntakeError } from "../src/intake/intake.ts";
import type { Logger } from "../src/server/log.ts";

// Changing a Ticket's Target Branch before its first Stage (LASSO-264), against a real repo with an origin.
const quiet: Logger = { info: () => undefined, warn: () => undefined, error: () => undefined } as unknown as Logger;
const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

const BRANCH = "LASSO-1-add-dark-mode";

interface Scene {
  repo: TempRepo;
  worktree: string;
  tickets: Tickets;
  sessions: Sessions;
  visits: Visits;
  ticket: TicketRow;
  retarget: Retarget;
  head: () => string;
}

/** A Ticket on its first Visit with a fresh branch from main in its own worktree, as Intake leaves it. */
async function scene(opts: { target?: string | null; gitFor?: (worktree: string) => Git; checkRunning?: (ticket: string) => boolean } = {}): Promise<Scene> {
  const dir = await mkdtemp(path.join(tmpdir(), "laisso-retarget-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const repo = await makeRepo(path.join(dir, "repos"));
  await branchWith(repo, "release", "release.txt");
  const worktree = path.join(dir, "worktree");
  await new Git(repo.path).addWorktree(worktree, BRANCH, { target: opts.target ?? null });
  const store = new Store(path.join(dir, "laisso.db"));
  cleanup.push(() => store.close());
  const tickets = new Tickets(store.db);
  const sessions = new Sessions(store.db);
  const visits = new Visits(store.db);
  const ticket = tickets.insert({ id: "01TICKET0000000000000000AA", repo: "app", reference: null, origin: "prompt", prompt: "Add dark mode", title: "Add dark mode", body: null, pipeline: "work", pipeline_version: null, stage: "plan", branch: BRANCH, target_branch: opts.target ?? null, worktree });
  const retarget = new Retarget({ tickets, sessions, visits, log: quiet, gitFor: opts.gitFor, checkRunning: opts.checkRunning });
  return { repo, worktree, tickets, sessions, visits, ticket, retarget, head: () => repo.git(["rev-parse", "HEAD"], worktree) };
}

/** A commit on `branch` made from main; returns its sha. Pushed to origin, and the local branch deleted, unless `local`. */
async function branchWith(repo: TempRepo, branch: string, file: string, opts: { local?: boolean } = {}): Promise<string> {
  repo.git(["checkout", "-q", "-b", branch, "main"]);
  await writeFile(path.join(repo.path, file), `${branch}\n`);
  repo.git(["add", "."]);
  repo.git(["commit", "-q", "-m", file]);
  const sha = repo.git(["rev-parse", "HEAD"]);
  repo.git(["checkout", "-q", "main"]);
  if (!opts.local) {
    repo.git(["push", "-q", "origin", branch]);
    repo.git(["branch", "-q", "-D", branch]);
  }
  return sha;
}

const session = (s: Scene, mode: "headless" | "terminal" | "action" = "headless") =>
  s.sessions.insert({ id: `s-${mode}`, ticket: s.ticket.id, stage: "plan", stage_snapshot: "{}", mode, started_by: "auto", stdout_path: null, limits_honoured: "[]" });

/** Refused with `message`, and nothing changed: the stored target and the branch's head are as they were. */
async function refused(s: Scene, target: string | null, message: string | RegExp, kind: typeof RetargetError | typeof IntakeError = RetargetError) {
  const before = { target: s.tickets.get(s.ticket.id)!.target_branch, head: s.head() };
  const error = await s.retarget.change(s.tickets.get(s.ticket.id)!, target).then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(kind);
  if (typeof message === "string") expect((error as Error).message).toBe(message);
  else expect((error as Error).message).toMatch(message);
  expect({ target: s.tickets.get(s.ticket.id)!.target_branch, head: s.head() }).toEqual(before);
  expect(s.retarget.busy(s.ticket.id)).toBe(false);
}

describe("changing the Target Branch before the first Stage", () => {
  it("moves a fresh Ticket's branch to start from a branch only origin has", async () => {
    const s = await scene();
    const updated = await s.retarget.change(s.ticket, "release");
    expect(updated.target_branch).toBe("release");
    expect(s.head()).toBe(s.repo.git(["rev-parse", "origin/release"]));
    // Still tracking nothing: a push names the Ticket's branch, never the target.
    expect(() => s.repo.git(["rev-parse", "--abbrev-ref", "@{upstream}"], s.worktree)).toThrow();
  });

  it("moves to a branch only the local checkout has", async () => {
    const s = await scene();
    const sha = await branchWith(s.repo, "other-ticket", "other.txt", { local: true });
    expect((await s.retarget.change(s.ticket, "other-ticket")).target_branch).toBe("other-ticket");
    expect(s.head()).toBe(sha);
  });

  it("goes back to the default branch, stored as none, whether named or null", async () => {
    const s = await scene({ target: "release" });
    expect((await s.retarget.change(s.ticket, "main")).target_branch).toBeNull();
    expect(s.head()).toBe(s.repo.git(["rev-parse", "origin/main"]));
    expect(s.repo.git(["rev-parse", "--abbrev-ref", "@{upstream}"], s.worktree)).toBe("origin/main");
    await s.retarget.change(s.tickets.get(s.ticket.id)!, "release");
    expect((await s.retarget.change(s.tickets.get(s.ticket.id)!, null)).target_branch).toBeNull();
    expect(s.head()).toBe(s.repo.git(["rev-parse", "origin/main"]));
  });

  it("fetches before going back to the default branch, so it starts from origin's latest", async () => {
    const s = await scene({ target: "release" });
    // origin/main moves on after the worktree's last fetch.
    const elsewhere = path.join(path.dirname(s.worktree), "elsewhere");
    s.repo.git(["clone", "-q", s.repo.origin, elsewhere]);
    await writeFile(path.join(elsewhere, "later.txt"), "later\n");
    s.repo.git(["add", "."], elsewhere);
    s.repo.git(["commit", "-q", "-m", "later"], elsewhere);
    s.repo.git(["push", "-q", "origin", "main"], elsewhere);
    const latest = s.repo.git(["rev-parse", "HEAD"], elsewhere);
    await s.retarget.change(s.tickets.get(s.ticket.id)!, null);
    expect(s.head()).toBe(latest);
  });

  it("stores the new target even when setting the upstream fails", async () => {
    const s = await scene({
      target: "release",
      gitFor: (worktree) =>
        new (class extends Git {
          override async setUpstream(): Promise<void> {
            throw new Error("no upstream for you");
          }
        })(worktree),
    });
    expect((await s.retarget.change(s.ticket, null)).target_branch).toBeNull();
    expect(s.tickets.get(s.ticket.id)!.target_branch).toBeNull();
    expect(s.head()).toBe(s.repo.git(["rev-parse", "origin/main"]));
  });

  it("does nothing for the target it already has", async () => {
    const s = await scene({ target: "release" });
    const before = s.tickets.get(s.ticket.id)!;
    const same = await s.retarget.change(before, "release");
    expect(same.updated_at).toBe(before.updated_at);
    expect(s.head()).toBe(s.repo.git(["rev-parse", "origin/release"]));
  });

  it("is allowed while Flagged or holding", async () => {
    const s = await scene();
    s.tickets.update(s.ticket.id, { flagged_at: new Date().toISOString(), flag_reason: "pipeline.missing", flag_detail: "gone" });
    expect((await s.retarget.change(s.tickets.get(s.ticket.id)!, "release")).target_branch).toBe("release");
    s.tickets.update(s.ticket.id, { flagged_at: null, holding_since: new Date().toISOString() });
    expect((await s.retarget.change(s.tickets.get(s.ticket.id)!, null)).target_branch).toBeNull();
  });

  it("keeps untracked files, such as .laisso/", async () => {
    const s = await scene();
    await writeFile(path.join(s.worktree, "notes.txt"), "mine\n");
    await s.retarget.change(s.ticket, "release");
    expect(await readFile(path.join(s.worktree, "notes.txt"), "utf8")).toBe("mine\n");
  });
});

describe("a Target Branch change refused", () => {
  const FIXED = "the Target Branch can change only before the first Stage starts";

  it("once any Session has started", async () => {
    for (const mode of ["headless", "terminal", "action"] as const) {
      const s = await scene();
      session(s, mode);
      await refused(s, "release", `plan has started; ${FIXED}`);
    }
  });

  it("after leaving the first Visit", async () => {
    const s = await scene();
    s.tickets.arrive(s.ticket.id, { stage: "build", arrived_by: "send" });
    await refused(s, "release", `Ticket ${s.ticket.id.slice(-8)} has left plan; ${FIXED}`);
  });

  it("once done or Abandoned", async () => {
    const s = await scene();
    s.tickets.update(s.ticket.id, { state: "done" });
    await refused(s, "release", `Ticket ${s.ticket.id.slice(-8)} is done; its Target Branch is fixed`);
    s.tickets.update(s.ticket.id, { state: "abandoned" });
    await refused(s, "release", `Ticket ${s.ticket.id.slice(-8)} is abandoned; its Target Branch is fixed`);
  });

  it("when the branch has a commit of its own", async () => {
    const s = await scene();
    s.repo.git(["commit", "-q", "--allow-empty", "-m", "work"], s.worktree);
    await refused(s, "release", `branch ${BRANCH} has 1 commit of its own on top of main; its Target Branch is fixed`);
  });

  it("when the Ticket's branch is on origin, even with nothing of its own", async () => {
    const s = await scene();
    s.repo.git(["push", "-q", "origin", BRANCH], s.worktree);
    await refused(s, "release", `branch ${BRANCH} is on origin; moving it would make the next push diverge, so its Target Branch is fixed`);
  });

  it("when a tracked file has uncommitted changes, which are left alone", async () => {
    const s = await scene();
    await writeFile(path.join(s.worktree, "README.md"), "edited\n");
    await refused(s, "release", `branch ${BRANCH} has uncommitted changes; commit or discard them before changing its Target Branch`);
    expect(await readFile(path.join(s.worktree, "README.md"), "utf8")).toBe("edited\n");
  });

  it("when the current Target Branch is gone, so its own commits can't be counted", async () => {
    const s = await scene({ target: "release" });
    s.repo.git(["push", "-q", "origin", "--delete", "release"]);
    await refused(s, "main", `Target Branch release can't be found, so Laisso can't tell whether branch ${BRANCH} has commits of its own`);
  });

  it("for an unknown branch, an invalid name, or the Ticket's own branch, as Intake refuses them", async () => {
    const s = await scene();
    await refused(s, "nope", "Target Branch nope exists neither locally nor on origin in repo app", IntakeError);
    await refused(s, "bad..name", "Target Branch bad..name is not a valid branch name", IntakeError);
    await refused(s, BRANCH, `Target Branch ${BRANCH} is the Ticket's own branch; name the branch its work should go into`, IntakeError);
  });
});

describe("a Target Branch change racing a Stage start", () => {
  /** A Git whose fetch runs `during` first, as if the tick got in while the fetch was on the wire. */
  const slowFetch = (during: () => void) => (worktree: string) =>
    new (class extends Git {
      override async fetch(): Promise<string> {
        during();
        return super.fetch();
      }
    })(worktree);

  it("is busy while it runs, and the Ticket is free again after", async () => {
    const seen: boolean[] = [];
    let s!: Scene;
    s = await scene({ gitFor: slowFetch(() => seen.push(s.retarget.busy(s.ticket.id))) });
    await s.retarget.change(s.ticket, "release");
    expect(seen).toEqual([true]);
    expect(s.retarget.busy(s.ticket.id)).toBe(false);
  });

  it("refuses when a Session started during the fetch", async () => {
    let s!: Scene;
    s = await scene({ gitFor: slowFetch(() => session(s)) });
    await refused(s, "release", "plan has started; the Target Branch can change only before the first Stage starts");
  });

  it("refuses while a first wait Stage's check is running, before its result is written", async () => {
    const s = await scene({ checkRunning: () => true });
    await refused(s, "release", "plan's check is running; the Target Branch can change only before the first Stage starts");
  });

  it("refuses when a wait Stage's check started during the fetch", async () => {
    let checking = false;
    const s = await scene({ checkRunning: () => checking, gitFor: slowFetch(() => (checking = true)) });
    await refused(s, "release", "plan's check is running; the Target Branch can change only before the first Stage starts");
  });

  it("refuses a second change while the first runs", async () => {
    let s!: Scene;
    let second = null as Promise<unknown> | null;
    s = await scene({ gitFor: slowFetch(() => (second ??= s.retarget.change(s.ticket, "main").catch((e: unknown) => e))) });
    await s.retarget.change(s.ticket, "release");
    expect(((await second) as Error).message).toBe(`Ticket ${s.ticket.id.slice(-8)}'s Target Branch is already being changed; try again`);
  });
});

describe("targetLock", () => {
  const ticket = { id: "01TICKET0000000000000000AA", name: null, reference: "APP-1", state: "active" as const };
  const visit = { stage: "plan", left_at: null, check_run: null, check_result: null };

  it("is null on the first Visit with no Session", () => {
    expect(targetLock(ticket, [], [visit])).toBeNull();
  });

  it("locks once the first Stage's check has run, as at a wait Stage", () => {
    expect(targetLock(ticket, [], [{ ...visit, check_run: "r1", check_result: "{}" }])).toBe("plan has started; the Target Branch can change only before the first Stage starts");
  });
});
