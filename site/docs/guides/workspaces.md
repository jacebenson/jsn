---
title: Workspaces and UI Builder pages
---

Read a configurable Next Experience workspace — its app config, routes, screens,
macroponents, page properties and dashboard widgets — without opening UI
Builder. Both commands are read-only and work on a read-only profile.

## List workspaces

```sh
jsn workspaces list
jsn workspaces list --limit 50 --offset 50
jsn workspaces list --query "active=true^pathLIKEsow" --json
```

`list` reads `sys_ux_page_registry` and shows each workspace's title, path, root
app shell macroponent and sys_scope, with raw sys_ids beside every display value.
One row of lookahead detects a next page; a page that could not be read is an
error, never an empty list.

## Show one workspace

```sh
jsn workspaces show sow
jsn workspaces show aa881cad73c4301045216238edf6a716 --json
jsn workspaces show sow --routes 50 --screens 10 --get data.coverage
```

`show` accepts a workspace path or sys_id and follows the same path UI Builder
does:

- `sys_ux_page_registry.admin_panel` names the `sys_ux_app_config` row (the pair
  is `admin_panel_table` + `admin_panel`).
- `sys_ux_app_route` rows with that app config are the routes, ordered by
  `order`.
- A route does not reference a screen. It names a `screen_type`, and the screens
  are the `sys_ux_screen` rows with the same app config and screen type.
- `sys_ux_macroponent` resolves the root app shell, each route's parent
  macroponent, each screen's macroponent and each widget's component.
- `sys_ux_page_property` rows hang off the workspace (`page`) and optionally one
  route (`route`).
- `par_dashboard` rows attached to the experience (`experience`) reach their
  widgets through `par_dashboard_canvas` and `par_dashboard_widget`.

## Bounds and partial reads

Every read is bounded, and the output states the bounds and the number of table
reads it used:

| Section | Default | Maximum | Flag |
| --- | --- | --- | --- |
| Routes | 25 | 200 | `--routes` |
| Screens per route | 5 | 20 | `--screens` |
| Page properties | 100 | 500 | `--properties` |
| Dashboards | 10 | 50 | `--dashboards` |
| Widgets per dashboard | 10 | 50 | `--widgets` |

Each truncated section is flagged (`routes_truncated`, `screens_truncated`, …)
and `data.coverage.complete` is `false`. `data.coverage.notes` names the table
and the reason when a read was forbidden, unavailable or malformed, so a partial
workspace is never reported as a complete one. A screen whose macroponent
reference resolves to nothing is marked `missing_macroponent: true` instead of
printing a blank name.

Screen reads scale with the route bound: one read per route that has a screen
type, four in flight. Everything else is one read per table.
