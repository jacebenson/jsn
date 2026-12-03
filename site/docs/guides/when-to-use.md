---
title: When to use JSN
description: Appropriate uses for JSN — and when to stay in the ServiceNow UI instead.
---

# When to use JSN

JSN is a command-line interface for ServiceNow. Like any focused tool, it shines in some workflows and is the wrong tool for others.

## Good fits for JSN

- **Update-set and scoped-app development** where you want fast, repeatable record reads, script edits, diffs, and update-set completion from your terminal.
- **AI-agent-assisted changes** (Claude Code, Codex, Antigravity, etc.) that need structured JSON output, explicit dry-runs, and guardrails before mutating an instance.
- **Cross-instance comparisons and audits** (inventory, skipped updates, upgrade prep, ACL/table inspection) that would take dozens of clicks in the web UI.
- **Offline ServiceNow documentation lookup** (`jsn docs "..."`) before you even connect an instance.
- **CI, scripting, and repeatable runbooks** where commands should be reviewable in git.

## When to stay in the ServiceNow UI instead

- **Visual designers** such as Flow Designer drag-and-drop authoring, UI Builder canvas layout, or Service Portal visual layout tweaks.
- **One-off end-user ticketing** if you live in Next Experience / Workspace all day and don't need bulk or scripted operations.
- **Environments where API access is disabled** for your user role — JSN uses ServiceNow's standard REST/Table APIs and respects the exact same ACLs and roles as your account.

## Zero server-side footprint

JSN requires **no** ServiceNow plugin, **no** update set to install on the instance, and **no** middleware server. It talks directly from your machine to your instance using your configured profile.
