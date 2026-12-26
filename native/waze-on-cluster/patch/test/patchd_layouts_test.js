#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
/* patchd's map layouts over patch.sock on a fake unit: an installed app's
 * cluster-map-layouts.json in the catalogue from the start; {"cmd":"layouts"}
 * lists it; an app registers a layout at runtime through
 * js/cluster_map_layouts.js (the claim file made as its own uid), clears
 * it; a registration naming another app's id is refused; the status's
 * layouts_pending false with no phone; the logs ring carries the layouts
 * and the last claim's outcome; a registration of 8000 layouts goes through,
 * a line longer than 1 MiB (in UTF-8 bytes) is answered with why and its
 * connection closed; a registration whose layouts nest
 * deeply is answered and patchd stays up; a line that is not a JSON object
 * with a string cmd is refused as not a JSON command; past 32 connections
 * the helper says Maps on cluster is not reachable. */
'use strict';
var cp = require('child_process');
var fs = require('fs');
var net = require('net');
var path = require('path');
var tmp = require('./tmp.js');
var helper = require('../../js/cluster_map_layouts.js');

var PATCHD = path.join(__dirname, '..', 'patchd.js');
var dir = tmp.dir();
var SOCK = path.join(dir, 'sock', 'patch.sock');
var LOGS_SOCK = path.join(dir, 'sock', 'logs.sock');
var varopt = path.join(dir, 'var', 'opt'), pub = path.join(varopt, 'public');
var reg = path.join(pub, 'oap', 'oap_12201', 'data', 'apps'), deploy = path.join(varopt, 'mgu-deploy');
var wocRoot = path.join(dir, 'woc'), run = path.join(dir, 'run');
var me = process.getuid();
function write(f, t) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, typeof t === 'string' ? t : JSON.stringify(t)); }
function app(id, uid, layouts) {
    write(path.join(reg, id + '.json'), { userId: uid });
    var src = path.join(pub, 'oap', 'oap_' + uid, 'source');
    write(path.join(src, 'package.json'), { name: id });
    if (layouts) write(path.join(src, 'cluster-map-layouts.json'), { version: 1, layouts: layouts });
}
var WIDE = { name: 'wide', w: 1632, h: 720, safe: { w: 1000, h: 560, x: 316, y: 80 } };
var TALL = { name: 'tall', w: 1088, h: 720, safe: { w: 600, h: 600, x: 244, y: 60 } };
app('com.ex.decl', me + 5, [WIDE]);
app('com.ex.me', me);
write(path.join(deploy, 'state.json'), { apps: {} });
fs.mkdirSync(wocRoot, { recursive: true });
fs.mkdirSync(run, { recursive: true });
write(path.join(dir, 'mounts'), 'none ' + pub + ' ecryptfs rw 0 0\n');

var ENV = require('./patchd_env.js')(dir, {
    WOC_PATCH_SOCK: SOCK, WOC_PATCH_LOGS_SOCK: LOGS_SOCK, WOC_PATCH_GROUP: '', WOC_PATCH_LOGS_GROUP: '',
    WOC_LOCAL_CONF: path.join(dir, 'local.conf'), WOC_STATE_DIR: dir,
    WOC_VAROPT: varopt, WOC_PUBLIC: pub, WOC_DEPLOY: deploy, WOC_LAYOUT_ROOT: wocRoot, WOC_LAYOUT_RUN: run,
    WOC_MOUNTS: path.join(dir, 'mounts'), WOC_CLAIMS_DIR: path.join(dir, 'claims')
});
var out = '';
var p = cp.spawn(process.execPath, [PATCHD], { env: ENV, stdio: ['ignore', 'pipe', 'pipe'] });
p.stdout.on('data', function (d) { out += d; });
p.stderr.on('data', function (d) { out += d; });

function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
function ask(obj, want, sock) {
    return new Promise(function (resolve, reject) {
        var s = net.connect(sock || SOCK), buf = '';
        s.setEncoding('utf8');
        s.on('connect', function () { s.write((typeof obj === 'string' ? obj : JSON.stringify(obj)) + '\n'); });
        s.on('data', function (d) {
            buf += d;
            var i;
            while ((i = buf.indexOf('\n')) >= 0) {
                var l = buf.slice(0, i), m = null;
                buf = buf.slice(i + 1);
                try { m = JSON.parse(l); } catch (e) {}
                if (m && want(m)) { s.end(); resolve(m); }
            }
        });
        s.on('error', reject);
        setTimeout(function () { reject(new Error('no reply to ' + obj.cmd)); }, 8000);
    });
}
function register(owner, layouts) {
    return new Promise(function (r) { helper.register(owner, layouts, function (e) { r(e); }, { sock: SOCK }); });
}
function clear(owner) {
    return new Promise(function (r) { helper.clear(owner, function (e) { r(e); }, { sock: SOCK }); });
}

