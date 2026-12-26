/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Robert Nisipeanu */
#include "video_layer.h"

#include <algorithm>

#include <cstdio>
#include <cstring>

#include "block_pack.h"
#include "yuv_atlas.h"

namespace crs {

using crk::PixelRect;
using crk::UploadPlan;

/* An edge quad (VideoEdge): rgb_at(x) is the picture's colour at x on row
 * u_edge.x (a pixel centre), as its own shader draws it; d, the distance
 * past the rect, runs from u_edge.y at the quad's top to u_edge.z at its
 * bottom (negative: inside, where the picture fades into the edge over
 * u_edge.w px); u_look is dim and the blur's sigma in the frame's pixels:
 * nine taps sigma / 2 apart. The two differ in rgb_at only. */

/* yuv_atlas.cpp's colour at a point of the row */
const char *const kEdgeAtlasFragmentShader = R"(#version 100
precision highp float;
uniform sampler2D u_image;
uniform vec2 u_size;
uniform vec4 u_edge;
uniform vec2 u_look;
uniform float u_opacity;
varying vec2 v_uv;
vec3 rgb_at(float px, float inv_x, float ly_uv, float cy_uv, float xmax, float cmax) {
    float lx = clamp(px, 0.5, xmax);
    float cx = clamp(lx * 0.5 + 0.25, 0.5, cmax) * inv_x;
    float y = texture2D(u_image, vec2(lx * inv_x, ly_uv)).r;
    float u = texture2D(u_image, vec2(cx, cy_uv)).r - 128.0 / 255.0;
    float v = texture2D(u_image, vec2(0.5 + cx, cy_uv)).r - 128.0 / 255.0;
    return clamp(vec3(y + 1.402 * v, y - 0.344136 * u - 0.714136 * v, y + 1.772 * u), 0.0, 1.0);
}
void main() {
    float d = mix(u_edge.y, u_edge.z, v_uv.y);
    float x = v_uv.x * u_size.x;
    float s = u_look.y;
    vec2 inv = 1.0 / vec2(u_size.x, u_size.y * 1.5);
    float ly_uv = u_edge.x * inv.y;
    float cy_uv = (u_size.y + clamp(u_edge.x * 0.5, 0.5, u_size.y * 0.5 - 0.5)) * inv.y;
    float xmax = u_size.x - 0.5;
    float cmax = u_size.x * 0.5 - 0.5;
    vec3 c;
    if (s <= 0.0) {
        c = rgb_at(x, inv.x, ly_uv, cy_uv, xmax, cmax);
    } else {
        c = 0.20416369 * rgb_at(x, inv.x, ly_uv, cy_uv, xmax, cmax)
          + 0.18017382 * (rgb_at(x - 0.5 * s, inv.x, ly_uv, cy_uv, xmax, cmax) + rgb_at(x + 0.5 * s, inv.x, ly_uv, cy_uv, xmax, cmax))
          + 0.12383154 * (rgb_at(x - 1.0 * s, inv.x, ly_uv, cy_uv, xmax, cmax) + rgb_at(x + 1.0 * s, inv.x, ly_uv, cy_uv, xmax, cmax))
          + 0.06628225 * (rgb_at(x - 1.5 * s, inv.x, ly_uv, cy_uv, xmax, cmax) + rgb_at(x + 1.5 * s, inv.x, ly_uv, cy_uv, xmax, cmax))
          + 0.02763055 * (rgb_at(x - 2.0 * s, inv.x, ly_uv, cy_uv, xmax, cmax) + rgb_at(x + 2.0 * s, inv.x, ly_uv, cy_uv, xmax, cmax));
    }
    float dim = u_look.x > 0.0 ? max(0.25, 1.0 - max(d, 0.0) / u_look.x) : 1.0;
    float a = d >= 0.0 ? 1.0 : clamp(1.0 + d / max(u_edge.w, 1.0), 0.0, 1.0);
    gl_FragColor = vec4(c * dim, a * u_opacity);
})";

/* block_pack.cpp's colour at a point of the row */
std::string edge_block_shader(bool indexed)
{
    return std::string(R"(#version 100
precision highp float;
uniform sampler2D u_image;
uniform vec2 u_size;
uniform vec4 u_edge;
uniform vec2 u_look;
uniform float u_opacity;
varying vec2 v_uv;
float byte_of(float s) { return floor(s * 255.0 + 0.5); }
vec3 rgb565(float lo, float hi) {
    float r = floor(hi * 0.125);
    float g_hi = hi - r * 8.0;
    float g_lo = floor(lo * 0.03125);
    float b = lo - g_lo * 32.0;
    float g = g_hi * 8.0 + g_lo;
    return vec3(r * (1.0 / 31.0), g * (1.0 / 63.0), b * (1.0 / 31.0));
}
)") + (indexed ? crk::kMapLookup : "vec2 map_block(vec2 b) { return b; }") + R"(
vec3 rgb_at(float px, float inv_tx, float by, float qy, float xmax) {
    float x = clamp(floor(px), 0.0, xmax);
    float blkx = floor(x * 0.25);
    float qx = x - blkx * 4.0;
    vec2 block = map_block(vec2(blkx, by));
    blkx = block.x;
    float ty = (block.y + 0.5) * 4.0 / u_size.y;
    vec4 e = texture2D(u_image, vec2((blkx * 2.0 + 0.5) * inv_tx, ty));
    vec4 s = texture2D(u_image, vec2((blkx * 2.0 + 1.5) * inv_tx, ty));
    vec3 c0 = rgb565(byte_of(e.r), byte_of(e.g));
    vec3 c1 = rgb565(byte_of(e.b), byte_of(e.a));
    float row = byte_of(qy < 1.0 ? s.r : qy < 2.0 ? s.g : qy < 3.0 ? s.b : s.a);
    float mul = qx < 1.0 ? 1.0 : qx < 2.0 ? 0.25 : qx < 3.0 ? 0.0625 : 0.015625;
    float shifted = floor(row * mul);
    float sel = shifted - floor(shifted * 0.25) * 4.0;
    float w = sel < 0.5 ? 0.0 : sel < 1.5 ? 1.0 : sel < 2.5 ? (1.0 / 3.0) : (2.0 / 3.0);
    return mix(c0, c1, w);
}
void main() {
    float d = mix(u_edge.y, u_edge.z, v_uv.y);
    float x = v_uv.x * u_size.x;
    float s = u_look.y;
    float py = clamp(floor(u_edge.x), 0.0, u_size.y - 1.0);
    float blky = floor(py * 0.25);
    float qy = py - blky * 4.0;
    vec2 inv_tex = vec2(2.0, 4.0) / u_size;
    float ty = blky;
    float xmax = u_size.x - 1.0;
    vec3 c;
    if (s <= 0.0) {
        c = rgb_at(x, inv_tex.x, ty, qy, xmax);
    } else {
        c = 0.20416369 * rgb_at(x, inv_tex.x, ty, qy, xmax)
          + 0.18017382 * (rgb_at(x - 0.5 * s, inv_tex.x, ty, qy, xmax) + rgb_at(x + 0.5 * s, inv_tex.x, ty, qy, xmax))
          + 0.12383154 * (rgb_at(x - 1.0 * s, inv_tex.x, ty, qy, xmax) + rgb_at(x + 1.0 * s, inv_tex.x, ty, qy, xmax))
          + 0.06628225 * (rgb_at(x - 1.5 * s, inv_tex.x, ty, qy, xmax) + rgb_at(x + 1.5 * s, inv_tex.x, ty, qy, xmax))
          + 0.02763055 * (rgb_at(x - 2.0 * s, inv_tex.x, ty, qy, xmax) + rgb_at(x + 2.0 * s, inv_tex.x, ty, qy, xmax));
    }
    float dim = u_look.x > 0.0 ? max(0.25, 1.0 - max(d, 0.0) / u_look.x) : 1.0;
    float a = d >= 0.0 ? 1.0 : clamp(1.0 + d / max(u_edge.w, 1.0), 0.0, 1.0);
    gl_FragColor = vec4(c * dim, a * u_opacity);
})";
}

