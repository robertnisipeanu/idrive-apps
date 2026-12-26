#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
/* layouts.js and layout_claims.js on fake trees: every state of
 * uninstall/PROOF.md's tables (an app installed, mid-update with its
 * registry entry and source/ gone and the lock live, its record in
 * state.json after an interrupted update or reinstall, uninstalled, a
 * leftover home; a tool installed, its .partial/.old/current.* markers,
 * uninstalled, a folder without current), the storage gate, the two checks
 * 30 s apart before a drop, keyed by id across a new uid; the compile
 * (validation, dedupe, order, the 2000 limit, woc/panel's
 * geometry free, the preloads' 8192 layouts and 1 MiB, refusals); a check
 * the Store's lock overtook deciding nothing; a file missing mid-update; a
 * runtime registration the catalogue refuses; the catalogue written only
 * when its content changes; the pending line (geometry, a fallback);
 * the claims (the right uid, a wrong one, root for a tool, a stale or used
 * code, a hard link, a folder, the cap on open codes). */
'use strict';
var fs = require('fs');
var path = require('path');
var tmp = require('./tmp.js');
var L = require('../layouts.js');
var C = require('../layout_claims.js');

var passed = 0, total = 0;
function ok(name, cond, detail) {
    total++;
    if (cond) passed++;
    process.stdout.write((cond ? 'ok   ' : 'FAIL ') + name + (cond || detail === undefined ? '' : ' (' + detail + ')') + '\n');
}

function mkdirp(d) { fs.mkdirSync(d, { recursive: true }); }
function write(f, text) { mkdirp(path.dirname(f)); fs.writeFileSync(f, typeof text === 'string' ? text : JSON.stringify(text)); }
function rmrf(p) { try { fs.rmSync(p, { recursive: true, force: true }); } catch (e) {} }

var WIDE = { name: 'wide', w: 1632, h: 720, safe: { w: 1000, h: 560, x: 316, y: 80 } };
var ROUND = { name: 'round', w: 800, h: 600, safe: { w: 600, h: 500, x: 100, y: 50 } };

/* A fake unit: /var/opt with public mounted, the registry, the deploy tool. */
function Unit() {
    var root = tmp.dir();
    this.root = root;
    this.varopt = path.join(root, 'var', 'opt');
    this.pub = path.join(this.varopt, 'public');
    this.reg = path.join(this.pub, 'oap', 'oap_12201', 'data', 'apps');
    this.deploy = path.join(this.varopt, 'mgu-deploy');
    this.mounts = path.join(root, 'mounts');
    this.bootId = path.join(root, 'boot_id');
    this.run = path.join(root, 'run');
    this.wocRoot = path.join(root, 'woc');
    this.proc = path.join(root, 'proc');
    write(path.join(this.proc, '4242', 'comm'), 'carplay\n');
    write(path.join(this.proc, '4343', 'comm'), 'aapd\n');
    mkdirp(this.reg);
    mkdirp(this.deploy);
    mkdirp(this.run);
    mkdirp(this.wocRoot);
    write(this.bootId, 'boot-1\n');
    this.mount(true);
    this.state({ apps: {} });
    this.t = 0;
    this.lines = [];
    this.alivePids = {};
}
Unit.prototype.mount = function (on) {
    write(this.mounts, on ? 'none ' + this.pub + ' ecryptfs rw 0 0\n' : '/dev/root / ext4 rw 0 0\n');
};
Unit.prototype.state = function (s) { write(path.join(this.deploy, 'state.json'), s); };
Unit.prototype.lock = function (pid) {
    if (pid === null) rmrf(path.join(this.deploy, 'lock'));
    else { write(path.join(this.deploy, 'lock'), pid + ' boot-1\n'); this.alivePids[pid] = true; }
};
Unit.prototype.app = function (id, uid, layouts) {
    write(path.join(this.reg, id + '.json'), { appId: id, userId: uid });
    var src = path.join(this.pub, 'oap', 'oap_' + uid, 'source');
    write(path.join(src, 'package.json'), { name: id, version: '1.0.0' });
    if (layouts) write(path.join(src, L.FILE_NAME), { version: 1, layouts: layouts });
};
Unit.prototype.tool = function (id, v, layouts) {
    var vd = path.join(this.varopt, id, 'versions', v);
    write(path.join(vd, 'component.json'), { id: id, version: v });
    if (layouts) write(path.join(vd, L.FILE_NAME), { version: 1, layouts: layouts });
    rmrf(path.join(this.varopt, id, 'current'));
    fs.symlinkSync(path.join('versions', v), path.join(this.varopt, id, 'current'));
};
Unit.prototype.layouts = function (extra) {
    var self = this;
    return new L.Layouts(Object.assign({
        paths: { varopt: this.varopt, public: this.pub, deploy: this.deploy, mounts: this.mounts, bootId: this.bootId,
            root: this.wocRoot, run: this.run, proc: this.proc },
        log: function (l) { self.lines.push(l); },
        now: function () { return self.t; },
        alive: function (pid) { return !!self.alivePids[pid]; }
    }, extra || {}));
};
/* carplay.session, written by carplay's fake pid 4242 */
Unit.prototype.session = function (body) { write(path.join(this.run, 'carplay.session'), 'woclayoutsession 1\npid 4242\n' + body); };
Unit.prototype.catalogue = function () { try { return fs.readFileSync(path.join(this.wocRoot, 'layouts'), 'utf8'); } catch (e) { return null; } };
Unit.prototype.ids = function () { return L.readCatalogue(this.catalogue()).ids; };

