#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
/* Mutation test of carplay_locate.js on the reference build (CARPLAY_BIN,
 * carplay 22.28.3, checked by SHA-256): each case perturbs a copy of the
 * build in memory the way another build could differ (code at other
 * addresses, a function or string duplicated, a check byte changed, a decoy
 * switch, a third geometry builder, inlining, a changed field layout, a
 * relocation or a merged string over an edit site) and the locator must
 * either find every site where it really is or refuse the build. A located
 * build with any site elsewhere is a failure. The map URL and ShowUI URL
 * edits, which a build may lack, are likewise found where they really are or
 * not found, in each of those and in perturbations of their own sites.
 * Nothing is written to disk.
 *
 *   CARPLAY_BIN=<copy of /usr/bin/carplay> node mutation_test.js
 */
'use strict';

var fs = require('fs');
var crypto = require('crypto');
var locator = require('../carplay_locate.js');
var mutations = require('./carplay_mutations.js');

var REF_SHA = 'ddb33e33161387c6479c391684b3d019b0de54ecfcee8d6877eca94aa62f3e50';
var SRC = process.env.CARPLAY_BIN || '';
if (!fs.existsSync(SRC)) { process.stdout.write('SKIP: set CARPLAY_BIN to a copy of the unit\'s /usr/bin/carplay (carplay 22.28.3)\n'); process.exit(0); }
var REF = fs.readFileSync(SRC);
if (crypto.createHash('sha256').update(REF).digest('hex') !== REF_SHA) { process.stdout.write('SKIP: CARPLAY_BIN is not carplay 22.28.3\n'); process.exit(0); }

var ok = require('./checks.js')();
function json(x) { return JSON.stringify(x); }

var M = mutations(REF), CASES = M.CASES, EXPECT = M.EXPECT, sites = M.sites, MAP = M.LOC.mapurl, SHOW = M.LOC.showui, FPS = M.LOC.fps;
ok('reference build located, mutation anchors found', M.LOC.ok);

var tally = { correct: 0, refused: 0, WRONG: 0 };
CASES.forEach(function (t) {
    var b = Buffer.from(REF), out;
    try { out = t[1](b) || b; } catch (e) { ok(t[0] + ': mutation built', false, e.message); return; }
    var loc = locator.locate(out), want = t[3] || EXPECT, got = loc.ok ? sites(loc) : null;
    var outcome = !loc.ok ? 'refused' : json(got) === json(want) ? 'correct' : 'WRONG';
    tally[outcome]++;
    ok(t[0] + ': ' + outcome + (outcome === 'refused' ? ' (' + loc.reason + ')' : ''), t[2].indexOf(outcome) >= 0,
        'allowed ' + t[2].join('/') + (got ? '; got ' + json(got) + ', want ' + json(want) : ''));
    /* code and data moved: the map URL sites move with them */
    var d = want.slot - EXPECT.slot, m = loc.mapurl;
    ok(t[0] + ': the map URL edit ' + (m.ok ? 'found where it is' : 'not found (' + m.reason + ')'), !m.ok || (m.slot === MAP.slot + d && m.lea === MAP.lea + d),
        json([m.slot, m.lea]));
    var u = loc.showui;
    ok(t[0] + ': the ShowUI URL edit ' + (u.ok ? 'found where it is' : 'not found (' + u.reason + ')'), !u.ok || (u.str === SHOW.str + d && u.call === SHOW.call + d),
        json([u.str, u.call]));
    var f = loc.fps;
    ok(t[0] + ': the max FPS edit ' + (f.ok ? 'found where it is' : 'not found (' + f.reason + ')'), !f.ok || f.site === FPS.site + d, json(f.site));
});

function optionalCases(name, key, cases, correct) {
    var tally = { correct: 0, refused: 0, WRONG: 0 };
    cases.forEach(function (t) {
        var b = Buffer.from(REF), out, label = name + ', ' + t[0];
        try { out = t[1](b) || b; } catch (e) { ok(label + ': mutation built', false, e.message); return; }
        var loc = locator.locate(out), edit = loc[key];
        var outcome = !edit.ok ? 'refused' : t[3] && correct(edit, t[3]) ? 'correct' : 'WRONG';
        var coreRefused = key === 'showui' && !!t[4];
        tally[outcome]++;
        ok(label + ': ' + outcome + (outcome === 'refused' ? ' (' + edit.reason + ')' : '') + (coreRefused ? '' : ', the other edits found'),
            t[2].indexOf(outcome) >= 0 && loc.ok === !coreRefused, 'allowed ' + t[2].join('/') + '; ' + json([loc.reason, edit]));
    });
    process.stdout.write('\n' + cases.length + ' ' + name + ' mutations: ' + tally.correct + ' located correctly, ' + tally.refused + ' refused, ' + tally.WRONG + ' located wrongly\n');
}
optionalCases('map URL', 'mapurl', M.MAP_CASES, function (m, want) {
    return m.slot === MAP.slot && m.lea === MAP.lea && m.slotIs === want.slotIs && m.leaIs === want.leaIs;
});
optionalCases('ShowUI URL', 'showui', M.SHOWUI_CASES, function (u, want) {
    return u.str === SHOW.str && u.call === SHOW.call && u.strIs === want.strIs && u.callIs === want.callIs;
});
optionalCases('max FPS', 'fps', M.FPS_CASES, function (f, want) {
    return f.site === FPS.site && f.is === want.is && f.stockBytes === FPS.stockBytes;
});
process.stdout.write('\n' + CASES.length + ' mutations: ' + tally.correct + ' located correctly, ' + tally.refused + ' refused, ' + tally.WRONG + ' located wrongly\n');
process.stdout.write(ok.fails ? ('\n' + ok.fails + ' check(s) failed\n') : '\nall checks passed\n');
process.exit(ok.fails ? 1 : 0);
