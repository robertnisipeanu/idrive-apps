#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
/* patchd's CarPlay map view ({"cmd":"carplay-view"}): at its start the
 * preload's settings file in RAM (0644, its exact text) and the empty state
 * file the preload writes, owned by carplay.service's user, and nothing
 * saved; a change of the colours, same_view or both saved in
 * carplay-view.json and the settings file, the reply and a status carrying
 * it; a bad value refused and nothing written; the same value again writes
 * nothing; the preload's state file read strictly (hooks on, hooks off with
 * its reason, panels-info; a report without the pid of a running process,
 * or anything else, unknown), each change of it a
 * status; the preload giving same_view up: off, dropped, saved, a status
 * without asking; ticked again: dropped cleared, the report from before not
 * a new drop, a new one is; both files written again when the folder is
 * emptied; the choice kept across a restart. */
'use strict';
var cp = require('child_process');
var fs = require('fs');
var request = require('./patchd_request.js');
var path = require('path');
var tmp = require('./tmp.js');

var PATCHD = path.join(__dirname, '..', 'patchd.js');
var dir = tmp.dir();
var SOCK = path.join(dir, 'sock', 'patch.sock');
var RUN = path.join(dir, 'run');
var SETTINGS = path.join(RUN, 'carplay-view');
var STATE = path.join(RUN, 'carplay-view.state');
var SAVED = path.join(dir, 'carplay-view.json');
var SYSTEMCTL = path.join(dir, 'systemctl');
var PASSWD = path.join(dir, 'passwd');
var UID = process.getuid(), GID = process.getgid();
fs.writeFileSync(SYSTEMCTL, '#!/bin/sh\necho "Environment="\necho "User=cpuser"\n', { mode: 0o755 });
fs.writeFileSync(PASSWD, 'root:x:0:0::/:/bin/sh\ncpuser:x:' + UID + ':' + GID + '::/:/bin/false\n');

fs.mkdirSync(path.join(dir, 'proc', String(process.pid)), { recursive: true });
var ENV = require('./patchd_env.js')(dir, {
    WOC_PROC: path.join(dir, 'proc'),
    WOC_PATCH_SOCK: SOCK,
    WOC_PATCH_GROUP: '',
    WOC_LOCAL_CONF: path.join(dir, 'local.conf'),
    WOC_STATE_DIR: dir,
    WOC_PRELOAD_DIR: RUN,
    WOC_SYSTEMCTL: SYSTEMCTL,
    WOC_PASSWD: PASSWD,
});
var out = '';
function start() {
    var c = cp.spawn(process.execPath, [PATCHD], { env: ENV, stdio: ['ignore', 'pipe', 'pipe'] });
    c.stdout.on('data', function (d) { out += d; });
    c.stderr.on('data', function (d) { out += d; });
    return c;
}
var p = start();

function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
function read(f) { try { return fs.readFileSync(f, 'utf8'); } catch (e) { return null; } }
function mode(f) { return fs.statSync(f).mode & 0o777; }

var passed = 0, total = 0;
function ok(name, cond) {
    total++;
    if (cond) passed++;
    process.stdout.write((cond ? 'ok   ' : 'FAIL ') + name + '\n');
}

