#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 sorinacio
/* patchd's map size ({"cmd":"map-size"}): no file before the grace after the
 * start ends, then the default; a request is written and in effect, a newer
 * one wins and the older comes back when the newer's connection closes or
 * gives it back; a bad request is refused and nothing written; a burst is
 * one write; the status carries the size, its owner and the ones waiting.
 * A patchd started again keeps the file it finds through its grace, goes on
 * from its seq, writes nothing for the same request asked again and the
 * default once the grace ends with none.
 *
 *   node patchd_map_size_test.js
 */
'use strict';
var cp = require('child_process');
var fs = require('fs');
var net = require('net');
var path = require('path');
var tmp = require('./tmp.js');

var PATCHD = path.join(__dirname, '..', 'patchd.js');
var dir = tmp.dir();
var SOCK = path.join(dir, 'sock', 'patch.sock');
var FILE = path.join(dir, 'run', 'map-size');
var GRACE_MS = 600, SETTLE_MS = 100;

var ENV = Object.assign({}, process.env, {
        WOC_PATCH_SOCK: SOCK,
        WOC_PATCH_GROUP: '',
        WOC_LOCAL_CONF: path.join(dir, 'local.conf'),
        WOC_STATE_DIR: dir,
        WOC_PRELOAD_DIR: path.join(dir, 'run'),
        WOC_MAP_SIZE_FILE: FILE,
        WOC_MAP_SIZE_GRACE_MS: String(GRACE_MS),
        WOC_MAP_SIZE_SETTLE_MS: String(SETTLE_MS),
        WOC_CARPLAY: path.join(dir, 'no-carplay'),
        WOC_AAPD: path.join(dir, 'no-aapd'),
        WOC_STREAM_STATE: path.join(dir, 'no-stream.json'),
        WOC_RESYNC_FILE: path.join(dir, 'resync.json'),
        WOC_RECMGR_CONF: path.join(dir, 'no-recmgr'),
        WOC_RECMGR_AT_BOOT: path.join(dir, 'no-recmgr-at-boot.json'),
        WOC_PROC_STAT: path.join(dir, 'no-stat'),
        WOC_BOOT_ID: path.join(dir, 'no-boot-id'),
        WOC_MOUNT: path.join(dir, 'no-mount'),
        WOC_PROC_MOUNTS: path.join(dir, 'no-mounts'),
        WOC_CAPTURE_SOCK: path.join(dir, 'no-capture.sock'),
        WOC_DLT_RECEIVE: path.join(dir, 'no-dlt-receive'),
        WOC_DLT_RETRY_MS: '600000',
        WOC_REMOUNT_LOCK: path.join(dir, 'remount.lock'),
});
var out = '';
function start() {
    var c = cp.spawn(process.execPath, [PATCHD], { env: ENV, stdio: ['ignore', 'pipe', 'pipe'] });
    c.stdout.on('data', function (d) { out += d; });
    c.stderr.on('data', function (d) { out += d; });
    return c;
}
function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
async function listening(n) { for (var t = 0; t < 5000 && out.split('patchd listening').length < n + 1; t += 50) await sleep(50); }

/* A connection held open, as an app's: ask() resolves to the next
 * map-size-reply; statuses collects the status messages. */
function client() {
    return new Promise(function (resolve, reject) {
        var s = net.connect(SOCK), buf = '', waiters = [], c = { statuses: [] };
        s.setEncoding('utf8');
        s.on('data', function (d) {
            buf += d;
            var i;
            while ((i = buf.indexOf('\n')) >= 0) {
                var m = null;
                try { m = JSON.parse(buf.slice(0, i)); } catch (e) {}
                buf = buf.slice(i + 1);
                if (m && m.ev === 'map-size-reply' && waiters.length) waiters.shift()(m);
                if (m && m.ev === 'status') c.statuses.push(m);
            }
        });
        s.on('error', reject);
        c.ask = function (obj) {
            return new Promise(function (res, rej) {
                waiters.push(res);
                s.write(JSON.stringify(Object.assign({ cmd: 'map-size' }, obj)) + '\n');
                setTimeout(function () { rej(new Error('no map-size-reply to ' + JSON.stringify(obj))); }, 5000);
            });
        };
        c.close = function () { s.end(); };
        s.on('connect', function () { resolve(c); });
    });
}
function file() { try { return fs.readFileSync(FILE, 'utf8'); } catch (e) { return null; } }
function line(text, key) { var m = new RegExp('^' + key + ' (.*)$', 'm').exec(text || ''); return m ? m[1] : null; }

