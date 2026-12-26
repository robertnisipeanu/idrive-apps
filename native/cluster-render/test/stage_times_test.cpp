/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 Robert Nisipeanu */
/* Host test for the upload's step timings (stage_times.h): each window's
 * count, mean, 95th percentile and largest per step, the pool's CPU time for
 * the packing only, the window's frames, writes, bytes and loop CPU time;
 * windows close every kWindowMs, one without samples is not kept, only the
 * last kKeep are; past kMaxSamples a step's count, mean and largest still
 * take every sample; and a real step's clocks read. */
#include <cstdio>
#include <cstring>
#include <string>
#include <vector>

#include "../src/stage_times.h"
#include "test_ok.h"

using namespace crs;

static int count(const std::string &s, const std::string &what)
{
    int n = 0;
    for (size_t at = s.find(what); at != std::string::npos; at = s.find(what, at + 1))
        n++;
    return n;
}

/* The last line that starts with "name: ". */
static std::string last_line(const std::string &text, const std::string &name)
{
    const std::string key = name + ": ";
    size_t found = std::string::npos;
    for (size_t at = 0; at < text.size();) {
        if (text.compare(at, key.size(), key) == 0)
            found = at;
        const size_t nl = text.find('\n', at);
        if (nl == std::string::npos)
            break;
        at = nl + 1;
    }
    if (found == std::string::npos)
        return "";
    return text.substr(found, text.find('\n', found) - found);
}

static void summaries()
{
    std::vector<uint32_t> v;
    for (uint32_t i = 1; i <= 100; i++)
        v.push_back(101 - i);   /* 100 .. 1 */
    StageTimes::Summary s = StageTimes::summarize(&v, 100, 5050, 100);
    ok("summary of 1..100: n 100, mean 51 (50.5 rounded), p95 95, max 100",
       s.n == 100 && s.mean == 51 && s.p95 == 95 && s.max == 100);

    v = {7};
    s = StageTimes::summarize(&v, 1, 7, 7);
    ok("summary of one sample: it is the mean, p95 and max", s.n == 1 && s.mean == 7 && s.p95 == 7 && s.max == 7);

    v.clear();
    s = StageTimes::summarize(&v, 0, 0, 0);
    ok("summary of none: all 0", s.n == 0 && s.mean == 0 && s.p95 == 0 && s.max == 0);

    v.assign(19, 10);
    v.push_back(1000);
    s = StageTimes::summarize(&v, 20, 19 * 10 + 1000, 1000);
    ok("one outlier in 20: p95 the 19th (10), max the outlier", s.p95 == 10 && s.max == 1000 && s.mean == 60);
}

static void windows()
{
    StageTimes t;
    ok("first tick starts the window, adds none", !t.tick(1000, 0, 100) && t.text().empty());
    for (int i = 1; i <= 100; i++) {
        t.add(Step::Take, (uint64_t)i * 1000, (uint64_t)i * 500);
        t.wrote(1000, i % 2 == 0);
    }
    t.add(Step::Pack, 4000000, 1000000, 3000000);
    t.add(Step::Flush, 2000, 2000);
    ok("before kWindowMs: no window", !t.tick(10999, 0, 109) && t.text().empty());
    ok("at kWindowMs: the window added", t.tick(11000, 2500000000LL, 110));
    const std::string w1 = t.text();
    ok("window line: end time, length, frames, writes, bytes, loop CPU",
       last_line(w1, "window") == "window: unix=110 ms=10000 frames=50 writes=100 bytes=100000 loop_cpu_ms=2500");
    ok("take: n, wall and CPU mean, p95, max in us",
       last_line(w1, "take") ==
           "take: n=100 wall_mean=51 wall_p95=95 wall_max=100 cpu_mean=25 cpu_p95=47 cpu_max=50");
    ok("pack: with the pool's CPU time",
       last_line(w1, "pack") == "pack: n=1 wall_mean=4000 wall_p95=4000 wall_max=4000 cpu_mean=1000 cpu_p95=1000 "
                                "cpu_max=1000 pool_mean=3000 pool_p95=3000 pool_max=3000");
    ok("flush: without pool fields", last_line(w1, "flush") ==
                                         "flush: n=1 wall_mean=2 wall_p95=2 wall_max=2 cpu_mean=2 cpu_p95=2 cpu_max=2");
    ok("steps without samples are left out", count(w1, "tiles:") == 0 && count(w1, "map:") == 0);

    ok("a window without samples: not added", !t.tick(21000, 3000000000LL, 120) && t.text() == w1);
    t.add(Step::Tiles, 3000, 3000);
    ok("the next window starts at the last close", !t.tick(30999, 0, 130) && t.tick(31000, 3500000000LL, 131));
    const std::string w2 = t.text();
    ok("both windows kept, oldest first, a blank line between",
       count(w2, "window: ") == 2 && w2.compare(0, w1.size(), w1) == 0 && w2[w1.size()] == '\n' &&
           w2.compare(w1.size() + 1, 18, "window: unix=131 m") == 0);
    ok("the second window has only its own samples",
       last_line(w2, "window") == "window: unix=131 ms=10000 frames=0 writes=0 bytes=0 loop_cpu_ms=500" &&
           last_line(w2, "tiles") ==
               "tiles: n=1 wall_mean=3 wall_p95=3 wall_max=3 cpu_mean=3 cpu_p95=3 cpu_max=3" &&
           count(w2.substr(w1.size()), "take:") == 0);
    t.wrote(5, true);
    ok("writes alone make a window", t.tick(41000, 3500000000LL, 141) && count(t.text(), "window: ") == 3);
}

