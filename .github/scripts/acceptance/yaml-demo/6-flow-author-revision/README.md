# Suite 6: flow author, real record trigger, revision

Status: offline schema validation passed. Live execution was **not** run; it is
blocked on the provider prerequisites below. No mocked pass is claimed.

## Provider prerequisites (must exist before a live run)

1. A dedicated in-progress capture scope + update set selected for the runtime
   profile. The first step asserts `scopes current` reports `writes_ready: true`
   and reads the actual scope sys_id/update-set name from the runtime; nothing
   about the profile, host origin or scope is hardcoded in the scenario.
2. Flow Designer available with the built-in `record_create_or_update` trigger
   definition active and its live `table`/`condition` inputs readable from
   `sys_hub_trigger_input`; ProcessFlow + `snFlowDesigner` GraphQL endpoints and
   `sys_hub_flow_version` versioning endpoint reachable.
3. A write profile (admin or equivalent) allowed to create/update/delete a draft
   `sys_hub_flow` in the selected scope and to read `sys_hub_flow_version`.
4. The runner supplies `--profile`, `--expect-instance`, `--expect-user` and
   `--require-admin` at runtime; none are in the scenario or assets.

## What the scenario proves

- Creates a real draft flow from `assets/create.yaml` with a genuine
  `record_create_or_update` trigger on `incident` (`condition: active=true`) and
  no invented action ids (`actions: []`; no provider action type IDs are
  hardcoded). The manifest `scope` is the runtime-captured scope sys_id.
- Verifies creation released its own edit session, so the revision needs no
  unlock first.
- Reads the flow back by exact sys_id and verifies it has exactly one Autosave
  row in `sys_hub_flow_version`.
- Updates the trigger condition through `assets/update.yaml` to `priority=1`
  (revision change), verifies the exact trigger change `active=true ->
  priority=1`, verifies a second version row was created (count `2`), and reads
  the flow back as draft/inactive.
- Cleanup deletes the exact owned flow sys_id (provider cascades owned version
  rows), verifies the flow and version rows are absent, and proves the captured
  scope/update-set context is unchanged.

## Command-source evidence

Read from `origin/main` at `1e50125f70248e05ef92047247341b651d038aaa`:

- `cli/src/commands/flows.js`: `flows create --data-file --expect-scope
  --expect-update-set --force`, `update`, `show`, `list --query --columns`,
  `delete --expect-scope --expect-update-set --force`; mutation context guard
  and deletion cascade table list.
- `cli/src/flow-create.js`: `validateFlowManifest` accepted trigger types
  `record_create_or_update` etc from `SUPPORTED_TRIGGER_TYPES`, `actions: []`,
  `updateFlowFromManifest` trigger `condition` shortcut, change shape
  `{component:'trigger', input:'condition', before, after}` and returned
  `{flow:{id,name,status,active}, version, definition_readback, lifecycle}`.
- `cli/src/flow-triggers.js`: `SUPPORTED_TRIGGER_TYPES`, `conditionInputFor`,
  `buildTriggerInputs` (inputs come from the live trigger definition, not
  hardcoded ids).
- `cli/src/flow-versioning.js`: `createVerifiedFlowVersion` writes and verifies
  one `Autosave` row in `sys_hub_flow_version` per create/update.
- `cli/src/mutation-context.js` / `intended-context.js`: non-interactive
  customization writes require matching `--expect-scope` and
  `--expect-update-set`; `scopes current` reports `writes_ready` and captured
  fields.

## Local offline validation

```sh
node .github/scripts/acceptance/yaml-demo/run.mjs \
  .github/scripts/acceptance/yaml-demo/6-flow-author-revision/scenario.yaml --validate
# {"valid":true,"steps":8,"cleanup":4}
```
