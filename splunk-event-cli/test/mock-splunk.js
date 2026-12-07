'use strict';
// Minimal fake Splunk for local testing: REST (:8089-style) and HEC (:8088-style) on one port.
//   node test/mock-splunk.js [port] [--reject-hec]
const http = require('http');
const port = Number(process.argv[2]) || 18088;
const rejectHec = process.argv.includes('--reject-hec');
const REST_TOKEN = 'rest-token-123', HEC_TOKEN = 'hec-token-456';
const stats = { posts: 0, events: 0, badAuth: 0, bytes: 0, byIndex: {} };

http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const body = Buffer.concat(chunks).toString();
    const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (req.url === '/__stats') return send(200, stats);
    if (req.method === 'GET' && req.url === '/services/server/info?output_mode=json') {
      if (req.headers.authorization !== `Bearer ${REST_TOKEN}`) return send(401, { messages: [{ type: 'WARN', text: 'call not properly authenticated' }] });
      return send(200, { entry: [{ content: { serverName: 'mock-splunk', version: '9.9.9', build: 'abc', os_name: 'Linux' } }] });
    }
    if (req.method === 'GET' && req.url === '/services/collector/health') return send(200, { text: 'HEC is healthy', code: 17 });
    if (req.method === 'POST' && req.url === '/services/collector/event') {
      if (rejectHec) return send(403, { text: 'Token disabled', code: 1 });
      if (req.headers.authorization !== `Splunk ${HEC_TOKEN}`) { stats.badAuth++; return send(403, { text: 'Invalid token', code: 4 }); }
      const lines = body.split('\n').filter(Boolean);
      for (const l of lines) {
        const e = JSON.parse(l);
        for (const k of ['index', 'sourcetype', 'host', 'source', 'event']) if (e[k] === undefined) return send(400, { text: `missing ${k}`, code: 12 });
        stats.byIndex[e.index] = (stats.byIndex[e.index] || 0) + 1;
      }
      stats.posts++; stats.events += lines.length; stats.bytes += body.length;
      return send(200, { text: 'Success', code: 0 });
    }
    send(404, { text: 'not found' });
  });
}).listen(port, () => console.error(`mock splunk on :${port}`));
