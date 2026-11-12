"""ko_graph - dependency analysis for Splunk knowledge objects.

This module has no Splunk imports so it can be unit tested anywhere. It takes an
*inventory* (normalised REST entries, see ko_collect.py) and builds a directed
graph:   A --> B   means "A depends on B" (if B changes or disappears, A may break).

Python 3.7 compatible (Splunk 9.x ships 3.7/3.9, Splunk 10 ships 3.13).
"""
import fnmatch
import html
import json
import re
import xml.etree.ElementTree as ET
from collections import defaultdict, deque, namedtuple

# --------------------------------------------------------------------------- types
T_SAVEDSEARCH = "savedsearch"
T_MACRO = "macro"
T_LOOKUP = "lookup_def"
T_LOOKUP_FILE = "lookup_file"
T_KVSTORE = "kvstore"
T_EVENTTYPE = "eventtype"
T_DASHBOARD = "dashboard"
T_DATAMODEL = "datamodel"

ALL_TYPES = [T_SAVEDSEARCH, T_DASHBOARD, T_MACRO, T_LOOKUP, T_LOOKUP_FILE,
             T_KVSTORE, T_EVENTTYPE, T_DATAMODEL]

# What a reference "kind" can resolve to (order = preference).
REF_TARGETS = {
    "macro": [T_MACRO],
    "lookup": [T_LOOKUP, T_LOOKUP_FILE],
    "lookup_file": [T_LOOKUP_FILE],
    "kvstore": [T_KVSTORE],
    "savedsearch": [T_SAVEDSEARCH],
    "datamodel": [T_DATAMODEL],
    "eventtype": [T_EVENTTYPE],
}

REL_BY_TARGET = {
    T_MACRO: "expands macro",
    T_LOOKUP: "uses lookup",
    T_LOOKUP_FILE: "reads lookup file",
    T_KVSTORE: "backed by KV store collection",
    T_SAVEDSEARCH: "runs saved search",
    T_DATAMODEL: "queries data model",
    T_EVENTTYPE: "filters by event type",
}

# Apps that ship with Splunk and only add noise to "unused"/"broken" findings.
DEFAULT_IGNORE_APPS = (
    "system,launcher,learned,legacy,introspection_generator_addon,"
    "splunk_internal_metrics,splunk_instrumentation,splunk_archiver,splunk_gdi,"
    "splunk_httpinput,splunk_monitoring_console,splunk_rapid_diag,"
    "splunk_secure_gateway,alert_logevent,alert_webhook,appsbrowser,journald_input,"
    "python_upgrade_readiness_app,SplunkForwarder,SplunkLightForwarder"
)

Ref = namedtuple("Ref", "kind name detail optional app_hint")


def _ref(kind, name, detail, optional=False, app_hint=None):
    return Ref(kind, name, detail, optional, app_hint)


# ------------------------------------------------------------- SPL reference parsing
_COMMENT = re.compile(r"```.*?```", re.S)
_MACRO = re.compile(r"`([A-Za-z0-9_\-.]+)(?:\(((?:[^`()]|\([^`()]*\))*)\))?`")

# A command name must follow a pipe, a subsearch bracket or the start of the text.
_CMD = r"(?:^|[|\[])\s*"
# One name token: "double quoted", 'single quoted' or a bare word.
_NAME = r"(?:\"([^\"]+)\"|'([^']+)'|([^\s|\[\](),\"']+))"
# Leading key=value options (inputlookup append=t foo ...).
_OPTS = r"(?:\w+\s*=\s*(?:\"[^\"]*\"|\S+)\s+)*"
_F = re.I

_RE_LOOKUPISH = re.compile(_CMD + r"(inputlookup|outputlookup|lookup)\s+" + _OPTS + _NAME, _F)
_RE_SAVEDSEARCH = re.compile(_CMD + r"savedsearch\s+" + _NAME, _F)
_RE_DATAMODEL = re.compile(_CMD + r"(datamodel|pivot)\s+" + _NAME, _F)
_RE_FROM = re.compile(r"\bfrom\s+(datamodel|savedsearch|lookup|inputlookup)\s*[:=]\s*" + _NAME, _F)
_RE_EVENTTYPE = re.compile(r"(?<![\w.])eventtype\s*=\s*" + _NAME, _F)
_RE_LOADJOB = re.compile(_CMD + r"loadjob\s+(?:\w+\s*=\s*\S+\s+)*?savedsearch\s*=\s*" + _NAME, _F)


