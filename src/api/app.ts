import type { Upgrades } from "../store/upgrades.ts";
import type { UpgradePlan, VersionUpgrade } from "../session/upgrade.ts";
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import type { Changes, Change } from "../server/changes.ts";
import { inOrder, type EventStream } from "../events/stream.ts";
import { EVENT_FORMAT } from "../events/event.ts";
import { matches, parseFilter } from "../events/filter.ts";
import { buildEvent } from "../events/event.ts";
import { AttentionWatcher, attentionOf } from "../events/attention.ts";
import { ConfigError, patchConfigText, writeProfileText, deleteProfileText, repoDefaultText, profileNamers, applyLive, RESTART_KEYS, parseConfig, currentConfig, prListsBlock, prListsText, type Config } from "../server/config.ts";
import type { PrLists } from "../prs/lists.ts";
import type { LaissoHome } from "../server/home.ts";
import type { Tick } from "../server/tick.ts";
import { parseName, ticketLabel, type Tickets, type TicketRow } from "../store/tickets.ts";
import type { PipelineVersions } from "../store/versions.ts";
import type { Sessions } from "../store/sessions.ts";
import type { Visits } from "../store/visits.ts";
import type { Feedback } from "../store/feedback.ts";
import type { PrLinks, PrRole } from "../store/links.ts";
import type { Prerequisites } from "../store/prerequisites.ts";
import { afterList, matchPrerequisite } from "../intake/prerequisites.ts";
import { parsePrRef, parsePrUrl, PullRequestError, type PullRequests } from "../review/github.ts";
import type { GitHubRepo } from "../prs/query.ts";
import type { Runs } from "../session/runs.ts";
import { RunError } from "../session/runs.ts";
import { ArtifactWarning, TriggerError, type Progress } from "../session/progress.ts";
import { TerminalError, type Terminal } from "../session/terminal.ts";
import { SetupError } from "../setup/command.ts";
import type { Exits, ExtendRequest } from "../session/exits.ts";
import type { Overrides } from "../session/overrides.ts";
import type { Budgets } from "../budget/budgets.ts";
import type { Queue } from "../session/queue.ts";
import { Intake, IntakeError, type IntakeRequest } from "../intake/intake.ts";
import { RetargetError, type Retarget } from "../intake/retarget.ts";
import { PipelineError, type Pipeline } from "../pipeline/load.ts";
import { PipelineFiles } from "../pipeline/files.ts";
import { WouldBreak } from "../pipeline/impact.ts";
import type { Dashboard } from "../dashboard/page.ts";
import { ticketView, ticketDetail, sessionView, prView, type RoutePickView, sortForLedger, pipelineListing, pipelineFileView, pipelineVersionView, actionListings, type LiveVersionView, type ViewContext, type IntakeResult, type ConfigFile, type PrListsYaml, type Health, type MissingTool, type VersionView } from "./views.ts";
import { readFileSync } from "node:fs";
import { isPlainObject } from "../fields.ts";
import { replaceFile } from "../atomic-write.ts";
import { noticeText, type VersionNotice } from "../version-notice.ts";

/** `?confirm=1` (or true) on a Pipeline write: go ahead though it breaks other Pipelines. */
const confirmed = (value: string | undefined) => value === "1" || value === "true";

export interface AppDeps {
  config: Config;
  home: LaissoHome;
  tick: Tick;
  tickets: Tickets;
  versions: PipelineVersions;
  sessions: Sessions;
  visits: Visits;
  upgrades: Upgrades;
  upgrade: VersionUpgrade;
  feedback: Feedback;
  links: PrLinks;
  /** Each Ticket's Prerequisites (LASSO-263), for Intake and the Gated display. */
  prerequisites: Prerequisites;
  /** gh, for the one lookup that confirms a PR before it is linked. */
  prs: PullRequests;
  /** The GitHub owner/name of a repo in config.yaml, read from its checkout's origin; null when it has none. */
  githubOf: (repo: string) => Promise<GitHubRepo | null>;
  runs: Runs;
  progress: Progress;
  terminal: Terminal;
  exits: Exits;
  overrides: Overrides;
  budgets: Budgets;
  queue: Queue;
  changes: Changes;
  /** What happens to Tickets, announced to `laisso events` and anyone else listening (CONTEXT.md: Event). */
  events: EventStream;
  /** The Pull Requests page's lists, cached in memory for every tab. */
  prLists: PrLists;
  dashboard: Dashboard;
  /** Changes a Ticket's Target Branch before its first Stage; a Ticket mid-change takes no Trigger. */
  retarget: Retarget;
  version: string;
  /** Needed tools PATH lacked at startup; the dashboard header lists them. */
  missingTools?: MissingTool[];
  /** The version notice as last checked (held by VersionCheck). */
  versionNotice: () => VersionNotice;
}

/** How long /api/events gathers changes before sending: a burst of writes to one Ticket goes out as one event. */
const EVENT_GATHER_MS = 150;
/** A comment line this often keeps idle proxies and the browser from dropping the stream. */
const EVENT_KEEPALIVE_MS = 20_000;