/* ---- validation and compile ---- */
ok('validate: a good layout', L.validate('my_app', WIDE) === null);
ok('validate: odd w, a safe area outside, too small, a bad name, the reserved owner',
   L.validate('a', { name: 'x', w: 101, h: 100, safe: { w: 8, h: 16, x: 0, y: 0 } }) &&
   L.validate('a', { name: 'x', w: 100, h: 100, safe: { w: 8, h: 16, x: 96, y: 0 } }) &&
   L.validate('a', { name: 'x', w: 100, h: 100, safe: { w: 6, h: 16, x: 0, y: 0 } }) &&
   L.validate('a', { name: 'X', w: 100, h: 100, safe: { w: 8, h: 16, x: 0, y: 0 } }) &&
   L.validate('woc', { name: 'x', w: 100, h: 100, safe: { w: 8, h: 16, x: 0, y: 0 } }) &&
   L.validate('a', { name: 'x', w: 1922, h: 100, safe: { w: 8, h: 16, x: 0, y: 0 } }));
var pf = L.parseFile('a', JSON.stringify({ version: 1, layouts: [WIDE, WIDE, { name: 'bad' }] }));
ok('a file: one taken, a name twice and a bad one refused with reasons',
   pf.layouts.length === 1 && pf.refusals.length === 2 && pf.refusals[0].reason === 'declared twice');
ok('a file that is not version 1 refused whole', L.parseFile('a', '{"layouts":[]}').refusals.length === 1);

var c = L.compile({
    zeta: { declared: [WIDE], runtime: [] },
    alpha: { declared: [Object.assign({}, WIDE, { name: 'same' }), ROUND], runtime: [Object.assign({}, ROUND, { name: 'wide2' })] }
});
ok('compile: identical geometry shares an area; areas by their first id, each area\'s ids sorted',
   c.keys.length === 2 && c.ids.join(',') === 'alpha/round,alpha/wide2,alpha/same,zeta/wide', c.ids.join(','));
var r2 = L.compile({ a: { declared: [WIDE], runtime: [WIDE] } });
ok('compile: a runtime layout of a declared name refused', r2.ids.length === 1 && r2.refusals[0].id === 'a/wide');
function many(prefix, n) {
    var out = [];
    for (var i = 0; i < n; i++) out.push({ name: prefix + i, w: 64 + 2 * (i % 929), h: 32 + 2 * Math.floor(i / 929), safe: { w: 8, h: 16, x: 0, y: 0 } });
    return out;
}
var full = L.compile({ b: { declared: many('l', 5), runtime: [] } }, 3);
ok('compile: past the limit the rest refused, with the reason', full.keys.length === 3 && full.refusals.length === 2 &&
   /at most 5 layouts/.test(full.refusals[0].reason), JSON.stringify(full.refusals));
var real = L.compile({ b: { declared: many('l', 2000), runtime: [] } });
ok('compile: 2000 distinct layouts: 1998 kept beside the two built-ins', real.keys.length === 1998 && real.refusals.length === 2);

