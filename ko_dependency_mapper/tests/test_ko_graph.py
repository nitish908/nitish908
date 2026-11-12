"""Unit tests for the analysis library.   Run:  python3 -m unittest discover -s tests -v"""
import json
import os
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(os.path.dirname(HERE), "bin"))

import ko_graph as K  # noqa: E402


def refs(spl):
    return sorted((r.kind, r.name) for r in K.extract_refs(spl))


def entry(name, app="app1", sharing="app", owner="admin", **content):
    return {"name": name, "app": app, "owner": owner, "sharing": sharing, "content": content}


def inventory(**kinds):
    inv = {k: [] for k in ["savedsearches", "macros", "transforms", "lookup_files", "kvstore",
                           "eventtypes", "views", "datamodels", "props_lookups"]}
    inv.update(kinds)
    return inv


class ExtractRefs(unittest.TestCase):
    def test_macros_with_and_without_args(self):
        self.assertEqual(refs("index=x `plain` | `with_args(a, b)` | `one(1)`"),
                         [("macro", "one(1)"), ("macro", "plain"), ("macro", "with_args(2)")])

    def test_macro_arg_count_ignores_nested_commas(self):
        self.assertEqual(refs('`m("a,b", f(1,2), c)`'), [("macro", "m(3)")])

    def test_zero_arg_parens_is_plain_name(self):
        self.assertEqual(refs("`m()`"), [("macro", "m")])

    def test_comments_are_ignored(self):
        self.assertEqual(refs("search x ```a comment with `fake_macro` inside``` | `real`"),
                         [("macro", "real")])

    def test_lookup_family(self):
        spl = ("| lookup local=true users uid OUTPUT dept "
               "| inputlookup append=t extra.csv "
               "| outputlookup out.csv "
               '| lookup "name with spaces" x')
        self.assertEqual(refs(spl), [("lookup", "extra.csv"), ("lookup", "name with spaces"),
                                     ("lookup", "out.csv"), ("lookup", "users")])

    def test_outputlookup_is_optional(self):
        r = [x for x in K.extract_refs("| outputlookup new.csv") if x.name == "new.csv"][0]
        self.assertTrue(r.optional)

    def test_subsearch_without_pipe(self):
        self.assertEqual(refs("index=a [inputlookup bad_hosts | fields host]"), [("lookup", "bad_hosts")])

    def test_savedsearch_datamodel_pivot_eventtype(self):
        spl = ('| savedsearch "My Report" a=1 | datamodel Web Web search | pivot Net All_Traffic count(x) '
               "| search eventtype=failed_login eventtype=\"web errors\" eventtype=web_*")
        self.assertEqual(refs(spl), [
            ("datamodel", "Net"), ("datamodel", "Web"), ("eventtype", "failed_login"),
            ("eventtype", "web errors"), ("eventtype", "web_*"), ("savedsearch", "My Report")])

    def test_tstats_and_from_forms(self):
        spl = ("| tstats count from datamodel=Authentication.Authentication by x "
               '| from datamodel:"Web.Web" | from lookup:geo | from savedsearch:foo')
        self.assertEqual(refs(spl), [("datamodel", "Authentication"), ("datamodel", "Web"),
                                     ("lookup", "geo"), ("savedsearch", "foo")])

    def test_loadjob_savedsearch_keeps_app_hint(self):
        r = K.extract_refs("| loadjob savedsearch=\"admin:search:Nightly\" | head 1")[0]
        self.assertEqual((r.kind, r.name, r.app_hint), ("savedsearch", "Nightly", "search"))

    def test_placeholders_are_skipped(self):
        self.assertEqual(refs("| lookup $name$ x | savedsearch $s$ | search eventtype=$e$"), [])

    def test_words_that_merely_contain_command_names(self):
        self.assertEqual(refs("search myeventtype=foo | eval lookup_x=1 | stats count by inputlookups"), [])

    def test_macro_args_are_scanned(self):
        self.assertIn(("lookup", "geo"), refs('`wrap("| lookup geo ip")`'))

    def test_non_string_and_empty(self):
        self.assertEqual(K.extract_refs(None), [])
        self.assertEqual(K.extract_refs(""), [])


