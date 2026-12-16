import { readFile, stat } from "node:fs/promises";
import { hostname, userInfo } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createTwoFilesPatch } from "diff";
import { confirmApply } from "../lib/confirm.js";
import { ensureDir, readTextIfExists, writeTextFile, writeTextFileAtomic } from "../lib/fs.js";
import { parseJsonObject, stringifyJson } from "../lib/json.js";
import {
  codexAgentsPath,
  codexConfigPath,
  codexToolsConfigDir,
  profilesPath,
} from "../lib/paths.js";
import { colorPlatform, PLATFORM_LABELS, readPlatformConnection, writePlatformConnection } from "../lib/platforms.js";
import {
  PLATFORMS,
  assertProfile,
  configObject,
  currentProfileName,
  parseProfiles,
  profileFor,
  profilesOf,
  readProfiles,
  validateProfiles,
  writeProfiles,
  type Platform,
  type Profile,
  type ProfilesFile,
} from "../lib/profiles.js";
import { formatAgo, profileLastUsedMs, readProfileUsage, recordProfileUsage, type ProfileUsageEntry } from "../lib/profile-usage.js";
import { formatShortcut, input, isInteractive, multiSelect, readShortcutKey, select, selectTabs, type Choice, type Shortcut } from "../lib/prompt.js";
import {
  parseSyncTarget,
  readRemoteProfiles,
  readSyncHosts,
  recordSyncHost,
  syncTargetError,
  writeRemoteProfiles,
  type RemoteProfiles,
  type SyncDirection,
  type SyncHostEntry,
  type SyncTarget,
} from "../lib/remote-sync.js";
import { setUsageCommand } from "../lib/usage.js";
import {
  maskSecret,
  textBlue,
  textBold,
  textDim,
  textGreen,
  textRed,
  textYellow,
  padVisibleRight,
  truncateVisible,
  visibleLength,
} from "../lib/text.js";
import {
  colorHost,
  colorName,
  colorPath,
  colorUrl,
  printKeyValue,
} from "../lib/output.js";
import { runCcsStats } from "./ccs-stats.js";
import { ensureProxyRunning, proxyStateExists, readProxyProfileStatuses, readProxyState, resolveProxyOptions as proxyOptions, resolveProxySwitchBaseUrl, runProxyCommand, type ProxyProfileStatus } from "./ccs-proxy.js";
import {
  syncTomlTemplate,
  tomlLeafDifferences,
  type TomlLeafDifference,
} from "../lib/toml.js";
import { printTable, type TableColumn, type TableRow } from "../lib/table.js";
import { formatCommandFooterLines, type CommandFooterRow } from "../lib/terminal.js";
import { isVersionArgument, printToolVersionIfRequested } from "../lib/version.js";

type PreviewFile = {
  label: string;
  path: string;
  current: string | null;
  next: string;
};

type ConfigFiles = {
  profiles: string | null;
  config: string | null;
  agents: string | null;
};

type ConfigTemplates = {
  profiles: ProfilesFile;
  config: string;
  agents: string;
};

type ProfilesPlan = {
  profiles: ProfilesFile;
  imported: string | null;
};

type ModelEntry = {
  id: string;
  ownedBy: string | null;
  created: number | null;
};

type ModelsOptions = {
  profile?: string;
  json: boolean;
};

const modelsHttpTimeoutMs = 5_000;
// Matches the proxy URL that `ccs proxy install` writes; it is never imported as a provider profile.
const localProxyUrlPattern = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/;

async function readDefaultProfiles(): Promise<ProfilesFile> {
  const path = fileURLToPath(new URL("../../config/ccs-profiles.json", import.meta.url));
  const content = await readFile(path, "utf-8");
  const profiles = parseProfiles(content, "ccs-profiles.json");
  validateProfiles(profiles, "ccs-profiles.json");
  return profiles;
}

async function readDefaultCodexConfig(): Promise<string> {
  const path = fileURLToPath(new URL("../../config/codex-config.toml", import.meta.url));
  return readFile(path, "utf-8");
}

async function readDefaultCodexAgents(): Promise<string> {
  const path = fileURLToPath(new URL("../../config/codex-agents.md", import.meta.url));
  return readFile(path, "utf-8");
}


