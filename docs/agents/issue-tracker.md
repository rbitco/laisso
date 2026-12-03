# Issue tracker: Jira for development, GitHub for intake

Development tickets (specs, PRDs, slices, bugs being worked) live in Jira
project `LASSO` and are referenced as `LASSO-123`. Use the `acli` CLI.

GitHub issues on `rbitco/laisso` are where the public reports issues and
feedback. Treat them as intake: read and triage them there, and file the
work that comes out of them as a Jira ticket that names the GitHub issue.

## Jira conventions

- **Create a ticket**: `acli jira workitem create --project LASSO --type Task --summary "..." --description-file body.md --label ready-for-agent`.
  Write multi-line bodies to a file first. Use `--type Bug` for defects.
  `create` sometimes prints "failed to create a work item" but creates it
  anyway: search before retrying, or you will file a duplicate.
- **Read a ticket**: `acli jira workitem view LASSO-123`.
- **Search**: `acli jira workitem search --jql "project = LASSO AND status != Done"`.
- **Comment**: `acli jira workitem comment create --key LASSO-123 --body "..."` (or `--body-file`).
- **Labels**: `acli jira workitem edit --key LASSO-123 --labels "..."`.
- **Move status**: `acli jira workitem transition --key LASSO-123 --status "Done"`.

## GitHub conventions (intake)

- **List**: `gh issue list --repo rbitco/laisso --state open --json number,title,labels`.
- **Read**: `gh issue view <n> --repo rbitco/laisso --comments`.
- **Reply or close**: `gh issue comment <n> --repo rbitco/laisso --body "..."`,
  `gh issue close <n> --repo rbitco/laisso --comment "..."`.

Jira tickets are referenced as `LASSO-123`; GitHub issues as `#123`.

## When a skill says "publish to the issue tracker"

Create a Jira ticket in `LASSO`.

## When a skill says "fetch the relevant ticket"

Run `acli jira workitem view LASSO-<n>`. If the key isn't given, infer it
from the git branch name (branches carry it, e.g. `LASSO-246-thumbs-up-...`).
A bare `#<n>` means GitHub issue `<n>`.
