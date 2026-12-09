#!/usr/bin/env node
'use strict';
const fs = require('fs');
const cfgStore = require('../lib/config');
const splunk = require('../lib/splunk');
const { run, makeEvent } = require('../lib/runner');
const { CATALOG } = require('../lib/generators');

const VERSION = '2.4.0';
const BOOL_FLAGS = new Set(['help', 'h', 'json', 'dry-run', 'quiet', 'q', 'hec', 'verify-ssl', 'no-verify-ssl', 'version', 'v', 'stdin', 'all', 'reveal', 'risk']);

const HELP = `splunk-eb ${VERSION} - generate realistic test logs and send them to Splunk HEC (CLI edition of "Event Builder For Splunk")

USAGE
  splunk-eb <command> [options]

SETUP (replaces the GUI's Connection + Settings pages)
  config show                         Show effective config (tokens masked) and where each value comes from
  config set <key> <value>            Keys: splunkUrl splunkToken hecUrl hecToken verifySsl defaultEps
  config set <key> -                  Read the value from stdin (keeps tokens out of shell history)
  config get <key> [--reveal]         Print one value
  config unset <key>                  Remove a saved value (falls back to default)
  config path                         Print the config file location
  test [--hec]                        Test the Splunk REST connection (GET /services/server/info);
                                      --hec also checks the HEC health endpoint

LOG TYPES (replaces the Log Types page)
  types list [--category C] [--json]  List all log types and whether each is selected
  types enable  <name|category:X|index:X|all> ...
  types disable <name|category:X|index:X|all> ...
  types clear                         Deselect everything
  types categories                    List categories

SENDING (replaces the Monitor page)
  run  [options]                      Generate events and send them to HEC until Ctrl-C
  preview [-n 5] [--type NAME]        Print sample events without sending anything

run options
  --eps N            Events per second (default: config defaultEps, 200)
  --types a,b,c      Use these log types for this run instead of the saved selection
  --category C       Use every log type in category C for this run
  --duration 30s     Stop after 30s / 5m / 1h
  --count N          Stop after N events
  --index NAME       Send everything to this index (default: each type's own index, e.g. linux, network)
  --dry-run          Print events as JSON lines on stdout instead of sending
  -q, --quiet        No per-second status line
  --verify-ssl | --no-verify-ssl   Override certificate verification for this run

ATTACK SCENARIOS (correlated events for building / testing security detections)
  scenario list                       List scenarios with the MITRE techniques they simulate
  scenario run <name|all> [options]   Send the scenario's events (same attacker IP / victim user across sourcetypes)
      --times N        Repeat N times, each with a different attacker/victim (default 1)
      --spread 6h      Back-date: spread the N runs over the last 6h (default: all end now)
      --index NAME     Send everything to this index instead of each type's own index
      --seed N         Reproducible attacker/victim choice
      --risk           Also emit risk events (index=risk) for the detections that would fire
      --dry-run        Print events as JSON lines instead of sending
  scenario spl <name|all>             Print ready-made detection searches (SPL) for the scenario

ENTERPRISE SECURITY (asset & identity, RBA, UEBA)
  inventory show [--json]             The simulated company: users, admins, workstations, servers (all scenario/UEBA logs use these)
  inventory init --out FILE           Write the built-in company as editable JSON (identities, assets, externalIps) - edit it, then use --inventory FILE
  inventory spl [--out FILE]          Print/save paste-able SPL (makeresults + outputlookup) that creates the ES asset & identity lookups
  inventory export --out DIR          Write ES Asset & Identity lookups (as an installable app) + RBA score tables + setup notes
  scenario run <name|all> --risk      Also send risk events (index=risk, sourcetype=stash) scored by asset/identity priority
  scenario rules                      Print the RBA rule table: severity -> base score
  ueba run [--days 14 --users 30 --anomalies 4 --truth FILE]
                                      N days of normal per-user behaviour + injected anomalies (UEBA baseline test data)
  ueba spl                            UEBA-style detection searches (baseline deviation, first seen, peer group, z-score)

ENVIRONMENT (override the config file)
  SPLUNK_URL SPLUNK_TOKEN SPLUNK_HEC_URL SPLUNK_HEC_TOKEN SPLUNK_VERIFY_SSL SPLUNK_EPS SPLUNK_EB_CONFIG

QUICK START
  splunk-eb config set splunkUrl https://splunk.example.com:8089
  echo "$MY_API_TOKEN"  | splunk-eb config set splunkToken -
  splunk-eb config set hecUrl https://splunk.example.com:8088
  echo "$MY_HEC_TOKEN"  | splunk-eb config set hecToken -
  splunk-eb test --hec
  splunk-eb types enable category:Linux category:Network
  splunk-eb run --eps 100 --duration 5m

NOTE: the target indexes (linux, windows, network, web, ...) must already exist in Splunk and be
allowed on your HEC token, or HEC rejects the events. Use --index to send everything to one index.
`;

