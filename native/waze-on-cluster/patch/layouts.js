// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
'use strict';
/* layouts.js — patchd's catalogue of cluster map layouts (README.md "Map
 * layouts"): what every installed app and tool declares in its
 * cluster-map-layouts.json, and what apps register at runtime over
 * patch.sock, compiled into /var/opt/waze-on-cluster/layouts for carplay's
 * preload (libwocpatch.so) to hand the phone at its next connection.
 *
 * Owners. A component counts as installed as the Store's own status does:
 *   - an app <id>: its registry entry oap_12201/data/apps/<id>.json parses
 *     with a numeric userId U, and /var/opt/public/oap/oap_U/source/
 *     package.json has name <id>; its layouts from cluster-map-layouts.json
 *     beside that package.json;
 *   - a tool <id>: /var/opt/<id>/current/component.json parses with id
 *     <id>; its layouts from /var/opt/<id>/current/cluster-map-layouts.json.
 * Each installed owner's layouts are copied into the owners file (STORE,
 * on flash, written only when they change), so an owner whose package is
 * out of reach for a while (MainApp removes source/ during an update; a
 * tool's current folder changes with each version) keeps them. Owners are
 * keyed by id, never by uid (an app's uid may change across a reinstall).
 *
 * When an owner that has layouts is not installed, it keeps them while the
 * deploy tool expects it back:
 *   - an app: /var/opt/mgu-deploy/state.json has apps[id], held[id],
 *     inflight.id === id, or data_stash[id] not marked drop; or its
 *     registry entry exists but does not parse;
 *   - a tool: /var/opt/<id> holds what a cut-short install leaves:
 *     current.new, current.switch, current.legacy-*, versions/*.partial-*
 *     or versions/*.old-*.
 * Otherwise it is gone, and its layouts (declared and runtime) are dropped
 * only once two checks at least CONFIRM_MS apart both found it gone.
 *
 * Nothing is decided (no owner added, refreshed or dropped) while:
 * /var/opt/public is not an ecryptfs mount or the registry folder is
 * missing; the deploy tool's lock is live (its pid alive in this boot);
 * state.json exists and does not parse. A check skipped for the lock also starts any drop's confirmation over. An
 * installed owner whose file is missing while the deploy tool updates it
 * (an app inflight or held, a tool with a cut-short install's markers)
 * keeps the layouts it declared; otherwise a missing file declares none.
 *
 * Checks run at start, on events (fs.watch, not recursive, of the registry
 * folder, /var/opt and /var/opt/mgu-deploy; DEBOUNCE_MS), RETRY_MS after a
 * check that could not decide or found an owner gone, and every POLL_MS.
 *
 * Compile: each layout <owner>/<name>, w x h at (0,0) of the 1920x720
 * stream (w a multiple of 4, h even: the cluster renderer's video layer
 * sizes), its safe area inside it (validate()); layouts of the same w, h
 * and safe area share one area of the phone's stream, woc/panel's
 * included. At most MAX_DISTINCT areas besides the two built-ins (2000 in
 * all, woc/map's geometry counted as another: it depends on the build),
 * and at most MAX_LINES layouts in MAX_BYTES, what both preloads read, taken
 * in the file's order; the rest are refused, each with its reason in
 * list(). The file lists the areas in order of their first owner's layout
 * id, each area's layouts by id:
 *   woclayouts 1
 *   gen <16 hex: sha256 of the layout lines>
 *   layout <id> <w> <h> <safe w> <safe h> <safe x> <safe y>
 *   end
 * written atomically and only when its content changes; with no layout at
 * all there is no file (built-ins only).
 *
 * Node 8. No dependencies. */
var fs = require('fs');
var path = require('path');
var crypto = require('crypto');

