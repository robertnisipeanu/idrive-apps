// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
'use strict';
/* projection.js over a /proc of its own: a session only while carplay's or
 * aapd's uid holds an established connection to another device and a P2P
 * interface is up; a restart of the process is a new session; /proc is
 * scanned for a missing process at most every scanMs. */
var assert = require('assert');
var fs = require('fs');
var path = require('path');
var cp = require('child_process');
var Watch = require('../projection.js').Watch;
var dir = require('./tmp.js').dir();

var P = path.join(dir, 'proc');
function put(rel, text) { var f = path.join(P, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); }
function proc(pid, comm, uid) { put(pid + '/comm', comm + '\n'); put(pid + '/status', 'Name:\t' + comm + '\nUid:\t' + uid + '\t' + uid + '\t' + uid + '\t' + uid + '\n'); }
var HEAD = '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n';
function conn(uid, st, remote) { return '   0: 012BA8C0:1B58 ' + remote + ':C350 ' + st + ' 00000000:00000000 00:00000000 00000000 ' + uid + ' 0 1 1\n'; }
var DEV = 'h\nh\n    lo: 1 1 0 0 0 0 0 0 1 1 0 0 0 0 0 0\n';
var P2P = 'p2p-wfd0-0: 10 1 0 0 0 0 0 0 10 1 0 0 0 0 0 0\n';

try {
    proc('100', 'carplay', 13002);
    proc('200', 'aapd', 13005);
    proc('300', 'node', 0);
    put('net/tcp', HEAD);
    put('net/tcp6', HEAD);
    put('net/dev', DEV + P2P);
    var changes = [];
    var w = new Watch({ proc: P, scanMs: 1000, onChange: function (s) { changes.push(s); } });
    assert.strictEqual(w.poll(0), null, 'no connection');

    put('net/tcp', HEAD + conn(13002, '01', '0100007F'));
    assert.strictEqual(w.poll(1), null, 'a connection to the head unit itself is none');
    put('net/tcp', HEAD + conn(13002, '0A', '022BA8C0'));
    assert.strictEqual(w.poll(2), null, 'a listening socket is none');
    put('net/tcp', HEAD + conn(13002, '01', '022BA8C0'));
    put('net/dev', DEV);
    assert.strictEqual(w.poll(3), null, 'no P2P interface: no wireless session');
    put('net/dev', DEV + P2P);
    assert.deepStrictEqual(w.poll(4), { name: 'carplay', pid: '100' });
    console.log('ok   CarPlay: an established connection to another device while a P2P interface is up');

    put('net/tcp', HEAD);
    put('net/tcp6', HEAD + '   0: 0000000000000000FFFF0000012BA8C0:1B58 0000000000000000FFFF0000022BA8C0:C350 01 00000000:00000000 00:00000000 00000000 13005 0 1 1\n');
    assert.deepStrictEqual(w.poll(5), { name: 'aapd', pid: '200' });
    console.log('ok   Android Auto: its uid, from its process, over IPv6');

    put('200/comm', 'other\n');
    assert.strictEqual(w.poll(6), null, 'the pid no longer aapd: no session until a scan finds it');
    proc('201', 'aapd', 13005);
    assert.strictEqual(w.poll(500), null, 'scanned at most every scanMs');
    assert.deepStrictEqual(w.poll(1100), { name: 'aapd', pid: '201' });
    assert.deepStrictEqual(changes, [{ name: 'carplay', pid: '100' }, { name: 'aapd', pid: '200' }, null, { name: 'aapd', pid: '201' }]);
    console.log('ok   a restart is a new session; each change told once');
    console.log('projection: all passed');
} finally {
    cp.execFileSync('rm', ['-rf', dir]);
}
