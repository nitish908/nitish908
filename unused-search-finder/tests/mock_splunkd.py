"""Tiny fake splunkd: just enough REST for komap/kodisable. Not a Splunk emulator."""
import json, re, threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from urllib.parse import unquote, urlsplit

KEY = 'testkey'


def acl(app='search', owner='admin', sharing='app'):
    return {'app': app, 'owner': owner, 'sharing': sharing}


def search(name, spl='index=main | stats count', app='search', **c):
    base = {'search': spl, 'is_scheduled': '1', 'disabled': '0', 'cron_schedule': '*/5 * * * *', 'actions': '',
            'alert_type': 'always', 'action.summary_index': '0', 'auto_summarize': '0'}
    base.update(c)
    return {'name': name, 'acl': acl(app), 'content': base}


def fixtures():
    searches = [
        search('Unused Heavy'),
        search('Alert With Email', actions='email', alert_type='number of events'),
        search('Referenced By Dash'),
        search('Summary Builder', **{'action.summary_index': '1'}),
        search('Already Disabled', disabled='1'),
        search('Weird/Name & Spaces%'),
        search('Excluded App Search', app='splunk_monitoring_console'),
        search('Caller', '| savedsearch "Only Via Disabled"', disabled='1'),
        search('Only Via Disabled'),
        search('Uses Macro', '`my_macro(1)` | lookup my_lookup ip'),
    ]
    views = [{'name': 'dash1', 'acl': acl(), 'content': {'eai:data':
              '<dashboard><row><panel><table><search ref="Referenced By Dash"/></table></panel></row></dashboard>'}}]
    macros = [{'name': 'my_macro(1)', 'acl': acl(sharing='global'), 'content': {'definition': 'index=$a$'}},
              {'name': 'unused_macro', 'acl': acl(), 'content': {'definition': 'index=zzz'}}]
    transforms = [{'name': 'my_lookup', 'acl': acl(), 'content': {'filename': 'my_lookup.csv'}}]
    files = [{'name': 'my_lookup.csv', 'acl': acl(), 'content': {}}, {'name': 'lonely.csv', 'acl': acl(), 'content': {}}]
    return {'saved/searches': searches, 'data/ui/views': views, 'admin/macros': macros,
            'data/transforms/lookups': transforms, 'data/lookup-table-files': files,
            'saved/eventtypes': [], 'datamodel/model': []}


class Mock(object):
    def __init__(self, caps=('disable_unused_searches',), missing=()):
        self.data = fixtures()
        self.caps = list(caps)
        self.missing = set(missing)      # endpoints to answer 403 for (tests graceful degradation)
        self.posts = []                  # (path) log of mutating calls
        self.httpd = None

    def find(self, owner, app, name):
        for e in self.data['saved/searches']:
            if e['name'] == name and e['acl']['app'] == app and e['acl']['owner'] == owner:
                return e

    def start(self):
        mock = self

        class H(BaseHTTPRequestHandler):
            def log_message(self, *a): pass

            def _send(self, code, obj):
                b = json.dumps(obj).encode()
                self.send_response(code); self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(b))); self.end_headers(); self.wfile.write(b)

            def _auth(self):
                if self.headers.get('Authorization') != 'Splunk ' + KEY:
                    self._send(401, {'messages': [{'type': 'WARN', 'text': 'bad session'}]}); return False
                return True

            def do_GET(self):
                if not self._auth(): return
                path = unquote(urlsplit(self.path).path)
                if path.endswith('/authentication/current-context'):
                    return self._send(200, {'entry': [{'content': {'capabilities': mock.caps}}]})
                m = re.match(r'^/servicesNS/([^/]+)/([^/]+)/(.+)$', path)
                if not m: return self._send(404, {})
                owner, app, rest = m.groups()
                if rest in mock.missing: return self._send(403, {'messages': [{'text': 'no access'}]})
                if rest in mock.data and owner == '-':
                    return self._send(200, {'entry': mock.data[rest]})
                sm = re.match(r'^saved/searches/(.+)$', rest)
                if sm:
                    e = mock.find(owner, app, sm.group(1))
                    return self._send(200, {'entry': [e]}) if e else self._send(404, {})
                self._send(404, {})

            def do_POST(self):
                if not self._auth(): return
                n = int(self.headers.get('Content-Length') or 0); self.rfile.read(n)
                path = unquote(urlsplit(self.path).path)
                m = re.match(r'^/servicesNS/([^/]+)/([^/]+)/saved/searches/(.+)/(disable|enable)$', path)
                if not m: return self._send(404, {})
                owner, app, name, verb = m.groups()
                e = mock.find(owner, app, name)
                if not e: return self._send(404, {})
                e['content']['disabled'] = '1' if verb == 'disable' else '0'
                mock.posts.append((verb, owner, app, name))
                self._send(200, {'entry': [e]})

        self.httpd = HTTPServer(('127.0.0.1', 0), H)
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()
        return 'http://127.0.0.1:%d' % self.httpd.server_address[1]

    def stop(self):
        self.httpd.shutdown(); self.httpd.server_close()
