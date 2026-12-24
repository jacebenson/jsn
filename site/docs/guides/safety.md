---
title: Safety and write guards
---

How `jsn` prevents accidental writes, enforces scope/update-set context, and gates destructive operations.

## Read-only profiles

Mark a profile as read-only during `jsn setup` (or in `config.json` with `"read_only": true`). Any mutating command against a read-only profile is blocked before making a write request. `jsn cmdb reconcile` without `--yes` or `--force` still runs: it asks the engine what it would do and writes nothing. So does `jsn cmdb reconciliation recompute` without `--execute`, and `jsn eval rollback` without `--yes` or `--force`, which shows the operations the script run recorded, by table. If `config.json` stops parsing after a hand edit, `jsn` exits 2 with the file's path and the parser's position until it is fixed; jsn never reads it as "no profiles" or writes over it. `--help`, `--version` and `jsn docs` still work because they never use the profiles.

`--instance <url>` without `--profile` uses the profile saved in your global configuration for that URL, so its read-only flag applies and errors name it. When several saved profiles use the URL, pass `--profile`. An instance with no saved profile, or one the active profile already targets, keeps the active profile's settings. `jsn auth` and `jsn setup` treat an instance argument as their own and keep the active profile.

## Preview before writing

Writes do not share one preview or confirmation flag. `records bulk` previews until you pass `--execute`:

```bash
# Preview only (writes nothing)
jsn records bulk --table incident --query "active=true^priority=5" -f priority=4

# Execute the write (asks first; with no terminal, add --yes once approved)
jsn records bulk --table incident --query "active=true^priority=5" -f priority=4 --execute
```

- `records delete`, `flows publish`, `flows clone`, `store install` and `store update` ask first in a terminal; elsewhere they refuse until you pass `--yes`. On a profile with confirmations turned off (`jsn auth modify <profile> --no-confirm-deletes`), none of them, nor `records bulk --execute`, needs `--yes`. `store install` and `store update` preview with `--dry-run`.
- `--yes` and `--force` both confirm: where a command asks first, either answers it, and where a command previews until `--yes`, either one writes. `--force` can do more: it also approves a write into Global + Default (where a command that previews still needs its own `--yes`), sends Force Kill in `transactions kill`, replaces local edits in `app pull`, removes leftover files in `app convert`, and reinstalls in `upgrade`. `--yes` does none of those.
- `records update-many` and `records delete-many` preview until you pass `--yes`; `delete-many` also needs `--expect-count`.
- `cleanup update` previews how many records a table cleanup rule would delete until you pass `--yes`; with `--dry-run` it needs no scope or update set.
- `cmdb identifiers` and `cmdb reconciliation` `apply` and `remove` ask first. Their `plan <file>` and `remove --dry-run` show the same changes, need no scope or update set, and write nothing.
- `updatesets import`, `retrieve`, `preview` and `commit` take `--yes`. `updatesets move` previews until you pass `--expect-count` and `--yes`.
- `skipped-updates process` and `customizations revert` take the `--confirm <token>` their preview prints.

## Update-set and scope capture checks

Before writing developer artifacts (scripts, business rules, UI policies, catalog scripts, etc.), `jsn` verifies your active scope and update set so changes are not accidentally captured in `Default` or the wrong scope.

Name the target on the write with `--expect-scope` and `--expect-update-set`. When another scope or update set is selected, the write selects the named pair first (as `jsn updatesets set "<name>"` would), checks it again and leaves it selected, and says so; it does this before the command's own checks, so a preview or a refused write can leave the pair selected. A pair whose update set belongs to another application, is not in progress, or is Global + Default is refused before anything is switched.

## Skipped update review

When an upgrade or update-set commit skips a record, review and resolve it with confirmation tokens:

```bash
jsn skipped-updates list
jsn skipped-updates review <sys_id>
jsn skipped-updates preview --ids <sys_id> --action revert
jsn skipped-updates process --ids <sys_id> --action revert --confirm <token>
```

Review the preview output first, then pass the returned confirmation token to apply the selected resolution.

## Preferences & operation policies

Preferences turn off the create, update and delete operations JSN classifies (`operations.create`, `operations.update`, `operations.delete`); `records bulk` is not classified, so `operations.update false` does not stop it. AI agent presets (`AI:0`, `AI:R`, `AI:W`, `AI:X`) are set per profile, for example `jsn auth modify <profile> --ai-access AI:R`. See [Preferences](/docs/preferences/) and [AI agents](/docs/agents/).
