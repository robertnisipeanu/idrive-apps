#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 sorinacio
/* cinemo_aa_locate.js on Cinemo's Android Auto library
 * (/usr/lib/cinemo/libNmeAndroidAuto.so) of MGU P18_23w44 (CINEMO_AA_LIB,
 * checked by SHA-256), and mutations of it.
 *
 * The reference: what the hook relies on is found where aapd 22.39.3's
 * library has it (the slots of Setup and DisconnectSession, the
 * NmeAndroidAuto, its setup pool and session state, the states Setup
 * allows and a session has).
 *
 * Mutations: each case changes a copy of the reference in memory the way
 * another build could differ (a name string, a vtable's slots swapped, a
 * forward from another field, a state test or the pool's making changed, a
 * key's read gone) and the locator must find what is really there or
 * refuse the library; with the check that refuses it off, the outcome
 * differs, so that check alone decides it. Nothing is written to disk; no
 * BMW bytes are held here.
 *
 *   CINEMO_AA_LIB=<libNmeAndroidAuto.so> node cinemo_aa_locate_test.js
 */
'use strict';

var fs = require('fs');
var crypto = require('crypto');
var locator = require('../cinemo_aa_locate.js');

var REF_SHA = '83fedb53a06fbe1ed7ec0f65a636396ba30697e9b284a3200c1574853ec5d791';
var WANT = { buildId: '523deb44ffc333af0ee3cdd15f741548cc3bd0eb', setup: 5, bye: 15, impl: 0x88, pool: 0x310, state: 0x3d0, idle: 1, active: 4 };

var fails = 0;
function ok(name, cond, detail) {
    process.stdout.write((cond ? 'ok   ' : 'FAIL ') + name + (detail !== undefined && !cond ? '  — ' + detail : '') + '\n');
    if (!cond) fails++;
}
function json(x) { return JSON.stringify(x); }
function sha(b) { return crypto.createHash('sha256').update(b).digest('hex'); }
function found(l) { return { buildId: l.buildId, setup: l.setup, bye: l.bye, impl: l.impl, pool: l.pool, state: l.state, idle: l.idle, active: l.active }; }

var LIB = process.env.CINEMO_AA_LIB || '';
if (!fs.existsSync(LIB)) { process.stdout.write('SKIP: set CINEMO_AA_LIB to a copy of the unit\'s /usr/lib/cinemo/libNmeAndroidAuto.so\n'); process.exit(0); }
var REF = fs.readFileSync(LIB);
if (sha(REF) !== REF_SHA) {
    var other = locator.locate(REF);
    process.stdout.write('note ' + LIB + ' (sha256 ' + sha(REF) + ', build-id ' + other.buildId + '): ' + (other.ok ? 'located ' + json(found(other)) : 'refused: ' + other.reason) + '\n');
    process.stdout.write('skip the reference and the mutations: not the library of P18_23w44\n');
    process.exit(0);
}

var LOC = locator.locate(REF);
ok('reference: every value where libNmeAndroidAuto of P18_23w44 has it', LOC.ok && json(found(LOC)) === json(WANT), json(LOC));
var all = locator.locate(REF, { off: locator.CHECKS });
ok('reference: the same with every check off', all.ok && json(found(all)) === json(WANT), json(all));
ok('not an ELF file: refused', !locator.locate(Buffer.from('not an elf file at all, not at all')).ok);

/* ---- mutations ----------------------------------------------------------- */

/* The one place `hex` is in buf; throws when it is not exactly once. */
function at(buf, hex, from, to) {
    var b = Buffer.from(hex, 'hex'), hits = [];
    for (var i = buf.indexOf(b, from || 0); i >= 0 && (to === undefined || i < to); i = buf.indexOf(b, i + 1)) hits.push(i);
    if (hits.length !== 1) throw new Error(hex + ' found ' + hits.length + ' times');
    return hits[0];
}
/* The .rela.dyn entry filling the address va with a RELATIVE relocation:
 * its file offset (r_offset, r_info 8, r_addend). */
