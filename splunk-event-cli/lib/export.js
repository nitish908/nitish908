'use strict';
// Writes the inventory as Splunk ES Asset & Identity lookups (packaged as a small app) plus RBA score tables.
const fs = require('fs'), path = require('path'), { spawnSync } = require('child_process');
const INV = require('./inventory');
const RISK = require('./risk');
const SC = require('./scenarios');

const ASSET_COLS = ['ip', 'mac', 'nt_host', 'dns', 'owner', 'priority', 'lat', 'long', 'city', 'country', 'bunit', 'category', 'pci_domain', 'is_expected', 'should_timesync', 'should_update', 'requires_av', 'cim_entity_zone'];
const IDENT_COLS = ['identity', 'prefix', 'nick', 'first', 'last', 'suffix', 'email', 'phone', 'phone2', 'managedBy', 'priority', 'bunit', 'category', 'watchlist', 'startDate', 'endDate', 'work_city', 'work_country', 'work_lat', 'work_long'];

function esAssets() {
  return INV.assets.map((a) => ({
    ip: a.ip, mac: a.mac, nt_host: a.nt_host, dns: a.dns, owner: a.owner, priority: a.priority, lat: a.site.lat, long: a.site.long, city: a.site.city, country: a.site.country,
    bunit: a.bunit, category: a.category, pci_domain: a.category.includes('pci') ? 'trust' : '', is_expected: 'true', should_timesync: 'true', should_update: 'true',
    requires_av: a.os.startsWith('Windows') ? 'true' : 'false', cim_entity_zone: a.cim_entity_zone,
  }));
}
function esIdentities() {
  const lead = {}; INV.identities.filter((i) => i.type === 'user').forEach((i) => { if (!lead[i.bunit]) lead[i.bunit] = i.username; });
  return INV.identities.map((i, k) => ({
    identity: [i.username, i.email, i.upn].filter((v, n, a) => v && a.indexOf(v) === n), prefix: '', nick: i.username, first: i.first, last: i.last, suffix: '', email: i.email,
    phone: `+1-555-01${String(k).padStart(2, '0')}`, phone2: '', managedBy: i.owner || (lead[i.bunit] === i.username ? '' : lead[i.bunit] || ''), priority: i.priority, bunit: i.bunit, category: i.category,
    watchlist: i.watchlist ? 'true' : 'false', startDate: '2021-03-01', endDate: i.category.includes('contractor') ? '2027-03-31' : '', work_city: i.site.city, work_country: i.site.country, work_lat: i.site.lat, work_long: i.site.long,
  }));
}
function assetDetails() {
  return INV.assets.map((a) => ({ nt_host: a.nt_host, dns: a.dns, ip: a.ip, mac: a.mac, os: a.os, type: a.type, role: a.role, owner: a.owner, bunit: a.bunit, priority: a.priority, category: a.category, site: a.site.city, country: a.site.country, criticality_score: INV.assetScore(a) }));
}

const SETUP = `Splunk ES - Asset & Identity setup (simulated company)
=====================================================
Contents
  es_sim_inventory/        Splunk app with lookups sim_assets / sim_identities (install this)
  es_sim_inventory.tgz     the same app, ready for "Install app from file"
  assets_details.csv       richer asset details (OS, role, site, score) for your reference
  risk_scores_assets.csv   suggested RBA score per asset
  risk_scores_users.csv    suggested RBA score per user / admin / service account
  risk_rules.csv           base risk score per detection rule used by the scenarios

1. Install the app
   Apps > Manage Apps > Install app from file > es_sim_inventory.tgz (restart not required).
   Check:  | inputlookup sim_assets | head 5      and      | inputlookup sim_identities | head 5

2. Register the lookups in Enterprise Security
   Configure > Data Enrichment > Asset and Identity Management   (menu path varies a little by ES version)
     - Asset lookups tab    : add a new source -> lookup = sim_assets,     type = asset
     - Identity lookups tab : add a new source -> lookup = sim_identities, type = identity
   Enable them and save. ES merges the sources with its own scheduled lookup-generation searches (wait for the
   schedule or run them from Settings > Searches). Then verify the merged ES lookups:
     | inputlookup asset_lookup_by_str    | search nt_host=WIN-DB01
     | inputlookup identity_lookup_expanded | search identity=<a username from risk_scores_users.csv>

3. Make the logs line up
   Every user, hostname and internal IP the scenario/UEBA generators emit comes from this same inventory
   (scenarios: 'splunk-eb scenario run ...', UEBA: 'splunk-eb ueba run ...'). External attacker IPs are
   deliberately NOT in the lookup (they are unknown / external, as in real life).
   Background noise from 'splunk-eb run' uses random hosts and will not match any asset - that is expected.

4. RBA
   * 'scenario run <name|all> --risk' also writes risk events (index=risk, sourcetype=stash) for each detection that
     would fire, scored = base score (by severity) x priority multiplier of the risk object. Use them to build and test
     Risk Analysis dashboards and risk-incident thresholds without waiting for real correlation searches.
   * Priority multipliers used:  low 0.5 | medium 1.0 | high 1.5 | critical 2.0 | unknown 1.0.
     Recreate them in ES as Risk Factors (or via your risk-scoring approach) so the same multipliers apply to your
     real rules. risk_scores_assets.csv / risk_scores_users.csv list a suggested score and a suggested
     "risk incident" threshold per object (threshold = 100 / multiplier).
   * These numbers are starting points for a lab - tune them to your environment.

5. Caveat on ES correlation searches
   ES's built-in correlation searches read CIM data models (Authentication, Endpoint, Network_Traffic, Web...).
   Raw events only reach them when the matching Splunk Add-ons (TAs) are installed for these sourcetypes
   (Windows, Unix/Linux, Cisco ASA, Okta, O365, AWS, CrowdStrike, Squid, ...). Without the TAs, use the detection
   searches printed by 'splunk-eb scenario spl all' / 'splunk-eb ueba spl'.
`;

