// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const OnlineApp = require('oap-sdk/src/core/OnlineApp.js');
const logging = require('oap-sdk/src/logging/logging');
const someipBuilders = require('oap-sdk/src/someip/someipBuilders');
const i18n = require('./i18n.js');
const { WazeClusterControl, SHOWN_ON, SHOWN_ON_ID8, MAP_COLOURS, TURN_CARD_MODES } = require('./waze_cluster_control.js');
const { LogsControl, ROWS: LOGS_ROWS } = require('./logs_control.js');
const { MAIN, LOGS, HINTS } = require('./previews.js');
const { ProfileSync, sessionReader } = require('./profile_sync.js');
const { DriveModeSync, driveModeReader } = require('./drive_mode.js');

const logger = logging.getSDKLogger();

const STATE_NAME = 'ST_OnlineApps_WazeCluster';
const STATUS_NAME = 'wocStatus';
const MAP_NAME = 'wocMap';
const ENABLE_NAME = 'wocEnable';
const DISABLE_NAME = 'wocDisable';
const RESTART_NAME = 'wocRestart';
const RESTART_STATUS_NAME = 'wocRestartStatus';
const WIFI_NAME = 'wocWifi';
const WIFI_HINT_NAME = 'wocWifiHint';
const CP_COLOURS_NAME = 'wocCpColours';
const CP_SAME_VIEW_NAME = 'wocCpSameView';
const CP_SAME_VIEW_OFF_NAME = 'wocCpSameViewOff';
const LAYOUTS_PENDING_NAME = 'wocLayoutsPending';
const AA_STATUS_NAME = 'wocAaStatus';
const AA_ENABLE_NAME = 'wocAaEnable';
const AA_DISABLE_NAME = 'wocAaDisable';
const AA_ZOOM_NAME = 'wocAaZoom';
const AA_CARD_NAME = 'wocAaCard';
const GUIDE_NAME = 'wocGuide';
const TURN_CARD_NAME = 'wocTurnCard';
const CP_TURN_CARD_NAME = 'wocTurnCardCp';
const TURN_CARD_SIZE_NAME = 'wocTurnCardSize';
const TURN_CARD_SHOW_NAME = 'wocTurnCardShow';
const TURN_CARD_HINT_NAME = 'wocTurnCardHint';
const HEAD_GENERAL_NAME = 'wocHeadGeneral';
const HEAD_HUD_NAME = 'wocHeadHud';
const HUD_NAME = 'wocHud';
const HUD_KEEP_NAME = 'wocHudKeep';
const HUD_SPORT_NAME = 'wocHudSport';
const SHOW_ON_NAME = 'wocShowOn';
const PROFILE_NAME = 'wocProfile';
const PROFILE_STATUS_NAME = 'wocProfileStatus';
const HUD_SIZE_NAME = 'wocHudSize';
const HUD_POS_NAME = 'wocHudPos';
const HUD_MOVE_NAMES = { left: 'wocHudLeft', right: 'wocHudRight', up: 'wocHudUp', down: 'wocHudDown' };
const HUD_CENTRE_NAME = 'wocHudCentre';
const CAPTURE_NAME = 'wocCapture';
const CAPTURE_STATUS = 'wocCaptureStatus';
const LOGS_NAME = 'wocLogs';
const LOGS_STATE = 'ST_OnlineApps_WazeClusterLogs';
const LOGS_SAVE = 'wocLogsSave';
const LOGS_STATUS = 'wocLogsStatus';
const PREVIEW_NAME = 'wocPreview';
const LOGS_PREVIEW = 'wocLogsPreview';
const LOGS_URL = 'wocLogsUrl';
const LOGS_ROW_NAMES = Array.from({ length: LOGS_ROWS }, (_, i) => `wocLogsRow${i + 1}`);
const ROW_CHARS = 90;
const PRESS_DEDUPE_MS = 400;
const HIDE_SETTLE_MS = 800;
const LANG_INIT_WAIT_MS = 150;
/* The HMI's context, by the instance of the CID. */
const HMI_CONTEXT = ['de.bmw.infotainment.hmi.hmicontext.HMIContext', 'HMI_CID'];
const HMI_CONTEXT_ID8 = ['de.bmw.infotainment.hmi.hmicontext2.HMIContext2', '1'];
const { t } = i18n;
const QR_DIR = path.join(fs.existsSync('/dev/shm') ? '/dev/shm' : os.tmpdir(),
    `robertn_waze_cluster_qr_${typeof process.getuid === 'function' ? process.getuid() : 'x'}`);

/* A line as one row: no line breaks, at most ROW_CHARS characters. */
function oneRow(line) {
    const flat = line.replace(/\s+/g, ' ');
    return flat.length > ROW_CHARS ? `${flat.slice(0, ROW_CHARS - 1)}…` : flat;
}

/* RHMI event values arrive as booleans, or as 1/0 on some HMIs. */
function isTrue(raw) {
    return raw === true || raw === 'true' || raw === 1 || raw === '1';
}

