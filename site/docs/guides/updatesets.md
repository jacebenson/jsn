---
title: Update sets
---

Create, select, complete, diff, and transfer ServiceNow update sets from the terminal.

## Working with update sets

```bash
# List and inspect update sets
jsn updatesets list --query "state=in progress"
jsn updatesets show "My Feature"

# Show the current scope and update set (read-only; scopes current is the same)
jsn updatesets current

# Create and select an update set
jsn updatesets create --name "My Feature" --scope global
jsn updatesets set "My Feature"

# Complete an update set with completion notes
jsn updatesets complete "My Feature" --notes "Adds the VPN request form"
```

`complete` with a name does not need the set to be current. Its `--expect-scope` and `--expect-update-set` name the set being completed and its application, since completing captures nothing into the current set; without a name it completes the current set, and they must match the current selection. Every application has its own `Default` set, so `--expect-update-set Default` means the one in the `--expect-scope` application; any other name several applications use is narrowed the same way in that flag (the `complete` name itself is not). When someone wrote the set's Description, `complete` asks before adding the notes below it (`--yes` once approved); the existing text is kept. An empty Description, or one that only repeats the set's name as `create` leaves it, is filled in without asking. Notes of several lines can come from a file instead, one bullet per line: `--notes-file notes.txt`, or `--notes-file -` to read stdin.

`create` and `set` report the update set that was current before (`previous_update_set`) and a `switch_back` command that selects it again by sys_id. A Default set, or one that is complete or ignored, is named with no `switch_back`. When `complete` closes the selected set and `jsn updatesets create` made it on this machine with this profile, it goes back to the set that was current before `create`, with that set's application, and reports both (`current_update_set`, `scope`). When that set has been closed since or cannot be selected, the set still completes and the `note` says why the selection stayed. After `set`, the `note` says to run `switch_back` when the work is done. The selection is current for jsn's session and saved as the user preference; other open signed-in sessions for the same user (such as a separate browser) keep their own selection until they reselect it or sign in again. When the set is already current in the session and in the saved preference, `set` changes nothing and reports neither, so keep the ones `create` gave. When only the session has it, as after an app uninstall, `set` saves it and names the set the preference held as the previous one. Selecting a set also selects its application, and `set` names that scope (`scope`); `jsn scopes set` names the update set selected with the scope (`update_set`), and adds `previous_update_set` when the platform moved it, often to the application's Default.

Before writing developer artifacts, `jsn` checks your active scope and update set so changes land in the intended set instead of `Default`.

`current` reads the saved selection and the session pickers and changes neither. `writes_ready` says whether a customization write would pass the context check. `problems` lists what it would refuse: a set that is not in progress or belongs to another application, a session that differs from the saved selection, Global + Default (which needs approval for each write), or a read-only profile. It names no `--expect-*` values; those still come from the task. With no update set selected it fails and names `jsn updatesets set`. An unreadable session picker exits 1.

## Delete an update set

The platform's `sys_update_set` delete ACL only allows deleting a set that is not your current update set, is not a Default set, and has no customer updates (`sys_update_xml` rows). This is not a role or `security_admin` elevation problem, and the set's state (including Ignore) does not change it. `jsn records delete` explains which condition blocked the delete; when the set still holds customer updates it prints the member-deletion command to run first:

```bash
jsn records delete-many --table sys_update_xml --query "update_set=<sys_id>" --expect-count <n> --yes
jsn records delete <sys_id> --table sys_update_set
```

Deleting a set's customer updates discards those captured changes permanently; leave the set ignored instead when you may still need them.

## Transfer an update set

Export, upload, preview, and commit an update set between instances:

```bash
# Export to XML
jsn updatesets export "My Feature" --out my-feature.xml

# Import and preview on target profile
jsn -p test updatesets import my-feature.xml --yes
jsn -p test updatesets preview "My Feature" --yes

# Commit after reviewing preview results
jsn -p test updatesets commit "My Feature" --yes
```

`export` changes no state. When the set is still In progress it reports `state` and a `complete_command`, and its `note` says the set is not ready to transfer: ServiceNow marks a set Complete before it goes to another instance, and changes captured after the export are not in the file. The note also says when the set is still your current update set; on plain stdout it goes to stderr so the XML stays clean. When `complete` closes the selected set and has no earlier set to go back to, its `note` says where the selection is now (an instance can move it to the scope's Default, where later changes are captured).

`preview` lists each problem it finds with the update it is about and its sys_id; `jsn updatesets problems "My Feature"` lists them again. `commit` refuses while any is unresolved. Accepted, skipped and skipped-collision problems count as resolved. A problem that reads skipped while the preview would still commit its update also stops the commit: set that update's Proposed action to Skip in ServiceNow, or preview the set again and skip the problem as below. Previewing the set again makes the problems anew and discards those decisions.

Decide the problems in ServiceNow, or record one decision at a time here:

```bash
jsn updatesets resolve "My Feature"                           # list the unresolved problems
jsn updatesets resolve "My Feature" <problem_sys_id> --skip   # show what skipping would do
jsn updatesets resolve "My Feature" <problem_sys_id> --skip --yes
```

`--skip` leaves the update out of the commit, so the instance keeps what it has; `--accept` commits the update set's version despite the problem. Commit acts on the whole update: when an update has several problems, skipping any one leaves it out, and accepting another is then refused. Nothing changes without `--yes` (or `--force`). jsn runs ServiceNow's own "Skip remote update" or "Accept remote update" action and reads the result back. The account needs background script access.

You can also retrieve from a configured remote update source (`jsn updatesets retrieve`) or move individual `sys_update_xml` entries between sets (`jsn updatesets move`).

## Cross-instance update-set diff

Compare the update sets one profile captured with what another profile has retrieved and committed. jsn compares contents only for sets the target has committed:

```bash
jsn updatesets diff --source dev --target prod
```
