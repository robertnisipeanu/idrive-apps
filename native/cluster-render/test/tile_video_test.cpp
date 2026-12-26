/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Robert Nisipeanu */
/* Host test for packed video as tiles (tile_upload.h, video_layer.h) on the
 * fake renderer, what is shown read back through the shader's CPU twin:
 * - over hundreds of writes of any size, some refused part way and some
 *   whose flush fails, no write touches a texel the picture shown is drawn
 *   from, none passes its byte limit, and the tiles shown are each the
 *   newest coded;
 * - a moving map within the budget: no write past the bytes it held, the
 *   rate and the picture;
 * - a refused write, a failed flush and a scene made again;
 * - a map of any size moves again after it came to rest, at the least
 *   budget, and one that waits for bytes sleeps meanwhile;
 * - always_packed: only the tiles that changed go, a still picture's coarse
 *   ones are coded again, then nothing;
 * - levels drawn exact while differences the noise filter drops write
 *   nothing;
 * - the compositor: every size a video may have, several videos in one, and
 *   blocks where tiles are off or their shader refused. */
#include <algorithm>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <vector>

#include "../kit/block_pack.h"
#include "../kit/yuv_atlas.h"
#include "../src/compositor.h"
#include "../src/tile_upload.h"
#include "fake_graph.h"
#include "tile_pictures.h"

using namespace crs;
typedef std::vector<uint8_t> Bytes;

static int failures;
static void ok(const char *name, bool cond)
{
    std::printf("%-4s %s\n", cond ? "ok" : "FAIL", name);
    if (!cond) failures++;
}

static Bytes tiles_rgb(const Bytes &texture, uint32_t w, uint32_t h, unsigned bank)
{
    Bytes rgb((size_t)w * h * 3);
    crk::tiles_to_rgb(texture.data(), w, h, bank, rgb.data());
    return rgb;
}
static Bytes exact_rgb(const Bytes &atlas, uint32_t w, uint32_t h)
{
    Bytes rgb((size_t)w * h * 3);
    crk::atlas_to_rgb(atlas.data(), w, h, rgb.data());
    return rgb;
}

/* ---- the store ----------------------------------------------------------- */

