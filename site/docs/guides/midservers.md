---
title: MID servers
---

Preflight, install, monitor, and manage ServiceNow MID Servers locally or over SSH.

## Installation preflight & direct ZIP install

```bash
# Check instance connectivity, user roles, and host prerequisites
jsn midservers preflight

# Install a MID Server directly from the ServiceNow ZIP
jsn midservers install --name "mid-prod-01" --dir /opt/servicenow/mid --yes
```

## Remote MID management over SSH

Manage remote Linux or Windows MID Server hosts over SSH:

```bash
jsn midservers list
jsn midservers show "mid-prod-01"
jsn midservers status "mid-prod-01" --host mid01.example.com
jsn midservers restart "mid-prod-01" --host mid01.example.com --yes
```

## ECC probes & queue backlog

Run an ECC probe against a MID Server or inspect the ECC queue backlog:

```bash
jsn midservers probe "mid-prod-01" --topic HeartbeatProbe
jsn midservers backlog --limit 25
```
