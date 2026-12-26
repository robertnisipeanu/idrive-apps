#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
/* cinemo_view_locate.js on real builds of Cinemo's CarPlay library, and
 * perturbations of the reference build that must be refused.
 *
 * Builds: the reference (CINEMO_CP_LIB, libNmeCarPlay.so of carplay
 * 22.28.3, checked by SHA-256) locates to the facts recorded below, which
 * were read from its code; every build in CINEMO_CP_LIBS (paths separated
 * by ':') with a known SHA-256 locates as recorded, any other is reported.
 * A file that is not the library (another ELF, not an ELF) is refused.
 *
 * Perturbations: each changes a copy of the reference in memory where one
 * fact is anchored (the constant strings' header, the session's started
 * check, the state compared with 2, the log line, the /info call, the
 * byte nightMode is set from, a second call of AirPlayCopyServerInfo, the
 * session's first word; the reference's own functions, by address), and
 * the locator must refuse the copy: nothing is located from a library it
 * does not read as the reference reads. Nothing is written to disk; no
 * Cinemo bytes are held here.
 *
 *   CINEMO_CP_LIB=<libNmeCarPlay.so 22.28.3> [CINEMO_CP_LIBS=<lib>:<lib>] node cinemo_view_locate_test.js
 */
'use strict';

var fs = require('fs');
var crypto = require('crypto');
var L = require('../cinemo_view_locate.js');
var E = require('../carplay_locate.js').elf;

var REF_SHA = 'a4ead81b5c57b29e66079f12784d2ede363f220f99a836022112b05741e8508f';
var KNOWN = {
    /* carplay 22.28.3's (swfl_000056e5.bin.030_016_002) */
    '7eaabb0fd9fdb8450394dea0a9367f46a2de9c59': { night: 0x151b0, impl: 0x48, mutex: 0x7a8, state: 0x7d8, session: 0x7e0, valid: 0x4c1,
        mode: 0x4c0, command: 0x89e50, dict: 0x3f270, keycb: 0x3098e0, valcb: 0x3098a0, set: 0x3f3b0, release: 0x3e710, true: 0x30d7f0,
        false: 0x30d7e8, info: 0x7f670, site: 0x80693, get: 0x3f360, cstr: 0x3f6e0, cptr: 0x3f880, setint: 0x4c050, array: 0x3e8a0,
        arraycb: 0x309920, append: 0x40db0, typed: 0x4a970, count: 0x3e940, typedat: 0x49cb0, getint: 0x4a7d0, arraytype: 0x3e790,
        dicttype: 0x3f1b0 },
    /* carplay 23.12.3's */
    '92b581bb4a1be00d4d18d4e9df887cc77517c610': { night: 0x166b0, impl: 0x48, mutex: 0x7a8, state: 0x7d8, session: 0x7e0, valid: 0x4c1,
        mode: 0x4c0, command: 0x7b550, dict: 0x37680, keycb: 0x30ef80, valcb: 0x30ef40, set: 0x377c0, release: 0x36b20, true: 0x314558,
        false: 0x314550, info: 0x70990, site: 0x719b3, get: 0x37770, cstr: 0x37af0, cptr: 0x37c90, setint: 0x44460, array: 0x36cb0,
        arraycb: 0x30efc0, append: 0x391c0, typed: 0x42d80, count: 0x36d50, typedat: 0x420c0, getint: 0x42be0, arraytype: 0x36ba0,
        dicttype: 0x375c0 },
};

var ok = require('./checks.js')();
function hexFacts(f) { var o = {}; Object.keys(f || {}).forEach(function (k) { o[k] = f[k].toString(16); }); return JSON.stringify(o); }
function sha(b) { return crypto.createHash('sha256').update(b).digest('hex'); }

ok('a file that is not an ELF is refused', !L.lib(Buffer.from('not an elf')).ok);
ok('an unknown check name throws', (function () { try { L.lib(Buffer.alloc(0), { off: ['nope'] }); return false; } catch (e) { return true; } })());
ok('the facts are the plan line\'s 30, the fields among them', L.FACTS.length === 30 && L.FIELDS.every(function (k) { return L.FACTS.indexOf(k) >= 0; }));