static void test_upload(uint32_t w, uint32_t h)
{
    FakeGraph g;
    const int buf = g.buffer(TexFormat::RGBA8, crk::kTileTexW, crk::tile_tex_h(w, h), Sampling::Nearest);
    TileUpload up(w, h);
    up.reset();
    std::srand((int)w);
    const crk::PixelRect all{0, 0, w, h * 3 / 2};
    const size_t most = crk::tile_data_max(w, h) + up.tiles() * 4;
    Bytes picture = map_picture(w, h, 0), was(picture.size(), 0), shown;
    std::vector<Bytes> frames;
    for (int i = 0; i < 6; i++)
        frames.push_back(map_picture(w, h, i));
    bool untouched = true, limited = true, whole_first = false, newest = true, none_waits = true;
    int wrote = 0, failed = 0;
    for (int i = 0; i < 180; i++) {
        /* a pan, a patch of another picture, or the same again */
        const int kind = std::rand() % 10;
        const Bytes &from = frames[(size_t)std::rand() % frames.size()];
        if (kind < 3) {
            picture = from;
        } else if (kind < 9) {
            const uint32_t pw = 2 + std::rand() % (w / 2) / 2 * 2, ph = 2 + std::rand() % (h / 2) / 2 * 2;
            const uint32_t x = std::rand() % (w - pw) / 2 * 2, y = std::rand() % (h - ph) / 2 * 2;
            crk::copy_rects(picture.data(), from.data(), w, 1,
                            {{x, y, pw, ph}, {x / 2, h + y / 2, pw / 2, ph / 2}, {w / 2 + x / 2, h + y / 2, pw / 2, ph / 2}});
        }
        if (i)
            up.mark({all}, was.data(), picture.data(), 0, 0);
        const size_t limit = std::rand() % 4 ? most : up.least_limit() + (size_t)std::rand() % most;
        if (!up.plan(picture.data(), limit))
            continue;
        limited = limited && up.bytes() <= limit;
        const unsigned bank = up.bank();
        const bool refuse = i && std::rand() % 6 == 0, fail = i && std::rand() % 6 == 0;
        g.write_budget = refuse ? (long)(g.written + (size_t)std::rand() % (up.bytes() + 1)) : -1;
        bool all_in;
        const size_t before = g.written, taken = up.write(&g, buf, &all_in);
        g.write_budget = -1;
        limited = limited && taken == g.written - before && (!all_in || taken == up.bytes());
        /* Whatever reached the texture, the bank shown draws as it did. */
        if (i && !(i % 3))
            untouched = untouched && tiles_rgb(g.pending.buffers[buf].px, w, h, bank) == shown;
        const bool went = all_in && !fail;
        g.fail_flush = !went;
        g.flush(1);
        if (went)
            up.copy_coded(was.data(), picture.data());
        up.commit(went);
        if (!went) {
            failed++;
            continue;
        }
        wrote++;
        shown = tiles_rgb(g.pending.buffers[buf].px, w, h, up.bank());
        whole_first = whole_first || (wrote == 1 && was == picture);
        /* A write codes every tile that was marked: none waits for another. */
        none_waits = none_waits && was == picture;
        if (limit == most && up.coded().size() == up.tiles())
            newest = newest && psnr(shown, exact_rgb(picture, w, h)) > 30;
    }
    char b[160];
    std::snprintf(b, sizeof b, "%ux%u: %d writes, %d refused or not flushed", w, h, wrote, failed);
    ok(b, wrote > 60 && failed > 20 && whole_first);
    ok("  a write leaves what is shown alone, however far it got", untouched);
    ok("  none past its limit, its bytes as counted", limited);
    ok("  every tile that changed goes with the next write", none_waits);
    ok("  and a picture coded whole within its bytes is shown well", newest);
    /* Still, with bytes to spare: coded as well as they get, then nothing. */
    int more = 0;
    while (up.plan(picture.data(), most) && more < 50) {
        bool all_in;
        up.write(&g, buf, &all_in);
        up.commit(all_in);
        more++;
    }
    const double best = psnr(tiles_rgb(g.pending.buffers[buf].px, w, h, up.bank()), exact_rgb(picture, w, h));
    std::snprintf(b, sizeof b, "  still: done after %d more writes, %.1f dB", more, best);
    ok(b, more < 20 && !up.behind() && best > 34);
}

/* ---- the layer ------------------------------------------------------------ */

static const uint32_t W = 1088, H = 480;

struct Play {
    crk::UploadPacer pacer;
    FakeGraph g;
    VideoLayer layer;
    int64_t now = 1000;
    size_t bytes = 0, frames = 0, most = 0;
    bool within = true;

