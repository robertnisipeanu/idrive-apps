// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
/* The program preload_test.sh drives libwocpatch.so's CarPlay hook with: it
 * plays carplay against the Cinemo stand-in (cinemo.c). It binds
 * $WOC_GUIDANCE_SOCKET, makes the session (CinemoCreateIAP), opens it with
 * a configuration whose 0x78 is its route guidance object (a class
 * implementing ICinemoIAPRouteGuidance, as carplay's does, with its 5-slot
 * vtable: the three callbacks, each returning 1 and counting its calls, and
 * two destructors), then prints:
 *   open <Open's result hex> update <n> maneuver <n> lane <n>
 *   session <hooked|stock> guidance <hooked|stock>
 * (hooked: its vtable is a copy on the heap, in no loaded object) and a
 * line per datagram it received:
 *   update state <s> dist <text> units <u> road <road> list <i,i,...>
 *   maneuver <index> type <t> road <road> dist <text> exit <angle|-> [angles <n>]
 * With `guide twice` it opens a second session the same way and prints its
 * first line and datagrams too (each session's read before the next, so a
 * socket queue of 10 holds them). With `guide other` the route guidance
 * object's class implements another interface.
 *
 * `guide bad` then calls the callbacks as the SDK would with structs no
 * hook may send (each listed in drive_bad: unreadable or misaligned
 * structs, strings and lists, "sent" bytes past 1, small enums past iAP2's
 * range, a list's count with no list, strings that are not UTF-8), then
 * with seven that it may (a manoeuvre whose road ends a page that has an
 * unreadable one after it, one whose road is longer than a datagram's
 * string, one of a type past those the tool knows, one with 17 junction
 * angles, an update with a list of 65, one whose list holds an index past
 * the route's count, and the drive's update), and prints
 *   bad update <n> maneuver <n>
 * (the callbacks' calls in that drive) and the datagrams.
 *
 * `guide bench <n>` calls each callback n times with the drive's last
 * update and a manoeuvre, reading each datagram between calls, and prints
 *   bench update <ns> maneuver <ns>
 * (the mean time per call, the hook's included where it hooked).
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
#include <sys/mman.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <time.h>
#include <unistd.h>

#include "iap_structs.h"
#include "rtti.h"

int CinemoCreateIAP(void **out);

static int calls[3];
static long cb_update(void *self, const void *s) { (void)self; (void)s; calls[0]++; return 1; }
static long cb_maneuver(void *self, const void *s) { (void)self; (void)s; calls[1]++; return 1; }
static long cb_lane(void *self, const void *s) { (void)self; (void)s; calls[2]++; return 1; }
static void dtor(void *self) { (void)self; }

static const struct ti_class rg_iface_ti = { TI_CLASS, "23ICinemoIAPRouteGuidance" };
static const struct ti_si rg_ti = { TI_SI, "N4test13RouteGuidanceE", &rg_iface_ti };
static const struct ti_class other_iface_ti = { TI_CLASS, "13ICinemoOther" };
static const struct ti_si other_ti = { TI_SI, "N4test5OtherE", &other_iface_ti };
static void *const rg_vt[] = { NULL, (void *)&rg_ti, (void *)cb_update, (void *)cb_maneuver, (void *)cb_lane, (void *)dtor, (void *)dtor, NULL };
static void *const other_vt[] = { NULL, (void *)&other_ti, (void *)cb_update, (void *)cb_maneuver, (void *)cb_lane, (void *)dtor, (void *)dtor, NULL };

struct rg { void *const *vt; };
static struct rg rg;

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
        if (flags & 256) printf("%d", exit); else printf("-");
        if (end - p >= 1 && p[0]) printf(" angles %u", p[0]);
        printf("\n");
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
static int session(int drive, void *const *vt0) {
    void *iap = NULL;
    int c = CinemoCreateIAP(&iap);
    if (drive) printf("create %d\n", c);
    if (c != 0 || !iap) { printf("no session\n"); return 1; }
    void **vt = *(void ***)iap;
    rg.vt = vt0 + 2;
    static unsigned char config[0xa8];
    memset(config, 0, sizeof config);
    *(void **)(config + 0x78) = &rg;
    long r = ((open_fn)vt[5])(iap, "/dev/iap", 0, config, 0);
    if (drive) r = drive_route(&rg);
    printf("open %lx update %d maneuver %d lane %d\n", r, calls[0], calls[1], calls[2]);
    printf("session %s guidance %s\n", copied(vt) ? "hooked" : "stock", rg.vt != vt0 + 2 ? "hooked" : "stock");
    return 0;
}

static long update(const void *u) { return ((cb)rg.vt[0])(&rg, u); }
static long maneuver(const void *m) { return ((cb)rg.vt[1])(&rg, m); }

/* The drive's update: route set, 300 m to manoeuvre 3 of 9 on Rua Atual. */
static const uint16_t good_list[] = { 3, 4, 5, 6, 7, 8 };
static void good_update(struct update *u) {
    memset(u, 0, sizeof *u);
    u->has_state = 1; u->state = 1;
    u->has_road = 1; u->road = "Rua Atual";
    u->has_dist = 1; u->dist = 300;
    u->has_dist_str = 1; u->dist_str = "300";
    u->has_units = 1; u->units = 2;
    u->count = 6; u->list = good_list;
    u->has_mcount = 1; u->mcount = 9;
}
/* A right turn, manoeuvre 3, onto Rua Um in 120 m. */
static void good_maneuver(struct maneuver *m) {
    memset(m, 0, sizeof *m);
    m->index = 3;
    m->has_type = 1; m->type = 2;
    m->has_road = 1; m->road = "Rua Um";
    m->has_desc = 1; m->desc = "";
    m->has_dist_str = 1; m->dist_str = "120";
    m->has_units = 1; m->units = 2;
    m->has_side = 1; m->side = 0;
}

