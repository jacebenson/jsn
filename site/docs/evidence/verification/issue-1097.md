# Issue #1097 — flow variable, trigger edit and mid-flow insertion verification

Base: `ec28a9a6a` (main). Live target: configured dev5 profile `dev506821`
(instance `https://dev506821.service-now.com`), serialized with
`flock /home/jace/.hermes/cache/scratch/jsn-dev5-validation.lock`. Candidate
binary: the worktree's absolute `cli/bin/jsn.js` (never a global install).
Every mutation named `--expect-scope global` and the task-owned update set.

## Live rehearsal (disposable records, all deleted afterwards)

Update set: `jsn1097 probe 20261213154716` (`5b006ecf4705d350adfb0b02d16d436b`),
completed as cleanup.

1. **Flow variables in creation** — created draft flow
   `jsn1097 daily vars 20261213154716` (`2e10eecf4705d350adfb0b02d16d43f8`)
   with a `daily` trigger and `flowVariables: [{name: counter, type: integer}]`.
   The create patch carried `flowVariables: {insert: [...]}` and the ProcessFlow
   read-back returned `counter` / `Counter` / `integer` / order 1, which the
   command's own read-back verification accepted.
2. **Export replay** — `jsn flows export 2e10eecf…` produced
   `flowVariables: [{name: counter, label: Counter, type: integer}]` and no
   `flow_variables` entry in `unsupported`. This exercises the
   `sys_hub_flow_variable` fallback (element `counter`, internal_type
   `Integer`).
3. **Non-record trigger edit** — `flows update` with
   `{"trigger":{"inputs":{"time":"09:30:00"}}}` on the daily trigger returned
   `changes: [{component: trigger, input: time, before: 08:00:00,
   after: 09:30:00}]` and the read-back showed the trigger still `daily` with
   `time = 09:30:00`. No trigger replacement.
4. **Mid-flow insertion** — created subflow
   `jsn1097 child 20261213154716` (`12b0a6834745d350adfb0b02d16d43c8`) and
   parent flow `jsn1097 insert parent 20261213154716`
   (`77c0ee834745d350adfb0b02d16d43e7`) with two subflow steps at orders 1 and
   2. `flows update` with `{subflows:[{subflow: <child>, order: 2, insert:
   true, inputs:{record_id: inserted}}]}` produced:
   - order 1 → existing identity `7c708fb7…`, input `first` (unchanged)
   - order 2 → new identity `a81dff93…`, input `inserted`
   - order 3 → existing identity `1f9af8f4…`, input `second` (shifted)
   The change log recorded `order "2"` → `"3"` for the shifted step.

Cleanup: all three flows (`77c0ee83…`, `12b0a683…`, `2e10eecf…`) deleted under
the same lock; the probe update set completed. `flows list --query
"nameLIKEjsn1097"` returned 0 records.

One pre-existing limitation was noted and is not part of this change: creating
an *empty* subflow (no inputs, outputs, actions or variables) emits an empty
GraphQL selection set and fails after the parent draft is created
(`Invalid syntax … '}'`). That orphan was deleted; the rehearsal used a subflow
with one input/output.

## Fixture-backed coverage

`cli/test/flow-variables-trigger-insertion.test.js` and
`cli/test/flow-trigger-template-create.test.js` cover creation with variables,
malformed-variable zero-write refusal, export fallback replay, non-record
trigger input editing, family-change refusal before any write, mid-flow
insertion order shifting with identity preservation, preview zero-write, and
the insertion/other-edit conflict refusal.

## Review-fix live verification (2026-12-13)

Re-ran against `dev506821` under the same lock with the worktree's absolute
`cli/bin/jsn.js`. Update set: `jsn1102 fix probe 20261213162656`
(`a029aac74785d350adfb0b02d16d433b`), left in progress (not completed).

Disposable draft flow `jsn1102 record vars 20261213162656`
(`8129aac74785d350adfb0b02d16d43b9`) carried a `record_create_or_update`
trigger on `incident` with `condition: state=1` and one `integer` flow variable
(`counter`, mandatory, read-only). Results:

