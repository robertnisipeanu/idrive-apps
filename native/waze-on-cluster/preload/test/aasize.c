// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 sorinacio
/* The program preload_test.sh drives libwocpatch.so's Android Auto
 * geometry hook with: it plays aapd and the library's session thread
 * against the stand-in (cinemo_aa.c). aapd's configuration pool holds the
 * main display (0: type 0, resolution 3, 160 dpi) and the cluster's (1:
 * type 1 and the 17 keys of aapd.conf's copy at 1088x480, 180 dpi).
 *
 *   aasize <map-size file> <step>...
 *     setup       the object made (CinemoCreateAndroidAuto) and Setup given
 *                 that pool through its vtable: "create <r> <hooked|stock>",
 *                 "setup <r> pool <hooked|stock>"
 *     other       the setup pool asked what is not a connection's read:
 *                 GetItemCount of the cluster's DPI (any configuration), of
 *                 its resolution's configuration 0, of the main display's
 *                 resolution (any); "other <n> <n> <n>"
 *     session     a connection's read, as the library's: GetItemCount of
 *                 the resolution of display 0 and 1, any configuration;
 *                 "session <n> <n>"
 *     print       "cluster <its 17 values>" and "main <type> <res> <dpi>"
 *     state <n>   the session state
 *     put <file>  <file> renamed over the map-size file
 *     bye <ms>    up to ms for a DisconnectSession since the last step of
 *                 this kind: "bye <calls> reason <r>" or "no bye"
 *     sleep <ms>
 * (hooked: the vtable is a copy on the heap, in no loaded object). */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

int CinemoCreateAndroidAuto(void **out);
void *test_pool_new(void);
void *test_aa_pool(void *self);
void test_aa_state(void *self, unsigned st);
int test_aa_byes(int *reason);

typedef int (*get_fn)(void *, const char *, unsigned, unsigned, unsigned *);
typedef int (*add_fn)(void *, const char *, unsigned, unsigned, unsigned, unsigned);
typedef size_t (*count_fn)(void *, const char *, int, int, unsigned, unsigned);
typedef int (*setup_fn)(void *, void *);

static const char *const keys[17] = {
    "AndroidAuto_Video_Resolution", "AndroidAuto_Video_DPI", "AndroidAuto_Video_Real_DPI",
    "AndroidAuto_Video_Margin_Left", "AndroidAuto_Video_Margin_Top", "AndroidAuto_Video_Margin_Right", "AndroidAuto_Video_Margin_Bottom",
    "AndroidAuto_Video_WidthMargin", "AndroidAuto_Video_HeightMargin",
    "AndroidAuto_Video_Current_Insets_Left", "AndroidAuto_Video_Current_Insets_Top",
    "AndroidAuto_Video_Current_Insets_Right", "AndroidAuto_Video_Current_Insets_Bottom",
    "AndroidAuto_Video_Stable_Insets_Left", "AndroidAuto_Video_Stable_Insets_Top",
    "AndroidAuto_Video_Stable_Insets_Right", "AndroidAuto_Video_Stable_Insets_Bottom",
};
/* aapd.conf's copy at 1088x480, 180 dpi, the turn card shown. */
static const unsigned aapd[17] = { 2, 180, 180, 0, 0, 0, 156, 0, 156, 336, 84, 352, 48, 336, 84, 352, 48 };

static int copied(void *vt) {
    Dl_info info;
    return !dladdr(vt, &info) || !info.dli_fname;
}
static void **vt_of(void *obj) { return *(void ***)obj; }
static void wait_ms(long ms) {
    struct timespec t = { ms / 1000, (ms % 1000) * 1000000 };
    nanosleep(&t, NULL);
}

int main(int argc, char **argv) {
    void *obj = NULL;
    int byes = 0;
    const char *file = argc > 1 ? argv[1] : "";
    setvbuf(stdout, NULL, _IOLBF, 0);
    for (int i = 2; i < argc; i++) {
        const char *s = argv[i];
        void *pool = obj ? test_aa_pool(obj) : NULL;
        if (strcmp(s, "setup") == 0) {
            int c = CinemoCreateAndroidAuto(&obj);
            printf("create %d %s\n", c, obj && copied(vt_of(obj)) ? "hooked" : "stock");
            void *config = test_pool_new();
            add_fn add = (add_fn)vt_of(config)[17];
            add(config, "AndroidAuto_Video_Display_Type", 0, 0, 0, 0);
            add(config, keys[0], 0, 0, 3, 0);
            add(config, keys[1], 0, 0, 160, 0);
            add(config, "AndroidAuto_Video_Display_Type", 1, 0, 1, 0);
            for (int k = 0; k < 17; k++) add(config, keys[k], 1, 0, aapd[k], 0);
            int r = ((setup_fn)vt_of(obj)[5])(obj, config);
            printf("setup %d pool %s\n", r, copied(vt_of(test_aa_pool(obj))) ? "hooked" : "stock");
        } else if (strcmp(s, "other") == 0) {
            count_fn count = (count_fn)vt_of(pool)[28];
            size_t a = count(pool, keys[1], 0, 0, 1, 0xffffffffu), b = count(pool, keys[0], 0, 0, 1, 0), c = count(pool, keys[0], 0, 0, 0, 0xffffffffu);
            printf("other %zu %zu %zu\n", a, b, c);
        } else if (strcmp(s, "session") == 0) {
            count_fn count = (count_fn)vt_of(pool)[28];
            size_t a = count(pool, keys[0], 0, 0, 0, 0xffffffffu), b = count(pool, keys[0], 0, 0, 1, 0xffffffffu);
            printf("session %zu %zu\n", a, b);
        } else if (strcmp(s, "print") == 0) {
            get_fn get = (get_fn)vt_of(pool)[13];
            unsigned v = 0, t = 0, r = 0, d = 0;
            printf("cluster");
            for (int k = 0; k < 17; k++) { v = 0; get(pool, keys[k], 1, 0, &v); printf(" %u", v); }
            get(pool, "AndroidAuto_Video_Display_Type", 0, 0, &t);
            get(pool, keys[0], 0, 0, &r);
            get(pool, keys[1], 0, 0, &d);
            printf("\nmain %u %u %u\n", t, r, d);
        } else if (strcmp(s, "state") == 0 && i + 1 < argc) {
            test_aa_state(obj, (unsigned)atoi(argv[++i]));
        } else if (strcmp(s, "put") == 0 && i + 1 < argc) {
            if (rename(argv[++i], file) != 0) printf("put failed\n");
        } else if (strcmp(s, "bye") == 0 && i + 1 < argc) {
            long ms = atol(argv[++i]);
            int n = 0, reason = 0;
            for (long t = 0; t <= ms && (n = test_aa_byes(&reason)) <= byes; t += 10) wait_ms(10);
            if (n > byes) printf("bye %d reason %d\n", n, reason);
            else printf("no bye\n");
            byes = n;
        } else if (strcmp(s, "sleep") == 0 && i + 1 < argc) {
            wait_ms(atol(argv[++i]));
        } else {
            printf("bad step %s\n", s);
            return 2;
        }
    }
    return 0;
}