def _pick(m, start):
    """Return the first non-empty name group at or after group index `start`."""
    for g in m.groups()[start:start + 3]:
        if g:
            return g
    return None


def _count_args(arg_text):
    """Number of top-level, comma separated arguments of a macro call."""
    if arg_text is None or not arg_text.strip():
        return 0
    depth, quote, n, prev = 0, None, 1, ""
    for ch in arg_text:
        if quote:
            if ch == quote and prev != "\\":
                quote = None
        elif ch in "\"'":
            quote = ch
        elif ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
        elif ch == "," and depth == 0:
            n += 1
        prev = ch
    return n


def _usable(name):
    """Skip tokens that are unresolved placeholders ($tok$) or empty."""
    return bool(name) and "$" not in name


def extract_refs(spl):
    """Statically extract knowledge-object references from a chunk of SPL."""
    refs = []
    if not spl or not isinstance(spl, str):
        return refs
    text = _COMMENT.sub(" ", spl)

    def macro_sub(m):
        name, args = m.group(1), m.group(2)
        n = _count_args(args) if args is not None else 0
        key = name if n == 0 else "%s(%d)" % (name, n)
        refs.append(_ref("macro", key, "macro call"))
        if args:
            refs.extend(extract_refs(args))
        return " "

    text = _MACRO.sub(macro_sub, text)

    for m in _RE_LOOKUPISH.finditer(text):
        cmd, name = m.group(1).lower(), _pick(m, 1)
        if _usable(name):
            # outputlookup can create the target, so a missing one is not an error
            refs.append(_ref("lookup", name, cmd, optional=(cmd == "outputlookup")))
    for m in _RE_SAVEDSEARCH.finditer(text):
        name = _pick(m, 0)
        if _usable(name):
            refs.append(_ref("savedsearch", name, "savedsearch"))
    for m in _RE_DATAMODEL.finditer(text):
        name = _pick(m, 1)
        if _usable(name):
            refs.append(_ref("datamodel", name.split(".")[0], m.group(1).lower()))
    for m in _RE_FROM.finditer(text):
        src, name = m.group(1).lower(), _pick(m, 1)
        if not _usable(name):
            continue
        if src == "datamodel":
            refs.append(_ref("datamodel", name.split(".")[0], "from datamodel"))
        elif src == "savedsearch":
            refs.append(_ref("savedsearch", name, "from savedsearch"))
        else:
            refs.append(_ref("lookup", name, "from " + src))
    for m in _RE_EVENTTYPE.finditer(text):
        name = _pick(m, 0)
        if _usable(name):
            refs.append(_ref("eventtype", name, "eventtype="))
    for m in _RE_LOADJOB.finditer(text):
        name = _pick(m, 0)
        if _usable(name):
            parts = name.split(":")
            if len(parts) == 3:  # user:app:name
                refs.append(_ref("savedsearch", parts[2], "loadjob", app_hint=parts[1]))
            else:
                refs.append(_ref("savedsearch", name, "loadjob"))

    seen, out = set(), []
    for r in refs:
        key = (r.kind, r.name, r.detail)
        if key not in seen:
            seen.add(key)
            out.append(r)
    return out