function parseArgs(argv) {
  const pos = [], flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-') { pos.push(a); continue; }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      const key = eq > 0 ? a.slice(2, eq) : a.slice(2);
      if (eq > 0) flags[key] = a.slice(eq + 1);
      else if (BOOL_FLAGS.has(key)) flags[key] = true;
      else { flags[key] = argv[++i]; if (flags[key] === undefined) die(`Option --${key} needs a value`, 2); }
    } else if (a.startsWith('-') && a.length === 2) {
      const key = a.slice(1);
      if (BOOL_FLAGS.has(key)) flags[key] = true;
      else { flags[key] = argv[++i]; if (flags[key] === undefined) die(`Option -${key} needs a value`, 2); }
    } else pos.push(a);
  }
  return { pos, flags };
}

function die(msg, code = 1) { console.error(`error: ${msg}`); process.exit(code); }

function parseDuration(s) {
  const m = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/.exec(String(s));
  if (!m) die(`Bad duration "${s}" (use e.g. 30s, 5m, 1h)`, 2);
  const mult = { ms: 1, s: 1000, m: 60000, h: 3600000 }[m[2] || 's'];
  return Math.round(Number(m[1]) * mult);
}

function normName(n) { return String(n).trim().toLowerCase().replace(/\.log$/, ''); }

// Resolve user selectors to catalog entries.
function resolve(selectors) {
  const out = new Map();
  for (const sel of selectors) {
    const s = String(sel).trim();
    if (!s) continue;
    if (s.toLowerCase() === 'all') { CATALOG.forEach((c) => out.set(c.name, c)); continue; }
    const m = /^(category|index|sourcetype):(.+)$/i.exec(s);
    let hits;
    if (m) {
      const field = m[1].toLowerCase(), val = m[2].toLowerCase();
      hits = CATALOG.filter((c) => String(c[field]).toLowerCase() === val);
    } else {
      hits = CATALOG.filter((c) => normName(c.name) === normName(s));
    }
    if (!hits.length) die(`No log type matches "${s}". Run "splunk-eb types list" to see valid names.`, 2);
    hits.forEach((c) => out.set(c.name, c));
  }
  return [...out.values()];
}

function effectiveCfg(flags) {
  const { cfg, source } = cfgStore.load();
  if (flags['verify-ssl']) cfg.verifySsl = true;
  if (flags['no-verify-ssl']) cfg.verifySsl = false;
  return { cfg, source };
}

async function readStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '');
}

// ---------------------------------------------------------------- commands
async function cmdConfig(pos, flags) {
  const sub = pos[0];
  if (sub === 'path') return console.log(cfgStore.configPath());
  if (sub === 'show' || !sub) {
    const { cfg, source } = cfgStore.load();
    const rows = Object.keys(cfgStore.DEFAULTS).filter((k) => k !== 'logTypes');
    const w = Math.max(...rows.map((r) => r.length));
    console.log(`config file: ${cfgStore.configPath()}`);
    for (const k of rows) {
      const v = flags.reveal ? cfg[k] : cfgStore.mask(k, cfg[k]);
      console.log(`  ${k.padEnd(w)}  ${String(v === '' ? '(not set)' : v).padEnd(40)} [${source[k]}]`);
    }
    console.log(`  ${'logTypes'.padEnd(w)}  ${cfg.logTypes.length} selected of ${CATALOG.length}`);
    return;
  }
  if (sub === 'get') {
    const key = pos[1]; if (!key) die('config get <key>', 2);
    const { cfg } = cfgStore.load();
    if (!(key in cfg)) die(`Unknown key "${key}"`, 2);
    return console.log(flags.reveal ? cfg[key] : cfgStore.mask(key, cfg[key]));
  }
  if (sub === 'set') {
    const key = pos[1]; let val = pos[2];
    if (!key || val === undefined) die('config set <key> <value>   (use "-" as value to read from stdin)', 2);
    if (val === '-') val = await readStdin();
    try { cfgStore.set(key, val); } catch (e) { die(e.message, 2); }
    return console.log(`saved ${key} -> ${cfgStore.configPath()}`);
  }
  if (sub === 'unset') {
    if (!pos[1]) die('config unset <key>', 2);
    cfgStore.unset(pos[1]); return console.log(`unset ${pos[1]}`);
  }
  die(`Unknown config subcommand "${sub}"`, 2);
}

