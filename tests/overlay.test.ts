import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { renderRoomOverlay, RoomOverlay, type RoomSnapshot, type RoomTheme } from "../overlay.ts";

const theme: RoomTheme = { fg: (_color, text) => text };

function snapshot(overrides: Partial<RoomSnapshot> = {}): RoomSnapshot {
  return {
    room: "test-room-2",
    actor: "01a1f069-532f-77e3-8687-75d46f0fa890",
    displayName: "lead (coordinator)",
    aliases: ["lead"],
    profile: "task-flow",
    state: "open",
    maxAgeMs: 7 * 86_400_000,
    pinned: false,
    messages: [{
      id: "m1",
      ts: Date.UTC(2025, 0, 1, 12, 30),
      from: "01a1f09c-f0bf-713f-b0e6-98847e069c55",
      to: "test-agent",
      kind: "question",
      text: "What is 17*3?",
    }],
    pendingIds: ["m1"],
    pendingCount: 1,
    undeliverableCount: 1,
    injectedCount: 4,
    totalCount: 5,
    actors: [{
      actor: "01a1f069-532f-77e3-8687-75d46f0fa890",
      displayName: "lead (coordinator)",
      aliases: ["lead"],
      unread: 1,
    }, {
      actor: "01a1f09c-f0bf-713f-b0e6-98847e069c55",
      displayName: "test-agent",
      aliases: ["test-agent"],
      leftAt: Date.now() - 3_600_000,
      unread: 0,
    }],
    docs: [{ key: "task/ABC-42", revision: 3, owner: "lead", value: { status: "verified" } }],
    names: {
      "01a1f069-532f-77e3-8687-75d46f0fa890": "lead (coordinator)",
      "01a1f09c-f0bf-713f-b0e6-98847e069c55": "test-agent",
    },
    ...overrides,
  };
}

