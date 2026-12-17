// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 sorinacio
/* cinemo_cp_locate.js — finds what libwocpatch.so's hook of CarPlay's
 * cluster geometry relies on (PATCH.md "Map size at runtime" under Edit 4),
 * by code and data structure, for the carplay plan's cp-size line.
 *
 * In Cinemo's CarPlay library (/usr/lib/cinemo/libNmeCarPlay.so), lib():
 *
 *   info, connect, bye  the slots of ICinemoCarPlay's SetInitialInfoResponse,
 *                       SendConnect and Disconnect in the vtable of the
 *                       library's class CinemoCarPlay: the slot whose
 *                       function logs "[0x%p]-><name>()", each once;
 *   busy                what SetInitialInfoResponse returns while a session
 *                       initialises: of the functions its slot calls, the
 *                       one loading "Session cannot be configured during
 *                       initialization" sets it (`mov r32,imm32`) after
 *                       that message's log call, before any branch.
 *
 * The class is found by its RTTI as cinemo_aa_locate.js finds
 * CinemoAndroidAuto's: one typeinfo named "13CinemoCarPlay" with
 * ICinemoCarPlay a public base at offset 0, one vtable with it, its slots
 * read from the dynamic relocations that fill them.
 *
 * In carplay, carplay(buf, res) (res: carplay_locate.js's Edit 4):
 *
 *   tail      the 14 bytes Edit 4's IC_HIGH builder ends with, its stack
 *             check (`mov rax,[rsp+8] ; xor rax,fs:0x28`) right after its
 *             last store, followed by `jne ; add rsp,0x18 ; ret`, its frame
 *             `sub rsp,0x18` once after its first instruction and nothing
 *             else moving rsp, and no branch anywhere landing inside them:
 *             the hook jumps from there to write the geometry over the
 *             fields the builder has just filled;
 *   reconf    ApplicationPrivate::reconfigureIfPossible(), the one function
 *             loading its own name;
 *   possible  its first test is `movzx eax,byte [this+possible] ; test
 *             al,al ; jcc`;
 *   collector, get, set
 *             it calls get with [this+collector], a small function returning
 *             `movzx eax,byte [rdi+P]`, and set with [this+collector] and 0,
 *             a small function doing `mov [rdi+P],sil`: the update pending;
 *   carplay   it calls ApplicationPrivate::reconfigureCarplay() (the one
 *             function loading its own name) with this, which calls slot
 *             infoSlot of the object at [this+carplay] with that object,
 *             once: SetInitialInfoResponse of carplay's ICinemoCarPlay;
 *   d         carplay::Application, carplay::ApplicationPrivate and
 *             base::config::ConfigCollector have one typeinfo each, and
 *             Application's constructor (a function loading its vtable)
 *             hands what operator new gave it (`mov edi,size` before) to
 *             ApplicationPrivate's constructor (a function loading its
 *             vtable) and stores it at [this+d], once; size holds the
 *             offsets above.
 *
 * Each check has a name (LIB_CHECKS, CARPLAY_CHECKS); { off: [names] }
 * skips those, for the mutation test. No list of builds decides it. It only
 * reads the buffers.
 *
 * Node 8 on the unit, no dependencies. */
'use strict';

var E = require('./carplay_locate.js').elf;
var X86 = require('./x86_flow.js');
var R = require('./cinemo_aa_locate.js').rtti;

var LIB_CHECKS = ['class-once', 'class-iface', 'vtable-once', 'info-slot', 'connect-slot', 'bye-slot', 'busy', 'reloc'];
var CARPLAY_CHECKS = ['tail', 'tail-frame', 'tail-branch', 'reconf-flag', 'reconf-pending', 'reconf-calls', 'reconf-slot', 'classes',
    'app-d', 'private-size'];
var off = {};
function on(name) { return !off[name]; }
function fail(why) { return { ok: false, reason: why }; }
function setOff(opts, checks) {
    off = {};
    ((opts && opts.off) || []).forEach(function (c) { if (checks.indexOf(c) < 0) throw new Error('no check ' + c); off[c] = true; });
}

/* ---- libNmeCarPlay ------------------------------------------------------- */

