import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, truncate, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runCstt } from "../dist/commands/cstt.js";
import { runCtts } from "../dist/commands/ctts.js";
import { applyLogCleanup, previewLogCleanup, readLogUsage } from "../dist/lib/log-maintenance.js";
import { captureStdout, KEYS, runInteractive } from "./helpers/terminal.js";

const fixedNow = new Date("2026-12-09T00:00:00.000Z");
const oldDate = new Date("2026-10-01T00:00:00.000Z");
const recentDate = new Date("2026-12-01T00:00:00.000Z");

async function withCache(run) {
  const cacheHome = await mkdtemp(join(tmpdir(), "log-maintenance-"));
  const previousCacheHome = process.env.XDG_CACHE_HOME;
  process.env.XDG_CACHE_HOME = cacheHome;
  try {
    return await run(join(cacheHome, "codex-tools"));
  } finally {
    if (previousCacheHome === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = previousCacheHome;
    await rm(cacheHome, { recursive: true, force: true });
  }
}

async function createRequest(root, id, recordedAt) {
  const rawRequest = join(root, "raw", id);
  await mkdir(rawRequest, { recursive: true });
  await writeFile(join(rawRequest, "request.json"), JSON.stringify({ id }));
  await writeFile(join(rawRequest, "response.json"), JSON.stringify({ ok: true }));
  await utimes(join(rawRequest, "request.json"), recordedAt, recordedAt);
  await utimes(join(rawRequest, "response.json"), recordedAt, recordedAt);
  await utimes(rawRequest, recordedAt, recordedAt);
  return ["started", "succeeded"].map((event) => JSON.stringify({
    request_id: id,
    recorded_at: recordedAt.toISOString(),
    event,
  }));
}

test("ctts and cstt log report JSONL and raw diagnostic storage without loading profiles", async () => {
  await withCache(async (root) => {
    for (const tool of ["ctts", "cstt"]) {
      const directory = join(root, tool);
      const events = await createRequest(directory, "request-1", recentDate);
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, "requests.jsonl"), `${events.join("\n")}\n`);
    }

    const cttsOutput = await captureStdout(() => runCtts(["log"]));
    const csttOutput = await captureStdout(() => runCstt(["log"]));
    for (const output of [cttsOutput, csttOutput]) {
      assert.match(output, /^history:.*\d+ events$/m);
      assert.match(output, /^raw:.*\d+ requests\s+\d+ files$/m);
      assert.match(output, /^total:\s+\S+$/m);
    }
  });
});

