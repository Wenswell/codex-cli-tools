# engineering preferences

This document owns reusable project conventions. Detailed command contracts stay
in the command-specific specifications.

## CLI Design

The [interaction component plan](./plans/CLI_INTERACTION.md) defines the proposed
unification and migration of the CLI's interactive controls.

- Keep command surfaces small. Prefer one obvious command and remove replaced
  behavior instead of retaining aliases or compatibility modes.
- New public tools expose useful no-argument behavior, dedicated `help`, `-h`,
  and `--help` output, plus `version` and `-v` backed by `package.json`.
- Status output prints active configuration values and results before a compact
  command footer. Root footers distinguish direct commands from namespaces;
  namespace footers list only immediate primary commands and end with `--help`.
- Help prints one command per line with a short comment. Invalid arguments fail
  with a short explicit error.
- Except for the low-risk flows below, file-changing commands print the complete preview, state that no changes are
  written without confirmation, and require typing exact `yes`. Do not add
  automatic-confirmation or separate dry-run flags.
- Write operations that need a choice, a target picked from runtime data, or
  several related values use one interactive command: print the current state,
  collect every choice with `src/lib/prompt.ts` (arrow-key select, multi-select,
  and text input with current values as defaults), then preview once and ask for
  exact `yes` once when confirmation is required. An optional name may identify
  the target directly, as in `ccs add [NAME]`. Without a
  terminal, these commands print their state and a short note, and write nothing.
- Exception: a command whose only effect is selecting one value that the user
  can select back, such as `ccs use`, applies the selection on Enter without a
  separate `yes`. The selection list must show the current value.
- Low-risk creation and editing, such as `ccs add`, save after the final field
  without a separate `yes`. Keep cancellation available during input. Confirmation
  remains appropriate for deletion, bulk replacement, and runtime disruption.
- A no-argument status page in a terminal may highlight one letter per footer
  command and wait for one key that runs that command once; any other key
  exits. Only map commands that are read-only or start with a selection or
  preview, so a stray key cannot write without a further step. Non-TTY footers
  stay plain and the command exits immediately.
- Commands that follow a background task after starting it show live progress
  until it finishes, and provide keys to cancel the task or leave the view.
- Apply rechecks the preview source, writes only the previewed target, verifies
  the result, and reports backups and verification.

## Error Boundaries

- Shared configuration readers validate JSON syntax and root shape. Consumers
  validate only the sections, platforms, and records required by their operation.
- Reserve ERROR and a non-zero exit status for an operation that cannot complete.
  Report invalid optional settings as WARN and use a built-in value for that
  invocation only when its meaning is clear. Keep required-value failures within
  the operation that needs the value; each proxy request owns its own failure.
- Preserve independently valid results, existing files, running services, and
  other active requests. Report the affected file and field with a useful repair
  command, keeping credentials private. Editors preview repairs and write only
  after exact `yes`; normal reads never repair files.
- Module edits preserve unrelated configuration fields and values. Validate the
  intended target before applying changes; whole-file imports validate the whole
  target. Malformed required data remains an explicit error only for consumers
  that need it.
- Async service callbacks own terminal rejection handling. Complete responses
  and request accounting before error-event logging; report logging failures
  through the runtime's stderr. One-shot failures return a non-zero exit code.
- Propagate original runtime errors. Add context only when useful and retain the
  original with native `ErrorOptions.cause`. CLI failure output uses Node
  `util.inspect` to show stacks, system codes, nested causes, and aggregate errors.
  Keep shared configuration syntax errors free of source excerpts containing secrets.

## Runtime Logging

- Every new third-party or external API integration must include per-request
  lifecycle logging and request/response capture. Keep normalized request facts
  in bounded JSONL; keep sensitive payloads in documented private archives with
  redaction and explicit capture and retention rules.
