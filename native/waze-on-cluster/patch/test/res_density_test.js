// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
/* `--mm density` (carplay_patch.js resFor, resState) on the synthetic
 * carplay of synthetic_carplay.js, which needs no copy of the unit's file:
 * a --res frame at the map area's pixel density lands in the IC_HIGH
 * immediates and reads back as patched, the default size gives the default
 * 138x61 mm, a --res at 138x61 mm still reads as patched, the synthetic
 * build's stock geometry still reads as original, and a physical size of
 * neither kind is not recognised. */
'use strict';

var synthetic = require('./synthetic_carplay.js');
var cp = require('../carplay_patch.js');

var fails = 0;
function ok(name, cond, detail) {
    process.stdout.write((cond ? 'ok   ' : 'FAIL ') + name + (cond || detail === undefined ? '' : ': ' + detail) + '\n');
    if (!cond) fails++;
}

var src = synthetic.build({}).buf;
var c = cp.classify(src);
ok('synthetic build: stock geometry reads as original', c.ok && c.res.state === 'original', JSON.stringify(c.res));

function patchedRes(g) {
    var e = cp.edited(src, c, src, 'high', undefined, g);
    var c2 = cp.classify(e.out);
    return { wrong: e.wrong, res: c2.res };
}

var g = cp.resFor('high', '840x608', undefined, 'density');
ok('840x608 --mm density: 107x77 mm', g.w === 840 && g.h === 608 && g.mmw === 107 && g.mmh === 77, JSON.stringify(g));
ok('840x608 --mm density: the default safe area scaled', g.safew === 389 && g.safeh === 466 && g.safex === 221 && g.safey === 91, JSON.stringify(g));
var r = patchedRes(g);
ok('840x608 --mm density: written and read back as patched', !r.wrong && r.res.state === 'patched' && r.res.res.w === 840 && r.res.res.mmw === 107,
    JSON.stringify(r));

g = cp.resFor('high', '840x608', '600x500+120+54', 'density');
r = patchedRes(g);
ok('840x608 --mm density with --safe: that safe area, patched', !r.wrong && r.res.state === 'patched' && r.res.res.safew === 600 && r.res.res.safex === 120,
    JSON.stringify(r));

g = cp.resFor('high', undefined, undefined, 'density');
ok('the default size --mm density: the default 138x61 mm', g.w === 1088 && g.h === 480 && g.mmw === 138 && g.mmh === 61, JSON.stringify(g));

g = cp.resFor('high', '1920x720', undefined, 'density');
ok('1920x720 --mm density: 244x92 mm', g.mmw === 244 && g.mmh === 92, JSON.stringify(g));
r = patchedRes(g);
ok('1920x720 --mm density: read back as patched', !r.wrong && r.res.state === 'patched', JSON.stringify(r));

g = cp.resFor('high', '840x608', undefined, undefined);
r = patchedRes(g);
ok('840x608 at 138x61 mm (no --mm): still patched', !r.wrong && r.res.state === 'patched' && r.res.res.mmw === 138, JSON.stringify(r));

g = cp.resFor('high', '840x608', undefined, 'density');
g.mmw = 120; g.mmh = 90;
var e = cp.edited(src, c, src, 'high', undefined, g);
ok('another physical size with view at 0,0: not stock, not ours (original or unknown, never patched)',
    cp.classify(e.out).res.state !== 'patched', JSON.stringify(cp.classify(e.out).res));

process.stdout.write(fails ? fails + ' failed\n' : 'all ok\n');
process.exit(fails ? 1 : 0);
