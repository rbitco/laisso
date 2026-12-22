import { describe, it, expect } from "vitest";
import { branchAlias, branchKey, checksState, fingerprint, parseSummaries, prAlias, prChanges, summaryQuery, type BranchAsk, type PrSummary, type SummaryAnswer } from "../src/review/summary.ts";
import { FULL_READ_MAX_AGE_MS, PrSnapshot } from "../src/review/snapshot.ts";
import { parsePrUrl, type PrRef } from "../src/review/github.ts";
import type { PrFacts } from "../src/review/feedback.ts";
import type { Fact } from "../src/store/facts.ts";
import type { PrLinkRow } from "../src/store/links.ts";
import type { TicketRow } from "../src/store/tickets.ts";
import { summaryNode, prUrl, type Scene } from "./scenes.ts";

// The PR snapshot (LASSO-278) and the PR Facts it tells (LASSO-279), pure: the batched query, its answer, the
// fingerprint, what changed between two reads, and when the poll may keep a full read.
const T0 = "2026-12-22T10:00:00Z";
const T1 = "2026-12-22T10:05:00Z";
const T2 = "2026-12-22T10:10:00Z";

const ref = (n: number): PrRef => parsePrUrl(prUrl(n))!;
const app: BranchAsk = { repo: { owner: "owner", name: "app" }, branch: "lasso-1-dark-mode" };
const answerFor = (scenes: Scene[], branches: Record<string, unknown> = {}) =>
  JSON.stringify({ data: { rateLimit: { cost: 2, remaining: 4990 }, ...Object.fromEntries(scenes.map((s) => [prAlias(prUrl(s.number ?? 7)), { pullRequest: summaryNode(s) }])), ...branches } });
const summary = (scene: Scene): PrSummary => parseSummaries(answerFor([scene]), [ref(scene.number ?? 7)], [])!.prs.get(prUrl(scene.number ?? 7))!;

const green: Scene = { tag: "g", checks: [{ id: 1, name: "test", status: "completed", conclusion: "success", at: T0 }] };

