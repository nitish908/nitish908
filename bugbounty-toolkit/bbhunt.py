#!/usr/bin/env python3
"""
bbhunt - scope-enforcing, low-impact recon and misconfiguration checker for
AUTHORIZED bug bounty / vulnerability disclosure work.

Design rules (ethical by construction):
  * Nothing is touched unless it matches your scope file (checked before EVERY request,
    including redirects, which are only followed while they stay in scope).
  * Rate limited, GETs only (never POST/PUT/DELETE) - no state-changing requests, ever.
  * No brute forcing, no parameter-name fuzzing, no credential guessing, no DoS-capable
    behaviour, no data extraction. The optional --poc checks only CONFIRM that a parameter
    the app itself already exposes (via a link or GET form on its own homepage) is
    vulnerable; they never guess parameter names and never read/exfiltrate real data.
  * Secrets that happen to be exposed (e.g. .env) are never stored - only the fact.
  * Subdomain-takeover checks are DNS-first: a dangling CNAME whose target is itself NXDOMAIN
    is reported with zero requests ever sent to the target. Where the target's CNAME resolves,
    exactly one GET confirms it against the provider's own public fingerprint.
  * Every request is written to an audit log so you can prove what you did.
  * Python 3.8+ standard library only (a tiny built-in DNS client, no dnspython). Works on any
    Linux, Kali, WSL.

Findings are LEADS. Always validate manually and read the program policy before reporting.
"""
import argparse
import concurrent.futures as cf
import datetime as dt
import html as htmlmod
import http.client
import ipaddress
import json
import os
import random
import re
import socket
import ssl
import struct
import sys
import threading
import time
import urllib.parse
import urllib.request

VERSION = "1.0.0"
SEV_ORDER = {"high": 0, "medium": 1, "low": 2, "info": 3}

SCOPE_TEMPLATE = """\
# bbhunt scope file - copy EXACTLY what the program's policy page allows.
program: Example Program (https://hackerone.com/example)

# In-scope assets. Formats:
#   example.com        -> that exact host only
#   *.example.com      -> subdomains only (NOT the apex; add the apex separately)
#   203.0.113.0/24     -> IP range
in: example.com
in: *.example.com

# Explicitly out-of-scope assets (these always win over 'in:').
out: staging.example.com
out: mail.example.com
"""


# --------------------------------------------------------------------------- scope
class OutOfScope(Exception):
    pass


def _is_ip(value):
    try:
        ipaddress.ip_address(value)
        return True
    except ValueError:
        return False


def _rule_matches(rule, host):
    try:
        net = ipaddress.ip_network(rule, strict=False)
    except ValueError:
        net = None
    if net is not None:
        try:
            return ipaddress.ip_address(host) in net
        except ValueError:
            return False
    if rule.startswith("*."):
        return host.endswith(rule[1:]) and host != rule[2:]
    return host == rule


class Scope:
    def __init__(self):
        self.program = ""
        self.inc = []
        self.exc = []

    @classmethod
    def load(cls, path):
        s = cls()
        try:
            fh = open(path, encoding="utf-8")
        except OSError as e:
            sys.exit(f"cannot read scope file: {e}")
        with fh:
            for n, raw in enumerate(fh, 1):
                line = raw.split("#", 1)[0].strip()
                if not line:
                    continue
                key, _, val = line.partition(":")
                key, val = key.strip().lower(), val.strip()
                if key == "program":
                    s.program = val
                elif key == "in":
                    s.inc.append(val.lower())
                elif key == "out":
                    s.exc.append(val.lower())
                else:
                    sys.exit(f"{path}:{n}: unknown directive {key!r} (use program/in/out)")
        if not s.inc:
            sys.exit("scope file has no 'in:' entries - refusing to run")
        return s

    def allowed(self, host):
        host = (host or "").lower().rstrip(".")
        if not host:
            return False
        if any(_rule_matches(r, host) for r in self.exc):
            return False
        return any(_rule_matches(r, host) for r in self.inc)


# ------------------------------------------------------------------------- client
class RateLimiter:
    def __init__(self, per_second):
        self.interval = 1.0 / max(per_second, 0.1)
        self.lock = threading.Lock()
        self.next = 0.0

    def wait(self):
        with self.lock:
            now = time.monotonic()
            delay = max(0.0, self.next - now)
            self.next = max(now, self.next) + self.interval
        if delay:
            time.sleep(delay)


class Response:
    def __init__(self):
        self.status = None
        self.headers = []  # list of (name, value) - keeps duplicate Set-Cookie
        self.body = b""
        self.error = None
        self.cert_error = None
        self.url = ""
        self.offscope_redirect = None

    def header(self, name):
        name = name.lower()
        for k, v in self.headers:
            if k.lower() == name:
                return v
        return None

    def all_headers(self, name):
        name = name.lower()
        return [v for k, v in self.headers if k.lower() == name]


