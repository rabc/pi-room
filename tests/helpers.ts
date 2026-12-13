/**
 * Shared test fixtures. Every test gets its own temp store root, so nothing
 * leaks between cases and no test depends on the developer's real ~/.pi/agent.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { RoomAPI, RoomStore } from "../room.ts";
import { InboxWatcher, type RoomMessenger } from "../watcher.ts";

export interface Fixture {
  root: string;
  store: RoomStore;
  api: RoomAPI;
}

export function fixture(actor = "alpha"): Fixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-room-test-"));
  const store = new RoomStore(root);
  return { root, store, api: new RoomAPI(store, { actor, defaultRoom: "default" }) };
}

export interface RecordedMessage {
  content: string;
  options?: { deliverAs?: string; triggerTurn?: boolean };
}

/** Stand-in for pi.sendMessage: records what the watcher injected. */
export function messenger(): { sent: RecordedMessage[]; messenger: RoomMessenger } {
  const sent: RecordedMessage[] = [];
  return {
    sent,
    messenger: {
      sendMessage(message, options) {
        sent.push({ content: message.content, options });
      },
    },
  };
}

export interface WatcherOptions {
  room?: string;
  inbox?: string;
  messenger?: RoomMessenger;
  isIdle?: () => boolean;
  hasPendingMessages?: () => boolean;
}

export function watcher(store: RoomStore, actor: string, options: WatcherOptions = {}): InboxWatcher {
  return new InboxWatcher({
    store,
    room: options.room ?? "default",
    actor,
    inbox: options.inbox,
    messenger: options.messenger ?? messenger().messenger,
    isIdle: options.isIdle,
    hasPendingMessages: options.hasPendingMessages,
    pollMs: 10_000,
  });
}

/** The temp root of a fixture, plus a helper to read a room's dead-letter pile. */
export function deadLetters(store: RoomStore, room = "default"): string[] {
  const dir = path.join(store.roomDir(room), "dead-letter");
  return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
}
