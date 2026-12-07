import { access, mkdir, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import { dirname, extname, join, resolve } from "node:path";
import { rejectRemovedYesFlags } from "../lib/confirm.js";
import { formatDurationMs } from "../lib/format.js";
import { colorPath, colorUrl, printKeyValue } from "../lib/output.js";
import { isInteractive, input, select } from "../lib/prompt.js";
import { codexToolsConfigDir, formatHomePath, homeDir } from "../lib/paths.js";
import { readProfiles, writeProfiles, type CttsConfig, type ProfilesFile } from "../lib/profiles.js";
import { maskSecret, textDim, textGreen, textRed } from "../lib/text.js";
import { printToolVersionIfRequested } from "../lib/version.js";

export const CTTS_DEFAULT_API_URL = "https://api.fish.audio";
export const CTTS_DEFAULT_MODEL = "s2.1-pro-free";

const requestTimeoutMs = 120_000;

export type CttsResolvedConfig = {
  apiUrl: string;
  endpoint: string;
  apiKey?: string;
  model: string;
  references: Record<string, string>;
  defaultReference?: string;
};

export type CttsArgs = {
  text: string;
  reference?: string;
  outputPath: string;
};

type CttsDependencies = {
  fetch: typeof fetch;
  confirm: (action: string) => Promise<boolean>;
  now: () => Date;
  profiles: () => Promise<ProfilesFile>;
  writeProfiles: (profiles: ProfilesFile) => Promise<void>;
};

const defaultDependencies: CttsDependencies = {
  fetch,
  confirm: confirmCtts,
  now: () => new Date(),
  profiles: readProfiles,
  writeProfiles,
};

export async function runCtts(argv: string[], overrides: Partial<CttsDependencies> = {}): Promise<void> {
  if (printToolVersionIfRequested("ctts", argv)) return;
  if (argv.length === 1 && isHelp(argv[0])) {
    printHelp();
    return;
  }

  const dependencies = { ...defaultDependencies, ...overrides };
  if (argv.length === 0) {
    printStatus(await dependencies.profiles());
    return;
  }
  if (argv[0] === "config") {
    if (argv.length !== 1) throw new Error("usage: ctts config");
    await runCttsConfig(await dependencies.profiles(), dependencies.writeProfiles);
    return;
  }
  if (argv[0] === "reference") {
    if (argv.length !== 1) throw new Error("usage: ctts reference");
    await runReferenceManager(dependencies);
    return;
  }

  const profiles = await dependencies.profiles();
  const config = resolveCttsConfig(profiles);
  if (!config.apiKey) throw new Error("Fish API key is missing; run ctts config");
  const args = parseArgs(argv, dependencies.now(), config);
  const selected = resolveReference(config, args.reference);
  await assertOutputAvailable(args.outputPath);
  printPreview(config, args, selected);
  if (!(await dependencies.confirm("Generate audio?"))) return;

  await mkdir(dirname(args.outputPath), { recursive: true, mode: 0o700 });
  const startedAt = dependencies.now();
  const abortController = new AbortController();
  const cancelRequest = (): void => abortController.abort();
  process.once("SIGINT", cancelRequest);
  try {
    const bytes = await requestAudio(
      dependencies.fetch,
      config,
      args.text,
      selected.id,
      abortController.signal,
    );
    await writeFile(args.outputPath, bytes, { flag: "wx", mode: 0o600 });
    const durationMs = Math.max(0, dependencies.now().getTime() - startedAt.getTime());
    printKeyValue("result:", textGreen("generated"));
    printKeyValue("output:", colorPath(formatHomePath(args.outputPath)));
    printKeyValue("audio:", `${bytes.length} bytes`);
    printKeyValue("duration:", formatDurationMs(durationMs));
  } catch (error) {
    if (abortController.signal.aborted) throw new CttsCanceledError();
    throw error;
  } finally {
    process.off("SIGINT", cancelRequest);
  }
}

export function resolveCttsConfig(profiles: ProfilesFile): CttsResolvedConfig {
  const config = profiles.ctts ?? {};
  const apiUrl = config.apiUrl?.trim() || CTTS_DEFAULT_API_URL;
  return {
    apiUrl,
    endpoint: buildTtsEndpoint(apiUrl),
    apiKey: config.apiKey?.trim() || undefined,
    model: config.model?.trim() || CTTS_DEFAULT_MODEL,
    references: { ...(config.references ?? {}) },
    defaultReference: config.defaultReference?.trim() || undefined,
  };
}

export function parseArgs(
  argv: string[],
  now = new Date(),
  defaults?: Pick<CttsResolvedConfig, "defaultReference">,
): CttsArgs {
  rejectRemovedYesFlags(argv, "ctts");
  let text: string | undefined;
  let reference: string | undefined;
  let outputPath: string | undefined;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "-t" || arg === "--text") {
      text = requireValue(argv, index);
      index += 1;
      continue;
    }
    if (arg === "-r" || arg === "--reference") {
      reference = requireValue(argv, index).trim();
      if (!reference) throw new Error(`${arg} requires a non-empty value`);
      index += 1;
      continue;
    }
    if (arg === "-o" || arg === "--out") {
      outputPath = resolve(requireValue(argv, index));
      index += 1;
      continue;
    }
    if (isHelp(arg)) throw new Error("help must be used without synthesis arguments");
    throw new Error(`unknown argument: ${arg}`);
  }

  const normalizedText = text?.trim() ?? "";
  if (!normalizedText) throw new Error("-t/--text is required");
  reference ||= defaults?.defaultReference;
  if (!reference) throw new Error("reference is required; configure a default or pass -r/--reference");
  const resolvedOutput = outputPath ?? join(cttsDefaultOutputDir(), defaultOutputName(now));
  if (extname(resolvedOutput).toLowerCase() !== ".mp3") {
    throw new Error("output path must end with .mp3");
  }
  return { text: normalizedText, reference, outputPath: resolvedOutput };
}

