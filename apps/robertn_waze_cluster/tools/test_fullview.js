// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
'use strict';
/**
 * Drives src/fullview.js (the map on the whole cluster) with a fake
 * cluster-render client, a fake Vehicle2 and fake glyphs, and checks
 * src/ttf_glyphs.js on a TrueType font of this machine when it has one.
 *
 *   node tools/test_fullview.js
 *
 * Covers: off by default and with the map off on the cluster; on, the map
 * hosted on the panel with the dials' mask and the speed shown only once
 * cluster-render can draw both and a speed was read; the speed as the stock
 * speedometer reads it; back to BMW's window when no speed comes for
 * STALE_MS, when the service cannot mask or draw text, and when the BMW
 * font cannot be read; a standstill (no change to tell) kept by the polled
 * reads; off again closes the connection; the line under the box for each
 * state, the host's own state included.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const EventEmitter = require('events');

const SRC = path.join(__dirname, '..', 'src');
const fv = require(path.join(SRC, 'fullview.js'));
const ttf = require(path.join(SRC, 'ttf_glyphs.js'));
const text = require(path.join(SRC, 'cluster_render_text.js'));

let checks = 0;
const ok = (cond, msg) => { checks++; assert(cond, msg); };
const eq = (got, want, msg) => { checks++; assert.deepStrictEqual(got, want, msg); };

class FakeCr extends EventEmitter {
    constructor(app) {
        super();
        FakeCr.last = this;
        this.app = app;
        this.ready = false;
        this.hostLayers = true;
        this.hostMask = true;
        this.texts = true;
        this.refs = 1;
        this.layers = new Map();
        this.hosts = new Map();
        this.connected = 0;
        this.closed = 0;
    }
    connect() { this.connected++; }
    close() { this.closed++; this.ready = false; }
    font(o) { const r = this.refs++; this.layers.set(r, { kind: 'font', o }); return r; }
    text(o) { const r = this.refs++; this.layers.set(r, { kind: 'text', o, text: '', visible: o.visible !== false }); return r; }
    setText(r, s) { this.layers.get(r).text = s; return true; }
    textStyle() {}
    set(r, o) { if ('visible' in o) this.layers.get(r).visible = o.visible; }
    host(into, o) { this.hosts.set(o.target, Object.assign({ into }, o)); return true; }
    unhost(t) { this.hosts.delete(t); }
    drop(r) { this.layers.delete(r); }
    hello(flags) { Object.assign(this, flags); this.ready = true; this.emit('ready'); }
    texts_() { return [...this.layers.values()].filter((l) => l.kind === 'text'); }
}

/* glyphs of a fake font: every char a filled 10x20 box above the baseline */
const fakeTtf = {
    BMW_FONT: '/fake/BMWTARG.ttf',
    missing: false,
    opened: [],
    open(p) { this.opened.push(p); return this.missing ? { font: null, error: 'ENOENT' } : { font: {}, error: '' }; },
    glyph(font, ch, px) { return { w: 10, h: 20, left: 0, top: -20, advance: 12, pixels: Buffer.alloc(200, 255) }; }
};

function rig() {
    const r = { state: '', now: 1000, intervals: [], logs: [] };
    r.speed = { value: null, fail: false, subs: [] };
    r.someip = {
        buildTypedProxy: (iface, inst) => {
            r.proxyFor = [iface, inst];
            return Promise.resolve({
                init: () => Promise.resolve(),
                waitUntilAvailable: () => Promise.resolve(),
                statusCarSpeed2: {
                    subscribe: (cb) => { r.speed.subs.push(cb); return Promise.resolve(); },
                    getValue: () => (r.speed.fail || !r.speed.value ? Promise.reject(new Error('no value')) : Promise.resolve(r.speed.value))
                }
            });
        }
    };
    const log = { info: (m) => r.logs.push('info: ' + m), warn: (m) => r.logs.push('warn: ' + m) };
    r.view = new fv.FullView({
        log, someipBuilders: r.someip, ClusterRender: FakeCr, text, ttf: fakeTtf, stateFile: '/fake/map.state.conf',
        readFile: () => { if (r.state === null) throw new Error('ENOENT'); return r.state; }, now: () => r.now,
        setInterval: (fn, ms) => { r.intervals.push({ fn, ms }); return r.intervals.length; }, clearInterval: () => {}
    });
    r.tick = () => r.intervals.forEach((i) => i.fn());
    r.flush = () => new Promise((res) => setImmediate(res));
    r.send = (kmh) => r.speed.subs.forEach((cb) => cb({ speedVehicleCentreOfGravity: Math.round(kmh / 0.015625) }));
    return r;
}

const visible = (cr) => cr.texts_().filter((l) => l.visible).length;

