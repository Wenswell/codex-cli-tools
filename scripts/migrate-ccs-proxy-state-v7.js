import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { readTextIfExists, writeTextFileAtomic } from "../dist/lib/fs.js";
import { parseJsonObject, stringifyJson } from "../dist/lib/json.js";
import { codexToolsCacheDir } from "../dist/lib/paths.js";

const stateRoot = process.env.CCS_PROXY_STATE_ROOT || join(codexToolsCacheDir(), "proxy");
const statePath = join(stateRoot, "proxy.json");

async function stopProxy(state) {
  const pidText = await readTextIfExists(join(stateRoot, "proxy.pid"));
  if (pidText === null) return;
  const pid = Number(pidText.trim());
  assert(Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid, "Invalid proxy PID");
  const running = () => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      if (error.code === "ESRCH") return false;
      throw error;
    }
  };
  if (!running()) return;
  const response = await fetch(new URL("/__codex_proxy/health", state.proxy_base_url), {
    signal: AbortSignal.timeout(1000),
  });
  const health = await response.json();
  assert(response.ok && health.status === "ok" && health.pid === pid, "Proxy health PID does not match proxy.pid");
  console.log(`Stopping proxy PID=${pid}; waiting for requests to finish...`);
  process.kill(pid, "SIGTERM");
  const deadline = Date.now() + 30_000;
  while (running()) {
    assert(Date.now() < deadline, "Proxy is still draining; wait for it to exit, then rerun this script");
    await setTimeout(100);
  }
}

async function migrate() {
  assert.equal(process.argv.length, 2, "Usage: node scripts/migrate-ccs-proxy-state-v7.js");
  const initialText = await readTextIfExists(statePath);
  assert(initialText !== null, `Proxy state not found: ${statePath}`);
  const initialState = parseJsonObject(initialText);
  if (initialState.state_schema_version === 7) {
    console.log("Proxy state is already schema 7; unchanged.");
    return;
  }
  assert.equal(initialState.state_schema_version, 6, "Expected proxy state schema 6");
  await stopProxy(initialState);

  const sourceText = await readTextIfExists(statePath);
  assert(sourceText !== null, "Proxy state disappeared during shutdown");
  const state = parseJsonObject(sourceText);
  assert.equal(state.state_schema_version, 6, "Proxy state changed during shutdown; rerun the script");
  assert(Array.isArray(state.metrics?.recent_requests), "Invalid metrics.recent_requests");
  assert(Array.isArray(state.metrics?.active_requests), "Invalid metrics.active_requests");
  const counts = { codex: Object.create(null), claude: Object.create(null) };
  const seen = new Set();
  const count = (request) => {
    assert(request && typeof request.id === "string" && request.id.length > 0
      && typeof request.path === "string"
      && (request.upstream === null || typeof request.upstream === "string")
      && (request.completed_at === null || typeof request.completed_at === "string"),
    "Invalid request record; state and history were not migrated");
    if (!request.completed_at || !request.upstream || seen.has(request.id)) return;
    seen.add(request.id);
    const platform = /^\/v1\/messages(?:\/|$)/.test(request.path) ? "claude" : "codex";
    counts[platform][request.upstream] = (counts[platform][request.upstream] ?? 0) + 1;
  };
  const history = await readTextIfExists(join(stateRoot, "proxy-requests.jsonl"));
  for (const line of (history ?? "").split("\n")) {
    if (line.trim()) count(parseJsonObject(line));
  }
  for (const request of state.metrics.recent_requests) count(request);
  state.metrics.profile_request_counts = counts;
  state.metrics.active_requests = [];
  state.state_schema_version = 7;

  const backupPath = join(stateRoot, "proxy.schema-6.backup.json");
  await writeFile(backupPath, sourceText, { flag: "wx", mode: 0o600 });
  assert.equal(await readTextIfExists(statePath), sourceText, "Proxy state changed; stop other proxy commands before rerunning");
  await writeTextFileAtomic(statePath, stringifyJson(state), 0o600);
  console.log(`Migrated schema 6 -> 7: ${seen.size} retained forwarded requests.`);
  console.log(`Backup: ${backupPath}`);
  console.log("Request history preserved. Run ccs proxy to start the current runtime.");
}

migrate().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
