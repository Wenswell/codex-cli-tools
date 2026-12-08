import { createHash, randomUUID } from "node:crypto";
import { access, chmod, mkdir, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import { dirname, extname, join, resolve } from "node:path";
import { rejectRemovedYesFlags } from "../lib/confirm.js";
import { formatDurationMs } from "../lib/format.js";
import { colorPath, colorUrl, formatError, printKeyValue } from "../lib/output.js";
import { isInteractive, input, select } from "../lib/prompt.js";
import { codexToolsCacheDir, codexToolsConfigDir, formatHomePath, homeDir } from "../lib/paths.js";
import { cttsConfig, readProfiles, writeProfiles, type CttsConfig, type ProfilesFile } from "../lib/profiles.js";
import { appendBoundedJsonLine } from "../lib/runtime-log.js";
import { maskSecret, textDim, textGreen, textRed } from "../lib/text.js";
import { printToolVersionIfRequested } from "../lib/version.js";

export const CTTS_DEFAULT_API_URL = "https://api.fish.audio";
export const CTTS_DEFAULT_MODEL = "s2.1-pro-free";

const requestTimeoutMs = 120_000;
const requestLogMaxBytes = 16 * 1024 * 1024;
const requestLogTrimBytes = 12 * 1024 * 1024;

type CttsRequestEvent = {
  version: 1;
  recorded_at: string;
  source: "ctts";
  request_id: string;
  event: "started" | "succeeded" | "failed";
  config: {
    api_url: string;
    endpoint: string;
    model: string;
    reference_name: string;
    reference_id: string;
  };
  text: { sha256: string; characters: number };
  result?: {
    duration_ms: number;
    http_status: number | null;
    output_path: string | null;
    output_bytes: number | null;
    error: { code: string; message: string } | null;
  };
};

type CttsResponse = { bytes: Buffer; httpStatus: number };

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
  speed: number;
  volume: number;
  reference?: string;
  outputPath: string;
};

type CttsDependencies = {
  fetch: typeof fetch;
  confirm: (action: string) => Promise<boolean>;
  now: () => Date;
  requestId: () => string;
  profiles: () => Promise<ProfilesFile>;
  writeProfiles: typeof writeProfiles;
  appendEvent: (event: CttsRequestEvent) => Promise<void>;
  appendRaw: (requestId: string, name: string, content: string) => Promise<void>;
};

const defaultDependencies: CttsDependencies = {
  fetch,
  confirm: confirmCtts,
  now: () => new Date(),
  requestId: randomUUID,
  profiles: readProfiles,
  writeProfiles,
  appendEvent: (event) => appendBoundedJsonLine(cttsRequestsPath(), event, {
    maxBytes: requestLogMaxBytes,
    trimToBytes: requestLogTrimBytes,
    mode: 0o600,
  }),
  appendRaw: writeCttsRaw,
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
  const requestId = dependencies.requestId();
  const startedAt = dependencies.now();
  const baseEvent = buildBaseEvent(requestId, startedAt, config, args, selected);
  await dependencies.appendEvent({ ...baseEvent, event: "started" });
  const abortController = new AbortController();
  const cancelRequest = (): void => abortController.abort();
  process.once("SIGINT", cancelRequest);
  let response: CttsResponse;
  try {
    response = await requestAudio(
      dependencies.fetch,
      config,
      args,
      selected.id,
      requestId,
      dependencies.appendRaw,
      abortController.signal,
    );
    await writeFile(args.outputPath, response.bytes, { flag: "wx", mode: 0o600 });
  } catch (error) {
    const completedAt = dependencies.now();
    const failure = abortController.signal.aborted ? new CttsCanceledError() : error;
    await dependencies.appendEvent({
      ...baseEvent,
      recorded_at: completedAt.toISOString(),
      event: "failed",
      result: {
        duration_ms: Math.max(0, completedAt.getTime() - startedAt.getTime()),
        http_status: failure instanceof CttsHttpError ? failure.status : null,
        output_path: null,
        output_bytes: null,
        error: normalizeCttsError(failure),
      },
    });
    printKeyValue("raw:", colorPath(formatHomePath(cttsRawDir(requestId))));
    throw failure;
  } finally {
    process.off("SIGINT", cancelRequest);
  }

  const completedAt = dependencies.now();
  const durationMs = Math.max(0, completedAt.getTime() - startedAt.getTime());
  await dependencies.appendEvent({
    ...baseEvent,
    recorded_at: completedAt.toISOString(),
    event: "succeeded",
    result: {
      duration_ms: durationMs,
      http_status: response.httpStatus,
      output_path: args.outputPath,
      output_bytes: response.bytes.length,
      error: null,
    },
  });
  printKeyValue("result:", textGreen("generated"));
  printKeyValue("output:", colorPath(formatHomePath(args.outputPath)));
  printKeyValue("audio:", `${response.bytes.length} bytes`);
  printKeyValue("duration:", formatDurationMs(durationMs));
  printKeyValue("log:", colorPath(formatHomePath(cttsRequestsPath())));
  printKeyValue("raw:", colorPath(formatHomePath(cttsRawDir(requestId))));
}