export function buildTtsEndpoint(apiUrl: string): string {
  let url: URL;
  try {
    url = new URL(apiUrl.trim().replace(/\/+$/u, ""));
  } catch {
    throw new Error("Fish API address is invalid");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("Fish API address must use http or https");
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error("Fish API address must not contain credentials, a query, or a fragment");
  }
  const path = url.pathname.replace(/\/+$/u, "");
  if (/\/v1\/tts$/u.test(path)) {
    url.pathname = path;
  } else if (/\/v1$/u.test(path)) {
    url.pathname = `${path}/tts`;
  } else {
    url.pathname = `${path}/v1/tts`;
  }
  return url.toString();
}

export function buildRequestBody(text: string, referenceId: string): Record<string, unknown> {
  return {
    text,
    reference_id: referenceId,
    format: "mp3",
    mp3_bitrate: 128,
    normalize: true,
    latency: "normal",
    prosody: {
      speed: 1,
      volume: 0,
      normalize_loudness: true,
    },
  };
}

export function resolveReference(
  config: Pick<CttsResolvedConfig, "references">,
  selection: string | undefined,
): { name: string; id: string } {
  if (!selection) throw new Error("reference is required; configure a default or pass -r/--reference");
  if (Object.hasOwn(config.references, selection)) {
    return { name: selection, id: config.references[selection] };
  }
  const matchingName = Object.keys(config.references).find((name) => config.references[name] === selection);
  if (matchingName) return { name: matchingName, id: selection };
  throw new Error(`reference is not configured: ${selection}; add it with ctts reference`);
}

export function referenceNameFromId(id: string): string {
  return `${id.slice(0, 4)}${id.slice(-2)}`;
}

export function cttsDefaultOutputDir(): string {
  return join(homeDir(), "Music", "ctts");
}

