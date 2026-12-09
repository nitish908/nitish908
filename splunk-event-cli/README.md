# splunk-event-cli

Command-line replacement for **Event Builder For Splunk v2.0.1** (the Tauri desktop app).
Everything the GUI did — connection setup, picking log types, generating realistic events and
streaming them to Splunk HTTP Event Collector — is now a CLI. Zero dependencies, Node 12+.

```bash
node bin/splunk-eb.js --help      # or: npm link  ->  splunk-eb --help
```

## Setup (once)
```bash
splunk-eb config set splunkUrl https://splunk.example.com:8089
echo "$SPLUNK_API_TOKEN" | splunk-eb config set splunkToken -     # '-' reads stdin: nothing in shell history
splunk-eb config set hecUrl    https://splunk.example.com:8088
echo "$SPLUNK_HEC_TOKEN" | splunk-eb config set hecToken -
splunk-eb test --hec
```
Config lives in `~/.config/splunk-event-cli/config.json` (mode 600). Env vars `SPLUNK_URL`,
`SPLUNK_TOKEN`, `SPLUNK_HEC_URL`, `SPLUNK_HEC_TOKEN`, `SPLUNK_VERIFY_SSL`, `SPLUNK_EPS` override the file.

## Use
```bash
splunk-eb types list                              # 42 log types in 24 categories
splunk-eb types enable category:Linux category:Network okta_system_log
splunk-eb run --eps 200                           # Ctrl-C to stop
splunk-eb run --eps 50 --duration 10m --index main
splunk-eb run --types aws_cloudtrail,k8s_audit --count 1000
splunk-eb run --dry-run --count 5                 # print events, send nothing
splunk-eb preview -n 3 --type cisco_asa
```
Indexes (`linux`, `windows`, `network`, `web`, …) must exist in Splunk and be allowed on the HEC
token, otherwise HEC rejects the events — or send everything to one index with `--index`.

## What was recovered from the original
| GUI | CLI |
|---|---|
| Connection page (REST URL/token, HEC URL/token, verify SSL) | `config set …`, `test` |
| Log Types page (42 types) | `types list/enable/disable/clear` |
| Monitor page (start/pause/stop, EPS) | `run --eps …` (Ctrl-C = stop) |
| Event Log preview | `preview`, `run --dry-run` |
| Settings (default EPS) | `config set defaultEps N` |

* HEC: `POST {hecUrl}/services/collector/event`, `Authorization: Splunk <token>`, events as
  newline-joined `{index, sourcetype, host, source, event}` objects.
* Connection test: `GET {splunkUrl}/services/server/info?output_mode=json`, `Authorization: Bearer <token>`.
* `lib/generators.js` holds the original 42 event templates, extracted from the app's frontend bundle.

### Intentional differences
* **EPS is now honest.** The GUI generated `eps/10` events per second while *displaying* 10× that
  (a 200 "eps" setting really sent ~20/s). `--eps N` here sends N events/second.
