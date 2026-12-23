---
title: CLI guide
subtitle: Command discovery and everyday ServiceNow workflows from the terminal.
---

`jsn` is a command-line interface for ServiceNow. Use it standalone or with AI agents (Claude Code, OpenCode, Cursor, Copilot).

### Install & connect

```bash
npm install -g @jacebenson/jsn
jsn setup
```

Requires current Node.js LTS on macOS, Linux, or Windows. See [Install](/docs/install/) and [Setup](/docs/setup/) for OAuth, browser login, and profile configuration.

### Discover commands

```bash
jsn --help                  # top-level commands
jsn find "update set"       # search commands by topic or table
jsn records --help          # subcommands and flags for any family
jsn incidents create --help # exact flags for a subcommand
```

### Everyday workflows

```bash
# Tickets & records
jsn incidents list --query "priority=1^active=true" --limit 20
jsn incidents show INC0010001
jsn incidents create -d "VPN down" --priority 2   # writes the impact and urgency that give priority 2
jsn records list --table sys_user --query "active=true" --limit 20
jsn records create --table incident -f short_description="VPN down" -f urgency=2
jsn records watch --table incident --identifier INC0010001 --timeout 300 --json

# Update sets & scripts
jsn updatesets list --query "state=in progress"
jsn updatesets set "My Feature"
jsn eval --script "gs.info('hello')"
jsn logs follow

# Flows & catalog
jsn flows list --query "active=true"
jsn catalogitems list --query "nameLIKElaptop" --columns sys_id,name,sys_scope
jsn cataloguipolicies show "When Is email active is True"
```

### Command families

- **Work & ITSM** — `incidents`, `changes`, `tasks`, `requests`, `knowledge`, `cmdb`, `slas`
- **Analytics**: `dashboards` (Platform Analytics), `reports`, `pawidgets` (`list`, `show`, `usage`, `audit`, `create`, `update`, `migrate`; legacy Core UI widgets)
- **Data** — `records` (`list`, `get`, `create`, `update`, `delete`, `aggregate`, `bulk`, `watch`), `attachments` (`list`, `download`, `download-all`, `upload`, `replace`, `delete`), `diff record`, `tables`, `columns`, `cleanup` (`list`, `show`, `preview`, `update`), `includes`, `import` (`list`, `show`, `load`, `transform`, `runs`, `maps`), `logs` (`list`, `show`, `follow`), `pa` (`health`, `runs`, `diagnostics`, `usage`, `cache`, `snapshots`, `signals`), `snippets` (`save`, `run`), `users`, `groups`
- **Development** — `updatesets`, `rules`, `scriptactions`, `scheduledjobs`, `restmessage`, `scrapi`, `eval`, `graphql`, `atf`, `app`
- **AI**: `aiagents` (`list`, `show`, `workflows`, `runs`, `audit`; `create`, `update`, `create-tool`, `update-tool`, `add-tool`, `update-tool-link`, `create-workflow`, `update-workflow`, `create-trigger`, `update-trigger`), `mcpservers` (`list`; `add-scope`, `update-scope`, `add-client`, `update-client`)
- **User Experience** — `forms`, `lists`, `clientscripts`, `uipolicies`, `datapolicies`, `catalogscripts`, `cataloguipolicies`, `uiactions`, `workspaces`, `vatopics` (`list`, `show`, `audit`, `update`), `announcements` (`list`, `show`, `audit`; `portal` and `banner` `create`, `update`, `expire`), `sppages` (`tree`, `update`, `add-widget`, `move-widget`, `remove-widget`, `set-options`), `spwidgets` (`where`, `update`, `pull`, `schema-set`, `options-audit`, `run`, `clone`), `portals` (`list`, `show`, `menu`, `theme`, `audit`, `update`, `theme-set`, `menu-create`, `menu-update`, `item-add`, `item-update`)
- **Catalog & Automation** — `catalogitems` (`list`, `show`, `variables`), `flows`, `actions`, `notifications`, `events`
- **Access & Platform** — `acls` (`for <table>.<field>` lists every ACL on a field, per operation; `create --role`, `add-role` and `remove-role` set an ACL's required roles), `roles`, `scopes`, `properties`, `privileges`, `userroles`, `usercriteria`, `midservers`, `discovery` (`classifiers`, `portprobes`, `functions`, `behaviors`, `patterns`, `prepost`, `customops`, `customparsers`; read-only), `plugins`, `store`, `scan`, `aisearch` (`status`, `apps`, `profile`), `nowassist` (`list`, `show`, `audit`; `activate`, `deactivate`, `in-product` and `set` preview until `--yes`), `assistants` (Virtual Agent assistants: `list`, `show`, `channels`, `audit`, `create`, `update`, `set-topic`, `promote`, `add-search`, `set-message`, `command-off` and their opposites), `ailogs` (`conversations`, `conversation`, `conversation-stats`, `calls`, `call`, `usage`, `assists`), `auth`

### Output, profiles & safety

- **Output:** `--json` for machine-readable output, `--fields a,b,c` to limit columns, `--get data.sys_id` to extract a single value. See [Output formats](/docs/output/).
- **Profiles:** `-p <profile>` targets a specific instance profile.
- **Safety:** Destructive or high-impact mutations preview by default and require `--yes` to execute; other commands ask first (`--yes` answers) or need `--execute` or a `--confirm` token. Read-only profiles block all writes. A word beyond the arguments a command takes stops it before anything is sent to the instance, so quote a name that has spaces: `jsn groups show "Network CAB Managers"`. See [Safety](/docs/safety/) and [Preferences](/docs/preferences/).

### Guides

- [Install](/docs/install/) — npm, GitHub builds, and upgrades
- [Setup](/docs/setup/) — profiles, Basic/OAuth/browser auth, and credential storage
- [Records](/docs/records/) — querying, writing, bulk operations, and live watching
- [Flows](/docs/flows/) — Flow Designer search, inspection, actions, and publishing
- [Update sets](/docs/updatesets/) — creating, completing, and transferring update sets
- [App packages](/docs/app-packages/) — source-controlled ServiceNow app projects
- [Safety](/docs/safety/) & [Preferences](/docs/preferences/) — write guards, policies, and defaults
- [Output formats](/docs/output/) — JSON, TSV, styled tables, and `--get`
- [AI agents](/docs/agents/) — skill files, non-interactive flags, and agent presets
- [MID servers](/docs/midservers/) — direct install and SSH management
- [Discovery](/docs/discovery/): port probes, classifiers, patterns, and what each connects to
- [Store](/docs/store/) — ServiceNow Store apps and updates
- [Workspaces](/docs/workspaces/) — inspecting Configurable Workspaces
- [Instance inventory comparison](/docs/instance-inventory-comparison/) — comparing instances
