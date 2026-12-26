// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
'use strict';

module.exports = function phdrs(buf) {
    var phoff = buf.readUInt32LE(0x20), n = buf.readUInt16LE(0x38), out = [];
    for (var i = 0; i < n; i++) {
        var o = phoff + i * 56;
        out.push({ hdr: o, type: buf.readUInt32LE(o), off: buf.readUInt32LE(o + 8), va: buf.readUInt32LE(o + 16), size: buf.readUInt32LE(o + 32) });
    }
    return out;
};
