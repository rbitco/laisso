# Phases

A Phase is a named, unbroken run of a Pipeline's Stages. Phases are for
display only: they let a long Pipeline show in a few larger pieces, such as
Planning, Build and Ship. They change nothing about how a Ticket moves.
Routes, Visits, Budgets, Agent Profiles and Send to Stage work the same with
or without them.

A Pipeline with no Phases looks as it always has. Most Pipelines don't need
them; they help once a Pipeline has about 8 Stages or more.

## Declaring Phases

Phases are a top-level `phases:` list in the Pipeline file. Each has a
`name` and the Stage it starts at, `from`:

```yaml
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

Each Phase runs from its `from` Stage up to the Stage before the next
Phase starts. Here Planning is grill and plan, Build is implement and
document, and Ship is open-pr and review.

## The rules

- The first Phase starts at the first Stage, so every Stage is in exactly
  one Phase.
- Each `from` names a Stage of this Pipeline.
- List Phases in Stage order, and start no two at the same Stage.
- Phase names are free text, such as "Code review", and must be unique in
  the Pipeline.
- One Phase covering every Stage is allowed.

A Pipeline that breaks a rule does not load, and `laisso doctor` lists it
with the reason. The `laisso` skill's
[pipelines.md](../../skills/laisso/pipelines.md#phases) lists each message
and its fix.

## Where Phases show

- The Ticket page shows a row of Phase tabs over the Metro, each with its
  status and progress. The Metro shows the chosen Phase's Stages.
- The Ledger draws one bar per Phase and opens the current one into its
  Stages. The Stage text reads "Build › implement".
- The Pipeline editor shows each Phase as a box that folds. You can split,
  merge and rename Phases there.
- `laisso status` reads "Build › implement" in the list, and the detail
  lists Stages under Phase headings. `--json` adds a `phase` field to each
  Stage.

## Phases and reused Stages

Phases are checked after reused Stages are copied in, so `from` may name a
Stage taken by `use:` or `include:`, by its name in this Pipeline (the new
name, if a `change:` renamed it). An `include:` never brings the source's
Phases: a Pipeline has only the Phases it declares. A Stage the source
adds in the middle of an included run joins the Phase it lands in.

An edit to a source Pipeline can break a reuser's Phases, for example by
adding a Stage in front of the reuser's first Phase, or by renaming or
removing a Stage a reuser's `from` names. Saving it from the dashboard
asks first, as it does for any reuse breakage.

A Pipeline kept as parts (`intake: false`) may declare Phases under the
same rules.

## Versions

Phases are part of a Pipeline's Version. A Ticket keeps the Phases of the
Version it pinned at Intake, so editing them never reshapes a Ticket under
way. An edit to Phases alone gets a new Version number at the next Intake.
Upgrade moves a Ticket onto the new Phases; when the Stages are unchanged
it keeps its Stage with no picker.

The built-in `default` and `pr-review` Pipelines have no Phases.