/* video_tiles.cpp's colour at a point of the row */
std::string edge_tile_shader()
{
    return std::string(crk::kTileShaderLibrary) + R"(uniform vec4 u_edge;
uniform vec2 u_look;
uniform float u_opacity;
in vec2 v_uv;
out vec4 o_color;
vec3 rgb_at(float px) {
    return tile_rgb(ivec2(clamp(floor(vec2(px, u_edge.x)), vec2(0.0), u_size - 1.0)));
}
void main() {
    float d = mix(u_edge.y, u_edge.z, v_uv.y);
    float x = v_uv.x * u_size.x;
    float s = u_look.y;
    vec3 c;
    if (s <= 0.0) {
        c = rgb_at(x);
    } else {
        c = 0.20416369 * rgb_at(x)
          + 0.18017382 * (rgb_at(x - 0.5 * s) + rgb_at(x + 0.5 * s))
          + 0.12383154 * (rgb_at(x - 1.0 * s) + rgb_at(x + 1.0 * s))
          + 0.06628225 * (rgb_at(x - 1.5 * s) + rgb_at(x + 1.5 * s))
          + 0.02763055 * (rgb_at(x - 2.0 * s) + rgb_at(x + 2.0 * s));
    }
    float dim = u_look.x > 0.0 ? max(0.25, 1.0 - max(d, 0.0) / u_look.x) : 1.0;
    float a = d >= 0.0 ? 1.0 : clamp(1.0 + d / max(u_edge.w, 1.0), 0.0, 1.0);
    o_color = vec4(c * dim, a * u_opacity);
})";
}

VideoLayer::VideoLayer(uint32_t id, int target, uint64_t seq, crk::UploadPacer &pacer, int atlas_effect,
                       int block_effect, const VideoParams &p, int64_t now_ms, Packing packing)
    : Layer(id, target, seq, pacer), p_(p), atlas_effect_(atlas_effect), block_effect_(block_effect), packing_(packing),
      atlas_bytes_((size_t)p.w * crk::atlas_height(p.h)), atlas_h_(crk::atlas_height(p.h)),
      planner_(p.w, crk::atlas_height(p.h), 1, crk::kTileSize, crk::kTileSize, p.dirty_threshold, p.dirty_settle_ms),
      motion_(p.w, crk::atlas_height(p.h), 1, crk::kTileSize, crk::kTileSize, p.dirty_threshold, 0)
{
    if (p_.h % 4 && packing != Packing::Tiles)
        p_.pan_blocks = false;
    if (!p_.pan_blocks)
        p_.always_packed = false;
    if (p_.pan_blocks && packing_ == Packing::Tiles)
        tiles_.reset(new TileUpload(p_.w, p_.h));
    planner_.round(loose_bits());
    if (p_.always_packed && !tiles_)
        packed_.resize(crk::block_bytes(p_.w, p_.h));
    clock_.configure(p_.fps);
    clock_.reset(now_ms);
}

void VideoLayer::cap_fps(uint32_t cap, int64_t now_ms)
{
    const uint32_t fps = cap && (p_.fps == 0 || p_.fps > cap) ? cap : p_.fps;
    if (fps != clock_.fps())
        clock_.retime(fps, now_ms);
}

const char *VideoLayer::size_error(uint32_t w, uint32_t h)
{
    if (w < 64 || h < 32)
        return "video smaller than 64x32";
    if (w > 1920 || h > 720)
        return "video larger than 1920x720";
    if (w % 4 || h % 2)
        return "video width must be a multiple of 4 and its height even";
    return nullptr;
}

void VideoLayer::release_slot()
{
    if (slot_) {
        __atomic_store_n(slot_.get(), 0u, __ATOMIC_RELEASE);
        slot_.reset();
        shared_frame_ = nullptr;
    }
}

void VideoLayer::take_slot()
{
    if (slot_) {
        const StageTimes::Mark m = step_start();
        front_.resize(atlas_bytes_);
        crk::round_levels(front_.data(), shared_frame_, atlas_bytes_, tiles_ ? 0 : p_.level_bits);
        step_end(Step::Take, m);
        release_slot();
    }
}

void VideoLayer::offer(const uint8_t *atlas, int64_t now_ms, std::shared_ptr<uint32_t> slot)
{
    if (front_pending_)
        superseded_++;
    if (slot_.get() != slot.get())
        release_slot();
    if (packed_front_) {
        block_src_.swap(front_);
        packed_front_ = false;
    }
    repeated_ = front_stale_ = false;
    if (slot) {
        slot_ = std::move(slot);
        shared_frame_ = atlas;
    } else {
        const StageTimes::Mark m = step_start();
        front_.resize(atlas_bytes_);
        crk::round_levels(front_.data(), atlas, atlas_bytes_, tiles_ ? 0 : p_.level_bits);
        step_end(Step::Take, m);
    }
    front_pending_ = true;
    tiles_due_ms_ = -1;
    front_ms_ = last_frame_ms_ = picture_ms_ = now_ms;
    have_ = true;
}

void VideoLayer::on_screen_again(int64_t now_ms)
{
    if (p_.fresh_ms > 0 && front_pending_ && !repeated_ && !source_ && (shown_ms_ >= 0 || wrote_) &&
        picture_ms_ < now_ms) {
        hold_from_ms_ = picture_ms_;
        hold_until_ms_ = now_ms + p_.fresh_ms;
    }
}

void VideoLayer::repeat(int64_t now_ms)
{
    if (!have_)
        return;
    if (front_stale_) {
        front_ = shown_;   /* once after each whole write */
        front_stale_ = false;
    }
    if (front_pending_)
        superseded_++;
    else
        repeated_ = true;
    front_pending_ = true;
    front_ms_ = last_frame_ms_ = now_ms;
}

void VideoLayer::to_source()
{
    take_slot();
    source_ = true;
    /* The newest frame into front_, as attach() finds it. */
    if (!front_pending_ && !planner_.quiet() && !held_n_ && shown_.size() == atlas_bytes_ &&
        !(tiles_ && p_.always_packed)) {
        front_.swap(shown_);
        front_ms_ = shown_ms_;
    }
    repeated_ = front_stale_ = false;
    front_pending_ = false;
}

void VideoLayer::direct()
{
    source_ = false;
    repeated_ = false;
    front_pending_ = front_.size() == atlas_bytes_ && front_ms_ >= 0;
}

uint8_t *VideoLayer::taken()
{
    if (shown_.size() != atlas_bytes_)
        shown_.assign(atlas_bytes_, 0);
    return shown_.data();
}

uint8_t *VideoLayer::canvas()
{
    if (front_.size() != atlas_bytes_) {
        front_.assign(atlas_bytes_, 128);   /* black: Y 0, U and V neutral */
        std::fill(front_.begin(), front_.begin() + (size_t)p_.w * p_.h, 0);
    } else if (front_stale_) {
        front_ = shown_;   /* once after each whole write */
    }
    front_stale_ = false;
    return front_.data();
}

void VideoLayer::canvas_changed(int64_t now_ms)
{
    if (front_pending_)
        superseded_++;
    repeated_ = front_stale_ = false;
    front_pending_ = true;
    tiles_due_ms_ = -1;
    front_ms_ = last_frame_ms_ = picture_ms_ = now_ms;
    have_ = true;
}

