# Laisso

Laisso drives a Ticket through a sequence of Stages, some run by agents and some
by a human, and gives that human an at-a-glance view plus levers to trigger the
next step or intervene.

## Language

**Ticket**:
A single unit of work Laisso drives from idea to merged. Once a tracker issue
exists for it, the Ticket is linked to that issue; a Ticket that began as a
prompt has none until Grill publishes a spec.
_Avoid_: issue, work item, task, card

**Name**:
What a human calls a Ticket, optional and changeable at any time. Where set,
it stands in for the Ticket's reference or short id wherever a person reads
it; the reference stays the Ticket's identity and is never renamed.
_Avoid_: title (the issue's or prompt's own title), label (tracker labels)

**Intake**:
The act of turning a tracker reference or a prompt into a Ticket bound to a
repo, a Pipeline, and a branch in its own worktree.
_Avoid_: import, add, create ticket, onboard

**Target Branch**:
The branch a Ticket's work starts from and its Owned PRs ask to merge
into: the repo's default branch unless a human names another, such as an
epic branch or another Ticket's branch. It may change only until the
Ticket's first Stage starts. Pointing one Ticket at another's
branch stacks their work; Laisso does nothing further to keep a stack in
step.
_Avoid_: base, base branch, destination branch, parent branch

**Stage**:
One named step in a Ticket's journey, defined by its Pipeline: either a
prompt run by a Runner, with or without a human present, an Action Laisso
runs itself, such as moving the tracker issue to a status, or a wait on a
check Action until it is met. The default
Pipeline's Stages are Grill, Plan, Implement, Document, Review, but a
Pipeline may name any ordered list of Stages.
_Avoid_: step, state, node

**Phase**:
A named, unbroken run of a Pipeline's Stages, used only to show a long
Pipeline in fewer pieces. In a Pipeline with Phases, every Stage belongs
to exactly one. It changes how Stages are displayed and nothing about how
a Ticket moves through them.
_Avoid_: group, section, stage group, milestone

**Action**:
A named shell command, defined in Laisso's config globally or per repo, that
an action Stage runs by name with the params the Stage supplies. It succeeds
or fails by its exit code.
_Avoid_: hook, script, built-in, task

**Route**:
A Pipeline's declared way for a Ticket to leave a Stage for some Stage
other than the next one, backward or forward, chosen by an Action's result,
by the Stage's agent where the Stage allows it, or by a human. A Route may
add to or replace the target Stage's prompt, and the Ticket walks forward
normally from the target.
_Avoid_: jump, redirect, branch, goto, loop

**Visit**:
A Ticket's stay at one Stage, from arriving until it leaves. Retries and
Rounds happen within one Visit; each arrival, by walking forward or by a
Route, starts a new one. What a Route adds to a prompt lasts for the Visit
it starts.
_Avoid_: pass, attempt, run, iteration

**Budget**:
The limits on how much effort a Ticket may consume before it is Flagged:
Rounds and attempts per Visit, times each Route may be taken, wall time
per Session, and agent spend per Ticket. A Route a human chooses never
counts. Set globally, per Pipeline, or per Ticket, with the
most specific value winning.
_Avoid_: guardrail, boundary, limit, quota

**Flagged**:
A Ticket that has exhausted its Budget or otherwise needs a human before any
agent may continue, or a Gated Ticket whose Prerequisite can no longer be met
as written. It carries the reason, starts no new Session, and clears
only when a human retries, resumes, extends, takes over, marks done, skips,
or abandons, or, for a Prerequisite's Flag, removes that Prerequisite.
_Avoid_: blocked, stuck, escalated

**Attention**:
The condition of a Ticket that is waiting on a human: Flagged, running a
human-in-the-loop Stage, or holding after a Stage, or before a Route, that
does not auto-advance. A Route firing is not Attention by itself. The
dashboard lists these first and Laisso notifies once as each begins.
_Avoid_: pending, waiting, needs review, action required

**Queued**:
A Ticket whose next Stage could run now but for the concurrency cap: every
slot is held by a running headless Session. Queued Tickets start oldest
first as slots free. Only running headless Sessions hold a slot, so a
Flagged Ticket or a human Stage never keeps the line from moving.
_Avoid_: pending, waiting, blocked, backlogged

