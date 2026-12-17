// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 sorinacio
/* map_size.js — the cluster map size apps ask for at runtime (PATCH.md
 * "Map size at runtime"). No dependencies but safe_area.js, so patchd and
 * the tests load it alone.
 *
 * An app asks patchd for the size its cluster map needs, for as long as it
 * needs it: {"cmd":"map-size","w":W,"h":H,"safe":"WxH+X+Y"|"full"
 * (optional),"owner":"<app>"}, and {"cmd":"map-size","w":null} to release
 * it. A request belongs to the patch.sock connection that made it (Requests:
 * the newest live one is in effect, the one under it comes back when it
 * goes, a closed connection releases its own) and nothing is kept across
 * restarts. With no request the map is the default 1088x480, the cluster's
 * central map area the patch advertises (carplay_patch.js RES_DEFAULT).
 *
 * The size is the picture's size on the panel. From it come:
 *
 *   - CarPlay's IC_HIGH geometry (carplay): that pixel size, a physical
 *     size at the panel's pitch (138x61 mm at 1088x480), the view area the
 *     whole frame and the safe area asked for, else safe_area.js's default
 *     for that size;
 *   - Android Auto's cluster display (androidAuto): the smallest stream
 *     that is at least as wide as the map (800x480, 1280x720, 1920x1080),
 *     the UI in its top left at the map's shape, the safe area at the
 *     stream's scale (with the turn card hidden: the whole stream, the safe
 *     area from its top) and the decoder's crop, as aapd_conf.js has them at
 *     1088x480 (the tests check that they are the same).
 *
 * patchd writes them to one file (fileText), which carplay and aapd read
 * through libwocpatch.so and the render reads at the next stream. */
'use strict';

var safeArea = require('./safe_area.js');

var DEFAULT = { w: 1088, h: 480 };
var MM_DEFAULT = { w: 138, h: 61 };
var MIN = { w: 16, h: 16 }, MAX = { w: 1920, h: 1080 };
var SAFE_MIN = { w: 8, h: 16 };
var OWNER_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
var FILE_VERSION = 1;

/* Android Auto's streams, by the value of AndroidAuto_Video_Resolution
 * (aapd: CODEC_HEIGHT 720 -> 2, 1080 -> 3, any other -> 1). */
var AA_STREAMS = [{ res: 1, w: 800, h: 480 }, { res: 2, w: 1280, h: 720 }, { res: 3, w: 1920, h: 1080 }];
/* The map area the gauges leave visible, which the phone's own Android Auto
 * turn card is kept in: safe_area.js's full-page area. */
var AA_SAFE_MAP_ALONE = false;

function even(n) { return n % 2 === 0; }
function floorEven(n) { return Math.floor(n / 2) * 2; }

/* "WxH+X+Y" -> {w, h, x, y}, or null. */
function parseRect(s) {
    var m = /^([0-9]{1,4})x([0-9]{1,4})\+([0-9]{1,4})\+([0-9]{1,4})$/.exec(typeof s === 'string' ? s : '');
    return m ? { w: parseInt(m[1], 10), h: parseInt(m[2], 10), x: parseInt(m[3], 10), y: parseInt(m[4], 10) } : null;
}
function rectText(r) { return r.w + 'x' + r.h + '+' + r.x + '+' + r.y; }

/* A map-size message as a request { w, h, safe (a rect or null for the
 * default), owner }, { release: true } for w null, or { err }. */
function parseRequest(msg) {
    if (msg.w === null) return { release: true };
    var w = msg.w, h = msg.h;
    if (typeof msg.owner !== 'string' || !OWNER_RE.test(msg.owner)) return { err: 'owner must be 1-64 letters, digits or _.:-' };
    if (!Number.isInteger(w) || !Number.isInteger(h) || w < MIN.w || w > MAX.w || h < MIN.h || h > MAX.h || !even(w) || !even(h))
        return { err: 'w must be ' + MIN.w + '-' + MAX.w + ' and h ' + MIN.h + '-' + MAX.h + ', both even' };
    var safe = null;
    if (msg.safe === 'full') safe = { w: w, h: h, x: 0, y: 0 };
    else if (msg.safe !== undefined && msg.safe !== null) {
        safe = parseRect(msg.safe);
        if (!safe) return { err: 'safe must be WxH+X+Y or full' };
        if (safe.w < SAFE_MIN.w || safe.h < SAFE_MIN.h || safe.x + safe.w > w || safe.y + safe.h > h)
            return { err: 'safe must be at least ' + SAFE_MIN.w + 'x' + SAFE_MIN.h + ' and inside the ' + w + 'x' + h + ' map' };
    }
    return { w: w, h: h, safe: safe, owner: msg.owner };
}

