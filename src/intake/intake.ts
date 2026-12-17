import { mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { homedir } from "node:os";
import { actionsFor, currentConfig, resolveProfile, type Config, type RepoConfig } from "../server/config.ts";
import type { LaissoHome } from "../server/home.ts";
import { parseName, shortId, ticketLabel, type Tickets, type TicketRow, type NewTicket } from "../store/tickets.ts";
import type { PipelineVersions } from "../store/versions.ts";
import { checkActions, listPipelines, loadPipeline, PipelineError, type Pipeline } from "../pipeline/load.ts";
import { Git, missingTarget } from "../git.ts";
import { ulid } from "../ulid.ts";
import { slugify } from "./slug.ts";
import { detect, type Detection } from "./detect.ts";
import { trackerFor, TrackerError, type Issue, type Tracker } from "../tracker/tracker.ts";
import { missingFromPath, notOnPath } from "../tools/tools.ts";
import { parsePrRef, parsePrUrl, PullRequestError, type PrLookup, type PullRequests } from "../review/github.ts";
import type { GitHubRepo } from "../prs/query.ts";
import type { PrLinks } from "../store/links.ts";
import type { NewPrerequisite, Prerequisites, Threshold } from "../store/prerequisites.ts";
import type { Visits } from "../store/visits.ts";
import { isMet, parseAfter, reachedOf, thresholdLabel } from "./prerequisites.ts";

export class IntakeError extends Error {}

export interface IntakeRequest {
  input: string;
  repo?: string;
  pipeline?: string;
  /** What to call the Ticket in place of its reference or short id. */
  name?: string | null;
  /** PRs to link as Referenced, in any form `laisso pr link` takes; without a repo, the first one's names it. */
  prs?: string[];
  /** The Target Branch: where a new branch starts and the Ticket's PRs go; omitted, the repo's default branch. */
  target?: string | null;
  /** Prerequisites, as `laisso add --after` takes them: a Ticket, then `@merged` (the default), `@done` or `@stage:<name>`, then `@gates:<stage>` for a Stage past the first. */
  after?: string[];
}

/** One `--after` found: its Ticket, the threshold it must reach, and whether it already has. */
export interface FoundPrerequisite {
  of: TicketRow;
  threshold: Threshold;
  /** The Stage a `stage` threshold names; null for the others. */
  stage: string | null;
  /** The Stage of the new Ticket it gates, as named; null for its first. */
  gates: string | null;
  met: boolean;
  /** The entry as the human wrote it, to name in a refusal. */
  text: string;
}

/**
 * One Prerequisite as written (`LASSO-12@done@gates:implement`), found: refused when it does not parse, no Ticket
 * matches, the Ticket is Abandoned, it is `ticket` itself or would close a loop of Prerequisites back to it, or its
 * threshold Stage is not in the other Ticket's pinned Version. `ticket` is null for one not made yet. Refusals start
 * with `prefix` and the entry: `--after X` at Intake, the bare entry for an edit.
 */
export function findPrerequisite(text: string, ticket: string | null, deps: Pick<IntakeDeps, "tickets" | "links" | "prerequisites" | "visits" | "versions" | "home">, prefix = "--after "): FoundPrerequisite {
  const { tickets, links, prerequisites, visits, versions, home } = deps;
  const entry = text.trim();
  const spec = parseAfter(text, prefix);
  if ("problem" in spec) throw new IntakeError(spec.problem);
  const of = tickets.find(spec.key);
  if (!of) throw new IntakeError(`${prefix}${entry}: no Ticket matches ${spec.key}`);
  const label = ticketLabel(of);
  if (of.state === "abandoned") throw new IntakeError(`${prefix}${entry}: ${label} is Abandoned`);
  if (of.id === ticket) throw new IntakeError(`${prefix}${entry}: a Ticket can't wait on itself`);
  if (ticket !== null && prerequisites.wouldCycle(ticket, of.id)) throw new IntakeError(`${prefix}${entry}: ${label} already waits on this Ticket`);
  const base = { of, gates: spec.gates ?? null, text: entry };
  if (spec.threshold !== "stage") return { ...base, threshold: spec.threshold, stage: null, met: isMet(of, spec.threshold, links.links(of.id)) };
  let pipeline: Pipeline;
  try {
    pipeline = versions.forTicket(of, home.pipelinesDir);
  } catch (error) {
    if (error instanceof PipelineError) throw new IntakeError(`${prefix}${entry}: ${label}'s Pipeline cannot be read: ${error.message}`);
    throw error;
  }
  const stage = spec.stage!;
  const names = pipeline.stages.map((s) => s.name);
  if (!names.includes(stage)) {
    const version = of.pipeline_version === null ? pipeline.name : `${pipeline.name} v${of.pipeline_version}`;
    throw new IntakeError(`${prefix}${entry}: ${label}'s Pipeline (${version}) has no Stage ${stage}; it has ${names.join(", ")}`);
  }
  const reached = reachedOf(of, pipeline, visits.forTicket(of.id));
  return { ...base, threshold: "stage", stage, met: isMet(of, "stage", links.links(of.id), stage, reached) };
}

export interface Admitted {
  ticket: TicketRow;
  /** The branch already existed locally or on origin and was checked out rather than created. */
  branchExisted: boolean;
}

export interface IntakeDeps {
  config: Config;
  home: LaissoHome;
  tickets: Tickets;
  versions: PipelineVersions;
  links: PrLinks;
  /** Where a Prerequisite's Visits are read, for a `stage` threshold already met. */
  visits: Visits;
  /** Where each Prerequisite given at Intake is checked for a cycle. */
  prerequisites: Prerequisites;
  /** gh, to confirm each PR given at Intake. */
  prs: Pick<PullRequests, "lookup">;
  /** The GitHub owner/name of a repo in config.yaml, read from its checkout's origin; null when it has none. */
  githubOf: (repo: string) => Promise<GitHubRepo | null>;
}

/** Intake: turn a tracker reference or a prompt into a Ticket bound to a repo, a Pipeline, and a branch in its own worktree. */
export class Intake {
  private deps: IntakeDeps;

  constructor(deps: IntakeDeps) {
    this.deps = deps;
  }

  /**
   * Detection, shown before anything is confirmed. A reference is looked up on
   * its tracker so the title is known, and once the repo is settled the branch
   * is named and checked so the confirmation can say it already exists.
   */
  async detect(input: string, repoName?: string, prs: string[] = [], target?: string | null, after: string[] = []): Promise<Detection> {
    const { config, home } = this.deps;
    // Prerequisites are checked first: they need no repo, and a bad one is the quickest thing to fix.
    const prerequisites = this.findPrerequisites(after, null);
    // PRs given without a repo name it: the one whose origin is the first PR's repo.
    if (prs.length && !repoName) repoName = await this.repoOfPr(prs[0]!);
    const offered = offeredPipelines(home.pipelinesDir);
    const detection = detect(config, input, offered.names, repoName, offered.broken);
    for (const p of prerequisites) detection.notes.push(`after ${ticketLabel(p.of)} (${thresholdLabel(p)}): ${p.met ? "already met" : `not met yet; ${p.gates ?? "the first Stage"} waits for it`}`);
    let startsAtPr = false;
    if (repoName && prs.length) {
      detection.repo.suggestion = repoName;
      const referenced = await this.lookupPrs(prs, repoName);
      for (const pr of referenced) detection.notes.push(`referenced PR #${pr.number}: ${pr.title} (${pr.state.toLowerCase()})`);
      startsAtPr = (await this.prStart(referenced, repoName)) !== undefined;
    }
    const known = repoName ?? detection.repo.suggestion;
    const knownRepo = known ? this.repoConfig(known) : null;
    // The Target Branch is checked once the repo is known; the branch's own name, for a reference, once it is too.
    const settleTarget = async (ownBranch: string | null, exists: boolean): Promise<void> => {
      if (!target?.trim() || !known || !knownRepo) return;
      const git = new Git(expandHome(knownRepo.path));
      const name = await checkTarget(git, target, ownBranch, known);
      detection.target = { name: name ?? (await git.defaultBranch()), isDefault: name === null };
      if (name && !exists && !startsAtPr) detection.notes.push(`branch will start from ${name}`);
    };
    if (detection.kind === "prompt") {
      await settleTarget(null, false);
      return detection;
    }

    const reference = detection.reference!;
    this.assertNoActiveTicket(reference);

    const chosen = repoName ?? detection.repo.suggestion;
    const repo = chosen ? this.repoConfig(chosen) : null;
    if (chosen && !repo) throw new IntakeError(`repo ${chosen} is not in config.yaml`);
    if (chosen && repo) assertSameTracker(detection.kind, chosen, repo);
    const tracker = trackerFor(detection.kind, repo?.project);
    const issue = await fetchIssue(tracker, reference, chosen ?? null);
    detection.title = issue.title;

    if (repo) {
      const branch = this.referenceBranch(tracker, reference, issue.title);
      const git = new Git(expandHome(repo.path));
      await git.fetch();
      const exists = (await git.refExists(`refs/heads/${branch}`)) || (await git.refExists(`refs/remotes/origin/${branch}`));
      detection.branch = { name: branch, exists };
      if (exists) detection.notes.push(`existing branch ${branch} will be checked out`);
      await settleTarget(branch, exists);
    }
    return detection;
  }

  /** Admit a confirmed intake: mint the Ticket, its directory, worktree, and branch. */
  async admit(request: IntakeRequest): Promise<Admitted> {
    const { config, home, tickets } = this.deps;
    const input = (request.input ?? "").trim();
    if (!input) throw new IntakeError("nothing to intake: paste a reference or type a prompt");
    const named = parseName(request.name);
    if ("problem" in named) throw new IntakeError(named.problem);
    const offered = offeredPipelines(home.pipelinesDir);
    const detection = detect(config, input, offered.names, request.repo, offered.broken);

    const prs = request.prs ?? [];
    const repoName = request.repo ?? (prs.length ? await this.repoOfPr(prs[0]!) : detection.repo.suggestion);
    if (!repoName) throw new IntakeError("repo is ambiguous: pick one");
    const repo = this.repoConfig(repoName);
    if (!repo) throw new IntakeError(`repo ${repoName} is not in config.yaml`);
    // Every PR and Prerequisite is confirmed before anything is made, so a typo leaves nothing behind.
    const referenced = await this.lookupPrs(prs, repoName);
    const id = ulid();
    const prerequisites = this.findPrerequisites(request.after ?? [], id);

    const pipelineName = request.pipeline ?? repo.pipeline;
    let pipeline: Pipeline;
    try {
      pipeline = loadPipeline(home.pipelinesDir, pipelineName);
      if (pipeline.intake === false) throw new PipelineError(`Pipeline ${pipelineName} is kept as parts (intake: false), so it takes no Tickets; reuse its Stages from another Pipeline`);
      const now = currentConfig(home, config);
      checkActions(pipeline, actionsFor(now, repoName));
      // Every Runner Stage must reach a profile config defines for this repo, the inherited defaults included.
      for (const stage of pipeline.stages) {
        const profile = stage.kind === "runner" ? resolveProfile(now, repoName, pipeline, stage) : null;
        if (profile && "problem" in profile) throw new PipelineError(`Pipeline ${pipeline.name}: ${profile.problem}`);
      }
    } catch (error) {
      if (error instanceof PipelineError) throw new IntakeError(error.message);
      throw error;
    }
    // The gated Stage is this Ticket's own, so it is checked once the Pipeline is known.
    const stageNames = pipeline.stages.map((s) => s.name);
    for (const p of prerequisites) {
      if (p.gates !== null && !stageNames.includes(p.gates)) throw new IntakeError(`--after ${p.text}: Pipeline ${pipeline.name} has no Stage ${p.gates} to gate; it has ${stageNames.join(", ")}`);
    }

    let row: Omit<NewTicket, "pipeline_version" | "branch" | "worktree" | "name">;
    let branch: string;
    if (detection.kind === "prompt") {
      row = { id, repo: repoName, reference: null, origin: "prompt", prompt: input, title: promptTitle(input), body: null, pipeline: pipeline.name, stage: pipeline.stages[0]!.name };
      branch = branchName(config.branch_prefix, shortId(id), slugify(input));
    } else {
      const reference = detection.reference!;
      this.assertNoActiveTicket(reference);
      assertSameTracker(detection.kind, repoName, repo);
      const tracker = trackerFor(repo.tracker, repo.project);
      const issue = await fetchIssue(tracker, reference, repoName);
      row = { id, repo: repoName, reference, origin: "tracker", prompt: null, title: issue.title, body: issue.body, pipeline: pipeline.name, stage: pipeline.stages[0]!.name };
      branch = this.referenceBranch(tracker, reference, issue.title);
    }

    const ticketDir = path.join(home.ticketsDir, id);
    const worktree = path.join(ticketDir, "worktree");
    mkdirSync(path.join(ticketDir, "sessions"), { recursive: true });

    // A new branch starts at the head of the first Referenced PR in the Ticket's own repo, so the agent sees its code.
    const start = await this.prStart(referenced, repoName);

    const git = new Git(expandHome(repo.path));
    let target: string | null;
    let existed: boolean;
    try {
      // Checked before the worktree is made, so a refused Target Branch leaves nothing behind.
      target = request.target?.trim() ? await checkTarget(git, request.target, branch, repoName) : null;
      ({ existed } = await git.addWorktree(worktree, branch, { fromPr: start?.number, target }));
    } catch (error) {
      rmSync(ticketDir, { recursive: true, force: true });
      throw error;
    }

    try {
      // Pinned last, so a refused Intake numbers no Version.
      const now = new Date().toISOString();
      const rows: NewPrerequisite[] = prerequisites.map((p) => ({ prerequisite: p.of.id, threshold: p.threshold, stage: p.stage, gates: p.gates, met_at: p.met ? now : null }));
      const ticket = tickets.insert({ ...row, name: named.name, pipeline_version: this.deps.versions.pin(pipeline), branch, target_branch: target, worktree }, now, rows);
      // A Referenced link is refused only on an Abandoned Ticket, which a new one is not.
      for (const pr of referenced) {
        this.deps.links.link(ticket, pr.url, "referenced", "human");
        this.deps.links.update(ticket.id, pr.url, { title: pr.title, state: pr.state, head: pr.head, base: pr.base, author: pr.author });
      }
      return { ticket, branchExisted: existed };
    } catch (error) {
      await git.removeWorktree(worktree).catch(() => undefined);
      rmSync(ticketDir, { recursive: true, force: true });
      throw error;
    }
  }

  /**
   * Each `--after` found, in the order given. Refused: a bad threshold, a Ticket
   * nothing matches, an Abandoned one, the same Ticket twice, one that would
   * close a loop of Prerequisites back to `ticket` (none can, for a Ticket not yet made),
   * and a threshold Stage the other Ticket's pinned Pipeline Version does not have.
   * The Stage it gates is only read here; `admit` checks it against the new Ticket's Pipeline.
   */
  private findPrerequisites(after: string[], ticket: string | null): FoundPrerequisite[] {
    const found: FoundPrerequisite[] = [];
    for (const text of after) {
      const p = findPrerequisite(text, ticket, this.deps);
      if (found.some((f) => f.of.id === p.of.id)) throw new IntakeError(`--after ${p.text}: ${ticketLabel(p.of)} is already a Prerequisite`);
      found.push(p);
    }
    return found;
  }

  /** One Prerequisite of an existing Ticket, as `laisso after` and the dashboard add it: the entry alone names it in a refusal. */
  findPrerequisite(text: string, ticket: string): FoundPrerequisite {
    return findPrerequisite(text, ticket, this.deps, "");
  }

  /** The first Referenced PR in the Ticket's own repo, whose head a new branch starts at; undefined when there is none. */
  private async prStart(referenced: PrLookup[], repoName: string): Promise<PrLookup | undefined> {
    const github = referenced.length ? await this.deps.githubOf(repoName) : null;
    return github ? referenced.find((pr) => sameRepo(pr.url, github)) : undefined;
  }

  /** The configured repo whose GitHub origin is the PR's repo; the PR must name its repo, since no Ticket repo can yet. */
  private async repoOfPr(input: string): Promise<string> {
    const ref = parsePrRef(input, null);
    if ("problem" in ref) throw new IntakeError(`--pr ${input.trim()} needs a repo: give owner/repo#N or the URL, or pass --repo`);
    const wanted = `${ref.owner}/${ref.repo}`.toLowerCase();
    for (const name of Object.keys(this.deps.config.repos)) {
      const github = await this.deps.githubOf(name);
      if (github && `${github.owner}/${github.name}`.toLowerCase() === wanted) return name;
    }
    throw new IntakeError(`no repo in config.yaml has its origin at github.com/${ref.owner}/${ref.repo}: pass --repo`);
  }

  /** Each PR given at Intake as GitHub has it, once each, in the order given; the bare forms are in the Ticket's repo. */
  private async lookupPrs(prs: string[], repoName: string): Promise<PrLookup[]> {
    if (!prs.length) return [];
    const home = await this.deps.githubOf(repoName);
    const found: PrLookup[] = [];
    for (const input of prs) {
      const ref = parsePrRef(input, home);
      if ("problem" in ref) throw new IntakeError(ref.problem);
      let pr: PrLookup;
      try {
        pr = await this.deps.prs.lookup(ref);
      } catch (error) {
        if (error instanceof PullRequestError) throw new IntakeError(error.message);
        throw error;
      }
      if (!found.some((f) => f.url === pr.url)) found.push(pr);
    }
    return found;
  }

  private repoConfig(name: string): RepoConfig | null {
    return this.deps.config.repos[name] ?? null;
  }

  /** One active Ticket per reference; a done or abandoned one may be intaken again. */
  private assertNoActiveTicket(reference: string): void {
    const active = this.deps.tickets.activeByReference(reference);
    if (active) throw new IntakeError(`${reference} already has an active Ticket (${active.id})`);
  }

  private referenceBranch(tracker: Tracker, reference: string, title: string): string {
    return branchName(this.deps.config.branch_prefix, tracker.branchKey(reference), slugify(title));
  }
}

/**
 * A Target Branch named at Intake, checked against the repo after a fetch: a
 * valid branch name, on origin or local, and not the Ticket's own branch.
 * Returns the name, or null when it is the repo's default branch, which a
 * Ticket records as no Target Branch at all.
 */
export async function checkTarget(git: Git, target: string, ownBranch: string | null, repoName: string): Promise<string | null> {
  const name = target.trim();
  try {
    await git.exec(["check-ref-format", "--branch", name]);
  } catch {
    throw new IntakeError(`Target Branch ${name} is not a valid branch name`);
  }
  if (ownBranch !== null && name === ownBranch) throw new IntakeError(`Target Branch ${name} is the Ticket's own branch; name the branch its work should go into`);
  await git.fetch();
  if (!(await git.resolveBranch(name))) throw new IntakeError(`${missingTarget(name)} in repo ${repoName}`);
  return name === (await git.defaultBranch()) ? null : name;
}

/** A JIRA key cannot land in a GitHub-tracked repo, nor the reverse. */
function assertSameTracker(kind: Detection["kind"], repoName: string, repo: RepoConfig): void {
  if (kind !== "prompt" && kind !== repo.tracker) throw new IntakeError(`repo ${repoName} is tracked on ${repo.tracker}, not ${kind}`);
}

/** The issue from its tracker; a tracker CLI missing from PATH is named with the reference, and the repo once chosen, that needed it. */
async function fetchIssue(tracker: Tracker, reference: string, repoName: string | null): Promise<Issue> {
  try {
    return await tracker.fetchIssue(reference);
  } catch (error) {
    if (!(error instanceof TrackerError)) throw error;
    const { unstarted } = error;
    if (unstarted && missingFromPath(unstarted.tool, unstarted.errno)) throw new IntakeError(notOnPath(unstarted.tool, repoName ? `${reference} in repo ${repoName}` : reference));
    throw new IntakeError(error.message);
  }
}

/** Whether a PR's URL is in this GitHub repo. */
function sameRepo(url: string, github: GitHubRepo): boolean {
  const ref = parsePrUrl(url);
  return ref !== null && `${ref.owner}/${ref.repo}`.toLowerCase() === `${github.owner}/${github.name}`.toLowerCase();
}

function promptTitle(input: string): string {
  return input.length > 80 ? input.slice(0, 77).trimEnd() + "..." : input;
}

export function branchName(prefix: string, key: string, slug: string): string {
  const base = `${key}-${slug}`;
  return prefix ? `${prefix.replace(/\/+$/, "")}/${base}` : base;
}

export function expandHome(p: string): string {
  return p.startsWith("~/") ? path.join(homedir(), p.slice(2)) : p;
}

/** The Pipelines Intake offers: every one but those kept as parts, with those that do not load named apart. */
function offeredPipelines(dir: string): { names: string[]; broken: string[] } {
  const names: string[] = [];
  const broken: string[] = [];
  for (const name of listPipelines(dir)) {
    try {
      if (loadPipeline(dir, name).intake !== false) names.push(name);
    } catch {
      names.push(name);
      broken.push(name);
    }
  }
  return { names, broken };
}