static void keeps_the_last()
{
    StageTimes t;
    t.tick(0, 0, 0);
    for (size_t i = 1; i <= StageTimes::kKeep + 5; i++) {
        t.add(Step::Write, i * 1000, i * 1000);
        t.tick((int64_t)i * StageTimes::kWindowMs, 0, (int64_t)i);
    }
    const std::string &s = t.text();
    const char first[] = "window: unix=6 ";
    ok("only the last kKeep windows kept, oldest first",
       count(s, "window: ") == (int)StageTimes::kKeep && s.compare(0, std::strlen(first), first) == 0 &&
           last_line(s, "window").find("unix=35 ") != std::string::npos);
}

static void many_samples()
{
    StageTimes t;
    t.tick(0, 0, 0);
    const size_t n = StageTimes::kMaxSamples + 1000;
    for (size_t i = 0; i < n; i++)
        t.add(Step::Map, i < StageTimes::kMaxSamples ? 10000 : 90000, 1000);
    t.tick(StageTimes::kWindowMs, 0, 1);
    const std::string line = last_line(t.text(), "map");
    char want[160];
    std::snprintf(want, sizeof want, "map: n=%zu wall_mean=%llu wall_p95=10 wall_max=90 ", n,
                  (unsigned long long)((StageTimes::kMaxSamples * 10 + 1000 * 90 + n / 2) / n));
    ok("past kMaxSamples: n, mean and max of all, p95 of those kept", line.compare(0, std::strlen(want), want) == 0);
}

static void clocks()
{
    StageTimes t;
    t.tick(0, 0, 0);
    const StageTimes::Mark m = StageTimes::now();
    volatile uint64_t x = 0;
    for (int i = 0; i < 2000000; i++)
        x = x + (uint64_t)i;
    t.end(Step::Pack, m, 7000000);
    t.tick(StageTimes::kWindowMs, 0, 1);
    unsigned long long wall = 0, cpu = 0, pool = 0;
    const std::string line = last_line(t.text(), "pack");
    const char *w = std::strstr(line.c_str(), "wall_mean="), *c = std::strstr(line.c_str(), "cpu_mean="),
               *p = std::strstr(line.c_str(), "pool_mean=");
    const bool read = w && c && p && std::sscanf(w, "wall_mean=%llu", &wall) == 1 &&
                      std::sscanf(c, "cpu_mean=%llu", &cpu) == 1 && std::sscanf(p, "pool_mean=%llu", &pool) == 1;
    ok("a real step: wall and thread CPU read, the pool its CPU plus the helpers'",
       read && wall > 0 && cpu > 0 && pool >= 7000 + cpu - 1 && pool <= 7000 + cpu + 1);
    ok("the thread's CPU clock reads", StageTimes::thread_cpu_ns() > 0);
}

int main()
{
    summaries();
    windows();
    keeps_the_last();
    many_samples();
    clocks();
    std::printf("%s\n", failures ? "FAILED" : "all passed");
    return failures ? 1 : 0;
}
