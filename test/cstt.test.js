import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CSTT_MODEL, parseCsttArgs, resolveCsttConfig, runCstt } from "../dist/commands/cstt.js";
import { parseProfiles } from "../dist/lib/profiles.js";
import { captureStderr, captureStdout, KEYS, runInteractive } from "./helpers/terminal.js";

const apiKey = "groq-secret";
const profiles = async () => ({ cstt: { apiKey }, cimg: { model: 1 }, profiles: { codex: false } });
const configuredProfiles = async () => ({
  cimg: { unknown: "preserved" },
  ctts: false,
  cstt: {
    apiKey,
    model: "whisper-large-v3",
    language: "en",
    prompt: "Default spelling hint",
  },
});

test("cstt retains the original transport cause through retry and private diagnostics", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cstt-transport-"));
  const input = join(directory, "voice.wav");
  const original = new TypeError("fetch failed", { cause: Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" }) });
  const raw = [];
  let requests = 0;
  try {
    await writeFile(input, "audio");
    await assert.rejects(captureStdout(() => runCstt([input], {
      profiles,
      confirm: async () => true,
      delay: async () => {},
      appendEvent: async () => {},
      appendRaw: async (_id, name, content) => { if (name === "error.json") raw.push(JSON.parse(content)); },
      fetch: async () => { requests += 1; throw original; },
    })), (error) => error.cause === original);
    assert.equal(requests, 2);
    assert.equal(raw.length, 2);
    for (const entry of raw) assert.match(entry.detail, /ENOTFOUND/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("cstt retains valid settings and uses built-in defaults for invalid fields", () => {
  assert.deepEqual(parseProfiles(JSON.stringify({
    cstt: { apiKey, model: "whisper-large-v3", language: "en", prompt: "Use names" },
  })).cstt, { apiKey, model: "whisper-large-v3", language: "en", prompt: "Use names" });
  assert.deepEqual(resolveCsttConfig(parseProfiles(JSON.stringify({ cstt: { apiUrl: "https://example.test" } }))), {
    apiKey: undefined,
    model: CSTT_MODEL,
    language: "zh",
    prompt: undefined,
  });
  assert.deepEqual(resolveCsttConfig({ cstt: { apiKey: " ", model: 1, language: "en", prompt: "Use names", unknown: true } }), {
    apiKey: undefined,
    model: CSTT_MODEL,
    language: "en",
    prompt: "Use names",
  });
});

test("cstt status keeps usable output when its section has invalid fields", async () => {
  const invalid = {
    cstt: { apiKey: " ", model: 1, language: "english", prompt: " ", unknown: "value" },
  };
  let output;
  const warnings = await captureStderr(async () => {
    output = await captureStdout(() => runCstt([], { profiles: async () => invalid }));
  });
  assert.match(output, /^key:\s+invalid$/m);
  assert.match(output, /^model:\s+invalid$/m);
  assert.match(output, /^language:\s+invalid$/m);
  assert.match(output, /commands: cstt/);
  assert.match(warnings, /cstt\.model/);
  assert.match(warnings, /cstt\.language/);
  assert.match(warnings, /cstt\.unknown/);
});

test("cstt parses transcription options and enables verbose JSON for timestamps", () => {
  const options = parseCsttArgs([
    "recording.wav",
    "--model", "whisper-large-v3",
    "--language", "en",
    "--prompt", "Use proper names",
    "--temperature", "0.4",
    "--timestamp-granularity", "word",
    "--timestamp-granularity", "segment",
  ]);
  assert.equal(options.model, "whisper-large-v3");
  assert.equal(options.language, "en");
  assert.equal(options.prompt, "Use proper names");
  assert.equal(options.temperature, 0.4);
  assert.equal(options.responseFormat, "verbose_json");
  assert.deepEqual(options.timestampGranularities, ["word", "segment"]);
  assert.throws(() => parseCsttArgs(["recording.wav", "--response-format", "json", "--timestamp-granularity", "word"]), /requires --response-format verbose_json/);
  assert.throws(() => parseCsttArgs(["recording.wav", "--temperature", "1.1"]), /between 0 and 1/);
  assert.throws(() => parseCsttArgs(["recording.wav", "--response-format", "xml"]), /json, text, or verbose_json/);
  assert.throws(() => parseCsttArgs(["recording.wav", "--timestamp-granularity", "sentence"]), /segment or word/);
});

test("cstt -t writes only transcript text to stdout and records the multipart request", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cstt-stdout-"));
  const input = join(directory, "recording.wav");
  const events = [];
  const raw = new Map();
  const transcript = "第一行\n第二行";
  await writeFile(input, Buffer.from("RIFF-audio"));
  try {
    const stdout = await captureStdout(() => runCstt([input, "-t"], {
      profiles: configuredProfiles,
      confirm: async (action, stdoutMode) => {
        assert.equal(action, "Transcribe audio?");
        assert.equal(stdoutMode, true);
        return true;
      },
      requestId: () => "request-1",
      appendEvent: async (event) => { events.push(event); },
      appendRaw: async (requestId, name, content) => { raw.set(`${requestId}/${name}`, content); },
      fetch: async (url, init) => {
        assert.equal(url, "https://api.groq.com/openai/v1/audio/transcriptions");
        assert.equal(init.method, "POST");
        assert.equal(new Headers(init.headers).get("authorization"), `Bearer ${apiKey}`);
        assert.equal(new Headers(init.headers).has("content-type"), false);
        assert.ok(init.body instanceof FormData);
        assert.equal(init.body.get("model"), "whisper-large-v3");
        assert.equal(init.body.get("language"), "en");
        assert.equal(init.body.get("prompt"), "Default spelling hint");
        assert.equal(init.body.get("response_format"), "text");
        assert.equal(init.body.get("temperature"), "0");
        const file = init.body.get("file");
        assert.equal(file.name, "recording.wav");
        assert.equal(file.type, "audio/wav");
        assert.equal(Buffer.from(await file.arrayBuffer()).toString(), "RIFF-audio");
        return new Response(transcript, { headers: { "content-type": "text/plain" } });
      },
    }));

    assert.equal(stdout, `${transcript}\n`);
    assert.deepEqual(events.map(({ event }) => event), ["started", "succeeded"]);
    assert.equal(events[1].result.output_path, null);
    assert.equal(events[1].result.transcript.sha256, createHash("sha256").update(transcript).digest("hex"));
    assert.equal(JSON.stringify(events).includes(transcript), false);
    const request = JSON.parse(raw.get("request-1/request.json"));
    assert.equal(request.headers.authorization, "[redacted]");
    assert.equal(request.body.file.name, "recording.wav");
    assert.equal(JSON.stringify(request).includes(apiKey), false);
    assert.equal(JSON.parse(raw.get("request-1/response.json")).body.text, transcript);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("cstt saves the transcript beside the audio by default", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cstt-output-"));
  const input = join(directory, "meeting.m4a");
  const output = join(directory, "meeting.txt");
  await writeFile(input, Buffer.from("audio"));
  try {
    await captureStdout(() => runCstt([input], {
      profiles,
      confirm: async () => true,
      appendEvent: async () => {},
      appendRaw: async () => {},
      fetch: async () => new Response("meeting notes", { headers: { "content-type": "text/plain" } }),
    }));
    assert.equal(await readFile(output, "utf8"), "meeting notes\n");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("cstt -o writes the transcript to the selected path", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cstt-custom-output-"));
  const input = join(directory, "meeting.webm");
  const output = join(directory, "notes.txt");
  await writeFile(input, Buffer.from("audio"));
  try {
    await captureStdout(() => runCstt([input, "-o", output], {
      profiles,
      confirm: async () => true,
      appendEvent: async () => {},
      appendRaw: async () => {},
      fetch: async () => new Response("selected output", { headers: { "content-type": "text/plain" } }),
    }));
    assert.equal(await readFile(output, "utf8"), "selected output\n");
    await assert.rejects(() => readFile(join(directory, "meeting.txt")), /ENOENT/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("cstt retries an HTTP failure once and keeps per-attempt diagnostics", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cstt-retry-"));
  const input = join(directory, "retry.mp3");
  const events = [];
  const raw = new Map();
  const requestIds = ["attempt-1", "attempt-2"];
  const delays = [];
  let calls = 0;
  await writeFile(input, Buffer.from("audio"));
  try {
    await captureStdout(() => runCstt([input, "-t"], {
      profiles,
      confirm: async () => true,
      requestId: () => requestIds.shift(),
      delay: async (milliseconds) => { delays.push(milliseconds); },
      appendEvent: async (event) => { events.push(event); },
      appendRaw: async (requestId, name, content) => { raw.set(`${requestId}/${name}`, content); },
      fetch: async () => {
        calls += 1;
        return calls === 1
          ? Response.json({ error: { message: "busy" } }, { status: 503 })
          : new Response("done", { headers: { "content-type": "text/plain" } });
      },
    }));
    assert.equal(calls, 2);
    assert.deepEqual(delays, [1000]);
    assert.deepEqual(events.map(({ event }) => event), ["started", "failed", "started", "succeeded"]);
    assert.equal(events[1].result.http_status, 503);
    assert.equal(JSON.parse(raw.get("attempt-1/error.json")).error.code, "http_503");
    assert.equal(JSON.parse(raw.get("attempt-2/response.json")).body.text, "done");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("cstt CLI options override saved defaults and save verbose JSON", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cstt-verbose-"));
  const input = join(directory, "words.m4a");
  const output = join(directory, "words.json");
  const events = [];
  const raw = new Map();
  const response = {
    text: "hello world",
    segments: [{ start: 0, end: 1.2, text: "hello world" }],
    words: [{ start: 0, end: 0.4, word: "hello" }, { start: 0.5, end: 1.2, word: "world" }],
  };
  await writeFile(input, Buffer.from("audio"));
  try {
    await captureStdout(() => runCstt([
      input,
      "--model", "whisper-large-v3",
      "--language", "en",
      "--prompt", "Use proper names",
      "--temperature", "0.4",
      "--timestamp-granularity", "word",
      "--timestamp-granularity", "segment",
    ], {
      profiles: async () => ({
        cstt: { apiKey, model: "whisper-large-v3-turbo", language: "zh", prompt: "Default hint" },
      }),
      confirm: async () => true,
      requestId: () => "verbose-request",
      appendEvent: async (event) => { events.push(event); },
      appendRaw: async (requestId, name, content) => { raw.set(`${requestId}/${name}`, content); },
      fetch: async (_url, init) => {
        const form = init.body;
        assert.equal(form.get("model"), "whisper-large-v3");
        assert.equal(form.get("language"), "en");
        assert.equal(form.get("prompt"), "Use proper names");
        assert.equal(form.get("temperature"), "0.4");
        assert.equal(form.get("response_format"), "verbose_json");
        assert.deepEqual(form.getAll("timestamp_granularities[]"), ["word", "segment"]);
        return Response.json(response);
      },
    }));
    assert.deepEqual(JSON.parse(await readFile(output, "utf8")), response);
    assert.deepEqual(events[0].config, {
      endpoint: "https://api.groq.com/openai/v1/audio/transcriptions",
      model: "whisper-large-v3",
      language: "en",
      response_format: "verbose_json",
      temperature: 0.4,
      timestamp_granularities: ["word", "segment"],
    });
    const request = JSON.parse(raw.get("verbose-request/request.json"));
    assert.equal(request.body.prompt, "Use proper names");
    assert.equal(request.body.timestamp_granularities.join(","), "word,segment");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("cstt json format saves the response object and -t still emits transcript text", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cstt-json-"));
  const input = join(directory, "speech.wav");
  const output = join(directory, "speech.json");
  const payload = { text: "json transcript", x_groq: { id: "req-1" } };
  await writeFile(input, Buffer.from("audio"));
  try {
    await captureStdout(() => runCstt([input, "--response-format", "json"], {
      profiles,
      confirm: async () => true,
      appendEvent: async () => {},
      appendRaw: async () => {},
      fetch: async (_url, init) => {
        assert.equal(init.body.get("response_format"), "json");
        return Response.json(payload);
      },
    }));
    assert.deepEqual(JSON.parse(await readFile(output, "utf8")), payload);

    const stdout = await captureStdout(() => runCstt([input, "-t", "--timestamp-granularity", "word"], {
      profiles,
      confirm: async () => true,
      appendEvent: async () => {},
      appendRaw: async () => {},
      fetch: async (_url, init) => {
        assert.equal(init.body.get("response_format"), "verbose_json");
        return Response.json({ text: "plain transcript", words: [{ word: "plain" }] });
      },
    }));
    assert.equal(stdout, "plain transcript\n");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("cstt config saves defaults, keeps them on Enter, and clears the prompt with -", async () => {
  let saved = await profiles();
  const dependencies = {
    profiles: async () => saved,
    writeProfiles: async (value) => { saved = value; },
  };
  const { output } = await runInteractive(
    () => runCstt(["config"], dependencies),
    [
      ["Groq API key", KEYS.enter],
      ["Whisper model", `${KEYS.up}${KEYS.enter}`],
      ["Default language", `EN${KEYS.enter}`],
      ["Default prompt", `Default spelling hint${KEYS.enter}`],
      ["Apply changes? Type yes to continue:", `yes${KEYS.enter}`],
    ],
  );
  assert.deepEqual(saved.cstt, {
    apiKey,
    model: "whisper-large-v3",
    language: "en",
    prompt: "Default spelling hint",
  });
  assert.match(output, /cstt configuration saved/);
  assert.deepEqual(saved.cimg, { model: 1 });
  assert.deepEqual(saved.profiles, { codex: false });
  assert.match(output, /model:\s+whisper-large-v3/);
  assert.match(output, /language:\s+en/);
  assert.match(output, /prompt:\s+Default spelling hint/);
  assert.equal(output.includes(apiKey), false);

  await runInteractive(() => runCstt(["config"], dependencies), [
    ["Groq API key", KEYS.enter],
    ["Whisper model", KEYS.enter],
    ["Default language", KEYS.enter],
    ["Default prompt", KEYS.enter],
    ["Apply changes? Type yes to continue:", `yes${KEYS.enter}`],
  ]);
  assert.deepEqual(saved.cstt, (await configuredProfiles()).cstt);

  await runInteractive(() => runCstt(["config"], dependencies), [
    ["Groq API key", KEYS.enter],
    ["Whisper model", KEYS.enter],
    ["Default language", KEYS.enter],
    ["Default prompt", `-${KEYS.enter}`],
    ["Apply changes? Type yes to continue:", `yes${KEYS.enter}`],
  ]);
  assert.equal(saved.cstt.prompt, undefined);
});
