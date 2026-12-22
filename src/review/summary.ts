import { createHash } from "node:crypto";
import { checkFailed, type CheckRun, type PrState } from "./feedback.ts";
import type { GitHubRepo } from "../prs/query.ts";
import type { PrRef } from "./github.ts";

/**
 * The PR snapshot's batched read (LASSO-278): one GraphQL query that asks for many PRs at once, each under an alias of
 * its own, plus the PR on each asked-for branch. A summary holds only what tells a change: state, head, checks,
 * reviews, the latest comments and every thread's latest replies. Pure: building the query, reading its answer,
 * fingerprinting a summary and saying what changed between two. The call itself lives in PullRequests.
 */

/** How many PRs and branches one query asks about; more go in a further query. */
export const BATCH_SIZE = 25;
/** The newest top-level comments a summary holds: enough to see new ones, and a 👍 on any of them. */
export const COMMENT_WINDOW = 50;
/** The newest replies a summary holds per review thread. */
export const THREAD_WINDOW = 3;
/**
 * The newest review threads a summary holds. Each costs GitHub a nested read, so a wide window makes a PR cost a
 * point a tick; twenty keeps a batch of PRs to a few. Activity on an older thread still moves `updatedAt`.
 */
export const THREADS_WINDOW = 20;

/** One check as a summary has it: a check run or a commit status, in check-run terms. */
export interface SummaryCheck extends CheckRun {
  kind: "check" | "status";
}

export interface SummaryComment {
  id: string;
  author: string;
  url: string | null;
  body: string;
  createdAt: string;
  updatedAt: string;
}

export interface SummaryThread {
  id: string;
  isResolved: boolean;
  isOutdated: boolean;
  path: string | null;
  line: number | null;
  count: number;
  /** The thread's newest replies, oldest first. */
  comments: SummaryComment[];
}

export interface SummaryReview {
  id: string;
  author: string;
  state: string;
  body: string;
  url: string | null;
  submittedAt: string;
}

/** How a PR's checks stand together, in the words the dashboard uses (statusOf). */
export type ChecksState = "none" | "running" | "green" | "failing";

/** What one batched read says of a PR. */
export interface PrSummary {
  url: string;
  owner: string;
  repo: string;
  number: number;
  title: string;
  state: PrState;
  /** When GitHub last saw activity on the PR: what tells a change the windows below are too narrow to hold. */
  updatedAt: string;
  headRef: string | null;
  baseRef: string | null;
  author: string | null;
  headSha: string;
  reviewDecision: string | null;
  checks: SummaryCheck[];
  reviewCount: number;
  reviews: SummaryReview[];
  commentCount: number;
  /** The newest top-level comments, oldest first, each with whether the gh user reacted 👍. */
  comments: Array<SummaryComment & { thumbsUp: boolean }>;
  threadCount: number;
  threads: SummaryThread[];
}

/** A branch to find the PR of, in the repo the Ticket lives in. */
export interface BranchAsk {
  repo: GitHubRepo;
  branch: string;
}

/** What one batched read found: each PR by URL, each branch by its key, and what GitHub charged. A PR or branch GitHub gave nothing for is left out. */
export interface SummaryAnswer {
  prs: Map<string, PrSummary>;
  branches: Map<string, PrRef | null>;
  cost: number | null;
  remaining: number | null;
}

/** The alias a PR is asked under: stable for its URL, so a reply can be matched to the ask. */
export function prAlias(url: string): string {
  return `p_${hash(url.toLowerCase()).slice(0, 12)}`;
}

/** The key, and the alias, a branch is asked under. */
export function branchKey(ask: BranchAsk): string {
  return `${ask.repo.owner}/${ask.repo.name}:${ask.branch}`.toLowerCase();
}

export function branchAlias(ask: BranchAsk): string {
  return `b_${hash(branchKey(ask)).slice(0, 12)}`;
}

