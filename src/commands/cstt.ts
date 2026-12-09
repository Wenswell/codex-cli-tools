import { createHash, randomUUID } from "node:crypto";
import { access, chmod, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import { basename, dirname, extname, join, resolve } from "node:path";
import { confirmApply } from "../lib/confirm.js";
import { formatDurationMs } from "../lib/format.js";
import { colorPath, colorUrl, configStatusValue, formatError, printConfigWarnings, printKeyValue } from "../lib/output.js";
import { isInteractive, input, select } from "../lib/prompt.js";
import { codexToolsCacheDir, codexToolsConfigDir, formatHomePath } from "../lib/paths.js";
import { csttConfig, inspectConfig, readProfiles, writeProfiles, type CsttConfig, type ConfigIssue, type ProfilesFile } from "../lib/profiles.js";
import { runLogCommand } from "./log.js";
import { appendBoundedJsonLine } from "../lib/runtime-log.js";
import { maskSecret, padVisibleRight, textDim, textGreen, textRed, textYellow } from "../lib/text.js";
import { printToolVersionIfRequested } from "../lib/version.js";

export const CSTT_ENDPOINT = "https://api.groq.com/openai/v1/audio/transcriptions";
export const CSTT_MODEL = "whisper-large-v3-turbo";
export const CSTT_LANGUAGE = "zh";
export const CSTT_MODELS = ["whisper-large-v3", "whisper-large-v3-turbo"] as const;

type CsttResponseFormat = "json" | "text" | "verbose_json";
type CsttTimestampGranularity = "segment" | "word";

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
  model: typeof CSTT_MODELS[number];
  language: string;
  prompt?: string;
  temperature: number;
  responseFormat: CsttResponseFormat;
  timestampGranularities: CsttTimestampGranularity[];
};