/** The one JSON API under /api. The dashboard page and the CLI are both clients of it. */
export function createApp(deps: AppDeps): Hono {
  const app = new Hono();
  const intake = new Intake({ config: deps.config, home: deps.home, tickets: deps.tickets, versions: deps.versions, links: deps.links, visits: deps.visits, prerequisites: deps.prerequisites, prs: deps.prs, githubOf: deps.githubOf });
  const baseUrl = `http://localhost:${deps.config.port}`;
  const views: Omit<ViewContext, "queuePosition" | "profiles"> = {
    baseUrl,
    pipelineFor: (ticket: TicketRow): Pipeline | null => {
      try {
        return deps.versions.forTicket(ticket, deps.home.pipelinesDir);
      } catch {
        return null;
      }
    },
    driftFor: (ticket: TicketRow) => deps.versions.drift(ticket, deps.home.pipelinesDir),
    sessionsFor: (ticket: TicketRow) => deps.sessions.forTicket(ticket.id),
    visitsFor: (ticket: TicketRow) => deps.visits.forTicket(ticket.id),
    upgradesFor: (ticket: TicketRow) => deps.upgrades.forTicket(ticket.id),
    feedbackFor: (session) => deps.feedback.forSession(session.id),
    linksFor: (ticket) => deps.links.links(ticket.id),
    prerequisitesFor: (ticket) => deps.prerequisites.withTickets(ticket.id),
    budgetFor: (ticket, pipeline, stage, rows) => deps.budgets.view(ticket, pipeline, stage, rows),
    routeBudgetsFor: (ticket, stage) => deps.budgets.routes(ticket, stage),
  };
  /** The view context for one request: queue positions and config.yaml are read once for every Ticket it renders. */
  const viewContext = (): ViewContext => {
    const positions = deps.queue.positions();
    return { ...views, queuePosition: (ticket) => positions.get(ticket.id) ?? null, profiles: currentConfig(deps.home, deps.config) };
  };

  watchAttention(deps, viewContext);

  // Every response carries the version, so a client can tell Laisso from a stranger on the port.
  app.use("*", async (c, next) => {
    await next();
    c.header("x-laisso-version", deps.version);
  });

  app.onError((error, c) => {
    // A Pipeline save or delete that would stop others loading: 409, with each one it breaks, until sent with ?confirm=1.
    if (error instanceof WouldBreak) return c.json({ error: error.message, breaks: error.breaks }, 409);
    if (error instanceof RetargetError) return c.json({ error: error.message }, 409);
    if (error instanceof IntakeError || error instanceof RunError || error instanceof TriggerError || error instanceof TerminalError || error instanceof SetupError || error instanceof PipelineError || error instanceof ConfigError) return c.json({ error: error.message }, 400);
    if (error instanceof ArtifactWarning) return c.json({ error: error.message, artifact: error.artifact, detail: error.detail, override: true }, 409);
    console.error(error);
    return c.json({ error: error.message }, 500);
  });

  app.get("/api/health", (c) => c.json({ ok: true, pid: process.pid, version: deps.version, home: deps.home.root, missingTools: deps.missingTools ?? [] } satisfies Health));

  app.get("/api/version", (c) => {
    const notice = deps.versionNotice();
    return c.json({ version: deps.version, notice, text: noticeText(notice) } satisfies VersionView);
  });

  app.get("/api/tick", (c) => c.json(deps.tick.status()));

  // The dashboard's push channel (Server-Sent Events). Each event names what changed, never the data:
  // "ticket" {ticket}, "stdout" {ticket, session}, "tick" {the tick status}, "config" {} and "pipeline" {pipeline} after an edit through /api,
  // "version" {} when the version notice changes, "prlists" {} when a PR List starts or finishes fetching. The page re-reads what it shows through the ordinary routes, and
  // after a reconnect re-reads everything, as it may have missed some.
  app.get("/api/events", (c) =>
    streamSSE(c, async (stream) => {
      const gathered = new Map<string, Change>();
      let timer: NodeJS.Timeout | null = null;
      const flush = async () => {
        timer = null;
        const batch = [...gathered.values()];
        gathered.clear();
        for (const change of batch) {
          if (stream.aborted || stream.closed) return;
          const data = change.kind === "tick" ? deps.tick.status() : change.kind === "config" || change.kind === "version" || change.kind === "prlists" ? {} : change.kind === "pipeline" ? { pipeline: change.pipeline } : change.kind === "stdout" ? { ticket: change.ticket, session: change.session } : { ticket: change.ticket };
          await stream.writeSSE({ event: change.kind, data: JSON.stringify(data) });
        }
      };
      let finish!: () => void;
      const finished = new Promise<void>((resolve) => (finish = resolve));
      const unsubscribe = deps.changes.subscribe((change) => {
        gathered.set(change.kind === "tick" || change.kind === "config" || change.kind === "version" || change.kind === "prlists" ? change.kind : change.kind === "pipeline" ? `pipeline:${change.pipeline}` : change.kind === "stdout" ? `stdout:${change.session}` : `ticket:${change.ticket}`, change);
        timer ??= setTimeout(() => void flush().catch(finish), EVENT_GATHER_MS);
      }, () => finish());
      stream.onAbort(() => finish());
      const keepalive = setInterval(() => void stream.write(": keepalive\n\n").catch(finish), EVENT_KEEPALIVE_MS);
      await stream.writeSSE({ event: "hello", data: JSON.stringify(deps.tick.status()) });
      await finished;
      unsubscribe();
      clearInterval(keepalive);
      if (timer) clearTimeout(timer);
    }),
  );
  // Events (CONTEXT.md: Event) as Server-Sent Events, for `laisso events` and any other listener. Unlike /api/events,
  // each one says what happened, in full: the SSE event is its kind, the data its JSON. Live only: a listener hears
  // what happens while it is connected, after a "hello" {version} that says it is. Experimental (LASSO-269).
  // ?ticket=, ?kind= and ?stage= narrow it, each repeatable: any value of one, and every one given, must match.
  app.get("/api/event-stream", (c) => {
    const asked = parseFilter({ tickets: c.req.queries("ticket"), kinds: c.req.queries("kind"), stages: c.req.queries("stage"), prs: c.req.queries("pr") });
    if ("problem" in asked) return c.json({ error: asked.problem }, 400);
    const { filter } = asked;
    return streamSSE(c, async (stream) => {
      let finish!: () => void;
      const finished = new Promise<void>((resolve) => (finish = resolve));
      const write = inOrder(
        (event) => (stream.aborted || stream.closed ? Promise.resolve() : stream.writeSSE({ event: event.kind, id: event.id, data: JSON.stringify(event) })),
        () => finish(),
      );
      const unsubscribe = deps.events.subscribe((event) => (matches(filter, event) ? write(event) : undefined), () => finish());
      stream.onAbort(() => finish());
      const keepalive = setInterval(() => void stream.write(": keepalive\n\n").catch(finish), EVENT_KEEPALIVE_MS);
      await stream.writeSSE({ event: "hello", data: JSON.stringify({ version: EVENT_FORMAT }) });
      await finished;
      unsubscribe();
      clearInterval(keepalive);
    });
  });

  // Check now also refreshes every PR List, whether or not a Tick is already running to join.
  app.post("/api/check-now", async (c) => {
    await deps.prLists.checkNow();
    return c.json(await deps.tick.run("check-now"));
  });

  app.post("/api/intake/detect", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { input?: string; repo?: string; prs?: unknown; target?: unknown; after?: unknown };
    if (!body.input?.trim()) return c.json({ error: "nothing to intake: paste a reference or type a prompt" }, 400);
    return c.json(await intake.detect(body.input, body.repo, prList(body.prs), targetOf(body.target), afterList(body.after)));
  });

  app.get("/api/tickets", (c) => {
    const all = c.req.query("all") === "1" || c.req.query("all") === "true";
    // `ended=done,abandoned` adds just those ended states to the active Tickets; the Ledger asks only for what its filter shows.
    const ended = (c.req.query("ended") ?? "").split(",").filter((s): s is "done" | "abandoned" => s === "done" || s === "abandoned");
    const ctx = viewContext();
    return c.json(sortForLedger(deps.tickets.list({ all, ended }).map((t) => ticketView(t, ctx))));
  });

  app.post("/api/tickets", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Partial<IntakeRequest>;
    const { ticket, branchExisted } = await intake.admit({ input: body.input ?? "", repo: body.repo, pipeline: body.pipeline, name: body.name, prs: prList(body.prs), target: targetOf(body.target), after: afterList(body.after) });
    await deps.progress.admitted(ticket);
    const result: IntakeResult = { ...ticketView(deps.tickets.get(ticket.id)!, viewContext()), branchExisted };
    return c.json(result, 201);
  });

  // Name a Ticket (LASSO-108): shown in place of its reference or short id; null or empty clears it. Any state may be renamed.
  app.put("/api/tickets/:id/name", async (c) => {
    const ticket = deps.tickets.find(c.req.param("id"));
    if (!ticket) return c.json({ error: `no Ticket matches ${c.req.param("id")}` }, 404);
    const body = (await c.req.json().catch(() => ({}))) as { name?: unknown };
    const named = parseName(body.name);
    if ("problem" in named) return c.json({ error: named.problem }, 400);
    deps.tickets.update(ticket.id, { name: named.name });
    return c.json(ticketDetail(deps.tickets.get(ticket.id)!, viewContext()));
  });

  // Change the Target Branch (LASSO-264): only before the first Stage starts; null, empty or the default's name is the default branch.
  app.put("/api/tickets/:id/target", async (c) => {
    const ticket = deps.tickets.find(c.req.param("id"));
    if (!ticket) return c.json({ error: `no Ticket matches ${c.req.param("id")}` }, 404);
    const body = (await c.req.json().catch(() => ({}))) as { target?: unknown };
    if (body.target !== undefined && body.target !== null && typeof body.target !== "string") return c.json({ error: "target must be a branch name, or null for the default branch" }, 400);
    const changed = await deps.retarget.change(ticket, targetOf(body.target));
    return c.json(ticketDetail(changed, viewContext()));
  });

  // Edit a Ticket's Prerequisites after Intake (LASSO-268). Add (or replace an unmet one) takes one entry as Intake's
  // --after does; remove names one of the Ticket's own, by id, short id or reference. An edit may open the gate, so
  // it waits out a Target Branch change and kicks a Tick so an opened gate starts promptly.
  const prerequisitesRoute = "/api/tickets/:id/prerequisites";
  app.post(prerequisitesRoute, async (c) => {
    const ticket = deps.tickets.find(c.req.param("id"));
    if (!ticket) return c.json({ error: `no Ticket matches ${c.req.param("id")}` }, 404);
    if (deps.retarget.busy(ticket.id)) throw new RetargetError(`Ticket ${ticketLabel(ticket)}'s Target Branch is being changed; try again`);
    const body = ((await c.req.json().catch(() => null)) ?? {}) as { after?: unknown };
    if (typeof body.after !== "string" || !body.after.trim()) return c.json({ error: "after must name one Ticket, as in LASSO-12@done@gates:implement" }, 400);
    const edited = await deps.progress.addPrerequisite(ticket, intake.findPrerequisite(body.after, ticket.id));
    deps.tick.kick("prerequisites");
    return c.json(ticketDetail(edited, viewContext()));
  });
  app.delete(prerequisitesRoute, async (c) => {
    const ticket = deps.tickets.find(c.req.param("id"));
    if (!ticket) return c.json({ error: `no Ticket matches ${c.req.param("id")}` }, 404);
    if (deps.retarget.busy(ticket.id)) throw new RetargetError(`Ticket ${ticketLabel(ticket)}'s Target Branch is being changed; try again`);
    const body = ((await c.req.json().catch(() => null)) ?? {}) as { prerequisite?: unknown };
    const key = typeof body.prerequisite === "string" ? body.prerequisite.trim() : "";
    if (!key) return c.json({ error: "prerequisite must name one of the Ticket's Prerequisites" }, 400);
    if (key.includes("@")) return c.json({ error: `remove takes only the Ticket, not @${key.split("@").slice(1).join("@")}` }, 400);
    const row = matchPrerequisite(deps.prerequisites.withTickets(ticket.id), key);
    if (!row) return c.json({ error: `${key} is not a Prerequisite of ${ticketLabel(ticket)}` }, 404);
    const edited = await deps.progress.removePrerequisite(ticket, row.prerequisite);
    deps.tick.kick("prerequisites");
    return c.json(ticketDetail(edited, viewContext()));
  });

  app.get("/api/tickets/:id", (c) => {
    const ticket = deps.tickets.find(c.req.param("id"));
    if (!ticket) return c.json({ error: `no Ticket matches ${c.req.param("id")}` }, 404);
    return c.json(ticketDetail(ticket, viewContext()));
  });

  // The Triggers on a Ticket (spec: Triggers per Ticket). Each answers with the Ticket as it now stands.
  const trigger = (route: string, pull: (ticket: TicketRow, body: Record<string, unknown>) => Promise<TicketRow> | TicketRow) =>
    app.post(`/api/tickets/:id/${route}`, async (c) => {
      const ticket = deps.tickets.find(c.req.param("id"));
      if (!ticket) return c.json({ error: `no Ticket matches ${c.req.param("id")}` }, 404);
      // The branch is moving under the Ticket: nothing may start, end or move it until that is through.
      if (deps.retarget.busy(ticket.id)) throw new RetargetError(`Ticket ${ticketLabel(ticket)}'s Target Branch is being changed; try again`);
      const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
      return c.json(ticketDetail(await pull(ticket, body), viewContext()));
    });

  // Set up Laisso (`laisso setup`) from the dashboard: the setup Runner opens in a terminal beside the Laisso process.
  app.post("/api/setup", async (c) => c.json(await deps.terminal.openSetup()));

  trigger("terminal", async (ticket) => {
    const { pipeline, stage } = deps.progress.humanStage(ticket);
    await deps.terminal.open(ticket, pipeline, stage);
    return deps.tickets.get(ticket.id)!;
  });
  // Mark done (LASSO-198): {} or { override: true } is "Done, walk forward", the artifact checked unless overridden;
  // { route, note? } is "Done via <route>", a human's choice of a declared Route that skips the artifact check and
  // never counts. Send to Stage, the menu's third entry, is the send Trigger below.
  trigger("done", async (ticket, body) => {
    if (body.route !== undefined && body.route !== null && (typeof body.route !== "string" || !body.route)) throw new TriggerError("route must name a declared Route of the Stage, or be left out to walk forward");
    if (body.note !== undefined && body.note !== null && typeof body.note !== "string") throw new TriggerError("note must be text");
    const choice = typeof body.route === "string" ? { route: body.route, note: typeof body.note === "string" ? body.note.trim() || null : null } : null;
    const done = await deps.progress.markDone(ticket, body.override === true, choice);
    if (choice) await deps.tick.run("start");
    return deps.tickets.get(done.id)!;
  });
  trigger("skip", (ticket) => deps.progress.skip(ticket));
  trigger("start", async (ticket) => {
    const released = await deps.progress.start(ticket);
    await deps.tick.run("start");
    return deps.tickets.get(released.id)!;
  });
  // Send to Stage (LASSO-197): { stage, instructions?, route? } moves the Ticket to any Stage of its Pipeline on a
  // new Visit, the instructions its note and a declared Route of the current Stage to that Stage reused for its text.
  // Refused only while a Session other than a terminal runs; never for a Route Budget.
  trigger("send", async (ticket, body) => {
    if (typeof body.stage !== "string" || !body.stage) throw new TriggerError("stage must name the Stage to send the Ticket to");
    if (body.instructions !== undefined && body.instructions !== null && typeof body.instructions !== "string") throw new TriggerError("instructions must be text");
    if (body.route !== undefined && body.route !== null && (typeof body.route !== "string" || !body.route)) throw new TriggerError("route must name a declared Route, or be left out to send with only your words");
    const sent = await deps.progress.send(ticket, { stage: body.stage, note: typeof body.instructions === "string" ? body.instructions.trim() || null : null, route: typeof body.route === "string" ? body.route : null });
    await deps.tick.run("start");
    return deps.tickets.get(sent.id)!;
  });
  // Upgrade to the Pipeline as the file stands (LASSO-201): GET says what it would do, for the dialog; POST
  // { stage?, drop? } does it, landing on `stage` (left out: the Ticket's own Stage, its Visit continuing), and
  // `drop: true` confirms dropping a pending or held Route pick the new Version cannot take.
  app.get("/api/tickets/:id/upgrade", (c) => {
    const ticket = deps.tickets.find(c.req.param("id"));
    if (!ticket) return c.json({ error: `no Ticket matches ${c.req.param("id")}` }, 404);
    const { pipeline: _pipeline, ...plan } = deps.upgrade.plan(ticket);
    return c.json(plan satisfies UpgradePlan);
  });
  trigger("upgrade", (ticket, body) => deps.upgrade.upgrade(ticket, body));
  // The six exits from a Flag; Mark done and Skip above accept a Flagged Ticket too, and Abandon any active one.
  // Retry with { profile } ("retry with…") sets the Stage's override to it first, then retries under it.
  trigger("retry", (ticket, body) => deps.exits.retry(ticket, body.profile));
  trigger("resume", (ticket) => deps.exits.resume(ticket));
  trigger("extend", (ticket, body) => deps.exits.extend(ticket, body as ExtendRequest));
  // Abandon with { close: [PR URL…] } closes only those of the Ticket's open Owned PRs; without it, all of them (LASSO-169).
  trigger("abandon", (ticket, body) => deps.exits.abandon(ticket, body.close));
  // A human steps into a headless Stage's Session in a terminal and hands it back, or reads the draft a gate holds before Start.
  trigger("takeover", (ticket) => deps.exits.takeOver(ticket));
  trigger("handback", (ticket) => deps.exits.handBack(ticket));
  trigger("draft", (ticket) => deps.exits.openDraft(ticket));
  // Chat: the default profile in a terminal on the Ticket's worktree, at any time on an active Ticket; changes nothing.
  trigger("chat", async (ticket) => {
    if (ticket.state !== "active") throw new TriggerError(`Ticket ${ticket.reference ?? ticket.id} is ${ticket.state}`);
    const alongside = deps.sessions.running(ticket.id).find((s) => s.mode === "headless") ?? null;
    await deps.terminal.openChat(ticket, alongside);
    return ticket;
  });

  // A human's profile for one Runner Stage of one Ticket (LASSO-75): it wins over the Pipeline's choice from the
  // Stage's next Session, retries and Rounds included, until cleared. A Session already running keeps its own.
  const stageRoute = "/api/tickets/:id/stages/:stage/profile";
  app.put(stageRoute, async (c) => {
    const ticket = deps.tickets.find(c.req.param("id"));
    if (!ticket) return c.json({ error: `no Ticket matches ${c.req.param("id")}` }, 404);
    const body = ((await c.req.json().catch(() => null)) ?? {}) as { profile?: unknown };
    return c.json(ticketDetail(deps.overrides.set(ticket, c.req.param("stage"), body.profile), viewContext()));
  });
  app.delete(stageRoute, (c) => {
    const ticket = deps.tickets.find(c.req.param("id"));
    if (!ticket) return c.json({ error: `no Ticket matches ${c.req.param("id")}` }, 404);
    return c.json(ticketDetail(deps.overrides.clear(ticket, c.req.param("stage")), viewContext()));
  });

  // A Ticket's PR links (LASSO-164), what `laisso pr` drives. A PR is given as a URL, owner/repo#N, #N or N; the bare
  // forms are in the Ticket's repo. A link or unlink on an active Ticket kicks a Tick so the PR is polled at once;
  // on a done Ticket it is only recorded. A request carrying a Session id (x-laisso-session) links as the agent.
  const prsRoute = "/api/tickets/:id/prs";
  app.get(prsRoute, (c) => {
    const ticket = deps.tickets.find(c.req.param("id"));
    if (!ticket) return c.json({ error: `no Ticket matches ${c.req.param("id")}` }, 404);
    return c.json(deps.links.links(ticket.id).map(prView));
  });
  app.post(prsRoute, async (c) => {
    const ticket = deps.tickets.find(c.req.param("id"));
    if (!ticket) return c.json({ error: `no Ticket matches ${c.req.param("id")}` }, 404);
    const body = ((await c.req.json().catch(() => null)) ?? {}) as { pr?: unknown; role?: unknown };
    const role: PrRole | null = body.role === undefined ? "owned" : body.role === "owned" || body.role === "referenced" ? body.role : null;
    if (!role) return c.json({ error: "role must be owned or referenced" }, 400);
    const ref = parsePrRef(typeof body.pr === "string" ? body.pr : "", await deps.githubOf(ticket.repo));
    if ("problem" in ref) return c.json({ error: ref.problem }, 400);
    let found;
    try {
      found = await deps.prs.lookup(ref);
    } catch (error) {
      if (error instanceof PullRequestError) return c.json({ error: error.message }, 400);
      throw error;
    }
    const linked = deps.links.link(ticket, found.url, role, c.req.header("x-laisso-session") ? "agent" : "human");
    if ("refused" in linked) return c.json({ error: linked.refused }, 409);
    const link = deps.links.update(ticket.id, found.url, { title: found.title, state: found.state, head: found.head, base: found.base, author: found.author })!;
    if (ticket.state === "active") deps.tick.kick("pr-link");
    return c.json(prView(link));
  });
  app.delete(prsRoute, async (c) => {
    const ticket = deps.tickets.find(c.req.param("id"));
    if (!ticket) return c.json({ error: `no Ticket matches ${c.req.param("id")}` }, 404);
    const body = ((await c.req.json().catch(() => null)) ?? {}) as { pr?: unknown };
    const ref = parsePrRef(typeof body.pr === "string" ? body.pr : "", await deps.githubOf(ticket.repo));
    if ("problem" in ref) return c.json({ error: ref.problem }, 400);
    // Matched by repo and number, not the URL's spelling: what was linked is GitHub's URL, what is given may differ in case.
    const same = (url: string) => {
      const linked = parsePrUrl(url);
      return linked !== null && linked.number === ref.number && `${linked.owner}/${linked.repo}`.toLowerCase() === `${ref.owner}/${ref.repo}`.toLowerCase();
    };
    const link = deps.links.links(ticket.id).find((l) => same(l.url));
    if (!link) return c.json({ error: `${ref.owner}/${ref.repo}#${ref.number} is not linked to ${ticketLabel(ticket)}` }, 404);
    deps.links.unlink(ticket.id, link.url);
    if (ticket.state === "active") deps.tick.kick("pr-link");
    return c.json(prView(link));
  });

  // `laisso route` (LASSO-190): the Session or check run (LASSO-192) the x-laisso-session header names picks the Route its Stage leaves by,
  // over any it picked before; { route: null } drops the pick. The name is checked against the Stage's Routes now,
  // so the caller can fix it at once; the pick is taken, or not, when the run ends.
  app.post("/api/route", async (c) => {
    const session = c.req.header("x-laisso-session");
    if (!session) return c.json({ error: "laisso route runs inside a Session, where $LAISSO_SESSION names it" }, 400);
    const body = ((await c.req.json().catch(() => null)) ?? {}) as { route?: unknown; note?: unknown };
    if (body.route !== null && (typeof body.route !== "string" || !body.route)) return c.json({ error: "route must name a Route, or be null to drop the pick" }, 400);
    if (body.note !== undefined && body.note !== null && typeof body.note !== "string") return c.json({ error: "note must be text" }, 400);
    const picked = deps.progress.pick(session, body.route, typeof body.note === "string" ? body.note : null);
    const to = picked.route ? (picked.stage.routes?.[picked.route]?.to ?? null) : null;
    return c.json({ ticket: picked.ticket, stage: picked.stage.name, route: picked.route, to, note: picked.note } satisfies RoutePickView);
  });

  // A Session of a Ticket, or the 404 that says which is unknown.
  const sessionOf = (ticketKey: string, sessionId: string) => {
    const ticket = deps.tickets.find(ticketKey);
    if (!ticket) return { error: `no Ticket matches ${ticketKey}` };
    const session = deps.sessions.get(sessionId);
    if (!session || session.ticket !== ticket.id) return { error: `no Session ${sessionId} on ${ticketKey}` };
    return { session };
  };

  app.get("/api/tickets/:id/sessions/:sid/stdout", (c) => {
    const found = sessionOf(c.req.param("id"), c.req.param("sid"));
    if ("error" in found) return c.json({ error: found.error }, 404);
    const offset = Number(c.req.query("offset") ?? 0) || 0;
    return c.json(deps.runs.readStdout(found.session, offset));
  });

  app.post("/api/tickets/:id/sessions/:sid/stop", async (c) => {
    const found = sessionOf(c.req.param("id"), c.req.param("sid"));
    if ("error" in found) return c.json({ error: found.error }, 404);
    return c.json(sessionView(await deps.runs.stop(found.session)));
  });

  // Pipeline files, edited in place (spec: Laisso home and configuration). Nothing is written that does not parse.
  const pipelines = new PipelineFiles(deps.home.pipelinesDir, () => currentConfig(deps.home, deps.config));
  app.get("/api/pipelines", (c) => c.json(pipelines.list().map(pipelineListing)));
  app.get("/api/pipelines/:name", (c) => {
    const source = pipelines.read(c.req.param("name"));
    return source ? c.json(pipelineFileView(source, pipelines.reusedBy(source.name))) : c.json({ error: `no Pipeline named ${c.req.param("name")}` }, 404);
  });
  // Versions (ADR 0009): read-only, and readable after the file is gone.
  app.get("/api/pipelines/:name/versions", (c) => c.json(deps.versions.live(c.req.param("name")).map((v): LiveVersionView => ({ version: v.version, createdAt: v.created_at, live: v.live }))));
  app.get("/api/pipelines/:name/versions/:version", (c) => {
    const name = c.req.param("name");
    const version = Number(c.req.param("version"));
    const row = Number.isInteger(version) ? deps.versions.row(name, version) : null;
    const pipeline = row ? deps.versions.get(name, version) : null;
    return row && pipeline ? c.json(pipelineVersionView(row, pipeline, pipelines.read(name) === null)) : c.json({ error: `no Version ${c.req.param("version")} of Pipeline ${name}` }, 404);
  });
  // Each write is announced by name, so an open Pipelines page reads its list again.
  const pipelineChanged = (pipeline: string) => deps.changes.emit({ kind: "pipeline", pipeline });
  app.put("/api/pipelines/:name", async (c) => {
    const body = ((await c.req.json().catch(() => null)) ?? {}) as { text?: unknown; create?: unknown };
    const written = pipelines.write(c.req.param("name"), body.text, { create: body.create === true, confirm: confirmed(c.req.query("confirm")) });
    pipelineChanged(written.name);
    return c.json(pipelineFileView(written));
  });
  app.patch("/api/pipelines/:name", async (c) => {
    const patch = await c.req.json().catch(() => null);
    const written = pipelines.patch(c.req.param("name"), patch, { confirm: confirmed(c.req.query("confirm")) });
    pipelineChanged(written.name);
    return c.json(pipelineFileView(written));
  });
  app.delete("/api/pipelines/:name", (c) => {
    if (!pipelines.remove(c.req.param("name"), { confirm: confirmed(c.req.query("confirm")) })) return c.json({ error: `no Pipeline named ${c.req.param("name")}` }, 404);
    pipelineChanged(c.req.param("name"));
    return c.json({ ok: true });
  });

  // config.yaml, as the file has it: the running port and tick may differ until a restart.
  const configText = () => {
    try {
      return readFileSync(deps.home.configFile, "utf8");
    } catch {
      return "";
    }
  };
  const configFile = (text: string, restart: string[] = []): ConfigFile => ({ file: deps.home.configFile, text, config: parseConfig(text, deps.home.configFile), restart });
  app.get("/api/config", (c) => c.json(configFile(configText())));
  // The Actions a Pipeline's action Stages may run (ADR 0010), as config.yaml has them now; edited in the file.
  app.get("/api/actions", (c) => c.json(actionListings(currentConfig(deps.home, deps.config))));
  app.patch("/api/config", async (c) => {
    const patch = await c.req.json().catch(() => null);
    // Read, patch and write without yielding in between, so two edits cannot both start from the same text.
    const before = configText();
    const was = parseConfig(before, deps.home.configFile);
    const { text, config } = patchConfigText(before, deps.home.configFile, patch);
    replaceFile(deps.home.configFile, text);
    applyLive(deps.config, config);
    deps.changes.emit({ kind: "config" });
    return c.json(configFile(text, RESTART_KEYS.filter((key) => was[key] !== config[key])));
  });

  // Agent Profiles (ADR 0011), one global profile at a time, written into config.yaml in place and
  // checked as config load checks it. Like any config edit they apply at once: the next Session reads them.
  const writeConfig = (text: string, config: Config): ConfigFile => {
    replaceFile(deps.home.configFile, text);
    applyLive(deps.config, config);
    deps.changes.emit({ kind: "config" });
    return configFile(text);
  };
  app.put("/api/profiles/:name", async (c) => {
    const body = ((await c.req.json().catch(() => null)) ?? {}) as { profile?: unknown; create?: unknown };
    const create = body.create === true;
    const { text, config } = writeProfileText(configText(), deps.home.configFile, c.req.param("name"), body.profile, { create });
    return c.json(writeConfig(text, config), create ? 201 : 200);
  });
  // PR Lists, edited on the Config page as their YAML block; like any config edit they apply at once.
  app.get("/api/config/pr-lists", (c) => c.json({ text: prListsBlock(configText()) } satisfies PrListsYaml));
  app.put("/api/config/pr-lists", async (c) => {
    const body = ((await c.req.json().catch(() => null)) ?? {}) as { text?: unknown };
    if (typeof body.text !== "string") return c.json({ error: "text must be the pr_lists: block as YAML" }, 400);
    const { text, config } = prListsText(configText(), deps.home.configFile, body.text);
    writeConfig(text, config);
    return c.json({ text: prListsBlock(text) } satisfies PrListsYaml);
  });
  // The Pull Requests page: every PR List in config order, fetching any not fetched yet.
  app.get("/api/pr-lists", async (c) => c.json(await deps.prLists.read()));
  // The nav's dot, on every page: read from the cache alone, so it never counts as the page being open.
  app.get("/api/pr-lists/status", (c) => c.json(deps.prLists.status()));
  // What still names a profile is listed first and the delete waits for ?confirm=1, as those Stages would be Flagged at their next Session.
  app.delete("/api/profiles/:name", (c) => {
    const name = c.req.param("name");
    const before = configText();
    const current = parseConfig(before, deps.home.configFile);
    if (!current.profiles[name]) return c.json({ error: `no profile named ${name} in config.yaml` }, 404);
    const { text, config } = deleteProfileText(before, deps.home.configFile, name);
    const namers = [...profileNamers(current, name), ...pipelineNamers(name)];
    if (namers.length && c.req.query("confirm") !== "1") {
      return c.json({ error: `${name} is named by ${namers.join(", ")}; their next Sessions are Flagged once it is gone`, usedBy: namers, confirm: true }, 409);
    }
    return c.json(writeConfig(text, config));
  });
  // A repo's own profiles (LASSO-74): one replaces the global of its name whole for that repo's Tickets, so
  // creating one from a copy of the global and deleting it again are how the drawer overrides and restores.
  const knownRepo = (repo: string) => (parseConfig(configText(), deps.home.configFile).repos[repo] ? null : { error: `no repo named ${repo} in config.yaml` });
  app.put("/api/repos/:repo/profiles/:name", async (c) => {
    const repo = c.req.param("repo");
    const missing = knownRepo(repo);
    if (missing) return c.json(missing, 404);
    const body = ((await c.req.json().catch(() => null)) ?? {}) as { profile?: unknown; create?: unknown };
    const create = body.create === true;
    const { text, config } = writeProfileText(configText(), deps.home.configFile, c.req.param("name"), body.profile, { create, repo });
    return c.json(writeConfig(text, config), create ? 201 : 200);
  });
  // Removing an override returns the repo to the global profile at once. A repo-only profile has no global to
  // fall back on, so a Pipeline still naming it is listed first and the delete waits for ?confirm=1.
  app.delete("/api/repos/:repo/profiles/:name", (c) => {
    const [repo, name] = [c.req.param("repo"), c.req.param("name")];
    const before = configText();
    const current = parseConfig(before, deps.home.configFile);
    if (!current.repos[repo]) return c.json({ error: `no repo named ${repo} in config.yaml` }, 404);
    if (!current.repos[repo].profiles[name]) return c.json({ error: `no profile named ${name} in repo ${repo}` }, 404);
    const { text, config } = deleteProfileText(before, deps.home.configFile, name, { repo });
    const namers = current.profiles[name] ? [] : pipelineNamers(name);
    if (namers.length && c.req.query("confirm") !== "1") {
      return c.json({ error: `${name} is named by ${namers.join(", ")}; their next Sessions in repo ${repo} are Flagged once it is gone`, usedBy: namers, confirm: true }, 409);
    }
    return c.json(writeConfig(text, config));
  });
  // A repo's default_profile: a profile its Tickets can reach, or null to fall back on config's.
  app.patch("/api/repos/:repo", async (c) => {
    const repo = c.req.param("repo");
    const missing = knownRepo(repo);
    if (missing) return c.json(missing, 404);
    const patch = await c.req.json().catch(() => null);
    if (!isPlainObject(patch) || Object.keys(patch).join() !== "default_profile") return c.json({ error: "only a repo's default_profile is set here; the rest of a repo is edited in config.yaml by hand" }, 400);
    const { text, config } = repoDefaultText(configText(), deps.home.configFile, repo, patch.default_profile);
    return c.json(writeConfig(text, config));
  });
  /** Each Pipeline and Stage that names a profile in its file. */
  const pipelineNamers = (name: string): string[] =>
    pipelines.list().flatMap(({ pipeline }) => {
      if (!pipeline) return [];
      const named = pipeline.profile === name ? [`Pipeline ${pipeline.name}`] : [];
      for (const s of pipeline.stages) if (s.kind === "runner" && s.profile === name) named.push(`${pipeline.name}/${s.name}`);
      return named;
    });

  // The built dashboard (ADR 0012): its page and the files Vite bundled beside it.
  app.get("*", (c, next) => {
    const file = deps.dashboard.file(c.req.path);
    return file ? c.body(new Uint8Array(file.body), 200, { "content-type": file.type }) : next();
  });

  app.notFound((c) => (c.req.path.startsWith("/api/") ? c.json({ error: "not found" }, 404) : c.text("not found", 404)));

  return app;
}

