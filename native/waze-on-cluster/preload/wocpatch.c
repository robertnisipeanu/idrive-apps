// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
/* libwocpatch.so: applies waze-on-cluster's carplay or aapd edits to the
 * running process's memory, before the program's own code runs. The file on
 * disk is never written (PATCH.md "In memory").
 *
 * carplay.service and aapd.service load it with LD_PRELOAD only when their
 * boot step armed this start: it wrote /run/woc-preload/<name>.env, which
 * the tool's drop-in names with EnvironmentFile=-, so without that file the
 * service starts as it ships. The env names the plan (WOC_PATCH_PLAN) and
 * the result file (WOC_PATCH_RESULT).
 *
 * The plan is made by the patcher's `plan` (carplay_patch.js,
 * aapd_patch.js), as root, from the binary on disk with the patcher's own
 * locator and checks: the build-id, and one line per edit region with its
 * address, the bytes the build ships there and the bytes to write. This
 * library finds nothing by itself. It applies every edit or none:
 *
 *   - the main program's GNU build-id must be the plan's: any other program
 *     (one the service starts, inheriting LD_PRELOAD) is left alone and
 *     writes no result;
 *   - the plan must be whole (a known version, every line well formed, its
 *     closing line with the edit count) and hold only kinds this library
 *     knows;
 *   - every region must lie in one PT_LOAD of the main program, inside its
 *     file-backed part and outside PT_GNU_RELRO, and read exactly its stock
 *     bytes.
 *
 * A plan may also name files the program reads in place of others
 * (`redirect <from> <to>`: aapd reads the copy of aapd.conf with the
 * cluster geometry in place of /etc/aapd.conf). Once every edit is applied,
 * and only then, each open of `from` for reading, by its exact path, opens
 * `to`: open, open64, openat, openat64, their _FORTIFY_SOURCE forms, fopen,
 * fopen64, freopen and freopen64, which the library exports for that,
 * while `to` exists (an open of `from` goes through as it is otherwise).
 * Every other call, and every call in a process the plan was not applied
 * to, goes to the C library unchanged. The C library's own functions are
 * looked up (dlsym) as the library starts, before the program's code runs;
 * a call another library's constructor makes before that looks its
 * function up then. One the C library lacks ends the process (abort).
 *
 * A plan that cannot be read or parsed names no program: it is reported on
 * stderr only, and the result file is left as it is.
 * Then each page is made writable, the bytes written, the page given its
 * segment's protection back, and every region read back. A code page stays
 * executable while it is written (read, write and execute for that
 * moment): libraries' constructors start threads before this one runs
 * (libdlt's dlt_receiver and dlt_segmented in carplay), and a page they
 * might run must never lose execute. None of them runs the program's own
 * code yet: its constructors and main have not run, and the edits are in
 * that code and its read-only data. A failure before
 * any write changes nothing; one after (an mprotect refused) makes every
 * page writable again, writes the stock bytes back and restores the
 * protections. Only a page that cannot get its protection back ends the
 * process (abort), which boot recovery counts as a crash of an armed
 * start. The result, applied or not and why, goes to WOC_PATCH_RESULT (a
 * file the boot step created for the service's user; never created here) and
 * to stderr, the journal.
 *
 * Once the plan is applied, and only then, the library also passes the
 * phone's route guidance to waze-on-cluster ("The phone's guidance" below),
 * when the env names its socket (WOC_GUIDANCE_SOCKET) and which hook this
 * program takes (WOC_GUIDANCE_HOOK: "cinemo" in carplay, "someip" in aapd).
 * In aapd (a plan that redirects /etc/aapd.conf), it also skips the Android
 * Auto library's own 16 KB receive buffer on each phone connection, which
 * keeps the kernel's receive-buffer autotuning on ("Android Auto's receive
 * buffer" below).
 * An aapd plan may also hold an `aa-size` line: Android Auto's cluster
 * display then takes its geometry from the file it names at each phone
 * connection, and a session running ends when that file's geometry changes
 * ("Android Auto's cluster geometry" below). What that hook relies on in
 * Cinemo's Android Auto library comes from the line too (the patcher's
 * cinemo_aa_locate.js, from the library on disk); a plan without it hooks
 * nothing there. A carplay plan may hold a `cp-size` line the same way:
 * the cluster display carplay describes to the phone then takes its
 * geometry from the file it names, carplay sets its info up again when that
 * geometry changes, and a session running ends ("CarPlay's cluster
 * geometry" below); what it relies on in carplay and in Cinemo's CarPlay
 * library comes from the line (cinemo_cp_locate.js).
 *
 * Built with the unit's toolchain (gcc 7.5, glibc 2.27): libc, libdl and
 * libpthread; glib's main loop, which carplay's Qt runs, is looked up at
 * run time. Exports the open functions above, setsockopt, CinemoCreateIAP,
 * CinemoCreateAndroidAuto, CinemoCreateCarPlay and
 * vsomeip_v3::application_impl::send, and nothing else.
 */
#define _GNU_SOURCE
#include <dirent.h>
#include <dlfcn.h>
#include <elf.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <link.h>
#include <pthread.h>
#include <signal.h>
#include <stdarg.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/inotify.h>
#include <sys/mman.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/uio.h>
#include <sys/un.h>
#include <time.h>
#include <unistd.h>

#define PLAN_MAX (32 * 1024)
#define EDITS_MAX 32
#define BYTES_MAX 128
#define NAME_MAX_ 32
#define ID_MAX 64
#define PAGES_MAX (EDITS_MAX * 2)
#define REDIRECTS_MAX 4
#define PATH_MAX_ 128

struct redirect {
    char from[PATH_MAX_];
    char to[PATH_MAX_];
};

struct edit {
    char name[NAME_MAX_];
    uintptr_t vaddr;
    size_t len;
    unsigned char stock[BYTES_MAX];
    unsigned char patched[BYTES_MAX];
    unsigned char *at;
    int prot;               /* the segment's protection */
};

/* The plan's aa-size line: Android Auto's cluster geometry from `file` at
 * each phone connection ("Android Auto's cluster geometry" below). */
struct aa_plan {
    char file[PATH_MAX_];
    unsigned char id[ID_MAX];       /* libNmeAndroidAuto's GNU build-id */
    size_t id_len;
    int setup, bye;                 /* ICinemoAndroidAuto's Setup and DisconnectSession slots */
    unsigned long impl, pool, state;   /* where CinemoAndroidAuto keeps its NmeAndroidAuto,
                                        * and that its setup pool and session state */
    unsigned idle, active, reason;  /* the most Setup allows, a session's, DisconnectSession's */
};

/* The plan's cp-size line: CarPlay's cluster geometry from `file` ("CarPlay's
 * cluster geometry" below). */
#define CP_CODE_MAX 32
#define CP_TAIL 14
struct cp_code { uintptr_t va; unsigned char b[CP_CODE_MAX]; size_t len; };
struct cp_plan {
    char file[PATH_MAX_];
    unsigned char id[ID_MAX];       /* libNmeCarPlay's GNU build-id */
    size_t id_len;
    int info, connect, bye;         /* ICinemoCarPlay's SetInitialInfoResponse, SendConnect, Disconnect slots */
    unsigned busy;                  /* what SetInitialInfoResponse returns while a session initialises */
    struct cp_code tail;            /* the IC_HIGH builder's stack check, CP_TAIL bytes */
    struct cp_code reconf, get, set;   /* reconfigureIfPossible, the update pending's getter and setter */
    unsigned long d, carplay, collector, possible;   /* Application's ApplicationPrivate; that one's
                                                      * ICinemoCarPlay, ConfigCollector and
                                                      * reconfiguration possible */
};

struct plan {
    unsigned char build_id[ID_MAX];
    size_t build_id_len;
    struct edit edits[EDITS_MAX];
    int n;
    struct redirect redirects[REDIRECTS_MAX];
    int nr;
    struct aa_plan aa;
    int has_aa;
    struct cp_plan cp;
    int has_cp;
};

/* The redirects in force: set once, by the constructor, after every edit
 * is applied; read by the open functions of every thread. */
static struct redirect active[REDIRECTS_MAX];
static int nactive;

struct image {
    uintptr_t base;
    const ElfW(Phdr) *phdr;
    int phnum;
    int found;
};

struct page { uintptr_t at; int prot; };

/* One-time constructor workspace, mapped anonymously and unmapped on return
 * so none of it stays resident in the target process's .bss. */
struct scratch {
    char text[PLAN_MAX];
    struct plan plan;
    char why[256];
    struct page pages[PAGES_MAX];
    char status_buf[4096];
    char out[2048];
    char line[512];
};

static void __attribute__((format(printf, 2, 3))) because(struct scratch *s, const char *fmt, ...) {
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(s->why, sizeof s->why, fmt, ap);
    va_end(ap);
}

static size_t __attribute__((format(printf, 4, 5))) appendf(char *buf, size_t cap, size_t len, const char *fmt, ...) {
    if (len >= cap - 1) return cap - 1;
    va_list ap;
    va_start(ap, fmt);
    int r = vsnprintf(buf + len, cap - len, fmt, ap);
    va_end(ap);
    if (r < 0) return len;
    if ((size_t)r >= cap - len) return cap - 1;
    return len + (size_t)r;
}

/* The main program is the first object dl_iterate_phdr reports. */
static int first_object(struct dl_phdr_info *info, size_t size, void *data) {
    struct image *img = data;
    (void)size;
    img->base = info->dlpi_addr;
    img->phdr = info->dlpi_phdr;
    img->phnum = info->dlpi_phnum;
    img->found = 1;
    return 1;
}

/* The main program's GNU build-id, from its PT_NOTE segments in memory. */
static int build_id(const struct image *img, const unsigned char **id, size_t *len) {
    for (int i = 0; i < img->phnum; i++) {
        const ElfW(Phdr) *p = &img->phdr[i];
        if (p->p_type != PT_NOTE) continue;
        const unsigned char *at = (const unsigned char *)(img->base + p->p_vaddr), *end = at + p->p_memsz;
        while (at + sizeof(ElfW(Nhdr)) <= end) {
            const ElfW(Nhdr) *nh = (const ElfW(Nhdr) *)at;
            size_t name = (nh->n_namesz + 3) & ~(size_t)3, desc = (nh->n_descsz + 3) & ~(size_t)3;
            const unsigned char *n = at + sizeof *nh, *d = n + name;
            if (d + desc > end) break;
            if (nh->n_type == NT_GNU_BUILD_ID && nh->n_namesz == 4 && memcmp(n, "GNU", 4) == 0) {
                *id = d;
                *len = nh->n_descsz;
                return 0;
            }
            at = d + desc;
        }
    }
    return -1;
}

static int hexval(int c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    return -1;
}

/* Lowercase hex of exactly 2*max bytes or fewer; returns the byte count, -1 when malformed. */
static long unhex(const char *s, size_t slen, unsigned char *out, size_t max) {
    if (slen == 0 || slen % 2 || slen / 2 > max) return -1;
    for (size_t i = 0; i < slen; i += 2) {
        int hi = hexval((unsigned char)s[i]), lo = hexval((unsigned char)s[i + 1]);
        if (hi < 0 || lo < 0) return -1;
        out[i / 2] = (unsigned char)(hi << 4 | lo);
    }
    return (long)(slen / 2);
}

/* The next space-separated field of a line, or NULL. */
static const char *field(const char **at, const char *end, size_t *len) {
    const char *s = *at;
    while (s < end && *s == ' ') s++;
    if (s >= end) return NULL;
    const char *e = s;
    while (e < end && *e != ' ') e++;
    *len = (size_t)(e - s);
    *at = e;
    return s;
}

static int is(const char *s, size_t len, const char *word) { return len == strlen(word) && memcmp(s, word, len) == 0; }

/* A whole number of 1 to 8 digits in base 10 or 16, at most max: 0, or -1. */
static int number(const char *s, size_t len, int base, unsigned long max, unsigned long *out) {
    unsigned long v = 0;
    if (!s || !len || len > 8) return -1;
    for (size_t i = 0; i < len; i++) {
        int d = base == 16 ? hexval((unsigned char)s[i]) : s[i] >= '0' && s[i] <= '9' ? s[i] - '0' : -1;
        if (d < 0) return -1;
        v = v * (unsigned long)base + (unsigned long)d;
    }
    if (v > max) return -1;
    *out = v;
    return 0;
}

/* An aa-size line's fields after its kind: 0, or -1 when one is missing,
 * malformed or out of range, or there is one more. */
static int parse_aa(struct aa_plan *a, const char *p, const char *nl) {
    static const int base[8] = { 10, 10, 16, 16, 16, 10, 10, 10 };
    static const unsigned long max[8] = { 255, 255, 0xfff8, 0xfff8, 0xfffc, 255, 255, 5 };
    const char *f[10];
    size_t l[10], more;
    unsigned long v[8];
    for (int i = 0; i < 10; i++) if (!(f[i] = field(&p, nl, &l[i]))) return -1;
    if (field(&p, nl, &more) || l[0] >= PATH_MAX_ || f[0][0] != '/' || f[0][l[0] - 1] == '/' || memchr(f[0], 0, l[0])) return -1;
    long n = unhex(f[1], l[1], a->id, ID_MAX);
    if (n <= 0) return -1;
    for (int i = 0; i < 8; i++) if (number(f[2 + i], l[2 + i], base[i], max[i], &v[i]) < 0) return -1;
    /* the slots two, the pointers 8-aligned, the state 4-aligned, idle
     * below active, a reason of DisconnectSession's 1-5 */
    if (v[0] == v[1] || (v[2] & 7) || (v[3] & 7) || (v[4] & 3) || v[5] >= v[6] || v[7] < 1) return -1;
    memcpy(a->file, f[0], l[0]);
    a->id_len = (size_t)n;
    a->setup = (int)v[0];
    a->bye = (int)v[1];
    a->impl = v[2];
    a->pool = v[3];
    a->state = v[4];
    a->idle = (unsigned)v[5];
    a->active = (unsigned)v[6];
    a->reason = (unsigned)v[7];
    return 0;
}

/* An address of 1 to 16 hex digits: 0, or -1. */
static int hexva(const char *s, size_t len, uintptr_t *out) {
    uintptr_t v = 0;
    if (!s || !len || len > 2 * sizeof v) return -1;
    for (size_t i = 0; i < len; i++) {
        int h = hexval((unsigned char)s[i]);
        if (h < 0) return -1;
        v = v << 4 | (uintptr_t)h;
    }
    *out = v;
    return 0;
}

/* A cp-size line's fields after its kind: 0, or -1 when one is missing,
 * malformed or out of range, or there is one more. */
static int parse_cp(struct cp_plan *c, const char *p, const char *nl) {
    const char *f[18];
    size_t l[18], more;
    unsigned long v[8];
    struct cp_code *code[4] = { &c->tail, &c->reconf, &c->get, &c->set };
    for (int i = 0; i < 18; i++) if (!(f[i] = field(&p, nl, &l[i]))) return -1;
    if (field(&p, nl, &more) || l[0] >= PATH_MAX_ || f[0][0] != '/' || f[0][l[0] - 1] == '/' || memchr(f[0], 0, l[0])) return -1;
    long n = unhex(f[1], l[1], c->id, ID_MAX);
    if (n <= 0) return -1;
    if (number(f[2], l[2], 10, 255, &v[0]) < 0 || number(f[3], l[3], 10, 255, &v[1]) < 0 || number(f[4], l[4], 10, 255, &v[2]) < 0 ||
        number(f[5], l[5], 16, 0xff, &v[3]) < 0) return -1;
    for (int i = 0; i < 4; i++) {
        long b = unhex(f[7 + 2 * i], l[7 + 2 * i], code[i]->b, CP_CODE_MAX);
        if (hexva(f[6 + 2 * i], l[6 + 2 * i], &code[i]->va) < 0 || b < 8 || (i == 0 && b != CP_TAIL)) return -1;
        code[i]->len = (size_t)b;
    }
    for (int i = 0; i < 4; i++) if (number(f[14 + i], l[14 + i], 16, i == 3 ? 0xffff : 0xfff8, &v[4 + i]) < 0) return -1;
    /* three slots, a code past 0, the pointers 8-aligned */
    if (v[0] == v[1] || v[0] == v[2] || v[1] == v[2] || !v[3] || (v[4] & 7) || (v[5] & 7) || (v[6] & 7)) return -1;
    memcpy(c->file, f[0], l[0]);
    c->id_len = (size_t)n;
    c->info = (int)v[0];
    c->connect = (int)v[1];
    c->bye = (int)v[2];
    c->busy = (unsigned)v[3];
    c->d = v[4];
    c->carplay = v[5];
    c->collector = v[6];
    c->possible = v[7];
    return 0;
}

/* The plan (the patcher's plan, "wocplan 1"):
 *   wocplan 1
 *   build-id <hex>
 *   edit <name> <vaddr hex> <stock hex> <patched hex>     (one per region)
 *   redirect <from> <to>                                  (any number up to
 *                                                          REDIRECTS_MAX;
 *                                                          absolute paths)
 *   aa-size <file> <build-id hex> <setup> <disconnect> <impl hex> <pool hex>
 *           <state hex> <idle> <active> <reason>         (at most one; aapd's)
 *   cp-size <file> <build-id hex> <info> <connect> <bye> <busy hex>
 *           <tail vaddr hex> <tail hex> <reconf vaddr hex> <reconf hex>
 *           <get vaddr hex> <get hex> <set vaddr hex> <set hex>
 *           <d hex> <carplay hex> <collector hex> <possible hex>
 *                                                         (at most one; carplay's)
 *   end <edit count>
 * aa-size: Android Auto's cluster geometry is taken from <file> (absolute) at
 * each phone connection, in the Cinemo library build <build-id>
 * (libNmeAndroidAuto): ICinemoAndroidAuto's Setup and DisconnectSession
 * slots (decimal, 0-255), the offsets of CinemoAndroidAuto's NmeAndroidAuto
 * and of that one's setup pool and session state, the most Setup allows of
 * the state, the state of a session and the reason DisconnectSession is
 * given (1-5) ("Android Auto's cluster geometry" below).
 * cp-size: CarPlay's cluster geometry is taken from <file> (absolute), in
 * the Cinemo library build <build-id> (libNmeCarPlay): ICinemoCarPlay's
 * SetInitialInfoResponse, SendConnect and Disconnect slots (decimal, 0-255)
 * and what SetInitialInfoResponse returns while a session initialises; in
 * carplay, the IC_HIGH builder's stack check (14 bytes) and the first
 * bytes (8 to 32) of reconfigureIfPossible and of the update pending's
 * getter and setter, each at its address; where carplay::Application keeps
 * its ApplicationPrivate, and where that one keeps its ICinemoCarPlay, its
 * ConfigCollector and whether it may reconfigure ("CarPlay's cluster
 * geometry" below). Its four res-* edits are Edit 4's.
 * Any other line, kind or version refuses the plan. */