class DashboardRefs(unittest.TestCase):
    def test_simple_xml(self):
        xml = ('<form><fieldset><input><search><query>| inputlookup hosts</query></search></input></fieldset>'
               '<row><panel><table><search><query>`m1` | savedsearch X</query></search></table></panel>'
               '<panel><chart><search ref="Saved One"/></chart></panel></row></form>')
        self.assertEqual(sorted((r.kind, r.name) for r in K.dashboard_refs(xml)),
                         [("lookup", "hosts"), ("macro", "m1"), ("savedsearch", "Saved One"),
                          ("savedsearch", "X")])

    def test_dashboard_studio(self):
        d = json.dumps({"dataSources": {
            "a": {"type": "ds.search", "options": {"query": "`mm` | lookup l f"}},
            "b": {"type": "ds.savedSearch", "options": {"ref": "Report"}}}})
        xml = '<dashboard version="2"><definition><![CDATA[%s]]></definition></dashboard>' % d
        self.assertEqual(sorted((r.kind, r.name) for r in K.dashboard_refs(xml)),
                         [("lookup", "l"), ("macro", "mm"), ("savedsearch", "Report")])

    def test_entities_are_never_parsed_but_still_scanned(self):
        xml = ('<!DOCTYPE d [<!ENTITY a "aaaa"><!ENTITY b "&a;&a;&a;">]><dashboard><row><panel><table>'
               '<search><query>`safe_macro` &amp; x</query></search></table></panel></row></dashboard>')
        self.assertEqual([(r.kind, r.name) for r in K.dashboard_refs(xml)], [("macro", "safe_macro")])

    def test_malformed_xml_falls_back_to_regex(self):
        xml = '<dashboard><row><panel><search><query>`m` | lookup z q</query></search></panel></row>'
        self.assertEqual(sorted((r.kind, r.name) for r in K.dashboard_refs(xml)),
                         [("lookup", "z"), ("macro", "m")])

    def test_garbage(self):
        self.assertEqual(K.dashboard_refs(None), [])
        self.assertEqual(K.dashboard_refs("not xml"), [])


