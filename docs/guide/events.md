# Events: watching Laisso from a script

Laisso announces an **Event** each time something happens to a Ticket. Any
tool can listen and react, for example a script that prepares for review
when a Ticket reaches its Review Stage.

```sh
laisso events --kind arrived --stage review | while read -r line; do
  ticket=$(jq -r '.ticket.reference // .ticket.id' <<<"$line")
  worktree=$(jq -r .ticket.worktree <<<"$line")
  ./prep-review.sh "$ticket" "$worktree"
done
```

> **Experimental.** The Event format may change between minor releases.
> Every Event carries a `version`. Within one version, fields and kinds are
> only ever added, and any change that could break a listener raises it. A
> listener should skip kinds it doesn't know.

## Watching, not steering

Listening changes nothing about a Ticket. A listener that is slow, broken or
not running never holds a Ticket up. If a step must finish before a Ticket
moves on, or should decide where it goes next, make it an Action Stage in
the Pipeline instead.

## Live only

A listener hears what happens while it is connected and nothing else.
Laisso keeps no record of Events. Nothing that happened before a listener
connected, or while it was away, is replayed. When Laisso stops, so do the
Events: `laisso events` prints `laisso stopped` and exits 1. It does not
reconnect, so whatever runs it decides whether to try again.

When nothing is listening on Laisso's port, `laisso events` prints `laisso is
not running` and exits 1, like every other command.

## `laisso events`

`laisso events` prints one JSON object per line on stdout, one line per
Event, as each one happens. Once it is connected it writes `listening for
Events at <url> (format <n>)` on stderr.

Four filters narrow what it prints. Each can be repeated:

| Flag           | Keeps Events                                                         |
| -------------- | -------------------------------------------------------------------- |
| `--ticket <t>` | about this Ticket: its id, short id or tracker reference, any case   |
| `--kind <k>`   | of this kind (see below), or of a family: `pr.*` is every PR Event; an unknown kind is refused |
| `--stage <s>`  | at this Stage, by name, any case                                     |
| `--pr <pr>`    | about this PR: its URL, `owner/repo#N`, `#N` or `N`; only PR Events match |

Giving the same flag several times keeps Events that match any of its
values. Giving different flags keeps only Events that match all of them. So
`--ticket LASSO-12 --ticket LASSO-14 --kind arrived` prints the arrivals of
either Ticket. With no flags, every Event is printed.

## Over HTTP

The same stream is served as Server-Sent Events at
`http://localhost:<port>/api/event-stream`, on the port the dashboard uses.
It takes the filters as repeatable query parameters: `?ticket=`, `?kind=`,
`?stage=` and `?pr=`. Each SSE message's `event` is the Event's kind, its `id` is
the Event's id, and its `data` is the Event as JSON, exactly the line
`laisso events` prints. A `hello` message carrying `{"version": n}` comes
first, once the listener is connected. An unknown kind gets a 400 response
that lists the kinds. The stream is served on localhost only, like the rest
of the API.

This is not the dashboard's `/api/events`. That channel only says what
changed, so the page knows what to read again. Don't build on it.

## What every Event carries

```json
{
  "id": "01JFX2Q3C4M5N6P7R8S9T0V1W2",
  "time": "2026-12-18T10:00:00.000Z",
  "version": 1,
  "kind": "arrived",
  "ticket": {
    "id": "01JFX1A2B3C4D5E6F7G8H9J0K1",
    "reference": "LASSO-12",
    "name": "Dark mode",
    "repo": "app",
    "pipeline": "default",
    "stage": "review",
    "branch": "lasso-12-dark-mode",
    "worktree": "/Users/you/.laisso/worktrees/app/lasso-12-dark-mode",
    "url": "http://localhost:7433/#01JFX1A2B3C4D5E6F7G8H9J0K1"
  },
  "arrived": { "from": "implement", "by": "walk", "route": null, "chosenBy": null, "visit": 1 }
}
```

`id` is a ULID, so ids sort in the order Laisso told the Events. `ticket`
is the Ticket as it stands once the Event has happened, and `ticket.stage`
is where it is now. `reference` is null for a Ticket that began as a
prompt, and `name` is null until a human gives it one. `url` opens the
Ticket on the dashboard.

## The kinds

| Kind                | When                                                                 | Adds |
| ------------------- | -------------------------------------------------------------------- | ---- |
| `intaken`           | Intake made the Ticket; told before its first `arrived`             | nothing |
| `arrived`           | a Visit began: the Ticket arrived at a Stage, by any way            | `arrived` |
| `attention.began`   | the Ticket began needing a human                                    | `attention` |
| `attention.stopped` | it stopped needing one                                              | `attention`: the Attention that ended |
| `session.ended`     | a Session's end was recorded, Actions' included                     | `session` |
| `pr.linked`         | a PR was linked to the Ticket, or its link revived or switched role | `pr`, `linked` |
| `pr.pushed`         | a linked PR's head commit changed                                   | `pr`, `pushed` |
| `pr.checks`         | its checks, taken together, moved: `none`, `running`, `green`, `failing` | `pr`, `checks` |
| `pr.review`         | a review was submitted, or the review decision changed              | `pr`, `review` |
| `pr.comment`        | new comments, or new replies in review threads                      | `pr`, `comments` |
| `pr.state`          | it merged, closed or reopened                                       | `pr`, `state` |
| `done`              | the Ticket finished its Pipeline, or a human marked it done         | nothing |
| `abandoned`         | a human Abandoned it                                                | nothing |

