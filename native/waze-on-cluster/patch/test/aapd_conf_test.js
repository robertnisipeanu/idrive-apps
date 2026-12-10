#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
/* aapd_conf.js without unit firmware: geometry edits, TCP_BUFFER_5_GHZ
 * raising (when present and below 256), recognition of current and earlier
 * geometry-only edits, and otherFile/check boundaries.
 *
 *   node aapd_conf_test.js
 */
'use strict';

var conf = require('../aapd_conf.js');

var fails = 0;
function ok(name, cond, detail) {
    process.stdout.write((cond ? 'ok   ' : 'FAIL ') + name + (detail !== undefined && !cond ? '  — ' + detail : '') + '\n');
    if (!cond) fails++;
}

function sample(extra) {
    return JSON.stringify(Object.assign({
        SCREENS: {
            KOMBI_DISPLAY: {
                DIMENSIONS: {
                    '12.3': {
                        SA_WIDTH: 74.6,
                        SA_HEIGHT: 64.11,
                        SA_WIDTHPIXELS: 612,
                        SA_HEIGHTPIXELS: 526,
                        SA_OFFSET_LEFTPIXELS: 514,
                        SA_OFFSET_TOPPIXELS: 192,
                        SA_PHYSICALDENSITY: 208,
                    },
                },
                CODEC_SUPPORTED: { '12.3': ['HIGH_1080P'] },
                CODEC_DEFINITION: {
                    HIGH_1080P: {
                        CODEC_WIDTH: 1920,
                        CODEC_HEIGHT: 1080,
                        HORIZONTAL_MARGIN_SIZE: 0,
                        VERTICAL_MARGIN_SIZE: 184,
                        REPORTED_SCREEN_DENSITY: 200,
                        REAL_SCREEN_DENSITY: 208,
                        OFFSET_LEFT_TARGET_VIEWPORT: 0,
                        OFFSET_TOP_TARGET_VIEWPORT: 4,
                        WIDTH_TARGET_VIEWPORT: 1920,
                        HEIGHT_TARGET_VIEWPORT: 896,
                    },
                },
            },
        },
        PING_TIMEOUT_5_GHZ: 3,
        TCP_BUFFER_2_4_GHZ: 32,
        TCP_BUFFER_5_GHZ: 16,
        RACK_MODE: false,
    }, extra || {}), null, 2) + '\n';
}

var base = sample();
ok('check accepts a stock-like aapd.conf', conf.check(base) === null, conf.check(base));

/* Every density and card raises TCP_BUFFER_5_GHZ from 16 to 256, leaves
 * TCP_BUFFER_2_4_GHZ untouched, is recognised by edited(), and passes otherFile(). */
var every = true;
conf.DENSITIES.forEach(function (d) {
    conf.CARDS.forEach(function (cd) {
        var out = conf.transform(base, d, cd), j = JSON.parse(out), e = conf.edited(base, out);
        if (j.TCP_BUFFER_5_GHZ !== conf.TCP_BUFFER_5_GHZ || j.TCP_BUFFER_2_4_GHZ !== 32 ||
            !e || e.dpi !== d || e.card !== cd || conf.otherFile(out, base) !== null) every = false;
    });
});
ok('every density and card raises TCP_BUFFER_5_GHZ to ' + conf.TCP_BUFFER_5_GHZ + ' and is recognised', every);

/* Already >= 256: kept as shipped. */
[256, 512].forEach(function (v) {
    var orig = sample({ TCP_BUFFER_5_GHZ: v }), out = conf.transform(orig, 180, 'shown');
    ok('TCP_BUFFER_5_GHZ ' + v + ': kept as shipped', JSON.parse(out).TCP_BUFFER_5_GHZ === v &&
        !!conf.edited(orig, out) && conf.otherFile(out, orig) === null);
});

/* Absent TCP_BUFFER_5_GHZ (other firmware): still accepted and transformed. */
var noTcp = base.replace(/^\s*"TCP_BUFFER_5_GHZ":\s*16,\n/m, '');
var noTcpOut = conf.transform(noTcp, 200, 'hidden');
ok('absent TCP_BUFFER_5_GHZ: check and transform succeed without adding it',
    conf.check(noTcp) === null && !('TCP_BUFFER_5_GHZ' in JSON.parse(noTcpOut)) &&
    JSON.stringify(conf.edited(noTcp, noTcpOut)) === JSON.stringify({ dpi: 200, card: 'hidden' }) &&
    conf.otherFile(noTcpOut, noTcp) === null);

/* Earlier releases wrote the geometry without changing TCP_BUFFER_5_GHZ:
 * edited() and confNotOriginal (edited(x, x)) still recognise them. */
var cur = conf.transform(base, 220, 'hidden');
var earlier = cur.replace('"TCP_BUFFER_5_GHZ": ' + conf.TCP_BUFFER_5_GHZ, '"TCP_BUFFER_5_GHZ": 16');
ok('earlier geometry-only edit (TCP_BUFFER_5_GHZ 16): recognised by edited() and edited(x, x)',
    JSON.stringify(conf.edited(base, earlier)) === JSON.stringify({ dpi: 220, card: 'hidden' }) &&
    JSON.stringify(conf.edited(earlier, earlier)) === JSON.stringify({ dpi: 220, card: 'hidden' }));
ok('current edit (TCP_BUFFER_5_GHZ ' + conf.TCP_BUFFER_5_GHZ + '): recognised by edited(x, x)',
    JSON.stringify(conf.edited(cur, cur)) === JSON.stringify({ dpi: 220, card: 'hidden' }));
ok('stock file is not recognised as our edit', conf.edited(base, base) === null);

/* Foreign TCP_BUFFER_5_GHZ value or other foreign keys are rejected. */
var foreignBuf = cur.replace('"TCP_BUFFER_5_GHZ": ' + conf.TCP_BUFFER_5_GHZ, '"TCP_BUFFER_5_GHZ": 999');
ok('foreign TCP_BUFFER_5_GHZ value: rejected by edited(), accepted by otherFile()',
    conf.edited(base, foreignBuf) === null && conf.otherFile(foreignBuf, base) === null);
var foreign24 = cur.replace('"TCP_BUFFER_2_4_GHZ": 32', '"TCP_BUFFER_2_4_GHZ": 64');
ok('foreign TCP_BUFFER_2_4_GHZ value: rejected by edited() and otherFile()',
    conf.edited(base, foreign24) === null && conf.otherFile(foreign24, base) === 'TCP_BUFFER_2_4_GHZ differs');
var foreignPing = cur.replace('"PING_TIMEOUT_5_GHZ": 3', '"PING_TIMEOUT_5_GHZ": 9');
ok('foreign PING_TIMEOUT_5_GHZ value: rejected by otherFile()',
    conf.otherFile(foreignPing, base) === 'PING_TIMEOUT_5_GHZ differs');

process.stdout.write(fails ? ('\n' + fails + ' check(s) failed\n') : '\nall checks passed\n');
process.exit(fails ? 1 : 0);
