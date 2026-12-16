# Suite 5: import transform, repeat, dedup

Status: live-passed on `dev506821` through focused `run.mjs` and unattended
`run-all.mjs`. The scenario self-provisions every provider object it needs and
cleans them all up; no pre-existing staging/target tables or transform map are
required.

## Owned fixture (created by the scenario)

Using `${run.slug}` (the generated unique `${run.name}` with underscores so
table names stay within length limits):

1. Staging table `u_jsn_stage_${run.slug}` extending `sys_import_set_row` with
   string columns `u_key` and `u_value`.
2. Target table `u_jsn_item_${run.slug}` with string columns `u_key` and
   `u_value`.
3. Active transform map `JSN Import ${run.name}` from the staging table to the
   target table with `run_business_rules=false` and two field maps:
   - `u_key -> u_key` with `coalesce=true`
   - `u_value -> u_value` (no coalesce)
4. A profile allowed to read table metadata, transform maps, import sets and
   rows, call the Import Set API (`import load --yes`), create/delete the
   owned tables, columns, map and entries, and delete the created rows/import
   set/target records.

The scenario checks the map's exact source, target, active flag and coalesce
field before writing; a failed create fails before any row load.

## What the scenario proves

- `tables create` creates both owned tables with their columns and verifies
  each written `sys_db_object`/`sys_dictionary` row.
- `records create` creates the owned `sys_transform_map` and both
  `sys_transform_entry` rows; `import maps` resolves the map by source table and
  reports `coalesce: ["u_key"]`.
- `import load` preview is a dry run (no write); `--yes` loads one row and
  synchronously transforms it to the target table (`inserted`).
- Loading the same `u_key` again with a changed value sends a second row through
  the same owned import set (`inserted` -> `updated`) and coalesces onto the
  same target `sys_id`; a target query proves exactly one row with the new
  value.
- The synchronous Import Set API leaves its set in `loading`, and the CLI's
  `import transform` refuses loading sets by design (a web service set stays
  loading until the platform closes it). Repeat/update dedup is therefore proven
  by the second synchronous load rather than `import transform`.
- Cleanup deletes the exact owned import rows, import set, target record, map
  entries, transform map, four dictionary columns, and both tables; it verifies
  each id/table/column is absent and the captured scope/update-set context is
  unchanged. Under `run-all.mjs`, the original context is restored before the
  orchestrator deletes the owned capture rows and owned update set.

## Command-source evidence

Read from `origin/main` at `1e50125f70248e05ef92047247341b651d038aaa` and
verified live on `dev506821`:

- `cli/src/commands/import.js`: `maps <target>`, `load <table>` (`--file`,
  `--yes`, `--limit`), preview (`dry_run`) and row readback/output shapes;
  `transform` refuses a set whose state is not `loaded`/`processed`.
- `cli/src/import-sets.js`: `checkStagingTable`, `loadImportRows`
  (`import_sets`, `total`, `sent`, `not_sent`, `failed`, `counts`, `results`),
  `readImportSet`, `readImportMaps` (`maps[].coalesce`, `matched_by` by
  source_table), `activeTransformMaps`, `checkTransformable`.
- `cli/src/table-create.js` and `cli/src/commands/columns.js`: `tables create`
  with `--column`, `columns delete`, `tables delete`, and their
  `{sys_id, deleted}`/`written[]` shapes.
- `cli/src/commands/records.js`: `records list --display-values raw`,
  `records create`, `records delete --sys-id --force` returning
  `{message, table, sys_id}`.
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
# {"valid":true,"steps":17,"cleanup":22}
```
