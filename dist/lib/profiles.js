import { readTextIfExists, writeTextFileAtomic } from "./fs.js";
import { parseJsonObject, stringifyJson } from "./json.js";
import { profilesPath } from "./paths.js";
// Client applications whose provider settings ccs manages. A profile belongs to one platform.
export const PLATFORMS = ["codex", "claude"];
export function assertProfile(value, name) {
    if (!value || typeof value !== "object") {
        throw new Error(`profile ${name} is invalid`);
    }
    const profile = value;
    if (typeof profile.baseURL !== "string" || typeof profile.apiKey !== "string") {
        throw new Error(`profile ${name} is missing baseURL or apiKey`);
    }
    const result = {
        baseURL: profile.baseURL,
        apiKey: profile.apiKey,
    };
    if (profile.routeConversion !== undefined) {
        if (!profile.routeConversion
            || typeof profile.routeConversion !== "object"
            || !Object.hasOwn(profile.routeConversion, "enabled")
            || typeof profile.routeConversion.enabled !== "boolean") {
            throw new Error(`profile ${name} has invalid routeConversion`);
        }
        result.routeConversion = { enabled: profile.routeConversion.enabled };
    }
    return result;
}
export async function readProfiles() {
    const text = await readTextIfExists(profilesPath());
    if (!text) {
        return {};
    }
    return parseProfiles(text);
}
export function parseProfiles(text, label = "profiles.json") {
    try {
        const { toggle: _removedToggle, ...profiles } = parseJsonObject(text);
        profiles.current = parseCurrent(profiles.current);
        if (profiles.profiles !== undefined) {
            if (!profiles.profiles || typeof profiles.profiles !== "object" || Array.isArray(profiles.profiles)) {
                throw new Error("profiles must be an object of platform names");
            }
            for (const [platform, entries] of Object.entries(profiles.profiles)) {
                if (!PLATFORMS.includes(platform)) {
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
        return profiles;
    }
    catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`invalid ${label}: ${message.replace(/^invalid profiles\.json: /, "")}`);
    }
}
function parseCurrent(value) {
    if (value === undefined)
        return undefined;
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new Error("current must be an object of platform names");
    }
    for (const [platform, name] of Object.entries(value)) {
        if (!PLATFORMS.includes(platform) || typeof name !== "string") {
            throw new Error(`current.${platform} must be a profile name of a known platform`);
        }
    }
    return value;
}
export function currentProfileName(profiles, platform) {
    return profiles.current?.[platform] || undefined;
}
export function profilesOf(file, platform) {
    return file.profiles?.[platform] ?? {};
}
export function profileFor(file, platform, name) {
    const profiles = profilesOf(file, platform);
    return name !== undefined && Object.hasOwn(profiles, name) ? profiles[name] : undefined;
}
function assertProxyRoute(value, route) {
    if (value === undefined) {
        return;
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new Error(`invalid profiles.json: proxy.${route} must be an object`);
    }
    const search = value;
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
function assertCimgConfig(value) {
    if (value === undefined) {
        return;
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new Error("invalid profiles.json: cimg must be an object");
    }
    const config = value;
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
export async function writeProfiles(profiles) {
    await writeTextFileAtomic(profilesPath(), stringifyJson(profiles), 0o600);
}