class WazeClusterApp extends OnlineApp {
    constructor() {
        super();
        this._state = null;
        this._rhmiReady = false;
        this._components = {};
        this._actionById = {};
        this._lastPress = {};
        this._focus = { name: SHOW_ON_NAME };
        this._logsFocus = CAPTURE_NAME;
        this._written = {};
        this._visible = false;
        this._pages = { main: false, logs: false };
        this._shownPage = 'main';   /* the page last shown, which shows again when the app does */
        this._hideTimer = null;
        this._qr = { url: undefined, file: null, next: Date.now(), chain: Promise.resolve() };
        this._sawForeground = false;
        this._shutdownPromise = null;
        this._control = new WazeClusterControl({ log: logger });
        this._control.on('change', () => this._render());
        this._logs = new LogsControl({ log: logger });
        this._logs.on('change', () => this._renderLogs());
        /* the map settings per driver profile, page shown or not */
        this._profiles = new ProfileSync({ control: this._control, log: logger, readProfile: sessionReader(someipBuilders, logger) });
        /* the car's driving mode, for Hide HUD map in Sport mode, page shown or not */
        this._drive = new DriveModeSync({ control: this._control, log: logger, reader: driveModeReader(someipBuilders, logger),
            changed: () => this._render() });
        this._control.on('change', () => this._drive.follow());
        this._profiles.on('change', () => {
            this._render();
            /* another profile's settings may be in effect */
            this._drive.recheck();
        });
        this._control.setWriteTarget(() => this._profiles.writeTarget(), (w) => this._profiles.confirmWrite(w),
            () => this._profiles.loading());
        this._control.on('refused', () => this._profiles.load());
        this._control.patch.on('connect', () => this._profiles.load());

        this.on('initialized', () => {
            this._appInitialized()
                .catch((err) => logger.error(`robertn_waze_cluster init failed: ${err && err.message}`));
        });
        this.on('shutdown', (reason) => this._handleShutdown(reason));
        this.on('error', (err) => logger.warn(`OnlineApp error: ${err && err.message}`));
        this.on('entryPointExecute', (uuid) => this._onEntryPointExecute(uuid));
        this.on('changeVisibility', (data) => {
            if (data && data.visible === false) {
                this._setVisible(false);
            }
        });
    }

    /* iDrive 8: the oap-sdk keeps package.json as packageJson there, as _packageJson on iDrive 7. */
    _id8() {
        return !this._packageJson && !!this.packageJson;
    }

    /* Show on's choices in their order on the page: iDrive 8's cluster always
     * shows the map, so there the choice is the HUD map. */
    _shownOnChoices() {
        return this._id8() ? SHOWN_ON_ID8 : SHOWN_ON;
    }

    _appInitialized() {
        const pkg = this._packageJson || this.packageJson || {};
        logger.info(`robertn_waze_cluster ${this.getAppId()} v${pkg.version} starting`);
        this._profiles.start();
        /* iDrive 8's page has no Hide HUD map in Sport mode */
        if (!this._id8()) this._drive.start();
        if (!this.rhmiApplication) {
            logger.info('no RhmiApplication for this start reason; initializing without a screen');
            return this.initialized();
        }
        const foregroundStart = this._startedForeground();
        const langReady = this._setupLanguage();
        return this._setupRhmi(langReady)
            .then(() => this._registerEntryPoints())
            .then(() => {
                // A foreground start declares itself ACTIVE before initialized()
                // reports the first app status, so the manager keeps it running.
                if (foregroundStart) {
                    this.registerActive();
                }
                return this.initialized();
            })
            .then(() => {
                if (foregroundStart) {
                    this._sawForeground = true;
                    this._setVisible(true);
                }
                const lastUuid = this.getLastExecutedEntryPointUuid &&
                    this.getLastExecutedEntryPointUuid();
                return lastUuid ? this._onEntryPointExecute(lastUuid) : undefined;
            });
    }

    _startedForeground() {
        const FOREGROUND_REASONS = ['ENTRY_POINT', 'LUM', 'BOOKMARK',
            'START_WIDGET', 'TRIGGER_HMI', 'SPEECH_COMMAND'];
        const data = this.getVisibilityData && this.getVisibilityData();
        const reason = (data && data.reason) || this.startReason;
        return FOREGROUND_REASONS.includes(reason);
    }

