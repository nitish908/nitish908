# bbhunt – ethical bug bounty helper

Scope-enforcing, low-impact recon and misconfiguration checker for **authorized** bug bounty / VDP testing.
Pure Python 3.8+ standard library – nothing to install on Kali, Ubuntu, Debian, or WSL.

## What it does
| Stage | Detail |
|---|---|
| Scope guard | Every request is checked against your scope file first (wildcards, CIDR, `out:` overrides). Redirects are followed only while in scope. |
| Passive recon | DNS resolution + subdomain discovery via certificate transparency (crt.sh). `--passive` never contacts targets over HTTP. |
| Light probing | HTTP/HTTPS status, title, server banner, HTTP→HTTPS redirect |
| Checks | Missing security headers, cookie flags, CORS origin reflection, TLS validity/expiry, exposed `.git`, `.env`, actuator, phpinfo, server-status, `.DS_Store`, `.svn`, dangling-CNAME subdomain takeover (single GET each, content-validated to avoid false positives) |
| Safety | Rate limit (default 2 req/s), identifying User-Agent + `X-Bug-Bounty` header, secrets never saved, full JSONL audit log |
| Output | `report.md`, `report.json`, `audit.log.jsonl` in `reports/<timestamp>-<target>/` |

It deliberately does **not** brute force parameter names, guess credentials, extract data, or do
anything DoS-capable or state-changing (it never sends POST/PUT/DELETE).

## Optional PoC confirmation (`--poc`)
By default `scan` only reports *indicators* (missing headers, exposed files, etc.). Pass `--poc` to
also **confirm** three classic bug classes with a harmless, single-GET-per-test proof of concept:

| Check | What it does | Severity if confirmed |
|---|---|---|
| Reflected XSS | Sends a unique, harmless marker (`"><bbhx>...</bbhx>`) into a GET parameter and checks it comes back **unescaped**. No JS executes, no cookies touched. | High |
| Open redirect | Swaps a redirect-shaped parameter (`redirect`, `next`, `url`, `return`, ...) for an external test URL and checks the server actually redirects there. | Medium |
| Boolean/error-based SQLi | Sends an `AND '1'='1'` / `AND '1'='2'` pair and compares response bytes/DB-error strings to the baseline. Confirmation only — never extracts a single row of real data. | High (flagged as a lead to double-check, not a certainty) |

Crucially, `--poc` never guesses parameter names: it only tests GET parameters the application
*itself already exposes* via a link or `<form method="get">` on its own homepage, and it skips any
form that isn't GET (so nothing state-changing is ever touched). It requires an extra explicit
confirmation (or `--yes`) and is refused together with `--passive`.

This is still **not** an exploitation framework. It will not do RCE chains, data dumps, auth bypass,
file writes, or anything beyond proving a bug fires. Use it only within the scope and rules the
program authorizes, and always verify its findings by hand before reporting.

## Subdomain takeover (always on, DNS-first)
Every scanned host (even with `--passive`) gets a dangling-CNAME check: a tiny built-in DNS client
(stdlib `socket`/`struct` only, no dnspython) reads the host's CNAME record and compares it against
~18 well-known cloud-service fingerprints (GitHub Pages, Heroku, S3, Azure, Shopify, etc. — the same
small public signature set tools like `can-i-take-over-xyz` use).

- If the CNAME target itself is **NXDOMAIN**, that's reported immediately — zero requests ever reach
  the target, since DNS-level resolution is enough to prove the dangling state.
- If the CNAME target resolves (the common case — most of these providers answer on shared/anycast
  IPs regardless of whether the specific site is claimed), `scan` (not `--passive`) sends exactly one
  GET and checks the body against that provider's own published "unclaimed resource" page text.

Querying a target's own public DNS records from third-party resolvers is the same category of
"ask a third party about public info" as the crt.sh lookup above — it's not a request to the target.
**Claiming the dangling resource to prove it** is a separate step the program's policy may require or
forbid; `bbhunt` never does this for you, and you should never claim a resource you intend to keep or
reuse — only to demonstrate it's claimable, per the program's rules, then release/report it.

## Quick start (WSL / Kali / any Linux)
```bash
cd bugbounty-toolkit
python3 bbhunt.py init                       # creates scope.txt – edit it to match the program policy
python3 bbhunt.py check-scope --scope scope.txt example.com admin.example.com
python3 bbhunt.py scan --scope scope.txt -t example.com --handle your_h1_username
python3 bbhunt.py scan --scope scope.txt -t example.com --passive      # recon only
python3 bbhunt.py scan --scope scope.txt -t example.com --poc          # + non-destructive PoC checks
```
Optional: `sudo ln -s "$PWD/bbhunt.py" /usr/local/bin/bbhunt`

Useful flags: `--rate 1` (slower), `--no-subdomains`, `--max-hosts`, `--http-port/--https-port` (non-standard ports), `--yes` (skip the authorization prompts for scripts).

## Ground rules
1. Only test assets the program lists as in scope; copy its scope rules into `scope.txt` exactly.
2. Respect the program's rate limits and banned techniques (some forbid automated scanning entirely – then don't run `scan`).
3. Findings are **leads**. Verify manually with minimal impact, never access or keep other users' data, stop once you've proven the issue, and report promptly.
4. Keep `audit.log.jsonl` – it documents exactly what you sent.

## Ideas to extend
Add modules in `bbhunt.py` (each is a function taking `(f, client, host, scheme)`; always go through `client.request`, which enforces scope and rate limiting).