    static VideoParams params(bool always)
    {
        VideoParams p;
        p.always_packed = always;
        p.map_updates = true;
        return p;
    }
    explicit Play(uint64_t rate, bool always = false)
        : pacer(rate, 250), layer(1, 0, 1, pacer, 1, 2, params(always), 1000, Packing::Tiles)
    {
        layer.params.rect = Rect{0, 0, W, H};
    }
    void attach(FakeGraph *to)
    {
        std::string err;
        if (!layer.attach(to, now, &err))
            ok(err.c_str(), false);
        layer.arrange(true, 0);
    }
    /* One tick on graph to; the flush goes unless to fails it. */
    Stage tick(FakeGraph *to)
    {
        now++;
        pacer.ready(now);
        const int64_t held = pacer.allowance();
        const Stage s = layer.stage(now);
        if (s == Stage::Idle)
            return s;
        const bool went = s == Stage::Wrote && to->flush((uint64_t)now);
        if (went && tiles(to)) {
            within = within && (int64_t)layer.staged_bytes() <= held;
            most = std::max(most, layer.staged_bytes());
        }
        bytes += went ? layer.staged_bytes() : 0;
        frames += went && layer.staged_frame();
        layer.committed(went, now);
        return s;
    }
    void run(int ms, FakeGraph *to)
    {
        while (ms-- > 0)
            tick(to);
    }
    static const FakeQuad *drawn(const FakeGraph *from)
    {
        const FakeQuad *q = nullptr;
        for (const auto &kv : from->shown.quads)
            if (kv.second.visible)
                q = &kv.second;
        return q;
    }
    static bool tiles(const FakeGraph *from)
    {
        const FakeQuad *q = drawn(from);
        return q && q->effect == 2;
    }
    static Bytes rgb(const FakeGraph *from)
    {
        const FakeQuad *q = drawn(from);
        if (!q)
            return Bytes((size_t)W * H * 3, 0);
        const Bytes &px = from->shown.buffers.at(q->textures.at("u_image")).px;
        return q->effect == 2 ? tiles_rgb(px, W, H, q->uniforms.at("u_bank")[0] > 0.5f) : exact_rgb(px, W, H);
    }
};

static void test_motion()
{
    std::vector<Bytes> map;
    for (int i = 0; i < 12; i++)
        map.push_back(map_picture(W, H, i));
    for (const uint64_t rate : {5500 * 1024, 3000 * 1024, 2000 * 1024, 300 * 1024}) {
        Play p(rate);
        p.layer.offer(map[0].data(), p.now);
        p.attach(&p.g);
        size_t frames = 0, bytes = 0;
        double worst = 99;
        for (int i = 1; i <= 150; i++) {
            p.layer.offer(map[(size_t)i % 12].data(), p.now);
            p.run(33 + (i % 3 == 0), &p.g);
            if (i == 60)
                frames = p.frames, bytes = p.bytes;
            if (i > 60 && i % 10 == 0 && p.pacer.allowance() > 0 && rate > 1000 * 1024)
                worst = std::min(worst, psnr(Play::rgb(&p.g), exact_rgb(map[(size_t)i % 12], W, H)));
        }
        const double fps = (double)(p.frames - frames) / 3.0, kb = (double)(p.bytes - bytes) / 3.0 / 1024;
        char b[160];
        std::snprintf(b, sizeof b, "a map moving at %u KB/s: %.0f a second, %.0f KB/s, %.1f dB at the least",
                      (unsigned)(rate / 1024), fps, kb, worst);
        ok(b, (rate < 1000 * 1024 ? fps >= 6 : fps >= 29 && worst > 30) && kb <= rate / 1024 * 1.05);
        ok("  tiles drawn, each write within the bytes the budget held", Play::tiles(&p.g) && p.within && p.most > 0);
    }
    /* Still again: the exact atlas comes back. */
    Play p(5500 * 1024);
    p.layer.offer(map[0].data(), p.now);
    p.attach(&p.g);
    for (int i = 1; i < 40; i++) {
        p.layer.offer(map[(size_t)i % 12].data(), p.now);
        p.run(33, &p.g);
    }
    const bool moved = Play::tiles(&p.g);
    p.run(1500, &p.g);
    ok("still again: the exact picture, to the last level", moved && !Play::tiles(&p.g) &&
                                                                 Play::rgb(&p.g) == exact_rgb(map[39 % 12], W, H));
}

/* A picture the budget has too few bytes for waits; it is not taken for one
 * that changed nothing. */