class Resolution(unittest.TestCase):
    def test_same_app_beats_global(self):
        inv = inventory(
            macros=[entry("m", "lib", "global", definition="x"), entry("m", "a", "app", definition="y")],
            savedsearches=[entry("s", "a", search="`m`")])
        g = K.build_graph(inv)
        self.assertEqual(list(g.succ["savedsearch:a:s"]), ["macro:a:m"])

    def test_global_visible_from_other_app(self):
        inv = inventory(macros=[entry("m", "lib", "global", definition="x")],
                        savedsearches=[entry("s", "a", search="`m`")])
        g = K.build_graph(inv)
        self.assertIn("macro:lib:m", g.succ["savedsearch:a:s"])
        self.assertEqual(g.broken, [])

    def test_app_private_in_other_app_is_not_shared(self):
        inv = inventory(macros=[entry("m", "lib", "app", definition="x")],
                        savedsearches=[entry("s", "a", search="`m`")])
        g = K.build_graph(inv)
        self.assertEqual([(b["reason"], b["found_in_apps"]) for b in g.broken], [("not_shared", ["lib"])])

    def test_missing_is_not_found(self):
        g = K.build_graph(inventory(savedsearches=[entry("s", "a", search="`gone` | lookup nope x")]))
        self.assertEqual(sorted((b["ref_name"], b["reason"]) for b in g.broken),
                         [("gone", "not_found"), ("nope", "not_found")])

    def test_private_object_visible_only_to_its_owner(self):
        inv = inventory(
            macros=[entry("m", "a", "user", owner="alice", definition="x")],
            savedsearches=[entry("mine", "a", "user", owner="alice", search="`m`"),
                           entry("theirs", "a", "user", owner="bob", search="`m`")])
        g = K.build_graph(inv)
        self.assertIn("macro:a:m~alice", g.succ["savedsearch:a:mine~alice"])
        self.assertEqual([b["src"] for b in g.broken], ["savedsearch:a:theirs~bob"])

    def test_private_objects_with_same_name_do_not_collide(self):
        inv = inventory(savedsearches=[entry("t", "a", "user", owner="alice", search="x"),
                                       entry("t", "a", "user", owner="bob", search="y")])
        self.assertEqual(len(K.build_graph(inv).nodes), 2)

    def test_lookup_name_resolves_def_then_file(self):
        inv = inventory(transforms=[entry("geo", "a", transforms=1, filename="geo.csv")],
                        lookup_files=[entry("geo.csv", "a"), entry("raw.csv", "a")],
                        savedsearches=[entry("s", "a", search="| lookup geo x | inputlookup raw.csv")])
        g = K.build_graph(inv)
        self.assertEqual(sorted(g.succ["savedsearch:a:s"]), ["lookup_def:a:geo", "lookup_file:a:raw.csv"])
        self.assertEqual(list(g.succ["lookup_def:a:geo"]), ["lookup_file:a:geo.csv"])

    def test_kvstore_backed_lookup(self):
        inv = inventory(transforms=[entry("kv", "a", collection="assets")], kvstore=[entry("assets", "a")])
        g = K.build_graph(inv)
        self.assertEqual(list(g.succ["lookup_def:a:kv"]), ["kvstore:a:assets"])

    def test_eventtype_wildcard(self):
        inv = inventory(eventtypes=[entry("web_a", "a"), entry("web_b", "a"), entry("other", "a")],
                        savedsearches=[entry("s", "a", search="eventtype=web_*"),
                                       entry("none", "a", search="eventtype=zzz_*")])
        g = K.build_graph(inv)
        self.assertEqual(sorted(g.succ["savedsearch:a:s"]), ["eventtype:a:web_a", "eventtype:a:web_b"])
        self.assertEqual(g.broken, [])  # a wildcard that matches nothing is not an error

    def test_disabled_target_is_flagged(self):
        inv = inventory(macros=[entry("m", "a", definition="x", disabled="1")],
                        savedsearches=[entry("s", "a", search="`m`")])
        self.assertEqual([b["reason"] for b in K.build_graph(inv).broken], ["disabled_target"])

    def test_outputlookup_to_new_file_is_not_broken(self):
        g = K.build_graph(inventory(savedsearches=[entry("s", "a", search="| outputlookup brand_new.csv")]))
        self.assertEqual(g.broken, [])

    def test_case_insensitive_fallback(self):
        inv = inventory(macros=[entry("Mixed", "a", definition="x")],
                        savedsearches=[entry("s", "a", search="`mixed`")])
        self.assertEqual(K.build_graph(inv).broken, [])

    def test_datamodel_lookup_and_parent(self):
        model = {"objects": [{"objectName": "o", "parentName": "Other.base",
                              "constraints": [{"search": "`m`"}],
                              "calculations": [{"lookupName": "geo"}]}]}
        inv = inventory(
            datamodels=[entry("Mine", "a", description=json.dumps(model)), entry("Other", "a", description="{}")],
            macros=[entry("m", "a", definition="x")], transforms=[entry("geo", "a", filename="g.csv")],
            lookup_files=[entry("g.csv", "a")])
        g = K.build_graph(inv)
        self.assertEqual(sorted(g.succ["datamodel:a:Mine"]),
                         ["datamodel:a:Other", "lookup_def:a:geo", "macro:a:m"])


