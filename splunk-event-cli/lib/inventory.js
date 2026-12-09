'use strict';
// A fixed, deterministic fake company: identities and assets. The scenario / UEBA generators draw ALL
// their users, hosts and internal IPs from here, and `inventory export` writes the very same entities as
// Splunk ES Asset & Identity lookups - so enrichment in ES lines up with the events.
// The seed is a constant on purpose: every machine gets the identical inventory.
const SEED = 1337;
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const r = rng(SEED);
const int = (a, b) => Math.floor(r() * (b - a + 1)) + a;
const hex = (n) => [...Array(n)].map(() => int(0, 15).toString(16)).join('');
const pad = (n) => String(n).padStart(2, '0');

const FIRST = ['james', 'maria', 'wei', 'priya', 'omar', 'sofia', 'liam', 'aisha', 'noah', 'yuki', 'carlos', 'emma', 'ivan', 'fatima', 'lucas', 'hannah', 'diego', 'mei', 'ahmed', 'olivia', 'raj', 'chloe', 'mateo', 'nina', 'kofi', 'sara', 'tom', 'leila', 'ben', 'anna', 'hugo', 'zara', 'ethan', 'ines', 'paul', 'rina', 'jack', 'dana', 'felix', 'mona'];
const LAST = ['smith', 'lopez', 'chen', 'patel', 'khan', 'rossi', 'johnson', 'nguyen', 'kim', 'garcia', 'wang', 'brown', 'ivanov', 'ali', 'silva', 'muller', 'tanaka', 'cohen', 'singh', 'martin', 'lee', 'davis', 'moreau', 'novak', 'okafor', 'jones', 'ng', 'haddad', 'klein', 'reyes'];
const SITES = [
  { city: 'New York', country: 'US', lat: 40.7128, long: -74.006, tag: 'ny', weight: 5 },
  { city: 'London', country: 'GB', lat: 51.5074, long: -0.1278, tag: 'ldn', weight: 3 },
  { city: 'Singapore', country: 'SG', lat: 1.3521, long: 103.8198, tag: 'sg', weight: 2 },
];
// bunit, code, how many people, base priority
const UNITS = [
  { bunit: 'Executive', code: 'EXE', n: 3, priority: 'critical' },
  { bunit: 'IT', code: 'IT', n: 8, priority: 'high' },
  { bunit: 'Finance', code: 'FIN', n: 10, priority: 'medium' },
  { bunit: 'HR', code: 'HR', n: 6, priority: 'medium' },
  { bunit: 'Legal', code: 'LEG', n: 4, priority: 'high' },
  { bunit: 'Engineering', code: 'ENG', n: 15, priority: 'medium' },
  { bunit: 'Sales', code: 'SAL', n: 14, priority: 'low' },
];

const usedNames = new Set();
const identities = [];
const assets = [];
let ipHost = 10;
const nextIp = (net) => `10.20.${net}.${ipHost++ % 240 + 10}`;
const mac = () => `00:1a:${hex(2)}:${hex(2)}:${hex(2)}:${hex(2)}`;
const weightedSite = () => { const t = SITES.reduce((s, x) => s + x.weight, 0); let k = r() * t; for (const s of SITES) { if ((k -= s.weight) < 0) return s; } return SITES[0]; };

