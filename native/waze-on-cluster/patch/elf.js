// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
'use strict';

var X86 = require('./x86_flow.js');

/* A 64-bit field of a file under 4 GiB, else null. */
function u64(buf, off) { return buf.readUInt32LE(off + 4) === 0 ? buf.readUInt32LE(off) >>> 0 : null; }

function parseElf(buf) {
    if (buf.length < 64 || buf.readUInt32BE(0) !== 0x7f454c46) return { reason: 'not an ELF file' };
    if (buf[4] !== 2 || buf[5] !== 1 || buf.readUInt16LE(18) !== 62) return { reason: 'not a 64-bit little-endian x86-64 ELF' };
    var phoff = u64(buf, 0x20), phentsize = buf.readUInt16LE(0x36), phnum = buf.readUInt16LE(0x38);
    if (phoff === null || phoff + phnum * phentsize > buf.length) return { reason: 'ELF program headers out of range' };
    var elf = { load: [], exec: null, eh: null, notes: [], dyn: null, dynBad: false, relro: null };
    for (var i = 0; i < phnum; i++) {
        var o = phoff + i * phentsize, type = buf.readUInt32LE(o);
        /* flags: PF_X 1, PF_W 2, PF_R 4 */
        var seg = { off: u64(buf, o + 8), va: u64(buf, o + 16), size: u64(buf, o + 32), flags: buf.readUInt32LE(o + 4) };
        if (seg.off === null || seg.va === null || seg.size === null || seg.off + seg.size > buf.length) {
            if (type === 2) elf.dynBad = true;          /* a PT_DYNAMIC outside the file */
            continue;
        }
        if (type === 1) {                               /* PT_LOAD; PF_X marks the code */
            elf.load.push(seg);
            if ((seg.flags & 1) && !elf.exec) elf.exec = { off: seg.off, end: seg.off + seg.size };
        } else if (type === 0x6474e550) elf.eh = seg;   /* PT_GNU_EH_FRAME */
        else if (type === 4) elf.notes.push(seg);       /* PT_NOTE */
        else if (type === 2) elf.dyn = seg;             /* PT_DYNAMIC */
        else if (type === 0x6474e552) elf.relro = { va: seg.va, size: u64(buf, o + 40) };   /* PT_GNU_RELRO, its memory size */
    }
    if (!elf.exec) return { reason: 'no executable ELF segment' };
    return elf;
}

/* The GNU build-id of an ELF image as hex, or null: what tells one build
 * from another without locating anything. */
function elfBuildId(buf) {
    var elf = parseElf(buf);
    return elf.load ? buildId(buf, elf.notes) : null;
}

/* The GNU build-id note as hex, or null. */
function buildId(buf, notes) {
    for (var n = 0; n < notes.length; n++) {
        for (var o = notes[n].off, end = o + notes[n].size; o + 12 <= end;) {
            var namesz = buf.readUInt32LE(o), descsz = buf.readUInt32LE(o + 4);
            var desc = o + 12 + ((namesz + 3) & ~3);
            if (desc + descsz > end) break;
            if (buf.readUInt32LE(o + 8) === 3 && namesz === 4 && buf.toString('latin1', o + 12, o + 16) === 'GNU\0')
                return buf.toString('hex', desc, desc + descsz);
            o = desc + ((descsz + 3) & ~3);
        }
    }
    return null;
}