- Runtime records store normalized operational facts by default. High-sensitivity payloads such as connection snapshots, prompts, responses, API keys, environment values, domains, IPs, process names, rules, and node routes require an explicit raw debug surface.
- Raw debug surfaces use opt-in configuration, private file permissions, content-addressed files, redaction, payload-size limits, file-count limits, and total-byte limits.
- State files keep the latest inspectable snapshot and use atomic writes. History files use bounded JSONL and append records only when they add new runtime information.
- Long-running monitors avoid periodic history growth for unchanged samples. An idle empty sample is useful once; repeated identical samples belong in the live view, not in history.
- Runtime records separate client-level repeated requests from tool-owned internal retries. Terminal status can show both, using distinct stored fields and distinct visible prefixes.
- Upstream usage metadata preserves explicit non-negative token counts at both request and internal-attempt scope. Missing or invalid fields remain `null`, so downstream reports can distinguish unknown values from explicit zeroes.
- Managed background processes with a health protocol treat protocol mismatch as a runtime replacement event: record a normalized event, stop the mismatched runtime, start the current entrypoint, and report a startup error when the current protocol remains unavailable.
- Shared helpers own JSONL append, bounded retention, atomic state writes, and raw archive behavior. New runtime logs should reuse those helpers.
- Status and watch renderers read compact state first. Larger history reads should be explicit and should use tail-oriented readers.
- High-frequency transport progress stays in memory. Persist exact terminal values without periodically rewriting the full state file while an operation is active.

## CLI Output

- Nested command status pages limit their compact `commands:` summary to the current command family.
- Semantic terminal colors use the standard ANSI 16-color palette so the terminal
  theme controls contrast. Use inverse video for compact emphasis that should
  adapt to the default foreground and background; avoid fixed 256-color values
  for routine text.
- Keep labeled output compact and aligned where practical. Command footer rows
  stay on one line and are not width-dependent.

## Terminal Monitor Output

- Monitor headers use a compact command label plus a bare `HH:mm:ss` clock.
- Field separators are single spaces. Alignment belongs inside tables, not between unrelated header fields.
- Color sets stay small and semantic. Status-like values should use red, yellow, and green unless a fourth state has a clear meaning.
- Repeated short grouping identifiers should use a stable small bright palette so related rows are easy to scan without adding columns or legend text.
- Dense operational tables keep stable columns. Text-heavy details should live in the final column and use the shared ANSI-aware, wide-character-aware truncation rules.
- Dense operational tables should assign explicit shrink priority when columns have different diagnostic value. Lower-value status labels and endpoints can compress before dense numeric values, routing chains, and final detail fields.
- Terminal display values can enrich compact diagnostics from related normalized facts. Tests should cover both the stored fact and the rendered display value.
- Numeric display uses compact units for terminal output and keeps raw numeric values in JSON.
- Runtime retention and visible terminal row counts are separate display concerns. Non-TTY output keeps fixed row counts, while TTY output can use terminal height to reveal more retained rows.
- Watch-mode repaint cadence is a display concern. State writes and history appends happen only when runtime facts change.
- Raw TTY monitors handle `Ctrl-C` as the ETX input byte and route it through the same cleanup path as command-specific exit keys, restoring raw mode, cursor visibility, screen state, and input listeners.

## Test Value

- [Testing guidelines](./TESTING_GUIDELINES.md) own test selection and assertion rules.
- Export source symbols only for a current cross-module or test consumer. Package
  binaries are the public surface; internal helpers stay module-local.

## Documentation

- Document ownership is defined in [the documentation index](./README.md#ownership)
  and root `AGENTS.md`.
- Keep current contracts, not completed implementation plans, audits, or review
  logs. Git history owns historical implementation detail.
- Convert repeated review feedback into a reusable rule in the owning document.

## Configuration And Runtime Views

- Store configuration under `~/.config/codex-tools` unless the data is runtime
  state. Secrets belong in environment variables or that config directory, not
  in package files.
- File-changing previews should retain the exact source and target content. Apply verifies that the source remains current, writes the previewed target, and reads it back before reporting success.
- Multi-attempt runtime records should project one compact attribution entry per owned attempt at request completion. Aggregate views require complete facts for each displayed component and preserve missing or invalid states explicitly.
- Multi-view terminal tables should keep shared identity columns stable, derive every view from the same normalized records, and load local pricing or other frame dependencies once per rendered frame.
