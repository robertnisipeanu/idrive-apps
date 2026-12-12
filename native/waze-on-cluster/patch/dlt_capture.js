// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
'use strict';

var fs = require('fs');
var net = require('net');
var path = require('path');

var DIR = process.env.WOC_CAPTURE_DIR || '/run/woc-dlt-capture';
// dlt-daemon's compiled-in default; /etc/dlt.conf leaves ControlSocketPath unset.
var CTRL = process.env.WOC_DLT_SOCKET || '/run/dlt-files/dlt-ctrl.sock';
var PORT = Number(process.env.WOC_DLT_PORT || 3490);
var TRACE = process.env.WOC_TRACE_DIR || '/run/logntrace';
var TIMEOUT = 2000;
/* The capture window spans a whole map test: disconnect the phone,
 * reconnect, the CarPlay handshake and the projection config — the markers only
 * exist over DLT for the few seconds of that config, so a short window misses
 * them. Still bounded and auto-restored. */
var DURATION = Math.min(Number(process.env.WOC_CAPTURE_MS) || 300000, 300000);
var RETRY = Number(process.env.WOC_CAPTURE_RETRY_MS) || 5000;
var STATE = path.join(DIR, 'state.json');
var PROC = process.env.WOC_DLT_PROC || '/proc';
// The capture's default log level, INFO: the level the log-and-trace manager
// sets when it turns tracing on. A lower one is raised for the window only.
var LEVEL = 4;

function call(fn) {
    var args = Array.prototype.slice.call(arguments, 1);
    return new Promise(function (resolve, reject) {
        fn.apply(fs, args.concat(function (err, v) { if (err) reject(err); else resolve(v); }));
    });
}

// The firmware control dispatcher dereferences its application table before
// dispatching any request. An app FIFO held by the daemon proves registration;
// an empty daemon must receive no control requests (including restores).
// Read asynchronously, so a daemon that hosts the service is not held up;
// /proc is scanned only until a dlt-daemon is found, then that process is
// checked first.
var daemonPid = null;
async function isDaemon(pid) {
    try { return (await call(fs.readFile, path.join(PROC, pid, 'comm'), 'utf8')).trim() === 'dlt-daemon'; }
    catch (err) { return false; }
}
async function holdsPipe(pid) {
    var dir = path.join(PROC, pid, 'fd'), fds;
    try { fds = await call(fs.readdir, dir); } catch (err) { return false; }
    for (var i = 0; i < fds.length; i++) {
        try { if (/\/dltpipes\/dlt\d+$/.test(await call(fs.readlink, path.join(dir, fds[i])))) return true; }
        catch (err) { /* closed meanwhile */ }
    }
    return false;
}
async function registeredClient() {
    if (daemonPid !== null && await isDaemon(daemonPid) && await holdsPipe(daemonPid)) return true;
    var pids = (await call(fs.readdir, PROC)).filter(function (pid) { return /^\d+$/.test(pid) && pid !== daemonPid; });
    for (var i = 0; i < pids.length; i++) {
        if (await isDaemon(pids[i]) && await holdsPipe(pids[i])) { daemonPid = pids[i]; return true; }
    }
    return false;
}

