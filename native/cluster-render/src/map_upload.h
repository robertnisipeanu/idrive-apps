/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Robert Nisipeanu */
#ifndef CRS_MAP_UPLOAD_H
#define CRS_MAP_UPLOAD_H

#include "dirty_tiles.h"

namespace crs {

/* Split only the exact planner's writes, down to the levels that differ once
 * rounded by level_bits as the planner rounds them. Hidden tiles and the
 * noise filter's decisions belong to that planner. */
void trim_map(crk::UploadPlan *plan, const uint8_t *shown, const uint8_t *frame, uint32_t w, uint32_t h,
              unsigned level_bits = 0);

class MapUpload {
public:
    using Bytes = std::vector<uint8_t>;
    /* An indexed bank has the same physical size and sampling as a direct
     * bank. The first 30 rows address the following rows in 8-byte units. */
    static constexpr size_t kTable = 65536;
    static constexpr size_t kRow = 544 * 4;
    static constexpr size_t kIndices = 30 * kRow;
    static constexpr size_t kBytes = 120 * kRow;

    crk::UploadPlan plan(Bytes &blocks, unsigned bank, bool index);
    void commit(unsigned bank, bool ok);
    bool indexed(unsigned bank) const { return banks_[bank].indexed; }
    void reset();
    const Bytes &pixels(unsigned bank) const { return banks_[bank].bytes; }

private:
    struct Bank {
        Bytes bytes;
        bool indexed = false;
    };
    Bank banks_[2];
    Bytes dictionary_;
    std::vector<uint16_t> lookup_;
    size_t encode(const Bytes &blocks, size_t limit);
};

}  // namespace crs
#endif