/* ---- the lifecycle ---- */
var u = new Unit();
u.app('com.ex.wide', 20001, [WIDE]);
u.tool('cluster-ex', '1.0.0', [ROUND]);
mkdirp(path.join(u.varopt, 'iteriodev-carkey'));
var lay = u.layouts();
lay.check();
ok('installed app and tool: their layouts in the catalogue', u.ids().join(',') === 'cluster-ex/round,com.ex.wide/wide', u.ids());
var cat1 = u.catalogue();
ok('the catalogue: woclayouts 1, gen, layout lines, end; readable by carplay', /^woclayouts 1\ngen [0-9a-f]{16}\nlayout cluster-ex\/round 800 600 600 500 100 50\nlayout com.ex.wide\/wide 1632 720 1000 560 316 80\nend\n$/.test(cat1) &&
   (fs.statSync(path.join(u.wocRoot, 'layouts')).mode & 0o777) === 0o644, cat1);
var m1 = fs.statSync(path.join(u.wocRoot, 'layouts')).mtimeMs, ino1 = fs.statSync(path.join(u.wocRoot, 'layouts')).ino;
var s1 = fs.statSync(path.join(u.wocRoot, 'layout-owners.json')).ino;
lay.check();
ok('a check that changes nothing writes nothing (no flash write)', fs.statSync(path.join(u.wocRoot, 'layouts')).ino === ino1 &&
   fs.statSync(path.join(u.wocRoot, 'layouts')).mtimeMs === m1 && fs.statSync(path.join(u.wocRoot, 'layout-owners.json')).ino === s1);

/* state 2a: update in MainApp: entry and source/ gone, lock live */
var src = path.join(u.pub, 'oap', 'oap_20001', 'source');
rmrf(src);
rmrf(path.join(u.reg, 'com.ex.wide.json'));
u.lock(4242);
u.state({ apps: { 'com.ex.wide': { uid: 20001, version: '1.0.0' } }, inflight: { id: 'com.ex.wide', version: '1.1.0' } });
u.t += 60000;
ok('mid-update, the lock live: nothing decided', lay.check() === false && u.ids().length === 2);
u.t += 60000;
lay.check();
ok('still: kept', u.ids().length === 2);
/* power cut during it: the lock stale (another boot), inflight kept */
write(path.join(u.deploy, 'lock'), '4242 boot-0\n');
u.t += 60000;
lay.check();
u.t += 60000;
lay.check();
ok('interrupted update (stale lock, inflight): kept from patchd\'s own copy', u.ids().indexOf('com.ex.wide/wide') >= 0);
/* 2e: power cut during a reinstall: apps gone, data_stash kept */
u.state({ apps: {}, data_stash: { 'com.ex.wide': { home: 'x' } } });
u.t += 60000; lay.check(); u.t += 60000; lay.check();
ok('interrupted reinstall (data_stash): kept', u.ids().indexOf('com.ex.wide/wide') >= 0);
u.state({ apps: {}, data_stash: { 'com.ex.wide': { drop: true } } });
u.t += 1000;
lay.check();
ok('data_stash marked drop, first check: not dropped yet', u.ids().indexOf('com.ex.wide/wide') >= 0);
/* the app back under a new uid: keyed by id */
u.app('com.ex.wide', 20007, [WIDE]);
u.state({ apps: { 'com.ex.wide': { uid: 20007 } } });
u.t += 40000;
lay.check();
ok('back under a new uid: kept (by id), nothing dropped', u.ids().indexOf('com.ex.wide/wide') >= 0 && !lay.goneAt['com.ex.wide']);

/* state 7: a leftover home names the app, no entry */
rmrf(path.join(u.reg, 'com.ex.wide.json'));
u.state({ apps: {} });
u.t += 1000;
lay.check();
ok('a leftover home does not count as installed: gone at the first check, kept until confirmed',
   u.ids().indexOf('com.ex.wide/wide') >= 0 && lay.goneAt['com.ex.wide'] !== undefined);
u.t += 10000;
lay.check();
ok('gone again 10 s later: still kept', u.ids().indexOf('com.ex.wide/wide') >= 0);
u.lock(5151);
u.t += 30000;
lay.check();
ok('a live lock between: the confirmation starts over', lay.goneAt['com.ex.wide'] === undefined && u.ids().indexOf('com.ex.wide/wide') >= 0);
u.lock(null);
u.t += 1000; lay.check();
u.t += 30000; lay.check();
ok('uninstalled (4): dropped after two checks 30 s apart with the lock free', u.ids().join(',') === 'cluster-ex/round', u.ids());
ok('the drop logged', u.lines.some(function (l) { return /com.ex.wide was removed/.test(l); }));