def dashboard_refs(xml_text):
    """References from a Simple XML dashboard or a Dashboard Studio definition."""
    if not xml_text or not isinstance(xml_text, str):
        return []
    refs = []
    risky = re.search(r"<!(DOCTYPE|ENTITY)", xml_text, re.I)
    root = None
    if not risky:  # never feed entity declarations to the XML parser
        try:
            root = ET.fromstring(xml_text)
        except ET.ParseError:
            root = None
    if root is None:
        for q in re.findall(r"<(?:query|searchString|searchTemplate|populatingSearch)[^>]*>(.*?)</",
                            xml_text, re.S | re.I):
            q = re.sub(r"^<!\[CDATA\[|\]\]>$", "", q.strip())
            refs.extend(extract_refs(html.unescape(q)))
        for ref in re.findall(r"<search[^>]*\sref=\"([^\"]+)\"", xml_text, re.I):
            refs.append(_ref("savedsearch", html.unescape(ref), "<search ref>"))
        return refs

    for el in root.iter():
        tag = el.tag.lower() if isinstance(el.tag, str) else ""
        if tag in ("query", "searchstring", "searchtemplate", "populatingsearch"):
            refs.extend(extract_refs(el.text or ""))
        elif tag == "search" and el.get("ref"):
            refs.append(_ref("savedsearch", el.get("ref"), "<search ref>"))
        elif tag == "definition" and el.text:  # Dashboard Studio (JSON in CDATA)
            try:
                definition = json.loads(el.text)
            except ValueError:
                continue
            for ds in (definition.get("dataSources") or {}).values():
                opts = (ds or {}).get("options") or {}
                if isinstance(opts.get("query"), str):
                    refs.extend(extract_refs(opts["query"]))
                if (ds or {}).get("type") == "ds.savedSearch" and opts.get("ref"):
                    refs.append(_ref("savedsearch", opts["ref"], "ds.savedSearch"))
    seen, out = set(), []
    for r in refs:
        key = (r.kind, r.name, r.detail)
        if key not in seen:
            seen.add(key)
            out.append(r)
    return out


def datamodel_refs(content, own_name, known_models):
    """References from a data model definition (JSON string stored in 'description')."""
    model = None
    desc = content.get("description")
    if isinstance(desc, str) and desc.lstrip().startswith("{"):
        try:
            model = json.loads(desc)
        except ValueError:
            model = None
    elif isinstance(content.get("objects"), list):
        model = content
    refs = []
    if not model:
        return refs
    for obj in model.get("objects") or []:
        refs.extend(extract_refs(obj.get("baseSearch") or ""))
        for c in obj.get("constraints") or []:
            refs.extend(extract_refs(c.get("search") or ""))
        for calc in obj.get("calculations") or []:
            if calc.get("lookupName"):
                refs.append(_ref("lookup", calc["lookupName"], "lookup calculation"))
        parent = obj.get("parentName") or ""
        if "." in parent:
            other = parent.split(".")[0]
            if other != own_name and other in known_models:
                refs.append(_ref("datamodel", other, "parent dataset"))
    seen, out = set(), []
    for r in refs:
        key = (r.kind, r.name, r.detail)
        if key not in seen:
            seen.add(key)
            out.append(r)
    return out


def truthy(v):
    if isinstance(v, bool):
        return v
    if v is None:
        return False
    return str(v).strip().lower() in ("1", "true", "t", "yes", "y", "on")