class Client:
    def __init__(self, scope, rate, handle, timeout, audit_path, ports=(80, 443)):
        self.scope = scope
        self.ports = {"http": ports[0], "https": ports[1]}
        self.limiter = RateLimiter(rate)
        self.timeout = timeout
        self.ua = "bbhunt/%s (authorized security research%s)" % (
            VERSION, f"; handle={handle}" if handle else "")
        self.extra = {"X-Bug-Bounty": handle} if handle else {}
        self.audit = open(audit_path, "a", encoding="utf-8")
        self.audit_lock = threading.Lock()
        self.count = 0

    def _log(self, method, url, status, note=""):
        rec = {"ts": dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds"),
               "method": method, "url": url, "status": status, "note": note}
        with self.audit_lock:
            self.count += 1
            self.audit.write(json.dumps(rec) + "\n")
            self.audit.flush()

    def request(self, host, path="/", scheme="https", method="GET", headers=None):
        if not self.scope.allowed(host):
            raise OutOfScope(host)
        port = self.ports[scheme]
        netloc = host if port == {"http": 80, "https": 443}[scheme] else f"{host}:{port}"
        url = f"{scheme}://{netloc}{path}"
        hdrs = {"User-Agent": self.ua, "Accept": "*/*", "Connection": "close"}
        hdrs.update(self.extra)
        hdrs.update(headers or {})
        res = Response()
        res.url = url
        for verify in ((True, False) if scheme == "https" else (True,)):
            self.limiter.wait()
            conn = None
            try:
                if scheme == "https":
                    ctx = ssl.create_default_context()
                    if not verify:
                        ctx.check_hostname = False
                        ctx.verify_mode = ssl.CERT_NONE
                    conn = http.client.HTTPSConnection(host, port, timeout=self.timeout, context=ctx)
                else:
                    conn = http.client.HTTPConnection(host, port, timeout=self.timeout)
                conn.request(method, path, headers=hdrs)
                r = conn.getresponse()
                res.status = r.status
                res.headers = r.getheaders()
                res.body = r.read(65536)
                res.error = None
                self._log(method, url, r.status, "tls-unverified" if not verify else "")
                break
            except ssl.SSLCertVerificationError as e:
                res.cert_error = getattr(e, "verify_message", None) or str(e)
                self._log(method, url, None, "cert-error")
                continue
            except (OSError, http.client.HTTPException) as e:
                res.error = f"{type(e).__name__}: {e}"
                self._log(method, url, None, res.error)
                break
            finally:
                if conn:
                    conn.close()
        return res

    def fetch_root(self, host, scheme, max_hops=3):
        """GET / and follow redirects ONLY while they stay in scope."""
        path = "/"
        cur_host, cur_scheme = host, scheme
        res = self.request(cur_host, path, cur_scheme)
        for _ in range(max_hops):
            loc = res.header("location")
            if res.status not in (301, 302, 303, 307, 308) or not loc:
                break
            u = urllib.parse.urlparse(urllib.parse.urljoin(res.url, loc))
            if u.scheme not in ("http", "https") or not u.hostname \
                    or not self.scope.allowed(u.hostname):
                res.offscope_redirect = u.geturl()
                break
            cur_host, cur_scheme = u.hostname, u.scheme
            path = (u.path or "/") + (("?" + u.query) if u.query else "")
            res = self.request(cur_host, path, cur_scheme)
        return res


# ---------------------------------------------------------------------- findings
class Findings:
    def __init__(self):
        self.items = []
        self.lock = threading.Lock()

    def add(self, sev, title, host, url, detail, fix=""):
        with self.lock:
            self.items.append({"severity": sev, "title": title, "host": host,
                               "url": url, "detail": detail, "remediation": fix})


# ------------------------------------------------------------------------ modules
def crtsh_subdomains(domain, timeout=30):
    """Passive: certificate transparency via crt.sh (a third party, not the target)."""
    q = urllib.parse.quote(f"%.{domain}")
    req = urllib.request.Request(f"https://crt.sh/?q={q}&output=json",
                                 headers={"User-Agent": "bbhunt/%s" % VERSION})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            data = json.loads(r.read().decode("utf-8", "replace"))
    except Exception as e:  # network/parse - non fatal
        print(f"  [!] crt.sh lookup failed for {domain}: {e}", file=sys.stderr)
        return set()
    names = set()
    for row in data:
        for n in row.get("name_value", "").split("\n"):
            n = n.strip().lower()
            if n and not n.startswith("*") and (n == domain or n.endswith("." + domain)):
                names.add(n)
    return names


def resolve(host):
    if _is_ip(host):
        return [host]
    try:
        return sorted({a[4][0] for a in socket.getaddrinfo(host, None, proto=socket.IPPROTO_TCP)})
    except socket.gaierror:
        return []


# -------------------------------------------------------- minimal stdlib DNS client
# Only used to read CNAME records (socket.getaddrinfo hides them, following the chain
# itself) and to tell NXDOMAIN apart from NOERROR, for the subdomain-takeover check.
# This queries public/upstream DNS resolvers about the TARGET'S PUBLIC DNS RECORDS -
# the same "ask a third party about public records" category as the crt.sh lookup - and
# never opens a connection to the target itself. No third-party dependency (no dnspython).
_DNS_RTYPE = {"A": 1, "CNAME": 5, "AAAA": 28}


