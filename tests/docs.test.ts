import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { ACTIONS } from "../actions.ts";

const readme = fs.readFileSync(new URL("../README.md", import.meta.url), "utf8");
const skill = fs.readFileSync(new URL("../skills/pi-room/SKILL.md", import.meta.url), "utf8");
const index = fs.readFileSync(new URL("../index.ts", import.meta.url), "utf8");

/** Parameter names as registered on the tool, read from the Type.Object block. */
function registeredParams(): Set<string> {
  const start = index.indexOf("parameters: Type.Object({");
  const block = index.slice(start, index.indexOf("\n    }),", start));
  return new Set([...block.matchAll(/^ {6}([a-zA-Z]+): Type\.Optional/gm)].map((match) => match[1]!));
}

describe("README stays in step with the tool schema", () => {
  it("only documents registered actions", () => {
    const documented = new Set([...readme.matchAll(/room action=([a-z_]+)/g)].map((match) => match[1]!));
    assert.ok(documented.size > 5, "expected the README to show several actions");
    const unknown = [...documented].filter((action) => !(ACTIONS as readonly string[]).includes(action));
    assert.deepEqual(unknown, [], `README documents actions the tool does not register: ${unknown.join(", ")}`);
  });

  it("only documents registered parameters", () => {
    const params = registeredParams();
    assert.ok(params.has("messageId") && params.has("expectedRevision"), "parameter scan failed");
    const quoted = new Set<string>();
    for (const line of readme.split("\n")) {
      if (!line.includes("room action=")) continue;
      for (const match of line.matchAll(/\b([a-zA-Z]+)=(?!\{)/g)) quoted.add(match[1]!);
    }
    quoted.delete("room");
    quoted.delete("action");
    const unknown = [...quoted].filter((name) => !params.has(name));
    assert.deepEqual(unknown, [], `README quotes parameters the tool does not accept: ${unknown.join(", ")}`);
  });

  it("keeps the agent skill in step with the same schema", () => {
    const documented = new Set([...skill.matchAll(/room action=([a-z_]+)/g)].map((match) => match[1]!));
    assert.ok(documented.size > 5, "expected the skill to show several actions");
    const unknown = [...documented].filter((action) => !(ACTIONS as readonly string[]).includes(action));
    assert.deepEqual(unknown, [], `skills/pi-room/SKILL.md documents unregistered actions: ${unknown.join(", ")}`);
    assert.equal(/cli\.mjs|--confirm|--actor/.test(skill), false, "the skill must not advertise the removed CLI");
  });

  it("does not keep the vocabulary of features that were removed", () => {
    // A blocklist, not a schema check: retired names are prose, and prose is
    // exactly where this drifted (the README described `state_json`, a file
    // that never existed, for two commits). Add a term here when cutting a
    // feature; the term must be gone from the docs, not just the code.
    const retired = ["state_json", "promptSnippets", "action=wait", "action=apply", "cli.mjs", "RoomAPI.apply"];
    const found = retired.filter((term) => readme.includes(term) || skill.includes(term));
    assert.deepEqual(found, [], `docs mention removed vocabulary: ${found.join(", ")}`);
  });

  it("does not advertise the removed CLI", () => {
    assert.equal(/cli\.mjs|--confirm|--actor/.test(readme), false, "the CLI was removed");
  });
});
