import { createHash, randomUUID } from "node:crypto";
import { access, chmod, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import { basename, dirname, extname, join, resolve } from "node:path";
import { formatDurationMs } from "../lib/format.js";
import { colorPath, colorUrl } from "../lib/output.js";
import { isInteractive, input } from "../lib/prompt.js";
import { codexToolsCacheDir, codexToolsConfigDir, formatHomePath } from "../lib/paths.js";
import { readProfiles, writeProfiles, type CsttConfig, type ProfilesFile } from "../lib/profiles.js";
import { appendBoundedJsonLine } from "../lib/runtime-log.js";
import { maskSecret, padVisibleRight, textDim, textGreen, textRed } from "../lib/text.js";
import { printToolVersionIfRequested } from "../lib/version.js";

export const CSTT_ENDPOINT = "https://api.groq.com/openai/v1/audio/transcriptions";
export const CSTT_MODEL = "whisper-large-v3-turbo";
export const CSTT_LANGUAGE = "zh";

const requestTimeoutMs = 60_000;
const maxAudioBytes = 25_000_000;
const maxAttempts = 2;
const retryDelayMs = 1_000;
const requestLogMaxBytes = 16 * 1024 * 1024;
const requestLogTrimBytes = 12 * 1024 * 1024;

const audioTypes: Record<string, string> = {
  ".flac": "audio/flac",
  ".m4a": "audio/mp4",
  ".mp3": "audio/mpeg",
  ".mp4": "audio/mp4",
  ".mpeg": "audio/mpeg",
  ".mpga": "audio/mpeg",
  ".ogg": "audio/ogg",
  ".wav": "audio/wav",
  ".webm": "audio/webm",
};

type AudioInput = {
  path: string;
  filename: string;
  mediaType: string;
  bytes: Buffer;
  sha256: string;
};

type CsttArgs = {
  inputPath: string;
  outputPath?: string;
  stdout: boolean;
};

type CsttResponse = {
  text: string;
  httpStatus: number;
};

type CsttRequestEvent = {
  version: 1;
  recorded_at: string;
  source: "cstt";
  request_id: string;
  event: "started" | "succeeded" | "failed";
  attempt: number;
  config: {
    endpoint: string;
    model: string;
    language: string;
  };
  input: {
    sha256: string;
    bytes: number;
    media_type: string;
  };
  result?: {
    duration_ms: number;
    http_status: number | null;
    output_path: string | null;
    output_bytes: number | null;
    transcript: { sha256: string; characters: number } | null;
    error: { code: string; message: string } | null;
  };
};

type CsttDependencies = {
  fetch: typeof fetch;
  confirm: (action: string, stdoutMode: boolean) => Promise<boolean>;
  now: () => Date;
  requestId: () => string;
  delay: (milliseconds: number, signal: AbortSignal) => Promise<void>;
  profiles: () => Promise<ProfilesFile>;
  writeProfiles: (profiles: ProfilesFile) => Promise<void>;
  appendEvent: (event: CsttRequestEvent) => Promise<void>;
  appendRaw: (requestId: string, name: string, content: string) => Promise<void>;
};

const defaultDependencies: CsttDependencies = {
  fetch,
  confirm: confirmCstt,
  now: () => new Date(),
  requestId: randomUUID,
  delay: waitBeforeRetry,
  profiles: readProfiles,
  writeProfiles,
  appendEvent: (event) => appendBoundedJsonLine(csttRequestsPath(), event, {
    maxBytes: requestLogMaxBytes,
    trimToBytes: requestLogTrimBytes,
    mode: 0o600,
  }),
  appendRaw: writeCsttRaw,
};

export async function runCstt(argv: string[], overrides: Partial<CsttDependencies> = {}): Promise<void> {
  if (printToolVersionIfRequested("cstt", argv)) return;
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
    if (argv.length !== 1) throw new Error("usage: cstt config");
    await runCsttConfig(await dependencies.profiles(), dependencies.writeProfiles);
    return;
  }

  const args = parseCsttArgs(argv);
  const profiles = await dependencies.profiles();
  const config = resolveCsttConfig(profiles);
  if (!config.apiKey) throw new Error("Groq API key is missing; run cstt config");

  const audio = await readAudioInput(args.inputPath);
  const outputPath = args.stdout ? undefined : args.outputPath ?? defaultOutputPath(audio.path);
  if (outputPath) await assertOutputAvailable(outputPath);
  printPreview(audio, outputPath, args.stdout);
  if (!(await dependencies.confirm("Transcribe audio?", args.stdout))) return;

  if (outputPath) await mkdir(dirname(outputPath), { recursive: true, mode: 0o700 });
  const abortController = new AbortController();
  const cancelRequest = (): void => abortController.abort();
  process.once("SIGINT", cancelRequest);
  try {
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (abortController.signal.aborted) throw new CsttCanceledError();
      const requestId = dependencies.requestId();
      const startedAt = dependencies.now();
      const baseEvent = buildBaseEvent(requestId, startedAt, attempt, audio);
      await dependencies.appendEvent({ ...baseEvent, event: "started" });

      let response: CsttResponse;
      try {
        response = await requestTranscription(
          dependencies.fetch,
          config.apiKey,
          audio,
          requestId,
          dependencies.appendRaw,
          abortController.signal,
        );
      } catch (error) {
        const completedAt = dependencies.now();
        const failure = abortController.signal.aborted ? new CsttCanceledError() : error;
        await dependencies.appendEvent({
          ...baseEvent,
          recorded_at: completedAt.toISOString(),
          event: "failed",
          result: {
            duration_ms: Math.max(0, completedAt.getTime() - startedAt.getTime()),
            http_status: failure instanceof CsttRequestError ? failure.httpStatus : null,
            output_path: null,
            output_bytes: null,
            transcript: null,
            error: normalizeCsttError(failure),
          },
        });
        if (failure instanceof CsttRequestError && failure.retryable && attempt < maxAttempts) {
          printCsttValue("retry:", `after ${formatDurationMs(retryDelayMs)}`, args.stdout);
          await dependencies.delay(retryDelayMs, abortController.signal);
          continue;
        }
        printCsttValue("raw:", colorPath(formatHomePath(csttRawDir(requestId))), args.stdout);
        throw failure;
      }

      const outputText = ensureFinalNewline(response.text);
      const outputBytes = Buffer.byteLength(outputText, "utf8");
      try {
        if (outputPath) {
          await writeFile(outputPath, outputText, { flag: "wx", mode: 0o600 });
        } else {
          await writeStdout(outputText);
        }
      } catch (error) {
        const completedAt = dependencies.now();
        await dependencies.appendEvent({
          ...baseEvent,
          recorded_at: completedAt.toISOString(),
          event: "failed",
          result: {
            duration_ms: Math.max(0, completedAt.getTime() - startedAt.getTime()),
            http_status: response.httpStatus,
            output_path: null,
            output_bytes: null,
            transcript: transcriptSummary(response.text),
            error: normalizeCsttError(error),
          },
        });
        printCsttValue("raw:", colorPath(formatHomePath(csttRawDir(requestId))), args.stdout);
        throw error;
      }

      const completedAt = dependencies.now();
      await dependencies.appendEvent({
        ...baseEvent,
        recorded_at: completedAt.toISOString(),
        event: "succeeded",
        result: {
          duration_ms: Math.max(0, completedAt.getTime() - startedAt.getTime()),
          http_status: response.httpStatus,
          output_path: outputPath ?? null,
          output_bytes: outputBytes,
          transcript: transcriptSummary(response.text),
          error: null,
        },
      });
      printCsttValue("result:", textGreen("transcribed"), args.stdout);
      if (outputPath) printCsttValue("output:", colorPath(formatHomePath(outputPath)), args.stdout);
      printCsttValue("duration:", formatDurationMs(Math.max(0, completedAt.getTime() - startedAt.getTime())), args.stdout);
      printCsttValue("log:", colorPath(formatHomePath(csttRequestsPath())), args.stdout);
      printCsttValue("raw:", colorPath(formatHomePath(csttRawDir(requestId))), args.stdout);
      return;
    }
  } finally {
    process.off("SIGINT", cancelRequest);
  }
}

