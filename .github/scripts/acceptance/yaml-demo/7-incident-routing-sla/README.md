# Suite 7: incident routing, SLA resolution, repair guard

Status: offline schema validation passed. Live execution was **not** run; it is
blocked on the provider prerequisites below. No mocked pass is claimed.

## Provider prerequisites (must exist before a live run)

1. A write profile allowed to create/update/delete incidents and groups
   (`sys_user_group`, `incident`) and to read incident raw values.
2. Incident priority lookup (`dl_u_priority`) active with a rule for priority
   `3`; otherwise `incidents create --priority 3` refuses before writing.
3. SLA Management installed with background-script access for the profile:
   - `slas why` runs one read-only background script and returns each active
     incident SLA definition's verdict (active incident SLA definitions should
     exist to exercise attachment verdicts; the scenario does not hardcode a
     definition name or sys_id).
   - `slas repair` preview requires `com.snc.sla.repair.enabled` to be `true`
     and the platform `SLARepair` script include; it writes nothing without
     `--yes`. If the property is off or the include is missing, the scenario
     must fail honestly at that step.

## What the scenario proves

- Creates one uniquely named owned routing group and one incident routed to
  that exact group sys_id with priority `3` (`--priority` writes impact and
  urgency through the instance's priority lookup, never a direct priority
  field). Independent raw read verifies `assignment_group`, `priority`, `state`.
- Runs read-only SLA inspection on the exact incident (`slas task`, `slas why`),
  capturing the actual task-SLA count.
- Resolves the incident (`state=6` plus unique close notes) and independently
  reads back raw state, close notes, routing group and priority.
- Runs `slas repair <incident>` **preview** and asserts `dry_run: true`,
  `writes_performed: false`, exact incident identity, and that `slas task` still
  returns the same task-SLA count — proving the guard wrote nothing.
- Cleanup deletes the exact owned incident, verifies its sys_id is absent, then
  deletes the exact owned group (dependency order), verifies its sys_id is
  absent, and proves the captured scope/update-set context is unchanged.

## Command-source evidence

Read from `origin/main` at `1e50125f70248e05ef92047247341b651d038aaa`:

- `cli/src/commands/incidents.js` + `cli/src/commands/_ticket.js`:
  `incidents create --data-file --priority --field`, `update <number> --field`,
  `delete <number> --force` returning `{number, message: 'Incident deleted'}`,
  `list --query --columns --display-values raw`.
- `cli/src/priority-lookup.js`: `--priority` validates and writes `impact`/
  `urgency` from active `dl_u_priority` rules and verifies stored priority; a
  direct `priority` field write is refused.
- `cli/src/commands/groups.js`: `groups create --data-file`,
  `delete <sys_id> --force` returning `{identifier, message:'Group deleted'}`,
  `list --query --columns`.
- `cli/src/commands/slas.js`, `cli/src/slas.js`, `cli/src/slas-why.js`,
  `cli/src/slas-repair.js`: `slas task` (`task`, `count`), `slas why`
  (`task`, `more`, `more_task_slas`), `slas repair` preview returning
  `{dry_run:true, writes_performed:false, count, records:[{task,...}]}` and
  refusing when the repair property/include is unavailable.
- `cli/src/current-selection.js`: `scopes current` captured fields.

## Local offline validation

```sh
node .github/scripts/acceptance/yaml-demo/run.mjs \
  .github/scripts/acceptance/yaml-demo/7-incident-routing-sla/scenario.yaml --validate
# {"valid":true,"steps":12,"cleanup":5}
```
