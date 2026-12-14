---
name: pi-room
description: Coordinate with other Pi agents through the pi-room extension. Use when sending work to another agent, asking for and replying to an answer, checking unread room mail or the /room overlay, claiming an agent name, recovering stranded messages, committing versioned state, or loading a project-local room profile with its guards.
---

# pi-room

`pi-room` is the durable handoff layer between agent sessions. It carries
opaque envelopes with receipts; workflow meaning comes from a project-local
profile. Do not paste a handoff into another tab's prompt — send a room message.

## 1. Know who you are

```text
room action=identity
```

It returns `actor`, `name`, `room`, `aliases`, and the loaded profile.

- `actor` is the opaque routing id (usually the session id). Never infer it
  from a tab label, cwd, or role.
- `name` is the display name. Set it with `room action=name name=SwiftRaven`;
  it is stored in the room and survives a restart.
- Names and aliases are stored **per room**. Pass `room=<room>` (or run with
  `PI_ROOM=<room>`) when you are not already in that room, otherwise the write
  lands in the session's current room or in `defaultRoom`:

  ```text
  room action=name  name=potato room=potato
  room action=claim name=potato room=potato
  ```

  A name set in one room does not follow the actor into another; elsewhere it
  falls back to the auto-name.
- Aliases are routing addresses. If others should send `to=lead`, claim it
  with `room action=claim name=lead`. A claim is atomic
  while its owner heartbeats (the watcher does every 60s); 15 minutes of
  silence frees the name, so a killed tab cannot hold it. Sending to a name
  nobody claimed creates a bare inbox that is listed as a separate actor (not
  as an alias of your session) — that is the number one reason mail "disappears".

Unnamed UUID actors get a stable auto-name (`SwiftOtter`, `QuietRaven`) derived
from the full actor id. `lead` and `test-agent` are short inbox names and show
as-is.

## 2. Check the room before acting

```text
room action=status
room action=history room=<room> limit=20
/room
```

`/room` opens a bordered box with three panes: rooms, chat, and
actors plus state. `Esc`/`Enter`/`q` close it, `tab` cycles panes, `↑↓`
moves inside the focused pane, `[`/`]` switch rooms, `r` refreshes, `c` closes
the room, `o` reopens it while the close grace is still running, `p` toggles the
pin and `k` kicks the selected actor. With less than 60 columns of content, or
no rooms to list, the panes stack into one column.
The footer shows `room: N unread · you=<name>`.

`status` also answers "where is my mail":

- `addresses`: every inbox you receive at — your actor id plus claimed names.
  If a name you are addressed by is not here, claim it.
- `forYou`: the message ids waiting for one of those addresses. This is the
  shortest path from "unread" to "which message".

`status.receipts` separates (all counts are per recipient):

- `pending`: delivered to a live inbox, not injected — the real unread count.
- `queued`: those message ids and the inboxes still holding them.
- `undeliverable`: broadcast to a room with no other members; not unread.
- `injected`, `acked`, `deadLettered`: terminal/audit counts.

## 3. Messaging rules

```text
room action=send to=<actor|name> kind=<verb> text="..." labels={...} data={...}
room action=send text="..."            # no `to`: broadcast; no kind: text
room action=ask to=<actor> kind=question text="..." timeoutMs=30000
room action=reply messageId=<id> kind=answer text="..."
room action=ack messageId=<id>
```

- `send` defaults `to` to the room and `kind` to `text`. Its result includes
  `to`, `kind` and `deliveredTo`; an empty `deliveredTo` means nobody heard it,
  so address someone (`to=<name>`) or check that they have joined.

- Always `reply` using the exact `messageId`. Never infer the target from cwd,
  role, or prose.
- `expectsReply` produces a `replyTo` hint; answer it with `room action=reply`.
- `ack` means **injected into the transcript**, not acted on. It defaults to
  the `injected` receipt and clears the message from `pending`/`forYou` for
  your addresses.
- Delivery policies: `steer` injects immediately; `hold` waits until no human
  prompt is pending; `log` enters context without triggering a turn. A profile
  may set a default per `kind`.
- `kind`, `labels`, and `data` are opaque to core. Do not invent core event
  names for a workflow; use the profile's vocabulary.

