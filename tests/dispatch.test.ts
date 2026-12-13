import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { dispatch } from "../dispatch.ts";
import { RoomAPI } from "../room.ts";
import { fixture } from "./helpers.ts";

describe("room action dispatch", () => {
  it("rejects an action that is not in the surface", async () => {
    const { api } = fixture();
    await assert.rejects(() => dispatch(api, { action: "delete" }), /Unknown action delete/);
    await assert.rejects(() => dispatch(api, { action: "teleport" }), /Unknown action teleport/);
  });

  it("applies send defaults and reports where the envelope went", async () => {
    const { api, store } = fixture();
    await dispatch(api, { action: "send", to: "beta", kind: "text", text: "seed" });
    const sent = await dispatch(api, { action: "send", text: "no recipient, no kind" }) as { to: string; kind: string; deliveredTo: string[] };
    assert.equal(sent.to, "room");
    assert.equal(sent.kind, "text");
    assert.deepEqual(sent.deliveredTo, ["beta"]);
    assert.equal(store.history("default").length, 2);
  });

  it("treats `id` as an alias of messageId for reply, ack and adopt", async () => {
    const { api, store } = fixture();
    const beta = new RoomAPI(store, { actor: "beta", defaultRoom: "default" });
    const original = await dispatch(api, { action: "send", to: "beta", kind: "question", text: "which?" }) as { id: string };

    await dispatch(beta, { action: "reply", id: original.id, text: "that one" });
    assert.equal(store.history("default").at(-1)?.replyTo, original.id);

    // Acking is the recipient's act: it clears that recipient's unread entry.
    await dispatch(beta, { action: "ack", id: original.id });
    const receipt = store.receipts("default").find((entry) => entry.id === original.id);
    assert.ok(receipt?.recipients?.beta?.injectedAt, "the recipient's ack is recorded per inbox");

    // A message stranded in an inbox nobody watches is adopted by raw id.
    const stranded = await dispatch(api, { action: "send", to: "nobody", kind: "text", text: "stranded" }) as { id: string };
    const adopted = await dispatch(api, { action: "adopt", id: stranded.id }) as { adopted: string; text: string };
    assert.equal(adopted.adopted, stranded.id);
    assert.equal(adopted.text, "stranded");
  });

  it("requires the argument each action needs, with an actionable message", async () => {
    const { api } = fixture();
    for (const [params, pattern] of [
      [{ action: "name" }, /name requires a value/],
      [{ action: "claim" }, /claim requires name/],
      [{ action: "release" }, /release requires name/],
      [{ action: "adopt" }, /adopt requires the message id/],
      [{ action: "state_get" }, /state_get requires key/],
      [{ action: "state_commit" }, /state_commit requires key/],
    ] as const) {
      await assert.rejects(() => dispatch(api, params as Record<string, unknown>), pattern);
    }
  });

  it("refreshes the watcher after a claim or an adopt", async () => {
    const { api } = fixture();
    let refreshes = 0;
    const refresh = () => { refreshes += 1; };
    await dispatch(api, { action: "claim", name: "lead" }, { refresh });
    assert.equal(refreshes, 1);
    const stranded = await dispatch(api, { action: "send", to: "ghost", kind: "text", text: "x" }) as { id: string };
    await dispatch(api, { action: "adopt", id: stranded.id }, { refresh });
    assert.equal(refreshes, 2);
    // Other actions do not touch the watchers.
    await dispatch(api, { action: "status" }, { refresh });
    assert.equal(refreshes, 2);
  });

  it("returns an empty state document instead of throwing", async () => {
    const { api } = fixture();
    assert.deepEqual(await dispatch(api, { action: "state_get", key: "ABC-42" }), {
      key: "ABC-42", revision: 0, value: undefined,
    });
    const committed = await dispatch(api, { action: "state_commit", key: "ABC-42", value: { status: "verified" } }) as { revision: number };
    assert.equal(committed.revision, 1);
    await assert.rejects(
      () => dispatch(api, { action: "state_commit", key: "ABC-42", expectedRevision: 0, value: {} }),
      /CAS conflict for ABC-42/,
    );
  });

  it("resolves the room from the session when the call omits it", async () => {
    const { store, api } = fixture();
    store.ensureRoom("other");
    await dispatch(api, { action: "send", text: "goes to the session room" }, { room: "other" });
    assert.equal(api.history({ room: "other" }).length, 1);
    assert.equal(api.history().length, 0);
    const identity = await dispatch(api, { action: "identity" }, { room: "other" }) as { room: string };
    assert.equal(identity.room, "other");
  });

  it("reopens a closing room, and refuses one that already sealed", async () => {
    const { store, api } = fixture();
    api.send({ to: "beta", kind: "text", text: "hi" });
    api.close("default", "manual");
    const reopened = await dispatch(api, { action: "reopen" }) as { state: string; epoch: number };
    assert.equal(reopened.state, "open");
    assert.equal(reopened.epoch, 2, "reopening starts a new epoch");

    api.close("default", "manual");
    store.transition("default", "closing", "sealed");
    await assert.rejects(() => dispatch(api, { action: "reopen" }), /is sealed, expected closing/);
  });

  it("pins a room until a timestamp and unpins it", async () => {
    const { store, api } = fixture();
    store.ensureRoom("default");
    const until = Date.now() + 86_400_000;
    const pinned = await dispatch(api, { action: "pin", until }) as { policy: { pinned: boolean; pinUntil?: number } };
    assert.equal(pinned.policy.pinned, true);
    assert.equal(pinned.policy.pinUntil, until);

    const open = await dispatch(api, { action: "pin" }) as { policy: { pinned: boolean; pinUntil?: number } };
    assert.equal(open.policy.pinned, true, "omitting until pins indefinitely");
    assert.equal(open.policy.pinUntil, undefined);

    const unpinned = await dispatch(api, { action: "unpin" }) as { policy: { pinned: boolean } };
    assert.equal(unpinned.policy.pinned, false);

    await assert.rejects(() => dispatch(api, { action: "pin", until: "soon" }), /unix millisecond timestamp/);
  });

  it("never lets an actor name escape the store directory", async () => {
    const { api } = fixture();
    // Recipients are path components; a traversal attempt must not create files.
    assert.throws(() => api.send({ to: "../escape", kind: "text", text: "nope" }), /Invalid actor name/);
    assert.throws(() => new RoomAPI(api.store, { actor: "a/b" }).send({ to: "beta", kind: "text", text: "x" }), /Invalid actor/);
  });
});
