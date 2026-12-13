/**
 * Read-only bordered room overlay: a three-pane box drawn over the transcript.
 * No runtime Pi imports: the renderer is plain strings, so it is easy to test.
 */

export interface RoomTheme {
  fg(color: string, text: string): string;
}

export interface OverlayMessage {
  id: string;
  ts: number;
  from: string;
  to: string;
  kind: string;
  text?: string;
  replyTo?: string;
  delivery?: string;
}

export interface RoomSnapshot {
  room?: string;
  rooms?: string[];
  selectedActor?: string;
  actor: string;
  displayName: string;
  aliases: string[];
  profile?: string;
  state: "open" | "closing" | "sealed" | "archived" | "deleted";
  maxAgeMs: number;
  pinned: boolean;
  messages: OverlayMessage[];
  pendingIds: string[];
  pendingCount: number;
  undeliverableCount: number;
  injectedCount: number;
  totalCount: number;
  actors: Array<{
    actor: string;
    displayName: string;
    aliases: string[];
    leftAt?: number;
    unread: number;
  }>;
  docs: Array<{ key: string; revision: number; owner?: string; value: unknown }>;
  names: Record<string, string>;
}

function sanitize(value: string): string {
  return value.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
}

function truncate(value: string, width: number): string {
  return value.length <= width ? value : `${value.slice(0, Math.max(0, width - 1))}…`;
}

function wrap(value: string, width: number): string[] {
  const text = sanitize(value);
  if (!text) return [];
  if (text.length <= width) return [text];
  const lines: string[] = [];
  let rest = text;
  while (rest.length > width) {
    const at = rest.lastIndexOf(" ", width);
    const cut = at > 0 ? at : width;
    lines.push(rest.slice(0, cut));
    rest = rest.slice(cut).trimStart();
  }
  if (rest) lines.push(rest);
  return lines;
}

function clock(ts: number): string {
  return new Date(ts).toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", hour12: false });
}

function truncated(lines: string[], budget: number): string[] {
  if (lines.length <= budget) return lines;
  if (budget <= 1) return [lines[lines.length - 1]!];
  return [`… ${lines.length - budget + 1} more`, ...lines.slice(-(budget - 1))];
}

/** A window of lines that always keeps `selected` visible. */
function windowed(lines: string[], selected: number, budget: number): string[] {
  if (lines.length <= budget) return lines;
  if (budget <= 1) return [lines[Math.min(selected, lines.length - 1)] ?? lines[lines.length - 1]!];
  const start = Math.max(0, Math.min(selected - Math.floor(budget / 2), lines.length - budget));
  return lines.slice(start, start + budget);
}

function age(ts: number, now = Date.now()): string {
  const delta = ts - now;
  const seconds = Math.abs(Math.round(delta / 1000));
  const text = seconds < 60 ? `${seconds}s` : seconds < 3600 ? `${Math.floor(seconds / 60)}m` : `${Math.floor(seconds / 3600)}h`;
  return delta >= 0 ? `in ${text}` : `${text} ago`;
}

function valueSummary(value: unknown): string {
  if (typeof value === "string") return value;
  if (value && typeof value === "object") {
    const object = value as Record<string, unknown>;
    for (const key of ["status", "state", "phase", "reason"]) {
      if (typeof object[key] === "string") return `${key}=${object[key]}`;
    }
  }
  return JSON.stringify(value ?? null);
}

export interface RoomOverlayLinesOptions {
  width?: number;
  height?: number;
  scroll?: number;
  now?: number;
  focus?: "rooms" | "chat" | "actors";
}