for (const u of UNITS) {
  for (let i = 0; i < u.n; i++) {
    let first, last, username;
    do { first = FIRST[int(0, FIRST.length - 1)]; last = LAST[int(0, LAST.length - 1)]; username = first[0] + last; } while (usedNames.has(username));
    usedNames.add(username);
    const site = u.bunit === 'Executive' ? SITES[0] : weightedSite();
    const contractor = u.bunit === 'Engineering' && i >= u.n - 2;
    let priority = u.priority;
    if (u.bunit === 'Finance' && i < 3) priority = 'high';          // finance leads
    if (contractor) priority = 'low';
    const cat = [];
    if (u.bunit === 'Executive') cat.push('executive');
    if (u.bunit === 'IT') cat.push('it_staff');
    if (contractor) cat.push('contractor');
    if (u.bunit === 'Finance' && i < 3) cat.push('pci');
    const idn = {
      username, first, last, email: `${username}@company.com`, upn: `${username}@company.onmicrosoft.com`, bunit: u.bunit, code: u.code,
      priority, category: cat, site, watchlist: contractor && i === u.n - 1, type: 'user', n: i + 1,
    };
    identities.push(idn);
    // admin account for IT staff
    if (u.bunit === 'IT' && i < 4) {
      identities.push({ username: `adm_${username}`, first, last, email: `${username}@company.com`, upn: `adm_${username}@company.onmicrosoft.com`, bunit: 'IT', code: 'IT', priority: 'critical', category: ['privileged', 'admin'], site, watchlist: false, type: 'admin', owner: username });
    }
    // one workstation per person
    assets.push({
      nt_host: `WKS-${u.code}-${pad(i + 1)}`, dns: `wks-${u.code.toLowerCase()}-${pad(i + 1)}.corp.local`, ip: nextIp(int(1, 30)), mac: mac(), owner: username,
      priority: u.bunit === 'Executive' ? 'critical' : priority === 'critical' ? 'high' : priority, bunit: u.bunit, site, os: u.bunit === 'Executive' || u.bunit === 'Sales' ? 'macOS 14' : 'Windows 11',
      category: ['workstation'].concat(u.bunit === 'Executive' ? ['executive'] : []).concat(u.bunit === 'IT' ? ['it_staff'] : []), role: 'workstation', type: 'workstation', cim_entity_zone: 'corp',
    });
  }
}
for (const s of [['svc_sql', 'SQL service account'], ['svc_backup', 'Backup service account'], ['administrator', 'Built-in administrator'], ['helpdesk', 'Shared helpdesk account']]) {
  identities.push({ username: s[0], first: s[1], last: '', email: `${s[0]}@company.com`, upn: `${s[0]}@company.onmicrosoft.com`, bunit: 'IT', code: 'IT', priority: s[0] === 'administrator' ? 'critical' : 'high', category: ['service'].concat(s[0] === 'administrator' ? ['privileged', 'admin'] : []), site: SITES[0], watchlist: false, type: 'service' });
}

const HQ = SITES[0];
const SERVERS = [
  ['WIN-DC01', 'Domain controller', 'critical', ['domain_controller', 'server'], 'Windows Server 2022', 'IT', 5, 'windows'],
  ['WIN-DC02', 'Domain controller / DNS', 'critical', ['domain_controller', 'dns', 'server'], 'Windows Server 2022', 'IT', 5, 'windows'],
  ['WIN-FS01', 'File server', 'high', ['file_server', 'server'], 'Windows Server 2019', 'IT', 6, 'windows'],
  ['WIN-APP02', 'ERP application server', 'high', ['application', 'server'], 'Windows Server 2019', 'Finance', 6, 'windows'],
  ['WIN-DB01', 'Finance SQL database', 'critical', ['database', 'server', 'pci'], 'Windows Server 2022', 'Finance', 7, 'windows'],
  ['web-prod-01', 'Public web server', 'high', ['web_server', 'server', 'dmz'], 'Ubuntu 22.04', 'Engineering', 8, 'linux'],
  ['jump-01', 'SSH jump host', 'high', ['jump_host', 'server'], 'Ubuntu 22.04', 'IT', 8, 'linux'],
  ['db-primary-01', 'Production PostgreSQL', 'critical', ['database', 'server', 'pci'], 'RHEL 9', 'Engineering', 9, 'linux'],
  ['bastion-01', 'Bastion host', 'high', ['bastion', 'server', 'dmz'], 'Ubuntu 22.04', 'IT', 8, 'linux'],
  ['mail-gw-01', 'Postfix mail gateway', 'high', ['mail', 'server', 'dmz'], 'Ubuntu 22.04', 'IT', 4, 'linux'],
  ['proxy-01', 'Squid web proxy', 'medium', ['proxy', 'network'], 'Ubuntu 22.04', 'IT', 4, 'linux'],
  ['fw-ext-01', 'Perimeter firewall', 'critical', ['firewall', 'network'], 'Cisco ASA 9.18', 'IT', 2, 'network'],
  ['k8s-worker-01', 'Kubernetes worker', 'high', ['kubernetes', 'server'], 'Ubuntu 22.04', 'Engineering', 10, 'linux'],
];
for (const [nt, role, priority, category, os, bunit, net, family] of SERVERS) {
  assets.push({
    nt_host: nt, dns: `${nt.toLowerCase()}.corp.local`, ip: `10.20.${net}.${ipHost++ % 240 + 10}`, mac: mac(), owner: bunit === 'IT' ? 'adm_' + identities.find((x) => x.bunit === 'IT' && x.type === 'user').username : '',
    priority, bunit, site: HQ, os, category, role, type: 'server', family, cim_entity_zone: category.includes('dmz') ? 'dmz' : 'corp',
  });
}

