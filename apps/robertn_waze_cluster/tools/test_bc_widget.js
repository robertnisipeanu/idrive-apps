// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
/**
 * Drives src/bc_widget.js (the on-board computer's pages and the BC button)
 * and its drawing by src/fullview.js, with fake SOME/IP proxies, a fake
 * cluster-render client, fake glyphs and a fake clock.
 *
 *   node tools/test_bc_widget.js
 *
 * Covers: the pages' values and units from KombiIF and Efficiencytainment2
 * (invalid values as dashes, a decimal comma where the language writes one,
 * mpg and km/l); the BC button: a baseline first, a short press turns the
 * page, a long one is told once while held and turns nothing, one between
 * does nothing, the two stalk fields' copies of one press are one, other
 * stalk bits and the high-beam assistant's button are not the BC button; in
 * the full view: the pages drawn on the panel with the speed, turned only
 * while shown, hidden with it, in English when the font lacks the
 * language's letters.
 */
const assert = require('assert');
const path = require('path');
const EventEmitter = require('events');

const SRC = path.join(__dirname, '..', 'src');
const bc = require(path.join(SRC, 'bc_widget.js'));
const fv = require(path.join(SRC, 'fullview.js'));
const i18n = require(path.join(SRC, 'i18n.js'));
const text = require(path.join(SRC, 'cluster_render_text.js'));

let checks = 0;
const ok = (cond, msg) => { checks++; assert(cond, msg); };
const eq = (got, want, msg) => { checks++; assert.deepStrictEqual(got, want, msg); };

/* ---- a fake clock ---- */
function clock() {
    const c = { now: 1000, timers: [], id: 0 };
    c.setTimeout = (fn, ms) => { const t = { id: ++c.id, at: c.now + ms, fn }; c.timers.push(t); return t.id; };
    c.clearTimeout = (id) => { c.timers = c.timers.filter((t) => t.id !== id); };
    c.advance = (ms) => {
        const end = c.now + ms;
        for (;;) {
            const due = c.timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
            if (!due) break;
            c.now = due.at;
            c.clearTimeout(due.id);
            due.fn();
        }
        c.now = end;
    };
    return c;
}

/* ---- fake SOME/IP: each interface's fields, subscribable, with values ---- */
function someip() {
    const s = { subs: {}, values: {}, built: [] };
    s.buildTypedProxy = (iface, inst) => {
        s.built.push([iface, inst]);
        const fields = { 'de.bmw.body.Light': ['IndicatorSteeringColumn', 'IndicatorSteeringColumnComplete'],
            'de.bmw.infotainment.KombiIF': ['statusBordcomputerAverage', 'statusBordcomputerElectricData', 'statusBordcomputerTravelData',
                'statusRangeTankStatus', 'displayRangeElectricVehicle'],
            'de.bmw.infotainment.drivingexcitement.Efficiencytainment2': ['statusChargeOfBatteryHybrid'] }[iface] || [];
        const p = { init: () => Promise.resolve(), waitUntilAvailable: () => Promise.resolve() };
        fields.forEach((f) => {
            p[f] = {
                subscribe: (cb) => { s.subs[f] = cb; return Promise.resolve(); },
                getValue: () => (s.values[f] ? Promise.resolve(s.values[f]) : Promise.reject(new Error('none')))
            };
        });
        return Promise.resolve(p);
    };
    s.send = (field, v) => s.subs[field](v);
    return s;
}

const flush = () => new Promise((res) => setImmediate(res));
const log = { lines: [], info(m) { this.lines.push('info: ' + m); }, warn(m) { this.lines.push('warn: ' + m); } };

const kept = { file: null, writes: 0 };
function widget() {
    const c = clock(), s = someip();
    const w = new bc.BcWidget({ log, someipBuilders: s, now: () => c.now, setTimeout: c.setTimeout, clearTimeout: c.clearTimeout,
        setInterval: () => 0, clearInterval: () => {}, stateFile: '/fake/bc_widget.json',
        readFile: () => { if (kept.file === null) throw new Error('ENOENT'); return kept.file; },
        writeFile: (f, s2) => { kept.writes++; kept.file = s2; } });
    const ev = [];
    w.on('click', () => ev.push('click'));
    w.on('long', () => ev.push('long'));
    return { w, c, s, ev };
}

const stalk = (bits, assist) => ({ operationColumnStalks: bits, statusPushButtonMainBeamAssistant: assist || 'KEINE_BETAETIGUNG' });

