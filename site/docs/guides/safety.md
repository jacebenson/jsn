---
title: Safety and write guards
---

How `jsn` prevents accidental writes, enforces scope/update-set context, and gates destructive operations.

## Read-only profiles

Mark a profile as read-only during `jsn setup` (or in `config.json` with `"read_only": true`). Any mutating command against a read-only profile is blocked before making a write request.

## Preview before writing

Writes do not share one preview or confirmation flag; each command's `--help` names its own. `records bulk` previews until you pass `--execute`:

```bash
# Preview only (writes nothing)
jsn records bulk --table incident --query "active=true^priority=5" -f priority=4

# Execute the write (asks first; with no terminal, add --force once approved)
jsn records bulk --table incident --query "active=true^priority=5" -f priority=4 --execute
```

- `records delete`, `flows publish`, `flows clone`, `store install` and `store update` ask first in a terminal; elsewhere they refuse until you pass `--force`. `store install` and `store update` preview with `--dry-run`.
- `updatesets import`, `preview` and `commit` take `--yes`.
- `skipped-updates process` and `customizations revert` take the `--confirm <token>` their preview prints.

## Update-set and scope capture checks

Before writing developer artifacts (scripts, business rules, UI policies, catalog scripts, etc.), `jsn` verifies your active scope and update set so changes are not accidentally captured in `Default` or the wrong scope.

Use `jsn updatesets set "<name>"` to select your target update set before making development changes.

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

Preferences turn each operation (`operations.create`, `operations.update`, `operations.delete`) on or off. AI agent presets (`AI:0`, `AI:R`, `AI:W`, `AI:X`) are set per profile, for example `jsn auth modify <profile> --ai-access AI:R`. See [Preferences](/docs/preferences/) and [AI agents](/docs/agents/).
