import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  CTTS_DEFAULT_API_URL,
  CTTS_DEFAULT_MODEL,
  buildTtsEndpoint,
  cttsDefaultOutputDir,
  parseArgs,
  referenceNameFromId,
  resolveCttsConfig,
  resolveReference,
  runCtts,
} from "../dist/commands/ctts.js";
import { cttsConfig, parseProfiles, validateProfiles } from "../dist/lib/profiles.js";
import { captureStderr, captureStdout, KEYS, runInteractive } from "./helpers/terminal.js";

const id = "8f30a29c6e";
const audio = Buffer.from("ID3\u0004\u0000\u0000fish-audio");
const profiles = async () => ({
  cstt: { model: 1 },
  profiles: { claude: false },
  ctts: {
    apiUrl: "https://fish.example.test/api",
    apiKey: "fish-secret",
    model: "s2.1-pro",
    references: { studio: id },
    defaultReference: "studio",
  },
});

test("ctts status prints API settings and named references without exposing the key", async () => {
  const output = await captureStdout(() => runCtts([], { profiles }));
  assert.match(output, /^api:\s+https:\/\/fish\.example\.test\/api$/m);
  assert.match(output, /^key:\s+set$/m);
  assert.match(output, /^model:\s+s2\.1-pro$/m);
  assert.match(output, new RegExp(`^default:\\s+studio \\(${id}\\)$`, "m"));
  assert.match(output, new RegExp(`^references:\\s+studio=${id}$`, "m"));
  assert.equal(output.includes("fish-secret"), false);
});

