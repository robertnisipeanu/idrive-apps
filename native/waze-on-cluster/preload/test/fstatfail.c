// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
/* A library preloaded after libwocpatch.so whose fstat fails (EIO) for the
 * fd WOC_TEST_FSTAT_FAIL names, read at each call; every other call goes to
 * the C library. glibc 2.27 programs call __fxstat, newer ones fstat. */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <stdlib.h>

static int fails(int fd) {
    const char *f = getenv("WOC_TEST_FSTAT_FAIL");
    if (!f || atoi(f) != fd) return 0;
    errno = EIO;
    return 1;
}

#define FXSTAT(name)                                                                   \
    int name(int ver, int fd, void *st) {                                              \
        static int (*real)(int, int, void *);                                          \
        if (fails(fd)) return -1;                                                      \
        if (!real) real = (int (*)(int, int, void *))dlsym(RTLD_NEXT, #name);          \
        if (!real) { errno = ENOSYS; return -1; }                                      \
        return real(ver, fd, st);                                                      \
    }
#define FSTAT(name)                                                                    \
    int name(int fd, void *st) {                                                       \
        static int (*real)(int, void *);                                               \
        if (fails(fd)) return -1;                                                      \
        if (!real) real = (int (*)(int, void *))dlsym(RTLD_NEXT, #name);               \
        if (!real) { errno = ENOSYS; return -1; }                                      \
        return real(fd, st);                                                           \
    }
FXSTAT(__fxstat)
FXSTAT(__fxstat64)
FSTAT(fstat)
FSTAT(fstat64)