/* Structs no hook may send, then seven it may. */
static void drive_bad(void) {
    unsigned char *pages = mmap(NULL, 2 * 4096, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
    if (pages == MAP_FAILED || mprotect(pages + 4096, 4096, PROT_NONE) != 0) { printf("no pages\n"); return; }
    const void *none = pages + 4096;   /* unreadable */
    static uint16_t long_list[65];
    static const uint16_t past_count[] = { 3, 9 };
    static const int16_t angles[17];
    for (int i = 0; i < 65; i++) long_list[i] = (uint16_t)i;
    struct update u;
    struct maneuver m;
    int c0 = calls[0], c1 = calls[1];
    update(none);                                                           /* the struct unreadable */
    good_update(&u); update((const char *)&u + 1);                          /* misaligned */
    good_update(&u); u.has_state = 2; update(&u);                           /* a "sent" byte past 1 */
    good_update(&u); u.state = 7; update(&u);                               /* routeGuidanceState past 6 */
    good_update(&u); u.has_mstate = 1; u.mstate = 4; update(&u);            /* maneuverState past 3 */
    good_update(&u); u.units = 5; update(&u);                               /* units past 4 */
    good_update(&u); u.list = NULL; update(&u);                             /* a count with no list */
    good_update(&u); u.list = none; update(&u);                             /* the list unreadable */
    good_update(&u); u.road = none; update(&u);                             /* a string unreadable */
    good_update(&u); u.road = "Rua \xC3\x28"; update(&u);                   /* not UTF-8 */
    good_update(&u); u.dist_str = "\xC0\xAF"; update(&u);                   /* an overlong form */
    good_maneuver(&m); maneuver(none);                                      /* the struct unreadable */
    good_maneuver(&m); m.has_side = 3; maneuver(&m);                        /* a "sent" byte past 1 */
    good_maneuver(&m); m.side = 2; maneuver(&m);                            /* drivingSide past 1 */
    good_maneuver(&m); m.has_junction = 1; m.junction = 2; maneuver(&m);    /* junctionType past 1 */
    good_maneuver(&m); m.units = 5; maneuver(&m);                           /* units past 4 */
    good_maneuver(&m); m.nangles = 2; m.angles = none; maneuver(&m);        /* the angles unreadable */
    good_maneuver(&m); m.desc = none; maneuver(&m);                         /* a string unreadable */
    good_maneuver(&m); m.desc = "\xED\xA0\x80"; maneuver(&m);               /* a surrogate */
    good_maneuver(&m); memcpy(pages + 4096 - 4, "Fim", 4); m.road = (const char *)pages + 4096 - 4; maneuver(&m);
    static char longer[2 * 128 + 1];   /* 128 "é": 256 bytes, cut to 127 */
    for (int i = 0; i < 128; i++) memcpy(longer + 2 * i, "\xC3\xA9", 2);
    good_maneuver(&m); m.index = 4; m.road = longer; maneuver(&m);
    good_maneuver(&m); m.index = 5; m.type = 54; maneuver(&m);              /* a type past those the tool knows */
    good_maneuver(&m); m.index = 6; m.nangles = 17; m.angles = angles; maneuver(&m);   /* sent with its first 16 */
    good_update(&u); u.count = 65; u.list = long_list; update(&u);          /* sent with its first 64 */
    good_update(&u); u.count = 2; u.list = past_count; update(&u);          /* an index past the route's count */
    good_update(&u); update(&u);
    printf("bad update %d maneuver %d\n", calls[0] - c0, calls[1] - c1);
    munmap(pages, 2 * 4096);
}

static long long now_ns(void) {
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return (long long)t.tv_sec * 1000000000 + t.tv_nsec;
}
static void bench(int fd, long n) {
    struct update u;
    struct maneuver m;
    long long tu = 0, tm = 0;
    unsigned char b[2048];
    good_update(&u);
    good_maneuver(&m);
    for (long i = 0; i < n; i++) {
        long long t0 = now_ns();
        update(&u);
        long long t1 = now_ns();
        maneuver(&m);
        long long t2 = now_ns();
        tu += t1 - t0;
        tm += t2 - t1;
        while (fd >= 0 && recv(fd, b, sizeof b, 0) > 0) ;
    }
    printf("bench update %lld maneuver %lld\n", tu / n, tm / n);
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
    const char *mode = argc > 1 ? argv[1] : "";
    if (strcmp(mode, "real") == 0) {
        int fd = argc > 3 && strcmp(argv[3], "listen") == 0 ? listen_on(getenv("WOC_GUIDANCE_SOCKET")) : -1;
        int (*create)(void **) = (int (*)(void **))dlsym(RTLD_DEFAULT, "CinemoCreateConfig");
        void *cfg = NULL;
        int c = create ? create(&cfg) : -1;
        long p = cfg ? ((str_fn)(*(void ***)cfg)[23])(cfg, "/usr/lib/cinemo") : -1;
        long o = cfg ? ((str_fn)(*(void ***)cfg)[17])(cfg, "/etc/cinemo/cinemo_options.xml") : -1;
        printf("config %d %ld %ld\n", c, p, o);
        session(1, rg_vt);
        drain(fd);
        fflush(stdout);
        sleep(argc > 2 ? (unsigned)atoi(argv[2]) : 0);
        return 0;
    }
    const char *path = getenv("WOC_GUIDANCE_SOCKET");
    int fd = listen_on(path);
    session(0, strcmp(mode, "other") == 0 ? other_vt : rg_vt);
    drain(fd);
    if (strcmp(mode, "twice") == 0) {
        session(0, rg_vt);
        drain(fd);
    } else if (strcmp(mode, "bad") == 0) {
        drive_bad();
        drain(fd);
    } else if (strcmp(mode, "bench") == 0) {
        bench(fd, argc > 2 ? atol(argv[2]) : 1000);
    }
    if (path) unlink(path);
    return 0;
}
