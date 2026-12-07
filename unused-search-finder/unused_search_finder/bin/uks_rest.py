# -*- coding: utf-8 -*-
"""REST helpers shared by the commands (talks to splunkd through the SDK Service the command already has)."""
import json
import os
import tempfile
import time
from urllib.parse import quote

from splunklib.binding import UrlEncoded

import uks_core as K

ENDPOINTS = (
    ('saved_searches', 'saved/searches'),
    ('views', 'data/ui/views'),
    ('macros', 'admin/macros'),
    ('transforms', 'data/transforms/lookups'),
    ('lookup_files', 'data/lookup-table-files'),
    ('eventtypes', 'saved/eventtypes'),
    ('datamodels', 'datamodel/model'),
)

CAPABILITY = 'disable_unused_searches'


def _json(resp):
    return json.loads(resp.body.read().decode('utf-8'))


def fetch_entries(service, path):
    resp = service.get(path, owner='-', app='-', count=0, output_mode='json')
    return _json(resp).get('entry', [])


def load_graph(service):
    """Fetch every knowledge-object type we map. Returns (Graph, [warnings])."""
    data, warnings = {}, []
    for key, path in ENDPOINTS:
        try:
            data[key] = fetch_entries(service, path)
        except Exception as e:  # missing capability / endpoint on this version: keep going
            data[key] = []
            warnings.append('could not read %s: %s' % (path, e))
    return K.Graph().load(**data), warnings


def search_url(owner, app, name, suffix=''):
    return UrlEncoded('/servicesNS/%s/%s/saved/searches/%s%s' % (
        quote(owner, safe=''), quote(app, safe=''), quote(name, safe=''), suffix), skip_encode=True)


def get_search(service, owner, app, name):
    resp = service.get(search_url(owner, app, name), output_mode='json')
    entries = _json(resp).get('entry', [])
    return entries[0] if entries else None


def set_disabled(service, owner, app, name, disabled):
    service.post(search_url(owner, app, name, '/disable' if disabled else '/enable'))


def user_may_disable(service):
    """True if the current user holds our capability or is a full admin."""
    resp = service.get('/services/authentication/current-context', output_mode='json')
    entries = _json(resp).get('entry', [])
    caps = set((entries[0].get('content') or {}).get('capabilities', [])) if entries else set()
    return CAPABILITY in caps or 'admin_all_objects' in caps


def log_path():
    if os.environ.get('UKS_LOG_FILE'):
        return os.environ['UKS_LOG_FILE']
    home = os.environ.get('SPLUNK_HOME')
    base = os.path.join(home, 'var', 'log', 'splunk') if home else tempfile.gettempdir()
    return os.path.join(base, 'unused_search_finder.log')


def audit(**fields):
    """One JSON line per change. Splunk indexes var/log/splunk/*.log into _internal, so this is searchable
    (index=_internal source=*unused_search_finder.log) and is what the "Restore" flow reads."""
    fields['ts'] = time.strftime('%Y-%m-%dT%H:%M:%S%z')
    with open(log_path(), 'a') as fh:
        fh.write(json.dumps(fields, sort_keys=True) + '\n')
