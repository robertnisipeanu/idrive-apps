#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
/* Proves patchd's dlt-receive health ("dlt" in the logs reply) against a fake
 * dlt-receive: a persistent connect failure (counted, bounded stderr, one log
 * line per streak), DLT data arriving (state, counters, the client's own
 * "~DLT~" lines kept apart from DLT data, routing into the rings), a run that
 * ends after data (per-run state reset), and a missing binary. The capture's
 * state is asked each second while a client is connected, or a capture opens
 * or is open, also through a failed status, and not otherwise. Runs the real
 * patchd.js on a temporary socket with a short retry delay. Every patchd it
 * starts is stopped when it exits, also on a failure or exception; it checks
 * that by running itself with an injected fault. The logs socket answers
 * logs and kombi-net (one collection at a time, logs answered meanwhile)
 * and nothing else.
 *
 *   node patchd_dlt_test.js
 */
'use strict';

require('./head_unit_env.js');   /* a HIGH head unit for every patcher and patchd this runs */

var fs = require('fs');
var net = require('net');
var path = require('path');
var tmp = require('./tmp.js');
var cp = require('child_process');

var PATCHD = path.join(__dirname, '..', 'patchd.js');
var RETRY_MS = 100;
var FAULT = process.env.PATCHD_DLT_TEST_FAULT;   /* early | late | uncaught: the cleanup check's run */

var ok = require('./checks.js')();

/* However the test ends, every patchd it started is SIGKILLed and the folder
 * removed (tmp.js), which ends any fake dlt-receive a patchd left running. */
var dir = tmp.dir();

/* A fake dlt-receive of a case's own. What a start does comes from its mode
 * file, set with set(m):
 *   refuse  its logger's connect error on stdout, 3 KB of stderr, exit 1
 *   stream  a "~DLT~" client line, then three DLT lines (a carplay marker,
 *           an AVB stream line, an unrelated one); SIGTERMs itself on a mode
 *           change
 *   hold    nothing (connecting, or connected and silent); exit 3 on a change
 * Any start exits once the mode is quit or the file is gone. */
function fakeDlt(name) {
    var MODE = path.join(dir, name + '-mode'), FAKE = path.join(dir, name + '-dlt-receive');
    fs.writeFileSync(FAKE, '#!' + process.execPath + '\n' + [
        "var fs = require('fs');",
        "var MODE = " + JSON.stringify(MODE) + ";",
        "function mode() { try { return fs.readFileSync(MODE, 'utf8'); } catch (e) { return 'quit'; } }",
        "var m = mode();",
        "if (m === 'refuse') {",
        "    process.stdout.write('[ 1234.567890]~DLT~  321~ERROR    ~dlt_client_connect: ERROR: failed to connect! Connection refused\\n');",
        "    process.stderr.write(new Array(3001).join('x') + '\\nconnect: Connection refused\\n');",
        "    process.exitCode = 1;",
        "} else if (m === 'stream' || m === 'hold') {",
        "    if (m === 'stream') {",
        "        process.stdout.write('[ 1234.600000]~DLT~  321~INFO     ~dlt_client_connect: connected\\n');",
        "        process.stdout.write('2026/10/25 12:00:00.000000   1 000 ECU1 CPAA CPAA log info V 1 [Adding display: 2]\\n');",
        "        process.stdout.write('2026/10/25 12:00:00.000001   2 000 ECU1 AVBH AVBH log info V 1 [stream 0x301a9ee108e TalkerActive]\\n');",
        "        process.stdout.write('2026/10/25 12:00:00.000002   3 000 ECU1 SYS0 SYS0 log info V 1 [unrelated]\\n');",
        "    }",
        "    var until = Date.now() + 30000;",
        "    var t = setInterval(function () {",
        "        var now = mode();",
        "        if (now === m && Date.now() < until) return;",
        "        clearInterval(t);",
        "        if (m === 'stream' && now !== 'quit') process.kill(process.pid, 'SIGTERM');",
        "        else process.exitCode = 3;",
        "    }, 20);",
        "}",
    ].join('\n') + '\n');
    fs.chmodSync(FAKE, 0o755);
    return { path: FAKE, set: function (m) { fs.writeFileSync(MODE, m); } };
}

