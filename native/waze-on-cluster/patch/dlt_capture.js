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
    if (reply[0] !== 7) throw new Error('DLT log info unavailable: status ' + reply[0]);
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

/* The apps a follow names: CarPlay's and Android Auto's DLT app, each
 * checked by its description before its contexts change. Their Cinemo
 * contexts (by the context's description) carry Cinemo's lines. */
var APPS = { carplay: { apid: 'ACP', desc: /carplay/i }, aapd: { apid: 'AAPD', desc: /android auto/i } };
var CINEMO_CONTEXT = /^cinemo/i;

/* One app's entry of get_log_info, or null when DLT does not list it; asked
 * of that app alone, so the reply stays small. */
function appInfo(apid) {
    var data = Buffer.alloc(13);
    data[0] = 7;
    data.write(apid, 1, 4, 'latin1');
    data.write('remo', 9, 4, 'latin1');
    return request(0x03, data).then(function (reply) {
        if (reply[0] === 8) return null;   /* no such app */
        return parseLogInfo(reply).filter(function (a) { return a.apid === apid; })[0] || null;
    });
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

/* Lines in the daemon's record of the newest lifecycle (0 with none). */
function recordLines() {
    var newest = -1;
    fs.readdirSync(TRACE).forEach(function (name) {
        var m = /^(\d+)_dltd\.idlt$/.exec(name);
        if (m && Number(m[1]) > newest) newest = Number(m[1]);
    });
    if (newest < 0) return 0;
    return fs.readFileSync(path.join(TRACE, newest + '_dltd.idlt'), 'utf8').split('\n').filter(Boolean).length;
}

function monoMs() { var t = process.hrtime(); return t[0] * 1000 + t[1] / 1e6; }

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

function validContexts(list) {
    return Array.isArray(list) && list.every(function (c) {
        return c && typeof c.apid === 'string' && typeof c.ctid === 'string' && c.apid.length <= 4 && c.ctid.length <= 4 &&
            Number.isInteger(c.level) && c.level >= -1 && c.level <= 6;
    });
}

/* Whether anything the lease changed is still to put back. */
function left(st) {
    return !!(st.owned || (st.restore_level !== null && st.restore_level !== undefined) || (st.restore_contexts || []).length);
}

/* The contexts st.restore_contexts lists (those which(c) picks, or all) put
 * back at their levels. One DLT
 * no longer lists is done (its app ended); one it lists but refuses stays
 * listed, for a later try, and its reason is thrown once the others are
 * done. st is written after each. */
async function putContextsBack(st, which) {
    var keep = [], why = [];
    var list = (st.restore_contexts || []).slice();
    for (var i = 0; i < list.length; i++) {
        var c = list[i];
        if (which && !which(c)) { keep.push(c); continue; }
        try { await setContextLevel(c.apid, c.ctid, c.level); }
        catch (err) {
            var still = true;
            try {
                var app = await appInfo(c.apid);
                still = !!app && app.contexts.some(function (x) { return x.ctid === c.ctid; });
            } catch (e) { /* unknown: kept */ }
            if (still) { keep.push(c); why.push(c.apid + '/' + c.ctid + ': ' + err.message); }
        }
        st.restore_contexts = keep.concat(list.slice(i + 1));
        writeState(st);
    }
    if (why.length) throw new Error('context levels not put back: ' + why.join('; '));
}

/* Everything the lease changed put back, as far as each step goes: the
 * contexts, the default log level, then the tracing mode whatever the
 * first two did. The lease is given up once the mode is back and the
 * listener closed (and is no longer open when that fails); what is not put
 * back stays in st, with its reason thrown. */
async function putBack(st) {
    var why = [];
    try { await putContextsBack(st); } catch (err) { why.push(err.message); }
    if (st.restore_level !== null && st.restore_level !== undefined) {
        try {
            await setLevel(st.restore_level);
            st.restore_level = null;
            writeState(st);
        } catch (err) { why.push('default log level not put back: ' + err.message); }
    }
    if (st.owned) {
        try {
            await setMode(st.restore_mode);
            if (await listening()) throw new Error('DLT listener still open after restore');
            st.owned = false;
            st.lease = 'closed';
        } catch (err) {
            st.lease = 'closing';
            why.push(err.message);
        }
        writeState(st);
    }
    if (why.length) throw new Error(why.join('; '));
}

/* What state.json says the lease changed, put back (at the service's start
 * and stop, and as the unit's ExecStopPost): up to 3 tries. */
async function restore() {
    var st = readState();
    /* what is raised is only what the lease still lists */
    st.contexts_app = st.contexts_session = null;
    st.contexts = null;
    st.lease = st.owned ? st.lease : 'closed';
    if (!left(st)) return st;
    if (st.owned && st.restore_mode !== 0 && st.restore_mode !== 2) throw new Error('Invalid saved DLT restore mode');
    var level = st.restore_level;
    if (level !== undefined && level !== null && !(Number.isInteger(level) && level >= 0 && level < LEVEL))
        throw new Error('Invalid saved DLT restore level');
    if (st.restore_contexts !== undefined && !validContexts(st.restore_contexts)) throw new Error('Invalid saved DLT context levels');
    st.state = 'closing';
    st.closes_at = null;
    writeState(st);
    var last;
    for (var i = 0; i < 3; i++) {
        try {
            await putBack(st);
            st.state = 'closed';
            st.error = null;
            st.follow = null;
            st.follow_state = 'off';
            st.follow_error = null;
            writeState(st);
            return st;
        } catch (err) {
            last = err;
            if (i < 2) await delay(200);
        }
    }
    st.state = 'restore_failed';
    st.error = last.message;
    writeState(st);
    return st;
}

/* The capture service: its control socket and the lease it keeps on the DLT
 * daemon. Two wants decide the lease: a capture window (start, stop; at most
 * DURATION) and a follow of CarPlay's or Android Auto's app (follow with app
 * and session, unfollow). One reconciler, its runs one after another
 * (kick), brings the daemon to them step by step:
 * - tracing ON while either is wanted (open: refused without a change while
 *   another listener is open, no app is registered, the starting mode
 *   cannot be read, or, for a follow alone, the daemon's record of this
 *   lifecycle has FOLLOW_LINES lines or more);
 * - the default log level at INFO only while a window is wanted (a window
 *   whose raise fails is refused, the level put back);
 * - the Cinemo contexts of the followed app at INFO only while it is
 *   followed.
 * Each value to put back is in state.json before its change and stays there
 * until it is put back; a step that fails is tried again, the wait doubling
 * from RETRY to RETRY_MAX. A follow refused is not tried again for the same
 * session before FOLLOW_RETRY_MS. A lease whose listener another client
 * closed (or a daemon that restarted) has its levels put back and is given
 * up without a mode request, then opened again if still wanted; that is
 * noted in the capture's log, and is an error only if a put-back or the
 * reopen fails.
 *
 * The lease records whom it is held for (lease_owner: the window while
 * both are wanted, the one left once one ends); a mode put-back's failure
 * is its owner's, a default log level's the window's, a context's the
 * follow's. Durations (the window's bound, a refusal's wait) run on a
 * monotonic clock.
 *
 * Replies carry the window as state ("opening", "open", "closing",
 * "closed", "refused", "restore_failed") with closes_at and error, from the
 * window's own steps and what it left, and the follow apart: follow ("off",
 * "opening", "open", "refused", "closing"), follow_error and contexts (what
 * was raised, or why not), so the app's capture row shows only windows. A
 * put-back that failed before the service started stays shown, on its
 * owner's row, until it is done.
 *
 * fault(err) is called once with what would end the standalone process (a
 * failed start, a restore that throws, a socket error); the service is down
 * then: socket closed, timers cleared. holder (in a daemon that hosts it)
 * marks the leases it opens in state.json.
 *
 * The socket is bound under a name of its own and renamed over
 * control.sock, so it replaces a stale one at once; when the service goes
 * down it removes control.sock only while that is still its own socket, never
 * one another service (a waze-on-cluster-capture.service) bound since.
 *
 * Returns { stop(cb), ownsSocket() }. stop takes the service down, waits for
 * a run in progress to end and restores a lease this holder opened (with no
 * holder, any lease), then cb(err). ownsSocket: whether control.sock is still
 * the service's socket (null while it is not listening). */
var RETRY_MAX = Number(process.env.WOC_CAPTURE_RETRY_MAX_MS) || 60000;
var FOLLOW_RETRY_MS = Number(process.env.WOC_FOLLOW_RETRY_MS) || 600000;
var FOLLOW_LINES = 400;
var LOST_MS = 300;
var binds = 0;
function serve(fault, holder, up, note) {
    var st = null, server = null, down = false, stopped = null, sock = path.join(DIR, 'control.sock'), ino = null;
    var queue = Promise.resolve(), queued = false, running = 0, idle = [];
    var windowTimer = null, retryTimer = null, backoff = RETRY;
    /* the wants: the window ({ until: monotonic ms, closes_at: wall ms }) or
     * null; the follow ({ app, session }) or null */
    var want = { window: null, follow: null };
    /* the last window: its raise done, its outcome (null: no window since
     * the service started; 'ended': one wanted, or one that ended; 'refused'),
     * why it was refused, why what it left could not be put back */
    var windowRaised = false, windowOutcome = null, windowError = null, windowRestoreError = null;
    var followRestoreError = null;   /* why what a follow left could not be put back */
    var refused = null;              /* { session, at (monotonic), error } of the last follow refused */
    var leases = 0, raises = 0;      /* leases opened, default level raises saved, since the service started */
    function own() { try { return ino !== null && fs.statSync(sock).ino === ino; } catch (e) { return false; } }
    function end(err) {
        if (down) return;
        down = true;
        clearTimeout(windowTimer);
        clearTimeout(retryTimer);
        var mine = own();
        if (server) try { server.close(); } catch (e) {}
        if (mine) try { fs.unlinkSync(sock); } catch (e) {}
        ino = null;
        if (err) fault(err);
    }
    function whenIdle(f) { if (running) idle.push(f); else f(); }
    /* One run of fn after those before it; one that throws takes the
     * service down. */
    function serial(fn) {
        running++;
        queue = queue.then(fn).then(settled, function (err) { settled(); end(err); });
    }
    function settled() { if (--running === 0) idle.splice(0).forEach(function (f) { f(); }); }
    function kick() {
        if (down || queued) return;
        queued = true;
        serial(function () { queued = false; return down ? null : reconcile(); });
    }
    function followRefused() {
        return !!(want.follow && refused && refused.session === want.follow.session && monoMs() - refused.at < FOLLOW_RETRY_MS);
    }
    function followWanted() { return !!want.follow && !followRefused(); }
    function levelLeft() { return st.restore_level !== null && st.restore_level !== undefined; }
    /* The lease's owner: the want it is held for (the window while both are
     * wanted), kept once none is, for whom its put-back is. Only an open
     * lease changes hands: one half open (an open or a put-back that
     * failed) stays its opener's until put back. */
    function ownLease() {
        if (!st.owned || st.lease !== 'open') return;
        if (want.window) st.lease_owner = 'window';
        else if (followWanted()) st.lease_owner = 'follow';
    }
    /* What the last window left: its default log level, or the lease it owns. */
    function windowLeft() { return levelLeft() || (st.owned && st.lease_owner === 'window' && !want.window); }
    /* What the last follow left: its contexts, or the lease it owns. */
    function followLeft() { return (st.restore_contexts || []).length > 0 || (st.owned && st.lease_owner === 'follow' && !followWanted()); }
    function windowState() {
        if (want.window) return windowRaised ? 'open' : 'opening';
        if (windowOutcome === null) return 'closed';
        if (windowLeft()) return windowRestoreError ? 'restore_failed' : 'closing';
        return windowOutcome === 'refused' ? 'refused' : 'closed';
    }
    function followState() {
        if (want.follow) return followRefused() ? 'refused' : st.lease === 'open' && st.contexts_session === want.follow.session ? 'open' : 'opening';
        return followLeft() ? 'closing' : 'off';
    }
    function save() {
        var ws = windowState(), fs_ = followState();
        st.state = ws;
        st.closes_at = want.window ? want.window.closes_at : null;
        st.error = ws === 'refused' ? windowError : ws === 'restore_failed' ? windowRestoreError : null;
        st.follow = want.follow ? want.follow.app : null;
        st.follow_state = fs_;
        st.follow_error = fs_ === 'refused' ? refused.error : fs_ === 'off' ? null : followRestoreError;
        if (holder) st.holder = holder;
        writeState(st);
    }
    function view() {
        return { state: st.state, closes_at: st.closes_at, error: st.error, follow: st.follow_state,
            follow_error: st.follow_error, contexts: st.follow_state === 'open' ? st.contexts : undefined };
    }
    serial(async function () {
        secureDir();
        st = await restoreOnce();
        if (down) return;
        /* only what is left to put back carries over; every want and state
         * starts afresh */
        var why0 = st.error;
        st = { owned: !!st.owned, restore_mode: st.restore_mode, restore_level: Number.isInteger(st.restore_level) ? st.restore_level : null,
            restore_contexts: st.restore_contexts || [], lease: st.owned ? st.lease : 'closed', lease_owner: st.lease_owner || null };
        if (left(st)) {
            /* a restore that failed stays shown, on the row of whom it is for */
            if (levelLeft() || (st.owned && st.lease_owner !== 'follow')) { windowOutcome = 'ended'; windowRestoreError = why0; }
            if (st.restore_contexts.length || (st.owned && st.lease_owner === 'follow')) followRestoreError = why0;
            if (st.owned && !st.lease_owner) st.lease_owner = 'window';
        }
        save();
        if (left(st)) kick();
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
    });
    function accept(socket) {
        var buf = '';
        socket.setTimeout(3000, function () { socket.destroy(); });
        socket.on('error', function () {});
        socket.on('data', function (data) {
            if (down || !st) return socket.destroy();
            buf += data;
            if (buf.length > 256) return socket.destroy();
            var i = buf.indexOf('\n');
            if (i < 0) return;
            socket.removeAllListeners('data');
            var msg;
            try { msg = JSON.parse(buf.slice(0, i)); } catch (err) { return socket.destroy(); }
            try { command(msg); } catch (err) { socket.destroy(); end(err); return; }
            socket.end(JSON.stringify(view()) + '\n');
        });
    }
    /* A command's change of the wants, saved (a save that throws takes the
     * service down), and the reconciler kicked. A command that only repeats
     * the wants kicks nothing while a run is under way or a retry waits:
     * only the backoff tries again. */
    function busyNow() { return !!retryTimer || running > 0; }
    function command(msg) {
        if (msg.cmd === 'start' && !want.window) {
            want.window = { until: monoMs() + DURATION, closes_at: Date.now() + DURATION };
            windowRaised = false;
            windowOutcome = 'ended';
            windowError = windowRestoreError = null;
            save();
            kick();
        } else if (msg.cmd === 'stop' && want.window) {
            want.window = null;
            save();
            kick();
        } else if (msg.cmd === 'follow' && APPS[msg.app] && typeof msg.session === 'string') {
            if (!want.follow || want.follow.app !== msg.app || want.follow.session !== msg.session) {
                want.follow = { app: msg.app, session: msg.session };
                save();
                if (!followRefused()) kick();
            } else if (!busyNow() && !followRefused()) kick();
        } else if (msg.cmd === 'unfollow' && want.follow) {
            want.follow = null;
            save();
            kick();
        } else if (msg.cmd === 'unfollow' && !busyNow() && followState() === 'closing') kick();
    }
    /* Tracing ON: checks that change nothing, then the mode saved, with whom
     * the lease is for, and set. */
    async function open(followOnly) {
        if (await listening()) throw new Error('Existing DLT listener active; capture refused');
        if (!(await registeredClient())) throw new Error('No registered DLT client; capture refused');
        var mode = baseline();
        /* a window's default log level is read before any change */
        var level = followOnly ? null : await getLevel();
        if (followOnly) {
            var lines = recordLines();
            if (lines >= FOLLOW_LINES)
                throw new Error('DLT state record at ' + lines + ' of 500 lines; the follow is refused to keep room for captures');
        }
        st.owned = true;
        leases++;
        st.restore_mode = mode;
        st.lease = 'opening';
        st.lease_owner = followOnly ? 'follow' : 'window';
        save();
        await setMode(1);
        if (!(await listening())) throw new Error('DLT acknowledged ON but listener did not open');
        st.lease = 'open';
        save();
        return level;
    }
    /* The default log level at INFO for a window, the level before any
     * change saved first. */
    async function raiseDefault(known) {
        var level = known === null || known === undefined ? await getLevel() : known;
        if (level >= LEVEL) return;
        if (!levelLeft()) { st.restore_level = level; raises++; }
        save();
        await setLevel(LEVEL);
    }
    /* The followed app's Cinemo contexts below INFO at INFO, each saved
     * before it changes; st.contexts says which were raised, and why not
     * the rest. */
    async function raiseContexts(app, session) {
        var a = APPS[app], raised = [];
        function still() { return followWanted() && want.follow.app === app && want.follow.session === session; }
        try {
            var info = await appInfo(a.apid);
            if (!info) throw new Error('DLT lists no app ' + a.apid);
            if (!a.desc.test(info.desc)) throw new Error('DLT app ' + a.apid + ' is "' + info.desc + '", not ' + app + '\'s');
            var def = levelLeft() ? st.restore_level : await getLevel();
            var list = info.contexts.filter(function (c) { return CINEMO_CONTEXT.test(c.desc) && (c.level < 0 ? def : c.level) < LEVEL; });
            for (var i = 0; i < list.length; i++) {
                var c = list[i];
                if (!still()) return;
                if (!st.restore_contexts.some(function (k) { return k.apid === a.apid && k.ctid === c.ctid; })) {
                    st.restore_contexts.push({ apid: a.apid, ctid: c.ctid, level: c.level });
                    save();
                }
                await setContextLevel(a.apid, c.ctid, LEVEL);
                raised.push(a.apid + '/' + c.ctid);
            }
            st.contexts = raised.length ? 'at INFO: ' + raised.join(' ') : 'none of ' + a.apid + ' below INFO';
        } catch (err) {
            st.contexts = (raised.length ? 'at INFO: ' + raised.join(' ') + '; ' : '') + 'not raised: ' + err.message;
        }
        if (!still()) return;
        st.contexts_app = app;
        st.contexts_session = session;
        save();
    }
    /* One run: the daemon brought step by step to the wants as they are
     * after each step (a command may change them while a step waits); a step
     * acts for the wants it was started for. Each step's failure is the
     * window's or the follow's: a default log level the window's, contexts
     * the follow's, the mode the lease owner's. Each put-back is tried at
     * most once a run for what it is for: a lease's mode once for that
     * lease, the default log level once for that raise, a context once for
     * that save; a lease, raise or save after one put back gets its own. */
    async function reconcile() {
        clearTimeout(retryTimer);
        retryTimer = null;
        var why = { window: [], follow: [] }, modeFor = -1, levelFor = -1, ctxTried = [];
        function blame(owner, msg) { why[owner === 'follow' ? 'follow' : 'window'].push(msg); }
        /* the saved contexts not of apid (all with none) back, each saved
         * context once a run */
        async function contextsBack(apid) {
            function due(c) { return (!apid || c.apid !== apid) && ctxTried.indexOf(c) < 0; }
            if (!st.restore_contexts.some(due)) return;
            try { await putContextsBack(st, function (c) { if (!due(c)) return false; ctxTried.push(c); return true; }); }
            catch (err) { why.follow.push(err.message); }
        }
        /* the mode back, once a run for each lease, its failure the owner's;
         * a lease not put back is no longer open, so it stays its owner's */
        async function modeBack() {
            if (!st.owned || modeFor === leases) return;
            modeFor = leases;
            await contextsBack(null);
            try {
                await setMode(st.restore_mode);
                if (await listening()) throw new Error('DLT listener still open after restore');
                st.owned = false;
                st.lease = 'closed';
            } catch (err) {
                st.lease = 'closing';
                blame(st.lease_owner, err.message);
            }
            save();
        }
        /* the default log level back, once a run for each raise */
        async function levelBack() {
            if (!levelLeft() || levelFor === raises) return;
            levelFor = raises;
            try { await setLevel(st.restore_level); st.restore_level = null; }
            catch (err) { why.window.push('default log level not put back: ' + err.message); }
            save();
        }
        if (want.window && want.window.until <= monoMs()) { want.window = null; windowOutcome = 'ended'; }
        ownLease();
        if (st.owned && st.lease === 'open' && !(await listening()) && (await delay(LOST_MS), !(await listening()))) {
            /* another client switched tracing off, or the daemon restarted:
             * a listener missing from two reads LOST_MS apart (one read of
             * the socket tables can miss a line while they change); noted
             * for the log, an error only if a put-back or reopen fails */
            if (note) note('DLT listener closed by another client; the lease opened again if still wanted');
            await contextsBack(null);
            await levelBack();
            st.owned = false;
            st.lease = 'closed';
            st.contexts_app = st.contexts_session = null;
            windowRaised = false;
            save();
        }
        /* half open (an open, or a put-back, that failed): put back first */
        if (st.owned && st.lease !== 'open') await modeBack();
        var known = null;
        var forWindow = !!want.window, forFollow = followWanted() ? want.follow : null;
        if ((forWindow || forFollow) && !st.owned) {
            try { known = await open(!forWindow); }
            catch (err) {
                if (forWindow && want.window) {
                    want.window = null;
                    windowOutcome = 'refused';
                    windowError = err.message;
                }
                if (forFollow) refused = { session: forFollow.session, at: monoMs(), error: err.message };
                save();
                /* changed before it failed: put back now */
                await modeBack();
            }
        }
        if (want.window && !windowRaised && st.lease === 'open') {
            try { await raiseDefault(known); windowRaised = true; }
            catch (err) {
                want.window = null;
                windowOutcome = 'refused';
                windowError = 'default log level not raised: ' + err.message;
            }
            save();
        }
        if (!want.window) await levelBack();
        if (!want.window) windowRaised = false;
        ownLease();
        /* the contexts of an app no longer followed (or another session's)
         * back; the followed app's saved levels are raised again as they are */
        var fol = followWanted() && st.lease === 'open' ? want.follow : null;
        var mine = fol ? APPS[fol.app].apid : null;
        if (st.contexts_session !== (fol && fol.session) || st.restore_contexts.some(function (c) { return c.apid !== mine; })) {
            if (!fol || st.contexts_app !== fol.app) await contextsBack(mine);
            if (st.contexts_session !== (fol && fol.session)) { st.contexts_app = st.contexts_session = null; st.contexts = null; }
            save();
        }
        fol = followWanted() && st.lease === 'open' ? want.follow : null;
        if (fol && st.contexts_session !== fol.session && !st.restore_contexts.some(function (c) { return c.apid !== APPS[fol.app].apid; }))
            await raiseContexts(fol.app, fol.session);
        if (!want.window && !followWanted()) await modeBack();
        windowRestoreError = why.window.length ? why.window.join('; ') : null;
        followRestoreError = why.follow.length ? why.follow.join('; ') : null;
        save();
        if (why.window.length || why.follow.length || left(st) && !want.window && !followWanted()) {
            retryTimer = setTimeout(kick, backoff);
            backoff = Math.min(backoff * 2, RETRY_MAX);
        } else backoff = RETRY;
        clearTimeout(windowTimer);
        if (want.window) windowTimer = setTimeout(kick, Math.max(0, want.window.until - monoMs()));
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
                if (disk && (!left(disk) || (holder && disk.holder !== holder))) { done(null); return; }
                restoreOnce().then(function (s) { done(left(s) ? new Error('restore failed: ' + s.error) : null); }, done);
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
        }, holder, function () { upAt = Date.now(); }, function (line) { log('dlt-capture: ' + line); });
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
            if (left(s)) throw new Error(s.error);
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
module.exports = { listening: listening, getLevel: getLevel, registeredClient: registeredClient, host: host, APPS: APPS };
