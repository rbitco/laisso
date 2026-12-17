# A Ticket's PRs

A Ticket can have several PRs, each linked in one of two roles:

- **Owned PR**: A pull request that carries a Ticket's own work. Laisso polls
  it for Feedback, runs Rounds on it, and waits for it to merge. A Ticket may
  have several; a PR is Owned by at most one active Ticket.
- **Referenced PR**: A pull request a Ticket points at for context, such as
  a teammate's PR under review. Laisso never comments on it, closes it, or
  waits on it.

The Tick links the PR on the Ticket's own branch by itself, as Owned. Any
other PR is linked with `laisso pr`.

## Commands

```sh
laisso pr link <pr> [ticket] [--referenced]   # link as Owned, or Referenced
laisso pr unlink <pr> [ticket]                # unlink it
laisso pr list [ticket] [--json]              # the Ticket's PRs, in link order
```

- `<pr>` is any of: the PR's URL, `owner/repo#N`, `#N`, or `N`. `#N` and `N`
  mean a PR in the Ticket's own repo, which needs a GitHub origin. Quote
  `#N` in a shell (`laisso pr link '#7'`), or the shell reads it as a comment.
- `[ticket]` is the Ticket as `laisso status` takes it. Left out, it is
  `$LAISSO_TICKET`, which every Session has, so inside a Session the Ticket
  is never needed.
- Linking a linked PR again switches its role. An Owned PR must be in the
  Ticket's repo and Owned by no other active Ticket; link such a PR with
  `--referenced` instead. An Abandoned Ticket takes no links.
- Unlinking keeps Laisso's hands off the PR: the Tick does not link the
  branch PR again. `laisso pr link` brings it back.
- `--json` prints each PR with its role, who linked it (`branch`, `human`,
  or `agent`), state, title, head and base branch.

## When an agent links

Every Session's prompt lists the Ticket's linked PRs (URL, role, title,
head and base branch) as they were when the Session started; `laisso pr list
--json` shows them as they are now. In a Session:

