import os, sys, json, unittest
sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..', 'unused_search_finder', 'bin'))
import uks_core as K


def ss(name, search, app='search', **c):
    c.update(search=search)
    return {'name': name, 'acl': {'app': app, 'owner': 'admin', 'sharing': 'app'}, 'content': c}


class ExtractRefs(unittest.TestCase):
    def kinds(self, spl):
        return set(K.extract_refs(spl))

    def test_macros_with_arg_counts(self):
        r = self.kinds('index=x `get_idx` | `my_macro(a, "b,c", f(1,2))` | `one(x)`')
        self.assertIn(('macro', 'get_idx', 'uses'), r)
        self.assertIn(('macro', 'my_macro(3)', 'uses'), r)   # top-level commas only
        self.assertIn(('macro', 'one(1)', 'uses'), r)

    def test_comments_ignored(self):
        self.assertEqual(self.kinds('search ```| lookup ghost x``` | stats count'), set())

    def test_lookups(self):
        r = self.kinds('| inputlookup append=t users.csv | lookup local=t asset_lookup ip OUTPUT owner | outputlookup "my out.csv" | inputlookup defs where x=1')
        self.assertIn(('lookup', 'users.csv', 'reads'), r)
        self.assertIn(('lookup', 'asset_lookup', 'reads'), r)
        self.assertIn(('lookup', 'my out.csv', 'writes'), r)
        self.assertIn(('lookup', 'defs', 'reads'), r)

    def test_other_refs(self):
        r = self.kinds('| savedsearch "Weekly Report" | loadjob savedsearch="admin:search:My Alert" | search eventtype=web_err '
                       '| tstats count from datamodel:"Web.Web" | from datamodel=Authentication.Authentication | datamodel Network_Traffic All_Traffic search')
        self.assertIn(('savedsearch', 'Weekly Report', 'uses'), r)
        self.assertIn(('savedsearch', 'My Alert', 'uses'), r)
        self.assertIn(('eventtype', 'web_err', 'uses'), r)
        for dm in ('Web', 'Authentication', 'Network_Traffic'):
            self.assertIn(('datamodel', dm, 'uses'), r)

    def test_macro_hidden_from_command_regexes(self):
        # the macro body text must not be parsed as a lookup command
        self.assertEqual(self.kinds('`lookup_helper(x)`'), {('macro', 'lookup_helper(1)', 'uses')})


class Helpers(unittest.TestCase):
    def test_unquote_and_safe_msg(self):
        self.assertEqual(K.unquote_arg('"Only Via Disabled"'), 'Only Via Disabled')
        self.assertEqual(K.unquote_arg("'a b'"), 'a b')
        self.assertEqual(K.unquote_arg('plain'), 'plain')
        self.assertEqual(K.unquote_arg(''), '')
        self.assertEqual(K.safe_msg('x {"a": 1} y').format(), 'x {"a": 1} y')


class Dashboards(unittest.TestCase):
    def test_simple_xml(self):
        xml = '''<dashboard><row><panel><table>
          <search ref="Weekly Report"/></table></panel>
          <panel><chart><search><query>index=a `m1` | lookup lk x</query></search></chart></panel></row></dashboard>'''
        q, refs = K.dashboard_queries(xml)
        self.assertEqual(refs, ['Weekly Report'])
        self.assertEqual(len(q), 1)

    def test_dashboard_studio(self):
        d = {'dataSources': {'ds1': {'type': 'ds.savedSearch', 'options': {'ref': 'My Report'}},
                             'ds2': {'type': 'ds.search', 'options': {'query': 'index=b | inputlookup users.csv'}}}}
        xml = '<view><definition><![CDATA[%s]]></definition></view>' % json.dumps(d)
        q, refs = K.dashboard_queries(xml)
        self.assertEqual(refs, ['My Report'])
        self.assertEqual(q, ['index=b | inputlookup users.csv'])

    def test_malformed_xml_falls_back(self):
        q, refs = K.dashboard_queries('<dashboard><query>index=a &amp;&amp; x</query><search ref="R1"></dashboard')
        self.assertEqual(q, ['index=a && x'])
        self.assertEqual(refs, ['R1'])