/* a registry entry that does not parse: undecided, kept */
u.app('com.ex.bad', 20010, [Object.assign({}, WIDE, { name: 'b' })]);
lay.check();
write(path.join(u.reg, 'com.ex.bad.json'), '{"userId":');
u.t += 1000; lay.check(); u.t += 40000; lay.check();
ok('a registry entry that does not parse: kept', u.ids().indexOf('com.ex.bad/b') >= 0);

/* tools: markers */
var troot = path.join(u.varopt, 'cluster-ex');
fs.renameSync(path.join(troot, 'versions', '1.0.0'), path.join(troot, 'versions', '1.0.0.old-77'));
u.t += 1000; lay.check(); u.t += 40000; lay.check();
ok('a tool with its version folder .old- (current dangling): kept', u.ids().indexOf('cluster-ex/round') >= 0);
fs.renameSync(path.join(troot, 'versions', '1.0.0.old-77'), path.join(troot, 'versions', '1.0.0.partial-78'));
u.t += 1000; lay.check(); u.t += 40000; lay.check();
ok('.partial-: kept', u.ids().indexOf('cluster-ex/round') >= 0);
rmrf(path.join(troot, 'versions'));
fs.symlinkSync('versions/1.1.0', path.join(troot, 'current.new'));
u.t += 1000; lay.check(); u.t += 40000; lay.check();
ok('current.new: kept', u.ids().indexOf('cluster-ex/round') >= 0);
rmrf(path.join(troot, 'current.new'));
write(path.join(troot, 'current.legacy-9', 'component.json'), { id: 'cluster-ex' });
u.t += 1000; lay.check(); u.t += 40000; lay.check();
ok('current.legacy-: kept', u.ids().indexOf('cluster-ex/round') >= 0);
u.tool('cluster-ex', '1.1.0', [ROUND, Object.assign({}, ROUND, { name: 'tall', h: 720 })]);
rmrf(path.join(troot, 'current.legacy-9'));
lay.check();
ok('a tool\'s update: its new version\'s layouts', u.ids().indexOf('cluster-ex/tall') >= 0);
rmrf(troot);
u.t += 1000; lay.check(); u.t += 40000; lay.check();
ok('a tool uninstalled (its folder gone): dropped', u.ids().indexOf('cluster-ex/round') < 0 && u.ids().indexOf('cluster-ex/tall') < 0);
ok('a folder of /var/opt without current is no tool', lay.owners['iteriodev-carkey'] === undefined);

/* the storage gate */
u.app('com.ex.two', 20011, [ROUND]);
lay.check();
u.mount(false);
rmrf(path.join(u.reg, 'com.ex.two.json'));
u.t += 1000; lay.check(); u.t += 40000; lay.check();
ok('/var/opt/public not mounted: nothing decided, kept', u.ids().indexOf('com.ex.two/round') >= 0 &&
   u.lines.some(function (l) { return /waiting for/.test(l); }));
u.mount(true);
u.state('{"apps":');
u.t += 1000; lay.check(); u.t += 40000; lay.check();
ok('state.json that does not parse: nothing decided', u.ids().indexOf('com.ex.two/round') >= 0);

/* patchd's copy survives a restart: the store */
u.state({ apps: { 'com.ex.two': {} } });
var again = u.layouts();
ok('a new patchd reads its owners back', again.owners['com.ex.two'] && again.owners['com.ex.two'].declared[0].name === 'round');

/* runtime layouts */
u.app('com.ex.rt', 20012);
lay.check();
ok('runtime: taken for an installed app', lay.setRuntime('com.ex.rt', 'app', [WIDE]) === null && u.ids().indexOf('com.ex.rt/wide') >= 0);
ok('runtime: a bad layout refused whole', /w must be/.test(lay.setRuntime('com.ex.rt', 'app', [{ name: 'x', w: 3, h: 3, safe: {} }])) &&
   u.ids().indexOf('com.ex.rt/wide') >= 0);
ok('runtime: cleared', lay.setRuntime('com.ex.rt', 'app', []) === null && u.ids().indexOf('com.ex.rt/wide') < 0);

