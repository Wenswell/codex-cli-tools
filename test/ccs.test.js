import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { access, chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { runCcs as runCcsCommand } from "../dist/commands/ccs.js";
import { readTopLevelTomlString } from "../dist/lib/toml.js";
import { shutdownProxyRuntime } from "../dist/commands/ccs-proxy.js";
import { captureStdout, execNodeStdout, KEYS, runInteractive, spawnNode } from "./helpers/terminal.js";

const repoRoot = dirname(fileURLToPath(new URL("../package.json", import.meta.url)));
const templateModel = readTopLevelTomlString(await readFile(join(repoRoot, "config", "codex-config.toml"), "utf8"), "model");
assert.ok(templateModel);

test("ccs help lists the current proxy command surface", async () => {
  const output = await captureStdout(() => runCcsCommand(["help"]));
  assert.match(output, /ccs proxy \[watch\|reroute\|cancel\|capture\|search\|compact\|config\|install\|restart\|restore\|serve\]/);
  assert.match(output, /ccs models \[PROFILE\] \[--json\]/);
});

test("ccs isolates invalid profiles and preserves unrelated configuration when switching", async () => {
  const { server, baseUrl } = await startJsonServer((_request, response) => {
    response.end(JSON.stringify({ data: [{ id: "local-model" }] }));
  });
  const document = {
    profiles: { codex: { good: { baseURL: baseUrl, apiKey: "good-key" }, broken: { baseURL: 1, apiKey: "private-key" } }, claude: false },
    current: { codex: 1, claude: "broken" },
    cstt: { model: 1, unknown: "preserved" },
    cimg: false,
    extension: { custom: true },
  };
  const home = await writeProfiles(document);
  const profilesFile = join(home, ".config", "codex-tools", "profiles.json");
  const env = { XDG_CACHE_HOME: join(home, ".cache") };
  try {
    await mkdir(join(home, ".codex"), { recursive: true });
    await writeFile(join(home, ".codex", "config.toml"), 'model_provider = "codex"\n[model_providers.codex]\nbase_url = "https://old.example.test"\n');
    const models = await runCcs(["dist/bin/ccs.js", "models", "good", "--json"], home, env);
    assert.equal(JSON.parse(models).models[0].id, "local-model");
    const listed = await runCcs(["dist/bin/ccs.js", "list"], home, env);
    assert.match(listed, /good.*127\.0\.0\.1/);
    assert.match(listed, /broken\s+invalid/);
    const switched = await runCcs(["dist/bin/ccs.js", "use", "good"], home, env);
    assert.match(switched, /current:\s+CODEX good/);
    assert.deepEqual(JSON.parse(await readFile(profilesFile, "utf8")), { ...document, current: { ...document.current, codex: "good" } });
    const status = await runCcs(["dist/bin/ccs.js"], home, env);
    assert.match(status, /^CODEX:\s+good/m);
    assert.match(status, /^CLAUDE:\s+invalid/m);
  } finally {
    await closeServer(server);
    await rm(home, { recursive: true, force: true });
  }
});

test("ccs proxy contains configuration failures to their requests and recovers without restart", async () => {
  const unavailableUrl = `http://127.0.0.1:${await reservePort()}`;
  let releasePending;
  let pendingStarted;
  const pendingRequest = new Promise((resolve) => { pendingStarted = resolve; });
  const { server, baseUrl } = await startJsonServer((request, response) => {
    if (request.url === "/slow") {
      releasePending = () => response.end(JSON.stringify({ ok: "pending" }));
      pendingStarted();
      return;
    }
    response.end(JSON.stringify({ ok: true }));
  });
  const document = {
    current: { codex: "good", claude: "broken" },
    profiles: { codex: { good: { baseURL: baseUrl, apiKey: "proxy-key" }, broken: { apiKey: 1 }, down: { baseURL: unavailableUrl, apiKey: "proxy-key" } }, claude: false },
    cstt: { model: 1 },
    cimg: false,
    proxy: { search: { enabled: "invalid" }, compact: { enabled: true, profile: 1 } },
  };
  const home = await writeProfiles(document);
  const profilesFile = join(home, ".config", "codex-tools", "profiles.json");
  const stateRoot = join(home, ".cache", "codex-tools", "proxy");
  const proxyPort = await reservePort();
  const proxyUrl = `http://127.0.0.1:${proxyPort}`;
  const options = { codexConfigPath: join(home, ".codex", "config.toml"), listenHost: "127.0.0.1", listenPort: proxyPort, stateRoot };
  const env = { XDG_CACHE_HOME: join(home, ".cache"), CCS_PROXY_STATE_ROOT: stateRoot, CCS_PROXY_LISTEN_PORT: String(proxyPort) };
  const health = async () => (await fetch(`${proxyUrl}/__codex_proxy/health`)).json();
  const request = async (path = "/normal", headers) => {
    const response = await fetch(`${proxyUrl}${path}`, { headers });
    return { status: response.status, body: await response.json() };
  };
  try {
    await writeProxyStateForRunTest(home, stateRoot, proxyPort);
    const status = await runCcs(["dist/bin/ccs.js", "proxy"], home, env);
    assert.match(status, /ccs proxy/);
    const initialHealth = await health();
    assert.ok(initialHealth.pid);
    await assert.rejects(runCcs(["dist/bin/cstt.js", "unread.wav", "-t"], home, env), /cstt.model must be a non-empty string/);
    assert.deepEqual(await request(), { status: 200, body: { ok: true } });
    for (const path of ["/v1/alpha/search", "/v1/responses/compact"]) {
      assert.equal((await request(path)).status, 200);
      assert.equal((await request()).status, 200);
      assert.equal((await request(path, { "x-ccs-profile": "good" })).status, 200);
    }
    const repairedRoute = await runCcsInteractive(
      ["proxy", "search"],
      home,
      [
        ["Route /alpha/search requests to", KEYS.enter],
        ["Apply changes? Type yes to continue:", `yes${KEYS.enter}`],
      ],
      env,
    );
    assert.match(repairedRoute.output, /search:\s+down/);
    assert.deepEqual(JSON.parse(await readFile(profilesFile, "utf8")).proxy.search, { enabled: false });

    const pending = request("/slow");
    await pendingRequest;
    const invalid = { ...document, profiles: { ...document.profiles, codex: { ...document.profiles.codex, good: { baseURL: 1, apiKey: "private-key" } } } };
    const invalidText = JSON.stringify(invalid);
    await writeFile(profilesFile, invalidText);
    assert.equal((await request()).status, 500);
    assert.equal((await health()).pid, initialHealth.pid);
    assert.equal(await readFile(profilesFile, "utf8"), invalidText);
    releasePending();
    assert.deepEqual(await pending, { status: 200, body: { ok: "pending" } });

    const malformed = '{"cstt":{"apiKey":"private-key"},';
    await writeFile(profilesFile, malformed);
    await assert.rejects(runCcs(["dist/bin/ccs.js", "proxy", "restart"], home, env), (error) => {
      assert.match(error.stderr, /invalid profiles\.json: invalid JSON/);
      assert.equal(error.stderr.includes("private-key"), false);
      return true;
    });
    const malformedStatus = await runCcs(["dist/bin/ccs.js", "proxy"], home, env);
    assert.match(malformedStatus, /warning: invalid profiles\.json: invalid JSON/);
    assert.match(malformedStatus, /status 200=\d+ 500=\d+/);
    assert.match(malformedStatus, /history \d+/);
    assert.equal(malformedStatus.includes("private-key"), false);
    assert.match(await runCcs(["dist/bin/ccs.js", "help"], home, env), /Usage:/);
    assert.match(await runCcs(["dist/bin/ccs.js", "version"], home, env), /^ccs \d/);
    const watched = await runCcsInteractive(["proxy", "watch"], home, [["q:quit", "q"]], env);
    assert.match(watched.output, /warning: invalid profiles\.json: invalid JSON/);
    assert.equal((await health()).pid, initialHealth.pid);
    assert.equal(await readFile(profilesFile, "utf8"), malformed);

    await writeFile(profilesFile, JSON.stringify(document));
    assert.equal((await request()).status, 200);
    assert.ok((await request("/normal", { "x-ccs-profile": "down" })).status >= 500);
    await assert.rejects(runCcs(["dist/bin/ccs.js", "models", "down"], home, env), (error) => {
      assert.equal(error.cause.code, 1);
      assert.match(error.stderr, /ECONNREFUSED/);
      assert.match(error.stderr, /\[cause\]/);
      return true;
    });
    assert.match(await readFile(join(stateRoot, "proxy-runtime.log"), "utf8"), /ECONNREFUSED/);
    assert.equal((await health()).pid, initialHealth.pid);
    const state = JSON.parse(await readFile(join(stateRoot, "proxy.json"), "utf8"));
    assert.ok(state.metrics.total_requests >= 10);
    assert.ok(state.metrics.recent_requests.some((entry) => entry.status === 200));
  } finally {
    releasePending?.();
    await shutdownProxyRuntime(options).catch(() => null);
    await closeServer(server);
    await rm(home, { recursive: true, force: true });
  }
});

test("ccs proxy uses UUIDv7 random tails for compact session keys and capture matching", async () => {
  const sessionIds = [
    "018bcfe5-1234-7abc-8def-111111112222",
    "018bcfe5-5678-7def-8abc-333333334444",
  ];
  const { server, baseUrl } = await startJsonServer((_request, response) => {
    response.end(JSON.stringify({ ok: true }));
  });
  const home = await writeProfiles({
    current: { codex: "good" },
    profiles: { codex: { good: { baseURL: baseUrl, apiKey: "proxy-key" } } },
  });
  const stateRoot = join(home, ".cache", "codex-tools", "proxy");
  const proxyPort = await reservePort();
  const proxyUrl = `http://127.0.0.1:${proxyPort}`;
  const options = { codexConfigPath: join(home, ".codex", "config.toml"), listenHost: "127.0.0.1", listenPort: proxyPort, stateRoot };
  const env = { XDG_CACHE_HOME: join(home, ".cache"), CCS_PROXY_STATE_ROOT: stateRoot, CCS_PROXY_LISTEN_PORT: String(proxyPort) };
  const sendRequest = async (sessionId) => {
    const response = await fetch(`${proxyUrl}/normal`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ session_id: sessionId }),
    });
    assert.equal(response.status, 200);
    await response.arrayBuffer();
  };
  try {
    await writeProxyStateForRunTest(home, stateRoot, proxyPort);
    await runCcs(["dist/bin/ccs.js", "proxy"], home, env);
    await sendRequest(sessionIds[0]);
    await sendRequest(sessionIds[1]);

    let state;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      state = JSON.parse(await readFile(join(stateRoot, "proxy.json"), "utf8"));
      if (state.metrics.recent_requests.length >= 2) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.deepEqual(
      new Set(state.metrics.recent_requests.slice(0, 2).map((record) => record.session)),
      new Set(sessionIds.map((sessionId) => sessionId.slice(-8))),
    );
    const status = await runCcs(["dist/bin/ccs.js", "proxy", "--history", "2"], home, env);
    for (const sessionId of sessionIds) assert.match(status, new RegExp(sessionId.slice(-8)));

    const target = sessionIds[0].slice(-8);
    const armed = await fetch(`${proxyUrl}/__codex_proxy/capture`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ scope: "session", target, count: 1 }),
    });
    assert.equal(armed.status, 201);
    const capture = await armed.json();
    await sendRequest(sessionIds[1]);
    const pendingResponse = await fetch(`${proxyUrl}/__codex_proxy/capture`);
    const pending = await pendingResponse.json();
    assert.equal(pending.task.captured, 0);
    assert.equal(pending.task.sessionId, null);

    await sendRequest(sessionIds[0]);
    let metadataFiles = [];
    for (let attempt = 0; attempt < 100; attempt += 1) {
      metadataFiles = (await readdir(capture.directory)).filter((file) => file.endsWith(".json"));
      if (metadataFiles.length > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(metadataFiles.length, 1);
    const metadata = JSON.parse(await readFile(join(capture.directory, metadataFiles[0]), "utf8"));
    assert.equal(metadata.session_id, sessionIds[0]);
  } finally {
    await shutdownProxyRuntime(options).catch(() => null);
    await closeServer(server);
    await rm(home, { recursive: true, force: true });
  }
});