/* The image: offset/address conversion, function bounds and code scans. */
function Image(buf, elf) {
    this.buf = buf;
    this.load = elf.load;
    this.exec = elf.exec;
    this.starts = funcStarts(buf, elf.eh);
    this.dyn = elf.dyn;
    this.dynBad = elf.dynBad;
    this.relro = elf.relro;
    this.callIndex = null;
    this.rel32Branches = {};
    this.flows = {};
}
Image.prototype.va = function (off) {
    for (var i = 0; i < this.load.length; i++) {
        var s = this.load[i];
        if (off >= s.off && off < s.off + s.size) return s.va + (off - s.off);
    }
    return null;
};
Image.prototype.off = function (va) {
    for (var i = 0; i < this.load.length; i++) {
        var s = this.load[i];
        if (va >= s.va && va < s.va + s.size) return s.off + (va - s.va);
    }
    return null;
};
/* The function holding `off`, as file offsets { off, end }, or null. */
Image.prototype.func = function (off) {
    var va = this.va(off), s = this.starts, lo = 0, hi = s.length - 1, at = -1;
    while (lo <= hi) {
        var mid = (lo + hi) >> 1;
        if (s[mid] <= va) { at = mid; lo = mid + 1; } else hi = mid - 1;
    }
    if (at < 0) return null;
    var start = this.off(s[at]);
    var end = at + 1 < s.length ? this.off(s[at + 1]) : this.exec.end;
    return start === null || end === null || end > this.exec.end ? null : { off: start, end: end };
};
/* The target (file offset) of a rel32 branch whose 4-byte displacement is
 * at `pos` and whose next instruction starts at `next`. */
Image.prototype.rel = function (pos, next) {
    var va = this.va(next);
    return va === null ? null : this.off((va + this.buf.readInt32LE(pos)) >>> 0);
};
/* The `call rel32` instructions in [start, end): [{ at, to }]. */
Image.prototype.calls = function (start, end) {
    var out = [], buf = this.buf;
    for (var p = buf.indexOf(0xe8, start); p >= 0 && p + 5 <= end; p = buf.indexOf(0xe8, p + 1)) {
        var to = this.rel(p + 1, p + 5);
        if (to !== null) out.push({ at: p, to: to });
    }
    return out;
};

/* The offsets of the `call rel32` instructions anywhere in the code
 * segment that reach `to`. */
Image.prototype.callers = function (to) {
    if (!this.callIndex) {
        var idx = new Map(), buf = this.buf, end = this.exec.end;
        for (var p = buf.indexOf(0xe8, this.exec.off); p >= 0 && p + 5 <= end; p = buf.indexOf(0xe8, p + 1)) {
            var t = this.rel(p + 1, p + 5), at = t === null ? null : idx.get(t);
            if (at) at.push(p);
            else if (t !== null) idx.set(t, [p]);
        }
        this.callIndex = idx;
    }
    return this.callIndex.get(to) || [];
};

/* The flow of function `fn` (x86_flow), once per function. */
Image.prototype.flow = function (fn) {
    if (!(fn.off in this.flows)) this.flows[fn.off] = X86.flow(this.buf, fn.off, fn.end, this.exec.off, this.exec.end);
    return this.flows[fn.off];
};

/* The branches landing in [lo, hi]: [{ at, to }]. The rel32 jmp (e9), jcc
 * (0f 8x) and, with `calls`, call (e8) encodings anywhere in the code
 * segment, every byte read as a possible start; and the rel8 jmp (eb), jcc
 * (7x), loop and jrcxz (e0-e3) from within reach of [lo, hi]. The rel8 ones
 * are read outside `hole` ([from, to), default [lo, hi + 1): the bytes
 * asked about, or the site the caller reads in two halves, which may hold
 * a write cut short): each function in reach decoded from its start up to
 * the hole and from the hole's end on, and a piece that does not decode in
 * a row, or code before the first function of the table, read with every
 * byte as a possible start. */