var CLASS = '13CinemoCarPlay', IFACE = '14ICinemoCarPlay';
var SLOTS = { info: 'SetInitialInfoResponse', connect: 'SendConnect', bye: 'Disconnect' };
var BUSY_TEXT = 'Session cannot be configured during initialization';
/* The busy code is set this close after the message's load. */
var NEAR_BUSY = 0x60;

var R_64 = 1, R_RELATIVE = 8;

/* The class `cls` with `iface` a public base at offset 0 and its one
 * vtable: { slots: [the function each slot starts, or null] } or { err }. */
function classOf(im, dy, cls, iface) {
    var buf = im.buf, tis = R.typeinfos(im, dy, cls);
    if (tis.length !== 1 && (on('class-once') || !tis.length)) return { err: 'class: ' + cls.replace(/^\d+/, '') + '\'s typeinfo ' + (tis.length ? 'found ' + tis.length + ' times' : 'not found') };
    var ti = tis[0], ifaces = R.typeinfos(im, dy, iface), b0 = dy.byAt[ti + 24], tio = im.off(ti);
    if (on('class-iface') && !(tio !== null && dy.byAt[ti].sym.indexOf('vmi_') >= 0 && b0 && b0.type === R_RELATIVE && ifaces.indexOf(b0.addend) >= 0 &&
        buf.readUInt32LE(tio + 32) === 2 && buf.readUInt32LE(tio + 36) === 0))
        return { err: 'class: ' + iface.replace(/^\d+/, '') + ' is not ' + cls.replace(/^\d+/, '') + '\'s public base at offset 0' };
    var vts = dy.relocs.filter(function (r) {
        var o = r.at === null ? null : im.off(r.at - 8);
        return r.type === R_RELATIVE && r.addend === ti && o !== null && !dy.byAt[r.at - 8] && buf.readUInt32LE(o) === 0 && buf.readUInt32LE(o + 4) === 0;
    }).map(function (r) { return r.at + 8; });
    if (vts.length !== 1 && (on('vtable-once') || !vts.length)) return { err: 'class: ' + cls.replace(/^\d+/, '') + '\'s vtable ' + (vts.length ? 'found ' + vts.length + ' times' : 'not found') };
    var slots = [];
    for (var s = 0; s < 256; s++) {
        var w = dy.byAt[vts[0] + 8 * s];
        if (!w || (w.type !== R_RELATIVE && w.type !== R_64)) break;
        slots.push(w.type === R_RELATIVE ? R.fnAt(im, w.addend) : null);
    }
    return { slots: slots };
}

/* The dynamic section, its relocations by address: dy, or { why }. */
function dynOf(im, check) {
    var dy = R.dynamic(im);
    if (dy.why && (check === undefined || on(check) || dy.why !== 'text relocations')) return { why: dy.why };
    dy.byAt = {};
    dy.relocs.forEach(function (r) { if (r.at !== null) dy.byAt[r.at] = r; });
    return dy;
}

/* The instructions of [start, end) in a row, or null when one does not decode. */
function linear(buf, start, end) {
    var out = [];
    for (var p = start; p < end;) { var i = X86.decode(buf, p, end); if (!i) return null; out.push({ at: p, i: i }); p += i.len; }
    return out;
}

/* { elf, buildId, ok, reason, info, connect, bye, busy }. opts.off: the
 * LIB_CHECKS not to make. */
function lib(buf, opts) {
    setOff(opts, LIB_CHECKS);
    var elf = E.parseElf(buf), out = { elf: !!elf.load, buildId: null, ok: false };
    if (!elf.load) { out.reason = elf.reason; return out; }
    out.buildId = E.noteBuildId(buf, elf.notes);
    var im = new E.Image(buf, elf), dy = dynOf(im, 'reloc');
    if (dy.why) { out.reason = dy.why; return out; }
    if (!im.starts.length) { out.reason = 'no function table'; return out; }
    var k = classOf(im, dy, CLASS, IFACE);
    if (k.err) { out.reason = k.err; return out; }
    var found = {};
    for (var n in SLOTS) {
        var at = R.strings(im, '[0x%p]->' + SLOTS[n] + '()').map(function (v) { return im.off(v); }), refs = E.leaRefs(im, at), hits = [];
        k.slots.forEach(function (f, i) { if (f && R.loads(refs, f)) hits.push(i); });
        if (hits.length !== 1 && (on(n + '-slot') || !hits.length)) { out.reason = SLOTS[n] + ': ' + (hits.length ? hits.length + ' slots log its name' : 'no slot logs its name'); return out; }
        found[n] = hits[0];
    }
    if (found.info === found.connect || found.info === found.bye || found.connect === found.bye) { out.reason = 'SetInitialInfoResponse, SendConnect and Disconnect: not three slots'; return out; }
    var busy = busyOf(im, k.slots[found.info]);
    if (busy.err) { out.reason = busy.err; return out; }
    out.ok = true;
    out.info = found.info;
    out.connect = found.connect;
    out.bye = found.bye;
    out.busy = busy.code;
    return out;
}

