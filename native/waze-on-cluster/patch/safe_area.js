// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
/* safe_area.js — the safe areas CarPlay's patch advertises by default
 * (PATCH.md "Safe area"): carplay_patch.js plans them, patchd reports a
 * patch holding its build's default as such. No dependencies, so patchd
 * reads it without loading the patcher.
 *
 * The gauge mask stays in place whether ShowUI requests the map alone
 * or the full cluster page. Describe its usable rectangle in both cases.
 * The old 8 px strip centred Yandex's arrow but left only 4 pt at 2x
 * for any client laying out content in the safe area.
 *
 * Node 8.16.2 on the unit. */
'use strict';

var FRAME = { w: 1088, h: 480 };
var VISIBLE = { x: 286, y: 72, w: 504, h: 368 };

/* Scale both edges independently, as before. */
function defaultSafe(w, h) {
    var d = VISIBLE;
    var x0 = Math.round(d.x * w / FRAME.w), x1 = Math.max(Math.round((d.x + d.w) * w / FRAME.w), x0 + 2);
    var y0 = Math.round(d.y * h / FRAME.h), y1 = Math.round((d.y + d.h) * h / FRAME.h);
    return { safew: x1 - x0, safeh: y1 - y0, safex: x0, safey: y0 };
}

/* The default safe area, as "WxH+X+Y", of the advertised size res ("WxH"),
 * or null for a res that is not one. */
function defaultSafeKey(res) {
    var m = /^([0-9]+)x([0-9]+)$/.exec(res || '');
    if (!m) return null;
    var g = defaultSafe(parseInt(m[1], 10), parseInt(m[2], 10));
    return g.safew + 'x' + g.safeh + '+' + g.safex + '+' + g.safey;
}

module.exports = { defaultSafe: defaultSafe, defaultSafeKey: defaultSafeKey };
