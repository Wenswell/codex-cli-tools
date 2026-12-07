# TTS

## Scope and acceptance

Add a standalone `tts` command for Fish Audio's native `POST /v1/tts` API. Store
the API address, API key, model, named reference IDs, and default reference under
`tts` in `~/.config/codex-tools/profiles.json`. The API address defaults to
`https://api.fish.audio`; the model defaults to `s2.1-pro-free`.

Every reference ID has a unique name. When adding an ID without an explicit
name, derive one from its first four characters followed by its last two.
Commands select the default reference when `-r` is omitted, or accept a
registered name or its complete ID with `-r`.

The command accepts text and an optional MP3 output path. It previews the
request and requires exact `yes` before sending it. The default output is a
timestamped MP3 under `~/Music/tts`; existing files are preserved.

Acceptance criteria:

- `tts config` configures the API address, API key, model, and default reference.
- Named references can be added and removed; blank names use the derived name.
- The Fish request uses the documented JSON fields and returns an MP3 file.
- Declining confirmation sends no request and writes no file.
- Status, help, version, focused tests, documentation, and built `dist` output
  describe the new command.

## Usage

```bash
tts
tts config
tts reference add 8f30a29c6e
tts reference add 8f30a29c6e studio
tts reference remove studio
tts -t "Hello there"
tts -t "Hello there" -r studio
tts -t "Hello there" -r 8f30a29c6e -o greeting.mp3
```

The request posts `text`, `reference_id`, `format: "mp3"`, `mp3_bitrate: 128`,
`normalize: true`, `latency: "normal"`, and prosody with speed `1`, volume `0`,
and loudness normalization enabled. The model is sent in the `model` header.
Requests time out after 120 seconds. The douyin-content audio pipeline and its
post-processing are outside this command.
