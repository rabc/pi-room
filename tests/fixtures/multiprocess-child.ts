/**
 * Worker process for tests/multiprocess.test.ts. Kept out of the test glob: the
 * parent spawns it with node so several processes hit one store at once.
 */
import * as fs from "node:fs";
import { RoomAPI, RoomStore } from "../../room.ts";
import { withLock } from "../../util.ts";

const [mode, ...args] = process.argv.slice(2);
const emit = (value: unknown) => process.stdout.write(`${JSON.stringify(value)}\n`);

if (mode === "traffic") {
  const [root, actor, room, countArg, sink] = args as [string, string, string, string, string];
  const count = Number(countArg);
  const store = new RoomStore(root);
  const api = new RoomAPI(store, { actor, defaultRoom: room });
  const ids: string[] = [];
  for (let i = 0; i < count; i += 1) {
    ids.push(api.send({ to: sink, kind: "text", text: `${actor}-${i}`, labels: { from: actor } }).id);
  }
  emit({ actor, ids });
} else if (mode === "same-id") {
  const [root, actor, room, sink, id] = args as [string, string, string, string, string];
  const store = new RoomStore(root);
  const api = new RoomAPI(store, { actor, defaultRoom: room });
  const sent = api.send({ id, to: sink, kind: "text", text: `from ${actor}` });
  emit({ actor, ids: [sent.id] });
} else if (mode === "claim") {
  const [root, actor, room, alias] = args as [string, string, string, string];
  const store = new RoomStore(root);
  const api = new RoomAPI(store, { actor, defaultRoom: room });
  try {
    api.claim(alias);
    emit({ actor, claimed: true });
  } catch (error) {
    emit({ actor, claimed: false, reason: (error as Error).message });
  }
} else if (mode === "hold-lock") {
  const [lockFile, marker] = args as [string, string];
  withLock(lockFile, () => {
    fs.writeFileSync(marker, String(process.pid));
    // Block without burning CPU; the parent SIGKILLs this process.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000);
  });
  emit({ released: true });
} else {
  process.stderr.write(`unknown mode ${mode}\n`);
  process.exit(2);
}