# ------------------------------------------------------------------------ the graph
class Graph(object):
    def __init__(self):
        self.nodes = {}                       # id -> node dict
        self.edge_map = {}                    # (src, dst) -> {"details": set()}
        self.succ = defaultdict(set)          # src -> {dst}   (what src depends on)
        self.pred = defaultdict(set)          # dst -> {src}   (what depends on dst)
        self.broken = []                      # unresolved / unusable references
        self.warnings = []
        self._index = defaultdict(list)       # (type, name) -> [node]
        self._ci_index = defaultdict(list)    # (type, name.lower()) -> [node]

    # -- construction -------------------------------------------------------
    def add_node(self, ntype, name, app, owner, sharing, disabled=False, **extra):
        nid = "%s:%s:%s" % (ntype, app, name)
        if sharing == "user":
            nid += "~" + str(owner)
        node = {
            "id": nid, "type": ntype, "name": name, "app": app or "", "owner": owner or "",
            "sharing": sharing or "", "disabled": bool(disabled),
            "root": False, "root_reason": "", "scheduled": False,
        }
        node.update(extra)
        self.nodes[nid] = node
        self._index[(ntype, name)].append(node)
        self._ci_index[(ntype, name.lower())].append(node)
        return node

    def link(self, src, dst, detail):
        self.succ[src].add(dst)
        self.pred[dst].add(src)
        self.edge_map.setdefault((src, dst), {"details": set()})["details"].add(detail)

    def candidates(self, ntype, name):
        c = self._index.get((ntype, name))
        return c if c else self._ci_index.get((ntype, name.lower()), [])

    @staticmethod
    def visible(cand, src):
        """Can `src` see `cand` given Splunk's app/global/private sharing model?"""
        if cand["sharing"] in ("global", "system"):
            return True
        if cand["app"] != src["app"]:
            return False
        return cand["sharing"] != "user" or cand["owner"] == src["owner"]

    def resolve(self, ref, src):
        """-> (list of target nodes, failure reason or None)."""
        targets = REF_TARGETS[ref.kind]
        found_any = []
        for ttype in targets:
            if ref.kind == "eventtype" and any(ch in ref.name for ch in "*?"):
                pat = ref.name.lower()
                names = [n for (t, _), nodes in self._index.items() if t == ttype for n in nodes
                         if fnmatch.fnmatchcase(n["name"].lower(), pat)]
                vis = [n for n in names if self.visible(n, src)]
                if vis:
                    return vis, None
                continue
            cands = self.candidates(ttype, ref.name)
            if ref.app_hint:
                hinted = [c for c in cands if c["app"] == ref.app_hint]
                cands = hinted or cands
            found_any.extend(cands)
            vis = [c for c in cands if self.visible(c, src)]
            if vis:
                vis.sort(key=lambda c: (c["app"] != src["app"], c["sharing"] == "user", c["app"], c["id"]))
                return [vis[0]], None
        if ref.kind == "eventtype" and any(ch in ref.name for ch in "*?"):
            return [], None  # a wildcard that matches nothing is not an error
        if found_any:
            return [], "not_shared"
        return [], "not_found"

    # -- read helpers ---------------------------------------------------------
    def edges(self):
        out = []
        for (s, d), meta in sorted(self.edge_map.items()):
            sn, dn = self.nodes[s], self.nodes[d]
            out.append({
                "src": s, "dst": d,
                "relationship": REL_BY_TARGET.get(dn["type"], "uses"),
                "detail": ", ".join(sorted(meta["details"])),
                "cross_app": sn["app"] != dn["app"],
            })
        return out

    def degree(self, nid):
        return len(self.pred.get(nid, ())), len(self.succ.get(nid, ()))

    # -- (de)serialisation (for the per-user cache) --------------------------
    def to_dict(self):
        return {
            "nodes": list(self.nodes.values()),
            "edges": [[s, d, sorted(m["details"])] for (s, d), m in self.edge_map.items()],
            "broken": self.broken,
            "warnings": self.warnings,
        }

    @classmethod
    def from_dict(cls, data):
        g = cls()
        for n in data["nodes"]:
            g.nodes[n["id"]] = n
            g._index[(n["type"], n["name"])].append(n)
            g._ci_index[(n["type"], n["name"].lower())].append(n)
        for s, d, details in data["edges"]:
            for det in details:
                g.link(s, d, det)
        g.broken = data.get("broken", [])
        g.warnings = data.get("warnings", [])
        return g


