import { randomUUID } from "node:crypto";
import { profileInfo } from "./profile.ts";
import { CasError, RoomStore } from "./store.ts";
import {
  isDelivery,
  safeName,
  type Delivery,
  type Envelope,
  type RoomProfile,
  type StateDoc,
} from "./types.ts";
import { textOf } from "./util.ts";

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Kinds are open vocabulary, but they must at least be a stable token. */
const KIND_PATTERN = /^[a-z][a-z0-9_.-]{0,31}$/;

/** Kinds core itself emits. Profiles add their own on top of these. */
export const CORE_KINDS = ["text", "question", "answer", "status", "ack", "error", "presence"] as const;

/**
 * `kind` is deliberately an open string: a profile maps kinds to delivery
 * policies, and a new profile must not need a core change. That is why the
 * tool schema cannot be a closed enum — but a malformed kind is still rejected
 * here rather than becoming an unroutable log entry.
 */
function assertKind(kind: string): string {
  if (!KIND_PATTERN.test(kind)) {
    throw new Error(
      `invalid kind ${JSON.stringify(kind)}: use a lowercase token like text, question, answer, or your profile's vocabulary`,
    );
  }
  return kind;
}

export interface SendInput {
  id?: string;
  room?: string;
  thread?: string;
  /** Omitted means a room broadcast. */
  to?: string | "room";
  /** Omitted means "text". */
  kind?: string;
  text?: string;
  data?: unknown;
  labels?: Record<string, string>;
  replyTo?: string;
  supersedes?: string;
  retryOf?: string;
  expectsReply?: boolean;
  ttlMs?: number;
  delivery?: Delivery;
  from?: string;
}

export interface RoomAPIOptions {
  actor: string;
  profile?: RoomProfile;
  defaultRoom?: string;
}

/** The core surface. Domain vocabulary lives in a profile, never here. */
export class RoomAPI {
  readonly store: RoomStore;
  readonly actor: string;
  readonly defaultRoom: string;
  profile?: RoomProfile;

  constructor(store: RoomStore, options: RoomAPIOptions) {
    // An actor id is a directory name in the store: reject a path-shaped one
    // here rather than letting join/name/touch write outside actors/<actor>/.
    if (!safeName(options.actor)) throw new Error(`Invalid actor id: ${options.actor}`);
    this.store = store;
    this.actor = options.actor;
    this.profile = options.profile;
    this.defaultRoom = options.defaultRoom ?? store.config().defaultRoom;
  }

  private roomName(room?: string): string {
    return room ?? this.defaultRoom;
  }

  makeEnvelope(input: SendInput): Envelope {
    // A missing recipient means broadcast and a missing kind means plain text:
    // the two failures agents hit most often should not be errors.
    const to = input.to ?? "room";
    const kind = assertKind(input.kind ?? "text");
    if (typeof to !== "string" || !to) throw new Error("invalid recipient: to");
    if (input.id !== undefined && (typeof input.id !== "string" || !input.id)) throw new Error("invalid message id");
    if (input.delivery !== undefined && !isDelivery(input.delivery)) throw new Error(`invalid delivery: ${input.delivery}`);
    if (input.from !== undefined && !safeName(input.from)) throw new Error(`Invalid sender: ${input.from}`);
    const profilePolicy = this.profile?.delivery?.find((entry) => entry.kind === kind)?.policy;
    const delivery = input.delivery ?? profilePolicy ?? "steer";
    return {
      id: input.id ?? randomUUID(),
      schema: 1,
      room: this.roomName(input.room),
      from: input.from ?? this.actor,
      to,
      ts: Date.now(),
      kind,
      ...(input.thread ? { thread: input.thread } : {}),
      ...(input.text !== undefined ? { text: input.text } : {}),
      ...(input.data !== undefined ? { data: input.data } : {}),
      ...(input.labels ? { labels: input.labels } : {}),
      ...(input.replyTo ? { replyTo: input.replyTo } : {}),
      ...(input.supersedes ? { supersedes: input.supersedes } : {}),
      ...(input.retryOf ? { retryOf: input.retryOf } : {}),
      ...(input.expectsReply ? { expectsReply: true } : {}),
      ...(input.ttlMs ? { ttlMs: input.ttlMs } : {}),
      delivery,
    };
  }

  send(input: SendInput): { id: string; to: string; kind: string; delivery: Delivery; deliveredTo: string[] } {
    const env = this.makeEnvelope(input);
    this.store.send(env);
    const deliveredTo = this.store.deliver(env);
    return { id: env.id, to: env.to, kind: env.kind, delivery: env.delivery!, deliveredTo };
  }

  async ask(input: SendInput & { timeoutMs?: number }): Promise<Envelope | { timeout: true; id: string }> {
    const sent = this.send({ ...input, expectsReply: true });
    const deadline = Date.now() + Math.max(1, input.timeoutMs ?? 10_000);
    while (Date.now() < deadline) {
      const reply = this.store.history(this.roomName(input.room)).find((env) => env.replyTo === sent.id);
      if (reply) return reply;
      await delay(100);
    }
    return { timeout: true, id: sent.id };
  }

  reply(input: { messageId: string; kind?: string; text?: string; data?: unknown; labels?: Record<string, string>; room?: string }): { id: string; delivery: Delivery; deliveredTo: string[] } {
    const room = this.roomName(input.room);
    if (!input.messageId) throw new Error("reply requires messageId (the id of the message you are answering)");
    const original = this.store.history(room).find((env) => env.id === input.messageId);
    if (!original) throw new Error(`No message ${input.messageId} in room ${room}`);
    return this.send({
      room,
      to: original.from,
      kind: input.kind ?? "answer",
      text: input.text,
      data: input.data,
      labels: input.labels,
      thread: original.thread,
      replyTo: original.id,
    });
  }

