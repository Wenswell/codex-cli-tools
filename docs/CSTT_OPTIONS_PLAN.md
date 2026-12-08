# cstt API options

## Scope

Expose Groq transcription model, language, prompt, temperature, response format,
and timestamp granularities as command-line options. Keep local-file input,
confirmation, request records, and private request/response archives.

## Behavior

- Default model remains `whisper-large-v3-turbo`; default language remains `zh`.
- Default response format becomes `text` to preserve transcript-only `.txt` output.
- `--response-format` accepts `json`, `text`, and `verbose_json`.
- JSON formats save the complete parsed response as a sibling `.json` file;
  `-o` selects a different path. `-t` continues to write only transcript text
  to stdout.
- `--timestamp-granularity` is repeatable and accepts `segment` or `word`.
  Supplying it selects `verbose_json`; an explicit incompatible response format
  is an argument error.
- `--model`, `--language`, `--prompt`, and `--temperature` map to Groq fields.
  Temperature is limited to the documented range `0..1`.
- Request lifecycle records include non-secret settings. Private `request.json`
  records the prompt and request metadata without audio bytes; `response.json`
  retains the structured provider response.

## Acceptance

- Text, JSON, and verbose JSON results are parsed and saved in their selected
  formats; `-t` remains plain transcript text.
- Model, language, prompt, temperature, and timestamp granularities reach the
  multipart request.
- Invalid values and timestamp/format conflicts fail before confirmation or API
  access.
- Focused cstt tests, `pnpm check`, and one full `pnpm test` pass; docs and `dist`
  match source.