var FILE_NAME = 'cluster-map-layouts.json';
var REGISTRY = 'oap/oap_12201/data/apps';
var STREAM_W = 1920, STREAM_H = 720;
var MAX_DISTINCT = 1998;   /* 2000 areas in the phone's session, woc/map and woc/panel included */
var MAX_LINES = 8192;      /* layouts the preloads read at most (wocpatch.c LAY_LINES) */
var MAX_BYTES = 1024 * 1024;   /* the file's bytes the preloads read at most (LAY_FILE_MAX) */
var PANEL_KEY = '1920 720 1920 720 0 0';   /* woc/panel's geometry: its area */
var NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
var OWNER_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
var RESERVED_OWNER = 'woc';
var DEBOUNCE_MS = 2000;
var CONFIRM_MS = 30000;
var RETRY_MS = 30000;
var POLL_MS = 12 * 60 * 1000;

/* Every object keyed by an id, a name or a geometry is one without a
 * prototype (dict): "constructor" is an owner's or a layout's own name. */
function dict(o) {
    var d = Object.create(null);
    if (o) Object.keys(o).forEach(function (k) { d[k] = o[k]; });
    return d;
}

function readText(f) { try { return fs.readFileSync(f, 'utf8'); } catch (e) { return null; } }
function readJson(f) {
    var t = readText(f);
    if (t === null) return { missing: true };
    try { return { value: JSON.parse(t) }; } catch (e) { return { bad: true }; }
}
function list(d) { try { return fs.readdirSync(d); } catch (e) { return null; } }
function isDir(d) { try { return fs.statSync(d).isDirectory(); } catch (e) { return false; } }

/* One layout of owner as a component declares it: { name, w, h, safe: { w,
 * h, x, y } }. Null when it is one, else why not. */
function validate(owner, l) {
    if (!l || typeof l !== 'object') return 'not an object';
    if (typeof l.name !== 'string' || !NAME_RE.test(l.name)) return 'name must match ' + NAME_RE.source;
    if (!OWNER_RE.test(owner)) return 'owner ' + owner + ' is not a component id';
    if (owner === RESERVED_OWNER) return 'woc/ is reserved for the built-in layouts';
    function whole(v) { return typeof v === 'number' && v === Math.floor(v) && isFinite(v); }
    if (!whole(l.w) || !whole(l.h) || l.w < 64 || l.w > STREAM_W || l.h < 32 || l.h > STREAM_H || l.w % 4 || l.h % 2)
        return 'w must be 64-1920 and a multiple of 4, h an even 32-720';
    var s = l.safe;
    if (!s || !whole(s.w) || !whole(s.h) || !whole(s.x) || !whole(s.y)) return 'safe must have whole w, h, x and y';
    if (s.w < 8 || s.h < 16 || s.x < 0 || s.y < 0 || s.x + s.w > l.w || s.y + s.h > l.h)
        return 'safe must lie inside the layout and be at least 8x16';
    return null;
}

/* A component's cluster-map-layouts.json text: { layouts: [...] } (valid
 * ones only, each as validate() takes it) and refusals [{ id, reason }]. */
function parseFile(owner, text) {
    var out = { layouts: [], refusals: [] };
    var j;
    try { j = JSON.parse(text); } catch (e) { out.refusals.push({ id: owner + '/*', reason: FILE_NAME + ' is not JSON' }); return out; }
    if (!j || j.version !== 1 || !Array.isArray(j.layouts)) {
        out.refusals.push({ id: owner + '/*', reason: FILE_NAME + ' must be {"version":1,"layouts":[...]}' });
        return out;
    }
    take(owner, j.layouts, out);
    return out;
}

/* layouts into out.layouts, each one checked; a name given twice is refused. */
function take(owner, layouts, out) {
    var seen = dict();
    layouts.forEach(function (l) {
        var why = validate(owner, l);
        var id = owner + '/' + (l && typeof l.name === 'string' ? l.name : '?');
        if (!why && seen[l.name]) why = 'declared twice';
        if (why) { out.refusals.push({ id: id, reason: why }); return; }
        seen[l.name] = true;
        out.layouts.push({ name: l.name, w: l.w, h: l.h, safe: { w: l.safe.w, h: l.safe.h, x: l.safe.x, y: l.safe.y } });
    });
}