const SUMMARY = `fragment Summary on PullRequest {
  number url state title updatedAt headRefName baseRefName author{login} headRefOid reviewDecision
  commits(last:1){ nodes{ commit{ statusCheckRollup{ contexts(first:100){ nodes{ __typename
    ... on CheckRun{ databaseId name status conclusion detailsUrl startedAt completedAt }
    ... on StatusContext{ id context state targetUrl createdAt } } } } } } }
  reviews(last:20){ totalCount nodes{ databaseId state body submittedAt url author{login} } }
  comments(last:${COMMENT_WINDOW}){ totalCount nodes{ databaseId author{login} body url createdAt updatedAt reactionGroups{ content viewerHasReacted } } }
  reviewThreads(last:${THREADS_WINDOW}){ totalCount nodes{ id isResolved isOutdated path line
    comments(last:${THREAD_WINDOW}){ totalCount nodes{ databaseId author{login} body url createdAt updatedAt } } } }
}`;

/** The query for one batch: each PR and branch under its alias, and the rate limit. */
export function summaryQuery(prs: PrRef[], branches: BranchAsk[]): string {
  const lit = (s: string) => JSON.stringify(s);
  const asks = [
    ...prs.map((p) => `  ${prAlias(p.url)}: repository(owner:${lit(p.owner)},name:${lit(p.repo)}){ pullRequest(number:${p.number}){ ...Summary } }`),
    ...branches.map(
      (b) =>
        `  ${branchAlias(b)}: repository(owner:${lit(b.repo.owner)},name:${lit(b.repo.name)}){ pullRequests(headRefName:${lit(b.branch)},first:10,orderBy:{field:CREATED_AT,direction:DESC}){ nodes{ url number state headRepositoryOwner{login} } } }`,
    ),
  ];
  return `query LaissoSnapshot {\n  rateLimit{ cost remaining }\n${asks.join("\n")}\n}\n${SUMMARY}`;
}

/**
 * Read a batch's answer. GitHub answers what it can even when part of the query fails (a deleted PR, a repo gh
 * cannot see), so each alias is read on its own and one that came back empty is left out: its asker reads it the
 * slow way. Null when the answer has no data at all.
 */
export function parseSummaries(stdout: string, prs: PrRef[], branches: BranchAsk[]): SummaryAnswer | null {
  let body: { data?: Record<string, unknown> | null } | null;
  try {
    body = JSON.parse(stdout) as { data?: Record<string, unknown> | null };
  } catch {
    return null;
  }
  const data = body?.data;
  if (!data || typeof data !== "object") return null;
  const answer: SummaryAnswer = { prs: new Map(), branches: new Map(), cost: null, remaining: null };
  const rate = data.rateLimit as { cost?: unknown; remaining?: unknown } | undefined;
  if (typeof rate?.cost === "number") answer.cost = rate.cost;
  if (typeof rate?.remaining === "number") answer.remaining = rate.remaining;
  for (const ref of prs) {
    const pr = (data[prAlias(ref.url)] as { pullRequest?: unknown } | null | undefined)?.pullRequest;
    if (pr && typeof pr === "object") answer.prs.set(ref.url, summaryOf(ref, pr as Record<string, unknown>));
  }
  for (const ask of branches) {
    const found = (data[branchAlias(ask)] as { pullRequests?: { nodes?: unknown } } | null | undefined)?.pullRequests?.nodes;
    if (Array.isArray(found)) answer.branches.set(branchKey(ask), branchPr(ask, found as Record<string, unknown>[]));
  }
  return answer;
}

/** The branch's PR as `gh pr view <branch>` would pick it: one from the repo itself, the open one first, else the newest. */
function branchPr(ask: BranchAsk, nodes: Record<string, unknown>[]): PrRef | null {
  const own = nodes.filter((n) => {
    const login = (n.headRepositoryOwner as { login?: unknown } | null | undefined)?.login;
    return typeof login !== "string" || login.toLowerCase() === ask.repo.owner.toLowerCase();
  });
  const pick = own.find((n) => n.state === "OPEN") ?? own[0];
  if (!pick || typeof pick.url !== "string" || typeof pick.number !== "number") return null;
  return { owner: ask.repo.owner, repo: ask.repo.name, number: pick.number, url: pick.url };
}