    /* ---- RHMI ---- */
    _setupRhmi(langReady) {
        const rhmi = this.rhmiApplication;
        this._state = rhmi.getByName(STATE_NAME);
        this._logsState = rhmi.getByName(LOGS_STATE);
        if (!this._state || !this._logsState) {
            return Promise.reject(new Error(`uiDescription has no ${STATE_NAME} or ${LOGS_STATE}`));
        }
        const names = [STATUS_NAME, MAP_NAME, RESTART_STATUS_NAME, ENABLE_NAME, DISABLE_NAME, WIFI_NAME, WIFI_HINT_NAME, LAYOUTS_PENDING_NAME, AA_STATUS_NAME,
            AA_ENABLE_NAME, AA_DISABLE_NAME, AA_ZOOM_NAME, AA_CARD_NAME, CP_COLOURS_NAME, CP_SAME_VIEW_NAME, CP_SAME_VIEW_OFF_NAME, RESTART_NAME, GUIDE_NAME, TURN_CARD_NAME, TURN_CARD_SHOW_NAME, TURN_CARD_HINT_NAME,
            HEAD_GENERAL_NAME, HEAD_HUD_NAME, SHOW_ON_NAME, PROFILE_NAME, PROFILE_STATUS_NAME, HUD_NAME, HUD_KEEP_NAME, HUD_SIZE_NAME, HUD_POS_NAME]
            .concat(Object.values(HUD_MOVE_NAMES), [HUD_CENTRE_NAME, CAPTURE_NAME, CAPTURE_STATUS,
                LOGS_NAME, LOGS_SAVE, LOGS_STATUS, LOGS_PREVIEW, LOGS_URL], LOGS_ROW_NAMES);
        if (!this._id8()) names.push(PREVIEW_NAME, HUD_SPORT_NAME, CP_TURN_CARD_NAME, TURN_CARD_SIZE_NAME);
        names.forEach((name) => { this._components[name] = rhmi.getByName(name); });
        const missing = names.filter((name) => !this._components[name]);
        if (missing.length) {
            return Promise.reject(new Error(`uiDescription lacks ${missing.join(', ')}`));
        }
        this._bind(ENABLE_NAME, () => this._control.enableMap());
        this._bind(DISABLE_NAME, () => this._control.disableMap());
        this._bind(AA_ENABLE_NAME, () => this._control.enableAa());
        this._bind(AA_DISABLE_NAME, () => this._control.disableAa());
        this._bind(AA_CARD_NAME, () => {
            /* as for the turn box: patchd's answer decides the tick */
            delete this._written[`cell:${AA_CARD_NAME}:0:eParam_RowSelected`];
            this._control.toggleCard();
        });
        this._bind(CP_SAME_VIEW_NAME, () => {
            /* as for the turn box: patchd's answer decides the tick */
            delete this._written[`cell:${CP_SAME_VIEW_NAME}:0:eParam_RowSelected`];
            this._control.toggleSameView();
        });
        this._bind(RESTART_NAME, () => this._control.requestRestart());
        this._bind(GUIDE_NAME, () => {
            /* the HMI ticks or unticks the box itself; the render's answer
             * decides what it shows */
            delete this._written[`cell:${GUIDE_NAME}:0:eParam_RowSelected`];
            if (!this._control.toggleGuidance()) this._render();
        });
        this._bind(TURN_CARD_SHOW_NAME, () => this._control.showTurnCardExample());
        this._bind(HUD_KEEP_NAME, () => {
            /* as for the turn box: the render's answer decides the tick */
            delete this._written[`cell:${HUD_KEEP_NAME}:0:eParam_RowSelected`];
            this._control.toggleHudKeep();
            this._render();
        });
        if (!this._id8()) {
            this._bind(HUD_SPORT_NAME, () => {
                /* as for the turn box: the render's answer decides the tick */
                delete this._written[`cell:${HUD_SPORT_NAME}:0:eParam_RowSelected`];
                this._control.toggleHudHideSport();
                this._render();
            });
        }
        this._bind(PROFILE_NAME, () => {
            /* as for the turn box: patchd's answer decides the tick */
            delete this._written[`cell:${PROFILE_NAME}:0:eParam_RowSelected`];
            this._profiles.setOwn(!this._profiles.own);
            this._render();
        });
        // Lists deliver only the component action. The SDK selects each pick
        // before the control can accept or refuse it, even in quick succession.
        [[SHOW_ON_NAME, this._shownOnChoices(), (v) => this._control.showOn(v)], [TURN_CARD_NAME, TURN_CARD_MODES, (v) => this._control.setTurnCard(v)],
            [CP_TURN_CARD_NAME, TURN_CARD_MODES, (v) => this._control.setTurnCard(v)],
            [CP_COLOURS_NAME, MAP_COLOURS, (v) => this._control.setMapColours(v)]]
            .filter(([name]) => name !== CP_TURN_CARD_NAME || !this._id8())
            .forEach(([name, values, set]) => this._components[name].on('action', (ev) => this._action(name, () => {
                delete this._written[`cell:${name}:SelectedItem`];
                set(values[ev && ev.row]);
                this._render();
            })));
        /* the SDK writes a slider's new step after telling it: the step it
         * shows is written again after that */
        [[TURN_CARD_SIZE_NAME, (step) => this._control.setTurnCardSizeStep(step)], [HUD_SIZE_NAME, (step) => this._control.setHudSizeStep(step)], [AA_ZOOM_NAME, (step) => this._control.setZoomStep(step)]]
            .filter(([name]) => name !== TURN_CARD_SIZE_NAME || !this._id8())
            .forEach(([name, set]) => this._components[name].on('changed', (step) => {
                if (step !== this._lastValue(`cell:${name}:0:Value`)) {
                    logger.info(`SLIDER ${name} ${step}`);
                    delete this._written[`cell:${name}:0:Value`];
                    set(step);
                    setImmediate(() => this._render());
                }
            }));
        Object.keys(HUD_MOVE_NAMES).forEach((dir) => this._bind(HUD_MOVE_NAMES[dir], () => this._control.moveHud(dir)));
        this._bind(HUD_CENTRE_NAME, () => this._control.centreHud());
        this._bind(CAPTURE_NAME, () => this._control.capture());
        this._bind(LOGS_NAME, () => Promise.resolve(rhmi.openState(LOGS_STATE))
            .catch((err) => logger.warn(`openState ${LOGS_STATE} failed: ${err && err.message}`)));
        this._bind(LOGS_SAVE, () => this._logs.save());
        if (!this._id8()) {
            this._bindFocus(Object.keys(MAIN), (name, row) => {
                this._focus = { name, row };
                this._renderPreview();
            });
            this._bindFocus([CAPTURE_NAME, LOGS_SAVE, LOGS_URL].concat(LOGS_ROW_NAMES), (name) => {
                this._logsFocus = name;
                this._renderLogsPreview();
            });
        }
        // Presses also arrive as the application's raw 'userEvent'; both paths
        // land in _press, which keeps a press delivered twice to one.
        rhmi.on('userEvent', (ev) => {
            const entry = ev && ev.eventType === 'ACTION' && this._actionById[Number(ev.sourceId)];
            if (entry) {
                this._press(entry.name, entry.handler);
            }
        });
        rhmi.on('applicationStackChanged', (stack) => {
            // The app holds the foreground while the stack has a ROOT_APP slot;
            // the empty stack seen during startup is ignored.
            const keys = stack && typeof stack === 'object' ? Object.keys(stack) : [];
            if (!keys.length) {
                return;
            }
            if (Object.prototype.hasOwnProperty.call(stack, 'ROOT_APP')) {
                this._sawForeground = true;
                this._setVisible(true);
            } else if (this._sawForeground) {
                this._setVisible(false);
            }
        });
        rhmi.on('restoreHmi', () => {
            logger.info('RESTORE_HMI: re-pushing page content');
            this._written = {};
            this._qr.url = undefined;
            this._render();
            this._renderLogs();
        });
        this._state.on('visible', (event) => this._pageVisible('main', isTrue(event && event.visible)));
        this._logsState.on('visible', (event) => this._pageVisible('logs', isTrue(event && event.visible)));
        this._removeStaleQr();
        const waitLang = Promise.race([langReady, new Promise((resolve) => {
            setTimeout(resolve, LANG_INIT_WAIT_MS).unref();
        })]);
        return Promise.all([this._state.updateResources(), this._logsState.updateResources(), waitLang]).then(() => {
            logger.info(`page ready: ${names.length} components found`);
            this._rhmiReady = true;
            this._render();
            this._renderLogs();
        });
    }

