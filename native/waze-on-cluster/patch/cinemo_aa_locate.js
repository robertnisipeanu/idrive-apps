// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 sorinacio
/* cinemo_aa_locate.js — finds in Cinemo's Android Auto library
 * (/usr/lib/cinemo/libNmeAndroidAuto.so) what libwocpatch.so's hook of
 * Android Auto's cluster geometry relies on in aapd (PATCH.md "Map size at
 * runtime"), by code and data structure, for the plan's aa-size line:
 *
 *   setup, bye   the slots of ICinemoAndroidAuto's Setup and
 *                DisconnectSession in the vtable of the library's class
 *                CinemoAndroidAuto: the slot whose function logs its name
 *                "Setup" (or "DisconnectSession"), each once;
 *   impl         where that object keeps its NmeAndroidAuto: both functions
 *                forward to a function logging the same name, with rdi the
 *                pointer at that offset of their own object, the same in both;
 *   state, idle  NmeAndroidAuto::Setup refuses while the dword at state is
 *                above idle (`cmp dword [reg+state],idle ; ja`), once;
 *   pool         it then makes its setup pool with NmeCreatePool(&[reg+pool])
 *                and copies the pool it was given into it (AddPool,
 *                NmeMetapool's slot 19), once;
 *   active       NmeAndroidAuto::DisconnectSession goes ahead only while the
 *                same state is active (`cmp dword [reg+state],active ; je`),
 *                once;
 *   read         one function reads AndroidAuto_Video_Resolution's name
 *                (its NMEMETANAME_ symbol, by its GOT slot), only it, asks
 *                the pool's GetItemCount (NmeMetapool's slot 28) right after
 *                the first read, and reads the names of the other keys the
 *                hook writes that the library reads: Cinemo's per-connection
 *                read of a display's configuration.
 *
 * The class is found by its RTTI: its typeinfo names "17CinemoAndroidAuto",
 * once, with ICinemoAndroidAuto a public base at offset 0; its vtable is the
 * one with that typeinfo and offset-to-top 0, once; its slots are read from
 * the dynamic relocations that fill them. A library with text relocations
 * is refused. No list of builds decides it. Each check has a name (CHECKS);
 * locate(buf, { off: [names] }) skips those, for the mutation test. It only
 * reads the buffer.
 *
 * Node 8 on the unit, no dependencies. */
'use strict';

var E = require('./carplay_locate.js').elf;

var CLASS = '17CinemoAndroidAuto', IFACE = '18ICinemoAndroidAuto';
var SETUP_NAME = 'Setup', BYE_NAME = 'DisconnectSession';
var CREATE_POOL = '_Z13NmeCreatePoolPP8INmePool';
/* NmeMetapool's AddPool(const ICinemoMetapool *) and GetItemCount(...)
 * (libNmeBaseClasses), as vtable displacements. */
var ADD_POOL = 19 * 8, GET_COUNT = 28 * 8;
var RESOLUTION = 'NMEMETANAME_ANDROIDAUTO_VIDEO_RESOLUTION';
/* The other keys the hook writes that the library reads, by their names'
 * symbols (WidthMargin and HeightMargin it never reads). */
var READ_KEYS = ['DPI', 'REAL_DPI', 'MARGIN_LEFT', 'MARGIN_TOP', 'MARGIN_RIGHT', 'MARGIN_BOTTOM'].concat(
    ['CURRENT', 'STABLE'].reduce(function (a, k) {
        return a.concat(['LEFT', 'TOP', 'RIGHT', 'BOTTOM'].map(function (s) { return k + '_CONTENT_INSETS_' + s; }));
    }, [])).map(function (k) { return 'NMEMETANAME_ANDROIDAUTO_VIDEO_' + k; });
/* The forward to NmeAndroidAuto lies this close to its call; the read asks
 * the count this close after it first reads the name; the copy follows the
 * pool's making this close. */
var NEAR_CALL = 16, NEAR_COUNT = 0x40, NEAR_COPY = 0x30;

