---
title: Setup and authentication
---

Connect ServiceNow instances, manage profiles, and configure authentication.

## Connect an instance

Run the interactive setup wizard to create your first profile:

```bash
jsn setup
```

`jsn setup` asks for your instance URL, profile name, and authentication method (Basic, OAuth, or browser session). It then verifies the connection and saves the profile.

### Manage profiles

```bash
jsn auth status               # list configured profiles and check their credentials
jsn auth switch prod          # switch active default profile
jsn auth login                # refresh credentials or re-authenticate
```

Pass `-p <profile>` to any command to target a specific instance without changing the default.

### Headless or CI environments

To avoid storing credentials on disk (for CI or secret-manager injection), supply credentials via environment variables:

```bash
export SERVICENOW_INSTANCE_URL="https://dev12345.service-now.com"
export SN_USERNAME="admin"
export SN_PASSWORD="..."
```

For OAuth, set `SERVICENOW_OAUTH_TOKEN` to an access token instead of the username and password. jsn uses it when the profile has no auth method set or uses OAuth. For Bitwarden or other secret managers, inject those variables per command rather than storing plaintext secrets in shell history.

### Slow instances and HTTP timeouts

REST reads, login, and browser-session checks share one request budget:

```bash
jsn records list --table incident --timeout 180     # flag: this invocation
JSN_HTTP_TIMEOUT=180 jsn records list --table incident   # env: the shell/CI job
```

- Precedence is `--timeout` > `JSN_HTTP_TIMEOUT` > the built-in defaults (60s for REST, 30s for auth and browser-session verification).
- Values are whole seconds from 1 to 86400. A bad value is a usage error before any request is sent; jsn does not silently fall back.
- The budget bounds the whole request, including reading the response body. Node's `fetch` has no connect-only timeout, so there is no separate connect budget: a slow TLS handshake and a slow query share the same seconds.
- Commands that already take their own `--timeout` (`atf`, `eval`, `records watch`, background scripts) keep that meaning: it is a poll or script budget, not the HTTP budget. Set `JSN_HTTP_TIMEOUT` there when you need both.
- A budget over 300 seconds holds in jsn, but ServiceNow's load balancer drops a background script's request at five minutes on a hosted instance. The script runs on; jsn reports the drop, and `sys_script_execution_history` shows when it finished.
- jsn reports a timeout as `network_error` naming the effective budget. It does not mean the instance stopped working, so re-read before re-running a write.

### Corporate proxies

`jsn` sends every request through Node's global `fetch`, so you must enable a proxy in the environment Node starts with, not in jsn itself:

```bash
NODE_USE_ENV_PROXY=1 HTTPS_PROXY=http://proxy.corp.example:8080 jsn records list --table incident
```

- **Node 24 or newer** is required (that is already jsn's engine floor). `NODE_USE_ENV_PROXY=1` is the opt-in; `--use-env-proxy` is the same thing if you launch Node yourself.
- `HTTP_PROXY` and `HTTPS_PROXY` are read once at startup. Exporting the opt-in from a shell that already ran `jsn`, or setting it in a script after the process starts, has no effect. Put it in the shell profile or the CI job environment.
- `NO_PROXY` is a comma-separated list of hosts (or domain suffixes and `host:port` entries) that go direct. Use it for an internal instance a proxy cannot reach.
- If `HTTP_PROXY`/`HTTPS_PROXY` is set but the opt-in is missing, a failed request says so in its hint instead of leaving you with an opaque `fetch failed`. Nothing is retried and no request behavior changes.
- `auth login --browser` gives the proxy advice even with no proxy variable set, because the browser may have found a proxy by itself and loaded the page while jsn cannot reach the same instance. Its own connection to the local browser never goes through the proxy.
- Child processes have their own semantics: `curl` in the MID Server install path and the browser launch read their own proxy settings, and jsn does not control them. `jsn` also does not support PAC files, per-command proxy auth prompts, or a custom proxy agent.

## Authentication lifecycle review

- **Credential storage:** jsn stores credentials and short-lived sessions per profile in user-private files (`0700` directory, `0600` files on POSIX) under your global JSN config directory. It rejects symlinks and world/group-writable paths.
- **Profile isolation:** Switching profiles never reuses another profile's token or cookies.
- **No silent fallback:** If your configured auth method (OAuth, Basic, or browser session) fails, `jsn` stops and reports the error instead of silently falling back to another method.
- **Read-only diagnostics:** `jsn auth status` never mutates instance records or credentials.
- **Browser login:** `jsn auth login --browser` imports a verified browser session for the selected account.
- **TOTP / MFA:** Basic auth accounts with TOTP challenges prompt for the one-time code interactively when needed.