/* a write that fails: the error, nothing taken */
lay.setRuntime('com.ex.rt', 'app', [WIDE]);
var catPath = path.join(u.wocRoot, 'layouts'), catText = u.catalogue();
fs.unlinkSync(catPath);
fs.mkdirSync(catPath);
fs.writeFileSync(path.join(catPath, 'x'), '');
var failedWhy = lay.setRuntime('com.ex.rt', 'app', [ROUND]);
ok('runtime: a catalogue that cannot be written: the error, the previous runtime layouts kept',
   /could not be written/.test(failedWhy || '') && lay.owners['com.ex.rt'].runtime.map(function (l) { return l.name; }).join(',') === 'wide', failedWhy);
fs.unlinkSync(path.join(catPath, 'x'));
fs.rmdirSync(catPath);
fs.writeFileSync(catPath, catText);
/* owners and names an object has as its own properties */
['constructor', 'tostring'].forEach(function (id) {
    u.app(id, 20030 + id.length);
    lay.check();
    var why = lay.setRuntime(id, 'app', [Object.assign({}, WIDE, { name: 'constructor' })]);
    ok('runtime: an owner ' + id + ' with a layout named constructor taken', why === null && u.ids().indexOf(id + '/constructor') >= 0, why);
    ok('runtime: ' + id + ' cleared', lay.setRuntime(id, 'app', []) === null && u.ids().indexOf(id + '/constructor') < 0);
});
ok('a layout named __proto__ or toString refused by its name',
   /name must match/.test(L.validate('a', Object.assign({}, WIDE, { name: '__proto__' }))) &&
   /name must match/.test(L.validate('a', Object.assign({}, WIDE, { name: 'toString' }))));
var protoFile = L.parseFile('a', '{"version":1,"layouts":[' + JSON.stringify(Object.assign({}, WIDE, { name: 'constructor' })) + ']}');
ok('a file declaring constructor: taken', protoFile.layouts.length === 1 && !protoFile.refusals.length, JSON.stringify(protoFile.refusals));

/* pending */
lay.setRuntime('com.ex.rt', 'app', [WIDE]);
u.session('gen builtin\narea 0 1088 480 0 0 8 368 534 72 woc/map\narea 1 1920 720 0 0 1920 720 0 0 woc/panel\nend\n');
var li = lay.list(true);
ok('pending: a CarPlay session without a layout of the catalogue', li.pending && li.waiting_for_connection.indexOf('com.ex.rt/wide') >= 0);
ok('not pending with no phone', !lay.list(false).pending);
var gen = L.readCatalogue(u.catalogue()).gen;
var areas = 'area 0 1088 480 0 0 8 368 534 72 woc/map\narea 1 1920 720 0 0 1920 720 0 0 woc/panel\n';
var n = 2;
L.readCatalogue(u.catalogue()).ids.forEach(function (id) { areas += 'area ' + (n++) + ' 64 32 0 0 8 16 0 0 ' + id + '\n'; });
u.session('gen ' + gen + '\n' + areas + 'end\n');
ok('not pending once the session has the catalogue', !lay.list(true).pending);
u.session('off gate closed\nend\n');
ok('not pending when the session declares no areas (an older render)', !lay.list(true).pending);
u.session('gen builtin\narea 0 1088 480 0 0 8 368 534 72 woc/map\narea 1 1920 720 0 0 1920 720 0 0 woc/panel\nend\n');
ok('pending again with a session of carplay\'s lacking the catalogue', lay.list(true).pending);
write(path.join(u.proc, '4242', 'comm'), 'other\n');
var stale = lay.list(true);
ok('not pending while the session\'s writer is another process (a stale file)', !stale.pending && stale.session.stale && !stale.session.exists);
rmrf(path.join(u.proc, '4242'));
ok('not pending while the session\'s writer is gone', !lay.list(true).pending);
write(path.join(u.run, 'carplay.session'), 'woclayoutsession 1\ngen builtin\narea 0 1088 480 0 0 8 368 534 72 woc/map\nend\n');
ok('not pending for a session file without its writer\'s pid', !lay.list(true).pending);
write(path.join(u.proc, '4242', 'comm'), 'carplay\n');
lay.stop();
again.stop();

/* the renderer's video layer sizes; the preloads' limits */
ok('validate: a width not a multiple of 4 refused', /multiple of 4/.test(L.validate('a', Object.assign({}, WIDE, { w: 1634 }))));
var PANEL = { name: 'full', w: 1920, h: 720, safe: { w: 1920, h: 720, x: 0, y: 0 } };
var pa = L.compile({ a: { declared: [PANEL, ROUND, WIDE], runtime: [] } }, 1);
ok('compile: a layout of woc/panel\'s geometry takes no area of its own', pa.ids.join(',') === 'a/full,a/round' && pa.refusals.length === 1 &&
   pa.refusals[0].id === 'a/wide', pa.ids.join(','));
