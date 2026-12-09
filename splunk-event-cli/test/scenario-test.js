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
  assert(events.length >= 40, `${n}: too few events (${events.length})`);
  const types = new Set();
  for (const e of events) {
    assert(known.has(e.sourcetype), `${n}: unknown sourcetype ${e.sourcetype}`);
    assert(e.time * 1000 <= now + 1000, `${n}: event in the future`);
    types.add(e.sourcetype);
    if (e.event.startsWith('{')) JSON.parse(e.event);
    const m = e.event.match(/^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)/);
    if (m) assert(Math.abs(Date.parse(m[1].replace(' ', 'T') + 'Z') / 1000 - e.time) < 1.5, `${n}: text/HEC time differ`);
  }
  assert(types.size >= 2 || n === 'ssh_bruteforce' || n === 'web_attack_webshell', `${n}: only one sourcetype`);
  const pivot = scenario.pivot ? scenario.pivot(ctx) : ctx.attacker;
  const withAttacker = new Set(events.filter((e) => e.event.includes(pivot) || e.host === pivot).map((e) => e.sourcetype));
  assert(withAttacker.size >= 2, `${n}: pivot value only appears in ${withAttacker.size} sourcetype(s) - story not correlated`);
  assert(scenario.detect.length >= 1, `${n}: no detection SPL`);
  const o = SC.build(n, { seed: 42, endMs: now, index: 'main' });
  assert(o.events.every((e) => e.index === 'main'), `${n}: index override ignored`);
  const again = SC.build(n, { seed: 42, endMs: now });
  assert.strictEqual(again.ctx.attacker, ctx.attacker, `${n}: seed not deterministic`);
  console.log(`PASS  ${n.padEnd(28)} ${String(events.length).padStart(4)} events, ${types.size} sourcetypes, attacker in ${withAttacker.size}`);
}
console.log('\nall scenario tests passed');
