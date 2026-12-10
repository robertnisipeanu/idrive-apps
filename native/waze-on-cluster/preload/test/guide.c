// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
/* The program preload_test.sh drives libwocpatch.so's CarPlay hook with: it
 * plays carplay against the Cinemo stand-in (cinemo.c). It binds
 * $WOC_GUIDANCE_SOCKET, makes the session (CinemoCreateIAP), opens it with
 * a configuration whose 0x78 is its route guidance object (a 5-slot vtable:
 * the three callbacks, each returning 1 and counting its calls, and two
 * destructors), then prints:
 *   open <Open's result hex> update <n> maneuver <n> lane <n>
 *   session <hooked|stock> guidance <hooked|stock>
 * (hooked: its vtable is a copy on the heap, in no loaded object) and a
 * line per datagram it received:
 *   update state <s> dist <text> units <u> road <road> list <i,i,...>
 *   maneuver <index> type <t> road <road> dist <text> exit <angle|->
 * With `guide twice` it opens a second session the same way and prints its
 * first line and datagrams too (each session's read before the next, so a
 * socket queue of 10 holds them).
 *
 * `guide real [seconds]` plays carplay against the unit's own SDK: it binds
 * nothing (waze-on-cluster listens), sets the SDK up as carplay does
 * (CinemoCreateConfig, then the configuration's SetPluginDirectory, slot
 * 23, with /usr/lib/cinemo and LoadOptions, slot 17, with
 * /etc/cinemo/cinemo_options.xml; "config <r> <r> <r>"), makes and opens
 * the session as above,
 * then calls the route guidance object's callbacks itself as the SDK does
 * for a phone's route (iap_structs.h drive_route), prints the two lines
 * above with CinemoCreateIAP's result first ("create <r>"), and waits the
 * seconds given before it ends. `guide real <seconds> listen` binds
 * $WOC_GUIDANCE_SOCKET itself and prints the datagrams too. */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

#include "iap_structs.h"

int CinemoCreateIAP(void **out);

static int calls[3];
static long cb_update(void *self, const void *s) { (void)self; (void)s; calls[0]++; return 1; }
static long cb_maneuver(void *self, const void *s) { (void)self; (void)s; calls[1]++; return 1; }
static long cb_lane(void *self, const void *s) { (void)self; (void)s; calls[2]++; return 1; }
static void dtor(void *self) { (void)self; }

static const char ti_name[] = "N7carplay17IapSessionWrapper19RouteGuidanceEventsE";
static const void *const ti[2] = { NULL, ti_name };
static void *const rg_vt[] = { NULL, (void *)ti, (void *)cb_update, (void *)cb_maneuver, (void *)cb_lane, (void *)dtor, (void *)dtor, NULL };

struct rg { void *const *vt; };

static unsigned u16(const unsigned char *p) { return p[0] | p[1] << 8; }

static const unsigned char *str(const unsigned char *p, const unsigned char *end, char *out, size_t cap) {
    if (end - p < 2) return NULL;
    unsigned n = u16(p);
    p += 2;
    if ((size_t)(end - p) < n || n >= cap) return NULL;
    memcpy(out, p, n);
    out[n] = 0;
    return p + n;
}

static void print_dgram(const unsigned char *b, size_t n) {
    char a[300], c[300], d[300];
    if (n < 8 || memcmp(b, "WOCG", 4) != 0 || b[4] != 1) { printf("bad datagram\n"); return; }
    const unsigned char *p = b + 8, *end = b + n;
    if (b[5] == 1 && end - p >= 11) {
        unsigned state = p[2], units = p[8];
        p += 11;
        if (!(p = str(p, end, a, sizeof a)) || !(p = str(p, end, c, sizeof c)) || end - p < 2) { printf("bad update\n"); return; }
        unsigned k = u16(p);
        p += 2;
        printf("update state %u dist %s units %u road %s list ", state, a, units, c);
        for (unsigned i = 0; i < k && end - p >= 2; i++, p += 2) printf("%s%u", i ? "," : "", u16(p));
        printf("\n");
    } else if (b[5] == 2 && end - p >= 14) {
        unsigned flags = u16(p), index = u16(p + 2), type = p[4];
        int exit = (int16_t)u16(p + 7);
        p += 14;
        if (!(p = str(p, end, a, sizeof a)) || !(p = str(p, end, c, sizeof c)) || !(p = str(p, end, d, sizeof d))) { printf("bad maneuver\n"); return; }
        printf("maneuver %u type %u road %s dist %s exit ", index, type, c, a);
        if (flags & 256) printf("%d\n", exit); else printf("-\n");
    } else {
        printf("kind %u\n", b[5]);
    }
}