var CHECKS = ['class-once', 'class-iface', 'vtable-once', 'setup-slot', 'bye-slot', 'setup-forward', 'bye-forward', 'same-impl',
    'setup-state', 'setup-pool', 'setup-copy', 'bye-state', 'read-once', 'read-count', 'read-keys', 'reloc'];
var off = {};
function on(name) { return !off[name]; }
function fail(why) { return { ok: false, reason: why }; }

/* ---- the dynamic section, relocations and symbols ------------------------ */

var R_64 = 1, R_GLOB_DAT = 6, R_JUMP_SLOT = 7, R_RELATIVE = 8;

/* { tags, relocs: [{ at (va), type, sym (name or null), addend }], why } */
function dynamic(im) {
    var buf = im.buf, d = {}, out = { tags: d, relocs: [], why: null };
    if (im.dynBad || !im.dyn) { out.why = 'no dynamic section'; return out; }
    for (var o = im.dyn.off; o + 16 <= im.dyn.off + im.dyn.size; o += 16) {
        var tag = buf.readUInt32LE(o + 4) === 0 ? buf.readUInt32LE(o) : null;
        if (tag === 0) break;
        if (tag !== null && buf.readUInt32LE(o + 12) === 0) d[tag] = buf.readUInt32LE(o + 8);
    }
    if (d[22] !== undefined || (d[30] & 4)) { out.why = 'text relocations'; return out; }   /* DT_TEXTREL, DF_TEXTREL */
    var symtab = d[6] !== undefined ? im.off(d[6]) : null, strtab = d[5] !== undefined ? im.off(d[5]) : null;
    function name(i) {
        if (!i || symtab === null || strtab === null || symtab + 24 * (i + 1) > buf.length) return null;
        var s = strtab + buf.readUInt32LE(symtab + 24 * i), end = buf.indexOf(0, s);
        return s < buf.length && end > s ? buf.toString('latin1', s, end) : null;
    }
    [[7, 8], [23, 2]].forEach(function (t) {                    /* DT_RELA/RELASZ, DT_JMPREL/PLTRELSZ */
        if (d[t[0]] === undefined) return;
        var at = im.off(d[t[0]]), n = d[t[1]] || 0;
        if (at === null || at + n > buf.length) { out.why = 'relocations not readable'; return; }
        for (var r = at; r + 24 <= at + n; r += 24) {
            out.relocs.push({ at: buf.readUInt32LE(r + 4) === 0 ? buf.readUInt32LE(r) : null, type: buf.readUInt32LE(r + 8),
                sym: name(buf.readUInt32LE(r + 12)), addend: buf.readUInt32LE(r + 20) === 0 ? buf.readUInt32LE(r + 16) : null });
        }
    });
    return out;
}

/* ---- the class ----------------------------------------------------------- */

/* Every address of `text` followed by a NUL. */
function strings(im, text) {
    var key = Buffer.from(text + '\0', 'latin1'), out = [];
    for (var i = im.buf.indexOf(key); i >= 0; i = im.buf.indexOf(key, i + 1)) { var va = im.va(i); if (va !== null) out.push(va); }
    return out;
}

/* The typeinfo whose name reads `text`: [va] (word 0 a libstdc++ typeinfo
 * class, word 1 the name). */
function typeinfos(im, dy, text) {
    var names = strings(im, text), out = [];
    dy.relocs.forEach(function (r) {
        if (r.type !== R_RELATIVE || names.indexOf(r.addend) < 0) return;
        var w0 = dy.byAt[r.at - 8];
        if (w0 && w0.type === R_64 && /^_ZTVN10__cxxabiv1\d+__(?:si_|vmi_)?class_type_infoE/.test(w0.sym || '')) out.push(r.at - 8);
    });
    return out;
}

/* The function at va as file offsets { off, end }, when va starts one. */
function fnAt(im, va) {
    var o = va === null ? null : im.off(va), f = o === null ? null : im.func(o);
    return f && f.off === o ? f : null;
}

/* Whether function f loads (rip-relative lea) one of the strings refs holds. */
function loads(refs, f) {
    return Object.keys(refs).some(function (k) { return refs[k].some(function (p) { return p >= f.off && p < f.end; }); });
}