def _dns_encode_name(name):
    out = b""
    for part in name.rstrip(".").split("."):
        out += bytes([len(part)]) + part.encode("ascii", "ignore")
    return out + b"\x00"


def _dns_decode_name(data, offset):
    labels, start, jumped, guard = [], offset, False, 0
    while True:
        guard += 1
        if guard > 128 or offset >= len(data):
            break
        length = data[offset]
        if length == 0:
            offset += 1
            break
        if length & 0xC0 == 0xC0:  # compression pointer
            if offset + 1 >= len(data):
                break
            ptr = ((length & 0x3F) << 8) | data[offset + 1]
            if not jumped:
                start = offset + 2
            offset, jumped = ptr, True
            continue
        offset += 1
        labels.append(data[offset:offset + length].decode("ascii", "replace"))
        offset += length
    return ".".join(labels), (start if jumped else offset)


def _dns_resolvers():
    out = []
    try:
        with open("/etc/resolv.conf", encoding="utf-8") as fh:
            for line in fh:
                if line.startswith("nameserver"):
                    out.append(line.split()[1])
    except OSError:
        pass
    return out + ["1.1.1.1", "8.8.8.8", "9.9.9.9"]


def dns_query(name, rtype="CNAME", timeout=3.0):
    """Returns (rcode, [answers]). rcode 3 == NXDOMAIN. (None, []) if every resolver failed."""
    qtype = _DNS_RTYPE[rtype]
    tid = random.randint(0, 65535)
    pkt = (struct.pack(">HHHHHH", tid, 0x0100, 1, 0, 0, 0)
           + _dns_encode_name(name) + struct.pack(">HH", qtype, 1))
    for resolver in _dns_resolvers():
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.settimeout(timeout)
        try:
            s.sendto(pkt, (resolver, 53))
            data, _ = s.recvfrom(4096)
        except OSError:
            continue
        finally:
            s.close()
        if len(data) < 12 or data[0:2] != tid.to_bytes(2, "big"):
            continue
        rcode = struct.unpack(">H", data[2:4])[0] & 0x0F
        qd, an = struct.unpack(">HH", data[4:8])
        off = 12
        for _ in range(qd):
            _, off = _dns_decode_name(data, off)
            off += 4
        answers = []
        for _ in range(an):
            if off + 10 > len(data):
                break
            _, off = _dns_decode_name(data, off)
            atype, _, _, rdlen = struct.unpack(">HHIH", data[off:off + 10])
            off += 10
            if atype == _DNS_RTYPE["CNAME"]:
                val, _ = _dns_decode_name(data, off)
                answers.append(val)
            elif atype == _DNS_RTYPE["A"]:
                answers.append(".".join(str(b) for b in data[off:off + 4]))
            off += rdlen
        return rcode, answers
    return None, []


# (CNAME suffix, service name, HTTP body fingerprint of the "unclaimed" page or None
# if DNS-level NXDOMAIN is the only reliable signal). Fingerprints are the small,
# widely-published strings used by community tools such as can-i-take-over-xyz.
TAKEOVER_FINGERPRINTS = [
    ("github.io", "GitHub Pages", b"There isn't a GitHub Pages site here"),
    ("herokuapp.com", "Heroku", b"No such app"),
    ("herokudns.com", "Heroku", b"No such app"),
    ("s3.amazonaws.com", "AWS S3", b"NoSuchBucket"),
    ("s3-website", "AWS S3", b"NoSuchBucket"),
    ("azurewebsites.net", "Azure Web Apps", b"404 Web Site not found"),
    ("bitbucket.io", "Bitbucket Pages", b"Repository not found"),
    ("wordpress.com", "WordPress.com", b"doesn't exist"),
    ("surge.sh", "Surge.sh", b"project not found"),
    ("fastly.net", "Fastly", b"unknown domain"),
    ("pantheonsite.io", "Pantheon", b"The gods are wise"),
    ("zendesk.com", "Zendesk", b"Help Center Closed"),
    ("myshopify.com", "Shopify", b"Sorry, this shop is currently unavailable"),
    ("helpscoutdocs.com", "Help Scout Docs", b"No settings were found for this company"),
    ("unbouncepages.com", "Unbounce", b"The requested URL was not found on this server"),
    ("ghost.io", "Ghost(Pro)", b"The thing you were looking for is no longer here"),
    ("readme.io", "ReadMe.io", b"Project doesnt exist"),
    ("statuspage.io", "Statuspage", None),
    ("cloudapp.net", "Azure Cloud Service", None),
]