test("ccs proxy keeps serving when request error logging fails", async () => {
  const { server, baseUrl } = await startJsonServer((_request, response) => {
    response.end(JSON.stringify({ ok: true }));
  });
  const home = await writeProfiles({
    current: { codex: "good" },
    profiles: { codex: { good: { baseURL: baseUrl, apiKey: "proxy-key" } } },
  });
  const stateRoot = join(home, ".cache", "codex-tools", "proxy");
  const proxyPort = await reservePort();
  const proxyUrl = `http://127.0.0.1:${proxyPort}`;
  const options = { codexConfigPath: join(home, ".codex", "config.toml"), listenHost: "127.0.0.1", listenPort: proxyPort, stateRoot };
  const env = { XDG_CACHE_HOME: join(home, ".cache"), CCS_PROXY_STATE_ROOT: stateRoot, CCS_PROXY_LISTEN_PORT: String(proxyPort) };
  const health = async () => (await fetch(`${proxyUrl}/__codex_proxy/health`)).json();
  try {
    await writeProxyStateForRunTest(home, stateRoot, proxyPort);
    await runCcs(["dist/bin/ccs.js", "proxy"], home, env);
    const initialHealth = await health();
    const logPath = join(stateRoot, "proxy.log");
    await rm(logPath, { force: true });
    await mkdir(logPath);

    const failed = await fetch(`${proxyUrl}/normal`, { headers: { "x-ccs-profile": "missing" } });
    assert.equal(failed.status, 400);
    assert.match(await failed.text(), /missing/);
    const control = await fetch(`${proxyUrl}/__codex_proxy/unknown`);
    assert.equal(control.status, 500);
    await control.text();

    const healthy = await fetch(`${proxyUrl}/normal`);
    assert.equal(healthy.status, 200);
    assert.deepEqual(await healthy.json(), { ok: true });
    let runtimeLog = "";
    let state;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      runtimeLog = await readFile(join(stateRoot, "proxy-runtime.log"), "utf8");
      state = JSON.parse(await readFile(join(stateRoot, "proxy.json"), "utf8"));
      if (runtimeLog.includes("ccs proxy: request handler failed:") && state.metrics.active_requests.length === 0) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.match(runtimeLog, /ccs proxy: request handler failed:.*EISDIR/);
    assert.equal((await health()).pid, initialHealth.pid);
    assert.equal(state.metrics.active_requests.length, 0);
    assert.ok(state.metrics.recent_requests.some((entry) => entry.status === 400));
    assert.ok(state.metrics.recent_requests.some((entry) => entry.status === 200));
  } finally {
    await shutdownProxyRuntime(options).catch(() => null);
    await closeServer(server);
    await rm(home, { recursive: true, force: true });
  }
});