export function parseCsttArgs(argv: string[]): CsttArgs {
  let inputPath: string | undefined;
  let outputPath: string | undefined;
  let stdout = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "-t" || arg === "--text") {
      stdout = true;
      continue;
    }
    if (arg === "-o" || arg === "--out") {
      outputPath = resolve(requireValue(argv, index));
      index += 1;
      continue;
    }
    if (isHelp(arg)) throw new Error("help must be used without transcription arguments");
    if (arg.startsWith("-")) throw new Error(`unknown argument: ${arg}`);
    if (inputPath) throw new Error("cstt accepts one audio file");
    inputPath = resolve(arg);
  }
  if (!inputPath) throw new Error("usage: cstt FILE [-o TEXT_FILE] [-t]");
  if (stdout && outputPath) throw new Error("-t/--text cannot be combined with -o/--out");
  return { inputPath, outputPath, stdout };
}

export function resolveCsttConfig(profiles: ProfilesFile): CsttConfig {
  return { apiKey: profiles.cstt?.apiKey?.trim() || undefined };
}

export async function runCsttConfig(
  profiles?: ProfilesFile,
  writeProfilesImpl: (value: ProfilesFile) => Promise<void> = writeProfiles,
): Promise<void> {
  const data = profiles ?? await readProfiles();
  if (!isInteractive()) {
    console.log(textDim("cstt config requires a terminal; no configuration was written."));
    printStatus(data);
    return;
  }
  const current = data.cstt ?? {};
  const apiKey = await input("Groq API key", {
    default: current.apiKey,
    defaultLabel: current.apiKey ? maskSecret(current.apiKey) : undefined,
    mask: true,
    validate: (value) => value ? null : "API key is required",
  });
  const next: ProfilesFile = { ...data, cstt: { apiKey } };
  await writeProfilesImpl(next);
  console.log(`\ncstt configuration saved: ${colorPath(join(codexToolsConfigDir(), "profiles.json"))}`);
  printStatus(next);
}