Image.prototype.branchesInto = function (lo, hi, calls, hole) {
    var buf = this.buf, start = this.exec.off, end = this.exec.end, out = [], cache = this.rel32Branches;
    /* each encoding's every match, once per image: { at: [], to: [] } */
    function branches(op, len) {
        if (cache[op]) return cache[op];
        var at = [], to = [];
        for (var p = buf.indexOf(op, start); p >= 0 && p + len <= end; p = buf.indexOf(op, p + 1)) {
            if (op === 0x0f && (buf[p + 1] < 0x80 || buf[p + 1] > 0x8f)) continue;
            at.push(p);
            to.push(p + len + buf.readInt32LE(p + len - 4));
        }
        return (cache[op] = { at: at, to: to });
    }
    [[0xe9, 5], [0x0f, 6]].concat(calls ? [[0xe8, 5]] : []).forEach(function (o) {
        var r = branches(o[0], o[1]);
        for (var i = 0; i < r.at.length; i++) if (r.to[i] >= lo && r.to[i] <= hi) out.push({ at: r.at[i], to: r.to[i] });
    });
    out.sort(function (x, y) { return x.at - y.at; });
    var p, h0 = Math.min(lo, hole ? hole[0] : lo), h1 = Math.max(hi + 1, hole ? hole[1] : hi + 1);
    var from = Math.max(this.exec.off, lo - 129), to = Math.min(end, hi + 127);
    function scanPiece(a, b, decode) {
        var ins = decode ? linear(buf, a, b) : null;
        if (ins) ins.forEach(function (x) {
            if ((x.i.kind === 'jmp' || x.i.kind === 'jcc') && x.i.to >= lo && x.i.to <= hi && x.at >= from && x.at < to) out.push({ at: x.at, to: x.i.to });
        });
        else for (var q = Math.max(a, from); q < Math.min(b, to) && q + 2 <= end; q++) {
            var o = buf[q];
            if (!(o === 0xeb || (o >= 0x70 && o <= 0x7f) || (o >= 0xe0 && o <= 0xe3))) continue;
            var t2 = q + 2 + buf.readInt8(q + 1);
            if (t2 >= lo && t2 <= hi) out.push({ at: q, to: t2 });
        }
    }
    var first = this.starts.length ? this.off(this.starts[0]) : null;
    for (p = from; p < to;) {
        var fn = this.func(p), a = fn ? fn.off : p, b = fn ? fn.end : first !== null && first > p && first < to ? first : to;
        if (b <= p) b = p + 1;
        if (a < h0) scanPiece(a, Math.min(b, h0), !!fn);
        if (b > h1) scanPiece(Math.max(a, h1), b, !!fn);
        p = b;
    }
    return out;
};

/* Function start addresses from .eh_frame_hdr's search table (version 1,
 * eh_frame_ptr pcrel sdata4, fde_count udata4, table datarel sdata4: the GCC
 * encoding), sorted; empty when the build has no such table. */
function funcStarts(buf, eh) {
    if (!eh || eh.size < 12 || buf.readUInt32BE(eh.off) !== 0x011b033b) return [];
    var count = buf.readUInt32LE(eh.off + 8), table = eh.off + 12;
    if (table + count * 8 > eh.off + eh.size) return [];
    var starts = [];
    for (var i = 0; i < count; i++) starts.push((eh.va + buf.readInt32LE(table + i * 8)) >>> 0);
    return starts.sort(function (a, b) { return a - b; });
}

/* Offsets matching `pat` (bytes, null = any) in [start, end). */
function scan(buf, start, end, pat) {
    var out = [], plen = pat.length;
    if (end - start >= 256) {
        var bestOff = -1, bestLen = 0, runOff = -1, runLen = 0;
        for (var k = 0; k < plen; k++) {
            if (pat[k] !== null) {
                if (runLen === 0) runOff = k;
                if (++runLen > bestLen) { bestLen = runLen; bestOff = runOff; }
            } else runLen = 0;
        }
        /* 48 (REX.W) is so common a byte in code that a search starting
         * with it is several times slower */
        if (bestLen >= 3 && pat[bestOff] === 0x48) { bestOff++; bestLen--; }
        if (bestLen >= 2) {
            var needle = Buffer.from(pat.slice(bestOff, bestOff + bestLen));
            var last = end - plen + bestOff;
            for (var idx = buf.indexOf(needle, start + bestOff); idx >= 0 && idx <= last; idx = buf.indexOf(needle, idx + 1)) {
                var i = idx - bestOff, j = 0;
                for (; j < plen; j++) if (pat[j] !== null && buf[i + j] !== pat[j]) break;
                if (j === plen) out.push(i);
            }
            return out;
        }
    }
    for (var i = start; i + plen <= end; i++) {
        if (pat[0] !== null && buf[i] !== pat[0]) continue;
        for (var j = 1; j < plen && (pat[j] === null || buf[i + j] === pat[j]); j++);
        if (j === plen) out.push(i);
    }
    return out;
}
function any(n) { var a = []; while (n--) a.push(null); return a; }

