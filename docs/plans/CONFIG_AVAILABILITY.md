# Configuration availability

## Problem

Section-wide validation rejects saved settings before a command can display or
repair them. A stale `ctts.defaultReference`, for example, blocks `ctts config`
and reference management even though neither operation needs that default.

## Scope and behavior

- Cover shared `profiles.json` settings in `cimg`, `cstt`, `ctts`, provider status
  and lists, and the proxy `search` / `compact` route editors.
- Separate inspection from execution validation. Status and configuration views
  report invalid saved fields as warnings, retain useful results and command
  discovery, and exit successfully.
- Let the existing editors repair invalid field values. Only save the settings
  selected or entered by the user; preserve unrelated sections and existing
  atomic-write and concurrent-edit checks.
- Apply explicit command arguments before validating saved defaults. A setting
  only prevents an operation when that operation actually requires its value.
- Keep malformed JSON, invalid object structure, missing execution requirements,
  and complete-document import validation as failures. Preserve their existing
  diagnostics. Do not add retries, automatic repair, or alternate execution paths.

## Implementation

1. Reuse the configuration validators for a non-throwing inspection result;
   share warning formatting and keep strict validation for writes and execution.
2. Use inspection in module status and editors; validate selected inputs before
   saving. Move the default-reference relationship check to reference selection
   and complete-document validation.
3. Resolve image and transcription arguments before checking inherited values.
   Retain strict validation for the effective request configuration.
4. Keep provider status/list diagnostics nonfatal and let proxy route editors
   replace invalid route fields without reading them as executable settings.
5. Update owning guides and the engineering rule, then remove this completed plan.

## Acceptance

- `ctts`, `ctts config`, and `ctts reference` remain available with a missing
  configured default reference; explicit valid references work, and using the
  invalid default fails with the relevant field or reference diagnostic.
- Invalid saved image/transcription fields and route values are visible and
  repairable. Explicit valid options can replace the corresponding bad defaults.
- Status/list warnings preserve useful output and return status `0`; required
  execution failures return nonzero and retain original diagnostics.
- Editing one section preserves other sections. Invalid JSON remains untouched.
- Focused regression tests cover these boundaries. Run `pnpm test` once before
  the implementation commit; include rebuilt `dist` and a patch version bump.