function geomKey(l) { return [l.w, l.h, l.safe.w, l.safe.h, l.safe.x, l.safe.y].join(' '); }

/* owners { id: { declared: [...], runtime: [...] } } into the catalogue:
 * { lines: ['layout ...'], ids: [...], keys: [geometry keys kept],
 * refusals: [{ id, reason }] }. */
function compile(owners, maxDistinct) {
    var max = maxDistinct === undefined ? MAX_DISTINCT : maxDistinct;
    var all = [], refusals = [];
    Object.keys(owners).sort().forEach(function (o) {
        var rec = owners[o], names = dict();
        (rec.declared || []).forEach(function (l) { names[l.name] = true; all.push({ id: o + '/' + l.name, l: l }); });
        (rec.runtime || []).forEach(function (l) {
            if (names[l.name]) { refusals.push({ id: o + '/' + l.name, reason: 'also in its ' + FILE_NAME }); return; }
            all.push({ id: o + '/' + l.name, l: l });
        });
    });
    var groups = dict();
    all.forEach(function (e) {
        var k = geomKey(e.l);
        (groups[k] = groups[k] || { key: k, ids: [] }).ids.push(e.id);
    });
    var gl = Object.keys(groups).map(function (k) { var g = groups[k]; g.ids.sort(); return g; });
    gl.sort(function (a, b) { return a.ids[0] < b.ids[0] ? -1 : a.ids[0] > b.ids[0] ? 1 : 0; });
    /* an area while there is room for one (woc/panel's is there already),
     * each layout while the file has room for its line */
    var lines = [], ids = [], keys = [], n = 0, bytes = ('woclayouts 1\ngen 0123456789abcdef\nend\n').length;
    gl.forEach(function (g) {
        var free = g.key === PANEL_KEY;
        if (!free && n >= max) {
            g.ids.forEach(function (id) { refusals.push({ id: id, reason: 'the phone takes at most ' + (max + 2) + ' layouts' }); });
            return;
        }
        var taken = 0;
        g.ids.forEach(function (id) {
            var line = 'layout ' + id + ' ' + g.key;
            if (lines.length >= MAX_LINES || bytes + line.length + 1 > MAX_BYTES) {
                refusals.push({ id: id, reason: 'the catalogue holds at most ' + MAX_LINES + ' layouts in ' + MAX_BYTES + ' bytes' });
                return;
            }
            bytes += line.length + 1;
            lines.push(line);
            ids.push(id);
            taken++;
        });
        if (taken) { keys.push(g.key); if (!free) n++; }
    });
    refusals.sort(function (a, b) { return a.id < b.id ? -1 : a.id > b.id ? 1 : 0; });
    return { lines: lines, ids: ids, keys: keys, refusals: refusals };
}

/* The catalogue file's text for lines, and its gen; null with no layout. */
function catalogueText(lines) {
    if (!lines.length) return null;
    var body = lines.join('\n') + '\n';
    var gen = crypto.createHash('sha256').update(body).digest('hex').slice(0, 16);
    return { gen: gen, text: 'woclayouts 1\ngen ' + gen + '\n' + body + 'end\n' };
}

/* The catalogue file's gen and ids (for pending), and each layout's
 * geometry key (geom). */
function readCatalogue(text) {
    var out = { gen: null, ids: [], geom: dict() };
    if (!text || text.split('\n')[0] !== 'woclayouts 1') return out;
    text.split('\n').forEach(function (line) {
        var m = /^gen ([0-9a-f]{16})$/.exec(line);
        if (m) out.gen = m[1];
        var p = line.split(' ');
        if (p[0] === 'layout' && p.length === 8) {
            out.ids.push(p[1]);
            out.geom[p[1]] = p.slice(2).join(' ');
        }
    });
    return out;
}

