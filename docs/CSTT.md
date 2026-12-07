# cstt

`cstt` transcribes one local audio file through Groq's
`POST /openai/v1/audio/transcriptions` endpoint. It uses
`whisper-large-v3-turbo`, language `zh`, and a 60-second timeout per request.
Run `cstt config` to store the Groq API key in the private
`~/.config/codex-tools/profiles.json` file.

```bash
cstt recording.m4a
cstt recording.m4a -o notes.txt
cstt recording.m4a -t
cstt config
cstt --help
```

By default, the transcript is saved beside the audio as `<name>.txt`. Use
`-o/--out` to choose another path. `-t/--text` writes the transcript to stdout
and sends status output to stderr; combine it with a TTY on stdin and stderr to
confirm while redirecting the transcript. `-t` and `-o` are mutually exclusive.
The command previews the request and requires exact `yes`. Existing output files
are preserved.

Accepted file extensions are `.flac`, `.mp3`, `.mp4`, `.mpeg`, `.mpga`, `.m4a`,
`.ogg`, `.wav`, and `.webm`; the upload limit is 25 MiB. Groq documents these
formats and its current upload limits in the [speech-to-text guide](https://console.groq.com/docs/speech-to-text).
Network, HTTP, and empty-text failures are retried once after one second.

## Request records

Each API attempt appends `started` and terminal events to the bounded private
JSONL log at `~/.cache/codex-tools/cstt/requests.jsonl`, or
`${XDG_CACHE_HOME}/codex-tools/cstt/requests.jsonl`. Events include the endpoint,
model, language, input SHA-256, byte count, media type, attempt number, outcome,
HTTP status, duration, output path, and transcript SHA-256 and character count.
They exclude the audio bytes, transcript text, API key, and provider response
body. The log uses mode `0600` and retains up to 16 MiB, trimming to the newest
12 MiB.

Each attempt has private diagnostics under
`~/.cache/codex-tools/cstt/raw/<request_id>/`. `request.json` stores the request
metadata and audio filename, with the authorization header redacted; it records
the file hash and size without copying audio bytes. `response.json` stores
sanitized response headers and the Groq JSON response, including transcript
text. `error.json` stores normalized transport errors. Directories use mode
`0700`, files use mode `0600`, and raw records remain with each request ID.
