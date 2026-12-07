# ctts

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
ctts -t "Hello there" -r studio
ctts -t "Hello there" -r 8f30a29c6e -o greeting.mp3
ctts version
ctts --help
```

Without `-r`, the configured default reference is used. `-r` accepts a
configured name or its complete ID. The default output is
`~/Music/ctts/speech-<timestamp>.mp3`; `-o` selects another `.mp3` path.
Generation previews the API, model, reference, text, and output path, then
requires exact `yes`. Existing files are preserved. Without a terminal, the
command prints the preview and writes nothing.

Requests send the model in the `model` header and include `text`,
`reference_id`, MP3 format at 128 kbps, normalization, normal latency, and
prosody with speed `1`, volume `0`, and loudness normalization enabled. The
request timeout is 120 seconds. The command saves Fish's binary audio response
directly; it does not run the douyin-content post-processing pipeline.
