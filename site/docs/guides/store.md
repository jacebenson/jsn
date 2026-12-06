---
title: ServiceNow Store applications
---

Inspect installed and available ServiceNow Store applications and manage updates from the terminal.

## Commands

```bash
# List Store applications
jsn store list
jsn store list --tab installed

# Inspect one application and its available versions
jsn store show "Flow Designer"

# Preview, then install or update (asks first; with no terminal, add --force once approved)
jsn store install <app_id> --version <version> --dry-run
jsn store install <app_id> --version <version>
jsn store update <app_id> --version <version>
```

## Permissions & notes

- Requires an admin account with access to the ServiceNow Application Manager / App Client APIs.
- Read commands (`list`, `search`, `show`, `status`, `compare`) are safe on read-only profiles.
- Lifecycle mutations (`install`, `update`) ask before they start the platform job; `--dry-run` reports the intended operation and sends nothing.
- Availability of specific Store apps depends on your instance's entitlements and Store connectivity.
