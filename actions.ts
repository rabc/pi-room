/**
 * The agent-facing surface, in one place so the tool registration and the
 * tests that check the docs against it cannot drift apart.
 *
 * Leases and lifecycle (`close`, `reopen`, `pin`, `delete`, `kick`, `gc`) stay
 * on RoomAPI: in practice they were never driven from a transcript.
 */
export const ACTIONS = [
  "identity", "name", "status", "send", "ask", "reply", "ack",
  "wait", "history", "claim", "release", "adopt", "rooms",
  "state_get", "state_commit", "apply",
] as const;

export type Action = (typeof ACTIONS)[number];