// A control request on the daemon's socket, as libdlt's dlt-control sends it
// (UEH/WEID/WTMS, ECU MGHS, APP/CON). Resolves with the response payload after
// its service id: the status byte, then the service's own data.
function request(service, data) {
    return registeredClient().then(function (registered) {
        if (!registered) throw new Error('No registered DLT client; control request refused');
        return exchange(service, data);
    });
}
function exchange(service, data) {
    return new Promise(function (resolve, reject) {
        var socket = net.connect(CTRL), buf = Buffer.alloc(0), finished = false;
        var timer = setTimeout(function () { done(new Error('DLT acknowledgement timed out')); }, TIMEOUT);
        function done(err, reply) {
            if (finished) return;
            finished = true;
            clearTimeout(timer);
            socket.destroy();
            if (err) reject(err); else resolve(reply);
        }
        socket.on('error', done);
        socket.on('end', function () { done(new Error('DLT closed without acknowledgement')); });
        socket.on('connect', function () {
            var head = Buffer.from('3500001b4d47485300000000160141505000434f4e00', 'hex');
            var id = Buffer.alloc(4);
            id.writeUInt32LE(service, 0);
            head.writeUInt16BE(head.length + 4 + data.length, 2);
            socket.write(Buffer.concat([head, id, Buffer.from(data)]));
        });
        socket.on('data', function (data) {
            buf = Buffer.concat([buf, data]);
            if (buf.length > 65536) return done(new Error('DLT response too large'));
            while (buf.length >= 4) {
                var htyp = buf[0], length = buf.readUInt16BE(2);
                var extra = ((htyp & 4) ? 4 : 0) + ((htyp & 8) ? 4 : 0) + ((htyp & 16) ? 4 : 0);
                var ext = 4 + extra, payload = ext + ((htyp & 1) ? 10 : 0);
                if ((htyp >> 5) !== 1 || length < payload) return done(new Error('Invalid DLT header'));
                if (buf.length < length) return;
                var frame = buf.slice(0, length);
                buf = buf.slice(length);
                if (!(htyp & 1) || frame[ext] !== 0x26 || length < payload + 5) continue;
                var id = (htyp & 2) ? frame.readUInt32BE(payload) : frame.readUInt32LE(payload);
                if (id !== service) continue;
                done(null, frame.slice(payload + 4));
                return;
            }
        });
    });
}

// BMW's 0xf13 service uses OFF=0, ON=1, BUFFER=2. This is a control request,
// not the similarly named persistent user LoggingMode service.
function setMode(mode) {
    return request(0xf13, [mode]).then(function (reply) {
        if (reply[0] !== 0) throw new Error('DLT rejected mode: ' + reply[0]);
    });
}

// The default log level (OFF=0 .. VERBOSE=6) applies to every context that
// has no level of its own; at OFF those send nothing even while tracing is ON.
function getLevel() {
    return request(0x04, []).then(function (reply) {
        if (reply[0] !== 0) throw new Error('DLT rejected default log level read: ' + reply[0]);
        if (reply.length < 2 || reply[1] > 6) throw new Error('Invalid DLT default log level');
        return reply[1];
    });
}

function setLevel(level) {
    return request(0x11, [level, 0x72, 0x65, 0x6d, 0x6f]).then(function (reply) {
        if (reply[0] !== 0) throw new Error('DLT rejected default log level: ' + reply[0]);
    });
}

/* A context's log level (OFF=0 .. VERBOSE=6; -1: it follows the default),
 * as dlt-control -l sets it: the daemon passes it to the app. */
function setContextLevel(apid, ctid, level) {
    var data = Buffer.alloc(13);
    data.write(apid, 0, 4, 'latin1');
    data.write(ctid, 4, 4, 'latin1');
    data[8] = level & 0xff;
    data.write('remo', 9, 4, 'latin1');
    return request(0x01, data).then(function (reply) {
        if (reply[0] !== 0) throw new Error('DLT rejected the log level of ' + apid + '/' + ctid + ': ' + reply[0]);
    });
}

/* get_log_info's reply with descriptions (options 7): [{ apid, desc,
 * contexts: [{ ctid, level, desc }] }]. */
function parseLogInfo(reply) {
    if (reply[0] !== 7) throw new Error('DLT log info unavailable: ' + reply[0]);
    var o = 1, apps = [];
    function take(n) {
        if (o + n > reply.length) throw new Error('DLT log info cut short');
        o += n;
        return reply.slice(o - n, o);
    }
    function u16() { return take(2).readUInt16LE(0); }
    function id() { return take(4).toString('latin1').replace(/\0+$/, ''); }
    for (var a = u16(), i = 0; i < a; i++) {
        var app = { apid: id(), contexts: [] };
        for (var c = u16(), j = 0; j < c; j++) {
            var ctid = id(), level = take(2).readInt8(0);
            app.contexts.push({ ctid: ctid, level: level, desc: take(u16()).toString('latin1') });
        }
        app.desc = take(u16()).toString('latin1');
        apps.push(app);
    }
    return apps;
}