**Prerequisite**:
Another Ticket that must reach a named point before this Ticket may start
one of its Stages: a Stage of the other Ticket's Pipeline, done, or with
every Owned PR merged. It gates the first Stage unless it names a later one
(`--after LASSO-12@gates:implement`), so earlier Stages can run against work
still under way; it gates every Stage after that one too, so a Route or a
send that jumps over it is still Gated. Once met, a Prerequisite stays met,
even if either Ticket later Routes backward. A Stage threshold (`--after
LASSO-12@stage:review`) is met once the other Ticket is at that Stage or
past it in its pinned Pipeline Version, or done; an upgrade that removes
that Stage before it is met Flags the Tickets Gated on it. A Prerequisite
that is Abandoned Flags them too, and clearing that Flag waives it. A Ticket
that has not reached the gated Stage is Flagged only when it does. A human
can add, replace or remove a Prerequisite after Intake, with the same checks,
but never one that gates a Stage the Ticket has already started or passed.
_Avoid_: dependency, blocker, predecessor, link

**Gated**:
The displayed state of a Ticket that has arrived at a Stage a Prerequisite
not yet met gates. Before that Stage it runs as any Ticket does, and one
holding for Start shows Holding until Start. It holds no slot and needs no
human; Laisso rechecks each Tick and starts the Stage once every
Prerequisite on it is met. A Gated Ticket can also be Flagged, when a
Prerequisite is Abandoned or an upgrade of the other Ticket removes the Stage
it names; the Tick passes it over until a human clears the Flag. Clearing it
waives an Abandoned Prerequisite; the Ticket stays Gated on any other not
yet met.
_Avoid_: blocked, waiting, pending, held

**Ledger**:
The dashboard's list of active Tickets, ordered so that whatever needs
Attention comes first. A filter hides Tickets by their displayed state;
by default it hides Done and Abandoned, and the Ledger says what it is not
showing.

**Abandoned**:
A Ticket a human has dropped before its Pipeline finished. It leaves Laisso's
attention without counting as done and cannot be reopened; the same issue
can be intaken again as a new Ticket.
_Avoid_: cancelled, closed, dropped, deleted, paused

**Pipeline**:
The ordered list of Stages a Ticket follows, with each Stage's prompt. A
prompt may be no more than a skill call. A Ticket follows exactly one
Version of one Pipeline. A Pipeline may take some of its Stages from
others (see Reused Stage); one kept as parts (`intake: false`) only lends
Stages and takes no Tickets.
_Avoid_: workflow, playbook, template, orchestration

**Reused Stage**:
A Stage a Pipeline copies from another Pipeline, one at a time with `use`
or as a run with `include`, with its own changes laid on top. The copy is
made when the Pipeline loads and is the reusing Pipeline's own from then
on; it remembers its source Pipeline and Stage name only to show them.
_Avoid_: shared Stage, linked Stage, sub-Pipeline, template, import

**Version**:
A frozen copy of a Pipeline, numbered v1, v2, and so on, taken the first
time Intake binds a Ticket to content that differs from the last Version.
A Ticket keeps its Version until a human upgrades it, so editing or
deleting a Pipeline never changes a Ticket already under way. Only the
current Pipeline is offered at Intake.
_Avoid_: revision, snapshot, release, disabled

**Artifact**:
What a Stage must have produced for Laisso to count it done: either one
Laisso knows, such as a spec on the tracker, commits on the branch, an open
PR, or a merged PR, or a check Action, met when it exits 0. Checked after a
Runner succeeds, and with warn-and-override when a human marks a Stage
done. A repeating Stage ends when its Artifact is met.
_Avoid_: output, deliverable, result, check

**Runner**:
The CLI agent that executes one Stage for one Ticket: Claude Code, Codex, or
Pi. A Stage reaches its Runner through an Agent Profile.
_Avoid_: LLM, model, agent, executor, harness

**Agent Profile**:
A named choice of Runner, model, effort, and permission, with extra
arguments, that a Stage runs under. It may set different values for
headless and human-in-the-loop Sessions. Defined in Laisso's config
globally or per repo; a Stage names one, or inherits its Pipeline's or the
config's default, and a human may override it for one Stage of a Ticket.
_Avoid_: preset, rig, agent, model config

**Session**:
One Runner process working one Stage of one Ticket, identified by the
Runner's own session id. Its name is a label for humans, never an identity.
_Avoid_: run, job, terminal, conversation

**Chat**:
A fresh terminal on the default Agent Profile that a human opens on an
active Ticket at any time, to ask about it or tend its worktree. It is not a
Session: Laisso keeps no record of it, and it never moves, Flags or spends
the Ticket's Budget.
_Avoid_: side session, drop-in, aside, console

**Outcome**:
What a Session reports when it ends: succeeded, failed, exhausted (the
Runner stopped at one of its own limits), or interrupted (the process was
killed or crashed), with the Runner's final message. Laisso, not the Runner,
decides from an Outcome whether the Ticket is Flagged.
_Avoid_: result, exit code, status, verdict

