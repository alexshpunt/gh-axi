# GitHub event broker

The [README](../README.md#broker-service) tells how to install the broker. This document gives its behavior and the protocol for its clients.

## Behavior

- The broker finds the project of a repository in the `.linear-project` file of its main checkout. `src/broker/main.ts` holds the list of the folders that it searches.
- After a start or a reconnect to the event receiver, the broker compares all these repositories with GitHub. This can take a minute. During this time, clients get no events, and the broker answers only `offers` and `status`.
- The broker writes an event to the disk before it sends the event. It keeps the event until a listener acknowledges it.
- If an event waited for one minute or longer, the broker puts a line with its age and original time before the text.
- If nobody listens to a project for two minutes after red CI or a failed deploy of a dev part, the broker also sends one notice to the channel `:alarms`. The event stays for the project. If CI becomes green before that time, the broker does not send the notice about red CI.

To see the log, run `journalctl --user -u pi-github-broker.service`.

## Protocol

Connect to `~/.local/state/pi-agent-github/broker.sock`. Each message is one line of JSON in UTF-8. The broker closes the connection after a message that it does not know. A client must ignore the types that it does not know, because the broker can be newer.

### Events of a project

1. Send `{"type":"subscribe","projects":["PROJECT_ID"]}`. The project `:alarms` gives the alarms.
2. The broker sends `{"type":"ci","id":"…","project":"PROJECT_ID","message":"…"}` for each event.
3. Send `{"type":"ack","id":"…"}` after you showed or saved the message. Without it, the broker sends the event again to the next subscriber.

A new `subscribe` on the same connection replaces the one before it.

### Pushes

Add `"events":["push"]` to `subscribe`. The broker then sends `{"type":"push","seq":…,"repository":"owner/name","defaultBranch":"…","payload":…}` for each push. It does not keep pushes for a client that is not connected.

The event `deploy` and the messages `deploy-result` and `deploy-result-ack` are only for the deploy client in the broker itself.

### Message after the end of CI

A client can ask for one message when the CI of a commit, a pull request or a run ends:

```json
{
  "type": "ci-notice",
  "action": "request",
  "session": "SESSION_ID",
  "projects": [],
  "repository": "owner/name",
  "target": { "kind": "commit", "ref": "FULL_SHA" }
}
```

- `action` is `request`, `status`, `cancel` or `offers`. `offers` needs no other field and tells in `allBranches` if the receiver sends the runs of all branches.
- `kind` is `commit`, `pull` or `run`.
- Each request gets one `{"type":"ci-notice-reply","ok":…}`. If `ok` is `false`, `error` tells the reason.
- To get the messages, add `"session":"SESSION_ID"` to `subscribe`. The messages have the type `ci` and the fields `session` and `address`. After the messages that wait already, the broker sends `{"type":"ci-notice-open","requests":[…]}` with the open requests and the messages without an `ack`.
- The broker refuses a repository that the GitHub App does not have. If the receiver sends only default branches, it also refuses pull requests and runs of other branches.
- The broker deletes a message that nobody acknowledged after 7 days.

### Notice of a local service

A local service can send a short notice to the listener of a project. It needs no `subscribe`:

```json
{
  "type": "project-notice",
  "id": "3f0c9a52-7b1e-4f53-9d0a-2c6b8e41d7aa",
  "project": "11111111-2222-4333-8444-555555555555",
  "message": "backup: the nightly run failed"
}
```

- `id` and `project` are UUIDs in lowercase. The sender selects `id`. `project` is the ID of a Linear project.
- `message` is not blank and has a maximum of 4096 bytes. The listener sees only this text, so the text must name its source.

Keep the connection open until the reply arrives. The broker answers the requests of a connection in their order:

- `{"type":"project-notice-ack","id":"…"}`: the notice is on the disk, or the broker accepted this `id` before. It does not tell that a listener read the notice.
- `{"type":"project-notice-refused","id":"…","reason":"…"}`: the request is not valid, and the broker stored nothing. Do not repeat the same request. `id` is `null` if the sent value was not a string.
- No reply in 60 seconds, or a closed connection: the result is unknown. Send the same `id` again later.

One `id` is one notice. If the same problem occurs again, use a new `id`. A repeated `id` gets an `ack`, but the broker does not deliver it again and does not compare its text. The broker remembers an `id` for 30 days after a listener acknowledged the notice.

A notice waits without a time limit, also for a project that nobody listens to. It causes no alarm.
