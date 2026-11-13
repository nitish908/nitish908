# Knowledge Object Dependency Mapper

A Splunk app that maps how your knowledge objects depend on each other, so you can see what a
change will break **before** you make it.

It reads saved searches, alerts, dashboards (Simple XML and Dashboard Studio), macros, lookup
definitions and files, KV store collections, event types and data models, works out which ones use
which, and answers:

| Question | Where |
|---|---|
| What does my estate look like, and where is the risk? | **Overview** |
| How do these objects connect? | **Dependency Map** (interactive graph) |
| What breaks if I change, rename, move or delete *this*? | **Impact Analysis** |
| What can I clean up? | **Unused Objects** |
| Which objects depend on themselves? | **Circular Dependencies** |
| What points at something missing, unshared or disabled? | **Broken References** |
| What should I check before upgrading app X? | **Upgrade Impact Report** |

Choose **Sample data (demo)** in any dashboard's *Data* dropdown to explore a built-in estate that
contains loops, broken references and unused objects, without touching your own.

## Install

```bash
./package.sh                      # writes dist/ko_dependency_mapper-<version>.spl
```

Then in Splunk Web: **Apps > Manage Apps > Install app from file**, or
`$SPLUNK_HOME/bin/splunk install app dist/ko_dependency_mapper-1.0.0.spl`.
Alternatively copy this directory to `$SPLUNK_HOME/etc/apps/` and restart.

Written for Splunk Enterprise 9.x and 10.x (Python 3.7, 3.9 or 3.13; the source is checked to parse as
3.7). It runs on a search head; nothing needs to be installed on forwarders or indexers.

### Permissions

The app reads everything through splunkd's REST API **with the permissions of the user running the
search**. A user only sees objects their role may read, and no object is ever modified.

* Use an admin-level role (or one with `admin_all_objects`) for a complete map. With less access,
  a reference can look *broken* simply because the target is invisible to you.
* The optional ad hoc usage check (Unused Objects, *Check ad hoc use in audit log*) also needs
  read access to `index=_audit`. Without it the app says so and falls back to static analysis.

## What counts as a dependency

Found by statically reading the SPL, XML and definitions:

| Source | Finds |
|---|---|
| any search | `` `macro` `` and `` `macro(a,b)` `` (matched by argument count), `lookup`, `inputlookup`, `outputlookup`, `savedsearch`, `loadjob savedsearch=`, `datamodel`, `pivot`, `from datamodel:/lookup:/savedsearch:`, `tstats ... from datamodel=`, `eventtype=` (wildcards too) |
| dashboards | every `<query>`, `<search ref="...">`, and Dashboard Studio `ds.search` / `ds.savedSearch` data sources |
| lookup definitions | the CSV file (`filename`) or KV store collection (`collection`) behind them |
| data models | constraints, base searches, lookup calculations, parent datasets in other models |
| `props.conf` | automatic lookups (they make a lookup a live entry point) |

References resolve the way Splunk resolves them: same app first, then globally shared objects. An
object that exists only in another app with app-level sharing is reported as **not shared**.

An arrow `A -> B` means *A depends on B*.

### "Unused" means "not reachable from anything live"

Live entry points are enabled dashboards, scheduled searches and alerts, accelerated data models and
reports, and automatic lookups. An object is an unused **candidate** when none of them reach it,
directly or through other objects (so objects used only by other unused or disabled objects are
found too). Because the analysis is static it cannot see someone typing a macro into the search bar:
turn on the audit log check and anything used interactively is reported as `adhoc_only` instead.
Treat the list as candidates to review, never as a delete list.

### Upgrade risk score

`3 x objects other apps rely on + 1 x objects it needs from other apps + 2 x broken references +
5 x circular groups`. Under 10 is low, under 30 medium, 30 or more high.

## Use it from the search bar

```spl
| kodeps mode=impact target="my_macro" target_type=macro
| kodeps mode=unused audit_days=30
| kodeps mode=cycles
| kodeps mode=broken app=my_app
| kodeps mode=app_exports app=my_app
| kodeps mode=summary source=sample
```

`| kodeps` is exported system-wide, so it works from any app.

| `mode=` | Returns |
|---|---|
| `summary` | one row of counts (used by the Overview) |
| `graph` | `row_kind` = `meta` / `node` / `edge` rows for the map; honours `app`, `types`, `target`, `direction`, `depth`, `limit`, `hide_isolated` |
| `nodes`, `edges` | the raw inventory and links (filter with `app`) |
| `unused` | candidates with reason, confidence and (with `audit_days`) ad hoc hits |
| `cycles` | circular groups with an example loop |
| `broken` | references that are missing, not shared, or point at disabled objects |
| `impact` | everything affected by `target` (or, with `direction=dependencies`, everything it relies on), with depth, path and whether live content is hit |
| `top` | the objects with the largest blast radius |
| `apps`, `app_summary` | app-to-app dependencies and a per-app risk ranking |
| `app_exports`, `app_imports` | for `app=`: objects others rely on / objects it needs from others |

Other options: `ignore_apps` (apps ignored by unused/broken/top findings, default: apps that ship
with Splunk; `none` disables), `depth`, `limit`, `refresh=true` (skip the cache), `cache_ttl`
(seconds, default 300), `source=sample`. `target` takes an object name or its id
(`type:app:name`); a `*` means "no filter" for `app`, `target`, `types`, `direction`.

### Caching

The built graph is cached for 5 minutes per user in
`$SPLUNK_HOME/var/run/splunk/ko_dependency_mapper/` (directory 0700, files 0600), so a dashboard that
runs several searches scans the estate once. Caches are never shared between users.

## Known limits

* Static analysis: names built at run time (`$token$`, computed `map` searches) cannot be followed.
* Field extractions and transforms other than lookups, workflow actions and tags are not mapped.
* Objects your role cannot read are invisible, which can produce false *broken* findings.
* The graph is capped at 300 objects by default (up to 1000 in the UI) to stay readable. Filter by
  app, type or a focus object to go deeper.
* Tested against Splunk's REST response format and its search-command protocol using a faithful
  fake splunkd (see Tests). It has **not** been run inside a real Splunk instance.

## Development

```bash
tests/run_all.sh               # unit + end-to-end + packaging tests, then the browser test
python3 tests/make_sample.py   # regenerate bin/sample_inventory.json
./package.sh                   # build the .spl
```

Layout: `bin/ko_graph.py` (pure analysis, no Splunk imports), `bin/ko_collect.py` (REST + cache +
audit), `bin/kodeps.py` (the search command), `appserver/static/dep_graph.{js,css}` (graph view, no
third-party libraries), `default/data/ui/views/` (dashboards), `bin/lib/splunklib` (Splunk SDK
2.1.1, Apache-2.0, see `bin/lib/NOTICE.txt`).

Tests: `test_ko_graph.py` (parsing, Splunk's visibility rules, algorithms),
`test_command.py` (the command through Splunk's chunked protocol, including the live path against a
fake splunkd), `test_package.py` (conf/XML/nav/token checks, Python 3.7 syntax, the built package
running on its own), `ui_smoke.js` (headless Chromium: rendering, interaction, XSS, Splunk glue).