class Algorithms(unittest.TestCase):
    def chain(self):
        """dash -> report -> m1 -> m2 -> lookup ;  unused macro 'lonely'"""
        return K.build_graph(inventory(
            views=[entry("dash", "a", **{"eai:data": '<dashboard><row><panel><table><search ref="report"/></table></panel></row></dashboard>'})],
            savedsearches=[entry("report", "a", search="`m1`")],
            macros=[entry("m1", "a", definition="`m2`"), entry("m2", "a", definition="lookup lk x"),
                    entry("lonely", "a", definition="eval a=1")],
            transforms=[entry("lk", "a", filename="lk.csv")], lookup_files=[entry("lk.csv", "a")]))

    def test_impact_depth_path_and_user_facing(self):
        g = self.chain()
        rows = K.impact(g, ["lookup_file:a:lk.csv"])
        got = [(r["node"]["name"], r["depth"]) for r in rows]
        self.assertEqual(got, [("lk", 1), ("m2", 2), ("m1", 3), ("report", 4), ("dash", 5)])
        dash = rows[-1]
        self.assertTrue(dash["user_facing"])
        self.assertEqual([g.nodes[x]["name"] for x in dash["path"]], ["dash", "report", "m1", "m2", "lk", "lk.csv"])

    def test_impact_depth_limit_and_dependencies_direction(self):
        g = self.chain()
        self.assertEqual(len(K.impact(g, ["lookup_file:a:lk.csv"], max_depth=2)), 2)
        deps = K.impact(g, ["savedsearch:a:report"], "dependencies")
        self.assertEqual([r["node"]["name"] for r in deps], ["m1", "m2", "lk", "lk.csv"])

    def test_unused_only_lonely_and_nothing_else(self):
        g = self.chain()
        self.assertEqual([r["node"]["name"] for r in K.find_unused(g)], ["lonely"])

    def test_unused_transitive_and_disabled_roots(self):
        g = K.build_graph(inventory(
            savedsearches=[entry("job", "a", search="`m`", is_scheduled="1", disabled="1")],
            macros=[entry("m", "a", definition="eval x=1")]))
        reasons = {r["node"]["name"]: r["reason"] for r in K.find_unused(g)}
        self.assertTrue(reasons["job"].startswith("Disabled"))
        self.assertEqual(reasons["m"], "Only referenced by unused or disabled objects")

    def test_unused_respects_ignore_apps_and_adhoc(self):
        g = self.chain()
        self.assertEqual(K.find_unused(g, ignore_apps=["a"]), [])
        row = K.find_unused(g, adhoc={"macro:a:lonely": 3})[0]
        self.assertEqual((row["status"], row["adhoc_hits"]), ("adhoc_only", 3))

    def test_roots_scheduled_accelerated_and_auto_lookup(self):
        g = K.build_graph(inventory(
            savedsearches=[entry("sched", "a", search="`a`", is_scheduled="1"),
                           entry("accel", "a", search="`b`", auto_summarize="1")],
            macros=[entry("a", "a", definition="x"), entry("b", "a", definition="x")],
            datamodels=[entry("dm", "a", description=json.dumps({"objects": [{"baseSearch": "`c`"}]}),
                              acceleration=json.dumps({"enabled": True}))],
            transforms=[entry("auto", "a", filename="f.csv")], lookup_files=[entry("f.csv", "a")],
            props_lookups=[entry("src : LOOKUP-x", "a", transform="auto", stanza="src")]))
        # every macro is reachable from a different kind of root, so nothing is unused
        self.assertEqual(K.find_unused(g), [])
        self.assertEqual([b["ref_name"] for b in g.broken], ["c"])  # c is referenced but undefined
        self.assertEqual(g.nodes["datamodel:a:dm"]["root_reason"], "accelerated")
        self.assertEqual(g.nodes["savedsearch:a:accel"]["root_reason"], "report acceleration")
        self.assertTrue(g.nodes["lookup_def:a:auto"]["root"])

    def test_cycles_two_node_self_and_none(self):
        g = K.build_graph(inventory(macros=[
            entry("a", "x", definition="`b`"), entry("b", "x", definition="`a`"),
            entry("self", "x", definition="`self`"), entry("ok1", "x", definition="`ok2`"),
            entry("ok2", "x", definition="eval")]))
        cycles = K.find_cycles(g)
        self.assertEqual(sorted(len(c["members"]) for c in cycles), [1, 2])
        two = [c for c in cycles if len(c["members"]) == 2][0]
        self.assertEqual([g.nodes[x]["name"] for x in two["example"]], ["a", "b", "a"])
        self.assertEqual(K.cycle_nodes(g), {"macro:x:a", "macro:x:b", "macro:x:self"})

    def test_cycle_example_is_a_real_loop_in_a_bigger_scc(self):
        g = K.build_graph(inventory(macros=[
            entry("a", definition="`b` `c`"), entry("b", definition="`c`"), entry("c", definition="`a`")]))
        (c,) = K.find_cycles(g)
        path = c["example"]
        self.assertEqual(path[0], path[-1])
        for s, d in zip(path, path[1:]):
            self.assertIn(d, g.succ[s])

    def test_deep_chain_does_not_hit_recursion_limit(self):
        n = 3000
        macros = [entry("m%d" % i, definition="`m%d`" % (i + 1)) for i in range(n)]
        macros.append(entry("m%d" % n, definition="`m0`"))  # one big loop
        g = K.build_graph(inventory(macros=macros))
        (c,) = K.find_cycles(g)
        self.assertEqual(len(c["members"]), n + 1)

    def test_app_reports(self):
        inv = inventory(
            macros=[entry("shared", "lib", "global", definition="x"), entry("internal", "lib", definition="`shared`")],
            savedsearches=[entry("job", "uses", search="`shared`", is_scheduled="1"),
                           entry("bad", "lib", search="`nope`")])
        g = K.build_graph(inv)
        (exp,) = K.app_exports(g, "lib")
        self.assertEqual((exp["node"]["name"], exp["user_facing"], exp["risk"], exp["external_apps"]),
                         ("shared", 1, "high", ["uses"]))
        (imp,) = K.app_imports(g, "uses")
        self.assertEqual(imp["dst"]["name"], "shared")
        rows = {r["app"]: r for r in K.app_summary(g)}
        self.assertEqual(rows["lib"]["exported_objects"], 1)
        self.assertEqual(rows["lib"]["broken_refs"], 1)
        self.assertEqual(rows["uses"]["imported_objects"], 1)
        self.assertEqual(K.app_rollup(g), [{"src_app": "uses", "dst_app": "lib", "edges": 1, "objects_used": 1}])

    def test_top_blast_radius(self):
        g = self.chain()
        top = K.top_blast_radius(g, limit=3)
        self.assertEqual(top[0]["node"]["name"], "lk.csv")
        self.assertEqual((top[0]["transitive"], top[0]["user_facing"]), (5, 1))

    def test_subgraph_focus_app_types_and_truncation(self):
        g = self.chain()
        keep, trunc, _ = K.subgraph(g, focus_ids=["macro:a:m2"], depth=1, direction="dependents")
        self.assertEqual(sorted(keep), ["macro:a:m1", "macro:a:m2"])
        keep, _, _ = K.subgraph(g, app="a", types=["macro"])
        self.assertEqual(len(keep), 3)
        keep, trunc, total = K.subgraph(g, limit=2)
        self.assertEqual((len(keep), trunc, total), (2, True, len(g.nodes)))
        keep, _, _ = K.subgraph(g, hide_isolated=True)
        self.assertNotIn("macro:a:lonely", keep)

    def test_find_matches(self):
        g = self.chain()
        self.assertEqual(K.find_matches(g, "macro:a:m1"), ["macro:a:m1"])
        self.assertEqual(K.find_matches(g, "M1"), ["macro:a:m1"])
        self.assertEqual(K.find_matches(g, "m1", "savedsearch"), [])
        self.assertEqual(K.find_matches(g, ""), [])

    def test_serialisation_round_trip(self):
        g = self.chain()
        g2 = K.Graph.from_dict(json.loads(json.dumps(g.to_dict())))
        self.assertEqual(g.edges(), g2.edges())
        self.assertEqual(sorted(g.nodes), sorted(g2.nodes))
        self.assertEqual([r["node"]["id"] for r in K.find_unused(g)], [r["node"]["id"] for r in K.find_unused(g2)])