type CsttResponse = {
  text: string;
  output: string;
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
    response_format: CsttResponseFormat;
    temperature: number;
    timestamp_granularities: CsttTimestampGranularity[];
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
  writeProfiles: typeof writeProfiles;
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
  if (argv[0] === "log") {
    await runLogCommand({
      tool: "cstt",
      argv: argv.slice(1),
      paths: { historyPath: csttRequestsPath(), rawDirectory: join(codexToolsCacheDir(), "cstt", "raw") },
      now: dependencies.now,
      confirm: () => dependencies.confirm("Clean logs?", false),
      printValue: printCsttValue,
    });
    return;
  }
  if (argv[0] === "config") {
    if (argv.length !== 1) throw new Error("usage: cstt config");
    await runCsttConfig(await dependencies.profiles(), dependencies.writeProfiles, confirmApply);
    return;
  }

  const profiles = await dependencies.profiles();
  const inspection = inspectCsttConfig(profiles);
  printConfigWarnings(inspection.issues, "cstt config");
  const config = inspection.config;
  const args = parseCsttArgs(argv, config);
  if (!config.apiKey) throw new Error("Groq API key is missing or invalid; run cstt config");

  const audio = await readAudioInput(args.inputPath);
  const outputPath = args.stdout ? undefined : args.outputPath ?? defaultOutputPath(audio.path, args.responseFormat);
  if (outputPath) await assertOutputAvailable(outputPath);
  printPreview(audio, args, outputPath);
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
      const baseEvent = buildBaseEvent(requestId, startedAt, attempt, audio, args);
      await dependencies.appendEvent({ ...baseEvent, event: "started" });

      let response: CsttResponse;
      try {
        response = await requestTranscription(
          dependencies.fetch,
          config.apiKey,
          audio,
          args,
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

      const outputText = ensureFinalNewline(args.stdout ? response.text : response.output);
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

export function parseCsttArgs(
  argv: string[],
  defaults: Pick<CsttConfig, "model" | "language" | "prompt"> = {},
): CsttArgs {
  let inputPath: string | undefined;
  let outputPath: string | undefined;
  let stdout = false;
  let model: string = defaults.model ?? CSTT_MODEL;
  let language = (defaults.language ?? CSTT_LANGUAGE).toLowerCase();
  let prompt: string | undefined = defaults.prompt;
  let temperature = 0;
  let responseFormat: CsttResponseFormat = "text";
  let responseFormatExplicit = false;
  const timestampGranularities: CsttTimestampGranularity[] = [];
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
    if (arg === "--model") {
      model = requireValue(argv, index);
      index += 1;
      continue;
    }
    if (arg === "--language") {
      language = requireValue(argv, index).toLowerCase();
      index += 1;
      continue;
    }
    if (arg === "--prompt") {
      prompt = requireValue(argv, index);
      index += 1;
      continue;
    }
    if (arg === "--temperature") {
      const value = requireValue(argv, index);
      temperature = Number(value);
      if (!Number.isFinite(temperature) || temperature < 0 || temperature > 1) {
        throw new Error("--temperature must be between 0 and 1");
      }
      index += 1;
      continue;
    }
    if (arg === "--response-format") {
      const value = requireValue(argv, index);
      if (value !== "json" && value !== "text" && value !== "verbose_json") {
        throw new Error("--response-format must be json, text, or verbose_json");
      }
      responseFormat = value;
      responseFormatExplicit = true;
      index += 1;
      continue;
    }
    if (arg === "--timestamp-granularity") {
      const value = requireValue(argv, index);
      if (value !== "segment" && value !== "word") {
        throw new Error("--timestamp-granularity must be segment or word");
      }
      if (timestampGranularities.includes(value)) {
        throw new Error(`duplicate timestamp granularity: ${value}`);
      }
      timestampGranularities.push(value);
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
  if (!CSTT_MODELS.includes(model as typeof CSTT_MODELS[number])) {
    throw new Error(`--model must be ${CSTT_MODELS.join(" or ")}`);
  }
  if (!/^[a-z]{2}$/iu.test(language)) throw new Error("--language must be an ISO-639-1 code");
  if (prompt !== undefined && !prompt.trim()) throw new Error("--prompt must not be empty");
  if (timestampGranularities.length && responseFormatExplicit && responseFormat !== "verbose_json") {
    throw new Error("--timestamp-granularity requires --response-format verbose_json");
  }
  if (timestampGranularities.length && !responseFormatExplicit) responseFormat = "verbose_json";
  return {
    inputPath,
    outputPath,
    stdout,
    model: model as typeof CSTT_MODELS[number],
    language,
    prompt,
    temperature,
    responseFormat,
    timestampGranularities,
  };
}

export function resolveCsttConfig(profiles: ProfilesFile) {
  return inspectCsttConfig(profiles).config;
}

function inspectCsttConfig(profiles: ProfilesFile): {
  config: { apiKey?: string; model: typeof CSTT_MODELS[number]; language: string; prompt?: string };
  issues: ConfigIssue[];
} {
  const inspection = inspectConfig(profiles, "cstt", (file) => csttConfig(file));
  const config = inspection.config as Partial<CsttConfig>;
  const issues = [...inspection.issues];
  const addIssue = (field: string, message: string): void => {
    issues.push({ field, message: `invalid profiles.json: ${message}` });
  };
  const model = config.model && CSTT_MODELS.includes(config.model as typeof CSTT_MODELS[number])
    ? config.model as typeof CSTT_MODELS[number]
    : CSTT_MODEL;
  if (config.model && model !== config.model) {
    addIssue("cstt.model", `cstt.model must be one of ${CSTT_MODELS.join(" | ")}`);
  }
  const language = config.language && /^[a-z]{2}$/iu.test(config.language) ? config.language : CSTT_LANGUAGE;
  if (config.language && language !== config.language) {
    addIssue("cstt.language", "cstt.language must be an ISO-639-1 code");
  }
  return {
    config: {
      apiKey: config.apiKey?.trim() || undefined,
      model,
      language,
      prompt: config.prompt?.trim() || undefined,
    },
    issues,
  };
}

export async function runCsttConfig(
  profiles?: ProfilesFile,
  writeProfilesImpl: typeof writeProfiles = writeProfiles,
  confirm: () => Promise<boolean> = confirmApply,
): Promise<void> {
  const data = profiles ?? await readProfiles();
  if (!isInteractive()) {
    console.log(textDim("cstt config requires a terminal; no configuration was written."));
    printStatus(data);
    return;
  }
  const inspection = inspectCsttConfig(data);
  const current = inspection.config;
  printConfigWarnings(inspection.issues, "cstt config");
  const apiKey = await input("Groq API key", {
    default: current.apiKey,
    defaultLabel: current.apiKey ? maskSecret(current.apiKey) : undefined,
    mask: true,
    validate: (value) => value ? null : "API key is required",
  });
  const model = await select("Whisper model", CSTT_MODELS.map((value) => ({ value, label: value })), {
    default: current.model ?? CSTT_MODEL,
  });
  const language = await input("Default language", {
    default: current.language ?? CSTT_LANGUAGE,
    validate: (value) => /^[a-z]{2}$/iu.test(value) ? null : "language must be an ISO-639-1 code",
  });
  const promptValue = await input("Default prompt (type - to clear)", {
    default: current.prompt,
  });
  const next: ProfilesFile = {
    ...data,
    cstt: {
      apiKey,
      model,
      language: language.toLowerCase(),
      prompt: promptValue === "-" ? undefined : promptValue || undefined,
    },
  };
  csttConfig(next);
  printKeyValue("key:", apiKey ? "set" : "missing", 10);
  printKeyValue("model:", model, 10);
  printKeyValue("language:", language.toLowerCase(), 10);
  printKeyValue("prompt:", promptValue === "-" || !promptValue ? "none" : "set", 10);
  printKeyValue("confirm:", "no changes are written unless you type yes", 10);
  if (!(await confirm())) return;
  await writeProfilesImpl(next, data);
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

function defaultOutputPath(inputPath: string, responseFormat: CsttResponseFormat): string {
  const extension = responseFormat === "text" ? ".txt" : ".json";
  return join(dirname(inputPath), `${basename(inputPath, extname(inputPath))}${extension}`);
}

function buildBaseEvent(
  requestId: string,
  recordedAt: Date,
  attempt: number,
  audio: AudioInput,
  args: CsttArgs,
): Omit<CsttRequestEvent, "event" | "result"> {
  return {
    version: 1,
    recorded_at: recordedAt.toISOString(),
    source: "cstt",
    request_id: requestId,
    attempt,
    config: {
      endpoint: CSTT_ENDPOINT,
      model: args.model,
      language: args.language,
      response_format: args.responseFormat,
      temperature: args.temperature,
      timestamp_granularities: args.timestampGranularities,
    },
    input: { sha256: audio.sha256, bytes: audio.bytes.length, media_type: audio.mediaType },
  };
}

async function requestTranscription(
  fetchImpl: typeof fetch,
  apiKey: string,
  audio: AudioInput,
  args: CsttArgs,
  requestId: string,
  appendRaw: CsttDependencies["appendRaw"],
  cancelSignal: AbortSignal,
): Promise<CsttResponse> {
  const form = new FormData();
  form.append("file", new Blob([audio.bytes], { type: audio.mediaType }), audio.filename);
  form.append("model", args.model);
  form.append("language", args.language);
  form.append("response_format", args.responseFormat);
  form.append("temperature", String(args.temperature));
  if (args.prompt !== undefined) form.append("prompt", args.prompt);
  for (const granularity of args.timestampGranularities) {
    form.append("timestamp_granularities[]", granularity);
  }

  await appendRaw(requestId, "request.json", JSON.stringify({
    version: 1,
    recorded_at: new Date().toISOString(),
    method: "POST",
    url: CSTT_ENDPOINT,
    headers: { authorization: "[redacted]" },
    body: {
      file: { name: audio.filename, media_type: audio.mediaType, bytes: audio.bytes.length, sha256: audio.sha256 },
      model: args.model,
      language: args.language,
      response_format: args.responseFormat,
      temperature: args.temperature,
      ...(args.prompt !== undefined ? { prompt: args.prompt } : {}),
      ...(args.timestampGranularities.length
        ? { timestamp_granularities: args.timestampGranularities }
        : {}),
    },
  }, null, 2));

  const recordTransportError = async (error: unknown): Promise<void> => {
    await appendRaw(requestId, "error.json", JSON.stringify({
      recorded_at: new Date().toISOString(),
      error: normalizeCsttError(error),
      detail: formatError(error),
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
        ? new CsttRequestError("timeout", "Groq transcription timed out after 60 seconds", null, true, { cause: error })
        : new CsttRequestError("network_error", error instanceof Error ? error.message : String(error), null, true, { cause: error });
    await recordTransportError(failure);
    throw failure;
  }

  let body: string;
  try {
    body = await response.text();
  } catch (error) {
    const failure = new CsttRequestError(
      "network_error",
      error instanceof Error ? error.message : String(error),
      response.status,
      true,
      { cause: error },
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
    if (args.responseFormat === "text") {
      if (!body.trim()) throw new CsttRequestError("empty_transcript", "Groq returned empty text", response.status, true);
      return { text: body, output: body, httpStatus: response.status };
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
    const result = payload as { text: string };
    const text = result.text;
    if (!text.trim()) throw new CsttRequestError("empty_transcript", "Groq returned empty text", response.status, true);
    return {
      text,
      output: `${JSON.stringify(payload, null, 2)}\n`,
      httpStatus: response.status,
    };
  } catch (error) {
    await recordTransportError(error);
    throw error;
  }
}

function printStatus(profiles: ProfilesFile): void {
  const inspection = inspectCsttConfig(profiles);
  const config = inspection.config;
  printConfigWarnings(inspection.issues, "cstt config");
  printCsttValue("api:", colorUrl(CSTT_ENDPOINT));
  printCsttValue("key:", inspection.issues.some((issue) => issue.field === "cstt.apiKey")
    ? textYellow("invalid")
    : config.apiKey ? textGreen("set") : textRed("missing"));
  printCsttValue("model:", configStatusValue(inspection.issues, "cstt.model", config.model));
  printCsttValue("language:", configStatusValue(inspection.issues, "cstt.language", config.language));
  printCsttValue("prompt:", config.prompt ?? "none");
  printCsttValue("log:", colorPath(formatHomePath(csttRequestsPath())));
  console.log("commands: cstt FILE [-o TEXT_FILE] [-t] | config | log | version|-v | --help");
}

function printPreview(audio: AudioInput, args: CsttArgs, outputPath: string | undefined): void {
  const stdoutMode = args.stdout;
  printCsttValue("endpoint:", colorUrl(CSTT_ENDPOINT), stdoutMode);
  printCsttValue("model:", args.model, stdoutMode);
  printCsttValue("language:", args.language, stdoutMode);
  printCsttValue("response:", args.responseFormat, stdoutMode);
  printCsttValue("temperature:", String(args.temperature), stdoutMode);
  if (args.timestampGranularities.length) {
    printCsttValue("timestamps:", args.timestampGranularities.join(", "), stdoutMode);
  }
  if (args.prompt !== undefined) printCsttValue("prompt:", args.prompt, stdoutMode);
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
    "  cstt FILE [-o FILE] [-t] [OPTIONS]         # transcribe an audio file",
    "  cstt config                               # configure API key and defaults",
    "  cstt log [clean]                          # show or clean request logs",
    "  cstt version | -v                         # print package version",
    "  cstt help | -h | --help                  # show this help",
    "",
    "Options:",
    "  -o, --out FILE   output path (default: sibling .txt or .json file)",
    "  -t, --text       write transcript text to stdout",
    "      --model ID   whisper-large-v3 or whisper-large-v3-turbo",
    "      --language   ISO-639-1 language code",
    "      --prompt     spelling or style hint (maximum 224 tokens)",
    "      --temperature NUMBER  value from 0 to 1 (default: 0)",
    "      --response-format FORMAT  json, text, or verbose_json (default: text)",
    "      --timestamp-granularity TYPE  segment or word; repeatable",
    "  Model, language, and prompt use cstt config defaults unless overridden.",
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
    const message = action === "Transcribe audio?"
      ? "not transcribed. Re-run in an interactive terminal and type yes to continue."
      : "no files changed. Re-run in an interactive terminal and type yes to continue.";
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
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "CsttRequestError";
  }
}

export class CsttCanceledError extends Error {
  constructor() {
    super("Groq transcription canceled by user");
  }
}
