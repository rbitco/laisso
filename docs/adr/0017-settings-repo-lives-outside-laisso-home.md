---
status: accepted
---

# Settings history lives in a separate Settings Repo, not in Laisso's home

People want a history of their Settings and a way to share them, and the
obvious move is `git init` in `~/.laisso`. ADR 0009 already turned that
down as a Version mechanism because it pulls git into Laisso's home. We
decided instead that a human may name a Settings Repo, a git repository
outside the home, and Laisso copies `config.yaml` and `pipelines/` into it
one way and commits there. Laisso never reads from it: Versions, Intake
and the dashboard behave the same whether it exists or not, so ADR 0009
stands unchanged.

## Considered Options

- `git init` in the home with a Laisso-owned `.gitignore`: the home fills
  with git state beside the Store, the log and worktrees, and a stray
  `git clean` or checkout can reach the Store.
- Symlinking `config.yaml` and `pipelines/` into a repo: the home's
  files stop being plain files, and atomic writes replace symlinks with
  files unless every writer is taught to follow them.

## Consequences

- The copy is one-way and mirrors deletions. A Pipeline pulled into the
  Settings Repo from a teammate is overwritten on the next commit; to adopt
  it, a human copies it into the home.
- Laisso commits after a dashboard save, on a Tick when the files differ,
  at startup, and when `laisso setup` ends, so hand edits land within a
  Tick while Laisso runs. It touches only the Settings paths in the repo.
- A missing path, failed commit, or failed push is logged and retried
  later; it never Flags a Ticket or stops Laisso.
- Push is opt-in. Secrets in `config.yaml` are not scanned for; a human
  may keep `config.yaml` out and mirror Pipelines only.