/* carplay.session's or aa.session's text: { declared, gen, fallback, off,
 * ids, geom, pid } (the preload writes them; PATCH.md "CarPlay's cluster map
 * layouts", "Android Auto's cluster map layouts"; aa.session's stream line
 * is not read):
 * fallback, the catalogue gen the built-ins stand in for ("gen builtin
 * fallback <gen>"); geom, each id's geometry key as compile() makes it. */
function readSession(text) {
    var s = { exists: text !== null, declared: false, gen: null, fallback: null, off: null, ids: [], geom: dict(), pid: null };
    if (!text || text.split('\n')[0] !== 'woclayoutsession 1') return s;
    text.split('\n').forEach(function (line) {
        var p = line.split(' ');
        if (p[0] === 'pid' && /^[1-9][0-9]{0,9}$/.test(p[1] || '')) s.pid = Number(p[1]);
        else if (p[0] === 'gen') {
            s.gen = p[1] || null;
            if (p[1] === 'builtin' && p[2] === 'fallback') s.fallback = p[3] || '-';
        } else if (p[0] === 'off') s.off = p.slice(1).join(' ') || 'off';
        else if (p[0] === 'area' && p.length >= 11) {
            s.declared = true;
            var k = [p[2], p[3], p[6], p[7], p[8], p[9]].join(' ');
            p[10].split(',').forEach(function (id) { if (id) { s.ids.push(id); s.geom[id] = k; } });
        }
    });
    return s;
}

/* The catalogue's layouts the session does not have as the catalogue has
 * them, while a phone's session runs with it: the new catalogue applies at
 * the next connection. None when the session's built-ins stand in for that
 * catalogue (refused, or not read): it does not apply then either. */
function waitingFor(cat, sess, up) {
    if (!up || !sess.declared || cat.gen === sess.gen) return [];
    if (sess.fallback && (sess.fallback === cat.gen || sess.fallback === '-')) return [];
    return cat.ids.filter(function (id) { return sess.geom[id] !== cat.geom[id]; });
}

/* Paths, each overridable for the tests. */
function paths(o) {
    o = o || {};
    var varopt = o.varopt || '/var/opt';
    var pub = o.public || path.join(varopt, 'public');
    var deploy = o.deploy || path.join(varopt, 'mgu-deploy');
    var root = o.root || path.join(varopt, 'waze-on-cluster');
    var run = o.run || '/run/waze-on-cluster/layouts';
    return {
        varopt: varopt, public: pub, registry: path.join(pub, REGISTRY), deploy: deploy,
        lock: path.join(deploy, 'lock'), state: path.join(deploy, 'state.json'),
        mounts: o.mounts || '/proc/mounts', bootId: o.bootId || '/proc/sys/kernel/random/boot_id', proc: o.proc || '/proc',
        catalogue: o.catalogue || path.join(root, 'layouts'), store: o.store || path.join(root, 'layout-owners.json'),
        session: o.session || path.join(run, 'carplay.session'), active: o.active || path.join(run, 'carplay.active'),
        aaSession: o.aaSession || path.join(run, 'aa.session'), aaActive: o.aaActive || path.join(run, 'aa.active')
    };
}

/* Whether anything can be judged now: null, or why not. */
function gate(p, alive) {
    var mounts = readText(p.mounts) || '';
    var mounted = mounts.split('\n').some(function (l) {
        var f = l.split(' ');
        return f[1] === p.public && f[2] === 'ecryptfs';
    });
    if (!mounted) return 'waiting for ' + p.public;
    if (!isDir(p.registry)) return 'waiting for the app registry';
    if (lockLive(p, alive)) return 'lock';
    if (readJson(p.state).bad) return 'the deploy tool\'s state.json does not parse';
    return null;
}

/* The deploy tool's lock: "pid boot_id", live while that pid runs in this
 * boot (its own test; the lock is only read). */