function client() {
    var c = request.client(SOCK, { interval: 20 });
    /* The reply, and after a change taken, the status that follows it. */
    c.ask = async function (obj) {
        var n = c.msgs.length;
        c.s.write(JSON.stringify(obj) + '\n');
        var r = await c.wait(obj.cmd + ' reply', function (m) { return m.ev === 'carplay-view-reply' || (m.ev === 'refused' && m.cmd === obj.cmd); }, n);
        var at = c.msgs.indexOf(r);
        if (r.ok) await c.wait('the status after the reply', function (m) { return m.ev === 'status'; }, at + 1);
        return r;
    };
    /* A status made after now: one patchd sent before arrives first. */
    c.status = async function (test) {
        await sleep(50);
        var n = c.msgs.length;
        c.s.write('{"cmd":"status"}\n');
        return c.wait('status', function (m) { return m.ev === 'status' && (!test || test(m)); }, n);
    };
    return c;
}
async function listening(n) {
    for (var t = 0; t < 5000 && out.split('patchd listening on').length <= n; t += 50) await sleep(50);
}
function viewIs(v, want) { return JSON.stringify(v) === JSON.stringify(want); }
function settings(colours, panels) { return 'wocview 1\ncolours ' + colours + '\npanels ' + (panels || 0) + '\nend\n'; }
function saved(colours, same, dropped) { return JSON.stringify({ colours: colours, same_view: same, dropped: dropped }) + '\n'; }
function stateText(info, dropped) { return 'wocviewstate 1\npid ' + process.pid + '\nhooks on\npanels-info ' + info + '\npanels-dropped ' + dropped + '\nend\n'; }
/* The preload's report, written whole in one write as the preload does. */
function report(text) { fs.writeFileSync(STATE, text); }