test("ccs status keys run one highlighted command and other keys exit", async () => {
  const home = await writeProfiles({
    profiles: { codex: { test001: { baseURL: "https://test001.example.test", apiKey: "test001-key-123456" } } },
    current: { codex: "test001" },
  });
  try {
    const packageJson = JSON.parse(await readFile(join(repoRoot, "package.json"), "utf8"));
    const version = await runCcsInteractive([], home, [["press a highlighted key", "v"]]);
    assert.match(version.output, /^commands:.*\bversion\b/m);
    assert.match(version.output, /^namespaces:.*\bproxy\b/m);
    assert.match(version.output, new RegExp(`^ccs ${packageJson.version.replaceAll(".", "\\.")}$`, "m"));

    const exited = await runCcsInteractive([], home, [["press a highlighted key", "x"]]);
    assert.doesNotMatch(exited.output, /^ccs \d/m);
    assert.doesNotMatch(exited.output, /Usage:/);

    const stats = await runCcsInteractive([], home, [["press a highlighted key", "s"]]);
    assert.match(stats.output, /records:/);

    const status = await runCcsInteractive([], home, [
      ["press a highlighted key", "t"],
      ["SEL CUR PROFILE", KEYS.enter],
    ]);
    assert.match(status.output, /commands:.*status/);
    assert.match(status.output, /RECENT.*TOTAL.*SEARCH/);

    const proxy = await runCcsInteractive([], home, [
      ["press a highlighted key", "p"],
      ["watch | capture | cancel", "w"],
      ["q:quit", "q"],
    ], { CCS_PROXY_STATE_ROOT: join(home, ".cache", "codex-tools", "proxy") });
    assert.match(proxy.output, /ccs proxy\s+\d{2}:\d{2}:\d{2}/);
    assert.match(proxy.output, /history=on\s+t:history q:quit/);

    const plain = await runCcsDirect([], home);
    assert.match(plain, /^commands:.*\bmodels\b/m);
    assert.match(plain, /^namespaces:.*\bproxy\b/m);
    assert.doesNotMatch(plain, /^commands:.*\[/m);
    assert.doesNotMatch(plain, /press a highlighted key/);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("ccs proxy footer uses r for reroute", async () => {
  const packageJson = JSON.parse(await readFile(join(repoRoot, "package.json"), "utf8"));
  const { server, baseUrl } = await startJsonServer((request, response) => {
    response.setHeader("content-type", "application/json");
    if (request.url === "/__codex_proxy/health") {
      response.end(JSON.stringify({ status: "ok", pid: process.pid, version: packageJson.version, protocol: 10, status_retry_enabled: false }));
      return;
    }
    if (request.url === "/__codex_proxy/reroute") {
      response.end(JSON.stringify({ profile: "test001", requests: [] }));
      return;
    }
    response.writeHead(404).end();
  });
  const home = await writeProfiles({
    profiles: { codex: { test001: { baseURL: "https://test001.example.test", apiKey: "test001-key" } } },
    current: { codex: "test001" },
  });
  const stateRoot = join(home, ".cache", "codex-tools", "proxy");
  try {
    await writeProxyStateForRunTest(home, stateRoot, Number(new URL(baseUrl).port));
    const { output } = await runCcsInteractive(["proxy"], home, [["press a highlighted key", "r"]], {
      CCS_PROXY_STATE_ROOT: stateRoot,
    });
    assert.match(output, /no waiting 429\/503 requests/);
  } finally {
    await closeServer(server);
    await rm(home, { recursive: true, force: true });
  }
});

test("ccs exposes route conversion in current, list, and profile views", async () => {
  const home = await writeProfiles({
    profiles: {
      codex: {
        test001: { baseURL: "https://test001.example.test", apiKey: "test001-key", routeConversion: { enabled: true } },
        direct: { baseURL: "https://direct.example.test", apiKey: "direct-key" },
      },
    },
    current: { codex: "test001" },
  });
  const env = { XDG_CACHE_HOME: join(home, ".cache") };
  try {
    const status = await runCcs(["dist/bin/ccs.js"], home, env);
    const list = await runCcs(["dist/bin/ccs.js", "list"], home, env);
    const profile = await runCcs(["dist/bin/ccs.js", "test001"], home, env);

    assert.match(status, /^CODEX:\s+test001\s+https:\/\/test001\.example\.test\s+\S+\s+responses→chat$/m);
    assert.doesNotMatch(status, /^CLAUDE:/m);
    assert.match(list, /^CUR\s+PROFILE\s+URL\s+KEY\s+API\s+SEARCH\s+ADDED\s+USED\s+SWITCHED/m);
    assert.match(list, /test001\.example\.test.*responses→chat/);
    assert.match(list, /direct\.example\.test.*off/);
    assert.doesNotMatch(list, /https:\/\//);
    const fullList = await runCcs(["dist/bin/ccs.js", "list", "--full"], home, env);
    assert.match(fullList, /https:\/\/test001\.example\.test/);
    assert.match(fullList, /https:\/\/direct\.example\.test/);
    await assert.rejects(() => runCcs(["dist/bin/ccs.js", "list", "--unknown"], home, env), /usage: ccs list \[--full\]/);
    assert.match(profile, /^conversion:\s+responses→chat$/m);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("ccs list aligns interactive columns and uses compact profile ages", async () => {
  const home = await writeProfiles({
    profiles: {
      codex: {
        short: { baseURL: "https://api.example.test", apiKey: "short-key" },
        longer: { baseURL: "https://gateway.example.test", apiKey: "longer-key" },
      },
    },
    current: { codex: "short" },
  });
  const usageDir = join(home, ".cache", "codex-tools");
  await mkdir(usageDir, { recursive: true });
  const now = Date.now();
  await writeFile(join(usageDir, "profile-usage.json"), JSON.stringify({
    version: 2,
    profiles: {
      codex: {
        short: {
          added_at: new Date(now - 5 * 60_000).toISOString(),
          launched_at: new Date(now - 3 * 86_400_000).toISOString(),
          switched_at: new Date(now - 60 * 60_000).toISOString(),
        },
      },
    },
  }));
  try {
    const interactive = await runCcsInteractive(["list"], home, [
      ["PROFILE", KEYS.enter],
    ]);
    assert.match(interactive.output, /SEL\s+CUR\s+PROFILE\s+URL\s+KEY\s+API\s+SEARCH\s+ADDED\s+USED\s+SWITCHED/);
    assert.match(interactive.output, /CODEX · short/);
    assert.match(interactive.output, /5min/);
    assert.match(interactive.output, /3day/);
    assert.match(interactive.output, /1hr/);
    assert.match(interactive.output, /\n[\s\S]*longer\s+gateway\.example\.test/);
    const headerLine = interactive.output.slice(0, interactive.output.lastIndexOf("URL")).split("\n").at(-1);
    const rowLine = interactive.output.slice(0, interactive.output.lastIndexOf("api.example.test")).split("\n").at(-1);
    assert.equal(headerLine.indexOf("SEL"), rowLine.indexOf("❯"));
    assert.equal(headerLine.indexOf("CUR"), rowLine.indexOf("*"));
    assert.equal(headerLine.indexOf("PROFILE"), rowLine.indexOf("short"));
    assert.equal(headerLine.indexOf("URL"), rowLine.indexOf("api.example.test"));

    const plain = await runCcsDirect(["list"], home);
    assert.match(plain, /5min/);
    assert.match(plain, /3day/);
    assert.match(plain, /1hr/);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("ccs list sorts by used, switched, and added timestamps with empty values last", async () => {
  const profiles = Object.fromEntries([
    "empty_all", "empty_added", "empty_switched", "added_old", "added_new", "switched_old", "switched_new", "used_old", "used_new",
  ].map((name) => [name, { baseURL: `https://${name}.example.test`, apiKey: `${name}-key` }]));
  const home = await writeProfiles({ profiles: { codex: profiles }, current: {} });
  const usageDir = join(home, ".cache", "codex-tools");
  await mkdir(usageDir, { recursive: true });
  const ago = (days) => new Date(Date.now() - days * 86_400_000).toISOString();
  await writeFile(join(usageDir, "profile-usage.json"), JSON.stringify({
    version: 2,
    profiles: {
      codex: {
        used_new: { requested_at: ago(1), switched_at: ago(30), added_at: ago(40) },
        used_old: { launched_at: ago(2), switched_at: ago(1), added_at: ago(3) },
        switched_old: { requested_at: ago(3), switched_at: ago(2), added_at: ago(5) },
        switched_new: { requested_at: ago(3), switched_at: ago(1), added_at: ago(10) },
        added_old: { launched_at: ago(4), switched_at: ago(5), added_at: ago(8) },
        added_new: { launched_at: ago(4), switched_at: ago(5), added_at: ago(1) },
        empty_switched: { switched_at: ago(1), added_at: ago(2) },
        empty_added: { added_at: ago(1) },
      },
    },
  }));
  const expected = ["used_new", "used_old", "switched_new", "switched_old", "added_new", "added_old", "empty_switched", "empty_added", "empty_all"];
  try {
    const plain = await runCcsDirect(["list"], home);
    const ordered = (output) => [...expected].sort((left, right) => output.indexOf(left) - output.indexOf(right));
    assert.deepEqual(ordered(plain), expected);

    const interactive = await runCcsInteractive(["list"], home, [["SEL CUR PROFILE", KEYS.enter]]);
    assert.deepEqual(ordered(interactive.output), expected);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("ccs status shows provider counts and request and search results", async () => {
  const home = await writeProfiles({
    profiles: {
      codex: {
        recent: { baseURL: "http://127.0.0.1:1", apiKey: "private-recent-key" },
        healthy: { baseURL: "http://127.0.0.1:1", apiKey: "private-healthy-key" },
        broken_stream: { baseURL: "http://127.0.0.1:1", apiKey: "private-stream-key" },
        unused: { baseURL: "http://127.0.0.1:1", apiKey: "private-unused-key" },
        empty: { baseURL: "http://127.0.0.1:1", apiKey: "" },
      },
      claude: {
        recent: { baseURL: "http://127.0.0.1:1", apiKey: "private-claude-key" },
      },
    },
    current: { codex: "recent", claude: "recent" },
  });
  const now = Date.now();
  const ago = (ms) => new Date(now - ms).toISOString();
  const usageDir = join(home, ".cache", "codex-tools");
  const stateRoot = join(usageDir, "proxy");
  const proxyPort = await reservePort();
  await mkdir(usageDir, { recursive: true });
  await writeFile(join(usageDir, "profile-usage.json"), JSON.stringify({
    version: 2,
    profiles: {
      codex: {
        recent: { requested_at: ago(60_000) },
        healthy: { launched_at: ago(2 * 60_000) },
        unused: { launched_at: ago(3 * 60 * 60_000) },
      },
    },
  }));
  await writeProxyStateForRunTest(home, stateRoot, proxyPort);
  const statePath = join(stateRoot, "proxy.json");
  const state = JSON.parse(await readFile(statePath, "utf8"));
  const request = completedProxyRequest;
  state.metrics.profile_request_counts = {
    codex: { recent: 8, healthy: 4, broken_stream: 3 },
    claude: { recent: 2 },
  };
  state.metrics.recent_requests = [
    request("recent", "/v1/responses", ago(60_000), 401, "upstream_error"),
    request("healthy", "/v1/responses", ago(2 * 60_000), 200, "passed"),
    request("broken_stream", "/v1/responses", ago(3 * 60_000), 200, "upstream_stream_terminated"),
    request("recent", "/alpha/search", ago(4 * 60_000), 404, "upstream_error"),
    request("healthy", "/v1/alpha/search", ago(5 * 60_000), 200, "passed"),
    request("broken_stream", "/alpha/search", ago(6 * 60_000), 500, "upstream_error"),
    request("recent", "/v1/messages", ago(4 * 60_000), 200, "passed"),
    request("recent", "/v1/responses", ago(10 * 60_000), 200, "passed"),
  ];
  await writeFile(statePath, JSON.stringify(state));

  try {
    const sourceProfiles = await readFile(join(home, ".config", "codex-tools", "profiles.json"), "utf8");
    const env = { CCS_PROXY_STATE_ROOT: stateRoot, XDG_CACHE_HOME: join(home, ".cache") };
    const output = await runCcs(["dist/bin/ccs.js", "status"], home, env);
    assert.match(output, /^CUR\s+PROFILE\s+USED\s+RECENT\s+TOTAL\s+RESULT\s+WHEN\s+LAST OK\s+SEARCH/m);
    assert.match(output, /recent\s+1min\s+3\s+8\s+ERROR 401\s+1min\s+10min\s+UNSUPPORTED 404/);
    assert.match(output, /healthy\s+2min\s+2\s+4\s+OK 200\s+2min\s+2min\s+OK/);
    assert.match(output, /broken_stream\s+-\s+2\s+3\s+ERROR 200\s+3min\s+-\s+ERROR 500/);
    assert.match(output, /unused\s+3hr\s+0\s+0\s+unknown\s+-\s+-\s+unknown/);
    assert.match(output, /NO KEY/);
    assert.match(output, /CLAUDE[\s\S]*recent\s+-\s+1\s+2\s+OK 200\s+4min\s+4min\s+unknown/);
    assert.doesNotMatch(output, /https?:\/\/|127\.0\.0\.1|private-|\b(?:URL|API|ADDED)\b/);
    const list = await runCcs(["dist/bin/ccs.js", "list"], home, env);
    assert.match(list, /recent.*UNSUPPORTED 404/);
    assert.match(list, /healthy.*\bOK\b/);
    assert.match(list, /broken_stream.*ERROR 500/);
    await assert.rejects(
      () => runCcs(["dist/bin/ccs.js", "list", "--status"], home),
      /usage: ccs list \[--full\]/,
    );
    await assert.rejects(() => runCcs(["dist/bin/ccs.js", "status", "--full"], home), /usage: ccs status/);
    assert.equal(await readFile(join(home, ".config", "codex-tools", "profiles.json"), "utf8"), sourceProfiles);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("manual proxy migration preserves history and counts requests completed during shutdown once", async () => {
  const home = await writeProfiles({ profiles: { codex: { pool: { baseURL: "https://pool.example.test", apiKey: "key" } } } });
  const stateRoot = join(home, "proxy");
  const statePath = join(stateRoot, "proxy.json");
  const historyPath = join(stateRoot, "proxy-requests.jsonl");
  const port = await reservePort();
  await writeProxyStateForRunTest(home, stateRoot, port);
  const state = JSON.parse(await readFile(statePath, "utf8"));
  state.state_schema_version = 6;
  delete state.metrics.profile_request_counts;
  const request = (profile, path, index) => completedProxyRequest(profile, path, `2026-01-01T00:00:0${index}.000Z`, 200, "passed");
  const recent = request("pool", "/v1/responses", 1);
  const stateOnly = request("pool", "/alpha/search", 2);
  const final = request("pool", "/v1/messages", 3);
  state.metrics.recent_requests = [stateOnly, recent];
  state.metrics.active_requests = [{ ...final, completed_at: null }];
  await writeFile(statePath, JSON.stringify(state));
  const history = [recent, request("pool", "/v1/responses", 0), request(null, "/v1/responses", 4)];
  await writeFile(historyPath, history.map(JSON.stringify).join("\n") + "\n");
  const child = spawnNode(["--input-type=module", "-e", `
    import { createServer } from "node:http";
    import { readFile, writeFile, appendFile, rm } from "node:fs/promises";
    const statePath = ${JSON.stringify(statePath)};
    const pidPath = ${JSON.stringify(join(stateRoot, "proxy.pid"))};
    const final = ${JSON.stringify(final)};
    const server = createServer((_request, response) => response.end(JSON.stringify({ status: "ok", pid: process.pid })));
    process.once("SIGTERM", () => server.close(async () => {
      const state = JSON.parse(await readFile(statePath, "utf8"));
      state.metrics.recent_requests.unshift(final);
      await writeFile(statePath, JSON.stringify(state));
      await appendFile(${JSON.stringify(historyPath)}, JSON.stringify(final) + "\\n");
      await rm(pidPath);
      process.exit(0);
    }));
    await new Promise((resolve) => server.listen(${port}, "127.0.0.1", resolve));
    await writeFile(pidPath, String(process.pid));
    process.send("ready");
  `], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const exited = once(child, "exit");
  try {
    await once(child, "message");
    const env = { CCS_PROXY_STATE_ROOT: stateRoot, XDG_CACHE_HOME: join(home, ".cache") };
    const output = await runCcs(["scripts/migrate-ccs-proxy-state-v7.js"], home, env);
    assert.match(output, /Migrated schema 6 -> 7: 4 retained forwarded requests/);
    assert.deepEqual(await exited, [0, null]);
    state.metrics.recent_requests.unshift(final);
    const sourceText = JSON.stringify(state);
    const migrated = await readFile(statePath, "utf8");
    assert.deepEqual(JSON.parse(migrated), {
      ...state,
      state_schema_version: 7,
      metrics: { ...state.metrics, active_requests: [], profile_request_counts: { codex: { pool: 3 }, claude: { pool: 1 } } },
    });
    const backupPath = join(stateRoot, "proxy.schema-6.backup.json");
    assert.equal(await readFile(backupPath, "utf8"), sourceText);
    assert.equal((await stat(backupPath)).mode & 0o777, 0o600);
    assert.equal((await stat(statePath)).mode & 0o777, 0o600);
    const finalHistory = [...history, final].map(JSON.stringify).join("\n") + "\n";
    assert.equal(await readFile(historyPath, "utf8"), finalHistory);
    assert.match(await runCcs(["dist/bin/ccs.js", "status"], home, env), /pool\s+-\s+2\s+3\s+OK 200/);
    assert.match(await runCcs(["scripts/migrate-ccs-proxy-state-v7.js"], home, env), /already schema 7/);
    assert.equal(await readFile(statePath, "utf8"), migrated);
    assert.equal(await readFile(backupPath, "utf8"), sourceText);
    assert.equal(await readFile(historyPath, "utf8"), finalHistory);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
    await rm(home, { recursive: true, force: true });
  }
});

test("manual proxy migration rejects invalid history without changing state", async () => {
  const home = await mkdtemp(join(tmpdir(), "ccs-migration-home-"));
  const stateRoot = join(home, "proxy");
  await writeProxyStateForRunTest(home, stateRoot, await reservePort());
  const statePath = join(stateRoot, "proxy.json");
  const state = JSON.parse(await readFile(statePath, "utf8"));
  state.state_schema_version = 6;
  delete state.metrics.profile_request_counts;
  const sourceText = JSON.stringify(state);
  const invalidHistory = '{"id":"missing-request-fields"}\n';
  await writeFile(statePath, sourceText);
  await writeFile(join(stateRoot, "proxy-requests.jsonl"), invalidHistory);
  try {
    await assert.rejects(() => runCcs(["scripts/migrate-ccs-proxy-state-v7.js"], home, { CCS_PROXY_STATE_ROOT: stateRoot }), /Invalid request record/);
    assert.equal(await readFile(statePath, "utf8"), sourceText);
    assert.equal(await readFile(join(stateRoot, "proxy-requests.jsonl"), "utf8"), invalidHistory);
    await assert.rejects(access(join(stateRoot, "proxy.schema-6.backup.json")));
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("ccs status switches to the selected profile in a terminal", async () => {
  const home = await writeProfiles({
    profiles: {
      codex: {
        current: { baseURL: "https://current.example.test", apiKey: "current-private-key" },
        next: { baseURL: "https://next.example.test", apiKey: "next-private-key" },
      },
    },
    current: { codex: "current" },
  });
  try {
    const { output } = await runCcsInteractive(["status"], home, [
      ["SEL CUR PROFILE", `${KEYS.down}${KEYS.enter}`],
    ]);
    assert.match(output, /LAST OK/);
    assert.match(output, /current:\s+CODEX current -> next/);
    assert.doesNotMatch(output, /https?:\/\/|private-key|\b(?:URL|API|ADDED)\b/);
    assert.deepEqual(
      JSON.parse(await readFile(join(home, ".config", "codex-tools", "profiles.json"), "utf8")).current,
      { codex: "next" },
    );
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("ccs config creates missing files and imports the current Codex provider", async () => {
  const home = await mkdtemp(join(tmpdir(), "ccs-config-home-"));
  try {
    await mkdir(join(home, ".codex"), { recursive: true });
    await writeFile(join(home, ".codex", "config.toml"), 'model_provider = "codex"\n\n[model_providers.codex]\nbase_url = "https://own.example.test/v1"\n', "utf8");
    await writeFile(join(home, ".codex", "auth.json"), JSON.stringify({ OPENAI_API_KEY: "own-key-1234567890" }), "utf8");

    const plain = await runCcsDirect(["config"], home);
    assert.match(plain, /^profiles\.json\s+~\/\.config\/codex-tools\/profiles\.json\s+missing$/m);
    assert.match(plain, /^AGENTS\.md\s+~\/\.codex\/AGENTS\.md\s+missing$/m);
    assert.match(plain, /run in an interactive terminal to choose and apply changes/);
    await assert.rejects(access(join(home, ".config", "codex-tools", "profiles.json")));

    const { output } = await runCcsInteractive(["config"], home, [
      ["Apply which changes?", `${KEYS.space}${KEYS.enter}`],
      ["Apply changes?", "yes\n"],
    ]);
    assert.match(output, /profiles\.json\s+create\s+template profiles \+ current Codex provider as imported/);
    assert.match(output, /config\.toml\s+add missing fields\s+\d+: personality/);
    assert.match(output, /AGENTS\.md\s+create\s+from the template/);
    assert.doesNotMatch(output, /own-key-1234567890/);
    assert.match(output, /^backup: ~\/\.config\/codex-tools\/backups\/ccs-\d{8}-\d{6}-\d{3}$/m);
    assert.match(output, /^created: ~\/\.config\/codex-tools\/profiles\.json$/m);
    assert.match(output, /^updated: ~\/\.codex\/config\.toml$/m);

    const profilesPath = join(home, ".config", "codex-tools", "profiles.json");
    const profiles = JSON.parse(await readFile(profilesPath, "utf8"));
    assert.deepEqual(profiles.current, { codex: "imported" });
    assert.deepEqual(profiles.profiles.codex.imported, { baseURL: "https://own.example.test/v1", apiKey: "own-key-1234567890" });
    assert.ok(profiles.profiles.codex.test001 && profiles.profiles.codex.test002 && profiles.top);
    assert.equal((await stat(profilesPath)).mode & 0o777, 0o600);
    assert.equal(await readFile(join(home, ".codex", "AGENTS.md"), "utf8"), await readFile(join(repoRoot, "config", "codex-agents.md"), "utf8"));
    assert.match(await readFile(join(home, ".codex", "config.toml"), "utf8"), /personality = "pragmatic"/);

    const again = await runCcsDirect(["config"], home);
    assert.match(again, /^config\.toml\s+\S+\s+matches template$/m);
    assert.match(again, /everything is up to date/);
    assert.match(await runCcsDirect(["config", "--help"], home), /create or update profiles\.json/);
    await assert.rejects(() => runCcsDirect(["config", "push"], home), /usage: ccs config/);
    await assert.rejects(
      () => runCcs(["dist/bin/ccs.js", "init"], home, { XDG_CACHE_HOME: join(home, ".cache") }),
      /unknown command: init/,
    );
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("ccs models reads the selected profile v1/models endpoint", async () => {
  const requests = [];
  const { server, baseUrl } = await startJsonServer((request, response) => {
    requests.push({ url: request.url, authorization: request.headers.authorization });
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({
      object: "list",
      data: [
        { id: "gpt-5-sol", object: "model", created: 1735689600, owned_by: "openai" },
        { id: "gpt-5-mini", object: "model", created: 1735689600, owned_by: "openai" },
      ],
    }));
  });
  const home = await writeProfiles({
    profiles: {
      codex: {
        test001: { baseURL: "https://test001.example.test", apiKey: "test001-key" },
        test002: { baseURL: `${baseUrl}/api/v1`, apiKey: "test002-key" },
      },
    },
    current: { codex: "test002" },
  });
  try {
    const output = await runCcsDirect(["models"], home);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, "/api/v1/models");
    assert.equal(requests[0].authorization, "Bearer test002-key");
    assert.match(output, /^profile:\s+test002\s+http:\/\/127\.0\.0\.1:\d+\/api\/v1\/models$/m);
    assert.match(output, /^model\s+owned_by\s+created$/m);
    assert.match(output, /gpt-5-sol\s+openai\s+2025-01-01/);
    assert.match(output, /gpt-5-mini\s+openai\s+2025-01-01/);
  } finally {
    await closeServer(server);
    await rm(home, { recursive: true, force: true });
  }
});

test("ccs models builds the default v1 endpoint and prints JSON", async () => {
  const requests = [];
  const { server, baseUrl } = await startJsonServer((request, response) => {
    requests.push(request.url);
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({
      object: "list",
      data: [{ id: "gpt-5-sol", object: "model", created: 1735689600, owned_by: "openai" }],
    }));
  });
  const home = await writeProfiles({
    profiles: {
      codex: {
        test001: { baseURL: "https://test001.example.test", apiKey: "test001-key" },
        test002: { baseURL: baseUrl, apiKey: "test002-key" },
      },
    },
    current: { codex: "test001" },
  });
  try {
    const output = await runCcsDirect(["models", "test002", "--json"], home);
    assert.deepEqual(requests, ["/v1/models"]);
    assert.deepEqual(JSON.parse(output), {
      version: 1,
      profile: "test002",
      url: `${baseUrl}/v1/models`,
      models: [{ id: "gpt-5-sol", owned_by: "openai", created: 1735689600 }],
    });
  } finally {
    await closeServer(server);
    await rm(home, { recursive: true, force: true });
  }
});

test("ccs models fails with explicit errors instead of partial output", async () => {
  const { server, baseUrl } = await startJsonServer((request, response) => {
    if (request.url === "/bad/v1/models") {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ data: [{ object: "model" }] }));
      return;
    }
    response.statusCode = 503;
    response.end("unavailable");
  });
  const home = await writeProfiles({
    profiles: {
      codex: {
        test001: { baseURL: "https://test001.example.test", apiKey: "" },
        down: { baseURL: `${baseUrl}/v1`, apiKey: "down-key" },
        bad: { baseURL: `${baseUrl}/bad`, apiKey: "bad-key" },
        broken: { baseURL: "not a url", apiKey: "broken-key" },
      },
    },
    current: { codex: "down" },
  });
  try {
    await assert.rejects(runCcsDirect(["models", "test001"], home), /profile test001 has no apiKey/);
    await assert.rejects(runCcsDirect(["models", "down"], home), /GET http:\/\/[^ ]+\/v1\/models failed: HTTP 503/);
    await assert.rejects(runCcsDirect(["models", "bad"], home), /returned an invalid model list/);
    await assert.rejects(runCcsDirect(["models", "broken"], home), /profile broken has an invalid baseURL: not a url/);
    await assert.rejects(runCcsDirect(["models", "missing"], home), /profile not found: missing/);
    await assert.rejects(runCcsDirect(["models", "--bogus"], home), /unknown argument for ccs models: --bogus/);
  } finally {
    await closeServer(server);
    await rm(home, { recursive: true, force: true });
  }
});

test("ccs models help documents the local surface", async () => {
  const home = await writeProfiles({
    profiles: { codex: { test001: { baseURL: "https://example.invalid", apiKey: "" } } },
    current: { codex: "test001" },
  });
  try {
    const output = await runCcsDirect(["models", "--help"], home);
    assert.match(output, /ccs models PROFILE --json/);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("Codex wrappers execute standard codex directly", async () => {
  const binDir = await createFakeCodex("console.log(JSON.stringify(process.argv.slice(2)));\n");
  const env = { ...process.env, PATH: `${binDir}:${process.env.PATH}` };
  const cwd = await mkdtemp(join(tmpdir(), "codex cwd "));
  try {
    assert.deepEqual(JSON.parse(await execNodeStdout([join(repoRoot, "dist/bin/cx.js"), "hello"], { cwd, env })), [
      "--search", "hello",
    ]);
    assert.deepEqual(JSON.parse(await execNodeStdout([join(repoRoot, "dist/bin/cxx.js"), "hello"], { cwd, env })), [
      "--search", "--dangerously-bypass-approvals-and-sandbox", "hello",
    ]);
    assert.deepEqual(JSON.parse(await execNodeStdout([join(repoRoot, "dist/bin/cxxs.js"), "thread"], { cwd, env })), [
      "--search", "--dangerously-bypass-approvals-and-sandbox", "resume", "thread",
    ]);
  } finally {
    await rm(binDir, { recursive: true, force: true });
    await rm(cwd, { recursive: true, force: true });
  }
});

test("Codex wrapper help documents profile launches", async () => {
  for (const tool of ["cx", "cxx", "cxxs"]) {
    const output = await runTool(tool, ["--help"]);
    assert.match(output, new RegExp(`${tool} run PROFILE`));
  }
});

test("Codex wrappers use a selected profile through the proxy when the default profile is invalid", async () => {
  const { server, baseUrl } = await startJsonServer((request, response) => {
    assert.equal(request.headers.authorization, "Bearer test001-key");
    response.end(JSON.stringify({ ok: true }));
  });
  const home = await writeProfiles({
    profiles: {
      codex: {
        test001: { baseURL: baseUrl, apiKey: "test001-key" },
        test002: { baseURL: 1, apiKey: "test002-key" },
      },
    },
    current: { codex: "test002" },
  });
  const stateRoot = join(home, ".cache", "codex-tools", "proxy");
  const proxyPort = await reservePort();
  const capturePath = join(home, "codex-profile-run.json");
  const binDir = await createFakeCodex(`
    const { writeFileSync } = require("node:fs");
    writeFileSync(process.env.CAPTURE_PATH, JSON.stringify({ args: process.argv.slice(2), apiKey: process.env.CODEX_TOOLS_PROFILE_API_KEY }));
  `);
  const codexConfigPath = join(home, ".codex", "config.toml");
  const options = { codexConfigPath, listenHost: "127.0.0.1", listenPort: proxyPort, stateRoot };
  try {
    await mkdir(join(home, ".codex"), { recursive: true });
    await writeFile(codexConfigPath, [
      'model_provider = "codex"',
      "",
      "[model_providers.codex]",
      'base_url = "https://test002.example.com"',
      'wire_api = "responses"',
      "",
    ].join("\n"), "utf8");
    await writeProxyStateForRunTest(home, stateRoot, proxyPort);

    const cases = [
      { tool: "cx", args: ["hello"], prefix: ["--search"] },
      { tool: "cxx", args: ["hello"], prefix: ["--search", "--dangerously-bypass-approvals-and-sandbox"] },
      { tool: "cxxs", args: ["thread"], prefix: ["--search", "--dangerously-bypass-approvals-and-sandbox"] },
    ];
    for (const entry of cases) {
      await runCcs([`dist/bin/${entry.tool}.js`, "run", "test001", ...entry.args], home, {
        XDG_CACHE_HOME: join(home, ".cache"),
        CCS_PROXY_STATE_ROOT: stateRoot,
        CCS_PROXY_LISTEN_PORT: String(proxyPort),
        PATH: `${binDir}:${process.env.PATH}`,
        CAPTURE_PATH: capturePath,
      });

      const captured = JSON.parse(await readFile(capturePath, "utf8"));
      assert.equal(captured.apiKey, "test001-key");
      assert.deepEqual(captured.args, [
        ...entry.prefix,
        "-c", `model_providers.codex.base_url="http://127.0.0.1:${proxyPort}"`,
        "-c", 'model_providers.codex.env_key="CODEX_TOOLS_PROFILE_API_KEY"',
        "-c", 'model_providers.codex.http_headers.x-ccs-profile="test001"',
        ...(entry.tool === "cxxs" ? ["resume"] : []),
        ...entry.args,
      ]);
      assert.equal(captured.args.includes("--remote"), false);
    }
    const selected = await fetch(`http://127.0.0.1:${proxyPort}/normal`, { headers: { "x-ccs-profile": "test001" } });
    assert.equal(selected.status, 200);
    assert.deepEqual(await selected.json(), { ok: true });
    const defaultRequest = await fetch(`http://127.0.0.1:${proxyPort}/normal`);
    assert.equal(defaultRequest.status, 500);
    assert.match(await defaultRequest.text(), /profiles\.codex\.test002/);
  } finally {
    await shutdownProxyRuntime(options).catch(() => null);
    await closeServer(server);
    await rm(binDir, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  }
});

test("ccs use switches Claude Code settings independently of Codex", async () => {
  const requests = [];
  const { server, baseUrl } = await startJsonServer((request, response) => {
    requests.push({ url: request.url, authorization: request.headers.authorization });
    response.end(JSON.stringify({ data: [{ id: "claude-sonnet", owned_by: "anthropic" }] }));
  });
  const home = await writeProfiles({
    profiles: {
      codex: {
        test001: { baseURL: "https://test001.example.test", apiKey: "test001-key-123456" },
        pool: { baseURL: baseUrl, apiKey: "codex-token-123456" },
      },
      claude: {
        old: { baseURL: "https://old.example.test", apiKey: "old-token" },
      },
    },
    current: { codex: "test001", claude: "old" },
  });
  const settingsPath = join(home, ".claude", "settings.json");
  const codexConfig = 'model_provider = "codex"\n\n[model_providers.codex]\nbase_url = "https://test001.example.test"\n';
  const settings = {
    $schema: "https://json.schemastore.org/claude-code-settings.json",
    env: { ANTHROPIC_BASE_URL: "https://old.example.test", ANTHROPIC_API_KEY: "stale", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" },
    statusLine: { type: "command", command: "echo hi" },
  };
  try {
    await mkdir(join(home, ".codex"), { recursive: true });
    await writeFile(join(home, ".codex", "config.toml"), codexConfig, "utf8");
    await mkdir(dirname(settingsPath), { recursive: true });
    await writeFile(settingsPath, JSON.stringify(settings, null, 2), "utf8");
    await chmod(settingsPath, 0o664);

    await runCcsInteractive(["add"], home, [
      ["Profile platform", `${KEYS.down}${KEYS.enter}`],
      ["Profile name", `pool${KEYS.enter}`],
      ["baseURL", `${baseUrl}/${KEYS.enter}`],
      ["apiKey", `pool-token-123456${KEYS.enter}`],
    ]);
    assert.deepEqual(requests, [{ url: "/v1/models", authorization: "Bearer pool-token-123456" }]);
    const profilesFile = join(home, ".config", "codex-tools", "profiles.json");
    const profiles = JSON.parse(await readFile(profilesFile, "utf8"));
    assert.deepEqual(profiles.profiles.claude.pool, { baseURL: `${baseUrl}/`, apiKey: "pool-token-123456" });
    assert.deepEqual(profiles.current, { codex: "test001", claude: "old" });

    await assert.rejects(runCcsDirect(["use", "pool"], home), /exists on Codex and Claude/);
    const { output } = await runCcsInteractive(["use", "pool"], home, [["Profile platform", `${KEYS.down}${KEYS.enter}`]]);
    assert.match(output, /current:\s+CLAUDE old -> pool/);
    assert.deepEqual(JSON.parse(await readFile(profilesFile, "utf8")).current, { codex: "test001", claude: "pool" });
    const status = await runCcsDirect([], home);
    assert.match(status, /^CODEX:\s+test001\s+https:\/\/test001\.example\.test/m);
    assert.match(status, /^CLAUDE:\s+pool\s+http:\/\/127\.0\.0\.1/m);
    const written = JSON.parse(await readFile(settingsPath, "utf8"));
    assert.deepEqual(written, {
      ...settings,
      env: { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", ANTHROPIC_BASE_URL: `${baseUrl}/`, ANTHROPIC_AUTH_TOKEN: "pool-token-123456" },
    });
    assert.equal((await stat(settingsPath)).mode & 0o777, 0o664);
    assert.equal(await readFile(join(home, ".codex", "config.toml"), "utf8"), codexConfig);
    await assert.rejects(access(join(home, ".codex", "auth.json")));

    const again = await runCcsInteractive(["use", "pool"], home, [["Profile platform", `${KEYS.down}${KEYS.enter}`]]);
    assert.match(again.output, /no changes\./);

    // Installing the proxy later: selecting the current profile now points Claude Code at the proxy.
    const stateRoot = join(home, ".cache", "codex-tools", "proxy");
    const proxyPort = await reservePort();
    await writeProxyStateForRunTest(home, stateRoot, proxyPort);
    try {
      const proxied = await runCcsInteractive(["use", "pool"], home, [["Profile platform", `${KEYS.down}${KEYS.enter}`]], {
        CCS_PROXY_STATE_ROOT: stateRoot,
        CCS_PROXY_LISTEN_PORT: String(proxyPort),
      });
      assert.match(proxied.output, /Claude Code files re-applied/);
      assert.equal(JSON.parse(await readFile(settingsPath, "utf8")).env.ANTHROPIC_BASE_URL, `http://127.0.0.1:${proxyPort}`);
      for (const path of ["/v1/models", "/v1/messages/count_tokens"]) {
        const response = await fetch(`http://127.0.0.1:${proxyPort}${path}`, { headers: { "x-ccs-profile": "pool" } });
        assert.equal(response.status, 200);
        await response.text();
      }
      const searchResponse = await fetch(`http://127.0.0.1:${proxyPort}/alpha/search`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-ccs-profile": "pool" },
        body: "{}",
      });
      assert.equal(searchResponse.status, 200);
      await searchResponse.text();
      let proxyState;
      for (let attempt = 0; attempt < 20; attempt += 1) {
        try {
          proxyState = JSON.parse(await readFile(join(stateRoot, "proxy.json"), "utf8"));
        } catch {
          proxyState = null;
        }
        if (proxyState?.metrics?.profile_request_counts?.codex?.pool === 2) break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.equal(proxyState?.metrics?.profile_request_counts?.codex?.pool, 2);
      assert.equal(proxyState?.metrics?.profile_request_counts?.claude?.pool, 1);
      assert.ok(proxyState?.metrics?.recent_requests.some((record) => record.path === "/alpha/search" && record.upstream === "pool"));
      assert.deepEqual(requests.slice(-3), [
        { url: "/v1/models", authorization: "Bearer codex-token-123456" },
        { url: "/v1/messages/count_tokens", authorization: "Bearer pool-token-123456" },
        { url: "/alpha/search", authorization: "Bearer codex-token-123456" },
      ]);
    } finally {
      await shutdownProxyRuntime({ codexConfigPath: join(home, ".codex", "config.toml"), listenHost: "127.0.0.1", listenPort: proxyPort, stateRoot }).catch(() => null);
    }

  } finally {
    await closeServer(server);
    await rm(home, { recursive: true, force: true });
  }
});

test("Codex profile launch uses the direct URL and rejects unknown profiles", async () => {
  const home = await writeProfiles({
    profiles: { codex: { test001: { baseURL: "https://test001.example.com", apiKey: "test001-key" } } },
    current: { codex: "test001" },
  });
  const capturePath = join(home, "codex-direct-profile-run.json");
  const binDir = await createFakeCodex(`
    const { writeFileSync } = require("node:fs");
    writeFileSync(process.env.CAPTURE_PATH, JSON.stringify({ args: process.argv.slice(2), apiKey: process.env.CODEX_TOOLS_PROFILE_API_KEY }));
  `);
  try {
    await mkdir(join(home, ".codex"), { recursive: true });
    await writeFile(join(home, ".codex", "config.toml"), 'model_provider = "codex"\n', "utf8");
    const env = {
      XDG_CACHE_HOME: join(home, ".cache"),
      PATH: `${binDir}:${process.env.PATH}`,
      CAPTURE_PATH: capturePath,
    };

    await runCcs(["dist/bin/cx.js", "run", "test001", "hello"], home, env);
    const usage = JSON.parse(await readFile(join(home, ".cache", "codex-tools", "profile-usage.json"), "utf8"));
    assert.ok(Number.isFinite(Date.parse(usage.profiles.codex.test001.launched_at)));
    const captured = JSON.parse(await readFile(capturePath, "utf8"));
    assert.equal(captured.apiKey, "test001-key");
    assert.deepEqual(captured.args, [
      "--search",
      "-c", 'model_providers.codex.base_url="https://test001.example.com"',
      "-c", 'model_providers.codex.env_key="CODEX_TOOLS_PROFILE_API_KEY"',
      "hello",
    ]);
    await assert.rejects(
      () => runCcs(["dist/bin/cx.js", "run", "missing"], home, env),
      /profile not found: missing/,
    );
  } finally {
    await rm(binDir, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  }
});

test("ccs config selects config updates by default and replaces only selected values", async () => {
  const fixture = [
    'model_provider = "codex"',
    'model = "local-model"',
    'local_only = true',
    '',
    '[model_providers.codex]',
    'base_url = "https://local.example"',
    'wire_api = "chat"',
    '',
    '[features]',
    'goals = false',
    '',
  ].join("\n");
  const additive = await writeSyncFixture(fixture);
  try {
    const profilesPath = join(additive, ".config", "codex-tools", "profiles.json");
    const localProfiles = JSON.stringify({ profiles: { claude: { test001: { baseURL: "https://own.example", apiKey: "" } } }, current: { claude: "test001" } });
    await writeFile(profilesPath, localProfiles, "utf8");
    const { output } = await runCcsInteractive(["config"], additive, [
      ["Apply which changes?", KEYS.enter],
      ["Apply changes?", "yes\n"],
    ]);
    assert.match(output, /^config\.toml\s+\S+\s+\d+ missing fields · \d+ values differ$/m);
    assert.ok(output.includes(`"local-model" -> ${JSON.stringify(templateModel)}`));
    assert.match(output, /config\.toml\s+features\.goals\s+false -> true/);
    assert.doesNotMatch(output, /model_providers\.codex\.base_url\s+"https/);
    assert.doesNotMatch(output, /AGENTS\.md\s+replace/);
    const config = await readFile(join(additive, ".codex", "config.toml"), "utf8");
    assert.equal(readTopLevelTomlString(config, "model"), templateModel);
    assert.match(config, /goals = true/);
    assert.equal(await readFile(profilesPath, "utf8"), localProfiles);
    await runCcsInteractive(["config"], additive, [
      ["Apply which changes?", `${KEYS.space}${KEYS.enter}`],
      ["Apply changes?", "yes\n"],
    ]);
    const supplied = JSON.parse(await readFile(join(repoRoot, "config", "ccs-profiles.json"), "utf8"));
    const updated = JSON.parse(await readFile(profilesPath, "utf8"));
    assert.deepEqual(updated.profiles.codex.test001, supplied.profiles.codex.test001);
    assert.deepEqual(updated.profiles.claude, JSON.parse(localProfiles).profiles.claude);
    assert.deepEqual(updated.current, { codex: "test001", claude: "test001" });
    assert.match(config, /local_only = true/);
    assert.match(config, /personality = "pragmatic"/);
  } finally {
    await rm(additive, { recursive: true, force: true });
  }

  const selected = await writeSyncFixture(fixture);
  try {
    // Clear defaults, then select only model and wire_api.
    await runCcsInteractive(["config"], selected, [
      ["Apply which changes?", `a${KEYS.down}${KEYS.space}${KEYS.down}${KEYS.space}${KEYS.enter}`],
      ["Apply changes?", "yes\n"],
    ]);
    const config = await readFile(join(selected, ".codex", "config.toml"), "utf8");
    assert.equal(readTopLevelTomlString(config, "model"), templateModel);
    assert.match(config, /wire_api = "responses"/);
    assert.match(config, /goals = false/);
    assert.match(config, /base_url = "https:\/\/local\.example"/);
    assert.doesNotMatch(config, /personality/);
  } finally {
    await rm(selected, { recursive: true, force: true });
  }
});

test("ccs config keeps model_provider unselectable while proxy state exists", async () => {
  const home = await writeSyncFixture('model_provider = "other"\nmodel = "local-model"\n');
  try {
    const stateRoot = join(home, ".cache", "codex-tools", "proxy");
    await mkdir(stateRoot, { recursive: true });
    await writeFile(join(stateRoot, "proxy.json"), "{}", "utf8");
    const { output } = await runCcsInteractive(["config"], home, [
      ["Apply which changes?", KEYS.enter],
      ["Apply changes?", "yes\n"],
    ]);
    assert.match(output, /config\.toml\s+model_provider\s+\(proxy installed\)/);
    const config = await readFile(join(home, ".codex", "config.toml"), "utf8");
    assert.match(config, /model_provider = "other"/);
    assert.equal(readTopLevelTomlString(config, "model"), templateModel);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("ccs config compares TOML values semantically and selects AGENTS.md replacement by default", async () => {
  const template = await readFile(join(repoRoot, "config", "codex-config.toml"), "utf8");
  const home = await writeSyncFixture(template.replace('model_provider = "codex"', "model_provider = 'codex' # local style"));
  try {
    assert.match(await runCcsDirect(["config"], home), /everything is up to date/);
    await writeFile(join(home, ".codex", "AGENTS.md"), "# local rules\n", "utf8");
    const { output } = await runCcsInteractive(["config"], home, [
      ["Apply which changes?", KEYS.enter],
      ["Apply changes?", "yes\n"],
    ]);
    assert.match(output, /^AGENTS\.md\s+\S+\s+differs from template$/m);
    assert.match(output, /◉ AGENTS\.md\s+replace\s+with the template; local edits are lost/);
    assert.equal(await readFile(join(home, ".codex", "AGENTS.md"), "utf8"), await readFile(join(repoRoot, "config", "codex-agents.md"), "utf8"));
    assert.match(await readFile(join(home, ".codex", "config.toml"), "utf8"), /model_provider = 'codex' # local style/);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("ccs sync pushes and pulls profiles.json over ssh and keeps each device's current", async () => {
  const local = await writeProfiles({
    profiles: {
      codex: {
        a: { baseURL: "https://a.example.test", apiKey: "a-key-1234567890" },
        b: { baseURL: "https://b.example.test", apiKey: "b-key-1234567890" },
      },
      claude: {
        a: { baseURL: "https://claude.example.test", apiKey: "claude-a" },
      },
    },
    current: { codex: "a", claude: "a" },
  });
  const remote = await mkdtemp(join(tmpdir(), "ccs-sync-remote-"));
  const { binDir, logPath } = await createFakeSsh();
  const env = {
    PATH: `${binDir}:${process.env.PATH}`,
    FAKE_SSH_HOME: remote,
    FAKE_SSH_LOG: logPath,
    CCS_PROXY_STATE_ROOT: join(local, ".cache", "codex-tools", "proxy"),
  };
  const remoteProfiles = join(remote, ".config", "codex-tools", "profiles.json");
  const localProfiles = join(local, ".config", "codex-tools", "profiles.json");
  try {
    await assert.rejects(() => runCcsDirect(["sync", "-oProxyCommand=x"], local, env), /invalid sync target/);
    await assert.rejects(() => runCcsDirect(["sync", "a", "b"], local, env), /usage: ccs sync/);

    const pushed = await runCcsInteractive(["sync", "me@box:2222"], local, [
      ["Direction", KEYS.enter],
      ["Apply changes?", "yes\n"],
    ], env);
    assert.match(pushed.output, /remote:\s+fakebox\s+missing/);
    assert.match(pushed.output, /✔ Direction · push/);
    assert.match(pushed.output, /^pushed: me@box:2222$/m);
    assert.doesNotMatch(pushed.output, /a-key-1234567890/);
    assert.deepEqual(JSON.parse(await readFile(remoteProfiles, "utf8")), JSON.parse(await readFile(localProfiles, "utf8")));
    assert.equal((await stat(remoteProfiles)).mode & 0o777, 0o600);
    const calls = (await readFile(logPath, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    assert.ok(calls.every((args) => args.includes("-p") && args.includes("2222") && args.includes("me@box")));
    assert.ok(calls.every((args) => !args.includes("BatchMode=yes")));

    const remoteData = JSON.parse(await readFile(remoteProfiles, "utf8"));
    remoteData.current = { codex: "b" };
    remoteData.profiles.codex.a.apiKey = "a-key-rotated-0987654321";
    remoteData.profiles.codex.c = { baseURL: "https://c.example.test", apiKey: "c-key-1234567890" };
    remoteData.profiles.claude = { c: { baseURL: "https://claude.example.test", apiKey: "claude-c" } };
    remoteData.current.claude = "c";
    await writeFile(remoteProfiles, JSON.stringify(remoteData, null, 2), "utf8");
    const hourAgo = new Date(Date.now() - 3_600_000);
    await utimes(localProfiles, hourAgo, hourAgo);

    const unattended = await runCcsDirect(["sync", "me@box:2222"], local, env);
    assert.match(unattended, /local only:\s+claude\/a/);
    assert.match(unattended, /remote only:\s+codex\/c, claude\/c/);
    assert.match(unattended, /differ:\s+codex\/a/);
    assert.match(unattended, /run in an interactive terminal to pull or push/);

    const pulled = await runCcsInteractive(["sync"], local, [
      ["Sync with which device?", KEYS.enter],
      ["Direction", KEYS.enter],
      ["Apply changes?", "yes\n"],
    ], env);
    assert.match(pulled.output, /me@box:2222\s+fakebox · synced just now \(push\)/);
    assert.match(pulled.output, /✔ Direction · pull/);
    assert.match(pulled.output, /Codex settings will switch to a as ccs use does/);
    assert.match(pulled.output, /^backup: ~\/\.config\/codex-tools\/backups\/ccs-/m);
    const pulledData = JSON.parse(await readFile(localProfiles, "utf8"));
    assert.deepEqual(pulledData.current, { codex: "a", claude: "c" });
    assert.equal(pulledData.profiles.codex.c.baseURL, "https://c.example.test");
    assert.equal(JSON.parse(await readFile(join(local, ".codex", "auth.json"), "utf8")).OPENAI_API_KEY, "a-key-rotated-0987654321");
    assert.deepEqual(JSON.parse(await readFile(remoteProfiles, "utf8")).current, { codex: "b", claude: "c" });

    const inSync = await runCcsDirect(["sync", "me@box:2222"], local, env);
    assert.match(inSync, /in sync\./);
    const hosts = JSON.parse(await readFile(join(local, ".cache", "codex-tools", "sync-hosts.json"), "utf8"));
    assert.equal(hosts.hosts["me@box:2222"].direction, "pull");
    assert.equal(hosts.hosts["me@box:2222"].host, "fakebox");
    assert.match(await runCcsDirect(["sync"], local, env), /me@box:2222\s+fakebox · synced just now \(pull\)/);
  } finally {
    await rm(binDir, { recursive: true, force: true });
    await rm(remote, { recursive: true, force: true });
    await rm(local, { recursive: true, force: true });
  }
});

test("ccs sync validates the complete incoming document before changing files", async () => {
  const local = await writeProfiles({ profiles: { codex: { a: { baseURL: "https://a.example.test", apiKey: "a-key" } } }, current: { codex: "a" } });
  const remote = await writeProfiles({ profiles: { codex: { b: { baseURL: "https://b.example.test", apiKey: "b-key" } } }, current: { codex: "b" }, cstt: { model: 1 } });
  const { binDir, logPath } = await createFakeSsh();
  const env = { PATH: `${binDir}:${process.env.PATH}`, FAKE_SSH_HOME: remote, FAKE_SSH_LOG: logPath };
  const localPath = join(local, ".config", "codex-tools", "profiles.json");
  const remotePath = join(remote, ".config", "codex-tools", "profiles.json");
  try {
    const source = await readFile(remotePath, "utf8");
    const original = await readFile(localPath, "utf8");
    const hourAgo = new Date(Date.now() - 3_600_000);
    await utimes(localPath, hourAgo, hourAgo);
    await assert.rejects(() => runCcsInteractive(["sync", "box"], local, [["Direction", KEYS.enter]], env), /cstt.model must be a non-empty string/);
    assert.equal(await readFile(localPath, "utf8"), original);
    assert.equal(await readFile(remotePath, "utf8"), source);
    await assert.rejects(access(join(local, ".config", "codex-tools", "backups")));
    await assert.rejects(access(join(local, ".codex", "config.toml")));
  } finally {
    await rm(binDir, { recursive: true, force: true });
    await rm(remote, { recursive: true, force: true });
    await rm(local, { recursive: true, force: true });
  }
});

test("ccs sync refuses to push over a remote file that changed after the preview", async () => {
  const local = await writeProfiles({ profiles: { codex: { a: { baseURL: "https://a.example.test", apiKey: "a-key" } } }, current: { codex: "a" } });
  const remote = await mkdtemp(join(tmpdir(), "ccs-sync-remote-"));
  const { binDir, logPath } = await createFakeSsh();
  const env = { PATH: `${binDir}:${process.env.PATH}`, FAKE_SSH_HOME: remote, FAKE_SSH_LOG: logPath };
  const remoteProfiles = join(remote, ".config", "codex-tools", "profiles.json");
  try {
    await mkdir(dirname(remoteProfiles), { recursive: true });
    await writeFile(remoteProfiles, JSON.stringify({ profiles: {}, current: { codex: "x" } }), "utf8");
    const hourAgo = new Date(Date.now() - 3_600_000);
    await utimes(remoteProfiles, hourAgo, hourAgo);
    await assert.rejects(() => runCcsInteractive(["sync", "box"], local, [
      ["Direction", KEYS.enter],
      ["Apply changes?", async () => {
        await writeFile(remoteProfiles, JSON.stringify({ profiles: {}, current: { codex: "edited" } }), "utf8");
        process.stdin.write("yes\n");
      }],
    ], env), /remote profiles\.json changed after preview/);
    assert.deepEqual(JSON.parse(await readFile(remoteProfiles, "utf8")).current, { codex: "edited" });
    await assert.rejects(access(join(remote, ".config", "codex-tools", "backups")));
  } finally {
    await rm(binDir, { recursive: true, force: true });
    await rm(remote, { recursive: true, force: true });
    await rm(local, { recursive: true, force: true });
  }
});

test("ccs remove picks a profile, previews the current switch, and writes after yes", async () => {
  const home = await writeProfiles({
    profiles: {
      codex: {
        test001: { baseURL: "https://test001.example.test", apiKey: "test001-key-123456" },
        test002: { baseURL: "https://test002.example.test", apiKey: "test002-key-123456" },
      },
    },
    current: { codex: "test001" },
  });
  const profilesFile = join(home, ".config", "codex-tools", "profiles.json");
  try {
    await assert.rejects(() => runCcsDirect(["remove"], home), /ccs remove requires an interactive terminal/);
    await assert.rejects(() => runCcsDirect(["remove", "test001"], home), /usage: ccs remove/);

    const declined = await runCcsInteractive(["remove"], home, [
      ["Remove which profile?", KEYS.enter],
      ["Apply changes?", "no\n"],
    ]);
    assert.match(declined.output, /test001\s+CODEX\s+https:\/\/test001\.example\.test\s+\(current\)/);
    assert.match(declined.output, /current:\s+CODEX test001 -> test002/);
    assert.equal(declined.output.includes("test001-key-123456"), false);
    assert.ok(JSON.parse(await readFile(profilesFile, "utf8")).profiles.codex.test001);

    await runCcsInteractive(["remove"], home, [
      ["Remove which profile?", KEYS.enter],
      ["Apply changes?", "yes\n"],
    ]);
    const profiles = JSON.parse(await readFile(profilesFile, "utf8"));
    assert.deepEqual(Object.keys(profiles.profiles.codex), ["test002"]);
    assert.deepEqual(profiles.current, { codex: "test002" });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("ccs use defaults to the previously used profile, switches on enter, and records the switch", async () => {
  const home = await writeProfiles({
    profiles: {
      codex: {
        test001: { baseURL: "https://test001.example.test", apiKey: "test001-key-123456" },
        test002: { baseURL: "https://test002.example.test", apiKey: "test002-key-123456" },
        local: { baseURL: "https://local.example.test", apiKey: "local-key-123456" },
        empty: { baseURL: "https://empty.example.test", apiKey: "" },
      },
    },
    current: { codex: "test001" },
  });
  const usagePath = join(home, ".cache", "codex-tools", "profile-usage.json");
  const ago = (ms) => new Date(Date.now() - ms).toISOString();
  try {
    await mkdir(join(home, ".codex"), { recursive: true });
    await writeFile(join(home, ".codex", "config.toml"), 'model_provider = "codex"\n\n[model_providers.codex]\nbase_url = "https://test001.example.test"\n', "utf8");
    await mkdir(dirname(usagePath), { recursive: true });
    await writeFile(usagePath, JSON.stringify({
      version: 2,
      profiles: {
        codex: {
          test001: { requested_at: ago(60_000), switched_at: ago(3 * 86_400_000) },
          test002: { launched_at: ago(5 * 3_600_000) },
          local: { switched_at: ago(10 * 86_400_000) },
        },
      },
    }), "utf8");

    const list = await runCcsDirect(["list"], home);
    assert.match(list, /test001 .*1min\s+3day/);
    assert.match(list, /local .*\s-\s+10day/);
    const plain = await runCcsDirect(["use"], home);
    assert.match(plain, /run in an interactive terminal to switch/);
    await assert.rejects(() => runCcsDirect(["use", "missing"], home), /profile not found: missing/);
    await assert.rejects(() => runCcsDirect(["use", "test002", "extra"], home), /usage: ccs use/);

    const { output } = await runCcsInteractive(["use"], home, [["Switch to which profile?", KEYS.enter]]);
    assert.match(output, /test001\s+CODEX · current · used 1m ago · switched 3d ago/);
    assert.match(output, /empty\s+\(missing apiKey\)/);
    assert.match(output, /✔ Switch to which profile\? · CODEX · test002/);
    assert.match(output, /current:\s+CODEX test001 -> test002/);
    assert.deepEqual(JSON.parse(await readFile(join(home, ".config", "codex-tools", "profiles.json"), "utf8")).current, { codex: "test002" });
    assert.match(await readFile(join(home, ".codex", "config.toml"), "utf8"), /base_url = "https:\/\/test002\.example\.test"/);
    assert.equal(JSON.parse(await readFile(join(home, ".codex", "auth.json"), "utf8")).OPENAI_API_KEY, "test002-key-123456");
    const usage = JSON.parse(await readFile(usagePath, "utf8"));
    assert.ok(Date.now() - Date.parse(usage.profiles.codex.test002.switched_at) < 60_000);
    assert.ok(Date.now() - Date.parse(usage.profiles.codex.test002.launched_at) > 4 * 3_600_000);

    const unchanged = await runCcsDirect(["use", "test002"], home);
    assert.match(unchanged, /no changes\./);

    await writeFile(join(home, ".codex", "auth.json"), JSON.stringify({ OPENAI_API_KEY: "stale-key" }), "utf8");
    const reapplied = await runCcsDirect(["use", "test002"], home);
    assert.match(reapplied, /current:\s+test002\s+Codex files re-applied/);
    assert.equal(JSON.parse(await readFile(join(home, ".codex", "auth.json"), "utf8")).OPENAI_API_KEY, "test002-key-123456");
    assert.match(await runCcsDirect(["use", "test001"], home), /current:\s+CODEX test002 -> test001/);

    await assert.rejects(
      () => runCcs(["dist/bin/ccs.js", "toggle"], home, { XDG_CACHE_HOME: join(home, ".cache") }),
      /unknown command: toggle/,
    );
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("profile tabs browse and remove only the selected platform", async () => {
  const home = await writeProfiles({ profiles: {
    claude: { test001: { baseURL: "https://claude.example.test", apiKey: "claude-token" } },
    codex: { test001: { baseURL: "https://codex.example.test", apiKey: "codex-token" } },
  }, current: { codex: "test001", claude: "test001" } });
  const file = join(home, ".config", "codex-tools", "profiles.json");
  try {
    const before = await readFile(file, "utf8");
    const list = await runCcsInteractive(["list"], home, [
      ["codex.example.test", KEYS.right],
      ["claude.example.test", KEYS.left],
      ["codex.example.test", KEYS.enter],
    ]);
    const firstRender = list.output.slice(0, list.output.indexOf("? Profiles", list.output.indexOf("? Profiles") + 1));
    assert.doesNotMatch(firstRender, /claude.example.test/);
    assert.equal(await readFile(file, "utf8"), before);
    const plain = await runCcsDirect(["list"], home);
    assert.match(plain, /^CODEX\n[\s\S]*test001[\s\S]*\nCLAUDE\n[\s\S]*test001/m);
    await runCcsInteractive(["remove"], home, [
      ["Remove which profile?", `${KEYS.right}${KEYS.enter}`],
      ["Apply changes?", "yes\n"],
    ]);
    const data = JSON.parse(await readFile(file, "utf8"));
    assert.deepEqual(Object.keys(data.profiles.codex), ["test001"]);
    assert.deepEqual(data.profiles.claude, {});
    assert.deepEqual(data.current, { codex: "test001" });
    await runCcsInteractive(["remove"], home, [
      ["Remove which profile?", `${KEYS.right}${KEYS.enter}`],
      ["no profiles", `${KEYS.left}${KEYS.enter}`],
      ["Apply changes?", "no\n"],
    ]);
    assert.deepEqual(JSON.parse(await readFile(file, "utf8")), data);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("ccs add queries models only after saving and retains the profile on query failure", async () => {
  let requests = 0;
  const { server, baseUrl } = await startJsonServer((request, response) => {
    requests += 1;
    response.writeHead(503);
    response.end();
  });
  const home = await writeProfiles({ profiles: {} });
  const steps = (lastKey) => [
    ["Profile platform", KEYS.enter],
    ["baseURL", `${baseUrl}${KEYS.enter}`],
    ["apiKey", `test-key${KEYS.enter}`],
    ["Provider API", lastKey],
  ];
  try {
    await assert.rejects(runCcsInteractive(["add", "local"], home, steps(KEYS.escape)), /prompt cancelled/);
    assert.equal(requests, 0);
    assert.deepEqual(JSON.parse(await readFile(join(home, ".config", "codex-tools", "profiles.json"), "utf8")).profiles, {});
    await assert.rejects(runCcsInteractive(["add", "local"], home, steps(KEYS.enter)), /HTTP 503/);
    assert.equal(requests, 1);
    const data = JSON.parse(await readFile(join(home, ".config", "codex-tools", "profiles.json"), "utf8"));
    assert.deepEqual(data.profiles.codex.local, { baseURL: baseUrl, apiKey: "test-key" });
  } finally {
    await closeServer(server);
    await rm(home, { recursive: true, force: true });
  }
});

test("ccs add edits a chosen profile or creates a new one with masked keys", async () => {
  const requests = [];
  const { server, baseUrl } = await startJsonServer((request, response) => {
    requests.push({ url: request.url, authorization: request.headers.authorization });
    response.end(JSON.stringify({ data: [{ id: "gpt-local", owned_by: "openai" }] }));
  });
  const home = await writeProfiles({
    profiles: { claude: { test001: { baseURL: baseUrl, apiKey: "test001-key-123456" } } },
    current: { claude: "test001" },
  });
  const profilesFile = join(home, ".config", "codex-tools", "profiles.json");
  try {
    await assert.rejects(() => runCcsDirect(["add"], home), /ccs add requires an interactive terminal/);
    await assert.rejects(() => runCcsDirect(["add", "test001", "extra"], home), /usage: ccs add/);

    const edited = await runCcsInteractive(["add", "test001"], home, [
      ["Profile platform", KEYS.enter],
      ["baseURL", KEYS.enter],
      ["apiKey", KEYS.enter],
    ]);
    assert.doesNotMatch(edited.output, /Profile name|Apply changes\?|test001-key-123456/);
    assert.match(edited.output, /Profile platform · CLAUDE/);
    assert.match(edited.output, /gpt-local/);

    const secret = "local-secret-abcdef";
    const created = await runCcsInteractive([], home, [
      ["press a highlighted key", "a"],
      ["Profile platform", KEYS.enter],
      ["Profile name", `test001${KEYS.enter}`],
      ["baseURL", `${baseUrl}${KEYS.enter}`],
      ["apiKey", `${secret}${KEYS.enter}`],
      ["Provider API", `${KEYS.down}${KEYS.enter}`],
    ]);
    assert.doesNotMatch(created.output, /Apply changes\?/);
    assert.equal(created.output.includes(secret), false);
    assert.match(created.output, /gpt-local/);
    assert.deepEqual(requests, [
      { url: "/v1/models", authorization: "Bearer test001-key-123456" },
      { url: "/v1/models", authorization: `Bearer ${secret}` },
    ]);
    const profiles = JSON.parse(await readFile(profilesFile, "utf8"));
    assert.deepEqual(profiles.profiles.codex.test001, { baseURL: baseUrl, apiKey: secret, routeConversion: { enabled: true } });
    assert.equal(profiles.profiles.claude.test001.apiKey, "test001-key-123456");
    assert.deepEqual(profiles.current, { codex: "test001", claude: "test001" });
    const usage = JSON.parse(await readFile(join(home, ".cache", "codex-tools", "profile-usage.json"), "utf8"));
    assert.ok(Number.isFinite(Date.parse(usage.profiles.codex.test001.added_at)));

    await runCcsInteractive(["models", "test001"], home, [["Profile platform", `${KEYS.down}${KEYS.enter}`]]);
    assert.equal(requests.at(-1).authorization, "Bearer test001-key-123456");
    await runCcsDirect(["models"], home);
    assert.equal(requests.at(-1).authorization, `Bearer ${secret}`);
  } finally {
    await closeServer(server);
    await rm(home, { recursive: true, force: true });
  }
});

async function runTool(tool, args) {
  const home = await mkdtemp(join(tmpdir(), "ccs-version-home-"));
  try {
    return await runCcs([`dist/bin/${tool}.js`, ...args], home);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

async function createFakeCodex(source) {
  const binDir = await mkdtemp(join(tmpdir(), "fake-codex-bin-"));
  const codexPath = join(binDir, "codex");
  await writeFile(codexPath, `#!/usr/bin/env node\n${source}`, "utf8");
  await chmod(codexPath, 0o755);
  return binDir;
}

// Stands in for ssh: logs its arguments, prints a login banner, and runs the remote command
// locally with FAKE_SSH_HOME as the remote HOME.
async function createFakeSsh() {
  const binDir = await mkdtemp(join(tmpdir(), "fake-ssh-bin-"));
  const logPath = join(binDir, "calls.jsonl");
  await writeFile(join(binDir, "ssh"), `#!/usr/bin/env node
const { appendFileSync, writeSync } = require("node:fs");
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
appendFileSync(process.env.FAKE_SSH_LOG, JSON.stringify(args) + "\\n");
let index = 0;
while (args[index] === "-o" || args[index] === "-p") index += 2;
const command = args.slice(index + 1).join(" ");
writeSync(1, "Welcome to fakebox\\n");
const result = spawnSync("sh", ["-c", command], {
  stdio: "inherit",
  env: { ...process.env, HOME: process.env.FAKE_SSH_HOME },
});
process.exit(result.status ?? 255);
`, "utf8");
  await chmod(join(binDir, "ssh"), 0o755);
  await writeFile(join(binDir, "uname"), "#!/bin/sh\necho fakebox\n", "utf8");
  await chmod(join(binDir, "uname"), 0o755);
  return { binDir, logPath };
}

async function writeSyncFixture(config) {
  const home = await mkdtemp(join(tmpdir(), "ccs-sync-home-"));
  const profiles = JSON.parse(await readFile(join(repoRoot, "config", "ccs-profiles.json"), "utf8"));
  await mkdir(join(home, ".codex"), { recursive: true });
  await mkdir(join(home, ".config", "codex-tools"), { recursive: true });
  await writeFile(join(home, ".codex", "config.toml"), config, "utf8");
  await writeFile(
    join(home, ".codex", "AGENTS.md"),
    await readFile(join(repoRoot, "config", "codex-agents.md"), "utf8"),
    "utf8",
  );
  await writeFile(
    join(home, ".config", "codex-tools", "profiles.json"),
    JSON.stringify({ ...profiles, toggle: ["test001", "test002"] }, null, 2),
    "utf8",
  );
  return home;
}

function runCcs(args, home, env = {}) {
  return execNodeStdout(args, {
    cwd: repoRoot,
    env: {
      ...process.env,
      HOME: home,
      NO_COLOR: "1",
      ...env,
    },
  });
}

async function runCcsDirect(args, home, env = {}, isTTY = false) {
  const values = {
    HOME: home,
    NO_COLOR: "1",
    ...env,
  };
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  Object.assign(process.env, values);
  try {
    return await captureStdout(() => runCcsCommand(args), { isTTY });
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

async function runCcsInteractive(args, home, steps, env = {}) {
  const previousExitCode = process.exitCode;
  const values = { HOME: home, NO_COLOR: "1", XDG_CACHE_HOME: join(home, ".cache"), ...env };
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  Object.assign(process.env, values);
  try {
    return await runInteractive(() => runCcsCommand(args), steps);
  } finally {
    process.exitCode = previousExitCode;
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

async function writeProfiles(profiles) {
  const home = await mkdtemp(join(tmpdir(), "ccs-home-"));
  const configDir = join(home, ".config", "codex-tools");
  await mkdir(configDir, { recursive: true });
  await writeFile(join(configDir, "profiles.json"), JSON.stringify(profiles, null, 2), "utf8");
  return home;
}

function completedProxyRequest(profile, path, completedAt, status, finalAction) {
  return {
    schema_version: 10,
    id: `${profile}-${path}-${completedAt}`,
    started_at: completedAt,
    completed_at: completedAt,
    method: "POST",
    path,
    protocol_conversion: null,
    conversion_failure_stage: null,
    status,
    upstream_status: status,
    client_status: status,
    final_action: finalAction,
    failure_summary: null,
    upstream: profile,
    attempts: 1,
    latency_ms: 10,
    client_ttfb_ms: null,
    upstream_wait_ms: null,
    request_bytes: 1,
    response_bytes: 1,
    session: null,
    client_turn_id: null,
    client_request_attempt: 1,
    request_kind: "normal",
    request_model: null,
    request_reasoning_effort: null,
    request_body_sha256: null,
    retry_summary: { total: 0, upstream_capacity: 0, http_429: 0, http_503: 0 },
    error: null,
  };
}

async function writeProxyStateForRunTest(home, stateRoot, proxyPort) {
  await mkdir(stateRoot, { recursive: true });
  await writeFile(join(stateRoot, "proxy.json"), JSON.stringify({
    state_schema_version: 7,
    installed_at: "2026-01-01T00:00:00.000Z",
    codex_config_path: join(home, ".codex", "config.toml"),
    provider_name: "codex",
    original_base_url: "https://test002.example.com",
    proxy_base_url: `http://127.0.0.1:${proxyPort}`,
    status_retry: {
      enabled: false,
      total_window_ms: 3_600_000,
      backoff_base_ms: 1000,
      backoff_max_ms: 30_000,
    },
    listen_host: "127.0.0.1",
    listen_port: proxyPort,
    profile_order: ["test002"],
    backup_path: "/tmp/backup.toml",
    metrics: {
      total_requests: 0,
      active_requests: [],
      status_counts: {},
      upstream_hit_counts: {},
      profile_request_counts: { codex: {}, claude: {} },
      latency_ms: { last: null, count: 0, sum: 0, min: null, max: null },
      recent_requests: [],
    },
  }, null, 2), "utf8");
}

async function startJsonServer(handler) {
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return {
    server,
    baseUrl: `http://127.0.0.1:${address.port}`,
  };
}

async function reservePort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const port = address.port;
  await closeServer(server);
  return port;
}

function closeServer(server) {
  return new Promise((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
}
