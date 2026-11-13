"""End-to-end tests of `| kodeps` via Splunk's chunked protocol (real SDK, real HTTP client).

Run:  python3 -m unittest discover -s tests -v
"""
import json
import os
import stat
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(os.path.dirname(HERE), "bin"))

from fake_splunkd import FakeSplunkd  # noqa: E402
from protocol import run_command  # noqa: E402


def sample(*args):
    rows, messages, err = run_command(*(list(args) + ["source=sample"]))
    return rows, messages


def clean(rows):
    return [dict((k, v) for k, v in r.items() if not k.startswith("__mv_")) for r in rows]


class Modes(unittest.TestCase):
    def test_summary(self):
        rows, msgs = sample("mode=summary")
        (r,) = clean(rows)
        self.assertEqual(msgs, [])
        self.assertEqual((r["objects"], r["apps"], r["circular_groups"], r["broken_references"]),
                         ("39", "4", "3", "3"))
        self.assertEqual(int(r["saved_searches"]) + int(r["dashboards"]) + int(r["macros"]) +
                         int(r["lookup_definitions"]) + int(r["lookup_files"]) +
                         int(r["kv_store_collections"]) + int(r["event_types"]) + int(r["data_models"]), 39)

    def test_default_mode_is_summary(self):
        rows, _ = sample()
        self.assertIn("objects", clean(rows)[0])

    def test_impact_reports_user_facing_and_path(self):
        rows, msgs = sample("mode=impact", "target=user_directory.csv")
        rows = clean(rows)
        self.assertEqual(msgs, [])
        deepest = max(rows, key=lambda r: int(r["depth"]))
        self.assertTrue(deepest["path"].endswith("user_directory.csv"))
        self.assertTrue(any(r["user_facing"] == "1" and r["type"] == "dashboard" for r in rows))
        self.assertTrue(all(r["direction"] == "dependents" for r in rows))

    def test_impact_dependencies_direction_and_depth(self):
        rows, _ = sample("mode=impact", "target=Brute Force Detected", "direction=dependencies", "depth=1")
        rows = clean(rows)
        self.assertEqual({r["depth"] for r in rows}, {"1"})
        self.assertIn("Authentication", {r["name"] for r in rows})

    def test_impact_target_by_id_and_type(self):
        rows, _ = sample("mode=impact", "target=macro:shared_lib:normalize_user")
        self.assertTrue(clean(rows))
        rows, msgs = sample("mode=impact", "target=normalize_user", "target_type=savedsearch")
        self.assertTrue(any("No knowledge object matches" in t for _, t in msgs))

    def test_unused_columns_and_confidence(self):
        rows, _ = sample("mode=unused")
        by = {r["name"]: r for r in clean(rows)}
        self.assertEqual(by["old_vpn"]["status"], "unused")
        self.assertEqual(by["old_vpn"]["confidence"], "medium")
        self.assertEqual(by["Top Talkers"]["confidence"], "low")      # unscheduled report
        self.assertEqual(by["Old Scheduled Job"]["disabled"], "1")

    def test_unused_app_filter(self):
        rows, _ = sample("mode=unused", "app=secops")
        self.assertTrue(rows and {r["app"] for r in clean(rows)} == {"secops"})

    def test_ignore_apps(self):
        rows, _ = sample("mode=unused", "ignore_apps=secops,itops")
        self.assertNotIn("secops", {r["app"] for r in clean(rows)})
        rows, _ = sample("mode=broken", "ignore_apps=itops")
        self.assertEqual(rows, [])
        rows, _ = sample("mode=broken", "ignore_apps=none")
        self.assertEqual(len(rows), 3)

    def test_cycles(self):
        rows, _ = sample("mode=cycles")
        rows = clean(rows)
        self.assertEqual(sorted(r["size"] for r in rows), ["1", "2", "3"])
        macro = [r for r in rows if r["size"] == "3"][0]
        self.assertEqual(macro["example"], "risk_a -> risk_b -> risk_c -> risk_a")
        self.assertIn("Macro recursion", macro["effect"])
        rows, _ = sample("mode=cycles", "app=itops")
        self.assertEqual(rows, [])

    def test_broken(self):
        rows, _ = sample("mode=broken")
        got = {(r["ref_name"], r["reason"]): r for r in clean(rows)}
        self.assertEqual(got[("private_helper", "not_shared")]["found_in_apps"], "secops")
        self.assertIn("not shared", got[("private_helper", "not_shared")]["reason_text"])

    def test_top(self):
        rows, _ = sample("mode=top", "limit=3")
        rows = clean(rows)
        self.assertEqual(len(rows), 3)
        self.assertEqual(rows[0]["user_facing_impacted"],
                         str(max(int(r["user_facing_impacted"]) for r in rows)))

    def test_apps_rollup_and_summary(self):
        rows, _ = sample("mode=apps")
        self.assertTrue(any(r["src_app"] == "itops" and r["dst_app"] == "shared_lib" for r in clean(rows)))
        rows, _ = sample("mode=app_summary")
        rows = clean(rows)
        self.assertEqual([r["risk_score"] for r in rows], sorted((r["risk_score"] for r in rows), key=int, reverse=True))
        self.assertNotIn("system", {r["app"] for r in rows})

    def test_app_exports_and_imports(self):
        rows, _ = sample("mode=app_exports", "app=shared_lib")
        rows = clean(rows)
        self.assertTrue(rows)
        self.assertEqual(rows[0]["risk"], "high")
        rows, _ = sample("mode=app_imports", "app=itops")
        self.assertIn("enrich_assets", {r["dst_name"] for r in clean(rows)})
        _, msgs = sample("mode=app_exports")
        self.assertTrue(any("requires app" in t for _, t in msgs))

    def test_nodes_and_edges(self):
        rows, _ = sample("mode=nodes", "app=secops")
        self.assertTrue(rows and {r["app"] for r in clean(rows)} == {"secops"})
        rows, _ = sample("mode=edges")
        self.assertEqual(len(rows), 39)
        self.assertTrue(any(r["cross_app"] == "1" for r in clean(rows)))