def check_subdomain_takeover(f, client, host, passive):
    """DNS-only: flag a dangling CNAME to a known cloud service. If the CNAME target
    itself is NXDOMAIN that is reported immediately (zero requests to the target).
    Otherwise (the common case - shared/anycast infra that always answers), a single
    GET to the target confirms via the service's own published 'unclaimed' fingerprint.
    Runs even when a host has no normal A/AAAA record, which is exactly the situation
    a dangling CNAME produces."""
    if _is_ip(host):
        return
    rcode, cnames = dns_query(host, "CNAME")
    if not cnames:
        return
    target = cnames[-1].rstrip(".")
    match = next((m for m in TAKEOVER_FINGERPRINTS if target.lower().endswith(m[0])), None)
    if not match:
        return
    _, service, fingerprint = match

    trcode, _ = dns_query(target, "A")
    if trcode == 3:
        f.add("high", "Candidate subdomain takeover (dangling CNAME, NXDOMAIN)", host,
              f"dns:{host} CNAME {target}",
              f"'{host}' has a CNAME to '{target}' ({service}), and that name does not "
              "resolve (NXDOMAIN) at all. This is the classic dangling-DNS takeover "
              "pattern. Verify by registering/claiming the resource yourself on the "
              "provider before reporting, per program rules - never claim a resource "
              "you intend to keep or use maliciously.",
              f"Remove the CNAME for '{host}' or re-claim the {service} resource.")
        return

    if passive or not fingerprint:
        return
    for scheme in ("https", "http"):
        r = client.request(host, "/", scheme)
        if r.status and r.body and fingerprint in r.body:
            f.add("high", f"Candidate subdomain takeover ({service} fingerprint matched)",
                  host, r.url,
                  f"'{host}' CNAMEs to '{target}' and the page content matches {service}'s "
                  f"published 'unclaimed resource' fingerprint ({fingerprint.decode()!r}). "
                  "Verify manually before reporting.",
                  f"Remove the CNAME for '{host}' or re-claim the {service} resource.")
            return


SEC_HEADERS = [
    ("strict-transport-security", "low", "Missing HSTS header",
     "Add 'Strict-Transport-Security: max-age=31536000; includeSubDomains'."),
    ("content-security-policy", "info", "Missing Content-Security-Policy",
     "Define a restrictive CSP to reduce XSS impact."),
    ("x-content-type-options", "info", "Missing X-Content-Type-Options",
     "Add 'X-Content-Type-Options: nosniff'."),
    ("referrer-policy", "info", "Missing Referrer-Policy",
     "Add e.g. 'Referrer-Policy: strict-origin-when-cross-origin'."),
]


def check_headers(f, host, res, https):
    for name, sev, title, fix in SEC_HEADERS:
        if name == "strict-transport-security" and not https:
            continue
        if res.header(name) is None:
            f.add(sev, title, host, res.url, f"Response from {res.url} lacks '{name}'.", fix)
    csp = (res.header("content-security-policy") or "").lower()
    if res.header("x-frame-options") is None and "frame-ancestors" not in csp:
        f.add("low", "No clickjacking protection", host, res.url,
              "Neither X-Frame-Options nor CSP frame-ancestors is set.",
              "Set 'X-Frame-Options: DENY' or CSP 'frame-ancestors'.")
    server = res.header("server") or ""
    powered = res.header("x-powered-by") or ""
    if re.search(r"\d+\.\d+", server) or powered:
        f.add("info", "Technology/version disclosure", host, res.url,
              f"Server: {server!r} X-Powered-By: {powered!r}",
              "Remove or genericise version banners.")


def check_cookies(f, host, res, https):
    for c in res.all_headers("set-cookie"):
        name = c.split("=", 1)[0].strip()
        low = c.lower()
        sessiony = bool(re.search(r"sess|auth|token|sid|jwt|login", name, re.I))
        missing = []
        if https and "; secure" not in low:
            missing.append("Secure")
        if "httponly" not in low:
            missing.append("HttpOnly")
        if "samesite" not in low:
            missing.append("SameSite")
        if missing:
            f.add("low" if sessiony else "info", "Cookie missing security attributes",
                  host, res.url, f"Cookie '{name}' lacks: {', '.join(missing)}.",
                  "Set Secure; HttpOnly; SameSite=Lax/Strict on session cookies.")


def check_cors(f, client, host, scheme):
    origin = "https://bbhunt-cors-test.invalid"
    r = client.request(host, "/", scheme, headers={"Origin": origin})
    acao = r.header("access-control-allow-origin")
    acac = (r.header("access-control-allow-credentials") or "").lower() == "true"
    if acao == origin and acac:
        f.add("high", "CORS reflects arbitrary Origin with credentials", host, r.url,
              f"Origin {origin} was reflected in ACAO together with ACAC: true. "
              "Verify manually that an authenticated endpoint is actually exposed.",
              "Validate Origin against an allow-list; never reflect it with credentials.")
    elif acao == origin:
        f.add("low", "CORS reflects arbitrary Origin", host, r.url,
              f"Origin {origin} reflected in ACAO (no credentials flag).",
              "Use an explicit allow-list of origins.")


def _env_ok(b):
    return bool(re.search(rb"^[A-Za-z0-9_]{2,}=.+", b, re.M)) and b"<html" not in b[:300].lower()