static void test_held()
{
    for (const bool always : {false, true}) {
        Play p(2000 * 1024, always);
        p.layer.offer(map_picture(W, H, 0).data(), p.now);
        p.attach(&p.g);
        for (int i = 1; i < 30; i++) {
            p.layer.offer(map_picture(W, H, i % 5).data(), p.now);
            p.run(33, &p.g);
        }
        /* Another layer spends all but 2000 bytes. */
        p.run(200, &p.g);
        p.layer.offer(map_picture(W, H, 8).data(), p.now);
        p.pacer.ready(p.now);
        p.pacer.spend((uint64_t)(p.pacer.allowance() - 2000));
        const size_t at = p.bytes;
        p.tick(&p.g);
        const bool waits = p.bytes == at;
        const size_t frames = p.frames;
        p.run(100, &p.g);
        const bool went = p.frames == frames + 1;
        p.run(1500, &p.g);
        ok(always ? "always_packed: a picture past what the budget holds waits, then goes"
                  : "a picture past what the budget holds waits, then goes",
           waits && went && psnr(Play::rgb(&p.g), exact_rgb(map_picture(W, H, 8), W, H)) > 40);
    }
}

/* A map comes to rest in steps too small to use up the budget, the exact
 * picture returns, and it moves again; the loop sleeps as wake_in_ms() says.
 * Beside a HUD layer that writes nothing, whose share is on, too. */
static void test_moves_again()
{
    for (const bool hud : {false, true})
        for (const bool always : {false, true}) {
            const uint32_t w = 1920, h = 720;
            crk::UploadPacer pacer(2000 * 1024, 250), share;
            share.share_of(&pacer);
            pacer.set_share(hud ? 50 : 0);
            VideoParams vp = Play::params(always);
            vp.w = w;
            vp.h = h;
            VideoLayer layer(1, 0, 1, pacer, 1, 2, vp, 1000, Packing::Tiles);
            layer.params.rect = Rect{0, 0, w, h};
            FakeGraph g;
            int64_t now = 1000, wake = now;
            size_t frames = 0, stages = 0;
            std::string err;
            std::vector<Bytes> map;
            for (int i = 0; i < 4; i++)
                map.push_back(map_picture(w, h, i));
            auto run = [&](int ms) {
                for (const int64_t end = now + ms; now < end; now++) {
                    if (now < wake)
                        continue;
                    pacer.ready(now);
                    stages++;
                    const Stage s = layer.stage(now);
                    if (s != Stage::Idle) {
                        const bool fresh = layer.staged_frame(), went = s == Stage::Wrote && g.flush((uint64_t)now);
                        layer.committed(went, now);
                        frames += went && fresh;
                    }
                    const int64_t in = pacer.allowance() > 0 ? layer.wake_in_ms(now) : std::max<int64_t>(1, pacer.wait_ms(now));
                    wake = in < 0 ? INT64_MAX : now + in;
                }
            };
            auto offer = [&](const Bytes &f) {
                layer.offer(f.data(), now);
                wake = now;
            };
            offer(map[0]);
            if (!layer.attach(&g, now, &err))
                ok(err.c_str(), false);
            layer.arrange(true, 0);
            run(2000);
            for (int i = 1; i <= 30; i++) {
                offer(map[(size_t)i % 4]);
                run(33);
            }
            Bytes f = map[2];
            for (uint32_t i = 0; i < 12; i++) {   /* the last steps: a small part, the budget full */
                for (uint32_t y = 0; y < 24; y++)
                    std::memset(&f[(300 + y) * w + 400 + i * 4], 40, 24);
                offer(f);
                run(200);
            }
            for (int i = 0; i < 90; i++) {   /* the phone goes on sending the still picture */
                layer.repeat(now);
                wake = now;
                run(33);
            }
            frames = stages = 0;
            for (int i = 0; i < 60; i++) {
                offer(map[(size_t)i % 4]);
                run(33);
            }
            char b[160];
            std::snprintf(b, sizeof b, "%s1920x720 at rest, then moving at 2000 KB/s%s: %zu writes in 2 s, %zu looks",
                          always ? "always_packed: " : "", hud ? " beside a HUD" : "", frames, stages);
            ok(b, frames >= 14 && stages < 60 * 6);
            layer.detach(false);
        }
}

/* always_packed: the parts of a changed tile that differ by no more than the
 * noise filter lets pass go once the picture rests. */
