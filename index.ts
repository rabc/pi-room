/**
 * pi-room — generic agent rooms for Pi sessions.
 *
 * Core: envelopes, idempotent inbox injection, receipts, revisioned state,
 * guards and lifecycle/GC. Workflow meaning (tickets, review queues,
 * ...) lives in project-local profiles under <project>/.pi/room/.
 *
 * Everything here runs host-side: the room store and fs.watch keep working
 * even when built-in tools are routed into a sandbox.
 */
import { CONFIG_DIR_NAME, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { ACTIONS, type Action } from "./actions.ts";
import { dispatch } from "./dispatch.ts";
import { checkGuards } from "./guards.ts";
import { RoomOverlay, type RoomSnapshot } from "./overlay.ts";
import { loadProfile } from "./profile.ts";
import { RoomAPI, RoomStore } from "./room.ts";
import { safeName } from "./types.ts";
import { RoomWatchManager } from "./watcher.ts";


const actionSchema = Type.Union(ACTIONS.map((action) => Type.Literal(action)));
const deliverySchema = Type.Union([Type.Literal("steer"), Type.Literal("hold"), Type.Literal("log")]);

function sanitizeActor(value: string): string {
  if (safeName(value)) return value;
  const cleaned = value.replace(/[^A-Za-z0-9._-]/g, "-").replace(/^-+/, "").slice(0, 80);
  return cleaned || `pi-${process.pid}`;
}

function jsonResult(value: unknown, details?: Record<string, unknown>) {
  // JSON.stringify(undefined) is undefined, which crashes pi's result renderer.
  const text = value === undefined ? "null" : JSON.stringify(value, null, 2);
  return {
    content: [{ type: "text" as const, text }],
    details: details ?? (value && typeof value === "object" ? value as Record<string, unknown> : {}),
  };
}

function errorResult(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return {
    content: [{ type: "text" as const, text: `room failed: ${message}` }],
    details: { error: message },
    isError: true,
  };
}

export default function (pi: ExtensionAPI) {
  const store = new RoomStore(process.env.PI_ROOM_DIR || undefined);
  // Identity is the session id, never the environment: two sessions sharing an
  // env actor would share one inbox, one cursor and one name claim.
  let api = new RoomAPI(store, {
    actor: `pi-${process.pid}`,
    defaultRoom: process.env.PI_ROOM || store.config().defaultRoom,
  });
  let watchManager: RoomWatchManager | undefined;
  let gcTimer: ReturnType<typeof setInterval> | undefined;
  let statusTimer: ReturnType<typeof setInterval> | undefined;
  let uiCtx: ExtensionContext | undefined;
  let profileMarker = "";
  let sessionRoom: string | undefined = process.env.PI_ROOM || undefined;

  const roomScopedActions = new Set<Action>([
    "identity", "name", "status", "send", "ask", "reply", "ack", "history",
    "claim", "release", "adopt", "state_get", "state_commit",
    "reopen", "pin", "unpin",
  ]);

  const noteRoom = (action: Action, explicit?: string) => {
    if (explicit && safeName(explicit)) sessionRoom = explicit;
    else if (!explicit && !sessionRoom && roomScopedActions.has(action)) sessionRoom = api.defaultRoom;
  };

  let lastStatus = "";

  const statusText = (room = sessionRoom): string => {
    if (!room) return "room: none";
    // The cheap view, not the whole status document: this runs on a timer.
    const unread = api.unread(room);
    return `room: ${unread.pending} unread · you=${unread.displayName}`;
  };

  const refreshStatus = () => {
    const text = statusText();
    if (text === lastStatus) return;
    lastStatus = text;
    if (uiCtx?.hasUI) uiCtx.ui.setStatus?.("pi-room", text);
  };

  const buildSnapshot = (room = sessionRoom): RoomSnapshot => {
    if (!room) {
      return {
        room: undefined,
        rooms: store.rooms().map((meta) => meta.id),
        actor: api.actor,
        displayName: api.displayName(api.defaultRoom),
        aliases: [],
        state: "open",
        maxAgeMs: 7 * 86_400_000,
        pinned: false,
        messages: [],
        pendingIds: [],
        pendingCount: 0,
        undeliverableCount: 0,
        injectedCount: 0,
        totalCount: 0,
        actors: [],
        docs: [],
        names: {},
      };
    }
    const status = api.status(room);
    const messages = api.history({ room, limit: 40 });
    const names: Record<string, string> = {};
    names[api.actor] = status.displayName || api.displayName(room);
    for (const actor of status.actors) names[actor.actor] = actor.displayName;
    for (const message of messages) {
      names[message.from] ??= api.nameOf(message.from, room);
      if (message.to !== "room") names[message.to] ??= api.nameOf(message.to, room);
    }
    const shownActors = new Map(status.actors.map((actor) => [actor.actor, actor]));
    if (!shownActors.has(api.actor)) {
      shownActors.set(api.actor, {
        actor: api.actor,
        displayName: status.displayName || api.displayName(room),
        aliases: status.aliases,
        leftAt: undefined,
        unread: 0,
      });
    }
    return {
      room,
      rooms: store.rooms().map((meta) => meta.id),
      actor: api.actor,
      displayName: names[api.actor] ?? api.actor.slice(0, 8),
      aliases: status.aliases,
      profile: api.profile?.name,
      state: status.meta.state,
      maxAgeMs: status.meta.policy.maxAgeMs ?? 7 * 86_400_000,
      pinned: status.meta.policy.pinned ?? false,
      messages,
      pendingIds: status.receipts.queued.map((item) => item.id),
      pendingCount: status.receipts.pending,
      undeliverableCount: status.receipts.undeliverable,
      injectedCount: status.receipts.injected,
      totalCount: status.receipts.total,
      actors: [...shownActors.values()].map((actor) => ({
        actor: actor.actor,
        displayName: actor.displayName,
        aliases: actor.aliases,
        leftAt: actor.leftAt,
        unread: actor.unread,
      })),
      docs: Object.entries(status.state).map(([key, doc]) => ({
        key,
        revision: doc.revision,
        owner: doc.owner,
        value: doc.value,
      })),
      names,
    };
  };

  pi.registerTool({
    name: "room",
    label: "Room",
    description:
      "Message bus between agent sessions. Send, ask, reply, ack, read history and status, and claim the name other sessions address you by. Omit `to` to broadcast to the room; kind defaults to `text`, and how a profile maps kinds to delivery is opaque. The state_* actions are experimental: they exist so a profile's guards can be advanced.",
    promptSnippet: "Exchange typed, receipt-tracked messages with other agent sessions through a room",
    promptGuidelines: [
      "Start with room action=identity to learn your actor id and addresses, then room action=status for unread mail before sending anything.",
      "Use room action=send for durable handoffs between agents; do not rely on prose pasted into another tab.",
      "Use room action=reply with the messageId when a message expectsReply, then ack it.",
    ],
    parameters: Type.Object({
      action: actionSchema,
      room: Type.Optional(Type.String({ description: "Room name; defaults to the room this session is using" })),
      to: Type.Optional(Type.String({ description: "Recipient actor id or claimed name. Omit for a room broadcast" })),
      kind: Type.Optional(Type.String({
        description:
          "Message kind. Core kinds: text, question, answer, status, ack, error, presence; a profile adds its own. Defaults to text",
      })),
      text: Type.Optional(Type.String({ description: "Message body" })),
      data: Type.Optional(Type.Any({ description: "Opaque JSON payload" })),
      labels: Type.Optional(Type.Record(Type.String(), Type.String(), { description: "String labels, e.g. {ref, phase}" })),
      thread: Type.Optional(Type.String({ description: "Thread key; replies inherit it" })),
      replyTo: Type.Optional(Type.String({ description: "Id of the message being answered, when not using action=reply" })),
      messageId: Type.Optional(Type.String({ description: "Target message id for reply, ack and adopt" })),
      id: Type.Optional(Type.String({ description: "Message id for send (idempotency key) or an alias of messageId" })),
      name: Type.Optional(Type.String({ description: "Display name (action=name) or alias to claim/release" })),
      expectsReply: Type.Optional(Type.Boolean({ description: "Mark the message as needing an answer" })),
      delivery: Type.Optional(deliverySchema),
      ttlMs: Type.Optional(Type.Number({ description: "Drop the message if it is not delivered within this window" })),
      timeoutMs: Type.Optional(Type.Number({ description: "How long ask blocks, default 10000" })),
      receipt: Type.Optional(Type.Union([Type.Literal("injected"), Type.Literal("acked")])),
      limit: Type.Optional(Type.Number({ description: "Maximum entries returned by history" })),
      since: Type.Optional(Type.Number({ description: "History lower bound, unix milliseconds" })),
      key: Type.Optional(Type.String({ description: "State document key for state_get and state_commit" })),
      value: Type.Optional(Type.Any({ description: "State document value" })),
      expectedRevision: Type.Optional(Type.Number({ description: "Revision you last read; 0 when creating the document" })),
      until: Type.Optional(Type.Number({ description: "Pin expiry for action=pin, unix milliseconds; omit to pin indefinitely" })),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
      const p = params as Record<string, any>;
      try {
        noteRoom(p.action as Action, typeof p.room === "string" ? p.room : undefined);
        const room = (p.room as string | undefined) ?? sessionRoom;
        const result = await dispatch(api, p, {
          room,
          // A claim or adopt makes a new inbox live, so refresh the watchers.
          refresh: () => watchManager?.refresh(),
        });
        return jsonResult(result);
      } catch (error) {
        return errorResult(error);
      }
    },
  });

  pi.registerCommand("room", {
    description: "Open the room box: rooms, chat, actors and state (Esc to close)",
    handler: async (args, ctx) => {
      if (args.trim() === "hide") {
        ctx.ui.setWidget?.("pi-room", undefined);
        ctx.ui.setStatus?.("pi-room", undefined);
        return;
      }
      if (!ctx.hasUI) {
        ctx.ui.notify(statusText(), "info");
        return;
      }
      await ctx.ui.custom<void>(
        (tui, theme, keybindings, done) => new RoomOverlay({
          theme,
          tui,
          keybindings,
          done,
          getSnapshot: () => buildSnapshot(),
          onSwitchRoom: (nextRoom) => { sessionRoom = nextRoom; refreshStatus(); },
          onKick: (actor) => { try { api.kick(sessionRoom, actor); ctx.ui.notify?.(`kicked ${actor}`, "info"); } catch (error) { ctx.ui.notify?.(String(error), "warning"); } },
          onCloseRoom: () => { try { api.close(sessionRoom, "manual"); ctx.ui.notify?.(`closed ${sessionRoom}`, "info"); } catch (error) { ctx.ui.notify?.(String(error), "warning"); } },
          onReopen: () => { try { api.reopen(sessionRoom); ctx.ui.notify?.(`reopened ${sessionRoom}`, "info"); } catch (error) { ctx.ui.notify?.(String(error), "warning"); } },
          onPin: (pinned) => {
            try {
              if (pinned) api.pin(sessionRoom); else api.unpin(sessionRoom);
              ctx.ui.notify?.(`${pinned ? "pinned" : "unpinned"} ${sessionRoom}`, "info");
            } catch (error) { ctx.ui.notify?.(String(error), "warning"); }
          },
        }),
        { overlay: true, overlayOptions: { width: "80%", minWidth: 50 } },
      );
      refreshStatus();
    },
  });

  pi.on("session_start", async (_event, ctx) => {
    uiCtx = ctx;
    const configuredRoom = process.env.PI_ROOM || store.config().defaultRoom;
    sessionRoom = process.env.PI_ROOM || undefined;
    const sessionId = ctx.sessionManager?.getSessionId?.();
    api = new RoomAPI(store, {
      actor: sanitizeActor(sessionId || `pi-${process.pid}`),
      defaultRoom: configuredRoom,
    });
    const recent = store.recentRoomFor(api.actor);
    if (!sessionRoom) sessionRoom = recent;
    // Rejoin the room this actor used last: a clean shutdown marks it left,
    // and its mail must still be waiting in the inbox on the next start.
    if (sessionRoom) {
      try { store.join(sessionRoom, api.actor); } catch { /* invalid room */ }
    }

    try {
      const profile = await loadProfile({
        cwd: ctx.cwd,
        trusted: ctx.isProjectTrusted(),
        configDirName: CONFIG_DIR_NAME,
      });
      api.profile = profile;
      if (profile) {
        profileMarker = `<room-profile name="${profile.name}">`;
        ctx.ui.notify?.(`pi-room profile: ${profile.name}`, "info");
      } else {
        profileMarker = "";
      }
    } catch (error) {
      profileMarker = "";
      ctx.ui.notify?.(`pi-room profile not loaded: ${error instanceof Error ? error.message : String(error)}`, "warning");
    }

    try {
      const actions = store.gc({ dryRun: false });
      if (actions.length) ctx.ui.notify?.(`pi-room gc: ${actions.join(", ")}`, "info");
    } catch { /* another session may hold the lock */ }

    if (!gcTimer) {
      gcTimer = setInterval(() => {
        try { store.gc(); } catch { /* try next hour */ }
      }, 60 * 60 * 1000);
      gcTimer.unref?.();
    }

    watchManager?.stop();
    watchManager = new RoomWatchManager({
      store,
      actor: api.actor,
      messenger: pi as unknown as import("./watcher.ts").RoomMessenger,
      isIdle: () => ctx.isIdle(),
      hasPendingMessages: () => ctx.hasPendingMessages?.() ?? false,
      onInjected: (env) => {
        // Mail arriving in a room makes that the session's current room.
        sessionRoom = env.room;
        refreshStatus();
      },
    });
    watchManager.start();
    if (!statusTimer) {
      statusTimer = setInterval(refreshStatus, 5_000);
      statusTimer.unref?.();
    }
    refreshStatus();
  });

  pi.on("before_agent_start", (event) => {
    if (!profileMarker || event.systemPrompt.includes(profileMarker)) return undefined;
    const hint = api.profile?.promptHint ?? "";
    return {
      systemPrompt: `${event.systemPrompt}\n\n${profileMarker}\n${hint}\n</room-profile>`,
    };
  });

  pi.on("tool_call", (event) => {
    const blocked = checkGuards({
      profile: api.profile,
      store,
      room: sessionRoom ?? api.defaultRoom,
      toolName: event.toolName,
      toolInput: event.input as Record<string, unknown>,
    });
    return blocked;
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    watchManager?.stop();
    watchManager = undefined;
    if (gcTimer) clearInterval(gcTimer);
    gcTimer = undefined;
    if (statusTimer) clearInterval(statusTimer);
    statusTimer = undefined;
    uiCtx = undefined;
    for (const meta of store.rooms()) {
      // depart, not leave: an exiting session keeps its inbox so a restart
      // picks the mail up instead of finding it in dead-letter.
      if (store.actors(meta.id).includes(api.actor)) store.depart(meta.id, api.actor);
    }
    if (ctx.hasUI) {
      ctx.ui.setStatus?.("pi-room", undefined);
      ctx.ui.setWidget?.("pi-room", undefined);
    }
  });
}
