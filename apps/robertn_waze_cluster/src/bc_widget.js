// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * bc_widget.js - the on-board computer pages on the right of the map on the
 * whole cluster, and the BC button on the turn-signal stalk.
 *
 * While the map is on the whole cluster the KOMBI takes BMW's own right-hand
 * widget (slot 0x200) off the screen (cluster-render README, "Preloading";
 * slot 0x201 does the same), so fullview.js draws these pages there instead,
 * from the values the KOMBI's on-board computer has (KombiIF) and the
 * high-voltage battery's charge (Efficiencytainment2):
 *
 *   consumption   the trip's average: fuel (l/100 km) and electric (kWh/100 km)
 *   range         electric, total, the battery's charge
 *   trip          distance, driving time, average speed
 *   off           nothing: the map alone
 *
 * The page last turned to is kept in the app's data folder (STATE_FILE) and
 * shown again after a restart.
 *
 * The BC button (de.bmw.body.Light, IndicatorSteeringColumn and
 * IndicatorSteeringColumnComplete, bit 0x40 of operationColumnStalks: the
 * fields Cockpit+ reads) is one press while either field has the bit:
 *
 *   'click'   released within CLICK_MAX_MS: fullview.js turns the page
 *   'long'    held LONG_MS: told once, while still held; the app flips the
 *             map between the whole cluster and BMW's window
 *
 * A press held between the two does nothing (on BMW's widget a long press
 * resets the shown average). The high-beam assistant's button pressed with
 * it (statusPushButtonMainBeamAssistant TASTER_GEDRUECKT) cancels it. The first value of each
 * field is only a baseline.
 *
 * Node 8.
 */
'use strict';

const fs = require('fs');
const EventEmitter = require('events');
const i18n = require('./i18n.js');
const { t } = i18n;

const LIGHT = ['de.bmw.body.Light', '1'];
const KOMBI = ['de.bmw.infotainment.KombiIF', '1'];
const EFFICIENCY = ['de.bmw.infotainment.drivingexcitement.Efficiencytainment2', '1'];
const STALK_FIELDS = ['IndicatorSteeringColumn', 'IndicatorSteeringColumnComplete'];
const KOMBI_FIELDS = ['statusBordcomputerAverage', 'statusBordcomputerElectricData', 'statusBordcomputerTravelData',
    'statusRangeTankStatus', 'displayRangeElectricVehicle'];
const EFFICIENCY_FIELDS = ['statusChargeOfBatteryHybrid'];
const BC_BIT = 0x40;
const CLICK_MAX_MS = 1200;    /* a press released by then turns the page */
const LONG_MS = 1500;         /* held this long: the map's size flips, once a press */
const READ_MS = 10000;        /* the values read again this often (changes are told as they come) */
const RETRY_MS = 30000;       /* an interface asked for again this often while it cannot be had */
const PAGES = ['consumption', 'range', 'trip', 'off'];
/* the app's own data folder (/var/opt/public/oap/oap_<uid>/data, as the
 * head unit gives every app one); the page kept there */
const STATE_FILE = `/var/opt/public/oap/oap_${typeof process.getuid === 'function' ? process.getuid() : 'x'}/data/bc_widget.json`;
const DASH = '--';
/* languages writing a decimal comma */
const COMMA = ['ro', 'de', 'fr', 'fr-CA', 'it', 'es', 'pt', 'pt-BR', 'nl', 'pl', 'cs', 'sk', 'sl', 'sv', 'nb', 'da', 'fi', 'hu',
    'ru', 'uk', 'tr', 'el', 'id', 'vi'];

/* A raw value below its invalid marker, or null. */
function valid(v, below) {
    return typeof v === 'number' && isFinite(v) && v >= 0 && v < below ? v : null;
}

/* A number with one decimal in the display language. */
function decimal(v) {
    const s = (Math.round(v * 10) / 10).toFixed(1);
    return COMMA.indexOf(i18n.language()) >= 0 ? s.replace('.', ',') : s;
}

/* The unit of BMW's average consumption: statusUnitOfMeasurementConsumptionBC
 * (1 l/100 km, 2 mpg UK, 3 mpg US, 4 km/l; an enum's name or number). */
function consumptionUnit(u) {
    const s = String(u === undefined || u === null ? '' : u).toUpperCase();
    if (u === 2 || /UK|IMP/.test(s)) return 'mpgUk';
    if (u === 3 || /US/.test(s)) return 'mpgUs';
    if (u === 4 || /KM_?PRO_?L|KM_?PER_?L|KM\/L/.test(s)) return 'kmL';
    return 'l100';
}

/* The fuel average as BMW's on-board computer shows it, from l/100 km. */
function fuelText(l100, unit) {
    if (l100 === null || l100 <= 0) return DASH;
    switch (unit) {
    case 'mpgUk': return decimal(282.480936 / l100) + ' mpg';
    case 'mpgUs': return decimal(235.214583 / l100) + ' mpg';
    case 'kmL': return decimal(100 / l100) + ' km/l';
    default: return decimal(l100) + ' l/100 km';
    }
}

