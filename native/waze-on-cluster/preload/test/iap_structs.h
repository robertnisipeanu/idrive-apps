// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
/* The Cinemo SDK's iAP2 route guidance structs, laid out as carplay 22.28.3
 * and 23.12.3 read them (each field a byte saying whether it was sent, then
 * its value), and a drive of six manoeuvres and the update listing them,
 * for the test programs (cinemo.c, guide.c). */
#ifndef WOC_TEST_IAP_STRUCTS_H
#define WOC_TEST_IAP_STRUCTS_H

#include <stddef.h>
#include <stdint.h>
#include <string.h>

typedef long (*cb)(void *, const void *);

struct update {   /* RouteGuidanceUpdate as the SDK passes it */
    unsigned char pad0[0x10];
    unsigned char has_state, state, has_mstate, mstate;
    unsigned char pad1[4];
    unsigned char has_road; unsigned char pad2[7]; const char *road;            /* 0x18, 0x20 */
    unsigned char pad3[0x74 - 0x28];
    unsigned char has_dist; unsigned char pad4[3]; uint32_t dist;               /* 0x74, 0x78 */
    unsigned char pad5[4];
    unsigned char has_dist_str; unsigned char pad6[7]; const char *dist_str;    /* 0x80, 0x88 */
    unsigned char has_units, units; unsigned char pad7[6];                       /* 0x90, 0x91 */
    uint64_t count; const uint16_t *list;                                       /* 0x98, 0xa0 */
    unsigned char has_mcount, pad8; uint16_t mcount;                            /* 0xa8, 0xaa */
    unsigned char pad9[0xd0 - 0xac];
};

struct maneuver {   /* RouteGuidanceManeuverInformation */
    unsigned char pad0[0x10];
    uint16_t index; unsigned char pad1[6];                                      /* 0x10 */
    unsigned char has_desc; unsigned char pad2[7]; const char *desc;            /* 0x18, 0x20 */
    unsigned char has_type, type; unsigned char pad3[6];                        /* 0x28, 0x29 */
    unsigned char has_road; unsigned char pad4[7]; const char *road;            /* 0x30, 0x38 */
    unsigned char has_dist; unsigned char pad5[3]; uint32_t dist;               /* 0x40, 0x44 */
    unsigned char has_dist_str; unsigned char pad6[7]; const char *dist_str;    /* 0x48, 0x50 */
    unsigned char has_units, units, has_side, side, has_junction, junction;     /* 0x58..0x5d */
    unsigned char pad7[2];
    uint64_t nangles; const int16_t *angles;                                    /* 0x60, 0x68 */
    unsigned char has_exit, pad8; int16_t exit;                                 /* 0x70, 0x72 */
    unsigned char pad9[0x80 - 0x74];
};

_Static_assert(offsetof(struct update, list) == 0xa0 && offsetof(struct update, mcount) == 0xaa, "update layout");
_Static_assert(offsetof(struct maneuver, angles) == 0x68 && offsetof(struct maneuver, exit) == 0x72, "maneuver layout");

/* The drive's update: route set, 300 m to manoeuvre 3 of 9 on Rua Atual. */
static const uint16_t good_list[] = { 3, 4, 5, 6, 7, 8 };
static inline void good_update(struct update *u) {
    memset(u, 0, sizeof *u);
    u->has_state = 1; u->state = 1;
    u->has_road = 1; u->road = "Rua Atual";
    u->has_dist = 1; u->dist = 300;
    u->has_dist_str = 1; u->dist_str = "300";
    u->has_units = 1; u->units = 2;
    u->count = 6; u->list = good_list;
    u->has_mcount = 1; u->mcount = 9;
}

/* Calls rg's RouteGuidanceManeuverInformation for six manoeuvres (indices
 * 3 to 8: a right, a left, a slight left, keep left, a roundabout's third
 * exit at 90 degrees, the destination), then its RouteGuidanceUpdate with
 * them as the current list, 300 m to the first, then its
 * LaneGuidanceInformation; the sum of what they returned. */
static inline long drive_route(void *rg) {
    void **vt = *(void ***)rg;
    static const char *const roads[] = { "Rua Um", "Rua Dois", "Avenida Tres", "A1", "Rotunda", "" };
    static const char *const dists[] = { "120", "450", "1.2", "3", "800", "50" };
    static const unsigned char types[] = { 2, 1, 49, 13, 30, 12 };
    long r = 0;
    for (int i = 0; i < 6; i++) {
        struct maneuver m;
        memset(&m, 0, sizeof m);
        m.index = good_list[i];
        m.has_type = 1; m.type = types[i];
        m.has_road = 1; m.road = roads[i];
        m.has_desc = 1; m.desc = i == 5 ? "Destino" : "";
        m.has_dist_str = 1; m.dist_str = dists[i];
        m.has_units = 1; m.units = i == 2 || i == 3 ? 0 : 2;
        m.has_side = 1; m.side = 0;
        if (types[i] == 30) { m.has_exit = 1; m.exit = 90; }
        r += ((cb)vt[1])(rg, &m);
    }
    struct update u;
    good_update(&u);
    r += ((cb)vt[0])(rg, &u);
    r += ((cb)vt[2])(rg, &u);   /* lane guidance: passed on untouched */
    return r;
}

#endif
