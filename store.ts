import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import {
  DEFAULT_POLICY,
  STORE_SCHEMA,
  type ActorCursor,
  type Envelope,
  type InboxFile,
  type Lease,
  type Receipt,
  type RoomMeta,
  type RoomPolicy,
  type RoomState,
  type StateDoc,
  safeName,
} from "./types.ts";
import {
  appendJsonLine,
  ensureDir,
  readJson,
  readJsonLines,
  redactEnvelope,
  sleep,
  withLock,
  writeJsonAtomic,
  writeTextAtomic,
  autoName,
} from "./util.ts";

export function defaultRoomRoot(): string {
  const base = process.env.PI_CODING_AGENT_DIR
    ? path.resolve(process.env.PI_CODING_AGENT_DIR)
    : path.join(os.homedir(), ".pi", "agent");
  return path.join(base, "room");
}

/** An actor that stops heartbeating for this long is treated as gone. */
const DEFAULT_STALE_ACTOR_MS = 24 * 60 * 60_000;
/**
 * A room with no live actor and no activity for this long is closed. Kept equal
 * to the default maxAgeMs: "nobody is watching" must not collect a room earlier
 * than the age clock does, or the 7-day window in the docs is fiction.
 */
const DEFAULT_ABANDONED_ROOM_MS = 7 * 24 * 60 * 60_000;
/**
 * A name claim is protected only while its owner looks alive. The watcher
 * heartbeats every 60s, so 15 minutes of silence means the session is gone;
 * a killed tab must not hold a name for the full actor TTL.
 */
const DEFAULT_ALIAS_STALE_MS = 15 * 60_000;

export interface StoreConfig {
  defaultRoom: string;
  inboxTtlMs: number;
  [key: string]: unknown;
}

/**
 * Refuse a room written by a newer build instead of half-reading its files.
 * Missing schema means a store written before versioning: read it as 1.
 */
function assertStoreSchema(room: string, meta: RoomMeta | undefined): void {
  if (!meta || typeof meta !== "object") {
    throw new Error(`Invalid meta.json for room ${room}`);
  }
  const version = meta.schema ?? STORE_SCHEMA;
  if (version > STORE_SCHEMA) {
    throw new Error(
      `Room ${room} was written by a newer pi-room (store schema ${version}, this build understands ${STORE_SCHEMA}); upgrade pi-room or point PI_ROOM_DIR at another store`,
    );
  }
}

export class CasError extends Error {
  key: string;
  current: StateDoc | undefined;

  constructor(message: string, key: string, current: StateDoc | undefined) {
    super(message);
    this.name = "CasError";
    this.key = key;
    this.current = current;
  }
}

export class LeaseError extends Error {
  lease: Lease | undefined;

  constructor(message: string, lease: Lease | undefined) {
    super(message);
    this.name = "LeaseError";
    this.lease = lease;
  }
}

/** Host-global, room-namespaced JSON store. No project or worktree files. */
export class RoomStore {
  readonly root: string;
  readonly roomsDir: string;
  readonly archiveDir: string;
  readonly gcLock: string;
  private readonly configFile: string;

  constructor(root: string = defaultRoomRoot()) {
    this.root = path.resolve(root);
    this.roomsDir = path.join(this.root, "rooms");
    this.archiveDir = path.join(this.root, "archive");
    this.gcLock = path.join(this.root, "gc.lock");
    this.configFile = path.join(this.root, "config.json");
    ensureDir(this.roomsDir);
    ensureDir(this.archiveDir);
    if (!fs.existsSync(this.configFile)) {
      writeJsonAtomic(this.configFile, { defaultRoom: "default", inboxTtlMs: 60 * 60 * 1000 } satisfies StoreConfig);
    }
  }

  config(): StoreConfig {
    return readJson<StoreConfig>(this.configFile, { defaultRoom: "default", inboxTtlMs: 60 * 60 * 1000 });
  }

  roomDir(room: string): string {
    if (!safeName(room)) throw new Error(`Invalid room name: ${room}`);
    return path.join(this.roomsDir, room);
  }

  ensureRoom(room: string, policy: RoomPolicy = {}): RoomMeta {
    const dir = this.roomDir(room);
    ensureDir(path.join(dir, "actors"));
    ensureDir(path.join(dir, "dead-letter"));
    const metaFile = path.join(dir, "meta.json");
    let created = false;
    withLock(path.join(dir, "meta.lock"), () => {
      if (!fs.existsSync(metaFile)) {
        const now = Date.now();
        writeJsonAtomic(metaFile, {
          id: room,
          schema: STORE_SCHEMA,
          createdAt: now,
          epoch: 1,
          state: "open",
          policy: { ...DEFAULT_POLICY, ...policy },
          lastActivityAt: now,
        } satisfies RoomMeta);
        created = true;
      }
    });
    const meta = this.meta(room);
    if (created) {
      fs.writeFileSync(path.join(dir, "log.jsonl"), "");
      // An empty state doc avoids a special case in every reader.
      if (!fs.existsSync(path.join(dir, "state.json"))) writeJsonAtomic(path.join(dir, "state.json"), {});
      if (!fs.existsSync(path.join(dir, "leases.json"))) writeJsonAtomic(path.join(dir, "leases.json"), {});
      if (!fs.existsSync(path.join(dir, "receipts.json"))) writeJsonAtomic(path.join(dir, "receipts.json"), {});
    } else {
      for (const [name] of [
        ["log.jsonl"], ["state.json"], ["leases.json"], ["receipts.json"],
      ] as const) {
        const target = path.join(dir, name);
        if (fs.existsSync(target)) continue;
        if (name === "log.jsonl") fs.writeFileSync(target, "");
        else writeJsonAtomic(target, {});
      }
    }
    return meta;
  }