static int parse_plan(struct scratch *s, const char *text, size_t size) {
    struct plan *pl = &s->plan;
    const char *at = text, *end = text + size;
    int lines = 0, ended = 0;
    memset(pl, 0, sizeof *pl);
    while (at < end) {
        const char *nl = memchr(at, '\n', (size_t)(end - at));
        if (!nl) { because(s, "plan: last line not ended"); return -1; }
        const char *p = at;
        size_t l1 = 0, l2 = 0, l3 = 0, l4 = 0, l5 = 0;
        const char *k = field(&p, nl, &l1);
        at = nl + 1;
        if (ended) { because(s, "plan: lines after its end"); return -1; }
        if (!k) { because(s, "plan: empty line"); return -1; }
        if (lines++ == 0) {
            const char *v = field(&p, nl, &l2);
            if (!is(k, l1, "wocplan") || !v || !is(v, l2, "1") || field(&p, nl, &l3)) { because(s, "plan: not a version 1 plan"); return -1; }
        } else if (is(k, l1, "build-id")) {
            const char *v = field(&p, nl, &l2);
            long n = v ? unhex(v, l2, pl->build_id, ID_MAX) : -1;
            if (n <= 0 || field(&p, nl, &l3)) { because(s, "plan: bad build-id"); return -1; }
            pl->build_id_len = (size_t)n;
        } else if (is(k, l1, "edit")) {
            if (pl->n >= EDITS_MAX) { because(s, "plan: more than %d edits", EDITS_MAX); return -1; }
            struct edit *e = &pl->edits[pl->n];
            const char *nm = field(&p, nl, &l2), *va = field(&p, nl, &l3), *st = field(&p, nl, &l4), *pa = field(&p, nl, &l5);
            size_t l6 = 0;
            if (!nm || !va || !st || !pa || field(&p, nl, &l6) || l2 >= NAME_MAX_) { because(s, "plan: bad edit line %d", lines); return -1; }
            memcpy(e->name, nm, l2);
            uintptr_t v = 0;
            for (size_t i = 0; i < l3; i++) {
                int h = hexval((unsigned char)va[i]);
                if (h < 0 || i >= 2 * sizeof v) { because(s, "plan: bad address on line %d", lines); return -1; }
                v = v << 4 | (uintptr_t)h;
            }
            long ns = unhex(st, l4, e->stock, BYTES_MAX), np = unhex(pa, l5, e->patched, BYTES_MAX);
            if (ns <= 0 || ns != np) { because(s, "plan: bad bytes on line %d", lines); return -1; }
            e->vaddr = v;
            e->len = (size_t)ns;
            pl->n++;
        } else if (is(k, l1, "redirect")) {
            if (pl->nr >= REDIRECTS_MAX) { because(s, "plan: more than %d redirects", REDIRECTS_MAX); return -1; }
            struct redirect *r = &pl->redirects[pl->nr];
            const char *from = field(&p, nl, &l2), *to = field(&p, nl, &l3);
            if (!from || !to || field(&p, nl, &l4) || l2 >= PATH_MAX_ || l3 >= PATH_MAX_ || from[0] != '/' || to[0] != '/' ||
                memchr(from, 0, l2) || memchr(to, 0, l3)) {
                because(s, "plan: bad redirect line %d", lines);
                return -1;
            }
            memcpy(r->from, from, l2);
            memcpy(r->to, to, l3);
            pl->nr++;
        } else if (is(k, l1, "aa-size")) {
            if (pl->has_aa) { because(s, "plan: more than one aa-size line"); return -1; }
            if (parse_aa(&pl->aa, p, nl) < 0) { because(s, "plan: bad aa-size line %d", lines); return -1; }
            pl->has_aa = 1;
        } else if (is(k, l1, "cp-size")) {
            if (pl->has_cp) { because(s, "plan: more than one cp-size line"); return -1; }
            if (parse_cp(&pl->cp, p, nl) < 0) { because(s, "plan: bad cp-size line %d", lines); return -1; }
            pl->has_cp = 1;
        } else if (is(k, l1, "end")) {
            const char *v = field(&p, nl, &l2);
            char num[16];
            if (!v || l2 >= sizeof num || field(&p, nl, &l3)) { because(s, "plan: bad end line"); return -1; }
            memcpy(num, v, l2);
            num[l2] = 0;
            if (strtol(num, NULL, 10) != pl->n) { because(s, "plan: %d edits, its end says %s", pl->n, num); return -1; }
            ended = 1;
        } else {
            because(s, "plan: unknown line kind on line %d", lines);
            return -1;
        }
    }
    if (!ended) { because(s, "plan: no end line (cut short)"); return -1; }
    if (!pl->build_id_len) { because(s, "plan: no build-id"); return -1; }
    if (!pl->n) { because(s, "plan: no edits"); return -1; }
    return 0;
}

static int read_file(const char *path, char *buf, size_t max, size_t *size) {
    int fd = open(path, O_RDONLY | O_CLOEXEC);
    if (fd < 0) return -1;
    size_t got = 0;
    for (;;) {
        ssize_t r = read(fd, buf + got, max - got);
        if (r < 0 && errno == EINTR) continue;
        if (r < 0) { close(fd); return -1; }
        if (r == 0) break;
        got += (size_t)r;
        if (got == max) { close(fd); errno = EFBIG; return -1; }
    }
    close(fd);
    *size = got;
    return 0;
}

static int threads(struct scratch *s) {
    size_t n;
    if (read_file("/proc/self/status", s->status_buf, sizeof s->status_buf - 1, &n) < 0) return -1;
    s->status_buf[n] = 0;
    char *t = strstr(s->status_buf, "\nThreads:");
    return t ? atoi(t + 9) : -1;
}

/* The other threads' names (/proc/self/task/<tid>/comm), for the log. */
static void thread_names(char *out, size_t max) {
    out[0] = 0;
    DIR *d = opendir("/proc/self/task");
    if (!d) return;
    struct dirent *e;
    size_t len = 0;
    while ((e = readdir(d)) && len + 24 < max) {
        if (e->d_name[0] == '.' || atol(e->d_name) == (long)getpid()) continue;
        char path[300], comm[32];
        size_t got = 0;
        snprintf(path, sizeof path, "/proc/self/task/%s/comm", e->d_name);
        if (read_file(path, comm, sizeof comm - 1, &got) < 0) continue;
        while (got && (comm[got - 1] == '\n')) got--;
        comm[got] = 0;
        for (char *c = comm; *c; c++)
            if (!((*c >= 'a' && *c <= 'z') || (*c >= 'A' && *c <= 'Z') || (*c >= '0' && *c <= '9') || *c == '_' || *c == '-')) *c = '_';
        len = appendf(out, max, len, "%s%s", len ? "," : "", comm);
    }
    closedir(d);
}

/* Every region inside one file-backed PT_LOAD part, no two overlapping. */
static int place(struct scratch *s, const struct image *img) {
    struct plan *pl = &s->plan;
    for (int i = 0; i < pl->n; i++) {
        struct edit *e = &pl->edits[i];
        if (e->len > UINTPTR_MAX - e->vaddr) { because(s, "%s: address overflow", e->name); return -1; }
        const uintptr_t e_end = e->vaddr + e->len;
        const ElfW(Phdr) *seg = NULL;
        for (int j = 0; j < img->phnum; j++) {
            const ElfW(Phdr) *p = &img->phdr[j];
            if (p->p_type == PT_LOAD && e->vaddr >= p->p_vaddr && e->vaddr - p->p_vaddr <= p->p_filesz &&
                e->len <= p->p_filesz - (e->vaddr - p->p_vaddr)) { seg = p; break; }
        }
        if (!seg) { because(s, "%s: 0x%lx is not in a loaded part of the program", e->name, (unsigned long)e->vaddr); return -1; }
        for (int j = 0; j < img->phnum; j++) {
            const ElfW(Phdr) *p = &img->phdr[j];
            if (p->p_type == PT_GNU_RELRO) {
                const uintptr_t p_end = p->p_memsz <= UINTPTR_MAX - p->p_vaddr ? p->p_vaddr + p->p_memsz : UINTPTR_MAX;
                if (e->vaddr < p_end && p->p_vaddr < e_end) {
                    because(s, "%s: 0x%lx is in the relocated read-only data", e->name, (unsigned long)e->vaddr);
                    return -1;
                }
            }
        }
        e->at = (unsigned char *)(img->base + e->vaddr);
        e->prot = (seg->p_flags & PF_R ? PROT_READ : 0) | (seg->p_flags & PF_W ? PROT_WRITE : 0) | (seg->p_flags & PF_X ? PROT_EXEC : 0);
        for (int k = 0; k < i; k++) {
            const struct edit *o = &pl->edits[k];
            if (e->vaddr < o->vaddr + o->len && o->vaddr < e_end) { because(s, "%s overlaps %s", e->name, o->name); return -1; }
        }
    }
    return 0;
}

static int pages_of(const struct plan *pl, struct page *pages, long psz) {
    int n = 0;
    for (int i = 0; i < pl->n; i++) {
        const struct edit *e = &pl->edits[i];
        uintptr_t first = (uintptr_t)e->at & ~(uintptr_t)(psz - 1), last = ((uintptr_t)e->at + e->len - 1) & ~(uintptr_t)(psz - 1);
        for (uintptr_t pg = first; pg <= last; pg += (uintptr_t)psz) {
            int seen = 0;
            for (int k = 0; k < n; k++) if (pages[k].at == pg) { seen = 1; if (pages[k].prot != e->prot) return -1; }
            if (seen) continue;
            if (n >= PAGES_MAX) return -1;
            pages[n].at = pg;
            pages[n].prot = e->prot;
            n++;
        }
    }
    return n;
}

static void put_stock(const struct plan *pl, int upto) {
    for (int i = 0; i < upto; i++) memcpy(pl->edits[i].at, pl->edits[i].stock, pl->edits[i].len);
}

/* All or nothing. 0 when applied. */
static int apply(struct scratch *s) {
    struct plan *pl = &s->plan;
    struct page *pages = s->pages;
    long psz = sysconf(_SC_PAGESIZE);
    if (psz <= 0) { because(s, "no page size"); return -1; }
    for (int i = 0; i < pl->n; i++) {
        const struct edit *e = &pl->edits[i];
        if (memcmp(e->at, e->stock, e->len) != 0) {
            because(s, "%s at 0x%lx does not read as the plan's stock bytes%s", e->name, (unsigned long)e->vaddr,
                    memcmp(e->at, e->patched, e->len) == 0 ? " (it reads patched: a patched file on disk?)" : "");
            return -1;
        }
    }
    int n = pages_of(pl, pages, psz);
    if (n < 0) { because(s, "edit pages: too many, or one in two segments"); return -1; }
    int opened = 0;
    for (; opened < n; opened++) {
        if (mprotect((void *)pages[opened].at, (size_t)psz, PROT_READ | PROT_WRITE | (pages[opened].prot & PROT_EXEC)) != 0) break;
    }
    if (opened < n) {
        int err = errno;
        for (int k = 0; k < opened; k++)
            if (mprotect((void *)pages[k].at, (size_t)psz, pages[k].prot) != 0) {
                static const char msg[] = "wocpatch: a page could not get its protection back; aborting\n";
                (void)!write(2, msg, sizeof msg - 1);
                abort();
            }
        because(s, "mprotect writable: %s", strerror(err));
        return -1;
    }
    for (int i = 0; i < pl->n; i++) memcpy(pl->edits[i].at, pl->edits[i].patched, pl->edits[i].len);
    const char *bad = NULL;
    for (int i = 0; i < pl->n; i++) if (memcmp(pl->edits[i].at, pl->edits[i].patched, pl->edits[i].len) != 0) { bad = "the written bytes did not read back"; break; }
    if (bad) put_stock(pl, pl->n);
    int failed = 0;
    for (int k = 0; k < n; k++) if (mprotect((void *)pages[k].at, (size_t)psz, pages[k].prot) != 0) failed++;
    if (failed) {
        /* A page kept its writable protection: every page writable again
         * (each was, a moment ago), the stock bytes back, then each page its
         * segment's protection. The program cannot run with a page that does
         * not get it back. */
        static const char msg[] = "wocpatch: a page could not get its protection back; aborting\n";
        for (int k = 0; k < n; k++)
            if (mprotect((void *)pages[k].at, (size_t)psz, PROT_READ | PROT_WRITE | (pages[k].prot & PROT_EXEC)) != 0) {
                (void)!write(2, msg, sizeof msg - 1);
                abort();
            }
        put_stock(pl, pl->n);
        for (int k = 0; k < n; k++)
            if (mprotect((void *)pages[k].at, (size_t)psz, pages[k].prot) != 0) {
                (void)!write(2, msg, sizeof msg - 1);
                abort();
            }
        bad = "mprotect: a page did not take its protection back; the stock bytes are back";
    }
    if (bad) { because(s, "%s", bad); return -1; }
    return 0;
}

static void report(struct scratch *s, int applied) {
    char names[160];
    thread_names(names, sizeof names);
    size_t len = 0;
    len = appendf(s->out, sizeof s->out, len, "{\"v\":1,\"pid\":%ld,\"applied\":%s,\"threads\":%d,\"others\":\"%s\",\"edits\":[",
                  (long)getpid(), applied ? "true" : "false", threads(s), names);
    for (int i = 0; applied && i < s->plan.n && len < sizeof s->out - 64; i++)
        len = appendf(s->out, sizeof s->out, len, "%s\"%s\"", i ? "," : "", s->plan.edits[i].name);
    len = appendf(s->out, sizeof s->out, len, "],\"why\":\"");
    for (const char *c = applied ? "" : s->why; *c && len + 5 < sizeof s->out; c++) {
        if (*c == '"' || *c == '\\') s->out[len++] = '\\';
        s->out[len++] = (unsigned char)*c < 0x20 ? ' ' : *c;
    }
    len = appendf(s->out, sizeof s->out, len, "\"}\n");
    const char *path = getenv("WOC_PATCH_RESULT");
    if (path) {
        int fd = open(path, O_WRONLY | O_TRUNC | O_CLOEXEC | O_NOFOLLOW);
        if (fd >= 0) { (void)!write(fd, s->out, len); close(fd); }
    }
    int l = applied ? snprintf(s->line, sizeof s->line, "wocpatch: applied %d edits in memory\n", s->plan.n)
                    : snprintf(s->line, sizeof s->line, "wocpatch: not applied, the program runs as it ships: %s\n", s->why);
    if (l > 0) (void)!write(2, s->line, (size_t)(l < (int)sizeof s->line ? l : (int)sizeof s->line - 1));
}

/* ---- the redirects ------------------------------------------------------ */

/* The file to open in place of `path` for a read: its redirect's target
 * while that exists, else `path` itself. */
static const char *redirected(const char *path, int reading) {
    int n = __atomic_load_n(&nactive, __ATOMIC_ACQUIRE);
    if (!reading || !path) return path;
    for (int i = 0; i < n; i++) {
        if (strcmp(path, active[i].from) != 0) continue;
        int saved = errno, there = access(active[i].to, F_OK) == 0;
        errno = saved;
        return there ? active[i].to : path;
    }
    return path;
}

static int reads(int flags) { return (flags & O_ACCMODE) == O_RDONLY && !(flags & (O_CREAT | O_TRUNC)); }
static int reads_mode(const char *mode) { return mode && mode[0] == 'r' && !strchr(mode, '+'); }
/* open's mode argument: given with O_CREAT or O_TMPFILE only. */
static int wants_mode(int flags) { return (flags & O_CREAT) || (flags & O_TMPFILE) == O_TMPFILE; }

/* The C library's function `name`, looked up once. */
static void *next(void **slot, const char *name) {
    void *f = __atomic_load_n(slot, __ATOMIC_ACQUIRE);
    if (!f) {
        f = dlsym(RTLD_NEXT, name);
        if (!f) { static const char msg[] = "wocpatch: no next open function; aborting\n"; (void)!write(2, msg, sizeof msg - 1); abort(); }
        __atomic_store_n(slot, f, __ATOMIC_RELEASE);
    }
    return f;
}

/* Each function is defined under its own name with an asm label, which
 * keeps it clear of the C library's _FORTIFY_SOURCE inline of open. */
