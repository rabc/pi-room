import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { checkGuards } from "../guards.ts";
import { loadProfile, profileInfo } from "../profile.ts";
import { fixture as storeFixture } from "./helpers.ts";

function fixture() {
  // A profile lives in a project; the room store is host-global next to it.
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "pi-room-profile-"));
  fs.mkdirSync(path.join(project, ".pi", "room"), { recursive: true });
  return { project, ...storeFixture() };
}

function writeProfile(project: string, name: string, contents: string) {
  fs.writeFileSync(path.join(project, ".pi", "room", `${name}.ts`), contents);
}

const TASK_FLOW = `
export default {
  name: "task-flow",
  promptHint: "Use artifact/verified/closed vocabulary for tasks.",
  guards: [{
    tool: "task_close",
    allowWhen: { key: "task/ABC-42", values: ["verified"] },
    reason: "Verify the task before closing it",
  }],
  delivery: [{ kind: "artifact", policy: "hold" }],
  // A retired field: profiles written before 0.2.0 still declare it, and it
  // must be ignored rather than failing the load.
  promptSnippets: { close: "A close carries a revision and a commit." },
  reduce(env, docs) {
    const key = "task/ABC-42";
    const status = env.labels && env.labels.phase === "implemented" ? "in_review" : "verified";
    return { ...docs, [key]: { key, revision: (docs[key]?.revision ?? 0) + 1, value: { status }, updatedAt: Date.now() } };
  },
};
`;

describe("pi-room profiles", () => {
  it("loads a declarative profile from a trusted project", async () => {
    const { project } = fixture();
    writeProfile(project, "profile", TASK_FLOW);
    const profile = await loadProfile({ cwd: project, trusted: true });
    assert.ok(profile, "the profile loads from a trusted project");
    assert.equal(profile.name, "task-flow");
    assert.equal(profileInfo(profile).delivery?.[0]?.policy, "hold");
    assert.equal(profileInfo(profile).guards?.[0]?.tool, "task_close");
  });

  it("loads a profile that still declares promptSnippets and ignores them", async () => {
    const { project } = fixture();
    writeProfile(project, "profile", TASK_FLOW);
    const profile = await loadProfile({ cwd: project, trusted: true });
    assert.ok(profile, "a retired field must not fail the load");
    assert.equal("promptSnippets" in (profile as unknown as Record<string, unknown>), true, "the file still carries it");
    assert.equal("snippets" in profileInfo(profile), false, "core no longer reports snippets");
  });

  it("does not execute project profile code in an untrusted project", async () => {
    const { project } = fixture();
    writeProfile(project, "profile", TASK_FLOW);
    assert.equal(await loadProfile({ cwd: project, trusted: false }), undefined);
  });

  it("blocks a guarded tool with the profile's reason and allows it after state advances", async () => {
    const { project, store, api } = fixture();
    writeProfile(project, "profile", TASK_FLOW);
    api.profile = await loadProfile({ cwd: project, trusted: true });
    const check = () => checkGuards({ profile: api.profile, store, room: "default", toolName: "task_close" });
    assert.match(check()?.reason ?? "", /Verify the task before closing/);
    api.stateCommit(undefined, "task/ABC-42", 0, { status: "verified" });
    assert.equal(check(), undefined);
  });

  it("resolves a guard key from the tool input", () => {
    const { store } = fixture();
    const profile = {
      name: "dynamic-guard",
      promptHint: "",
      guards: [{
        tool: /task_close$/,
        allowWhen: { key: "task/${ref}", values: ["verified"] },
        reason: "Verify this ref first",
      }],
    };
    const blocked = checkGuards({
      profile,
      store,
      room: "default",
      toolName: "mcp__tasks__task_close",
      toolInput: { ref: "ABC-42" },
    });
    assert.match(blocked?.reason ?? "", /task\/ABC-42/);
    store.stateCommit("default", "task/ABC-42", 0, { status: "verified" });
    assert.equal(checkGuards({
      profile,
      store,
      room: "default",
      toolName: "mcp__tasks__task_close",
      toolInput: { ref: "ABC-42" },
    }), undefined);
  });

  it("applies a profile reducer and uses its delivery policy without core edits", async () => {
    const { project, api } = fixture();
    writeProfile(project, "profile", TASK_FLOW);
    api.profile = await loadProfile({ cwd: project, trusted: true });
    const message = api.send({ to: "beta", kind: "artifact", labels: { phase: "implemented" } });
    assert.equal(api.history()[0]?.delivery, "hold");
    const changed = api.apply(undefined, api.history().find((env) => env.id === message.id)!);
    assert.equal(changed[0]?.revision, 1);
    assert.deepEqual(api.stateGet(undefined, "task/ABC-42")?.value, { status: "in_review" });
  });

  it("loads a second, unrelated profile without changing core code", async () => {
    const { project } = fixture();
    writeProfile(project, "release-train", `
export default {
  name: "release-train",
  promptHint: "Deployment needs an approval state document.",
  guards: [{ tool: "deploy", allowWhen: { key: "release/approval", values: ["approved"] }, reason: "Get approval" }],
};
`);
    const release = await loadProfile({ cwd: project, trusted: true, name: "release-train" });
    assert.equal(release?.name, "release-train");
    assert.equal(release?.guards?.[0]?.tool, "deploy");
    assert.equal(profileInfo(release).reducer, false);
  });
});
