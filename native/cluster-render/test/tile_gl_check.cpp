/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Robert Nisipeanu */
/* The video tiles' shaders (video_tiles.h) drawn by a GLES 3 context on the
 * host (host_gl.h), as the service draws them, against their CPU twin: the
 * whole picture from either bank at sizes that are not multiples of 16, a
 * part of a composite's canvas, and a host's edge. Skipped, and says so,
 * where the host has no GLES 3; failed instead with CR_REQUIRE_GL set (CI). */
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <vector>

#include "graph.h"
#include "host_gl.h"
#include "tile_pictures.h"
#include "video_composite.h"
#include "video_tiles.h"

namespace {

typedef std::vector<uint8_t> Bytes;
int failures = 0;

void ok(const char *what, bool good)
{
    std::printf("%s %s\n", good ? "ok  " : "FAIL", what);
    failures += !good;
}

/* Two pictures' tiles in one texture, one a bank. */
Bytes texture_of(const Bytes &first, const Bytes &second, uint32_t w, uint32_t h, size_t limit)
{
    const uint32_t across = crk::tiles_across(w), n = across * crk::tiles_down(h);
    Bytes t((size_t)crk::kTileTexW * crk::tile_tex_h(w, h) * 4, 0);
    uint32_t at = crk::tiles_down(h) * crk::kTileTexW;
    for (uint32_t bank = 0; bank < 2; bank++) {
        const Bytes &p = bank ? second : first;
        crk::TileCoder c(w, h);
        c.clear();
        for (uint32_t i = 0; i < n; i++)
            c.add(p.data(), i);
        c.choose(limit);
        for (uint32_t i = 0; i < n; i++) {
            const uint32_t header = c.encode(p.data(), i, at, &t[(size_t)at * 4]);
            std::memcpy(&t[(size_t)(i / across * crk::kTileTexW + i % across + bank * across) * 4], &header, 4);
            at += c.bytes(i) / 4;
        }
    }
    return t;
}

struct Uniform {
    const char *name;
    std::vector<float> v;
};

/* The quad's picture, vw x vh RGBA, rows from the top. */
Bytes draw(const std::string &fs, const Bytes &tex, uint32_t w, uint32_t h, uint32_t vw, uint32_t vh,
           const std::vector<Uniform> &uniforms)
{
    const unsigned prog = program(crs::kQuadVertexShader300, fs);
    if (!prog)
        return Bytes();
    gl<void (*)(unsigned)>("glUseProgram")(prog);
    auto loc = [&](const char *name) { return gl<int (*)(unsigned, const char *)>("glGetUniformLocation")(prog, name); };
    const unsigned target = texture((int)vw, (int)vh, GL_RGBA, nullptr);
    unsigned fbo = 0;
    gl<void (*)(int, unsigned *)>("glGenFramebuffers")(1, &fbo);
    gl<void (*)(unsigned, unsigned)>("glBindFramebuffer")(GL_FRAMEBUFFER, fbo);
    gl<void (*)(unsigned, unsigned, unsigned, unsigned, int)>("glFramebufferTexture2D")(
        GL_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, GL_TEXTURE_2D, target, 0);
    texture((int)crk::kTileTexW, (int)crk::tile_tex_h(w, h), GL_RGBA, tex.data());
    const float mvp[16] = {2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 1, 0, -1, -1, 0, 1};
    gl<void (*)(int, int, unsigned char, const float *)>("glUniformMatrix4fv")(loc("u_mvp"), 1, 0, mvp);
    gl<void (*)(int, int)>("glUniform1i")(loc("u_image"), 0);
    const char *const set[] = {"glUniform1fv", "glUniform2fv", "", "glUniform4fv"};
    for (const Uniform &u : uniforms)
        gl<void (*)(int, int, const float *)>(set[u.v.size() - 1])(loc(u.name), 1, u.v.data());
    gl<void (*)(int, int, int, int)>("glViewport")(0, 0, (int)vw, (int)vh);
    const float quad[8] = {0, 0, 1, 0, 0, 1, 1, 1};
    gl<void (*)(unsigned, int, unsigned, unsigned char, int, const void *)>("glVertexAttribPointer")(0, 2, GL_FLOAT, 0, 0,
                                                                                                    quad);
    gl<void (*)(unsigned)>("glEnableVertexAttribArray")(0);
    gl<void (*)(unsigned, int, int)>("glDrawArrays")(5 /* GL_TRIANGLE_STRIP */, 0, 4);
    Bytes px((size_t)vw * vh * 4), out(px.size());
    gl<void (*)(unsigned, int)>("glPixelStorei")(GL_PACK_ALIGNMENT, 1);
    gl<void (*)(int, int, int, int, unsigned, unsigned, void *)>("glReadPixels")(0, 0, (int)vw, (int)vh, GL_RGBA,
                                                                                  GL_UNSIGNED_BYTE, px.data());
    for (uint32_t y = 0; y < vh; y++)   /* GL's rows from the bottom */
        std::memcpy(&out[(size_t)y * vw * 4], &px[(size_t)(vh - 1 - y) * vw * 4], (size_t)vw * 4);
    return out;
}

Bytes twin(const Bytes &tex, uint32_t w, uint32_t h, unsigned bank)
{
    Bytes rgb((size_t)w * h * 3);
    crk::tiles_to_rgb(tex.data(), w, h, bank, rgb.data());
    return rgb;
}

/* The largest difference between the drawn picture and the twin's at (x, y)
 * on; 256 when nothing was drawn. */
int worst(const Bytes &got, const Bytes &want, uint32_t w, uint32_t vw, uint32_t vh, uint32_t x, uint32_t y)
{
    int d = got.empty() ? 256 : 0;
    for (uint32_t r = 0; r < vh && !got.empty(); r++)
        for (uint32_t c = 0; c < vw; c++)
            for (int k = 0; k < 3; k++)
                d = std::max(d, std::abs(got[((size_t)r * vw + c) * 4 + k] - want[((size_t)(y + r) * w + x + c) * 3 + k]));
    return d;
}

}  // namespace

