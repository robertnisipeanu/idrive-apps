// SPDX-License-Identifier: GPL-3.0-or-later
#ifndef WOC_TEST_STEPS_H
#define WOC_TEST_STEPS_H

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

unsigned g_timeout_add(unsigned ms, int (*func)(void *), void *data);
void test_loop_run(long ms);

struct step { char text[STEP_SIZE]; };

static int schedule_steps(int argc, char **argv, int first, int (*run_step)(void *)) {
    for (int i = first; i < argc; i++) {
        char *colon = strchr(argv[i], ':');
        if (!colon) return 0;
        struct step *s = calloc(1, sizeof *s);
        if (!s) return 0;
        snprintf(s->text, sizeof s->text, "%s", colon + 1);
        g_timeout_add((unsigned)atol(argv[i]), run_step, s);
    }
    return 1;
}

#endif