  /**
   * A room that has not received a message yet has no meta.json. Return an
   * ephemeral open room instead of undefined, so status/overlay reads work.
   * Mutations still go through ensureRoom/saveMeta and persist it.
   */
  meta(room: string): RoomMeta {
    const file = path.join(this.roomDir(room), "meta.json");
    if (!fs.existsSync(file)) {
      const now = Date.now();
      return {
        id: room,
        schema: STORE_SCHEMA,
        createdAt: now,
        epoch: 1,
        state: "open",
        policy: { ...DEFAULT_POLICY },
        lastActivityAt: now,
      };
    }
    const meta = readJson<RoomMeta>(file, undefined as unknown as RoomMeta);
    assertStoreSchema(room, meta);
    // Report the effective version, so callers never have to know about the
    // pre-versioning stores.
    return { ...meta, schema: meta.schema ?? STORE_SCHEMA };
  }

  private saveMeta(room: string, update: (meta: RoomMeta) => RoomMeta): RoomMeta {
    const dir = this.roomDir(room);
    return withLock(path.join(dir, "meta.lock"), () => {
      const current = this.meta(room);
      const next = update(current);
      writeJsonAtomic(path.join(dir, "meta.json"), next);
      return next;
    });
  }

  transition(room: string, from: RoomState | RoomState[], to: RoomState, extra: Partial<RoomMeta> = {}): RoomMeta {
    const allowed = Array.isArray(from) ? from : [from];
    const next = this.saveMeta(room, (meta) => {
      if (!allowed.includes(meta.state)) {
        throw new Error(`Room ${room} is ${meta.state}, expected ${allowed.join(" or ")}`);
      }
      const now = Date.now();
      const patch: Partial<RoomMeta> = { ...extra, state: to };
      if (to === "closing") patch.closedAt = extra.closedAt ?? now;
      if (to === "sealed") patch.sealedAt = extra.sealedAt ?? now;
      if (to === "archived") patch.archivedAt = extra.archivedAt ?? now;
      if (to === "open") patch.epoch = meta.epoch + 1;
      return { ...meta, ...patch };
    });
    return next;
  }

  // ---- envelopes -----------------------------------------------------------

  send(env: Envelope): void {
    const meta = this.ensureRoom(env.room);
    if (meta.state !== "open") throw new Error(`Room ${env.room} is ${meta.state}; no new protocol events`);
    const dir = this.roomDir(env.room);
    withLock(path.join(dir, "log.lock"), () => {
      const existing = readJsonLines<Envelope>(path.join(dir, "log.jsonl")).some((line) => line.id === env.id);
      if (!existing) appendJsonLine(path.join(dir, "log.jsonl"), env);
    });
    const receiptFile = path.join(dir, "receipts.json");
    withLock(path.join(dir, "receipts.lock"), () => {
      const receipts = readJson<Record<string, Receipt>>(receiptFile, {});
      if (!receipts[env.id]) {
        receipts[env.id] = { id: env.id, sentAt: env.ts, deliveredTo: [] };
        writeJsonAtomic(receiptFile, receipts);
      }
    });
    this.saveMeta(env.room, (m) => ({ ...m, lastActivityAt: Date.now() }));
    this.compactLog(env.room);
  }

  history(
    room: string,
    options: { thread?: string; kind?: string; label?: { key: string; value: string }; since?: number; limit?: number } = {},
  ): Envelope[] {
    const lines = readJsonLines<Envelope>(path.join(this.roomDir(room), "log.jsonl"));
    const filtered = lines.filter((env) => {
      if (options.thread && env.thread !== options.thread) return false;
      if (options.kind && env.kind !== options.kind) return false;
      if (options.label && env.labels?.[options.label.key] !== options.label.value) return false;
      if (options.since !== undefined && env.ts < options.since) return false;
      return true;
    });
    return options.limit === undefined ? filtered : filtered.slice(-options.limit);
  }

  private compactLog(room: string): void {
    const meta = this.meta(room);
    const limit = meta.policy.maxLogBytes ?? DEFAULT_POLICY.maxLogBytes;
    const file = path.join(this.roomDir(room), "log.jsonl");
    let size: number;
    try { size = fs.statSync(file).size; } catch { return; }
    if (size <= limit) return;
    const keep = meta.policy.compactKeepLast ?? DEFAULT_POLICY.compactKeepLast;
    const lines = readJsonLines<Envelope>(file);
    const last = lines.slice(-keep);
    const summary: Envelope = {
      id: `compact-${room}-${Date.now()}`,
      schema: 1,
      room,
      from: "room",
      to: "room",
      ts: Date.now(),
      kind: "compact",
      text: `${lines.length - last.length} older envelopes compacted`,
      data: { count: lines.length - last.length },
    };
    withLock(path.join(this.roomDir(room), "log.lock"), () => {
      // Raw JSONL: writeJsonAtomic would serialize the whole log as one
      // quoted string, which no reader can parse back into envelopes.
      writeTextAtomic(file, [summary, ...last].map((env) => JSON.stringify(env)).join("\n") + "\n");
    });
  }

  /** Everyone who can hear a broadcast: actual participants, aliases folded into owners. */
  private broadcastRecipients(room: string, from?: string): string[] {
    const ids = new Set<string>();
    for (const id of this.participants(room)) ids.add(this.aliasOf(room, id) ?? id);
    // Watchers create an empty inbox for every actor in every room, so an
    // inbox alone is not membership: only participants count.
    ids.delete("room");
    if (from) ids.delete(from);
    return [...ids];
  }

