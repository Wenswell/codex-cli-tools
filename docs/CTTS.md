# ctts

`ctts` warns about invalid saved optional settings and uses built-in API address
and model defaults for that command. A missing API key or reference fails only
the synthesis that needs it; an explicit valid reference works if the saved
default is stale. `ctts config` and `ctts reference` remain available to repair
settings, preview changes, and write only after exact `yes`. Edits preserve
unrelated sections. See [configuration errors](./CCS.md#configuration-errors)
for shared file behavior.

`ctts` generates MP3 audio through Fish Audio's native `POST /v1/tts` API. It
stores settings in the `ctts` section of `~/.config/codex-tools/profiles.json`.
The default API address is `https://api.fish.audio`; the default model is
`s2.1-pro-free`.

Run `ctts config` to set the API address, API key, model, and default reference.
The API key is masked during entry and stored in the private profiles file.

Every reference ID must have a unique name. Run `ctts reference` to open the
interactive voice manager, which lists configured references and lets you add,
remove, or set the default. Adding asks for the reference ID, then a name; leave
the name blank to use the ID's first four characters followed by its last two.
Removing asks for exact `yes`. The default can also be selected in
`ctts config`. Without a terminal, the manager prints the current references
and writes nothing.

```bash
ctts
ctts reference
ctts config
ctts -t "Hello there"
ctts -t "Hello there" -r studio --speed 1.25 --volume -3
ctts -t "Hello there" -r 8f30a29c6e -o greeting.mp3
ctts version
ctts --help
```

Without `-r`, the configured default reference is used. `-r` accepts a
configured name or its complete ID. The default output is
`~/Music/ctts/speech-<timestamp>.mp3`; `-o` selects another `.mp3` path.
Generation previews the API, model, reference, speed, volume, text, and output path, then
requires exact `yes`. Existing files are preserved. Without a terminal, the
command prints the preview and writes nothing.

Requests send the model in the `model` header and include `text`,
`reference_id`, MP3 format at 128 kbps, normalization, normal latency, and
loudness normalization. Use `--speed` to set the speaking rate (0.5–2 times
normal, default 1) and `--volume` to adjust the volume in decibels (default 0).
Positive dB values increase volume and negative values reduce it. Both flags
apply to the current request. The
request timeout is 120 seconds. The command saves Fish's binary audio response
directly; it does not run the douyin-content post-processing pipeline.

## Request records

After confirmation, each API call appends `started` and terminal events to the
bounded private JSONL log at
`~/.cache/codex-tools/ctts/requests.jsonl` (or
`${XDG_CACHE_HOME}/codex-tools/ctts/requests.jsonl`). Events store the endpoint,
model, reference name and ID, text SHA-256 and character count, outcome, duration,
HTTP status, output path and byte count. They exclude text, API keys, response
bodies, and audio bytes. The log uses mode `0600` and retains up to 16 MiB,
trimming to the newest 12 MiB.

The same request ID identifies private diagnostics under
`~/.cache/codex-tools/ctts/raw/<request_id>/`. `request.json` stores the request
body, including the text and reference ID, with the authorization header
redacted. `response.json` stores sanitized response headers and either audio
byte count and SHA-256 or the sanitized API error body. `error.json` stores
normalized transport and cancellation errors plus a `detail` string with the
original stack, system codes, and nested causes. CLI stderr displays the original
error with the same details. Directories use mode `0700` and
files use mode `0600`. Raw diagnostic files remain with each request ID. Status
and request previews show the JSONL path; completion and failure show the raw
directory.

Run `ctts log` to view request JSONL and raw diagnostic storage. `ctts log clean`
offers fixed policies for records older than 7 or 30 days, keeping the newest
records within 50 MiB, or clearing all logs. It previews request, event, file,
and byte counts before asking for exact `yes`. Cleanup keeps each request's
events and raw directory together; age uses the newest event or diagnostic file
for each request. Without a terminal it writes nothing. Generated MP3 files are
outputs and are not part of log cleanup.
