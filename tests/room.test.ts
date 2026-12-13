import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { CasError, RoomAPI, RoomStore } from "../room.ts";
import { ensureDir } from "../util.ts";
import { deadLetters, fixture, messenger, watcher } from "./helpers.ts";

describe("pi-room core", () => {
  it("reports status for a room that has no messages yet", () => {
    const { api } = fixture();
    const status = api.status();
    assert.equal(status.meta.id, "default");
    assert.equal(status.meta.state, "open");
    assert.deepEqual(status.actors.map((a) => a.actor), ["alpha"]);
    assert.deepEqual(api.history(), []);
  });

  it("lists only participating actors in the room's status", () => {
    const { store, api } = fixture();
    api.send({ to: "beta", kind: "text", text: "hello" });
    ensureDir(path.join(store.inboxDir("default", "stale-uuid")));
    const status = api.status();
    assert.deepEqual(status.actors.map((a) => a.actor), ["alpha", "beta"]);
    assert.ok(status.inboxes.some((i) => i.inbox === "stale-uuid"));
  });

  it("sends a typed envelope, writes an inbox and a receipt", () => {
    const { store, api } = fixture();
    const sent = api.send({ to: "beta", kind: "text", text: "brief", labels: { phase: "dispatched" } });
    assert.equal(sent.delivery, "steer");
    assert.deepEqual(sent.deliveredTo, ["beta"]);
    assert.equal(api.history().length, 1);
    assert.equal(store.listInbox("default", "beta").length, 1);
    const receipt = store.receipts("default")[0];
    assert.equal(receipt.id, sent.id);
    assert.deepEqual(receipt.deliveredTo, ["beta"]);
    assert.equal(receipt.injectedAt, undefined);
  });

  it("defaults a missing recipient to a broadcast and a missing kind to text", () => {
    const { store, api } = fixture();
    api.send({ to: "beta", kind: "text", text: "seed" });
    const sent = api.send({ text: "no recipient, no kind" });
    assert.equal(sent.to, "room");
    assert.equal(sent.kind, "text");
    const env = api.history().find((message) => message.id === sent.id);
    assert.equal(env?.kind, "text");
    assert.ok(store.listInbox("default", "beta").some((file) => file.id === sent.id));
  });

  it("accepts core kinds, profile vocabulary, and rejects malformed tokens", () => {
    const { store, api } = fixture();
    api.send({ to: "beta", kind: "text", text: "seed" });
    for (const kind of ["question", "answer", "status", "ack", "error", "presence", "brief", "artifact", "review-request", "dag.node"]) {
      assert.equal(api.send({ to: "beta", kind, text: kind }).kind, kind);
    }
    for (const kind of ["", "Brief", "two words", "emoji-🚂", "x".repeat(33)]) {
      assert.throws(() => api.send({ to: "beta", kind, text: "bad" }), /invalid kind/);
    }
    // A rejected kind writes nothing to the log or the inbox.
    assert.equal(api.history().some((env) => env.kind === "Brief"), false);
    assert.ok(store.listInbox("default", "beta").every((file) => file.kind !== "Brief"));
  });

  it("rejects a recipient that is not a plain name", () => {
    const { api } = fixture();
    // Recipients become directory names: no traversal, no nesting.
    assert.throws(() => api.send({ to: "../escape", kind: "text", text: "nope" }), /Invalid actor name/);
    assert.throws(() => api.send({ to: "a/b", kind: "text", text: "nope" }), /Invalid actor name/);
    assert.throws(() => api.send({ to: "beta", kind: "text", text: "x", from: "../me" }), /Invalid sender/);
  });

  it("acks by injected id, and a duplicate id is never logged twice", () => {
    const { store, api } = fixture();
    const id = "fixed-id";
    api.send({ id, to: "beta", kind: "text", text: "first" });
    api.send({ id, to: "beta", kind: "text", text: "duplicate" });
    const all = api.history();
    assert.equal(all.length, 1, "the id is an idempotency key");
    assert.equal(all[0]?.text, "first");
    assert.equal(store.listInbox("default", "beta").length, 1);

    store.ack("default", id, "injected");
    assert.ok(store.receipts("default")[0]?.injectedAt);
    assert.equal(store.receipts("default")[0]?.ackedAt, undefined);
    store.ack("default", id);
    assert.ok(store.receipts("default")[0]?.ackedAt);
  });

  it("tells a kicked actor it is out of the room", () => {
    const { store, api } = fixture();
    api.send({ to: "beta", kind: "text", text: "older mail" });
    store.kick("default", "beta", "alpha");
    assert.ok(store.cursor("default", "beta").leftAt, "the actor is marked as left");
    const inbox = store.listInbox("default", "beta");
    assert.equal(inbox.length, 1, "only the removal notice is kept");
    assert.match(inbox[0]!.text ?? "", /removed from room default/);
    assert.equal(inbox[0]!.labels?.event, "kicked");
    assert.equal(deadLetters(store).length, 1, "the older mail is dead-lettered");
  });

  it("notifies only the participants of the closed room, including alias owners and departed ones", () => {
    const { store } = fixture();
    store.join("default", "beta");
    store.claim("default", "lead", "beta");
    store.join("default", "gamma");
    store.leave("default", "gamma");
    store.join("default", "lurker"); // watcher-style join: an inbox, but no participation
    const note = (id: string, from: string) => ({ id, schema: 1 as const, room: "default", from, to: "room", ts: Date.now(), kind: "text" as const, text: "hi" });
    store.send(note("m1", "beta"));
    store.send(note("m2", "gamma"));
    store.close("default", "manual");
    assert.equal(store.meta("default").state, "closing");
    const beta = store.listInbox("default", "beta");
    assert.equal(beta.length, 1, "the alias owner is notified once, via its own inbox");
    assert.match(beta[0]!.text ?? "", /Room default is closing: manual/);
    assert.equal(beta[0]!.labels?.event, "closed");
    assert.equal(store.listInbox("default", "lead").length, 0, "alias inboxes are folded into their owner");
    assert.equal(store.listInbox("default", "gamma").length, 1, "a departed actor still keeps the closing notice");
    assert.equal(store.listInbox("default", "lurker").length, 0, "a watcher-created inbox is not a participant");
  });

  it("rejects a CAS conflict with the current revision", () => {
    const { api } = fixture();
    const first = api.stateCommit(undefined, "task/ABC-42", 0, { status: "dispatched" });
    assert.equal(first.revision, 1);
    assert.throws(
      () => api.stateCommit(undefined, "task/ABC-42", 0, { status: "closed" }),
      (error: unknown) => error instanceof CasError && error.current?.revision === 1,
    );
    const second = api.stateCommit(undefined, "task/ABC-42", 1, { status: "verified" });
    assert.equal(second.revision, 2);
  });

  it("keeps the default store outside the project, under the agent dir", () => {
    const previous = process.env.PI_CODING_AGENT_DIR;
    const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agent-"));
    try {
      process.env.PI_CODING_AGENT_DIR = agentDir;
      const store = new RoomStore();
      assert.equal(store.root, path.join(agentDir, "room"));
      assert.equal(store.root.startsWith(process.cwd()), false, "never inside the project or a worktree");
    } finally {
      if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous;
      fs.rmSync(agentDir, { recursive: true, force: true });
    }
  });

  it("answers by messageId and resolves waits by label", async () => {
    const { api } = fixture();
    const sent = api.send({ to: "beta", kind: "question", text: "ready?", labels: { phase: "ask" } });
    const answered = api.reply({ messageId: sent.id, text: "ready", kind: "answer" });
    assert.ok(answered?.id);
    const answer = api.history().find((env) => env.id === answered?.id);
    assert.equal(answer?.kind, "answer");
    assert.equal(answer?.replyTo, sent.id);

    const aging = await api.ask({ to: "beta", kind: "question", text: "second?", timeoutMs: 300 });
    assert.equal((aging as { timeout?: boolean }).timeout, true);

    const waiting = api.wait({ label: { key: "phase", value: "ask" }, timeoutMs: 1_000 });
    api.send({ to: "beta", kind: "status", text: "new", labels: { phase: "ask" } });
    assert.equal((await waiting)?.kind, "status");

    assert.throws(() => api.reply({ messageId: "", text: "x" }), /requires messageId/);
    assert.throws(() => api.reply({ messageId: "no-such-id", text: "x" }), /No message no-such-id/);
  });

  it("enforces a single lease owner and release", () => {
    const { api } = fixture();
    const lease = api.leaseAcquire(undefined, "close/ABC-42", 1000);
    assert.equal(lease.owner, "alpha");
    assert.equal(lease.expiresAt > lease.acquiredAt, true);
    assert.throws(() => {
      const other = new RoomAPI(api.store, { actor: "beta" });
      other.leaseAcquire(undefined, "close/ABC-42", 1000);
    }, /held by alpha/);
    api.leaseRelease(undefined, "close/ABC-42");
    assert.equal(Object.keys(api.store.leases("default")).length, 0);
  });

  it("compacts the log once it outgrows the configured size", () => {
    const { store, api } = fixture();
    store.ensureRoom("default", { maxLogBytes: 1_000, compactKeepLast: 3 });
    for (let i = 0; i < 20; i += 1) api.send({ to: "beta", kind: "text", text: `${i} ${"x".repeat(80)}` });
    const lines = api.history();
    assert.ok(lines.length <= 4, `expected a compacted log, got ${lines.length} envelopes`);
    assert.equal(lines[0]?.kind, "compact", "the first envelope summarises what was dropped");
    assert.match(lines[0]?.text ?? "", /compacted/);
    assert.equal(lines.at(-1)?.kind, "text", "the newest envelopes survive");
  });

  it("injects once, and every delivery policy is honoured", () => {
    const { store, api } = fixture();
    const { sent, messenger: sink } = messenger();
    const beta = watcher(store, "beta", { messenger: sink });
    api.send({ to: "beta", kind: "text", text: "brief" });
    assert.equal(beta.drain(), 1);
    assert.equal(sent[0]!.options?.deliverAs, "steer");
    assert.equal(beta.drain(), 0, "a second drain injects nothing");
  });
});

// Guard so that removing an action cannot silently leave a documented refusal.
describe("pi-room surface", () => {
  it("refuses to construct a client with a path-shaped actor id", () => {
    const { store } = fixture();
    assert.throws(() => new RoomAPI(store, { actor: "a/b" }), /Invalid actor id/);
    assert.throws(() => new RoomAPI(store, { actor: "../me" }), /Invalid actor id/);
  });
});
