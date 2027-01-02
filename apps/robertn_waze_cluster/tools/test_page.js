// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
'use strict';
// Exercise the shipped app against an SDK built from its RHMI description
// and real socket clients connected to the render, patch and log fakes.
// Run with node tools/test_page.js.
const assert = require('assert');
const EventEmitter = require('events');
const fs = require('fs');
const net = require('net');
const path = require('path');
const { testDir, sleep, until, FakeRender, FakePatch, FakeLogs, RENDER_PAGE, RENDER_FPS } = require('./fakes.js');
const { RENDER_PATH, PATCH_PATH, PENDING_PATH, SIZE, HUD_SIZE_STEPS } = require('../src/waze_cluster_control.js');
const { MAIN, LOGS, HINTS } = require('../src/previews.js');
const { LOGS_PATH } = require('../src/logs_control.js');

const MANIFEST = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'mgu-app.json'), 'utf8'));
const PKG = path.join(__dirname, '..', MANIFEST.tree);
/* WOC_PAGE_HMI=ID8: the same fakes with iDrive 8's description (mainId8) */
const HMI = process.env.WOC_PAGE_HMI === 'ID8' ? 'ID8' : 'ID7';
const UI_DIR = path.join(PKG, 'rhmiData', 'uiDescriptions', HMI);
const UI = JSON.parse(fs.readFileSync(path.join(UI_DIR, 'uiDescription.json'), 'utf8'));
const XML = fs.readFileSync(path.join(UI_DIR, 'application.xml'), 'utf8');
const APP_JSON = JSON.parse(fs.readFileSync(path.join(PKG, 'rhmiData', 'application.json'), 'utf8'));

const dir = testDir();
const qrRoot = path.join(dir, 'qr');
fs.mkdirSync(qrRoot);
process.prependOnceListener('exit', () => fs.rmSync(qrRoot, { recursive: true, force: true }));
const RSOCK = `${dir}/render.sock`;
const PSOCK = `${dir}/patch.sock`;
const PENDING = `${dir}/pending.json`;
const LSOCK = `${dir}/logs.sock`;
const SOCKETS = { [RENDER_PATH]: RSOCK, [PATCH_PATH]: PSOCK, [LOGS_PATH]: LSOCK };
const realConnect = net.connect;
const exit = process.exit.bind(process);
net.connect = (p, ...rest) => realConnect.call(net, SOCKETS[p] || p, ...rest);
const realRead = fs.readFileSync;
fs.readFileSync = (p, ...rest) => realRead.call(fs, p === PENDING_PATH ? PENDING : p, ...rest);

/* ---- fake HMI, from the shipped uiDescription ----------------------------- */

class FakeComponent extends EventEmitter {
    constructor(id, desc) {
        super();
        this.id = Number(id);
        this.desc = desc;
        this.text = null;
        this.cells = {};
        this.enabled = null;
        this.visible = (desc && desc.properties && desc.properties.Visible) ? desc.properties.Visible.value === 1 : null;
        this.enabledSeen = new Set();
        this.ticks = [];
        const type = desc && desc.type;
        if (type === 'label') {
            this.setEnabled = undefined;   /* the HMI greys no label */
        }
        /* the oap-sdk's ValueList and Slider: no setEnabled or setVisible, only
         * setProperty; the HMI moves their value itself, the SDK writing it */
        if (type === 'valueList' || type === 'dropDownMenu' || type === 'slider' || type === 'preview') {
            this.setEnabled = this.setVisible = undefined;
        }
        if (type === 'valueList' || type === 'dropDownMenu') {
            this.on('action', ({ row }) => { this.cells.SelectedItem = row; });
        }
        if (type === 'slider') {
            this._step = 0;
            this.on('action', ({ subType }) => this.setStepValue((this.cells['0:Value'] || 0) + (subType === 4 ? 1 : -1)));
        }
    }
    getId() { return this.id; }
    setValue(...args) {
        const [row, cell, value] = args.length === 3 ? [null, ...args] : args;
        if (cell === 'ItemText' || cell === 'ItemSelectionText') assert(row < this.desc.rows.length, 'the menu must have the row before writing its text');
        this.cells[row == null ? cell : `${row}:${cell}`] = value;
        if (cell === 'SelectedItem') {
            this.closedLabel = this.cells[`${value}:ItemText`];
        } else if (cell === 'eParam_RowSelected') {
            this.selected = value;
            this.ticks.push(value);
        } else if (this.desc.type !== 'valueList' && (this.desc.type !== 'slider' || cell === 'TextDescription')) {
            this.text = value;
        }
        return Promise.resolve();
    }
    /* the SDK's Slider: held between its ends, 'changed' when it moves */
    setStepValue(v) {
        const row = this.desc.rows[0];
        const max = this.cells['0:MaxValue'] !== undefined ? this.cells['0:MaxValue'] : row.MaxValue.value;
        const value = Math.max(row.MinValue.value, Math.min(max, v));
        if (value !== this._step) {
            this._step = value;
            this.emit('changed', value);
        }
        return this.setValue(0, 'Value', value, 'SInt');
    }
    setProperty(name, value) {
        if (name === 'Visible') return FakeComponent.prototype.setVisible.call(this, value === 1);
        assert.strictEqual(name, 'Enabled');
        return FakeComponent.prototype.setEnabled.call(this, value === 1);
    }
    /* A value list as it shows: its header and its chosen item. */
    shown() {
        if (this.desc.type === 'dropDownMenu') return `${this.cells.HeaderText}: ${this.closedLabel}`;
        return `${this.cells.HeaderText}: ${this.cells[`${this.cells.SelectedItem}:ItemSelectionText`]}`;
    }
    /* A press, as the HMI makes it: a checkbox ticks or unticks itself first. */
    press() {
        if (this.desc.type === 'checkBox') {
            this.selected = !this.selected;
            this.ticks.push(this.selected);
        }
        this.emit('action');
    }
    /* An item of the value list picked; the slider turned a step (Increase 4, Decrease 5). */
    pick(row) { this.emit('action', { row }); }
    turn(dir) { this.emit('action', { row: 0, subType: dir > 0 ? 4 : 5 }); }
    setEnabled(enabled) { this.enabled = enabled; this.enabledSeen.add(enabled); return Promise.resolve(); }
    setVisible(visible) { this.visible = visible; shownOrHidden.add(this.desc.name); return Promise.resolve(); }
    updateResources() { return Promise.resolve(); }
}

const shownOrHidden = new Set();
const byName = {};
Object.entries(UI.containers).forEach(([cid, cont]) => {
    byName[cont.name] = new FakeComponent(cid, cont);
    Object.entries(cont.components).forEach(([id, desc]) => {
        byName[desc.name] = new FakeComponent(id, desc);
    });
});
const rhmi = new EventEmitter();
rhmi.getByName = (name) => byName[name] || null;
rhmi.mapEntryState = () => Promise.resolve();
rhmi.openEntryState = () => Promise.resolve();
rhmi.opened = [];
rhmi.openState = (name) => { rhmi.opened.push(name); return Promise.resolve(); };
rhmi.flush = () => Promise.resolve();
rhmi.handles = new Set();
rhmi.getResourceBundle = () => ({
    createResourceHandles: (files) => { files.forEach((f) => rhmi.handles.add(f)); return Promise.resolve(); },
    destroyResourceHandles: (files) => { files.forEach((f) => rhmi.handles.delete(f)); return Promise.resolve(); }
});

/* ---- fake SDK ----------------------------------------------------------------- */

const logs = [];
let inactiveReports = 0;
const tileCalls = [];                   // the app's calls on its tile
const logger = {};
['error', 'warn', 'info', 'verbose', 'debug'].forEach((level) => {
    logger[level] = (msg) => logs.push(`${level}: ${msg}`);
});

class OnlineApp extends EventEmitter {
    constructor() {
        super();
        /* the oap-sdk's: _packageJson on iDrive 7, packageJson on iDrive 8 */
        this[HMI === 'ID8' ? 'packageJson' : '_packageJson'] = JSON.parse(fs.readFileSync(path.join(PKG, 'package.json'), 'utf8'));
        this.appDescription = APP_JSON;
        this.rhmiApplication = rhmi;
        this.startReason = 'ENTRY_POINT';
        OnlineApp.instance = this;
        this._initialized = false;
        this._appStatusService = null;
        const description = APP_JSON.application.entryPoints[0];
        const call = (name) => (v) => { tileCalls.push(v === undefined ? name : `${name} ${v}`); return Promise.resolve(); };
        this._entryPoints = [{
            entryPoint: { setText: call('text'), setIcon: call('icon') },
            getDescription: () => description,
            init: call('init'),
            setAvailability: call('availability')
        }];
    }
    start() { setImmediate(() => this.emit('initialized')); return Promise.resolve(); }
    getAppId() { return 'robertn_waze_cluster'; }
    getEntryPoints() { return this._entryPoints; }
    getLastExecutedEntryPointUuid() { return null; }
    initialized() { this._initialized = true; this._appStatusService = {}; return Promise.resolve(); }
    registerActive() { return Promise.resolve(); }
    registerInactive() { inactiveReports++; return Promise.resolve(); }
    registerHmiVisible() { return Promise.resolve(); }
    unregisterHmiVisible() { return Promise.resolve(); }
    destroyBundles() { return Promise.resolve(); }
}

/* HMIContext: its display language, English at first; displayLanguage(v) is a change.
 * SessionManager: the driver profile in effect, sessionUser ('' while none). */
const hmiContexts = [];
let displayLanguage = null;
let sessionUser = '';
const GUEST = 'de.bmw.infotainment.personalization.UserAccountManager.guest';
/* the car's driving mode, as the head unit's FES gives and notifies it */
let driveModeNow = 'COMFORT';
let driveModeChanged = null;
const driveModeField = () => ({ actualValueModeDrivingExperience: driveModeNow });
function driveMode(mode) {
    driveModeNow = mode;
    if (driveModeChanged) driveModeChanged(driveModeField());
}
const someipBuilders = {
    buildTypedProxy: (iface, instance) => Promise.resolve(iface === 'de.bmw.infotainment.personalization.SessionManager' ? {
        init: () => Promise.resolve(),
        waitUntilAvailable: () => Promise.resolve(),
        currentUserAccountReference: { getValue: () => Promise.resolve(sessionUser) }
    } : iface === 'de.bmw.infotainment.drivingexcitement.FES' ? {
        init: () => Promise.resolve(),
        waitUntilAvailable: () => Promise.resolve(),
        statusFESVehicleDynamicSwitchHMI: {
            subscribe: (cb) => { driveModeChanged = cb; return Promise.resolve(); },
            getValue: () => Promise.resolve(driveModeField())
        }
    } : {
        init: () => Promise.resolve(),
        waitUntilAvailable: () => Promise.resolve(),
        currentDisplayLanguage: {
            subscribe: (cb) => { displayLanguage = cb; hmiContexts.push(`${iface} ${instance}`); return Promise.resolve(); },
            getValue: () => Promise.resolve('ENGLISCH__UK')
        }
    })
};

const FAKE_MODULES = {
    'oap-sdk/src/core/OnlineApp.js': OnlineApp,
    'oap-sdk/src/someip/someipBuilders': someipBuilders,
    'oap-sdk/src/logging/logging': { getSDKLogger: () => logger }
};

/* Loads the app's entry module (mgu-app.json's first) with the SDK's names
 * answered by the fakes, as the unit's link of the source package would. */
function runSource() {
    const Module = require('module');
    const load = Module._load;
    const entry = path.join(__dirname, '..', MANIFEST.modules[0]);
    Module._load = function (request, parent, isMain) {
        // Keep startup's stale-code sweep away from other runs and the user's files.
        if (parent && parent.filename === entry) {
            if (request === 'fs') return { ...fs, existsSync: (p) => p !== '/dev/shm' && fs.existsSync(p) };
            if (request === 'os') return { tmpdir: () => qrRoot };
        }
        return FAKE_MODULES[request] || load.call(this, request, parent, isMain);
    };
    require(entry);
}

/* ---- scenario ----------------------------------------------------------------- */