function sameRequest(a, b) {
    if (!a || !b) return a === b;
    return a.w === b.w && a.h === b.h && a.owner === b.owner && (a.safe ? !!b.safe && rectText(a.safe) === rectText(b.safe) : !b.safe);
}

/* The requests, newest last. Each holder (a patch.sock connection) has at
 * most one; asking again replaces it and makes it the newest. */
function Requests() { this.list = []; }
Requests.prototype.ask = function (holder, req) {
    this.list = this.list.filter(function (e) { return e.holder !== holder; });
    this.list.push({ holder: holder, req: req });
};
/* The holder's request, now released, or null when it had none. */
Requests.prototype.release = function (holder) {
    var gone = null;
    this.list = this.list.filter(function (e) { if (e.holder === holder) gone = e.req; return e.holder !== holder; });
    return gone;
};
/* The request in effect, or null for the default. */
Requests.prototype.current = function () { return this.list.length ? this.list[this.list.length - 1].req : null; };
Requests.prototype.owners = function () { return this.list.map(function (e) { return e.req.owner; }); };

/* CarPlay's IC_HIGH geometry for a request (null: the default), as
 * carplay_patch.js writes it: { w, h, mmw, mmh, safew, safeh, safex, safey }.
 * mapAlone: the build has the ShowUI URL edit (safe_area.js). */
function carplay(req, mapAlone) {
    var w = req ? req.w : DEFAULT.w, h = req ? req.h : DEFAULT.h;
    var s = req && req.safe ? req.safe : null;
    if (!s) { var d = safeArea.defaultSafe(w, h, mapAlone); s = { w: d.safew, h: d.safeh, x: d.safex, y: d.safey }; }
    return { w: w, h: h, mmw: Math.round(w * MM_DEFAULT.w / DEFAULT.w), mmh: Math.round(h * MM_DEFAULT.h / DEFAULT.h),
             safew: s.w, safeh: s.h, safex: s.x, safey: s.y };
}

/* The smallest stream at least as wide as the map, else the largest. */
function aaStream(w) {
    for (var i = 0; i < AA_STREAMS.length; i++) if (AA_STREAMS[i].w >= w) return AA_STREAMS[i];
    return AA_STREAMS[AA_STREAMS.length - 1];
}

/* Android Auto's cluster display for a request (null: the default) at a
 * density and turn-card setting: { codec: {res, w, h}, ui, safe (rects in
 * the stream), crop ("WxH:x,y,w,h", the part of the stream the decoder
 * scales to the map) }. */
function androidAuto(req, dpi, card) {
    var w = req ? req.w : DEFAULT.w, h = req ? req.h : DEFAULT.h;
    var st = aaStream(w);
    /* The UI at the map's shape, as wide as the stream, else as tall. */
    var ui = { x: 0, y: 0, w: st.w, h: floorEven(st.w * h / w) };
    if (ui.h > st.h) ui = { x: 0, y: 0, w: floorEven(st.h * w / h), h: st.h };
    var k = ui.w / w;
    var s = req && req.safe ? req.safe : null;
    if (!s) { var d = safeArea.defaultSafe(w, h, AA_SAFE_MAP_ALONE); s = { w: d.safew, h: d.safeh, x: d.safex, y: d.safey }; }
    /* Scaled down, and kept inside the UI, whose rows are rounded down to
     * even (a full-map safe area would otherwise end a row below it). */
    var safe = { x: Math.floor(s.x * k), y: Math.floor(s.y * k) };
    safe.w = Math.min(Math.floor(s.w * k), ui.w - safe.x);
    safe.h = Math.min(Math.floor(s.h * k), ui.h - safe.y);
    var below = st.h - ui.h;
    if (card !== 'hidden') return { codec: st, ui: ui, safe: safe, crop: cropText(st, ui) };
    /* Hidden: the UI is the whole stream and the safe area runs from its
     * top to where the shown layout's safe area ends on the cluster; the
     * crop takes the rows under the phone's card (about 0.62 x dpi rows
     * down, at least the rows the shown layout leaves under its UI), narrowed
     * and centred to keep the map's shape when too few are left. */
    var whole = { x: 0, y: 0, w: st.w, h: st.h };
    var hsafe = { x: safe.x, y: 0, w: safe.w, h: safe.y + safe.h + below };
    var cut = Math.max(below, Math.ceil((0.62 * dpi + 10) / 2) * 2), left = st.h - cut;
    var crop;
    if (left >= ui.h) crop = { x: 0, y: cut, w: ui.w, h: ui.h };
    else {
        var cw = Math.min(ui.w, Math.round(left * w / h / 2) * 2);
        crop = { x: Math.floor((ui.w - cw) / 4) * 2, y: cut, w: cw, h: left };
    }
    return { codec: st, ui: whole, safe: hsafe, crop: cropText(st, crop) };
}
function cropText(st, r) { return st.w + 'x' + st.h + ':' + r.x + ',' + r.y + ',' + r.w + ',' + r.h; }