- **Opened a PR on a branch other than the Ticket's own**: run `laisso pr
  link <url>` so Laisso polls it for Feedback and waits for it to merge. The
  PR on the Ticket's branch needs no link; the Tick finds it.
- **Reading a PR for context** (a teammate's work, a dependency):
  `laisso pr link <url> --referenced`, so humans see it beside the Ticket.
- **Never** link a PR another Ticket owns as Owned, and never unlink a PR a
  human linked unless asked.

## Where a Ticket's PRs go

Each Ticket has a **Target Branch**: the branch its work starts from and its
Owned PRs ask to merge into. It is the repo's default branch unless a human
names another at Intake, with `laisso add ... --target <branch>` or the
dashboard's Target Branch field, such as an epic branch or another Ticket's
branch. The branch must exist on origin or locally; origin's copy wins when
both do.

A human can change it after Intake with `laisso target <ticket> <branch>` or
Change target on the Ticket page, until the Ticket's first Stage starts.
Naming the repo's default branch goes back to it. The Ticket's branch is
reset to start from the new Target Branch, so the change is refused when:

- the first Stage has started: it has a Session, its check has run, or the
  Ticket has moved on, ended or been Abandoned. Flagged and holding Tickets
  can still change;
- the Ticket's branch has commits of its own, or is on origin;
- the worktree has uncommitted changes to tracked files (untracked files,
  such as `.laisso/`, are kept);
- the branch is unknown or invalid, as at Intake.

Inside a Session the Target Branch is already fixed, so an agent never
changes it.

Every Session's preamble names it and `$LAISSO_BASE` holds it, so open each
PR against it: `gh pr create --base "$LAISSO_BASE"`. Laisso does nothing
further to keep stacked Tickets in step.

## Waiting on another Ticket

`laisso add ... --after <ticket>[@merged|@done|@stage:<name>][@gates:<stage>]` (repeatable; the dashboard's
Prerequisites field takes the same list) makes the new Ticket's first Stage
wait on each named Ticket, a **Prerequisite**. `<ticket>` is a tracker
reference, id or short id. `@merged`, the default, is met once that Ticket has at
least one Owned PR and every one is merged, or it is done; `@done` only once
it is done. `@stage:<name>` is met once that Ticket is at the named Stage or
any later one in its pinned Pipeline Version, or done: `--after
LASSO-12@stage:review` starts once LASSO-12 reaches review. A Ticket that
reached the Stage and was Routed back still counts. A bare `@review` is
refused with "did you mean @stage:review?". Intake refuses a Ticket that
matches nothing, an Abandoned one, one that would make a cycle, and a Stage
the other Ticket's Pipeline Version does not have (the error lists its
Stages).

To let earlier Stages run and gate only a later one, end the entry with
`@gates:<stage>`, a Stage of the new Ticket's own Pipeline:

```sh
laisso add LASSO-13 --pipeline default --after LASSO-12@gates:implement
laisso add LASSO-13 --pipeline default --after LASSO-12@stage:review@gates:implement
```

It gates that Stage and every later one, so a Route that jumps over it still
waits. `@gates:` goes last, after any threshold. Intake refuses a Stage the
new Ticket's Pipeline does not have. One Ticket can be named only once, so
it cannot gate two Stages.

At a Stage an unmet Prerequisite gates, the Ticket is **Gated**: it takes no
concurrency slot, never queues and runs nothing. Only Abandon works on it;
every other Trigger answers `Ticket X is Gated: waits on ...`. `laisso status
<ticket>` lists each Prerequisite under `after:` as met or waiting, with the
Stage it gates. Laisso rechecks every Tick and starts the Stage once all that
gate it are met; a met Prerequisite stays met. If the branch has no commits
of its own yet and its worktree is clean, it is reset to the fresh tip of its
base first.

A branch that already has commits, or a worktree with uncommitted or untracked
files, as when an earlier Stage left some, is left as it is, and so is one
whose Prerequisite was met before the Ticket got to the gated Stage. An agent in that Stage that needs the other Ticket's
work fetches and merges `$LAISSO_BASE` itself.

If a Prerequisite is Abandoned before it is met, the Ticket is Flagged
`prerequisite.abandoned` (see [flags.md](flags.md)): at once if it is Gated
on it, else when it arrives at the gated Stage. Clearing the Flag waives
that Prerequisite.

### Changing Prerequisites after Intake

`laisso after <ticket> add <entry>` adds one Prerequisite to a Ticket that
already exists, in the same syntax as `--after`, and `laisso after <ticket>
remove <prereq>` removes one; the Ticket page's Prerequisites panel has Add
and Remove too. Use them to wire up an epic's Tickets after Intake:

```sh
laisso after LASSO-13 add LASSO-12@done@gates:implement
laisso after LASSO-13 remove LASSO-12
```

Every add runs Intake's checks, cycles included. It is refused for a Stage
the Ticket has already started or passed, since a gate there would freeze it;
the message names a later Stage to gate instead. A current Stage nothing has
started on yet (a human Stage with no terminal opened, or one holding for
Start) can still be gated, and the Ticket goes Gated at once. Adding a Ticket
that is already an unmet Prerequisite replaces its threshold and `@gates:`;
one that is already met is refused until removed. `remove` takes only the
Ticket, no `@` suffix. Removing the last unmet Prerequisite that gates a
Gated Ticket refreshes its branch as the Gate would, and the Stage starts on
the next Tick. Removing one a `prerequisite.*` Flag is about clears that
Flag, unless another Prerequisite still can't be met. Both print the
Ticket's `after:` block and its state; `--json` prints the detail.

While a Prerequisite that gates a named Stage is unmet, the Ticket cannot be
upgraded to a Pipeline Version without that Stage.

If the other Ticket is upgraded to a Pipeline Version without the named Stage
before the Prerequisite is met, the waiting Ticket is Flagged
`prerequisite.stage_missing` in the same way. The Gate passes over
it while Flagged; if a second Prerequisite loses its Stage meanwhile, the
Flag's detail names both. Retry (shown as Clear Flag) clears the Flag and leaves it
Gated: it then opens when the other Ticket is done, or is upgraded to a
Version that has the Stage again and reaches it. Otherwise Abandon it. A
later upgrade to another Version that also lacks the Stage does not Flag it
again. If the other Ticket had already reached the Stage before the upgrade,
the Prerequisite is stamped met instead.

To build on another Ticket's unmerged work instead, start from its branch
with `--target` (above) rather than waiting.

## Reviewing someone else's PR

`laisso add "<what to look for>" --pr owner/repo#N --pipeline pr-review`
starts a Ticket on the `pr-review` Pipeline (see
[pipelines.md](pipelines.md#the-pr-review-pipeline)). `--pr` is repeatable
and links each PR as Referenced.

## Abandoning a Ticket

Abandon keeps the branch. The dashboard asks which of the Ticket's open
Owned PRs to close, all ticked by default; each closed PR gets a comment.
Referenced PRs are never closed.
