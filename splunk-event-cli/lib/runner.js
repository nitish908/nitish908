'use strict';
const { CATALOG, TEMPLATES, randomHost, timestamp } = require('./generators');
const INV = require('./inventory');
const { sendHec } = require('./splunk');

const TICK_MS = 100;           // generation granularity
const BATCH = 1000;            // max events per HEC POST
const MAX_QUEUE = 200000;      // drop oldest beyond this (backpressure guard)

// The HEC "host" is the host named inside the event (ComputerName / syslog host), so host == the asset in the log text.
function hostOf(event) {
  if (typeof event === 'string') {
    const m = event.match(/ComputerName=(\S+)/) || event.match(/"ComputerName":"([^"]+)"/) || event.match(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(?:\.\d+)? (\S+) /);
    if (m && INV.host(m[1])) return INV.host(m[1]).nt_host;
  }
  return randomHost();
}

function makeEvent(entry, indexOverride) {
  const gen = TEMPLATES[entry.sourcetype];
  const event = gen ? gen() : `${timestamp()} synthetic event from ${entry.name}`;
  return { index: indexOverride || entry.index, sourcetype: entry.sourcetype, host: hostOf(event), source: entry.name, event };
}

// Same round-robin-over-selected-types idea as the GUI's generator (t8),
// but with a real, honoured events-per-second rate.
async function run({ cfg, entries, eps, durationMs, maxCount, indexOverride, dryRun, quiet, onLine }) {
  const start = Date.now();
  const stats = { generated: 0, sent: 0, failedEvents: 0, errors: 0, dropped: 0, consecutiveErrors: 0, lastError: '' };
  const queue = [];
  let carry = 0, rr = 0, stopping = false, stopReason = '';
  let sentThisSec = 0, lastPrint = Date.now(), lastErrShown = '';

  const stop = (why) => { if (!stopping) { stopping = true; stopReason = why; } };
  const onSig = () => stop('interrupted');
  process.on('SIGINT', onSig);
  process.on('SIGTERM', onSig);

  const gen = setInterval(() => {
    if (stopping) return;
    carry += eps * (TICK_MS / 1000);
    let k = Math.floor(carry);
    carry -= k;
    if (maxCount != null) k = Math.min(k, maxCount - stats.generated);
    for (let i = 0; i < k; i++) {
      queue.push(makeEvent(entries[rr++ % entries.length], indexOverride));
      stats.generated++;
    }
    if (queue.length > MAX_QUEUE) {
      const drop = queue.length - MAX_QUEUE;
      queue.splice(0, drop);
      stats.dropped += drop;
    }
    if (maxCount != null && stats.generated >= maxCount) stop('count reached');
    if (durationMs != null && Date.now() - start >= durationMs) stop('duration elapsed');
  }, TICK_MS);

  const log = (msg) => { if (!quiet) (onLine || console.error)(msg); };

  const printStats = (final) => {
    const now = Date.now();
    if (!final && now - lastPrint < 1000) return;
    const secs = Math.max((now - lastPrint) / 1000, 0.001);
    const rate = (sentThisSec / secs).toFixed(1);
    sentThisSec = 0; lastPrint = now;
    const t = new Date().toTimeString().slice(0, 8);
    log(`[${t}] ${dryRun ? 'printed' : 'sent'}=${stats.sent} eps=${rate} queue=${queue.length} errors=${stats.errors}` +
        (stats.dropped ? ` dropped=${stats.dropped}` : ''));
  };

  while (true) {
    if (queue.length === 0) {
      if (stopping) break;
      await new Promise((r) => setTimeout(r, 20));
      printStats(false);
      continue;
    }
    const batch = queue.splice(0, BATCH);
    if (dryRun) {
      process.stdout.write(batch.map((e) => JSON.stringify(e)).join('\n') + '\n');
      stats.sent += batch.length; sentThisSec += batch.length;
    } else {
      try {
        await sendHec(cfg, batch);
        stats.sent += batch.length; sentThisSec += batch.length;
        stats.consecutiveErrors = 0;
      } catch (e) {
        stats.errors++; stats.consecutiveErrors++; stats.failedEvents += batch.length;
        stats.lastError = e.message;
        if (e.message !== lastErrShown) { (onLine || console.error)(`  ! ${e.message}`); lastErrShown = e.message; }
        if (stats.consecutiveErrors >= 10) { stop('too many consecutive HEC errors'); queue.length = 0; }
        await new Promise((r) => setTimeout(r, 500));
      }
    }
    printStats(false);
  }

  clearInterval(gen);
  process.off('SIGINT', onSig);
  process.off('SIGTERM', onSig);
  printStats(true);
  stats.elapsedSec = (Date.now() - start) / 1000;
  stats.stopReason = stopReason || 'done';
  return stats;
}

module.exports = { run, makeEvent, CATALOG };
