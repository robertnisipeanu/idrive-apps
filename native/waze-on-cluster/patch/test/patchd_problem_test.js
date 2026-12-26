#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
/* The problem patchd keeps for the Store's row (STATUS_FILE's "problem"),
 * with fake patchers (WOC_CARPLAY_PATCHER, WOC_AAPD_PATCHER) and fake
 * in-memory records: a patch the owner has on whose patcher cannot load a
 * module of its own, or throws after its first lines, is a problem,
 * written once both patches were read; a status read that says the same
 * does not write the file again; a head unit or coding the tool refuses,
 * a patch the owner removed, a plan cut short, waiting to be planned again
 * or cut off by its timeout, a plan waiting for the next start and a
 * patcher killed by a signal (a read that concluded nothing) are none;
 * both patches with the same reason make one line; a plan that failed
 * (the Patch button's too), or an arm that failed, is one; a record
 * another program changes is read again without a status request; a patch
 * that works again removes the field, keeping the file's other fields, and
 * the file goes when nothing is left. */
'use strict';
var car = require('./head_unit_env.js');   /* a HIGH head unit coded high_4_1 */
var cp = require('child_process');
var crypto = require('crypto');
var fs = require('fs');
var net = require('net');
var path = require('path');
var tmp = require('./tmp.js');

var PATCHD = path.join(__dirname, '..', 'patchd.js');
var dir = tmp.dir();
var VAR = path.join(dir, 'var');
var STATUS = path.join(VAR, 'status.json');
var SOCK = path.join(dir, 'sock', 'patch.sock');
var CARPLAY = path.join(dir, 'carplay');
var AAPD = path.join(dir, 'aapd');
var MODE = path.join(dir, 'mode');      /* the fake carplay patcher's behaviour */
var AA_MODE = path.join(dir, 'aa-mode');
var BIN = path.join(dir, 'bin');
var PATCHERS = path.join(dir, 'patchers');
[VAR, BIN, PATCHERS, path.join(dir, 'units')].forEach(function (d) { fs.mkdirSync(d); });
fs.writeFileSync(CARPLAY, 'a stand-in for carplay\n');

/* A fake patcher: "crash" requires a module it does not ship (as 0.17.0's
 * carplay patcher did), "killed" dies by SIGKILL, "partial" throws after
 * its first lines, "ok" reads the stock
 * build and its overlay reads the plan patched, "ic_box_high" reads the
 * stock build on a cluster coded ic_box_high, "none" prints nothing. */
function patcher(name, modeFile) {
    var f = path.join(PATCHERS, name);
    fs.writeFileSync(f, [
        "var fs = require('fs'), mode = fs.readFileSync(" + JSON.stringify(modeFile) + ", 'utf8').trim(), cmd = process.argv[2];",
        "if (mode === 'crash') require('./cinemo_view_locate.js');",
        "if (mode === 'killed') process.kill(process.pid, 'SIGKILL');",
        "if (mode === 'partial') { process.stdout.write('size: 22\\nknown: yes, pristine\\n'); throw new Error('the read broke off'); }",
        "if (mode === 'partial-killed') { process.stdout.write('size: 22\\nknown: yes, pristine\\n'); process.kill(process.pid, 'SIGKILL'); }",
        "if (mode === 'ok' && cmd === 'status') process.stdout.write('size: 22\\nknown: yes, pristine\\nvariant: ORIGINAL\\nsink: ORIGINAL\\nbackup: none\\nend: complete\\n');",
        "if (mode === 'ic_box_high' && cmd === 'status') process.stdout.write('size: 22\\nknown: yes, pristine\\ncoding: kombi ic_box_high\\nvariant: ORIGINAL\\nsink: ORIGINAL\\nbackup: none\\nend: complete\\n');",
        "if (mode === 'ok' && cmd === 'overlay') process.stdout.write('overlay: ok\\nvariant: PATCHED -> IC_HIGH\\nsink: ORIGINAL\\nselfstart: SELF-START\\nres: PATCHED (IC_HIGH advertises 1088x480, safe 8x368 at 534,72)\\n');",
    ].join('\n') + '\n');
    return f;
}
var CP_PATCHER = patcher('carplay_patch.js', MODE), AA_PATCHER = patcher('aapd_patch.js', AA_MODE);
fs.writeFileSync(path.join(BIN, 'systemctl'), '#!/bin/sh\necho MainPID=0\n', { mode: 0o755 });
fs.writeFileSync(path.join(BIN, 'journalctl'), '#!/bin/sh\nexec sleep 600\n', { mode: 0o755 });