/* What SetInitialInfoResponse (the slot's function f) returns while a
 * session initialises: { code } or { err }. */
function busyOf(im, f) {
    var buf = im.buf, refs = E.leaRefs(im, R.strings(im, BUSY_TEXT).map(function (v) { return im.off(v); })), codes = [];
    var callees = im.calls(f.off, f.end).map(function (c) { return R.fnAt(im, im.va(c.to)); }).filter(function (g) { return g && R.loads(refs, g); });
    callees.forEach(function (g) {
        Object.keys(refs).forEach(function (k) {
            refs[k].filter(function (p) { return p >= g.off && p < g.end; }).forEach(function (p) {
                for (var at = p, logged = false, x; at < p + NEAR_BUSY && (x = X86.decode(buf, at, g.end)); at += x.len) {
                    var q = at + ((buf[at] & 0xf0) === 0x40 ? 1 : 0);
                    if (x.kind === 'call' && !logged) { logged = true; continue; }
                    if (x.kind !== 'op') break;
                    if (logged && buf[q] >= 0xb8 && buf[q] <= 0xbf && x.len === q - at + 5) { codes.push(buf.readUInt32LE(q + 1)); break; }
                }
            });
        });
    });
    if (codes.length !== 1 && (on('busy') || !codes.length)) return { err: 'SetInitialInfoResponse: ' + (codes.length ? codes.length + ' codes' : 'no code') + ' for a session initialising' };
    if (codes[0] < 1 || codes[0] > 0xff) return { err: 'SetInitialInfoResponse: a session initialising gives 0x' + codes[0].toString(16) };
    return { code: codes[0] };
}

/* ---- carplay ------------------------------------------------------------- */

var TAIL = Buffer.from('488b442408644833042528000000', 'hex');   /* mov rax,[rsp+8] ; xor rax,fs:0x28 */
var TAIL_END = Buffer.from('4883c418c3', 'hex');                 /* add rsp,0x18 ; ret */
var FRAME = Buffer.from('4883ec18', 'hex');                      /* sub rsp,0x18 */
/* The bytes of each function the hook calls that the plan holds. */
var FN_BYTES = 32;
var CLASSES = { app: 'N7carplay11ApplicationE', priv: 'N7carplay18ApplicationPrivateE', coll: 'N4base6config15ConfigCollectorE' };
var NAMES = {
    reconf: ['ApplicationPrivate::reconfigureIfPossible()', /^void (?:\w+::)*ApplicationPrivate::reconfigureIfPossible\(\)$/, 'reconfigureIfPossible'],
    carplay: ['ApplicationPrivate::reconfigureCarplay()', /^void (?:\w+::)*ApplicationPrivate::reconfigureCarplay\(\)$/, 'reconfigureCarplay'],
};
/* A call may change these (System V AMD64): rax rcx rdx rsi rdi r8-r11. */
var CALLER_SAVED = [0, 1, 2, 6, 7, 8, 9, 10, 11];
var SMALL = 0x40;

function hex(n) { return '0x' + n.toString(16); }

/* The 64-bit mov at p: { load } mov r64,[base+disp], { store } mov
 * [base+disp],r64, { copy } mov r64,r64; null for any other (an index, rip,
 * another size). */