/** The PRs an intake request gives to link as Referenced: strings only, a missing or malformed field meaning none. */
function prList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string" && v.trim() !== "") : [];
}

/** A Target Branch from a request body: text, or null when none was named. */
function targetOf(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/**
 * Tell attention.began and attention.stopped Events as Tickets begin and stop needing a human (LASSO-274). Attention
 * is worked out from the Ticket as the Ledger shows it, so it is worked out again whenever a Ticket changes, a burst
 * of writes gathered as /api/events gathers them. What needs Attention at startup is remembered, never told.
 */
function watchAttention(deps: AppDeps, viewContext: () => ViewContext): void {
  const baseUrl = `http://localhost:${deps.config.port}`;
  const watcher = new AttentionWatcher((id, change, attention) => {
    const ticket = deps.tickets.get(id);
    if (ticket) deps.events.announce(buildEvent(ticket, { kind: change, attention }, { baseUrl }));
  });
  const attentionNow = (ticket: TicketRow, ctx: ViewContext) => {
    if (ticket.state !== "active") return null;
    try {
      return attentionOf(ticket.stage, ticketView(ticket, ctx).display);
    } catch {
      // A Ticket whose Pipeline cannot be read shows nothing to work from; it keeps the Attention it had.
      return undefined;
    }
  };
  const ctx = viewContext();
  for (const ticket of deps.tickets.list()) {
    const attention = attentionNow(ticket, ctx);
    if (attention !== undefined) watcher.seed(ticket.id, attention);
  }
  const gathered = new Set<string>();
  let timer: NodeJS.Timeout | null = null;
  const look = () => {
    timer = null;
    const ids = [...gathered];
    gathered.clear();
    const ctx = viewContext();
    for (const id of ids) {
      const ticket = deps.tickets.get(id);
      const attention = ticket ? attentionNow(ticket, ctx) : null;
      if (attention !== undefined) watcher.observe(id, attention);
    }
  };
  deps.changes.subscribe(
    (change) => {
      if (change.kind !== "ticket") return;
      gathered.add(change.ticket);
      timer ??= setTimeout(look, EVENT_GATHER_MS);
    },
    () => {
      if (timer) clearTimeout(timer);
    },
  );
}
