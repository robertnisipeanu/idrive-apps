// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 sorinacio
/* A stand-in for Cinemo's Android Auto library and its metapool, as aapd
 * meets them (preload_test.sh drives it through aasize.c):
 *
 *   - NmeMetapool: its vtable exported as _ZTV11NmeMetapool, 47 slots,
 *     GetUint32 (13), AddUint32 (17, replacing an item of the same name,
 *     display and configuration) and GetItemCount (28, configuration -1 any)
 *     under their mangled names, every other slot returning -1; with
 *     WOC_TEST_POOL=other the setup pool has a copy of that vtable instead;
 *   - CinemoCreateAndroidAuto(ICinemoAndroidAuto **) makes an object of a
 *     class CinemoAndroidAuto (RTTI: ICinemoAndroidAuto a public base at 0,
 *     NmeUnknown at 8), 21 slots, its NmeAndroidAuto at 0x88; that one's
 *     setup pool at 0x310 and session state at 0x3d0. Setup (slot 5), while
 *     the state is 1 or less, makes a new setup pool and copies the pool it
 *     is given into it; DisconnectSession (slot 15), while it is 4, counts
 *     the call, keeps its reason and sets it to 1. With WOC_TEST_AA=other the
 *     class is another one with the same vtable.
 *
 * test_aa_state, test_aa_byes and test_pool_new are the test's handles. */
#include <stdlib.h>
#include <string.h>

#include "rtti.h"

#define EXPORT __attribute__((visibility("default")))
#define POOL_SLOTS 47
#define AA_SLOTS 21
#define ITEMS 64

struct item { char name[64]; unsigned a, b, v; };
struct pool { void **vt; void *second; struct item it[ITEMS]; int n; };

EXPORT void *_ZTV11NmeMetapool[2 + POOL_SLOTS + 1];
static void *other_pool_vt[2 + POOL_SLOTS + 1];

static long pool_slot(void) { return -1; }

static struct item *find(struct pool *p, const char *name, unsigned a, unsigned b) {
    for (int i = 0; i < p->n; i++)
        if (strcmp(p->it[i].name, name) == 0 && p->it[i].a == a && p->it[i].b == b) return &p->it[i];
    return NULL;
}

EXPORT int pool_get(struct pool *p, const char *name, unsigned a, unsigned b, unsigned *out) __asm__("_ZNK11NmeMetapool9GetUint32EPKcjjPj");
int pool_get(struct pool *p, const char *name, unsigned a, unsigned b, unsigned *out) {
    struct item *i = find(p, name, a, b);
    if (!i) return 118;
    *out = i->v;
    return 0;
}

EXPORT int pool_add(struct pool *p, const char *name, unsigned a, unsigned b, unsigned v, unsigned flags) __asm__("_ZN11NmeMetapool9AddUint32EPKcjjjj");
int pool_add(struct pool *p, const char *name, unsigned a, unsigned b, unsigned v, unsigned flags) {
    struct item *i = find(p, name, a, b);
    (void)flags;
    if (!i) {
        if (p->n >= ITEMS || strlen(name) >= sizeof i->name) return 11;
        i = &p->it[p->n++];
        strcpy(i->name, name);
        i->a = a;
        i->b = b;
    }
    i->v = v;
    return 0;
}

EXPORT size_t pool_count(struct pool *p, const char *name, int type, int lang, unsigned a, unsigned b)
    __asm__("_ZNK11NmeMetapool12GetItemCountEPKc15CINEMO_METATYPE15CINEMO_METALANGjj");
size_t pool_count(struct pool *p, const char *name, int type, int lang, unsigned a, unsigned b) {
    size_t n = 0;
    (void)type; (void)lang;
    for (int i = 0; i < p->n; i++)
        if (strcmp(p->it[i].name, name) == 0 && (a == 0xffffffffu || p->it[i].a == a) && (b == 0xffffffffu || p->it[i].b == b)) n++;
    return n;
}

static void pool_vtables(void) {
    if (_ZTV11NmeMetapool[2]) return;
    for (int i = 0; i < POOL_SLOTS; i++) _ZTV11NmeMetapool[2 + i] = (void *)pool_slot;
    _ZTV11NmeMetapool[2 + 13] = (void *)pool_get;
    _ZTV11NmeMetapool[2 + 17] = (void *)pool_add;
    _ZTV11NmeMetapool[2 + 28] = (void *)pool_count;
    memcpy(other_pool_vt, _ZTV11NmeMetapool, sizeof other_pool_vt);
}