function mov64(buf, p) {
    var rex = buf[p], op = buf[p + 1];
    if ((rex & 0xf8) !== 0x48 || (op !== 0x89 && op !== 0x8b)) return null;
    var m = buf[p + 2], mod = m >> 6, reg = ((m >> 3) & 7) | (rex & 4) << 1, rm = m & 7, q = p + 3;
    if (mod === 3) { rm |= (rex & 1) << 3; return op === 0x89 ? { copy: true, dst: rm, src: reg } : { copy: true, dst: reg, src: rm }; }
    if (rm === 5 && mod === 0) return null;
    if (rm === 4) {
        var sib = buf[q++];
        if (((sib >> 3) & 7) !== 4 || (rex & 2) || ((sib & 7) === 5 && mod === 0)) return null;
        rm = sib & 7;
    }
    rm |= (rex & 1) << 3;
    var disp = mod === 1 ? buf.readInt8(q) : mod === 2 ? buf.readInt32LE(q) : 0;
    return op === 0x89 ? { store: true, base: rm, disp: disp, src: reg } : { load: true, base: rm, disp: disp, dst: reg };
}

/* `movzx eax,byte [base+disp]` (0f b6 /r, eax) at p: { base, disp } or null. */
function movzxEax(buf, p) {
    var rex = (buf[p] & 0xf0) === 0x40 ? buf[p++] : 0;
    if (buf[p] !== 0x0f || buf[p + 1] !== 0xb6) return null;
    var m = buf[p + 2], mod = m >> 6;
    if (((m >> 3) & 7) !== 0 || (rex & 4) || mod === 0 || mod === 3 || (m & 7) === 4) return null;
    return { base: (m & 7) | (rex & 1) << 3, disp: mod === 1 ? buf.readInt8(p + 3) : buf.readInt32LE(p + 3) };
}

/* Each register's value over the instructions `ins`, in a row, as an
 * expression: 'this' for rdi at the start, '[e+0x..]' a load from e plus
 * a displacement, 'imm:n' a 32-bit constant (mov r32,imm32 ; xor r32,r32),
 * 'ret@n' rax after the call at n; one written otherwise, or caller-saved
 * across a call, unknown. visit(x, v) sees each instruction with the values
 * before it, its calls also with the value of rdi at each earlier call
 * (args, by the call's offset). */
function track(buf, ins, visit) {
    var v = { 7: 'this' }, args = {};
    ins.forEach(function (x) {
        visit(x, v, args);
        var p = x.at, m = mov64(buf, p), rex = (buf[p] & 0xf0) === 0x40 ? buf[p] : 0, q = rex ? p + 1 : p, set = {};
        if (m && m.copy) set[m.dst] = v[m.src];
        else if (m && m.load) set[m.dst] = v[m.base] === undefined ? undefined : '[' + v[m.base] + '+' + hex(m.disp) + ']';
        else if (buf[q] >= 0xb8 && buf[q] <= 0xbf && !(rex & 8) && x.i.len === q - p + 5) set[(buf[q] & 7) | (rex & 1) << 3] = 'imm:' + buf.readUInt32LE(q + 1);
        else if (buf[q] === 0x31 && (buf[q + 1] >> 6) === 3 && ((buf[q + 1] >> 3) & 7) === (buf[q + 1] & 7) && !(rex & 8) && ((rex >> 2) & 1) === (rex & 1))
            set[(buf[q + 1] & 7) | (rex & 1) << 3] = 'imm:0';
        if (x.i.kind === 'call' || x.i.kind === 'icall') {
            args[x.at] = v[7];
            CALLER_SAVED.forEach(function (r) { delete v[r]; });
            if (x.i.kind === 'call') v[0] = 'ret@' + x.at;
            return;
        }
        x.i.w.forEach(function (r) { delete v[r]; });
        Object.keys(set).forEach(function (r) { if (set[r] === undefined) delete v[r]; else v[r] = set[r]; });
    });
}

/* A field of this: the displacement in '[this+0x..]', else null. */
function fieldOf(e) { var m = /^\[this\+0x([0-9a-f]+)\]$/.exec(e || ''); return m ? parseInt(m[1], 16) : null; }

/* The small function at `to` (at most SMALL bytes, starting a function):
 * the byte field of rdi it reads into eax ('get') or writes sil into
 * ('set'), before its ret; null when it is not one. */
