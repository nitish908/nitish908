'use strict';
// The constant cast of the log generators: the same users, hosts, internal IPs and external IPs in every event.
// Edit them via an inventory file (splunk-eb inventory init --out inventory.json, then run with --inventory FILE).
const INV = require('./inventory');

// Fixed external addresses. The first BAD_COUNT are "known bad" (use them for your threat-intel lookup);
// the rest are ordinary internet hosts. They never change, so detections / TI matching are repeatable.
const BAD = ['185.220.101.34', '45.155.205.233', '91.240.118.172', '193.32.162.157', '103.145.13.21', '194.26.135.88', '5.188.62.76', '162.247.74.27', '171.25.193.78', '109.70.100.2'];
const NORMAL = ['8.8.8.8', '1.1.1.1', '13.107.42.14', '52.96.166.18', '20.190.151.7', '142.250.80.46', '151.101.1.69', '104.16.132.229', '172.217.14.206', '31.13.71.36', '17.253.144.10', '23.35.226.40', '34.120.52.17', '35.186.224.25', '54.239.28.85', '52.84.150.11', '99.84.238.17', '140.82.112.4', '185.199.108.153', '199.232.40.133', '192.0.78.24', '66.220.144.0', '157.240.22.35', '74.125.24.100', '216.58.209.78', '204.79.197.200', '40.126.31.71', '13.69.109.131', '18.205.93.2', '3.5.140.2'];
const FOREIGN = [['Moscow', 'RU'], ['Beijing', 'CN'], ['Lagos', 'NG'], ['Sao Paulo', 'BR'], ['Tehran', 'IR'], ['Hanoi', 'VN']];
const OFFICE = { US: '198.51.100.', GB: '192.0.2.', SG: '203.0.113.' };      // documentation ranges: one egress NAT block per office
function pubIp(id, site) {
  if (id && id.publicIp) return id.publicIp;
  const base = OFFICE[site.country] || '198.51.100.';
  let h = 0; const k = id ? id.username : 'x'; for (let n = 0; n < k.length; n++) h = (h * 31 + k.charCodeAt(n)) >>> 0;
  return `${base}${10 + (h % 40)}`;
}
const ext = { bad: BAD.slice(), normal: NORMAL.slice() };

const ENT = {
  users: [], winHosts: [], linuxHosts: [], serverIps: [], allHosts: [],
  cur: null,
  reload() {
    const clear = (a) => { a.length = 0; return a; };
    const people = INV.identities.filter((i) => i.type !== 'admin' || true).map((i) => i.username);
    // everyday traffic is dominated by regular users; admin/service accounts appear too (that is what makes detections realistic)
    clear(ENT.users).push(...people);
    const winServers = INV.assets.filter((a) => a.type === 'server' && a.family === 'windows').map((a) => a.nt_host);
    const winWs = INV.assets.filter((a) => a.type === 'workstation' && /^windows/i.test(a.os)).map((a) => a.nt_host);
    clear(ENT.winHosts).push(...winServers, ...winWs);
    clear(ENT.linuxHosts).push(...INV.assets.filter((a) => a.type === 'server' && a.family !== 'windows').map((a) => a.nt_host));
    clear(ENT.serverIps).push(...INV.assets.filter((a) => a.type === 'server').map((a) => a.ip));
    clear(ENT.allHosts).push(...INV.assets.map((a) => a.nt_host));
  },
  begin() { ENT.cur = { user: null, ipCalls: 0, cloud: null }; },
  dcHost() { const d = INV.assets.filter((a) => (a.category || []).includes('domain_controller')).map((a) => a.nt_host); return d.length ? d[Math.floor(Math.random() * d.length)] : ENT.winHosts[0]; },
  display(u) { const i = INV.byUser[String(u).toLowerCase()]; if (!i) return u; return `${i.first.charAt(0).toUpperCase()}${i.first.slice(1)}${i.last ? ' ' + i.last.charAt(0).toUpperCase() + i.last.slice(1) : ''}`; },
  // Cloud/identity events (Okta, Entra, O365): the user's own office egress IP and city/country, constant per user;
  // ~4% of events come from somewhere else (that is what makes "new country" / impossible-travel detections testable).
  cloud() {
    const c = ENT.cur || (ENT.cur = { user: null, ipCalls: 0, cloud: null });
    if (c.cloud) return c.cloud;
    if (!c.user) ENT.user();
    const id = INV.byUser[String(c.user).toLowerCase()];
    const site = (id && id.site) || { city: 'New York', country: 'US' };
    if (Math.random() < 0.04) {
      const F = FOREIGN[Math.floor(Math.random() * FOREIGN.length)];
      const pool = Math.random() < 0.5 ? ext.bad : ext.normal;
      return (c.cloud = { ip: pool[Math.floor(Math.random() * pool.length)], city: F[0], country: F[1] });
    }
    return (c.cloud = { ip: pubIp(id, site), city: site.city, country: site.country });
  },
  user() {
    const c = ENT.cur || (ENT.cur = { user: null, ipCalls: 0 });
    // same person throughout one event, except ~20% of repeat lookups (subject != target, e.g. admin acting on someone)
    if (!c.user || Math.random() < 0.2) { const u = ENT.users[Math.floor(Math.random() * ENT.users.length)]; if (!c.user) c.user = u; return u; }
    return c.user;
  },
  ip() {
    const c = ENT.cur || (ENT.cur = { user: null, ipCalls: 0 });
    c.ipCalls++;
    if (c.ipCalls % 2 === 1) {                                   // 1st, 3rd.. internal IP = the acting user's workstation
      if (!c.user) ENT.user();
      const who = INV.byUser[String(c.user).toLowerCase()];
      const w = who ? INV.ws(who.type === 'admin' ? who.owner : who.username) : null;
      if (w) return w.ip;
    }
    const s = ENT.serverIps; return s[Math.floor(Math.random() * s.length)];   // 2nd.. = a server
  },
  ext() {
    const pool = Math.random() < 0.12 ? ext.bad : ext.normal;
    return pool[Math.floor(Math.random() * pool.length)];
  },
  host() { const a = ENT.allHosts; return a[Math.floor(Math.random() * a.length)]; },
  external: ext, pubIp: (id) => pubIp(id, (id && id.site) || { country: 'US' }),
};
ENT.reload();
INV.onChange(() => ENT.reload());
module.exports = ENT;
