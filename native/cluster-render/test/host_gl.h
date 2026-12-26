/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Robert Nisipeanu */
/* A GLES context on the host for the checks that draw the service's own
 * shaders: Mesa's software renderer, through EGL loaded at run time. */
#ifndef CRS_TEST_HOST_GL_H
#define CRS_TEST_HOST_GL_H

#include <dlfcn.h>

#include <cstdio>
#include <string>

typedef void *(*GetProc)(const char *);
static GetProc get_proc = nullptr;
static bool es3 = false;   /* the context is GLES 3 */

template <typename F> F gl(const char *name) { return (F)get_proc(name); }

/* A surfaceless GLES 2 context, current; false when there is none. */
inline bool context(std::string *why)
{
    void *egl = dlopen("libEGL.so.1", RTLD_NOW);
    if (!egl) {
        *why = "no libEGL.so.1";
        return false;
    }
    get_proc = (GetProc)dlsym(egl, "eglGetProcAddress");
    typedef void *Display;
    auto platform_display = (Display(*)(unsigned, void *, const int *))get_proc("eglGetPlatformDisplayEXT");
    auto initialize = (unsigned (*)(Display, int *, int *))dlsym(egl, "eglInitialize");
    auto bind_api = (unsigned (*)(unsigned))dlsym(egl, "eglBindAPI");
    auto choose = (unsigned (*)(Display, const int *, void **, int, int *))dlsym(egl, "eglChooseConfig");
    auto create = (void *(*)(Display, void *, void *, const int *))dlsym(egl, "eglCreateContext");
    auto make_current = (unsigned (*)(Display, void *, void *, void *))dlsym(egl, "eglMakeCurrent");
    Display d = platform_display ? platform_display(0x31DD /* EGL_PLATFORM_SURFACELESS_MESA */, nullptr, nullptr)
                                 : nullptr;
    int major = 0, minor = 0;
    if (!d || !initialize || !initialize(d, &major, &minor)) {
        *why = "no surfaceless EGL display";
        return false;
    }
    bind_api(0x30A0 /* EGL_OPENGL_ES_API */);
    const int config_attrs[] = {0x3040 /* EGL_RENDERABLE_TYPE */, 4 /* EGL_OPENGL_ES2_BIT */, 0x3038};
    void *config = nullptr;
    int n = 0;
    choose(d, config_attrs, &config, 1, &n);
    /* GLES 3 where the host has it (it draws GLSL ES 1.00 too), else 2 */
    const int es3_attrs[] = {0x3098 /* EGL_CONTEXT_CLIENT_VERSION */, 3, 0x3038};
    const int es2_attrs[] = {0x3098, 2, 0x3038};
    void *c = create(d, n ? config : nullptr, nullptr, es3_attrs);
    es3 = c != nullptr;
    if (!c)
        c = create(d, n ? config : nullptr, nullptr, es2_attrs);
    if (!c || !make_current(d, nullptr, nullptr, c)) {
        *why = "no GLES 2 context";
        return false;
    }
    return true;
}

const unsigned GL_FRAGMENT_SHADER = 0x8B30, GL_VERTEX_SHADER = 0x8B31, GL_COMPILE_STATUS = 0x8B81,
               GL_LINK_STATUS = 0x8B82, GL_TEXTURE_2D = 0x0DE1, GL_LUMINANCE = 0x1909, GL_RGBA = 0x1908,
               GL_UNSIGNED_BYTE = 0x1401, GL_TEXTURE_MIN_FILTER = 0x2801, GL_TEXTURE_MAG_FILTER = 0x2800,
               GL_TEXTURE_WRAP_S = 0x2802, GL_TEXTURE_WRAP_T = 0x2803, GL_LINEAR = 0x2601,
               GL_CLAMP_TO_EDGE = 0x812F, GL_FRAMEBUFFER = 0x8D40, GL_COLOR_ATTACHMENT0 = 0x8CE0,
               GL_FRAMEBUFFER_COMPLETE = 0x8CD5, GL_COLOR_BUFFER_BIT = 0x4000, GL_FLOAT = 0x1406,
               GL_TRIANGLES = 0x0004, GL_UNPACK_ALIGNMENT = 0x0CF5, GL_PACK_ALIGNMENT = 0x0D05, GL_BLEND = 0x0BE2,
               GL_ONE = 1, GL_ONE_MINUS_SRC_ALPHA = 0x0303, GL_UNSIGNED_SHORT = 0x1403;

inline unsigned shader(unsigned kind, const char *src)
{
    const unsigned s = gl<unsigned (*)(unsigned)>("glCreateShader")(kind);
    gl<void (*)(unsigned, int, const char *const *, const int *)>("glShaderSource")(s, 1, &src, nullptr);
    gl<void (*)(unsigned)>("glCompileShader")(s);
    int good = 0;
    gl<void (*)(unsigned, unsigned, int *)>("glGetShaderiv")(s, GL_COMPILE_STATUS, &good);
    if (!good) {
        char log[1024] = {};
        gl<void (*)(unsigned, int, int *, char *)>("glGetShaderInfoLog")(s, sizeof log, nullptr, log);
        std::printf("     %s\n", log);
    }
    return good ? s : 0;
}

/* A program of the service's, linked; 0 when it does not compile. */
inline unsigned program(const std::string &vs_src, const std::string &fs_src)
{
    const unsigned vs = shader(GL_VERTEX_SHADER, vs_src.c_str());
    const unsigned fs = shader(GL_FRAGMENT_SHADER, fs_src.c_str());
    if (!vs || !fs)
        return 0;
    const unsigned prog = gl<unsigned (*)()>("glCreateProgram")();
    gl<void (*)(unsigned, unsigned)>("glAttachShader")(prog, vs);
    gl<void (*)(unsigned, unsigned)>("glAttachShader")(prog, fs);
    gl<void (*)(unsigned, unsigned, const char *)>("glBindAttribLocation")(prog, 0, "a_position");
    gl<void (*)(unsigned, unsigned, const char *)>("glBindAttribLocation")(prog, 1, "a_texcoord");
    gl<void (*)(unsigned)>("glLinkProgram")(prog);
    int linked = 0;
    gl<void (*)(unsigned, unsigned, int *)>("glGetProgramiv")(prog, GL_LINK_STATUS, &linked);
    return linked ? prog : 0;
}

inline unsigned texture(int tw, int th, unsigned format, const void *px)
{
    unsigned t = 0;
    gl<void (*)(int, unsigned *)>("glGenTextures")(1, &t);
    gl<void (*)(unsigned, unsigned)>("glBindTexture")(GL_TEXTURE_2D, t);
    gl<void (*)(unsigned, int)>("glPixelStorei")(GL_UNPACK_ALIGNMENT, 1);
    gl<void (*)(unsigned, int, int, int, int, int, unsigned, unsigned, const void *)>("glTexImage2D")(
        GL_TEXTURE_2D, 0, (int)format, tw, th, 0, format, GL_UNSIGNED_BYTE, px);
    auto param = gl<void (*)(unsigned, unsigned, int)>("glTexParameteri");
    param(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_LINEAR);
    param(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_LINEAR);
    param(GL_TEXTURE_2D, GL_TEXTURE_WRAP_S, GL_CLAMP_TO_EDGE);
    param(GL_TEXTURE_2D, GL_TEXTURE_WRAP_T, GL_CLAMP_TO_EDGE);
    return t;
}

#endif