function lockLive(p, alive) {
    var t = readText(p.lock);
    if (t === null) return false;
    var f = t.trim().split(/\s+/), pid = Number(f[0]), boot = (readText(p.bootId) || '').trim();
    if (!(pid > 0) || f[1] !== boot) return false;
    return alive(pid);
}

/* Whether process pid runs as name (its <proc>/<pid>/comm). */
function runsAs(proc, pid, name) {
    var t = readText(path.join(proc, String(pid), 'comm'));
    return t !== null && t.replace(/\n$/, '') === name;
}

/* The session file at file, its writer's only while that process runs as
 * name (as the render takes it); otherwise none (a stale file: stale). */
function liveSession(file, proc, name) {
    var s = readSession(readText(file));
    if (!s.exists || (s.pid && runsAs(proc, s.pid, name))) return s;
    var gone = readSession(null);
    gone.stale = true;
    return gone;
}

function processAlive(pid) {
    try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

/* The installed app id: { uid, dir } (its package's folder), or null;
 * undecided: true when its entry exists but does not parse. */
function installedApp(p, id) {
    var e = readJson(path.join(p.registry, id + '.json'));
    if (e.bad) return { undecided: true };
    if (e.missing || !e.value || typeof e.value.userId !== 'number') return null;
    var dir = path.join(p.public, 'oap', 'oap_' + e.value.userId, 'source');
    var pkg = readJson(path.join(dir, 'package.json'));
    if (!pkg.value || pkg.value.name !== id) return null;
    return { uid: e.value.userId, dir: dir };
}

function installedTool(p, id) {
    var dir = path.join(p.varopt, id, 'current');
    var c = readJson(path.join(dir, 'component.json'));
    return c.value && c.value.id === id ? { uid: 0, dir: dir } : null;
}

function appExpected(state, id) {
    if (!state) return false;
    function has(o) { return !!o && typeof o === 'object' && Object.prototype.hasOwnProperty.call(o, id); }
    if (has(state.apps) || has(state.held)) return true;
    if (state.inflight && state.inflight.id === id) return true;
    return has(state.data_stash) && !(state.data_stash[id] && state.data_stash[id].drop);
}

/* The deploy tool updating app id now: inflight or held. */
function appUpdating(state, id) {
    if (!state) return false;
    if (state.inflight && state.inflight.id === id) return true;
    return !!state.held && typeof state.held === 'object' && Object.prototype.hasOwnProperty.call(state.held, id);
}

function toolMarkers(p, id) {
    var root = path.join(p.varopt, id);
    var names = list(root) || [];
    if (names.some(function (n) { return n === 'current.new' || n === 'current.switch' || /^current\.legacy-/.test(n); })) return true;
    return (list(path.join(root, 'versions')) || []).some(function (n) { return /\.(partial|old)-\d+$/.test(n); });
}

/* The ids of the installed apps and tools (each with what it declares). */
function survey(p) {
    var found = dict();
    (list(p.registry) || []).forEach(function (n) {
        var m = /^(.+)\.json$/.exec(n);
        if (!m || !OWNER_RE.test(m[1])) return;
        var a = installedApp(p, m[1]);
        if (a && !a.undecided) found[m[1]] = { kind: 'app', dir: a.dir, uid: a.uid };
    });
    (list(p.varopt) || []).forEach(function (n) {
        if (found[n] || !OWNER_RE.test(n) || n === 'public') return;
        var t = installedTool(p, n);
        if (t) found[n] = { kind: 'tool', dir: t.dir, uid: 0 };
    });
    return found;
}

function Layouts(o) {
    o = o || {};
    this.p = paths(o.paths);
    this.log = o.log || function () {};
    this.now = o.now || function () { var h = process.hrtime(); return h[0] * 1000 + Math.floor(h[1] / 1e6); };
    this.alive = o.alive || processAlive;
    this.onChange = o.onChange || function () {};
    this.maxDistinct = o.maxDistinct === undefined ? MAX_DISTINCT : o.maxDistinct;
    this.confirmMs = o.confirmMs === undefined ? CONFIRM_MS : o.confirmMs;
    this.owners = dict();         /* id: { kind, declared, runtime } (STORE) */
    this.fileRefusals = dict();   /* id: refusals of its file, from the last check */
    this.goneAt = dict();         /* id: when a check first found it gone */
    this.refusals = [];
    this.waiting = null;      /* why the last check decided nothing */
    this.written = readCatalogue(readText(this.p.catalogue));
    this.timers = [];
    this.watchers = {};
    var s = readJson(this.p.store);
    if (s.value && s.value.version === 1 && s.value.owners && typeof s.value.owners === 'object') {
        var self = this;
        Object.keys(s.value.owners).forEach(function (id) {
            var r = s.value.owners[id];
            if (!r || (r.kind !== 'app' && r.kind !== 'tool') || !OWNER_RE.test(id)) return;
            var d = { layouts: [], refusals: [] }, rt = { layouts: [], refusals: [] };
            take(id, Array.isArray(r.declared) ? r.declared : [], d);
            take(id, Array.isArray(r.runtime) ? r.runtime : [], rt);
            self.owners[id] = { kind: r.kind, declared: d.layouts, runtime: rt.layouts };
        });
    }
    this.storeText = this.storeJson();
}

Layouts.prototype.storeJson = function () {
    var o = dict(), self = this;
    Object.keys(this.owners).sort().forEach(function (id) { o[id] = self.owners[id]; });
    return JSON.stringify({ version: 1, owners: o }) + '\n';
};

/* One check (the header's "Owners"): true when it decided. */
Layouts.prototype.check = function () {
    var p = this.p, self = this, why = gate(p, this.alive);
    if (why) {
        if (why === 'lock') this.goneAt = dict();
        if (why !== this.waiting) this.log('layouts: deciding nothing: ' + (why === 'lock' ? 'the Store is installing or removing something' : why));
        this.waiting = why;
        return false;
    }
    var state = readJson(p.state).value || null, now = this.now();
    var found = survey(p), owners = this.owners, fileRefusals = this.fileRefusals, goneAt = this.goneAt;
    if (this.waiting) this.log('layouts: checking the installed apps and tools again');
    this.waiting = null;
    Object.keys(found).forEach(function (id) {
        var f = found[id], text = readText(path.join(f.dir, FILE_NAME));
        var r = owners[id];
        /* mid-update, its file may be out of reach: what it declared stays */
        if (text === null && r && r.declared.length && (f.kind === 'app' ? appUpdating(state, id) : toolMarkers(p, id))) {
            delete goneAt[id];
            return;
        }
        var parsed = text === null ? { layouts: [], refusals: [] } : parseFile(id, text);
        fileRefusals[id] = parsed.refusals;
        delete goneAt[id];
        if (!parsed.layouts.length && !r) return;
        if (!r) r = owners[id] = { kind: f.kind, declared: [], runtime: [] };
        r.kind = f.kind;
        r.declared = parsed.layouts;
        if (!r.declared.length && !r.runtime.length) delete owners[id];
    });
    var retry = false;
    Object.keys(this.owners).forEach(function (id) {
        if (found[id]) return;
        var r = self.owners[id], keep;
        if (r.kind === 'app') {
            var a = installedApp(p, id);
            keep = (a && a.undecided) || appExpected(state, id);
        } else {
            keep = toolMarkers(p, id);
        }
        if (keep) { delete self.goneAt[id]; return; }
        if (self.goneAt[id] === undefined) {
            self.goneAt[id] = now;
            self.log('layouts: ' + id + ' is not installed; its layouts go once that holds ' + Math.round(self.confirmMs / 1000) + ' s');
            retry = true;
            return;
        }
        if (now - self.goneAt[id] < self.confirmMs) { retry = true; return; }
        self.log('layouts: ' + id + ' was removed: its layouts dropped');
        delete self.owners[id];
        delete self.goneAt[id];
    });
    Object.keys(this.fileRefusals).forEach(function (id) { if (!found[id]) delete self.fileRefusals[id]; });
    this.retryDue = retry;
    this.apply();
    return true;
};

/* Compiles, writes what changed (the owners file, the catalogue): null, or
 * why a file could not be written. */
Layouts.prototype.apply = function () {
    var self = this;
    var c = compile(this.owners, this.maxDistinct);
    var refusals = [];
    Object.keys(this.fileRefusals).sort().forEach(function (id) { refusals = refusals.concat(self.fileRefusals[id]); });
    refusals = refusals.concat(c.refusals);
    var rk = JSON.stringify(refusals);
    if (rk !== JSON.stringify(this.refusals)) {
        refusals.forEach(function (r) { self.log('layouts: ' + r.id + ' refused: ' + r.reason); });
        this.refusals = refusals;
    }
    var st = this.storeJson(), failed = null;
    if (st !== this.storeText) {
        try {
            writeAtomic(this.p.store, st, 0o600);
            this.storeText = st;
        } catch (e) {
            failed = 'the owners file could not be written: ' + e.message;
            this.log('layouts: ' + failed);
        }
    }
    var cat = catalogueText(c.lines);
    var now = cat ? cat.text : null, before = readText(this.p.catalogue);
    if (now !== before) {
        try {
            if (now) writeAtomic(this.p.catalogue, now, 0o644);
            else fs.unlinkSync(this.p.catalogue);
            this.log('layouts: catalogue ' + (cat ? cat.gen + ', ' + c.ids.length + ' layouts in ' + c.keys.length + ' areas' : 'empty: the built-in layouts only'));
        } catch (e) {
            failed = failed || 'the catalogue could not be written: ' + e.message;
            this.log('layouts: the catalogue could not be written: ' + e.message);
        }
    }
    this.written = readCatalogue(readText(this.p.catalogue));
    this.onChange();
    return failed;
};

/* An app's (or a tool's) runtime layouts, replacing its last ones: null, or
 * why not (a layout that does not check, or one the catalogue refuses: then
 * its previous runtime layouts stay). owner must be installed (the claim
 * proved it). */
Layouts.prototype.setRuntime = function (owner, kind, layouts) {
    if (!Array.isArray(layouts)) return 'layouts must be a list';
    var out = { layouts: [], refusals: [] };
    take(owner, layouts, out);
    if (out.refusals.length) return out.refusals.map(function (r) { return r.id + ': ' + r.reason; }).join('; ');
    var had = this.owners[owner], r = { kind: had ? had.kind : kind, declared: had ? had.declared : [], runtime: out.layouts };
    var owners = dict(this.owners);
    owners[owner] = r;
    var c = compile(owners, this.maxDistinct), mine = dict();
    out.layouts.forEach(function (l) { mine[owner + '/' + l.name] = true; });
    var refused = c.refusals.filter(function (x) { return mine[x.id]; });
    if (refused.length) return refused.map(function (x) { return x.id + ': ' + x.reason; }).join('; ');
    if (!r.declared.length && !r.runtime.length) delete owners[owner];
    /* not taken when a file cannot be written: the owners before kept
     * (the catalogue follows them at the next apply) */
    var before = this.owners;
    this.owners = owners;
    var failed = this.apply();
    if (failed) { this.owners = before; return failed; }
    this.log('layouts: ' + owner + ' registers ' + out.layouts.length + ' layouts');
    return null;
};

/* What the app shows and Save logs keeps. cpUp, aaUp: a CarPlay or an
 * Android Auto session runs. Pending while either session's catalogue lacks
 * a layout as the catalogue has it. */
Layouts.prototype.list = function (cpUp, aaUp) {
    var cp = liveSession(this.p.session, this.p.proc, 'carplay'), aa = liveSession(this.p.aaSession, this.p.proc, 'aapd');
    var cat = this.written;
    var waiting = waitingFor(cat, cp, !!cpUp), aaWaiting = waitingFor(cat, aa, !!aaUp);
    function sess(x) { return { gen: x.gen, fallback: x.fallback, declared: x.declared, off: x.off, layouts: x.ids, exists: x.exists, stale: !!x.stale }; }
    return {
        catalogue: { gen: cat.gen, layouts: cat.ids },
        session: sess(cp),
        aa_session: sess(aa),
        active: (readText(this.p.active) || '').trim() || null,
        aa_active: (readText(this.p.aaActive) || '').trim() || null,
        pending: waiting.length > 0 || aaWaiting.length > 0,
        waiting_for_connection: waiting,
        aa_waiting_for_connection: aaWaiting,
        refusals: this.refusals,
        waiting: this.waiting,
        owners: Object.keys(this.owners).sort()
    };
};

/* The watches and timers of the header's "Checks". */
Layouts.prototype.start = function () {
    var self = this;
    this.run();
    this.timers.push(setInterval(function () { self.run(); }, POLL_MS));
    this.rearm();
};

Layouts.prototype.run = function () {
    var self = this;
    if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null; }
    var decided = this.check();
    this.rearm();
    if (!decided || this.retryDue) this.retryTimer = setTimeout(function () { self.retryTimer = null; self.run(); }, RETRY_MS);
};

