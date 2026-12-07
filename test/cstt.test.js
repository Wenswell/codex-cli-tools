import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runCstt } from "../dist/commands/cstt.js";
import { parseProfiles } from "../dist/lib/profiles.js";
import { captureStdout } from "./helpers/terminal.js";

const apiKey = "groq-secret";
const profiles = async () => ({ cstt: { apiKey } });

test("cstt accepts one API key in profiles", () => {
  assert.equal(parseProfiles(JSON.stringify({ cstt: { apiKey } })).cstt.apiKey, apiKey);
  assert.throws(() => parseProfiles(JSON.stringify({ cstt: { apiUrl: "https://example.test" } })), /unknown key/);
  assert.throws(() => parseProfiles(JSON.stringify({ cstt: { apiKey: " " } })), /non-empty string/);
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
      profiles,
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
        assert.equal(init.body.get("model"), "whisper-large-v3-turbo");
        assert.equal(init.body.get("language"), "zh");
        const file = init.body.get("file");
        assert.equal(file.name, "recording.wav");
        assert.equal(file.type, "audio/wav");
        assert.equal(Buffer.from(await file.arrayBuffer()).toString(), "RIFF-audio");
        return Response.json({ text: transcript });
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
      fetch: async () => Response.json({ text: "meeting notes" }),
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
      fetch: async () => Response.json({ text: "selected output" }),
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
          : Response.json({ text: "done" });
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
