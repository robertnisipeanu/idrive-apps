// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
/* A stand-in for the Cinemo SDK's iAP2 session, as carplay meets it:
 * CinemoCreateIAP(ICinemoIAP **) makes an object whose vtable has 40 slots,
 * Open slot 5 (this, path, flags, config, extra), and whose RTTI is the
 * SDK's: a class CinemoIAP with two public bases, ICinemoIAP (itself an
 * ICinemoUnknown) at offset 0 and NmeUnknown at 8. With WOC_TEST_SESSION=other
 * the class has the same vtable but implements another interface. Open
 * takes the route guidance object at config + 0x78 and calls its
 * RouteGuidanceUpdate (slot 0), RouteGuidanceManeuverInformation (slot 1)
 * and LaneGuidanceInformation (slot 2) with structs laid out as the SDK's,
 * then returns 0x51 plus what the callbacks returned. Every other slot
 * returns -1. */
#include <stdlib.h>
#include <string.h>

#include "iap_structs.h"
#include "rtti.h"

#define SLOTS 40

static long slot_n(void *self) { (void)self; return -1; }

static long iap_open(void *self, const char *path, long flags, const unsigned char *config, long extra) {
    (void)self; (void)path; (void)flags; (void)extra;
    void *rg = *(void *const *)(config + 0x78);
    if (!rg) return 0x51;
    long r = drive_route(rg);
    return 0x51 + r;
}

static const struct ti_class unknown_ti = { TI_CLASS, "14ICinemoUnknown" };
static const struct ti_si iap_ti = { TI_SI, "10ICinemoIAP", &unknown_ti };
static const struct ti_class nme_ti = { TI_CLASS, "10NmeUnknown" };
static const struct ti_vmi2 session_ti = { TI_VMI, "9CinemoIAP", 1, 2, { { &iap_ti, 2 }, { &nme_ti, 8 << 8 | 2 } } };
static const struct ti_class other_iface_ti = { TI_CLASS, "13ICinemoOther" };
static const struct ti_si other_ti = { TI_SI, "11CinemoOther", &other_iface_ti };

static void *vtable[SLOTS + 3];   /* the two words before slot 0, the slots, a NULL */

__attribute__((visibility("default"))) int CinemoCreateIAP(void **out) {
    if (!vtable[2]) {
        const char *kind = getenv("WOC_TEST_SESSION");
        vtable[1] = kind && strcmp(kind, "other") == 0 ? (void *)&other_ti : (void *)&session_ti;
        for (int i = 0; i < SLOTS; i++) vtable[2 + i] = (void *)slot_n;
        vtable[2 + 5] = (void *)iap_open;
    }
    void **obj = calloc(1, 16);
    if (!obj) return -1;
    obj[0] = vtable + 2;
    *out = obj;
    return 0;
}