**`arrived`** fires as the Visit begins, even when the Stage then waits its
turn (Queued) or for a Prerequisite (Gated). A retry, or a new Round, on the
same Visit doesn't fire it again. Its fields:

- `from`: the Stage it left, or null at Intake.
- `by`: `intake`, `walk` (it walked forward), `route`, `send` (a human sent
  it) or `upgrade` (a Version upgrade landed it).
- `route` and `chosenBy`: the Route taken and who chose it (`agent`,
  `action`, `check` or `human`); null unless it came by a Route.
- `visit`: how many times it has now arrived at this Stage, counting from 1.

**`attention.began`** and **`attention.stopped`** carry `attention`, which
has these fields:

- `reason`: `flagged`, `human` (a human-in-the-loop Stage, or a Stage taken
  over in a terminal) or `holding` (waiting for Start).
- `stage`: the Stage the Attention is at.
- `why`: for a Flag, its reason. Otherwise, the dashboard's line about it.

A new reason, a new Stage or a new Flag ends one Attention and begins
another. Attention that was already there when Laisso started is not told.
Its end is still told when it comes.

**`session.ended`** carries `session`, which has these fields:

- `id`.
- `stage`: the Stage the Session worked.
- `round`: in a repeating Stage, the Round it worked; null elsewhere.
- `mode`: `headless`, `terminal` or `action`.
- `outcome`: `succeeded`, `failed`, `exhausted` or `interrupted`. It is null
  when a human ended the Session, and `endedBy` then says `human`.
- `endedReason`: `shutdown`, `wall_time`, `abandon` or `stop` when the
  Session was cut short.
- `finalMessage`.

A Session cut short by Laisso shutting down may go untold, because the
stream closes first.

For `--stage`, a `session.ended` Event is at the Stage the Session worked,
and an Attention Event is at the Attention's Stage. Every other Event is at
the Ticket's Stage.

## PR Events

PR Events are about a PR linked to the Ticket, Owned or Referenced, while
the Ticket is active. Each tick Laisso reads every such PR from GitHub in
one batched query (the PR snapshot) and tells what changed since the last
read. So a PR Event comes up to one tick (60 s by default) after the change,
and a PR linked to two Tickets is told once to each. The first read of a PR,
after it's linked or after Laisso starts, is only a starting point, so a
restart tells nothing about what already stood. Laisso stops reading a PR
once it has merged.

Every PR Event carries `pr`:

- `url`, `number` and `repo` (`owner/name`).
- `title`, `state` (`OPEN`, `CLOSED` or `MERGED`), `branch` (its head
  branch) and `head` (its newest commit), as last read; null when Laisso
  hasn't read them yet, as on a `pr.linked` Event.
- `role`: `owned` (the Ticket's own work) or `referenced` (context only).

Each kind adds one object:

- **`pr.linked`**: `linked.source` is `branch` (found on the Ticket's
  branch), `human` or `agent`.
- **`pr.pushed`**: `pushed.from` and `pushed.to`, the head commits.
- **`pr.checks`**: `checks.from` and `checks.to`, each `none`, `running`,
  `green` or `failing`, and `checks.failing`, each failed check's `name`
  and `url`. Check runs and commit statuses both count. A push usually
  moves the checks to `none` or `running` first.
- **`pr.review`**: `review.decision.from` and `.to` (`APPROVED`,
  `CHANGES_REQUESTED`, `REVIEW_REQUIRED` or null), and `review.reviews`, the
  new reviews, each with `id`, `author`, `state`, `body`, `url` and
  `submittedAt`. A review that only wraps inline comments is left out:
  `pr.comment` tells those.
- **`pr.comment`**: `comments`, oldest first, each with `in` (`comment` for
  the PR's conversation, `thread` for a reply in a review thread), `id`,
  `author`, `body`, `url`, `createdAt`, `path` and `line` (for a thread),
  and `own`: true when a Laisso Round posted it.
- **`pr.state`**: `state.from` and `state.to`.

To have a script react when a Ticket's PR fails its checks:

```sh
laisso events --kind pr.checks | jq --unbuffered -c 'select(.checks.to == "failing")' | while read -r line; do
  ./triage-ci.sh "$(jq -r .ticket.worktree <<<"$line")" "$(jq -r '.checks.failing[].name' <<<"$line")"
done
```