static void drain(int fd) {
    unsigned char b[2048];
    for (ssize_t n; fd >= 0 && (n = recv(fd, b, sizeof b, 0)) > 0;) print_dgram(b, (size_t)n);
}

/* Whether vt is a copy on the heap (in no loaded object). */
static int copied(void *vt) {
    Dl_info info;
    return !dladdr(vt, &info) || !info.dli_fname;
}

typedef long (*open_fn)(void *, const char *, long, void *, long);

/* A session made and opened as carplay does (Open through the session's
 * vtable); drive: then the callbacks called as the SDK does. */
static int session(int drive) {
    void *iap = NULL;
    int c = CinemoCreateIAP(&iap);
    if (drive) printf("create %d\n", c);
    if (c != 0 || !iap) { printf("no session\n"); return 1; }
    void **vt = *(void ***)iap;
    static struct rg rg;
    rg.vt = rg_vt + 2;
    static unsigned char config[0xa8];
    memset(config, 0, sizeof config);
    *(void **)(config + 0x78) = &rg;
    long r = ((open_fn)vt[5])(iap, "/dev/iap", 0, config, 0);
    if (drive) r = drive_route(&rg);
    printf("open %lx update %d maneuver %d lane %d\n", r, calls[0], calls[1], calls[2]);
    printf("session %s guidance %s\n", copied(vt) ? "hooked" : "stock", rg.vt != rg_vt + 2 ? "hooked" : "stock");
    return 0;
}

typedef long (*str_fn)(void *, const char *);

static int listen_on(const char *path) {
    if (!path) return -1;
    struct sockaddr_un a = { .sun_family = AF_UNIX };
    strncpy(a.sun_path, path, sizeof a.sun_path - 1);
    unlink(path);
    int fd = socket(AF_UNIX, SOCK_DGRAM | SOCK_NONBLOCK, 0);
    if (fd < 0 || bind(fd, (struct sockaddr *)&a, sizeof a) != 0) { perror("bind"); exit(1); }
    return fd;
}

int main(int argc, char **argv) {
    if (argc > 1 && strcmp(argv[1], "real") == 0) {
        int fd = argc > 3 && strcmp(argv[3], "listen") == 0 ? listen_on(getenv("WOC_GUIDANCE_SOCKET")) : -1;
        int (*create)(void **) = (int (*)(void **))dlsym(RTLD_DEFAULT, "CinemoCreateConfig");
        void *cfg = NULL;
        int c = create ? create(&cfg) : -1;
        long p = cfg ? ((str_fn)(*(void ***)cfg)[23])(cfg, "/usr/lib/cinemo") : -1;
        long o = cfg ? ((str_fn)(*(void ***)cfg)[17])(cfg, "/etc/cinemo/cinemo_options.xml") : -1;
        printf("config %d %ld %ld\n", c, p, o);
        session(1);
        drain(fd);
        fflush(stdout);
        sleep(argc > 2 ? (unsigned)atoi(argv[2]) : 0);
        return 0;
    }
    const char *path = getenv("WOC_GUIDANCE_SOCKET");
    int fd = listen_on(path);
    session(0);
    drain(fd);
    if (argc > 1 && strcmp(argv[1], "twice") == 0) {
        session(0);
        drain(fd);
    }
    if (path) unlink(path);
    return 0;
}