bool VideoLayer::due(int64_t now_ms)
{
    const bool uncover = uncovering();
    return ((clock_.due(now_ms) && pacer_.ready(now_ms) && !tile_wait_ms(now_ms)) || parked_ || uncover) &&
           (pacer_.ready(now_ms) || (force_ && uncover));
}

void VideoLayer::hide(const uint8_t *tiles)
{
    hiding_ = false;
    shown_drawn_ = g_ && drawn_;
    if (!tiles || no_hide_ || p_.always_packed)   /* the packed quad hides nothing */
        return;
    hidden_.assign(tiles, tiles + planner_.tiles());
    hiding_ = std::find(hidden_.begin(), hidden_.end(), 1) != hidden_.end();
}

void VideoLayer::occluded(const Coverage &cov, const Shown &s)
{
    shown_drawn_ = g_ && s.drawn;
    if (!shown_drawn_ || cov.empty() || s.turned || no_hide_ || p_.always_packed) {
        hiding_ = false;
        return;
    }
    hiding_ = hidden_tiles(cov, p_.w, p_.h, s.rect, &hidden_);
}

void VideoLayer::occlude(Coverage *cov, const Shown &s)
{
    /* Drawn at u_opacity, 0 until its first frame is written. */
    if (g_ && s.drawn && opaque_ && s.opacity * s.fade >= 1.0f && !s.turned)
        cov->add(box_of(s.rect));
}

bool VideoLayer::uncovering() const
{
    if (!held_n_ || !g_ || !shown_drawn_ || blocks_shown_)
        return false;
    if (!hiding_)
        return true;
    for (size_t i = 0; i < held_.size(); i++)
        if (held_[i] && !hidden_[i])
            return true;
    return false;
}

bool VideoLayer::held_differ()
{
    const uint32_t T = crk::kTileSize, cols = (p_.w + T - 1) / T;
    bool any = false;
    for (size_t i = 0; i < held_.size(); i++) {
        if (!held_[i] || (hiding_ && hidden_[i]))
            continue;
        const uint32_t x0 = (uint32_t)(i % cols) * T, y0 = (uint32_t)(i / cols) * T;
        const uint32_t w = std::min(T, p_.w - x0), h = std::min(T, atlas_h_ - y0);
        bool differs = false;
        for (uint32_t y = y0; y < y0 + h && !differs; y++) {
            const size_t off = (size_t)y * p_.w + x0;
            differs = crk::max_abs_diff(&front_[off], &shown_[off], w, loose_bits()) > p_.dirty_threshold;
        }
        if (differs) {
            any = true;
        } else {
            held_[i] = 0;
            held_n_--;
        }
    }
    return any;
}

void VideoLayer::planned_hidden(bool whole)
{
    if (!held_n_ && !hiding_)
        return;
    held_n_ = 0;
    if (whole || !hiding_) {
        std::fill(held_.begin(), held_.end(), 0);
        return;
    }
    for (size_t i = 0; i < held_.size(); i++) {
        held_[i] = hidden_[i] ? held_plan_[i] : 0;
        held_n_ += held_[i];
    }
}

bool VideoLayer::ready(int64_t now_ms) const
{
    return have_ && now_ms - last_frame_ms_ <= p_.stall_ms;
}

bool VideoLayer::attach(Graph *g, int64_t now_ms, std::string *err)
{
    take_slot();
    g_ = g;
    /* The scene starts from the newest frame: one not yet written, the
     * newest partly written (quiet or held tiles), or what the last scene's
     * buffer held. The first stage() writes it whole, checked like any other
     * write; a layer whose frames have stopped is not ready, so not drawn. */
    if (!front_pending_ && !planner_.quiet() && !held_n_ && shown_.size() == atlas_bytes_ &&
        !(tiles_ && p_.always_packed)) {
        front_.swap(shown_);
        front_ms_ = shown_ms_;
    }
    repeated_ = front_stale_ = false;
    front_pending_ = front_.size() == atlas_bytes_ && front_ms_ >= 0;
    shown_.assign(atlas_bytes_, 0);
    wrote_ = wrote_ || shown_ms_ >= 0;
    shown_ms_ = -1;
    planner_.reset();
    held_.assign(planner_.tiles(), 0);
    held_n_ = 0;
    hiding_ = shown_drawn_ = false;
    buffer_stale_ = true;
    opaque_ = false;
    blocks_shown_ = parked_ = false;
    first_ = true;
    refine_due_ms_ = -1;
    drawn_ = false;

    bool good = true;
    if (!p_.always_packed) {
        atlas_buf_ = g->buffer(TexFormat::R8, p_.w, atlas_h_, Sampling::Bilinear);
        good = atlas_buf_ && make_atlas_quads(g);
    } else {
        good = make_block_buffers(g) && make_block_quads(g);
    }
    if (!good) {
        *err = p_.always_packed ? "video buffers, samplers or quads refused" : "video buffer, sampler or quad refused";
        detach(true);
        return false;
    }
    make_edge_quads();
    clock_.reset(now_ms);
    return true;
}

bool VideoLayer::make_block_buffers(Graph *g)
{
    block_bank_ = 0;
    if (tiles_) {
        tiles_->reset();
        tiles_ms_ = tiles_due_ms_ = -1;
        leftover_ = false;
        block_buf_[0] = g->buffer(TexFormat::RGBA8, crk::kTileTexW, crk::tile_tex_h(p_.w, p_.h), Sampling::Nearest);
        return block_buf_[0] != 0;
    }
    for (int k = 0; k < (p_.always_packed ? 1 : 2); k++)
        if (!(block_buf_[k] = g->buffer(TexFormat::RGBA8, crk::block_texels_w(p_.w), crk::block_texels_h(p_.h),
                                        Sampling::Nearest)))
            return false;
    return true;
}

bool VideoLayer::ensure_block_resources()
{
    if (!tiles_)
        packed_.resize(crk::block_bytes(p_.w, p_.h));
    if (block_buf_[0])
        return true;
    if (!make_block_buffers(g_) || !make_block_quads(g_)) {
        if (block_quad_) {
            g_->drop_quad(block_quad_);
            block_quad_ = 0;
        }
        for (int k = 0; k < 2; k++)
            if (block_buf_[k]) {
                g_->drop_buffer(block_buf_[k]);
                block_buf_[k] = 0;
            }
        return false;
    }
    if (edge_.on()) {
        drop_edge_quads();
        make_edge_quads();
    }
    set_opacity();
    return true;
}

bool VideoLayer::make_atlas_quads(Graph *g)
{
    const float size[2] = {(float)p_.w, (float)p_.h}, zero = 0.0f;
    atlas_quad_ = g->quad(atlas_effect_, drawn_params().rect);
    return atlas_quad_ && g->turn(atlas_quad_, drawn_params().turn()) && g->texture(atlas_quad_, "u_image", atlas_buf_) &&
           g->uniform(atlas_quad_, "u_size", size, 2) && g->uniform(atlas_quad_, "u_opacity", &zero, 1) &&
           g->show(atlas_quad_, false) && g->order(atlas_quad_, order_);
}

bool VideoLayer::make_block_quads(Graph *g)
{
    const float size[2] = {(float)p_.w, (float)p_.h}, zero = 0.0f;
    block_quad_ = g->quad(block_effect_, drawn_params().rect);
    return block_quad_ && g->turn(block_quad_, drawn_params().turn()) && draw_bank(g, block_quad_, shown_bank()) &&
           g->uniform(block_quad_, "u_size", size, 2) && g->uniform(block_quad_, "u_opacity", &zero, 1) &&
           g->show(block_quad_, false) && g->order(block_quad_, order_ + 1);
}

void VideoLayer::drop_quads()
{
    if (atlas_quad_) g_->drop_quad(atlas_quad_);
    if (block_quad_) g_->drop_quad(block_quad_);
    drop_edge_quads();
}

