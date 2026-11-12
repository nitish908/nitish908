"""ko_collect - gather the knowledge-object inventory from Splunk's REST API.

Everything runs with the *calling user's* token, so the map only ever shows objects
that user is allowed to read. The built graph is cached briefly on disk, per user,
so a dashboard that fires several searches does not rescan the whole estate.
"""
import hashlib
import json
import os
import time

import ko_graph

# logical key -> (REST path, content fields to request; [] = everything)
ENDPOINTS = [
    ("savedsearches", "saved/searches",
     ["search", "is_scheduled", "disabled", "alert_type", "auto_summarize", "cron_schedule"]),
    ("macros", "admin/macros", ["definition", "args", "iseval", "disabled"]),
    ("transforms", "data/transforms/lookups", ["filename", "collection", "type", "disabled"]),
    ("lookup_files", "data/lookup-table-files", []),
    ("kvstore", "storage/collections/config", ["disabled"]),
    ("eventtypes", "saved/eventtypes", ["search", "disabled"]),
    ("views", "data/ui/views", ["eai:data", "isDashboard", "disabled"]),
    ("datamodels", "datamodel/model", ["description", "acceleration", "disabled"]),
    ("props_lookups", "data/props/lookups", ["transform", "stanza", "disabled"]),
]

CACHE_VERSION = 2


def normalize(payload):
    """Splunk REST JSON -> [{name, app, owner, sharing, content}]"""
    out = []
    for e in payload.get("entry", []):
        acl = e.get("acl") or {}
        out.append({
            "name": e.get("name", ""),
            "app": acl.get("app") or "",
            "owner": acl.get("owner") or "",
            "sharing": acl.get("sharing") or "",
            "content": e.get("content") or {},
        })
    return out


def fetch_endpoint(service, path, fields):
    query = {"count": 0, "output_mode": "json"}
    if fields:
        query["f"] = list(fields)
    resp = service.get(path, owner="-", app="-", **query)
    return normalize(json.loads(resp.body.read()))


def collect(service):
    """-> (inventory, warnings). A failing endpoint only produces a warning."""
    inv, warnings = {}, []
    for key, path, fields in ENDPOINTS:
        try:
            inv[key] = fetch_endpoint(service, path, fields)
        except Exception as exc:  # 403 / 404 / endpoint missing on this version
            inv[key] = []
            warnings.append("Could not read %s (%s): %s" % (path, type(exc).__name__, exc))
    return inv, warnings


def build(service):
    inv, warnings = collect(service)
    g = ko_graph.build_graph(inv)
    g.warnings = warnings
    return g


# ----------------------------------------------------------------------------- cache
def _cache_path(username):
    home = os.environ.get("SPLUNK_HOME")
    if not home:
        return None
    digest = hashlib.sha256((username or "anonymous").encode("utf-8")).hexdigest()[:24]
    return os.path.join(home, "var", "run", "splunk", "ko_dependency_mapper", digest + ".json")


def load_cache(username, ttl):
    path = _cache_path(username)
    if not path or ttl <= 0:
        return None
    try:
        if time.time() - os.path.getmtime(path) > ttl:
            return None
        with open(path, "r") as fh:
            blob = json.load(fh)
        if blob.get("version") != CACHE_VERSION:
            return None
        return ko_graph.Graph.from_dict(blob["graph"])
    except (OSError, ValueError, KeyError):
        return None


def save_cache(username, graph):
    path = _cache_path(username)
    if not path:
        return
    try:
        os.makedirs(os.path.dirname(path), mode=0o700, exist_ok=True)
        tmp = path + ".%d.tmp" % os.getpid()
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w") as fh:
            json.dump({"version": CACHE_VERSION, "graph": graph.to_dict()}, fh)
        os.replace(tmp, path)  # atomic: concurrent searches never read a half file
    except OSError:
        pass  # caching is best-effort


def load_sample():
    here = os.path.dirname(os.path.abspath(__file__))
    with open(os.path.join(here, "sample_inventory.json"), "r") as fh:
        return ko_graph.build_graph(json.load(fh))


# ---------------------------------------------------------------------------- audit
def audit_usage(service, graph, days):
    """Count ad hoc uses of each object in the audit log over the last `days` days.

    -> {node_id: hits}. Scheduled runs and subsearch records are excluded so only
    interactive use (search bar, report runs, dashboards being viewed) counts.
    """
    spl = (
        'search index=_audit action=search info=granted earliest=-%dd '
        'NOT search_id="*scheduler__*" NOT search_id="*_subsearch_*" '
        '| stats count by search, savedsearch_name | head 50000' % int(days)
    )
    stream = service.jobs.oneshot(spl, output_mode="json", count=0)
    payload = json.loads(stream.read())
    hits = {}

    def credit(kind, name, count, app_hint=None):
        for ttype in ko_graph.REF_TARGETS[kind]:
            if kind == "eventtype" and any(ch in name for ch in "*?"):
                import fnmatch
                cands = [n for (t, _), ns in graph._index.items() if t == ttype
                         for n in ns if fnmatch.fnmatchcase(n["name"].lower(), name.lower())]
            else:
                cands = graph.candidates(ttype, name)
            for c in cands:
                hits[c["id"]] = hits.get(c["id"], 0) + count

    for row in payload.get("results", []):
        try:
            count = int(row.get("count", 1))
        except (TypeError, ValueError):
            count = 1
        text = row.get("search") or ""
        if text.lower().startswith("search "):
            text = text[7:]
        for r in ko_graph.extract_refs(text):
            credit(r.kind, r.name, count, r.app_hint)
        if row.get("savedsearch_name"):
            credit("savedsearch", row["savedsearch_name"], count)
    return hits
