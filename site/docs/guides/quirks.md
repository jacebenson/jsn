---
title: Quirks and Gotchas
subtitle: Known caveats, corporate network gotchas, and platform constraints when using JSN.
---

Every tool has sharp edges. Here are the ones most likely to bite you on a real work machine or enterprise ServiceNow instance.

## 1. Corporate proxies, TLS inspection, and `jsn update`

On corporate laptops (especially behind Zscaler, Netskope, or an internal npm registry mirror):
- `jsn update` checks the npm registry over HTTPS and then invokes `npm install -g`. If bare Node `fetch` cannot reach `registry.npmjs.org` (proxy or custom CA), `jsn update` will fail and print the manual `npm` commands.
- You can always update or switch channels directly with npm:
  - Stable: `npm install -g @jacebenson/jsn@latest`
  - Dev: `npm install -g @jacebenson/jsn@dev`

## 2. Permissions and ACLs are never bypassed

JSN authenticates as your ServiceNow user. If a table, field, or REST endpoint is blocked by an ACL or missing role on your account, JSN will report the platform's response rather than working around it.

## 3. Update sets and application scope matter

ServiceNow tracks configuration changes in your current update set and application scope.
- Check your active update set before mutating configuration records (`jsn auth status --context`).
- Operational records (like incidents) are not captured in update sets; configuration records are.

## 4. Windows terminal and credential storage

- On Windows, global npm binaries are `.cmd` shims (`jsn.cmd`, `npm.cmd`). Make sure your npm global bin directory is on `PATH`.
- In `cmd.exe` and PowerShell 5.1, an unquoted `>` or `<` inside `--query` is redirection, not an operator: the shell cuts the filter there and writes the rest to a file. Keep the operator inside quotes, or use the relative operator (`sys_created_onRELATIVEGT@day@ago@7`). Jsn refuses a filter that arrives cut short (a lone field name, or a trailing `>`, `>=`, `<`, `<=`) instead of running it unfiltered. See the [Records guide](/docs/records/).
- JSN stores credentials in user-private files under your global JSN config directory (rejecting symlinks and unsafe permissions). For CI or secret managers, pass credentials via environment variables instead; see the [Setup guide](/docs/setup/).

## 5. Offline docs index vs. live instance

`jsn docs` searches a local, pre-built SQLite snapshot of ServiceNow documentation. It works offline and without an instance, which means it reflects the indexed release rather than custom tables or plugins on your specific instance.
