---
title: Security and IT approval
---

A concise reference for InfoSec reviewers, IT administrators, and ServiceNow platform owners evaluating `@jacebenson/jsn`.

## Summary

- **100% local execution:** `jsn` is a Node.js CLI that runs on the user's machine. There is no hosted backend, proxy, or SaaS service in the middle of your ServiceNow traffic.
- **Direct HTTPS to your instance:** Requests go directly from the workstation to your configured ServiceNow instance URL(s) using standard ServiceNow REST APIs.
- **No ACL bypass:** Every call authenticates as the user's configured ServiceNow account and is subject to existing ServiceNow roles, ACLs, and audit logging.
- **No telemetry and no built-in LLM calls:** `jsn` does not collect usage telemetry or analytics, and it does not call OpenAI, Anthropic, or any other AI provider.
- **Open source, minimal footprint:** MIT-licensed ESM JavaScript (`github.com/jacebenson/jsn`) with Node.js 24+ and four runtime dependencies (`commonmark`, `js-yaml`, `saxes`, `turndown`).

## Network and outbound connections

During normal operation, `jsn` only connects to the ServiceNow instance URL configured in the active profile.

| Destination | When it is contacted | Data sent | How to disable |
| --- | --- | --- | --- |
| Your ServiceNow instance (`https://<instance>`) | On any instance command | Authenticated REST/session requests for the command run | Required for instance commands |
| `https://registry.npmjs.org/@jacebenson/jsn/latest` | Optional background version check | Package name only (no instance data or credentials) | `JSN_NO_VERSION_CHECK=1` |
| `https://jsn.jace.pro` | Only when a user explicitly runs `jsn docs` snapshot/search commands | Public documentation queries or snapshot downloads (never instance data or credentials) | Do not run `jsn docs` remote commands |

To disable both the npm version check and local AI skill drift checks in managed environments, set:

```bash
export JSN_NO_VERSION_CHECK=1
export JSN_NO_SKILL_CHECK=1
```

### Corporate proxies

`jsn` uses Node 24's built-in `fetch`, so corporate proxies are configured through standard Node environment variables:

```bash
NODE_USE_ENV_PROXY=1 HTTPS_PROXY=http://proxy.corp.example:8080 jsn records list --table incident
```

Use `NO_PROXY` for internal instances that should bypass the proxy. See [Setup and authentication](/docs/setup/#corporate-proxies) for details.

## Authentication and credential storage

- **Supported methods:** OAuth, Basic authentication (including interactive TOTP/MFA prompts), and verified browser session import (`jsn auth login --browser`).
- **Local storage permissions:** Per-profile credentials and short-lived sessions are stored in user-private files (`0700` directory, `0600` files on POSIX) under the user's global JSN config directory. Symlinks and group/world-writable paths are rejected.
- **Zero-disk / secret-manager mode:** For CI or secret-manager injection (e.g., Vault, 1Password, Bitwarden), supply `SERVICENOW_INSTANCE_URL` with `SERVICENOW_OAUTH_TOKEN` (or `SN_USERNAME` / `SN_PASSWORD`) via environment variables so nothing is written to disk.
- **Profile isolation:** Switching profiles never reuses another profile's token or cookies, and `jsn` never silently falls back to a different auth method if the configured one fails.

## Guardrails for ServiceNow environments

- **Read-only profiles:** Mark production or sensitive profiles with `"read_only": true` (or during `jsn setup`). Mutating commands are blocked locally before any write request is sent.
- **AI agent access presets:** Per-profile presets (`AI:0`, `AI:R`, `AI:W`, `AI:X`) restrict what AI coding tools can invoke through `jsn` (for example, `jsn auth modify prod --ai-access AI:R` for read-only agent access).
- **Preview and confirmation gates:** Bulk and high-impact operations preview before writing (`records bulk` previews until `--execute`), and destructive actions require interactive confirmation, `--force`, `--yes`, or a preview-issued `--confirm <token>`.
- **Update-set and scope checks:** Before writing developer artifacts (scripts, business rules, UI policies, etc.), `jsn` checks the active scope and update set so changes are not accidentally captured in `Default` or the wrong scope.

See [Safety and write guards](/docs/safety/) and [Preferences](/docs/preferences/) for full configuration details.

## Supply chain and enterprise installation

- **Source code:** [github.com/jacebenson/jsn](https://github.com/jacebenson/jsn) (MIT license)
- **Package:** `@jacebenson/jsn` on npm (pure JavaScript, no native addons or post-install compiled binaries)
- **Runtime:** Node.js `>=24.0.0`
- **Pinning and internal registries:** Organizations can mirror `@jacebenson/jsn` in an internal registry (Artifactory, Nexus, Verdaccio) and pin an exact version:

```bash
npm install -g @jacebenson/jsn@<exact-version>
```

## Quick FAQ for security reviewers

- **Does `jsn` send ServiceNow data to an LLM or third-party server?**
  No. `jsn` is a local CLI with no LLM integration of its own. If a developer runs `jsn` from an AI coding assistant, any data shared with that model is governed solely by the organization's approved AI tool.
- **Can `jsn` bypass ServiceNow ACLs or audit logs?**
  No. It calls standard ServiceNow APIs using the authenticated user's account, so all ServiceNow ACLs, roles, and transaction logs apply normally.
- **Can we restrict `jsn` to sub-production or read-only use?**
  Yes. Configure production profiles with `"read_only": true` (and `--ai-access AI:R` or `AI:0` if AI agents are used), or only grant API access on sub-production instances.
- **Does `jsn` collect telemetry?**
  No.