  /**
   * Agent-facing ack: claiming a message means it is in this session's context,
   * so the default receipt is the stronger `injected` and it clears unread.
   */
  ack(room: string | undefined, messageId: string, receipt: "injected" | "acked" = "injected") {
    return this.store.ack(this.roomName(room), messageId, receipt, this.actor);
  }

  async wait(options: {
    room?: string;
    thread?: string;
    kind?: string;
    label?: { key: string; value: string };
    timeoutMs?: number;
  } = {}): Promise<Envelope | undefined> {
    const room = this.roomName(options.room);
    const deadline = Date.now() + Math.max(1, options.timeoutMs ?? 10_000);
    const start = this.store.history(room).length;
    while (Date.now() < deadline) {
      const all = this.store.history(room);
      for (const env of all.slice(start)) {
        if (options.thread && env.thread !== options.thread) continue;
        if (options.kind && env.kind !== options.kind) continue;
        if (options.label && env.labels?.[options.label.key] !== options.label.value) continue;
        return env;
      }
      await delay(100);
    }
    return undefined;
  }

  history(options: Parameters<RoomStore["history"]>[1] & { room?: string } = {}) {
    const { room, ...rest } = options;
    return this.store.history(this.roomName(room), rest);
  }

  status(room?: string) {
    return this.store.status(this.roomName(room), this.actor);
  }

  stateGet(room: string | undefined, key: string): StateDoc | undefined {
    return this.store.stateGet(this.roomName(room), key);
  }

  stateCommit(room: string | undefined, key: string, expectedRevision: number, value: unknown, owner?: string): StateDoc {
    return this.store.stateCommit(this.roomName(room), key, expectedRevision, value, owner ?? this.actor);
  }

  async stateWatch(room: string | undefined, key: string, afterRevision: number, timeoutMs = 5_000): Promise<StateDoc | undefined> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const doc = this.stateGet(room, key);
      if (doc && doc.revision > afterRevision) return doc;
      await delay(100);
    }
    return undefined;
  }

  leaseAcquire(room: string | undefined, resource: string, ttlMs: number) {
    return this.store.leaseAcquire(this.roomName(room), resource, this.actor, ttlMs);
  }

  leaseRenew(room: string | undefined, resource: string, ttlMs: number) {
    return this.store.leaseRenew(this.roomName(room), resource, this.actor, ttlMs);
  }

  leaseRelease(room: string | undefined, resource: string) {
    return this.store.leaseRelease(this.roomName(room), resource, this.actor);
  }

  /** Claim a name so mail addressed to it reaches this actor's transcript. */
  claim(name: string, room?: string) {
    return this.store.claim(this.roomName(room), name, this.actor);
  }

  release(name: string, room?: string) {
    return this.store.release(this.roomName(room), name, this.actor);
  }

  aliases(room?: string) {
    return this.store.aliasInboxes(this.roomName(room), this.actor);
  }

  /** This client's human-facing name in the room. */
  displayName(room?: string) {
    return this.store.nameOf(this.roomName(room), this.actor);
  }

  name(name: string, room?: string) {
    return this.store.setName(this.roomName(room), this.actor, name);
  }

  nameOf(actor: string, room?: string) {
    return this.store.nameOf(this.roomName(room), actor);
  }

  /** Pull a message stranded in another inbox (or dead letters) into this one. */
  adopt(messageId: string, room?: string) {
    return this.store.adopt(this.roomName(room), messageId, this.actor);
  }

  /** Run the profile's reducer against current docs and CAS every changed key. */
  apply(room: string | undefined, env: Envelope): StateDoc[] {
    if (!this.profile?.reduce) throw new Error(`Profile ${this.profile?.name ?? "(none)"} has no reducer`);
    const roomName = this.roomName(room);
    const before = this.store.state(roomName);
    const after = this.profile.reduce(env, before);
    const changed: StateDoc[] = [];
    for (const [key, doc] of Object.entries(after)) {
      const current = before[key];
      if (current && JSON.stringify(current.value) === JSON.stringify(doc.value)) continue;
      changed.push(this.store.stateCommit(roomName, key, current?.revision ?? 0, doc.value, this.actor));
    }
    return changed;
  }

  profileInfo() {
    return profileInfo(this.profile);
  }

  close(room: string | undefined, reason?: string) {
    return this.store.close(this.roomName(room), reason);
  }

  kick(room: string | undefined, actor: string, by?: string) {
    return this.store.kick(this.roomName(room), actor, by ?? this.actor);
  }

  reopen(room: string | undefined) {
    return this.store.reopen(this.roomName(room));
  }

  rooms() {
    return this.store.rooms();
  }

  gc(options: { dryRun?: boolean } = {}) {
    return this.store.gc(options);
  }

  pin(room: string | undefined, until?: number) {
    return this.store.pin(this.roomName(room), until);
  }

  unpin(room: string | undefined) {
    return this.store.unpin(this.roomName(room));
  }

  delete(room: string | undefined, confirm: boolean): { deleted: string; messages: number } {
    const name = this.roomName(room);
    const messages = this.store.history(name).length;
    this.store.delete(name, confirm);
    return { deleted: name, messages };
  }

}

export { CasError, RoomStore };
export { textOf };
