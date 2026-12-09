'use strict';
// UEBA dataset: N days of *normal* per-user behaviour (so there is a baseline to learn / deviate from),
// plus a few users whose last day(s) deviate in classic UEBA ways. Ground truth is returned separately
// (never written into the logs) so you can check what your analytics found.
const { CATALOG } = require('./generators');
const INV = require('./inventory');
const BY_TYPE = {}; for (const e of CATALOG) BY_TYPE[e.sourcetype] = e;

function rng(seed) {
  let a = (seed >>> 0) || (Math.random() * 2 ** 32) >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const pad = (n, w = 2) => String(n).padStart(w, '0');
const fmt = (ms) => new Date(ms).toISOString().replace('T', ' ').replace('Z', '');
const iso = (ms) => new Date(ms).toISOString();
const TZ = { US: -5, GB: 0, SG: 8 };                      // site UTC offsets (fixed; no DST, keeps it simple)
const OFFICE_IP = { US: '198.51.100.', GB: '192.0.2.', SG: '203.0.113.' };
const DOMAINS = ['outlook.office365.com', 'teams.microsoft.com', 'github.com', 'stackoverflow.com', 'docs.google.com', 'slack.com', 'zoom.us', 'salesforce.com', 'linkedin.com', 'news.ycombinator.com', 'confluence.company.com', 'jira.company.com'];
const PEER_SERVERS = { Finance: ['WIN-APP02', 'WIN-DB01'], HR: ['WIN-FS01'], Engineering: ['web-prod-01', 'jump-01'], Sales: [], Legal: ['WIN-FS01'], IT: ['WIN-DC01', 'WIN-FS01', 'jump-01', 'bastion-01'], Executive: [] };
const DL_MEAN = { Finance: 10, HR: 6, Engineering: 4, Sales: 5, Legal: 8, IT: 3, Executive: 4 };

function build(opts) {
  const days = opts.days || 14; const nUsers = opts.users || 30; const nAnom = opts.anomalies == null ? 4 : opts.anomalies;
  const r = rng(opts.seed); const int = (a, b) => Math.floor(r() * (b - a + 1)) + a; const pick = (a) => a[Math.floor(r() * a.length)];
  const gauss = () => { let u = 0; while (!u) u = r(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * r()); };
  const hex = (n) => [...Array(n)].map(() => int(0, 15).toString(16)).join('');
  const uuid = () => `${hex(8)}-${hex(4)}-${hex(4)}-${hex(4)}-${hex(12)}`;
  const endDay = Date.UTC(new Date(opts.endMs || Date.now()).getUTCFullYear(), new Date(opts.endMs || Date.now()).getUTCMonth(), new Date(opts.endMs || Date.now()).getUTCDate()); // 00:00 UTC today
  const nowMs = opts.endMs || Date.now();
  const events = []; const truth = [];
  const ev = (sourcetype, host, t, event) => { if (t > nowMs) return; const c = BY_TYPE[sourcetype]; events.push({ index: opts.index || c.index, sourcetype, host, source: c.name, event, time: t / 1000 }); };
  const win = (host, t, code, kw, f) => ev('WinEventLog:Security', host, t, `${fmt(t)} EventCode=${code} ComputerName=${host} Keywords=${kw} ${Object.entries(f).map(([k, v]) => `${k}=${v}`).join(' ')}`);
  const okta = (u, t, result, ip, country, city) => ev('OktaIM2:log', 'okta', t, JSON.stringify({ eventType: 'user.session.start', displayMessage: 'User login to Okta', severity: result === 'SUCCESS' ? 'INFO' : 'WARN', published: iso(t), uuid: uuid(), outcome: { result, reason: result === 'SUCCESS' ? null : 'INVALID_CREDENTIALS' }, actor: { id: '00u' + hex(17), type: 'User', alternateId: u.email, displayName: `${u.first} ${u.last}` }, client: { ipAddress: ip, geographicalContext: { city, country }, userAgent: { rawUserAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/121.0', browser: 'CHROME', os: 'Windows 10' }, zone: 'null' }, authenticationContext: { authenticationProvider: 'OKTA_AUTHENTICATION_PROVIDER', credentialType: 'PASSWORD' } }));
  const dl = (u, t, ip, file) => ev('o365:management:activity', 'o365', t, JSON.stringify({ CreationTime: iso(t), Id: uuid(), Operation: 'FileDownloaded', OrganizationId: 'org-1', RecordType: 6, ResultStatus: 'Succeeded', UserKey: u.username, UserType: 0, Version: 1, Workload: 'SharePoint', ClientIP: ip, UserId: u.upn, ObjectId: `https://company.sharepoint.com/sites/${u.bunit}/Shared Documents/${file}`, SourceFileName: file, SiteUrl: `https://company.sharepoint.com/sites/${u.bunit}/`, UserAgent: 'Mozilla/5.0 Chrome/121.0' }));
  const web = (u, t, ip, dom, bytes, method) => ev('squid', 'proxy-01', t, `${(t / 1000).toFixed(3)}  ${int(80, 900)} ${ip} TCP_${method === 'POST' ? 'MISS' : 'MEM_HIT'}/200 ${bytes} ${method || 'GET'} https://${dom}/ ${u.username} HIER_DIRECT/${int(11, 220)}.${int(1, 250)}.${int(1, 250)}.${int(1, 250)} text/html`);
  const logon = (host, t, u, type, name, srcIp, srcHost, pkg) => win(host, t, 4624, 'Audit_Success', { TargetUserName: u.username, TargetDomainName: 'CORP', LogonType: type, LogonTypeName: name, IpAddress: srcIp, IpPort: int(40000, 60000), WorkstationName: srcHost, AuthenticationPackageName: pkg || 'Kerberos' });
  const fail = (host, t, u, type, name, srcIp, srcHost) => win(host, t, 4625, 'Audit_Failure', { TargetUserName: u.username, TargetDomainName: 'CORP', FailureReason: 'Wrong password', Status: '0xC000006D', SubStatus: '0xC000006A', LogonType: type, LogonTypeName: name, IpAddress: srcIp, IpPort: int(40000, 60000), WorkstationName: srcHost });

  const pool = INV.identities.filter((i) => i.type === 'user');
  const chosen = []; while (chosen.length < Math.min(nUsers, pool.length)) { const u = pick(pool); if (!chosen.includes(u)) chosen.push(u); }
  // each user gets a stable "persona"
  const persona = new Map();
  for (const u of chosen) {
    const w = INV.ws(u.username); const tz = TZ[u.site.country]; const start = int(7, 10);
    persona.set(u, { w, tz, start, end: start + int(8, 10), pubIp: `${OFFICE_IP[u.site.country]}${int(10, 200)}`, dlMean: DL_MEAN[u.bunit] || 5, webMean: int(18, 40), servers: PEER_SERVERS[u.bunit] || [], home: u.site });
  }
  const local = (dayStart, p, hour, min) => dayStart + ((hour - p.tz) * 60 + min) * 60000;   // local clock -> UTC ms

  // ---------------- normal behaviour ----------------
  for (let d = days; d >= 1; d--) {
    const dayStart = endDay - d * 86400000;
    const dow = new Date(dayStart + 12 * 3600000).getUTCDay();
    if (dow === 0 || dow === 6) continue;
    for (const u of chosen) {
      const p = persona.get(u); const ws = p.w;
      const t1 = local(dayStart, p, p.start, int(0, 40));
      logon(ws.nt_host, t1, u, 2, 'Interactive', '-', ws.nt_host);
      okta(u, t1 + int(60000, 300000), 'SUCCESS', p.pubIp, u.site.country, u.site.city);
      if (r() < 0.6) logon(ws.nt_host, local(dayStart, p, p.start + 4, int(0, 59)), u, 7, 'Unlock', '-', ws.nt_host);
      if (r() < 0.2) fail(ws.nt_host, t1 - int(5000, 60000), u, 2, 'Interactive', '-', ws.nt_host);
      for (const sv of p.servers) if (r() < 0.55) logon(sv, local(dayStart, p, int(p.start + 1, p.end - 1), int(0, 59)), u, 3, 'Network', ws.ip, ws.nt_host);
      const nDl = Math.max(0, Math.round(p.dlMean + gauss() * Math.max(1, p.dlMean * 0.3)));
      for (let i = 0; i < nDl; i++) dl(u, local(dayStart, p, int(p.start, p.end - 1), int(0, 59)), p.pubIp, `${pick(['Report', 'Plan', 'Notes', 'Spec', 'Invoice', 'Deck'])}_${int(1, 400)}.${pick(['xlsx', 'docx', 'pdf', 'pptx'])}`);
      const nWeb = Math.max(5, Math.round(p.webMean + gauss() * 6));
      for (let i = 0; i < nWeb; i++) web(u, local(dayStart, p, int(p.start, p.end - 1), int(0, 59)) + int(0, 59000), ws.ip, pick(DOMAINS), int(2000, 400000));
    }
  }

  // ---------------- injected anomalies (last 1-2 days) ----------------
  const eligible = chosen.filter((u) => u.bunit !== 'IT' && u.bunit !== 'Executive');
  const kinds = ['off_hours_new_geo_admin_access', 'download_spike_and_upload', 'failed_logon_spike_then_success', 'peer_group_deviation'];
  const victims = []; while (victims.length < Math.min(nAnom, eligible.length)) { const u = pick(eligible); if (!victims.includes(u)) victims.push(u); }
  victims.forEach((u, idx) => {
    const kind = kinds[idx % kinds.length]; const p = persona.get(u); const ws = p.w;
    const lastDay = endDay - 86400000;   // yesterday 00:00 UTC
    if (kind === 'off_hours_new_geo_admin_access') {
      const t = local(lastDay, p, 3, int(0, 20)); const ip = `185.220.101.${int(10, 200)}`;
      okta(u, t, 'SUCCESS', ip, 'RU', 'Moscow');
      logon('WIN-DB01', t + 600000, u, 10, 'RemoteInteractive', ip, 'unknown');
      logon('WIN-DC01', t + 900000, u, 10, 'RemoteInteractive', ip, 'unknown');
      truth.push({ user: u.username, anomaly: kind, when: iso(t), what: 'login at 03:00 local from Russia, first-ever RDP to WIN-DB01 and WIN-DC01', baseline: `normally ${p.start}:00-${p.end}:00 local from ${u.site.country}, never touches DB/DC` });
    } else if (kind === 'download_spike_and_upload') {
      const t = local(lastDay, p, 14, 0);
      for (let i = 0; i < 400; i++) dl(u, t + i * int(2000, 6000), p.pubIp, `Confidential_${pad(i % 90 + 1, 3)}.${pick(['xlsx', 'docx', 'pdf', 'zip'])}`);
      for (let i = 0; i < 18; i++) web(u, t + 2400000 + i * 40000, ws.ip, pick(['mega.nz', 'dropbox.com', 'wetransfer.com']), int(20, 80) * 1048576, 'POST');
      truth.push({ user: u.username, anomaly: kind, when: iso(t), what: '400 file downloads (baseline ~' + p.dlMean + '/day) then ~18 large POST uploads to file-sharing sites', baseline: `~${p.dlMean} downloads/day, small web traffic` });
    } else if (kind === 'failed_logon_spike_then_success') {
      const t = local(lastDay, p, 2, 0); const targets = INV.assets.filter((a) => a.type === 'workstation' && a.nt_host !== ws.nt_host).slice(0, 25);
      for (let i = 0; i < 70; i++) fail(targets[i % targets.length].nt_host, t + i * int(1500, 6000), u, 3, 'Network', ws.ip, ws.nt_host);
      logon(targets[3].nt_host, t + 70 * 6000, u, 3, 'Network', ws.ip, ws.nt_host, 'NTLM');
      truth.push({ user: u.username, anomaly: kind, when: iso(t), what: '70 failed network logons against 25 hosts at 02:00 local, then one NTLM success', baseline: '0-1 failed logons per day on own workstation' });
    } else {
      const t = local(lastDay, p, 11, 0); const servers = ['WIN-DB01', 'db-primary-01', 'WIN-DC01', 'jump-01'];
      for (let i = 0; i < 30; i++) { const h = servers[i % servers.length]; if (BY_TYPE.linux_secure && h.indexOf('WIN') !== 0) ev('linux_secure', h, t + i * 120000, `${fmt(t + i * 120000)} ${h} sshd[${int(2000, 40000)}]: Accepted password for ${u.username} from ${ws.ip} port ${int(30000, 60000)} ssh2`); else logon(h, t + i * 120000, u, 3, 'Network', ws.ip, ws.nt_host); }
      truth.push({ user: u.username, anomaly: kind, when: iso(t), what: `${u.bunit} user suddenly accesses 4 database/domain servers (30 logons)`, baseline: `peer group (${u.bunit}) never touches these hosts` });
    }
  });

  events.sort((a, b) => a.time - b.time);
  return { events, truth, users: chosen.map((u) => u.username) };
}

const DETECT = [
  { name: 'Logon at an hour this user almost never logs on (per-user baseline)', spl: 'index=windows sourcetype="WinEventLog:Security" EventCode=4624 earliest=-15d@d | eval hr=strftime(_time,"%H") | eventstats count as total by TargetUserName | eventstats count as at_hr by TargetUserName, hr | eval share=at_hr/total | where _time>=relative_time(now(),"-2d@d") AND share<0.02 AND total>=20 | stats count values(hr) as hour values(IpAddress) as src_ips by TargetUserName' },
  { name: 'Daily file-download volume vs the user\'s own history (z-score > 3)', spl: 'index=o365 sourcetype="o365:management:activity" Operation=FileDownloaded earliest=-15d@d | bin _time span=1d | stats count by _time, UserId | streamstats current=f window=13 avg(count) as mu stdev(count) as sd by UserId | where _time>=relative_time(now(),"-2d@d") AND sd>0 AND count>mu+3*sd | eval zscore=round((count-mu)/sd,1) | table _time UserId count mu sd zscore' },
  { name: 'First-time access to a host (never seen in the previous 2 weeks)', spl: 'index=windows sourcetype="WinEventLog:Security" EventCode=4624 (LogonType=3 OR LogonType=10) earliest=-15d@d | stats earliest(_time) as first_seen count by TargetUserName, ComputerName | where first_seen>=relative_time(now(),"-2d@d") | convert ctime(first_seen)' },
  { name: 'Peer-group deviation: user reaches hosts that < 10% of their business unit ever touches', spl: 'index=windows sourcetype="WinEventLog:Security" EventCode=4624 LogonType IN (3,10) earliest=-15d@d | lookup sim_identities identity AS TargetUserName OUTPUT bunit | where isnotnull(bunit) | eventstats dc(TargetUserName) as unit_users by bunit | stats dc(TargetUserName) as users_touching values(unit_users) as unit_users earliest(_time) as first values(TargetUserName) as who by bunit, ComputerName | eval peer_share=users_touching/unit_users | where peer_share<0.1 AND first>=relative_time(now(),"-2d@d")' },
  { name: 'Login from a country never seen for this user (Okta)', spl: 'index=identity sourcetype="OktaIM2:log" eventType=user.session.start outcome.result=SUCCESS earliest=-15d@d | stats earliest(_time) as first by actor.alternateId, client.geographicalContext.country | where first>=relative_time(now(),"-2d@d") | convert ctime(first)' },
  { name: 'Failed-logon burst across many hosts (spray / lateral probing)', spl: 'index=windows sourcetype="WinEventLog:Security" EventCode=4625 | bin _time span=15m | stats count dc(ComputerName) as hosts by _time, TargetUserName | where count>=20 AND hosts>=5' },
  { name: 'Large uploads to file-sharing sites after a download spike', spl: 'index=proxy sourcetype=squid " POST " (mega.nz OR dropbox.com OR wetransfer.com) | rex "^\\S+\\s+\\d+\\s+(?<client>\\S+)\\s+\\S+/\\d+\\s+(?<bytes>\\d+)\\s+POST\\s+\\S+\\s+(?<user>\\S+)" | stats sum(bytes) as up count by user, client | where up>100000000' },
];

module.exports = { build, DETECT };
