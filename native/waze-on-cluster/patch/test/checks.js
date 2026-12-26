// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
'use strict';

module.exports = function checks() {
    function ok(name, cond, detail) {
        process.stdout.write((cond ? 'ok   ' : 'FAIL ') + name + (detail !== undefined && !cond ? '  — ' + detail : '') + '\n');
        if (!cond) ok.fails++;
    }
    ok.fails = 0;
    return ok;
};
