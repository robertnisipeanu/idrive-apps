// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
'use strict';

const zlib = require('zlib');
const qrcodegen = require('./qrcodegen.js');

const QUIET = 4;
// The preview overlays three lines of text on the bottom 220 pixels.
const WIDTH = 957, HEIGHT = 639, TOP = HEIGHT - 220;

const CRC_TABLE = (() => {
    const t = [];
    for (let n = 0; n < 256; n += 1) {
        let c = n;
        for (let k = 0; k < 8; k += 1) {
            c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
        }
        t.push(c >>> 0);
    }
    return t;
})();

function crc32(buf) {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i += 1) {
        c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body), 0);
    return Buffer.concat([len, body, crc]);
}

function qrPng(text, square) {
    const code = qrcodegen.QrCode.encodeText(text, qrcodegen.QrCode.Ecc.MEDIUM);
    const modules = code.size + 2 * QUIET;
    const scale = Math.floor(360 / modules);
    const side = modules * scale;
    // Hmi8 has a dedicated QR widget with no caption.
    const width = square ? side : WIDTH;
    const height = square ? side : HEIGHT;
    const left = Math.floor((width - side) / 2);
    const top = square ? 0 : Math.floor((TOP - side) / 2);
    const stride = width * 4 + 1;
    const raw = Buffer.alloc(stride * height);
    const black = Buffer.from([0, 0, 0, 255]);
    for (let y = 0; y < modules; y += 1) {
        const start = (top + y * scale) * stride + 1 + left * 4;
        raw.fill(255, start, start + side * 4);
        for (let x = 0; x < modules; x += 1) {
            if (code.getModule(x - QUIET, y - QUIET)) {
                raw.fill(black, start + x * scale * 4, start + (x + 1) * scale * 4);
            }
        }
        for (let i = 1; i < scale; i += 1) {
            raw.copy(raw, start + i * stride, start, start + side * 4);
        }
    }
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8;
    ihdr[9] = 6;
    const png = Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        chunk('IHDR', ihdr),
        chunk('IDAT', zlib.deflateSync(raw, { level: 1 })),
        chunk('IEND', Buffer.alloc(0))
    ]);
    return png;
}

module.exports = { qrPng };
