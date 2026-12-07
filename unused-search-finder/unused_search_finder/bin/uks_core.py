# -*- coding: utf-8 -*-
"""Pure-Python core of Unused Search Finder (no Splunk imports, fully unit-testable).

* extract_refs()      - find knowledge-object references inside SPL text
* dashboard_queries() - pull SPL + saved-search refs out of Simple XML / Dashboard Studio
* Graph               - nodes (knowledge objects) + edges ("A uses B"), impact analysis
Compatible with Python 3.7+ (Splunk 8.x / 9.x).
"""
import fnmatch
import json
import re
import xml.etree.ElementTree as ET
from html import unescape

TRUE = ('1', 'true', 't', 'yes', 'on')


def truthy(v):
    return str(v).strip().lower() in TRUE


def unquote_arg(v):
    """Splunk hands command option values over with their surrounding quotes intact."""
    v = (v or '').strip()
    if len(v) >= 2 and v[0] == v[-1] and v[0] in '"\'':
        v = v[1:-1].replace('\\"', '"')
    return v


def safe_msg(text):
    """The SDK str.format()s messages it writes to the UI; escape braces so REST error JSON can't crash it."""
    return str(text).replace('{', '{{').replace('}', '}}')


# --------------------------------------------------------------------------- SPL parsing
_COMMENT_RE = re.compile(r'```.*?```', re.S)
_MACRO_RE = re.compile(r'`([^`\n]+)`')
_OPTS = r'((?:\s+\w+\s*=\s*(?:"[^"]*"|[^\s|]+))*)'
_LOOKUP_RE = re.compile(r'(?:^|\|)\s*(lookup|inputlookup|outputlookup)\b' + _OPTS + r'\s+(?:"([^"]+)"|([^\s|,]+))', re.I)
_SAVEDSEARCH_RE = re.compile(r'(?:^|\|)\s*savedsearch\s+(?:"([^"]+)"|([^\s|]+))', re.I)
_LOADJOB_RE = re.compile(r'\bloadjob\b[^|]*?\bsavedsearch\s*=\s*(?:"([^"]+)"|([^\s|]+))', re.I)
_EVENTTYPE_RE = re.compile(r'\beventtype\s*=\s*(?:"([^"]+)"|([^\s)|]+))', re.I)
_DM_EQ_RE = re.compile(r'\bdatamodel\s*[:=]\s*"?([A-Za-z0-9_]+)', re.I)
_DM_CMD_RE = re.compile(r'(?:^|\|)\s*datamodel\s+"?([A-Za-z0-9_]+)', re.I)


def split_args(s):
    """Split on top-level commas, respecting quotes and parentheses."""
    out, cur, depth, q = [], [], 0, None
    for ch in s:
        if q:
            cur.append(ch)
            if ch == q:
                q = None
        elif ch in '"\'':
            q = ch
            cur.append(ch)
        elif ch == '(':
            depth += 1
            cur.append(ch)
        elif ch == ')':
            depth -= 1
            cur.append(ch)
        elif ch == ',' and depth == 0:
            out.append(''.join(cur))
            cur = []
        else:
            cur.append(ch)
    if cur or out:
        out.append(''.join(cur))
    return out


def macro_ref_name(inner):
    """`foo(a,b)` -> 'foo(2)'; `foo` -> 'foo'. Matches how Splunk names macro definitions."""
    inner = inner.strip()
    if inner.endswith(')') and '(' in inner:
        name, rest = inner.split('(', 1)
        body = rest[:-1]
        n = len(split_args(body)) if body.strip() else 0
        return '%s(%d)' % (name.strip(), n) if n else name.strip()
    return inner


def extract_refs(spl):
    """Return a sorted list of (kind, name, relation) tuples referenced by an SPL string.

    kind: macro | lookup | savedsearch | eventtype | datamodel
    relation: uses | reads | writes
    """
    if not spl:
        return []
    text = _COMMENT_RE.sub(' ', spl)
    refs = set()
    for m in _MACRO_RE.finditer(text):
        refs.add(('macro', macro_ref_name(m.group(1)), 'uses'))
    text = _MACRO_RE.sub(' ', text)  # macros are not SPL commands; hide them from the regexes below

    for m in _LOOKUP_RE.finditer(text):
        cmd = m.group(1).lower()
        target = (m.group(3) or m.group(4) or '').strip()
        if target and not target.startswith('$'):
            refs.add(('lookup', target, 'writes' if cmd == 'outputlookup' else 'reads'))
    for m in _SAVEDSEARCH_RE.finditer(text):
        refs.add(('savedsearch', (m.group(1) or m.group(2)).strip(), 'uses'))
    for m in _LOADJOB_RE.finditer(text):
        refs.add(('savedsearch', (m.group(1) or m.group(2)).split(':')[-1], 'uses'))
    for m in _EVENTTYPE_RE.finditer(text):
        refs.add(('eventtype', (m.group(1) or m.group(2)).strip(), 'uses'))
    for rx in (_DM_EQ_RE, _DM_CMD_RE):
        for m in rx.finditer(text):
            refs.add(('datamodel', m.group(1), 'uses'))
    return sorted(refs)