function exportAll(outDir, scenarios) {
  fs.mkdirSync(outDir, { recursive: true });
  const app = path.join(outDir, 'es_sim_inventory');
  for (const d of ['default', 'lookups', 'metadata']) fs.mkdirSync(path.join(app, d), { recursive: true });
  const w = (f, t) => fs.writeFileSync(f, t);
  w(path.join(app, 'default', 'app.conf'), '[install]\nstate = enabled\nbuild = 1\n\n[ui]\nis_visible = 0\nlabel = ES Sim Inventory\n\n[launcher]\nauthor = splunk-event-cli\ndescription = Simulated assets and identities for Splunk ES (lab use)\nversion = 1.0.0\n\n[package]\nid = es_sim_inventory\n');
  w(path.join(app, 'default', 'transforms.conf'), '[sim_assets]\nfilename = sim_assets.csv\n\n[sim_identities]\nfilename = sim_identities.csv\n');
  w(path.join(app, 'metadata', 'default.meta'), '[]\naccess = read : [ * ], write : [ admin ]\nexport = system\n');
  w(path.join(app, 'lookups', 'sim_assets.csv'), RISK.csv(esAssets(), ASSET_COLS));
  w(path.join(app, 'lookups', 'sim_identities.csv'), RISK.csv(esIdentities(), IDENT_COLS));
  w(path.join(outDir, 'assets_details.csv'), RISK.csv(assetDetails(), ['nt_host', 'dns', 'ip', 'mac', 'os', 'type', 'role', 'owner', 'bunit', 'priority', 'category', 'site', 'country', 'criticality_score']));
  w(path.join(outDir, 'risk_scores_assets.csv'), RISK.csv(RISK.assetScoreRows(), ['asset', 'ip', 'owner', 'bunit', 'type', 'priority', 'category', 'asset_risk_score', 'risk_multiplier', 'suggested_risk_incident_threshold', 'suggested_notable_threshold_24h']));
  w(path.join(outDir, 'risk_scores_users.csv'), RISK.csv(RISK.userScoreRows(), ['user', 'email', 'bunit', 'type', 'priority', 'category', 'watchlist', 'user_risk_score', 'risk_multiplier', 'suggested_risk_incident_threshold', 'suggested_notable_threshold_24h']));
  w(path.join(outDir, 'risk_rules.csv'), RISK.csv(RISK.ruleRows(scenarios), ['rule', 'scenario', 'severity', 'base_risk_score', 'mitre', 'risk_object_types']));
  w(path.join(outDir, 'README_ES_SETUP.txt'), SETUP);
  const tgz = path.join(outDir, 'es_sim_inventory.tgz');
  const t = spawnSync('tar', ['-czf', tgz, '-C', outDir, 'es_sim_inventory']);
  return { dir: outDir, tgz: t.status === 0 ? tgz : null, assets: INV.assets.length, identities: INV.identities.length };
}

module.exports = { exportAll, esAssets, esIdentities, ASSET_COLS, IDENT_COLS };