var passed = 0, total = 0;
function ok(name, cond, detail) {
    total++;
    if (cond) passed++;
    process.stdout.write((cond ? 'ok   ' : 'FAIL ') + name + (cond || detail === undefined ? '' : ' (' + detail + ')') + '\n');
}
function catalogue() { try { return fs.readFileSync(path.join(wocRoot, 'layouts'), 'utf8'); } catch (e) { return ''; } }

(async function () {
    for (var t = 0; t < 5000 && out.split('patchd listening').length < 2; t += 50) await sleep(50);
    for (t = 0; t < 3000 && catalogue().indexOf('com.ex.decl/wide') < 0; t += 50) await sleep(50);
    ok('an installed app\'s declared layout in the catalogue at the start', /layout com.ex.decl\/wide 1632 720 1000 560 316 80/.test(catalogue()), catalogue());
    var claimsMode = fs.statSync(path.join(dir, 'claims')).mode & 0o7777;
    ok('the claims folder: mode 1770', claimsMode === 0o1770, claimsMode.toString(8));
    var l = await ask({ cmd: 'layouts' }, function (m) { return m.ev === 'layouts-reply'; });
    ok('layouts: the catalogue, no session, not pending', l.catalogue.layouts.join(',') === 'com.ex.decl/wide' && !l.session.exists &&
       l.pending === false && Array.isArray(l.refusals), JSON.stringify(l));
    var e = await register('com.ex.me', [TALL]);
    ok('the helper registers a runtime layout as the app\'s own uid', e === null && /com.ex.me\/tall/.test(catalogue()), e && e.message);
    ok('the claim file is gone', fs.readdirSync(path.join(dir, 'claims')).length === 0);
    e = await register('com.ex.decl', [TALL]);
    ok('a registration for another app\'s id refused', e && /belongs to uid/.test(e.message), e && e.message);
    e = await register('com.ex.nobody', [TALL]);
    ok('an owner not installed refused', e && /installed app or tool/.test(e.message), e && e.message);
    e = await register('com.ex.me', [{ name: 'bad', w: 3 }]);
    ok('a bad layout refused with the reason, the last ones kept', e && /w must be/.test(e.message) && /com.ex.me\/tall/.test(catalogue()), e && e.message);
    var st = await ask({ cmd: 'status' }, function (m) { return m.ev === 'status'; });
    ok('status: layouts_pending false with no phone', st.layouts_pending === false, JSON.stringify(st.layouts_pending));
    var logs = await ask({ cmd: 'logs' }, function (m) { return m.ev === 'logs'; }, LOGS_SOCK);
    ok('the logs ring: the catalogue and the last claim\'s outcome', logs.layouts && logs.layouts.catalogue.layouts.indexOf('com.ex.me/tall') >= 0 &&
       logs.layouts.claim && logs.layouts.claim.ok === false, JSON.stringify(logs.layouts));
    var many = [];
    for (var k = 0; k < 8000; k++) many.push({ name: ('n' + k + 'x'.repeat(32)).slice(0, 32), w: 1088, h: 720, safe: TALL.safe });
    e = await register('com.ex.me', many);
    ok('8000 layouts in one registration taken', e === null && catalogue().split('\nlayout com.ex.me/').length === 8001, e && e.message);
    for (k = 8000; k < 11000; k++) many.push({ name: ('n' + k + 'x'.repeat(32)).slice(0, 32), w: 1088, h: 720, safe: TALL.safe });
    e = await register('com.ex.me', many);
    ok('a registration longer than a layout-set line: refused with why, the last ones kept',
       e && /a line longer than 1048576 bytes/.test(e.message) && catalogue().split('\nlayout com.ex.me/').length === 8001, e && e.message);
    var raw = await new Promise(function (resolve, reject) {
        var s = net.connect(SOCK), buf = '', got = [];
        s.setEncoding('utf8');
        s.on('connect', function () { s.write('{"cmd":"status","x":"' + 'y'.repeat(1100000) + '"}\n{"cmd":"layouts"}\n'); });
        s.on('data', function (d) {
            buf += d;
            var i;
            while ((i = buf.indexOf('\n')) >= 0) {
                var m = null;
                try { m = JSON.parse(buf.slice(0, i)); } catch (x) {}
                buf = buf.slice(i + 1);
                if (m && (m.ev === 'refused' || m.ev === 'layouts-reply')) got.push(m);
            }
        });
        s.on('close', function () { resolve(got); });
        s.on('error', function () {});
        setTimeout(function () { reject(new Error('the connection not closed after a line too long')); }, 8000);
    });
    ok('a line too long: answered, the connection closed',
       raw.length === 1 && raw[0].ev === 'refused' && raw[0].cmd === null && /longer than 1048576/.test(raw[0].reason), JSON.stringify(raw).slice(0, 300));
    var wideSet = await ask({ cmd: 'layout-set', owner: 'com.ex.me', layouts: [TALL], x: '\u00e9'.repeat(600000) },
        function (m) { return m.ev === 'layout-claim' || m.ev === 'refused' || m.ev === 'layout-set-reply'; });
    ok('a layout-set of 600000 characters in 1.2 MB: refused, by its bytes', wideSet.ev === 'refused' && /longer than 1048576 bytes/.test(wideSet.reason),
       JSON.stringify(wideSet).slice(0, 200));
    var deep = '{"cmd":"layout-set","owner":"com.ex.me","layouts":[' + '['.repeat(200000) + ']'.repeat(200000) + ']}';
    var deepReply = await ask(deep, function (m) { return /^layout-(claim|set-reply)$/.test(m.ev) || m.ev === 'refused'; });
    var after = await ask({ cmd: 'layouts' }, function (m) { return m.ev === 'layouts-reply'; });
    ok('a registration nesting 200000 lists deep: answered, patchd still up', !!deepReply && after.ev === 'layouts-reply', JSON.stringify(deepReply).slice(0, 200));
    var broken = await ask('{"cmd":"layout-set","owner":', function (m) { return m.ev === 'refused'; });
    ok('a line that is not JSON: refused with why', broken.cmd === null && /not a JSON command/.test(broken.reason),
       JSON.stringify(broken).slice(0, 200));
    var notCommands = ['[{"cmd":"layouts"}]', '42', '"layouts"', 'null', 'false', 'true', '{"cmd":7}', '{}'], wrongly = [];
    for (k = 0; k < notCommands.length; k++) {
        var nc = await ask(notCommands[k], function (m) { return m.ev === 'refused' || m.ev === 'layouts-reply'; });
        if (!(nc.ev === 'refused' && nc.cmd === null && /not a JSON command/.test(nc.reason))) wrongly.push(notCommands[k] + ' -> ' + JSON.stringify(nc));
    }
    ok('JSON that is not an object with a string cmd: refused as not a JSON command', wrongly.length === 0, wrongly.join('; '));
    var socks = [];
    function hold() { var hs = net.connect(SOCK); hs.on('error', function () {}); socks.push(hs); return hs; }
    for (k = 0; k < 40; k++) hold();
    await sleep(500);
    var closedCount = socks.filter(function (s) { return s.destroyed; }).length;
    /* every place taken (an earlier connection of this test may have
     * closed since): connections held until one is closed */
    for (k = 0; k < 40; k++) { var last = hold(); await sleep(50); if (last.destroyed) break; }
    var helperErr = await register('com.ex.me', [TALL]);
    socks.forEach(function (s) { s.destroy(); });
    /* an earlier connection of this test may not have closed yet */
    ok('patch.sock: at most 32 connections at once', closedCount >= 8 && closedCount <= 12, closedCount + ' closed');
    ok('past them the helper says Maps on cluster is not reachable', helperErr && /not reachable/.test(helperErr.message), helperErr && helperErr.message);
    await sleep(200);
    e = await clear('com.ex.me');
    ok('cleared: gone from the catalogue', e === null && !/com.ex.me\//.test(catalogue()), e && e.message);
    p.kill('SIGTERM');
    process.stdout.write(passed + '/' + total + ' passed\n');
    process.exit(passed === total ? 0 : 1);
})().catch(function (err) {
    process.stdout.write('FAIL ' + err.message + '\n' + out);
    p.kill('SIGKILL');
    process.exit(1);
});