function formatBackupStamp(date: Date): string {
  const pad = (value: number, size = 2): string => value.toString().padStart(size, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-`
    + `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}-${pad(date.getMilliseconds(), 3)}`;
}

// Copies the current content of every existing preview target into one backup directory.
async function backupPreviewFiles(files: PreviewFile[], stamp: string): Promise<string | null> {
  const existing = files.filter((file) => file.current !== null);
  if (existing.length === 0) {
    return null;
  }
  const backupDir = join(codexToolsConfigDir(), "backups", `ccs-${stamp}`);
  await ensureDir(backupDir);
  for (const file of existing) {
    await writeTextFile(join(backupDir, basename(file.path)), file.current!, 0o600);
  }
  return backupDir;
}

async function writeVerified(file: PreviewFile): Promise<void> {
  if (file.path === profilesPath()) {
    await writeTextFileAtomic(file.path, file.next, 0o600);
  } else {
    await writeTextFile(file.path, file.next);
  }
  if ((await readTextIfExists(file.path)) !== file.next) {
    throw new Error(`write verification failed: ${file.path}`);
  }
}

async function readConfigFiles(): Promise<ConfigFiles> {
  return {
    profiles: await readTextIfExists(profilesPath()),
    config: await readTextIfExists(codexConfigPath()),
    agents: await readTextIfExists(codexAgentsPath()),
  };
}

async function readConfigTemplates(): Promise<ConfigTemplates> {
  return {
    profiles: await readDefaultProfiles(),
    config: await readDefaultCodexConfig(),
    agents: await readDefaultCodexAgents(),
  };
}

function sameBaseUrl(left: string, right: string): boolean {
  return left.replace(/\/+$/, "") === right.replace(/\/+$/, "");
}

// A new profiles.json starts from the template. A direct Codex provider URL and key become a profile:
// a template profile with the same URL and an empty key receives the key, otherwise `imported` is added.
function planProfilesFromTemplate(template: ProfilesFile, codex: Profile | null): ProfilesPlan {
  if (!codex || !codex.baseURL || !codex.apiKey || localProxyUrlPattern.test(codex.baseURL)) {
    return { profiles: template, imported: null };
  }
  const profiles = Object.fromEntries(profileEntries(template)
    .filter(({ platform }) => platform === "codex").map(({ name, profile }) => [name, profile]));
  const match = Object.entries(profiles).find(([, profile]) => (
    sameBaseUrl(profile.baseURL, codex.baseURL) && (!profile.apiKey || profile.apiKey === codex.apiKey)
  ));
  let name = match?.[0];
  if (name) {
    profiles[name] = { ...profiles[name], apiKey: codex.apiKey };
  } else {
    name = "imported";
    for (let index = 1; Object.hasOwn(profiles, name); index += 1) name = `imported-${index}`;
    profiles[name] = codex;
  }
  return { profiles: { ...template, profiles: { ...configObject(template.profiles, "profiles"), codex: profiles }, current: { ...configObject(template.current, "current"), codex: name } }, imported: name };
}

function profileEntries(file: ProfilesFile) {
  return PLATFORMS.flatMap((platform) => Object.keys(profilesOf(file, platform))
    .map((name) => ({ platform, name, profile: profileFor(file, platform, name)! })));
}

function missingTemplateProfiles(existing: ProfilesFile, template: ProfilesFile) {
  return profileEntries(template).filter(({ platform, name }) => !profileFor(existing, platform, name));
}

function missingConfigPaths(config: string, template: string): string[] {
  return syncTomlTemplate(template, config, new Set()).updatedPaths;
}

function isProviderBaseUrlPath(path: string): boolean {
  return /^model_providers\.[^.]+\.base_url$/.test(path);
}

function differingConfigValues(config: string, template: string): TomlLeafDifference[] {
  return tomlLeafDifferences(template, config).filter((difference) => !isProviderBaseUrlPath(difference.path));
}

function listPreview(items: string[], limit = 4): string {
  return items.length <= limit ? items.join(", ") : `${items.slice(0, limit).join(", ")}, +${items.length - limit} more`;
}

// Config and instruction updates start checked; template profiles require an explicit selection.
function configChoices(
  files: ConfigFiles,
  templates: ConfigTemplates,
  codex: Profile | null,
  proxyInstalled: boolean,
): Choice<string>[] {
  const choices: Choice<string>[] = [];
  if (files.profiles === null) {
    const { imported } = planProfilesFromTemplate(templates.profiles, codex);
    choices.push({
      value: "profiles",
      label: "profiles.json  create",
      hint: imported ? `template profiles + current Codex provider as ${imported}` : "template profiles",
      checked: false,
    });
  } else {
    for (const { platform, name, profile } of missingTemplateProfiles(parseProfiles(files.profiles), templates.profiles)) {
      choices.push({
        value: `profile:${platform}:${name}`,
        label: `profiles.json  add ${platform}/${name}`,
        hint: profile.baseURL,
        checked: false,
      });
    }
  }
  if (files.config === null) {
    choices.push({ value: "config:create", label: "config.toml    create", hint: "from the template", checked: true });
  } else {
    const missing = missingConfigPaths(files.config, templates.config);
    if (missing.length > 0) {
      choices.push({
        value: "config:add",
        label: "config.toml    add missing fields",
        hint: `${missing.length}: ${listPreview(missing)}`,
        checked: true,
      });
    }
    for (const difference of differingConfigValues(files.config, templates.config)) {
      choices.push({
        value: `config:set:${difference.path}`,
        label: `config.toml    ${difference.path}`,
        hint: `${truncateVisible(difference.current, 32)} -> ${truncateVisible(difference.template, 32)}`,
        checked: true,
        disabled: difference.path === "model_provider" && proxyInstalled ? "proxy installed" : undefined,
      });
    }
  }
  if (files.agents === null) {
    choices.push({ value: "agents", label: "AGENTS.md      create", hint: "from the template", checked: true });
  } else if (files.agents !== templates.agents) {
    choices.push({ value: "agents", label: "AGENTS.md      replace", hint: "with the template; local edits are lost", checked: true });
  }
  return choices;
}

function planConfigWrites(
  selected: ReadonlySet<string>,
  files: ConfigFiles,
  templates: ConfigTemplates,
  codex: Profile | null,
): PreviewFile[] {
  const writes: PreviewFile[] = [];
  if (selected.has("profiles")) {
    const { profiles } = planProfilesFromTemplate(templates.profiles, codex);
    writes.push({ label: "profiles.json", path: profilesPath(), current: null, next: stringifyJson(profiles) });
  } else if (files.profiles !== null) {
    const existing = parseProfiles(files.profiles);
    const added = missingTemplateProfiles(existing, templates.profiles)
      .filter(({ platform, name }) => selected.has(`profile:${platform}:${name}`));
    if (added.length > 0) {
      const profiles = { ...configObject(existing.profiles, "profiles") };
      const current = { ...configObject(existing.current, "current") };
      for (const { platform, name, profile } of added) {
        profiles[platform] = { ...configObject(profiles[platform], `profiles.${platform}`), [name]: profile };
        current[platform] ||= name;
      }
      writes.push({
        label: "profiles.json",
        path: profilesPath(),
        current: files.profiles,
        next: stringifyJson({ ...existing, profiles, current }),
      });
    }
  }
  if (selected.has("config:create")) {
    writes.push({ label: "config.toml", path: codexConfigPath(), current: null, next: templates.config });
  } else if (files.config !== null) {
    const replace = new Set([...selected].flatMap((value) => value.startsWith("config:set:") ? [value.slice("config:set:".length)] : []));
    const addMissing = selected.has("config:add");
    if (addMissing || replace.size > 0) {
      const next = syncTomlTemplate(templates.config, files.config, replace, { addMissing }).content;
      if (next !== files.config) {
        writes.push({ label: "config.toml", path: codexConfigPath(), current: files.config, next });
      }
    }
  }
  if (selected.has("agents")) {
    writes.push({ label: "AGENTS.md", path: codexAgentsPath(), current: files.agents, next: templates.agents });
  }
  for (const file of writes) {
    if (file.path === profilesPath()) validateProfiles(parseProfiles(file.next));
  }
  return writes;
}

function printConfigStatus(files: ConfigFiles, templates: ConfigTemplates): void {
  const missing = textYellow("missing");
  const profilesState = (): string => {
    if (files.profiles === null) return missing;
    const existing = parseProfiles(files.profiles);
    const absent = missingTemplateProfiles(existing, templates.profiles);
    const count = `${profileEntries(existing).length} profiles`;
    return absent.length > 0 ? `${count} · ${textYellow(`template adds ${absent.map(({ platform, name }) => `${platform}/${name}`).join(", ")}`)}` : textDim(count);
  };
  const configState = (): string => {
    if (files.config === null) return missing;
    const absent = missingConfigPaths(files.config, templates.config).length;
    const differing = differingConfigValues(files.config, templates.config).length;
    const parts = [
      ...(absent > 0 ? [textYellow(`${absent} missing fields`)] : []),
      ...(differing > 0 ? [`${differing} values differ`] : []),
    ];
    return parts.length > 0 ? parts.join(" · ") : textGreen("matches template");
  };
  const agentsState = files.agents === null ? missing
    : files.agents === templates.agents ? textGreen("matches template") : "differs from template";
  console.log(textBold("ccs config"));
  printTable([
    { key: "file", title: "" },
    { key: "path", title: "" },
    { key: "state", title: "" },
  ], [
    { file: "profiles.json", path: colorPath(formatDisplayPath(profilesPath())), state: profilesState() },
    { file: "config.toml", path: colorPath(formatDisplayPath(codexConfigPath())), state: configState() },
    { file: "AGENTS.md", path: colorPath(formatDisplayPath(codexAgentsPath())), state: agentsState },
  ], { header: false });
}

function printConfigHelp(): void {
  console.log([
    textBold("Usage:"),
    "  ccs config        # create or update profiles.json, config.toml, and AGENTS.md from the templates",
  ].join("\n"));
}

async function runConfig(args: string[]): Promise<void> {
  if (isHelpArgument(args[0])) {
    assertExactArgs(args.slice(1), "config help", 0);
    printConfigHelp();
    return;
  }
  assertExactArgs(args, "config", 0);
  const files = await readConfigFiles();
  const templates = await readConfigTemplates();
  // The current Codex provider only matters when profiles.json is being created.
  const codex = files.profiles === null ? await readPlatformConnection("codex") : null;
  const choices = configChoices(files, templates, codex, await proxyStateExists());
  printConfigStatus(files, templates);
  if (!choices.some((choice) => !choice.disabled)) {
    console.log(textDim("everything is up to date."));
    return;
  }
  if (!isInteractive()) {
    console.log(textDim("run in an interactive terminal to choose and apply changes."));
    return;
  }
  const selected = new Set(await multiSelect("Apply which changes?", choices));
  const writes = planConfigWrites(selected, files, templates, codex);
  if (writes.length === 0) {
    console.log(textDim("no changes."));
    return;
  }
  printPreviewSummary("ccs config", writes);
  for (const file of writes) {
    printDiffBlock(file);
  }
  if (!(await confirmApply())) {
    return;
  }
  const latest = await readConfigFiles();
  if (latest.profiles !== files.profiles || latest.config !== files.config || latest.agents !== files.agents) {
    throw new Error("files changed after preview; run ccs config again");
  }
  const backupDir = await backupPreviewFiles(writes, formatBackupStamp(new Date()));
  for (const file of writes) {
    await writeVerified(file);
  }
  if (backupDir) {
    console.log(`backup: ${textBlue(formatDisplayPath(backupDir))}`);
  }
  for (const file of writes) {
    console.log(`${file.current === null ? "created" : "updated"}: ${textGreen(formatDisplayPath(file.path))}`);
  }
}

type ProfilesComparison = {
  localOnly: string[];
  remoteOnly: string[];
  changed: string[];
  settings: string[];
};

// `current` is per device: each device keeps its own active profile.
function compareSyncedProfiles(local: ProfilesFile, remote: ProfilesFile): ProfilesComparison {
  const localProfiles = profileEntries(local);
  const remoteProfiles = profileEntries(remote);
  const settingKeys = new Set([...Object.keys(local), ...Object.keys(remote)].filter((key) => key !== "profiles" && key !== "current"));
  const field = (file: ProfilesFile, key: string): string => JSON.stringify((file as Record<string, unknown>)[key] ?? null);
  return {
    localOnly: localProfiles.filter(({ platform, name }) => !profileFor(remote, platform, name))
      .map(({ platform, name }) => `${platform}/${name}`),
    remoteOnly: remoteProfiles.filter(({ platform, name }) => !profileFor(local, platform, name))
      .map(({ platform, name }) => `${platform}/${name}`),
    changed: localProfiles.filter(({ platform, name, profile }) => {
      const other = profileFor(remote, platform, name);
      return other && JSON.stringify(profile) !== JSON.stringify(other);
    }).map(({ platform, name }) => `${platform}/${name}`),
    settings: [...settingKeys].filter((key) => field(local, key) !== field(remote, key)),
  };
}

function isInSync(comparison: ProfilesComparison): boolean {
  return comparison.localOnly.length + comparison.remoteOnly.length + comparison.changed.length + comparison.settings.length === 0;
}

// The source replaces the target file, except that the target keeps each platform's current profile
// while the source still has it.
function planSyncedProfiles(source: ProfilesFile, target: ProfilesFile | null): ProfilesFile {
  const current: Partial<Record<Platform, string>> = {};
  for (const platform of PLATFORMS) {
    const kept = currentProfileName(target ?? {}, platform);
    const name = profileFor(source, platform, kept) ? kept : currentProfileName(source, platform);
    if (name) current[platform] = name;
  }
  return { ...source, current };
}

function formatCurrentMap(profiles: ProfilesFile | null): string {
  const entries = PLATFORMS.flatMap((platform) => {
    const name = currentProfileName(profiles ?? {}, platform);
    return name ? [`${colorPlatform(platform)} ${colorName(name)}`] : [];
  });
  return entries.length > 0 ? entries.join(" · ") : textDim("none");
}

function formatSyncSide(label: string, text: string | null, profiles: ProfilesFile | null, mtime: Date | undefined): string {
  if (text === null) return `${label}  ${textYellow("missing")}`;
  const count = profileEntries(profiles ?? {}).length;
  const when = mtime ? `  ${textDim(`modified ${formatAgo(mtime.getTime())}`)}` : "";
  return `${label}  ${textDim(`${count} profiles`)}  current ${formatCurrentMap(profiles)}${when}`;
}

function printSyncComparison(
  target: SyncTarget,
  remote: RemoteProfiles,
  local: { text: string | null; profiles: ProfilesFile | null; mtime?: Date },
  remoteProfiles: ProfilesFile | null,
  comparison: ProfilesComparison,
): void {
  console.log(textBold(`ccs sync  ${colorHost(target.raw)}`));
  printKeyValue("local:", formatSyncSide(colorHost(formatSystemLabel()), local.text, local.profiles, local.mtime), 10);
  printKeyValue("remote:", formatSyncSide(colorHost(remote.host), remote.text, remoteProfiles, remote.mtime), 10);
  if (local.text === null || remote.text === null) return;
  const rows: Array<[string, string[]]> = [
    ["local only:", comparison.localOnly],
    ["remote only:", comparison.remoteOnly],
    ["differ:", comparison.changed],
    ["settings:", comparison.settings],
  ];
  for (const [label, names] of rows) {
    if (names.length > 0) printKeyValue(label, names.map(colorName).join(", "), 13);
  }
}

function syncHostHint(entry: SyncHostEntry, nowMs: number): string {
  const parts = [
    ...(entry.host ? [entry.host] : []),
    entry.synced_at ? `synced ${formatAgo(Date.parse(entry.synced_at), nowMs)} (${entry.direction ?? "?"})`
      : entry.connected_at ? `connected ${formatAgo(Date.parse(entry.connected_at), nowMs)}` : "never connected",
  ];
  return parts.join(" · ");
}

function sortedSyncHosts(hosts: Record<string, SyncHostEntry>): string[] {
  const time = (raw: string): number => Date.parse(hosts[raw].connected_at ?? "") || 0;
  return Object.keys(hosts).sort((left, right) => time(right) - time(left));
}

async function chooseSyncTarget(hosts: Record<string, SyncHostEntry>): Promise<SyncTarget> {
  const nowMs = Date.now();
  const known = sortedSyncHosts(hosts);
  const picked = known.length === 0 ? null : await select<string | null>("Sync with which device?", [
    ...known.map((raw) => ({ value: raw, label: raw, hint: syncHostHint(hosts[raw], nowMs) })),
    { value: null, label: "+ new device", hint: "user@host[:port] or an ssh config alias" },
  ]);
  const raw = picked ?? await input("Device (user@host[:port] or ssh alias)", { validate: (value) => syncTargetError(value) });
  return parseSyncTarget(raw);
}

function printSyncHelp(): void {
  console.log([
    textBold("Usage:"),
    "  ccs sync              # choose a remembered device or enter user@host, then pull or push profiles.json",
    "  ccs sync user@host    # sync with this device; user@host:port and ssh config aliases also work",
  ].join("\n"));
}

async function runDeviceSync(args: string[]): Promise<void> {
  if (isHelpArgument(args[0])) {
    assertExactArgs(args.slice(1), "sync help", 0);
    printSyncHelp();
    return;
  }
  assertMaxArgs(args, "sync [user@host]", 1);
  const hosts = await readSyncHosts();
  const interactive = isInteractive();
  if (!args[0] && !interactive) {
    console.log(textBold("ccs sync"));
    for (const raw of sortedSyncHosts(hosts)) {
      printKeyValue(`${raw}`, textDim(syncHostHint(hosts[raw], Date.now())));
    }
    console.log(textDim("run in an interactive terminal to choose a device, or pass user@host."));
    return;
  }
  const target = args[0] ? parseSyncTarget(args[0]) : await chooseSyncTarget(hosts);
  // Without a terminal ssh cannot ask for a password, so it fails instead of waiting.
  const remote = await readRemoteProfiles(target, { batch: !interactive });
  await recordSyncHost(target.raw, { connected_at: new Date().toISOString(), host: remote.host });

  const localText = await readTextIfExists(profilesPath());
  const localMtime = localText === null ? undefined : (await stat(profilesPath())).mtime;
  const localProfiles = localText === null ? null : parseProfiles(localText);
  const remoteProfiles = remote.text === null ? null : parseProfiles(remote.text, `remote profiles.json (${target.raw})`);
  if (!localProfiles && !remoteProfiles) {
    throw new Error(`profiles.json is missing on both devices; run ccs config first`);
  }
  const comparison = compareSyncedProfiles(localProfiles ?? {}, remoteProfiles ?? {});
  printSyncComparison(target, remote, { text: localText, profiles: localProfiles, mtime: localMtime }, remoteProfiles, comparison);
  if (localProfiles && remoteProfiles && isInSync(comparison)) {
    console.log(textGreen("in sync."));
    return;
  }
  if (!interactive) {
    console.log(textDim("run in an interactive terminal to pull or push."));
    return;
  }

  const remoteNewer = (remote.mtime?.getTime() ?? 0) > (localMtime?.getTime() ?? 0);
  const direction = await select<SyncDirection>("Direction", [
    { value: "pull", label: "pull", hint: `replace local profiles.json with ${remote.host}'s`, disabled: remoteProfiles ? undefined : "remote missing" },
    { value: "push", label: "push", hint: `replace ${remote.host}'s profiles.json with local`, disabled: localProfiles ? undefined : "local missing" },
  ], { default: !localProfiles || (remoteProfiles && remoteNewer) ? "pull" : "push" });

  const source = direction === "pull" ? remoteProfiles! : localProfiles!;
  const targetProfiles = direction === "pull" ? localProfiles : remoteProfiles;
  const next = planSyncedProfiles(source, targetProfiles);
  validateProfiles(next);
  const nextText = stringifyJson(next);
  const preview: PreviewFile = {
    label: "profiles.json",
    path: direction === "pull" ? profilesPath() : `${target.raw}:~/.config/codex-tools/profiles.json`,
    current: direction === "pull" ? localText : remote.text,
    next: nextText,
  };
  // Platforms whose current profile changes name or content on the receiving device.
  const affected = PLATFORMS.filter((platform) => {
    const before = currentProfileName(targetProfiles ?? {}, platform);
    const after = currentProfileName(next, platform);
    return Boolean(before) && (before !== after
      || JSON.stringify(profileFor(targetProfiles ?? {}, platform, before)) !== JSON.stringify(profileFor(next, platform, after)));
  });
  const dropped = affected.filter((platform) => currentProfileName(next, platform) !== currentProfileName(targetProfiles ?? {}, platform));
  // After a pull, local client files follow the current profile when its URL or key changed.
  const refresh = direction === "pull"
    ? affected.filter((platform) => Boolean(profileFor(next, platform, currentProfileName(next, platform))?.apiKey))
    : [];

  console.log(textBold(`ccs sync ${direction}`));
  printDiffBlock(preview);
  for (const platform of dropped) {
    console.log(`${textYellow("warning:")} current ${colorPlatform(platform)} ${currentProfileName(targetProfiles ?? {}, platform)} is not in the incoming file; it becomes ${currentProfileName(next, platform) ?? "none"}`);
  }
  for (const platform of refresh) {
    console.log(textDim(`${PLATFORM_LABELS[platform]} settings will switch to ${currentProfileName(next, platform)} as ccs use does.`));
  }
  if (direction === "push" && affected.length > 0) {
    console.log(`${textYellow("note:")} run ccs use on ${remote.host} so its ${affected.map((platform) => PLATFORM_LABELS[platform]).join(" and ")} settings follow the new current profile`);
  }
  console.log(textDim("no changes are written unless you type yes at the prompt."));
  if (!(await confirmApply())) {
    return;
  }

  const stamp = formatBackupStamp(new Date());
  let backup: string | null;
  if (direction === "pull") {
    if ((await readTextIfExists(profilesPath())) !== localText) {
      throw new Error("local profiles.json changed after preview; run ccs sync again");
    }
    backup = await backupPreviewFiles([preview], stamp);
    await writeVerified(preview);
    for (const platform of refresh) {
      await switchProfile(platform, currentProfileName(next, platform)!, next);
    }
  } else {
    backup = (await writeRemoteProfiles(target, nextText, remote.checksum, stamp)).backup;
  }
  await recordSyncHost(target.raw, { synced_at: new Date().toISOString(), direction });
  if (backup) {
    console.log(`backup: ${textBlue(direction === "pull" ? formatDisplayPath(backup) : `${remote.host}:${backup}`)}`);
  }
  console.log(`${direction === "pull" ? "pulled" : "pushed"}: ${textGreen(direction === "pull" ? formatDisplayPath(profilesPath()) : `${target.raw}`)}`);
}

