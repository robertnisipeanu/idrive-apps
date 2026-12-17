#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 sorinacio
/* cinemo_cp_locate.js on carplay 22.28.3 (CARPLAY_BIN) and Cinemo's CarPlay
 * library (/usr/lib/cinemo/libNmeCarPlay.so) of MGU P18_23w44
 * (CINEMO_CP_LIB), each checked by SHA-256, and mutations of them; and the
 * plan's cp-size line carplay_patch.js makes from the two.
 *
 * The reference: what the hook relies on is found where they have it (the
 * slots of SetInitialInfoResponse, SendConnect and Disconnect and the code
 * a session initialising gives; the IC_HIGH builder's stack check,
 * reconfigureIfPossible, the update pending's getter and setter, and the
 * fields of carplay::Application and ApplicationPrivate), also with every
 * check off.
 *
 * Mutations: each case changes a copy of a reference in memory the way
 * another build could differ (a name string, two slots swapped, the code
 * changed, a test of another field or register, a branch into the stack
 * check, another frame, a field moved, a smaller object) and the locator
 * must find what is really there or refuse the build; with the check that
 * refuses it off, the outcome differs, so that check alone decides it. A
 * carplay calling another slot than the library's SetInitialInfoResponse
 * gets no cp-size line. Nothing is written to disk; no BMW bytes are held
 * here.
 *
 *   CARPLAY_BIN=<carplay> CINEMO_CP_LIB=<libNmeCarPlay.so> node cinemo_cp_locate_test.js
 */
'use strict';

require('./head_unit_env.js');   /* a HIGH head unit for the patcher */

var fs = require('fs');
var crypto = require('crypto');
var locator = require('../cinemo_cp_locate.js');
var cpLocate = require('../carplay_locate.js');
var patcher = require('../carplay_patch.js');

var CP_SHA = 'ddb33e33161387c6479c391684b3d019b0de54ecfcee8d6877eca94aa62f3e50';
var LIB_SHA = 'a4ead81b5c57b29e66079f12784d2ede363f220f99a836022112b05741e8508f';
var LIB_WANT = { buildId: '7eaabb0fd9fdb8450394dea0a9367f46a2de9c59', info: 22, connect: 26, bye: 27, busy: 0xd };
var CP_WANT = { tail: 0x20ca80, tailBytes: '488b442408644833042528000000',
    reconf: 0x85f30, reconfBytes: '55534883ec1864488b042528000000488944240831c00fb6879001000084c075',
    get: 0x205190, getBytes: '4883ec1864488b042528000000488944240831c00fb68730010000488b542408',
    set: 0x2051d0, setBytes: '4883ec184088b73001000064488b042528000000488944240831c0488b442408',
    d: 0x20, carplay: 0x20, collector: 0x108, possible: 0x190, infoSlot: 22, size: 0x1a8 };
var LINE = 'cp-size /run/woc-preload/map-size 7eaabb0fd9fdb8450394dea0a9367f46a2de9c59 22 26 27 d 20ca80 488b442408644833042528000000 85f30 ' +
    CP_WANT.reconfBytes + ' 205190 ' + CP_WANT.getBytes + ' 2051d0 ' + CP_WANT.setBytes + ' 20 20 108 190';

var fails = 0;
function ok(name, cond, detail) {
    process.stdout.write((cond ? 'ok   ' : 'FAIL ') + name + (detail !== undefined && !cond ? '  — ' + detail : '') + '\n');
    if (!cond) fails++;
}
function json(x) { return JSON.stringify(x); }
function sha(b) { return crypto.createHash('sha256').update(b).digest('hex'); }
function pick(l, w) { var o = {}; Object.keys(w).forEach(function (k) { o[k] = l[k]; }); return o; }

var CP = process.env.CARPLAY_BIN || '', LIB = process.env.CINEMO_CP_LIB || '';
if (!fs.existsSync(CP) || !fs.existsSync(LIB)) {
    process.stdout.write('SKIP: set CARPLAY_BIN and CINEMO_CP_LIB to copies of the unit\'s /usr/bin/carplay and /usr/lib/cinemo/libNmeCarPlay.so\n');
    process.exit(0);
}
var CPB = fs.readFileSync(CP), LIBB = fs.readFileSync(LIB);
if (sha(CPB) !== CP_SHA || sha(LIBB) !== LIB_SHA) {
    var other = locator.lib(LIBB), oc = locator.carplay(CPB, cpLocate.locate(CPB).res);
    process.stdout.write('note ' + LIB + ' (sha256 ' + sha(LIBB) + ', build-id ' + other.buildId + '): ' + (other.ok ? 'located ' + json(pick(other, LIB_WANT)) : 'refused: ' + other.reason) + '\n');
    process.stdout.write('note ' + CP + ' (sha256 ' + sha(CPB) + '): ' + (oc.ok ? 'located ' + json(pick(oc, CP_WANT)) : 'refused: ' + oc.reason) + '\n');
    process.stdout.write('skip the references and the mutations: not carplay 22.28.3 and the library of P18_23w44\n');
    process.exit(0);
}