const byUser = {}; identities.forEach((i) => { byUser[i.username] = i; });
const byHost = {}; assets.forEach((a) => { byHost[a.nt_host.toLowerCase()] = a; });
const ws = (username) => assets.find((a) => a.type === 'workstation' && a.owner === username);
const host = (nt) => byHost[String(nt).toLowerCase()];

// ---- scores (suggested starting values for RBA; edit to taste) -----------------------------
const PRIORITY_MULT = { unknown: 1.0, low: 0.5, medium: 1.0, high: 1.5, critical: 2.0 };
const PRIORITY_BASE = { unknown: 25, low: 20, medium: 40, high: 70, critical: 100 };
function assetScore(a) {
  let s = PRIORITY_BASE[a.priority];
  const c = a.category;
  if (c.includes('domain_controller')) s += 15;
  if (c.includes('pci') || c.includes('database')) s += 10;
  if (c.includes('dmz')) s += 5;
  return Math.min(100, s);
}
function userScore(i) {
  let s = PRIORITY_BASE[i.priority];
  const c = i.category;
  if (c.includes('privileged')) s += 15;
  if (c.includes('executive')) s += 10;
  if (c.includes('service')) s += 5;
  if (c.includes('contractor')) s += 10;                    // contractors: less trusted, so score them up
  if (i.watchlist) s += 15;
  return Math.min(100, s);
}

const listeners = [];
// Replace the built-in company with the contents of a JSON file (see `inventory init`). Arrays are mutated in place
// so everything that already holds a reference (generators, scenarios) sees the new data.
function loadFile(file) {
  const j = JSON.parse(require('fs').readFileSync(file, 'utf8'));
  if (!Array.isArray(j.identities) || !Array.isArray(j.assets) || !j.identities.length || !j.assets.length) throw new Error('inventory file needs non-empty "identities" and "assets" arrays');
  const fix = (o) => Object.assign({ category: [], site: SITES[0], priority: 'medium', bunit: '', watchlist: false }, o);
  const ids = j.identities.map((i) => Object.assign(fix(i), { type: i.type || 'user', email: i.email || `${i.username}@company.com`, upn: i.upn || `${i.username}@company.onmicrosoft.com`, first: i.first || i.username, last: i.last || '' }));
  const as = j.assets.map((a) => Object.assign(fix(a), { type: a.type || 'workstation', os: a.os || 'Windows 11', family: a.family || (/^(windows|macos)/i.test(a.os || 'Windows') ? 'windows' : 'linux'), role: a.role || a.type || 'workstation', owner: a.owner || '', dns: a.dns || `${String(a.nt_host).toLowerCase()}.corp.local`, mac: a.mac || '', cim_entity_zone: a.cim_entity_zone || 'corp' }));
  for (const a of as) if (!a.nt_host || !a.ip) throw new Error('every asset needs nt_host and ip');
  for (const i of ids) if (!i.username) throw new Error('every identity needs username');
  identities.splice(0, identities.length, ...ids); assets.splice(0, assets.length, ...as);
  for (const k of Object.keys(byUser)) delete byUser[k]; for (const k of Object.keys(byHost)) delete byHost[k];
  ids.forEach((i) => { byUser[i.username] = i; }); as.forEach((a) => { byHost[a.nt_host.toLowerCase()] = a; });
  if (j.externalIps) { try { const E = require('./entities').external; if (Array.isArray(j.externalIps.bad)) E.bad.splice(0, E.bad.length, ...j.externalIps.bad); if (Array.isArray(j.externalIps.normal)) E.normal.splice(0, E.normal.length, ...j.externalIps.normal); } catch (e) { /* entities not loaded yet */ } }
  listeners.forEach((f) => f());
}
const onChange = (f) => { listeners.push(f); };
module.exports = { loadFile, onChange, SEED, SITES, identities, assets, byUser, byHost, ws, host, PRIORITY_MULT, assetScore, userScore };