function summaryOf(ref: PrRef, pr: Record<string, unknown>): PrSummary {
  const contexts = nodes((nodes(pr.commits)[0]?.commit as { statusCheckRollup?: { contexts?: unknown } } | undefined)?.statusCheckRollup?.contexts);
  const comments = conn(pr.comments);
  const reviews = conn(pr.reviews);
  const threads = conn(pr.reviewThreads);
  return {
    url: str(pr.url, ref.url),
    owner: ref.owner,
    repo: ref.repo,
    number: typeof pr.number === "number" ? pr.number : ref.number,
    title: str(pr.title, ""),
    state: str(pr.state, "OPEN") as PrState,
    updatedAt: str(pr.updatedAt, ""),
    headRef: typeof pr.headRefName === "string" ? pr.headRefName : null,
    baseRef: typeof pr.baseRefName === "string" ? pr.baseRefName : null,
    author: login(pr.author),
    headSha: str(pr.headRefOid, ""),
    reviewDecision: typeof pr.reviewDecision === "string" && pr.reviewDecision ? pr.reviewDecision : null,
    checks: contexts.map(checkOf).filter((c): c is SummaryCheck => c !== null),
    reviewCount: reviews.total,
    reviews: reviews.nodes.map((r) => ({ id: String(r.databaseId), author: login(r.author) ?? "someone", state: str(r.state, ""), body: str(r.body, ""), url: typeof r.url === "string" ? r.url : null, submittedAt: str(r.submittedAt, "") })),
    commentCount: comments.total,
    comments: comments.nodes.map((c) => ({ ...commentOf(c), thumbsUp: Array.isArray(c.reactionGroups) && (c.reactionGroups as Array<{ content?: unknown; viewerHasReacted?: unknown }>).some((g) => g.content === "THUMBS_UP" && g.viewerHasReacted === true) })),
    threadCount: threads.total,
    threads: threads.nodes.map((t) => {
      const replies = conn(t.comments);
      return { id: String(t.id), isResolved: t.isResolved === true, isOutdated: t.isOutdated === true, path: typeof t.path === "string" ? t.path : null, line: typeof t.line === "number" ? t.line : null, count: replies.total, comments: replies.nodes.map(commentOf) };
    }),
  };
}

/** A check run or a commit status, in the lower-case check-run terms the REST read and checkFailed use. */
function checkOf(c: Record<string, unknown>): SummaryCheck | null {
  if (c.__typename === "CheckRun") {
    return { kind: "check", id: String(c.databaseId), name: str(c.name, "check"), status: str(c.status, "").toLowerCase(), conclusion: typeof c.conclusion === "string" ? c.conclusion.toLowerCase() : null, url: typeof c.detailsUrl === "string" ? c.detailsUrl : null, at: str(c.completedAt, str(c.startedAt, "")) };
  }
  if (c.__typename === "StatusContext") {
    const state = str(c.state, "").toUpperCase();
    const done = state === "SUCCESS" || state === "FAILURE" || state === "ERROR";
    return { kind: "status", id: String(c.id), name: str(c.context, "status"), status: done ? "completed" : "in_progress", conclusion: done ? (state === "SUCCESS" ? "success" : "failure") : null, url: typeof c.targetUrl === "string" ? c.targetUrl : null, at: str(c.createdAt, "") };
  }
  return null;
}

function commentOf(c: Record<string, unknown>): SummaryComment {
  return { id: String(c.databaseId), author: login(c.author) ?? "someone", url: typeof c.url === "string" ? c.url : null, body: str(c.body, ""), createdAt: str(c.createdAt, ""), updatedAt: str(c.updatedAt, str(c.createdAt, "")) };
}

/** How the checks stand together, as statusOf words it for the dashboard. */
export function checksState(checks: CheckRun[]): ChecksState {
  if (!checks.length) return "none";
  if (checks.some(checkFailed)) return "failing";
  if (checks.some((c) => c.status !== "completed")) return "running";
  return "green";
}

/**
 * What tells one read of a PR from the next: two summaries with the same fingerprint would give the Review loop the
 * same full read. A comment's edit, a 👍, a resolved thread, a check moving on: each changes it.
 */
export function fingerprint(summary: PrSummary): string {
  return hash(JSON.stringify(summary));
}

/** Whether a comment is one a Laisso Round posted: it carries a Laisso marker. */
export function isOwn(body: string): boolean {
  return body.includes("<!-- laisso:");
}