export async function runCttsConfig(
  profiles?: ProfilesFile,
  writeProfilesImpl: (value: ProfilesFile) => Promise<void> = writeProfiles,
): Promise<void> {
  const data = profiles ?? await readProfiles();
  if (!isInteractive()) {
    console.log(textDim("ctts config requires a terminal; no configuration was written."));
    printStatus(data);
    return;
  }
  const current = data.ctts ?? {};
  const apiUrl = await input("Fish API address", {
    default: current.apiUrl ?? CTTS_DEFAULT_API_URL,
    validate: (value) => {
      try {
        buildTtsEndpoint(value);
        return null;
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    },
  });
  const apiKey = await input("Fish API key", {
    default: current.apiKey,
    defaultLabel: current.apiKey ? maskSecret(current.apiKey) : undefined,
    mask: true,
    validate: (value) => value ? null : "API key is required",
  });
  const model = await input("Fish model", {
    default: current.model ?? CTTS_DEFAULT_MODEL,
    validate: (value) => value ? null : "model is required",
  });
  const references = current.references ?? {};
  const referenceChoices = [
    { value: "", label: "none", hint: "require -r for each request" },
    ...Object.entries(references).map(([name, id]) => ({ value: name, label: name, hint: id })),
  ];
  const defaultReference = await select("Default reference", referenceChoices, {
    default: current.defaultReference ?? "",
  });
  const next: CttsConfig = {
    apiUrl: apiUrl.trim(),
    apiKey,
    model: model.trim(),
    references,
    defaultReference: defaultReference || undefined,
  };
  const nextProfiles: ProfilesFile = { ...data, ctts: next };
  await writeProfilesImpl(nextProfiles);
  console.log(`\nctts configuration saved: ${colorPath(join(codexToolsConfigDir(), "profiles.json"))}`);
  printStatus(nextProfiles);
}

async function runReferenceManager(dependencies: CttsDependencies): Promise<void> {
  let profiles = await dependencies.profiles();
  if (!isInteractive()) {
    printReferences(profiles);
    console.log(textDim("ctts reference requires a terminal; no changes were written."));
    return;
  }

  while (true) {
    printReferences(profiles);
    const references = Object.entries(profiles.ctts?.references ?? {});
    const choices = [
      { value: "add", label: "add reference" },
      ...(references.length ? [
        { value: "remove", label: "remove reference" },
        { value: "default", label: "set default reference" },
      ] : []),
      { value: "done", label: "done" },
    ];
    const action = await select("Reference manager", choices);
    if (action === "done") return;
    if (action === "add") {
      profiles = await addReference(profiles, dependencies);
      continue;
    }
    if (action === "remove") {
      profiles = await removeReference(profiles, dependencies);
      continue;
    }
    profiles = await setDefaultReference(profiles, dependencies);
  }
}

async function addReference(profiles: ProfilesFile, dependencies: CttsDependencies): Promise<ProfilesFile> {
  const config = profiles.ctts ?? {};
  const references = config.references ?? {};
  const referenceId = await input("Reference ID", {
    validate: (value) => {
      if (!value) return "a reference ID is required";
      return Object.values(references).includes(value) ? "this ID already has a name" : null;
    },
  });
  const generatedName = referenceNameFromId(referenceId);
  const name = await input("Reference name", {
    default: generatedName,
    defaultLabel: generatedName,
    validate: (value) => Object.hasOwn(references, value) ? "this name is already used" : null,
  });
  const nextReferences = Object.fromEntries([...Object.entries(references), [name, referenceId]]);
  const nextProfiles: ProfilesFile = { ...profiles, ctts: { ...config, references: nextReferences } };
  printKeyValue("add:", `${name} (${referenceId})`);
  await writeReferenceProfiles(profiles, nextProfiles, dependencies);
  printKeyValue("result:", textGreen("saved"));
  return nextProfiles;
}

async function removeReference(profiles: ProfilesFile, dependencies: CttsDependencies): Promise<ProfilesFile> {
  const config = profiles.ctts ?? {};
  const references = config.references ?? {};
  const name = await select("Remove which reference?", Object.entries(references).map(([name, id]) => ({
    value: name,
    label: name,
    hint: id,
  })));
  printKeyValue("remove:", `${name} (${references[name]})`);
  if (!(await dependencies.confirm("Remove reference?"))) return profiles;

  const nextReferences = Object.fromEntries(Object.entries(references).filter(([entry]) => entry !== name));
  const nextConfig: CttsConfig = {
    ...config,
    references: nextReferences,
    defaultReference: config.defaultReference === name ? undefined : config.defaultReference,
  };
  const nextProfiles: ProfilesFile = { ...profiles, ctts: nextConfig };
  await writeReferenceProfiles(profiles, nextProfiles, dependencies);
  printKeyValue("result:", textGreen("removed"));
  return nextProfiles;
}

async function setDefaultReference(profiles: ProfilesFile, dependencies: CttsDependencies): Promise<ProfilesFile> {
  const config = profiles.ctts ?? {};
  const references = config.references ?? {};
  const name = await select("Default reference", Object.entries(references).map(([name, id]) => ({
    value: name,
    label: name,
    hint: id,
  })), { default: config.defaultReference });
  if (name === config.defaultReference) return profiles;

  const nextProfiles: ProfilesFile = { ...profiles, ctts: { ...config, defaultReference: name } };
  printKeyValue("default:", `${name} (${references[name]})`);
  await writeReferenceProfiles(profiles, nextProfiles, dependencies);
  printKeyValue("result:", textGreen("saved"));
  return nextProfiles;
}

async function writeReferenceProfiles(
  current: ProfilesFile,
  next: ProfilesFile,
  dependencies: CttsDependencies,
): Promise<void> {
  const latest = await dependencies.profiles();
  if (JSON.stringify(latest) !== JSON.stringify(current)) {
    throw new Error("profiles.json changed while the reference manager was open; run ctts reference again");
  }
  await dependencies.writeProfiles(next);
}

function printReferences(profiles: ProfilesFile): void {
  const config = profiles.ctts ?? {};
  const references = Object.entries(config.references ?? {});
  printKeyValue("default:", config.defaultReference
    ? `${config.defaultReference} (${config.references?.[config.defaultReference]})`
    : "-");
  if (!references.length) {
    printKeyValue("references:", "none");
    return;
  }
  for (const [name, id] of references) printKeyValue(`${name}:`, id);
}

async function requestAudio(
  fetchImpl: typeof fetch,
  config: CttsResolvedConfig,
  text: string,
  referenceId: string,
  cancelSignal: AbortSignal,
): Promise<Buffer> {
  let response: Response;
  try {
    response = await fetchImpl(config.endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        model: config.model,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(buildRequestBody(text, referenceId)),
      signal: AbortSignal.any([cancelSignal, AbortSignal.timeout(requestTimeoutMs)]),
    });
  } catch (error) {
    if (cancelSignal.aborted) throw new CttsCanceledError();
    if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
      throw new Error("Fish TTS request timed out after 120 seconds");
    }
    throw error;
  }
  if (!response.ok) {
    const body = await response.text();
    throw new Error(fishErrorMessage(body, response.status));
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length === 0) throw new Error("Fish TTS returned an empty audio file");
  return bytes;
}

