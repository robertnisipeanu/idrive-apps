/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Robert Nisipeanu
 * Copyright (C) 2026 IterioDev */
#ifndef CRS_GRAPH_RAMSES_COMMON_H
#define CRS_GRAPH_RAMSES_COMMON_H

#include <cstdint>
#include <cstring>

#include "graph.h"

namespace crs {

/* name appears in src as a whole identifier. */
inline bool mentions(const char *src, const char *name)
{
    const size_t n = std::strlen(name);
    auto ident = [](char c) {
        return c == '_' || (c >= '0' && c <= '9') || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z');
    };
    for (const char *p = std::strstr(src, name); p; p = std::strstr(p + 1, name))
        if ((p == src || !ident(p[-1])) && !ident(p[n]))
            return true;
    return false;
}

const struct {
    const char *name;
    unsigned bit;
} kAttributes[] = {{"a_position", kAttrPosition}, {"a_normal", kAttrNormal}, {"a_texcoord", kAttrTexcoord},
                   {"a_color", kAttrColor}};

constexpr uint32_t kSharedGlyphCapacity = 256;

/* The canvases' copy: the unit quad, v turned over. */
constexpr char kCopyVs[] = "#version 100\nattribute vec2 a_position;\nuniform mat4 u_mvp;\n"
                           "varying vec2 v_p;\nvoid main() {\n    v_p = a_position;\n"
                           "    gl_Position = u_mvp * vec4(a_position, 0.0, 1.0);\n}\n";
constexpr char kCopyFs[] = "#version 100\nprecision mediump float;\nuniform sampler2D u_src;\n"
                           "varying vec2 v_p;\nvoid main() {\n"
                           "    gl_FragColor = texture2D(u_src, vec2(v_p.x, 1.0 - v_p.y));\n}\n";

}  // namespace crs

#endif