class SampleEstate(unittest.TestCase):
    """The bundled demo estate must keep exhibiting every scenario the app detects."""

    def setUp(self):
        with open(os.path.join(os.path.dirname(HERE), "bin", "sample_inventory.json")) as fh:
            self.g = K.build_graph(json.load(fh))

    def test_broken(self):
        got = sorted((b["ref_name"], b["reason"]) for b in self.g.broken)
        self.assertEqual(got, [("does_not_exist", "not_found"), ("missing_lookup", "not_found"),
                               ("private_helper", "not_shared")])

    def test_cycles(self):
        sizes = sorted(len(c["members"]) for c in K.find_cycles(self.g))
        self.assertEqual(sizes, [1, 2, 3])

    def test_unused_includes_expected(self):
        names = {r["node"]["name"] for r in K.find_unused(self.g)}
        for expected in ("old_vpn", "legacy_geo", "orphan_threats.csv", "Legacy_Web", "Top Talkers",
                         "only_used_by_disabled", "risk_a"):
            self.assertIn(expected, names)
        for live in ("normalize_user", "Authentication", "user_directory", "asset_inventory", "legacy_cleanup"):
            self.assertNotIn(live, names)

    def test_cross_app_impact(self):
        ids = K.find_matches(self.g, "user_directory.csv")
        apps = {r["node"]["app"] for r in K.impact(self.g, ids)}
        self.assertTrue({"secops", "itops", "cim_stub"} <= apps)


if __name__ == "__main__":
    unittest.main()