class GraphMode(unittest.TestCase):
    def split(self, rows):
        rows = clean(rows)
        return ([r for r in rows if r["row_kind"] == "meta"], [r for r in rows if r["row_kind"] == "node"],
                [r for r in rows if r["row_kind"] == "edge"])

    def test_full_graph_flags(self):
        rows, msgs = sample("mode=graph", "app=*", "types=*", "target=*", "direction=*")
        meta, nodes, edges = self.split(rows)
        self.assertEqual((len(meta), len(nodes), len(edges)), (1, 39, 39))
        self.assertEqual(meta[0]["truncated"], "0")
        self.assertEqual(sum(n["in_cycle"] == "1" for n in nodes), 6)
        self.assertEqual(sum(n["unused"] == "1" for n in nodes), 16)
        self.assertTrue(all(e["src"] and e["dst"] for e in edges))

    def test_edges_only_between_returned_nodes(self):
        rows, _ = sample("mode=graph", "app=secops")
        _, nodes, edges = self.split(rows)
        ids = {n["id"] for n in nodes}
        self.assertTrue(edges and all(e["src"] in ids and e["dst"] in ids for e in edges))

    def test_focus_depth_direction(self):
        rows, _ = sample("mode=graph", "target=normalize_user", "depth=1", "direction=dependents")
        _, nodes, _ = self.split(rows)
        self.assertEqual({n["name"] for n in nodes},
                         {"normalize_user", "soc_overview", "enrich_assets", "Failed Logins by Host"})

    def test_types_filter_and_validation(self):
        rows, _ = sample("mode=graph", "types=macro,eventtype")
        _, nodes, _ = self.split(rows)
        self.assertEqual({n["type"] for n in nodes}, {"macro", "eventtype"})
        _, msgs = sample("mode=graph", "types=macro,bogus")
        self.assertTrue(any("Unknown type" in t for _, t in msgs))

    def test_star_inside_types_list_means_no_filter(self):
        # the dashboard multiselect can send "*,macro" while "All types" is still ticked
        rows, msgs = sample("mode=graph", "types=*,macro")
        _, nodes, _ = self.split(rows)
        self.assertEqual((msgs, {n["type"] for n in nodes}), ([], {"macro"}))
        rows, msgs = sample("mode=graph", "types=*,*")
        self.assertEqual(len(self.split(rows)[1]), 39)

    def test_limit_truncates_best_connected(self):
        rows, _ = sample("mode=graph", "limit=5")
        meta, nodes, _ = self.split(rows)
        self.assertEqual((len(nodes), meta[0]["truncated"], meta[0]["total_candidates"]), (5, "1", "39"))

    def test_hide_isolated(self):
        rows, _ = sample("mode=graph", "hide_isolated=true")
        _, nodes, _ = self.split(rows)
        self.assertTrue(all(int(n["in_degree"]) + int(n["out_degree"]) > 0 for n in nodes))


class Errors(unittest.TestCase):
    def test_unknown_mode(self):
        _, msgs = sample("mode=nonsense")
        self.assertTrue(any("Unknown mode" in t for _, t in msgs))

    def test_impact_needs_target(self):
        _, msgs = sample("mode=impact")
        self.assertTrue(any("requires target" in t for _, t in msgs))

    def test_bad_option_values(self):
        for bad in ("depth=0", "depth=abc", "direction=sideways", "source=elsewhere", "limit=999999",
                    "audit_days=-1"):
            rows, msgs = sample("mode=graph", bad)
            self.assertEqual(rows, [], bad)
            self.assertTrue(msgs, bad)