function sha256(b) { return crypto.createHash('sha256').update(b).digest('hex'); }
function record(name, rec) {
    var f = path.join(VAR, 'inmem-' + name + '.json');
    if (rec === null) { try { fs.unlinkSync(f); } catch (e) {} return; }
    fs.writeFileSync(f, JSON.stringify(rec) + '\n');
}
/* An enabled plan in memory for carplay as it is (inmem.js describes). */
function currentRecord() {
    var plan = 'a stand-in plan\n', st = fs.statSync(CARPLAY);
    fs.writeFileSync(path.join(VAR, 'inmem-carplay.plan'), plan);
    record('carplay', { v: 4, enabled: true, target: CARPLAY, ino: st.ino, size: st.size, mtime: st.mtime.getTime(), planSha256: sha256(plan),
        edits: ['variant'], args: ['--panel', 'high'], inputs: [], copies: {}, trial: true });
}
var CRASH = "Command failed: node carplay_patch.js plan\nmodule.js:550\n    throw err;\n\nError: Cannot find module './cinemo_view_locate.js'\n    at Function.Module._resolveFilename (module.js:548:15)\n";
function failedPlan() {
    try { var r = JSON.parse(fs.readFileSync(path.join(VAR, 'inmem-carplay.json'), 'utf8')); return r.needsPlan === true && r.failed === true; }
    catch (e) { return false; }
}
function needsPlan(name, why, failed) {
    record(name, { v: 1, enabled: true, needsPlan: true, target: name === 'carplay' ? CARPLAY : AAPD, args: [], error: why, failed: failed === true });
}

var ENV = require('./patchd_env.js')(dir, {
    PATH: BIN + ':' + process.env.PATH,
    WOC_PATCH_SOCK: SOCK,
    WOC_PATCH_GROUP: '',
    WOC_STATE_DIR: VAR,
    WOC_LOCAL_CONF: path.join(VAR, 'local.conf'),
    WOC_CARPLAY: CARPLAY,
    WOC_AAPD: AAPD,
    WOC_AAPD_CONF: path.join(dir, 'aapd.conf'),
    WOC_CARPLAY_PATCHER: CP_PATCHER,
    WOC_AAPD_PATCHER: AA_PATCHER,
    WOC_REPORT_AFTER_MS: '100',
    WOC_UNIT_DIRS: path.join(dir, 'units'),
    WOC_PRELOAD_DIR: path.join(dir, 'run'),
    WOC_PRELOAD_LIB: path.join(dir, 'libwocpatch.so'),
    WOC_PASSWD: path.join(dir, 'passwd'),
    WOC_PROC: path.join(dir, 'proc'),
    WOC_PROBLEM_POLL_MS: '300',
    WOC_PROC_NET_DEV: path.join(dir, 'no-net-dev'),
    WOC_PROC_NET_TCP: path.join(dir, 'no-tcp6'),
    WOC_BUSCTL: path.join(dir, 'no-busctl'),
});

var passed = 0, total = 0;
function ok(name, cond, detail) {
    total++;
    if (cond) passed++;
    process.stdout.write((cond ? 'ok   ' : 'FAIL ') + name + (!cond && detail !== undefined ? '  — ' + detail : '') + '\n');
}
function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
// A poll can see a truncated file and replace it before the write finishes.
// Use a different temporary name from patchd's own status.json.tmp.
function writeStatus(fields) {
    fs.writeFileSync(STATUS + '.fixture', JSON.stringify(fields) + '\n');
    fs.renameSync(STATUS + '.fixture', STATUS);
}
function readStatus() { try { return fs.readFileSync(STATUS, 'utf8'); } catch (e) { return null; } }
function problem() { var t = readStatus(); return t === null ? undefined : JSON.parse(t).problem; }
function stamp() { try { var s = fs.statSync(STATUS); return s.ino + ':' + s.mtimeMs; } catch (e) { return null; } }

