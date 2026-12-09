# cstt

`cstt` transcribes one local audio file through Groq's
`POST /openai/v1/audio/transcriptions` endpoint. By default, it uses
`whisper-large-v3-turbo`, language `zh`, and a 60-second timeout per request.
Run `cstt config` to store the Groq API key and default model, language, and
prompt in the private `~/.config/codex-tools/profiles.json` file.

Invalid saved model, language, or prompt values produce a warning; model and
language use their built-in defaults for that command, and an invalid prompt is
omitted. A missing or invalid API key fails only the transcription that needs
it. `cstt config` previews repairs and writes only after exact `yes`; unrelated
sections remain independent. See [configuration errors](./CCS.md#configuration-errors)
for shared file behavior.

`cstt config` prompts for the API key, Whisper model, default language, and
default prompt. Press Enter to keep an existing value. Enter `-` for the prompt
to clear it. Command-line `--model`, `--language`, and `--prompt` values take
precedence for one request.

```bash
cstt recording.m4a
cstt recording.m4a -o notes.txt
cstt recording.m4a -t
cstt recording.m4a --model whisper-large-v3 --language en
cstt recording.m4a --response-format verbose_json --timestamp-granularity word
cstt config
cstt --help
```

By default, the transcript is saved beside the audio as `<name>.txt`. Use
`-o/--out` to choose another path. `-t/--text` writes the transcript to stdout
and sends status output to stderr; combine it with a TTY on stdin and stderr to
confirm while redirecting the transcript. `-t` and `-o` are mutually exclusive.
The command previews the request and requires exact `yes`. Existing output files
are preserved.

`--model` accepts `whisper-large-v3` or `whisper-large-v3-turbo` (default).
`--language` accepts an ISO-639-1 code (default `zh`), `--prompt` supplies a
spelling or style hint (up to 224 tokens), and `--temperature` accepts `0` to
`1` (default `0`).
`--response-format` accepts `text`, `json`, or `verbose_json`
(default `text`). Text is saved as `.txt`; JSON formats save the complete
response as `.json`. With `-t`, cstt writes only the transcript text.

Repeat `--timestamp-granularity segment` or `--timestamp-granularity word` to
request either or both timestamp levels. Supplying a granularity selects
`verbose_json`; explicitly combining granularities with another response format
is an argument error. `verbose_json` returns segment timestamps by default;
explicit settings replace that default. Timestamp fields are preserved in the JSON output.
Groq's API documents no added latency for segment timestamps and added latency
for word timestamps in the [speech-to-text API reference](https://console.groq.com/docs/api-reference#audio-transcription).

Accepted file extensions are `.flac`, `.mp3`, `.mp4`, `.mpeg`, `.mpga`, `.m4a`,
`.ogg`, `.wav`, and `.webm`; the upload limit is 25 MB. Groq documents these
formats and its current upload limits in the [speech-to-text guide](https://console.groq.com/docs/speech-to-text).
Network, HTTP, and empty-text failures are retried once after one second.

## Request records

Each API attempt appends `started` and terminal events to the bounded private
JSONL log at `~/.cache/codex-tools/cstt/requests.jsonl`, or
`${XDG_CACHE_HOME}/codex-tools/cstt/requests.jsonl`. Events include the endpoint,
model, language, response format, temperature, timestamp granularities, input
SHA-256, byte count, media type, attempt number, outcome, HTTP status, duration,
output path, and transcript SHA-256 and character count.
They exclude the audio bytes, transcript text, API key, and provider response
body. The log uses mode `0600` and retains up to 16 MiB, trimming to the newest
12 MiB.

Each attempt has private diagnostics under
`~/.cache/codex-tools/cstt/raw/<request_id>/`. `request.json` stores request
parameters, the prompt, and audio filename, with the authorization header
redacted; it records the file hash and size without copying audio bytes.
`response.json` stores sanitized response headers and the Groq response,
including transcript text and timestamp data. `error.json` stores normalized
transport errors plus a `detail` string with the original stack, system codes,
and nested causes. Retried transport errors retain the original `cause`, and
terminal failures show these details on stderr. Directories use mode `0700`,
files use mode `0600`, and raw records remain with each request ID.

Run `cstt log` to view request JSONL and raw diagnostic storage. `cstt log clean`
offers fixed policies for records older than 7 or 30 days, keeping the newest
records within 50 MiB, or clearing all logs. It previews request, event, file,
and byte counts before asking for exact `yes`. Cleanup keeps each request's
events and raw directory together; age uses the newest event or diagnostic file
for each request. Without a terminal it writes nothing. Transcript and audio
input files are outside log cleanup.
