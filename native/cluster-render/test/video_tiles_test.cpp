/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Robert Nisipeanu */
/* Host test for the video tiles' code (video_tiles.h): each kind's bytes as
 * the header states them, read by the shader's CPU twin; the SSE4.1 steps
 * giving the scalar ones' bytes; the byte limit, held whatever it is; sizes
 * that are not multiples of 16; and how close a map comes back.
 * tile_gl_check.cpp draws the shader itself against the twin. */
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <vector>

#include "../kit/video_tiles.h"
#include "../kit/yuv_atlas.h"
#include "tile_pictures.h"

using namespace crk;
typedef std::vector<uint8_t> Bytes;

static int failures;
static void ok(const char *name, bool cond)
{
    std::printf("%-4s %s\n", cond ? "ok" : "FAIL", name);
    if (!cond) failures++;
}

static void put(Bytes *t, uint32_t texel, uint32_t word) { std::memcpy(&(*t)[(size_t)texel * 4], &word, 4); }

/* The whole picture coded in at most limit bytes of data; *taken: how many. */
static Bytes code(const Bytes &atlas, uint32_t w, uint32_t h, size_t limit, bool simd, size_t *taken)
{
    TileCoder c(w, h, simd);
    c.clear();
    const uint32_t n = tiles_across(w) * tiles_down(h);
    for (uint32_t t = 0; t < n; t++)
        c.add(atlas.data(), t);
    *taken = c.choose(limit);
    Bytes texture((size_t)kTileTexW * tile_tex_h(w, h) * 4, 0);
    uint32_t at = tiles_down(h) * kTileTexW;
    for (uint32_t t = 0; t < n; t++) {
        const uint32_t header = c.encode(atlas.data(), t, at, &texture[(size_t)at * 4]);
        if (tile_data_bytes(header) != c.bytes(t))
            ok("a header's kinds take the bytes counted for the tile", false);
        put(&texture, t / tiles_across(w) * kTileTexW + t % tiles_across(w), header);
        at += c.bytes(t) / 4;
    }
    return texture;
}

static Bytes drawn(const Bytes &texture, uint32_t w, uint32_t h, unsigned bank = 0)
{
    Bytes rgb((size_t)w * h * 3);
    tiles_to_rgb(texture.data(), w, h, bank, rgb.data());
    return rgb;
}

