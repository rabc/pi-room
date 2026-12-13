/**
 * The agent-facing surface, in one place so the tool registration and the
 * tests that check the docs against it cannot drift apart.
 *
 * `delete` stays on RoomAPI: it is the one destructive lifecycle verb, so it
 * takes an explicit `confirm: true` from code rather than a tool call. `close`,
 * `kick` and `gc` stay there too; the box drives close and kick.
 */
export const ACTIONS = [
  "identity", "name", "status", "send", "ask", "reply", "ack",
  "history", "claim", "release", "adopt", "rooms",
  "state_get", "state_commit", "reopen", "pin", "unpin",
] as const;

export type Action = (typeof ACTIONS)[number];