/* A page from the values held: { title, rows: [[label, value], ...] }, its
 * words through tr (t by default); off: none. */
function pageOf(name, d, tr) {
    const t = tr || i18n.t;
    if (name === 'off') return { title: '', rows: [] };
    const avg = d.statusBordcomputerAverage || {};
    const elec = d.statusBordcomputerElectricData || {};
    const travel = d.statusBordcomputerTravelData || {};
    const tank = d.statusRangeTankStatus || {};
    const erange = d.displayRangeElectricVehicle || {};
    const charge = d.statusChargeOfBatteryHybrid || {};
    const km = (v) => (v === null ? DASH : Math.round(v) + ' km');
    if (name === 'range') {
        const soc = valid(charge.displayChargingConditionHighVoltageStorage, 101);
        return { title: t('Range'), rows: [
            [t('Electric'), km(valid(erange.displayRangeElectricVehicle, 4095))],
            [t('Total'), km(valid(tank.range, 4095))],
            [t('Battery'), soc === null ? DASH : soc + ' %']] };
    }
    if (name === 'trip') {
        const way = valid(travel.wayPassed, 65535);
        const h = valid(travel.rideDurationHours, 4095), m = valid(travel.rideDurationMinutes, 60);
        const speed = valid(avg.speedAverage1BC1, 4095);
        return { title: t('Trip'), rows: [
            [t('Distance'), km(way)],
            [t('Driving time'), h === null || m === null ? DASH : h + ':' + (m < 10 ? '0' : '') + m],
            [t('Average speed'), speed === null ? DASH : Math.round(speed / 10) + ' km/h']] };
    }
    let fuel = valid(avg.consumptionAverage1BC1, 4095);
    if (fuel === null || fuel === 0) fuel = valid(avg.consumptionAverage2BC2, 4095);
    const ev = valid(elec.consumptionAverageElectricBC1, 4095);
    return { title: t('Average consumption'), rows: [
        [t('Fuel'), fuelText(fuel === null ? null : fuel / 10, consumptionUnit(avg.statusUnitOfMeasurementConsumptionBC))],
        [t('Electric'), ev === null || ev === 0 ? DASH : decimal(ev / 10) + ' kWh/100 km']] };
}

/* Every string pages can show, its words through tr (t by default), for
 * the glyphs. */
function allTexts(tr) {
    const t = tr || i18n.t;
    const words = [t('Average consumption'), t('Range'), t('Trip'), t('Fuel'), t('Electric'), t('Total'), t('Battery'),
        t('Distance'), t('Driving time'), t('Average speed')];
    return words.concat([DASH, '0123456789.,: %', 'l/100 km', 'kWh/100 km', 'km/l', 'mpg', 'km/h']).join('');
}

class BcWidget extends EventEmitter {
    /* opts: log, someipBuilders; for tests: stateFile, readFile, writeFile,
     * now, setTimeout/clearTimeout, setInterval/clearInterval. */
    constructor(opts) {
        super();
        this.log = opts.log;
        this.someip = opts.someipBuilders;
        this.now = opts.now || Date.now;
        this.setTimeout = opts.setTimeout || setTimeout;
        this.clearTimeout = opts.clearTimeout || clearTimeout;
        this.setInterval = opts.setInterval || setInterval;
        this.clearInterval = opts.clearInterval || clearInterval;
        this.stateFile = opts.stateFile || STATE_FILE;
        this.readFile = opts.readFile || ((f) => fs.readFileSync(f, 'utf8'));
        this.writeFile = opts.writeFile || ((f, s) => { fs.writeFileSync(f + '.tmp', s); fs.renameSync(f + '.tmp', f); });
        this.index = 0;
        try {
            const i = PAGES.indexOf(JSON.parse(this.readFile(this.stateFile)).page);
            if (i >= 0) this.index = i;
        } catch (e) { /* none kept yet: the first page */ }
        this.english = false;     /* the pages' words in English (fullview.js: the font lacks the language's letters) */
        this.data = {};
        this.stalk = {};          /* per field: { down } once its baseline came */
        this.pressAt = -1;        /* when the press started; -1: none */
        this.longTold = false;
        this.longTimer = null;
        this.proxies = {};        /* by interface: the proxy, { pending: true } or absent */
        this.retryAt = {};
        this.timers = [];
    }

    start() {
        const every = (fn, ms) => { const tm = this.setInterval(fn, ms); if (tm && tm.unref) tm.unref(); this.timers.push(tm); };
        this._ask();
        every(() => this._ask(), RETRY_MS);
        every(() => this._read(), READ_MS);
    }

    stop() {
        this.timers.forEach((tm) => this.clearInterval(tm));
        this.timers = [];
        this.clearTimeout(this.longTimer);
        this.longTimer = null;
    }

    pageName() {
        return PAGES[this.index];
    }