/* A journalctl that ends at once, so the journal followers stay quiet. */
var BIN = path.join(dir, 'bin');
fs.mkdirSync(BIN);
fs.writeFileSync(path.join(BIN, 'journalctl'), '#!/bin/sh\nexit 0\n');
fs.chmodSync(path.join(BIN, 'journalctl'), 0o755);

/* A /proc and /sys for projection.js (d/proc, d/sys): carplay, with a
 * connection to the phone through an up P2P interface. */
function session(d) {
    function put(rel, text) { var f = path.join(d, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); }
    var head = '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n';
    put('proc/100/comm', 'carplay\n');
    put('proc/100/status', 'Name:\tcarplay\nUid:\t13002\t13002\t13002\t13002\n');
    put('proc/net/route', 'Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\np2p-wfd0-0\t002BA8C0\t00000000\t0001\t0\t0\t0\t00FFFFFF\n');
    put('proc/net/tcp6', head);
    put('proc/net/tcp', head + '   0: 012BA8C0:1B58 022BA8C0:C350 01 00000000:00000000 00:00000000 00000000 13002 0 1 1\n');
    put('sys/class/net/p2p-wfd0-0/operstate', 'up\n');
    put('sys/class/net/p2p-wfd0-0/statistics/rx_bytes', '0\n');
    return { WOC_PROJECTION_PROC: path.join(d, 'proc'), WOC_PROJECTION_SYS: path.join(d, 'sys') };
}
var SESSION = session(path.join(dir, 'session'));
/* The capture service every patchd asks unless a case gives its own: its
 * window is open. */
var DEFAULT_CAPTURE_SOCK = path.join(dir, 'capture-default.sock');

function startPatchd(name, dltReceive, extraEnv, clock) {
    var sock = path.join(dir, name, 'patch.sock');
    var env = Object.assign({}, process.env, {
        PATH: BIN + path.delimiter + process.env.PATH,
        WOC_PATCH_SOCK: sock,
        WOC_CARPLAY: path.join(dir, 'no-carplay'),
        WOC_DLT_RECEIVE: dltReceive,
        WOC_DLT_RETRY_MS: String(RETRY_MS),
        WOC_DLT_RETRY_MAX_MS: String(RETRY_MS),
        WOC_SESSION_POLL_MS: '100',
        WOC_CAPTURE_SOCK: DEFAULT_CAPTURE_SOCK,
    }, SESSION, extraEnv || {});
    var args = clock ? ['--require', require.resolve('./capture_clock.js'), PATCHD] : [PATCHD];
    var stdio = ['ignore', 'ignore', 'inherit'];
    if (clock) stdio.push('ipc');
    var child = cp.spawn(process.execPath, args, { env: env, stdio: stdio });
    if (FAULT) process.stdout.write('patchd pid ' + child.pid + '\n');
    return { sock: sock, child: child };
}

/* One {"cmd":"logs"} round trip; resolves to the reply, or null if patchd is
 * not listening yet. A line that is not JSON rejects. */
function logs(p) {
    return new Promise(function (resolve, reject) {
        var c = net.connect(p.sock);
        var buf = '';
        var done = false;
        function end(err, v) {
            if (done) return;
            done = true;
            c.destroy();
            if (err) reject(err); else resolve(v);
        }
        c.setEncoding('utf8');
        c.on('connect', function () { c.write('{"cmd":"logs"}\n'); });
        c.on('data', function (d) {
            buf += d;
            var i;
            while ((i = buf.indexOf('\n')) >= 0) {
                var line = buf.slice(0, i);
                buf = buf.slice(i + 1);
                var m;
                try { m = JSON.parse(line); } catch (e) { end(e); return; }
                if (m.ev === 'logs') { end(null, m); return; }
            }
        });
        c.on('error', function () { end(null, null); });
        c.on('close', function () { end(null, null); });
    });
}

function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