bool VideoLayer::set_edge(const VideoEdge &e, int atlas_effect, int block_effect)
{
    if (e == edge_ && (!e.on() || (atlas_effect == edge_fx_[0] && block_effect == edge_fx_[1])))
        return false;
    edge_ = e;
    edge_fx_[0] = atlas_effect;
    edge_fx_[1] = block_effect;
    if (g_) {
        drop_edge_quads();
        make_edge_quads();
    }
    return true;
}

/* Over the picture (its order + 2), each sampling what its kind's quad
 * does, shown and faded as that is; a kind or side the renderer refuses is
 * not drawn. */
void VideoLayer::make_edge_quads()
{
    if (!g_ || !edge_.on())
        return;
    const Rect r = edge_at_ = drawn_params().rect;
    const float size[2] = {(float)p_.w, (float)p_.h}, zero = 0.0f;
    const float look[2] = {(float)edge_.dim, r.w ? (float)edge_.blur * p_.w / r.w : 0.0f};
    const uint32_t in = std::min(kEdgeInset, p_.h - 1);
    for (int k = p_.always_packed ? 1 : 0; k < (p_.pan_blocks && block_buf_[0] ? 2 : 1); k++)
        for (int side = 0; side < 2; side++) {
            const uint32_t past = side ? edge_.bottom : edge_.top;
            if (!past || !edge_fx_[k])
                continue;
            const Rect er = side ? Rect{r.x, r.y + (int32_t)(r.h - edge_.fade), r.w, edge_.fade + past}
                                 : Rect{r.x, r.y - (int32_t)past, r.w, past + edge_.fade};
            const float e[4] = {(float)(side ? p_.h - 1 - in : in) + 0.5f, side ? -(float)edge_.fade : (float)past,
                                side ? (float)past : -(float)edge_.fade, (float)edge_.fade};
            int &q = edge_quad_[k][side];
            q = g_->quad(edge_fx_[k], er);
            if (q && !((k ? draw_bank(g_, q, shown_bank()) : g_->texture(q, "u_image", atlas_buf_)) &&
                       g_->uniform(q, "u_size", size, 2) && g_->uniform(q, "u_edge", e, 4) &&
                       g_->uniform(q, "u_look", look, 2) && g_->uniform(q, "u_opacity", &zero, 1) &&
                       g_->order(q, order_ + 2))) {
                g_->drop_quad(q);
                q = 0;
            }
        }
    show_quads(blocks_shown_);
    set_opacity();
}

void VideoLayer::drop_edge_quads()
{
    for (auto &kind : edge_quad_)
        for (int &q : kind) {
            if (q && g_)
                g_->drop_quad(q);
            q = 0;
        }
}

void VideoLayer::drop_objects()
{
    if (!g_)
        return;
    drop_quads();
    if (atlas_buf_) g_->drop_buffer(atlas_buf_);
    for (int k = 0; k < 2; k++)
        if (block_buf_[k]) g_->drop_buffer(block_buf_[k]);
}

void VideoLayer::detach(bool drop)
{
    if (drop)
        drop_objects();
    /* A frame the packed quad showed never reached the atlas: the next scene
     * starts from it. With always_packed shown_ is what the packed quad
     * shows, taken as the atlas's would be (attach, to_source). */
    if (blocks_shown_ && !p_.always_packed)
        front_pending_ = true;
    packed_front_ = false;
    map_.reset();
    refined_rows_ = 0;
    spacing_due_ms_ = -1;
    g_ = nullptr;
    hiding_ = shown_drawn_ = forced_write_ = false;
    atlas_buf_ = atlas_quad_ = block_quad_ = 0;
    edge_quad_[0][0] = edge_quad_[0][1] = edge_quad_[1][0] = edge_quad_[1][1] = 0;
    block_buf_[0] = block_buf_[1] = 0;
    blocks_shown_ = parked_ = false;
    drawn_ = false;
    refine_due_ms_ = -1;
    staged_ = Staged();
}

void VideoLayer::show_blocks(bool on)
{
    blocks_shown_ = on;
    if (!g_)
        return;
    show_quads(on);
}

void VideoLayer::show_quads(bool blocks)
{
    if (atlas_quad_)
        g_->show(atlas_quad_, drawn_ && !blocks);
    if (block_quad_)
        g_->show(block_quad_, drawn_ && blocks);
    for (int side = 0; side < 2; side++)
        for (int k = 0; k < 2; k++)
            if (edge_quad_[k][side])
                g_->show(edge_quad_[k][side], drawn_ && blocks == (k == 1));
}

bool VideoLayer::draw_bank(Graph *g, int quad, unsigned bank)
{
    const float on = tiles_ ? (float)bank : map_.indexed(bank) ? 1.f : 0.f;
    return g->texture(quad, "u_image", block_buf_[tiles_ ? 0 : bank]) &&
           (packing_ == Packing::Blocks || g->uniform(quad, tiles_ ? "u_bank" : "u_indexed", &on, 1));
}

bool VideoLayer::bank_quads(unsigned bank)
{
    bool ok = draw_bank(g_, block_quad_, bank);
    for (int side = 0; side < 2; side++)
        if (edge_quad_[1][side])
            ok = draw_bank(g_, edge_quad_[1][side], bank) && ok;
    return ok;
}

void VideoLayer::set_opacity()
{
    const float a = opaque_ ? drawn_params().opacity * fade_ : 0.0f;
    if (atlas_quad_)
        g_->uniform(atlas_quad_, "u_opacity", &a, 1);
    if (block_quad_)
        g_->uniform(block_quad_, "u_opacity", &a, 1);
    for (auto &kind : edge_quad_)
        for (int q : kind)
            if (q)
                g_->uniform(q, "u_opacity", &a, 1);
}

void VideoLayer::arrange(bool drawn, int32_t order)
{
    order_ = order;
    if (!g_)
        return;
    drawn_ = drawn;
    show_blocks(blocks_shown_);
    if (atlas_quad_)
        g_->order(atlas_quad_, order);
    if (block_quad_)
        g_->order(block_quad_, order + 1);
    for (auto &kind : edge_quad_)
        for (int q : kind)
            if (q)
                g_->order(q, order + 2);
}

void VideoLayer::place()
{
    if (!g_)
        return;
    if (atlas_quad_) {
        g_->place(atlas_quad_, drawn_params().rect);
        g_->turn(atlas_quad_, drawn_params().turn());
    }
    if (block_quad_) {
        g_->place(block_quad_, drawn_params().rect);
        g_->turn(block_quad_, drawn_params().turn());
    }
    if (edge_.on() && drawn_params().rect != edge_at_) {   /* the edge's quads and blur follow the rect */
        drop_edge_quads();
        make_edge_quads();
    }
    set_opacity();
}