# (path, severity, title, validator, sensitive?)
EXPOSURES = [
    ("/.git/HEAD", "high", "Exposed .git repository", lambda b: b.startswith(b"ref:"), False),
    ("/.env", "high", "Exposed .env file", _env_ok, True),
    ("/actuator/env", "high", "Spring Boot actuator /env exposed",
     lambda b: b'"propertySources"' in b, True),
    ("/server-status", "medium", "Apache server-status exposed",
     lambda b: b"Apache Server Status" in b, False),
    ("/phpinfo.php", "medium", "phpinfo() page exposed",
     lambda b: b"PHP Version" in b and b"<table" in b, False),
    ("/.svn/entries", "medium", "Exposed .svn metadata",
     lambda b: b[:2].strip().isdigit() or b"dir" in b[:50], False),
    ("/.DS_Store", "low", "Exposed .DS_Store", lambda b: b.startswith(b"\x00\x00\x00\x01Bud1"), False),
    ("/.well-known/security.txt", "info", "security.txt present (reporting contact)",
     lambda b: b"contact:" in b.lower(), False),
]


def check_exposures(f, client, host, scheme):
    for path, sev, title, ok, sensitive in EXPOSURES:
        r = client.request(host, path, scheme)
        if r.status != 200 or not r.body or not ok(r.body):
            continue
        if sensitive:
            detail = ("File is readable and looks like real configuration. CONTENT NOT SAVED by "
                      "design. Do not read further - report immediately.")
        else:
            detail = "First bytes: " + r.body[:120].decode("utf-8", "replace").strip().replace("\n", " ")
        f.add(sev, title, host, r.url, detail,
              "Remove the file from the web root / block it at the server.")