/* One line to the logs socket: resolves to what came back before it closed. */
function logsSock(sock, line) {
    return new Promise(function (resolve) {
        var c = net.connect(sock), buf = '';
        c.setEncoding('utf8');
        c.on('connect', function () { c.write(line); });
        c.on('data', function (d) { buf += d; });
        c.on('error', function () {});
        c.on('close', function () { resolve(buf.split('\n').filter(Boolean).map(function (l) { return JSON.parse(l); })); });
        setTimeout(function () { c.destroy(); }, 5000);
    });
}

/* Poll the logs reply until pred(reply) holds; resolves to the last reply. */
async function waitFor(p, what, pred) {
    var r = null;
    var until = Date.now() + 15000;
    while (Date.now() < until) {
        r = await logs(p);
        if (r && pred(r)) return r;
        await sleep(30);
    }
    ok('reached: ' + what, false, JSON.stringify(r && r.dlt));
    return r;
}

async function until(fn) {
    for (var i = 0; i < 300 && !fn(); i++) await sleep(25);
    return fn();
}

function count(lines, re) { return lines.filter(function (l) { return re.test(l); }).length; }

/* Runs this test with an injected fault. Resolves to its exit code (or signal),
 * its output, and whether its stdout and stderr closed within 5 s of its exit:
 * a patchd that outlives it holds that stderr open, and is then killed here by
 * the pid the run printed. */
function faultRun(fault) {
    return new Promise(function (resolve) {
        var env = Object.assign({}, process.env, { PATCHD_DLT_TEST_FAULT: fault });
        var c = cp.spawn(process.execPath, [__filename], { env: env, stdio: ['ignore', 'pipe', 'pipe'] });
        var out = '';
        var code = null;
        var closeTimer = null;
        var hangTimer = setTimeout(function () { c.kill('SIGKILL'); }, 30000);
        function collect(d) { out += d; }
        c.stdout.on('data', collect);
        c.stderr.on('data', collect);
        c.on('exit', function (exitCode, signal) {
            code = exitCode === null ? signal : exitCode;
            clearTimeout(hangTimer);
            closeTimer = setTimeout(function () {
                var re = /patchd pid (\d+)/g, m;
                while ((m = re.exec(out))) { try { process.kill(+m[1], 'SIGKILL'); } catch (e) {} }
                c.stdout.destroy();
                c.stderr.destroy();
                resolve({ code: code, out: out, closed: false });
            }, 5000);
        });
        c.on('close', function () {
            clearTimeout(closeTimer);
            resolve({ code: code, out: out, closed: true });
        });
    });
}

/* A fake capture service: answers each command with the state set, and
 * keeps which were asked and counts the status requests; with delay, the next status is answered that
 * many ms late with the state it had when asked. */
function fakeCapture(sock) {
    var f = { state: 'closed', asked: {}, statuses: 0, fail: 0, delay: 0 };
    f.server = net.createServer(function (c) {
        var buf = '';
        c.on('error', function () {});
        c.on('data', function (d) {
            buf += d;
            if (buf.indexOf('\n') < 0) return;
            var cmd = JSON.parse(buf.slice(0, buf.indexOf('\n'))).cmd;
            f.asked[cmd] = true;
            if (cmd === 'status') f.statuses++;
            if (cmd === 'stop') f.state = 'closed';
            if (cmd === 'status' && f.fail > 0) { f.fail--; c.destroy(); return; }
            if (cmd === 'start') f.state = 'opening';
            var reply = JSON.stringify({ state: f.state }) + '\n';
            if (cmd === 'status' && f.hold) {
                f.hold = false;
                f.release = function () { c.end(reply); };
                return;
            }
            if (cmd === 'status' && f.delay) {
                var ms = f.delay;
                f.delay = 0;
                f.held = true;
                setTimeout(function () { f.held = false; c.end(reply); }, ms);
                return;
            }
            c.end(reply);
        });
    });
    f.server.listen(sock);
    return f;
}

/* A client on patchd's socket; resolves once connected, keeps its events. */
function client(p) {
    return new Promise(function (resolve) {
        var c = net.connect(p.sock), events = [];
        c.setEncoding('utf8');
        c.on('data', function (d) { d.split('\n').filter(Boolean).forEach(function (l) { events.push(JSON.parse(l)); }); });
        c.on('connect', function () { resolve({ c: c, events: events }); });
        c.on('error', function () { resolve(null); });
    });
}