async function cmdTest(flags) {
  const { cfg } = effectiveCfg(flags);
  let failed = false;
  if (!cfg.splunkToken) { console.log('REST API : SKIPPED (splunkToken not set)'); failed = true; }
  else {
    try {
      const i = await splunk.testConnection(cfg);
      console.log(`REST API : OK  ${cfg.splunkUrl}  ${i.serverName || ''} ${i.version ? 'v' + i.version : ''}`.trimEnd());
    } catch (e) { console.log(`REST API : FAILED  ${cfg.splunkUrl}  ${e.message}`); failed = true; }
  }
  if (flags.hec) {
    if (!cfg.hecToken) { console.log('HEC      : SKIPPED (hecToken not set)'); failed = true; }
    else {
      try {
        const h = await splunk.hecHealth(cfg);
        const ok = h.status === 200;
        console.log(`HEC      : ${ok ? 'OK' : 'FAILED'}  ${cfg.hecUrl}  HTTP ${h.status} ${h.body}`);
        if (!ok) failed = true;
      } catch (e) { console.log(`HEC      : FAILED  ${cfg.hecUrl}  ${e.message}`); failed = true; }
    }
  }
  process.exit(failed ? 1 : 0);
}

function cmdTypes(pos, flags) {
  const sub = pos[0] || 'list';
  const { cfg } = cfgStore.load();
  const sel = new Set(cfg.logTypes);
  if (sub === 'list') {
    let rows = CATALOG;
    if (flags.category) rows = rows.filter((c) => c.category.toLowerCase() === String(flags.category).toLowerCase());
    if (flags.json) return console.log(JSON.stringify(rows.map((c) => ({ ...c, selected: sel.has(c.name) })), null, 2));
    console.log(`${sel.size} of ${CATALOG.length} selected\n`);
    console.log(`  ${'SEL'} ${'NAME'.padEnd(28)} ${'CATEGORY'.padEnd(15)} ${'INDEX'.padEnd(15)} SOURCETYPE`);
    for (const c of rows) console.log(`  [${sel.has(c.name) ? 'x' : ' '}] ${c.name.replace(/\.log$/, '').padEnd(28)} ${c.category.padEnd(15)} ${c.index.padEnd(15)} ${c.sourcetype}`);
    return;
  }
  if (sub === 'categories') {
    for (const cat of [...new Set(CATALOG.map((c) => c.category))]) {
      const items = CATALOG.filter((c) => c.category === cat);
      console.log(`${cat.padEnd(15)} ${items.filter((c) => sel.has(c.name)).length}/${items.length}`);
    }
    return;
  }
  if (sub === 'enable' || sub === 'disable') {
    if (pos.length < 2) die(`types ${sub} <name|category:X|index:X|all> ...`, 2);
    for (const c of resolve(pos.slice(1))) sub === 'enable' ? sel.add(c.name) : sel.delete(c.name);
    cfgStore.setLogTypes([...sel]);
    return console.log(`${sel.size} of ${CATALOG.length} log types selected`);
  }
  if (sub === 'clear') { cfgStore.setLogTypes([]); return console.log('selection cleared'); }
  die(`Unknown types subcommand "${sub}"`, 2);
}

function cmdPreview(flags) {
  const n = Number(flags.n || 5);
  let entries = flags.type ? resolve(String(flags.type).split(',')) : cfgStore.load().cfg.logTypes.map((x) => resolve([x])[0]);
  if (!entries.length) entries = CATALOG;
  for (let i = 0; i < n; i++) console.log(JSON.stringify(makeEvent(entries[i % entries.length], flags.index)));
}

