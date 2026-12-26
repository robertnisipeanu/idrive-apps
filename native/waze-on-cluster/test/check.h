// SPDX-License-Identifier: GPL-3.0-or-later
#ifndef WOC_TEST_CHECK_H
#define WOC_TEST_CHECK_H

#include <cstdio>

static int failures;

static void ok(const char *name, bool cond)
{
    std::printf("%-4s %s\n", cond ? "ok" : "FAIL", name);
    if (!cond) failures++;
}

#endif