async function capturePolls() {
    var fake = fakeCapture(path.join(dir, 'capture.sock'));
    var p = startPatchd('e', path.join(dir, 'no-such-dlt-receive'), { WOC_CAPTURE_SOCK: path.join(dir, 'capture.sock') }, true);
    var done = new Set(), n = 0;
    p.child.on('message', function (id) { done.add(id); });
    async function tick() {
        var id = 'poll' + ++n;
        p.child.send(id);
        if (!await until(function () { return done.has(id); })) throw Error('capture did not finish ' + id);
    }
    async function twice() { await tick(); await tick(); }
    ok('capture: one-second poll scheduled', await until(function () { return done.has(1000); }));
    await twice();
    ok('capture: its status asked at most once at start, then not while no client is connected and it is closed',
        fake.statuses <= 1, fake.statuses);
    var c = await client(p);
    fake.statuses = 0;
    await twice();
    ok('capture: asked each second while a client is connected', fake.statuses >= 2, fake.statuses);
    await until(function () { return c.events.some(function (e) { return e.ev === 'capture'; }); });
    ok('capture: client told once while state is unchanged', c.events.filter(function (e) { return e.ev === 'capture'; }).length === 1,
        c.events.filter(function (e) { return e.ev === 'capture'; }).length);
    c.c.write('{"cmd":"capture-start"}\n');
    await until(function () { return c.events.filter(function (e) { return e.ev === 'capture'; }).length >= 2; });
    ok('capture: client told again when state changes', c.events.filter(function (e) { return e.ev === 'capture'; }).length === 2,
        c.events.filter(function (e) { return e.ev === 'capture'; }).length);
    c.c.destroy();
    fake.state = 'open';
    fake.statuses = 0;
    await twice();
    ok('capture: asked each second while it opens and is open, with no client', fake.statuses >= 2, fake.statuses);
    fake.fail = 1;
    await tick();
    fake.statuses = 0;
    await twice();
    ok('capture: a status that fails while it is open keeps the asking going', fake.fail === 0 && fake.statuses >= 2, fake.statuses);
    fake.state = 'closed';
    await tick();
    fake.statuses = 0;
    await twice();
    ok('capture: closed again, no longer asked', fake.statuses === 0, fake.statuses);
    c = await client(p);
    fake.hold = true;
    var pending = tick();
    if (!await until(function () { return fake.release; })) throw Error('no pending status');
    c.c.write('{"cmd":"capture-start"}\n');
    ok('capture: start acknowledged before the held status', await until(function () {
        return c.events.some(function (e) { return e.ev === 'capture-reply' && e.capture.state === 'opening'; });
    }));
    c.c.destroy();
    fake.release();
    await pending;
    fake.state = 'open';
    fake.statuses = 0;
    await twice();
    ok('capture: a status asked before a start and answered after it does not stop the asking', fake.statuses >= 2, fake.statuses);
    fake.state = 'closed';
    p.child.kill('SIGTERM');
    fake.server.close();
}

/* dlt-receive runs only while a capture window is open, whatever session
 * runs; a status from before a stop does not reopen the window. */
async function windowGates() {
    var fake = fakeCapture(path.join(dir, 'capture2.sock')), dlt = fakeDlt('g');
    dlt.set('hold');
    var p = startPatchd('g', dlt.path, { WOC_CAPTURE_SOCK: path.join(dir, 'capture2.sock') });
    await waitFor(p, 'patchd up', function (r) { return r; });
    var c = await client(p);
    fake.statuses = 0;
    await until(function () { return fake.statuses >= 2; });
    var r = await logs(p);
    ok('a session without a window: the capture asked for its status alone, no dlt-receive', Object.keys(fake.asked).join() === 'status' &&
        r.dlt.runs === 0 && r.dlt.state === 'idle', Object.keys(fake.asked) + ' ' + JSON.stringify(r.dlt));
    fake.state = 'open';
    r = await waitFor(p, 'a run in the window', function (r) { return r.dlt.runs === 1; });
    fake.delay = 800;
    await until(function () { return fake.held; });
    c.c.write('{"cmd":"capture-stop"}\n');
    await until(function () { return c.events.some(function (e) { return e.ev === 'capture-reply'; }); });
    dlt.set('quit');
    await until(function () { return !fake.held; });
    await sleep(300);
    r = await logs(p);
    ok('the window stopped: dlt-receive not started again, not by a status from before the stop either',
        r.dlt.runs === 1 && r.dlt.state === 'idle', JSON.stringify(r.dlt));
    c.c.destroy();
    p.child.kill('SIGTERM');
    fake.server.close();
}

