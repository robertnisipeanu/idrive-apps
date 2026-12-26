/* SPDX-License-Identifier: MPL-2.0
 * Copyright (C) 2026 Robert Nisipeanu */
/* A level rounded to the nearest multiple of 2^bits, bits 0-3, 255 staying
 * 255 (yuv_atlas.h round_levels()). */
#ifndef CRK_LEVEL_ROUND_H
#define CRK_LEVEL_ROUND_H

#include <stdint.h>

#if defined(__SSE2__)
#include <emmintrin.h>
#endif

namespace crk {

struct LevelRound {
    unsigned half, keep;
    explicit LevelRound(unsigned bits) : half(bits ? 1u << (bits - 1) : 0), keep(~((1u << bits) - 1u)) {}
    uint8_t operator()(unsigned v) const
    {
        v = (v + half) & keep;
        return (uint8_t)(v > 255 ? 255 : v);
    }
};

#if defined(__SSE2__)
/* On 16 levels, bits 1-3. */
struct LevelRound16 {
    __m128i half, keep, top;
    explicit LevelRound16(unsigned bits)
        : half(_mm_set1_epi8((char)(1u << (bits - 1)))), keep(_mm_set1_epi8((char)~((1u << bits) - 1u))),
          top(_mm_set1_epi8((char)(256 - (1u << (bits - 1)))))
    {
    }
    __m128i operator()(__m128i v) const
    {
        /* A byte of at least 256 - half rounds past 255: it is 255. */
        const __m128i over = _mm_cmpeq_epi8(_mm_max_epu8(v, top), v);
        return _mm_or_si128(_mm_and_si128(_mm_add_epi8(v, half), keep), over);
    }
};
#endif

}  // namespace crk

#endif