function relative(buf, va) {
    var k = Buffer.alloc(16);
    k.writeUInt32LE(va, 0);
    k.writeUInt32LE(8, 8);
    return at(buf, k.toString('hex'));
}
var VT = 0x3c5608;   /* CinemoAndroidAuto's vtable in the reference */
var CASES = [
    { name: 'the class\'s typeinfo names another class', check: null, change: function (b) {
        var s = 0x154140;
        if (b.toString('latin1', s, s + 20) !== '17CinemoAndroidAuto\0') throw new Error('no class name at 0x154140');
        b[s + 2] = 0x42;
    } },
    { name: 'ICinemoAndroidAuto not at offset 0', check: 'class-iface', change: function (b) { b.writeUInt32LE(0x802, 0x3c51a8 - 0x200000 + 32); } },
    { name: 'Setup\'s name logged by no slot', check: null, change: function (b) {
        var s = 0x153dc5;
        if (b.toString('latin1', s, s + 6) !== 'Setup\0') throw new Error('no Setup string at 0x153dc5');
        b[s + 4] = 0x71;
    } },
    { name: 'Setup and DisconnectSession swapped in the vtable', want: { setup: 15, bye: 5 }, change: function (b) {
        var a = relative(b, VT + 5 * 8), c = relative(b, VT + 15 * 8), x = b.readUInt32LE(a + 16);
        b.writeUInt32LE(b.readUInt32LE(c + 16), a + 16);
        b.writeUInt32LE(x, c + 16);
    } },
    { name: 'DisconnectSession forwards from another field', check: 'same-impl', change: function (b) { b.writeUInt32LE(0x90, at(b, '498bbe880000004489ee', 0x35d80, 0x35e30) + 3); } },
    { name: 'Setup refuses on no state test it ends with ja', check: null, change: function (b) { b[at(b, '83bbd0030000010f87') + 8] = 0x86; } },
    { name: 'Setup makes its pool at another field than it fills', check: 'setup-copy', change: function (b) { b.writeUInt32LE(0x318, at(b, '488dbb10030000e8') + 3); } },
    { name: 'Setup makes no pool with NmeCreatePool', check: 'setup-pool', change: function (b) {
        var p = at(b, '488dbb10030000e8') + 7;
        b.writeInt32LE(b.readInt32LE(p + 1) + 0x10, p + 1);
    } },
    { name: 'DisconnectSession tests another field', check: 'bye-state', change: function (b) { b.writeUInt32LE(0x3d8, at(b, '83bbd00300000474', 0x68f10, 0x68fa0) + 2); } },
    { name: 'the read asks no count after the resolution\'s name', check: 'read-count', change: function (b) { b[at(b, 'ff90e0000000', 0x62f5d, 0x62f90) + 2] = 0xe8; } },
    { name: 'the read reads no DPI', check: 'read-keys', change: function (b) {
        var p = 0x6325b;
        if (b.toString('hex', p, p + 3) !== '488b35') throw new Error('no DPI read at 0x6325b');
        b.writeInt32LE(b.readInt32LE(p + 3) + 8, p + 3);
    } },
];
CASES.forEach(function (c) {
    var b = Buffer.from(REF), l, without;
    try { c.change(b); } catch (e) { ok(c.name + ': the change is made', false, e.message); return; }
    l = locator.locate(b);
    if (c.want) {
        var w = Object.assign({}, WANT, c.want);
        ok(c.name + ': found where it now is', l.ok && json(found(l)) === json(w), json(l));
        return;
    }
    ok(c.name + ': refused (' + (l.reason || 'located') + ')', !l.ok, json(l));
    if (!c.check) return;
    without = locator.locate(b, { off: [c.check] });
    ok(c.name + ': ' + c.check + ' alone decides it', without.ok || without.reason !== l.reason, json(without));
});

process.stdout.write(fails ? ('\n' + fails + ' check(s) failed\n') : '\nall checks passed\n');
process.exit(fails ? 1 : 0);
