# Contributing

## Requirements

- Node **>= 22.19.0**, matching Pi. Tests import `.ts` directly, so on Node 22
  run them with `NODE_OPTIONS=--experimental-strip-types`; Node 23.6+ strips
  unflagged. Pi itself loads the extension through its own loader, so neither
  path needs the flag at runtime.
- No other tooling: the suite uses `node:test`, and the compiler is a dev
  dependency.

## Setup and checks

```bash
npm install        # dev dependencies only; peers come from Pi at runtime
npm run typecheck  # tsc --noEmit
npm test           # node --test tests/*.test.ts
npm run check      # typecheck, then tests
```

CI runs the same two commands on Linux and macOS, Node 22 and 24.

## Where things live

| File | Role |
| --- | --- |
| `index.ts` | Extension wiring: tool registration, overlay, watcher, lifecycle |
| `actions.ts` | The action list, the single source of truth for the surface |
| `dispatch.ts` | `room` parameters to RoomAPI calls; pi-free so it is testable |
| `store.ts` | On-disk store: envelopes, receipts, state, GC |
| `watcher.ts` | Inbox watcher and the per-room watcher manager |
| `overlay.ts` | The `/room` box, pure string rendering |
| `profile.ts`, `guards.ts` | Project-local profiles and the guard check |

## Tests

Two guards keep the docs honest, so expect them to fail when you change
behaviour:

- `tests/docs.test.ts` compares the README against the real action and parameter
  schema. If you add or remove an action, update the README in the same commit.
- `tests/overlay.test.ts` renders the box and asserts the README shows exactly
  those lines. Re-render the example instead of editing it by hand.

`tests/multiprocess.test.ts` spawns real processes; keep it deterministic and
fast, and prefer adding a scenario there over a single-process approximation when
you touch locking or delivery.

## Conventions

- Conventional-ish commit subjects (`type: summary`), one task per commit.
- The store is on-disk state other people already have: changing its shape means
  bumping the schema version and handling the older file, not silently breaking
  it.
- Keep core free of workflow vocabulary. Ticket, review and release semantics
  belong in a profile.