async function readAudioInput(path: string): Promise<AudioInput> {
  const mediaType = audioTypes[extname(path).toLowerCase()];
  if (!mediaType) {
    throw new Error(`unsupported audio file: ${path}; expected ${Object.keys(audioTypes).join(" | ")}`);
  }
  const metadata = await stat(path);
  if (!metadata.isFile()) throw new Error(`audio input is not a file: ${path}`);
  if (metadata.size > maxAudioBytes) throw new Error("audio file exceeds the 25 MB upload limit");
  const bytes = await readFile(path);
  if (bytes.length === 0) throw new Error("audio file is empty");
  if (bytes.length > maxAudioBytes) throw new Error("audio file exceeds the 25 MB upload limit");
  return {
    path,
    filename: basename(path),
    mediaType,
    bytes,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

function defaultOutputPath(inputPath: string): string {
  return join(dirname(inputPath), `${basename(inputPath, extname(inputPath))}.txt`);
}

function buildBaseEvent(
  requestId: string,
  recordedAt: Date,
  attempt: number,
  audio: AudioInput,
): Omit<CsttRequestEvent, "event" | "result"> {
  return {
    version: 1,
    recorded_at: recordedAt.toISOString(),
    source: "cstt",
    request_id: requestId,
    attempt,
    config: { endpoint: CSTT_ENDPOINT, model: CSTT_MODEL, language: CSTT_LANGUAGE },
    input: { sha256: audio.sha256, bytes: audio.bytes.length, media_type: audio.mediaType },
  };
}

async function requestTranscription(
  fetchImpl: typeof fetch,
  apiKey: string,
  audio: AudioInput,
  requestId: string,
  appendRaw: CsttDependencies["appendRaw"],
  cancelSignal: AbortSignal,
): Promise<CsttResponse> {
  const form = new FormData();
  form.append("file", new Blob([audio.bytes], { type: audio.mediaType }), audio.filename);
  form.append("model", CSTT_MODEL);
  form.append("language", CSTT_LANGUAGE);

  await appendRaw(requestId, "request.json", JSON.stringify({
    version: 1,
    recorded_at: new Date().toISOString(),
    method: "POST",
    url: CSTT_ENDPOINT,
    headers: { authorization: "[redacted]" },
    body: {
      file: { name: audio.filename, media_type: audio.mediaType, bytes: audio.bytes.length, sha256: audio.sha256 },
      model: CSTT_MODEL,
      language: CSTT_LANGUAGE,
    },
  }, null, 2));

  const recordTransportError = async (error: unknown): Promise<void> => {
    await appendRaw(requestId, "error.json", JSON.stringify({
      recorded_at: new Date().toISOString(),
      error: normalizeCsttError(error),
    }, null, 2));
  };

  let response: Response;
  try {
    response = await fetchImpl(CSTT_ENDPOINT, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}` },
      body: form,
      signal: AbortSignal.any([cancelSignal, AbortSignal.timeout(requestTimeoutMs)]),
    });
  } catch (error) {
    const failure = cancelSignal.aborted
      ? new CsttCanceledError()
      : error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")
        ? new CsttRequestError("timeout", "Groq transcription timed out after 60 seconds", null, true)
        : new CsttRequestError("network_error", normalizeMessage(error instanceof Error ? error.message : String(error)), null, true);
    await recordTransportError(failure);
    throw failure;
  }

  let body: string;
  try {
    body = await response.text();
  } catch (error) {
    const failure = new CsttRequestError(
      "network_error",
      normalizeMessage(error instanceof Error ? error.message : String(error)),
      response.status,
      true,
    );
    await recordTransportError(failure);
    throw failure;
  }
  await appendRaw(requestId, "response.json", JSON.stringify({
    version: 1,
    recorded_at: new Date().toISOString(),
    status: response.status,
    headers: sanitizeHeaders(response.headers),
    body: sanitizeResponseBody(body),
  }, null, 2));

  try {
    if (!response.ok) {
      throw new CsttRequestError(`http_${response.status}`, groqErrorMessage(body, response.status), response.status, true);
    }
    let payload: unknown;
    try {
      payload = JSON.parse(body) as unknown;
    } catch {
      throw new CsttRequestError("invalid_response", "Groq returned invalid JSON", response.status, false);
    }
    if (!payload || typeof payload !== "object" || Array.isArray(payload) || typeof (payload as { text?: unknown }).text !== "string") {
      throw new CsttRequestError("invalid_response", "Groq response is missing the text field", response.status, false);
    }
    const text = (payload as { text: string }).text;
    if (!text.trim()) throw new CsttRequestError("empty_transcript", "Groq returned empty text", response.status, true);
    return { text, httpStatus: response.status };
  } catch (error) {
    await recordTransportError(error);
    throw error;
  }
}

function printStatus(profiles: ProfilesFile): void {
  const config = resolveCsttConfig(profiles);
  printCsttValue("api:", colorUrl(CSTT_ENDPOINT));
  printCsttValue("key:", config.apiKey ? textGreen("set") : textRed("missing"));
  printCsttValue("model:", CSTT_MODEL);
  printCsttValue("language:", CSTT_LANGUAGE);
  printCsttValue("log:", colorPath(formatHomePath(csttRequestsPath())));
  console.log("commands: cstt FILE [-o TEXT_FILE] [-t] | config | version|-v | --help");
}

function printPreview(audio: AudioInput, outputPath: string | undefined, stdoutMode: boolean): void {
  printCsttValue("endpoint:", colorUrl(CSTT_ENDPOINT), stdoutMode);
  printCsttValue("model:", CSTT_MODEL, stdoutMode);
  printCsttValue("language:", CSTT_LANGUAGE, stdoutMode);
  printCsttValue("input:", colorPath(formatHomePath(audio.path)), stdoutMode);
  printCsttValue("audio:", `${audio.bytes.length} bytes ${audio.mediaType}`, stdoutMode);
  printCsttValue("output:", outputPath ? colorPath(formatHomePath(outputPath)) : "stdout", stdoutMode);
  printCsttValue("log:", colorPath(formatHomePath(csttRequestsPath())), stdoutMode);
  const note = "no request is sent and no transcript is written unless you type yes at the prompt.";
  (stdoutMode ? console.error : console.log)(textDim(note));
}

function printCsttValue(label: string, value: string, stderr = false): void {
  const line = `${padVisibleRight(label, 8)} ${value}`;
  (stderr ? console.error : console.log)(line);
}

function printHelp(): void {
  console.log([
    "Usage:",
    "  cstt FILE [-o TEXT_FILE] [-t]             # transcribe an audio file",
    "  cstt config                               # configure the Groq API key",
    "  cstt version | -v                         # print package version",
    "  cstt help | -h | --help                  # show this help",
    "",
    "Options:",
    "  -o, --out FILE   transcript path (default: sibling .txt file)",
    "  -t, --text       write transcript to stdout",
    "",
    "Audio:",
    "  supported formats: flac, mp3, mp4, mpeg, mpga, m4a, ogg, wav, webm",
    "  preview and exact yes confirmation precede every request",
  ].join("\n"));
}

async function confirmCstt(action: string, stdoutMode: boolean): Promise<boolean> {
  const output = stdoutMode ? process.stderr : process.stdout;
  const interactive = Boolean(process.stdin.isTTY && (stdoutMode ? process.stderr.isTTY : process.stdout.isTTY));
  if (!interactive) {
    const message = "not transcribed. Re-run in an interactive terminal and type yes to continue.";
    (stdoutMode ? console.error : console.log)(textDim(message));
    return false;
  }
  const prompt = createInterface({ input: process.stdin, output, terminal: true });
  try {
    return (await prompt.question(`\n${action} Type yes to continue: `)) === "yes";
  } finally {
    prompt.close();
  }
}

function csttRequestsPath(): string {
  return join(codexToolsCacheDir(), "cstt", "requests.jsonl");
}

function csttRawDir(requestId: string): string {
  return join(codexToolsCacheDir(), "cstt", "raw", requestId);
}

async function writeCsttRaw(requestId: string, name: string, content: string): Promise<void> {
  const directory = csttRawDir(requestId);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, name);
  await writeFile(path, content, { encoding: "utf8", mode: 0o600 });
  await chmod(path, 0o600);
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

function sanitizeHeaders(headers: Headers): Record<string, string> {
  return Object.fromEntries([...headers.entries()].map(([key, value]) => [
    key,
    isSensitiveField(key) ? "[redacted]" : value,
  ]));
}

function sanitizeResponseBody(body: string): unknown {
  try {
    return sanitizeResponseValue(JSON.parse(body) as unknown);
  } catch {
    return { format: "text", text: body };
  }
}

function sanitizeResponseValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sanitizeResponseValue);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [
    key,
    isSensitiveField(key) ? "[redacted]" : sanitizeResponseValue(child),
  ]));
}

function isSensitiveField(key: string): boolean {
  return /(?:authorization|cookie|token|secret|password|api[-_]?key)/iu.test(key);
}

function groqErrorMessage(body: string, status: number): string {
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
    // Preserve plain-text provider errors for the terminal.
  }
  return `Groq transcription failed with HTTP ${status}${detail ? `: ${detail.replace(/\s+/gu, " ").slice(0, 500)}` : ""}`;
}

function normalizeCsttError(error: unknown): { code: string; message: string } {
  if (error instanceof CsttCanceledError) {
    return { code: "canceled", message: "Groq transcription canceled by user" };
  }
  if (error instanceof CsttRequestError) {
    return {
      code: error.code,
      message: error.code.startsWith("http_")
        ? `Groq transcription failed with HTTP ${error.httpStatus}`
        : normalizeMessage(error.message),
    };
  }
  if (error instanceof Error) return { code: error.name || "Error", message: normalizeMessage(error.message) };
  return { code: "unknown_error", message: normalizeMessage(String(error)) };
}

function transcriptSummary(text: string): { sha256: string; characters: number } {
  return { sha256: createHash("sha256").update(text).digest("hex"), characters: text.length };
}

function ensureFinalNewline(text: string): string {
  return text.endsWith("\n") ? text : `${text}\n`;
}

function normalizeMessage(message: string): string {
  return message.replace(/\s+/gu, " ").trim().slice(0, 500) || "unknown error";
}

function waitBeforeRetry(milliseconds: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new CsttCanceledError());
  return new Promise((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolvePromise();
    }, milliseconds);
    const onAbort = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      rejectPromise(new CsttCanceledError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function writeStdout(value: string): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    process.stdout.write(value, (error) => error ? rejectPromise(error) : resolvePromise());
  });
}

function requireValue(argv: string[], index: number): string {
  const value = argv[index + 1];
  if (!value || value.startsWith("-")) throw new Error(`${argv[index]} requires a value`);
  return value;
}

function isHelp(value: string): boolean {
  return value === "help" || value === "-h" || value === "--help";
}

class CsttRequestError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly httpStatus: number | null,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = "CsttRequestError";
  }
}

export class CsttCanceledError extends Error {
  constructor() {
    super("Groq transcription canceled by user");
  }
}
