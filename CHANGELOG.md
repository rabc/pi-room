# Changelog

## Unreleased

### Added

- **`reopen`, `pin` and `unpin` are tool actions**, so a session can undo its own
  close and keep a room out of GC. `pin` takes an optional `until` in unix
  milliseconds. The box binds `o` (reopen a closing room) and `p` (toggle the
  pin). `delete`, `kick`, `close` and `gc` stay on `RoomAPI`: deleting is the one
  verb that needs `confirm: true` from code rather than a transcript.

### Removed

- **`promptSnippets` is gone.** A profile's `promptSnippets` map was a second way
  to append text to the system prompt, with no consumer logic and no recorded
  use; `promptHint` is the place for profile instructions. A profile file that
  still declares `promptSnippets` loads and the field is ignored.
- **`wait` is gone**, along with `RoomAPI.wait` and the `wait` action. It blocked
  a tool call for a matching envelope, competing with the inbox watcher that
  actually injects mail into a transcript. `ask` stays: it is the block-for-an-
  answer primitive that has a reply to read.
- **The profile reducer is gone**, along with `RoomAPI.apply` and the `apply`
  tool action. An agent can commit a state document with `state_commit`, and a
  reducer required every participant to call `apply` on the right message by
  hand. A profile that still declares `reduce` loads and the field is ignored.
  `state_get` and `state_commit` stay: they are the write path guards depend on.

## 0.1.0-alpha

First public release. Expect breaking changes: the messaging surface is the part
that has been used, everything else is young.

### Requirements

- Node **>= 23.6** (first release where `.ts` imports strip without a flag).
  Node 22 works with `NODE_OPTIONS=--experimental-strip-types`.
- Pi `>= 1.10.0` and typebox `>= 1.4.0` at runtime; they are peer dependencies.

### What is here

- The `room` tool: `identity`, `name`, `status`, `send`, `ask`, `reply`, `ack`,
  `wait`, `history`, `claim`, `release`, `adopt`, `rooms`, plus experimental
  `state_get`, `state_commit`, `apply`.
- An inbox watcher with `steer` / `hold` / `log` delivery, per-recipient
  receipts, and dead-lettering that can be recovered with `adopt`.
- `/room`: a three-pane box over the transcript (rooms, chat, actors + state).
- Project-local profiles (prompt hint, delivery table, guards, reducer), loaded
  only for trusted projects.
- A versioned on-disk store (`STORE_SCHEMA`), host-global, never in a project.

### Coming from the pre-release

- **Leases are gone.** They had no tool action and no recorded use. A lease is a
  state document if you need one; `leases.json` in an existing store is ignored,
  not migrated.
- **Retention changed.** A room with no live actor is no longer collected after
  24 hours: it now lives out the same seven days as the age clock, then spends
  24 hours in `archive/` before deletion. An explicit close is therefore
  recoverable for a day.
- **The host CLI is gone.** `close`, `reopen`, `pin`, `delete`, `kick` and `gc`
  are `RoomAPI` only; state is a tool action again.
- **`/handover` is gone**, along with the `handover` action.
- **Dependencies are declared.** Before this, `package.json` declared nothing
  while the entry point imported two packages.
- **Two data-loss bugs fixed**: a clean shutdown dead-lettered undelivered mail
  (a restart now rejoins and drains it), and log compaction wrote the whole log
  as one JSON string.
- **A claim race fixed**: a contender could see a dead owner between the alias
  write and the heartbeat, giving two winners for one name.
