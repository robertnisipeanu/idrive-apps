// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
/**
 * ttf_glyphs.js - glyph bitmaps of a TrueType font, for the full view's
 * speed (fullview.js): the head unit's own BMW font
 * (/mnt/dataro/dataro2/hmi/common/font/BMWTARG.ttf), read on the unit, so
 * the digits look like the cluster's and no font ships with the app.
 *
 * parse(buf) reads the tables a glyph needs (cmap format 4 or 12, loca,
 * glyf with composite glyphs, hmtx); glyph(font, char, px) draws one at px
 * pixels to the em as R8 coverage (4x4 samples a pixel, non-zero winding).
 * The parser and the rasteriser follow Hyperionism's Cockpit+
 * (github.com/Hyperionism/idrive7-cockpit-plus, apps/id7_cockpit_plus/
 * bmw_font.js, GPL-3.0), cut down to what the speed needs.
 *
 * Node 8, no dependencies.
 */
'use strict';

const fs = require('fs');

const BMW_FONT = '/mnt/dataro/dataro2/hmi/common/font/BMWTARG.ttf';

/* The font's tables, or null when it is no TrueType font this reads. */
function parse(buf) {
    if (!Buffer.isBuffer(buf) || buf.length < 64) return null;
    const tables = Object.create(null);
    const numTables = buf.readUInt16BE(4);
    for (let i = 0; i < numTables; i++) {
        const rec = 12 + i * 16;
        if (rec + 16 > buf.length) break;
        tables[buf.toString('ascii', rec, rec + 4)] = { off: buf.readUInt32BE(rec + 8), len: buf.readUInt32BE(rec + 12) };
    }
    if (!['head', 'hhea', 'hmtx', 'maxp', 'loca', 'glyf', 'cmap'].every((t) => tables[t] && tables[t].off < buf.length)) return null;
    try {
        return read(buf, tables);
    } catch (e) {
        return null;   /* a table cut short */
    }
}