static void test_leftovers()
{
    Play p(5500 * 1024, true);
    Bytes map = map_picture(W, H, 0);
    std::memset(&map[0], 60, (size_t)W * 64);
    p.layer.offer(map.data(), p.now);
    p.attach(&p.g);
    p.run(3000, &p.g);
    for (uint32_t y = 0; y < 64; y++) {
        std::memset(&map[(size_t)y * W], 66, 64);
        if (y < 16)
            std::memset(&map[(size_t)y * W], 120, 16);
    }
    p.layer.offer(map.data(), p.now);
    p.run(3000, &p.g);
    const Bytes got = Play::rgb(&p.g), want = exact_rgb(map, W, H);
    int most = 0;
    for (uint32_t y = 0; y < 60; y++)
        for (uint32_t x = 0; x < 60 * 3; x++)
            most = std::max(most, std::abs(got[(size_t)y * W * 3 + x] - want[(size_t)y * W * 3 + x]));
    ok("always_packed: small differences beside a change settle too", most <= 3);
}

/* Moving, still, and moving again, over pictures the tiles or the atlas held
 * before: each is shown, none taken for another. */
static void test_back_and_forth()
{
    for (const bool always : {false, true}) {
        Play p(4000 * 1024, always);
        std::vector<Bytes> map, want;
        for (int i = 0; i < 3; i++) {
            map.push_back(map_picture(W, H, i * 9));
            want.push_back(exact_rgb(map.back(), W, H));
        }
        p.layer.offer(map[0].data(), p.now);
        p.attach(&p.g);
        p.run(400, &p.g);
        double worst = 99;
        const int order[] = {1, 2, 1, 0, 0, 2, 2, 1, 0, 1, 1, 0, 2, 0, 2, 1};
        for (size_t i = 0; i < 48; i++) {
            const int k = order[i % 16];
            p.layer.offer(map[(size_t)k].data(), p.now);
            p.run(i % 7 == 3 ? 700 : i % 5 == 2 ? 160 : 130, &p.g);   /* some long enough for the exact picture */
            worst = std::min(worst, psnr(Play::rgb(&p.g), want[(size_t)k]));
        }
        char b[160];
        std::snprintf(b, sizeof b, "%smoving, still and back: each picture shown, %.1f dB at the least",
                      always ? "always_packed: " : "", worst);
        ok(b, worst > 34);
    }
}

static void test_failures()
{
    for (const bool always : {false, true}) {
        Play p(3000 * 1024, always);
        p.layer.offer(map_picture(W, H, 0).data(), p.now);
        p.attach(&p.g);
        for (int i = 1; i < 30; i++) {
            p.layer.offer(map_picture(W, H, i % 5).data(), p.now);
            p.run(33, &p.g);
        }
        ok(always ? "always_packed: tiles drawn" : "tiles drawn", Play::tiles(&p.g));
        const Bytes before = Play::rgb(&p.g);
        /* A write refused part way, and the target flushed for something else. */
        p.g.write_budget = 20000;
        p.layer.offer(map_picture(W, H, 7).data(), p.now);
        Stage s = Stage::Idle;
        for (int i = 0; i < 200 && s == Stage::Idle; i++)
            s = p.tick(&p.g);
        p.g.write_budget = -1;
        p.g.flush(5);
        ok("  a write refused part way: the picture before it stays", s == Stage::Failed && Play::rgb(&p.g) == before);
        /* A flush that fails, likewise. */
        p.g.fail_flush = true;
        s = Stage::Idle;
        for (int i = 0; i < 200 && s == Stage::Idle; i++)
            s = p.tick(&p.g);
        p.g.fail_flush = false;
        p.g.flush(6);
        ok("  a flush that fails: so it does", s == Stage::Wrote && Play::rgb(&p.g) == before);
        p.run(200, &p.g);
        const Bytes want = exact_rgb(map_picture(W, H, 7), W, H);
        ok("  then the new one", psnr(Play::rgb(&p.g), want) > 32);
        /* The scene goes and a new one is made. */
        FakeGraph again;
        p.layer.detach(false);
        p.attach(&again);
        p.run(1500, &again);
        ok("  a new scene: the newest picture whole", psnr(Play::rgb(&again), want) > 34);
        p.layer.offer(map_picture(W, H, 9).data(), p.now);
        p.run(300, &again);
        ok("  and the next", psnr(Play::rgb(&again), exact_rgb(map_picture(W, H, 9), W, H)) > 32);
        p.layer.detach(false);
    }
}

