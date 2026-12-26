/* SPDX-License-Identifier: MPL-2.0
 * Copyright (C) 2026 Robert Nisipeanu */
/* A moving picture as 16x16 tiles in a persistent RGBA8 Texture2DBuffer,
 * drawn by a GLSL ES 3.00 shader (VideoConfig pan_blocks, where the display
 * draws 3.00).
 *
 * The texture is kTileTexW texels wide. Its first tiles_down(h) rows hold two
 * banks of tile headers side by side, one texel a tile, laid out as the
 * picture is; u_bank picks the bank drawn. The rows below are the pool the
 * headers point into. A texel is one little-endian 32-bit word.
 *
 * A header is a flat tile, bit 31 set and its Y, U and V in bits 0-23, or
 * the texel its data starts at (bits 0-18) and the kinds of its four 8x8
 * quarters, 3 bits each from bit 19: top left, top right, bottom left,
 * bottom right. The quarters' data follow each other in that order:
 *
 *   kFlat     4 B  one colour: Y U V
 *   kEdge     8 B  two colours each side of a straight edge
 *   kLine1   16 B  two colours, a 1-bit place between them for each pixel
 *   kLine2   24 B  the same with 2 bits
 *   kLine3   32 B  the same with 3 bits
 *   kSplit   48 B  four 4x4 parts of 12 B, each two colours and 3 bits a pixel
 *   kChroma1 44 B  every chroma sample, and luma as kLine1's
 *   kChroma3 60 B  every chroma sample, and luma as kLine3's
 *
 * Two colours are Y0 U0 V0 Y1 U1 V1; the places follow from bit 48, row by
 * row, the left pixel lowest. A chroma kind has 16 U and 16 V samples, then
 * Y0 Y1 and the places from bit 16 of that texel. An edge's last two bytes
 * are its direction and offset: with a = byte 6 - 128, b = 128 - |a| and
 * c = byte 7 - 128, pixel (x, y) of the quarter is
 * clamp(a (2x - 7) + b (2y - 7) + 8 c + 128, 0, 256) / 256 of the way from
 * the first colour to the second.
 *
 * Colours are full-range BT.601 YUV, as the atlas's (yuv_atlas.h). Chroma
 * samples are upsampled where the atlas shader sites them, inside their
 * quarter. A picture whose sides are not multiples of 16 is coded as if its
 * last column and row went on. */
#ifndef CRK_VIDEO_TILES_H
#define CRK_VIDEO_TILES_H

#include <stddef.h>
#include <stdint.h>
#include <string>
#include <vector>

namespace crk {

constexpr uint32_t kVideoTile = 16;
constexpr uint32_t kTileTexW = 256;
constexpr uint32_t kFlatTile = 1u << 31;
/* The price (TileCoder) past which a better tile is not worth its bytes. */
constexpr float kBestTilePrice = 8;

inline uint32_t tiles_across(uint32_t w) { return (w + kVideoTile - 1) / kVideoTile; }
inline uint32_t tiles_down(uint32_t h) { return (h + kVideoTile - 1) / kVideoTile; }
/* The most data a picture's tiles hold together: half a byte a pixel. */
inline size_t tile_data_max(uint32_t w, uint32_t h) { return (size_t)tiles_across(w) * tiles_down(h) * 128; }
/* The texture's rows: the headers, and a pool of two pictures' data, so a
 * new one never needs the texels of the one shown. */
inline uint32_t tile_tex_h(uint32_t w, uint32_t h)
{
    return tiles_down(h) + (uint32_t)((2 * tile_data_max(w, h) / 4 + kTileTexW - 1) / kTileTexW);
}
/* Bytes of the data header points at; 0 for a flat tile. */
uint32_t tile_data_bytes(uint32_t header);

/* The shader's part that reads the tiles: vec3 tile_rgb(ivec2 p), the
 * picture's colour at pixel p, 0 to 1. u_image the texture, sampled nearest;
 * u_size the picture's w x h; u_bank the header bank. It starts with the
 * #version line. */
extern const char *const kTileShaderLibrary;
/* The fragment shader over a whole quad, u_opacity as the atlas shader's. */
std::string tile_fragment_shader();

/* CPU twin of tile_rgb(): the w x h x 3 bytes it draws from the texture. */
void tiles_to_rgb(const uint8_t *texture, uint32_t w, uint32_t h, unsigned bank, uint8_t *out);

/* Codes tiles of one picture size within a byte limit. The error a kind
 * leaves is measured for each quarter; a price in squared error a byte then
 * picks each tile's kinds, and the lowest price whose data fit the limit is
 * used, down to kBestTilePrice. */
class TileCoder {
public:
    /* simd: the SSE4.1 path where there is one; both give the same bytes. */
    TileCoder(uint32_t w, uint32_t h, bool simd = true);

    /* Starts a picture. One like the last is priced no lower than about a
     * quarter of its price, so what only a lower one would code is not
     * measured. */
    void clear(bool like_last = true);
    /* Measures tile t (row by row, each once) of the atlas; its data's bytes
     * at the least price. */
    size_t add(const uint8_t *atlas, uint32_t t);
    void drop_last() { count_--; }
    size_t count() const { return count_; }

    /* Chooses the kinds of the tiles added so their data take at most limit
     * bytes; what they take. A limit of 0 makes every tile flat. */
    size_t choose(size_t limit);
    /* The price choose() settled on. */
    float price() const { return price_; }
    /* No price would code the i-th tile better than it was chosen. */
    bool best(size_t i) const;
    /* What the tiles' data take at a price. */
    size_t bytes_at(float price) const;

    /* The i-th tile added, as chosen: which it is, its data's bytes, and
     * those bytes written to out; its header with the data at texel at. */
    uint32_t tile(size_t i) const { return tiles_[i].t; }
    uint32_t bytes(size_t i) const { return tiles_[i].bytes; }
    uint32_t encode(const uint8_t *atlas, size_t i, uint32_t at, uint8_t *out) const;

private:
    struct Tile {
        float error[8][4];    /* by kind and quarter */
        float flat_error;     /* of one colour for the whole tile */
        uint32_t t;
        uint32_t bytes;       /* chosen: 0 for a flat tile */
        uint8_t mean[4][3];
        uint8_t flat[3];
        uint8_t kind[4];
    };
    template <class Ops> void measure(const uint8_t *atlas, Tile *d) const;
    size_t price_tile(const Tile &t, float price, uint8_t kind[4]) const;

    uint32_t w_, h_;
    bool simd_;
    float price_ = kBestTilePrice, least_ = kBestTilePrice;
    std::vector<Tile> tiles_;
    size_t count_ = 0;
};

}  // namespace crk

#endif