function read(buf, tables) {
    const unitsPerEm = buf.readUInt16BE(tables.head.off + 18);
    const longLoca = buf.readInt16BE(tables.head.off + 50) !== 0;
    const ascent = buf.readInt16BE(tables.hhea.off + 4);
    const descent = buf.readInt16BE(tables.hhea.off + 6);
    const numHMetrics = buf.readUInt16BE(tables.hhea.off + 34);
    const numGlyphs = buf.readUInt16BE(tables.maxp.off + 4);

    /* cmap: format 12 (all of Unicode) over format 4 (the BMP) */
    const cmap = tables.cmap.off;
    let fmt4 = 0, fmt12 = 0;
    for (let i = 0, n = buf.readUInt16BE(cmap + 2); i < n; i++) {
        const rec = cmap + 4 + i * 8, pid = buf.readUInt16BE(rec), eid = buf.readUInt16BE(rec + 2);
        const sub = cmap + buf.readUInt32BE(rec + 4);
        if (sub + 4 > buf.length || (pid !== 3 && pid !== 0)) continue;
        const fmt = buf.readUInt16BE(sub);
        if (fmt === 12) fmt12 = sub;
        else if (fmt === 4 && (!fmt4 || (pid === 3 && eid === 1))) fmt4 = sub;
    }
    let lookup;
    if (fmt12) {
        const groups = buf.readUInt32BE(fmt12 + 12);
        lookup = (cp) => {
            let lo = 0, hi = groups - 1;
            while (lo <= hi) {
                const mid = (lo + hi) >> 1, g = fmt12 + 16 + mid * 12, start = buf.readUInt32BE(g);
                if (cp < start) { hi = mid - 1; continue; }
                if (cp > buf.readUInt32BE(g + 4)) { lo = mid + 1; continue; }
                return (buf.readUInt32BE(g + 8) + cp - start) & 0xffff;
            }
            return 0;
        };
    } else if (fmt4) {
        const segs = buf.readUInt16BE(fmt4 + 6) >> 1, ends = fmt4 + 14, starts = ends + segs * 2 + 2;
        const deltas = starts + segs * 2, ranges = deltas + segs * 2;
        lookup = (cp) => {
            let lo = 0, hi = segs - 1;
            while (lo <= hi) {
                const mid = (lo + hi) >> 1;
                if (cp > buf.readUInt16BE(ends + mid * 2)) { lo = mid + 1; continue; }
                const start = buf.readUInt16BE(starts + mid * 2);
                if (cp < start) { hi = mid - 1; continue; }
                const range = buf.readUInt16BE(ranges + mid * 2), delta = buf.readInt16BE(deltas + mid * 2);
                if (!range) return (cp + delta) & 0xffff;
                const at = ranges + mid * 2 + range + (cp - start) * 2;
                const gid = at + 2 <= buf.length ? buf.readUInt16BE(at) : 0;
                return gid ? (gid + delta) & 0xffff : 0;
            }
            return 0;
        };
    } else {
        return null;
    }

    const advance = (gid) => buf.readUInt16BE(tables.hmtx.off + Math.min(gid, numHMetrics - 1) * 4);
    const slice = (gid) => {
        if (gid < 0 || gid >= numGlyphs) return null;
        const loca = tables.loca.off;
        const a = longLoca ? buf.readUInt32BE(loca + gid * 4) : buf.readUInt16BE(loca + gid * 2) * 2;
        const b = longLoca ? buf.readUInt32BE(loca + gid * 4 + 4) : buf.readUInt16BE(loca + gid * 2 + 2) * 2;
        return b > a ? { off: tables.glyf.off + a, end: tables.glyf.off + b } : null;
    };

    /* A glyph's contours: [[{x, y, on}]] in font units, y up. */
    function contours(gid, depth) {
        const sl = depth > 6 ? null : slice(gid);
        if (!sl || sl.off + 10 > buf.length) return [];
        const n = buf.readInt16BE(sl.off);
        if (n > 0) return simple(sl.off, n);
        if (n === 0) return [];
        const out = [];
        let p = sl.off + 10, more = true;
        while (more && p + 4 <= sl.end) {
            const flags = buf.readUInt16BE(p), sub = buf.readUInt16BE(p + 2);
            p += 4;
            let dx = 0, dy = 0;
            if (flags & 0x0001) {
                if (flags & 0x0002) { dx = buf.readInt16BE(p); dy = buf.readInt16BE(p + 2); }
                p += 4;
            } else {
                if (flags & 0x0002) { dx = buf.readInt8(p); dy = buf.readInt8(p + 1); }
                p += 2;
            }
            let a = 1, b = 0, c = 0, d = 1;
            if (flags & 0x0008) {
                a = d = buf.readInt16BE(p) / 16384; p += 2;
            } else if (flags & 0x0040) {
                a = buf.readInt16BE(p) / 16384; d = buf.readInt16BE(p + 2) / 16384; p += 4;
            } else if (flags & 0x0080) {
                a = buf.readInt16BE(p) / 16384; b = buf.readInt16BE(p + 2) / 16384;
                c = buf.readInt16BE(p + 4) / 16384; d = buf.readInt16BE(p + 6) / 16384; p += 8;
            }
            contours(sub, depth + 1).forEach((ct) => out.push(ct.map((pt) => ({
                x: pt.x * a + pt.y * c + dx, y: pt.x * b + pt.y * d + dy, on: pt.on }))));
            more = !!(flags & 0x0020);
        }
        return out;
    }

    function simple(off, n) {
        let p = off + 10;
        const endPts = [];
        for (let i = 0; i < n; i++, p += 2) endPts.push(buf.readUInt16BE(p));
        const count = endPts[n - 1] + 1;
        p += 2 + buf.readUInt16BE(p);
        const flags = new Uint8Array(count);
        for (let i = 0; i < count; i++) {
            const f = buf[p++];
            flags[i] = f;
            if (f & 0x08)
                for (let r = buf[p++]; r > 0 && i + 1 < count; r--) flags[++i] = f;
        }
        const coords = (short, same) => {
            const v = new Int32Array(count);
            let cur = 0;
            for (let i = 0; i < count; i++) {
                const f = flags[i];
                if (f & short) cur += (f & same) ? buf[p++] : -buf[p++];
                else if (!(f & same)) { cur += buf.readInt16BE(p); p += 2; }
                v[i] = cur;
            }
            return v;
        };
        const xs = coords(0x02, 0x10), ys = coords(0x04, 0x20);
        const out = [];
        for (let c = 0, start = 0; c < n; start = endPts[c] + 1, c++) {
            const pts = [];
            for (let i = start; i <= endPts[c]; i++) pts.push({ x: xs[i], y: ys[i], on: !!(flags[i] & 1) });
            out.push(pts);
        }
        return out;
    }

    return { unitsPerEm, ascent, descent, lookup, advance, contours: (gid) => contours(gid, 0) };
}

/* A contour as line segments in pixels (y down, the baseline at 0), its
 * quadratic curves cut into short lines. */