/* The NUL-terminated string at `off`. */
function stringAt(buf, off) { var end = buf.indexOf(0, off); return buf.toString('latin1', off, end < 0 ? buf.length : end); }

/* The one string that contains `key` and matches `re`: { off } or { err }. A
 * string starts after the last byte before it that is not printable ASCII. */
function namedString(buf, key, re, label) {
    var found = [], k = Buffer.from(key, 'latin1');
    for (var i = buf.indexOf(k); i >= 0; i = buf.indexOf(k, i + 1)) {
        var s = i;
        while (s > 0 && buf[s - 1] >= 0x20 && buf[s - 1] < 0x7f) s--;
        if (found.indexOf(s) < 0 && re.test(stringAt(buf, s))) found.push(s);
    }
    if (found.length === 1) return { off: found[0] };
    return { missing: !found.length, err: label + (found.length ? ' string found ' + found.length + ' times' : ' string not found') };
}

/* The rip-relative lea instructions (REX.W 8d, mod 00 rm 101) whose target is
 * one of `offs`: { off: [lea offsets] }. */
function leaRefs(im, offs) {
    var want = {}, out = {}, buf = im.buf, end = im.exec.end;
    var base = im.va(im.exec.off) - im.exec.off;
    offs.forEach(function (o) { var va = im.va(o); if (va !== null) { want[va] = o; out[o] = []; } });
    for (var p = buf.indexOf(0x8d, im.exec.off + 1); p >= 0 && p + 6 <= end; p = buf.indexOf(0x8d, p + 1)) {
        if ((buf[p - 1] & 0xfb) !== 0x48 || (buf[p + 1] & 0xc7) !== 0x05) continue;
        var t = want[(base + p + 6 + buf.readInt32LE(p + 2)) >>> 0];
        if (t !== undefined) out[t].push(p - 1);
    }
    return out;
}

/* The one function referencing a string: { off, end } or { err }. */
function funcOfString(im, refs, str, label) {
    if (str.err) return str;
    var sites = refs[str.off] || [];
    if (!sites.length) return { err: label + ' string not referenced' };
    var f = im.func(sites[0]);
    for (var i = 1; f && i < sites.length; i++) {
        var g = im.func(sites[i]);
        if (!g || g.off !== f.off) return { err: label + ' used by several functions' };
    }
    return f || { err: label + ' outside the function table' };
}

function hex32(n) { return Buffer.from([n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff]).toString('hex'); }

/* cmp byte [rdi],imm8 ; ja ; movzx eax,byte [rdi] ; lea rdx,[rip+table] ;
 * movsxd rax,[rdx+rax*4] ; add rax,rdx ; jmp rax. Several switches share the
 * shape; the converter is the one whose table decodes to the variant mapping. */
var SWITCH = [0x80, 0x3f, null, 0x77, null, 0x0f, 0xb6, 0x07, 0x48, 0x8d, 0x15, null, null, null, null,
    0x48, 0x63, 0x04, 0x82, 0x48, 0x01, 0xd0, 0xff, 0xe0];

/* The SWITCH at `m`, read: { table, n, vals (the table's entries), kinds
 * (the value each slot's handler stores) } or { reason, small } with the
 * reason prefixed by `label`. */
function switchSlots(im, m, label) {
    var buf = im.buf, n = buf[m + 2] + 1;
    if (n < 11) return { small: true, reason: label + ': converter table too small (' + n + ')' };
    var tableVa = im.va(m + 15);
    var table = tableVa === null ? null : im.off((tableVa + buf.readInt32LE(m + 11)) >>> 0);
    if (table === null || table + n * 4 > buf.length) return { reason: label + ': converter table out of range' };
    var vals = [], kinds = [];
    for (var i = 0; i < n; i++) {
        vals.push(buf.readUInt32LE(table + i * 4));
        var h = im.off((im.va(table) + buf.readInt32LE(table + i * 4)) >>> 0);
        /* each handler stores the internal value: mov dword [rsi],imm32 */
        if (h === null || h + 6 > buf.length || buf[h] !== 0xc7 || buf[h + 1] !== 0x06)
            return { reason: label + ': slot ' + i + ' handler not a store' };
        kinds.push(buf.readUInt32LE(h + 2));
    }
    return { table: table, n: n, vals: vals, kinds: kinds };
}

