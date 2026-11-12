"""Generate bin/sample_inventory.json - a synthetic Splunk estate used for demos and tests.

Run:  python3 tests/make_sample.py

The estate deliberately contains every situation the app detects: cross-app use,
circular macros and saved searches, broken references (missing / not shared /
disabled), objects that are unused, and objects only used by disabled things.
"""
import json
import os

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

inv = {k: [] for k in ["savedsearches", "macros", "transforms", "lookup_files", "kvstore",
                       "eventtypes", "views", "datamodels", "props_lookups"]}


def add(kind, name, app, content=None, sharing="app", owner="admin"):
    if sharing in ("global", "system"):
        owner = "nobody"
    inv[kind].append({"name": name, "app": app, "owner": owner, "sharing": sharing,
                      "content": content or {}})


# ---- shared_lib: globally shared building blocks -----------------------------------
G = "global"
add("macros", "get_index(1)", "shared_lib", {"definition": "index=$idx$ sourcetype=*"}, G)
add("macros", "normalize_user", "shared_lib",
    {"definition": "eval user=lower(user) | lookup user_directory user OUTPUT department"}, G)
add("macros", "enrich_assets", "shared_lib",
    {"definition": "lookup asset_inventory ip OUTPUT owner | `normalize_user`"}, G)
add("macros", "is_internal(1)", "shared_lib",
    {"definition": "lookup local=true internal_ranges ip=$ip$ OUTPUT is_internal"}, G)
add("macros", "legacy_cleanup", "shared_lib", {"definition": "fields - _raw"}, G)
add("transforms", "user_directory", "shared_lib", {"filename": "user_directory.csv"}, G)
add("transforms", "asset_inventory", "shared_lib", {"collection": "assets", "type": "kvstore"}, G)
add("transforms", "internal_ranges", "shared_lib", {"filename": "internal_ranges.csv"}, G)
add("transforms", "legacy_geo", "shared_lib", {"filename": "legacy_geo.csv"}, G)
for f in ("user_directory.csv", "internal_ranges.csv", "legacy_geo.csv", "orphan_threats.csv"):
    add("lookup_files", f, "shared_lib", {}, G)
add("kvstore", "assets", "shared_lib", {}, G)
add("eventtypes", "failed_login", "shared_lib", {"search": "sourcetype=auth action=failure"}, G)
add("eventtypes", "web_error", "shared_lib", {"search": "`get_index(web)` status>=500"}, G)
add("eventtypes", "web_slow", "shared_lib", {"search": "`get_index(web)` response_ms>2000"}, G)
add("eventtypes", "old_vpn", "shared_lib", {"search": "sourcetype=vpn_legacy"}, G)
add("props_lookups", "auth : LOOKUP-dept", "shared_lib",
    {"transform": "user_directory", "stanza": "auth"}, G)

# ---- cim_stub: data models ----------------------------------------------------------
auth_model = {"modelName": "Authentication", "objects": [
    {"objectName": "Authentication", "parentName": "BaseEvent",
     "constraints": [{"search": "eventtype=failed_login OR sourcetype=auth"}],
     "calculations": [{"calculationType": "Lookup", "lookupName": "user_directory"}]}]}
net_model = {"modelName": "Network_Traffic", "objects": [
    {"objectName": "All_Traffic", "parentName": "BaseEvent", "constraints": [{"search": "sourcetype=firewall"}]}]}
web_model = {"modelName": "Legacy_Web", "objects": [
    {"objectName": "Web", "parentName": "BaseEvent", "constraints": [{"search": "sourcetype=access_combined"}]}]}
add("datamodels", "Authentication", "cim_stub",
    {"description": json.dumps(auth_model), "acceleration": json.dumps({"enabled": True})}, G)
add("datamodels", "Network_Traffic", "cim_stub",
    {"description": json.dumps(net_model), "acceleration": json.dumps({"enabled": False})}, G)
add("datamodels", "Legacy_Web", "cim_stub",
    {"description": json.dumps(web_model), "acceleration": json.dumps({"enabled": False})}, G)

