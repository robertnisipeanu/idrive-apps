// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
/* The program preload_test.sh drives libwocpatch.so's keyframe request with:
 * it plays carplay against the Cinemo stand-in (kf_cinemo.c) and the glib
 * stand-in (kf_loop.c).
 *
 *   keyframe [stream|nostream] [main|thread] <run ms> [<at ms>:<step>]...
 *
 * It makes the ICinemoCarPlay (CinemoCreateCarPlay); with `stream` it then
 * calls its ShowUI(URL, UUID) and ForceKeyframe(UUID) through the object's
 * vtable, as carplay's requestStream does when the cluster stream starts.
 * Then it runs the main loop for <run ms>, on its main thread or (`thread`)
 * another, with each step at its time: `mkdir` and `rmdir` the folder
 * $WOC_KEYFRAME_DIR, `req=<text>` its file `request` written whole (a
 * temporary file renamed), the text with a newline. It prints
 *
 *   vtable <hooked|stock> forces <n> shows <n> uuid <u> url <url> showuuid <u>
 *
 * (hooked: the object's vtable is in no loaded object, a copy on the heap;
 * the counts are the stand-in's own, carplay's calls included). */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#define URL "maps:/car/instrumentcluster/map"
#define UUID "dd44b566-fa53-4893-b573-b6344b262958"

int CinemoCreateCarPlay(void **out);
void test_kf(int *f, int *s, const char **fuuid, const char **url, const char **suuid);
#define STEP_SIZE 128
#include "steps.h"

static const char *dir;

static int run_step(void *data) {
    const struct step *s = data;
    char path[512], tmp[520];
    snprintf(path, sizeof path, "%s/request", dir);
    snprintf(tmp, sizeof tmp, "%s.tmp", path);
    if (strcmp(s->text, "mkdir") == 0) mkdir(dir, 0755);
    else if (strcmp(s->text, "rmdir") == 0) { unlink(path); rmdir(dir); }
    else if (strncmp(s->text, "req=", 4) == 0) {
        FILE *f = fopen(tmp, "w");
        if (f) { fprintf(f, "%s\n", s->text + 4); fclose(f); rename(tmp, path); }
    }
    return 0;
}

static long run_ms;
static void *loop(void *arg) { (void)arg; test_loop_run(run_ms); return NULL; }

int main(int argc, char **argv) {
    if (argc < 4) { fprintf(stderr, "usage: keyframe stream|nostream main|thread <run ms> [<at ms>:<step>]...\n"); return 2; }
    dir = getenv("WOC_KEYFRAME_DIR");
    if (!dir) { fprintf(stderr, "keyframe: no WOC_KEYFRAME_DIR\n"); return 2; }
    void *obj = NULL;
    if (CinemoCreateCarPlay(&obj) != 0 || !obj) { printf("create failed\n"); return 1; }
    void **vt = *(void ***)obj;
    Dl_info info;
    const int hooked = !dladdr(vt, &info);
    if (strcmp(argv[1], "stream") == 0) {
        ((int (*)(void *, const char *, const char *))vt[11])(obj, URL, UUID);
        ((int (*)(void *, const char *))vt[7])(obj, UUID);
    }
    run_ms = atol(argv[3]);
    if (!schedule_steps(argc, argv, 4, run_step)) return 2;
    if (strcmp(argv[2], "thread") == 0) {
        pthread_t t;
        if (pthread_create(&t, NULL, loop, NULL) != 0) return 1;
        pthread_join(t, NULL);
    } else {
        loop(NULL);
    }
    int f, s;
    const char *fu, *url, *su;
    test_kf(&f, &s, &fu, &url, &su);
    printf("vtable %s forces %d shows %d uuid %s url %s showuuid %s\n", hooked ? "hooked" : "stock", f, s, fu[0] ? fu : "-",
           url[0] ? url : "-", su[0] ? su : "-");
    return 0;
}