/* ---- relocations and version -------------------------------------------- */

function parseRelocs(im) {
    if (im._relocs) return im._relocs;
    var parsed = { all: null, rel: [], addends: [], sym: {}, dyn: {} };
    if (im.dynBad) { parsed.all = 'relocations not readable'; return (im._relocs = parsed); }
    if (!im.dyn) return (im._relocs = parsed);
    var buf = im.buf, d = {};
    for (var o = im.dyn.off; o + 16 <= im.dyn.off + im.dyn.size; o += 16) {
        var tag = u64(buf, o);
        if (tag === 0) break;
        if (tag !== null) d[tag] = u64(buf, o + 8);
    }
    parsed.dyn = d;
    if (d[22] !== undefined || (d[30] & 4)) { parsed.all = 'text relocations'; return (im._relocs = parsed); }      /* DT_TEXTREL, DF_TEXTREL */
    if (d[17] !== undefined || d[36] !== undefined) { parsed.all = 'relocations not readable'; return (im._relocs = parsed); }   /* DT_REL, DT_RELR */
    [[7, 8], [23, 2]].forEach(function (t) {                                  /* DT_RELA/RELASZ, DT_JMPREL/PLTRELSZ */
        if (d[t[0]] === undefined) return;
        var at = d[t[0]] === null ? null : im.off(d[t[0]]), n = d[t[1]] || 0;
        if (at === null || at + n > buf.length) { parsed.all = 'relocations not readable'; return; }
        for (var r = at; r + 24 <= at + n; r += 24) {
            var v = u64(buf, r), a = u64(buf, r + 16);
            if (v !== null) { parsed.rel.push(v); parsed.sym[v] = buf.readUInt32LE(r + 12); }
            if (a !== null) parsed.addends.push(a);
        }
    });
    return (im._relocs = parsed);
}

/* The edits the loader would rewrite: all of them with text relocations or
 * relocations this cannot read (REL, RELR, or a dynamic segment or table
 * outside the file), else
 * those of `regions` ([edit, off, len]) that a relocation's 8 bytes (RELA or
 * PLT) overlap; and the addends of those relocations, the addresses they
 * store. { all: why or null, edits, addends } */
function relocated(im, regions) {
    var parsed = parseRelocs(im);
    var out = { all: parsed.all, edits: [], addends: parsed.addends };
    if (out.all) return out;
    regions.forEach(function (g) {
        var va = im.va(g[1]);
        if (va !== null && parsed.rel.some(function (v) { return v + 8 > va && v < va + g[2]; }) && out.edits.indexOf(g[0]) < 0) out.edits.push(g[0]);
    });
    return out;
}

/* The version of package `pkg` (carplay by default) its debug source paths
 * name, or null. */
function version(buf, pkg) {
    var needle = Buffer.from('/usr/src/debug/' + (pkg || 'carplay') + '/', 'latin1'), seen = [];
    for (var i = buf.indexOf(needle); i >= 0; i = buf.indexOf(needle, i + 1)) {
        var s = i + needle.length, e = s;
        while (e < buf.length && ((buf[e] >= 0x30 && buf[e] <= 0x39) || buf[e] === 0x2e)) e++;
        if (e > s && buf[s] >= 0x30 && buf[s] <= 0x39 && buf[e] === 0x2b) {
            var v = buf.toString('latin1', s, e);
            if (seen.indexOf(v) < 0) seen.push(v);
        }
    }
    return seen.length === 1 ? seen[0] : null;
}

/* The shipped build `cur` is a copy of, rebuilt from it: the shipped bytes
 * of its entry in `shipped` (by build-id: { sha256, stock: [[offset, hex]] })
 * written over every site, when the result is the shipped file whole; else
 * null. */