function aliases(n, len) {
    var out = [];
    for (var i = 0; i < n; i++) out.push({ name: ('n' + i + 'x'.repeat(32)).slice(0, len), w: 800, h: 600, safe: { w: 600, h: 500, x: 100, y: 50 } });
    return out;
}
var lines = L.compile({ a: { declared: aliases(8193, 8), runtime: [] } });
ok('compile: at most 8192 layouts in the file, the rest refused each with its reason', lines.ids.length === 8192 && lines.refusals.length === 1 &&
   /at most 8192 layouts/.test(lines.refusals[0].reason), lines.ids.length + ' ' + lines.refusals.length);
var longOwner = 'o'.repeat(64);
var big = L.compile({ [longOwner]: { declared: aliases(8192, 32), runtime: [] } });
var bigText = L.catalogueText(big.lines).text;
ok('compile: the file never past 1 MiB, the rest refused each with its reason', Buffer.byteLength(bigText) <= 1024 * 1024 &&
   big.refusals.length > 0 && big.ids.length + big.refusals.length === 8192, Buffer.byteLength(bigText) + ' ' + big.refusals.length);

var w = new Unit();
w.app('com.ex.w', 20101, [WIDE]);
var lw = w.layouts();
lw.check();
ok('a check: the app\'s layout', w.ids().join(',') === 'com.ex.w/wide');
w.app('com.ex.w', 20101, [ROUND]);
w.lock(5151);
ok('the Store\'s lock live: nothing decided', lw.check() === false && w.ids().join(',') === 'com.ex.w/wide', w.ids());
w.lock(null);
lw.check();
ok('the next check: decided', w.ids().join(',') === 'com.ex.w/round', w.ids());
rmrf(path.join(w.pub, 'oap', 'oap_20101', 'source', L.FILE_NAME));
w.state({ apps: { 'com.ex.w': {} }, inflight: { id: 'com.ex.w', version: '2' } });
lw.check();
ok('its file missing while the Store updates it: its layouts kept', w.ids().join(',') === 'com.ex.w/round', w.ids());
w.state({ apps: { 'com.ex.w': {} } });
lw.check();
ok('its file missing otherwise: its layouts gone, no empty entry kept', w.ids().length === 0 && lw.owners['com.ex.w'] === undefined &&
   !/com\.ex\.w/.test(fs.readFileSync(path.join(w.wocRoot, 'layout-owners.json'), 'utf8')));
w.app('com.ex.w', 20101, [WIDE]);
lw.check();
ok('runtime: taken beside its file\'s', lw.setRuntime('com.ex.w', 'app', [ROUND]) === null && w.ids().join(',') === 'com.ex.w/round,com.ex.w/wide');
var why = lw.setRuntime('com.ex.w', 'app', [Object.assign({}, ROUND, { name: 'wide' })]);
ok('runtime: one the catalogue refuses reported, the previous runtime layouts kept', /also in its/.test(why || '') &&
   w.ids().join(',') === 'com.ex.w/round,com.ex.w/wide', why + ' ' + w.ids());
var wgen = L.readCatalogue(w.catalogue()).gen;
var sameIds = 'area 0 1088 480 0 0 8 368 534 72 woc/map\narea 1 1920 720 0 0 1920 720 0 0 woc/panel\n' +
    'area 2 1632 720 0 0 1000 560 316 80 com.ex.w/round\narea 3 800 600 0 0 600 500 100 50 com.ex.w/wide\n';
w.session('gen 0123456789abcdef\n' + sameIds + 'end\n');
var lsw = lw.list(true);
ok('pending: the same ids at another geometry', lsw.pending && lsw.waiting_for_connection.length === 2, JSON.stringify(lsw.waiting_for_connection));
w.session('gen builtin fallback ' + wgen +
    '\narea 0 1088 480 0 0 8 368 534 72 woc/map\narea 1 1920 720 0 0 1920 720 0 0 woc/panel\nend\n');
ok('not pending when the built-ins stand in for the catalogue (refused or not read)', !lw.list(true).pending &&
   lw.list(true).session.fallback === wgen);