export function resolveCttsConfig(profiles: ProfilesFile): CttsResolvedConfig {
  const config = cttsConfig(profiles);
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
  let speed = 1;
  let volume = 0;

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
    if (arg === "--speed" || arg === "--volume") {
      const raw = argv[++index]?.trim();
      const value = Number(raw);
      if (!raw || !Number.isFinite(value)) throw new Error(`${arg} requires a finite number`);
      if (arg === "--speed") {
        if (value < 0.5 || value > 2) throw new Error("--speed must be between 0.5 and 2");
        speed = value;
      } else {
        volume = value;
      }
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
  return { text: normalizedText, speed, volume, reference, outputPath: resolvedOutput };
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

function buildRequestBody({ text, speed, volume }: CttsArgs, referenceId: string): Record<string, unknown> {
  return {
    text,
    reference_id: referenceId,
    format: "mp3",
    mp3_bitrate: 128,
    normalize: true,
    latency: "normal",
    prosody: {
      speed,
      volume,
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

function cttsRequestsPath(): string {
  return join(codexToolsCacheDir(), "ctts", "requests.jsonl");
}

function cttsRawDir(requestId: string): string {
  return join(codexToolsCacheDir(), "ctts", "raw", requestId);
}

async function writeCttsRaw(requestId: string, name: string, content: string): Promise<void> {
  const directory = cttsRawDir(requestId);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, name);
  await writeFile(path, content, { encoding: "utf8", mode: 0o600 });
  await chmod(path, 0o600);
}

function buildBaseEvent(
  requestId: string,
  recordedAt: Date,
  config: CttsResolvedConfig,
  args: CttsArgs,
  reference: { name: string; id: string },
): Omit<CttsRequestEvent, "event" | "result"> {
  return {
    version: 1,
    recorded_at: recordedAt.toISOString(),
    source: "ctts",
    request_id: requestId,
    config: {
      api_url: config.apiUrl,
      endpoint: config.endpoint,
      model: config.model,
      reference_name: reference.name,
      reference_id: reference.id,
    },
    text: {
      sha256: createHash("sha256").update(args.text).digest("hex"),
      characters: args.text.length,
    },
  };
}

export async function runCttsConfig(
  profiles?: ProfilesFile,
  writeProfilesImpl: typeof writeProfiles = writeProfiles,
): Promise<void> {
  const data = profiles ?? await readProfiles();
  if (!isInteractive()) {
    console.log(textDim("ctts config requires a terminal; no configuration was written."));
    printStatus(data);
    return;
  }
  const current = cttsConfig(data);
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
  cttsConfig(nextProfiles);
  await writeProfilesImpl(nextProfiles, data);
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
    const references = Object.entries(cttsConfig(profiles).references ?? {});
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
  const config = cttsConfig(profiles);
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
  const config = cttsConfig(profiles);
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
  const config = cttsConfig(profiles);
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
  cttsConfig(next);
  await dependencies.writeProfiles(next, current);
}

function printReferences(profiles: ProfilesFile): void {
  const config = cttsConfig(profiles);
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
  args: CttsArgs,
  referenceId: string,
  requestId: string,
  appendRaw: CttsDependencies["appendRaw"],
  cancelSignal: AbortSignal,
): Promise<CttsResponse> {
  const requestBody = buildRequestBody(args, referenceId);
  await appendRaw(requestId, "request.json", JSON.stringify({
    version: 1,
    recorded_at: new Date().toISOString(),
    method: "POST",
    url: config.endpoint,
    headers: {
      authorization: "[redacted]",
      model: config.model,
      "content-type": "application/json",
    },
    body: requestBody,
  }, null, 2));
  const recordTransportError = async (error: unknown): Promise<void> => {
    await appendRaw(requestId, "error.json", JSON.stringify({
      recorded_at: new Date().toISOString(),
      error: normalizeCttsError(error),
      detail: formatError(error),
    }, null, 2));
  };

  let response: Response;
  try {
    response = await fetchImpl(config.endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        model: config.model,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(requestBody),
      signal: AbortSignal.any([cancelSignal, AbortSignal.timeout(requestTimeoutMs)]),
    });
  } catch (error) {
    const failure = cancelSignal.aborted
      ? new CttsCanceledError()
      : error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")
        ? new Error("Fish TTS request timed out after 120 seconds", { cause: error })
        : error;
    await recordTransportError(failure);
    throw failure;
  }

  if (!response.ok) {
    let body: string;
    try {
      body = await response.text();
    } catch (error) {
      await recordTransportError(error);
      throw error;
    }
    await appendRaw(requestId, "response.json", JSON.stringify({
      version: 1,
      recorded_at: new Date().toISOString(),
      status: response.status,
      headers: sanitizeCttsHeaders(response.headers),
      body: sanitizeCttsResponseBody(body),
    }, null, 2));
    throw new CttsHttpError(response.status, fishErrorMessage(body, response.status));
  }

  let bytes: Buffer;
  try {
    bytes = Buffer.from(await response.arrayBuffer());
  } catch (error) {
    await recordTransportError(error);
    throw error;
  }
  await appendRaw(requestId, "response.json", JSON.stringify({
    version: 1,
    recorded_at: new Date().toISOString(),
    status: response.status,
    headers: sanitizeCttsHeaders(response.headers),
    body: {
      format: "binary",
      bytes: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    },
  }, null, 2));
  if (bytes.length === 0) throw new Error("Fish TTS returned an empty audio file");
  return { bytes, httpStatus: response.status };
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
  printKeyValue("log:", colorPath(formatHomePath(cttsRequestsPath())));
  console.log("commands: ctts -t TEXT [-r NAME|ID] [-o FILE] [--speed RATE] [--volume DB] | config | reference | version|-v | --help");
}

function printPreview(config: CttsResolvedConfig, args: CttsArgs, reference: { name: string; id: string }): void {
  printKeyValue("endpoint:", colorUrl(config.endpoint));
  printKeyValue("model:", config.model);
  printKeyValue("reference:", `${reference.name} (${reference.id})`);
  printKeyValue("speed:", `${args.speed}x`);
  printKeyValue("volume:", `${args.volume} dB`);
  printKeyValue("text:", args.text);
  printKeyValue("output:", colorPath(formatHomePath(args.outputPath)));
  printKeyValue("log:", colorPath(formatHomePath(cttsRequestsPath())));
  console.log(textDim("no request is sent and no audio is written unless you type yes at the prompt."));
}

function printHelp(): void {
  console.log([
    "Usage:",
    "  ctts                                                        # show Fish TTS configuration",
    "  ctts -t TEXT [-r NAME|ID] [-o FILE] [--speed RATE] [--volume DB] # preview and generate one MP3",
    "  ctts config                                                 # configure API, key, model, and default reference",
    "  ctts reference                                             # interactively manage named references",
    "  ctts version | -v                                           # print package version",
    "  ctts help | -h | --help                                     # show this help",
    "",
    "Options:",
    "  -t, --text TEXT       text to synthesize",
    "  -r, --reference VALUE configured reference name or full ID (default: ctts config)",
    "  --speed RATE          speaking rate multiplier (0.5–2, default: 1)",
    "  --volume DB           volume adjustment in decibels (default: 0)",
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

function normalizeCttsError(error: unknown): { code: string; message: string } {
  if (error instanceof CttsCanceledError) {
    return { code: "canceled", message: "Fish TTS request canceled by user" };
  }
  if (error instanceof CttsHttpError) {
    return { code: `http_${error.status}`, message: `Fish TTS request failed with HTTP ${error.status}` };
  }
  if (error instanceof Error) {
    return { code: error.name || "Error", message: normalizeMessage(error.message) };
  }
  return { code: "unknown_error", message: normalizeMessage(String(error)) };
}

function normalizeMessage(message: string): string {
  return message.replace(/\s+/gu, " ").trim().slice(0, 500) || "unknown error";
}

function sanitizeCttsHeaders(headers: Headers): Record<string, string> {
  return Object.fromEntries([...headers.entries()].map(([key, value]) => [
    key,
    isSensitiveField(key) ? "[redacted]" : value,
  ]));
}

function sanitizeCttsResponseBody(body: string): unknown {
  try {
    return sanitizeCttsResponseValue(JSON.parse(body) as unknown);
  } catch {
    return { format: "text", text: body };
  }
}

function sanitizeCttsResponseValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sanitizeCttsResponseValue);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [
    key,
    isSensitiveField(key) ? "[redacted]" : sanitizeCttsResponseValue(child),
  ]));
}

function isSensitiveField(key: string): boolean {
  return /(?:authorization|cookie|token|secret|password|api[-_]?key)/iu.test(key);
}

function defaultOutputName(now: Date): string {
  const iso = now.toISOString().replace(/[-:]/gu, "").replace("T", "-").replace(".", "-").replace("Z", "");
  return `speech-${iso}.mp3`;
}

class CttsHttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "CttsHttpError";
  }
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
