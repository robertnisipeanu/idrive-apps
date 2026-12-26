// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
/* carplay_locate.js — finds the seven carplay-patch edit sites (PATCH.md) in a
 * carplay build by code and data structure. Each site has to be found exactly
 * once and pass its semantic checks; otherwise that edit carries ok:false and
 * a short reason naming what was not found. File offsets and virtual
 * addresses are converted through the ELF program headers, and function
 * bounds come from the .eh_frame_hdr search table. The variant, self-start and
 * resolution sites are found from the functions that load their own name
 * strings, the map URL sites from the cluster display's builder and the log
 * path the variant edit disables, the ShowUI URL sites from requestStream's
 * ShowUI call and its result check, the max FPS site from the constant the
 * display builders hand the display configuration, and a site a dynamic
 * relocation would rewrite at load is refused.
 * It only reads the buffer.
 *
 * Node 8 on the unit, no dependencies.
 */
'use strict';

var X86 = require('./x86_flow.js');
var E = require('./elf.js');
var parseElf = E.parseElf, Image = E.Image, buildId = E.noteBuildId, scan = E.scan, namedString = E.namedString;
var leaRefs = E.leaRefs, funcOfString = E.funcOfString, relocated = E.relocated, hex32 = E.hex32, version = E.version;
var linear = E.linear, SWITCH = E.SWITCH, switchSlots = E.switchSlots, any = E.any, stringAt = E.stringAt, parseRelocs = E.parseRelocs;

var SINK_STOCK = 'avb://media_transport.avb_streaming.15?mime_type=video/H264';
var SINK_NEXT = 'mCarPlay->GetDisplaySource(';
var REDIRECT = /^(file|udp|tcp):\/\/[^\0]+$/;
var IC_HIGH = 0, IC_MID = 1, OTHER = 2, NOT_ACTIVE = 3, SLOT = 7;
/* A function's own name string is loaded by its logging prologue, within
 * ENTRY bytes of its start; functions of one source file lie within NEAR. */
var ENTRY = 0x60, NEAR = 0x10000;

/* ---- Edit 1: the KI_KOMBI_VARIANT converter switch ---------------------- */

/* The converter is the function loading its own name string
 * (`bool …codingToInternal(const …eKI_KOMBI_VARIANT&, …KombiVariant::Values&)`),
 * and its switch is the one in it. A switch elsewhere that decodes to the
 * same mapping is another copy of the converter, which the edit would leave
 * unpatched: refused. */
function locateVariant(im, str, refs) {
    if (!im.starts.length) return { ok: false, reason: 'variant: no function table' };
    var conv = funcOfString(im, refs, str.conv, NAMES.conv[2]);
    if (conv.err) return { ok: false, reason: conv.err };
    var inside = [], outside = 0;
    scan(im.buf, im.exec.off, im.exec.end, SWITCH).forEach(function (m) {
        var d = decodeSwitch(im, m);
        if (m >= conv.off && m < conv.end) inside.push(d);
        else if (d.ok) outside++;
    });
    if (outside) return { ok: false, reason: 'variant: converter switch also outside codingToInternal' };
    var good = inside.filter(function (t) { return t.ok; });
    if (good.length === 1) return good[0];
    if (good.length > 1) return { ok: false, reason: 'variant: converter switch found ' + good.length + ' times' };
    /* None decodes: a table large enough for the variant values is the
     * converter's, and its reason says what is wrong with it. */
    var sized = inside.filter(function (t) { return !t.small; });
    return sized.length === 1 ? sized[0] : { ok: false, reason: 'variant: converter switch not found' };
}

/* The switch at `m`: raw 9 -> IC_HIGH, 10 -> IC_MID, 0 -> NOT_ACTIVE, every
 * other raw value -> OTHER through one shared table value, and slot 7 that
 * OTHER value (stock) or slot 9's or 10's (patched). */
function decodeSwitch(im, m) {
    var sw = switchSlots(im, m, 'variant');
    if (sw.reason) return { ok: false, small: sw.small, reason: sw.reason };
    var n = sw.n, table = sw.table, vals = sw.vals, kinds = sw.kinds;
    if (kinds[9] !== IC_HIGH) return { ok: false, reason: 'variant: slot 9 is not IC_HIGH' };
    if (kinds[10] !== IC_MID) return { ok: false, reason: 'variant: slot 10 is not IC_MID' };
    if (kinds[0] !== NOT_ACTIVE) return { ok: false, reason: 'variant: slot 0 is not NOT_ACTIVE' };
    var other = null;
    for (var k = 1; k < n; k++) {
        if (k === 9 || k === 10 || k === SLOT) continue;
        if (kinds[k] !== OTHER) return { ok: false, reason: 'variant: slot ' + k + ' is not OTHER' };
        if (other !== null && vals[k] !== other) return { ok: false, reason: 'variant: OTHER slots differ' };
        other = vals[k];
    }
    if ([other, vals[9], vals[10]].indexOf(vals[SLOT]) < 0) return { ok: false, reason: 'variant: slot 7 not OTHER/IC_HIGH/IC_MID' };
    return { ok: true, table: table, slots: n, slot: table + SLOT * 4, original: other, high: vals[9], mid: vals[10] };
}

/* ---- Edit 2: the second-stream sink URL --------------------------------- */

/* The URL is its own string, followed after a NUL run by the string
 * `mCarPlay->GetDisplaySource( …`: the stock URL, or a redirect NUL-padded to
 * the stock URL's length. The slot ends at least one NUL and at most 16
 * alignment NULs before that string. */
function locateSink(buf) {
    var found = [], next = Buffer.from(SINK_NEXT, 'latin1'), len = SINK_STOCK.length;
    for (var i = buf.indexOf(next); i >= 0; i = buf.indexOf(next, i + 1)) {
        var e = i, s;
        while (e > 0 && buf[e - 1] === 0) e--;
        for (s = e; s > 0 && buf[s - 1] !== 0; s--);
        var url = buf.toString('latin1', s, e);
        if (s > 0 && i - s > len && i - s <= len + 16 && (url === SINK_STOCK || (REDIRECT.test(url) && url.length <= len))) found.push(s);
    }
    if (found.length === 0) return { ok: false, reason: 'sink: URL slot not found' };
    if (found.length > 1) return { ok: false, reason: 'sink: URL slot found ' + found.length + ' times' };
    return { ok: true, offset: found[0], len: len };
}

/* The slot is the string one `lea` loads; nothing loads a string inside it (a
 * merged string a rewrite would change). `refs` holds the slot's offsets. */
function sinkRefs(s, refs) {
    if (!s.ok) return s;
    function loads(o) { return (refs[o] || []).length; }
    if (loads(s.offset) !== 1) return { ok: false, reason: 'sink: URL slot loaded ' + loads(s.offset) + ' times (want 1)' };
    for (var i = 1; i < s.len; i++) if (loads(s.offset + i)) return { ok: false, reason: 'sink: another string inside the URL slot' };
    return s;
}

/* ---- Edit 3: the self-start call retarget ------------------------------- */