w.session('gen builtin fallback 0123456789abcdef' +
    '\narea 0 1088 480 0 0 8 368 534 72 woc/map\narea 1 1920 720 0 0 1920 720 0 0 woc/panel\nend\n');
ok('pending when they stood in for another catalogue', lw.list(true).pending);
fs.unlinkSync(path.join(w.run, 'carplay.session'));
var aaBuiltins = 'woclayoutsession 1\npid 4343\nstream 1920 1080\ngen builtin\narea 0 1280 564 0 0 592 432 336 84 woc/map\n' +
    'area 1 1920 720 0 0 1920 720 0 0 woc/panel\nend\n';
write(path.join(w.run, 'aa.session'), aaBuiltins);
var la = lw.list(false, true);
ok('pending: an Android Auto session without the catalogue\'s layouts', la.pending && la.aa_waiting_for_connection.length === 2 &&
   la.aa_session.declared, JSON.stringify(la.aa_waiting_for_connection));
ok('not pending with no Android Auto phone', !lw.list(false, false).pending);
write(path.join(w.run, 'aa.session'), aaBuiltins.replace('pid 4343', 'pid 4242'));
var laStale = lw.list(false, true);
ok('not pending while aa.session\'s writer is not aapd (a stale file)', !laStale.pending && laStale.aa_session.stale);
write(path.join(w.run, 'aa.session'), 'woclayoutsession 1\npid 4343\nstream 1920 1080\ngen builtin fallback ' + wgen +
    '\narea 0 1280 564 0 0 592 432 336 84 woc/map\narea 1 1920 720 0 0 1920 720 0 0 woc/panel\nend\n');
ok('not pending when aapd\'s built-ins stand in for the catalogue', !lw.list(false, true).pending);
lw.stop();

/* the owners file failing: the error, the owners before kept */
var f = new Unit();
f.app('m.app', 20201);
var lf = f.layouts();
lf.check();
lf.setRuntime('m.app', 'app', [ROUND]);
var ownersPath = path.join(f.wocRoot, 'layout-owners.json'), ownersText = fs.readFileSync(ownersPath, 'utf8');
fs.unlinkSync(ownersPath);
fs.mkdirSync(ownersPath);
fs.writeFileSync(path.join(ownersPath, 'x'), '');
var fwhy = lf.setRuntime('m.app', 'app', [WIDE]);
ok('the owners file failing: the error, the owners before kept', /owners file could not be written/.test(fwhy || '') &&
   lf.owners['m.app'].runtime.map(function (l) { return l.name; }).join(',') === 'round', fwhy);
fs.unlinkSync(path.join(ownersPath, 'x'));
fs.rmdirSync(ownersPath);
fs.writeFileSync(ownersPath, ownersText);
lf.stop();

/* the catalogue goes when nothing is left */
var u2 = new Unit();
u2.app('a.b', 20020, [WIDE]);
var l2 = u2.layouts();
l2.check();
rmrf(path.join(u2.reg, 'a.b.json'));
u2.t += 1000; l2.check(); u2.t += 40000; l2.check();
ok('no layout left: no catalogue file (built-ins only)', u2.catalogue() === null);
l2.stop();

/* ---- claims ---- */
var cdir = tmp.dir(), t = 0, me = process.getuid();
var owners = { 'my.app': { kind: 'app', uid: me }, 'other.app': { kind: 'app', uid: me + 1 }, 'a-tool': { kind: 'tool', uid: 0 } };
var cl = new C.Claims({ dir: cdir, now: function () { return t; }, owner: function (o) { return owners[o] || null; } });
var a = cl.ask('my.app', { cmd: 'layout-set', layouts: [WIDE] });
ok('a code: 32 hex, its file in the claims folder', /^[0-9a-f]{32}$/.test(a.code) && a.path === path.join(cdir, a.code));
fs.writeFileSync(a.path, '');
var res = cl.redeem(a.code);
ok('the owner\'s uid: taken, the file gone', res.owner === 'my.app' && res.what.layouts.length === 1 && !fs.existsSync(a.path));
ok('the same code again: refused (one time)', /no such code/.test(cl.redeem(a.code).reason));
var b = cl.ask('other.app', {});
fs.writeFileSync(b.path, '');
ok('another uid\'s claim: refused, the file gone', /belongs to uid/.test(cl.redeem(b.code).reason) && !fs.existsSync(b.path));
var tc = cl.ask('a-tool', {});
fs.writeFileSync(tc.path, '');
ok(me === 0 ? 'root for a tool: taken' : 'a tool needs uid 0: refused for this uid', me === 0 ? !cl.redeem(tc.code).reason : /belongs to uid/.test(cl.redeem(tc.code).reason));
var st = cl.ask('my.app', {});
fs.writeFileSync(st.path, '');
t += C.TTL_MS + 1;
cl.ask('my.app', {});
ok('a stale code: refused', /no such code|stale/.test(cl.redeem(st.code).reason) && !fs.existsSync(st.path));
var h = cl.ask('my.app', {});
var other = path.join(tmp.dir(), 'x');
fs.writeFileSync(other, '');
fs.linkSync(other, h.path);
ok('a hard link to another file: refused', /plain file of its own/.test(cl.redeem(h.code).reason));
var nf = cl.ask('my.app', {});
ok('no file: refused', /no claim file/.test(cl.redeem(nf.code).reason));
var gone = cl.ask('gone.app', {});
fs.writeFileSync(gone.path, '');
ok('an owner not installed: refused', /not installed/.test(cl.redeem(gone.code).reason));
ok('the last outcome kept for Save logs', cl.last && cl.last.ok === false && cl.last.owner === 'gone.app');