(async function () {
    await listening(1);
    ok('at the start: the settings file, its exact text, night (the cluster as BMW ships it)', read(SETTINGS) === settings('night'));
    ok('the settings file and its folder readable by all (0644, 0755)', mode(SETTINGS) === 0o644 && mode(RUN) === 0o755);
    var st = fs.statSync(STATE);
    ok('the state file: empty, 0644, carplay.service\'s user\'s', st.size === 0 && mode(STATE) === 0o644 && st.uid === UID && st.gid === GID);
    ok('nothing saved at the start', !fs.existsSync(SAVED));
    var c = client();
    var s = await c.wait('status', function (m) { return m.ev === 'status'; });
    ok('the status: night, not the same view, the preload\'s hooks not known', viewIs(s.carplay_view,
        { colours: 'night', same_view: 0, dropped: false, supported: null, hooks_why: null, panels_info: null }));

    var r0 = await c.ask({ cmd: 'carplay-view', colours: 'auto' });
    ok('auto: the reply carries it', r0.ok === true && r0.carplay_view.colours === 'auto');
    var r = await c.ask({ cmd: 'carplay-view', colours: 'night' });
    ok('night: the reply carries it', r.ok === true && r.carplay_view.colours === 'night');
    ok('night: saved whole', read(SAVED) === saved('night', 0, false) && mode(SAVED) === 0o644);
    ok('night: handed to the preload', read(SETTINGS) === settings('night'));
    s = await c.wait('a status after the change', function (m) { return m.ev === 'status' && m.carplay_view.colours === 'night'; });
    ok('night: a status to every client', !!s);
    var before = fs.statSync(SAVED);
    r = await c.ask({ cmd: 'carplay-view', colours: 'dusk' });
    ok('a colour that is not auto, day or night: refused, nothing written', r.ok === false && !!r.reason &&
        read(SAVED) === saved('night', 0, false) && read(SETTINGS) === settings('night'));
    r = await c.ask({ cmd: 'carplay-view' });
    ok('nothing asked: refused', r.ok === false && !!r.reason);
    r = await c.ask({ cmd: 'carplay-view', colours: 'night' });
    var after = fs.statSync(SAVED);
    ok('the same colours again: ok, not written again', r.ok === true && after.ino === before.ino && after.mtimeMs === before.mtimeMs);
    r = await c.ask({ cmd: 'carplay-view', colours: 'day' });
    ok('day', r.ok && read(SAVED) === saved('day', 0, false) && read(SETTINGS) === settings('day'));

    /* the preload's report */
    var n = c.msgs.length;
    report('wocviewstate 1\npid ' + process.pid + '\nhooks on\npanels-info -\npanels-dropped 0\nend\n');
    s = await c.wait('a status with the hooks on', function (m) { return m.ev === 'status' && m.carplay_view.supported === true; }, n);
    ok('hooks on: supported, a status without asking', viewIs(s.carplay_view,
        { colours: 'day', same_view: 0, dropped: false, supported: true, hooks_why: null, panels_info: null }));
    n = c.msgs.length;
    report('wocviewstate 1\npid ' + process.pid + '\nhooks off no colour mode function found\npanels-info -\npanels-dropped 0\nend\n');
    s = await c.wait('a status with the hooks off', function (m) { return m.ev === 'status' && m.carplay_view.supported === false; }, n);
    ok('hooks off: not supported, with the reason', s.carplay_view.hooks_why === 'no colour mode function found');
    var bad = [
        '',
        'wocviewstate 1\npid ' + process.pid + '\nhooks on\npanels-info -\npanels-dropped 0\n',
        'wocviewstate 2\npid ' + process.pid + '\nhooks on\npanels-info -\npanels-dropped 0\nend\n',
        'wocviewstate 1\npid ' + process.pid + '\nhooks on\nhooks on\npanels-info -\npanels-dropped 0\nend\n',
        'wocviewstate 1\npid ' + process.pid + '\nhooks on\nhooks off x\npanels-info -\npanels-dropped 0\nend\n',
        'wocviewstate 1\npid ' + process.pid + '\nhooks off\npanels-info -\npanels-dropped 0\nend\n',
        'wocviewstate 1\npid ' + process.pid + '\nhooks on now\npanels-info -\npanels-dropped 0\nend\n',
        'wocviewstate 1\npid ' + process.pid + '\npanels-info -\npanels-dropped 0\nend\n',
        'wocviewstate 1\nhooks on\npanels-info -\npanels-dropped 0\nend\n',
        'wocviewstate 1\npid 999999999\nhooks on\npanels-info -\npanels-dropped 0\nend\n',
        'wocviewstate 1\npid ' + process.pid + '\nhooks on\npanels-info 2\npanels-dropped 0\nend\n',
        'wocviewstate 1\npid ' + process.pid + '\nhooks on\npanels-info -\nend\n',
        'wocviewstate 1\npid ' + process.pid + '\nhooks on\npanels-info -\npanels-dropped 0\nextra 1\nend\n',
        'wocviewstate 1\npid ' + process.pid + '\nhooks on\npanels-info -\npanels-dropped 0\nend\nmore\n'
    ];
    report(stateText(0, 0));
    s = await c.status();
    ok('panels-info 0: the last connection got no same view', s.carplay_view.panels_info === 0);
    var unknown = true;
    for (var i = 0; i < bad.length; i++) {
        report(bad[i]);
        s = await c.status();
        if (s.carplay_view.supported !== null || s.carplay_view.hooks_why !== null || s.carplay_view.panels_info !== null) { unknown = false; process.stdout.write('  read as known: ' + JSON.stringify(bad[i]) + '\n'); }
    }
    ok('a malformed, partial or empty report: not known', unknown);

    /* same_view */
    report(stateText(0, 0));
    r = await c.ask({ cmd: 'carplay-view', same_view: 1 });
    ok('same view on: saved, handed to the preload as panels 1', r.ok && r.carplay_view.same_view === 1 && r.carplay_view.panels_info === 0 &&
        read(SAVED) === saved('day', 1, false) && read(SETTINGS) === settings('day', 1));
    r = await c.ask({ cmd: 'carplay-view', same_view: 2 });
    ok('a same_view that is not 0 or 1: refused, nothing written', !r.ok && read(SAVED) === saved('day', 1, false));
    r = await c.ask({ cmd: 'carplay-view', same_view: 0, colours: 'night' });
    ok('both at once', r.ok && read(SAVED) === saved('night', 0, false) && read(SETTINGS) === settings('night', 0));
    r = await c.ask({ cmd: 'carplay-view', same_view: 1, colours: 'bright' });
    ok('one bad value of two: refused, nothing written', !r.ok && read(SAVED) === saved('night', 0, false));
    r = await c.ask({ cmd: 'carplay-view', same_view: 1, colours: 'day' });
    report(stateText(1, 0));
    s = await c.status();
    ok('the connection got it: panels-info 1', s.carplay_view.panels_info === 1);
    /* the preload gives it up */
    n = c.msgs.length;
    report(stateText(1, 1));
    s = await c.wait('a status with same_view dropped', function (m) { return m.ev === 'status' && m.carplay_view.dropped === true; }, n);
    ok('dropped by the preload: off and dropped, a status without asking', s.carplay_view.same_view === 0);
    ok('dropped: saved, the preload told panels 0', read(SAVED) === saved('day', 0, true) && read(SETTINGS) === settings('day', 0));
    ok('dropped: logged', /same view on both screens turned off: CarPlay kept disconnecting/.test(out));
    r = await c.ask({ cmd: 'carplay-view', colours: 'night' });
    ok('a change of the colours keeps dropped', r.ok && r.carplay_view.dropped === true && read(SAVED) === saved('night', 0, true));
    r = await c.ask({ cmd: 'carplay-view', same_view: 1 });
    ok('ticked again: dropped cleared, saved', r.ok && r.carplay_view.same_view === 1 && r.carplay_view.dropped === false &&
        read(SAVED) === saved('night', 1, false) && read(SETTINGS) === settings('night', 1));
    s = await c.status();
    ok('the report from before the tick is not a new drop', s.carplay_view.same_view === 1 && s.carplay_view.dropped === false);
    await sleep(20);
    n = c.msgs.length;
    report(stateText(1, 1));
    s = await c.wait('a status with same_view dropped again', function (m) { return m.ev === 'status' && m.carplay_view.dropped === true; }, n);
    ok('a new report of a drop: dropped again', s.carplay_view.same_view === 0 && read(SAVED) === saved('night', 0, true));
    r = await c.ask({ cmd: 'carplay-view', same_view: 0 });
    ok('unticked while dropped: dropped kept', r.ok && r.carplay_view.dropped === true);
    r = await c.ask({ cmd: 'carplay-view', same_view: 1, colours: 'day' });
    report(stateText(1, 0));
    await c.status();

    /* Unlinking files individually lets the watcher recreate them before
     * rmdir. Remove the whole directory from the watched path at once. */
    fs.renameSync(RUN, RUN + '.removed');
    s = await c.status();
    ok('the folder emptied: both files written again at the next status', read(SETTINGS) === settings('day', 1) && read(STATE) === '' &&
        fs.statSync(STATE).uid === UID && s.carplay_view.supported === null);
    n = c.msgs.length;
    report('wocviewstate 1\npid ' + process.pid + '\nhooks on\npanels-info -\npanels-dropped 0\nend\n');
    s = await c.wait('a status with the hooks on', function (m) { return m.ev === 'status' && m.carplay_view.supported === true; }, n);
    ok('the new state file watched too', !!s);
    fs.unlinkSync(SETTINGS);
    r = await c.ask({ cmd: 'carplay-view', colours: 'day' });
    ok('the settings file gone: written again at a command', r.ok && read(SETTINGS) === settings('day', 1));
    c.s.end();

    /* a restart keeps the choice */
    p.kill();
    await new Promise(function (resolve) { p.on('exit', resolve); });
    fs.unlinkSync(SETTINGS);
    fs.unlinkSync(STATE);
    before = fs.statSync(SAVED);
    p = start();
    await listening(2);
    after = fs.statSync(SAVED);
    ok('started again: the saved choice handed to the preload, nothing saved', read(SETTINGS) === settings('day', 1) && read(STATE) === '' &&
        after.mtimeMs === before.mtimeMs);
    c = client();
    s = await c.wait('status', function (m) { return m.ev === 'status'; });
    ok('started again: the status carries it', s.carplay_view.colours === 'day' && s.carplay_view.same_view === 1 && s.carplay_view.dropped === false);
    c.s.end();
})().catch(function (e) {
    ok('no error: ' + e.message, false);
}).then(function () {
    p.kill();
    process.stdout.write(passed + '/' + total + ' passed\n');
    if (passed !== total) { process.stdout.write(out); process.exitCode = 1; }
});