var RES = cpLocate.locate(CPB).res;
function carplay(b, opts) { return locator.carplay(b, cpLocate.locate(b).res, opts); }

var l = locator.lib(LIBB);
ok('libNmeCarPlay: every value where P18_23w44 has it', l.ok && json(pick(l, LIB_WANT)) === json(LIB_WANT), json(l));
l = locator.lib(LIBB, { off: locator.LIB_CHECKS });
ok('libNmeCarPlay: the same with every check off', l.ok && json(pick(l, LIB_WANT)) === json(LIB_WANT), json(l));
var c = locator.carplay(CPB, RES);
ok('carplay: every value where 22.28.3 has it', c.ok && json(pick(c, CP_WANT)) === json(CP_WANT), json(c));
c = locator.carplay(CPB, RES, { off: locator.CARPLAY_CHECKS });
ok('carplay: the same with every check off', c.ok && json(pick(c, CP_WANT)) === json(CP_WANT), json(c));
ok('not an ELF file: refused', !locator.lib(Buffer.from('not an elf file at all, not at all')).ok && !locator.carplay(Buffer.from('not an elf file at all'), RES).ok);

/* The plan's line for the two, the default geometry advertised. */
var cls = patcher.classify(CPB), def = patcher.resFor('high', undefined, undefined, true);
var cs = patcher.cpSize(CPB, cls, def, LIB);
ok('the plan\'s cp-size line', cs.line === LINE && cs.build === LIB_WANT.buildId, json(cs));
cs = patcher.cpSize(CPB, cls, patcher.resFor('high', '800x360', undefined, true), LIB);
ok('no line for a plan advertising another size', !cs.line && /not the default/.test(cs.why), json(cs));
cs = patcher.cpSize(CPB, cls, null, LIB);
ok('no line for a plan keeping the stock geometry', !cs.line && /stock geometry/.test(cs.why), json(cs));
cs = patcher.cpSize(CPB, cls, def, LIB + '.none');
ok('no line without the library', !cs.line && /cannot read/.test(cs.why), json(cs));

/* ---- mutations ----------------------------------------------------------- */

/* The one place `hex` is in buf; throws when it is not exactly once. */
function at(buf, hex, from, to) {
    var b = Buffer.from(hex, 'hex'), hits = [];
    for (var i = buf.indexOf(b, from || 0); i >= 0 && (to === undefined || i < to); i = buf.indexOf(b, i + 1)) hits.push(i);
    if (hits.length !== 1) throw new Error(hex + ' found ' + hits.length + ' times');
    return hits[0];
}
function expect(b, off, hex) { if (b.toString('hex', off, off + hex.length / 2) !== hex) throw new Error('not ' + hex + ' at 0x' + off.toString(16)); }
/* The .rela.dyn entry filling va with a RELATIVE relocation: its file
 * offset (r_offset, r_info 8, r_addend). */
function relative(buf, va) {
    var k = Buffer.alloc(16);
    k.writeUInt32LE(va, 0);
    k.writeUInt32LE(8, 8);
    return at(buf, k.toString('hex'));
}
var VT = 0x30b928, TI_OFF = 0x10b598;   /* CinemoCarPlay's vtable (va) and typeinfo (file offset) in the reference */
var LIB_CASES = [
    { name: 'the class\'s typeinfo names another class', check: null, change: function (b) {
        var s = 0xc6180;
        if (b.toString('latin1', s, s + 16) !== '13CinemoCarPlay\0') throw new Error('no class name at 0xc6180');
        b[s + 2] = 0x42;
    } },
    { name: 'ICinemoCarPlay not at offset 0', check: 'class-iface', change: function (b) { expect(b, TI_OFF + 32, '02000000'); b.writeUInt32LE(0x802, TI_OFF + 32); } },
    { name: 'SetInitialInfoResponse\'s name logged by no slot', check: null, change: function (b) {
        var s = 0xc5768;
        if (b.toString('latin1', s, s + 33) !== '[0x%p]->SetInitialInfoResponse()\0') throw new Error('no log string at 0xc5768');
        b[s + 10] = 0x65;
    } },
    { name: 'SendConnect and Disconnect swapped in the vtable', want: { connect: 27, bye: 26 }, change: function (b) {
        var a = relative(b, VT + 26 * 8), c = relative(b, VT + 27 * 8), x = b.readUInt32LE(a + 16);
        b.writeUInt32LE(b.readUInt32LE(c + 16), a + 16);
        b.writeUInt32LE(x, c + 16);
    } },
    { name: 'a session initialising gives another code', want: { busy: 0xe }, change: function (b) { expect(b, 0xaa7e1, 'bb0d000000'); b[0xaa7e2] = 0x0e; } },
    { name: 'SetInitialInfoResponse calls nothing loading the message', check: null, change: function (b) {
        expect(b, 0x190d9, 'e852150900');
        b.writeInt32LE(b.readInt32LE(0x190da) + 0x10, 0x190da);
    } },
];
LIB_CASES.forEach(function (t) {
    var b = Buffer.from(LIBB), r, without;
    try { t.change(b); } catch (e) { ok('libNmeCarPlay, ' + t.name + ': the change is made', false, e.message); return; }
    r = locator.lib(b);
    if (t.want) {
        var w = Object.assign({}, LIB_WANT, t.want);
        ok('libNmeCarPlay, ' + t.name + ': found where it now is', r.ok && json(pick(r, LIB_WANT)) === json(w), json(r));
        return;
    }
    ok('libNmeCarPlay, ' + t.name + ': refused (' + (r.reason || 'located') + ')', !r.ok, json(r));
    if (!t.check) return;
    without = locator.lib(b, { off: [t.check] });
    ok('libNmeCarPlay, ' + t.name + ': ' + t.check + ' alone decides it', without.ok || without.reason !== r.reason, json(without));
});

