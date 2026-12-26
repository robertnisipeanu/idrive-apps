/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Robert Nisipeanu */
#include "tile_upload.h"

#include <algorithm>
#include <cstring>

namespace crs {

using crk::kTileTexW;
using crk::kVideoTile;
using crk::PixelRect;

/* The texels of the largest tile. */
static const uint32_t kMostTexels = 60;

TileUpload::TileUpload(uint32_t w, uint32_t h)
    : w_(w), h_(h), across_(crk::tiles_across(w)), down_(crk::tiles_down(h)), pool_(down_ * kTileTexW), coder_(w, h),
      changed_((size_t)across_ * down_, 0), coarse_(changed_.size(), 0)
{
    for (auto &t : table_)
        t.assign(changed_.size(), 0);
}

void TileUpload::reset()
{
    filled_[0] = filled_[1] = false;
    bank_ = 0;
    cursor_ = 0;
    mark_all();
}

void TileUpload::mark_all() { std::fill(changed_.begin(), changed_.end(), 1); }

/* The atlas's luma, U and V rectangles of n tiles in a row from t on, as far
 * as the picture goes. */
static void tile_rects(uint32_t w, uint32_t h, uint32_t across, uint32_t t, uint32_t n, PixelRect r[3])
{
    const uint32_t x = t % across * kVideoTile, y = t / across * kVideoTile;
    const uint32_t tw = std::min(n * kVideoTile, w - x), th = std::min(kVideoTile, h - y);
    r[0] = PixelRect{x, y, tw, th};
    r[1] = PixelRect{x / 2, h + y / 2, tw / 2, th / 2};
    r[2] = PixelRect{w / 2 + x / 2, h + y / 2, tw / 2, th / 2};
}

size_t TileUpload::mark(const std::vector<PixelRect> &rects, const uint8_t *was, const uint8_t *now,
                        unsigned level_bits, uint32_t threshold)
{
    auto picture = [&](uint32_t x0, uint32_t y0, uint32_t x1, uint32_t y1) {
        for (uint32_t ty = y0 / kVideoTile; ty < crk::tiles_down(y1); ty++)
            for (uint32_t tx = x0 / kVideoTile; tx < crk::tiles_across(x1); tx++) {
                const uint32_t t = ty * across_ + tx;
                PixelRect parts[3];
                tile_rects(w_, h_, across_, t, 1, parts);
                for (int p = 0; p < 3 && !changed_[t]; p++)
                    changed_[t] = crk::max_abs_diff(was, now, w_, parts[p], level_bits, threshold) > threshold;
            }
    };
    for (const PixelRect &r : rects) {
        if (r.y < h_)
            picture(r.x, r.y, r.x + r.w, std::min(r.y + r.h, h_));
        if (r.y + r.h > h_) {   /* chroma rows, U then V side by side: 2 pixels a sample */
            const uint32_t y0 = 2 * (std::max(r.y, h_) - h_), y1 = 2 * (r.y + r.h - h_), cw = w_ / 2;
            if (r.x < cw)
                picture(2 * r.x, y0, 2 * std::min(r.x + r.w, cw), y1);
            if (r.x + r.w > cw)
                picture(2 * (std::max(r.x, cw) - cw), y0, 2 * (r.x + r.w - cw), y1);
        }
    }
    return (size_t)std::count(changed_.begin(), changed_.end(), 1);
}

void TileUpload::copy_coded(uint8_t *dst, const uint8_t *src)
{
    stale_.assign(tiles(), 0);
    for (uint32_t t : coded_)
        stale_[t] = 1;
    copied_.clear();
    for (uint32_t t = 0; t < tiles(); t++) {
        uint32_t n = 0;
        while (stale_[t + n] && ++n < across_ - t % across_) {
        }
        if (!n)
            continue;
        copied_.resize(copied_.size() + 3);
        tile_rects(w_, h_, across_, t, n, &copied_[copied_.size() - 3]);
        t += n - 1;
    }
    crk::copy_rects(dst, src, w_, 1, copied_);
}

/* The rectangles of the headers in stale_, in the bank's tiles; their bytes. */
size_t TileUpload::cover_headers()
{
    crk::cover_cells(&stale_, across_, down_, kMaxHeaderRects, &headers_);
    size_t n = 0;
    for (const PixelRect &r : headers_)
        n += (size_t)r.w * r.h * 4;
    return n;
}

size_t TileUpload::free_runs(uint32_t need)
{
    const uint32_t texels = kTileTexW * (crk::tile_tex_h(w_, h_) - down_);
    used_.assign(texels, 0);
    if (filled_[bank_])
        for (uint32_t h : table_[bank_])
            if (const uint32_t n = crk::tile_data_bytes(h) / 4)
                std::memset(&used_[(h & 0x7ffff) - pool_], 1, n);
    if (cursor_ + need > texels)
        cursor_ = 0;
    runs_.clear();
    if (!std::memchr(&used_[cursor_], 1, need)) {
        runs_.push_back(Run{pool_ + cursor_, need});
        return (size_t)need * 4;
    }
    for (uint32_t at = 0; at < texels;) {
        const void *end = std::memchr(&used_[at], !used_[at], texels - at);
        const uint32_t to = end ? (uint32_t)(static_cast<const uint8_t *>(end) - used_.data()) : texels;
        if (!used_[at])
            runs_.push_back(Run{pool_ + at, to - at});
        at = to;
    }
    std::sort(runs_.begin(), runs_.end(), [](const Run &a, const Run &b) { return a.n > b.n; });
    runs_.resize(std::min(runs_.size(), kMaxRuns));
    /* A run may end in a gap the next tile is too large for. */
    size_t fit = 0;
    for (const Run &r : runs_)
        fit += r.n > kMostTexels ? (r.n - kMostTexels) * 4 : 0;
    return fit;
}

bool TileUpload::plan(const uint8_t *atlas, size_t limit)
{
    const std::vector<uint32_t> &shown = table_[bank_];
    std::vector<uint32_t> &next = table_[next_bank()];
    const bool whole = !filled_[bank_];
    coded_.clear();
    bytes_ = 0;
    if (!behind_ && !std::memchr(changed_.data(), 1, tiles()))
        return false;
    /* The most this write's data can take. */
    size_t need = whole ? tiles() : (size_t)std::count(changed_.begin(), changed_.end(), 1);
    const bool any = need != 0;
    need = std::min(std::min(limit, crk::tile_data_max(w_, h_)), (any ? need : tiles()) * kMostTexels * 4) / 4;
    const size_t free = free_runs((uint32_t)need);
    /* Kept tiles in the way of this one and the next. */
    const uint32_t from = pool_ + cursor_, way = (uint32_t)(2 * need), size = (uint32_t)used_.size();
    size_t kept = 0;
    coder_.clear(any);
    stale_.resize(tiles());
    for (size_t t = 0; t < tiles(); t++) {
        bool c = whole || changed_[t];
        if (!c) {
            const uint32_t n = crk::tile_data_bytes(shown[t]);
            c = any && n && ((shown[t] & 0x7ffff) + size - from) % size < way;
            kept += c ? 0 : n;
        }
        if (c)
            coder_.add(atlas, (uint32_t)t);
        stale_[t] = c || !filled_[next_bank()] || next[t] != shown[t];
    }
    size_t head = cover_headers();
    const size_t room = std::min(free, crk::tile_data_max(w_, h_) - kept);
    size_t data = 0;
    if (any) {
        data = coder_.choose(std::min(limit - head, room));
        fair_bytes_ = head + coder_.bytes_at(kFairPrice);
        least_bytes_ = head + coder_.bytes_at(kLeastPrice);
    }
    const size_t first = coder_.count(), table = tiles() * 4;
    if (behind_ && coder_.price() <= crk::kBestTilePrice && data + table < limit) {
        const size_t most = std::min(limit - table, room);
        std::vector<uint8_t> &coded = coarse_next_;
        coded.assign(tiles(), 0);
        for (size_t i = 0; i < first; i++)
            coded[coder_.tile(i)] = 1;
        for (size_t t = 0; t < tiles(); t++) {
            if (!coarse_[t] || coded[t])
                continue;
            const size_t n = coder_.add(atlas, (uint32_t)t);
            if (data + n > most) {
                coder_.drop_last();
                break;
            }
            data += n;
            stale_[t] = 1;
        }
        if (coder_.count() > first)
            head = cover_headers();
    }
    if (!coder_.count())
        return false;
    if (!whole)
        next = shown;
    filled_[next_bank()] = false;
    coarse_next_ = coarse_;
    data_.resize(data);
    size_t out = 0, run = 0;
    uint32_t used = 0;
    for (size_t i = 0; i < coder_.count(); i++) {
        const uint32_t t = coder_.tile(i), n = coder_.bytes(i) / 4;
        if (used + n > runs_[run].n) {
            runs_[run++].n = used;
            used = 0;
        }
        next[t] = coder_.encode(atlas, i, n ? runs_[run].at + used : 0, data_.data() + out);
        coarse_next_[t] = !coder_.best(i);
        coded_.push_back(t);
        used += n;
        out += n * 4;
    }
    runs_[run].n = used;
    next_cursor_ = runs_[run].at + used - pool_;
    runs_.resize(run + 1);
    bytes_ = data + head;
    return true;
}

size_t TileUpload::write(Graph *g, int buffer, bool *all)
{
    size_t taken = 0;
    auto put = [&](uint32_t x, uint32_t y, uint32_t w, uint32_t h, const uint8_t *px) {
        *all = g->write(buffer, x, y, w, h, px);
        taken += *all ? (size_t)w * h * 4 : 0;
        return *all;
    };
    *all = true;
    const uint8_t *px = data_.data();
    /* A run is the end of a row, whole rows and the start of one. */
    for (const Run &r : runs_)
        for (uint32_t at = r.at, left = r.n; left;) {
            const uint32_t x = at % kTileTexW, rows = x ? 0 : left / kTileTexW;
            const uint32_t w = rows ? kTileTexW : std::min(left, kTileTexW - x), n = rows ? rows * w : w;
            if (!put(x, at / kTileTexW, w, rows ? rows : 1, px))
                return taken;
            at += n;
            left -= n;
            px += (size_t)n * 4;
        }
    const uint8_t *table = reinterpret_cast<const uint8_t *>(table_[next_bank()].data());
    for (const PixelRect &r : headers_)
        if (!put(r.x + next_bank() * across_, r.y, r.w, r.h, crk::pack_rect(table, across_, 4, r, &scratch_)))
            return taken;
    return taken;
}

void TileUpload::commit(bool ok)
{
    if (!ok || coded_.empty())
        return;   /* the bank it was for stays unfilled; or it was for none */
    bank_ = next_bank();
    filled_[bank_] = true;
    cursor_ = next_cursor_;
    for (uint32_t t : coded_)
        changed_[t] = 0;
    coarse_.swap(coarse_next_);
    behind_ = std::memchr(coarse_.data(), 1, tiles()) || std::memchr(changed_.data(), 1, tiles());
}

}  // namespace crs