async function main() {
    /* ---- the shown speed and the value ---- */
    eq([0, 0.5, 0.8, 50, 100, 130].map(fv.shownKmh), [0, 0, 2, 53, 104, 135], 'the speed as the stock speedometer reads');
    eq(fv.speedOf({ speedVehicleCentreOfGravity: 3200 }), 50, '3200 steps: 50 km/h');
    eq([fv.speedOf({ speedVehicleCentreOfGravity: 65535 }), fv.speedOf({ speedVehicleCentreOfGravity: 25601 }), fv.speedOf(null), fv.speedOf({})],
        [null, null, null, null], 'no speed: unknown, past 400 km/h, no value');
    eq(fv.readSettings('cluster = 1\ncluster_view=1\nhud = 0\n junk\n'), { cluster: 1, cluster_view: 1, hud: 0 }, 'the settings file');

    /* ---- off ---- */
    let r = rig();
    r.state = 'cluster = 1\nhud = 0\n';
    r.view.start();
    ok(!FakeCr.last || FakeCr.last.connected === 0, 'off by default: no connection');
    eq(r.view.setting(), false, 'the setting: off');
    r.state = 'cluster = 0\ncluster_view = 1\n';
    r.tick();
    eq(r.view.status().want, false, 'the map off on the cluster: no full view');
    eq(r.view.setting(), true, 'the setting itself is on');

    /* ---- on ---- */
    FakeCr.last = null;
    r = rig();
    r.state = 'cluster = 1\ncluster_view = 1\n';
    r.view.start();
    await r.flush();
    const cr = FakeCr.last;
    ok(cr && cr.connected === 1 && cr.app === 'robertn_waze_cluster', 'on: connected to cluster-render as the app');
    eq(r.proxyFor, ['de.bmw.infotainment.vehicle.Vehicle2', '1'], 'the speed from Vehicle2');
    eq(cr.hosts.size, 0, 'not connected yet: nothing hosted');
    eq([r.view.status().code, fv.statusText(r.view.status())], ['render', 'Waiting for Cluster renderer'], 'not connected: the line says so');
    cr.hello({});
    eq([r.view.status().why, cr.hosts.size, cr.texts_().length], ['no speed', 0, 0], 'connected, no speed: BMW\'s window, no layers made');
    eq(fv.statusText(r.view.status()), 'No speed from the car', 'the line: no speed');
    let changes = 0;
    r.view.on('change', () => { changes++; });
    r.send(50);
    ok(changes >= 1 && r.view.status().code === '', 'shown: told, with the code already cleared');
    eq(fv.statusText(r.view.status()), 'Waiting: \u2014', 'hosted, cluster-render not heard yet');
    cr.emit('hosting', 'map', { state: 'waiting', reason: 'panel is not on screen (off)' });
    eq(fv.statusText(r.view.status()), 'Waiting: panel is not on screen (off)', 'a waiting host: cluster-render\'s reason');
    cr.emit('hosting', 'hud', { state: 'live' });
    eq(r.view.status().hosting.state, 'waiting', 'another target\'s host: not this one');
    cr.emit('hosting', 'map', { state: 'live' });
    eq(fv.statusText(r.view.status()), 'On the whole cluster', 'live: on the whole cluster');
    const h = cr.hosts.get('map');
    ok(h && h.into === 'panel' && h.mask_mode === 1 && h.mask_feather === 52 && h.w === 1632 && h.h === 540 &&
        h.src_w === 1088 && h.src_h === 360, 'a speed: the map hosted on the panel with the dials\' mask');
    eq(cr.texts_().length, 4, 'the speed, the unit and their shadows');
    eq(visible(cr), 4, 'all shown');
    eq(cr.texts_().map((l) => l.text).sort(), ['53', '53', 'km/h', 'km/h'], 'the speed as the stock speedometer reads it, and km/h');
    ok(cr.texts_().every((l) => l.o.target === 'panel' && l.o.klass === 'overlay' && l.o.x >= h.x && l.o.y >= h.y &&
        l.o.x + l.o.w <= h.x + h.w && l.o.y + l.o.h <= h.y + h.h), 'the layers inside the host\'s rect, so they anchor it');
    eq([...cr.layers.values()].filter((l) => l.kind === 'font').length, 4, 'four fonts: the digits, the unit and their shadows');

    /* ---- a standstill: no change told, the polled reads keep it ---- */
    r.speed.value = { speedVehicleCentreOfGravity: 0 };
    r.now += 1500;
    r.tick();
    await r.flush();
    await r.flush();
    r.now += 1500;
    r.tick();
    await r.flush();
    ok(r.view.status().shown && cr.hosts.has('map'), 'read every poll: still shown at a standstill');
    eq(cr.texts_().filter((l) => /^\d+$/.test(l.text)).map((l) => l.text), ['0', '0'], 'the standstill reads 0');

    /* ---- no speed for STALE_MS: BMW's window ---- */
    r.speed.fail = true;
    r.now += fv.STALE_MS + 100;
    r.tick();
    await r.flush();
    eq([r.view.status().shown, cr.hosts.has('map'), visible(cr)], [false, false, 0], 'a stale speed: unhosted, the layers hidden');
    r.speed.fail = false;
    r.send(80);
    eq([r.view.status().shown, cr.hosts.has('map'), visible(cr)], [true, true, 4], 'the speed back: shown again');
    eq(cr.texts_().length, 4, 'the same layers, none made again');

    /* ---- a service that cannot mask: BMW's window ---- */
    cr.hello({ hostMask: false });
    eq([r.view.status().shown, cr.hosts.has('map')], [false, false], 'no host_mask: unhosted');
    ok(/cannot host/.test(r.view.status().why), 'and says why');
    eq([r.view.status().hosting, fv.statusText(r.view.status())], [null, 'Update Cluster renderer'], 'the line: update it; the host\'s state forgotten');
    cr.hello({ hostMask: true, texts: false });
    eq(r.view.status().shown, false, 'no text layers: unhosted');
    cr.hello({ texts: true });
    eq(r.view.status().shown, true, 'both again: shown');

    /* ---- off again ---- */
    r.state = 'cluster = 1\ncluster_view = 0\n';
    r.tick();
    eq([cr.closed, r.view.status().shown, cr.hosts.has('map')], [1, false, false], 'off: unhosted and closed');
    eq(fv.statusText(r.view.status()), '', 'off: no line');

    /* ---- the settings file gone: off ---- */
    r.state = 'cluster_view = 1\n';
    r.tick();
    await r.flush();
    ok(r.view.status().want, 'cluster_view alone: on (the map on the cluster by default)');
    r.state = null;
    r.tick();
    eq(r.view.status().want, false, 'no settings file: off');

    /* ---- no BMW font ---- */
    FakeCr.last = null;
    fakeTtf.missing = true;
    r = rig();
    r.state = 'cluster = 1\ncluster_view = 1\n';
    r.view.start();
    await r.flush();
    FakeCr.last.hello({});
    r.send(30);
    eq([r.view.status().shown, r.view.status().why, FakeCr.last.hosts.size], [false, 'no BMW font', 0], 'no BMW font: BMW\'s window');
    eq(fv.statusText(r.view.status()), "BMW font can't be read (ENOENT, ENOENT)", 'the line: the font, with each path\'s reason');
    eq(fakeTtf.opened.slice(-2), [fv.FONT_COPY, '/fake/BMWTARG.ttf'], 'patchd\'s copy tried first, then BMW\'s own');
    fakeTtf.missing = false;
    const tried = fakeTtf.opened.length;
    r.now += fv.FONT_RETRY_MS / 2;
    r.send(30);
    eq([r.view.status().shown, fakeTtf.opened.length], [false, tried], 'not tried again before FONT_RETRY_MS');
    r.now += fv.FONT_RETRY_MS;
    r.send(30);
    eq([r.view.status().shown, r.view.status().fontError, FakeCr.last.hosts.has('map')], [true, '', true],
        'tried again later (patchd copied it meanwhile): shown');
    eq(fakeTtf.opened.slice(tried), [fv.FONT_COPY], 'the copy read first');
    ok(r.logs.some((l) => /warn: full view: the BMW font/.test(l)), 'and the log says so');
    fakeTtf.missing = false;

    /* ---- a real TrueType font, when this machine has one ---- */
    const fonts = ['/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf', '/usr/share/fonts/TTF/DejaVuSans.ttf',
        'C:/Windows/Fonts/arial.ttf'].filter((f) => fs.existsSync(f));
    if (fonts.length) {
        const font = ttf.load(fonts[0]);
        ok(font && font.unitsPerEm > 0, `${fonts[0]} parsed`);
        const g = ttf.glyph(font, '8', 84);
        ok(g && g.w > 20 && g.h > 40 && g.top < 0 && g.advance > 0, 'an 8 at 84 px: a glyph above the baseline');
        const ink = g.pixels.reduce((a, v) => a + (v > 128), 0);
        ok(ink > g.w * g.h * 0.15 && ink < g.w * g.h * 0.85, 'with ink and holes');
        const sg = fv.speedGlyphs(font, ttf, 84, '0123456789-');
        const f = text.Font.fromGlyphs(sg.line, sg.glyphs);
        ok(f.w <= 2048 && f.h <= 2048 && sg.glyphs.every((x) => x.top >= 0 && x.top + x.h <= sg.line), 'the digits fit their line and an atlas');
        eq(ttf.glyph(font, '\u{10fff0}', 84), null, 'a char the font lacks: none');
    } else {
        console.log('(no TrueType font on this machine: the parser not checked)');
    }
    eq(ttf.parse(Buffer.from('not a font at all, nothing like one, not even close to sixty-four bytes long....')), null, 'not a font: null');

    console.log(`test_fullview: ${checks} checks passed`);
}

main().catch((e) => {
    console.error('FAIL', e);
    process.exit(1);
});