  deliver(env: Envelope, options: { final?: boolean } = {}): string[] {
    const dir = this.roomDir(env.room);
    const recipients = env.to === "room" ? this.broadcastRecipients(env.room, env.from) : [env.to];
    const delivered: string[] = [];
    for (const actor of recipients) {
      const cursor = this.cursor(env.room, actor);
      const inboxFile: InboxFile = {
        id: env.id,
        from: env.from,
        room: env.room,
        thread: env.thread,
        kind: env.kind,
        labels: env.labels,
        data: env.data,
        text: env.text,
        ts: env.ts,
        ttlMs: env.ttlMs,
        replyTo: env.replyTo,
        expectsReply: env.expectsReply,
        delivery: env.delivery ?? "steer",
      };
      const actorDir = path.join(dir, "actors", actor);
      if (!safeName(actor)) throw new Error(`Invalid actor name: ${actor}`);
      withLock(path.join(dir, "actors", `${actor}.lock`), () => {
        ensureDir(path.join(actorDir, "inbox"));
        const target = path.join(actorDir, "inbox", `${env.id}.json`);
        if (cursor.leftAt || !fs.existsSync(target)) {
          if (cursor.leftAt && !options.final) {
            // A departed recipient is recorded as dead-lettered for that
            // recipient only; the rest of a broadcast stays pending.
            this.writeDeadLetterUnlocked(env.room, actor, inboxFile, "actor-left");
          } else {
            writeJsonAtomic(target, inboxFile);
            delivered.push(actor);
          }
        }
      });
    }
    if (delivered.length) {
      const receiptFile = path.join(dir, "receipts.json");
      const now = Date.now();
      withLock(path.join(dir, "receipts.lock"), () => {
        const receipts = readJson<Record<string, Receipt>>(receiptFile, {});
        const receipt = receipts[env.id];
        if (receipt) {
          receipt.deliveredTo = [...new Set([...receipt.deliveredTo, ...delivered])];
          receipt.deliveredAt ??= now;
          receipt.recipients ??= {};
          for (const actor of delivered) {
            const current = receipt.recipients[actor];
            receipt.recipients[actor] = { ...current, deliveredAt: current?.deliveredAt ?? now };
          }
          writeJsonAtomic(receiptFile, receipts);
        }
      });
      this.saveMeta(env.room, (m) => ({ ...m, lastActivityAt: Date.now() }));
    }
    return delivered;
  }

  /** Dead-letter one inbox file and mark that recipient (not the whole receipt). */
  private writeDeadLetterUnlocked(room: string, actor: string, file: InboxFile, reason: string): void {
    const target = path.join(this.roomDir(room), "dead-letter", `${actor}-${file.id}.json`);
    if (!fs.existsSync(target)) {
      writeJsonAtomic(target, { ...file, reason, at: Date.now() });
    }
    const receiptFile = path.join(this.roomDir(room), "receipts.json");
    withLock(path.join(this.roomDir(room), "receipts.lock"), () => {
      const receipts = readJson<Record<string, Receipt>>(receiptFile, {});
      const receipt = receipts[file.id];
      if (receipt) {
        const now = Date.now();
        receipt.deadLetteredAt ??= now;
        receipt.recipients ??= {};
        const current = receipt.recipients[actor];
        receipt.recipients[actor] = { ...current, deadLetteredAt: current?.deadLetteredAt ?? now };
        writeJsonAtomic(receiptFile, receipts);
      }
    });
  }

  actors(room: string): string[] {
    return this.inboxNames(room).filter((name) => !this.aliasOf(room, name));
  }

  /** Every inbox directory, real actors and claimed aliases alike. */
  inboxNames(room: string): string[] {
    const dir = path.join(this.roomDir(room), "actors");
    try {
      return fs.readdirSync(dir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && safeName(entry.name))
        .map((entry) => entry.name)
        .sort();
    } catch { return []; }
  }

  /**
   * A name claim: alias inboxes are watched by the claiming session, so
   * to=lead reaches the tab that claimed "lead" even though its actor id is
   * an opaque session id.
   */
  private aliasFile(room: string, inbox: string): string {
    return path.join(this.roomDir(room), "actors", inbox, "alias.json");
  }

  aliasOf(room: string, inbox: string): string | undefined {
    try {
      const data = JSON.parse(fs.readFileSync(this.aliasFile(room, inbox), "utf8")) as { actor?: string };
      return typeof data.actor === "string" ? data.actor : undefined;
    } catch { return undefined; }
  }

  aliasInboxes(room: string, actor: string): string[] {
    return this.inboxNames(room).filter((inbox) => this.aliasOf(room, inbox) === actor);
  }

  private nameFile(room: string, actor: string): string {
    return path.join(this.roomDir(room), "actors", actor, "name.json");
  }

  /** A human-facing label for an opaque actor id. Aliases are a fallback. */
  nameOf(room: string, actor: string): string {
    try {
      const data = JSON.parse(fs.readFileSync(this.nameFile(room, actor), "utf8")) as { name?: string };
      if (typeof data.name === "string" && data.name.trim()) return data.name.trim();
    } catch { /* no explicit name */ }
    const alias = this.aliasInboxes(room, actor)[0];
    if (alias) return alias;
    if (actor.length <= 24) return actor;
    return autoName(actor);
  }

  setName(room: string, actor: string, name: string): string {
    const trimmed = name.trim();
    if (!trimmed || trimmed.length > 64 || /[\r\n\t]/.test(trimmed)) throw new Error("Invalid display name");
    this.ensureRoom(room);
    const dir = path.join(this.roomDir(room), "actors", actor);
    ensureDir(path.join(dir, "inbox"));
    writeJsonAtomic(this.nameFile(room, actor), { name: trimmed, updatedAt: Date.now() });
    return trimmed;
  }

  claim(room: string, alias: string, actor: string): { alias: string; actor: string } {
    if (!safeName(alias)) throw new Error(`Invalid alias: ${alias}`);
    if (alias === actor) throw new Error("An actor cannot claim its own id as an alias");
    this.ensureRoom(room);
    const dir = path.join(this.roomDir(room), "actors", alias);
    ensureDir(path.join(dir, "inbox"));
    withLock(path.join(this.roomDir(room), "actors", `${alias}.lock`), () => {
      const owner = this.aliasOf(room, alias);
      if (owner && owner !== actor) {
        // A claim is protected only while its owner is alive. A session that
        // died without leaving must not hold the name until the 24h sweep.
        const aliasStaleMs = Number(this.config().aliasStaleMs ?? DEFAULT_ALIAS_STALE_MS);
        if (this.isLive(room, owner, Date.now(), aliasStaleMs)) {
          throw new Error(`Alias ${alias} is already claimed by ${owner}`);
        }
      }
      writeJsonAtomic(this.aliasFile(room, alias), { actor, boundAt: Date.now() });
      // The heartbeat must land inside this lock: protection is liveness-based,
      // so a contender that acquires the lock before the touch would see a dead
      // owner and steal the name (two winners).
      this.touch(room, actor);
    });
    return { alias, actor };
  }