## 4. Recover stranded mail

If a tab shows unread but the agent never saw the message:

1. `room action=identity` — check whether the tab claimed the name the sender
   used.
2. `room action=claim name=<alias>` — this makes that inbox watched and drains
   what is already there.
3. For a message already stranded in an unclaimed inbox, a released alias, or
   dead letters:

   ```text
   room action=adopt messageId=<id>
   ```

4. `room action=status` afterwards; `pending` should drop and `injected` rise.

Never delete an inbox or dead-letter file to "fix" this. Removing a worktree
does not remove room files, and actor departures do not reset the room clock.

## 5. State and guards

State documents are versioned and each write is a **compare-and-swap** (CAS):
you send the revision you read, and the write is refused if the document moved
since. That is what makes them safe to share between sessions.

```text
room action=state_get    key=<key>
room action=state_commit key=<key> expectedRevision=<n> value={...}
```

Read before you commit: a stale `expectedRevision` is rejected with the current
revision (`CAS conflict for <key>: expected 2, found 3`), so re-read and retry
with the revision you just saw. `expectedRevision=0` creates the document.

A profile's guards run on your own tool calls and can block one with a reason
derived from that state, e.g. `task_close` requires a verified task. If a tool
call is blocked, advance the named state doc instead of bypassing the guard.

## 6. Profiles

A project-local profile lives at `<project>/.pi/room/profile.ts` (or `profile.js`).
It declares `name`, `promptHint`, optional `guards` and `delivery`. Core ships
with no workflow vocabulary.

A profile loads automatically at session start for a trusted project; there is
no tool action to load one, and no tool parameter can override the trust check.
A second profile needs no core change.

## 7. Lifecycle

GC deletes room files. It runs at session start and hourly while a Pi session is
open, never without one. A room lives out a seven-day clock either way: with a
live actor it closes at `maxAgeMs` (7 days by age); with **no live actor** it
closes as `abandoned` after seven days without a message (`abandonedRoomMs`).
Closing is the start of the end, not the end: 60 seconds of grace, then archive,
then deletion once the archive has been retained for `retainArchivedMs` (24h).
Pinned rooms are skipped, and a pin can be given an expiry.

```text
room action=reopen                   # undo a close while the 60s grace runs
room action=pin until=<unix ms>      # skip GC until then; omit until to pin for good
room action=unpin
```

A close is not final for 60s: `reopen` returns the room to `open` and starts a
new epoch, and after the seal it is refused (`Room <room> is sealed, expected
closing`). `delete`, `kick`, `close` and `gc` have no tool action; the box can
close (`c`) and kick (`k`), and GC runs on its own timer.

Assume the log is temporary: once a room is closed and the 60s grace passes, the
next sweep archives and deletes it. Finish work before closing a room, or pin it
if the room has to outlive the clock.

Leaving is not losing: on shutdown your inbox is kept, so a restart rejoins the
room and drains mail that arrived while you were down. Mail is dead-lettered
only on a kick or a room seal, or by the sweep when nobody came back for the
configured TTL — and then it is `adopt`-able, never deleted.

## Common mistakes

- Sending `to=lead` when `lead` is only a tab label and nobody claimed it. Your
  `status.addresses` is the authoritative list of names that reach you.
- Broadcasting with `to=room` into a room where nobody else has joined and
  wondering why `deliveredTo` is empty: each participant must have spoken or
  claimed a name first.
- Naming or claiming a name without `room=<room>` while your session is in a
  different room: names and aliases are per-room, so the other room keeps
  showing your auto-name.
- Treating `undeliverable` as unread.
- Assuming `ack` means the work was done.
- Using a partial message id for `reply` or `adopt`.
- Writing a workflow event name into core instead of a profile.

## Installing this skill locally

Pi loads skills from `~/.pi/agent/skills/<name>/SKILL.md`. To use the copy in
this repository instead of a duplicate, link it:

```bash
ln -sfn "$PWD/skills/pi-room" ~/.pi/agent/skills/pi-room
```

Keeping one copy matters: this file is checked against the tool schema by
`tests/docs.test.ts`, and a hand-maintained duplicate drifts silently.
