# pi-room

[![ci](https://github.com/rabc/pi-room/actions/workflows/ci.yml/badge.svg)](https://github.com/rabc/pi-room/actions/workflows/ci.yml)

> **Alpha.** Expect breaking changes. The messaging surface is the part that has
> been used in anger; profiles, state and lifecycle are marked experimental in
> [Stability](#stability).

A generic, reusable agent room for Pi sessions. It gives any set of sessions one
durable, addressable channel: typed envelopes, read receipts, revisioned state,
delivery policies and guard hooks.

## What you get

- `room` tool with the messaging surface: `identity`, `name`, `status`, `send`,
  `ask`, `reply`, `ack`, `history`, `claim`, `release`, `adopt`, `rooms`,
  plus versioned state (`state_get`, `state_commit`) so a profile's guards can
  be advanced from the transcript.
- `/room` — opens a bordered box with rooms, chat, actors and state.
  `Esc`/`Enter`/`q` closes, `tab` cycles panes, `↑↓` moves inside the focused
  pane, `[`/`]` switch rooms, `r` refreshes, `c` closes the room, `o` reopens a
  closing one and `p` pins it. The status bar stays compact:
  `room: N unread · you=<name>`.
- Host-side inbox watcher: `fs.watch` plus polling fallback, injects mail with
  `pi.sendMessage(..., deliverAs: "steer" | "followUp")`.
- Tests covering delivery, receipts, claims, lifecycle and the trust boundary.

## Install

Clone into the extensions directory so Pi discovers it automatically:

```bash
git clone git@github.com:rabc/pi-room.git ~/.pi/agent/extensions/pi-room
```

`package.json` declares `./index.ts` as its Pi extension. Install the peers with
`npm install` only if you want to run the tests or typecheck; Pi provides them at
runtime.

Environment:

| Variable | Meaning |
| --- | --- |
| `PI_ROOM_DIR` | Override the host store root (default `$PI_CODING_AGENT_DIR/room` or `~/.pi/agent/room`). |
| `PI_ROOM` | Default room for a session. Falls back to `config.json`'s `defaultRoom`, then to the last room this session used. |

Nothing else is configured by the environment. A display name and the names you
claim are stored per room and read back on restart, so they are set once with
`room action=name` and `room action=claim` rather than on every launch. Identity
is always the session id: two sessions sharing one actor would share an inbox, a
cursor and a claim.

Room files never live in a project or a worktree: the store is host-global.
Everything the extension does runs host-side, so the watcher keeps working when
built-in tools are routed into a sandbox.

## Core envelope

```ts
interface Envelope {
  id: string;              // uuid + idempotency key
  schema: 1;
  room: string;
  thread?: string;
  from: string;
  to: string | "room";
  ts: number;
  kind: string;            // opaque to core
  text?: string;
  data?: unknown;          // opaque JSON
  labels?: Record<string, string>;
  replyTo?: string; supersedes?: string; retryOf?: string;
  expectsReply?: boolean; ttlMs?: number;
  delivery?: "steer" | "hold" | "log";
}
```

Core kinds are `text`, `question`, `answer`, `status`, `ack`, `error` and
`presence`. Any other lowercase token passes through, because a profile maps
kinds to delivery policies and a new profile must not need a core change —
`room action=identity` lists the kinds the loaded profile knows. `kind` defaults
to `text`, and must look like a token (`^[a-z][a-z0-9_.-]{0,31}$`); anything else
is rejected rather than logged as an unroutable envelope. `expectsReply`, `replyTo`, `supersedes` and `retryOf` are the only
core reply semantics. A profile's `delivery` table supplies a default `delivery`
per kind.

Example tool calls:

```text
room action=identity             # actor, addresses, room, profile
room action=name name=SwiftRaven # set this client's display name
room action=status               # unread, addresses, "forYou" message ids
room action=send to=worker-1 kind=artifact text="implemented" labels={"ref":"ABC-42","phase":"implemented"} data={"commits":["abc123"]}
room action=send to=room kind=status text="review requested" delivery=hold
room action=send text="broadcast; kind defaults to text"
room action=ask to=lead kind=question text="ready to merge?" timeoutMs=30000
room action=reply messageId=<id> kind=answer text="commit abc123"
room action=ack messageId=<id>
```

## Store layout

```text
~/.pi/agent/room/
  config.json                defaultRoom, inboxTtlMs
  gc.lock                    pid + timestamp, stale after 5 min
  rooms/<room>/
    meta.json                schema, createdAt, epoch, state, policy
    log.jsonl                append-only envelopes (locked, compactable)
    state.json               revisioned docs
    receipts.json            sent / delivered / injected / acked
    actors/<actor>/inbox/<id>.json
    actors/<actor>/cursor.json
    dead-letter/
  archive/<room>-<timestamp>/
```

`meta.json` carries a `schema` version (`STORE_SCHEMA` in `types.ts`). A room
written by a newer build is refused with an explicit error rather than half-read,
and GC leaves it untouched; rooms written before versioning read as schema 1.

Writes use temp files plus atomic rename and per-file locks.

State commits are **compare-and-swap** (CAS): each document carries a `revision`,
and a write must state the revision it read. If the document moved in the
meantime the write is rejected and the current revision is returned, so two
agents reading revision 2 and both writing cannot silently erase each other —
the loser is told to re-read. GC is elected with `gc.lock`, triggered at session
start and hourly.

## Profiles

A profile is declarative project code at `<project>/.pi/room/<name>.ts`
(default `profile.ts`). It is executed only for trusted projects and is cached
by mtime. Core ships with no workflow vocabulary.

```ts
// .pi/room/profile.ts
export default {
  name: "task-flow",
  promptHint: "Tasks move queued -> in_progress -> in_review -> verified -> done.",
  guards: [{
    tool: "task_close",
    allowWhen: { key: "task/ABC-42", values: ["verified"] },
    reason: "Verify the task before closing it",
  }],
  delivery: [{ kind: "artifact", policy: "hold" }],
};
```

`guards[].allowWhen.key` names a state document; `${field}` placeholders are
resolved from the tool input (`${ref}` for `task_close`, `${name}` for a
resource removal). Permitted values are its
`status`/`state`/`phase` (or its whole string value). A blocked tool returns the
profile's own reason. The guard is advanced by committing the state document it
names; no core edit is needed for a second profile.

## Room box and client name

`/room` opens a boxed overlay over the transcript. It reads the room and can
change it from the keyboard: `c` close, `o` reopen, `p` pin, `k` kick.
The title shows only this session's current room. Without `PI_ROOM` and before
any room call, it says `room (no active room)` instead of assuming `default`.
Passing `room=<name>` to a room tool, or receiving injected mail in a room,
selects it for the session. On reload, the most recently active room where
this actor sent or received mail is restored automatically.

```text
╭───────────────────────────────────────────── room/test-room-2 ─────────────────────────────────────────────╮
│ROOMS                 │you: SwiftRaven (you) · lead · 01a1f069           │ACTORS 1/2                        │
│> test-room-2         │room: open · task-flow · 7d · 1 unread · 4/5 in   │● SwiftRaven (you) · 1 · as lead  │
│  design-review       │                                                  │○ test-agent · 0 · left 1h ago    │
│                      │CHAT                                              │                                  │
│                      │  22:14 SwiftRaven → test-agent · question        │STATE                             │
│                      │      Is ABC-42 ready to merge?                   │ABC-42@3 · lead · status=verified │
│                      │  22:16 test-agent → SwiftRaven · answer          │                                  │
│                      │      Yes: commit abc123, checks green.           │                                  │
│                      │      ↳ m1                                        │                                  │
│                      │● 22:22 test-agent → SwiftRaven · artifact        │                                  │
│                      │      Pushed the fix and a regression test.       │                                  │
│                      │  22:27 SwiftRaven → room · status                │                                  │
│                      │      Merged abc123.                              │                                  │
│                      │                                                  │                                  │
│                      │                                                  │                                  │
│                      │                                                  │                                  │
│                      │                                                  │                                  │
│                      │                                                  │                                  │
├────────────────────────────────────────────────────────────────────────────────────────────────────────────┤
│ Esc/q close · ↑↓ room · tab chat · [ ] rooms · r refresh · c close · o reopen · p pin                      │
╰────────────────────────────────────────────────────────────────────────────────────────────────────────────╯
```

Three panes: rooms, then identity plus chat, then actors and state.
`tab` cycles which pane the arrows drive, `[` and `]` switch rooms, `r` reloads,
`c` closes the room and `k` kicks the selected actor. `o` undoes a close while
the 60s grace is still running, and `p` toggles the pin that keeps GC off the
room. Below 60 columns it collapses to a single column with the same content.

The ACTORS pane lists only actors with messages, mail or an alias in the
current room (plus you); stale inbox directories stay visible in
`status.inboxes` but are not shown in the box.

`you:` is the display name, with any claimed aliases and a short id next to it.
Unnamed UUID actors get a stable auto-name (e.g. `SwiftRaven`) until they set
one with `room action=name name=...`; `room action=identity` reports it. The name
is stored in the room, so it survives a restart. The same name appears
in the footer, in injected messages (`SwiftRaven (01a1f069) · kind`) and in the
chat feed, while routing still uses the opaque actor id.

## Names, claims and adopting stranded mail

An actor is an opaque id, and a fresh session claims its session UUID. Mail sent
to `to=lead` therefore lands in an inbox named `lead` that no session watches:
it is delivered, but nothing surfaces it in a transcript. That is the usual
cause of "the room shows mail the agent never saw".

Claim the name a session is known by and that inbox is watched (and drained) as
if it were your own:

```text
room action=claim name=lead
room action=identity                 # actor, aliases, room
room action=release name=lead
```

A claim is protected for as long as its owner keeps heartbeating (the watcher
does that every 60s); 15 minutes of silence frees the name, so a killed tab
cannot hold it until the 24h sweep. To pull a message that is already stranded
in an unclaimed inbox, an alias you released, or the dead-letter pile:

```text
room action=adopt messageId=<id>     # `id` works too
```

`room action=status` reports `addresses` (every inbox you receive at: your actor
id plus claimed names), `forYou` (message ids waiting for one of them), and the
receipt counters: `receipts.pending` (delivered, not injected), `receipts.queued`
with message ids and the inboxes still holding them, `receipts.undeliverable`
(broadcast to a room where nobody else was a member) and `receipts.deadLettered`.

Status is built in a single pass over the room's inboxes. It is cheap enough to
call on a timer (about 4ms on a 40-actor fixture, where the previous per-actor
scans cost ~53ms); the extension's own status bar uses a narrower view still and
refreshes every 5s, only when the text changes.

Receipts are tracked **per recipient**. A broadcast that reaches nine live
sessions and one departed actor stays `pending` for the nine; only the departed
entry is dead-lettered, so one absent member cannot hide the message from
`pending` for everybody else.

## Delivery and receipts

- `steer` — inject immediately.
- `hold` — keep the inbox file until the actor has no pending human prompt
  (`ctx.isIdle()` and no pending messages), then deliver as a follow-up.
- `log` — add to the transcript/context without triggering a turn.

The watcher tracks the last 1000 message ids per actor. A duplicate id is
acked and deleted, never injected twice.

`ack` from an agent defaults to the `injected` receipt, because claiming a
message means it is in this session's context; `store.ack(..., "acked")` records
the weaker timestamp. Either way the ids are deduplicated, so acking twice is a
no-op.

On `session_shutdown` the actor is marked `left`, but its **inbox is left in
place**: a restart rejoins the room and drains whatever
arrived while the session was down. Undelivered mail is dead-lettered only when
nobody is coming back — a kick, a room seal, or the sweep after the configured
TTL. The sweep dead-letters before it removes a departed actor's directory, so
a message is never deleted along with the scaffolding.

## Garbage collection

GC is the only thing that deletes room files. It runs **at every session start
and hourly while a Pi session is open** — never on shutdown, and not at all if
no Pi session has run, since there is no daemon or cron job. Sweeps are elected
with `gc.lock` (stale after 5 minutes); a second sweep waits up to 5 seconds,
then gives up quietly.

Two independent clocks decide a room's fate:

| Trigger | Default | Sweep actions |
| --- | --- | --- |
| Age since creation | 7d (`maxAgeMs`) | close → seal → archive; delete after retention |
| No live actor and idle | 7d (`abandonedRoomMs`) | same, and never sooner than the age clock |
| Opt-in idle TTL | off (`maxIdleMs`) | same |
| Explicit close (`/room`, `c`) | 60s grace (`graceMs`) | seal → archive; delete after retention |
| Archive retention | 24h (`retainArchivedMs`) | delete the archived room |
| Pinned | — | skipped by every clock; `pinUntil` lets the pin lapse |

A *live actor* is one that has heartbeated within `staleActorMs` (24h). The
watcher heartbeats every 60s, so the age clock only reaches 7 days while somebody
is actually in the room. Verified against the sweep:

```text
t+25h  quiet room        -> (nothing)
t+6d   quiet room        -> (nothing)
t+7d   quiet room        -> closed abandoned · sealed · archived   (log kept in archive/)
t+8d   archived room     -> deleted archived
t+30s  explicit close    -> (still in the 60s grace)
t+90s  explicit close    -> sealed · archived                       (log kept in archive/)
```

So a room lives for its seven-day window whether or not anyone is watching, then
spends a day in `archive/` before the files go. A deliberate close follows the
same path one grace period later, which means an accidental `/room` + `c` costs
you a day, not the log.

### What gets removed, in order

1. **Room** — on seal, `rooms/<room>` is renamed to `archive/<room>-<timestamp>`.
   Nothing is lost at this step.
2. **Archive** — deleted once `retainArchivedMs` (default `24h`) has elapsed.
   The archive is a real window: `archive/<room>-<timestamp>/` still holds the
   log, receipts and dead letters until then.
3. **Actor directory** — three separate rules:
   - no heartbeat for `staleActorMs` (24h) → marked left, undelivered mail
     dead-lettered;
   - departed for `inboxTtlMs` (1h) → inbox and cursor dropped, remaining mail
     dead-lettered, **`name.json` kept** so the identity survives;
   - empty inbox with no cursor, name, alias or mail → removed as scaffolding.
4. **Orphan room directory** — no `meta.json` and no files, older than
   `inboxTtlMs` → removed.

### What GC never deletes

- `dead-letter/` inside a live room: entries stay until the room itself goes.
- `log.jsonl`: never pruned. `send()` compacts it once it exceeds `maxLogBytes`
  (5 MB), keeping the last `compactKeepLast` (500) envelopes plus one `compact`
  summary envelope. Below 5 MB it simply grows.

### Overrides

Per-room policy lives in `meta.json` (`graceMs`, `maxAgeMs`, `maxIdleMs`,
`retainArchivedMs`, `pinned`, `pinUntil`, `maxLogBytes`, `compactKeepLast`,
`redactLabels`). Host-wide knobs live in `config.json`: `defaultRoom`,
`inboxTtlMs`, and — if you add them — `staleActorMs`, `abandonedRoomMs`,
`aliasStaleMs`. To see what a sweep would do without touching anything:

```ts
const actions = new RoomStore().gc({ dryRun: true });
```

## Stability

| Surface | Status |
| --- | --- |
| `send`, `ask`, `reply`, `ack`, `history`, `status`, `identity`, `name`, `claim`, `release`, `adopt`, `rooms` | stable |
| Inbox watcher, delivery policies, addressing and dead-letter recovery, the `/room` box | stable |
| `state_get`, `state_commit` and project profiles (`promptHint`, `delivery`, `guards`) | experimental — tested, but driven by almost nobody yet, so the shape may change |
| `reopen`, `pin`, `unpin`, and the box's `o`/`p` keys | experimental — new, so the shape may still change |
| Lifecycle (`close`, `kick`, `gc`, `delete`) | experimental, reachable only through `RoomAPI` (plus `c` and `k` in the box) |

Resource leases were removed in 0.1.0-alpha: they had no tool action and no
recorded use, and a lease is expressible as a state document. A `leases.json`
left by an older build is ignored rather than migrated; CHANGELOG.md lists every
removal and the reasoning.

## The agent contract

`skills/pi-room/SKILL.md` is what a Pi agent reads: identity, addressing,
messaging rules, recovery, state and lifecycle. It ships in the repository and is
checked against the tool schema by the docs test, so link it rather than copying
it:

```bash
ln -sfn "$PWD/skills/pi-room" ~/.pi/agent/skills/pi-room
```

## Trust model

The short version: one user, one machine, no authentication. See
[SECURITY.md](SECURITY.md) for the full model and its limits, and
[CONTRIBUTING.md](CONTRIBUTING.md) for the dev setup.


- A profile is project code. It is imported only when Pi reports the project as
  trusted (`ctx.isProjectTrusted()`); there is no tool parameter that can
  override that. Profiles load automatically at session start, and only then.
- `guards` run on every tool call and block with the profile's own reason.
  Because Pi fails closed on a `tool_call` handler error, a broken profile
  blocks tools instead of silently allowing them.
- Room files live on the host in `PI_ROOM_DIR` (default `~/.pi/agent/room`),
  never in a worktree or a project.
- Redaction of `token`, `secret`, `password`, `authorization` and `credential`
  labels applies to archive snapshots.
- Deleting a room is not a tool action. `RoomAPI.delete(room, confirm)` requires
  `confirm: true` explicitly, and GC retires rooms on its own timer. The extension
  offers the reversible lifecycle only: `close`/`reopen` and `pin`/`unpin`, from
  the box (`c`, `o`, `p`) or as tool actions.

## State documents

State documents are how a profile's guards learn that a step is done. They are
versioned, and every write is a compare-and-swap on that version:

```text
room action=state_get    key=ABC-42
{ "key": "ABC-42", "revision": 2, "value": { "status": "in_progress" } }

room action=state_commit key=ABC-42 expectedRevision=2 value={"status":"verified"}
{ "key": "ABC-42", "revision": 3, ... }        # accepted: it was still revision 2

room action=state_commit key=ABC-42 expectedRevision=2 value={"status":"done"}
room failed: CAS conflict for ABC-42: expected 2, found 3
```

`expectedRevision=0` means "this document should not exist yet", so creating one
is race-safe too. Because a stale write is rejected rather than applied, a
guard can never act on a state it did not actually observe.

`reopen`, `pin` and `unpin` are tool actions:

```text
room action=reopen                      # undo a close while the 60s grace runs
room action=pin until=1767225600000     # skip GC until that timestamp
room action=pin                         # pin indefinitely
room action=unpin
```

`pin` returns the room's meta, so `policy.pinned` and `policy.pinUntil` are the
confirmation. `delete`, `kick`, `close` and `gc` stay on `RoomAPI`: the box can
close (`c`) and kick (`k`), deleting needs `confirm: true` from code, and GC runs
on its own timer.

## Embedding

`RoomAPI` and `RoomStore` are the same objects the tool uses, so a script or a
test can drive a room directly:

```ts
const store = new RoomStore();          // or new RoomStore("/tmp/room")
const api = new RoomAPI(store, { actor: "worker-1", defaultRoom: "demo" });
api.send({ text: "broadcast; kind defaults to text" });
api.status();
```

## Tests

```bash
npm test          # node:test
npm run check     # syntax + tests
```

Coverage includes the action dispatch and its defaults, duplicate ids, dead and
departed actors, per-recipient receipts, CAS conflicts, path-shaped actor and
room names, log compaction, the GC timings quoted above, the rendered box in
this README, a second profile without core changes, and all three delivery
policies.