function assertMaxArgs(argv: string[], command: string, count: number): void {
  if (argv.length > count) {
    throw new Error(`usage: ccs ${command}`);
  }
}

function assertExactArgs(argv: string[], command: string, count: number): void {
  if (argv.length !== count) {
    throw new Error(`usage: ccs ${command}`);
  }
}

function printPreviewSummary(title: string, files: PreviewFile[]): void {
  console.log(textBold(title));
  const backups = files.filter((file) => file.current !== null);
  if (backups.length > 0) {
    console.log(`backup: ${textBlue(backups.map((file) => file.label).join(", "))}`);
  }
  console.log(`files: ${textGreen(files.map((file) => file.label).join(", "))}`);
  console.log(textDim("no changes are written unless you type yes at the prompt."));
}

function printDiffBlock(file: PreviewFile): void {
  const currentNormalized = normalizePreviewContent(file.label, file.current ?? "");
  const nextNormalized = normalizePreviewContent(file.label, file.next);
  const patch = createTwoFilesPatch(
    `a/${file.label}`,
    `b/${file.label}`,
    currentNormalized,
    nextNormalized,
    "",
    "",
    { context: 3 },
  );

  console.log();
  console.log(textBold(file.label));
  console.log(textDim(file.path));
  for (const line of patch.trimEnd().split("\n")) {
    if (line.startsWith("--- ") || line.startsWith("+++ ")) {
      console.log(textDim(line));
    } else if (line.startsWith("+")) {
      console.log(textGreen(line));
    } else if (line.startsWith("-")) {
      console.log(textRed(line));
    } else if (line.startsWith("@@")) {
      console.log(textBlue(line));
    } else {
      console.log(textDim(line));
    }
  }
}