var SRC = process.env.CINEMO_CP_LIB || '';
var others = (process.env.CINEMO_CP_LIBS || '').split(':').filter(Boolean);
if (!fs.existsSync(SRC)) {
    process.stdout.write('SKIP: set CINEMO_CP_LIB to a copy of the unit\'s /usr/lib/cinemo/libNmeCarPlay.so (carplay 22.28.3)\n');
    process.exit(ok.fails ? 1 : 0);
}
var REF = fs.readFileSync(SRC), ref = L.lib(REF);
if (sha(REF) !== REF_SHA) { process.stdout.write('SKIP: CINEMO_CP_LIB is not carplay 22.28.3\'s libNmeCarPlay.so\n'); process.exit(ok.fails ? 1 : 0); }
ok('the reference locates to the recorded facts', ref.ok && ref.buildId === '7eaabb0fd9fdb8450394dea0a9367f46a2de9c59' &&
   hexFacts(ref.facts) === hexFacts(KNOWN[ref.buildId]), (ref.reason || '') + ' ' + hexFacts(ref.facts));

others.forEach(function (p) {
    var b = fs.readFileSync(p), r = L.lib(b);
    if (!KNOWN[r.buildId]) { process.stdout.write('note ' + p + ': build ' + r.buildId + ' (' + sha(b) + '): ' + (r.ok ? 'located ' + hexFacts(r.facts) : r.reason) + '\n'); return; }
    ok(p + ' (' + r.buildId + ') locates to its recorded facts', r.ok && hexFacts(r.facts) === hexFacts(KNOWN[r.buildId]), r.reason || hexFacts(r.facts));
});

/* ---- perturbations of the reference ---- */
var im = new E.Image(REF, E.parseElf(REF)), f = ref.facts;
function off(va) { return im.off(va); }
function refused(name, mutate) {
    var b = Buffer.from(REF);
    mutate(b);
    var r = L.lib(b);
    ok(name + ': refused', !r.ok, 'located ' + hexFacts(r.facts));
}
/* the first instruction from `fn` (a VA) whose bytes match `re` (hex) */
function find(fn, re, span) {
    var o = off(fn), h = REF.toString('hex', o, o + (span || 0x200)), m = new RegExp(re).exec(h);
    if (!m || m.index % 2) throw new Error('perturbation anchor ' + re + ' not found');
    return o + m.index / 2;
}

refused('the constant strings\' header not shared', function (b) {
    var t = Buffer.from('setNightMode\0', 'latin1');
    for (var i = b.indexOf(t); i >= 0; i = b.indexOf(t, i + 1)) b[i - 1] = 0x7e;
});
refused('SendCommand without its started check', function (b) {
    var at = find(f.command, '80bf' + (0x486).toString(16).padStart(4, '0').match(/../g).reverse().join('') + '000000');
    b[at + 6] = 0x01;
});
refused('SetNightMode\'s state not compared with 2', function (b) {
    var at = find(0xa8390, '83bbd807000002');
    b[at + 6] = 0x03;
});
refused('SetNightMode\'s log line changed', function (b) {
    var at = b.indexOf(Buffer.from('[0x%p]->SetNightMode()\0', 'latin1'));
    b[at + 8] = 0x73;
});
refused('the /info call retargeted', function (b) {
    var at = off(f.site);
    b.writeInt32LE(b.readInt32LE(at + 1) + 0x10, at + 1);
});
refused('AirPlayCopyServerInfo called twice', function (b) {
    /* another call in the same caller pointed at it */
    var site = off(f.site), info = off(f.info), calls = im.calls(im.func(site).off, im.func(site).end).filter(function (c) { return c.at !== site; });
    var c = calls[0];
    b.writeInt32LE(info - (c.at + 5), c.at + 1);
});
refused('a display\'s nightMode not set from a byte', function (b) {
    var at = find(0x87620, '0fb616');
    b[at + 1] = 0xb7;
});
refused('no session handed the command through its first word', function (b) {
    var at = find(0xa2840, '488b3f', 0x10);
    b[at + 1] = 0x89; b[at + 2] = 0xff;   /* mov rdi,rdi */
});

process.stdout.write(ok.fails ? ok.fails + ' failed\n' : 'all passed\n');
process.exit(ok.fails ? 1 : 0);
