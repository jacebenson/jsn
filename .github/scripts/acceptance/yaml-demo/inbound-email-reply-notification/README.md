# Inbound email incident reply notification

Data-only YAML scenario plus JS script the native CLI reads. It needs a
write-enabled runtime profile with a selected scope and dedicated in-progress
update set (`data.writes_ready: true`). Host/profile come only from runtime
flags; no instance or personal record is stored here. Script path is repository
relative, so run from the repository root.

Procedure:
1. Capture `jsn scopes current` and require `writes_ready`.
2. Prove the unique inbound reply action and notification names are absent.
3. Create one uniquely described incident and read it back by exact number.
4. Resolve the runtime user's exact sys_id (notification recipient).
5. `email create` an **inactive** Reply inbound email action for table incident
   with script asset `assets/inbound-reply.js`; read it back by exact sys_id
   through `email show`, proving name/type/table/active/scope.
6. `records create` one **inactive** incident-update notification in
   `sysevent_email_action` bound to the selected scope, exact incident number
   condition, and current user recipient; read it back with `notifications show`
   and `notifications list`, proving trigger/condition/active/recipient config.
7. Run read-only `notifications why incident <number> <user> --include-inactive`
   to confirm the evidence view resolves the exact incident and user.
8. Cleanup deletes exact saved inbound action, notification, and incident IDs;
   verifies each absent, unique names absent, and scope/update-set unchanged.

CLI commands traced from source/help on this branch:
- `jsn scopes current`
- `jsn email list --query "name=..." --limit 1`
- `jsn notifications list --query "name=..." --limit 1`
- `jsn incidents create --data-file <json>`
- `jsn incidents show <number> --display-values raw`
- `jsn users list --query ... --columns user_name,sys_id --limit 2`
- `jsn email create --data-file <json> --script-file <js> --expect-scope ... --expect-update-set ...`
- `jsn email show <sys_id> --display-values raw`
- `jsn records create --table sysevent_email_action --data-file <json> --expect-scope ... --expect-update-set ...`
- `jsn notifications show <sys_id> --display-values raw`
- `jsn notifications list --query ...`
- `jsn notifications why incident <number> <user> --include-inactive`
- `jsn email delete <sys_id> --force ...`
- `jsn records delete --table sysevent_email_action --sys-id <id> --force ...`
- `jsn records delete --table incident --sys-id <id> --force`

Prerequisites / explicitly blocked live gaps:
- Mailbox/provider prerequisites are **blocked**, not simulated: receiving a
  real reply into `sys_email` and delivering outbound notification mail require
  a configured inbound mailbox (`glide.email.read.active` / mail account) and
  outbound SMTP/provider (`glide.email.smtp.active`), plus an actual received
  message. No mailbox, provider, credential, or real mail delivery is touched
  or claimed here.
- Both the inbound action and notification are created inactive on purpose so
  configuring them cannot process real replies or send email. The scenario
  proves configuration readback only, never that a reply arrived or a
  notification was sent.
- Notification definition is written with native `records create` so its
  `sys_scope` is explicitly bound to the selected capture scope (the
  `notifications create` command does not expose `sys_scope`); readback uses
  the `notifications` show/list/why commands.
- Selected update set must be in progress in the selected scope. No live
  writes were run while building this scenario.

Validation: reference YAML runner `--validate` passed offline.