function checkBindings() {
    const bound = Object.values(byName).filter((c) => ['button', 'checkBox'].includes(c.desc.type) && c.listenerCount('action') > 0)
        .map((c) => c.desc.name).sort();
    assert.deepStrictEqual(bound, ['wocAaCard', 'wocAaDisable', 'wocAaEnable', 'wocCapture', 'wocCpSameView', 'wocDisable', 'wocEnable',
        'wocGuide', 'wocHudCentre', 'wocHudDown', 'wocHudKeep', 'wocHudLeft', 'wocHudRight'].concat(HMI === 'ID8' ? [] : ['wocHudSport'], ['wocHudUp', 'wocLogs', 'wocLogsSave', 'wocProfile',
        'wocRestart', 'wocTurnCardShow']),
        'bound buttons and checkboxes');
}

async function main() {
    const components = UI.containers['1'].components;
    const xmlIds = (cid) => [...XML.split('<container id="').find((c) => c.startsWith(`${cid}"`))
        .matchAll(/<component id="(\d+)" type="(\w+)"(?: widget="(\w+)")?/g)].map((m) => [m[1], m[2], m[3]]);
    /* application.xml orders the rows; uiDescription holds them by id */
    const shipped = (d) => (d.type === 'valueList' ? `${d.cells.HeaderText.value}: ${d.rows[d.cells.SelectedItem.value].ItemSelectionText.value}`
        : d.type === 'slider' ? d.rows[0].TextDescription.value : d.rows[0].Text.value);
    const main = xmlIds('1').filter(([, type]) => type !== 'preview' && type !== 'separator').map(([id]) => [id, components[id].type, components[id].name, shipped(components[id])]);
    assert.deepStrictEqual(main.map(([id, type, name, text]) => (type === 'title' ? name : `${name} ${text}`)), [
        'wocTitle',
        'wocHeadGeneral General', 'wocShowOn Show on: Cluster', 'wocProfile Own settings for this driver', 'wocProfileStatus ', 'wocMap Cluster map: Off', 'wocLayoutsPending ', "wocGuide Hide BMW's turn box", 'wocTurnCard Turn card: Off', 'wocTurnCardCp Turn card: Off', 'wocTurnCardSize Size: —', 'wocTurnCardShow Show an example', 'wocTurnCardHint ', 'wocLogs Logs',
        'wocHeadHud Head-up display', 'wocHud HUD map: \u2014', "wocHudKeep Keep HUD map over BMW's pop-ups", 'wocHudSport Hide HUD map in Sport mode', 'wocHudSize Size: \u2014', 'wocHudPos Position: \u2014', 'wocHudLeft Move left',
        'wocHudRight Move right', 'wocHudUp Move up', 'wocHudDown Move down', 'wocHudCentre Centre',
        'wocHeadCarPlay CarPlay', 'wocStatus Status: Connecting…', 'wocEnable Patch', 'wocDisable Remove patch', 'wocCpColours Cluster map colours: Auto',
        'wocCpSameView Same Apple Maps view on both screens', 'wocCpSameViewOff ', 'wocWifi ', 'wocWifiHint ',
        'wocHeadAa Android Auto', 'wocAaStatus Status: Connecting…', 'wocAaEnable Patch', 'wocAaDisable Remove patch',
        'wocAaZoom Zoom: —', "wocAaCard Hide phone's turn card",
        'wocRestart Restart head unit', 'wocRestartStatus '],
        'the main page: four sections, in order');
    assert.deepStrictEqual(xmlIds('1').map(([id, type]) => `${id} ${type}`).sort(),
        Object.entries(components).map(([id, d]) => `${id} ${d.type}`).sort(), 'application.xml and uiDescription agree on the main page');
    const widgets = {};
    xmlIds('1').forEach(([id, , widget]) => { widgets[components[id].name] = widget; });
    assert.deepStrictEqual(['wocHeadGeneral', 'wocHeadHud', 'wocHeadCarPlay', 'wocHeadAa'].map((n) => widgets[n]), Array(4).fill('LT_Label_Header_1Row'),
        'the section headers are header rows');
    /* application.xml's property 3: 0 a row the controller passes over, 3 one it stops on */
    const focus = Object.fromEntries([...XML.split('<container id="2"')[0]
        .matchAll(/<component id="(\d+)"[^>]*>\s*<property id="2" value="\d"\/>\s*<property id="3" value="(\d)"\/>/g)]
        .map((m) => [components[m[1]].name, m[2]]));
    assert.deepStrictEqual(['wocHeadGeneral', 'wocHeadHud', 'wocHeadCarPlay', 'wocHeadAa'].map((n) => [focus[n], components[Object.keys(components)
        .find((id) => components[id].name === n)].properties.Focusable.value]), Array(4).fill(['0', 0]), 'the section headers take no focus');
    assert.strictEqual(main.find(([, , name]) => focus[name] === '3')[2], 'wocShowOn', 'the first row the controller stops on: Show on');
    assert.deepStrictEqual([widgets.wocGuide, widgets.wocProfile], Array(2).fill('LT_CheckBox_2Row_1TextDyn'));
    assert.deepStrictEqual([widgets.wocAaCard, widgets.wocHudKeep, widgets.wocHudSport, widgets.wocCpSameView], Array(4).fill('LT_CheckBox_3Row_1TextDyn'),
        'room for long translations and pending changes');
    // A native value list can hide the state's preview unless it names the pane itself.
    for (const id of ['62', '40', '74', '95']) {
        const list = components[id];
        assert.strictEqual(widgets[list.name], 'LT_ValueList_Regular');
        assert.deepStrictEqual(list.properties.Preview, { value: 70, type: 'UInt' });
        const xml = XML.split(`<component id="${id}" `)[1].split('</component>')[0];
        assert(xml.includes('<property id="4" value="70"/>'), `${list.name} needs its own preview reference`);
    }
    assert.deepStrictEqual([widgets.wocHudSize, widgets.wocAaZoom], Array(2).fill('LT_Slider_LeftJustified_Fill_Steps'));
    assert.deepStrictEqual([components['40'].name, components['40'].rows.map((r) => r.ItemText.value)], ['wocTurnCard', ['Off', 'Below the arrow', 'At the top']]);
    assert.deepStrictEqual(components['74'].rows.map((r) => r.ItemText.value), ['Off', 'Below the arrow', 'At the top', 'From map app (CarPlay)']);
    assert(/<component id="74" type="valueList" widget="LT_ValueList_Regular">\s*<property id="2" value="0"\/>/.test(XML));
    assert.deepStrictEqual(components['62'].rows.map((r) => r.ItemText.value), ['Cluster', 'HUD (experimental)', 'Cluster and HUD (experimental)', 'Off']);
    assert.deepStrictEqual([components['95'].name, components['95'].rows.map((r) => r.ItemText.value)], ['wocCpColours', ['Auto', 'Light', 'Dark']]);
    assert.deepStrictEqual(['MinValue', 'MaxValue', 'NumberOfSteps'].map((k) => components['52'].rows[0][k].value), [0, HUD_SIZE_STEPS, HUD_SIZE_STEPS],
        'the slider: one step for each 5 %');
    assert.deepStrictEqual([components['28'].name].concat(['MinValue', 'MaxValue', 'NumberOfSteps'].map((k) => components['28'].rows[0][k].value)),
        ['wocAaZoom', 0, 25, 25], 'the zoom: one step for each 10 dpi from 150 to 400, as patchd ships');
    /* every info row reads "Name: Value" */
    assert(main.filter(([, type, name]) => type === 'label' && !/^wocHead|^(wocProfileStatus|wocRestartStatus|wocWifi|wocWifiHint|wocTurnCardHint|wocCpSameViewOff|wocLayoutsPending)$/.test(name))
        .every(([, , , text]) => /^[A-Z][A-Za-z ]+: [A-Z\u2014]/.test(text)), 'info rows as Name: Value');
    const hidden = Object.values(components).filter((d) => d.properties && d.properties.Visible.value !== 1).map((d) => d.name);
    assert.deepStrictEqual(hidden.sort(), ['wocCpSameViewOff', 'wocLayoutsPending', 'wocProfileStatus', 'wocRestart', 'wocRestartStatus',
        'wocTurnCardCp', 'wocTurnCardHint', 'wocTurnCardSize', 'wocWifi', 'wocWifiHint']);
    assert(/<component id="34" type="button" widget="LT_Button_2Row_1TextDyn">\s*<property id="2" value="0"\/>/.test(XML), 'application.xml: the restart, hidden');
    ['29', '30', '64', '94', '97', '98'].forEach((id) => assert(new RegExp(`<component id="${id}" type="label" widget="LT_Label_[23]Row_1TextDyn">\\s*<property id="2" value="0"\\/>\\s*` +
        '<property id="3" value="0"\\/>').test(XML), `application.xml: ${components[id].name}, hidden and unfocusable`));
    console.log('ok   native sections, Show on first, both Turn card lists in place and conditional rows hidden');
    const logsPage = UI.containers['2'];
    assert.strictEqual(logsPage.name, 'ST_OnlineApps_WazeClusterLogs');
    assert.deepStrictEqual(logsPage.properties.ParentState, { value: 1, type: 'UInt' }, 'the Logs page is a child of the main page');
    assert(/<container id="2" type="state" widget="LT_State_Regular_ContentHidden">\s*<property id="9" value="1"\/>/.test(XML));
    assert.deepStrictEqual(xmlIds('2').map(([id, type]) => `${id} ${type}`).sort(),
        Object.entries(logsPage.components).map(([id, d]) => `${id} ${d.type}`).sort(), 'application.xml and uiDescription agree on the Logs page');
    assert.deepStrictEqual(xmlIds('2').map(([id]) => logsPage.components[id].name), ['wocLogsTitle', 'wocLogsPreview', 'wocCapture', 'wocCaptureStatus',
        'wocLogsSave', 'wocLogsStatus', 'wocLogsUrl', 'wocLogsRow1', 'wocLogsRow2', 'wocLogsRow3', 'wocLogsRow4', 'wocLogsRow5']);
    for (const [cid, slot] of [['1', 70], ['2', 83]]) {
        const state = UI.containers[cid];
        const xml = XML.split(`<container id="${cid}"`)[1].split('</container>')[0];
        assert(xml.startsWith(' type="state" widget="LT_State_Regular_ContentHidden">'));
        assert(xml.includes(`<property id="4" value="${slot}"/>`));
        assert(xml.includes(`<component id="${slot}" type="preview" widget="LT_PreviewTable_1Graphic_1TextBottom"/>`));
        assert.deepStrictEqual(state.properties.Preview, { value: slot, type: 'UInt' });
    }
    assert.deepStrictEqual(xmlIds('1').filter(([, type]) => type === 'separator')
        .map(([id]) => components[id].name), ['wocSepHud', 'wocSepCarPlay', 'wocSepAa']);
    assert.deepStrictEqual(Object.keys(focus).filter((n) => focus[n] === '3').sort(), Object.keys(MAIN).sort(),
        'every setting the controller can focus has a preview');
    assert.strictEqual(APP_JSON.application.entryPoints.length, 1);
    assert.deepStrictEqual(xmlIds('2').slice(2).map(([id]) => logsPage.components[id].rows[0].Text && logsPage.components[id].rows[0].Text.value)
        .slice(0, 4), ['Start capture', 'Capture: Unavailable', 'Save logs', 'Saved logs: Connecting…']);
    console.log('ok   the Logs page: Start capture and its row, Save logs and its row, QR code, address, five archives; a child of the main page');

    const render = new FakeRender(RSOCK);
    let patch = new FakePatch(PSOCK);
    await render.listen();
    await patch.listen();
    patch.res = SIZE;
    patch.announce('patched', 'high', null);
    render.stream(true);
    await until('fake showing', () => render.state === 'showing');

    try {
        process.exit = (code) => { throw new Error(`process.exit(${code})`); };
        runSource();
        OnlineApp.instance._profiles._pollMs = 20;
        const status = byName.wocStatus;
        await until('page shows the map', () => byName.wocMap.text === `Cluster map: Showing ${RENDER_PAGE} — ${RENDER_FPS}` && status.text === 'Status: Patched');
        assert(!logs.some((l) => /^error/.test(l)), logs.filter((l) => /^error/.test(l)).join('\n'));
        const preview = byName.wocPreview.cells;
        const logsPreview = byName.wocLogsPreview.cells;
        const images = path.join(PKG, 'rhmiData', 'variantGroups', 'Common', 'images');
        const bundled = new Set(['preview-logs.png']);
        function expectPreview(item, text = item.text) {
            assert.strictEqual(preview['0:Description'], text);
            const file = `preview-${item.image}.png`;
            assert.strictEqual(preview['0:Illustration'], file);
            bundled.add(file);
        }
        await until('first selection', () => byName.wocShowOn.shown() === 'Show on: Cluster');
        expectPreview(MAIN.wocShowOn.choices[0]);
        const button = byName.wocEnable;
        const fail = () => Promise.reject(new Error('write refused'));
        const setValue = button.setValue, setEnabled = button.setEnabled;
        button.text = button.enabled = null;
        button.setValue = button.setEnabled = fail;
        rhmi.emit('restoreHmi');
        await Promise.resolve();
        button.setValue = setValue;
        button.setEnabled = setEnabled;
        OnlineApp.instance._render();
        assert.deepStrictEqual([button.text, button.enabled], ['Patch', false], 'retry rejected cell and property on an identical render');
        let rejectOld;
        button.setValue = () => new Promise((resolve, reject) => { rejectOld = reject; });
        rhmi.emit('restoreHmi');
        let writes = 0;
        button.setValue = (...args) => { writes++; return setValue.apply(button, args); };
        rhmi.emit('restoreHmi');
        rejectOld(new Error('late rejection'));
        await Promise.resolve();
        OnlineApp.instance._render();
        assert.strictEqual(writes, 1, 'a stale failure cannot invalidate a successful restore');
        button.setValue = setValue;
        console.log('ok   rejected RHMI writes retry, a later restore survives an older rejection');
        const beforeBrowse = [render.received.length, patch.received.length];
        for (const [name, item] of Object.entries(MAIN)) {
            const row = byName[name];
            if (!row.visible) continue;
            const selection = item.choices ? item.choices[row.cells.SelectedItem] : item;
            const caption = name.startsWith('wocHud') ? HINTS.hud
                : name.startsWith('wocCp') ? HINTS.carplay
                : ['wocAaZoom', 'wocAaCard'].includes(name) ? HINTS.aaPatch : selection.text;
            row.emit('focus', item.choices ? { row: 0xffffffff } : { value: 1 });
            expectPreview(selection, caption);
            if (row.desc.type === 'valueList') {
                const selected = row.cells.SelectedItem;
                assert.strictEqual(item.choices.length, row.desc.rows.length);
                row.desc.rows.forEach((choice, index) => {
                    assert.strictEqual(choice.ItemText.value, item.choices[index].label);
                    assert.strictEqual(choice.ItemSelectionText.value, choice.ItemText.value);
                    const text = name === 'wocCpColours' ? HINTS.carplay : item.choices[index].text;
                    row.emit('focus', { row: index });
                    expectPreview(item.choices[index], text);
                    row.emit('focus', { row: index, value: false });
                    expectPreview(item.choices[index], text);
                });
                assert.strictEqual(row.cells.SelectedItem, selected, 'browsing never selects a choice');
                row.emit('focus', { row: -1 });
                expectPreview(selection, caption);
            }
        }
        assert.deepStrictEqual([render.received.length, patch.received.length], beforeBrowse, 'browsing sends no settings');

        byName.wocShowOn.emit('focus', { row: 3, value: true });
        assert.strictEqual(preview['0:Illustration'], 'preview-off.png');
        byName.wocGuide.emit('focus', { row: 0, value: 0 });
        assert.strictEqual(preview['0:Illustration'], 'preview-off.png', 'focus loss cannot replace the next choice');
        delete preview['0:Description'];
        rhmi.emit('restoreHmi');
        expectPreview(MAIN.wocShowOn.choices[3]);
        console.log('ok   native previews for all settings and open choices, focus loss and restore');
        byName.wocLogsUrl.emit('focus', { row: 0 });
        byName.wocLogsRow5.emit('focus', { row: 0 });
        assert.strictEqual(logsPreview['0:Description'], LOGS.capture, 'layout events are not focus');
        checkBindings();
        assert.strictEqual(byName.wocRestart.visible, false, 'restart button hidden while the map shows');
        assert.strictEqual(rhmi.handles.size, 0, 'no QR PNG generated before the Logs page opens');
        assert(!Object.keys(require.cache).some((k) => /\/src\/qr\.js$/.test(k)), 'qr.js not loaded before the Logs page opens');
        console.log('ok   a page opened while the map is up shows it');
        assert.deepStrictEqual(tileCalls, ['init', 'availability ENABLED'],
            'the tile: enabled, its name and icon left to the app manager');
        console.log('ok   the tile keeps the name and icon the app manager gave it');

        await until('patched: CarPlay\'s Remove patch button enabled, CarPlay\'s Patch button greyed', () => byName.wocDisable.enabled === true &&
            byName.wocEnable.enabled === false);
        byName.wocDisable.emit('action');
        await until('reverted', () => patch.count('revert') === 1 && !patch.busy && patch.state === 'original');
        await until('original: CarPlay\'s Patch button enabled, CarPlay\'s Remove patch button greyed', () => byName.wocEnable.enabled === true &&
            byName.wocDisable.enabled === false);
        ['wocEnable', 'wocCapture'].forEach((name) => byName[name].emit('action'));
        await until('apply and capture sent', () => patch.count('apply') === 1 && patch.count('capture-start') === 1 && !patch.busy);
        assert.deepStrictEqual(render.received, [], 'no command to the render');
        console.log('ok   CarPlay\'s Remove patch button enabled while patched, CarPlay\'s Patch button while not; presses go to the patch daemon, none to the render');

        /* Android Auto next to CarPlay: its line, Patch, then Remove patch, the zoom and the card. */
        const aaRow = () => ['wocAaEnable', 'wocAaDisable', 'wocAaZoom', 'wocAaCard'].map((n) => byName[n].enabled);
        const zoom = byName.wocAaZoom;
        await until('Android Auto off, Patch enabled', () => byName.wocAaStatus.text === 'Status: Not patched' &&
            JSON.stringify(aaRow()) === JSON.stringify([true, false, false, false]) && zoom.text === 'Zoom: —' && zoom.cells['0:Value'] === 0 &&
            byName.wocAaCard.text === "Hide phone's turn card" && byName.wocAaCard.selected === false);
        zoom.emit('focus', { value: true });
        expectPreview(MAIN.wocAaZoom, HINTS.aaPatch);
        byName.wocAaEnable.emit('action');
        await until('Android Auto armed, waiting for the restart; Zoom and the card offered meanwhile', () =>
            byName.wocAaStatus.text === 'Status: Patched after restart' && JSON.stringify(aaRow()) === JSON.stringify([false, true, true, true]) &&
            byName.wocRestart.visible === true);
        expectPreview(MAIN.wocAaZoom);
        byName.wocRestart.emit('focus', { value: true });
        expectPreview(MAIN.wocRestart);
        zoom.emit('focus', { value: true });
        patch.aaStart();
        await until('Android Auto on', () => byName.wocAaStatus.text === 'Status: Patched' &&
            JSON.stringify(aaRow()) === JSON.stringify([false, true, true, true]));
        assert.deepStrictEqual([zoom.text, zoom.cells['0:Value'], zoom.cells['0:MaxValue'], zoom.cells['0:NumberOfSteps']], ['Zoom: 180 dpi', 3, 25, 25],
            'the zoom: 180 dpi at step 3 of patchd\'s 150 to 400 by 10');
        zoom.turn(-1);
        assert.deepStrictEqual([zoom.text, zoom.cells['0:Value'], patch.count('aa-density')], ['Zoom: 170 dpi (after restart)', 2, 0],
            'a turn: shown at once, sent once it rests');
        await until('zoomed out, waiting for the restart', () => patch.received.some((m) => m.cmd === 'aa-density' && m.value === 170) &&
            zoom.text === 'Zoom: 170 dpi (after restart)' && zoom.cells['0:Value'] === 2 && byName.wocAaStatus.text === 'Status: Patched after restart' &&
            zoom.enabled === true);
        /* a turn patchd refuses: back to patchd's density */
        patch.aaRefuse = 'changed moments ago; try again in a few seconds';
        zoom.turn(1);
        zoom.turn(1);
        assert.deepStrictEqual([zoom.text, zoom.cells['0:Value']], ['Zoom: 190 dpi (after restart)', 4]);
        await until('refused: back to 170', () => patch.count('aa-density') === 2 && zoom.cells['0:Value'] === 2 &&
            zoom.text === 'Zoom: 170 dpi (after restart)');
        assert.strictEqual(patch.received.filter((m) => m.cmd === 'aa-density').pop().value, 190, 'two steps, one density');
        patch.aaRefuse = null;
        assert(status.text !== '' && !/Android Auto/.test(status.text), 'CarPlay\'s line is its own');
        await until('the card shown, offered while the Zoom waits', () => byName.wocAaCard.enabled === true && byName.wocAaCard.selected === false);
        const card = byName.wocAaCard;
        card.ticks.length = 0;
        card.press();
        await until('card hidden, waiting for the restart', () => patch.received.some((m) => m.cmd === 'aa-card' && m.value === 'hidden') &&
            patch.aa.pending === 'apply' && patch.aa.diskCard === 'hidden' && patch.aa.runCard === 'shown' && card.selected === true &&
            card.text === "Hide phone's turn card (after restart)");
        await sleep(100);
        assert(card.ticks.every((t) => t === true), `ticked from the press on, never unticked meanwhile: ${JSON.stringify(card.ticks)}`);
        patch.aa = Object.assign({}, patch.aa, { state: 'unknown', pending: 'apply', aapd: 'deferred', dpi: 160, density: 160, runDpi: 180, runCard: 'shown' });
        patch.announce('patched', 'high', null);
        await until('waiting for a restart', () => zoom.text === 'Zoom: 160 dpi (after restart)' && zoom.cells['0:Value'] === 1 &&
            byName.wocAaCard.text === "Hide phone's turn card (after restart)" && byName.wocAaCard.selected === true &&
            byName.wocAaStatus.text === 'Status: Patched after restart' && byName.wocRestart.visible === true);
        patch.aa = { state: 'original', density: 160, densities: [150, 400, 10], conflict: 'not supported on this cluster (KI_KOMBI_VARIANT 4; the map is made for KI_KOMBI_VARIANT 7)' };
        patch.announce('patched', 'high', null);
        await until('not supported', () => byName.wocAaStatus.text === 'Status: Not supported — this cluster' &&
            JSON.stringify(aaRow()) === JSON.stringify([false, false, false, false]) && byName.wocRestart.visible === false &&
            zoom.text === 'Zoom: \u2014' && zoom.cells['0:Value'] === 0);
        expectPreview(MAIN.wocAaZoom, HINTS.aaStatus);
        card.emit('focus', { value: true });
        expectPreview(MAIN.wocAaCard, HINTS.aaStatus);
        await sleep(450);
        zoom.turn(1);
        await until('a greyed slider turned: back where it was', () => zoom.cells['0:Value'] === 0);
        await sleep(600);
        assert.strictEqual(patch.count('aa-density'), 2, 'nothing sent');
        patch.aa = { state: 'patched', pending: 'revert', dpi: 160, density: 160, diskCard: 'shown', densities: [150, 400, 10] };
        patch.announce('patched', 'high', null);
        await until('removal pending', () => byName.wocAaStatus.text === 'Status: Removed after restart' && !card.enabled);
        expectPreview(MAIN.wocAaCard, HINTS.aaStatus);
        delete patch.aa.pending;
        patch.aa.changeAt = Date.now() + 5000;
        patch.announce('patched', 'high', null);
        await until('temporary delay', () => byName.wocAaStatus.text === 'Status: Patched' && !card.enabled);
        expectPreview(MAIN.wocAaCard);
        delete patch.aa.changeAt;
        patch.announce('patched', 'high', null);
        console.log('ok   Android Auto: its own line, Patch, Remove patch, the Zoom slider and the Hide phone\'s turn card checkbox with their values, marked while waiting; ' +
            'a turn shown at once and sent once it rests, a refused one back to patchd\'s; not supported on this cluster: every row greyed');

        {
            /* the turn card: a value list, At the top as shipped; each pick at once and through the render; the example only while it is on */
            const card = byName.wocTurnCard, show = byName.wocTurnCardShow;
            const phone = byName.wocTurnCardCp;
            const items = (menu) => menu.desc.rows.map((_, r) => menu.cells[`${r}:ItemText`]);
            await until('the turn card at the top, its example enabled', () => card.shown() === 'Turn card: At the top' && card.enabled === true && show.enabled === true);
            assert.deepStrictEqual(items(card), ['Off', 'Below the arrow', 'At the top']);
            const size = byName.wocTurnCardSize;
            assert(size.visible && size.enabled);
            assert.strictEqual(size.cells['0:Value'], 5);
            for (let i = 0; i < 10; i++) size.turn(1);
            assert.strictEqual(size.text, 'Size: 150 %');
            await until('card enlarged', () => render.turnCardSize === 150);
            for (let i = 0; i < 15; i++) size.turn(-1);
            await until('card reduced', () => render.turnCardSize === 75);
            await until('each slider change previews the card', () => (render.maneuvers || []).length === 25);
            assert(render.maneuvers.every((m) => m.kind === 'left' && m.if_idle === 1 && m.road === 'Example street'));
            render.maneuvers = [];
            render.turnCardSize = null;
            render._broadcast(render._status());
            await until('old tool: no size slider', () => !size.visible);
            render.turnCardSize = 100;
            render._broadcast(render._status());
            await until('size supported again', () => size.visible && size.cells['0:Value'] === 5);
            render.received = render.received.filter((m) => !['turn_card_size', 'maneuver'].includes(m.cmd));

            card.pick(0);
            assert.strictEqual(card.shown(), 'Turn card: Off', 'at once');
            await until('off', () => render.turnCard === 'off' && card.shown() === 'Turn card: Off' && show.enabled === false);
            assert(!size.visible && !size.enabled);
            await sleep(450);   /* past the press debounce */
            byName.wocTurnCardShow.emit('focus', { value: true });
            assert.strictEqual(preview['0:Description'], HINTS.example);
            card.emit('focus', { row: 1 });
            card.pick(1);
            card.emit('focus', { row: 0xffffffff });
            expectPreview(MAIN.wocTurnCard.choices[1]);
            await until('below the arrow', () => render.turnCard === 'bottom' && card.shown() === 'Turn card: Below the arrow' && show.enabled === true);
            show.press();
            await until('the example sent', () => (render.maneuvers || []).length === 1);
            // The example's 10-second clear would otherwise reach an unrelated settings test.
            clearTimeout(OnlineApp.instance._control._turnCardExample);
            assert.deepStrictEqual(render.maneuvers[0], { cmd: 'maneuver', kind: 'left', distance: '200 m', road: 'Example street' }, 'the example manoeuvre');
            await sleep(450);
            card.pick(2);
            await until('at the top again', () => render.turnCard === 'top' && card.shown() === 'Turn card: At the top' && show.enabled === true);
            await sleep(450);
            card.pick(2);
            await sleep(100);
            assert.deepStrictEqual(render.received.filter((m) => m.cmd === 'turn_card').map((m) => m.mode), ['off', 'bottom', 'top'],
                'the one shown picked again: nothing sent');
            /* a render without the card: a dash in place of Off, greyed, a pick going back */
            render.turnCard = null;
            render.announce(render.state, render.reason);
            await until('none: a dash, greyed', () => card.shown() === 'Turn card: \u2014' && card.enabled === false && show.enabled === false);
            assert.deepStrictEqual(items(card), ['\u2014', 'Below the arrow', 'At the top']);
            await sleep(450);
            card.pick(1);
            await until('a greyed value list picked: back where it was', () => card.cells.SelectedItem === 0);
            await sleep(100);
            assert.strictEqual(render.received.filter((m) => m.cmd === 'turn_card').length, 3, 'a greyed value list picked sends nothing');
            render.turnCard = 'top';
            render.announce(render.state, render.reason);
            await until('at the top', () => card.shown() === 'Turn card: At the top' && card.enabled === true);
            render.carplayCard = 0;
            render.announce(render.state, render.reason);
            await until('CarPlay offers a fourth choice', () => phone.visible && !card.visible);
            assert.deepStrictEqual(items(phone), ['Off', 'Below the arrow', 'At the top', 'From map app (CarPlay)']);
            assert.strictEqual(phone.shown(), 'Turn card: At the top');
            phone.emit('focus', { row: 0xffffffff });
            expectPreview(MAIN.wocTurnCardCp.choices[2]);
            phone.emit('focus', { row: 3 });
            expectPreview(MAIN.wocTurnCardCp.choices[3]);
            assert.strictEqual(render.carplayCard, 0, 'browsing leaves the saved choice alone');
            phone.pick(3);
            assert.strictEqual(phone.shown(), 'Turn card: From map app (CarPlay)');
            await until('phone draws the card', () => render.carplayCard === 1 && !show.visible && !show.enabled);
            phone.emit('focus', { row: 0xffffffff });
            expectPreview(MAIN.wocTurnCardCp.choices[3]);
            phone.emit('focus', { row: 3 });
            render.carplayCard = undefined;
            render.announce(render.state, render.reason);
            await until('three overlay choices', () => !phone.visible && card.visible && show.visible && show.enabled);
            assert.deepStrictEqual(items(card), ['Off', 'Below the arrow', 'At the top']);
            assert.strictEqual(card.shown(), 'Turn card: At the top');
            expectPreview(MAIN.wocTurnCard.choices[2]);
            phone.emit('focus', { row: 3 });
            expectPreview(MAIN.wocTurnCard.choices[2]);
            render.carplayCard = 1;
            render.announce(render.state, render.reason);
            await until('the iPhone returns', () => phone.visible && !card.visible && !show.visible);
            assert.strictEqual(phone.shown(), 'Turn card: From map app (CarPlay)');
            expectPreview(MAIN.wocTurnCardCp.choices[3]);
            await sleep(450);
            phone.pick(1);
            await until('the overlay takes over', () => render.carplayCard === 0 && render.turnCard === 'bottom' && show.visible && show.enabled);
            assert.deepStrictEqual(fs.readdirSync(images).filter((n) => n.startsWith('preview-')).sort(), [...bundled].sort());
            for (const file of bundled) {
                const png = fs.readFileSync(path.join(images, file));
                assert.strictEqual(png.toString('ascii', 1, 4), 'PNG');
                assert.deepStrictEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [957, 639], file);
            }
            console.log('ok   From map app (CarPlay) only when available, the example only for the overlay, the menu follows a phone change');
            render.received = render.received.filter((m) => m.cmd !== 'turn_card' && m.cmd !== 'maneuver');
            console.log('ok   all bundled illustrations, turn card positions and example; ' +
                'a dash and greyed for a render without it; Show an example sends one, greyed while off');

            /* the line under the turn card: what to change in the car while a cluster setting keeps the card empty */
            const hint = byName.wocTurnCardHint, TO_DO = 'Instrument cluster \u203a Central display area: Map view or Route preview';
            assert.strictEqual(hint.visible, false, 'no line while the render reports no cause');
            for (const cause of ['off', 'assisted_driving_view']) {
                render.turnCardBlocked = cause;
                render.announce(render.state, render.reason);
                await until(`the line for ${cause}`, () => hint.visible === true && hint.text === TO_DO);
                render.turnCardBlocked = null;
                render.announce(render.state, render.reason);
                await until(`the line gone after ${cause}`, () => hint.visible === false);
            }
            render.turnCardBlocked = 'something_newer';
            render.announce(render.state, render.reason);
            await sleep(100);
            assert.strictEqual(hint.visible, false, 'no line for a cause the app does not know');
            render.turnCardBlocked = null;
            render.announce(render.state, render.reason);
            console.log('ok   the turn card\'s line: what to set in the car while the render reports Off or Assisted Driving View as the cause; none otherwise');
        }
        const guide = byName.wocGuide;
        await until('the switch enabled, ticked', () => guide.enabled === true && guide.selected === true);
        guide.press();
        await until('unticked by the render', () => render.hide === 0 && guide.selected === false);
        assert.deepStrictEqual(render.received, [{ cmd: 'guide', hide: 0 }], 'one guide command');
        await sleep(450);
        guide.press();
        await until('ticked again', () => render.hide === 1 && guide.selected === true);
        assert.deepStrictEqual(render.received[1], { cmd: 'guide', hide: 1 });
        render.received.length = 0;
        console.log('ok   Hide BMW\'s turn box: ticked as the render says, each press flips it through the render');

        render.guideDisabled = 1;
        render.announce(render.state, render.reason);
        await until('unavailable', () => guide.enabled === false && guide.selected === false &&
            guide.text === "Hide BMW's turn box");
        await sleep(450);
        guide.press();
        assert.strictEqual(guide.selected, false, 'a stale press restores the unavailable checkbox');
        await sleep(100);
        assert.deepStrictEqual(render.received, [], 'no command while unavailable');
        render.guideDisabled = 0;
        render.announce(render.state, render.reason);
        await until('available again', () => guide.enabled === true && guide.selected === true &&
            guide.text === "Hide BMW's turn box");
        console.log('ok   held off by the cluster renderer: greyed and unticked, its label kept, presses send nothing');

        /* ---- where the map shows, and the HUD ---- */
        const showOn = byName.wocShowOn;
        const size = byName.wocHudSize;
        const hudRows = () => ['wocHudKeep', 'wocHudSport', 'wocHudSize', 'wocHudLeft', 'wocHudRight', 'wocHudUp', 'wocHudDown'].map((n) => byName[n].enabled);
        const own = byName.wocProfile;
        const sync = OnlineApp.instance._profiles;
        const mapWrites = () => patch.received.filter((m) => ['cluster', 'hud', 'hud-size', 'hud-pos', 'hud-keep-shown', 'hud-hide-sport'].includes(m.cmd));

        const profileLine = byName.wocProfileStatus;
        /* no driver with own settings: the shared settings are the only
         * ones; with no driver profile read (an empty value), Show on acts,
         * its writes name no profile, and no line says the profile is unreadable */
        await until('reads with nothing to go by', () => sync.unreadable());
        assert(showOn.enabled === true && own.enabled === false && profileLine.visible === false,
            'no own settings: Show on acts without a driver profile, no line about it');
        await sleep(450);
        showOn.pick(3);
        await until('Off, saved without a profile', () => render.cluster === 0 && patch.map.cluster === 0 &&
            JSON.stringify(mapWrites().slice(-1)) === JSON.stringify([{ cmd: 'cluster', on: 0 }]));
        showOn.pick(0);
        await until('the cluster again', () => render.cluster === 1 && patch.map.cluster === 1 && showOn.shown() === 'Show on: Cluster');
        console.log('ok   no driver with own settings: Show on acts with no driver profile read, its writes name none');

        /* another driver with own settings (patchd says so): until a driver
         * profile is read, Show on, the HUD's rows and Own greyed, the line
         * says the profile cannot be read; a pick or press saves nothing */
        patch.own['a1b2c3d4-0000-4000-8000-000000000009'] = Object.assign({}, patch.map);
        patch._broadcast(patch._status());
        await until('greyed, the line shown', () => showOn.enabled === false && profileLine.visible === true &&
            profileLine.text === "Driver profile can't be read");
        assert(hudRows().every((e) => e === false) && own.enabled === false && own.selected === false &&
            own.text === 'Own settings for this driver', 'greyed until a driver profile is settled');
        assert.strictEqual(patch.count('profile'), 0, 'an empty value tells patchd nothing');
        const writesBefore = mapWrites().length;
        render.received.length = 0;
        await sleep(450);
        showOn.pick(1);
        await until('a greyed value list picked: back where it was', () => showOn.shown() === 'Show on: Cluster');
        own.press();
        await until('a greyed checkbox pressed: unticked again', () => own.selected === false);
        await sleep(100);
        assert.deepStrictEqual(render.received, [], 'a pick before the profile is settled: nothing to the render');
        assert.strictEqual(mapWrites().length, writesBefore, 'a pick before the profile is settled: nothing saved');
        assert.strictEqual(patch.count('profile-own'), 0, 'a greyed checkbox pressed asks nothing');
        /* the guest profile, on the shared settings */
        sessionUser = GUEST;
        await until('the guest profile settled', () => sync.profile === GUEST && showOn.enabled === true && profileLine.visible === false);
        await sleep(450);
        console.log('ok   another driver with own settings: until a driver profile is settled, Show on, the HUD\'s rows and Own greyed, ' +
            'the line says the profile cannot be read; a pick sends and saves nothing');

        await until('the cluster, the HUD off', () => showOn.shown() === 'Show on: Cluster' && showOn.enabled === true &&
            byName.wocHud.text === 'HUD map: Off' && size.text === 'Size: Standard' && size.cells['0:Value'] === 5 &&
            byName.wocHudPos.text === 'Position: Centre');
        assert(hudRows().every((e) => e === false) && byName.wocHudCentre.enabled === false, 'the size and position greyed while off');
        render.received.length = 0;
        size.turn(1);
        await until('a greyed slider turned: back where it was', () => size.cells['0:Value'] === 5);
        assert.deepStrictEqual(render.received, [], 'nothing sent');
        showOn.pick(1);
        await until('the HUD alone', () => render.hud === 1 && render.cluster === 0 && showOn.shown() === 'Show on: HUD (experimental)' &&
            byName.wocHud.text === 'HUD map: Showing' && byName.wocMap.text === 'Cluster map: Off' && byName.wocGuide.enabled === false);
        assert.deepStrictEqual(mapWrites().slice(-2), [{ cmd: 'hud', on: 1, profile: GUEST, own: 0 }, { cmd: 'cluster', on: 0, profile: GUEST, own: 0 }],
            'each write names the driver profile and the settings the page showed');
        guide.press();
        assert.deepStrictEqual(guide.ticks.slice(-2), [false, true], 'a stale press restores the saved tick while the cluster is off');
        byName.wocGuide.emit('focus', { value: 1 });
        assert.strictEqual(preview['0:Description'], HINTS.cluster);
        size.emit('focus', { value: true });
        expectPreview(MAIN.wocHudSize);
        await until('the size and position enabled', () => hudRows().every((e) => e === true));
        assert.deepStrictEqual(render.received, [{ cmd: 'hud', on: '1' }, { cmd: 'cluster', on: '0' }], 'the HUD on, then the cluster off');
        await until('saved', () => patch.map.hud === 1 && patch.map.cluster === 0);
        size.turn(1);
        await until('larger', () => size.text === 'Size: 60 %' && render.hudWidth === 60 && size.cells['0:Value'] === 6);
        assert.strictEqual(render.count('guide'), 0, 'no turn box change while the cluster is off');
        await until('saved', () => patch.received.some((m) => m.cmd === 'hud-size' && m.hud_width_pct === 60));
        size.turn(-1);
        size.turn(-1);
        await until('smaller', () => size.text === 'Size: 50 %' && render.hudWidth === 50);
        byName.wocHudLeft.emit('action');
        await until('moved', () => byName.wocHudPos.text === 'Position: 10 px left' && byName.wocHudCentre.enabled === true);
        /* the HUD map over BMW's pop-ups: gives way by default; a press keeps it shown, the render's answer ticks it, patchd saves it */
        const keep = byName.wocHudKeep;
        await until('the move at the render', () => render.hudX === -10);
        assert(keep.enabled === true && keep.selected === false && keep.text === "Keep HUD map over BMW's pop-ups", 'gives way by default');
        render.received.length = 0;
        keep.press();
        await until('kept shown', () => render.hudKeep === 1 && keep.selected === true);
        assert.deepStrictEqual(render.received, [{ cmd: 'hud', hud_keep_shown: '1' }], 'one command to the render');
        await until('saved', () => patch.received.some((m) => m.cmd === 'hud-keep-shown' && m.on === 1) && patch.map.hud_keep_shown === 1);
        await sleep(450);
        keep.press();
        await until('gives way again', () => render.hudKeep === 0 && keep.selected === false && patch.map.hud_keep_shown === 0);
        render.hudKeep = null;   /* a render without the setting */
        render.announce(render.state, render.reason);
        await until('a render without it: greyed, unticked', () => keep.enabled === false && keep.selected === false);
        render.received.length = 0;
        await sleep(450);
        keep.press();
        await until('a greyed checkbox pressed: unticked again', () => keep.selected === false);
        await sleep(100);
        assert.deepStrictEqual(render.received, [], 'nothing sent');
        render.hudKeep = 0;
        render.announce(render.state, render.reason);
        await until('enabled again', () => keep.enabled === true);
        /* Hide HUD map in Sport mode: unticked by default; a press ticks it at the render, patchd saves it; in a Sport mode the
         * HUD map goes and its row says so, back with the mode gone; greyed for a render without the setting */
        const sport = byName.wocHudSport;
        assert(sport.enabled === true && sport.selected === false && sport.text === 'Hide HUD map in Sport mode', 'shown in Sport by default');
        driveMode('SPORT');
        await sleep(100);
        assert.strictEqual(byName.wocHud.text, 'HUD map: Showing', 'unticked: a Sport mode changes nothing');
        render.received.length = 0;
        await sleep(450);
        sport.press();
        await until('ticked in a Sport mode: the HUD map hidden, its row says so', () => render.hudHideSport === 1 && sport.selected === true &&
            render.sport === 1 && byName.wocHud.text === 'HUD map: Hidden in Sport mode');
        assert.deepStrictEqual(render.received, [{ cmd: 'hud', hud_hide_sport: '1' }, { cmd: 'drive', sport: '1' }], 'the setting, then the mode, to the render');
        await until('saved', () => patch.received.some((m) => m.cmd === 'hud-hide-sport' && m.on === 1) && patch.map.hud_hide_sport === 1);
        assert(sport.enabled === true && hudRows().every((e) => e === true), 'the HUD\'s rows act while the map is hidden for Sport');
        driveMode('COMFORT');
        await until('Comfort: the HUD map back', () => render.sport === 0 && byName.wocHud.text === 'HUD map: Showing');
        driveMode('SPORT_PLUS');
        await until('Sport+: hidden again', () => byName.wocHud.text === 'HUD map: Hidden in Sport mode');
        await sleep(450);
        sport.press();
        await until('unticked in a Sport mode: the HUD map back', () => render.hudHideSport === 0 && sport.selected === false &&
            patch.map.hud_hide_sport === 0 && byName.wocHud.text === 'HUD map: Showing');
        driveMode('COMFORT');
        render.hudHideSport = null;   /* a render without the setting */
        render.announce(render.state, render.reason);
        await until('a render without it: greyed, unticked', () => sport.enabled === false && sport.selected === false);
        render.received.length = 0;
        await sleep(450);
        sport.press();
        await until('a greyed checkbox pressed: unticked again', () => sport.selected === false);
        await sleep(100);
        assert.deepStrictEqual(render.received, [], 'nothing sent');
        render.hudHideSport = 0;
        render.announce(render.state, render.reason);
        await until('enabled again', () => sport.enabled === true);
        await sleep(450);
        showOn.pick(2);
        await until('both', () => render.cluster === 1 && showOn.shown() === 'Show on: Cluster and HUD (experimental)' &&
            byName.wocGuide.enabled === true);
        byName.wocHudSize.emit('focus', { value: true });
        expectPreview(MAIN.wocHudSize);
        render.hudState = 'disabled';
        render.announce(render.state, render.reason);
        await until('disabled after errors', () => byName.wocHud.text === 'HUD map: Disabled after errors' &&
            showOn.shown() === 'Show on: Cluster and HUD (experimental)' && hudRows().every((e) => e === false) && byName.wocHudCentre.enabled === false);
        expectPreview(MAIN.wocHudSize, HINTS.hudDisabled);
        render.hudState = null;
        await sleep(450);
        render.received.length = 0;
        showOn.pick(2);
        await sleep(100);
        assert.deepStrictEqual(render.received, [], 'the choice it has: nothing sent');
        await sleep(450);
        showOn.pick(0);
        await until('the cluster again', () => render.hud === 0 && showOn.shown() === 'Show on: Cluster' && byName.wocHud.text === 'HUD map: Off');
        render.received.length = 0;
        /* Off: the map on neither, both rows Off, the HUD's rows and the turn box greyed, saved; both again, Off from
         * both, Cluster again */
        const offShown = () => showOn.shown() === 'Show on: Off' && byName.wocMap.text === 'Cluster map: Off' &&
            byName.wocHud.text === 'HUD map: Off' && byName.wocGuide.enabled === false && hudRows().every((e) => e === false) &&
            byName.wocHudCentre.enabled === false && showOn.enabled === true;
        const saves = () => patch.received.filter((m) => /^(cluster|hud)$/.test(m.cmd)).length;
        let saved = saves();
        await sleep(450);
        showOn.pick(3);
        await until('off from the cluster', () => render.cluster === 0 && render.hud === 0 && offShown());
        assert.deepStrictEqual(render.received, [{ cmd: 'cluster', on: '0' }], 'only the cluster off');
        await until('off saved', () => saves() === saved + 1);
        assert.deepStrictEqual(patch.received.slice(-1), [{ cmd: 'cluster', on: 0, profile: GUEST, own: 0 }]);
        render.received.length = 0;
        size.turn(1);
        byName.wocHudLeft.emit('action');
        await sleep(100);
        assert.deepStrictEqual(render.received, [], 'greyed while off: nothing sent');
        await sleep(450);
        showOn.pick(2);
        await until('both from off', () => render.cluster === 1 && render.hud === 1 &&
            showOn.shown() === 'Show on: Cluster and HUD (experimental)' && hudRows().every((e) => e === true) && byName.wocGuide.enabled === true);
        render.received.length = 0;
        saved = saves();
        await sleep(450);
        showOn.pick(3);
        await until('off from both', () => render.cluster === 0 && render.hud === 0 && offShown());
        assert.deepStrictEqual(render.received, [{ cmd: 'cluster', on: '0' }, { cmd: 'hud', on: '0' }], 'both off');
        await until('off from both saved', () => saves() === saved + 2);
        await sleep(450);
        showOn.pick(0);
        await until('the cluster from off', () => render.cluster === 1 && render.hud === 0 && showOn.shown() === 'Show on: Cluster' &&
            byName.wocGuide.enabled === true && /^Cluster map: Showing/.test(byName.wocMap.text));
        render.received.length = 0;
        /* the render on neither (its own configuration): Off shown, a choice to make */
        render.cluster = 0;
        render.announce(render.state, render.reason);
        await until('neither', () => showOn.shown() === 'Show on: Off' && showOn.enabled === true &&
            showOn.cells['1:ItemText'] === 'HUD (experimental)');
        await sleep(450);
        showOn.pick(0);
        await until('the cluster', () => render.cluster === 1 && showOn.shown() === 'Show on: Cluster');
        render.received.length = 0;
        console.log('ok   where the map shows: a value list, Cluster by default, each choice through the render and patchd, the HUD on first, ' +
            'Off for neither, the HUD\'s rows and the turn box greyed then; the HUD: off by default with its size and position greyed; ' +
            'the size slider, Position and Keep HUD map over BMW\'s pop-ups change it, the checkbox greyed for a render without it; ' +
            'Hide HUD map in Sport mode hides it in a Sport mode and says so, greyed with the HUD off and for a render without it; ' +
            'Disabled after errors greys them');

        /* ---- own settings per driver profile ---- */
        sessionUser = 'a1b2c3d4-0000-4000-8000-000000000001';
        await until('driver A: enabled, unticked', () => sync.profile === sessionUser && own.enabled === true && own.selected === false);
        await sleep(450);
        own.ticks.length = 0;
        own.press();
        await until('ticked', () => patch.received.some((m) => m.cmd === 'profile-own' && m.id === sessionUser && m.on === 1) &&
            own.selected === true && own.enabled === true);
        await sleep(100);
        assert(own.ticks.every((v) => v === true), `ticked from the press on, never unticked meanwhile: ${JSON.stringify(own.ticks)}`);
        await sleep(450);
        showOn.pick(1);
        await until('A: the HUD alone, saved', () => render.hud === 1 && render.cluster === 0 && showOn.shown() === 'Show on: HUD (experimental)' &&
            patch.map.hud === 1 && patch.map.cluster === 0);
        sessionUser = 'a1b2c3d4-0000-4000-8000-000000000002';
        await until('B, without its own: the shared settings, the cluster', () => render.cluster === 1 && render.hud === 0 &&
            showOn.shown() === 'Show on: Cluster' && own.selected === false && own.enabled === true);
        sessionUser = 'a1b2c3d4-0000-4000-8000-000000000001';
        await until('A again: its HUD, ticked', () => render.hud === 1 && render.cluster === 0 && showOn.shown() === 'Show on: HUD (experimental)' &&
            own.selected === true);
        /* patchd put B's settings in effect before A's page write reached it
         * (the profile sync racing the page): refused, nothing saved, the
         * render back to the stored settings, the profile told again */
        const aOwn = JSON.stringify(patch.own[sessionUser]), shared = JSON.stringify(patch.shared);
        patch.current = 'a1b2c3d4-0000-4000-8000-000000000002';
        patch.active = null;
        patch.map = patch.shared;
        const toldBefore = patch.count('profile');
        await sleep(450);
        showOn.pick(3);
        await until('refused: the render back to the stored settings, A told again and its own on the render', () =>
            patch.count('profile') > toldBefore && patch.current === sessionUser && render.hud === 1 && render.cluster === 0 &&
            showOn.shown() === 'Show on: HUD (experimental)');
        assert(mapWrites().slice(-1)[0].profile === sessionUser && mapWrites().slice(-1)[0].own === 1, 'the write named A\'s own settings');
        assert(render.received.some((m) => m.cmd === 'hud' && m.on === '0'), 'the render had taken the pick');
        assert.strictEqual(JSON.stringify(patch.own[sessionUser]), aOwn, 'A\'s own settings unchanged');
        assert.strictEqual(JSON.stringify(patch.shared), shared, 'the shared settings unchanged');
        console.log('ok   a page write patchd refuses (another driver profile in effect): nothing saved, the render back to the ' +
            'stored settings, the profile told again');
        await sleep(450);
        own.press();
        await until('unticked: the shared settings back', () => own.selected === false && own.enabled === true && render.cluster === 1 &&
            render.hud === 0 && showOn.shown() === 'Show on: Cluster');
        const told = patch.count('profile');
        sessionUser = '';
        await until('empty reads: greyed, the line shown', () => own.enabled === false && showOn.enabled === false &&
            byName.wocProfileStatus.visible === true);
        assert(patch.count('profile') === told && showOn.shown() === 'Show on: Cluster', 'empty reads tell patchd nothing and keep what is shown');
        sessionUser = 'a1b2c3d4-0000-4000-8000-000000000001';
        await until('read again: enabled, the line hidden', () => own.enabled === true && showOn.enabled === true &&
            byName.wocProfileStatus.visible === false);
        render.received.length = 0;
        console.log('ok   Own settings for this driver: greyed until a profile is read; ticked, the profile keeps its own map settings; ' +
            'a switch moves the render to the other profile\'s or the shared settings; unticked, the shared ones back; empty reads grey the page under the line until the profile reads again');

        byName.ST_OnlineApps_WazeCluster.emit('visible', { visible: false });
        await until('sockets closed', () => render._clients.size === 0 && patch._clients.size === 0);
        console.log('ok   hiding the page closes both sockets');

        render.stream(false);
        patch.announce('patched', 'high', null);
        /* the render shows other settings than the ones stored for the driver
         * in effect (the shared ones, on the cluster): the page opened, it is
         * moved to them */
        render.cluster = 0;
        render.hud = 1;
        render.received.length = 0;
        byName.ST_OnlineApps_WazeCluster.emit('visible', { visible: true });
        await until('page reads the current state', () => status.text === 'Status: Patched' && byName.wocMap.text === 'Cluster map: Waiting for the phone');
        await until('the stored settings on the render and the page', () => render.cluster === 1 && render.hud === 0 &&
            showOn.shown() === 'Show on: Cluster');
        console.log('ok   the page opened: the render moved to the settings stored for the driver profile in effect');

        /* a driver switch while the app is in the background, its poll not
         * yet come: back in focus, the page loads the new driver's stored
         * settings at once */
        const B = 'a1b2c3d4-0000-4000-8000-000000000002';
        patch.own[B] = { cluster: 0, hud: 1, hud_width_pct: 0, hud_offset_x: 0, hud_offset_y: 0, hud_keep_shown: 0 };
        byName.ST_OnlineApps_WazeCluster.emit('visible', { visible: false });
        await until('hidden', () => render._clients.size === 0 && patch._clients.size === 0);
        sync._pollMs = 600000;
        await until('no read on its way', () => !sync._polling);
        clearTimeout(sync._timer);
        sessionUser = B;
        const t0 = Date.now();
        byName.ST_OnlineApps_WazeCluster.emit('visible', { visible: true });
        await until('B\'s own settings: the HUD alone', () => sync.profile === B && render.hud === 1 && render.cluster === 0 &&
            showOn.shown() === 'Show on: HUD (experimental)' && showOn.enabled === true);
        assert(Date.now() - t0 < 1500, `at once, not at a poll: ${Date.now() - t0} ms`);
        console.log('ok   back in focus after a driver switch in the background: the new driver\'s stored settings at once');
        sessionUser = 'a1b2c3d4-0000-4000-8000-000000000001';
        sync._pollMs = 20;
        sync.load();
        await until('A again', () => sync.profile === sessionUser && render.cluster === 1);
        console.log('ok   a page opened again reads the render\'s current state');

        /* The patch the install wrote, from the daemon: its line, Patch
         * greyed, Remove patch and the restart offered. */
        patch.pending = 'apply';
        patch.announce('unknown', 'high', 'patch written; takes effect at the next head-unit start', 'deferred');
        await until('pending on screen', () => status.text === 'Status: Patched after restart' && byName.wocMap.text === 'Cluster map: Waiting for the phone' &&
            byName.wocEnable.enabled === false && byName.wocDisable.enabled === true &&
            byName.wocRestart.visible === true && byName.wocRestart.enabled === true);
        console.log('ok   a pending patch from the daemon: its line, Patch greyed, Remove patch and the restart offered');

        /* Before the head-unit start that starts the daemon: from the marker. */
        byName.ST_OnlineApps_WazeCluster.emit('visible', { visible: false });
        await until('closed', () => patch._clients.size === 0);
        await patch.close();
        fs.writeFileSync(PENDING, JSON.stringify({ action: 'apply' }) + '\n');
        byName.ST_OnlineApps_WazeCluster.emit('visible', { visible: true });
        await until('pending from the marker', () => status.text === 'Status: Patched after restart' &&
            byName.wocEnable.enabled === false && byName.wocDisable.enabled === false && byName.wocRestart.visible === false &&
            byName.wocAaStatus.text === 'Status: Unavailable');
        console.log('ok   installed, the daemon not yet running: the marker\'s pending patch, every button greyed');

        /* The daemon up with the pending patch: the restart press reboots once. */
        patch = new FakePatch(PSOCK);
        await patch.listen();
        patch.pending = 'apply';
        patch.announce('unknown', 'high', 'patch written; takes effect at the next head-unit start', 'deferred');
        await until('restart offered', () => byName.wocRestart.visible === true && byName.wocRestart.enabled === true &&
            byName.wocRestartStatus.visible === false);
        /* NSM does not take it: the reason on the restart's line, CarPlay's line as it was */
        patch.rebootFails = 'refused';
        byName.wocRestart.emit('action');
        await until('failed on screen', () => byName.wocRestartStatus.text === 'Restart: Failed, not accepted' &&
            byName.wocRestartStatus.visible === true && status.text === 'Status: Patched after restart' && byName.wocRestart.enabled === true);
        console.log('ok   a failed restart: its reason on the restart\'s own line, CarPlay\'s line unchanged, the button back');
        patch.rebootFails = null;
        await sleep(450);
        byName.wocRestart.emit('action');
        await until('rebooted once more', () => patch.reboots === 2);
        await until('restarting on screen', () => byName.wocRestartStatus.text === 'Restart: In progress' && byName.wocRestart.enabled === false &&
            status.text === 'Status: Patched after restart');
        await sleep(450);
        byName.wocRestart.emit('action');
        await sleep(100);
        assert.strictEqual(patch.count('reboot'), 2, 'a greyed button pressed sends nothing');
        console.log('ok   pressing the restart button restarts the unit once; pressed again while greyed, nothing');

        const reopen = async (failure) => {
            OnlineApp.instance.emit('changeVisibility', { visible: false });
            await until('page closed', () => !patch._clients.size);
            if (failure) {
                patch.restart = { state: 'failed', code: failure };
                patch._rebooting = false;
                patch._broadcast({ ev: 'reboot-reply', ok: false, reason: failure });
                patch._broadcast(patch._status());
            }
            byName.ST_OnlineApps_WazeCluster.emit('visible', { visible: true });
            await until('restart status received', () => OnlineApp.instance._control.restartNeeded() && byName.wocRestartStatus.visible);
        };
        await reopen();
        assert.strictEqual(byName.wocRestartStatus.text, 'Restart: In progress');
        assert(!byName.wocRestart.enabled && !byName.wocCapture.enabled);
        await reopen('refused');
        assert.strictEqual(byName.wocRestartStatus.text, 'Restart: Failed, not accepted');
        assert(byName.wocRestart.enabled && byName.wocCapture.enabled);
        console.log('ok   reopening during a restart follows the daemon, including a failure missed while hidden');

        /* CarPlay's cluster map colours: a value list, greyed with a dash in
         * place of Auto from a patchd without them and while its hooks do not
         * run; each pick shows at once and goes to patchd. */
        const colours = byName.wocCpColours;
        const coloursItems = () => [0, 1, 2].map((r) => colours.cells[`${r}:ItemText`]);
        await until('Cluster map colours greyed from a patchd without them', () =>
            colours.shown() === 'Cluster map colours: \u2014' && colours.enabled === false);
        assert.deepStrictEqual(coloursItems(), ['\u2014', 'Light', 'Dark'], 'a dash in place of Auto');
        patch.setCarplayView({ colours: 'auto', supported: null, hooks_why: null });
        await sleep(50);
        assert.deepStrictEqual([colours.shown(), colours.enabled], ['Cluster map colours: \u2014', false], 'the hooks not known: greyed');
        colours.pick(2);
        colours.pick(1);
        await until('both picks while greyed go back to the saved row', () => colours.cells.SelectedItem === 0);
        await sleep(450);
        assert.strictEqual(patch.count('carplay-view'), 0, 'a greyed value list picked sends nothing');
        patch.setCarplayView({ supported: true });
        await until('Auto', () => colours.shown() === 'Cluster map colours: Auto' && colours.enabled === true);
        assert.deepStrictEqual(coloursItems(), ['Auto', 'Light', 'Dark']);
        for (const [row, name, value] of [[1, 'Light', 'day'], [2, 'Dark', 'night'], [0, 'Auto', 'auto']]) {
            colours.emit('focus', { row });
            expectPreview(MAIN.wocCpColours.choices[row]);
            colours.pick(row);
            assert.strictEqual(colours.shown(), `Cluster map colours: ${name}`, `${name} at once`);
            await until(name, () => colours.shown() === `Cluster map colours: ${name}` && patch.carplayView.colours === value);
        }
        colours.pick(0);
        await sleep(450);
        assert.deepStrictEqual(patch.received.filter((m) => m.cmd === 'carplay-view').map((m) => m.colours), ['day', 'night', 'auto'],
            'the colours shown picked again: nothing sent');
        patch.setCarplayView({ colours: 'night' });
        await until('patchd\'s Dark', () => colours.shown() === 'Cluster map colours: Dark');
        patch.setCarplayView({ supported: false, hooks_why: 'no colour mode function found' });
        await until('the hooks off: greyed', () => colours.shown() === 'Cluster map colours: \u2014' && colours.enabled === false);
        console.log('ok   Cluster map colours: a value list of Auto, Light, Dark, greyed with a dash until patchd\'s hooks run in carplay; ' +
            'each pick at once and through patchd');

        /* Same Apple Maps view on both screens: patchd's answer ticks it; marked
         * until a connection has it; the line while patchd turned it off. */
        const same = byName.wocCpSameView, sameOff = byName.wocCpSameViewOff;
        patch.setCarplayView({ same_view: 0, dropped: false, panels_info: null });
        await until('greyed with the hooks off', () => same.enabled === false && same.selected === false && same.text === 'Same Apple Maps view on both screens');
        patch.setCarplayView({ supported: true, hooks_why: null });
        await until('offered', () => same.enabled === true && same.selected === false);
        same.ticks.length = 0;
        same.press();
        await until('ticked through patchd', () => patch.carplayView.same_view === 1 && same.selected === true);
        await sleep(100);
        assert(same.ticks.every((v) => v === true), `ticked from the press on, never unticked meanwhile: ${JSON.stringify(same.ticks)}`);
        assert.deepStrictEqual(patch.received.filter((m) => m.cmd === 'carplay-view' && 'same_view' in m), [{ cmd: 'carplay-view', same_view: 1 }]);
        patch.setCarplayView({ panels_info: 0 });
        await until('marked until the next connection', () => same.text === 'Same Apple Maps view on both screens (from next connection)');
        patch.setCarplayView({ panels_info: 1 });
        await until('the connection has it', () => same.text === 'Same Apple Maps view on both screens');
        assert.strictEqual(sameOff.visible, false, 'no line');
        patch.setCarplayView({ same_view: 0, dropped: true });
        await until('turned off by the tool: unticked, its line', () => same.selected === false && sameOff.visible === true &&
            sameOff.text === 'Turned off: CarPlay kept disconnecting' && same.text === 'Same Apple Maps view on both screens (from next connection)');
        await sleep(450);
        same.press();
        await until('ticked again: the line gone', () => patch.carplayView.dropped === false && same.selected === true && sameOff.visible === false);
        await sleep(450);
        same.press();
        await until('unticked', () => patch.carplayView.same_view === 0 && same.selected === false);
        patch.setCarplayView({ supported: false, hooks_why: 'x' });
        await until('greyed again', () => same.enabled === false);
        console.log('ok   Same Apple Maps view on both screens: ticked as patchd answers, marked until a connection has it, the line while the tool turned it off');

        /* CarPlay's Wi-Fi band: its row while patchd knows it, the line under
         * it on 2.4 GHz only, neither without patchd. */
        const wifi = byName.wocWifi, hint = byName.wocWifiHint;
        assert.deepStrictEqual([wifi.visible, hint.visible], [false, false], 'no band: neither row');
        patch.setWifi({ band: '5', iface: 'p2p-wlan0-0', freq: 5785 });
        await until('5 GHz', () => wifi.visible === true && wifi.text === 'CarPlay Wi-Fi: 5 GHz' && hint.visible === false);
        patch.setWifi({ band: '2.4', iface: 'p2p-wlan0-1', freq: 2462 });
        await until('2.4 GHz', () => wifi.text === 'CarPlay Wi-Fi: 2.4 GHz' && wifi.visible === true && hint.visible === true &&
            hint.text === 'Audio may cut out. On your iPhone, turn Wi-Fi off and on.');
        patch.setWifi({ band: '6', iface: 'p2p-wlan0-1', freq: 5955 });
        await until('a band the app does not know', () => wifi.visible === false && hint.visible === false);
        patch.setWifi({ band: '2.4', iface: 'p2p-wlan0-1', freq: 2462 });
        await until('2.4 GHz again', () => wifi.visible === true && hint.visible === true);
        patch.setWifi(null);
        await until('unknown', () => wifi.visible === false && hint.visible === false);
        console.log('ok   CarPlay Wi-Fi: 5 GHz alone, 2.4 GHz with the line under it; neither while the band is unknown');

        /* The map layouts' line: only while patchd says one waits for the
         * next phone connection. */
        const layoutsLine = byName.wocLayoutsPending;
        assert.strictEqual(layoutsLine.visible, false, 'no line from a tool without it');
        patch.setLayoutsPending(true);
        await until('pending', () => layoutsLine.visible === true && layoutsLine.text === 'Map layouts: Applies at next phone connection');
        patch.setLayoutsPending(false);
        await until('applied', () => layoutsLine.visible === false);
        console.log('ok   map layouts: the line only while one waits for the next phone connection');

        assert.deepStrictEqual([...shownOrHidden].filter((n) => !n.startsWith('wocLogsRow')).sort(), ['wocCpSameViewOff', 'wocLayoutsPending', 'wocProfileStatus', 'wocRestart', 'wocRestartStatus',
            'wocTurnCard', 'wocTurnCardCp', 'wocTurnCardHint', 'wocTurnCardShow', 'wocTurnCardSize', 'wocWifi', 'wocWifiHint'], 'only the conditional rows are shown and hidden');
        Object.values(components).filter((d) => !/^(wocRestart|wocWifi|wocProfileStatus|wocTurnCard|wocCpSameViewOff|wocLayoutsPending)/.test(d.name) && d.type !== 'title' && d.type !== 'preview')
            .forEach((d) => assert.strictEqual(byName[d.name].visible, true, `${d.name} stays on the page`));
        ['wocEnable', 'wocDisable', 'wocAaEnable', 'wocAaDisable', 'wocAaZoom', 'wocAaCard', 'wocGuide', 'wocTurnCard', 'wocShowOn', 'wocProfile', 'wocHudSize',
            'wocHudLeft', 'wocHudCentre', 'wocHudKeep', 'wocHudSport', 'wocCpColours', 'wocCpSameView']
            .forEach((n) => assert.deepStrictEqual([...byName[n].enabledSeen].sort(), [false, true], `${n} greyed and enabled in place`));
        const valueRow = /^[A-Z][A-Za-z ]+: [A-Z0-9\u2014]/;
        ['wocStatus', 'wocAaStatus', 'wocAaZoom', 'wocMap', 'wocHud', 'wocHudSize', 'wocHudPos', 'wocRestartStatus']
            .forEach((n) => assert(valueRow.test(byName[n].text), `${n}: "${byName[n].text}" as Name: Value`));
        console.log('ok   only conditional rows change visibility, disabled controls stay in place and status labels include their values');

        /* ---- the Logs page ---- */
        const lserver = new FakeLogs(LSOCK);
        await lserver.listen();
        const main = byName.ST_OnlineApps_WazeCluster;
        const logsState = byName.ST_OnlineApps_WazeClusterLogs;
        await until('the Logs button', () => byName.wocLogs.visible === true);
        byName.wocLogs.emit('action');
        await until('Logs opened', () => rhmi.opened.indexOf('ST_OnlineApps_WazeClusterLogs') >= 0);
        await until('capture on the Logs page', () => byName.wocCapture.text === 'Start capture' &&
            byName.wocCaptureStatus.text === 'Capture: Unavailable');
        const inactiveBefore = inactiveReports;
        main.emit('visible', { visible: false });
        await sleep(100);
        logsState.emit('visible', { visible: true });
        await until('logs socket open', () => lserver._clients.size === 1);
        await sleep(900);
        assert.strictEqual(inactiveReports, inactiveBefore, 'moving to the Logs page keeps the app shown');
        assert.strictEqual(patch._clients.size, 1, 'and its sockets open');
        await until('logs state shown', () => byName.wocLogsStatus.text === 'Saved logs: None' &&
            byName.wocLogsUrl.text === `Address: ${lserver.url}` && byName.wocLogsSave.enabled === true);
        const qr = () => logsPreview['0:Illustration'];
        const qr1 = qr();
        assert.strictEqual(logsPreview['0:Description'], LOGS.capture);
        patch._broadcast({ ev: 'capture', capture: { state: 'refused', error: 'unavailable' } });
        await until('saving still works without capture', () => byName.wocCaptureStatus.text === 'Capture: Failed' &&
            byName.wocLogsSave.enabled && logsPreview['0:Description'] === LOGS.failed);
        patch._broadcast({ ev: 'capture', capture: { state: 'open' } });
        await until('stop capture', () => byName.wocCapture.text === 'Stop capture' && logsPreview['0:Description'] === LOGS.stop);
        patch._broadcast({ ev: 'capture', capture: { state: 'closed' } });
        await until('start capture', () => byName.wocCapture.text === 'Start capture' && logsPreview['0:Description'] === LOGS.capture);
        byName.wocLogsSave.emit('focus', { value: 1 });
        assert.strictEqual(logsPreview['0:Description'], LOGS.save);
        assert.strictEqual(byName.wocLogsRow1.visible, false, 'no empty archives in the list');
        assert(qr1 && rhmi.handles.has(qr1), 'the QR code shown through a resource handle');
        assert(qr1.startsWith(qrRoot + path.sep));
        const png = fs.readFileSync(qr1);
        assert.strictEqual(png.toString('ascii', 1, 4), 'PNG');
        assert.deepStrictEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [957, 639]);
        assert.strictEqual(png.toString('ascii', 37, 41), 'IDAT');
        const pixels = require('zlib').inflateSync(png.slice(41, 41 + png.readUInt32BE(33)));
        assert(pixels.slice(419 * (957 * 4 + 1)).every((b) => b === 0), 'transparent underneath the caption');
        assert(pixels.includes(Buffer.from([0, 0, 0, 255, 255, 255, 255, 255])), 'black modules on white');
        assert.strictEqual(fs.statSync(qr1).mode & 0o777, 0o644, 'the HMI reads it');
        console.log('ok   Logs opens the Logs page; the app stays shown; the page shows the address and its QR code');

        byName.wocLogsSave.emit('action');
        ['wocCaptureStatus', 'wocLogsStatus', 'wocLogsUrl'].forEach((n) => assert(/^[A-Z][a-z ]+: [A-Z0-9h]/.test(byName[n].text), byName[n].text));
        await until('saved', () => byName.wocLogsStatus.text === 'Saved logs: 1' &&
            byName.wocLogsRow1.text === '2026-11-03 07:00:00 UTC · 412 KB');
        assert.strictEqual(lserver.count('save'), 1);
        assert.strictEqual(byName.wocLogsRow2.text, '');
        assert.strictEqual(byName.wocLogsRow1.visible, true);
        assert.strictEqual(byName.wocLogsRow2.visible, false);
        byName.wocLogsRow1.emit('focus', { value: 1 });
        assert.strictEqual(logsPreview['0:Description'], LOGS.download);
        assert.strictEqual(qr(), qr1, 'browsing reuses the code');
        console.log('ok   Save logs saves once and lists the archive');

        lserver.url = 'http://172.16.222.97:8475/fedcba9876543210fedcba9876543210/';
        lserver.announce();
        await until('a new QR code', () => byName.wocLogsUrl.text === `Address: ${lserver.url}` && qr() !== qr1 && rhmi.handles.has(qr()));
        await until('the old one gone', () => !fs.existsSync(qr1) && !rhmi.handles.has(qr1));
        const qr2 = qr();
        const getBundle = rhmi.getResourceBundle;
        const bundle = getBundle();
        let rejectFile;
        bundle.createResourceHandles = ([file]) => {
            rejectFile = file;
            return Promise.reject(new Error('registration failed'));
        };
        rhmi.getResourceBundle = () => bundle;
        rhmi.emit('restoreHmi');
        await until('failed resource retired', () => rejectFile && !fs.existsSync(rejectFile));
        assert.strictEqual(qr(), 'preview-logs.png');
        assert(!fs.existsSync(qr2) && !rhmi.handles.size, 'no code for the old address');
        rhmi.getResourceBundle = getBundle;
        lserver.announce();
        await until('registration retried', () => rhmi.handles.has(qr()));
        lserver.url = null;
        lserver.announce();
        await until('no address', () => byName.wocLogsUrl.text === 'Address: Wi-Fi hotspot off');
        await until('no stale code', () => qr() === 'preview-logs.png' && rhmi.handles.size === 0);
        assert.strictEqual(logsPreview['0:Description'], LOGS.hotspot);
        byName.wocLogsUrl.emit('focus', { value: 1 });
        assert.strictEqual(logsPreview['0:Description'], LOGS.hotspot);
        console.log('ok   new address replaces the QR, no hotspot gives connection instructions');

        /* an overlay takes the screen (ROOT_APP gone) and gives it back; the
         * Logs page says nothing of its own */
        lserver.url = 'http://172.16.222.97:8475/0123456789abcdef0123456789abcdef/';
        lserver.announce();
        rhmi.emit('applicationStackChanged', { OVERLAY: 1 });
        await until('hidden: logs socket closed', () => lserver._clients.size === 0);
        rhmi.emit('applicationStackChanged', { ROOT_APP: 1 });
        await until('back: logs socket open', () => lserver._clients.size === 1 && byName.wocLogsUrl.text === `Address: ${lserver.url}` &&
            byName.wocLogsStatus.text !== 'Saved logs: Connecting…');
        console.log('ok   back from an overlay on the Logs page, the logs socket opens again');

        logsState.emit('visible', { visible: false });
        main.emit('visible', { visible: true });
        await until('logs socket closed', () => lserver._clients.size === 0);
        rhmi.emit('applicationStackChanged', { OVERLAY: 1 });
        await sleep(50);
        rhmi.emit('applicationStackChanged', { ROOT_APP: 1 });
        await sleep(200);
        assert.strictEqual(lserver._clients.size, 0, 'back on the main page: no logs socket');
        await until('no QR handle after leaving Logs', () => rhmi.handles.size === 0 && qr() === 'preview-logs.png');

        /* left from the Logs page, launched again from the tile: the main
         * page, no logs socket (which would start the page server) */
        byName.wocLogs.emit('action');
        main.emit('visible', { visible: false });
        logsState.emit('visible', { visible: true });
        await until('on the Logs page', () => lserver._clients.size === 1);
        rhmi.emit('applicationStackChanged', { OTHER_APP: 1 });
        await until('left: logs socket closed', () => lserver._clients.size === 0);
        rhmi.emit('applicationStackChanged', { ROOT_APP: 1 });
        OnlineApp.instance.emit('entryPointExecute', APP_JSON.application.entryPoints[0].uuid);
        await sleep(400);
        assert.strictEqual(lserver._clients.size, 0, 'a tile launch opens no logs socket');
        assert.strictEqual(patch._clients.size, 1, 'the main page\'s sockets are open');
        console.log('ok   launched from the tile after leaving on the Logs page: the main page, no logs socket');
        console.log('ok   leaving the Logs page closes the logs socket');

        /* the display language: every row in its words, English for a word it lacks */
        assert.deepStrictEqual(hmiContexts, ['de.bmw.infotainment.hmi.hmicontext.HMIContext HMI_CID'], 'HMIContext HMI_CID followed');
        const de = require('../src/locales.js').find((l) => l.code === 'de');
        const deWords = de.words;
        byName.wocShowOn.emit('focus', { row: 1 });
        de.words = { [MAIN.wocShowOn.choices[1].text]: 'Nur auf der Windschutzscheibe anzeigen.', Patch: 'Patchen', 'Remove patch': 'Patch entfernen', General: 'Allgemein', 'Save logs': 'Logs speichern',
            'Status: {0}': 'Zustand: {0}', 'Saved logs: {0}': 'Gespeicherte Logs: {0}', "Hide BMW's turn box": 'BMW-Abbiegebox ausblenden',
            'HUD map: {0}': 'Karte im HUD: {0}', 'Show on': 'Anzeigen auf', 'HUD (experimental)': 'HUD (experimentell)', 'Move left': 'Nach links',
            'Cluster map colours': 'Kartenfarben im Kombi', Light: 'Hell' };
        const before = ['wocStatus', 'wocAaStatus', 'wocMap', 'wocLogsStatus', 'wocHud'].map((n) => byName[n].text);
        displayLanguage('DEUTSCH');
        await until('German', () => byName.wocEnable.text === 'Patchen' && byName.wocAaDisable.text === 'Patch entfernen' &&
            byName.wocHeadGeneral.text === 'Allgemein' && byName.wocLogsSave.text === 'Logs speichern' &&
            byName.wocGuide.text === 'BMW-Abbiegebox ausblenden' && byName.wocStatus.text === before[0].replace(/^Status:/, 'Zustand:') &&
            byName.wocAaStatus.text === before[1].replace(/^Status:/, 'Zustand:') && byName.wocLogsStatus.text.startsWith('Gespeicherte Logs: ') &&
            byName.wocHud.text === before[4].replace(/^HUD map:/, 'Karte im HUD:') && byName.wocShowOn.cells.HeaderText === 'Anzeigen auf' &&
            byName.wocShowOn.cells['1:ItemText'] === 'HUD (experimentell)' && byName.wocShowOn.cells['0:ItemText'] === 'Cluster' &&
            byName.wocHudLeft.text === 'Nach links' && byName.wocCpColours.cells.HeaderText === 'Kartenfarben im Kombi' &&
            byName.wocCpColours.cells['1:ItemText'] === 'Hell' && byName.wocCpColours.cells['2:ItemText'] === 'Dark');
        assert.strictEqual(preview['0:Description'], 'Nur auf der Windschutzscheibe anzeigen.');
        assert.strictEqual(byName.wocCpColours.cells['1:ItemSelectionText'], 'Hell');
        assert.strictEqual(byName.wocMap.text, before[2], 'a word German lacks: its English');
        assert.strictEqual(byName.wocTurnCard.cells.HeaderText, 'Turn card', 'a word German lacks: its English');
        displayLanguage('ENGLISCH__US');
        await until('English again', () => byName.wocEnable.text === 'Patch' && byName.wocHeadGeneral.text === 'General' &&
            byName.wocLogsSave.text === 'Save logs' && byName.wocGuide.text === "Hide BMW's turn box" && byName.wocStatus.text === before[0] &&
            byName.wocHud.text === before[4] && byName.wocHudLeft.text === 'Move left' && byName.wocCpColours.cells.HeaderText === 'Cluster map colours');
        expectPreview(MAIN.wocShowOn.choices[1]);
        de.words = deWords;
        console.log('ok   a display language change writes every row again in its words, English for a word it lacks');
        await lserver.close();
    } finally {
        await render.close();
        await patch.close();
        if (fs.existsSync(PENDING)) fs.unlinkSync(PENDING);
    }
}

