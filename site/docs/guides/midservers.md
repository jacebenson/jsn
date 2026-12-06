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