/* The numbers aapd's Cinemo setup pool holds for the cluster display
 * (PATCH.md "Map size at runtime": aapd's ConfigCollector computes them
 * from aapd.conf the same way), in the file's order. */
function aaPool(g, dpi) {
    var ml = g.ui.x, mt = g.ui.y, mr = g.codec.w - g.ui.w - g.ui.x, mb = g.codec.h - g.ui.h - g.ui.y;
    var il = g.safe.x - g.ui.x, it = g.safe.y - g.ui.y;
    var ir = g.ui.w - il - g.safe.w, ib = g.ui.h - it - g.safe.h;
    /* WidthMargin, HeightMargin: HORIZONTAL/VERTICAL_MARGIN_SIZE less the
     * offset, which is the right and bottom margins. */
    return { res: g.codec.res, dpi: dpi, real_dpi: dpi, wm: mr, hm: mb,
             margins: [ml, mt, mr, mb], insets: [il, it, ir, ib] };
}

/* The file patchd writes for the request in effect (null: the default):
 * one "key value..." line each, whole numbers but for the owner, closed by
 * "end <seq>" so a reader can tell a whole file from a cut one. */
function fileText(req, seq, opts) {
    var cp = carplay(req, opts.mapAlone), aa = androidAuto(req, opts.dpi, opts.card), pool = aaPool(aa, opts.dpi);
    var c = /^(\d+)x(\d+):(\d+),(\d+),(\d+),(\d+)$/.exec(aa.crop);
    return [
        'wocsize ' + FILE_VERSION,
        'seq ' + seq,
        'owner ' + (req ? req.owner : '-'),
        'size ' + cp.w + ' ' + cp.h,
        'cp_mm ' + cp.mmw + ' ' + cp.mmh,
        'cp_safe ' + cp.safew + ' ' + cp.safeh + ' ' + cp.safex + ' ' + cp.safey,
        'aa_res ' + pool.res,
        'aa_stream ' + aa.codec.w + ' ' + aa.codec.h,
        'aa_dpi ' + pool.dpi + ' ' + pool.real_dpi,
        'aa_margins ' + pool.margins.join(' '),
        'aa_wmhm ' + pool.wm + ' ' + pool.hm,
        'aa_insets ' + pool.insets.join(' '),
        'aa_crop ' + [c[1], c[2], c[3], c[4], c[5], c[6]].join(' '),
        'end ' + seq,
    ].join('\n') + '\n';
}

/* What the status reports of the request in effect. */
function statusOf(req, owners) {
    return { size: (req ? req.w : DEFAULT.w) + 'x' + (req ? req.h : DEFAULT.h), owner: req ? req.owner : null,
             safe: req && req.safe ? rectText(req.safe) : null, waiting: owners.length > 1 ? owners.slice(0, -1) : [] };
}

module.exports = {
    DEFAULT: DEFAULT, MIN: MIN, MAX: MAX, FILE_VERSION: FILE_VERSION,
    parseRequest: parseRequest, sameRequest: sameRequest, Requests: Requests,
    carplay: carplay, androidAuto: androidAuto, aaPool: aaPool, fileText: fileText, statusOf: statusOf, rectText: rectText,
};
