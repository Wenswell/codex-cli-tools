# CCS profile status mode

Status: confirmed implementation scope.

## Scope

- Add `ccs list --status` and `ccs l --status` as a compact provider status view.
- Show current marker, profile name, last use, latest completed proxy result and
  its age, and latest successful proxy request age.
- Read existing profile usage timestamps and the proxy's recent request snapshot.
  Do not send provider requests or add another state file.
- Treat a completed 2xx proxy result as success. Show HTTP failures by status,
  other failures as `ERROR`, and profiles without a recorded proxy request as
  `unknown`. Client launches without proxy traffic have no request result.
- In a terminal, preserve platform tabs and sort order; Enter applies the
  selected profile. Invalid profiles and profiles without an API key stay
  unavailable for selection. Without a terminal, print the status table only.
- Omit URL, key, API conversion, and added-time columns from this mode.

## Acceptance

1. The status flag works for `list` and `l`; unsupported combinations fail with
   the documented usage line.
2. Output includes last use, latest proxy result and result age, and last
   successful proxy request age, with unknown values explicit.
3. Status mode contains no URL, key, API conversion, or added-time fields.
4. Interactive Enter switches to the selected profile; non-interactive output
   does not modify profiles.
5. Focused tests cover status rendering and interactive selection. The owning
   CCS guide describes the data source and the fact that this is historical
   status, not a live provider probe.