/* One dlt-receive through its states: failing, receiving, ended, failing
 * again; the logs socket while it receives. The fault runs
 * stop in here. */
async function lifecycle() {
    var dlt = fakeDlt('a');
    /* kombi-net's tools: stand-ins, stroke taking a second */
    fs.writeFileSync(path.join(BIN, 'slow-stroke'), '#!/bin/sh\nsleep 1\necho "kombi[3]: ESTABLISHED"\n', { mode: 0o755 });
    var p = startPatchd('a', dlt.path, { WOC_PING: 'true', WOC_NETSTAT: 'true', WOC_STROKE: path.join(BIN, 'slow-stroke'),
        WOC_JOURNALCTL: path.join(BIN, 'journalctl') });
    if (FAULT === 'early') throw new Error('injected early fault');
    var r;

    /* A dlt-receive that cannot connect, start after start. */
    dlt.set('refuse');
    r = await waitFor(p, 'five failed starts', function (r) { return r.dlt.failed_runs >= 5; });
    if (FAULT === 'late') throw new Error('injected late fault');
    if (FAULT === 'uncaught') await new Promise(function () { setTimeout(function () { throw new Error('injected uncaught fault'); }, 0); });
    var x = r.dlt.last_exit;
    ok('reply carries patchd\'s clock', typeof r.now === 'number' && r.now >= x.ended);
    ok('failing: not receiving', r.dlt.state === 'starting' || r.dlt.state === 'retrying', r.dlt.state);
    ok('failing: runs counted', r.dlt.runs >= 5, r.dlt.runs);
    ok('failing: last exit code and no data', x.code === 1 && x.signal === null && x.lines === 0 && x.first_data === null, JSON.stringify(x));
    ok('failing: client messages bounded to 1 KB', x.messages.length <= 1024, x.messages.length);
    ok('failing: client messages keep the tail', /Connection refused\n$/.test(x.messages), JSON.stringify(x.messages.slice(-80)));
    ok('failing: the client\'s "~DLT~" line is not DLT data', r.carplay.length === 0 && r.avb.length === 0);
    ok('failing: one log line for the streak, not one per retry',
        count(r.patchd, /no DLT data from 3 starts in a row \(last: exit code 1: .*Connection refused\)/) === 1, r.patchd.join('\n'));
    ok('failing: no receiving line', count(r.patchd, /receiving DLT/) === 0);

    /* The connection comes up and DLT flows. */
    dlt.set('stream');
    r = await waitFor(p, 'three DLT lines', function (r) { return r.dlt.run && r.dlt.run.lines === 3; });
    var run = r.dlt.run;
    ok('receiving: state', r.dlt.state === 'receiving', r.dlt.state);
    ok('receiving: failure streak reset', r.dlt.failed_runs === 0, r.dlt.failed_runs);
    ok('receiving: first and last data times', run.first_data >= run.started && run.last_data >= run.first_data, JSON.stringify(run));
    ok('receiving: client line kept as a message', /dlt_client_connect: connected/.test(run.messages), run.messages);
    ok('receiving: carplay marker routed', r.carplay.length === 1 && r.carplay[0].marker && r.carplay[0].msg.indexOf('DLT ') === 0 &&
        r.carplay[0].msg.indexOf('Adding display: 2') > 0, JSON.stringify(r.carplay));
    ok('receiving: marker also in the marker ring', r.markers.length === 1 && r.markers[0].msg === r.carplay[0].msg, JSON.stringify(r.markers));
    ok('receiving: AVB stream line routed', r.avb.length === 1 && r.avb[0].msg.indexOf('301a9ee') > 0, JSON.stringify(r.avb));
    ok('receiving: one recovery log line', count(r.patchd, /dlt-receive: receiving DLT after \d+ failed starts/) === 1, r.patchd.join('\n'));
    var runsAtStream = r.dlt.runs;

    /* Save logs receives the rings and DLT health in one reply before the socket closes. */
    var ls = path.join(path.dirname(p.sock), 'patch-logs.sock');
    ok('logs socket: there, 0660', fs.existsSync(ls) && (fs.statSync(ls).mode & 0o777) === 0o660);
    var got = await logsSock(ls, '{"cmd":"logs"}\n');
    ok('logs socket: one reply with the rings and DLT health, no state', got.length === 1 && got[0].ev === 'logs' &&
        got[0].carplay.length === 1 && got[0].avb.length === 1 && got[0].dlt.state === 'receiving' && Array.isArray(got[0].patchd) &&
        !('patch' in got[0]) && !('aa' in got[0]), JSON.stringify(got).slice(0, 300));
    /* kombi-net on the logs socket: collected then, one at a time, without
     * holding up the logs answer */
    var t0 = Date.now();
    var both = Promise.all([logsSock(ls, '{"cmd":"kombi-net"}\n'), sleep(200).then(function () { return logsSock(ls, '{"cmd":"kombi-net"}\n'); }),
        sleep(300).then(function () { return logsSock(ls, '{"cmd":"logs"}\n').then(function (g) { return { g: g, ms: Date.now() - t0 }; }); })]);
    var kn = await both;
    ok('logs socket: kombi-net collected and answered', kn[0].length === 1 && kn[0][0].ev === 'kombi-net' &&
        /-- IPsec associations[^\n]*\nkombi\[3\]: ESTABLISHED/.test(kn[0][0].text) && /-- ping /.test(kn[0][0].text), JSON.stringify(kn[0]).slice(0, 400));
    ok('logs socket: a second kombi-net meanwhile told another is under way', kn[1].length === 1 &&
        kn[1][0].text === '(another collection is under way)\n', JSON.stringify(kn[1]));
    ok('logs socket: logs answered at once while kombi-net runs', kn[2].g.length === 1 && kn[2].g[0].ev === 'logs' && kn[2].ms < 900, kn[2].ms + ' ms');
    got = await logsSock(ls, '{"cmd":"revert"}\n');
    ok('logs socket: another command gets nothing', got.length === 0, JSON.stringify(got));
    got = await logsSock(ls, '{"cmd":"status"}\n');
    ok('logs socket: no status either', got.length === 0, JSON.stringify(got));

    /* The receiving run ends (killed); the next one connects silently. */
    dlt.set('hold');
    r = await waitFor(p, 'the next run after the stream', function (r) {
        return r.dlt.runs > runsAtStream && r.dlt.state === 'starting';
    });
    x = r.dlt.last_exit;
    ok('ended: last exit is the receiving run', x.signal === 'SIGTERM' && x.code === null && x.lines === 3 && x.first_data !== null, JSON.stringify(x));
    ok('ended: the new run starts empty', r.dlt.run.lines === 0 && r.dlt.run.first_data === null && r.dlt.run.last_data === null &&
        r.dlt.run.messages === '', JSON.stringify(r.dlt.run));
    ok('ended: a run with data is not a failure', r.dlt.failed_runs === 0, r.dlt.failed_runs);
    ok('ended: no log line for it', count(r.patchd, /dlt-receive/) === 2, r.patchd.join('\n'));

    /* It fails again: a new streak gets its own line. */
    dlt.set('refuse');
    r = await waitFor(p, 'a second streak', function (r) { return r.dlt.failed_runs >= 4; });
    ok('second streak: logged once more', count(r.patchd, /no DLT data from 3 starts in a row/) === 2, r.patchd.join('\n'));
    ok('second streak: every run since the stream counted, the silent one too',
        r.dlt.failed_runs === r.dlt.runs - runsAtStream - (r.dlt.run ? 1 : 0), JSON.stringify(r.dlt));

    dlt.set('quit');
    await sleep(100);
    p.child.kill('SIGTERM');
}