static void test_sparse()
{
    Play p(2000 * 1024, true);
    Bytes map = map_picture(W, H, 0);
    p.layer.offer(map.data(), p.now);
    p.attach(&p.g);
    p.run(100, &p.g);
    const double first = psnr(Play::rgb(&p.g), exact_rgb(map, W, H));
    p.run(3000, &p.g);
    const double done = psnr(Play::rgb(&p.g), exact_rgb(map, W, H));
    char b[160];
    std::snprintf(b, sizeof b, "always_packed: still, %.1f dB, then %.1f", first, done);
    ok(b, first > 30 && done > 40 && done >= first);
    size_t at = p.bytes;
    p.run(3000, &p.g);
    ok("  and then nothing goes", p.bytes == at);
    /* A small part moves: only its tiles, wherever the ring has come to. */
    size_t most = 0;
    int writes = 0;
    bool right = true;
    for (int i = 0; i < 400; i++) {
        Bytes f = map;
        for (uint32_t y = 0; y < 24; y++)
            std::memset(&f[(200 + y) * W + 100 + (size_t)i * 2], 40, 24);
        p.layer.offer(f.data(), p.now);
        at = p.bytes;
        p.run(34, &p.g);
        most = std::max(most, p.bytes - at);
        writes += p.bytes != at;
        if (i % 50 == 49)
            right = right && psnr(Play::rgb(&p.g), exact_rgb(f, W, H)) > done - 1;
    }
    std::snprintf(b, sizeof b, "  a 24x24 part moving: %d writes, %zu B at most", writes, most);
    ok(b, writes == 400 && most < 12000);
    ok("  the picture kept", right);
}

static void test_levels()
{
    /* Unlimited: exact writes. */
    Play p(0);
    Bytes map = map_picture(W, H, 3);
    for (size_t i = 0; i < map.size(); i++)
        map[i] = (uint8_t)((map[i] & ~3) | 1);   /* a level a rounding would change, and noise not */
    p.layer.offer(map.data(), p.now);
    p.attach(&p.g);
    p.run(50, &p.g);
    ok("levels are drawn as they came", Play::rgb(&p.g) == exact_rgb(map, W, H));
    const size_t at = p.bytes;
    for (int i = 0; i < 60; i++) {
        Bytes noisy = map;
        for (uint8_t &v : noisy)
            v = (uint8_t)(v - std::rand() % 2);
        p.layer.offer(noisy.data(), p.now);
        p.run(33, &p.g);
    }
    ok("noise within the rounding writes nothing, for 2 s", p.bytes == at);
}

/* ---- the compositor ------------------------------------------------------- */

struct NullPort : Port {
    bool available() const override { return true; }
    void request(const TargetSpec &) override {}
    void release(const TargetSpec &) override {}
    void take_over(const TargetSpec &, uint64_t) override {}
    void refresh_slots() override {}
};

