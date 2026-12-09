import { readTextIfExists, writeTextFileAtomic } from "./fs.js";
import { parseJsonObject, stringifyJson } from "./json.js";
import { profilesPath } from "./paths.js";
// Client applications whose provider settings ccs manages. A profile belongs to one platform.
export const PLATFORMS = ["codex", "claude"];
// Status and repair flows can retain valid fields while reporting damaged siblings.
export function inspectConfig(file, section, validate) {
    const config = {};
    const issues = [];
    const value = file[section];
    if (value === undefined)
        return { config, issues };
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        return {
            config,
            issues: [{ field: section, message: `invalid profiles.json: ${section} must be an object` }],
        };
    }
    for (const [key, item] of Object.entries(value)) {
        try {
            Object.assign(config, validate({ [section]: { [key]: item } }));
        }
        catch (error) {
            let message = error instanceof Error ? error.message : String(error);
            const unknownKeyPrefix = `invalid profiles.json: ${section} has unknown key: `;
            if (message.startsWith(unknownKeyPrefix)) {
                message = `invalid profiles.json: ${section}.${message.slice(unknownKeyPrefix.length)} is an unknown key`;
            }
            issues.push({
                field: `${section}.${key}`,
                message,
            });
        }
    }
    return { config, issues };
}
export function assertProfile(value, name) {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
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
    if (text === null) {
        return {};
    }
    return parseProfiles(text);
}
export function parseProfiles(text, label = "profiles.json") {
    try {
        return parseJsonObject(text);
    }
    catch (error) {
        const message = error instanceof SyntaxError ? "invalid JSON" : error instanceof Error ? error.message : String(error);
        // JSON parser messages may quote secret values from the input.
        throw new Error(`invalid ${label}: ${message}`, error instanceof SyntaxError ? undefined : { cause: error });
    }
}
export function configObject(value, field) {
    if (value === undefined)
        return {};
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new Error(`invalid profiles.json: ${field} must be an object`);
    }
    return value;
}
export function currentProfileName(profiles, platform) {
    const name = configObject(profiles.current, "current")[platform];
    if (name !== undefined && typeof name !== "string") {
        throw new Error(`invalid profiles.json: current.${platform} must be a profile name`);
    }
    return name || undefined;
}
export function profilesOf(file, platform) {
    return configObject(configObject(file.profiles, "profiles")[platform], `profiles.${platform}`);
}
export function profileFor(file, platform, name) {
    if (name === undefined)
        return undefined;
    const profiles = profilesOf(file, platform);
    if (!Object.hasOwn(profiles, name))
        return undefined;
    try {
        return assertProfile(profiles[name], `profiles.${platform}.${name}`);
    }
    catch (error) {
        throw new Error(`invalid profiles.json: ${error.message}`, { cause: error });
    }
}
export function proxyRouteConfig(file, route) {
    const value = configObject(file.proxy, "proxy")[route];
    assertProxyRoute(value, route);
    return value ?? { enabled: false };
}
export function cimgConfig(file) {
    assertCimgConfig(file.cimg);
    return file.cimg ?? {};
}
export function cttsConfig(file) {
    assertCttsConfig(file.ctts);
    return file.ctts ?? {};
}
export function csttConfig(file) {
    assertCsttConfig(file.cstt);
    return file.cstt ?? {};
}
// Whole-document operations own every configuration section they import or replace.
export function validateProfiles(file, label = "profiles.json") {
    try {
        for (const platform of Object.keys(configObject(file.profiles, "profiles"))) {
            if (!PLATFORMS.includes(platform)) {
                throw new Error("store profiles under profiles.codex or profiles.claude");
            }
            for (const name of Object.keys(profilesOf(file, platform))) {
                profileFor(file, platform, name);
            }
        }
        for (const platform of Object.keys(configObject(file.current, "current"))) {
            if (!PLATFORMS.includes(platform)) {
                throw new Error(`current.${platform} must be a profile name of a known platform`);
            }
            currentProfileName(file, platform);
        }
        proxyRouteConfig(file, "search");
        proxyRouteConfig(file, "compact");
        cimgConfig(file);
        cttsConfig(file);
        assertCttsDefaultReference(file.ctts);
        csttConfig(file);
    }
    catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`invalid ${label}: ${message.replace(/^invalid profiles\.json: /, "")}`, { cause: error });
    }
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
function assertCttsConfig(value) {
    if (value === undefined) {
        return;
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new Error("invalid profiles.json: ctts must be an object");
    }
    const config = value;
    const allowedKeys = new Set(["apiUrl", "apiKey", "model", "references", "defaultReference"]);
    for (const [key, item] of Object.entries(config)) {
        if (!allowedKeys.has(key)) {
            throw new Error(`invalid profiles.json: ctts has unknown key: ${key}`);
        }
        if (item !== undefined && ["apiUrl", "apiKey", "model", "defaultReference"].includes(key)
            && (typeof item !== "string" || !item.trim())) {
            throw new Error(`invalid profiles.json: ctts.${key} must be a non-empty string`);
        }
    }
    if (config.references !== undefined) {
        if (!config.references || typeof config.references !== "object" || Array.isArray(config.references)) {
            throw new Error("invalid profiles.json: ctts.references must be an object of names and reference IDs");
        }
        const ids = new Set();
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
}
function assertCttsDefaultReference(value) {
    if (value === undefined)
        return;
    const config = value;
    if (config.defaultReference !== undefined
        && (!config.references || !Object.hasOwn(config.references, config.defaultReference))) {
        throw new Error("invalid profiles.json: ctts.defaultReference must name a configured reference");
    }
}
function assertCsttConfig(value) {
    if (value === undefined)
        return;
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new Error("invalid profiles.json: cstt must be an object");
    }
    const config = value;
    for (const [key, item] of Object.entries(config)) {
        if (!["apiKey", "model", "language", "prompt"].includes(key)) {
            throw new Error(`invalid profiles.json: cstt has unknown key: ${key}`);
        }
        if (item !== undefined && (typeof item !== "string" || !item.trim())) {
            throw new Error(`invalid profiles.json: cstt.${key} must be a non-empty string`);
        }
    }
}
export async function writeProfiles(profiles, expected) {
    if (JSON.stringify(await readProfiles()) !== JSON.stringify(expected)) {
        throw new Error("profiles.json changed while editing; run the command again");
    }
    const target = stringifyJson(profiles);
    await writeTextFileAtomic(profilesPath(), target, 0o600);
    if (await readTextIfExists(profilesPath()) !== target) {
        throw new Error("profiles.json verification failed after writing");
    }
}
