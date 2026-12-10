// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
/* A stand-in for the Cinemo SDK's iAP2 session, as carplay meets it:
 * CinemoCreateIAP(ICinemoIAP **) makes an object whose vtable has 40 slots,
 * Open slot 5 (this, path, flags, config, extra). Open takes the route
 * guidance object at config + 0x78 and calls its RouteGuidanceUpdate (slot
 * 0), RouteGuidanceManeuverInformation (slot 1) and LaneGuidanceInformation
 * (slot 2) with structs laid out as the SDK's, then returns 0x51 plus what
 * the callbacks returned. Every other slot returns -1. */
#include <stdlib.h>

#include "iap_structs.h"

#define SLOTS 40

static long slot_n(void *self) { (void)self; return -1; }

static long iap_open(void *self, const char *path, long flags, const unsigned char *config, long extra) {
    (void)self; (void)path; (void)flags; (void)extra;
    void *rg = *(void *const *)(config + 0x78);
    if (!rg) return 0x51;
    long r = drive_route(rg);
    return 0x51 + r;
}

static void *vtable[SLOTS + 3];   /* the two words before slot 0, the slots, a NULL */

__attribute__((visibility("default"))) int CinemoCreateIAP(void **out) {
    if (!vtable[2]) {
        for (int i = 0; i < SLOTS; i++) vtable[2 + i] = (void *)slot_n;
        vtable[2 + 5] = (void *)iap_open;
    }
    void **obj = calloc(1, 16);
    if (!obj) return -1;
    obj[0] = vtable + 2;
    *out = obj;
    return 0;
}
