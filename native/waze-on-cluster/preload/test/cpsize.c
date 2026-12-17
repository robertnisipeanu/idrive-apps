// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 sorinacio
/* The program preload_test.sh drives libwocpatch.so's CarPlay geometry
 * hook with: it plays carplay against the stand-ins of Cinemo's CarPlay
 * library (cinemo_cp.c) and of glib's main loop and Qt's
 * QCoreApplication::self (mainloop.c). It holds carplay 22.28.3's IC_HIGH
 * builder byte for byte (the stock geometry, which the test's plans patch
 * to the default as Edit 4 does; ud2 where it calls __stack_chk_fail), a
 * carplay::Application keeping its ApplicationPrivate at 0x20, that one
 * keeping its ICinemoCarPlay at 0x20, its ConfigCollector (the update
 * pending at 0x130) at 0x108 and whether it may reconfigure at 0x190, and
 * carplay's reconfigureIfPossible, reconfigureCarplay (collect: the
 * builder; then SetInitialInfoResponse with the five fields it filled) and
 * the update pending's getter and setter. Like carplay's start, it makes its
 * ICinemoCarPlay (CinemoCreateCarPlay), collects and hands the info over,
 * and prints "start <r> <hooked|stock>" (hooked: the object's vtable is a
 * copy on the heap, in no loaded object).
 *
 *   cpsize dump       "<name> <vaddr hex> <bytes hex>" of the builder's
 *                     tail (14 bytes), reconfigureIfPossible, the getter
 *                     and the setter (32 bytes each), and of the four
 *                     immediates (res-mm, res-px, res-safe1, res-safe2)
 *   cpsize <map-size file> <step>...
 *     loop <ms>       the main loop run for ms (on a thread of its own with
 *                     WOC_TEST_LOOP=thread)
 *     put <file>      <file> renamed over the map-size file
 *     possible <n>    whether carplay may reconfigure (1 no session, 0 one)
 *     state <n>       the Cinemo stand-in's session state (1 initialising)
 *     connect <s>     SendConnect(s) through the object's vtable, from a
 *                     thread of its own, as carplay's worker calls it
 *     idle            the session has ended: it may reconfigure again, and
 *                     reconfigureIfPossible, as carplay's Idle state does
 *     print           "info <w>x<h> <mmw>x<mmh> <sw>x<sh>+<sx>+<sy> kept <n>
 *                     refused <n> pending <0|1>": Cinemo's copy, the infos
 *                     it kept and refused, the update pending
 *     byes            "byes <n> <service> <ip|null>"
 * A reconfiguration off the process's main thread prints "off the main
 * thread". With WOC_TEST_APP=other the Application's class is another. */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <link.h>
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/syscall.h>
#include <unistd.h>

#include "rtti.h"

#define AT(p, off, T) (*(T *)((char *)(p) + (off)))
enum { APP_D = 0x20, CP_OBJ = 0x20, COLL = 0x108, POSSIBLE = 0x190, PRIV_SIZE = 0x1a8, PENDING = 0x130, COLL_SIZE = 0x140 };

int CinemoCreateCarPlay(void **out);
void test_cp_state(int st);
void test_cp_info(uint64_t out[5], int *kept, int *refused);
int test_cp_byes(const char **service, int *ip);
void test_loop_run(long ms);
extern void *_ZN16QCoreApplication4selfE;