var passed = 0, total = 0;
function ok(name, cond, detail) {
    total++;
    if (cond) passed++;
    process.stdout.write((cond ? 'ok   ' : 'FAIL ') + name + (detail !== undefined && !cond ? '  — ' + detail : '') + '\n');
}

(async function () {
    var p = start();
    await listening(1);
    ok('no file during the grace', file() === null);
    await sleep(GRACE_MS + SETTLE_MS + 200);
    var f = file();
    ok('after the grace: the default, no owner', line(f, 'size') === '1088 480' && line(f, 'owner') === '-', f);
    ok('the file whole: seq and end the same', line(f, 'seq') !== null && line(f, 'seq') === line(f, 'end'));
    ok('the file 0644', (fs.statSync(FILE).mode & 0o777) === 0o644);
    var seq0 = parseInt(line(f, 'seq'), 10);

    var A = await client(), B = await client();
    var r = await A.ask({ w: 1632, h: 720, safe: '504x440+286+0', owner: 'fullview' });
    f = file();
    ok('a request: in effect and written', r.ok && r.in_effect && line(f, 'size') === '1632 720' && line(f, 'owner') === 'fullview' &&
       line(f, 'cp_safe') === '504 440 286 0', JSON.stringify(r) + '\n' + f);
    ok('a new seq', parseInt(line(f, 'seq'), 10) === seq0 + 1);
    ok('the reply\'s status', r.map_size.size === '1632x720' && r.map_size.owner === 'fullview' && r.map_size.safe === '504x440+286+0');

    r = await B.ask({ w: 1088, h: 480, owner: 'maps' });
    f = file();
    ok('a newer request wins', r.in_effect && line(f, 'owner') === 'maps' && line(f, 'size') === '1088 480');
    ok('the older one waits', JSON.stringify(r.map_size.waiting) === '["fullview"]');

    r = await B.ask({ w: 1087, h: 480, owner: 'maps' });
    ok('a bad request is refused, nothing written', !r.ok && /even/.test(r.reason) && file() === f);
    r = await B.ask({ w: 1088, h: 480 });
    ok('a request without an owner is refused', !r.ok && /owner/.test(r.reason) && file() === f);

    var before = parseInt(line(file(), 'seq'), 10);
    B.close();
    await sleep(SETTLE_MS + 300);
    f = file();
    ok('the newer\'s connection closes: the older comes back', line(f, 'owner') === 'fullview' && line(f, 'size') === '1632 720', f);
    ok('one write for it', parseInt(line(f, 'seq'), 10) === before + 1);

    var C = await client();
    before = parseInt(line(file(), 'seq'), 10);
    var r1 = C.ask({ w: 1200, h: 480, owner: 'burst' }), r2 = C.ask({ w: null });
    r1 = await r1; r2 = await r2;
    f = file();
    ok('a burst (asked, given back) is one write, or none', parseInt(line(f, 'seq'), 10) <= before + 1 && line(f, 'owner') === 'fullview');
    ok('both replies follow it', r1.ok && r2.ok && !r1.in_effect && !r2.in_effect);
    C.close();

    r = await A.ask({ w: null });
    f = file();
    ok('given back: the default', r.ok && line(f, 'owner') === '-' && line(f, 'size') === '1088 480' && r.map_size.owner === null);
    var st = await new Promise(function (res) { setTimeout(function () { res(A.statuses[A.statuses.length - 1]); }, 200); });
    ok('the status carries map_size', st && st.map_size && st.map_size.size === '1088x480' && st.map_size.owner === null,
       JSON.stringify(st && st.map_size));

    /* patchd again, with a request in the file it finds. */
    r = await A.ask({ w: 1632, h: 720, owner: 'fullview' });
    var kept = file(), keptSeq = parseInt(line(kept, 'seq'), 10);
    A.close();
    p.kill('SIGTERM');
    await new Promise(function (res) { p.on('exit', res); });
    p = start();
    await listening(2);
    await sleep(GRACE_MS / 3);
    ok('started again: the file found stays during the grace', file() === kept);
    var A2 = await client();
    r = await A2.ask({ w: 1632, h: 720, owner: 'fullview' });
    ok('the same request asked again: nothing written', r.ok && r.in_effect && file() === kept);
    A2.close();
    await sleep(GRACE_MS + SETTLE_MS + 300);
    f = file();
    ok('its connection closed: the default, from the seq it found', line(f, 'owner') === '-' && parseInt(line(f, 'seq'), 10) === keptSeq + 1, f);

    p.kill('SIGTERM');
    process.stdout.write(passed + '/' + total + ' passed\n');
    process.exit(passed === total ? 0 : 1);
})().catch(function (e) { process.stdout.write('FAIL ' + e.stack + '\n' + out); process.exit(1); });
