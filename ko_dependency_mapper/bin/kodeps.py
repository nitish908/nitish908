#!/usr/bin/env python
"""| kodeps - Knowledge Object Dependency Mapper generating search command.

    | kodeps mode=summary
    | kodeps mode=graph app=search target="My Macro" depth=2
    | kodeps mode=impact target="my_macro" target_type=macro
    | kodeps mode=unused audit_days=30
    | kodeps mode=cycles | kodeps mode=broken | kodeps mode=top
    | kodeps mode=app_summary | kodeps mode=app_exports app=my_app

See README.md for the full option list.
"""
import os
import sys

_HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(_HERE, "lib"))
sys.path.insert(0, _HERE)

from splunklib.searchcommands import (Configuration, GeneratingCommand, Option,  # noqa: E402
                                      dispatch, validators)

import ko_collect  # noqa: E402
import ko_graph as K  # noqa: E402

MODES = ("summary", "graph", "nodes", "edges", "unused", "cycles", "broken", "impact",
         "top", "apps", "app_summary", "app_exports", "app_imports")

NODE_FIELDS = ["id", "type", "name", "app", "owner", "sharing", "disabled", "root",
               "root_reason", "in_degree", "out_degree", "in_cycle", "unused"]
EDGE_FIELDS = ["src", "src_type", "src_name", "src_app", "dst", "dst_type", "dst_name",
               "dst_app", "relationship", "detail", "cross_app"]
GRAPH_FIELDS = ["row_kind"] + NODE_FIELDS + EDGE_FIELDS + ["truncated", "total_candidates"]

REASON_TEXT = {
    "not_found": "Referenced object does not exist",
    "not_shared": "Object exists but is not shared with this app (app-private in another app)",
    "disabled_target": "Referenced object is disabled",
}


def _b(v):
    return 1 if v else 0


def _star(v):
    """Dashboard dropdowns use '*' for 'no filter'."""
    v = (v or "").strip()
    return "" if v == "*" else v


def _row(fields, **values):
    r = dict((f, "") for f in fields)
    r.update(values)
    return r


def node_row(g, n, in_cycle=(), unused=()):
    indeg, outdeg = g.degree(n["id"])
    return {
        "id": n["id"], "type": n["type"], "name": n["name"], "app": n["app"], "owner": n["owner"],
        "sharing": n["sharing"], "disabled": _b(n["disabled"]), "root": _b(n["root"]),
        "root_reason": n["root_reason"], "in_degree": indeg, "out_degree": outdeg,
        "in_cycle": _b(n["id"] in in_cycle), "unused": _b(n["id"] in unused),
    }


def edge_row(g, e):
    s, d = g.nodes[e["src"]], g.nodes[e["dst"]]
    return {
        "src": s["id"], "src_type": s["type"], "src_name": s["name"], "src_app": s["app"],
        "dst": d["id"], "dst_type": d["type"], "dst_name": d["name"], "dst_app": d["app"],
        "relationship": e["relationship"], "detail": e["detail"], "cross_app": _b(e["cross_app"]),
    }