    /* The words follow the HMI's display language: read at start and on
     * each change; English until then, and without it. Never holds up the
     * start. */
    _setupLanguage() {
        logger.info(`languages: en ${i18n.codes().join(' ')}`);
        const [iface, instance] = this._id8() ? HMI_CONTEXT_ID8 : HMI_CONTEXT;
        let proxy;
        return Promise.resolve()
            .then(() => someipBuilders.buildTypedProxy(iface, instance))
            .then((p) => { proxy = p; return proxy.init(); })
            .then(() => proxy.waitUntilAvailable())
            .then(() => proxy.currentDisplayLanguage.subscribe((v) => this._displayLanguage(v)))
            .then(() => proxy.currentDisplayLanguage.getValue())
            .then((v) => this._displayLanguage(v))
            .catch((err) => logger.warn(`display language unavailable from ${iface}: ${err && err.message}`));
    }

    _displayLanguage(value) {
        if (i18n.setHmiLanguage(value)) {
            logger.info(`display language ${value}: ${i18n.language()}`);
            if (this._rhmiReady) {
                this._render();
                this._renderLogs();
            }
        }
    }

    _bindFocus(names, show) {
        names.forEach((name) => this._components[name].on('focus', ({ row, value }) => {
            // Only value lists signal focus by row. Other controls also send
            // row 0 while the HMI lays out the page, even when hidden.
            if (this._lastValue(`visible:${name}`) === false) return;
            const list = MAIN[name] && MAIN[name].choices;
            if (isTrue(value) || (list && value == null && row != null)) {
                show(name, row);
            }
        }));
    }

    _bind(name, handler) {
        const comp = this._components[name];
        let id = null;
        try {
            id = comp.getId();
        } catch (e) {
            id = null;
        }
        if (id !== null) {
            this._actionById[Number(id)] = { name, handler };
        }
        logger.info(`BIND OK: ${name} (id ${id})`);
        comp.on('action', () => this._press(name, handler));
    }

    _press(name, handler) {
        const now = Date.now();
        if (now - (this._lastPress[name] || 0) < PRESS_DEDUPE_MS) {
            return;
        }
        this._lastPress[name] = now;
        this._action(name, handler);
    }

    _action(name, handler) {
        logger.info(`BUTTON ACTION ${name}`);
        try {
            handler();
        } catch (err) {
            logger.warn(`${name} failed: ${err && err.message}`);
        }
    }

    /* The app manager inserts the public tile from application.json, with its
     * name and icon from the manager's own bundles, and hands it to the app at
     * start; the SDK emits 'entryPointExecute' on a tap. The app leaves the
     * name and icon alone: its own bundles end with its process, and a tile
     * pointing at them shows no name once the manager stops the app. */
    _registerEntryPoints() {
        const descriptions = (this.appDescription &&
            this.appDescription.application.entryPoints) || [];
        const ours = this.getEntryPoints().find(
            (ep) => descriptions.some((d) => d.uuid === ep.getDescription().uuid));
        if (!ours) {
            return Promise.reject(new Error('no entry point handed over by the manager'));
        }
        const description = ours.getDescription();
        return ours.init()
            .then(() => this.rhmiApplication.mapEntryState(description.uuid, this._state))
            .then(() => ours.setAvailability('ENABLED'))
            .then(() => logger.info(`entry point ${description.name} ENABLED`));
    }