struct Rig {
    NullPort port;
    FakeGpu gpu;
    SlotManager slots{&port, nullptr};
    std::unique_ptr<Compositor> comp;
    int64_t now = 50000;
    Rig(bool tiles, const char *reject, uint32_t videos = 2)
    {
        TargetSpec s;
        s.name = "panel";
        s.slot = 0x203;
        s.scene_id = 0x01000400;
        s.width = 1920;
        s.height = 720;
        slots.add(s);
        GovernorConfig gc;
        gc.max_bps = 3000 * 1024;
        gc.floor_bps = 2000 * 1024;
        CompositorLimits lim;
        lim.videos = videos;
        gpu.reject = reject;
        comp.reset(new Compositor(&gpu, &slots, gc, 250, lim));
        slots.set_scenes(comp.get());
        comp->set_video_tiles(tiles);
        std::string err;
        if (!comp->init(&err))
            ok(err.c_str(), false);
    }
    void run(int ms)
    {
        while (ms-- > 0) {
            now++;
            comp->arrange(now);
            slots.tick(now);
            comp->render(now);
        }
    }
    uint32_t video(uint32_t w, uint32_t h, int32_t x, int32_t y)
    {
        VideoParams vp;
        vp.w = w;
        vp.h = h;
        vp.map_updates = true;
        LayerParams lp;
        lp.rect = Rect{x, y, w, h};
        std::string err;
        const uint32_t id = comp->add_video(1, 0, lp, vp, now, &err);
        if (!id)
            ok(err.c_str(), false);
        return id;
    }
    void offer(uint32_t id, const Bytes &atlas)
    {
        static_cast<VideoLayer *>(comp->layer(1, id))->offer(atlas.data(), now);
    }
};

