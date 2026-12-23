---
title: Discovery
---

Read how ITOM Discovery is set up: which port probes run, which class a device gets, and what its patterns do.

Every command on this page only reads, so all of them run on a read-only profile. `jsn discovery --help` lists the record types. `list` lists one type, `show` takes a name or a sys_id, and the plural names have a singular alias (`jsn discovery pattern show`).

## From a port to a pattern

A scan starts with port probes. The port that answers leads to classifiers, the classifier that matches gives the device its class, and that classifier triggers the probe or pattern that reads the rest. `show` prints both directions at each step:

```bash
# The ports it scans, the classifiers it leads to, and the functions and behaviors that use it
jsn discovery portprobes show ssh

# Its criteria, what it triggers, the port probes that lead to it, and devices recently given its class
jsn discovery classifiers show "Linux"

# Its pre and post scripts, its CI types, and the classifiers that trigger it
jsn discovery patterns show "Linux Server"
```

The device list is matched by class. When several classifiers give the same class, `classifiers show` names the others under the list, because any of them may have classified a device in it.

## What a schedule scans with

A behavior runs functions in phases, each on its own MID Servers, and a function is a named list of port probes:

```bash
jsn discovery behaviors show "All Devices"
jsn discovery functions show "SSH only"
```

`behaviors show` ends with the records that use the behavior, such as Discovery schedules, and says which of them are inactive.

## Scripts and custom parts of patterns

```bash
jsn discovery prepost list --name hostname
jsn discovery prepost show "Set hostname"
jsn discovery customops show "Get HTTP"
jsn discovery customparsers show "Key value parser"
```

`prepost show` counts the patterns the script serves and lists the first 10 of them; `--limit 100` lists more. Check that count before you change a script, because many patterns can share one.

## Which operations patterns really use

`patterns operations` reads the pattern bodies and counts the operations their steps run, most used first. With a name it prints real blocks of that operation, one per pattern. `patterns strategies` does the same for parsing strategies:

```bash
jsn discovery patterns operations
jsn discovery patterns operations runcmd_to_var --limit 5
jsn discovery patterns strategies --query "active=true"
```

A custom operation or strategy goes by its record's name, marked `(custom)`. `IF` and `nop` are not counted. The scan stops after 5,000 patterns and says so.

## What a reply leaves out

- No command prints a whole pattern body. `patterns show` says it is not shown, and `patterns operations <name>` prints single blocks.
- Related lists hold 10 rows each unless `--limit` says otherwise. A list that was cut is named, under `truncated` with `--json`.
- An instance without a table, as when Discovery is not installed, gets a message that names the table. When only a related table is missing, the rest of the record still prints and `missing_tables` names it.
- In JSON, a list that is `null` was not read, and `[]` means there is none. A single value is `null` when it is blank or the instance did not send it.
