# Security and trust model

pi-room is a local transport between agent sessions that run as **one user on
one machine**. It has no authentication, no encryption and no multi-user story.
Read this before putting the store anywhere shared.

## Access control

- The store lives on the host at `PI_ROOM_DIR` (default `~/.pi/agent/room`) and
  is protected by ordinary filesystem permissions. Anyone who can read the
  directory can read every message; anyone who can write it can send as anyone.
- `Envelope.from` is a claim, not an identity. There is no signature and no
  token. Treat a room as trusted only when every process that can write the
  store is a process you would trust with your shell.
- Do not put the store on a network share, in a synced folder, or on a machine
  with other users. A shared volume makes impersonation, kicking and room
  deletion trivial.

## Project code

- A room profile (`<project>/.pi/room/profile.ts`) is executed as code. It loads
  only when Pi reports the project trusted (`ctx.isProjectTrusted()`), and there
  is no tool parameter that overrides that check. Do not trust a project you
  have not read.
- `guards` are advisory. They block Pi tool calls with a reason; they cannot stop
  a shell command, an editor, or any other process from doing the same thing.
  A guard is a workflow check, not a sandbox.

## Data handling

- Messages, labels and state documents are stored as plain JSON on disk.
  Redaction (`token`, `secret`, `password`, `authorization`, `credential` label
  keys) applies to archive snapshots only; it is not a guarantee about the live
  room.
- Dead-lettered mail stays recoverable with `room action=adopt` until the room
  itself is deleted.
- Garbage collection deletes rooms on a timer: a room with no live actor goes
  about 24h after its last message, and an explicitly closed room is deleted one
  sweep past the 60s grace period. See the README's Garbage collection section
  for the exact windows. Do not treat a room as an audit log.

## Reporting

Open an issue for anything that lets a process write outside the store, escape
the trust check above, or make one session receive another session's mail. For a
suspected vulnerability, report privately first rather than opening a public
issue with a working exploit.