/* The contexts the follow raises: those of CarPlay's and Android Auto's
 * apps (by the app's description) that carry Cinemo's lines (by the
 * context's), below INFO, a context that follows the default counted at
 * the default. */
var PROJECTION_APP = /carplay|android auto/i, CINEMO_CONTEXT = /^cinemo/i;
function cinemoContexts(apps, defaultLevel) {
    var out = [];
    apps.forEach(function (app) {
        if (!PROJECTION_APP.test(app.desc)) return;
        app.contexts.forEach(function (c) {
            var level = c.level < 0 ? defaultLevel : c.level;
            if (CINEMO_CONTEXT.test(c.desc) && level < LEVEL) out.push({ apid: app.apid, ctid: c.ctid, level: c.level });
        });
    });
    return out;
}
function logInfo() {
    return request(0x03, Buffer.from('07000000000000000072656d6f', 'hex')).then(parseLogInfo);
}

async function listening() {
    // Connecting a probe client would drain the daemon's buffered startup logs.
    var read = false, open = false;
    ['tcp', 'tcp6'].forEach(function (name) {
        try {
            var text = fs.readFileSync(path.join(PROC, 'net', name), 'utf8');
            read = true;
            text.split('\n').forEach(function (line) {
                var fields = line.trim().split(/\s+/);
                if (fields[3] === '0A' && parseInt((fields[1] || '').split(':')[1], 16) === PORT) open = true;
            });
        } catch (err) { if (err.code !== 'ENOENT') throw err; }
    });
    if (!read) throw new Error('Cannot read DLT listener state from procfs');
    return open;
}

function secureDir() {
    try { fs.mkdirSync(DIR, 0o700); } catch (err) { if (err.code !== 'EEXIST') throw err; }
    var st = fs.lstatSync(DIR);
    if (!st.isDirectory() || st.uid !== process.getuid() || (st.mode & 0o077))
        throw new Error('Capture directory must be owned by the service user, mode 0700');
}

function readState() {
    try { return JSON.parse(fs.readFileSync(STATE, 'utf8')); }
    catch (err) {
        if (err.code === 'ENOENT') return { state: 'closed', owned: false, closes_at: null, error: null };
        throw err;
    }
}

function writeState(state) {
    fs.writeFileSync(STATE + '.tmp', JSON.stringify(state) + '\n', { mode: 0o600 });
    fs.renameSync(STATE + '.tmp', STATE);
}

// The daemon has no mode getter; its iDLT records name the mode. Each
// lifecycle (a resume included) starts a new <lifecycle>_dltd.idlt from the
// daemon and <lifecycle>_LTM.idlt from the log-and-trace manager, and an
// older lifecycle's files may be gone. Lines read "<date> <time> <monotonic
// ms> <text>"; both writers use CLOCK_MONOTONIC.
var DAEMON_RECORDS = [
    // Its state changes. A client closing also writes "buffer state", but only
    // while the listener is open or within a mode request that records itself.
    [/Tracing OFF: Switched to log mode off state/, 0],
    [/Tracing ON: Switched to buffer state for socket connections/, 2],
    [/Tracing ON: Switched to send direct state/, null],
    // Every 0xf13 request it handled, also one that changed nothing.
    [/Control message received: Log mode set: OFF\s*$/, 0],
    [/Control message received: Log mode set: BUFFER\s*$/, 2],
    [/Control message received: Log mode set: ON\s*$/, 1]
];
// The manager runs dlt-control -z only when its own last mode differs, and
// writes "successful" also when it sent nothing. Such a record therefore says
// what the daemon was last told, and has no daemon record of its own.
var LTM_RECORD = /Sending logmode (OFF|ON|BUFFER) to daemon (successful|unsuccessful)\s*$/;
var LTM_MODES = { OFF: 0, ON: 1, BUFFER: 2 };

