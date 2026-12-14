# Changelog

## 0.1.0

First stable release. The actions and parameters documented in the README are
the supported surface; everything else is internal and may change in a minor
release. Breaking changes to that surface would be a major.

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

### Packaging

- **The package is `pi-room`** and carries the `pi-package` keyword, so the Pi
  package gallery can list it; `pi.image` points at the README banner. Install
  with `pi install npm:pi-room` to get the extension and its skill at once.
- The skill ships under `skills/`, and `CHANGELOG.md` ships at the root because
  Pi reads it to show what changed after an update.
- Host-provided packages are declared as `peerDependencies` with a `*` range,
  as the packaging docs ask, rather than with minimum versions.

### Requirements

- Node **>= 22.19.0**, Pi's own floor. Pi loads extensions through its
  TypeScript loader, so the extension needs no type-stripping flag; only this
  repository's test runner does, on Node 22
  (`NODE_OPTIONS=--experimental-strip-types`).
- Pi `>= 1.10.0` and typebox `>= 1.4.0` at runtime; they are peer dependencies.

### What is here

- The `room` tool: `identity`, `name`, `status`, `send`, `ask`, `reply`, `ack`,
  `history`, `claim`, `release`, `adopt`, `rooms`, `reopen`, `pin`, `unpin`,
  plus `state_get` and `state_commit`, which advance a profile's guards from
  the transcript.
- An inbox watcher with `steer` / `hold` / `log` delivery, per-recipient
  receipts, and dead-lettering that can be recovered with `adopt`.
- `/room`: a three-pane box over the transcript (rooms, chat, actors + state).
- Project-local profiles (prompt hint, delivery table, guards), loaded only
  for trusted projects.
- A versioned on-disk store (`STORE_SCHEMA`), host-global, never in a project.

### Coming from the pre-release

- **Leases are gone.** They had no tool action and no recorded use. A lease is a
  state document if you need one; `leases.json` in an existing store is ignored,
  not migrated.
- **Retention changed.** A room with no live actor is no longer collected after
  24 hours: it now lives out the same seven days as the age clock, then spends
  24 hours in `archive/` before deletion. An explicit close is therefore
  recoverable for a day.
- **The host CLI is gone.** `close`, `kick`, `delete` and `gc` are `RoomAPI`
  only (the box binds `c` and `k`); `reopen`, `pin` and `unpin` are tool
  actions, and state is a tool action again.
- **`/handover` is gone**, along with the `handover` action.
- **Dependencies are declared.** Before this, `package.json` declared nothing
  while the entry point imported two packages.
- **Two data-loss bugs fixed**: a clean shutdown dead-lettered undelivered mail
  (a restart now rejoins and drains it), and log compaction wrote the whole log
  as one JSON string.
- **A claim race fixed**: a contender could see a dead owner between the alias
  write and the heartbeat, giving two winners for one name.
