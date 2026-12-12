// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
'use strict';
var assert = require('assert'), fs = require('fs');
var net = require('net'), path = require('path'), cp = require('child_process');
var dir = require('./tmp.js').dir();
var helper = path.join(__dirname, '..', 'dlt_capture.js');
var modeAt = [];
var children = [], sockets = [], modes = [], levels = [], reqs = [], behavior = 'ok', tcp, level = 4, ctxDelay = 0, ctxReject = false, modeDelay = 0;
// requests refused on top of behavior's, by their reqs entry
var refuseIf = null;
var env = Object.assign({}, process.env, {
    WOC_CAPTURE_DIR: path.join(dir, 'capture'), WOC_DLT_SOCKET: path.join(dir, 'ctrl'),
    WOC_TRACE_DIR: dir, WOC_CAPTURE_MS: '400',
    WOC_CAPTURE_RETRY_MS: '80', WOC_DLT_PROC: path.join(dir,'proc')
});
function delay(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
function listen(server, address) { return new Promise(function (r) { server.listen(address, r); }); }
async function until(fn) {
    for (var i = 0; i < 250; i++) { if (await fn()) return; await delay(20); }
    throw new Error('condition timed out');
}
function state() { try { return JSON.parse(fs.readFileSync(path.join(env.WOC_CAPTURE_DIR, 'state.json'))); } catch (e) { return {}; } }
function command(cmd) {
    return new Promise(function (resolve, reject) {
        var c = net.connect(path.join(env.WOC_CAPTURE_DIR, 'control.sock')), buf = '';
        c.on('error', reject); c.on('connect', function () { c.write(JSON.stringify(typeof cmd === 'string' ? {cmd:cmd} : cmd) + '\n'); });
        c.on('data', function (d) { buf += d; if (buf.indexOf('\n') >= 0) { c.destroy(); resolve(JSON.parse(buf)); } });
    });
}
function spawn(args, extraEnv) {
    var child = cp.spawn(process.execPath, [helper].concat(args || []), { env: Object.assign({}, env, extraEnv || {}), stdio: ['ignore', 'pipe', 'pipe'] });
    children.push(child); var text = '';
    child.stderr.on('data', function(d) { text += d; });
    child.result = new Promise(function (resolve) { child.on('exit', function (code, sig) { resolve({code:code, signal:sig, text:text}); }); });
    return child;
}
function trace(mode) {
    fs.writeFileSync(path.join(dir, '12_dltd.idlt'), mode === 0 ? '2026/10/26 12:00:00 1 Tracing OFF: Switched to log mode off state \n' : '2026/10/26 12:00:00 1 Tracing ON: Switched to buffer state for socket connections \n');
}
// Replaces every iDLT file of the trace directory with the given ones.
function records(files) {
    fs.readdirSync(dir).filter(function (n) { return /\.idlt$/.test(n); }).forEach(function (n) { fs.unlinkSync(path.join(dir, n)); });
    Object.keys(files).forEach(function (n) { fs.writeFileSync(path.join(dir, n), files[n].join('\n') + '\n'); });
}
/* The daemon's apps and contexts (get_log_info, set_log_level): CarPlay's
 * and Android Auto's Cinemo contexts, others of theirs, and another app's
 * Cinemo context. */
var APPS;
function apps() {
    APPS = [
        { apid: 'ACP', desc: 'Apple CarPlay', contexts: [{ ctid: 'CCIN', level: -1, desc: 'Cinemo Common' },
            { ctid: 'CCLG', level: 2, desc: 'Cinemo Internal Log' }, { ctid: 'MAIN', level: -1, desc: 'Apple CarPlay' }] },
        { apid: 'AAPD', desc: 'Android Auto Projected Daemon', contexts: [{ ctid: 'CILG', level: -1, desc: 'Cinemo Internal Log' },
            { ctid: 'CIEV', level: 5, desc: 'Cinemo Events' }, { ctid: 'ACH', level: -1, desc: 'Audio Control Handler' }] },
        { apid: 'DEVM', desc: 'Device Manager|Connectivity', contexts: [{ ctid: 'CINB', level: 1, desc: 'Cinemo Backend Context' }] }
    ];
}
apps();
function logInfoReply(apid) {
    var apps = APPS.filter(function (a) { return a.apid === apid; });
    if (!apps.length) return '3500001b4d47485300000000260141505000434f4e00030000000' + '8';
    var parts = [Buffer.from([7]), u16(apps.length)];
    function u16(n) { var b = Buffer.alloc(2); b.writeUInt16LE(n, 0); return b; }
    function id(t) { var b = Buffer.alloc(4); b.write(t, 0, 'latin1'); return b; }
    apps.forEach(function (a) {
        parts.push(id(a.apid), u16(a.contexts.length));
        a.contexts.forEach(function (c) {
            var l = Buffer.alloc(2); l.writeInt8(c.level, 0); l.writeInt8(-1, 1);
            parts.push(id(c.ctid), l, u16(c.desc.length), Buffer.from(c.desc, 'latin1'));
        });
        parts.push(u16(a.desc.length), Buffer.from(a.desc, 'latin1'));
    });
    parts.push(Buffer.from('remo'));
    var body = Buffer.concat([Buffer.from('4d47485300000000260141505000434f4e0003000000', 'hex')].concat(parts));
    var head = Buffer.from([0x35, 0, 0, 0]);
    head.writeUInt16BE(4 + body.length, 2);
    return Buffer.concat([head, body]).toString('hex');
}
function line(ms, text) { return '2026/11/07 14:58:42 ' + ms + ' ' + text; }
// The records a resume left on the car: the manager's switch-off, no daemon mode record.
var RESUME = {
    '10673_dltd.idlt': ['2026/11/07 14:58:42 2203678 Control message received: Default log level set: OFF',
        '2026/11/07 14:58:42 2203883 Control message received: Default trace status set: OFF'],
    '10673_LTM.idlt': ['2026/11/07 14:58:42 2203661 Sending logmode OFF to daemon successful ',
        '2026/11/07 14:58:42 2204079 Setting default loglevel and trace status successful ',
        '2026/11/07 14:58:42 2204079 Trace mode off active ',
        '2026/11/07 14:58:42 2204088 Clear DTC : Internal Trace B7F8F3',
        '2026/11/07 14:58:42 2204262 Unconditional internal inactive ']
};
// Starts a capture and waits until the helper's own state leaves opening.
async function settled() {
    await command('start');
    var reply;
    await until(async function() { reply = await command('status'); return reply.state !== 'opening'; });
    return reply;
}
// A capture from these records opens with this mode saved, and restores it.
async function capturesFrom(files, mode, what) {
    records(files); var from = reqs.length;
    assert.strictEqual((await settled()).state, 'open', what + ': ' + JSON.stringify(state()));
    assert.strictEqual(state().restore_mode, mode, what);
    await command('stop'); await until(function() { return state().state === 'closed'; });
    assert.strictEqual(modes[modes.length-1], mode, what);
    return reqs.slice(from);
}
// A capture from these records is refused before any change reaches the daemon.
async function refusedFrom(files, pattern, what) {
    records(files); var from = reqs.length;
    assert.strictEqual((await settled()).state, 'refused', what);
    assert(pattern.test(state().error), what + ': ' + state().error);
    assert.deepStrictEqual(reqs.slice(from).filter(function (r) { return r !== 'get'; }), [], what);
}
function netState(open) {fs.writeFileSync(path.join(env.WOC_DLT_PROC,'net','tcp'),open ? '0: 0100007F:'+Number(env.WOC_DLT_PORT).toString(16)+' 00000000:0000 0A\n' : 'sl local_address rem_address st\n');}
async function openTCP() {
    if (tcp) return;
    tcp = net.createServer(function(c) { sockets.push(c); c.on('error', function() {}); c.on('data', function() {}); });
    await listen(tcp, {host:'127.0.0.1', port:Number(env.WOC_DLT_PORT)});
    netState(true);
}
async function closeTCP() {
    if (!tcp) return;
    netState(false);
    sockets.forEach(function(c) { c.destroy(); }); sockets = [];
    var old = tcp; tcp = null;
    await new Promise(function(r) { old.close(r); });
}
(async function() {
    fs.mkdirSync(env.WOC_DLT_PROC);fs.mkdirSync(path.join(env.WOC_DLT_PROC,'9'));
    fs.writeFileSync(path.join(env.WOC_DLT_PROC,'9','comm'),'dlt-daemon\n');
    fs.mkdirSync(path.join(env.WOC_DLT_PROC,'9','fd'));
    var clientFD=path.join(env.WOC_DLT_PROC,'9','fd','10');
    fs.symlinkSync('/run/dlt-files/dltpipes/dlt99',clientFD);
    var reserve = net.createServer(); await listen(reserve, {host:'127.0.0.1',port:0});
    env.WOC_DLT_PORT = String(reserve.address().port);fs.mkdirSync(path.join(env.WOC_DLT_PROC,'net'));netState(false); await new Promise(function(r) { reserve.close(r); });
    var ctrl = net.createServer(function(c) {
        var buf = Buffer.alloc(0);
        c.on('error', function() {});
        c.on('data', async function(d) {
            buf = Buffer.concat([buf,d]); if (buf.length < 4 || buf.length < buf.readUInt16BE(2)) return;
            var req = buf.slice(0, buf.readUInt16BE(2)); buf = Buffer.alloc(0);
            var service = req.readUInt32LE(22), reply;
            // Frozen request fixtures: BMW libdlt's UEH/WEID/WTMS control envelope.
            if (service === 0x04) {
                assert.strictEqual(req.toString('hex'), '3500001a4d47485300000000160141505000434f4e0004000000');
                reqs.push('get');
                if (behavior === 'get-reject') reply = '3500001c4d47485300000000260141505000434f4e00040000000100';
                else reply = '3500001c4d47485300000000260141505000434f4e000400000000' + ('0' + level.toString(16)).slice(-2);
            } else if (service === 0x03) {
                var asked = req.slice(27, 31).toString('latin1').replace(/\0+$/, '');
                assert.strictEqual(req[26], 7); assert.strictEqual(req.slice(31).toString('hex'), '0000000072656d6f');
                reqs.push('info ' + asked);
                reply = logInfoReply(asked);
            } else if (service === 0x01) {
                var key = req.slice(26, 30).toString('latin1').replace(/\0+$/, '') + '/' + req.slice(30, 34).toString('latin1').replace(/\0+$/, '');
                var to = req.readInt8(34);
                assert.strictEqual(req.slice(35).toString(), 'remo');
                reqs.push('ctx ' + key + ' ' + to);
                if (ctxDelay) await delay(ctxDelay);
                var known = APPS.some(function (a) { return a.contexts.some(function (c) { return a.apid + '/' + c.ctid === key; }); });
                if (known && ctxReject && to !== 4) { reply = '3500001b4d47485300000000260141505000434f4e000100000001'; known = null; }
                else if (known) APPS.forEach(function (a) { a.contexts.forEach(function (c) { if (a.apid + '/' + c.ctid === key) c.level = to; }); });
                if (known !== null) reply = '3500001b4d47485300000000260141505000434f4e00010000000' + (known ? '0' : '2');
            } else if (service === 0x11) {
                assert.strictEqual(req.slice(0,26).toString('hex'), '3500001f4d47485300000000160141505000434f4e0011000000');
                assert.strictEqual(req.slice(27).toString(), 'remo');
                reqs.push('level ' + req[26]); levels.push(req[26]);
                if (behavior === 'hang' || (behavior === 'restore-hang' && req[26] !== 4)) return;
                var refuse = behavior === 'reject' || (behavior === 'restore-level-reject' && req[26] !== 4) ||
                    ((behavior === 'raise-reject' || behavior === 'raise-and-restore-reject') && req[26] === 4) ||
                    !!(refuseIf && refuseIf('level ' + req[26]));
                if (!refuse) level = req[26];
                reply = '3500001b4d47485300000000260141505000434f4e00110000000' + (refuse ? '1' : '0');
            } else {
                assert.strictEqual(req.slice(0,26).toString('hex'), '3500001b4d47485300000000160141505000434f4e00130f0000');
                var mode = req[26]; modes.push(mode); reqs.push('mode ' + mode); modeAt.push([mode, Date.now()]);
                if (behavior === 'hang' || (behavior === 'restore-hang' && mode !== 1)) return;
                if (modeDelay) await delay(modeDelay);
                var rejectMode = behavior === 'reject' || (behavior === 'reject-on' && mode === 1) ||
                    (behavior === 'raise-and-restore-reject' && mode !== 1) || !!(refuseIf && refuseIf('mode ' + mode));
                if (!rejectMode) {
                    if (mode === 1) await openTCP(); else { await closeTCP(); trace(mode); }
                }
                reply = '3500001b4d47485300000000260141505000434f4e00130f00000' + (rejectMode ? '1' : '0');
            }
            reply = Buffer.from(reply,'hex');
            // Fragmented acknowledgement exercises stream reassembly.
            c.write(reply.slice(0,3)); setTimeout(function() { c.end(reply.slice(3)); }, 5);
        });
    });
    await listen(ctrl, env.WOC_DLT_SOCKET);
    trace(2);
    var daemon = spawn();
    await until(function() { return fs.existsSync(path.join(env.WOC_CAPTURE_DIR,'control.sock')); });
    await command('status'); await delay(60); assert.deepStrictEqual(modes, [], 'startup/status must not toggle DLT');
    await command('start'); await until(function() { return state().state === 'open'; });
    var deadline = state().closes_at;
    for (var i=0;i<4;i++) { await command('start'); await command('status'); }
    assert.strictEqual(state().closes_at, deadline, 'requests cannot extend capture');
    await until(function() { return state().state === 'closed'; }); assert.deepStrictEqual(modes,[1,2]);
    console.log('ok fixed deadline, passive reads, acknowledgement and verified restore');
    await openTCP(); var before = modes.length; await command('start');
    await until(function() { return state().state === 'refused'; }); assert.strictEqual(modes.length,before);
    await closeTCP(); fs.writeFileSync(path.join(dir,'12_dltd.idlt'),'no state record\n');
    await command('start'); await until(function() { return state().state === 'refused' && /unknown/.test(state().error); });
    assert.strictEqual(modes.length,before); console.log('ok pre-existing trace and unknown baseline refused without mutation');
    fs.unlinkSync(clientFD);trace(2);await command('start');
    await until(function() { return state().state === 'refused'; });
    assert.strictEqual(modes.length,before,'an empty daemon gets no request');
    fs.symlinkSync('/run/dlt-files/dltpipes/dlt99',clientFD);
    console.log('ok empty daemon receives no control request');
    trace(0); await command('start'); await until(function() { return state().state === 'open'; });
    await command('stop'); await until(function() { return state().state === 'closed'; });
    assert.strictEqual(modes[modes.length-1],0); console.log('ok OFF baseline restored as OFF');
    trace(0); fs.writeFileSync(path.join(dir,'13_dltd.idlt'),'2026/10/26 12:00:00 1 iDLT ~ new lifecycle\n');
    await command('start'); await until(function() { return state().state === 'open'; });
    await command('stop'); await until(function() { return state().state === 'closed'; });
    assert.strictEqual(modes[modes.length-1],0); fs.unlinkSync(path.join(dir,'13_dltd.idlt'));
    console.log('ok baseline from an earlier lifecycle record');
    trace(2); behavior='reject'; await command('start');
    await until(function() { return state().state === 'restore_failed'; });
    assert.strictEqual(state().owned,true); assert(/rejected/.test(state().error));
    behavior='ok'; await until(function() { return !state().owned; });
    assert.strictEqual(state().state, 'refused'); assert(/rejected mode/.test(state().error)); assert.strictEqual(modes[modes.length-1], 2);
    console.log('ok rejected acknowledgement, visible failed restore, recovery; then the window shows as refused, with its reason');
    trace(2); await command('start'); await until(function() { return state().state === 'open'; });
    daemon.kill('SIGKILL'); await daemon.result;
    assert.strictEqual(state().owned,true);
    var cleanup = spawn(['restore']); assert.strictEqual((await cleanup.result).code,0);
    assert.strictEqual(state().owned,false); assert.strictEqual(tcp,null);
    console.log('ok independent ExecStopPost restores owned lease after SIGKILL');
    before=modes.length; cleanup=spawn(['restore']); assert.strictEqual((await cleanup.result).code,0);
    assert.strictEqual(modes.length,before,'no owned lease means no restore command');
    daemon=spawn(); await until(async function() { try { await command('status'); return true; } catch(e) { return false; } }); behavior='hang'; trace(2); await command('start');
    await until(function() { return state().owned; }); await command('stop');
    behavior='ok'; await until(function() { return state().state === 'closed'; });
    assert.strictEqual(modes[modes.length-1],2); console.log('ok stop during pending start and ambiguous timeout restores baseline');
    assert.deepStrictEqual(levels, [], 'a default log level of INFO is left alone');

    level = 0;
    assert.deepStrictEqual(await capturesFrom(RESUME, 0, 'after resume'), ['get', 'mode 1', 'level 4', 'level 0', 'mode 0']);
    assert.strictEqual(level, 0);
    console.log('ok after-resume records: OFF, default log level raised to INFO for the window, both restored');
    behavior = 'restore-level-reject'; records(RESUME);
    await command('start'); await until(function() { return state().state === 'open'; });
    await command('stop'); await until(function() { return state().state === 'restore_failed'; });
    assert.strictEqual(state().restore_level, 0, 'the level to put back stays saved'); assert(/default log level/.test(state().error));
    assert.strictEqual(state().owned, false, 'the mode is put back whatever the level does'); assert.strictEqual(modes[modes.length-1], 0);
    behavior = 'ok'; await until(function() { return state().state === 'closed'; });
    assert.strictEqual(level, 0); assert.strictEqual(state().restore_level, null);
    console.log('ok a rejected default log level restore stays saved and visible, the mode put back, the level retried');
    level = 4;

    await capturesFrom({ '20_dltd.idlt': [line(100, 'Tracing ON: Switched to buffer state for socket connections ')],
        '21_dltd.idlt': [line(300, 'Tracing OFF: Switched to log mode off state ')],
        '21_LTM.idlt': [line(299, 'Sending logmode OFF to daemon successful ')],
        '22_dltd.idlt': [line(500, 'Control message received: Default log level set: OFF')],
        '22_LTM.idlt': [line(400, 'Setting default loglevel and trace status successful ')] }, 0, 'newest lifecycle with a record');
    await capturesFrom({ '21_dltd.idlt': [line(100, 'Tracing OFF: Switched to log mode off state '),
        line(100, 'Control message received: Log mode set: OFF'),
        line(200, 'Tracing ON: Switched to buffer state for socket connections '),
        line(200, 'Control message received: Log mode set: BUFFER')],
        '21_LTM.idlt': [line(101, 'Sending logmode OFF to daemon successful '),
        line(201, 'Sending logmode BUFFER to daemon successful ')] }, 2, 'manager sends in order');
    await capturesFrom({ '21_dltd.idlt': [line(100, 'Tracing OFF: Switched to log mode off state ')],
        '21_LTM.idlt': [line(101, 'Sending logmode OFF to daemon successful ')],
        '22_dltd.idlt': [line(200, 'Tracing ON: Switched to buffer state for socket connections ')] }, 2,
        'a newer daemon record overrides the manager');
    await capturesFrom({ '21_dltd.idlt': [line(100, 'Tracing ON: Switched to send direct state '),
        line(200, 'Tracing OFF: Switched to log mode off state '),
        line(200, 'Tracing ON: Switched to buffer state for socket connections '),
        line(200, 'Control message received: Log mode set: OFF')] }, 0, 'OFF while a client was attached');
    console.log('ok newest record wins across numbered files and writers');
    await capturesFrom({ '30_LTM.idlt': [line(100, 'Sending logmode BUFFER to daemon successful ')] }, 2, 'manager only, BUFFER');
    await capturesFrom({ '30_dltd.idlt': [line(100, 'Control message received: Log mode set: OFF')] }, 0, 'daemon request only');
    await capturesFrom({ '30_dltd.idlt': [line(100, 'Control message received: Default log level set: INFO')],
        '29_dltd.idlt': [line(50, 'Tracing ON: Switched to buffer state for socket connections ')],
        '30_LTM.idlt': [line(90, 'Sending logmode BUFFER to daemon successful ')] }, 2, 'manager agrees with an older lifecycle');
    console.log('ok a manager record without its daemon record, and the reverse');

    await refusedFrom({ '30_LTM.idlt': [line(100, 'Sending logmode OFF to daemon unsuccessful ')] }, /unknown/, 'failed send');
    await refusedFrom({ '30_dltd.idlt': [line(100, 'Tracing OFF: Switched to log mode off state ')],
        '30_LTM.idlt': [line(100, 'Sending logmode OFF to daemon successful '),
        line(200, 'Sending logmode OFF to daemon unsuccessful ')] }, /disagree/, 'failed send after a daemon record');
    await refusedFrom({ '30_dltd.idlt': [line(100, 'Tracing ON: Switched to buffer state for socket connections ')],
        '30_LTM.idlt': [line(200, 'Sending logmode OFF to daemon successful ')] }, /disagree/, 'manager contradicts daemon');
    await refusedFrom({ '29_dltd.idlt': [line(100, 'Tracing ON: Switched to buffer state for socket connections ')],
        '30_LTM.idlt': [line(200, 'Sending logmode OFF to daemon successful ')] }, /disagree/, 'contradiction across lifecycles');
    await refusedFrom({ '30_dltd.idlt': [line(100, 'Tracing OFF: Switched to log mode off state ')],
        '30_LTM.idlt': ['Sending logmode BUFFER to daemon successful '] }, /disagree/, 'an untimed manager record');
    await refusedFrom({ '30_dltd.idlt': [line(100, 'Control message received: Log mode set: ON')] }, /unknown/, 'ON, listener closed');
    await refusedFrom({ '30_LTM.idlt': [line(100, 'Sending logmode ON to daemon successful ')] }, /unknown/, 'manager ON');
    await refusedFrom({ '30_LTM.idlt': [line(100, 'Trace mode off active '), line(101, 'Unconditional internal inactive ')] },
        /unknown/, 'manager lines that name no mode');
    var full = []; for (var j = 0; j < 500; j++) full.push(line(j, 'Setting default loglevel and trace status successful '));
    await refusedFrom({ '30_LTM.idlt': full.concat([line(600, 'Sending logmode OFF to daemon successful ')]) },
        /saturated/, 'saturated manager file');
    behavior = 'get-reject';
    await refusedFrom(RESUME, /default log level read/, 'unreadable default log level');
    behavior = 'ok';
    console.log('ok ambiguous, contradictory and unreadable records refused without mutation');

    level = 0; records(RESUME);
    await command('start'); await until(function() { return state().state === 'open'; });
    assert.strictEqual(level, 4);
    daemon.kill('SIGKILL'); await daemon.result;
    cleanup = spawn(['restore']); assert.strictEqual((await cleanup.result).code, 0);
    assert.strictEqual(state().owned, false); assert.strictEqual(level, 0); assert.strictEqual(modes[modes.length-1], 0);
    console.log('ok ExecStopPost restores the default log level after SIGKILL');

    daemon = spawn(); await until(async function() { try { await command('status'); return true; } catch(e) { return false; } });
    function follow(app, session) { return command({ cmd: 'follow', app: app, session: session }); }
    async function followOpen(app, session) {
        var r; await until(async function() { r = await follow(app, session); return r.follow === 'open'; }); return r;
    }
    async function off() { var r; await until(async function() { r = await command('unfollow'); return r.follow === 'off'; }); return r; }
    level = 0; records(RESUME); var from = reqs.length;
    var seen = await followOpen('carplay', 's1');
    assert.deepStrictEqual(reqs.slice(from), ['mode 1', 'info ACP', 'get', 'ctx ACP/CCIN 4', 'ctx ACP/CCLG 4']);
    assert.strictEqual(level, 0, 'the default log level is left as it is');
    assert.deepStrictEqual(state().restore_contexts, [{ apid: 'ACP', ctid: 'CCIN', level: -1 }, { apid: 'ACP', ctid: 'CCLG', level: 2 }]);
    assert.strictEqual(seen.state, 'closed'); assert.strictEqual(seen.contexts, 'at INFO: ACP/CCIN ACP/CCLG');
    console.log('ok follow: tracing ON, only the followed app\'s Cinemo contexts raised, the default left');
    from = reqs.length;
    await followOpen('aapd', 's2');
    assert.deepStrictEqual(reqs.slice(from), ['ctx ACP/CCIN -1', 'ctx ACP/CCLG 2', 'info AAPD', 'get', 'ctx AAPD/CILG 4']);
    console.log('ok follow: another app\'s session puts the first app\'s contexts back and raises its own');

    from = reqs.length;
    seen = await command('start');
    assert.strictEqual(seen.state, 'opening', 'a start over a follow replies opening'); assert(seen.closes_at > Date.now());
    await until(function() { return state().state === 'open'; }); assert.strictEqual(level, 4);
    await until(function() { return state().state === 'closed'; }); assert.strictEqual(level, 0);
    assert.deepStrictEqual(reqs.slice(from), ['get', 'level 4', 'level 0']);
    console.log('ok a window over a follow raises the default for its time only');
    from = reqs.length; behavior = 'raise-reject';
    await command('start'); await until(function() { return state().state === 'refused'; });
    assert(/default log level not raised/.test(state().error)); assert.strictEqual(state().closes_at, null); assert.strictEqual(level, 0);
    behavior = 'ok'; assert.strictEqual((await command('status')).follow, 'open');
    console.log('ok a window whose default log level cannot be raised is refused, the level left, the follow open');
    behavior = 'restore-level-reject';
    await command('start'); await until(function() { return state().state === 'open'; });
    await until(function() { return state().state === 'restore_failed'; });
    assert.strictEqual(state().restore_level, 0); assert(/default log level not put back/.test(state().error));
    behavior = 'ok'; await until(function() { return state().state === 'closed'; });
    assert.strictEqual(level, 0); assert.strictEqual(state().restore_level, null); assert.strictEqual((await command('status')).follow, 'open');
    console.log('ok a window\'s level that cannot be put back stays saved and is retried until it is');
    ctxDelay = 700; from = reqs.length;
    var change = follow('carplay', 's3');
    await delay(100); await command('start');
    await change; ctxDelay = 0;
    await until(function() { return state().state === 'closed' && level === 0; });
    assert.strictEqual((await followOpen('carplay', 's3')).follow, 'open');
    console.log('ok a window that starts and ends during a follow step is not lost: its level put back');
    ctxDelay = 700;
    change = follow('aapd', 's4');
    await delay(100); await command('start'); await delay(50); await command('stop');
    await change; ctxDelay = 0;
    await until(function() { return state().state === 'closed' && level === 0; });
    await followOpen('aapd', 's4');
    console.log('ok a stop that arrives during a follow step is not lost');

    from = reqs.length;
    netState(false); var flap = follow('aapd', 's4'); await delay(100); netState(true); await flap; await delay(400);
    assert.deepStrictEqual(reqs.slice(from), [], 'a listener missing from one read only keeps the lease');
    assert.strictEqual(state().follow_state, 'open');
    console.log('ok a listener one read of the socket tables misses is not taken for a lost lease');
    from = reqs.length; ctxReject = true;
    await closeTCP(); records({ '20000_dltd.idlt': [line(1, 'Tracing ON: Switched to buffer state for socket connections ')] });
    await follow('aapd', 's4'); await until(function() { return reqs.slice(from).indexOf('mode 1') >= 0 && state().follow_state === 'open'; });
    assert.deepStrictEqual(state().restore_contexts, [{ apid: 'AAPD', ctid: 'CILG', level: -1 }], 'the level to put back kept, not INFO');
    ctxReject = false; await until(function() { return state().follow_state === 'open'; });
    console.log('ok a listener another client closed: levels that cannot be put back are kept, the lease opened again');

    from = reqs.length; ctxReject = true;
    seen = await command('unfollow');
    assert.strictEqual(seen.state, 'closed', 'an unfollow shows nothing in the capture row');
    await until(function() { return modes[modes.length - 1] === 2 && !state().owned; });
    assert.deepStrictEqual(state().restore_contexts, [{ apid: 'AAPD', ctid: 'CILG', level: -1 }]);
    assert((await command('status')).follow === 'closing'); assert.strictEqual(tcp, null);
    ctxReject = false; await off();
    assert.strictEqual(APPS[1].contexts[0].level, -1); assert.deepStrictEqual(state().restore_contexts, []);
    console.log('ok unfollow: a context the daemon refuses does not hold the mode back; it is kept and retried');

    await openTCP(); from = reqs.length;
    seen = await follow('carplay', 's5'); await delay(100);
    for (var k = 0; k < 4; k++) { seen = await follow('carplay', 's5'); await delay(50); }
    assert.strictEqual(seen.follow, 'refused'); assert(/Existing DLT listener active/.test(seen.follow_error));
    assert.strictEqual(seen.state, 'closed', 'a refused follow shows nothing in the capture row');
    assert.deepStrictEqual(reqs.slice(from), [], 'a refused follow sends nothing and is not tried again for its session');
    await closeTCP(); await followOpen('carplay', 's6'); await off();
    console.log('ok a refused follow says why once, sends nothing, and is tried again at the next session');

    var full = []; for (var j = 0; j < 400; j++) full.push(line(j, 'Setting default loglevel and trace status successful '));
    records({ '30_dltd.idlt': full.concat([line(500, 'Tracing ON: Switched to buffer state for socket connections ')]) });
    from = reqs.length; seen = await follow('carplay', 's7'); await delay(100); seen = await command('status');
    assert.strictEqual(seen.follow, 'refused'); assert(/at 401 of 500 lines/.test(seen.follow_error), seen.follow_error);
    assert.deepStrictEqual(reqs.slice(from), []);
    await command('unfollow'); await command('start'); await until(function() { return state().state === 'open'; });
    await command('stop'); await until(function() { return state().state === 'closed'; });
    console.log('ok a follow is refused from 400 lines of the daemon\'s record on; a capture window still opens');

    /* commands that arrive while a step waits */
    apps(); level = 0; records(RESUME); behavior = 'reject-on'; modeDelay = 300;
    var opening = follow('aapd', 'r1'); await delay(80); await command('unfollow'); await opening;
    await until(function() { return modes[modes.length - 1] === 0 && !state().owned; });
    behavior = 'ok'; modeDelay = 0;
    assert((await command('status')).follow === 'off', 'the service is still up after an unfollow during an open that fails');
    console.log('ok an unfollow during a follow\'s open that fails: no crash, the lease put back');
    from = reqs.length; modeDelay = 300;
    opening = follow('aapd', 'r2'); await delay(80); await command('unfollow'); await opening;
    await until(function() { return modes[modes.length - 1] === 0 && !state().owned; }); modeDelay = 0;
    assert.deepStrictEqual(reqs.slice(from).filter(function (r) { return /^ctx/.test(r); }), [], 'no context raised for a follow ended meanwhile');
    console.log('ok an unfollow during a follow\'s open that succeeds: no context raised, the lease put back');
    var near = []; for (j = 0; j < 400; j++) near.push(line(j, 'Setting default loglevel and trace status successful '));
    for (k = 0; k < 8; k++) {
        records({ '31_dltd.idlt': near.concat([line(500, 'Tracing ON: Switched to buffer state for socket connections ')]) });
        var both = [follow('carplay', 'h' + k), command('start')];
        await Promise.all(both);
        await until(function() { return state().state === 'open' || state().state === 'refused'; });
        assert.strictEqual(state().state, 'open', 'a window started during a follow-only refusal is not refused: ' + state().error);
        await command('unfollow'); await command('stop'); await until(function() { return state().state === 'closed' && !state().owned; });
    }
    console.log('ok a window started during a follow\'s open is refused only for a window\'s reasons');

    /* the backoff stands while the same command repeats */
    records(RESUME); apps(); level = 0;
    await followOpen('carplay', 'b1'); ctxReject = true; from = reqs.length;
    var t0 = Date.now();
    while (Date.now() - t0 < 1200) { await command('unfollow'); await delay(40); }
    var tries = reqs.slice(from).filter(function (r) { return r === 'ctx ACP/CCIN -1'; }).length;
    assert(tries >= 2 && tries <= 6, 'put-backs tried by the backoff only, not per command: ' + tries);
    ctxReject = false; await off();
    console.log('ok repeated unfollows do not cut the backoff short (' + tries + ' tries in 1.2 s)');
    modeDelay = 300; await command('start'); await until(function() { return state().state === 'open'; });
    await command('stop'); await delay(100);
    assert.strictEqual((await command('status')).follow, 'off', 'a window closing is no follow closing');
    modeDelay = 0; await until(function() { return state().state === 'closed'; });
    console.log('ok a window that closes with no follow shows no follow closing');

    /* a restart of the followed app (a new session for it): its contexts
     * raised again if it registered them at their defaults */
    await followOpen('carplay', 'n1'); from = reqs.length;
    APPS[0].contexts.forEach(function (c) { c.level = c.ctid === 'CCLG' ? 2 : -1; });
    await followOpen('carplay', 'n2');
    assert.deepStrictEqual(reqs.slice(from).filter(function (r) { return /^ctx/.test(r); }), ['ctx ACP/CCIN 4', 'ctx ACP/CCLG 4']);
    assert.deepStrictEqual(state().restore_contexts, [{ apid: 'ACP', ctid: 'CCIN', level: -1 }, { apid: 'ACP', ctid: 'CCLG', level: 2 }]);
    await off();
    console.log('ok a new session of the same app raises its contexts again, the levels to put back as first saved');

    /* the window's row: its own errors only */
    behavior = 'raise-and-restore-reject';
    await command('start'); await until(function() { return state().state === 'restore_failed'; });
    assert(state().owned && /rejected mode/.test(state().error), JSON.stringify(state()));
    behavior = 'ok'; await until(function() { return !state().owned; });
    assert.strictEqual(state().state, 'refused'); assert(/default log level not raised/.test(state().error));
    console.log('ok a window whose raise fails and whose put-back fails shows restore_failed, then refused once put back');
    await followOpen('carplay', 'w1'); ctxReject = true; await command('unfollow');
    await until(function() { return !state().owned; });
    await command('start'); await until(function() { return state().state === 'open'; });
    await command('stop'); await until(function() { return !state().owned && state().state !== 'closing'; });
    assert.strictEqual(state().state, 'closed', 'a follow\'s put-back failure stays out of the window: ' + JSON.stringify(state()));
    ctxReject = false; await off();
    console.log('ok a follow\'s put-back failure does not show in the capture row');

    /* the window's row from the window's own steps only */
    apps(); level = 0; records(RESUME); await openTCP();
    seen = await command('start'); await until(function() { return state().state === 'refused'; }); await closeTCP();
    await followOpen('carplay', 'o1'); behavior = 'raise-and-restore-reject';
    await command('unfollow'); await until(function() { return state().follow_state === 'closing' && state().follow_error; });
    await delay(200);
    assert.strictEqual(state().state, 'refused', 'a follow\'s mode put-back failing after a refused window: ' + JSON.stringify(state()));
    assert(/rejected mode/.test(state().follow_error), state().follow_error);
    behavior = 'ok'; await off(); assert.strictEqual(state().state, 'refused');
    console.log('ok a follow\'s put-back failure after a refused window stays on the follow\'s row');
    /* an open that fails and is put back leaves nothing to retry and no
     * error for the next window (a slow retry, so a stale one would show) */
    daemon.kill('SIGTERM'); await daemon.result;
    daemon = spawn([], { WOC_CAPTURE_RETRY_MS: '5000' });
    await until(async function() { try { await command('status'); return true; } catch(e) { return false; } });
    behavior = 'reject-on';
    await command('start'); await until(function() { return state().state !== 'opening' && !state().owned && modes[modes.length - 1] === 0; });
    assert.strictEqual(state().state, 'refused'); assert(/rejected mode/.test(state().error)); behavior = 'ok';
    modeDelay = 300;
    seen = await command('start');
    assert.strictEqual(seen.error, null, 'a new start has none of the last window\'s errors');
    await delay(100);
    seen = await command('stop');
    assert(seen.state === 'closing' || seen.state === 'closed', 'the next window\'s stop while it opens: ' + JSON.stringify(seen));
    modeDelay = 0;
    await until(function() { return state().state === 'closed' && !state().owned; });
    daemon.kill('SIGTERM'); await daemon.result;
    daemon = spawn(); await until(async function() { try { await command('status'); return true; } catch(e) { return false; } });
    console.log('ok a window whose open fails and is put back: refused with its reason, nothing to retry, no error left for the next window');
    behavior = 'reject'; modeAt = [];
    await command('start'); await until(function() { return modeAt.filter(function (m) { return m[0] === 0; }).length >= 4; });
    var backs = modeAt.filter(function (m) { return m[0] === 0; });
    for (var q = 1; q < backs.length; q++) assert(backs[q][1] - backs[q - 1][1] >= 50, 'one put-back a run, not two: ' + JSON.stringify(backs));
    behavior = 'ok'; await until(function() { return !state().owned; });
    console.log('ok one put-back of the mode a run');

    /* the window's bound on a monotonic clock: a step back of the wall clock does not keep it open */
    daemon.kill('SIGTERM'); await daemon.result;
    var STEP = path.join(dir, 'step'), PRE = path.join(dir, 'step.js');
    fs.writeFileSync(PRE, "var fs = require('fs'), real = Date.now; Date.now = function () { return real() - (fs.existsSync(" + JSON.stringify(STEP) + ") ? 3600000 : 0); };\n");
    daemon = spawn([], { NODE_OPTIONS: '--require ' + PRE });
    await until(async function() { try { await command('status'); return true; } catch(e) { return false; } });
    await command('start'); await until(function() { return state().state === 'open'; });
    fs.writeFileSync(STEP, '');
    await until(function() { return state().state === 'closed'; });
    fs.unlinkSync(STEP);
    console.log('ok a step back of the wall clock does not keep a window open past its bound');

    /* a restore that fails at the service's start stays shown, on its row */
    await command('start'); await until(function() { return state().state === 'open'; });
    daemon.kill('SIGKILL'); await daemon.result; behavior = 'reject';
    daemon = spawn(); await until(async function() { try { await command('status'); return true; } catch(e) { return false; } });
    await delay(300);
    seen = await command('status');
    assert.strictEqual(seen.state, 'restore_failed', 'a window\'s lease left from before the start: ' + JSON.stringify(seen));
    assert.strictEqual(seen.follow, 'off');
    behavior = 'ok'; await until(function() { return state().state === 'closed' && !state().owned; });
    await followOpen('carplay', 'k1');
    daemon.kill('SIGKILL'); await daemon.result; behavior = 'reject';
    daemon = spawn(); await until(async function() { try { await command('status'); return true; } catch(e) { return false; } });
    await delay(300);
    seen = await command('status');
    assert.strictEqual(seen.state, 'closed', 'a follow\'s lease is not shown on the window\'s row: ' + JSON.stringify(seen));
    assert.strictEqual(seen.follow, 'closing'); assert(/rejected/.test(seen.follow_error), JSON.stringify(seen));
    behavior = 'ok'; await until(function() { return !state().owned && !state().restore_contexts.length; });
    console.log('ok a restore that fails at the service\'s start stays shown: a window\'s on its row, a follow\'s on the follow\'s');

    /* one run's effects, on a service whose retry is slow */
    daemon.kill('SIGTERM'); await daemon.result;
    async function slow() {
        daemon = spawn([], { WOC_CAPTURE_RETRY_MS: '5000', WOC_CAPTURE_MS: '5000' });
        await until(async function() { try { await command('status'); return true; } catch(e) { return false; } });
    }
    async function fresh() {
        daemon.kill('SIGTERM'); await daemon.result; behavior = 'ok';
        cleanup = spawn(['restore']); await cleanup.result;
        await slow();
    }
    apps(); level = 4; records(RESUME); await slow();
    behavior = 'reject'; await command('start'); await until(function() { return state().state === 'restore_failed'; });
    behavior = 'ok'; from = reqs.length;
    await command('start'); await until(function() { return state().state === 'open' || state().state === 'closed'; });
    assert.strictEqual(state().state, 'open', 'a start after a half-open lease is put back opens in the same run: ' + JSON.stringify(state()));
    assert.deepStrictEqual(reqs.slice(from).filter(function (r) { return /^mode/.test(r); }), ['mode 0', 'mode 1']);
    await command('stop'); await until(function() { return state().state === 'closed' && !state().owned; });
    console.log('ok a start after a half-open lease is put back opens in that run');

    await fresh(); behavior = 'reject';
    await follow('carplay', 'b1'); await until(function() { return state().follow_state === 'refused' && state().owned; });
    await command('start'); await delay(200); await command('stop'); await delay(200);
    assert.notStrictEqual(state().state, 'restore_failed', 'a follow\'s half-open lease is not the window\'s: ' + JSON.stringify(state()));
    await fresh(); behavior = 'reject';
    await command('start'); await until(function() { return state().state === 'restore_failed'; });
    await follow('aapd', 'b2'); await delay(300);
    assert.strictEqual(state().state, 'restore_failed', 'a window\'s half-open lease stays the window\'s: ' + JSON.stringify(state()));
    console.log('ok a half-open lease stays its opener\'s until it is put back');

    await fresh(); from = reqs.length;
    await command('start'); await until(function() { return state().state === 'open'; });
    await closeTCP(); records({ '20001_dltd.idlt': [line(1, 'Tracing ON: Switched to buffer state for socket connections ')] });
    await follow('carplay', 'd1'); await until(function() { return reqs.slice(from).filter(function (r) { return r === 'mode 1'; }).length === 2 && state().state === 'open' && state().follow_state === 'open'; });
    seen = await command('stop');
    assert.notStrictEqual(seen.state, 'restore_failed', 'a lost listener whose lease opened again is no window error: ' + JSON.stringify(seen));
    await command('unfollow'); await until(function() { return !state().owned; });
    assert.strictEqual(state().state, 'closed', JSON.stringify(state()));
    console.log('ok a lost listener whose lease opens again leaves no error');

    await fresh(); apps(); level = 0;
    await followOpen('carplay', 'e1'); ctxReject = true; from = reqs.length;
    await command('unfollow'); await delay(600);
    var sets = reqs.slice(from).filter(function (r) { return r === 'ctx ACP/CCIN -1'; }).length;
    assert.strictEqual(sets, 1, 'each context put back once a run: ' + JSON.stringify(reqs.slice(from)));
    assert.strictEqual((state().follow_error.match(/context levels not put back/g) || []).length, 1, state().follow_error);
    ctxReject = false;
    console.log('ok each context put back once a run');

    /* a lease opened after one put back gets its own put-back in that run */
    function modesSince() { return reqs.slice(from).filter(function (r) { return /^mode/.test(r); }); }
    await fresh(); level = 0; behavior = 'reject';
    await command('start'); await until(function() { return state().state === 'restore_failed' && state().owned; });
    behavior = 'raise-reject'; from = reqs.length;
    await command('start'); await until(function() { return state().state !== 'opening' && state().state !== 'open'; }); await delay(300);
    assert.deepStrictEqual([modesSince().length, state().owned, state().state], [3, false, 'refused'],
        'a lease whose raise fails, opened after a half-open one was put back: ' + JSON.stringify([modesSince(), state()]));
    await fresh(); level = 0; behavior = 'reject';
    await command('start'); await until(function() { return state().state === 'restore_failed' && state().owned; });
    behavior = 'reject-on'; from = reqs.length;
    await command('start'); await until(function() { return state().state !== 'opening' && state().state !== 'open'; }); await delay(300);
    assert.deepStrictEqual([modesSince().length, state().owned, state().state], [3, false, 'refused'],
        'a lease whose open fails, opened after a half-open one was put back: ' + JSON.stringify([modesSince(), state()]));
    behavior = 'ok';
    console.log('ok each lease is put back once a run, one opened after a put-back too');

    /* an open lease whose put-back failed stays its opener's */
    await fresh(); apps(); level = 0;
    await followOpen('carplay', 'p1'); behavior = 'raise-and-restore-reject';
    await command('unfollow'); await until(function() { return state().follow_state === 'closing' && state().follow_error; });
    await command('start'); await delay(400);
    assert.notStrictEqual(state().state, 'restore_failed', 'a follow\'s failed put-back is not the window\'s: ' + JSON.stringify(state()));
    assert.strictEqual(state().lease_owner, 'follow', JSON.stringify(state()));
    assert(/rejected mode/.test(state().follow_error), state().follow_error);
    behavior = 'ok'; await command('stop'); await until(function() { return !state().owned; });
    assert.notStrictEqual(state().state, 'restore_failed', JSON.stringify(state()));
    console.log('ok an open lease whose put-back failed stays its opener\'s until put back');

    /* the default level put back at most once a run */
    function levelBacks() { return reqs.slice(from).filter(function (r) { return r === 'level 0'; }).length; }
    await fresh(); level = 0;
    await command('start'); await until(function() { return state().state === 'open'; });
    await closeTCP(); behavior = 'restore-level-reject'; from = reqs.length;
    await command('stop'); await until(function() { return !state().owned; }); await delay(300);
    assert.strictEqual(levelBacks(), 1, 'a lost listener, then the end of the run: ' + JSON.stringify(reqs.slice(from)));
    assert.strictEqual((state().error.match(/default log level not put back/g) || []).length, 1, state().error);
    await fresh(); level = 0; from = reqs.length;
    refuseIf = function (r) { return /^level/.test(r); };
    await command('start'); await until(function() { return state().state !== 'open' && state().state !== 'opening'; }); await delay(300);
    assert.strictEqual(levelBacks(), 1, 'a raise and its put-back failing, then the end of the run: ' + JSON.stringify(reqs.slice(from)));
    assert.strictEqual((state().error.match(/default log level not put back/g) || []).length, 1, state().error);
    refuseIf = null;
    console.log('ok the default log level put back at most once a run');

    /* each put-back once a run for what it is for: a level raised after one
     * put back, a context saved after one put back, get their own */
    var BUFFER = { '20001_dltd.idlt': [line(1, 'Tracing ON: Switched to buffer state for socket connections ')] };
    var since;
    function ctxSince(r) { return reqs.slice(from).filter(function (x) { return x === r; }).length; }
    await fresh(); apps(); level = 0;
    await command('start'); await until(function() { return state().state === 'open'; });
    await closeTCP(); records(BUFFER); behavior = 'raise-reject'; from = reqs.length;
    await follow('carplay', 'r1'); await until(function() { return state().state !== 'open' && state().state !== 'opening'; }); await delay(300);
    assert.deepStrictEqual([levelBacks(), state().state, state().restore_level], [2, 'refused', null],
        'a level raised after a lost listener\'s put-back, whose raise fails: ' + JSON.stringify([reqs.slice(from), state()]));
    behavior = 'ok'; await off();
    console.log('ok a level raised again after a put-back in the same run is put back in that run');

    await fresh(); apps(); level = 0;
    await followOpen('carplay', 't1'); ctxReject = true; ctxDelay = 150; from = reqs.length;
    await follow('aapd', 't2'); await until(function() { return ctxSince('ctx ACP/CCIN -1') > 0; });
    await command('unfollow'); await until(function() { return !state().owned; });
    since = reqs.slice(from); since = since.slice(0, since.indexOf('mode 2'));
    assert.deepStrictEqual(since.filter(function (r) { return r === 'ctx ACP/CCIN -1'; }).length, 1, 'an app switch, then an unfollow, in one run: ' + JSON.stringify(reqs.slice(from)));
    ctxReject = false; ctxDelay = 0;
    await fresh(); apps(); level = 0;
    await followOpen('carplay', 'u1'); await closeTCP(); records(BUFFER); ctxDelay = 150; from = reqs.length;
    await follow('carplay', 'u1'); await until(function() { return ctxSince('ctx ACP/CCIN 4') > 0; });
    await command('unfollow'); await until(function() { return !state().owned; }); ctxDelay = 0;
    since = reqs.slice(from); var back = since.lastIndexOf('ctx ACP/CCIN -1'), lastMode = since.length - 1 - since.slice().reverse().findIndex(function (r) { return /^mode/.test(r); });
    assert(back > since.indexOf('ctx ACP/CCIN 4') && back < lastMode, 'a context saved after the run\'s first put-back goes back before the mode: ' + JSON.stringify(since));
    assert.deepStrictEqual(state().restore_contexts, []);
    console.log('ok each saved context put back once a run, before the mode, whichever step asks');

    /* a startup restore that fails leaves the follow's lease its own */
    await fresh(); apps(); level = 0;
    await followOpen('carplay', 'v1');
    daemon.kill('SIGKILL'); await daemon.result;
    behavior = 'raise-and-restore-reject'; ctxReject = true; ctxDelay = 100;
    await slow(); await command('start'); await delay(800);
    assert.strictEqual(state().lease_owner, 'follow', JSON.stringify(state()));
    assert.notStrictEqual(state().state, 'restore_failed', 'a follow\'s lease the startup restore could not put back is not the window\'s: ' + JSON.stringify(state()));
    assert(/rejected mode/.test(state().follow_error), JSON.stringify(state()));
    behavior = 'ok'; ctxReject = false; ctxDelay = 0;
    await command('stop'); await until(function() { return !state().owned && !state().restore_contexts.length; });
    console.log('ok a follow\'s lease the startup restore could not put back stays the follow\'s');

    daemon.kill('SIGKILL'); await daemon.result; behavior = 'ok';
    cleanup = spawn(['restore']); await cleanup.result;
    fs.writeFileSync(path.join(env.WOC_CAPTURE_DIR, 'state.json'), JSON.stringify({ state: 'opening', owned: false, closes_at: Date.now() + 300000,
        error: null, follow: 'carplay', follow_state: 'refused', follow_error: 'Existing DLT listener active; capture refused', restore_contexts: [] }) + '\n');
    daemon = spawn(); await until(async function() { try { await command('status'); return true; } catch(e) { return false; } });
    seen = await command('status');
    assert.strictEqual(seen.state, 'closed'); assert.strictEqual(seen.closes_at, null);
    assert.strictEqual(seen.follow, 'off'); assert.strictEqual(seen.follow_error, null);
    console.log('ok a start leaves no window, follow or error of the last run that is not still to put back');

    apps(); level = 0; records(RESUME);
    await followOpen('carplay', 's8');
    daemon.kill('SIGKILL'); await daemon.result;
    cleanup = spawn(['restore']); assert.strictEqual((await cleanup.result).code, 0);
    assert.strictEqual(state().owned, false); assert.strictEqual(modes[modes.length-1], 0); assert.strictEqual(tcp, null);
    assert.deepStrictEqual(APPS.map(function (a) { return a.contexts.map(function (c) { return c.level; }); }), [[-1, 2, -1], [-1, 5, -1], [1]]);
    console.log('ok follow: ExecStopPost puts the contexts and the mode back after SIGKILL');
    daemon = spawn(); await until(async function() { try { await command('status'); return true; } catch(e) { return false; } });
    from = reqs.length; await followOpen('carplay', 's9');
    assert.deepStrictEqual(reqs.slice(from).filter(function (r) { return /^ctx/.test(r); }), ['ctx ACP/CCIN 4', 'ctx ACP/CCLG 4']);
    await off();
    console.log('ok the first follow after a restart raises its contexts again');
    daemon.kill('SIGTERM'); await daemon.result;
    await new Promise(function(r) { ctrl.close(r); }); await closeTCP();
    console.log('DLT capture lifecycle passed');
})().catch(function(err) { console.error(err.stack); process.exitCode=1; }).then(function() {
    children.forEach(function(c) { try { c.kill('SIGKILL'); } catch(e) {} });
    // This directory is exclusively created by this test.
    cp.execFileSync('rm',['-rf',dir]);
    process.exit(process.exitCode || 0);
});
