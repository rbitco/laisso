# Events: scripts that react to Tickets

`laisso events` prints one JSON line per Event, live, for as long as Laisso
runs. An Event says what happened to a Ticket. The kinds are `intaken`,
`arrived` (a Visit began at a Stage), `attention.began`,
`attention.stopped`, `session.ended`, `done` and `abandoned`. Every Event
carries `id`, `time`, `version`, `kind` and `ticket`. `ticket` has `id`,
`reference`, `name`, `repo`, `pipeline`, `stage`, `branch`, `worktree` and
`url`. Each kind adds its own object: `arrived`, `attention` or `session`.
The stream is experimental and its format may change between minor
releases. Check `version`.

Filters can be repeated. Values of one flag match any of them, and
different flags must all match:

```sh
laisso events --kind arrived --stage review | while read -r line; do
  ./prep-review.sh "$(jq -r '.ticket.reference // .ticket.id' <<<"$line")"
done
```

The same stream is served as Server-Sent Events at
`http://localhost:<port>/api/event-stream?kind=arrived&stage=review`.

## Event watcher or Action Stage?

When a person describes a script that should run "when a Ticket reaches"
some point, ask whether the Ticket must wait for it:

- **It only watches** (notify someone, prepare a workspace, log, update a
  dashboard): suggest `laisso events` with filters. It changes nothing
  about a Ticket, and a broken watcher holds nothing up.
- **The Ticket must wait for it, or it decides where the Ticket goes**:
  make it an Action Stage in the Pipeline ([pipelines.md](pipelines.md)).

Events are live only. A watcher that wasn't running when something happened
never hears about it, and `laisso events` exits 1 when Laisso stops. If the
person can't afford to miss one, say so, and suggest an Action Stage or a
supervisor that restarts the watcher and checks `laisso status --json` when
it starts.