// The newest mode record of one file, as { time, mode } (mode null: refuse).
function newestRecord(file, read) {
    var st;
    try { st = fs.statSync(file); } catch (err) { if (err.code === 'ENOENT') return null; throw err; }
    // A file at either writer's 500-line cap may have dropped a newer record.
    if (st.size > 256 * 1024) throw new Error('DLT state record too large');
    var lines = fs.readFileSync(file, 'utf8').trim().split('\n');
    if (lines.length >= 500) throw new Error('DLT state record saturated; starting mode unknown');
    var found = null;
    lines.forEach(function (line) {
        var mode = read(line);
        if (mode === undefined) return;
        var time = /^\S+ \S+ (\d+) /.exec(line);
        found = { time: time ? Number(time[1]) : NaN, mode: mode };
    });
    return found;
}

function daemonMode(line) {
    for (var i = 0; i < DAEMON_RECORDS.length; i++) if (DAEMON_RECORDS[i][0].test(line)) return DAEMON_RECORDS[i][1];
}

function ltmMode(line) {
    var m = LTM_RECORD.exec(line);
    if (m) return m[2] === 'successful' ? LTM_MODES[m[1]] : null;
}

// The starting mode, from the newest record that names one. A daemon record
// newer than the manager's decides. A manager record that is newer must agree
// with the daemon's newest: had it sent its mode, the daemon would have
// recorded that request after its own older record. A closed TCP listener
// tells BUFFER from ON. Anything else refuses.
function baseline() {
    var numbers = {};
    fs.readdirSync(TRACE).forEach(function (name) {
        var m = /^(\d+)_(?:dltd|LTM)\.idlt$/.exec(name);
        if (m) numbers[m[1]] = Number(m[1]);
    });
    var order = Object.keys(numbers).map(function (k) { return numbers[k]; }).sort(function (a, b) { return b - a; });
    var daemon = null, ltm = null;
    for (var i = 0; i < order.length && !daemon; i++) {
        var n = order[i];
        daemon = newestRecord(path.join(TRACE, n + '_dltd.idlt'), daemonMode);
        if (daemon) daemon.lifecycle = n;
        if (!ltm) {
            ltm = newestRecord(path.join(TRACE, n + '_LTM.idlt'), ltmMode);
            if (ltm) ltm.lifecycle = n;
        }
    }
    var mode;
    if (ltm && (!daemon || ltm.lifecycle > daemon.lifecycle ||
        (ltm.lifecycle === daemon.lifecycle && !(ltm.time < daemon.time)))) {
        if (daemon && daemon.mode !== ltm.mode) throw new Error('DLT state records disagree; capture refused');
        mode = ltm.mode;
    } else if (daemon) mode = daemon.mode;
    if (mode === 0 || mode === 2) return mode;
    throw new Error('Starting DLT mode unknown; capture refused');
}

function delay(ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); }

/* One restore at a time in this process: a caller while one runs gets its
 * result, so two never send the daemon their requests at once. */
var restoring = null;
function restoreOnce() {
    if (!restoring) {
        restoring = restore().then(function (s) { restoring = null; return s; }, function (err) { restoring = null; throw err; });
    }
    return restoring;
}

/* The contexts state.restore_contexts lists put back at their levels, each
 * dropped from the list once done (a context DLT no longer lists is done:
 * its app ended); state written after. */