  release(room: string, alias: string, actor: string): boolean {
    if (this.aliasOf(room, alias) !== actor) return false;
    try {
      fs.unlinkSync(this.aliasFile(room, alias));
      return true;
    } catch { return false; }
  }

  /**
   * Move a message stranded in another inbox (a name nobody claimed, an alias
   * released after the send, or the dead-letter pile) into this actor's inbox.
   */
  adopt(room: string, messageId: string, actor: string): InboxFile | undefined {
    const candidates = [...this.inboxNames(room), "dead-letter"];
    for (const name of candidates) {
      let file: string | undefined;
      if (name === "dead-letter") {
        // Dead letters are named <inbox>-<messageId>.json.
        const dir = path.join(this.roomDir(room), "dead-letter");
        try {
          file = fs.readdirSync(dir)
            .filter((entry) => entry.endsWith(`-${messageId}.json`))
            .map((entry) => path.join(dir, entry))[0];
        } catch { file = undefined; }
      } else {
        const candidate = path.join(this.inboxDir(room, name), `${messageId}.json`);
        file = fs.existsSync(candidate) ? candidate : undefined;
      }
      if (!file) continue;
      let payload: InboxFile;
      try { payload = JSON.parse(fs.readFileSync(file, "utf8")) as InboxFile; } catch { continue; }
      const targetDir = path.join(this.roomDir(room), "actors", actor);
      ensureDir(path.join(targetDir, "inbox"));
      withLock(path.join(this.roomDir(room), "actors", `${actor}.lock`), () => {
        const cursorFile = path.join(targetDir, "cursor.json");
        const cursor = readJson<ActorCursor>(cursorFile, { actor, seen: [] });
        delete cursor.leftAt;
        cursor.seen = cursor.seen.filter((id) => id !== messageId);
        writeJsonAtomic(cursorFile, cursor);
        writeJsonAtomic(path.join(targetDir, "inbox", `${messageId}.json`), payload);
      });
      if (name !== "dead-letter") {
        try { fs.unlinkSync(file); } catch { /* already moved */ }
      }
      const receiptFile = path.join(this.roomDir(room), "receipts.json");
      withLock(path.join(this.roomDir(room), "receipts.lock"), () => {
        const receipts = readJson<Record<string, Receipt>>(receiptFile, {});
        const receipt = receipts[messageId];
        if (receipt) {
          receipt.deliveredTo = [...new Set([...receipt.deliveredTo, actor])];
          delete receipt.deadLetteredAt;
          writeJsonAtomic(receiptFile, receipts);
        }
      });
      return payload;
    }
    return undefined;
  }

  inboxDir(room: string, actor: string): string {
    return path.join(this.roomDir(room), "actors", actor, "inbox");
  }

  listInbox(room: string, actor: string): InboxFile[] {
    const dir = this.inboxDir(room, actor);
    try {
      return fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort().flatMap((file) => {
        try { return [JSON.parse(fs.readFileSync(path.join(dir, file), "utf8")) as InboxFile]; } catch { return []; }
      });
    } catch { return []; }
  }

  cursor(room: string, actor: string): ActorCursor {
    return readJson<ActorCursor>(path.join(this.roomDir(room), "actors", actor, "cursor.json"), {
      actor,
      seen: [],
    });
  }

  private withActor<T>(room: string, actor: string, fn: () => T): T {
    return withLock(path.join(this.roomDir(room), "actors", `${actor}.lock`), fn);
  }

  markSeen(room: string, actor: string, id: string, inbox = actor): void {
    this.withActor(room, actor, () => {
      const pathToCursor = path.join(this.roomDir(room), "actors", actor, "cursor.json");
      const cursor = readJson<ActorCursor>(pathToCursor, { actor, seen: [] });
      cursor.seen = [...new Set([...cursor.seen, id])].slice(-1000);
      cursor.lastDeliveredId = id;
      writeJsonAtomic(pathToCursor, cursor);
      try { fs.unlinkSync(path.join(this.inboxDir(room, inbox), `${id}.json`)); } catch { /* already gone */ }
    });
  }

  /**
   * Record a receipt. With `actor`, the recipient entries for that actor and
   * its claimed alias inboxes are updated too, so one dead recipient can no
   * longer clear the whole message.
   */
  ack(room: string, id: string, receipt: "injected" | "acked" = "acked", actor?: string): Receipt | undefined {
    const receiptFile = path.join(this.roomDir(room), "receipts.json");
    // Read the alias map before taking the receipts lock: it reads other files.
    const inboxes = actor ? [actor, ...this.aliasInboxes(room, actor)] : [];
    return withLock(path.join(this.roomDir(room), "receipts.lock"), () => {
      const receipts = readJson<Record<string, Receipt>>(receiptFile, {});
      const found = receipts[id];
      if (!found) return undefined;
      const now = Date.now();
      if (receipt === "injected") found.injectedAt ??= now;
      else found.ackedAt ??= now;
      for (const inbox of inboxes) {
        const current = found.recipients?.[inbox];
        if (!current) continue;
        if (receipt === "injected") current.injectedAt ??= now;
        else current.ackedAt ??= now;
      }
      writeJsonAtomic(receiptFile, receipts);
      return found;
    });
  }

  /** Inboxes that still hold this envelope undelivered, from the receipt's point of view. */
  private pendingRecipients(receipt: Receipt): string[] {
    const recipients = receipt.recipients;
    if (recipients && Object.keys(recipients).length) {
      return Object.entries(recipients)
        .filter(([, state]) =>
          state.deliveredAt !== undefined
          && state.injectedAt === undefined
          && state.deadLetteredAt === undefined
          && state.expiredAt === undefined)
        .map(([inbox]) => inbox);
    }
    // Receipts written before per-recipient state: keep the old heuristic.
    return receipt.deliveredTo.length > 0 && !receipt.injectedAt && !receipt.deadLetteredAt
      ? [...receipt.deliveredTo]
      : [];
  }

