"""A tiny fake splunkd REST server for end-to-end tests of the live code path.

It serves the sample estate in the real REST response shape (entry[].name / acl / content)
and a oneshot search endpoint for the audit-log lookup.
"""
import json
import os
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from urllib.parse import parse_qs, urlparse

HERE = os.path.dirname(os.path.abspath(__file__))
PATHS = {
    "saved/searches": "savedsearches", "admin/macros": "macros",
    "data/transforms/lookups": "transforms", "data/lookup-table-files": "lookup_files",
    "storage/collections/config": "kvstore", "saved/eventtypes": "eventtypes",
    "data/ui/views": "views", "datamodel/model": "datamodels", "data/props/lookups": "props_lookups",
}


class FakeSplunkd(object):
    def __init__(self, fail=None, audit_rows=None, inventory=None):
        with open(os.path.join(os.path.dirname(HERE), "bin", "sample_inventory.json")) as fh:
            self.inv = inventory or json.load(fh)
        self.fail = fail or {}            # rest path -> HTTP status
        self.audit_rows = audit_rows
        self.requests = []                # (method, path, query)
        outer = self

        class H(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def _send(self, status, payload):
                body = json.dumps(payload).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_GET(self):
                u = urlparse(self.path)
                q = parse_qs(u.query)
                outer.requests.append(("GET", u.path, q, self.headers.get("Authorization")))
                if u.path == "/services/server/info":  # splunkd answers Atom XML by default
                    xml = ('<?xml version="1.0" encoding="UTF-8"?><feed xmlns="http://www.w3.org/2005/Atom" '
                           'xmlns:s="http://dev.splunk.com/ns/rest"><entry><title>server-info</title>'
                           '<content type="text/xml"><s:dict><s:key name="version">9.2.0</s:key></s:dict>'
                           '</content></entry></feed>').encode()
                    self.send_response(200)
                    self.send_header("Content-Type", "text/xml")
                    self.send_header("Content-Length", str(len(xml)))
                    self.end_headers()
                    self.wfile.write(xml)
                    return
                prefix = "/servicesNS/-/-/"
                if not u.path.startswith(prefix):
                    return self._send(404, {"messages": [{"type": "ERROR", "text": "nope"}]})
                rest = u.path[len(prefix):]
                if rest in outer.fail:
                    return self._send(outer.fail[rest], {"messages": [{"type": "ERROR", "text": "denied"}]})
                key = PATHS.get(rest)
                if key is None:
                    return self._send(404, {"messages": [{"type": "ERROR", "text": "unknown " + rest}]})
                entries = [{"name": e["name"], "acl": {"app": e["app"], "owner": e["owner"], "sharing": e["sharing"]},
                            "content": e["content"]} for e in outer.inv[key]]
                self._send(200, {"entry": entries})

            def do_POST(self):
                n = int(self.headers.get("Content-Length") or 0)
                body = parse_qs(self.rfile.read(n).decode())
                outer.requests.append(("POST", urlparse(self.path).path, body, self.headers.get("Authorization")))
                if urlparse(self.path).path.rstrip("/").endswith(("/search/jobs", "/search/v2/jobs")):
                    if "search/jobs" in outer.fail:
                        return self._send(outer.fail["search/jobs"], {"messages": [{"type": "FATAL", "text": "no _audit"}]})
                    return self._send(200, {"results": outer.audit_rows or []})
                self._send(404, {})

        self.httpd = HTTPServer(("127.0.0.1", 0), H)
        self.url = "http://127.0.0.1:%d" % self.httpd.server_address[1]
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)

    def __enter__(self):
        self.thread.start()
        return self

    def __exit__(self, *a):
        self.httpd.shutdown()
        self.httpd.server_close()

    def count(self, path):
        return sum(1 for m, p, *_ in self.requests if m == "GET" and p.endswith("/" + path))