/* carplay 22.28.3's IC_HIGH builder (0x20ca30) */
__asm__(".text\n.p2align 4\n.globl cp_builder\n.hidden cp_builder\n.type cp_builder,@function\ncp_builder:\n"
        ".byte 0x48,0xba,0xea,0x00,0x00,0x00,0x6e,0x00,0x00,0x00\n"   /* movabs rdx,mm */
        ".byte 0x48,0x83,0xec,0x18\n"                                  /* sub rsp,0x18 */
        ".byte 0x64,0x48,0x8b,0x04,0x25,0x28,0x00,0x00,0x00\n"         /* mov rax,fs:0x28 */
        ".byte 0x48,0x89,0x44,0x24,0x08,0x31,0xc0\n"                   /* mov [rsp+8],rax ; xor eax,eax */
        ".byte 0x48,0x89,0x57,0x10\n"                                  /* mov [rdi+0x10],rdx */
        ".byte 0x48,0xb8,0x80,0x07,0x00,0x00,0x84,0x03,0x00,0x00\n"   /* movabs rax,px */
        ".byte 0x48,0x89,0x47,0x08,0x48,0x89,0x47,0x18\n"             /* mov [rdi+8],rax ; mov [rdi+0x18],rax */
        ".byte 0x48,0xb8,0x00,0x00,0x00,0x00,0x64,0x02,0x00,0x00\n"   /* movabs rax,safe1 */
        ".byte 0x48,0x89,0x47,0x20\n"                                  /* mov [rdi+0x20],rax */
        ".byte 0x48,0xb8,0x0e,0x02,0x00,0x00,0x02,0x02,0xc0,0x00\n"   /* movabs rax,safe2 */
        ".byte 0x48,0x89,0x47,0x28\n"                                  /* mov [rdi+0x28],rax */
        ".byte 0x48,0x8b,0x44,0x24,0x08\n"                             /* mov rax,[rsp+8] */
        ".byte 0x64,0x48,0x33,0x04,0x25,0x28,0x00,0x00,0x00\n"         /* xor rax,fs:0x28 */
        ".byte 0x75,0x05,0x48,0x83,0xc4,0x18,0xc3,0x0f,0x0b\n"        /* jne ; add rsp,0x18 ; ret ; ud2 */
        ".size cp_builder,.-cp_builder\n");
void cp_builder(void *obj);
enum { MM = 2, PX = 36, SAFE1 = 54, SAFE2 = 68, TAIL = 80 };

static const struct ti_class app_ti = { TI_CLASS, "N7carplay11ApplicationE" };
static const struct ti_class other_ti = { TI_CLASS, "N7carplay5OtherE" };
static const struct ti_class priv_ti = { TI_CLASS, "N7carplay18ApplicationPrivateE" };
static const struct ti_class coll_ti = { TI_CLASS, "N4base6config15ConfigCollectorE" };
static void slot(void) {}
static void *app_vt[] = { NULL, (void *)&app_ti, (void *)slot, NULL };
static void *priv_vt[] = { NULL, (void *)&priv_ti, (void *)slot, NULL };
static void *coll_vt[] = { NULL, (void *)&coll_ti, (void *)slot, NULL };

typedef int (*info_fn)(void *, const uint64_t *);
typedef int (*connect_fn)(void *, const char *);

__attribute__((noinline, used)) unsigned char cp_get(void *coll) { return AT(coll, PENDING, unsigned char); }
__attribute__((noinline, used)) void cp_set(void *coll, int v) { AT(coll, PENDING, unsigned char) = (unsigned char)v; }

/* reconfigureCarplay: collect, then SetInitialInfoResponse (carplay logs a
 * refusal and goes on). */
__attribute__((noinline)) static void reconfigure(char *d) {
    unsigned char provider[0x40];
    uint64_t info[5];
    void *obj = AT(d, CP_OBJ, void *);
    memset(provider, 0, sizeof provider);
    cp_builder(provider);
    memcpy(info, provider + 8, sizeof info);
    ((info_fn)(*(void ***)obj)[22])(obj, info);
    if (syscall(SYS_gettid) != getpid()) printf("off the main thread\n");
}
__attribute__((noinline, used)) void cp_reconf(char *d) {
    if (!AT(d, POSSIBLE, unsigned char) || !cp_get(AT(d, COLL, void *))) return;
    cp_set(AT(d, COLL, void *), 0);
    reconfigure(d);
}
/* so that 32 bytes from the setter lie in the code */
__attribute__((noinline, used)) int cp_after(int x) { return x * 3 + 1; }

static uintptr_t base;
static int base_of(struct dl_phdr_info *info, size_t size, void *data) {
    (void)size;
    (void)data;
    base = info->dlpi_addr;
    return 1;
}
static void dump(const char *name, const void *at, size_t len) {
    printf("%s %lx ", name, (unsigned long)((uintptr_t)at - base));
    for (size_t i = 0; i < len; i++) printf("%02x", ((const unsigned char *)at)[i]);
    printf("\n");
}