/* f's calls whose rdi is `mov rdi,[reg+disp32]` just before: [{ to, disp }]. */
function forwards(im, f) {
    var buf = im.buf, out = [];
    im.calls(f.off, f.end).forEach(function (c) {
        for (var p = c.at - 7; p >= Math.max(f.off, c.at - NEAR_CALL); p--) {
            if ((buf[p] === 0x48 || buf[p] === 0x49) && buf[p + 1] === 0x8b && (buf[p + 2] & 0xf8) === 0xb8 && (buf[p + 2] & 7) !== 4) {
                out.push({ to: c.to, disp: buf.readInt32LE(p + 3) });
                return;
            }
        }
    });
    return out;
}

/* `cmp dword [reg+disp32],imm8` (83 /7) followed by a jcc of `cc` (0x77 ja,
 * 0x74 je; short or near) in f: [{ disp, imm }]. */
function stateTests(im, f, cc) {
    var buf = im.buf;
    return E.scan(buf, f.off, f.end, [0x83, null, null, null, null, null, null]).filter(function (q) {
        var j = q + 7;
        return (buf[q + 1] & 0xf8) === 0xb8 && (buf[q + 1] & 7) !== 4 && (buf[j] === cc || (buf[j] === 0x0f && buf[j + 1] === cc + 0x10));
    }).map(function (q) { return { disp: buf.readInt32LE(q + 2), imm: buf[q + 6] }; });
}

/* The PLT stub at `to` jumps through the GOT slot of symbol `sym`. */
function pltOf(im, dy, to, sym) {
    var buf = im.buf;
    if (buf[to] !== 0xff || buf[to + 1] !== 0x25) return false;
    var got = im.va(to + 6) + buf.readInt32LE(to + 2), r = dy.byAt[got];
    return !!r && r.type === R_JUMP_SLOT && r.sym === sym;
}

/* NmeAndroidAuto::Setup (f): the state it refuses Setup above, and the
 * pool it makes and fills. { state, idle, pool } or { err }. */
function setupOf(im, dy, f) {
    var buf = im.buf, st = stateTests(im, f, 0x77);
    if (st.length !== 1 && (on('setup-state') || !st.length)) return { err: 'Setup: ' + (st.length ? 'refuses on ' + st.length + ' fields' : 'refuses on no state field') };
    var made = [];
    im.calls(f.off, f.end).forEach(function (c) {
        var p = c.at - 7;
        if (p >= f.off && (buf[p] === 0x48 || buf[p] === 0x49) && buf[p + 1] === 0x8d && (buf[p + 2] & 0xf8) === 0xb8 && (buf[p + 2] & 7) !== 4 &&
            (pltOf(im, dy, c.to, CREATE_POOL) || !on('setup-pool'))) made.push({ at: c.at, disp: buf.readInt32LE(p + 3) });
    });
    if (made.length !== 1 && (on('setup-pool') || !made.length)) return { err: 'Setup: ' + (made.length ? 'makes ' + made.length + ' pools' : 'makes no setup pool with NmeCreatePool') };
    var m = made[0], d = m.disp, call = [0xff, 0x90, ADD_POOL, 0, 0, 0];
    var copies = E.scan(buf, m.at + 5, Math.min(f.end, m.at + 5 + NEAR_COPY), call), reads = E.scan(buf, m.at + 5, copies.length ? copies[0] : m.at + 5,
        [null, 0x8b, null, d & 0xff, (d >>> 8) & 0xff, (d >>> 16) & 0xff, d >>> 24]).filter(function (q) {
        return (buf[q] === 0x48 || buf[q] === 0x49) && (buf[q + 2] & 0xf8) === 0xb8 && (buf[q + 2] & 7) !== 4;
    });
    if (on('setup-copy') && (!copies.length || !reads.length)) return { err: 'Setup: the pool it makes is not given the pool it was handed (AddPool)' };
    return { state: st[0].disp, idle: st[0].imm, pool: d };
}