async function cmdRun(flags) {
  const { cfg } = effectiveCfg(flags);
  let entries;
  if (flags.types) entries = resolve(String(flags.types).split(','));
  else if (flags.category) entries = resolve([`category:${flags.category}`]);
  else entries = cfg.logTypes.map((x) => resolve([x])[0]);
  if (!entries.length) die('No log types selected. Use "splunk-eb types enable ..." or pass --types / --category.', 2);

  const eps = flags.eps !== undefined ? Number(flags.eps) : cfg.defaultEps;
  if (!Number.isFinite(eps) || eps <= 0) die(`Bad --eps "${flags.eps}"`, 2);
  const dryRun = !!flags['dry-run'];
  if (!dryRun) {
    if (!cfg.hecToken) die('HEC token not set. Run: echo "$TOKEN" | splunk-eb config set hecToken -', 2);
    if (!cfg.hecUrl) die('HEC URL not set. Run: splunk-eb config set hecUrl https://host:8088', 2);
  }
  const maxCount = flags.count !== undefined ? Number(flags.count) : null;
  const durationMs = flags.duration !== undefined ? parseDuration(flags.duration) : null;

  console.error(`${dryRun ? 'DRY RUN: ' : ''}${entries.length} log type(s) @ ${eps} eps -> ${dryRun ? 'stdout' : cfg.hecUrl}` +
    (flags.index ? `  index=${flags.index}` : '') + '   (Ctrl-C to stop)');
  const stats = await run({ cfg, entries, eps, durationMs, maxCount, indexOverride: flags.index, dryRun, quiet: !!(flags.quiet || flags.q) });
  console.error(`\nDone (${stats.stopReason}): ${stats.sent} events ${dryRun ? 'printed' : 'sent'} in ${stats.elapsedSec.toFixed(1)}s` +
    (stats.failedEvents ? `, ${stats.failedEvents} failed` : '') + (stats.dropped ? `, ${stats.dropped} dropped` : '') +
    (stats.lastError ? `\nLast error: ${stats.lastError}` : ''));
  process.exit(stats.failedEvents || stats.stopReason === 'too many consecutive HEC errors' ? 1 : 0);
}



async function sendEvents(cfg, events) {
  const { sendHec } = require('../lib/splunk');
  let sent = 0;
  for (let i = 0; i < events.length; i += 1000) {
    const batch = events.slice(i, i + 1000);
    try { await sendHec(cfg, batch); sent += batch.length; }
    catch (e) { console.error(`error: ${e.message}`); console.error(`Sent ${sent} of ${events.length} events before failing.`); process.exit(1); }
  }
  return sent;
}

function cmdInventory(pos, flags) {
  const INV = require('../lib/inventory');
  const sub = pos.shift() || 'show';
  if (sub === 'init') {
    const out = flags.out || die('Usage: splunk-eb inventory init --out inventory.json', 2);
    const E = require('../lib/entities');
    require('fs').writeFileSync(String(out), JSON.stringify({ identities: INV.identities, assets: INV.assets, externalIps: { bad: E.external.bad, normal: E.external.normal } }, null, 2));
    console.log(`Wrote ${out}. Edit it, then run with:  --inventory ${out}   (or SPLUNK_EB_INVENTORY=${out})`);
    return;
  }
  if (sub === 'show') {
    if (flags.json) return console.log(JSON.stringify({ identities: INV.identities, assets: INV.assets }, null, 2));
    console.log(`${INV.identities.length} identities, ${INV.assets.length} assets\n`);
    console.log('IDENTITIES (user | bunit | priority | category)');
    for (const i of INV.identities) console.log(`  ${i.username.padEnd(16)} ${i.bunit.padEnd(12)} ${i.priority.padEnd(9)} ${i.category.join('|')}${i.watchlist ? '  [watchlist]' : ''}`);
    console.log('\nASSETS (host | ip | priority | owner/role)');
    for (const a of INV.assets) console.log(`  ${a.nt_host.padEnd(15)} ${a.ip.padEnd(14)} ${a.priority.padEnd(9)} ${a.type === 'workstation' ? 'owner=' + a.owner : a.role}`);
    const X = require('../lib/entities').external;
    console.log(`\nEXTERNAL IPs  bad (threat-intel candidates, ~12% of external traffic): ${X.bad.join(' ')}\n              normal: ${X.normal.join(' ')}`);
    return;
  }
  if (sub === 'spl') {
    // Paste-able SPL that builds the ES asset/identity lookups straight from the (possibly --inventory edited) cast.
    const tmp = require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'inv-'));
    const r = require('../lib/export').exportAll(tmp, require('../lib/scenarios').SCENARIOS);
    const rd = (f) => require('fs').readFileSync(require('path').join(r.dir, 'es_sim_inventory', 'lookups', f), 'utf8').trim();
    const mk = (csv, name) => `| makeresults format=csv data="${csv}"\n| fields - _time\n| outputlookup ${name}.csv`;
    const text = `### 1) Assets  (creates lookup file sim_assets.csv)\n${mk(rd('sim_assets.csv'), 'sim_assets')}\n\n### 2) Identities  (creates lookup file sim_identities.csv)\n${mk(rd('sim_identities.csv'), 'sim_identities')}\n`;
    if (flags.out) { require('fs').writeFileSync(String(flags.out), text); console.log(`Wrote ${flags.out}`); } else process.stdout.write(text);
    return;
  }
  if (sub === 'export') {
    const out = flags.out || die('Usage: splunk-eb inventory export --out DIR', 2);
    const r = require('../lib/export').exportAll(String(out), require('../lib/scenarios').SCENARIOS);
    console.log(`Wrote ${r.assets} assets and ${r.identities} identities to ${r.dir}`);
    console.log(`  app: ${r.dir}/es_sim_inventory/  ${r.tgz ? 'and ' + r.tgz : '(tar not found - zip the folder yourself)'}`);
    console.log(`  RBA scores: risk_scores_assets.csv, risk_scores_users.csv, risk_rules.csv     setup notes: README_ES_SETUP.txt`);
    return;
  }
  die(`Unknown inventory command "${sub}"`, 2);
}