describe("room box overlay", () => {
  it("renders a bordered box with identity, chat, actors and state sections", () => {
    const lines = renderRoomOverlay(snapshot(), theme, { width: 80, height: 24 });
    const joined = lines.join("\n");
    assert.ok(lines[0]?.startsWith("╭") && lines[0]?.includes("room/test-room-2"));
    assert.ok(lines.at(-1)?.startsWith("╰"));
    assert.ok(!lines.at(-3)?.startsWith("├"), "no separator before the footer");
    assert.match(joined, /you: lead \(coordinator\) \(you\)/);
    assert.match(joined, /room: open · task-flow/);
    assert.match(joined, /1 unread, 4\/5 in, 1 undeliverable/);
    assert.match(joined, /CHAT/);
    assert.match(joined, /●.*test-agent → test-agent · question/);
    assert.match(joined, /What is 17\*3\?/);
    assert.match(joined, /ACTORS/);
    assert.match(joined, /● lead \(coordinator\) \(you\) · unread 1/);
    assert.match(joined, /○ test-agent · unread 0.*left 1h ago/);
    assert.match(joined, /task\/ABC-42@3 · lead · status=verified/);
    assert.match(joined, /Esc\/Enter\/q close/);
  });

  it("resolves actor ids embedded in old message bodies to display names", () => {
    const id = "01a1f09c-6e0d-77e3-8687-75da44befa6e";
    const lines = renderRoomOverlay(snapshot({
      messages: [{
        id: "old",
        ts: Date.now(),
        from: id,
        to: "room",
        kind: "handover",
        text: `Handover from ${id}`,
      }],
      names: { [id]: "QuietRaven" },
    }), theme, { width: 90, height: 18 }).join("\n");
    assert.match(lines, /Handover from QuietRaven/);
    assert.doesNotMatch(lines, /01a1f09c-6e0d/);
  });

  it("shows no active room instead of a default room", () => {
    const lines = renderRoomOverlay(snapshot({ room: undefined }), theme, {
      width: 80,
      height: 16,
    }).join("\n");
    assert.match(lines, /room \(no active room\)/);
    assert.match(lines, /no room selected · set PI_ROOM or use room=<name>/);
    assert.doesNotMatch(lines, /room\/default/);
  });

  it("keeps the box inside the requested dimensions and sanitizes message text", () => {
    const lines = renderRoomOverlay(snapshot({
      messages: [{ ...snapshot().messages[0]!, text: "one\ntwo\tthree" }],
    }), theme, { width: 52, height: 16 });
    assert.ok(lines.length <= 16);
    assert.ok(lines.at(-1)?.startsWith("╰"));
    for (const line of lines) assert.ok(line.length <= 52, `line too wide: ${line}`);
    assert.match(lines.join("\n"), /one two three/);
    assert.doesNotMatch(lines.join("\n"), /one\ntwo/);
  });

  it("shows empty sections and honors scroll", () => {
    const empty = renderRoomOverlay(snapshot({ messages: [], actors: [], docs: [] }), theme, {
      width: 70,
      height: 18,
    }).join("\n");
    assert.match(empty, /\(no messages\)/);
    assert.match(empty, /\(none\)/);
    assert.match(empty, /\(empty\)/);

    const many = snapshot({
      messages: Array.from({ length: 12 }, (_, i) => ({
        id: `m${i}`, ts: Date.now(), from: "a", to: "b", kind: "text", text: `message ${i}`,
      })),
    });
    const top = renderRoomOverlay(many, theme, { width: 80, height: 16, scroll: 0 }).join("\n");
    const down = renderRoomOverlay(many, theme, { width: 80, height: 16, scroll: 3 }).join("\n");
    assert.notEqual(top, down);
  });

  it("draws the box border with the subtle borderMuted token", () => {
    const marking = { fg: (color: string, text: string) => `<${color}>${text}</${color}>` };
    const lines = renderRoomOverlay(snapshot(), marking, { width: 80, height: 16 });
    assert.match(lines[0] ?? "", /^<borderMuted>╭/);
    assert.match(lines.at(-1) ?? "", /^<borderMuted>╰<\/borderMuted>/);
    assert.doesNotMatch(lines.join("\n"), /<(border|dim)>/);
  });

  it("leaves viewport margin so the bottom border is not clipped", () => {
    const overlay = new RoomOverlay({
      theme,
      getSnapshot: snapshot,
      done: () => {},
    });
    const lines = overlay.render(80);
    assert.ok(lines.length <= (process.stdout.rows ?? 24) - 3);
    assert.ok(lines.at(-1)?.startsWith("╰"));
    assert.ok(!lines.at(-2)?.startsWith("├"));
    overlay.dispose();
  });

  it("uses the three-column layout with a room sidebar whenever rooms exist", () => {
    const lines = renderRoomOverlay(snapshot({ rooms: ["release-train"], room: "release-train" }), theme, { width: 80, height: 20 });
    const joined = lines.join("\n");
    assert.match(joined, /ROOMS/);
    assert.match(joined, /> release-train/);
    assert.match(joined, /CHAT/);
    assert.match(joined, /ACTORS/);
    assert.match(joined, /STATE/);
    assert.ok(lines[0]?.startsWith("╭"));
    assert.ok(lines.at(-1)?.startsWith("╰"));
    for (const line of lines) assert.ok(line.length <= 80, `line too wide: ${line}`);
  });

  it("uses the whole requested width on wide terminals", () => {
    const lines = renderRoomOverlay(snapshot({ rooms: ["a", "b"] }), theme, { width: 140, height: 24 });
    assert.equal(lines[0]?.length, 140);
    for (const line of lines) assert.ok(line.length <= 140, `line too wide: ${line.length}`);
    assert.match(lines.join("\n"), /ACTORS/);
  });

  it("keeps the sections below a long chat visible in the three-column layout", () => {
    const many = snapshot({
      rooms: ["a", "b"],
      messages: Array.from({ length: 60 }, (_, i) => ({
        id: `m${i}`, ts: Date.now(), from: "a", to: "b", kind: "text", text: `message ${i}`,
      })),
    });
    const joined = renderRoomOverlay(many, theme, { width: 80, height: 20 }).join("\n");
    assert.match(joined, /ACTORS/);
    assert.match(joined, /STATE/);
    assert.match(joined, /Esc\/q close/);
  });

  it("cycles focus rooms → chat → actors and routes the arrow keys", () => {
    const switched: string[] = [];
    const overlay = new RoomOverlay({
      theme,
      getSnapshot: () => snapshot({ rooms: ["a", "b", "c"], room: "a" }),
      done: () => {},
      onSwitchRoom: (room) => switched.push(room),
    });
    overlay.handleInput("\x1b[B");
    assert.deepEqual(switched, ["b"], "down moves to the next room while the sidebar is focused");
    overlay.handleInput("\t"); // chat
    overlay.handleInput("\x1b[B");
    assert.deepEqual(switched, ["b"], "down scrolls chat instead once the chat pane is focused");
    overlay.handleInput("\t"); // actors
    overlay.handleInput("\x1b[B");
    assert.deepEqual(switched, ["b"], "down moves the actor selection once the actors pane is focused");
    overlay.handleInput("\t"); // back to rooms
    overlay.handleInput("\x1b[B");
    assert.deepEqual(switched, ["b", "b"], "tab returns focus to the sidebar");
    overlay.dispose();
  });

  it("keeps the selected actor visible while scrolling a long actor list", () => {
    const actors = Array.from({ length: 9 }, (_, i) => ({
      actor: `actor-${i}`,
      displayName: `Actor${i}`,
      aliases: [],
      unread: 0,
    }));
    const overlay = new RoomOverlay({
      theme,
      getSnapshot: () => snapshot({ rooms: ["a"], room: "a", actors }),
      done: () => {},
    });
    overlay.handleInput("\t"); // chat
    overlay.handleInput("\t"); // actors
    for (let i = 0; i < actors.length; i += 1) {
      const joined = overlay.render(80).join("\n");
      assert.match(joined, new RegExp(`> ● Actor${i}`), `Actor${i} should be visible when selected`);
      overlay.handleInput("\x1b[B");
    }
    overlay.dispose();
  });

  it("highlights the focused pane with its borders instead of a label", () => {
    const marking = { fg: (color: string, text: string) => `<${color}>${text}</${color}>` };
    const render = (focus: "rooms" | "chat" | "actors") => renderRoomOverlay(
      snapshot({ rooms: ["a", "b"] }),
      marking,
      { width: 80, height: 20, focus },
    );
    const contentLine = (lines: string[]) => lines[1] ?? "";
    const accentEdges = (line: string) => (line.match(/<accent>│<\/accent>/g) ?? []).length;

    const actors = contentLine(render("actors"));
    assert.equal(accentEdges(actors), 2, "actors pane has both of its vertical borders highlighted");
    assert.ok(actors.endsWith("<accent>│</accent>"), "right edge belongs to the actors pane");

    const rooms = contentLine(render("rooms"));
    assert.equal(accentEdges(rooms), 2);
    assert.ok(rooms.startsWith("<accent>│</accent>"), "left edge belongs to the rooms pane");

    const chat = contentLine(render("chat"));
    assert.equal(accentEdges(chat), 2);
    assert.ok(!chat.startsWith("<accent>│</accent>") && !chat.endsWith("<accent>│</accent>"));

    assert.doesNotMatch(render("actors").join("\n"), /\[(rooms|chat|actors)\]/);
  });

  it("closes the current room with c", () => {
    let closed = 0;
    const overlay = new RoomOverlay({
      theme,
      getSnapshot: () => snapshot({ rooms: ["a"], room: "a" }),
      done: () => {},
      onCloseRoom: () => { closed += 1; },
    });
    overlay.handleInput("c");
    assert.equal(closed, 1);
    overlay.dispose();
  });

  it("kicks the selected actor with k", () => {
    const kicked: string[] = [];
    const overlay = new RoomOverlay({
      theme,
      getSnapshot: () => snapshot(),
      done: () => {},
      onKick: (actor) => kicked.push(actor),
    });
    overlay.handleInput("2");
    overlay.handleInput("k");
    assert.deepEqual(kicked, ["01a1f09c-f0bf-713f-b0e6-98847e069c55"]);
    overlay.dispose();
  });

  it("reopens a closing room with o and toggles the pin with p", () => {
    const reopened: string[] = [];
    const pins: boolean[] = [];
    const overlay = new RoomOverlay({
      theme,
      getSnapshot: () => snapshot({ rooms: ["a"], room: "a", state: "closing" }),
      done: () => {},
      onReopen: () => reopened.push("reopened"),
      onPin: (pinned) => pins.push(pinned),
    });
    overlay.handleInput("o");
    assert.deepEqual(reopened, ["reopened"]);
    overlay.handleInput("p");
    assert.deepEqual(pins, [true], "an unpinned room is pinned");
    overlay.dispose();
  });

  it("leaves o alone while the room is open", () => {
    let reopened = 0;
    const overlay = new RoomOverlay({
      theme,
      getSnapshot: () => snapshot({ rooms: ["a"], room: "a", state: "open" }),
      done: () => {},
      onReopen: () => { reopened += 1; },
    });
    overlay.handleInput("o");
    assert.equal(reopened, 0, "there is nothing to reopen until the room is closing");
    overlay.dispose();
  });

  it("unpins a pinned room with p", () => {
    const pins: boolean[] = [];
    const overlay = new RoomOverlay({
      theme,
      getSnapshot: () => snapshot({ rooms: ["a"], room: "a", pinned: true }),
      done: () => {},
      onPin: (pinned) => pins.push(pinned),
    });
    overlay.handleInput("p");
    assert.deepEqual(pins, [false], "a pinned room is unpinned");
    overlay.dispose();
  });

  it("closes on the app's cancel keybinding, including terminal escape sequences", () => {
    let closed = 0;
    const kb = {
      matches(data: string, id: string) {
        return id === "tui.select.cancel" && (data === "\x1b" || data === "\x1b[27u");
      },
    };
    const overlay = new RoomOverlay({
      theme,
      keybindings: kb,
      getSnapshot: snapshot,
      done: () => { closed++; },
      tui: { requestRender() {} },
    });
    overlay.handleInput("\x1b[27u");
    assert.equal(closed, 1);
    overlay.handleInput("\x1b");
    assert.equal(closed, 2);
    overlay.dispose();
  });

  it("keeps raw escape and q as fallbacks when no keybindings are supplied", () => {
    let closed = 0;
    const overlay = new RoomOverlay({
      theme,
      getSnapshot: snapshot,
      done: () => { closed++; },
    });
    overlay.handleInput("q");
    overlay.handleInput("\x1b");
    assert.equal(closed, 2);
    overlay.dispose();
  });
});

