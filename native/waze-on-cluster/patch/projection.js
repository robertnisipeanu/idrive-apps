// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
'use strict';
/* projection — whether a wireless CarPlay or Android Auto session runs, for
 * patchd's DLT follow (dlt_capture.js), which only a session keeps open.
 *
 * A session runs while carplay's or aapd's process (found by its name, its
 * uid from /proc/<pid>/status) holds an established TCP connection to
 * another device (wifi_band.sessionIn, as the Wi-Fi band reads CarPlay's)
 * and a P2P group interface (p2p-*) is up: CarPlay and Android Auto run
 * over Wi-Fi only on this head unit. Every POLL_MS it reads the processes'
 * comm, /proc/net/tcp, tcp6 and dev; /proc is scanned for a process only
 * while it is not known, at most every SCAN_MS.
 *
 * Node 8 on the unit. No dependencies. */
var fs = require('fs');
var path = require('path');
var wifiBand = require('./wifi_band.js');

var POLL_MS = 5000;
var SCAN_MS = 30000;
var NAMES = ['carplay', 'aapd'];

function read(p) { try { return fs.readFileSync(p, 'utf8'); } catch (e) { return null; } }

/* The watch. o: { proc (/proc), pollMs, scanMs, onChange(session) }, where
 * session is { name, pid } or null. current(): the session now. */
function Watch(o) {
    this.o = Object.assign({ proc: '/proc', pollMs: POLL_MS, scanMs: SCAN_MS }, o);
    this.procs = {};            /* name: { pid, uid } */
    this.scanned = -Infinity;
    this.session = null;
    this.timer = null;
}

/* The process of each name, its pid still running under that name. */
Watch.prototype.find = function (now) {
    var proc = this.o.proc, self = this;
    NAMES.forEach(function (n) {
        var p = self.procs[n];
        if (p && (read(path.join(proc, p.pid, 'comm')) || '').trim() !== n) delete self.procs[n];
    });
    if (NAMES.every(function (n) { return self.procs[n]; }) || now - this.scanned < this.o.scanMs) return;
    this.scanned = now;
    var pids;
    try { pids = fs.readdirSync(proc).filter(function (x) { return /^\d+$/.test(x); }); } catch (e) { return; }
    pids.forEach(function (pid) {
        var n = (read(path.join(proc, pid, 'comm')) || '').trim();
        if (NAMES.indexOf(n) < 0 || self.procs[n]) return;
        var m = /^Uid:\s+(\d+)/m.exec(read(path.join(proc, pid, 'status')) || '');
        if (m) self.procs[n] = { pid: pid, uid: Number(m[1]) };
    });
};

/* The session now: the first name whose uid holds a connection while a P2P
 * interface is up. */
Watch.prototype.poll = function (now) {
    this.find(now);
    var proc = this.o.proc;
    var p2p = Object.keys(wifiBand.parseNetDev(read(path.join(proc, 'net', 'dev')))).length > 0;
    var tables = p2p ? [read(path.join(proc, 'net', 'tcp')), read(path.join(proc, 'net', 'tcp6'))] : [];
    var self = this, found = null;
    NAMES.some(function (n) {
        var p = self.procs[n];
        if (p && tables.some(function (t) { return wifiBand.sessionIn(t, p.uid); })) found = { name: n, pid: p.pid };
        return found;
    });
    var before = this.session;
    this.session = found;
    if ((before && before.name + before.pid) !== (found && found.name + found.pid) && this.o.onChange) this.o.onChange(found);
    return found;
};

Watch.prototype.current = function () { return this.session; };

Watch.prototype.start = function () {
    var self = this;
    this.poll(Date.now());
    this.timer = setInterval(function () { self.poll(Date.now()); }, this.o.pollMs);
    if (this.timer.unref) this.timer.unref();
    return this;
};

Watch.prototype.stop = function () { clearInterval(this.timer); };

module.exports = { Watch: Watch, NAMES: NAMES };
