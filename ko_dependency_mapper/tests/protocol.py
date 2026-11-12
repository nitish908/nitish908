"""Drive bin/kodeps.py through Splunk's chunked (v2) search-command protocol."""
import csv
import io
import json
import os
import subprocess
import sys

BIN = os.environ.get("KODEPS_BIN") or os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "bin", "kodeps.py")


def _chunk(meta, body=""):
    m = json.dumps(meta).encode("utf-8")
    b = body.encode("utf-8")
    return b"chunked 1.0,%d,%d\n" % (len(m), len(b)) + m + b


def run_command(*args, **kw):
    bin_path = kw.get("bin") or BIN
    """Run `| kodeps <args>` and return (rows, warnings/errors)."""
    searchinfo = {
        "args": ["kodeps"] + list(args), "raw_args": ["kodeps"] + list(args),
        "dispatch_dir": "/tmp", "sid": "test", "app": "ko_dependency_mapper", "owner": "admin",
        "username": kw.get("username", "admin"), "session_key": "x",
        "splunkd_uri": kw.get("splunkd_uri", "https://127.0.0.1:1"), "search": "| kodeps " + " ".join(args),
        "command": "kodeps", "earliest_time": "0", "latest_time": "0", "splunk_version": "9.2.0",
    }
    payload = _chunk({"action": "getinfo", "preview": False, "searchinfo": searchinfo})
    payload += _chunk({"action": "execute"}, "")
    env = dict(os.environ)
    env.pop("SPLUNK_HOME", None) if not kw.get("splunk_home") else env.update(SPLUNK_HOME=kw["splunk_home"])
    p = subprocess.run([sys.executable, "-I", bin_path], input=payload, stdout=subprocess.PIPE,
                       stderr=subprocess.PIPE, env=env, timeout=60)
    out = p.stdout
    chunks = []
    while out:
        header, _, rest = out.partition(b"\n")
        _, lens = header.split(b" ", 1)
        _, mlen, blen = lens.split(b",")
        mlen, blen = int(mlen), int(blen)
        meta = json.loads(rest[:mlen] or b"{}")
        body = rest[mlen:mlen + blen].decode("utf-8")
        chunks.append((meta, body))
        out = rest[mlen + blen:]
    rows, messages = [], []
    for meta, body in chunks:
        for level, text in (meta.get("inspector", {}) or {}).get("messages", []):
            messages.append((level, text))
        if body.strip():
            rows.extend(csv.DictReader(io.StringIO(body)))
    return rows, messages, p.stderr.decode("utf-8", "replace")
