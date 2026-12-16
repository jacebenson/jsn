# Suite 5: import transform, repeat, dedup

Status: offline schema validation passed. Live execution was **not** run: it
requires the pre-provisioned provider objects below, and the supported CLI has
no transform-map creation command. No pass is claimed without those objects.

## Provider prerequisites (must exist before a live run)

Provision these on the target instance; this suite does not create them:

1. Staging table `u_jsn_acceptance_stage` extending `sys_import_set_row` with
   string columns `u_key` and `u_value`.
2. Target table `u_jsn_acceptance_item` with string columns `u_key` and
   `u_value`.
3. Exactly one active transform map named `JSN Acceptance Items`:
   - `source_table`: `u_jsn_acceptance_stage`
   - `target_table`: `u_jsn_acceptance_item`
   - field map `u_key -> u_key` with coalesce enabled
   - field map `u_value -> u_value`
4. A profile allowed to read table metadata, transform maps, import sets and
   rows, call the Import Set API (`import load --yes`), run import transforms
   (`import transform --yes`, which uses a background script), and delete the
   created rows/import sets/target records.

Why blocked: `jsn import --help` exposes `list`, `show`, `maps`, `runs`, `load`,
and `transform`, but no command to create a transform map or staging table
schema. The scenario checks the map's exact source, target, active flag and
coalesce field before writing, so a missing/incorrect map fails before any row
load rather than mocking a pass.

## What the scenario proves

- `import maps "JSN Acceptance Items"` resolves the exact map and coalesce key.
- `import load` preview is a dry run (no write); `--yes` loads one row and
  synchronously transforms it to the target table (`inserted`).
- `import transform` preview is a dry run; `--yes` reprocesses the processed set
  and coalesces onto the same target `sys_id` (`updated`, not a duplicate).
- Loading the same `u_key` again with a changed value updates the same target
  row; a target query proves exactly one row with the new value.
- Cleanup deletes exact owned import rows, then import sets, then target record,
  verifies each id is absent, and proves the captured scope/update-set context is
  unchanged.

## Command-source evidence

Read from `origin/main` at `1e50125f70248e05ef92047247341b651d038aaa`:

- `cli/src/commands/import.js`: `maps <target>`, `runs <target>`, `load <table>`
  (`--file`, `--yes`, `--limit`), `transform <import_set>` (`--yes`, `--limit`);
  preview (`dry_run`) and row readback/output shapes.
- `cli/src/import-sets.js`: `checkStagingTable`, `loadImportRows` (`import_sets`,
  `total`, `sent`, `not_sent`, `failed`, `counts`, `results`),
  `readImportSet`, `transformResult` (`state`, `transform_error`, `counts`,
  `results`), `readImportMaps` (`maps[].coalesce`, `matched_by` by name),
  `activeTransformMaps`.
- `cli/src/commands/records.js`: `records list --display-values raw`,
  `records delete --sys-id --force` returning `{message, table, sys_id}`.
- `cli/src/current-selection.js`: `scopes current` JSON fields `scope`,
  `scope_sys_id`, `update_set`, `session`, `user`.

The assets are plain data files: `assets/rows.yaml` and
`assets/rows-repeat.yaml` are rendered by the shared runner to task-local JSON
`0600` files in the `{ "records": [...] }` shape accepted by
`parseImportRows` in `cli/src/import-sets.js`.

## Local offline validation

```sh
node .github/scripts/acceptance/yaml-demo/run.mjs \
  .github/scripts/acceptance/yaml-demo/5-import-transform-dedup/scenario.yaml --validate
# {"valid":true,"steps":14,"cleanup":9}
```
