import { describe, it, expect, afterEach } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { makeRepo, type TempRepo } from "./harness.ts";
import { checkArtifact } from "../src/artifact/check.ts";

// commits-on-branch counts from the Ticket's Target Branch, not the repo's default (LASSO-262).
const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true });
});

async function commit(repo: TempRepo, cwd: string, file: string): Promise<void> {
  await writeFile(path.join(cwd, file), `${file}\n`);
  repo.git(["add", "."], cwd);
  repo.git(["commit", "-q", "-m", file], cwd);
}

/** A repo whose release branch, on origin, is a commit ahead of main, and a Ticket worktree branched off release. */
async function setup() {
  const root = await mkdtemp(path.join(tmpdir(), "laisso-commits-"));
  dirs.push(root);
  const repo = await makeRepo(root);
  repo.git(["checkout", "-q", "-b", "release"]);
  await commit(repo, repo.path, "release.txt");
  repo.git(["push", "-q", "origin", "release"]);
  repo.git(["checkout", "-q", "main"]);
  repo.git(["fetch", "-q", "origin"]);
  const worktree = path.join(root, "worktree");
  repo.git(["worktree", "add", "-q", "--no-track", "-b", "ticket", worktree, "origin/release"]);
  return { repo, worktree };
}

const commits = (worktree: string, target: string | null) => checkArtifact("commits-on-branch", worktree, undefined, undefined, {}, target);

describe("commits-on-branch", () => {
  it("does not count the Target Branch's own commits, only the Ticket branch's", async () => {
    const { repo, worktree } = await setup();
    expect(await commits(worktree, "release")).toEqual({ present: false, detail: "no commits on the branch beyond origin/release" });
    await commit(repo, worktree, "work.txt");
    expect(await commits(worktree, "release")).toEqual({ present: true, detail: null });
  });

  it("counts from origin's default with no Target Branch, as before", async () => {
    const { worktree } = await setup();
    // The Target Branch's commit is beyond main, so with none named it counts.
    expect(await commits(worktree, null)).toEqual({ present: true, detail: null });
  });

  it("counts from a local-only Target Branch", async () => {
    const { repo, worktree } = await setup();
    repo.git(["branch", "stack", "ticket"]);
    expect(await commits(worktree, "stack")).toEqual({ present: false, detail: "no commits on the branch beyond stack" });
  });

  it("is broken, not missing, when the Target Branch is gone", async () => {
    const { worktree } = await setup();
    expect(await commits(worktree, "gone")).toEqual({ present: false, detail: "Target Branch gone exists neither locally nor on origin", broken: true });
  });
});
