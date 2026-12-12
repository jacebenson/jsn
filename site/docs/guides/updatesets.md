---
title: Update sets
---

Create, select, complete, diff, and transfer ServiceNow update sets from the terminal.

## Working with update sets

```bash
# List and inspect update sets
jsn updatesets list --query "state=in progress"
jsn updatesets show "My Feature"

# Create and select an update set
jsn updatesets create --name "My Feature" --scope global
jsn updatesets set "My Feature"

# Complete an update set with completion notes
jsn updatesets complete "My Feature" --notes "Adds the VPN request form"
```

`create` and `set` report the update set that was current before (`previous_update_set`) and a `switch_back` command that selects it again by sys_id; their `note` says to run it when the work is done. When the set is already current, `set` changes nothing and reports neither, so keep the ones `create` gave.

Before writing developer artifacts, `jsn` checks your active scope and update set so changes land in the intended set instead of `Default`.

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

`export` adds a `note` when the set is still In progress, since changes captured after the export are not in the file, and when it is still your current update set; on plain stdout the note goes to stderr so the XML stays clean. When `complete` closes the selected set it adds one saying where the selection is now (an instance can move it to the scope's Default, where later changes are captured) and to run the `switch_back` command `create` or `set` gave.

You can also retrieve from a configured remote update source (`jsn updatesets retrieve`) or move individual `sys_update_xml` entries between sets (`jsn updatesets move`).

## Cross-instance update-set diff

Compare the update sets one profile captured with what another profile has retrieved and committed. Contents are compared only for sets the target has committed:

```bash
jsn updatesets diff --source dev --target prod
```