static void test_layout()
{
    /* A flat tile, a quarter of each kind in the two next to it, and the
     * second one's data drawn in the first's place by the other bank. */
    const uint32_t w = 64, h = 32, pool = tiles_down(h) * kTileTexW;
    Bytes t((size_t)kTileTexW * tile_tex_h(w, h) * 4, 0);
    auto grey = [](uint32_t y) { return y | 128u << 8 | 128u << 16; };
    put(&t, 0, kFlatTile | grey(77));
    /* tile 1: flat, edge, line 1, line 2 */
    put(&t, 1, pool | 0u << 19 | 1u << 22 | 2u << 25 | 3u << 28);
    uint32_t at = pool;
    put(&t, at++, grey(10));
    /* an upright edge between columns 3 and 4: a 128 a pixel pair, b 0 */
    put(&t, at++, grey(20) | 220u << 24);
    put(&t, at++, 128u | 128u << 8 | (uint32_t)(-128 + 128) << 16 | 128u << 24);
    put(&t, at++, grey(30) | 130u << 24);              /* 1 bit: 0xaa rows, every other pixel */
    put(&t, at++, 128u | 128u << 8 | 0xaaaau << 16);
    put(&t, at++, 0xaaaaaaaau);
    put(&t, at++, 0x0000aaaau);
    put(&t, at++, grey(0) | 90u << 24);                /* 2 bits: 0 1 2 3 along each row */
    put(&t, at++, 128u | 128u << 8 | 0xe4e4u << 16);
    for (int i = 0; i < 3; i++)
        put(&t, at++, 0xe4e4e4e4u);
    put(&t, at++, 0x0000e4e4u);
    ok("tile_data_bytes: flat 4, edge 8, line 16 and 24", tile_data_bytes(1u << 22 | 2u << 25 | 3u << 28) == 52 &&
                                                              at - pool == 13 && tile_data_bytes(kFlatTile | 5) == 0);
    /* tile 2: line 3, split, both chroma kinds */
    const uint32_t two = at;
    put(&t, 2, two | 4u << 19 | 5u << 22 | 6u << 25 | 7u << 28);
    Bytes data;
    auto bits = [&](size_t from, int count, int n) {   /* places 0, 1, 2 ... in turn */
        for (int i = 0; i < count; i++)
            for (int b = 0; b < n; b++)
                if ((i & ((1 << n) - 1)) >> b & 1)
                    data[from + (size_t)(i * n + b) / 8] |= (uint8_t)(1 << (i * n + b) % 8);
    };
    data.assign(32 + 48 + 44 + 60, 0);
    const uint8_t ends[6] = {0, 128, 128, 70, 128, 128};
    std::memcpy(&data[0], ends, 6);
    bits(6, 64, 3);
    for (int p = 0; p < 4; p++) {
        std::memcpy(&data[32 + 12 * p], ends, 6);
        data[32 + 12 * p + 3] = (uint8_t)(70 * (p + 1) / 2);
        bits(32 + 12 * p + 6, 16, 3);
    }
    std::memset(&data[80], 128, 32);
    data[80 + 32] = 5;
    data[80 + 33] = 205;
    bits(80 + 34, 64, 1);
    std::memset(&data[124], 128, 32);
    data[124 + 16 + 1] = 188;   /* one V sample, at pixels 2 and 3, rows 0 and 1 */
    data[124 + 32] = 100;
    data[124 + 33] = 100;
    std::memcpy(&t[(size_t)two * 4], data.data(), data.size());
    ok("tile_data_bytes: line 32, split 48, chroma 44 and 60",
       tile_data_bytes(4u << 19 | 5u << 22 | 6u << 25 | 7u << 28) == data.size());
    /* bank 1: every tile flat but the first, which has tile 1's data */
    for (uint32_t i = 0; i < 8; i++)
        put(&t, tiles_across(w) + i % 4 + i / 4 * kTileTexW, i ? kFlatTile | grey(200) : pool | 1u << 22 | 2u << 25 | 3u << 28);
    const Bytes a = drawn(t, w, h), b = drawn(t, w, h, 1);
    auto y = [&](const Bytes &p, int px, int py) { return (int)p[((size_t)py * w + px) * 3 + 1]; };
    ok("flat tile, flat quarter", y(a, 3, 9) == 77 && y(a, 16, 0) == 10 && y(a, 23, 7) == 10);
    ok("edge: the second colour left of it, the first right, at the pixel boundary",
       y(a, 24, 0) == 220 && y(a, 27, 7) == 220 && y(a, 28, 0) == 20 && y(a, 31, 7) == 20);
    ok("1 bit a pixel, the left pixel lowest", y(a, 16, 8) == 30 && y(a, 17, 8) == 130 && y(a, 23, 15) == 130);
    ok("2 bits a pixel", y(a, 24, 8) == 0 && y(a, 25, 8) == 30 && y(a, 26, 15) == 60 && y(a, 31, 15) == 90);
    ok("3 bits a pixel, across words", y(a, 32, 0) == 0 && y(a, 35, 0) == 30 && y(a, 39, 7) == 70 && y(a, 36, 5) == 40);
    ok("split: each 4x4 part its own colours", y(a, 43, 0) == 15 && y(a, 47, 0) == 30 && y(a, 43, 5) == 105 && y(a, 47, 5) == 140);
    ok("every chroma sample, 1 bit of luma", y(a, 32, 8) == 5 && y(a, 33, 8) == 205);
    /* 0.375 (V0 + V1) + 0.125 (V0 + V1) at pixel 1: 30 above 128 */
    const uint8_t *side = &a[((size_t)8 * w + 41) * 3], *mid = &a[((size_t)8 * w + 42) * 3], *far = &a[((size_t)11 * w + 42) * 3];
    ok("every chroma sample: upsampled as the atlas's", side[0] == 142 && mid[0] == 184 && far[0] == 100);
    ok("the other bank", y(b, 8, 0) == 220 && y(b, 16, 0) == 200 && y(b, 63, 31) == 200 && y(b, 0, 0) == 10);
}

static void test_simd()
{
    bool same = true;
    std::srand(5);
    const uint32_t sizes[][2] = {{1088, 480}, {68, 34}, {64, 32}, {640, 358}};
    for (const auto &s : sizes) {
        std::vector<Bytes> pictures{map_picture(s[0], s[1], 3)};
        Bytes noise(pictures[0].size()), steep(noise.size());
        for (size_t i = 0; i < noise.size(); i++) {
            noise[i] = (uint8_t)std::rand();
            steep[i] = (uint8_t)(std::rand() % 40 ? pictures[0][i] : std::rand());
        }
        pictures.push_back(noise);
        pictures.push_back(steep);
        for (const Bytes &p : pictures)
            for (size_t limit : {(size_t)0, tile_data_max(s[0], s[1]) / 3, tile_data_max(s[0], s[1]), (size_t)1 << 30}) {
                if (limit > tile_data_max(s[0], s[1]) && s[0] > 640)
                    continue;
                size_t a, b;
                const Bytes x = code(p, s[0], s[1], std::min(limit, tile_data_max(s[0], s[1])), true, &a);
                const Bytes y = code(p, s[0], s[1], std::min(limit, tile_data_max(s[0], s[1])), false, &b);
                same = same && a == b && x == y;
            }
    }
#if defined(__SSE4_1__)
    ok("SSE4.1 and scalar give the same bytes", same);
#else
    ok("scalar twice gives the same bytes (no SSE4.1 in this build)", same);
#endif
}

