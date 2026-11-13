# bbhunt – ethical bug bounty helper

Scope-enforcing, low-impact recon and misconfiguration checker for **authorized** bug bounty / VDP testing.
Pure Python 3.8+ standard library – nothing to install on Kali, Ubuntu, Debian, or WSL.

## What it does
| Stage | Detail |
|---|---|
| Scope guard | Every request is checked against your scope file first (wildcards, CIDR, `out:` overrides). Redirects are followed only while in scope. |
| Passive recon | DNS resolution + subdomain discovery via certificate transparency (crt.sh). `--passive` never contacts targets over HTTP. |
| Light probing | HTTP/HTTPS status, title, server banner, HTTP→HTTPS redirect |
| Checks | Missing security headers, cookie flags, CORS origin reflection, TLS validity/expiry, exposed `.git`, `.env`, actuator, phpinfo, server-status, `.DS_Store`, `.svn` (single GET each, content-validated to avoid false positives) |
| Safety | Rate limit (default 2 req/s), identifying User-Agent + `X-Bug-Bounty` header, secrets never saved, full JSONL audit log |
| Output | `report.md`, `report.json`, `audit.log.jsonl` in `reports/<timestamp>-<target>/` |

It deliberately does **not** brute force, fuzz, exploit, guess credentials, or do anything DoS-capable.

## Quick start (WSL / Kali / any Linux)
```bash
cd bugbounty-toolkit
python3 bbhunt.py init                       # creates scope.txt – edit it to match the program policy
python3 bbhunt.py check-scope --scope scope.txt example.com admin.example.com
python3 bbhunt.py scan --scope scope.txt -t example.com --handle your_h1_username
python3 bbhunt.py scan --scope scope.txt -t example.com --passive      # recon only
```
Optional: `sudo ln -s "$PWD/bbhunt.py" /usr/local/bin/bbhunt`

Useful flags: `--rate 1` (slower), `--no-subdomains`, `--max-hosts`, `--http-port/--https-port` (non-standard ports), `--yes` (skip the authorization prompt for scripts).

## Ground rules
1. Only test assets the program lists as in scope; copy its scope rules into `scope.txt` exactly.
2. Respect the program's rate limits and banned techniques (some forbid automated scanning entirely – then don't run `scan`).
3. Findings are **leads**. Verify manually with minimal impact, never access or keep other users' data, stop once you've proven the issue, and report promptly.
4. Keep `audit.log.jsonl` – it documents exactly what you sent.

## Ideas to extend
Add modules in `bbhunt.py` (each is a function taking `(f, client, host, scheme)`; always go through `client.request`, which enforces scope and rate limiting).
