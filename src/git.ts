import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

/** How long one git command may run before it is killed, so a hung fetch or push cannot stall a tick. */
export const GIT_TIMEOUT_MS = 120_000;

export class GitError extends Error {}

/** Short, so a Session never waits long on an unreachable origin to learn its default branch. */
const BASE_TIMEOUT_MS = 15_000;

/**
 * The branch a Ticket's PRs go into and its work is measured against: its
 * Target Branch, else origin's default as `Git.defaultBranch` finds it (origin/HEAD,
 * else asking the remote). Empty when that lookup fails for any reason: origin
 * unreachable, or reporting no default branch.
 */
export async function baseOf(ticket: { target_branch?: string | null; worktree: string }): Promise<string> {
  if (ticket.target_branch) return ticket.target_branch;
  try {
    return await new Git(ticket.worktree, BASE_TIMEOUT_MS).defaultBranch();
  } catch {
    return "";
  }
}

/** Why a named Target Branch cannot be used: Intake, the worktree and the commits-on-branch check all say it the same way. */
export function missingTarget(target: string): string {
  return `Target Branch ${target} exists neither locally nor on origin`;
}

/** Thin, promise-based git over a checkout. Laisso owns worktrees; Runners never touch them (ADR 0003). */
export class Git {
  cwd: string;
  timeoutMs: number;

  constructor(cwd: string, timeoutMs: number = GIT_TIMEOUT_MS) {
    this.cwd = cwd;
    this.timeoutMs = timeoutMs;
  }

  async exec(args: string[], cwd: string = this.cwd): Promise<string> {
    try {
      const { stdout } = await run("git", args, { cwd, encoding: "utf8", maxBuffer: 16 * 1024 * 1024, timeout: this.timeoutMs, killSignal: "SIGKILL" });
      return stdout.trim();
    } catch (error) {
      const e = error as { stderr?: string; message?: string; killed?: boolean; signal?: string | null };
      if (e.killed && e.signal === "SIGKILL") throw new GitError(`git ${args.join(" ")} timed out after ${this.timeoutMs / 1000}s in ${cwd}`);
      throw new GitError(`git ${args.join(" ")} failed in ${cwd}: ${(e.stderr || e.message || "").trim()}`);
    }
  }

  fetch(): Promise<string> {
    return this.exec(["fetch", "--quiet", "--prune", "origin"]);
  }