    _onEntryPointExecute(uuid) {
        if (this._shutdownPromise || !this.rhmiApplication || !uuid) {
            return Promise.resolve();
        }
        this._sawForeground = true;
        /* the tile opens the main page, whichever page the app was left on;
         * its stack change may have come first and opened the Logs page's socket */
        this._shownPage = 'main';
        this._pages.logs = false;
        this._logs.close();
        this._setVisible(true);
        return Promise.resolve(this.rhmiApplication.openEntryState(uuid))
            .catch((err) => logger.warn(`openEntryState failed: ${err && err.message}`));
    }

    /* ---- visibility ---- */
    /* One page shown or hidden. The logs socket follows the Logs page; the
     * app counts as hidden once neither page has shown for HIDE_SETTLE_MS. */
    _pageVisible(page, visible) {
        if (this._shutdownPromise) {
            return;
        }
        this._pages[page] = visible;
        if (visible) {
            this._shownPage = page;
        }
        if (page === 'logs') {
            if (visible) {
                this._logs.open();
            } else {
                this._logs.close();
            }
        }
        clearTimeout(this._hideTimer);
        this._hideTimer = null;
        if (visible) {
            const wasVisible = this._visible;
            this._sawForeground = true;
            this._setVisible(true);
            if (this._control.connectedPatch() && !this._profiles.loading() && (page === 'main' || !wasVisible)) {
                this._profiles.load();
            }
        } else if (!this._pages.main && !this._pages.logs) {
            this._hideTimer = setTimeout(() => {
                this._hideTimer = null;
                this._setVisible(false);
            }, HIDE_SETTLE_MS);
        }
    }

    _setVisible(visible) {
        if (!visible) {
            this._pages = { main: false, logs: false };
            this._logs.close();
        }
        if (this._shutdownPromise || this._visible === visible) {
            return;
        }
        this._visible = visible;
        logger.info(`page ${visible ? 'visible' : 'hidden'}`);
        this._reportVisibilityStatus(visible);
        if (visible) {
            this._control.open();
            /* back from an overlay or another app on the Logs page, which
             * says nothing of its own */
            if (this._shownPage === 'logs') {
                this._pages.logs = true;
                this._logs.open();
            }
        } else {
            this._control.close();
        }
    }

    _reportVisibilityStatus(visible) {
        if (!this._initialized || !this._appStatusService) {
            return;
        }
        const reports = visible ?
            [this.registerActive(), this.registerHmiVisible()] :
            [this.unregisterHmiVisible(), this.registerInactive()];
        reports.forEach((report) => Promise.resolve(report).catch((err) =>
            logger.warn(`app status report failed: ${err && err.message}`)));
    }

    /* ---- rendering ---- */
    _write(name, text) {
        this._writeCell(name, 'Text', text, 'Text', 0);
    }

    _lastValue(key) {
        const entry = this._written[key];
        return entry && entry.value;
    }

    // setStepValue emits changed synchronously. An older rejection can
    // arrive after the same value has been written again, even after restore.
    async _writeChanged(key, value, write) {
        const entry = { value };
        this._written[key] = entry;
        try {
            await write();
        } catch (err) {
            if (this._written[key] === entry) delete this._written[key];
            logger.warn(`${key} failed: ${err && err.message}`);
        }
    }

    /* Writes a cell unless it already holds that value: a cell of the
     * component's (row null) or of its row. The slider's value goes through
     * the slider's own setStepValue, which keeps its step in step with it. */
    _writeCell(name, cell, value, type, row) {
        const key = `cell:${name}:${row == null ? '' : `${row}:`}${cell}`;
        if (this._lastValue(key) === value) return;
        this._writeChanged(key, value, () => {
            const comp = this._components[name];
            if (cell === 'Value' && comp.setStepValue) return comp.setStepValue(value);
            return row == null ? comp.setValue(cell, value, type) : comp.setValue(row, cell, value, type);
        });
    }

    _selectedRow(name) {
        const c = this._control;
        if (name === SHOW_ON_NAME) return this._shownOnChoices().indexOf(c.shownOn());
        if (name === CP_COLOURS_NAME) return MAP_COLOURS.indexOf(c.mapColours());
        return TURN_CARD_MODES.indexOf(c.turnCard());
    }

    // ItemSelectionText is the line below the heading when the list is closed.
    _writeValueList(name, header) {
        const index = this._selectedRow(name);
        this._writeCell(name, 'HeaderText', header, 'Text');
        const selected = Math.max(index, 0);
        const key = `cell:${name}:${selected}:ItemText`;
        const previous = this._written[key];
        const choices = MAIN[name].choices;
        const items = name === SHOW_ON_NAME && this._id8() ? SHOWN_ON_ID8.map((v) => choices[SHOWN_ON.indexOf(v)]) : choices;
        items.forEach((choice, row) => {
            const item = row === 0 && index < 0 ? '—' : t(choice.label);
            this._writeCell(name, 'ItemText', item, 'Text', row);
            if (!this._id8()) this._writeCell(name, 'ItemSelectionText', item, 'Text', row);
        });
        // Hmi8 refreshes the closed label only when the selection is written.
        if (this._id8() && previous !== this._written[key]) delete this._written[`cell:${name}:SelectedItem`];
        this._writeCell(name, 'SelectedItem', selected, 'UInt');
    }

