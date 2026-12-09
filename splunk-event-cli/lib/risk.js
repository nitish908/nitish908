'use strict';
// Risk-Based Alerting helpers: severity -> base score, asset/identity priority -> multiplier,
// and "risk" events shaped like the ones ES writes to index=risk (sourcetype=stash).
const INV = require('./inventory');

const SEV_SCORE = { informational: 10, low: 20, medium: 40, high: 60, critical: 80 };

function riskMultiplier(type, name) {
  if (type === 'system') { const a = INV.host(name); return a ? INV.PRIORITY_MULT[a.priority] : INV.PRIORITY_MULT.unknown; }
  const i = INV.byUser[String(name).toLowerCase()];
  return i ? INV.PRIORITY_MULT[i.priority] : INV.PRIORITY_MULT.unknown;
}
const priorityOf = (type, name) => {
  const o = type === 'system' ? INV.host(name) : INV.byUser[String(name).toLowerCase()];
  return o ? o.priority : 'unknown';
};

function stamp(ms) {
  const d = new Date(ms); const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getUTCMonth() + 1)}/${p(d.getUTCDate())}/${d.getUTCFullYear()} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} +0000`;
}

// One risk event per (rule, risk object). `at` is a fraction of the scenario duration.
function riskEvents(ctx, scenario, t0) {
  const out = [];
  const user = ctx.riskUser || ctx.user; const host = ctx.riskHost || ctx.server;
  for (const r of scenario.risk || []) {
    const t = t0 + Math.floor(r.at * scenario.durationMs);
    for (const objType of r.obj) {
      const name = objType === 'user' ? user : host;
      const base = SEV_SCORE[r.sev]; const mult = riskMultiplier(objType, name);
      const score = Math.round(base * mult);
      const kv = [
        ['search_name', r.rule], ['orig_time', (t / 1000).toFixed(3)], ['risk_object', name], ['risk_object_type', objType],
        ['risk_score', score], ['base_risk_score', base], ['risk_multiplier', mult], ['priority', priorityOf(objType, name)],
        ['risk_message', `${r.rule.replace(/^Threat - | - Rule$/g, '')} detected on ${objType} ${name}`],
        ['annotations.mitre_attack.mitre_technique_id', r.mitre.join(',')], ['source_scenario', scenario.name],
      ].map(([k, v]) => `${k}="${String(v).replace(/"/g, '\\"')}"`).join(', ');
      out.push({ index: ctx.indexOverride || 'risk', sourcetype: 'stash', host: 'es-sh01', source: r.rule, event: `${stamp(t)}, ${kv}`, time: t / 1000 });
    }
  }
  return out;
}

const csv = (rows, cols) => [cols.join(',')].concat(rows.map((r) => cols.map((c) => { const v = Array.isArray(r[c]) ? r[c].join('|') : r[c] == null ? '' : r[c]; return /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : v; }).join(','))).join('\n') + '\n';

function assetScoreRows() {
  return INV.assets.map((a) => {
    const mult = INV.PRIORITY_MULT[a.priority];
    return { asset: a.nt_host, ip: a.ip, owner: a.owner, bunit: a.bunit, type: a.type, priority: a.priority, category: a.category, asset_risk_score: INV.assetScore(a), risk_multiplier: mult, suggested_risk_incident_threshold: Math.round(100 / mult), suggested_notable_threshold_24h: Math.round(200 / mult) };
  }).sort((a, b) => b.asset_risk_score - a.asset_risk_score || a.asset.localeCompare(b.asset));
}
function userScoreRows() {
  return INV.identities.map((i) => {
    const mult = INV.PRIORITY_MULT[i.priority];
    return { user: i.username, email: i.email, bunit: i.bunit, type: i.type, priority: i.priority, category: i.category, watchlist: i.watchlist ? 'true' : 'false', user_risk_score: INV.userScore(i), risk_multiplier: mult, suggested_risk_incident_threshold: Math.round(100 / mult), suggested_notable_threshold_24h: Math.round(200 / mult) };
  }).sort((a, b) => b.user_risk_score - a.user_risk_score || a.user.localeCompare(b.user));
}
function ruleRows(scenarios) {
  const rows = [];
  for (const s of scenarios) for (const r of s.risk || []) rows.push({ rule: r.rule, scenario: s.name, severity: r.sev, base_risk_score: SEV_SCORE[r.sev], mitre: r.mitre, risk_object_types: r.obj });
  return rows;
}

module.exports = { SEV_SCORE, riskMultiplier, riskEvents, csv, assetScoreRows, userScoreRows, ruleRows };