class LivePath(unittest.TestCase):
    """Runs the real collector (SDK HTTP client) against the fake splunkd."""

    def run_live(self, srv, *args, **kw):
        home = kw.pop("home", None)
        return run_command(*args, splunkd_uri=srv.url, splunk_home=home, **kw)

    def test_live_matches_sample_and_sends_session_token(self):
        with FakeSplunkd() as srv:
            rows, msgs, _ = self.run_live(srv, "mode=summary")
            (r,) = clean(rows)
            self.assertEqual((r["objects"], r["circular_groups"], r["broken_references"]), ("39", "3", "3"))
            self.assertEqual(msgs, [])
            self.assertEqual(srv.count("saved/searches"), 1)
            self.assertTrue(all(a == "Splunk x" for *_, a in srv.requests))
            q = [q for m, p, q, a in srv.requests if p.endswith("saved/searches")][0]
            self.assertEqual(q["count"], ["0"])
            self.assertIn("search", q["f"])

    def test_endpoint_failure_is_a_warning_not_an_error(self):
        with FakeSplunkd(fail={"data/props/lookups": 403, "datamodel/model": 404}) as srv:
            rows, msgs, _ = self.run_live(srv, "mode=summary")
            (r,) = clean(rows)
            self.assertEqual(r["collection_warnings"], "2")
            self.assertEqual(r["data_models"], "0")
            warn = [t for lvl, t in msgs if lvl == "WARN"]
            self.assertEqual(len(warn), 2)
            self.assertTrue(any("data/props/lookups" in t for t in warn))
            self.assertEqual(r["objects"], str(39 - 3))

    def test_cache_is_used_private_and_refreshable(self):
        with tempfile.TemporaryDirectory() as home, FakeSplunkd() as srv:
            self.run_live(srv, "mode=summary", home=home)
            self.run_live(srv, "mode=cycles", home=home)
            self.assertEqual(srv.count("saved/searches"), 1)               # second run came from cache
            self.run_live(srv, "mode=summary", "refresh=true", home=home)
            self.assertEqual(srv.count("saved/searches"), 2)
            self.run_live(srv, "mode=summary", "cache_ttl=0", home=home)
            self.assertEqual(srv.count("saved/searches"), 3)
            self.run_live(srv, "mode=summary", home=home, username="someone_else")
            self.assertEqual(srv.count("saved/searches"), 4)               # caches are per user
            d = os.path.join(home, "var", "run", "splunk", "ko_dependency_mapper")
            files = os.listdir(d)
            self.assertEqual(len(files), 2)
            for f in files:
                self.assertEqual(stat.S_IMODE(os.stat(os.path.join(d, f)).st_mode), 0o600)
            self.assertEqual(stat.S_IMODE(os.stat(d).st_mode), 0o700)

    def test_corrupt_cache_is_ignored(self):
        with tempfile.TemporaryDirectory() as home, FakeSplunkd() as srv:
            self.run_live(srv, "mode=summary", home=home)
            d = os.path.join(home, "var", "run", "splunk", "ko_dependency_mapper")
            for f in os.listdir(d):
                with open(os.path.join(d, f), "w") as fh:
                    fh.write("{not json")
            rows, msgs, _ = self.run_live(srv, "mode=summary", home=home)
            self.assertEqual(clean(rows)[0]["objects"], "39")
            self.assertEqual(srv.count("saved/searches"), 2)

    def test_no_splunk_home_means_no_cache_and_no_crash(self):
        with FakeSplunkd() as srv:
            self.run_live(srv, "mode=summary")
            self.run_live(srv, "mode=summary")
            self.assertEqual(srv.count("saved/searches"), 2)

    def test_audit_lookup_marks_adhoc_use(self):
        audit = [
            {"search": "search | inputlookup legacy_geo | head 5", "savedsearch_name": "", "count": "7"},
            {"search": "search `legacy_cleanup` index=x", "savedsearch_name": "", "count": "2"},
            {"search": "search index=_internal", "savedsearch_name": "Top Talkers", "count": "4"},
            {"search": "search eventtype=old_vpn", "savedsearch_name": "", "count": "1"},
        ]
        with FakeSplunkd(audit_rows=audit) as srv:
            rows, msgs, _ = self.run_live(srv, "mode=unused", "audit_days=30")
            by = {r["name"]: r for r in clean(rows)}
            self.assertEqual(msgs, [])
            self.assertEqual((by["legacy_geo"]["status"], by["legacy_geo"]["adhoc_hits"]), ("adhoc_only", "7"))
            self.assertEqual((by["Top Talkers"]["status"], by["Top Talkers"]["adhoc_hits"]), ("adhoc_only", "4"))
            self.assertEqual(by["old_vpn"]["status"], "adhoc_only")
            self.assertEqual(by["orphan_threats.csv"]["status"], "unused")
            self.assertEqual(by["orphan_threats.csv"]["confidence"], "high")   # audit checked, no hits
            post = [b for m, p, b, a in srv.requests if m == "POST"][0]
            self.assertIn("earliest=-30d", post["search"][0])
            self.assertIn("index=_audit", post["search"][0])

    def test_audit_failure_degrades_to_static_with_warning(self):
        with FakeSplunkd(fail={"search/jobs": 403}) as srv:
            rows, msgs, _ = self.run_live(srv, "mode=unused", "audit_days=30")
            self.assertTrue(rows)
            self.assertTrue(any(lvl == "WARN" and "Audit lookup failed" in t for lvl, t in msgs))
            by = {r["name"]: r for r in clean(rows)}
            self.assertEqual(by["old_vpn"]["confidence"], "medium")           # not claimed as high


if __name__ == "__main__":
    unittest.main()