function stockOriginal(shipped, cur) {
    var p = shipped[elfBuildId(cur)];
    if (!p) return null;
    var out = Buffer.from(cur);
    p.stock.forEach(function (s) { if (s[0] + s[1].length / 2 <= out.length) Buffer.from(s[1], 'hex').copy(out, s[0]); });
    return require('crypto').createHash('sha256').update(out).digest('hex') === p.sha256 ? out : null;
}

/* What each part of `buf` holds, with the shipped bytes `stock` ([[offset,
 * hex]]) written over the sites first, so an edit there does not count: the
 * SHA-256 of each PT_LOAD segment's bytes in the file (loads, in program
 * header order) and of the bytes no segment loads (unloaded: section
 * headers, .gnu_debuglink and the like, which the process never maps), the
 * segments and the rebuilt image. null when it is not an ELF file. */
function loadedParts(buf, stock) {
    var b = Buffer.from(buf);
    (stock || []).forEach(function (s) { if (s[0] + s[1].length / 2 <= b.length) Buffer.from(s[1], 'hex').copy(b, s[0]); });
    var elf = parseElf(b);
    if (!elf.load) return null;
    var covered = Buffer.alloc(b.length), rest = [];
    var loads = elf.load.map(function (s) { covered.fill(1, s.off, s.off + s.size); return sha256(b.slice(s.off, s.off + s.size)); });
    for (var i = 0; i < b.length;) {
        if (covered[i]) { i++; continue; }
        var j = i;
        while (j < b.length && !covered[j]) j++;
        rest.push(b.slice(i, j));
        i = j;
    }
    return { loads: loads, unloaded: sha256(Buffer.concat(rest)), segs: elf.load, out: b };
}

/* The parts of `buf` that differ from the shipped file of its build `p`
 * ({ sha256, stock, loads, unloaded }), by name: [] when, with the shipped
 * bytes over the sites, it is the shipped file; null when `p` has no part
 * hashes to tell which. For the logs only: it decides nothing. */
function partsDiffering(p, buf) {
    var q = loadedParts(buf, p.stock);
    if (q && sha256(q.out) === p.sha256) return [];
    if (!p.loads) return null;
    if (!q) return ['the file: not an ELF file'];
    if (p.loads.length !== q.loads.length) return ['loaded segments: ' + q.loads.length + ', the shipped file has ' + p.loads.length];
    var out = [];
    q.segs.forEach(function (s, i) {
        if (q.loads[i] !== p.loads[i]) out.push('loaded segment ' + (i + 1) + ' (' + ((s.flags & 4) ? 'r' : '-') + ((s.flags & 2) ? 'w' : '-') +
            ((s.flags & 1) ? 'x' : '-') + ', file 0x' + s.off.toString(16) + '-0x' + (s.off + s.size).toString(16) + ')');
    });
    if (q.unloaded !== p.unloaded) out.push('the bytes no segment loads');
    return out;
}

function sha256(b) { return require('crypto').createHash('sha256').update(b).digest('hex'); }

/* The instructions of [start, end), decoded in a row, or null when one is
 * not decoded. */
function linear(buf, start, end) {
    var out = [];
    for (var p = start; p < end;) { var i = X86.decode(buf, p, end); if (!i) return null; out.push({ at: p, i: i }); p += i.len; }
    return out;
}

/* The functions holding a rip-relative lea of one of `offs`: [{ off, end }]. */
function funcsLoading(im, offs) {
    var refs = leaRefs(im, offs), out = [];
    Object.keys(refs).forEach(function (k) {
        refs[k].forEach(function (p) { var f = im.func(p); if (f && !out.some(function (g) { return g.off === f.off; })) out.push(f); });
    });
    return out;
}

module.exports = {
    linear: linear, funcsLoading: funcsLoading,
    parseElf: parseElf, Image: Image, noteBuildId: buildId, scan: scan, namedString: namedString, leaRefs: leaRefs,
    funcOfString: funcOfString, relocated: relocated, hex32: hex32, version: version, SWITCH: SWITCH, switchSlots: switchSlots,
    any: any, stringAt: stringAt, parseRelocs: parseRelocs, buildId: elfBuildId,
    stockOriginal: stockOriginal, partsDiffering: partsDiffering, BUILD_ID_DIFFERS: 'its build-id differs',
};