async function mainId8() {
    Object.keys(UI.containers).forEach((cid) => {
        const props = UI.containers[cid].properties || {};
        assert(!props.ParentState, `container ${cid}: no ParentState`);
    });
    assert.deepStrictEqual(UI.containers['2'].properties, { Preview: { value: 83, type: 'UInt' } }, 'Logs state links its ContentPreview QR component');
    assert.strictEqual(UI.containers['2'].components['83'].type, 'preview', 'QR code is a preview component');
    assert(!UI.containers['2'].components['83'].properties, 'preview component has no properties');
    const widgets = new Set([...XML.matchAll(/widget="(\w+)"/g)].map((m) => m[1]));
    assert.deepStrictEqual([...widgets].sort(), [
        'LT_Button_1Row', 'LT_Button_Checkbox', 'LT_Button_Dropdown',
        'LT_Label_1Row', 'LT_Label_Header_1Row', 'LT_PreviewTable_QRCode',
        'LT_ScrollLabel', 'LT_Slider_LeftJustified_Fill_Steps',
        'LT_State_ListTable', 'LT_State_Wide_List'
    ], 'only iDrive 8 widgets');
    assert(APP_JSON.application.uiDescriptions.some((d) => d.hmi.includes('ID8') && /ID8\/application\.xml$/.test(d.applicationFilePath)) &&
        APP_JSON.application.variantGroups[0].hmi.includes('ID8'), 'application.json names iDrive 8\'s description and texts');
    console.log('ok   iDrive 8\'s description: native widgets, ContentPreview QR, no ParentState');

    const render = new FakeRender(RSOCK);
    const patch = new FakePatch(PSOCK);
    const lserver = new FakeLogs(LSOCK);
    await render.listen();
    await patch.listen();
    await lserver.listen();
    patch.announce('patched', 'high', null);
    render.idrive8();
    try {
        process.exit = (code) => { throw new Error(`process.exit(${code})`); };
        runSource();
        await until('page shows the cluster\'s own map', () => byName.wocMap.cells['0:Text'] === 'Cluster map: Shown by the cluster' &&
            byName.wocStatus.cells['0:Text'] === 'Status: Patched');
        assert(!logs.some((l) => /^error/.test(l)), logs.filter((l) => /^error/.test(l)).join('\n'));
        checkBindings();
        assert.strictEqual(byName.wocEnable.cells['0:Text'], 'Patch', 'button text in Text');
        assert.strictEqual(byName.wocHeadGeneral.cells['0:Text'], 'General', 'header text in Text');
        const showOn = byName.wocShowOn;
        const rows = showOn.desc.rows;
        assert.deepStrictEqual(rows.map((r) => r.ItemText.value), ['Cluster', 'Cluster and HUD (experimental)'], 'Show on: two choices');
        await until('Show on: Cluster (closed label refreshed)', () => showOn.shown() === 'Show on: Cluster' &&
            showOn.closedLabel === 'Cluster' && showOn.enabled === true && showOn.cells['1:ItemText'] === 'Cluster and HUD (experimental)' &&
            showOn.cells['2:ItemText'] === undefined);
        const size = byName.wocHudSize, keep = byName.wocHudKeep, guide = byName.wocGuide;
        assert(size.enabled === false && byName.wocHud.cells['0:Text'] === 'HUD map: Off', 'the HUD off: its rows greyed');
        showOn.pick(1);
        await until('the HUD picked beside the cluster', () => render.hud === 1 && render.cluster === 1 && patch.map.hud === 1 &&
            showOn.shown() === 'Show on: Cluster and HUD (experimental)' && showOn.closedLabel === 'Cluster and HUD (experimental)' &&
            byName.wocHud.cells['0:Text'] === 'HUD map: Showing');
        assert(!render.received.some((m) => m.cmd === 'cluster' && m.on === '0'), 'no cluster off sent');
        console.log('ok   iDrive 8: Show on offers Cluster, and Cluster and HUD; the HUD picked beside the cluster\'s own map, its closed label refreshed');
        for (const name of ['wocGuide', 'wocHudKeep', 'wocTurnCard', 'wocTurnCardShow', 'wocCpColours', 'wocAaZoom', 'wocAaCard']) {
            assert.strictEqual(byName[name].visible, false, name);
        }
        await until('Size slider enabled at Standard', () => size.enabled === true && size.cells['0:TextDescription'] === 'Size: Standard' &&
            size.cells['0:Value'] === 8);
        size.turn(-1);
        await until('slider step saved', () => patch.received.some((m) => m.cmd === 'hud-size') && render.hudWidth === 80);
        byName.wocHudRight.press();
        await until('moved right', () => render.hudX === 10);
        assert(keep.enabled === false && guide.enabled === false && guide.selected === false,
            'Keep HUD map over BMW\'s pop-ups and Hide BMW\'s turn box unavailable');
        console.log('ok   iDrive 8: Size from Standard (85 %) and Position act; Keep over pop-ups and the turn box greyed');
        showOn.pick(0);
        await until('the HUD off again', () => render.hud === 0 && render.cluster === 1 && showOn.shown() === 'Show on: Cluster' &&
            size.enabled === false);
        /* the checkbox widget itself: its tick in eParam_RowSelected, greyed while unavailable */
        render.hide = 1;
        render.guideDisabled = 0;
        render.stream(true);
        await until('ticked', () => guide.selected === true && guide.enabled === true);
        render.guideDisabled = 1;
        render.stream(true);
        await until('unavailable', () => guide.selected === false && guide.enabled === false);
        console.log('ok   iDrive 8: checkBox uses eParam_RowSelected and greys when unavailable');

        /* Logs page: QR code written as Graphic ResourceId on preview component */
        byName.ST_OnlineApps_WazeCluster.emit('visible', { visible: false });
        byName.ST_OnlineApps_WazeClusterLogs.emit('visible', { visible: true });
        await until('logs QR rendered', () => typeof byName.wocLogsPreview.cells['0:Graphic'] === 'string' &&
            rhmi.handles.has(byName.wocLogsPreview.cells['0:Graphic']));
        const file = byName.wocLogsPreview.cells['0:Graphic'];
        assert(file.startsWith(qrRoot + path.sep));
        const qr = fs.readFileSync(file);
        assert.strictEqual(qr.readUInt32BE(16), qr.readUInt32BE(20), 'Hmi8 QR preview is square');
        lserver.url = null;
        lserver.announce();
        await until('Hmi8 drops the expired QR code', () => byName.wocLogsPreview.cells['0:Graphic'] === 'preview-logs.png' &&
            !rhmi.handles.has(file) && !fs.existsSync(file));
        console.log('ok   iDrive 8: square Logs QR appears in Graphic and clears when the hotspot goes away');

        assert.deepStrictEqual(hmiContexts, ['de.bmw.infotainment.hmi.hmicontext2.HMIContext2 1'], 'HMIContext2 1 followed');
        const [iface, instance] = hmiContexts[0].split(' ');
        const access = JSON.parse(fs.readFileSync(path.join(__dirname, '../package/manifest.json'), 'utf8')).proxies[iface];
        assert(access && access.instances.includes(instance) && access.attributes.currentDisplayLanguage === 'rs', 'manifest.json allows it');
        displayLanguage('RUSSISCH');
        await until('Russian', () => byName.wocHeadGeneral.cells['0:Text'] === 'Общее' && byName.wocHudLeft.cells['0:Text'] === 'Сдвинуть влево');
        console.log('ok   iDrive 8: the display language from its own HMI context');
    } finally {
        await lserver.close();
        await render.close();
        await patch.close();
        if (fs.existsSync(PENDING)) fs.unlinkSync(PENDING);
    }
}

/* The app's sockets keep retrying, so the run ends here. */
(HMI === 'ID8' ? mainId8 : main)().then(() => {
    console.log('all passed');
    exit(0);
}, (err) => {
    console.log(`FAIL ${err && err.stack}`);
    exit(1);
});