Layouts.prototype.soon = function () {
    var self = this;
    if (this.debounce) return;
    this.debounce = setTimeout(function () { self.debounce = null; self.run(); }, DEBOUNCE_MS);
};

/* fs.watch on each folder that exists and is not watched yet; one that
 * errors (its folder gone or remounted) is armed again at the next run. */
Layouts.prototype.rearm = function () {
    var self = this;
    [this.p.registry, this.p.varopt, this.p.deploy].forEach(function (d) {
        if (self.watchers[d] || !isDir(d)) return;
        try {
            var w = fs.watch(d, { persistent: false }, function () { self.soon(); });
            w.on('error', function () { try { w.close(); } catch (e) {} if (self.watchers[d] === w) delete self.watchers[d]; });
            self.watchers[d] = w;
        } catch (e) {}
    });
};

Layouts.prototype.stop = function () {
    var self = this;
    this.timers.forEach(clearInterval);
    [this.retryTimer, this.debounce].forEach(function (t) { if (t) clearTimeout(t); });
    Object.keys(this.watchers).forEach(function (d) { try { self.watchers[d].close(); } catch (e) {} });
    this.watchers = {};
};

/* The owner's kind and uid when it is installed now, else null (for the
 * claims: an app's registry userId, 0 for a tool). */
Layouts.prototype.installed = function (owner) {
    if (!OWNER_RE.test(owner)) return null;
    var a = installedApp(this.p, owner);
    if (a && !a.undecided) return { kind: 'app', uid: a.uid };
    var t = installedTool(this.p, owner);
    return t ? { kind: 'tool', uid: 0 } : null;
};

function writeAtomic(file, text, mode) {
    var tmp = file + '.tmp-' + process.pid;
    var fd = fs.openSync(tmp, 'w', mode);
    try {
        fs.writeSync(fd, text);
        fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    fs.chmodSync(tmp, mode);
    fs.renameSync(tmp, file);
}

module.exports = {
    Layouts: Layouts, validate: validate, parseFile: parseFile, compile: compile, catalogueText: catalogueText,
    readCatalogue: readCatalogue, readSession: readSession, paths: paths, FILE_NAME: FILE_NAME,
    MAX_DISTINCT: MAX_DISTINCT, MAX_LINES: MAX_LINES, CONFIRM_MS: CONFIRM_MS
};