static void test_compositor()
{
    const uint32_t sizes[][2] = {{64, 32}, {68, 34}, {640, 358}, {1088, 480}, {1920, 720}};
    for (const auto &s : sizes)
        for (int mode = 0; mode < 3; mode++) {   /* tiles, their shader refused, off */
            Rig r(mode != 2, mode == 1 ? "tile_rgb" : "");
            const uint32_t id = r.video(s[0], s[1], 0, 0);
            if (!id)
                continue;
            const std::vector<Bytes> map{map_picture(s[0], s[1], 0), map_picture(s[0], s[1], 1), map_picture(s[0], s[1], 2)};
            /* a first exact 1920x720 frame takes 0.7 s of the budget */
            for (int i = 0; i < 27; i++) {
                r.offer(id, map[(size_t)i % 3]);
                r.run(33);
            }
            r.run(120);
            FakeGraph *g = r.gpu.live["panel"];
            bool tiles = false, drawn = false;
            double db = 0;
            for (const auto &kv : g->shown.quads) {
                if (!kv.second.visible)
                    continue;
                drawn = true;
                const Bytes &px = g->shown.buffers.at(kv.second.textures.at("u_image")).px;
                tiles = kv.second.uniforms.count("u_bank") != 0;
                if (tiles)
                    db = psnr(tiles_rgb(px, s[0], s[1], kv.second.uniforms.at("u_bank")[0] > 0.5f),
                              exact_rgb(map[2], s[0], s[1]));
            }
            char b[160];
            std::snprintf(b, sizeof b, "%ux%u, %s: %s", s[0], s[1],
                          mode == 0 ? "tiles" : mode == 1 ? "their shader refused" : "off",
                          tiles ? "drawn as tiles" : "drawn exact or as blocks");
            /* A small video's exact frames fit the budget. */
            ok(b, drawn && (mode ? !tiles : tiles ? db > 28 : s[0] < 1000));
        }
    {   /* what fits as blocks fits as tiles: a panel and two maps */
        bool fits[2];
        for (const bool tiles : {false, true}) {
            Rig r(tiles, "", 8);
            VideoParams vp;
            LayerParams lp;
            std::string err;
            uint32_t made = 0;
            for (const uint32_t w : {1088u, 1088u, 1920u}) {
                vp.w = w;
                vp.h = w == 1920 ? 720 : 480;
                lp.rect = Rect{0, 0, vp.w, vp.h};
                vp.map_updates = !made;
                made += r.comp->add_video(1, 0, lp, vp, r.now, &err) != 0;
            }
            fits[tiles] = made == 3;
        }
        ok("three large videos fit the service's memory as tiles as they do as blocks", fits[0] && fits[1]);
    }
    {   /* a map that waits for bytes to look fair, the loop asleep meanwhile */
        Rig r(true, "", 1);
        const uint32_t id = r.video(1920, 720, 0, 0);
        std::vector<Bytes> map;
        for (int i = 0; i < 4; i++)
            map.push_back(map_picture(1920, 720, i));
        int looks = 0;
        for (int i = 0; i < 90; i++) {
            r.offer(id, map[(size_t)i % 4]);
            for (int64_t end = r.now + 33, in; r.now < end; r.now += std::min(in < 1 ? end - r.now : in, end - r.now)) {
                r.comp->arrange(r.now);
                r.slots.tick(r.now);
                r.comp->render(r.now);
                looks += i >= 30;
                in = r.comp->wake_in_ms(r.now);
            }
        }
        char b[160];
        const uint64_t frames = static_cast<VideoLayer *>(r.comp->layer(1, id))->write_stats().frames;
        std::snprintf(b, sizeof b, "1920x720 moving at 3000 KB/s: %llu frames in 3 s, the loop runs %d times in 2 s",
                      (unsigned long long)frames, looks);
        ok(b, frames >= 40 && looks < 400);
    }
    /* Two videos in one, moving. */
    Rig r(true, "", 1);
    const uint32_t a = r.video(1088, 480, 0, 0), c = r.video(640, 400, 1100, 100);
    std::vector<Bytes> one, two;
    for (int i = 0; i < 4; i++) {
        one.push_back(map_picture(1088, 480, i));
        two.push_back(map_picture(640, 400, 30 + i));
    }
    for (int i = 0; i < 24; i++) {
        r.offer(a, one[(size_t)i % 4]);
        r.offer(c, two[(size_t)i % 4]);
        r.run(33);
    }
    r.run(130);
    FakeGraph *g = r.gpu.live["panel"];
    int parts = 0;
    for (const auto &kv : g->shown.quads) {
        const FakeQuad &q = kv.second;
        if (!q.visible || !q.uniforms.count("u_bank"))
            continue;
        const std::vector<float> &size = q.uniforms.at("u_size"), &view = q.uniforms.at("u_view");
        const uint32_t cw = (uint32_t)size[0], ch = (uint32_t)size[1], w = (uint32_t)view[2], h = (uint32_t)view[3];
        const Bytes canvas = tiles_rgb(g->shown.buffers.at(q.textures.at("u_image")).px, cw, ch, q.uniforms.at("u_bank")[0] > 0.5f);
        const Bytes want = exact_rgb(w == 1088 ? one[3] : two[3], w, h);
        Bytes part((size_t)w * h * 3);
        for (uint32_t y = 0; y < h; y++)
            std::memcpy(&part[(size_t)y * w * 3], &canvas[(((size_t)view[1] + y) * cw + (size_t)view[0]) * 3], (size_t)w * 3);
        const double db = psnr(part, want);
        std::printf("     %ux%u: %.1f dB\n", w, h, db);
        parts += db > 28;
    }
    ok("two videos in one canvas: tiles, each its own part", parts == 2);
}

/* store, motion, pictures or compositor: that part alone; none: all. */
int main(int argc, char **argv)
{
    const std::string part = argc > 1 ? argv[1] : "";
    auto runs = [&](const char *name) { return part.empty() || part == name; };
    if (runs("store")) {
        test_upload(1088, 480);
        test_upload(68, 34);
        test_upload(1084, 478);
    }
    if (runs("motion"))
        test_motion();
    if (runs("pictures")) {
        test_held();
        test_moves_again();
        test_leftovers();
        test_back_and_forth();
        test_failures();
        test_sparse();
        test_levels();
    }
    if (runs("compositor"))
        test_compositor();
    std::printf(failures ? "%d FAILED\n" : "all ok\n", failures);
    return failures ? 1 : 0;
}
