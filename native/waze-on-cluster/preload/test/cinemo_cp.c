// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 sorinacio
/* A stand-in for Cinemo's CarPlay library as carplay meets it (cpsize.c
 * drives it): CinemoCreateCarPlay(ICinemoCarPlay **) makes an object of a
 * class CinemoCarPlay (RTTI: ICinemoCarPlay a public base at 0, NmeUnknown
 * at 8), 40 slots:
 *
 *   22 SetInitialInfoResponse(info)    keeps a copy of the info (its five
 *                                      geometry fields) and returns 0; while
 *                                      the session state is 1 (a session
 *                                      initialising) keeps nothing and
 *                                      returns 0xd
 *   26 SendConnect(service)            returns 0
 *   27 Disconnect(service, ip)         counts the call, keeps the service
 *                                      and whether ip was NULL, returns 0
 *
 * every other slot returning -1. With WOC_TEST_CP=other the class is
 * another one with the same vtable. test_cp_state, test_cp_info and
 * test_cp_byes are the test's handles. */
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#include "rtti.h"

#define EXPORT __attribute__((visibility("default")))
#define SLOTS 40

static const struct ti_class unknown_ti = { TI_CLASS, "14ICinemoUnknown" };
static const struct ti_si iface_ti = { TI_SI, "14ICinemoCarPlay", &unknown_ti };
static const struct ti_class nme_ti = { TI_CLASS, "10NmeUnknown" };
static const struct ti_vmi2 cp_ti = { TI_VMI, "13CinemoCarPlay", 1, 2, { { &iface_ti, 2 }, { &nme_ti, 8 << 8 | 2 } } };
static const struct ti_vmi2 other_ti = { TI_VMI, "11CinemoOther", 1, 2, { { &iface_ti, 2 }, { &nme_ti, 8 << 8 | 2 } } };

static void *vtable[2 + SLOTS + 1];
static int state, sets, busy, byes, bye_ip;
static uint64_t held[5];
static char bye_service[256];

static long slot_n(void) { return -1; }

static int set_info(void *self, const uint64_t *info) {
    (void)self;
    if (__atomic_load_n(&state, __ATOMIC_ACQUIRE) == 1) { __atomic_fetch_add(&busy, 1, __ATOMIC_ACQ_REL); return 0xd; }
    memcpy(held, info, sizeof held);
    __atomic_fetch_add(&sets, 1, __ATOMIC_ACQ_REL);
    return 0;
}
static int send_connect(void *self, const char *service) { (void)self; (void)service; return 0; }
static int disconnect(void *self, const char *service, const char *ip) {
    (void)self;
    strncpy(bye_service, service ? service : "(null)", sizeof bye_service - 1);
    bye_ip = ip != NULL;
    __atomic_fetch_add(&byes, 1, __ATOMIC_ACQ_REL);
    return 0;
}

EXPORT int CinemoCreateCarPlay(void **out) {
    if (!vtable[2]) {
        const char *kind = getenv("WOC_TEST_CP");
        vtable[1] = kind && strcmp(kind, "other") == 0 ? (void *)&other_ti : (void *)&cp_ti;
        for (int i = 0; i < SLOTS; i++) vtable[2 + i] = (void *)slot_n;
        vtable[2 + 22] = (void *)set_info;
        vtable[2 + 26] = (void *)send_connect;
        vtable[2 + 27] = (void *)disconnect;
    }
    void **obj = calloc(1, 0x80);
    if (!obj) return -1;
    obj[0] = vtable + 2;
    *out = obj;
    return 0;
}

/* The session state: 1 a session initialising. */
EXPORT void test_cp_state(int st) { __atomic_store_n(&state, st, __ATOMIC_RELEASE); }
/* The copy's geometry, the infos kept and those refused. */
EXPORT void test_cp_info(uint64_t out[5], int *kept, int *refused) {
    memcpy(out, held, sizeof held);
    *kept = __atomic_load_n(&sets, __ATOMIC_ACQUIRE);
    *refused = __atomic_load_n(&busy, __ATOMIC_ACQUIRE);
}
/* Disconnect's calls, the last one's service and whether its ip was given. */
EXPORT int test_cp_byes(const char **service, int *ip) {
    *service = bye_service;
    *ip = bye_ip;
    return __atomic_load_n(&byes, __ATOMIC_ACQUIRE);
}