/** Returns the full box as styled strings. Pure so tests can assert its content. */
export function renderRoomOverlay(
  snapshot: RoomSnapshot,
  theme: RoomTheme,
  options: RoomOverlayLinesOptions = {},
): string[] {
  const width = Math.max(50, options.width ?? process.stdout.columns ?? 90);
  const inner = width - 2;
  // The overlay is at most 80 columns wide by default (pi clamps it), so a
  // "multiple rooms or 95+" gate made the sidebar almost unreachable. Any
  // room list is enough to make the sidebar meaningful.
  const hasRoomList = Array.isArray(snapshot.rooms) && snapshot.rooms.length > 0;
  if (inner >= 60 && hasRoomList) return renderWideLayout(snapshot, theme, options, inner);
  const rows = process.stdout.rows ?? 24;
  const height = Math.max(12, options.height ?? rows - 4);
  const contentHeight = height;
  // Pi themes provide a dedicated token for subtle borders; "border" and
  // "dim" can both render bright white depending on the active theme.
  const border = (text: string) => theme.fg("borderMuted", text);
  const line = (plain: string, color?: string) => {
    const text = truncate(plain, inner - 1);
    const spaces = " ".repeat(Math.max(0, inner - 1 - text.length));
    return `${border("│")} ${color ? theme.fg(color, text) : text}${spaces}${border("│")}`;
  };
  const separator = () => `${border("├")}${"─".repeat(inner)}${border("┤")}`;

  const title = snapshot.room ? ` room/${snapshot.room} ` : " room (no active room) ";
  const dashCount = Math.max(0, inner - title.length);
  const left = Math.floor(dashCount / 2);
  const header = `${border(`╭${"─".repeat(left)}`)}${theme.fg("accent", title)}${border(`${"─".repeat(dashCount - left)}╮`)}`;
  const footer = `${border("╰")}${"─".repeat(inner)}${border("╯")}`;

  const me = `${snapshot.displayName} (you)`;
  const identity = `you: ${me}${snapshot.aliases.length ? ` · aliases ${snapshot.aliases.join(", ")}` : ""} · id ${snapshot.actor.slice(0, 8)}…`;
  const stats = snapshot.room
    ? `room: ${snapshot.state} · ${snapshot.profile ?? "no profile"} · ${Math.round(snapshot.maxAgeMs / 86_400_000)}d${snapshot.pinned ? " · pinned" : ""} · mail ${snapshot.pendingCount} unread, ${snapshot.injectedCount}/${snapshot.totalCount} in${snapshot.undeliverableCount ? `, ${snapshot.undeliverableCount} undeliverable` : ""}`
    : "no room selected · set PI_ROOM or use room=<name> in a room call";

  // Chat lines first, then actors and state. Scroll only applies to chat.
  const pending = new Set(snapshot.pendingIds);
  const shortName = (id: string) => snapshot.names[id] ?? (id.length <= 24 ? id : id.slice(0, 8));
  const displayMentions = (text: string) => {
    let result = text;
    for (const [id, name] of Object.entries(snapshot.names)) {
      if (id.length >= 8 && name !== id) result = result.split(id).join(name);
    }
    return result;
  };
  const chatBlocks: string[][] = [];
  for (const message of snapshot.messages) {
    const from = shortName(message.from);
    const to = message.to === "room" ? "room" : shortName(message.to);
    const marker = pending.has(message.id) ? "● " : "  ";
    const head = `${marker}${clock(message.ts)} ${from} → ${to} · ${message.kind}`;
    const body = displayMentions(sanitize(message.text ?? (message.delivery ? `[${message.delivery}]` : "")));
    const blocks = [head, ...wrap(body, Math.max(10, inner - 8)).map((part) => `      ${part}`)];
    if (message.replyTo) blocks.push(`      ↳ reply to ${message.replyTo.slice(0, 8)}`);
    chatBlocks.push(blocks);
  }

  const roomLines = snapshot.rooms && snapshot.rooms.length
    ? `rooms: ${snapshot.rooms.map((room) => (room === snapshot.room ? `[${room}]` : room)).join("  ")}`
    : "";

  const actorLines = snapshot.actors.map((actor) => {
    const presence = actor.leftAt ? "○" : "●";
    const selected = actor.actor === snapshot.selectedActor ? "> " : "";
    const suffix = actor.leftAt ? ` · left ${age(actor.leftAt, options.now)}` : "";
    const aliases = actor.aliases.length ? ` · as ${actor.aliases.join(",")}` : "";
    return `${selected}${presence} ${actor.displayName}${actor.actor === snapshot.actor ? " (you)" : ""} · unread ${actor.unread}${aliases}${suffix}`;
  });
  const stateLines = [
    ...snapshot.docs.map((doc) => `${doc.key}@${doc.revision}${doc.owner ? ` · ${doc.owner}` : ""} · ${valueSummary(doc.value)}`),
  ];

  // Header, 2 info rows, 3 separators, 3 headings, legend and bottom border.
  const hasRooms = Boolean(roomLines);
  const chrome = hasRooms ? 12 : 11;
  const budget = Math.max(3, contentHeight - chrome);
  const actorBudget = Math.max(1, Math.min(actorLines.length, Math.floor(budget * 0.3) || 1));
  const stateBudget = Math.max(1, Math.min(stateLines.length, Math.floor(budget * 0.3) || 1));
  const chatBudget = Math.max(1, budget - actorBudget - stateBudget);
  const scroll = Math.max(0, Math.min(options.scroll ?? 0, Math.max(0, chatBlocks.length - chatBudget)));
  const shown = chatBlocks.slice(scroll, scroll + chatBudget).flat().slice(0, chatBudget);
  const visibleActors = truncated(actorLines, actorBudget);
  const visibleState = truncated(stateLines, stateBudget);

  const lines: string[] = [
    header,
    line(identity, "accent"),
    line(stats, "muted"),
    ...(hasRooms ? [line(roomLines, "muted")] : []),
    separator(),
    line("CHAT", "accent"),
    ...(shown.length ? shown.map((entry) => line(entry, entry.startsWith("●") ? "warning" : undefined)) : [line("(no messages)", "muted")]),
  ];
  lines.push(separator(), line("ACTORS", "accent"));
  lines.push(...(visibleActors.length ? visibleActors.map((entry) => line(entry)) : [line("(none)", "muted")]));
  lines.push(separator(), line("STATE", "accent"));
  lines.push(...(visibleState.length ? visibleState.map((entry) => line(entry)) : [line("(empty)", "muted")]));
  lines.push(line("Esc/Enter/q close · ↑↓ navigate · r refresh · tab pane · [ ] rooms · 1-9 actor · k kick · c close room · o reopen · p pin", "muted"));
  lines.push(footer);

  return lines.slice(0, height);
}