/* The read of each connection: { err } or {}. */
function readOf(im, dy) {
    var buf = im.buf, gotOf = {};
    dy.relocs.forEach(function (r) { if (r.type === R_GLOB_DAT && r.sym) gotOf[r.sym] = r.at; });
    function movs(sym) {   /* mov r64,[rip+GOT of sym]: their offsets */
        var g = gotOf[sym], out = [];
        if (g === undefined) return out;
        for (var p = buf.indexOf(0x8b, im.exec.off + 1); p >= 0 && p + 6 <= im.exec.end; p = buf.indexOf(0x8b, p + 1)) {
            if ((buf[p - 1] === 0x48 || buf[p - 1] === 0x4c) && (buf[p + 1] & 0xc7) === 0x05 && im.va(p + 6) + buf.readInt32LE(p + 2) === g) out.push(p - 1);
        }
        return out;
    }
    var rs = movs(RESOLUTION);
    if (!rs.length) return { err: 'read: AndroidAuto_Video_Resolution\'s name not read' };
    var f = im.func(rs[0]);
    if (!f) return { err: 'read: outside the function table' };
    if (on('read-once') && rs.some(function (p) { var g = im.func(p); return !g || g.off !== f.off; })) return { err: 'read: AndroidAuto_Video_Resolution\'s name read by several functions' };
    if (on('read-count') && !E.scan(buf, rs[0] + 7, Math.min(f.end, rs[0] + 7 + NEAR_COUNT), [0xff, 0x90, GET_COUNT, 0, 0, 0]).length)
        return { err: 'read: no GetItemCount right after AndroidAuto_Video_Resolution\'s name' };
    var missing = READ_KEYS.filter(function (k) { return !movs(k).some(function (p) { return p >= f.off && p < f.end; }); });
    if (on('read-keys') && missing.length) return { err: 'read: ' + missing[0].replace('NMEMETANAME_ANDROIDAUTO_VIDEO_', '') + ' not read with the resolution' };
    return {};
}

/* { elf, buildId, ok, reason, setup, bye, impl, pool, state, idle, active }.
 * opts.off: the CHECKS not to make. */
function locate(buf, opts) {
    off = {};
    ((opts && opts.off) || []).forEach(function (c) { if (CHECKS.indexOf(c) < 0) throw new Error('no check ' + c); off[c] = true; });
    var elf = E.parseElf(buf), out = { elf: !!elf.load, buildId: null, ok: false };
    if (!elf.load) { out.reason = elf.reason; return out; }
    out.buildId = E.noteBuildId(buf, elf.notes);
    var r = find(new E.Image(buf, elf));
    if (r.ok === false) { out.reason = r.reason; return out; }
    Object.keys(r).forEach(function (k) { out[k] = r[k]; });
    out.ok = true;
    return out;
}