describe("the batched query", () => {
  it("asks for each PR and branch under its own alias, with the rate limit", () => {
    const q = summaryQuery([ref(7), ref(8)], [app]);
    expect(q).toMatch(/^query LaissoSnapshot \{/);
    expect(q).toContain(`${prAlias(prUrl(7))}: repository(owner:"owner",name:"app"){ pullRequest(number:7){ ...Summary } }`);
    expect(q).toContain(`${prAlias(prUrl(8))}: repository`);
    expect(q).toContain(`${branchAlias(app)}: repository(owner:"owner",name:"app"){ pullRequests(headRefName:"lasso-1-dark-mode"`);
    expect(q).toContain("rateLimit{ cost remaining }");
    expect(prAlias(prUrl(7))).toBe(prAlias(prUrl(7).toUpperCase()));
    expect(prAlias(prUrl(7))).not.toBe(prAlias(prUrl(8)));
  });

  it("quotes a branch name, so one with quotes in it cannot break the query", () => {
    expect(summaryQuery([], [{ ...app, branch: 'a"b' }])).toContain('headRefName:"a\\"b"');
  });
});

describe("reading the answer", () => {
  it("reads each PR GitHub answered for, and leaves out one it did not", () => {
    const answer = parseSummaries(answerFor([green]), [ref(7), ref(8)], [])!;
    expect([...answer.prs.keys()]).toEqual([prUrl(7)]);
    expect(answer).toMatchObject({ cost: 2, remaining: 4990 });
    const pr = answer.prs.get(prUrl(7))!;
    expect(pr).toMatchObject({ number: 7, state: "OPEN", headSha: "aaaaaaa1", title: "PR 7", author: "alice" });
    expect(pr.checks).toEqual([{ kind: "check", id: "1", name: "test", status: "completed", conclusion: "success", url: `${prUrl(7)}#check-1`, at: T0 }]);
  });

  it("is null for an answer with no data at all", () => {
    expect(parseSummaries("not json", [ref(7)], [])).toBeNull();
    expect(parseSummaries(JSON.stringify({ errors: [{ message: "Bad credentials" }] }), [ref(7)], [])).toBeNull();
  });

  it("reads commit statuses and a viewer's 👍 alongside check runs", () => {
    const node = summaryNode({ tag: "x", comments: [{ id: 5, author: "bob", body: "nit", at: T0 }] });
    (node.commits as { nodes: Array<{ commit: { statusCheckRollup: { contexts: { nodes: unknown[] } } } }> }).nodes[0]!.commit.statusCheckRollup.contexts.nodes.push({ __typename: "StatusContext", id: "S1", context: "ci/legacy", state: "ERROR", targetUrl: "u", createdAt: T0 });
    (node.comments as { nodes: Array<Record<string, unknown>> }).nodes[0]!.reactionGroups = [{ content: "THUMBS_UP", viewerHasReacted: true }];
    const pr = parseSummaries(JSON.stringify({ data: { [prAlias(prUrl(7))]: { pullRequest: node } } }), [ref(7)], [])!.prs.get(prUrl(7))!;
    expect(pr.checks).toEqual([{ kind: "status", id: "S1", name: "ci/legacy", status: "completed", conclusion: "failure", url: "u", at: T0 }]);
    expect(checksState(pr.checks)).toBe("failing");
    expect(pr.comments[0]!.thumbsUp).toBe(true);
  });

  it("picks a branch's PR as gh pr view does: the repo's own, the open one first, else the newest", () => {
    const nodes = (list: unknown[]) => ({ [branchAlias(app)]: { pullRequests: { nodes: list } } });
    const read = (list: unknown[]) => parseSummaries(JSON.stringify({ data: nodes(list) }), [], [app])!.branches.get(branchKey(app));
    const pr = (n: number, state: string, owner = "owner") => ({ url: prUrl(n), number: n, state, headRepositoryOwner: { login: owner } });
    expect(read([pr(9, "CLOSED"), pr(7, "OPEN")])).toEqual(ref(7));
    expect(read([pr(9, "MERGED"), pr(8, "CLOSED")])).toEqual(ref(9));
    expect(read([pr(9, "OPEN", "fork")])).toBeNull();
    expect(read([])).toBeNull();
    expect(parseSummaries(JSON.stringify({ data: {} }), [], [app])!.branches.has(branchKey(app))).toBe(false);
  });
});

describe("the fingerprint", () => {
  it("holds while nothing changed, and moves on a 👍, a resolved thread, a check moving on or an edit", () => {
    const threads = [{ id: "RT_1", resolved: false, path: "a.ts", line: 1, comments: [{ id: 101, author: "alice", body: "Use a Map", at: T0 }] }];
    const base = summary({ ...green, threads, comments: [{ id: 5, author: "bob", body: "nit", at: T0 }] });
    expect(fingerprint(base)).toBe(fingerprint(summary({ ...green, threads, comments: [{ id: 5, author: "bob", body: "nit", at: T0 }] })));
    const variants: PrSummary[] = [
      { ...base, comments: [{ ...base.comments[0]!, thumbsUp: true }] },
      { ...base, threads: [{ ...base.threads[0]!, isResolved: true }] },
      { ...base, checks: [{ ...base.checks[0]!, status: "in_progress", conclusion: null }] },
      { ...base, comments: [{ ...base.comments[0]!, body: "nit, edited", updatedAt: T1 }] },
    ];
    for (const v of variants) expect(fingerprint(v)).not.toBe(fingerprint(base));
  });
});

describe("what changed between two reads", () => {
  it("says nothing when nothing changed", () => {
    expect(prChanges(summary(green), summary(green))).toEqual([]);
  });

  it("tells a push, the checks moving, a new review and a new comment, in that order", () => {
    const before = summary(green);
    const after = summary({
      tag: "a",
      head: "bbbbbbb2",
      decision: "CHANGES_REQUESTED",
      reviews: [{ id: 55, state: "CHANGES_REQUESTED", author: "alice", body: "Two things.", at: T1 }],
      threads: [{ id: "RT_1", resolved: false, path: "src/a.ts", line: 12, comments: [{ id: 101, author: "alice", body: "Use a Map here.", at: T1 }] }],
      comments: [{ id: 201, author: "bob", body: "Changelog?", at: T2 }],
      checks: [{ id: 2, name: "test", status: "completed", conclusion: "failure", at: T1 }],
    });
    const changes = prChanges(before, after);
    expect(changes.map((c) => c.kind)).toEqual(["pr.pushed", "pr.checks", "pr.review", "pr.comment"]);
    expect(changes[0]).toEqual({ kind: "pr.pushed", from: "aaaaaaa1", to: "bbbbbbb2" });
    expect(changes[1]).toEqual({ kind: "pr.checks", from: "green", to: "failing", failing: [{ name: "test", url: `${prUrl(7)}#check-2` }] });
    expect(changes[2]).toMatchObject({ kind: "pr.review", decision: { from: null, to: "CHANGES_REQUESTED" }, reviews: [{ id: "55", author: "alice", state: "CHANGES_REQUESTED" }] });
    expect(changes[3]).toMatchObject({
      kind: "pr.comment",
      comments: [
        { in: "thread", id: "101", author: "alice", path: "src/a.ts", line: 12, own: false },
        { in: "comment", id: "201", author: "bob", body: "Changelog?", path: null, own: false },
      ],
    });
  });

  it("tells a merge, and marks a Laisso Round's own reply", () => {
    const threads = (extra: Array<{ id: number; author: string; body: string; at: string }>) => [{ id: "RT_1", resolved: false, path: "a.ts", line: 1, comments: [{ id: 101, author: "alice", body: "x", at: T0 }, ...extra] }];
    const before = summary({ ...green, threads: threads([]) });
    const after = summary({ ...green, state: "MERGED", threads: threads([{ id: 102, author: "me", body: "Done.\n<!-- laisso:01X:review:round-1 -->", at: T1 }]) });
    const changes = prChanges(before, after);
    expect(changes[0]).toEqual({ kind: "pr.state", from: "OPEN", to: "MERGED" });
    expect(changes[1]).toMatchObject({ kind: "pr.comment", comments: [{ id: "102", own: true, in: "thread" }] });
  });

  it("leaves out a review that only wraps inline comments", () => {
    const after = summary({ ...green, reviews: [{ id: 56, state: "COMMENTED", author: "alice", body: "", at: T1 }] });
    expect(prChanges(summary(green), after)).toEqual([]);
  });
});

// A snapshot over in-memory Tickets and links, with the batched read played from scenes.
function harness(opts: { scenes?: Scene[]; fail?: boolean; slowMs?: number; branches?: Record<string, PrRef | null> } = {}) {
  const ticket = { id: "01JTICKET0000000000000001", state: "active", repo: "app", branch: "lasso-1-dark-mode", stage: "review" } as unknown as TicketRow;
  const link = (n: number, role: "owned" | "referenced" = "owned"): PrLinkRow => ({ ticket: ticket.id, url: prUrl(n), role, source: "branch", added_at: T0, unlinked_at: null, title: null, head: ticket.branch, base: null, author: null, state: "OPEN", status: null, feedback_watermark: null, feedback_due: null });
  const state = { scenes: opts.scenes ?? [green], links: [link(7)], calls: 0, clock: 0, facts: [] as Fact[], fail: opts.fail ?? false };
  const snapshot = new PrSnapshot({
    tickets: () => [ticket],
    links: () => state.links,
    githubOf: () => ({ owner: "owner", name: "app" }),
    summaries: async (refs, branches): Promise<SummaryAnswer> => {
      state.calls++;
      if (opts.slowMs) await new Promise((r) => setTimeout(r, opts.slowMs));
      if (state.fail) throw new Error("HTTP 502");
      const answer = parseSummaries(answerFor(state.scenes.filter((s) => refs.some((r) => r.number === (s.number ?? 7)))), refs, [])!;
      for (const b of branches) if (opts.branches && b.branch in opts.branches) answer.branches.set(branchKey(b), opts.branches[b.branch]!);
      return answer;
    },
    log: { info: () => undefined, warn: () => undefined, error: () => undefined },
    happened: (fact) => state.facts.push(fact),
    patienceMs: 50,
    now: () => state.clock,
  });
  return { snapshot, state, ticket, link };
}

const factsOf = (n: number, tag: string): PrFacts => ({ owner: "owner", repo: "app", number: n, url: prUrl(n), state: "OPEN", title: tag, headRef: null, baseRef: null, author: null, headSha: "aaaaaaa1", reviewDecision: null, reviewCount: 0, reviews: [], threads: [], comments: [], inline: [], checks: [] });

describe("the snapshot", () => {
  it("keeps the poll's full read while the PR's fingerprint holds, and reads again once it moves", async () => {
    const { snapshot, state } = harness();
    let reads = 0;
    const read = async () => factsOf(7, `read ${++reads}`);
    await snapshot.refresh();
    expect((await snapshot.facts(prUrl(7), read)).title).toBe("read 1");
    await snapshot.refresh();
    expect((await snapshot.facts(prUrl(7), read)).title).toBe("read 1");
    state.scenes = [{ ...green, head: "bbbbbbb2" }];
    await snapshot.refresh();
    expect((await snapshot.facts(prUrl(7), read)).title).toBe("read 2");
    state.clock += FULL_READ_MAX_AGE_MS;
    await snapshot.refresh();
    expect((await snapshot.facts(prUrl(7), read)).title).toBe("read 3");
    expect(state.calls).toBe(4);
  });

  it("hands each poll its own copy of a kept read", async () => {
    const { snapshot } = harness();
    await snapshot.refresh();
    const first = await snapshot.facts(prUrl(7), async () => factsOf(7, "x"));
    first.comments.push({ id: "1", author: "a", body: "b", url: null, createdAt: T0, updatedAt: T0 });
    expect((await snapshot.facts(prUrl(7), async () => factsOf(7, "y"))).comments).toEqual([]);
  });

  it("leaves the poll to read the slow way when the batched read failed or a PR was left out", async () => {
    const { snapshot, state } = harness();
    await snapshot.refresh();
    state.fail = true;
    await snapshot.refresh();
    expect(snapshot.current(prUrl(7))).toBeNull();
    let reads = 0;
    await snapshot.facts(prUrl(7), async () => factsOf(7, `read ${++reads}`));
    await snapshot.facts(prUrl(7), async () => factsOf(7, `read ${++reads}`));
    expect(reads).toBe(2);
    state.fail = false;
    state.scenes = [];
    await snapshot.refresh();
    expect(snapshot.current(prUrl(7))).toBeNull();
  });

  it("goes on without a read that outlasts the tick's patience", async () => {
    const { snapshot } = harness({ slowMs: 200 });
    await snapshot.refresh();
    expect(snapshot.current(prUrl(7))).toBeNull();
    await snapshot.settle();
    expect(snapshot.current(prUrl(7))).not.toBeNull();
  });

  it("knows the branch's PR only for a Ticket still looking for one", async () => {
    const { snapshot, state, ticket, link } = harness({ branches: { "lasso-1-dark-mode": parsePrUrl(prUrl(9)) } });
    await snapshot.refresh();
    expect(snapshot.branch(ticket)).toBeUndefined();
    state.links = [{ ...link(7), state: "CLOSED" }];
    await snapshot.refresh();
    expect(snapshot.branch(ticket)).toEqual(ref(9));
  });

  it("tells nothing on a PR's first read, then each change once for each Ticket linking it", async () => {
    const { snapshot, state } = harness();
    await snapshot.refresh();
    expect(state.facts).toEqual([]);
    state.scenes = [{ ...green, checks: [{ id: 2, name: "test", status: "completed", conclusion: "failure", at: T1 }] }];
    await snapshot.refresh();
    expect(state.facts).toEqual([expect.objectContaining({ kind: "pr.changed", role: "owned", change: expect.objectContaining({ kind: "pr.checks", from: "green", to: "failing" }) })]);
    await snapshot.refresh();
    expect(state.facts).toHaveLength(1);
  });

  it("stops reading a PR once it has seen it merge", async () => {
    const { snapshot, state } = harness();
    await snapshot.refresh();
    state.scenes = [{ ...green, state: "MERGED" }];
    await snapshot.refresh();
    expect(state.facts.map((f) => f.kind === "pr.changed" && f.change.kind)).toEqual(["pr.state"]);
    const calls = state.calls;
    await snapshot.refresh();
    expect(state.calls).toBe(calls); // nothing left to read: no call at all
    state.links = [];
    await snapshot.refresh();
    expect(snapshot.current(prUrl(7))).toBeNull();
  });
});
