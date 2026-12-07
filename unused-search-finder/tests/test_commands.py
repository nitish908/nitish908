import os, sys, json, tempfile, unittest
sys.path.insert(0, os.path.dirname(__file__))
from mock_splunkd import Mock
from run_command import run


class Base(unittest.TestCase):
    def setUp(self):
        self.mock = Mock(); self.uri = self.mock.start()
        self.log = tempfile.mktemp(suffix='.log'); self.env = {'UKS_LOG_FILE': self.log}

    def tearDown(self):
        self.mock.stop()

    def cmd(self, script, args, records=None):
        rows, msgs, rc, err = run(script, args, self.uri, records, self.env)
        errs = [m for m in msgs if m[0] in ('ERROR', 'FATAL')]
        self.assertEqual(rc, 0, err + str(msgs)); self.assertEqual(errs, [], errs)
        return rows, msgs


class KoMap(Base):
    def test_searches_view(self):
        rows, _ = self.cmd('komap', ['view=searches'])
        by = {r['name']: r for r in rows}
        self.assertEqual(len(rows), 10)
        self.assertEqual(by['Referenced By Dash']['ref_count'], '1')
        self.assertEqual(by['Referenced By Dash']['ref_by'], 'dashboard:dash1')   # single value => plain field
        self.assertEqual(by['Unused Heavy']['ref_count'], '0')
        self.assertEqual(by['Only Via Disabled']['ref_count'], '0')     # only referenced by a DISABLED search
        self.assertEqual(by['Summary Builder']['summary_index'], '1')
        self.assertEqual(by['Alert With Email']['actions'], 'email')
        self.assertEqual(by['Already Disabled']['disabled'], '1')

    def test_edges_and_broken_and_orphans(self):
        rows, _ = self.cmd('komap', ['view=edges'])
        got = {(r['src_name'], r['dst_type'], r['dst_name'], r['dst_exists']) for r in rows}
        self.assertIn(('Uses Macro', 'macro', 'my_macro(1)', 'yes'), got)
        self.assertIn(('Uses Macro', 'lookup_def', 'my_lookup', 'yes'), got)
        self.assertIn(('my_lookup', 'lookup_file', 'my_lookup.csv', 'yes'), got)
        self.assertIn(('dash1', 'savedsearch', 'Referenced By Dash', 'yes'), got)
        orph, _ = self.cmd('komap', ['view=orphans'])
        names = {r['name'] for r in orph}
        self.assertTrue({'unused_macro', 'lonely.csv'} <= names)
        self.assertNotIn('my_macro(1)', names)

    def test_impact(self):
        rows, _ = self.cmd('komap', ['view=impact', 'obj="Only Via Disabled"', 'direction=usedby'])
        self.assertEqual([(r['name'], r['distance']) for r in rows], [('Caller', '1')])
        rows, _ = self.cmd('komap', ['view=impact', 'obj=my_macro*', 'types=macro', 'direction=usedby'])
        self.assertEqual([r['name'] for r in rows], ['Uses Macro'])

    def test_degrades_when_endpoint_forbidden(self):
        self.mock.missing.add('admin/macros')
        rows, msgs = self.cmd('komap', ['view=nodes', 'types=savedsearch'])
        self.assertEqual(len(rows), 10)
        self.assertTrue(any('admin/macros' in t for _, t in msgs), msgs)

    def test_bad_type_reports_error(self):
        rows, msgs, rc, _ = run('komap', ['view=nodes', 'types=bogus'], self.uri, None, self.env)
        self.assertNotEqual(rc, 0)


class KoDisable(Base):
    def rows(self, *names, app='search'):
        return [{'app': app, 'owner': 'admin', 'name': n} for n in names]

    def state(self, name):
        return self.mock.find('admin', 'search', name)['content']['disabled']

    def test_dry_run_changes_nothing(self):
        out, _ = self.cmd('kodisable', [], self.rows('Unused Heavy'))
        self.assertEqual(out[0]['ko_result'], 'dry-run: would disable')
        self.assertEqual(self.mock.posts, []); self.assertEqual(self.state('Unused Heavy'), '0')
        self.assertFalse(os.path.exists(self.log))

    def test_confirm_disables_and_logs(self):
        out, _ = self.cmd('kodisable', ['confirm=true'], self.rows('Unused Heavy', 'Weird/Name & Spaces%'))
        self.assertEqual([r['ko_result'] for r in out], ['disabled', 'disabled'])
        self.assertEqual(self.state('Unused Heavy'), '1'); self.assertEqual(self.state('Weird/Name & Spaces%'), '1')
        entries = [json.loads(l) for l in open(self.log)]
        self.assertEqual({e['name'] for e in entries}, {'Unused Heavy', 'Weird/Name & Spaces%'})
        self.assertTrue(all(e['action'] == 'disable' and e['user'] == 'admin' for e in entries))

    def test_guards(self):
        out, _ = self.cmd('kodisable', ['confirm=true'], self.rows('Alert With Email', 'Summary Builder', 'Already Disabled', 'Nope'))
        r = [x['ko_result'] for x in out]
        self.assertTrue(r[0].startswith('skipped: has alert actions')); self.assertTrue(r[1].startswith('skipped: has alert'))
        self.assertEqual(r[2], 'skipped: already disabled'); self.assertTrue(r[3].startswith('error: saved search not found'))
        self.assertEqual(self.mock.posts, [])
        out, _ = self.cmd('kodisable', ['confirm=true', 'force=true'], self.rows('Alert With Email'))
        self.assertEqual(out[0]['ko_result'], 'disabled')

    def test_excluded_app_and_limit_and_bad_rows(self):
        out, _ = self.cmd('kodisable', ['confirm=true'], self.rows('Excluded App Search', app='splunk_monitoring_console'))
        self.assertTrue(out[0]['ko_result'].startswith('skipped: app splunk_monitoring_console is excluded'))
        out, _ = self.cmd('kodisable', ['confirm=true', 'limit=1'], self.rows('Unused Heavy', 'Uses Macro'))
        self.assertEqual([r['ko_result'] for r in out], ['disabled', 'skipped: limit=1 reached'])
        out, _ = self.cmd('kodisable', ['confirm=true'], [{'name': 'x'}])
        self.assertTrue(out[0]['ko_result'].startswith('skipped: row needs'))

    def test_permission_denied(self):
        self.mock.caps = ['search']
        out, _ = self.cmd('kodisable', ['confirm=true'], self.rows('Unused Heavy'))
        self.assertTrue(out[0]['ko_result'].startswith('denied'))
        self.assertEqual(self.mock.posts, [])
        self.mock.caps = ['admin_all_objects']      # full admins are allowed too
        out, _ = self.cmd('kodisable', ['confirm=true'], self.rows('Unused Heavy'))
        self.assertEqual(out[0]['ko_result'], 'disabled')

    def test_enable_roundtrip(self):
        self.cmd('kodisable', ['confirm=true'], self.rows('Unused Heavy'))
        out, _ = self.cmd('kodisable', ['action=enable'], self.rows('Unused Heavy'))
        self.assertEqual(out[0]['ko_result'], 'dry-run: would enable')
        out, _ = self.cmd('kodisable', ['action=enable', 'confirm=true'], self.rows('Unused Heavy'))
        self.assertEqual(out[0]['ko_result'], 'enabled'); self.assertEqual(self.state('Unused Heavy'), '0')


if __name__ == '__main__':
    unittest.main(verbosity=2)
