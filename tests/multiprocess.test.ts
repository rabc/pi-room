import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { RoomStore } from "../room.ts";
import { withLock } from "../util.ts";

/**
 * The store is a multi-process file database: advisory locks by exclusive file
 * creation, stale-PID reclaim, atomic rename. The rest of the suite runs in one
 * process, so these are the only tests that exercise contention between real
 * processes — the conditions the extension actually runs in.
 */

const CHILD = new URL("./fixtures/multiprocess-child.ts", import.meta.url).pathname;

interface ChildResult {
  actor: string;
  ids?: string[];
  claimed?: boolean;
  reason?: string;
}

function run(args: string[], timeoutMs = 20_000): Promise<ChildResult> {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, [CHILD, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      proc.kill("SIGKILL");
      reject(new Error(`child timed out after ${timeoutMs}ms: ${args[0]}\n${stderr}`));
    }, timeoutMs);
    proc.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    proc.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    proc.on("error", reject);
    proc.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(`child exited ${code}: ${stderr || stdout}`));
        return;
      }
      const line = stdout.trim().split("\n").pop() ?? "";
      try {
        resolve(JSON.parse(line) as ChildResult);
      } catch {
        reject(new Error(`unparseable child output: ${stdout || "(empty)"}`));
      }
    });
  });
}

function tempRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pi-room-mp-"));
}

function lockFiles(root: string): string[] {
  const found: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".lock")) found.push(full);
    }
  };
  walk(root);
  return found;
}

describe("pi-room multi-process store", () => {
  it("keeps the log intact when several processes write at once", async () => {
    const root = tempRoot();
    const workers = ["w0", "w1", "w2", "w3", "w4", "w5"];
    const perWorker = 4;

    const results = await Promise.all(
      workers.map((actor) => run(["traffic", root, actor, "shared", String(perWorker), "sink"])),
    );

    const store = new RoomStore(root);
    const history = store.history("shared");
    const ids = history.map((env) => env.id);

    assert.equal(history.length, workers.length * perWorker, "every envelope is in the log exactly once");
    assert.equal(new Set(ids).size, ids.length, "no duplicate envelope ids");
    assert.deepEqual(
      new Set(results.flatMap((result) => result.ids ?? [])),
      new Set(ids),
      "the ids the writers reported are exactly the ids in the log",
    );

    const raw = fs.readFileSync(path.join(store.roomDir("shared"), "log.jsonl"), "utf8");
    const lines = raw.split("\n").filter((line) => line.trim());
    assert.equal(lines.length, history.length, "no unparseable line was silently dropped");
    for (const line of lines) assert.doesNotThrow(() => JSON.parse(line), "every log line is valid JSON");

    const inbox = store.listInbox("shared", "sink");
    assert.equal(inbox.length, workers.length * perWorker, "the sink received every envelope");
    assert.equal(new Set(inbox.map((file) => file.id)).size, inbox.length, "no duplicate inbox files");

    assert.deepEqual(lockFiles(root), [], "no lock file was left behind");
  });

  it("writes one envelope when several processes race on the same id", async () => {
    const root = tempRoot();
    const workers = ["s0", "s1", "s2", "s3", "s4", "s5"];
    const id = "00000000-0000-4000-8000-00000000cafe";

    const results = await Promise.all(
      workers.map((actor) => run(["same-id", root, actor, "shared", "sink", id])),
    );

    const store = new RoomStore(root);
    const matching = store.history("shared").filter((env) => env.id === id);
    assert.equal(matching.length, 1, "the idempotency key admits exactly one envelope");
    assert.equal(results.every((result) => result.ids?.[0] === id), true);
    assert.equal(store.listInbox("shared", "sink").filter((file) => file.id === id).length, 1);
    assert.deepEqual(lockFiles(root), []);
  });

  it("lets exactly one process win a contested name", async () => {
    const root = tempRoot();
    const contenders = ["c0", "c1", "c2", "c3", "c4", "c5", "c6", "c7"];

    const results = await Promise.all(
      contenders.map((actor) => run(["claim", root, actor, "shared", "lead"])),
    );

    const winners = results.filter((result) => result.claimed === true);
    assert.equal(winners.length, 1, `exactly one claim wins, got ${winners.map((w) => w.actor).join(",")}`);

    const store = new RoomStore(root);
    assert.equal(store.aliasOf("shared", "lead"), winners[0]!.actor, "the alias points at the winner");
    assert.deepEqual(lockFiles(root), []);
  });

  it("reclaims a lock from a process that was killed while holding it", async () => {
    const root = tempRoot();
    const lockFile = path.join(root, "gc.lock");
    const marker = path.join(root, "held.marker");

    const proc = spawn(process.execPath, [CHILD, "hold-lock", lockFile, marker], { stdio: ["ignore", "ignore", "pipe"] });
    const deadline = Date.now() + 10_000;
    while (!fs.existsSync(marker)) {
      if (Date.now() > deadline) {
        proc.kill("SIGKILL");
        assert.fail("the child never took the lock");
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const holder = Number(fs.readFileSync(marker, "utf8"));
    proc.kill("SIGKILL");
    await new Promise((resolve) => proc.on("close", resolve));

    // The holder's pid is dead, so the next caller must reclaim rather than wait
    // out the 5s timeout: a stuck lock would make GC and sends fail for everyone.
    const started = Date.now();
    assert.doesNotThrow(() => withLock(lockFile, () => {}), `stale lock from pid ${holder} was not reclaimed`);
    assert.ok(Date.now() - started < 4_000, "reclaim is immediate, not a timeout");
    assert.deepEqual(lockFiles(root), []);
  });
});