async function putContextsBack(state) {
    var list = state.restore_contexts || [];
    if (!Array.isArray(list) || !list.every(function (c) {
        return c && typeof c.apid === 'string' && typeof c.ctid === 'string' && c.apid.length <= 4 && c.ctid.length <= 4 &&
            Number.isInteger(c.level) && c.level >= -1 && c.level <= 6;
    })) throw new Error('Invalid saved DLT context levels');
    while (list.length) {
        var c = list[0];
        try { await setContextLevel(c.apid, c.ctid, c.level); }
        catch (err) {
            var listed = (await logInfo()).some(function (a) {
                return a.apid === c.apid && a.contexts.some(function (x) { return x.ctid === c.ctid; });
            });
            if (listed) throw err;
        }
        list.shift();
        state.restore_contexts = list;
        writeState(state);
    }
}

async function restore() {
    var state = readState();
    if (!state.owned) return state;
    if (state.restore_mode !== 0 && state.restore_mode !== 2) throw new Error('Invalid saved DLT restore mode');
    var level = state.restore_level;
    if (level !== undefined && level !== null && !(Number.isInteger(level) && level >= 0 && level < LEVEL))
        throw new Error('Invalid saved DLT restore level');
    state.state = 'closing';
    state.closes_at = null;
    writeState(state);
    var last;
    for (var i = 0; i < 3; i++) {
        try {
            await putContextsBack(state);
            await setMode(state.restore_mode);
            if (level !== undefined && level !== null) await setLevel(level);
            if (await listening()) throw new Error('DLT listener still open after restore');
            state.state = 'closed';
            state.owned = false;
            state.follow = false;
            state.error = null;
            writeState(state);
            return state;
        } catch (err) {
            last = err;
            if (i < 2) await delay(200);
        }
    }
    state.state = 'restore_failed';
    state.error = last.message;
    writeState(state);
    return state;
}

/* The capture service: its control socket (start, stop, follow, unfollow,
 * status), the capture window of at most DURATION and the restore retried
 * every RETRY.
 *
 * follow opens a lease with no window for a DLT client (patchd's
 * dlt-receive, while CarPlay or Android Auto runs): tracing ON, the default
 * log level left as it is, and only the contexts that carry Cinemo's lines
 * in CarPlay's and Android Auto's apps raised to INFO (cinemoContexts), each
 * listed in state.json with its level before it changes. unfollow ends it:
 * the contexts, then the mode put back. A window started during a follow
 * raises the default log level for its time only; its end or a stop puts
 * that back and leaves the follow open. A follow asked for during a window
 * raises the contexts and keeps the lease after the window; an unfollow
 * during a window puts the contexts back and leaves the window. A follow
 * asked for while its listener is closed (another client switched tracing
 * off, or the daemon restarted) puts the levels back, gives the lease up
 * without a mode request and opens a new one from the records as they are
 * then. Replies carry follow ("off", or the lease's state while it is a
 * follow) and show a follow with no window as state "closed", so the app's
 * capture row shows only windows.
 *
 * fault(err) is called once with what would end the standalone process (a
 * failed start, a restore that throws, a socket error); the service is down
 * then: socket closed, timers cleared. holder (in a daemon that hosts it)
 * marks the captures it opens in state.json.
 *
 * The socket is bound under a name of its own and renamed over
 * control.sock, so it replaces a stale one at once; when the service goes
 * down it removes control.sock only while that is still its own socket, never
 * one another service (a waze-on-cluster-capture.service) bound since.
 *
 * Returns { stop(cb), ownsSocket() }. stop takes the service down, waits for
 * a step in progress (an opening capture, a restore) to end and restores a
 * capture this holder opened (with no holder, any capture), then cb(err).
 * ownsSocket: whether control.sock is still the service's socket (null
 * while it is not listening). */