/* No dlt-receive on the unit. */
async function missing() {
    var r, x, q = startPatchd('b', path.join(dir, 'no-such-dlt-receive'));
    r = await waitFor(q, 'four missing-binary starts', function (r) { return r.dlt.failed_runs >= 4; });
    x = r.dlt.last_exit;
    ok('missing: spawn error recorded', /ENOENT/.test(x.error) && x.lines === 0, JSON.stringify(x));
    ok('missing: not receiving', r.dlt.state !== 'receiving', r.dlt.state);
    ok('missing: the spawn error logged once', count(r.patchd, /DLT markers unavailable/) === 1, r.patchd.join('\n'));
    ok('missing: the streak logged once', count(r.patchd, /no DLT data from 3 starts in a row \(last: spawn .*ENOENT\)/) === 1, r.patchd.join('\n'));
    q.child.kill('SIGTERM');
}

/* The respawn delay backs off over consecutive failed starts and stays
 * capped, so a DLT daemon that never accepts a local client is not
 * respawned at a fixed short interval forever. The timer starts on
 * exit. Process startup time varies with host load and is not backoff. */
async function backoff() {
    var BK_BASE = 200, BK_CAP = 800, r, dlt = fakeDlt('c');
    dlt.set('refuse');
    var b = startPatchd('c', dlt.path, { WOC_DLT_RETRY_MS: String(BK_BASE), WOC_DLT_RETRY_MAX_MS: String(BK_CAP) });
    var exits = [];
    var until = Date.now() + 10000;
    while (exits.length < 6 && Date.now() < until) {
        r = await logs(b);
        var last = r && r.dlt.last_exit;
        if (last && (!exits.length || exits[exits.length - 1].started !== last.started)) exits.push(last);
        await sleep(15);
    }
    ok('backoff: enough failed starts observed', exits.length >= 5, exits.length);
    var gaps = [];
    for (var g = 1; g < exits.length; g++) gaps.push(exits[g].started - exits[g - 1].ended);
    ok('backoff: the delay grows with the streak', gaps.length >= 3 && gaps[1] > gaps[0] + 50 && gaps[2] > gaps[1] + 50, JSON.stringify(gaps));
    ok('backoff: the delay stays capped', Math.max.apply(null, gaps) <= BK_CAP + 400, JSON.stringify(gaps));
    b.child.kill('SIGTERM');
}