var NAMES = {
    conv: ['codingToInternal(const CodingKOMBI_HUD::eKI_KOMBI_VARIANT&',
        /^bool (?:\w+::)*codingToInternal\(const (?:\w+::)*eKI_KOMBI_VARIANT&, (?:\w+::)*KombiVariant::Values&\)$/, 'variant: codingToInternal'],
    ss: ['AlternateDisplays::setStreamStatus(', /^void (?:\w+::)*AlternateDisplays::setStreamStatus\(/, 'self-start: setStreamStatus'],
    osu: ['AlternateDisplays::onSuggestUi()', /^void (?:\w+::)*AlternateDisplays::onSuggestUi\(\)$/, 'self-start: onSuggestUi'],
    rs: ['AlternateDisplays::requestStream()', /^void (?:\w+::)*AlternateDisplays::requestStream\(\)$/, 'self-start: requestStream'],
    showUi: ['mCinemoCarPlay->ShowUI(', /^mCinemoCarPlay->ShowUI\(/, 'self-start: ShowUI'],
    keyframe: ['mCinemoCarPlay->ForceKeyframe(', /^mCinemoCarPlay->ForceKeyframe\(/, 'self-start: ForceKeyframe'],
    ctor: ['ICSafeAreaProvider::ICSafeAreaProvider(', /^(?:\w+::)*ICSafeAreaProvider::ICSafeAreaProvider\(const (?:\w+::)*KombiVariant::Values&\)$/, 'resolution: ICSafeAreaProvider'],
    setShowUi: ['AlternateDisplays::setShowUiUrl(', /^void (?:\w+::)*AlternateDisplays::setShowUiUrl\(\)$/, 'ShowUI URL: setShowUiUrl'],
    /* a build that reads the cluster geometry and URLs from carplay.conf */
    ctorConf: ['ICSafeAreaProvider::ICSafeAreaProvider(', /^(?:\w+::)*ICSafeAreaProvider::ICSafeAreaProvider\(const (?:\w+::)*KombiVariant::Values&, (?:\w+::)*IConfigurationManager::Ptr\)$/,
        'resolution: ICSafeAreaProvider'],
    store: ['ICSafeAreaProvider::storeICParameters()', /^void (?:\w+::)*ICSafeAreaProvider::storeICParameters\(\)$/, 'resolution: storeICParameters'],
    confPath: ['/etc/carplay.conf', /^\/etc\/carplay\.conf$/, 'resolution: /etc/carplay.conf'],
    avbBase: ['avb://media_transport.avb_streaming.15', /^avb:\/\/media_transport\.avb_streaming\.15$/, 'sink: AVB stream 15 base URL'],
};

/* The function loading `str` at its entry (its logging prologue): an inlined
 * copy or a split-off part loads it deeper. */
function entryFunc(im, refs, str, label) {
    var f = funcOfString(im, refs, str, label);
    if (f.err) return f;
    return refs[str.off].some(function (p) { return p - f.off < ENTRY; }) ? f : { err: label + ' name not loaded at the function entry' };
}

/* setStreamStatus, requestStream and onSuggestUi by their own function-name
 * strings, each loaded at its function's entry, the three within NEAR of each
 * other. requestStream must reference the ShowUI and ForceKeyframe checks,
 * call setStreamStatus, and be called directly from outside onSuggestUi (a
 * function in its own right, not a callback that inlined it). The site is
 * onSuggestUi's one call to either, with AVAILABLE (1) stored as its argument
 * just before it. */
function locateSelfstart(im, str, refs) {
    if (!im.starts.length) return { ok: false, reason: 'self-start: no function table' };
    var ss = entryFunc(im, refs, str.ss, NAMES.ss[2]);
    var rs = entryFunc(im, refs, str.rs, NAMES.rs[2]);
    var osu = entryFunc(im, refs, str.osu, NAMES.osu[2]);
    var err = ss.err || rs.err || osu.err || str.showUi.err || str.keyframe.err;
    if (err) return { ok: false, reason: err };
    if (Math.max(ss.off, rs.off, osu.off) - Math.min(ss.off, rs.off, osu.off) > NEAR)
        return { ok: false, reason: 'self-start: AlternateDisplays functions far apart' };
    if (!im.callers(rs.off).some(function (p) { return p < osu.off || p >= osu.end; }))
        return { ok: false, reason: 'self-start: requestStream not called directly' };
    function inRs(o) { return refs[o].some(function (p) { return p >= rs.off && p < rs.end; }); }
    if (!inRs(str.showUi.off) || !inRs(str.keyframe.off)) return { ok: false, reason: 'self-start: requestStream lacks ShowUI/keyframe' };
    if (!im.calls(rs.off, rs.end).some(function (c) { return c.to === ss.off; }))
        return { ok: false, reason: 'self-start: requestStream lacks setStreamStatus' };
    var sites = im.calls(osu.off, osu.end).filter(function (c) { return c.to === ss.off || c.to === rs.off; });
    if (sites.length !== 1) return { ok: false, reason: 'self-start: onSuggestUi call ' + (sites.length ? 'found ' + sites.length + ' times' : 'not found') };
    var at = sites[0].at;
    /* mov dword [rsp+disp8],1 */
    if (!scan(im.buf, Math.max(osu.off, at - 24), at, [0xc7, 0x44, 0x24, null, 0x01, 0x00, 0x00, 0x00]).length)
        return { ok: false, reason: 'self-start: call has no AVAILABLE argument' };
    var next = im.va(at + 5);
    var original = 'e8' + hex32(im.va(ss.off) - next), patched = 'e8' + hex32(im.va(rs.off) - next);
    return {
        ok: true, offset: at, setStreamStatus: ss.off, requestStream: rs.off, onSuggestUi: osu.off,
        original: original, patched: patched, sites: [['selfstart', at, original, patched]]
    };
}

/* ---- Edit 3 on a build that reads carplay.conf ------------------------- */

/* No site: the cluster's HMI asks for the stream (NavController forwards
 * DidUi's requestStream with the size the IC box gives its map) and reports
 * its decoder, as on BMW's own IC-box cars, once Edit 1 makes carplay
 * offer the display (PATCH.md "carplay.conf"). */
var CLUSTER_START = { ok: true, config: true, sites: [] };

/* ---- Edits 2 and 4 on a build that reads carplay.conf ------------------- */

/* The cluster geometry comes from carplay.conf: the ICSafeAreaProvider
 * constructor `(const …KombiVariant::Values&, …IConfigurationManager::Ptr)`,
 * the function loading its name, calls storeICParameters (the function
 * loading its name), and /etc/carplay.conf is its own string, loaded.
 * Nothing is edited: carplay advertises carplay.conf's IC_HIGH display and
 * takes the size and layout the cluster asks for (requestStream,
 * resizeStream). */
function locateConfigRes(im, str, refs) {
    if (!im.starts.length) return { ok: false, reason: 'resolution: no function table' };
    var ctor = funcOfString(im, refs, str.ctorConf, NAMES.ctorConf[2]), store = funcOfString(im, refs, str.store, NAMES.store[2]);
    var err = ctor.err || store.err || str.confPath.err;
    if (err) return { ok: false, reason: err };
    if (!im.calls(ctor.off, ctor.end).some(function (c) { return c.to === store.off; })) return { ok: false, reason: 'resolution: ICSafeAreaProvider does not call storeICParameters' };
    if (!(refs[str.confPath.off] || []).length) return { ok: false, reason: 'resolution: /etc/carplay.conf not referenced' };
    return { ok: true, config: true, ctor: ctor.off, store: store.off };
}

/* The second stream goes to AVB stream 15, its URL built from the base
 * `avb://media_transport.avb_streaming.15` (its own string, loaded) and
 * carplay.conf's AVB_URL_OPTIONS. Nothing to edit: the render joins that
 * stream. */
function locateConfigSink(str, refs) {
    if (str.avbBase.err) return { ok: false, reason: str.avbBase.err };
    if (!(refs[str.avbBase.off] || []).length) return { ok: false, reason: 'sink: AVB stream 15 base URL not referenced' };
    return { ok: true, config: true, offset: str.avbBase.off, len: 0 };
}

/* ---- Edit 4: the IC_HIGH geometry builder ------------------------------- */

/* mov [rdi+0x10],rdx (the mm pair, loaded earlier by movabs rdx) ;
 * movabs rax,px ; mov [rdi+8],rax ; mov [rdi+0x18],rax ;
 * movabs rax,safe1 ; mov [rdi+0x20],rax ; movabs rax,safe2 ; mov [rdi+0x28],rax */
var STORES = [0x48, 0x89, 0x57, 0x10, 0x48, 0xb8].concat(any(8))
    .concat([0x48, 0x89, 0x47, 0x08, 0x48, 0x89, 0x47, 0x18, 0x48, 0xb8]).concat(any(8))
    .concat([0x48, 0x89, 0x47, 0x20, 0x48, 0xb8]).concat(any(8))
    .concat([0x48, 0x89, 0x47, 0x28]);

/* A geometry builder at `f`: a short function opening with `movabs rdx` (the
 * mm pair) and holding the stores once; its four immediates' offsets, or
 * null. */
function builder(im, f) {
    var fn = im.func(f), buf = im.buf;
    if (!fn || fn.off !== f || fn.end - fn.off > 0x80 || buf[f] !== 0x48 || buf[f + 1] !== 0xba) return null;
    var st = scan(buf, f, fn.end, STORES);
    return st.length === 1 && st[0] > f + 10 ? { builder: f, mm: f + 2, px: st[0] + 6, safe1: st[0] + 24, safe2: st[0] + 38 } : null;
}

/* The getters the builders' fields are read through: the small functions a
 * caller of the constructor calls after it, each reading one field of
 * `this` (mov rax,[rdi+d8] / mov eax,[rdi+d8] / movzx eax,word [rdi+d8]).
 * The edit writes pixel size (+0x18), view x,y (+0x20, +0x22), safe width
 * and height (+0x24) and safe x,y (+0x2c, +0x2e): the getters some caller
 * calls must read each of those, other fields besides, so the immediates
 * mean what the edit writes. */
var FIELDS = ['q18', 'w20', 'w22', 'q24', 'w2c', 'w2e'];
function fieldRead(im, f) {
    var fn = im.func(f), buf = im.buf, found = [];
    if (!fn || fn.off !== f || fn.end - fn.off > 0x40) return null;
    for (var p = f; p + 4 <= fn.end; p++) {
        if (buf[p] === 0x48 && buf[p + 1] === 0x8b && buf[p + 2] === 0x47) found.push('q' + buf[p + 3].toString(16));
        else if (buf[p] === 0x0f && buf[p + 1] === 0xb7 && buf[p + 2] === 0x47) found.push('w' + buf[p + 3].toString(16));
        else if (buf[p] === 0x8b && buf[p + 1] === 0x47 && buf[p - 1] !== 0x48) found.push('d' + buf[p + 2].toString(16));
    }
    return found.length === 1 ? found[0] : null;
}
/* The functions that call the constructor and then read the fields: { off,
 * end } each, once. */
function layoutReaders(im, ctor) {
    var out = [];
    im.callers(ctor.off).forEach(function (at) {
        var fn = im.func(at);
        if (!fn || out.some(function (f) { return f.off === fn.off; })) return;
        var got = im.calls(at + 5, Math.min(fn.end, at + 0x100)).map(function (c) { return fieldRead(im, c.to); })
            .filter(function (r) { return r; });
        if (FIELDS.every(function (f) { return got.indexOf(f) >= 0; })) out.push(fn);
    });
    return out;
}

/* The variant check called at `c`: 'high' for `[rdi] == IC_HIGH`, 'mid' for
 * `[rdi] == IC_MID`, small functions doing mov eax,[rdi] ; test eax,eax ;
 * sete al (or cmp dword [rdi],0 ; sete al) and cmp dword [rdi],1 ; sete al. */
function checkKind(im, to) {
    var fn = im.func(to), buf = im.buf;
    if (!fn || fn.off !== to || fn.end - fn.off > 128) return null;
    if (scan(buf, fn.off, fn.end, [0x8b, 0x07, 0x85, 0xc0, 0x0f, 0x94, 0xc0]).length ||
        scan(buf, fn.off, fn.end, [0x83, 0x3f, 0x00, 0x0f, 0x94, 0xc0]).length) return 'high';
    if (scan(buf, fn.off, fn.end, [0x83, 0x3f, 0x01, 0x0f, 0x94, 0xc0]).length) return 'mid';
    return null;
}

/* The start of the code run when the bool returned by the call at `at` is
 * true: test al,al within 8 bytes, then je (true falls through) or jne (true
 * jumps). */
function trueBranch(im, at, end) {
    var buf = im.buf, t = at + 5, j;
    while (t < Math.min(at + 13, end) && !(buf[t] === 0x84 && buf[t + 1] === 0xc0)) t++;
    if (buf[t] !== 0x84 || buf[t + 1] !== 0xc0) return null;
    j = t + 2;
    if (buf[j] === 0x74) return j + 2;
    if (buf[j] === 0x75) return j + 2 + buf.readInt8(j + 1);
    if (buf[j] === 0x0f && buf[j + 1] === 0x84) return j + 6;
    if (buf[j] === 0x0f && buf[j + 1] === 0x85) return im.rel(j + 2, j + 6);
    return null;
}

/* The ICSafeAreaProvider constructor `(const KombiVariant::Values&)` calls
 * two geometry builders within NEAR of it: the IC_HIGH one on the true branch
 * of its one call to the `variant == IC_HIGH` check, the IC_MID one on the
 * true branch of its one call to the `variant == IC_MID` check. A caller of
 * the constructor reads the fields the edit writes through their getters. */
function locateRes(im, str, refs) {
    if (!im.starts.length) return { ok: false, reason: 'resolution: no function table' };
    var ctor = funcOfString(im, refs, str.ctor, NAMES.ctor[2]);
    if (ctor.err) return { ok: false, reason: ctor.err };
    var calls = im.calls(ctor.off, ctor.end), builders = {}, checks = { high: [], mid: [] };
    calls.forEach(function (c) {
        if (builders[c.to] === undefined) builders[c.to] = builder(im, c.to);
        var k = checkKind(im, c.to);
        if (k) checks[k].push(c);
    });
    var found = Object.keys(builders).filter(function (k) { return builders[k]; });
    if (found.length !== 2) return { ok: false, reason: 'resolution: ' + found.length + ' geometry builders (want 2)' };
    function branchBuilder(kind) {
        if (checks[kind].length !== 1) return { err: 'resolution: IC_' + kind.toUpperCase() + ' check ' + (checks[kind].length ? 'called ' + checks[kind].length + ' times' : 'not found') };
        var branch = trueBranch(im, checks[kind][0].at, ctor.end);
        var c = calls.filter(function (x) { return branch !== null && x.at >= branch && x.at < branch + 16 && builders[x.to]; })[0];
        return c ? { to: c.to } : { err: 'resolution: IC_' + kind.toUpperCase() + ' builder not found' };
    }
    var high = branchBuilder('high'), mid = branchBuilder('mid');
    if (high.err || mid.err) return { ok: false, reason: high.err || mid.err };
    if (high.to === mid.to) return { ok: false, reason: 'resolution: IC_HIGH and IC_MID share a builder' };
    if (Math.abs(high.to - ctor.off) > NEAR || Math.abs(mid.to - ctor.off) > NEAR) return { ok: false, reason: 'resolution: builders far from the constructor' };
    var readers = layoutReaders(im, ctor);
    if (!readers.length) return { ok: false, reason: 'resolution: geometry getters not found' };
    var b = builders[high.to];
    return { ok: true, builder: high.to, mm: b.mm, px: b.px, safe1: b.safe1, safe2: b.safe2, readers: readers };
}

/* ---- Edit 5: the cluster display's initial URL ------------------------- */

/* The URL the edit gives the cluster display, and the log string whose bytes
 * hold it: patched, a shorter log text, its NUL, then the URL. FORMS are the
 * patched forms: `current`, which this version writes, and `eta`, the URL
 * with `?showETA=yes` that releases 0.10.2-0.10.3 wrote, which this version
 * recognises and replaces. */
var MAP_URL = 'maps:/car/instrumentcluster/map';
var SPARE_LOG = 'Head-Unit does not support Alternate Displays feature.';
var SPARE_LEN = SPARE_LOG.length + 1;
var SPARE_STOCK = Buffer.from(SPARE_LOG + '\0', 'latin1');
function spareForm(name, text, url) {
    if (text.length + 1 + url.length + 1 > SPARE_LEN) throw new Error('map URL longer than its spare string');
    var bytes = Buffer.alloc(SPARE_LEN);
    bytes.write(text + '\0' + url + '\0', 'latin1');
    return { name: name, url: url, at: text.length + 1, bytes: bytes };
}
var FORMS = [spareForm('current', 'Head-Unit: no AltDisp.', MAP_URL), spareForm('eta', 'No AltDisp', MAP_URL + '?showETA=yes')];
/* The alternate-display gate: a small function returning `variant <= 1`
 * (IC_HIGH or IC_MID): cmp esi|edi,1 ; setbe al. */
var GATE = [[0x83, 0xfe, 0x01, 0x0f, 0x96, 0xc0], [0x83, 0xff, 0x01, 0x0f, 0x96, 0xc0]];
/* A global std::string built in a static initializer: lea rsi,[rip+S] ;
 * lea rdi,[rip+G] ; call. */
var STRING_INIT = [0x48, 0x8d, 0x35].concat(any(4)).concat([0x48, 0x8d, 0x3d]).concat(any(4)).concat([0xe8]);

/* The rip-relative target address of the lea whose 4-byte displacement is
 * at `pos` and whose next instruction is at `next`. */
function leaVa(im, pos, next) { var va = im.va(next); return va === null ? null : (va + im.buf.readInt32LE(pos)) >>> 0; }

/* The spare string: the stock log string or one of its patched forms, as
 * its own string (a NUL before it), found once. { off } or { err }. */
function spareString(buf) {
    var found = [];
    [SPARE_STOCK].concat(FORMS.map(function (f) { return f.bytes; })).forEach(function (want) {
        for (var i = buf.indexOf(want); i >= 0; i = buf.indexOf(want, i + 1)) if (i > 0 && buf[i - 1] === 0) found.push(i);
    });
    if (found.length === 1) return { off: found[0] };
    return { err: 'map URL: log string ' + (found.length ? 'found ' + found.length + ' times' : 'not found') };
}

function isNop(buf, p) {
    var q = p;
    while (buf[q] === 0x66 || buf[q] === 0x2e) q++;
    return buf[q] === 0x90 || (buf[q] === 0x0f && buf[q + 1] === 0x1f);
}

/* The start of the code a call's bool result skips to when false: from the
 * call, its result followed through `mov r32,r32` copies and calls that
 * keep the register (callee-saved), straight to `test r8,r8 ; je`. */
function falseBranch(buf, ins, k) {
    var held = [0], CALLER_SAVED = [0, 1, 2, 6, 7, 8, 9, 10, 11];
    for (var j = k + 1; j < ins.length && ins[j].at < ins[k].at + 0x40; j++) {
        var x = ins[j], p = x.at, rex = (buf[p] & 0xf0) === 0x40 ? buf[p++] : 0, m = buf[p + 1];
        if (buf[p] === 0x84 && (m >> 6) === 3 && ((m >> 3) & 7 | (rex & 4) << 1) === ((m & 7) | (rex & 1) << 3) && held.indexOf((m & 7) | (rex & 1) << 3) >= 0) {
            var je = ins[j + 1];
            return je && je.i.kind === 'jcc' && (buf[je.at] === 0x74 || (buf[je.at] === 0x0f && buf[je.at + 1] === 0x84)) ? { je: je.at, to: je.i.to } : null;
        }
        if (buf[p] === 0x89 && (m >> 6) === 3 && held.indexOf((m >> 3) & 7 | (rex & 4) << 1) >= 0) { held.push((m & 7) | (rex & 1) << 3); continue; }
        if (x.i.kind === 'call' || x.i.kind === 'icall') { held = held.filter(function (r) { return CALLER_SAVED.indexOf(r) < 0; }); continue; }
        if (x.i.kind === 'jcc' && x.i.to > x.at && x.i.to < x.at + 0x20) continue;   /* a short skip forward, e.g. over a release */
        if (x.i.kind !== 'op') return null;
        held = held.filter(function (r) { return x.i.w.indexOf(r) < 0; });
        if (!held.length) return null;
    }
    return null;
}

/* The spare string's one reader, the lea at `at`: a log block reached only
 * when the alternate-display gate says no, which the variant edit keeps
 * from running. Its function decodes in a row; one call there to the gate
 * (a small function doing `variant <= 1`) is followed by `test ; je` to the
 * block; the block runs straight (no branch) to the lea; no other branch in
 * the function, and none branchesInto finds, lands in it; and the code
 * before it does not fall into it. Why not, or null. */
function logPathWhyNot(im, at) {
    var buf = im.buf, fn = im.func(at);
    if (!fn) return 'log string read outside the function table';
    var ins = linear(buf, fn.off, fn.end);
    if (!ins) return 'log function not decoded';
    var gates = {}, blocks = [];
    ins.forEach(function (x, k) {
        if (x.i.kind !== 'call') return;
        if (gates[x.i.to] === undefined) {
            var g = im.func(x.i.to);
            gates[x.i.to] = !!g && g.off === x.i.to && g.end - g.off <= 0x40 && GATE.some(function (pat) { return scan(buf, g.off, g.end, pat).length > 0; });
        }
        var fb = gates[x.i.to] && falseBranch(buf, ins, k);
        if (fb && fb.to <= at && at - fb.to < 0x40) blocks.push(fb);
    });
    if (blocks.length !== 1) return 'log ' + (blocks.length ? 'reached from ' + blocks.length + ' gate checks' : 'not on the alternate-display gate\'s false branch');
    var b = blocks[0], k0 = -1;
    for (var k = 0; k < ins.length; k++) if (ins[k].at === b.to) { k0 = k; break; }
    if (k0 < 0) return 'log block not at an instruction';
    for (k = k0; k < ins.length && ins[k].at < at; k++) if (ins[k].i.kind !== 'op' && ins[k].i.kind !== 'call') return 'log block branches before the log';
    if (k >= ins.length || ins[k].at !== at) return 'log string load not at an instruction';
    for (k = k0 - 1; k >= 0 && isNop(buf, ins[k].at); k--);
    if (k >= 0 && ins[k].i.kind !== 'jmp' && ins[k].i.kind !== 'exit') return 'log block entered by falling through';
    if (ins.some(function (x) { return (x.i.kind === 'jmp' || x.i.kind === 'jcc') && x.at !== b.je && x.i.to >= b.to && x.i.to <= at; }))
        return 'log block entered by another branch';
    if (im.branchesInto(b.to, at, false).some(function (x) { return x.at !== b.je; })) return 'log block entered from elsewhere';
    return null;
}

/* The global std::string a STRING_INIT at `m` builds, `d` bytes (a `mov
 * rdx,r64`) between its leas: [va of G, { at, ctor (the call's target), src
 * (S's offset or null), reg (the call `lea rsi,[rip+G] ; call` makes within
 * 0x20 bytes after it, or null) }], or null. */
function stringInit(im, m, d) {
    var buf = im.buf, g = leaVa(im, m + d + 10, m + d + 14), src = leaVa(im, m + 3, m + 7), reg = null, end = m + d + 19;
    if (g === null) return null;
    scan(buf, end, Math.min(end + 0x20, im.exec.end), [0x48, 0x8d, 0x35]).some(function (q) {
        if (leaVa(im, q + 3, q + 7) !== g) return false;
        var c = im.calls(q + 7, Math.min(q + 7 + 0x10, im.exec.end))[0];
        reg = c ? c.to : null;
        return true;
    });
    return [g, { at: m, ctor: im.rel(end - 4, end), src: src === null ? null : im.off(src), reg: reg }];
}

/* The STRING_INIT matches: { va of G: [stringInit's entry] }. */
function stringInits(im) {
    var out = {};
    scan(im.buf, im.exec.off, im.exec.end, STRING_INIT).forEach(function (m) {
        var e = stringInit(im, m, 0);
        if (e) (out[e[0]] = out[e[0]] || []).push(e[1]);
    });
    return out;
}

/* The STRING_INIT at `m`, the lea of its source string, with or without the
 * allocator argument set between its leas (mov rdx,r64): stringInit's
 * result, or null. */
function stringInitAt(im, m) {
    var buf = im.buf;
    if (buf[m] !== 0x48 || buf[m + 1] !== 0x8d || buf[m + 2] !== 0x35) return null;
    for (var d = 0; d <= 3; d += 3) {
        if (d && ((buf[m + 7] & 0xfb) !== 0x48 || buf[m + 8] !== 0x89 || (buf[m + 9] & 0xc7) !== 0xc2)) continue;
        if (buf[m + d + 7] === 0x48 && buf[m + d + 8] === 0x8d && buf[m + d + 9] === 0x3d && buf[m + d + 14] === 0xe8) return stringInit(im, m, d);
    }
    return null;
}

/* Whether some global other than `g` is built by `ctor` from a printable C
 * string and registered through `reg`: ctor then builds std::strings from
 * C strings, and reg registers static destructors. */
function builtLikeAString(im, inits, g, ctor, reg) {
    return Object.keys(inits).some(function (k) {
        return Number(k) !== g && inits[k].some(function (e) {
            if (e.ctor !== ctor || e.reg !== reg || e.src === null) return false;
            var t = stringAt(im.buf, e.src);
            return t.length >= 2 && /^[\x20-\x7e]+$/.test(t);
        });
    });
}

/* Both sites (sp: the spare string as spareString found it; r: leaRefs of
 * its every byte; rela: the RELA addends). The initial URL's site: among the
 * globals the cluster display's builder (the one function constructing
 * ICSafeAreaProvider and reading its geometry, Edit 4's) loads by address
 * (a rip-relative lea), the one a STRING_INIT builds, built once, from a
 * NUL byte ("", stock) or the URL of one of the patched forms in the spare
 * string, registered right after (lea rsi,[rip+G] ; call), by a constructor
 * and through a registration call that also build and register another
 * global from a printable C string; the site is that build's `lea rsi`. The
 * spare string's site: the log string (or a patched form) found once, its
 * start loaded by one lea, which logPathWhyNot clears, and nothing else
 * loading inside it but, at the URL it loads, the initial URL's lea; no RELA
 * addend points into it. slotIs and leaIs say which form each site holds:
 * 'stock', or a FORMS name. */
function locateMapUrl(im, res, sp, r, rela, inits) {
    if (!res.ok) return { ok: false, reason: 'map URL: no cluster display builder (' + res.reason + ')' };
    if (res.readers.length !== 1) return { ok: false, reason: 'map URL: ' + res.readers.length + ' cluster display builders' };
    if (sp.err) return { ok: false, reason: sp.err };
    var buf = im.buf;
    var slot = sp.off, fn = res.readers[0], globals = [];
    for (var p = fn.off + 1; p + 6 <= fn.end; p++) {
        if (buf[p] !== 0x8d || (buf[p - 1] & 0xfb) !== 0x48 || (buf[p + 1] & 0xc7) !== 0x05) continue;
        var g = leaVa(im, p + 2, p + 6);
        if (g !== null && inits[g] && globals.indexOf(g) < 0) globals.push(g);
    }
    if (globals.length !== 1) return { ok: false, reason: 'map URL: the cluster display builder loads ' + globals.length + ' string globals (want 1)' };
    var sites = inits[globals[0]];
    if (sites.length !== 1) return { ok: false, reason: 'map URL: initial URL built ' + sites.length + ' times' };
    var lea = sites[0].at, s = sites[0].src;
    var leaForm = FORMS.filter(function (f) { return s === slot + f.at; })[0];
    if (s === null || (!leaForm && buf[s] !== 0)) return { ok: false, reason: 'map URL: initial URL built from neither "" nor the URL' };
    if (sites[0].reg === null) return { ok: false, reason: 'map URL: initial URL global not registered for destruction' };
    if (!builtLikeAString(im, inits, globals[0], sites[0].ctor, sites[0].reg)) return { ok: false, reason: 'map URL: initial URL global not built like the other string globals' };
    function loads(o) { return r[o] || []; }
    if (loads(slot).length !== 1) return { ok: false, reason: 'map URL: log string loaded ' + loads(slot).length + ' times (want 1)' };
    for (var i = 1; i < SPARE_LEN; i++) {
        var want = leaForm && i === leaForm.at ? [lea] : [];
        if (JSON.stringify(loads(slot + i)) !== JSON.stringify(want)) return { ok: false, reason: 'map URL: another string inside the log string' };
    }
    var slotVa = im.va(slot);
    if (rela.some(function (a) { return a >= slotVa && a < slotVa + SPARE_LEN; })) return { ok: false, reason: 'map URL: a data pointer into the log string' };
    var why = logPathWhyNot(im, r[slot][0]);
    if (why) return { ok: false, reason: 'map URL: ' + why };
    var held = buf.slice(slot, slot + SPARE_LEN), slotForm = FORMS.filter(function (f) { return held.equals(f.bytes); })[0];
    var forms = FORMS.map(function (f) {
        return { name: f.name, slotBytes: f.bytes.toString('hex'), leaBytes: '488d35' + hex32(im.va(slot + f.at) - im.va(lea + 7)) };
    });
    return {
        ok: true, slot: slot, len: SPARE_LEN, lea: lea, url: slot + FORMS[0].at, builder: fn.off, log: r[slot][0],
        slotIs: slotForm ? slotForm.name : 'stock', leaIs: leaForm ? leaForm.name : 'stock',
        slotBytes: forms[0].slotBytes, leaBytes: forms[0].leaBytes, forms: forms,
    };
}

/* ---- Edit 6: the ShowUI URL --------------------------------------------- */

/* requestStream sends the phone ShowUI(alternateDisplayUrl().c_str(), uuid):
 * the cluster display's URL, a global std::string built from ALT_URL, read
 * through its getter. The edit hands ShowUI SHOWUI_URL instead, the map
 * alone (the URL the map URL edit writes), so the phone draws no cards of
 * its own on the cluster map. It is held in the bytes of the log text of
 * that same call's result check: patched, the text up to `ShowUI(`, its
 * NUL, then the URL, NULs after it (SHOWUI_FORM). The call site
 * `call getter ; mov rdi,rN ; mov rsi,[rax]` (either order of the two movs)
 * becomes `mov rdi,rN ; lea rsi,[rip+URL] ; nop`, the same 11 bytes.
 *   The log text holding SHOWUI_ETA_URL at the same place (SHOWUI_ETA_FORM),
 * with the same call site, is the form releases 0.10.4 to 0.14.31 patched
 * with, the phone's arrival-time card on the map: 'eta', which the patch
 * replaces and a revert restores. */
var ALT_URL = 'maps:/car/instrumentcluster';
var SHOWUI_URL = MAP_URL;
var SHOWUI_ETA_URL = ALT_URL + '?showETA=yes';
var SHOWUI_TEXT = 'mCinemoCarPlay->ShowUI(';
var SHOWUI_ETA_FORM = Buffer.from(SHOWUI_TEXT + '\0' + SHOWUI_ETA_URL + '\0', 'latin1');
var SHOWUI_LEN = SHOWUI_ETA_FORM.length, SHOWUI_AT = SHOWUI_TEXT.length + 1, SHOWUI_CALL = 11;
var SHOWUI_FORM = Buffer.alloc(SHOWUI_LEN);
SHOWUI_FORM.write(SHOWUI_TEXT + '\0' + SHOWUI_URL + '\0', 'latin1');
/* The check's log text as built: the expression the call was written as. */
var SHOWUI_EXPR = /^mCinemoCarPlay->ShowUI\( ::(?:\w+::)*CarPlayConstantsRepository::alternateDisplayUrl\(\)\.c_str\(\), /;
var MOV_RSI_RAX = [0x48, 0x8b, 0x30], LEA_RSI = Buffer.from([0x48, 0x8d, 0x35]);

/* The bytes of `mov rdi,r` (REX.W 89 /r) for register r. */
function movRdi(r) { return [r & 8 ? 0x4c : 0x48, 0x89, 0xc7 | ((r & 7) << 3)]; }
/* The 4 bytes of the rel32 from `next` (the end of its instruction) to file
 * offset `to`. */
function rel32(im, next, to) { var v = (im.va(to) - im.va(next)) | 0; return [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff]; }

/* The offsets of the `lea r64,[rip+g]` (48 8d `modrm`) in the code segment.
 * Searched from the 8d: 48 is so common a byte in code that a search
 * starting with it is several times slower. */
function leasTo(im, modrm, g) {
    var buf = im.buf, out = [], base = im.va(im.exec.off) - im.exec.off, op = Buffer.from([0x8d, modrm]);
    for (var q = buf.indexOf(op, im.exec.off + 1); q >= 0 && q + 6 <= im.exec.end; q = buf.indexOf(op, q + 1))
        if (buf[q - 1] === 0x48 && ((base + q + 6 + buf.readInt32LE(q + 2)) >>> 0) === g) out.push(q - 1);
    return out;
}

/* The function returning the address of the global `g`: a small one whose
 * one rip-relative lea is `lea rax,[rip+g]`, with no call before its ret.
 * { off } or { err }. */
function getterOf(im, g) {
    var buf = im.buf, found = [];
    leasTo(im, 0x05, g).forEach(function (p) {
        var fn = im.func(p);
        if (!fn || fn.end - fn.off > 0x40 || found.indexOf(fn.off) >= 0) return;
        var ins = linear(buf, fn.off, fn.end), ret = -1;
        if (!ins) return;
        for (var k = 0; k < ins.length && ret < 0; k++) {
            if (ins[k].i.kind === 'exit') ret = ins[k].at;
            else if (ins[k].i.kind !== 'op' && ins[k].i.kind !== 'jcc') break;
        }
        if (ret > p) found.push(fn.off);
    });
    return found.length === 1 ? { off: found[0] } : { err: 'ShowUI URL: URL getter ' + (found.length ? 'found ' + found.length + ' times' : 'not found') };
}

/* What the window at `p` holds: 'stock', 'patched', 'mixed' (one form's
 * bytes up to a point and the other's after it, a write cut short), or null;
 * with the stock and patched bytes (Buffers), for `mov rdi,r` with the movs
 * in either order. */
function showUiWindow(im, p, getter, url) {
    var buf = im.buf, call = [0xe8].concat(rel32(im, p + 5, getter)), lea = [0x48, 0x8d, 0x35].concat(rel32(im, p + 10, url), [0x90]);
    /* the longest prefix of the window matching f */
    function prefix(f) { for (var i = 0; i < SHOWUI_CALL && buf[p + i] === f[i]; i++); return i; }
    function suffix(f) { for (var i = SHOWUI_CALL; i > 0 && buf[p + i - 1] === f[i - 1]; i--); return i; }
    for (var r = 0; r < 16; r++) {
        if (r === 0 || r === 4 || r === 6 || r === 7) continue;    /* rax rsp rsi rdi */
        var a = movRdi(r), patched = a.concat(lea);
        for (var o = 0; o < 2; o++) {
            var stock = call.concat(o ? MOV_RSI_RAX.concat(a) : a.concat(MOV_RSI_RAX));
            var ps = prefix(stock), pp = prefix(patched), ss = suffix(stock), sp = suffix(patched);
            var is = ps === SHOWUI_CALL ? 'stock' : pp === SHOWUI_CALL ? 'patched' : pp >= ss || ps >= sp ? 'mixed' : null;
            if (is) return { is: is, stock: Buffer.from(stock), patched: Buffer.from(patched) };
        }
    }
    return null;
}

/* After the window at `p` (end `end` of requestStream): up to 3 `mov r64,r64`
 * that write neither rdi nor rsi and read no rax, then `call reg` (ShowUI,
 * through the object's table) with reg none of rax, rsi, rdi, then, without
 * a branch, its result checked: `mov edi,eax`, the lea of the check's log
 * text `s`, and a direct call. Why not, or null. */
function showUiCallWhyNot(im, p, end, s) {
    var buf = im.buf, q = p + SHOWUI_CALL, n = 0, x;
    for (;; n++) {
        x = X86.decode(buf, q, end);
        if (!x) return 'ShowUI call not decoded';
        var rex = (buf[q] & 0xf0) === 0x40 ? buf[q] : 0, o = rex ? q + 1 : q;
        if (x.kind === 'icall') {
            var reg = (buf[o + 1] & 7) | (rex & 1) << 3;
            if (buf[o] !== 0xff || (buf[o + 1] & 0xf8) !== 0xd0 || reg === 0 || reg === 6 || reg === 7) return 'ShowUI not called through a register';
            break;
        }
        if (n >= 3 || !(rex & 8) || buf[o] !== 0x89 || (buf[o + 1] >> 6) !== 3) return 'ShowUI call not found after the URL';
        var src = ((buf[o + 1] >> 3) & 7) | (rex & 4) << 1, dst = (buf[o + 1] & 7) | (rex & 1) << 3;
        if (src === 0 || dst === 6 || dst === 7) return 'ShowUI arguments changed before the call';
        q += x.len;
    }
    var seen = { edi: false, lea: false };
    for (q += x.len; q < Math.min(end, p + SHOWUI_CALL + 0x40);) {
        x = X86.decode(buf, q, end);
        if (!x) return 'ShowUI result check not decoded';
        if (x.kind === 'call') return seen.edi && seen.lea ? null : 'ShowUI result not checked with its log text';
        if (x.kind !== 'op') return 'ShowUI result check branches';
        if (buf[q] === 0x89 && buf[q + 1] === 0xc7) seen.edi = true;
        if (buf[q] === 0x48 && buf[q + 1] === 0x8d && buf[q + 2] === 0x35 && im.off(leaVa(im, q + 3, q + 7)) === s) seen.lea = true;
        q += x.len;
    }
    return 'ShowUI result check not found';
}

/* Why a branch may land inside (a, b), the call site at a in requestStream
 * (rs), or null: requestStream outside the site not decoded in a row, one of
 * its branches landing there, or one branchesInto finds (calls included)
 * landing there. */
function branchIntoWhyNot(im, rs, a, b) {
    var buf = im.buf, ins = linear(buf, rs.off, a), after = linear(buf, b, rs.end);
    if (!ins || !after) return 'requestStream not decoded';
    if (ins.concat(after).some(function (x) { return (x.i.kind === 'jmp' || x.i.kind === 'jcc' || x.i.kind === 'call') && x.i.to > a && x.i.to < b; }) ||
        im.branchesInto(a + 1, b - 1, true, [a, b]).length) return 'a branch into the call site';
    return null;
}

/* Both sites (str: the name strings; refs: leaRefs of their every byte and
 * of ALT_URL's; rela: the RELA addends). Not applicable
 * to a build with AlternateDisplays::setShowUiUrl, which builds the ShowUI
 * URL with carplay.conf's SHOW_UI_OPTIONS itself.
 *   The log text: the one string starting `mCinemoCarPlay->ShowUI(`,
 * reading as the check of `ShowUI( …alternateDisplayUrl().c_str(), …`
 * (stock), as SHOWUI_FORM (patched) or as SHOWUI_ETA_FORM ('eta'); without
 * either, a NUL where both forms have one, after `ShowUI(` or at the end
 * (the stock text has none in its first SHOWUI_LEN bytes), is a write of
 * ours cut short ('mixed'). It is loaded by one lea, in
 * requestStream (the function loading its own name at its entry), nothing
 * else loads inside it but, at the URL, the call site's lea, and no RELA
 * addend points into it.
 *   The URL getter: the one small function returning the global std::string
 * built from ALT_URL (its own string, loaded once), built once, by a static
 * initializer that builds other string globals the same way, and registered
 * for destruction.
 *   The call site: the one window in requestStream holding the stock or
 * patched form (or, cut short, a mix of the two), followed by the ShowUI
 * call and its result's check with the log text; no branch lands inside it.
 * strIs and callIs say which form each site holds: 'stock', 'patched' or
 * 'mixed', and strIs 'eta' for the form with the arrival-time card (its
 * call site reads 'patched'). */
function locateShowUi(im, str, refs, rela) {
    if (!str.setShowUi.err) return { ok: false, na: true, reason: 'ShowUI URL: not applicable (the build adds carplay.conf\'s SHOW_UI_OPTIONS to it)' };
    if (!im.starts.length) return { ok: false, reason: 'ShowUI URL: no function table' };
    if (str.showUi.err) return { ok: false, reason: 'ShowUI URL: ' + str.showUi.err.replace(/^self-start: ShowUI string/, 'ShowUI log text') };
    var buf = im.buf, s = str.showUi.off;
    var strIs = buf.slice(s, s + SHOWUI_LEN).equals(SHOWUI_FORM) ? 'patched'
        : buf.slice(s, s + SHOWUI_LEN).equals(SHOWUI_ETA_FORM) ? 'eta'
        : buf[s + SHOWUI_AT - 1] === 0 || buf[s + SHOWUI_LEN - 1] === 0 ? 'mixed'
        : SHOWUI_EXPR.test(stringAt(buf, s)) ? 'stock' : null;
    if (!strIs) return { ok: false, reason: 'ShowUI URL: ShowUI not called with the alternate display URL' };
    var rs = entryFunc(im, refs, str.rs, 'ShowUI URL: requestStream');
    if (rs.err) return { ok: false, reason: rs.err };
    var loads = refs[s] || [];
    if (loads.length !== 1 || loads[0] < rs.off || loads[0] >= rs.end) return { ok: false, reason: 'ShowUI URL: log text loaded ' + loads.length + ' times (want once, in requestStream)' };
    if (str.alt.err) return { ok: false, reason: str.alt.err };
    var built = (refs[str.alt.off] || []).map(function (m) { return stringInitAt(im, m); });
    if (built.length !== 1 || !built[0]) return { ok: false, reason: 'ShowUI URL: the alternate display URL ' + (built.length === 1 ? 'not built as a global' : 'loaded ' + built.length + ' times (want 1)') };
    var g = built[0][0], init = built[0][1], sinit = im.func(init.at);
    /* Its siblings: the other globals its static initializer builds. */
    var siblings = {};
    if (sinit) for (var q = buf.indexOf(LEA_RSI, sinit.off); q >= 0 && q < sinit.end; q = buf.indexOf(LEA_RSI, q + 1)) {
        var e = q !== init.at && stringInitAt(im, q);
        if (e) (siblings[e[0]] = siblings[e[0]] || []).push(e[1]);
    }
    if (init.reg === null || !builtLikeAString(im, siblings, g, init.ctor, init.reg))
        return { ok: false, reason: 'ShowUI URL: the alternate display URL global not built like the other string globals' };
    /* built once: one `lea rdi,[rip+G]` anywhere */
    var builds = leasTo(im, 0x3d, g).length;
    if (builds !== 1) return { ok: false, reason: 'ShowUI URL: the alternate display URL global built ' + builds + ' times (want 1)' };
    var getter = getterOf(im, g);
    if (getter.err) return { ok: false, reason: getter.err };
    var url = s + SHOWUI_AT, hits = [];
    for (var p = rs.off; p + SHOWUI_CALL <= rs.end; p++) {
        if (buf[p] !== 0xe8 && buf[p] !== 0x48 && buf[p] !== 0x4c) continue;   /* the first byte of either form */
        var w = showUiWindow(im, p, getter.off, url);
        if (w) hits.push({ at: p, w: w });
    }
    if (hits.length !== 1) return { ok: false, reason: 'ShowUI URL: call site ' + (hits.length ? 'found ' + hits.length + ' times' : 'not found') };
    var at = hits[0].at, win = hits[0].w;
    var why = showUiCallWhyNot(im, at, rs.end, s);
    if (why) return { ok: false, reason: 'ShowUI URL: ' + why };
    why = branchIntoWhyNot(im, rs, at, at + SHOWUI_CALL);
    if (why) return { ok: false, reason: 'ShowUI URL: ' + why };
    for (var i = 1; i < SHOWUI_LEN; i++) {
        var want = i === SHOWUI_AT && win.is !== 'stock' ? [at + 3] : [];
        if (JSON.stringify(refs[s + i] || []) !== JSON.stringify(want) && !(i === SHOWUI_AT && JSON.stringify(refs[s + i] || []) === '[]'))
            return { ok: false, reason: 'ShowUI URL: another string inside the log text' };
    }
    var sVa = im.va(s);
    if (rela.some(function (a) { return a >= sVa && a < sVa + SHOWUI_LEN; })) return { ok: false, reason: 'ShowUI URL: a data pointer into the log text' };
    return {
        ok: true, str: s, len: SHOWUI_LEN, call: at, callLen: SHOWUI_CALL, url: url, getter: getter.off, requestStream: rs.off,
        strIs: strIs, callIs: win.is, strBytes: SHOWUI_FORM.toString('hex'), strEtaBytes: SHOWUI_ETA_FORM.toString('hex'),
        callBytes: win.patched.toString('hex'), callStock: win.stock.toString('hex'),
    };
}

/* ---- Edit 7: the cluster display's maximum frame rate ------------------- */

/* CarPlay describes each display to the phone with the most frames a second
 * the phone may send it (Cinemo's `maxFPS`). Each display builder reads it
 * from one read-only constant through its getter, `call getter ; mov
 * eax,[rax]`, spills it and hands it to the display configuration's
 * constructor as its fourth argument (ecx). The edit makes the cluster
 * display's builder load CLUSTER_FPS instead, `mov eax,imm32 ; xchg ax,ax`,
 * the same FPS_SITE bytes; the other displays keep the constant. */
var CLUSTER_FPS = 30, FPS_SITE = 7, FPS_MAX = 240;
var MOV_EAX_RAX = [0x8b, 0x00], XCHG_AX = [0x66, 0x90];

/* The constant getter at `to`: a function of at most 0x40 bytes whose one
 * rip-relative lea before its ret is `lea rax,[rip+C]`, with no call
 * before the ret and nothing writing rax after the lea, whose only branches
 * before the ret go past it to a call of __stack_chk_fail (its
 * stack-protector failure, named by the call's PLT or GOT slot), and C a
 * 32-bit value inside a loaded segment that is not writable. { off, c (C's
 * file offset), value } or { err } naming the first of these that fails. */
function constGetter(im, to) {
    var fn = im.func(to), buf = im.buf;
    if (!fn || fn.off !== to) return { err: 'not a function start' };
    if (fn.end - fn.off > 0x40) return { err: 'longer than 0x40 bytes' };
    var ins = linear(buf, fn.off, fn.end), c = null, leas = 0, jumps = [];
    if (!ins) return { err: 'not decoded' };
    for (var k = 0; k < ins.length; k++) {
        var x = ins[k];
        if (x.i.kind === 'exit') break;
        if (x.i.kind === 'jcc') { jumps.push(x.i.to); continue; }
        if (x.i.kind !== 'op') return { err: 'a ' + x.i.kind + ' before its ret' };
        if (buf[x.at + 1] === 0x8d && (buf[x.at] & 0xfb) === 0x48 && (buf[x.at + 2] & 0xc7) === 0x05) {
            leas++;
            if (buf[x.at] === 0x48 && buf[x.at + 2] === 0x05) c = leaVa(im, x.at + 3, x.at + 7);
        } else if (leas && x.i.w.indexOf(0) >= 0) return { err: 'rax written after its lea' };
    }
    if (k === ins.length || !ins[k].i.ret) return { err: 'no ret' };
    if (leas !== 1 || c === null) return { err: 'not one lea rax,[rip+C] before its ret' };
    var ret = ins[k];
    for (var j = 0; j < jumps.length; j++) {
        var t = jumps[j], call = ins.filter(function (y) { return y.at === t && (y.i.kind === 'call' || y.i.kind === 'icall'); })[0];
        if (t <= ret.at || !call) return { err: 'a branch before its ret not to a call past it' };
        var imp = callImport(im, call);
        if (imp.err) return { err: 'a branch before its ret to ' + imp.err };
        if (imp.name !== '__stack_chk_fail') return { err: 'a branch before its ret to a call of another function than __stack_chk_fail' };
    }
    var seg = im.load.filter(function (s) { return c >= s.va && c + 4 <= s.va + s.size; })[0];
    if (!seg) return { err: 'its constant outside the loaded segments' };
    if (seg.flags & 2) return { err: 'its constant writable' };
    var off = im.off(c);
    return { off: to, c: off, value: buf.readUInt32LE(off) };
}

/* Where the value eax holds after ins[k] goes, in function `fn`: ins[k + 1]
 * spills it, `mov [rbp|rsp+disp],eax`, to a 4-byte slot; the code after it
 * runs straight (no branch; calls allowed) up to the first `mov
 * ecx,[slot]`, the same base and displacement, and on the way nothing
 * writes the slot's base register (for an rsp slot, nothing moves rsp,
 * leave included), stores into memory overlapping the slot, takes the
 * address of one of its bytes (lea), or runs a string store; and the first
 * call after that load, with no branch or write of ecx between them, is
 * the constructor it is handed to. An address through another register
 * than the slot's base is placed by the function's stack flow (x86_flow):
 * through a register holding a stack address at its rsp offset, else not
 * into the frame. An address with an index register, on the slot's base
 * or a stack address or indexed by one, and a store of unbounded size into
 * the frame, may reach the slot. The slot is placed against rsp (an rbp
 * slot by the flow), and a push or call while it lies below rsp would
 * write it. { ctor }, or { reason } naming the first of these that fails. */
function fpsUse(im, fn, ins, k) {
    var buf = im.buf, s = ins[k + 1], m = s && s.i.mem;
    if (!s || buf[s.at] !== 0x89 || ((buf[s.at + 1] >> 3) & 7) !== 0 || !m || (m.base !== 5 && m.base !== 4) || m.index >= 0)
        return { reason: 'not spilled to an rbp or rsp slot' };
    var base = m.base, disp = m.disp, flow = null;
    function stack() {
        if (flow === null) flow = im.flow(fn) || false;
        return flow;
    }
    /* the slot's offset from rsp before x, or null when not known */
    function slotAt(x) {
        if (base === 4) return disp;
        var st = stack() && flow.at(x.at);
        return st && st[5] !== null && st[5] !== undefined ? st[5] + disp : null;
    }
    function overlaps(a, n) { return n === null || (a < disp + 4 && a + n > disp); }
    /* why x may write the slot or take its address, or null */
    function writes(x) {
        var xm = x.i.mem;
        if (x.i.strStore) return 'a string store';
        if (!xm || !(x.i.store || x.i.lea)) return null;
        var kind = x.i.lea ? 'an lea' : 'a store', what = x.i.lea ? 'its slot\'s address taken' : 'its slot written';
        var n = x.i.lea ? 1 : xm.size;
        if (xm.base === -2) return null;
        var st = null;
        function stackAt() { return st || (st = stack() && flow.at(x.at)); }
        if (xm.index >= 0) {
            if (xm.base === base) return kind + ' indexed off ' + (base === 5 ? 'rbp' : 'rsp');
            if (xm.index === base) return kind + ' indexed by ' + (base === 5 ? 'rbp' : 'rsp');
            if (!stackAt()) return kind + ' indexed where the stack is not followed';
            if ((xm.base >= 0 && st[xm.base] !== null) || st[xm.index] !== null) return kind + ' indexed into the frame';
            return null;
        }
        if (xm.base === base) return overlaps(xm.disp, n) ? what : null;
        if (xm.base < 0) return null;
        if (!stackAt()) return kind + ' through another register than ' + (base === 5 ? 'rbp' : 'rsp') + ' where the stack is not followed';
        var b = st[xm.base];
        if (b === null || b === undefined) return null;
        var slot = slotAt(x);
        if (slot === null) return kind + ' into the frame where the slot is not placed';
        return overlaps(b + xm.disp - slot + disp, n) ? what : null;
    }
    for (var j = k + 2; j < ins.length; j++) {
        var x = ins[j], xm = x.i.mem;
        if (buf[x.at] === 0x8b && xm && xm.base === base && xm.index < 0 && xm.disp === disp && ((buf[x.at + 1] >> 3) & 7) === 1) break;
        if (x.i.kind !== 'op' && x.i.kind !== 'call') return { reason: 'a branch before its slot is loaded into ecx' };
        if (base === 4 && (x.i.push || x.i.unknownRsp || x.i.w.indexOf(4) >= 0)) return { reason: 'rsp moved before its rsp slot is loaded into ecx' };
        if (base === 5 && x.i.w.indexOf(5) >= 0) return { reason: 'rbp written before its slot is loaded into ecx' };
        var why = writes(x);
        if (why) return { reason: why + ' before it is loaded into ecx' };
        if (x.i.push || x.i.kind === 'call') {
            var at = slotAt(x);
            if (at === null) return { reason: 'its slot not placed against rsp before a ' + (x.i.push ? 'push' : 'call') };
            if (at < 0) return { reason: 'its slot below rsp at a ' + (x.i.push ? 'push' : 'call') };
        }
    }
    if (j === ins.length) return { reason: 'its slot never loaded into ecx' };
    for (j++; j < ins.length; j++) {
        x = ins[j];
        if (x.i.kind === 'call') return { ctor: x.i.to };
        if (x.i.kind !== 'op' || x.i.w.indexOf(1) >= 0) return { reason: 'ecx written or a branch between its load and the next call' };
    }
    return { reason: 'no call after its load into ecx' };
}

/* The max-FPS sites of the function `fn` handing its value to a
 * constructor: { sites: [{ at, ctor, getter (stock: the constant getter,
 * or null), imm (patched: the value loaded, or null), ins (`fn` decoded) }],
 * missed: why each other candidate (a call read through `mov eax,[rax]`,
 * or the patched load) is not one }; null when `fn` does not decode in a
 * row. */
function fpsSites(im, fn) {
    var buf = im.buf, ins = linear(buf, fn.off, fn.end), out = [], missed = [];
    if (!ins) return null;
    for (var k = 0; k + 1 < ins.length; k++) {
        var x = ins[k], y = ins[k + 1], getter = null, imm = null;
        if (y.i.len !== 2) continue;
        if (x.i.kind === 'call' && buf[x.at] === 0xe8 && x.i.len === 5 && buf[y.at] === MOV_EAX_RAX[0] && buf[y.at + 1] === MOV_EAX_RAX[1]) {
            getter = constGetter(im, x.i.to);
            if (getter.err) { missed.push('read through a function that is not a constant getter (' + getter.err + ')'); continue; }
        } else if (buf[x.at] === 0xb8 && x.i.len === 5 && buf[y.at] === XCHG_AX[0] && buf[y.at + 1] === XCHG_AX[1]) {
            imm = buf.readUInt32LE(x.at + 1);
        } else continue;
        var use = fpsUse(im, fn, ins, k + 1);
        if (use.reason) missed.push(use.reason);
        else out.push({ at: x.at, ctor: use.ctor, getter: getter, imm: imm, ins: ins });
    }
    return { sites: out, missed: missed };
}

/* The site (res: Edit 4's locate, whose one reader is the cluster display
 * builder, Edit 5's): in the builder, decoded in a row, the one place
 * holding `call getter ; mov eax,[rax]` (stock) or `mov eax,CLUSTER_FPS ;
 * xchg ax,ax` (patched), the value spilled once and loaded into ecx for
 * the next call, the display configuration's constructor. Every other
 * function calling that constructor that way (the other displays'
 * builders, at least one) reads one and the same constant getter, whose
 * constant, read-only, is a frame rate above CLUSTER_FPS (up to FPS_MAX); the stock site
 * calls that getter. No branch lands inside the site. `is` says which form
 * it holds: 'stock' or 'patched'. */
function locateFps(im, res) {
    if (!res.ok) return { ok: false, reason: 'max FPS: no cluster display builder (' + res.reason + ')' };
    if (res.readers.length !== 1) return { ok: false, reason: 'max FPS: ' + res.readers.length + ' cluster display builders' };
    var fn = res.readers[0], found = fpsSites(im, fn);
    if (!found) return { ok: false, reason: 'max FPS: the cluster display builder not decoded' };
    var sites = found.sites;
    if (sites.length > 1) return { ok: false, reason: 'max FPS: the cluster display builder\'s max FPS read ' + sites.length + ' times' };
    if (!sites.length) return { ok: false, reason: 'max FPS: the cluster display builder\'s max FPS not found' + (found.missed.length ? ': ' + found.missed.join('; ') : '') };
    var site = sites[0], getters = [];
    im.callers(site.ctor).forEach(function (at) {
        var g = im.func(at);
        if (!g || g.off === fn.off || getters.some(function (x) { return x.fn === g.off; })) return;
        ((fpsSites(im, g) || {}).sites || []).forEach(function (s) { if (s.ctor === site.ctor && s.getter) getters.push({ fn: g.off, getter: s.getter }); });
    });
    if (!getters.length) return { ok: false, reason: 'max FPS: no other display given its max FPS' };
    var getter = getters[0].getter;
    if (getters.some(function (x) { return x.getter.off !== getter.off; })) return { ok: false, reason: 'max FPS: the other displays read it from different constants' };
    if (getter.value < 1 || getter.value > FPS_MAX) return { ok: false, reason: 'max FPS: the constant reads ' + getter.value + ', not a frame rate' };
    if (getter.value <= CLUSTER_FPS) return { ok: false, reason: 'max FPS: the displays already ask for ' + getter.value + ', not above ' + CLUSTER_FPS };
    var is = site.getter ? (site.getter.off === getter.off ? 'stock' : null) : site.imm === CLUSTER_FPS ? 'patched' : null;
    if (!is) return { ok: false, reason: 'max FPS: the cluster display reads ' + (site.getter ? 'another constant than the other displays' : site.imm + ', not ' + CLUSTER_FPS) };
    var at = site.at;
    if (site.ins.some(function (x) { return (x.i.kind === 'jmp' || x.i.kind === 'jcc' || x.i.kind === 'call') && x.i.to > at && x.i.to < at + FPS_SITE; }) ||
        im.branchesInto(at + 1, at + FPS_SITE - 1, true, [at, at + FPS_SITE]).length) return { ok: false, reason: 'max FPS: a branch into the site' };
    var stock = Buffer.from([0xe8].concat(rel32(im, at + 5, getter.off), MOV_EAX_RAX));
    var patched = Buffer.from([0xb8, CLUSTER_FPS & 0xff, (CLUSTER_FPS >>> 8) & 0xff, 0, 0].concat(XCHG_AX));
    return {
        ok: true, site: at, len: FPS_SITE, builder: fn.off, getter: getter.off, constant: getter.c, stockFps: getter.value, fps: CLUSTER_FPS,
        ctor: site.ctor, is: is, stockBytes: stock.toString('hex'), patchedBytes: patched.toString('hex'),
    };
}

/* The name of the dynamic symbol the loader puts at address `va` (a GOT
 * slot), through its JMPREL or RELA entry and DT_SYMTAB/DT_STRTAB, or null. */
function gotSymbol(im, va) {
    var r = parseRelocs(im), d = r.dyn, idx = r.sym[va];
    if (r.all || !idx || d[6] === undefined || d[5] === undefined || d[6] === null || d[5] === null) return null;
    var symtab = im.off(d[6]), strtab = im.off(d[5]), ent = d[11] || 24, buf = im.buf;
    if (symtab === null || strtab === null || symtab + (idx + 1) * ent > buf.length) return null;
    var name = strtab + buf.readUInt32LE(symtab + idx * ent);
    if (name >= buf.length || (d[10] && name >= strtab + d[10])) return null;
    return stringAt(buf, name);
}
/* The import the call x (decoded) reaches: `call rel32` to a PLT stub in
 * the code segment (an optional endbr64, an optional bnd prefix, `jmp
 * [rip+slot]`), or `call [rip+slot]`, named by its GOT slot (gotSymbol).
 * { name } (null when the slot names no symbol) or { err }. */
function callImport(im, x) {
    var buf = im.buf, at = x.at, slot = null;
    if (x.i.kind === 'icall' && buf[at] === 0xff && buf[at + 1] === 0x15 && x.i.len === 6) slot = leaVa(im, at + 2, at + 6);
    else if (x.i.kind === 'call' && buf[at] === 0xe8) {
        var p = im.rel(at + 1, at + 5);
        if (p === null || p < im.exec.off || p >= im.exec.end) return { err: 'a call outside the code' };
        if (p + 6 > im.exec.end) return { err: 'a call too near the end of the code for a PLT stub' };
        if (p + 10 <= im.exec.end && buf.readUInt32BE(p) === 0xf30f1efa) p += 4;
        if (buf[p] === 0xf2 && p + 7 <= im.exec.end) p++;
        if (buf[p] !== 0xff || buf[p + 1] !== 0x25) return { err: 'a call of another function than __stack_chk_fail' };
        slot = leaVa(im, p + 2, p + 6);
    } else if (x.i.kind === 'call') return { err: 'a prefixed call, not a PLT call' };
    else return { err: 'a call through a register or memory not a GOT slot' };
    return { name: slot === null ? null : gotSymbol(im, slot) };
}

/* All seven sites: { elf: true|false, reason (not an ELF / why), buildId,
 * version, variant, sink, selfstart, res, mapurl, showui, fps }, each edit
 * { ok, reason } plus its offsets and stock/patched values. ok is true when
 * the first four were found; the map URL, ShowUI URL and max FPS edits are
 * applied where they are found, and their reasons say why not. */
function locate(buf) {
    var elf = parseElf(buf);
    var none = { ok: false, reason: 'not located' };
    if (!elf.load) return { ok: false, elf: false, reason: elf.reason, buildId: null, version: null, variant: none, sink: none, selfstart: none, res: none, mapurl: none, showui: none, fps: none };
    var im = new Image(buf, elf), str = {}, offs = [], sink = locateSink(buf), spare = spareString(buf);
    Object.keys(NAMES).forEach(function (k) {
        str[k] = namedString(buf, NAMES[k][0], NAMES[k][1], NAMES[k][2]);
        if (!str[k].err) offs.push(str[k].off);
    });
    if (sink.ok) for (var i = 0; i < sink.len; i++) offs.push(sink.offset + i);
    if (!spare.err) for (i = 0; i < SPARE_LEN; i++) offs.push(spare.off + i);
    if (!str.showUi.err) for (i = 1; i < SHOWUI_LEN; i++) offs.push(str.showUi.off + i);
    str.alt = namedString(buf, ALT_URL, /^maps:\/car\/instrumentcluster$/, 'ShowUI URL: alternate display URL');
    if (!str.alt.err) offs.push(str.alt.off);
    var refs = leaRefs(im, offs);
    /* A build that reads the cluster geometry from carplay.conf: the
     * constructor taking the configuration manager, and no other. */
    var config = !str.ctorConf.err && !!str.ctor.missing;
    var out = { elf: true, config: config, buildId: buildId(buf, elf.notes), version: version(buf), variant: locateVariant(im, str, refs),
                sink: config ? locateConfigSink(str, refs) : sinkRefs(sink, refs),
                selfstart: config ? CLUSTER_START : locateSelfstart(im, str, refs),
                res: config ? locateConfigRes(im, str, refs) : locateRes(im, str, refs) };
    var regions = [];
    if (out.variant.ok) regions.push(['variant', out.variant.slot, 4]);
    if (out.sink.ok && out.sink.len) regions.push(['sink', out.sink.offset, out.sink.len]);
    if (out.selfstart.ok) out.selfstart.sites.forEach(function (s) { regions.push(['selfstart', s[1], s[2].length / 2]); });
    if (out.res.ok && !out.res.config) [out.res.mm, out.res.px, out.res.safe1, out.res.safe2].forEach(function (o) { regions.push(['res', o, 8]); });
    var label = { variant: 'variant', sink: 'sink', selfstart: 'self-start', res: 'resolution', mapurl: 'map URL', showui: 'ShowUI URL', fps: 'max FPS' };
    function refuse(hit) {
        Object.keys(label).forEach(function (e) {
            if (out[e] && out[e].ok && (hit.all || hit.edits.indexOf(e) >= 0))
                out[e] = { ok: false, reason: label[e] + ': ' + (hit.all || 'a dynamic relocation over the edit') };
        });
    }
    /* An optional edit's locator that throws on a malformed build leaves
     * that edit out, with the error as its reason. */
    function optional(e, f) {
        if (config) return { ok: false, na: true, reason: label[e] + ': managed by the cluster' };
        try { return f(); } catch (err) { return { ok: false, reason: label[e] + ': not located (' + (err && err.message) + ')' }; }
    }
    var hit = relocated(im, regions);
    refuse(hit);
    /* The map URL edit builds on the resolution edit's cluster display builder. */
    out.mapurl = optional('mapurl', function () { return locateMapUrl(im, out.res, spare, refs, hit.addends, stringInits(im)); });
    if (out.mapurl.ok) refuse(relocated(im, [['mapurl', out.mapurl.slot, out.mapurl.len], ['mapurl', out.mapurl.lea, 7]]));
    out.showui = optional('showui', function () { return locateShowUi(im, str, refs, hit.addends); });
    if (out.showui.ok) refuse(relocated(im, [['showui', out.showui.str, out.showui.len], ['showui', out.showui.call, out.showui.callLen]]));
    out.fps = optional('fps', function () { return locateFps(im, out.res); });
    if (out.fps.ok) refuse(relocated(im, [['fps', out.fps.site, out.fps.len]]));
    var failed = [out.variant, out.sink, out.selfstart, out.res].filter(function (e) { return !e.ok; });
    out.ok = failed.length === 0;
    if (failed.length) out.reason = failed.map(function (e) { return e.reason; }).join('; ');
    return out;
}

module.exports = {
    locate: locate, buildId: E.buildId, SINK_STOCK: SINK_STOCK, MAP_URL: MAP_URL, MAP_URL_FORMS: FORMS, SHOWUI_URL: SHOWUI_URL, ALT_URL: ALT_URL,
    SHOWUI_ETA_URL: SHOWUI_ETA_URL, CLUSTER_FPS: CLUSTER_FPS,
    stockOriginal: E.stockOriginal, partsDiffering: E.partsDiffering, BUILD_ID_DIFFERS: E.BUILD_ID_DIFFERS, elf: E,
};
