# Suite 10 — MID / ECC / discovery / IRE

Plain YAML scenario in the `yaml-demo` format. No host installation, no
credentials read, no fixed origin/profile in the YAML.

## Prerequisites (approved, live run)

- A write-enabled runtime `--profile` (the ECC probe queues one `ecc_queue`
  input row) whose user can read `ecc_agent`, `ecc_queue`, `ecc_agent_issue`,
  `mid_server_event`, and call the IRE preview API.
- A real MID Server on that instance with `status=Up` and `validated=true`.
  The scenario searches for it at runtime; it never hardcodes a name or id.
- Approval for one `HeartbeatProbe` ECC round-trip through that MID. The probe
  is queued as an ECC output row and its answer is read back with
  `midservers result`. ECC rows are platform history and are retained.
- An instance that supports `/api/now/identifyreconcile/query`. The IRE step
  is the supported read-only preview (no `--yes`), so it writes no CI.

## Unavailable gate — Discovery is not faked

There is no standalone discovery command in `jsn`. The documented path is an
ECC probe such as:

```text
jsn midservers execute <mid> --topic HorizontalDiscoveryProbe --source <ip> \
  --param patternId=<pattern> --skip-sensor
```

Running real discovery requires a real Up+validated MID Server, the Discovery
plugin/pattern installed and entitled, and an owned host to discover. Those
cannot be established from read-only profile data. This suite therefore
**does not include a discovery probe step**; the MID gate step only proves an
Up+validated MID exists, then exercises HeartbeatProbe and IRE preview. Do not
treat a passing run as discovery proof. Run discovery manually only against an
owned host with the plugin present and approved.

## Source-backed commands used

Read from `cli/src/commands/midservers.js`, `cli/src/commands/cmdb.js`,
`cli/src/cmdb-reconcile.js` and `--help` at the branch base:

```text
jsn scopes current --json
jsn midservers list --query "<encoded>" --columns ... --limit ... --json
jsn midservers issues <mid> --limit ... --json
jsn midservers events <mid> --limit ... --json
jsn midservers queue --older-than <window> --limit ... --json
jsn midservers execute <mid> --topic HeartbeatProbe --timeout <ms> --interval <ms> --json
jsn midservers result <output_sys_id> --wait 0 --json
jsn cmdb reconcile <ire-payload.json> --json            # preview: /api/now/identifyreconcile/query
```

`cmdb reconcile` without `--yes` posts to the query endpoint (`dry_run: true`,
`written: false`, `written_sys_ids: []`). The scenario passes a YAML asset
(`assets/reconcile-preview.yaml`) that the runner renders to a task-local JSON
file; the payload names one synthetic `cmdb_ci_server`.

## Retention

- The queued ECC output/input rows are retained platform history; this suite
  does not delete them.
- The IRE preview writes nothing, so it needs no cleanup.
- Cleanup verifies the saved scope/update-set context is unchanged.

## Run / validate

```sh
node <yaml-demo>/run.mjs \
  .github/scripts/acceptance/yaml-demo/10-mid-ecc-discovery-ire/scenario.yaml --validate

node <yaml-demo>/run.mjs \
  .github/scripts/acceptance/yaml-demo/10-mid-ecc-discovery-ire/scenario.yaml \
  --profile <runtime-profile> --expect-instance <https://instance> --require-admin
```