static void *loop_thread(void *ms) { test_loop_run((long)ms); return NULL; }
static void *connect_thread(void *arg) {
    void **a = arg;
    ((connect_fn)(*(void ***)a[0])[26])(a[0], a[1]);
    return NULL;
}
static int copied(void *vt) {
    Dl_info info;
    return !dladdr(vt, &info) || !info.dli_fname;
}

int main(int argc, char **argv) {
    setvbuf(stdout, NULL, _IOLBF, 0);
    dl_iterate_phdr(base_of, NULL);
    const unsigned char *b = (const unsigned char *)cp_builder;
    if (argc > 1 && strcmp(argv[1], "dump") == 0) {
        dump("tail", b + TAIL, 14);
        dump("reconf", (const void *)cp_reconf, 32);
        dump("get", (const void *)cp_get, 32);
        dump("set", (const void *)cp_set, 32);
        dump("res-mm", b + MM, 8);
        dump("res-px", b + PX, 8);
        dump("res-safe1", b + SAFE1, 8);
        dump("res-safe2", b + SAFE2, 8);
        return 0;
    }
    const char *file = argc > 1 ? argv[1] : "", *kind = getenv("WOC_TEST_APP"), *loop = getenv("WOC_TEST_LOOP");
    void **app = calloc(1, 0x40), **coll = calloc(1, COLL_SIZE), *obj = NULL;
    char *d = calloc(1, PRIV_SIZE);
    if (!app || !coll || !d) return 1;
    if (kind && strcmp(kind, "other") == 0) app_vt[1] = (void *)&other_ti;
    app[0] = app_vt + 2;
    AT(app, APP_D, char *) = d;
    AT(d, 0, void **) = priv_vt + 2;
    AT(d, COLL, void **) = coll;
    coll[0] = coll_vt + 2;
    _ZN16QCoreApplication4selfE = app;
    /* carplay's start */
    int c = CinemoCreateCarPlay(&obj);
    AT(d, CP_OBJ, void *) = obj;
    AT(d, POSSIBLE, unsigned char) = 1;
    reconfigure(d);
    printf("start %d %s\n", c, obj && copied(*(void **)obj) ? "hooked" : "stock");
    for (int i = 2; i < argc; i++) {
        const char *s = argv[i], *arg = i + 1 < argc ? argv[i + 1] : NULL;
        if (strcmp(s, "loop") == 0 && arg) {
            long ms = atol(argv[++i]);
            pthread_t t;
            if (loop && strcmp(loop, "thread") == 0 && pthread_create(&t, NULL, loop_thread, (void *)ms) == 0) pthread_join(t, NULL);
            else test_loop_run(ms);
        } else if (strcmp(s, "put") == 0 && arg) {
            if (rename(argv[++i], file) != 0) printf("put failed\n");
        } else if (strcmp(s, "possible") == 0 && arg) {
            AT(d, POSSIBLE, unsigned char) = (unsigned char)atoi(argv[++i]);
        } else if (strcmp(s, "state") == 0 && arg) {
            test_cp_state(atoi(argv[++i]));
        } else if (strcmp(s, "connect") == 0 && arg) {
            void *a[2] = { obj, argv[++i] };
            pthread_t t;
            if (pthread_create(&t, NULL, connect_thread, a) == 0) pthread_join(t, NULL);
        } else if (strcmp(s, "idle") == 0) {
            AT(d, POSSIBLE, unsigned char) = 1;
            cp_reconf(d);
        } else if (strcmp(s, "print") == 0) {
            uint64_t f[5];
            int kept, refused;
            test_cp_info(f, &kept, &refused);
            printf("info %ux%u %ux%u %ux%u+%u+%u kept %d refused %d pending %d\n", (unsigned)f[0], (unsigned)(f[0] >> 32), (unsigned)f[1],
                   (unsigned)(f[1] >> 32), (unsigned)(f[3] >> 32), (unsigned)f[4], (unsigned)(f[4] >> 32) & 0xffff, (unsigned)(f[4] >> 48), kept,
                   refused, cp_get(coll));
        } else if (strcmp(s, "byes") == 0) {
            const char *service;
            int ip, n = test_cp_byes(&service, &ip);
            printf("byes %d %s %s\n", n, n ? service : "-", ip ? "ip" : "null");
        } else {
            printf("bad step %s\n", s);
            return 2;
        }
    }
    return 0;
}