function find(im) {
    var buf = im.buf, dy = dynamic(im);
    if (dy.why && (on('reloc') || dy.why !== 'text relocations')) return fail(dy.why);
    if (!im.starts.length) return fail('no function table');
    dy.byAt = {};
    dy.relocs.forEach(function (r) { if (r.at !== null) dy.byAt[r.at] = r; });
    /* the class, its interface and its vtable */
    var tis = typeinfos(im, dy, CLASS);
    if (tis.length !== 1 && (on('class-once') || !tis.length)) return fail('class: CinemoAndroidAuto\'s typeinfo ' + (tis.length ? 'found ' + tis.length + ' times' : 'not found'));
    var ti = tis[0], ifaces = typeinfos(im, dy, IFACE), b0 = dy.byAt[ti + 24], tio = im.off(ti);
    if (on('class-iface') && !(tio !== null && dy.byAt[ti].sym.indexOf('vmi_') >= 0 && b0 && b0.type === R_RELATIVE && ifaces.indexOf(b0.addend) >= 0 &&
        buf.readUInt32LE(tio + 32) === 2 && buf.readUInt32LE(tio + 36) === 0))
        return fail('class: ICinemoAndroidAuto is not CinemoAndroidAuto\'s public base at offset 0');
    var vts = dy.relocs.filter(function (r) {
        var o = r.at === null ? null : im.off(r.at - 8);
        return r.type === R_RELATIVE && r.addend === ti && o !== null && !dy.byAt[r.at - 8] && buf.readUInt32LE(o) === 0 && buf.readUInt32LE(o + 4) === 0;
    }).map(function (r) { return r.at + 8; });
    if (vts.length !== 1 && (on('vtable-once') || !vts.length)) return fail('class: CinemoAndroidAuto\'s vtable ' + (vts.length ? 'found ' + vts.length + ' times' : 'not found'));
    /* each slot a relocation: a function of this library (RELATIVE; null
     * when it starts none) or another's (by symbol: null) */
    var vt = vts[0], slots = [];
    for (var s = 0; s < 256; s++) {
        var w = dy.byAt[vt + 8 * s];
        if (!w || (w.type !== R_RELATIVE && w.type !== R_64)) break;
        slots.push(w.type === R_RELATIVE ? fnAt(im, w.addend) : null);
    }
    /* Setup and DisconnectSession: the slot logging each name, and the
     * function it forwards to with the object's NmeAndroidAuto */
    var setupRefs = E.leaRefs(im, strings(im, SETUP_NAME).map(function (v) { return im.off(v); })),
        byeRefs = E.leaRefs(im, strings(im, BYE_NAME).map(function (v) { return im.off(v); }));
    function slotOf(refs, check, label) {
        var hits = [];
        slots.forEach(function (f, i) { if (f && loads(refs, f)) hits.push(i); });
        if (hits.length !== 1 && (on(check) || !hits.length)) return { err: label + ': ' + (hits.length ? hits.length + ' slots log its name' : 'no slot logs its name') };
        return { slot: hits[0] };
    }
    function forward(slot, refs, check, label) {
        var fs = forwards(im, slots[slot]).filter(function (x) { var g = im.func(x.to); return g && g.off === x.to && loads(refs, g); });
        if (fs.length !== 1 && (on(check) || !fs.length)) return { err: label + ': ' + (fs.length ? 'forwards ' + fs.length + ' times' : 'forwards to nothing logging its name') };
        return { fn: im.func(fs[0].to), impl: fs[0].disp };
    }
    var su = slotOf(setupRefs, 'setup-slot', 'Setup'), by = slotOf(byeRefs, 'bye-slot', 'DisconnectSession');
    if (su.err || by.err) return fail(su.err || by.err);
    if (su.slot === by.slot) return fail('Setup and DisconnectSession: one slot');
    var sf = forward(su.slot, setupRefs, 'setup-forward', 'Setup'), bf = forward(by.slot, byeRefs, 'bye-forward', 'DisconnectSession');
    if (sf.err || bf.err) return fail(sf.err || bf.err);
    if (on('same-impl') && sf.impl !== bf.impl) return fail('Setup and DisconnectSession forward from other fields (0x' + sf.impl.toString(16) + ', 0x' + bf.impl.toString(16) + ')');
    var so = setupOf(im, dy, sf.fn);
    if (so.err) return fail(so.err);
    var act = stateTests(im, bf.fn, 0x74).filter(function (t) { return t.disp === so.state || !on('bye-state'); });
    if (act.length !== 1) return fail('DisconnectSession: ' + (act.length ? 'tests the state ' + act.length + ' times' : 'does not test the state Setup does'));
    if (act[0].imm <= so.idle) return fail('DisconnectSession: a session\'s state is one Setup allows');
    var rd = readOf(im, dy);
    if (rd.err) return fail(rd.err);
    if (sf.impl <= 0 || sf.impl > 0xfff8 || (sf.impl & 7) || so.pool <= 0 || so.pool > 0xfff8 || (so.pool & 7) || so.state <= 0 || so.state > 0xfffc || (so.state & 3))
        return fail('offsets out of range');
    return { setup: su.slot, bye: by.slot, impl: sf.impl, pool: so.pool, state: so.state, idle: so.idle, active: act[0].imm };
}

/* the dynamic section and RTTI reading cinemo_cp_locate.js shares */
module.exports = { locate: locate, CHECKS: CHECKS, rtti: { dynamic: dynamic, typeinfos: typeinfos, strings: strings, fnAt: fnAt, loads: loads } };
