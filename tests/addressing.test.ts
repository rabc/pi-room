import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { RoomAPI } from "../room.ts";
import { writeJsonAtomic } from "../util.ts";
import { deadLetters, fixture, messenger, watcher } from "./helpers.ts";

describe("pi-room addressing and unread accounting", () => {
  it("recovers the most recently active room after a reload", () => {
    const { store, api } = fixture();
    api.send({ to: "beta", kind: "text", text: "older" });
    const other = new RoomAPI(store, { actor: "alpha", defaultRoom: "test-room-3" });
    other.send({ to: "beta", kind: "text", text: "newer" });
    const now = Date.now();
    writeJsonAtomic(`${store.roomDir("default")}/meta.json`, { ...store.meta("default"), lastActivityAt: now - 10_000 });
    writeJsonAtomic(`${store.roomDir("test-room-3")}/meta.json`, { ...store.meta("test-room-3"), lastActivityAt: now });
    assert.equal(store.recentRoomFor("alpha"), "test-room-3");
    assert.equal(store.recentRoomFor("beta"), "test-room-3");
    assert.equal(store.recentRoomFor("nobody"), undefined);
  });

  it("names the current client independently of its opaque actor id", () => {
    const { store, api } = fixture();
    const me = new RoomAPI(store, { actor: "session-uuid-123" });
    assert.match(me.displayName(), /^session/);
    me.claim("lead");
    assert.equal(me.displayName(), "lead");
    assert.equal(me.name("SwiftRaven"), "SwiftRaven");
    assert.equal(me.displayName(), "SwiftRaven");
    assert.equal(api.nameOf("session-uuid-123"), "SwiftRaven");
    assert.equal(api.nameOf("test-agent"), "test-agent");
  });

  it("gives an unnamed UUID actor a stable friendly name", () => {
    const { store } = fixture();
    const id = "01a1f069-532f-77e3-8687-75d46f0fa890";
    const name = store.nameOf("default", id);
    assert.match(name, /^[A-Z][a-z]+[A-Z][a-z]+$/);
    assert.equal(store.nameOf("default", id), name);
    store.setName("default", id, "ChosenName");
    assert.equal(store.nameOf("default", id), "ChosenName");
  });

  // Receipt accounting: `pending` means delivered somewhere and not injected
  // there, per recipient, and `forYou` narrows it to this client's addresses.
  it("counts unread per recipient, separates undeliverable, and lists your own ids", () => {
    const { store, api } = fixture();
    const me = new RoomAPI(store, { actor: "session-uuid-1" });

    api.send({ to: "room", kind: "handover", text: "nobody else here" });
    assert.equal(api.status().receipts.pending, 0, "a broadcast nobody received is not unread");
    assert.equal(api.status().receipts.undeliverable, 1);

    me.claim("lead");
    api.send({ to: "lead", kind: "question", text: "which commit?" });
    const status = me.status();
    assert.equal(status.receipts.pending, 1);
    assert.deepEqual(status.addresses, ["session-uuid-1", "lead"], "you receive at your id and your claimed names");
    assert.equal(status.forYou.length, 1, "forYou is the same message, addressed to you");
    assert.deepEqual(status.receipts.queued[0]?.deliveredTo, ["lead"]);

    assert.equal(watcher(store, "session-uuid-1", { inbox: "lead" }).drain(), 1);
    assert.equal(me.status().receipts.pending, 0, "injection clears unread");
    assert.equal(me.status().receipts.injected, 1);
  });

  it("keeps a broadcast pending for the live recipients when one has departed", () => {
    const { store, api } = fixture();
    store.join("default", "beta");
    store.join("default", "gamma");
    // Participation comes from the log, so both must speak once.
    new RoomAPI(store, { actor: "beta" }).send({ to: "room", kind: "text", text: "hello" });
    new RoomAPI(store, { actor: "gamma" }).send({ to: "room", kind: "text", text: "hello" });

    const beta = watcher(store, "beta");
    beta.drain();
    const before = api.status().receipts.pending;
    store.leave("default", "gamma");

    const sentEnv = api.send({ to: "room", kind: "text", text: "broadcast" });
    const status = api.status();
    assert.equal(status.receipts.pending, before + 1, "the live recipient still counts as unread");
    assert.deepEqual(status.receipts.queued.find((entry) => entry.id === sentEnv.id)?.deliveredTo, ["beta"]);
    assert.equal(status.receipts.deadLettered, 1, "only the departed recipient is dead-lettered");
    const receipt = store.receipts("default").find((entry) => entry.id === sentEnv.id);
    assert.equal(receipt?.deliveredTo.length, 1);
    assert.ok(receipt?.deadLetteredAt, "the dead letter stays in the audit trail");

    beta.drain();
    assert.equal(api.status().receipts.queued.some((entry) => entry.id === sentEnv.id), false);
    assert.equal(api.status().receipts.pending, before);
  });

  it("routes mail to a claimed name into the claiming session's transcript", () => {
    const { store, api } = fixture();
    const { sent, messenger: sink } = messenger();
    const agent = new RoomAPI(store, { actor: "session-uuid-123" });
    agent.claim("lead");
    assert.deepEqual(agent.aliases(), ["lead"]);
    api.send({ to: "lead", kind: "question", text: "what is 6*7?" });
    assert.equal(store.listInbox("default", "lead").length, 1);
    assert.equal(watcher(store, "session-uuid-123", { inbox: "lead", messenger: sink }).drain(), 1);
    assert.equal(sent.length, 1);
    assert.match(sent[0]!.content, /6\*7/);
    assert.equal(store.listInbox("default", "lead").length, 0);
    assert.equal(store.listInbox("default", "session-uuid-123").length, 0);
  });

  // A claim is protected while its owner heartbeats, and reclaimable once it
  // stops — whether it left cleanly or was killed without ever leaving.
  it("refuses to steal a live claim, and reclaims one whose owner stopped", () => {
    const { store } = fixture();
    const one = new RoomAPI(store, { actor: "s1" });
    const two = new RoomAPI(store, { actor: "s2" });
    one.claim("lead");
    assert.throws(() => two.claim("lead"), /already claimed by s1/, "a fresh claim is protected");

    // A killed tab: the cursor exists, but its heartbeat is an hour old.
    const cursorFile = `${store.roomDir("default")}/actors/s1/cursor.json`;
    const cursor = JSON.parse(fs.readFileSync(cursorFile, "utf8")) as { seenAt?: number };
    cursor.seenAt = Date.now() - 60 * 60_000;
    writeJsonAtomic(cursorFile, cursor);
    assert.deepEqual(two.claim("lead"), { alias: "lead", actor: "s2" });

    // A clean exit is the same outcome, one step earlier.
    const three = new RoomAPI(store, { actor: "s3" });
    store.leave("default", "s2");
    assert.deepEqual(three.claim("lead"), { alias: "lead", actor: "s3" });
  });

  it("adopts a message stranded in an unclaimed name's inbox", () => {
    const { store, api } = fixture();
    const { sent, messenger: sink } = messenger();
    const sentEnv = api.send({ to: "test-agent", kind: "question", text: "17*3?" });
    assert.equal(store.listInbox("default", "test-agent").length, 1);
    const me = new RoomAPI(store, { actor: "session-uuid-999" });
    const adopted = me.adopt(sentEnv.id);
    assert.equal(adopted?.text, "17*3?");
    assert.equal(store.listInbox("default", "test-agent").length, 0);
    assert.equal(watcher(store, "session-uuid-999", { messenger: sink }).drain(), 1);
    assert.equal(sent.length, 1);
    assert.equal(store.receipts("default")[0]?.deliveredTo.includes("session-uuid-999"), true);
  });

  it("adopts a dead-lettered message for an actor that had left", () => {
    const { store, api } = fixture();
    const sentEnv = api.send({ to: "gone", kind: "text", text: "kept" });
    store.leave("default", "gone");
    assert.equal(store.listInbox("default", "gone").length, 0);
    assert.equal(deadLetters(store).length, 1);
    const me = new RoomAPI(store, { actor: "s-new" });
    assert.equal(me.adopt(sentEnv.id)?.text, "kept");
    assert.equal(store.listInbox("default", "s-new").length, 1);
  });
});
