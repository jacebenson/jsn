---
title: ServiceNow Store applications
---

Inspect installed and available ServiceNow Store applications and manage updates from the terminal.

## Commands

```bash
# List Store applications
jsn store list
jsn store list --query "installed=true"

# Inspect one application and its available versions
jsn store show "Flow Designer"
jsn store versions "Flow Designer"

# Install, update, or repair (previews without --yes)
jsn store install <app_id> --version <version> --yes
jsn store update <app_id> --version <version> --yes
```

## Permissions & notes

- Requires an admin account with access to the ServiceNow Application Manager / App Client APIs.
- Read commands (`list`, `show`, `versions`) are safe on read-only profiles.
- Lifecycle mutations (`install`, `update`, `repair`, `uninstall`) preview by default and require `--yes` to start the platform job.
- Availability of specific Store apps depends on your instance's entitlements and Store connectivity.