#define EXPORT __attribute__((visibility("default")))
#define OPEN_LIKE(fn, sym)                                                                     \
    static void *real_##fn;                                                                  \
    EXPORT int fn(const char *path, int flags, ...) __asm__(sym);                              \
    int fn(const char *path, int flags, ...) {                                                 \
        mode_t mode = 0;                                                                       \
        if (wants_mode(flags)) { va_list ap; va_start(ap, flags); mode = va_arg(ap, mode_t); va_end(ap); } \
        return ((int (*)(const char *, int, ...))next(&real_##fn, sym))(redirected(path, reads(flags)), flags, mode); \
    }
#define OPENAT_LIKE(fn, sym)                                                                   \
    static void *real_##fn;                                                                  \
    EXPORT int fn(int dir, const char *path, int flags, ...) __asm__(sym);                     \
    int fn(int dir, const char *path, int flags, ...) {                                        \
        mode_t mode = 0;                                                                       \
        if (wants_mode(flags)) { va_list ap; va_start(ap, flags); mode = va_arg(ap, mode_t); va_end(ap); } \
        return ((int (*)(int, const char *, int, ...))next(&real_##fn, sym))(dir, redirected(path, reads(flags)), flags, mode); \
    }
#define OPEN2_LIKE(fn, sym)                                                                    \
    static void *real_##fn;                                                                  \
    EXPORT int fn(const char *path, int flags) __asm__(sym);                                   \
    int fn(const char *path, int flags) {                                                      \
        return ((int (*)(const char *, int))next(&real_##fn, sym))(redirected(path, reads(flags)), flags); \
    }
#define OPENAT2_LIKE(fn, sym)                                                                  \
    static void *real_##fn;                                                                  \
    EXPORT int fn(int dir, const char *path, int flags) __asm__(sym);                          \
    int fn(int dir, const char *path, int flags) {                                             \
        return ((int (*)(int, const char *, int))next(&real_##fn, sym))(dir, redirected(path, reads(flags)), flags); \
    }
#define FOPEN_LIKE(fn, sym)                                                                    \
    static void *real_##fn;                                                                  \
    EXPORT FILE *fn(const char *path, const char *mode) __asm__(sym);                          \
    FILE *fn(const char *path, const char *mode) {                                             \
        return ((FILE *(*)(const char *, const char *))next(&real_##fn, sym))(redirected(path, reads_mode(mode)), mode); \
    }
#define FREOPEN_LIKE(fn, sym)                                                                  \
    static void *real_##fn;                                                                  \
    EXPORT FILE *fn(const char *path, const char *mode, FILE *f) __asm__(sym);                 \
    FILE *fn(const char *path, const char *mode, FILE *f) {                                    \
        return ((FILE *(*)(const char *, const char *, FILE *))next(&real_##fn, sym))(redirected(path, reads_mode(mode)), mode, f); \
    }

#define INTERPOSERS(X)                                                                         \
    X(OPEN_LIKE, woc_open, "open") X(OPEN_LIKE, woc_open64, "open64")                          \
    X(OPENAT_LIKE, woc_openat, "openat") X(OPENAT_LIKE, woc_openat64, "openat64")              \
    X(OPEN2_LIKE, woc_open_2, "__open_2") X(OPEN2_LIKE, woc_open64_2, "__open64_2")            \
    X(OPENAT2_LIKE, woc_openat_2, "__openat_2") X(OPENAT2_LIKE, woc_openat64_2, "__openat64_2") \
    X(FOPEN_LIKE, woc_fopen, "fopen") X(FOPEN_LIKE, woc_fopen64, "fopen64")                    \
    X(FREOPEN_LIKE, woc_freopen, "freopen") X(FREOPEN_LIKE, woc_freopen64, "freopen64")
#define DEFINE(kind, fn, sym) kind(fn, sym)
INTERPOSERS(DEFINE)

/* ---- Android Auto's receive buffer ------------------------------------- *
 *
 * aapd's Cinemo Android Auto library (libNmeAndroidAuto.so) sets the
 * receive buffer of each phone connection right after accept(), through
 * NmeSockBase::SetRecvBuffer in libNmeBaseClasses, which calls
 * setsockopt(SO_RCVBUF) with the size as given: 16384, built in, in the
 * build iDrive 7 ships (build-id 523deb44...); 65536 or more in the newer
 * build 945c30d1... On the head unit's kernel 16384 fixes the buffer at
 * 32 KB (about 16 KB of window) and turns the kernel's receive-buffer
 * autotuning off for the connection, which carries the phone's video and
 * audio. The phone may send a size of its own later (its connection
 * configuration), which the library sets on the same socket the same way.
 *
 * In aapd, once its plan is applied, the first SO_RCVBUF call of exactly
 * 16384 on a connected TCP socket is skipped (returns 0, the socket keeps
 * autotuning); every later call on that socket, whatever its size, reaches
 * the socket. This relies on the library's own call being the first on
 * each socket. A socket is known by its inode (sockfs numbers each new
 * socket afresh), kept per fd, so a new connection on a reused fd counts
 * as new. An unrelated TCP socket whose first SO_RCVBUF is exactly 16384
 * keeps autotuning too. */
#define RCVBUF_STOCK 16384
/* aapd's hard RLIMIT_NOFILE on the unit: no fd it can open is beyond it.
 * Untouched pages of the table take no memory. */
#define RCVBUF_FDS 4096
#define INO_UNKNOWN ((ino_t)-1)
static int rcvbuf_armed;
static ino_t rcvbuf_seen[RCVBUF_FDS];   /* 0: none seen; INO_UNKNOWN: inode unread */

/* fd's inode when it is a connected TCP socket over IPv4 or IPv6, else 0
 * (INO_UNKNOWN when it is one whose inode could not be read). */
static ino_t connected_tcp(int fd) {
    int type = 0;
    socklen_t tlen = sizeof type;
    struct sockaddr_storage peer;
    socklen_t plen = sizeof peer;
    if (getsockopt(fd, SOL_SOCKET, SO_TYPE, &type, &tlen) != 0 || type != SOCK_STREAM) return 0;
    if (getpeername(fd, (struct sockaddr *)&peer, &plen) != 0) return 0;
    if (peer.ss_family != AF_INET && peer.ss_family != AF_INET6) return 0;
    struct stat st;
    if (fstat(fd, &st) != 0 || st.st_ino == 0 || st.st_ino == INO_UNKNOWN) return INO_UNKNOWN;
    return st.st_ino;
}

static void *real_setsockopt;
EXPORT int woc_setsockopt(int fd, int level, int name, const void *val, socklen_t len) __asm__("setsockopt");
int woc_setsockopt(int fd, int level, int name, const void *val, socklen_t len) {
    if (__atomic_load_n(&rcvbuf_armed, __ATOMIC_ACQUIRE) && level == SOL_SOCKET && name == SO_RCVBUF &&
        val && len == sizeof(int) && fd >= 0 && fd < RCVBUF_FDS) {
        int saved = errno, skip = 0;
        ino_t ino = connected_tcp(fd);
        if (ino) {
            ino_t prev = __atomic_exchange_n(&rcvbuf_seen[fd], ino, __ATOMIC_ACQ_REL);
            if (ino != INO_UNKNOWN && prev != ino && prev != INO_UNKNOWN) {
                int size;
                memcpy(&size, val, sizeof size);
                skip = size == RCVBUF_STOCK;
            }
        }
        errno = saved;
        if (skip) return 0;
    }
    return ((int (*)(int, int, int, const void *, socklen_t))next(&real_setsockopt, "setsockopt"))(fd, level, name, val, len);
}

/* Every one of them looked up now, so no call after this one looks one up
 * (dlsym is not safe in a signal handler or a child of fork). */
#define RESOLVE(kind, fn, sym) next(&real_##fn, sym);
static void resolve_all(void) { INTERPOSERS(RESOLVE) next(&real_setsockopt, "setsockopt"); }

/* ---- the phone's guidance ----------------------------------------------- *
 *
 * Each hook copies what the phone's navigation sent into one datagram, sends
 * it to waze-on-cluster's socket without waiting (dropped when nobody
 * listens or its queue is full) and then calls the program's own function
 * with the same arguments, returning its result. Nothing is changed on the
 * way. A hook that finds anything it does not expect sends nothing.
 *
 * The datagram: "WOCG", version 1, its kind, two bytes 0, then the kind's
 * fields, little-endian; a string a u16 length (at most 255 bytes, cut at a
 * character) and its bytes (guidance_hook.h in the tool reads it).
 *
 * Every read of the SDK's or carplay's memory below goes through
 * safe_copy: an address that cannot be read is an error, not a crash. The
 * objects are taken by what they are, each vtable checked once and the
 * answer kept; one that does not check is left alone, and the program runs
 * as it ships.
 *
 * carplay ("cinemo"). carplay makes its iAP2 session with the Cinemo SDK's
 * CinemoCreateIAP(ICinemoIAP **), which this library exports: it calls the
 * SDK's, and when the session's class implements Cinemo's ICinemoIAP (its
 * RTTI: that interface a public base at offset 0, as libNmeIAP's CinemoIAP
 * has it) and the interface's Open (slot 5, which the SDK exports no name
 * for) is a function of the library that defines that class, points the
 * session at a copy of its vtable in which Open is ours. Open's fourth
 * argument is carplay's configuration, whose pointer at 0x78 is carplay's
 * route guidance: when that object's class implements Cinemo's
 * ICinemoIAPRouteGuidance (as carplay's IapSessionWrapper::
 * RouteGuidanceEvents does) with the interface's 5-slot vtable (its three
 * callbacks and two destructors), Open points it at a copy whose
 * RouteGuidanceUpdate (slot 0) and RouteGuidanceManeuverInformation (slot
 * 1) are ours, then calls the SDK's Open. The vtables are copied whole:
 * every entry from the first to the last that points into a loaded
 * program's code, the session's no more than 256. Each object's own vtable
 * pointer is the only thing written; the SDK's and carplay's vtables stay
 * as they are.
 *
 * The SDK calls the two callbacks with its structs of iAP2's fields, each
 * field a byte saying whether it was sent and its value; their strings and
 * lists live only for the call. Each struct is copied once, up to the last
 * field carplay's own handlers read (at the same offsets in carplay 22.28.3
 * and 23.12.3), and read from the copy; then its strings and lists. A
 * message goes out only when what it holds could be the SDK's: each "sent"
 * byte 0 or 1; each small enum that was sent within iAP2's range
 * (routeGuidanceState 0-6, maneuverState 0-3, display units 0-4,
 * drivingSide and junctionType 0-1); a list's entries readable where it
 * has any; every string readable and valid UTF-8 in its first 255 bytes
 * (cut before a character that does not fit there). One that does not is
 * not sent; the next is looked at the same way. maneuverType and the
 * indices go out as the phone sent them (the tool keeps at most 256
 * manoeuvres and draws a type it has no arrow for as the plain mark), and
 * a list goes out up to its first 64 entries (junction angles 16).
 *
 * aapd ("someip"). aapd passes Android Auto's guidance to the navigation
 * through vsomeip, whose vsomeip_v3::application_impl::send(shared_ptr
 * <message>) (libvsomeip3 3.1.34 and 3.1.37 call it through their vtable,
 * bound by name) this library exports. For each message it asks the service
 * (vsomeip's message_base, as send itself does); a request to
 * ProjectedModeGuiding (0xFB35) setGuidanceState (9), addEventsOnRoute (11)
 * or updateEventsOnRoute (13) goes out with its payload as it is. The first
 * message of each type is checked: its type is vsomeip's message_impl, and
 * its message_base functions are message_base_impl's get_service,
 * get_method and get_interface_version; the payload's type is payload_impl
 * with its get_data and get_length. A type that does not check is passed on
 * untouched from then on. */

#define GUIDE_STR_MAX 255
#define GUIDE_LIST_MAX 64
#define GUIDE_ANGLES_MAX 16
#define GUIDE_BUF 1536
#define GUIDE_PAYLOAD_MAX (60 * 1024)
#define VT_MAX 256
#define VT_CACHE 8
#define PIPES 4
#define PAGE 4096   /* x86-64's */

enum { GUIDE_OFF = 0, GUIDE_CINEMO = 1, GUIDE_SOMEIP = 2 };
enum { GK_CP_UPDATE = 1, GK_CP_MANEUVER = 2, GK_SOMEIP = 3 };

static int guide_mode;   /* set once by the constructor, after the socket */
static int guide_fd = -1;
static struct sockaddr_un guide_addr;
static socklen_t guide_addr_len;

/* Reads that cannot fault: safe_copy copies len bytes (at most PIPE_BUF)
 * from src in this process through a pipe of our own, whose write returns
 * EFAULT for an address that cannot be read (the unit's kernels have no
 * process_vm_readv). A copy takes a pipe no other thread is using, or
 * fails, counted in pipe_misses; it never waits. errno is kept. 0 when every
 * byte was copied. */
static int pipes[PIPES][2];
static int pipe_busy[PIPES];
static int npipes;   /* set once by the constructor */
static int pipe_misses;

static int safe_copy(void *dst, const void *src, size_t len) {
    if (!len) return 0;
    if (len > PIPE_BUF) return -1;
    int saved = errno, r = -1, i = 0;
    while (i < npipes && __atomic_exchange_n(&pipe_busy[i], 1, __ATOMIC_ACQUIRE)) i++;
    if (i < npipes) {
        ssize_t w = write(pipes[i][1], src, len), got = w > 0 ? read(pipes[i][0], dst, (size_t)w) : w;
        r = w == (ssize_t)len && got == w ? 0 : -1;
        if (w <= 0 || got == w) __atomic_store_n(&pipe_busy[i], 0, __ATOMIC_RELEASE);   /* else it holds bytes: kept taken */
    } else {
        __atomic_fetch_add(&pipe_misses, 1, __ATOMIC_RELAXED);
    }
    errno = saved;
    return r;
}

/* The string at src into out (cap bytes, no NUL added): its length, cap
 * when it is longer, -1 when it cannot be read. Read a page at a time, so a
 * short string at the end of a mapping reads. */
static long safe_cstr(char *out, const char *src, size_t cap) {
    size_t got = 0;
    while (got < cap) {
        uintptr_t a = (uintptr_t)src + got;
        size_t n = PAGE - (a & (PAGE - 1));
        if (n > cap - got) n = cap - got;
        if (safe_copy(out + got, (const void *)a, n) < 0) return -1;
        const char *z = memchr(out + got, 0, n);
        if (z) return z - out;
        got += n;
    }
    return (long)cap;
}

/* Whether s holds whole UTF-8 characters only (no overlong form, surrogate
 * or code point past U+10FFFF). */
static int utf8_ok(const unsigned char *s, size_t n) {
    for (size_t i = 0; i < n;) {
        unsigned c = s[i], k, cp, min;
        if (c < 0x80) { i++; continue; }
        if ((c & 0xE0) == 0xC0) k = 1, cp = c & 0x1F, min = 0x80;
        else if ((c & 0xF0) == 0xE0) k = 2, cp = c & 0x0F, min = 0x800;
        else if ((c & 0xF8) == 0xF0) k = 3, cp = c & 0x07, min = 0x10000;
        else return 0;
        if (k >= n - i) return 0;
        for (unsigned j = 1; j <= k; j++) {
            if ((s[i + j] & 0xC0) != 0x80) return 0;
            cp = cp << 6 | (s[i + j] & 0x3F);
        }
        if (cp < min || cp > 0x10FFFF || (cp >= 0xD800 && cp <= 0xDFFF)) return 0;
        i += k + 1;
    }
    return 1;
}

/* A string of the SDK's into out (GUIDE_STR_MAX + 1 bytes): its first
 * GUIDE_STR_MAX bytes at most, cut before a character that does not fit;
 * NULL as empty. Its length; -1 when it cannot be read or is not UTF-8. */
static long take_str(char *out, const char *s) {
    if (!s) return 0;
    long n = safe_cstr(out, s, GUIDE_STR_MAX + 1);
    if (n > GUIDE_STR_MAX) {
        n = GUIDE_STR_MAX;
        while (n && ((unsigned char)out[n] & 0xC0) == 0x80) n--;
    }
    return n >= 0 && utf8_ok((const unsigned char *)out, (size_t)n) ? n : -1;
}

struct wbuf { unsigned char *b; size_t n, cap; int bad; };

static void put(struct wbuf *w, const void *p, size_t n) {
    if (w->bad || n > w->cap - w->n) { w->bad = 1; return; }
    memcpy(w->b + w->n, p, n);
    w->n += n;
}
static void put8(struct wbuf *w, unsigned v) { unsigned char c = (unsigned char)v; put(w, &c, 1); }
static void put16(struct wbuf *w, unsigned v) { unsigned char c[2] = { (unsigned char)v, (unsigned char)(v >> 8) }; put(w, c, 2); }
static void put32(struct wbuf *w, uint32_t v) {
    unsigned char c[4] = { (unsigned char)v, (unsigned char)(v >> 8), (unsigned char)(v >> 16), (unsigned char)(v >> 24) };
    put(w, c, 4);
}
static void putstr(struct wbuf *w, const char *s, long n) {
    put16(w, (unsigned)n);
    if (n) put(w, s, (size_t)n);
}
static void head(struct wbuf *w, unsigned kind) { put(w, "WOCG", 4); put8(w, 1); put8(w, kind); put16(w, 0); }

static void send_iov(struct iovec *iov, int n) {
    struct msghdr m;
    memset(&m, 0, sizeof m);
    m.msg_name = &guide_addr;
    m.msg_namelen = guide_addr_len;
    m.msg_iov = iov;
    m.msg_iovlen = (size_t)n;
    int saved = errno;
    (void)sendmsg(guide_fd, &m, MSG_DONTWAIT | MSG_NOSIGNAL);
    errno = saved;
}
static void send_buf(const struct wbuf *w) {
    if (w->bad) return;
    struct iovec iov = { w->b, w->n };
    send_iov(&iov, 1);
}

/* Whether a points into a loaded object's executable segment. */
struct exec_hit { uintptr_t a; int hit; };
static int exec_of(struct dl_phdr_info *info, size_t size, void *data) {
    struct exec_hit *e = data;
    (void)size;
    for (int i = 0; i < info->dlpi_phnum; i++) {
        const ElfW(Phdr) *p = &info->dlpi_phdr[i];
        uintptr_t lo = info->dlpi_addr + p->p_vaddr;
        if (p->p_type == PT_LOAD && (p->p_flags & PF_X) && e->a >= lo && e->a - lo < p->p_memsz) {
            e->hit = 1;
            return 1;
        }
    }
    return 0;
}
static int in_code(const void *a) {
    struct exec_hit e = { (uintptr_t)a, 0 };
    dl_iterate_phdr(exec_of, &e);
    return e.hit;
}
/* The end of the loaded object's readable segment (a PT_LOAD) that holds
 * the address a; 0 when none does. */
struct read_scan { uintptr_t a, end; };
static int segment_of(struct dl_phdr_info *info, size_t size, void *data) {
    struct read_scan *r = data;
    (void)size;
    for (int i = 0; i < info->dlpi_phnum; i++) {
        const ElfW(Phdr) *p = &info->dlpi_phdr[i];
        uintptr_t lo = info->dlpi_addr + p->p_vaddr;
        if (p->p_type == PT_LOAD && (p->p_flags & PF_R) && r->a >= lo && r->a - lo < p->p_memsz) {
            r->end = lo + p->p_memsz;
            return 1;
        }
    }
    return 0;
}
static uintptr_t segment_end(const void *a) {
    struct read_scan r = { (uintptr_t)a, 0 };
    dl_iterate_phdr(segment_of, &r);
    return r.end;
}
/* Whether len bytes from a lie in one loaded object's readable segment. */
static int readable(const void *a, size_t len) {
    uintptr_t end = segment_end(a);
    return end && len <= end - (uintptr_t)a;
}

/* A vtable copy: the program's vtable and ours, each pointing at slot 0. */
struct vt_copy { void **orig, **copy; };
static struct vt_copy vt_cache[VT_CACHE];
static int vt_count;
static int vt_lock;

static void lock(int *l) { while (__atomic_exchange_n(l, 1, __ATOMIC_ACQUIRE)) ; }
static void unlock(int *l) { __atomic_store_n(l, 0, __ATOMIC_RELEASE); }

/* The program's vtable whose copy is vt; NULL if it is not one of ours. */
static void **orig_of(void **vt) {
    int n = __atomic_load_n(&vt_count, __ATOMIC_ACQUIRE);
    for (int i = 0; i < n; i++) if (vt_cache[i].copy == vt) return vt_cache[i].orig;
    return NULL;
}

/* A copy of vt's n slots (and the two words before slot 0) with slots
 * repl[i] replaced by fns[i]; one per vtable, kept for the process's life.
 * NULL when the cache is full, memory is short or vt cannot be read. The
 * copy is made before vt_lock is taken: only memory work is done under it. */
static void **copy_of(void **vt, int n, const int *repl, void *const *fns, int nrepl) {
    void **got = NULL, **block = malloc((size_t)(n + 2) * sizeof *block);
    if (!block || safe_copy(block, vt - 2, (size_t)(n + 2) * sizeof *block) != 0) {
        free(block);
        return NULL;
    }
    for (int i = 0; i < nrepl; i++) block[2 + repl[i]] = fns[i];
    lock(&vt_lock);
    for (int i = 0; i < vt_count && !got; i++) if (vt_cache[i].orig == vt) got = vt_cache[i].copy;
    if (!got && vt_count < VT_CACHE) {
        vt_cache[vt_count].orig = vt;
        vt_cache[vt_count].copy = block + 2;
        __atomic_store_n(&vt_count, vt_count + 1, __ATOMIC_RELEASE);
        got = block + 2;
        block = NULL;
    }
    unlock(&vt_lock);
    free(block);
    return got;
}

/* How many slots vt has (entries pointing into code, from slot 0, all in
 * the segment that holds it), up to max + 1; -1 when the vtable cannot be
 * read. */
static int slots_of(void **vt, int max) {
    uintptr_t end = segment_end(vt - 2);
    if (!end || end - (uintptr_t)(vt - 2) < 3 * sizeof(void *)) return -1;
    size_t words = (end - (uintptr_t)vt) / sizeof(void *);
    if (words > (size_t)max + 1) words = (size_t)max + 1;
    void *w[VT_MAX + 1];
    if (words > sizeof w / sizeof w[0] || safe_copy(w, vt, words * sizeof(void *)) < 0) return -1;
    int n = 0;
    while ((size_t)n < words && in_code(w[n])) n++;
    return n;
}

/* ---- what an object is: its RTTI ------------------------------------------ */

/* libstdc++'s typeinfo classes for a class with one base and with several,
 * as a typeinfo's first word holds them; NULL in a program without
 * libstdc++. Set once by the constructor. */
static const void *si_type, *vmi_type;

/* A vtable's offset-to-top and typeinfo (its words -2 and -1). */
static int vt_head(void **vt, const void *h[2]) { return safe_copy(h, vt - 2, 2 * sizeof(void *)); }

/* Whether the typeinfo at ti names the class name (mangled: "10ICinemoIAP"). */
static int ti_named(const void *ti, const char *name) {
    const char *w[2];
    char n[128];
    if (!ti || ((uintptr_t)ti & 7) || safe_copy(w, ti, sizeof w) < 0 || !w[1]) return 0;
    long len = safe_cstr(n, w[1], sizeof n - 1);
    if (len < 0 || len >= (long)sizeof n - 1) return 0;
    n[len] = 0;
    return strcmp(n[0] == '*' ? n + 1 : n, name) == 0;
}

/* Whether the class whose typeinfo is at ti is the class name or has it as
 * a public, non-virtual base at offset 0, depth levels down at most: an
 * object of it, by its primary vtable, is then one of name. libstdc++'s
 * typeinfo: a single base's typeinfo at word 2; several bases' count at
 * byte 20 and, from byte 24, each base's typeinfo and its offset << 8 |
 * flags (1 virtual, 2 public). */
static int derives(const void *ti, const char *name, int depth) {
    const void *w[3];
    if (ti_named(ti, name)) return 1;
    if (depth <= 0 || safe_copy(w, ti, sizeof w) < 0) return 0;
    if (si_type && w[0] == si_type) return derives(w[2], name, depth - 1);
    if (!vmi_type || w[0] != vmi_type) return 0;
    uint32_t count;
    if (safe_copy(&count, (const char *)ti + 20, sizeof count) < 0 || count > 8) return 0;
    for (uint32_t i = 0; i < count; i++) {
        const void *b[2];
        if (safe_copy(b, (const char *)ti + 24 + 16 * i, sizeof b) < 0) return 0;
        if ((intptr_t)b[1] == 2 && derives(b[0], name, depth - 1)) return 1;
    }
    return 0;
}

/* Vtables looked at, each with whether it checked; at most VT_CACHE of a
 * kind (past that, a new one does not check). A check that failed while a
 * copy found every pipe taken is not kept: the vtable is looked at again. */
struct vt_type { void **vt; int ok; };
struct vt_types { struct vt_type t[VT_CACHE]; int n; };
static int type_lock;

static int checked(struct vt_types *c, void **vt, void *obj, int (*check)(void **, void *)) {
    int n = __atomic_load_n(&c->n, __ATOMIC_ACQUIRE);
    for (int i = 0; i < n; i++) if (c->t[i].vt == vt) return c->t[i].ok;
    if (n >= VT_CACHE) return 0;
    int misses = __atomic_load_n(&pipe_misses, __ATOMIC_RELAXED), ok = check(vt, obj);
    if (!ok && __atomic_load_n(&pipe_misses, __ATOMIC_RELAXED) != misses) return 0;
    lock(&type_lock);
    n = c->n;
    if (n < VT_CACHE) {
        c->t[n].vt = vt;
        c->t[n].ok = ok;
        __atomic_store_n(&c->n, n + 1, __ATOMIC_RELEASE);
    }
    unlock(&type_lock);
    return ok;
}

/* The pipes safe_copy reads through and libstdc++'s typeinfo classes, for
 * every hook: made once, by the constructor. NULL, or why there is no pipe
 * to read through. */
static const char *reads_init(void) {
    static int done;
    static const char *why;
    if (done) return why;
    done = 1;
    char a = 1, b = 0;
    while (npipes < PIPES && pipe2(pipes[npipes], O_CLOEXEC | O_NONBLOCK) == 0) npipes++;
    if (!npipes || safe_copy(&b, &a, 1) < 0 || b != 1) why = "no pipe to read through";
    void **si = dlsym(RTLD_DEFAULT, "_ZTVN10__cxxabiv120__si_class_type_infoE");
    void **vmi = dlsym(RTLD_DEFAULT, "_ZTVN10__cxxabiv121__vmi_class_type_infoE");
    si_type = si ? si + 2 : NULL;
    vmi_type = vmi ? vmi + 2 : NULL;
    return why;
}

/* ---- carplay ----------------------------------------------------------- */

/* carplay's iAP2 route guidance (ICinemoIAPRouteGuidance): each callback's
 * struct up to the last field carplay 22.28.3 and 23.12.3 read. */
#define UPDATE_SIZE 0xac
#define MANEUVER_SIZE 0x74
#define AT(s, o, t) (*(const t *)((const unsigned char *)(s) + (o)))
static int flags_ok(const unsigned char *s, const unsigned short *at, int n) {
    for (int i = 0; i < n; i++) if (s[at[i]] > 1) return 0;
    return 1;
}
/* The enum at o, sent when the byte at f says so, at most max then. */
static int in_range(const unsigned char *s, unsigned f, unsigned o, unsigned max) { return !s[f] || s[o] <= max; }

static void send_update(const void *at) {
    static const unsigned short sent[] = { 0x10, 0x12, 0x18, 0x74, 0x80, 0x90, 0xa8 };
    unsigned char s[UPDATE_SIZE] __attribute__((aligned(8)));
    if (!at || ((uintptr_t)at & 7) || safe_copy(s, at, sizeof s) < 0 || !flags_ok(s, sent, (int)(sizeof sent / sizeof sent[0]))) return;
    /* routeGuidanceState 0-6, maneuverState 0-3, display units 0-4 */
    if (!in_range(s, 0x10, 0x11, 6) || !in_range(s, 0x12, 0x13, 3) || !in_range(s, 0x90, 0x91, 4)) return;
    uint64_t count = AT(s, 0x98, uint64_t);   /* routeGuidanceManeuverCurrentList */
    const uint16_t *at_list = AT(s, 0xa0, const uint16_t *);
    uint16_t list[GUIDE_LIST_MAX];
    unsigned n = count < GUIDE_LIST_MAX ? (unsigned)count : GUIDE_LIST_MAX;   /* its first n */
    if (n && (!at_list || safe_copy(list, at_list, n * sizeof *list) < 0)) return;
    char dist[GUIDE_STR_MAX + 1], road[GUIDE_STR_MAX + 1];
    long nd = take_str(dist, s[0x80] ? AT(s, 0x88, const char *) : NULL);   /* the distance's display string */
    long nr = take_str(road, s[0x18] ? AT(s, 0x20, const char *) : NULL);   /* currentRoadName */
    if (nd < 0 || nr < 0) return;
    unsigned char b[GUIDE_BUF];
    struct wbuf w = { b, 0, sizeof b, 0 };
    head(&w, GK_CP_UPDATE);
    unsigned flags = (s[0x10] ? 1u : 0) | (s[0x12] ? 2u : 0) | (s[0x74] ? 4u : 0) | (s[0x80] ? 8u : 0) |
                     (s[0x90] ? 16u : 0) | (s[0x18] ? 32u : 0) | (s[0xa8] ? 64u : 0) | (n ? 128u : 0);
    put16(&w, flags);
    put8(&w, s[0x10] ? s[0x11] : 0);                         /* routeGuidanceState */
    put8(&w, s[0x12] ? s[0x13] : 0);                         /* maneuverState */
    put32(&w, s[0x74] ? AT(s, 0x78, uint32_t) : 0);          /* distanceToNextManeuver */
    put8(&w, s[0x90] ? s[0x91] : 0);                         /* its display units */
    put16(&w, s[0xa8] ? AT(s, 0xaa, uint16_t) : 0);          /* routeGuidanceManeuverCount */
    putstr(&w, dist, nd);
    putstr(&w, road, nr);
    put16(&w, n);
    for (unsigned i = 0; i < n; i++) put16(&w, list[i]);
    send_buf(&w);
}

static void send_maneuver(const void *at) {
    static const unsigned short sent[] = { 0x18, 0x28, 0x30, 0x40, 0x48, 0x58, 0x5a, 0x5c, 0x70 };
    unsigned char s[MANEUVER_SIZE] __attribute__((aligned(8)));
    if (!at || ((uintptr_t)at & 7) || safe_copy(s, at, sizeof s) < 0 || !flags_ok(s, sent, (int)(sizeof sent / sizeof sent[0]))) return;
    /* display units 0-4, drivingSide and junctionType 0-1 */
    if (!in_range(s, 0x58, 0x59, 4) || !in_range(s, 0x5a, 0x5b, 1) || !in_range(s, 0x5c, 0x5d, 1)) return;
    uint64_t count = AT(s, 0x60, uint64_t);   /* junctionElementAngle */
    const int16_t *at_angles = AT(s, 0x68, const int16_t *);
    int16_t angles[GUIDE_ANGLES_MAX];
    unsigned n = count < GUIDE_ANGLES_MAX ? (unsigned)count : GUIDE_ANGLES_MAX;   /* its first n */
    if (n && (!at_angles || safe_copy(angles, at_angles, n * sizeof *angles) < 0)) return;
    char dist[GUIDE_STR_MAX + 1], road[GUIDE_STR_MAX + 1], desc[GUIDE_STR_MAX + 1];
    long nd = take_str(dist, s[0x48] ? AT(s, 0x50, const char *) : NULL);   /* the distance's display string */
    long nr = take_str(road, s[0x30] ? AT(s, 0x38, const char *) : NULL);   /* afterManeuverRoadName */
    long ns = take_str(desc, s[0x18] ? AT(s, 0x20, const char *) : NULL);   /* maneuverDescription */
    if (nd < 0 || nr < 0 || ns < 0) return;
    unsigned char b[GUIDE_BUF];
    struct wbuf w = { b, 0, sizeof b, 0 };
    head(&w, GK_CP_MANEUVER);
    unsigned flags = (s[0x28] ? 1u : 0) | (s[0x30] ? 2u : 0) | (s[0x18] ? 4u : 0) | (s[0x40] ? 8u : 0) |
                     (s[0x48] ? 16u : 0) | (s[0x58] ? 32u : 0) | (s[0x5a] ? 64u : 0) | (s[0x5c] ? 128u : 0) |
                     (s[0x70] ? 256u : 0);
    put16(&w, flags);
    put16(&w, AT(s, 0x10, uint16_t));                                   /* index */
    put8(&w, s[0x28] ? s[0x29] : 0);                                    /* maneuverType */
    put8(&w, s[0x5a] ? s[0x5b] : 0);                                    /* drivingSide */
    put8(&w, s[0x5c] ? s[0x5d] : 0);                                    /* junctionType */
    put16(&w, s[0x70] ? (uint16_t)AT(s, 0x72, int16_t) : 0);            /* junctionElementExitAngle */
    put32(&w, s[0x40] ? AT(s, 0x44, uint32_t) : 0);                     /* distanceBetweenManeuver */
    put8(&w, s[0x58] ? s[0x59] : 0);                                    /* its display units */
    putstr(&w, dist, nd);
    putstr(&w, road, nr);
    putstr(&w, desc, ns);
    put8(&w, n);
    for (unsigned i = 0; i < n; i++) put16(&w, (uint16_t)angles[i]);
    send_buf(&w);
}

typedef long (*cb_fn)(void *, const void *);
static long rg_update(void *self, const void *s) {
    send_update(s);
    return ((cb_fn)orig_of(*(void ***)self)[0])(self, s);
}
static long rg_maneuver(void *self, const void *s) {
    send_maneuver(s);
    return ((cb_fn)orig_of(*(void ***)self)[1])(self, s);
}

/* carplay's route guidance: its class implements ICinemoIAPRouteGuidance,
 * and its vtable is that interface's 5 slots. */
static int route_guidance_ok(void **vt, void *obj) {
    const void *h[2];
    (void)obj;
    return vt_head(vt, h) == 0 && !h[0] && derives(h[1], "23ICinemoIAPRouteGuidance", 4) && slots_of(vt, 6) == 5;
}
/* The session: its class implements ICinemoIAP, and the interface's Open
 * (slot 5) is a function of the library that defines that class. */
static int session_ok(void **vt, void *obj) {
    const void *h[2];
    void *open;
    Dl_info of_open, of_class;
    (void)obj;
    return vt_head(vt, h) == 0 && !h[0] && derives(h[1], "10ICinemoIAP", 4) && slots_of(vt, 6) > 5 &&
           safe_copy(&open, vt + 5, sizeof open) == 0 && dladdr(open, &of_open) && dladdr(h[1], &of_class) &&
           of_open.dli_fbase == of_class.dli_fbase;
}
static struct vt_types rg_types, iap_types;

/* Points carplay's route guidance object at our copy of its vtable. */
static void hook_route_guidance(void *obj) {
    void **vt;
    if (!obj || ((uintptr_t)obj & 7) || safe_copy(&vt, obj, sizeof vt) < 0) return;
    if (!vt || ((uintptr_t)vt & 7) || orig_of(vt) || !checked(&rg_types, vt, obj, route_guidance_ok)) return;
    static const int repl[] = { 0, 1 };
    void *const fns[] = { (void *)rg_update, (void *)rg_maneuver };
    void **copy = copy_of(vt, 5, repl, fns, 2);
    if (copy) __atomic_store_n((void ***)obj, copy, __ATOMIC_RELEASE);
}

typedef long (*open_fn)(void *, long, long, long, long, long);
static long iap_open(void *self, long a1, long a2, long config, long a4, long a5) {
    void **orig = orig_of(*(void ***)self), *rg;
    if (config && !(config & 7) && safe_copy(&rg, (const char *)config + 0x78, sizeof rg) == 0) hook_route_guidance(rg);
    return ((open_fn)orig[5])(self, a1, a2, config, a4, a5);
}

typedef int (*create_fn)(void **);
static void *real_create_iap;
EXPORT int woc_create_iap(void **out) __asm__("CinemoCreateIAP");
int woc_create_iap(void **out) {
    int r = ((create_fn)next(&real_create_iap, "CinemoCreateIAP"))(out);
    if (r != 0 || !out || !*out || __atomic_load_n(&guide_mode, __ATOMIC_ACQUIRE) != GUIDE_CINEMO) return r;
    void *obj = *out, **vt;
    if (((uintptr_t)obj & 7) || safe_copy(&vt, obj, sizeof vt) < 0) return r;
    if (!vt || ((uintptr_t)vt & 7) || orig_of(vt) || !checked(&iap_types, vt, obj, session_ok)) return r;
    int n = slots_of(vt, VT_MAX);
    if (n <= 5 || n > VT_MAX) return r;
    static const int repl[] = { 5 };
    void *const fns[] = { (void *)iap_open };
    void **copy = copy_of(vt, n, repl, fns, 1);
    if (copy) __atomic_store_n((void ***)obj, copy, __ATOMIC_RELEASE);
    return r;
}

/* ---- aapd ---------------------------------------------------------------- */

/* vsomeip's message and payload, by their vtables (vsomeip 3.1's
 * interface): message (virtual base message_base, its offset in the vtable's
 * word -3) slot 2 get_payload; message_base slots 5 get_service, 9
 * get_method, 18 get_interface_version; payload slots 5 get_data (const),
 * 8 get_length. */
static struct vt_types msg_types, payload_types;

static int named(void *fn, const char *suffix) {
    Dl_info info;
    if (!dladdr(fn, &info) || !info.dli_sname) return 0;
    size_t a = strlen(info.dli_sname), b = strlen(suffix);
    return a >= b && strcmp(info.dli_sname + a - b, suffix) == 0;
}
static int type_named(void **vt, const char *name) {
    const void *h[2];
    return vt_head(vt, h) == 0 && ti_named(h[1], name);
}
/* message's message_base vtable, from obj (a message) and its vtable vt. */
static void **base_vt(void *obj, void **vt) { return *(void ***)((char *)obj + ((const intptr_t *)vt)[-3]); }

static int message_ok(void **vt, void *obj) {
    if (!type_named(vt, "N10vsomeip_v312message_implE") || !readable(vt - 3, sizeof(void *)) || slots_of(vt, 3) < 3) return 0;
    void **base = base_vt(obj, vt);
    return base && !((uintptr_t)base & 7) && slots_of(base, 19) >= 19 && named(base[5], "message_base_impl11get_serviceEv") &&
           named(base[9], "message_base_impl10get_methodEv") && named(base[18], "message_base_impl21get_interface_versionEv");
}
static int payload_ok(void **vt, void *obj) {
    (void)obj;
    return type_named(vt, "N10vsomeip_v312payload_implE") && slots_of(vt, 9) >= 9 &&
           named(vt[5], "NK10vsomeip_v312payload_impl8get_dataEv") && named(vt[8], "NK10vsomeip_v312payload_impl10get_lengthEv");
}

/* Drops a std::shared_ptr's reference (libstdc++'s _Sp_counted_base: its
 * use count at 8, weak count at 12; _M_dispose slot 2, _M_destroy 3). */
static void release(void *ctrl) {
    if (!ctrl) return;
    if (__atomic_fetch_sub((int *)((char *)ctrl + 8), 1, __ATOMIC_ACQ_REL) == 1) {
        ((void (*)(void *))(*(void ***)ctrl)[2])(ctrl);
        if (__atomic_fetch_sub((int *)((char *)ctrl + 12), 1, __ATOMIC_ACQ_REL) == 1) ((void (*)(void *))(*(void ***)ctrl)[3])(ctrl);
    }
}

static void see_message(void *msg) {
    if (!msg || ((uintptr_t)msg & 7)) return;
    void **vt = *(void ***)msg;
    if (!vt || ((uintptr_t)vt & 7) || !checked(&msg_types, vt, msg, message_ok)) return;
    char *base = (char *)msg + ((const intptr_t *)vt)[-3];
    void **bvt = *(void ***)base;
    if (((uint16_t (*)(void *))bvt[5])(base) != 0xFB35) return;
    uint16_t method = ((uint16_t (*)(void *))bvt[9])(base);
    if (method != 9 && method != 11 && method != 13) return;
    uint8_t version = ((uint8_t (*)(void *))bvt[18])(base);
    void *sp[2] = { NULL, NULL };   /* the shared_ptr<payload> get_payload returns */
    ((void (*)(void *, void *))vt[2])(sp, msg);
    void **pvt = sp[0] ? *(void ***)sp[0] : NULL;
    if (pvt && !((uintptr_t)pvt & 7) && checked(&payload_types, pvt, sp[0], payload_ok)) {
        const unsigned char *data = ((const unsigned char *(*)(void *))pvt[5])(sp[0]);
        uint32_t len = ((uint32_t (*)(void *))pvt[8])(sp[0]);
        if ((data || !len) && len <= GUIDE_PAYLOAD_MAX) {
            unsigned char b[16];
            struct wbuf w = { b, 0, sizeof b, 0 };
            head(&w, GK_SOMEIP);
            put16(&w, method);
            put8(&w, version);
            put8(&w, 0);
            put32(&w, len);
            struct iovec iov[2] = { { b, w.n }, { (void *)data, len } };
            if (!w.bad) send_iov(iov, len ? 2 : 1);
        }
    }
    release(sp[1]);
}

typedef void (*send_fn)(void *, void *);
static void *real_send;
#define SEND_SYM "_ZN10vsomeip_v316application_impl4sendESt10shared_ptrINS_7messageEE"
EXPORT void woc_someip_send(void *self, void *message) __asm__(SEND_SYM);
void woc_someip_send(void *self, void *message) {
    if (__atomic_load_n(&guide_mode, __ATOMIC_ACQUIRE) == GUIDE_SOMEIP && message) see_message(*(void **)message);
    ((send_fn)next(&real_send, SEND_SYM))(self, message);
}

/* ---- Android Auto's cluster geometry ------------------------------------ *
 *
 * (PATCH.md "Map size at runtime".) aapd gives Cinemo's Android Auto
 * library (libNmeAndroidAuto) the displays' video configuration once, as a
 * metapool, with ICinemoAndroidAuto::Setup; the library copies it into a
 * metapool of its own, which it reads again at every phone connection,
 * before it describes the displays to the phone: per display,
 * GetItemCount(AndroidAuto_Video_Resolution, 0, 0, <display>, -1), then
 * that display's keys. A plan with an aa-size line makes the cluster's
 * display take its geometry from the plan's file (patchd's, map_size.js
 * fileText) at that read, once the plan is applied:
 *
 *   - aapd makes its object with the Cinemo SDK's
 *     CinemoCreateAndroidAuto(ICinemoAndroidAuto **), bound by name, which
 *     this library exports: it calls the SDK's and, when the object's class
 *     is CinemoAndroidAuto (its RTTI) and its vtable, Setup and
 *     DisconnectSession are in the library build the plan names (by GNU
 *     build-id), points it at a copy of its vtable whose Setup is ours;
 *   - Setup calls the library's; when that succeeds, it takes the object's
 *     NmeAndroidAuto (at the plan's impl offset: that class by its RTTI, its
 *     vtable in that build) and that one's setup pool (at the plan's pool
 *     offset), which must be libNmeBaseClasses' NmeMetapool (its vtable
 *     _ZTV11NmeMetapool's, slots 13, 17 and 28 its GetUint32, AddUint32 and
 *     GetItemCount by name), and points the pool at a copy of that vtable
 *     whose GetItemCount is ours. Each later Setup's new pool is taken the
 *     same way;
 *   - GetItemCount, asked for AndroidAuto_Video_Resolution of a display with
 *     any configuration (-1), where that display's Display_Type is the
 *     cluster (1) and it has one configuration, writes the file's geometry
 *     over that display's 17 keys (AddUint32 replaces an item; the values
 *     there are read first and put back should a write fail), then calls
 *     the library's. Every other call goes to it unchanged. The geometry is
 *     the file's only when the file is whole and consistent (its version,
 *     seq and end, each key once, a stream of the resolution, margins and
 *     insets inside it); else the values stay as they are. The text of the
 *     file the session took goes to the session file the env names
 *     (WOC_AA_SESSION, made by arming for aapd's user: written in place, in
 *     one write), for the render; when the session keeps aapd's own
 *     geometry, or one it cannot tell, that file is emptied;
 *   - a thread of ours watches the file's folder (inotify, set up by the
 *     first Setup taken): when the file's geometry differs from the one the
 *     session running took and the session is active (the plan's state
 *     value), it ends the session with DisconnectSession(<reason>), as aapd
 *     does when the phone goes, so that the phone's next connection takes
 *     it. A session still starting is looked at again every 0.5 s for up to
 *     10 s. A file whose seq alone changed ends nothing.
 *
 * What does not check is left as it ships, said once on stderr. Each
 * session's change of the cluster's geometry, and each session ended, is
 * said too. */

#define AA_KEYS 17
#define POOL_GET 13     /* NmeMetapool::GetUint32(const char *, unsigned, unsigned, unsigned *) */
#define POOL_ADD 17     /* NmeMetapool::AddUint32(const char *, unsigned, unsigned, unsigned, unsigned) */
#define POOL_COUNT 28   /* NmeMetapool::GetItemCount(const char *, CINEMO_METATYPE, CINEMO_METALANG, unsigned, unsigned) */
#define AA_CLUSTER 1    /* AndroidAuto_Video_Display_Type of the cluster's display */
#define AA_SESSION_WAIT 20   /* times 0.5 s */

/* The keys the file sets, in a geometry's order. */
static const char *const aa_keys[AA_KEYS] = {
    "AndroidAuto_Video_Resolution", "AndroidAuto_Video_DPI", "AndroidAuto_Video_Real_DPI",
    "AndroidAuto_Video_Margin_Left", "AndroidAuto_Video_Margin_Top", "AndroidAuto_Video_Margin_Right", "AndroidAuto_Video_Margin_Bottom",
    "AndroidAuto_Video_WidthMargin", "AndroidAuto_Video_HeightMargin",
    "AndroidAuto_Video_Current_Insets_Left", "AndroidAuto_Video_Current_Insets_Top",
    "AndroidAuto_Video_Current_Insets_Right", "AndroidAuto_Video_Current_Insets_Bottom",
    "AndroidAuto_Video_Stable_Insets_Left", "AndroidAuto_Video_Stable_Insets_Top",
    "AndroidAuto_Video_Stable_Insets_Right", "AndroidAuto_Video_Stable_Insets_Bottom",
};

struct geom { uint32_t v[AA_KEYS]; unsigned long seq; };

typedef int (*pool_get_fn)(void *, const char *, unsigned, unsigned, uint32_t *);
typedef int (*pool_add_fn)(void *, const char *, unsigned, unsigned, uint32_t, unsigned);
typedef size_t (*pool_count_fn)(void *, const char *, int, int, unsigned, unsigned);
typedef int (*setup_fn)(void *, void *);
typedef int (*bye_fn)(void *, unsigned);

static struct aa_plan aa;   /* set once by the constructor, before aa_on */
static int aa_on;
static void *aa_self, *aa_impl;   /* the object whose Setup was taken, its NmeAndroidAuto */
static struct vt_types aa_types, impl_types, pool_types;
static const char *aa_why = "";   /* why the last check of an object failed, for the log */
static int watching;

/* What the session running took: its geometry, once a session started. */
static struct geom session;
static int session_known, session_lock;

/* One line on stderr (the journal), in one write. */
static void __attribute__((format(printf, 1, 2))) say(const char *fmt, ...) {
    static const char head[] = "wocpatch: map size: ";
    char line[400];
    size_t n = sizeof head - 1, room = sizeof line - n - 1;
    memcpy(line, head, n);
    va_list ap;
    va_start(ap, fmt);
    int m = vsnprintf(line + n, room, fmt, ap);
    va_end(ap);
    if (m < 0) return;
    n += (size_t)m < room ? (size_t)m : room - 1;
    line[n++] = '\n';
    int saved = errno;
    (void)!write(2, line, n);
    errno = saved;
}

/* Said once: each flag a kind of line. */
static int said_obj, said_impl, said_pool, said_copy, said_count, said_values, said_state;
#define SAY_ONCE(flag, ...) do { if (!__atomic_exchange_n(&(flag), 1, __ATOMIC_ACQ_REL)) say(__VA_ARGS__); } while (0)

/* Why the file was last not taken, said when it changes. */
static char file_why[200];
static int file_lock;
static void file_said(const char *why) {
    lock(&file_lock);
    int fresh = strcmp(file_why, why) != 0;
    if (fresh) snprintf(file_why, sizeof file_why, "%s", why);
    unlock(&file_lock);
    if (fresh && why[0]) say("%s: the cluster display keeps the geometry it has", why);
}

/* A map-size file (FILE_MAX bytes at most; its text in text, *len its
 * length), version 1 (map_size.js fileText): "wocsize 1" first, "end
 * <seq>" last with its seq, each of the n keys once with counts[i] whole
 * numbers (into got[i]), any other line passed over. Its seq, or -1 with
 * why. */
#define FILE_MAX 4096
#define KEYS_MAX 6
static long read_size(const char *file, const char *const *keys, const int *counts, int nk, unsigned long got[][4], char *text, size_t *len,
                      char *why, size_t cap) {
    unsigned long seq = 0, end = 0, v;
    int seen[KEYS_MAX] = { 0 }, has_seq = 0, ended = 0, lines = 0;
    size_t n;
    if (read_file(file, text, FILE_MAX, &n) < 0) { snprintf(why, cap, "%s: %s", file, strerror(errno)); return -1; }
    *len = n;
    for (const char *at = text, *stop = text + n; at < stop;) {
        const char *nl = memchr(at, '\n', (size_t)(stop - at)), *p = at, *k;
        size_t kl, l;
        if (!nl) { snprintf(why, cap, "%s: cut short", file); return -1; }
        at = nl + 1;
        if (ended) { snprintf(why, cap, "%s: lines after its end", file); return -1; }
        if (!(k = field(&p, nl, &kl))) { snprintf(why, cap, "%s: an empty line", file); return -1; }
        if (lines++ == 0) {
            const char *f = field(&p, nl, &l);
            if (!is(k, kl, "wocsize") || !f || !is(f, l, "1") || field(&p, nl, &l)) { snprintf(why, cap, "%s: not a version 1 file", file); return -1; }
            continue;
        }
        if (is(k, kl, "seq") || is(k, kl, "end")) {
            const char *f = field(&p, nl, &l);
            if (number(f, l, 10, 99999999, &v) < 0 || field(&p, nl, &l)) { snprintf(why, cap, "%s: a bad %.*s line", file, (int)kl, k); return -1; }
            if (k[0] == 's') { seq = v; has_seq = 1; } else { end = v; ended = 1; }
            continue;
        }
        for (int i = 0; i < nk; i++) {
            if (!is(k, kl, keys[i])) continue;
            if (seen[i]++) { snprintf(why, cap, "%s: %s twice", file, keys[i]); return -1; }
            for (int j = 0; j < counts[i]; j++) {
                const char *f = field(&p, nl, &l);
                if (number(f, l, 10, 99999, &got[i][j]) < 0) { snprintf(why, cap, "%s: a bad %s line", file, keys[i]); return -1; }
            }
            if (field(&p, nl, &l)) { snprintf(why, cap, "%s: a bad %s line", file, keys[i]); return -1; }
        }
    }
    if (!ended) { snprintf(why, cap, "%s: cut short", file); return -1; }
    if (!has_seq || end != seq) { snprintf(why, cap, "%s: its end is not its seq", file); return -1; }
    for (int i = 0; i < nk; i++) if (!seen[i]) { snprintf(why, cap, "%s: no %s", file, keys[i]); return -1; }
    return (long)seq;
}

/* The file's Android Auto geometry, and its text in text (FILE_MAX bytes;
 * *len its length): 0, or -1 with why. The aa_ keys below, each once. */
static int read_geom(struct geom *g, char *text, size_t *len, char *why, size_t cap) {
    static const char *const keys[] = { "aa_res", "aa_stream", "aa_dpi", "aa_margins", "aa_wmhm", "aa_insets" };
    static const int counts[] = { 1, 2, 2, 4, 2, 4 };
    static const uint32_t sw[] = { 800, 1280, 1920 }, sh[] = { 480, 720, 1080 };
    unsigned long got[6][4];
    long seq = read_size(aa.file, keys, counts, 6, got, text, len, why, cap);
    if (seq < 0) return -1;
    unsigned long res = got[0][0], w = got[1][0], h = got[1][1], *m = got[3], *in = got[5];
    if (res < 1 || res > 3 || w != sw[res - 1] || h != sh[res - 1]) { snprintf(why, cap, "%s: aa_res %lu is not a %lux%lu stream", aa.file, res, w, h); return -1; }
    if (got[2][0] < 50 || got[2][0] > 1000 || got[2][1] < 50 || got[2][1] > 1000) { snprintf(why, cap, "%s: a density out of 50-1000", aa.file); return -1; }
    if (m[0] + m[2] >= w || m[1] + m[3] >= h || in[0] + in[2] >= w - m[0] - m[2] || in[1] + in[3] >= h - m[1] - m[3]) {
        snprintf(why, cap, "%s: margins or insets outside the stream", aa.file);
        return -1;
    }
    const unsigned long vals[AA_KEYS] = { res, got[2][0], got[2][1], m[0], m[1], m[2], m[3], got[4][0], got[4][1],
                                          in[0], in[1], in[2], in[3], in[0], in[1], in[2], in[3] };
    for (int i = 0; i < AA_KEYS; i++) g->v[i] = (uint32_t)vals[i];
    g->seq = (unsigned long)seq;
    return 0;
}

static int same(const struct geom *a, const struct geom *b) { return memcmp(a->v, b->v, sizeof a->v) == 0; }
static void geom_text(const struct geom *g, char *out, size_t cap) {
    static const char *const stream[] = { "?", "800x480", "1280x720", "1920x1080" };
    const uint32_t *v = g->v;
    snprintf(out, cap, "%s stream, %u/%u dpi, margins %u %u %u %u, insets %u %u %u %u", stream[v[0] <= 3 ? v[0] : 0], v[1], v[2],
             v[3], v[4], v[5], v[6], v[9], v[10], v[11], v[12]);
}

static void session_is(const struct geom *g) {
    lock(&session_lock);
    if (g) session = *g;
    session_known = !!g;
    unlock(&session_lock);
}

/* The session file (WOC_AA_SESSION, which arming made for aapd's user;
 * never created here): the map-size file the session took, as it read
 * (`len` bytes), or empty when the session has the geometry aapd set up;
 * written in place, in one write. For the render, which takes only a whole
 * file. */
static char aa_session[PATH_MAX_];
static int said_session;
static void session_file(const char *text, size_t len) {
    if (!aa_session[0]) return;
    int saved = errno, fd = open(aa_session, O_WRONLY | O_TRUNC | O_CLOEXEC | O_NOFOLLOW);
    if (fd < 0) SAY_ONCE(said_session, "%s cannot be written (%s): the render keeps its own crop", aa_session, strerror(errno));
    else {
        if (len && write(fd, text, len) != (ssize_t)len) SAY_ONCE(said_session, "%s not written whole: the render keeps its own crop", aa_session);
        close(fd);
    }
    errno = saved;
}

/* The file last written over the cluster's display (refresh's thread
 * only): its geometry and text, for a connection that keeps it. */
static struct geom applied;
static char applied_text[FILE_MAX];
static size_t applied_len;
static int applied_known;

/* The session keeps the geometry `was`: the session file names the file
 * that geometry came from, or is empty (aapd's own). */
static void session_keeps(const struct geom *was) {
    if (was && applied_known && same(was, &applied)) session_file(applied_text, applied_len);
    else session_file("", 0);
}

/* Display a's geometry in the pool: 0, or -1 when a key cannot be read. */
static int pool_geom(void *pool, void **vt, unsigned a, struct geom *g) {
    for (int i = 0; i < AA_KEYS; i++) if (((pool_get_fn)vt[POOL_GET])(pool, aa_keys[i], a, 0, &g->v[i]) != 0) return -1;
    g->seq = 0;
    return 0;
}
static int pool_put(void *pool, void **vt, unsigned a, const struct geom *g) {
    int bad = 0;
    for (int i = 0; i < AA_KEYS; i++) if (((pool_add_fn)vt[POOL_ADD])(pool, aa_keys[i], a, 0, g->v[i], 0) != 0) bad = 1;
    return bad ? -1 : 0;
}

/* The cluster's display (a) about to be read for a session: the file's
 * geometry written over it. vt: the pool's own vtable. */
static void refresh(void *pool, void **vt, unsigned a) {
    uint32_t type;
    struct geom was, g;
    char why[200], from[120], to[120], text[FILE_MAX];
    size_t len = 0;
    if (((pool_get_fn)vt[POOL_GET])(pool, "AndroidAuto_Video_Display_Type", a, 0, &type) != 0 || type != AA_CLUSTER) return;
    if (pool_geom(pool, vt, a, &was) < 0) {
        SAY_ONCE(said_values, "the cluster display's values (display %u) cannot be read: left as they are", a);
        session_is(NULL);
        session_keeps(NULL);
        return;
    }
    size_t n = ((pool_count_fn)vt[POOL_COUNT])(pool, aa_keys[0], 0, 0, a, 0xffffffffu);
    if (n != 1) {
        SAY_ONCE(said_count, "the cluster display (display %u) has %lu configurations, not 1: left as it is", a, (unsigned long)n);
        session_is(&was);
        session_keeps(NULL);
        return;
    }
    if (read_geom(&g, text, &len, why, sizeof why) < 0) { file_said(why); session_is(&was); session_keeps(&was); return; }
    file_said("");
    if (!same(&g, &was) && pool_put(pool, vt, a, &g) < 0) {
        (void)pool_put(pool, vt, a, &was);
        SAY_ONCE(said_values, "the cluster display's values (display %u) cannot be written: put back as they were", a);
        session_is(&was);
        session_keeps(&was);
        return;
    }
    applied = g;
    memcpy(applied_text, text, len);
    applied_len = len;
    applied_known = 1;
    session_is(&g);
    session_file(text, len);
    if (same(&g, &was)) return;
    geom_text(&was, from, sizeof from);
    geom_text(&g, to, sizeof to);
    say("this connection's cluster display: %s (was %s; file seq %lu)", to, from, g.seq);
}

static size_t pool_count(void *pool, const char *name, int type, int lang, unsigned a, unsigned b) {
    void **vt = orig_of(*(void ***)pool);
    if (b == 0xffffffffu && name && strcmp(name, aa_keys[0]) == 0) refresh(pool, vt, a);
    return ((pool_count_fn)vt[POOL_COUNT])(pool, name, type, lang, a, b);
}

/* The session running ended for a geometry it did not take. */
static void bye(const struct geom *was, const struct geom *now) {
    void *self = __atomic_load_n(&aa_self, __ATOMIC_ACQUIRE), **vt, **orig;
    char from[120], to[120];
    if (safe_copy(&vt, self, sizeof vt) < 0 || !(orig = orig_of(vt))) return;
    int r = ((bye_fn)orig[aa.bye])(self, aa.reason);
    geom_text(was, from, sizeof from);
    geom_text(now, to, sizeof to);
    if (r == 0) say("the cluster display changes to %s (file seq %lu; the session has %s): the session ended with DisconnectSession(%u), "
                    "for the phone to connect again and take it", to, now->seq, from, aa.reason);
    else say("the cluster display changes to %s (file seq %lu; the session has %s): DisconnectSession(%u) failed (0x%x); "
             "the phone's next connection takes it", to, now->seq, from, aa.reason, (unsigned)r);
}

/* The file changed: the session running ended when it has another geometry. */
static void changed(void) {
    struct geom g, s;
    char why[200], text[FILE_MAX];
    size_t len;
    for (int tries = 0;; tries++) {
        if (read_geom(&g, text, &len, why, sizeof why) < 0) { file_said(why); return; }
        file_said("");
        lock(&session_lock);
        int known = session_known;
        s = session;
        unlock(&session_lock);
        if (!known || same(&g, &s)) return;
        uint32_t st;
        if (safe_copy(&st, (const char *)__atomic_load_n(&aa_impl, __ATOMIC_ACQUIRE) + aa.state, sizeof st) < 0) {
            SAY_ONCE(said_state, "the session state cannot be read: no session is ended for a new size");
            return;
        }
        if (st == aa.active) { bye(&s, &g); return; }
        if (st <= aa.idle || tries >= AA_SESSION_WAIT) return;
        struct timespec half = { 0, 500000000 };
        nanosleep(&half, NULL);
    }
}

static int watch_fd = -1;
static void *watch(void *arg) {
    const char *base = strrchr(aa.file, '/') + 1;
    char buf[2048] __attribute__((aligned(8)));
    (void)arg;
    for (;;) {
        ssize_t n = read(watch_fd, buf, sizeof buf);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) { say("watching %s stopped: %s", aa.file, n < 0 ? strerror(errno) : "end of events"); return NULL; }
        int hit = 0, gone = 0;
        for (ssize_t i = 0; i + (ssize_t)sizeof(struct inotify_event) <= n;) {
            const struct inotify_event *e = (const struct inotify_event *)(buf + i);
            if (e->mask & IN_Q_OVERFLOW) hit = 1;
            if (e->mask & IN_IGNORED) gone = 1;
            if (e->len && strcmp(e->name, base) == 0) hit = 1;
            i += (ssize_t)(sizeof *e + e->len);
        }
        if (hit) changed();
        if (gone) { say("%s's folder is gone: no longer watched", aa.file); return NULL; }
    }
}

/* The watch on the file's folder, set before Setup returns, and the thread
 * that reads it (every signal blocked in it: aapd's stay its own). */
static void start_watch(void) {
    char dir[PATH_MAX_];
    const char *slash = strrchr(aa.file, '/');
    size_t dl = slash == aa.file ? 1 : (size_t)(slash - aa.file);
    memcpy(dir, aa.file, dl);
    dir[dl] = 0;
    int fd = inotify_init1(IN_CLOEXEC);
    if (fd < 0 || inotify_add_watch(fd, dir, IN_CLOSE_WRITE | IN_MOVED_TO) < 0) {
        say("%s cannot be watched (%s): a session running keeps its geometry until the phone connects again", dir, strerror(errno));
        if (fd >= 0) close(fd);
        return;
    }
    watch_fd = fd;
    sigset_t all, old;
    pthread_attr_t at;
    pthread_t t;
    sigfillset(&all);
    pthread_sigmask(SIG_SETMASK, &all, &old);
    int r = pthread_attr_init(&at);
    if (r == 0) {
        pthread_attr_setdetachstate(&at, PTHREAD_CREATE_DETACHED);
        pthread_attr_setstacksize(&at, 128 * 1024);
        r = pthread_create(&t, &at, watch, NULL);
        pthread_attr_destroy(&at);
    }
    pthread_sigmask(SIG_SETMASK, &old, NULL);
    if (r != 0) { say("no thread to watch %s (%s)", dir, strerror(r)); close(fd); watch_fd = -1; }
}

/* Whether a lies in a loaded object whose GNU build-id is the plan's. */
struct obj_scan { uintptr_t a; struct image img; };
static int object_of(struct dl_phdr_info *info, size_t size, void *data) {
    struct obj_scan *o = data;
    (void)size;
    for (int i = 0; i < info->dlpi_phnum; i++) {
        const ElfW(Phdr) *p = &info->dlpi_phdr[i];
        uintptr_t lo = info->dlpi_addr + p->p_vaddr;
        if (p->p_type == PT_LOAD && o->a >= lo && o->a - lo < p->p_memsz) {
            o->img.base = info->dlpi_addr;
            o->img.phdr = info->dlpi_phdr;
            o->img.phnum = info->dlpi_phnum;
            o->img.found = 1;
            return 1;
        }
    }
    return 0;
}
static int of_build(const void *a, const unsigned char *want, size_t want_len) {
    struct obj_scan o;
    const unsigned char *id;
    size_t len;
    memset(&o, 0, sizeof o);
    o.a = (uintptr_t)a;
    dl_iterate_phdr(object_of, &o);
    return o.img.found && build_id(&o.img, &id, &len) == 0 && len == want_len && memcmp(id, want, len) == 0;
}
static int is_fn(void *fn, const char *sym) {
    Dl_info i;
    return dladdr(fn, &i) && i.dli_sname && strcmp(i.dli_sname, sym) == 0;
}

/* The object: its class CinemoAndroidAuto, its vtable and its Setup and
 * DisconnectSession in the plan's build. */
static int aa_ok(void **vt, void *obj) {
    const void *h[2];
    void *f[2];
    int n;
    (void)obj;
    if (vt_head(vt, h) != 0 || h[0] || !ti_named(h[1], "17CinemoAndroidAuto")) { aa_why = "its class is not CinemoAndroidAuto"; return 0; }
    if ((n = slots_of(vt, VT_MAX)) <= aa.setup || n <= aa.bye || n > VT_MAX) { aa_why = "its vtable is not as long as the plan's slots"; return 0; }
    if (safe_copy(&f[0], vt + aa.setup, sizeof f[0]) < 0 || safe_copy(&f[1], vt + aa.bye, sizeof f[1]) < 0 || !of_build(vt, aa.id, aa.id_len) ||
        !of_build(f[0], aa.id, aa.id_len) || !of_build(f[1], aa.id, aa.id_len)) { aa_why = "it is not of the library build the plan was made for"; return 0; }
    return 1;
}
/* Its NmeAndroidAuto: that class, its vtable in the plan's build. */
static int impl_ok(void **vt, void *obj) {
    const void *h[2];
    (void)obj;
    return vt_head(vt, h) == 0 && !h[0] && ti_named(h[1], "14NmeAndroidAuto") && of_build(vt, aa.id, aa.id_len);
}
/* The setup pool: an NmeMetapool, by its vtable and the three slots used. */
static int pool_ok(void **vt, void *obj) {
    Dl_info i;
    void *s[POOL_COUNT + 1];
    (void)obj;
    return dladdr(vt, &i) && i.dli_sname && strcmp(i.dli_sname, "_ZTV11NmeMetapool") == 0 && (char *)vt == (char *)i.dli_saddr + 2 * sizeof(void *) &&
           slots_of(vt, VT_MAX) > POOL_COUNT && safe_copy(s, vt, sizeof s) == 0 && is_fn(s[POOL_GET], "_ZNK11NmeMetapool9GetUint32EPKcjjPj") &&
           is_fn(s[POOL_ADD], "_ZN11NmeMetapool9AddUint32EPKcjjjj") &&
           is_fn(s[POOL_COUNT], "_ZNK11NmeMetapool12GetItemCountEPKc15CINEMO_METATYPE15CINEMO_METALANGjj");
}

/* After a Setup of the object self: its setup pool's GetItemCount ours. */
static void take_pool(void *self) {
    void *impl, *pool, **vt;
    if (safe_copy(&impl, (const char *)self + aa.impl, sizeof impl) < 0 || !impl || ((uintptr_t)impl & 7) || safe_copy(&vt, impl, sizeof vt) < 0 ||
        !vt || ((uintptr_t)vt & 7) || !checked(&impl_types, vt, impl, impl_ok)) {
        SAY_ONCE(said_impl, "no NmeAndroidAuto at 0x%lx of aapd's Android Auto object: the cluster display left as aapd sets it up", aa.impl);
        return;
    }
    if (safe_copy(&pool, (const char *)impl + aa.pool, sizeof pool) < 0 || !pool || ((uintptr_t)pool & 7) || safe_copy(&vt, pool, sizeof vt) < 0 ||
        !vt || ((uintptr_t)vt & 7) || (!orig_of(vt) && !checked(&pool_types, vt, pool, pool_ok))) {
        SAY_ONCE(said_pool, "no NmeMetapool at 0x%lx of the NmeAndroidAuto: the cluster display left as aapd sets it up", aa.pool);
        return;
    }
    if (!orig_of(vt)) {
        int n = slots_of(vt, VT_MAX), repl[] = { POOL_COUNT };
        void *const fns[] = { (void *)pool_count };
        void **copy = n > POOL_COUNT ? copy_of(vt, n, repl, fns, 1) : NULL;
        if (!copy) { SAY_ONCE(said_copy, "no copy of the setup pool's vtable: the cluster display left as aapd sets it up"); return; }
        __atomic_store_n((void ***)pool, copy, __ATOMIC_RELEASE);
    }
    __atomic_store_n(&aa_impl, impl, __ATOMIC_RELEASE);
    __atomic_store_n(&aa_self, self, __ATOMIC_RELEASE);
    if (!__atomic_exchange_n(&watching, 1, __ATOMIC_ACQ_REL)) {
        say("Android Auto's cluster display follows %s at each phone connection", aa.file);
        start_watch();
    }
}

static int aa_setup(void *self, void *config) {
    void **orig = orig_of(*(void ***)self);
    int r = ((setup_fn)orig[aa.setup])(self, config);
    if (r == 0) take_pool(self);
    return r;
}

static void *real_create_aa;
EXPORT int woc_create_aa(void **out) __asm__("CinemoCreateAndroidAuto");
int woc_create_aa(void **out) {
    int r = ((create_fn)next(&real_create_aa, "CinemoCreateAndroidAuto"))(out);
    if (r != 0 || !out || !*out || !__atomic_load_n(&aa_on, __ATOMIC_ACQUIRE)) return r;
    void *obj = *out, **vt;
    if (((uintptr_t)obj & 7) || safe_copy(&vt, obj, sizeof vt) < 0 || !vt || ((uintptr_t)vt & 7) || orig_of(vt)) return r;
    if (!checked(&aa_types, vt, obj, aa_ok)) {
        SAY_ONCE(said_obj, "aapd's Android Auto object is not what the plan names (%s): the cluster display left as aapd sets it up", aa_why);
        return r;
    }
    int n = slots_of(vt, VT_MAX), repl[] = { aa.setup };
    void *const fns[] = { (void *)aa_setup };
    void **copy = copy_of(vt, n, repl, fns, 1);
    if (copy) __atomic_store_n((void ***)obj, copy, __ATOMIC_RELEASE);
    else SAY_ONCE(said_copy, "no copy of the Android Auto object's vtable: the cluster display left as aapd sets it up");
    return r;
}

/* The plan's aa-size line, once the plan is applied, and the session file
 * the env names. */
static void aa_init(const struct aa_plan *a) {
    const char *why = reads_init();
    char id[2 * ID_MAX + 1];
    for (size_t i = 0; i < a->id_len; i++) snprintf(id + 2 * i, 3, "%02x", a->id[i]);
    id[2 * a->id_len] = 0;
    if (!why && !dlsym(RTLD_NEXT, "CinemoCreateAndroidAuto")) why = "no CinemoCreateAndroidAuto in this program";
    if (why) { say("off: %s", why); return; }
    aa = *a;
    const char *ses = getenv("WOC_AA_SESSION");
    if (ses && ses[0] == '/' && strlen(ses) < sizeof aa_session) strcpy(aa_session, ses);
    say("on: %s, libNmeAndroidAuto %s, the session's in %s", aa.file, id, aa_session[0] ? aa_session : "no file");
    __atomic_store_n(&aa_on, 1, __ATOMIC_RELEASE);
}

/* ---- CarPlay's cluster geometry ----------------------------------------- *
 *
 * (PATCH.md "Map size at runtime" under Edit 4.) carplay describes its
 * displays to Cinemo's CarPlay library (libNmeCarPlay) at its start
 * (ApplicationPrivate::start: ConfigCollector::collect, then
 * ICinemoCarPlay::SetInitialInfoResponse, which keeps a copy) and again
 * only when it reconfigures (reconfigureIfPossible: with an update pending,
 * at once while it may, else when the session running has ended, before the
 * next connection); the phone reads that copy at each session (GET /info).
 * collect takes the cluster's geometry from Edit 4's IC_HIGH builder. A
 * plan with a cp-size line makes it the plan's file's (patchd's,
 * map_size.js fileText: size, cp_mm, cp_safe), once the plan is applied:
 *
 *   - as the library starts, the builder's last 14 bytes, its stack check
 *     (the line's tail), become a jump to code of ours that calls
 *     cp_fields with the object the builder filled, runs those 14 bytes and
 *     jumps back. When the object's five geometry fields hold the plan's
 *     res-* values, cp_fields writes the file's geometry over them. That is
 *     the one write to carplay's code; the plan's own sites keep the plan's
 *     bytes, and a new size changes data of this library only. The file is
 *     read then too, so carplay's own start describes its geometry;
 *   - carplay makes its ICinemoCarPlay with the Cinemo SDK's
 *     CinemoCreateCarPlay(ICinemoCarPlay **), bound by name, which this
 *     library exports: it calls the SDK's and, when the object's class is
 *     CinemoCarPlay (its RTTI) and its vtable and the line's three slots lie
 *     in the library build the line names, points it at a copy of its vtable
 *     whose SetInitialInfoResponse (to see what it returns: the copy then
 *     holds the geometry the builder last wrote, or a session is
 *     initialising) and SendConnect (the phone's control service, and what
 *     the copy held then) are ours;
 *   - the file's folder is watched (inotify) from glib's default main
 *     context, which carplay's Qt iterates on carplay's main thread (the
 *     first callback checks it runs there, or stops). When the file's
 *     geometry changes, on that thread: carplay's ApplicationPrivate is
 *     taken through QCoreApplication::self (carplay::Application, its
 *     ApplicationPrivate at the line's d, that one's ICinemoCarPlay the
 *     object hooked and its ConfigCollector, each class by its RTTI), the
 *     update is marked pending (the line's set) and reconfigureIfPossible
 *     called, as carplay's own triggers do. While carplay may reconfigure it
 *     hands Cinemo the new geometry at once; while a session runs it does
 *     when the session ends, and that session, when it took another
 *     geometry, is ended with Disconnect(<service>, NULL), as carplay's own
 *     disconnect does, for the phone to connect again. While
 *     SetInitialInfoResponse refuses for a session initialising (the line's
 *     busy), the update is marked pending again, and that and a connection
 *     coming up (SendConnect in the last 10 s) are looked at again every
 *     0.5 s for up to 10 s. A file whose seq alone changed, or one that is
 *     not whole, changes nothing.
 *
 * What does not check is left as it is, said once on stderr. */

#define CP_FIELD0 8          /* the builder's fields: +0x08 px, +0x10 mm, +0x18 px, +0x20 view x,y and safe width,
                              * +0x28 safe height, x, y (carplay_locate.js STORES) */
#define CP_WAIT 20           /* times 0.5 s */
#define CP_CONNECTING_MS 10000
#define G_IO_IN 1
#define G_IO_ERR 8
#define G_IO_HUP 16

/* A geometry as Edit 4's four immediates hold it (carplay_patch.js writeRes). */
struct cpg { uint64_t mm, px, safe1, safe2; };

typedef int (*gio_fn)(void *, int, void *);
typedef int (*gsrc_fn)(void *);
typedef int (*cp_info_fn)(void *, void *);
typedef int (*cp_connect_fn)(void *, const char *);
typedef int (*cp_bye_fn)(void *, const char *, const char *);
typedef void (*cp_reconf_fn)(void *);
typedef unsigned char (*cp_get_fn)(void *);
typedef void (*cp_set_fn)(void *, int);

static struct cp_plan cp;   /* set once by the constructor, before cp_on */
static int cp_on;
static struct cpg cp_plan_geom;   /* the plan's res-* values */
static uintptr_t cp_base;         /* the main program's load address */
static void **cp_qself;           /* QCoreApplication::self */
static void *(*g_chan)(int);
static unsigned (*g_watch)(void *, int, gio_fn, void *);
static unsigned (*g_timeout)(unsigned, gsrc_fn, void *);
static int cp_fd = -1;
static struct vt_types cp_types;
static const char *cp_why = "";
static void *cp_obj;              /* the ICinemoCarPlay hooked */
static int cp_broken;             /* the builder's fields did not check: left alone from then on */
static int cp_busy;               /* SetInitialInfoResponse refused for a session initialising */

/* Under cp_lock: the geometry the builder is to write (none: the plan's),
 * the one it last wrote, the one Cinemo's copy holds, the one it held at
 * the last SendConnect and whether another was handed over since, that
 * connection's service and time, and whether Disconnect was sent for it. */
static int cp_lock;
static struct cpg cp_want, cp_built, cp_info, cp_conn;
static int cp_has_want, cp_built_ok, cp_built_any, cp_info_ok, cp_conn_ok, cp_conn_other, cp_bye_sent;
static long cp_conn_at = -CP_CONNECTING_MS;
static char cp_service[256];

static int said_cp_fields, said_cp_obj, said_cp_copy, said_cp_app, said_cp_built;
/* Said once per change of the file. */
static int said_cp_busy, said_cp_set, said_cp_name;

static int cpg_same(const struct cpg *a, const struct cpg *b) { return memcmp(a, b, sizeof *a) == 0; }
static void cpg_text(const struct cpg *g, char *out, size_t cap) {
    snprintf(out, cap, "%ux%u at %ux%umm, safe %ux%u at %u,%u", (unsigned)g->px, (unsigned)(g->px >> 32), (unsigned)g->mm, (unsigned)(g->mm >> 32),
             (unsigned)(g->safe1 >> 32), (unsigned)g->safe2, (unsigned)(g->safe2 >> 32) & 0xffff, (unsigned)(g->safe2 >> 48));
}
static long now_ms(void) {
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return (long)t.tv_sec * 1000 + t.tv_nsec / 1000000;
}

/* The file's CarPlay geometry (size, cp_mm, cp_safe, each once): its seq,
 * or -1 with why. */
static long cp_read(struct cpg *g, char *why, size_t cap) {
    static const char *const keys[] = { "size", "cp_mm", "cp_safe" };
    static const int counts[] = { 2, 2, 4 };
    unsigned long got[3][4];
    char text[FILE_MAX];
    size_t len;
    long seq = read_size(cp.file, keys, counts, 3, got, text, &len, why, cap);
    if (seq < 0) return -1;
    unsigned long w = got[0][0], h = got[0][1], *mm = got[1], *s = got[2];
    if (w < 16 || w > 1920 || h < 16 || h > 1080 || (w & 1) || (h & 1)) { snprintf(why, cap, "%s: size %lux%lu is not even, 16x16 to 1920x1080", cp.file, w, h); return -1; }
    if (!mm[0] || !mm[1]) { snprintf(why, cap, "%s: a physical size of 0", cp.file); return -1; }
    if (!s[0] || !s[1] || s[2] + s[0] > w || s[3] + s[1] > h) { snprintf(why, cap, "%s: a safe area outside the map", cp.file); return -1; }
    g->mm = mm[0] | (uint64_t)mm[1] << 32;
    g->px = w | (uint64_t)h << 32;
    g->safe1 = (uint64_t)s[0] << 32;   /* the view area at 0,0 */
    g->safe2 = s[1] | (uint64_t)s[2] << 32 | (uint64_t)s[3] << 48;
    return seq;
}

/* From the builder's tail, with the object it has just filled. */
static void cp_fields(void *obj) {
    uint64_t f[5];
    const struct cpg *p = &cp_plan_geom;
    if (__atomic_load_n(&cp_broken, __ATOMIC_ACQUIRE)) return;
    memcpy(f, (const char *)obj + CP_FIELD0, sizeof f);
    if (f[0] != p->px || f[1] != p->mm || f[2] != p->px || f[3] != p->safe1 || f[4] != p->safe2) {
        __atomic_store_n(&cp_broken, 1, __ATOMIC_RELEASE);
        SAY_ONCE(said_cp_fields, "carplay's IC_HIGH builder did not write the plan's geometry: CarPlay's cluster display left as carplay has it from now on");
        return;
    }
    lock(&cp_lock);
    int want = cp_has_want;
    struct cpg g = want ? cp_want : *p;
    cp_built = g;
    cp_built_ok = cp_built_any = 1;
    unlock(&cp_lock);
    uint64_t w[5] = { g.px, g.mm, g.px, g.safe1, g.safe2 };
    if (want) memcpy((char *)obj + CP_FIELD0, w, sizeof w);
}

/* ICinemoCarPlay's SetInitialInfoResponse: what Cinemo's copy now holds. */
static int cp_info_call(void *self, void *info) {
    int r = ((cp_info_fn)orig_of(*(void ***)self)[cp.info])(self, info);
    lock(&cp_lock);
    if (r == 0) {
        cp_info_ok = cp_built_ok;
        cp_info = cp_built;
        if (cp_conn_ok && (!cp_info_ok || !cpg_same(&cp_info, &cp_conn))) cp_conn_other = 1;
    } else if ((unsigned)r == cp.busy) cp_busy = 1;
    cp_built_ok = 0;
    unlock(&cp_lock);
    return r;
}

/* ICinemoCarPlay's SendConnect: a connection to the phone's control service
 * (a string carplay passes, which the SDK reads too). */
static int cp_connect_call(void *self, const char *service) {
    size_t len = service ? strnlen(service, sizeof cp_service) : sizeof cp_service;
    long at = now_ms();
    lock(&cp_lock);
    if (len < sizeof cp_service) memcpy(cp_service, service, len + 1);
    else cp_service[0] = 0;
    cp_conn = cp_info;
    cp_conn_ok = cp_info_ok;
    cp_conn_other = cp_bye_sent = 0;
    cp_conn_at = at;
    unlock(&cp_lock);
    return ((cp_connect_fn)orig_of(*(void ***)self)[cp.connect])(self, service);
}

/* Whether obj is an object of the class name (its vtable's typeinfo, at
 * offset 0). */
static int cp_is(void *obj, const char *name) {
    void **vt;
    const void *h[2];
    return obj && !((uintptr_t)obj & 7) && safe_copy(&vt, obj, sizeof vt) == 0 && vt && !((uintptr_t)vt & 7) && vt_head(vt, h) == 0 && !h[0] &&
           ti_named(h[1], name);
}

/* carplay's ApplicationPrivate, its ConfigCollector and whether it may
 * reconfigure (0 or 1): 0; -1 (said once) when one does not check; 1 when
 * a read found every pipe taken (to look again). */
struct cp_app { char *d; void *coll; unsigned char possible; };
static int cp_app_of(struct cp_app *a) {
    void *self = NULL, *obj = NULL;
    char why[160];
    int misses = __atomic_load_n(&pipe_misses, __ATOMIC_RELAXED);
    why[0] = 0;
    if (safe_copy(&self, cp_qself, sizeof self) < 0 || !cp_is(self, "N7carplay11ApplicationE"))
        snprintf(why, sizeof why, "QCoreApplication's instance is not a carplay::Application");
    else if (safe_copy(&a->d, (char *)self + cp.d, sizeof a->d) < 0 || !cp_is(a->d, "N7carplay18ApplicationPrivateE"))
        snprintf(why, sizeof why, "no carplay::ApplicationPrivate at 0x%lx of carplay::Application", cp.d);
    else if (safe_copy(&obj, a->d + cp.carplay, sizeof obj) < 0 || !obj || obj != __atomic_load_n(&cp_obj, __ATOMIC_ACQUIRE))
        snprintf(why, sizeof why, "the ICinemoCarPlay at 0x%lx of carplay::ApplicationPrivate is not the one hooked", cp.carplay);
    else if (safe_copy(&a->coll, a->d + cp.collector, sizeof a->coll) < 0 || !cp_is(a->coll, "N4base6config15ConfigCollectorE"))
        snprintf(why, sizeof why, "no base::config::ConfigCollector at 0x%lx of carplay::ApplicationPrivate", cp.collector);
    else if (safe_copy(&a->possible, a->d + cp.possible, 1) < 0 || a->possible > 1)
        snprintf(why, sizeof why, "whether carplay may reconfigure (0x%lx) is not 0 or 1", cp.possible);
    if (!why[0]) return 0;
    if (__atomic_load_n(&pipe_misses, __ATOMIC_RELAXED) != misses) return 1;
    SAY_ONCE(said_cp_app, "%s: CarPlay's cluster display takes the file's geometry at carplay's start only", why);
    return -1;
}

/* Ends the session running (its connection to service), once. */
static void cp_end(const char *service) {
    if (!service[0]) {
        SAY_ONCE(said_cp_name, "a session is running and the phone's service is not known: the phone's next session takes the geometry");
        return;
    }
    lock(&cp_lock);
    int sent = cp_bye_sent;
    cp_bye_sent = 1;
    unlock(&cp_lock);
    if (sent) return;
    void *obj = __atomic_load_n(&cp_obj, __ATOMIC_ACQUIRE);
    int r = ((cp_bye_fn)orig_of(*(void ***)obj)[cp.bye])(obj, service, NULL);
    if (r == 0) say("the session running ended with Disconnect(\"%s\"), for the phone to connect again and take the geometry", service);
    else say("Disconnect(\"%s\") failed (0x%x): the phone's next session takes the geometry", service, (unsigned)r);
}

/* One look at carplay, on its main thread: 1 to look again in 0.5 s. */
static int cp_settle(void) {
    struct cp_app a;
    struct cpg want, info, conn;
    int info_ok, conn_ok, other, built_any;
    long at;
    char service[sizeof cp_service];
    int got = __atomic_load_n(&cp_broken, __ATOMIC_ACQUIRE) ? -1 : cp_app_of(&a);
    if (got) return got > 0;
    lock(&cp_lock);
    want = cp_want;
    info = cp_info;
    info_ok = cp_info_ok;
    built_any = cp_built_any;
    unlock(&cp_lock);
    if (!built_any) { SAY_ONCE(said_cp_built, "carplay has not built its cluster display: nothing to set up again"); return 0; }
    if (!info_ok || !cpg_same(&info, &want)) {
        if (a.possible) {
            __atomic_store_n(&cp_busy, 0, __ATOMIC_RELEASE);
            ((cp_set_fn)(cp_base + cp.set.va))(a.coll, 1);
            ((cp_reconf_fn)(cp_base + cp.reconf.va))(a.d);
            if (__atomic_load_n(&cp_busy, __ATOMIC_ACQUIRE)) {
                ((cp_set_fn)(cp_base + cp.set.va))(a.coll, 1);
                SAY_ONCE(said_cp_busy, "a session is initialising (SetInitialInfoResponse 0x%x): the update is pending, looked at again", cp.busy);
                return 1;
            }
            lock(&cp_lock);
            info = cp_info;
            info_ok = cp_info_ok;
            unlock(&cp_lock);
            if (!info_ok || !cpg_same(&info, &want)) {
                if (((cp_get_fn)(cp_base + cp.get.va))(a.coll)) return 1;   /* still pending: carplay may not reconfigure now */
                say("carplay set up its info again without the geometry: carplay's next start takes it");
                return 0;
            }
            SAY_ONCE(said_cp_set, "carplay set up its info again: the phone's next session takes the geometry");
        } else {
            ((cp_set_fn)(cp_base + cp.set.va))(a.coll, 1);
            SAY_ONCE(said_cp_set, "a session is running: carplay sets up its info again when it ends");
        }
    }
    if (safe_copy(&a.possible, a.d + cp.possible, 1) < 0) return 0;
    lock(&cp_lock);
    conn = cp_conn;
    conn_ok = cp_conn_ok;
    other = cp_conn_other;
    at = cp_conn_at;
    memcpy(service, cp_service, sizeof service);
    unlock(&cp_lock);
    if (!a.possible) {
        if (!conn_ok || other || !cpg_same(&conn, &want)) cp_end(service);
        return 0;
    }
    return now_ms() - at < CP_CONNECTING_MS;
}

static int cp_ticks, cp_ticking, cp_settling;
static int cp_look_once(void) {
    if (cp_settling) return 1;
    cp_settling = 1;
    int r = cp_settle();
    cp_settling = 0;
    return r;
}
static int cp_tick(void *data) {
    (void)data;
    if (++cp_ticks > CP_WAIT || !cp_look_once()) {
        if (cp_ticks > CP_WAIT && __atomic_load_n(&said_cp_busy, __ATOMIC_ACQUIRE))
            say("still no session to set up after 10 s: carplay sets up its info again at its next reconfiguration");
        cp_ticking = 0;
        return 0;
    }
    return 1;
}

/* The file changed. */
static void cp_changed(void) {
    struct cpg g, was;
    char why[200], from[100], to[100];
    long seq = cp_read(&g, why, sizeof why);
    if (seq < 0) { file_said(why); return; }
    file_said("");
    lock(&cp_lock);
    was = cp_has_want ? cp_want : cp_plan_geom;
    cp_want = g;
    cp_has_want = 1;
    unlock(&cp_lock);
    if (cpg_same(&g, &was)) return;
    cpg_text(&was, from, sizeof from);
    cpg_text(&g, to, sizeof to);
    say("CarPlay's cluster display: %s (was %s; file seq %ld)", to, from, seq);
    __atomic_store_n(&said_cp_busy, 0, __ATOMIC_RELEASE);
    __atomic_store_n(&said_cp_set, 0, __ATOMIC_RELEASE);
    __atomic_store_n(&said_cp_name, 0, __ATOMIC_RELEASE);
    cp_ticks = 0;
    if (cp_look_once() && !cp_ticking && g_timeout(500, cp_tick, NULL)) cp_ticking = 1;
}

static int cp_main;
static int cp_watch(void *chan, int cond, void *data) {
    char buf[2048] __attribute__((aligned(8)));
    const char *base = strrchr(cp.file, '/') + 1;
    int hit = 0, gone = !!(cond & (G_IO_ERR | G_IO_HUP));
    (void)chan;
    (void)data;
    if (!cp_main) {
        long tid = syscall(SYS_gettid);
        if (tid != (long)getpid()) {
            say("glib's main context runs on thread %ld, not carplay's main thread: CarPlay's cluster display takes the file's geometry at carplay's start only", tid);
            return 0;
        }
        cp_main = 1;
        say("CarPlay's cluster display follows %s (on carplay's main thread)", cp.file);
    }
    for (;;) {
        ssize_t n = read(cp_fd, buf, sizeof buf);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) break;
        for (ssize_t i = 0; i + (ssize_t)sizeof(struct inotify_event) <= n;) {
            const struct inotify_event *e = (const struct inotify_event *)(buf + i);
            if (e->mask & IN_Q_OVERFLOW) hit = 1;
            if (e->mask & IN_IGNORED) gone = 1;
            if (e->len && strcmp(e->name, base) == 0) hit = 1;
            i += (ssize_t)(sizeof *e + e->len);
        }
    }
    if (hit) cp_changed();
    if (gone) { say("%s's folder is gone: no longer watched", cp.file); return 0; }
    return 1;
}

/* The object: its class CinemoCarPlay, its vtable and three slots in the
 * plan's build. */
static int cp_obj_ok(void **vt, void *obj) {
    const void *h[2];
    void *f[3];
    int n;
    (void)obj;
    if (vt_head(vt, h) != 0 || h[0] || !ti_named(h[1], "13CinemoCarPlay")) { cp_why = "its class is not CinemoCarPlay"; return 0; }
    if ((n = slots_of(vt, VT_MAX)) <= cp.info || n <= cp.connect || n <= cp.bye || n > VT_MAX) { cp_why = "its vtable is not as long as the plan's slots"; return 0; }
    if (safe_copy(&f[0], vt + cp.info, sizeof f[0]) < 0 || safe_copy(&f[1], vt + cp.connect, sizeof f[1]) < 0 || safe_copy(&f[2], vt + cp.bye, sizeof f[2]) < 0 ||
        !of_build(vt, cp.id, cp.id_len) || !of_build(f[0], cp.id, cp.id_len) || !of_build(f[1], cp.id, cp.id_len) || !of_build(f[2], cp.id, cp.id_len)) {
        cp_why = "it is not of the library build the plan was made for";
        return 0;
    }
    return 1;
}

static void *real_create_cp;
EXPORT int woc_create_cp(void **out) __asm__("CinemoCreateCarPlay");
int woc_create_cp(void **out) {
    int r = ((create_fn)next(&real_create_cp, "CinemoCreateCarPlay"))(out);
    if (r != 0 || !out || !*out || !__atomic_load_n(&cp_on, __ATOMIC_ACQUIRE)) return r;
    void *obj = *out, **vt;
    if (((uintptr_t)obj & 7) || safe_copy(&vt, obj, sizeof vt) < 0 || !vt || ((uintptr_t)vt & 7) || orig_of(vt)) return r;
    if (!checked(&cp_types, vt, obj, cp_obj_ok)) {
        SAY_ONCE(said_cp_obj, "carplay's ICinemoCarPlay is not what the plan names (%s): CarPlay's cluster display takes the file's geometry at carplay's start only", cp_why);
        return r;
    }
    int n = slots_of(vt, VT_MAX), repl[] = { cp.info, cp.connect };
    void *const fns[] = { (void *)cp_info_call, (void *)cp_connect_call };
    void **copy = copy_of(vt, n, repl, fns, 2);
    if (!copy) { SAY_ONCE(said_cp_copy, "no copy of carplay's ICinemoCarPlay vtable: CarPlay's cluster display takes the file's geometry at carplay's start only"); return r; }
    __atomic_store_n((void ***)obj, copy, __ATOMIC_RELEASE);
    __atomic_store_n(&cp_obj, obj, __ATOMIC_RELEASE);
    return r;
}

/* The protection of the main program's executable segment holding len
 * bytes at va (inside its file-backed part), or -1. */
static int exec_prot(const struct image *img, uintptr_t va, size_t len) {
    for (int j = 0; j < img->phnum; j++) {
        const ElfW(Phdr) *p = &img->phdr[j];
        if (p->p_type == PT_LOAD && (p->p_flags & PF_X) && va >= p->p_vaddr && va - p->p_vaddr <= p->p_filesz && len <= p->p_filesz - (va - p->p_vaddr))
            return PROT_EXEC | (p->p_flags & PF_R ? PROT_READ : 0) | (p->p_flags & PF_W ? PROT_WRITE : 0);
    }
    return -1;
}

/* len bytes written over carplay's code at a (prot: its segment's
 * protection), as apply() writes the plan's: each page writable, keeping
 * execute, for that moment, the bytes read back. 0, or -1 with nothing
 * changed; a page that cannot get its protection back ends the process. */
static int code_write(unsigned char *a, const unsigned char *bytes, size_t len, int prot) {
    static const char msg[] = "wocpatch: a page could not get its protection back; aborting\n";
    long psz = sysconf(_SC_PAGESIZE);
    unsigned char old[CP_TAIL];
    if (psz <= 0 || len > sizeof old) return -1;
    uintptr_t pg[2] = { (uintptr_t)a & ~(uintptr_t)(psz - 1), ((uintptr_t)a + len - 1) & ~(uintptr_t)(psz - 1) };
    int np = pg[0] == pg[1] ? 1 : 2, opened = 0;
    memcpy(old, a, len);
    for (; opened < np; opened++) if (mprotect((void *)pg[opened], (size_t)psz, PROT_READ | PROT_WRITE | PROT_EXEC) != 0) break;
    int ok = opened == np;
    if (ok) {
        memcpy(a, bytes, len);
        if (memcmp(a, bytes, len) != 0) { memcpy(a, old, len); ok = 0; }
    }
    for (int k = 0; k < opened; k++)
        if (mprotect((void *)pg[k], (size_t)psz, prot) != 0) {
            /* every page writable again, the bytes back, then the protection */
            for (int j = 0; j < opened; j++)
                if (mprotect((void *)pg[j], (size_t)psz, PROT_READ | PROT_WRITE | PROT_EXEC) != 0) { (void)!write(2, msg, sizeof msg - 1); abort(); }
            memcpy(a, old, len);
            for (int j = 0; j < opened; j++) if (mprotect((void *)pg[j], (size_t)psz, prot) != 0) { (void)!write(2, msg, sizeof msg - 1); abort(); }
            return -1;
        }
    return ok ? 0 : -1;
}

/* The builder's tail: a jump to our code (push rbx ; mov rbx,rsp ; and
 * rsp,-16 ; call cp_fields with rdi as the builder left it ; mov rsp,rbx ;
 * pop rbx ; the tail's 14 bytes ; jmp back), in a page of its own. */
static const char *cp_hook_tail(const struct image *img) {
    static const unsigned char head[] = { 0x53, 0x48, 0x89, 0xe3, 0x48, 0x83, 0xe4, 0xf0, 0x48, 0xb8 };
    static const unsigned char call[] = { 0xff, 0xd0, 0x48, 0x89, 0xdc, 0x5b };
    static const unsigned char jmp[] = { 0xff, 0x25, 0, 0, 0, 0 };
    unsigned char *at = (unsigned char *)(img->base + cp.tail.va), detour[CP_TAIL];
    int prot = exec_prot(img, cp.tail.va, CP_TAIL);
    if (prot < 0) return "the IC_HIGH builder's tail is not in carplay's code";
    unsigned char *stub = mmap(NULL, PAGE, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
    if (stub == MAP_FAILED) return "no page for the code the builder's tail jumps to";
    uintptr_t fn = (uintptr_t)cp_fields, back = (uintptr_t)at + CP_TAIL, to = (uintptr_t)stub;
    unsigned char *s = stub;
    memcpy(s, head, sizeof head);
    s += sizeof head;
    memcpy(s, &fn, 8);
    s += 8;
    memcpy(s, call, sizeof call);
    s += sizeof call;
    memcpy(s, cp.tail.b, CP_TAIL);
    s += CP_TAIL;
    memcpy(s, jmp, sizeof jmp);
    s += sizeof jmp;
    memcpy(s, &back, 8);
    memcpy(detour, jmp, sizeof jmp);
    memcpy(detour + sizeof jmp, &to, 8);
    if (mprotect(stub, PAGE, PROT_READ | PROT_EXEC) != 0) { munmap(stub, PAGE); return "the code the builder's tail jumps to cannot be made executable"; }
    if (code_write(at, detour, CP_TAIL, prot) < 0) { munmap(stub, PAGE); return "the IC_HIGH builder's tail could not be written"; }
    return NULL;
}

/* The plan's cp-size line, once the plan is applied (img: the main
 * program). */
static void cp_init(const struct plan *pl, const struct image *img) {
    static const char *const res[4] = { "res-mm", "res-px", "res-safe1", "res-safe2" };
    const struct cp_plan *c = &pl->cp;
    const struct cp_code *code[3] = { &c->reconf, &c->get, &c->set };
    const struct edit *e[4] = { NULL, NULL, NULL, NULL };
    char id[2 * ID_MAX + 1], why[160], g[100];
    const char *off = reads_init();
    for (size_t i = 0; i < c->id_len; i++) snprintf(id + 2 * i, 3, "%02x", c->id[i]);
    id[2 * c->id_len] = 0;
    for (int i = 0; i < pl->n; i++) {
        for (int k = 0; k < 4; k++) if (strcmp(pl->edits[i].name, res[k]) == 0 && pl->edits[i].len == 8) e[k] = &pl->edits[i];
        if (pl->edits[i].vaddr < c->tail.va + CP_TAIL && c->tail.va < pl->edits[i].vaddr + pl->edits[i].len) off = "the builder's tail overlaps an edit";
    }
    for (int k = 0; !off && k < 3; k++)
        if (exec_prot(img, code[k]->va, code[k]->len) < 0 || memcmp((const void *)(img->base + code[k]->va), code[k]->b, code[k]->len) != 0)
            off = k == 0 ? "reconfigureIfPossible is not the plan's" : k == 1 ? "the update pending's getter is not the plan's" : "the update pending's setter is not the plan's";
    if (!off && (exec_prot(img, c->tail.va, CP_TAIL) < 0 || memcmp((const void *)(img->base + c->tail.va), c->tail.b, CP_TAIL) != 0))
        off = "the IC_HIGH builder's tail is not the plan's";
    if (!off && (!e[0] || !e[1] || !e[2] || !e[3])) off = "the plan has no res-mm, res-px, res-safe1 and res-safe2 of 8 bytes";
    g_chan = (void *(*)(int))dlsym(RTLD_DEFAULT, "g_io_channel_unix_new");
    g_watch = (unsigned (*)(void *, int, gio_fn, void *))dlsym(RTLD_DEFAULT, "g_io_add_watch");
    g_timeout = (unsigned (*)(unsigned, gsrc_fn, void *))dlsym(RTLD_DEFAULT, "g_timeout_add");
    cp_qself = dlsym(RTLD_DEFAULT, "_ZN16QCoreApplication4selfE");
    if (!off && (!g_chan || !g_watch || !g_timeout)) off = "no glib main loop in this program";
    if (!off && !cp_qself) off = "no QCoreApplication in this program";
    if (!off && !dlsym(RTLD_NEXT, "CinemoCreateCarPlay")) off = "no CinemoCreateCarPlay in this program";
    if (!off && getenv("QT_NO_GLIB") && getenv("QT_NO_GLIB")[0]) off = "QT_NO_GLIB is set: carplay's Qt runs no glib main loop";
    if (off) { say("off: %s", off); return; }
    cp = *c;
    cp_base = img->base;
    memcpy(&cp_plan_geom.mm, e[0]->patched, 8);
    memcpy(&cp_plan_geom.px, e[1]->patched, 8);
    memcpy(&cp_plan_geom.safe1, e[2]->patched, 8);
    memcpy(&cp_plan_geom.safe2, e[3]->patched, 8);
    if ((off = cp_hook_tail(img))) { say("off: %s", off); return; }
    /* the folder watched before the file is read, so no change falls between */
    char dir[PATH_MAX_];
    const char *slash = strrchr(cp.file, '/');
    size_t dl = slash == cp.file ? 1 : (size_t)(slash - cp.file);
    memcpy(dir, cp.file, dl);
    dir[dl] = 0;
    cp_fd = inotify_init1(IN_CLOEXEC | IN_NONBLOCK);
    if (cp_fd < 0 || inotify_add_watch(cp_fd, dir, IN_CLOSE_WRITE | IN_MOVED_TO) < 0) {
        say("%s cannot be watched (%s): CarPlay's cluster display takes the file's geometry at carplay's start only", dir, strerror(errno));
        if (cp_fd >= 0) close(cp_fd);
        cp_fd = -1;
    }
    long seq = cp_read(&cp_want, why, sizeof why);
    cp_has_want = seq >= 0;
    if (seq < 0) file_said(why);
    void *chan = cp_fd >= 0 ? g_chan(cp_fd) : NULL;
    if (cp_fd >= 0 && (!chan || !g_watch(chan, G_IO_IN | G_IO_ERR | G_IO_HUP, cp_watch, NULL)))
        say("glib took no watch of %s: CarPlay's cluster display takes the file's geometry at carplay's start only", dir);
    cpg_text(cp_has_want ? &cp_want : &cp_plan_geom, g, sizeof g);
    if (seq >= 0) say("on: %s, libNmeCarPlay %s; carplay starts with %s (file seq %ld)", cp.file, id, g, seq);
    else say("on: %s, libNmeCarPlay %s; carplay starts with the plan's %s", cp.file, id, g);
    __atomic_store_n(&cp_on, 1, __ATOMIC_RELEASE);
}

/* The hook the env names, once the plan is applied: its socket and pipes
 * made, the functions it calls looked up, then switched on. Silent when not
 * asked. */
static void guidance_init(void) {
    const char *path = getenv("WOC_GUIDANCE_SOCKET"), *hook = getenv("WOC_GUIDANCE_HOOK");
    if (!path || !hook) return;
    int mode = strcmp(hook, "cinemo") == 0 ? GUIDE_CINEMO : strcmp(hook, "someip") == 0 ? GUIDE_SOMEIP : GUIDE_OFF;
    size_t len = strlen(path);
    const char *why = NULL;
    if (mode == GUIDE_OFF) why = "WOC_GUIDANCE_HOOK names no hook";
    else if (path[0] != '/' || len >= sizeof guide_addr.sun_path) why = "WOC_GUIDANCE_SOCKET is not an absolute path that fits";
    else if (mode == GUIDE_CINEMO && !dlsym(RTLD_NEXT, "CinemoCreateIAP")) why = "no CinemoCreateIAP in this program";
    else if (mode == GUIDE_SOMEIP && !dlsym(RTLD_NEXT, SEND_SYM)) why = "no vsomeip application_impl::send in this program";
    if (!why) {
        guide_fd = socket(AF_UNIX, SOCK_DGRAM | SOCK_NONBLOCK | SOCK_CLOEXEC, 0);
        if (guide_fd < 0) why = "no socket";
    }
    if (!why) why = reads_init();
    char line[200];
    int l = why ? snprintf(line, sizeof line, "wocpatch: no guidance hook: %s\n", why)
                : snprintf(line, sizeof line, "wocpatch: guidance hook %s to %s\n", hook, path);
    if (l > 0) (void)!write(2, line, (size_t)(l < (int)sizeof line ? l : (int)sizeof line - 1));
    if (why) return;
    guide_addr.sun_family = AF_UNIX;
    memcpy(guide_addr.sun_path, path, len + 1);
    guide_addr_len = (socklen_t)(offsetof(struct sockaddr_un, sun_path) + len + 1);
    __atomic_store_n(&guide_mode, mode, __ATOMIC_RELEASE);
}

__attribute__((constructor)) static void wocpatch_init(void) {
    resolve_all();
    const char *path = getenv("WOC_PATCH_PLAN");
    if (!path) return;
    struct image img = { 0 };
    dl_iterate_phdr(first_object, &img);
    if (!img.found) return;
    struct scratch *s = mmap(NULL, sizeof *s, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
    if (s == MAP_FAILED) {
        static const char msg[] = "wocpatch: not applied: cannot map scratch buffer\n";
        (void)!write(2, msg, sizeof msg - 1);
        return;
    }
    const unsigned char *id;
    size_t idlen;
    size_t size;
    int applied = 0;
    /* A plan that cannot be read names no program: the line goes to
     * stderr, and the result file, which may be another process's, stays
     * as it is. Not the plan's program: nothing, not even a result. */
    if (read_file(path, s->text, sizeof s->text, &size) < 0) {
        int l = snprintf(s->line, sizeof s->line, "wocpatch: not applied: plan %s: %s\n", path, strerror(errno));
        if (l > 0) (void)!write(2, s->line, (size_t)(l < (int)sizeof s->line ? l : (int)sizeof s->line - 1));
    } else if (parse_plan(s, s->text, size) < 0) {
        int l = snprintf(s->line, sizeof s->line, "wocpatch: not applied: %s\n", s->why);
        if (l > 0) (void)!write(2, s->line, (size_t)(l < (int)sizeof s->line ? l : (int)sizeof s->line - 1));
    } else if (build_id(&img, &id, &idlen) == 0 && idlen == s->plan.build_id_len &&
               memcmp(id, s->plan.build_id, idlen) == 0) {
        if (place(s, &img) < 0 || apply(s) < 0) {
            report(s, 0);
        } else {
            memcpy(active, s->plan.redirects, sizeof active);
            __atomic_store_n(&nactive, s->plan.nr, __ATOMIC_RELEASE);
            for (int i = 0; i < s->plan.nr; i++)
                if (strcmp(s->plan.redirects[i].from, "/etc/aapd.conf") == 0) __atomic_store_n(&rcvbuf_armed, 1, __ATOMIC_RELEASE);
            report(s, 1);
            applied = 1;
            guidance_init();
            if (s->plan.has_aa) aa_init(&s->plan.aa);
            if (s->plan.has_cp) cp_init(&s->plan, &img);
        }
    }
    munmap(s, sizeof *s);
#ifdef WOC_TEST_CRASH
    /* Test builds only (make test-preload): an armed start that crashes. */
    if (applied) abort();
#else
    (void)applied;
#endif
}