async function cmdUeba(pos, flags) {
  const U = require('../lib/ueba');
  const sub = pos.shift();
  if (sub === 'spl') { for (const d of U.DETECT) console.log(`-- ${d.name}\n${d.spl}\n`); return; }
  if (sub !== 'run') die('Usage: splunk-eb ueba <run|spl> [--days 14] [--users 30] [--anomalies 4] [--seed N] [--index X] [--truth FILE] [--dry-run]', 2);
  const days = flags.days !== undefined ? Number(flags.days) : 14, users = flags.users !== undefined ? Number(flags.users) : 30, anomalies = flags.anomalies !== undefined ? Number(flags.anomalies) : 4;
  for (const [k, v] of [['days', days], ['users', users], ['anomalies', anomalies]]) if (!Number.isInteger(v) || v < 0) die(`Bad --${k}`, 2);
  const dryRun = !!flags['dry-run'];
  const { cfg } = effectiveCfg(flags);
  if (!dryRun && (!cfg.hecToken || !cfg.hecUrl)) die('HEC URL/token not set (see: splunk-eb config set ...)', 2);
  const r = U.build({ days, users, anomalies, seed: flags.seed !== undefined ? Number(flags.seed) : undefined, index: flags.index });
  console.error(`UEBA data: ${r.users.length} users x ${days} days -> ${r.events.length} events, ${r.truth.length} injected anomalies`);
  const truthFile = flags.truth || 'ueba_truth.csv';
  const rows = [['user', 'anomaly', 'when_utc', 'what', 'baseline']].concat(r.truth.map((t) => [t.user, t.anomaly, t.when, t.what, t.baseline]));
  require('fs').writeFileSync(truthFile, rows.map((x) => x.map((v) => `"${String(v).replace(/"/g, '""')}"`).join(',')).join('\n') + '\n');
  console.error(`Ground truth written to ${truthFile} (NOT in the logs). Expect your analytics to find these users:`);
  for (const t of r.truth) console.error(`  ${t.user.padEnd(12)} ${t.anomaly}`);
  if (dryRun) { for (const e of r.events) console.log(JSON.stringify(e)); return; }
  const sent = await sendEvents(cfg, r.events);
  console.error(`\nDone: ${sent} events sent. Baseline = days -${days}..-2, anomalies = yesterday. Try:  splunk-eb ueba spl`);
}