export interface RoomOverlayKeys {
  matches(data: string, id: string): boolean;
}

export interface RoomOverlayOptions {
  theme: RoomTheme;
  getSnapshot: () => RoomSnapshot;
  done: (result?: undefined) => void;
  tui?: { requestRender(): void };
  keybindings?: RoomOverlayKeys;
  onSwitchRoom?: (room: string) => void;
  onKick?: (actor: string) => void;
  onCloseRoom?: () => void;
  onReopen?: () => void;
  onPin?: (pinned: boolean) => void;
}

/** Minimal Focusable component for ctx.ui.custom(..., { overlay: true }). */
export class RoomOverlay {
  focused = false;
  private scroll = 0;
  private focus: "rooms" | "chat" | "actors" = "rooms";
  private selectedActorIndex = 0;
  private timer?: ReturnType<typeof setInterval>;
  private snapshot: RoomSnapshot;
  private readonly options: RoomOverlayOptions;

  constructor(options: RoomOverlayOptions) {
    this.options = options;
    this.snapshot = options.getSnapshot();
    this.timer = setInterval(() => {
      this.snapshot = options.getSnapshot();
      options.tui?.requestRender();
    }, 1_000);
    this.timer.unref?.();
  }

  handleInput(data: string): void {
    const kb = this.options.keybindings;
    const cancel = kb
      ? kb.matches(data, "tui.select.cancel")
      : data === "\x1b" || data === "\x03";
    const confirm = kb
      ? kb.matches(data, "tui.select.confirm")
      : data === "\r" || data === "\n";
    if (cancel || confirm || data === "q" || data === "Q") {
      this.options.done();
      return;
    }
    const up = kb ? kb.matches(data, "tui.select.up") : data === "\x1b[A";
    const down = kb ? kb.matches(data, "tui.select.down") : data === "\x1b[B";
    const rooms = this.snapshot.rooms ?? [];
    const moveRoom = (delta: number) => {
      if (rooms.length < 2) return;
      const current = Math.max(0, rooms.indexOf(this.snapshot.room ?? ""));
      const next = (current + delta + rooms.length) % rooms.length;
      this.options.onSwitchRoom?.(rooms[next]);
      this.snapshot = this.options.getSnapshot();
    };
    if (data === "\t") {
      this.focus = this.focus === "rooms" ? "chat" : this.focus === "chat" ? "actors" : "rooms";
    } else if (this.focus === "rooms" && (up || down)) {
      moveRoom(up ? -1 : 1);
    } else if (this.focus === "chat" && up) {
      this.scroll = Math.max(0, this.scroll - 1);
    } else if (this.focus === "chat" && down) {
      this.scroll += 1;
    } else if (this.focus === "actors" && (up || down)) {
      const count = this.snapshot.actors?.length ?? 0;
      if (count) this.selectedActorIndex = (this.selectedActorIndex + (up ? -1 : 1) + count) % count;
    } else if (data === "r") {
      this.snapshot = this.options.getSnapshot();
    } else if (data === "[") {
      moveRoom(-1);
    } else if (data === "]") {
      moveRoom(1);
    } else if (/^[1-9]$/.test(data)) {
      const index = Number(data) - 1;
      if (index < (this.snapshot.actors?.length ?? 0)) this.selectedActorIndex = index;
    } else if (data === "k" || data === "K") {
      const actors = this.snapshot.actors ?? [];
      if (this.selectedActorIndex < actors.length) {
        const selected = actors[this.selectedActorIndex];
        if (selected && selected.actor !== this.snapshot.actor) this.options.onKick?.(selected.actor);
        this.snapshot = this.options.getSnapshot();
      }
    } else if (data === "c" || data === "C") {
      this.options.onCloseRoom?.();
      this.snapshot = this.options.getSnapshot();
    } else if (data === "o" || data === "O") {
      // Only a closing room has something to reopen; anything else is a no-op.
      if (this.snapshot.state === "closing") this.options.onReopen?.();
      this.snapshot = this.options.getSnapshot();
    } else if (data === "p" || data === "P") {
      this.options.onPin?.(!this.snapshot.pinned);
      this.snapshot = this.options.getSnapshot();
    }
    this.options.tui?.requestRender();
  }