function byteField(im, to) {
    var fn = im.func(to), buf = im.buf;
    if (!fn || fn.off !== to || fn.end - fn.off > SMALL) return null;
    var ins = linear(buf, fn.off, fn.end), out = [];
    if (!ins) return null;
    for (var k = 0; k < ins.length && ins[k].i.kind !== 'exit'; k++) {
        var p = ins[k].at, z = movzxEax(buf, p);
        if (ins[k].i.kind !== 'op' && ins[k].i.kind !== 'jcc') return null;   /* the stack check's jcc */
        if (z && z.base === 7) out.push({ get: z.disp });
        /* mov byte [rdi+disp],sil: 40 88 77 d8 | 40 88 b7 d32 */
        if (buf[p] === 0x40 && buf[p + 1] === 0x88 && (buf[p + 2] === 0x77 || buf[p + 2] === 0xb7))
            out.push({ set: buf[p + 2] === 0x77 ? buf.readInt8(p + 3) : buf.readInt32LE(p + 3) });
    }
    return out.length === 1 ? out[0] : null;
}

/* Where `buf` (carplay) has what the hook relies on: { ok, reason, tail,
 * tailBytes, reconf, reconfBytes, get, getBytes, set, setBytes, d,
 * carplay, collector, possible, infoSlot, size }; addresses as virtual
 * addresses, bytes as hex. res: carplay_locate.js's Edit 4 (locate(buf).res).
 * opts.off: the CARPLAY_CHECKS not to make. */
function carplay(buf, res, opts) {
    setOff(opts, CARPLAY_CHECKS);
    var elf = E.parseElf(buf);
    if (!elf.load) return fail(elf.reason);
    if (!res || !res.ok) return fail('no IC_HIGH builder (' + (res ? res.reason : 'not located') + ')');
    var im = new E.Image(buf, elf), out = { ok: false };
    var t = tailOf(im, res);
    if (t.err) return fail(t.err);
    var str = {}, offs = [];
    for (var n in NAMES) {
        str[n] = E.namedString(buf, NAMES[n][0], NAMES[n][1], NAMES[n][2]);
        if (str[n].err) return fail(str[n].err);
        offs.push(str[n].off);
    }
    var refs = E.leaRefs(im, offs), rf = E.funcOfString(im, refs, str.reconf, NAMES.reconf[2]), rc = E.funcOfString(im, refs, str.carplay, NAMES.carplay[2]);
    if (rf.err || rc.err) return fail(rf.err || rc.err);
    var r = reconfOf(im, rf, rc);
    if (r.err) return fail(r.err);
    var s = slotOf(im, rc);
    if (s.err) return fail(s.err);
    var dy = dynOf(im);
    if (dy.why) return fail(dy.why);
    var a = appOf(im, dy);
    if (a.err) return fail(a.err);
    if (on('private-size') && !(r.possible < a.size && r.collector + 8 <= a.size && s.carplay + 8 <= a.size))
        return fail('ApplicationPrivate (' + hex(a.size) + ' bytes): its fields at ' + [r.possible, r.collector, s.carplay].map(hex).join(', ') + ' do not fit');
    if (a.d < 0 || a.d > 0xfff8 || (a.d & 7) || s.carplay > 0xfff8 || (s.carplay & 7) || r.collector > 0xfff8 || (r.collector & 7) || r.possible > 0xffff)
        return fail('offsets out of range');
    function fnBytes(o) { return buf.toString('hex', o, o + FN_BYTES); }
    out.ok = true;
    out.tail = im.va(t.at);
    out.tailBytes = TAIL.toString('hex');
    out.reconf = im.va(rf.off); out.reconfBytes = fnBytes(rf.off);
    out.get = im.va(r.get); out.getBytes = fnBytes(r.get);
    out.set = im.va(r.set); out.setBytes = fnBytes(r.set);
    out.d = a.d;
    out.carplay = s.carplay;
    out.collector = r.collector;
    out.possible = r.possible;
    out.infoSlot = s.slot;
    out.size = a.size;
    return out;
}

/* Whether the instruction at p moves rsp: push, pop, a call, add, sub,
 * lea or mov into rsp, leave or enter. */