async function cmdScenario(pos, flags) {
  const SC = require('../lib/scenarios');
  const sub = pos.shift();
  if (!sub || sub === 'list') {
    for (const s of SC.list()) console.log(`${s.name.padEnd(28)} ${Math.round(s.durationMs / 60000)} min  ${s.title}\n${' '.repeat(28)} ${s.mitre}`);
    return;
  }
  if (sub === 'rules') {
    const RISKM = require('../lib/risk');
    console.log('severity -> base risk score:', JSON.stringify(RISKM.SEV_SCORE), '\npriority multiplier:', JSON.stringify(require('../lib/inventory').PRIORITY_MULT), '\n');
    console.log(RISKM.csv(RISKM.ruleRows(SC.SCENARIOS), ['rule', 'scenario', 'severity', 'base_risk_score', 'mitre', 'risk_object_types']));
    return;
  }
  const which = pos[0];
  if (!which) die('Usage: splunk-eb scenario <list|run|spl|rules> <name|all>', 2);
  const chosen = which === 'all' ? SC.names() : which.split(',');
  for (const n of chosen) if (!SC.get(n)) die(`Unknown scenario "${n}". Known: ${SC.names().join(', ')}`, 2);

  if (sub === 'spl') {
    for (const n of chosen) {
      const s = SC.get(n);
      console.log(`### ${s.name} - ${s.title}\n### MITRE: ${s.mitre}\n`);
      for (const d of s.detect) console.log(`-- ${d.name}\n${d.spl}\n`);
    }
    return;
  }
  if (sub !== 'run') die(`Unknown scenario command "${sub}"`, 2);

  const times = flags.times !== undefined ? Number(flags.times) : 1;
  if (!Number.isInteger(times) || times < 1) die(`Bad --times "${flags.times}"`, 2);
  const spreadMs = flags.spread !== undefined ? parseDuration(flags.spread) : 0;
  const dryRun = !!flags['dry-run'];
  const seed = flags.seed !== undefined ? Number(flags.seed) : undefined;
  const { cfg } = effectiveCfg(flags);
  if (!dryRun) {
    if (!cfg.hecToken) die('HEC token not set. Run: echo "$TOKEN" | splunk-eb config set hecToken -', 2);
    if (!cfg.hecUrl) die('HEC URL not set. Run: splunk-eb config set hecUrl https://host:8088', 2);
  }
  const now = Date.now();
  const events = [];
  let runNo = 0;
  for (const n of chosen) {
    for (let k = 0; k < times; k++) {
      // spread: run k ends somewhere in the last `spread` ms (evenly staggered); otherwise everything ends now
      const endMs = spreadMs ? now - Math.floor((spreadMs * (times - 1 - k)) / Math.max(times, 1)) : now;
      const { scenario, events: ev, ctx } = SC.build(n, { endMs, seed: seed !== undefined ? seed + runNo : undefined, index: flags.index, risk: !!flags.risk });
      runNo++;
      events.push(...ev);
      console.error(`${scenario.name} #${k + 1}: ${ev.length} events  attacker=${ctx.attacker} victim=${ctx.user} host=${ctx.server}/${ctx.workstation}/${ctx.linuxHost}`);
    }
  }
  events.sort((a, b) => a.time - b.time);
  if (dryRun) { for (const e of events) console.log(JSON.stringify(e)); return; }
  const { sendHec } = require('../lib/splunk');
  let sent = 0;
  for (let i = 0; i < events.length; i += 1000) {
    const batch = events.slice(i, i + 1000);
    try { await sendHec(cfg, batch); sent += batch.length; }
    catch (e) { console.error(`error: ${e.message}`); console.error(`Sent ${sent} of ${events.length} events before failing.`); process.exit(1); }
  }
  const idx = [...new Set(events.map((e) => e.index))].sort().join(', ');
  console.error(`\nDone: ${sent} events sent to HEC. Indexes: ${idx}`);
  console.error('Search them with e.g.:  | tstats count where index=* earliest=-24h by index, sourcetype');
}

// -------------------------------------------------------------------- main
(async () => {
  const { pos, flags } = parseArgs(process.argv.slice(2));
  const cmd = pos.shift();
  if (flags.version || flags.v || cmd === 'version') return console.log(VERSION);
  if (!cmd || flags.help || flags.h || cmd === 'help') return console.log(HELP);
  try {
    const invFile = flags.inventory || process.env.SPLUNK_EB_INVENTORY;
    if (invFile && cmd !== 'version') require('../lib/inventory').loadFile(String(invFile));
    switch (cmd) {
      case 'config': return await cmdConfig(pos, flags);
      case 'test': return await cmdTest(flags);
      case 'types': return cmdTypes(pos, flags);
      case 'preview': return cmdPreview(flags);
      case 'run': case 'send': return await cmdRun(flags);
      case 'inventory': return cmdInventory(pos, flags);
      case 'ueba': return await cmdUeba(pos, flags);
      case 'scenario': case 'scenarios': return await cmdScenario(pos, flags);
      default: die(`Unknown command "${cmd}". Try: splunk-eb --help`, 2);
    }
  } catch (e) { die(e.message); }
})();