  render(width: number): string[] {
    // The overlay viewport is shorter than the terminal (status/editor rows).
    // Leave margin so the bottom border is never clipped.
    const rows = process.stdout.rows ?? 24;
    const actors = this.snapshot.actors ?? [];
    if (this.selectedActorIndex >= actors.length) this.selectedActorIndex = Math.max(0, actors.length - 1);
    const selectedActor = actors.length ? actors[this.selectedActorIndex]?.actor : undefined;
    const snapshot = { ...this.snapshot, selectedActor };
    return renderRoomOverlay(snapshot, this.options.theme, {
      width,
      height: Math.max(12, rows - 4),
      scroll: this.scroll,
      focus: this.focus,
    });
  }

  invalidate(): void {}
  dispose(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }
}

function padRight(value: string, width: number): string {
  const text = value.length <= width ? value : value.slice(0, Math.max(0, width - 1)) + "…";
  return text + " ".repeat(Math.max(0, width - text.length));
}

function renderWideLayout(
  snapshot: RoomSnapshot,
  theme: RoomTheme,
  options: RoomOverlayLinesOptions,
  inner: number,
): string[] {
  const rows = process.stdout.rows ?? 24;
  const height = Math.max(12, options.height ?? rows - 4);
  // Top border, pane rows, separator, footer, bottom border.
  const paneRows = height - 4;
  const border = (text: string) => theme.fg("borderMuted", text);
  const focus = options.focus ?? "rooms";

  // Three columns: rooms | chat | actors.
  const sidebarWidth = Math.max(12, Math.min(22, Math.floor(inner * 0.22)));
  // The right pane has to fit "<key>@<rev> · <owner> · status=<value>" and
  // "<name> (you) · <unread> · as <alias>": a 30-column cap truncated both.
  const actorWidth = Math.max(18, Math.min(38, Math.floor(inner * 0.32)));
  const chatWidth = inner - sidebarWidth - actorWidth - 2;

  // Left column: room list plus which pane owns the arrow keys.
  const left: string[] = ["ROOMS"];
  const rooms = snapshot.rooms && snapshot.rooms.length ? snapshot.rooms : (snapshot.room ? [snapshot.room] : []);
  for (const room of rooms) {
    const marker = room === snapshot.room ? ">" : " ";
    left.push(`${marker} ${truncate(room, sidebarWidth - 2)}`);
  }
  left.push("");
  while (left.length < paneRows) left.push("");

  // Middle column: identity, stats, chat.
  const me = `${snapshot.displayName} (you)`;
  const identity = `you: ${me}${snapshot.aliases.length ? ` · ${snapshot.aliases.join(",")}` : ""} · ${snapshot.actor.slice(0, 8)}`;
  const stats = snapshot.room
    ? `room: ${snapshot.state} · ${snapshot.profile ?? "no profile"} · ${Math.round(snapshot.maxAgeMs / 86_400_000)}d${snapshot.pinned ? " · pinned" : ""} · ${snapshot.pendingCount} unread · ${snapshot.injectedCount}/${snapshot.totalCount} in${snapshot.undeliverableCount ? ` · ${snapshot.undeliverableCount} dead` : ""}`
    : "no room selected · set PI_ROOM or room=<name>";

  const pending = new Set(snapshot.pendingIds);
  const shortName = (id: string) => snapshot.names[id] ?? (id.length <= 24 ? id : id.slice(0, 8));
  const displayMentions = (text: string) => {
    let result = text;
    for (const [id, name] of Object.entries(snapshot.names)) {
      if (id.length >= 8 && name !== id) result = result.split(id).join(name);
    }
    return result;
  };
  const chatBlocks: string[][] = [];
  for (const message of snapshot.messages) {
    const from = shortName(message.from);
    const to = message.to === "room" ? "room" : shortName(message.to);
    const marker = pending.has(message.id) ? "● " : "  ";
    const head = `${marker}${clock(message.ts)} ${from} → ${to} · ${message.kind}`;
    const body = displayMentions(sanitize(message.text ?? (message.delivery ? `[${message.delivery}]` : "")));
    const blocks = [head, ...wrap(body, Math.max(10, chatWidth - 8)).map((part) => `      ${part}`)];
    if (message.replyTo) blocks.push(`      ↳ ${message.replyTo.slice(0, 8)}`);
    chatBlocks.push(blocks);
  }
  const chatLines = chatBlocks.flat();
  const chatBudget = Math.max(1, paneRows - 4); // identity, stats, blank, CHAT
  const scroll = Math.max(0, Math.min(options.scroll ?? 0, Math.max(0, chatLines.length - chatBudget)));
  const shownChat = chatLines.length ? chatLines.slice(scroll, scroll + chatBudget) : ["(no messages)"];
  const hint = focus === "rooms"
    ? "↑↓ room · tab chat"
    : focus === "chat"
      ? "↑↓ chat · tab actors"
      : "↑↓ actor · k kick · tab rooms";
  const middle: string[] = [identity, stats, "", "CHAT", ...shownChat];
  while (middle.length < paneRows) middle.push("");

  // Right column: actors of the selected room, then state.
  const actorLines = snapshot.actors.map((actor) => {
    const presence = actor.leftAt ? "○" : "●";
    const suffix = actor.leftAt ? ` · left ${age(actor.leftAt, options.now)}` : "";
    const aliases = actor.aliases.length ? ` · as ${actor.aliases.join(",")}` : "";
    const selected = actor.actor === snapshot.selectedActor ? "> " : "";
    return `${selected}${presence} ${actor.displayName}${actor.actor === snapshot.actor ? " (you)" : ""} · ${actor.unread}${aliases}${suffix}`;
  });
  const stateLines = [
    ...snapshot.docs.map((doc) => `${doc.key}@${doc.revision}${doc.owner ? ` · ${doc.owner}` : ""} · ${valueSummary(doc.value)}`),
  ];
  const rightBudget = Math.max(2, paneRows - 3); // heading, blank, state heading
  const stateBudget = Math.max(1, Math.min(stateLines.length || 1, Math.floor(rightBudget * 0.25)));
  const actorBudget = Math.max(1, rightBudget - stateBudget);
  const selectedActor = Math.max(0, actorLines.findIndex((line) => line.startsWith("> ")));
  const visibleActors = windowed(actorLines, selectedActor, actorBudget);
  const visibleState = truncated(stateLines, stateBudget);
  const actorHeading = actorLines.length ? `ACTORS ${selectedActor + 1}/${actorLines.length}` : "ACTORS";
  const right: string[] = [actorHeading];
  right.push(...(visibleActors.length ? visibleActors : ["(none)"]));
  right.push("", "STATE");
  right.push(...(visibleState.length ? visibleState : ["(empty)"]));
  while (right.length < paneRows) right.push("");

  // Title.
  const title = snapshot.room ? ` room/${snapshot.room} ` : " room (no active room) ";
  const dashCount = Math.max(0, inner - title.length);
  const leftPad = Math.floor(dashCount / 2);
  const top = `${border("╭" + "─".repeat(leftPad))}${theme.fg("accent", title)}${border("─".repeat(dashCount - leftPad) + "╮")}`;
  const lines: string[] = [top];
  // Highlight the borders around the focused pane instead of labelling it.
  const edgeLeft = theme.fg(focus === "rooms" ? "accent" : "borderMuted", "│");
  const edgeA = theme.fg(focus === "rooms" || focus === "chat" ? "accent" : "borderMuted", "│");
  const edgeB = theme.fg(focus === "chat" || focus === "actors" ? "accent" : "borderMuted", "│");
  const edgeRight = theme.fg(focus === "actors" ? "accent" : "borderMuted", "│");
  for (let i = 0; i < paneRows; i += 1) {
    const a = padRight(left[i] ?? "", sidebarWidth);
    const b = padRight(middle[i] ?? "", chatWidth);
    const c = padRight(right[i] ?? "", actorWidth);
    lines.push(`${edgeLeft}${a}${edgeA}${b}${edgeB}${c}${edgeRight}`);
  }
  // Full-width key legend, below every pane.
  lines.push(`${border("├")}${"─".repeat(inner)}${border("┤")}`);
  const footer = `Esc/q close · ${hint} · [ ] rooms · r refresh · c close · o reopen · p pin`;
  lines.push(`${border("│")}${padRight(` ${footer}`, inner)}${border("│")}`);
  lines.push(`${border("╰")}${"─".repeat(inner)}${border("╯")}`);
  return lines.slice(0, height);
}