    // iDrive can retain a blank, focusable row when a value list shrinks.
    // Swap two fixed lists so a phone change never resizes an open list.
    _writeTurnCard() {
        const cp = this._control.hasPhoneCard();
        const active = cp ? CP_TURN_CARD_NAME : TURN_CARD_NAME;
        const hidden = cp ? TURN_CARD_NAME : CP_TURN_CARD_NAME;
        this._writeValueList(active, t('Turn card'));
        this._setEnabled(active, this._control.canSetTurnCard());
        this._setVisibleComp(active, true);
        this._setVisibleComp(hidden, false);
        if (this._focus.name === hidden) this._focus = { name: active };
    }

    _setEnabled(name, enabled) {
        this._setBoolean(name, 'Enabled', enabled);
    }

    _setVisibleComp(name, visible) {
        this._setBoolean(name, 'Visible', visible);
    }

    /* Sliders and value lists can lack the SDK setter. */
    _setBoolean(name, property, value) {
        const key = `${property.toLowerCase()}:${name}`;
        if (this._lastValue(key) === value) return;
        this._writeChanged(key, value, () => {
            const comp = this._components[name];
            const setter = `set${property}`;
            return comp[setter] ? comp[setter](value) : comp.setProperty(property, value ? 1 : 0, 'UInt');
        });
    }

    _setSelected(name, selected) {
        this._writeCell(name, 'eParam_RowSelected', selected, 'Bool', 0);
    }

