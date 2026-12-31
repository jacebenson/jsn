---
title: Flows and workflows
---

Search, inspect, create, clone, and publish Flow Designer flows. You can also inspect legacy Workflow Editor definitions.

## Flow Designer interactive commands

```bash
# List and inspect flows
jsn flows list --query "active=true"
jsn flows show "My Flow"
jsn flows executions --query "name=My Flow" --limit 10

# Create a draft flow, then publish it
jsn flows create --data-file flow.json
jsn flows publish "My Flow"

# Clone an inactive Draft flow
jsn flows clone "Source Flow" --name "New Flow"
```

`executions` matches the flow name recorded on each run; when names repeat or a flow was renamed, filter on `--query "flow=<flow sys_id>"`. Every run carries `age_seconds` from its start, whatever its state, measured to the instance's clock; `context.as_of` gives that time in UTC, and the list's terminal summary names it. `executions show <context>` gives one run's `age_seconds` the same way, and `jsn platform time` prints the clock itself. `publish` fails with the instance's reason when a flow does not compile, and fails when the flow is still a draft afterwards. `publish` and `clone` ask first in a terminal. With no terminal, add `--yes` once the change is approved, and name the selected scope and update set with `--expect-scope` and `--expect-update-set`.

Use `jsn actions` to inspect Flow Designer actions. `jsn flows show` also inspects subflows.

## Flow definition search

Search across Flow Designer definitions (triggers, actions, inputs, pills, and scripts) from the terminal:

```bash
jsn flows search "incident"
jsn flows search "sys_user" --json
```

Results are cached per profile and respect your ServiceNow user's read permissions.

## Why a flow did not run

When a flow does not trigger as expected:

1. Run `jsn flows show "<name>"` to confirm `active=true`, `status=published`, and the trigger table/condition.
2. Run `jsn flows executions --query "name=<name>" --limit 10` to check recent runs and error states.
3. Check the flow's `sys_scope` and whether the triggering record actually matched the trigger condition.

## Authoring flow manifests

`jsn flows create --help` prints a complete manifest whose later steps use an earlier one. Refer to a step's output by its order, `{{step_1.record}}`, or by its name when only one step has it, `{{Create Record_1.record}}`. The trigger's outputs are `{{Created_1.current}}` and so on. An If condition is a pill followed directly by `=`, `!=`, `<`, `>`, `<=`, `>=`, `LIKE`, `NOT LIKE`, `ISEMPTY` or `ISNOTEMPTY`, the operators a flow can run: `{{step_1.record}}ISNOTEMPTY`, `{{Created_1.current.priority}}=1`. A pill or condition that does not resolve is refused before anything is written, with the pills that do.

If creation fails part way, jsn removes the draft it made. A draft whose steps were already saved is kept, and the error gives the `jsn flows delete` command.

To change a flow, export it, edit the file and send it back. `jsn flows update` takes the file as exported and writes only what differs; `--preview` lists the differences without writing, and an unchanged file writes nothing:

```bash
jsn flows export "Escalate stale incidents" --out flow.json
jsn flows update "Escalate stale incidents" --data-file flow.json --preview
jsn flows update "Escalate stale incidents" --data-file flow.json
```

A manifest can also hold only the changes; `jsn flows update --help` prints one. A saved step is found by its `order` alone, or by its exported `type` when only one step has that name. An order no step has adds a step and needs a `type`. A new step goes inside a block with `parentOrder`, the block's order. An Else or Else If goes beside its If, so it takes the If's own `parentOrder`, or none when the If has none; one placed inside its If is refused. In a flow that already has an error handler, an export leaves out the parent of a top-level step: give a new one `"parentOrder": "0"`. Anything an exported manifest leaves out is kept and listed in the result. Remove a step with `"deleteSteps": [3]`; a step that stays and uses a deleted one is refused until it is given another value. To replace a step, list its order in `deleteSteps` and edit its entry: steps that use it follow the replacement. That is also how to change the values of a saved Set Flow Variables or Assign Subflow Outputs step. A flow's name, description, type and `runAs` are not changed by `update`; a manifest that differs there is refused. Change who a flow runs as with `jsn flows settings` (below).

`jsn flows create` also accepts an export, under a new `name`. Exported pills name steps by order, so they follow the steps into the new flow.

- **Flow variables** are part of a creation manifest and are also accepted by `update`. Each entry is `{ name, label, type, order, mandatory, readonly }`; `uiUniqueIdentifier` is accepted when replaying an export so references stay stable. Both paths write them in the same patch as the other changes and verify each inserted variable in the ProcessFlow read-back, refusing a provider acknowledgement that did not persist it.
- **Trigger edits** cover every family the picker offers for creation (`record_create`, `record_update`, `record_create_or_update`, `daily`, `weekly`, `monthly`, `repeat`, `run_once`, `email`, `knowledge_management`, `service_catalog`, `sla_task`, `remote_table_query`). `update` edits declared inputs by name (`trigger.inputs`) or the `table`/`condition` shortcuts where the saved trigger declares them; the table shortcut must be a non-empty string. Changing the trigger family would replace the trigger instance and is refused before any write.
- **Mid-flow insertion**: add `"insert": true` to a `subflows` entry whose `order` is already occupied. Existing steps at and after that order shift up by one, keeping their identities, nesting, connections and input values. Insertion is its own update: it cannot be combined with actions, logic, trigger, stage, variable or another subflow entry in the same manifest, and only one insertion is accepted per update.

## Who a flow runs as, and which records start it

`jsn flows show` and `jsn flows export` say whether a flow runs as the user who started it (`runAs` `user`, the default) or as the system user (`system`). Change it with `jsn flows settings`, which previews until `--yes`:

```bash
jsn flows settings "Escalate stale incidents" --run-as system
jsn flows settings "Escalate stale incidents" --run-as system --yes
```

The write goes to the flow record and is captured in an update set, so it needs `--expect-scope` and `--expect-update-set` as `update` does. A published flow runs its published snapshot, which keeps the old value until the flow's steps are next saved (with `update` or in Flow Designer) and it is published; publishing with no other change does not apply it. The result says when this applies. Inbound email flows always run as the user who started them.

A record trigger fires only for records in its own table unless its `run_on_extended` input is on. When it is off and other tables extend the trigger's table, `create`, `update` and `show` say how many, and give the `update` that includes them.

Remaining limitations: publishing/activation is a separate command, and a flow whose trigger type or logic block has no creation contract is still reported in `unsupported` by `flows export` rather than silently dropped. Preview and read-only runs write nothing.

## Legacy Workflow Editor (read-only)

`jsn flows` targets **Flow Designer** (`sys_hub_flow`). For legacy **Workflow Editor** definitions (`wf_workflow`), use `jsn workflows`:

```bash
jsn workflows list
jsn workflows show "Change Request - Normal"
jsn workflows show "Change Request - Normal" --json
```

`workflows show` prints the published version's activities, transitions, and scripts. It inspects definitions only, not runtime execution contexts.