test("ctts stale defaults leave status, reference management, and explicit references available", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ctts-stale-default-"));
  const invalid = await profiles();
  invalid.ctts.defaultReference = "removed";
  assert.equal(resolveCttsConfig(invalid).defaultReference, undefined);
  let status;
  let references;
  let synthesis;
  try {
    const warnings = await captureStderr(async () => {
      status = await captureStdout(() => runCtts([], { profiles: async () => invalid }));
      references = await captureStdout(() => runCtts(["reference"], { profiles: async () => invalid }));
      let confirmed = false;
      synthesis = await captureStdout(() => runCtts(["-t", "hello", "-r", "studio", "-o", join(directory, "preview.mp3")], {
        profiles: async () => invalid,
        confirm: async () => { confirmed = true; return false; },
        fetch: async () => assert.fail("declined synthesis must not send a request"),
      }));
      assert.equal(confirmed, true);
      await assert.rejects(() => runCtts(["-t", "hello"], { profiles: async () => invalid }), /reference is required/);
    });
    assert.match(status, /^default:\s+invalid$/m);
    assert.match(references, /^default:\s+removed \(invalid\)$/m);
    assert.match(references, new RegExp(`studio:\\s+${id}`));
    assert.match(synthesis, new RegExp(`reference:\\s+studio \\(${id}\\)`));
    assert.match(warnings, /ctts\.defaultReference must name a configured reference/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("ctts resolves built-in defaults and composes the Fish endpoint", () => {
  const defaults = resolveCttsConfig({});
  assert.equal(defaults.apiUrl, CTTS_DEFAULT_API_URL);
  assert.equal(defaults.endpoint, "https://api.fish.audio/v1/tts");
  assert.equal(defaults.model, CTTS_DEFAULT_MODEL);
  assert.equal(buildTtsEndpoint("https://fish.example.test/api/v1/"), "https://fish.example.test/api/v1/tts");
  assert.equal(buildTtsEndpoint("https://fish.example.test/api/v1/tts"), "https://fish.example.test/api/v1/tts");
  assert.throws(() => buildTtsEndpoint("https://key@fish.example.test"), /must not contain credentials/);
});

test("ctts parses text, default references, explicit IDs, and MP3 paths", () => {
  const now = new Date("2026-08-19T09:00:00.000Z");
  assert.deepEqual(parseArgs(["-t", "hello"], now, { defaultReference: "studio" }), {
    text: "hello",
    speed: 1,
    volume: 0,
    reference: "studio",
    outputPath: join(cttsDefaultOutputDir(), "speech-20260819-090000-000.mp3"),
  });
  assert.equal(parseArgs(["--text", "hello", "-r", id, "-o", "voice.MP3"], now).reference, id);
  assert.equal(parseArgs(["--text", "hello", "-r", id, "-o", "voice.MP3"], now).outputPath, join(process.cwd(), "voice.MP3"));
  assert.throws(() => parseArgs(["-t", "hello"], now), /reference is required/);
  assert.throws(() => parseArgs(["-t", "hello", "-o", "voice.wav"], now, { defaultReference: "studio" }), /must end with \.mp3/);
  assert.throws(() => parseArgs(["-t", "hello", "--yes"], now), /no longer accepts/);
});

test("ctts validates prosody arguments", () => {
  const args = ["-t", "hello", "-r", id];
  for (const rate of ["0.5", "2"]) {
    assert.equal(parseArgs([...args, "--speed", rate]).speed, Number(rate));
  }
  for (const rate of ["0.49", "2.01"]) {
    assert.throws(() => parseArgs([...args, "--speed", rate]), /--speed must be between/);
  }
  for (const value of [[], ["invalid"], ["Infinity"], ["   "]]) {
    assert.throws(() => parseArgs([...args, "--volume", ...value]), /--volume requires a finite number/);
  }
});

test("ctts resolves reference names and IDs", () => {
  assert.equal(referenceNameFromId(id), "8f306e");
  assert.deepEqual(resolveReference({ references: { studio: id } }, "studio"), { name: "studio", id });
  assert.deepEqual(resolveReference({ references: { studio: id } }, id), { name: "studio", id });
  assert.throws(() => resolveReference({ references: { studio: id } }, "unknown-id"), /reference is not configured/);
});

test("ctts profiles require unique names for reference IDs and a valid default", () => {
  const valid = parseProfiles(JSON.stringify({ ctts: { references: { studio: id }, defaultReference: "studio" } }));
  assert.equal(valid.ctts.references.studio, id);
  const duplicate = parseProfiles(JSON.stringify({ ctts: { references: { one: id, two: id } } }));
  assert.deepEqual(resolveCttsConfig(duplicate).references, { one: id });
  assert.throws(() => cttsConfig(duplicate), /must have one name/);
  const stale = parseProfiles(JSON.stringify({ ctts: { references: { studio: id }, defaultReference: "other" } }));
  assert.equal(resolveCttsConfig(stale).defaultReference, undefined);
  assert.throws(() => validateProfiles(stale), /must name a configured reference/);
  const unknown = parseProfiles(JSON.stringify({ ctts: { apiKey: "key", unknown: "value" } }));
  assert.equal(resolveCttsConfig(unknown).apiKey, "key");
  assert.throws(() => cttsConfig(unknown), /ctts has unknown key/);
});

test("ctts confirmation decline sends no request and writes no MP3", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ctts-decline-"));
  const output = join(directory, "declined.mp3");
  let requests = 0;
  let events = 0;
  try {
    await captureStdout(() => runCtts(["-t", "hello", "-o", output], {
      profiles,
      confirm: async () => false,
      appendEvent: async () => { events += 1; },
      fetch: async () => {
        requests += 1;
        throw new Error("unexpected request");
      },
    }));
    assert.equal(requests, 0);
    assert.equal(events, 0);
    await assert.rejects(() => readFile(output), /ENOENT/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("ctts saves request diagnostics and successful lifecycle records", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ctts-records-"));
  const output = join(directory, "generated.mp3");
  const events = [];
  const raw = new Map();
  const times = [new Date("2026-08-19T09:00:00.000Z"), new Date("2026-08-19T09:00:01.000Z"), new Date("2026-08-19T09:00:03.000Z")];
  try {
    const outputText = await captureStdout(() => runCtts(["-t", "private text", "-o", output], {
      profiles,
      confirm: async () => true,
      now: () => times.shift() ?? new Date("2026-08-19T09:00:03.000Z"),
      requestId: () => "request-1",
      appendEvent: async (event) => { events.push(event); },
      appendRaw: async (requestId, name, content) => { raw.set(`${requestId}/${name}`, content); },
      fetch: async (url, init) => {
        assert.equal(url, "https://fish.example.test/api/v1/tts");
        assert.deepEqual(JSON.parse(init.body), {
          text: "private text",
          reference_id: id,
          format: "mp3",
          mp3_bitrate: 128,
          normalize: true,
          latency: "normal",
          prosody: { speed: 1, volume: 0, normalize_loudness: true },
        });
        return new Response(audio, { status: 200, headers: { "content-type": "audio/mpeg" } });
      },
    }));

    assert.deepEqual(events.map(({ event }) => event), ["started", "succeeded"]);
    assert.equal(events[0].config.reference_name, "studio");
    assert.equal(events[0].config.reference_id, id);
    assert.equal(events[0].text.sha256, createHash("sha256").update("private text").digest("hex"));
    assert.equal(JSON.stringify(events).includes("private text"), false);
    assert.deepEqual(events[1].result, {
      duration_ms: 2000,
      http_status: 200,
      output_path: output,
      output_bytes: audio.length,
      error: null,
    });

    const request = JSON.parse(raw.get("request-1/request.json"));
    assert.equal(request.headers.authorization, "[redacted]");
    assert.equal(request.body.text, "private text");
    assert.equal(request.body.reference_id, id);
    assert.equal(JSON.stringify(request).includes("fish-secret"), false);
    const response = JSON.parse(raw.get("request-1/response.json"));
    assert.deepEqual(response.body, {
      format: "binary",
      bytes: audio.length,
      sha256: createHash("sha256").update(audio).digest("hex"),
    });
    assert.match(outputText, /^log:\s+/m);
    assert.match(outputText, /^raw:\s+/m);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("ctts sends Fish headers and JSON then saves returned MP3 bytes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ctts-success-"));
  const output = join(directory, "generated.mp3");
  const times = [new Date("2026-08-19T09:00:00.000Z"), new Date("2026-08-19T09:00:02.000Z")];
  try {
    const outputText = await captureStdout(() => runCtts(["-t", "hello there", "--speed", "1.25", "--volume", "-3", "-o", output], {
      profiles,
      confirm: async () => true,
      now: () => times.shift() ?? new Date("2026-08-19T09:00:02.000Z"),
      fetch: async (url, init) => {
        assert.equal(url, "https://fish.example.test/api/v1/tts");
        const headers = new Headers(init.headers);
        assert.equal(headers.get("authorization"), "Bearer fish-secret");
        assert.equal(headers.get("model"), "s2.1-pro");
        assert.equal(headers.get("content-type"), "application/json");
        assert.deepEqual(JSON.parse(init.body).prosody, { speed: 1.25, volume: -3, normalize_loudness: true });
        return new Response(audio, { status: 200, headers: { "content-type": "audio/mpeg" } });
      },
    }));
    assert.match(outputText, /^speed:\s+1\.25x$/m);
    assert.match(outputText, /^volume:\s+-3 dB$/m);
    assert.match(outputText, /^result:\s+generated$/m);
    assert.deepEqual(await readFile(output), audio);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("ctts never overwrites an existing MP3", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ctts-existing-"));
  const output = join(directory, "existing.mp3");
  let requests = 0;
  try {
    await writeFile(output, audio);
    await assert.rejects(() => runCtts(["-t", "hello", "-o", output], {
      profiles,
      confirm: async () => true,
      fetch: async () => {
        requests += 1;
        return new Response(audio);
      },
    }), /output already exists/);
    assert.equal(requests, 0);
    assert.deepEqual(await readFile(output), audio);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("ctts reference manager adds a named ID, sets it as default, and exits", async () => {
  let saved = {};
  const { output } = await runInteractive(
    () => runCtts(["reference"], {
      profiles: async () => saved,
      writeProfiles: async (value) => { saved = value; },
    }),
    [
      ["Reference manager", KEYS.enter],
      ["Reference ID", `${id}${KEYS.enter}`],
      ["Reference name", KEYS.enter],
      ["Add reference? Type yes to continue:", `yes${KEYS.enter}`],
      ["Reference manager", `${KEYS.down}${KEYS.down}${KEYS.enter}`],
      ["Default reference", KEYS.enter],
      ["Set default reference? Type yes to continue:", `yes${KEYS.enter}`],
      ["Reference manager", `${KEYS.down}${KEYS.down}${KEYS.down}${KEYS.enter}`],
    ],
  );
  assert.equal(saved.ctts.references["8f306e"], id);
  assert.equal(saved.ctts.defaultReference, "8f306e");
  assert.match(output, /Reference name.*8f306e/);
  assert.match(output, /default:\s+8f306e/);
});

test("ctts reference manager confirms removal and clears a matching default", async () => {
  let saved = await profiles();
  const { output } = await runInteractive(
    () => runCtts(["reference"], {
      profiles: async () => saved,
      writeProfiles: async (value) => { saved = value; },
    }),
    [
      ["Reference manager", `${KEYS.down}${KEYS.enter}`],
      ["Remove which reference?", KEYS.enter],
      ["Remove reference?", `yes${KEYS.enter}`],
      ["Reference manager", `${KEYS.down}${KEYS.enter}`],
    ],
  );
  assert.deepEqual(saved.ctts.references, {});
  assert.equal(saved.ctts.defaultReference, undefined);
  assert.match(output, /removed/);
});

test("ctts reference manager prints current state and writes nothing without a terminal", async () => {
  let writes = 0;
  const output = await captureStdout(() => runCtts(["reference"], {
    profiles,
    writeProfiles: async () => { writes += 1; },
  }));
  assert.match(output, new RegExp(`studio:\\s+${id}`));
  assert.match(output, /requires a terminal; no changes were written/);
  assert.equal(writes, 0);
});

test("ctts config keeps the configured default reference and secret on Enter", async () => {
  const original = await profiles();
  let saved;
  const { output } = await runInteractive(
    () => runCtts(["config"], {
      profiles: async () => original,
      writeProfiles: async (value) => { saved = value; },
    }),
    [
      ["Fish API address", KEYS.enter],
      ["Fish API key", KEYS.enter],
      ["Fish model", KEYS.enter],
      ["Default reference", KEYS.enter],
      ["Apply ctts configuration? Type yes to continue:", `yes${KEYS.enter}`],
    ],
  );
  assert.deepEqual(saved.ctts, original.ctts);
  assert.equal(output.includes("fish-secret"), false);
  assert.match(output, /ctts configuration saved/);
});

test("ctts config can repair a stale default after preview and confirmation", async () => {
  const invalid = await profiles();
  invalid.ctts.defaultReference = "removed";
  let saved;
  const { output } = await runInteractive(
    () => runCtts(["config"], {
      profiles: async () => invalid,
      writeProfiles: async (value) => { saved = value; },
    }),
    [
      ["Fish API address", KEYS.enter],
      ["Fish API key", KEYS.enter],
      ["Fish model", KEYS.enter],
      ["Default reference", `${KEYS.down}${KEYS.enter}`],
      ["Apply ctts configuration? Type yes to continue:", `yes${KEYS.enter}`],
    ],
  );
  assert.equal(saved.ctts.defaultReference, "studio");
  assert.match(output, /ctts configuration saved/);
});

test("ctts reports Fish API errors without writing audio", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ctts-error-"));
  const output = join(directory, "error.mp3");
  const events = [];
  const raw = new Map();
  try {
    await assert.rejects(() => captureStdout(() => runCtts(["-t", "hello", "-o", output], {
      profiles,
      confirm: async () => true,
      requestId: () => "failed-request",
      appendEvent: async (event) => { events.push(event); },
      appendRaw: async (requestId, name, content) => { raw.set(`${requestId}/${name}`, content); },
      fetch: async () => new Response(JSON.stringify({ message: "invalid reference", apiKey: "fish-secret" }), { status: 400 }),
    })), /Fish TTS request failed with HTTP 400: invalid reference/);
    assert.deepEqual(events.map(({ event }) => event), ["started", "failed"]);
    assert.deepEqual(events[1].result.error, {
      code: "http_400",
      message: "Fish TTS request failed with HTTP 400",
    });
    const response = JSON.parse(raw.get("failed-request/response.json"));
    assert.equal(response.body.apiKey, "[redacted]");
    assert.equal(JSON.stringify(events).includes("fish-secret"), false);
    await assert.rejects(() => readFile(output), /ENOENT/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("ctts preserves the original transport error in the failure and private diagnostics", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ctts-transport-"));
  const original = new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) });
  const raw = new Map();
  try {
    await assert.rejects(captureStdout(() => runCtts(["-t", "hello", "-o", join(directory, "voice.mp3")], {
      profiles,
      confirm: async () => true,
      appendEvent: async () => {},
      appendRaw: async (_id, name, content) => { raw.set(name, JSON.parse(content)); },
      fetch: async () => { throw original; },
    })), (error) => error === original);
    assert.match(raw.get("error.json").detail, /ECONNREFUSED/);
    assert.match(raw.get("error.json").detail, /\[cause\]/);
    assert.match(raw.get("error.json").detail, /\bat /);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("ctts config requires a terminal and writes nothing without one", async () => {
  let writes = 0;
  const output = await captureStdout(() => runCtts(["config"], {
    profiles,
    writeProfiles: async () => { writes += 1; },
  }));
  assert.match(output, /requires a terminal/);
  assert.equal(writes, 0);
});