describe("documentation example", () => {
  // The README shows a rendered box. Rendering it here keeps the example
  // honest: if the layout changes, this fails and the box must be re-rendered.
  // The anchor is built from local wall-clock parts so clock() formats the same
  // in every timezone.
  const anchor = new Date(2026, 0, 1, 22, 27, 0).getTime();
  const me = "01a1f069-532f-77e3-8687-75d46f0fa890";
  const peer = "01a1f1a4-8c02-7f3e-9b1c-2d4e6f8a0b1c";

  it("matches the box rendered in README.md", async () => {
    const readme = await import("node:fs").then((fs) => fs.readFileSync(new URL("../README.md", import.meta.url), "utf8"));
    const lines = renderRoomOverlay({
      room: "test-room-2",
      rooms: ["test-room-2", "design-review"],
      actor: me,
      displayName: "SwiftRaven",
      aliases: ["lead"],
      profile: "task-flow",
      state: "open",
      maxAgeMs: 7 * 86_400_000,
      pinned: false,
      messages: [
        { id: "m1", ts: anchor - 13 * 60_000, from: me, to: peer, kind: "question", text: "Is ABC-42 ready to merge?" },
        { id: "m2", ts: anchor - 11 * 60_000, from: peer, to: me, kind: "answer", text: "Yes: commit abc123, checks green.", replyTo: "m1" },
        { id: "m3", ts: anchor - 5 * 60_000, from: peer, to: me, kind: "artifact", text: "Pushed the fix and a regression test." },
        { id: "m4", ts: anchor, from: me, to: "room", kind: "status", text: "Merged abc123." },
      ],
      pendingIds: ["m3"],
      pendingCount: 1,
      undeliverableCount: 0,
      injectedCount: 4,
      totalCount: 5,
      actors: [
        { actor: me, displayName: "SwiftRaven", aliases: ["lead"], unread: 1 },
        { actor: peer, displayName: "test-agent", aliases: [], unread: 0, leftAt: anchor - 3_600_000 },
      ],
      docs: [{ key: "ABC-42", revision: 3, owner: "lead", value: { status: "verified" } }],
      names: { [me]: "SwiftRaven", [peer]: "test-agent" },
    }, theme, { width: 110, height: 22, now: anchor });

    const missing = lines.filter((line) => !readme.includes(line));
    assert.deepEqual(missing, [], `re-render the README box; these lines drifted:\n${missing.join("\n")}`);
  });
});