var binds = 0;
function serve(fault, holder, up) {
    var state = null, busy = false, timer = null, stopping = false, server = null, retry = null;
    var down = false, running = 0, idle = [], stopped = null, sock = path.join(DIR, 'control.sock'), ino = null;
    function own() { try { return ino !== null && fs.statSync(sock).ino === ino; } catch (e) { return false; } }
    function end(err) {
        if (down) return;
        down = true;
        clearTimeout(timer);
        timer = null;
        clearInterval(retry);
        var mine = own();
        if (server) try { server.close(); } catch (e) {}
        if (mine) try { fs.unlinkSync(sock); } catch (e) {}
        ino = null;
        if (err) fault(err);
    }
    /* Each asynchronous step; one that fails takes the service down. */
    function step(fn) {
        running++;
        fn().then(settled, function (err) { settled(); end(err); });
    }
    function settled() { if (--running === 0) idle.splice(0).forEach(function (f) { f(); }); }
    function whenIdle(f) { if (running) idle.push(f); else f(); }
    function closeLater() { if (!down) step(close); }
    step(async function () {
        secureDir();
        state = await restoreOnce();
        if (down) return;
        server = net.createServer(accept);
        server.on('error', end);
        var bound = sock + '.' + process.pid + '-' + (++binds);
        try { fs.unlinkSync(bound); } catch (err) { if (err.code !== 'ENOENT') throw err; }
        server.listen(bound, function () {
            try {
                fs.chmodSync(bound, 0o600);
                fs.renameSync(bound, sock);
                ino = fs.statSync(sock).ino;
            } catch (err) { end(err); return; }
            if (down) { try { fs.unlinkSync(sock); } catch (e) {} return; }
            if (up) up();
        });
        retry = setInterval(function () { if (state.owned && state.state === 'restore_failed' && !busy) closeLater(); }, RETRY);
    });
    function accept(socket) {
        var buf = '';
        socket.setTimeout(3000, function () { socket.destroy(); });
        socket.on('error', function () {});
        socket.on('data', function (data) {
            if (down) return socket.destroy();
            buf += data;
            if (buf.length > 256) return socket.destroy();
            var i = buf.indexOf('\n');
            if (i < 0) return;
            socket.removeAllListeners('data');
            var command;
            try { command = JSON.parse(buf.slice(0, i)).cmd; } catch (err) { return socket.destroy(); }
            var open_ = state.owned && state.state === 'open';
            if (command === 'start' && !busy && !stopping && !state.owned) open(false);
            else if (command === 'start' && open_ && state.follow && !state.closes_at && !busy) step(windowOverFollow);
            else if (command === 'follow' && !busy && !stopping && !down) {
                if (!state.owned) open(true);
                else if (open_ && state.follow) step(checkFollow);
                else if (open_) step(followOverWindow);
            } else if (command === 'unfollow' && open_ && state.follow && !busy) {
                if (state.closes_at) step(unfollowInWindow);
                else { state.follow = false; writeState(state); closeLater(); }
            } else if (command === 'stop') closeLater();
            socket.end(JSON.stringify(view(state)) + '\n');
        });
    }
    function view(s) {
        var v = Object.assign({}, s, { follow: s.follow ? s.state : 'off' });
        if (s.follow && !s.closes_at && /^(opening|open|refused)$/.test(s.state)) v.state = 'closed';
        return v;
    }
    function open(follow) {
        busy = true;
        state = { state: 'opening', owned: false, follow: follow, closes_at: null, error: null };
        step(function () { return begin(follow).then(function () { busy = false; if (stopping) closeLater(); }); });
    }
    /* Each step that changes an open lease, one at a time. */
    function exclusive(fn) {
        return async function () {
            if (busy) return;
            busy = true;
            try { await fn(); } finally { busy = false; }
        };
    }
    /* Cinemo's contexts at INFO, each listed with its level first; what was
     * done, or why not, in state.contexts. */
    async function raiseContexts(defaultLevel) {
        try {
            var list = cinemoContexts(await logInfo(), defaultLevel);
            var kept = state.restore_contexts || [];
            list = list.filter(function (c) { return !kept.some(function (k) { return k.apid === c.apid && k.ctid === c.ctid; }); });
            state.restore_contexts = kept.concat(list);
            writeState(state);
            for (var i = 0; i < list.length; i++) await setContextLevel(list[i].apid, list[i].ctid, LEVEL);
            state.contexts = state.restore_contexts.length ? 'at INFO: ' + state.restore_contexts.map(function (c) {
                return c.apid + '/' + c.ctid;
            }).join(' ') : 'no Cinemo context below INFO';
        } catch (err) {
            state.contexts = 'not raised: ' + err.message;
        }
        writeState(state);
    }
    var windowOverFollow = exclusive(async function () {
        try {
            var level = await getLevel();
            if (level < LEVEL) {
                state.restore_level = level;
                writeState(state);
                await setLevel(LEVEL);
            }
        } catch (err) { state.error = err.message; }
        state.closes_at = Date.now() + DURATION;
        timer = setTimeout(closeLater, DURATION);
        writeState(state);
    });
    var followOverWindow = exclusive(async function () {
        state.follow = true;
        writeState(state);
        /* the default as the window's end leaves it */
        var restore = state.restore_level;
        try { await raiseContexts(restore !== null && restore !== undefined ? restore : await getLevel()); }
        catch (err) { state.contexts = 'not raised: ' + err.message; writeState(state); }
    });
    var unfollowInWindow = exclusive(async function () {
        try { await putContextsBack(state); }
        catch (err) { state.error = err.message; }
        state.follow = false;
        writeState(state);
    });
    /* A follow whose listener is gone: the levels back, the lease given up
     * without a mode request, a new one opened. */
    async function checkFollow() {
        if (busy || await listening()) return;
        busy = true;
        var why = 'DLT listener closed by another client';
        try { await putContextsBack(state); }
        catch (err) { why += '; putting the context levels back: ' + err.message; }
        if (state.restore_level !== null && state.restore_level !== undefined) {
            try { await setLevel(state.restore_level); }
            catch (err) { why += '; putting the default log level back: ' + err.message; }
        }
        state = { state: 'closed', owned: false, follow: true, closes_at: null, error: why };
        writeState(state);
        busy = false;
        if (!down && !stopping) open(true);
    }
    async function begin(follow) {
        try {
            if (await listening()) throw new Error('Existing DLT listener active; capture refused');
            if (!(await registeredClient())) throw new Error('No registered DLT client; capture refused');
            var mode = baseline();
            var level = await getLevel();
            if (down) throw new Error('Capture service stopping; capture refused');
            state = { state: 'opening', owned: true, follow: follow, restore_mode: mode,
                restore_level: !follow && level < LEVEL ? level : null, restore_contexts: [],
                closes_at: follow ? null : Date.now() + DURATION, error: null };
            if (holder) state.holder = holder;
            // Record ownership before a change can reach the daemon.
            writeState(state);
            if (!follow) timer = setTimeout(closeLater, DURATION);
            if (state.restore_level !== null) await setLevel(LEVEL);
            await setMode(1);
            if (!(await listening())) throw new Error('DLT acknowledged ON but listener did not open');
            if (follow) await raiseContexts(level);
            state.state = 'open';
            writeState(state);
        } catch (err) {
            clearTimeout(timer);
            timer = null;
            state.error = err.message;
            if (state.owned) {
                var openingError = err.message;
                state = await restoreOnce();
                state.error = openingError;
            } else state.state = 'refused';
            writeState(state);
        }
    }
    /* The window's end, or a stop: a follow under it stays, with the
     * default log level put back; otherwise the lease is restored. */
    async function close() {
        clearTimeout(timer);
        timer = null;
        if (busy) { stopping = true; return; }
        stopping = false;
        if (state.owned && state.follow && state.state === 'open') {
            if (!state.closes_at) return;
            busy = true;
            try {
                if (state.restore_level !== null && state.restore_level !== undefined) await setLevel(state.restore_level);
                state.restore_level = null;
            } catch (err) { state.error = err.message; }
            state.closes_at = null;
            writeState(state);
            busy = false;
            return;
        }
        busy = true;
        state = await restoreOnce();
        busy = false;
    }
    return {
        ownsSocket: function () { return ino === null ? null : own(); },
        stop: function (cb) {
            if (stopped) { stopped.push(cb); return; }
            stopped = [cb];
            end(null);
            whenIdle(function () {
                function done(err) { stopped.forEach(function (f) { f(err || null); }); }
                var disk = null;
                try { disk = readState(); } catch (e) { /* unreadable: the restore says why */ }
                if (disk && (!disk.owned || (holder && disk.holder !== holder))) { done(null); return; }
                restoreOnce().then(function (s) { done(s.owned ? new Error('restore failed: ' + s.error) : null); }, done);
            });
        }
    };
}