function redactPreviewSecrets(content: string): string {
  const lines = content.split("\n");
  return lines.map((line) => {
    const jsonMatch = line.match(/^(\s*"OPENAI_API_KEY"\s*:\s*")([^"]+)(".*)$/);
    if (jsonMatch) {
      return `${jsonMatch[1]}${maskSecretValue(jsonMatch[2] ?? "")}${jsonMatch[3]}`;
    }

    const tomlMatch = line.match(/^(\s*api_key\s*=\s*")([^"]+)(".*)$/);
    if (tomlMatch) {
      return `${tomlMatch[1]}${maskSecretValue(tomlMatch[2] ?? "")}${tomlMatch[3]}`;
    }

    const profileApiKeyMatch = line.match(/^(\s*"apiKey"\s*:\s*")([^"]+)(".*)$/);
    if (profileApiKeyMatch) {
      return `${profileApiKeyMatch[1]}${maskSecretValue(profileApiKeyMatch[2] ?? "")}${profileApiKeyMatch[3]}`;
    }

    return line;
  }).join("\n");
}

function maskSecretValue(value: string): string {
  if (!value) {
    return value;
  }
  return maskSecret(value);
}

function normalizePreviewContent(label: string, content: string): string {
  const redacted = redactPreviewSecrets(content);
  if (label.endsWith(".json")) {
    return normalizeJsonPreview(redacted);
  }
  if (label.endsWith(".toml")) {
    return normalizeTomlPreview(redacted);
  }
  return redacted;
}

function normalizeJsonPreview(content: string): string {
  if (!content.trim()) {
    return "";
  }
  try {
    return `${stringifyJson(parseJsonObject(content))}\n`;
  } catch {
    return content;
  }
}

function normalizeTomlPreview(content: string): string {
  if (!content.trim()) {
    return "";
  }

  const lines = content.split("\n");
  const normalized: string[] = [];
  let currentComment: string | null = null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith("#")) {
      currentComment = line;
      continue;
    }

    if (currentComment !== null) {
      if (trimmed) {
        normalized.push(currentComment);
        currentComment = null;
      } else {
        currentComment = null;
        continue;
      }
    }

    normalized.push(stripTomlInlineComment(line));
  }

  return normalized.join("\n");
}

function stripTomlInlineComment(line: string): string {
  let insideString = false;
  let quote = "";

  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (!insideString && (char === '"' || char === "'")) {
      insideString = true;
      quote = char;
      continue;
    }
    if (insideString && char === quote && line[index - 1] !== "\\") {
      insideString = false;
      continue;
    }
    if (!insideString && char === "#") {
      return line.slice(0, index).trimEnd();
    }
  }

  return line;
}

function printWarnings(warnings: string[]): void {
  if (warnings.length === 0) {
    return;
  }
  console.log();
  for (const warning of warnings) {
    console.log(`${textYellow("warning:")} ${warning}`);
  }
}

function configErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

type ListedProfile = { name: string; profile?: Profile; error?: string };
type ProfileGroup = { platform: Platform; current?: string; entries: ListedProfile[]; errors: string[] };

function inspectProfileGroup(profiles: ProfilesFile, platform: Platform): ProfileGroup {
  const group: ProfileGroup = { platform, entries: [], errors: [] };
  try {
    group.current = currentProfileName(profiles, platform);
  } catch (error) {
    group.errors.push(configErrorMessage(error));
  }
  try {
    group.entries = Object.keys(profilesOf(profiles, platform)).map((name) => {
      try {
        return { name, profile: profileFor(profiles, platform, name)! };
      } catch (error) {
        const message = configErrorMessage(error);
        group.errors.push(message);
        return { name, error: message };
      }
    });
  } catch (error) {
    group.errors.push(configErrorMessage(error));
  }
  return group;
}