/* A new pool, as NmeCreatePool makes one. */
EXPORT struct pool *test_pool_new(void) {
    pool_vtables();
    struct pool *p = calloc(1, sizeof *p);
    if (p) p->vt = _ZTV11NmeMetapool + 2;
    return p;
}

/* ---- the Android Auto object ------------------------------------------- */

#define IMPL 0x88
#define SETUP_POOL 0x310
#define STATE 0x3d0

static const struct ti_class unknown_ti = { TI_CLASS, "14ICinemoUnknown" };
static const struct ti_si iface_ti = { TI_SI, "18ICinemoAndroidAuto", &unknown_ti };
static const struct ti_class nme_ti = { TI_CLASS, "10NmeUnknown" };
static const struct ti_vmi2 aa_ti = { TI_VMI, "17CinemoAndroidAuto", 1, 2, { { &iface_ti, 2 }, { &nme_ti, 8 << 8 | 2 } } };
static const struct ti_vmi2 other_ti = { TI_VMI, "11CinemoOther", 1, 2, { { &iface_ti, 2 }, { &nme_ti, 8 << 8 | 2 } } };
static const struct ti_class impl_ti = { TI_CLASS, "14NmeAndroidAuto" };

static void *aa_vt[2 + AA_SLOTS + 1];
static void *const impl_vt[] = { NULL, (void *)&impl_ti, (void *)pool_slot, (void *)pool_slot, NULL };
static int byes, bye_reason;

static char *impl_of(void *self) { return *(char **)((char *)self + IMPL); }
static unsigned *state_of(void *self) { return (unsigned *)(impl_of(self) + STATE); }

static long aa_slot(void) { return -1; }

static int aa_setup(void *self, struct pool *config) {
    if (*state_of(self) > 1) return -2;
    struct pool *p = test_pool_new(), **at = (struct pool **)(impl_of(self) + SETUP_POOL);
    if (!p) return -3;
    const char *kind = getenv("WOC_TEST_POOL");
    if (kind && strcmp(kind, "other") == 0) p->vt = other_pool_vt + 2;
    for (int i = 0; i < config->n; i++) pool_add(p, config->it[i].name, config->it[i].a, config->it[i].b, config->it[i].v, 0);
    free(*at);
    *at = p;
    return 0;
}

static int aa_bye(void *self, unsigned reason) {
    if (*state_of(self) != 4) return -4;
    __atomic_store_n(&bye_reason, (int)reason, __ATOMIC_RELEASE);
    __atomic_fetch_add(&byes, 1, __ATOMIC_ACQ_REL);
    *state_of(self) = 1;
    return 0;
}

EXPORT int CinemoCreateAndroidAuto(void **out) {
    if (!aa_vt[2]) {
        const char *kind = getenv("WOC_TEST_AA");
        aa_vt[1] = kind && strcmp(kind, "other") == 0 ? (void *)&other_ti : (void *)&aa_ti;
        for (int i = 0; i < AA_SLOTS; i++) aa_vt[2 + i] = (void *)aa_slot;
        aa_vt[2 + 5] = (void *)aa_setup;
        aa_vt[2 + 15] = (void *)aa_bye;
    }
    void **obj = calloc(1, 0x100);
    char *impl = calloc(1, 0x400);
    if (!obj || !impl) return -1;
    *(void *const **)impl = impl_vt + 2;
    *(unsigned *)(impl + STATE) = 1;
    obj[0] = aa_vt + 2;
    *(char **)((char *)obj + IMPL) = impl;
    *out = obj;
    return 0;
}

/* The session state of the object made last. */
EXPORT void test_aa_state(void *self, unsigned st) { __atomic_store_n(state_of(self), st, __ATOMIC_RELEASE); }
/* DisconnectSession's calls while a session was active, and the last one's reason. */
EXPORT int test_aa_byes(int *reason) {
    *reason = __atomic_load_n(&bye_reason, __ATOMIC_ACQUIRE);
    return __atomic_load_n(&byes, __ATOMIC_ACQUIRE);
}
/* The object's setup pool. */
EXPORT struct pool *test_aa_pool(void *self) { return *(struct pool **)(impl_of(self) + SETUP_POOL); }
