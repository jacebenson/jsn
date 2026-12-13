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