function movesRsp(buf, p) {
    var rex = (buf[p] & 0xf0) === 0x40 ? buf[p++] : 0, op = buf[p], m = buf[p + 1];
    if ((op >= 0x50 && op <= 0x5f) || op === 0xe8 || op === 0xc9 || op === 0xc8 || (op === 0xff && ((m >> 3) & 7) === 2)) return true;
    if ((op === 0x83 || op === 0x81) && (m & 0xc7) === 0xc4 && !(rex & 1)) return true;     /* add|sub|... rsp,imm */
    if ((op === 0x8d || op === 0x8b) && ((m >> 3) & 7) === 4 && !(rex & 4)) return true;       /* lea|mov rsp,... */
    return op === 0x89 && (m & 0xc7) === 0xc4 && !(rex & 1);                                   /* mov rsp,r64 */
}

/* The builder's stack check after its last store: { at } or { err }. */
function tailOf(im, res) {
    var buf = im.buf, b = res.builder, at = res.safe2 + 8 + 4, fn = im.func(b);
    if (on('tail') && !(buf.slice(at, at + TAIL.length).equals(TAIL) && buf[at + 14] === 0x75 && buf.slice(at + 16, at + 21).equals(TAIL_END)))
        return { err: 'the IC_HIGH builder does not end with its stack check, then add rsp,0x18 ; ret' };
    var ins = fn && linear(buf, b, Math.min(fn.end, at + 21));
    if (!ins) return { err: 'the IC_HIGH builder not decoded' };
    var moves = ins.filter(function (x) { return x.at < at && movesRsp(buf, x.at); });
    if (on('tail-frame') && !(moves.length === 1 && moves[0].at === ins[1].at && buf.slice(ins[1].at, ins[1].at + 4).equals(FRAME) &&
        ins.some(function (x) { return x.at === at; })))
        return { err: 'the IC_HIGH builder\'s frame is not sub rsp,0x18 alone' };
    if (on('tail-branch') && (ins.some(function (x) { return (x.i.kind === 'jmp' || x.i.kind === 'jcc') && x.i.to > at && x.i.to < at + TAIL.length; }) ||
        im.branchesInto(at + 1, at + TAIL.length - 1, true).length))
        return { err: 'a branch into the IC_HIGH builder\'s stack check' };
    return { at: at };
}

/* reconfigureIfPossible (rf): { possible, collector, get, set } (get and
 * set file offsets) or { err }. rc: reconfigureCarplay. */
function reconfOf(im, rf, rc) {
    var buf = im.buf, ins = linear(buf, rf.off, rf.end);
    if (!ins) return { err: 'reconfigureIfPossible not decoded' };
    var flag = null, gets = [], sets = [], calls = 0, k;
    for (k = 0; k < ins.length && ins[k].i.kind !== 'call' && ins[k].i.kind !== 'icall' && flag === null; k++) {
        var z = movzxEax(buf, ins[k].at), nx = ins[k + 1], j = ins[k + 2];
        if (z && z.base === 7 && nx && buf[nx.at] === 0x84 && buf[nx.at + 1] === 0xc0 && j && j.i.kind === 'jcc') flag = z.disp;
    }
    if (flag === null && on('reconf-flag')) return { err: 'reconfigureIfPossible does not first test a byte of this' };
    track(buf, ins, function (x, v) {
        if (x.i.kind !== 'call') return;
        var c = fieldOf(v[7]);
        if (v[7] === 'this' && x.i.to === rc.off) calls++;
        if (c === null) return;
        var bf = byteField(im, x.i.to);
        if (bf && bf.get !== undefined) gets.push({ to: x.i.to, coll: c, field: bf.get });
        if (bf && bf.set !== undefined && v[6] === 'imm:0') sets.push({ to: x.i.to, coll: c, field: bf.set });
    });
    if (on('reconf-pending') && !(gets.length === 1 && sets.length === 1 && gets[0].coll === sets[0].coll && gets[0].field === sets[0].field))
        return { err: 'reconfigureIfPossible: no update pending read and cleared on one field (' + gets.length + ' reads, ' + sets.length + ' clears)' };
    if (!gets.length || !sets.length) return { err: 'reconfigureIfPossible: no update pending' };
    if (calls !== 1 && (on('reconf-calls') || !calls)) return { err: 'reconfigureIfPossible calls reconfigureCarplay ' + calls + ' times with this' };
    return { possible: flag === null ? 0 : flag, collector: gets[0].coll, get: gets[0].to, set: sets[0].to };
}