# ---- secops -------------------------------------------------------------------------
add("savedsearches", "Brute Force Detected", "secops",
    {"search": "| tstats count from datamodel=Authentication.Authentication where Authentication.action=failure by Authentication.user "
               "| `enrich_assets` | `is_internal(src_ip)`",
     "is_scheduled": "1", "alert_type": "number of events", "cron_schedule": "*/15 * * * *"})
add("savedsearches", "Failed Logins by Host", "secops",
    {"search": "eventtype=failed_login | `normalize_user` | stats count by host"}, G)
add("savedsearches", "Alert - Rollup A", "secops",
    {"search": "| savedsearch \"Alert - Rollup B\" | stats count"})
add("savedsearches", "Alert - Rollup B", "secops",
    {"search": "| savedsearch \"Alert - Rollup A\" | stats sum(count)"})
add("savedsearches", "Old Scheduled Job", "secops",
    {"search": "`only_used_by_disabled` | stats count", "is_scheduled": "1", "disabled": "1"})
add("macros", "only_used_by_disabled", "secops", {"definition": "search sourcetype=syslog"})
add("macros", "private_helper", "secops", {"definition": "eval secops_flag=1"}, "app")
add("macros", "risk_a", "secops", {"definition": "eval r=1 | `risk_b`"})
add("macros", "risk_b", "secops", {"definition": "eval r=r+1 | `risk_c`"})
add("macros", "risk_c", "secops", {"definition": "eval r=r+1 | `risk_a`"})
add("macros", "recursive_macro", "secops", {"definition": "`recursive_macro` | head 1"})
SOC = ('<dashboard version="1.1"><label>SOC Overview</label><row><panel><chart>'
       '<search><query>eventtype=failed_login | `normalize_user` | timechart count</query></search></chart></panel>'
       '<panel><table><search ref="Failed Logins by Host"/></table></panel></row></dashboard>')
add("views", "soc_overview", "secops", {"eai:data": SOC, "isDashboard": True})

# ---- itops --------------------------------------------------------------------------
add("savedsearches", "Weekly Asset Report", "itops",
    {"search": "| inputlookup asset_inventory | `is_internal(ip)` | outputlookup weekly_assets.csv",
     "is_scheduled": "1", "cron_schedule": "0 6 * * 1"})
add("savedsearches", "Broken Report", "itops",
    {"search": "`does_not_exist` | `private_helper` | lookup missing_lookup host | `legacy_cleanup`",
     "is_scheduled": "1", "cron_schedule": "0 * * * *"})
add("savedsearches", "Top Talkers", "itops",
    {"search": "| tstats count from datamodel=Network_Traffic by All_Traffic.src"})
add("savedsearches", "Scratch Report", "itops", {"search": "index=_internal | head 5"}, "user", owner="alice")
NET = ('<form version="1.1"><label>Network Health</label><fieldset><input type="dropdown" token="h">'
       '<search><query>| inputlookup asset_inventory | dedup host</query></search></input></fieldset>'
       '<row><panel><table><search><query>| datamodel Network_Traffic All_Traffic search | `enrich_assets` '
       '| search eventtype=web_*</query></search></table></panel></row></form>')
add("views", "network_health", "itops", {"eai:data": NET, "isDashboard": True})
STUDIO_DEF = json.dumps({"dataSources": {
    "ds1": {"type": "ds.search", "options": {"query": "| inputlookup asset_inventory | `enrich_assets`"}},
    "ds2": {"type": "ds.savedSearch", "options": {"ref": "Failed Logins by Host"}}}})
STUDIO = '<dashboard version="2"><label>Asset Overview</label><definition><![CDATA[%s]]></definition></dashboard>' % STUDIO_DEF
add("views", "asset_overview", "itops", {"eai:data": STUDIO, "isDashboard": True})

out = os.path.join(ROOT, "bin", "sample_inventory.json")
with open(out, "w") as fh:
    json.dump(inv, fh, indent=1, sort_keys=True)
print("wrote", out, {k: len(v) for k, v in inv.items()})