    /* The page shown: { title, rows }. */
    page() {
        return pageOf(PAGES[this.index], this.data, this.english ? (w) => w : null);
    }

    next() {
        this.index = (this.index + 1) % PAGES.length;
        this.log.info(`bc widget: page ${PAGES[this.index]}`);
        try {
            this.writeFile(this.stateFile, JSON.stringify({ page: PAGES[this.index] }) + '\n');
        } catch (e) {
            if (!this.writeFailed) this.log.warn(`bc widget: the page not kept: ${e.message}`);
            this.writeFailed = true;
        }
        this.emit('change');
    }

    /* ---- the interfaces ---- */
    _ask() {
        [[LIGHT, STALK_FIELDS], [KOMBI, KOMBI_FIELDS], [EFFICIENCY, EFFICIENCY_FIELDS]].forEach(([which, fields]) => {
            const [iface, instance] = which;
            if (this.proxies[iface] || !this.someip || this.now() < (this.retryAt[iface] || 0)) return;
            this.proxies[iface] = { pending: true };
            this.retryAt[iface] = this.now() + RETRY_MS;
            Promise.resolve()
                .then(() => this.someip.buildTypedProxy(iface, instance))
                .then((p) => p.init().then(() => p.waitUntilAvailable()).then(() => p))
                .then((p) => {
                    this.proxies[iface] = p;
                    const have = fields.filter((f) => p[f] && typeof p[f].subscribe === 'function');
                    this.log.info(`bc widget: ${iface}: ${have.join(', ') || 'none of its fields'}`);
                    return Promise.all(have.map((f) => Promise.resolve(p[f].subscribe((v) => this._value(iface, f, v)))
                        .catch((err) => this.log.warn(`bc widget: ${iface}.${f}: ${err && err.message}`))))
                        .then(() => this._read());
                })
                .catch((err) => {
                    delete this.proxies[iface];
                    this.log.warn(`bc widget: no ${iface}: ${err && err.message}`);
                });
        });
    }

    /* The values (not the stalk: a read is no press) read again. */
    _read() {
        [[KOMBI, KOMBI_FIELDS], [EFFICIENCY, EFFICIENCY_FIELDS]].forEach(([which, fields]) => {
            const p = this.proxies[which[0]];
            if (!p || p.pending) return;
            fields.forEach((f) => {
                if (p[f] && typeof p[f].getValue === 'function')
                    Promise.resolve().then(() => p[f].getValue()).then((v) => this._value(which[0], f, v), () => {});
            });
        });
    }

    _value(iface, field, v) {
        if (iface === LIGHT[0]) {
            this._stalk(field, v);
            return;
        }
        if (!v || typeof v !== 'object') return;
        const was = JSON.stringify(this.data[field]);
        this.data[field] = v;
        if (JSON.stringify(v) !== was) this.emit('change');
    }

    /* ---- the BC button ---- */
    _stalk(field, v) {
        const raw = v && typeof v === 'object' ? v.operationColumnStalks : v;
        if (typeof raw !== 'number' || raw < 0 || raw >= 255) return;
        /* BodyTypes.OperationPushButton: KEINE_BETAETIGUNG 0, TASTER_GEDRUECKT 1, SIGNAL_UNGUELTIG 3 */
        const assist = v && typeof v === 'object' ? v.statusPushButtonMainBeamAssistant : null;
        if ((assist === 1 || assist === 'TASTER_GEDRUECKT') && this.pressAt >= 0) {
            this._endPress(true);
        }
        const down = (raw & BC_BIT) !== 0;
        const was = this.stalk[field];
        this.stalk[field] = { down: down };
        if (!was) return;   /* the baseline */
        const any = Object.keys(this.stalk).some((k) => this.stalk[k].down);
        /* a press starts where a field's bit rises (one already set at the
         * baseline is not one), and ends once no field has it */
        if (down && !was.down && this.pressAt < 0) {
            this.pressAt = this.now();
            this.longTold = false;
            this.clearTimeout(this.longTimer);
            this.longTimer = this.setTimeout(() => {
                this.longTimer = null;
                if (this.pressAt >= 0 && !this.longTold) {
                    this.longTold = true;
                    this.log.info('bc widget: BC held: the map\'s size');
                    this.emit('long');
                }
            }, LONG_MS);
        } else if (!any && this.pressAt >= 0) {
            this._endPress(false);
        }
    }

    _endPress(cancelled) {
        const held = this.now() - this.pressAt;
        const long = this.longTold;
        this.pressAt = -1;
        this.longTold = false;
        this.clearTimeout(this.longTimer);
        this.longTimer = null;
        if (!cancelled && !long && held <= CLICK_MAX_MS) this.emit('click');
    }
}

module.exports = { BcWidget, pageOf, allTexts, consumptionUnit, fuelText, PAGES, STATE_FILE, LIGHT, KOMBI, EFFICIENCY, BC_BIT,
    CLICK_MAX_MS, LONG_MS, DASH };
