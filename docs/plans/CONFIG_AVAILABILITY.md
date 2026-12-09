# Error containment and configuration availability

## Problem

Validation of one saved setting can block status, repair, or unrelated requests.
The CLI also marks some partially useful status output as a failed command. This
conflicts with the engineering rule that a configuration problem affects only
the operation that consumes it.

## Behavior

- Keep ERROR for an operation that cannot complete. Return a nonzero status only
  from that command invocation, preserve the original diagnostic, and keep
  failures from one proxy request inside that request.
- Report invalid optional defaults as WARN. Use the module's built-in default
  for the current invocation when its meaning is clear; do not write that repair
  to disk during a normal command.
- Keep required values and ambiguous choices operation-scoped. For example, a
  missing API key blocks that API request, and a stale `ctts.defaultReference`
  requires an explicit valid reference for synthesis.
- Keep status and editors available when fields are invalid. Editors preview
  their repair and write only after the existing explicit confirmation.
- Scope inspection to each module's fields and retain valid sibling fields.
  Invalid configuration in one module does not disable other modules or proxy
  request paths.
- Keep malformed JSON an explicit error for commands that need the document;
  help, version, and commands that do not read it remain available. Whole-file
  import and sync continue validating the complete target before writing.

## Scope

Audit all consumers of the shared `profiles.json`: `ccs` status/list and profile
operations, proxy status/routes/requests, `cimg`, `cstt`, `ctts`, and Codex profile
launch. Check the standalone CLI entry points and proxy request callbacks for
error boundaries. Apply changes to configuration classification, safe defaults,
status exit codes, and request isolation. Keep network, filesystem, argument, and
confirmation failures as errors for the operation that needs them.

## Implementation

1. Inspect each consumer and distinguish optional defaults, required values,
   malformed document syntax, and independent route/profile settings.
2. Add or reuse field-level inspection that retains valid values alongside
   warnings. Use it in statuses, editors, and request setup.
3. Fall back to built-in values for invalid optional defaults, with a warning;
   keep field-specific failures for required values and explicit arguments.
4. Keep status/list commands successful when they have useful output, repair
   invalid routes in their existing preview/confirmation flow, and contain
   request-time failures to one proxy response.
5. Update owning documentation and focused regression tests; remove this plan
   after the lasting policy is recorded.

## Acceptance

- Invalid optional `cimg`, `cstt`, and `ctts` defaults warn and use safe built-in
  values for the invocation. Required values still fail only their operation.
- A stale `ctts.defaultReference` does not block status, configuration, reference
  management, or explicit valid references.
- Invalid fields in one profile section do not disable other module commands,
  provider status/list output, or unrelated proxy routes.
- A failed proxy request returns its own diagnostic while the server remains
  available for later requests. Standalone CLI failures exit only that process.
- Repair writes require the existing explicit confirmation; unrelated settings
  remain preserved. Malformed JSON is not silently replaced.
- Focused boundary tests pass, then run `pnpm test` once before the implementation
  commit. Include rebuilt `dist`, a patch version bump, and a clean worktree.