function edges(pts, scale, out) {
    if (pts.length < 2) return;
    const all = [];
    pts.forEach((p, i) => {
        const q = pts[(i + 1) % pts.length];
        all.push(p);
        if (!p.on && !q.on) all.push({ x: (p.x + q.x) / 2, y: (p.y + q.y) / 2, on: true });
    });
    let first = all.findIndex((p) => p.on);
    const ring = first < 0 ? [{ x: (all[0].x + all[1].x) / 2, y: (all[0].y + all[1].y) / 2, on: true }].concat(all)
        : all.slice(first).concat(all.slice(0, first));
    const poly = [[ring[0].x * scale, -ring[0].y * scale]];
    for (let i = 0; i < ring.length;) {
        const p0 = ring[i], p1 = ring[(i + 1) % ring.length];
        if (p1.on) {
            poly.push([p1.x * scale, -p1.y * scale]);
            i += 1;
            continue;
        }
        const p2 = ring[(i + 2) % ring.length];
        const x0 = p0.x * scale, y0 = -p0.y * scale, cx = p1.x * scale, cy = -p1.y * scale, x2 = p2.x * scale, y2 = -p2.y * scale;
        const steps = Math.max(2, Math.min(12, Math.ceil((Math.hypot(x2 - x0, y2 - y0) + Math.hypot(cx - x0, cy - y0)) / 2.5)));
        for (let s = 1; s <= steps; s++) {
            const t = s / steps, m = 1 - t;
            poly.push([m * m * x0 + 2 * m * t * cx + t * t * x2, m * m * y0 + 2 * m * t * cy + t * t * y2]);
        }
        i += 2;
    }
    for (let i = 0; i + 1 < poly.length; i++)
        if (Math.abs(poly[i][1] - poly[i + 1][1]) > 1e-6) out.push([poly[i][0], poly[i][1], poly[i + 1][0], poly[i + 1][1]]);
}

/* ch drawn at px pixels to the em: { w, h, left, top (from the baseline,
 * negative above it), advance, pixels (w x h R8) }; w and h 0 for a blank
 * glyph; null when the font lacks it. */
function glyph(font, ch, px) {
    const gid = font.lookup(ch.codePointAt(0));
    if (!gid) return null;
    const scale = px / font.unitsPerEm, advance = Math.round(font.advance(gid) * scale);
    const es = [];
    font.contours(gid).forEach((c) => edges(c, scale, es));
    if (!es.length) return { w: 0, h: 0, left: 0, top: 0, advance, pixels: Buffer.alloc(0) };
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    es.forEach((e) => {
        x0 = Math.min(x0, e[0], e[2]); x1 = Math.max(x1, e[0], e[2]);
        y0 = Math.min(y0, e[1], e[3]); y1 = Math.max(y1, e[1], e[3]);
    });
    const left = Math.floor(x0), top = Math.floor(y0);
    const w = Math.max(1, Math.ceil(x1) - left), h = Math.max(1, Math.ceil(y1) - top);
    const SUB = 4, cov = new Float32Array(w * h);
    for (let py = 0; py < h; py++)
        for (let sy = 0; sy < SUB; sy++) {
            const y = top + py + (sy + 0.5) / SUB, xs = [];
            es.forEach((e) => {
                if ((e[1] <= y && e[3] > y) || (e[3] <= y && e[1] > y))
                    xs.push({ x: e[0] + (y - e[1]) / (e[3] - e[1]) * (e[2] - e[0]), dir: e[3] > e[1] ? 1 : -1 });
            });
            xs.sort((a, b) => a.x - b.x);
            let wind = 0, from = 0;
            xs.forEach((c) => {
                const was = wind;
                wind += c.dir;
                if (!was && wind) from = c.x - left;
                else if (was && !wind) {
                    const to = c.x - left;
                    for (let x = Math.max(0, Math.floor(from)); x <= Math.min(w - 1, Math.floor(to)); x++) {
                        let hit = 0;
                        for (let sx = 0; sx < SUB; sx++) {
                            const at = x + (sx + 0.5) / SUB;
                            if (at >= from && at <= to) hit++;
                        }
                        cov[py * w + x] += hit / (SUB * SUB);
                    }
                }
            });
        }
    const pixels = Buffer.alloc(w * h);
    for (let i = 0; i < pixels.length; i++) pixels[i] = Math.min(255, Math.round(cov[i] * 255));
    return { w, h, left, top, advance, pixels };
}

/* The font at path (the BMW font by default): { font, error }, error why
 * there is none ('ENOENT', 'EACCES', ... or 'not a TrueType font'). */
function open(path) {
    let buf;
    try {
        buf = fs.readFileSync(path || BMW_FONT);
    } catch (e) {
        return { font: null, error: e.code || e.message };
    }
    const font = parse(buf);
    return font ? { font, error: '' } : { font: null, error: 'not a TrueType font' };
}

/* The font at path (the BMW font by default), or null. */
function load(path) {
    return open(path).font;
}

module.exports = { BMW_FONT, parse, glyph, open, load };