static void test_limit()
{
    bool held = true, used = true;
    std::srand(9);
    TileCoder c(1088, 480);
    size_t last_full = 0;
    for (int i = 0; i < 60; i++) {
        /* a map cut to noise and back, so the price starts far off */
        Bytes p = map_picture(1088, 480, i % 7);
        if (i % 5 == 4)
            for (uint8_t &v : p)
                v = (uint8_t)std::rand();
        const size_t limit = i % 9 == 8 ? 0 : (size_t)(std::rand() % 200000);
        c.clear();
        for (uint32_t t = 0; t < 68 * 30; t++)
            c.add(p.data(), t);
        const size_t n = c.choose(limit);
        size_t sum = 0;
        for (size_t t = 0; t < c.count(); t++)
            sum += c.bytes(t);
        held = held && n <= limit && sum == n;
        if (i % 5 == 4 && limit > 60000)   /* noise takes all it can */
            used = used && n > limit * 3 / 4;
        last_full = std::max(last_full, n);
    }
    ok("a picture's data never past the limit, whatever the picture before", held);
    ok("and most of the limit used where it bites", used && last_full > 100000);
}

static void test_picture()
{
    char line[160];
    const uint32_t sizes[][2] = {{1088, 480}, {1920, 720}, {68, 34}, {64, 32}, {1084, 478}, {700, 242}};
    for (const auto &s : sizes) {
        const uint32_t w = s[0], h = s[1];
        const Bytes p = map_picture(w, h, 2);
        Bytes want((size_t)w * h * 3);
        for (uint32_t y = 0; y < h; y++)
            for (uint32_t x = 0; x < w; x++)
                atlas_rgb(p.data(), w, h, (x + 0.5) / w, (y + 0.5) / h, &want[((size_t)y * w + x) * 3]);
        size_t most, half;
        const double best = psnr(drawn(code(p, w, h, tile_data_max(w, h), true, &most), w, h), want);
        const double less = psnr(drawn(code(p, w, h, most / 2, true, &half), w, h), want);
        char b[160];
        std::snprintf(b, sizeof b, "%ux%u: %.1f dB in %zu bytes, %.1f dB in %zu", w, h, best, most, less, half);
        ok(b, best > 40 && (w < 100 || less > 36) && best > less);
    }
    /* Two colours of nearly the same luma: the chroma follows it all the way. */
    const uint32_t w = 64, h = 32;
    Bytes route(w * h * 3 / 2);
    for (uint32_t y = 0; y < h; y++)
        for (uint32_t x = 0; x < w; x++)
            route[y * w + x] = (uint8_t)(163 + std::min(2u, x % 8));
    for (uint32_t y = 0; y < h / 2; y++)
        for (uint32_t x = 0; x < w / 2; x++) {
            route[(h + y) * w + x] = x % 4 ? 156 : 150;
            route[(h + y) * w + w / 2 + x] = x % 4 ? 50 : 106;
        }
    size_t taken;
    const Bytes thin = drawn(code(route, w, h, tile_data_max(w, h), true, &taken), w, h);
    int off = 0;
    for (uint32_t y = 0; y < h; y++)
        for (uint32_t x = 0; x < w; x++)
            for (int k = 0; k < 3; k++) {
                uint8_t rgb[3];
                atlas_rgb(route.data(), w, h, (x + 0.5) / w, (y + 0.5) / h, rgb);
                if (x % 8 < 7)   /* the last column blends with the next quarter's first */
                    off = std::max(off, std::abs(rgb[k] - thin[(y * w + x) * 3 + k]));
            }
    std::snprintf(line, sizeof line, "two colours 2 levels of luma apart: at most %d off", off);
    ok(line, off <= 12);
    /* A flat picture takes headers alone, and comes back as it was. */
    Bytes flat(1088 * 720, 90);
    size_t n;
    const Bytes rgb = drawn(code(flat, 1088, 480, 100000, true, &n), 1088, 480);
    uint8_t want[3];
    atlas_rgb(flat.data(), 1088, 480, 0.5, 0.5, want);
    bool same = n == 0;
    for (size_t i = 0; i < rgb.size(); i++)
        same = same && rgb[i] == want[i % 3];
    ok("a flat picture: no data, its colour exact", same);
}

int main()
{
    test_layout();
    test_simd();
    test_limit();
    test_picture();
    std::printf(failures ? "%d FAILED\n" : "all ok\n", failures);
    return failures ? 1 : 0;
}
