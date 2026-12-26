/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Robert Nisipeanu */
#include "map_upload.h"

#include <algorithm>
#include <cstring>

#include "level_round.h"

namespace crs {
using crk::PixelRect;
using crk::UploadPlan;

namespace {

size_t area(const PixelRect &r) { return (size_t)r.w * r.h; }

/* Find just the bytes whose rounded levels differ. Once both horizontal edges are reached,
 * only the bottom still needs finding. */
PixelRect bounds(const uint8_t *a, const uint8_t *b, uint32_t w, PixelRect r, unsigned bits)
{
    const crk::LevelRound round(bits);
    uint32_t left = r.x + r.w, right = r.x, top = r.y + r.h, bottom = r.y;
    for (uint32_t y = r.y; y < r.y + r.h; ++y) {
        const size_t i = (size_t)y * w;
        if (crk::same_levels(a + i + r.x, b + i + r.x, r.w, bits))
            continue;
        top = std::min(top, y);
        bottom = y + 1;
        uint32_t x = r.x, end = x + r.w;
        while (x < left && round(a[i + x]) == round(b[i + x]))
            ++x;
        left = x;
        while (end > right && round(a[i + end - 1]) == round(b[i + end - 1]))
            --end;
        right = end;
    }
    if (top >= bottom)
        return {};
    // R8 rows must also work with the default four-byte GL unpack alignment.
    left &= ~3u;
    right = (right + 3u) & ~3u;
    return {left, top, right - left, bottom - top};
}

constexpr size_t kRectCost = 64;   // estimated per-write overhead, only for comparing plans
constexpr size_t kMaxWrites = 64;

void split(const uint8_t *a, const uint8_t *b, uint32_t w, uint32_t h, PixelRect r, unsigned bits, UploadPlan *out)
{
    const size_t first = out->rects.size();
    size_t bytes = 0;
    for (uint32_t y = r.y; y < r.y + r.h;) {
        const uint32_t tile = y < h ? 32 : 16;
        uint32_t end = std::min(r.y + r.h, y + tile - y % tile);
        if (y < h)
            end = std::min(end, h);
        for (uint32_t x = r.x; x < r.x + r.w;) {
            uint32_t next = std::min(r.x + r.w, x + tile - x % tile);
            if (y >= h && x < w / 2)
                next = std::min(next, w / 2);
            PixelRect q = bounds(a, b, w, {x, y, next - x, end - y}, bits);
            if (q.w) {
                out->rects.push_back(q);
                bytes += area(q);
            }
            x = next;
        }
        y = end;
    }
    if (bytes + (out->rects.size() - first) * kRectCost >= area(r) + kRectCost) {
        out->rects.resize(first);
        out->rects.push_back(r);
        bytes = area(r);
    }
    out->bytes += bytes;
}

}  // namespace

void trim_map(UploadPlan *plan, const uint8_t *shown, const uint8_t *frame, uint32_t w, uint32_t h,
              unsigned level_bits)
{
    if (plan->whole)
        return;
    UploadPlan small;
    plan->bytes = 0;
    for (PixelRect &r : plan->rects) {
        r = bounds(shown, frame, w, r, level_bits);
        if (!r.w)
            continue;
        plan->bytes += area(r);
        if (small.rects.size() > kMaxWrites)
            continue;
        if (area(r) <= 128 * 128 && w % 8 == 0)
            split(shown, frame, w, h, r, level_bits, &small);
        else {
            small.rects.push_back(r);
            small.bytes += area(r);
        }
    }
    if (small.rects.size() > kMaxWrites) {
        plan->rects.erase(std::remove_if(plan->rects.begin(), plan->rects.end(),
                                         [](PixelRect r) { return !r.w; }), plan->rects.end());
    } else {
        plan->rects.swap(small.rects);
        plan->bytes = small.bytes;
    }
}

size_t MapUpload::encode(const Bytes &blocks, size_t limit)
{
    dictionary_.resize(kBytes);
    lookup_.assign(kTable, 0);
    size_t end = kIndices;
    for (size_t i = 0; i < kBytes; i += 8) {
        uint64_t key;
        std::memcpy(&key, &blocks[i], 8);
        uint16_t pos = (uint16_t)(((key ^ (key >> 31)) * 11400714819323198485ull) >> 48);
        unsigned probes = 0;
        while (lookup_[pos] && std::memcmp(&dictionary_[kIndices + (lookup_[pos] - 1) * 8], &blocks[i], 8)) {
            if (++probes == 32)
                return 0;
            ++pos;
        }
        if (!lookup_[pos]) {
            if (end + 8 > limit)
                return 0;
            lookup_[pos] = (uint16_t)((end - kIndices) / 8 + 1);
            std::memcpy(&dictionary_[end], &blocks[i], 8);
            end += 8;
        }
        const unsigned id = lookup_[pos] - 1;
        dictionary_[i / 4] = (uint8_t)id;
        dictionary_[i / 4 + 1] = (uint8_t)(id >> 8);
    }
    const size_t padded = (end + kRow - 1) / kRow * kRow;
    std::fill(dictionary_.begin() + end, dictionary_.begin() + padded, 0);
    return padded;
}

// A partial write addresses 8-byte blocks in the destination bank. An
// indexed image can use a shorter prefix than its predecessor.
static UploadPlan changes(const MapUpload::Bytes &before, const MapUpload::Bytes &after, size_t bytes)
{
    const uint32_t rows = (uint32_t)(bytes / MapUpload::kRow);
    if (before.size() >= bytes) {
        for (unsigned tile : {4u, 8u, 16u, 32u}) {
            crk::UploadPlanner planner(272, rows, 8, tile, tile);
            UploadPlan delta = planner.plan(before.data(), after.data(), 0, nullptr, nullptr, false);
            if (delta.rects.size() > kMaxWrites)
                continue;
            for (PixelRect &r : delta.rects) {
                r.x *= 2;
                r.w *= 2;
            }
            if (delta.bytes + delta.rects.size() * kRectCost < bytes)
                return delta;
            break;
        }
    }
    UploadPlan p;
    p.bytes = bytes;
    p.rects.push_back({0, 0, 544, rows});
    return p;
}

UploadPlan MapUpload::plan(Bytes &blocks, unsigned bank, bool index)
{
    Bank &dst = banks_[bank];
    UploadPlan p = changes(dst.bytes, blocks, kBytes);
    const size_t cost = p.bytes + kRectCost * p.rects.size();
    const size_t limit = std::min(cost - cost / 16, kBytes - kRow);
    const size_t n = index && limit > kIndices ? encode(blocks, limit) : 0;
    dst.indexed = n && n <= limit;
    if (dst.indexed) {
        p = changes(dst.bytes, dictionary_, n);
        dictionary_.resize(n);
        dst.bytes.swap(dictionary_);
    } else {
        dst.bytes.swap(blocks);
    }
    return p;
}

void MapUpload::commit(unsigned bank, bool ok)
{
    if (!ok) {
        banks_[bank].bytes.clear();
        banks_[bank].indexed = false;
    }
}

void MapUpload::reset()
{
    for (Bank &b : banks_) {
        b.bytes.clear();
        b.indexed = false;
    }
}
}  // namespace crs