@Configuration(type="reporting", streaming=False)
class KoDepsCommand(GeneratingCommand):
    mode = Option(doc="What to report (default: summary).", default="summary",
                  validate=validators.Match("mode", r"^[a-z_]+$"))
    source = Option(doc="live (REST, default) or sample (bundled demo estate).", default="live",
                    validate=validators.Match("source", r"^(live|sample)$"))
    app = Option(doc="Restrict to / report on this app.", default="")
    types = Option(doc="Comma separated object types to include in graph mode.", default="")
    target = Option(doc="Object name or id for impact / graph focus.", default="")
    target_type = Option(doc="Disambiguate target by type (e.g. macro).", default="")
    direction = Option(doc="dependents | dependencies | both.", default="",
                       validate=validators.Match("direction", r"^(dependents|dependencies|both|\*|)$"))
    depth = Option(doc="Traversal depth (default 2 for graph, 10 for impact).",
                   default=None, validate=validators.Integer(minimum=1, maximum=50))
    limit = Option(doc="Max rows / graph nodes.", default=None,
                   validate=validators.Integer(minimum=1, maximum=5000))
    hide_isolated = Option(doc="Graph mode: drop nodes without edges.", default=False,
                           validate=validators.Boolean())
    ignore_apps = Option(doc="Comma separated apps ignored by unused/broken/top findings; "
                             "'none' disables.", default=K.DEFAULT_IGNORE_APPS)
    audit_days = Option(doc="unused mode: look back this many days in _audit for ad hoc use.",
                        default=0, validate=validators.Integer(minimum=0, maximum=365))
    refresh = Option(doc="Bypass the per-user cache.", default=False, validate=validators.Boolean())
    cache_ttl = Option(doc="Cache lifetime in seconds (default 300).", default=300,
                       validate=validators.Integer(minimum=0, maximum=86400))

    # ------------------------------------------------------------------ plumbing
    def _warn(self, text):
        # write_warning() runs str.format() on its message; REST error bodies contain braces.
        self.write_warning("{0}", text)

    def _graph(self):
        for name in ("app", "types", "target", "target_type", "direction"):
            setattr(self, name, _star(getattr(self, name)))
        if self.source == "sample":
            return ko_collect.load_sample()
        user = self._metadata.searchinfo.username
        g = None if self.refresh else ko_collect.load_cache(user, self.cache_ttl)
        if g is None:
            g = ko_collect.build(self.service)
            ko_collect.save_cache(user, g)
        for w in g.warnings:
            self._warn(w)
        return g

    def _ignored(self):
        raw = (self.ignore_apps or "").strip()
        if raw.lower() == "none":
            return ()
        return tuple(a.strip() for a in raw.split(",") if a.strip())

    def _targets(self, g):
        ids = K.find_matches(g, self.target, self.target_type or None)
        if self.target and not ids:
            raise ValueError("No knowledge object matches target=%r%s" % (
                self.target, " (type %s)" % self.target_type if self.target_type else ""))
        return ids

    # ------------------------------------------------------------------- driver
    def generate(self):
        if self.mode not in MODES:
            raise ValueError("Unknown mode %r. Choose one of: %s" % (self.mode, ", ".join(MODES)))
        g = self._graph()
        for row in getattr(self, "_mode_" + self.mode)(g):
            yield row

    # -------------------------------------------------------------------- modes
    def _mode_summary(self, g):
        ignore = self._ignored()
        by_type = dict((t, 0) for t in K.ALL_TYPES)
        for n in g.nodes.values():
            by_type[n["type"]] += 1
        unused = K.find_unused(g, ignore)
        broken = [b for b in g.broken if g.nodes[b["src"]]["app"] not in ignore]
        yield {
            "objects": len(g.nodes), "apps": len(set(n["app"] for n in g.nodes.values())),
            "dependencies": len(g.edge_map),
            "cross_app_dependencies": sum(1 for e in g.edges() if e["cross_app"]),
            "saved_searches": by_type[K.T_SAVEDSEARCH], "dashboards": by_type[K.T_DASHBOARD],
            "macros": by_type[K.T_MACRO], "lookup_definitions": by_type[K.T_LOOKUP],
            "lookup_files": by_type[K.T_LOOKUP_FILE], "kv_store_collections": by_type[K.T_KVSTORE],
            "event_types": by_type[K.T_EVENTTYPE], "data_models": by_type[K.T_DATAMODEL],
            "unused_candidates": len(unused), "circular_groups": len(K.find_cycles(g)),
            "broken_references": len(broken), "collection_warnings": len(g.warnings),
        }

    def _mode_nodes(self, g):
        cyc = K.cycle_nodes(g)
        for n in sorted(g.nodes.values(), key=lambda x: (x["type"], x["app"], x["name"])):
            if self.app and n["app"] != self.app:
                continue
            yield node_row(g, n, cyc)

    def _mode_edges(self, g):
        for e in g.edges():
            if self.app and g.nodes[e["src"]]["app"] != self.app and g.nodes[e["dst"]]["app"] != self.app:
                continue
            yield edge_row(g, e)

    def _mode_graph(self, g):
        focus = self._targets(g) if self.target else []
        types = [t.strip() for t in self.types.split(",") if t.strip() and t.strip() != "*"]
        for t in types:
            if t not in K.ALL_TYPES:
                raise ValueError("Unknown type %r. Choose from: %s" % (t, ", ".join(K.ALL_TYPES)))
        keep, truncated, total = K.subgraph(
            g, app=self.app or None, types=types, focus_ids=focus,
            depth=self.depth or 2, direction=self.direction or "both",
            limit=self.limit or 400, hide_isolated=self.hide_isolated)
        cyc = K.cycle_nodes(g)
        unused = set(r["node"]["id"] for r in K.find_unused(g))
        yield _row(GRAPH_FIELDS, row_kind="meta", truncated=_b(truncated), total_candidates=total)
        for nid in sorted(keep):
            r = _row(GRAPH_FIELDS, row_kind="node")
            r.update(node_row(g, g.nodes[nid], cyc, unused))
            yield r
        for e in g.edges():
            if e["src"] in keep and e["dst"] in keep:
                r = _row(GRAPH_FIELDS, row_kind="edge")
                r.update(edge_row(g, e))
                yield r

    def _mode_unused(self, g):
        adhoc, audit_on = {}, bool(self.audit_days)
        if audit_on:
            try:
                adhoc = ko_collect.audit_usage(self.service, g, self.audit_days)
            except Exception as exc:
                audit_on = False
                self._warn("Audit lookup failed (%s: %s). Showing static analysis only. "
                           "The user needs read access to index=_audit." % (type(exc).__name__, exc))
        for r in K.find_unused(g, self._ignored(), adhoc):
            n = r["node"]
            if self.app and n["app"] != self.app:
                continue
            if r["status"] == "adhoc_only":
                confidence = ""
            elif audit_on:
                confidence = "high"
            else:
                confidence = "low" if n["type"] == K.T_SAVEDSEARCH else "medium"
            yield {
                "id": n["id"], "type": n["type"], "name": n["name"], "app": n["app"],
                "owner": n["owner"], "sharing": n["sharing"], "disabled": _b(n["disabled"]),
                "status": r["status"], "reason": r["reason"], "referenced_by": r["referenced_by"],
                "adhoc_hits": r["adhoc_hits"], "confidence": confidence,
            }

    def _mode_cycles(self, g):
        for i, c in enumerate(K.find_cycles(g), 1):
            nodes = [g.nodes[m] for m in c["members"]]
            apps = sorted(set(n["app"] for n in nodes))
            types = set(n["type"] for n in nodes)
            if self.app and self.app not in apps:
                continue
            if K.T_MACRO in types:
                effect = "Macro recursion - searches expanding these macros fail"
            elif K.T_SAVEDSEARCH in types:
                effect = "Saved search recursion - these searches fail when run"
            else:
                effect = "Circular reference"
            yield {
                "cycle_id": i, "size": len(nodes),
                "example": " -> ".join(g.nodes[x]["name"] for x in c["example"]),
                "members": "; ".join(c["members"]), "apps": ", ".join(apps),
                "types": ", ".join(sorted(types)), "cross_app": _b(len(apps) > 1), "effect": effect,
            }

    def _mode_broken(self, g):
        ignore = self._ignored()
        for b in g.broken:
            s = g.nodes[b["src"]]
            if s["app"] in ignore or (self.app and s["app"] != self.app):
                continue
            yield {
                "src": s["id"], "src_type": s["type"], "src_name": s["name"], "src_app": s["app"],
                "src_disabled": _b(s["disabled"]), "ref_kind": b["ref_kind"],
                "ref_name": b["ref_name"], "detail": b["detail"], "reason": b["reason"],
                "reason_text": REASON_TEXT.get(b["reason"], b["reason"]),
                "found_in_apps": ", ".join(b["found_in_apps"]),
            }

    def _mode_impact(self, g):
        if not self.target:
            raise ValueError("mode=impact requires target=<object name or id>")
        ids = self._targets(g)
        direction = self.direction if self.direction in ("dependents", "dependencies") else "dependents"
        seen_nodes = set()
        for tid in ids:
            for r in K.impact(g, [tid], direction, self.depth or 10):
                n = r["node"]
                if (tid, n["id"]) in seen_nodes:
                    continue
                seen_nodes.add((tid, n["id"]))
                t = g.nodes[tid]
                yield {
                    "target": t["id"], "target_name": t["name"], "target_type": t["type"],
                    "direction": direction, "depth": r["depth"], "id": n["id"], "type": n["type"],
                    "name": n["name"], "app": n["app"], "sharing": n["sharing"],
                    "user_facing": _b(r["user_facing"]), "root_reason": n["root_reason"],
                    "cross_app": _b(n["app"] != t["app"]),
                    "path": " -> ".join(g.nodes[x]["name"] for x in r["path"]),
                }

    def _mode_top(self, g):
        for r in K.top_blast_radius(g, self.limit or 25, self._ignored()):
            n = r["node"]
            if self.app and n["app"] != self.app:
                continue
            yield {
                "id": n["id"], "type": n["type"], "name": n["name"], "app": n["app"],
                "direct_dependents": r["direct"], "total_dependents": r["transitive"],
                "user_facing_impacted": r["user_facing"], "dependent_apps": ", ".join(r["apps"]),
            }

    def _mode_apps(self, g):
        for r in K.app_rollup(g):
            yield r

    def _mode_app_summary(self, g):
        for r in K.app_summary(g, self._ignored()):
            yield r

    def _mode_app_exports(self, g):
        if not self.app:
            raise ValueError("mode=app_exports requires app=<app name>")
        for r in K.app_exports(g, self.app):
            n = r["node"]
            yield {
                "id": n["id"], "type": n["type"], "name": n["name"], "app": n["app"],
                "sharing": n["sharing"], "direct_external_dependents": r["direct_external"],
                "total_external_dependents": r["external_total"],
                "user_facing_impacted": r["user_facing"],
                "dependent_apps": ", ".join(r["external_apps"]), "risk": r["risk"],
            }

    def _mode_app_imports(self, g):
        if not self.app:
            raise ValueError("mode=app_imports requires app=<app name>")
        for r in K.app_imports(g, self.app):
            s, d = r["src"], r["dst"]
            yield {
                "src": s["id"], "src_type": s["type"], "src_name": s["name"],
                "dst": d["id"], "dst_type": d["type"], "dst_name": d["name"],
                "dst_app": d["app"], "dst_sharing": d["sharing"], "detail": r["detail"],
            }


if __name__ == "__main__":
    dispatch(KoDepsCommand, sys.argv, sys.stdin, sys.stdout, __name__)
