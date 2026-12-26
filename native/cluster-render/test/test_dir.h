/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Robert Nisipeanu */
#pragma once

#include <cstdio>
#include <cstdlib>
#include <ftw.h>
#include <string>

class TestDir {
    char name_[sizeof "/tmp/crs-test-XXXXXX"] = "/tmp/crs-test-XXXXXX";

public:
    TestDir()
    {
        if (!mkdtemp(name_)) {
            std::perror("mkdtemp");
            std::exit(1);
        }
    }
    TestDir(const TestDir &) = delete;
    TestDir &operator=(const TestDir &) = delete;

    ~TestDir()
    {
        /* Scene fixtures include symlinks outside the scene root. */
        const auto remove_entry = [](const char *path, const struct stat *, int, struct FTW *) {
            return std::remove(path);
        };
        if (nftw(name_, remove_entry, 8, FTW_DEPTH | FTW_PHYS) != 0)
            std::perror(name_);
    }

    std::string path() const { return name_; }
};
