// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
'use strict';
/* projection — whether a wireless CarPlay or Android Auto session runs, for
 * patchd's DLT follow (dlt_capture.js), which only a session keeps open.
 *
 * A session runs while carplay's or aapd's process (found by its name, its
 * uid from /proc/<pid>/status) holds an established TCP connection
 * (/proc/net/tcp, tcp6) to another device whose local address is on a P2P
 * group interface (p2p-*) that is up (its operstate). The address's
 * interface comes from /proc/net/if_inet6 for IPv6 and the routes
 * (/proc/net/route) for IPv4 and v4-mapped addresses. The car bridges its
 * P2P groups into a bridge (wlan_bridge) that holds the address; then the
 * connection counts while one of the bridge's p2p-* ports is up and has
 * received MIN_RX bytes since the last poll (the phone's traffic: an idle
 * group receives nothing). Connections over any other interface (the
 * internal networks woc-aa-relays and others use with aapd's uid) and to
 * the head unit itself do not count.
 *
 * poll(now) reads it again: the processes' comm, the socket tables, the
 * routes and addresses, and the P2P interfaces' operstate and received
 * bytes in /sys/class/net; /proc is scanned for a process only while it is
 * not known, at most every SCAN_MS.
 *
 * Node 8 on the unit. No dependencies. */
var fs = require('fs');
var path = require('path');

var SCAN_MS = 30000;
var MIN_RX = 1024;
var NAMES = ['carplay', 'aapd'];
var P2P = /^p2p-/;

function read(p) { try { return fs.readFileSync(p, 'utf8'); } catch (e) { return null; } }
function list(p) { try { return fs.readdirSync(p); } catch (e) { return []; } }

/* An IPv4 address as /proc/net/{tcp,route} print it (the bytes as a host
 * order word): the number to compare under a mask. */
function v4(hex) { return hex.length === 8 && /^[0-9A-Fa-f]+$/.test(hex) ? parseInt(hex, 16) >>> 0 : null; }

/* /proc/net/route: [{ iface, dest, mask }], most specific first. */
function routes(text) {
    return String(text || '').split('\n').slice(1).map(function (l) {
        var f = l.trim().split(/\s+/);
        var dest = v4(f[1] || ''), mask = v4(f[7] || '');
        return f.length >= 8 && dest !== null && mask ? { iface: f[0], dest: dest, mask: mask } : null;
    }).filter(Boolean).sort(function (a, b) { return bits(b.mask) - bits(a.mask); });
}
function bits(n) { var c = 0; for (; n; n >>>= 1) c += n & 1; return c; }

/* /proc/net/if_inet6: { address (32 hex digits): interface }. */
function inet6(text) {
    var out = {};
    String(text || '').split('\n').forEach(function (l) {
        var f = l.trim().split(/\s+/);
        if (f.length >= 6 && /^[0-9a-f]{32}$/i.test(f[0])) out[f[0].toLowerCase()] = f[5];
    });
    return out;
}

/* A socket's local address (tcp's 8 or tcp6's 32 hex digits) to its
 * interface, or null. */
function ifaceOf(hex, rt, v6) {
    var a = null;
    if (hex.length === 32) {
        var b = '';
        for (var w = 0; w < 4; w++) for (var k = 3; k >= 0; k--) b += hex.slice(w * 8 + k * 2, w * 8 + k * 2 + 2);
        b = b.toLowerCase();
        if (v6[b]) return v6[b];
        if (b.slice(0, 24) !== '00000000000000000000ffff') return null;
        a = v4(hex.slice(24));
    } else a = v4(hex);
    if (a === null) return null;
    for (var i = 0; i < rt.length; i++) if (((a & rt[i].mask) >>> 0) === ((rt[i].dest & rt[i].mask) >>> 0)) return rt[i].iface;
    return null;
}

/* The head unit's own address (loopback or unset), as wifi_band's local(). */
function own(hex) {
    if (/^0+$/.test(hex)) return true;
    if (hex.length === 8) return hex.slice(6).toUpperCase() === '7F';
    var h = hex.toUpperCase();
    return h === '00000000000000000000000001000000' || (h.slice(0, 24) === '0000000000000000FFFF0000' && h.slice(30) === '7F');
}

/* The interfaces of uid's established connections to another device. */
function connections(tables, uid, rt, v6) {
    var out = [];
    tables.forEach(function (t) {
        String(t || '').split('\n').slice(1).forEach(function (line) {
            var f = line.trim().split(/\s+/);
            if (f.length < 8 || f[3] !== '01' || Number(f[7]) !== uid) return;
            var local = f[1].split(':')[0], remote = f[2].split(':')[0];
            if (own(remote)) return;
            var i = ifaceOf(local, rt, v6);
            if (i) out.push(i);
        });
    });
    return out;
}

/* The watch. o: { proc (/proc), sys (/sys), scanMs }. */
function Watch(o) {
    this.o = Object.assign({ proc: '/proc', sys: '/sys', scanMs: SCAN_MS }, o);
    this.procs = {};            /* name: { pid, uid } */
    this.scanned = -Infinity;
    this.rx = {};               /* p2p interface: received bytes at the last poll */
    this.session = null;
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
    list(proc).filter(function (x) { return /^\d+$/.test(x); }).forEach(function (pid) {
        var n = (read(path.join(proc, pid, 'comm')) || '').trim();
        if (NAMES.indexOf(n) < 0 || self.procs[n]) return;
        var m = /^Uid:\s+(\d+)/m.exec(read(path.join(proc, pid, 'status')) || '');
        if (m) self.procs[n] = { pid: pid, uid: Number(m[1]) };
    });
};

/* The session now ({ name, pid, iface } or null): the first name with a
 * connection through a P2P interface that is up. */
Watch.prototype.poll = function (now) {
    this.find(now);
    var proc = this.o.proc, net = path.join(this.o.sys, 'class', 'net'), self = this;
    function up(i) { return (read(path.join(net, i, 'operstate')) || '').trim() === 'up'; }
    /* the P2P interfaces that received MIN_RX since the last poll */
    var fresh = {}, rx = {};
    list(net).filter(function (i) { return P2P.test(i); }).forEach(function (i) {
        var b = Number(read(path.join(net, i, 'statistics', 'rx_bytes')));
        if (!isFinite(b)) return;
        rx[i] = b;
        if (self.rx[i] !== undefined && b - self.rx[i] >= MIN_RX) fresh[i] = true;
    });
    this.rx = rx;
    function p2pOf(iface) {
        if (P2P.test(iface)) return up(iface) ? iface : null;
        return list(path.join(net, iface, 'brif')).filter(function (m) { return P2P.test(m) && up(m) && fresh[m]; })[0] || null;
    }
    var tables = null, rt = null, v6 = null, found = null;
    NAMES.some(function (n) {
        var p = self.procs[n];
        if (!p) return false;
        if (!tables) {
            tables = [read(path.join(proc, 'net', 'tcp')), read(path.join(proc, 'net', 'tcp6'))];
            rt = routes(read(path.join(proc, 'net', 'route')));
            v6 = inet6(read(path.join(proc, 'net', 'if_inet6')));
        }
        connections(tables, p.uid, rt, v6).some(function (i) {
            var via = p2pOf(i);
            if (via) found = { name: n, pid: p.pid, iface: via };
            return found;
        });
        return found;
    });
    this.session = found;
    return found;
};

Watch.prototype.current = function () { return this.session; };

module.exports = { Watch: Watch };
