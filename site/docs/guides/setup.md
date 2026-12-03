---
title: Setup and authentication
---

Connect ServiceNow instances, manage profiles, and configure authentication.

## Connect an instance

Run the interactive setup wizard to create your first profile:

```bash
jsn setup
```

`jsn setup` asks for your instance URL, profile name, and authentication method (Basic, OAuth, or browser session), then verifies the connection and saves the profile.

### Manage profiles

```bash
jsn instances list            # list configured profiles
jsn instances use prod        # switch active default profile
jsn auth status               # check current session and credentials
jsn auth login                # refresh credentials or re-authenticate
```

Pass `-p <profile>` to any command to target a specific instance without changing the default.

### Headless or CI environments

To avoid storing credentials on disk (for CI or secret-manager injection), supply credentials via environment variables:

```bash
export SN_INSTANCE_URL="https://dev12345.service-now.com"
export SN_USERNAME="admin"
export SN_PASSWORD="..."
```

For OAuth, set `SN_CLIENT_ID`, `SN_CLIENT_SECRET`, and `SN_AUTH_METHOD=oauth`. For Bitwarden or other secret managers, inject those variables per-command rather than storing plaintext secrets in shell history.

## Authentication lifecycle review

- **Credential storage:** Credentials and short-lived sessions are stored per profile in user-private files (`0700` directory, `0600` files on POSIX) under your global JSN config directory; symlinks and world/group-writable paths are rejected.
- **Profile isolation:** Switching profiles never reuses another profile's token or cookies.
- **No silent fallback:** If your configured auth method (OAuth, Basic, or browser session) fails, `jsn` stops and reports the error instead of silently falling back to another method.
- **Read-only diagnostics:** `jsn auth status` and `jsn instances list` never mutate instance records or credentials.
- **Browser login:** `jsn auth login --browser` imports a verified browser session for the selected account.
- **TOTP / MFA:** Basic auth accounts with TOTP challenges prompt for the one-time code interactively when needed.
