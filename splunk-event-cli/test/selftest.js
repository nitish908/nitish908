'use strict';
// npm test — runs the CLI against the bundled mock Splunk. No real Splunk needed.
const { spawn, spawnSync } = require('child_process');
const path = require('path'), os = require('os'), fs = require('fs');
const root = path.join(__dirname, '..');
const cfg = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'speb-')), 'config.json');
const env = { ...process.env, SPLUNK_EB_CONFIG: cfg };
const cli = (...a) => spawnSync('node', [path.join(root, 'bin/splunk-eb.js'), ...a], { env, encoding: 'utf8', input: a.includes('-') ? 'x' : undefined });
let fail = 0;
const ok = (c, m) => { console.log(`${c ? 'PASS' : 'FAIL'}  ${m}`); if (!c) fail++; };

const mock = spawn('node', [path.join(__dirname, 'mock-splunk.js'), '18099'], { stdio: 'ignore' });
setTimeout(async () => {
  try {
    const U = 'http://127.0.0.1:18099';
    cli('config', 'set', 'splunkUrl', U); cli('config', 'set', 'hecUrl', U);
    cli('config', 'set', 'splunkToken', 'rest-token-123'); cli('config', 'set', 'hecToken', 'hec-token-456');
    ok(cli('test', '--hec').status === 0, 'test --hec succeeds with valid tokens');
    ok(cli('types', 'enable', 'category:Linux').stdout.includes('3 of 42'), 'types enable category:Linux selects 3');
    const r = cli('run', '--eps', '100', '--duration', '2s', '--quiet');
    ok(r.status === 0 && /\b2\d\d events sent/.test(r.stderr), `run sends ~200 events in 2s (${(r.stderr.match(/(\d+) events sent/) || [])[1]})`);
    ok(cli('run', '--types', 'cisco_asa', '--count', '5', '--dry-run', '--quiet').stdout.trim().split('\n').length === 5, 'dry-run prints exactly --count events');
    cli('config', 'set', 'hecToken', 'wrong');
    ok(cli('run', '--types', 'cisco_asa', '--count', '3', '--quiet').status === 1, 'bad HEC token -> exit 1');
    ok(cli('run', '--types', 'nope', '--dry-run').status === 2, 'unknown log type -> exit 2');
    const s = await new Promise((resolve, reject) => {
      require('http').get(U + '/__stats', (res) => {
        let b = ''; res.on('data', (c) => { b += c; }); res.on('end', () => resolve(JSON.parse(b)));
      }).on('error', reject);
    });
    ok(s.events >= 190 && s.byIndex.linux === s.events, 'server saw events routed to the "linux" index');
  } finally { mock.kill(); console.log(fail ? `\n${fail} FAILED` : '\nall passed'); process.exit(fail ? 1 : 0); }
}, 800);