Stage VideoLayer::stage(int64_t now_ms)
{
    staged_ = Staged();
    if (!g_ || !drawn_)
        return Stage::Idle;
    /* On screen again: the frame from before waits for a newer one, unless
     * the target waits on this layer (tiles a change uncovers, a buffer left
     * half written): then it goes, so only this frame is ever held. */
    if (hold_until_ms_ >= 0) {
        if (front_pending_ && picture_ms_ == hold_from_ms_ && now_ms < hold_until_ms_ && !uncovering() &&
            !holds_flush())
            return Stage::Idle;
        hold_until_ms_ = -1;
    }
    /* Quiet tiles due to settle are written from front_, still the newest
     * frame, when no newer one waits; the packed quad gives way to the exact
     * atlas when no newer frame needed it for kRefineMs. */
    const int64_t settle_ms = planner_.settle_due_ms();
    const bool settle = !front_pending_ && settle_ms >= 0 && now_ms >= settle_ms;
    const bool refine = !p_.always_packed && blocks_shown_ && !front_pending_ && now_ms >= refine_due_ms_;
    /* always_packed: tiles coded coarsely in motion are coded again. */
    const bool finish = p_.always_packed && unfinished() && !front_pending_ && refine_due_ms_ >= 0 &&
                        now_ms >= refine_due_ms_;
    /* Held tiles no longer hidden go now, whatever the frame clock. */
    const bool uncover = uncovering();
    const bool due = clock_.due(now_ms) && now_ms >= spacing_due_ms_;
    if (!(front_pending_ || settle || refine || finish || uncover) || (!due && !parked_ && !uncover))
        return Stage::Idle;
    const bool paced = pacer_.ready(now_ms);
    if (!paced && !(force_ && uncover)) {
        held_budget_++;
        return Stage::Idle;
    }
    /* Not held_budget_: the budget is open, and wake_in_ms() says when. */
    if (paced && !uncover && (now_ms < tiles_due_ms_ || (!parked_ && tile_wait_ms(now_ms)))) {
        pacer_.save();
        return Stage::Idle;
    }
    tiles_due_ms_ = -1;
    const StageTimes::Mark m = step_start();
    const Stage s = stage_write(now_ms, paced);
    step_end(Step::Stage, m);
    return s;
}

/* A forced write (compositor.h) hides nothing. With packed blocks it is the
 * newest frame packed, the atlas hidden until a write the budget allows
 * brings it back exact; without, every changed tile, the held ones with
 * it. */
Stage VideoLayer::stage_write(int64_t now_ms, bool paced)
{
    take_slot();
    forced_write_ = !paced;
    if (forced_write_) {
        /* Held tiles the newest frame no longer differs from past the
         * threshold are as the planner leaves quiet ones: no write. */
        const StageTimes::Mark m = step_start();
        const bool differ = held_differ();
        step_end(Step::Tiles, m);
        if (!differ) {
            forced_write_ = false;
            return Stage::Idle;
        }
        hiding_ = false;
        if (p_.pan_blocks && !first_ && !p_.always_packed) {
            if (!tiles_)
                return stage_blocks(now_ms, front_pending_);
            mark_tiles({PixelRect{0, 0, p_.w, atlas_h_}}, true);
            return stage_tiles(now_ms, front_pending_);
        }
    }
    return stage_exact(now_ms, front_pending_);
}

/* always_packed: the blocks of the picture the plan's atlas rects touch (one
 * block more on every side, which their colours reach) that pack otherwise
 * from front_ than from shown_, packed into the packed buffer in place, in
 * as few rects as their rows give and at most kPackedRects; fill: every
 * block. They are packed from shown_ with the rects copied in (whole: from
 * front_), so the packed buffer stays shown_'s packing. The bytes written;
 * *written false on a refusal. */
size_t VideoLayer::write_packed(const std::vector<PixelRect> &rects, bool whole, bool fill, bool *written)
{
    const StageTimes::Mark pack_mark = step_start();
    uint64_t helpers_ns = 0;
    const uint32_t bw = p_.w / 4, bh = p_.h / 4, cw = p_.w / 2;
    block_mask_.assign((size_t)bw * bh, fill ? 1 : 0);
    auto mark = [&](uint32_t x0, uint32_t y0, uint32_t x1, uint32_t y1) {   /* a picture rect */
        const uint32_t bx0 = x0 / 4 ? x0 / 4 - 1 : 0, by0 = y0 / 4 ? y0 / 4 - 1 : 0;
        const uint32_t bx1 = std::min(bw, (x1 + 3) / 4 + 1), by1 = std::min(bh, (y1 + 3) / 4 + 1);
        for (uint32_t by = by0; by < by1; by++)
            for (uint32_t bx = bx0; bx < bx1; bx++) {
                uint8_t &m = block_mask_[(size_t)by * bw + bx];
                m = m || crk::block_differs(front_.data(), shown_.data(), p_.w, p_.h, bx, by);
            }
    };
    for (const PixelRect &r : rects) {
        if (fill)
            break;
        if (r.y < p_.h)
            mark(r.x, r.y, r.x + r.w, std::min(r.y + r.h, p_.h));
        if (r.y + r.h > p_.h) {   /* chroma rows, U then V side by side: 2 pixels a sample */
            const uint32_t y0 = 2 * (std::max(r.y, p_.h) - p_.h), y1 = 2 * (r.y + r.h - p_.h);
            if (r.x < cw)
                mark(2 * r.x, y0, 2 * std::min(r.x + r.w, cw), y1);
            if (r.x + r.w > cw)
                mark(2 * (std::max(r.x, cw) - cw), y0, 2 * (r.x + r.w - cw), y1);
        }
    }
    if (!whole)
        crk::copy_rects(shown_.data(), front_.data(), p_.w, 1, rects);
    const uint8_t *src = whole ? front_.data() : shown_.data();
    std::vector<PixelRect> &out = packed_out_;
    crk::cover_cells(&block_mask_, bw, bh, kPackedRects, &out);
    /* Into packed_: all of it on the packing threads, else each row's
     * marked blocks from the first to the last, its rows converted once. */
    if (out.size() == 1 && out[0].w == bw && out[0].h == bh) {
        crk::pack_blocks(src, p_.w, p_.h, packed_.data(), kPackThreads, times_ ? &helpers_ns : nullptr);
    } else {
        for (uint32_t by = 0; by < bh; by++) {
            const uint8_t *row = block_mask_.data() + (size_t)by * bw;
            uint32_t x0 = 0, x1 = bw;
            while (x0 < bw && !row[x0])
                x0++;
            while (x1 > x0 && !row[x1 - 1])
                x1--;
            if (x0 < x1)
                crk::pack_block_rect(src, p_.w, p_.h, x0, by, x1, by + 1, packed_.data() + ((size_t)by * bw + x0) * 8);
        }
    }
    step_end(Step::Pack, pack_mark, helpers_ns);
    const StageTimes::Mark write_mark = step_start();
    size_t bytes = 0;
    *written = true;
    for (const PixelRect &b : out) {
        const size_t n = (size_t)b.w * b.h * 8;
        const uint8_t *px = packed_.data() + (size_t)b.y * bw * 8;   /* whole rows: in place */
        if (b.w < bw) {
            block_scratch_.resize(n);
            for (uint32_t y = 0; y < b.h; y++)
                std::memcpy(block_scratch_.data() + (size_t)y * b.w * 8,
                            packed_.data() + ((size_t)(b.y + y) * bw + b.x) * 8, (size_t)b.w * 8);
            px = block_scratch_.data();
        }
        if (!g_->write(block_buf_[block_bank_], 2 * b.x, b.y, 2 * b.w, b.h, px)) {
            *written = false;
            break;
        }
        bytes += n;
    }
    step_end(Step::Write, write_mark);
    return bytes;
}

/* Whether a new frame whose exact write costs raw goes packed: from a share
 * (the HUD's) while the budget's other side is in debt, so the two do not
 * starve each other and a share writing alone goes exact into debt; from
 * the budget itself when raw is more than it allows at that moment. */
static bool pack_now(const crk::UploadPacer &pacer, size_t raw)
{
    return pacer.share() ? pacer.contended() : pacer.allowance() < (int64_t)raw;
}

size_t VideoLayer::tile_limit() const
{
    const size_t most = crk::tile_data_max(p_.w, p_.h) + tiles_->tiles() * 4;
    const int64_t held = std::max<int64_t>(0, pacer_.allowance());
    /* What came in since the last write, and a quarter of what that left. */
    const int64_t spare = tiles_ms_ < 0 ? 0 : std::min(held, std::max<int64_t>(0, tiles_left_));
    return (size_t)std::min<int64_t>((int64_t)most, held - spare / 4 * 3);
}

