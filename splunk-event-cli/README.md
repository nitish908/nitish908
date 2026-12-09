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
