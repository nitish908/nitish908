"""Run `| kodeps mode=graph` over the sample estate and dump it in Splunk's json_rows shape."""
import json
import sys
import os

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from protocol import run_command

out = sys.argv[1]
args = ["mode=graph", "source=sample"] + sys.argv[2:]
rows, messages, err = run_command(*args)
assert not messages, messages
fields = [k for k in rows[0].keys() if not k.startswith("__mv_")]
payload = {"fields": fields, "rows": [[r[f] for f in fields] for r in rows]}
if out == "-":  # JSON on stdout, diagnostics on stderr
    json.dump(payload, sys.stdout)
    sys.stderr.write("rows: %d\n" % len(rows))
else:
    with open(out, "w") as fh:
        json.dump(payload, fh)
    print("rows:", len(rows))