var out = '', p = null, c = null;
/* A client keeping every status. */
function client() {
    var k = { n: 0, buf: '' };
    k.s = net.connect(SOCK);
    k.s.setEncoding('utf8');
    k.s.on('data', function (d) {
        k.buf += d;
        var lines = k.buf.split('\n');
        k.buf = lines.pop();
        lines.forEach(function (l) { try { if (JSON.parse(l).ev === 'status') k.n++; } catch (e) {} });
    });
    return k;
}
/* A fresh status read of both patches, as the app's status command makes. */
async function statusRead() {
    var n = c.n;
    c.s.write(JSON.stringify({ cmd: 'status' }) + '\n');
    for (var t = 0; t < 10000 && c.n === n; t += 25) await sleep(25);
    if (c.n === n) throw new Error('no status');
}
/* Status reads until cond holds (a read another change started may be the
 * one a request joins), at most 8 s. */
async function expect(name, cond) {
    for (var i = 0; i < 8 && !cond(); i++) { await statusRead(); if (!cond()) await sleep(200); }
    ok(name, cond(), readStatus());
}
function shows() { return out.split('\n').filter(function (l) { return /the Store shows/.test(l); }).length; }

(async function () {
    /* 0.17.0 on a car: the carplay patcher cannot load its locator, and the
     * install's plan failed the same way; no Android Auto on this unit. */
    fs.writeFileSync(MODE, 'crash');
    fs.writeFileSync(AA_MODE, 'none');
    needsPlan('carplay', CRASH, true);
    p = cp.spawn(process.execPath, [PATCHD], { env: ENV, stdio: ['ignore', 'pipe', 'pipe'] });
    p.stdout.on('data', function (d) { out += d; });
    p.stderr.on('data', function (d) { out += d; });
    for (var t = 0; t < 10000 && problem() === undefined; t += 50) await sleep(50);
    var want = "CarPlay patch not working: Cannot find module './cinemo_view_locate.js'";
    ok('a patcher that cannot load its module: the problem, read at patchd\'s start', problem() === want, readStatus());
    ok('the file holds the problem alone', readStatus() === JSON.stringify({ problem: want }) + '\n', readStatus());
    for (t = 0; t < 5000 && out.indexOf('patchd listening on') < 0; t += 50) await sleep(50);
    c = client();
    await sleep(200);

    var s0 = stamp(), n0 = shows();
    await statusRead();
    ok('the same problem: the file is not written again', stamp() === s0 && shows() === n0);

    fs.writeFileSync(MODE, 'killed');
    await statusRead();
    ok('a patcher killed by a signal concludes nothing: the problem stays, unwritten', problem() === want && stamp() === s0);

    fs.writeFileSync(MODE, 'crash');
    car.set(car.NONE);
    await expect('a head unit the tool refuses: no problem, the file gone', function () { return readStatus() === null; });
    car.set(car.HIGH);
    await expect('the head unit taken again: the problem again', function () { return problem() === want; });

    record('carplay', { v: 1, enabled: false, by: 'user' });
    await expect('a patch the owner removed: no problem', function () { return readStatus() === null; });

    needsPlan('carplay', CRASH, true);
    fs.writeFileSync(AAPD, 'a stand-in for aapd\n');
    fs.writeFileSync(AA_MODE, 'crash');
    needsPlan('aapd', CRASH, true);
    await expect('both patches, the same reason: one line',
        function () { return problem() === "CarPlay and Android Auto patches not working: Cannot find module './cinemo_view_locate.js'"; });
    var n1 = shows();
    car.set(car.NONE);
    await statusRead();
    ok('both patches cleared in one status: one write, no line between', readStatus() === null && shows() === n1 + 1, out.split('\n').slice(-4).join(' | '));
    car.set(car.HIGH);
    await expect('both lines again', function () { return /^CarPlay and Android Auto/.test(problem() || ''); });
    record('aapd', { v: 1, enabled: false, by: 'user' });
    await expect('Android Auto removed by the owner: CarPlay\'s line alone', function () { return problem() === want; });

    fs.writeFileSync(MODE, 'partial');
    await expect('a patcher that throws after its first lines: the problem', function () { return problem() === 'CarPlay patch not working: the read broke off'; });
    s0 = stamp();
    fs.writeFileSync(MODE, 'partial-killed');
    await statusRead();
    ok('a patcher killed by a signal after its first lines concludes nothing: the problem stays, unwritten',
        problem() === 'CarPlay patch not working: the read broke off' && stamp() === s0, readStatus());

    writeStatus({ problem: want, other: 'kept' });
    fs.writeFileSync(MODE, 'ok');
    needsPlan('carplay', 'not planned yet: putting carplay back was cut short');
    await expect('a plan cut short: no problem; the file\'s other fields kept', function () { return readStatus() === JSON.stringify({ other: 'kept' }) + '\n'; });
    needsPlan('carplay', 'cannot read /usr/bin/carplay: EIO', true);
    await expect('a plan the patcher could not make: the problem, with its error',
        function () { return problem() === 'CarPlay patch not working: could not be planned (cannot read /usr/bin/carplay: EIO)'; });
    needsPlan('carplay', 'Command failed: node carplay_patch.js plan --target /usr/bin/carplay\n', true);
    await expect('a plan cut off by its timeout: no problem', function () { return problem() === undefined; });
    needsPlan('carplay', 'cannot read /usr/bin/carplay: EIO', true);
    await expect('the problem again', function () { return problem() !== undefined; });
    needsPlan('carplay', 'planned for ic_box_high, the car reads high_4_1');
    await expect('a plan boot recovery is to make again: no problem', function () { return problem() === undefined; });
    needsPlan('carplay', 'cannot read /usr/bin/carplay: EIO', true);
    await expect('the problem again', function () { return problem() !== undefined; });
    fs.writeFileSync(MODE, 'ic_box_high');
    await expect('a coding the patch refuses: no problem', function () { return problem() === undefined; });
    fs.writeFileSync(MODE, 'ok');

    needsPlan('carplay', 'cannot read /usr/bin/carplay: EIO', true);
    for (t = 0; t < 8000 && problem() === undefined; t += 50) await sleep(50);
    ok('a record changed by another program: read again without a status request', problem() !== undefined, readStatus());
    currentRecord();
    for (t = 0; t < 8000 && problem() !== undefined; t += 50) await sleep(50);
    ok('a working plan, waiting for carplay\'s start, planned by another program: no problem', problem() === undefined, readStatus());

    /* CarPlay's Patch button, whose plan fails (the patcher cannot read
     * carplay, here a folder): patchd records it failed. */
    record('carplay', null);
    fs.renameSync(CARPLAY, CARPLAY + '.file');
    fs.mkdirSync(CARPLAY);
    await expect('no record: no problem', function () { return problem() === undefined; });
    c.s.write(JSON.stringify({ cmd: 'apply', panel: 'high', mode: 'avb' }) + '\n');
    for (t = 0; t < 8000 && !failedPlan(); t += 50) await sleep(50);
    ok('the Patch button\'s failed plan is recorded failed', failedPlan());
    await expect('the Patch button\'s plan failed: the problem', function () { return /^CarPlay patch not working: could not be planned \(.*(EISDIR|directory)/i.test(problem() || ''); });
    fs.rmdirSync(CARPLAY);
    fs.renameSync(CARPLAY + '.file', CARPLAY);
    currentRecord();
    await expect('a working plan again: no problem', function () { return problem() === undefined; });

    var ARMERR = path.join(VAR, 'inmem-carplay.armerror');
    fs.writeFileSync(ARMERR, 'no user for carplay.service\n');
    await expect('an arm that failed: the problem',
        function () { return problem() === 'CarPlay patch not working: could not be armed (no user for carplay.service)'; });
    fs.unlinkSync(ARMERR);
    await expect('the patch works again: the field removed, the other fields kept', function () { return readStatus() === JSON.stringify({ other: 'kept' }) + '\n'; });
    writeStatus({ problem: 'old' });
    await expect('nothing left but the problem: the file goes', function () { return readStatus() === null; });
})().catch(function (e) {
    ok('no error: ' + e.message, false);
}).then(function () {
    if (c) c.s.end();
    if (p) p.kill();
    process.stdout.write(passed + '/' + total + ' passed\n');
    if (passed !== total) { process.stdout.write(out); process.exitCode = 1; }
});
