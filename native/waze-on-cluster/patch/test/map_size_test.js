#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 sorinacio
/* map_size.js: the default is the geometry the patch writes today (CarPlay:
 * carplay_patch.js's 1088x480 at 138x61 mm with safe_area.js's default;
 * Android Auto: aapd_conf.js's stream, UI, safe area and crop at every
 * density and turn-card setting), requests are checked, the newest live
 * one is in effect and the one under it comes back, and the file holds
 * the numbers aapd's ConfigCollector would compute from that aapd.conf;
 * the files the render's tests read are the ones it writes.
 *
 *   node map_size_test.js
 */
'use strict';

var fs = require('fs');
var path = require('path');
var ms = require('../map_size.js');
var aapdConf = require('../aapd_conf.js');
var safeArea = require('../safe_area.js');

var fails = 0;
function ok(name, cond, detail) {
    process.stdout.write((cond ? 'ok   ' : 'FAIL ') + name + (detail !== undefined && !cond ? '  — ' + detail : '') + '\n');
    if (!cond) fails++;
}
function eq(name, a, b) { ok(name, JSON.stringify(a) === JSON.stringify(b), JSON.stringify(a) + ' != ' + JSON.stringify(b)); }

/* CarPlay's default: what carplay_patch.js resFor('high') writes. */
[true, false].forEach(function (mapAlone) {
    var d = safeArea.defaultSafe(1088, 480, mapAlone);
    eq('carplay default (mapAlone ' + mapAlone + ')', ms.carplay(null, mapAlone),
       { w: 1088, h: 480, mmw: 138, mmh: 61, safew: d.safew, safeh: d.safeh, safex: d.safex, safey: d.safey });
});

/* Android Auto's default: aapd_conf.js's GEOMETRY and srcCrop. */
aapdConf.DENSITIES.forEach(function (dpi) {
    aapdConf.CARDS.forEach(function (card) {
        var g = ms.androidAuto(null, dpi, card), want = aapdConf.GEOMETRY[card];
        var same = g.codec.w === want.codec.w && g.codec.h === want.codec.h && JSON.stringify(g.ui) === JSON.stringify(want.ui) &&
            JSON.stringify(g.safe) === JSON.stringify(want.safe) && g.crop === aapdConf.srcCrop(card, dpi);
        if (!same) ok('android auto default at ' + dpi + ' dpi, card ' + card, false, JSON.stringify(g) + ' crop want ' + aapdConf.srcCrop(card, dpi));
    });
});
ok('android auto default equals aapd_conf.js at every density and card', fails === 0);

/* The pool numbers: aapd's formulas (margins left/top = OFFSET_*, right/bottom
 * = *_MARGIN_SIZE - left/top; insets = the safe area less the offset, the
 * rest of the viewport) on aapd_conf.js's edit. */
(function () {
    var g = ms.androidAuto(null, 180, 'shown'), p = ms.aaPool(g, 180);
    /* 1280x720, UI 1280x564 at 0,0, safe 592x432 at 336,84 (aapd_conf.js) */
    eq('pool at the default', p, { res: 2, dpi: 180, real_dpi: 180, wm: 0, hm: 156, margins: [0, 0, 0, 156], insets: [336, 84, 352, 48] });
})();

/* Requests. */
eq('release', ms.parseRequest({ cmd: 'map-size', w: null }), { release: true });
ok('owner required', !!ms.parseRequest({ w: 1088, h: 480 }).err);
ok('odd width refused', !!ms.parseRequest({ w: 1087, h: 480, owner: 'a' }).err);
ok('too wide refused', !!ms.parseRequest({ w: 1922, h: 480, owner: 'a' }).err);
ok('not a number refused', !!ms.parseRequest({ w: '1088', h: 480, owner: 'a' }).err);
ok('safe outside refused', !!ms.parseRequest({ w: 1088, h: 480, safe: '504x368+600+72', owner: 'a' }).err);
ok('safe too small refused', !!ms.parseRequest({ w: 1088, h: 480, safe: '6x368+534+72', owner: 'a' }).err);
eq('safe full', ms.parseRequest({ w: 1632, h: 720, safe: 'full', owner: 'a' }).safe, { w: 1632, h: 720, x: 0, y: 0 });
eq('a request', ms.parseRequest({ w: 1632, h: 720, safe: '504x440+286+0', owner: 'robertn_fullview' }),
   { w: 1632, h: 720, safe: { w: 504, h: 440, x: 286, y: 0 }, owner: 'robertn_fullview' });