def build_graph(inv):
    """Build a Graph from a normalised inventory dict (see ko_collect.collect)."""
    g = Graph()
    pending = []  # (node, [Ref])

    def entries(key):
        return inv.get(key) or []

    for e in entries("savedsearches"):
        c = e["content"]
        scheduled = truthy(c.get("is_scheduled"))
        node = g.add_node(T_SAVEDSEARCH, e["name"], e["app"], e["owner"], e["sharing"],
                          disabled=truthy(c.get("disabled")), scheduled=scheduled,
                          alert=bool(c.get("alert_type") and c.get("alert_type") != "always"))
        if not node["disabled"]:
            if scheduled:
                node["root"], node["root_reason"] = True, "scheduled"
            elif truthy(c.get("auto_summarize")):
                node["root"], node["root_reason"] = True, "report acceleration"
        pending.append((node, extract_refs(c.get("search"))))

    for e in entries("macros"):
        c = e["content"]
        node = g.add_node(T_MACRO, e["name"], e["app"], e["owner"], e["sharing"],
                          disabled=truthy(c.get("disabled")))
        pending.append((node, extract_refs(c.get("definition"))))

    for e in entries("transforms"):
        c = e["content"]
        node = g.add_node(T_LOOKUP, e["name"], e["app"], e["owner"], e["sharing"],
                          disabled=truthy(c.get("disabled")))
        refs = []
        if c.get("collection"):
            refs.append(_ref("kvstore", c["collection"], "collection"))
        if c.get("filename"):
            refs.append(_ref("lookup_file", c["filename"], "filename"))
        pending.append((node, refs))

    for e in entries("lookup_files"):
        g.add_node(T_LOOKUP_FILE, e["name"], e["app"], e["owner"], e["sharing"])

    for e in entries("kvstore"):
        g.add_node(T_KVSTORE, e["name"], e["app"], e["owner"], e["sharing"],
                   disabled=truthy(e["content"].get("disabled")))

    for e in entries("eventtypes"):
        c = e["content"]
        node = g.add_node(T_EVENTTYPE, e["name"], e["app"], e["owner"], e["sharing"],
                          disabled=truthy(c.get("disabled")))
        pending.append((node, extract_refs(c.get("search"))))

    model_names = set(e["name"] for e in entries("datamodels"))
    for e in entries("datamodels"):
        c = e["content"]
        accel = c.get("acceleration")
        if isinstance(accel, str) and accel.strip().startswith("{"):
            try:
                accel = json.loads(accel)
            except ValueError:
                accel = {}
        node = g.add_node(T_DATAMODEL, e["name"], e["app"], e["owner"], e["sharing"],
                          disabled=truthy(c.get("disabled")))
        if isinstance(accel, dict) and truthy(accel.get("enabled")) and not node["disabled"]:
            node["root"], node["root_reason"] = True, "accelerated"
        pending.append((node, datamodel_refs(c, e["name"], model_names)))

    for e in entries("views"):
        c = e["content"]
        if "isDashboard" in c and not truthy(c.get("isDashboard")):
            continue
        data = c.get("eai:data")
        refs = dashboard_refs(data) if isinstance(data, str) else []
        node = g.add_node(T_DASHBOARD, e["name"], e["app"], e["owner"], e["sharing"],
                          disabled=truthy(c.get("disabled")))
        if not node["disabled"]:
            node["root"], node["root_reason"] = True, "dashboard"
        pending.append((node, refs))

    for node, refs in pending:
        for r in refs:
            targets, reason = g.resolve(r, node)
            for t in targets:
                g.link(node["id"], t["id"], r.detail)
                if t["disabled"] and not r.optional:
                    g.broken.append(_broken(node, r, "disabled_target", [t["app"]]))
            if reason and not r.optional:
                apps = sorted(set(c["app"] for tt in REF_TARGETS[r.kind]
                                  for c in g.candidates(tt, r.name)))
                g.broken.append(_broken(node, r, reason, apps))

    # Automatic lookups (props.conf LOOKUP-*) run on every search of a sourcetype.
    for e in entries("props_lookups"):
        c = e["content"]
        if truthy(c.get("disabled")):
            continue
        src = {"app": e["app"], "owner": e["owner"], "sharing": e["sharing"]}
        for name in re.split(r"[\s,]+", str(c.get("transform") or "").strip()):
            if not name:
                continue
            targets, _ = g.resolve(_ref("lookup", name, "automatic lookup"), src)
            for t in targets:
                if t["type"] == T_LOOKUP and not t["disabled"]:
                    t["root"] = True
                    t["root_reason"] = "automatic lookup (%s)" % (c.get("stanza") or e["name"])
    return g


def _broken(src, ref, reason, apps):
    return {
        "src": src["id"], "ref_kind": ref.kind, "ref_name": ref.name, "detail": ref.detail,
        "reason": reason, "found_in_apps": apps,
    }


