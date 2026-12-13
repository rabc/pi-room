/**
 * Action dispatch: `room` tool parameters in, RoomAPI calls out.
 *
 * Kept free of Pi imports so it can be tested directly — this is the layer
 * where argument handling and defaults live, and where past bugs were found.
 */
import type { Action } from "./actions.ts";
import type { RoomAPI } from "./room.ts";

export type Params = Record<string, any>;

export interface DispatchOptions {
  /** Room this session is using, when the call does not name one. */
  room?: string;
  /** Called after a claim or adopt, so the watcher picks the inbox up. */
  refresh?: () => void;
}

export async function dispatch(api: RoomAPI, p: Params, options: DispatchOptions = {}): Promise<unknown> {
  const room = (p.room as string | undefined) ?? options.room;
  switch (p.action as Action) {
    case "identity":
      return {
        actor: api.actor,
        name: api.displayName(room),
        room: room ?? api.defaultRoom,
        addresses: api.aliases(room).length ? [api.actor, ...api.aliases(room)] : [api.actor],
        aliases: api.aliases(room),
        profile: api.profileInfo(),
      };
    case "name":
      if (!p.name) throw new Error("name requires a value");
      return { name: api.name(p.name, room), actor: api.actor };
    case "send":
      return api.send({
        id: p.id, room, to: p.to, kind: p.kind, text: p.text, data: p.data,
        labels: p.labels, thread: p.thread, replyTo: p.replyTo,
        expectsReply: p.expectsReply, ttlMs: p.ttlMs, delivery: p.delivery,
      });
    case "ask":
      return await api.ask({
        room, to: p.to, kind: p.kind ?? "question", text: p.text, data: p.data,
        labels: p.labels, thread: p.thread, timeoutMs: p.timeoutMs, delivery: p.delivery,
      });
    case "reply":
      return api.reply({
        messageId: p.messageId ?? p.id, room, kind: p.kind, text: p.text,
        data: p.data, labels: p.labels,
      });
    case "ack":
      // No explicit receipt: RoomAPI defaults to the stronger `injected`, so
      // an agent ack clears unread for the addresses that received it.
      return api.ack(room, p.messageId ?? p.id, p.receipt);
    case "history":
      return api.history({
        room, thread: p.thread, kind: p.kind, since: p.since, limit: p.limit,
      });
    case "status":
      return api.status(room);
    case "claim":
      if (!p.name) throw new Error("claim requires name");
      api.claim(p.name, room);
      // Drains anything already sitting in that name's inbox.
      options.refresh?.();
      return { claimed: p.name, actor: api.actor, aliases: api.aliases(room) };
    case "release":
      if (!p.name) throw new Error("release requires name");
      return { released: api.release(p.name, room) };
    case "adopt": {
      const id = p.messageId ?? p.id;
      if (!id) throw new Error("adopt requires the message id (messageId or id)");
      const adopted = api.adopt(id, room);
      if (!adopted) throw new Error(`No stranded message ${id} in room ${room ?? api.defaultRoom}`);
      options.refresh?.();
      return { adopted: id, from: adopted.from, kind: adopted.kind, text: adopted.text };
    }
    case "state_get":
      if (!p.key) throw new Error("state_get requires key");
      return api.stateGet(room, p.key) ?? { key: p.key, revision: 0, value: undefined };
    case "state_commit":
      if (!p.key) throw new Error("state_commit requires key");
      return api.stateCommit(room, p.key, p.expectedRevision ?? 0, p.value);
    case "reopen":
      return api.reopen(room);
    case "pin": {
      const until = p.until;
      // A pin that lapses needs a real timestamp: NaN would never come due.
      if (until !== undefined && (typeof until !== "number" || !Number.isFinite(until))) {
        throw new Error("pin until must be a unix millisecond timestamp");
      }
      return api.pin(room, until);
    }
    case "unpin":
      return api.unpin(room);
    case "rooms":
      return api.rooms();
    default:
      throw new Error(`Unknown action ${p.action}`);
  }
}
