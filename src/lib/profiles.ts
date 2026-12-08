import { readTextIfExists, writeTextFileAtomic } from "./fs.js";
import { parseJsonObject, stringifyJson } from "./json.js";
import { profilesPath } from "./paths.js";

// Client applications whose provider settings ccs manages. A profile belongs to one platform.
export const PLATFORMS = ["codex", "claude"] as const;
export type Platform = typeof PLATFORMS[number];

export type Profile = {
  baseURL: string;
  apiKey: string;
  /** Convert Codex Responses traffic for a Chat Completions-only provider. */
  routeConversion?: {
    /** Convert Responses requests to Chat Completions and responses back. */
    enabled: boolean;
  };
};

export type ProxyRouteName = "search" | "compact";

export type ProxyRouteConfig = {
  enabled: boolean;
  profile?: string;
};

export type CimgConfig = {
  profile?: string;
  model?: string;
  ratio?: string;
  size?: string;
  quality?: string;
  outputDir?: string;
};

export type CttsConfig = {
  apiUrl?: string;
  apiKey?: string;
  model?: string;
  references?: Record<string, string>;
  defaultReference?: string;
};

export type CsttConfig = {
  apiKey?: string;
  model?: string;
  language?: string;
  prompt?: string;
};

export type ProfilesFile = {
  profiles?: Partial<Record<Platform, Record<string, Profile>>>;
  proxy?: {
    /** Route Codex alpha search requests to this profile when enabled. */
    search?: ProxyRouteConfig;
    /** Route standalone and explicitly marked compaction requests. */
    compact?: ProxyRouteConfig;
  };
  cimg?: CimgConfig;
  ctts?: CttsConfig;
  cstt?: CsttConfig;
  usage?: Record<string, Profile>;
  /** The active profile of each platform. */
  current?: Partial<Record<Platform, string>>;
  top?: {
    stateUrls?: string[];
  };
};

export function assertProfile(value: unknown, name: string): Profile {
  if (!value || typeof value !== "object") {
    throw new Error(`profile ${name} is invalid`);
  }

  const profile = value as Partial<Profile>;
  if (typeof profile.baseURL !== "string" || typeof profile.apiKey !== "string") {
    throw new Error(`profile ${name} is missing baseURL or apiKey`);
  }

  const result: Profile = {
    baseURL: profile.baseURL,
    apiKey: profile.apiKey,
  };

  if (profile.routeConversion !== undefined) {
    if (
      !profile.routeConversion
      || typeof profile.routeConversion !== "object"
      || !Object.hasOwn(profile.routeConversion, "enabled")
      || typeof profile.routeConversion.enabled !== "boolean"
    ) {
      throw new Error(`profile ${name} has invalid routeConversion`);
    }
    result.routeConversion = { enabled: profile.routeConversion.enabled };
  }

  return result;
}

export async function readProfiles(): Promise<ProfilesFile> {
  const text = await readTextIfExists(profilesPath());
  if (!text) {
    return {};
  }
  return parseProfiles(text);
}

export function parseProfiles(text: string, label = "profiles.json"): ProfilesFile {
  try {
    const { toggle: _removedToggle, ...profiles } = parseJsonObject(text) as ProfilesFile & { toggle?: unknown };
    profiles.current = parseCurrent((profiles as { current?: unknown }).current);
    if (profiles.profiles !== undefined) {
      if (!profiles.profiles || typeof profiles.profiles !== "object" || Array.isArray(profiles.profiles)) {
        throw new Error("profiles must be an object of platform names");
      }
      for (const [platform, entries] of Object.entries(profiles.profiles)) {
        if (!PLATFORMS.includes(platform as Platform)) {
          throw new Error("store profiles under profiles.codex or profiles.claude");
        }
        if (!entries || typeof entries !== "object" || Array.isArray(entries)) {
          throw new Error(`profiles.${platform} must be an object of profile names`);
        }
        for (const [name, profile] of Object.entries(entries)) {
          assertProfile(profile, `${platform}/${name}`);
        }
      }
    }
    assertProxyRoute(profiles.proxy?.search, "search");
    assertProxyRoute(profiles.proxy?.compact, "compact");
    assertCimgConfig(profiles.cimg);
    assertCttsConfig(profiles.ctts);
    assertCsttConfig(profiles.cstt);
    return profiles;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`invalid ${label}: ${message.replace(/^invalid profiles\.json: /, "")}`);
  }
}

function parseCurrent(value: unknown): ProfilesFile["current"] {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("current must be an object of platform names");
  }
  for (const [platform, name] of Object.entries(value)) {
    if (!PLATFORMS.includes(platform as Platform) || typeof name !== "string") {
      throw new Error(`current.${platform} must be a profile name of a known platform`);
    }
  }
  return value as ProfilesFile["current"];
}