/* The capture service inside another daemon (patchd.js --dlt-capture). What
 * would end a process of its own ends this service only: it restores a
 * capture it opened, then starts again, first RESTART_MS later, the wait
 * doubling with each failure in a row up to RESTART_MAX_MS, back to
 * RESTART_MS once a start has served RESTART_MAX_MS. It never gives up, so a
 * capture whose restore keeps failing is restored once it can be, and it
 * never exits the process or throws. log(line). Returns { stop(cb),
 * ownsSocket() }: stop takes it down and restores a capture it opened, then
 * cb(err), within STOP_MS whatever hangs; ownsSocket as serve's (null while
 * it is between starts). */
var RESTART_MS = Number(process.env.WOC_CAPTURE_RESTART_MS) || 5000;
var RESTART_MAX_MS = Number(process.env.WOC_CAPTURE_RESTART_MAX_MS) || 60000;
var STOP_MS = 15000;
function host(log) {
    var holder = 'patchd-' + process.pid + '-' + Date.now();
    var part = null, timer = null, quit = false, settling = null, failures = 0, upAt = null;
    function start() {
        timer = null;
        upAt = null;
        var me = part = serve(function (err) {
            if (upAt !== null && Date.now() - upAt >= RESTART_MAX_MS) failures = 0;
            var wait = Math.min(RESTART_MS * Math.pow(2, Math.min(failures, 20)), RESTART_MAX_MS);
            failures++;
            log('dlt-capture: ' + err.message + '; it starts again in ' + wait / 1000 + ' s');
            settling = me;
            me.stop(function (e) {
                if (e) log('dlt-capture: ' + e.message);
                settling = null;
                if (part === me) part = null;
                if (!quit) timer = setTimeout(start, wait);
            });
        }, holder, function () { upAt = Date.now(); });
    }
    start();
    return {
        ownsSocket: function () { return part ? part.ownsSocket() : null; },
        stop: function (cb) {
            var done = false, bound = setTimeout(function () { finish(new Error('capture stop out of time')); }, STOP_MS);
            function finish(err) { if (done) return; done = true; clearTimeout(bound); cb(err || null); }
            quit = true;
            clearTimeout(timer);
            var p = part || settling;
            if (p) p.stop(finish); else finish(null);
        }
    };
}

if (require.main === module) {
    var action = process.argv[2];
    var fail = function (err) { process.stderr.write('dlt-capture: ' + err.message + '\n'); process.exit(1); };
    if (action === 'restore') {
        Promise.resolve().then(function () { secureDir(); return restoreOnce(); }).then(function (s) {
            if (s.owned) throw new Error(s.error);
        }).catch(fail);
    } else {
        // On its own, as a downgrade's waze-on-cluster-capture.service runs
        // it; systemd runs restore in its ExecStopPost, including after
        // SIGKILL or a failed start.
        serve(fail);
        process.on('unhandledRejection', fail);
        process.on('SIGTERM', function () { process.exit(0); });
        process.on('SIGINT', function () { process.exit(0); });
    }
}
module.exports = { listening: listening, getLevel: getLevel, registeredClient: registeredClient, host: host,
    parseLogInfo: parseLogInfo, cinemoContexts: cinemoContexts };