int64_t VideoLayer::tile_wait_ms(int64_t now_ms) const
{
    if (!front_pending_ || repeated_ || !tiles_ || !blocks_shown_ || tiles_ms_ < 0)
        return 0;
    const int64_t since = std::max<int64_t>(1, now_ms - tiles_ms_);
    const int64_t limit = (int64_t)tile_limit(), in = std::max<int64_t>(1, pacer_.allowance() - tiles_left_);
    /* When limit comes to bytes, at the rate they have come in since. */
    auto until = [&](size_t bytes) {
        const int64_t short_by = (int64_t)bytes - limit;
        return short_by <= 0 ? 0 : std::max<int64_t>(1, short_by * since / in);
    };
    const int64_t least = std::max(kFullWaitMs - since, until(tiles_->least_bytes()));
    return std::max<int64_t>(0, std::min(kMostWaitMs - since, std::min(until(tiles_->fair_bytes()), least)));
}

bool VideoLayer::hold_tiles(int64_t now_ms)
{
    /* The first of a moving picture is all of it. */
    const size_t need = blocks_shown_ ? tiles_->least_limit() : crk::tile_data_max(p_.w, p_.h) / 4, limit = tile_limit();
    if (forced_write_ || limit >= need)
        return false;
    pacer_.save();
    tiles_due_ms_ = now_ms + 1 + (int64_t)(need - limit) * 1000 / std::max<int64_t>(1, pacer_.rate());
    return true;
}

bool VideoLayer::goes_packed(size_t raw) const
{
    /* While tiles show, an exact write must fit the bytes of one of theirs:
     * one that takes the budget saved up would hold the next ones back. */
    if (tiles_ && blocks_shown_)
        return raw > tile_limit();
    if (tiles_)
        return raw > crk::tile_data_max(p_.w, p_.h) && pacer_.allowance() < (int64_t)raw;
    return raw > crk::block_bytes(p_.w, p_.h) && pack_now(pacer_, raw);
}

/* The plan's rectangles go into the one buffer in place; the compositor's
 * one flush then shows them, so the cluster never shows a frame half
 * written. setData's bytes travel raw in the flush: what the budget
 * charges. A new frame whose exact write costs more than the packed one goes
 * packed instead when pack_now() says so, except the layer's first frame in
 * a scene: that goes whole and exact, its bytes charged as debt. */
Stage VideoLayer::stage_exact(int64_t now_ms, bool fresh)
{
    /* A repeat of the picture last staged: its plan would find what that
     * picture's found, nothing to write, unless tiles are due to settle.
     * transient: pan_blocks' packed quad shows (with always_packed the
     * packed quad is the only one, written as the atlas would be). */
    const bool transient = blocks_shown_ && !p_.always_packed;
    if (tiles_ && p_.always_packed && hold_tiles(now_ms))
        return Stage::Idle;
    const int64_t settle_ms = planner_.settle_due_ms();
    const bool uncover = uncovering();
    if (fresh && repeated_ && !uncover &&
        (transient || (opaque_ && !buffer_stale_ && (settle_ms < 0 || now_ms < settle_ms)))) {
        repeated_ = false;
        ((transient ? motion_.quiet() : planner_.quiet()) ? quiet_ : same_)++;
        if (!transient)
            shown_ms_ = front_ms_;
        front_pending_ = false;
        if (!p_.map_updates || !transient || now_ms < refine_due_ms_)
            return Stage::Idle;
        fresh = false;
    }
    repeated_ = false;
    const bool refine = transient;
    const uint8_t *hidden = hiding_ ? hidden_.data() : nullptr;
    const std::vector<PixelRect> all{PixelRect{0, 0, p_.w, atlas_h_}};
    bool everywhere = true;   /* the picture moves, rather than a part of it */
    bool much = false;        /* and in more of it than an exact write may carry */
    if (transient && fresh) {
        const StageTimes::Mark tm = step_start();
        size_t n = 0;
        if (tiles_) {
            n = mark_tiles(all, false);
            everywhere = n * 4 >= tiles_->tiles();   /* flat ground does not show that it moves */
            much = n * crk::kVideoTile * crk::kVideoTile * 3 / 2 > tile_limit();
        } else {
            n = motion_.plan(block_src_.data(), front_.data(), now_ms, nullptr, nullptr, false).rects.size();
        }
        step_end(Step::Tiles, tm);
        if (!n) {
            (motion_.quiet() ? quiet_ : same_)++;
            front_pending_ = false;
            if (!p_.map_updates || now_ms < refine_due_ms_)
                return Stage::Idle;
            fresh = false;
        }
    }
    if (fresh)
        refined_rows_ = 0;
    if (fresh && !first_ && p_.pan_blocks && !p_.always_packed && !hidden &&
        (buffer_stale_ || much) && goes_packed(front_.size())) {
        planner_.reset();
        if (!tiles_)
            return stage_blocks(now_ms, fresh);
        if (everywhere)
            mark_tiles(all, true);
        return stage_tiles(now_ms, fresh);
    }
    if (hidden)
        held_plan_.assign(planner_.tiles(), 0);
    UploadPlan p;
    if (!refined_rows_) {
        const StageTimes::Mark m = step_start();
        p = planner_.plan(shown_.data(), front_.data(), now_ms, hidden, hidden ? held_plan_.data() : nullptr, false);
        step_end(Step::Tiles, m);
    }
    if (p_.map_updates && !p_.always_packed && !buffer_stale_ && !p.rects.empty()) {
        const StageTimes::Mark m = step_start();
        trim_map(&p, shown_.data(), front_.data(), p_.w, p_.h, loose_bits());
        step_end(Step::Trim, m);
    }
    hidden_tiles_ += p.hidden_tiles;
    if (tiles_ && p_.always_packed) {
        if (buffer_stale_)
            tiles_->mark_all();
        staged_.settle_only = p.settled_tiles && p.settled_tiles == p.dirty_tiles;
        Stage s = Stage::Idle;
        const bool rest = !fresh && leftover_;
        if (!p.rects.empty() || buffer_stale_ || (!fresh && unfinished())) {
            const bool exact = rest || p.whole || p.settled_tiles;
            mark_tiles(rest ? all : p.rects, exact);
            leftover_ = !rest && (leftover_ || (!exact && !p.rects.empty()));
            s = stage_tiles(now_ms, fresh);
        }
        if (s == Stage::Idle) {
            if (fresh)
                (p.quiet_tiles ? quiet_ : same_)++;
            else
                refine_due_ms_ = -1;
            shown_ms_ = front_ms_;
            front_pending_ = false;
        } else if (s == Stage::Wrote) {
            settled_ += p.settled_tiles;
        }
        return s;
    }
    if (p.rects.empty() && opaque_ && !refine && !buffer_stale_) {
        planned_hidden(false);
        if (uncover)
            uncovers_++;
        if (fresh)
            (p.quiet_tiles ? quiet_ : same_)++;
        shown_ms_ = front_ms_;   /* the buffer is front_ to within the threshold */
        front_pending_ = false;
        return Stage::Idle;
    }
    /* Whole: a plan of most tiles, or a buffer a failed write (or a new
     * scene) left unlike shown_. */
    const bool whole = p.whole || buffer_stale_ || refined_rows_ != 0;
    const size_t raw = whole ? front_.size() : p.bytes;
    /* A repeat arriving as quiet tiles settle can count as a sent
     * frame without showing a second picture. */
    staged_.settle_only = p.settled_tiles && p.settled_tiles == p.dirty_tiles;
    if (fresh && !first_ && p_.pan_blocks && !p_.always_packed && goes_packed(raw)) {
        planner_.reset();   /* the atlas is not written: no tile of it is left quiet */
        /* Still but for noise that is due to settle: nothing moved. */
        if (!transient)
            everywhere = p.settled_tiles * 2 < p.dirty_tiles;
        /* Nor are the held ones written: they stay held, with the hidden
         * tiles this plan found changed. */
        for (size_t i = 0; hidden && i < held_.size(); i++)
            if (hidden_[i] && held_plan_[i] && !held_[i]) {
                held_[i] = 1;
                held_n_++;
            }
        if (!tiles_)
            return stage_blocks(now_ms, fresh);
        mark_tiles(all, everywhere);
        return stage_tiles(now_ms, fresh);
    }
    staged_.kind = Kind::Exact;
    staged_.fresh = fresh;
    staged_.offered_ms = front_ms_;
    staged_.whole = whole;
    staged_.refine = refine;
    staged_.raw = raw;
    staged_.rects = whole ? all : p.rects;
    // A whole refine can exceed even a full burst. Keep showing the packed
    // bank until the last strip commits. A new picture invalidates the prefix.
    if (p_.map_updates && refine && !fresh && whole && !pacer_.share()) {
        // Persistent sub-threshold noise could otherwise restart the first
        // strip forever. Fall back to one exact write if its prefix changed.
        const bool changed = refined_rows_ && std::memcmp(shown_.data(), front_.data(), (size_t)refined_rows_ * p_.w);
        if (changed)
            refined_rows_ = 0;
        const uint32_t left = atlas_h_ - refined_rows_;
        const int64_t affordable = changed ? left : pacer_.allowance() / p_.w;
        const uint32_t rows = (uint32_t)std::min<int64_t>(left, std::max<int64_t>(1, affordable));
        staged_.rects[0] = PixelRect{0, refined_rows_, p_.w, rows};
        staged_.raw = (size_t)rows * p_.w;
        if (rows < left)
            staged_.kind = Kind::Refining;
    }
    if (staged_.kind == Kind::Exact)
        settled_ += p.settled_tiles;
    bool written = true;
    if (p_.always_packed) {
        /* the blocks that changed, the buffer whole when stale */
        staged_.packed = true;
        staged_.raw = staged_.accepted = write_packed(staged_.rects, whole, buffer_stale_, &written);
    } else {
        const StageTimes::Mark m = step_start();
        staged_.accepted = crk::write_rects(
            front_.data(), p_.w, 1, staged_.rects, &rect_scratch_,
            [this](const uint8_t *px, const PixelRect &r) { return g_->write(atlas_buf_, r.x, r.y, r.w, r.h, px); },
            &written);
        step_end(Step::Write, m);
    }
    if (!written) {
        refused_++;
        return Stage::Failed;
    }
    if (staged_.kind == Kind::Refining)
        return Stage::Wrote;
    /* A failed flush makes the next write whole, and until it goes the
     * target holds or the packed quad shows: the held tiles can be taken as
     * written now. */
    planned_hidden(whole);
    if (uncover)
        uncovers_++;
    if (!opaque_) {
        opaque_ = true;   /* undone in committed() if the flush fails */
        set_opacity();
    }
    parked_ = false;
    show_blocks(p_.always_packed || (refine ? false : blocks_shown_));
    return Stage::Wrote;
}