# --------------------------------------------------------------------------- dashboards
def _walk_studio(obj, queries, refs):
    if isinstance(obj, dict):
        opts = obj.get('options')
        if isinstance(opts, dict):
            if str(obj.get('type', '')).startswith('ds.savedSearch') and isinstance(opts.get('ref'), str):
                refs.append(opts['ref'])
            if isinstance(opts.get('query'), str):
                queries.append(opts['query'])
        for v in obj.values():
            _walk_studio(v, queries, refs)
    elif isinstance(obj, list):
        for v in obj:
            _walk_studio(v, queries, refs)


def dashboard_queries(xml_text):
    """Return (queries, saved_search_refs) for a Simple XML or Dashboard Studio view."""
    queries, refs = [], []
    if not xml_text:
        return queries, refs
    try:
        root = ET.fromstring(xml_text.encode('utf-8') if isinstance(xml_text, str) else xml_text)
    except ET.ParseError:
        root = None
    if root is None:  # malformed XML: best-effort regex
        queries += [unescape(q) for q in re.findall(r'<query>(.*?)</query>', xml_text, re.S)]
        refs += re.findall(r'<search[^>]*\bref="([^"]+)"', xml_text)
        return queries, refs
    for el in root.iter():
        tag = el.tag.split('}')[-1]
        if tag == 'query' and el.text and el.text.strip():
            queries.append(el.text.strip())
        elif tag == 'search' and el.get('ref'):
            refs.append(el.get('ref'))
        elif tag == 'definition' and el.text and el.text.strip().startswith('{'):
            try:
                _walk_studio(json.loads(el.text), queries, refs)
            except ValueError:
                pass
    return queries, refs


# --------------------------------------------------------------------------- graph
KINDS = ('savedsearch', 'dashboard', 'macro', 'lookup_def', 'lookup_file', 'eventtype', 'datamodel')
# SPL "lookup" kind can resolve to a definition or a file
_RESOLVE = {
    'macro': ('macro',), 'savedsearch': ('savedsearch',), 'eventtype': ('eventtype',),
    'datamodel': ('datamodel',), 'lookup': ('lookup_def', 'lookup_file'),
}


class Node(object):
    __slots__ = ('type', 'app', 'name', 'owner', 'sharing', 'disabled', 'data')

    def __init__(self, type_, app, name, owner='', sharing='', disabled=False, data=None):
        self.type, self.app, self.name = type_, app, name
        self.owner, self.sharing, self.disabled = owner, sharing, disabled
        self.data = data or {}

    @property
    def key(self):
        return (self.type, self.app, self.name)

    def label(self):
        return '%s:%s' % (self.type, self.name)


class Edge(object):
    __slots__ = ('src', 'relation', 'dst_type', 'dst_name', 'dst', 'exists')

    def __init__(self, src, relation, dst_type, dst_name, dst, exists):
        self.src, self.relation, self.dst_type, self.dst_name = src, relation, dst_type, dst_name
        self.dst, self.exists = dst, exists  # dst: node key or None; exists: 'yes' | 'no' | 'external'


def _entry_parts(e):
    acl = e.get('acl') or {}
    return e.get('name', ''), acl.get('app', ''), acl.get('owner', ''), acl.get('sharing', ''), (e.get('content') or {})


