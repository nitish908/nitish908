# Unused Search Finder (Splunk app)

Finds **scheduled searches that nobody uses but that keep eating search-head capacity**, maps the
knowledge-object dependencies around them, and disables them safely (dry-run first, fully reversible).

## Install
Apps > Manage Apps > *Install app from file* > upload `unused_search_finder-1.0.1.spl`, restart not required.
Needs Splunk 8.x/9.x with Python 3 (Python 3.7+). Run it on a **search head**.
The user needs `list_storage_passwords`-free read access to `_internal` and `_audit`, and to see the objects they want analysed
(admin sees everything). Disabling needs capability `disable_unused_searches` (granted to `admin`) or `admin_all_objects`.

## What counts as "unused"
A search is **unused** when all of these hold (window = chosen look-back, default 30 days):
- scheduled and enabled
- not referenced by any enabled saved search / dashboard (`savedsearch`, `loadjob savedsearch=`, `| savedsearch`, macros etc. are followed)
- no alert actions, no summary indexing, no report acceleration
- no human run by name in `_audit`

Searches with alert actions that never fired are **suspect** (listed, not auto-selected). Everything else is **in_use**,
and the `why` column says which rule protected it.

## Pages
| Page | Purpose |
|---|---|
| Unused Searches | verdict table with runtime, skips, share of scheduler time |
| Resource Usage | scheduler cost per search, load over time, skipped searches |
| KO Mapper | impact / dependency / broken-reference / orphan views |
| Disable Unused | dry-run, type `DISABLE` to execute, change log, type `RESTORE` to undo |

## Search commands
```
| komap view=searches|edges|broken|nodes|orphans|impact  [types=macro,lookup,...] [app=x] [obj=name direction=usedby|uses|both depth=3]
| `uks_candidates(30)` | search verdict=unused | kodisable action=disable            # dry run
| `uks_candidates(30)` | search verdict=unused | kodisable action=disable confirm=true
| ... | kodisable action=enable confirm=true                                      # undo
```
`kodisable` options: `confirm`, `force` (also touch searches with alert actions), `exclude_apps`, `limit` (default 500).
Skipped by default: `splunk_instrumentation, splunk_monitoring_console, splunk_archiver, unused_search_finder`.
Changes are written to `$SPLUNK_HOME/var/log/splunk/unused_search_finder.log` (searchable in `_internal`).

## Honest caveats
- The Python logic and REST calls are unit-tested against a mock splunkd (24 tests: `python3 tests/test_core.py`, `tests/test_commands.py`).
  The **SPL macros and dashboards were not run on a real Splunk** - try them on a test/non-prod instance first and report problems.
- Usage evidence is only what Splunk logs: dashboards that call a search through another app's lookup/REST, external
  scripts that run a report via the API as a different job name, or reports used outside the window can look "unused".
  Use a longer window (90 days) and review the dry-run before executing.
- Disabling is reversible (re-enable); nothing is deleted.

## Build / test
```
python3 -I tests/test_core.py && python3 -I tests/test_commands.py
tools/build.sh
```
Licence: app code MIT-style, bundled splunklib is Apache-2.0 (see NOTICE).