int main()
{
    std::string why;
    if (!context(&why) || !es3) {
        const char *const say = why.empty() ? "no GLES 3 context" : why.c_str();
        if (std::getenv("CR_REQUIRE_GL")) {
            std::printf("FAIL tile GL: %s, and CR_REQUIRE_GL is set\n", say);
            return 1;
        }
        std::printf("skip tile_gl_check: %s: the tile shaders are not drawn on this host\n", say);
        return 0;
    }
    const uint32_t sizes[][2] = {{1088, 480}, {1920, 720}, {68, 34}, {700, 242}};
    for (const auto &s : sizes) {
        const uint32_t w = s[0], h = s[1];
        Bytes noise = map_picture(w, h, 9);
        for (size_t i = 0; i < noise.size(); i += 7)
            noise[i] = (uint8_t)(i * 2654435761u >> 24);
        const Bytes t = texture_of(map_picture(w, h, 4), noise, w, h, crk::tile_data_max(w, h) / 2);
        const std::vector<float> size{(float)w, (float)h};
        for (unsigned bank = 0; bank < 2; bank++) {
            const Bytes got = draw(crk::tile_fragment_shader(), t, w, h, w, h,
                                   {{"u_size", size}, {"u_bank", {(float)bank}}, {"u_opacity", {1}}});
            const int d = worst(got, twin(t, w, h, bank), w, w, h, 0, 0);
            char b[120];
            std::snprintf(b, sizeof b, "tile GL: %ux%u, bank %u: at most %d levels off the twin", w, h, bank, d);
            ok(b, d <= 1);
        }
    }
    const uint32_t w = 700, h = 242;
    const std::vector<float> size{(float)w, (float)h};
    const Bytes t = texture_of(map_picture(w, h, 4), map_picture(w, h, 5), w, h, crk::tile_data_max(w, h));
    const Bytes want = twin(t, w, h, 1);
    const Bytes part = draw(crs::tile_view_shader(), t, w, h, 318, 100,
                            {{"u_size", size}, {"u_bank", {1}}, {"u_opacity", {1}}, {"u_view", {202, 66, 318, 100}}});
    ok("tile GL: a source's part of a composite's canvas", worst(part, want, w, 318, 100, 202, 66) <= 1);
    /* An edge past the bottom: row 239 of the picture, not blurred or
     * darkened, on 20 rows. */
    const Bytes edge = draw(crs::edge_tile_shader(), t, w, h, w, 20,
                            {{"u_size", size}, {"u_bank", {1}}, {"u_opacity", {1}}, {"u_edge", {239.5f, 0, 20, 0}},
                             {"u_look", {0, 0}}});
    int d = edge.empty() ? 256 : 0;
    for (uint32_t y = 0; y < 20 && !edge.empty(); y++)
        d = std::max(d, worst(Bytes(edge.begin() + (long)(y * w * 4), edge.begin() + (long)((y + 1) * w * 4)), want, w, w, 1, 0, 239));
    ok("tile GL: a host's edge repeats its row of the picture", d <= 1);
    /* Blurred: near the mean of the row where the picture is flat enough. */
    const Bytes blurred = draw(crs::edge_tile_shader(), t, w, h, w, 20,
                               {{"u_size", size}, {"u_bank", {1}}, {"u_opacity", {1}}, {"u_edge", {239.5f, 0, 20, 0}},
                                {"u_look", {0, 40}}});
    double a = 0, b = 0;
    for (uint32_t x = 100; x < 600 && !blurred.empty(); x++) {
        a += blurred[x * 4 + 1];
        b += edge[x * 4 + 1];
    }
    ok("tile GL: and blurs it", !blurred.empty() && std::abs(a - b) / 500 < 12);
    std::printf(failures ? "%d FAILED\n" : "all ok\n", failures);
    return failures ? 1 : 0;
}
