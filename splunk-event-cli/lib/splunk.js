'use strict';
const http = require('http');
const https = require('https');

const TIMEOUT_MS = 10000;

function request(urlStr, { method = 'GET', headers = {}, body, verifySsl = false, timeout = TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(urlStr); } catch { return reject(new Error(`Invalid URL: ${urlStr}`)); }
    const lib = u.protocol === 'https:' ? https : http;
    const opts = { method, headers: { ...headers }, timeout };
    if (u.protocol === 'https:') opts.agent = new https.Agent({ rejectUnauthorized: !!verifySsl, keepAlive: true });
    if (body !== undefined) opts.headers['Content-Length'] = Buffer.byteLength(body);
    const req = lib.request(u, opts, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('timeout', () => req.destroy(new Error(`timed out after ${timeout / 1000}s`)));
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

// Equivalent of the app's `test_splunk_connection` command:
// GET {splunkUrl}/services/server/info?output_mode=json with a Bearer token.
async function testConnection({ splunkUrl, splunkToken, verifySsl }) {
  const url = `${splunkUrl.replace(/\/+$/, '')}/services/server/info?output_mode=json`;
  const res = await request(url, {
    headers: { Authorization: `Bearer ${splunkToken}` },
    verifySsl,
  });
  if (res.status !== 200) {
    throw new Error(`HTTP ${res.status}: ${res.body.slice(0, 300)}`);
  }
  let info = {};
  try {
    const parsed = JSON.parse(res.body);
    const c = (parsed.entry && parsed.entry[0] && parsed.entry[0].content) || {};
    info = { serverName: c.serverName, version: c.version, build: c.build, os: c.os_name };
  } catch { /* body shape is informational only */ }
  return info;
}

// Extra over the GUI: HEC health endpoint (no token needed on most versions).
async function hecHealth({ hecUrl, hecToken, verifySsl }) {
  const url = `${hecUrl.replace(/\/+$/, '')}/services/collector/health`;
  const res = await request(url, { headers: { Authorization: `Splunk ${hecToken}` }, verifySsl });
  return { status: res.status, body: res.body.trim().slice(0, 200) };
}

// Equivalent of `send_hec_events`: POST {hecUrl}/services/collector/event,
// "Authorization: Splunk <token>", body = concatenated JSON event objects.
async function sendHec({ hecUrl, hecToken, verifySsl }, events) {
  const url = `${hecUrl.replace(/\/+$/, '')}/services/collector/event`;
  const body = events
    .map((e) => JSON.stringify(e.time ? { time: e.time, index: e.index, sourcetype: e.sourcetype, host: e.host, source: e.source, event: e.event } : { index: e.index, sourcetype: e.sourcetype, host: e.host, source: e.source, event: e.event }))
    .join('\n');
  let res;
  try {
    res = await request(url, {
      method: 'POST',
      headers: { Authorization: `Splunk ${hecToken}`, 'Content-Type': 'application/json' },
      body,
      verifySsl,
    });
  } catch (e) {
    throw new Error(`HEC send failed: ${e.message}`);
  }
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`HEC error ${res.status}: ${res.body.slice(0, 300)}`);
  }
  return res.body;
}

module.exports = { request, testConnection, hecHealth, sendHec };
