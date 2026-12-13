import * as fs from "node:fs";
import * as path from "node:path";
import type { Envelope, InboxFile } from "./types.ts";
import type { RoomStore } from "./store.ts";

export interface RoomMessenger {
  sendMessage(
    message: { customType: string; content: string; display: boolean; details?: unknown },
    options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" },
  ): void;
}

export interface WatcherOptions {
  store: RoomStore;
  room: string;
  actor: string;
  /** Inbox directory this watcher drains; defaults to the actor id (alias inboxes differ). */
  inbox?: string;
  messenger: RoomMessenger;
  isIdle?: () => boolean;
  hasPendingMessages?: () => boolean;
  pollMs?: number;
  onInjected?: (env: InboxFile) => void;
}

export function formatRoomMessage(env: InboxFile, fromName?: string): string {
  const body = env.text ?? (env.data === undefined ? "(no body)" : JSON.stringify(env.data));
  const who = fromName ? `${fromName} (${env.from.slice(0, 8)})` : env.from;
  const lines = [`[room/${env.room}] ${who} · ${env.kind}`, body];
  if (env.expectsReply) lines.push(`Reply with: room action=reply messageId=${env.id}`);
  if (env.replyTo) lines.push(`In reply to: ${env.replyTo}`);
  return lines.join("\n");
}

/**
 * Watches one actor's inbox. The watcher runs host-side, so fs.watch sees the
 * real room store even when built-in tools are routed into a sandbox.
 */
export class InboxWatcher {
  private watcher?: fs.FSWatcher;
  private timer?: ReturnType<typeof setInterval>;
  private draining = false;
  private redeliver: InboxFile[] = [];
  private lastTouch = 0;
  private readonly pollMs: number;
  private readonly options: WatcherOptions;

  constructor(options: WatcherOptions) {
    this.options = options;
    this.pollMs = options.pollMs ?? 2_000;
  }

  start(): void {
    if (this.timer || this.watcher) return;
    const dir = this.options.store.inboxDir(this.options.room, this.inbox);
    try {
      // Watching a room means being present in it: reclaim the identity even
      // if a previous session in this pane marked the actor left.
      this.options.store.join(this.options.room, this.options.actor);
      this.touch(true);
      fs.mkdirSync(dir, { recursive: true });
      this.watcher = fs.watch(dir, () => this.scheduleDrain());
      this.watcher.on("error", () => {
        this.watcher?.close();
        this.watcher = undefined;
      });
    } catch {
      // Polling below is the backoff path when fs.watch is unavailable.
    }
    this.timer = setInterval(() => this.scheduleDrain(), this.pollMs);
    this.timer.unref?.();
    this.scheduleDrain();
  }

  stop(): void {
    this.watcher?.close();
    this.watcher = undefined;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  private scheduleDrain(): void {
    if (this.draining) return;
    this.draining = true;
    setImmediate(() => {
      this.draining = false;
      try { this.drain(); } catch { /* next poll retries */ }
    });
  }

  private get inbox(): string {
    return this.options.inbox ?? this.options.actor;
  }

  /** Throttled heartbeat so GC can tell a live session from an abandoned one. */
  private touch(force = false): void {
    const now = Date.now();
    if (!force && now - this.lastTouch < 60_000) return;
    this.lastTouch = now;
    try { this.options.store.touch(this.options.room, this.options.actor); } catch { /* best effort */ }
  }

  drain(): number {
    const { store, room, actor, messenger } = this.options;
    const inbox = this.inbox;
    const left = store.cursor(room, actor).leftAt !== undefined;
    if (!left) this.touch();
    const pending = [...this.redeliver, ...store.listInbox(room, inbox)];
    this.redeliver = [];
    let injected = 0;
    for (const env of pending) {
      // A departed actor gets no ordinary mail. Notices about the room
      // ending (kick or close) are the exception, so they still learn about it.
      if (left && env.labels?.event !== "kicked" && env.labels?.event !== "closed") continue;
      const cursor = store.cursor(room, actor);
      if (cursor.seen.includes(env.id)) {
        // Duplicate: idempotency key already delivered. Ack and delete, never inject twice.
        store.ack(room, env.id, "injected", actor);
        store.markSeen(room, actor, env.id, inbox);
        continue;
      }
      if (env.ttlMs !== undefined && Date.now() - env.ts > env.ttlMs) {
        store.ack(room, env.id, "injected", actor);
        store.markSeen(room, actor, env.id, inbox);
        continue;
      }
      if (!this.deliver(env, messenger)) {
        this.redeliver.push(env);
        continue;
      }
      // ack means injected into this transcript, not acted on.
      store.ack(room, env.id, "injected", actor);
      store.ack(room, env.id, "acked", actor);
      store.markSeen(room, actor, env.id, inbox);
      this.options.onInjected?.(env);
      injected++;
    }
    return injected;
  }

  private deliver(env: InboxFile, messenger: RoomMessenger): boolean {
    const idle = this.options.isIdle?.() ?? true;
    const pending = this.options.hasPendingMessages?.() ?? false;
    if (env.delivery === "hold" && (!idle || pending)) return false;
    // "log" enters context without triggering a turn; "hold" waits for no human prompt.
    const options = env.delivery === "log"
      ? { triggerTurn: false, deliverAs: "steer" as const }
      : env.delivery === "hold"
        ? { triggerTurn: true, deliverAs: "followUp" as const }
        : { triggerTurn: true, deliverAs: "steer" as const };
    try {
      messenger.sendMessage({
        customType: "room_message",
        content: formatRoomMessage(env, this.options.store.nameOf(this.options.room, env.from)),
        display: true,
        details: env,
      }, options);
      return true;
    } catch {
      return false;
    }
  }
}

/** Maintains one watcher per room that has an inbox for this actor. */
export class RoomWatchManager {
  private readonly watchers = new Map<string, InboxWatcher>();
  private timer?: ReturnType<typeof setInterval>;
  private readonly options: Omit<WatcherOptions, "room">;

