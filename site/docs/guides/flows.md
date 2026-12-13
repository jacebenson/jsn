---
title: Flows and workflows
---

Search, inspect, create, clone, and publish Flow Designer flows—and inspect legacy Workflow Editor definitions.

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

`executions` matches the flow name recorded on each run; when names repeat or a flow was renamed, filter on `--query "flow=<flow sys_id>"`. Every run carries `age_seconds` from its start, whatever its state, measured to the instance's clock; `context.as_of` gives that time in UTC, and the list's terminal summary names it. `publish` and `clone` ask first in a terminal. With no terminal, add `--force` once the change is approved, and name the selected scope and update set with `--expect-scope` and `--expect-update-set`.

Use `jsn actions` to inspect Flow Designer actions; `jsn flows show` also inspects subflows.

## Flow definition search

Search across Flow Designer definitions (triggers, actions, inputs, pills, and scripts) from the terminal:

```bash
jsn flows search "incident"
jsn flows search "sys_user" --json
```

Results are cached per profile and respect your ServiceNow user's read permissions.

## Why a flow did not run

When a flow does not trigger as expected:

1. Check `jsn flows show "<name>"` to confirm `active=true`, `status=published`, and the trigger table/condition.
2. Check `jsn flows executions --query "name=<name>" --limit 10` for recent runs and error states.
3. Check the flow's `sys_scope` and whether the triggering record actually matched the trigger condition.

## Legacy Workflow Editor (read-only)

`jsn flows` targets **Flow Designer** (`sys_hub_flow`). For legacy **Workflow Editor** definitions (`wf_workflow`), use `jsn workflows`:

```bash
jsn workflows list
jsn workflows show "Change Request - Normal"
jsn workflows show "Change Request - Normal" --json
```

`workflows show` prints the published version's activities, transitions, and scripts. It inspects definitions only—not runtime execution contexts.