export function currentProfileName(profiles: ProfilesFile, platform: Platform): string | undefined {
  return profiles.current?.[platform] || undefined;
}

export function profilesOf(file: ProfilesFile, platform: Platform): Record<string, Profile> {
  return file.profiles?.[platform] ?? {};
}

export function profileFor(file: ProfilesFile, platform: Platform, name: string | undefined): Profile | undefined {
  const profiles = profilesOf(file, platform);
  return name !== undefined && Object.hasOwn(profiles, name) ? profiles[name] : undefined;
}

function assertProxyRoute(value: unknown, route: ProxyRouteName): void {
  if (value === undefined) {
    return;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`invalid profiles.json: proxy.${route} must be an object`);
  }
  const search = value as Partial<ProxyRouteConfig>;
  if (typeof search.enabled !== "boolean") {
    throw new Error(`invalid profiles.json: proxy.${route}.enabled must be boolean`);
  }
  if (search.profile !== undefined && (typeof search.profile !== "string" || !search.profile.trim())) {
    throw new Error(`invalid profiles.json: proxy.${route}.profile must be a non-empty profile name`);
  }
  if (search.enabled && !search.profile) {
    throw new Error(`invalid profiles.json: proxy.${route}.profile is required when ${route} is enabled`);
  }
}

function assertCimgConfig(value: unknown): void {
  if (value === undefined) {
    return;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("invalid profiles.json: cimg must be an object");
  }
  const config = value as Record<string, unknown>;
  const allowedKeys = new Set(["profile", "model", "ratio", "size", "quality", "outputDir"]);
  for (const [key, val] of Object.entries(config)) {
    if (!allowedKeys.has(key)) {
      throw new Error(`invalid profiles.json: cimg has unknown key: ${key}`);
    }
    if (val !== undefined && (typeof val !== "string" || !val.trim())) {
      throw new Error(`invalid profiles.json: cimg.${key} must be a non-empty string`);
    }
  }
}

function assertCttsConfig(value: unknown): void {
  if (value === undefined) {
    return;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("invalid profiles.json: ctts must be an object");
  }
  const config = value as Record<string, unknown>;
  const allowedKeys = new Set(["apiUrl", "apiKey", "model", "references", "defaultReference"]);
  for (const [key, item] of Object.entries(config)) {
    if (!allowedKeys.has(key)) {
      throw new Error(`invalid profiles.json: ctts has unknown key: ${key}`);
    }
    if (["apiUrl", "apiKey", "model", "defaultReference"].includes(key)
      && (typeof item !== "string" || !item.trim())) {
      throw new Error(`invalid profiles.json: ctts.${key} must be a non-empty string`);
    }
  }

  if (config.references !== undefined) {
    if (!config.references || typeof config.references !== "object" || Array.isArray(config.references)) {
      throw new Error("invalid profiles.json: ctts.references must be an object of names and reference IDs");
    }
    const ids = new Set<string>();
    for (const [name, id] of Object.entries(config.references)) {
      if (!name.trim() || name !== name.trim()) {
        throw new Error("invalid profiles.json: ctts reference names must be non-empty and trimmed");
      }
      if (typeof id !== "string" || !id.trim() || id !== id.trim()) {
        throw new Error(`invalid profiles.json: ctts reference ${name} must have a non-empty trimmed ID`);
      }
      if (ids.has(id)) {
        throw new Error(`invalid profiles.json: ctts reference ID must have one name: ${id}`);
      }
      ids.add(id);
    }
  }

  if (config.defaultReference !== undefined
    && (!config.references || !Object.hasOwn(config.references, config.defaultReference as string))) {
    throw new Error("invalid profiles.json: ctts.defaultReference must name a configured reference");
  }
}

function assertCsttConfig(value: unknown): void {
  if (value === undefined) return;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("invalid profiles.json: cstt must be an object");
  }
  const config = value as Record<string, unknown>;
  for (const [key, item] of Object.entries(config)) {
    if (!["apiKey", "model", "language", "prompt"].includes(key)) {
      throw new Error(`invalid profiles.json: cstt has unknown key: ${key}`);
    }
    if (typeof item !== "string" || !item.trim()) {
      throw new Error(`invalid profiles.json: cstt.${key} must be a non-empty string`);
    }
  }
}

export async function writeProfiles(profiles: ProfilesFile): Promise<void> {
  await writeTextFileAtomic(profilesPath(), stringifyJson(profiles), 0o600);
}