class Graph(object):
    def __init__(self):
        self.nodes = {}      # key -> Node
        self.edges = []      # list[Edge]
        self._by_name = {}   # (type, name) -> [Node]

    # ---- building
    def add_node(self, node):
        self.nodes[node.key] = node
        self._by_name.setdefault((node.type, node.name), []).append(node)
        return node

    def load(self, saved_searches=(), views=(), macros=(), transforms=(), lookup_files=(), eventtypes=(), datamodels=()):
        for e in saved_searches:
            n, app, owner, sharing, c = _entry_parts(e)
            self.add_node(Node('savedsearch', app, n, owner, sharing, truthy(c.get('disabled', 0)), c))
        for e in views:
            n, app, owner, sharing, c = _entry_parts(e)
            self.add_node(Node('dashboard', app, n, owner, sharing, False, c))
        for e in macros:
            n, app, owner, sharing, c = _entry_parts(e)
            self.add_node(Node('macro', app, n, owner, sharing, truthy(c.get('disabled', 0)), c))
        for e in transforms:
            n, app, owner, sharing, c = _entry_parts(e)
            self.add_node(Node('lookup_def', app, n, owner, sharing, truthy(c.get('disabled', 0)), c))
        for e in lookup_files:
            n, app, owner, sharing, c = _entry_parts(e)
            self.add_node(Node('lookup_file', app, n, owner, sharing, False, c))
        for e in eventtypes:
            n, app, owner, sharing, c = _entry_parts(e)
            self.add_node(Node('eventtype', app, n, owner, sharing, truthy(c.get('disabled', 0)), c))
        for e in datamodels:
            n, app, owner, sharing, c = _entry_parts(e)
            self.add_node(Node('datamodel', app, n, owner, sharing, truthy(c.get('disabled', 0)), c))
        self._build_edges()
        return self

    def _texts(self, node):
        """Yield (spl_text, extra_dashboard_refs) for a node."""
        c = node.data
        if node.type == 'savedsearch':
            return [c.get('search', '')], []
        if node.type == 'eventtype':
            return [c.get('search', '')], []
        if node.type == 'macro':
            return [c.get('definition', '')], []
        if node.type == 'datamodel':
            return [c.get('description', '') or ''], []
        if node.type == 'dashboard':
            return dashboard_queries(c.get('eai:data', ''))
        return [], []

    def _build_edges(self):
        for node in list(self.nodes.values()):
            if node.type == 'lookup_def':
                fn = node.data.get('filename')
                if fn:
                    self._link(node, 'lookup_file', fn, 'reads')
                if node.data.get('collection'):
                    self.edges.append(Edge(node.key, 'reads', 'kvstore', node.data['collection'], None, 'external'))
                continue
            texts, refs = self._texts(node)
            seen = set()
            for t in texts:
                for kind, name, rel in extract_refs(t):
                    if (kind, name, rel) not in seen:
                        seen.add((kind, name, rel))
                        self._link_ref(node, kind, name, rel)
            for r in refs:
                if ('savedsearch', r, 'uses') not in seen:
                    seen.add(('savedsearch', r, 'uses'))
                    self._link_ref(node, 'savedsearch', r, 'uses')

    def _pick(self, kind, name, from_app):
        cands = self._by_name.get((kind, name), [])
        if not cands:
            return None
        for n in cands:
            if n.app == from_app:
                return n
        for n in cands:
            if n.sharing in ('global', 'system'):
                return n
        return cands[0]

    def _link_ref(self, src, kind, name, rel):
        if kind == 'eventtype' and any(ch in name for ch in '*?'):
            hits = [n for (t, _), ns in self._by_name.items() if t == 'eventtype' for n in ns if fnmatch.fnmatch(n.name, name)]
            if hits:
                for n in hits:
                    self.edges.append(Edge(src.key, rel, 'eventtype', n.name, n.key, 'yes'))
                return
        if kind == 'lookup':
            for cand in (name, name + '.csv') if not name.lower().endswith(('.csv', '.csv.gz')) else (name,):
                for dt in ('lookup_def', 'lookup_file'):
                    hit = self._pick(dt, cand, src.app)
                    if hit:
                        self.edges.append(Edge(src.key, rel, hit.type, hit.name, hit.key, 'yes'))
                        return
            dt = 'lookup_file' if name.lower().endswith(('.csv', '.csv.gz')) else 'lookup_def'
            self.edges.append(Edge(src.key, rel, dt, name, None, 'no'))
            return
        hit = self._pick(kind, name, src.app)
        if hit:
            if hit.key == src.key:
                return  # self-reference
            self.edges.append(Edge(src.key, rel, hit.type, hit.name, hit.key, 'yes'))
        else:
            self.edges.append(Edge(src.key, rel, kind, name, None, 'no'))

    def _link(self, src, dst_type, name, rel):
        hit = self._pick(dst_type, name, src.app)
        if hit:
            self.edges.append(Edge(src.key, rel, hit.type, hit.name, hit.key, 'yes'))
        else:
            self.edges.append(Edge(src.key, rel, dst_type, name, None, 'no'))

    # ---- queries
    def used_by(self, key):
        return [e for e in self.edges if e.dst == key]

    def uses(self, key):
        return [e for e in self.edges if e.src == key]

    def find(self, name, type_=None):
        out = []
        for n in self.nodes.values():
            if (type_ in (None, '', '*') or n.type == type_) and fnmatch.fnmatch(n.name.lower(), name.lower()):
                out.append(n)
        return out

    def impact(self, start_keys, direction='usedby', depth=3):
        """BFS. direction 'usedby' = what breaks if I disable/delete X; 'uses' = what X depends on.
        Returns list of (distance, node_key, via_edge)."""
        out, seen = [], set(start_keys)
        frontier = list(start_keys)
        for dist in range(1, depth + 1):
            nxt = []
            for k in frontier:
                edges = self.used_by(k) if direction == 'usedby' else self.uses(k)
                for e in edges:
                    target = e.src if direction == 'usedby' else e.dst
                    if target is None or target in seen:
                        continue
                    seen.add(target)
                    out.append((dist, target, e))
                    nxt.append(target)
            frontier = nxt
            if not frontier:
                break
        return out
