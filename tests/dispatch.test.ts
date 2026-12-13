import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { dispatch } from "../dispatch.ts";
import { RoomAPI } from "../room.ts";
import { fixture } from "./helpers.ts";

describe("room action dispatch", () => {
  it("rejects an action that is not in the surface", async () => {
    const { api } = fixture();
    await assert.rejects(() => dispatch(api, { action: "delete" }), /Unknown action delete/);
    await assert.rejects(() => dispatch(api, { action: "lease_acquire" }), /Unknown action lease_acquire/);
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
      [{ action: "apply" }, /apply requires the message id/],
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

  it("explains a missing reducer instead of silently doing nothing", async () => {
    const { api } = fixture();
    const sent = await dispatch(api, { action: "send", to: "beta", kind: "text", text: "x" }) as { id: string };
    await assert.rejects(() => dispatch(api, { action: "apply", messageId: sent.id }), /has no reducer/);
  });

  it("runs a profile reducer and commits the documents it changed", async () => {
    const { api } = fixture();
    api.profile = {
      name: "task-flow",
      promptHint: "",
      reduce: (env, docs) => {
        const key = `task/${env.labels?.ref ?? "unknown"}`;
        return { ...docs, [key]: { key, revision: (docs[key]?.revision ?? 0) + 1, value: { status: "verified" }, updatedAt: Date.now() } };
      },
    };
    const sent = await dispatch(api, { action: "send", to: "beta", kind: "artifact", labels: { ref: "ABC-42" }, text: "done" }) as { id: string };
    const changed = await dispatch(api, { action: "apply", messageId: sent.id }) as Array<{ key: string; revision: number }>;
    assert.equal(changed.length, 1);
    assert.equal(changed[0]?.key, "task/ABC-42");
    assert.equal((await dispatch(api, { action: "state_get", key: "task/ABC-42" }) as { revision: number }).revision, 1);
  });

  it("never lets an actor name escape the store directory", async () => {
    const { api } = fixture();
    // Recipients are path components; a traversal attempt must not create files.
    assert.throws(() => api.send({ to: "../escape", kind: "text", text: "nope" }), /Invalid actor name/);
    assert.throws(() => new RoomAPI(api.store, { actor: "a/b" }).send({ to: "beta", kind: "text", text: "x" }), /Invalid actor/);
  });
});