var dirc = cl.ask('my.app', {});
fs.mkdirSync(dirc.path);
fs.writeFileSync(path.join(dirc.path, 'inside'), '');
fs.symlinkSync(cdir, path.join(dirc.path, 'link'));
ok('a folder made under a code, holding something: refused, nothing in it touched',
   /plain file of its own/.test(cl.redeem(dirc.code).reason) && fs.existsSync(path.join(dirc.path, 'inside')) && fs.existsSync(cdir));
var empty = cl.ask('my.app', {});
fs.mkdirSync(empty.path);
ok('an empty folder made under a code: refused, removed', /plain file of its own/.test(cl.redeem(empty.code).reason) && !fs.existsSync(empty.path));
var linkc = cl.ask('my.app', {}), outside = tmp.dir();
fs.writeFileSync(path.join(outside, 'keep'), 'x');
fs.symlinkSync(outside, linkc.path);
ok('a link made under a code: refused, the link removed, what it points at kept',
   /plain file of its own/.test(cl.redeem(linkc.code).reason) && !fs.existsSync(linkc.path) && fs.existsSync(path.join(outside, 'keep')));
/* the folder swapped for a link to another folder right after it is looked
 * at: what that folder holds is never touched */
['redeem', 'forget'].forEach(function (how) {
    var sw = cl.ask('my.app', {}), away = tmp.dir(), lstat = fs.lstatSync, swapped = false;
    fs.mkdirSync(sw.path);
    fs.writeFileSync(path.join(away, 'keep'), 'x');
    fs.lstatSync = function (p) {
        var r = lstat.apply(fs, arguments);
        if (p === sw.path && !swapped) { swapped = true; fs.rmdirSync(sw.path); fs.symlinkSync(away, sw.path); }
        return r;
    };
    try {
        if (how === 'redeem') cl.redeem(sw.code);
        else cl.forget(sw.code);
    } finally { fs.lstatSync = lstat; }
    ok('a folder swapped for a link to another (' + how + '): that folder\'s files kept, the link removed',
       (swapped || how === 'forget') && fs.existsSync(path.join(away, 'keep')) && !fs.existsSync(sw.path));
});
/* at most MAX_OPEN codes open */
t += C.TTL_MS + 1;
var many = [];
for (var k = 0; k < C.MAX_OPEN; k++) many.push(cl.ask('my.app', {}));
var refusedAsk = cl.ask('my.app', {});
ok('past ' + C.MAX_OPEN + ' codes open: an ask refused with why, none of the others pushed out',
   /too many runtime registrations/.test(refusedAsk.reason) && !refusedAsk.code && many.every(function (m) { return cl.open[m.code]; }));
t += C.TTL_MS + 1;
/* codes and owners that are an object's own names */
ok('a code named like an object\'s property: no such code', /no such code/.test(cl.redeem('constructor').reason) &&
   /no such code/.test(cl.redeem('__proto__').reason));
var dstale = cl.ask('my.app', {});
fs.mkdirSync(dstale.path);
t += C.TTL_MS + 1;
cl.ask('my.app', {});
ok('a stale code\'s folder removed', !fs.existsSync(dstale.path));

process.stdout.write(passed + '/' + total + ' passed\n');
process.exit(passed === total ? 0 : 1);