function reportProfileErrors(groups: ProfileGroup[]): void {
  const errors = new Set(groups.flatMap((group) => group.errors));
  for (const error of errors) console.error(`${textYellow("warning:")} ${error}`);
}

function profilePlatforms(profiles: ProfilesFile, name: string): Platform[] {
  const matches: Platform[] = [];
  let failure: unknown;
  for (const platform of PLATFORMS) {
    try {
      if (Object.hasOwn(profilesOf(profiles, platform), name)) matches.push(platform);
    } catch (error) {
      failure ??= error;
    }
  }
  if (matches.length === 0 && failure) throw failure;
  return matches;
}

async function selectProfilePlatform(
  profiles: ProfilesFile,
  name: string,
  options: { switching?: boolean } = {},
): Promise<Platform> {
  const platforms = profilePlatforms(profiles, name);
  if (platforms.length === 0) throw new Error(`profile not found: ${name}`);
  if (platforms.length === 1) {
    profileFor(profiles, platforms[0], name);
    return platforms[0];
  }
  if (!isInteractive()) {
    throw new Error(`profile ${name} exists on Codex and Claude; run in an interactive terminal to select its platform`);
  }
  return select("Profile platform", platforms.map((platform) => {
    try {
      const profile = profileFor(profiles, platform, name)!;
      return {
        value: platform,
        label: colorPlatform(platform),
        disabled: options.switching && !profile.apiKey ? "missing apiKey" : undefined,
      };
    } catch (error) {
      return { value: platform, label: colorPlatform(platform), disabled: configErrorMessage(error) };
    }
  }));
}

async function addProfile(data: ProfilesFile, requestedName?: string): Promise<void> {
  if (requestedName !== undefined && (!requestedName || /\s/.test(requestedName))) {
    throw new Error("profile name must be nonempty and contain no spaces");
  }
  if (!isInteractive()) {
    throw new Error("ccs add requires an interactive terminal");
  }
  const matches = requestedName === undefined ? [] : profilePlatforms(data, requestedName);
  const platform = await select("Profile platform", PLATFORMS.map((platform) => ({
    value: platform,
    label: colorPlatform(platform),
  })), { default: matches.length === 1 ? matches[0] : "codex" });
  const name = requestedName ?? await input("Profile name", {
    validate: (value) => !value ? "a name is required"
      : /\s/.test(value) ? "names cannot contain spaces" : null,
  });
  const existing = profileFor(data, platform, name);
  const baseURL = await input("baseURL", {
    default: existing?.baseURL,
    validate: (value) => value ? null : "baseURL is required",
  });
  const apiKey = await input("apiKey", {
    default: existing?.apiKey || undefined,
    defaultLabel: existing?.apiKey ? maskSecret(existing.apiKey) : undefined,
    mask: true,
  });
  const conversion = platform === "codex" && await select<boolean>("Provider API", [
    { value: false, label: "Responses", hint: "send Codex Responses traffic unchanged" },
    { value: true, label: "Chat Completions only", hint: "convert Responses traffic to Chat Completions" },
  ], { default: existing?.routeConversion?.enabled ?? false });

  const profile: Profile = { baseURL, apiKey };
  if (conversion) profile.routeConversion = { enabled: true };
  printKeyValue(existing ? "update:" : "add:", `${colorName(name)}  ${colorPlatform(platform)}  ${colorUrl(profile.baseURL)}  ${formatApiKey(profile.apiKey)}`, 11);
  if (platform === "codex") printKeyValue("conversion:", formatRouteConversion(profile), 11);
  const latest = await readProfiles();
  if (JSON.stringify(latest) !== JSON.stringify(data)) {
    throw new Error("profiles.json changed after preview; run ccs add again");
  }
  // The first profile of a platform becomes its current profile.
  const current = currentProfileName(data, platform) ? data.current : { ...configObject(data.current, "current"), [platform]: name };
  await writeProfiles({
    ...data,
    profiles: { ...configObject(data.profiles, "profiles"), [platform]: { ...profilesOf(data, platform), [name]: profile } },
    current,
  }, data);
  if (!existing) {
    await recordProfileUsage(platform, name, "added_at");
  }
  console.log(`profile saved: ${textGreen(name)}`);
  await printProfileModels(name, profile, false);
}

function printProfileDetails(platform: Platform, name: string, profile: Profile): void {
  printProfileSummary("profile", name, profile);
  printKeyValue("platform:", colorPlatform(platform));
  if (platform === "codex") printKeyValue("conversion:", formatRouteConversion(profile));
}

async function resolveRunRoute(profileBaseUrl: string): Promise<{ baseURL: string; proxy: boolean }> {
  const runtime = await ensureProxyRunning(proxyOptions());
  if (!runtime) {
    return { baseURL: profileBaseUrl, proxy: false };
  }
  const baseURL = resolveProxySwitchBaseUrl(runtime.state);
  if (!baseURL) {
    throw new Error("proxy state has no base URL");
  }
  return { baseURL, proxy: true };
}

async function resolveActiveBaseUrl(profileBaseUrl: string): Promise<string> {
  return (await resolveRunRoute(profileBaseUrl)).baseURL;
}

function formatApiKey(apiKey: string): string {
  return apiKey ? textDim(maskSecret(apiKey)) : textDim("(empty)");
}

function formatSystemLabel(): string {
  const username = process.env.USER || process.env.LOGNAME || userInfo().username || "unknown";
  const host = (process.env.HOSTNAME || hostname() || "unknown").split(".")[0] || "unknown";
  return `${username}@${host}`;
}

function formatDisplayPath(path: string): string {
  const home = process.env.HOME;
  if (!home) {
    return path;
  }
  if (path === home) {
    return "~";
  }
  return path.startsWith(`${home}/`) ? `~/${path.slice(home.length + 1)}` : path;
}

function printProfileSummary(label: string, name: string, profile: Profile): void {
  printKeyValue(`${label}:`, `${colorName(name)}  ${colorUrl(profile.baseURL)}  ${formatApiKey(profile.apiKey)}`);
}

function formatRouteConversion(profile: Profile): string {
  return profile.routeConversion?.enabled ? textGreen("responses→chat") : textDim("off");
}

function formatProfileUrl(baseURL: string, full: boolean): string {
  if (full) return baseURL;
  try {
    return new URL(baseURL).host || baseURL;
  } catch {
    return baseURL;
  }
}

async function removeProfile(): Promise<void> {
  const data = await readProfiles();
  const groups = PLATFORMS.map((platform) => inspectProfileGroup(data, platform));
  if (groups.every((group) => group.entries.length === 0 && group.errors.length === 0)) {
    console.log(textDim("no profiles to remove."));
    return;
  }
  if (!isInteractive()) {
    throw new Error("ccs remove requires an interactive terminal");
  }
  reportProfileErrors(groups);
  const { value: name, tab } = await selectTabs("Remove which profile?", groups.map((group) => ({
    label: colorPlatform(group.platform),
    choices: group.entries.map(({ name, profile, error }) => ({
      value: name,
      label: name,
      hint: profile ? `${colorPlatform(group.platform)}  ${textDim(`${profile.baseURL}${group.current === name ? "  (current)" : ""}`)}` : textRed("invalid"),
      disabled: error,
    })),
  })));
  if (name === null) return;
  const platform = PLATFORMS[tab];
  const profiles = { ...profilesOf(data, platform) };
  const removed = profileFor(data, platform, name)!;
  delete profiles[name];
  const replacement = groups[tab].entries.find((entry) => entry.name !== name && entry.profile)?.name;
  const isCurrent = currentProfileName(data, platform) === name;
  const current = { ...configObject(data.current, "current") };
  if (isCurrent) {
    if (replacement) current[platform] = replacement;
    else delete current[platform];
  }
  printProfileSummary("remove", name, removed);
  if (isCurrent) {
    printKeyValue("current:", `${colorPlatform(platform)} ${textYellow(name)} -> ${replacement ? colorName(replacement) : textDim("none")}`);
  }
  console.log(textDim("no changes are written unless you type yes at the prompt."));
  if (!(await confirmApply())) {
    return;
  }
  const latest = await readProfiles();
  if (JSON.stringify(latest) !== JSON.stringify(data)) {
    throw new Error("profiles.json changed after preview; run ccs remove again");
  }
  await writeProfiles({ ...data, profiles: { ...configObject(data.profiles, "profiles"), [platform]: profiles }, current }, data);
  console.log(`profile removed: ${textRed(name)}`);
}