size_t VideoLayer::mark_tiles(const std::vector<PixelRect> &rects, bool all)
{
    /* What the texture's tiles were coded from: shown_ with always_packed. */
    const std::vector<uint8_t> &was = p_.always_packed ? shown_ : block_src_;
    return was.size() != atlas_bytes_ ? tiles_->tiles()
                                      : tiles_->mark(rects, was.data(), front_.data(), loose_bits(),
                                                     all ? 0 : p_.dirty_threshold);
}

Stage VideoLayer::stage_tiles(int64_t now_ms, bool fresh)
{
    if (hold_tiles(now_ms))
        return Stage::Idle;
    if (!ensure_block_resources()) {
        refused_++;
        return Stage::Failed;
    }
    const StageTimes::Mark pack_mark = step_start();
    /* A forced write goes whatever the budget holds: as half of the most. */
    const size_t limit = forced_write_ ? crk::tile_data_max(p_.w, p_.h) / 2 : tile_limit();
    const bool any = tiles_->plan(front_.data(), limit);
    step_end(Step::Pack, pack_mark);
    /* The tiles are this picture already. They are shown when the atlas, but
     * for noise, is not. */
    if (!any && (blocks_shown_ || p_.always_packed || staged_.settle_only)) {
        if (fresh && !p_.always_packed) {
            quiet_++;
            front_pending_ = false;
        }
        return Stage::Idle;
    }
    staged_.kind = Kind::Blocks;
    staged_.fresh = fresh;
    staged_.offered_ms = front_ms_;
    staged_.was_shown = blocks_shown_;
    staged_.was_parked = parked_;
    staged_.raw = tiles_->bytes();
    bool written = true;
    const StageTimes::Mark m = step_start();
    staged_.accepted = any ? tiles_->write(g_, block_buf_[0], &written) : 0;
    step_end(Step::Write, m);
    if (!written)
        refused_++;
    if (!written || !bank_quads(any ? tiles_->next_bank() : tiles_->bank()))
        return Stage::Failed;
    if (!opaque_) {
        opaque_ = true;
        set_opacity();
    }
    parked_ = false;
    show_blocks(true);
    return Stage::Wrote;
}

/* Update the bank that is not shown. A refused write or flush leaves
 * the visible bank intact and invalidates the other bank's reference. */
Stage VideoLayer::stage_blocks(int64_t, bool fresh)
{
    if (!ensure_block_resources()) {
        refused_++;
        return Stage::Failed;
    }
    const StageTimes::Mark pack_mark = step_start();
    uint64_t helpers_ns = 0;
    crk::pack_blocks(front_.data(), p_.w, p_.h, packed_.data(), kPackThreads, times_ ? &helpers_ns : nullptr);
    step_end(Step::Pack, pack_mark, helpers_ns);
    staged_.kind = Kind::Blocks;
    staged_.fresh = fresh;
    staged_.offered_ms = front_ms_;
    staged_.next_bank = 1 - block_bank_;
    staged_.was_shown = blocks_shown_;
    staged_.was_parked = parked_;
    bool written;
    const int buf = block_buf_[staged_.next_bank];
    if (map_banks()) {
        const StageTimes::Mark map_mark = step_start();
        const UploadPlan plan = map_.plan(packed_, staged_.next_bank, packing_ == Packing::MapBlocks);
        step_end(Step::Map, map_mark);
        staged_.raw = plan.bytes;
        const StageTimes::Mark m = step_start();
        staged_.accepted = crk::write_rects(
            map_.pixels(staged_.next_bank).data(), 544, 4, plan.rects, &rect_scratch_,
            [this, buf](const uint8_t *px, const PixelRect &r) { return g_->write(buf, r.x, r.y, r.w, r.h, px); },
            &written);
        step_end(Step::Write, m);
    } else {
        staged_.raw = packed_.size();
        const StageTimes::Mark m = step_start();
        written = g_->write(buf, 0, 0, crk::block_texels_w(p_.w), crk::block_texels_h(p_.h), packed_.data());
        step_end(Step::Write, m);
        staged_.accepted = written ? packed_.size() : 0;
    }
    if (!written)
        refused_++;
    if (written)
        written = bank_quads((unsigned)staged_.next_bank);
    if (!written)
        return Stage::Failed;
    if (!opaque_) {
        opaque_ = true;
        set_opacity();
    }
    parked_ = false;   /* the stale atlas is hidden in this flush */
    show_blocks(true);
    return Stage::Wrote;
}