# ---------------------------------------------------------------------- algorithms
def tarjan_scc(node_ids, succ):
    """Iterative Tarjan strongly-connected-components (no recursion limit issues)."""
    index, low, onstack, stack, comps = {}, {}, set(), [], []
    counter = 0
    for root in sorted(node_ids):
        if root in index:
            continue
        index[root] = low[root] = counter
        counter += 1
        stack.append(root)
        onstack.add(root)
        work = [(root, iter(sorted(succ.get(root, ()))))]
        while work:
            v, it = work[-1]
            descended = False
            for w in it:
                if w not in index:
                    index[w] = low[w] = counter
                    counter += 1
                    stack.append(w)
                    onstack.add(w)
                    work.append((w, iter(sorted(succ.get(w, ())))))
                    descended = True
                    break
                if w in onstack:
                    low[v] = min(low[v], index[w])
            if descended:
                continue
            work.pop()
            if work:
                parent = work[-1][0]
                low[parent] = min(low[parent], low[v])
            if low[v] == index[v]:
                comp = []
                while True:
                    w = stack.pop()
                    onstack.discard(w)
                    comp.append(w)
                    if w == v:
                        break
                comps.append(comp)
    return comps


def find_cycles(g):
    """Return one record per circular dependency group (SCC > 1 node, or a self-loop)."""
    out = []
    for comp in tarjan_scc(g.nodes.keys(), g.succ):
        members = sorted(comp)
        if len(members) == 1 and members[0] not in g.succ.get(members[0], ()):
            continue
        out.append({"members": members, "example": _example_cycle(g, members)})
    out.sort(key=lambda c: (-len(c["members"]), c["members"][0]))
    return out


def _example_cycle(g, members):
    """Shortest cycle through the first member, as a closed path of node ids."""
    start, allowed = members[0], set(members)
    if start in g.succ.get(start, ()):
        return [start, start]
    parent, dq = {start: None}, deque([start])
    while dq:
        v = dq.popleft()
        for w in sorted(g.succ.get(v, ())):
            if w == start:
                path, cur = [], v
                while cur is not None:  # v ... start (parent[start] is None)
                    path.append(cur)
                    cur = parent[cur]
                path.reverse()          # start ... v
                return path + [start]   # close the loop
            if w in allowed and w not in parent:
                parent[w] = v
                dq.append(w)
    return members + [members[0]]


def cycle_nodes(g):
    s = set()
    for c in find_cycles(g):
        s.update(c["members"])
    return s


def find_matches(g, target, ttype=None):
    """Resolve a user supplied target (node id or bare name) to node ids."""
    if not target:
        return []
    if target in g.nodes:
        return [target]
    exact = [n["id"] for n in g.nodes.values()
             if n["name"] == target and (not ttype or n["type"] == ttype)]
    if exact:
        return sorted(exact)
    low = target.lower()
    return sorted(n["id"] for n in g.nodes.values()
                  if n["name"].lower() == low and (not ttype or n["type"] == ttype))


def traverse(g, start_ids, direction="dependents", max_depth=10):
    """BFS. direction='dependents': who breaks if the start changes (follow pred).
    direction='dependencies': what the start relies on (follow succ).
    -> {node_id: (depth, parent_id)}"""
    adj = g.pred if direction == "dependents" else g.succ
    seen = {s: (0, None) for s in start_ids}
    dq = deque(start_ids)
    while dq:
        v = dq.popleft()
        depth = seen[v][0]
        if depth >= max_depth:
            continue
        for w in sorted(adj.get(v, ())):
            if w not in seen:
                seen[w] = (depth + 1, v)
                dq.append(w)
    return seen


def path_to(seen, nid):
    """Walk parent pointers from nid back to the traversal start."""
    path, cur = [], nid
    while cur is not None:
        path.append(cur)
        cur = seen[cur][1]
    return path


