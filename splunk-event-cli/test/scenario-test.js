'use strict';
// Checks every scenario: known sourcetypes, valid JSON where JSON is expected, no future timestamps,
// log-text time == HEC time, the story is correlated (same attacker IP across sourcetypes), --index override.
const assert = require('assert');
const { CATALOG } = require('../lib/generators');
const SC = require('../lib/scenarios');
const known = new Set(CATALOG.map((e) => e.sourcetype));
const now = Date.now();
for (const n of SC.names()) {
  const { events, ctx, scenario } = SC.build(n, { seed: 42, endMs: now });
  assert(events.length >= 4, `${n}: too few events (${events.length})`);
  const types = new Set();
  for (const e of events) {
    assert(known.has(e.sourcetype), `${n}: unknown sourcetype ${e.sourcetype}`);
    assert(e.time * 1000 <= now + 1000, `${n}: event in the future`);
    types.add(e.sourcetype);
    if (e.event.startsWith('{')) JSON.parse(e.event);
    const m = e.event.match(/^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)/);
    if (m) assert(Math.abs(Date.parse(m[1].replace(' ', 'T') + 'Z') / 1000 - e.time) < 1.5, `${n}: text/HEC time differ`);
  }
  assert(types.size >= 2 || ['ssh_bruteforce', 'web_attack_webshell', 'dns_tunneling', 'pass_the_hash_lateral', 's3_public_exposure', 'k8s_privileged_pod', 'dcsync'].includes(n), `${n}: only one sourcetype`);
  const pivot = scenario.pivot ? scenario.pivot(ctx) : ctx.attacker;
  const withAttacker = new Set(events.filter((e) => e.event.includes(pivot) || e.host === pivot).map((e) => e.sourcetype));
  const single = ['pass_the_hash_lateral'].includes(n);   // pivot (source IP) only appears in the Security logons; System/PsExec events are on the targets
  assert(withAttacker.size >= (single ? 1 : Math.min(2, types.size)), `${n}: pivot value only appears in ${withAttacker.size} sourcetype(s) - story not correlated`);
  assert(scenario.detect.length >= 1, `${n}: no detection SPL`);
  const o = SC.build(n, { seed: 42, endMs: now, index: 'main' });
  assert(o.events.every((e) => e.index === 'main'), `${n}: index override ignored`);
  const again = SC.build(n, { seed: 42, endMs: now });
  assert.strictEqual(again.ctx.attacker, ctx.attacker, `${n}: seed not deterministic`);
  console.log(`PASS  ${n.padEnd(28)} ${String(events.length).padStart(4)} events, ${types.size} sourcetypes, attacker in ${withAttacker.size}`);
}
// inventory consistency: every internal user / host a scenario emits must exist in the inventory (so ES enrichment matches)
const INV = require('../lib/inventory');
const hostsOk = new Set(INV.assets.map((a) => a.nt_host.toLowerCase()));
for (const n of SC.names()) {
  const { events, ctx } = SC.build(n, { seed: 9, endMs: now, risk: true });
  for (const e of events) {
    if (e.sourcetype === 'stash') { assert(/risk_object="[^"]+"/.test(e.event) && /risk_score="\d+"/.test(e.event), `${n}: malformed risk event`); continue; }
    if (['okta', 'o365', 'azure-ad', 'cloudtrail', 'es-sh01'].includes(e.host)) continue;
    assert(hostsOk.has(e.host.toLowerCase()), `${n}: host ${e.host} is not in the inventory`);
  }
  assert(INV.byUser[ctx.user], `${n}: user ${ctx.user} not in the inventory`);
  assert(events.some((e) => e.sourcetype === 'stash'), `${n}: no risk events with risk:true`);
}
console.log('PASS  all scenario hosts/users exist in the inventory; risk events well-formed');
// ueba
const U = require('../lib/ueba');
const u = U.build({ days: 10, users: 12, anomalies: 4, seed: 3, endMs: now });
assert(u.events.length > 1000 && u.truth.length === 4, 'ueba: expected baseline events and 4 anomalies');
assert(u.events.every((e) => e.time * 1000 <= now + 1000), 'ueba: future events');
for (const e of u.events) if (e.event.startsWith('{')) JSON.parse(e.event);
console.log(`PASS  ueba: ${u.events.length} events for ${u.users.length} users, truth=${u.truth.map((t) => t.user).join(',')}`);
console.log('\nall scenario tests passed');

// constant cast: normal generator output only references inventory users/hosts
(() => {
  const INV = require('../lib/inventory'); const { makeEvent, CATALOG } = require('../lib/runner');
  const hosts = new Set(INV.assets.map((a) => a.nt_host.toLowerCase())); let bad = 0, n = 0;
  for (let k = 0; k < 400; k++) {
    const e = makeEvent(CATALOG[k % CATALOG.length]); n++;
    if (!hosts.has(String(e.host).toLowerCase()) && /^(WKS|WIN)-/i.test(String(e.host))) bad++;
  }
  if (bad) { console.error(`FAIL constant cast: ${bad}/${n} events with unknown inventory host`); process.exit(1); }
  console.log('PASS constant cast: generator hosts come from inventory');
})();
