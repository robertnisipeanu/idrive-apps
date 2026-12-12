// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
'use strict';
/* projection.js over a /proc and /sys of its own: a session only while
 * carplay's or aapd's uid holds an established connection to another device
 * through a P2P interface that is up, directly or through a bridge whose
 * P2P port is up and receiving; a merely present P2P group, a connection
 * over another interface (woc-aa-relays' internal one) or to the head unit
 * itself is none; a restart of the process is a new session; /proc is
 * scanned for a missing process at most every scanMs. */
var assert = require('assert');
var fs = require('fs');
var path = require('path');
var cp = require('child_process');
var Watch = require('../projection.js').Watch;
var dir = require('./tmp.js').dir();

var P = path.join(dir, 'proc'), S = path.join(dir, 'sys');
function put(root, rel, text) { var f = path.join(root, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); }
function proc(pid, comm, uid) { put(P, pid + '/comm', comm + '\n'); put(P, pid + '/status', 'Name:\t' + comm + '\nUid:\t' + uid + '\t' + uid + '\t' + uid + '\t' + uid + '\n'); }
function iface(name, state, rx) { put(S, 'class/net/' + name + '/operstate', state + '\n'); put(S, 'class/net/' + name + '/statistics/rx_bytes', rx + '\n'); }
var HEAD = '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n';
/* 192.168.43.1 -> .2, and 160.48.199.20 -> .16 (the internal network) */
function conn(uid, st, local, remote) { return '   0: ' + local + ':1B58 ' + remote + ':C350 ' + st + ' 00000000:00000000 00:00000000 00000000 ' + uid + ' 0 1 1\n'; }
var ROUTES = 'Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\n' +
    'p2p-wfd0-0\t002BA8C0\t00000000\t0001\t0\t0\t0\t00FFFFFF\n' +
    'vlan73\t00C730A0\t00000000\t0001\t0\t0\t0\t80FFFFFF\n' +
    'wlan_bridge\t0063A8C0\t00000000\t0001\t0\t0\t0\t00FFFFFF\n';

try {
    proc('100', 'carplay', 13002);
    proc('200', 'aapd', 13005);
    proc('300', 'node', 0);
    put(P, 'net/tcp', HEAD);
    put(P, 'net/tcp6', HEAD);
    put(P, 'net/route', ROUTES);
    put(P, 'net/if_inet6', 'fe80000000000000021122fffe334455 0c 40 20 80 p2p-wfd0-0\n');
    iface('p2p-wfd0-0', 'up', 0);
    iface('p2p-wfd0-1', 'up', 0);
    var w = new Watch({ proc: P, sys: S, scanMs: 1000 });
    assert.strictEqual(w.poll(0), null, 'P2P groups up, no connection: none');

    put(P, 'net/tcp', HEAD + conn(13002, '01', '012BA8C0', '0100007F'));
    assert.strictEqual(w.poll(1), null, 'a connection to the head unit itself is none');
    put(P, 'net/tcp', HEAD + conn(13002, '0A', '012BA8C0', '022BA8C0'));
    assert.strictEqual(w.poll(2), null, 'a listening socket is none');
    put(P, 'net/tcp', HEAD + conn(13005, '01', '14C730A0', '10C730A0'));
    assert.strictEqual(w.poll(3), null, 'aapd\'s uid over the internal network (woc-aa-relays) is none');
    put(P, 'net/tcp', HEAD + conn(13002, '01', '012BA8C0', '022BA8C0'));
    iface('p2p-wfd0-0', 'down', 0);
    assert.strictEqual(w.poll(4), null, 'its P2P interface down: none');
    iface('p2p-wfd0-0', 'up', 0);
    assert.deepStrictEqual(w.poll(5), { name: 'carplay', pid: '100', iface: 'p2p-wfd0-0' });
    console.log('ok   CarPlay: an established connection to another device through a P2P interface that is up');

    put(P, 'net/tcp', HEAD);
    put(P, 'net/tcp6', HEAD + '   0: 000080FE00000000FF221102554433FE:1B58 000080FE00000000FF221102564433FE:C350 01 00000000:00000000 00:00000000 00000000 13005 0 1 1\n');
    assert.deepStrictEqual(w.poll(6), { name: 'aapd', pid: '200', iface: 'p2p-wfd0-0' });
    console.log('ok   Android Auto: its uid, from its process, over IPv6 link-local');

    /* the car: the groups bridged, the address on the bridge */
    put(P, 'net/tcp6', HEAD);
    put(P, 'net/tcp', HEAD + conn(13002, '01', '0163A8C0', '0263A8C0'));
    put(S, 'class/net/wlan_bridge/bridge/forward_delay', '0\n');
    put(S, 'class/net/wlan_bridge/brif/p2p-wfd0-1', '');
    put(S, 'class/net/wlan_bridge/brif/vlan67', '');
    assert.strictEqual(w.poll(7000), null, 'bridged, its P2P port receiving nothing: none');
    iface('p2p-wfd0-1', 'up', 5000);
    assert.deepStrictEqual(w.poll(12000), { name: 'carplay', pid: '100', iface: 'p2p-wfd0-1' });
    iface('p2p-wfd0-1', 'up', 5700);
    assert.deepStrictEqual(w.poll(17000), { name: 'carplay', pid: '100', iface: 'p2p-wfd0-1' }, 'a quiet session (140 B/s) is still one');
    iface('p2p-wfd0-1', 'up', 5800);
    assert.strictEqual(w.poll(22000), null, 'its port near silent since (20 B/s): none');
    put(S, 'class/net/p2p-wfd0-1/statistics/rx_bytes', '');
    assert.strictEqual(w.poll(27000), null, 'an unreadable counter is no traffic');
    console.log('ok   bridged: only while a P2P port of the bridge is up and receives 128 B/s or more');

    put(P, 'net/tcp', HEAD + conn(13005, '01', '012BA8C0', '022BA8C0'));
    put(P, '200/comm', 'other\n');
    assert.strictEqual(w.poll(27010), null, 'the pid no longer aapd: no session until a scan finds it');
    proc('201', 'aapd', 13005);
    assert.strictEqual(w.poll(27500), null, 'scanned at most every scanMs');
    assert.deepStrictEqual(w.poll(28100), { name: 'aapd', pid: '201', iface: 'p2p-wfd0-0' });
    console.log('ok   a restart is found again: a new session');
    console.log('projection: all passed');
} finally {
    cp.execFileSync('rm', ['-rf', dir]);
}