  private deadLetteredRecipients(receipt: Receipt): string[] {
    const recipients = receipt.recipients;
    if (recipients && Object.keys(recipients).length) {
      return Object.keys(recipients).filter((inbox) => recipients[inbox]?.deadLetteredAt !== undefined);
    }
    return receipt.deadLetteredAt !== undefined ? ["(legacy)"] : [];
  }

  receipts(room: string): Receipt[] {
    return Object.values(readJson<Record<string, Receipt>>(path.join(this.roomDir(room), "receipts.json"), {}));
  }

  // ---- actors joining/leaving ----------------------------------------------

  /** Claim (or reclaim) an identity: clears a previous leftAt so mail flows again. */
  join(room: string, actor: string): void {
    if (!safeName(actor)) throw new Error(`Invalid actor name: ${actor}`);
    this.withActor(room, actor, () => {
      const actorDir = path.join(this.roomDir(room), "actors", actor);
      ensureDir(path.join(actorDir, "inbox"));
      const cursorFile = path.join(actorDir, "cursor.json");
      const cursor = readJson<ActorCursor>(cursorFile, { actor, seen: [] });
      if (cursor.leftAt !== undefined) {
        delete cursor.leftAt;
        writeJsonAtomic(cursorFile, cursor);
      }
    });
  }

  /** Heartbeat: a live watcher for this actor is present in the room. */
  touch(room: string, actor: string): void {
    this.withActor(room, actor, () => {
      const file = path.join(this.roomDir(room), "actors", actor, "cursor.json");
      const cursor = readJson<ActorCursor>(file, { actor, seen: [] });
      cursor.seenAt = Date.now();
      writeJsonAtomic(file, cursor);
    });
  }

  leave(room: string, actor: string): void {
    this.withActor(room, actor, () => {
      const cursorFile = path.join(this.roomDir(room), "actors", actor, "cursor.json");
      const cursor = readJson<ActorCursor>(cursorFile, { actor, seen: [] });
      cursor.leftAt ??= Date.now();
      writeJsonAtomic(cursorFile, cursor);
      for (const file of this.listInbox(room, actor)) {
        this.writeDeadLetterUnlocked(room, actor, file, "actor-left");
        try { fs.unlinkSync(path.join(this.inboxDir(room, actor), `${file.id}.json`)); } catch { /* gone */ }
      }
    });
    this.expireLeases(room, actor);
  }

  /**
   * Mark the actor gone without touching its inbox. A session that exits
   * cleanly uses this: the mail is still there when the session restarts, so
   * nothing has to be recovered from the dead-letter pile. Only a kick, a
   * seal or the sweep (nobody is coming back) dead-letters mail.
   */
  depart(room: string, actor: string): void {
    const actorDir = path.join(this.roomDir(room), "actors", actor);
    this.withActor(room, actor, () => {
      const cursorFile = path.join(actorDir, "cursor.json");
      ensureDir(path.join(actorDir, "inbox"));
      const cursor = readJson<ActorCursor>(cursorFile, { actor, seen: [] });
      cursor.leftAt ??= Date.now();
      writeJsonAtomic(cursorFile, cursor);
    });
    this.expireLeases(room, actor);
  }

  /** When the actor was last heard from: explicit heartbeat, else cursor mtime. */
  private actorSeenAt(room: string, actor: string, cursor: ActorCursor): number {
    if (cursor.seenAt !== undefined) return cursor.seenAt;
    try {
      return fs.statSync(path.join(this.roomDir(room), "actors", actor, "cursor.json")).mtimeMs;
    } catch { return 0; }
  }

  private isLive(room: string, actor: string, now: number, staleMs: number): boolean {
    const cursor = this.cursor(room, actor);
    if (cursor.leftAt) return false;
    return now - this.actorSeenAt(room, actor, cursor) < staleMs;
  }

