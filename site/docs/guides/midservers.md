---
title: MID servers
---

Preflight, install, monitor, and manage ServiceNow MID Servers locally or over SSH.

## Installation preflight & direct ZIP install

```bash
# Install and verify a MID Server directly from the ServiceNow ZIP
jsn midservers add --name "mid-prod-01" --install-method direct --directory /opt/servicenow/mid

# Trust it through the platform Validate action
jsn midservers validate "mid-prod-01"
```

## Remote MID management over SSH

Manage remote Linux or Windows MID Server hosts through a configured SSH alias:

```bash
jsn midservers list
jsn midservers show "mid-prod-01"
jsn midservers add --name "mid-prod-01" --ssh mid01 --install-method docker
jsn midservers logs "mid-prod-01" --ssh mid01 --tail 100
jsn midservers stop "mid-prod-01" --ssh mid01
jsn midservers start "mid-prod-01" --ssh mid01
```

## ECC probes & queue backlog

Run an ECC probe through a MID Server or inspect the ECC queue backlog:

```bash
jsn midservers execute "mid-prod-01" --topic HeartbeatProbe
jsn midservers queue --limit 25
```

With `--json`, `execute` returns `mid_server`, `topic`, `source`, `output_sys_id`, `input_sys_id`, `state`, `error` (the instance's processing error on a good answer, such as `No sensors defined`), `stdout`, `stderr`, `payload` and `url`, each a plain string. The text view prints the answer's stdout, or for a probe with none, the payload's size; `--full` prints the whole payload.

Piped with no format option, a probe other than `Command` replies in about 1 KB or less: `payload_bytes` in place of `payload`, and a `notice` with the command that saves the whole answer, `jsn midservers result <output sys_id> --out <file>`, which reads it without running the probe again. `stdout` or `stderr` over 150 characters is replaced by `stdout_bytes` or `stderr_bytes`. An answer in an attachment that sensors may delete is still sent whole; `--skip-sensor` keeps the attachment, so its reply is short. A script that reads `payload` from a pipe passes `--json`, `--full` or `--get data.payload`.

`--no-wait` queues the probe and returns at once with its `output_sys_id` and the command that collects the answer. `jsn midservers result <output sys_id>` checks once, or waits up to `--wait <ms>`, and reports the answer in the same shape as a waited `execute`. It only reads, so it runs on a read-only profile.

To run a probe again exactly as it was sent, name its ECC output row: `jsn midservers execute --from <output sys_id>` queues a new row with the same topic, name, source, MID Server and parameters, and `--param name=value` changes one. Name a MID Server as well to run it on another one. `--from` refuses a row whose payload holds more than name and value parameters, so a copy is never cut down.

When a MID Server's answer is too large for the payload field, the ECC input's payload reads `<see_attachment/>` and the answer is in an attachment on that row. `execute` reads an attachment named `ecc_queue.xml` or `payload` and uses it as the answer. An answer over 10 MiB is refused with the `jsn attachments download` command that saves it instead. Discovery sensors delete an input's attachments once they process it, so run a Discovery probe with `--skip-sensor` to be sure the answer is still there to read.