  /** origin's default branch, from origin/HEAD or by asking the remote. */
  async defaultBranch(): Promise<string> {
    try {
      const ref = await this.exec(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
      return ref.replace(/^origin\//, "");
    } catch {
      const out = await this.exec(["ls-remote", "--symref", "origin", "HEAD"]);
      const m = /^ref: refs\/heads\/(\S+)\tHEAD/m.exec(out);
      if (!m) throw new GitError("cannot determine origin's default branch");
      return m[1]!;
    }
  }

  /** Whether a fully qualified ref (refs/heads/x, refs/remotes/origin/x) exists. */
  async refExists(ref: string): Promise<boolean> {
    try {
      await this.exec(["show-ref", "--verify", "--quiet", ref]);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * The head commit of PR `number` on origin, fetched so a branch can start
   * there. Read from refs/pull/N/head, which GitHub keeps for every PR, fork or
   * not, so no branch of the PR's author is ever tracked or pushed to.
   */
  async prHead(number: number): Promise<string> {
    const ref = `refs/pull/${number}/head`;
    const sha = (await this.exec(["ls-remote", "origin", ref])).split(/\s/)[0];
    if (!sha) throw new GitError(`origin has no ${ref}`);
    await this.exec(["fetch", "--quiet", "origin", ref]);
    return sha;
  }

  /**
   * The ref a branch name is read at: origin's copy when origin has it, else
   * the local branch, else null. The caller fetches first.
   */
  async resolveBranch(name: string): Promise<string | null> {
    if (await this.refExists(`refs/remotes/origin/${name}`)) return `origin/${name}`;
    if (await this.refExists(`refs/heads/${name}`)) return name;
    return null;
  }

  /**
   * Make a worktree for `branch` at `dir`: an existing local or remote branch
   * is checked out; otherwise the branch is created from the head of origin's
   * PR `fromPr` when given, else from the Target Branch `target` when given
   * (see resolveBranch), else from origin's default. A branch started at a PR
   * or a Target Branch tracks nothing, so a push names Laisso's branch on
   * origin and nothing else. Returns whether the branch already existed.
   */
  async addWorktree(dir: string, branch: string, from: { fromPr?: number; target?: string | null } = {}): Promise<{ existed: boolean }> {
    const { fromPr, target } = from;
    await this.fetch();
    if (await this.refExists(`refs/heads/${branch}`)) {
      await this.exec(["worktree", "add", "--quiet", dir, branch]);
      return { existed: true };
    }
    if (await this.refExists(`refs/remotes/origin/${branch}`)) {
      await this.exec(["worktree", "add", "--quiet", "--track", "-b", branch, dir, `origin/${branch}`]);
      return { existed: true };
    }
    if (fromPr !== undefined) {
      await this.exec(["worktree", "add", "--quiet", "--no-track", "-b", branch, dir, await this.prHead(fromPr)]);
      return { existed: false };
    }
    if (target) {
      const ref = await this.resolveBranch(target);
      if (!ref) throw new GitError(missingTarget(target));
      await this.exec(["worktree", "add", "--quiet", "--no-track", "-b", branch, dir, ref]);
      return { existed: false };
    }
    const base = await this.defaultBranch();
    await this.exec(["worktree", "add", "--quiet", "-b", branch, dir, `origin/${base}`]);
    return { existed: false };
  }

  /** Remove a worktree, uncommitted changes and all; one already gone from disk is pruned instead. */
  async removeWorktree(dir: string): Promise<void> {
    try {
      await this.exec(["worktree", "remove", "--force", dir]);
    } catch (error) {
      if (!/not a working tree|does not exist|No such file/i.test((error as Error).message)) throw error;
      await this.exec(["worktree", "prune"]);
    }
  }

  /** Delete a local branch whatever its merge state; the worktree that had it must be gone. */
  deleteBranch(branch: string): Promise<string> {
    return this.exec(["branch", "-D", "--quiet", branch]);
  }

  /** Whether origin has the branch, as of a fresh fetch. */
  async remoteBranchExists(branch: string): Promise<boolean> {
    await this.fetch();
    return this.refExists(`refs/remotes/origin/${branch}`);
  }

  /** Commit everything in a worktree under `message`; false when there was nothing to commit. Falls back to Laisso's own identity where git has none. */
  async commitAll(dir: string, message: string): Promise<boolean> {
    if (!(await this.exec(["status", "--porcelain"], dir))) return false;
    await this.exec(["add", "-A"], dir);
    const identity = (await this.exec(["config", "--get", "user.email"], dir).catch(() => "")) ? [] : ["-c", "user.name=Laisso", "-c", "user.email=laisso@localhost"];
    // A salvage commit is not the repo's hooks to refuse.
    await this.exec([...identity, "commit", "--quiet", "--no-verify", "-m", message], dir);
    return true;
  }

  /**
   * Run in a Ticket's worktree. After a fetch, move its branch to the fresh tip of `base` (a
   * Target Branch, else origin's default), but only when the branch has no
   * commits of its own beyond it and nothing uncommitted: work is never moved.
   * Returns `refreshed` when the branch now sits at the base tip, `kept` otherwise.
   */
  async refreshUntouched(base: string | null): Promise<"refreshed" | "kept"> {
    await this.fetch();
    const ref = base ? await this.resolveBranch(base) : `origin/${await this.defaultBranch()}`;
    if (!ref) throw new GitError(missingTarget(base!));
    if ((await this.exec(["rev-list", "--count", `${ref}..HEAD`])) !== "0") return "kept";
    if (await this.exec(["status", "--porcelain"])) return "kept";
    await this.exec(["reset", "--quiet", "--hard", ref]);
    return "refreshed";
  }

  /** Whether the checkout has uncommitted changes to tracked files; untracked files don't count. */
  async dirty(): Promise<boolean> {
    return (await this.exec(["status", "--porcelain", "--untracked-files=no"])) !== "";
  }

  /** How many commits `to` has that `from` lacks. */
  async countBetween(from: string, to: string = "HEAD"): Promise<number> {
    return Number(await this.exec(["rev-list", "--count", `${from}..${to}`]));
  }

  /** Point the checked-out branch at `ref`, tracked files and all; untracked files are left alone. */
  async resetHard(ref: string): Promise<void> {
    await this.exec(["reset", "--quiet", "--hard", ref]);
  }

  /** Set the checked-out branch's upstream to a remote-tracking `ref`, or with null drop it; none to drop is fine. */
  async setUpstream(ref: string | null): Promise<void> {
    if (ref) await this.exec(["branch", "--quiet", `--set-upstream-to=${ref}`]);
    else await this.exec(["branch", "--unset-upstream"]).catch(() => undefined);
  }

  push(dir: string, branch: string): Promise<string> {
    return this.exec(["push", "--quiet", "origin", branch], dir);
  }
}