test("ctts log clean previews then removes old request events and diagnostics after exact yes", async () => {
  await withCache(async (root) => {
    const directory = join(root, "ctts");
    const oldEvents = await createRequest(directory, "old-request", oldDate);
    const recentEvents = await createRequest(directory, "recent-request", recentDate);
    const historyPath = join(directory, "requests.jsonl");
    await writeFile(historyPath, `${[...oldEvents, ...recentEvents].join("\n")}\n`);
    const outputFile = join(root, "voice.mp3");
    await writeFile(outputFile, "generated audio");

    const { output } = await runInteractive(() => runCtts(["log", "clean"], { now: () => fixedNow }), [
      ["Clean ctts logs", () => process.stdin.write(`${KEYS.down}${KEYS.enter}`)],
      ["Clean logs? Type yes to continue:", "yes\n"],
    ]);

    assert.match(output, /policy:.*30 days/);
    assert.match(output, /requests:\s+1/);
    assert.match(output, /events:\s+2/);
    assert.match(output, /files:\s+2/);
    assert.match(output, /removed:.*1 request/);
    const remaining = (await readFile(historyPath, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(remaining.map((record) => record.request_id), ["recent-request", "recent-request"]);
    await assert.rejects(() => stat(join(directory, "raw", "old-request")), { code: "ENOENT" });
    await stat(join(directory, "raw", "recent-request"));
    assert.equal(await readFile(outputFile, "utf8"), "generated audio");
  });
});

test("cstt log clean requires exact yes and leaves data unchanged when declined", async () => {
  await withCache(async (root) => {
    const directory = join(root, "cstt");
    const events = await createRequest(directory, "request-1", recentDate);
    const historyPath = join(directory, "requests.jsonl");
    await mkdir(directory, { recursive: true });
    await writeFile(historyPath, `${events.join("\n")}\n`);
    const original = await readFile(historyPath, "utf8");

    await runInteractive(() => runCstt(["log", "clean"]), [
      ["Clean cstt logs", () => process.stdin.write(`${KEYS.down}${KEYS.down}${KEYS.down}${KEYS.enter}`)],
      ["Clean logs? Type yes to continue:", "YES\n"],
    ]);

    assert.equal(await readFile(historyPath, "utf8"), original);
    await stat(join(directory, "raw", "request-1"));
  });
});

test("cstt log clean clears every request after preview and exact yes", async () => {
  await withCache(async (root) => {
    const directory = join(root, "cstt");
    const events = await createRequest(directory, "request-1", recentDate);
    const historyPath = join(directory, "requests.jsonl");
    await mkdir(directory, { recursive: true });
    await writeFile(historyPath, `${events.join("\n")}\n`);

    const { output } = await runInteractive(() => runCstt(["log", "clean"]), [
      ["Clean cstt logs", () => process.stdin.write(`${KEYS.down}${KEYS.down}${KEYS.down}${KEYS.enter}`)],
      ["Clean logs? Type yes to continue:", "yes\n"],
    ]);

    assert.match(output, /policy:.*clear all logs/);
    assert.match(output, /remaining:\s+0B/);
    assert.equal(await readFile(historyPath, "utf8"), "");
    await assert.rejects(() => stat(join(directory, "raw", "request-1")), { code: "ENOENT" });
  });
});

test("non-interactive log clean reports storage and leaves it unchanged", async () => {
  await withCache(async (root) => {
    const directory = join(root, "ctts");
    const events = await createRequest(directory, "old-request", oldDate);
    const historyPath = join(directory, "requests.jsonl");
    await mkdir(directory, { recursive: true });
    await writeFile(historyPath, `${events.join("\n")}\n`);
    const original = await readFile(historyPath, "utf8");

    const output = await captureStdout(() => runCtts(["log", "clean"], { now: () => fixedNow }));

    assert.match(output, /no files changed/);
    assert.equal(await readFile(historyPath, "utf8"), original);
    await stat(join(directory, "raw", "old-request"));
  });
});

test("age policies use the newest event and diagnostic modification", async () => {
  await withCache(async (root) => {
    const directory = join(root, "cstt");
    const older = await createRequest(directory, "eight-days", new Date("2026-12-01T00:00:00.000Z"));
    const newer = await createRequest(directory, "six-days", new Date("2026-12-03T00:00:00.000Z"));
    const historyPath = join(directory, "requests.jsonl");
    await mkdir(directory, { recursive: true });
    await writeFile(historyPath, `${[...older, ...newer].join("\n")}\n`);
    const paths = { historyPath, rawDirectory: join(directory, "raw") };

    const preview = await previewLogCleanup(paths, "7d", fixedNow);

    assert.equal(preview.requests, 1);
    assert.deepEqual(preview.rawNames, ["eight-days"]);
    assert.equal(preview.records, 2);
  });
});

test("size cleanup removes oldest whole requests until total storage is within 50 MiB", async () => {
  await withCache(async (root) => {
    const directory = join(root, "cstt");
    const raw = join(directory, "raw");
    await mkdir(raw, { recursive: true });
    const sizes = [["old", 40], ["middle", 15], ["newest", 5]];
    const events = [];
    for (const [id, size] of sizes) {
      const request = join(raw, id);
      await mkdir(request);
      const payload = join(request, "payload");
      await writeFile(payload, "");
      await truncate(payload, size * 1024 * 1024);
      const time = id === "old" ? oldDate : id === "middle" ? recentDate : fixedNow;
      await utimes(payload, time, time);
      await utimes(request, time, time);
      events.push(JSON.stringify({ request_id: id, recorded_at: time.toISOString(), event: "succeeded" }));
    }
    const historyPath = join(directory, "requests.jsonl");
    await writeFile(historyPath, `${events.join("\n")}\n`);
    const paths = { historyPath, rawDirectory: raw };

    const preview = await previewLogCleanup(paths, "50mb", fixedNow);
    assert.deepEqual(preview.rawNames, ["old"]);
    assert.equal(preview.requests, 1);
    assert.equal(preview.records, 1);
    assert.equal(preview.files, 1);
    await applyLogCleanup(paths, preview);

    const usage = await readLogUsage(paths);
    assert.ok(usage.totalBytes <= 50 * 1024 * 1024);
    await assert.rejects(() => stat(join(raw, "old")), { code: "ENOENT" });
    await stat(join(raw, "middle"));
    await stat(join(raw, "newest"));
  });
});

test("log cleanup refuses to apply a stale preview", async () => {
  await withCache(async (root) => {
    const directory = join(root, "ctts");
    await mkdir(directory, { recursive: true });
    const historyPath = join(directory, "requests.jsonl");
    await writeFile(historyPath, `${JSON.stringify({ request_id: "old", recorded_at: oldDate.toISOString() })}\n`);
    const paths = { historyPath, rawDirectory: join(directory, "raw") };
    const preview = await previewLogCleanup(paths, "all", fixedNow);
    await writeFile(historyPath, `${JSON.stringify({ request_id: "new", recorded_at: recentDate.toISOString() })}\n`);

    await assert.rejects(() => applyLogCleanup(paths, preview), /logs changed after the cleanup preview/);
    assert.match(await readFile(historyPath, "utf8"), /"request_id":"new"/);
  });
});