/** One thing that changed on a PR between two summaries: the raw material of a PR Event (LASSO-279). */
export type PrChange =
  | { kind: "pr.state"; from: PrState; to: PrState }
  | { kind: "pr.pushed"; from: string; to: string }
  | { kind: "pr.checks"; from: ChecksState; to: ChecksState; failing: Array<{ name: string; url: string | null }> }
  | { kind: "pr.review"; decision: { from: string | null; to: string | null }; reviews: SummaryReview[] }
  | { kind: "pr.comment"; comments: NewComment[] };

/** A comment that is new since the last summary: top-level, or a reply in a review thread. */
export interface NewComment extends SummaryComment {
  in: "comment" | "thread";
  /** The thread's file and line, for a reply in one. */
  path: string | null;
  line: number | null;
  /** Posted by a Laisso Round: it carries a Laisso marker. */
  own: boolean;
}

/** What changed from `before` to `after`, in the order a listener would want it: state, push, checks, reviews, comments. */
export function prChanges(before: PrSummary, after: PrSummary): PrChange[] {
  const changes: PrChange[] = [];
  if (before.state !== after.state) changes.push({ kind: "pr.state", from: before.state, to: after.state });
  if (before.headSha && after.headSha && before.headSha !== after.headSha) changes.push({ kind: "pr.pushed", from: before.headSha, to: after.headSha });
  const checksBefore = checksState(before.checks);
  const checksAfter = checksState(after.checks);
  if (checksBefore !== checksAfter) changes.push({ kind: "pr.checks", from: checksBefore, to: checksAfter, failing: after.checks.filter(checkFailed).map((c) => ({ name: c.name, url: c.url })) });
  const seenReviews = new Set(before.reviews.map((r) => r.id));
  // A review with no body that only says COMMENTED is the wrapper of inline comments, which pr.comment tells.
  const reviews = after.reviews.filter((r) => !seenReviews.has(r.id) && r.state !== "PENDING" && !(r.state === "COMMENTED" && !r.body.trim()));
  if (reviews.length || before.reviewDecision !== after.reviewDecision) changes.push({ kind: "pr.review", decision: { from: before.reviewDecision, to: after.reviewDecision }, reviews });
  const comments: NewComment[] = newIn(before.comments, after.comments, COMMENT_WINDOW).map((c) => ({ ...plain(c), in: "comment", path: null, line: null, own: isOwn(c.body) }));
  const threadsBefore = new Map(before.threads.map((t) => [t.id, t]));
  for (const thread of after.threads) {
    const was = threadsBefore.get(thread.id);
    for (const c of was ? newIn(was.comments, thread.comments, THREAD_WINDOW) : thread.comments) comments.push({ ...c, in: "thread", path: thread.path, line: thread.line, own: isOwn(c.body) });
  }
  if (comments.length) changes.push({ kind: "pr.comment", comments: comments.sort((a, b) => a.createdAt.localeCompare(b.createdAt)) });
  return changes;
}

/** Comments in `after` that `before` did not have. When `before` filled its window, one older than its oldest only fell out of it. */
function newIn<T extends SummaryComment>(before: T[], after: T[], window: number): T[] {
  const seen = new Set(before.map((c) => c.id));
  const oldest = before.length >= window ? before[0]?.createdAt : undefined;
  return after.filter((c) => !seen.has(c.id) && (oldest === undefined || c.createdAt >= oldest));
}

function plain(c: SummaryComment & { thumbsUp?: boolean }): SummaryComment {
  return { id: c.id, author: c.author, url: c.url, body: c.body, createdAt: c.createdAt, updatedAt: c.updatedAt };
}

function hash(text: string): string {
  return createHash("sha1").update(text).digest("hex");
}

function nodes(v: unknown): Record<string, unknown>[] {
  const list = (v as { nodes?: unknown } | null | undefined)?.nodes;
  return Array.isArray(list) ? (list.filter((n) => n && typeof n === "object") as Record<string, unknown>[]) : [];
}

function conn(v: unknown): { total: number; nodes: Record<string, unknown>[] } {
  const total = (v as { totalCount?: unknown } | null | undefined)?.totalCount;
  return { total: typeof total === "number" ? total : nodes(v).length, nodes: nodes(v) };
}

function login(v: unknown): string | null {
  const l = (v as { login?: unknown } | null | undefined)?.login;
  return typeof l === "string" ? l : null;
}

function str(value: unknown, fallback: string): string {
  return typeof value === "string" ? value : fallback;
}