var CP_CASES = [
    { name: 'reconfigureIfPossible\'s name string changed', check: null, change: function (b) {
        var s = 0x257ba0;
        if (b.toString('latin1', s, s + 4) !== 'void') throw new Error('no name at 0x257ba0');
        b[s + 40] = 0x51;
    } },
    { name: 'reconfigureIfPossible first tests a byte of another register', check: 'reconf-flag', change: function (b) { expect(b, 0x85f46, '0fb68790010000'); b[0x85f48] = 0x86; } },
    { name: 'the update pending read from another field than it is cleared in', check: 'reconf-pending', change: function (b) {
        expect(b, 0x2051a4, '0fb68730010000');
        b.writeUInt32LE(0x131, 0x2051a7);
    } },
    { name: 'reconfigureCarplay calls another slot', want: { infoSlot: 23 }, change: function (b) { expect(b, 0x85dee, '4c8ba8b0000000'); b[0x85df1] = 0xb8; } },
    { name: 'reconfigureCarplay hands the slot another object', check: null, change: function (b) { expect(b, 0x85dfd, '4c89e7'); b[0x85dfd] = 0x48; b[0x85dff] = 0xdf; } },
    { name: 'the builder\'s stack check reads another word', check: 'tail', change: function (b) { expect(b, 0x20ca80, '488b442408'); b[0x20ca84] = 0x10; } },
    { name: 'a branch into the builder\'s stack check', check: 'tail-branch', change: function (b) {
        expect(b, 0x20ca9a, '660f1f440000');
        b[0x20ca9a] = 0xe9;
        b.writeInt32LE(0x20ca83 - (0x20ca9a + 5), 0x20ca9b);
    } },
    { name: 'the builder\'s frame 0x28 bytes', check: 'tail-frame', change: function (b) { expect(b, 0x20ca3a, '4883ec18'); b[0x20ca3d] = 0x28; } },
    { name: 'Application keeps its ApplicationPrivate at 0x28', want: { d: 0x28 }, change: function (b) { expect(b, 0x85c59, '48896b20'); b[0x85c5c] = 0x28; } },
    { name: 'an ApplicationPrivate of 0x100 bytes', check: 'private-size', change: function (b) { expect(b, 0x85c27, 'bfa8010000'); b.writeUInt32LE(0x100, 0x85c28); } },
    { name: 'ConfigCollector\'s typeinfo names another class', check: null, change: function (b) {
        var s = 0x2b56c0;
        if (b.toString('latin1', s, s + 32) !== 'N4base6config15ConfigCollectorE\0') throw new Error('no typeinfo name at 0x2b56c0');
        b[s + 20] = 0x63;
    } },
];
CP_CASES.forEach(function (t) {
    var b = Buffer.from(CPB), r, without;
    try { t.change(b); } catch (e) { ok('carplay, ' + t.name + ': the change is made', false, e.message); return; }
    r = carplay(b);
    if (t.want) {
        var w = Object.assign({}, CP_WANT, t.want);
        ok('carplay, ' + t.name + ': found where it now is', r.ok && json(pick(r, CP_WANT)) === json(w), json(r));
        return;
    }
    ok('carplay, ' + t.name + ': refused (' + (r.reason || 'located') + ')', !r.ok, json(r));
    if (!t.check) return;
    without = carplay(b, { off: [t.check] });
    ok('carplay, ' + t.name + ': ' + t.check + ' alone decides it', without.ok || without.reason !== r.reason, json(without));
});

/* carplay calling another slot than the library's SetInitialInfoResponse: no line */
var slot23 = Buffer.from(CPB);
slot23[0x85df1] = 0xb8;
cs = patcher.cpSize(slot23, patcher.classify(slot23), def, LIB);
ok('a carplay calling slot 23 for the library\'s SetInitialInfoResponse at 22: no cp-size line', !cs.line && /carplay calls SetInitialInfoResponse as slot 23/.test(cs.why), json(cs));

process.stdout.write(fails ? ('\n' + fails + ' check(s) failed\n') : '\nall checks passed\n');
process.exit(fails ? 1 : 0);