**Latest Message**:
The most recent text the main agent of a Session wrote, ignoring its
thinking, its tool calls, and any subagent's words; for an Action, its last
non-empty line of output. It changes while the Session runs and is kept
after it ends, beside the Outcome's final message, which may differ.
_Avoid_: last output, status line, stdout

**Event**:
Something that happened to a Ticket, which Laisso announces to whoever is
listening: the Ticket arrived at a Stage, began or stopped needing
Attention, ended a Session, or was intaken, done, or Abandoned, or a PR
linked to it was linked, pushed, reviewed, commented on, or had its checks
or state change (a PR Event, from the PR snapshot). An Event
is told once to those listening at that moment and never kept. Listening
changes nothing about a Ticket; a step that should hold or steer a Ticket
belongs in its Pipeline as an Action.
_Avoid_: hook, webhook, notification, signal, message

**Owned PR**:
A pull request that carries a Ticket's own work. Laisso polls it for
Feedback, runs Rounds on it, and waits for it to merge. A Ticket may have
several; a PR is Owned by at most one active Ticket.
_Avoid_: the Ticket's PR, working PR, main PR

**Referenced PR**:
A pull request a Ticket points at for context, such as a teammate's PR
under review. Laisso never comments on it, closes it, or waits on it.
_Avoid_: linked PR, watched PR, related PR

**Feedback**:
Anything on a Ticket's Owned PR that asks for a change: a failed check, an
inline review thread, a top-level comment, or a changes-requested verdict.
Comments the Runner itself posted are not Feedback. Comments on the Ticket
in the tracker are not Feedback either.
_Avoid_: review, comment, issue, finding

**Round**:
One Session of a repeating Stage that addresses the Feedback outstanding
when it started, plus, on arrival by a Route, what the Route carried.
Feedback arriving mid-Round waits for the next Round. A retried Round
re-runs with the same Feedback and keeps its number; numbers run on
across Visits.
_Avoid_: iteration, pass, loop, cycle, revision

**Marker**:
The hidden line a Runner ends each PR comment with, naming the Ticket,
Stage, and Round. It is how Laisso tells the Runner's replies from Feedback.
_Avoid_: signature, tag, stamp

**Quiet**:
The displayed state of a Ticket on a repeating Stage with nothing to
address: no Owned PR yet, or no open Owned PR with Feedback outstanding.
Laisso keeps polling the Owned PRs; a human merges them.
_Avoid_: idle, waiting, blocked

**Watching**:
The displayed state of a Ticket at a wait Stage whose check is not yet
met. Laisso runs the check each Tick; no human is needed and no slot is
held. Met, the Ticket advances or takes the Route the check chose.
_Avoid_: waiting, pending, polling, idle

**Tick**:
One pass of Laisso's single clock, in which it polls PRs, retries pending
tracker updates, and starts Queued Sessions. A Tick runs on an interval, on
Check now, and when a Session ends; one already under way is joined, never
doubled. Each Ticket's share runs on its own: a Ticket whose gh, git or
Action outlasts the Tick's patience (5 seconds) finishes in the background,
is skipped by later Ticks until it ends, and then kicks a Tick if it changed
anything.
_Avoid_: poll, refresh, sync, heartbeat

**PR List**:
A named list of pull requests found by one GitHub search, shown on the
Pull Requests page. It shows PRs whether or not Laisso made them; a PR
links to the Ticket that owns it and to any Tickets that reference it. A PR
List only shows; it never acts.
_Avoid_: column, widget, lane, section, saved search

**Settings**:
The files in Laisso's home that a human edits: the config and the
Pipeline files. They hold what Laisso should do, never what it has done.
_Avoid_: config (one of the files), preferences, setup

**Backup**:
An archive a human asks for that holds chosen parts of Laisso's home:
Settings, the Store, and Tickets' Session records. Its layout mirrors the
home, so unpacking it over a stopped home restores it. A Ticket's worktree
is never part of a Backup; its work lives on the Ticket's branch.
_Avoid_: export, archive, dump, snapshot

**Store Snapshot**:
The copy of the Store that Laisso makes for itself before migrating it to
a newer schema, kept only for the most recent few migrations. Not a Backup:
no human asks for it, and Laisso deletes old ones.
_Avoid_: backup, migration backup

**Settings Repo**:
A git repository outside Laisso's home that Laisso keeps a copy of the
Settings in and commits to as they change, so a human has their history
and can share them. Laisso never reads from it; Versions are unaffected.
_Avoid_: config repo, dotfiles, home repo, Version history
