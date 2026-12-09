import { createHash } from "node:crypto";
import { lstat, readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { writeTextFileAtomic } from "./fs.js";

const LOG_SIZE_LIMIT_BYTES = 50 * 1024 * 1024;

export type LogCleanupStrategy = "7d" | "30d" | "50mb" | "all";

export type LogStoragePaths = {
  historyPath: string;
  rawDirectory: string;
};

export type LogUsage = {
  historyBytes: number;
  historyRecords: number;
  rawBytes: number;
  rawFiles: number;
  rawRequests: number;
  totalBytes: number;
};

type HistoryRecord = {
  requestId: string;
  recordedAt: number;
  content: string;
  bytes: number;
};

type RawEntry = {
  name: string;
  bytes: number;
  files: number;
  modifiedAt: number;
  signature: string;
};

type CleanupItem = {
  key: string;
  rawName: string | null;
  historyRecords: HistoryRecord[];
  rawBytes: number;
  rawFiles: number;
  lastModifiedAt: number;
  get bytes(): number;
};

type LogSnapshot = {
  usage: LogUsage;
  historyRecords: HistoryRecord[];
  rawEntries: RawEntry[];
  fingerprint: string;
};

export type LogCleanupPreview = {
  fingerprint: string;
  nextHistoryContent: string;
  rawNames: string[];
  requests: number;
  records: number;
  files: number;
  bytes: number;
  remainingBytes: number;
};

export async function readLogUsage(paths: LogStoragePaths): Promise<LogUsage> {
  return (await scanLogStorage(paths, false)).usage;
}

export async function previewLogCleanup(
  paths: LogStoragePaths,
  strategy: LogCleanupStrategy,
  now: Date,
): Promise<LogCleanupPreview> {
  const snapshot = await scanLogStorage(paths, true);
  const items = createCleanupItems(snapshot);
  let selected: CleanupItem[];

  if (strategy === "all") {
    selected = items;
  } else if (strategy === "7d" || strategy === "30d") {
    const days = strategy === "7d" ? 7 : 30;
    const cutoff = now.getTime() - days * 24 * 60 * 60 * 1000;
    selected = items.filter((item) => item.lastModifiedAt < cutoff);
  } else {
    let remainingBytes = snapshot.usage.totalBytes;
    selected = [];
    for (const item of [...items].sort((left, right) => left.lastModifiedAt - right.lastModifiedAt)) {
      if (remainingBytes <= LOG_SIZE_LIMIT_BYTES) break;
      selected.push(item);
      remainingBytes -= item.bytes;
    }
  }

  const selectedKeys = new Set(selected.map((item) => item.key));
  const keptRecords = snapshot.historyRecords.filter((record) => !selectedKeys.has(`request:${record.requestId}`));
  const nextHistoryContent = keptRecords.map((record) => record.content).join("");
  const bytes = selected.reduce((total, item) => total + item.bytes, 0);
  return {
    fingerprint: snapshot.fingerprint,
    nextHistoryContent,
    rawNames: selected.flatMap((item) => item.rawName === null ? [] : [item.rawName]),
    requests: selected.length,
    records: selected.reduce((total, item) => total + item.historyRecords.length, 0),
    files: selected.reduce((total, item) => total + item.rawFiles, 0),
    bytes,
    remainingBytes: Math.max(0, snapshot.usage.totalBytes - bytes),
  };
}

export async function applyLogCleanup(paths: LogStoragePaths, preview: LogCleanupPreview): Promise<void> {
  const current = await scanLogStorage(paths, false);
  if (current.fingerprint !== preview.fingerprint) {
    throw new Error("logs changed after the cleanup preview; run the command again");
  }
  if (preview.bytes === 0) return;

  if (preview.records > 0) {
    await writeTextFileAtomic(paths.historyPath, preview.nextHistoryContent, 0o600);
  }
  await Promise.all(preview.rawNames.map((name) => rm(join(paths.rawDirectory, name), { recursive: true, force: true })));
}

async function scanLogStorage(paths: LogStoragePaths, parseHistory: boolean): Promise<LogSnapshot> {
  let historyContent = "";
  try {
    historyContent = await readFile(paths.historyPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  const historyRecords = parseHistory ? parseHistoryRecords(historyContent, paths.historyPath) : [];
  const rawEntries = await scanRawEntries(paths.rawDirectory);
  const historyBytes = Buffer.byteLength(historyContent, "utf8");
  const rawBytes = rawEntries.reduce((total, entry) => total + entry.bytes, 0);
  const rawFiles = rawEntries.reduce((total, entry) => total + entry.files, 0);
  const usage: LogUsage = {
    historyBytes,
    historyRecords: historyContent ? historyContent.trimEnd().split("\n").length : 0,
    rawBytes,
    rawFiles,
    rawRequests: rawEntries.length,
    totalBytes: historyBytes + rawBytes,
  };
  const historyFingerprint = createHash("sha256").update(historyContent).digest("hex");
  const fingerprint = createHash("sha256").update(JSON.stringify({
    historyFingerprint,
    raw: rawEntries.map(({ name, bytes, modifiedAt, signature }) => ({ name, bytes, modifiedAt, signature })),
  })).digest("hex");
  return { usage, historyRecords, rawEntries, fingerprint };
}

function parseHistoryRecords(content: string, path: string): HistoryRecord[] {
  if (!content) return [];
  const hasTrailingNewline = content.endsWith("\n");
  const lines = content.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines.map((line, index) => {
    let record: unknown;
    try {
      record = JSON.parse(line) as unknown;
    } catch {
      throw new Error(`invalid log record in ${path} at line ${index + 1}`);
    }
    if (!record || typeof record !== "object" || Array.isArray(record)) {
      throw new Error(`invalid log record in ${path} at line ${index + 1}`);
    }
    const value = record as { request_id?: unknown; recorded_at?: unknown };
    if (typeof value.request_id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/u.test(value.request_id)) {
      throw new Error(`invalid request_id in ${path} at line ${index + 1}`);
    }
    const recordedAt = typeof value.recorded_at === "string" ? Date.parse(value.recorded_at) : Number.NaN;
    if (!Number.isFinite(recordedAt)) {
      throw new Error(`invalid recorded_at in ${path} at line ${index + 1}`);
    }
    const recordContent = `${line}${index < lines.length - 1 || hasTrailingNewline ? "\n" : ""}`;
    return {
      requestId: value.request_id,
      recordedAt,
      content: recordContent,
      bytes: Buffer.byteLength(recordContent, "utf8"),
    };
  });
}

async function scanRawEntries(directory: string): Promise<RawEntry[]> {
  let entries;
  try {
    const info = await lstat(directory);
    if (!info.isDirectory()) throw new Error(`raw log path is not a directory: ${directory}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  entries = await readdir(directory, { withFileTypes: true });

  const rawEntries: RawEntry[] = [];
  for (const entry of entries) {
    const path = join(directory, entry.name);
    const result = await scanPath(path);
    rawEntries.push({
      name: entry.name,
      bytes: result.bytes,
      files: result.files,
      modifiedAt: result.modifiedAt,
      signature: result.signature,
    });
  }
  return rawEntries.sort((left, right) => left.name.localeCompare(right.name));
}

async function scanPath(path: string): Promise<{ bytes: number; files: number; modifiedAt: number; signature: string }> {
  const info = await lstat(path);
  const modifiedAt = info.mtimeMs;
  if (!info.isDirectory()) {
    return {
      bytes: info.size,
      files: 1,
      modifiedAt,
      signature: `${path}:${info.size}:${modifiedAt}:${info.mode}`,
    };
  }
  const children = await readdir(path);
  const results = await Promise.all(children.map((child) => scanPath(join(path, child))));
  return {
    bytes: results.reduce((total, result) => total + result.bytes, 0),
    files: results.reduce((total, result) => total + result.files, 0),
    modifiedAt: Math.max(modifiedAt, ...results.map((result) => result.modifiedAt)),
    signature: `${path}:${info.mode}:${results.map((result) => result.signature).sort().join("|")}`,
  };
}

function createCleanupItems(snapshot: LogSnapshot): CleanupItem[] {
  const items = new Map<string, CleanupItem>();
  for (const record of snapshot.historyRecords) {
    const key = `request:${record.requestId}`;
    let item = items.get(key);
    if (!item) {
      item = makeCleanupItem(key, null);
      items.set(key, item);
    }
    item.historyRecords.push(record);
    item.lastModifiedAt = Math.max(item.lastModifiedAt, record.recordedAt);
  }

  for (const raw of snapshot.rawEntries) {
    const key = raw.name === "usage.json"
      ? `raw:${raw.name}`
      : `request:${raw.name}`;
    let item = items.get(key);
    if (!item) {
      item = makeCleanupItem(key, raw.name);
      items.set(key, item);
    }
    item.rawName = raw.name;
    item.rawBytes = raw.bytes;
    item.rawFiles = raw.files;
    item.lastModifiedAt = Math.max(item.lastModifiedAt, raw.modifiedAt);
  }
  return [...items.values()];
}

function makeCleanupItem(key: string, rawName: string | null): CleanupItem {
  return {
    key,
    rawName,
    historyRecords: [],
    rawBytes: 0,
    rawFiles: 0,
    lastModifiedAt: 0,
    get bytes() {
      return this.historyRecords.reduce((total, record) => total + record.bytes, 0) + this.rawBytes;
    },
  };
}
