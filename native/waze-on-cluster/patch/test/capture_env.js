// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
'use strict';

var path = require('path');

module.exports = function captureEnv(env, PD, BIN, unit) {
    return Object.assign({}, env, {
        PATH: BIN + path.delimiter + process.env.PATH,
        WOC_PATCH_SOCK: path.join(PD, 'shm', 'patch.sock'), WOC_PATCH_GROUP: '', WOC_PATCH_LOGS_GROUP: '',
        WOC_STATE_DIR: path.join(PD, 'state'), WOC_LOCAL_CONF: path.join(PD, 'state', 'local.conf'),
        WOC_CARPLAY: path.join(PD, 'no-carplay'), WOC_AAPD: path.join(PD, 'no-aapd'),
        WOC_RECMGR_CONF: path.join(PD, 'no-recmgr'), WOC_RECMGR_AT_BOOT: path.join(PD, 'no-recmgr-at-boot.json'),
        WOC_PROC_STAT: path.join(PD, 'no-stat'), WOC_PROC: path.join(PD, 'no-proc'), WOC_BOOT_ID: path.join(PD, 'no-boot-id'),
        WOC_MOUNT: '/usr/bin/false', WOC_PROC_MOUNTS: path.join(PD, 'no-mounts'),
        WOC_DLT_RECEIVE: path.join(PD, 'no-dlt-receive'), WOC_DLT_RETRY_MS: '600000',
        WOC_REMOUNT_LOCK: path.join(PD, 'remount.lock'), WOC_RECOVERY_STATE: path.join(PD, 'recovery.json'),
        WOC_CAPTURE_UNIT: unit, WOC_SYSTEMCTL: path.join(BIN, 'systemctl'), WOC_CAPTURE_RECHECK_MS: '200',
    });
};
