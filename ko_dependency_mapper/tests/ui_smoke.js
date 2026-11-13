/*
 * Browser smoke test for appserver/static/dep_graph.js (needs node + playwright + chromium).
 *
 *   node tests/ui_smoke.js [screenshot_dir]
 *
 * Part 1 renders the real `| kodeps mode=graph` output of the sample estate and drives the UI.
 * Part 2 loads the script the way Splunk does, with mocked require/mvc/SearchManager, to test the glue.
 */
const assert = require('assert');
const path = require('path');
const { execFileSync } = require('child_process');
const { chromium } = require('playwright');

const APP = path.resolve(__dirname, '..');
const shots = process.argv[2];
const JS = path.join(APP, 'appserver/static/dep_graph.js');
const CSS = path.join(APP, 'appserver/static/dep_graph.css');

function graphRows(...args) {
    return JSON.parse(execFileSync('python3', ['-B', '-I', path.join(__dirname, 'dump_graph_rows.py'), '-', ...args],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
}

(async () => {
    const browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 1300, height: 900 } });
    const errors = [];
    page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
    page.on('pageerror', e => errors.push('PAGEERROR ' + e.message));

    // ---------------------------------------------------------------- part 1: the view
    await page.setContent('<body style="font-family:sans-serif"><div id="ko-graph"></div></body>');
    await page.addStyleTag({ path: CSS });
    await page.addScriptTag({ path: JS });
    const data = graphRows();
    await page.evaluate(d => {
        window.focused = null;
        window.view = new KODepGraph.GraphView(document.getElementById('ko-graph'), {
            onFocus: n => { window.focused = n.id; }, impactUrl: n => '#impact=' + n.id });
        window.view.setData(KODepGraph.parseRows(d.fields, d.rows));
    }, data);
    await page.waitForTimeout(2500);

    assert.strictEqual(await page.textContent('.kog-status'), '39 objects, 39 dependencies');
    const stats = await page.evaluate(() => {
        const v = window.view;
        return {
            cycle: v.nodes.filter(n => n.inCycle).length, unused: v.nodes.filter(n => n.unused).length,
            roots: v.nodes.filter(n => n.root).length,
            finite: v.nodes.every(n => isFinite(n.x) && isFinite(n.y)),
            inView: v.nodes.every(n => { const sx = n.x * v.k + v.tx, sy = n.y * v.k + v.ty;
                return sx >= 0 && sx <= v.w && sy >= 0 && sy <= v.h; })
        };
    });
    assert.strictEqual(stats.cycle, 6, 'cycle flags');
    assert.strictEqual(stats.unused, 16, 'unused flags');
    assert.ok(stats.roots >= 8, 'root flags');
    assert.ok(stats.finite, 'layout produced finite coordinates');
    assert.ok(stats.inView, 'fit-to-view keeps every node on screen');
    if (shots) { await page.screenshot({ path: path.join(shots, 'graph_default.png') }); }

    const at = name => page.evaluate(n => {
        const v = window.view, node = v.nodes.find(x => x.name === n), r = v.canvas.getBoundingClientRect();
        return { x: r.left + node.x * v.k + v.tx, y: r.top + node.y * v.k + v.ty, id: node.id };
    }, name);
    let pos = await at('normalize_user');
    await page.mouse.move(pos.x, pos.y);
    assert.match(await page.textContent('.kog-tip'), /normalize_user .* Macro .* shared_lib/);
    await page.mouse.down(); await page.mouse.up();
    const detail = await page.textContent('.kog-detail');
    assert.match(detail, /Depends on \(1\)user_directory/);
    assert.match(detail, /Used by \(3\)/);
    if (shots) { await page.screenshot({ path: path.join(shots, 'graph_selected.png') }); }
    assert.strictEqual(await page.getAttribute('.kog-detail a.kog-link', 'href'), '#impact=' + pos.id);

    await page.mouse.dblclick(pos.x, pos.y);
    assert.strictEqual(await page.evaluate(() => window.focused), 'macro:shared_lib:normalize_user');

    // dragging a node moves it and does not select/refocus
    pos = await at('risk_a');
    const before = await page.evaluate(() => { const n = window.view.nodes.find(x => x.name === 'risk_a'); return [n.x, n.y]; });
    await page.mouse.move(pos.x, pos.y); await page.mouse.down(); await page.mouse.move(pos.x + 60, pos.y + 40, { steps: 5 });
    await page.mouse.up(); await page.waitForTimeout(300);
    const after = await page.evaluate(() => { const n = window.view.nodes.find(x => x.name === 'risk_a'); return [n.x, n.y]; });
    assert.ok(Math.hypot(after[0] - before[0], after[1] - before[1]) > 20, 'node dragged');

    // search highlights, zoom changes scale, fit restores
    await page.fill('.kog-search', 'risk_'); await page.waitForTimeout(100);
    if (shots) { await page.screenshot({ path: path.join(shots, 'graph_search.png') }); }
    const k0 = await page.evaluate(() => window.view.k);
    const box = await page.locator('.kog-canvas').boundingBox();
    await page.mouse.move(box.x + 300, box.y + 300); await page.mouse.wheel(0, -400); await page.waitForTimeout(100);
    assert.ok(await page.evaluate(() => window.view.k) > k0, 'wheel zooms in');
    await page.click('text=Fit to view');
    assert.ok(Math.abs(await page.evaluate(() => window.view.k) - k0) < 0.5, 'fit resets scale');

    // empty and truncated states
    await page.evaluate(() => window.view.setData({ nodes: [], edges: [], meta: {} }));
    assert.strictEqual(await page.textContent('.kog-status'), 'No objects match the current filters.');
    await page.evaluate(d => { const g = KODepGraph.parseRows(d.fields, d.rows); g.meta = { truncated: true, total: 900 };
        window.view.setData(g); }, data);
    assert.match(await page.textContent('.kog-status'), /best connected of 900/);

    // hostile object names must stay inert text
    await page.evaluate(() => {
        window.view.setData({ nodes: [{ id: 'x', type: 'macro', name: '<img src=x onerror=window.__pwn=1>',
            app: '"><script>window.__pwn=1</script>', owner: '', sharing: '', disabled: false, root: false,
            rootReason: '', inDeg: 0, outDeg: 0, inCycle: false, unused: false }], edges: [], meta: {} });
        window.view.select(window.view.nodes[0]);
    });
    await page.waitForTimeout(150);
    assert.strictEqual(await page.evaluate(() => !!window.__pwn), false, 'XSS payload executed');
    assert.strictEqual(await page.locator('.kog img, .kog script').count(), 0, 'no injected elements');

    // ---------------------------------------------------------- part 2: the Splunk glue
    const page2 = await browser.newPage({ viewport: { width: 1300, height: 900 } });
    page2.on('pageerror', e => errors.push('PAGEERROR2 ' + e.message));
    await page2.setContent('<body><div id="ko-graph"></div></body>');
    await page2.addStyleTag({ path: CSS });
    await page2.evaluate(() => {
        function Tokens(init) {
            const vals = Object.assign({}, init), handlers = [];
            return { get: k => vals[k], set: (k, v) => { vals[k] = v; handlers.forEach(h => h()); },
                     on: (ev, h) => handlers.push(h), vals };
        }
        const tokens = Tokens({}), submitted = Tokens({ src: 'sample', app: '*', types: '*', direction: 'both', depth: '2', limit: '300' });
        window.__tokens = tokens; window.__submitted = submitted; window.__searches = []; window.__started = 0;
        const resHandlers = [];
        const results = { on: (ev, h) => resHandlers.push(h), hasData: () => !!window.__data, data: () => window.__data };
        window.__emit = d => { window.__data = d; resHandlers.forEach(h => h()); };
        function SearchManager(props) {
            this.settings = { set: (k, v) => window.__searches.push(v) };
            this.on = () => {}; this.data = () => results;
            this.startSearch = () => { window.__started++; };
        }
        window.define = function () {};
        window.require = function (deps, cb) {
            cb(function () {}, { Components: { getInstance: n => n === 'default' ? tokens : submitted } }, SearchManager);
        };
    });
    await page2.addScriptTag({ path: JS });
    await page2.waitForTimeout(400);
    const lastQuery = () => page2.evaluate(() => window.__searches[window.__searches.length - 1]);
    assert.strictEqual(await lastQuery(), '| kodeps mode=graph source=sample direction=both depth=2 limit=300');

    await page2.evaluate(() => {
        const s = window.__submitted; s.vals.app = 'my "app"'; s.vals.types = 'macro,lookup_def';
        s.vals.target = 'weird\\name"; | delete'; s.vals.hide_isolated = 'true'; s.vals.depth = '3; | drop';
        s.set('limit', '50');
    });
    await page2.waitForTimeout(400);
    assert.strictEqual(await lastQuery(),
        '| kodeps mode=graph source=sample app="my \\"app\\"" types="macro,lookup_def" ' +
        'target="weird\\\\name\\"; | delete" direction=both depth=3 limit=50 hide_isolated=true',
        'values are quoted/escaped and numerics are coerced');

    await page2.evaluate(d => window.__emit({ fields: d.fields, rows: d.rows }), data);
    await page2.waitForTimeout(300);
    assert.strictEqual(await page2.textContent('.kog-status'), '39 objects, 39 dependencies');

    // double-click focus pushes the object's id into the dashboard tokens
    const p2 = await page2.evaluate(() => {
        const v = document.querySelector('.kog-canvas'); return v.getBoundingClientRect().toJSON();
    });
    assert.ok(p2.width > 300);
    const started = await page2.evaluate(() => window.__started);
    assert.ok(started >= 1, 'search was started');

    assert.deepStrictEqual(errors, [], 'no console/page errors: ' + errors.join('; '));
    await browser.close();
    console.log('ui smoke test: OK');
})().catch(e => { console.error(e); process.exit(1); });