  private hasFiles(dir: string): boolean {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isFile()) return true;
      if (entry.isDirectory() && this.hasFiles(path.join(dir, entry.name))) return true;
    }
    return false;
  }

  /** Reap actors whose session disappeared without leaving, then departed ones. */
  private sweepActors(now: number, staleMs: number): string[] {
    const actions: string[] = [];
    const ttl = this.config().inboxTtlMs;
    for (const dirName of fs.readdirSync(this.roomsDir)) {
      const roomPath = path.join(this.roomsDir, dirName);
      let roomStat: fs.Stats;
      try { roomStat = fs.statSync(roomPath); } catch { continue; }
      if (!roomStat.isDirectory()) continue;
      if (!fs.existsSync(path.join(roomPath, "meta.json"))) {
        // Only empty scaffolding is discarded: an orphan with real data (a
        // claim, a name, mail) may be a room whose meta.json was never written.
        if (!this.hasFiles(roomPath) && now - roomStat.mtimeMs >= ttl) {
          fs.rmSync(roomPath, { recursive: true, force: true });
          actions.push(`removed orphan room ${dirName}`);
        }
        continue;
      }
      const participants = this.participants(dirName);
      for (const actor of this.actors(dirName)) {
        const actorDir = path.join(roomPath, "actors", actor);
        const cursor = this.cursor(dirName, actor);
        const hasCursor = fs.existsSync(path.join(actorDir, "cursor.json"));
        if (hasCursor && !cursor.leftAt && now - this.actorSeenAt(dirName, actor, cursor) >= staleMs) {
          this.leave(dirName, actor);
          actions.push(`left stale actor ${dirName}/${actor}`);
          continue;
        }
        if (cursor.leftAt && now - cursor.leftAt >= ttl) {
          // A departed actor's directory is scaffolding, but two things in it
          // are not: mail still waiting (dead-letter it, never delete it) and
          // its display name (an identity, not a cache).
          for (const file of this.listInbox(dirName, actor)) {
            this.writeDeadLetterUnlocked(dirName, actor, file, "actor-left");
          }
          const keepsName = fs.existsSync(path.join(actorDir, "name.json"));
          if (keepsName) {
            fs.rmSync(path.join(actorDir, "inbox"), { recursive: true, force: true });
            // Drop the cursor (and its leftAt) so a returning session starts
            // clean, but leave the name in place.
            try { fs.unlinkSync(path.join(actorDir, "cursor.json")); } catch { /* already gone */ }
            actions.push(`cleaned actor ${dirName}/${actor} (kept name)`);
          } else {
            fs.rmSync(actorDir, { recursive: true, force: true });
            actions.push(`cleaned actor ${dirName}/${actor}`);
          }
          continue;
        }
        // Watchers create an inbox for every actor in every room. Those without
        // mail, cursor, name, alias or participation are just empty scaffolding.
        const meaningful = hasCursor
          || fs.existsSync(path.join(actorDir, "name.json"))
          || this.aliasOf(dirName, actor) !== undefined
          || this.listInbox(dirName, actor).length > 0
          || participants.has(actor);
        if (!meaningful) {
          fs.rmSync(actorDir, { recursive: true, force: true });
          actions.push(`removed idle inbox ${dirName}/${actor}`);
        }
      }
    }
    return actions;
  }

  // ---- state and leases ----------------------------------------------------

  state(room: string): Record<string, StateDoc> {
    return readJson<Record<string, StateDoc>>(path.join(this.roomDir(room), "state.json"), {});
  }

  stateGet(room: string, key: string): StateDoc | undefined {
    return this.state(room)[key];
  }

  stateCommit(
    room: string,
    key: string,
    expectedRevision: number,
    value: unknown,
    owner?: string,
  ): StateDoc {
    const dir = this.roomDir(room);
    return withLock(path.join(dir, "state.lock"), () => {
      const file = path.join(dir, "state.json");
      const docs = readJson<Record<string, StateDoc>>(file, {});
      const current = docs[key];
      if ((current?.revision ?? 0) !== expectedRevision) {
        throw new CasError(`CAS conflict for ${key}: expected ${expectedRevision}, found ${current?.revision ?? 0}`, key, current);
      }
      if (current?.owner && current.owner !== owner) {
        throw new CasError(`CAS conflict for ${key}: owned by ${current.owner}`, key, current);
      }
      const doc: StateDoc = {
        key,
        revision: expectedRevision + 1,
        value,
        updatedAt: Date.now(),
        ...(owner ? { owner } : {}),
      };
      docs[key] = doc;
      writeJsonAtomic(file, docs);
      return doc;
    });
  }

  stateWatch(room: string, key: string, afterRevision: number, timeoutMs = 5_000): StateDoc | undefined {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const doc = this.stateGet(room, key);
      if (doc && doc.revision > afterRevision) return doc;
      sleep(100);
    }
    return undefined;
  }

  leases(room: string): Record<string, Lease> {
    return readJson<Record<string, Lease>>(path.join(this.roomDir(room), "leases.json"), {});
  }

  leaseAcquire(room: string, resource: string, owner: string, ttlMs: number): Lease {
    const dir = this.roomDir(room);
    return withLock(path.join(dir, "leases.lock"), () => {
      const file = path.join(dir, "leases.json");
      const leases = readJson<Record<string, Lease>>(file, {});
      const current = leases[resource];
      const now = Date.now();
      if (current && current.expiresAt > now && current.owner !== owner) {
        throw new LeaseError(`Lease ${resource} is held by ${current.owner} until ${new Date(current.expiresAt).toISOString()}`, current);
      }
      const lease: Lease = { resource, owner, acquiredAt: now, expiresAt: now + ttlMs };
      leases[resource] = lease;
      writeJsonAtomic(file, leases);
      return lease;
    });
  }

  leaseRenew(room: string, resource: string, owner: string, ttlMs: number): Lease {
    const current = this.leases(room)[resource];
    if (!current) throw new LeaseError(`No lease for ${resource}`, undefined);
    if (current.owner !== owner) throw new LeaseError(`Lease ${resource} is held by ${current.owner}`, current);
    return this.leaseAcquire(room, resource, owner, ttlMs);
  }

  leaseRelease(room: string, resource: string, owner: string): void {
    const dir = this.roomDir(room);
    withLock(path.join(dir, "leases.lock"), () => {
      const file = path.join(dir, "leases.json");
      const leases = readJson<Record<string, Lease>>(file, {});
      const current = leases[resource];
      if (!current) return;
      if (current.owner !== owner) throw new LeaseError(`Lease ${resource} is held by ${current.owner}`, current);
      delete leases[resource];
      writeJsonAtomic(file, leases);
    });
  }

  expireLeases(room: string, owner?: string): string[] {
    const dir = this.roomDir(room);
    return withLock(path.join(dir, "leases.lock"), () => {
      const file = path.join(dir, "leases.json");
      const leases = readJson<Record<string, Lease>>(file, {});
      const expired: string[] = [];
      const now = Date.now();
      for (const [resource, lease] of Object.entries(leases)) {
        if ((lease.expiresAt <= now || (owner && lease.owner === owner))) expired.push(resource);
      }
      for (const resource of expired) delete leases[resource];
      if (expired.length) writeJsonAtomic(file, leases);
      return expired;
    });
  }

  // ---- lifecycle and GC ----------------------------------------------------

  kick(room: string, actor: string, by = "room"): RoomMeta {
    try {
      // Drop them first: the removal notice is the one thing they keep.
      this.leave(room, actor);
      const meta = this.meta(room);
      if (meta.state === "open") {
        const env: Envelope = {
          id: randomUUID(),
          schema: 1,
          room,
          from: by,
          to: actor,
          ts: Date.now(),
          kind: "status",
          text: `You have been removed from room ${room}`,
          delivery: "steer",
          // The final notice is the one message a departed actor may still get.
          labels: { event: "kicked" },
        };
        this.send(env);
        this.deliver(env, { final: true });
      }
    } catch { /* fall through */ }
    return this.meta(room);
  }

  close(room: string, reason = "explicit"): RoomMeta {
    // Broadcast a closing notice to every participant before transitioning,
    // so in-flight agents learn the room is closing even if they miss the seal.
    try {
      const meta = this.meta(room);
      if (meta.state === "open") {
        const env: Envelope = {
          id: randomUUID(),
          schema: 1,
          room,
          from: "room",
          to: "room",
          ts: Date.now(),
          kind: "status",
          text: `Room ${room} is closing: ${reason}`,
          delivery: "steer",
          labels: { event: "closed" },
        };
        this.send(env);
        this.deliver(env, { final: true });
      }
    } catch { /* fall through to transition */ }
    return this.transition(room, "open", "closing", { closeReason: reason });
  }

  reopen(room: string): RoomMeta {
    return this.transition(room, "closing", "open");
  }

  pin(room: string, until?: number): RoomMeta {
    return this.saveMeta(room, (meta) => ({
      ...meta,
      policy: { ...meta.policy, pinned: true, pinUntil: until },
    }));
  }

  unpin(room: string): RoomMeta {
    return this.saveMeta(room, (meta) => ({ ...meta, policy: { ...meta.policy, pinned: false } }));
  }

  rooms(): RoomMeta[] {
    const result: RoomMeta[] = [];
    for (const name of fs.readdirSync(this.roomsDir)) {
      try {
        const metaPath = path.join(this.roomsDir, name, "meta.json");
        if (!fs.existsSync(metaPath)) continue;
        const meta = readJson<RoomMeta | undefined>(metaPath, undefined);
        // A truncated or hand-edited meta.json must not become a room with an
        // undefined id: one bad file would otherwise poison status and GC.
        if (meta && typeof meta === "object" && typeof meta.id === "string" && Number.isFinite(meta.createdAt)) {
          // A room from a newer build is left untouched: GC must not archive or
          // delete files it does not understand.
          assertStoreSchema(name, meta);
          result.push({ ...meta, schema: meta.schema ?? STORE_SCHEMA });
        }
      } catch { /* not a room */ }
    }
    return result.sort((a, b) => a.createdAt - b.createdAt);
  }

  /**
   * Best guess at the room an actor is currently using after a reload: the
   * most recently active room where it has an inbox/alias and either received
   * mail or sent a message. Returns undefined for a fresh session.
   */
  recentRoomFor(actor: string): string | undefined {
    return this.rooms()
      .filter((meta) => {
        const received = this.receipts(meta.id).some((r) => r.deliveredTo.includes(actor));
        const sent = this.history(meta.id).some((env) => env.from === actor);
        return received || sent;
      })
      .sort((a, b) => b.lastActivityAt - a.lastActivityAt)[0]?.id;
  }

  /** Actors with evidence of participation in this room's log/mail/aliases. */
  private participants(room: string): Set<string> {
    const ids = new Set<string>();
    for (const env of this.history(room)) {
      ids.add(env.from);
      if (env.to !== "room") ids.add(env.to);
    }
    for (const receipt of this.receipts(room)) {
      for (const to of receipt.deliveredTo) ids.add(to);
    }
    for (const inbox of this.inboxNames(room)) {
      if (this.listInbox(room, inbox).length) ids.add(inbox);
      const owner = this.aliasOf(room, inbox);
      if (owner) ids.add(owner);
    }
    return ids;
  }

  status(room: string, actor?: string) {
    const meta = this.meta(room);
    const state = this.state(room);
    const receipts = this.receipts(room);
    const own = actor ?? "";
    const participants = this.participants(room);
    if (own) participants.add(own);
    return {
      meta,
      actor: own,
      displayName: own ? this.nameOf(room, own) : "",
      inboxes: this.inboxNames(room).map((inbox) => ({
        inbox,
        aliasOf: this.aliasOf(room, inbox),
        leftAt: this.cursor(room, inbox).leftAt,
        unread: this.listInbox(room, inbox).length,
      })),
      actors: [...new Set([...this.actors(room), ...(own ? [own] : [])])]
        .filter((id) => participants.has(id))
        .sort((a, b) => a.localeCompare(b))
        .map((actor) => ({
          actor,
          displayName: this.nameOf(room, actor),
          aliases: this.aliasInboxes(room, actor),
          leftAt: this.cursor(room, actor).leftAt,
          unread: this.listInbox(room, actor).length,
        })),
      aliases: this.aliasInboxes(room, own),
      /** Every inbox this client receives at: its actor id plus claimed names. */
      addresses: own ? [own, ...this.aliasInboxes(room, own)] : [],
      /** Message ids waiting for one of this client's addresses. */
      forYou: own
        ? receipts
          .filter((r) => this.pendingRecipients(r).some((inbox) => inbox === own || this.aliasOf(room, inbox) === own))
          .map((r) => r.id)
        : [],
      receipts: {
        total: receipts.length,
        // Unread means delivered to at least one live inbox and not yet
        // injected there. Delivery is judged per recipient, so one departed
        // member of a broadcast no longer hides the whole message.
        pending: receipts.filter((r) => this.pendingRecipients(r).length > 0).length,
        undeliverable: receipts.filter((r) => r.deliveredTo.length === 0 && this.deadLetteredRecipients(r).length === 0).length,
        queued: receipts
          .map((r) => ({ id: r.id, deliveredTo: this.pendingRecipients(r) }))
          .filter((entry) => entry.deliveredTo.length > 0),
        injected: receipts.filter((r) => r.deliveredTo.length > 0 && this.pendingRecipients(r).length === 0).length,
        acked: receipts.filter((r) => r.ackedAt).length,
        deadLettered: receipts.reduce((count, r) => count + this.deadLetteredRecipients(r).length, 0),
      },
      state: Object.fromEntries(Object.entries(state).map(([key, doc]) => [key, {
        revision: doc.revision,
        owner: doc.owner,
        updatedAt: doc.updatedAt,
        value: doc.value,
      }])),
      leases: this.leases(room),
    };
  }

  /** Seal -> archive (atomic rename) -> delete, all under one elected GC lock. */
  gc(options: { dryRun?: boolean; now?: number } = {}): string[] {
    const now = options.now ?? Date.now();
    return withLock(this.gcLock, () => {
      const actions: string[] = [];
      const apply = (fn: () => void, label: string) => {
        if (options.dryRun) actions.push(`would ${label}`);
        else { fn(); actions.push(label); }
      };
      const staleMs = Number(this.config().staleActorMs ?? DEFAULT_STALE_ACTOR_MS);
      const abandonedMs = Number(this.config().abandonedRoomMs ?? DEFAULT_ABANDONED_ROOM_MS);

      for (const meta of this.rooms()) {
        const room = meta.id;
        const policy = { ...DEFAULT_POLICY, ...meta.policy };
        const age = now - meta.createdAt;
        const idle = now - meta.lastActivityAt;
        const pinUntil = policy.pinUntil;
        const pinned = policy.pinned && (pinUntil === undefined || pinUntil > now);
        let state = meta.state;

        // A room nobody is watching any more is closed instead of lingering
        // forever: sessions that were abandoned never call leave().
        const liveActors = this.actors(room).filter((actor) => this.isLive(room, actor, now, staleMs));
        if (!pinned && state === "open" && liveActors.length === 0 && idle >= abandonedMs) {
          apply(() => this.close(room, "abandoned"), `closed abandoned ${room}`);
          apply(() => this.seal(room, true), `sealed ${room}`);
          state = "sealed";
        } else if (!pinned && state === "open" && (age >= policy.maxAgeMs || (policy.maxIdleMs !== undefined && idle >= policy.maxIdleMs))) {
          apply(() => this.transition(room, "open", "closing", {
            closeReason: age >= policy.maxAgeMs ? "age" : "idle",
          }), `closed ${room}`);
          // Age/idle expiry has no grace: the sweep finishes the job (retention is 0 by default).
          apply(() => this.seal(room, true), `sealed ${room}`);
          state = "sealed";
        } else if (!pinned && state === "closing" && now - (meta.closedAt ?? now) >= policy.graceMs) {
          apply(() => this.seal(room, false, now), `sealed ${room}`);
          state = "sealed";
        }

        if (state === "sealed") {
          apply(() => this.moveToArchive(room, now), `archived ${room}`);
          state = "archived";
        }
        if (state === "archived" && now - (meta.archivedAt ?? now) >= (policy.retainArchivedMs ?? 0)) {
          apply(() => this.removeArchived(room), `deleted ${room}`);
        }
      }

      for (const entry of this.archiveEntries()) {
        const policy = { ...DEFAULT_POLICY, ...entry.meta.policy };
        if (now - (entry.meta.archivedAt ?? now) >= (policy.retainArchivedMs ?? 0)) {
          apply(() => fs.rmSync(entry.dir, { recursive: true, force: true }), `deleted archived ${entry.meta.id}`);
        }
      }

      if (!options.dryRun) actions.push(...this.sweepActors(now, staleMs));
      return actions;
    }, { ttlMs: 5 * 60 * 1000 });
  }

  private seal(room: string, skipGrace = false, now = Date.now()): RoomMeta {
    const meta = this.meta(room);
    if (!skipGrace && now - (meta.closedAt ?? now) < (meta.policy.graceMs ?? DEFAULT_POLICY.graceMs)) {
      return meta;
    }
    for (const actor of this.actors(room)) this.leave(room, actor);
    return this.transition(room, "closing", "sealed");
  }

  private archivePaths(room: string): string[] {
    try {
      return fs.readdirSync(this.archiveDir)
        .filter((name) => name === room || name.startsWith(`${room}-`))
        .map((name) => path.join(this.archiveDir, name));
    } catch { return []; }
  }

  private archiveEntries(): Array<{ dir: string; meta: RoomMeta }> {
    const entries: Array<{ dir: string; meta: RoomMeta }> = [];
    for (const name of fs.readdirSync(this.archiveDir)) {
      const dir = path.join(this.archiveDir, name);
      const file = path.join(dir, "meta.json");
      if (!fs.existsSync(file)) continue;
      try { entries.push({ dir, meta: readJson<RoomMeta>(file, undefined as unknown as RoomMeta) }); } catch { /* not an archive */ }
    }
    return entries;
  }

  /**
   * Archive a sealed room. `now` comes from the sweep so archivedAt and the
   * retention check use the same clock; stamping with Date.now() here made the
   * retention window unobservable to gc({ now }).
   */
  private moveToArchive(room: string, now: number = Date.now()): void {
    this.transition(room, "sealed", "archived", { archivedAt: now });
    const destination = path.join(this.archiveDir, `${room}-${now}`);
    fs.renameSync(this.roomDir(room), destination);
  }

  private removeArchived(room: string): void {
    for (const dir of this.archivePaths(room)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    // A room left in rooms/ with archived state (interrupted rename) is safe to drop.
    const dir = this.roomDir(room);
    if (fs.existsSync(path.join(dir, "meta.json")) && this.meta(room).state === "archived") {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  delete(room: string, confirm: boolean): void {
    if (!confirm) throw new Error("room.delete requires confirm:true");
    const meta = this.meta(room);
    if (meta.state === "open") this.close(room, "manual-delete");
    if (this.meta(room).state === "closing") this.seal(room, true);
    if (fs.existsSync(path.join(this.roomDir(room), "meta.json"))) this.moveToArchiveForce(room);
    this.removeArchived(room);
  }

  private moveToArchiveForce(room: string): void {
    const current = this.meta(room);
    if (current.state !== "archived") this.transition(room, ["open", "closing", "sealed"], "archived");
    const destination = path.join(this.archiveDir, `${room}-${Date.now()}`);
    fs.renameSync(this.roomDir(room), destination);
  }

  /** Archive copy with labels redacted, for external consumers. */
  archiveSnapshot(room: string, destination: string): void {
    const labels = this.meta(room).policy.redactLabels ?? DEFAULT_POLICY.redactLabels;
    const entries = this.history(room).map((env) => redactEnvelope(env, labels));
    writeJsonAtomic(path.join(destination, "transcript.json"), entries);
  }
}
