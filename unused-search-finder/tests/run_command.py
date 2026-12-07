"""Run a search command exactly the way splunkd does: chunked protocol v2 over stdin/stdout."""
import csv, io, json, os, re, subprocess, sys, tempfile
BIN = os.path.join(os.path.dirname(__file__), '..', 'unused_search_finder', 'bin')


def _chunk(meta, body=''):
    m, b = json.dumps(meta).encode(), body.encode()
    return b'chunked 1.0,%d,%d\n' % (len(m), len(b)) + m + b


def _decode_mv(s):
    return [x.replace('$$', '$') for x in re.findall(r'\$((?:\$\$|[^$])*)\$(?:;|$)', s)]


def run(script, args, uri, records=None, env_extra=None, key='testkey'):
    dispatch_dir = tempfile.mkdtemp()
    info = {'args': args, 'raw_args': args, 'dispatch_dir': dispatch_dir, 'sid': 'test', 'app': 'unused_search_finder',
            'owner': 'admin', 'username': 'admin', 'session_key': key, 'splunkd_uri': uri, 'earliest_time': '0',
            'latest_time': '0', 'splunk_version': '9.2.1', 'search': 'search%20%7C%20x', 'command': script, 'maxresultrows': 50000}
    body = ''
    if records is not None:
        cols = sorted({k for r in records for k in r})
        buf = io.StringIO(); w = csv.DictWriter(buf, fieldnames=cols); w.writeheader()
        for r in records: w.writerow(r)
        body = buf.getvalue()
    data = _chunk({'action': 'getinfo', 'preview': False, 'searchinfo': info}) + _chunk({'action': 'execute', 'finished': True}, body)
    env = dict(os.environ, **(env_extra or {}))
    p = subprocess.run([sys.executable, '-I', os.path.join(BIN, script + '.py')], input=data, capture_output=True,
                       env=env, cwd=BIN, timeout=60)
    out, rows, msgs, pos = p.stdout, [], [], 0
    while pos < len(out):
        nl = out.index(b'\n', pos)
        m_len, b_len = map(int, re.match(rb'chunked 1\.0,(\d+),(\d+)', out[pos:nl]).groups())
        start = nl + 1
        meta = json.loads(out[start:start + m_len] or b'{}')
        b = out[start + m_len:start + m_len + b_len].decode()
        pos = start + m_len + b_len
        for lvl, text in (meta.get('inspector') or {}).get('messages', []): msgs.append((lvl, text))
        if b.strip():
            for r in csv.DictReader(io.StringIO(b)):
                for k in [k for k in r if k.startswith('__mv_')]:
                    if r[k]: r[k[5:]] = _decode_mv(r[k])
                    del r[k]
                rows.append(r)
    return rows, msgs, p.returncode, p.stderr.decode()
