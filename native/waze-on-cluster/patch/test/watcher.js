// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
'use strict';
/* The watcher a test runs as waze-on-cluster-recovery.service does, and a
 * boot step as waze-on-cluster-boot.service and waze-on-cluster-aa-boot.service
 * do: the native ones (woc-recovery) when WOC_WATCHER names its build (make
 * test builds it for the host), else recovery.js's own.
 *
 *   var w = require('./watcher.js');
 *   w.command(env)            {file, args, env}: the watcher to spawn, with env
 *   w.implementations()       [{name: 'js' | 'native', command(env),
 *                             boot(env, service)}]: each at hand, for a test
 *                             that runs both
 */
var path = require('path');
var crypto = require('crypto');

var RECOVERY = path.join(__dirname, '..', 'recovery.js');

function js(env) { return { file: process.execPath, args: [RECOVERY], env: env }; }
function jsBoot(env, service) { return { file: process.execPath, args: [RECOVERY, 'boot', service], env: env }; }

/* woc-recovery runs recovery.js (its watcher-start and restore, a boot it
 * hands over) with this Node */
function native(env) {
    return { file: process.env.WOC_WATCHER, args: [], env: Object.assign({}, env, { WOC_NODE: process.execPath, WOC_RECOVERY_JS: RECOVERY }) };
}
function nativeBoot(env, service) {
    return { file: process.env.WOC_WATCHER, args: ['boot', service], env: Object.assign({}, env, { WOC_NODE: process.execPath, WOC_RECOVERY_JS: RECOVERY }) };
}

function command(env) { return process.env.WOC_WATCHER ? native(env) : js(env); }

function implementations() {
    return [{ name: 'js', command: js, boot: jsBoot }].concat(process.env.WOC_WATCHER ? [{ name: 'native', command: native, boot: nativeBoot }] : []);
}

/* A synthetic binary (no ELF, so no build-id): its original, and a patch of
 * a few bytes, the size of one of ours. */
function synthetic(seed) {
    const h = crypto.createHash('sha512').update(seed).digest(), out = Buffer.alloc(65536);
    for (let i = 0; i < out.length; i++) out[i] = h[i % h.length] ^ (i & 0xff);
    const patched = Buffer.from(out);
    [100, 2000, 30000].forEach((o) => { patched[o] ^= 0xff; });
    return { original: out, patched };
}

module.exports = { synthetic: synthetic, command: command, implementations: implementations, RECOVERY: RECOVERY };
