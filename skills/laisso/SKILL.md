---
name: laisso
description: Set up or edit Laisso, the tool that drives Tickets through Pipelines of Stages with coding-agent Runners. Use when writing or changing Laisso's config.yaml (repos and their trackers, Actions, Agent Profiles, Runners, Budget), writing or changing a Pipeline or its Stages, diagnosing why a Laisso Ticket is Flagged, linking a PR to a Ticket with `laisso pr` (including from inside a Laisso Session), starting a review of someone else's PR with `laisso add --pr`, or writing a script that reacts to Tickets with `laisso events`.
---

# Laisso

These docs ship with Laisso and match the version that installed them
(`.laisso-version` beside this file). Laisso's terms (Ticket, Pipeline, Stage,
Action, Agent Profile, Runner, Budget, Flagged, Version) are used exactly as
Laisso uses them; say them that way to the user.

## Workflow

1. **Find the Laisso home.** `laisso doctor` prints it on its first line
   (`laisso home: ...`) and works whether or not Laisso is running; `laisso
   status` prints it too, but only while Laisso runs. It is `$LAISSO_HOME`
   when set, else `~/$LAISSO_DIRECTORY_NAME` when that is set (`~/.lasso`
   for a home Lasso made), else `~/.laisso`. A dev clone's `pnpm start` uses
   `~/.laisso-dev`.
   If doctor's skill lines say this skill is from another Laisso version, run
   `laisso skill install` and reread it.
2. **Read before editing.** Read `config.yaml` and every file in
   `pipelines/` in that home. Done when you know each repo, its tracker and
   default Pipeline, every Action and Agent Profile, and which Pipeline and
   Stage names what. Laisso's own comments in these files are worth keeping.
3. **Make the change** in the files, following the reference that covers it:
   - `config.yaml` (repos, Actions, Budget, everything else): [config.md](config.md)
   - Pipelines and Stages, and Routes between them (`laisso route`): [pipelines.md](pipelines.md)
   - Grouping a long Pipeline's Stages into Phases (`phases:`), and why
     its Phases don't load: [pipelines.md](pipelines.md#phases)
   - Taking Stages from another Pipeline (`use`, `include`, `intake: false`),
     and why a Pipeline doesn't load: [pipelines.md](pipelines.md#reusing-stages).
     Before changing a Pipeline others reuse, find them (`grep -l
     "use: <name>\.\|include: <name>" pipelines/*`): the edit changes them too.
   - Agent Profiles and Runners: [profiles.md](profiles.md)
   - Complete, tested homes for a GitHub-tracked and a JIRA-tracked repo:
     [examples/github/](examples/github/) and [examples/jira/](examples/jira/)
   - A Flagged Ticket: [flags.md](flags.md)
   - A Gated Ticket, waiting on its Prerequisites (`laisso add --after`, with `@merged`, `@done` or `@stage:<name>`, and `@gates:<stage>` to gate a later Stage), and adding or removing them after Intake (`laisso after <ticket> add|remove`): [prs.md](prs.md#waiting-on-another-ticket)
   - A script that should run when a Ticket reaches a Stage, needs a human,
     or ends (`laisso events`), and whether it belongs in a Pipeline as an
     Action Stage instead: [events.md](events.md)
   - A Ticket's PRs, Owned and Referenced, `laisso pr`, `laisso add --pr`, and the Target Branch PRs go into (`laisso add --target`, `laisso target`, `$LAISSO_BASE`): [prs.md](prs.md)
4. **Check it.** Run `laisso doctor`. Done when it prints no config error,
   every needed tool is found and logged in, and each tool's "needed by"
   matches what you meant to configure, and its Pipelines section says every
   Pipeline loads (`ok` or `ok (parts)`). A `does not load:` line gives the
   loader's message; [pipelines.md](pipelines.md#when-a-pipeline-doesnt-load)
   says what each reuse message means. Doctor does not check Actions or
   profiles a Pipeline names against each repo: saving it from the dashboard
   (Pipelines page) or `PUT /api/pipelines/<name>` does, and refuses a save
   that would stop another Pipeline loading unless confirmed (`?confirm=1`).
5. **Say what needs a restart.** Tell the user which edits apply now and
   which need Laisso restarted, using the table in [config.md](config.md#when-edits-apply).

**Inside a Laisso Session** (`$LAISSO_TICKET` is set), skip the workflow
above for PRs: link any PR you open on a branch other than the Ticket's own
with `laisso pr link <url>`, and one you only read with `--referenced`. See
[prs.md](prs.md).

When a rule here and Laisso disagree, Laisso wins: report the mismatch to the
user rather than working around it.
