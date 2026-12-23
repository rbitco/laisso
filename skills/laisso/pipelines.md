# Pipelines

A Pipeline is one YAML file in `<Laisso home>/pipelines/`. Its name is the
file name without `.yaml` (or `.yml`): lowercase letters, digits and
hyphens, starting with a letter or digit. Laisso writes `default.yaml` and
`pr-review.yaml` on first start and never touches them again; edit them or
add others freely.

Editing a Pipeline never changes a Ticket already under way: Intake pins a
frozen Version (v1, v2, ...) of the Pipeline, and the Ticket runs that
Version to the end. Deleting or renaming a Pipeline does not stop its
Tickets either. Only new Intakes see an edit. Actions and Agent Profiles are
not frozen: a Stage of an old Version still runs the Action and profile
config.yaml has now.

A human moves a Ticket onto the Pipeline as it stands with Upgrade, beside
the Version on the Ticket page once the file has changed (or
`POST /api/tickets/<id>/upgrade`). It waits for a running headless Session
to end and is never refused over Routes. On a Stage the new Version still
has by name, the same Visit goes on: attempts, Rounds, Route text and note
carry, and [Route Budget](#route-budget) counts carry by Stage and Route
name, so a renamed Route starts at 0. A pending or held Route pick whose
Route still exists follows it to its new `to:`; one whose Route or target
is gone is dropped once the human confirms the warning, and the upgrade
records it. When the Stage is gone the human picks where the Ticket lands,
on a new Visit with no Route text. Route records touching a Stage the new
Version lacks draw no arc; they show under the upgrade's marker on the
track as from an earlier Version.

## Top level

| Field | Rule |
| --- | --- |
| `stages` | required, a non-empty list of Stages, run in order |
| `profile` | optional: the Agent Profile every Runner Stage inherits |
| `budget` | optional: only `spend` (USD per Ticket, number 0 or more). `rounds`, `attempts` and `wallTime` belong on a Stage. |
| `intake` | optional: `false` keeps the Pipeline as parts, as [Pipelines kept as parts](#pipelines-kept-as-parts-intake-false) says |
| `phases` | optional: groups the Stages for display, as [Phases](#phases) says |

Any other top-level field is an error. `runner:` is the old form: write
`profile:` and define the profile in config.yaml.

## Stages

A Stage is a **wait Stage** when it has `wait`, a **Runner Stage** when it
has `prompt` or `skills`, an **action Stage** when it has `action`. Runner
and action fields together, or none of them, is an error. Stage names are
lowercase letters, digits and hyphens, unique in the Pipeline.

### Runner Stage

| Field | Default | Rule |
| --- | --- | --- |
| `name` | | required |
| `prompt` | | text the Runner gets after the Ticket preamble |
| `skills` | `[]` | list of skill names, invoked in the Runner's own form (Claude `/name`, Codex `$name` linked to `<skills_dir>/<name>/SKILL.md`, Pi `/skill:name`), ahead of everything else in the prompt. The skill must be installed where that Runner finds it. |
| `profile` | inherit | the Agent Profile this Stage runs under; see [profiles.md](profiles.md#which-profile-a-stage-runs-under) |
| `human` | `false` | `true` opens the Runner in a terminal for the human, who marks the Stage done from the dashboard |
| `advance` | `true` | `false` holds the Ticket after this Stage until a human presses Start on the next one, or on the Route it picked; see [Holding before a Route](#holding-before-a-route) |
| `artifact` | none | what must exist for the Stage to count as done; see [Artifacts](#artifacts) |
| `repeat` | none | only `feedback`: the Review loop. Needs an `artifact` as its end condition: `pr-merged`, or a [check Action](#check-actions). |
| `budget` | inherit | `rounds`, `attempts` (whole numbers, 0 or more), `wallTime` (duration). `spend` belongs on the Pipeline. |
| `routes` | none | ways out to other Stages; see [Routes](#routes) |
| `agentRoutes` | `false` | `true` lets the Stage's agent choose one of its `routes` with `laisso route`; needs `routes`. See [Routes](#routes). |

Any other field is an error; `runner` and `runnerOptions` are the old forms
and name the fix.

Every Runner Session's prompt starts with a preamble Laisso writes: the
Ticket id and reference, repo, branch, Stage, the issue title, and its body
(or the prompt, for a prompt Ticket), then the Ticket's linked PRs, the
Target Branch its PRs go into, and a line telling the Runner to
`laisso pr link` any PR it opens off the Ticket's branch (see
[prs.md](prs.md)). The Session also gets `LAISSO_TICKET`,
`LAISSO_REFERENCE`, `LAISSO_REPO`, `LAISSO_BRANCH`, `LAISSO_BASE` (the
Target Branch: the repo's default branch unless one was named at Intake),
`LAISSO_STAGE`, `LAISSO_SESSION`, and in a Round `LAISSO_ROUND` and
`LAISSO_MARKER`. So a prompt need not restate the Ticket; a prompt that
opens a PR should open it against `$LAISSO_BASE`.

A headless Stage is done when its Session's Outcome is succeeded and its
artifact is present; otherwise the Ticket is Flagged (an interrupted or
exhausted Session is retried first while attempts remain). A human Stage is
done when the human marks it done; a missing artifact then warns and can be
overridden.

Take over in terminal stops a headless Stage's running Session (or clears
its Flag) and re-enters that Runner session in a terminal; from then the
Stage is worked as a human Stage. Codex can be taken over only once it has
reported its thread id. Hand back gives a taken-over Stage back to Laisso:
a Review Stage returns to Rounds (Feedback that arrived meanwhile opens the
next one), and any other Stage runs headless again on the same Runner
session. A Review Stage taken over and never handed back runs no Rounds.

For an approval step, let one Stage draft and stop for Start, then a second
act on the draft:

```yaml laisso-pipeline
stages:
  - name: plan
    prompt: Draft a plan in PLAN.md. Do not change any code.
    advance: false
    artifact: file PLAN.md
  - name: implement
    prompt: Carry out PLAN.md.
```

While the Ticket holds after `plan`, **Open plan in terminal** re-enters the
draft's session to read or revise it (Laisso keeps no Session row for that
window), and **Start implement** is the approval.

**Skip** passes over a Stage without running it: the current Stage while it
has not started (no Session of it yet), a held Ticket's next Stage, a human
or taken-over Stage, or a Flagged one. The Ticket advances as if the Stage
had finished, so a held Ticket after `plan` with Skip pressed goes on to the
Stage after `implement`. The Stage shows as skipped on the Ticket page and
in `laisso status`. A Stage with a Session running or already run cannot be
skipped this way; Flag it or let it finish.

### Repeating Stage (`repeat: feedback`)

Each Tick Laisso polls every Owned PR of the Ticket with `gh`; Referenced
PRs are never polled. New Feedback (failed checks, review threads,
comments, a changes-requested verdict) on any open Owned PR starts a
Round: one Session whose prompt lists what to address, grouped by PR, and the marker
(`<!-- laisso:<ticket>:<stage>:round-<n> -->`) the Runner must end each PR
comment with. Comments by the logins under `review.ignore_authors`, or by
the `gh` user with `review.ignore_self`, are not Feedback (see
[config.md](config.md#review)). A thread counts as addressed once it has a marked reply and
is resolved. A top-level comment counts as addressed by a marked reply or by a 👍
reaction from the `gh` user, so a bot's notice can be acknowledged without a
comment; a 👍 you add yourself under that login counts too. The Stage finishes when every Owned PR has merged, or, when its artifact is
a [check Action](#check-actions), once that check is met; `budget.rounds` caps the
Rounds. The prompt should tell the Runner to reply with the marker, push,
and resolve what it fixed, as the default Pipeline's `review` Stage does.
Arriving by a Route or a send starts a Round at once; see
[Routes and repeating Stages](#routes-and-repeating-stages).

### Action Stage

| Field | Rule |
| --- | --- |
| `action` | required: an Action name from config.yaml |
| `with` | mapping of param to a single value; must supply exactly the Action's `params` |
| `name` | optional; defaults to the Action's last dotted part plus the param values, hyphenated: `tracker.transition` with `status: In Progress` is `transition-in-progress` |
| `routes` | optional; ways out to other Stages, which the Action picks with `laisso route`; see [Routes](#routes) |

Nothing else is allowed (`status:` is the old form of `with: { status: ... }`).
An action Stage always advances on success. Parsing alone cannot see
config.yaml: Intake and saving from the dashboard also check that the
Action exists for the repo and the params match, and that every profile
named exists.

```yaml laisso-pipeline
stages:
  - name: implement
    skills: [implement]
    artifact: commits-on-branch
    prompt: |
      Implement the issue. Commit to the current branch; do not push.

  - action: tracker.transition
    with: { status: In Review }
```

### Wait Stage

A wait Stage runs no Session. It **Watches** a [check Action](#check-actions)
until it is met: on every Tick, and on Check now, from the moment the
Ticket arrives.

| Field | Rule |
| --- | --- |
| `name` | required |
| `wait` | required: a check Action, as `action <name>` or `{ action: <name>, with: { ... } }` |
| `routes` | optional; the check may pick one with `laisso route` |
| `budget` | optional; only `wallTime`: Flag `budget.wall_time` when not met within it, not counting time spent Gated. No limit by default |
| `advance` | `true` (default); `false` holds once met, as for a Runner Stage, including before a Route the check picked (Start takes it, Skip declines it) |

Nothing else is allowed. Each run of the check:

- **met** (exit 0): the Ticket takes the Route the check picked, or walks
  on; a Route still counts against its [Route Budget](#route-budget).
- **not met** (exit 1): the Ticket keeps Watching; the next Tick checks again.
- **broken** (any other exit, a timeout, or no Action): Flags `artifact.error`.

The latest result stays on the Visit. The check does not run while the
Ticket is Flagged or holding, or while another check of it is running, and
it needs no PR. A Watching Ticket holds no concurrency slot, is never
Queued, and raises no notification when met. The dashboard shows it as
**Watching**, with the check's last line and when it last ran. Its levers
are Check now, Skip (walks on as if met, taking no Route) and Abandon; it
has no Mark done. Send to Stage works to and from a wait Stage; a check
still running when the Ticket is sent keeps its result on the Visit it ran
for.

```yaml laisso-pipeline
stages:
  - name: implement
    skills: [implement]
    artifact: commits-on-branch
    prompt: |
      Implement the issue. Commit to the current branch; do not push.

  - name: ci
    wait: { action: ci-green, with: { workflow: test } }
    budget: { wallTime: 2h }
    routes:
      back: { to: implement, append: Fix what CI found. }
```

## Routes

A Route is a declared way out of a Stage to a Stage other than the next:
back to fix something, or ahead past Stages not needed. A Stage lists its
Routes under `routes:`, keyed by Route name (lowercase letters, digits and
hyphens, unique in the Stage).

| Field | Rule |
| --- | --- |
| `to` | required: a Stage of this Pipeline, by name (an action Stage by its derived name unless it sets `name:`). The Stage itself is allowed. |
| `when` | optional text: when to choose this Route |
| `append` | optional text added after the target Stage's prompt |
| `replace` | optional text used in place of the target Stage's prompt; give `append` or `replace`, not both |
| `budget` | optional whole number, 0 or more: how many times an agent, Action or check may take the Route for a Ticket (see [Route Budget](#route-budget)) |
| `advance` | optional `true` or `false`: `false` holds the Ticket before taking this Route until a human presses Start (see [Holding before a Route](#holding-before-a-route)) |

Saving from the dashboard, loading the file, and Intake all refuse a
Pipeline whose Route breaks a rule, naming the Stage and Route.

An action Stage's command picks a Route by running
`laisso route <name> [--note "..."]`, and drops its pick with
`laisso route --clear`; the last call in the run wins. The pick is taken
only when the command exits 0. A non-zero exit Flags the Ticket
(`outcome.failed`) and names the Route not taken. With no pick the Ticket
walks on to the next Stage as before. `laisso route` refuses a name the
Stage does not declare, and works only in an action Stage's Session, a
check run, or a Runner Stage's Session when the Stage says
`agentRoutes: true`.

With `agentRoutes: true` on a Runner Stage (headless or `human: true`), the
agent picks the same way, from a headless or terminal Session. Its preamble
lists each Route as `name -> target`, with its count against its Budget
and its `when:` text, and tells it how to call `laisso route` and that with
no call the Ticket continues to the next Stage. A Route at its limit stays
listed, marked "choosing it Flags the Ticket for a human", and the call
accepts it. The pick is taken only when the Session ends as one that would
advance: a headless Session that succeeded with its Artifact met, or a Round
that succeeded (see [Routes and repeating Stages](#routes-and-repeating-stages)).
On a human or taken-over Stage the terminal agent's pick only pre-selects its
entry in the [Mark done menu](#routes-on-human-stages), with its note; the human
confirms it or chooses otherwise. A failed Session Flags as before and
routes nothing; Skip, Send, and Mark done on a Flag walk or send as
before. A new Session picks afresh: a pick an earlier Session of the Visit
left is dropped, unless the new one re-enters that session (Resume, Take
over). Without the opt-in, the agent's call is refused, while the Stage's
check may still pick.

A [check Action](#check-actions) can pick a Route the same way. Each check
run gets its own `LAISSO_SESSION`, and its pick counts only when that run is
met (exit 0): a not-met or broken run's pick is dropped, and a call that
arrives after its run has ended is refused. A met run without a call walks
forward. Without `--note` the note is the check's last line of output. When
the Stage's agent and its check both pick, one pick or the same Route is
taken; different Routes Flag the Ticket `route.conflict`, naming both.

Taking a Route starts a new Visit at its target. Every Runner Session of
that Visit gets the Route's `append` text after the Stage's prompt, or its
`replace` text in its place (skills and the Ticket preamble stay), then a
line naming the Route and its note: the `--note`, else the command's last
line of output. A later Visit to the Stage gets none of it. Stages a Route
passes over are not run and not marked skipped.

### Route Budget

Each Route counts how often it was taken for the Ticket by an agent, Action
or check; a human's choice never counts. Counts never reset, and are matched
by the source Stage's name and the Route's name. The limit is the Ticket's
own (set by Extend, one value for all its Routes), else the Route's
`budget:`, else config.yaml's `budget.routes` (default 3). A pick of a Route
already at its limit is not taken: the Ticket Flags `budget.routes` at the
source Stage, naming the Route. Extend with a higher `routes` limit takes
the Route; Mark done and Skip walk forward instead; Retry runs the Stage
again.

```yaml laisso-pipeline
stages:
  - name: implement
    prompt: Implement the issue. Commit to the current branch.
  - action: ci
    routes:
      fix:
        to: implement
        when: the tests fail
        append: The tests failed. Fix them before anything else.
  - name: ship
    prompt: Push and open a PR against $LAISSO_BASE.
```

With an Action `ci` whose command is
`pnpm test || { laisso route fix --note "pnpm test failed"; exit 0; }`, a
failing test run sends the Ticket back to `implement` with that note, and a
passing one walks on to `ship`.

```yaml laisso-pipeline
stages:
  - name: review-pr
    skills: [code-review]
    artifact: file review-findings.md
    agentRoutes: true
    routes:
      approved:
        to: done
        when: Every earlier finding is fixed and nothing new needs raising.
  - name: publish
    human: true
    prompt: Read review-findings.md and post the review.
  - name: done
    prompt: Say the review is finished.
```

Here the reviewing agent runs `laisso route approved` when nothing is left
to raise, and the Ticket skips `publish`; otherwise it walks on to it.

### Holding before a Route

A Stage with `advance: false` holds on every way out: walking forward, or a
Route an agent, Action or check picked, or one a human chose from the Mark
done menu. A Route with its own
`advance: false` holds on that way out only. The Ticket holds when either
says so. Holding before a Route, the Ticket stays at the source Stage, which
shows Holding with "Start <target> via <route> when ready", and the gate
notification names the Route the same way. **Start <target> via <route>**
takes it. Stages a forward Route passes over never hold it.

The pick is checked against the [Route Budget](#route-budget) at once: a
spent Route Flags `budget.routes` instead of holding. The Route counts only
when Start takes it. Instead of Start, a human may Send the Ticket
elsewhere, Skip, or Abandon it; none of these counts, and the source Visit
keeps the pick it overrode. **Skip <source>** declines the Route: the source
Stage is marked skipped and the Ticket walks on to the next Stage without
holding again, even when the source says `advance: false`, since Skip was
the human's decision at the gate. A Route taken without a hold posts no notification.

### Routes on human Stages

A human Stage (`human: true`) can declare `routes`, and `agentRoutes`, like
any Runner Stage. Its **Mark done** becomes a menu, on a Stage taken over in
a terminal too:

- **Done, walk forward**: the Stage finishes as before, with the artifact
  warning and **Advance anyway**.
- **Done via <route> -> <target>**, one per declared Route, showing its
  `append` or `replace` text, with an optional note: the Ticket takes the
  Route. The artifact is not checked.
- **Send to Stage...**: pick a Stage and the [Send](#send-to-stage) popover
  opens for it.

A Route chosen here is the human's: it never counts against the Route's
`budget` and is never refused for one, but a hold still applies: a source
Stage or Route with `advance: false` holds before it, and Start takes it.
With `agentRoutes: true`, the terminal agent's last `laisso route` call
pre-selects its entry with its note. Through the API, `POST
/api/tickets/<id>/done` takes `{}` (or `{ "override": true }`) to walk
forward, or `{ "route": "...", "note": "..." }` to take a Route.

When a Route lands on a human Stage, its notification names the Route and
where it came from ("review needs you: Route fix from publish"), and the
terminal opened there starts on the prompt with the Route's text and note.

### Routes and repeating Stages

A [repeating Stage](#repeating-stage-repeat-feedback) with `agentRoutes: true`
lets each Round's agent pick a Route. A Round that succeeds with a pick
leaves at once: Laisso records what it addressed, skips the check that every
item was addressed, and takes the Route without the Stage's artifact being
met. Whatever it left standing stays on the PR, and the first Round of the
Stage's next Visit carries it.

While the Ticket is elsewhere no Round runs, and each Owned PR keeps its
Feedback watermark, so Feedback posted meanwhile is new when the Ticket
returns. Round numbers run on across Visits, so markers never repeat;
`budget.rounds` counts the Rounds of the current Visit only.

Arriving at a repeating Stage by a Route, or by a human's
[send](#send-to-stage), starts a Round on the next Tick even with no new
Feedback. It carries the Route's text and note (or the send's
instructions) and everything still standing on each open Owned PR. Its
check, if the Stage has one, runs after that Round as usual. With no open
Owned PR the Ticket is Flagged `route.no_open_pr` instead. Walking forward
into a repeating Stage waits for new Feedback as before.

### Send to Stage

A human can move a Ticket to any Stage of its Pipeline, the current one
included: on the Ticket page, hover a station on the Stage track and choose
**Send here**, or `POST /api/tickets/<id>/send` with
`{ "stage": "...", "instructions": "...", "route": "..." }` (only `stage` is
required). The Ticket starts a new Visit there and walks on from it. The
instructions reach every Runner Session of that Visit as "A human sent this
Ticket here, with these instructions: ...". Where a Route of the current
Stage goes to that Stage, the popover offers **Use Route <name>**, ticked,
showing its `append` or `replace` text; untick it to send only your words
(through the API, name it in `route`). A send never counts against a
Route's `budget` and is never refused for one. It works on a Flagged,
holding, human or not-yet-started Stage, and is refused only while a
headless or action Session runs.

### Route history on the dashboard

The Ledger's stage text counts the Visits to the current Stage past the
first and marks one a Route began with ↩, such as `review-pr ×3 ↩ · 1/4`.
A send gets the count but no ↩. On the Ticket page each Route that has
fired is an arc over the Stage track, from its source Stage to its target,
labelled with its name and times taken of its `budget` (red once spent).
Your sends are dashed arcs with no Budget. Click an arc for its records:
who chose it, when, the Route's text, the note, and the count after each.
`GET /api/tickets/<id>` returns the same as `visits` (every Visit and how
it began) and `arcs`.

## Artifacts

| Artifact | Present when |
| --- | --- |
| `commits-on-branch` | the branch has commits beyond the Ticket's Target Branch: `origin/<default branch>` unless one was named at Intake, then origin's copy of it, else the local branch |
| `pr-exists` | the Ticket has at least one Owned PR (the branch's PR is linked as Owned when it has none; read with `gh`) |
| `pr-review` | every open Owned PR has a review |
| `pr-merged` | every Owned PR has merged |

The `pr-*` Artifacts never count Referenced PRs. When one is not met, its message names each Owned PR that falls short, such as `nobody has reviewed PR #12, #15` or `PR #12, #15 not merged`.
| `file <path>` | `<path>` exists in the worktree; relative, no `..` |
| `tracker-spec`, `tracker-comment` | accepted, but **this Laisso cannot check them yet**: a headless Stage declaring one is Flagged `artifact.missing` ("cannot be checked yet") every time, and Mark done on a human Stage always warns. Leave them off headless Stages. |

| `action <name>`, or `{ action: <name>, with: {...} }` | the [check Action](#check-actions) `<name>` from config.yaml exits 0 |

Any other artifact is an error. A Stage with a `pr-*` artifact or
`repeat: feedback` needs `gh`.

### Check Actions

A Stage's artifact may name an Action from config.yaml (the repo's own
wins, as for action Stages). Laisso runs it in the Ticket's worktree, with
the Action's `timeout`, wherever it would check an artifact: after a
successful headless Session, and on Mark done. The exit code is the verdict:

| Exit | Verdict | Headless Stage | Mark done on a human Stage |
| --- | --- | --- | --- |
| `0` | met | advances | finishes |
| `1` | not met | Flagged `artifact.missing` | warns; can be overridden |
| any other, a timeout, or it cannot start | broken | Flagged `artifact.error` | warns; can be overridden |

The last line of output is the detail. Params go under `with:` on the
artifact, and must be exactly the Action's `params`, as for an action
Stage; the shorthand `action <name>` is for an Action with none. Laisso keeps
only the latest result per Visit (no Session row), shown on the Ticket page.
A met check may also send the Ticket along a Route with `laisso route`; see
[Routes](#routes).

On a repeating Stage, a check Action is the end condition in place of the
merge. It runs after each Round, and on each poll while the Ticket waits
(so also on `laisso check` and Check now), before any new Round starts:

- met: the Stage finishes, whatever Feedback is still standing;
- not met, PR open: Rounds go on as Feedback arrives;
- not met, PR merged: Flagged `artifact.missing`, as no more Feedback can come;
- broken: Flagged `artifact.error`.

It does not run while the Ticket is Flagged, before the branch has a PR, or
while another check for the Ticket is running. A PR closed unmerged still
Flags `review.pr_closed`.

```yaml laisso-pipeline
stages:
  - name: implement
    prompt: Implement the issue, push, and open a PR against $LAISSO_BASE.
    artifact: pr-exists
  - name: review
    prompt: Address the Feedback. Reply on each thread with the marker, push, and resolve what you fixed.
    repeat: feedback
    artifact:
      action: ci-green
      with: { workflow: test }
```

with, in config.yaml:

```yaml laisso-config
actions:
  ci-green:
    params: [workflow]
    timeout: 2m
    run: gh run list --branch "$LAISSO_BRANCH" --workflow "$LAISSO_WORKFLOW" --limit 1 --json conclusion --jq '.[0].conclusion' | grep -qx success
```

## Budget

The most specific value wins per dimension: the Ticket's own (set by
Extend), then the Stage's (`rounds`, `attempts`, `wallTime`) or the
Pipeline's (`spend`), then config.yaml's `budget:`.

```yaml laisso-pipeline
profile: claude-opus
budget:
  spend: 40
stages:
  - name: review
    repeat: feedback
    artifact: pr-merged
    budget: { rounds: 8, attempts: 3, wallTime: 1h }
    prompt: |
      Address each unaddressed Feedback item below. Reply on each thread
      with the marker, commit, push, then resolve each thread you fixed.
```

## Reusing Stages

A Pipeline can take Stages from another instead of writing them again. The
copy is made when the Pipeline loads: the reusing Pipeline gets each Stage
as the source has it at that moment, with its own changes laid on top, and
from then on the copy is its own Stage. Nothing at run time points back at
the source.

A `stages` list mixes three kinds of entry, in any order:

- an **own Stage**, written out as above;
- **`use: <pipeline>.<stage>`**: one Stage of another Pipeline, with
  changes beside it;
- **`include: <pipeline>`**: a run of another Pipeline's Stages, in that
  Pipeline's order.

Only Stages are copied. The source's top-level `profile` and `budget` never
come along; a copied Stage that names no profile runs under the reusing
Pipeline's `profile`, then `default_profile`.

The bug-fix example takes the default Pipeline's flow without its planning
Stage, asks for a failing test first, adds its own smoke check and borrows
another Pipeline's review:

```yaml laisso-pipeline bug-fix
# bug-fix.yaml
stages:
  - include: default
    to: implement
    skip: [ plan ]
    change:
      implement:
        append: Write a failing test that reproduces the bug first.
  - name: smoke
    prompt: Run the app and check the bug is gone.
  - use: careful.review
    profile: claude-opus
```

### `use`

| Field | Rule |
| --- | --- |
| `use` | required: `<pipeline>.<stage>`, the Pipeline's file name and the Stage's name there |
| any other Stage field | changes the copy, as [Overrides](#overrides) says |

### `include`

| Field | Default | Rule |
| --- | --- | --- |
| `include` | | required: the Pipeline's name |
| `from` | its first Stage | the first Stage to take; that Stage is taken |
| `to` | its last Stage | the last Stage to take; that Stage is taken |
| `skip` | `[]` | Stages in the from/to range to leave out |
| `change` | none | a mapping of Stage name to the fields to change on that Stage, as [Overrides](#overrides) says |

`from` must not come after `to`. `skip` and `change` may only name Stages
in the range, `change` may not name a skipped Stage, and an include that
takes no Stages is an error. Any other field on an include is an error.

### Overrides

Changes beside `use`, and under an include's `change`, follow the same
rules:

- `prompt` replaces the source's prompt; `append` adds text after it, on a
  new paragraph. Give one or the other, not both.
- `budget`, `routes` and an Action's `with` merge key by key with the
  source's; a key set to `null` removes it.
- Any other field (`skills`, `profile`, `human`, `advance`, `artifact`,
  `repeat`, ...) replaces the source's; lists replace whole. `null` clears it.
- `name` renames the copy. Routes are matched by name after copying, and a
  rename is not followed: a Route of another Stage that goes to the old
  name breaks.
- A copied Stage keeps its kind: a Runner Stage takes no `action` or
  `wait`, an action Stage no `prompt`, `skills`, `append` or `wait`, a wait
  Stage no `prompt`, `skills`, `append` or `action`.

The copy is then checked like any Stage, so a bad override fails as it
would on an own Stage. Stage names must still be unique across the whole
list, own and copied.

### Chains and loops

A source may itself reuse Stages: the copy is the Stage as the source
Pipeline runs it, its own changes included. A Pipeline that reaches itself
through reuse, directly or through others, does not load.

### Pipelines kept as parts (`intake: false`)

```yaml laisso-pipeline careful
# careful.yaml, which bug-fix above takes its review from
intake: false
stages:
  - name: review
    prompt: Review the diff for correctness and tests.
```

A Pipeline with `intake: false` is a library of Stages: it loads and can be
reused, but Intake never offers or suggests it, and choosing it by name
(`laisso add --pipeline <name>`, or as a repo's `pipeline:`) is refused
with "Pipeline <name> is kept as parts (intake: false), so it takes no
Tickets; reuse its Stages from another Pipeline". `intake` must be `true`
or `false`; the default is `true`.

### Versions

A Ticket's Version freezes the copied Stages as they were at Intake, each
carrying where it came from. Editing, renaming or deleting the source later
never reaches a Ticket under way; the Ticket page still names each copied
Stage's source, even when that Pipeline is gone. A new Intake sees the
source as it is then, so an edit to the source is an edit to every
Pipeline that reuses it, the next time each takes a Ticket.

### Editing a source Pipeline

Because an edit to a source changes its reusers, a save or delete that
would stop another Pipeline loading (a `use` naming a Stage that is gone, a
`to` past the new end, a rename that breaks a Route) is refused with
"Saving <name> breaks N Pipelines: ..." listing each one and why. The
dashboard asks first and offers Save anyway or Delete anyway; through the
API, `PUT`, `PATCH` or `DELETE /api/pipelines/<name>` answers 409 with the
list, and the same request with `?confirm=1` goes ahead. The same goes for a
reuser's [Phases](#phases-and-reused-stages): a Stage added in front of its
first Phase, or a rename or removal of a Stage its `from` names. A broken
reuser then shows in `laisso doctor`'s Pipelines section until it is fixed.

The dashboard's Pipeline page lists the Pipelines that reuse the one open,
and each Stage card marks which of them copy it. A reusing Pipeline opens
in the same field editor as any other: each copied Stage says where it
came from, which fields it changes and their source values, with Reset to
put a field back. Moving, adding and removing Stages is saved back as
entries: a moved or removed copied Stage becomes a `skip` on its include
(and a `use` where it lands), an include split by a new Stage becomes two
includes with their own `from`/`to`, and a one-Stage range is written as
`use`. Comments on the entries are kept.

### When a Pipeline doesn't load

Each message names the Pipeline and the entry, as `stage N (use p.s)` or
`stage N (include p)`:

| Message | Meaning |
| --- | --- |
| `stage N: use must name <pipeline>.<stage>, not X` | `use` lacks the dot or a side of it |
| `stage N (use p.s): no Pipeline named p` | no `p.yaml` in `pipelines/` |
| `stage N (use p.s): p has no Stage named s` | the source has no such Stage (renamed or removed?) |
| `stage N (use p.s): p does not load` | fix the source first; doctor says why |
| `stage N has both use and include` | one entry, one kind |
| `stage N: include must name a Pipeline, not X` | `include` is not a Pipeline name |
| `stage N (include p): X is not a field of an include; it takes from, to, skip and change` | a Stage field on an include belongs under `change` |
| `stage N (include p): from names X, which p doesn't have` | likewise for `to`, `skip` and `change` |
| `stage N (include p): from X comes after to Y in p` | the range is backwards |
| `stage N (include p): skip names X, which is outside this include's from/to` | likewise for `change` |
| `stage N (include p): change names X, which this include skips` | drop one or the other |
| `stage N (include p): it takes no Stages` | every Stage in the range is skipped |
| `stage N (use p.s): set prompt or append, not both` | |
| `stage N (use p.s): action does not fit a reused runner Stage; a reused Stage keeps its kind` | |
| `Pipeline x: two Stages named s (stage 2 use p.s, stage 4)` | rename one with `name:` |
| `Pipeline x Stage s (from p.s): Route r goes to t, which is not a Stage of x` | a copied Route's target was skipped, left out or renamed; change `routes` to drop or retarget it |
| `Pipeline a: reuse loop a → b → a` | a Pipeline reaches itself through reuse |
| `Pipeline x: intake must be true or false` | |

Phase messages are listed under [Phases](#when-phases-dont-load).

`laisso doctor` lists every Pipeline as `ok`, `ok (parts)`, or `does not
load:` with the message, and exits 1 when any does not load. The
dashboard's Pipelines page and Intake show the same message, and `laisso
add` refuses a Pipeline that does not load with it.

## Phases

A Phase is a named, unbroken run of Stages, for display only: the Ticket
page, the Ledger, the Pipeline editor and `laisso status` fold a long
Pipeline into its Phases. Phases change nothing about how a Ticket moves:
Routes, Visits, Budgets, Agent Profiles and Send to Stage work as without
them. Leave them out of a short Pipeline; they help from about 8 Stages.

```yaml laisso-pipeline
stages:
  - name: grill
    prompt: Ask me about the change until it is clear.
    human: true
  - name: plan
    prompt: Write PLAN.md.
  - name: implement
    prompt: Carry out PLAN.md.
  - name: document
    prompt: Update the docs.
  - name: open-pr
    prompt: Open a PR.
  - name: review
    prompt: Address the PR's feedback.
phases:
  - name: Planning
    from: grill
  - name: Build
    from: implement
  - name: Ship
    from: open-pr
```

`phases` is a list; each entry takes only these fields:

| Field | Rule |
| --- | --- |
| `name` | required: free text, such as `Code review`; trimmed, unique in the Pipeline |
| `from` | required: the name of the Stage the Phase starts at |

Each Phase runs from its `from` Stage to the Stage before the next Phase's
`from`, the last to the end. The first Phase must start at the first
Stage, the list must be in Stage order, and no two Phases may start at the
same Stage, so every Stage is in exactly one Phase. One Phase covering
every Stage is allowed. An empty `phases: []` is the same as none.

### Phases and reused Stages

Phases are checked after reuse is expanded, against the full Stage list.
`from` may name a Stage copied by `use` or `include`, by its name in this
Pipeline: the new name when `name:` (beside `use`, or under an include's
`change`) renamed it, never the old one. `include` never brings the
source's Phases; the reusing Pipeline has only those it declares. A Stage
the source later adds inside an included run joins the Phase it lands in.

A source edit that puts a Stage in front of a reuser's first Phase, or
renames or removes a Stage a reuser's `from` names, stops that reuser
loading. It is ordinary reuse breakage, as [Editing a source
Pipeline](#editing-a-source-pipeline) says: the save asks first, and doctor
reports the reuser with the Phase message. A Pipeline kept as parts
(`intake: false`) may declare Phases under the same rules.

### Phases and Versions

Phases are frozen into the Version a Ticket pins, like its Stages, so an
edit never reshapes a Ticket under way. An edit to `phases` alone gets a new
Version number at the next Intake. Upgrade brings the new Phases; when the
Stages are unchanged the Ticket keeps its Stage with no picker.

### When Phases don't load

Each message starts `Pipeline <name>`; `phase N` counts entries from 1.

| Message | Fix |
| --- | --- |
| `Pipeline x: phases must be a list, each with name and from` | write `phases:` as a list of `- name: ...` / `from: ...` entries, not a mapping |
| `Pipeline x phase N is not a mapping with name and from` | give the entry `name` and `from` fields |
| `Pipeline x phase N: K is not a field of a Phase; it takes name and from` | remove `K` |
| `Pipeline x phase N needs a name` | give it a non-blank `name` |
| `Pipeline x Phase P needs from: <Stage>` | add `from:` naming its first Stage |
| `Pipeline x Phase P: from s is not a Stage of this Pipeline` | fix the typo, or the source renamed or removed `s`: name the Stage as this Pipeline has it now |
| `Pipeline x has two Phases named P` | rename one |
| `Pipeline x Phase P starts at s, but the first Phase must start at the first Stage, t` | start the first Phase at `t`, or a Stage was added in front (perhaps in an included source): move `from` up or add a Phase for it |
| `Pipeline x: Phases P and Q both start at Stage s` | each Phase needs at least one Stage: move one `from`, or drop a Phase |
| `Pipeline x Phase Q starts at s, before Phase P at t; list Phases in Stage order` | reorder the list to follow the Stages |

## The default Pipeline

`default.yaml` as Laisso writes it is a starter that needs no skills and no
tracker Actions, so it runs for prompt Tickets and issue Tickets alike: plan
(human, holds before the next Stage, `file PLAN.md` Artifact), implement
(commits on the branch, keeping PLAN.md out of them), open-pr (`pr-exists`),
and review (the repeating Stage, until the PR merges). It has no Phases.
Its Stages name no profile, so they run under `default_profile`. `laisso
setup` reshapes it with the person: adding Stages, `tracker.transition`
Actions for issue Tickets, and skills they already have installed. The worked examples in
[examples](examples) name third-party skills (`grilling`, `to-spec`,
`code-review` and so on); a Stage may name a skill only once it is installed
for that Stage's Runner.

## The pr-review Pipeline

`pr-review.yaml` reviews someone else's PR. It runs only when chosen, as in
`laisso add "<what to look for>" --pr owner/repo#N --pipeline pr-review`:
`--pr` (repeatable) links each PR as Referenced, and without `--repo` the
Ticket's repo is the configured one whose origin is the first PR's repo. The
Ticket's branch starts at the head of the first Referenced PR in its repo.
Its one headless Stage reviews the Referenced PRs, as its prompt describes,
under `default_profile`, and writes the findings to `review-findings.md` in the worktree, its `file` Artifact.
It has no tracker Actions and posts nothing to the PR: the human reads the
findings and posts them. Like `default.yaml`, it has no Phases.