function policy() {
    var rules = require('../dlt_policy.js');
    var gaps = [0, 1, 2, 3, 4, 5, 1000000].map(function (n) { return rules.retryDelay(n, 5000, 60000); });
    ok('backoff: base after data, doubles to one minute and stays capped', gaps.join() === '5000,5000,10000,20000,40000,60000,60000', gaps);
    ok('capture: stale status ignored even when it fails', rules.windowState(2, 3, true) === null);
    var stopped = rules.windowState(3, 3, false, 'closed'), failed = rules.windowState(4, 3, true);
    ok('capture: a failed read keeps polling without enabling the receiver', !failed.open && failed.poll);
    ok('capture: a stop can close its own window', !stopped.open && !stopped.poll);
}

async function main() {
    fakeCapture(DEFAULT_CAPTURE_SOCK).state = 'open';
    if (FAULT) return lifecycle();
    policy();
    var faults = ['early', 'late', 'uncaught'];
    var faultRuns = faults.map(faultRun);
    await Promise.all([backoff(), lifecycle(), missing(), capturePolls(), windowGates()]);
    var faultResults = await Promise.all(faultRuns);

    /* A run that fails before patchd answers, after, or with an uncaught
     * exception still reports the failure and leaves no patchd behind. */
    for (var i = 0; i < faults.length; i++) {
        var f = faults[i];
        var res = faultResults[i];
        ok('cleanup, ' + f + ' fault: the run fails with it', res.code !== 0 && res.out.indexOf('injected ' + f + ' fault') >= 0, res.code + '\n' + res.out);
        ok('cleanup, ' + f + ' fault: no patchd outlives the run', res.closed, res.out);
    }
}

main().catch(function (e) { ok('no exception', false, e.stack); }).then(function () {
    process.stdout.write(ok.fails ? ok.fails + ' FAILED\n' : 'all passed\n');
    process.exit(ok.fails ? 1 : 0);
});