def impact(g, target_ids, direction="dependents", max_depth=10):
    seen = traverse(g, target_ids, direction, max_depth)
    rows = []
    for nid, (depth, _) in seen.items():
        if depth == 0:
            continue
        n = g.nodes[nid]
        rows.append({
            "node": n, "depth": depth,
            "path": path_to(seen, nid),
            "user_facing": bool(n["root"]) and not n["disabled"],
        })
    rows.sort(key=lambda r: (r["depth"], r["node"]["type"], r["node"]["name"]))
    return rows


def find_unused(g, ignore_apps=(), adhoc=None):
    """Objects not reachable from any live entry point.

    Entry points ("roots") are enabled dashboards, scheduled searches, accelerated
    data models/reports and automatic lookups. `adhoc` optionally maps node id ->
    number of ad hoc uses seen in the audit log.
    """
    adhoc = adhoc or {}
    reach = set()
    dq = deque()
    for n in g.nodes.values():
        if n["root"] and not n["disabled"]:
            reach.add(n["id"])
            dq.append(n["id"])
    while dq:
        v = dq.popleft()
        if g.nodes[v]["disabled"]:
            continue
        for w in g.succ.get(v, ()):
            if w not in reach:
                reach.add(w)
                dq.append(w)
    ignore = set(a for a in ignore_apps if a)
    rows = []
    for n in sorted(g.nodes.values(), key=lambda x: (x["type"], x["app"], x["name"])):
        if n["id"] in reach or n["app"] in ignore:
            continue
        referrers = [p for p in g.pred.get(n["id"], ()) if p != n["id"]]
        if not referrers:
            reason = "No references found"
        else:
            reason = "Only referenced by unused or disabled objects"
        if n["disabled"]:
            reason = "Disabled. " + reason
        hits = adhoc.get(n["id"], 0)
        if hits:
            status = "adhoc_only"
        else:
            status = "unused"
        rows.append({"node": n, "reason": reason, "referenced_by": len(referrers),
                     "adhoc_hits": hits, "status": status})
    return rows


def app_rollup(g):
    """App -> app dependency counts."""
    agg = defaultdict(lambda: {"edges": 0, "objects": set()})
    for (s, d) in g.edge_map:
        sa, da = g.nodes[s]["app"], g.nodes[d]["app"]
        if sa == da:
            continue
        a = agg[(sa, da)]
        a["edges"] += 1
        a["objects"].add(d)
    return [{"src_app": sa, "dst_app": da, "edges": v["edges"], "objects_used": len(v["objects"])}
            for (sa, da), v in sorted(agg.items())]


def top_blast_radius(g, limit=25, ignore_apps=()):
    ignore = set(a for a in ignore_apps if a)
    cand = sorted((n for n in g.nodes.values() if g.pred.get(n["id"]) and n["app"] not in ignore),
                  key=lambda n: (-len(g.pred[n["id"]]), n["id"]))[:max(limit * 4, limit)]
    rows = []
    for n in cand:
        seen = traverse(g, [n["id"]], "dependents", 50)
        deps = [x for x in seen if x != n["id"]]
        rows.append({
            "node": n, "direct": len(g.pred[n["id"]] - {n["id"]}), "transitive": len(deps),
            "user_facing": sum(1 for x in deps if g.nodes[x]["root"] and not g.nodes[x]["disabled"]),
            "apps": sorted(set(g.nodes[x]["app"] for x in deps)),
        })
    rows.sort(key=lambda r: (-r["user_facing"], -r["transitive"], r["node"]["id"]))
    return rows[:limit]


def app_exports(g, app):
    """Objects in `app` that objects outside the app depend on (what an upgrade could break)."""
    rows = []
    for n in sorted(g.nodes.values(), key=lambda x: (x["type"], x["name"])):
        if n["app"] != app:
            continue
        ext_direct = [p for p in g.pred.get(n["id"], ()) if g.nodes[p]["app"] != app]
        if not ext_direct:
            continue
        seen = traverse(g, [n["id"]], "dependents", 50)
        ext = [x for x in seen if x != n["id"] and g.nodes[x]["app"] != app]
        uf = [x for x in ext if g.nodes[x]["root"] and not g.nodes[x]["disabled"]]
        rows.append({
            "node": n, "direct_external": len(ext_direct), "external_total": len(ext),
            "user_facing": len(uf),
            "external_apps": sorted(set(g.nodes[x]["app"] for x in ext)),
            "risk": "high" if uf else "medium",
        })
    rows.sort(key=lambda r: (-r["user_facing"], -r["external_total"], r["node"]["id"]))
    return rows