    _render() {
        if (!this._state || this._shutdownPromise) {
            return;
        }
        const c = this._control;
        [[ENABLE_NAME, t('Patch')], [DISABLE_NAME, t('Remove patch')], [AA_ENABLE_NAME, t('Patch')], [AA_DISABLE_NAME, t('Remove patch')],
            [HEAD_GENERAL_NAME, t('General')], [LOGS_NAME, t('Logs')],
            [HEAD_HUD_NAME, t('Head-up display')],
            [HUD_MOVE_NAMES.left, t('Move left')], [HUD_MOVE_NAMES.right, t('Move right')], [HUD_MOVE_NAMES.up, t('Move up')],
            [HUD_MOVE_NAMES.down, t('Move down')], [HUD_CENTRE_NAME, t('Centre')],
            [RESTART_NAME, t('Restart head unit')]].forEach(([name, text]) => this._write(name, text));
        this._write(STATUS_NAME, c.statusText());
        this._write(MAP_NAME, c.mapText());
        this._write(AA_STATUS_NAME, c.aaStatusText());
        /* the zoom slider: a step for each of patchd's densities, empty
         * while there is no density */
        const zoomSteps = c.zoomSteps();
        if (zoomSteps !== null) {
            this._writeCell(AA_ZOOM_NAME, 'MaxValue', zoomSteps, 'SInt', 0);
            this._writeCell(AA_ZOOM_NAME, 'NumberOfSteps', zoomSteps, 'SInt', 0);
        }
        this._writeCell(AA_ZOOM_NAME, 'TextDescription', c.zoomText(), 'Text', 0);
        this._writeCell(AA_ZOOM_NAME, 'Value', c.zoomStep() === null ? 0 : c.zoomStep(), 'SInt', 0);
        this._write(AA_CARD_NAME, c.cardText());
        this._setSelected(AA_CARD_NAME, c.cardHidden());
        if (!this._id8()) this._writeValueList(CP_COLOURS_NAME, t('Cluster map colours'));
        this._write(CP_SAME_VIEW_NAME, c.sameViewText());
        this._setSelected(CP_SAME_VIEW_NAME, c.sameView() === true);
        const sameViewOff = c.sameViewDroppedText();
        this._write(CP_SAME_VIEW_OFF_NAME, sameViewOff);
        this._setVisibleComp(CP_SAME_VIEW_OFF_NAME, sameViewOff !== '');
        this._write(CAPTURE_NAME, c.captureButtonText());
        this._write(CAPTURE_STATUS, c.captureText());
        [[ENABLE_NAME, c.canEnable()], [DISABLE_NAME, c.canDisable()],
            [AA_ENABLE_NAME, c.canEnableAa()], [AA_DISABLE_NAME, c.canDisableAa()],
            [AA_ZOOM_NAME, c.canZoom()],
            [AA_CARD_NAME, c.canToggleCard()], [CP_COLOURS_NAME, c.canSetCarplayView()],
            [CP_SAME_VIEW_NAME, c.canSetCarplayView()], [CAPTURE_NAME, c.canCapture()], [RESTART_NAME, c.canRestart()]]
            .forEach(([name, enabled]) => this._setEnabled(name, enabled));
        const restartText = c.restartText();
        this._setVisibleComp(RESTART_NAME, c.restartNeeded() || c.restartRequested());
        this._write(RESTART_STATUS_NAME, restartText);
        this._setVisibleComp(RESTART_STATUS_NAME, restartText !== '');
        const wifi = c.wifiText(), hint = c.wifiHint();
        this._write(WIFI_NAME, wifi);
        this._setVisibleComp(WIFI_NAME, wifi !== '');
        this._write(WIFI_HINT_NAME, hint);
        this._setVisibleComp(WIFI_HINT_NAME, hint !== '');
        const layoutsPending = this._id8() ? '' : c.layoutsPendingText();
        this._write(LAYOUTS_PENDING_NAME, layoutsPending);
        this._setVisibleComp(LAYOUTS_PENDING_NAME, layoutsPending !== '');
        this._writeValueList(SHOW_ON_NAME, t('Show on'));
        this._setEnabled(SHOW_ON_NAME, c.canChooseShownOn());
        const profiles = this._profiles;
        this._write(PROFILE_NAME, t('Own settings for this driver'));
        this._setSelected(PROFILE_NAME, profiles.ownShown());
        this._setEnabled(PROFILE_NAME, profiles.canChooseOwn());
        const unreadable = c.ownSettings === true && profiles.unreadable();
        this._write(PROFILE_STATUS_NAME, unreadable ? t("Driver profile can't be read") : '');
        this._setVisibleComp(PROFILE_STATUS_NAME, unreadable);
        /* the turn box's hold follows the map on the cluster */
        this._setEnabled(GUIDE_NAME, c.canToggleGuidance());
        this._write(GUIDE_NAME, t("Hide BMW's turn box"));
        this._setSelected(GUIDE_NAME, !!c.hideGuidance() && !c.guidanceUnavailable());
        if (this._id8()) {
            [GUIDE_NAME, HUD_KEEP_NAME, TURN_CARD_NAME, CP_COLOURS_NAME, CP_SAME_VIEW_NAME, AA_ENABLE_NAME, AA_DISABLE_NAME, AA_ZOOM_NAME, AA_CARD_NAME]
                .forEach((name) => this._setVisibleComp(name, false));
        } else {
            this._writeTurnCard();
            this._writeCell(TURN_CARD_SIZE_NAME, 'TextDescription', c.turnCardSizeText(), 'Text', 0);
            const sizeStep = c.turnCardSizeStep();
            if (sizeStep !== null) this._writeCell(TURN_CARD_SIZE_NAME, 'Value', sizeStep, 'SInt', 0);
            this._setVisibleComp(TURN_CARD_SIZE_NAME, sizeStep !== null && ['top', 'bottom'].includes(c.turnCard()));
            this._setEnabled(TURN_CARD_SIZE_NAME, c.canSetTurnCardSize());
        }
        this._write(TURN_CARD_SHOW_NAME, t('Show an example'));
        this._setVisibleComp(TURN_CARD_SHOW_NAME, !this._id8() && c.turnCard() !== 'phone');
        this._setEnabled(TURN_CARD_SHOW_NAME, c.canShowTurnCardExample());
        const cardHint = c.turnCardHint();
        this._write(TURN_CARD_HINT_NAME, cardHint);
        this._setVisibleComp(TURN_CARD_HINT_NAME, cardHint !== '');
        this._write(HUD_NAME, c.hudText());
        this._write(HUD_KEEP_NAME, t("Keep HUD map over BMW's pop-ups"));
        this._setSelected(HUD_KEEP_NAME, c.hudKeepShown() === true);
        this._setEnabled(HUD_KEEP_NAME, c.canKeepHud());
        if (!this._id8()) {
            this._write(HUD_SPORT_NAME, t('Hide HUD map in Sport mode'));
            this._setSelected(HUD_SPORT_NAME, c.hudHideSport() === true);
            /* greyed too on a head unit that has no driving mode to read */
            this._setEnabled(HUD_SPORT_NAME, c.canHideHudInSport() && this._drive.available());
        }
        /* the size slider and the place buttons: greyed while the HUD is off
         * or disabled (the HMI greys no label) */
        const adjust = c.canChangeHudSize();
        this._writeCell(HUD_SIZE_NAME, 'TextDescription', c.hudSizeText(), 'Text', 0);
        if (c.hudSizeStep() !== null) {
            this._writeCell(HUD_SIZE_NAME, 'Value', c.hudSizeStep(), 'SInt', 0);
        }
        this._setEnabled(HUD_SIZE_NAME, adjust);
        this._write(HUD_POS_NAME, c.hudPositionText());
        Object.keys(HUD_MOVE_NAMES).forEach((dir) => this._setEnabled(HUD_MOVE_NAMES[dir], c.canMoveHud(dir)));
        this._setEnabled(HUD_CENTRE_NAME, c.canCentreHud());
        this._renderPreview();
        this._renderLogsPreview();
    }

    _hint(name) {
        const c = this._control;
        if (name.startsWith('wocHud')) {
            if (c.hudOn() === false) {
                return HINTS.hud;
            }
            if (c.hudDisabled()) {
                return HINTS.hudDisabled;
            }
        }
        if ([GUIDE_NAME, TURN_CARD_NAME, CP_TURN_CARD_NAME, TURN_CARD_SIZE_NAME, TURN_CARD_SHOW_NAME].includes(name) && c.clusterOn() === false) {
            return HINTS.cluster;
        }
        if (name === TURN_CARD_SHOW_NAME && c.turnCard() === 'off') {
            return HINTS.example;
        }
        if ((name === CP_COLOURS_NAME || name === CP_SAME_VIEW_NAME) && !c.canSetCarplayView()) {
            return HINTS.carplay;
        }
        if ((name === AA_ZOOM_NAME || name === AA_CARD_NAME) && !c.busy() && !c.aaSettingsAvailable()) {
            return c.canEnableAa() ? HINTS.aaPatch : HINTS.aaStatus;
        }
        return null;
    }