async function switchProfile(platform: Platform, name: string, data: ProfilesFile, showDetails = true): Promise<void> {
  const profile = profileFor(data, platform, name);
  if (!profile) {
    throw new Error(`profile not found: ${name}`);
  }

  if (!profile.apiKey) {
    throw new Error(`profile ${name} is missing apiKey`);
  }
  const current = configObject(data.current, "current");
  // With proxy mode every platform points at the proxy, which picks the profile per request.
  await writePlatformConnection(platform, { baseURL: await resolveActiveBaseUrl(profile.baseURL), apiKey: profile.apiKey });
  if (current[platform] !== name) {
    await writeProfiles({ ...data, current: { ...current, [platform]: name } }, data);
  }

  if (showDetails) printProfileDetails(platform, name, profile);
}

// With proxy mode the client must point at the proxy, which reads the profile itself.
async function platformFilesMatch(platform: Platform, profile: Profile): Promise<boolean> {
  const active = await readPlatformConnection(platform).catch(() => null);
  if (!active || active.apiKey !== profile.apiKey) return false;
  const proxyBaseUrl = resolveProxySwitchBaseUrl(await readProxyState(proxyOptions().stateRoot));
  return sameBaseUrl(active.baseURL, proxyBaseUrl ?? profile.baseURL);
}

function profileUsageHint(current: string | undefined, platform: Platform, name: string, entry: ProfileUsageEntry | undefined, nowMs: number): string {
  const used = profileLastUsedMs(entry);
  const parts = [
    ...(current === name ? ["current"] : []),
    used === null ? "never used" : `used ${formatAgo(used, nowMs)}`,
    ...(entry?.switched_at ? [`switched ${formatAgo(Date.parse(entry.switched_at), nowMs)}`] : []),
  ];
  return `${colorPlatform(platform)} ${textDim(`· ${parts.join(" · ")}`)}`;
}

async function useProfile(profiles: ProfilesFile, requestedName?: string): Promise<void> {
  if (requestedName !== undefined) {
    await applyProfileSelection(await selectProfilePlatform(profiles, requestedName, { switching: true }), requestedName);
    return;
  }
  const groups = PLATFORMS.map((platform) => inspectProfileGroup(profiles, platform));
  if (groups.every((group) => group.entries.length === 0 && group.errors.length === 0)) {
    console.log(textDim("no profiles; run ccs add first."));
    return;
  }
  const usage = await readProfileUsage();
  const nowMs = Date.now();
  if (!isInteractive()) {
    for (const group of groups) {
      console.log(colorPlatform(group.platform));
      for (const { name, error } of group.entries) {
        console.log(`${group.current === name ? textGreen("*") : " "} ${colorName(name)}  ${error ? textRed("invalid") : profileUsageHint(group.current, group.platform, name, usage[group.platform]?.[name], nowMs)}`);
      }
    }
    reportProfileErrors(groups);
    console.log(textDim("run in an interactive terminal to switch."));
    return;
  }
  const lastActive = (name: string): number => Math.max(
    profileLastUsedMs(usage.codex?.[name]) ?? 0,
    Date.parse(usage.codex?.[name]?.switched_at ?? "") || 0,
  );
  const previous = groups[0].entries
    .filter(({ name, profile }) => profile?.apiKey && groups[0].current !== name)
    .map(({ name }) => name).sort((left, right) => lastActive(right) - lastActive(left))[0];
  reportProfileErrors(groups);
  const { value: name, tab } = await selectTabs("Switch to which profile?", groups.map((group) => ({
    label: colorPlatform(group.platform),
    choices: group.entries.map(({ name, profile, error }) => ({
      value: name,
      label: name,
      hint: error ? textRed("invalid") : profileUsageHint(group.current, group.platform, name, usage[group.platform]?.[name], nowMs),
      disabled: error ?? (profile?.apiKey ? undefined : "missing apiKey"),
    })),
  })), { default: previous });
  if (name !== null) await applyProfileSelection(PLATFORMS[tab], name);
}

async function applyProfileSelection(platform: Platform, name: string, showDetails = true): Promise<void> {
  const profiles = await readProfiles();
  const previousValue = configObject(profiles.current, "current")[platform];
  const previousName = typeof previousValue === "string" ? previousValue : undefined;
  const profile = profileFor(profiles, platform, name);
  if (previousName === name && profile?.apiKey) {
    // Selecting the current profile re-applies it when the client files no longer match it,
    // for example after `ccs sync` pulled a new key.
    if (await platformFilesMatch(platform, profile)) {
      console.log(textDim("no changes."));
    } else {
      await switchProfile(platform, name, profiles, showDetails);
      printKeyValue("current:", `${colorName(name)}  ${textDim(`${PLATFORM_LABELS[platform]} files re-applied`)}`);
    }
    return;
  }
  await switchProfile(platform, name, profiles, showDetails);
  await recordProfileUsage(platform, name, "switched_at");
  printKeyValue("current:", `${colorPlatform(platform)} ${previousName ? `${textYellow(previousName)} -> ` : ""}${colorName(name)}`);
}

// One line per platform that has profiles; Codex always shows.
async function printStatus(): Promise<void> {
  const profiles = await readProfiles();
  const usage = await readProfileUsage();
  for (const platform of PLATFORMS) {
    try {
      const name = currentProfileName(profiles, platform);
      if (platform !== "codex" && !name && Object.keys(profilesOf(profiles, platform)).length === 0) continue;
      const profile = profileFor(profiles, platform, name);
      if (!name || !profile) {
        printKeyValue(colorPlatform(platform, ":"), textDim(name ? `${name} (missing)` : "none"), 11);
        continue;
      }
      const switchedAt = usage[platform]?.[name]?.switched_at;
      printKeyValue(colorPlatform(platform, ":"), [
        colorName(name),
        colorUrl(profile.baseURL),
        formatApiKey(profile.apiKey),
        ...(platform === "codex" && profile.routeConversion?.enabled ? [formatRouteConversion(profile)] : []),
        ...(switchedAt ? [textDim(`switched ${formatAgo(Date.parse(switchedAt))}`)] : []),
      ].join("  "), 11);
    } catch (error) {
      printKeyValue(colorPlatform(platform, ":"), textYellow("invalid"), 11);
      console.error(`${textYellow("warning:")} ${configErrorMessage(error)}`);
    }
  }
  printKeyValue("host:", colorHost(formatSystemLabel()), 11);
  printKeyValue("files:", colorPath(formatDisplayPath(profilesPath())), 11);
}

type ProfileListOptions = {
  fullUrl: boolean;
  status: boolean;
};

function formatProfileListAge(ms: number | null, nowMs: number): string {
  if (ms === null) return "-";
  const elapsed = Math.max(0, nowMs - ms);
  if (elapsed < 60_000) return "now";
  const [unit, size] = elapsed >= 86_400_000 ? ["day", 86_400_000] : elapsed >= 3_600_000 ? ["hr", 3_600_000] : ["min", 60_000];
  return `${Math.floor(elapsed / size)}${unit}`;
}

function formatProfileListHint(values: string[], widths: number[]): string {
  return values.map((value, index) => padVisibleRight(value, widths[index])).join("  ");
}

function formatProfileResult(status: ProxyProfileStatus | undefined): string {
  const result = status?.result;
  if (!result) return textDim("unknown");
  if (result.outcome === "cancelled") return textYellow("CANCELLED");
  const code = result.status === null ? "" : ` ${result.status}`;
  return result.outcome === "ok" ? textGreen(`OK${code}`) : textRed(`ERROR${code}`);
}