function printStatus(profiles: ProfilesFile): void {
  const config = resolveCttsConfig(profiles);
  printKeyValue("api:", colorUrl(config.apiUrl));
  printKeyValue("key:", config.apiKey ? textGreen("set") : textRed("missing"));
  printKeyValue("model:", config.model);
  const defaultReference = config.defaultReference
    ? `${config.defaultReference} (${config.references[config.defaultReference]})`
    : "-";
  printKeyValue("default:", defaultReference);
  const refs = Object.entries(config.references);
  printKeyValue("references:", refs.length ? refs.map(([name, id]) => `${name}=${id}`).join(", ") : "none");
  console.log("commands: ctts -t TEXT [-r NAME|ID] [-o FILE] | config | reference | version|-v | --help");
}

function printPreview(config: CttsResolvedConfig, args: CttsArgs, reference: { name: string; id: string }): void {
  printKeyValue("endpoint:", colorUrl(config.endpoint));
  printKeyValue("model:", config.model);
  printKeyValue("reference:", `${reference.name} (${reference.id})`);
  printKeyValue("text:", args.text);
  printKeyValue("output:", colorPath(formatHomePath(args.outputPath)));
  console.log(textDim("no request is sent and no audio is written unless you type yes at the prompt."));
}

function printHelp(): void {
  console.log([
    "Usage:",
    "  ctts                                                        # show Fish TTS configuration",
    "  ctts -t TEXT [-r NAME|ID] [-o FILE]                         # preview and generate one MP3",
    "  ctts config                                                 # configure API, key, model, and default reference",
    "  ctts reference                                             # interactively manage named references",
    "  ctts version | -v                                           # print package version",
    "  ctts help | -h | --help                                     # show this help",
    "",
    "Options:",
    "  -t, --text TEXT       text to synthesize",
    "  -r, --reference VALUE configured reference name or full ID (default: ctts config)",
    "  -o, --out FILE        output MP3 (default: ~/Music/ctts/speech-<timestamp>.mp3)",
    "",
    "Requests:",
    "  preview is shown before exact yes confirmation; Ctrl-C cancels an active request",
    "  reference IDs must be registered with a unique name",
  ].join("\n"));
}

async function confirmCtts(action: string): Promise<boolean> {
  if (!isInteractive()) {
    const verb = action === "Generate audio?" ? "generated" : "removed";
    console.log(textDim(`not ${verb}. Re-run in an interactive terminal and type yes to continue.`));
    return false;
  }
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await prompt.question(`\n${action} Type yes to continue: `)) === "yes";
  } finally {
    prompt.close();
  }
}

async function assertOutputAvailable(path: string): Promise<void> {
  try {
    await access(path);
    throw new Error(`output already exists: ${path}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
}

function fishErrorMessage(body: string, status: number): string {
  let detail = body.trim();
  try {
    const parsed = JSON.parse(body) as unknown;
    if (parsed && typeof parsed === "object") {
      const value = parsed as { error?: unknown; message?: unknown; detail?: unknown };
      const error = value.error;
      detail = typeof error === "string"
        ? error
        : error && typeof error === "object" && "message" in error && typeof error.message === "string"
          ? error.message
          : [value.message, value.detail].find((item) => typeof item === "string") as string ?? detail;
    }
  } catch {
    // Preserve a plain-text provider error.
  }
  return `Fish TTS request failed with HTTP ${status}${detail ? `: ${detail.replace(/\s+/gu, " ").slice(0, 500)}` : ""}`;
}

function defaultOutputName(now: Date): string {
  const iso = now.toISOString().replace(/[-:]/gu, "").replace("T", "-").replace(".", "-").replace("Z", "");
  return `speech-${iso}.mp3`;
}

function requireValue(argv: string[], index: number): string {
  const value = argv[index + 1];
  if (!value || value.startsWith("-")) throw new Error(`${argv[index]} requires a value`);
  return value;
}

function isHelp(value: string): boolean {
  return value === "help" || value === "-h" || value === "--help";
}

export class CttsCanceledError extends Error {
  constructor() {
    super("Fish TTS request canceled by user");
  }
}