    _renderPreview() {
        if (this._id8()) return;
        const { name, row } = this._focus;
        const item = MAIN[name];
        // Opening a list need not send a new focus event for its saved row.
        // The header's row (UINT_MAX) and the initial highlight share a preview.
        const choice = item.choices && (item.choices[row] || item.choices[this._selectedRow(name)]);
        const { image, text: caption } = choice || item;
        const text = this._hint(name) || caption;
        this._writeCell(PREVIEW_NAME, 'Description', t(text), 'Text', 0);
        this._writeCell(PREVIEW_NAME, 'Illustration', 'preview-' + image + '.png', 'ResourceId', 0);
    }

    _renderLogsPreview() {
        if (this._id8()) return;
        let text;
        if (this._logsFocus === CAPTURE_NAME) {
            const c = this._control;
            text = c.capturing() ? LOGS.stop : c.captureState.error ? LOGS.failed : LOGS.capture;
        } else if (this._logsFocus === LOGS_SAVE) {
            text = LOGS.save;
        } else {
            text = this._logs.url() ? LOGS.download : LOGS.hotspot;
        }
        this._writeCell(LOGS_PREVIEW, 'Description', t(text), 'Text', 0);
    }

    _renderLogs() {
        if (!this._logsState || this._shutdownPromise) {
            return;
        }
        this._write(LOGS_SAVE, t('Save logs'));
        this._write(LOGS_STATUS, this._logs.statusText());
        this._write(LOGS_URL, this._logs.urlText());
        this._setEnabled(LOGS_SAVE, this._logs.canSave());
        const rows = this._logs.rows();
        LOGS_ROW_NAMES.forEach((name, i) => {
            this._write(name, oneRow(rows[i]));
            this._setVisibleComp(name, !!rows[i]);
        });
        this._renderLogsPreview();
        this._showQr(this._logs.url());
    }

    // A code belongs to one download address. Serialise replacements because
    // the HMI can still be reading a file until its replacement is flushed.
    _showQr(url) {
        const qr = this._qr;
        if (qr.url === url) {
            return;
        }
        qr.url = url;
        qr.chain = qr.chain.then(() => this._replaceQr(url)).catch((err) => {
            if (qr.url === url) {
                qr.url = undefined;
            }
            logger.warn(`QR code failed: ${err && err.message}`);
        });
    }

    async _replaceQr(url) {
        const qr = this._qr;
        if (this._shutdownPromise || qr.url !== url) {
            return;
        }
        const rhmi = this.rhmiApplication;
        const bundle = rhmi.getResourceBundle();
        const show = async (image) => {
            await this._components[LOGS_PREVIEW].setValue(0, this._id8() ? 'Graphic' : 'Illustration', image, 'ResourceId');
            await rhmi.flush();
        };
        // A missing hotspot or a failed registration must never leave a
        // scannable code for an expired address on the page.
        if (qr.file || !url) {
            await show('preview-logs.png');
            if (qr.file) {
                await this._retireQr(bundle, qr.file);
                qr.file = null;
            }
        }
        if (!url || this._shutdownPromise || qr.url !== url) {
            return;
        }
        const file = this._writeQr(url);
        try {
            await bundle.createResourceHandles([file]);
            if (!this._shutdownPromise && qr.url === url) {
                await show(file);
                qr.file = file;
            }
        } finally {
            if (qr.file !== file) {
                await this._retireQr(bundle, file);
            }
        }
    }

    _writeQr(url) {
        try {
            fs.mkdirSync(QR_DIR);
        } catch (err) {
            if (err.code !== 'EEXIST') {
                throw err;
            }
        }
        fs.chmodSync(QR_DIR, 0o755);
        const file = path.join(QR_DIR, `qr_${this._qr.next++}.png`);
        fs.writeFileSync(file, require('./qr.js').qrPng(url, this._id8()));
        fs.chmodSync(file, 0o644);
        return file;
    }

    _retireQr(bundle, file) {
        return Promise.resolve()
            .then(() => bundle.destroyResourceHandles([file]))
            .catch((err) => logger.warn(`QR handle ${file}: ${err && err.message}`))
            .then(() => {
                try {
                    fs.unlinkSync(file);
                } catch (e) {
                    /* gone already */
                }
            });
    }

    _removeStaleQr() {
        try {
            fs.readdirSync(QR_DIR).filter((n) => /^qr_\d+\.png$/.test(n))
                .forEach((n) => fs.unlinkSync(path.join(QR_DIR, n)));
        } catch (e) {
            /* no folder yet */
        }
    }

    /* ---- shutdown ---- */
    _handleShutdown(reason) {
        if (this._shutdownPromise) {
            return this._shutdownPromise;
        }
        logger.info(`robertn_waze_cluster shutdown: ${JSON.stringify(reason)}`);
        clearTimeout(this._hideTimer);
        this._control.close();
        this._logs.close();
        this._profiles.stop();
        this._drive.stop();
        this._shutdownPromise = this._qr.chain
            .then(() => this._qr.file && this._retireQr(this.rhmiApplication.getResourceBundle(), this._qr.file))
            .then(() => this.destroyBundles().catch((err) =>
                logger.info(`destroyBundles: ${err && err.message}`)))
            .then(() => process.exit(0));
        return this._shutdownPromise;
    }
}

const app = new WazeClusterApp();
app.start().catch((err) => {
    /* Stays resident so the manager can stop or restart it. */
    logger.error(`robertn_waze_cluster failed to start: ${err && err.message}`);
});