async function main() {
    i18n.setHmiLanguage('ENGLISCH__UK');

    /* ---- the pages ---- */
    const data = {
        statusBordcomputerAverage: { consumptionAverage1BC1: 64, consumptionAverage2BC2: 70, speedAverage1BC1: 543,
            statusUnitOfMeasurementConsumptionBC: 1 },
        statusBordcomputerElectricData: { consumptionAverageElectricBC1: 182 },
        statusBordcomputerTravelData: { wayPassed: 123, rideDurationHours: 1, rideDurationMinutes: 5 },
        statusRangeTankStatus: { range: 521 },
        displayRangeElectricVehicle: { displayRangeElectricVehicle: 32 },
        statusChargeOfBatteryHybrid: { displayChargingConditionHighVoltageStorage: 85 }
    };
    eq(bc.pageOf('consumption', data), { title: 'Average consumption', rows: [['Fuel', '6.4 l/100 km'], ['Electric', '18.2 kWh/100 km']] },
        'consumption: the trip averages');
    eq(bc.pageOf('range', data), { title: 'Range', rows: [['Electric', '32 km'], ['Total', '521 km'], ['Battery', '85 %']] },
        'range: electric, total, the battery');
    eq(bc.pageOf('trip', data), { title: 'Trip', rows: [['Distance', '123 km'], ['Driving time', '1:05'], ['Average speed', '54 km/h']] },
        'trip: distance, time, average speed');
    eq(bc.pageOf('range', {}).rows.map((r) => r[1]), ['--', '--', '--'], 'no values yet: dashes');
    eq(bc.pageOf('range', { statusRangeTankStatus: { range: 4095 }, statusChargeOfBatteryHybrid: { displayChargingConditionHighVoltageStorage: 255 },
        displayRangeElectricVehicle: { displayRangeElectricVehicle: 4095 } }).rows.map((r) => r[1]), ['--', '--', '--'], 'invalid markers: dashes');
    eq(bc.pageOf('consumption', { statusBordcomputerAverage: { consumptionAverage1BC1: 0, consumptionAverage2BC2: 71 } }).rows[0][1],
        '7.1 l/100 km', 'BC1 empty: BC2');
    eq(['LITER_PRO_100_KM', 2, 'MPG_US', 4, undefined].map(bc.consumptionUnit), ['l100', 'mpgUk', 'mpgUs', 'kmL', 'l100'], 'the consumption units');
    eq([bc.fuelText(6.4, 'mpgUk'), bc.fuelText(6.4, 'mpgUs'), bc.fuelText(5, 'kmL'), bc.fuelText(null, 'l100')],
        ['44.1 mpg', '36.8 mpg', '20.0 km/l', '--'], 'mpg and km/l from l/100 km');
    ok(i18n.setHmiLanguage('DEUTSCH'), 'German');
    eq(bc.pageOf('consumption', data), { title: 'Ø-Verbrauch', rows: [['Kraftstoff', '6,4 l/100 km'], ['Elektrisch', '18,2 kWh/100 km']] },
        'German: its words and a decimal comma');
    i18n.setHmiLanguage('ENGLISCH__UK');

    /* ---- the interfaces and the values ---- */
    let r = widget();
    r.w.start();
    await flush(); await flush(); await flush();
    eq(r.s.built.map((b) => b.join(' ')).sort(), ['de.bmw.body.Light 1', 'de.bmw.infotainment.KombiIF 1',
        'de.bmw.infotainment.drivingexcitement.Efficiencytainment2 1'], 'the three interfaces, instance 1');
    let changes = 0;
    r.w.on('change', () => changes++);
    r.s.send('statusRangeTankStatus', { range: 400 });
    eq([changes, r.w.page().title], [1, 'Average consumption'], 'a value: told; the first page');
    r.s.send('statusRangeTankStatus', { range: 400 });
    eq(changes, 1, 'the same value again: not told');

    /* ---- the BC button ---- */
    r.s.send('IndicatorSteeringColumn', stalk(0x40));
    r.s.send('IndicatorSteeringColumnComplete', stalk(0x40));
    eq(r.ev, [], 'the first values are a baseline, even pressed');
    r.s.send('IndicatorSteeringColumn', stalk(0));
    r.s.send('IndicatorSteeringColumnComplete', stalk(0));
    eq(r.ev, [], 'released after a pressed baseline: no press seen');

    r.s.send('IndicatorSteeringColumn', stalk(0x40));
    r.c.advance(30);
    r.s.send('IndicatorSteeringColumnComplete', stalk(0x40));
    r.c.advance(200);
    r.s.send('IndicatorSteeringColumn', stalk(0));
    r.c.advance(30);
    eq(r.ev, [], 'one field released, the other still pressed: still held');
    r.s.send('IndicatorSteeringColumnComplete', stalk(0));
    eq(r.ev, ['click'], 'a short press on both fields: one click');

    r.ev.length = 0;
    r.s.send('IndicatorSteeringColumn', stalk(0x40));
    r.c.advance(bc.LONG_MS - 1);
    eq(r.ev, [], 'not yet long');
    r.c.advance(1);
    eq(r.ev, ['long'], 'held LONG_MS: long, told while held');
    r.c.advance(3000);
    r.s.send('IndicatorSteeringColumn', stalk(0));
    eq(r.ev, ['long'], 'long once; its release no click');

    r.ev.length = 0;
    r.s.send('IndicatorSteeringColumn', stalk(0x40));
    r.c.advance(1300);
    r.s.send('IndicatorSteeringColumn', stalk(0));
    r.c.advance(1000);
    eq(r.ev, [], 'released between a click and long (BMW\'s reset): nothing');

    [0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 255, -1].forEach((b) => {
        r.s.send('IndicatorSteeringColumn', stalk(b));
        r.c.advance(100);
        r.s.send('IndicatorSteeringColumn', stalk(0));
    });
    r.c.advance(2000);
    eq(r.ev, [], 'turn signals, flash, high beam, invalid: no BC press');
    r.s.send('IndicatorSteeringColumn', stalk(0x41));
    r.c.advance(100);
    r.s.send('IndicatorSteeringColumn', stalk(0x01));
    eq(r.ev, ['click'], 'BC pressed while indicating: a click');

    r.ev.length = 0;
    r.s.send('IndicatorSteeringColumn', stalk(0x40));
    r.c.advance(100);
    r.s.send('IndicatorSteeringColumn', stalk(0x40, 'TASTER_GEDRUECKT'));
    r.s.send('IndicatorSteeringColumn', stalk(0));
    r.c.advance(3000);
    eq(r.ev, [], 'the high-beam assistant\'s button with it: cancelled');

    /* ---- turning the pages ---- */
    eq([r.w.pageName(), (r.w.next(), r.w.pageName()), (r.w.next(), r.w.pageName()), (r.w.next(), r.w.pageName()),
        (r.w.next(), r.w.pageName())], ['consumption', 'range', 'trip', 'off', 'consumption'], 'the pages in turn, the empty one, round');
    eq(bc.pageOf('off', data), { title: '', rows: [] }, 'off: nothing');
    r.w.next(); r.w.next(); r.w.next();
    eq([JSON.parse(kept.file).page, widget().w.pageName()], ['off', 'off'], 'the page kept: off again after a restart');
    kept.file = '{"page":"nonsense"}';
    eq(widget().w.pageName(), 'consumption', 'a page it does not know: the first');
    kept.file = null;
    eq(bc.STATE_FILE.indexOf('/var/opt/public/oap/oap_'), 0, 'kept in the data folder of the app');

    /* ---- in the full view ---- */
    class FakeCr extends EventEmitter {
        constructor() { super(); FakeCr.last = this; this.ready = false; this.refs = 1; this.layers = new Map(); this.hosts = new Map(); }
        connect() {}
        close() { this.ready = false; }
        font(o) { const ref = this.refs++; this.layers.set(ref, { kind: 'font', o }); return ref; }
        text(o) { const ref = this.refs++; this.layers.set(ref, { kind: 'text', o, text: '', visible: o.visible !== false }); return ref; }
        setText(ref, s) { this.layers.get(ref).text = s; return true; }
        textStyle() {}
        set(ref, o) { if ('visible' in o) this.layers.get(ref).visible = o.visible; }
        host(into, o) { this.hosts.set(o.target, o); return true; }
        unhost(t) { this.hosts.delete(t); }
        drop(ref) { this.layers.delete(ref); }
        hello() { this.hostLayers = this.hostMask = this.texts = true; this.ready = true; this.emit('ready'); }
    }
    const fakeTtf = {
        BMW_FONT: '/fake/BMWTARG.ttf', latinOnly: false,
        open() { return { font: {}, error: '' }; },
        glyph(font, ch, px) {
            if (this.latinOnly && ch.codePointAt(0) > 0x24f) return null;
            return { w: 8, h: px, left: 0, top: -px, advance: 9, pixels: Buffer.alloc(8 * px, 255) };
        }
    };
    r = widget();
    const v = { now: 5000, state: 'cluster = 1\ncluster_view = 1\n', speedSubs: [] };
    const sp = {
        buildTypedProxy: () => Promise.resolve({ init: () => Promise.resolve(), waitUntilAvailable: () => Promise.resolve(),
            statusCarSpeed2: { subscribe: (cb) => { v.speedSubs.push(cb); return Promise.resolve(); }, getValue: () => Promise.reject(new Error('x')) } })
    };
    const view = new fv.FullView({ log, someipBuilders: sp, ClusterRender: FakeCr, text, ttf: fakeTtf, widget: r.w,
        stateFile: '/fake', readFile: () => v.state, now: () => v.now, setInterval: () => 0, clearInterval: () => {},
        fontPaths: ['/fake/copy.ttf'] });
    r.w.start();
    view.start();
    await flush(); await flush(); await flush();
    FakeCr.last.hello();
    v.speedSubs.forEach((cb) => cb({ speedVehicleCentreOfGravity: 3200 }));
    await flush();
    const cr = FakeCr.last;
    const texts = () => [...cr.layers.values()].filter((l) => l.kind === 'text');
    const at = (x, y) => texts().filter((l) => l.o.x === x && l.o.y === y && l.o.z === 13)[0];
    ok(view.status().shown, 'the full view shown');
    eq(texts().length, 4 + 14, 'the speed\'s 4 lines and the widget\'s 7, each with its shadow');
    eq(texts().filter((l) => l.visible).length, 18, 'all shown');
    r.s.send('statusRangeTankStatus', { range: 521 });
    const W = fv.WIDGET;
    eq([at(W.x, W.title).text, at(W.x, W.label).text, at(W.x, W.value).text], ['Average consumption', 'Fuel', '--'],
        'the first page drawn: title, label, value');
    ok(texts().some((l) => l.o.z === 12 && l.o.x === W.x + 1 && l.o.y === W.title + 2 && l.text === 'Average consumption'), 'the title\'s shadow');
    r.s.send('IndicatorSteeringColumn', stalk(0));
    r.s.send('IndicatorSteeringColumn', stalk(0x40));
    r.c.advance(100);
    r.s.send('IndicatorSteeringColumn', stalk(0));
    eq([at(W.x, W.title).text, at(W.x, W.label + W.row).text, at(W.x, W.value + W.row).text], ['Range', 'Total', '521 km'],
        'BC pressed: the next page, its values');
    v.now += fv.STALE_MS + 1;
    view._update();
    eq(texts().filter((l) => l.visible).length, 0, 'no fresh speed: the speed and the pages hidden together');
    r.s.send('IndicatorSteeringColumn', stalk(0x40));
    r.c.advance(100);
    r.s.send('IndicatorSteeringColumn', stalk(0));
    eq(at(W.x, W.title).text, 'Range', 'BC pressed while the pages are hidden: no page turned');
    v.speedSubs.forEach((cb) => cb({ speedVehicleCentreOfGravity: 3200 }));
    eq(texts().filter((l) => l.visible).length, 18, 'a speed again: all shown again');
    r.w.next(); r.w.next();
    eq([r.w.pageName(), at(W.x, W.title).text, at(W.x, W.label).text, at(W.x, W.value + 2 * W.row).text], ['off', '', '', ''],
        'the empty page: every line blank, the map alone');
    r.w.next(); r.w.next();
    v.state = 'cluster = 1\ncluster_view = 0\n';
    view._readSettings();
    eq([view.status().shown, cr.ready], [false, false], 'the full view off: the connection closed (cluster-render drops its layers)');

    /* in a language the font lacks the letters of: English words */
    i18n.setHmiLanguage('GRIECHISCH');
    fakeTtf.latinOnly = true;
    v.state = 'cluster = 1\ncluster_view = 1\n';
    view._readSettings();
    FakeCr.last.hello();
    v.speedSubs.forEach((cb) => cb({ speedVehicleCentreOfGravity: 3200 }));
    await flush();
    const cr2 = FakeCr.last;
    const title = [...cr2.layers.values()].filter((l) => l.kind === 'text' && l.o.x === W.x && l.o.y === W.title && l.o.z === 13)[0];
    eq([r.w.english, title && title.text], [true, 'Range'], 'Greek letters missing: the pages in English');
    ok(log.lines.some((l) => /lacks \d+ letters of el/.test(l)), 'logged');
    i18n.setHmiLanguage('ENGLISCH__UK');

    view.stop();
    r.w.stop();
    console.log(`test_bc_widget: ${checks} checks passed`);
}

main().catch((e) => { console.error(e); process.exit(1); });
