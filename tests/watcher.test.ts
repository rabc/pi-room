import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { RoomAPI } from "../room.ts";
import { writeJsonAtomic } from "../util.ts";
import { deadLetters, fixture, messenger, watcher } from "./helpers.ts";

describe("pi-room inbox watcher", () => {
  it("injects once with steer and records injected + terminal ack", () => {
    const { store, api } = fixture();
    const { sent, messenger: sink } = messenger();
    const beta = watcher(store, "beta", { messenger: sink });
    const message = api.send({ to: "beta", kind: "text", text: "brief" });
    assert.equal(beta.drain(), 1);
    assert.match(sent[0]!.content, /brief/);
    assert.equal(sent[0]!.options?.deliverAs, "steer");
    assert.equal(store.listInbox("default", "beta").length, 0);
    const receipt = store.receipts("default")[0]!;
    assert.ok(receipt.injectedAt);
    assert.ok(receipt.ackedAt);
    assert.ok(receipt.recipients?.beta?.injectedAt);

    // A stale duplicate file in the inbox must be acked/deleted, not injected.
    store.deliver({ ...api.history()[0]!, id: message.id });
    assert.equal(beta.drain(), 0);
    assert.equal(sent.length, 1);
    assert.equal(store.listInbox("default", "beta").length, 0);
  });

  it("holds a message until the actor is idle", () => {
    let idle = false;
    const { store, api } = fixture();
    const { sent, messenger: sink } = messenger();
    const beta = watcher(store, "beta", { messenger: sink, isIdle: () => idle });
    api.send({ to: "beta", kind: "question", text: "after turn", delivery: "hold" });
    assert.equal(beta.drain(), 0);
    assert.equal(store.listInbox("default", "beta").length, 1);
    idle = true;
    assert.equal(beta.drain(), 1);
    assert.equal(sent[0]!.options?.deliverAs, "followUp");
  });

  it("logs a delivery without triggering a turn", () => {
    const { store, api } = fixture();
    const { sent, messenger: sink } = messenger();
    const beta = watcher(store, "beta", { messenger: sink });
    api.send({ to: "beta", kind: "text", text: "for context", delivery: "log" });
    assert.equal(beta.drain(), 1);
    assert.deepEqual(sent[0]!.options, { triggerTurn: false, deliverAs: "steer" });
  });

  it("moves undelivered mail to the dead-letter file when the actor leaves", () => {
    const { store, api } = fixture();
    const { sent, messenger: sink } = messenger();
    const beta = watcher(store, "beta", { messenger: sink });
    const message = api.send({ to: "beta", kind: "text", text: "never delivered" });
    store.leave("default", "beta");
    assert.equal(beta.drain(), 0, "a departed actor receives no ordinary mail");
    assert.equal(sent.length, 0);
    assert.equal(deadLetters(store).length, 1);
    assert.ok(store.receipts("default").find((r) => r.id === message.id)?.recipients?.beta?.deadLetteredAt);
  });

  it("still delivers the removal notice to a kicked actor", () => {
    const { store, api } = fixture();
    const { sent, messenger: sink } = messenger();
    const beta = watcher(store, "beta", { messenger: sink });
    api.send({ to: "beta", kind: "text", text: "never delivered" });
    store.kick("default", "beta", "alpha");
    assert.equal(beta.drain(), 1);
    assert.match(sent[0]!.content, /removed from room default/);
    assert.equal(store.listInbox("default", "beta").length, 0, "the notice is consumed after injection");
  });

  it("delivers the closing notice to an actor that already left", () => {
    const { store, api } = fixture();
    const { sent, messenger: sink } = messenger();
    const beta = watcher(store, "beta", { messenger: sink });
    api.send({ to: "beta", kind: "text", text: "hello" });
    store.leave("default", "beta");
    store.close("default", "manual");
    assert.equal(beta.drain(), 1);
    assert.match(sent[0]!.content, /default is closing: manual/);
  });

  // A clean exit keeps the inbox, so a restart rejoins and drains it. This is
  // the difference between depart (session shutdown) and leave (kick/seal).
  it("keeps mail across a clean exit and injects it when a new session watches", () => {
    const { store, api } = fixture();
    const { sent, messenger: sink } = messenger();
    api.send({ to: "beta", kind: "text", text: "important brief" });
    store.depart("default", "beta");
    assert.equal(store.listInbox("default", "beta").length, 1, "mail survives the exit");
    assert.equal(deadLetters(store).length, 0, "nothing is dead-lettered");
    assert.equal(api.status().receipts.pending, 1, "status still reports it unread");

    const beta = watcher(store, "beta", { messenger: sink });
    beta.start();
    try {
      assert.equal(store.cursor("default", "beta").leftAt, undefined, "watching reclaims the identity");
      assert.equal(beta.drain(), 1);
      assert.equal(sent.length, 1);
      assert.equal(api.status().receipts.pending, 0);
    } finally {
      beta.stop();
    }
  });

  it("reclaims a left actor when a new session starts watching", () => {
    const { store, api } = fixture();
    const { sent, messenger: sink } = messenger();
    const beta = watcher(store, "beta", { messenger: sink });
    store.leave("default", "beta");
    assert.ok(store.cursor("default", "beta").leftAt);
    beta.start();
    try {
      assert.equal(store.cursor("default", "beta").leftAt, undefined);
      api.send({ to: "beta", kind: "text", text: "welcome back" });
      assert.equal(store.listInbox("default", "beta").length, 1);
      assert.equal(beta.drain(), 1);
      assert.equal(sent.length, 1);
    } finally {
      beta.stop();
    }
  });

  it("heartbeats the actor while it watches", () => {
    const { store } = fixture();
    const beta = watcher(store, "beta");
    beta.drain();
    assert.ok(store.cursor("default", "beta").seenAt);
  });

  it("does not watch or join rooms the actor does not use", async () => {
    const { RoomWatchManager } = await import("../watcher.ts");
    const { store } = fixture();
    const alpha = new RoomAPI(store, { actor: "alpha", defaultRoom: "mine" });
    alpha.send({ to: "beta", kind: "text", text: "hello" });
    store.ensureRoom("other");
    const manager = new RoomWatchManager({ store, actor: "beta", messenger: messenger().messenger, pollMs: 10_000 });
    manager.start();
    try {
      assert.ok(fs.existsSync(store.inboxDir("mine", "beta")));
      assert.ok(!fs.existsSync(store.inboxDir("other", "beta")), "unused rooms are not joined");
    } finally {
      manager.stop();
    }
  });

  it("expires a message that outlived its TTL", async () => {
    const { store, api } = fixture();
    const { sent, messenger: sink } = messenger();
    const beta = watcher(store, "beta", { messenger: sink });
    api.send({ to: "beta", kind: "text", text: "stale", ttlMs: 1 });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(beta.drain(), 0);
    assert.equal(sent.length, 0);
    assert.equal(store.listInbox("default", "beta").length, 0);
  });

  it("applies a profile's per-kind delivery policy", async () => {
    const { store, api } = fixture();
    const { sent, messenger: sink } = messenger();
    api.profile = { name: "task-flow", promptHint: "", delivery: [{ kind: "artifact", policy: "hold" }] };
    const busy = watcher(store, "beta", { messenger: sink, isIdle: () => false });
    api.send({ to: "beta", kind: "artifact", text: "held" });
    assert.equal(busy.drain(), 0, "a hold is not injected while the actor is busy");
    assert.equal(store.listInbox("default", "beta").length, 1);
    const idle = watcher(store, "beta", { messenger: sink, isIdle: () => true });
    assert.equal(idle.drain(), 1);
    assert.equal(sent[0]!.options?.deliverAs, "followUp");
  });
});

// Path-shaped data must never reach the filesystem helpers.
describe("pi-room store paths", () => {
  it("rejects an invalid room name instead of writing outside the store", () => {
    const { store } = fixture();
    assert.throws(() => store.roomDir("../escape"), /Invalid room name/);
    assert.throws(() => store.roomDir("."), /Invalid room name/);
  });

  it("keeps reading the other rooms when one meta.json is corrupt", () => {
    const { store } = fixture();
    store.ensureRoom("good");
    store.ensureRoom("broken");
    fs.writeFileSync(path.join(store.roomDir("broken"), "meta.json"), "{ not json");
    // Valid JSON of the wrong shape is just as poisonous as invalid JSON.
    store.ensureRoom("scalar");
    fs.writeFileSync(path.join(store.roomDir("scalar"), "meta.json"), '"a string"');
    assert.deepEqual(store.rooms().map((room) => room.id), ["good"], "bad metas are skipped, not fatal");
    assert.doesNotThrow(() => store.gc({ dryRun: true }), "and they cannot make GC throw");
  });
});