def check_tls(f, host, cert_error_seen, port=443):
    if cert_error_seen:
        f.add("medium", "TLS certificate validation failed", host, f"https://{host}/",
              cert_error_seen, "Install a valid, correctly-named certificate.")
        return
    try:
        ctx = ssl.create_default_context()
        with socket.create_connection((host, port), timeout=10) as s:
            with ctx.wrap_socket(s, server_hostname=host) as t:
                cert = t.getpeercert()
                days = int((ssl.cert_time_to_seconds(cert["notAfter"]) - time.time()) // 86400)
                if days < 0:
                    f.add("medium", "TLS certificate expired", host, f"https://{host}/",
                          f"Expired {-days} days ago.", "Renew the certificate.")
                elif days < 14:
                    f.add("low", "TLS certificate expires soon", host, f"https://{host}/",
                          f"{days} days remaining.", "Renew / automate renewal.")
    except (OSError, ssl.SSLError, KeyError, ValueError):
        pass


# --------------------------------------------------------------------- PoC checks
# These exist to CONFIRM a finding, not to find new attack surface. They only ever
# touch GET parameters the application itself already exposes on its own homepage
# (via <a href> links or <form method="get">) - never a guessed/fuzzed name - and
# they only ever send a single harmless GET per test. No data is extracted, no
# state is changed, nothing is written anywhere but the in-memory finding.

REDIRECT_PARAM_RE = re.compile(r"^(url|u|redirect|redirect_uri|redir|return|return_?url|"
                                r"next|dest|destination|target|out|continue|goto|to|r)$", re.I)


def harvest_get_params(base_url, body, max_params=15):
    """Extract (full_url, param_name, original_value) triples for GET params the
    page itself already links to or submits - same host only, no guessing."""
    try:
        text = body.decode("utf-8", "replace")
    except Exception:
        return []
    base = urllib.parse.urlparse(base_url)
    found = {}

    for m in re.finditer(r'''<a\s[^>]*href=["']([^"'>]+)["']''', text, re.I):
        found[htmlmod.unescape(m.group(1))] = None
    for fm in re.finditer(r'''<form\b[^>]*>(.*?)</form>''', text, re.I | re.S):
        tag, inner = fm.group(0), fm.group(1)
        method = (re.search(r'method=["\']?(\w+)', tag, re.I) or ["", "get"])[1].lower() \
            if re.search(r'method=["\']?(\w+)', tag, re.I) else "get"
        if method != "get":
            continue  # never touch state-changing (POST/PUT) forms
        action = re.search(r'''action=["']([^"'>]*)["']''', tag, re.I)
        action = htmlmod.unescape(action.group(1)) if action else ""
        names = re.findall(r'''<input\b[^>]*name=["']([^"'>]+)["']''', inner, re.I)
        if names:
            q = "&".join(f"{n}=test" for n in names)
            found[(action or "") + ("&" if "?" in (action or "") else "?") + q] = None

    out, seen_params = [], set()
    for link in found:
        full = urllib.parse.urljoin(base_url, link)
        u = urllib.parse.urlparse(full)
        if u.hostname != base.hostname or u.scheme not in ("http", "https"):
            continue
        qs = urllib.parse.parse_qsl(u.query, keep_blank_values=True)
        for name, val in qs:
            key = (u.path, name)
            if key in seen_params:
                continue
            seen_params.add(key)
            out.append((full, name, val))
            if len(out) >= max_params:
                return out
    return out


def _swap_param(full_url, name, new_value):
    u = urllib.parse.urlparse(full_url)
    qs = urllib.parse.parse_qsl(u.query, keep_blank_values=True)
    qs = [(n, new_value if n == name else v) for n, v in qs]
    return u._replace(query=urllib.parse.urlencode(qs))._replace(path=u.path or "/").geturl()


def check_reflected_xss(f, client, host, scheme, params):
    marker = f"bbhuntXSS{random.randint(100000, 999999)}"
    payload = f'"><bbhx>{marker}</bbhx>'
    for full_url, name, _ in params:
        test_url = _swap_param(full_url, name, payload)
        path = urllib.parse.urlparse(test_url).path or "/"
        qpath = path + "?" + urllib.parse.urlparse(test_url).query
        r = client.request(host, qpath, scheme)
        if r.status != 200 or not r.body:
            continue
        body = r.body.decode("utf-8", "replace")
        if f"<bbhx>{marker}</bbhx>" in body:  # present verbatim = not HTML-escaped
            f.add("high", "Reflected XSS confirmed", host, r.url,
                  f"Parameter '{name}' reflects an unescaped '<script-breaking>' marker "
                  f"({marker}) directly into the HTML response - proof-of-concept only, "
                  "no cookies/sessions were touched.",
                  "HTML-encode all user input before reflecting it into HTML context; "
                  "add a CSP as defence in depth.")


def check_open_redirect(f, client, host, scheme, params):
    target = "https://bbhunt-redirect-test.invalid/"
    for full_url, name, _ in params:
        if not REDIRECT_PARAM_RE.match(name):
            continue  # only test parameters that already look redirect-shaped
        test_url = _swap_param(full_url, name, target)
        u = urllib.parse.urlparse(test_url)
        qpath = (u.path or "/") + "?" + u.query
        r = client.request(host, qpath, scheme)
        loc = r.header("location") or ""
        if r.status in (301, 302, 303, 307, 308) and loc.rstrip("/").lower() == target.rstrip("/"):
            f.add("medium", "Open redirect confirmed", host, r.url,
                  f"Parameter '{name}' redirects to an arbitrary external URL ({target}).",
                  "Validate redirect targets against an allow-list of paths/hosts.")


SQLI_TRUE = "' AND '1'='1"
SQLI_FALSE = "' AND '1'='2"
SQLI_ERROR_SIGNS = (b"sql syntax", b"mysql_fetch", b"syntax error", b"ora-01756",
                    b"unclosed quotation", b"sqlite3.operationalerror", b"pg::syntaxerror",
                    b"you have an error in your sql")


def check_sqli_boolean(f, client, host, scheme, params):
    for full_url, name, orig in params:
        base = _swap_param(full_url, name, orig)
        true_u = _swap_param(full_url, name, orig + SQLI_TRUE)
        false_u = _swap_param(full_url, name, orig + SQLI_FALSE)
        results = {}
        for label, u in (("base", base), ("true", true_u), ("false", false_u)):
            up = urllib.parse.urlparse(u)
            r = client.request(host, (up.path or "/") + "?" + up.query, scheme)
            results[label] = r
        b_, t_, fl = results["base"], results["true"], results["false"]
        if not (b_.status and t_.status and fl.status):
            continue
        if any(any(sig in r.body.lower() for sig in SQLI_ERROR_SIGNS) for r in (t_, fl)):
            f.add("high", "Possible SQL injection (DB error disclosed)", host, t_.url,
                  f"Parameter '{name}': a quote-containing value triggered a database "
                  "error message in the response body. LEAD ONLY - verify manually, "
                  "do not attempt data extraction.",
                  "Use parameterised queries / prepared statements everywhere.")
            continue
        len_b, len_t, len_f = len(b_.body), len(t_.body), len(fl.body)
        if len_t and abs(len_t - len_b) < 5 and abs(len_t - len_f) > 30:
            f.add("high", "Possible boolean-based SQL injection", host, t_.url,
                  f"Parameter '{name}': the always-true variant's response "
                  f"({len_t} bytes) matches the baseline ({len_b} bytes) while the "
                  f"always-false variant differs significantly ({len_f} bytes). "
                  "LEAD ONLY - confirm manually with a second, independent pair of "
                  "payloads before reporting.",
                  "Use parameterised queries / prepared statements everywhere.")


def run_poc_checks(f, client, host, scheme, body, final_url):
    params = harvest_get_params(final_url, body)
    if not params:
        return
    check_reflected_xss(f, client, host, scheme, params)
    check_open_redirect(f, client, host, scheme, params)
    check_sqli_boolean(f, client, host, scheme, params)


def scan_host(host, client, f, passive, poc=False):
    info = {"host": host, "ips": [], "http": None, "https": None, "title": "", "server": ""}
    try:
        check_subdomain_takeover(f, client, host, passive)
    except OutOfScope:
        pass
    ips = resolve(host)
    info["ips"] = ips
    if not ips:
        return info
    if passive:
        return info

    https = client.fetch_root(host, "https")
    http_ = client.fetch_root(host, "http")
    cert_err = https.cert_error
    info["https"] = https.status
    info["http"] = http_.status
    live, scheme = (https, "https") if https.status else (http_, "http")
    if not live.status:
        return info

    m = re.search(rb"<title[^>]*>(.*?)</title>", live.body, re.I | re.S)
    info["title"] = m.group(1).decode("utf-8", "replace").strip()[:80] if m else ""
    info["server"] = live.header("server") or ""

    if not https.status and http_.status:
        f.add("medium", "Site served over HTTP only", host, http_.url,
              "No HTTPS response was obtained.", "Serve the site over HTTPS.")
    elif https.status and http_.status and http_.status < 400:
        loc = (http_.header("location") or "")
        if not (http_.status in (301, 302, 307, 308) and loc.startswith("https://")):
            f.add("low", "HTTP does not redirect to HTTPS", host, http_.url,
                  f"HTTP returned {http_.status} without redirecting to HTTPS.",
                  "Redirect all HTTP traffic to HTTPS.")
    if live.offscope_redirect:
        f.add("info", "Redirects to out-of-scope host (not followed)", host, live.url,
              live.offscope_redirect)

    is_https = scheme == "https"
    check_headers(f, host, live, is_https)
    check_cookies(f, host, live, is_https)
    check_cors(f, client, host, scheme)
    check_exposures(f, client, host, scheme)
    if is_https or cert_err:
        check_tls(f, host, cert_err, client.ports["https"])
    if poc:
        run_poc_checks(f, client, host, scheme, live.body, live.url)
    return info


# ------------------------------------------------------------------------ report
def write_reports(outdir, meta, hosts, findings):
    items = sorted(findings.items, key=lambda x: (SEV_ORDER[x["severity"]], x["host"], x["title"]))
    with open(os.path.join(outdir, "report.json"), "w", encoding="utf-8") as fh:
        json.dump({"meta": meta, "hosts": hosts, "findings": items}, fh, indent=2)

    counts = {s: sum(1 for i in items if i["severity"] == s) for s in SEV_ORDER}
    L = [f"# bbhunt report - {meta['program'] or 'unnamed program'}", "",
         f"- Started: {meta['started']}", f"- Finished: {meta['finished']}",
         f"- Mode: {'passive' if meta['passive'] else 'active (low-impact)'}",
         f"- Requests sent to targets: {meta['requests']}",
         f"- Hosts in scope scanned: {len(hosts)}", "",
         "> Findings are **leads**, not confirmed vulnerabilities. Validate each manually, "
         "stay inside the program policy, and include minimal reproduction steps.", "",
         "## Summary", "", "| Severity | Count |", "|---|---|"]
    L += [f"| {s} | {counts[s]} |" for s in SEV_ORDER]
    L += ["", "## Hosts", "", "| Host | IPs | HTTP | HTTPS | Server | Title |", "|---|---|---|---|---|---|"]
    for h in sorted(hosts, key=lambda x: x["host"]):
        L.append("| {} | {} | {} | {} | {} | {} |".format(
            h["host"], ", ".join(h["ips"]) or "-", h["http"] or "-", h["https"] or "-",
            (h["server"] or "-").replace("|", "/"), (h["title"] or "-").replace("|", "/")))
    L += ["", "## Findings", ""]
    if not items:
        L.append("No findings.")
    for n, i in enumerate(items, 1):
        L += [f"### {n}. [{i['severity'].upper()}] {i['title']}", "",
              f"- **Host:** {i['host']}", f"- **URL:** {i['url']}",
              f"- **Detail:** {i['detail']}"]
        if i["remediation"]:
            L.append(f"- **Suggested fix:** {i['remediation']}")
        L.append("")
    with open(os.path.join(outdir, "report.md"), "w", encoding="utf-8") as fh:
        fh.write("\n".join(L))
    return counts


# --------------------------------------------------------------------------- CLI
def normalize_target(t):
    t = t.strip().lower()
    if "://" in t:
        t = urllib.parse.urlparse(t).hostname or ""
    return t.split("/")[0].rstrip(".")


def cmd_init(a):
    if os.path.exists(a.out) and not a.force:
        sys.exit(f"{a.out} exists (use --force to overwrite)")
    with open(a.out, "w", encoding="utf-8") as fh:
        fh.write(SCOPE_TEMPLATE)
    print(f"Wrote {a.out}. Edit it to match the program's policy, then run:\n"
          f"  python3 bbhunt.py scan --scope {a.out} --target example.com --handle YOUR_HANDLE")


def cmd_check_scope(a):
    scope = Scope.load(a.scope)
    bad = 0
    for h in a.hosts:
        ok = scope.allowed(normalize_target(h))
        print(("IN-SCOPE   " if ok else "OUT-OF-SCOPE ") + h)
        bad += not ok
    return 1 if bad else 0


def cmd_scan(a):
    scope = Scope.load(a.scope)
    targets = [normalize_target(t) for t in a.target]
    for t in targets:
        if not scope.allowed(t):
            sys.exit(f"REFUSING: '{t}' is not in scope per {a.scope}")

    if a.poc and a.passive:
        sys.exit("--poc and --passive are mutually exclusive (PoC checks must contact the target).")

    print(f"Program : {scope.program or '(unnamed)'}")
    print(f"Targets : {', '.join(targets)}")
    print(f"Mode    : {'PASSIVE' if a.passive else 'active, low-impact'}  rate={a.rate}/s workers={a.workers}"
          + ("  +PoC(xss,redirect,sqli-boolean)" if a.poc else ""))
    if not a.yes:
        if not sys.stdin.isatty():
            sys.exit("Non-interactive: pass --yes to confirm you are authorized to test these targets.")
        ans = input("Do you have explicit authorization (bug bounty / VDP / written permission) "
                    "to test these targets? Type 'yes': ")
        if ans.strip().lower() != "yes":
            sys.exit("Aborted.")
    if a.poc and not a.yes:
        ans = input("--poc sends crafted (but non-destructive, GET-only) payloads to confirm "
                    "findings. Continue? Type 'yes': ")
        if ans.strip().lower() != "yes":
            sys.exit("Aborted.")

    started = dt.datetime.now(dt.timezone.utc)
    outdir = os.path.join(a.out, started.strftime("%Y%m%d-%H%M%S") + "-" + re.sub(r"\W+", "_", targets[0]))
    os.makedirs(outdir, exist_ok=True)
    client = Client(scope, a.rate, a.handle, a.timeout, os.path.join(outdir, "audit.log.jsonl"),
                    (a.http_port, a.https_port))
    findings = Findings()

    hosts = set(targets)
    if not a.no_subdomains:
        for t in targets:
            if _is_ip(t):
                continue
            print(f"[*] crt.sh passive subdomain lookup: {t}")
            found = crtsh_subdomains(t)
            kept = {h for h in found if scope.allowed(h)}
            print(f"    {len(found)} names, {len(kept)} in scope ({len(found) - len(kept)} dropped)")
            hosts |= kept
    if len(hosts) > a.max_hosts:
        print(f"[!] {len(hosts)} hosts exceeds --max-hosts {a.max_hosts}; truncating (targets kept first).")
        rest = sorted(hosts - set(targets))
        hosts = set(targets) | set(rest[: max(0, a.max_hosts - len(targets))])

    results = []
    try:
        with cf.ThreadPoolExecutor(max_workers=a.workers) as ex:
            futs = {ex.submit(scan_host, h, client, findings, a.passive, a.poc): h for h in sorted(hosts)}
            for fut in cf.as_completed(futs):
                h = futs[fut]
                try:
                    r = fut.result()
                    results.append(r)
                    print(f"[+] {h:40s} ips={','.join(r['ips']) or '-':20s} http={r['http']} https={r['https']}")
                except OutOfScope as e:
                    print(f"[!] blocked out-of-scope request to {e}")
                except Exception as e:
                    print(f"[!] {h}: {type(e).__name__}: {e}")
    except KeyboardInterrupt:
        print("\n[!] Interrupted - writing partial report.")

    meta = {"program": scope.program, "targets": targets, "passive": a.passive, "poc": a.poc,
            "started": started.isoformat(timespec="seconds"),
            "finished": dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds"),
            "requests": client.count, "tool": f"bbhunt {VERSION}"}
    counts = write_reports(outdir, meta, results, findings)
    print("\nFindings: " + ", ".join(f"{s}={n}" for s, n in counts.items()))
    print(f"Report  : {os.path.join(outdir, 'report.md')}")
    print(f"Audit   : {os.path.join(outdir, 'audit.log.jsonl')} ({client.count} requests)")
    return 0


def main():
    p = argparse.ArgumentParser(prog="bbhunt", description=__doc__,
                                formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--version", action="version", version=VERSION)
    sub = p.add_subparsers(dest="cmd", required=True)

    i = sub.add_parser("init", help="write a scope file template")
    i.add_argument("--out", default="scope.txt")
    i.add_argument("--force", action="store_true")
    i.set_defaults(fn=cmd_init)

    c = sub.add_parser("check-scope", help="test hosts against a scope file")
    c.add_argument("--scope", required=True)
    c.add_argument("hosts", nargs="+")
    c.set_defaults(fn=cmd_check_scope)

    s = sub.add_parser("scan", help="run recon + checks against in-scope targets")
    s.add_argument("--scope", required=True, help="scope file (see 'init')")
    s.add_argument("--target", "-t", action="append", required=True,
                   help="in-scope host/domain/IP (repeatable)")
    s.add_argument("--handle", default="", help="your researcher handle (sent in UA and X-Bug-Bounty header)")
    s.add_argument("--passive", action="store_true", help="DNS + certificate transparency only; never contact targets over HTTP")
    s.add_argument("--poc", action="store_true",
                   help="also run non-destructive PoC confirmation (reflected XSS, open redirect, "
                        "boolean SQLi) against GET parameters the homepage itself already exposes. "
                        "GET-only, never guesses parameter names, never extracts data.")
    s.add_argument("--no-subdomains", action="store_true", help="skip crt.sh subdomain discovery")
    s.add_argument("--rate", type=float, default=2.0, help="max requests/second overall (default 2)")
    s.add_argument("--workers", type=int, default=4)
    s.add_argument("--http-port", type=int, default=80)
    s.add_argument("--https-port", type=int, default=443)
    s.add_argument("--timeout", type=float, default=10.0)
    s.add_argument("--max-hosts", type=int, default=200)
    s.add_argument("--out", default="reports")
    s.add_argument("--yes", action="store_true", help="confirm authorization non-interactively")
    s.set_defaults(fn=cmd_scan)

    a = p.parse_args()
    sys.exit(a.fn(a) or 0)


if __name__ == "__main__":
    main()