void VideoLayer::committed(bool ok, int64_t now_ms)
{
    const Staged s = std::move(staged_);
    staged_ = Staged();
    const bool forced = forced_write_;
    forced_write_ = false;
    if (s.kind != Kind::None && ok) {
        /* After a forced write nothing is hidden until a write the budget
         * allowed has gone: it started from a positive allowance, so the
         * forced write's debt was repaid. */
        if (forced) {
            no_hide_ = true;
            forced_++;
        } else {
            no_hide_ = false;
        }
    }
    if (s.kind == Kind::None)
        return;
    /* A failed update is retried with the newest frame: packed blocks at the
     * next deadline, an exact write as soon as the budget allows. */
    clock_.sent(now_ms);
    if (s.kind == Kind::Blocks && tiles_)
        tiles_->commit(ok);
    else if (s.kind == Kind::Blocks && map_banks())
        map_.commit(s.next_bank, ok);
    if (!ok) {
        failed_++;
        refined_rows_ = 0;
        pacer_.spend(s.accepted);
        if (s.kind == Kind::Blocks) {
            bank_quads(shown_bank());
            parked_ = s.was_parked;
            show_blocks(s.was_shown);
        } else {
            /* Part of front_ may be in the buffer, unflushed: the next write
             * is whole, and until it goes the target holds its flushes
             * (holds_flush), so the cluster keeps showing the last frame
             * and never a half-written one. The packed quad keeps showing
             * if it was. */
            buffer_stale_ = true;
            parked_ = !s.refine;
            show_blocks(s.refine ? true : blocks_shown_);
            /* A settle write that failed still has a frame to show: the next
             * deadline writes it whole. */
            if (!s.refine)
                front_pending_ = true;
        }
        if (shown_ms_ < 0 && !blocks_shown_) {
            opaque_ = false;
            set_opacity();
        }
        return;
    }
    if (p_.map_updates && clock_.fps())
        spacing_due_ms_ = now_ms + std::min<int64_t>(16, 500 / clock_.fps());
    if (s.fresh) {
        sent_++;
        age_ms_ += (uint64_t)std::max<int64_t>(0, now_ms - s.offered_ms);
    }
    bytes_ += s.raw;
    pacer_.spend(s.raw);
    if (times_)
        times_->wrote(s.raw, s.fresh);
    if (s.kind == Kind::Refining) {
        crk::copy_rects(shown_.data(), front_.data(), p_.w, 1, s.rects);
        refined_rows_ += s.rects[0].h;
        return;
    }
    refined_rows_ = 0;
    if (s.kind == Kind::Blocks && tiles_) {
        tiles_ms_ = now_ms;
        tiles_left_ = pacer_.allowance();
        std::vector<uint8_t> &was = p_.always_packed ? shown_ : block_src_;
        was.resize(atlas_bytes_);
        tiles_->copy_coded(was.data(), front_.data());
        motion_.reset();
        refine_due_ms_ = now_ms + kRefineMs;
        packed_writes_++;
        front_pending_ = false;
        if (p_.always_packed) {
            buffer_stale_ = first_ = false;
            shown_ms_ = front_ms_;
        }
        return;
    }
    if (s.kind == Kind::Blocks) {
        block_bank_ = s.next_bank;
        if (p_.map_updates)
            packed_front_ = true;
        else
            block_src_.assign(front_.begin(), front_.end());
        motion_.reset();   /* the packed frame is front_: nothing of it is left quiet */
        refine_due_ms_ = now_ms + kRefineMs;
        packed_writes_++;
        front_pending_ = false;   /* buffer_stale_ stays: the atlas still needs a whole write */
        return;
    }
    packed_front_ = false;
    buffer_stale_ = false;
    first_ = false;
    /* shown_ is what the buffer holds: all of front_, or front_ in the
     * written rectangles; front_ stays the newest frame while quiet tiles
     * are left (planner_.quiet()). */
    if (s.whole) {
        shown_.swap(front_);
        front_stale_ = true;
        planner_.reset();
    } else if (!s.packed) {   /* a packed write copied its rects into shown_ (write_packed) */
        crk::copy_rects(shown_.data(), front_.data(), p_.w, 1, s.rects);
    }
    if (s.refine) {
        refine_due_ms_ = -1;
        refines_++;
    }
    if (s.packed) {   /* always_packed: shown_ is what the packed buffer holds */
        packed_writes_++;
    } else {
        (s.whole ? whole_writes_ : partial_writes_)++;
        rects_ += s.rects.size();
    }
    if (!blocks_shown_)
        tiles_ms_ = -1;   /* the next tiles are the first of a movement */
    shown_ms_ = front_ms_;
    front_pending_ = false;
}

int64_t VideoLayer::wake_in_ms(int64_t now_ms) const
{
    if (!g_ || !drawn_)
        return -1;
    int64_t best = -1;
    auto at = [&](int64_t w) {
        if (w > 0 && (best < 0 || w < best))
            best = w;
    };
    const int64_t cw = std::max(clock_.ms_until_due(now_ms), spacing_due_ms_ - now_ms);
    if (hold_until_ms_ >= 0 && front_pending_ && picture_ms_ == hold_from_ms_ && now_ms < hold_until_ms_ &&
        !uncovering() && !holds_flush()) {
        at(hold_until_ms_ - now_ms);
    } else if (front_pending_) {
        at(std::max(cw, tile_wait_ms(now_ms)));
    }
    const int64_t settle_ms = planner_.settle_due_ms();
    if (!front_pending_ && settle_ms >= 0)
        at(std::max(settle_ms - now_ms, cw));
    at(tiles_due_ms_ - now_ms);
    if ((p_.always_packed ? unfinished() : blocks_shown_) && !front_pending_ && refine_due_ms_ >= 0)
        at(std::max(refine_due_ms_ - now_ms, cw));
    return best;
}

WriteStats VideoLayer::write_stats() const
{
    WriteStats w;
    w.frames = sent_;
    w.age_ms = age_ms_;
    w.bytes = bytes_;
    w.failed = failed_;
    w.holds = held_budget_;
    return w;
}

size_t VideoLayer::buffer_bytes() const
{
    if (!g_)
        return 0;
    const size_t b = tiles_ ? (size_t)crk::kTileTexW * crk::tile_tex_h(p_.w, p_.h) * 4 : crk::block_bytes(p_.w, p_.h);
    if (p_.always_packed)
        return block_buf_[0] ? b : 0;
    return atlas_bytes_ + (block_buf_[0] ? b : 0) + (block_buf_[1] ? b : 0);
}

std::string VideoLayer::stats() const
{
    char b[400];
    std::snprintf(b, sizeof b,
                  "%s%llu sent, %llu unchanged, %llu within threshold, %llu superseded, %llu settled, %llu failed "
                  "(%llu refused), %llu KB, %llu whole, %llu partial, %llu rects, %llu packed, %llu back to exact, "
                  "%llu budget holds",
                  source_ ? "drawn by the target's composite; " : "", (unsigned long long)sent_,
                  (unsigned long long)same_, (unsigned long long)quiet_,
                  (unsigned long long)superseded_, (unsigned long long)settled_, (unsigned long long)failed_,
                  (unsigned long long)refused_, (unsigned long long)(bytes_ / 1024),
                  (unsigned long long)whole_writes_, (unsigned long long)partial_writes_, (unsigned long long)rects_,
                  (unsigned long long)packed_writes_, (unsigned long long)refines_,
                  (unsigned long long)held_budget_);
    std::string s = b;
    if (clock_.fps() != p_.fps)
        s += ", at most " + std::to_string(clock_.fps()) + " a second for another client (others_fps)";
    if (!hidden_tiles_)
        return s;
    char h[96];
    std::snprintf(h, sizeof h, ", %llu tiles left hidden, %llu uncovered (%llu forced)",
                  (unsigned long long)hidden_tiles_, (unsigned long long)uncovers_, (unsigned long long)forced_);
    return s + h;
}

}  // namespace crs
