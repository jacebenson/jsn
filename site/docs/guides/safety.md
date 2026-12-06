---
title: Safety and write guards
---

How `jsn` prevents accidental writes, enforces scope/update-set context, and gates destructive operations.

## Read-only profiles

Mark a profile as read-only during `jsn setup` (or in `config.json` with `"read_only": true`). Any mutating command against a read-only profile is blocked before making a write request. If `config.json` stops parsing after a hand edit, `jsn` exits 2 with the file's path and the parser's position until it is fixed; jsn never reads it as "no profiles" or writes over it. `--help`, `--version` and `jsn docs` still work because they never use the profiles.

`--instance <url>` without `--profile` uses the profile saved in your global configuration for that URL, so its read-only flag applies and errors name it. When several saved profiles use the URL, pass `--profile`. An instance with no saved profile, or one the active profile already targets, keeps the active profile's settings. `jsn auth` and `jsn setup` treat an instance argument as their own and keep the active profile.

## Preview before writing

High-impact and bulk mutations preview what they will change by default and require `--yes` to execute:

```bash
# Preview only (writes nothing)
jsn records bulk --table incident --query "active=true^priority=5" -f priority=4

# Execute the write
jsn records bulk --table incident --query "active=true^priority=5" -f priority=4 --yes
```

## Update-set and scope capture checks

Before writing developer artifacts (scripts, business rules, UI policies, catalog scripts, etc.), `jsn` verifies your active scope and update set so changes are not accidentally captured in `Default` or the wrong scope.

Use `jsn updatesets use "<name>"` to select your target update set before making development changes.

## Skipped update review

When an upgrade or update-set commit skips a record, review and resolve it with confirmation tokens:

```bash
jsn updatesets skipped list
jsn updatesets skipped show <sys_id>
jsn updatesets skipped resolve <sys_id> --action revert --confirm <token>
```

Review the preview output first, then pass the returned confirmation token to apply the selected resolution.

## Preferences & operation policies

You can configure per-operation policies (`allow`, `confirm`, `deny`) and AI agent presets (`AI:0`, `AI:R`, `AI:W`, `AI:X`) in your preferences. See [Preferences](/docs/preferences/) and [AI agents](/docs/agents/).