* TLS verification defaults to **off** like the GUI (Splunk's default cert is self-signed). Use
  `--verify-ssl` / `config set verifySsl true` when your Splunk has a real certificate.
* Added: `--count`, `--duration`, `--index`, `--dry-run`, HEC health check, proper exit codes
  (0 ok, 1 runtime failure, 2 usage error), and abort after 10 consecutive HEC failures.

## Test
`npm test` runs the CLI against `test/mock-splunk.js`, a fake Splunk that validates paths, auth headers and payload shape.


## Attack scenarios (for security use cases / detections)

`run` produces independent random events: fine for volume, useless for detections. `scenario` produces
**correlated attack stories** - the same attacker IP, victim account and hosts appear across several
sourcetypes in a believable order, back-dated with the HEC `time` field.

```bash
node bin/splunk-eb.js scenario list
node bin/splunk-eb.js scenario run all                       # every scenario once, ending "now"
node bin/splunk-eb.js scenario run all --times 5 --spread 24h # 5 runs of each, spread over the last 24h
node bin/splunk-eb.js scenario run ransomware --dry-run      # print instead of send
node bin/splunk-eb.js scenario spl all                       # ready-made detection searches (SPL)
```

| Scenario | Sourcetypes | MITRE |
|---|---|---|
| `ssh_bruteforce` | linux_secure, linux:audit, cisco:asa | T1110.001, T1078 |
| `rdp_bruteforce_persistence` | WinEventLog:Security (4625/4624/4672/4688/4720/4732/4698), cisco:asa | T1110.003, T1021.001, T1059.001, T1136.001, T1053.005 |
| `c2_beaconing` | microsoft:dns, squid, crowdstrike, cisco:asa | T1071.001, T1568.002 |
| `data_exfiltration` | o365 (FileDownloaded), WinEventLog 4688, cisco:asa, squid | T1530, T1560.001, T1567.002 |
| `cloud_account_takeover` | OktaIM2:log, azure:aad:signin, o365 (New-InboxRule), aws:cloudtrail | T1110.003, T1078.004, T1114.003, T1098, T1562.008 |
| `web_attack_webshell` | access_combined, apache:error, linux:audit | T1595, T1190, T1505.003 |
| `ransomware` | WinEventLog Security+System, crowdstrike, ms:defender:atp, sentinelone:activity | T1021.002, T1569.002, T1490, T1486 |

Options: `--times N`, `--spread 6h`, `--index NAME` (override per-type index), `--seed N` (reproducible), `--dry-run`.
Each run picks a different attacker IP / victim user / hosts. Events go to each sourcetype's own index unless `--index` is given.

The `scenario spl` searches use `rex` on the raw text where possible, so they work without the Splunk Add-ons.
If you install the official TAs, field names (e.g. `src`, `user`) will differ - adapt the searches.
These are simulated logs for building and testing detections in a lab, not real attack traffic.


## Enterprise Security: assets, identities, RBA scores, UEBA (v2.3)

All scenario / UEBA logs use one fixed fake company (`splunk-eb inventory show`: 60 users + 4 admin + 4 service
accounts, 60 workstations, 13 servers). `inventory export` writes **the same entities** as ES lookups:

```bash
node bin/splunk-eb.js inventory export --out ./es-content
```
- `es_sim_inventory.tgz` - install as an app; lookups `sim_assets` and `sim_identities` in the ES column layout
- `assets_details.csv` - hostname, IP, MAC, OS, role, owner, site, priority, criticality score
- `risk_scores_assets.csv`, `risk_scores_users.csv` - suggested RBA score, multiplier and risk-incident threshold per object
- `risk_rules.csv` - base score per detection (severity: low 20, medium 40, high 60, critical 80)
- `README_ES_SETUP.txt` - how to register the lookups in ES (Configure > Data Enrichment > Asset and Identity Management)

### More use cases (16 scenarios)
`ssh_bruteforce rdp_bruteforce_persistence c2_beaconing data_exfiltration cloud_account_takeover web_attack_webshell ransomware`
plus `kerberoasting dcsync pass_the_hash_lateral lsass_credential_dump phishing_macro_execution dns_tunneling cryptominer s3_public_exposure k8s_privileged_pod`.
`scenario list` shows MITRE techniques; `scenario spl all` prints detection searches.

### RBA
`scenario run all --risk` additionally writes risk events (`index=risk`, `sourcetype=stash`) with
`risk_score = base(severity) x multiplier(priority of the risk object)`; multipliers low 0.5 / medium 1 / high 1.5 / critical 2.
`scenario rules` prints the table. Example: sum risk per object in 24h and alert at a threshold:
```
index=risk earliest=-24h | stats sum(risk_score) as total dc(search_name) as rules values(annotations.mitre_attack.mitre_technique_id) as techniques by risk_object, risk_object_type | where total>=100 AND rules>=2 | sort - total
```

### UEBA
```bash
node bin/splunk-eb.js ueba run --days 14 --users 30 --anomalies 4    # baseline + injected anomalies, truth -> ueba_truth.csv
node bin/splunk-eb.js ueba spl                                        # baseline-deviation searches
```
Normal behaviour: per-user working hours (per site timezone), home country, peer-group servers, file-download
and web volumes. Injected (yesterday): off-hours login from Russia + first-ever DB/DC access, 400-file download +
large uploads, failed-logon spike then success, peer-group deviation. The ground truth is in the CSV only, never in the logs.
This produces data for baselining and anomaly analytics (Splunk UBA, MLTK, ES behavioural searches). Splunk UBA is a
separate product that needs its own data-source setup; this tool only supplies the events.

### Caveat
ES correlation searches read CIM data models. Raw events reach them only if the matching Splunk Add-ons are installed.

## Constant assets & users in the normal log stream (v2.4)

`run` / `send` now emit logs for a **fixed company** instead of random names: the same 68 users, 73 hosts
(`WKS-<DEPT>-NN`, `WIN-DC01`, `web-prod-01`, ...), their IPs and a fixed pool of external IPs
(~12% from a 10-IP "bad" pool, handy for threat-intel matching). Every field in the log is real detail:
user, host, IP, email/UPN, and for Okta/Entra/O365 the user's office egress IP + city/country (4% of events come
from another country so "new geo" / impossible-travel searches have something to find). The HEC `host` equals the
host named inside the event, and DNS logs come from a DC.

```bash
node bin/splunk-eb.js inventory show                       # the cast, incl. external IPs
node bin/splunk-eb.js inventory init --out inventory.json  # editable copy: identities, assets, externalIps
node bin/splunk-eb.js --inventory inventory.json run ...   # or: export SPLUNK_EB_INVENTORY=inventory.json
node bin/splunk-eb.js inventory export --out ./es         # optional: ES asset/identity lookups matching the logs
```

Populate ES assets/identities yourself from that same list and write your own detections against the live stream.
Caveat: only the core fields are inventory-driven; other template fields stay random, and ES correlation searches
still need the CIM Technology Add-ons for field extraction.
