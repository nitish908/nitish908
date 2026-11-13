/*
 * Knowledge Object Dependency Mapper - interactive dependency graph.
 *
 * Dependency-free: canvas rendering + a small force-directed layout. The first part
 * (KODepGraph) knows nothing about Splunk and is unit-testable in a plain browser;
 * the Splunk glue at the bottom wires it to dashboard tokens and `| kodeps mode=graph`.
 *
 * Security note: object names come from user-authored Splunk content, so every piece
 * of data reaches the DOM through textContent / setAttribute, never innerHTML.
 */
(function (global) {
    'use strict';

    var TYPES = {
        savedsearch: { label: 'Saved search', color: '#2563eb' },
        dashboard: { label: 'Dashboard', color: '#7c3aed' },
        macro: { label: 'Macro', color: '#d97706' },
        lookup_def: { label: 'Lookup definition', color: '#059669' },
        lookup_file: { label: 'Lookup file', color: '#65a30d' },
        kvstore: { label: 'KV store collection', color: '#0891b2' },
        eventtype: { label: 'Event type', color: '#db2777' },
        datamodel: { label: 'Data model', color: '#475569' }
    };
    var RED = '#dc2626';

    function el(tag, cls, text) {
        var e = document.createElement(tag);
        if (cls) { e.className = cls; }
        if (text !== undefined && text !== null) { e.textContent = text; }
        return e;
    }

    function isDark() {
        try {
            var m = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(getComputedStyle(document.body).backgroundColor);
            if (!m) { return false; }
            return (0.299 * m[1] + 0.587 * m[2] + 0.114 * m[3]) < 128;
        } catch (e) { return false; }
    }

    // Deterministic PRNG so the same data always lays out the same way.
    function rng(seed) {
        return function () {
            seed |= 0; seed = seed + 0x6D2B79F5 | 0;
            var t = Math.imul(seed ^ seed >>> 15, 1 | seed);
            t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
            return ((t ^ t >>> 14) >>> 0) / 4294967296;
        };
    }

    /** rows from `| kodeps mode=graph` (json_rows) -> {nodes, edges, meta} */
    function parseRows(fields, rows) {
        var ix = {};
        fields.forEach(function (f, i) { ix[f] = i; });
        function g(r, f) { var v = r[ix[f]]; return v === undefined || v === null ? '' : v; }
        var nodes = [], edges = [], meta = { truncated: false, total: 0 };
        rows.forEach(function (r) {
            var kind = g(r, 'row_kind');
            if (kind === 'meta') {
                meta.truncated = g(r, 'truncated') === '1';
                meta.total = parseInt(g(r, 'total_candidates'), 10) || 0;
            } else if (kind === 'node') {
                nodes.push({
                    id: g(r, 'id'), type: g(r, 'type'), name: g(r, 'name'), app: g(r, 'app'),
                    owner: g(r, 'owner'), sharing: g(r, 'sharing'),
                    disabled: g(r, 'disabled') === '1', root: g(r, 'root') === '1',
                    rootReason: g(r, 'root_reason'), inDeg: parseInt(g(r, 'in_degree'), 10) || 0,
                    outDeg: parseInt(g(r, 'out_degree'), 10) || 0,
                    inCycle: g(r, 'in_cycle') === '1', unused: g(r, 'unused') === '1'
                });
            } else if (kind === 'edge') {
                edges.push({
                    src: g(r, 'src'), dst: g(r, 'dst'), rel: g(r, 'relationship'),
                    detail: g(r, 'detail'), cross: g(r, 'cross_app') === '1'
                });
            }
        });
        return { nodes: nodes, edges: edges, meta: meta };
    }

    function GraphView(root, opts) {
        this.opts = opts || {};
        this.root = root;
        this.nodes = []; this.edges = []; this.byId = {};
        this.adjOut = {}; this.adjIn = {};
        this.k = 1; this.tx = 0; this.ty = 0;
        this.selected = null; this.hover = null; this.query = '';
        this.alpha = 0; this.raf = 0; this.dragNode = null; this.panning = null;
        this._build();
    }

    GraphView.prototype._build = function () {
        var self = this, root = this.root;
        root.textContent = '';
        root.classList.add('kog');
        var bar = el('div', 'kog-bar');
        this.search = el('input', 'kog-search');
        this.search.type = 'search';
        this.search.placeholder = 'Highlight by name...';
        this.search.setAttribute('aria-label', 'Highlight objects by name');
        this.status = el('span', 'kog-status', 'Loading...');
        this.status.setAttribute('role', 'status');
        var fit = el('button', 'kog-btn', 'Fit to view');
        var relayout = el('button', 'kog-btn', 'Re-layout');
        fit.type = relayout.type = 'button';
        bar.appendChild(this.search); bar.appendChild(fit); bar.appendChild(relayout); bar.appendChild(this.status);
        var main = el('div', 'kog-main');
        this.wrap = el('div', 'kog-canvaswrap');
        this.canvas = el('canvas', 'kog-canvas');
        this.canvas.setAttribute('role', 'img');
        this.canvas.setAttribute('aria-label', 'Dependency graph. Use the object list below for a text version.');
        this.tip = el('div', 'kog-tip');
        this.tip.style.display = 'none';
        this.wrap.appendChild(this.canvas); this.wrap.appendChild(this.tip);
        this.side = el('aside', 'kog-side');
        main.appendChild(this.wrap); main.appendChild(this.side);
        this.listBox = el('details', 'kog-list');
        this.listBox.appendChild(el('summary', null, 'Text view: dependencies shown in the graph'));
        this.listBody = el('div', 'kog-list-body');
        this.listBox.appendChild(this.listBody);
        root.appendChild(bar); root.appendChild(main); root.appendChild(this.listBox);
        this.ctx = this.canvas.getContext('2d');
        this._legend();
        this._detail(null);

        fit.addEventListener('click', function () { self.fit(); });
        relayout.addEventListener('click', function () { self.layout(true); });
        this.search.addEventListener('input', function () {
            self.query = self.search.value.trim().toLowerCase(); self.draw();
        });
        this._events();
        this._resize();
        if (typeof ResizeObserver !== 'undefined') {
            new ResizeObserver(function () { self._resize(); }).observe(this.wrap);
        } else {
            global.addEventListener('resize', function () { self._resize(); });
        }
    };

    GraphView.prototype._legend = function () {
        var box = el('div', 'kog-legend');
        box.appendChild(el('h4', null, 'Legend'));
        Object.keys(TYPES).forEach(function (t) {
            var row = el('div', 'kog-leg-row');
            var sw = el('span', 'kog-swatch'); sw.style.background = TYPES[t].color;
            row.appendChild(sw); row.appendChild(el('span', null, TYPES[t].label));
            box.appendChild(row);
        });
        var marks = [
            ['kog-mark kog-mark-root', 'Square: live entry point (dashboard, scheduled search, ...)'],
            ['kog-mark kog-mark-cycle', 'Red ring: part of a circular dependency'],
            ['kog-mark kog-mark-unused', 'Dashed grey ring: unused candidate']
        ];
        marks.forEach(function (m) {
            var row = el('div', 'kog-leg-row');
            row.appendChild(el('span', m[0])); row.appendChild(el('span', null, m[1]));
            box.appendChild(row);
        });
        box.appendChild(el('div', 'kog-leg-note', 'Arrows point from an object to what it depends on.'));
        this.side.appendChild(box);
        this.detailBox = el('div', 'kog-detail');
        this.side.appendChild(this.detailBox);
    };

    GraphView.prototype._resize = function () {
        var w = Math.max(320, this.wrap.clientWidth || 800), h = 600;
        var dpr = global.devicePixelRatio || 1;
        this.dpr = dpr; this.w = w; this.h = h;
        this.canvas.width = Math.round(w * dpr); this.canvas.height = Math.round(h * dpr);
        this.canvas.style.width = w + 'px'; this.canvas.style.height = h + 'px';
        this.draw();
    };

    GraphView.prototype.setMessage = function (msg) { this.status.textContent = msg; };

    GraphView.prototype.setData = function (data) {
        var self = this;
        this.nodes = data.nodes; this.edges = []; this.byId = {};
        this.adjOut = {}; this.adjIn = {}; this.selected = null; this.hover = null;
        this.nodes.forEach(function (n) {
            self.byId[n.id] = n; self.adjOut[n.id] = []; self.adjIn[n.id] = [];
            n.r = Math.min(18, 6 + Math.sqrt(n.inDeg) * 2.4);
        });
        data.edges.forEach(function (e) {
            if (self.byId[e.src] && self.byId[e.dst]) {
                var edge = { s: self.byId[e.src], t: self.byId[e.dst], rel: e.rel, detail: e.detail, cross: e.cross };
                self.edges.push(edge);
                self.adjOut[e.src].push(edge); self.adjIn[e.dst].push(edge);
            }
        });
        var msg = this.nodes.length + ' objects, ' + this.edges.length + ' dependencies';
        if (data.meta && data.meta.truncated) {
            msg += ' (showing the ' + this.nodes.length + ' best connected of ' + data.meta.total +
                '. Narrow with App, Types or a focus object)';
        }
        if (!this.nodes.length) { msg = 'No objects match the current filters.'; }
        this.status.textContent = msg;
        this._renderList();
        this._detail(null);
        this.layout(true);
    };

    GraphView.prototype._renderList = function () {
        var body = this.listBody;
        body.textContent = '';
        var shown = this.edges.slice(0, 300);
        if (!shown.length) { body.appendChild(el('p', null, 'No dependencies in view.')); return; }
        var ul = el('ul');
        shown.forEach(function (e) {
            ul.appendChild(el('li', null, e.s.name + ' (' + e.s.app + ')  ->  ' + e.t.name + ' (' + e.t.app + ')  [' + e.rel + ']'));
        });
        body.appendChild(ul);
        if (this.edges.length > shown.length) {
            body.appendChild(el('p', null, (this.edges.length - shown.length) + ' more not listed. Use the tables on the other dashboards.'));
        }
    };

    // ------------------------------------------------------------------ layout
    GraphView.prototype.layout = function (reset) {
        var nodes = this.nodes, n = nodes.length;
        if (reset) {
            var rand = rng(7), R = Math.sqrt(n) * 38 + 40;
            nodes.forEach(function (nd) {
                var a = rand() * Math.PI * 2, r = Math.sqrt(rand()) * R;
                nd.x = Math.cos(a) * r; nd.y = Math.sin(a) * r; nd.vx = 0; nd.vy = 0; nd.fixed = false;
            });
        }
        this.alpha = 1;
        this._ticks = 0;
        this._loop();
    };

    GraphView.prototype._step = function () {
        var nodes = this.nodes, edges = this.edges, n = nodes.length, a = this.alpha;
        var REP = 2600, LINK = 0.06, LEN = 85, GRAV = 0.015;
        var i, j, p, q, dx, dy, d2, d, f;
        for (i = 0; i < n; i++) {
            p = nodes[i];
            for (j = i + 1; j < n; j++) {
                q = nodes[j];
                dx = p.x - q.x; dy = p.y - q.y; d2 = dx * dx + dy * dy;
                if (d2 < 0.01) { dx = Math.random() - 0.5; dy = Math.random() - 0.5; d2 = 0.5; }
                if (d2 > 160000) { continue; }          // ignore pairs > 400px apart
                d = Math.sqrt(d2);
                f = REP * a / d2;
                if (f > 8) { f = 8; }
                dx = dx / d * f; dy = dy / d * f;
                p.vx += dx; p.vy += dy; q.vx -= dx; q.vy -= dy;
            }
        }
        for (i = 0; i < edges.length; i++) {
            p = edges[i].s; q = edges[i].t;
            if (p === q) { continue; }
            dx = q.x - p.x; dy = q.y - p.y; d = Math.sqrt(dx * dx + dy * dy) || 1;
            f = (d - LEN) * LINK * a;
            dx = dx / d * f; dy = dy / d * f;
            p.vx += dx; p.vy += dy; q.vx -= dx; q.vy -= dy;
        }
        for (i = 0; i < n; i++) {
            p = nodes[i];
            p.vx -= p.x * GRAV * a; p.vy -= p.y * GRAV * a;
            if (p.fixed) { p.vx = p.vy = 0; continue; }
            p.vx *= 0.82; p.vy *= 0.82;
            p.x += p.vx; p.y += p.vy;
        }
        this.alpha *= 0.985;
    };

    GraphView.prototype._loop = function () {
        var self = this;
        if (this.raf) { return; }
        function frame() {
            self.raf = 0;
            var steps = self.nodes.length > 250 ? 3 : 2;
            for (var s = 0; s < steps && self.alpha > 0.02; s++) { self._step(); self._ticks++; }
            if (self._ticks <= steps * 2 || self._ticks % 30 === 0) { self.fit(true); }
            self.draw();
            if (self.alpha > 0.02 || self.dragNode) {
                self.raf = global.requestAnimationFrame(frame);
            } else { self.fit(true); self.draw(); }
        }
        this.raf = global.requestAnimationFrame(frame);
    };

    GraphView.prototype.fit = function (quiet) {
        if (!this.nodes.length) { return; }
        var minx = Infinity, miny = Infinity, maxx = -Infinity, maxy = -Infinity;
        this.nodes.forEach(function (n) {
            minx = Math.min(minx, n.x - n.r); maxx = Math.max(maxx, n.x + n.r);
            miny = Math.min(miny, n.y - n.r); maxy = Math.max(maxy, n.y + n.r);
        });
        var pad = 50, bw = Math.max(1, maxx - minx), bh = Math.max(1, maxy - miny);
        var k = Math.min((this.w - 2 * pad) / bw, (this.h - 2 * pad) / bh, 2);
        this.k = k;
        this.tx = this.w / 2 - (minx + maxx) / 2 * k;
        this.ty = this.h / 2 - (miny + maxy) / 2 * k;
        if (!quiet) { this.draw(); }
    };

    // ---------------------------------------------------------------- drawing
    GraphView.prototype._isActive = function (n) {
        // Is node highlighted given selection / hover / search?
        var focus = this.selected || this.hover;
        if (this.query) {
            return n.name.toLowerCase().indexOf(this.query) >= 0 || n.app.toLowerCase().indexOf(this.query) >= 0;
        }
        if (!focus) { return true; }
        if (n === focus) { return true; }
        var i, out = this.adjOut[focus.id], inn = this.adjIn[focus.id];
        for (i = 0; i < out.length; i++) { if (out[i].t === n) { return true; } }
        for (i = 0; i < inn.length; i++) { if (inn[i].s === n) { return true; } }
        return false;
    };

    GraphView.prototype.draw = function () {
        var ctx = this.ctx, dark = isDark(), self = this;
        var bg = dark ? '#16181d' : '#ffffff', fg = dark ? '#e5e7eb' : '#1f2937';
        ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
        ctx.fillStyle = bg; ctx.fillRect(0, 0, this.w, this.h);
        ctx.setTransform(this.dpr * this.k, 0, 0, this.dpr * this.k, this.dpr * this.tx, this.dpr * this.ty);
        var focus = this.selected || this.hover;
        var hasFilter = !!(focus || this.query);

        this.edges.forEach(function (e) {
            var touch = focus && (e.s === focus || e.t === focus);
            var dim = hasFilter && !touch && !(self.query && self._isActive(e.s) && self._isActive(e.t));
            ctx.globalAlpha = dim ? 0.07 : (touch ? 0.95 : 0.45);
            ctx.strokeStyle = touch ? (e.s === focus ? '#2563eb' : '#ea580c') : (e.cross ? '#a16207' : (dark ? '#6b7280' : '#9ca3af'));
            ctx.lineWidth = (touch ? 2 : 1) / Math.max(self.k, 0.5);
            self._arrow(ctx, e);
        });
        ctx.globalAlpha = 1;

        this.nodes.forEach(function (n) {
            var active = self._isActive(n);
            ctx.globalAlpha = active ? 1 : 0.15;
            var color = (TYPES[n.type] || { color: '#6b7280' }).color;
            ctx.beginPath();
            if (n.root) {
                var s = n.r * 1.7, rr = 3;
                ctx.moveTo(n.x - s / 2 + rr, n.y - s / 2);
                ctx.arcTo(n.x + s / 2, n.y - s / 2, n.x + s / 2, n.y + s / 2, rr);
                ctx.arcTo(n.x + s / 2, n.y + s / 2, n.x - s / 2, n.y + s / 2, rr);
                ctx.arcTo(n.x - s / 2, n.y + s / 2, n.x - s / 2, n.y - s / 2, rr);
                ctx.arcTo(n.x - s / 2, n.y - s / 2, n.x + s / 2, n.y - s / 2, rr);
            } else {
                ctx.arc(n.x, n.y, n.r, 0, Math.PI * 2);
            }
            ctx.fillStyle = color; ctx.fill();
            if (n.disabled) { ctx.globalAlpha *= 0.55; }
            ctx.lineWidth = 1.5 / Math.max(self.k, 0.5);
            ctx.strokeStyle = dark ? '#0b0d10' : '#ffffff'; ctx.stroke();
            ctx.globalAlpha = active ? 1 : 0.15;
            if (n.inCycle || n.unused || n === self.selected) {
                ctx.beginPath();
                var rad = (n.root ? n.r * 1.2 : n.r) + 4;
                ctx.arc(n.x, n.y, rad, 0, Math.PI * 2);
                if (n.inCycle) { ctx.strokeStyle = RED; ctx.lineWidth = 3 / Math.max(self.k, 0.5); ctx.setLineDash([]); }
                else if (n.unused) { ctx.strokeStyle = '#9ca3af'; ctx.lineWidth = 2 / Math.max(self.k, 0.5); ctx.setLineDash([4, 3]); }
                else { ctx.strokeStyle = fg; ctx.lineWidth = 2 / Math.max(self.k, 0.5); }
                ctx.stroke(); ctx.setLineDash([]);
                if (n === self.selected && (n.inCycle || n.unused)) {
                    ctx.beginPath(); ctx.arc(n.x, n.y, rad + 4, 0, Math.PI * 2);
                    ctx.strokeStyle = fg; ctx.lineWidth = 1.5 / Math.max(self.k, 0.5); ctx.stroke();
                }
            }
        });
        ctx.globalAlpha = 1;

        // Labels in screen space so they stay legible at any zoom.
        ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
        ctx.font = '11px sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'top';
        var showAll = this.k >= 0.85 && this.nodes.length <= 150;
        this.nodes.forEach(function (n) {
            var important = n === self.selected || n === self.hover ||
                (self.query && self._isActive(n)) || (focus && self._isActive(n) && hasFilter && !self.query);
            if (!(showAll || important || (self.k >= 0.6 && n.inDeg >= 4))) { return; }
            if (!self._isActive(n) && !showAll) { return; }
            var x = n.x * self.k + self.tx, y = n.y * self.k + self.ty + (n.r + 5) * self.k;
            var label = n.name.length > 30 ? n.name.slice(0, 29) + '…' : n.name;
            ctx.globalAlpha = self._isActive(n) ? 1 : 0.2;
            ctx.lineWidth = 3; ctx.strokeStyle = bg; ctx.strokeText(label, x, y);
            ctx.fillStyle = fg; ctx.fillText(label, x, y);
        });
        ctx.globalAlpha = 1;
    };

    GraphView.prototype._arrow = function (ctx, e) {
        var s = e.s, t = e.t;
        if (s === t) {            // self loop
            ctx.beginPath(); ctx.arc(s.x + s.r, s.y - s.r, s.r * 0.9, 0, Math.PI * 2); ctx.stroke(); return;
        }
        var dx = t.x - s.x, dy = t.y - s.y, d = Math.sqrt(dx * dx + dy * dy) || 1;
        var ux = dx / d, uy = dy / d;
        var sr = s.root ? s.r * 0.85 : s.r, tr = (t.root ? t.r * 0.85 : t.r) + 2;
        var x1 = s.x + ux * sr, y1 = s.y + uy * sr, x2 = t.x - ux * tr, y2 = t.y - uy * tr;
        ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke();
        var ah = 7 / Math.max(this.k, 0.6), aw = 3.2 / Math.max(this.k, 0.6);
        ctx.beginPath();
        ctx.moveTo(x2, y2);
        ctx.lineTo(x2 - ux * ah - uy * aw, y2 - uy * ah + ux * aw);
        ctx.lineTo(x2 - ux * ah + uy * aw, y2 - uy * ah - ux * aw);
        ctx.closePath(); ctx.fillStyle = ctx.strokeStyle; ctx.fill();
    };

    // ------------------------------------------------------------ interaction
    GraphView.prototype._pos = function (ev) {
        var r = this.canvas.getBoundingClientRect();
        return { x: ev.clientX - r.left, y: ev.clientY - r.top };
    };
    GraphView.prototype._world = function (p) { return { x: (p.x - this.tx) / this.k, y: (p.y - this.ty) / this.k }; };

    GraphView.prototype._hit = function (p) {
        var w = this._world(p), best = null, bd = Infinity;
        for (var i = this.nodes.length - 1; i >= 0; i--) {
            var n = this.nodes[i], dx = n.x - w.x, dy = n.y - w.y, d = Math.sqrt(dx * dx + dy * dy);
            var reach = (n.root ? n.r * 0.95 : n.r) + 3 / this.k;
            if (d <= reach && d < bd) { best = n; bd = d; }
        }
        return best;
    };

    GraphView.prototype._events = function () {
        var self = this, cv = this.canvas, moved = false;
        cv.addEventListener('mousedown', function (ev) {
            var p = self._pos(ev), n = self._hit(p);
            moved = false;
            if (n) { self.dragNode = n; n.fixed = true; }
            else { self.panning = { x: p.x, y: p.y, tx: self.tx, ty: self.ty }; }
        });
        global.addEventListener('mousemove', function (ev) {
            if (!self.dragNode && !self.panning && ev.target !== cv) { return; }
            var p = self._pos(ev);
            if (self.dragNode) {
                var w = self._world(p);
                self.dragNode.x = w.x; self.dragNode.y = w.y; moved = true;
                self.alpha = Math.max(self.alpha, 0.15); self._loop();
            } else if (self.panning) {
                self.tx = self.panning.tx + (p.x - self.panning.x);
                self.ty = self.panning.ty + (p.y - self.panning.y); moved = true; self.draw();
            } else {
                var h = self._hit(p);
                if (h !== self.hover) { self.hover = h; self._tooltip(h, p); self.draw(); }
                else if (h) { self._tooltip(h, p); }
                cv.style.cursor = h ? 'pointer' : 'grab';
            }
        });
        global.addEventListener('mouseup', function (ev) {
            var n = self.dragNode;
            if (n) {
                n.fixed = false;
                if (!moved) { self.select(n); }
            } else if (self.panning && !moved) { self.select(null); }
            self.dragNode = null; self.panning = null;
        });
        cv.addEventListener('mouseleave', function () { self.hover = null; self._tooltip(null); self.draw(); });
        cv.addEventListener('dblclick', function (ev) {
            var n = self._hit(self._pos(ev));
            if (n && self.opts.onFocus) { self.opts.onFocus(n); }
        });
        cv.addEventListener('wheel', function (ev) {
            ev.preventDefault();
            var p = self._pos(ev), w = self._world(p);
            var nk = Math.min(4, Math.max(0.08, self.k * (ev.deltaY < 0 ? 1.15 : 1 / 1.15)));
            self.k = nk; self.tx = p.x - w.x * nk; self.ty = p.y - w.y * nk; self.draw();
        }, { passive: false });
    };

    GraphView.prototype._tooltip = function (n, p) {
        if (!n) { this.tip.style.display = 'none'; return; }
        this.tip.textContent = n.name + '  ·  ' + (TYPES[n.type] ? TYPES[n.type].label : n.type) + '  ·  ' + n.app;
        this.tip.style.display = 'block';
        this.tip.style.left = Math.min(p.x + 14, this.w - 220) + 'px';
        this.tip.style.top = (p.y + 14) + 'px';
    };

    GraphView.prototype.select = function (n) {
        this.selected = n; this._detail(n); this.draw();
    };

    GraphView.prototype._detail = function (n) {
        var self = this, box = this.detailBox;
        box.textContent = '';
        if (!n) {
            box.appendChild(el('p', 'kog-hint', 'Click an object for details. Double-click to re-centre the map on it. Drag to move, scroll to zoom.'));
            return;
        }
        box.appendChild(el('h4', null, n.name));
        var t = TYPES[n.type] ? TYPES[n.type].label : n.type;
        var info = el('dl', 'kog-dl');
        function row(k, v) { info.appendChild(el('dt', null, k)); info.appendChild(el('dd', null, v)); }
        row('Type', t); row('App', n.app); row('Sharing', n.sharing || '-'); row('Owner', n.owner || '-');
        if (n.disabled) { row('State', 'Disabled'); }
        if (n.root) { row('Entry point', n.rootReason || 'yes'); }
        if (n.inCycle) { row('Warning', 'Part of a circular dependency'); }
        if (n.unused) { row('Note', 'Unused candidate'); }
        box.appendChild(info);
        function list(title, edges, pick) {
            box.appendChild(el('h5', null, title + ' (' + edges.length + ')'));
            var ul = el('ul', 'kog-nlist');
            edges.slice(0, 12).forEach(function (e) {
                var other = pick(e), li = el('li'), a = el('a', null, other.name);
                a.href = '#'; a.title = other.app + ' · ' + e.rel;
                a.addEventListener('click', function (ev) { ev.preventDefault(); self.select(other); });
                li.appendChild(a); li.appendChild(el('span', 'kog-sub', ' ' + other.app));
                ul.appendChild(li);
            });
            if (edges.length > 12) { ul.appendChild(el('li', 'kog-sub', '+ ' + (edges.length - 12) + ' more')); }
            if (!edges.length) { ul.appendChild(el('li', 'kog-sub', 'none in view')); }
            box.appendChild(ul);
        }
        list('Depends on', this.adjOut[n.id], function (e) { return e.t; });
        list('Used by', this.adjIn[n.id], function (e) { return e.s; });
        var btns = el('div', 'kog-btns');
        var f = el('button', 'kog-btn', 'Centre map on this'); f.type = 'button';
        f.addEventListener('click', function () { if (self.opts.onFocus) { self.opts.onFocus(n); } });
        btns.appendChild(f);
        if (this.opts.impactUrl) {
            var a = el('a', 'kog-btn kog-link', 'Impact analysis'); a.href = this.opts.impactUrl(n);
            btns.appendChild(a);
        }
        box.appendChild(btns);
    };

    global.KODepGraph = { GraphView: GraphView, parseRows: parseRows, TYPES: TYPES };

    // ------------------------------------------------------------ Splunk glue
    if (typeof global.require === 'function' && typeof global.define === 'function' &&
        document.getElementById('ko-graph')) {
        global.require([
            'jquery', 'splunkjs/mvc', 'splunkjs/mvc/searchmanager', 'splunkjs/mvc/simplexml/ready!'
        ], function ($, mvc, SearchManager) {
            var tokens = mvc.Components.getInstance('default');
            var submitted = mvc.Components.getInstance('submitted');
            var esc = function (v) { return String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"'); };

            function tokenVal(name, dflt) {
                var v = submitted.get(name);
                if (v === undefined || v === null || v === '') { v = tokens.get(name); }
                return (v === undefined || v === null || v === '') ? dflt : v;
            }
            function build() {
                var q = '| kodeps mode=graph source=' + esc(tokenVal('src', 'live'));
                var app = tokenVal('app', '*'), types = tokenVal('types', '*'), target = tokenVal('target', '');
                if (app !== '*') { q += ' app="' + esc(app) + '"'; }
                var typeList = [].concat(types).join(',').split(/[,\s]+/).filter(function (t) { return t && t !== '*'; });
                if (typeList.length) { q += ' types="' + esc(typeList.join(',')) + '"'; }
                if (target !== '' && target !== '*') { q += ' target="' + esc(target) + '"'; }
                q += ' direction=' + esc(tokenVal('direction', 'both'));
                q += ' depth=' + parseInt(tokenVal('depth', '2'), 10);
                q += ' limit=' + parseInt(tokenVal('limit', '300'), 10);
                if (tokenVal('hide_isolated', 'false') === 'true') { q += ' hide_isolated=true'; }
                return q;
            }
            function impactUrl(n) {
                var base = location.pathname.replace(/[^\/]+$/, 'impact_analysis');
                return base + '?form.src=' + encodeURIComponent(tokenVal('src', 'live')) +
                    '&form.target=' + encodeURIComponent(n.id);
            }
            var view = new global.KODepGraph.GraphView(document.getElementById('ko-graph'), {
                impactUrl: impactUrl,
                onFocus: function (n) {
                    tokens.set('form.target', n.id); tokens.set('target', n.id);
                    submitted.set('target', n.id);
                }
            });
            var mgr = new SearchManager({
                id: 'ko-graph-search', autostart: false, preview: false, cache: false,
                search: '| kodeps mode=summary'
            }, { tokens: false });
            var res = mgr.data('results', { output_mode: 'json_rows', count: 0 });
            res.on('data', function () {
                if (!res.hasData()) { return; }
                var d = res.data();
                view.setData(global.KODepGraph.parseRows(d.fields || [], d.rows || []));
            });
            mgr.on('search:start', function () { view.setMessage('Scanning knowledge objects...'); });
            function failed(props) {
                var msg = 'The search failed.';
                try {
                    var m = (props && props.content && props.content.messages) || [];
                    if (m.length) { msg = m[m.length - 1].text; }
                } catch (e) { /* keep default */ }
                view.setMessage(msg);
            }
            mgr.on('search:failed', failed);
            mgr.on('search:error', failed);

            var timer = 0;
            function run() {
                clearTimeout(timer);
                timer = setTimeout(function () {
                    mgr.settings.set('search', build()); mgr.startSearch();
                }, 120);
            }
            submitted.on('change', run);
            run();
        });
    }
}(typeof window !== 'undefined' ? window : this));
