# ccs

`ccs` switches client applications between provider profiles. Each profile belongs to one platform:

| Platform | Client | Files written by `ccs use` | Proxied paths |
| --- | --- | --- | --- |
| `codex` (default) | Codex CLI | `~/.codex/config.toml` provider `base_url`, `~/.codex/auth.json` | everything except the Claude paths |
| `claude` | Claude Code | `~/.claude/settings.json` `env.ANTHROPIC_BASE_URL` and `env.ANTHROPIC_AUTH_TOKEN` | `/v1/messages`, `/v1/messages/*` |

Profiles are stored under `profiles.codex` and `profiles.claude`. Both platforms can use the same name. The top-level `current` object records the active name for each platform, and switching writes only that client's files.

Terminal output prints platform identifiers in upper case with a fixed color each: `CODEX` green and `CLAUDE` orange. `profiles.json` keeps the lower-case values.

`ccs stats` summarizes the local usage records written by every tool (see [CLI runtime records](./CLI_RUNTIME_RECORDS.md#command-usage-records)): runs, last run, ok/error/cancelled counts, median duration, and shortcut share per command, then how often each interactive prompt was cancelled or answered with its default.

`ccs version` and `ccs -v` print the package version from `package.json`.

Profile config lives at:

```text
~/.config/codex-tools/profiles.json
```

### Configuration errors

Commands validate only the configuration needed by their operation. Invalid
optional defaults produce a warning and use a built-in value for that invocation
when the meaning is clear. Invalid required data fails only the operation that
needs it, with its original diagnostic. Proxy request failures stay within that
request.

Status and lists retain valid results, mark invalid entries, and exit
successfully when they can still provide useful output. Invalid entries are
disabled in selection lists. An explicitly selected valid profile remains usable.

Module edits preserve all unrelated fields and values, including unknown or
invalid settings. Before writing, they validate the edited target and recheck
that configuration values have not changed during editing; writes are atomic,
use `0600`, and are read back for verification. `ccs config` changes to the shared
file and `ccs sync` validate the complete target document before applying changes.

Malformed JSON or a non-object root fails only commands that need the document
and preserves the original file. `help`, `version`, and existing proxy runtime
information remain available; proxy status reports the configuration warning
without hiding runtime state. Editors preview repairs and write only after exact
`yes`. Correcting a field takes effect on its next read.

### Status and commands

Run `ccs` without arguments to print the current profile of each platform (Codex always, Claude Code once a claude profile exists), `user@host`, and a compact two-level command footer:

```text
commands:   version | PROFILE | models | use | list | status | config | sync | add | remove | stats
namespaces: proxy | --help
```

In a terminal, the footer highlights one mnemonic letter per command and waits for a key: `v`ersion, `m`odels, `u`se, `l`ist, s`t`atus, `c`onfig, s`y`nc, `a`dd, `r`emove, `s`tats, `p`roxy, and `h`elp. The key runs that command once and exits; any other key exits. `ccs proxy` works the same way after its snapshot: `w`atch, `c`apture, ca`n`cel, `r`eroute, `s`earch, co`m`pact, con`f`ig, and res`t`art. Each key target is read-only or opens a selection or preview that `Esc` cancels. Without a terminal, the footer is plain text and the command exits immediately.

Supported commands:

```bash
ccs
ccs version
ccs -v
ccs PROFILE
ccs models [PROFILE] [--json]
ccs proxy [--history N] [--view overview|tokens|cost]
ccs proxy watch [--history N] [--view overview|tokens|cost]
ccs proxy reroute
ccs proxy cancel
ccs proxy capture
ccs proxy mode
ccs proxy search
ccs proxy compact
ccs proxy config
ccs proxy install|restart|restore|serve
ccs use [NAME]
ccs list [--full] | l [--full]
ccs status
ccs config
ccs sync [user@host]
ccs add [NAME]
ccs remove
ccs stats
```

`ccs list`, `ccs use` without a name, and `ccs remove` show CODEX / CLAUDE tabs
in a terminal, starting on CODEX. Use Left/Right to switch platform and Up/Down
to move within its profiles. Empty tabs remain available. Enter selects a profile
in `ccs use` and `ccs remove`; `ccs list` Enter closes the read-only browser.
`ccs status` Enter switches to the selected profile. Esc cancels. Non-interactive
`list` and `use` output separate platform groups. `ccs list` prints aligned
columns for current marker, profile, URL, masked key, API conversion, search
result, and added/used/switched times. URLs show only the host by default;
`ccs list --full` shows the complete URL. Interactive profile rows include
column headings and align values to their column widths. Profile list times use
compact values such as `5min` and `3day`, with `-` for missing timestamps.
Profiles sort by USED, SWITCHED, then ADDED, newest first; empty values sort
after timestamps within each field. Interactive tabs show each platform's current
profile, with separate `SEL` focus and `CUR` current-profile columns.

`ccs status` shows `CUR PROFILE USED RECENT TOTAL RESULT WHEN LAST OK SEARCH`:
last use, requests in the proxy's latest 100-record window, cumulative forwarded
requests, latest completed result and age, last successful request age, and the
latest search result. Counts and results are grouped by platform and profile.
`SEARCH` shows `OK`, `UNSUPPORTED` for upstream HTTP 404/405, `ERROR` for other
failures, or `unknown` when no search result is in the window. `ccs list` shows
the same search result in its SEARCH column. A profile without a request result
shows `unknown`; one without a key shows `NO KEY`. This is local historical
status. Opening either list sends no provider requests. Interactive Enter in
`ccs status` switches to the selected profile; non-interactive use only prints
the table. Status output omits URLs, keys, API conversion, and added times,
including after selection.

Schema `6` users can preserve existing request data with the
[one-time schema migration](./CCS_PROXY_SPEC.md#state-schema-upgrade) before
running an installed proxy command. Migrated TOTAL counts start from retained
request history, then accumulate new requests; already trimmed records are
outside that starting total.

`ccs models [PROFILE]` reads the model list from the selected profile's `v1/models` endpoint and prints `model`, `owned_by`, and `created` columns. With no name it uses the current Codex profile. A name shared by both platforms opens a platform prompt and requires a terminal. The request sends the profile API key as `Authorization: Bearer` and resolves the endpoint from its `baseURL`.

- `https://ai.example.com` and `https://ai.example.com/v1` become `https://ai.example.com/v1/models`.
- `https://ai.example.com/api/v1` becomes `https://ai.example.com/api/v1/models`.

`ccs models PROFILE --json` prints `version`, `profile`, `url`, and a `models` array with `id`, `owned_by`, and `created` fields. Network, HTTP, and response-shape failures exit with a nonzero status and a short `GET <url> ...` error instead of a partial list.

Initial profile defaults are stored in this repository:

```text
config/ccs-profiles.json
```

`ccs config` can create a missing `profiles.json` from that template. This example shows both platform groups and an optional proxy route.

```json
{
  "profiles": {
    "codex": {
      "test001": {
        "baseURL": "https://ai.example.com",
        "apiKey": ""
      },
      "test002": {
        "baseURL": "https://codex.example.com",
        "apiKey": ""
      }
    },
    "claude": {
      "test001": {
        "baseURL": "https://claude.example.com",
        "apiKey": ""
      }
    }
  },
  "current": {
    "codex": "test001",
    "claude": "test001"
  },
  "proxy": {
    "search": {
      "enabled": true,
      "profile": "test002"
    }
  },
  "top": {
    "stateUrls": [
      "http://10.126.126.1:8765/ccs/top/state",
      "http://127.0.0.1:8765/ccs/top/state"
    ]
  }
}
```

Set `routeConversion.enabled` to `true` on a Codex profile for a provider that only accepts Chat Completions. The proxy keeps Codex on the Responses API and translates both directions. `ccs`, `ccs list`, and `ccs PROFILE` show the active value. Fill in the API keys manually. The file is written with `0600` permissions.

To upgrade a flat `profiles.json`, back up the file and move each entry into `profiles.codex` or `profiles.claude` according to its former `platform` field. Entries without that field go under `profiles.codex`. Remove the per-entry `platform` field. Keep the other settings and the top-level `current` map. If `current` is still a string, change it to `{ "codex": "NAME" }` using that name. Convert both devices' files before running `ccs sync`.

When proxy mode is installed, run `ccs proxy search` to show alpha-search forwarding and select a Codex provider or `off`. Profiles without a `baseURL` or `apiKey` are shown but cannot be selected. Picking a profile enables forwarding. Choose `off` to disable forwarding while keeping the stored profile. The change is previewed and written after exact `yes`. The example above sends `/alpha/search` and `/v1/alpha/search` to Codex `test002`. An explicit `cx run PROFILE` selection takes priority.

Run `ccs proxy compact` and pick a profile to route standalone `/responses/compact` and `/v1/responses/compact` calls, plus explicitly marked compaction requests, through a dedicated provider; it works like `ccs proxy search`, and `off` disables it. Explicit `run PROFILE` selection takes priority. Native remote-compaction v2 requests with boolean stream: true and a compaction_trigger item anywhere in input[] are also routed and marked [C]. The request model and body stay unchanged. The provider must support the compact API and return compaction items accepted by the main provider; cross-provider interoperability requires verification. Compaction performed inside a normal server response cannot be routed separately.



### Set up and update local files

```bash
ccs config
```

`ccs config` keeps three local files in line with the templates in `config/`:

| File | Template | Missing file | Existing file |
| --- | --- | --- | --- |
| `~/.config/codex-tools/profiles.json` | `ccs-profiles.json` | created | template profiles missing from their platform can be added |
| `~/.codex/config.toml` | `codex-config.toml` | created | missing keys and sections can be added; differing values can be replaced |
| `~/.codex/AGENTS.md` | `codex-agents.md` | created | can be replaced as a whole |

It prints one status line per file, then one checklist of every available change. Changes to `config.toml` (creation, missing fields, and differing values) and `AGENTS.md` (creation or replacement) start checked. Creating `profiles.json` or adding absent template providers starts unchecked and requires an explicit selection. Provider `model_providers.*.base_url` values are never listed, and `model_provider` cannot be selected while proxy state exists. Adding missing fields keeps existing keys, sections, comments, and local-only settings in place.

The selected changes are previewed as a masked diff for each file (green additions and red deletions in color-enabled terminals) and written after exact `yes`. Before writing, existing targets are copied to `~/.config/codex-tools/backups/ccs-YYYYMMDD-HHMMSS-mmm/`; each result is read back and verified. When every file matches its template, it prints `everything is up to date.` Without a terminal, it prints the status only.

When `profiles.json` is created and `~/.codex/config.toml` plus `~/.codex/auth.json` hold a direct provider URL and `OPENAI_API_KEY`, that provider becomes the current profile: a template profile with the same URL and an empty key receives the key, otherwise it is added as `imported`. A local proxy URL is never imported. `ccs config` does not write `auth.json`; `ccs use` does.

### Sync profiles between devices

The [sync redesign plan](./plans/CCS_SYNC.md) specifies the proposed field selection and preview workflow.

```bash
ccs sync
ccs sync user@host
```

`ccs sync` copies `~/.config/codex-tools/profiles.json` between this device and another over the system `ssh`, so authentication follows your keys, agent, `~/.ssh/config`, and known hosts, and password prompts appear in the terminal. The target is `[user@]host[:port]` or an `~/.ssh/config` alias. Without an argument, it lists remembered devices, newest first, plus `+ new device`. The remote device needs a POSIX shell and the same path under its home directory; it does not need `ccs`.

The command shows the profile count, current profiles, and modification time on each device. It lists missing or differing profiles as `platform/NAME` and also shows differing settings such as `proxy`. When the files match, it prints `in sync.` Otherwise choose `pull` (remote replaces local) or `push` (local replaces remote). The newer file's direction is preselected. The masked diff is printed and the file is written after exact `yes`.

Sync replaces the file while keeping the target device's current profile for each platform if the incoming file contains that name on the same platform. Otherwise it uses the incoming current setting. Before writing, the target file is backed up to `backups/ccs-…/profiles.json` on the receiving device. A push writes through a temporary file, refuses to replace a remote file that changed after the preview, and keeps the file at `0600`. A pull reapplies changed active profiles with API keys to their respective clients. After a push that changes the remote current profile, use `ccs use` on that device to reapply it.

Without a terminal, `ccs sync user@host` connects with `BatchMode=yes`, prints the comparison, and writes nothing. Remembered devices live in `~/.cache/codex-tools/sync-hosts.json` (see [CLI runtime records](./CLI_RUNTIME_RECORDS.md#sync-devices)).

Add or update a profile interactively:

```bash
ccs add [NAME]
```

`ccs add` prompts for the platform first. With `NAME` present on exactly one platform, that platform is preselected. Otherwise Codex is preselected. The command uses the supplied name or prompts for one, then asks for the URL and masked API key. When that name already exists on the chosen platform, Enter keeps the existing field values. Codex also prompts for the provider API. Esc cancels before saving. The first profile on a platform becomes its current profile. After the last prompt, the command saves the profile and displays its model list. A model-query error leaves the saved profile in place.

Remove a profile:

```bash
ccs remove
```

`ccs remove` lists profiles with the current one marked, previews the removed profile and any `current` switch, then writes after exact `yes`. `ccs add` and `ccs remove` require an interactive terminal.

Switch the current profile:

```bash
ccs use [NAME]
```

`ccs use NAME` switches directly when the name matches one platform and prompts for a platform when both match. A missing name returns an error. Without a name, `ccs use` lists the profiles and usage times. The Codex tab preselects the most recently active selectable profile other than the current one. A terminal is required for either prompt. Without one, the no-argument command prints the list.

Switching requires an API key and applies immediately. CCS updates that platform's current profile and client settings. For Claude Code it removes `ANTHROPIC_API_KEY` so requests use the Bearer token. Selecting a current profile reapplies it when the client files differ. In proxy mode the client points to the local proxy, which reads the active upstream for each new request. Claude Code reads its settings at startup.

Profile times are stored by platform and name in `~/.cache/codex-tools/profile-usage.json`, outside the device-synced `profiles.json`.

- `added_at`: a new profile was saved by `ccs add`.
- `switched_at`: the profile became current through `ccs use`.
- `launched_at`: `cx run`, `cxx run`, or `cxxs run` started Codex with the profile.
- `requested_at`: the proxy sent a request with the profile, including search, compaction, and pinned `run PROFILE` routing. The proxy writes it at most once per minute per profile.
"Used" is the newer of `launched_at` and `requested_at`. `ccs` shows when the current profile was switched to, and `ccs list` shows added, used, and switched times plus the latest observed search result. `ccs status` uses the profile's last launch/request timestamp for USED and proxy state for counts and results. The file is a display aid: a missing or unreadable file shows no times, and concurrent writers can drop one timestamp update.

Show a profile without switching:

```bash
ccs PROFILE
```

A shared name opens the same platform prompt as `ccs models PROFILE`.

Proxy commands live under `ccs proxy`:

```bash
ccs proxy
ccs proxy --history N
ccs proxy --view overview|tokens|cost
ccs proxy watch
ccs proxy watch --history N
ccs proxy watch --view overview|tokens|cost
ccs proxy reroute
ccs proxy cancel
ccs proxy capture
ccs proxy mode
ccs proxy search
ccs proxy compact
ccs proxy config
ccs proxy install
ccs proxy restart
ccs proxy restore
ccs proxy serve
```

The no-argument proxy snapshot uses the same compact runtime, policy, active, and grouped-history layout as `watch`. Use `ccs proxy --help` for file locations, status options, modes, commands, and configuration syntax.

## Proxy lifecycle

For a first installation, use `ccs` to confirm the active profile and inspect `model_provider` plus `model_providers.<model_provider>.base_url` in `~/.codex/config.toml`. The URL must still be the direct provider URL. Then run:

```bash
ccs proxy
ccs proxy install
ccs proxy
```

`install` previews the config change and writes only after exact `yes` confirmation. A successful install starts with `passthrough` forwarding and status retry disabled. The final `ccs proxy` verifies the active URL, PID, version, protocol, response mode, and retry state. Run `ccs proxy mode` and pick `passthrough` with status retry `on` for transparent forwarding with bounded transient-status retry; pick `recovery` or `intercept` only when response inspection is needed.

For a normal tool update, leave the installed routing and state in place:

1. Update the tool using one of the `Install` procedures above.
2. Run `ccs proxy restart` and confirm it with exact `yes`.
3. Run `ccs proxy` and verify the new PID, current package version, health protocol, and preserved mode/history.

`restart` preserves `config.toml` routing, proxy state, mode, and history. When requests are active, `restart` lists them and asks whether to keep running or force the restart; a forced restart terminates the old proxy and all of its active client connections after exact `yes`. Without a terminal it refuses while requests are active. Proxy shutdown stops accepting new requests, drains active responses, and closes idle keep-alive connections immediately. Running one-shot `ccs proxy` also replaces a healthy runtime automatically when its protocol or package version does not match the current CLI. `ccs proxy watch` only observes state and health, so a long-running watch from an earlier package cannot replace a newer runtime.

`proxy.json` has an explicit state schema version. When an update changes that schema, the next installed proxy command automatically stops the old runtime, preserves local routing and installation metadata, resets policy to safe `passthrough` defaults, clears incompatible request metrics/history, and starts the current runtime when needed. Current-schema corruption remains an explicit error; manual cache-file deletion is not part of the update flow.

Use `ccs proxy restore` when removing the proxy or before a clean reinstall. It restores the active profile URL, stops the runtime, and removes `proxy.json`. Selecting `passthrough` in `ccs proxy mode` instead keeps the local proxy URL and runtime while forwarding responses transparently; status retry `off` disables the independent status-retry policy. When the state file is absent, inspect `~/.codex/config.toml` and restore its provider URL from a known profile or backup before installing again.

Behavior:

- `ccs proxy install` and `ccs proxy restore` semantically modify only `model_providers.<provider>.base_url` in `~/.codex/config.toml`. With a claude current profile they also point `~/.claude/settings.json` `env.ANTHROPIC_BASE_URL` at the proxy (install) or back to that profile's `baseURL` (restore), shown in the same preview. Install points it to `http://127.0.0.1:4610`; restore resolves `profiles.current.codex` and points it to that profile's `baseURL`. Other TOML fields, profiles, authentication, and unrelated config text remain unchanged.
- Writes `~/.codex/auth.json` as `{ "OPENAI_API_KEY": "..." }`.
- `cx run`, `cxx run`, and `cxxs run` set `CODEX_TOOLS_PROFILE_API_KEY` only for the launched `codex` process and pass temporary provider `base_url` and `env_key` overrides. When proxy state exists, they also pass `http_headers.x-ccs-profile=PROFILE`; the proxy validates and uses that profile for the request, then strips the header before forwarding. The commands do not write `config.toml`, `auth.json`, or `profiles.json`.
- `ccs proxy install` requires explicit `model_provider`, its existing `base_url`, a current profile, and absent proxy state. It previews the current and proxy URLs plus backup path, backs up the current config, starts and health-checks the proxy, then changes and verifies that provider's `base_url` is the local proxy URL. If apply fails after routing is written, it restores the preview source, removes proxy state, and keeps the backup. It starts in `passthrough` with status retry disabled.
- `ccs proxy mode` prints the active response mode and independent status-retry state, then asks for the response mode and for status retry `on` or `off`, with the current values selected. Changes are previewed together and require one exact `yes`. `passthrough` forwards responses without inspection. Status retry applies to configured HTTP statuses (default: 429, 503, and transient gateway 520) without changing the response mode; `passthrough` with retry `on` is the transparent-plus-retry combination. Retries continue while the configured total window allows another wait and dispatch. `recovery` enables continuation recovery for eligible streaming Responses guard hits; `intercept` uses ordinary guard retry.
- `ccs proxy config` prints the active status-retry and latency settings, then asks which one to edit. Each value prompt shows the current value; press Enter to keep it. Invalid values are rejected at the prompt. Changes are previewed and written after exact `yes`.
- The status retry policy prompts for the total window, base backoff, and maximum backoff in milliseconds (defaults `3600000`, `1000`, and `30000`; positive timer-range integers with `BASE <= MAX <= WINDOW`), then retryable statuses such as `400,429,502,503`, or `default` for `429,503,520`. Status codes must be integers from 400 through 599 and are sorted and deduplicated.
- Latency deadlines are disabled by default. Choosing `on` prompts for the first-progress timeout, its action (`return_502` or `retry_then_502`, skipped when that timeout is `0`), and the total timeout; at least one timeout must be positive. Choosing `off` disables them.
- `ccs proxy restore` resolves `profiles.current.codex` when preview is built, backs up the current config, changes and verifies only the installed provider's `base_url` to that profile's `baseURL`, stops the proxy, and removes state. Install and restore backups remain available for manual recovery; unrelated config edits, profiles, and authentication stay unchanged.
- `ccs proxy` reads one active upstream for each new request. A validated internal `x-ccs-profile` header from a Codex wrapper `run PROFILE` selects that profile for the request; otherwise the proxy uses `profiles.current`. It removes the internal routing header and overwrites incoming `Authorization`, `api-key`, and `x-api-key` headers with `Authorization: Bearer <selected profile apiKey>`. Long-running ordinary Codex CLI processes therefore keep using the proxy URL after `ccs use`, while explicit profile launches remain pinned to their requested profile.
- A profile can set `routeConversion.enabled` when its provider only supports Chat Completions. `ccs add` prompts for this setting. Codex continues to send `/responses`; the proxy sends `/v1/chat/completions` upstream and returns equivalent Responses JSON or SSE events, including the terminal `response.completed` event.
- When status retry is enabled, configured HTTP error responses (default: 429, 503, and transient gateway 520) are withheld and retried while the configured total window allows another wait and dispatch. In `passthrough + retry`, every non-stream response body up to 1 MiB is checked for the Capacity message, including bodies returned with HTTP `200`; matching responses use the same window and backoff while counting as `upstream_capacity`. Non-matching responses follow the ordinary status rule. The proxy honors `Retry-After` seconds or HTTP dates when they fit the configured window; otherwise it uses full-jitter exponential backoff capped by `backoff_max_ms`. The window starts with the first upstream fetch. Before every retry dispatch, an unpinned request resolves the route again on its platform. Explicit `x-ccs-profile` requests stay pinned. Expiry returns the last original response. An aborted request, premature client socket close, or unfinished response close stops the wait and prevents another upstream attempt. In `passthrough`, final responses remain uninspected.
- After `ccs use`, run `ccs proxy reroute` to preview default-profile requests currently waiting after 429, 503, 520, or a Capacity response. Exact `yes` wakes every still-eligible wait immediately; its next attempt uses the new current profile on the original client connection. Fetching, forwarding, completed, and explicitly pinned requests are excluded. Reroute preserves the original retry deadline and counters.
- Use `ccs proxy cancel` when a Codex UI session has been closed but its request connection is still open. It lists current 429, 503, 520, or Capacity retry waits, lets you select requests with space (`a` selects all), then previews the selection and requires exact `yes`. Cancellation also applies to pinned waits, prevents the next attempt, and records status `499`.
- Use `ccs proxy capture` to save the next complete client-boundary HTTP exchanges. The list starts with `all sessions` (every request through the proxy, including requests without a session) and `next new session` (the first Codex session created after the capture starts, such as a newly opened `cx`), followed by sessions from active and recent requests. New request records display the final eight characters of each session ID, which distinguishes UUIDv7 sessions by their random tail. Select one, enter a request count (default `5`), and the command shows live progress. Press `c` to cancel the capture (already written files are retained) or `q` to leave the view while the capture continues; running `ccs proxy capture` again reopens the view. The view closes by itself when the requested count is reached and prints the result. The selected session suffix binds the first matching full session ID; an ambiguous later match ends the task with an explicit error. Captures start after arming, stop automatically after the requested count, and live under `~/.cache/codex-tools/proxy/captures/` as private metadata plus byte-exact request/response body files. Authentication and cookie headers are redacted; prompt and response bodies are intentionally retained until manually removed. Proxy restart discards an unfinished capture task.
- Upstream HTTP responses are forwarded as received when the active policy accepts them. Upstream `4xx` and `5xx` responses record `failure_summary.type=upstream_error` and render the upstream failure summary in the history `result` column. Summaries include only bounded non-secret `server`, request-id, and `cf-ray` diagnostics; a response-body read failure is labeled `upstream stream terminated`.
- In `recovery` and `intercept`, upstream Capacity bodies retry the same upstream when a non-stream response body contains `Selected model is at capacity. Please try a different model.`, or contains both `selected model is at capacity` and `try a different model` case-insensitively, regardless of status including `200`. `passthrough + retry` applies the same Capacity recognition and uses the independent status-retry window. Plain `429` and `5xx` responses without that text are forwarded as received. Capacity defaults to `retry_then_pass_through`; HTTP 429 defaults to `pass_through` in intervention modes. Capacity, 429, reasoning, and first-progress retries share the three-retry policy budget in intervention modes; transport retry remains independent.
- A retryable Capacity response uses `Retry-After` seconds or HTTP date when present. Values over 60 seconds are not waited; missing or invalid values use bounded jitter. Retry waits stop on client abort or the absolute total deadline.
- Transport-level `TypeError: fetch failed` is retried once in `intercept` and `recovery`. `passthrough` does not retry it. A terminal transport failure returns `502` with error type `upstream_error` and code `upstream_fetch_failed`.
- `ccs proxy` applies the active proxy mode only to `/responses`, `/v1/responses`, `/chat/completions`, and `/v1/chat/completions`. Other upstream API paths are transparently forwarded once and still enter request metrics. When search routing is enabled, `/alpha/search` and `/v1/alpha/search` use its selected profile. Health and reroute endpoints under `/__codex_proxy/*` are local control traffic; unknown local control paths return a local `404 unsupported_proxy_path` that identifies `ccs proxy` as the rejecting component and do not enter request metrics or history.
- In `recovery` and `intercept` modes, the reasoning guard checks JSON responses and SSE `data:` JSON payloads for explicit non-negative integer `reasoning_tokens` values `516`, `1034`, and `1552`. Guard matches retry the same upstream request up to three times, then return `502 reasoning_guard_triggered`.
- In `recovery` mode, streaming Responses requests automatically include `reasoning.encrypted_content` when needed for recovery. If a guarded stream contains encrypted reasoning items, `ccs proxy` first retries with a continuation request. Context compaction requests and `intercept` mode use ordinary guard retry.
- Guard actions are recorded in request history under `guard_actions` and as JSON lines in `~/.cache/codex-tools/proxy/proxy.log`. Each action stores `action`, `upstream`, `attempt`, `status`, `reasoning_tokens`, and `error`; `continuation_recovery` marks a Responses continuation retry.
- `ccs proxy` starts the background proxy when proxy state exists and a current-protocol healthy proxy process is unavailable. If the health endpoint reports a different protocol, it records `ccs_proxy_protocol_restart` with `server_protocol`, `client_protocol`, and `pid` in `proxy.log`, stops that process, and starts the current proxy.
- Proxy runtime files live beside the proxy state under `~/.cache/codex-tools/proxy/`: `proxy.pid` stores the background process id, `proxy-runtime.log` stores recent background stdout/stderr up to 16M, `proxy.log` stores recent guard, unsupported-path, and proxy error events up to 16M, and `proxy-requests.jsonl` stores recent completed model API requests with JSONL-only `attempt_records` and sanitized `request_headers` up to 64M.
- `backups/config-<timestamp>.toml` is a complete `config.toml` snapshot made before install; `backups/config-restore-<timestamp>.toml` is a complete snapshot made before restore. They are archives for manual inspection or recovery, are not automatically selected by `restore`, and are not automatically deleted.
- A newly started proxy process clears persisted `active_requests` before serving traffic, so `active` only shows requests owned by the current proxy process.
- `ccs proxy` without arguments ensures the installed runtime and prints one compact snapshot. `ccs proxy watch` reads state and health without starting, upgrading, or replacing the runtime. Both show mode, last/average latency, status counts, active/non-zero policy details, compact active requests, and grouped history. Healthy output omits URL, PID, version, protocol, file paths, disabled policies, zero policy counters, latency minimum/maximum, and command hints.
- `active` and `history` remain separate. Active rows use `session route state age size`; new session labels show the final eight characters of the session ID. Route combines a six-character provider with an eight-character normalized model, and state carries search (green `[S]`), compaction (green `[C]`), Claude Code (green `[A]`), conversion, or current retry facts. History also marks search requests with a green `[S]`, compaction requests with a green `[C]`, and Claude Code requests with a green `[A]` in `result`, shows each non-empty session once using its newest route context, retains the newest five complete `time status dur. size result` events, then compresses older events to ordered `status/dur.` pairs. Requests without a session remain separate. Equal visible session ids keep the same color across sections, while the first 11 distinct visible ids use different terminal-theme ANSI colors.
- Token and cost columns aggregate every proxy-owned upstream attempt. `input` is uncached input (`input_tokens - cached_input_tokens`), matching the `input$` pricing basis; `cached` reports cached input separately. A token total appears only when every attempt reports the required fields. Cost uses each attempt's exact upstream/request model and response/request/config service tier with local cached prices and profile overrides; it performs no network refresh. Missing facts render as `-`, and cached input above input tokens renders `invalid`.
- `ccs proxy` terminal output displays local file paths under `$HOME` with `~/`.
- `ccs proxy serve` runs the proxy server in the foreground for direct debugging.
- `ccs proxy` forwards request bodies at their original size. Runtime and upstream resources determine practical payload bounds.
- In `recovery` and `intercept`, an enabled latency policy starts the absolute total deadline with the first upstream fetch and spans retries and waits. The first-progress deadline restarts for each real attempt and accepts only non-empty output text, a final answer, or a tool call as progress.
- In `recovery` and `intercept`, SSE inspection is incremental across arbitrary chunks, mixed LF/CR/CRLF delimiters, and a BOM split across chunks. Accepted bytes are forwarded unchanged. A candidate SSE event larger than 1 MiB fails with `response_inspection_limit_exceeded`. `passthrough` does not run this scanner.
- The active section includes current requests during upstream SSE buffering before client headers are written. Streaming byte progress stays in memory and is not periodically written to `proxy.json`; the exact final byte count is persisted when the request completes. Completed, failed, and fully streamed model API responses move to grouped, dim history rows. `proxy.json.metrics.recent_requests` keeps the newest 100 completed model API requests as a compact status snapshot; `proxy-requests.jsonl` keeps bounded completed model API request history in completion order. Default status rendering reads history from `proxy.json`. TTY output uses rows remaining after status, active rows, history group overhead, and the watch footer; non-TTY reads 11 completed records for five complete rows plus compact trend samples. `--history N` selects up to `N` session groups, with each request without a session counting as one group.
- Active and history records use request schema `10`; proxy health uses protocol `10`. State snapshots and JSONL history require the current contract. `retry_summary` separates HTTP 429 and 503 retries, with gateway 520 counted in the existing `http_503` bucket. JSONL `attempt_records` identify each dispatched forwarding attempt and store protocol conversion, actual upstream endpoint, conversion failure stage, status retry triggers, and delays without prompt or response bodies. Capture metadata uses version `2` and records upstream/final status, final action, failure summary, and retry summary alongside byte-exact bodies.
- `proxy.log` includes protocol conversion and failure stage on request-error and attempt-completion events, so request, JSON-response, and streaming-response conversion failures remain distinguishable.
- For supported model paths, proxy metrics record request facts, retry summary, and timing. Intervention modes also record inspected upstream metadata, usage, reasoning observations, and response shape. `passthrough` deliberately leaves response-content-derived fields empty. Session display uses `x-codex-turn-metadata.session_id` when present and otherwise reads `session_id` from the JSON request body, including for transparently forwarded paths. `latency_ms` is total proxy request latency, `upstream_wait_ms` is final-attempt time to upstream headers, and `client_ttfb_ms` is time to proxy response headers written to the client. Request records store `request_body_sha256`; prompt and response text stay outside runtime records.
- Active retry state includes its retry cycle, such as `retry:503 x2`; active rows have no terminal result. History `result` combines successful policy-action prefixes and failure summaries. Repeated Codex client requests use `client:<attempt>`; guard actions use `guard`, `cap`, `rec`, `block`, and `err` prefixes. The visible detail uses local `error` first, then `failure_summary.code/message` for upstream HTTP failures.
- Proxy tables format elapsed time and byte size with compact 3-significant-digit units after the base unit, such as `56ms`, `2.34s`, `43.2s`, `3.12m`, `32.0K`, and `3.41M`.
- Proxy metrics are recomputed from `proxy.json.metrics.recent_requests`. Exact status-code events appear on the status line. Policy summaries aggregate `retry_summary` across the complete recent-request window, independent of rendered rows and `--history`, and omit zero categories. Enabled deadlines and retry configuration remain visible. Reasoning groups and last/average latency use the same state window. `ccs proxy restore` removes the state file, and the next install starts a new statistics window.
- `ccs proxy help` prints the proxy command summary.
- Does not print API keys directly; status output masks keys and includes `user@host`.
- Fails if the profile or API key is missing.