1. **Condition through `trigger.inputs`** — `flows update` with
   `{"trigger":{"inputs":{"condition":"state=6"}}}` returned
   `before state=1 → after state=6` and finished. The update patch sent
   `metadata: "{}"` on the same instance-derived-predicate path as the
   `condition` shortcut, and the post-write read-back accepted the derived
   `query_parse` predicate. No `metadata changed when the condition was
   omitted` error and no post-write failure.
2. **Scalar normalization** — `{"trigger":{"inputs":{"run_on_extended":true}}}`
   returned `before false → after true`; the value is sent as the string
   `"true"`, matching creation and the stored read-back.
3. **Variable export fidelity** — `flows export` returned
   `flowVariables: [{name: counter, label: Counter, type: integer, order: 1,
   mandatory: true, readonly: true, uiUniqueIdentifier: a2e2a13b-…}]`. The
   `sys_hub_flow_variable` read requests `mandatory,read_only,attributes` and
   unwraps the `display_value=all` envelopes for order/flags/identity.

Cleanup: the probe flow was deleted under the same lock; `flows list --query
nameLIKEjsn1102` returned 0. Two earlier probe runs in this session
(`jsn1102 fix probe 20261213162524`, `…162558`) were also deleted but their
update sets remain in progress; no update set was completed.

## Review-fix fixture coverage

Added to `cli/test/flow-variables-trigger-insertion.test.js`:

- condition through `trigger.inputs` resets derived metadata and passes
  read-back, including the derived `query_parse` predicate;
- `trigger.condition` plus `trigger.inputs.condition` is refused before any
  write;
- boolean/number inputs are sent as strings and match the read-back;
- display-value envelopes are unwrapped for variable order, mandatory,
  read-only and `uiUniqueId` identity, with `attributes` supplying
  `uiType`/`uiTypeLabel`;
- `inspectFlow` requests `mandatory,read_only,attributes` from
  `sys_hub_flow_variable`;
- mid-flow insertion renumbers a nested action and its parent logic block
  while preserving identities.

## Follow-up review-fix live verification (2026-12-13)

Re-ran against `dev506821` under the same `flock` lock with this worktree's
absolute `cli/bin/jsn.js`. Update set: `jsn1102 followup probe 20261213173843`
(`5099f68b4709d350adfb0b02d16d4309`), left in progress. The previous update set
and `global` scope were selected again afterwards, and both fixtures were
deleted under the same lock (`flows list --query nameLIKEjsn1102 followup`
returned 0).

Disposable draft fixtures: subflow `jsn1102 followup child 20261213173843`
(`3c99764f4785d350adfb0b02d16d43e8`) with one `record_id` input and output;
parent flow `jsn1102 followup parent 20261213173843`
(`18a932074709d350adfb0b02d16d43fd`) with a `daily` trigger and two subflow
steps at orders 1 and 2.

1. **Combined insertion refusal** — `flows update` with an `insert: true`
   entry at order 1 plus a second subflow entry at order 2 was refused with
   `A subflow insertion shifts existing step orders and cannot be combined
   with another subflow entry…`. The exported manifest after the attempt was
   structurally identical to the pre-attempt export: no write.
2. **Invalid table type refusal** — `{"trigger":{"table":123}}` was refused
   with `Flow update trigger table must be a non-empty string`; the exported
   manifest was again unchanged: no write.
3. **Logic-block renumbering** — inserted an `If` logic block at order 3, then
   inserted a subflow at order 1. The change log recorded `logic 3 → 4`,
   `subflow 2 → 3`, and `subflow 1 → 2`; the read-back returned the logic at
   order 4 with the native `flowlogic` type. The fixture now asserts that
   `type: "flowlogic"` discriminator on the exact update wire.
4. **Update variable read-back** — `{"flowVariables":[{"name":"probe_counter",
   "type":"integer"}]}` succeeded and the change log showed the inserted
   variable. The ProcessFlow read-back and the exported manifest both carried
   `probe_counter` as `integer`. A provider that acknowledges the insert but
   returns no variable is now a post-write failure, not a false success.

## Follow-up fixture coverage

Added to `cli/test/flow-variables-trigger-insertion.test.js`:

- insertion plus another subflow entry is refused before any write;
- numeric/boolean `trigger.table` values are refused before any write;
- the logic-order shift carries `type: "flowlogic"` on the wire;
- update flow-variable inserts are read back and verified, and an acknowledged
  but dropped insert fails instead of reporting success.
