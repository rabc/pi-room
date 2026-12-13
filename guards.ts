import { guardMatches } from "./profile.ts";
import type { RoomStore } from "./store.ts";
import type { RoomProfile } from "./types.ts";
import { textOf } from "./util.ts";

export interface GuardCheck {
  profile?: RoomProfile;
  store: RoomStore;
  room: string;
  toolName: string;
  toolInput?: Record<string, unknown>;
}

function resolveKey(template: string, input: Record<string, unknown> | undefined): string {
  return template.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, field: string) => {
    const value = input?.[field];
    return typeof value === "string" || typeof value === "number" ? String(value) : `(no ${field})`;
  });
}

/**
 * A guard's allowWhen.key names a state document; `${field}` placeholders are
 * resolved from the tool input (e.g. `${ref}` for task_close, `${name}` for a
 * resource removal). Permitted values are that doc's `status`/`state`/`phase`
 * (or its whole string value). Both the block and its reason come from the
 * profile, never from core code.
 */
export function checkGuards(check: GuardCheck): { block: true; reason: string } | undefined {
  const guards = check.profile?.guards ?? [];
  for (const guard of guards) {
    if (!guardMatches(guard.tool, check.toolName)) continue;
    const key = resolveKey(guard.allowWhen.key, check.toolInput);
    const doc = check.store.stateGet(check.room, key);
    const actual = doc ? (textOf(doc.value) || JSON.stringify(doc.value)) : "(no state)";
    if (!guard.allowWhen.values.includes(actual)) {
      return {
        block: true,
        reason: `${guard.reason} (state ${key}=${actual}, allowed: ${guard.allowWhen.values.join(", ")})`,
      };
    }
  }
  return undefined;
}
