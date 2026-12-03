---
title: Install JSN
---

Install `@jacebenson/jsn` globally with npm or run an unreleased branch from GitHub.

## Install

```bash
npm install -g @jacebenson/jsn
jsn --version
```

Requires current Node.js LTS on macOS, Linux, or Windows. Installing also copies the AI agent skill file to `~/.agents/skills/servicenow/SKILL.md`.

### Upgrade

```bash
npm install -g @jacebenson/jsn@latest
```

### Install from GitHub (unreleased builds)

The publishable package lives in `cli/`:

```bash
git clone https://github.com/jacebenson/jsn.git
cd jsn/cli
npm ci
node bin/jsn.js --version
```

## Next steps

- Run `jsn setup` to connect your first instance ([Setup](/docs/setup/)).
- For MID Server installation, see [MID servers](/docs/midservers/).