class GraphTests(unittest.TestCase):
    def build(self):
        g = K.Graph()
        return g.load(
            saved_searches=[
                ss('A', '`m_top` | lookup lk_def ip'),
                ss('B', '| savedsearch A'),
                ss('Orphan', 'index=x'),
                ss('Dead', '`missing_macro` | inputlookup nofile.csv'),
                ss('Evt', 'eventtype=web_*'),
            ],
            views=[{'name': 'dash1', 'acl': {'app': 'search', 'owner': 'admin', 'sharing': 'app'},
                    'content': {'eai:data': '<dashboard><row><panel><table><search ref="B"/></table></panel></row></dashboard>'}}],
            macros=[{'name': 'm_top', 'acl': {'app': 'search', 'owner': 'admin', 'sharing': 'global'},
                     'content': {'definition': '`m_inner(1)`'}}],
            transforms=[{'name': 'lk_def', 'acl': {'app': 'search', 'owner': 'admin', 'sharing': 'app'},
                         'content': {'filename': 'real.csv'}}],
            lookup_files=[{'name': 'real.csv', 'acl': {'app': 'search', 'owner': 'admin', 'sharing': 'app'}, 'content': {}}],
            eventtypes=[{'name': 'web_err', 'acl': {'app': 'search', 'owner': 'admin', 'sharing': 'app'}, 'content': {'search': 'status>=500'}},
                        {'name': 'web_ok', 'acl': {'app': 'search', 'owner': 'admin', 'sharing': 'app'}, 'content': {'search': 'status=200'}}])

    def test_edges_and_resolution(self):
        g = self.build()
        by_src = {}
        for e in g.edges:
            by_src.setdefault(e.src[2], []).append((e.dst_type, e.dst_name, e.exists))
        self.assertIn(('macro', 'm_top', 'yes'), by_src['A'])
        self.assertIn(('lookup_def', 'lk_def', 'yes'), by_src['A'])
        self.assertIn(('savedsearch', 'A', 'yes'), by_src['B'])
        self.assertIn(('savedsearch', 'B', 'yes'), by_src['dash1'])
        self.assertIn(('macro', 'missing_macro', 'no'), by_src['Dead'])
        self.assertIn(('lookup_file', 'nofile.csv', 'no'), by_src['Dead'])
        self.assertIn(('lookup_file', 'real.csv', 'yes'), by_src['lk_def'])
        self.assertEqual(sorted(x[1] for x in by_src['Evt']), ['web_err', 'web_ok'])   # wildcard eventtype
        self.assertIn(('macro', 'm_inner(1)', 'no'), by_src['m_top'])

    def test_used_by_counts(self):
        g = self.build()
        key = lambda n: [k for k in g.nodes if k[2] == n][0]
        self.assertEqual(len(g.used_by(key('Orphan'))), 0)
        self.assertEqual(len(g.used_by(key('B'))), 1)       # dashboard
        self.assertEqual(len(g.used_by(key('A'))), 1)       # B

    def test_impact_transitive(self):
        g = self.build()
        a = [k for k in g.nodes if k[2] == 'A']
        out = g.impact(a, 'usedby', 3)
        names = {(d, k[2]) for d, k, _ in out}
        self.assertEqual(names, {(1, 'B'), (2, 'dash1')})   # disabling A breaks B, which breaks dash1
        down = g.impact(a, 'uses', 3)
        self.assertEqual({k[2] for _, k, _ in down}, {'m_top', 'lk_def', 'real.csv'})

    def test_same_app_preferred_over_global(self):
        g = K.Graph().load(
            saved_searches=[ss('S', '`m`', app='appB')],
            macros=[{'name': 'm', 'acl': {'app': 'appA', 'owner': 'x', 'sharing': 'global'}, 'content': {'definition': 'a'}},
                    {'name': 'm', 'acl': {'app': 'appB', 'owner': 'x', 'sharing': 'app'}, 'content': {'definition': 'b'}}])
        e = [e for e in g.edges if e.src[2] == 'S'][0]
        self.assertEqual(e.dst[1], 'appB')


if __name__ == '__main__':
    unittest.main(verbosity=2)