  constructor(options: Omit<WatcherOptions, "room">) {
    this.options = options;
  }

  start(): void {
    if (this.timer) return;
    this.refresh();
    this.timer = setInterval(() => this.refresh(), 2_000);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    for (const watcher of this.watchers.values()) watcher.stop();
    this.watchers.clear();
  }

  refresh(): void {
    const rooms = this.options.store.rooms().map((meta) => meta.id);
    const wanted = new Map<string, string>();
    for (const room of rooms) {
      const aliases = this.options.store.aliasInboxes(room, this.options.actor);
      if (!this.shouldWatch(room, aliases)) continue;
      wanted.set(`${room}:${this.options.actor}`, this.options.actor);
      for (const alias of aliases) wanted.set(`${room}:${alias}`, alias);
    }
    for (const [key, watcher] of this.watchers) {
      if (!wanted.has(key)) {
        watcher.stop();
        this.watchers.delete(key);
      }
    }
    for (const [key, inbox] of wanted) {
      if (this.watchers.has(key)) continue;
      const room = key.slice(0, key.lastIndexOf(":"));
      const watcher = new InboxWatcher({ ...this.options, room, inbox });
      watcher.start();
      this.watchers.set(key, watcher);
    }
  }

  drain(): number {
    let injected = 0;
    for (const watcher of this.watchers.values()) injected += watcher.drain();
    return injected;
  }

  /**
   * Only watch rooms this actor actually uses. Watchers create an inbox in every
   * watched room, so watching everything would make every actor a member of
   * every room and keep abandoned rooms alive forever.
   */
  private shouldWatch(room: string, aliases: string[]): boolean {
    const store = this.options.store;
    const actor = this.options.actor;
    const mail = [actor, ...aliases].some((inbox) => store.listInbox(room, inbox).length > 0);
    const cursor = store.cursor(room, actor);
    // A departed actor only comes back when there is mail waiting for it.
    if (cursor.leftAt) return mail;
    if (mail || aliases.length) return true;
    if (cursor.seen.length || cursor.lastDeliveredId) return true;
    return fs.existsSync(path.join(store.roomDir(room), "actors", actor, "name.json"));
  }
}

export function asEnvelope(file: InboxFile): Envelope {
  return {
    id: file.id,
    schema: 1,
    room: file.room,
    from: file.from,
    to: "room",
    ts: file.ts,
    kind: file.kind,
    ...(file.thread ? { thread: file.thread } : {}),
    ...(file.text !== undefined ? { text: file.text } : {}),
    ...(file.data !== undefined ? { data: file.data } : {}),
    ...(file.labels ? { labels: file.labels } : {}),
    ...(file.replyTo ? { replyTo: file.replyTo } : {}),
    ...(file.expectsReply ? { expectsReply: true } : {}),
    delivery: file.delivery,
  };
}
