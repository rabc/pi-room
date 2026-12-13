import * as fs from "node:fs";
import * as path from "node:path";
import type { Envelope } from "./types.ts";

export function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
}

export function readJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch (error: any) {
    if (error?.code === "ENOENT") return fallback;
    throw new Error(`Invalid JSON in ${file}: ${error.message}`);
  }
}

export function writeJsonAtomic(file: string, value: unknown): void {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
    fs.renameSync(tmp, file);
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* already renamed */ }
  }
}

/** Atomic write for text that is already serialized (a JSONL log, for example). */
export function writeTextAtomic(file: string, text: string): void {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, file);
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* already renamed */ }
  }
}

export function readJsonLines<T>(file: string): T[] {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (error: any) {
    if (error?.code === "ENOENT") return [];
    throw error;
  }
  return raw.split("\n").filter((line) => line.trim()).flatMap((line) => {
    try {
      const value: unknown = JSON.parse(line);
      // Only objects are records; a stray scalar must not corrupt every reader.
      return value && typeof value === "object" ? [value as T] : [];
    } catch { return []; }
  });
}

export function appendJsonLine(file: string, value: unknown): void {
  ensureDir(path.dirname(file));
  fs.appendFileSync(file, `${JSON.stringify(value)}\n`);
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: any) {
    return error?.code === "EPERM";
  }
}

/**
 * Cross-process advisory lock. A stale lock is reclaimed when its PID is dead
 * or it is older than ttlMs. All room mutations that CAS a whole file use one.
 */
export function withLock<T>(
  lockFile: string,
  fn: () => T,
  options: { ttlMs?: number; timeoutMs?: number } = {},
): T {
  const ttlMs = options.ttlMs ?? 30_000;
  const deadline = Date.now() + (options.timeoutMs ?? 5_000);
  ensureDir(path.dirname(lockFile));
  let handle: number | undefined;
  let token = "";

  while (handle === undefined) {
    try {
      handle = fs.openSync(lockFile, "wx");
      token = `${process.pid}:${Date.now()}:${Math.random().toString(36).slice(2)}`;
      fs.writeFileSync(handle, token);
    } catch (error: any) {
      if (error?.code !== "EEXIST") throw error;
      let stale = false;
      try {
        const stat = fs.statSync(lockFile);
        const contents = fs.readFileSync(lockFile, "utf8");
        const pid = Number(contents.split(":")[0]);
        stale = Date.now() - stat.mtimeMs > ttlMs || !pidAlive(pid);
      } catch {
        stale = true;
      }
      if (stale) {
        try { fs.unlinkSync(lockFile); } catch { /* another process won */ }
      }
      if (Date.now() >= deadline) throw new Error(`Timed out waiting for lock ${lockFile}`);
      sleep(15 + Math.floor(Math.random() * 25));
    }
  }

  try {
    return fn();
  } finally {
    try {
      // Only remove our own lock.
      if (fs.readFileSync(lockFile, "utf8") === token) fs.unlinkSync(lockFile);
    } catch { /* lock already gone */ }
    try { fs.closeSync(handle); } catch { /* already closed */ }
  }
}

export function sleep(ms: number): void {
  const shared = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(shared, 0, 0, Math.max(1, ms));
}

export function redactLabels(
  labels: Record<string, string> | undefined,
  keys: string[],
): Record<string, string> | undefined {
  if (!labels) return undefined;
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(labels)) {
    result[key] = keys.some((k) => k.toLowerCase() === key.toLowerCase()) ? "[redacted]" : value;
  }
  return result;
}

export function redactEnvelope(env: Envelope, keys: string[]): Envelope {
  return { ...env, labels: redactLabels(env.labels, keys) };
}

const NAME_ADJECTIVES = [
  "Swift", "Calm", "Bright", "Quiet", "Brave", "Lucky", "Clever", "Gentle", "Bold", "Nimble",
];
const NAME_ANIMALS = [
  "Raven", "Lynx", "Otter", "Falcon", "Panda", "Heron", "Tiger", "Koala", "Fox", "Whale",
];

/** Stable display name for an actor that never declared one (FNV-1a hash). */
export function autoName(id: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) {
    hash ^= id.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `${NAME_ADJECTIVES[hash % NAME_ADJECTIVES.length]}${NAME_ANIMALS[(hash >>> 7) % NAME_ANIMALS.length]}`;
}

export function textOf(value: unknown): string {
  if (typeof value === "string") return value;
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    for (const key of ["status", "state", "phase", "value"]) {
      if (typeof obj[key] === "string") return obj[key] as string;
    }
  }
  return "";
}