var r = new ms.Requests(), A = {}, B = {}, C = {};
ok('none: default', r.current() === null);
r.ask(A, { w: 1088, h: 480, safe: null, owner: 'a' });
r.ask(B, { w: 1632, h: 720, safe: null, owner: 'b' });
ok('newest wins', r.current().owner === 'b');
r.ask(A, { w: 1200, h: 480, safe: null, owner: 'a' });
ok('asking again makes it the newest', r.current().owner === 'a' && r.current().w === 1200);
ok('one request a holder', r.owners().join() === 'b,a');
ok('release of the newest', r.release(A).owner === 'a' && r.current().owner === 'b');
ok('release without a request', r.release(C) === null);
ok('the last goes: default', r.release(B).owner === 'b' && r.current() === null);

/* Other sizes. */
(function () {
    var g = ms.androidAuto({ w: 1632, h: 720, safe: null, owner: 'x' }, 180, 'shown');
    eq('1632x720: 1920x1080 stream, UI at the map shape', [g.codec.res, g.codec.w, g.codec.h, g.ui], [3, 1920, 1080, { x: 0, y: 0, w: 1920, h: 846 }]);
    ok('1632x720: safe inside the UI', g.safe.x + g.safe.w <= g.ui.w && g.safe.y + g.safe.h <= g.ui.h);
    var c = ms.carplay({ w: 1632, h: 720, safe: null, owner: 'x' }, true);
    eq('1632x720 carplay mm at the panel pitch', [c.mmw, c.mmh], [207, 92]);
    var t = ms.androidAuto({ w: 600, h: 400, safe: null, owner: 'x' }, 180, 'shown');
    eq('600x400: 800x480 stream, as tall as it', [t.codec.res, t.ui], [1, { x: 0, y: 0, w: 720, h: 480 }]);
    var hid = ms.androidAuto({ w: 1632, h: 720, safe: null, owner: 'x' }, 300, 'hidden');
    ok('hidden: whole stream, crop under the card', hid.ui.h === 1080 && /^1920x1080:\d+,234,/.test(hid.crop), hid.crop);
    /* A full-map safe area at a size whose UI rows round down: inside the
     * UI, so no inset is negative. */
    var full = ms.androidAuto({ w: 1632, h: 720, safe: { w: 1632, h: 720, x: 0, y: 0 }, owner: 'x' }, 180, 'shown');
    eq('safe full at 1632x720: no inset', ms.aaPool(full, 180).insets, [0, 0, 0, 0]);
    var sizes = [[16, 16], [600, 400], [1000, 480], [1088, 480], [1280, 720], [1632, 720], [1920, 720], [1920, 1080], [640, 1080]];
    var bad = sizes.filter(function (s) {
        return ['shown', 'hidden'].some(function (card) {
            var g = ms.androidAuto({ w: s[0], h: s[1], safe: { w: s[0], h: s[1], x: 0, y: 0 }, owner: 'x' }, 180, card), p = ms.aaPool(g, 180);
            return p.insets.concat(p.margins).some(function (n) { return n < 0; });
        });
    });
    ok('no negative inset or margin with a full-map safe area at any size', bad.length === 0, JSON.stringify(bad));
})();

/* The file: whole, the default's numbers, the seq twice. */
(function () {
    var text = ms.fileText(null, 7, { mapAlone: true, dpi: 180, card: 'shown' });
    var lines = text.trim().split('\n');
    ok('file starts with its version', lines[0] === 'wocsize ' + ms.FILE_VERSION);
    ok('file ends with end <seq>', lines[lines.length - 1] === 'end 7' && lines[1] === 'seq 7');
    ok('file default size', lines.indexOf('size 1088 480') >= 0);
    ok('file default owner', lines.indexOf('owner -') >= 0);
    ok('file default crop', lines.indexOf('aa_crop 1280 720 0 0 1280 564') >= 0, text);
    ok('file every number whole', lines.every(function (l) { return /^(owner \S+|[a-z_]+( \d+)+)$/.test(l); }), text);
})();

/* The files the render's tests read (test/map_size_file_test.cpp,
 * test/video_producer_test.cpp) are fileText's. */
[['map-size-default.txt', null, 7, 180, 'shown'],
 ['map-size-1000x480-hidden.txt', { w: 1000, h: 480, safe: null, owner: 'nav.app' }, 8, 300, 'hidden'],
 ['map-size-1632x720.txt', { w: 1632, h: 720, safe: null, owner: 'robertn_fullview' }, 12, 180, 'shown']].forEach(function (c) {
    var file = path.join(__dirname, '..', '..', 'test', 'data', c[0]);
    ok('the render\'s test/data/' + c[0] + ' is fileText\'s',
       fs.readFileSync(file, 'utf8') === ms.fileText(c[1], c[2], { mapAlone: true, dpi: c[3], card: c[4] }));
});

process.stdout.write(fails ? fails + ' failed\n' : 'all passed\n');
process.exit(fails ? 1 : 0);