function formatProfileSearch(status: ProxyProfileStatus | undefined): string {
  const search = status?.search;
  if (!search) return textDim("unknown");
  if (search.outcome === "ok") return textGreen("OK");
  if (search.outcome === "cancelled") return textYellow("CANCELLED");
  const code = search.status === null ? "" : ` ${search.status}`;
  return search.outcome === "unsupported"
    ? textYellow(`UNSUPPORTED${code}`)
    : textRed(`ERROR${code}`);
}

function compareProfileListTimes(left: number | null, right: number | null): number {
  if (left === null) return right === null ? 0 : 1;
  if (right === null) return -1;
  return right - left;
}

function sortProfileEntries(
  entries: ListedProfile[],
  usage: Record<string, ProfileUsageEntry> | undefined,
): ListedProfile[] {
  return entries.sort((leftEntry, rightEntry) => {
    const left = usage?.[leftEntry.name];
    const right = usage?.[rightEntry.name];
    return compareProfileListTimes(profileLastUsedMs(left), profileLastUsedMs(right))
      || compareProfileListTimes(left?.switched_at ? Date.parse(left.switched_at) : null, right?.switched_at ? Date.parse(right.switched_at) : null)
      || compareProfileListTimes(left?.added_at ? Date.parse(left.added_at) : null, right?.added_at ? Date.parse(right.added_at) : null);
  });
}

async function printProfileList(profiles: ProfilesFile, options: ProfileListOptions): Promise<void> {
  const usage = await readProfileUsage();
  const statuses = await readProxyProfileStatuses(proxyOptions().stateRoot);
  const nowMs = Date.now();
  const columns: TableColumn[] = [
    { key: "marker", title: "CUR" },
    { key: "name", title: "PROFILE" },
    ...(options.status ? [
      { key: "used", title: "USED" },
      { key: "recent", title: "RECENT" },
      { key: "total", title: "TOTAL" },
      { key: "result", title: "RESULT" },
      { key: "when", title: "WHEN" },
      { key: "succeeded", title: "LAST OK" },
      { key: "search", title: "SEARCH" },
    ] : [
      { key: "url", title: "URL", flex: true, shrinkPriority: 20 },
      { key: "key", title: "KEY", shrinkPriority: 10 },
      { key: "conversion", title: "API", shrinkPriority: 30 },
      { key: "search", title: "SEARCH", shrinkPriority: 40 },
      { key: "added", title: "ADDED", shrinkPriority: 50 },
      { key: "used", title: "USED", shrinkPriority: 50 },
      { key: "switched", title: "SWITCHED", shrinkPriority: 50 },
    ]),
  ];
  const groups = PLATFORMS.map((platform) => inspectProfileGroup(profiles, platform));
  reportProfileErrors(groups);
  const tables = groups.map(({ platform, current, entries }) => ({
    platform,
    current,
    rows: sortProfileEntries(entries, usage[platform]).map(({ name, profile, error }) => {
      const entry = usage[platform]?.[name];
      const status = statuses?.[platform].get(name);
      const cells: TableRow = {
        marker: current === name ? textGreen("*") : "",
        name: colorName(name),
        used: textDim(formatProfileListAge(profileLastUsedMs(entry), nowMs)),
        ...(options.status ? {
          result: error ? textRed("INVALID") : !profile?.apiKey ? textRed("NO KEY") : formatProfileResult(status),
          recent: String(status?.recentRequestCount ?? 0),
          total: String(status?.totalRequestCount ?? 0),
          when: textDim(formatProfileListAge(status?.result ? Date.parse(status.result.completedAt) : null, nowMs)),
          succeeded: textDim(formatProfileListAge(status?.result?.succeededAt ? Date.parse(status.result.succeededAt) : null, nowMs)),
          search: formatProfileSearch(status),
        } : {
          url: profile ? colorUrl(formatProfileUrl(profile.baseURL, options.fullUrl)) : textRed("invalid"),
          key: profile?.apiKey ? textDim(maskSecret(profile.apiKey)) : textDim("(empty)"),
          conversion: profile && platform === "codex" ? formatRouteConversion(profile) : textDim("-"),
          search: formatProfileSearch(status),
          added: textDim(formatProfileListAge(entry?.added_at ? Date.parse(entry.added_at) : null, nowMs)),
          switched: textDim(formatProfileListAge(entry?.switched_at ? Date.parse(entry.switched_at) : null, nowMs)),
        }),
      };
      return { name, current: current === name, cells, disabled: error ?? (options.status && !profile?.apiKey ? "missing apiKey" : undefined) };
    }),
  }));
  if (isInteractive()) {
    const hintColumns = columns.slice(2);
    const titles = hintColumns.map((column) => column.title);
    const { value: name, tab } = await selectTabs(options.status ? "Switch to which profile?" : "Profiles", tables.map(({ platform, current, rows }) => {
      const values = rows.map((row) => hintColumns.map((column) => String(row.cells[column.key] ?? "")));
      const widths = titles.map((title, index) => Math.max(visibleLength(title), ...values.map((row) => visibleLength(row[index]))));
      return {
        label: `${colorPlatform(platform)} · ${colorName(current ?? "-")}`,
        header: { selectionTitle: "SEL", label: "CUR PROFILE", hint: formatProfileListHint(titles, widths) },
        choices: rows.map((row, index) => ({
          value: row.name,
          label: `${row.current ? "*" : " "}   ${row.name}`,
          hint: formatProfileListHint(values[index], widths),
          disabled: row.disabled,
        })),
      };
    }), { browse: !options.status, default: options.status ? groups[0].current : undefined });
    if (name !== null) await applyProfileSelection(PLATFORMS[tab], name, !options.status);
    return;
  }

  for (const { platform, rows } of tables) {
    console.log(colorPlatform(platform));
    printTable(columns, rows.map((row) => row.cells));
  }
}

function parseProfileListOptions(args: string[]): ProfileListOptions {
  if (args.length === 0) return { fullUrl: false, status: false };
  if (args.length === 1 && args[0] === "--full") return { fullUrl: true, status: false };
  throw new Error("usage: ccs list [--full]");
}

function buildModelsUrl(baseURL: string): string | null {
  const value = baseURL.trim();
  if (!value) {
    return null;
  }

  try {
    const url = new URL(value);
    const path = url.pathname.replace(/\/+$/, "");
    url.pathname = path === "" ? "/v1/models" : path.endsWith("/v1") ? `${path}/models` : `${path}/v1/models`;
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return null;
  }
}

function parseModelsResponse(value: unknown): ModelEntry[] | null {
  const root = value && typeof value === "object" ? value as Record<string, unknown> : {};
  if (!Array.isArray(root.data)) {
    return null;
  }

  const models: ModelEntry[] = [];
  for (const item of root.data) {
    const record = item && typeof item === "object" ? item as Record<string, unknown> : {};
    const id = record.id;
    if (typeof id !== "string" || !id.trim()) {
      return null;
    }
    models.push({
      id: id.trim(),
      ownedBy: typeof record.owned_by === "string" && record.owned_by.trim() ? record.owned_by.trim() : null,
      created: typeof record.created === "number" && Number.isFinite(record.created) ? record.created : null,
    });
  }
  return models;
}

async function fetchModels(name: string, profile: Profile): Promise<{ url: string; models: ModelEntry[] }> {
  if (!profile.apiKey) {
    throw new Error(`profile ${name} has no apiKey`);
  }
  const url = buildModelsUrl(profile.baseURL);
  if (!url) {
    throw new Error(`profile ${name} has an invalid baseURL: ${profile.baseURL || "(empty)"}`);
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), modelsHttpTimeoutMs);
  let response: Response;
  try {
    response = await fetch(url, {
      method: "GET",
      headers: { Authorization: `Bearer ${profile.apiKey}` },
      signal: controller.signal,
    });
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      throw new Error(`GET ${url} timed out after ${modelsHttpTimeoutMs / 1000}s`, { cause: error });
    }
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`GET ${url} failed: ${message}`, { cause: error });
  } finally {
    clearTimeout(timeout);
  }

  if (!response.ok) {
    throw new Error(`GET ${url} failed: HTTP ${response.status}`);
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch (error) {
    throw new Error(`GET ${url} returned invalid JSON`, { cause: error });
  }

  const models = parseModelsResponse(payload);
  if (!models) {
    throw new Error(`GET ${url} returned an invalid model list`);
  }
  return { url, models };
}

