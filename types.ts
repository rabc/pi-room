/** Core types shared by the room store, API, watcher, guards and CLI. */

export type Delivery = "steer" | "hold" | "log";
export type RoomState = "open" | "closing" | "sealed" | "archived" | "deleted";

export interface Envelope {
  /** UUID/idempotency key. The same id is never injected twice. */
  id: string;
  schema: 1;
  room: string;
  thread?: string;
  from: string;
  to: string | "room";
  ts: number;
  kind: string;
  text?: string;
  data?: unknown;
  labels?: Record<string, string>;
  replyTo?: string;
  supersedes?: string;
  retryOf?: string;
  expectsReply?: boolean;
  ttlMs?: number;
  delivery?: Delivery;
}

export interface InboxFile {
  id: string;
  from: string;
  room: string;
  thread?: string;
  kind: string;
  labels?: Record<string, string>;
  data?: unknown;
  text?: string;
  ts: number;
  ttlMs?: number;
  replyTo?: string;
  expectsReply?: boolean;
  delivery: Delivery;
}

export interface ActorCursor {
  actor: string;
  lastDeliveredId?: string;
  seen: string[];
  leftAt?: number;
  /** Last heartbeat from a live watcher for this actor. */
  seenAt?: number;
}

export interface RoomPolicy {
  /** Grace period from close -> seal. Default 60s. */
  graceMs?: number;
  /** Hard age from createdAt. Default 7 days; idle time never resets it. */
  maxAgeMs?: number;
  /** Opt-in idle TTL. Off by default. */
  maxIdleMs?: number;
  /** Archived retention. Default 24h: a close stays recoverable for a day. */
  retainArchivedMs?: number;
  /** Opt out of automatic removal. */
  pinned?: boolean;
  /** Optional expiry for a pin. */
  pinUntil?: number;
  maxLogBytes?: number;
  compactKeepLast?: number;
  /** Label keys never written to an archive. */
  redactLabels?: string[];
}

/**
 * On-disk layout version. Bump it when a stored shape changes incompatibly, and
 * handle the older file on read: rooms written by a newer build are refused
 * rather than half-read.
 */
export const STORE_SCHEMA = 1;

export interface RoomMeta {
  id: string;
  /** Absent in stores written before versioning; those are read as schema 1. */
  schema?: number;
  createdAt: number;
  epoch: number;
  state: RoomState;
  policy: RoomPolicy;
  closedAt?: number;
  sealedAt?: number;
  archivedAt?: number;
  closeReason?: string;
  lastActivityAt: number;
}

export interface StateDoc {
  key: string;
  revision: number;
  owner?: string;
  value: unknown;
  updatedAt: number;
}

export interface Lease {
  resource: string;
  owner: string;
  acquiredAt: number;
  expiresAt: number;
}

/** Per-inbox delivery state. One broadcast has one entry per recipient. */
export interface RecipientReceipt {
  deliveredAt?: number;
  /** ack means injected into the actor's transcript, not acted on. */
  injectedAt?: number;
  ackedAt?: number;
  expiredAt?: number;
  deadLetteredAt?: number;
}

export interface Receipt {
  id: string;
  sentAt: number;
  /** Every inbox this envelope reached. Audit view; `recipients` is authoritative. */
  deliveredTo: string[];
  /** Envelope-level timestamps: first delivery, first injection, first ack. */
  deliveredAt?: number;
  injectedAt?: number;
  ackedAt?: number;
  expiredAt?: number;
  deadLetteredAt?: number;
  /** Per-recipient state. Receipts written before this field fall back to the flags above. */
  recipients?: Record<string, RecipientReceipt>;
}

export interface Guard {
  tool: string | RegExp;
  allowWhen: { key: string; values: string[] };
  reason: string;
}

export interface RoomProfile {
  name: string;
  promptHint: string;
  reduce?: (env: Envelope, doc: Record<string, StateDoc>) => Record<string, StateDoc>;
  guards?: Guard[];
  delivery?: Array<{ kind: string; policy: Delivery }>;
  promptSnippets?: Record<string, string>;
}

export const DEFAULT_POLICY: Required<Omit<RoomPolicy, "maxIdleMs" | "pinUntil">> & Pick<RoomPolicy, "maxIdleMs" | "pinUntil"> = {
  graceMs: 60_000,
  maxAgeMs: 7 * 24 * 60 * 60 * 1000,
  maxIdleMs: undefined,
  retainArchivedMs: 24 * 60 * 60 * 1000,
  pinned: false,
  maxLogBytes: 5 * 1024 * 1024,
  compactKeepLast: 500,
  redactLabels: ["token", "secret", "password", "authorization", "credential"],
};

export const DELIVERIES: Delivery[] = ["steer", "hold", "log"];

export function isDelivery(value: unknown): value is Delivery {
  return value === "steer" || value === "hold" || value === "log";
}

export function safeName(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value) && value !== "." && value !== "..";
}
