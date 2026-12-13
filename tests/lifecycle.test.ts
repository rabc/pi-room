import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { RoomAPI, RoomStore } from "../room.ts";
import { writeJsonAtomic } from "../util.ts";
import { deadLetters, fixture } from "./helpers.ts";

const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;

/** Move a room's creation date back, keeping it otherwise active. */
function ageRoom(store: RoomStore, room: string, days: number) {
  const meta = store.meta(room);
  writeJsonAtomic(path.join(store.roomDir(room), "meta.json"), {
    ...meta,
    createdAt: Date.now() - days * DAY,
    lastActivityAt: Date.now(),
  });
}

describe("pi-room lifecycle", () => {
  it("archives a seven-day room, then deletes it after the retention window", () => {
    const { store, api } = fixture();
    api.send({ to: "beta", kind: "text", text: "old" });
    ageRoom(store, "default", 7);
    const t0 = Date.now();
    const actions = store.gc({ now: t0 });
    assert.ok(actions.includes("closed default"));
    assert.ok(actions.includes("archived default"));
    assert.equal(actions.includes("deleted default"), false, "the archive survives its retention window");
    assert.equal(store.rooms().length, 0);
    assert.equal(fs.readdirSync(path.join(store.root, "archive")).length, 1);

    assert.ok(store.gc({ now: t0 + 25 * HOUR }).some((action) => action.startsWith("deleted archived default")));
    assert.deepEqual(fs.readdirSync(path.join(store.root, "archive")), []);
  });

  it("keeps a pinned room past every clock", () => {
    const { store } = fixture();
    store.ensureRoom("pinned");
    ageRoom(store, "pinned", 30);
    store.pin("pinned");
    assert.deepEqual(store.gc(), []);
    assert.equal(store.meta("pinned").state, "open");
    store.unpin("pinned");
    assert.ok(store.gc().includes("closed pinned"));
  });

  it("does not let actor departures or activity reset the age clock", () => {
    const { store, api } = fixture();
    api.send({ to: "beta", kind: "text", text: "old" });
    store.leave("default", "beta");
    ageRoom(store, "default", 8);
    api.send({ to: "gamma", kind: "text", text: "recent activity" });
    const actions = store.gc();
    assert.ok(actions.includes("closed default"), "creation age still expires the room");
  });

  // A close is recoverable for a day: grace, seal, archive, then deletion once
  // retainArchivedMs has elapsed.
  it("seals after the close grace, archives, and deletes only after retention", () => {
    const { store, api } = fixture();
    api.send({ to: "beta", kind: "text", text: "bye" });
    api.close("default", "manual");
    const t0 = Date.now();

    assert.deepEqual(store.gc({ now: t0 + 30_000 }), [], "still inside the 60s grace");
    assert.equal(store.meta("default").state, "closing");

    assert.deepEqual(store.gc({ now: t0 + 90_000 }), ["sealed default", "archived default"]);
    assert.equal(fs.existsSync(path.join(store.root, "rooms", "default", "log.jsonl")), false, "moved into the archive");

    assert.ok(store.gc({ now: t0 + 90_000 + 25 * HOUR }).some((action) => action.startsWith("deleted archived default")));
    assert.deepEqual(fs.readdirSync(path.join(store.root, "archive")), []);
  });

  it("can reopen a closing room before it seals", () => {
    const { store, api } = fixture();
    api.send({ to: "beta", kind: "text", text: "hi" });
    api.close("default", "manual");
    store.gc({ now: Date.now() + 30_000 });
    assert.equal(store.meta("default").state, "closing");
    assert.equal(store.reopen("default").state, "open");
    assert.equal(store.meta("default").epoch, 2, "reopening starts a new epoch");
    assert.ok(api.history().length >= 1);
  });

  // "Nobody is watching" must not collect a room earlier than the age clock:
  // both windows are seven days, then a day of archive retention.
  it("keeps a quiet room for the seven-day window, then archives and deletes it", () => {
    const { store, api } = fixture();
    api.send({ to: "beta", kind: "text", text: "last words" });
    const t0 = Date.now();

    assert.deepEqual(store.gc({ now: t0 + 25 * HOUR }), [], "a day of silence collects nothing");
    assert.deepEqual(store.gc({ now: t0 + 6 * DAY }), [], "nor does six days");
    assert.equal(fs.existsSync(path.join(store.root, "rooms", "default")), true);

    const actions = store.gc({ now: t0 + 7 * DAY + HOUR });
    assert.ok(actions.includes("closed abandoned default"));
    assert.ok(actions.includes("archived default"));
    assert.equal(fs.existsSync(path.join(store.root, "rooms", "default")), false);
    assert.equal(fs.readdirSync(path.join(store.root, "archive")).length, 1, "the log is still recoverable");

    assert.ok(store.gc({ now: t0 + 8 * DAY + 2 * HOUR }).some((action) => action.startsWith("deleted archived default")));
  });

  it("closes a room nobody is watching any more", () => {
    const { root, store } = fixture();
    fs.writeFileSync(path.join(root, "config.json"), JSON.stringify({
      defaultRoom: "default", inboxTtlMs: 3_600_000, abandonedRoomMs: 60_000,
    }));
    store.ensureRoom("abandoned");
    store.join("abandoned", "ghost");
    writeJsonAtomic(path.join(store.roomDir("abandoned"), "meta.json"), {
      ...store.meta("abandoned"), lastActivityAt: Date.now() - 120_000,
    });
    assert.ok(store.gc().includes("closed abandoned abandoned"));
    assert.equal(store.rooms().length, 0);
  });

  it("reports a dry run without deleting anything", () => {
    const { store, api } = fixture();
    api.send({ to: "beta", kind: "text", text: "keep me" });
    const actions = store.gc({ dryRun: true, now: Date.now() + 8 * DAY });
    assert.ok(actions.length > 0);
    assert.ok(actions.every((action) => action.startsWith("would ")), actions.join(", "));
    assert.equal(store.meta("default").state, "open");
    assert.equal(store.history("default").length, 1);
  });

  it("refuses delete without an explicit confirmation", () => {
    const { store } = fixture();
    store.ensureRoom("manual");
    assert.throws(() => store.delete("manual", false), /confirm:true/);
    store.delete("manual", true);
    assert.equal(store.rooms().length, 0);
  });

  // One sweep, two actors: the one with a name keeps it, the one without is
  // removed outright. Mail is dead-lettered, never deleted with the directory.
  it("cleans a departed actor: keeps its name, dead-letters its mail", () => {
    const { store, api } = fixture();
    const named = new RoomAPI(store, { actor: "sess-named", defaultRoom: "default" });
    named.name("SwiftRaven");
    api.send({ to: "sess-named", kind: "text", text: "unread" });
    api.send({ to: "sess-anon", kind: "text", text: "unread" });
    store.depart("default", "sess-named");
    store.depart("default", "sess-anon");

    const later = Date.now() + 90 * 60_000;
    const actions = store.gc({ now: later });
    assert.ok(actions.includes("cleaned actor default/sess-named (kept name)"));
    assert.ok(actions.includes("cleaned actor default/sess-anon"));

    const namedDir = path.join(store.roomDir("default"), "actors", "sess-named");
    assert.equal(fs.existsSync(path.join(namedDir, "name.json")), true, "a name is an identity, not a cache");
    assert.equal(fs.existsSync(path.join(namedDir, "cursor.json")), false, "a returning session starts clean");
    assert.equal(fs.existsSync(path.join(store.roomDir("default"), "actors", "sess-anon")), false);
    assert.equal(deadLetters(store).length, 2, "mail is dead-lettered, not deleted with the directory");
    assert.equal(new RoomAPI(store, { actor: "sess-named", defaultRoom: "default" }).displayName(), "SwiftRaven");
  });

  it("treats an actor whose session vanished as gone, then cleans it up", () => {
    const { root, store } = fixture();
    fs.writeFileSync(path.join(root, "config.json"), JSON.stringify({
      defaultRoom: "default", inboxTtlMs: 3_600_000, staleActorMs: 60_000,
    }));
    store.ensureRoom("default");
    store.join("default", "ghost");
    store.touch("default", "ghost");
    const later = Date.now() + 2 * 60_000;
    assert.ok(store.gc({ now: later }).includes("left stale actor default/ghost"));
    assert.ok(store.cursor("default", "ghost").leftAt);
    assert.ok(store.gc({ now: later + 2 * HOUR }).includes("cleaned actor default/ghost"));
    assert.equal(fs.existsSync(path.join(store.roomDir("default"), "actors", "ghost")), false);
  });

  it("removes watcher-created inboxes that never participated", () => {
    const { store } = fixture();
    store.ensureRoom("default");
    store.join("default", "phantom");
    assert.ok(store.gc().includes("removed idle inbox default/phantom"));
    assert.equal(fs.existsSync(path.join(store.roomDir("default"), "actors", "phantom")), false);
  });

  it("stamps the store schema and refuses a room from a newer build", () => {
    const { store } = fixture();
    store.ensureRoom("mine");
    assert.equal(store.meta("mine").schema, 1, "new rooms are stamped");
    const onDisk = JSON.parse(fs.readFileSync(path.join(store.roomDir("mine"), "meta.json"), "utf8")) as { schema?: number };
    assert.equal(onDisk.schema, 1, "the stamp is persisted, not synthesized");

    // A store written before versioning has no field and is read as schema 1.
    store.ensureRoom("legacy");
    const legacyFile = path.join(store.roomDir("legacy"), "meta.json");
    const legacy = JSON.parse(fs.readFileSync(legacyFile, "utf8")) as Record<string, unknown>;
    delete legacy.schema;
    writeJsonAtomic(legacyFile, legacy);
    assert.equal(store.meta("legacy").schema, 1);

    // A room from a newer build is refused when addressed directly...
    store.ensureRoom("future");
    writeJsonAtomic(path.join(store.roomDir("future"), "meta.json"), { ...store.meta("future"), schema: 999 });
    assert.throws(() => store.meta("future"), /newer pi-room \(store schema 999/);
    assert.throws(() => store.ensureRoom("future"), /newer pi-room/);

    // ...and left completely alone by GC, which must not archive or delete it.
    assert.doesNotThrow(() => store.gc({ dryRun: true }));
    assert.doesNotThrow(() => store.gc({ now: Date.now() + 30 * DAY }));
    assert.equal(fs.existsSync(path.join(store.roomDir("future"), "meta.json")), true, "a newer room is untouched");
    assert.ok(store.rooms().every((room) => room.id !== "future"), "and invisible to room listings");
    assert.equal(store.meta("legacy").state, "open", "older rooms still work");
  });

  it("creates the room when an actor claims a name in it", () => {
    const { store } = fixture();
    store.claim("fresh", "lead", "alpha");
    store.setName("fresh", "alpha", "Lead");
    assert.deepEqual(store.rooms().map((room) => room.id), ["fresh"]);
  });

  it("keeps an orphan room directory that still holds data", () => {
    const { store } = fixture();
    const orphan = path.join(store.roomsDir, "data-orphan");
    fs.mkdirSync(path.join(orphan, "actors", "x"), { recursive: true });
    fs.writeFileSync(path.join(orphan, "actors", "x", "alias.json"), "{}");
    const old = (Date.now() - 2 * HOUR) / 1000;
    fs.utimesSync(orphan, old, old);
    const actions = store.gc();
    assert.ok(!actions.includes("removed orphan room data-orphan"));
    assert.ok(fs.existsSync(orphan));
  });

  it("removes room directories that never got a meta.json", () => {
    const { store } = fixture();
    const orphan = path.join(store.roomsDir, "half-created");
    fs.mkdirSync(path.join(orphan, "actors", "x"), { recursive: true });
    const old = (Date.now() - 2 * HOUR) / 1000;
    fs.utimesSync(orphan, old, old);
    assert.ok(store.gc().includes("removed orphan room half-created"));
    assert.equal(fs.existsSync(orphan), false);
  });
});