function formatModelCreated(value: number | null): string {
  if (value === null) {
    return "-";
  }
  const date = new Date(value * 1000);
  return Number.isNaN(date.getTime()) ? "-" : date.toISOString().slice(0, 10);
}

function parseModelsArgs(args: string[]): ModelsOptions {
  let profile: string | undefined;
  let json = false;
  for (const arg of args) {
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg.startsWith("-")) {
      throw new Error(`unknown argument for ccs models: ${arg}`);
    }
    if (profile !== undefined) {
      throw new Error("usage: ccs models [PROFILE] [--json]");
    }
    profile = arg;
  }
  return { profile, json };
}

async function printModels(profiles: ProfilesFile, args: string[]): Promise<void> {
  if (isHelpArgument(args[0])) {
    assertExactArgs(args.slice(1), "models help", 0);
    printModelsHelp();
    return;
  }

  const options = parseModelsArgs(args);
  const platform = options.profile === undefined ? "codex" : await selectProfilePlatform(profiles, options.profile);
  const name = options.profile ?? currentProfileName(profiles, platform);
  if (!name) throw new Error("profiles.current.codex was not found");
  const profile = profileFor(profiles, platform, name);
  if (!profile) {
    throw new Error(`profile not found: ${name}`);
  }

  await printProfileModels(name, profile, options.json);
}

async function printProfileModels(name: string, profile: Profile, json: boolean): Promise<void> {
  const { url, models } = await fetchModels(name, profile);

  if (json) {
    console.log(stringifyJson({
      version: 1,
      profile: name,
      url,
      models: models.map((model) => ({
        id: model.id,
        owned_by: model.ownedBy,
        created: model.created,
      })),
    }).trimEnd());
    return;
  }

  printKeyValue("profile:", `${colorName(name)}  ${colorUrl(url)}`);
  if (models.length === 0) {
    console.log(textDim("no models reported"));
    return;
  }

  const columns: TableColumn[] = [
    { key: "id", title: "model" },
    { key: "ownedBy", title: "owned_by" },
    { key: "created", title: "created" },
  ];
  printTable(columns, models.map((model) => ({
    id: colorName(model.id),
    ownedBy: model.ownedBy ? textDim(model.ownedBy) : textDim("-"),
    created: textDim(formatModelCreated(model.created)),
  })));
}

function printModelsHelp(): void {
  console.log([
    textBold("Usage:"),
    "  ccs models                 # list models for the current profile",
    "  ccs models PROFILE         # list models for one profile",
    "  ccs models PROFILE --json  # print the model list as JSON",
  ].join("\n"));
}

function usageLines(): string[] {
  return [
    "  ccs                                  # show current profile",
    "  ccs version                          # print package version",
    "  ccs -v                               # print package version",
    "  ccs PROFILE                          # show profile details",
    "  ccs models [PROFILE] [--json]        # list models from the profile v1/models endpoint",
    "  ccs proxy [--history N]              # show proxy status",
    "  ccs proxy [watch|reroute|cancel|capture|search|compact|config|install|restart|restore|serve] # manage proxy state and runtime",
    "  ccs use [NAME]                       # switch to a profile",
    "  ccs list [--full] | l [--full]       # list profiles",
    "  ccs status                           # choose a provider by local status",
    "  ccs config                           # create or update profiles.json, config.toml, and AGENTS.md from the templates",
    "  ccs sync [user@host]                 # pull or push profiles.json with another device over ssh",
    "  ccs add [NAME]                       # create or edit a profile; save after entering its values",
    "  ccs remove                           # choose a profile to remove",
    "  ccs stats                            # summarize local command and prompt usage",
  ];
}

function printHelp(): void {
  console.log([
    textBold("Usage:"),
    ...usageLines(),
  ].join("\n"));
}

function isHelpArgument(value: string | undefined): boolean {
  return value === "help" || value === "--help" || value === "-h";
}

function printCommandFooter(rows: CommandFooterRow[]): void {
  console.log(formatCommandFooterLines(rows).map(textDim).join("\n"));
}

const CCS_COMMAND_SHORTCUTS: Shortcut[] = [
  { key: "v", label: "version" },
  { key: "m", label: "models" },
  { key: "u", label: "use" },
  { key: "l", label: "list" },
  { key: "t", label: "status", at: 1 },
  { key: "c", label: "config" },
  { key: "s", label: "sync" },
  { key: "d", label: "add", at: 1 },
  { key: "r", label: "remove" },
  { key: "a", label: "stats", at: 2 },
];
const CCS_NAMESPACE_SHORTCUTS: Shortcut[] = [
  { key: "p", label: "proxy" },
  { key: "h", label: "help" },
];

function printUsageHelp(): void {
  if (!isInteractive()) {
    printCommandFooter([
      {
        label: "commands:",
        commands: ["version", "PROFILE", "models", ...CCS_COMMAND_SHORTCUTS.slice(2).map((shortcut) => shortcut.label)],
      },
      {
        label: "namespaces:",
        commands: ["proxy", "--help"],
      },
    ]);
    return;
  }
  const separator = textDim(" | ");
  console.log(`${textDim("commands:  ")} ${[
    formatShortcut(CCS_COMMAND_SHORTCUTS[0]),
    textDim("PROFILE"),
    ...CCS_COMMAND_SHORTCUTS.slice(1).map(formatShortcut),
  ].join(separator)}`);
  console.log(`${textDim("namespaces:")} ${CCS_NAMESPACE_SHORTCUTS.map(formatShortcut).join(separator)}`);
}

export async function runCcs(argv: string[]): Promise<void> {
  const command = argv[0] ?? "";
  const args = argv.slice(1);

  if (isHelpArgument(command)) {
    printHelp();
    return;
  }

  if (isVersionArgument(command)) {
    printToolVersionIfRequested("ccs", argv);
    return;
  }

  if (command === "config") {
    await runConfig(args);
    return;
  }

  if (command === "sync") {
    await runDeviceSync(args);
    return;
  }

  if (command === "stats") {
    await runCcsStats(args);
    return;
  }

  if (command === "proxy") {
    await runProxyCommand(args, proxyOptions());
    return;
  }

  const profiles = await readProfiles();

  if (!command) {
    await printStatus();
    printUsageHelp();
    const key = await readShortcutKey([...CCS_COMMAND_SHORTCUTS, ...CCS_NAMESPACE_SHORTCUTS]);
    const shortcut = [...CCS_COMMAND_SHORTCUTS, ...CCS_NAMESPACE_SHORTCUTS].find((entry) => entry.key === key);
    if (!shortcut) return;
    setUsageCommand("ccs", [shortcut.label], "shortcut");
    process.exitCode = 0;
    await runCcs([shortcut.label]);
    return;
  }

  if (command === "status") {
    assertExactArgs(args, "status", 0);
    await printProfileList(profiles, { fullUrl: false, status: true });
    return;
  }

  if (command === "list" || command === "l") {
    await printProfileList(profiles, parseProfileListOptions(args));
    return;
  }

  if (command === "models") {
    await printModels(profiles, args);
    return;
  }

  if (command === "add") {
    assertMaxArgs(args, "add [NAME]", 1);
    await addProfile(profiles, args[0]);
    return;
  }

  if (command === "remove") {
    assertExactArgs(args, "remove", 0);
    await removeProfile();
    return;
  }

  if (command === "use") {
    assertMaxArgs(args, "use [NAME]", 1);
    await useProfile(profiles, args[0]);
    return;
  }

  if (profilePlatforms(profiles, command).length > 0) {
    assertExactArgs(args, command, 0);
    const platform = await selectProfilePlatform(profiles, command);
    printProfileDetails(platform, command, profileFor(profiles, platform, command)!);
    return;
  }

  console.error(`${textRed("unknown command:")} ${basename(command)}`);
  process.exitCode = 1;
}