def app_imports(g, app):
    """Objects outside `app` that objects inside the app depend on."""
    rows = []
    for (s, d), meta in sorted(g.edge_map.items()):
        sn, dn = g.nodes[s], g.nodes[d]
        if sn["app"] == app and dn["app"] != app:
            rows.append({"src": sn, "dst": dn, "detail": ", ".join(sorted(meta["details"]))})
    return rows


def app_summary(g, ignore_apps=()):
    """One row per app with an upgrade-risk score."""
    ignore = set(a for a in ignore_apps if a)
    apps = sorted(set(n["app"] for n in g.nodes.values()))
    cycles = find_cycles(g)
    cyc_by_app = defaultdict(int)
    for c in cycles:
        for a in set(g.nodes[m]["app"] for m in c["members"]):
            cyc_by_app[a] += 1
    broken_by_app = defaultdict(int)
    for b in g.broken:
        broken_by_app[g.nodes[b["src"]]["app"]] += 1
    rows = []
    for a in apps:
        if a in ignore:
            continue
        objs = [n for n in g.nodes.values() if n["app"] == a]
        exported = [n for n in objs if any(g.nodes[p]["app"] != a for p in g.pred.get(n["id"], ()))]
        ext_dependents = set()
        for n in exported:
            ext_dependents.update(p for p in g.pred[n["id"]] if g.nodes[p]["app"] != a)
        imported = set(d for s in (n["id"] for n in objs) for d in g.succ.get(s, ())
                       if g.nodes[d]["app"] != a)
        dep_apps = set(g.nodes[p]["app"] for p in ext_dependents)
        score = 3 * len(exported) + len(imported) + 2 * broken_by_app[a] + 5 * cyc_by_app[a]
        rows.append({
            "app": a, "objects": len(objs), "exported_objects": len(exported),
            "external_dependents": len(ext_dependents), "dependent_apps": len(dep_apps),
            "imported_objects": len(imported), "broken_refs": broken_by_app[a],
            "cycles": cyc_by_app[a], "risk_score": score,
            "risk": "high" if score >= 30 else ("medium" if score >= 10 else "low"),
        })
    rows.sort(key=lambda r: (-r["risk_score"], r["app"]))
    return rows


def subgraph(g, app=None, types=None, focus_ids=None, depth=2, direction="both",
             limit=400, hide_isolated=False):
    """Pick the nodes to draw. Returns (node_ids, truncated, total_candidates)."""
    types = set(types) if types else None
    if focus_ids:
        keep = set(focus_ids)
        if direction in ("both", "dependents"):
            keep.update(traverse(g, focus_ids, "dependents", depth).keys())
        if direction in ("both", "dependencies"):
            keep.update(traverse(g, focus_ids, "dependencies", depth).keys())
    elif app:
        keep = set(n["id"] for n in g.nodes.values() if n["app"] == app)
        # one hop of context across app boundaries
        for nid in list(keep):
            keep.update(g.succ.get(nid, ()))
            keep.update(g.pred.get(nid, ()))
    else:
        keep = set(g.nodes)
    if types:
        keep = set(k for k in keep if g.nodes[k]["type"] in types or k in (focus_ids or ()))
    if hide_isolated:
        keep = set(k for k in keep if any(w in keep for w in g.succ.get(k, ()))
                   or any(w in keep for w in g.pred.get(k, ())) or k in (focus_ids or ()))
    total = len(keep)
    truncated = False
    if len(keep) > limit:
        truncated = True
        score = lambda k: (k in (focus_ids or ()), len(g.pred.get(k, ())) + len(g.succ.get(k, ())))
        keep = set(sorted(keep, key=lambda k: (score(k), k), reverse=True)[:limit])
    return keep, truncated, total
