---
title: Flows and workflows
---

Search, inspect, create, clone, and publish Flow Designer flows—and inspect legacy Workflow Editor definitions.

## Flow Designer interactive commands

```bash
# List and inspect flows
jsn flows list --query "active=true"
jsn flows show "My Flow"
jsn flows executions "My Flow" --limit 10

# Create or publish a flow (previews without --yes)
jsn flows create --manifest flow.json --yes
jsn flows publish "My Flow" --yes

# Clone an inactive Draft flow
jsn flows clone "Source Flow" --name "New Flow" --yes
```

Use `jsn flowactions` and `jsn subflows` to inspect Flow Designer actions and subflows.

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
2. Check `jsn flows executions "<name>" --limit 10` for recent runs and error states.
3. Check the flow's `sys_scope` and whether the triggering record actually matched the trigger condition.

## Legacy Workflow Editor (read-only)

`jsn flows` targets **Flow Designer** (`sys_hub_flow`). For legacy **Workflow Editor** definitions (`wf_workflow`), use `jsn workflows`:

```bash
jsn workflows list
jsn workflows show "Change Request - Normal"
jsn workflows show "Change Request - Normal" --json
```

`workflows show` prints the published version's activities, transitions, and scripts. It inspects definitions only—not runtime execution contexts.