/* reconfigureCarplay (rc): the slot of the object at [this+carplay] it
 * calls with that object: { carplay, slot } or { err }. */
function slotOf(im, rc) {
    var buf = im.buf, ins = linear(buf, rc.off, rc.end), hits = [];
    if (!ins) return { err: 'reconfigureCarplay not decoded' };
    track(buf, ins, function (x, v) {
        if (x.i.kind !== 'icall') return;
        var p = x.at, rex = (buf[p] & 0xf0) === 0x40 ? buf[p++] : 0;
        if (buf[p] !== 0xff || (buf[p + 1] & 0xf8) !== 0xd0) return;
        var m = /^\[\[\[this\+0x([0-9a-f]+)\]\+0x0\]\+0x([0-9a-f]+)\]$/.exec(v[(buf[p + 1] & 7) | (rex & 1) << 3] || '');
        if (m && fieldOf(v[7]) === parseInt(m[1], 16)) hits.push({ carplay: parseInt(m[1], 16), disp: parseInt(m[2], 16) });
    });
    if (hits.length !== 1 && (on('reconf-slot') || !hits.length)) return { err: 'reconfigureCarplay calls ' + (hits.length ? hits.length + ' slots' : 'no slot') + ' of an object of this' };
    if (hits[0].disp & 7) return { err: 'reconfigureCarplay calls a slot at ' + hex(hits[0].disp) };
    return { carplay: hits[0].carplay, slot: hits[0].disp / 8 };
}

/* The functions (file offsets { off, end }) loading the vtable of the
 * class whose typeinfo is at ti. */
function vtableLoaders(im, dy, ti) {
    var starts = dy.relocs.filter(function (r) { return r.type === R_RELATIVE && r.addend === ti && r.at !== null && !dy.byAt[r.at - 8]; })
        .map(function (r) { return im.off(r.at - 8); }).filter(function (o) { return o !== null; });
    var refs = E.leaRefs(im, starts), out = [];
    Object.keys(refs).forEach(function (k) {
        refs[k].forEach(function (p) { var f = im.func(p); if (f && !out.some(function (g) { return g.off === f.off; })) out.push(f); });
    });
    return out;
}

/* Where Application keeps its ApplicationPrivate, and that object's size:
 * { d, size } or { err }. */
function appOf(im, dy) {
    var ti = {}, buf = im.buf;
    for (var k in CLASSES) {
        var t = R.typeinfos(im, dy, CLASSES[k]);
        if (t.length !== 1 && (on('classes') || !t.length)) return { err: CLASSES[k] + ': typeinfo ' + (t.length ? 'found ' + t.length + ' times' : 'not found') };
        ti[k] = t[0];
    }
    var ctors = vtableLoaders(im, dy, ti.priv).map(function (f) { return f.off; }), hits = [];
    vtableLoaders(im, dy, ti.app).forEach(function (f) {
        var ins = linear(buf, f.off, f.end), made = null;
        if (!ins) return;
        track(buf, ins, function (x, v, args) {
            if (x.i.kind === 'call' && ctors.indexOf(x.i.to) >= 0 && /^ret@\d+$/.test(v[7] || '')) {
                var n = /^imm:(\d+)$/.exec(args[v[7].slice(4)] || '');
                if (n) made = { obj: v[7], size: parseInt(n[1], 10) };
                return;
            }
            var m = mov64(buf, x.at);
            if (made && m && m.store && v[m.base] === 'this' && v[m.src] === made.obj) { hits.push({ d: m.disp, size: made.size }); made = null; }
        });
    });
    if (hits.length !== 1 && (on('app-d') || !hits.length)) return { err: 'Application: ' + (hits.length ? hits.length + ' fields' : 'no field') + ' keeps the ApplicationPrivate it makes' };
    return hits[0];
}

module.exports = { lib: lib, carplay: carplay, LIB_CHECKS: LIB_CHECKS, CARPLAY_CHECKS: CARPLAY_CHECKS, CLASSES: CLASSES, FN_BYTES: FN_BYTES };
