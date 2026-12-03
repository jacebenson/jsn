---
title: App packages
---

Author, build, validate, and install source-controlled ServiceNow application projects with `jsn app`.

## Starting a project

```bash
# Initialize a new app project
jsn app init --dir ./my-app

# Or pull an existing application from your instance
jsn app pull --scope x_myco_app --dir ./my-app
```

A project contains `app.yaml` (name, scope, sys_id) and a `records/` directory organized by table (`.json` or `.js` record files).

## Building and removing records

```bash
# Validate and build an installable XML artifact
jsn app build --dir ./my-app --out ./my-app.xml

# Remove a record from the project (writes a tombstone)
jsn app remove --dir ./my-app --target sys_script/my_rule
```

## Four rules for clean installs

1. **Scope prefix must match the target instance's company code** (`x_<company_code>_<app>`).
2. **Do not pre-create the scope** on the target instance before installing the package.
3. **Keep `sys_id` values stable and unique** across top-level records and child records.
4. **Validate locally with `jsn app build`** before importing—build fails fast on invalid YAML, missing script paths, or duplicate `sys_id`s and writes no partial artifact.
