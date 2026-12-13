import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import type { Delivery, RoomProfile } from "./types.ts";

const cache = new Map<string, { mtimeMs: number; profile: RoomProfile }>();

export interface LoadProfileOptions {
  cwd: string;
  trusted: boolean;
  name?: string;
  configDirName?: string;
}

/** A profile is project code: only trusted projects get it loaded and executed. */
export async function loadProfile(options: LoadProfileOptions): Promise<RoomProfile | undefined> {
  if (!options.trusted) return undefined;
  const name = options.name ?? "profile";
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) throw new Error(`Invalid profile name: ${name}`);
  const dir = path.join(options.cwd, options.configDirName ?? ".pi", "room");
  const candidates = [path.join(dir, `${name}.ts`), path.join(dir, `${name}.js`)];
  const file = candidates.find((candidate) => fs.existsSync(candidate));
  if (!file) return undefined;
  const stat = fs.statSync(file);
  const cached = cache.get(file);
  if (cached && cached.mtimeMs === stat.mtimeMs) return cached.profile;

  const module = await import(`${pathToFileURL(file).href}?v=${stat.mtimeMs}`);
  const candidate: unknown = module.default ?? module.profile;
  if (!candidate || typeof candidate !== "object") throw new Error(`Profile ${file} has no default export`);
  const profile = candidate as RoomProfile;
  if (typeof profile.name !== "string" || typeof profile.promptHint !== "string") {
    throw new Error(`Profile ${file} needs a name and promptHint`);
  }
  validateProfile(profile);
  cache.set(file, { mtimeMs: stat.mtimeMs, profile });
  return profile;
}

function validateProfile(profile: RoomProfile): void {
  if (profile.reduce !== undefined && typeof profile.reduce !== "function") {
    throw new Error(`Profile ${profile.name}: reduce must be a function`);
  }
  if (profile.guards && !Array.isArray(profile.guards)) throw new Error(`Profile ${profile.name}: guards must be an array`);
  for (const guard of profile.guards ?? []) {
    if (!guard.tool || !guard.allowWhen?.key || !Array.isArray(guard.allowWhen.values) || !guard.reason) {
      throw new Error(`Profile ${profile.name}: invalid guard ${JSON.stringify(guard)}`);
    }
  }
  if (profile.delivery && !Array.isArray(profile.delivery)) {
    throw new Error(`Profile ${profile.name}: delivery must be an array`);
  }
}

/** Serializable description of a loaded profile; every field but `loaded` is optional. */
export interface ProfileInfo {
  loaded: boolean;
  name?: string;
  promptHint?: string;
  guards?: Array<{ tool: string; key: string; values: string[]; reason: string }>;
  delivery?: Array<{ kind: string; policy: Delivery }>;
  snippets?: string[];
  reducer?: boolean;
}

export function profileInfo(profile: RoomProfile | undefined): ProfileInfo {
  if (!profile) return { loaded: false };
  return {
    loaded: true,
    name: profile.name,
    promptHint: profile.promptHint,
    guards: (profile.guards ?? []).map((guard) => ({
      tool: guard.tool instanceof RegExp ? guard.tool.source : guard.tool,
      key: guard.allowWhen.key,
      values: guard.allowWhen.values,
      reason: guard.reason,
    })),
    delivery: profile.delivery ?? [],
    snippets: Object.keys(profile.promptSnippets ?? {}),
    reducer: typeof profile.reduce === "function",
  };
}

/** Convert a guard's tool matcher into a checkable predicate. */
export function guardMatches(pattern: string | RegExp, toolName: string): boolean {
  if (pattern instanceof RegExp) return pattern.test(toolName);
  return pattern === toolName;
}
