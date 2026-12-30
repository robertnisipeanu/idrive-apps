// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
'use strict';
var cp = require('child_process');
var fs = require('fs');
var request = require('./patchd_request.js');
var path = require('path');
var tmp = require('./tmp.js');

var PATCHD = path.join(__dirname, '..', 'patchd.js');
var dir = tmp.dir();
var SOCK = path.join(dir, 'sock', 'patch.sock');
var CONF = path.join(dir, 'waze-on-cluster.local.conf');
var STATE = path.join(dir, 'map.state.conf');
var PROFILES = path.join(dir, 'profiles.json');
var SAVE_MS = 200;
var LOCAL = 'upload_kb_per_s = 3000\n';
fs.writeFileSync(CONF, LOCAL);

var ENV = require('./patchd_env.js')(dir, {
    WOC_PATCH_SOCK: SOCK,
    WOC_PATCH_GROUP: '',
    WOC_LOCAL_CONF: CONF,
    WOC_STATE_DIR: dir,
    WOC_MAP_SAVE_MS: String(SAVE_MS),
    WOC_SAVE_RETRY_MS: '300',
});
var out = '';
var p = null;
function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
async function start() {
    var n = out.split('patchd listening').length;
    p = cp.spawn(process.execPath, [PATCHD], { env: ENV, stdio: ['ignore', 'pipe', 'pipe'] });
    p.stdout.on('data', function (d) { out += d; });
    p.stderr.on('data', function (d) { out += d; });
    for (var t = 0; t < 5000 && out.split('patchd listening').length <= n; t += 50) await sleep(50);
}
async function stop(signal) {
    var c = p;
    c.kill(signal);
    await new Promise(function (resolve) { c.on('exit', resolve); });
}

function askAll(list, pred) { return request(SOCK, list, pred); }
function ask(obj) { return askAll([obj]).then(function (r) { return r[0]; }); }
/* The settings the render reads: map.state.conf as key -> number, and its keys in order. */
function state() {
    var s = {};
    fs.readFileSync(STATE, 'utf8').split('\n').forEach(function (l) {
        var m = /^(\w+) = (-?\d+)$/.exec(l);
        if (m) s[m[1]] = Number(m[2]);
    });
    return s;
}
function profiles() { var t = fs.readFileSync(PROFILES, 'utf8'); try { return JSON.parse(t); } catch (e) { throw new Error(e.message + ': ' + t); } }
function settings(cluster, hud, pct, x, y, keep, hideSport) {
    return { cluster: cluster, hud: hud, hud_width_pct: pct, hud_offset_x: x, hud_offset_y: y, hud_keep_shown: keep || 0,
             hud_hide_sport: hideSport || 0 };
}
function same(a, b) { return JSON.stringify(a) === JSON.stringify(b); }
/* For a check that nothing is written: past the save's delay. */
function saved() { return sleep(SAVE_MS + 150); }
/* For a check that something is written: until it holds, at most 10 s
 * (a save syncs the disk, which can take long on a busy machine). */
async function when(cond) {
    for (var end = Date.now() + 10000; ;) {
        var v = false;
        try { v = !!cond(); } catch (e) {}
        if (v || Date.now() > end) return v;
        await sleep(20);
    }
}

module.exports = {
    CONF, LOCAL, STATE, PROFILES, SAVE_MS, start, stop, ask, askAll, state, profiles, settings, same, saved, sleep, when,
    get child() { return p; },
    get log() { return out; },
};
