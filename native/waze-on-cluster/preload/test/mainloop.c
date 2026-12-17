// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 sorinacio
/* A stand-in for glib's default main context, as carplay's Qt iterates it
 * on its main thread, and for QCoreApplication::self (cpsize.c drives it):
 *
 *   g_io_channel_unix_new(fd)        a channel of fd
 *   g_io_add_watch(channel, cond, func, data)
 *                                    func(channel, G_IO_IN, data) while fd
 *                                    is readable, until it returns 0
 *   g_timeout_add(ms, func, data)    func(data) every ms, until it returns 0
 *   test_loop_run(ms)                runs them for ms on the thread that
 *                                    calls it, as g_main_context_iteration
 *                                    would there
 *
 * Every other function of glib's is missing. */
#include <poll.h>
#include <pthread.h>
#include <stdlib.h>
#include <time.h>

#define EXPORT __attribute__((visibility("default")))
#define SOURCES 16

EXPORT void *_ZN16QCoreApplication4selfE;

struct source { int fd; void *chan; int (*io)(void *, int, void *); int (*timer)(void *); void *data; long every, due; };
static struct source sources[SOURCES];
static int nsources;
static pthread_mutex_t mu = PTHREAD_MUTEX_INITIALIZER;

static long now_ms(void) {
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return (long)t.tv_sec * 1000 + t.tv_nsec / 1000000;
}

static unsigned add(struct source s) {
    pthread_mutex_lock(&mu);
    unsigned id = 0;
    for (int i = 0; i < nsources && !id; i++) if (!sources[i].io && !sources[i].timer) { sources[i] = s; id = (unsigned)i + 1; }
    if (!id && nsources < SOURCES) { sources[nsources++] = s; id = (unsigned)nsources; }
    pthread_mutex_unlock(&mu);
    return id;
}

EXPORT void *g_io_channel_unix_new(int fd) {
    int *c = malloc(sizeof *c);
    if (c) *c = fd;
    return c;
}

EXPORT unsigned g_io_add_watch(void *chan, int cond, int (*func)(void *, int, void *), void *data) {
    struct source s = { *(int *)chan, chan, func, NULL, data, 0, 0 };
    (void)cond;
    return add(s);
}

EXPORT unsigned g_timeout_add(unsigned ms, int (*func)(void *), void *data) {
    struct source s = { -1, NULL, NULL, func, data, (long)ms, now_ms() + (long)ms };
    return add(s);
}

EXPORT void test_loop_run(long ms) {
    for (long end = now_ms() + ms, t; (t = now_ms()) < end;) {
        struct pollfd p[SOURCES];
        int at[SOURCES], n = 0;
        long wait = end - t;
        pthread_mutex_lock(&mu);
        for (int i = 0; i < nsources; i++) {
            if (sources[i].io) { p[n].fd = sources[i].fd; p[n].events = POLLIN; p[n].revents = 0; at[n++] = i; }
            if (sources[i].timer && sources[i].due - t < wait) wait = sources[i].due - t;
        }
        pthread_mutex_unlock(&mu);
        if (poll(p, (nfds_t)n, (int)(wait > 0 ? wait : 0)) < 0) continue;
        for (int k = 0; k < n; k++) {
            if (!(p[k].revents & POLLIN)) continue;
            struct source s = sources[at[k]];
            if (!s.io(s.chan, 1, s.data)) { pthread_mutex_lock(&mu); sources[at[k]].io = NULL; pthread_mutex_unlock(&mu); }
        }
        t = now_ms();
        for (int i = 0; i < nsources; i++) {
            struct source s = sources[i];
            if (!s.timer || s.due > t) continue;
            sources[i].due = t + s.every;
            if (!s.timer(s.data)) { pthread_mutex_lock(&mu); sources[i].timer = NULL; pthread_mutex_unlock(&mu); }
        }
    }
}
